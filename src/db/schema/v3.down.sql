-- ============================================================
-- v3 降级：移除 REFUND 类型与 refund_of_txn_id，回到 v2 的 txn 结构
--
-- ⚠️ 这是**有损**降级，务必先读：
--   * REFUND 行无法在 v2 的 CHECK（type IN ('INCOME','EXPENSE','TRANSFER')）下存在，
--     直接重建会**丢掉这些行**。因此本脚本先把它们降级为 INCOME
--     （钱确实回到了账户，这是语义上最接近的保留方式），再重建表。
--     代价：退款不再从支出中冲减，会变成收入，储蓄率口径随之改变。
--   * refund_of_txn_id 会被丢弃，「退款 ↔ 原支出」的关联不可恢复。
--   * 生产环境回退请优先用「备份恢复」（migrateTo 在迁移前落到 IndexedDB 的
--     safety:pre-migrate-v<N> 安全快照），本脚本只是兜底路径。
-- ============================================================

-- 1. 先把退款降级为收入，保住行与金额
UPDATE txn SET type = 'INCOME', refund_of_txn_id = NULL WHERE type = 'REFUND';

-- 2. 重建回 v2 结构（三类型 + external_ref，无 refund_of_txn_id）
CREATE TABLE txn_v2 (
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
  external_ref      TEXT,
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

INSERT INTO txn_v2 (
  id, type, amount_cents, from_account_id, to_account_id, category_id,
  occurred_at_utc, txn_date, tz_id, tz_offset_minutes, note, payee, currency_code,
  import_batch_id, import_hash, idempotency_key, status, void_reason,
  owner_id, household_id, member_id, external_ref,
  created_at_utc, updated_at_utc, deleted_at
)
SELECT
  id, type, amount_cents, from_account_id, to_account_id, category_id,
  occurred_at_utc, txn_date, tz_id, tz_offset_minutes, note, payee, currency_code,
  import_batch_id, import_hash, idempotency_key, status, void_reason,
  owner_id, household_id, member_id, external_ref,
  created_at_utc, updated_at_utc, deleted_at
FROM txn;

DROP TABLE txn;

ALTER TABLE txn_v2 RENAME TO txn;

-- 3. 重建 v1 + v2 的索引（不含 idx_txn_refund_of）
CREATE INDEX IF NOT EXISTS idx_txn_occurred  ON txn(occurred_at_utc);
CREATE INDEX IF NOT EXISTS idx_txn_date      ON txn(txn_date);
CREATE INDEX IF NOT EXISTS idx_txn_from      ON txn(from_account_id);
CREATE INDEX IF NOT EXISTS idx_txn_to        ON txn(to_account_id);
CREATE INDEX IF NOT EXISTS idx_txn_category  ON txn(category_id);
CREATE INDEX IF NOT EXISTS idx_txn_type      ON txn(type);
CREATE INDEX IF NOT EXISTS idx_txn_status    ON txn(status);
CREATE INDEX IF NOT EXISTS idx_txn_deleted   ON txn(deleted_at);
CREATE INDEX IF NOT EXISTS idx_txn_month_cat ON txn(txn_date, category_id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_txn_import_hash
  ON txn(import_hash) WHERE import_hash IS NOT NULL AND deleted_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_txn_idem
  ON txn(idempotency_key) WHERE idempotency_key IS NOT NULL AND deleted_at IS NULL;
