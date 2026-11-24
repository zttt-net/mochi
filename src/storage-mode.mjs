// 存储位置（纯计算）：local = 本机 IndexedDB；server-sim = 本机第二个 IndexedDB，
// 仅用于**本地模拟**「服务器存储」，不是真实云端。真实云端要求见 docs/SERVER-STORAGE.md。
export const MODE_LOCAL = 'local';
export const MODE_SERVER_SIM = 'server-sim';
export const MODE_SERVER = 'server';
export const LOCAL_DB = 'bookslite';
export const SIM_DB = 'mochi-server-sim';
export const LS_MODE = 'bl.storage.mode';
export const LS_COPIED_AT = 'bl.storage.lastCopiedAt';

export function normalizeMode(value) {
  return value === MODE_SERVER_SIM || value === MODE_SERVER ? value : MODE_LOCAL;
}

export function dbNameFor(mode) {
  // 真实服务器模式仍以本机库作为工作副本；服务端存加密槽的权威副本。
  return normalizeMode(mode) === MODE_SERVER_SIM ? SIM_DB : LOCAL_DB;
}

/** 对外/UI 文案：simulated 必须为真，避免把本地模拟误认为真实服务器。 */
export function describeMode(mode, lang = 'zh') {
  const normalized = normalizeMode(mode);
  if (normalized === MODE_SERVER) {
    return lang === 'en'
      ? { label: 'Server (self-hosted)', simulated: false, hint: 'Encrypted slots are stored by your own server account.' }
      : { label: '服务器（自托管）', simulated: false, hint: '加密账本槽由你自己的服务器账号保存。' };
  }
  if (normalized === MODE_SERVER_SIM) {
    return lang === 'en'
      ? { label: 'Server (local simulation)', simulated: true, hint: 'Stored in a second local IndexedDB. NOT real cloud storage.' }
      : { label: '服务器（本地模拟）', simulated: true, hint: '保存在本机第二个 IndexedDB，不是真实云端。' };
  }
  return lang === 'en'
    ? { label: 'This device', simulated: false, hint: 'Stored in this browser IndexedDB on this device.' }
    : { label: '本机', simulated: false, hint: '保存在本浏览器的 IndexedDB，仅在当前设备。' };
}

export function isServerSim(mode) {
  return normalizeMode(mode) === MODE_SERVER_SIM;
}
export function isRealServer(mode) {
  return normalizeMode(mode) === MODE_SERVER;
}
