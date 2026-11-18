#!/usr/bin/env node
// v2 → v3 浏览器端迁移 E2E（在账本加密启用后重做）。
//
// 之前只在真实 SQLite 里验证了 v3.sql 本身；这条路径覆盖 web/data.mjs 的
// init() → migrateTo() → 「先写加密安全快照 → 内存副本迁移 → flush 备用槽 → 原子切指针」。
//
// 做法：
//   1. Node 侧用 sql.js 建一个真实 v2 库（4 笔流水 / external_ref）；
//   2. 借 tools/lib/vault-e2e.mjs 用账本密钥**加密注入** v2 快照（schemaVersion=2）；
//   3. UI 解锁触发应用自动迁移到 v3；
//   4. 用 readVaultState() 把密文槽与安全快照解密读回 Node，逐项核对 user_version /
//      行数 / 金额 / external_ref / 新列与新 CHECK / 快照与注入字节逐字节相同；
//   5. UI 记一笔 REFUND、重新解锁刷新，证明 v3 库持久化且不重复迁移。
//
// 托管源码目录（含新账本模块），不是旧 0.4.0 发布产物。
import { writeFileSync, mkdirSync } from 'node:fs';
import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { join, resolve, extname, sep } from 'node:path';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { CDP, launchChrome, stopChrome, cleanRunDir, sweepStale, sleep } from './lib/cdp.mjs';
import { prepareApp, readVaultState, unlockThroughUi } from './lib/vault-e2e.mjs';
import { SCHEMA_SQL } from '../src/db/schema-sql.mjs';

const require = createRequire(import.meta.url);
const initSqlJs = require('sql.js');

const ROOT = resolve('.');
const PORT = Number(process.env.APP_PORT || 8771);
const CDP_PORT = Number(process.env.CDP_PORT || 9237);
const CHROME = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const URL_ = `http://127.0.0.1:${PORT}/web/index.html`;
const OUT_UI = resolve('reports/ui');
const PARENT = resolve('.tmp/ui-migration-v3');
const RUN_DIR = join(PARENT, String(process.pid));
const REPORT = resolve('reports/m8-migration-v3-verify.json');

const MIME = {
  '.html': 'text/html; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.wasm': 'application/wasm', '.svg': 'image/svg+xml',
};
const report = { generatedAt: new Date().toISOString(), serving: ROOT, url: URL_, steps: [], screenshots: [] };
const add = (name, ok, detail = '') => report.steps.push({ name, ok, detail });
async function check(name, fn) {
  try { const d = await fn(); add(name, true, d == null ? '' : String(d)); return true; }
  catch (e) { add(name, false, (e && e.message) || String(e)); return false; }
}
const fail = (m) => { throw new Error(m); };
const sha256 = (b) => createHash('sha256').update(Buffer.from(b)).digest('hex');

