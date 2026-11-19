// preload：只暴露两个方法，别的什么都不给。
// 用 CJS 是因为 sandbox: true 下 preload 只能是 CJS（Electron 的沙箱 preload 不支持 ESM）。
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('booksliteDesktop', Object.freeze({
  isDesktop: true,
  info: () => ipcRenderer.invoke('app:info'),
  openDataDir: () => ipcRenderer.invoke('app:open-data-dir'),
  chooseBackupDir: () => ipcRenderer.invoke('app:choose-backup-dir'),
  writeBackup: (dir, name, bytes) => ipcRenderer.invoke('app:write-backup', { dir, name, bytes }),
}));
