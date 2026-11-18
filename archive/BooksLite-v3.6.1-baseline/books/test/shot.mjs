// 登录后批量截取页面
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// 环境变量：CHROME_PATH（浏览器路径）/ USER_DATA_DIR（CDP 用户目录）/ BASE_URL（服务地址）
const CHROME = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const USER_DATA_DIR = process.env.USER_DATA_DIR || path.join(os.tmpdir(), 'bookslite-cdp');

const PORT = Number(process.env.CDP_PORT || 9334);
const BASE = process.env.BASE_URL || 'http://127.0.0.1:8080';
const proc = spawn(CHROME, ['--headless=new', '--disable-gpu', '--no-sandbox',
  `--remote-debugging-port=${PORT}`,
  `--user-data-dir=${USER_DATA_DIR}-shot`,
  '--window-size=1440,1000', 'about:blank'], { stdio: 'ignore' });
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

fs.mkdirSync('shots', { recursive: true });
await cmd('Runtime.enable');
await cmd('Page.enable');
await cmd('Page.navigate', { url: BASE + '/#/dashboard' });
await sleep(1600);

// 登录页截图
let shot = await cmd('Page.captureScreenshot', { format: 'png' });
fs.writeFileSync('shots/login.png', Buffer.from(shot.result.data, 'base64'));

for (const pwd of ['admin123', 'admin2026x']) {
  await ev(`(()=>{document.querySelector('#lgLogin').value='admin';
    document.querySelector('#lgPwd').value='${pwd}';
    document.querySelector('#lgBtn').click();})()`);
  await sleep(1500);
  if (!(await ev(`!!document.querySelector('#loginMask')`))) break;
}
// 强制改密
if (await ev(`!!document.querySelector('#pwOld')`)) {
  await ev(`(()=>{document.querySelector('#pwOld').value='admin123';
    document.querySelector('#pwNew').value='admin2026x';
    document.querySelector('#pwNew2').value='admin2026x';
    document.querySelector('#mOk').click();})()`);
  await sleep(2000);
}
// 等到看板真正渲染出来再截图，避免改密后跳转的空窗期
for (let i = 0; i < 24; i++) {
  if (await ev(`document.querySelectorAll('.stat').length > 0`)) break;
  await sleep(300);
}

for (const [route, name] of [['dashboard', 'dash'], ['ar', 'ar'], ['master', 'partners'], ['reminders', 'reminders'],
  ['data', 'data'], ['master', 'users']]) {
  await ev(`location.hash='#/${route}'`);
  await sleep(1000);
  if (name === 'users') {
    await ev(`document.querySelector('[data-act="master-tab"][data-v="users"]')?.click()`);
    await sleep(800);
  }
  shot = await cmd('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(`shots/${name}.png`, Buffer.from(shot.result.data, 'base64'));
  console.log('saved', name);
}

// 附件弹窗
await ev(`location.hash='#/invoice'`); await sleep(900);
await ev(`document.querySelector('[data-act="attach"]')?.click()`);
await sleep(700);
shot = await cmd('Page.captureScreenshot', { format: 'png' });
fs.writeFileSync('shots/attach.png', Buffer.from(shot.result.data, 'base64'));
console.log('saved attach');

ws.close(); proc.kill();
