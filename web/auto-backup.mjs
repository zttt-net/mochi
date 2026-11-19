// 自动备份：只保存加密后的 .blbk，不接触明文账本。
// 桌面端走主进程 IPC 写入用户选定目录；Web 端走 File System Access API，
// 文件句柄存在独立 IndexedDB（不含密钥、不含账本内容）。
import { prefs } from './platform.mjs';

const LS_ENABLED = 'bl.autoBackup.enabled';
const LS_INTERVAL = 'bl.autoBackup.intervalDays';
const LS_LAST = 'bl.autoBackup.lastAt';
const LS_DIR = 'bl.autoBackup.dir';
const DB_NAME = 'mochi-auto-backup';
const STORE = 'kv';

let snapshot = null;
let timer = null;
let busy = false;
let webHandle = null;

const desktop = () => !!(typeof window !== 'undefined' && window.booksliteDesktop?.writeBackup);
const filePicker = () => typeof window !== 'undefined' && typeof window.showSaveFilePicker === 'function';

export function autoBackupSupported() {
  return desktop() || filePicker();
}

export function autoBackupStatus() {
  const last = Number(prefs.get(LS_LAST) || 0);
  const intervalDays = Number(prefs.get(LS_INTERVAL) || 1);
  return {
    supported: autoBackupSupported(),
    enabled: prefs.get(LS_ENABLED) === '1',
    intervalDays,
    lastAt: last || null,
    due: !!last && Date.now() - last >= intervalDays * 86400000,
    destination: desktop() ? (prefs.get(LS_DIR) || '') : (webHandle?.name || ''),
    desktop: desktop(),
  };
}

function stamp(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
}

function openHandleDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function loadHandle() {
  if (webHandle || !filePicker()) return webHandle;
  const db = await openHandleDb();
  try {
    webHandle = await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, 'readonly');
      const req = tx.objectStore(STORE).get('fileHandle');
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error);
    });
  } finally { db.close(); }
  return webHandle;
}

async function saveHandle(handle) {
  webHandle = handle;
  const db = await openHandleDb();
  try {
    await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, 'readwrite');
      tx.objectStore(STORE).put(handle, 'fileHandle');
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
    });
  } finally { db.close(); }
}

/** 选择备份位置：桌面选目录，Web 选一个 .blbk 文件（后续覆盖写入）。 */
export async function chooseBackupDestination() {
  if (desktop()) {
    const dir = await window.booksliteDesktop.chooseBackupDir();
    if (!dir) return null;
    prefs.set(LS_DIR, dir);
    return dir;
  }
  if (!filePicker()) throw new Error('AUTO_BACKUP_UNSUPPORTED');
  const handle = await window.showSaveFilePicker({
    suggestedName: `mochi-ledger-backup-${stamp()}.blbk`,
    types: [{ description: '加密账本备份', accept: { 'application/octet-stream': ['.blbk'] } }],
  });
  await saveHandle(handle);
  return handle.name;
}

async function write(bytes, filename) {
  if (desktop()) {
    const dir = prefs.get(LS_DIR);
    if (!dir) throw new Error('AUTO_BACKUP_NO_DIR');
    const result = await window.booksliteDesktop.writeBackup(dir, filename, bytes);
    return result?.path || filename;
  }
  const handle = await loadHandle();
  if (!handle) throw new Error('AUTO_BACKUP_NO_FILE');
  const writable = await handle.createWritable();
  try { await writable.write(bytes); } finally { await writable.close(); }
  return handle.name;
}

/** 执行一次备份（或到频率才执行）；返回 {ok, skipped, path, error}。 */
export async function maybeAutoBackup({ force = false } = {}) {
  if (!snapshot) return { ok: false, skipped: true, error: 'NOT_INITIALIZED' };
  const s = autoBackupStatus();
  if (!s.enabled || !s.supported) return { ok: false, skipped: true };
  if (!force && s.lastAt && !s.due) return { ok: false, skipped: true };
  if (busy) return { ok: false, skipped: true };
  busy = true;
  try {
    const bytes = await snapshot();
    const path = await write(bytes, `mochi-ledger-backup-${stamp()}.blbk`);
    prefs.set(LS_LAST, String(Date.now()));
    prefs.set('bl.lastBackupAt', String(Date.now()));
    prefs.remove('bl.backupSnooze');
    return { ok: true, path };
  } catch (e) {
    return { ok: false, error: e?.code || e?.message || String(e) };
  } finally { busy = false; }
}

export async function enableAutoBackup() {
  if (!autoBackupSupported()) throw new Error('AUTO_BACKUP_UNSUPPORTED');
  const dest = await chooseBackupDestination();
  if (!dest) return { ok: false, cancelled: true };
  prefs.set(LS_ENABLED, '1');
  const result = await maybeAutoBackup({ force: true });
  return { ok: result.ok, destination: dest, error: result.error };
}

export function disableAutoBackup() {
  prefs.set(LS_ENABLED, '0');
}

export function setAutoBackupInterval(days) {
  const d = Math.max(1, Math.min(30, Number(days) || 1));
  prefs.set(LS_INTERVAL, String(d));
  return d;
}

/** 启动调度器：每小时检查一次是否到期；写入后由调用方再触发 maybeAutoBackup。 */
export function startAutoBackupScheduler(snapshotFn) {
  snapshot = snapshotFn;
  if (timer) clearInterval(timer);
  timer = setInterval(() => { maybeAutoBackup().catch(() => {}); }, 3600000);
  return () => { if (timer) clearInterval(timer); timer = null; };
}
