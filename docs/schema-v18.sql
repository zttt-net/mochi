-- 内部记账系统 · 数据库结构
-- 金额统一以「万分之一单位」的整数存储（SCALE=10000），汇率以「百万分之一」整数存储
-- 这样避免浮点误差，同时 SUM() 仍可正常聚合

PRAGMA journal_mode=WAL;

CREATE TABLE IF NOT EXISTS currency (
  code           TEXT PRIMARY KEY,
  name           TEXT NOT NULL,
  symbol         TEXT DEFAULT '',
  decimal_places INTEGER NOT NULL DEFAULT 2,
  is_base        INTEGER NOT NULL DEFAULT 0,
  is_active      INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS exchange_rate (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  currency_code TEXT NOT NULL REFERENCES currency(code),
  rate_date     TEXT NOT NULL,
  rate          INTEGER NOT NULL,
  source        TEXT DEFAULT 'MANUAL',
  created_at    TEXT DEFAULT (datetime('now','localtime')),
  UNIQUE(currency_code, rate_date)
);

CREATE TABLE IF NOT EXISTS partner_group (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  name       TEXT NOT NULL UNIQUE,
  sort_no    INTEGER DEFAULT 0,
  created_at TEXT DEFAULT (datetime('now','localtime'))
);

CREATE TABLE IF NOT EXISTS partner (
  id                   INTEGER PRIMARY KEY AUTOINCREMENT,
  code                 TEXT,
  name                 TEXT NOT NULL,
  group_id             INTEGER REFERENCES partner_group(id),
  partner_type         TEXT NOT NULL DEFAULT 'CUSTOMER',
  default_currency     TEXT DEFAULT 'CNY',
  default_credit_days  INTEGER DEFAULT 30,
  tax_no               TEXT,
  contact              TEXT,
  phone                TEXT,
  email                TEXT,
  address              TEXT,
  -- 开票信息（v14）：与工商注册地址/电话分开存，开票用抬头可与档案不同
  invoice_title        TEXT,
  invoice_tax_no       TEXT,
  invoice_bank         TEXT,
  invoice_account      TEXT,
  invoice_address      TEXT,
  invoice_phone        TEXT,
  is_active            INTEGER DEFAULT 1,
  import_batch         TEXT,
  created_at           TEXT DEFAULT (datetime('now','localtime'))
);

-- 往来单位的收付款银行账号（v14）：一个单位可登记多个，仅一个默认
CREATE TABLE IF NOT EXISTS partner_bank_account (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  partner_id    INTEGER NOT NULL REFERENCES partner(id) ON DELETE CASCADE,
  bank_name     TEXT,
  account_name  TEXT,
  account_no    TEXT NOT NULL,
  currency_code TEXT DEFAULT 'CNY',
  is_default    INTEGER DEFAULT 0,
  remark        TEXT,
  created_at    TEXT DEFAULT (datetime('now','localtime'))
);
CREATE INDEX IF NOT EXISTS idx_pba_partner ON partner_bank_account(partner_id);

CREATE TABLE IF NOT EXISTS account (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  name            TEXT NOT NULL,
  account_type    TEXT NOT NULL DEFAULT 'BANK',
  currency_code   TEXT NOT NULL DEFAULT 'CNY',
  bank_name       TEXT,
  account_no      TEXT,
  bank_address    TEXT,
  contact         TEXT,
  phone           TEXT,
  opening_balance INTEGER DEFAULT 0,
  is_active       INTEGER DEFAULT 1
);

CREATE TABLE IF NOT EXISTS category (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  name      TEXT NOT NULL,
  direction TEXT NOT NULL DEFAULT 'BOTH',
  parent_id INTEGER,
  sort_no   INTEGER DEFAULT 0,
  is_active INTEGER DEFAULT 1
);

CREATE TABLE IF NOT EXISTS ar_ap_doc (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  doc_no        TEXT NOT NULL UNIQUE,
  direction     TEXT NOT NULL CHECK(direction IN ('AR','AP')),
  partner_id    INTEGER NOT NULL REFERENCES partner(id),
  doc_date      TEXT NOT NULL,
  due_date      TEXT,
  currency_code TEXT NOT NULL,
  amount_orig   INTEGER NOT NULL,
  rate          INTEGER NOT NULL,
  amount_base   INTEGER NOT NULL,
  settled_orig  INTEGER DEFAULT 0,
  settled_base  INTEGER DEFAULT 0,
  invoiced_orig INTEGER DEFAULT 0,
  doc_status    TEXT NOT NULL DEFAULT 'DRAFT',
  invoice_status TEXT NOT NULL DEFAULT 'NONE',
  is_opening    INTEGER DEFAULT 0,
  category_id   INTEGER,
  category_name TEXT,                 -- v18：入账时的类别名称快照（改名不改历史）
  remark        TEXT,
  settlement_no TEXT,                 -- v14：客户/供应商的结算单号（外部单据号）
  idempotency_key TEXT,               -- v16：提交幂等键（防重复建单）
  created_by    TEXT,
  creator_user_id INTEGER,             -- v15：稳定用户 ID，供双人复核和审计判断
  created_at    TEXT DEFAULT (datetime('now','localtime')),
  updated_at    TEXT,
  confirmed_at  TEXT,
  void_reason   TEXT
);

CREATE TABLE IF NOT EXISTS cash_txn (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  doc_no         TEXT NOT NULL UNIQUE,
  txn_type       TEXT NOT NULL,
  partner_id     INTEGER,
  account_id     INTEGER NOT NULL REFERENCES account(id),
  to_account_id  INTEGER,
  txn_date       TEXT NOT NULL,
  currency_code  TEXT NOT NULL,
  amount_orig    INTEGER NOT NULL,
  rate           INTEGER NOT NULL,
  amount_base    INTEGER NOT NULL,
  allocated_orig INTEGER DEFAULT 0,
  category_id    INTEGER,
  category_name  TEXT,                 -- v18：入账时的类别名称快照
  status         TEXT NOT NULL DEFAULT 'CONFIRMED',
  fx_diff_base   INTEGER DEFAULT 0,
  remark         TEXT,
  payer_bank_account TEXT,            -- v14：付款方银行账户（付款登记时填写）
  idempotency_key TEXT,               -- v16：提交幂等键（防重复登记）
  attachment_url TEXT,
  import_hash    TEXT,
  import_batch   TEXT,
  created_by     TEXT,
  creator_user_id INTEGER,              -- v15：稳定用户 ID
  created_at     TEXT DEFAULT (datetime('now','localtime'))
);

CREATE TABLE IF NOT EXISTS allocation (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  txn_id         INTEGER NOT NULL REFERENCES cash_txn(id) ON DELETE CASCADE,
  doc_id         INTEGER NOT NULL REFERENCES ar_ap_doc(id),
  direction      TEXT NOT NULL,
  amount_orig    INTEGER NOT NULL,   -- 核销金额（单据币种）
  txn_amount_orig INTEGER NOT NULL,  -- 消耗的收付款金额（收付款币种）
  rate_txn       INTEGER NOT NULL,   -- 实际结算汇率（本位币/单据币种）
  rate_doc       INTEGER NOT NULL,
  amount_base    INTEGER NOT NULL,
  fx_diff_base   INTEGER DEFAULT 0,
  created_at     TEXT DEFAULT (datetime('now','localtime'))
);

CREATE TABLE IF NOT EXISTS invoice (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  invoice_no      TEXT NOT NULL,
  invoice_type    TEXT NOT NULL CHECK(invoice_type IN ('OUTPUT','INPUT')),
  partner_id      INTEGER NOT NULL REFERENCES partner(id),
  invoice_date    TEXT NOT NULL,
  currency_code   TEXT NOT NULL,
  amount_orig     INTEGER NOT NULL,
  rate            INTEGER NOT NULL,
  amount_base     INTEGER NOT NULL,
  tax_amount_orig INTEGER DEFAULT 0,
  status          TEXT DEFAULT 'VALID',
  red_flush_of    INTEGER,
  attachment_url  TEXT,
  remark          TEXT,
  settlement_no   TEXT,               -- v14：结算单号（与应收应付同口径）
  idempotency_key TEXT,               -- v16：提交幂等键（防重复登记）
  import_batch    TEXT,
  created_at      TEXT DEFAULT (datetime('now','localtime'))
);

CREATE TABLE IF NOT EXISTS invoice_link (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  invoice_id  INTEGER NOT NULL REFERENCES invoice(id) ON DELETE CASCADE,
  doc_id      INTEGER NOT NULL REFERENCES ar_ap_doc(id),
  amount_orig INTEGER NOT NULL,
  created_at  TEXT DEFAULT (datetime('now','localtime'))
);

CREATE TABLE IF NOT EXISTS sys_config (
  key   TEXT PRIMARY KEY,
  value TEXT
);

CREATE INDEX IF NOT EXISTS idx_doc_status  ON ar_ap_doc(direction, doc_status, due_date);
CREATE INDEX IF NOT EXISTS idx_doc_partner ON ar_ap_doc(partner_id, currency_code);
CREATE INDEX IF NOT EXISTS idx_doc_date    ON ar_ap_doc(currency_code, doc_date);
-- settlement_no 的索引只在 v14 迁移里建：老库执行本脚本时该列尚未 ALTER 出来
CREATE INDEX IF NOT EXISTS idx_txn_date    ON cash_txn(txn_date);
CREATE INDEX IF NOT EXISTS idx_alloc_doc   ON allocation(doc_id);
CREATE INDEX IF NOT EXISTS idx_alloc_txn   ON allocation(txn_id);
CREATE INDEX IF NOT EXISTS idx_link_doc    ON invoice_link(doc_id);

-- 性能：常用过滤条件索引
CREATE INDEX IF NOT EXISTS idx_txn_status ON cash_txn(status);
CREATE INDEX IF NOT EXISTS idx_inv_status ON invoice(status);
CREATE INDEX IF NOT EXISTS idx_doc_pending ON ar_ap_doc(direction, settled_orig, invoiced_orig);

-- 兜底约束：即使业务层出现 bug，也不允许核销/开票金额超过单据金额。
-- 早期版本在这里放了 +100（0.01）容差的 trg_doc_settle_guard / trg_doc_invoice_guard，
-- 已在 v9 改为严格触发器，定义见文件末尾「v9 数据一致性守卫」段。

-- ---------------- v1.1 新增：用户、会话、附件、提醒 ----------------
CREATE TABLE IF NOT EXISTS app_user (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  login           TEXT NOT NULL UNIQUE,
  name            TEXT NOT NULL,
  pwd_hash        TEXT NOT NULL,
  role            TEXT NOT NULL DEFAULT 'CLERK' CHECK(role IN ('CLERK','APPROVER','ADMIN')),
  is_active       INTEGER NOT NULL DEFAULT 1,
  must_change_pwd INTEGER NOT NULL DEFAULT 0,
  email           TEXT,
  totp_secret     TEXT,
  totp_enabled    INTEGER NOT NULL DEFAULT 0,
  totp_confirmed_at TEXT,
  created_at      TEXT DEFAULT (datetime('now','localtime')),
  last_login_at   TEXT
);

CREATE TABLE IF NOT EXISTS user_session (
  token      TEXT PRIMARY KEY,
  user_id    INTEGER NOT NULL REFERENCES app_user(id) ON DELETE CASCADE,
  created_at TEXT DEFAULT (datetime('now','localtime')),
  expires_at TEXT NOT NULL,
  ip         TEXT
);

CREATE TABLE IF NOT EXISTS password_reset (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    INTEGER NOT NULL REFERENCES app_user(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TEXT NOT NULL,
  used_at    TEXT,
  ip         TEXT,
  created_at TEXT DEFAULT (datetime('now','localtime'))
);
CREATE INDEX IF NOT EXISTS idx_pwd_reset_user ON password_reset(user_id);
CREATE INDEX IF NOT EXISTS idx_pwd_reset_exp ON password_reset(expires_at);

CREATE TABLE IF NOT EXISTS login_challenge (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    INTEGER NOT NULL REFERENCES app_user(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TEXT NOT NULL,
  used_at    TEXT,
  ip         TEXT,
  created_at TEXT DEFAULT (datetime('now','localtime'))
);

CREATE TABLE IF NOT EXISTS totp_recovery (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    INTEGER NOT NULL REFERENCES app_user(id) ON DELETE CASCADE,
  code_hash  TEXT NOT NULL,
  used_at    TEXT,
  created_at TEXT DEFAULT (datetime('now','localtime'))
);
CREATE INDEX IF NOT EXISTS idx_totp_recovery_user ON totp_recovery(user_id);

-- TOTP 防重放：每个用户每个时间步只允许成功一次（同一验证码不能跨挑战复用）
CREATE TABLE IF NOT EXISTS totp_used (
  user_id  INTEGER NOT NULL REFERENCES app_user(id) ON DELETE CASCADE,
  step     INTEGER NOT NULL,
  used_at  TEXT DEFAULT (datetime('now','localtime')),
  PRIMARY KEY (user_id, step)
);
CREATE INDEX IF NOT EXISTS idx_challenge_exp ON login_challenge(expires_at);

CREATE TABLE IF NOT EXISTS auth_attempt (
  id  INTEGER PRIMARY KEY AUTOINCREMENT,
  key TEXT NOT NULL,
  at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_auth_attempt ON auth_attempt(key, at);

CREATE TABLE IF NOT EXISTS attachment (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  uuid        TEXT,
  biz_type    TEXT NOT NULL CHECK(biz_type IN ('INVOICE','DOC','TXN')),
  biz_id      INTEGER NOT NULL,
  filename    TEXT NOT NULL,
  stored_name TEXT NOT NULL,
  size        INTEGER NOT NULL,
  mime        TEXT,
  uploaded_by TEXT,
  created_at  TEXT DEFAULT (datetime('now','localtime'))
);

CREATE TABLE IF NOT EXISTS reminder_log (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  kind    TEXT NOT NULL,
  target  TEXT,
  sent_at TEXT DEFAULT (datetime('now','localtime')),
  result  TEXT,
  detail  TEXT
);

CREATE INDEX IF NOT EXISTS idx_session_user ON user_session(user_id);
CREATE INDEX IF NOT EXISTS idx_attach_biz   ON attachment(biz_type, biz_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_attach_uuid ON attachment(uuid);
CREATE INDEX IF NOT EXISTS idx_remind_time  ON reminder_log(sent_at);

-- 会计期间锁定：锁定的月份禁止补录/改单（C1）
CREATE TABLE IF NOT EXISTS period_lock (
  period    TEXT PRIMARY KEY,              -- YYYY-MM
  locked_at TEXT DEFAULT (datetime('now','localtime')),
  locked_by TEXT,
  note      TEXT
);

-- 基础资料变更申请（v13）：非管理员新增/删除往来单位、资金账户必须走审批。
-- 申请单与业务表分离：PENDING 期间目标记录尚未创建（create）或仍保持原状（delete），
-- 因此"待审核数据不可使用"由数据结构本身保证，不依赖前端隐藏。
CREATE TABLE IF NOT EXISTS master_request (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  kind          TEXT NOT NULL CHECK(kind IN ('partner','account')),
  action        TEXT NOT NULL CHECK(action IN ('create','delete')),
  target_id     INTEGER,                    -- delete 时指向原记录
  payload       TEXT,                       -- create 时的字段（JSON）
  summary       TEXT NOT NULL DEFAULT '',   -- 列表展示用：名称/账户
  reason        TEXT,                       -- 申请人说明
  status        TEXT NOT NULL DEFAULT 'PENDING'
                CHECK(status IN ('PENDING','APPROVED','REJECTED','CANCELLED')),
  created_by    TEXT NOT NULL,
  created_at    TEXT DEFAULT (datetime('now','localtime')),
  decided_by    TEXT,
  decided_at    TEXT,
  decision_note TEXT,
  result_id     INTEGER                     -- 通过后生成的 partner/account id
);
CREATE INDEX IF NOT EXISTS idx_mreq_status  ON master_request(status, kind);
CREATE INDEX IF NOT EXISTS idx_mreq_creator ON master_request(created_by, status);
CREATE INDEX IF NOT EXISTS idx_mreq_target  ON master_request(kind, target_id, status);

-- 破坏性操作日志（作废/反核销/删除附件/重置密码等），不是完整审计追踪
CREATE TABLE IF NOT EXISTS op_log (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  at        TEXT DEFAULT (datetime('now','localtime')),
  user_name TEXT,
  action    TEXT NOT NULL,
  biz_type  TEXT,
  biz_id    INTEGER,
  detail    TEXT,
  prev_hash TEXT,   -- v10：上一条的 hash，形成防篡改链
  hash      TEXT    -- v10：本条 hash = sha256(prev_hash|at|user|action|biz|detail)
);
CREATE INDEX IF NOT EXISTS idx_oplog_at ON op_log(at);

-- 审计日志只追加：哈希链能「检出」篡改，这两条触发器让应用层的改/删直接失败。
-- 注意：v10 迁移回填与保留期清理会临时 DROP 再重建（见 db.py）。
CREATE TRIGGER IF NOT EXISTS trg_oplog_no_update
BEFORE UPDATE ON op_log
BEGIN
  SELECT RAISE(ABORT, '审计日志不可修改');
END;

CREATE TRIGGER IF NOT EXISTS trg_oplog_no_delete
BEFORE DELETE ON op_log
BEGIN
  SELECT RAISE(ABORT, '审计日志不可删除');
END;

-- 银行流水导入去重：同一账户 + 日期 + 金额 + 对方 + 摘要 视为同一笔
CREATE INDEX IF NOT EXISTS idx_txn_hash ON cash_txn(import_hash);
CREATE INDEX IF NOT EXISTS idx_partner_group ON partner(group_id);

-- 导入批次：用于「撤销最近一次导入」
CREATE TABLE IF NOT EXISTS import_log (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  batch      TEXT NOT NULL UNIQUE,
  kind       TEXT NOT NULL,
  filename   TEXT,
  created    INTEGER DEFAULT 0,
  skipped    INTEGER DEFAULT 0,
  user_name  TEXT,
  created_at TEXT DEFAULT (datetime('now','localtime'))
);
CREATE INDEX IF NOT EXISTS idx_txn_batch ON cash_txn(import_batch);
CREATE INDEX IF NOT EXISTS idx_inv_batch ON invoice(import_batch);

-- ---------------- v16：提交幂等键 + 导出批次 ----------------
-- 注意：幂等键的唯一索引必须放在 db.migrate() 的 v16 段里创建。
-- 老库启动时 schema.sql 先于 migrate 执行，此处引用新列会报 no such column。
-- 幂等键只对显式传入的请求生效（导入/演示数据为 NULL，不参与唯一约束）

-- 导出批次：记录谁在何时按什么条件导出了多少数据；文件落在账套目录 exports/
CREATE TABLE IF NOT EXISTS export_batch (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  batch_no    TEXT NOT NULL UNIQUE,
  kind        TEXT NOT NULL,
  user_name   TEXT,
  created_at  TEXT DEFAULT (datetime('now','localtime')),
  filters     TEXT,
  row_count   INTEGER DEFAULT 0,
  total_amount INTEGER DEFAULT 0,
  status      TEXT DEFAULT 'DONE',
  error       TEXT,
  file_name   TEXT,
  file_size   INTEGER DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_export_batch_time ON export_batch(kind, created_at);

-- ---------------- v9 数据一致性守卫（严格，无容差） ----------------
-- 与 db.py 的 apply_guards() 保持一致：老库升级由 migrate() 补齐；本文件负责新库。
-- 老版本的两个 +100 容差触发器必须先 DROP，否则同名 CREATE IF NOT EXISTS 不会替换。
DROP TRIGGER IF EXISTS trg_doc_settle_guard;
DROP TRIGGER IF EXISTS trg_doc_invoice_guard;

-- 应收应付：金额必须为正；已结算/已开票非负且不得超过单据金额
CREATE TRIGGER IF NOT EXISTS trg_arap_doc_guard_insert
BEFORE INSERT ON ar_ap_doc
BEGIN
  SELECT RAISE(ABORT, 'ar_ap_doc.amount_orig must be positive')
    WHERE NEW.amount_orig <= 0;
  SELECT RAISE(ABORT, 'ar_ap_doc.settled_orig out of range')
    WHERE NEW.settled_orig < 0 OR NEW.settled_orig > NEW.amount_orig;
  SELECT RAISE(ABORT, 'ar_ap_doc.invoiced_orig out of range')
    WHERE NEW.invoiced_orig < 0 OR NEW.invoiced_orig > NEW.amount_orig;
END;

CREATE TRIGGER IF NOT EXISTS trg_arap_doc_guard_update
BEFORE UPDATE OF amount_orig, settled_orig, invoiced_orig ON ar_ap_doc
BEGIN
  SELECT RAISE(ABORT, 'ar_ap_doc.amount_orig must be positive')
    WHERE NEW.amount_orig <= 0;
  SELECT RAISE(ABORT, 'ar_ap_doc.settled_orig out of range')
    WHERE NEW.settled_orig < 0 OR NEW.settled_orig > NEW.amount_orig;
  SELECT RAISE(ABORT, 'ar_ap_doc.invoiced_orig out of range')
    WHERE NEW.invoiced_orig < 0 OR NEW.invoiced_orig > NEW.amount_orig;
END;

-- 发票：金额必须为正
CREATE TRIGGER IF NOT EXISTS trg_invoice_guard_insert
BEFORE INSERT ON invoice
BEGIN
  SELECT RAISE(ABORT, 'invoice.amount_orig must be positive')
    WHERE NEW.amount_orig <= 0;
END;

CREATE TRIGGER IF NOT EXISTS trg_invoice_guard_update
BEFORE UPDATE OF amount_orig ON invoice
BEGIN
  SELECT RAISE(ABORT, 'invoice.amount_orig must be positive')
    WHERE NEW.amount_orig <= 0;
END;

-- 收付款：金额不得为 0；负值只允许 OTHER；partner_id 非空时必须存在
CREATE TRIGGER IF NOT EXISTS trg_cash_txn_guard_insert
BEFORE INSERT ON cash_txn
BEGIN
  SELECT RAISE(ABORT, 'cash_txn.amount_orig must not be zero')
    WHERE NEW.amount_orig = 0;
  SELECT RAISE(ABORT, 'cash_txn negative amount only allowed for OTHER')
    WHERE NEW.amount_orig < 0 AND NEW.txn_type <> 'OTHER';
  SELECT RAISE(ABORT, 'cash_txn.partner_id not found')
    WHERE NEW.partner_id IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM partner WHERE id = NEW.partner_id);
END;

CREATE TRIGGER IF NOT EXISTS trg_cash_txn_guard_update
BEFORE UPDATE OF amount_orig, txn_type, partner_id ON cash_txn
BEGIN
  SELECT RAISE(ABORT, 'cash_txn.amount_orig must not be zero')
    WHERE NEW.amount_orig = 0;
  SELECT RAISE(ABORT, 'cash_txn negative amount only allowed for OTHER')
    WHERE NEW.amount_orig < 0 AND NEW.txn_type <> 'OTHER';
  SELECT RAISE(ABORT, 'cash_txn.partner_id not found')
    WHERE NEW.partner_id IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM partner WHERE id = NEW.partner_id);
END;

-- ---------------- v17：批量导入批次/行 + 发票关联审计 ----------------
-- 导入批次：一次上传解析生成一个批次，提交时按行回执，可重复查询与重试。
CREATE TABLE IF NOT EXISTS import_batch (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  batch_no        TEXT NOT NULL UNIQUE,
  kind            TEXT NOT NULL,                 -- docs / txns
  filename        TEXT,
  user_name       TEXT,
  total_rows      INTEGER DEFAULT 0,
  selected_rows   INTEGER DEFAULT 0,
  success         INTEGER DEFAULT 0,
  failed          INTEGER DEFAULT 0,
  skipped         INTEGER DEFAULT 0,
  duplicate       INTEGER DEFAULT 0,
  status          TEXT DEFAULT 'PREVIEW',        -- PREVIEW / PARTIAL / DONE
  options         TEXT,                          -- JSON：auto_create / confirm
  idempotency_key TEXT,
  created_at      TEXT DEFAULT (datetime('now','localtime')),
  updated_at      TEXT
);
CREATE INDEX IF NOT EXISTS idx_import_batch_time ON import_batch(created_at);

-- 导入行：payload 保存归一化后的字段，重试/审计不依赖原始文件。
CREATE TABLE IF NOT EXISTS import_row (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  batch_no    TEXT NOT NULL,
  row_no      INTEGER NOT NULL,                  -- 源文件行号（含表头，从 2 开始）
  row_key     TEXT,                              -- 业务键指纹，用于跨批次判重
  summary     TEXT,
  payload     TEXT,
  status      TEXT DEFAULT 'PENDING',            -- PENDING/INVALID/DUP/IMPORTED/OK/FAIL/SKIP
  error       TEXT,
  doc_id      INTEGER,
  doc_no      TEXT,
  updated_at  TEXT,
  UNIQUE(batch_no, row_no)
);
CREATE INDEX IF NOT EXISTS idx_import_row_key ON import_row(row_key, status);
CREATE INDEX IF NOT EXISTS idx_import_row_batch ON import_row(batch_no, status);

-- 发票关联审计：LINK / UNLINK 双向留痕，解除后仍可查原因与操作人。
CREATE TABLE IF NOT EXISTS invoice_link_log (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  link_id     INTEGER,
  invoice_id  INTEGER NOT NULL,
  doc_id      INTEGER NOT NULL,
  action      TEXT NOT NULL,                     -- LINK / UNLINK
  amount_orig INTEGER,
  method      TEXT,                              -- RECOMMEND / MANUAL
  user_name   TEXT,
  reason      TEXT,
  detail      TEXT,
  created_at  TEXT DEFAULT (datetime('now','localtime'))
);
CREATE INDEX IF NOT EXISTS idx_link_log_invoice ON invoice_link_log(invoice_id, created_at);
CREATE INDEX IF NOT EXISTS idx_link_log_doc ON invoice_link_log(doc_id, created_at);
