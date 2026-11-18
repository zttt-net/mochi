// 财务分析页的**固定** fixture（3 个月 / 4 账户 / 6 分类 / 17 笔流水）。
//
// 用途：单测、bench、E2E 共用同一份数据，期望值在 tests/analysis.test.mjs 里
// 手写成常量（不从被测代码反算，否则测试会跟着 bug 一起错）。
//
// 覆盖到的边界（缺一不可）：
//   * 转账 2 笔（#8 本月、#17 上月）—— 不计入收支
//   * 退款 1 笔（#7）—— 冲减支出，且关联了原支出 #2
//   * 软删除 1 笔（#9）—— 不计入任何指标
//   * 归档账户 1 个（a_old）+ 1 笔流水（#10）—— 流水分析排除，余额卡片仍计入
//   * 非 CNY 1 笔（#11 USD）—— 排除并提示笔数
//   * 二级分类（c_food_take / c_traffic_metro）—— 供一级汇总与下钻
//   * 三个月（2026-09/10/11）—— 供趋势与环比
//
// 只导出数据与「写库」函数，不含任何断言；确定性由固定 id/日期保证。

const UTC = (dateKey) => `${dateKey}T04:00:00.000Z`; // 上海正午 = 04:00Z

export const FIXTURE_ACCOUNTS = [
  { id: 'a_cash', name: '现金', type: 'CASH', opening: 20000, active: 1, sort: 0 },
  { id: 'a_bank', name: '招行储蓄卡', type: 'BANK', opening: 500000, active: 1, sort: 1 },
  { id: 'a_alipay', name: '支付宝', type: 'PLATFORM', opening: 50000, active: 1, sort: 2 },
  // 归档账户：流水分析排除，账户余额卡片始终包含（Q3）
  { id: 'a_old', name: '旧工资卡', type: 'BANK', opening: 100000, active: 0, sort: 3 },
];

export const FIXTURE_CATEGORIES = [
  { id: 'c_food', name: '餐饮', parent: null, direction: 'OUT' },
  { id: 'c_food_take', name: '外卖', parent: 'c_food', direction: 'OUT' },
  { id: 'c_traffic', name: '交通', parent: null, direction: 'OUT' },
  { id: 'c_traffic_metro', name: '地铁', parent: 'c_traffic', direction: 'OUT' },
  { id: 'c_home', name: '房租', parent: null, direction: 'OUT' },
  { id: 'c_salary', name: '工资', parent: null, direction: 'IN' },
];

/** 归档账户 id 列表（分析页默认排除） */
export const FIXTURE_ARCHIVED = FIXTURE_ACCOUNTS.filter((a) => a.active === 0).map((a) => a.id);

/**
 * 17 笔流水。
 * type: INCOME | EXPENSE | TRANSFER | REFUND
 * 退款方向由 to 表达（钱回到账户），金额恒正。
 */
