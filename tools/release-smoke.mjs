#!/usr/bin/env node
// 发布产物冒烟：把 dist/ 里**解包后的目录**用内置静态服务器托管，再用真实浏览器跑一遍。
// 目的是验证「打出来的包」本身可用，而不是验证源码目录——两者路径布局不同，
// 只测源码很容易漏掉"产物缺文件/路径错"这类问题。
import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { join, resolve, extname, sep } from 'node:path';
import { readFileSync, mkdirSync, writeFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { CDP, launchChrome, stopChrome, cleanRunDir, sweepStale, sleep, portBusy } from './lib/cdp.mjs';
import { prepareApp } from './lib/vault-e2e.mjs';
import { readXlsx } from '../src/import/xlsx-reader.mjs';

// 版本号从 package.json 单一来源读取：报告名、断言期望值、截图名都跟着走，
// 否则每次发版都会把上一版的数字带进来（v0.3.0 时就是写死的）。
const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
const VERSION = pkg.version;
const ROOT = resolve('dist', `${pkg.name}-${VERSION}`);
const PORT = Number(process.env.SMOKE_PORT || 8799);
const CDP_PORT = Number(process.env.CDP_PORT || 9233);
const CHROME = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const URL_ = `http://127.0.0.1:${PORT}/web/index.html`;
const OUT_UI = resolve('reports/ui');
const PARENT = resolve('.tmp/release-smoke');
const RUN_DIR = join(PARENT, String(process.pid));
const DL = join(RUN_DIR, 'downloads');
const REPORT = resolve(`reports/release-${VERSION}-smoke.json`);

const MIME = {
  '.html': 'text/html; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.wasm': 'application/wasm',
  '.md': 'text/markdown; charset=utf-8', '.sql': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml',
};

const report = { generatedAt: new Date().toISOString(), serving: ROOT, url: URL_, steps: [], screenshots: [], consoleErrors: [] };
const add = (name, ok, detail = '') => report.steps.push({ name, ok, detail });
async function check(name, fn) {
  try { const d = await fn(); add(name, true, d == null ? '' : String(d)); return true; }
  catch (e) { add(name, false, (e && e.message) || String(e)); return false; }
}
const fail = (m) => { throw new Error(m); };

/* ---------- 静态服务器（只读，防目录穿越） ---------- */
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
mkdirSync(DL, { recursive: true });
sweepStale(PARENT, String(process.pid));

let chrome = null;
let A = null;
const js = (e) => A.evalx(e);
async function waitFor(expr, timeout = 10000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { if (await js(expr)) return true; await sleep(200); }
  return false;
}
async function waitDownload(ext, since, timeout = 12000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const f = readdirSync(DL).filter((x) => x.endsWith(ext) && statSync(join(DL, x)).mtimeMs >= since);
    if (f.length) return join(DL, f[0]);
    await sleep(200);
  }
  return null;
}

