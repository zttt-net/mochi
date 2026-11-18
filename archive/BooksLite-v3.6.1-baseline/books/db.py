#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""数据访问层：连接、建表、参数、汇率、单据号、演示数据。

两种运行模式：
- 单账套（设置 BOOKS_DB）：固定一个库文件，测试与"只想跑一个账"的场景用；
- 多账套（默认）：DATA_ROOT 下 control.db 登记账套，每个账套一个独立库
  `DATA_ROOT/ledgers/<code>/books.db`，请求期由 set_current() 切换。
"""
import hashlib
import os
import re
import sqlite3
import threading

from core import RATE_SCALE, InputError, today

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
SCHEMA_PATH = os.path.join(BASE_DIR, 'schema.sql')

# 允许用环境变量指定库文件（测试用），此时为单账套模式
# 修复 DATA-17：相对路径必须立刻绝对化，否则 os.path.dirname('rel.db') 为空串，
# 连接时 makedirs('') 会直接抛 FileNotFoundError，测试/运维用相对 BOOKS_DB 起不来。
DB_PATH = os.path.abspath(os.path.expanduser(
    os.environ.get('BOOKS_DB') or os.path.join(BASE_DIR, 'data', 'books.db')))
DB_DIR = os.path.dirname(DB_PATH)
DATA_ROOT = DB_DIR
SINGLE_MODE = bool(os.environ.get('BOOKS_DB'))

# 结构版本：每次改表结构 +1，并在 migrate() 里补一段幂等迁移
SCHEMA_VERSION = 18

_local = threading.local()

# 启动期非致命警告：由 server 打印到启动日志（例如 --data-dir 与 BOOKS_DB 同时指定）。
WARNINGS = []


def warn(msg):
    """记录一条启动期警告；不打断启动。"""
    msg = str(msg)
    if msg and msg not in WARNINGS:
        WARNINGS.append(msg)
    return msg


def pop_warnings():
    """取出并清空已记录的启动期警告（server 启动时打印）。"""
    out = list(WARNINGS)
    WARNINGS.clear()
    return out


def ledger_path(code):
    """账套库文件路径（多账套布局）。"""
    return os.path.join(DATA_ROOT, 'ledgers', code, 'books.db')


def default_path():
    if SINGLE_MODE:
        return DB_PATH
    return ledger_path('main')


def current_path():
    """当前线程正在使用的库文件。"""
    return getattr(_local, 'db_path', None) or default_path()


def current_dir():
    """当前账套的数据目录（附件、备份都放这里）。"""
    p = getattr(_local, 'db_path', None)
    return os.path.dirname(p) if p else os.path.dirname(default_path())


def set_current(path):
    """切换当前线程的账套。传 None 复位为默认账套。"""
    if path:
        _local.db_path = path
    else:
        _local.db_path = None


def set_data_root(path):
    """指定数据根目录（库、附件、备份、control.db 都在其下）。"""
    global DATA_ROOT, DB_DIR, DB_PATH
    path = os.path.abspath(os.path.expanduser(path))
    DATA_ROOT = path
    DB_DIR = path
    if SINGLE_MODE:
        env_db = os.environ.get('BOOKS_DB')
        DB_PATH = os.path.join(path, 'books.db')
        if env_db:
            env_db = os.path.abspath(os.path.expanduser(env_db))
            if env_db != DB_PATH:
                warn(f'同时指定了 BOOKS_DB({env_db}) 与 --data-dir/BOOKS_DATA_DIR({path})：'
                     f'以数据目录为准，实际使用 {DB_PATH}')


def connect(path=None, create_missing=True):
    """打开数据库连接。

    修复 DATA-07/DATA-17：
    - 库文件不存在且 create_missing=False 时抛 FileNotFoundError，绝不静默建空库
      （账套库丢失后不能用一个 0 张表的新库把现场覆盖掉）；
    - 只有确实要新建库时才创建父目录，且 dirname 为空串时跳过 makedirs。
    """
    p = path or current_path()
    if not os.path.exists(p):
        if not create_missing:
            raise FileNotFoundError(f'数据库文件不存在: {p}')
        parent = os.path.dirname(p)
        if parent:
            os.makedirs(parent, exist_ok=True)
    # isolation_level=None：自动提交模式，由调用方显式 BEGIN IMMEDIATE 控制事务
    conn = sqlite3.connect(p, timeout=15, isolation_level=None)
    conn.row_factory = sqlite3.Row
    conn.execute('PRAGMA foreign_keys=ON')
    conn.execute('PRAGMA busy_timeout=15000')
    return conn


def init_db(demo=True, create_admin=True):
    """建表 + 迁移 + 首次初始化。

    demo=False 时只写"能开账"的最小基础数据（币种），不灌任何演示往来单位、
    账户、单据，供生产环境首次启动使用。
    create_admin=False 用于新建账套：管理员由调用方从来源账套复制过来，
    不要先生成一个 admin/admin123 再删。
    """
    fresh = not os.path.exists(current_path())
    conn = connect()
    try:
        with open(SCHEMA_PATH, 'r', encoding='utf-8') as f:
            conn.executescript(f.read())
        conn.execute("INSERT OR IGNORE INTO sys_config(key,value) VALUES('base_currency','CNY')")
        # 公司名不预填示例值：空库交给首次登录在「系统设置 → 公司信息」填写，
        # 否则「示例科技有限公司」会直接印到对账单抬头发出去。
        conn.execute("INSERT OR IGNORE INTO sys_config(key,value) VALUES('company_name','')")
        conn.execute("INSERT OR IGNORE INTO sys_config(key,value) VALUES('operator','管理员')")
        conn.execute("INSERT OR IGNORE INTO sys_config(key,value) "
                     "VALUES('public_base_url','http://127.0.0.1:8080')")
        conn.execute("INSERT OR IGNORE INTO sys_config(key,value) "
                     "VALUES('require_2fa_roles','')")
        # v18 需要重建 invoice 表：外键必须在事务外关闭，否则 DROP TABLE 会级联
        # 删除 invoice_link。先提交 executescript 的隐式事务，再关闭外键。
        if conn.in_transaction:
            conn.execute('COMMIT')
        conn.execute('PRAGMA foreign_keys=OFF')
        # 用写锁保护"判空 + 播种"，避免两个进程同时启动时重复灌数据
        conn.execute('BEGIN IMMEDIATE')
        try:
            migrate(conn)
            n = conn.execute("SELECT COUNT(*) c FROM currency").fetchone()['c']
            if n == 0:
                seed_base(conn)
                if demo:
                    seed_demo(conn)
                fresh = True
            if create_admin:
                ensure_admin(conn)
            conn.execute('COMMIT')
        except Exception:
            if conn.in_transaction:
                conn.execute('ROLLBACK')
            raise
    finally:
        try:
            conn.execute('PRAGMA foreign_keys=ON')
        except Exception:
            pass
        conn.close()
    return fresh


# ---------------------------------------------------------------- 结构迁移
# v9 数据一致性守卫（DATA-10）。
# 原则：业务层已经校验，这里只做"最后一道闸"——直连库、离线脚本、第三方工具、
# 备份恢复后的老库同样受约束。触发器只做存在性/数值守卫，不重算业务字段
# （例如发票作废后的 invoiced_orig 回退由 services.void_invoice 负责）。
#
# 注意：老版本的两个 +100 容差触发器必须显式 DROP，因为 CREATE TRIGGER
# IF NOT EXISTS 同名不会替换已存在的旧定义。
_TRIGGER_DROP_LEGACY = (
    'DROP TRIGGER IF EXISTS trg_doc_settle_guard',
    'DROP TRIGGER IF EXISTS trg_doc_invoice_guard',
)

_TRIGGER_SQL = (
    # 应收应付：金额必须为正；已结算/已开票非负且不得超过单据金额（严格无容差）
    """CREATE TRIGGER IF NOT EXISTS trg_arap_doc_guard_insert