export const FIXTURE_TXNS = [
  { id: 't1', date: '2026-11-02', type: 'EXPENSE', amount: 350000, from: 'a_bank', to: null, cat: 'c_home', note: '房租' },
  { id: 't2', date: '2026-11-03', type: 'EXPENSE', amount: 3250, from: 'a_alipay', to: null, cat: 'c_food_take', note: '午饭' },
  { id: 't3', date: '2026-11-04', type: 'EXPENSE', amount: 4500, from: 'a_alipay', to: null, cat: 'c_food_take', note: '晚饭' },
  { id: 't4', date: '2026-11-05', type: 'EXPENSE', amount: 600, from: 'a_alipay', to: null, cat: 'c_traffic_metro', note: '地铁' },
  { id: 't5', date: '2026-11-06', type: 'EXPENSE', amount: 900, from: 'a_cash', to: null, cat: 'c_traffic', note: '打车' },
  { id: 't6', date: '2026-11-10', type: 'INCOME', amount: 800000, from: null, to: 'a_bank', cat: 'c_salary', note: '月薪' },
  { id: 't7', date: '2026-11-12', type: 'REFUND', amount: 1500, from: null, to: 'a_alipay', cat: 'c_food_take', note: '外卖退款', refundOf: 't2' },
  { id: 't8', date: '2026-11-13', type: 'TRANSFER', amount: 50000, from: 'a_bank', to: 'a_cash', cat: null, note: '取现' },
  { id: 't9', date: '2026-11-07', type: 'EXPENSE', amount: 9999, from: 'a_cash', to: null, cat: 'c_food', note: '已删除', deleted: true },
  { id: 't10', date: '2026-11-08', type: 'EXPENSE', amount: 7777, from: 'a_old', to: null, cat: 'c_food', note: '归档账户支出' },
  { id: 't11', date: '2026-11-09', type: 'INCOME', amount: 100, from: null, to: 'a_alipay', cat: null, note: '美元收入', currency: 'USD' },
  { id: 't12', date: '2026-10-02', type: 'EXPENSE', amount: 350000, from: 'a_bank', to: null, cat: 'c_home', note: '房租' },
  { id: 't13', date: '2026-10-10', type: 'INCOME', amount: 800000, from: null, to: 'a_bank', cat: 'c_salary', note: '月薪' },
  { id: 't14', date: '2026-10-15', type: 'EXPENSE', amount: 12000, from: 'a_alipay', to: null, cat: 'c_food', note: '吃饭' },
  { id: 't15', date: '2026-09-02', type: 'EXPENSE', amount: 350000, from: 'a_bank', to: null, cat: 'c_home', note: '房租' },
  { id: 't16', date: '2026-09-10', type: 'INCOME', amount: 780000, from: null, to: 'a_bank', cat: 'c_salary', note: '月薪' },
  { id: 't17', date: '2026-09-20', type: 'TRANSFER', amount: 30000, from: 'a_bank', to: 'a_cash', cat: null, note: '取现' },
];

export const FIXTURE_NOW = '2026-11-14T12:00:00.000Z';

/**
 * 把 fixture 写入一个已建好 schema 的库（sql.js 的 Database 实例）。
 * 只做 INSERT，不做 schema 变更 —— 调用方负责先执行 v1/v2/v3。
 */
export function applyFixture(db, { now = FIXTURE_NOW } = {}) {
  for (const a of FIXTURE_ACCOUNTS) {
    db.run(
      `INSERT INTO account(id,name,type,currency_code,opening_balance_cents,sort_no,is_active,owner_id,created_at_utc,updated_at_utc)
       VALUES(?,?,?,'CNY',?,?,?,'local',?,?)`,
      [a.id, a.name, a.type, a.opening, a.sort, a.active, now, now],
    );
  }
  for (const c of FIXTURE_CATEGORIES) {
    db.run(
      `INSERT INTO category(id,name,parent_id,direction,sort_no,is_active,owner_id,created_at_utc,updated_at_utc)
       VALUES(?,?,?,?,0,1,'local',?,?)`,
      [c.id, c.name, c.parent, c.direction, now, now],
    );
  }
  for (const t of FIXTURE_TXNS) {
    db.run(
      `INSERT INTO txn(id,type,amount_cents,from_account_id,to_account_id,category_id,refund_of_txn_id,
                       occurred_at_utc,txn_date,tz_id,tz_offset_minutes,note,payee,currency_code,status,owner_id,
                       created_at_utc,updated_at_utc,deleted_at)
       VALUES(?,?,?,?,?,?,?,?,?,'Asia/Shanghai',480,?,'',?,'CONFIRMED','local',?,?,?)`,
      [
        t.id, t.type, t.amount, t.from, t.to, t.cat, t.refundOf || null,
        UTC(t.date), t.date, t.note || '', t.currency || 'CNY',
        now, now, t.deleted ? now : null,
      ],
    );
  }
  return { accounts: FIXTURE_ACCOUNTS.length, categories: FIXTURE_CATEGORIES.length, txns: FIXTURE_TXNS.length };
}
