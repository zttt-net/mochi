#!/usr/bin/env node
// M8「真人实跑」：完全通过界面点击走一遍，不注入任何 SQL / IndexedDB 数据。
//
// 与 tools/ui-analysis-verify.mjs 的区别：
//   * 那个脚本把固定 fixture 直接写进 IndexedDB，用来卡口径常量；
//   * 这个脚本模拟真人：清空站点数据 → 设置页点「载入演示数据」→ 点「记一笔」
//     切到新增的「退款」类型、关联原支出、保存 → 再点导航进「财务分析」逐处查看。
// 目的是验证「从零开始的真实操作路径」能不能走通，尤其是手工记退款这条新链路。
//
// 产物：reports/m8-walkthrough.json + reports/ui/walk-*.png
import { writeFileSync, mkdirSync } from 'node:fs';
import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { join, resolve, extname, sep } from 'node:path';
import { CDP, launchChrome, stopChrome, cleanRunDir, sweepStale, sleep } from './lib/cdp.mjs';
import { createVaultThroughUi, unlockThroughUi } from './lib/vault-e2e.mjs';

const ROOT = resolve('.');
const PORT = Number(process.env.APP_PORT || 8770);
const CDP_PORT = Number(process.env.CDP_PORT || 9236);
const CHROME = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const URL_ = `http://127.0.0.1:${PORT}/web/index.html`;
const OUT_UI = resolve('reports/ui');
const PARENT = resolve('.tmp/m8-walkthrough');
const RUN_DIR = join(PARENT, String(process.pid));
const REPORT = resolve('reports/m8-walkthrough.json');

const MIME = {
  '.html': 'text/html; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.wasm': 'application/wasm', '.svg': 'image/svg+xml',
};

const report = { generatedAt: new Date().toISOString(), url: URL_, steps: [], screenshots: [], consoleErrors: [] };
const add = (name, ok, detail = '') => report.steps.push({ name, ok, detail });
async function check(name, fn) {
  try { const d = await fn(); add(name, true, d == null ? '' : String(d)); return true; }
  catch (e) { add(name, false, (e && e.message) || String(e)); return false; }
}
const fail = (m) => { throw new Error(m); };

const server = createServer(async (req, res) => {
  try {
    const urlPath = decodeURIComponent((req.url || '/').split('?')[0]);
    const abs = resolve(join(ROOT, urlPath));
    if (!abs.startsWith(ROOT + sep)) { res.writeHead(403).end('forbidden'); return; }
    const st = await stat(abs);
    if (st.isDirectory()) { res.writeHead(404).end('not found'); return; }
    const body = await readFile(abs);
    res.writeHead(200, { 'content-type': MIME[extname(abs).toLowerCase()] || 'application/octet-stream', 'content-length': body.length });
    res.end(body);
  } catch { res.writeHead(404).end('not found'); }
});
await new Promise((r) => server.listen(PORT, '127.0.0.1', r));
mkdirSync(OUT_UI, { recursive: true });
sweepStale(PARENT, String(process.pid));
mkdirSync(RUN_DIR, { recursive: true });

let chrome = null;
let A = null;
const js = (e) => A.evalx(e);
const goHash = async (h, wait = 700) => { await js(`location.hash=${JSON.stringify(h)}`); await sleep(wait); };
const viewText = () => js("(document.getElementById('view')?.innerText||'')");
const cardValues = () => js("[...document.querySelectorAll('.cards .card .value')].map(e=>e.textContent.trim())");
async function shot(name) {
  await A.shotInto(OUT_UI, name);
  report.screenshots.push(`reports/ui/${name}`);
}

