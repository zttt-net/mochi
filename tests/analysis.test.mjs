// 财务分析聚合层的单元测试：真实 SQLite（sql.js，与运行时同一引擎）+ 固定 fixture。
//
// 断言里的数字全部是**手算常量**（推导过程写在 docs/M8-ANALYSIS.md §6），
// 不从被测代码反算 —— 否则口径写错了测试也会跟着一起错。
//
// 覆盖：转账不计收支 / 退款冲减支出 / 软删除不计入 / 归档账户排除但余额计入 /
//       非 CNY 排除并计数 / 收入为 0 时储蓄率与环比 N/A / 单月 / 跨年 / 空区间。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { SCHEMA_SQL } from '../src/db/schema-sql.mjs';
import { applyFixture, FIXTURE_ARCHIVED } from '../tools/gen_analysis_fixture.mjs';
import {
  RANGE_MAX_MONTHS, whereClause, summaryQuery, trendQuery, topCategoriesQuery, leafCategoriesQuery,
  topExpensesQuery, accountsQuery, excludedFxQuery, excludedArchivedQuery,
  computeMetrics, changeRate, formatRate, fillBuckets, previousRange,
  resolveRange, monthOrdinal, shiftYm, monthEnd, monthsSpan,
} from '../src/db/analysis-queries.mjs';

const require = createRequire(import.meta.url);
const initSqlJs = require('sql.js');
const SQL = await initSqlJs({ locateFile: (f) => join('node_modules/sql.js/dist', f) });

function makeDb() {
  const db = new SQL.Database();
  for (const v of ['v1', 'v2', 'v3']) db.exec(SCHEMA_SQL[`src/db/schema/${v}.sql`]);
  db.run('PRAGMA user_version=3');
  applyFixture(db);
  return db;
}
function rowsOf(db, { sql, params }) {
  const st = db.prepare(sql);
  try {
    st.bind(params ?? []);
    const out = [];
    while (st.step()) out.push(st.getAsObject());
    return out;
  } finally { st.free(); }
}

const DB = makeDb();
const NOV = { from: '2026-11-01', to: '2026-11-30', excludeAccounts: FIXTURE_ARCHIVED };
const OCT = { from: '2026-10-01', to: '2026-10-31', excludeAccounts: FIXTURE_ARCHIVED };

const summaryOf = (opts) => {
  const r = rowsOf(DB, summaryQuery(opts))[0];
  return computeMetrics({
    incomeCents: Number(r.income_cents),
    expenseCents: Number(r.expense_cents),
    refundCents: Number(r.refund_cents),
  });
};

/* ---------------- S1 概览：与手算常量逐项对齐 ---------------- */

test('本月概览：收入 800000 / 毛支出 359250 / 退款 1500 / 净支出 357750', () => {
  const m = summaryOf(NOV);
  assert.equal(m.incomeCents, 800000);      // #6
  assert.equal(m.expenseCents, 359250);     // 350000+3250+4500+600+900
  assert.equal(m.refundCents, 1500);        // #7
  assert.equal(m.netExpenseCents, 357750);  // 359250 − 1500
  assert.equal(m.netSavingCents, 442250);   // 800000 − 357750
  assert.equal(m.savingRate, 442250 / 800000);
  assert.equal(formatRate(m.savingRate), '55.3%');
});

test('上月概览：收入 800000 / 毛支出 362000 / 无退款 / 净储蓄 438000', () => {
  const m = summaryOf(OCT);
  assert.equal(m.incomeCents, 800000);
  assert.equal(m.expenseCents, 362000);     // 350000 + 12000
  assert.equal(m.refundCents, 0);
  assert.equal(m.netSavingCents, 438000);
  assert.equal(formatRate(m.savingRate), '54.8%');
});

/* ---------------- 口径：转账 / 软删除 / 归档 / 非 CNY ---------------- */

