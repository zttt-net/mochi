import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(import.meta.url);
const initSqlJs = require('sql.js');
const ROOT = path.resolve('.');
const sql = (p) => readFileSync(path.join(ROOT, p), 'utf8');

const v1 = sql('src/db/schema/v1.sql');
const v1down = sql('src/db/schema/v1.down.sql');
const v2 = sql('src/db/schema/v2.sql');
const v2down = sql('src/db/schema/v2.down.sql');

async function freshDb() {
  const SQL = await initSqlJs({ locateFile: (f) => path.join(ROOT, 'node_modules/sql.js/dist', f) });
  const db = new SQL.Database();
  db.exec(v1);
  db.run('PRAGMA user_version=1');
  return { db, SQL };
}
const q = (db, s) => { const r = db.exec(s); return r[0]?.values ?? []; };
const cols = (db, t) => q(db, `PRAGMA table_info(${t})`).map((r) => r[1]);

test('v1 -> v2 -> v1 往返：数据不丢、结构还原', async () => {
  const { db } = await freshDb();
  db.run(`INSERT INTO account(id,name,type,currency_code,opening_balance_cents,created_at_utc,updated_at_utc)
          VALUES('a1','现金','CASH','CNY',0,'2026-11-14T00:00:00.000Z','2026-11-14T00:00:00.000Z')`);
  db.run(`INSERT INTO txn(id,type,amount_cents,from_account_id,occurred_at_utc,txn_date,created_at_utc,updated_at_utc)
          VALUES('t1','EXPENSE',1234,'a1','2026-11-14T00:00:00.000Z','2026-11-14','2026-11-14T00:00:00.000Z','2026-11-14T00:00:00.000Z')`);

  assert.equal(q(db, 'PRAGMA user_version')[0][0], 1);
  assert.ok(!cols(db, 'txn').includes('external_ref'));

  db.exec(v2);
  db.run('PRAGMA user_version=2');
  assert.ok(cols(db, 'txn').includes('external_ref'), 'v2 应新增 external_ref');
  assert.equal(q(db, "SELECT name FROM sqlite_master WHERE type='index' AND name='idx_txn_month_cat'").length, 1);
  assert.equal(q(db, 'SELECT COUNT(*) FROM txn')[0][0], 1);

  db.exec(v2down);
  db.run('PRAGMA user_version=1');
  assert.ok(!cols(db, 'txn').includes('external_ref'), 'down 应移除 external_ref');
  assert.equal(q(db, "SELECT name FROM sqlite_master WHERE type='index' AND name='idx_txn_month_cat'").length, 0);
  assert.equal(q(db, 'SELECT COUNT(*) FROM txn')[0][0], 1, '回滚后数据仍在');
  assert.equal(q(db, 'SELECT amount_cents FROM txn')[0][0], 1234);
});

test('v1 down 后业务表清空', async () => {
  const { db } = await freshDb();
  db.exec(v1down);
  const t = q(db, "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'");
  assert.equal(t.length, 0);
});

test('未迁移的库不能直接写 v2 字段（顺序依赖）', async () => {
  const { db } = await freshDb();
  assert.throws(
    () => db.run("UPDATE txn SET external_ref='x'"),
    /no such column/i,
  );
});
