#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""账套注册表：一账套一库，control.db 只存清单。

布局（多账套模式）：

    data/
      control.db                 # 账套清单，不含业务数据
      ledgers/
        main/books.db            # 默认账套（老版本的单库会自动迁移到这里）
        main/attachments/        # 该账套的附件
        main/backups/            # 该账套的备份
        <code>/books.db
      error.log                  # 各账套共用的错误日志

每个账套是**完整独立的库**：自己的用户、自己的配置、自己的业务数据。
这样备份/恢复/归档都以账套为单位，一个账套坏了不影响其他账套。

单账套模式（设置了 BOOKS_DB 环境变量，测试用）不走这里，行为与老版本一致。
"""
import datetime
import os
import re
import shutil
import sqlite3

import db

CODE_RE = re.compile(r'^[a-z0-9][a-z0-9_-]{1,31}$')
RESERVED = {'control', 'main_', 'admin'}
MAX_LEDGERS = 20


def control_path():
    return os.path.join(db.DATA_ROOT, 'control.db')


def connect():
    p = control_path()
    os.makedirs(os.path.dirname(p), exist_ok=True)
    conn = sqlite3.connect(p, timeout=15, isolation_level=None)
    conn.row_factory = sqlite3.Row
    conn.execute('PRAGMA busy_timeout=15000')
    conn.execute("""CREATE TABLE IF NOT EXISTS ledger (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        code TEXT UNIQUE NOT NULL,
        name TEXT NOT NULL,
        created_at TEXT DEFAULT (datetime('now','localtime')),
        created_by TEXT,
        is_active INTEGER NOT NULL DEFAULT 1)""")
    return conn


def list_ledgers(active_only=True):
    conn = connect()
    try:
        sql = "SELECT * FROM ledger"
        if active_only:
            sql += " WHERE is_active=1"
        sql += " ORDER BY id"
        out = []
        for r in conn.execute(sql):
            d = dict(r)
            d['path'] = db.ledger_path(d['code'])
            d['exists'] = os.path.exists(d['path'])
            out.append(d)
        return out
    finally:
        conn.close()


def _raw(code):
    """按 code 查登记（不过滤 is_active），附带 path/exists；不存在返回 None。"""
    code = (code or '').strip().lower()
    if not code:
        return None
    conn = connect()
    try:
        r = conn.execute("SELECT * FROM ledger WHERE code=?", (code,)).fetchone()
        if not r:
            return None
        d = dict(r)
        d['path'] = db.ledger_path(d['code'])
        d['exists'] = os.path.exists(d['path'])
        return d
    finally:
        conn.close()


def get(code):
    code = (code or '').strip().lower()
    if not code:
        return None
    conn = connect()
    try:
        r = conn.execute("SELECT * FROM ledger WHERE code=? AND is_active=1",
                         (code,)).fetchone()
        if not r:
            return None
        d = dict(r)
        d['path'] = db.ledger_path(d['code'])
        # 修复 DATA-07：登记存在但库文件丢失时必须显式暴露，不能静默当作正常账套
        d['exists'] = os.path.exists(d['path'])
        return d
    finally:
        conn.close()


def require(code):
    """取账套并校验可用性；不存在/已停用/库文件缺失都抛 ValueError。

    修复 DATA-07：调用方（server）据此返回 503「账套文件缺失，请恢复备份」，
    而不是让 db.connect 静默建一个空库把现场覆盖掉。
    """
    code = (code or '').strip().lower()
    lg = get(code)
    if not lg:
        raise ValueError(f'账套不存在或已停用：{code or "(未指定)"}')
    if not lg['exists']:
        raise ValueError(f'账套 {code} 的数据库文件缺失，请先从备份恢复')
    return lg


def default_ledger():
    return get('main') or (list_ledgers() or [None])[0]


def set_active(code, active):
    """启用/停用账套（修复 DATA-18：以前 is_active 没有写入口）。

    返回更新后的登记（含 path/exists）；账套不存在抛 ValueError。
    """
    code = (code or '').strip().lower()
    row = _raw(code)
    if not row:
        raise ValueError(f'账套不存在：{code or "(未指定)"}')
    conn = connect()
    try:
        conn.execute("UPDATE ledger SET is_active=? WHERE code=?",
                     (1 if active else 0, code))
    finally:
        conn.close()
    row['is_active'] = 1 if active else 0
    return row


def delete(code, purge=False):
    """注销账套：目录归档到 DATA_ROOT/trash/<code>-<ts> 并删除登记，返回被删登记。

    - 修复 DATA-18：停用/删除后同 code 可以重新创建（目录不再被占用）；
    - v3.5.3：默认账套 main 也允许删除（演示账套用完即删）；「至少保留一个账套」
      在 API 层（server）校验，便于运维脚本/测试直接调用本函数。
    - 备份/归档策略由调用方先做（server 应先备份再调用），本函数只负责移动目录；
    - purge=True 表示调用方已备份，直接删除目录而不保留 trash 副本。
    """
    code = (code or '').strip().lower()
    row = _raw(code)
    if not row:
        raise ValueError(f'账套不存在：{code or "(未指定)"}')
    src_dir = os.path.dirname(db.ledger_path(code))
    if os.path.isdir(src_dir):
        if purge:
            shutil.rmtree(src_dir, ignore_errors=True)
        else:
            trash = os.path.join(db.DATA_ROOT, 'trash')
            os.makedirs(trash, exist_ok=True)
            stamp = datetime.datetime.now().strftime('%Y%m%d-%H%M%S')
            dst = os.path.join(trash, f'{code}-{stamp}')
            i = 1
            while os.path.exists(dst):
                dst = os.path.join(trash, f'{code}-{stamp}-{i}')
                i += 1
            shutil.move(src_dir, dst)
            row['archived_to'] = dst
    conn = connect()
    try:
        conn.execute("DELETE FROM ledger WHERE code=?", (code,))
    finally:
        conn.close()
    return row


def rename(code, name):
    """重命名账套显示名（编码不变）；返回更新后的登记。"""
    code = (code or '').strip().lower()
    row = _raw(code)
    if not row:
        raise ValueError(f'账套不存在：{code or "(未指定)"}')
    name = (name or '').strip()
    if not name:
        raise ValueError('账套名称必填')
    if len(name) > 32:
        raise ValueError('账套名称最多 32 个字符')
    conn = connect()
    try:
        conn.execute("UPDATE ledger SET name=? WHERE code=?", (name, code))
    finally:
        conn.close()
    row['name'] = name
    return row


def _register(code, name, created_by='system'):
    conn = connect()
    try:
        conn.execute("INSERT OR IGNORE INTO ledger(code,name,created_by) VALUES(?,?,?)",
                     (code, name, created_by))
    finally:
        conn.close()


def _migrate_legacy():
    """把老版本的单库 data/books.db 搬到 ledgers/main/。"""
    legacy = os.path.join(db.DATA_ROOT, 'books.db')
    if not os.path.exists(legacy):
        return False
    target_dir = os.path.dirname(db.ledger_path('main'))
    if os.path.exists(db.ledger_path('main')):
        return False
    os.makedirs(target_dir, exist_ok=True)
    for suffix in ('', '-wal', '-shm'):
        src = legacy + suffix
        if os.path.exists(src):
            shutil.move(src, os.path.join(target_dir, os.path.basename(src)))
    for sub in ('attachments', 'backups'):
        src = os.path.join(db.DATA_ROOT, sub)
        if os.path.isdir(src):
            shutil.move(src, os.path.join(target_dir, sub))
    return True


def ensure_layout(demo=True):
    """启动时准备多账套布局，返回 (账套列表, 是否本次新建了主账套)。

    - 老库自动迁移成 main；
    - 没有任何账套时建一个空的 main（demo=True 时灌演示数据）。
    """
    os.makedirs(os.path.join(db.DATA_ROOT, 'ledgers'), exist_ok=True)
    if _migrate_legacy():
        _register('main', '主账套', 'migrate')
    created = False

    if not list_ledgers():
        path = db.ledger_path('main')
        prev = db.current_path()
        db.set_current(path)
        try:
            db.init_db(demo=demo)
        finally:
            db.set_current(prev)
        _register('main', '演示账套' if demo else '主账套', 'init')
        created = True
    else:
        # 已存在的账套也要跑一次迁移/建表，保证升级后结构一致
        for lg in list_ledgers():
            if not lg['exists']:
                continue
            prev = db.current_path()
            db.set_current(lg['path'])
            try:
                db.init_db(demo=False)
            finally:
                db.set_current(prev)
    return list_ledgers(), created


def create(code, name, admin_row, policy=None):
    """新建账套，并把创建者的登录名/密码哈希复制过去当管理员。

    这样创建者不用记第二套密码；代价是两个账套的密码各自独立演进
    （在一个账套里改密不影响另一个），这是"一账套一库"的必然结果。
    policy 从来源账套带过来（强制 2FA 策略等），避免新账套成为安全洼地。
    """
    code = (code or '').strip().lower()
    name = (name or '').strip()
    if not CODE_RE.match(code):
        raise ValueError('账套编码只能用小写字母、数字、下划线或横线，2–32 位，且以字母或数字开头')
    if code in RESERVED:
        raise ValueError('该编码为保留字，请换一个')
    if not name:
        raise ValueError('账套名称必填')
    if len(name) > 32:
        raise ValueError('账套名称最多 32 个字符')
    if get(code):
        raise ValueError(f'账套编码 {code} 已存在')
    if len(list_ledgers()) >= MAX_LEDGERS:
        raise ValueError(f'最多 {MAX_LEDGERS} 个账套')

    path = db.ledger_path(code)
    if os.path.exists(path):
        raise ValueError(f'目录 {code} 已被占用，请换一个编码')

    prev = db.current_path()
    db.set_current(path)
    try:
        db.init_db(demo=False, create_admin=False)
        conn = db.connect()
        try:
            conn.execute('BEGIN IMMEDIATE')
            conn.execute(
                "INSERT INTO app_user(login,name,pwd_hash,role,must_change_pwd,email) "
                "VALUES(?,?,?,'ADMIN',?,?)",
                (admin_row['login'], admin_row['name'], admin_row['pwd_hash'],
                 admin_row['must_change_pwd'], admin_row['email']))
            # 继承 2FA 强制策略等账套级配置，避免新账套成为安全洼地
            for k, v in (policy or {}).items():
                if v in (None, ''):
                    continue
                conn.execute("INSERT OR REPLACE INTO sys_config(key,value) VALUES(?,?)",
                             (k, str(v)))
            conn.execute('COMMIT')
        finally:
            conn.close()
    except Exception:
        shutil.rmtree(os.path.dirname(path), ignore_errors=True)
        raise
    finally:
        db.set_current(prev)

    _register(code, name, admin_row['login'])
    return get(code)


def stats():
    """每个账套的规模，用于设置页展示。"""
    out = []
    for lg in list_ledgers():
        item = dict(lg)
        item['size'] = os.path.getsize(lg['path']) if lg['exists'] else 0
        item['users'] = 0
        item['docs'] = 0
        if lg['exists']:
            prev = db.current_path()
            db.set_current(lg['path'])
            try:
                c = db.connect()
                try:
                    item['users'] = c.execute("SELECT COUNT(*) c FROM app_user").fetchone()['c']
                    item['docs'] = c.execute("SELECT COUNT(*) c FROM ar_ap_doc").fetchone()['c']
                finally:
                    c.close()
            except sqlite3.Error:
                pass
            finally:
                db.set_current(prev)
        out.append(item)
    return out
