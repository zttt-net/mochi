// 前端修复验收（FE-01/02/03/04/05/06/08/09/10/11/13/14/16/17/19）
// 用法：先启动后端（例如 python server.py --port 18605 --data-dir <临时目录>），再：
//   set BASE_URL=http://127.0.0.1:18605 && node test/fix_fe_check.mjs
// 环境变量：CHROME_PATH / USER_DATA_DIR / BASE_URL / CDP_PORT
import { spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';

const CHROME = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const USER_DATA_DIR = (process.env.USER_DATA_DIR || path.join(os.tmpdir(), 'bookslite-fixfe')) + '-cdp';
const BASE = process.env.BASE_URL || 'http://127.0.0.1:8080';
const PORT = Number(process.env.CDP_PORT || 9391);

const proc = spawn(CHROME, ['--headless=new', '--disable-gpu', '--no-sandbox',
  '--disable-dev-shm-usage', '--no-first-run',
  `--remote-debugging-port=${PORT}`, `--user-data-dir=${USER_DATA_DIR}`,
  '--window-size=1440,1000', 'about:blank'], { stdio: 'ignore' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let target;
for (let i = 0; i < 60 && !target; i++) {
  try {
    const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
    target = list.find((t) => t.type === 'page');
  } catch { /* wait */ }
  if (!target) await sleep(250);
}
if (!target) { console.log('FAIL  Chrome 未就绪（检查 CHROME_PATH）'); process.exit(1); }

const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((r) => ws.addEventListener('open', r, { once: true }));
let id = 0; const pending = new Map(); const errors = [];
ws.addEventListener('message', (e) => {
  const m = JSON.parse(e.data);
  if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  if (m.method === 'Runtime.exceptionThrown') {
    errors.push(String(m.params.exceptionDetails?.exception?.description
      || m.params.exceptionDetails?.text).slice(0, 200));
  }
});
const cmd = (method, params = {}) => new Promise((res) => {
  const mid = ++id; pending.set(mid, res);
  ws.send(JSON.stringify({ id: mid, method, params }));
});
const ev = async (expression) => {
  const r = await cmd('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (r.result?.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description || 'eval');
  return r.result?.result?.value;
};
const pressEscape = async () => {
  for (const type of ['keyDown', 'keyUp']) {
    await cmd('Input.dispatchKeyEvent', { type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  }
};
const results = [];
let failed = 0;
function check(name, ok, extra = '') {
  if (!ok) failed++;
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : '  ' + extra}`);
}

await cmd('Runtime.enable'); await cmd('Page.enable'); await cmd('Network.enable');
await cmd('Page.navigate', { url: BASE + '/' });
await sleep(2200);

/* ---------- 登录 + 强制改密不可关闭（FE-05） ---------- */
async function doLogin() {
  if (!(await ev(`!!document.querySelector('#loginMask')`))) return 'already';
  for (const pwd of ['admin123', 'admin2026x']) {
    await ev(`(()=>{document.querySelector('#lgLogin').value='admin';
      document.querySelector('#lgPwd').value='${pwd}';
      document.querySelector('#lgBtn').click();})()`);
    await sleep(1700);
    if (!(await ev(`!!document.querySelector('#loginMask')`))) return pwd;
  }
  return null;
}
const loginPwd = await doLogin();
check('管理员登录', loginPwd !== null, String(loginPwd));

if (await ev(`!!document.querySelector('#pwOld')`)) {
  await pressEscape();
  await sleep(250);
  const afterEsc = await ev(`!!document.querySelector('#pwOld')`);
  await ev(`document.querySelector('.mask')?.click()`);
  await sleep(250);
  const afterMask = await ev(`!!document.querySelector('#pwOld')`);
  check('FE-05 强制改密弹窗不可关闭（Esc/遮罩）', afterEsc && afterMask, `esc=${afterEsc} mask=${afterMask}`);
  await ev(`(()=>{document.querySelector('#pwOld').value='${loginPwd}';
    document.querySelector('#pwNew').value='admin2026x';
    document.querySelector('#pwNew2').value='admin2026x';
    document.querySelector('#mOk').click();})()`);
  await sleep(3200);
} else {
  check('FE-05 强制改密弹窗不可关闭（Esc/遮罩）', true, 'SKIP 无强制改密');
}

for (let i = 0; i < 30; i++) {
  if (await ev(`document.querySelectorAll('.stat').length > 0 || document.querySelector('#view h1')`)) break;
  await sleep(400);
}
const ready = await ev(`!!document.querySelector('#view h1') || document.querySelectorAll('.stat').length > 0`);
check('应用进入首页', !!ready);

/* ---------- FE-07 本地日期 ---------- */
const localDate = await ev(`(() => { const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return { got: todayStr(), want: d.getFullYear()+'-'+p(d.getMonth()+1)+'-'+p(d.getDate()) }; })()`);
check('FE-07 todayStr 使用本地日期', localDate && localDate.got === localDate.want, JSON.stringify(localDate));

/* ---------- FE-10 / FE-11 转义 ---------- */
const escCheck = await ev(`(() => {
  const m = money(1234.5, '<img src=x onerror=1>');
  const card = reportCard({ kind: 'pnl', title: '<b>x</b>', subtitle: 's',
    columns: [{ key: 'evil', label: 'e', align: 'left' }, { key: 'amt', label: 'a', align: 'right' }],
    rows: [{ evil: '<img src=x onerror=1>', amt: '12.30' }],
    totals: [{ label: 't', value: '<i>tot</i>' }], note: '' });
  return { moneyOk: m.includes('&lt;img') && !m.includes('<img'),
           cardOk: card.includes('&lt;img') && !card.includes('<img') && !card.includes('<i>tot</i>'),
           rawMoney: m };
})()`);
check('FE-10 money() 转义 currency symbol', escCheck && escCheck.moneyOk, JSON.stringify(escCheck));
check('FE-11 reportCard 默认转义新增列/合计', escCheck && escCheck.cardOk, JSON.stringify(escCheck));

/* ---------- 全局搜索提示（FE-19） ---------- */
const search = await ev(`({ ph: document.querySelector('#globalSearch')?.placeholder || '',
  al: document.querySelector('#globalSearch')?.getAttribute('aria-label') || '' })`);
check('FE-19 搜索提示写明仅应收/应付', /应收/.test(search.ph) && /应付/.test(search.ph), JSON.stringify(search));

/* ---------- FE-13 弹窗 a11y ---------- */
await ev(`document.querySelector('[data-act="new-doc"][data-dir="AR"]')?.click()`);
await sleep(700);
const a11y = await ev(`(() => {
  const dlg = document.querySelector('.modal');
  const labels = Array.from(document.querySelectorAll('.modal .field label'));
  const linked = labels.filter((l) => l.htmlFor && document.getElementById(l.htmlFor)).length;
  return { dialog: !!dlg, role: dlg?.getAttribute('role'),
    labelled: !!dlg?.getAttribute('aria-labelledby') && !!document.getElementById(dlg.getAttribute('aria-labelledby')),
    labels: labels.length, linked };
})()`);
check('FE-13 dialog aria-labelledby', a11y && a11y.dialog && a11y.role === 'dialog' && a11y.labelled, JSON.stringify(a11y));
check('FE-13 label for/id 关联', a11y && a11y.labels > 0 && a11y.linked === a11y.labels, JSON.stringify(a11y));
await ev(`document.querySelector('.modal .btn[data-close]')?.click()`);
await sleep(300);

/* ---------- FE-04 切页签竞态 ---------- */
const race = await ev(`(async () => {
  const orig = window.fetch;
  window.fetch = (u, o) => String(u).includes('direction=AR')
    ? new Promise((res, rej) => setTimeout(() => orig(u, o).then(res, rej), 700)) : orig(u, o);
  S.route = 'ar'; S.q = ''; const p1 = refresh();
  await new Promise((r) => setTimeout(r, 60));
  S.route = 'ap'; S.limit = 100; const p2 = refresh();
  await new Promise((r) => setTimeout(r, 1600));
  window.fetch = orig;
  return { title: document.querySelector('#view h1')?.textContent || '',
           hasAR: (document.querySelector('#view')?.innerText || '').includes('应收管理') };
})()`);
check('FE-04 旧响应不覆盖新页签', race && /应付管理/.test(race.title) && !race.hasAR, JSON.stringify(race));

/* ---------- FE-08 统计口径文案 ---------- */
await ev(`location.hash='#/ar'`); await sleep(1200);
const stats = await ev(`({ head: document.querySelector('.page-head p')?.innerText || '',
  labels: Array.from(document.querySelectorAll('.stat .lbl')).map((e) => e.innerText).join('|'),
  pager: document.querySelector('.pager')?.innerText || '' })`);
check('FE-08 表头/统计标注“当前显示”', /当前显示/.test(stats.head) && /当前显示/.test(stats.labels), JSON.stringify(stats));

/* ---------- FE-19 切路由清理搜索词/limit ---------- */
await ev(`S.q='zzz'; S.limit=500; location.hash='#/cash'`);
await sleep(1200);
const cleanup = await ev(`({ q: S.q, limit: S.limit, input: document.querySelector('#globalSearch')?.value })`);
check('FE-19 切路由清理 S.q/S.limit', cleanup && cleanup.q === '' && cleanup.limit === 100 && cleanup.input === '', JSON.stringify(cleanup));

/* ---------- FE-02 全局 401 回登录页 ---------- */
await cmd('Network.clearBrowserCookies');
await ev(`api('/partners').then(() => 'ok').catch((e) => String(e.status))`);
await sleep(900);
const loggedOut = await ev(`!!document.querySelector('#loginMask')`);
check('FE-02 401 自动回登录页', loggedOut === true);
const relogin = await ev(`(() => { const l = document.querySelector('#lgLogin');
  if (!l) return 'no-form';
  l.value = 'admin'; document.querySelector('#lgPwd').value = 'admin2026x';
  document.querySelector('#lgBtn').click(); return 'clicked'; })()`);
await sleep(2600);
if (!(await ev(`!!document.querySelector('#loginMask')`))) {
  check('重新登录成功', true);
} else {
  await ev(`(()=>{document.querySelector('#lgLogin').value='admin';
    document.querySelector('#lgPwd').value='admin123'; document.querySelector('#lgBtn').click();})()`);
  await sleep(2200);
  check('重新登录成功', !(await ev(`!!document.querySelector('#loginMask')`)), String(relogin));
}
for (let i = 0; i < 20; i++) {
  if (await ev(`!!document.querySelector('#view h1')`)) break;
  await sleep(400);
}

/* ---------- 准备：创建 >100 张单据（FE-03 前置） ---------- */
const partnerId = await ev(`(S.boot.partners[0] || {}).id`);
const made = await ev(`(async () => {
  for (let i = 0; i < 101; i++) {
    await api('/docs', 'POST', { direction: 'AR', partner_id: ${Number(partnerId) || 1},
      doc_date: todayStr(), currency_code: 'CNY', amount_orig: '10.00', confirm: false });
  }
  const page = await apiList('/docs?direction=AR&limit=500');
  const oldest = page.items[page.items.length - 1];
  const firstPage = await apiList('/docs?direction=AR&limit=100');
  return { total: page.total, oldestId: oldest.id, inFirst100: firstPage.items.some((d) => d.id === oldest.id),
           oldestRaw: oldest.amount_orig_raw || oldest.amount_orig, dp: oldest.dp };
})()`);
check('FE-03 前置：创建 101 张单据', made && made.total >= 101, JSON.stringify(made));
check('FE-03 前置：目标单不在默认前 100', made && made.inFirst100 === false, JSON.stringify(made));

/* ---------- FE-03 超 100 行编辑不降级为新建 ---------- */
if (made && made.inFirst100 === false) {
  await ev(`(() => { const b = document.createElement('button');
    b.dataset.act = 'edit-doc'; b.dataset.id = String(${Number(made.oldestId)}); b.dataset.dir = 'AR';
    document.body.appendChild(b); b.click(); b.remove(); })()`);
  await sleep(1500);
  const edit = await ev(`({ title: document.querySelector('.modal-head h2')?.textContent || '',
    amount: document.querySelector('#fAmount')?.value || '',
    hasOk: !!document.querySelector('#mOk') })`);
  check('FE-03 >100 行编辑打开的是编辑弹窗', /编辑/.test(edit.title) && edit.hasOk, JSON.stringify(edit));
  check('FE-06 4 位小数回填（有 amount_orig_raw 则精确）',
    edit.amount === String(made.oldestRaw), JSON.stringify({ got: edit.amount, want: made.oldestRaw }));
  await ev(`document.querySelector('.modal .btn[data-close]')?.click()`);
  await sleep(300);
}

/* ---------- FE-09 保存防双击 ---------- */
await ev(`location.hash = '#/ar'`);
await sleep(1500);
await ev(`document.querySelector('[data-act="new-doc"][data-dir="AR"]')?.click()`);
await sleep(1000);
const dbl = await ev(`(async () => {
  const before = (await apiList('/docs?direction=AR&limit=1')).total;
  const sel = document.querySelector('#fPartner');
  const amt = document.querySelector('#fAmount');
  const ok = document.querySelector('#mOk');
  if (!sel || !amt || !ok) return { before, after: before, diff: 0, err: 'modal missing' };
  sel.selectedIndex = 1;
  amt.value = '66.66';
  ok.click(); ok.click(); ok.click();
  await new Promise((r) => setTimeout(r, 1800));
  const after = (await apiList('/docs?direction=AR&limit=1')).total;
  return { before, after, diff: after - before, modal: !!document.querySelector('#mOk') };
})()`);
check('FE-09 双击保存只创建 1 张单', dbl && dbl.diff === 1, JSON.stringify(dbl));

/* ---------- FE-14 移动端 390px ---------- */
await cmd('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
await cmd('Page.navigate', { url: BASE + '/#/dashboard' });
await sleep(2500);
const mobile = await ev(`(() => {
  const btn = document.querySelector('.topbar .btn') || document.querySelector('.btn');
  const r = btn ? btn.getBoundingClientRect() : null;
  const faint = getComputedStyle(document.documentElement).getPropertyValue('--faint').trim();
  return { sw: document.documentElement.scrollWidth, vw: window.innerWidth,
    btnH: r ? Math.round(r.height) : 0, faint,
    linkishBtns: document.querySelectorAll('button.linkish').length,
    jsLinks: document.querySelectorAll('a[href^="javascript:"]').length };
})()`);
check('FE-14 390px 无横向溢出', mobile && mobile.sw <= mobile.vw + 1, JSON.stringify(mobile));
check('FE-14 触控目标 ≥44px', mobile && mobile.btnH >= 44, JSON.stringify(mobile));
check('FE-14 --faint 对比度提升', mobile && mobile.faint === '#667085', JSON.stringify(mobile));
check('FE-17 无 javascript: 链接', mobile && mobile.jsLinks === 0, JSON.stringify(mobile));
await cmd('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });

/* ---------- FE-01 强制 2FA 弹窗可用且不可关闭（放最后，会锁住本测试实例） ---------- */
const setPolicy = await ev(`(async () => { const r = await fetch('/api/settings/security', {
  method: 'PUT', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ require_2fa_roles: 'ADMIN', public_base_url: '' }) });
  return r.status; })()`);
await sleep(400);
await ev(`location.reload()`);
await sleep(4200);
const forced = await ev(`({ modal: !!document.querySelector('.modal'),
  head: document.querySelector('.modal-head h2')?.textContent || '',
  enable: !!document.querySelector('#secEnable'),
  view: (document.querySelector('#view')?.innerText || '').slice(0, 40) })`);
check('FE-01 强制 2FA 弹窗可打开（含绑定入口）',
  forced && forced.modal && /安全设置/.test(forced.head) && forced.enable, JSON.stringify(forced));
await pressEscape();
await sleep(300);
const forcedEsc = await ev(`!!document.querySelector('.modal')`);
await ev(`document.querySelector('.mask')?.click()`);
await sleep(300);
const forcedMask = await ev(`!!document.querySelector('.modal')`);
check('FE-01/FE-05 强制 2FA 弹窗不可关闭', forcedEsc && forcedMask,
  JSON.stringify({ esc: forcedEsc, mask: forcedMask, policyStatus: setPolicy }));

/* ---------- 汇总 ---------- */
if (errors.length) {
  console.log('\n页面异常（前 5 条）：');
  errors.slice(0, 5).forEach((e) => console.log('  ' + e));
}
const pass = results.length - failed;
console.log(`\n===== 前端修复验收：${pass}/${results.length} 通过 =====`);
ws.close(); proc.kill();
process.exit(failed ? 1 : 0);
