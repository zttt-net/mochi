// 单写者选举：同一浏览器 profile 下只允许一个标签写入。
// 优先 Web Locks；不支持时退回 localStorage 心跳；两者都不可用则单标签假设 + 告警。
// 注：本模块是「多标签浏览器」专有概念，小程序单实例无需选举，迁移时整文件删除。
// 存储与随机 ID 仍走 platform，保证接缝统一。
import { prefs, randomId } from './platform.mjs';

const LS_KEY = 'bl.leader';
const LOCK_NAME = 'bl-ledger-leader';

export class LeaderLock {
  constructor({ onChange } = {}) {
    this.isLeader = false;
    this.mode = 'none';
    this.onChange = onChange;
    this.id = randomId();
    this.timer = null;
    this.attempt = null;
  }

  _set(next) {
    if (this.isLeader === next) return;
    this.isLeader = next;
    this.onChange?.(next, this.mode);
  }

  async start() {
    if (navigator.locks?.request) {
      this.mode = 'web-locks';
      this._startWebLocks();
    } else if (typeof localStorage !== 'undefined') {
      this.mode = 'heartbeat';
      this._startHeartbeat();
    } else {
      this.mode = 'single-tab-assumed';
      this._set(true);
    }
    return this.mode;
  }

  _startWebLocks() {
    const tryAcquire = () => {
      navigator.locks
        .request(LOCK_NAME, { mode: 'exclusive', ifAvailable: true }, async (lock) => {
          if (!lock) {
            this._set(false);
            setTimeout(tryAcquire, 2000);
            return;
          }
          this._set(true);
          // 持有锁直到标签关闭（Web Locks 在页面 unload 时自动释放）
          await new Promise(() => {});
        })
        .catch(() => {
          this._set(false);
          setTimeout(tryAcquire, 2000);
        });
    };
    this.attempt = tryAcquire;
    tryAcquire();
    window.addEventListener('focus', () => { if (!this.isLeader) tryAcquire(); });
    document.addEventListener('visibilitychange', () => { if (!document.hidden && !this.isLeader) tryAcquire(); });
  }

  _read() {
    try { return JSON.parse(prefs.get(LS_KEY) || 'null'); } catch { return null; }
  }

  _startHeartbeat() {
    const beat = () => {
      const cur = this._read();
      const now = Date.now();
      const stale = !cur || now - cur.ts > 6000;
      if (cur?.id === this.id || stale) {
        prefs.set(LS_KEY, JSON.stringify({ id: this.id, ts: now }));
        // 写后再读一次，降低双主竞争窗口
        setTimeout(() => { this._set(this._read()?.id === this.id); }, 120);
      } else {
        this._set(false);
      }
    };
    this.attempt = beat;
    beat();
    this.timer = setInterval(beat, 2000);
    window.addEventListener('beforeunload', () => {
      if (this._read()?.id === this.id) prefs.remove(LS_KEY);
    });
  }

  retry() {
    if (!this.isLeader && typeof this.attempt === 'function') this.attempt();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    const cur = this._read?.();
    if (cur?.id === this.id) prefs.remove(LS_KEY);
  }
}
