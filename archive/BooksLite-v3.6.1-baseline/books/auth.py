#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""认证与授权：PBKDF2 密码、服务端会话、角色校验、登录限流。"""
import base64
import hashlib
import hmac
import os
import re
import secrets
import shutil
import struct
import sys
import time
from datetime import datetime, timedelta, timezone

from core import InputError

ROLES = ('CLERK', 'APPROVER', 'ADMIN')
ROLE_NAME = {'CLERK': '录入员', 'APPROVER': '审核员', 'ADMIN': '管理员'}
RANK = {'CLERK': 1, 'APPROVER': 2, 'ADMIN': 3}

SESSION_DAYS = 7
PBKDF2_ITER = 200_000
COOKIE_NAME = 'sid'
LOGIN_MAX = 32
NAME_MAX = 32

MAX_FAILS = 5
FAIL_WINDOW = 300      # 5 分钟内
LOCK_SECONDS = 300     # 锁定 5 分钟

# TOTP 全局失败上限：按用户累计，避免"无限新建挑战 → 每挑战 5 次"绕过限流
TOTP_MAX_FAILS = 10
TOTP_FAIL_WINDOW = 900     # 15 分钟
TOTP_LOCK_SECONDS = 900



class AuthError(Exception):
    def __init__(self, msg, code=401):
        super().__init__(msg)
        self.msg = msg
        self.code = code


# ---------------------------------------------------------------- 密码
def hash_password(pwd):
    salt = secrets.token_bytes(16)
    dk = hashlib.pbkdf2_hmac('sha256', pwd.encode('utf-8'), salt, PBKDF2_ITER)
    return f'pbkdf2_sha256${PBKDF2_ITER}${salt.hex()}${dk.hex()}'


def verify_password(pwd, stored):
    try:
        algo, it, salt, digest = stored.split('$')
        if algo != 'pbkdf2_sha256':
            return False
        dk = hashlib.pbkdf2_hmac('sha256', pwd.encode('utf-8'),
                                 bytes.fromhex(salt), int(it))
        return hmac.compare_digest(dk.hex(), digest)
    except (ValueError, TypeError):
        return False


def validate_password(pwd):
    if not pwd or len(pwd) < 8:
        raise InputError('密码至少 8 位')
    if len(pwd) > 128:
        raise InputError('密码过长')
    if pwd.isdigit() or pwd.isalpha():
        raise InputError('密码需同时包含字母和数字')


# 固定假哈希：仅用于"用户不存在"分支做等成本校验，防止登录时序枚举。
_DUMMY_HASH = None


def _dummy_hash():
    global _DUMMY_HASH
    if _DUMMY_HASH is None:
        _DUMMY_HASH = hash_password('books-lite-timing-equalizer')
    return _DUMMY_HASH


# ---------------------------------------------------------------- 限流（持久化）
def _now_iso():
    return _iso(datetime.now(timezone.utc))


def lock_remaining(conn, key, max_fails=MAX_FAILS, window=FAIL_WINDOW,
                   lock_seconds=LOCK_SECONDS):
    now = datetime.now(timezone.utc)
    since = _iso(now - timedelta(seconds=window))
    rows = conn.execute(
        "SELECT at FROM auth_attempt WHERE key=? AND at>? ORDER BY at",
        (key, since)).fetchall()
    if len(rows) >= max_fails:
        try:
            last = datetime.fromisoformat(rows[-1]['at'])
        except (ValueError, TypeError):
            return lock_seconds
        remain = int(lock_seconds - (now - last).total_seconds())
        return max(remain, 0)
    return 0


def record_fail(conn, key):
    conn.execute("INSERT INTO auth_attempt(key,at) VALUES(?,?)", (key, _now_iso()))


def clear_fail(conn, key):
    conn.execute("DELETE FROM auth_attempt WHERE key=?", (key,))


# ---------------------------------------------------------------- 用户
def check_login_name(login):
    """登录名规范化与校验：小写字母/数字/点/下划线/横线，3–32 位。

    不限制长度的后果是用户列表被一条记录撑爆，op_log 里的 user_name 也会失控。
    """
    v = (login or '').strip().lower()
    if len(v) < 3:
        raise InputError('登录名至少 3 位')
    if len(v) > LOGIN_MAX:
        raise InputError(f'登录名最多 {LOGIN_MAX} 位')
    if not re.fullmatch(r'[a-z0-9][a-z0-9._-]*', v):
        raise InputError('登录名只能用小写字母、数字、点、下划线或横线，且以字母或数字开头')
    return v


