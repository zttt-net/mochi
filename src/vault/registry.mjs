// 账本清单（多账本）：只存「不含口令」的元数据，密钥永远只在内存。
//
// IndexedDB `bookslite` / store `kv` 里的键布局：
//   vaults                     -> [{ id, name, saltB64, verifierB64, kdfIterations, createdAtUtc }]
//   <vaultId>:meta             -> { activeSlot, seq, checksum, schemaVersion, ... }（checksum 指向密文）
//   <vaultId>:slot:A / :B      -> { blob, checksum, schemaVersion }        blob 是 LVLT1 密文
//   <vaultId>:safety:<key>     -> { blob, checksum, label, ... }            同上
//
// 旧版本（0.4.0 及以前）把明文字节存在无前缀的 meta / slot:A / slot:B / safety:*，
// 见 adoptLegacy()：创建第一个账本时自动收编并加密，成功后删除旧明文键。
import {
  seal, randomSalt, toB64, fromB64, sha256Hex, deriveVaultKey, makeVerifier, checkVerifier,
  passphraseIssue, VAULT_KDF_ITERATIONS,
} from './crypto.mjs';

const DB_NAME = 'bookslite';
const STORE = 'kv';
export const VAULTS_KEY = 'vaults';

let dbp = null;
function openDb() {
  if (dbp) return dbp;
  dbp = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(STORE)) req.result.createObjectStore(STORE);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbp;
}

export async function kvGet(key) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const r = db.transaction(STORE, 'readonly').objectStore(STORE).get(key);
    r.onsuccess = () => resolve(r.result ?? null);
    r.onerror = () => reject(r.error);
  });
}
export async function kvSet(key, value) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).put(value, key);
    tx.oncomplete = () => resolve(true);
    tx.onerror = () => reject(tx.error);
  });
}
export async function kvDel(key) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).delete(key);
    tx.oncomplete = () => resolve(true);
    tx.onerror = () => reject(tx.error);
  });
}
export async function kvKeys() {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const r = db.transaction(STORE, 'readonly').objectStore(STORE).getAllKeys();
    r.onsuccess = () => resolve(r.result ?? []);
    r.onerror = () => reject(r.error);
  });
}

