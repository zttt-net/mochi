#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""数据备份与恢复（zip：库 + 附件 + 元信息）。

- 自动：服务运行期间每日在 backup_hour（默认 2 点）后执行一次；
- 手动：管理员在「导入导出 → 数据备份」点「立即备份」，或 POST /api/admin/backup；
- 恢复：建议停服后执行 `python backup.py restore <文件> [--ledger code]`，
  恢复前会自动做 pre-restore 安全备份（同样含附件）。

修复 DATA-02：备份产物由裸 .db 改为 zip，内含
    books.db              —— sqlite backup API 生成的一致性快照（兼容 WAL）
    attachments/<文件>    —— 该账套附件目录全部文件
    meta.json             —— 账套 code/name、schema 版本、时间、附件文件数
恢复 zip 时会先清空目标账套 attachments/ 再写回；旧 .db 备份仍可恢复（不动附件）。

修复 DATA-13：恢复时先删目标 -wal/-shm 再写主库；写后跑 PRAGMA integrity_check；
失败自动回滚到 pre-restore 安全备份，不留半恢复现场。

CLI:
    python backup.py [backup] [--data-dir DIR] [--ledger CODE]
    python backup.py list [--data-dir DIR] [--ledger CODE]
    python backup.py restore <文件> [--data-dir DIR] [--ledger CODE] [--password 口令]
