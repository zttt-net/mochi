// 麻薯账本（Mochi）桌面壳 · Electron 主进程
//
// 职责边界：只加壳，不改业务。web/ 与 src/ 一行不动，靠 app:// 协议把现有
// 原生 ESM + WASM + WebCrypto 的页面原样跑起来。
//
// 硬约束：零联网。所有非 app:// 请求在 webRequest 层直接取消，并在协议响应里
// 下发 CSP connect-src 'none' 做第二道保险。
import { app, BrowserWindow, Menu, dialog, shell, session, ipcMain, screen } from 'electron';
import path from 'node:path';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { registerPrivilegedScheme, installProtocolHandler, ENTRY_URL, ORIGIN, SCHEME } from './protocol.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = process.env.MOCHI_APP_ROOT || process.env.BOOKSLITE_APP_ROOT
  ? path.resolve(process.env.MOCHI_APP_ROOT || process.env.BOOKSLITE_APP_ROOT)
  : (app.isPackaged ? app.getAppPath() : path.resolve(HERE, '..'));

const PRODUCT_NAME = '麻薯账本（Mochi）';
const APP_ID = 'app.mochi.ledger';           // 与 electron-builder.yml 的 appId 保持一致
const DATA_DIR_NAME = 'MochiLedger';         // 目录名保持 ASCII，显示名才用中文

// 旧品牌（BookslitePersonal）时期的数据目录：首次启动时原地改名，账本一条不丢
const APP_DATA = app.getPath('appData');
const OLD_DATA_DIR = path.join(APP_DATA, 'BookslitePersonal');
const DATA_DIR = process.env.MOCHI_USER_DATA || process.env.BOOKSLITE_USER_DATA
  ? path.resolve(process.env.MOCHI_USER_DATA || process.env.BOOKSLITE_USER_DATA)
  : path.join(APP_DATA, DATA_DIR_NAME);

if (!process.env.MOCHI_USER_DATA && !process.env.BOOKSLITE_USER_DATA &&
    !fs.existsSync(DATA_DIR) && fs.existsSync(OLD_DATA_DIR)) {
  try {
    fs.renameSync(OLD_DATA_DIR, DATA_DIR);
  } catch { /* 改名失败就让用户接着用旧目录，下次再说 */ }
}

const LOG_DIR = path.join(DATA_DIR, 'logs');
const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');
const LOG_MAX_BYTES = 5 * 1024 * 1024;

// 自动保存目录：仅用于自动化冒烟（无头环境点不了系统对话框），正常运行时为空 → 弹系统对话框
const AUTO_SAVE_DIR = process.env.MOCHI_AUTO_SAVE_DIR || process.env.BOOKSLITE_AUTO_SAVE_DIR || '';

app.setName('Mochi');
app.setAppUserModelId(APP_ID);   // 任务栏归组/通知归属都靠它，必须与 appId 一致
app.setPath('userData', DATA_DIR);

const state = {
  win: null,
  settings: { window: null, lastSaveDir: '' },
  blocked: 0,
  downloads: 0,
};

/* ---------------------------------------------------------------- 基础工具 */

function ensureDirs() {
  for (const d of [DATA_DIR, LOG_DIR]) {
    try { fs.mkdirSync(d, { recursive: true }); } catch { /* 权限问题不阻塞启动 */ }
  }
}

function log(line) {
  const msg = `[${new Date().toISOString()}] ${line}\n`;
  try {
    const f = path.join(LOG_DIR, 'main.log');
    if (fs.existsSync(f) && fs.statSync(f).size > LOG_MAX_BYTES) {
      fs.renameSync(f, path.join(LOG_DIR, 'main.1.log'));
    }
    fs.appendFileSync(f, msg);
  } catch { /* 日志失败不影响主流程 */ }
  if (!app.isPackaged) process.stdout.write(msg);
}

function readSettings() {
  try {
    const raw = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'));
    state.settings.window = raw.window ?? null;
    state.settings.lastSaveDir = typeof raw.lastSaveDir === 'string' ? raw.lastSaveDir : '';
  } catch { /* 首次运行或文件损坏，用默认值 */ }
}