BEFORE INSERT ON ar_ap_doc
BEGIN
  SELECT RAISE(ABORT, 'ar_ap_doc.amount_orig must be positive')
    WHERE NEW.amount_orig <= 0;
  SELECT RAISE(ABORT, 'ar_ap_doc.settled_orig out of range')
    WHERE NEW.settled_orig < 0 OR NEW.settled_orig > NEW.amount_orig;
  SELECT RAISE(ABORT, 'ar_ap_doc.invoiced_orig out of range')
    WHERE NEW.invoiced_orig < 0 OR NEW.invoiced_orig > NEW.amount_orig;
END""",
    """CREATE TRIGGER IF NOT EXISTS trg_arap_doc_guard_update
BEFORE UPDATE OF amount_orig, settled_orig, invoiced_orig ON ar_ap_doc
BEGIN
  SELECT RAISE(ABORT, 'ar_ap_doc.amount_orig must be positive')
    WHERE NEW.amount_orig <= 0;
  SELECT RAISE(ABORT, 'ar_ap_doc.settled_orig out of range')
    WHERE NEW.settled_orig < 0 OR NEW.settled_orig > NEW.amount_orig;
  SELECT RAISE(ABORT, 'ar_ap_doc.invoiced_orig out of range')
    WHERE NEW.invoiced_orig < 0 OR NEW.invoiced_orig > NEW.amount_orig;
END""",
    # 发票：金额必须为正
    """CREATE TRIGGER IF NOT EXISTS trg_invoice_guard_insert
BEFORE INSERT ON invoice
BEGIN
  SELECT RAISE(ABORT, 'invoice.amount_orig must be positive')
    WHERE NEW.amount_orig <= 0;
END""",
    """CREATE TRIGGER IF NOT EXISTS trg_invoice_guard_update
BEFORE UPDATE OF amount_orig ON invoice
BEGIN
  SELECT RAISE(ABORT, 'invoice.amount_orig must be positive')
    WHERE NEW.amount_orig <= 0;
END""",
    # 收付款：金额不得为 0；负值只允许 OTHER（如冲销/调整）；partner 必须存在
    # （cash_txn.partner_id 没有外键，靠触发器补上存在性校验）
    """CREATE TRIGGER IF NOT EXISTS trg_cash_txn_guard_insert
BEFORE INSERT ON cash_txn
BEGIN
  SELECT RAISE(ABORT, 'cash_txn.amount_orig must not be zero')
    WHERE NEW.amount_orig = 0;
  SELECT RAISE(ABORT, 'cash_txn negative amount only allowed for OTHER')
    WHERE NEW.amount_orig < 0 AND NEW.txn_type <> 'OTHER';
  SELECT RAISE(ABORT, 'cash_txn.partner_id not found')
    WHERE NEW.partner_id IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM partner WHERE id = NEW.partner_id);
END""",
    """CREATE TRIGGER IF NOT EXISTS trg_cash_txn_guard_update
BEFORE UPDATE OF amount_orig, txn_type, partner_id ON cash_txn
BEGIN
  SELECT RAISE(ABORT, 'cash_txn.amount_orig must not be zero')
    WHERE NEW.amount_orig = 0;
  SELECT RAISE(ABORT, 'cash_txn negative amount only allowed for OTHER')
    WHERE NEW.amount_orig < 0 AND NEW.txn_type <> 'OTHER';
  SELECT RAISE(ABORT, 'cash_txn.partner_id not found')
    WHERE NEW.partner_id IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM partner WHERE id = NEW.partner_id);
