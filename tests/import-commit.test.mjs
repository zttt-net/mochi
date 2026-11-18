// 导入写路径的单元测试：用真实 SQLite（sql.js，与运行时同一个引擎）执行 commit/undo 计划。
// 这里不打 mock —— CHECK 约束、部分唯一索引、软删除语义都会被真正触发，
// 正是 BUG-1（事务已 COMMIT 却抛 ReferenceError）逃过旧单测的那一层的补位。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { SCHEMA_SQL } from '../src/db/schema-sql.mjs';
import {
  makeBatchNo, selectCommitRows, buildCommitPlan, buildUndoPlan, applyPlan,
} from '../src/db/import-plan.mjs';

const require = createRequire(import.meta.url);
const initSqlJs = require('sql.js');
const SQL = await initSqlJs({ locateFile: (f) => join('node_modules/sql.js/dist', f) });

const NOW = '2026-11-14T12:00:00.000Z';
const ACC = 'acc-1';

function makeDb() {
  const db = new SQL.Database();
  db.exec(SCHEMA_SQL['src/db/schema/v1.sql']);
  db.exec(SCHEMA_SQL['src/db/schema/v2.sql']);
  db.run('PRAGMA user_version=2');
  db.run(
    `INSERT INTO account(id,name,type,currency_code,opening_balance_cents,sort_no,is_active,owner_id,created_at_utc,updated_at_utc)
     VALUES(?,'招商银行','BANK','CNY',0,0,1,'local',?,?)`,
    [ACC, NOW, NOW],
  );
  return db;
}
const rowsOf = (db, sql, params = []) => {
  const st = db.prepare(sql);
  try { st.bind(params); const out = []; while (st.step()) out.push(st.getAsObject()); return out; } finally { st.free(); }
};
const execFor = (db) => ({
  run: (sql, params = []) => db.run(sql, params),
  scalar: (sql, params = []) => Number(rowsOf(db, sql, params)[0]?.n ?? 0),
});
const seqId = () => { let k = 0; return () => `id-${++k}`; };

const okRow = (rowNo, direction, amountCents, fingerprint) => ({
  rowNo, status: 'OK', code: '',
  date: `2026-11-0${rowNo - 1}`, time: '00:00:00', occurredAtUtc: '2026-10-31T16:00:00.000Z',
  direction, amountCents, currency: 'CNY', balanceCents: null,
  desc: `第${rowNo}笔`, fingerprint, warning: '',
});
const mkPreview = (rows) => ({
  profile: 'BANK', encoding: 'utf-8', headerIndex: 1, header: [], columns: {}, mapping: {},
  currency: 'CNY', dayFirst: false, offsetMinutes: 480, filename: 'bank.csv',
  summary: { total: 5, ok: rows.filter((r) => r.status === 'OK').length, dup: 1, skip: 1, invalid: 0, warnings: 0 },
  rows,
});
const threeRows = () => [
  okRow(2, 'IN', 1200000, 'fp-a'),
  okRow(3, 'OUT', 3250, 'fp-b'),
  okRow(4, 'OUT', 100000, 'fp-c'),
  { rowNo: 5, status: 'DUP', code: 'DUPLICATE', date: '2026-11-04', direction: 'OUT', amountCents: 1, fingerprint: 'fp-d' },
  { rowNo: 6, status: 'SKIP', code: 'REFUND_SKIPPED', date: '2026-11-05', direction: 'IN', amountCents: 2 },
];

/* ---------- 纯函数层 ---------- */

test('selectCommitRows 只取「OK 且被勾选」的行', () => {
  const p = mkPreview(threeRows());
  const rows = selectCommitRows(p, [2, 3, 5, 6]); // 5/6 是 DUP/SKIP，必须被剔除
  assert.deepEqual(rows.map((r) => r.rowNo), [2, 3]);
});

test('selectCommitRows 对空预览/空勾选/全非 OK 都抛 IMPORT_NOTHING_SELECTED', () => {
  for (const [pv, nos] of [[null, [1]], [mkPreview(threeRows()), []], [mkPreview(threeRows()), [5, 6]], [undefined, [2]]]) {
    let err = null;
    try { selectCommitRows(pv, nos); } catch (e) { err = e; }
    assert.ok(err, '应当抛错');
    assert.equal(err.code, 'IMPORT_NOTHING_SELECTED');
  }
});

test('makeBatchNo 可注入时钟与随机源，格式稳定', () => {
  const no = makeBatchNo(new Date('2026-11-14T12:34:56.789Z'), () => 0.5);
  assert.match(no, /^IMP-\d{14}-[0-9a-f]{4}$/);
  assert.ok(no.startsWith('IMP-20261114123456'), no);
  // 同一时刻同一随机源 → 同号（构建期不掺隐藏随机）
  assert.equal(no, makeBatchNo(new Date('2026-11-14T12:34:56.789Z'), () => 0.5));
});

