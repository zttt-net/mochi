#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""附件：发票影像、单据凭证。文件落 data/attachments，数据库只存元信息。

修复 DATA-03：文件与数据库事务同步。
- save: 先写 `.tmp` → INSERT → 事务提交后再把 tmp 改名为正式文件；
  回滚则删除 tmp。不再"先 os.replace 再提交"，避免回滚后留下孤儿文件。
- delete: 先 DELETE 行 → 提交后再删文件，避免回滚后出现"有记录无文件"。
- purge_all: 先 DELETE 行 → 提交后再清目录。

`hooks` 传入事务钩子宿主（server 的 Handler）：含 `after_commit`/`after_rollback`
可 append 的列表，或 `add_after_commit(fn)`/`add_after_rollback(fn)` 方法。
`hooks=None`（离线工具、测试、CLI 直接调用）时退化为立即执行，保持旧行为。
"""
import base64
import binascii
import os
import re
import time
import uuid

from core import InputError
import db

ALLOWED = {'.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
           '.webp': 'image/webp', '.pdf': 'application/pdf'}
MAX_BYTES = 10 * 1024 * 1024
MAX_FILENAME = 120              # 数据库展示名长度上限（字符）
BIZ_TYPES = ('INVOICE', 'DOC', 'TXN')

# 修复 DATA-19：控制字符（CR/LF/NUL 等）不得进入文件名，否则会污染列表/导出/日志，
# 前端若把文件名当 HTML 渲染还存在注入面。
_CTRL_RE = re.compile(r'[\x00-\x1f]')


# ---------------------------------------------------------------- 事务钩子
def _register(hooks, name, fn):
    """把 fn 注册到 hooks 的 after_commit/after_rollback；hooks 不可用时返回 False。

    兼容三种形态（sec-fixer 的 Handler 两种都提供了）：
    - 对象方法 add_after_commit(fn) / add_after_rollback(fn)
    - 对象属性 after_commit / after_rollback 是 list
    - dict 的 'after_commit' / 'after_rollback'
    """
    if hooks is None:
        return False
    add = getattr(hooks, 'add_' + name, None)
    if callable(add):
        add(fn)
        return True
    lst = hooks.get(name) if isinstance(hooks, dict) else getattr(hooks, name, None)
    if not isinstance(lst, list):
        return False
    lst.append(fn)
    return True


def _remove_quietly(path):
    try:
        os.remove(path)
    except OSError:
        pass


# ---------------------------------------------------------------- 附件路径
def attachment_dir():
    return os.path.join(db.current_dir(), 'attachments')


def clean_filename(name):
    """清洗附件显示名：去目录、去控制字符、限长，保留扩展名。

    修复 DATA-19：CR/LF 等控制字符会进入列表/导出/日志，必须过滤。
    """
    name = (name or 'file').replace('\x00', ' ').replace('\\', '/').split('/')[-1].strip()
    name = _CTRL_RE.sub('', name).strip()
    if not name:
        name = 'file'
    ext = os.path.splitext(name)[1]
    stem = name[:-len(ext)] if ext else name
    stem = stem.strip() or 'file'
    room = max(1, MAX_FILENAME - len(ext))
    stem = stem[:room].rstrip() or 'file'
    return stem + ext


def _check_biz(conn, biz_type, biz_id):
    if biz_type not in BIZ_TYPES:
        raise InputError('附件类型非法')
    table = {'DOC': 'ar_ap_doc', 'TXN': 'cash_txn', 'INVOICE': 'invoice'}[biz_type]
    if not conn.execute(f"SELECT 1 FROM {table} WHERE id=?", (biz_id,)).fetchone():
        raise InputError('关联的业务对象不存在')


def save(conn, biz_type, biz_id, filename, data_b64, user_name='', hooks=None):
    """保存附件；事务提交后才把临时文件改名为正式文件。

    返回新附件 id。`hooks` 见模块文档；None 时提交语义退化为"立即落盘"。
    """
    _check_biz(conn, biz_type, biz_id)
    filename = clean_filename(filename)
    ext = os.path.splitext(filename)[1].lower()
    if ext not in ALLOWED:
        raise InputError('仅支持 PNG / JPG / WEBP / PDF')
    try:
        raw = base64.b64decode((data_b64 or '').split(',')[-1], validate=True)
    except (binascii.Error, ValueError):
        raise InputError('文件内容不合法')
    if not raw:
        raise InputError('文件为空')
    if len(raw) > MAX_BYTES:
        raise InputError('单个附件不能超过 10MB')
    # 魔数校验：扩展名可伪造，必须按文件头确认真实类型（C4 / SEC-08）
    head = raw[:12]
    magic_ok = (
        head.startswith(b'\x89PNG\r\n\x1a\n')
        or head.startswith(b'\xff\xd8\xff')
        or head.startswith(b'%PDF-')
        or (head[:4] == b'RIFF' and head[8:12] == b'WEBP')
    )
    if not magic_ok:
        raise InputError('文件内容与扩展名不符（仅接受真实的 PNG / JPG / WEBP / PDF）')

    os.makedirs(attachment_dir(), exist_ok=True)
    stored = uuid.uuid4().hex + ext
    public_id = uuid.uuid4().hex
    final_path = os.path.join(attachment_dir(), stored)
    tmp_path = final_path + '.tmp'

    # 先写临时文件并落盘（此时还没有库记录）；提交后才改名，回滚则删 tmp。
    with open(tmp_path, 'wb') as f:
        f.write(raw)
        f.flush()
        os.fsync(f.fileno())
    try:
        cur = conn.execute(
            "INSERT INTO attachment(uuid,biz_type,biz_id,filename,stored_name,size,mime,uploaded_by) "
            "VALUES(?,?,?,?,?,?,?,?)",
            (public_id, biz_type, biz_id, filename, stored, len(raw), ALLOWED[ext], user_name))
    except Exception:
        _remove_quietly(tmp_path)
        raise

    registered = _register(hooks, 'after_commit',
                           lambda: os.replace(tmp_path, final_path) if os.path.exists(tmp_path)
                           else None)
    if registered:
        _register(hooks, 'after_rollback', lambda: _remove_quietly(tmp_path))
    else:
        os.replace(tmp_path, final_path)      # 无事务钩子（离线/测试）：立即落盘
    return cur.lastrowid


def list_for(conn, biz_type, biz_id):
    rows = conn.execute(
        "SELECT * FROM attachment WHERE biz_type=? AND biz_id=? ORDER BY id DESC",
        (biz_type, biz_id)).fetchall()
    return [{'id': r['id'], 'uuid': r['uuid'], 'filename': r['filename'], 'size': r['size'],
             'mime': r['mime'], 'uploaded_by': r['uploaded_by'],
             'created_at': r['created_at'],
             'url': f"/api/attachments/{r['uuid']}/file?biz={r['biz_type']}-{r['biz_id']}",
             'is_image': (r['mime'] or '').startswith('image/')} for r in rows]


def count_map(conn, biz_type, ids):
    if not ids:
        return {}
    marks = ','.join('?' * len(ids))
    return {r['biz_id']: r['c'] for r in conn.execute(
        f"SELECT biz_id, COUNT(*) c FROM attachment WHERE biz_type=? AND biz_id IN ({marks}) "
        f"GROUP BY biz_id", (biz_type,) + tuple(ids))}


def get(conn, aid):
    return conn.execute("SELECT * FROM attachment WHERE id=?", (aid,)).fetchone()


def get_by_uuid(conn, public_id):
    return conn.execute("SELECT * FROM attachment WHERE uuid=?", (public_id,)).fetchone()


def abs_path(row):
    return os.path.join(attachment_dir(), row['stored_name'])


def delete(conn, aid, hooks=None):
    """删除附件：先删库记录，提交后再删磁盘文件（回滚不会丢文件）。"""
    row = get(conn, aid)
    if not row:
        raise InputError('附件不存在')
    conn.execute("DELETE FROM attachment WHERE id=?", (aid,))
    path = abs_path(row)
    if not _register(hooks, 'after_commit', lambda: _remove_quietly(path)):
        _remove_quietly(path)


def purge_all(conn, hooks=None):
    """清空全部附件：先删库记录，提交后再清磁盘目录；返回删除的库记录数。"""
    rows = conn.execute("SELECT stored_name FROM attachment").fetchall()
    stored = {r['stored_name'] for r in rows}
    conn.execute("DELETE FROM attachment")

    def _clean():
        directory = attachment_dir()
        if not os.path.isdir(directory):
            return
        now = time.time()
        for name in os.listdir(directory):
            full = os.path.join(directory, name)
            if not os.path.isfile(full):
                continue
            # 只清"本账套的附件 + 崩溃遗留的旧 .tmp"；1 小时内的 .tmp 可能属于
            # 另一个未提交事务，不能动，否则会把别人的提交打断成"有记录无文件"。
            if name in stored:
                _remove_quietly(full)
            elif name.endswith('.tmp'):
                try:
                    if now - os.path.getmtime(full) > 3600:
                        _remove_quietly(full)
                except OSError:
                    pass

    if not _register(hooks, 'after_commit', _clean):
        _clean()
    return len(rows)
