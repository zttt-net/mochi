// 共享的 CDP 驱动：给 tools/ui-*-verify.mjs 用。
// 只做「连浏览器 / 求值 / 截图 / 设文件 / 启停 Chrome」，不含任何业务断言。
import { writeFileSync, mkdirSync, existsSync, readdirSync, statSync, rmSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { join } from 'node:path';

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 结束监听指定端口的进程（仅本工具专用的调试端口，不动用户日常浏览器） */
export function killListenerOnPort(port) {
  if (process.platform !== 'win32') return;
  try {
    const out = spawnSync('netstat', ['-ano'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).stdout || '';
    const re = new RegExp(`:${port}\\s[^\\n]*LISTENING`, 'i');
    for (const line of out.split(/\r?\n/)) {
      if (!re.test(line)) continue;
      const pid = line.trim().split(/\s+/).pop();
      if (/^\d+$/.test(pid) && pid !== '0') spawnSync('taskkill', ['/PID', pid, '/T', '/F'], { stdio: 'ignore' });
    }
  } catch { /* ignore */ }
}

export async function portBusy(port) {
  try {
    await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(800) });
    return true;
  } catch { return false; }
}

/**
 * 启动无头 Chrome。profile 目录按 pid 分层且每次唯一：
 * 复用同一 --user-data-dir 时 Chrome 会恢复上次会话并忽略命令行 URL，
 * 脚本会连到一个状态未知的旧页面，表现为"所有步骤莫名其妙失败"。
 */
export async function launchChrome({ chromePath, port, runDir }) {
  if (!existsSync(chromePath)) throw new Error(`找不到 Chrome: ${chromePath}`);
  if (await portBusy(port)) {
    throw new Error(`CDP 端口 ${port} 已被占用：请先结束残留的无头 Chrome 再重跑（或换 CDP_PORT）`);
  }
  mkdirSync(runDir, { recursive: true });
  const args = [
    '--headless=new',
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${join(runDir, `chrome-profile-${process.pid}`)}`,
    '--window-size=1280,1000',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    'about:blank',
  ];
  const proc = spawn(chromePath, args, { stdio: 'ignore', windowsHide: true });

  for (let i = 0; i < 100; i += 1) {
    try {
      await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
      return proc;
    } catch { await sleep(200); }
  }
  try { proc.kill(); } catch { /* ignore */ }
  throw new Error('Chrome 未在 20s 内暴露 DevTools 端点');
}

export function stopChrome(proc, port) {
  try {
    if (proc && proc.pid) {
      if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore' });
      else proc.kill('SIGKILL');
    }
  } catch { /* ignore */ }
  // 只 kill 初始 PID 不够：Windows 上 Chrome 会把自己重拉成游离进程，继续占着调试端口
  killListenerOnPort(port);
}

export function cleanRunDir(runDir) {
  try {
    rmSync(runDir, { recursive: true, force: true });
    if (existsSync(runDir)) { rmSync(runDir, { recursive: true, force: true }); }
    return !existsSync(runDir);
  } catch { return false; }
}

/** 清掉 6 小时前的遗留轮次（中断的运行走不到 finally，会留下 17~53MB profile） */
export function sweepStale(parentDir, keepName) {
  try {
    for (const name of readdirSync(parentDir)) {
      if (name === keepName) continue;
      const p = join(parentDir, name);
      try { if (Date.now() - statSync(p).mtimeMs > 6 * 3600 * 1000) rmSync(p, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
}

export class CDP {
  constructor(port, wsUrl = null) {
    this.port = port; this.wsUrl = wsUrl; this.id = 0; this.pending = new Map(); this.errors = []; this.pageId = null;
  }

  async connect() {
    let url = this.wsUrl;
    for (let i = 0; !url && i < 80; i += 1) {
      try {
        const list = await (await fetch(`http://127.0.0.1:${this.port}/json/list`)).json();
        const page = list.find((t) => t.type === 'page');
        if (page) { url = page.webSocketDebuggerUrl; this.pageId = page.id; break; }
      } catch { /* retry */ }
      await sleep(200);
    }
    if (!url) throw new Error(`no CDP page target on :${this.port}`);
    this.ws = new WebSocket(url);
    await new Promise((r) => this.ws.addEventListener('open', r, { once: true }));
    this.ws.addEventListener('message', (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id && this.pending.has(m.id)) { this.pending.get(m.id)(m); this.pending.delete(m.id); }
      if (m.method === 'Runtime.exceptionThrown') this.errors.push(m.params.exceptionDetails?.exception?.description || 'exception');
      if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') this.errors.push(m.params.args.map((a) => a.value ?? a.description).join(' '));
      // 原生 confirm 会冻住渲染进程（hashchange 与点击都不再生效），统一自动确认
      if (m.method === 'Page.javascriptDialogOpening') this.send('Page.handleJavaScriptDialog', { accept: true }).catch(() => {});
    });
    // 浏览器崩溃/退出时 ws 静默关闭，若不放掉 pending，await 会永远挂住
    // （Node 报 "Detected unsettled top-level await" 且没有任何步骤输出）
    this.ws.addEventListener('close', () => {
      for (const fn of this.pending.values()) fn({ error: { message: 'CDP socket closed（浏览器已退出或崩溃）' } });
      this.pending.clear();
    });
    await this.send('Page.enable'); await this.send('Runtime.enable'); await this.send('DOM.enable');
    return this;
  }

  send(method, params = {}) {
    const id = ++this.id;
    this.ws.send(JSON.stringify({ id, method, params }));
    return new Promise((res, rej) => this.pending.set(id, (m) => (m.error ? rej(new Error(`${method}: ${m.error.message}`)) : res(m.result))));
  }

  async evalx(expression) {
    const r = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text || 'eval failed');
    return r.result?.value;
  }

  async goto(url) { await this.send('Page.navigate', { url }); await sleep(1200); }

  async ready() {
    for (let i = 0; i < 60; i += 1) {
      if (await this.evalx('!!window.__appReady || !!window.__appError')) return;
      await sleep(250);
    }
    throw new Error('window.__appReady 未在 15s 内出现');
  }

  async nodeId(selector) {
    const { root } = await this.send('DOM.getDocument', { depth: 0 });
    const { nodeId } = await this.send('DOM.querySelector', { nodeId: root.nodeId, selector });
    if (!nodeId) throw new Error(`selector not found: ${selector}`);
    return nodeId;
  }

  async setFile(selector, file) {
    await this.send('DOM.setFileInputFiles', { files: [file], nodeId: await this.nodeId(selector) });
  }

  async shotInto(dir, name) {
    const { data } = await this.send('Page.captureScreenshot', { format: 'png' });
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, name), Buffer.from(data, 'base64'));
    return `reports/ui/${name}`;
  }
}