def check_display_name(name, fallback=''):
    v = (name or '').strip() or (fallback or '').strip()
    if not v:
        raise InputError('姓名必填')
    if len(v) > NAME_MAX:
        raise InputError(f'姓名最多 {NAME_MAX} 个字符')
    return v


def create_user(conn, login, name, pwd, role, must_change=0, email=None):
    login = check_login_name(login)
    if role not in ROLES:
        raise InputError('角色非法')
    validate_password(pwd)
    try:
        cur = conn.execute(
            "INSERT INTO app_user(login,name,pwd_hash,role,must_change_pwd,email) "
            "VALUES(?,?,?,?,?,?)",
            (login, check_display_name(name, login), hash_password(pwd), role,
             1 if must_change else 0, (email or '').strip() or None))
    except Exception:
        raise InputError(f'登录名 {login} 已存在')
    return cur.lastrowid


def authenticate(conn, login, pwd, ip=''):
    name = (login or '').strip().lower()
    key = f'{ip}|{name}'
    # 账号维度另计一份：只按 IP 计的话，攻击者换 IP 就能无限试同一账号（C4）
    acct_key = f'acct|{name}'
    remain = max(lock_remaining(conn, key), lock_remaining(conn, acct_key))
    if remain:
        raise AuthError(f'登录失败次数过多，请 {remain} 秒后重试', 429)
    row = conn.execute("SELECT * FROM app_user WHERE login=? AND is_active=1",
                       ((login or '').strip().lower(),)).fetchone()
    if not row:
        # 用户不存在时也跑一次同成本的 PBKDF2，避免响应时间差泄露账号是否存在（SEC-02）
        verify_password(pwd or '', _dummy_hash())
        raise AuthError('登录名或密码错误', 401)
    if not verify_password(pwd or '', row['pwd_hash']):
        # 失败计数由 _dispatch 在回滚后用独立连接写入，避免被事务回滚
        raise AuthError('登录名或密码错误', 401)
    clear_fail(conn, key)
    clear_fail(conn, acct_key)
    return row


def set_password(conn, user_id, new_pwd):
    validate_password(new_pwd)
    conn.execute("UPDATE app_user SET pwd_hash=?, must_change_pwd=0 WHERE id=?",
                 (hash_password(new_pwd), user_id))


# ---------------------------------------------------------------- 会话
def _iso(dt):
    return dt.replace(microsecond=0).isoformat()


def create_session(conn, user_id, ip=''):
    """签发会话：库里只存 sha256(token)，即使拿到库/备份也无法直接当 cookie 用。"""
    token = secrets.token_urlsafe(32)
    expires = _iso(datetime.now(timezone.utc) + timedelta(days=SESSION_DAYS))
    conn.execute("INSERT INTO user_session(token,user_id,expires_at,ip) VALUES(?,?,?,?)",
                 (hash_token(token), user_id, expires, ip))
    return token, expires


def get_session(conn, token):
    if not token:
        return None
    now = _iso(datetime.now(timezone.utc))
    return conn.execute(
        "SELECT u.*, s.token FROM user_session s JOIN app_user u ON u.id=s.user_id "
        "WHERE s.token=? AND s.expires_at>? AND u.is_active=1",
        (hash_token(token), now)).fetchone()


def delete_session(conn, token):
    if not token:
        return
    conn.execute("DELETE FROM user_session WHERE token=?", (hash_token(token),))


def purge_expired(conn):
    now = _iso(datetime.now(timezone.utc))
    conn.execute("DELETE FROM user_session WHERE expires_at<=?", (now,))
    conn.execute("DELETE FROM password_reset WHERE expires_at<=? OR "
                 "(used_at IS NOT NULL AND created_at < datetime('now','-7 day'))", (now,))
    conn.execute("DELETE FROM login_challenge WHERE expires_at<=? OR "
                 "(used_at IS NOT NULL AND created_at < datetime('now','-1 day'))", (now,))
    conn.execute("DELETE FROM auth_attempt WHERE at < datetime('now','-1 day')")
    # 防重放表每成功登录写一行（每 30s 最多一行/用户），长期不清理会无限增长。
    # used_at 是 localtime，取 -2 天留足时区余量。
    conn.execute("DELETE FROM totp_used WHERE used_at < datetime('now','-2 day')")


