// 报表中心 UI 溢出审计：3 种分辨率 × 3 个页签，截图 + 量化溢出
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const CHROME = process.env.CHROME_PATH;
const BASE = process.env.BASE_URL || 'http://127.0.0.1:8100';
const PORT = Number(process.env.CDP_PORT || 9401);
const OUT = process.env.OUT_DIR || path.resolve('.ui-audit');
const USER_DIR = path.join(OUT, 'profile');

fs.mkdirSync(OUT, { recursive: true });
const proc = spawn(CHROME, ['--headless=new', '--disable-gpu', '--no-sandbox',
  '--disable-dev-shm-usage', `--remote-debugging-port=${PORT}`,
  `--user-data-dir=${USER_DIR}`, '--window-size=1440,900', 'about:blank'], { stdio: 'ignore' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let target;
for (let i = 0; i < 60 && !target; i++) {
  try {
    const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
    target = list.find((t) => t.type === 'page');
  } catch { /* wait */ }
  if (!target) await sleep(300);
}
if (!target) { console.error('无法连接浏览器'); process.exit(1); }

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
  if (r.result?.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails).slice(0, 300));
  return r.result?.result?.value;
};

await cmd('Page.enable');
await cmd('Runtime.enable');

// 登录（演示库初始密码 admin123，首次强制改密后会话会轮换，需重新登录）
await cmd('Page.navigate', { url: BASE + '/' });
await sleep(1800);
const login = await ev(`(async () => {
  const post = (p, b) => fetch(p, {method:'POST', headers:{'Content-Type':'application/json'},
    body: JSON.stringify(b)}).then(async (r) => ({status:r.status, body: await r.json()}));
  let r = await post('/api/auth/login', {login:'admin', password:'admin123'});
  if (r.status !== 200) {
    // 上次审计已改过密码
    r = await post('/api/auth/login', {login:'admin', password:'Admin#2026abc'});
  }
  if (r.status === 200 && r.body.must_change_pwd) {
    const ch = await post('/api/auth/password',
      {old_password:'admin123', new_password:'Admin#2026abc'});
    if (ch.status !== 200) return {step:'change', ...ch};
    r = await post('/api/auth/login', {login:'admin', password:'Admin#2026abc'});
  }
  const boot = await fetch('/api/bootstrap').then((x) => x.status);
  return {status:r.status, bootstrap:boot, err:r.body.error};
})()`);
console.log('登录:', JSON.stringify(login));
if (login.status !== 200 || login.bootstrap !== 200) {
  console.error('登录失败，无法继续测量'); process.exit(2);
}

const VIEWPORTS = [
  { name: '1366x768', width: 1366, height: 768, mobile: false },
  { name: '1920x1080', width: 1920, height: 1080, mobile: false },
  { name: '390x844', width: 390, height: 844, mobile: true },
];
const TABS = [['reports', '财务报告'], ['analysis', '财务分析'], ['ops', '业务视图']];

const overflowJS = `(() => {
  const vw = document.documentElement.clientWidth;
  const doc = document.documentElement;
  const bad = [];
  const inScroller = (el) => !!el.closest('.tbl-wrap') || !!el.closest('.rep-tbl');
  document.querySelectorAll('#view *').forEach((el) => {
    const r = el.getBoundingClientRect();
    if (!r.width) return;
    if (r.right > vw + 1 && !inScroller(el)) {
      bad.push({ tag: el.tagName, cls: String(el.className || '').slice(0, 40),
                 w: Math.round(r.width), right: Math.round(r.right),
                 txt: (el.textContent || '').trim().slice(0, 24) });
    }
  });
  return { vw, scrollW: doc.scrollWidth, bodyScrollW: document.body.scrollWidth,
           viewTitle: (document.querySelector('#view h1') || {}).textContent || '',
           cards: document.querySelectorAll('#view .card').length,
           pageOverflow: doc.scrollWidth > vw + 1, count: bad.length, sample: bad.slice(0, 6) };
})()`;

const report = [];
// 登录后整页重载一次，让 SPA 以已登录状态启动（fetch 登录不会触发重渲染）
await cmd('Page.navigate', { url: `${BASE}/?audit=${Date.now()}#/reports` });
await sleep(2200);
console.log('初始页面:', await ev(`({title:(document.querySelector('#view h1')||{}).textContent||'',
  cards:document.querySelectorAll('#view .card').length})`));

for (const vp of VIEWPORTS) {
  await cmd('Emulation.setDeviceMetricsOverride', {
    width: vp.width, height: vp.height, deviceScaleFactor: 1, mobile: vp.mobile,
  });
  for (const [key, label] of TABS) {
    await ev(`(() => {
      const b = document.querySelector('button[data-act="rep-tab"][data-v="${key}"]');
      if (b) b.click(); else location.hash = '#/reports';
      return true;
    })()`);
    await sleep(1200);
    const m = await ev(overflowJS);
    const shot = await cmd('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
    const file = path.join(OUT, `${vp.name}-${key}.png`);
    fs.writeFileSync(file, Buffer.from(shot.result.data, 'base64'));
    report.push({ viewport: vp.name, tab: label, key, ...m, file });
    console.log(`${vp.name} ${label} [${m.viewTitle} cards=${m.cards}]: 页面横向溢出=${m.pageOverflow} scrollW=${m.scrollW}/${m.vw} 越界元素=${m.count}`);
    if (m.count) console.log('   ', JSON.stringify(m.sample));
  }
}
fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify(report, null, 2));

// 额外：主列表页在桌面与移动端的横向溢出
for (const vp of [VIEWPORTS[0], VIEWPORTS[2]]) {
  await cmd('Emulation.setDeviceMetricsOverride', {
    width: vp.width, height: vp.height, deviceScaleFactor: 1, mobile: vp.mobile,
  });
  for (const hash of ['#/master', '#/cash', '#/invoice', '#/data']) {
    await ev(`location.hash = '${hash}'`);
    await sleep(1400);
    const m = await ev(overflowJS);
    console.log(`${vp.name} ${hash} [${m.viewTitle}]: 页面横向溢出=${m.pageOverflow} `
      + `scrollW=${m.scrollW}/${m.vw} 越界元素=${m.count}`);
    if (m.pageOverflow || m.count) console.log('   ', JSON.stringify(m.sample));
    report.push({ viewport: vp.name, tab: hash, pageOverflow: m.pageOverflow,
                  scrollW: m.scrollW, vw: m.vw, count: m.count, sample: m.sample });
  }
}
fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify(report, null, 2));

ws.close();
proc.kill();
console.log('完成，截图目录：' + OUT);
process.exit(0);
