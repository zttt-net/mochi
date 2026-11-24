// 真实存储层：SQL.js(SQLite WASM) + IndexedDB A/B 双槽。
// 读走内存镜像（启动时从 SQL 载入），写走 SQL 事务并立即 flush 到备用槽。
import { MIGRATIONS, LATEST_VERSION } from '../src/db/migrations.mjs';
import { IdbSlotStore } from './idb-slots.mjs';
import { currentDbName, currentStorageMode } from './storage-location.mjs';
import { ServerSlotStore } from './server-slot-store.mjs';
import { MODE_SERVER } from '../src/storage-mode.mjs';
import { parseYuanToCents, addCents } from '../src/domain/money.mjs';
import { localDateKey, toUtcIso, monthKey, timeFields } from '../src/domain/time.mjs';
import { createBackup, openBackup } from '../src/backup/crypto.mjs';
import { SCHEMA_SQL } from '../src/db/schema-sql.mjs';
import { previewStatement } from '../src/import/pipeline.mjs';
import {
  makeBatchNo, selectCommitRows, buildCommitPlan, buildUndoPlan, applyPlan,
} from '../src/db/import-plan.mjs';
import { makeExportBatchNo, buildExportBatchPlan } from '../src/db/export-plan.mjs';
import { seedDefaults } from '../src/db/defaults.mjs';
import {
  resolveRange, previousRange, computeMetrics, changeRate, fillBuckets,
  summaryQuery, trendQuery, topCategoriesQuery, leafCategoriesQuery, topExpensesQuery,
  accountsQuery, excludedFxQuery, excludedArchivedQuery, rangeCountQuery,
} from '../src/db/analysis-queries.mjs';
import { toCsv } from '../src/export/csv-writer.mjs';
import { toXlsx } from '../src/export/xlsx-writer.mjs';
import { ledgerTable } from '../src/export/ledger-rows.mjs';
import { randomId as uid, sha256Hex } from './platform.mjs';


let SQL = null;
let db = null;
let slots = null;
let mirror = { accounts: [], categories: [], txns: [] };

export const schemaVersion = LATEST_VERSION;

/* ---------- write guard（单写者） ---------- */
let writeGuard = () => true;
export function setWriteGuard(fn) { writeGuard = fn; }
export function isWritable() { try { return writeGuard() !== false; } catch { return false; } }
function assertWritable() {
  if (!isWritable()) throw Object.assign(new Error('READ_ONLY_TAB: 本标签只读，请在主标签操作'), { code: 'READ_ONLY_TAB' });
}

/* ---------- SQL helpers ---------- */
const all = (sql, params = []) => {
  const stmt = db.prepare(sql);
  try {
    stmt.bind(params);
    const out = [];
    while (stmt.step()) out.push(stmt.getAsObject());
    return out;
  } finally { stmt.free(); }
};
const one = (sql, params = []) => all(sql, params)[0] ?? null;
const run = (sql, params = []) => db.run(sql, params);

const versionOf = (database = db) => {
  try { return Number(database.exec('PRAGMA user_version')[0]?.values?.[0]?.[0] ?? 0); } catch { return 0; }
};
const integrityOk = (database = db) => {
  try { return database.exec('PRAGMA integrity_check')[0]?.values?.[0]?.[0] === 'ok'; } catch { return false; }
};

function schemaSql(path) {
  const sql = SCHEMA_SQL[path];
  if (!sql) throw new Error(`MIGRATION_SQL_MISSING:${path}`);
  return sql;
}

async function migrateTo(target = LATEST_VERSION, database = db, { safety = null } = {}) {
  const cur = versionOf(database);
  if (cur > target) throw Object.assign(new Error(`SCHEMA_TOO_NEW:${cur}>${target}`), { code: 'SCHEMA_TOO_NEW' });
  const steps = MIGRATIONS.filter((m) => m.version > cur && m.version <= target);
  if (!steps.length) return;
  // MIGRATION_LOG 规则 1：任何 schema 变更前必须先备份。备份失败就不迁移
  // （此时磁盘上的旧槽仍是完好的旧结构，抛错让用户看到比静默降级更安全）。
  if (safety) await safety({ from: cur, to: target, bytes: database.export() });
  for (const m of steps) {
    database.exec(schemaSql(m.up));
    database.run(`PRAGMA user_version=${m.version}`);
  }
}

function loadMirror() {
  mirror = {
    accounts: all('SELECT * FROM account ORDER BY name'),
    categories: all('SELECT * FROM category ORDER BY sort_no, name'),
    txns: all('SELECT * FROM txn ORDER BY txn_date DESC, created_at_utc DESC'),
  };
}

let flushListener = null;
/** 写入成功后通知上层（自动备份用）；不传参清掉监听。 */
export function onFlush(fn) { flushListener = typeof fn === 'function' ? fn : null; }