# ---------------------------------------------------------------- 密码找回 / TOTP
TOTP_STEP = 30
TOTP_DIGITS = 6
TOTP_WINDOW = 1
RESET_MINUTES = 15
CHALLENGE_MINUTES = 5
_RECOVERY_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'


def new_token():
    return secrets.token_urlsafe(32)


def hash_token(token):
    return hashlib.sha256((token or '').encode('utf-8')).hexdigest()


def _expires(minutes):
    return _iso(datetime.now(timezone.utc) + timedelta(minutes=minutes))


def create_password_reset(conn, user_id, ip=''):
    token = new_token()
    now = _iso(datetime.now(timezone.utc))
    conn.execute("UPDATE password_reset SET used_at=? WHERE user_id=? AND used_at IS NULL",
                 (now, user_id))
    conn.execute("INSERT INTO password_reset(user_id,token_hash,expires_at,ip) "
                 "VALUES(?,?,?,?)",
                 (user_id, hash_token(token), _expires(RESET_MINUTES), ip))
    return token


def consume_password_reset(conn, token):
    if not token:
        return None
    now = _iso(datetime.now(timezone.utc))
    cur = conn.execute(
        "UPDATE password_reset SET used_at=? WHERE token_hash=? AND used_at IS NULL "
        "AND expires_at>?", (now, hash_token(token), now))
    if cur.rowcount != 1:
        return None
    return conn.execute("SELECT user_id FROM password_reset WHERE token_hash=?",
                        (hash_token(token),)).fetchone()['user_id']


def create_login_challenge(conn, user_id, ip=''):
    token = new_token()
    conn.execute("INSERT INTO login_challenge(user_id,token_hash,expires_at,ip) "
                 "VALUES(?,?,?,?)",
                 (user_id, hash_token(token), _expires(CHALLENGE_MINUTES), ip))
    return token


def get_login_challenge(conn, token):
    """只读取挑战，不标记使用；验证码通过后再 mark。"""
    if not token:
        return None
    now = _iso(datetime.now(timezone.utc))
    return conn.execute(
        "SELECT id,user_id,ip FROM login_challenge WHERE token_hash=? AND used_at IS NULL "
        "AND expires_at>?", (hash_token(token), now)).fetchone()


def mark_login_challenge_used(conn, challenge_id):
    """原子标记一次性挑战；返回 False 表示已被并发请求使用。"""
    cur = conn.execute("UPDATE login_challenge SET used_at=? "
                       "WHERE id=? AND used_at IS NULL",
                       (_iso(datetime.now(timezone.utc)), challenge_id))
    return cur.rowcount == 1


def revoke_user_sessions(conn, user_id):
    conn.execute("DELETE FROM user_session WHERE user_id=?", (user_id,))


def generate_totp_secret():
    return base64.b32encode(secrets.token_bytes(20)).decode('ascii').rstrip('=')


# ---------------------------------------------------------------- TOTP 密钥加密
# 库里存 `enc:v1:<Fernet token>`；密钥优先级：
#   1) 环境变量 BOOKS_TOTP_KEY（32 字节 urlsafe base64，与库/备份分离保存）
#   2) 数据目录下 .totp_key（首次自动生成，chmod 0600）
# 兼容历史明文：无前缀的旧数据按明文读取，并在读取时透明迁移为加密存储。
# 没装 cryptography 时降级为 `plain:` 前缀明文并打印告警（可用，但不安全）。
TOTP_ENC_PREFIX = 'enc:v1:'
TOTP_PLAIN_PREFIX = 'plain:'
TOTP_KEY_ENV = 'BOOKS_TOTP_KEY'
TOTP_KEY_FILE = '.totp_key'

_HAVE_CRYPTO = None
_TOTP_FERNET = None
_TOTP_KEY_SOURCE = None
_TOTP_CACHE_READY = False
_TOTP_CACHE_KEY = None
_TOTP_PLAIN_WARNED = False


def _totp_reset_cache():
    """仅供测试/密钥轮换使用：下次调用重新加载密钥。"""
    global _HAVE_CRYPTO, _TOTP_FERNET, _TOTP_KEY_SOURCE, _TOTP_CACHE_READY
    global _TOTP_CACHE_KEY
    _HAVE_CRYPTO = None
    _TOTP_FERNET = None
    _TOTP_KEY_SOURCE = None
    _TOTP_CACHE_READY = False
    _TOTP_CACHE_KEY = None


