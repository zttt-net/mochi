-- ============================================================
-- 本地账务库 schema v1（个人/家庭离线记账）
-- 约定：
--   * 金额一律「整数分」：amount_cents / opening_balance_cents，缩放因子恒 100
--   * 时间戳 UTC ISO-8601（...Z）；txn_date 为本地日历日 YYYY-MM-DD
--   * 软删除唯一判据 deleted_at；status 仅表达业务状态（CONFIRMED/VOID）
--   * 转账为一条 txn 记录，含 from_account_id / to_account_id
-- ============================================================

CREATE TABLE IF NOT EXISTS schema_version (
  version        INTEGER PRIMARY KEY,
  description    TEXT    NOT NULL,
  up_sql         TEXT    NOT NULL,
  down_sql       TEXT    NOT NULL,
  applied_at_utc TEXT    NOT NULL,
  checksum       TEXT    NOT NULL
);

CREATE TABLE IF NOT EXISTS account (
  id                    TEXT PRIMARY KEY,
  name                  TEXT NOT NULL,
  type                  TEXT NOT NULL CHECK (type IN ('BANK','CASH','PLATFORM')),
  currency_code         TEXT NOT NULL DEFAULT 'CNY',
  opening_balance_cents INTEGER NOT NULL DEFAULT 0,
  sort_no               INTEGER NOT NULL DEFAULT 0,
  is_active             INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0,1)),
  owner_id              TEXT NOT NULL DEFAULT 'local',
  household_id          TEXT,
  member_id             TEXT,
  created_at_utc        TEXT NOT NULL,
  updated_at_utc        TEXT NOT NULL,
  deleted_at            TEXT
);
CREATE INDEX IF NOT EXISTS idx_account_active ON account(is_active, deleted_at);

CREATE TABLE IF NOT EXISTS category (
  id             TEXT PRIMARY KEY,
  name           TEXT NOT NULL,
  parent_id      TEXT REFERENCES category(id),
  direction      TEXT NOT NULL CHECK (direction IN ('IN','OUT','BOTH')),
  sort_no        INTEGER NOT NULL DEFAULT 0,
  is_active      INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0,1)),
  owner_id       TEXT NOT NULL DEFAULT 'local',
  household_id   TEXT,
  created_at_utc TEXT NOT NULL,
  updated_at_utc TEXT NOT NULL,
  deleted_at     TEXT
);
CREATE INDEX IF NOT EXISTS idx_category_parent ON category(parent_id, sort_no);

CREATE TABLE IF NOT EXISTS txn (
  id                TEXT PRIMARY KEY,
  type              TEXT NOT NULL CHECK (type IN ('INCOME','EXPENSE','TRANSFER')),
  amount_cents      INTEGER NOT NULL CHECK (amount_cents > 0),
  from_account_id   TEXT REFERENCES account(id),
  to_account_id     TEXT REFERENCES account(id),
  category_id       TEXT REFERENCES category(id),
  occurred_at_utc   TEXT NOT NULL,
  txn_date          TEXT NOT NULL,
  tz_id             TEXT NOT NULL DEFAULT 'Asia/Shanghai',
  tz_offset_minutes INTEGER NOT NULL DEFAULT 480,
  note              TEXT,
  payee             TEXT,
  currency_code     TEXT NOT NULL DEFAULT 'CNY',
  import_batch_id   TEXT,
  import_hash       TEXT,
  idempotency_key   TEXT,
  status            TEXT NOT NULL DEFAULT 'CONFIRMED' CHECK (status IN ('CONFIRMED','VOID')),
  void_reason       TEXT,
  owner_id          TEXT NOT NULL DEFAULT 'local',
  household_id      TEXT,
  member_id         TEXT,
  created_at_utc    TEXT NOT NULL,
  updated_at_utc    TEXT NOT NULL,
  deleted_at        TEXT,
  CHECK (
    (type = 'TRANSFER'
      AND from_account_id IS NOT NULL
      AND to_account_id IS NOT NULL
      AND from_account_id <> to_account_id
      AND category_id IS NULL)
    OR (type = 'EXPENSE'
      AND from_account_id IS NOT NULL
      AND to_account_id IS NULL)
    OR (type = 'INCOME'
      AND to_account_id IS NOT NULL
      AND from_account_id IS NULL)
  )
);
CREATE INDEX IF NOT EXISTS idx_txn_occurred ON txn(occurred_at_utc);
CREATE INDEX IF NOT EXISTS idx_txn_date ON txn(txn_date);
CREATE INDEX IF NOT EXISTS idx_txn_from ON txn(from_account_id);
CREATE INDEX IF NOT EXISTS idx_txn_to ON txn(to_account_id);
CREATE INDEX IF NOT EXISTS idx_txn_category ON txn(category_id);
CREATE INDEX IF NOT EXISTS idx_txn_type ON txn(type);
CREATE INDEX IF NOT EXISTS idx_txn_status ON txn(status);
CREATE INDEX IF NOT EXISTS idx_txn_deleted ON txn(deleted_at);
CREATE UNIQUE INDEX IF NOT EXISTS uq_txn_import_hash
  ON txn(import_hash) WHERE import_hash IS NOT NULL AND deleted_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_txn_idem
  ON txn(idempotency_key) WHERE idempotency_key IS NOT NULL AND deleted_at IS NULL;