export async function flush() {
  const bytes = db.export();
  await slots.commit(bytes, { schemaVersion: LATEST_VERSION });
  // 不 await：自动备份是独立后台动作，不能阻塞记账/导入的写路径。
  if (flushListener) { try { flushListener(); } catch { /* 备份失败不影响主流程 */ } }
  return bytes.byteLength;
}

/* ---------- lifecycle ---------- */
/**
 * 启动数据层。必须先由解锁流程拿到 { vaultId, key } 再调用；
 * 未解锁时构造 IdbSlotStore 会抛 VAULT_LOCKED，不会退化成明文库。
 * 之后所有写路径（记账/导入/导出批次/迁移/恢复）都经 flush -> slots.commit 自动加密。
 */
/**
 * 预热 SQL.js WASM：在锁屏等待用户输入口令时就开始抓取/编译 wasm。
 * 不碰任何账本数据、不构造 store，因此不影响「未解锁就不能读账目」的安全边界。
 * 重复调用返回同一个 Promise；失败时清空以便 init() 再试一次。
 */
let SQL_PREWARM = null;
export function prewarmSql() {
  if (SQL_PREWARM) return SQL_PREWARM;
  if (typeof window === 'undefined' || !window.initSqlJs) return null;
  SQL_PREWARM = window.initSqlJs({ locateFile: (f) => new URL(`./vendor/${f}`, import.meta.url).href });
  SQL_PREWARM.catch(() => { SQL_PREWARM = null; });
  return SQL_PREWARM;
}

export async function init({ vaultId, key, lang = 'zh' } = {}) {
  if (!window.initSqlJs) throw new Error('SQLJS_NOT_LOADED');
  SQL = SQL_PREWARM
    ? await SQL_PREWARM
    : await window.initSqlJs({ locateFile: (f) => new URL(`./vendor/${f}`, import.meta.url).href });
  // 真实服务器模式走 ServerSlotStore（HTTP + LVLT1 密文）；其余模式落在 IndexedDB。
  if (currentStorageMode() === MODE_SERVER) {
    slots = new ServerSlotStore({ vaultId, key });
    await slots.hydrate();
  } else {
    slots = new IdbSlotStore({ vaultId, key, dbName: currentDbName() });
  }

  let loaded = false;
  try {
    const snap = await slots.read();
    db = new SQL.Database(snap.bytes);
    loaded = true;
  } catch (e) {
    if (e.code !== 'NO_SNAPSHOT') throw e;
    db = new SQL.Database();
  }

  const cur = versionOf();
  if (cur > LATEST_VERSION) throw Object.assign(new Error('SCHEMA_TOO_NEW'), { code: 'SCHEMA_TOO_NEW' });
  if (cur < LATEST_VERSION) {
    await migrateTo(LATEST_VERSION, db, {
      safety: async ({ from, bytes }) => {
        try {
          await slots.putSafety(bytes, {
            key: `pre-migrate-v${from}`,
            label: `v${from} → v${LATEST_VERSION}`,
            schemaVersion: from,
          });
        } catch (e) {
          throw Object.assign(new Error(`MIGRATION_BACKUP_FAILED: ${e.message}`), { code: 'MIGRATION_BACKUP_FAILED' });
        }
      },
    });
    await flush();
    loaded = true;
  }
  if (loaded && !integrityOk()) throw Object.assign(new Error('DB_INTEGRITY'), { code: 'DB_INTEGRITY' });

  // 首次初始化播种默认账户/分类。seedDefaults 自带幂等（app_meta 标记 + 空表检查），
  // 对已有数据的账本只会补标记、绝不写入；用户把默认项全删光后也不会重新冒出来。
  const defaults = seedDefaults(db, { lang });
  if (defaults.seeded) await flush();
  else if (defaults.reason === 'EXISTING_DATA') await flush(); // 把「已初始化」标记落盘

  loadMirror();
  return {
    schemaVersion: LATEST_VERSION, fresh: cur === 0,
    defaults, slot: (await slots.meta())?.activeSlot ?? null,
  };
}

/* ---------- reads (mirror) ---------- */
const live = (x) => !x.deleted_at;
const byName = (a, b) => a.name.localeCompare(b.name, 'zh');

/**
 * 统计口径的公共过滤（写死，勿改；与 docs/M8-ANALYSIS.md §1.1 一一对应）。
 *   F1 deleted_at IS NULL   —— 软删除不计入（唯一删除判据）
 *   F2 status = 'CONFIRMED' —— VOID 不计入（撤销导入会同时写 deleted_at，这里再兜一层）
 *   F3 currency_code = 'CNY'—— 本版只统计人民币；被排除的非 CNY 笔数单独提示
 * 首页卡片、统计页、财务分析页共用这一份，避免同一月份三个页面给出三个数字。
 */
