#!/usr/bin/env node
// M5 导出端到端验证：CSV（BOM/列/行数）→ XLSX（读回校验）→ 筛选 → 含已删除 → 批次记录 → 只读标签。
// 依赖：本地静态服务器（默认 127.0.0.1:8765）+ 本机 Chrome。
// 产物：reports/m5-export-ui-verify.json + reports/ui/m5-*.png
import { writeFileSync, mkdirSync, readdirSync, statSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { CDP, launchChrome, stopChrome, cleanRunDir, sweepStale, sleep, portBusy } from './lib/cdp.mjs';
import { prepareApp, unlockThroughUi } from './lib/vault-e2e.mjs';
import { readXlsx } from '../src/import/xlsx-reader.mjs';

const PORT = Number(process.env.CDP_PORT || 9232);
const URL_ = process.env.APP_URL || 'http://127.0.0.1:8765/web/index.html';
const CHROME = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const OUT_UI = resolve('reports/ui');
const PARENT = resolve('.tmp/ui-export-verify');
const RUN_DIR = join(PARENT, String(process.pid));
const DL = join(RUN_DIR, 'downloads');
const REPORT = resolve('reports/m5-export-ui-verify.json');

const report = { generatedAt: new Date().toISOString(), url: URL_, chrome: { path: CHROME, port: PORT }, steps: [], notes: [], findings: [], screenshots: [], consoleErrors: [] };
const add = (name, ok, detail = '') => report.steps.push({ name, ok, detail });
async function check(name, fn) {
  try { const d = await fn(); add(name, true, d == null ? '' : String(d)); return true; }
  catch (e) { add(name, false, (e && e.message) || String(e)); return false; }
}
const fail = (m) => { throw new Error(m); };

mkdirSync(OUT_UI, { recursive: true });
mkdirSync(DL, { recursive: true });
sweepStale(PARENT, String(process.pid));
for (const f of readdirSync(DL)) rmSync(join(DL, f), { force: true });

let chrome = null;
let A = null;

const js = (expr) => A.evalx(expr);
const goHash = async (h, wait = 700) => { await js(`location.hash=${JSON.stringify(h)}`); await sleep(wait); };
const viewText = () => js("(document.getElementById('view')?.innerText||'')");
const toastText = async () => (await js("(document.getElementById('toast')?.textContent||'').trim()"));
const clearToast = () => js("(()=>{const e=document.getElementById('toast');if(e){e.classList.remove('show');e.textContent='';}})()");
async function waitFor(expr, timeout = 10000, step = 200) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { if (await js(expr)) return true; await sleep(step); }
  return false;
}
/** 等下载目录里出现指定扩展名的新文件 */
async function waitDownload(ext, since, timeout = 12000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const f = readdirSync(DL).filter((x) => x.endsWith(ext) && statSync(join(DL, x)).mtimeMs >= since);
    if (f.length) return join(DL, f.sort((a, b) => statSync(join(DL, b)).mtimeMs - statSync(join(DL, a)).mtimeMs)[0]);
    await sleep(250);
  }
  return null;
}
const clearDl = () => { for (const f of readdirSync(DL)) rmSync(join(DL, f), { force: true }); };
const csvText = (p) => readFileSync(p, 'utf8').replace(/^\uFEFF/, '');
const csvRows = (p) => csvText(p).split('\r\n').filter((l) => l.length);

