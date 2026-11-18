// 默认账户/分类的播种行为。
//
// 重点不是「插进去了几条」，而是三条边界：
//   1. 空库首启 → 一次播种到位；
//   2. 重复调用 → 一条都不重复插；
//   3. 已有数据的库 → 一条都不插，只留标记（用户数据绝不被污染）。
// 另外钉住「用户把默认项全删光后不会复活」——这正是「不造成干扰」的最后一公里。

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import {
  DEFAULT_ACCOUNTS, DEFAULT_CATEGORIES, DEFAULTS_META_KEY, DEFAULTS_VERSION,
  defaultData, seedDefaults,
} from '../src/db/defaults.mjs';

const require = createRequire(import.meta.url);
const initSqlJs = require('sql.js');
const ROOT = path.resolve('.');
const read = (p) => readFileSync(path.join(ROOT, p), 'utf8');

let SQL = null;

/** 建一个和线上一致的库：依次跑 v1 → v2 → v3 */
async function freshDb() {
  if (!SQL) SQL = await initSqlJs({ locateFile: (f) => path.join(ROOT, 'node_modules/sql.js/dist', f) });
  const db = new SQL.Database();
  db.exec(read('src/db/schema/v1.sql'));
  db.exec(read('src/db/schema/v2.sql'));
  db.exec(read('src/db/schema/v3.sql'));
  return db;
}

const rows = (db, sql, params) => {
  const st = db.prepare(sql);
  try { st.bind(params ?? []); const out = []; while (st.step()) out.push(st.getAsObject()); return out; } finally { st.free(); }
};
const count = (db, table) => rows(db, `SELECT COUNT(*) AS n FROM ${table}`)[0].n;
const meta = (db, key) => rows(db, 'SELECT value FROM app_meta WHERE key=?', [key])[0]?.value ?? null;

test('清单本身自洽：id 唯一、方向/类型合法、二级分类的父级一定是一级', () => {
  const accIds = DEFAULT_ACCOUNTS.map((a) => a.id);
  assert.equal(new Set(accIds).size, accIds.length, '账户 id 重复');
  DEFAULT_ACCOUNTS.forEach((a) => {
    assert.ok(['BANK', 'CASH', 'PLATFORM'].includes(a.type), `账户类型非法: ${a.id}`);
    assert.ok(a.zh && a.en, `账户缺中英文名: ${a.id}`);
  });

  const catIds = DEFAULT_CATEGORIES.map((c) => c.id);
  assert.equal(new Set(catIds).size, catIds.length, '分类 id 重复');
  DEFAULT_CATEGORIES.forEach((c) => {
    assert.ok(['IN', 'OUT', 'BOTH'].includes(c.direction), `方向非法: ${c.id}`);
    assert.ok(c.zh && c.en, `分类缺中英文名: ${c.id}`);
    if (c.parent) {
      assert.ok(catIds.includes(c.parent), `父级不存在: ${c.id} -> ${c.parent}`);
      const p = DEFAULT_CATEGORIES.find((x) => x.id === c.parent);
      assert.equal(p.parent, null, `不允许三级分类: ${c.id} -> ${c.parent} -> ${p.parent}`);
    }
  });

  // 收入分类至少一个，否则新用户记不了工资
  assert.ok(DEFAULT_CATEGORIES.some((c) => c.direction === 'IN'));
  // 支出分类要占多数，且都带二级细分的地方存在
  assert.ok(DEFAULT_CATEGORIES.some((c) => c.direction === 'OUT' && c.parent));
});

test('defaultData：中英两套命名，未知语言回落中文', () => {
  const zh = defaultData('zh');
  const en = defaultData('en');
  const fallback = defaultData('ja');

  assert.equal(zh.accounts.length, DEFAULT_ACCOUNTS.length);
  assert.equal(zh.categories.length, DEFAULT_CATEGORIES.length);
  assert.equal(zh.accounts[0].name, '现金');
  assert.equal(en.accounts[0].name, 'Cash');
  assert.equal(zh.accounts[0].id, en.accounts[0].id, '两套语言必须共用同一批 id');
  assert.deepEqual(fallback, zh, '未知语言应回落中文');

  // 二级分类的中文名在中文包里不带父级前缀（层级由 parent 表达）
  const takeout = zh.categories.find((c) => c.id === 'def_cat_takeout');
  assert.equal(takeout.name, '外卖');
  assert.equal(takeout.parent, 'def_cat_food');
});

test('空库播种：4 个账户 + 14 个分类，期初为 0，写入标记', async () => {
  const db = await freshDb();
  const now = '2026-11-15T08:00:00.000Z';
  const r = seedDefaults(db, { now, lang: 'zh' });

  assert.equal(r.seeded, true);
  assert.equal(r.reason, 'FRESH');
  assert.equal(r.lang, 'zh');
  assert.equal(r.accounts, DEFAULT_ACCOUNTS.length);
  assert.equal(r.categories, DEFAULT_CATEGORIES.length);

  assert.equal(count(db, 'account'), DEFAULT_ACCOUNTS.length);
  assert.equal(count(db, 'category'), DEFAULT_CATEGORIES.length);

  // 期初不虚构金额，全部 0；全部启用；owner 为本地
  const accs = rows(db, 'SELECT * FROM account ORDER BY sort_no');
  assert.ok(accs.every((a) => a.opening_balance_cents === 0));
  assert.ok(accs.every((a) => a.is_active === 1));
  assert.ok(accs.every((a) => a.owner_id === 'local'));
  assert.ok(accs.every((a) => a.created_at_utc === now && a.updated_at_utc === now));

  // sort_no 与清单顺序一致，下拉顺序稳定
  assert.deepEqual(accs.map((a) => a.id), DEFAULT_ACCOUNTS.map((a) => a.id));

  // 标记落盘，且记录了语言
  const mark = JSON.parse(meta(db, DEFAULTS_META_KEY));
  assert.equal(mark.lang, 'zh');
  assert.equal(mark.at, now);
  assert.equal(DEFAULTS_META_KEY, `defaults.${DEFAULTS_VERSION}`);
});

