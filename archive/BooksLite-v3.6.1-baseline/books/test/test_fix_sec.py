#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""安全 / Web 层修复回归测试（BooksLite v3.4 修复副本，task-6）。

覆盖审计 findings/sec.md 与本轮修复：
- SEC-01 状态变更接口 GET 一律 405、POST 正常（CSRF）
- SEC-02 用户不存在时也执行 PBKDF2（登录时序枚举）
- SEC-03 TOTP 密钥 Fernet 加密存库（enc:v1:）、历史明文透明迁移、无 cryptography 降级
- SEC-04 TOTP 防重放（totp_used）+ 按用户全局限流 10 次/15 分钟
- SEC-05 会话 token 只存 sha256、改密轮换当前会话
- SEC-06 X-Forwarded-For 只取最右一跳
- SEC-09 登录审计日志控制字符过滤
- SEC-11 账套清单：登录页需要账套名（v3.5.1 起匿名也返回 code+name，其他元信息仍隐藏）
- FE-01 强制 2FA 时 /api/settings/security 可读
- DATA-06 database locked → 503 + Retry-After
- DATA-07 账套库文件缺失 → 503 且不自动建空库
- DATA-12 error.log 轮转失败降级截断
- BIZ-27 /api/reports/pnl 起止日期顺序校验
- 部署加固（UMask / nginx limit_req / server_tokens / env 示例）
- admin_tool.py 在 venv 下可跑、reset-2fa 清 totp_used