test('转账不计入收支：本月有 50000 取现，收入与支出都不含它', () => {
  const m = summaryOf(NOV);
  assert.equal(m.incomeCents, 800000, '转账 50000 不得进收入');
  assert.equal(m.expenseCents, 359250, '转账 50000 不得进支出');
  // 只含转账的区间必须全 0
  const onlyTransfer = summaryOf({ from: '2026-11-13', to: '2026-11-13', excludeAccounts: FIXTURE_ARCHIVED });
  assert.deepEqual(
    [onlyTransfer.incomeCents, onlyTransfer.expenseCents, onlyTransfer.refundCents],
    [0, 0, 0],
  );
});

test('软删除不计入：本月那笔 9999 已软删除，不在毛支出里', () => {
  const m = summaryOf(NOV);
  assert.equal(m.expenseCents, 359250);
  // 若把软删除算进来会是 369249
  assert.notEqual(m.expenseCents, 369249);
});

test('归档账户：流水分析排除（那笔 7777 不计），但笔数单独可查', () => {
  const m = summaryOf(NOV);
  assert.equal(m.expenseCents, 359250, 'a_old 的 7777 不应计入');
  const n = Number(rowsOf(DB, excludedArchivedQuery(NOV))[0].n);
  assert.equal(n, 1);
});

test('非 CNY 排除：那笔 USD 100 不计入，且被单独计数为 1 笔', () => {
  const m = summaryOf(NOV);
  assert.equal(m.incomeCents, 800000, 'USD 100 不应计入收入');
  const n = Number(rowsOf(DB, excludedFxQuery(NOV))[0].n);
  assert.equal(n, 1);
});

/* ---------------- S2 趋势 ---------------- */

test('趋势按月分桶：9/10/11 三个月，空桶由 fillBuckets 补零', () => {
  const opts = { from: '2026-09-01', to: '2026-11-30', excludeAccounts: FIXTURE_ARCHIVED, bucket: 'month' };
  const raw = rowsOf(DB, trendQuery(opts));
  assert.deepEqual(raw.map((r) => r.bucket), ['2026-09', '2026-10', '2026-11']);
  assert.deepEqual(raw.map((r) => Number(r.expense_cents)), [350000, 362000, 359250]);
  assert.deepEqual(raw.map((r) => Number(r.income_cents)), [780000, 800000, 800000]);

  const filled = fillBuckets(raw.map((r) => ({ ...r, income_cents: Number(r.income_cents) })), {
    from: '2026-08-01', to: '2026-11-30', bucket: 'month',
  });
  assert.equal(filled.length, 4);
  assert.equal(filled[0].bucket, '2026-08');
  assert.equal(filled[0].income_cents, 0, '没有数据的月份补 0，不是缺桶');
});

test('趋势按天分桶：本月 1 号到 30 号连续 30 个桶', () => {
  const raw = rowsOf(DB, trendQuery({ ...NOV, bucket: 'day' }));
  const filled = fillBuckets(raw, { from: '2026-11-01', to: '2026-11-30', bucket: 'day' });
  assert.equal(filled.length, 30);
  assert.equal(filled[0].bucket, '2026-11-01');
  assert.equal(filled[29].bucket, '2026-11-30');
  // 11-02 有房租 350000
  assert.equal(filled[1].expense_cents, 350000);
  // 11-01 没数据
  assert.equal(filled[0].expense_cents, 0);
});

/* ---------------- S3 分类占比 ---------------- */

test('一级分类净支出：房租 350000 / 餐饮 6250 / 交通 1500，合计等于净支出', () => {
  const raw = rowsOf(DB, topCategoriesQuery(NOV));
  const map = Object.fromEntries(raw.map((r) => [r.top_id, Number(r.net_cents)]));
  assert.deepEqual(map, { c_home: 350000, c_food: 6250, c_traffic: 1500 });
  const sum = raw.reduce((a, r) => a + Number(r.net_cents), 0);
  assert.equal(sum, 357750, '各分类净额之和必须等于净支出（否则占比之和不等于 100%）');
  // 餐饮 = 3250 + 4500 − 退款 1500
  assert.equal(map.c_food, 3250 + 4500 - 1500);
  // 返回行数 ≤ 分类数，说明没有把流水拉出来
  assert.ok(raw.length <= 6, `返回 ${raw.length} 行，疑似拉出了流水`);
});

