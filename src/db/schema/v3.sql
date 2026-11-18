-- ============================================================
-- v3：新增 REFUND（退款）类型 + 可选的原支出关联
--
-- 为什么必须整表重建：SQLite 不支持 ALTER TABLE 修改 CHECK 约束，
-- 而 txn.type 的枚举与「方向 CHECK」都写在建表语句里（见 v1.sql:53 / 76-88）。
--
-- 口径（写死，勿改；与 docs/M8-ANALYSIS.md §1 一致）：
--   * REFUND 金额恒正（沿用 amount_cents > 0），方向由 to_account_id 表达 ——
--     钱回到该账户，因此 from_account_id 必须为 NULL。
--   * refund_of_txn_id 可空：为空表示账单没提供原支出凭证；非空时指向被退款的
--     原支出行，且只允许出现在 REFUND 行（不允许别的类型挂这个字段）。
--   * 退款不新建「退款」分类：category_id 沿用原支出的分类，统计时按分类冲减，
--     这样「餐饮 支出 45 − 退款 15 = 净 30」不需要额外映射表。
--   * 退款不计入收入（type='INCOME'），避免收入虚高、储蓄率失真。
--
-- 数据安全：本脚本只搬行、不改值；迁移前由 web/data.mjs 的 migrateTo() 先落一份
-- 备份快照（IndexedDB 的 safety:pre-migrate-v<N> 键，见 web/idb-slots.mjs putSafety），
-- 失败时磁盘上的旧槽不被覆盖。
-- ============================================================

CREATE TABLE txn_v3 (
  id                TEXT PRIMARY KEY,
  type              TEXT NOT NULL CHECK (type IN ('INCOME','EXPENSE','TRANSFER','REFUND')),
  amount_cents      INTEGER NOT NULL CHECK (amount_cents > 0),
  from_account_id   TEXT REFERENCES account(id),
  to_account_id     TEXT REFERENCES account(id),
  category_id       TEXT REFERENCES category(id),
  refund_of_txn_id  TEXT REFERENCES txn_v3(id),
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
  -- 方向约束：四种类型各自的 from/to/分类组合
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
    OR (type = 'REFUND'
      AND to_account_id IS NOT NULL
      AND from_account_id IS NULL)
  ),
  -- 只有退款能关联原支出；退款本身也可以不关联
  CHECK (refund_of_txn_id IS NULL OR type = 'REFUND'),
  -- 退款不能关联自己
  CHECK (refund_of_txn_id IS NULL OR refund_of_txn_id <> id)
);

INSERT INTO txn_v3 (
  id, type, amount_cents, from_account_id, to_account_id, category_id, refund_of_txn_id,
  occurred_at_utc, txn_date, tz_id, tz_offset_minutes, note, payee, currency_code,
  import_batch_id, import_hash, idempotency_key, status, void_reason,
  owner_id, household_id, member_id, external_ref,
  created_at_utc, updated_at_utc, deleted_at
)
SELECT
  id, type, amount_cents, from_account_id, to_account_id, category_id, NULL,
  occurred_at_utc, txn_date, tz_id, tz_offset_minutes, note, payee, currency_code,
  import_batch_id, import_hash, idempotency_key, status, void_reason,
  owner_id, household_id, member_id, external_ref,
  created_at_utc, updated_at_utc, deleted_at
FROM txn;

DROP TABLE txn;

ALTER TABLE txn_v3 RENAME TO txn;

-- 重建 v1 + v2 的全部索引（DROP TABLE 会连带删掉旧索引）
CREATE INDEX IF NOT EXISTS idx_txn_occurred  ON txn(occurred_at_utc);
CREATE INDEX IF NOT EXISTS idx_txn_date      ON txn(txn_date);
CREATE INDEX IF NOT EXISTS idx_txn_from      ON txn(from_account_id);
CREATE INDEX IF NOT EXISTS idx_txn_to        ON txn(to_account_id);
CREATE INDEX IF NOT EXISTS idx_txn_category  ON txn(category_id);
CREATE INDEX IF NOT EXISTS idx_txn_type      ON txn(type);
CREATE INDEX IF NOT EXISTS idx_txn_status    ON txn(status);
CREATE INDEX IF NOT EXISTS idx_txn_deleted   ON txn(deleted_at);
CREATE INDEX IF NOT EXISTS idx_txn_month_cat ON txn(txn_date, category_id);
CREATE INDEX IF NOT EXISTS idx_txn_refund_of ON txn(refund_of_txn_id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_txn_import_hash
  ON txn(import_hash) WHERE import_hash IS NOT NULL AND deleted_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_txn_idem
  ON txn(idempotency_key) WHERE idempotency_key IS NOT NULL AND deleted_at IS NULL;