test('英文库播种：写入英文名，结构与中文版完全一致', async () => {
  const db = await freshDb();
  seedDefaults(db, { lang: 'en' });
  const names = rows(db, 'SELECT name FROM account ORDER BY sort_no').map((r) => r.name);
  assert.deepEqual(names, DEFAULT_ACCOUNTS.map((a) => a.en));
  const catNames = rows(db, 'SELECT name FROM category ORDER BY sort_no').map((r) => r.name);
  assert.deepEqual(catNames, DEFAULT_CATEGORIES.map((c) => c.en));
});

test('重复调用幂等：第二次起 ALREADY_MARKED，行数不变', async () => {
  const db = await freshDb();
  seedDefaults(db, { lang: 'zh' });
  const accN = count(db, 'account');
  const catN = count(db, 'category');

  const second = seedDefaults(db, { lang: 'en' }); // 连语言变了都不该再插
  assert.equal(second.seeded, false);
  assert.equal(second.reason, 'ALREADY_MARKED');
  assert.equal(second.accounts, 0);
  assert.equal(second.categories, 0);
  assert.equal(count(db, 'account'), accN);
  assert.equal(count(db, 'category'), catN);

  const third = seedDefaults(db, { lang: 'zh' });
  assert.equal(third.reason, 'ALREADY_MARKED');
  assert.equal(count(db, 'account'), accN);
});

test('已有数据：一条默认项都不插，只留 skipped 标记', async () => {
  const db = await freshDb();
  // 模拟用户已经自己建过账户（哪怕只有一个）
  db.run(`INSERT INTO account(id,name,type,currency_code,opening_balance_cents,created_at_utc,updated_at_utc)
          VALUES('u1','我的钱包','CASH','CNY',0,'2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z')`);

  const r = seedDefaults(db, { lang: 'zh' });
  assert.equal(r.seeded, false);
  assert.equal(r.reason, 'EXISTING_DATA');
  assert.equal(r.accounts, 1, '应如实回报已有账户数');
  assert.equal(r.categories, 0);

  assert.equal(count(db, 'account'), 1, '不得新增任何账户');
  assert.equal(count(db, 'category'), 0, '不得新增任何分类');
  assert.equal(meta(db, DEFAULTS_META_KEY), 'skipped:existing-data');

  // 标记已落盘：再调不会重新判断，也不会补插
  const again = seedDefaults(db, { lang: 'zh' });
  assert.equal(again.reason, 'ALREADY_MARKED');
  assert.equal(count(db, 'account'), 1);
  assert.equal(count(db, 'category'), 0);
});

test('只有分类没有账户的库也算「已有数据」', async () => {
  const db = await freshDb();
  db.run(`INSERT INTO category(id,name,direction,sort_no,created_at_utc,updated_at_utc)
          VALUES('u1','自建分类','OUT',0,'2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z')`);
  const r = seedDefaults(db, { lang: 'zh' });
  assert.equal(r.reason, 'EXISTING_DATA');
  assert.equal(count(db, 'account'), 0);
  assert.equal(count(db, 'category'), 1);
});

test('用户把默认项全删光后不会复活', async () => {
  const db = await freshDb();
  seedDefaults(db, { lang: 'zh' });
  db.run('DELETE FROM account');
  db.run('DELETE FROM category');

  const r = seedDefaults(db, { lang: 'zh' });
  assert.equal(r.seeded, false);
  assert.equal(r.reason, 'ALREADY_MARKED');
  assert.equal(count(db, 'account'), 0);
  assert.equal(count(db, 'category'), 0);
});

test('软删除的默认项也不会触发重复播种', async () => {
  const db = await freshDb();
  seedDefaults(db, { lang: 'zh' });
  db.run(`UPDATE account SET deleted_at='2026-11-16T00:00:00.000Z'`);
  db.run(`UPDATE category SET deleted_at='2026-11-16T00:00:00.000Z'`);

  const r = seedDefaults(db, { lang: 'zh' });
  assert.equal(r.reason, 'ALREADY_MARKED');
  assert.equal(count(db, 'account'), DEFAULT_ACCOUNTS.length, '不应再插一批新的');
});

test('播种结果能通过 schema 的层级与方向约束', async () => {
  const db = await freshDb();
  seedDefaults(db, { lang: 'zh' });

  // 二级分类的 parent_id 必须指向真实存在的一级分类
  const orphans = rows(db, `SELECT c.id FROM category c
    WHERE c.parent_id IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM category p WHERE p.id = c.parent_id)`);
  assert.deepEqual(orphans, []);

  // 不能出现三级
  const deep = rows(db, `SELECT c.id FROM category c
    JOIN category p ON p.id = c.parent_id
    WHERE p.parent_id IS NOT NULL`);
  assert.deepEqual(deep, []);

  // 支出账户/分类里没有负期初、没有非法方向（CHECK 已兜住，这里再验一次）
  const badDir = rows(db, `SELECT id FROM category WHERE direction NOT IN ('IN','OUT','BOTH')`);
  assert.deepEqual(badDir, []);
});
