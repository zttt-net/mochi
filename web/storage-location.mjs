// Web 存储位置：只切「加密槽所在的 IndexedDB 库」，不解密、不改密钥。
// server-sim 是本地模拟，不是真实服务器；正式云端要求见 docs/SERVER-STORAGE.md。
import { prefs } from './platform.mjs';
import { copyVaultRecords, vaultRecordStatus, readVaultRecords, writeVaultRecords } from './idb-slots.mjs';
import { serverApi } from './server-api.mjs';
import { MODE_SERVER } from '../src/storage-mode.mjs';
import { toB64, fromB64 } from '../src/vault/crypto.mjs';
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
  const [local, sim, account] = await Promise.all([
    vaultRecordStatus(vaultId, LOCAL_DB),
    vaultRecordStatus(vaultId, SIM_DB),
    serverApi.me().catch(() => ({ authenticated: false, email: '' })),
  ]);
  return {
    mode,
    account,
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

  // 进入真实服务器模式：先要求登录，再把该账套的密文记录上传。
  if (target === MODE_SERVER) {
    const me = await serverApi.me();
    if (!me.authenticated) throw Object.assign(new Error('SERVER_LOGIN_REQUIRED'), { code: 'SERVER_LOGIN_REQUIRED' });
    const reg = (await import('./vault-registry.mjs'));
    const meta = await reg.getVault(vaultId);
    if (!meta) throw Object.assign(new Error('VAULT_NOT_FOUND'), { code: 'VAULT_NOT_FOUND' });
    await serverApi.createVault({
      id: meta.id, name: meta.name, saltB64: meta.saltB64, verifierB64: meta.verifierB64,
      kdfIterations: meta.kdfIterations, createdAtUtc: meta.createdAtUtc, format: meta.format || 1,
    });
    const raw = await readVaultRecords(vaultId, dbNameFor(before));
    const records = Object.fromEntries(Object.entries(raw).map(([k, v]) => [
      k, v && v.blob instanceof Uint8Array ? { ...v, blob: toB64(v.blob) } : v,
    ]));
    const cur = await serverApi.getRecords(vaultId);
    await serverApi.putRecords(vaultId, Number(cur.version || 0), records);
    prefs.set(LS_MODE, target);
    prefs.set(LS_COPIED_AT, new Date().toISOString());
    return { changed: true, mode: target, copied: Object.keys(records).length };
  }

  // 离开真实服务器模式：先把密文下载回目标 IndexedDB。
  if (before === MODE_SERVER) {
    const me = await serverApi.me();
    if (!me.authenticated) throw Object.assign(new Error('SERVER_LOGIN_REQUIRED'), { code: 'SERVER_LOGIN_REQUIRED' });
    const cur = await serverApi.getRecords(vaultId);
    const records = Object.fromEntries(Object.entries(cur.records || {}).map(([k, v]) => [
      k, v && typeof v.blob === 'string' ? { ...v, blob: fromB64(v.blob) } : v,
    ]));
    const written = await writeVaultRecords(vaultId, records, dbNameFor(target));
    prefs.set(LS_MODE, target);
    prefs.set(LS_COPIED_AT, new Date().toISOString());
    return { changed: true, mode: target, copied: written };
  }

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
