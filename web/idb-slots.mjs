// IndexedDB A/B 双槽（异步版）+ 账本透明加密。
//
// 不变量：
//  - 写备用槽 -> 最后切 meta 指针；任一步失败，旧指针仍指完整旧快照
//  - 两槽都坏则抛错，绝不返回空库
//  - **落盘的全是 LVLT1 密文**：槽字节、迁移安全快照都经过 AES-GCM；
//    checksum 算在密文上，不会泄漏明文哈希
//  - 密钥由解锁流程注入，只在内存；本模块不持久化任何密钥材料
//
// 键全部带 `<vaultId>:` 前缀，实现多账本隔离；账本清单独占 `vaults` 键（见 src/vault/registry.mjs）。
import { seal, unseal } from '../src/vault/crypto.mjs';
import { sha256Hex } from './platform.mjs';

const DB_NAME = 'bookslite';
const STORE = 'kv';

// dbName 可注入：本机存储用 `bookslite`；「服务器模拟」用独立库，
// 二者只交换**已经加密的 A/B 槽字节**，绝不导出明文账目或密钥。
const dbp = new Map();
function openDb(name = DB_NAME) {
  if (dbp.has(name)) return dbp.get(name);
  const p = new Promise((resolve, reject) => {
    const req = indexedDB.open(name, 1);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(STORE)) req.result.createObjectStore(STORE);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  dbp.set(name, p);
  return p;
}

async function get(key, name = DB_NAME) {
  const db = await openDb(name);
  return new Promise((resolve, reject) => {
    const r = db.transaction(STORE, 'readonly').objectStore(STORE).get(key);
    r.onsuccess = () => resolve(r.result ?? null);
    r.onerror = () => reject(r.error);
  });
}

async function set(key, value, name = DB_NAME) {
  const db = await openDb(name);
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).put(value, key);
    tx.oncomplete = () => resolve(true);
    tx.onerror = () => reject(tx.error);
  });
}

async function keys(name = DB_NAME) {
  const db = await openDb(name);
  return new Promise((resolve, reject) => {
    const r = db.transaction(STORE, 'readonly').objectStore(STORE).getAllKeys();
    r.onsuccess = () => resolve(r.result ?? []);
    r.onerror = () => reject(r.error);
  });
}

/**
 * 把某个账套的全部密文记录（A/B 槽 + meta + 迁移安全快照）从一个库复制到另一个库。
 * 只搬运 `<vaultId>:` 前缀的原始加密记录；不解密、不改密钥、不碰账本清单。
 */
export async function copyVaultRecords(vaultId, fromDb, toDb) {
  if (!vaultId) throw new Error('VAULT_ID_REQUIRED');
  const prefix = `${vaultId}:`;
  const all = await keys(fromDb);
  const picked = all.filter((k) => typeof k === 'string' && k.startsWith(prefix));
  const pairs = await Promise.all(picked.map(async (k) => [k, await get(k, fromDb)]));
  for (const [k, v] of pairs) await set(k, v, toDb);
  return { copied: pairs.length, keys: picked };
}

/** 读取某账套的全部密文记录（供上传服务器） */
export async function readVaultRecords(vaultId, dbName = DB_NAME) {
  if (!vaultId) throw new Error('VAULT_ID_REQUIRED');
  const prefix = `${vaultId}:`;
  const all = await keys(dbName);
  const picked = all.filter((k) => typeof k === 'string' && k.startsWith(prefix));
  const out = {};
  for (const k of picked) out[k] = await get(k, dbName);
  return out;
}

/** 写入某账套的密文记录（供从服务器下载），先清旧键避免残留 */
export async function writeVaultRecords(vaultId, records, dbName = DB_NAME) {
  if (!vaultId) throw new Error('VAULT_ID_REQUIRED');
  const prefix = `${vaultId}:`;
  const old = (await keys(dbName)).filter((k) => typeof k === 'string' && k.startsWith(prefix));
  for (const k of old) {
    const db = await openDb(dbName);
    await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, 'readwrite');
      tx.objectStore(STORE).delete(k);
      tx.oncomplete = resolve; tx.onerror = () => reject(tx.error);
    });
  }
  for (const [k, v] of Object.entries(records || {})) {
    if (typeof k === 'string' && k.startsWith(prefix)) await set(k, v, dbName);
  }
  return Object.keys(records || {}).length;
}