try {
  chrome = await launchChrome({ chromePath: CHROME, port: PORT, runDir: RUN_DIR });
  add('Chrome 启动（无头）', true, `port=${PORT}`);
  A = await new CDP(PORT).connect();
  add('CDP 连接', true, `page=${A.pageId}`);
  await A.send('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: DL });
  await prepareApp(A, { url: URL_ });

  await check('1. 应用启动无异常', async () => {
    const err = await js('String(window.__appError||"")');
    if (err) fail(`__appError=${err}`);
    return 'appError=""';
  });

  await check('2. 灌演示数据（2 账户 / 5 笔账）', async () => {
    await goHash('#/settings');
    await js("window.confirm=()=>true");
    const clicked = await js("(()=>{const b=document.querySelector('[data-act=demo]');if(!b)return false;b.click();return true;})()");
    if (!clicked) fail('设置页没有 [data-act=demo]');
    await sleep(1300);
    await goHash('#/cash');
    const n = await js("document.querySelectorAll('#txnList .txn').length");
    if (n !== 5) fail(`账单数=${n}，期望 5`);
    return `账单=${n}`;
  });

  await check('3. 导出面板存在且含月份/账户/分类/格式', async () => {
    await goHash('#/data');
    const ok = await js("(()=>{const ids=['expMonth','expAccount','expCategory','expFormat','expDel'];return ids.every((i)=>document.getElementById(i)) && !!document.querySelector('[data-act=export]');})()");
    if (!ok) fail('导出控件缺失');
    const hint = await viewText();
    if (!hint.includes('明文')) fail(`缺少明文提示：${hint.slice(0, 200)}`);
    await A.shotInto(OUT_UI, 'm5-export-panel.png').then((p) => report.screenshots.push(p));
    return '控件齐全 + 明文提示可见';
  });

  await check('4. 导出 CSV：BOM、10 列表头、5 行数据', async () => {
    await js("(()=>{const f=document.getElementById('expFormat');f.value='CSV';f.dispatchEvent(new Event('change'));})()");
    await clearToast();
    clearDl();
    const at = Date.now();
    await js("document.querySelector('[data-act=export]').click()");
    const file = await waitDownload('.csv', at);
    if (!file) fail('未产生 .csv 下载');
    const bytes = readFileSync(file);
    if (!(bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf)) fail('缺少 UTF-8 BOM');
    const rows = csvRows(file);
    if (rows.length !== 6) fail(`CSV 行数=${rows.length}（含表头），期望 6`);
    const head = rows[0].split(',');
    if (head.length !== 10) fail(`表头列数=${head.length}，期望 10：${rows[0]}`);
    if (head[0] !== '日期' || head[2] !== '金额') fail(`表头内容异常：${rows[0]}`);
    const t = await toastText();
    if (!/已导出 5 笔/.test(t)) fail(`toast=${t}`);
    return `file=${file.split(/[\\/]/).pop()} rows=6 head=${rows[0]}`;
  });

  await check('5. 导出 XLSX：能被自研读取器读回（表头 + 5 行）', async () => {
    await js("(()=>{const f=document.getElementById('expFormat');f.value='XLSX';f.dispatchEvent(new Event('change'));})()");
    await sleep(200);
    clearDl();
    const at = Date.now();
    await js("document.querySelector('[data-act=export]').click()");
    const file = await waitDownload('.xlsx', at);
    if (!file) fail('未产生 .xlsx 下载');
    const back = await readXlsx(new Uint8Array(readFileSync(file)));
    if (back.rows.length !== 6) fail(`读回行数=${back.rows.length}，期望 6`);
    if (back.rows[0].join('|') !== '日期|类型|金额|币种|转出账户|转入账户|分类|备注|对方|导入批次') {
      fail(`读回表头不符：${back.rows[0].join('|')}`);
    }
    // 金额列必须是数字单元格（可被 Excel 求和），不是文本
    const amounts = back.rows.slice(1).map((r) => r[2]);
    if (!amounts.every((v) => typeof v === 'number')) fail(`金额不是数字：${JSON.stringify(amounts)}`);
    return `rows=${back.rows.length} amounts=${JSON.stringify(amounts)}`;
  });

  await check('6. 按账户筛选：只出现该账户的账目', async () => {
    const opts = await js("[...document.querySelectorAll('#expAccount option')].map(o=>({v:o.value,t:o.textContent.trim()}))");
    const cash = opts.find((o) => o.t === '现金');
    if (!cash) fail(`账户下拉里没有「现金」：${JSON.stringify(opts)}`);
    await js(`(()=>{const s=document.getElementById('expAccount');s.value=${JSON.stringify(cash.v)};s.dispatchEvent(new Event('change'));})()`);
    await sleep(200);
    clearDl();
    const at = Date.now();
    await js("document.querySelector('[data-act=export]').click()");
    const file = await waitDownload('.xlsx', at);
    if (!file) fail('未产生下载');
    const back = await readXlsx(new Uint8Array(readFileSync(file)));
    const body = back.rows.slice(1);
    if (!body.length) fail('筛选后没有数据');
    if (body.length >= 5) fail(`筛选后仍为 ${body.length} 行，未见生效`);
    const bad = body.filter((r) => !String(r[4] || '').includes('现金') && !String(r[5] || '').includes('现金'));
    if (bad.length) fail(`有 ${bad.length} 行与「现金」无关：${JSON.stringify(bad[0])}`);
    return `rows=${body.length}（全部涉及现金）`;
  });

  await check('7. 删除一笔后导出不含已删除，勾选「包含已删除」后恢复', async () => {
    await js("(()=>{const s=document.getElementById('expAccount');s.value='';s.dispatchEvent(new Event('change'));})()");
    await goHash('#/cash');
    await js("window.confirm=()=>true");
    await js("(()=>{const b=document.querySelector('[data-act=del-txn]');if(!b)throw new Error('没有删除按钮');b.click();})()");
    await sleep(700);
    const left = await js("document.querySelectorAll('#txnList .txn').length");
    if (left !== 4) fail(`删除后账单数=${left}，期望 4`);

    await goHash('#/data');
    clearDl();
    const at1 = Date.now();
    await js("document.querySelector('[data-act=export]').click()");
    const f1 = await waitDownload('.xlsx', at1);
    const b1 = await readXlsx(new Uint8Array(readFileSync(f1)));
    if (b1.rows.length !== 5) fail(`未含已删除时行数=${b1.rows.length}，期望 5（表头+4）`);

    await js("(()=>{const c=document.getElementById('expDel');c.checked=true;c.dispatchEvent(new Event('change'));})()");
    await sleep(200);
    clearDl();
    const at2 = Date.now();
    await js("document.querySelector('[data-act=export]').click()");
    const f2 = await waitDownload('.xlsx', at2);
    const b2 = await readXlsx(new Uint8Array(readFileSync(f2)));
    if (b2.rows.length !== 6) fail(`含已删除时行数=${b2.rows.length}，期望 6（表头+5）`);
    await js("(()=>{const c=document.getElementById('expDel');c.checked=false;c.dispatchEvent(new Event('change'));})()");
    return `不含删除=${b1.rows.length - 1} 行 / 含删除=${b2.rows.length - 1} 行`;
  });

  await check('8. 导出批次被记录（UI 可见批次号 + 行数）', async () => {
    await sleep(300);
    const rows = await js("[...document.querySelectorAll('[data-exp-batch]')].map(e=>({b:e.dataset.expBatch,r:Number(e.dataset.expRows)}))");
    if (!rows.length) fail('导出批次列表为空');
    const last = rows[0];
    if (!/^EXP-\d{14}-[0-9a-f]{4}$/.test(last.b)) fail(`批次号格式异常：${last.b}`);
    if (!(last.r > 0)) fail(`批次行数异常：${last.r}`);
    report.screenshots.push(await A.shotInto(OUT_UI, 'm5-export-batches.png'));
    return `最新批次=${last.b} rows=${last.r}（共 ${rows.length} 条）`;
  });

  await check('9. 只读标签可导出，但不记录导出批次', async () => {
    const created = await A.send('Target.createTarget', { url: URL_ });
    await sleep(2200);
    const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
    const page2 = list.find((t) => t.id === created.targetId);
    const Tab2 = await new CDP(PORT, page2.webSocketDebuggerUrl).connect();
    // 新标签也要独立解锁（密钥不跨标签持久化），之后才进入只读模式
    await unlockThroughUi(Tab2);
    const ro = await Tab2.evalx("!document.getElementById('readonlyBanner').hidden");
    if (!ro) fail('第二个标签未进入只读模式');
    await Tab2.evalx("location.hash='#/data'"); await sleep(600);
    const before = await Tab2.evalx("document.querySelectorAll('[data-exp-batch]').length");
    await Tab2.evalx("(()=>{const f=document.getElementById('expFormat');f.value='CSV';f.dispatchEvent(new Event('change'));})()");
    clearDl();
    clearDl();
    const at = Date.now();
    await Tab2.evalx("document.querySelector('[data-act=export]').click()");
    const file = await waitDownload('.csv', at);
    if (!file) fail('只读标签未产生下载');
    await sleep(500);
    const toast = await Tab2.evalx("(document.getElementById('toast')?.textContent||'')");
    if (!/只读标签未记录导出批次/.test(toast)) fail(`toast=${toast}`);
    const after = await Tab2.evalx("document.querySelectorAll('[data-exp-batch]').length");
    if (after !== before) fail(`只读标签新增了批次：before=${before} after=${after}`);
    await A.send('Target.closeTarget', { targetId: created.targetId });
    return `只读导出成功，批次数未变（${before}）`;
  });

  await check('10. 运行期无未捕获异常', async () => {
    report.consoleErrors = [...A.errors];
    const err = await js('String(window.__appError||"")');
    if (err) fail(`__appError=${err}`);
    return `appError="" consoleError=${report.consoleErrors.length}`;
  });
} catch (e) {
  add('脚本级致命错误', false, e.message || String(e));
} finally {
  stopChrome(chrome, PORT);
  // 先等端口真正释放（Chrome 关闭期间会改写 profile 目录），再删目录，否则删完又被建回来
  for (let i = 0; i < 25 && (await portBusy(PORT)); i += 1) await sleep(200);
  report.portReleased = !(await portBusy(PORT));
  report.tmpCleaned = cleanRunDir(RUN_DIR);
  report.portBusyAfter = !report.portReleased;
  report.ok = report.steps.length > 0 && report.steps.every((s) => s.ok) && report.findings.filter((f) => f.status !== 'fixed').length === 0;
  report.failedSteps = report.steps.filter((s) => !s.ok).map((s) => s.name);
  mkdirSync(resolve('reports'), { recursive: true });
  writeFileSync(REPORT, JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
  process.exit(report.ok ? 0 : 1);
}