const LIVE_FILTER = "deleted_at IS NULL AND status = 'CONFIRMED' AND currency_code = 'CNY'";

export function accounts({ includeDeleted = false } = {}) {
  return mirror.accounts.filter((x) => includeDeleted || live(x)).sort(byName);
}
export function categories({ includeDeleted = false } = {}) {
  return mirror.categories.filter((x) => includeDeleted || live(x));
}
export function accountName(id) {
  return mirror.accounts.find((a) => a.id === id)?.name ?? '—';
}
export function categoryName(id) {
  if (!id) return '';
  const c = mirror.categories.find((x) => x.id === id);
  if (!c) return '';
  if (!c.parent_id) return c.name;
  const p = mirror.categories.find((x) => x.id === c.parent_id);
  return p ? `${p.name} / ${c.name}` : c.name;
}
export function listTxns({ month, accountId, categoryId, q, includeDeleted = false } = {}) {
  const key = String(q || '').trim().toLowerCase();
  return mirror.txns
    .filter((t) => includeDeleted || live(t))
    .filter((t) => (month ? t.txn_date.startsWith(month) : true))
    .filter((t) => (accountId ? t.from_account_id === accountId || t.to_account_id === accountId : true))
    .filter((t) => (categoryId ? t.category_id === categoryId : true))
    .filter((t) => {
      if (!key) return true;
      const hay = [t.note, t.payee, t.external_ref, categoryName(t.category_id), accountName(t.from_account_id), accountName(t.to_account_id)]
        .join(' ').toLowerCase();
      return hay.includes(key);
    });
}
/**
 * 账户余额 = 期初 + Σ收入 + Σ退款 − Σ支出 + Σ转入 − Σ转出（口径见 docs/M8-ANALYSIS.md §1.2）。
 * 这里走内存镜像（首页/账户页需要「一个账户一行」的即时值，不是聚合报表）；
 * 财务分析页的余额走 SQL 聚合（src/db/analysis-queries.mjs 的 S4），不走本函数。
 */
export function accountBalance(id) {
  const a = mirror.accounts.find((x) => x.id === id);
  if (!a) return 0;
  const parts = [a.opening_balance_cents];
  for (const t of mirror.txns) {
    if (!live(t)) continue;
    if (t.type === 'INCOME' && t.to_account_id === id) parts.push(t.amount_cents);
    // 退款是「钱回到账户」：方向与收入一致，但语义上冲减支出（统计层处理）
    if (t.type === 'REFUND' && t.to_account_id === id) parts.push(t.amount_cents);
    if (t.type === 'EXPENSE' && t.from_account_id === id) parts.push(-t.amount_cents);
    if (t.type === 'TRANSFER') {
      if (t.from_account_id === id) parts.push(-t.amount_cents);
      if (t.to_account_id === id) parts.push(t.amount_cents);
    }
  }
  return addCents(...parts);
}

/**
 * 单月汇总。expense 是**净支出**（毛支出 − 退款），与财务分析页口径一致；
 * 需要毛额时读 expenseGross。退款在 byCategory 里按分类冲减，所以各分类之和 = 净支出。
 */
export function monthlyStats(month) {
  const rows = all(
    `SELECT type, COALESCE(SUM(amount_cents),0) AS total FROM txn
     WHERE ${LIVE_FILTER} AND txn_date LIKE ? GROUP BY type`, [`${month}%`],
  );
  const byType = Object.fromEntries(rows.map((r) => [r.type, Number(r.total)]));
  const cats = all(
    `SELECT category_id,
            COALESCE(SUM(CASE WHEN type='EXPENSE' THEN amount_cents ELSE -amount_cents END),0) AS total
       FROM txn
      WHERE ${LIVE_FILTER} AND type IN ('EXPENSE','REFUND') AND txn_date LIKE ?
      GROUP BY category_id ORDER BY total DESC`, [`${month}%`],
  );
  const income = byType.INCOME || 0;
  const expenseGross = byType.EXPENSE || 0;
  const refund = byType.REFUND || 0;
  const expense = expenseGross - refund;
  return {
    income, expense, expenseGross, refund,
    balance: income - expense,
    byCategory: cats.map((c) => [c.category_id || '__none__', Number(c.total)]),
  };
}
export function currentMonth() {
  return monthKey(localDateKey(new Date()));
}
export function counts() {
  return {
    accounts: mirror.accounts.filter(live).length,
    categories: mirror.categories.filter(live).length,
    txns: mirror.txns.filter(live).length,
  };
}

/* ---------- 财务分析（M8）：口径全部在 src/db/analysis-queries.mjs ---------- */

/** 归档账户 id（is_active=0 且未删除）。流水分析排除它们，余额卡片仍包含（Q3） */
export function archivedAccountIds() {
  return mirror.accounts.filter((a) => live(a) && !a.is_active).map((a) => a.id);
}