/** 只读状态：目标库里有没有该账套的加密快照。 */
export async function vaultRecordStatus(vaultId, dbName) {
  if (!vaultId) return { exists: false, count: 0 };
  const prefix = `${vaultId}:`;
  const all = await keys(dbName);
  const picked = all.filter((k) => typeof k === 'string' && k.startsWith(prefix));
  return { exists: picked.some((k) => k.endsWith(':meta')), count: picked.length };
}

export class IdbSlotStore {
  /** @param {{vaultId:string, key:CryptoKey, dbName?:string}} opts 未解锁时构造会抛 VAULT_LOCKED */
  constructor({ vaultId, key, dbName = DB_NAME } = {}) {
    if (!vaultId || !key) throw Object.assign(new Error('VAULT_LOCKED'), { code: 'VAULT_LOCKED' });
    this.vaultId = vaultId;
    this.key = key;
    this.dbName = dbName;
    this.prefix = `${vaultId}:`;
  }

  k(name) { return this.prefix + name; }

  async _pack(bytes, extra = {}) {
    const blob = await seal(this.key, bytes);
    return { blob, checksum: await sha256Hex(blob), ...extra };
  }

  async _unpack(rec) {
    if (!rec?.blob) return null;
    const checksum = await sha256Hex(rec.blob);
    if (checksum !== rec.checksum) return { corrupt: true };
    let bytes;
    try { bytes = await unseal(this.key, rec.blob); } catch { return { corrupt: true }; }
    return { bytes, checksum, schemaVersion: rec.schemaVersion };
  }

  async meta() { return get(this.k('meta'), this.dbName); }

  async _readSlot(name) {
    return this._unpack(await get(this.k(`slot:${name}`), this.dbName));
  }

  async read() {
    const meta = await this.meta();
    const order = meta ? [meta.activeSlot, meta.activeSlot === 'A' ? 'B' : 'A'] : ['A', 'B'];
    let sawCorrupt = false;
    for (const name of order) {
      const r = await this._readSlot(name);
      if (r && !r.corrupt) {
        return { slot: name, bytes: r.bytes, checksum: r.checksum, schemaVersion: r.schemaVersion, recovered: name !== meta?.activeSlot };
      }
      if (r?.corrupt) sawCorrupt = true;
    }
    throw Object.assign(new Error(sawCorrupt ? 'ALL_SLOTS_CORRUPT: both slots failed checksum' : 'NO_SNAPSHOT: no local database yet'), {
      code: sawCorrupt ? 'ALL_SLOTS_CORRUPT' : 'NO_SNAPSHOT',
    });
  }

  async commit(bytes, { schemaVersion = 1 } = {}) {
    if (!bytes || !bytes.byteLength) throw Object.assign(new Error('EMPTY_SNAPSHOT'), { code: 'EMPTY_SNAPSHOT' });
    const meta = await this.meta();
    const active = meta?.activeSlot ?? 'A';
    const target = active === 'A' ? 'B' : 'A';
    const packed = await this._pack(bytes, { schemaVersion });

    await set(this.k(`slot:${target}`), packed, this.dbName);
    const next = {
      activeSlot: target,
      seq: (meta?.seq ?? 0) + 1,
      checksum: packed.checksum,
      schemaVersion,
      utcCommittedAt: new Date().toISOString(),
    };
    await set(this.k('meta'), next, this.dbName);
    return next;
  }

  /**
   * 迁移前的安全快照（MIGRATION_LOG 规则 1）：单独存一份带版本号的加密快照，
   * 用户连写几十笔后仍可回退；不依赖 A/B 双槽（旧槽很快会被后续写入覆盖）。
   */
  async putSafety(bytes, { key, label = '', schemaVersion = 0 } = {}) {
    if (!key) throw Object.assign(new Error('SAFETY_KEY_REQUIRED'), { code: 'SAFETY_KEY_REQUIRED' });
    if (!bytes || !bytes.byteLength) throw Object.assign(new Error('EMPTY_SNAPSHOT'), { code: 'EMPTY_SNAPSHOT' });
    const packed = await this._pack(bytes, { label, schemaVersion, atUtc: new Date().toISOString() });
    await set(this.k(`safety:${key}`), packed, this.dbName);
    return { key: this.k(`safety:${key}`), checksum: packed.checksum, bytes: bytes.byteLength, atUtc: packed.atUtc };
  }

  async getSafety(key) {
    const rec = await get(this.k(`safety:${key}`), this.dbName);
    if (!rec?.blob) return null;
    const r = await this._unpack(rec);
    if (!r || r.corrupt) return { corrupt: true, key: this.k(`safety:${key}`) };
    return { ...rec, ...r, key: this.k(`safety:${key}`) };
  }
}
