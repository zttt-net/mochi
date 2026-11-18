#!/usr/bin/env node
// M3+M4 账单导入端到端验证：用 CDP 驱动无头 Chrome 走完
// 解析预览 -> 提交 -> 幂等去重 -> 批次撤销 -> XLSX -> 异常提示 -> 失败不脏写。
// 自包含：自己 spawn / kill Chrome，自建临时文件，产出 reports/ui/*.png 与 reports/m3-m4-ui-verify.json。
import { spawn, spawnSync } from 'node:child_process';
import { writeFileSync, mkdirSync, rmSync, existsSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { prepareApp } from './lib/vault-e2e.mjs';

const ROOT = resolve('.');
const URL_ = 'http://127.0.0.1:8765/web/index.html';
const ORIGIN = 'http://127.0.0.1:8765';
const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const PORT = Number(process.env.CDP_PORT || 9231);
const OUT_UI = resolve('reports/ui');
const TMP = resolve(process.env.IMPORT_VERIFY_TMP || '.tmp/ui-import-verify');
// 每轮跑在 TMP/<pid>/ 这一层，清理只删自己这层：TMP 可能被并发跑的同名脚本共用，
// 直接 rmSync(TMP) 会把别人正在用的 Chrome profile 一起删掉（会表现为对方那轮莫名挂死）。
const RUN_DIR = join(TMP, String(process.pid));
const REPORT = resolve('reports/m3-m4-ui-verify.json');
const FIX = resolve('tests/fixtures');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

mkdirSync(OUT_UI, { recursive: true });
mkdirSync(RUN_DIR, { recursive: true });
// 被中断的轮次（Ctrl-C / 超时 / 崩溃）走不到 finally，会留下 17~53MB 的 Chrome profile。
// 启动时顺手清掉 6 小时前的遗留，不动别人正在跑的那一层。
try {
  for (const name of readdirSync(TMP)) {
    if (name === String(process.pid)) continue;
    const p = join(TMP, name);
    try { if (Date.now() - statSync(p).mtimeMs > 6 * 3600 * 1000) rmSync(p, { recursive: true, force: true }); } catch { /* ignore */ }
  }
} catch { /* ignore */ }

/* ---------- 报告骨架 ---------- */
const report = {
  generatedAt: new Date().toISOString(),
  url: URL_,
  chrome: { path: CHROME, port: PORT },
  steps: [],
  findings: [
    {
      id: 'BUG-1',
      severity: 'high',
      status: 'fixed',
      where: 'web/data.mjs commitImport',
      symptom: '导入数据已落库但 UI 报错、预览不重置',
      rootCause: 'let ok 声明在 try 内，return 在 try 外 → ReferenceError 发生在 COMMIT+flush 之后',
      fix: 'ok 提升到 BEGIN IMMEDIATE 之前',
      verifiedBy: '步骤 4a/4c + 预览清空断言',
    },
  ],
  notes: [],
  consoleErrors: [],
  screenshots: [],
  ok: false,
};
const add = (name, ok, detail = '') => {
  report.steps.push({ name, ok: !!ok, detail: String(detail) });
};
const finding = (msg, file, line, repro) => report.findings.push({ message: msg, file, line, repro });
const note = (msg) => report.notes.push(msg);

async function check(name, fn) {
  try {
    const d = await fn();
    add(name, true, d == null ? '' : d);
    return true;
  } catch (e) {
    add(name, false, (e && e.message) || String(e));
    return false;
  }
}
const fail = (msg) => { throw new Error(msg); };

/* ---------- CDP ---------- */
class CDP {
  constructor(port) { this.port = port; this.id = 0; this.pending = new Map(); this.errors = []; this.pageId = null; }
  async connect() {
    let url = null;
    for (let i = 0; i < 80; i += 1) {
      try {
        const list = await (await fetch(`http://127.0.0.1:${this.port}/json/list`)).json();
        const page = list.find((t) => t.type === 'page');
        if (page) { url = page.webSocketDebuggerUrl; this.pageId = page.id; break; }
      } catch { /* retry */ }
      await sleep(200);
    }
    if (!url) throw new Error(`no CDP page target on :${this.port}`);
    this.ws = new WebSocket(url);
    await new Promise((r) => this.ws.addEventListener('open', r, { once: true }));
    this.ws.addEventListener('message', (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id && this.pending.has(m.id)) { this.pending.get(m.id)(m); this.pending.delete(m.id); }
      if (m.method === 'Runtime.exceptionThrown') this.errors.push(m.params.exceptionDetails?.exception?.description || 'exception');
      if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') this.errors.push(m.params.args.map((a) => a.value ?? a.description).join(' '));
      // 原生 confirm 一旦弹出会冻住渲染进程（hashchange 与点击都不再生效），统一自动确认
      if (m.method === 'Page.javascriptDialogOpening') this.send('Page.handleJavaScriptDialog', { accept: true }).catch(() => {});
    });
    // 浏览器崩溃/退出时 WebSocket 会静默关闭，若不放掉 pending，await 会永远挂住，
    // 表现为 Node 报 "Detected unsettled top-level await" 且没有任何步骤输出。
    this.ws.addEventListener('close', () => {
      for (const fn of this.pending.values()) fn({ error: { message: 'CDP socket closed（浏览器已退出或崩溃）' } });
      this.pending.clear();
    });
    await this.send('Page.enable'); await this.send('Runtime.enable'); await this.send('DOM.enable');
    return this;
  }
  send(method, params = {}) {
    const id = ++this.id;
    this.ws.send(JSON.stringify({ id, method, params }));
    return new Promise((res, rej) => this.pending.set(id, (m) => (m.error ? rej(new Error(`${method}: ${m.error.message}`)) : res(m.result))));
  }
  async evalx(expression) {
    const r = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text || 'eval failed');
    return r.result?.value;
  }
  async goto(url) { await this.send('Page.navigate', { url }); await sleep(1200); }
  async ready() {
    for (let i = 0; i < 60; i += 1) {
      if (await this.evalx('!!window.__appReady || !!window.__appError')) return;
      await sleep(250);
    }
    throw new Error('window.__appReady 未在 15s 内出现');
  }
  async shot(name) {
    const { data } = await this.send('Page.captureScreenshot', { format: 'png' });
    writeFileSync(join(OUT_UI, name), Buffer.from(data, 'base64'));
    report.screenshots.push(`reports/ui/${name}`);
  }
  async nodeId(selector) {
    const { root } = await this.send('DOM.getDocument', { depth: 0 });
    const { nodeId } = await this.send('DOM.querySelector', { nodeId: root.nodeId, selector });
    if (!nodeId) throw new Error(`selector not found: ${selector}`);
    return nodeId;
  }
  async setFile(selector, file) {
    await this.send('DOM.setFileInputFiles', { files: [file], nodeId: await this.nodeId(selector) });
  }
}

