// 财务分析页的聚合层：**只产出 SQL 与参数**，不碰数据库句柄、不读时钟、不取随机数。
//
// 为什么这样切：这一层要能被 Node 单测直接喂给真实 SQLite（sql.js / sqlite3），
// 否则「转账不计收支」「退款冲减支出」「软删除不计入」这些口径只能靠 E2E 碰运气。
// 口径来源唯一：docs/M8-ANALYSIS.md §1（写死，改动必须先改文档与测试常量）。
//
// 三条硬约束：
//   1. 聚合全部在 SQL 层完成 —— 本文件没有任何 `SELECT *` 拉流水进内存。
//   2. 账户余额是**全期累计**，不能套用区间过滤（这是最容易写错的地方，见 accountsQuery）。
//   3. 相邻月判定用整数序数 y*12+m，禁止字符串减法（12 月 → 次年 1 月会错）。

/** 自定义区间上限（月）。超出则自动收窄，见 resolveRange。 */
export const RANGE_MAX_MONTHS = 24;

/** 预设区间种类 */
export const RANGES = ['month', 'lastMonth', 'm6', 'm12', 'year', 'custom'];

const pad2 = (n) => String(n).padStart(2, '0');

/** 'YYYY-MM-DD' → 'YYYY-MM' */
export const ymOf = (dateKey) => String(dateKey).slice(0, 7);

/** 'YYYY-MM' → 整数序数（跨年可安全相减） */
export function monthOrdinal(ym) {
  const [y, m] = String(ym).split('-').map(Number);
  return y * 12 + (m - 1);
}

/** 整数序数 → 'YYYY-MM' */
export function ordinalToYm(ord) {
  const y = Math.floor(ord / 12);
  const m = ord % 12;
  return `${y}-${pad2(m + 1)}`;
}

/** 月份位移：shiftYm('2026-01', -1) === '2025-12' */
export const shiftYm = (ym, delta) => ordinalToYm(monthOrdinal(ym) + delta);

/** 'YYYY-MM' → 该月第一天 */
export const monthStart = (ym) => `${ym}-01`;