const num = (v) => Number(v ?? 0);

/**
 * 一次性取回财务分析页需要的全部聚合结果。
 * 全部查询都是 SQL 层聚合：返回行数 ≤ 分类数 / 账户数，不含任何流水明细。
 *
 * @param {{kind?:string, today?:string, from?:string, to?:string, accountId?:string}} p
 */
export function analysisData({ kind = 'month', today, from = '', to = '', accountId = '' } = {}) {
  const range = resolveRange({ kind, today: today || localDateKey(new Date()), from, to });
  const prevRange = previousRange(range);
  const archived = archivedAccountIds();
  // 选了具体账户时归档排除无意义（活跃账户不可能同时是归档账户），但保留也不影响结果
  const base = { from: range.from, to: range.to, accountId, excludeAccounts: archived };
  const prevBase = { ...base, from: prevRange.from, to: prevRange.to };

  const run = (q) => all(q.sql, q.params);

  const s = run(summaryQuery(base))[0] || {};
  const p = run(summaryQuery(prevBase))[0] || {};
  const metrics = computeMetrics({
    incomeCents: num(s.income_cents), expenseCents: num(s.expense_cents), refundCents: num(s.refund_cents),
  });
  const prevMetrics = computeMetrics({
    incomeCents: num(p.income_cents), expenseCents: num(p.expense_cents), refundCents: num(p.refund_cents),
  });

  const trend = fillBuckets(
    run(trendQuery({ ...base, bucket: range.bucket })).map((r) => ({
      bucket: r.bucket,
      income_cents: num(r.income_cents),
      expense_cents: num(r.expense_cents),
      refund_cents: num(r.refund_cents),
    })),
    { from: range.from, to: range.to, bucket: range.bucket },
  ).map((r) => {
    const m = computeMetrics({
      incomeCents: r.income_cents, expenseCents: r.expense_cents, refundCents: r.refund_cents,
    });
    return { ...r, net_expense_cents: m.netExpenseCents, net_saving_cents: m.netSavingCents };
  });

  const share = (v) => (metrics.netExpenseCents === 0 ? null : v / metrics.netExpenseCents);
  const categories = run(topCategoriesQuery(base)).map((r) => ({
    topId: r.top_id,
    netCents: num(r.net_cents),
    grossCents: num(r.gross_cents),
    share: share(num(r.net_cents)),
  }));
  const leaves = run(leafCategoriesQuery(base)).map((r) => ({
    leafId: r.leaf_id, topId: r.top_id, netCents: num(r.net_cents),
  }));
  const top = run(topExpensesQuery(base)).map((r) => ({ topId: r.top_id, netCents: num(r.net_cents) }));

  const accounts = run(accountsQuery({ from: range.from, to: range.to })).map((r) => ({
    id: r.id, name: r.name, type: r.type, isActive: Number(r.is_active) === 1,
    openingCents: num(r.opening_balance_cents),
    balanceCents: num(r.balance_cents),
    deltaCents: num(r.period_delta_cents),
  }));

  const excluded = {
    fx: num(run(excludedFxQuery(base))[0]?.n),
    archived: archived.length ? num(run(excludedArchivedQuery(base))[0]?.n) : 0,
  };

  const rowCount = num(run(rangeCountQuery(base))[0]?.n);

  return {
    range,
    prevRange,
    metrics,
    prevMetrics,
    changes: {
      income: changeRate(metrics.incomeCents, prevMetrics.incomeCents),
      netExpense: changeRate(metrics.netExpenseCents, prevMetrics.netExpenseCents),
      netSaving: changeRate(metrics.netSavingCents, prevMetrics.netSavingCents),
    },
    trend,
    categories,
    leaves,
    top,
    accounts,
    excluded,
    rowCount,
    isEmpty: rowCount === 0,
    refundOverExpense: metrics.netExpenseCents < 0,
  };
}

/* ---------- writes ---------- */
export async function createAccount({ name, type = 'CASH', opening = '0' }) {
  assertWritable();
  const n = String(name || '').trim();
  if (!n) throw new Error('NAME_REQUIRED');
  if (!['BANK', 'CASH', 'PLATFORM'].includes(type)) throw new Error('ACCOUNT_TYPE_INVALID');
  const cents = parseYuanToCents(opening || '0', { allowNegative: true });
  const now = toUtcIso(new Date());
  run(
    `INSERT INTO account(id,name,type,currency_code,opening_balance_cents,sort_no,is_active,owner_id,created_at_utc,updated_at_utc)
     VALUES(?,?,?,?,?,0,1,'local',?,?)`,
    [uid(), n, type, 'CNY', cents, now, now],
  );
  loadMirror();
  await flush();
}