CREATE TABLE IF NOT EXISTS import_batch (
  id                   TEXT PRIMARY KEY,
  batch_no             TEXT NOT NULL UNIQUE,
  source               TEXT NOT NULL CHECK (source IN ('ALIPAY','WECHAT','BANK')),
  kind                 TEXT NOT NULL DEFAULT 'txns',
  file_name            TEXT,
  encoding             TEXT,
  column_mapping_json  TEXT,
  fingerprint_rule_ver TEXT,
  total_rows           INTEGER NOT NULL DEFAULT 0,
  selected_rows        INTEGER NOT NULL DEFAULT 0,
  success              INTEGER NOT NULL DEFAULT 0,
  failed               INTEGER NOT NULL DEFAULT 0,
  skipped              INTEGER NOT NULL DEFAULT 0,
  duplicate            INTEGER NOT NULL DEFAULT 0,
  status               TEXT NOT NULL DEFAULT 'PREVIEW'
                        CHECK (status IN ('PREVIEW','PARTIAL','DONE','ROLLED_BACK')),
  options              TEXT,
  idempotency_key      TEXT,
  created_at_utc       TEXT NOT NULL,
  updated_at_utc       TEXT,
  undone_at_utc        TEXT,
  deleted_at           TEXT
);
CREATE INDEX IF NOT EXISTS idx_batch_status ON import_batch(status, created_at_utc);

CREATE TABLE IF NOT EXISTS import_row (
  id             TEXT PRIMARY KEY,
  batch_no       TEXT NOT NULL REFERENCES import_batch(batch_no) ON DELETE CASCADE,
  row_no         INTEGER NOT NULL,
  row_key        TEXT,
  summary        TEXT,
  payload        TEXT,
  status         TEXT NOT NULL DEFAULT 'PENDING'
                  CHECK (status IN ('PENDING','INVALID','DUP','IMPORTED','OK','FAIL','SKIP','UNDONE')),
  error_code     TEXT,
  message        TEXT,
  doc_id         TEXT,
  doc_no         TEXT,
  updated_at_utc TEXT,
  UNIQUE (batch_no, row_no)
);
CREATE INDEX IF NOT EXISTS idx_import_row_key ON import_row(row_key, status);
CREATE INDEX IF NOT EXISTS idx_import_row_batch ON import_row(batch_no, status);

CREATE TABLE IF NOT EXISTS import_log (
  id             TEXT PRIMARY KEY,
  batch_no       TEXT,
  level          TEXT NOT NULL,
  event          TEXT NOT NULL,
  masked_detail  TEXT,
  created_at_utc TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_import_log_batch ON import_log(batch_no, created_at_utc);

CREATE TABLE IF NOT EXISTS export_batch (
  id             TEXT PRIMARY KEY,
  batch_no       TEXT NOT NULL UNIQUE,
  scope_json     TEXT NOT NULL,
  format         TEXT NOT NULL CHECK (format IN ('CSV','XLSX')),
  row_count      INTEGER NOT NULL DEFAULT 0,
  file_ref       TEXT,
  created_at_utc TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS op_log (
  id             TEXT PRIMARY KEY,
  entity         TEXT NOT NULL,
  entity_id      TEXT,
  action         TEXT NOT NULL,
  masked_summary TEXT,
  prev_hash      TEXT,
  row_hash       TEXT NOT NULL,
  created_at_utc TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_oplog_time ON op_log(created_at_utc);

CREATE TABLE IF NOT EXISTS app_meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS device_lock (
  id                INTEGER PRIMARY KEY CHECK (id = 1),
  pin_hash          TEXT,
  biometric_enabled INTEGER NOT NULL DEFAULT 0 CHECK (biometric_enabled IN (0,1)),
  created_at_utc    TEXT NOT NULL,
  updated_at_utc    TEXT NOT NULL
);