/** 'YYYY-MM' → 该月最后一天（用 Date 的「下月 0 日」技巧，避免手写大小月） */
export function monthEnd(ym) {
  const [y, m] = String(ym).split('-').map(Number);
  const d = new Date(y, m, 0);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

/** 区间跨了几个月（含首尾），用于「不足两月」判定与 24 个月上限 */
export function monthsSpan(from, to) {
  return monthOrdinal(ymOf(to)) - monthOrdinal(ymOf(from)) + 1;
}

/**
 * 把「区间种类 + 今天」解析成闭区间 [from, to] 与分桶粒度。
 * 口径（docs/M8-ANALYSIS.md §3.3）：
 *   * 所有预设范围都以「今天」为上界，未来日期不计入
 *   * 上月例外：上界取上月最后一天
 *   * 今年 = 当年 1/1 ~ 今天
 *   * 自定义上限 24 个月，超出时保留上界、向前收窄，并回报 narrowed=true
 * @param {{kind:string, today:string, from?:string, to?:string}} p
 * @returns {{kind:string, from:string, to:string, bucket:'day'|'month', narrowed:boolean}}
 */
export function resolveRange({ kind = 'month', today, from = '', to = '', maxMonths = RANGE_MAX_MONTHS }) {
  const todayKey = String(today);
  const curYm = ymOf(todayKey);

  if (kind === 'custom') {
    let f = /^\d{4}-\d{2}-\d{2}$/.test(from) ? from : monthStart(shiftYm(curYm, -5));
    let t = /^\d{4}-\d{2}-\d{2}$/.test(to) ? to : todayKey;
    if (f > t) [f, t] = [t, f];
    let narrowed = false;
    if (monthsSpan(f, t) > maxMonths) {
      f = monthStart(shiftYm(ymOf(t), -(maxMonths - 1)));
      narrowed = true;
    }
    // 只有落在同一个月内才按天分桶；跨月一律按月，避免横轴混粒度
    const singleMonth = ymOf(f) === ymOf(t);
    return { kind, from: f, to: t, bucket: singleMonth ? 'day' : 'month', narrowed };
  }

  switch (kind) {
    case 'lastMonth': {
      const ym = shiftYm(curYm, -1);
      return { kind, from: monthStart(ym), to: monthEnd(ym), bucket: 'day', narrowed: false };
    }
    case 'm6':
      return { kind, from: monthStart(shiftYm(curYm, -5)), to: todayKey, bucket: 'month', narrowed: false };
    case 'm12':
      return { kind, from: monthStart(shiftYm(curYm, -11)), to: todayKey, bucket: 'month', narrowed: false };
    case 'year':
      return { kind, from: `${curYm.slice(0, 4)}-01-01`, to: todayKey, bucket: 'month', narrowed: false };
    case 'month':
    default:
      // 「本月」取**整月**而不是「1 号到今天」：环比要和「上月整月」比，
      // 拿半个月比整月会算出 −50% 这种假信号。未来日期没有数据，不影响结果。
      return { kind: 'month', from: monthStart(curYm), to: monthEnd(curYm), bucket: 'day', narrowed: false };
  }
}

/**
 * 环比用的「上期」：紧邻的前一个**等长**区间。
 *   * 本月/上月（整月对齐）→ 上一个整月，首尾都对齐到月初/月末
 *   * 今年/近 N 月/自定义（上界是今天）→ 向前平移同样月数，上界保留同一个日号
 * 这条规则会写进页面脚注，避免用户以为「今年 vs 去年同期」。
 */
export function previousRange({ from, to }) {
  const span = monthsSpan(from, to);
  const fromYm = shiftYm(ymOf(from), -span);
  const toYm = shiftYm(ymOf(to), -span);
  const toIsMonthEnd = to === monthEnd(ymOf(to));
  return {
    from: monthStart(fromYm),
    to: toIsMonthEnd ? monthEnd(toYm) : `${toYm}-${String(to).slice(8, 10)}`,
  };
}

/* ---------------- 公共过滤 ---------------- */

/**
 * 统计口径的 WHERE 片段（docs/M8-ANALYSIS.md §1.1）：
 *   F1 deleted_at IS NULL / F2 status='CONFIRMED' / F3 currency_code='CNY'
 *   F4 txn_date 闭区间（可关掉，账户余额要全期）
 *   F5 账户筛选 / F6 归档账户排除
 * @param {{from?:string,to?:string,accountId?:string,excludeAccounts?:string[]}} p
 * @param {{withDate?:boolean}} [o]
 */
export function whereClause({ from, to, accountId = '', excludeAccounts = [] } = {}, { withDate = true } = {}) {
  const w = ["t.deleted_at IS NULL", "t.status = 'CONFIRMED'", "t.currency_code = 'CNY'"];
  const params = [];
  if (withDate) {
    w.push('t.txn_date >= ? AND t.txn_date <= ?');
    params.push(from, to);
  }
  if (accountId) {
    w.push('(t.from_account_id = ? OR t.to_account_id = ?)');
    params.push(accountId, accountId);
  }
  if (excludeAccounts.length) {
    // 归档账户：from 与 to 两侧都要排除，且 NULL 侧不能因为 NOT IN 被误杀
    const q = excludeAccounts.map(() => '?').join(',');
    w.push(`(t.from_account_id IS NULL OR t.from_account_id NOT IN (${q}))`);
    w.push(`(t.to_account_id IS NULL OR t.to_account_id NOT IN (${q}))`);
    params.push(...excludeAccounts, ...excludeAccounts);
  }
  return { sql: w.join(' AND '), params };
}

/* ---------------- S1 概览 ---------------- */

export function summaryQuery(opts = {}) {
  const w = whereClause(opts);
  return {
    sql: `SELECT
            COALESCE(SUM(CASE WHEN t.type='INCOME'  THEN t.amount_cents END), 0) AS income_cents,
            COALESCE(SUM(CASE WHEN t.type='EXPENSE' THEN t.amount_cents END), 0) AS expense_cents,
            COALESCE(SUM(CASE WHEN t.type='REFUND'  THEN t.amount_cents END), 0) AS refund_cents
          FROM txn t
          WHERE ${w.sql}`,
    params: w.params,
  };
}

/* ---------------- S2 趋势 ---------------- */

/** bucket: 'month' → 按月；'day' → 按天 */
export function trendQuery({ bucket = 'month', ...opts } = {}) {
  const w = whereClause(opts);
  const expr = bucket === 'day' ? 't.txn_date' : 'substr(t.txn_date, 1, 7)';
  return {
    sql: `SELECT ${expr} AS bucket,
            COALESCE(SUM(CASE WHEN t.type='INCOME'  THEN t.amount_cents END), 0) AS income_cents,
            COALESCE(SUM(CASE WHEN t.type='EXPENSE' THEN t.amount_cents END), 0) AS expense_cents,
            COALESCE(SUM(CASE WHEN t.type='REFUND'  THEN t.amount_cents END), 0) AS refund_cents
          FROM txn t
          WHERE ${w.sql}
          GROUP BY bucket
          ORDER BY bucket`,
    params: w.params,
  };
}

/* ---------------- S3 分类占比（一级 / 二级） ---------------- */

const CAT_NET = "SUM(CASE WHEN t.type='EXPENSE' THEN t.amount_cents ELSE -t.amount_cents END)";
const CAT_GROSS = "SUM(CASE WHEN t.type='EXPENSE' THEN t.amount_cents ELSE 0 END)";

/** 一级分类净支出（含退款冲减）。返回行数 ≤ 分类数，不含流水。 */
export function topCategoriesQuery(opts = {}) {
  const w = whereClause(opts);
  return {
    sql: `SELECT COALESCE(c.parent_id, c.id, '__none__') AS top_id,
            ${CAT_NET} AS net_cents,
            ${CAT_GROSS} AS gross_cents
          FROM txn t
          LEFT JOIN category c ON c.id = t.category_id
          WHERE ${w.sql} AND t.type IN ('EXPENSE','REFUND')
          GROUP BY top_id
          ORDER BY net_cents DESC`,
    params: w.params,
  };
}

/** 二级分类净支出（下钻用），同时带回所属一级 id 便于前端嵌套。 */
export function leafCategoriesQuery(opts = {}) {
  const w = whereClause(opts);
  return {
    sql: `SELECT COALESCE(c.id, '__none__') AS leaf_id,
            COALESCE(c.parent_id, c.id, '__none__') AS top_id,
            ${CAT_NET} AS net_cents
          FROM txn t
          LEFT JOIN category c ON c.id = t.category_id
          WHERE ${w.sql} AND t.type IN ('EXPENSE','REFUND')
          GROUP BY leaf_id
          ORDER BY net_cents DESC`,
    params: w.params,
  };
}

/* ---------------- S5 Top5 ---------------- */

export function topExpensesQuery(opts = {}, limit = 5) {
  const w = whereClause(opts);
  return {
    sql: `SELECT COALESCE(c.parent_id, c.id, '__none__') AS top_id,
            ${CAT_NET} AS net_cents
          FROM txn t
          LEFT JOIN category c ON c.id = t.category_id
          WHERE ${w.sql} AND t.type IN ('EXPENSE','REFUND')
          GROUP BY top_id
          HAVING net_cents > 0
          ORDER BY net_cents DESC
          LIMIT ?`,
    params: [...w.params, limit],
  };
}

/* ---------------- S4 账户余额与本期变动 ---------------- */

/**
 * 一次查完全部账户的「当前余额」与「本期变动」。
 *
 * ⚠️ 关键点：余额是**全期累计**，所以 flow 里的 WHERE 用 withDate=false，
 * 绝不能把区间过滤套上去 —— 否则「余额」会退化成「区间净流量」。
 * 本期变动用条件 SUM 在同一个 flow 上算出来，避免再扫一遍表。
 *
 * 为什么用 UNION ALL 四分支而不是 JOIN ... ON (from=a OR to=a)：
 * 后者会让 OR 破坏索引选择，退化成按账户数放大的扫描。
 */
export function accountsQuery({ from, to } = {}) {
  const base = whereClause({}, { withDate: false });
  const b = base.sql;
  const p = base.params;
  return {
    sql: `WITH flow AS (
            SELECT t.to_account_id AS acc_id, t.amount_cents AS delta, t.txn_date
              FROM txn t WHERE ${b} AND t.type IN ('INCOME','REFUND')
            UNION ALL
            SELECT t.from_account_id AS acc_id, -t.amount_cents AS delta, t.txn_date
              FROM txn t WHERE ${b} AND t.type = 'EXPENSE'
            UNION ALL
            SELECT t.from_account_id AS acc_id, -t.amount_cents AS delta, t.txn_date
              FROM txn t WHERE ${b} AND t.type = 'TRANSFER'
            UNION ALL
            SELECT t.to_account_id AS acc_id, t.amount_cents AS delta, t.txn_date
              FROM txn t WHERE ${b} AND t.type = 'TRANSFER'
          )
          SELECT a.id, a.name, a.type, a.is_active, a.opening_balance_cents,
                 a.opening_balance_cents + COALESCE(SUM(f.delta), 0) AS balance_cents,
                 COALESCE(SUM(CASE WHEN f.txn_date >= ? AND f.txn_date <= ? THEN f.delta ELSE 0 END), 0)
                   AS period_delta_cents
            FROM account a
            LEFT JOIN flow f ON f.acc_id = a.id
           WHERE a.deleted_at IS NULL
           GROUP BY a.id
           ORDER BY a.sort_no, a.name`,
    // 四个 UNION 分支各有一份 base 参数，最后再补区间两端
    params: [...p, ...p, ...p, ...p, from, to],
  };
}

/* ---------------- S7 被排除的笔数 ---------------- */

/** 区间内被 F3（非 CNY）排除的笔数 */
export function excludedFxQuery({ from, to } = {}) {
  return {
    sql: `SELECT COUNT(*) AS n FROM txn t
           WHERE t.deleted_at IS NULL AND t.status = 'CONFIRMED'
             AND t.currency_code <> 'CNY' AND t.txn_date >= ? AND t.txn_date <= ?`,
    params: [from, to],
  };
}

/** 区间内因「归档账户」被排除的笔数（余额卡片仍计入，所以只提示不隐藏） */
export function excludedArchivedQuery({ from, to, excludeAccounts = [] } = {}) {
  const q = excludeAccounts.map(() => '?').join(',');
  return {
    sql: `SELECT COUNT(*) AS n FROM txn t
           WHERE t.deleted_at IS NULL AND t.status = 'CONFIRMED' AND t.currency_code = 'CNY'
             AND t.txn_date >= ? AND t.txn_date <= ?
             AND (t.from_account_id IN (${q || "''"}) OR t.to_account_id IN (${q || "''"}))`,
    params: [from, to, ...excludeAccounts, ...excludeAccounts],
  };
}

/* ---------------- 区间内是否有流水 ---------------- */

/**
 * 区间内的流水笔数（走同一套过滤）。用来区分两种「全是 0」：
 *   * 真的一笔都没有 → 整页空态
 *   * 只有转账 → 收支全 0 但不是空态，页面要正常显示 0 与 N/A
 */
export function rangeCountQuery(opts = {}) {
  const w = whereClause(opts);
  return {
    sql: `SELECT COUNT(*) AS n FROM txn t WHERE ${w.sql}`,
    params: w.params,
  };
}

/* ---------------- 纯计算（不进 SQL，可单测） ---------------- */

/**
 * 核心指标口径（docs/M8-ANALYSIS.md §1.2）：
 *   净支出 = 支出 − 退款；净储蓄 = 收入 − 净支出；储蓄率 = 净储蓄 / 收入
 *   收入为 0 → 储蓄率为 null（页面显示 N/A），不抛错、不显示 0%
 */
export function computeMetrics({ incomeCents = 0, expenseCents = 0, refundCents = 0 } = {}) {
  const netExpenseCents = expenseCents - refundCents;
  const netSavingCents = incomeCents - netExpenseCents;
  const savingRate = incomeCents === 0 ? null : netSavingCents / incomeCents;
  return { incomeCents, expenseCents, refundCents, netExpenseCents, netSavingCents, savingRate };
}

/**
 * 环比 = (本期 − 上期) / |上期|；上期为 0 → null（页面显示 N/A）。
 * 分母取绝对值：上期为负时不会把符号翻过来。
 */
export function changeRate(cur, prev) {
  if (prev === 0 || prev === null || prev === undefined) return null;
  return (cur - prev) / Math.abs(prev);
}

/** 比率 → 一位小数百分比文本；null → 'N/A'（由调用方传入本地化文案） */
export function formatRate(rate, naText = 'N/A') {
  if (rate === null || rate === undefined || !Number.isFinite(rate)) return naText;
  const v = rate * 100;
  // 避免 -0.0%
  const fixed = Math.abs(v) < 0.05 ? 0 : v;
  return `${fixed.toFixed(1)}%`;
}

/** 补齐空桶：SQL 只返回有数据的桶，图上需要连续的时间轴 */
export function fillBuckets(rows, { from, to, bucket = 'month' }) {
  const got = new Map(rows.map((r) => [r.bucket, r]));
  const out = [];
  if (bucket === 'month') {
    const a = monthOrdinal(ymOf(from));
    const b = monthOrdinal(ymOf(to));
    for (let i = a; i <= b; i += 1) {
      const ym = ordinalToYm(i);
      out.push(got.get(ym) || { bucket: ym, income_cents: 0, expense_cents: 0, refund_cents: 0 });
    }
  } else {
    // 按天分桶只在「单月区间」出现（resolveRange 保证），因此直接按日号遍历
    const [y, m] = ymOf(from).split('-').map(Number);
    const daysInMonth = new Date(y, m, 0).getDate();
    const startDay = Number(from.slice(8, 10));
    const endDay = Math.min(Number(to.slice(8, 10)), daysInMonth);
    for (let d = startDay; d <= endDay; d += 1) {
      const key = `${ymOf(from)}-${pad2(d)}`;
      out.push(got.get(key) || { bucket: key, income_cents: 0, expense_cents: 0, refund_cents: 0 });
    }
  }
  return out;
}