END""",
)


def _has_column(conn, table, column):
    return any(r['name'] == column for r in conn.execute(f'PRAGMA table_info({table})'))


def _has_table(conn, table):
    return bool(conn.execute(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (table,)).fetchone())


_INVOICE_DDL = """
CREATE TABLE invoice_new (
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
  settlement_no   TEXT,
  idempotency_key TEXT,
  import_batch    TEXT,
  created_at      TEXT DEFAULT (datetime('now','localtime'))
)
"""

_INVOICE_INDEXES = (
    "CREATE INDEX IF NOT EXISTS idx_inv_status ON invoice(status)",
    "CREATE INDEX IF NOT EXISTS idx_inv_settle ON invoice(settlement_no)",
    "CREATE INDEX IF NOT EXISTS idx_inv_batch ON invoice(import_batch)",
    "CREATE UNIQUE INDEX IF NOT EXISTS ux_inv_idem "
    "ON invoice(idempotency_key) WHERE idempotency_key IS NOT NULL",
    # v18：只有 VALID 发票占用票号，作废后可同号重登
    "CREATE UNIQUE INDEX IF NOT EXISTS ux_invoice_no_valid "
    "ON invoice(invoice_no,invoice_type) WHERE status='VALID'",
)

_INVOICE_TRIGGERS = (
    """CREATE TRIGGER IF NOT EXISTS trg_invoice_guard_insert
       BEFORE INSERT ON invoice
       BEGIN
         SELECT RAISE(ABORT, 'invoice.amount_orig must be positive')
           WHERE NEW.amount_orig <= 0;
       END""",
    """CREATE TRIGGER IF NOT EXISTS trg_invoice_guard_update
       BEFORE UPDATE OF amount_orig ON invoice
       BEGIN
         SELECT RAISE(ABORT, 'invoice.amount_orig must be positive')
           WHERE NEW.amount_orig <= 0;
       END""",
)


def _invoice_table_sql(conn):
    row = conn.execute("SELECT sql FROM sqlite_master WHERE type='table' AND name='invoice'").fetchone()
    return row['sql'] if row else ''


def _rebuild_invoice_v18(conn):
    """去掉 invoice 表内 UNIQUE(invoice_no,invoice_type)，改为 VALID 部分唯一索引。

    SQLite 不能 DROP CONSTRAINT；必须重建表。调用方需保证 foreign_keys=OFF。
    """
    sql = _invoice_table_sql(conn)
    if not sql:
        return
    if not re.search(r'UNIQUE\s*\(\s*invoice_no\s*,\s*invoice_type\s*\)', sql, re.I):
        # 新库或已经重建过：只补索引/触发器
        for stmt in _INVOICE_INDEXES + _INVOICE_TRIGGERS:
            conn.execute(stmt)
        return
    if conn.execute('PRAGMA foreign_keys').fetchone()[0]:
        raise RuntimeError('v18 迁移需要先关闭 foreign_keys（请通过 init_db 升级）')
    conn.execute(_INVOICE_DDL)
    conn.execute("""INSERT INTO invoice_new(
        id,invoice_no,invoice_type,partner_id,invoice_date,currency_code,amount_orig,rate,
        amount_base,tax_amount_orig,status,red_flush_of,attachment_url,remark,settlement_no,
        idempotency_key,import_batch,created_at)
        SELECT id,invoice_no,invoice_type,partner_id,invoice_date,currency_code,amount_orig,rate,
        amount_base,tax_amount_orig,status,red_flush_of,attachment_url,remark,settlement_no,
        idempotency_key,import_batch,created_at FROM invoice""")
    conn.execute('DROP TABLE invoice')
    conn.execute('ALTER TABLE invoice_new RENAME TO invoice')
    for stmt in _INVOICE_INDEXES + _INVOICE_TRIGGERS:
        conn.execute(stmt)
    bad = conn.execute('PRAGMA foreign_key_check').fetchall()
    if bad:
        raise RuntimeError(f'v18 发票表重建后外键校验失败：{len(bad)} 条')


def _category_duplicates(conn):
    return conn.execute(
        "SELECT direction,name,COUNT(*) c FROM category GROUP BY direction,name HAVING c>1"
    ).fetchall()


_OPLOG_GUARDS = ('trg_oplog_no_update', 'trg_oplog_no_delete')


def drop_oplog_guards(conn):
    """迁移回填 / 保留期清理前临时解除只追加约束（仅限应用内受控路径）。"""
    for name in _OPLOG_GUARDS:
        conn.execute(f'DROP TRIGGER IF EXISTS {name}')


def apply_oplog_guard(conn):
    """幂等补齐 op_log 只追加触发器。"""
    if not _has_table(conn, 'op_log'):
        return
    conn.execute("""CREATE TRIGGER IF NOT EXISTS trg_oplog_no_update
        BEFORE UPDATE ON op_log BEGIN
          SELECT RAISE(ABORT, '审计日志不可修改'); END""")
    conn.execute("""CREATE TRIGGER IF NOT EXISTS trg_oplog_no_delete
        BEFORE DELETE ON op_log BEGIN
          SELECT RAISE(ABORT, '审计日志不可删除'); END""")


def apply_guards(conn):
    """幂等补齐 v9 数据一致性触发器（兼容残缺库：缺表则跳过）。"""
    statements = {}
    for sql in _TRIGGER_SQL:
        name = sql.split('EXISTS ', 1)[1].split('\n', 1)[0].strip()
        statements[name] = sql
    if _has_table(conn, 'ar_ap_doc'):
        # 老版本 +100 容差触发器必须先删掉，否则同名 IF NOT EXISTS 不会替换
        conn.execute(_TRIGGER_DROP_LEGACY[0])
        conn.execute(_TRIGGER_DROP_LEGACY[1])
        conn.execute(statements['trg_arap_doc_guard_insert'])
        conn.execute(statements['trg_arap_doc_guard_update'])
    if _has_table(conn, 'invoice'):
        conn.execute(statements['trg_invoice_guard_insert'])
        conn.execute(statements['trg_invoice_guard_update'])
    if _has_table(conn, 'cash_txn') and _has_table(conn, 'partner'):
        conn.execute(statements['trg_cash_txn_guard_insert'])
        conn.execute(statements['trg_cash_txn_guard_update'])
    apply_oplog_guard(conn)


def migrate(conn):
    """按 PRAGMA user_version 逐版升级；每一步都幂等，重复执行无副作用。

    老库（v1.2 及之前）user_version 为 0，会依次补上 op_log 表与 attachment.uuid；
    新库由 schema.sql 直接建成最新结构，这里只负责把版本号对齐。
    """
    ver = conn.execute('PRAGMA user_version').fetchone()[0]
    if ver >= SCHEMA_VERSION:
        # 结构已最新：仍补齐幂等守卫，保证"恢复回来的老库/被手工删过触发器的库"同样生效
        apply_guards(conn)
        return []
    applied = []

    if ver < 1:                      # v1: 破坏性操作日志
        conn.execute("""CREATE TABLE IF NOT EXISTS op_log (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            at TEXT DEFAULT (datetime('now','localtime')),
            user_name TEXT, action TEXT NOT NULL,
            biz_type TEXT, biz_id INTEGER, detail TEXT)""")
        conn.execute("CREATE INDEX IF NOT EXISTS idx_oplog_at ON op_log(at)")
        applied.append(1)

    if ver < 2:                      # v2: 附件改用 UUID 对外暴露
        if not _has_column(conn, 'attachment', 'uuid'):
            conn.execute('ALTER TABLE attachment ADD COLUMN uuid TEXT')
        conn.execute("CREATE UNIQUE INDEX IF NOT EXISTS idx_attach_uuid ON attachment(uuid)")
        conn.execute("UPDATE attachment SET uuid=lower(hex(randomblob(16))) WHERE uuid IS NULL")
        applied.append(2)

    if ver < 3:                      # v3: 状态过滤索引（表不存在则跳过，兼容残缺库）
        if _has_table(conn, 'cash_txn'):
            conn.execute("CREATE INDEX IF NOT EXISTS idx_txn_status ON cash_txn(status)")
        if _has_table(conn, 'invoice'):
            conn.execute("CREATE INDEX IF NOT EXISTS idx_inv_status ON invoice(status)")
        applied.append(3)

    if ver < 4:                      # v4: 往来单位分组 + 银行流水去重哈希
        conn.execute("CREATE TABLE IF NOT EXISTS partner_group ("
                     "id INTEGER PRIMARY KEY AUTOINCREMENT,"
                     "name TEXT NOT NULL UNIQUE,"
                     "sort_no INTEGER DEFAULT 0,"
                     "created_at TEXT DEFAULT (datetime('now','localtime')))")
        if _has_table(conn, 'partner') and not _has_column(conn, 'partner', 'group_id'):
            conn.execute('ALTER TABLE partner ADD COLUMN group_id INTEGER')
        if _has_table(conn, 'cash_txn') and not _has_column(conn, 'cash_txn', 'import_hash'):
            conn.execute('ALTER TABLE cash_txn ADD COLUMN import_hash TEXT')
        if _has_table(conn, 'cash_txn'):
            conn.execute("CREATE INDEX IF NOT EXISTS idx_txn_hash ON cash_txn(import_hash)")
        if _has_table(conn, 'partner'):
            conn.execute("CREATE INDEX IF NOT EXISTS idx_partner_group ON partner(group_id)")
        applied.append(4)

    if ver < 5:                      # v5: 导入批次（撤销导入）
        conn.execute("CREATE TABLE IF NOT EXISTS import_log ("
                     "id INTEGER PRIMARY KEY AUTOINCREMENT,"
                     "batch TEXT NOT NULL UNIQUE,"
                     "kind TEXT NOT NULL,"
                     "filename TEXT,"
                     "created INTEGER DEFAULT 0,"
                     "skipped INTEGER DEFAULT 0,"
                     "user_name TEXT,"
                     "created_at TEXT DEFAULT (datetime('now','localtime')))")
        if _has_table(conn, 'cash_txn') and not _has_column(conn, 'cash_txn', 'import_batch'):
            conn.execute('ALTER TABLE cash_txn ADD COLUMN import_batch TEXT')
        if _has_table(conn, 'invoice') and not _has_column(conn, 'invoice', 'import_batch'):
            conn.execute('ALTER TABLE invoice ADD COLUMN import_batch TEXT')
        if _has_table(conn, 'cash_txn'):
            conn.execute("CREATE INDEX IF NOT EXISTS idx_txn_batch ON cash_txn(import_batch)")
        if _has_table(conn, 'invoice'):
            conn.execute("CREATE INDEX IF NOT EXISTS idx_inv_batch ON invoice(import_batch)")
        applied.append(5)

    if ver < 6:                      # v6: 税局导入自动建的往来单位可随批次撤销
        if _has_table(conn, 'partner') and not _has_column(conn, 'partner', 'import_batch'):
            conn.execute('ALTER TABLE partner ADD COLUMN import_batch TEXT')
        if _has_table(conn, 'partner'):
            conn.execute("CREATE INDEX IF NOT EXISTS idx_partner_batch ON partner(import_batch)")
        applied.append(6)

    if ver < 7:                      # v7: 密码找回 + TOTP 双因素
        if _has_table(conn, 'app_user'):
            for col, decl in (('email', 'TEXT'),
                              ('totp_secret', 'TEXT'),
                              ('totp_enabled', 'INTEGER NOT NULL DEFAULT 0'),
                              ('totp_confirmed_at', 'TEXT')):
                if not _has_column(conn, 'app_user', col):
                    conn.execute(f'ALTER TABLE app_user ADD COLUMN {col} {decl}')
            conn.execute("CREATE TABLE IF NOT EXISTS password_reset ("
                         "id INTEGER PRIMARY KEY AUTOINCREMENT,"
                         "user_id INTEGER NOT NULL REFERENCES app_user(id) ON DELETE CASCADE,"
                         "token_hash TEXT NOT NULL UNIQUE,"
                         "expires_at TEXT NOT NULL,"
                         "used_at TEXT, ip TEXT,"
                         "created_at TEXT DEFAULT (datetime('now','localtime')))")
            conn.execute("CREATE INDEX IF NOT EXISTS idx_pwd_reset_user ON password_reset(user_id)")
            conn.execute("CREATE TABLE IF NOT EXISTS login_challenge ("
                         "id INTEGER PRIMARY KEY AUTOINCREMENT,"
                         "user_id INTEGER NOT NULL REFERENCES app_user(id) ON DELETE CASCADE,"
                         "token_hash TEXT NOT NULL UNIQUE,"
                         "expires_at TEXT NOT NULL,"
                         "used_at TEXT, ip TEXT,"
                         "created_at TEXT DEFAULT (datetime('now','localtime')))")
            conn.execute("CREATE TABLE IF NOT EXISTS totp_recovery ("
                         "id INTEGER PRIMARY KEY AUTOINCREMENT,"
                         "user_id INTEGER NOT NULL REFERENCES app_user(id) ON DELETE CASCADE,"
                         "code_hash TEXT NOT NULL,"
                         "used_at TEXT,"
                         "created_at TEXT DEFAULT (datetime('now','localtime')))")
            conn.execute("CREATE INDEX IF NOT EXISTS idx_totp_recovery_user "
                         "ON totp_recovery(user_id)")
        if _has_table(conn, 'sys_config'):
            conn.execute("INSERT OR IGNORE INTO sys_config(key,value) "
                         "VALUES('public_base_url','http://127.0.0.1:8080')")
            conn.execute("INSERT OR IGNORE INTO sys_config(key,value) "
                         "VALUES('require_2fa_roles','')")
        applied.append(7)

    if ver < 8:                      # v8: 持久化登录限流 + 过期令牌清理索引
        conn.execute("CREATE TABLE IF NOT EXISTS auth_attempt ("
                     "id INTEGER PRIMARY KEY AUTOINCREMENT,"
                     "key TEXT NOT NULL, at TEXT NOT NULL)")
        conn.execute("CREATE INDEX IF NOT EXISTS idx_auth_attempt ON auth_attempt(key, at)")
        if _has_table(conn, 'password_reset'):
            conn.execute("CREATE INDEX IF NOT EXISTS idx_pwd_reset_exp "
                         "ON password_reset(expires_at)")
        if _has_table(conn, 'login_challenge'):
            conn.execute("CREATE INDEX IF NOT EXISTS idx_challenge_exp "
                         "ON login_challenge(expires_at)")
        applied.append(8)

    if ver < 9:                      # v9: TOTP 防重放表 + 数据一致性触发器加固
        conn.execute("CREATE TABLE IF NOT EXISTS totp_used ("
                     "user_id INTEGER NOT NULL REFERENCES app_user(id) ON DELETE CASCADE,"
                     "step INTEGER NOT NULL,"
                     "used_at TEXT DEFAULT (datetime('now','localtime')),"
                     "PRIMARY KEY (user_id, step))")
        apply_guards(conn)
        applied.append(9)

    if ver < 10:                     # v10: op_log 哈希链（防篡改）
        if not _has_column(conn, 'op_log', 'hash'):
            conn.execute('ALTER TABLE op_log ADD COLUMN hash TEXT')
        if not _has_column(conn, 'op_log', 'prev_hash'):
            conn.execute('ALTER TABLE op_log ADD COLUMN prev_hash TEXT')
        _backfill_oplog_chain(conn)
        applied.append(10)

    if ver < 11:                     # v11: 会计期间锁定
        conn.execute(
            "CREATE TABLE IF NOT EXISTS period_lock ("
            "period TEXT PRIMARY KEY,"
            "locked_at TEXT DEFAULT (datetime('now','localtime')),"
            "locked_by TEXT, note TEXT)")
        applied.append(11)

    if ver < 12:                     # v12: 客户地址 + 资金账户开户行地址/联系人/电话
        if _has_table(conn, 'partner') and not _has_column(conn, 'partner', 'address'):
            conn.execute('ALTER TABLE partner ADD COLUMN address TEXT')
        if _has_table(conn, 'account'):
            for col in ('bank_address', 'contact', 'phone'):
                if not _has_column(conn, 'account', col):
                    conn.execute(f'ALTER TABLE account ADD COLUMN {col} TEXT')
        applied.append(12)

    if ver < 13:                     # v13: 基础资料变更申请（非管理员新增/删除走审批）
        conn.execute(
            "CREATE TABLE IF NOT EXISTS master_request ("
            "id INTEGER PRIMARY KEY AUTOINCREMENT,"
            "kind TEXT NOT NULL CHECK(kind IN ('partner','account')),"
            "action TEXT NOT NULL CHECK(action IN ('create','delete')),"
            "target_id INTEGER,"
            "payload TEXT,"
            "summary TEXT NOT NULL DEFAULT '',"
            "reason TEXT,"
            "status TEXT NOT NULL DEFAULT 'PENDING'"
            " CHECK(status IN ('PENDING','APPROVED','REJECTED','CANCELLED')),"
            "created_by TEXT NOT NULL,"
            "created_at TEXT DEFAULT (datetime('now','localtime')),"
            "decided_by TEXT,"
            "decided_at TEXT,"
            "decision_note TEXT,"
            "result_id INTEGER)")
        conn.execute("CREATE INDEX IF NOT EXISTS idx_mreq_status "
                     "ON master_request(status, kind)")
        conn.execute("CREATE INDEX IF NOT EXISTS idx_mreq_creator "
                     "ON master_request(created_by, status)")
        conn.execute("CREATE INDEX IF NOT EXISTS idx_mreq_target "
                     "ON master_request(kind, target_id, status)")
        applied.append(13)

    if ver < 14:                     # v14: 开票信息 / 收付款银行账号 / 结算单号 / 付款方账户
        if _has_table(conn, 'partner'):
            for col in ('invoice_title', 'invoice_tax_no', 'invoice_bank',
                        'invoice_account', 'invoice_address', 'invoice_phone'):
                if not _has_column(conn, 'partner', col):
                    conn.execute(f'ALTER TABLE partner ADD COLUMN {col} TEXT')
        if _has_table(conn, 'ar_ap_doc') and not _has_column(conn, 'ar_ap_doc', 'settlement_no'):
            conn.execute('ALTER TABLE ar_ap_doc ADD COLUMN settlement_no TEXT')
        if _has_table(conn, 'invoice') and not _has_column(conn, 'invoice', 'settlement_no'):
            conn.execute('ALTER TABLE invoice ADD COLUMN settlement_no TEXT')
        if _has_table(conn, 'cash_txn') and not _has_column(conn, 'cash_txn', 'payer_bank_account'):
            conn.execute('ALTER TABLE cash_txn ADD COLUMN payer_bank_account TEXT')
        conn.execute(
            "CREATE TABLE IF NOT EXISTS partner_bank_account ("
            "id INTEGER PRIMARY KEY AUTOINCREMENT,"
            "partner_id INTEGER NOT NULL REFERENCES partner(id) ON DELETE CASCADE,"
            "bank_name TEXT,"
            "account_name TEXT,"
            "account_no TEXT NOT NULL,"
            "currency_code TEXT DEFAULT 'CNY',"
            "is_default INTEGER DEFAULT 0,"
            "remark TEXT,"
            "created_at TEXT DEFAULT (datetime('now','localtime')))")
        conn.execute("CREATE INDEX IF NOT EXISTS idx_pba_partner "
                     "ON partner_bank_account(partner_id)")
        if _has_table(conn, 'ar_ap_doc'):
            conn.execute("CREATE INDEX IF NOT EXISTS idx_doc_settle ON ar_ap_doc(settlement_no)")
        if _has_table(conn, 'invoice'):
            conn.execute("CREATE INDEX IF NOT EXISTS idx_inv_settle ON invoice(settlement_no)")
        applied.append(14)

    if ver < 15:                     # v15: 用稳定用户 ID 记录单据/流水创建人
        if _has_table(conn, 'ar_ap_doc') and not _has_column(conn, 'ar_ap_doc', 'creator_user_id'):
            conn.execute('ALTER TABLE ar_ap_doc ADD COLUMN creator_user_id INTEGER')
        if _has_table(conn, 'cash_txn') and not _has_column(conn, 'cash_txn', 'creator_user_id'):
            conn.execute('ALTER TABLE cash_txn ADD COLUMN creator_user_id INTEGER')
        if _has_table(conn, 'app_user'):
            for table in ('ar_ap_doc', 'cash_txn'):
                if not _has_table(conn, table):
                    continue
                conn.execute(
                    f"UPDATE {table} SET creator_user_id=("
                    f"  SELECT u.id FROM app_user u WHERE u.login={table}.created_by LIMIT 1"
                    f") WHERE creator_user_id IS NULL AND EXISTS ("
                    f"  SELECT 1 FROM app_user u WHERE u.login={table}.created_by"
                    f")")
                conn.execute(
                    f"UPDATE {table} SET creator_user_id=("
                    f"  SELECT MIN(u.id) FROM app_user u WHERE u.name={table}.created_by"
                    f") WHERE creator_user_id IS NULL AND ("
                    f"  SELECT COUNT(*) FROM app_user u WHERE u.name={table}.created_by"
                    f")=1")
        applied.append(15)

    if ver < 16:                     # v16: 提交幂等键 + 导出批次
        for table in ('ar_ap_doc', 'cash_txn', 'invoice'):
            if _has_table(conn, table) and not _has_column(conn, table, 'idempotency_key'):
                conn.execute(f'ALTER TABLE {table} ADD COLUMN idempotency_key TEXT')
        # 唯一索引放在这里（不能写进 schema.sql：老库 executescript 早于 migrate）
        for table, idx in (('ar_ap_doc', 'ux_doc_idem'), ('cash_txn', 'ux_txn_idem'),
                           ('invoice', 'ux_inv_idem')):
            if _has_table(conn, table):
                conn.execute(f'CREATE UNIQUE INDEX IF NOT EXISTS {idx} '
                             f'ON {table}(idempotency_key) WHERE idempotency_key IS NOT NULL')
        conn.execute("""CREATE TABLE IF NOT EXISTS export_batch (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            batch_no TEXT NOT NULL UNIQUE,
            kind TEXT NOT NULL,
            user_name TEXT,
            created_at TEXT DEFAULT (datetime('now','localtime')),
            filters TEXT,
            row_count INTEGER DEFAULT 0,
            total_amount INTEGER DEFAULT 0,
            status TEXT DEFAULT 'DONE',
            error TEXT,
            file_name TEXT,
            file_size INTEGER DEFAULT 0)""")
        conn.execute("CREATE INDEX IF NOT EXISTS idx_export_batch_time "
                     "ON export_batch(kind, created_at)")
        applied.append(16)

    if ver < 17:                     # v17: 批量导入批次/行 + 发票关联审计
        for col, ddl in (('created_by', 'TEXT'), ('method', "TEXT DEFAULT 'MANUAL'"),
                         ('note', 'TEXT')):
            if _has_table(conn, 'invoice_link') and not _has_column(conn, 'invoice_link', col):
                conn.execute(f'ALTER TABLE invoice_link ADD COLUMN {col} {ddl}')
        conn.execute("""CREATE TABLE IF NOT EXISTS import_batch (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            batch_no TEXT NOT NULL UNIQUE,
            kind TEXT NOT NULL,
            filename TEXT,
            user_name TEXT,
            total_rows INTEGER DEFAULT 0,
            selected_rows INTEGER DEFAULT 0,
            success INTEGER DEFAULT 0,
            failed INTEGER DEFAULT 0,
            skipped INTEGER DEFAULT 0,
            duplicate INTEGER DEFAULT 0,
            status TEXT DEFAULT 'PREVIEW',
            options TEXT,
            idempotency_key TEXT,
            created_at TEXT DEFAULT (datetime('now','localtime')),
            updated_at TEXT)""")
        conn.execute("CREATE INDEX IF NOT EXISTS idx_import_batch_time "
                     "ON import_batch(created_at)")
        conn.execute("""CREATE TABLE IF NOT EXISTS import_row (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            batch_no TEXT NOT NULL,
            row_no INTEGER NOT NULL,
            row_key TEXT,
            summary TEXT,
            payload TEXT,
            status TEXT DEFAULT 'PENDING',
            error TEXT,
            doc_id INTEGER,
            doc_no TEXT,
            updated_at TEXT,
            UNIQUE(batch_no, row_no))""")
        conn.execute("CREATE INDEX IF NOT EXISTS idx_import_row_key "
                     "ON import_row(row_key, status)")
        conn.execute("CREATE INDEX IF NOT EXISTS idx_import_row_batch "
                     "ON import_row(batch_no, status)")
        conn.execute("""CREATE TABLE IF NOT EXISTS invoice_link_log (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            link_id INTEGER,
            invoice_id INTEGER NOT NULL,
            doc_id INTEGER NOT NULL,
            action TEXT NOT NULL,
            amount_orig INTEGER,
            method TEXT,
            user_name TEXT,
            reason TEXT,
            detail TEXT,
            created_at TEXT DEFAULT (datetime('now','localtime')))""")
        conn.execute("CREATE INDEX IF NOT EXISTS idx_link_log_invoice "
                     "ON invoice_link_log(invoice_id, created_at)")
        conn.execute("CREATE INDEX IF NOT EXISTS idx_link_log_doc "
                     "ON invoice_link_log(doc_id, created_at)")
        applied.append(17)

    if ver < 18:                     # v18：类别快照 + 票号释放 + 类别唯一
        for table in ('ar_ap_doc', 'cash_txn'):
            if _has_table(conn, table) and not _has_column(conn, table, 'category_name'):
                conn.execute(f'ALTER TABLE {table} ADD COLUMN category_name TEXT')
        if _has_table(conn, 'ar_ap_doc'):
            conn.execute(
                "UPDATE ar_ap_doc SET category_name=("
                " SELECT name FROM category WHERE category.id=ar_ap_doc.category_id"
                ") WHERE category_name IS NULL AND category_id IS NOT NULL")
        if _has_table(conn, 'cash_txn'):
            conn.execute(
                "UPDATE cash_txn SET category_name=("
                " SELECT name FROM category WHERE category.id=cash_txn.category_id"
                ") WHERE category_name IS NULL AND category_id IS NOT NULL")
        if _has_table(conn, 'category'):
            dups = _category_duplicates(conn)
            if dups:
                detail = '、'.join(f'{r["direction"]}/{r["name"]}×{r["c"]}' for r in dups[:10])
                raise RuntimeError(
                    f'v18 迁移中止：存在同方向同名类别，请先合并后再启动（{detail}）')
            conn.execute("CREATE UNIQUE INDEX IF NOT EXISTS ux_category_dir_name "
                         "ON category(direction,name)")
            if not _has_column(conn, 'category', 'sort_no'):
                conn.execute('ALTER TABLE category ADD COLUMN sort_no INTEGER DEFAULT 0')
        _rebuild_invoice_v18(conn)
        applied.append(18)

    conn.execute(f'PRAGMA user_version={SCHEMA_VERSION}')
    return applied


def _oplog_hash(prev_hash, at, user_name, action, biz_type, biz_id, detail):
    """单条日志的链式哈希：任何字段被改动，后续所有 hash 都对不上。"""
    raw = '|'.join([
        prev_hash or '', at or '', user_name or '', action or '',
        biz_type or '', '' if biz_id is None else str(biz_id), detail or '',
    ])
    return hashlib.sha256(raw.encode('utf-8')).hexdigest()


def _backfill_oplog_chain(conn):
    """给历史日志补哈希，保证老库升级后链是完整的。

    回填要用 UPDATE，与 append-only 触发器冲突；此处是唯一允许改写历史行的
    应用内路径，且只在 v10 结构迁移时跑一次，之后立刻把触发器装回去。
    """
    drop_oplog_guards(conn)
    prev = ''
    rows = conn.execute(
        "SELECT id,at,user_name,action,biz_type,biz_id,detail FROM op_log ORDER BY id").fetchall()
    for r in rows:
        h = _oplog_hash(prev, r['at'], r['user_name'], r['action'],
                        r['biz_type'], r['biz_id'], r['detail'])
        conn.execute("UPDATE op_log SET prev_hash=?, hash=? WHERE id=?", (prev, h, r['id']))
        prev = h
    apply_oplog_guard(conn)


def verify_oplog_chain(conn, limit=0):
    """校验审计日志链。返回 {ok, checked, broken_at}。

    只在导出/巡检时调用，不在请求热路径上。
    """
    prev = ''
    checked = 0
    rows = conn.execute(
        "SELECT id,at,user_name,action,biz_type,biz_id,detail,prev_hash,hash "
        "FROM op_log ORDER BY id").fetchall()
    if limit:
        rows = rows[-limit:]
    for r in rows:
        h = _oplog_hash(prev, r['at'], r['user_name'], r['action'],
                        r['biz_type'], r['biz_id'], r['detail'])
        if (r['prev_hash'] or '') != prev or (r['hash'] or '') != h:
            return {'ok': False, 'checked': checked, 'broken_at': r['id']}
        prev = h
        checked += 1
    return {'ok': True, 'checked': checked, 'broken_at': None}


def pending_delete(conn, kind, rid):
    """该记录是否有待审核的删除申请（PENDING）。

    删除申请待审期间目标记录仍存在，但必须冻结：不能再被新单据/流水/发票引用，
    否则审核通过时数据已经变了，删除会失败或留下孤儿。
    """
    if not _has_table(conn, 'master_request') or not rid:
        return False
    return bool(conn.execute(
        "SELECT 1 FROM master_request WHERE kind=? AND action='delete' "
        "AND target_id=? AND status='PENDING'", (kind, rid)).fetchone())


def log_op(conn, user_name, action, biz_type=None, biz_id=None, detail=''):
    """记录操作日志，并写入链式哈希。

    v10 起 op_log 是防篡改链：每行 hash 覆盖上一行 hash + 本行全部字段。
    直接改库改内容会导致后续链断裂，可用 verify_oplog_chain() 检出。
    """
    # 「读链尾 → 算 hash → 写入」必须原子：否则和别的写操作并发时，
    # 两边读到同一个链尾，会分叉成两条 prev_hash 相同的记录，链永久对不上。
    own_txn = not conn.in_transaction
    if own_txn:
        try:
            conn.execute('BEGIN IMMEDIATE')
        except Exception:
            own_txn = False        # 拿不到写锁就退化为普通写，由校验时暴露
    try:
        at = conn.execute("SELECT datetime('now','localtime') d").fetchone()['d']
        last = conn.execute("SELECT hash FROM op_log ORDER BY id DESC LIMIT 1").fetchone()
        prev = (last['hash'] or '') if last else ''
        h = _oplog_hash(prev, at, user_name, action, biz_type, biz_id, detail)
        conn.execute(
            "INSERT INTO op_log(at,user_name,action,biz_type,biz_id,detail,prev_hash,hash) "
            "VALUES(?,?,?,?,?,?,?,?)",
            (at, user_name, action, biz_type, biz_id, detail, prev, h))
        if own_txn:
            conn.commit()
    except BaseException:
        if own_txn:
            conn.rollback()
        raise


def ensure_admin(conn):
    """首次启动创建默认管理员，强制首次登录改密码。

    可用环境变量 BOOKS_ADMIN_PASSWORD 指定初始密码（生产推荐，配合
    BOOKS_ADMIN_EMAIL 设置找回邮箱）；未指定时退回 admin123 并强制改密。
    """
    n = conn.execute("SELECT COUNT(*) c FROM app_user").fetchone()['c']
    if n:
        return False
    from auth import create_user
    pwd = os.environ.get('BOOKS_ADMIN_PASSWORD') or 'admin123'
    email = (os.environ.get('BOOKS_ADMIN_EMAIL') or '').strip() or None
    try:
        create_user(conn, 'admin', '管理员', pwd, 'ADMIN',
                    must_change=0 if os.environ.get('BOOKS_ADMIN_PASSWORD') else 1,
                    email=email)
    except Exception as e:
        if os.environ.get('BOOKS_ADMIN_PASSWORD'):
            raise RuntimeError(
                f'BOOKS_ADMIN_PASSWORD 不符合密码规则：{e}（至少 8 位，需含字母和数字）')
        raise
    return True


def cfg(conn, key, default=''):
    r = conn.execute("SELECT value FROM sys_config WHERE key=?", (key,)).fetchone()
    return r['value'] if r else default


def base_currency(conn):
    return cfg(conn, 'base_currency', 'CNY')


def get_rate(conn, ccy, date_str):
    """取 date_str 当日或之前最近的汇率。

    修复点：
    - 原来查不到汇率时静默返回 1.0，会把 USD 按 1:1 记账，属于账务级错误；
    - 修复 DATA-16：去掉"用最早的未来汇率回填过去"的兜底。补录历史单据时
      用未来汇率折算会让本位币金额失真，现在只允许当日或之前，查不到直接报错。
    """
    if ccy == base_currency(conn):
        return RATE_SCALE
    r = conn.execute(
        "SELECT rate FROM exchange_rate WHERE currency_code=? AND rate_date<=? "
        "ORDER BY rate_date DESC LIMIT 1", (ccy, date_str)).fetchone()
    if r:
        return r['rate']
    raise InputError(f'缺少 {ccy} 在 {date_str} 当日或之前的汇率，'
                     f'请先在「基础资料 → 汇率」维护后再录入')


def next_no(conn, table, prefix, date_str):
    """生成下一个单据号。

    修复 DATA-09：原来按 doc_no 字符串排序，`-0001` 之后是 `-10000` 时
    "10000" < "9999" 字符串序会让 next_no 永远返回 -10000 并触发 UNIQUE 冲突。
    这里按 `-` 之后的数字排序（≥10000 单也能正确递增）。
    """
    ym = date_str.replace('-', '')[:6]
    like = f"{prefix}{ym}-%"
    r = conn.execute(
        f"SELECT doc_no FROM {table} WHERE doc_no LIKE ? "
        f"ORDER BY CAST(substr(doc_no, instr(doc_no,'-')+1) AS INTEGER) DESC LIMIT 1",
        (like,)).fetchone()
    seq = int(r['doc_no'].split('-')[-1]) + 1 if r else 1
    return f"{prefix}{ym}-{seq:04d}"


def purge_oplog(conn, days=730):
    """删除超过 days 天的操作日志，返回删除条数。

    修复 DATA-20：op_log 之前只增不删。默认保留 730 天（≥1 年审计要求），
    由 server 的每日维护任务调用；调用方负责提交事务。
    """
    try:
        days = int(days)
    except (TypeError, ValueError):
        days = 730
    days = max(0, days)
    drop_oplog_guards(conn)
    try:
        cur = conn.execute(
            "DELETE FROM op_log WHERE at < datetime('now','localtime',?)",
            (f'-{days} day',))
        n = cur.rowcount
    finally:
        apply_oplog_guard(conn)
    n = n if isinstance(n, int) and n > 0 else 0
    if n:
        # 清理动作本身必须留痕，否则「删了哪些日志」无从追查
        log_op(conn, 'system', 'OPLOG_PURGE', 'SYSTEM', None,
               f'按保留期 {days} 天清理 {n} 条历史日志')
    return n


# ---------------------------------------------------------------- 基础数据 / 演示数据
# 常用收支类别库：新库自动预置；老库可以用「基础资料 → 收支类别 → 导入常用分类」一键补齐。
# 用户可以自由新建、停用、收藏（收藏是前端本地偏好），不强制使用这套名字。
PRESET_CATEGORIES = [
    # 收入
    ('技术服务收入', 'IN'), ('产品销售', 'IN'), ('咨询服务收入', 'IN'),
    ('项目收入', 'IN'), ('利息收入', 'IN'), ('其他收入', 'IN'),
    # 支出
    ('采购成本', 'OUT'), ('外包服务', 'OUT'), ('办公费', 'OUT'), ('房租物业', 'OUT'),
    ('差旅费', 'OUT'), ('市场推广', 'OUT'), ('工资薪金', 'OUT'), ('社保公积金', 'OUT'),
    ('银行手续费', 'OUT'), ('快递物流', 'OUT'), ('水电费', 'OUT'), ('业务招待', 'OUT'),
    ('税费', 'OUT'), ('软件订阅', 'OUT'),
    # 通用
    ('汇兑损益', 'BOTH'),
]


def ensure_preset_categories(conn):
    """按名称补齐常用分类（幂等）；返回新增条数。"""
    existing = {r['name'] for r in conn.execute("SELECT name FROM category")}
    added = 0
    for name, direction in PRESET_CATEGORIES:
        if name in existing:
            continue
        conn.execute("INSERT INTO category(name,direction) VALUES(?,?)", (name, direction))
        existing.add(name)
        added += 1
    return added


def seed_base(conn):
    """最小可开账数据：币种 + 常用收支类别（生产 --no-demo 也只写这些）。"""
    for code, name, sym, dp, isb in [
            ('CNY', '人民币', '¥', 2, 1), ('USD', '美元', '$', 2, 0),
            ('HKD', '港币', 'HK$', 2, 0), ('EUR', '欧元', '€', 2, 0),
            ('JPY', '日元', '¥', 0, 0)]:
        conn.execute("INSERT INTO currency(code,name,symbol,decimal_places,is_base) VALUES(?,?,?,?,?)",
                     (code, name, sym, dp, isb))
    ensure_preset_categories(conn)


def seed_demo(conn):
    """演示数据：汇率、往来单位、资金账户、类别、单据、流水、发票。

    仅供试用与验收；生产部署请用 `--no-demo`，否则云上首次启动就带上
    假客户、假账户余额和假发票。
    """
    from services import create_doc, create_txn, create_invoice
    # 只有演示库才写入示例公司名；空库保持为空，由用户首次登录填写
    conn.execute("INSERT OR REPLACE INTO sys_config(key,value) "
                 "VALUES('company_name','示例科技有限公司')")

    months = ['2026-01-01', '2026-02-01', '2026-03-01',
              '2026-04-01', '2026-05-01', '2026-06-01', '2026-07-01',
              '2026-08-01', '2026-09-01', '2026-10-01']
    usd = ['7.0500', '7.0700', '7.0900',
           '7.1020', '7.1150', '7.1240', '7.1580', '7.1830', '7.2010', '7.2250']
    hkd = ['0.9050', '0.9060', '0.9070',
           '0.9082', '0.9095', '0.9108', '0.9135', '0.9162', '0.9184', '0.9201']
    eur = ['7.6800', '7.6900', '7.7000',
           '7.7120', '7.7350', '7.7480', '7.7690', '7.7830', '7.8010', '7.8240']
    for i, d in enumerate(months):
        conn.execute("INSERT INTO exchange_rate(currency_code,rate_date,rate) VALUES('USD',?,?)",
                     (d, int(round(float(usd[i]) * RATE_SCALE))))
        conn.execute("INSERT INTO exchange_rate(currency_code,rate_date,rate) VALUES('HKD',?,?)",
                     (d, int(round(float(hkd[i]) * RATE_SCALE))))
        conn.execute("INSERT INTO exchange_rate(currency_code,rate_date,rate) VALUES('EUR',?,?)",
                     (d, int(round(float(eur[i]) * RATE_SCALE))))
    conn.execute("INSERT INTO exchange_rate(currency_code,rate_date,rate) VALUES('JPY','2026-10-01',?)",
                 (int(round(0.0482 * RATE_SCALE)),))

    for code, name, pt, dc, days in [
            ('C001', '星河科技（深圳）有限公司', 'CUSTOMER', 'CNY', 30),
            ('C002', 'Northwind Studio LLC', 'CUSTOMER', 'USD', 30),
            ('C003', '云启数据服务（上海）', 'CUSTOMER', 'CNY', 15),
            ('S001', '华信印刷有限公司', 'SUPPLIER', 'CNY', 30),
            ('S002', '深圳智联电子', 'SUPPLIER', 'CNY', 45),
            ('E001', '张伟（员工）', 'EMPLOYEE', 'CNY', 0)]:
        conn.execute("INSERT INTO partner(code,name,partner_type,default_currency,default_credit_days)"
                     " VALUES(?,?,?,?,?)", (code, name, pt, dc, days))

    for n, t, c, b, no, ob in [
            ('招商银行 · 基本户', 'BANK', 'CNY', '招商银行', '6225 **** 8891', 285000),
            ('工商银行 · 一般户', 'BANK', 'CNY', '工商银行', '6222 **** 3312', 62000),
            ('美元账户 · 招行', 'BANK', 'USD', '招商银行', '6225 **** 7742', 12000),
            ('现金', 'CASH', 'CNY', '', '', 3000),
            ('支付宝', 'PLATFORM', 'CNY', '支付宝', 'finance@demo.com', 8600)]:
        conn.execute("INSERT INTO account(name,account_type,currency_code,bank_name,account_no,"
                     "opening_balance) VALUES(?,?,?,?,?,?)",
                     (n, t, c, b, no, int(round(ob * 10000))))

    existing_cats = {r['name'] for r in conn.execute("SELECT name FROM category")}
    for n, d in [('技术服务收入', 'IN'), ('产品销售', 'IN'), ('其他收入', 'IN'),
                 ('外包服务', 'OUT'), ('办公费', 'OUT'), ('差旅费', 'OUT'),
                 ('市场推广', 'OUT'), ('房租物业', 'OUT'), ('工资薪金', 'OUT'),
                 ('手续费', 'OUT'), ('汇兑损益', 'BOTH')]:
        if n in existing_cats:      # seed_base 已预置常用分类，演示数据不重复插入
            continue
        conn.execute("INSERT INTO category(name,direction) VALUES(?,?)", (n, d))

    ar = [
        (1, '2026-08-05', '120000', 'CNY', 1, '120000', '120000', '2026-09-04'),
        (2, '2026-09-10', '18000', 'USD', 1, '8000', '10000', '2026-10-10'),
        (3, '2026-10-08', '56000', 'CNY', 1, '0', '56000', '2026-11-20'),
        (1, '2026-10-20', '32000', 'CNY', 2, '32000', '0', '2026-11-19'),
        (2, '2026-07-15', '9000', 'USD', 1, '0', '0', '2026-08-14'),
    ]
    ids = []
    for pid, d, amt, ccy, cat, settled, invoiced, due in ar:
        did = create_doc(conn, {'direction': 'AR', 'partner_id': pid, 'doc_date': d,
                                'currency_code': ccy, 'amount_orig': amt, 'category_id': cat,
                                'due_date': due})
        conn.execute("UPDATE ar_ap_doc SET doc_status='CONFIRMED', confirmed_at=? WHERE id=?",
                     (d + ' 10:00:00', did))
        ids.append((did, settled, invoiced))

    ap = [
        (4, '2026-09-09', '28000', 'CNY', 4, '10000', '28000', '2026-10-09'),
        (5, '2026-10-06', '45000', 'CNY', 4, '0', '45000', '2026-11-05'),
        (4, '2026-10-26', '12000', 'CNY', 5, '0', '0', '2026-11-25'),
    ]
    for pid, d, amt, ccy, cat, settled, invoiced, due in ap:
        did = create_doc(conn, {'direction': 'AP', 'partner_id': pid, 'doc_date': d,
                                'currency_code': ccy, 'amount_orig': amt, 'category_id': cat,
                                'due_date': due})
        if d < '2026-10-26':
            conn.execute("UPDATE ar_ap_doc SET doc_status='CONFIRMED', confirmed_at=? WHERE id=?",
                         (d + ' 10:00:00', did))
        ids.append((did, settled, invoiced))

    for t, pid, acc, d, ccy, amt, idx, alloc in [
            ('RECEIPT', 1, 1, '2026-08-20', 'CNY', '120000', 0, '120000'),
            ('RECEIPT', 2, 3, '2026-09-25', 'USD', '8000', 1, '8000'),
            ('PAYMENT', 4, 1, '2026-09-28', 'CNY', '10000', 5, '10000'),
            ('RECEIPT', 1, 1, '2026-10-22', 'CNY', '32000', 3, '32000')]:
        create_txn(conn, {'txn_type': t, 'partner_id': pid, 'account_id': acc, 'txn_date': d,
                          'currency_code': ccy, 'amount_orig': amt,
                          'allocations': [{'doc_id': ids[idx][0], 'amount': alloc}]})

    for d, amt, cat, memo in [
            ('2026-10-09', '-3200', 8, '10 月办公室租金'),
            ('2026-10-15', '-860', 10, '银行手续费'),
            ('2026-10-18', '-2680', 11, '差旅报销 · 张伟'),
            ('2026-04-08', '26000', 3, '4 月外包结算'),
            ('2026-04-20', '-9800', 7, '4 月推广投放'),
            ('2026-05-11', '41000', 3, '5 月外包结算'),
            ('2026-05-26', '-12500', 8, '5 月房租物业'),
            ('2026-06-09', '33500', 1, '6 月技术服务'),
            ('2026-06-22', '-15600', 9, '6 月工资'),
            ('2026-07-14', '18700', 2, '7 月产品销售'),
            ('2026-07-28', '-6400', 9, '7 月办公采购'),
            ('2026-08-13', '22400', 3, '8 月外包结算'),
            ('2026-09-16', '-11200', 7, '9 月推广投放')]:
        create_txn(conn, {'txn_type': 'OTHER', 'account_id': 1, 'txn_date': d,
                          'currency_code': 'CNY', 'amount_orig': amt, 'category_id': cat,
                          'remark': memo})

    for no, it, pid, d, ccy, amt, links in [
            ('24417000000123456789', 'OUTPUT', 1, '2026-08-10', 'CNY', '120000', [(0, '120000')]),
            ('24417000000123456790', 'OUTPUT', 2, '2026-09-15', 'USD', '18000', [(1, '10000')]),
            ('24417000000123456791', 'OUTPUT', 3, '2026-10-09', 'CNY', '56000', [(2, '56000')]),
            ('24417000000123456792', 'INPUT', 4, '2026-09-12', 'CNY', '28000', [(5, '28000')]),
            ('24417000000123456793', 'INPUT', 5, '2026-10-08', 'CNY', '45000', [(6, '45000')])]:
        create_invoice(conn, {'invoice_no': no, 'invoice_type': it, 'partner_id': pid,
                              'invoice_date': d, 'currency_code': ccy, 'amount_orig': amt,
                              'links': [{'doc_id': ids[i][0], 'amount': a} for i, a in links]})