function writeSettings() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(SETTINGS_FILE, JSON.stringify(state.settings, null, 2));
  } catch (e) {
    log(`设置写入失败：${e.message}`);
  }
}

function readBuildInfo() {
  const info = { commit: 'dev', sqljs: '1.16.0', builtAt: '' };
  for (const p of [path.join(APP_ROOT, 'build-info.json'), path.join(HERE, 'build-info.json')]) {
    try {
      Object.assign(info, JSON.parse(fs.readFileSync(p, 'utf8')));
      break;
    } catch { /* 没有就用默认值 */ }
  }
  return info;
}

/* ---------------------------------------------------------------- 零联网 */

function lockDownNetwork(ses) {
  ses.webRequest.onBeforeRequest((details, cb) => {
    const u = details.url;
    // 允许：自家协议、devtools 自身、页面内联资源（blob:/data: 只在本机内存里）
    if (u.startsWith(`${SCHEME}://${'bookslite'}`) || u.startsWith('devtools://') ||
        u.startsWith('data:') || u.startsWith('blob:') || u.startsWith('chrome-extension://')) {
      return cb({ cancel: false });
    }
    state.blocked += 1;
    log(`拦截外部请求（第 ${state.blocked} 次）：${u}`);
    return cb({ cancel: true });
  });

  // 权限一律拒绝：这个应用不需要摄像头/麦克风/定位/通知/剪贴板读取
  ses.setPermissionRequestHandler((_wc, permission, callback) => {
    log(`拒绝权限请求：${permission}`);
    callback(false);
  });
  ses.setPermissionCheckHandler(() => false);
}

/* ---------------------------------------------------------------- 窗口 */

function restoreBounds() {
  const def = { width: 1180, height: 820 };
  const saved = state.settings.window;
  if (!saved || !Number.isFinite(saved.width) || !Number.isFinite(saved.height)) return def;
  const bounds = {
    width: Math.max(saved.width, 900),
    height: Math.max(saved.height, 620),
  };
  // 只接受仍然落在某块显示器上的位置，否则回到居中（拔掉外接屏的常见场景）
  if (Number.isFinite(saved.x) && Number.isFinite(saved.y)) {
    const area = screen.getDisplayMatching({ x: saved.x, y: saved.y, width: bounds.width, height: bounds.height }).workArea;
    const visible = saved.x + 80 < area.x + area.width && saved.y + 40 < area.y + area.height &&
      saved.x + bounds.width > area.x + 80 && saved.y >= area.y - 20;
    if (visible) { bounds.x = saved.x; bounds.y = saved.y; }
  }
  return bounds;
}

function persistBounds(win) {
  if (!win || win.isDestroyed() || win.isMinimized()) return;
  const b = win.getNormalBounds ? win.getNormalBounds() : win.getBounds();
  state.settings.window = { x: b.x, y: b.y, width: b.width, height: b.height, maximized: win.isMaximized() };
  writeSettings();
}

function createWindow() {
  const bounds = restoreBounds();
  const win = new BrowserWindow({
    ...bounds,
    minWidth: 900,
    minHeight: 620,
    show: true,
    backgroundColor: '#f6f8fb',
    title: PRODUCT_NAME,
    // Windows 的任务栏/标题栏图标来自 exe 内嵌资源（electron-builder 用 icon.ico 注入），
    // 这里显式给一份是给 Linux/其他平台用，同时保证开发态也有图标。
    icon: path.join(APP_ROOT, 'desktop', 'resources', 'icon.png'),
    autoHideMenuBar: false,
    webPreferences: {
      preload: path.join(HERE, 'preload.cjs'),
      contextIsolation: true,   // 必须
      nodeIntegration: false,   // 必须
      sandbox: true,            // 必须
      webSecurity: true,
      spellcheck: false,
      devTools: !app.isPackaged,
    },
  });
  state.win = win;

  // 立即显示窗口：首屏闪屏已内联在 index.html，不必等 47 个模块 load 完再 show。
  // 否则用户会先看到约 0.4–0.7s 的空白/延迟，感知上像"卡住了"。
  if (state.settings.window?.maximized) win.maximize();
  win.show();
  win.on('resize', () => persistBounds(win));
  win.on('move', () => persistBounds(win));
  win.on('close', () => persistBounds(win));
  win.on('closed', () => { state.win = null; });

  win.webContents.on('render-process-gone', (_e, d) => log(`渲染进程退出：${d.reason}`));
  win.webContents.on('preload-error', (_e, p, err) => log(`preload 出错 ${p}: ${err.message}`));

  win.loadURL(ENTRY_URL).catch((e) => log(`加载失败：${e.message}`));
  return win;
}