"""
import datetime
import json
import base64
import os
import re
import shutil
import sqlite3
import sys
import tempfile
import zipfile

import control
import db
from core import today

KEEP_DAYS = 7
KEEP_WEEKS = 4

DB_NAME = 'books.db'
ATTACH_DIR = 'attachments'
META_NAME = 'meta.json'
TOTP_KEY_NAME = '.totp_key'

# 备份文件名：books-YYYYmmdd-HHMMSS.zip（同秒重复时追加 -1/-2，不覆盖）
_BOOKS_RE = re.compile(r'^books-(\d{8})-(\d{6})(?:-(\d+))?\.(?:zip\.enc|zip|db)$')


def backup_dir():
    """备份目录随当前账套动态计算。

    不能做成模块级常量：--data-dir 与账套切换都会改 db 的当前路径，
    常量会停留在旧位置，备份就写到了错误的地方。
    """
    return os.path.join(db.current_dir(), 'backups')


def _now():
    return datetime.datetime.now()


def _stamp():
    return _now().strftime('%Y%m%d-%H%M%S')


def ensure_dir():
    d = backup_dir()
    os.makedirs(d, exist_ok=True)
    return d


def _remove_quietly(path):
    try:
        os.remove(path)
    except OSError:
        pass


def _unique_path(directory, name):
    """O_EXCL 占位，确保同名文件绝不覆盖（修复 DATA-11：同秒备份静默覆盖）。"""
    os.makedirs(directory, exist_ok=True)
    base, ext = os.path.splitext(name)
    i = 1
    candidate = os.path.join(directory, name)
    while True:
        try:
            fd = os.open(candidate, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
        except FileExistsError:
            candidate = os.path.join(directory, f'{base}-{i}{ext}')
            i += 1
            continue
        os.close(fd)
        return candidate


# ---------------------------------------------------------------- 底层工具
def _copy_db(src_path, dst_path):
    """用 sqlite3 backup API 做一致性快照（兼容 WAL）。"""
    src = sqlite3.connect(src_path, timeout=15)
    dst = sqlite3.connect(dst_path, timeout=15)
    try:
        src.backup(dst)
    finally:
        dst.close()
        src.close()


def _integrity_ok(path):
    try:
        c = sqlite3.connect(path, timeout=15)
        try:
            return c.execute('PRAGMA integrity_check').fetchone()[0] == 'ok'
        finally:
            c.close()
    except sqlite3.Error:
        return False


def _user_version(path):
    try:
        c = sqlite3.connect(path, timeout=15)
        try:
            return c.execute('PRAGMA user_version').fetchone()[0]
        finally:
            c.close()
    except sqlite3.Error:
        return 0


def _ledger_meta(data_dir):
    """从数据目录推断账套 code/name（单账套模式用目录名兜底）。"""
    code = os.path.basename(os.path.normpath(data_dir)) or ''
    name = code
    if code and not db.SINGLE_MODE:
        try:
            lg = control.get(code)
        except Exception:
            lg = None
        if lg:
            name = lg['name'] or code
    return code, name


# ---------------------------------------------------------------- 生成备份
def _write_zip(path, db_path, data_dir, reason='', include_totp_key=False):
    """写 zip 备份；返回附件文件数。失败时由调用方删除半成品。

    include_totp_key 默认 False：.totp_key 是 2FA 的唯一钥匙，只有加密备份
    才允许带出去。明文备份若也带上，等于把「账目 + 二次验证」一起送人。
    """
    attach_dir = os.path.join(data_dir, ATTACH_DIR)
    code, name = _ledger_meta(data_dir)
    created = _now().isoformat(timespec='seconds')
    fd, snap = tempfile.mkstemp(prefix='.snap-', suffix='.db', dir=data_dir)
    os.close(fd)
    try:
        _copy_db(db_path, snap)
        if not _integrity_ok(snap):
            raise RuntimeError('备份完整性校验失败')
        version = _user_version(snap)
        files = []
        if os.path.isdir(attach_dir):
            for fn in sorted(os.listdir(attach_dir)):
                full = os.path.join(attach_dir, fn)
                if os.path.isfile(full) and not fn.endswith('.tmp'):
                    files.append(fn)
        # TOTP 加密密钥在数据根目录，不在账套目录里；只有加密备份才带
        # 与 auth._totp_key_path() 对齐：密钥在账套目录，不在全局 DATA_ROOT
        totp_key = os.path.join(data_dir, TOTP_KEY_NAME)
        has_totp_key = bool(include_totp_key) and os.path.isfile(totp_key)
        meta = {'app': 'BooksLite', 'format': 'zip', 'created_at': created,
                'schema_version': version, 'app_schema_version': db.SCHEMA_VERSION,
                'ledger': code, 'name': name, 'reason': reason,
                'attachments': len(files), 'totp_key': has_totp_key,
                'encrypted': False}
        try:
            with zipfile.ZipFile(path, 'w', zipfile.ZIP_DEFLATED) as z:
                z.write(snap, DB_NAME)
                for fn in files:
                    z.write(os.path.join(attach_dir, fn), f'{ATTACH_DIR}/{fn}')
                if has_totp_key:
                    z.write(totp_key, TOTP_KEY_NAME)
                z.writestr(META_NAME, json.dumps(meta, ensure_ascii=False, indent=1))
        except BaseException:
            _remove_quietly(path)
            raise
    finally:
        _remove_quietly(snap)
    try:
        with zipfile.ZipFile(path) as z:
            if DB_NAME not in set(z.namelist()):
                raise RuntimeError('备份文件缺少 books.db')
    except (zipfile.BadZipFile, OSError):
        _remove_quietly(path)
        raise
    return len(files)


def _backup_password(conn=None, password=None):
    """备份口令：显式参数 > 环境变量 > sys_config，都没有则返回 None（明文备份）。"""
    if password:
        return password
    env = (os.environ.get('BOOKS_BACKUP_PASSWORD') or '').strip()
    if env:
        return env
    if conn is not None:
        try:
            v = (db.cfg(conn, 'backup_password', '') or '').strip()
            if v:
                return v
        except Exception:
            pass
    return None


def run(conn=None, reason='manual', user_name='system', db_path=None, password=None):
    """生成一份备份，返回 {file,size,reason,format,...}。

    设了备份口令就输出 `books-*.zip.enc`（含 .totp_key），备份目录里不留明文；
    没设口令则输出明文 zip，且**不包含** .totp_key —— 备份泄漏时 2FA 仍然有效。
    """
    target_db = db_path or db.current_path()
    data_dir = os.path.dirname(os.path.abspath(target_db))
    if not os.path.exists(target_db):
        raise RuntimeError(f'数据库文件不存在，无法备份: {target_db}')
    bdir = os.path.join(data_dir, 'backups')
    os.makedirs(bdir, exist_ok=True)
    pwd = _backup_password(conn, password)
    path = _unique_path(bdir, f'books-{_stamp()}.zip')
    try:
        n_attach = _write_zip(path, target_db, data_dir, reason=reason,
                              include_totp_key=bool(pwd))
        if pwd:
            with open(path, 'rb') as f:
                raw = f.read()
            enc = encrypt_package(raw, pwd)
            enc_path = path + '.enc'
            with open(enc_path, 'wb') as f:
                f.write(enc)
            _remove_quietly(path)        # 备份目录不落明文
            path = enc_path
        size = os.path.getsize(path)
    except BaseException:
        _remove_quietly(path)
        raise
    _prune(bdir)
    name = os.path.basename(path)
    fmt = 'enc' if name.endswith('.enc') else 'zip'
    if conn is not None:
        try:
            db.log_op(conn, user_name, 'BACKUP', 'SYSTEM', None,
                      f'{reason} {name}（附件 {n_attach}，{"加密" if pwd else "明文"}）')
        except Exception:
            pass
    return {'file': name, 'size': size, 'reason': reason, 'format': fmt,
            'attachments': n_attach, 'encrypted': bool(pwd)}


# ---------------------------------------------------------------- 列表 / 保留策略
def list_files(directory=None):
    """列出备份文件（.zip / .zip.enc / 遗留 .db）。"""
    d = directory or backup_dir()
    os.makedirs(d, exist_ok=True)
    out = []
    for name in os.listdir(d):
        if not (name.endswith('.zip') or name.endswith('.db')
                or name.endswith('.zip.enc')):
            continue
        path = os.path.join(d, name)
        if not os.path.isfile(path):
            continue
        try:
            st = os.stat(path)
        except OSError:
            continue
        out.append({'name': name, 'size': st.st_size, 'mtime': st.st_mtime,
                    'at': datetime.datetime.fromtimestamp(st.st_mtime)
                    .strftime('%Y-%m-%d %H:%M:%S'),
                    'format': ('enc' if name.endswith('.enc')
                               else 'zip' if name.endswith('.zip') else 'db')})
    return sorted(out, key=lambda x: x['mtime'], reverse=True)


def _name_time(name):
    """从文件名解析备份时间（修复 DATA-14：不再用 mtime 判定）。"""
    m = _BOOKS_RE.match(name)
    if not m:
        return None
    try:
        return datetime.datetime.strptime(m.group(1) + m.group(2), '%Y%m%d%H%M%S')
    except ValueError:
        return None


def _prune(directory=None):
    """按文件名时间戳保留：最近 7 天每日最新 + 最近 4 周每周最新 + 今天全部。

    修复 DATA-14：
    - mtime 可被复制/解压/时区改乱，改为解析文件名里的时间戳；
    - 今天的所有备份都保留（连续手动备份不再被静默清掉）；
    - 未来时间（时钟回拨/错误时间戳）归入最新并保留，不参与清理；
    - pre-restore-* 安全备份不在此清理范围内（灾难恢复锚点）。
    """
    d = directory or backup_dir()
    if not os.path.isdir(d):
        return
    items = []
    for name in os.listdir(d):
        ts = _name_time(name)
        if ts is None:
            continue
        items.append({'name': name, 'ts': ts})
    if not items:
        return
    today_date = _now().date()
    keep = set()
    by_day = {}
    for f in items:
        by_day.setdefault(f['ts'].date(), []).append(f)
    for day, group in by_day.items():
        if day >= today_date:                  # 今天全部 + 未来时间全部保留
            keep.update(x['name'] for x in group)
    for day, group in by_day.items():
        delta = (today_date - day).days
        if 1 <= delta < KEEP_DAYS:             # 最近 7 天（今天已全留）每天留最新一份
            keep.add(max(group, key=lambda x: x['ts'])['name'])
    by_week = {}
    for f in items:
        by_week.setdefault(f['ts'].isocalendar()[:2], []).append(f)
    for wk in sorted(by_week, reverse=True)[:KEEP_WEEKS]:
        keep.add(max(by_week[wk], key=lambda x: x['ts'])['name'])
    for f in items:
        if f['name'] not in keep:
            _remove_quietly(os.path.join(d, f['name']))


def _cfg_int(conn, key, default):
    try:
        return int(db.cfg(conn, key, str(default)))
    except (TypeError, ValueError):
        return default


def should_run_daily(conn):
    """每日只在 backup_hour 之后跑一次；用 sys_config 记录最后备份日期。"""
    hour = _cfg_int(conn, 'backup_hour', 2)
    now = _now()
    if now.hour < hour:
        return False
    return db.cfg(conn, 'last_backup_date', '') != now.date().isoformat()


def mark_ran(conn):
    conn.execute("INSERT OR REPLACE INTO sys_config(key,value) VALUES('last_backup_date',?)",
                 (today(),))


# ---------------------------------------------------------------- 恢复
def _restore_target(db_path, ledger):
    """计算恢复目标库文件与目录；ledger 指定时校验账套已登记且数据目录存在。"""
    code = (ledger or '').strip().lower()
    if code:
        lg = control.get(code)
        if not lg:
            raise SystemExit(f'账套不存在或已停用: {code}')
        ledger_dir = os.path.dirname(lg['path'])
        if not os.path.isdir(ledger_dir):
            raise SystemExit(f'账套 {code} 的数据目录不存在: {ledger_dir}')
        target = lg['path']
    else:
        target = db_path or db.current_path()
    target = os.path.abspath(target)
    target_dir = os.path.dirname(target)
    if not os.path.isdir(target_dir):
        os.makedirs(target_dir, exist_ok=True)
    return target, target_dir


def _extract_zip(src, dest):
    """解压并校验 zip 路径安全；返回 (db 路径, attachments 路径, meta)。"""
    try:
        z = zipfile.ZipFile(src)
    except zipfile.BadZipFile as e:
        raise SystemExit(f'备份文件不是合法的 zip: {src} ({e})')
    with z:
        names = z.namelist()
        if DB_NAME not in names:
            raise SystemExit(f'备份文件缺少 {DB_NAME}: {src}')
        for n in names:
            if n.startswith('/') or n.startswith('\\') or '\\' in n or '..' in n.split('/'):
                raise SystemExit(f'备份文件包含非法路径: {n}')
        z.extractall(dest)
        meta = {}
        if META_NAME in names:
            try:
                meta = json.loads(z.read(META_NAME).decode('utf-8'))
            except (ValueError, UnicodeDecodeError):
                meta = {}
    # zip 备份即使附件为空也返回 attachments 路径：恢复时会先清空目标附件目录
    totp = os.path.join(dest, TOTP_KEY_NAME) if TOTP_KEY_NAME in names else None
    return os.path.join(dest, DB_NAME), os.path.join(dest, ATTACH_DIR), meta, totp


def _replace_attachments(target_dir, src_attach):
    """先清空目标 attachments/，再写入备份里的附件；返回还原文件数。"""
    dst = os.path.join(target_dir, ATTACH_DIR)
    os.makedirs(dst, exist_ok=True)
    for name in os.listdir(dst):
        full = os.path.join(dst, name)
        if os.path.isfile(full):
            _remove_quietly(full)
    n = 0
    if src_attach and os.path.isdir(src_attach):
        for name in os.listdir(src_attach):
            s = os.path.join(src_attach, name)
            if os.path.isfile(s):
                shutil.copy2(s, os.path.join(dst, name))
                n += 1
    return n


def _safety_password(target_db, password=None):
    if password:
        return password
    env = (os.environ.get('BOOKS_BACKUP_PASSWORD') or '').strip()
    if env:
        return env
    if not os.path.exists(target_db):
        return None
    c = sqlite3.connect(target_db, timeout=15)
    try:
        return _backup_password(c)
    finally:
        c.close()


def _safety_backup(target_db, target_dir, password=None):
    """恢复前安全备份；配置了备份口令时与普通备份使用相同加密策略。"""
    if not os.path.exists(target_db):
        return None
    bdir = os.path.join(target_dir, 'backups')
    os.makedirs(bdir, exist_ok=True)
    path = _unique_path(bdir, f'pre-restore-{_stamp()}.zip')
    enc_path = path + '.enc'
    pwd = _safety_password(target_db, password)
    try:
        _write_zip(path, target_db, target_dir, reason='pre-restore',
                   include_totp_key=bool(pwd))
        if pwd:
            with open(path, 'rb') as f:
                raw = f.read()
            with open(enc_path, 'wb') as f:
                f.write(encrypt_package(raw, pwd))
            _remove_quietly(path)
            if os.path.exists(path):
                raise RuntimeError('无法删除恢复前安全备份的明文副本')
            path = enc_path
    except BaseException:
        _remove_quietly(path)
        _remove_quietly(enc_path)
        raise
    return path


def _rollback_restore(safety, target_db, target_dir, password=None):
    """用 pre-restore 安全备份回滚失败的恢复。"""
    if not safety:
        for suffix in ('', '-wal', '-shm'):
            _remove_quietly(target_db + suffix)
        return
    tmp = tempfile.mkdtemp(prefix='rollback-', dir=target_dir)
    try:
        src = safety
        if safety.lower().endswith('.enc'):
            if not password:
                raise RuntimeError('安全备份已加密，但缺少回滚口令')
            with open(safety, 'rb') as f:
                raw = f.read()
            src = os.path.join(tmp, 'safety.zip')
            with open(src, 'wb') as f:
                f.write(decrypt_package(raw, password))
        src_db, src_attach, _m, src_totp = _extract_zip(src, tmp)
        for suffix in ('-wal', '-shm'):
            _remove_quietly(target_db + suffix)
        _copy_db(src_db, target_db)
        _replace_attachments(target_dir, src_attach)
        if src_totp and os.path.isfile(src_totp):
            dst_key = os.path.join(target_dir, TOTP_KEY_NAME)
            shutil.copy2(src_totp, dst_key)
            try:
                os.chmod(dst_key, 0o600)
            except OSError:
                pass
        if not _integrity_ok(target_db):
            raise RuntimeError('回滚后的数据库完整性校验失败')
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def restore(src, db_path=None, ledger=None, password=None):
    """恢复备份到目标账套，返回 {target,safety,format,attachments,ledger}。

    - src 支持 .zip（新格式）与旧 .db；
    - 先做 pre-restore 安全备份，再校验源备份，校验不过不碰目标库；
    - 先删目标 -wal/-shm 再覆盖主库（修复 DATA-13 崩溃窗口）；
    - zip 备份恢复时先清空目标 attachments/ 再还原；
    - 恢复后跑 integrity_check，失败自动回滚到 pre-restore。
    """
    src = os.path.abspath(os.path.expanduser(src))
    if not os.path.isfile(src):
        raise SystemExit(f'备份文件不存在: {src}')
    target_db, target_dir = _restore_target(db_path, ledger)
    tmpdir = tempfile.mkdtemp(prefix='restore-', dir=target_dir)
    try:
        # 加密备份：先解密成临时 zip 再走原流程
        if src.lower().endswith('.enc'):
            pwd = password or (os.environ.get('BOOKS_BACKUP_PASSWORD') or '').strip()
            if not pwd:
                raise SystemExit('该备份已加密，请用 --password 指定解密口令')
            with open(src, 'rb') as f:
                raw = f.read()
            plain = decrypt_package(raw, pwd)
            src = os.path.join(tmpdir, 'decrypted.zip')
            with open(src, 'wb') as f:
                f.write(plain)
        fmt = 'zip' if src.lower().endswith('.zip') else 'db'
        if fmt == 'zip':
            src_db, src_attach, _meta, src_totp = _extract_zip(src, tmpdir)
        else:
            src_db, src_attach, src_totp = src, None, None
        if not _integrity_ok(src_db):
            raise SystemExit(f'备份文件完整性校验失败: {src}')
        src_version = _user_version(src_db)
        if src_version > db.SCHEMA_VERSION:
            raise SystemExit(
                f'备份结构版本 v{src_version} 高于当前程序 v{db.SCHEMA_VERSION}，拒绝恢复')
        safety_pwd = _safety_password(target_db, password)
        safety = _safety_backup(target_db, target_dir, password=safety_pwd)
        n_attach = 0
        try:
            for suffix in ('-wal', '-shm'):
                _remove_quietly(target_db + suffix)
            _copy_db(src_db, target_db)
            if src_attach is not None:
                n_attach = _replace_attachments(target_dir, src_attach)
            # 还原 TOTP 密钥：不带回去的话，恢复后所有人都登不进 2FA
            if src_totp and os.path.isfile(src_totp):
                # 只还原到目标账套目录：写回全局位置会顶掉其他账套的 2FA 密钥
                dst_key = os.path.join(target_dir, TOTP_KEY_NAME)
                shutil.copy2(src_totp, dst_key)
                try:
                    os.chmod(dst_key, 0o600)
                except OSError:
                    pass
            if not _integrity_ok(target_db):
                raise RuntimeError('恢复后完整性校验失败，已回滚到恢复前状态')
        except BaseException as original:
            try:
                _rollback_restore(safety, target_db, target_dir, password=safety_pwd)
            except Exception as rollback_error:
                raise RuntimeError(
                    f'恢复失败，且自动回滚失败：{rollback_error}。'
                    f'请立即停服并人工恢复安全备份：{safety or "(无)"}') from original
            raise
    finally:
        shutil.rmtree(tmpdir, ignore_errors=True)
    return {'target': target_db, 'safety': safety, 'format': fmt,
            'attachments': n_attach, 'ledger': (ledger or '').strip().lower() or None}


# ---------------------------------------------------------------- CLI
def _parse_opts(argv):
    opts = {'data_dir': None, 'ledger': None, 'password': None}
    rest = []
    i = 0
    while i < len(argv):
        a = argv[i]
        if a in ('--data-dir', '--data_dir'):
            if i + 1 >= len(argv):
                raise SystemExit('--data-dir 需要一个目录')
            opts['data_dir'] = argv[i + 1]
            i += 2
            continue
        if a in ('--ledger', '-l'):
            if i + 1 >= len(argv):
                raise SystemExit('--ledger 需要一个账套编码')
            opts['ledger'] = argv[i + 1]
            i += 2
            continue
        if a in ('--password', '--pass'):
            if i + 1 >= len(argv):
                raise SystemExit('--password 需要一个口令')
            opts['password'] = argv[i + 1]
            i += 2
            continue
        if a.startswith('--data-dir='):
            opts['data_dir'] = a.split('=', 1)[1]
        elif a.startswith('--ledger='):
            opts['ledger'] = a.split('=', 1)[1]
        elif a.startswith('--password='):
            opts['password'] = a.split('=', 1)[1]
        else:
            rest.append(a)
        i += 1
    return opts, rest


def _prepare_cli(opts, need_db=True):
    """按 CLI 选项切到目标数据目录/账套；返回账套 code（未指定时 None）。"""
    if opts.get('data_dir'):
        db.set_data_root(opts['data_dir'])
    code = (opts.get('ledger') or '').strip().lower()
    if not code:
        return None
    lg = control.get(code)
    if not lg:
        raise SystemExit(f'账套不存在或已停用: {code}')
    if need_db and not lg['exists']:
        raise SystemExit(f'账套 {code} 的数据库文件缺失，无法执行该操作')
    db.set_current(lg['path'])
    return code


def main(argv=None):
    argv = list(argv if argv is not None else sys.argv[1:])
    cmd = argv[0] if argv else 'backup'
    opts, rest = _parse_opts(argv[1:])
    if cmd == 'list':
        _prepare_cli(opts, need_db=False)
        rows = list_files()
        if not rows:
            print(f'（没有备份）{backup_dir()}')
            return
        for f in rows:
            print(f"{f['at']}  {f['size']:>10}  {f['name']}")
        return
    if cmd == 'backup':
        _prepare_cli(opts, need_db=True)
        res = run(reason='cli')
        print(f"已备份: {os.path.join(backup_dir(), res['file'])}"
              f"（{res['size']} 字节，附件 {res['attachments']} 个，格式 {res['format']}）")
        return
    if cmd == 'restore':
        if len(rest) != 1:
            raise SystemExit(
                '用法: python backup.py restore <备份文件> [--data-dir DIR] [--ledger CODE]')
        code = _prepare_cli(opts, need_db=False)
        res = restore(rest[0], ledger=code, password=opts.get('password'))
        print(f"已恢复: {res['target']}")
        print(f"格式: {res['format']}    附件: {res['attachments']} 个"
              + (f"    账套: {res['ledger']}" if res['ledger'] else ''))
        if res['safety']:
            print(f'恢复前的数据已备份到: {res["safety"]}')
        else:
            print('恢复前目标库不存在，无需安全备份。')
        print('请重启服务。')
        return
    raise SystemExit('用法: python backup.py [backup|list|restore <文件>] '
                     '[--data-dir DIR] [--ledger CODE]')


if __name__ == '__main__':
    main()


# ---------------------------------------------------------------- 数据导出（可加密）
def _fernet(password, salt):
    """用 PBKDF2 派生密钥，再用 Fernet 加密（依赖 cryptography）。"""
    from cryptography.fernet import Fernet
    from cryptography.hazmat.primitives import hashes
    from cryptography.hazmat.primitives.kdf.pbkdf2 import PBKDF2HMAC
    kdf = PBKDF2HMAC(algorithm=hashes.SHA256(), length=32, salt=salt, iterations=200_000)
    return Fernet(base64.urlsafe_b64encode(kdf.derive(password.encode('utf-8'))))


def encrypt_package(data, password):
    """口令加密导出包：BLENC1 | 16B salt | Fernet token。"""
    try:
        import cryptography  # noqa: F401
    except ImportError:
        raise RuntimeError('未安装 cryptography，无法加密导出；'
                           '请先 pip install cryptography，或取消勾选加密')
    salt = os.urandom(16)
    return b'BLENC1' + salt + _fernet(password, salt).encrypt(data)


def decrypt_package(data, password):
    """解开口令加密的导出包（BLENC1 格式）。"""
    try:
        import cryptography  # noqa: F401
    except ImportError:
        raise RuntimeError('未安装 cryptography，无法解密：pip install cryptography')
    if not data.startswith(b'BLENC1'):
        raise RuntimeError('不是本系统加密的备份文件（缺少 BLENC1 头）')
    salt, token = data[6:22], data[22:]
    try:
        return _fernet(password, salt).decrypt(token)
    except Exception:
        raise RuntimeError('解密失败：口令错误或文件已损坏')


def export_package(conn, user_name='system', password=None, db_path=None):
    """生成一份可直接下载的数据包，返回 (bytes, filename)。

    加密由 run() 统一处理（含系统级备份口令），这里不再二次加密，
    否则会得到「加密文件再加密一次」的产物。同时在 backups/ 留一份本地留档。
    """
    info = run(conn, reason='export', user_name=user_name, db_path=db_path,
               password=password)
    src = os.path.join(os.path.dirname(os.path.abspath(db_path or db.current_path())),
                       'backups', info['file'])
    with open(src, 'rb') as f:
        return f.read(), info['file']
