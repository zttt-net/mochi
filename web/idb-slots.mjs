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

async function get(key) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const r = db.transaction(STORE, 'readonly').objectStore(STORE).get(key);
    r.onsuccess = () => resolve(r.result ?? null);
    r.onerror = () => reject(r.error);
  });
}

async function set(key, value) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).put(value, key);
    tx.oncomplete = () => resolve(true);
    tx.onerror = () => reject(tx.error);
  });
}

export class IdbSlotStore {
  /** @param {{vaultId:string, key:CryptoKey}} opts 未解锁时构造会抛 VAULT_LOCKED */
  constructor({ vaultId, key } = {}) {
    if (!vaultId || !key) throw Object.assign(new Error('VAULT_LOCKED'), { code: 'VAULT_LOCKED' });
    this.vaultId = vaultId;
    this.key = key;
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

  async meta() { return get(this.k('meta')); }

  async _readSlot(name) {
    return this._unpack(await get(this.k(`slot:${name}`)));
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

    await set(this.k(`slot:${target}`), packed);
    const next = {
      activeSlot: target,
      seq: (meta?.seq ?? 0) + 1,
      checksum: packed.checksum,
      schemaVersion,
      utcCommittedAt: new Date().toISOString(),
    };
    await set(this.k('meta'), next);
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
    await set(this.k(`safety:${key}`), packed);
    return { key: this.k(`safety:${key}`), checksum: packed.checksum, bytes: bytes.byteLength, atUtc: packed.atUtc };
  }

  async getSafety(key) {
    const rec = await get(this.k(`safety:${key}`));
    if (!rec?.blob) return null;
    const r = await this._unpack(rec);
    if (!r || r.corrupt) return { corrupt: true, key: this.k(`safety:${key}`) };
    return { ...rec, ...r, key: this.k(`safety:${key}`) };
  }
}
