// 系统设置页截图：验证公司信息 / 推送 / 安全 / 账套四个页签的排版
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// 环境变量：CHROME_PATH（浏览器路径）/ USER_DATA_DIR（CDP 用户目录）/ BASE_URL（服务地址）
const CHROME = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const USER_DATA_DIR = process.env.USER_DATA_DIR || path.join(os.tmpdir(), 'bookslite-cdp');

const PORT = Number(process.env.CDP_PORT || 9344);
const BASE = process.env.BASE_URL || process.env.BASE || 'http://127.0.0.1:8080';
const LEDGER = process.env.LEDGER || '2026';
const ADMIN_PWD = process.env.ADMIN_PWD || 'Main2026x';

const proc = spawn(CHROME, [
  '--headless=new', '--disable-gpu', '--no-sandbox', `--remote-debugging-port=${PORT}`,
  `--user-data-dir=${USER_DATA_DIR}-shot-settings`,
  '--window-size=1440,1000', 'about:blank',
], { stdio: 'ignore' });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function targets() {
  for (let i = 0; i < 40; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
      const p = list.find((t) => t.type === 'page');
      if (p) return p;
    } catch { /* retry */ }
    await sleep(250);
  }
  throw new Error('chrome 未就绪');
}

const page = await targets();
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((r) => ws.addEventListener('open', r, { once: true }));

let id = 0;
const pending = new Map();
const errors = [];
ws.addEventListener('message', (ev) => {
  const m = JSON.parse(ev.data);
  if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  if (m.method === 'Runtime.exceptionThrown') {
    errors.push('EXC: ' + (m.params.exceptionDetails?.exception?.description
      || m.params.exceptionDetails?.text));
  }
  if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') {
    errors.push('CONSOLE: ' + m.params.args.map((a) => a.value || a.description).join(' '));
  }
});

function cmd(method, params = {}) {
  const mid = ++id;
  return new Promise((res) => { pending.set(mid, res); ws.send(JSON.stringify({ id: mid, method, params })); });
}

async function evaluate(expr) {
  const r = await cmd('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
  if (r.result?.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description || 'eval error');
  return r.result?.result?.value;
}

async function shot(name) {
  const r = await cmd('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
  const fs = await import('node:fs');
  fs.writeFileSync(`shots/${name}.png`, Buffer.from(r.result.data, 'base64'));
  console.log('shot', name);
}

await cmd('Runtime.enable');
await cmd('Page.enable');
await cmd('Page.navigate', { url: BASE + '/' });
await sleep(1800);

const need = await evaluate(`!!document.querySelector('#loginMask')`);
if (need) {
  const hasSel = await evaluate(`(()=>{const w=document.querySelector('#lgLedgerWrap');
    return !!w && w.style.display !== 'none';})()`);
  if (hasSel) {
    await evaluate(`(()=>{const s=document.querySelector('#lgLedger');
      s.value='${LEDGER}'; s.dispatchEvent(new Event('change'));})()`);
    await sleep(600);
  }
  for (const pwd of [ADMIN_PWD, 'admin123']) {
    await evaluate(`(()=>{document.querySelector('#lgLogin').value='admin';
      document.querySelector('#lgPwd').value='${pwd}';
      document.querySelector('#lgBtn').click();})()`);
    await sleep(2000);
    const still = await evaluate(`!!document.querySelector('#loginMask')`);
    if (!still) break;
    console.log('login err:', await evaluate(`document.querySelector('#loginErr').textContent`));
  }
}
console.log('login ok?', await evaluate(`!document.querySelector('#loginMask')`));

await evaluate(`location.hash = '#/settings'`);
await sleep(1500);

for (const [tab, name] of [['company', 'set-company'], ['push', 'set-push'],
  ['security', 'set-security'], ['ledger', 'set-ledger']]) {
  await evaluate(`(()=>{const b=document.querySelector('[data-act="set-tab"][data-v="${tab}"]');
    if(b) b.click();})()`);
  await sleep(900);
  await shot(name);
}

console.log('errors:', errors.length ? errors : 'none');
ws.close();
proc.kill();
process.exit(0);
