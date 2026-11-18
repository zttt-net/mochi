-- v1 降级脚本（与 v1.sql 严格成对）
-- 原则：只回退结构；真实迁移时若需保留数据，须先由 up 记录归档/重命名策略。
-- 本脚本仅用于「空库回退」与测试；生产回退走「备份恢复」，不直接执行本文件删数据。

DROP INDEX IF EXISTS idx_oplog_time;
DROP TABLE IF EXISTS op_log;

DROP TABLE IF EXISTS export_batch;

DROP INDEX IF EXISTS idx_import_log_batch;
DROP TABLE IF EXISTS import_log;

DROP INDEX IF EXISTS idx_import_row_key;
DROP INDEX IF EXISTS idx_import_row_batch;
DROP TABLE IF EXISTS import_row;

DROP INDEX IF EXISTS idx_batch_status;
DROP TABLE IF EXISTS import_batch;

DROP INDEX IF EXISTS uq_txn_import_hash;
DROP INDEX IF EXISTS uq_txn_idem;
DROP INDEX IF EXISTS idx_txn_occurred;
DROP INDEX IF EXISTS idx_txn_date;
DROP INDEX IF EXISTS idx_txn_from;
DROP INDEX IF EXISTS idx_txn_to;
DROP INDEX IF EXISTS idx_txn_category;
DROP INDEX IF EXISTS idx_txn_type;
DROP INDEX IF EXISTS idx_txn_status;
DROP INDEX IF EXISTS idx_txn_deleted;
DROP TABLE IF EXISTS txn;

DROP INDEX IF EXISTS idx_category_parent;
DROP TABLE IF EXISTS category;

DROP INDEX IF EXISTS idx_account_active;
DROP TABLE IF EXISTS account;

DROP TABLE IF EXISTS device_lock;
DROP TABLE IF EXISTS app_meta;
DROP TABLE IF EXISTS schema_version;