async function buildV2() {
  const SQL = await initSqlJs({ locateFile: (f) => join('node_modules/sql.js/dist', f) });
  const db = new SQL.Database();
  db.exec(SCHEMA_SQL['src/db/schema/v1.sql']);
  db.exec(SCHEMA_SQL['src/db/schema/v2.sql']);
  db.run('PRAGMA user_version=2');
  const now = '2026-11-15T02:00:00.000Z';
  const acc = (id, name, type, opening) => db.run(
    `INSERT INTO account(id,name,type,currency_code,opening_balance_cents,sort_no,is_active,owner_id,created_at_utc,updated_at_utc)
     VALUES(?,?,?,'CNY',?,0,1,'local',?,?)`, [id, name, type, opening, now, now]);
  acc('mv_cash', '现金', 'CASH', 0);
  acc('mv_bank', '招商银行', 'BANK', 100000);
  db.run(`INSERT INTO category(id,name,direction,sort_no,is_active,owner_id,created_at_utc,updated_at_utc)
          VALUES('mv_food','餐饮','OUT',0,1,'local',?,?)`, [now, now]);
  db.run(`INSERT INTO category(id,name,direction,sort_no,is_active,owner_id,created_at_utc,updated_at_utc)
          VALUES('mv_salary','工资','IN',0,1,'local',?,?)`, [now, now]);
  const txn = (id, type, amount, from, to, cat, date, ext) => db.run(
    `INSERT INTO txn(id,type,amount_cents,from_account_id,to_account_id,category_id,external_ref,
                     occurred_at_utc,txn_date,tz_id,tz_offset_minutes,note,payee,currency_code,status,
                     owner_id,created_at_utc,updated_at_utc)
     VALUES(?,?,?,?,?,?,?,?,?,'Asia/Shanghai',480,'','','CNY','CONFIRMED','local',?,?)`,
    [id, type, amount, from, to, cat, ext, `${date}T04:00:00.000Z`, date, now, now]);
  txn('mv_t1', 'EXPENSE', 3250, 'mv_cash', null, 'mv_food', '2026-11-02', 'EXT-001');
  txn('mv_t2', 'INCOME', 800000, null, 'mv_bank', 'mv_salary', '2026-11-03', null);
  txn('mv_t3', 'TRANSFER', 50000, 'mv_bank', 'mv_cash', null, '2026-11-04', null);
  txn('mv_t4', 'EXPENSE', 12800, 'mv_bank', null, 'mv_food', '2026-11-05', 'EXT-004');
  const bytes = db.export();
  db.close();
  return { bytes, SQL };
}
function rowsOf(db, sql) {
  const st = db.prepare(sql);
  try { const out = []; while (st.step()) out.push(st.getAsObject()); return out; } finally { st.free(); }
}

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
async function shot(name) { await A.shotInto(OUT_UI, name); report.screenshots.push(`reports/ui/${name}`); }

