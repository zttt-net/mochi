// M1 预览版仓储：A/B 双槽快照存 localStorage。
// 说明：这是 UI 预览适配器；M1 收尾会替换为 SQL.js + IndexedDB 驱动，接口保持不变。
import { SlotStore } from '../src/db/slots.mjs';
import { parseYuanToCents, addCents } from '../src/domain/money.mjs';
import { localDateKey, toUtcIso, monthKey } from '../src/domain/time.mjs';

const PREFIX = 'bl.';
const storage = {
  getItem: (k) => localStorage.getItem(PREFIX + k),
  setItem: (k, v) => localStorage.setItem(PREFIX + k, v),
  removeItem: (k) => localStorage.removeItem(PREFIX + k),
};
const slots = new SlotStore(storage, { schemaVersion: 1 });
const TZ = 'Asia/Shanghai';

const uid = () => (crypto.randomUUID ? crypto.randomUUID() : `id-${Date.now()}-${Math.random().toString(16).slice(2)}`);
const nowIso = () => toUtcIso(new Date());

function emptyState() {
  return { schemaVersion: 1, accounts: [], categories: [], txns: [], opLog: [] };
}

function seed() {
  const s = emptyState();
  const mk = (name, type, opening) => ({
    id: uid(), name, type, currency_code: 'CNY', opening_balance_cents: opening,
    sort_no: 0, is_active: 1, deleted_at: null, created_at_utc: nowIso(), updated_at_utc: nowIso(),
  });
  s.accounts = [mk('现金', 'CASH', 0), mk('招商银行', 'BANK', 100000)];

  const cat = (name, direction, parentId = null) => ({
    id: uid(), name, parent_id: parentId, direction, sort_no: 0, is_active: 1,
    deleted_at: null, created_at_utc: nowIso(), updated_at_utc: nowIso(),
  });
  const dining = cat('餐饮', 'OUT');
  const lunch = cat('午餐', 'OUT', dining.id);
  s.categories = [dining, lunch, cat('交通', 'OUT'), cat('购物', 'OUT'), cat('工资', 'IN')];

  const today = new Date();
  const day = (offset) => new Date(today.getFullYear(), today.getMonth(), Math.max(1, today.getDate() - offset), 12, 0, 0);
  const txn = (type, cents, from, to, catId, note, date) => ({
    id: uid(), type, amount_cents: cents,
    from_account_id: from, to_account_id: to, category_id: catId,
    occurred_at_utc: toUtcIso(date), txn_date: localDateKey(date, TZ), tz_id: TZ, tz_offset_minutes: 480,
    note, payee: '', currency_code: 'CNY', status: 'CONFIRMED', deleted_at: null,
    created_at_utc: nowIso(), updated_at_utc: nowIso(),
  });
  s.txns = [
    txn('EXPENSE', 3250, s.accounts[0].id, null, lunch.id, '公司楼下', day(0)),
    txn('EXPENSE', 400, s.accounts[0].id, null, s.categories[2].id, '地铁', day(1)),
    txn('INCOME', 1200000, null, s.accounts[1].id, s.categories[4].id, '月薪', day(3)),
    txn('TRANSFER', 50000, s.accounts[1].id, s.accounts[0].id, null, '取现', day(4)),
    txn('EXPENSE', 12800, s.accounts[1].id, null, s.categories[3].id, '日用品', day(6)),
  ];
  return s;
}

export function loadState() {
  try {
    return JSON.parse(slots.read().data);
  } catch {
    const s = seed();
    slots.commit(JSON.stringify(s));
    return s;
  }
}

export function saveState(state) {
  slots.commit(JSON.stringify(state));
  return state;
}

export function resetDemo() {
  const s = seed();
  saveState(s);
  return s;
}

const live = (x) => !x.deleted_at;
const byName = (a, b) => a.name.localeCompare(b.name, 'zh');