/** 修改账户名称 / 类型。期初余额不改：它是历史余额计算的基准，改动会让旧账对不上。 */
export async function updateAccount(id, { name, type } = {}) {
  assertWritable();
  const cur = mirror.accounts.find((x) => x.id === id && !x.deleted_at);
  if (!cur) throw new Error('ACCOUNT_NOT_FOUND');
  const n = String(name ?? cur.name).trim();
  if (!n) throw new Error('NAME_REQUIRED');
  const t = type ?? cur.type;
  if (!['BANK', 'CASH', 'PLATFORM'].includes(t)) throw new Error('ACCOUNT_TYPE_INVALID');
  run('UPDATE account SET name=?, type=?, updated_at_utc=? WHERE id=? AND deleted_at IS NULL',
    [n, t, toUtcIso(new Date()), id]);
  loadMirror();
  await flush();
}

export async function removeAccount(id) {
  assertWritable();
  const now = toUtcIso(new Date());
  run('UPDATE account SET deleted_at=?, updated_at_utc=? WHERE id=? AND deleted_at IS NULL', [now, now, id]);
  loadMirror();
  await flush();
}

export async function createCategory({ name, parentId = null, direction = 'OUT' }) {
  assertWritable();
  const n = String(name || '').trim();
  if (!n) throw new Error('NAME_REQUIRED');
  if (!['IN', 'OUT', 'BOTH'].includes(direction)) throw new Error('CATEGORY_DIRECTION_INVALID');
  if (parentId) {
    const p = mirror.categories.find((x) => x.id === parentId && !x.deleted_at);
    if (!p) throw new Error('PARENT_NOT_FOUND');
    if (p.parent_id) throw new Error('CATEGORY_DEPTH_MAX_2');
  }
  const now = toUtcIso(new Date());
  run(
    `INSERT INTO category(id,name,parent_id,direction,sort_no,is_active,owner_id,created_at_utc,updated_at_utc)
     VALUES(?,?,?,?,0,1,'local',?,?)`,
    [uid(), n, parentId, direction, now, now],
  );
  loadMirror();
  await flush();
}

/**
 * 修改分类名称 / 父级 / 方向。沿用「最多两级」约束：
 *  - 不能把自己设为父级
 *  - 挂到别人下面时，对方必须是一级
 *  - 自身已有子分类时不能再变成子分类（否则出现三级）
 */
export async function updateCategory(id, { name, parentId, direction } = {}) {
  assertWritable();
  const cur = mirror.categories.find((x) => x.id === id && !x.deleted_at);
  if (!cur) throw new Error('CATEGORY_NOT_FOUND');
  const n = String(name ?? cur.name).trim();
  if (!n) throw new Error('NAME_REQUIRED');
  const d = direction ?? cur.direction;
  if (!['IN', 'OUT', 'BOTH'].includes(d)) throw new Error('CATEGORY_DIRECTION_INVALID');
  const p = parentId === undefined ? cur.parent_id : (parentId || null);
  if (p === id) throw new Error('CATEGORY_PARENT_SELF');
  if (p) {
    const parent = mirror.categories.find((x) => x.id === p && !x.deleted_at);
    if (!parent) throw new Error('PARENT_NOT_FOUND');
    if (parent.parent_id) throw new Error('CATEGORY_DEPTH_MAX_2');
    if (mirror.categories.some((x) => x.parent_id === id && !x.deleted_at)) throw new Error('CATEGORY_HAS_CHILDREN');
  }
  run('UPDATE category SET name=?, parent_id=?, direction=?, updated_at_utc=? WHERE id=? AND deleted_at IS NULL',
    [n, p, d, toUtcIso(new Date()), id]);
  loadMirror();
  await flush();
}

export async function removeCategory(id) {
  assertWritable();
  if (mirror.categories.some((x) => x.parent_id === id && !x.deleted_at)) throw new Error('CATEGORY_HAS_CHILDREN');
  const now = toUtcIso(new Date());
  run('UPDATE category SET deleted_at=?, updated_at_utc=? WHERE id=? AND deleted_at IS NULL', [now, now, id]);
  loadMirror();
  await flush();
}

async function appendOp(entity, entityId, action, summary) {
  const prev = one('SELECT row_hash FROM op_log ORDER BY created_at_utc DESC LIMIT 1');
  const prevHash = prev?.row_hash || '';
  const at = toUtcIso(new Date());
  const rowHash = await sha256Hex(new TextEncoder().encode(`${prevHash}|${at}|${action}|${entityId}|${summary}`));
  run('INSERT INTO op_log(id,entity,entity_id,action,masked_summary,prev_hash,row_hash,created_at_utc) VALUES(?,?,?,?,?,?,?,?)',
    [uid(), entity, entityId, action, summary, prevHash, rowHash, at]);
}

