-- v2 降级：移除复合索引与列（数据行保留）
DROP INDEX IF EXISTS idx_txn_month_cat;
ALTER TABLE txn DROP COLUMN external_ref;