test('二级分类：退款冲减落在它自己的二级分类上（外卖 6250），父级不带退款', () => {
  const raw = rowsOf(DB, leafCategoriesQuery(NOV));
  const map = Object.fromEntries(raw.map((r) => [r.leaf_id, Number(r.net_cents)]));
  assert.deepEqual(map, {
    c_home: 350000, c_food_take: 6250, c_traffic: 900, c_traffic_metro: 600,
  });
  const sum = raw.reduce((a, r) => a + Number(r.net_cents), 0);
  assert.equal(sum, 357750);
  assert.ok(raw.length <= 6);
});

test('Top5：净额 > 0 的一级分类只有 3 个，按降序', () => {
  const raw = rowsOf(DB, topExpensesQuery(NOV));
  assert.deepEqual(raw.map((r) => r.top_id), ['c_home', 'c_food', 'c_traffic']);
  assert.deepEqual(raw.map((r) => Number(r.net_cents)), [350000, 6250, 1500]);
});

/* ---------------- S4 账户余额 ---------------- */

test('账户余额：全期累计，含归档账户；本期变动只算区间', () => {
  const raw = rowsOf(DB, accountsQuery({ from: '2026-11-01', to: '2026-11-30' }));
  const by = Object.fromEntries(raw.map((r) => [r.id, r]));

  assert.equal(Number(by.a_cash.balance_cents), 99100);      // 20000 −900 +50000 +30000
  assert.equal(Number(by.a_bank.balance_cents), 1750000);    // 500000 +2380000 −1050000 −80000
  assert.equal(Number(by.a_alipay.balance_cents), 31150);    // 50000 −3250 −4500 −600 +1500 −12000
  assert.equal(Number(by.a_old.balance_cents), 92223);       // 归档账户也要出现

  assert.equal(Number(by.a_cash.period_delta_cents), 49100);   // −900 +50000
  assert.equal(Number(by.a_bank.period_delta_cents), 400000);  // +800000 −350000 −50000
  assert.equal(Number(by.a_alipay.period_delta_cents), -6850); // −3250 −4500 −600 +1500
  assert.equal(Number(by.a_old.period_delta_cents), -7777);

  // 关键回归：余额是「全期」累计，不能被区间过滤偷换成区间净流量
  assert.notEqual(Number(by.a_bank.balance_cents), Number(by.a_bank.period_delta_cents));
  assert.equal(raw.length, 4, '账户数 4，说明没有按流水行放大');
});

test('账户余额：空区间时余额不变、本期变动为 0', () => {
  const raw = rowsOf(DB, accountsQuery({ from: '2025-01-01', to: '2025-01-31' }));
  const by = Object.fromEntries(raw.map((r) => [r.id, r]));
  assert.equal(Number(by.a_bank.balance_cents), 1750000);
  assert.equal(Number(by.a_bank.period_delta_cents), 0);
});

/* ---------------- 环比 ---------------- */

test('环比：收入 0.0% / 净支出 −1.2% / 净储蓄 +1.0%，分母取绝对值', () => {
  const cur = summaryOf(NOV);
  const prev = summaryOf(OCT);
  assert.equal(formatRate(changeRate(cur.incomeCents, prev.incomeCents)), '0.0%');
  assert.equal(formatRate(changeRate(cur.netExpenseCents, prev.netExpenseCents)), '-1.2%');
  assert.equal(formatRate(changeRate(cur.netSavingCents, prev.netSavingCents)), '1.0%');
  // 上期为 0 → N/A
  assert.equal(changeRate(1000, 0), null);
  assert.equal(formatRate(null), 'N/A');
  // 上期为负 → 分母取绝对值，符号不翻转
  assert.equal(changeRate(-50, -100), 0.5);
  assert.equal(changeRate(-150, -100), -0.5);
});

/* ---------------- 边界：收入为 0 / 净支出为负 / 空区间 / 单月 ---------------- */