export async function createTxn(input) {
  assertWritable();
  const { type } = input;
  if (!['EXPENSE', 'INCOME', 'TRANSFER', 'REFUND'].includes(type)) throw new Error('TXN_TYPE_INVALID');
  const cents = parseYuanToCents(input.amount);
  if (cents <= 0) throw new Error('AMOUNT_MUST_BE_POSITIVE');

  const date = input.date ? new Date(`${input.date}T12:00:00`) : new Date();
  if (Number.isNaN(date.getTime())) throw new Error('DATE_INVALID');

  const row = {
    id: uid(), type, amount_cents: cents,
    from: null, to: null, cat: null, refundOf: null,
    occurred: toUtcIso(date), txnDate: localDateKey(date),
    note: String(input.note || '').slice(0, 200), payee: String(input.payee || '').slice(0, 100),
    now: toUtcIso(new Date()),
  };

  if (type === 'EXPENSE') {
    if (!input.fromAccountId) throw new Error('ACCOUNT_REQUIRED');
    if (input.toAccountId) throw new Error('EXPENSE_MUST_NOT_HAVE_TO');
    row.from = input.fromAccountId; row.cat = input.categoryId || null;
  } else if (type === 'INCOME') {
    if (!input.toAccountId) throw new Error('ACCOUNT_REQUIRED');
    if (input.fromAccountId) throw new Error('INCOME_MUST_NOT_HAVE_FROM');
    row.to = input.toAccountId; row.cat = input.categoryId || null;
  } else if (type === 'REFUND') {
    // 退款 = 钱回到某个账户，方向与收入相同；金额恒正，不写负数
    if (!input.toAccountId) throw new Error('ACCOUNT_REQUIRED');
    if (input.fromAccountId) throw new Error('REFUND_MUST_NOT_HAVE_FROM');
    row.to = input.toAccountId; row.cat = input.categoryId || null;
    // 可选关联原支出：只接受「存在、未删除、类型为 EXPENSE」的行，避免挂到收入/转账上
    if (input.refundOfTxnId) {
      const src = mirror.txns.find((x) => x.id === input.refundOfTxnId && !x.deleted_at);
      if (!src) throw new Error('REFUND_SOURCE_NOT_FOUND');
      if (src.type !== 'EXPENSE') throw new Error('REFUND_SOURCE_NOT_EXPENSE');
      if (src.id === row.id) throw new Error('REFUND_SOURCE_SELF');
      row.refundOf = src.id;
      if (!row.cat) row.cat = src.category_id; // 没选分类就继承原支出的分类，便于按分类冲减
    }
  } else {
    if (!input.fromAccountId || !input.toAccountId) throw new Error('TRANSFER_ACCOUNTS_REQUIRED');
    if (input.fromAccountId === input.toAccountId) throw new Error('TRANSFER_SAME_ACCOUNT');
    row.from = input.fromAccountId; row.to = input.toAccountId;
  }

  run(
    `INSERT INTO txn(id,type,amount_cents,from_account_id,to_account_id,category_id,refund_of_txn_id,occurred_at_utc,txn_date,tz_id,tz_offset_minutes,note,payee,currency_code,status,owner_id,created_at_utc,updated_at_utc)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,'CNY','CONFIRMED','local',?,?)`,
    [row.id, row.type, row.amount_cents, row.from, row.to, row.cat, row.refundOf, row.occurred, row.txnDate,
      timeFields(date).tz_id, timeFields(date).tz_offset_minutes, row.note, row.payee, row.now, row.now],
  );
  await appendOp('txn', row.id, 'CREATE', row.type);
  loadMirror();
  await flush();
}

export async function deleteTxn(id) {
  assertWritable();
  const t = mirror.txns.find((x) => x.id === id && !x.deleted_at);
  if (!t) return;
  const now = toUtcIso(new Date());
  run('UPDATE txn SET deleted_at=?, updated_at_utc=? WHERE id=?', [now, now, id]);
  await appendOp('txn', id, 'DELETE', t.type);
  loadMirror();
  await flush();
}


/* ---------- 账单导入（M3/M4：仅 CSV/XLSX，不做 OCR/PDF） ---------- */
export function existingImportHashes() {
  return new Set(all('SELECT import_hash FROM txn WHERE import_hash IS NOT NULL AND deleted_at IS NULL').map((r) => r.import_hash));
}

export async function previewImport({ bytes, filename, source, currency, dayFirst, mapping = {}, accountId = '' }) {
  const saved = accountId ? readImportProfile(source, accountId) : null;
  const useMapping = Object.keys(mapping).length ? mapping : (saved?.mapping ?? {});
  const r = await previewStatement({
    bytes, filename, source,
    currency: currency || saved?.currency,
    dayFirst: dayFirst ?? saved?.dayFirst,
    mapping: useMapping,
    existingHashes: existingImportHashes(),
  });
  return r;
}

