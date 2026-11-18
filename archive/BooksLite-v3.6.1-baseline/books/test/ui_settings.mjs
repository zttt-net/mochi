// UI 验证：系统设置页新增账套 + 公司信息保存
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// 环境变量：CHROME_PATH（浏览器路径）/ USER_DATA_DIR（CDP 用户目录）/ BASE_URL（服务地址）
const CHROME = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const USER_DATA_DIR = process.env.USER_DATA_DIR || path.join(os.tmpdir(), 'bookslite-cdp');

const PORT = Number(process.env.CDP_PORT || 9377);
const BASE = process.env.BASE_URL || 'http://127.0.0.1:8080';

const proc = spawn(CHROME, ['--headless=new', '--disable-gpu', '--no-sandbox',
  `--remote-debugging-port=${PORT}`, `--user-data-dir=${USER_DATA_DIR}-ui-settings`,
  '--window-size=1440,1000', 'about:blank'], { stdio: 'ignore' });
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
  throw new Error('no chrome');
}
const page = await targets();
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((r) => ws.addEventListener('open', r, { once: true }));
let id = 0; const pending = new Map(); const errors = [];
ws.addEventListener('message', (ev) => {
  const m = JSON.parse(ev.data);
  if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  if (m.method === 'Runtime.exceptionThrown') {
    errors.push('EXC: ' + (m.params.exceptionDetails?.exception?.description || m.params.exceptionDetails?.text));
  }
  if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') {
    errors.push('CONSOLE: ' + m.params.args.map((a) => a.value || a.description).join(' '));
  }
});
const cmd = (method, params = {}) => new Promise((res) => {
  const mid = ++id; pending.set(mid, res); ws.send(JSON.stringify({ id: mid, method, params }));
});
async function ev(expr) {
  const r = await cmd('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
  if (r.result?.exceptionDetails) return 'EXC ' + (r.result.exceptionDetails.exception?.description || '').slice(0, 200);
  return r.result?.result?.value;
}
const check = (n, ok, extra = '') => console.log(`${ok ? 'PASS' : 'FAIL'}  ${n} ${ok ? '' : extra}`);

await cmd('Runtime.enable'); await cmd('Page.enable');
await cmd('Page.navigate', { url: BASE + '/' });
await sleep(1800);

// 首次启动 admin/admin123，需强制改密
await ev(`(()=>{document.querySelector('#lgLogin').value='admin';
  document.querySelector('#lgPwd').value='admin123';
  document.querySelector('#lgBtn').click();})()`);
await sleep(1600);
const pwdModal = await ev(`!!document.querySelector('#pwOld')`);
check('弹出强制改密', pwdModal);
if (pwdModal) {
  await ev(`(()=>{document.querySelector('#pwOld').value='admin123';
    document.querySelector('#pwNew').value='Admin2026x';
    document.querySelector('#pwNew2').value='Admin2026x';
    document.querySelector('#mOk').click();})()`);
  await sleep(2600);
}
check('进入系统', await ev(`!!document.querySelector('#navSettings')`));
await sleep(1200);
console.log('hash:', await ev(`location.hash`), 'view head:', await ev(`document.querySelector('#view')?.innerText?.slice(0,60)`));

await ev(`location.hash='#/settings'`); await sleep(1600);
console.log('after nav view head:', await ev(`document.querySelector('#view')?.innerText?.slice(0,80)`));
console.log('has coNameIn:', await ev(`!!document.querySelector('#coNameIn')`));

// 公司信息保存
await ev(`(()=>{document.querySelector('#coNameIn').value='UI 测试公司';
  document.querySelector('#coTax').value='91440300UITEST';
  document.querySelector('[data-act="company-save"]').click();})()`);
await sleep(1200);
check('公司名已保存', (await ev(`document.querySelector('#coName')?.textContent`)) === 'UI 测试公司');

// 新增账套
await ev(`(()=>{document.querySelector('[data-act="set-tab"][data-v="ledger"]').click();})()`);
await sleep(900);
await ev(`(()=>{document.querySelector('[data-act="ledger-new"]').click();})()`);
await sleep(600);
check('新增账套弹窗', await ev(`!!document.querySelector('#lgCode')`));
await ev(`(()=>{document.querySelector('#lgName').value='演示账套';
  document.querySelector('#lgCode').value='demo01';
  document.querySelector('.modal-foot .btn.primary, .modal .btn.primary')?.click();})()`);
await sleep(1800);
const rows = await ev(`Array.from(document.querySelectorAll('#setBody table tbody tr'))
  .map(r=>r.innerText.replace(/\\s+/g,' ')).join(' | ')`);
check('账套已创建', /demo01/.test(rows || ''), rows);

await ev(`location.hash='#/settings'`); await sleep(900);
const shot = await cmd('Page.captureScreenshot', { format: 'png' });
fs.writeFileSync('shots/ui-ledger-created.png', Buffer.from(shot.result.data, 'base64'));
console.log('errors:', errors.length ? errors : 'none');
ws.close(); proc.kill(); process.exit(0);
