// Web 存储位置：只切「加密槽所在的 IndexedDB 库」，不解密、不改密钥。
// server-sim 是本地模拟，不是真实服务器；正式云端要求见 docs/SERVER-STORAGE.md。
import { prefs } from './platform.mjs';
import { copyVaultRecords, vaultRecordStatus } from './idb-slots.mjs';
import {
  MODE_LOCAL, MODE_SERVER_SIM, LOCAL_DB, SIM_DB,
  LS_MODE, LS_COPIED_AT, normalizeMode, dbNameFor, describeMode,
} from '../src/storage-mode.mjs';

export function currentStorageMode() {
  if (typeof localStorage === 'undefined') return MODE_LOCAL;
  return normalizeMode(prefs.get(LS_MODE));
}

export function currentDbName() {
  return dbNameFor(currentStorageMode());
}

export function isDesktopShell() {
  return typeof window !== 'undefined' && !!window.booksliteDesktop?.isDesktop;
}

/** 状态只读；两个位置都只报告是否存在密文记录，不报告明文内容。 */
export async function storageStatus(vaultId, lang = 'zh') {
  const mode = currentStorageMode();
  const [local, sim] = await Promise.all([
    vaultRecordStatus(vaultId, LOCAL_DB),
    vaultRecordStatus(vaultId, SIM_DB),
  ]);
  return {
    mode,
    dbName: dbNameFor(mode),
    desc: describeMode(mode, lang),
    simulated: mode === MODE_SERVER_SIM,
    local,
    sim,
    lastCopiedAt: prefs.get(LS_COPIED_AT) || null,
    vaultId: vaultId || '',
  };
}

/**
 * 切换存储位置：把当前账套的密文记录复制到目标库，然后落模式标记。
 * 目标已有同账套记录会被覆盖——调用方必须先 confirm。
 */
export async function switchStorageMode(mode, vaultId) {
  const target = normalizeMode(mode);
  const before = currentStorageMode();
  if (!vaultId) throw Object.assign(new Error('VAULT_REQUIRED'), { code: 'VAULT_REQUIRED' });
  if (target === before) return { changed: false, mode: before };
  const fromDb = dbNameFor(before);
  const toDb = dbNameFor(target);
  const copied = await copyVaultRecords(vaultId, fromDb, toDb);
  prefs.set(LS_MODE, target);
  prefs.set(LS_COPIED_AT, new Date().toISOString());
  return { changed: true, mode: target, copied };
}

/** 手动重新同步一次：仍只复制密文，方向从当前模式指向另一个位置。 */
export async function syncStorageNow(vaultId) {
  const mode = currentStorageMode();
  const fromDb = dbNameFor(mode);
  const toDb = dbNameFor(mode === MODE_LOCAL ? MODE_SERVER_SIM : MODE_LOCAL);
  if (!vaultId) throw Object.assign(new Error('VAULT_REQUIRED'), { code: 'VAULT_REQUIRED' });
  const copied = await copyVaultRecords(vaultId, fromDb, toDb);
  prefs.set(LS_COPIED_AT, new Date().toISOString());
  return { mode, copied };
}
