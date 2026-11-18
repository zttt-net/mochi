-- v2：为导入准备外部凭证号；为按月+分类统计加复合索引
ALTER TABLE txn ADD COLUMN external_ref TEXT;

CREATE INDEX IF NOT EXISTS idx_txn_month_cat ON txn(txn_date, category_id);