function appMetaGet(key) {
  const row = one('SELECT value FROM app_meta WHERE key=?', [key]);
  return row ? row.value : null;
}
function appMetaSet(key, value) {
  run('INSERT INTO app_meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', [key, value]);
}

export function readImportProfile(source, accountId) {
  const raw = appMetaGet(`import_profile:${source}:${accountId}`);
  if (!raw) return null;
  try { return JSON.parse(raw); } catch { return null; }
}

export async function saveImportProfile(source, accountId, profile) {
  appMetaSet(`import_profile:${source}:${accountId}`, JSON.stringify(profile));
  await flush();
}

export async function commitImport({ preview, rowNos, accountId, fileSize = 0 }) {
  assertWritable();
  // 行过滤、批次号、SQL 语句都在纯函数层构建（src/db/import-plan.mjs），
  // 这里只负责"取时钟/取 id → 执行 → 刷新镜像 → 落盘"。
  const rows = selectCommitRows(preview, rowNos);
  const plan = buildCommitPlan({
    preview, rows, accountId,
    batchNo: makeBatchNo(), now: toUtcIso(new Date()), id: uid,
  });
  await applyPlan(
    { run },
    plan,
    { beforeCommit: () => appendOp('import_batch', plan.batchNo, 'IMPORT', `${plan.ok} rows`) },
  );
  loadMirror();
  await flush();
  return { batchNo: plan.batchNo, ok: plan.ok };
}

export function listImportBatches(limit = 10) {
  return all('SELECT * FROM import_batch ORDER BY created_at_utc DESC LIMIT ?', [limit]);
}

export async function undoImport(batchNo) {
  assertWritable();
  const now = toUtcIso(new Date());
  const plan = buildUndoPlan({ batchNo, now, id: uid });
  let n = 0;
  await applyPlan(
    { run, scalar: (sql, params) => Number(one(sql, params)?.n ?? 0) },
    plan,
    {
      beforeCommit: (ctx) => { n = ctx.affected; return appendOp('import_batch', batchNo, 'ROLLBACK', `${n} rows`); },
    },
  );
  loadMirror();
  await flush();
  return { undone: n };
}

/* ---------- 导出（M5）：只读查询 + 文件字节 + 批次记录 ---------- */
export function ledgerMonths(limit = 120) {
  return all(
    `SELECT DISTINCT substr(txn_date,1,7) AS m FROM txn
      WHERE deleted_at IS NULL AND txn_date IS NOT NULL AND length(txn_date) >= 7
      ORDER BY m DESC LIMIT ?`,
    [limit],
  ).map((r) => r.m);
}

export function exportRecords({ month = '', accountId = '', categoryId = '', includeDeleted = false, limit = 20000 } = {}) {
  const where = [includeDeleted ? '1=1' : 't.deleted_at IS NULL'];
  const params = [];
  if (month) { where.push('substr(t.txn_date,1,7)=?'); params.push(month); }
  if (accountId) { where.push('(t.from_account_id=? OR t.to_account_id=?)'); params.push(accountId, accountId); }
  // 选父分类时把子分类一起带上，符合"按类别看账"的直觉
  if (categoryId) { where.push('(t.category_id=? OR c.parent_id=?)'); params.push(categoryId, categoryId); }
  params.push(limit);
  return all(
    `SELECT t.txn_date, t.type, t.amount_cents, t.currency_code,
            a_from.name AS from_name, a_to.name AS to_name, c.name AS cat_name,
            t.note, t.payee, t.import_batch_id
       FROM txn t
       LEFT JOIN account a_from ON a_from.id = t.from_account_id
       LEFT JOIN account a_to   ON a_to.id   = t.to_account_id
       LEFT JOIN category c     ON c.id      = t.category_id
      WHERE ${where.join(' AND ')}
      ORDER BY t.txn_date, t.occurred_at_utc, t.id
      LIMIT ?`,
    params,
  );
}

/**
 * 导出账目为 CSV / XLSX 字节。
 * 表头与类型文案由调用方（UI）按当前语言传入，数据层不依赖 i18n。
 * 只读标签页允许导出（不写库），此时不记录 export_batch 批次。
 */
export async function exportLedger({ scope = {}, format = 'CSV', headers, typeLabels, sheetName }) {
  const records = exportRecords(scope);
  const table = ledgerTable(records, { headers, typeLabels });
  const bytes = format === 'XLSX'
    ? toXlsx({ ...table, sheetName: sheetName || 'Ledger' })
    : toCsv(table);

  let batchNo = null;
  if (isWritable()) {
    batchNo = makeExportBatchNo();
    await applyPlan({ run }, buildExportBatchPlan({
      batchNo, format, scope, rowCount: table.count, now: toUtcIso(new Date()), id: uid,
    }));
    await flush();
  }
  return { bytes, count: table.count, batchNo, format };
}

