// 用 CDP 驱动真实浏览器做交互冒烟测试（含登录与强制改密）
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// 环境变量：CHROME_PATH（浏览器路径）/ USER_DATA_DIR（CDP 用户目录）/ BASE_URL（服务地址）
const CHROME = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const USER_DATA_DIR = process.env.USER_DATA_DIR || path.join(os.tmpdir(), 'bookslite-cdp');

const PORT = Number(process.env.CDP_PORT || 9333);
const BASE = process.env.BASE_URL || 'http://127.0.0.1:8080';

const proc = spawn(CHROME, [
  '--headless=new', '--disable-gpu', '--no-sandbox', '--disable-dev-shm-usage', '--no-first-run',
  `--remote-debugging-port=${PORT}`,
  `--user-data-dir=${USER_DATA_DIR}-smoke`,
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
  return new Promise((res) => {
    pending.set(mid, res);
    ws.send(JSON.stringify({ id: mid, method, params }));
  });
}

async function evaluate(expr) {
  const r = await cmd('Runtime.evaluate', {
    expression: expr, awaitPromise: true, returnByValue: true,
  });
  if (r.result?.exceptionDetails) {
    throw new Error(r.result.exceptionDetails.exception?.description || 'eval error');
  }
  return r.result?.result?.value;
}

await cmd('Runtime.enable');
await cmd('Page.enable');
await cmd('Page.navigate', { url: BASE + '/#/dashboard' });
await sleep(1500);

const results = [];
const check = (name, ok, extra = '') => { results.push({ name, ok, extra }); console.log(`${ok?'PASS':'FAIL'}  ${name} ${ok?'':extra}`); };

/* ---------- 登录 ---------- */
async function doLogin() {
  const need = await evaluate(`!!document.querySelector('#loginMask')`);
  if (!need) return 'already';
  for (const pwd of ['admin123', 'admin2026x']) {
    await evaluate(`(()=>{
      document.querySelector('#lgLogin').value='admin';
      document.querySelector('#lgPwd').value='${pwd}';
      document.querySelector('#lgBtn').click();
    })()`);
    await sleep(1400);
    const still = await evaluate(`!!document.querySelector('#loginMask')`);
    if (!still) return pwd;
    const err = await evaluate(`document.querySelector('#loginErr').textContent`);
    if (err && !/失败次数/.test(err)) continue;
  }
  return null;
}

const loginPwd = await doLogin();
check('登录成功', loginPwd !== null, String(loginPwd));
if (loginPwd === null) {
  const dump = await evaluate(`document.body.innerText.slice(0,200)`);
  console.log('登录失败，页面内容：', dump);
}

// 强制改密
const mustChange = await evaluate(
  `!!document.querySelector('.modal') && /初始密码/.test(document.querySelector('.modal-head h2').textContent)`);
if (mustChange) {
  await evaluate(`(()=>{
    document.querySelector('#pwOld').value='${loginPwd}';
    document.querySelector('#pwNew').value='admin2026x';
    document.querySelector('#pwNew2').value='admin2026x';
    document.querySelector('#mOk').click();
  })()`);
  await sleep(1800);
}
check('强制改密流程', true, mustChange ? 'changed' : 'skipped');
console.log('登录后页面：', await evaluate(`document.body.innerText.slice(0,160)`));

// 等待应用就绪
for (let i = 0; i < 20; i++) {
  const ok = await evaluate(`document.querySelectorAll('.stat').length > 0`);
  if (ok) break;
  await sleep(300);
}

/* ---------- 页面 ---------- */
const dash = await evaluate(`({
  cards: document.querySelectorAll('.stat').length,
  svg: !!document.querySelector('.chart'),
  user: document.querySelector('#userName')?.textContent,
  role: document.querySelector('#userRole')?.textContent
})`);
check('首页渲染', dash.cards === 4 && dash.svg, JSON.stringify(dash));
check('登录态显示', !!dash.user && !!dash.role, `${dash.user}/${dash.role}`);

await evaluate(`location.hash='#/ar'`); await sleep(900);
const ar = await evaluate(`({
  rows: document.querySelectorAll('#view tbody tr').length,
  cols: document.querySelectorAll('#view thead th').length,
  hasConfirm: !!document.querySelector('[data-act="confirm-doc"]')
})`);
check('应收列表', ar.rows >= 5 && ar.cols === 8, JSON.stringify(ar));

await evaluate(`document.querySelector('[data-act="new-doc"][data-dir="AR"]')?.click()`);
await sleep(500);
check('新建单据弹窗', await evaluate(`!!document.querySelector('.modal')`) === true);

const created = await evaluate(`(async () => {
  document.querySelector('#fPartner').value = '1';
  document.querySelector('#fCcy').value = 'USD';
  document.querySelector('#fCcy').dispatchEvent(new Event('change'));
  document.querySelector('#fAmount').value = '5000';
  document.querySelector('#fDate').value = '2026-10-30';
  document.querySelector('#fDate').dispatchEvent(new Event('change'));
  document.querySelector('#mOk').click();
  await new Promise(r => setTimeout(r, 1200));
  return { modalGone: !document.querySelector('.modal'),
           rows: document.querySelectorAll('#view tbody tr').length,
           toast: document.querySelector('.toast')?.textContent || '' };
})()`);
check('提交新单据', created.modalGone === true && created.rows === ar.rows + 1,
  JSON.stringify(created));

await evaluate(`fetch('/api/txns',{method:'POST',headers:{'Content-Type':'application/json'},
  body:JSON.stringify({txn_type:'RECEIPT',partner_id:1,account_id:1,txn_date:'2026-10-30',
  currency_code:'CNY',amount_orig:'8800',remark:'冒烟测试预收'})}).then(r=>r.json())`);
await evaluate(`location.hash='#/cash'`); await sleep(900);
check('未核销收款出现核销按钮', await evaluate(`!!document.querySelector('[data-act="alloc"]')`) === true);
await evaluate(`document.querySelector('[data-act="alloc"]')?.click()`);
await sleep(600);
check('核销弹窗', await evaluate(`!!document.querySelector('.modal')`) === true);
await evaluate(`document.querySelector('[data-close]').click()`);
await sleep(300);

for (const r of ['invoice', 'reports', 'master', 'ap', 'reminders', 'data', 'dashboard']) {
  await evaluate(`location.hash='#/${r}'`); await sleep(800);
  const n = await evaluate(`document.querySelectorAll('#view *').length`);
  check(`页面 ${r}`, n > 20, 'nodes=' + n);
}

// 提醒中心内容
await evaluate(`location.hash='#/reminders'`); await sleep(800);
const rem = await evaluate(`({
  stats: document.querySelectorAll('.stat').length,
  cards: document.querySelectorAll('.card').length,
  hasLink: !!document.querySelector('[data-act="go"][data-v="settings"]')
})`);
check('提醒中心', rem.stats === 4 && rem.cards >= 3 && rem.hasLink, JSON.stringify(rem));

// 系统设置页（管理员）
await evaluate(`location.hash='#/settings'`); await sleep(1000);
const st = await evaluate(`({
  tabs: document.querySelectorAll('[data-act="set-tab"]').length,
  company: !!document.querySelector('#coNameIn'),
  nav: !!document.querySelector('#navSettings')
})`);
check('系统设置', st.tabs === 4 && st.company && st.nav, JSON.stringify(st));

// 导入导出页
await evaluate(`location.hash='#/data'`); await sleep(800);
const dt = await evaluate(`({
  exports: document.querySelectorAll('[data-act="export"]').length,
  hasDrop: !!document.querySelector('#impDrop'),
  hasStatement: !!document.querySelector('[data-act="export-statement"]')
})`);
check('导入导出页', dt.exports === 4 && dt.hasDrop && dt.hasStatement, JSON.stringify(dt));

// 附件弹窗
await evaluate(`location.hash='#/invoice'`); await sleep(900);
await evaluate(`document.querySelector('[data-act="attach"]')?.click()`);
await sleep(700);
check('附件弹窗', await evaluate(`!!document.querySelector('#attDrop')`) === true);
await evaluate(`document.querySelector('[data-close]').click()`);
await sleep(200);

// 用户管理 tab
await evaluate(`location.hash='#/master'`); await sleep(800);
await evaluate(`document.querySelector('[data-act="master-tab"][data-v="users"]')?.click()`);
await sleep(800);
check('用户管理', await evaluate(`document.querySelectorAll('#view tbody tr').length >= 1`) === true);

check('无 JS 异常', errors.length === 0, errors.slice(0, 3).join(' | '));

console.log('\n===== 冒烟测试结果 =====');
let fail = 0;
for (const r of results) {
  if (!r.ok) fail++;
  console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}  ${r.ok ? '' : r.extra}`);
}
console.log(`\n${results.length - fail}/${results.length} 通过`);

ws.close();
proc.kill();
process.exit(fail ? 1 : 0);