def _have_crypto():
    global _HAVE_CRYPTO
    if _HAVE_CRYPTO is None:
        try:
            import cryptography.fernet  # noqa: F401
            _HAVE_CRYPTO = True
        except ImportError:
            _HAVE_CRYPTO = False
    return _HAVE_CRYPTO


def _totp_key_path():
    """每个账套一把密钥：放在账套数据目录，而非全局 DATA_ROOT。

    全局单密钥的后果是「任意一份加密备份 + 口令 = 解开所有账套的 2FA」，
    且恢复覆盖全局文件会让别的账套全员登不上。
    """
    import db as _db
    return os.path.join(_db.current_dir(), TOTP_KEY_FILE)


def _legacy_key_path():
    import db as _db
    return os.path.join(_db.DATA_ROOT, TOTP_KEY_FILE)


def _read_or_create_key_file():
    """读取数据目录下的 .totp_key；没有就生成 32 字节随机密钥并 0600 落盘。

    注意：密钥是**原始二进制**，不能对读到的内容直接 `.strip()`。
    32 字节随机值里首/尾字节落在空白字符集（0x09-0x0D/0x20）的概率约 4.6%，
    strip 会截断成 31 字节 → 长度校验失败 → 重启后解密全部失败（2FA 永久丢失）。
    所以：长度正好 32 字节就原样使用；只有明显带换行的文本形式才 strip 后解析。
    """
    path = _totp_key_path()
    legacy = _legacy_key_path()
    if (not os.path.isfile(path) and os.path.isfile(legacy)
            and os.path.abspath(path) != os.path.abspath(legacy)):
        # 老部署升级：把全局密钥复制到当前账套目录（保留旧文件供其他账套用）
        try:
            os.makedirs(os.path.dirname(path) or '.', exist_ok=True)
            shutil.copy2(legacy, path)
            os.chmod(path, 0o600)
        except OSError:
            path = legacy
    try:
        with open(path, 'rb') as f:
            data = f.read()
        if len(data) == 32:
            return data
        # 少数编辑器/拷贝方式会在末尾补一个换行：32 字节 + \n
        if len(data) == 33 and data.endswith(b'\n'):
            return data[:-1]
        txt = data.strip()
        if len(txt) == 32:      # 32 字符文本密钥（非标准，兼容手工放置）
            return txt
        # 或者被误写成 base64 文本
        raw = base64.urlsafe_b64decode(txt)
        if len(raw) == 32:
            return raw
        raise ValueError('密钥长度非法（.totp_key 必须是 32 字节二进制或 32 字节 base64）')
    except FileNotFoundError:
        raw = secrets.token_bytes(32)
        os.makedirs(os.path.dirname(path) or '.', exist_ok=True)
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        try:
            os.write(fd, raw)
        finally:
            os.close(fd)
        try:
            os.chmod(path, 0o600)
        except OSError:
            pass
        return raw
    except (ValueError, OSError):
        # 文件损坏：直接抛给调用方，不能悄悄重新生成（那样旧密钥就永久解不开了）
        raise


def _load_fernet():
    """加载 Fernet 实例；无 cryptography 时返回 None。"""
    global _TOTP_FERNET, _TOTP_KEY_SOURCE, _TOTP_CACHE_READY, _TOTP_CACHE_KEY
    env = (os.environ.get(TOTP_KEY_ENV) or '').strip()
    cache_key = ('env', env) if env else ('file', _totp_key_path())
    if _TOTP_CACHE_READY:
        # 测试/调用方显式固定了实例（None 表示禁用），尊重之
        if _TOTP_FERNET is None:
            return None
        if _TOTP_CACHE_KEY == cache_key:
            return _TOTP_FERNET
    _TOTP_CACHE_READY = True
    _TOTP_CACHE_KEY = cache_key
    if not _have_crypto():
        return None
    from cryptography.fernet import Fernet
    key = None
    if env:
        try:
            key = base64.urlsafe_b64decode(env.encode('ascii'))
        except Exception:
            key = None
        if not key or len(key) != 32:
            raise RuntimeError(
                f'{TOTP_KEY_ENV} 格式非法：需为 32 字节的 urlsafe base64（44 个字符左右）')
        _TOTP_KEY_SOURCE = 'env'
    else:
        key = _read_or_create_key_file()
        _TOTP_KEY_SOURCE = 'file'
    _TOTP_FERNET = Fernet(base64.urlsafe_b64encode(key))
    return _TOTP_FERNET