export function listExportBatches(limit = 5) {
  return all('SELECT * FROM export_batch ORDER BY created_at_utc DESC LIMIT ?', [limit]);
}

/* ---------- demo ---------- */
export async function resetDemo() {
  assertWritable();
  run('DELETE FROM txn'); run('DELETE FROM category'); run('DELETE FROM account'); run('DELETE FROM op_log');
  const now = toUtcIso(new Date());
  const acc = (name, type, opening) => {
    const id = uid();
    run(`INSERT INTO account(id,name,type,currency_code,opening_balance_cents,sort_no,is_active,owner_id,created_at_utc,updated_at_utc)
         VALUES(?,?,?,'CNY',?,0,1,'local',?,?)`, [id, name, type, opening, now, now]);
    return id;
  };
  const cash = acc('现金', 'CASH', 0);
  const bank = acc('招商银行', 'BANK', 100000);
  const cat = (name, direction, parentId = null) => {
    const id = uid();
    run(`INSERT INTO category(id,name,parent_id,direction,sort_no,is_active,owner_id,created_at_utc,updated_at_utc)
         VALUES(?,?,?,?,0,1,'local',?,?)`, [id, name, parentId, direction, now, now]);
    return id;
  };
  const dining = cat('餐饮', 'OUT');
  const lunch = cat('午餐', 'OUT', dining);
  const traffic = cat('交通', 'OUT');
  const shop = cat('购物', 'OUT');
  const salary = cat('工资', 'IN');

  const day = (offset) => {
    const d = new Date();
    d.setDate(Math.max(1, d.getDate() - offset));
    d.setHours(12, 0, 0, 0);
    return d;
  };
  const txn = (type, cents, from, to, catId, note, date) => {
    const settled = localDateKey(date);
    run(`INSERT INTO txn(id,type,amount_cents,from_account_id,to_account_id,category_id,occurred_at_utc,txn_date,tz_id,tz_offset_minutes,note,payee,currency_code,status,owner_id,created_at_utc,updated_at_utc)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,'','CNY','CONFIRMED','local',?,?)`,
      [uid(), type, cents, from, to, catId, toUtcIso(date), settled,
      timeFields(date).tz_id, timeFields(date).tz_offset_minutes, note, now, now]);
  };
  txn('EXPENSE', 3250, cash, null, lunch, '公司楼下', day(0));
  txn('EXPENSE', 400, cash, null, traffic, '地铁', day(1));
  txn('INCOME', 1200000, null, bank, salary, '月薪', day(3));
  txn('TRANSFER', 50000, bank, cash, null, '取现', day(4));
  txn('EXPENSE', 12800, bank, null, shop, '日用品', day(6));

  loadMirror();
  await flush();
}

/* ---------- backup / restore ---------- */
export async function exportBackup(passphrase) {
  assertWritable();
  const bytes = db.export();
  return createBackup(bytes, passphrase, { schemaVersion: versionOf(), counts: counts() });
}

export async function restoreBackup(fileBytes, passphrase) {
  assertWritable();
  const { snapshot, header } = await openBackup(fileBytes, passphrase, { appSchemaVersion: LATEST_VERSION });
  const candidate = new SQL.Database(snapshot);
  if (!integrityOk(candidate)) throw Object.assign(new Error('BACKUP_INTEGRITY'), { code: 'BACKUP_INTEGRITY' });

  const v = versionOf(candidate);
  if (v === 0) throw Object.assign(new Error('BACKUP_UNKNOWN_SCHEMA'), { code: 'BACKUP_UNKNOWN_SCHEMA' });
  if (v > LATEST_VERSION) throw Object.assign(new Error('BACKUP_VERSION_NEWER'), { code: 'BACKUP_VERSION_NEWER' });

  // 低版本备份：在候选库副本上就地升级；失败只丢弃候选库，原库不受影响
  let upgradedFrom = null;
  if (v < LATEST_VERSION) {
    try {
      await migrateTo(LATEST_VERSION, candidate);
    } catch (e) {
      throw Object.assign(new Error(`BACKUP_MIGRATION_FAILED: ${e.message}`), { code: 'BACKUP_MIGRATION_FAILED' });
    }
    if (!integrityOk(candidate)) throw Object.assign(new Error('BACKUP_INTEGRITY'), { code: 'BACKUP_INTEGRITY' });
    upgradedFrom = v;
  }

  const toCommit = upgradedFrom === null ? snapshot : candidate.export();
  await slots.commit(toCommit, { schemaVersion: LATEST_VERSION });
  db = candidate;
  loadMirror();
  return { header, counts: counts(), upgradedFrom };
}