export function accounts(state, { includeDeleted = false } = {}) {
  return state.accounts.filter((x) => includeDeleted || live(x)).sort(byName);
}

export function categories(state, { includeDeleted = false } = {}) {
  return state.categories.filter((x) => includeDeleted || live(x));
}

export function accountName(state, id) {
  return state.accounts.find((a) => a.id === id)?.name ?? '—';
}

export function categoryName(state, id) {
  if (!id) return '';
  const c = state.categories.find((x) => x.id === id);
  if (!c) return '';
  if (!c.parent_id) return c.name;
  const p = state.categories.find((x) => x.id === c.parent_id);
  return p ? `${p.name} / ${c.name}` : c.name;
}

export function createAccount(state, { name, type = 'CASH', opening = '0' }) {
  const n = String(name || '').trim();
  if (!n) throw new Error('NAME_REQUIRED');
  if (!['BANK', 'CASH', 'PLATFORM'].includes(type)) throw new Error('ACCOUNT_TYPE_INVALID');
  const cents = parseYuanToCents(opening || '0', { allowNegative: true });
  state.accounts.push({
    id: uid(), name: n, type, currency_code: 'CNY', opening_balance_cents: cents,
    sort_no: 0, is_active: 1, deleted_at: null, created_at_utc: nowIso(), updated_at_utc: nowIso(),
  });
  return saveState(state);
}

export function removeAccount(state, id) {
  const a = state.accounts.find((x) => x.id === id);
  if (!a) return state;
  a.deleted_at = nowIso();
  a.updated_at_utc = nowIso();
  return saveState(state);
}

export function createCategory(state, { name, parentId = null, direction = 'OUT' }) {
  const n = String(name || '').trim();
  if (!n) throw new Error('NAME_REQUIRED');
  if (!['IN', 'OUT', 'BOTH'].includes(direction)) throw new Error('CATEGORY_DIRECTION_INVALID');
  if (parentId) {
    const p = state.categories.find((x) => x.id === parentId);
    if (!p) throw new Error('PARENT_NOT_FOUND');
    if (p.parent_id) throw new Error('CATEGORY_DEPTH_MAX_2');
  }
  state.categories.push({
    id: uid(), name: n, parent_id: parentId, direction, sort_no: 0, is_active: 1,
    deleted_at: null, created_at_utc: nowIso(), updated_at_utc: nowIso(),
  });
  return saveState(state);
}

export function removeCategory(state, id) {
  const c = state.categories.find((x) => x.id === id);
  if (!c) return state;
  if (state.categories.some((x) => x.parent_id === id && !x.deleted_at)) throw new Error('CATEGORY_HAS_CHILDREN');
  c.deleted_at = nowIso();
  c.updated_at_utc = nowIso();
  return saveState(state);
}

export function createTxn(state, input) {
  const type = input.type;
  if (!['EXPENSE', 'INCOME', 'TRANSFER'].includes(type)) throw new Error('TXN_TYPE_INVALID');
  const cents = parseYuanToCents(input.amount);
  if (cents <= 0) throw new Error('AMOUNT_MUST_BE_POSITIVE');

  const date = input.date ? new Date(`${input.date}T12:00:00`) : new Date();
  if (Number.isNaN(date.getTime())) throw new Error('DATE_INVALID');

  const row = {
    id: uid(), type, amount_cents: cents,
    from_account_id: null, to_account_id: null, category_id: null,
    occurred_at_utc: toUtcIso(date), txn_date: localDateKey(date, TZ), tz_id: TZ, tz_offset_minutes: 480,
    note: String(input.note || '').slice(0, 200), payee: String(input.payee || '').slice(0, 100),
    currency_code: 'CNY', status: 'CONFIRMED', deleted_at: null,
    created_at_utc: nowIso(), updated_at_utc: nowIso(),
  };

  if (type === 'EXPENSE') {
    if (!input.fromAccountId) throw new Error('ACCOUNT_REQUIRED');
    if (input.toAccountId) throw new Error('EXPENSE_MUST_NOT_HAVE_TO');
    row.from_account_id = input.fromAccountId;
    row.category_id = input.categoryId || null;
  } else if (type === 'INCOME') {
    if (!input.toAccountId) throw new Error('ACCOUNT_REQUIRED');
    if (input.fromAccountId) throw new Error('INCOME_MUST_NOT_HAVE_FROM');
    row.to_account_id = input.toAccountId;
    row.category_id = input.categoryId || null;
  } else {
    if (!input.fromAccountId || !input.toAccountId) throw new Error('TRANSFER_ACCOUNTS_REQUIRED');
    if (input.fromAccountId === input.toAccountId) throw new Error('TRANSFER_SAME_ACCOUNT');
    row.from_account_id = input.fromAccountId;
    row.to_account_id = input.toAccountId;
  }

  state.txns.push(row);
  state.opLog.push({
    id: uid(), entity: 'txn', entity_id: row.id, action: 'CREATE',
    masked_summary: type, // 只记类型，不记金额与备注
    created_at_utc: nowIso(),
  });
  return saveState(state);
}