def totp_key_source():
    """返回当前密钥来源：'env' / 'file' / None（未加载）。"""
    _load_fernet()
    return _TOTP_KEY_SOURCE


def totp_crypto_mode():
    """'fernet' = 加密存储；'plain' = 未安装 cryptography 的降级明文模式。"""
    return 'fernet' if _have_crypto() else 'plain'


def is_encrypted_totp_secret(value):
    return bool(value) and str(value).startswith(TOTP_ENC_PREFIX)


def _warn_plain_storage():
    global _TOTP_PLAIN_WARNED
    if _TOTP_PLAIN_WARNED:
        return
    _TOTP_PLAIN_WARNED = True
    # 不用 emoji：Windows GBK 控制台会 UnicodeEncodeError
    msg = ('[警告] 未安装 cryptography：TOTP 密钥将以明文（plain: 前缀）存库，'
           '拿到数据库/备份即可离线生成验证码；请 pip install cryptography 并重置 2FA。')
    try:
        print(msg, file=sys.stderr, flush=True)
    except Exception:
        pass


def encrypt_totp_secret(secret):
    """把明文 TOTP 密钥转成可入库的字符串。"""
    plain = (secret or '').strip()
    if not plain:
        return ''
    if not _have_crypto():
        _warn_plain_storage()
        return TOTP_PLAIN_PREFIX + plain
    f = _load_fernet()
    if f is None:
        _warn_plain_storage()
        return TOTP_PLAIN_PREFIX + plain
    return TOTP_ENC_PREFIX + f.encrypt(plain.encode('utf-8')).decode('ascii')


def decrypt_totp_secret(value):
    """解密库里的 totp_secret；无法解密返回 None。

    兼容历史明文：没有前缀的旧数据原样返回。
    """
    raw = '' if value is None else str(value)
    if not raw.strip():
        return None
    if raw.startswith(TOTP_ENC_PREFIX):
        try:
            f = _load_fernet()
        except Exception:
            # 密钥配置错误（如 BOOKS_TOTP_KEY 非法）：启动自检会告警，
            # 这里按"无法解密"处理，避免每个登录请求都 500。
            return None
        if f is None:
            return None
        try:
            return f.decrypt(raw[len(TOTP_ENC_PREFIX):].encode('ascii')).decode('utf-8')
        except Exception:
            return None
    if raw.startswith(TOTP_PLAIN_PREFIX):
        return raw[len(TOTP_PLAIN_PREFIX):] or None
    return raw.strip()          # 历史明文


def read_totp_secret(conn, user):
    """读取并（必要时）解密用户的 TOTP 密钥，同时把历史明文透明迁移为加密存储。"""
    if not user:
        return None
    raw = user['totp_secret'] if 'totp_secret' in user.keys() else None
    plain = decrypt_totp_secret(raw)
    if plain is None:
        return None
    if not str(raw).startswith(TOTP_ENC_PREFIX):
        try:
            conn.execute("UPDATE app_user SET totp_secret=? WHERE id=?",
                         (encrypt_totp_secret(plain), user['id']))
        except Exception:
            pass            # 迁移失败不影响本次校验
    return plain


def _totp_key(secret):
    s = (secret or '').strip().upper().replace(' ', '')
    pad = '=' * ((8 - len(s) % 8) % 8)
    return base64.b32decode(s + pad)


