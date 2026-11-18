// 报表中心三视图截图
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// 环境变量：CHROME_PATH（浏览器路径）/ USER_DATA_DIR（CDP 用户目录）/ BASE_URL（服务地址）
const CHROME = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const USER_DATA_DIR = process.env.USER_DATA_DIR || path.join(os.tmpdir(), 'bookslite-cdp');

const PORT = Number(process.env.CDP_PORT || 9336);
const BASE = process.env.BASE_URL || 'http://127.0.0.1:8080';
const proc = spawn(CHROME, ['--headless=new', '--disable-gpu', '--no-sandbox',
  `--remote-debugging-port=${PORT}`,
  `--user-data-dir=${USER_DATA_DIR}-reports`,
  '--window-size=1440,1200', 'about:blank'], { stdio: 'ignore' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let target;
for (let i = 0; i < 40 && !target; i++) {
  try {
    const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
    target = list.find((t) => t.type === 'page');
  } catch { /* wait */ }
  if (!target) await sleep(250);
}
const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((r) => ws.addEventListener('open', r, { once: true }));
let id = 0; const pending = new Map();
ws.addEventListener('message', (e) => {
  const m = JSON.parse(e.data);
  if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
});
const cmd = (method, params = {}) => new Promise((res) => {
  const mid = ++id; pending.set(mid, res);
  ws.send(JSON.stringify({ id: mid, method, params }));
});
const ev = async (expression) => {
  const r = await cmd('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (r.result?.exceptionDetails) throw new Error(r.result.exceptionDetails.text);
  return r.result?.result?.value;
};
const shot = async (name) => {
  const r = await cmd('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(`shots/${name}.png`, Buffer.from(r.result.data, 'base64'));
  console.log('saved', name);
};

fs.mkdirSync('shots', { recursive: true });
await cmd('Runtime.enable');
await cmd('Page.enable');
await cmd('Page.navigate', { url: BASE + '/#/reports' });
await sleep(1800);

for (const pwd of ['admin123', 'admin2026x']) {
  await ev(`(()=>{document.querySelector('#lgLogin').value='admin';
    document.querySelector('#lgPwd').value='${pwd}';
    document.querySelector('#lgBtn').click();})()`);
  await sleep(1400);
  if (!(await ev(`!!document.querySelector('#loginMask')`))) break;
}
if (await ev(`!!document.querySelector('#pwOld')`)) {
  await ev(`(()=>{document.querySelector('#pwOld').value='admin123';
    document.querySelector('#pwNew').value='admin2026x';
    document.querySelector('#pwNew2').value='admin2026x';
    document.querySelector('#mOk').click();})()`);
  await sleep(2200);
}
// 等到报表渲染
for (let i = 0; i < 30; i++) {
  if (await ev(`document.querySelectorAll('.report-card').length >= 4`)) break;
  await sleep(300);
}
// 切到「本年」让数据更完整
await ev(`document.querySelector('[data-act="range"][data-v="year"]')?.click()`);
await sleep(1200);
await shot('rep-reports');

await ev(`document.querySelector('[data-act="rep-tab"][data-v="analysis"]')?.click()`);
await sleep(1400);
await shot('rep-analysis');

await ev(`document.querySelector('[data-act="rep-tab"][data-v="ops"]')?.click()`);
await sleep(1200);
await shot('rep-ops');

ws.close(); proc.kill();