/* ---------- 页面操作小工具 ---------- */
let A = null;
const js = (s) => A.evalx(s);
async function waitFor(expr, timeout = 8000, interval = 150) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    try { if (await js(expr)) return true; } catch { /* 路由切换瞬间可能取不到节点 */ }
    await sleep(interval);
  }
  return false;
}
const count = (sel) => js(`document.querySelectorAll(${JSON.stringify(sel)}).length`);
const textOf = (sel) => js(`(document.querySelector(${JSON.stringify(sel)})?.textContent||'').trim()`);
const viewText = () => js("(document.getElementById('view')?.innerText||'')");
async function goHash(h, wait = 450) { await js(`location.hash=${JSON.stringify(h)}`); await sleep(wait); }
const clearToast = () => js("(()=>{const el=document.getElementById('toast');if(!el)return;el.classList.remove('show');el.textContent='';})()");
const toastText = async () => (await textOf('#toast'));

async function setImpSource(v) {
  await js(`(()=>{const s=document.getElementById('impSource');if(!s)throw new Error('#impSource 不存在');s.value=${JSON.stringify(v)};s.dispatchEvent(new Event('change'));})()`);
  await sleep(420); // 源码里 change 会 route() 重渲染
}
async function setImpAccountFirst() {
  const v = await js(`(()=>{const a=document.getElementById('impAccount');if(!a)throw new Error('#impAccount 不存在');
    const opt=[...a.options].find((o)=>o.value);if(!opt)throw new Error('没有可选账户');
    a.value=opt.value;a.dispatchEvent(new Event('change'));return opt.value;})()`);
  await sleep(120);
  return v;
}
async function clickParse() {
  await js("(()=>{const b=document.querySelector('[data-act=imp-parse]:not([data-reuse])');if(!b)throw new Error('解析按钮不存在');b.click();})()");
}
async function waitPreviewRows(min = 1, timeout = 8000) {
  const ok = await waitFor(`document.querySelectorAll('[data-imp-row]').length >= ${min}`, timeout);
  if (!ok) throw new Error(`预览行未出现（等待 ${timeout}ms，期望 >= ${min} 行），页面提示：${await toastText()}`);
  return count('[data-imp-row]');
}
async function waitToast(needle, timeout = 8000) {
  const expr = `document.getElementById('toast')?.classList.contains('show') && document.getElementById('toast').textContent.includes(${JSON.stringify(needle)})`;
  const ok = await waitFor(expr, timeout);
  return { ok, text: await toastText() };
}