def totp_at(secret, timestamp=None, step=TOTP_STEP, digits=TOTP_DIGITS):
    counter = int((time.time() if timestamp is None else timestamp) // step)
    msg = struct.pack('>Q', counter)
    digest = hmac.new(_totp_key(secret), msg, hashlib.sha1).digest()
    offset = digest[-1] & 0x0F
    value = struct.unpack('>I', digest[offset:offset + 4])[0] & 0x7FFFFFFF
    return str(value % (10 ** digits)).zfill(digits)


def verify_totp(secret, code, timestamp=None):
    """校验 TOTP，返回命中的时间步（int）；不匹配返回 None。

    返回 step 而不是 True/False，供调用方写 totp_used 做防重放。
    """
    code = str(code or '').strip().replace(' ', '')
    if not secret or not code.isdigit() or len(code) != TOTP_DIGITS:
        return None
    now = time.time() if timestamp is None else timestamp
    for i in range(-TOTP_WINDOW, TOTP_WINDOW + 1):
        ts = now + i * TOTP_STEP
        if hmac.compare_digest(totp_at(secret, ts), code):
            return int(ts // TOTP_STEP)
    return None


def consume_totp_step(conn, user_id, step):
    """记录"该用户该时间步的验证码已用过"；重复返回 False（防重放）。"""
    if step is None:
        return False
    cur = conn.execute("INSERT OR IGNORE INTO totp_used(user_id,step) VALUES(?,?)",
                       (user_id, int(step)))
    return cur.rowcount == 1


def totp_lock_remaining(conn, user_id):
    """同一用户 TOTP 失败的全局锁定剩余秒数（跨挑战累计，防无限重开挑战猜码）。"""
    return lock_remaining(conn, f'totp|{user_id}', max_fails=TOTP_MAX_FAILS,
                          window=TOTP_FAIL_WINDOW, lock_seconds=TOTP_LOCK_SECONDS)


def clear_totp_fail(conn, user_id):
    clear_fail(conn, f'totp|{user_id}')


def totp_uri(secret, login, issuer='BooksLite'):
    from urllib.parse import quote
    label = quote(f'{issuer}:{login}', safe='')
    return (f'otpauth://totp/{label}?secret={secret}&issuer={quote(issuer)}'
            f'&algorithm=SHA1&digits={TOTP_DIGITS}&period={TOTP_STEP}')


def _recovery_code():
    return '-'.join(''.join(secrets.choice(_RECOVERY_ALPHABET) for _ in range(5))
                    for _ in range(2))


def generate_recovery_codes(conn, user_id, count=10):
    conn.execute("DELETE FROM totp_recovery WHERE user_id=?", (user_id,))
    codes = []
    for _ in range(count):
        code = _recovery_code()
        codes.append(code)
        conn.execute("INSERT INTO totp_recovery(user_id,code_hash) VALUES(?,?)",
                     (user_id, hash_token(code.replace('-', '').upper())))
    return codes


def verify_recovery_code(conn, user_id, code):
    norm = str(code or '').strip().upper().replace('-', '').replace(' ', '')
    if not norm:
        return False
    row = conn.execute(
        "SELECT id FROM totp_recovery WHERE user_id=? AND code_hash=? AND used_at IS NULL",
        (user_id, hash_token(norm))).fetchone()
    if not row:
        return False
    conn.execute("UPDATE totp_recovery SET used_at=? WHERE id=?",
                 (_iso(datetime.now(timezone.utc)), row['id']))
    return True


def get_user_by_login(conn, login):
    return conn.execute("SELECT * FROM app_user WHERE login=? AND is_active=1",
                        ((login or '').strip().lower(),)).fetchone()


def parse_roles(value):
    return {x.strip().upper() for x in (value or '').split(',') if x.strip()}


def must_setup_totp(user, required_roles):
    return bool(user) and user['role'] in required_roles and not user['totp_enabled']


def reset_rate_ok(conn, key, max_attempts=3, window=3600):
    now = datetime.now(timezone.utc)
    since = _iso(now - timedelta(seconds=window))
    n = conn.execute("SELECT COUNT(*) c FROM auth_attempt WHERE key=? AND at>?",
                     (key, since)).fetchone()['c']
    return n < max_attempts


def record_reset(conn, key):
    record_fail(conn, key)


# ---------------------------------------------------------------- 授权
def require(user, role):
    if not user:
        raise AuthError('请先登录', 401)
    if RANK.get(user['role'], 0) < RANK[role]:
        raise AuthError(f'需要{ROLE_NAME[role]}权限', 403)
    return user


def public_user(row, required_roles=None):
    roles = required_roles or set()
    return {'id': row['id'], 'login': row['login'], 'name': row['name'],
            'role': row['role'], 'role_name': ROLE_NAME.get(row['role'], row['role']),
            'must_change_pwd': row['must_change_pwd'],
            'email': row['email'] or '',
            'totp_enabled': bool(row['totp_enabled']),
            'must_setup_totp': must_setup_totp(row, roles)}