try {
  chrome = await launchChrome({ chromePath: CHROME, port: CDP_PORT, runDir: RUN_DIR });
  add('Chrome 启动', true, `cdp=${CDP_PORT}`);
  A = await new CDP(CDP_PORT).connect();
  add('CDP 连接', true, `page=${A.pageId}`);
  await A.send('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: DL });
  // 产物冒烟也要走真实登录：建账本 → 加密写入 → UI 解锁，顺便验证产物里
  // src/vault/* 与 web/vault-ui.mjs 都打进包了（缺文件会在这里直接失败）。
  await prepareApp(A, { url: URL_ });

  await check('1. 产物能启动并解锁（无 __appError，无非 200 资源）', async () => {
    const err = await js('String(window.__appError||"")');
    if (err) fail(`__appError=${err}`);
    const hasDb = await js("typeof window.__appReady!=='undefined'");
    if (!hasDb) fail('应用未就绪');
    return 'appError=""';
  });

  await check(`2. 版本号与发布版本一致（v${VERSION}）`, async () => {
    await js("location.hash='#/settings'"); await sleep(700);
    const v = await js("document.getElementById('appVersion')?.textContent||''");
    if (v !== `v${VERSION}`) fail(`设置页显示 ${JSON.stringify(v)}，期望 v${VERSION}`);
    return v;
  });

  await check('3. 记账可用（灌演示数据 + 新增一笔）', async () => {
    await js('window.confirm=()=>true');
    await js("document.querySelector('[data-act=demo]').click()"); await sleep(1300);
    await js("location.hash='#/dashboard'"); await sleep(600);
    await js("document.getElementById('addBtn').click()"); await sleep(300);
    await js(`(()=>{const a=document.getElementById('mAmount');a.value='66.66';a.dispatchEvent(new Event('input'));
      const n=document.getElementById('mNote');n.value='release smoke';n.dispatchEvent(new Event('input'));
      document.getElementById('mSave').click();})()`);
    await sleep(900);
    const body = await js("(document.body.innerText||'')");
    if (!body.includes('66.66')) fail('新增的账目未出现在首页');
    return '新增 66.66 已入账';
  });

  await check('4. 导入面板可解析（产物内 src/import 齐全）', async () => {
    await js("location.hash='#/data'"); await sleep(700);
    await A.setFile('#impFile', resolve('tests/fixtures/bank-synthetic.csv'));
    await js("document.querySelector('[data-act=imp-parse]').click()");
    const ok = await waitFor("document.querySelectorAll('[data-imp-row]').length===3", 12000);
    if (!ok) fail('预览未出现 3 行');
    const txt = await js("(document.getElementById('view')?.innerText||'')");
    if (!/共 3 行/.test(txt)) fail('摘要不符');
    return '银行 CSV 解析出 3 行';
  });

  await check('5. 导出 CSV 落盘（产物内 src/export 齐全）', async () => {
    for (const f of readdirSync(DL)) rmSync(join(DL, f), { force: true });
    await js("(()=>{const f=document.getElementById('expFormat');f.value='CSV';f.dispatchEvent(new Event('change'));})()");
    const at = Date.now();
    await js("document.querySelector('[data-act=export]').click()");
    const file = await waitDownload('.csv', at);
    if (!file) fail('未产生 CSV');
    const bytes = readFileSync(file);
    if (!(bytes[0] === 0xef && bytes[1] === 0xbb)) fail('缺 BOM');
    const rows = bytes.toString('utf8').replace(/^\uFEFF/, '').split('\r\n').filter(Boolean);
    if (rows.length < 2) fail(`CSV 行数异常：${rows.length}`);
    return `rows=${rows.length}`;
  });

  await check('6. 导出 XLSX 且能被读回', async () => {
    await js("(()=>{const f=document.getElementById('expFormat');f.value='XLSX';f.dispatchEvent(new Event('change'));})()");
    for (const f of readdirSync(DL)) rmSync(join(DL, f), { force: true });
    const at = Date.now();
    await js("document.querySelector('[data-act=export]').click()");
    const file = await waitDownload('.xlsx', at);
    if (!file) fail('未产生 XLSX');
    const back = await readXlsx(new Uint8Array(readFileSync(file)));
    if (back.rows.length < 2) fail(`读回行数=${back.rows.length}`);
    return `rows=${back.rows.length}`;
  });

  report.screenshots.push(await A.shotInto(OUT_UI, `release-${VERSION}-smoke.png`));

  await check('7. 运行期无未捕获异常', async () => {
    report.consoleErrors = [...A.errors];
    if (report.consoleErrors.length) fail(`${report.consoleErrors.length} 条：${report.consoleErrors[0]}`);
    return '0 条';
  });
} catch (e) {
  add('脚本级致命错误', false, e.message || String(e));
} finally {
  stopChrome(chrome, CDP_PORT);
  for (let i = 0; i < 25 && (await portBusy(CDP_PORT)); i += 1) await sleep(200);
  report.tmpCleaned = cleanRunDir(RUN_DIR);
  server.close();
  report.ok = report.steps.length > 0 && report.steps.every((s) => s.ok);
  report.failedSteps = report.steps.filter((s) => !s.ok).map((s) => s.name);
  writeFileSync(REPORT, `${JSON.stringify(report, null, 2)}\n`);
  console.log(JSON.stringify(report, null, 2));
  process.exit(report.ok ? 0 : 1);
}
