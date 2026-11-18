#!/usr/bin/env node
// M8 财务分析页性能实测：1 万笔流水下的「首屏可交互」与分析页渲染耗时。
//
// 实测方法（可复现，写进 reports/m8-analysis-bench.json）：
//   1. Node 侧用 sql.js + 确定性 PRNG（mulberry32，固定种子）生成 10,000 笔流水，
//      分布在 24 个月 / 5 个账户 / 12 个分类，含转账与退款；
//   2. 先在 Node 里直接跑 S1~S7 的 SQL，报单条查询的 p50/p95（纯数据库成本）；
//   3. 把库字节灌进页面 IndexedDB，真实浏览器加载应用；
//   4. 「首屏可交互」= 应用 boot 完成（window.__appReadyAt，零点即 navigationStart）；
//   5. 「分析页可交互」= 切到 #/analysis 到 #analysisReady 出现之间的毫秒数（含 7 条聚合 SQL）；
//   6. 每个指标跑 N 轮取 p50/p95；判定阈值 p95 < 1500ms。
//
// 注意：首屏时间主要由 web/data.mjs 的 loadMirror()（启动时全量读 txn 进内存）决定，
// 那是 M1 数据层的既有实现，不属于本次新增模块。本脚本会把两者分开报，便于定位。
import { writeFileSync, mkdirSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { join, resolve, extname, sep } from 'node:path';
import { createRequire } from 'node:module';
import { CDP, launchChrome, stopChrome, cleanRunDir, sweepStale, sleep } from './lib/cdp.mjs';
import { prepareApp, unlockThroughUi } from './lib/vault-e2e.mjs';
import { SCHEMA_SQL } from '../src/db/schema-sql.mjs';
import {
  summaryQuery, trendQuery, topCategoriesQuery, leafCategoriesQuery,
  topExpensesQuery, accountsQuery, excludedFxQuery, excludedArchivedQuery,
} from '../src/db/analysis-queries.mjs';

const require = createRequire(import.meta.url);
const initSqlJs = require('sql.js');

const ROOT = resolve('.');
const PORT = Number(process.env.APP_PORT || 8767);
const CDP_PORT = Number(process.env.CDP_PORT || 9235);
const CHROME = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const URL_ = `http://127.0.0.1:${PORT}/web/index.html`;
const REPORT = resolve('reports/m8-analysis-bench.json');
const PARENT = resolve('.tmp/analysis-bench');
const RUN_DIR = join(PARENT, String(process.pid));

const ROWS = Number(process.env.BENCH_ROWS || 10000);
const ROUNDS = Number(process.env.BENCH_ROUNDS || 8);
const SQL_ITERS = Number(process.env.BENCH_SQL_ITERS || 20);
const BUDGET_MS = 1500;

const MIME = {
  '.html': 'text/html; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.wasm': 'application/wasm', '.svg': 'image/svg+xml',
};

/* ---------- 确定性数据生成 ---------- */
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const ACCS = [
  { id: 'b_cash', name: '现金', type: 'CASH', opening: 100000, active: 1 },
  { id: 'b_cmb', name: '招行储蓄卡', type: 'BANK', opening: 800000, active: 1 },
  { id: 'b_icbc', name: '工行工资卡', type: 'BANK', opening: 300000, active: 1 },
  { id: 'b_alipay', name: '支付宝', type: 'PLATFORM', opening: 50000, active: 1 },
  { id: 'b_old', name: '旧卡（归档）', type: 'BANK', opening: 20000, active: 0 },
];
const CATS = [
  { id: 'k_food', name: '餐饮', parent: null }, { id: 'k_food_take', name: '外卖', parent: 'k_food' },
  { id: 'k_traffic', name: '交通', parent: null }, { id: 'k_traffic_metro', name: '地铁', parent: 'k_traffic' },
  { id: 'k_home', name: '房租', parent: null }, { id: 'k_shop', name: '购物', parent: null },
  { id: 'k_shop_daily', name: '日用品', parent: 'k_shop' }, { id: 'k_fun', name: '娱乐', parent: null },
  { id: 'k_med', name: '医疗', parent: null }, { id: 'k_edu', name: '教育', parent: null },
  { id: 'k_salary', name: '工资', parent: null }, { id: 'k_bonus', name: '奖金', parent: null },
];
const EXPENSE_CATS = ['k_food_take', 'k_traffic_metro', 'k_home', 'k_shop_daily', 'k_fun', 'k_med', 'k_edu', 'k_traffic', 'k_shop', 'k_food'];
const INCOME_CATS = ['k_salary', 'k_bonus'];

function generate(rows) {
  const rnd = mulberry32(20261115);
  const pick = (arr) => arr[Math.floor(rnd() * arr.length)];
  const out = [];
  const startOrd = 2024 * 12 + 11; // 2024-12 起，共 24 个月
  for (let i = 0; i < rows; i += 1) {
    const ord = startOrd + Math.floor(rnd() * 24);
    const y = Math.floor(ord / 12);
    const m = (ord % 12) + 1;
    const d = 1 + Math.floor(rnd() * 28);
    const date = `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    const r = rnd();
    const acc = pick(ACCS.filter((a) => a.active));
    if (r < 0.03) {
      // 3% 转账
      const other = pick(ACCS.filter((a) => a.active && a.id !== acc.id));
      out.push({ id: `bt${i}`, date, type: 'TRANSFER', amount: 10000 + Math.floor(rnd() * 500000), from: acc.id, to: other.id, cat: null });
    } else if (r < 0.06) {
      // 3% 退款
      out.push({ id: `bt${i}`, date, type: 'REFUND', amount: 500 + Math.floor(rnd() * 30000), from: null, to: acc.id, cat: pick(EXPENSE_CATS) });
    } else if (r < 0.14) {
      // 8% 收入
      out.push({ id: `bt${i}`, date, type: 'INCOME', amount: 500000 + Math.floor(rnd() * 1500000), from: null, to: acc.id, cat: pick(INCOME_CATS) });
    } else {
      out.push({ id: `bt${i}`, date, type: 'EXPENSE', amount: 500 + Math.floor(rnd() * 400000), from: acc.id, to: null, cat: pick(EXPENSE_CATS) });
    }
  }
  return out;
}

async function buildDb(rows) {
  const SQL = await initSqlJs({ locateFile: (f) => join('node_modules/sql.js/dist', f) });
  const db = new SQL.Database();
  for (const v of ['v1', 'v2', 'v3']) db.exec(SCHEMA_SQL[`src/db/schema/${v}.sql`]);
  db.run('PRAGMA user_version=3');
  const now = '2026-11-15T00:00:00.000Z';
  for (const [i, a] of ACCS.entries()) {
    db.run(`INSERT INTO account(id,name,type,currency_code,opening_balance_cents,sort_no,is_active,owner_id,created_at_utc,updated_at_utc)
            VALUES(?,?,?,'CNY',?,?,?,'local',?,?)`, [a.id, a.name, a.type, a.opening, i, a.active, now, now]);
  }
  for (const c of CATS) {
    db.run(`INSERT INTO category(id,name,parent_id,direction,sort_no,is_active,owner_id,created_at_utc,updated_at_utc)
            VALUES(?,?,?,?,0,1,'local',?,?)`, [c.id, c.name, c.parent, c.parent ? 'OUT' : 'BOTH', now, now]);
  }
  db.run('BEGIN');
  for (const t of rows) {
    db.run(`INSERT INTO txn(id,type,amount_cents,from_account_id,to_account_id,category_id,occurred_at_utc,txn_date,
                             tz_id,tz_offset_minutes,note,payee,currency_code,status,owner_id,created_at_utc,updated_at_utc)
            VALUES(?,?,?,?,?,?,?,?,'Asia/Shanghai',480,'','','CNY','CONFIRMED','local',?,?)`,
    [t.id, t.type, t.amount, t.from, t.to, t.cat, `${t.date}T04:00:00.000Z`, t.date, now, now]);
  }
  db.run('COMMIT');
  return db;
}

const pct = (arr, p) => {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))];
};
const stats = (arr) => ({ n: arr.length, p50: +pct(arr, 50).toFixed(1), p95: +pct(arr, 95).toFixed(1), max: +Math.max(...arr).toFixed(1) });

/* ---------- 静态服务器 ---------- */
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
mkdirSync(resolve('reports'), { recursive: true });
sweepStale(PARENT, String(process.pid));
mkdirSync(RUN_DIR, { recursive: true });

const report = {
  generatedAt: new Date().toISOString(),
  rows: ROWS, rounds: ROUNDS, sqlIters: SQL_ITERS, budgetMs: BUDGET_MS,
  dataset: { accounts: ACCS.length, categories: CATS.length, months: 24 },
  sql: {}, browser: {}, verdict: {},
};

let chrome = null;
let A = null;

try {
  /* ---------- 1. Node 侧：SQL 单条成本 ---------- */
  const t0 = Date.now();
  const rows = generate(ROWS);
  const db = await buildDb(rows);
  report.buildMs = Date.now() - t0;
  report.dbBytes = db.export().byteLength;

  const RANGE = { from: '2026-06-01', to: '2026-11-30', excludeAccounts: ['b_old'] };
  const QUERIES = [
    ['S1 概览', summaryQuery(RANGE)],
    ['S2 趋势（按月）', trendQuery({ ...RANGE, bucket: 'month' })],
    ['S2 趋势（按天）', trendQuery({ ...RANGE, bucket: 'day' })],
    ['S3 一级分类', topCategoriesQuery(RANGE)],
    ['S3 二级分类', leafCategoriesQuery(RANGE)],
    ['S5 Top5', topExpensesQuery(RANGE)],
    ['S4 账户余额', accountsQuery({ from: RANGE.from, to: RANGE.to })],
    ['S7 非 CNY 计数', excludedFxQuery(RANGE)],
    ['S7 归档计数', excludedArchivedQuery(RANGE)],
  ];
  const allRows = (sql, params) => {
    const st = db.prepare(sql);
    try { st.bind(params ?? []); const out = []; while (st.step()) out.push(st.getAsObject()); return out; } finally { st.free(); }
  };
  for (const [name, q] of QUERIES) {
    const times = [];
    let rowCount = 0;
    for (let i = 0; i < SQL_ITERS; i += 1) {
      const s = performance.now();
      const r = allRows(q.sql, q.params);
      times.push(performance.now() - s);
      rowCount = r.length;
    }
    report.sql[name] = { ...stats(times), returnedRows: rowCount };
  }

  /* ---------- 2. 浏览器侧：首屏与分析页 ---------- */
  const b64 = Buffer.from(db.export()).toString('base64');
  db.close();

  chrome = await launchChrome({ chromePath: CHROME, port: CDP_PORT, runDir: RUN_DIR });
  A = await new CDP(CDP_PORT).connect();
  await prepareApp(A, { b64, schemaVersion: 3, url: URL_ });

  const boot = [];            // navigationStart → ready（含等待输口令）
  const unlock = [];          // 纯 PBKDF2 + verifier 解密
  const init = [];            // SQL init + loadMirror + 首屏渲染
  const work = [];            // unlock + init：真正可归因于应用的性能
  const render = [];
  for (let i = 0; i < ROUNDS; i += 1) {
    await A.goto(URL_);
    // 每轮重载都会重新上锁，必须重新解锁
    await unlockThroughUi(A);
    const marks = await A.evalx(`({
      boot: Number(window.__appReadyAt||0),
      unlock: Number(window.__vaultUnlockMs||0),
      init: Number(window.__appInitMs||0),
    })`);
    if (marks.boot > 0) boot.push(marks.boot);
    if (marks.unlock > 0) unlock.push(marks.unlock);
    if (marks.init > 0) init.push(marks.init);
    if (marks.unlock > 0 && marks.init > 0) work.push(marks.unlock + marks.init);
    // 切到分析页，等到 #analysisReady 出现（含 7 条聚合 SQL + SVG 渲染）
    const ms = await A.evalx(`(async () => {
      const t = performance.now();
      location.hash = '#/analysis';
      let guard = 0;
      while (!document.getElementById('analysisReady') && guard < 20000) {
        await new Promise((r) => setTimeout(r, 0));
        guard += 1;
      }
      return document.getElementById('analysisReady') ? performance.now() - t : -1;
    })()`);
    if (ms >= 0) render.push(ms);
    await sleep(120);
  }

  report.browser.firstPaint = stats(boot);
  report.browser.vaultUnlock = stats(unlock);
  report.browser.appInit = stats(init);
  report.browser.startupWork = stats(work);
  report.browser.analysisRender = stats(render);
  report.browser.mirrorTxns = ROWS;
  report.verdict = {
    firstPaintP95: report.browser.firstPaint.p95,
    startupWorkP95: report.browser.startupWork.p95,
    vaultUnlockP95: report.browser.vaultUnlock.p95,
    analysisRenderP95: report.browser.analysisRender.p95,
    withinBudget: report.browser.startupWork.p95 < BUDGET_MS,
    note: '加账本加密后，navigationStart→ready 含「等人输口令」的自动化等待（约 1.2s），不能当性能指标。'
      + '判定阈值改用 startupWork = __vaultUnlockMs(PBKDF2 210k + verifier) + __appInitMs(SQL init + loadMirror + 首屏渲染)；'
      + '分析页口径 = hash 切换 → #analysisReady 出现',
  };
} catch (e) {
  report.error = (e && e.message) || String(e);
} finally {
  if (chrome) stopChrome(chrome, CDP_PORT);
  try { server.close(); } catch { /* ignore */ }
  await sleep(1000);
  cleanRunDir(RUN_DIR);
  writeFileSync(REPORT, JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
  process.exit(report.error ? 1 : (report.verdict.withinBudget ? 0 : 2));
}