export function deleteTxn(state, id) {
  const t = state.txns.find((x) => x.id === id);
  if (!t || t.deleted_at) return state;
  t.deleted_at = nowIso();
  t.updated_at_utc = nowIso();
  state.opLog.push({ id: uid(), entity: 'txn', entity_id: id, action: 'DELETE', masked_summary: t.type, created_at_utc: nowIso() });
  return saveState(state);
}

export function listTxns(state, { month, accountId, categoryId, q, includeDeleted = false } = {}) {
  const key = String(q || '').trim().toLowerCase();
  return state.txns
    .filter((t) => includeDeleted || live(t))
    .filter((t) => (month ? t.txn_date.startsWith(month) : true))
    .filter((t) => (accountId ? t.from_account_id === accountId || t.to_account_id === accountId : true))
    .filter((t) => (categoryId ? t.category_id === categoryId : true))
    .filter((t) => {
      if (!key) return true;
      const hay = [t.note, t.payee, categoryName(state, t.category_id), accountName(state, t.from_account_id), accountName(state, t.to_account_id)]
        .join(' ').toLowerCase();
      return hay.includes(key);
    })
    .sort((a, b) => (a.txn_date === b.txn_date ? b.created_at_utc.localeCompare(a.created_at_utc) : b.txn_date.localeCompare(a.txn_date)));
}

export function accountBalance(state, id) {
  const a = state.accounts.find((x) => x.id === id);
  if (!a) return 0;
  const parts = [a.opening_balance_cents];
  for (const t of state.txns) {
    if (!live(t)) continue;
    if (t.type === 'INCOME' && t.to_account_id === id) parts.push(t.amount_cents);
    if (t.type === 'EXPENSE' && t.from_account_id === id) parts.push(-t.amount_cents);
    if (t.type === 'TRANSFER') {
      if (t.from_account_id === id) parts.push(-t.amount_cents);
      if (t.to_account_id === id) parts.push(t.amount_cents);
    }
  }
  return addCents(...parts);
}

export function monthlyStats(state, month) {
  let income = 0;
  let expense = 0;
  const byCat = new Map();
  for (const t of state.txns) {
    if (!live(t) || !t.txn_date.startsWith(month)) continue;
    if (t.type === 'INCOME') income = addCents(income, t.amount_cents);
    if (t.type === 'EXPENSE') {
      expense = addCents(expense, t.amount_cents);
      const k = t.category_id || '__none__';
      byCat.set(k, addCents(byCat.get(k) || 0, t.amount_cents));
    }
  }
  return { income, expense, balance: income - expense, byCategory: [...byCat.entries()].sort((a, b) => b[1] - a[1]) };
}

export function currentMonth() {
  return monthKey(localDateKey(new Date(), TZ));
}