const err = (code, msg = code) => Object.assign(new Error(`${code}: ${msg}`), { code });
const newId = () => `v_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;

export async function listVaults() {
  const list = await kvGet(VAULTS_KEY);
  return Array.isArray(list) ? [...list].sort((a, b) => String(a.createdAtUtc).localeCompare(String(b.createdAtUtc))) : [];
}
export async function getVault(id) {
  return (await listVaults()).find((v) => v.id === id) ?? null;
}

/**
 * 新建账本。返回 { vault, vaultId, key } —— key 是 CryptoKey，只在内存里，绝不落盘。
 * 用户名仅作账本显示名，不参与密钥派生（改名字不会锁死数据）。
 */
export async function createVault({ name, passphrase, now = new Date() } = {}) {
  const n = String(name ?? '').trim();
  if (!n) throw err('VAULT_NAME_REQUIRED');
  if (n.length > 40) throw err('VAULT_NAME_TOO_LONG');
  const issue = passphraseIssue(passphrase);
  if (issue) throw err(issue);
  const existing = await listVaults();
  if (existing.some((v) => v.name.toLowerCase() === n.toLowerCase())) throw err('VAULT_NAME_TAKEN');

  const salt = randomSalt();
  const key = await deriveVaultKey(passphrase, salt, VAULT_KDF_ITERATIONS);
  const vault = {
    id: newId(),
    name: n,
    saltB64: toB64(salt),
    verifierB64: await makeVerifier(key),
    kdfIterations: VAULT_KDF_ITERATIONS,
    createdAtUtc: now.toISOString(),
    format: 1,
  };
  await kvSet(VAULTS_KEY, [...existing, vault]);
  return { vault, vaultId: vault.id, key };
}

/** 校验口令。错口令抛 VAULT_WRONG_PASSPHRASE，不带任何可用于区分「账本不存在」的信息。 */
export async function unlockVault(id, passphrase) {
  const vault = await getVault(id);
  if (!vault) throw err('VAULT_WRONG_PASSPHRASE');
  const key = await deriveVaultKey(passphrase, fromB64(vault.saltB64), vault.kdfIterations);
  if (!(await checkVerifier(key, vault.verifierB64))) throw err('VAULT_WRONG_PASSPHRASE');
  return { vault, vaultId: vault.id, key };
}

export async function renameVault(id, name) {
  const n = String(name ?? '').trim();
  if (!n) throw err('VAULT_NAME_REQUIRED');
  const list = await listVaults();
  if (list.some((v) => v.id !== id && v.name.toLowerCase() === n.toLowerCase())) throw err('VAULT_NAME_TAKEN');
  const next = list.map((v) => (v.id === id ? { ...v, name: n } : v));
  if (next.every((v) => v.id !== id)) throw err('VAULT_NOT_FOUND');
  await kvSet(VAULTS_KEY, next);
  return next.find((v) => v.id === id);
}

/** 删除账本及其全部槽/快照。不可恢复，调用方必须做二次确认。 */
export async function deleteVault(id) {
  const keys = await kvKeys();
  const doomed = keys.filter((k) => typeof k === 'string' && k.startsWith(`${id}:`));
  for (const k of doomed) await kvDel(k);
  await kvSet(VAULTS_KEY, (await listVaults()).filter((v) => v.id !== id));
  return { deletedKeys: doomed.length };
}

/** 是否存在 0.4.0 及以前的明文数据（还没建立账本清单） */
export async function hasLegacyData() {
  const [meta, vaults] = await Promise.all([kvGet('meta'), kvGet(VAULTS_KEY)]);
  return !!meta && !Array.isArray(vaults);
}

/**
 * 把旧明文库收编进新账本：逐条加密后写到 <vaultId>: 命名空间，成功后删除旧明文键。
 * 序号/活动槽沿用旧 meta，保证 A/B 双槽语义不跳变。
 */
export async function adoptLegacy({ vaultId, key }) {
  // 注意：不能复用 hasLegacyData()。createVault 已经写入 vaults 键，
  // 那个函数此刻会返回 false，旧明文数据就被静默漏掉了。
  // 这里只认「旧的无前缀 meta 还在」这一事实。
  const meta = await kvGet('meta');
  if (!meta) return { adopted: false };
  const keys = await kvKeys();
  const plainKeys = keys.filter((k) => typeof k === 'string' && (k === 'meta' || k.startsWith('slot:') || k.startsWith('safety:')));
  let slots = 0;
  let safeties = 0;

  for (const k of plainKeys) {
    if (k === 'meta') continue;
    const rec = await kvGet(k);
    if (!rec?.bytes) continue;
    // 容器结构与 IdbSlotStore.commit() 完全一致（LVLT1），只是这里处理的是历史明文记录
    const blob = await seal(key, rec.bytes);
    const checksum = await sha256Hex(blob);
    const target = `${vaultId}:${k}`;
    await kvSet(target, { blob, checksum, schemaVersion: rec.schemaVersion, label: rec.label, atUtc: rec.atUtc });
    if (k.startsWith('slot:')) slots += 1; else safeties += 1;
  }

  // meta.checksum 要指向当前活动槽的**密文**哈希
  const active = meta?.activeSlot ?? 'A';
  const activeRec = await kvGet(`${vaultId}:slot:${active}`);
  await kvSet(`${vaultId}:meta`, {
    activeSlot: active,
    seq: meta?.seq ?? 0,
    checksum: activeRec?.checksum ?? meta?.checksum ?? '',
    schemaVersion: activeRec?.schemaVersion ?? meta?.schemaVersion ?? 0,
    utcCommittedAt: meta?.utcCommittedAt ?? new Date().toISOString(),
  });

  for (const k of plainKeys) await kvDel(k);
  return { adopted: true, slots, safeties };
}
