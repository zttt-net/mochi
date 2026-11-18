// 移动端渲染验证（390x844）
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// 环境变量：CHROME_PATH（浏览器路径）/ USER_DATA_DIR（CDP 用户目录）/ BASE_URL（服务地址）
const CHROME = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const USER_DATA_DIR = process.env.USER_DATA_DIR || path.join(os.tmpdir(), 'bookslite-cdp');

const PORT = Number(process.env.CDP_PORT || 9335);
const BASE = process.env.BASE_URL || 'http://127.0.0.1:8080';
const proc = spawn(CHROME, ['--headless=new', '--disable-gpu', '--no-sandbox',
  `--remote-debugging-port=${PORT}`,
  `--user-data-dir=${USER_DATA_DIR}-mobile`,
  '--window-size=390,844', 'about:blank'], { stdio: 'ignore' });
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
  return r.result?.result?.value;
};
const shot = async (name) => {
  const r = await cmd('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(`shots/${name}.png`, Buffer.from(r.result.data, 'base64'));
};

fs.mkdirSync('shots', { recursive: true });
await cmd('Runtime.enable');
await cmd('Page.enable');
await cmd('Emulation.setDeviceMetricsOverride',
  { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
await cmd('Page.navigate', { url: BASE + '/' });
await sleep(1800);

const overflow = await ev(`({
  cardW: document.querySelector('.login-card')?.getBoundingClientRect().width,
  vw: window.innerWidth,
  scrollW: document.documentElement.scrollWidth
})`);
console.log('登录页尺寸:', JSON.stringify(overflow));
await shot('m-login');

for (const pwd of ['admin123', 'admin2026x']) {
  await ev(`(()=>{document.querySelector('#lgLogin').value='admin';
    document.querySelector('#lgPwd').value='${pwd}';
    document.querySelector('#lgBtn').click();})()`);
  await sleep(1500);
  if (!(await ev(`!!document.querySelector('#loginMask')`))) break;
}
if (await ev(`!!document.querySelector('#pwOld')`)) {
  await ev(`(()=>{document.querySelector('#pwOld').value='admin123';
    document.querySelector('#pwNew').value='admin2026x';
    document.querySelector('#pwNew2').value='admin2026x';
    document.querySelector('#mOk').click();})()`);
  await sleep(2200);
}
await sleep(1200);
await shot('m-dash');
console.log('首页 scrollWidth:', await ev(`document.documentElement.scrollWidth`));

await ev(`document.querySelector('#btnMenu')?.click()`);
await sleep(500);
await shot('m-nav');
console.log('抽屉已打开:', await ev(`document.querySelector('.sidebar').classList.contains('open')`));

await ev(`document.querySelector('#navMask').click()`);
await sleep(400);
await ev(`location.hash='#/ar'`); await sleep(900);
await shot('m-ar');
console.log('应收页 scrollWidth:', await ev(`document.documentElement.scrollWidth`));
console.log('分页条:', await ev(`document.querySelector('.pager')?.innerText.replace(/
/g,' ')`));
console.log('分页条存在:', await ev(`!!document.querySelector('.pager')`));

ws.close(); proc.kill();
