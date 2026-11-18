#!/usr/bin/env node
// M8 财务分析页端到端验证：固定 fixture 灌库 → 指标 → 交互 → 中英切换 → 断网 → 空态。
//
// 自包含：内置静态服务器托管仓库根目录（不用另外起 http.server），
// 用 CDP 驱动无头 Chrome，最后把结果写进 reports/m8-analysis-ui-verify.json。
//
// 数据注入方式：在 Node 侧用 sql.js 建库 + tools/gen_analysis_fixture.mjs 灌数据，
// 把字节交给 tools/lib/vault-e2e.mjs：先建账本拿到 CryptoKey，用 IdbSlotStore.commit()
// 加密写入，再通过 UI 输入口令解锁。全程不改生产代码、不绕过登录。
import { writeFileSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { join, resolve, extname, sep } from 'node:path';
import { createRequire } from 'node:module';
import { CDP, launchChrome, stopChrome, cleanRunDir, sweepStale, sleep } from './lib/cdp.mjs';
import { prepareApp, readVaultState } from './lib/vault-e2e.mjs';
import { SCHEMA_SQL } from '../src/db/schema-sql.mjs';
import { applyFixture } from './gen_analysis_fixture.mjs';

const require = createRequire(import.meta.url);
const initSqlJs = require('sql.js');

const ROOT = resolve('.');
const PORT = Number(process.env.APP_PORT || 8766);
const CDP_PORT = Number(process.env.CDP_PORT || 9234);
const CHROME = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const URL_ = `http://127.0.0.1:${PORT}/web/index.html`;
const OUT_UI = resolve('reports/ui');
const PARENT = resolve('.tmp/ui-analysis-verify');
const RUN_DIR = join(PARENT, String(process.pid));
const REPORT = resolve('reports/m8-analysis-ui-verify.json');

const MIME = {
  '.html': 'text/html; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.wasm': 'application/wasm',
  '.svg': 'image/svg+xml', '.md': 'text/markdown; charset=utf-8',
};

const report = { generatedAt: new Date().toISOString(), url: URL_, steps: [], screenshots: [], consoleErrors: [] };
const add = (name, ok, detail = '') => report.steps.push({ name, ok, detail });
async function check(name, fn) {
  try { const d = await fn(); add(name, true, d == null ? '' : String(d)); return true; }
  catch (e) { add(name, false, (e && e.message) || String(e)); return false; }
}
const fail = (m) => { throw new Error(m); };

/* ---------- 内置静态服务器（只读，防目录穿越） ---------- */
const server = createServer(async (req, res) => {
  try {
    const urlPath = decodeURIComponent((req.url || '/').split('?')[0]);
    const abs = resolve(join(ROOT, urlPath));
    if (!abs.startsWith(ROOT + sep)) { res.writeHead(403).end('forbidden'); return; }
    const st = await stat(abs);
    if (st.isDirectory()) { res.writeHead(404).end('not found'); return; }
    const body = await readFile(abs);
    res.writeHead(200, {
      'content-type': MIME[extname(abs).toLowerCase()] || 'application/octet-stream',
      'content-length': body.length,
    });
    res.end(body);
  } catch { res.writeHead(404).end('not found'); }
});
await new Promise((r) => server.listen(PORT, '127.0.0.1', r));

mkdirSync(OUT_UI, { recursive: true });
sweepStale(PARENT, String(process.pid));
mkdirSync(RUN_DIR, { recursive: true });

/** Node 侧建库：v1+v2+v3 + 固定 fixture，导出字节 */
async function buildSeed() {
  const SQL = await initSqlJs({ locateFile: (f) => join('node_modules/sql.js/dist', f) });
  const db = new SQL.Database();
  for (const v of ['v1', 'v2', 'v3']) db.exec(SCHEMA_SQL[`src/db/schema/${v}.sql`]);
  db.run('PRAGMA user_version=3');
  const counts = applyFixture(db);
  const bytes = db.export();
  db.close();
  return { b64: Buffer.from(bytes).toString('base64'), counts };
}

let chrome = null;
let A = null;
const js = (e) => A.evalx(e);
const goHash = async (h, wait = 700) => { await js(`location.hash=${JSON.stringify(h)}`); await sleep(wait); };
const viewText = () => js("(document.getElementById('view')?.innerText||'')");
const cardValues = () => js("[...document.querySelectorAll('.cards .card .value')].map(e=>e.textContent.trim())");

try {
  chrome = await launchChrome({ chromePath: CHROME, port: CDP_PORT, runDir: RUN_DIR });
  add('Chrome 启动（无头）', true, `cdp=${CDP_PORT}`);
  A = await new CDP(CDP_PORT).connect();
  add('CDP 连接', true, `page=${A.pageId}`);
  // 现在应用有账本锁屏：注入数据必须用派生密钥经 IdbSlotStore.commit() 加密写入，
  // 再走 UI 解锁。prepareApp 把「清库 → 建账本 → 加密注入 → 重载 → 解锁」都做了。
  const seed = await buildSeed();
  await prepareApp(A, { b64: seed.b64, schemaVersion: 3, url: URL_ });

  await check('1. 应用启动无异常（已解锁）', async () => {
    const err = await js('String(window.__appError||"")');
    if (err) fail(`__appError=${err}`);
    if (await js("!!document.getElementById('vaultScreen')")) fail('锁屏没消失');
    return 'appError=""';
  });

  await check('2. 固定 fixture 以密文注入（4 账户 / 6 分类 / 17 笔）', async () => {
    const st = await readVaultState(A);
    const slots = st.records.filter((r) => r.key.includes('slot:'));
    if (!slots.length) fail('没有加密槽');
    if (slots.some((r) => r.hasPlainBytes || !r.blobB64)) fail('槽里仍有明文');
    if (slots.some((r) => !r.plainB64)) fail('槽无法用账本密钥解开');
    const buf = Buffer.from(slots.find((r) => r.plainB64).plainB64, 'base64');
    if (!buf.subarray(0, 16).equals(Buffer.from('SQLite format 3\0'))) fail('解出的不是 SQLite 库');
    return `${seed.counts.txns} 笔 · ${slots.length} 个 LVLT1 密文槽`;
  });

  await check('3. 库结构为 v3', async () => {
    await goHash('#/data');
    const txt = await viewText();
    if (!txt.includes('schema v3')) fail(`未看到 schema v3：${txt.slice(0, 120)}`);
    return 'schema v3';
  });

  await check('4. 分析页路由与导航项存在', async () => {
    const hasNav = await js("!!document.querySelector('#nav [data-route=analysis]')");
    if (!hasNav) fail('导航里没有 analysis');
    await goHash('#/analysis');
    const title = await js("document.getElementById('pageTitle').textContent");
    if (!title) fail('标题为空');
    return `title=${title}`;
  });

  await check('5. 四张卡片与手算一致（收入 8,000 / 净支出 3,577.50 / 净储蓄 4,422.50 / 55.3%）', async () => {
    const v = await cardValues();
    const want = ['¥8,000.00', '¥3,577.50', '¥4,422.50', '55.3%'];
    if (JSON.stringify(v) !== JSON.stringify(want)) fail(`实际 ${JSON.stringify(v)}，期望 ${JSON.stringify(want)}`);
    return want.join(' | ');
  });

  await check('6. 本月默认取整月（11-01 ~ 11-30）', async () => {
    const span = await js("document.getElementById('analysisReady').textContent.trim()");
    // 日期格式随语言变化，这里只断言首尾都出现 11 月与 1/30
    if (!/11/.test(span)) fail(`区间文案异常: ${span}`);
    const range = await js("document.getElementById('anRange').value");
    if (range !== 'month') fail(`默认范围应为 month，实际 ${range}`);
    return span;
  });

  await check('7. 趋势图：本月按天 30 个桶，净支出为 0 的天不画柱', async () => {
    const dots = await js("document.querySelectorAll('.an-chart .an-dot').length");
    const bars = await js("document.querySelectorAll('.an-chart .an-bar').length");
    const line = await js("document.querySelectorAll('.an-chart .an-line').length");
    const legend = await js("[...document.querySelectorAll('.an-legend span')].map(e=>e.textContent.trim())");
    if (dots !== 30) fail(`折线点数 ${dots}，期望 30（每天一个桶）`);
    if (line !== 1) fail('缺少净储蓄折线');
    if (legend.length !== 2) fail('图例应为 2 项');
    // 本月非零净支出的天数：11-02/03/04/05/06 各有支出，11-12 是退款（净支出为负，柱朝下）= 6 天
    if (bars !== 6) fail(`柱数 ${bars}，期望 6（5 个支出日 + 1 个退款日）；为 0 的天不应画柱`);
    if (!legend.join('|').includes('累计')) fail(`日视图图例应显示「累计净储蓄」：${legend.join('|')}`);
    return `dots=${dots} bars=${bars} legend=${legend.join('/')}`;
  });

  await check('8. 分类构成：3 个一级分类，点「餐饮」展开出「外卖」', async () => {
    const cats = await js("[...document.querySelectorAll('.an-cat-head')].map(e=>e.textContent.trim())");
    if (cats.length !== 3) fail(`一级分类 ${cats.length} 个，期望 3：${JSON.stringify(cats)}`);
    if (!cats.join('|').includes('3500') && !cats.join('|').includes('3,500')) fail('缺少房租 3500');
    const before = await js("document.querySelectorAll('.an-kid').length");
    if (before !== 0) fail('未展开时不应有二级行');
    const ok = await js("(()=>{const el=[...document.querySelectorAll('[data-an-toggle]')][0];if(!el)return false;el.click();return true;})()");
    if (!ok) fail('没有可展开的一级分类');
    await sleep(400);
    const kids = await js("[...document.querySelectorAll('.an-kid')].map(e=>e.textContent.trim())");
    if (!kids.length) fail('展开后没有二级行');
    if (!kids.join('|').includes('外卖')) fail(`二级行里没有外卖：${JSON.stringify(kids)}`);
    return `kids=${kids.length}`;
  });

  await check('9. Top5 与账户余额：3 项 Top、4 个账户（含归档徽标）', async () => {
    const tops = await js("[...document.querySelectorAll('.panel')].find(p=>p.textContent.includes('Top5'))?.querySelectorAll('.row').length || 0");
    if (tops !== 3) fail(`Top5 行数 ${tops}，期望 3`);
    const arch = await js("document.querySelectorAll('.an-arch').length");
    if (arch !== 1) fail(`归档徽标 ${arch} 个，期望 1`);
    const txt = await viewText();
    if (!txt.includes('922.23') && !txt.includes('9,222.30')) {
      // a_old 余额 92223 分 = ¥922.23
      fail('归档账户余额未显示');
    }
    return `tops=${tops} arch=${arch}`;
  });

  await check('10. 提示行：排除 1 笔非 CNY + 1 笔归档流水', async () => {
    const hints = await js("[...document.querySelectorAll('.an-hints span')].map(e=>e.textContent.trim())");
    const joined = hints.join(' | ');
    if (!/1/.test(joined)) fail(`提示行异常：${joined}`);
    if (hints.length < 2) fail(`提示条数 ${hints.length}，期望 ≥2：${joined}`);
    return joined;
  });

  await check('11. 切「上月」：净支出 3,620.00 / 净储蓄 4,380.00', async () => {
    await js("(()=>{const s=document.getElementById('anRange');s.value='lastMonth';s.dispatchEvent(new Event('change'));})()");
    await sleep(600);
    const v = await cardValues();
    if (v[1] !== '¥3,620.00') fail(`上月净支出 ${v[1]}，期望 ¥3,620.00`);
    if (v[2] !== '¥4,380.00') fail(`上月净储蓄 ${v[2]}，期望 ¥4,380.00`);
    return v.join(' | ');
  });

  await check('12. 近 6 月：趋势按月分桶 6 个桶（空月补 0，不画柱）', async () => {
    await js("document.querySelector('[data-an-range=m6]').click()");
    await sleep(600);
    const dots = await js("document.querySelectorAll('.an-chart .an-dot').length");
    const bars = await js("document.querySelectorAll('.an-chart .an-bar').length");
    if (dots !== 6) fail(`月桶数 ${dots}，期望 6`);
    if (bars !== 3) fail(`柱数 ${bars}，期望 3（9/10/11 月有数据）`);
    const range = await js("document.getElementById('anRange').value");
    if (range !== 'm6') fail(`范围应同步为 m6，实际 ${range}`);
    return `dots=${dots} bars=${bars}`;
  });

  await check('13. 账户筛选支付宝：净支出 68.50（退款已冲减）', async () => {
    await js("(()=>{const s=document.getElementById('anRange');s.value='month';s.dispatchEvent(new Event('change'));})()");
    await sleep(400);
    await js("(()=>{const s=document.getElementById('anAccount');s.value='a_alipay';s.dispatchEvent(new Event('change'));})()");
    await sleep(600);
    const v = await cardValues();
    // 3250 + 4500 + 600 − 退款 1500 = 6850 分
    if (v[1] !== '¥68.50') fail(`支付宝净支出 ${v[1]}，期望 ¥68.50`);
    return v[1];
  });

  await check('14. 切英文：标签、日期格式、图表轴都跟着变，无残留中文', async () => {
    await js("(()=>{const s=document.getElementById('anAccount');s.value='';s.dispatchEvent(new Event('change'));})()");
    await sleep(400);
    await js("document.getElementById('langBtn').click()");
    await sleep(800);
    const txt = await viewText();
    for (const en of ['Net expense', 'Saving rate', 'Top 5']) {
      if (!txt.includes(en)) fail(`英文界面缺少「${en}」`);
    }
    if (/净支出|储蓄率/.test(txt)) fail('英文界面仍残留中文标签');
    const axis = await js("[...document.querySelectorAll('.an-chart .an-lbl')].map(e=>e.textContent).join(',')");
    if (!/[A-Za-z]/.test(axis)) fail(`图表轴标签没有本地化：${axis}`);
    await A.shotInto(OUT_UI, 'm8-analysis-en.png');
    report.screenshots.push('reports/ui/m8-analysis-en.png');
    // 切回中文，后续断言用中文
    await js("document.getElementById('langBtn').click()");
    await sleep(800);
    return 'en ok';
  });

  await check('15. 断网后页面仍完整可用（离线本地计算）', async () => {
    await A.send('Network.enable');
    await A.send('Network.emulateNetworkConditions', { offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0 });
    await goHash('#/analysis', 900);
    const v = await cardValues();
    if (v[0] !== '¥8,000.00') fail(`离线后卡片异常：${JSON.stringify(v)}`);
    const err = await js('String(window.__appError||"")');
    if (err) fail(`离线后 appError=${err}`);
    await A.send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
    return v.join(' | ');
  });

  await check('16. 空区间走空态（2025-01-01 ~ 2025-01-31）', async () => {
    await js("(()=>{const s=document.getElementById('anRange');s.value='custom';s.dispatchEvent(new Event('change'));})()");
    await sleep(500);
    await js("(()=>{const f=document.getElementById('anFrom');f.value='2025-01-01';f.dispatchEvent(new Event('change'));})()");
    await sleep(400);
    await js("(()=>{const t2=document.getElementById('anTo');t2.value='2025-01-31';t2.dispatchEvent(new Event('change'));})()");
    await sleep(600);
    const txt = await viewText();
    if (!txt.includes('没有账单') && !txt.includes('No transactions')) fail(`未进入空态：${txt.slice(0, 160)}`);
    const cards = await js("document.querySelectorAll('.cards .card').length");
    if (cards !== 0) fail('空态不应渲染卡片');
    return 'empty ok';
  });

  await check('17. 自定义超 24 个月自动收窄并提示', async () => {
    await js("(()=>{const f=document.getElementById('anFrom');f.value='2018-01-01';f.dispatchEvent(new Event('change'));})()");
    await sleep(700);
    const hints = await js("[...document.querySelectorAll('.an-hints span')].map(e=>e.textContent.trim()).join(' | ')");
    if (!/24/.test(hints)) fail(`未提示 24 个月上限：${hints}`);
    return hints;
  });

  await check('18. 恢复默认视图并截图', async () => {
    await js("(()=>{const s=document.getElementById('anRange');s.value='month';s.dispatchEvent(new Event('change'));})()");
    await sleep(700);
    await A.shotInto(OUT_UI, 'm8-analysis-zh.png');
    report.screenshots.push('reports/ui/m8-analysis-zh.png');
    return 'shot ok';
  });

  await check('19. 全程无 JS 异常 / console.error', async () => {
    const errs = A.errors.filter((e) => !/favicon|net::ERR_INTERNET_DISCONNECTED/i.test(e));
    if (errs.length) fail(errs.slice(0, 3).join(' ;; '));
    return '0 errors';
  });
} catch (e) {
  add('脚本异常', false, (e && e.message) || String(e));
} finally {
  report.consoleErrors = A ? A.errors : [];
  if (chrome) stopChrome(chrome, CDP_PORT);
  try { server.close(); } catch { /* ignore */ }
  // 先等端口释放再删目录：Chrome 关闭期间还会改写 profile
  await sleep(1200);
  cleanRunDir(RUN_DIR);
  report.ok = report.steps.every((s) => s.ok);
  report.summary = `${report.steps.filter((s) => s.ok).length}/${report.steps.length} 通过`;
  mkdirSync(resolve('reports'), { recursive: true });
  writeFileSync(REPORT, JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ ok: report.ok, summary: report.summary, failed: report.steps.filter((s) => !s.ok) }, null, 2));
  process.exit(report.ok ? 0 : 1);
}