test('收入为 0：储蓄率是 N/A（null），不是 0% 也不抛错', () => {
  const m = computeMetrics({ incomeCents: 0, expenseCents: 12345, refundCents: 0 });
  assert.equal(m.savingRate, null);
  assert.equal(formatRate(m.savingRate), 'N/A');
  assert.equal(m.netSavingCents, -12345);
});

test('退款超过支出：净支出为负，储蓄率照常可算', () => {
  const m = computeMetrics({ incomeCents: 1000, expenseCents: 500, refundCents: 2000 });
  assert.equal(m.netExpenseCents, -1500);
  assert.equal(m.netSavingCents, 2500);
  assert.equal(m.savingRate, 2.5);
});

test('空区间：三个数全 0，储蓄率 N/A，分类与 Top5 均为空数组', () => {
  const empty = { from: '2025-01-01', to: '2025-01-31', excludeAccounts: FIXTURE_ARCHIVED };
  const m = summaryOf(empty);
  assert.deepEqual([m.incomeCents, m.expenseCents, m.refundCents], [0, 0, 0]);
  assert.equal(m.savingRate, null);
  assert.deepEqual(rowsOf(DB, topCategoriesQuery(empty)), []);
  assert.deepEqual(rowsOf(DB, topExpensesQuery(empty)), []);
});

test('单月数据：环比必然 N/A（上期为 0）', () => {
  const cur = summaryOf(NOV);
  const prevEmpty = summaryOf({ from: '2026-08-01', to: '2026-08-31', excludeAccounts: FIXTURE_ARCHIVED });
  assert.equal(changeRate(cur.netExpenseCents, prevEmpty.netExpenseCents), null);
});

test('账户筛选：只算该账户，收入侧与支出侧都要命中', () => {
  const m = summaryOf({ ...NOV, accountId: 'a_alipay' });
  assert.equal(m.expenseCents, 8350);   // 3250 + 4500 + 600
  assert.equal(m.refundCents, 1500);
  assert.equal(m.incomeCents, 0);       // #11 是 USD，被 F3 排除
  assert.equal(m.netExpenseCents, 6850);
});

/* ---------------- 区间解析（含跨年） ---------------- */

test('跨年：shiftYm / monthOrdinal / monthEnd 在 12 月与次年 1 月之间正确', () => {
  assert.equal(shiftYm('2026-01', -1), '2025-12');
  assert.equal(shiftYm('2026-12', 1), '2027-01');
  assert.equal(monthOrdinal('2027-01') - monthOrdinal('2026-12'), 1);
  assert.equal(monthEnd('2026-02'), '2026-02-28');
  assert.equal(monthEnd('2026-12'), '2026-12-31');
  assert.equal(monthsSpan('2026-12-15', '2027-01-10'), 2);
});

test('resolveRange：本月/上月/近6月/近12月/今年 的上下界', () => {
  const today = '2026-11-14';
  // 本月取整月：环比要和「上月整月」可比，半个月比整月会算出 −50% 的假信号
  assert.deepEqual(resolveRange({ kind: 'month', today }), {
    kind: 'month', from: '2026-11-01', to: '2026-11-30', bucket: 'day', narrowed: false,
  });
  assert.deepEqual(resolveRange({ kind: 'lastMonth', today }), {
    kind: 'lastMonth', from: '2026-10-01', to: '2026-10-31', bucket: 'day', narrowed: false,
  });
  assert.equal(resolveRange({ kind: 'm6', today }).from, '2026-06-01');
  assert.equal(resolveRange({ kind: 'm12', today }).from, '2025-12-01');
  assert.deepEqual(resolveRange({ kind: 'year', today }), {
    kind: 'year', from: '2026-01-01', to: '2026-11-14', bucket: 'month', narrowed: false,
  });
});