try {
  chrome = await launchChrome({ chromePath: CHROME, port: CDP_PORT, runDir: RUN_DIR });
  A = await new CDP(CDP_PORT).connect();
  await A.send('Storage.clearDataForOrigin', { origin: `http://127.0.0.1:${PORT}`, storageTypes: 'all' });
  await A.goto(URL_);
  // 真人路径的第 0 步：在锁屏上填「用户名 + 口令」创建账本（不注入、不绕过）
  await createVaultThroughUi(A);

  await check('1. 真人第一步：创建账本后进入空库，无异常', async () => {
    const err = await js('String(window.__appError||"")');
    if (err) fail(`__appError=${err}`);
    const txt = await viewText();
    if (!txt.includes('还没有账单')) fail(`首页空态不对：${txt.slice(0, 120)}`);
    await shot('walk-01-empty.png');
    return '空态正常';
  });

  await check('2. 点「设置 → 载入演示数据」', async () => {
    await goHash('#/settings');
    await js('window.confirm = () => true');
    const ok = await js("(()=>{const b=document.querySelector('[data-act=demo]');if(!b)return false;b.click();return true;})()");
    if (!ok) fail('设置页没有载入演示数据按钮');
    await sleep(1500);
    await goHash('#/dashboard');
    const v = await cardValues();
    // 演示数据：收入 1200000 / 支出 16450 / 结余 1183550 分
    if (JSON.stringify(v) !== JSON.stringify(['¥12,000.00', '¥164.50', '¥11,835.50'])) {
      fail(`首页卡片 ${JSON.stringify(v)}`);
    }
    await shot('walk-02-demo.png');
    return v.join(' | ');
  });

  await check('3. 点「记一笔」→ 出现第 4 个类型「退款」', async () => {
    await js("document.getElementById('addBtn').click()");
    await sleep(400);
    const types = await js("[...document.querySelectorAll('#modalRoot [data-type]')].map(e=>e.textContent.trim())");
    if (types.length !== 4) fail(`类型按钮 ${types.length} 个，期望 4：${JSON.stringify(types)}`);
    if (!types.includes('退款')) fail(`缺少退款按钮：${JSON.stringify(types)}`);
    await shot('walk-03-modal-expense.png');
    return types.join('/');
  });

  await check('4. 切到「退款」→ 字段变成退回账户 / 原支出 / 分类', async () => {
    await js("document.querySelector('#modalRoot [data-type=REFUND]').click()");
    await sleep(400);
    const labels = await js("[...document.querySelectorAll('#modalRoot .field label')].map(e=>e.textContent.trim())");
    const joined = labels.join('|');
    if (!joined.includes('退回账户')) fail(`缺少退回账户：${joined}`);
    if (!joined.includes('原支出')) fail(`缺少原支出：${joined}`);
    const srcCount = await js("document.querySelectorAll('#mSrc option').length");
    if (srcCount < 4) fail(`原支出下拉只有 ${srcCount} 项（应含「不关联」+ 3 笔支出）`);
    await shot('walk-04-modal-refund.png');
    return `${labels.join(' / ')} · 原支出候选 ${srcCount - 1} 笔`;
  });

  await check('5. 填 ¥15.00 并关联「午餐」那笔原支出 → 保存', async () => {
    // 先填金额（renderModal 会保留 draft.amount）
    await js("(()=>{const a=document.getElementById('mAmount');a.value='15.00';a.dispatchEvent(new Event('input'));})()");
    await sleep(150);
    // 选原支出：文本形如「2026-11-15 · 餐饮 / 午餐 · ¥32.50」
    const picked = await js(`(()=>{
      const opts=[...document.querySelectorAll('#mSrc option')];
      const hit=opts.find(o=>/午餐/.test(o.textContent));
      if(!hit)return null;
      const s=document.getElementById('mSrc');s.value=hit.value;s.dispatchEvent(new Event('change'));
      return hit.textContent.trim();
    })()`);
    if (!picked) fail('原支出下拉里找不到「午餐」');
    await sleep(400);
    // 关联后分类应自动带上「餐饮 / 午餐」
    const cat = await js("document.getElementById('mCat').selectedOptions[0]?.textContent.trim()");
    if (!/午餐/.test(String(cat))) fail(`分类没有自动继承原支出：${cat}`);
    // 退回账户应自动对齐到原支出的付款账户（现金），而不是默认的「第二个账户」
    const acc = await js("document.getElementById('mAcc').selectedOptions[0]?.textContent.trim()");
    if (acc !== '现金') fail(`退回账户没有对齐原支出的付款账户：${acc}（期望 现金）`);
    // 重新确认金额仍在（renderModal 重绘后）
    await js("(()=>{const a=document.getElementById('mAmount');a.value='15.00';a.dispatchEvent(new Event('input'));})()");
    await js("document.getElementById('mSave').click()");
    await sleep(1200);
    const toast = await js("document.getElementById('toast').textContent.trim()");
    if (!toast) fail('保存后没有 toast');
    await goHash('#/cash');
    const rows = await js("[...document.querySelectorAll('#txnList .txn')].map(e=>e.innerText.replace(/\\n/g,' '))");
    const refundRow = rows.find((r) => r.includes('↩'));
    if (!refundRow) fail(`账单列表里没有退款行（↩）：${JSON.stringify(rows)}`);
    if (!refundRow.includes('15.00')) fail(`退款金额不对：${refundRow}`);
    await shot('walk-05-refund-in-list.png');
    return `原支出=${picked} · 分类=${cat} · 退回账户=${acc} · 列表=${refundRow.slice(0, 80)}`;
  });

  await check('6. 退款冲减生效：首页支出 ¥164.50 → ¥149.50', async () => {
    await goHash('#/dashboard');
    const v = await cardValues();
    if (v[1] !== '¥149.50') fail(`首页支出 ${v[1]}，期望 ¥149.50`);
    if (v[2] !== '¥11,850.50') fail(`首页结余 ${v[2]}，期望 ¥11,850.50`);
    return v.join(' | ');
  });

  await check('7. 点导航「分析」→ 四张卡片正确，环比 N/A（上月无数据）', async () => {
    const clicked = await js("(()=>{const b=document.querySelector('#nav [data-route=analysis]');if(!b)return false;b.click();return true;})()");
    if (!clicked) fail('导航里没有「分析」');
    await sleep(900);
    const v = await cardValues();
    const want = ['¥12,000.00', '¥149.50', '¥11,850.50', '98.8%'];
    if (JSON.stringify(v) !== JSON.stringify(want)) fail(`分析页卡片 ${JSON.stringify(v)}，期望 ${JSON.stringify(want)}`);
    const txt = await viewText();
    if (!txt.includes('N/A')) fail('上月没有数据时环比应显示 N/A');
    if (!txt.includes('不足两个月')) fail('缺少「不足两个月」说明');
    await shot('walk-06-analysis.png');
    return v.join(' | ');
  });

  await check('8. 支出构成：一级 3 项，点「餐饮」下钻出「午餐」', async () => {
    const cats = await js("[...document.querySelectorAll('.an-cat-head')].map(e=>e.textContent.trim())");
    if (cats.length !== 3) fail(`一级分类 ${cats.length} 项，期望 3：${JSON.stringify(cats)}`);
    // 注意：只有「有二级子项」的行才带 data-an-toggle，数组下标与 .an-cat-head
    // 的下标并不对应。按文本内容定位，别用下标（上一轮就是这么误判的）。
    const clicked = await js("(()=>{const el=[...document.querySelectorAll('[data-an-toggle]')].find(e=>e.textContent.includes('餐饮'));if(!el)return false;el.click();return true;})()");
    if (!clicked) fail(`没有可展开的「餐饮」行：${JSON.stringify(cats)}`);
    await sleep(400);
    const kids = await js("[...document.querySelectorAll('.an-kid')].map(e=>e.textContent.trim())");
    if (!kids.join('|').includes('午餐')) fail(`下钻没有午餐：${JSON.stringify(kids)}`);
    // 餐饮 = 32.50 支出 − 15.00 退款 = 17.50
    if (!kids.join('|').includes('17.50')) fail(`餐饮二级净额不是 17.50：${JSON.stringify(kids)}`);
    await shot('walk-07-drilldown.png');
    return `一级 ${cats.length} 项 · 二级 ${kids.join(' | ')}`;
  });

  await check('9. 点「上月」→ 空态；切回本月再点「近 6 月」→ 趋势按月出图', async () => {
    await js("(()=>{const s=document.getElementById('anRange');s.value='lastMonth';s.dispatchEvent(new Event('change'));})()");
    await sleep(600);
    let txt = await viewText();
    if (!txt.includes('没有账单')) fail(`上月未进入空态：${txt.slice(0, 120)}`);
    await shot('walk-08-empty-month.png');
    // 空态页不渲染趋势面板，自然也没有「近 6 月」快捷按钮；先切回有数据的本月
    await js("(()=>{const s=document.getElementById('anRange');s.value='month';s.dispatchEvent(new Event('change'));})()");
    await sleep(600);
    const hasBtn = await js("!!document.querySelector('[data-an-range=m6]')");
    if (!hasBtn) fail('切回本月后趋势面板的「近 6 月」按钮没有恢复');
    await js("document.querySelector('[data-an-range=m6]').click()");
    await sleep(700);
    const dots = await js("document.querySelectorAll('.an-chart .an-dot').length");
    if (dots !== 6) fail(`近 6 月折线点 ${dots}，期望 6`);
    await shot('walk-09-trend-6m.png');
    return `上月空态 ok · 近6月 ${dots} 个桶`;
  });

  await check('10. 点右上角 EN → 全英文；再点回来', async () => {
    await js("(()=>{const s=document.getElementById('anRange');s.value='month';s.dispatchEvent(new Event('change'));})()");
    await sleep(400);
    await js("document.getElementById('langBtn').click()");
    await sleep(800);
    const txt = await viewText();
    for (const en of ['Net expense', 'Saving rate', 'Account balances']) {
      if (!txt.includes(en)) fail(`英文界面缺少「${en}」`);
    }
    await shot('walk-10-en.png');
    await js("document.getElementById('langBtn').click()");
    await sleep(800);
    return '中英切换正常';
  });

  await check('11. 页面加载后断网 → 切页、算数仍可用（离线本地计算）', async () => {
    // 先在线把整个应用加载进内存，再断网验证「本机数据 + 本机聚合」。
    // 不能在 offline 状态下 Page.navigate：CDP 的 offline 会连本地静态资源一起掐断，
    // 页面根本加载不出来。而「断网冷启动」本来就要靠 Service Worker 预缓存，
    // 那是 M6 PWA 里程碑的范围，本版本尚未实现 —— 上一轮误把它当成缺陷了。
    await A.send('Network.enable');
    await A.send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
    await A.goto(URL_);
    // 重载会重新上锁，必须重新输口令（正好顺带验一次「刷新即锁定」）
    await unlockThroughUi(A);
    const errBoot = await js('String(window.__appError||"")');
    if (errBoot) fail(`在线重载失败：${errBoot}`);
    await A.send('Network.emulateNetworkConditions', { offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0 });
    await goHash('#/cash', 500);
    await goHash('#/analysis', 900);
    const v = await cardValues();
    if (v[1] !== '¥149.50') fail(`离线分析页支出 ${v[1]}，期望 ¥149.50（数据应来自本机）`);
    const err = await js('String(window.__appError||"")');
    if (err) fail(`离线切页后 appError=${err}`);
    await shot('walk-11-offline.png');
    await A.send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
    return v.join(' | ');
  });

  await check('12. 全程无 JS 异常 / console.error', async () => {
    const errs = A.errors.filter((e) => !/favicon|net::ERR_INTERNET_DISCONNECTED|ERR_FAILED/i.test(e));
    if (errs.length) fail(errs.slice(0, 3).join(' ;; '));
    return '0 errors';
  });
} catch (e) {
  add('脚本异常', false, (e && e.message) || String(e));
} finally {
  report.consoleErrors = A ? A.errors : [];
  if (chrome) stopChrome(chrome, CDP_PORT);
  try { server.close(); } catch { /* ignore */ }
  await sleep(1200);
  cleanRunDir(RUN_DIR);
  report.ok = report.steps.every((s) => s.ok);
  report.summary = `${report.steps.filter((s) => s.ok).length}/${report.steps.length} 通过`;
  report.notes = [
    '本轮为「真人操作路径」：清空站点数据后，全部数据经界面按钮产生（载入演示数据 + 记一笔退款），未注入任何 SQL / IndexedDB 数据。',
    '实跑发现并修复：手工记退款时若关联原支出，退回账户原先仍是默认的「第二个账户」，钱会退到不相干的账户；现自动对齐到原支出的付款账户（web/app.mjs #mSrc.onchange）。',
    '「断网冷启动 / 刷新」需要 Service Worker 预缓存，属 M6 PWA 里程碑，本版本未实现；本轮只验收「页面加载后断网仍完整可用」。',
  ];
  writeFileSync(REPORT, JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ ok: report.ok, summary: report.summary, failed: report.steps.filter((s) => !s.ok), screenshots: report.screenshots }, null, 2));
  process.exit(report.ok ? 0 : 1);
}