/* ---------------------------------------------------------------- 菜单 */

const DOCS = {
  licenses: { file: 'THIRD-PARTY.md', label: '第三方许可' },
  copyright: { file: 'COPYRIGHT.md', label: '版权声明' },
  privacy: { file: 'PRIVACY.md', label: '隐私协议' },
};

async function openDoc(kind) {
  const doc = DOCS[kind];
  try {
    const target = path.join(os.tmpdir(), `mochi-${doc.file}`);
    // asar 内的文件不能直接被外部程序打开；先整份读出来再落盘（copyFile 对 asar 不可靠）
    await fsp.writeFile(target, await fsp.readFile(path.join(APP_ROOT, 'docs', doc.file)));
    await shell.openPath(target);
  } catch (e) {
    dialog.showMessageBox({ type: 'warning', message: `打不开${doc.label}文件`, detail: e.message });
  }
}

const openLicenses = () => openDoc('licenses');
const openCopyright = () => openDoc('copyright');
const openPrivacy = () => openDoc('privacy');

function showAbout() {
  const bi = readBuildInfo();
  const detail = [
    `版本 ${app.getVersion()}（${bi.commit}${bi.builtAt ? ` · ${bi.builtAt}` : ''}）`,
    `Electron ${process.versions.electron} · Chromium ${process.versions.chrome}`,
    `Node ${process.versions.node} · SQLite(WASM) sql.js ${bi.sqljs}`,
    '',
    `数据目录：${DATA_DIR}`,
    '离线可用 · 零网络请求 · 无遥测 · 无自动更新',
    '',
    '账本整体 AES-GCM-256 加密，只在解锁后于内存中解密。',
  ].join('\n');

  dialog.showMessageBox(state.win ?? undefined, {
    type: 'info',
    title: '关于麻薯账本',
    message: `${PRODUCT_NAME} ${app.getVersion()}`,
    detail,
    buttons: ['确定', '第三方许可'],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
  }).then(({ response }) => { if (response === 1) openLicenses(); });
}

function openPathWithLog(target, label) {
  shell.openPath(target).then((err) => {
    if (err) dialog.showMessageBox({ type: 'warning', message: `打不开${label}`, detail: err });
  });
}