test('buildCommitPlan 语句数与 ok 计数正确，且不产生副作用', () => {
  const p = mkPreview(threeRows());
  const rows = selectCommitRows(p, [2, 3, 4]);
  const plan = buildCommitPlan({ preview: p, rows, accountId: ACC, batchNo: 'B1', now: NOW, id: seqId() });
  assert.equal(plan.ok, 3);
  assert.equal(plan.statements.length, 1 + 3 * 2 + 2); // 建批次 + 每行2条 + 回写批次 + 日志
  assert.ok(plan.statements.every((s) => typeof s.sql === 'string'));
});

test('buildCommitPlan 输入不全时抛错（accountId/id/batchNo/now）', () => {
  const p = mkPreview(threeRows());
  const rows = selectCommitRows(p, [2]);
  const base = { preview: p, rows, accountId: ACC, batchNo: 'B1', now: NOW, id: seqId() };
  for (const patch of [{ accountId: '' }, { id: null }, { batchNo: '' }, { now: '' }]) {
    assert.throws(() => buildCommitPlan({ ...base, ...patch }), (e) => e.code === 'IMPORT_PLAN_INPUT' || e.code === 'IMPORT_ACCOUNT_REQUIRED');
  }
});

test('相同输入产出完全相同的计划（确定性，无隐藏随机/时钟）', () => {
  const p = mkPreview(threeRows());
  const rows = selectCommitRows(p, [2, 3]);
  const build = () => JSON.stringify(buildCommitPlan({ preview: p, rows, accountId: ACC, batchNo: 'B1', now: NOW, id: seqId() }).statements);
  assert.equal(build(), build());
});

/* ---------- 真实 SQLite 执行 ---------- */

test('执行提交计划：收支方向、账户归属、批次与日志都对得上', async () => {
  const db = makeDb();
  const p = mkPreview(threeRows());
  const rows = selectCommitRows(p, [2, 3, 4]);
  const plan = buildCommitPlan({ preview: p, rows, accountId: ACC, batchNo: 'B1', now: NOW, id: seqId() });
  await applyPlan(execFor(db), plan);

  const txns = rowsOf(db, 'SELECT * FROM txn ORDER BY txn_date');
  assert.equal(txns.length, 3);
  // 收入：to=账户、from=NULL；支出：from=账户、to=NULL；分类恒为空（不猜分类）
  assert.deepEqual(
    txns.map((t) => [t.type, t.from_account_id, t.to_account_id, t.category_id]),
    [['INCOME', null, ACC, null], ['EXPENSE', ACC, null, null], ['EXPENSE', ACC, null, null]],
  );
  assert.deepEqual(txns.map((t) => Number(t.amount_cents)), [1200000, 3250, 100000]);
  assert.ok(txns.every((t) => t.status === 'CONFIRMED' && t.deleted_at === null && t.owner_id === 'local'));
  assert.ok(txns.every((t) => t.import_batch_id === 'B1' && typeof t.import_hash === 'string'));

  const batch = rowsOf(db, 'SELECT * FROM import_batch')[0];
  assert.equal(batch.status, 'DONE');
  assert.equal(Number(batch.success), 3);
  assert.equal(Number(batch.selected_rows), 3);
  assert.equal(Number(batch.total_rows), 5);
  assert.equal(batch.encoding, 'utf-8');
  assert.equal(batch.file_name, 'statement.csv');

  const irows = rowsOf(db, 'SELECT * FROM import_row ORDER BY row_no');
  assert.equal(irows.length, 3);
  assert.deepEqual(irows.map((r) => r.status), ['OK', 'OK', 'OK']);
  assert.deepEqual(irows.map((r) => r.doc_id), txns.map((t) => t.id));

  const logs = rowsOf(db, "SELECT * FROM import_log WHERE event='IMPORT_COMMIT'");
  assert.equal(logs.length, 1);
  assert.equal(logs[0].masked_detail, 'rows=3 total=5');
  assert.ok(!/\d+\.\d{2}/.test(logs[0].masked_detail), '日志不得含金额明细');
  db.close();
});

test('同一批指纹重复提交被部分唯一索引拦住，且回滚后不留半批数据', async () => {
  const db = makeDb();
  const p = mkPreview(threeRows());
  const rows = selectCommitRows(p, [2, 3, 4]);
  // 注意：id 生成器必须跨两次构建共用，否则第二次会先在 import_batch.id 上撞车，
  // 那样测到的就不是"指纹重复"这条约束了（会假通过）。
  const id = seqId();
  const build = (batchNo) => buildCommitPlan({ preview: p, rows, accountId: ACC, batchNo, now: NOW, id });
  await applyPlan(execFor(db), build('B1'));
  await assert.rejects(() => applyPlan(execFor(db), build('B2')), /UNIQUE constraint failed: txn\.import_hash/i);

  assert.equal(rowsOf(db, 'SELECT id FROM txn').length, 3, '第二次提交必须整体回滚');
  assert.equal(rowsOf(db, 'SELECT id FROM import_batch').length, 1, '失败的批次不应留下记录');
  assert.equal(rowsOf(db, 'SELECT id FROM import_row').length, 3);
  db.close();
});