try {
  const { bytes: v2bytes, SQL } = await buildV2();
  report.v2Bytes = v2bytes.byteLength;
  report.v2Sha256 = sha256(v2bytes);
  const b64 = Buffer.from(v2bytes).toString('base64');

  chrome = await launchChrome({ chromePath: CHROME, port: CDP_PORT, runDir: RUN_DIR });
  A = await new CDP(CDP_PORT).connect();

  await check('1. 加密注入 v2 库并解锁，应用自动迁移到 v3', async () => {
    await prepareApp(A, { b64, schemaVersion: 2, url: URL_ });
    const err = await js('String(window.__appError||"")');
    if (err) fail(`__appError=${err}`);
    await goHash('#/data');
    const txt = await viewText();
    if (!txt.includes('schema v3')) fail(`数据页未显示 schema v3：${txt.slice(0, 160)}`);
    await shot('migration-v3-data-page.png');
    return `${v2bytes.byteLength} 字节 v2 → v3`;
  });

  let state = null;
  await check('2. 落盘全为密文：槽 / 安全快照 / 无旧明文键', async () => {
    state = await readVaultState(A);
    const recs = state.records;
    if (recs.some((r) => r.hasPlainBytes)) fail('仍存在明文 bytes 记录');
    if (recs.some((r) => /^(meta|slot:|safety:)/.test(r.key))) fail('存在无账本前缀的旧键');
    const slots = recs.filter((r) => r.key.includes(':slot:'));
    if (slots.length < 2) fail(`槽数 ${slots.length}，期望 A/B 两个`);
    for (const r of slots) {
      if (!r.blobB64) fail(`${r.key} 没有密文`);
      if (sha256(Buffer.from(r.blobB64, 'base64')) !== r.checksum) fail(`${r.key} checksum 不是密文哈希`);
      if (!r.plainB64) fail(`${r.key} 无法解密`);
    }
    return `${slots.length} 个槽 + 安全快照，均为 LVLT1 密文`;
  });

  await check('3. 安全快照：safety:pre-migrate-v2 解密后与注入字节逐字节相同', async () => {
    const safety = state.records.find((r) => r.key.includes('safety:pre-migrate-v2'));
    if (!safety) fail('没有生成迁移前安全快照');
    if (safety.label !== 'v2 → v3') fail(`label=${safety.label}`);
    if (safety.schemaVersion !== 2) fail(`快照 schemaVersion=${safety.schemaVersion}`);
    const plain = Buffer.from(safety.plainB64, 'base64');
    if (!plain.equals(Buffer.from(v2bytes))) fail(`快照与注入库不一致（${plain.length} vs ${v2bytes.byteLength}）`);
    if (sha256(Buffer.from(safety.blobB64, 'base64')) !== safety.checksum) fail('快照 checksum 不符');
    return `${plain.length} 字节逐字节相同 · label=${safety.label}`;
  });

  await check('4. 升级后的槽：user_version=3、meta 指向 v3、checksum 正确', async () => {
    const meta = state.records.find((r) => r.key.endsWith(':meta'));
    if (!meta) fail('没有 namespaced meta');
    // meta 是明文 JSON（不含账目），readVaultState 不解密它；直接读出来看活动槽指针
    const metaObj = await A.evalx(`(async()=>{
      const db=await new Promise((res,rej)=>{const q=indexedDB.open('bookslite',1);q.onsuccess=()=>res(q.result);q.onerror=()=>rej(q.error)});
      return await new Promise((res,rej)=>{const q=db.transaction('kv','readonly').objectStore('kv').get(${JSON.stringify(state.vaults[0].id)} + ':meta');q.onsuccess=()=>res(q.result);q.onerror=()=>rej(q.error)});
    })()`);
    if (metaObj?.schemaVersion !== 3) fail(`meta.schemaVersion=${metaObj?.schemaVersion}`);
    const up = state.records.find((r) => r.key.endsWith(`:slot:${metaObj.activeSlot}`));
    if (!up?.plainB64) fail('活动槽解不开');
    const db3 = new SQL.Database(Buffer.from(up.plainB64, 'base64'));
    const uv = Number(rowsOf(db3, 'PRAGMA user_version')[0].user_version);
    db3.close();
    if (uv !== 3) fail(`PRAGMA user_version=${uv}`);
    return `slot=${metaObj.activeSlot} · user_version=3 · meta v3`;
  });

  await check('5. 数据零丢失：4 笔流水、金额、external_ref、新列与新 CHECK 全对', async () => {
    const metaObj = await A.evalx(`(async()=>{
      const db=await new Promise((res,rej)=>{const q=indexedDB.open('bookslite',1);q.onsuccess=()=>res(q.result);q.onerror=()=>rej(q.error)});
      return await new Promise((res,rej)=>{const q=db.transaction('kv','readonly').objectStore('kv').get(${JSON.stringify(state.vaults[0].id)} + ':meta');q.onsuccess=()=>res(q.result);q.onerror=()=>rej(q.error)});
    })()`);
    const up = state.records.find((r) => r.key.endsWith(`:slot:${metaObj.activeSlot}`));
    const db3 = new SQL.Database(Buffer.from(up.plainB64, 'base64'));
    const n = Number(rowsOf(db3, 'SELECT COUNT(*) AS n FROM txn')[0].n);
    if (n !== 4) fail(`流水行数 ${n}，期望 4`);
    const ext1 = rowsOf(db3, "SELECT external_ref FROM txn WHERE id='mv_t1'")[0]?.external_ref;
    const ext4 = rowsOf(db3, "SELECT external_ref FROM txn WHERE id='mv_t4'")[0]?.external_ref;
    if (ext1 !== 'EXT-001' || ext4 !== 'EXT-004') fail(`external_ref 丢失：${ext1} / ${ext4}`);
    const amount = Number(rowsOf(db3, "SELECT SUM(amount_cents) AS s FROM txn WHERE type='EXPENSE'")[0].s);
    if (amount !== 16050) fail(`支出合计 ${amount}，期望 16050`);
    const cols = rowsOf(db3, 'PRAGMA table_info(txn)').map((r) => r.name);
    if (!cols.includes('refund_of_txn_id')) fail('缺少 refund_of_txn_id 列');
    const ddl = rowsOf(db3, "SELECT sql FROM sqlite_master WHERE name='txn'")[0].sql;
    if (!ddl.includes("'REFUND'")) fail('type CHECK 没有 REFUND');
    const idx = rowsOf(db3, "SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='txn'").map((r) => r.name);
    for (const name of ['idx_txn_date', 'idx_txn_from', 'idx_txn_to', 'idx_txn_category', 'idx_txn_month_cat', 'idx_txn_refund_of', 'uq_txn_import_hash']) {
      if (!idx.includes(name)) fail(`重建后缺索引 ${name}`);
    }
    let rejected = false;
    try {
      db3.run(`INSERT INTO txn(id,type,amount_cents,from_account_id,occurred_at_utc,txn_date,created_at_utc,updated_at_utc)
               VALUES('bad','REFUND',100,'mv_cash','2026-11-15T04:00:00.000Z','2026-11-15','x','x')`);
    } catch { rejected = true; }
    db3.close();
    if (!rejected) fail('升级后的库没有拒绝非法 REFUND');
    return `4 行 / 支出 16050 分 / EXT-001,EXT-004 / 7 个索引 / REFUND CHECK 生效`;
  });

  await check('6. 首页金额与迁移前一致（¥8,000.00 / ¥160.50）', async () => {
    await goHash('#/dashboard');
    const v = await js("[...document.querySelectorAll('.cards .card .value')].map(e=>e.textContent.trim())");
    if (v[0] !== '¥8,000.00') fail(`收入 ${v[0]}`);
    if (v[1] !== '¥160.50') fail(`支出 ${v[1]}`);
    await shot('migration-v3-dashboard.png');
    return v.join(' | ');
  });

  await check('7. v3 新能力可用：通过 UI 记一笔 REFUND', async () => {
    await js("document.getElementById('addBtn').click()");
    await sleep(350);
    await js("document.querySelector('#modalRoot [data-type=REFUND]').click()");
    await sleep(350);
    await js("(()=>{const a=document.getElementById('mAmount');a.value='15.00';a.dispatchEvent(new Event('input'));})()");
    await js("document.getElementById('mSave').click()");
    await sleep(1100);
    await goHash('#/cash');
    const rows = await js("[...document.querySelectorAll('#txnList .txn')].map(e=>e.innerText.replace(/\\n/g,' '))");
    const refund = rows.find((r) => r.includes('↩'));
    if (!refund) fail(`账单列表没有退款行：${JSON.stringify(rows)}`);
    if (!refund.includes('15.00')) fail(`退款金额不对：${refund}`);
    await shot('migration-v3-refund.png');
    return refund.slice(0, 90);
  });

  await check('8. 再刷新（重新解锁）：仍是 v3、退款行还在、不重复迁移', async () => {
    await A.goto(URL_);
    await unlockThroughUi(A);
    const err = await js('String(window.__appError||"")');
    if (err) fail(`刷新后 __appError=${err}`);
    await goHash('#/data');
    if (!(await viewText()).includes('schema v3')) fail('刷新后不是 v3');
    const after = await readVaultState(A);
    const metaObj = await A.evalx(`(async()=>{
      const db=await new Promise((res,rej)=>{const q=indexedDB.open('bookslite',1);q.onsuccess=()=>res(q.result);q.onerror=()=>rej(q.error)});
      return await new Promise((res,rej)=>{const q=db.transaction('kv','readonly').objectStore('kv').get(${JSON.stringify(after.vaults[0].id)} + ':meta');q.onsuccess=()=>res(q.result);q.onerror=()=>rej(q.error)});
    })()`);
    const up = after.records.find((r) => r.key.endsWith(`:slot:${metaObj.activeSlot}`));
    const db3 = new SQL.Database(Buffer.from(up.plainB64, 'base64'));
    const uv = Number(rowsOf(db3, 'PRAGMA user_version')[0].user_version);
    const n = Number(rowsOf(db3, 'SELECT COUNT(*) AS n FROM txn')[0].n);
    const refunds = Number(rowsOf(db3, "SELECT COUNT(*) AS n FROM txn WHERE type='REFUND'")[0].n);
    db3.close();
    if (uv !== 3) fail(`刷新后 user_version=${uv}`);
    if (n !== 5 || refunds !== 1) fail(`行数=${n} 退款=${refunds}，期望 5 / 1`);
    if (!after.records.some((r) => r.key.includes('safety:pre-migrate-v2'))) fail('安全快照被清掉了');
    return `user_version=3 · 5 行（含 1 笔 REFUND）· 安全快照仍在`;
  });

  await check('9. 全程无 JS 异常', async () => {
    if (A.errors.length) fail(A.errors.slice(0, 3).join(' ;; '));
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
  mkdirSync(resolve('reports'), { recursive: true });
  writeFileSync(REPORT, JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ ok: report.ok, summary: report.summary, failed: report.steps.filter((s) => !s.ok) }, null, 2));
  process.exit(report.ok ? 0 : 1);
}