function buildMenu() {
  const isDev = !app.isPackaged;
  const template = [
    {
      label: '文件',
      submenu: [
        {
          label: '打开数据目录',
          accelerator: 'CmdOrCtrl+Shift+D',
          click: () => openPathWithLog(DATA_DIR, '数据目录'),
        },
        {
          label: '打开日志目录',
          click: () => openPathWithLog(LOG_DIR, '日志目录'),
        },
        { type: 'separator' },
        { label: '退出', accelerator: 'Alt+F4', role: 'quit' },
      ],
    },
    {
      label: '编辑',
      submenu: [
        { label: '撤销', role: 'undo' },
        { label: '重做', role: 'redo' },
        { type: 'separator' },
        { label: '剪切', role: 'cut' },
        { label: '复制', role: 'copy' },
        { label: '粘贴', role: 'paste' },
        { label: '全选', role: 'selectAll' },
      ],
    },
    {
      label: '视图',
      submenu: [
        { label: '重新加载', role: 'reload' },
        { type: 'separator' },
        { label: '实际大小', role: 'resetZoom' },
        { label: '放大', role: 'zoomIn' },
        { label: '缩小', role: 'zoomOut' },
        { type: 'separator' },
        { label: '全屏', role: 'togglefullscreen' },
        ...(isDev ? [{ label: '开发者工具', role: 'toggleDevTools' }] : []),
      ],
    },
    {
      label: '帮助',
      submenu: [
        { label: '关于麻薯账本', click: showAbout },
        { label: '隐私协议', click: openPrivacy },
        { label: '版权声明', click: openCopyright },
        { label: '第三方许可', click: openLicenses },
        { type: 'separator' },
        { label: '打开数据目录', click: () => openPathWithLog(DATA_DIR, '数据目录') },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

/* ---------------------------------------------------------------- 另存为 */

function wireDownloads(ses) {
  ses.on('will-download', (event, item) => {
    state.downloads += 1;
    const filename = item.getFilename() || 'bookslite-export';

    if (AUTO_SAVE_DIR) {
      // 自动化冒烟路径：不弹对话框
      fs.mkdirSync(AUTO_SAVE_DIR, { recursive: true });
      item.setSavePath(path.join(AUTO_SAVE_DIR, filename));
    } else {
      const dir = state.settings.lastSaveDir && fs.existsSync(state.settings.lastSaveDir)
        ? state.settings.lastSaveDir
        : app.getPath('documents');
      // 不调 setSavePath → Electron 走原生「另存为」对话框
      item.setSaveDialogOptions({
        title: '保存',
        defaultPath: path.join(dir, filename),
        buttonLabel: '保存',
      });
    }

    item.once('done', (_e, status) => {
      const saved = item.getSavePath();
      log(`下载结束：${status} → ${saved || '(未保存)'}`);
      if (status === 'completed' && saved) {
        state.settings.lastSaveDir = path.dirname(saved);
        writeSettings();
      }
    });
  });
}

/* ---------------------------------------------------------------- 生命周期 */

registerPrivilegedScheme();

if (!app.requestSingleInstanceLock()) {
  // 便携版双击第二次、或安装版从开始菜单再开一次：只聚焦已有窗口
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!state.win) return;
    if (state.win.isMinimized()) state.win.restore();
    state.win.show();
    state.win.focus();
  });

  app.on('web-contents-created', (_e, contents) => {
    // 不开新窗口、不挂 webview、不外跳
    contents.setWindowOpenHandler(() => ({ action: 'deny' }));
    contents.on('will-navigate', (e, url) => {
      if (!url.startsWith(ORIGIN)) {
        e.preventDefault();
        log(`阻止导航：${url}`);
      }
    });
    contents.on('will-attach-webview', (e) => { e.preventDefault(); });
  });

  ipcMain.handle('app:info', () => {
    const bi = readBuildInfo();
    return {
      version: app.getVersion(),
      commit: bi.commit,
      builtAt: bi.builtAt,
      electron: process.versions.electron,
      chrome: process.versions.chrome,
      node: process.versions.node,
      sqljs: bi.sqljs,
      dataDir: DATA_DIR,
      packaged: app.isPackaged,
    };
  });

  ipcMain.handle('app:open-data-dir', async () => {
    const err = await shell.openPath(DATA_DIR);
    return { ok: !err, error: err || '' };
  });

  ipcMain.handle('app:choose-backup-dir', async () => {
    const r = await dialog.showOpenDialog(state.win ?? undefined, {
      title: '选择自动备份文件夹',
      properties: ['openDirectory', 'createDirectory'],
    });
    return r.canceled ? null : r.filePaths[0];
  });

  ipcMain.handle('app:write-backup', async (_event, { dir, name, bytes }) => {
    // 只允许写用户明确选过的目录里的单个文件，且文件名不能带路径分隔符。
    if (!dir || typeof dir !== 'string') throw new Error('INVALID_BACKUP_DIR');
    if (!name || path.basename(name) !== name || !name.endsWith('.blbk')) throw new Error('INVALID_BACKUP_NAME');
    await fsp.mkdir(dir, { recursive: true });
    const target = path.join(dir, name);
    await fsp.writeFile(target, Buffer.from(bytes));
    return { ok: true, path: target };
  });

  app.whenReady().then(async () => {
    ensureDirs();
    readSettings();
    log(`启动 v${app.getVersion()} · data=${DATA_DIR} · packaged=${app.isPackaged}`);

    installProtocolHandler({ root: APP_ROOT });
    lockDownNetwork(session.defaultSession);
    wireDownloads(session.defaultSession);
    buildMenu();
    createWindow();

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });

  app.on('window-all-closed', () => {
    persistBounds(state.win);
    app.quit();
  });
}