test('previousRange：整月对齐的区间取上一个整月，其余向前平移同样月数', () => {
  const nov = resolveRange({ kind: 'month', today: '2026-11-14' });
  assert.deepEqual(previousRange(nov), { from: '2026-10-01', to: '2026-10-31' });
  const oct = resolveRange({ kind: 'lastMonth', today: '2026-11-14' });
  assert.deepEqual(previousRange(oct), { from: '2026-09-01', to: '2026-09-30' });
  // 今年（1/1 ~ 今天）→ 前 11 个月，上界保留同一个日号
  assert.deepEqual(previousRange({ from: '2026-01-01', to: '2026-11-14' }), { from: '2025-02-01', to: '2025-12-14' });
  // 近 6 个月 → 再往前 6 个月
  assert.deepEqual(previousRange({ from: '2026-06-01', to: '2026-11-14' }), { from: '2025-12-01', to: '2026-05-14' });
});

test('resolveRange：跨年时的「上月」= 上一年 12 月整月', () => {
  const r = resolveRange({ kind: 'lastMonth', today: '2027-01-05' });
  assert.equal(r.from, '2026-12-01');
  assert.equal(r.to, '2026-12-31');
});

test('resolveRange：自定义超 24 个月自动收窄，并回报 narrowed', () => {
  const r = resolveRange({ kind: 'custom', today: '2026-11-14', from: '2018-01-01', to: '2026-11-30' });
  assert.equal(r.narrowed, true);
  assert.equal(r.from, '2024-12-01');
  assert.equal(r.to, '2026-11-30');
  assert.equal(monthsSpan(r.from, r.to), RANGE_MAX_MONTHS);
  assert.equal(r.bucket, 'month');
});

test('resolveRange：同月自定义按天分桶，跨月按月分桶', () => {
  assert.equal(resolveRange({ kind: 'custom', today: '2026-11-14', from: '2026-03-05', to: '2026-03-20' }).bucket, 'day');
  assert.equal(resolveRange({ kind: 'custom', today: '2026-11-14', from: '2026-03-05', to: '2026-04-20' }).bucket, 'month');
  // 起止颠倒时自动交换
  const r = resolveRange({ kind: 'custom', today: '2026-11-14', from: '2026-05-20', to: '2026-05-01' });
  assert.deepEqual([r.from, r.to], ['2026-05-01', '2026-05-20']);
});

/* ---------------- 结构约束：不许把流水拉进内存 ---------------- */

test('所有查询都是聚合：没有 SELECT *，也没有把 txn 全表取出', () => {
  const qs = [
    summaryQuery(NOV), trendQuery(NOV), topCategoriesQuery(NOV), leafCategoriesQuery(NOV),
    topExpensesQuery(NOV), accountsQuery(NOV), excludedFxQuery(NOV), excludedArchivedQuery(NOV),
  ];
  for (const q of qs) {
    assert.ok(!/SELECT\s+\*/i.test(q.sql), `出现 SELECT *：${q.sql.slice(0, 60)}`);
    assert.ok(/GROUP BY|COUNT\(|SUM\(/i.test(q.sql), `缺少聚合子句：${q.sql.slice(0, 60)}`);
  }
});

test('公共过滤：F1 软删除 / F2 CONFIRMED / F3 仅 CNY 都写进了 WHERE', () => {
  const w = whereClause({ from: '2026-11-01', to: '2026-11-30' });
  assert.match(w.sql, /t\.deleted_at IS NULL/);
  assert.match(w.sql, /t\.status = 'CONFIRMED'/);
  assert.match(w.sql, /t\.currency_code = 'CNY'/);
  assert.deepEqual(w.params, ['2026-11-01', '2026-11-30']);
  // 余额查询要关掉日期过滤，否则余额会退化成区间净流量
  const noDate = whereClause({}, { withDate: false });
  assert.ok(!/txn_date/.test(noDate.sql));
  assert.deepEqual(noDate.params, []);
});

test('归档账户排除：两侧都要排除，且 NULL 侧不被 NOT IN 误杀', () => {
  const w = whereClause({ from: '2026-11-01', to: '2026-11-30', excludeAccounts: ['a_old'] });
  assert.match(w.sql, /t\.from_account_id IS NULL OR t\.from_account_id NOT IN \(\?\)/);
  assert.match(w.sql, /t\.to_account_id IS NULL OR t\.to_account_id NOT IN \(\?\)/);
  assert.deepEqual(w.params, ['2026-11-01', '2026-11-30', 'a_old', 'a_old']);
});