test('中途有语句失败时整批回滚（用 CHECK 约束制造真实失败）', async () => {
  const db = makeDb();
  const bad = [okRow(2, 'IN', 100, 'fp-x'), okRow(3, 'OUT', 0, 'fp-y')]; // 金额 0 违反 amount_cents > 0
  const p = mkPreview(bad);
  const rows = selectCommitRows(p, [2, 3]);
  const plan = buildCommitPlan({ preview: p, rows, accountId: ACC, batchNo: 'B1', now: NOW, id: seqId() });
  await assert.rejects(() => applyPlan(execFor(db), plan), /constraint|CHECK/i);

  assert.equal(rowsOf(db, 'SELECT id FROM txn').length, 0);
  assert.equal(rowsOf(db, 'SELECT id FROM import_batch').length, 0);
  assert.equal(rowsOf(db, 'SELECT id FROM import_row').length, 0);
  db.close();
});

test('beforeCommit 抛错（模拟 op_log 哈希链失败）也整体回滚', async () => {
  const db = makeDb();
  const p = mkPreview(threeRows());
  const rows = selectCommitRows(p, [2]);
  const plan = buildCommitPlan({ preview: p, rows, accountId: ACC, batchNo: 'B1', now: NOW, id: seqId() });
  await assert.rejects(
    () => applyPlan(execFor(db), plan, { beforeCommit: () => { throw new Error('oplog boom'); } }),
    /oplog boom/,
  );
  assert.equal(rowsOf(db, 'SELECT id FROM txn').length, 0);
  assert.equal(rowsOf(db, 'SELECT id FROM import_batch').length, 0);
  db.close();
});

test('撤销：整批软删除，批次/行/日志全部保留，affected 计数准确', async () => {
  const db = makeDb();
  const p = mkPreview(threeRows());
  const rows = selectCommitRows(p, [2, 3, 4]);
  await applyPlan(execFor(db), buildCommitPlan({ preview: p, rows, accountId: ACC, batchNo: 'B1', now: NOW, id: seqId() }));

  const undo = buildUndoPlan({ batchNo: 'B1', now: '2026-11-15T00:00:00.000Z', id: seqId() });
  const ctx = await applyPlan(execFor(db), undo);
  assert.equal(ctx.affected, 3);

  const txns = rowsOf(db, 'SELECT * FROM txn');
  assert.equal(txns.length, 3, '软删除不物理删行');
  assert.ok(txns.every((t) => t.deleted_at === '2026-11-15T00:00:00.000Z'));
  assert.ok(txns.every((t) => t.status === 'VOID' && t.void_reason === 'UNDO_IMPORT:B1'));

  const batch = rowsOf(db, 'SELECT * FROM import_batch')[0];
  assert.equal(batch.status, 'ROLLED_BACK');
  assert.equal(batch.undone_at_utc, '2026-11-15T00:00:00.000Z');

  assert.deepEqual(rowsOf(db, 'SELECT status FROM import_row').map((r) => r.status), ['UNDONE', 'UNDONE', 'UNDONE']);
  const log = rowsOf(db, "SELECT * FROM import_log WHERE event='IMPORT_UNDO'")[0];
  assert.equal(log.masked_detail, 'rows=3');
  db.close();
});

test('撤销后可重做：同一指纹能再次入库（部分唯一索引带 deleted_at IS NULL）', async () => {
  const db = makeDb();
  const p = mkPreview(threeRows());
  const rows = selectCommitRows(p, [2, 3, 4]);
  const id = seqId(); // 跨三次构建共用，避免 id 撞车掩盖真实约束
  await applyPlan(execFor(db), buildCommitPlan({ preview: p, rows, accountId: ACC, batchNo: 'B1', now: NOW, id }));
  await applyPlan(execFor(db), buildUndoPlan({ batchNo: 'B1', now: NOW, id }));

  await applyPlan(execFor(db), buildCommitPlan({ preview: p, rows, accountId: ACC, batchNo: 'B2', now: NOW, id }));
  assert.equal(rowsOf(db, 'SELECT id FROM txn').length, 6);
  assert.equal(rowsOf(db, 'SELECT id FROM txn WHERE deleted_at IS NULL').length, 3);
  assert.equal(rowsOf(db, 'SELECT id FROM import_batch').length, 2);
  db.close();
});

test('撤销不存在的批次：affected=0，不报错也不改动任何行', async () => {
  const db = makeDb();
  const ctx = await applyPlan(execFor(db), buildUndoPlan({ batchNo: 'NOPE', now: NOW, id: seqId() }));
  assert.equal(ctx.affected, 0);
  assert.equal(rowsOf(db, "SELECT * FROM import_log WHERE event='IMPORT_UNDO'")[0].masked_detail, 'rows=0');
  db.close();
});