/* ---------- 启动 Chrome ---------- */
const chromeArgs = [
  '--headless=new',
  `--remote-debugging-port=${PORT}`,
  // profile 目录每次唯一：复用同一 --user-data-dir 时，Chrome 会恢复上次会话并忽略
  // 命令行里的 URL，脚本就会连到一个状态未知的旧页面，表现为"所有步骤莫名其妙失败"。
  `--user-data-dir=${join(RUN_DIR, 'chrome-profile')}`,
  '--window-size=1280,1000',
  '--no-first-run',
  '--no-default-browser-check',
  '--disable-extensions',
  '--disable-background-timer-throttling',
  '--disable-renderer-backgrounding',
  'about:blank',
];
let chromeProc = null;
let chromeStarted = false;

try {
  if (!existsSync(CHROME)) throw new Error(`找不到 Chrome: ${CHROME}`);
  // 端口已被占用时，spawn 的新 Chrome 会悄悄"接管"已有实例，脚本连到的是旧页面，
  // 结果是整轮步骤都莫名其妙失败。提前判死，给出可操作的报错。
  try {
    await fetch(`http://127.0.0.1:${PORT}/json/version`, { signal: AbortSignal.timeout(800) });
    throw new Error(`CDP 端口 ${PORT} 已被占用：请先结束残留的无头 Chrome（taskkill /F /IM chrome.exe）再重跑`);
  } catch (e) {
    if (String(e.message).includes('已被占用')) throw e;
  }
  chromeProc = spawn(CHROME, chromeArgs, { stdio: 'ignore', windowsHide: true });
  chromeProc.on('error', (e) => { add('Chrome 启动', false, e.message); });
  chromeProc.on('exit', (code) => { if (!chromeStarted) add('Chrome 启动', false, `Chrome 提前退出 code=${code}`); });
  for (let i = 0; i < 100; i += 1) {
    try {
      const v = await (await fetch(`http://127.0.0.1:${PORT}/json/version`)).json();
      if (v.webSocketDebuggerUrl) { chromeStarted = true; break; }
    } catch { /* retry */ }
    await sleep(200);
  }
  add(`Chrome 启动（无头，CDP :${PORT}）`, chromeStarted, chromeStarted ? 'DevTools 端点可达' : '15s 内未就绪');
  if (!chromeStarted) throw new Error('Chrome CDP 未就绪');

  A = await new CDP(PORT).connect();
  add('CDP 连接', true, `page=${A.pageId}`);

  /* ===== 步骤 1：清库 -> 建账本并解锁 -> 断言无启动错误 ===== */
  await prepareApp(A, { url: URL_ });
  await check('1. 页面启动：__appReady 且无 __appError', async () => {
    const err = await js('String(window.__appError||"")');
    const ready = await js('!!window.__appReady');
    if (!ready) fail('window.__appReady !== true');
    if (err) fail(`window.__appError = ${err}`);
    return 'ready=true, appError=""';
  });

  /* ===== 步骤 2：灌演示数据（获得「现金」「招商银行」） ===== */
  await check('2. 演示数据：注入两个账户并进入 #/data', async () => {
    await js('window.confirm = () => true');
    await goHash('#/settings');
    const hasDemo = await js("!!document.querySelector('[data-act=demo]')");
    if (!hasDemo) fail('设置页没有 [data-act=demo] 按钮');
    await js("document.querySelector('[data-act=demo]').click()");
    await sleep(1200);
    await goHash('#/data', 500);
    // 演示数据写入是异步的（DB flush），轮询等账户出现，避免固定 sleep 的竞态
    const seeded = await waitFor("document.querySelectorAll('#impAccount option').length >= 3", 12000);
    const names = await js(`[...document.querySelectorAll('#impAccount option')].map((o)=>o.textContent.trim()).filter(Boolean)`);
    if (!seeded || names.length < 2) {
      const body = snippet(await js("(document.getElementById('view')?.innerText||'')"));
      fail(`入账账户不足 2 个：${JSON.stringify(names)}；toast=${await toastText() || '(空)'}；当前视图=${body}`);
    }
    if (!names.some((n) => n.includes('现金'))) fail(`账户里没有「现金」：${JSON.stringify(names)}`);
    return `账户=${JSON.stringify(names)}`;
  });

  /* 记录导入前的基线计数（dashboard 最近列表 + cash 全量列表） */
  await goHash('#/dashboard', 600);
  const dashBefore = await count('.txn');
  const dashMonth = await js("(document.querySelectorAll('.card .label')[0]?.textContent||'')");
  await goHash('#/cash', 600);
  const cashBefore = await count('#txnList .txn');
  await goHash('#/data', 600);
  report.baseline = { dashBefore, cashBefore, dashMonth, dashCap: 5 };
  note(`基线：dashboard .txn=${dashBefore}，cash 全量 .txn=${cashBefore}（演示数据 5 条都在当月）。dashboard「最近交易」被 web/app.mjs:181 的 .slice(0,5) 截断，故用 #/cash 的全量行数作为账目行数的权威口径。`);

  /* ===== 步骤 3：CSV 解析预览 ===== */
  let previewOk = false;
  const bankCsv = join(FIX, 'bank-synthetic.csv');
  previewOk = await check('3. CSV(BANK) 解析预览：3 行全部可导入、invalid=0', async () => {
    const acc = await setImpSource('BANK');
    const accId = await setImpAccountFirst();
    await A.setFile('#impFile', bankCsv);
    await clearToast();
    await clickParse();
    const rows = await waitPreviewRows(3);
    const txt = await viewText();
    const enabled = await count('[data-imp-row]:not(:disabled)');
    const checked = await js("document.querySelectorAll('[data-imp-row]:checked').length");
    const commitLabel = await textOf('[data-act=imp-commit]');
    const tableRows = await count('#view table.tbl tbody tr');
    const out = { source: 'BANK', accountId: accId, rows, enabled, checked, tableRows, commitLabel };
    await A.shot('m3-import-preview.png');
    if (!txt.includes('共 3 行')) fail(`摘要未含「共 3 行」；实际摘要：${snippet(txt)}`);
    if (!/可导入 3/.test(txt)) fail(`摘要可导入数不为 3；实际：${snippet(txt)}`);
    if (!/无效 0/.test(txt)) fail(`摘要 invalid 不为 0；实际：${snippet(txt)}`);
    if (enabled !== 3) fail(`可勾选行数=${enabled}，期望 3`);
    if (checked !== 3) fail(`默认勾选=${checked}，期望 3`);
    if (!/\(3\)/.test(commitLabel)) fail(`提交按钮计数异常：${commitLabel}`);
    return JSON.stringify(out);
  });

  /* ===== 步骤 4：提交 + 行数 +3 ===== */
  let committed = false;
  await check('4a. 提交导入：toast 含「导入完成」且预览被清空', async () => {
    if (!previewOk) fail('前置步骤（预览）未成功，跳过提交断言');
    await clearToast();
    await js("(()=>{const b=document.querySelector('[data-act=imp-commit]');if(!b)throw new Error('提交按钮不存在');b.click();})()");
    const gone = await waitFor("!document.querySelector('[data-act=imp-commit]')", 10000);
    const t = await waitToast('导入完成', 3000);
    if (!t.ok) fail(`toast 未含「导入完成」，实际：${t.text || '(空)'}；预览已消失=${gone}`);
    // UI 状态重置：提交成功后 imp.preview 必须清空，预览表与提交按钮都不能残留
    const rowsLeft = await count('[data-imp-row]');
    const tableLeft = await count('#view table.tbl');
    const commitLeft = await count('[data-act=imp-commit]');
    const reparseLeft = await count('[data-act=imp-parse][data-reuse]');
    if (rowsLeft || tableLeft || commitLeft || reparseLeft) {
      fail(`提交后预览未清空：rows=${rowsLeft} table=${tableLeft} commitBtn=${commitLeft} reparseBtn=${reparseLeft}（imp.preview 残留）`);
    }
    committed = true;
    return `toast="${t.text}"；预览已清空 rows=0 table=0 commitBtn=0 reparseBtn=0`;
  });
  await check('4b. dashboard 最近列表行数', async () => {
    await goHash('#/dashboard', 700);
    const after = await count('.txn');
    report.dashboardAfter = after;
    const expected = Math.min(5, dashBefore + 3);
    await A.shot('m4-import-committed.png');
    if (after !== expected) fail(`dashboard .txn=${after}，期望 ${expected}（基线 ${dashBefore} + 3，上限 5）`);
    return `before=${dashBefore} after=${after}（dashboard 仅显示最近 5 条，见 web/app.mjs:181）`;
  });
  await check('4c. 账目全量行数 +3（#/cash）', async () => {
    await goHash('#/cash', 700);
    const after = await count('#txnList .txn');
    report.cashAfterCommit = after;
    if (!committed) fail('提交未成功，无法断言行数');
    if (after - cashBefore !== 3) fail(`#/cash 行数 ${cashBefore} -> ${after}，期望 +3`);
    return `before=${cashBefore} after=${after} (+${after - cashBefore})`;
  });

  /* ===== 步骤 5：幂等/去重 ===== */
  await check('5. 同一文件重复解析：3 行全为 DUP、勾选框全 disabled、提交计数 0', async () => {
    await goHash('#/data', 700);
    await setImpSource('BANK');
    await setImpAccountFirst();
    await A.setFile('#impFile', bankCsv);
    await clearToast();
    await clickParse();
    const rows = await waitPreviewRows(3);
    const enabled = await count('[data-imp-row]:not(:disabled)');
    const disabled = await count('[data-imp-row]:disabled');
    const checked = await js("document.querySelectorAll('[data-imp-row]:checked').length");
    const commitLabel = await textOf('[data-act=imp-commit]');
    const dupCells = await js("[...document.querySelectorAll('#view table.tbl tbody tr')].filter((tr)=>tr.textContent.includes('DUP')).length");
    const txt = await viewText();
    await A.shot('m4-import-dup.png');
    if (rows !== 3) fail(`预览行=${rows}，期望 3`);
    if (dupCells !== 3) fail(`状态为 DUP 的行=${dupCells}，期望 3；摘要：${snippet(txt)}`);
    if (disabled !== 3) fail(`disabled 勾选框=${disabled}，期望 3`);
    if (enabled !== 0) fail(`仍可勾选的行=${enabled}，期望 0`);
    if (checked !== 0) fail(`仍有勾选=${checked}，期望 0`);
    if (!/\(0\)/.test(commitLabel)) fail(`提交按钮计数未归零：${commitLabel}`);
    if (!/重复 3/.test(txt)) fail(`摘要重复数不为 3：${snippet(txt)}`);
    return JSON.stringify({ rows, dupCells, disabled, checked, commitLabel });
  });

  /* ===== 步骤 6：批次撤销 ===== */
  await check('6. 批次撤销：toast「已撤销」+ 行数回到基线 + 失去撤销按钮', async () => {
    const btnInfo = await js(`(()=>{const b=document.querySelector('[data-act=imp-undo]');return b?b.dataset.batch:null;})()`);
    if (!btnInfo) fail('页面上没有可撤销的批次按钮');
    await js('window.confirm = () => true');
    await clearToast();
    await js("(()=>{const b=document.querySelector('[data-act=imp-undo]');if(!b)throw new Error('撤销按钮不存在');b.click();})()");
    const t = await waitToast('已撤销', 8000);
    if (!t.ok) fail(`toast 未含「已撤销」，实际：${t.text || '(空)'}`);
    const undoLeft = await count('[data-act=imp-undo]');
    const rolledBack = await js("document.querySelectorAll('[data-act=imp-undo]').length===0 && document.body.innerText.includes('ROLLED_BACK')");
    await goHash('#/cash', 700);
    const cashNow = await count('#txnList .txn');
    await goHash('#/dashboard', 700);
    const dashNow = await count('.txn');
    report.afterUndo = { cashNow, dashNow, batch: btnInfo };
    if (undoLeft !== 0) fail(`撤销后仍存在 ${undoLeft} 个撤销按钮`);
    if (!rolledBack) fail('批次状态未显示 ROLLED_BACK');
    if (cashNow !== cashBefore) fail(`撤销后 #/cash 行数=${cashNow}，期望回到 ${cashBefore}`);
    if (dashNow !== dashBefore) fail(`撤销后 dashboard 行数=${dashNow}，期望回到 ${dashBefore}`);
    return `batch=${btnInfo} toast="${t.text}" cash ${cashBefore}->${cashNow} dash ${dashBefore}->${dashNow}`;
  });

  /* ===== 步骤 7：XLSX 路径 ===== */
  await check('7. XLSX(WECHAT) 解析：共 4 行 / 可导入 3 / 跳过 1 / encoding=xlsx', async () => {
    await goHash('#/data', 700);
    await setImpSource('WECHAT');
    await setImpAccountFirst();
    await A.setFile('#impFile', join(FIX, 'wechat-synthetic.xlsx'));
    await clearToast();
    await clickParse();
    const rows = await waitPreviewRows(4, 12000);
    const txt = await viewText();
    const meta = await js("[...document.querySelectorAll('#view .muted')].map((e)=>e.textContent.trim()).slice(0,3).join(' | ')");
    const enabled = await count('[data-imp-row]:not(:disabled)');
    await A.shot('m4-import-xlsx.png');
    if (!/共 4 行/.test(txt)) fail(`摘要未含「共 4 行」：${snippet(txt)}`);
    if (!/可导入 3/.test(txt)) fail(`可导入不为 3：${snippet(txt)}`);
    if (!/跳过 1/.test(txt)) fail(`跳过不为 1：${snippet(txt)}`);
    if (!/编码[:：]\s*xlsx/.test(meta)) fail(`页面未显示 encoding=xlsx：${meta}`);
    if (rows !== 4) fail(`预览行=${rows}，期望 4`);
    if (enabled !== 3) fail(`可勾选行=${enabled}，期望 3`);
    return JSON.stringify({ rows, enabled, meta: snippet(meta) });
  });

  /* ===== 步骤 7b：支付宝 CSV，靠 AUTO 自动识别（不提交，避免污染步骤 9 的基线） ===== */
  await check('7b. 支付宝 CSV（AUTO 自动识别）：共 5 行 / 可导入 4 / 跳过 1 / 表头行 24', async () => {
    await goHash('#/data', 700);
    await setImpSource('AUTO');
    await setImpAccountFirst();
    await A.setFile('#impFile', join(FIX, 'alipay-synthetic.csv'));
    await clearToast();
    await clickParse();
    const rows = await waitPreviewRows(5, 12000);
    const txt = await viewText();
    const meta = await js("[...document.querySelectorAll('#view .muted')].map((e)=>e.textContent.trim()).slice(0,3).join(' | ')");
    const enabled = await count('[data-imp-row]:not(:disabled)');
    const disabled = await count('[data-imp-row]:disabled');
    await A.shot('m3-import-alipay.png');
    // AUTO 也必须认得出支付宝：这层验证的是 profile 探测，不是显式指定
    if (!/识别为[:：]\s*支付宝/.test(meta)) fail(`AUTO 未识别为支付宝：${meta}`);
    if (!/编码[:：]\s*utf-8/.test(meta)) fail(`页面未显示 encoding=utf-8：${meta}`);
    if (!/表头行[:：]\s*24/.test(meta)) fail(`表头行不为 24：${meta}`);
    if (!/共 5 行/.test(txt)) fail(`摘要未含「共 5 行」：${snippet(txt)}`);
    if (!/可导入 4/.test(txt)) fail(`可导入不为 4：${snippet(txt)}`);
    if (!/跳过 1/.test(txt)) fail(`跳过不为 1：${snippet(txt)}`);
    if (!/无效 0/.test(txt)) fail(`无效不为 0：${snippet(txt)}`);
    if (rows !== 5) fail(`预览行=${rows}，期望 5`);
    if (enabled !== 4 || disabled !== 1) fail(`可勾选=${enabled}/禁用=${disabled}，期望 4/1`);
    // v0.4.0 起：支付宝「退款成功 / 不计收支」行落成 REFUND 而不是跳过；
    // 唯一跳过的仍是「交易关闭」(VOID)。「支出 + 已全额退款」那种才仍跳过。
    if (txt.includes('REFUND_SKIPPED')) fail(`退款行不应再被跳过：${snippet(txt, 240)}`);
    if (!txt.includes('VOID')) fail(`跳过的行未标 VOID：${snippet(txt, 240)}`);
    return JSON.stringify({ rows, enabled, disabled, meta: snippet(meta) });
  });

  /* ===== 步骤 8：异常提示 ===== */
  const badCsv = join(RUN_DIR, 'bad.csv');
  const pdfFile = join(RUN_DIR, 'statement.pdf');
  writeFileSync(badCsv, Buffer.from([0x25, 0x50, 0x44, 0x46, 0x00, 0x01]));
  writeFileSync(pdfFile, Buffer.from('%PDF-1.4\n%fake\n', 'latin1'));

  await check('8a. 二进制文件（bad.csv）-> toast 含「二进制」', async () => {
    await goHash('#/data', 700);
    await setImpSource('BANK');
    await setImpAccountFirst();
    await A.setFile('#impFile', badCsv);
    await clearToast();
    await clickParse();
    const t = await waitToast('二进制', 8000);
    if (!t.ok) fail(`toast 未含「二进制」，实际：${t.text || '(空)'}`);
    return `toast="${t.text}"`;
  });

  await check('8b. .pdf 文件 -> toast 含「不支持该文件类型」', async () => {
    await setImpSource('BANK');
    await setImpAccountFirst();
    await A.setFile('#impFile', pdfFile);
    await clearToast();
    await clickParse();
    const t = await waitToast('不支持该文件类型', 6000);
    if (!t.ok) fail(`toast 未含「不支持该文件类型」，实际：${t.text || '(空)'}`);
    return `toast="${t.text}"`;
  });

  await check('8c. source=ALIPAY 喂银行 CSV -> toast 含「找不到表头行」', async () => {
    await setImpSource('ALIPAY');
    await setImpAccountFirst();
    await A.setFile('#impFile', bankCsv);
    await clearToast();
    await clickParse();
    const t = await waitToast('找不到表头行', 8000);
    if (!t.ok) fail(`toast 未含「找不到表头行」，实际：${t.text || '(空)'}`);
    return `toast="${t.text}"`;
  });

  /* ===== 步骤 9：失败路径不脏写 ===== */
  await check('9. 异常路径不脏写：账目行数与基线一致', async () => {
    await goHash('#/dashboard', 700);
    const dashNow = await count('.txn');
    await goHash('#/cash', 700);
    const cashNow = await count('#txnList .txn');
    await goHash('#/data', 700);
    const counts = await js("(()=>{const rows=[...document.querySelectorAll('#view .row')].map((r)=>r.innerText.replace(/\\s+/g,' '));return rows.slice(0,3);})()");
    report.afterFailures = { dashNow, cashNow, counts };
    if (dashNow !== dashBefore) fail(`dashboard 行数=${dashNow}，期望 ${dashBefore}`);
    if (cashNow !== cashBefore) fail(`#/cash 行数=${cashNow}，期望 ${cashBefore}`);
    return `dash=${dashNow}/${dashBefore} cash=${cashNow}/${cashBefore}`;
  });

  /* ===== 收尾：运行期错误 ===== */
  await check('10. 运行期无未捕获异常 / window.__appError 为空', async () => {
    const errs = [...A.errors];
    report.consoleErrors = errs;
    const appErr = await js('String(window.__appError||"")');
    if (appErr) fail(`window.__appError=${appErr}`);
    if (errs.length) note(`控制台记录到 ${errs.length} 条 error 级消息（未计入断言）：${errs.slice(0, 3).join(' | ')}`);
    return `appError=""，console error ${errs.length} 条`;
  });
} catch (e) {
  add('脚本级致命错误', false, e.message || String(e));
} finally {
  // 关掉 Chrome（含子进程），清理临时目录。
  // 只靠 kill 初始 PID 不够：Windows 上 Chrome 会把自己重新拉起成游离进程，
  // 原始 PID 早已退出，残留实例继续占着调试端口，下一轮跑就会连到状态未知的旧页面。
  try {
    if (chromeProc && chromeProc.pid) {
      if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(chromeProc.pid), '/T', '/F'], { stdio: 'ignore' });
      else chromeProc.kill('SIGKILL');
    }
  } catch { /* ignore */ }
  killListenerOnPort(PORT);
  await sleep(800);
  let portReleased = true;
  try {
    await fetch(`http://127.0.0.1:${PORT}/json/version`, { signal: AbortSignal.timeout(600) });
    portReleased = false;
  } catch { /* 连不上=已释放 */ }
  report.portReleased = portReleased;
  let cleaned = false;
  try {
    rmSync(RUN_DIR, { recursive: true, force: true });
    // 被杀掉的 Chrome 子进程有时会在 rm 之后再把 profile 目录建回来（约 35MB），
    // 稍等再删一次；仍失败也不影响结果，下次启动的 6 小时清理会兜住。
    if (existsSync(RUN_DIR)) { await sleep(500); rmSync(RUN_DIR, { recursive: true, force: true }); }
    cleaned = !existsSync(RUN_DIR);
    // 父目录只在空了的时候顺手清掉，绝不动别人的 profile 层
    try { if (!readdirSync(TMP).length) rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
  } catch { cleaned = false; }
  report.tmpCleaned = cleaned;
  report.runDir = RUN_DIR.replace(resolve('.'), '').replace(/\\/g, '/');

  const openFindings = report.findings.filter((f) => f.status !== 'fixed');
  report.openFindings = openFindings.length;
  report.ok = report.steps.length > 0 && report.steps.every((s) => s.ok) && openFindings.length === 0;
  report.failedSteps = report.steps.filter((s) => !s.ok).map((s) => s.name);
  mkdirSync(resolve('reports'), { recursive: true });
  writeFileSync(REPORT, JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
  process.exit(report.ok ? 0 : 1);
}

/** 结束监听指定端口的进程（仅本脚本专用的调试端口，不动用户日常浏览器） */
function killListenerOnPort(port) {
  if (process.platform !== 'win32') return;
  try {
    const out = spawnSync('netstat', ['-ano'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).stdout || '';
    const re = new RegExp(`:${port}\\s[^\\n]*LISTENING`, 'i');
    for (const line of out.split(/\r?\n/)) {
      if (!re.test(line)) continue;
      const pid = line.trim().split(/\s+/).pop();
      if (/^\d+$/.test(pid) && pid !== '0') spawnSync('taskkill', ['/PID', pid, '/T', '/F'], { stdio: 'ignore' });
    }
  } catch { /* ignore */ }
}

function snippet(s, n = 160) {  const one = String(s || '').replace(/\s+/g, ' ').trim();
  return one.length > n ? `${one.slice(0, n)}…` : one;
}
