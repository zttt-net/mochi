// IndexedDB A/B 双槽 + meta 指针（纯逻辑，存储层可注入，便于单测）
// 不变量：
//  1) 写槽在前、切指针在后；任何时刻 meta 指向的槽都是完整快照
//  2) 两槽均不可读 -> 抛错，绝不静默返回空库
//  3) checksum 仅作快速完整性筛查，真实性由上层 AEAD 负责

const KEYS = { meta: 'meta', A: 'slot:A', B: 'slot:B' };

function djb2(str) {
  let h = 5381;
  for (let i = 0; i < str.length; i += 1) h = ((h << 5) + h + str.charCodeAt(i)) >>> 0;
  return h.toString(16).padStart(8, '0');
}

export class SlotStore {
  /**
   * @param {{getItem(k:string):string|null, setItem(k:string,v:string):void}} storage
   * @param {{hasher?:(s:string)=>string, schemaVersion?:number, now?:()=>Date, hooks?:object}} opts
   */
  constructor(storage, { hasher = djb2, schemaVersion = 1, now = () => new Date(), hooks = {} } = {}) {
    if (!storage || typeof storage.getItem !== 'function' || typeof storage.setItem !== 'function') {
      throw new Error('INVALID_STORAGE');
    }
    this.storage = storage;
    this.hasher = hasher;
    this.schemaVersion = schemaVersion;
    this.now = now;
    this.hooks = hooks;
  }

  meta() {
    const raw = this.storage.getItem(KEYS.meta);
    return raw ? JSON.parse(raw) : null;
  }

  _readSlot(name) {
    const raw = this.storage.getItem(KEYS[name]);
    if (!raw) return null;
    const rec = JSON.parse(raw);
    if (this.hasher(rec.data) !== rec.checksum) return { corrupt: true, rec };
    return { data: rec.data, checksum: rec.checksum, schemaVersion: rec.schemaVersion };
  }

  /**
   * 读取当前有效快照。损坏则尝试另一槽；两槽都不可用则抛错。
   * @returns {{slot:'A'|'B', data:string, checksum:string, schemaVersion:number, recovered:boolean}}
   */
  read() {
    const meta = this.meta();
    const order = meta ? [meta.activeSlot, meta.activeSlot === 'A' ? 'B' : 'A'] : ['A', 'B'];
    let sawCorrupt = false;
    for (const name of order) {
      const r = this._readSlot(name);
      if (r && !r.corrupt) {
        return { slot: name, data: r.data, checksum: r.checksum, schemaVersion: r.schemaVersion, recovered: name !== meta?.activeSlot };
      }
      if (r?.corrupt) sawCorrupt = true;
    }
    throw new Error(sawCorrupt ? 'ALL_SLOTS_CORRUPT' : 'NO_SNAPSHOT');
  }

  /**
   * 提交快照：写非活动槽 -> 切换 meta 指针（最后一步）。
   * 若指针写入失败，旧指针仍指向完整旧快照。
   */
  commit(data, { schemaVersion = this.schemaVersion } = {}) {
    if (typeof data !== 'string' || data.length === 0) throw new Error('EMPTY_SNAPSHOT');
    const meta = this.meta();
    // 首次写入落到 B 槽（A 视为初始空槽）；此后两槽交替，永不覆盖当前活动槽
    const active = meta?.activeSlot ?? 'A';
    const target = active === 'A' ? 'B' : 'A';
    const checksum = this.hasher(data);

    this.storage.setItem(KEYS[target], JSON.stringify({ data, checksum, schemaVersion }));
    if (this.hooks.beforeMetaWrite) this.hooks.beforeMetaWrite({ target, checksum });

    const next = {
      activeSlot: target,
      seq: (meta?.seq ?? 0) + 1,
      checksum,
      schemaVersion,
      utcCommittedAt: this.now().toISOString(),
    };
    this.storage.setItem(KEYS.meta, JSON.stringify(next));
    return next;
  }
}

/** 内存存储（单测 / 首次启动脚手架用） */
export class MemoryStorage {
  constructor(seed = {}) { this.map = new Map(Object.entries(seed)); }
  getItem(k) { return this.map.has(k) ? this.map.get(k) : null; }
  setItem(k, v) { this.map.set(k, v); }
  removeItem(k) { this.map.delete(k); }
}