运行：python tools/run_tests.py test_fix_sec -v
"""
import base64
import http.client
import json
import os
import secrets
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from http.server import ThreadingHTTPServer
from unittest import mock

TMP_DIR = tempfile.mkdtemp(prefix='books_fixsec_')
# 独立测试库（若同进程已由 test_api 设置 BOOKS_DB，则沿用，避免影响既有用例）
os.environ.setdefault('BOOKS_DB', os.path.join(TMP_DIR, 'test.db'))
# 给 TOTP 加密固定一个测试密钥，避免依赖数据目录下自动生成的 .totp_key
os.environ.setdefault('BOOKS_TOTP_KEY',
                      base64.urlsafe_b64encode(bytes(range(32))).decode())
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import auth                      # noqa: E402
import control                   # noqa: E402
import db                        # noqa: E402
import server as web             # noqa: E402

PNG = bytes.fromhex(
    '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489'
    '0000000d49444154789c6360000002000100ffff03000006000557bfabd40000000049454e44ae426082')

BOOKS_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DEPLOY_DIR = os.path.join(BOOKS_DIR, 'deploy')


def tearDownModule():
    shutil.rmtree(TMP_DIR, ignore_errors=True)


# ---------------------------------------------------------------- HTTP 辅助
def start_server():
    httpd = ThreadingHTTPServer(('127.0.0.1', 0), web.Handler)
    port = httpd.server_address[1]
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    return httpd, port


def stop_server(httpd):
    httpd.shutdown()
    httpd.server_close()


def call(port, method, path, body=None, cookie=None, headers=None, timeout=30):
    c = http.client.HTTPConnection('127.0.0.1', port, timeout=timeout)
    h = {'Content-Type': 'application/json'}
    if cookie:
        h['Cookie'] = cookie
    h.update(headers or {})
    if body is None:
        payload = None
    elif isinstance(body, (bytes, str)):
        payload = body if isinstance(body, bytes) else body.encode('utf-8')
    else:
        payload = json.dumps(body, ensure_ascii=False).encode('utf-8')
    c.request(method, path, body=payload, headers=h)
    r = c.getresponse()
    data = r.read()
    set_cookie = r.getheader('Set-Cookie') or ''
    hdrs = {k.lower(): v for k, v in r.getheaders()}
    c.close()
    token_cookie = set_cookie.split(';')[0] if set_cookie else cookie
    return r.status, data, token_cookie, hdrs


def jcall(port, method, path, body=None, cookie=None, headers=None, timeout=30):
    """同 call()，但把 JSON 响应解析成对象（下载类接口不要用）。"""
    s, data, ck, hdrs = call(port, method, path, body, cookie, headers, timeout)
    try:
        return s, json.loads(data), ck, hdrs
    except Exception:
        return s, data, ck, hdrs


def _uniq(prefix):
    return prefix + secrets.token_hex(4)


class HttpCase(unittest.TestCase):
    """起一个真实 HTTP 服务，跟 test_api 的 HttpTest 同一套路。"""

    @classmethod
    def setUpClass(cls):
        db.init_db()
        cls.httpd, cls.port = start_server()
        cls.acookie = cls._admin_cookie()

    @classmethod
    def tearDownClass(cls):
        stop_server(cls.httpd)

    @classmethod
    def _admin_cookie(cls):
        # 先试修复后的密码（全量跑时 test_api 已改成 admin2026x），再退回初始密码；
        # 失败一次会进 ip|admin 的登录限流，所以顺序不能反。
        for pwd in ('admin2026x', 'admin123'):
            s, d, ck, _ = call(cls.port, 'POST', '/api/auth/login',
                               {'login': 'admin', 'password': pwd})
            if s == 429:
                raise AssertionError('admin 被登录限流，检查失败计数：%r' % (d,))
            if s != 200:
                continue
            if pwd == 'admin123':
                s2, d2, ck2, _ = call(cls.port, 'POST', '/api/auth/password',
                                      {'old_password': 'admin123',
                                       'new_password': 'admin2026x'}, ck)
                if s2 == 200:
                    return ck2
                raise AssertionError('admin 初始密码改密失败：%r' % (d2,))
            return ck
        raise AssertionError('无法用已知密码登录 admin')

    def req(self, method, path, body=None, cookie=None, headers=None, admin=True):
        if admin and cookie is None:
            cookie = self.acookie
        s, data, ck, hdrs = call(self.port, method, path, body, cookie, headers)
        try:
            data = json.loads(data)
        except Exception:
            pass
        return s, data, ck, hdrs

    def j(self, method, path, body=None, cookie=None, headers=None, admin=True):
        return self.req(method, path, body, cookie, headers, admin)

    def create_user(self, role='CLERK', pwd='Sec@2026x', login=None):
        login = login or _uniq('sect')
        s, d, _, _ = self.req('POST', '/api/users',
                              {'login': login, 'name': '安全测试', 'password': pwd,
                               'role': role})
        self.assertEqual(s, 200, d)
        return login

    def activated_user(self, role='CLERK', pwd='Sec@2026x', newpwd='Sec@2026y'):
        """建号 → 首次登录 → 改密（拿轮换后的新 cookie），返回 (login, cookie)。"""
        login = self.create_user(role=role, pwd=pwd)
        s, d, ck, _ = call(self.port, 'POST', '/api/auth/login',
                           {'login': login, 'password': pwd})
        self.assertEqual(s, 200, d)
        s, d, ck2, _ = call(self.port, 'POST', '/api/auth/password',
                            {'old_password': pwd, 'new_password': newpwd}, ck)
        self.assertEqual(s, 200, d)
        return login, ck2


# ---------------------------------------------------------------- SEC-02 时序
class TestAuthenticateTiming(HttpCase):
    def test_unknown_user_still_runs_pbkdf2(self):
        """用户不存在也必须执行一次 verify_password，否则可按响应时间枚举账号。"""
        conn = db.connect()
        self.addCleanup(conn.close)
        calls = []
        orig = auth.verify_password

        def spy(pwd, stored):
            calls.append(stored)
            return False

        auth.verify_password = spy
        try:
            with self.assertRaises(auth.AuthError):
                auth.authenticate(conn, _uniq('ghost_'), 'whatever1')
        finally:
            auth.verify_password = orig
        self.assertEqual(len(calls), 1, '用户不存在时应执行一次假哈希校验')

    def test_dummy_hash_is_valid_hash(self):
        # 假哈希必须是合法 PBKDF2 串，verify_password 才会真的做完整一轮计算
        dummy = auth._dummy_hash()
        self.assertTrue(dummy.startswith('pbkdf2_sha256$'))
        self.assertTrue(auth.verify_password('books-lite-timing-equalizer', dummy))
        self.assertFalse(auth.verify_password('anything-else', dummy))


# ---------------------------------------------------------------- SEC-03/04 TOTP
class TestTotpCryptoUnit(unittest.TestCase):
    def test_encrypt_decrypt_roundtrip(self):
        plain = auth.generate_totp_secret()
        stored = auth.encrypt_totp_secret(plain)
        self.assertTrue(stored.startswith('enc:v1:'), stored[:20])
        self.assertNotEqual(stored, plain)
        self.assertNotIn(plain, stored)
        self.assertEqual(auth.decrypt_totp_secret(stored), plain)

    def test_legacy_plaintext_is_readable(self):
        plain = auth.generate_totp_secret()
        self.assertEqual(auth.decrypt_totp_secret(plain), plain)

    def test_verify_totp_returns_step(self):
        secret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ'
        step = auth.verify_totp(secret, '287082', timestamp=59)
        self.assertEqual(step, 59 // auth.TOTP_STEP)
        self.assertIsNone(auth.verify_totp(secret, '000000', timestamp=59))

    def test_consume_step_prevents_replay(self):
        db.init_db()
        conn = db.connect()
        self.addCleanup(conn.close)
        conn.execute('BEGIN IMMEDIATE')
        uid = auth.create_user(conn, _uniq('replay'), '防重放', 'Sec@2026x', 'CLERK')
        self.assertTrue(auth.consume_totp_step(conn, uid, 123456))
        self.assertFalse(auth.consume_totp_step(conn, uid, 123456), '同一步必须拒绝')
        self.assertTrue(auth.consume_totp_step(conn, uid, 123457))
        conn.execute('ROLLBACK')

    def test_plaintext_fallback_without_cryptography(self):
        old = (auth._HAVE_CRYPTO, auth._TOTP_CACHE_READY, auth._TOTP_FERNET)
        try:
            auth._TOTP_CACHE_READY = True
            auth._HAVE_CRYPTO = False
            auth._TOTP_FERNET = None
            stored = auth.encrypt_totp_secret('ABCDEFGH')
            self.assertTrue(stored.startswith('plain:'), stored)
            self.assertEqual(auth.decrypt_totp_secret(stored), 'ABCDEFGH')
        finally:
            auth._HAVE_CRYPTO, auth._TOTP_CACHE_READY, auth._TOTP_FERNET = old

    def test_key_file_with_whitespace_bytes_roundtrip(self):
        """.totp_key 是原始二进制：首/尾字节恰为空白字符时不能被 strip 掉。

        回归 Lead 部署验收的真实 bug：32 字节随机 key 首字节为 \\n 时，
        旧实现 strip 成 31 字节 → 重启后所有 TOTP 都无法解密。
        """
        tmp = tempfile.mkdtemp(prefix='totpkey_', dir=TMP_DIR)
        old_root = db.DATA_ROOT
        old_env = os.environ.pop(auth.TOTP_KEY_ENV, None)   # 强制走文件密钥
        try:
            db.DATA_ROOT = tmp
            key = b'\n' + b'K' * 30 + b' '      # 首尾都是空白字符的 32 字节
            self.assertEqual(len(key), 32)
            with open(os.path.join(tmp, auth.TOTP_KEY_FILE), 'wb') as f:
                f.write(key)
            auth._totp_reset_cache()
            stored = auth.encrypt_totp_secret('JBSWY3DPEHPK3PXP')
            self.assertTrue(stored.startswith('enc:v1:'), stored[:20])
            self.assertEqual(auth.totp_key_source(), 'file')
            self.assertEqual(auth.decrypt_totp_secret(stored), 'JBSWY3DPEHPK3PXP')
            # 模拟重启：清掉内存缓存、重新从文件加载密钥，仍必须能解开同一密文
            auth._totp_reset_cache()
            self.assertEqual(auth.decrypt_totp_secret(stored), 'JBSWY3DPEHPK3PXP')
        finally:
            db.DATA_ROOT = old_root
            if old_env is not None:
                os.environ[auth.TOTP_KEY_ENV] = old_env
            auth._totp_reset_cache()
            shutil.rmtree(tmp, ignore_errors=True)


class TestTotpFlow(HttpCase):
    def _enable_totp(self):
        login, ck = self.activated_user()
        s, d, _, _ = self.req('POST', '/api/auth/totp/setup', {}, ck, admin=False)
        self.assertEqual(s, 200, d)
        secret = d['secret']
        code = auth.totp_at(secret)
        s, d, _, _ = self.req('POST', '/api/auth/totp/enable', {'code': code},
                              ck, admin=False)
        self.assertEqual(s, 200, d)
        return login, 'Sec@2026y', secret, ck

    def test_secret_encrypted_in_db(self):
        login, pwd, secret, _ = self._enable_totp()
        conn = db.connect()
        try:
            row = conn.execute("SELECT totp_secret FROM app_user WHERE login=?",
                               (login,)).fetchone()
        finally:
            conn.close()
        self.assertIsNotNone(row)
        stored = row['totp_secret']
        self.assertTrue(stored.startswith('enc:v1:'), stored[:20])
        self.assertNotEqual(stored, secret, '库里不能存明文 TOTP 密钥')
        self.assertNotIn(secret, stored)

    def test_legacy_plaintext_migrates_on_read(self):
        """历史明文（无前缀）读取时透明迁移为 enc:v1:，登录仍能成功。"""
        login, pwd, secret, ck = self._enable_totp()
        conn = db.connect()
        try:
            uid = conn.execute("SELECT id FROM app_user WHERE login=?",
                               (login,)).fetchone()['id']
            conn.execute("UPDATE app_user SET totp_secret=? WHERE id=?", (secret, uid))
            conn.execute("DELETE FROM totp_used WHERE user_id=?", (uid,))
            row = conn.execute("SELECT * FROM app_user WHERE id=?", (uid,)).fetchone()
            self.assertEqual(auth.read_totp_secret(conn, row), secret)
            migrated = conn.execute("SELECT totp_secret FROM app_user WHERE id=?",
                                    (uid,)).fetchone()['totp_secret']
        finally:
            conn.close()
        self.assertTrue(migrated.startswith('enc:v1:'), migrated[:20])

    def test_totp_replay_rejected(self):
        login, pwd, secret, ck = self._enable_totp()
        self.req('POST', '/api/auth/logout', {}, ck, admin=False)

        code = auth.totp_at(secret)
        s, d, _, _ = jcall(self.port, 'POST', '/api/auth/login',
                           {'login': login, 'password': pwd})
        self.assertEqual(s, 200, d)
        challenge = d['challenge']
        s, d, _, _ = jcall(self.port, 'POST', '/api/auth/login/totp',
                           {'challenge': challenge, 'code': code})
        self.assertEqual(s, 200, d)

        # 换一个挑战、同一个验证码再来一次：33s 窗口内必须被 totp_used 拦住
        s, d, _, _ = jcall(self.port, 'POST', '/api/auth/login',
                           {'login': login, 'password': pwd})
        self.assertEqual(s, 200, d)
        s, d2, _, _ = jcall(self.port, 'POST', '/api/auth/login/totp',
                            {'challenge': d['challenge'], 'code': code})
        self.assertEqual(s, 401, d2)

    def test_totp_global_rate_limit(self):
        """按用户累计的 TOTP 失败上限：连续 10 次错误后即使验证码正确也 429。"""
        login, pwd, secret, ck = self._enable_totp()
        self.req('POST', '/api/auth/logout', {}, ck, admin=False)
        valid = auth.totp_at(secret)
        wrong = '000000' if valid != '000000' else '111111'
        for i in range(auth.TOTP_MAX_FAILS):
            s, d, _, _ = jcall(self.port, 'POST', '/api/auth/login',
                               {'login': login, 'password': pwd})
            self.assertEqual(s, 200, d)
            s, d2, _, _ = jcall(self.port, 'POST', '/api/auth/login/totp',
                                {'challenge': d['challenge'], 'code': wrong})
            self.assertEqual(s, 401, (i, d2))
        s, d, _, _ = jcall(self.port, 'POST', '/api/auth/login',
                           {'login': login, 'password': pwd})
        self.assertEqual(s, 200, d)
        s, d2, _, _ = jcall(self.port, 'POST', '/api/auth/login/totp',
                            {'challenge': d['challenge'],
                             'code': auth.totp_at(secret)})
        self.assertEqual(s, 429, d2)
        self.assertIn('次数过多', d2.get('error', ''))
        self.assertEqual(d2.get('code'), 'RATE_LIMITED')


# ---------------------------------------------------------------- SEC-01 CSRF
class TestCsrf(HttpCase):
    def _doc(self):
        s, d, _, _ = self.req('POST', '/api/docs',
                              {'direction': 'AR', 'partner_id': 1,
                               'doc_date': '2026-11-01', 'currency_code': 'CNY',
                               'amount_orig': '100'})
        self.assertEqual(s, 200, d)
        return d['id']

    def test_get_state_change_is_405_post_ok(self):
        did = self._doc()
        for action in ('confirm', 'unconfirm', 'void', 'close'):
            s, d, _, _ = self.req('GET', f'/api/docs/{did}/{action}')
            self.assertEqual(s, 405, (action, d))
            self.assertEqual(d['code'], 'METHOD_NOT_ALLOWED')
        # POST 正常（回归：不能误伤前端）
        s, d, _, _ = self.req('POST', f'/api/docs/{did}/confirm')
        self.assertEqual(s, 200, d)
        s, d, _, _ = self.req('POST', f'/api/docs/{did}/unconfirm')
        self.assertEqual(s, 200, d)
        s, d, _, _ = self.req('POST', f'/api/docs/{did}/confirm')
        self.assertEqual(s, 200, d)
        s, d, _, _ = self.req('POST', f'/api/docs/{did}/close', {'reason': '测试关闭'})
        self.assertEqual(s, 200, d)

    def test_get_void_txn_and_invoice_405(self):
        s, d, _, _ = self.req('POST', '/api/txns',
                              {'txn_type': 'RECEIPT', 'partner_id': 1,
                               'account_id': 1, 'txn_date': '2026-11-01',
                               'currency_code': 'CNY', 'amount_orig': '10'})
        self.assertEqual(s, 200, d)
        tid = d['id']
        s, d, _, _ = self.req('GET', f'/api/txns/{tid}/void')
        self.assertEqual(s, 405, d)
        s, d, _, _ = self.req('POST', f'/api/txns/{tid}/void')
        self.assertEqual(s, 200, d)

        s, d, _, _ = self.req('POST', '/api/invoices',
                              {'invoice_type': 'OUTPUT', 'partner_id': 1,
                               'invoice_date': '2026-11-01', 'currency_code': 'CNY',
                               'amount_orig': '10', 'invoice_no': _uniq('CSRFINV')})
        self.assertEqual(s, 200, d)
        iid = d['id']
        s, d, _, _ = self.req('GET', f'/api/invoices/{iid}/void')
        self.assertEqual(s, 405, d)
        s, d, _, _ = self.req('POST', f'/api/invoices/{iid}/void')
        self.assertEqual(s, 200, d)

    def test_reopen_route_added(self):
        did = self._doc()
        self.req('POST', f'/api/docs/{did}/confirm')
        s, d, _, _ = self.req('POST', f'/api/docs/{did}/close', {'reason': '关闭'})
        self.assertEqual(s, 200, d)
        s, d, _, _ = self.req('GET', f'/api/docs/{did}/reopen')
        self.assertEqual(s, 405, d)
        # 业务实现由 biz-fixer 提供：只要路由存在且不是 404/405 即可
        s, d, _, _ = self.req('POST', f'/api/docs/{did}/reopen', {'reason': '重开'})
        self.assertIn(s, (200, 400), d)
        if s == 200:
            self.assertIn(d.get('doc_status'), ('CONFIRMED', 'PARTIAL_SETTLED'))

    def test_attachment_hooks_roundtrip(self):
        """附件调用点传 hooks=self：上传/删除不因跨模块接口不匹配而 500。"""
        did = self._doc()
        s, d, _, _ = self.req('POST', '/api/attachments',
                              {'biz_type': 'DOC', 'biz_id': did, 'filename': '票.png',
                               'data': base64.b64encode(PNG).decode()})
        self.assertEqual(s, 200, d)
        aid = d['id']
        s, d, _, _ = self.req('GET', f'/api/attachments?biz_type=DOC&biz_id={did}')
        self.assertEqual(s, 200)
        self.assertTrue(any(x['id'] == aid for x in d))
        s, d, _, _ = self.req('DELETE', f'/api/attachments/{aid}')
        self.assertEqual(s, 200, d)


# ---------------------------------------------------------------- SEC-05 会话
class TestSessionHash(HttpCase):
    def test_db_stores_sha256_not_raw_token(self):
        login, ck = self.activated_user()
        raw = ck.split('=', 1)[1]
        conn = db.connect()
        try:
            uid = conn.execute("SELECT id FROM app_user WHERE login=?",
                               (login,)).fetchone()['id']
            rows = conn.execute("SELECT token FROM user_session WHERE user_id=?",
                                (uid,)).fetchall()
        finally:
            conn.close()
        tokens = [r['token'] for r in rows]
        self.assertTrue(tokens, '应有会话记录')
        self.assertNotIn(raw, tokens, '库里不能存原始 token')
        self.assertIn(auth.hash_token(raw), tokens, '应按 sha256(token) 存储')

    def test_password_change_rotates_current_session(self):
        login, ck1 = self.activated_user(pwd='Sec@2026x', newpwd='Sec@2026y')
        s, d, _, _ = jcall(self.port, 'GET', '/api/auth/me', cookie=ck1)
        self.assertEqual(s, 200, d)

        # 再改一次密码：Set-Cookie 必须下发新 token，旧 token 立即失效
        s, d, ck2, _ = jcall(self.port, 'POST', '/api/auth/password',
                             {'old_password': 'Sec@2026y',
                              'new_password': 'Sec@2026z'}, ck1)
        self.assertEqual(s, 200, d)
        self.assertNotEqual(ck2, ck1, '改密必须轮换当前会话 token')
        s, _, _, _ = call(self.port, 'GET', '/api/auth/me', cookie=ck1)
        self.assertEqual(s, 401, '旧会话必须立即失效')
        s, d, _, _ = jcall(self.port, 'GET', '/api/auth/me', cookie=ck2)
        self.assertEqual(s, 200, d)
        self.assertEqual(d['login'], login)

        conn = db.connect()
        try:
            uid = conn.execute("SELECT id FROM app_user WHERE login=?",
                               (login,)).fetchone()['id']
            n = conn.execute("SELECT COUNT(*) c FROM user_session WHERE user_id=?",
                             (uid,)).fetchone()['c']
        finally:
            conn.close()
        self.assertEqual(n, 1, '改密后只应保留刚轮换的新会话')

    def test_admin_reset_self_rotates(self):
        """管理员在用户管理里重置自己的密码：同样要轮换当前会话。"""
        s, d, ck, _ = jcall(self.port, 'POST', '/api/auth/login',
                            {'login': 'admin', 'password': 'admin2026x'})
        self.assertEqual(s, 200, d)
        s, me, _, _ = jcall(self.port, 'GET', '/api/auth/me', cookie=ck)
        self.assertEqual(s, 200, me)
        uid = me['id']
        newpwd = 'Admin@2026q'
        ck2 = None
        try:
            s, d, ck2, _ = jcall(self.port, 'POST', f'/api/users/{uid}/reset',
                                 {'password': newpwd}, cookie=ck)
            self.assertEqual(s, 200, d)
            self.assertNotEqual(ck2, ck, '重置自己密码后必须轮换 token')
            s, _, _, _ = call(self.port, 'GET', '/api/auth/me', cookie=ck)
            self.assertEqual(s, 401, '旧 token 必须立即失效')
            s, d, _, _ = jcall(self.port, 'GET', '/api/auth/me', cookie=ck2)
            self.assertEqual(s, 200, d)
            self.assertEqual(d['must_change_pwd'], 1,
                             '重置后新会话有效但仍被强制改密')
        finally:
            # 恢复管理员密码，避免影响其它用例与后续全量跑
            self.assertIsNotNone(ck2)
            s, d, ck3, _ = jcall(self.port, 'POST', '/api/auth/password',
                                 {'old_password': newpwd,
                                  'new_password': 'admin2026x'}, ck2)
            self.assertEqual(s, 200, d)
            type(self).acookie = ck3
            s, d, _, _ = jcall(self.port, 'GET', '/api/auth/me', cookie=ck3)
            self.assertEqual(s, 200, d)


# ---------------------------------------------------------------- SEC-06 XFF
class TestClientIp(unittest.TestCase):
    class Fake(web.Handler):
        def __init__(self, peer, xff=None, trust=False):
            self.client_address = (peer, 0)
            self.headers = {'X-Forwarded-For': xff} if xff else {}

    def _ip(self, peer, xff=None):
        return self.Fake(peer, xff).client_ip()

    def test_rightmost_only(self):
        old = web.TRUST_PROXY
        try:
            web.TRUST_PROXY = False
            self.assertEqual(self._ip('127.0.0.1', '8.8.8.8'), '127.0.0.1')
            web.TRUST_PROXY = True
            # 最右是最近一跳（nginx 追加），即使它是私网也必须采信它
            self.assertEqual(self._ip('127.0.0.1', '1.2.3.4, 8.8.8.8, 10.0.0.5'),
                             '10.0.0.5')
            self.assertEqual(self._ip('127.0.0.1', '9.9.9.9, 192.168.1.50'),
                             '192.168.1.50')
            # 只有一跳
            self.assertEqual(self._ip('127.0.0.1', '203.0.113.9'), '203.0.113.9')
            # 最右非法 → 回退对端，不能改用左侧可伪造值
            self.assertEqual(self._ip('127.0.0.1', '1.2.3.4, not-an-ip'), '127.0.0.1')
            self.assertEqual(self._ip('127.0.0.1', 'not-an-ip'), '127.0.0.1')
            # 无 XFF
            self.assertEqual(self._ip('127.0.0.1'), '127.0.0.1')
        finally:
            web.TRUST_PROXY = old


# ---------------------------------------------------------------- SEC-09 日志注入
class TestLogInjection(HttpCase):
    def test_login_fail_log_filtered(self):
        payload = 'x\nFAKE ADMIN LOGIN ok\n'
        s, d, _, _ = call(self.port, 'POST', '/api/auth/login',
                          {'login': payload, 'password': 'bad-pass-1'})
        self.assertEqual(s, 401, d)
        conn = db.connect()
        try:
            rows = conn.execute(
                "SELECT user_name FROM op_log WHERE action='LOGIN_FAIL' "
                "ORDER BY id DESC LIMIT 5").fetchall()
        finally:
            conn.close()
        self.assertTrue(rows)
        for r in rows:
            name = r['user_name'] or ''
            self.assertNotIn('\n', name, '日志里不能有换行（可注入伪记录）')
            self.assertNotIn('\r', name)
            self.assertLessEqual(len(name), 40)
            self.assertTrue(all(ch.isprintable() for ch in name), repr(name))


# ---------------------------------------------------------------- SEC-11 账套匿名
class TestLedgerAnonymous(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix='books_lg_', dir=TMP_DIR)
        self.old_root = db.DATA_ROOT
        self.old_single = db.SINGLE_MODE
        db.DATA_ROOT = self.tmp
        db.SINGLE_MODE = False
        db.set_current(None)
        # 造一个真实可用的 main 账套
        path = db.ledger_path('main')
        os.makedirs(os.path.dirname(path), exist_ok=True)
        db.set_current(path)
        db.init_db(demo=False)
        db.set_current(None)
        c = control.connect()
        try:
            c.execute("INSERT OR IGNORE INTO ledger(code,name) VALUES('main','主账套')")
        finally:
            c.close()
        self.httpd, self.port = start_server()

    def tearDown(self):
        stop_server(self.httpd)
        db.set_current(None)
        db.DATA_ROOT = self.old_root
        db.SINGLE_MODE = self.old_single
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_anonymous_sees_code_and_name(self):
        s, d, _, _ = call(self.port, 'GET', '/api/ledgers')
        self.assertEqual(s, 200, d)
        body = json.loads(d)
        self.assertTrue(body['items'])
        for item in body['items']:
            self.assertIn('code', item)
            # v3.5.1：登录页必须显示账套名称，否则多账套时下拉是空白、无法选择
            self.assertIn('name', item)
            self.assertTrue(item['name'])
            # 其他元信息（创建人、路径、规模）仍然不对匿名暴露
            self.assertNotIn('created_by', item)
            self.assertNotIn('path', item)

        s, d, ck, _ = call(self.port, 'POST', '/api/auth/login',
                           {'login': 'admin', 'password': 'admin123'})
        self.assertEqual(s, 200, d)
        s, d, _, _ = call(self.port, 'GET', '/api/ledgers', cookie=ck)
        self.assertEqual(s, 200, d)
        body = json.loads(d)
        names = {x.get('code'): x.get('name') for x in body['items']}
        self.assertEqual(names.get('main'), '主账套', '登录后应返回完整信息')


# ---------------------------------------------------------------- 账套删除
class TestLedgerDelete(TestLedgerAnonymous):
    """v3.5.2：账套删除（归档到 trash，可恢复；main/当前账套不可删）。"""

    def _login(self):
        for pwd in ('Admin#2026x', 'admin123'):
            s, d, ck, _ = call(self.port, 'POST', '/api/auth/login',
                               {'login': 'admin', 'password': pwd})
            if s != 200:
                continue
            if pwd == 'admin123':
                s2, d2, ck2, _ = call(self.port, 'POST', '/api/auth/password',
                                      {'old_password': 'admin123',
                                       'new_password': 'Admin#2026x'}, ck)
                self.assertEqual(s2, 200, d2)
                return ck2
            return ck
        raise AssertionError('无法登录 admin')

    def test_anonymous_delete_requires_login(self):
        s, d, _, _ = call(self.port, 'DELETE', '/api/ledgers/main', {'confirm': 'main'})
        self.assertIn(s, (401, 403), d)

    def test_delete_ledger_archives_and_recreates(self):
        ck = self._login()
        # 当前账套不允许删除
        s, d, _, _ = call(self.port, 'DELETE', '/api/ledgers/main',
                          {'confirm': 'main'}, ck)
        self.assertEqual(s, 400, d)
        # 新建一个可删账套
        s, d, _, _ = call(self.port, 'POST', '/api/ledgers',
                          {'code': 'y2026', 'name': '2026 年账'}, ck)
        self.assertEqual(s, 200, d)
        # 确认编码不一致 → 拒绝
        s, d, _, _ = call(self.port, 'DELETE', '/api/ledgers/y2026',
                          {'confirm': 'wrong'}, ck)
        self.assertEqual(s, 400, d)
        # 正常删除：目录归档到 trash
        s, d, _, _ = call(self.port, 'DELETE', '/api/ledgers/y2026',
                          {'confirm': 'y2026'}, ck)
        self.assertEqual(s, 200, d)
        info = json.loads(d)
        self.assertTrue(info.get('archived_to'))
        self.assertTrue(os.path.isdir(info['archived_to']))
        s, d, _, _ = call(self.port, 'GET', '/api/ledgers', cookie=ck)
        codes = [x['code'] for x in json.loads(d)['items']]
        self.assertNotIn('y2026', codes)
        # 归档后同编码可重新创建
        s, d, _, _ = call(self.port, 'POST', '/api/ledgers',
                          {'code': 'y2026', 'name': '重建账套'}, ck)
        self.assertEqual(s, 200, d)


    def test_rename_ledger(self):
        ck = self._login()
        s, d, _, _ = call(self.port, 'POST', '/api/ledgers',
                          {'code': 'y2026', 'name': '2026 年账'}, ck)
        self.assertEqual(s, 200, d)
        s, d, _, _ = call(self.port, 'PUT', '/api/ledgers/y2026',
                          {'name': '2026 正式账'}, ck)
        self.assertEqual(s, 200, d)
        self.assertEqual(json.loads(d)['name'], '2026 正式账')
        # 默认账套 main 也可以改名（例如改成「演示账套」）
        s, d, _, _ = call(self.port, 'PUT', '/api/ledgers/main',
                          {'name': '演示账套'}, ck)
        self.assertEqual(s, 200, d)
        s, d, _, _ = call(self.port, 'GET', '/api/ledgers', cookie=ck)
        names = {x['code']: x['name'] for x in json.loads(d)['items']}
        self.assertEqual(names['main'], '演示账套')
        self.assertEqual(names['y2026'], '2026 正式账')

    def test_non_control_ledger_admin_cannot_manage_control_plane(self):
        ck = self._login()          # 登录 main
        s, d, _, _ = call(self.port, 'POST', '/api/ledgers',
                          {'code': 'y2026', 'name': '2026 年账'}, ck)
        self.assertEqual(s, 200, d)
        # 切到 y2026（新账套管理员沿用 main 的密码哈希）
        s, d, ck2, _ = call(self.port, 'POST', '/api/ledgers/select',
                            {'code': 'y2026'}, ck)
        self.assertEqual(s, 200, d)
        s, d, ck3, _ = call(self.port, 'POST', '/api/auth/login',
                            {'login': 'admin', 'password': 'Admin#2026x'}, ck2)
        self.assertEqual(s, 200, d)
        # 切账套 cookie（lid）+ 新会话 cookie（sid）要一起带上
        jar = ck2 + '; ' + ck3
        # 非控制账套管理员不能查看全局统计、删除/改名其他账套或新建账套
        s, d, _, _ = call(self.port, 'GET', '/api/ledgers/stats', cookie=jar)
        self.assertEqual(s, 403, d)
        self.assertEqual(json.loads(d)['code'], 'CONTROL_PLANE_FORBIDDEN')
        s, d, _, _ = call(self.port, 'GET', '/api/bootstrap', cookie=jar)
        self.assertEqual(s, 200, d)
        self.assertFalse(json.loads(d)['ledger']['can_manage'])
        s, d, _, _ = call(self.port, 'DELETE', '/api/ledgers/main',
                          {'confirm': 'main'}, jar)
        self.assertEqual(s, 403, d)
        s, d, _, _ = call(self.port, 'PUT', '/api/ledgers/main',
                          {'name': '被越权改名'}, jar)
        self.assertEqual(s, 403, d)
        s, d, _, _ = call(self.port, 'POST', '/api/ledgers',
                          {'code': 'z2026', 'name': '越权账套'}, jar)
        self.assertEqual(s, 403, d)
        s, d, _, _ = call(self.port, 'GET', '/api/ledgers', cookie=jar)
        codes = [x['code'] for x in json.loads(d)['items']]
        self.assertEqual(codes, ['main', 'y2026'])

# ---------------------------------------------------------------- DATA-06/07 503
class TestServiceUnavailable(HttpCase):
    def test_locked_returns_503_retry_after(self):
        with mock.patch.object(web, 'connect',
                               side_effect=sqlite3.OperationalError('database is locked')):
            s, d, _, hdrs = call(self.port, 'GET', '/api/health')
        self.assertEqual(s, 503, d)
        self.assertEqual(json.loads(d)['code'], 'UNAVAILABLE')
        self.assertEqual(hdrs.get('retry-after'), '2')
        self.assertEqual(web.STATUS_CODE[503], 'UNAVAILABLE')

    def test_missing_ledger_file_returns_503_without_creating_db(self):
        tmp = tempfile.mkdtemp(prefix='books_missing_', dir=TMP_DIR)
        old_root, old_single = db.DATA_ROOT, db.SINGLE_MODE
        db.DATA_ROOT, db.SINGLE_MODE = tmp, False
        db.set_current(None)
        httpd = None
        try:
            c = control.connect()
            try:
                c.execute("INSERT OR IGNORE INTO ledger(code,name) VALUES('main','主账套')")
            finally:
                c.close()
            path = db.ledger_path('main')
            self.assertFalse(os.path.exists(path))
            httpd, port = start_server()
            # 用需要登录的接口：503 必须早于会话校验（否则匿名会先拿到 401）
            s, d, _, _ = call(port, 'GET', '/api/docs')
            self.assertEqual(s, 503, d)
            body = json.loads(d)
            self.assertIn('账套数据文件缺失', body['error'])
            self.assertEqual(body['code'], 'UNAVAILABLE')
            self.assertFalse(os.path.exists(path), '不能自动创建空库把旧数据"盖掉"')

            # 0 字节空壳（旧 worker / sqlite auto-create 的产物）同样必须 503，
            # 不能当成"有效空账套"继续用（那会用 401 掩盖数据丢失）。
            os.makedirs(os.path.dirname(path), exist_ok=True)
            open(path, 'wb').close()
            s, d, _, _ = call(port, 'GET', '/api/docs')
            self.assertEqual(s, 503, d)
            self.assertEqual(json.loads(d)['code'], 'UNAVAILABLE')
            self.assertEqual(os.path.getsize(path), 0, '不能往空壳里写任何东西')
            os.remove(path)
        finally:
            if httpd is not None:
                stop_server(httpd)
            db.set_current(None)
            db.DATA_ROOT = old_root
            db.SINGLE_MODE = old_single
            shutil.rmtree(tmp, ignore_errors=True)


# ---------------------------------------------------------------- worker 不碰缺失账套
class TestReminderWorkerMissingLedger(unittest.TestCase):
    def test_targets_skip_missing_ledger(self):
        """多账套：control 里登记但库文件缺失的账套不能进 worker 巡检列表。"""
        tmp = tempfile.mkdtemp(prefix='books_wk_', dir=TMP_DIR)
        old_root, old_single = db.DATA_ROOT, db.SINGLE_MODE
        db.DATA_ROOT, db.SINGLE_MODE = tmp, False
        db.set_current(None)
        try:
            main_path = db.ledger_path('main')
            os.makedirs(os.path.dirname(main_path), exist_ok=True)
            open(main_path, 'wb').close()
            c = control.connect()
            try:
                c.execute("INSERT OR IGNORE INTO ledger(code,name) VALUES('main','主账套')")
                c.execute("INSERT OR IGNORE INTO ledger(code,name) VALUES('dep2','缺库账套')")
            finally:
                c.close()
            targets = web._worker_targets()
            self.assertIn(main_path, targets)
            self.assertNotIn(db.ledger_path('dep2'), targets)
            self.assertFalse(os.path.exists(db.ledger_path('dep2')))
        finally:
            db.set_current(None)
            db.DATA_ROOT, db.SINGLE_MODE = old_root, old_single
            shutil.rmtree(tmp, ignore_errors=True)

    def test_single_missing_db_logs_once_and_does_not_create(self):
        """单账套：库文件被删时 worker 只告警一次，绝不 connect() 建空库。"""
        tmp = tempfile.mkdtemp(prefix='books_wk1_', dir=TMP_DIR)
        old_db_path, old_error = db.DB_PATH, web.ERROR_LOG
        db.DB_PATH = os.path.join(tmp, 'missing.db')
        web.ERROR_LOG = os.path.join(tmp, 'error.log')
        web._WORKER_MISSING_LOGGED.clear()
        try:
            def run_once():
                with mock.patch.object(web.time, 'sleep',
                                       side_effect=RuntimeError('stop-worker')):
                    with self.assertRaises(RuntimeError):
                        web.reminder_worker()

            run_once()
            run_once()      # 第二次不应重复刷日志
            self.assertFalse(os.path.exists(db.DB_PATH), 'worker 不能创建空库')
            with open(web.ERROR_LOG, encoding='utf-8') as f:
                text = f.read()
            self.assertEqual(text.count('账套数据文件缺失'), 1, text)
        finally:
            db.DB_PATH = old_db_path
            web.ERROR_LOG = old_error
            web._WORKER_MISSING_LOGGED.clear()
            shutil.rmtree(tmp, ignore_errors=True)


# ---------------------------------------------------------------- DATA-12 日志轮转
class TestErrorLogRotation(unittest.TestCase):
    def setUp(self):
        self.log = os.path.join(TMP_DIR, 'error-%s.log' % secrets.token_hex(4))
        self.old_log, self.old_max = web.ERROR_LOG, web.MAX_LOG_BYTES
        web.ERROR_LOG = self.log
        web.MAX_LOG_BYTES = 200

    def tearDown(self):
        web.ERROR_LOG = self.old_log
        web.MAX_LOG_BYTES = self.old_max
        for p in (self.log, self.log + '.1'):
            try:
                os.remove(p)
            except OSError:
                pass

    def test_rotation_failure_falls_back_to_truncate(self):
        with open(self.log, 'w', encoding='utf-8') as f:
            f.write('x' * 400)
        # 模拟 Windows 上文件被占用：os.replace 失败
        with mock.patch.object(web.os, 'replace', side_effect=OSError('file in use')):
            web.log_error('rotation-fallback')
        size = os.path.getsize(self.log)
        self.assertLess(size, 300, '轮转失败必须截断，不能无限追加')
        with open(self.log, 'r', encoding='utf-8') as f:
            text = f.read()
        self.assertIn('rotation-fallback', text)
        self.assertGreater(len(text), 20)

    def test_successful_rotation_keeps_single_generation(self):
        with open(self.log, 'w', encoding='utf-8') as f:
            f.write('x' * 400)
        web.log_error('rotation-ok')
        self.assertTrue(os.path.exists(self.log + '.1'), '应保留 .1 一代')
        with open(self.log + '.1', 'r', encoding='utf-8') as f:
            self.assertEqual(len(f.read()), 400)


# ---------------------------------------------------------------- 路由/报表/部署
class TestMiscHardening(HttpCase):
    def test_pnl_date_order_400(self):
        s, d, _, _ = self.req('GET', '/api/reports/pnl?from=2026-12-31&to=2026-01-01')
        self.assertEqual(s, 400, d)
        self.assertIn('开始日期', d['error'])
        s, d, _, _ = self.req('GET', '/api/reports/pnl?from=2026-01-01&to=2026-12-31')
        self.assertEqual(s, 200, d)

    def test_totp_allowed_includes_security_settings(self):
        self.assertIn('/api/settings/security', web.TOTP_ALLOWED)

    def test_deploy_hardening(self):
        with open(os.path.join(DEPLOY_DIR, 'bookslite.service'), encoding='utf-8') as f:
            service = f.read()
        self.assertIn('UMask=0077', service)
        self.assertIn('NoNewPrivileges=true', service)

        with open(os.path.join(DEPLOY_DIR, 'nginx.conf'), encoding='utf-8') as f:
            nginx = f.read()
        self.assertIn('limit_req_zone', nginx)
        self.assertIn('limit_req', nginx)
        self.assertIn('server_tokens off', nginx)
        self.assertIn('api/auth/(login', nginx)

        with open(os.path.join(DEPLOY_DIR, 'bookslite.env.example'), encoding='utf-8') as f:
            env = f.read()
        self.assertIn('BOOKS_TOTP_KEY', env)
        self.assertIn('必填', env)
        self.assertIn('留空', env)


class TestAdminTool(unittest.TestCase):
    """离线运维工具必须在 venv 的 python 下能跑，且 reset-2fa 清掉 totp_used。"""

    def _run(self, env, *args):
        return subprocess.run([sys.executable, 'admin_tool.py', *args],
                              cwd=BOOKS_DIR, env=env, capture_output=True, text=True,
                              encoding='utf-8', errors='replace', timeout=120)

    def test_reset_2fa_clears_secret_and_used_steps(self):
        tmpdb = os.path.join(TMP_DIR, 'admin_%s.db' % secrets.token_hex(4))
        env = {k: v for k, v in os.environ.items() if k != 'BOOKS_DATA_DIR'}
        env['BOOKS_DB'] = tmpdb
        env['PYTHONIOENCODING'] = 'utf-8'
        r = self._run(env, '--help')
        self.assertEqual(r.returncode, 0, r.stderr)

        r = subprocess.run([sys.executable, '-c', 'import db; db.init_db(demo=False)'],
                           cwd=BOOKS_DIR, env=env, capture_output=True, text=True,
                           encoding='utf-8', errors='replace', timeout=120)
        self.assertEqual(r.returncode, 0, r.stderr)
        conn = sqlite3.connect(tmpdb)
        try:
            uid = conn.execute("SELECT id FROM app_user WHERE login='admin'").fetchone()[0]
            conn.execute("UPDATE app_user SET totp_secret=?, totp_enabled=1 WHERE id=?",
                         ('enc:v1:not-a-real-token', uid))
            conn.execute("INSERT INTO totp_used(user_id,step) VALUES(?,?)", (uid, 12345))
            conn.commit()
        finally:
            conn.close()

        r = self._run(env, 'reset-2fa', 'admin')
        self.assertEqual(r.returncode, 0, r.stderr)
        conn = sqlite3.connect(tmpdb)
        try:
            row = conn.execute("SELECT totp_secret,totp_enabled FROM app_user WHERE id=?",
                               (uid,)).fetchone()
            self.assertEqual(row, (None, 0))
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM totp_used").fetchone()[0], 0)
        finally:
            conn.close()
        os.remove(tmpdb)


if __name__ == '__main__':
    unittest.main(verbosity=2)
