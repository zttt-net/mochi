// 新账本的预置账户与分类（V2）。
//
// 设计原则：
//   * 只覆盖高频场景：4 个常见资金渠道 + 8 个一级分类（其中 4 个带二级）+ 2 个收入分类；
//     一级下拉一眼看得完，二级只在餐饮/交通/购物/居家这些确实需要细分的地方出现。
//   * 名称是**用户数据**，不是 UI 文案：按创建账本时的界面语言生成一次，之后不随语言切换改变，
//     和「用户自己改名」的行为一致。中英两套都放在这里，便于单测逐项对齐。
//   * 全部是普通记录，没有任何「系统内置 / 只读」标记，用户可以像自己新建的一样改名、删除。
//   * 期初余额一律 0，不虚构数字。
//   * 幂等靠 app_meta 的 defaults.v1 标记；已有数据的库只补标记、绝不写入。
//
// 结构约束沿用 schema：分类最多两级（parent_id 自引用）、direction ∈ IN/OUT/BOTH、
// 账户 type ∈ BANK/CASH/PLATFORM。固定 id 只在「空库」时使用，不同账本是不同 SQLite 库，不会冲突。

export const DEFAULTS_VERSION = 'v1';
export const DEFAULTS_META_KEY = `defaults.${DEFAULTS_VERSION}`;

const A = (id, zh, en, type) => ({ id, zh, en, type });
const C = (id, zh, en, direction, parent = null) => ({ id, zh, en, direction, parent });

export const DEFAULT_ACCOUNTS = [
  A('def_acc_cash', '现金', 'Cash', 'CASH'),
  A('def_acc_bank', '银行卡', 'Bank card', 'BANK'),
  A('def_acc_alipay', '支付宝', 'Alipay', 'PLATFORM'),
  A('def_acc_wechat', '微信钱包', 'WeChat Wallet', 'PLATFORM'),
];

// 顺序即 sort_no：一级在前、二级紧随其父，下拉里顺序稳定
export const DEFAULT_CATEGORIES = [
  C('def_cat_food', '餐饮', 'Dining', 'OUT'),
  C('def_cat_takeout', '外卖', 'Takeout', 'OUT', 'def_cat_food'),
  C('def_cat_grocery', '买菜', 'Groceries', 'OUT', 'def_cat_food'),
  C('def_cat_traffic', '交通', 'Transport', 'OUT'),
  C('def_cat_transit', '公共交通', 'Public transit', 'OUT', 'def_cat_traffic'),
  C('def_cat_taxi', '打车', 'Taxi', 'OUT', 'def_cat_traffic'),
  C('def_cat_shop', '购物', 'Shopping', 'OUT'),
  C('def_cat_daily', '日用品', 'Daily necessities', 'OUT', 'def_cat_shop'),
  C('def_cat_home', '居家', 'Housing', 'OUT'),
  C('def_cat_rent', '房租', 'Rent', 'OUT', 'def_cat_home'),
  C('def_cat_fun', '娱乐', 'Entertainment', 'OUT'),
  C('def_cat_other_out', '其他支出', 'Other expense', 'OUT'),
  C('def_cat_salary', '工资', 'Salary', 'IN'),
  C('def_cat_other_in', '其他收入', 'Other income', 'IN'),
];

/** 取指定语言的默认数据（未支持的语言回落中文） */
export function defaultData(lang = 'zh') {
  const key = lang === 'en' ? 'en' : 'zh';
  return {
    accounts: DEFAULT_ACCOUNTS.map((a) => ({ id: a.id, name: a[key], type: a.type })),
    categories: DEFAULT_CATEGORIES.map((c) => ({
      id: c.id, name: c[key], direction: c.direction, parent: c.parent,
    })),
  };
}

const scalar = (database, sql, params = []) => {
  const st = database.prepare(sql);
  try { st.bind(params); return st.step() ? st.getAsObject() : null; } finally { st.free(); }
};

/**
 * 在空库里播种默认账户与分类。可安全重复调用：
 *   - 已有 defaults.v1 标记 → 直接返回，不动任何数据
 *   - 库里已有账户或分类 → 只补标记，不写入（保护已有数据）
 *   - 否则在一个事务里插入全部记录并写标记
 *
 * @param {object} database sql.js Database（已建好 schema）
 * @param {{now?:string, lang?:string}} [opts]
 * @returns {{seeded:boolean, reason:string, accounts:number, categories:number, lang:string}}
 */
export function seedDefaults(database, { now = new Date().toISOString(), lang = 'zh' } = {}) {
  const language = lang === 'en' ? 'en' : 'zh';
  const mark = scalar(database, 'SELECT value FROM app_meta WHERE key=?', [DEFAULTS_META_KEY]);
  if (mark) return { seeded: false, reason: 'ALREADY_MARKED', accounts: 0, categories: 0, lang: language };

  const accCount = Number(scalar(database, 'SELECT COUNT(*) AS n FROM account')?.n ?? 0);
  const catCount = Number(scalar(database, 'SELECT COUNT(*) AS n FROM category')?.n ?? 0);
  if (accCount > 0 || catCount > 0) {
    database.run('INSERT OR IGNORE INTO app_meta(key,value) VALUES(?,?)', [DEFAULTS_META_KEY, 'skipped:existing-data']);
    return { seeded: false, reason: 'EXISTING_DATA', accounts: accCount, categories: catCount, lang: language };
  }

  const data = defaultData(language);
  database.run('BEGIN');
  try {
    data.accounts.forEach((a, i) => {
      database.run(
        `INSERT INTO account(id,name,type,currency_code,opening_balance_cents,sort_no,is_active,owner_id,created_at_utc,updated_at_utc)
         VALUES(?,?,?,'CNY',0,?,1,'local',?,?)`,
        [a.id, a.name, a.type, i, now, now],
      );
    });
    data.categories.forEach((c, i) => {
      database.run(
        `INSERT INTO category(id,name,parent_id,direction,sort_no,is_active,owner_id,created_at_utc,updated_at_utc)
         VALUES(?,?,?,?,?,1,'local',?,?)`,
        [c.id, c.name, c.parent, c.direction, i, now, now],
      );
    });
    database.run('INSERT INTO app_meta(key,value) VALUES(?,?)', [DEFAULTS_META_KEY, JSON.stringify({ lang: language, at: now })]);
    database.run('COMMIT');
  } catch (e) {
    try { database.run('ROLLBACK'); } catch { /* 事务可能已结束 */ }
    throw e;
  }
  return { seeded: true, reason: 'FRESH', accounts: data.accounts.length, categories: data.categories.length, lang: language };
}
