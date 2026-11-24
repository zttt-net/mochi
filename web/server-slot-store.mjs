// 服务端加密槽：与 IdbSlotStore 相同的 LVLT1 语义，只是把密文记录交给自托管服务器。
// 密钥仍由用户口令派生、只在内存；本模块不持久化密钥，服务端也永不拿到密钥。
import { seal, unseal, toB64, fromB64 } from '../src/vault/crypto.mjs';
import { sha256Hex } from './platform.mjs';
import { serverApi } from './server-api.mjs';

/** JSON 传输用 base64；服务端只看到密文字节，永远看不到明文。 */
const encodeRecords = (records) => Object.fromEntries(Object.entries(records || {}).map(([k, v]) => {
  if (v && v.blob instanceof Uint8Array) return [k, { ...v, blob: toB64(v.blob) }];
  return [k, v];
}));
const decodeRecords = (records) => Object.fromEntries(Object.entries(records || {}).map(([k, v]) => {
  if (v && typeof v.blob === 'string') return [k, { ...v, blob: fromB64(v.blob) }];
  return [k, v];
}));

export class ServerSlotStore {
  constructor({ vaultId, key } = {}) {
    if (!vaultId || !key) throw Object.assign(new Error('VAULT_LOCKED'), { code: 'VAULT_LOCKED' });
    this.vaultId = vaultId;
    this.key = key;
    this.prefix = `${vaultId}:`;
    this.version = 0;
    this.records = {};
  }

  async hydrate() {
    const r = await serverApi.getRecords(this.vaultId);
    this.version = Number(r.version || 0);
    this.records = decodeRecords(r.records);
    return this;
  }

  k(name) { return this.prefix + name; }
  async meta() { return this.records[this.k('meta')] || null; }

  async _pack(bytes, extra = {}) {
    const blob = await seal(this.key, bytes);
    return { blob: toB64(blob), checksum: await sha256Hex(blob), ...extra };
  }

  async _unpack(rec) {
    if (!rec?.blob) return null;
    const blob = typeof rec.blob === 'string' ? fromB64(rec.blob) : rec.blob;
    if (rec.checksum && await sha256Hex(blob) !== rec.checksum) return { corrupt: true };
    try { return { bytes: await unseal(this.key, blob), checksum: rec.checksum, schemaVersion: rec.schemaVersion }; }
    catch { return { corrupt: true }; }
  }

  async _readSlot(name) { return this._unpack(this.records[this.k(`slot:${name}`)]); }

  async read() {
    const meta = await this.meta();
    const order = meta ? [meta.activeSlot, meta.activeSlot === 'A' ? 'B' : 'A'] : ['A', 'B'];
    let sawCorrupt = false;
    for (const name of order) {
      const r = await this._readSlot(name);
      if (r && !r.corrupt) return { slot: name, ...r, recovered: name !== meta?.activeSlot };
      if (r?.corrupt) sawCorrupt = true;
    }
    throw Object.assign(new Error(sawCorrupt ? 'ALL_SLOTS_CORRUPT' : 'NO_SNAPSHOT'), { code: sawCorrupt ? 'ALL_SLOTS_CORRUPT' : 'NO_SNAPSHOT' });
  }

  async _commitRecords(nextRecords) {
    const result = await serverApi.putRecords(this.vaultId, this.version, encodeRecords(nextRecords));
    this.version = Number(result.version || this.version + 1);
    this.records = decodeRecords(result.records || nextRecords);
    return result;
  }

  async commit(bytes, { schemaVersion = 1 } = {}) {
    if (!bytes || !bytes.byteLength) throw Object.assign(new Error('EMPTY_SNAPSHOT'), { code: 'EMPTY_SNAPSHOT' });
    const meta = await this.meta();
    const active = meta?.activeSlot ?? 'A';
    const target = active === 'A' ? 'B' : 'A';
    const packed = await this._pack(bytes, { schemaVersion });
    const nextRecords = { ...this.records, [this.k(`slot:${target}`)]: packed };
    const next = {
      activeSlot: target, seq: (meta?.seq ?? 0) + 1, checksum: packed.checksum, schemaVersion,
      utcCommittedAt: new Date().toISOString(),
    };
    nextRecords[this.k('meta')] = next;
    await this._commitRecords(nextRecords);
    return next;
  }

  async putSafety(bytes, { key, label = '', schemaVersion = 0 } = {}) {
    if (!key) throw Object.assign(new Error('SAFETY_KEY_REQUIRED'), { code: 'SAFETY_KEY_REQUIRED' });
    const packed = await this._pack(bytes, { label, schemaVersion, atUtc: new Date().toISOString() });
    const nextRecords = { ...this.records, [this.k(`safety:${key}`)]: packed };
    await this._commitRecords(nextRecords);
    return { key: this.k(`safety:${key}`), checksum: packed.checksum, bytes: bytes.byteLength, atUtc: packed.atUtc };
  }

  async getSafety(key) {
    const rec = this.records[this.k(`safety:${key}`)];
    if (!rec?.blob) return null;
    const r = await this._unpack(rec);
    if (!r || r.corrupt) return { corrupt: true, key: this.k(`safety:${key}`) };
    return { ...rec, ...r, key: this.k(`safety:${key}`) };
  }
}
