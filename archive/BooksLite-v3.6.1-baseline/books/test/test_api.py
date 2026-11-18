#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""后端测试：核心工具、安全、业务规则、认证授权、导入导出、HTTP 层。

运行： python -m unittest discover -s test -p "test_*.py" -v
"""
import base64
import http.client
import json
import os
import re
import shutil
import sys
import tempfile
import time
import sqlite3
import threading
import unittest
from http.server import ThreadingHTTPServer
from urllib.parse import quote

TMP_DIR = tempfile.mkdtemp(prefix='books_test_')
os.environ['BOOKS_DB'] = os.path.join(TMP_DIR, 'test.db')
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import auth                      # noqa: E402
import core                      # noqa: E402
import db                        # noqa: E402
import exports                   # noqa: E402
import services                  # noqa: E402
import server as web             # noqa: E402
import xlsx                      # noqa: E402

PNG = bytes.fromhex(
    '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489'
    '0000000d49444154789c6360000002000100ffff03000006000557bfabd40000000049454e44ae426082')


def tearDownModule():
    shutil.rmtree(TMP_DIR, ignore_errors=True)


def reset_business_data():
    conn = db.connect()
    conn.execute('BEGIN IMMEDIATE')
    for t in ('allocation', 'invoice_link', 'invoice', 'cash_txn', 'ar_ap_doc'):
        conn.execute(f'DELETE FROM {t}')
    conn.execute('COMMIT')
    conn.close()


# ---------------------------------------------------------------- 纯函数
class TestMoney(unittest.TestCase):
    def test_parse_amount_ok(self):
        self.assertEqual(core.parse_amount('1234.56'), 12345600)
        self.assertEqual(core.parse_amount('1,234.56'), 12345600)
        self.assertEqual(core.parse_amount(100), 1000000)

    def test_parse_amount_invalid(self):
        for bad in ('abc', 'NaN', 'Infinity', '', None):
            with self.assertRaises(core.InputError):
                core.parse_amount(bad)

    def test_parse_amount_negative(self):
        with self.assertRaises(core.InputError):
            core.parse_amount('-5')
        self.assertEqual(core.parse_amount('-5', allow_negative=True), -50000)

    def test_parse_amount_overflow(self):
        with self.assertRaises(core.InputError):
            core.parse_amount('999999999999')

    def test_parse_rate(self):
        self.assertEqual(core.parse_rate('7.225'), 7225000)
        self.assertIsNone(core.parse_rate(''))
        for bad in ('0', '-1', 'abc'):
            with self.assertRaises(core.InputError):
                core.parse_rate(bad)

    def test_round_trip(self):
        self.assertEqual(core.fmt_amount(12345600), '1234.56')
        self.assertEqual(core.fmt_rate(7225000), '7.225000')
        self.assertEqual(core.mul_rate(1000000, 7225000), 7225000)
        self.assertEqual(core.fmt_amount(core.mul_rate(1000000, 7225000)), '722.50')


class TestXlsx(unittest.TestCase):
    def test_round_trip(self):
        rows = [['单号', '金额', '备注'],
                ['AR001', 1234.56, '中文 & <xml>'],
                ['AR002', -100, '']]
        data = xlsx.build_xlsx([('台账', rows)])
        self.assertEqual(data[:2], b'PK')
        out = xlsx.parse_xlsx(data)
        self.assertEqual(out[0], ['单号', '金额', '备注'])
        self.assertEqual(out[1][0], 'AR001')
        self.assertAlmostEqual(out[1][1], 1234.56)
        self.assertEqual(out[1][2], '中文 & <xml>')
        self.assertAlmostEqual(out[2][1], -100)

    def test_csv(self):
        rows = xlsx.read_table('单号,金额\nA,1\n'.encode('utf-8'), 'x.csv')
        self.assertEqual(rows[1], ['A', '1'])

    def test_invalid_xlsx(self):
        with self.assertRaises(Exception):
            xlsx.parse_xlsx(b'not a zip')


class TestSecurity(unittest.TestCase):
    def test_path_traversal(self):
        static = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), 'static')
        self.assertIsNone(core.safe_static_path(static, '/../schema.sql'))
        self.assertIsNone(core.safe_static_path(static, '/..%2fschema.sql'))
        self.assertIsNone(core.safe_static_path(static, '/a/../../schema.sql'))
        self.assertTrue(core.safe_static_path(static, '/index.html').endswith('index.html'))

    def test_sibling_prefix_bypass(self):
        base = os.path.join(TMP_DIR, 'static')
        os.makedirs(base, exist_ok=True)
        self.assertIsNone(core.safe_static_path(base, '/../static_evil/x.js'))

    def test_origin(self):
        self.assertFalse(core.origin_allowed('http://evil.com', '127.0.0.1:8080'))
        self.assertTrue(core.origin_allowed('http://127.0.0.1:8080', '127.0.0.1:8080'))
        self.assertTrue(core.origin_allowed(None, '127.0.0.1:8080'))

    def test_host(self):
        self.assertTrue(core.host_allowed('127.0.0.1:8080', {'127.0.0.1'}))
        self.assertTrue(core.host_allowed('[::1]:8080', {'::1'}))
        self.assertFalse(core.host_allowed('evil.com', {'127.0.0.1'}))

    def test_host_domain_and_wildcard(self):
        """云部署：域名、公网 IP、通配子域都必须能过白名单。"""
        hosts = {'books.example.com', '*.corp.example.org', '203.0.113.10'}
        self.assertTrue(core.host_allowed('books.example.com', hosts))
        self.assertTrue(core.host_allowed('books.example.com:8443', hosts))
        self.assertTrue(core.host_allowed('Books.Example.COM', hosts))
        self.assertTrue(core.host_allowed('203.0.113.10:8080', hosts))
        # 通配匹配子域与裸域，但不匹配把域名当后缀的伪造域
        self.assertTrue(core.host_allowed('a.corp.example.org', hosts))
        self.assertTrue(core.host_allowed('corp.example.org', hosts))
        self.assertFalse(core.host_allowed('evilcorp.example.org', hosts))
        self.assertFalse(core.host_allowed('books.example.com.evil.net', hosts))
        self.assertFalse(core.host_allowed('example.com', hosts))

    def test_origin_port_and_domain(self):
        """反代后 Origin 带端口/域名时不能误判为跨站。"""
        hosts = {'books.example.com'}
        self.assertTrue(core.origin_allowed('https://books.example.com', 'books.example.com', hosts))
        self.assertTrue(core.origin_allowed('https://books.example.com:8443',
                                            'books.example.com:8443', hosts))
        self.assertFalse(core.origin_allowed('https://evil.com', 'books.example.com', hosts))
        self.assertFalse(core.origin_allowed('https://books.example.com.evil.net',
                                             'books.example.com', hosts))

    def test_client_ip(self):
        """反代场景下必须解析 X-Forwarded-For，否则限流与审计全部失效。"""
        import server as srv

        class Fake(srv.Handler):
            def __init__(self, peer, xff=None, trust=False):
                self.client_address = (peer, 0)
                self.headers = {'X-Forwarded-For': xff} if xff else {}

        old = srv.TRUST_PROXY
        try:
            srv.TRUST_PROXY = False
            self.assertEqual(Fake('127.0.0.1', '8.8.8.8').client_ip(), '127.0.0.1')
            srv.TRUST_PROXY = True
            self.assertEqual(Fake('127.0.0.1', '8.8.8.8').client_ip(), '8.8.8.8')
            # 右侧是反代追加的最近一跳：无论公网/私网都取最右一个合法 IP，
            # 否则内网部署时可被伪造左侧 XFF 绕过限流（SEC-06）
            self.assertEqual(
                Fake('127.0.0.1', '1.2.3.4, 8.8.8.8, 10.0.0.5').client_ip(),
                '10.0.0.5')
            # 没有 XFF 时退回对端地址
            self.assertEqual(Fake('127.0.0.1').client_ip(), '127.0.0.1')
            # 非法内容不能原样写进审计日志
            self.assertEqual(Fake('127.0.0.1', 'not-an-ip').client_ip(), '127.0.0.1')
            # 全内网链路同样取最右一跳
            self.assertEqual(Fake('127.0.0.1', '10.1.2.3, 10.0.0.5').client_ip(), '10.0.0.5')
        finally:
            srv.TRUST_PROXY = old


class TestDeployInit(unittest.TestCase):
    """生产初始化：--no-demo 不能带入任何演示数据。"""

    def _init(self, demo):
        path = os.path.join(TMP_DIR, f'deploy_{int(demo)}.db')
        old = db.DB_PATH
        try:
            db.DB_PATH = path
            db.init_db(demo=demo)
            conn = sqlite3.connect(path)
            try:
                return {t: conn.execute(f'SELECT COUNT(*) FROM {t}').fetchone()[0]
                        for t in ('currency', 'partner', 'account', 'ar_ap_doc',
                                  'cash_txn', 'invoice', 'category', 'app_user')}
            finally:
                conn.close()
        finally:
            db.DB_PATH = old

    def test_no_demo_is_empty(self):
        n = self._init(demo=False)
        self.assertEqual(n['currency'], 5)      # 币种是开账前提，保留
        self.assertEqual(n['app_user'], 1)      # 初始管理员
        # 分类：--no-demo 允许预置常用分类（开账即可用），但不应有演示业务分类以外的数据
        self.assertEqual(n['category'], len(db.PRESET_CATEGORIES))
        for t in ('partner', 'account', 'ar_ap_doc', 'cash_txn', 'invoice'):
            self.assertEqual(n[t], 0, f'{t} 不应有演示数据')

    def test_demo_fills_data(self):
        n = self._init(demo=True)
        self.assertGreater(n['partner'], 0)
        self.assertGreater(n['account'], 0)
        self.assertGreater(n['ar_ap_doc'], 0)


class TestAuthUnit(unittest.TestCase):
    def test_password_hash(self):
        h = auth.hash_password('abc12345')
        self.assertTrue(h.startswith('pbkdf2_sha256$'))
        self.assertTrue(auth.verify_password('abc12345', h))
        self.assertFalse(auth.verify_password('abc12346', h))
        self.assertNotEqual(h, auth.hash_password('abc12345'))   # 盐不同

    def test_password_policy(self):
        for bad in ('short1', '12345678', 'abcdefgh', ''):
            with self.assertRaises(core.InputError):
                auth.validate_password(bad)
        auth.validate_password('abcd1234')

    def test_role_rank(self):
        self.assertGreater(auth.RANK['ADMIN'], auth.RANK['APPROVER'])
        self.assertGreater(auth.RANK['APPROVER'], auth.RANK['CLERK'])


# ---------------------------------------------------------------- 业务
class BusinessTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        db.init_db()

    def setUp(self):
        reset_business_data()
        self.conn = db.connect()

    def tearDown(self):
        self.conn.close()

    def _doc(self, **kw):
        data = {'direction': 'AR', 'partner_id': 1, 'doc_date': '2026-10-05',
                'currency_code': 'CNY', 'amount_orig': '1000', 'category_id': 1}
        data.update(kw)
        did = services.create_doc(self.conn, data)
        services.confirm_doc(self.conn, did)
        return did

    def test_partial_then_full_settlement(self):
        did = self._doc()
        services.create_txn(self.conn, {'txn_type': 'RECEIPT', 'partner_id': 1, 'account_id': 1,
                                        'txn_date': '2026-10-06', 'currency_code': 'CNY',
                                        'amount_orig': '400',
                                        'allocations': [{'doc_id': did, 'amount': '400'}]})
        row = self.conn.execute("SELECT * FROM ar_ap_doc WHERE id=?", (did,)).fetchone()
        self.assertEqual(row['doc_status'], 'PARTIAL_SETTLED')

        services.create_txn(self.conn, {'txn_type': 'RECEIPT', 'partner_id': 1, 'account_id': 1,
                                        'txn_date': '2026-10-07', 'currency_code': 'CNY',
                                        'amount_orig': '600',
                                        'allocations': [{'doc_id': did, 'amount': '600'}]})
        row = self.conn.execute("SELECT * FROM ar_ap_doc WHERE id=?", (did,)).fetchone()
        self.assertEqual(row['doc_status'], 'SETTLED')

    def test_over_allocation_blocked(self):
        did = self._doc()
        with self.assertRaises(core.InputError):
            services.create_txn(self.conn, {'txn_type': 'RECEIPT', 'partner_id': 1, 'account_id': 1,
                                            'txn_date': '2026-10-06', 'currency_code': 'CNY',
                                            'amount_orig': '9999',
                                            'allocations': [{'doc_id': did, 'amount': '1500'}]})

    def test_settle_draft_blocked(self):
        did = services.create_doc(self.conn, {'direction': 'AR', 'partner_id': 1,
                                              'doc_date': '2026-10-05', 'currency_code': 'CNY',
                                              'amount_orig': '100'})
        with self.assertRaises(core.InputError):
            services.create_txn(self.conn, {'txn_type': 'RECEIPT', 'partner_id': 1, 'account_id': 1,
                                            'txn_date': '2026-10-06', 'currency_code': 'CNY',
                                            'amount_orig': '100',
                                            'allocations': [{'doc_id': did, 'amount': '100'}]})

    def test_cross_currency_settlement(self):
        did = self._doc(currency_code='USD', amount_orig='1000')
        tid = services.create_txn(self.conn, {
            'txn_type': 'RECEIPT', 'partner_id': 1, 'account_id': 1,
            'txn_date': '2026-10-06', 'currency_code': 'CNY', 'amount_orig': '7200',
            'allocations': [{'doc_id': did, 'amount': '1000', 'settle_amount': '7200'}]})
        a = self.conn.execute("SELECT * FROM allocation WHERE txn_id=?", (tid,)).fetchone()
        self.assertEqual(core.fmt_amount(a['amount_base']), '7200.00')
        self.assertEqual(core.fmt_amount(a['fx_diff_base']), '-25.00')

    def test_missing_rate_raises(self):
        self.conn.execute("INSERT OR IGNORE INTO currency(code,name,symbol,decimal_places) "
                          "VALUES('GBP','英镑','£',2)")
        with self.assertRaises(core.InputError):
            services.create_doc(self.conn, {'direction': 'AR', 'partner_id': 1,
                                            'doc_date': '2026-10-05', 'currency_code': 'GBP',
                                            'amount_orig': '100'})

    def test_invoice_void_releases_quota(self):
        did = self._doc()
        iid = services.create_invoice(self.conn, {
            'invoice_no': 'INV-T-1', 'invoice_type': 'OUTPUT', 'partner_id': 1,
            'invoice_date': '2026-10-06', 'currency_code': 'CNY', 'amount_orig': '1000',
            'links': [{'doc_id': did, 'amount': '1000'}]})
        row = self.conn.execute("SELECT * FROM ar_ap_doc WHERE id=?", (did,)).fetchone()
        self.assertEqual(row['invoice_status'], 'FULL')
        services.void_invoice(self.conn, iid)
        row = self.conn.execute("SELECT * FROM ar_ap_doc WHERE id=?", (did,)).fetchone()
        self.assertEqual(row['invoice_status'], 'NONE')
        self.assertEqual(row['invoiced_orig'], 0)
        links = self.conn.execute("SELECT COUNT(*) c FROM invoice_link WHERE invoice_id=?",
                                  (iid,)).fetchone()['c']
        self.assertEqual(links, 1)

    def test_void_doc_with_settlement_blocked(self):
        did = self._doc()
        services.create_txn(self.conn, {'txn_type': 'RECEIPT', 'partner_id': 1, 'account_id': 1,
                                        'txn_date': '2026-10-06', 'currency_code': 'CNY',
                                        'amount_orig': '100',
                                        'allocations': [{'doc_id': did, 'amount': '100'}]})
        with self.assertRaises(core.InputError):
            services.void_doc(self.conn, did, '测试')

    def test_account_currency_mismatch(self):
        with self.assertRaises(core.InputError):
            services.create_txn(self.conn, {'txn_type': 'RECEIPT', 'account_id': 3,
                                            'txn_date': '2026-10-06', 'currency_code': 'CNY',
                                            'amount_orig': '100'})

    def test_trigger_guard(self):
        did = self._doc()
        with self.assertRaises(Exception):
            self.conn.execute("UPDATE ar_ap_doc SET settled_orig=99999999 WHERE id=?", (did,))


# ---------------------------------------------------------------- HTTP
class HttpTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        db.init_db()
        cls.httpd = ThreadingHTTPServer(('127.0.0.1', 0), web.Handler)
        cls.port = cls.httpd.server_address[1]
        threading.Thread(target=cls.httpd.serve_forever, daemon=True).start()
        cls.cookie = cls._bootstrap_admin()

    @classmethod
    def _bootstrap_admin(cls):
        r, data, cookie = cls.raw('POST', '/api/auth/login',
                                  {'login': 'admin', 'password': 'admin123'})
        if r == 200:
            # 改密会轮换当前会话 token，必须使用响应里新下发的 cookie
            r2, data2, cookie2 = cls.raw('POST', '/api/auth/password',
                                         {'old_password': 'admin123',
                                          'new_password': 'admin2026x'}, cookie)
            assert r2 == 200, data2
            return cookie2
        r, data, cookie = cls.raw('POST', '/api/auth/login',
                                  {'login': 'admin', 'password': 'admin2026x'})
        assert r == 200, data
        return cookie

    @classmethod
    def tearDownClass(cls):
        cls.httpd.shutdown()
        cls.httpd.server_close()

    @classmethod
    def raw(cls, method, path, body=None, cookie=None, headers=None):
        c = http.client.HTTPConnection('127.0.0.1', cls.port, timeout=10)
        h = {'Content-Type': 'application/json'}
        if cookie:
            h['Cookie'] = cookie
        h.update(headers or {})
        payload = body if isinstance(body, (bytes, str)) else (
            json.dumps(body, ensure_ascii=False) if body is not None else None)
        if isinstance(payload, str):
            payload = payload.encode('utf-8')
        c.request(method, path, body=payload, headers=h)
        r = c.getresponse()
        data = r.read()
        set_cookie = r.getheader('Set-Cookie') or ''
        c.close()
        return r.status, data, (set_cookie.split(';')[0] if set_cookie else cookie)

    def req(self, method, path, body=None, auth=True, headers=None):
        return self.raw(method, path, body, self.cookie if auth else None, headers)

    def j(self, method, path, body=None, auth=True, headers=None):
        s, data, _ = self.req(method, path, body, auth, headers)
        try:
            return s, json.loads(data)
        except Exception:
            return s, data

    # --- 认证
    def test_01_unauthenticated(self):
        s, _ = self.j('GET', '/api/reports/summary', auth=False)
        self.assertEqual(s, 401)

    def test_02_wrong_password(self):
        s, d = self.j('POST', '/api/auth/login',
                      {'login': 'admin', 'password': 'wrong-pass1'}, auth=False)
        self.assertEqual(s, 401)

    def test_03_me(self):
        s, d = self.j('GET', '/api/auth/me')
        self.assertEqual(s, 200)
        self.assertEqual(d['role'], 'ADMIN')

    # --- 静态与安全
    def test_index_and_headers(self):
        s, _, _ = self.req('GET', '/', auth=False)
        self.assertEqual(s, 200)
        c = http.client.HTTPConnection('127.0.0.1', self.port, timeout=10)
        c.request('GET', '/')
        r = c.getresponse()
        r.read()
        self.assertEqual(r.getheader('X-Content-Type-Options'), 'nosniff')
        self.assertIn("default-src 'self'", r.getheader('Content-Security-Policy') or '')
        c.close()

    def test_traversal_404(self):
        for p in ('/../schema.sql', '/..%2fschema.sql', '/static/../../server.py'):
            s, _, _ = self.req('GET', p, auth=False)
            self.assertEqual(s, 404, p)

    def test_cross_origin_blocked(self):
        s, d = self.j('POST', '/api/docs', {'direction': 'AR'},
                      headers={'Origin': 'http://evil.example'})
        self.assertEqual(s, 403)
        self.assertIn('跨站', d['error'])

    def test_body_too_large(self):
        big = b'{"x":"' + b'a' * (core.MAX_BODY_BYTES * 20 + 100) + b'"}'
        s, _ = self.j('POST', '/api/docs', big)
        self.assertEqual(s, 413)

    def test_bad_json(self):
        s, d = self.j('POST', '/api/docs', b'{not json')
        self.assertEqual(s, 400)

    def test_invalid_amount_message(self):
        s, d = self.j('POST', '/api/docs',
                      {'direction': 'AR', 'partner_id': 1, 'amount_orig': 'abc'})
        self.assertEqual(s, 400)
        self.assertIn('金额', d['error'])
        self.assertNotIn('服务器', d['error'])

    def test_reports_ok(self):
        for path in ('/api/reports/summary', '/api/reports/quadrant', '/api/reports/currency',
                     '/api/reports/aging?direction=AR', '/api/reports/cashflow?months=12'):
            s, _ = self.j('GET', path)
            self.assertEqual(s, 200, path)

    # --- 角色
    def test_role_enforcement(self):
        s, d = self.j('POST', '/api/users', {'login': 'clerk_t', 'name': '测试录入',
                                             'password': 'clerk1234', 'role': 'CLERK'})
        self.assertIn(s, (200, 400))

        s, d, ck = self.raw('POST', '/api/auth/login',
                            {'login': 'clerk_t', 'password': 'clerk1234'})
        if s != 200:
            self.skipTest('录入员账号已存在且密码已改')
        # 改密会轮换会话，用新 cookie 继续
        s, d, ck = self.raw('POST', '/api/auth/password',
                            {'old_password': 'clerk1234', 'new_password': 'clerk1235'}, ck)
        self.assertEqual(s, 200, d)

        s, _, _ = self.raw('POST', '/api/docs/1/confirm', None, ck)
        self.assertEqual(s, 403)
        s, _, _ = self.raw('POST', '/api/partners', {'name': 'x'}, ck)
        self.assertEqual(s, 403)
        s, _, _ = self.raw('POST', '/api/import?kind=docs', {'data': ''}, ck)
        self.assertEqual(s, 403)

    # --- 附件
    def test_attachment_roundtrip(self):
        # 附件必须挂到真实存在的业务对象
        s, d = self.j('POST', '/api/docs', {
            'direction': 'AR', 'partner_id': 1, 'doc_date': '2026-11-01',
            'currency_code': 'CNY', 'amount_orig': '100'})
        self.assertEqual(s, 200, d)
        doc_id = d['id']

        s, d = self.j('POST', '/api/attachments', {
            'biz_type': 'DOC', 'biz_id': 999999, 'filename': '孤儿.png',
            'data': base64.b64encode(PNG).decode()})
        self.assertEqual(s, 400, '不能挂到不存在的业务对象')

        s, d = self.j('POST', '/api/attachments', {
            'biz_type': 'DOC', 'biz_id': doc_id, 'filename': '票.png',
            'data': base64.b64encode(PNG).decode()})
        self.assertEqual(s, 200, d)
        aid = d['id']

        s, d = self.j('GET', f'/api/attachments?biz_type=DOC&biz_id={doc_id}')
        self.assertEqual(s, 200)
        self.assertTrue(any(x['id'] == aid for x in d))

        item = next(x for x in d if x['id'] == aid)
        self.assertTrue(item['uuid'])
        self.assertTrue(item['url'].split('?')[0].endswith('/file'))
        self.assertIn('biz=', item['url'])

        s, data, _ = self.req('GET', item['url'])
        self.assertEqual(s, 200)
        self.assertEqual(data, PNG)

        # 仅凭 uuid 不能取文件：必须带与附件一致的归属标识
        s, _, _ = self.req('GET', f"/api/attachments/{item['uuid']}/file")
        self.assertEqual(s, 403)
        s, _, _ = self.req('GET', f"/api/attachments/{item['uuid']}/file?biz=DOC-999999")
        self.assertEqual(s, 403)

        # 数字 ID 不再对外暴露
        s, _, _ = self.req('GET', f'/api/attachments/{aid}/file')
        self.assertEqual(s, 404)

        s, d = self.j('DELETE', f'/api/attachments/{aid}')
        self.assertEqual(s, 200)

    def test_attachment_rejects_bad_type(self):
        s, d = self.j('POST', '/api/attachments', {
            'biz_type': 'INVOICE', 'biz_id': 1, 'filename': 'x.exe',
            'data': base64.b64encode(b'MZ').decode()})
        self.assertEqual(s, 400)

    # --- 导出 / 导入
    def test_export_ledger(self):
        s, data, _ = self.req('GET', '/api/export?kind=AR')
        self.assertEqual(s, 200)
        self.assertEqual(data[:2], b'PK')

    def test_export_statement(self):
        s, data, _ = self.req('GET',
                              '/api/export/statement?partner_id=1&direction=AR'
                              '&from=2000-01-01&to=2030-01-01')
        self.assertEqual(s, 200)
        self.assertEqual(data[:2], b'PK')

    def test_import_template(self):
        s, data, _ = self.req('GET', '/api/import/template?kind=docs')
        self.assertEqual(s, 200)
        rows = xlsx.parse_xlsx(data)
        self.assertEqual(rows[0][0], '方向')

    def test_import_docs_success(self):
        rows = [['方向', '业务日期', '往来单位', '币种', '金额', '汇率', '到期日', '分类', '备注'],
                ['应收', '2026-09-01', '导入客户A', 'CNY', '8800', '', '2026-10-01', '技术服务收入', ''],
                ['应付', '2026-09-05', '华信印刷有限公司', 'CNY', '1200', '', '', '外包服务', '']]
        data = base64.b64encode(xlsx.build_xlsx([('导入', rows)])).decode()
        s, d = self.j('POST', '/api/import?kind=docs',
                      {'filename': 't.xlsx', 'data': data, 'confirm': '1'})
        self.assertEqual(s, 200, d)
        self.assertEqual(d['created'], 2)
        s, docs = self.j('GET', '/api/docs?direction=AR&q=' + quote('导入客户A'))
        self.assertEqual(len(docs), 1)
        self.assertEqual(docs[0]['doc_status'], 'CONFIRMED')

    def test_import_docs_all_or_nothing(self):
        rows = [['方向', '业务日期', '往来单位', '币种', '金额'],
                ['应收', '2026-09-01', '好客户', 'CNY', '100'],
                ['应收', '2026-09-02', '', 'CNY', '200']]
        data = base64.b64encode(xlsx.build_xlsx([('bad', rows)])).decode()
        s, d = self.j('POST', '/api/import?kind=docs',
                      {'filename': 'b.xlsx', 'data': data, 'confirm': '1'})
        self.assertEqual(s, 400)
        self.assertIn('第 3 行', d['error'])
        s, docs = self.j('GET', '/api/docs?direction=AR&q=' + quote('好客户'))
        self.assertEqual(len(docs), 0, '校验失败时不应写入任何数据')

    # --- 提醒
    def test_reminders(self):
        s, d = self.j('GET', '/api/reminders')
        self.assertEqual(s, 200)
        self.assertIn('overdue_ar', d)
        self.assertIn('pending_invoice', d)
        self.assertIsNotNone(d.get('settings'))

    def test_settings_admin_only(self):
        s, d = self.j('PUT', '/api/settings', {'remind_hour': '9'})
        self.assertEqual(s, 200)


class TestMigration(unittest.TestCase):
    """模拟 v1.2 老库（无 op_log、attachment 无 uuid），验证升级幂等。"""

    def _old_db(self, name):
        path = os.path.join(TMP_DIR, name)
        conn = sqlite3.connect(path)
        conn.executescript("""
            CREATE TABLE attachment (
              id INTEGER PRIMARY KEY AUTOINCREMENT, biz_type TEXT, biz_id INTEGER,
              filename TEXT, stored_name TEXT, size INTEGER, mime TEXT,
              uploaded_by TEXT, created_at TEXT);
            INSERT INTO attachment(biz_type,biz_id,filename,stored_name,size)
              VALUES('INVOICE',1,'a.png','x.png',10);
            PRAGMA user_version=0;
        """)
        conn.commit()
        conn.row_factory = sqlite3.Row
        return conn

    def test_upgrade_from_v1(self):
        conn = self._old_db('old1.db')
        applied = db.migrate(conn)
        self.assertEqual(applied, list(range(1, db.SCHEMA_VERSION + 1)),
                         '应按版本逐级补齐')
        ver = conn.execute('PRAGMA user_version').fetchone()[0]
        self.assertEqual(ver, db.SCHEMA_VERSION)
        cols = [r['name'] for r in conn.execute('PRAGMA table_info(attachment)')]
        self.assertIn('uuid', cols)
        row = conn.execute("SELECT uuid FROM attachment").fetchone()
        self.assertTrue(row['uuid'], '老附件应回填 uuid')
        self.assertTrue(conn.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='op_log'").fetchone())
        self.assertTrue(conn.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='partner_group'").fetchone())
        # 再跑一次应当无操作（幂等）
        self.assertEqual(db.migrate(conn), [])
        conn.close()

    def test_upgrade_is_idempotent_twice(self):
        conn = self._old_db('old2.db')
        db.migrate(conn)
        again = db.migrate(conn)
        self.assertEqual(again, [])
        conn.close()


class TestPaginationAndAudit(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        db.init_db()
        cls.httpd = ThreadingHTTPServer(('127.0.0.1', 0), web.Handler)
        cls.port = cls.httpd.server_address[1]
        threading.Thread(target=cls.httpd.serve_forever, daemon=True).start()
        cls.cookie = cls.login()

    @classmethod
    def login(cls):
        s, data, ck, _ = cls.raw('POST', '/api/auth/login',
                                 {'login': 'admin', 'password': 'admin123'})
        if s != 200:
            s, data, ck, _ = cls.raw('POST', '/api/auth/login',
                                     {'login': 'admin', 'password': 'admin2026x'})
        else:
            cls.raw('POST', '/api/auth/password',
                    {'old_password': 'admin123', 'new_password': 'admin2026x'}, ck)
        assert s == 200, data
        return ck

    @classmethod
    def tearDownClass(cls):
        cls.httpd.shutdown()
        cls.httpd.server_close()

    @classmethod
    def raw(cls, method, path, body=None, cookie=None):
        c = http.client.HTTPConnection('127.0.0.1', cls.port, timeout=10)
        h = {'Content-Type': 'application/json'}
        if cookie:
            h['Cookie'] = cookie
        payload = json.dumps(body, ensure_ascii=False).encode() if body is not None else None
        c.request(method, path, body=payload, headers=h)
        r = c.getresponse()
        data = r.read()
        sc = r.getheader('Set-Cookie') or ''
        total = r.getheader('X-Total-Count')
        c.close()
        return r.status, data, (sc.split(';')[0] if sc else cookie), total

    def test_pagination_header(self):
        for i in range(5):
            self.raw('POST', '/api/docs', {'direction': 'AR', 'partner_id': 1,
                                           'doc_date': '2026-10-0' + str(i + 1),
                                           'currency_code': 'CNY',
                                           'amount_orig': str(100 + i)}, self.cookie)
        s, data, _, total = self.raw('GET', '/api/docs?direction=AR&limit=2', None, self.cookie)
        self.assertEqual(s, 200)
        self.assertEqual(len(json.loads(data)), 2)
        self.assertGreaterEqual(int(total), 5)

        s, data, _, total = self.raw('GET', '/api/docs?direction=AR&limit=999', None, self.cookie)
        self.assertEqual(s, 400, '超过上限应拒绝')

    def test_oplog_records_void(self):
        s, data, _, _ = self.raw('POST', '/api/docs',
                                 {'direction': 'AR', 'partner_id': 1,
                                  'doc_date': '2026-10-09', 'currency_code': 'CNY',
                                  'amount_orig': '88'}, self.cookie)
        did = json.loads(data)['id']
        s, _, _, _ = self.raw('POST', f'/api/docs/{did}/void', {'reason': '测试作废'}, self.cookie)
        self.assertEqual(s, 200)
        s, data, _, _ = self.raw('GET', '/api/oplog?limit=10', None, self.cookie)
        self.assertEqual(s, 200)
        logs = json.loads(data)
        self.assertTrue(any(x['action'] == 'DOC_VOID' and x['biz_id'] == did for x in logs),
                        logs)

    def test_error_has_code(self):
        s, data, _, _ = self.raw('POST', '/api/docs',
                                 {'direction': 'AR', 'partner_id': 1, 'amount_orig': 'abc'},
                                 self.cookie)
        self.assertEqual(s, 400)
        body = json.loads(data)
        self.assertEqual(body['code'], 'VALIDATION')
        self.assertIn('金额', body['error'])


class TestReports(unittest.TestCase):
    """财务报告 / 分析 / 导出。"""

    @classmethod
    def setUpClass(cls):
        db.init_db()
        cls.httpd = ThreadingHTTPServer(('127.0.0.1', 0), web.Handler)
        cls.port = cls.httpd.server_address[1]
        threading.Thread(target=cls.httpd.serve_forever, daemon=True).start()
        s, data, ck, _ = cls.raw('POST', '/api/auth/login',
                                 {'login': 'admin', 'password': 'admin123'})
        if s != 200:
            s, data, ck, _ = cls.raw('POST', '/api/auth/login',
                                     {'login': 'admin', 'password': 'admin2026x'})
        else:
            cls.raw('POST', '/api/auth/password',
                    {'old_password': 'admin123', 'new_password': 'admin2026x'}, ck)
        cls.cookie = ck

    @classmethod
    def tearDownClass(cls):
        cls.httpd.shutdown()
        cls.httpd.server_close()

    @classmethod
    def raw(cls, method, path, body=None, cookie=None):
        c = http.client.HTTPConnection('127.0.0.1', cls.port, timeout=10)
        h = {'Content-Type': 'application/json'}
        if cookie:
            h['Cookie'] = cookie
        payload = json.dumps(body, ensure_ascii=False).encode() if body is not None else None
        c.request(method, path, body=payload, headers=h)
        r = c.getresponse()
        data = r.read()
        sc = r.getheader('Set-Cookie') or ''
        ctype = r.getheader('Content-Type') or ''
        c.close()
        return r.status, data, (sc.split(';')[0] if sc else cookie), ctype

    def get(self, path):
        s, data, _, ctype = self.raw('GET', path, None, self.cookie)
        return s, data, ctype

    def test_four_reports(self):
        for kind, col in (('pnl', '类别'), ('balance', '项目'),
                          ('invoice', '往来单位'), ('cashflow', '月份')):
            s, data, _ = self.get(f'/api/reports/financial?kind={kind}'
                                  '&from=2026-01-01&to=2026-12-31')
            self.assertEqual(s, 200, kind)
            d = json.loads(data)
            self.assertEqual(d['columns'][0]['label'], col)
            self.assertTrue(d['totals'])
            self.assertIn('note', d)

    def test_invalid_kind(self):
        s, data, _ = self.get('/api/reports/financial?kind=nope')
        self.assertEqual(s, 400)

    def test_bad_range(self):
        s, data, _ = self.get('/api/reports/financial?kind=pnl'
                              '&from=2026-12-31&to=2026-01-01')
        self.assertEqual(s, 400)
        self.assertIn('开始日期', json.loads(data)['error'])

    def test_analysis_kpis(self):
        s, data, _ = self.get('/api/reports/analysis?from=2026-01-01&to=2026-12-31')
        self.assertEqual(s, 200)
        d = json.loads(data)
        self.assertEqual(len(d['kpis']), 8)
        for k in ('monthly', 'aging', 'expense_mix', 'top_customers'):
            self.assertIn(k, d['charts'])

    def test_export_xlsx_and_csv(self):
        s, data, ctype = self.get('/api/export/report?kind=pnl&format=xlsx'
                                  '&from=2026-01-01&to=2026-12-31')
        self.assertEqual(s, 200)
        self.assertEqual(data[:2], b'PK')

        s, data, ctype = self.get('/api/export/report?kind=pnl&format=csv'
                                  '&from=2026-01-01&to=2026-12-31')
        self.assertEqual(s, 200)
        self.assertTrue(ctype.startswith('text/csv'))
        self.assertTrue(data.startswith(b'\xef\xbb\xbf'), 'CSV 应带 BOM 以便 Excel 识别')

    def test_csv_formula_injection(self):
        data, _ = exports.report_csv({
            'title': '注入测试', 'period': {'to': '2026-11-01'},
            'columns': [{'key': 'a', 'label': 'A', 'align': 'left'}],
            'rows': [{'a': '=HYPERLINK("http://evil")'}, {'a': '-123.45'}],
            'totals': []})
        text = data.decode('utf-8-sig')
        self.assertIn("'=HYPERLINK", text, '公式开头必须转义')
        self.assertIn('-123.45', text)
        self.assertNotIn("'-123.45", text, '负数不能被当成文本')

    def test_user_password_reset(self):
        """重置密码必须走 /users/{id}/reset，不能被通用创建分支吞掉。"""
        login = 'resetprobe'
        s, data, _, _ = self.raw('POST', '/api/users',
                                 {'login': login, 'name': '重置测试',
                                  'password': 'Init@2026x', 'role': 'CLERK'}, self.cookie)
        self.assertEqual(s, 200, data)
        s, data, _, _ = self.raw('GET', '/api/users', None, self.cookie)
        uid = next(u['id'] for u in json.loads(data) if u['login'] == login)

        s, data, _, _ = self.raw('POST', f'/api/users/{uid}/reset',
                                 {'password': 'New@2026y'}, self.cookie)
        self.assertEqual(s, 200, data)

        s, data, _, _ = self.raw('POST', '/api/auth/login',
                                 {'login': login, 'password': 'Init@2026x'})
        self.assertEqual(s, 401, '旧密码必须失效')
        s, data, _, _ = self.raw('POST', '/api/auth/login',
                                 {'login': login, 'password': 'New@2026y'})
        self.assertEqual(s, 200, data)
        self.assertEqual(json.loads(data)['must_change_pwd'], 1)

    def _post(self, path, body):
        return self.raw('POST', path, body, self.cookie)

    def test_tax_invoice_import(self):
        csv_text = ('发票号码,开票日期,销方名称,购方名称,价税合计,税额,发票种类,发票状态\n'
                    '24410000000000000001,2026-10-05,示例科技有限公司,税局客户A,10000,566.04,'
                    '电子普通发票,正常\n'
                    '24410000000000000002,2026-10-06,税局供应商B,示例科技有限公司,5000,283.02,'
                    '增值税专用发票,正常\n')
        data = base64.b64encode(csv_text.encode('gbk')).decode()
        s, resp, _, _ = self._post('/api/tax-import',
                                   {'filename': 'tax.csv', 'data': data, 'dry_run': '1'})
        self.assertEqual(s, 200, resp[:200])
        d = json.loads(resp)
        self.assertEqual(d['summary']['new'], 2)
        self.assertEqual(d['summary']['output'], 1)
        self.assertEqual(d['summary']['input'], 1)

        s, resp, _, _ = self._post('/api/tax-import',
                                   {'filename': 'tax.csv', 'data': data, 'dry_run': '0'})
        d = json.loads(resp)
        self.assertEqual(s, 200, d)
        self.assertEqual(d['created'], 2)

        s, resp, _, _ = self._post('/api/tax-import',
                                   {'filename': 'tax.csv', 'data': data, 'dry_run': '1'})
        self.assertEqual(json.loads(resp)['summary']['dup'], 2, '重复导入应被识别')

        s, data2, _, _ = self.raw('GET', '/api/invoices', None, self.cookie)
        rows = json.loads(data2)
        mine = [r for r in rows if r['invoice_no'].startswith('2441000000000000000')]
        self.assertEqual(len(mine), 2)
        self.assertEqual({r['invoice_type'] for r in mine}, {'OUTPUT', 'INPUT'})

    def test_import_undo(self):
        csv_text = ('交易日期,摘要,对方户名,收入,支出,余额\n'
                    '2026-11-01,撤销测试,某客户,1234.00,,100000\n')
        data = base64.b64encode(csv_text.encode('gbk')).decode()
        s, resp, _, _ = self._post('/api/bank-import',
                                   {'account_id': 1, 'filename': 'b.csv', 'data': data,
                                    'dry_run': '0'})
        d = json.loads(resp)
        self.assertEqual(d['created'], 1)
        batch = d['batch']

        s, resp, _, _ = self.raw('GET', '/api/import-batches', None, self.cookie)
        self.assertTrue(any(x['batch'] == batch for x in json.loads(resp)))

        s, resp, _, _ = self._post(f'/api/import-batches/{batch}/undo', {})
        d = json.loads(resp)
        self.assertEqual(s, 200, d)
        self.assertEqual(d['deleted_txn'], 1)

        s, resp, _, _ = self.raw('GET', '/api/import-batches', None, self.cookie)
        batches = json.loads(resp)
        kept = next((x for x in batches if x['batch'] == batch), None)
        # BIZ-23：批次记录保留并标记已撤销，便于追溯；不再静默删除
        self.assertIsNotNone(kept, batches)
        self.assertIn('已撤销', kept.get('filename') or '')

    def test_bank_force_duplicate(self):
        csv_text = ('交易日期,摘要,对方户名,收入,支出,余额\n'
                    '2026-11-02,强制导入,某客户,777.00,,100000\n')
        data = base64.b64encode(csv_text.encode('gbk')).decode()
        self._post('/api/bank-import', {'account_id': 1, 'filename': 'f.csv',
                                        'data': data, 'dry_run': '0'})
        s, resp, _, _ = self._post('/api/bank-import',
                                   {'account_id': 1, 'filename': 'f.csv', 'data': data,
                                    'dry_run': '0', 'force': '1'})
        d = json.loads(resp)
        self.assertEqual(d['created'], 1, '强制导入应写入重复行')

    def test_ledger_csv(self):
        s, data, _, ctype = self.raw('GET', '/api/export?kind=AR&format=csv', None, self.cookie)
        self.assertEqual(s, 200)
        self.assertTrue(ctype.startswith('text/csv'))
        self.assertTrue(data.startswith(b'\xef\xbb\xbf'))
        text = data.decode('utf-8-sig')
        self.assertIn('分组', text.splitlines()[0])

    def test_oplog_filter(self):
        s, data, _, _ = self.raw('GET', '/api/oplog?action=TAX_INV_IMPORT', None, self.cookie)
        self.assertEqual(s, 200)
        rows = json.loads(data)
        self.assertTrue(all(x['action'] == 'TAX_INV_IMPORT' for x in rows), rows)

    def test_concurrent_allocation(self):
        """并发核销同一单据，只应成功一次。"""
        s, resp, _, _ = self._post('/api/docs', {
            'direction': 'AR', 'partner_id': 1, 'doc_date': '2026-10-11',
            'currency_code': 'CNY', 'amount_orig': '1000', 'confirm': True})
        did = json.loads(resp)['id']
        tids = []
        for _ in range(8):
            s, resp, _, _ = self._post('/api/txns', {
                'txn_type': 'RECEIPT', 'partner_id': 1, 'account_id': 1,
                'txn_date': '2026-10-12', 'currency_code': 'CNY', 'amount_orig': '1000'})
            tids.append(json.loads(resp)['id'])

        results = []
        lock = threading.Lock()

        def worker(tid):
            st, _, _, _ = self.raw('POST', f'/api/txns/{tid}/allocate',
                                   {'doc_id': did, 'amount': '1000'}, self.cookie)
            with lock:
                results.append(st)

        threads = [threading.Thread(target=worker, args=(t,)) for t in tids]
        for t in threads:
            t.start()
        for t in threads:
            t.join()

        self.assertEqual(results.count(200), 1, f'只应成功一次，实际 {results}')
        s, resp, _, _ = self.raw('GET', f'/api/docs?direction=AR', None, self.cookie)
        doc = next(x for x in json.loads(resp) if x['id'] == did)
        self.assertEqual(doc['doc_status'], 'SETTLED')
        self.assertEqual(doc['settled_orig'], '1000.00')

    def test_export_bundle(self):
        s, data, _ = self.get('/api/export/report-bundle?from=2026-01-01&to=2026-12-31')
        self.assertEqual(s, 200)
        self.assertEqual(data[:2], b'PK')
        import xlsx as _x
        import io as _io
        import zipfile as _zip
        with _zip.ZipFile(_io.BytesIO(data)) as z:
            names = z.namelist()
        self.assertEqual(sum(1 for n in names if n.startswith('xl/worksheets/sheet')), 5,
                         '概览 + 4 张报表')


class TestHardening(unittest.TestCase):
    """商用交付加固：外键校验、状态机、孤儿附件、搜索转义、导出白名单、备份、登录审计。"""

    @classmethod
    def setUpClass(cls):
        db.init_db()
        cls.httpd = ThreadingHTTPServer(('127.0.0.1', 0), web.Handler)
        cls.port = cls.httpd.server_address[1]
        threading.Thread(target=cls.httpd.serve_forever, daemon=True).start()
        s, data, ck, _ = cls.raw('POST', '/api/auth/login',
                                 {'login': 'admin', 'password': 'admin123'})
        if s != 200:
            s, data, ck, _ = cls.raw('POST', '/api/auth/login',
                                     {'login': 'admin', 'password': 'admin2026x'})
        else:
            cls.raw('POST', '/api/auth/password',
                    {'old_password': 'admin123', 'new_password': 'admin2026x'}, ck)
        cls.cookie = ck
        s, data, _, _ = cls.raw('GET', '/api/partners', None, ck)
        cls.pid = json.loads(data)[0]['id']
        s, data, _, _ = cls.raw('GET', '/api/accounts', None, ck)
        cls.acc = next(a for a in json.loads(data) if a['currency_code'] == 'CNY')['id']

    @classmethod
    def tearDownClass(cls):
        cls.httpd.shutdown()
        cls.httpd.server_close()

    @classmethod
    def raw(cls, method, path, body=None, cookie=None):
        c = http.client.HTTPConnection('127.0.0.1', cls.port, timeout=10)
        h = {'Content-Type': 'application/json'}
        if cookie:
            h['Cookie'] = cookie
        payload = json.dumps(body, ensure_ascii=False).encode() if body is not None else None
        c.request(method, path, body=payload, headers=h)
        r = c.getresponse(); data = r.read()
        sc = r.getheader('Set-Cookie') or ''
        c.close()
        return r.status, data, (sc.split(';')[0] if sc else cookie), r.getheader('Content-Type') or ''

    def _new_doc(self, amount='100'):
        s, d, _, _ = self.raw('POST', '/api/docs',
                              {'direction': 'AR', 'partner_id': self.pid,
                               'doc_date': '2026-11-01', 'currency_code': 'CNY',
                               'amount_orig': amount}, self.cookie)
        self.assertEqual(s, 200, d)
        return json.loads(d)['id']

    def test_invalid_refs_return_400(self):
        for path, body in (
            ('/api/partners', {'name': '非法分组', 'group_id': 999999}),
            ('/api/accounts', {'name': '非法币种', 'currency_code': 'XXX'}),
            ('/api/docs', {'direction': 'AR', 'partner_id': self.pid,
                           'doc_date': '2026-11-01', 'currency_code': 'CNY',
                           'amount_orig': '10', 'category_id': 999999}),
        ):
            s, d, _, _ = self.raw('POST', path, body, self.cookie)
            self.assertEqual(s, 400, (path, d))

    def test_closed_doc_cannot_void(self):
        did = self._new_doc('200')
        self.raw('POST', f'/api/docs/{did}/confirm', None, self.cookie)
        self.raw('POST', f'/api/docs/{did}/close', {'reason': 'test'}, self.cookie)
        s, d, _, _ = self.raw('POST', f'/api/docs/{did}/void', {'reason': 'test'}, self.cookie)
        self.assertEqual(s, 400, d)

    def test_confirmed_doc_not_editable(self):
        did = self._new_doc('300')
        self.raw('POST', f'/api/docs/{did}/confirm', None, self.cookie)
        s, d, _, _ = self.raw('PUT', f'/api/docs/{did}',
                              {'direction': 'AR', 'partner_id': self.pid,
                               'doc_date': '2026-11-01', 'currency_code': 'CNY',
                               'amount_orig': '400'}, self.cookie)
        self.assertEqual(s, 400, d)

    def test_orphan_attachment(self):
        s, d, _, _ = self.raw('POST', '/api/attachments',
                              {'biz_type': 'DOC', 'biz_id': 999999, 'filename': 'x.png',
                               'data': base64.b64encode(PNG).decode()}, self.cookie)
        self.assertEqual(s, 400, d)

    def test_search_wildcard_escaped(self):
        s, d, _, _ = self.raw('GET', '/api/docs?q=%25', None, self.cookie)
        self.assertEqual(s, 200)
        self.assertEqual(json.loads(d), [], '字面 % 不应匹配全部')

    def test_export_format_whitelist(self):
        s, d, _, _ = self.raw('GET', '/api/export/report?kind=pnl&format=pdf',
                              None, self.cookie)
        self.assertEqual(s, 400, d)

    def test_backup_api(self):
        s, d, _, _ = self.raw('POST', '/api/admin/backup', {}, self.cookie)
        self.assertEqual(s, 200, d)
        name = json.loads(d)['file']
        s, d, _, _ = self.raw('GET', '/api/admin/backups', None, self.cookie)
        self.assertEqual(s, 200)
        self.assertTrue(any(x['name'] == name for x in json.loads(d)), d)

    def test_login_fail_audit(self):
        s, d, _, _ = self.raw('POST', '/api/auth/login',
                              {'login': 'ghost', 'password': 'bad'})
        self.assertEqual(s, 401)
        s, d, _, _ = self.raw('GET', '/api/oplog?action=LOGIN_FAIL', None, self.cookie)
        self.assertEqual(s, 200)
        self.assertTrue(any(x['user'] == 'ghost' for x in json.loads(d)), d)

    # ---------- 功能审计修复回归 ----------
    def _clerk_cookie(self, login='hardclerk'):
        s, d, _, _ = self.raw('POST', '/api/users',
                              {'login': login, 'name': '加固录入员',
                               'password': 'Hard@2026x', 'role': 'CLERK'}, self.cookie)
        self.assertEqual(s, 200, d)
        s, d, ck, _ = self.raw('POST', '/api/auth/login',
                               {'login': login, 'password': 'Hard@2026x'})
        self.assertEqual(s, 200, d)
        # 改密轮换 token，返回新 cookie
        s, d, ck, _ = self.raw('POST', '/api/auth/password',
                               {'old_password': 'Hard@2026x',
                                'new_password': 'Hard@2026y'}, ck)
        self.assertEqual(s, 200, d)
        return ck

    def test_import_permissions(self):
        ck = self._clerk_cookie()
        bank = base64.b64encode(('交易日期,摘要,对方户名,收入,支出,余额\n'
                                 '2026-11-01,x,y,1,,1\n').encode('gbk')).decode()
        s, d, _, _ = self.raw('POST', '/api/bank-import',
                              {'account_id': self.acc, 'filename': 'p.csv',
                               'data': bank, 'dry_run': '1'}, ck)
        self.assertEqual(s, 403, d)
        tax = base64.b64encode(
            ('发票号码,开票日期,销方名称,购买方名称,价税合计,税额,发票票种,发票状态,是否正数发票\n'
             'P-001,2026-11-01,示例科技有限公司,某客户,10,1,电子普通发票,正常,是\n'
             ).encode('gbk')).decode()
        s, d, _, _ = self.raw('POST', '/api/tax-import',
                              {'filename': 't.csv', 'data': tax, 'dry_run': '1'}, ck)
        self.assertEqual(s, 403, d)
        s, d, _, _ = self.raw('POST', '/api/import?kind=docs',
                              {'data': '', 'filename': 'x.xlsx'}, ck)
        self.assertEqual(s, 403, d)

    def test_last_admin_guard(self):
        s, d, _, _ = self.raw('GET', '/api/users', None, self.cookie)
        me = next(u for u in json.loads(d) if u['login'] == 'admin')
        s, d, _, _ = self.raw('PUT', f"/api/users/{me['id']}",
                              {'name': me['name'], 'role': 'CLERK', 'is_active': 1},
                              self.cookie)
        self.assertEqual(s, 400, '不能修改自己的角色')
        s, d, _, _ = self.raw('PUT', f"/api/users/{me['id']}",
                              {'name': me['name'], 'role': 'ADMIN', 'is_active': 0},
                              self.cookie)
        self.assertEqual(s, 400, '不能停用当前账号')
        s, d, _, _ = self.raw('POST', '/api/users',
                              {'login': 'hardadmin2', 'name': '加固管理员2',
                               'password': 'Hard@2026x', 'role': 'ADMIN'}, self.cookie)
        self.assertEqual(s, 200, d)
        s, d, _, _ = self.raw('GET', '/api/users', None, self.cookie)
        u2 = next(u for u in json.loads(d) if u['login'] == 'hardadmin2')
        s, d, _, _ = self.raw('PUT', f"/api/users/{u2['id']}",
                              {'name': '加固管理员2', 'role': 'CLERK', 'is_active': 1},
                              self.cookie)
        self.assertEqual(s, 200, d)
        con = db.connect()
        n = con.execute("SELECT COUNT(*) FROM app_user "
                        "WHERE role='ADMIN' AND is_active=1").fetchone()[0]
        con.close()
        self.assertGreaterEqual(n, 1, '系统必须保留至少一个启用管理员')

    def test_due_before_doc_rejected(self):
        s, d, _, _ = self.raw('POST', '/api/docs',
                              {'direction': 'AR', 'partner_id': self.pid,
                               'doc_date': '2026-11-10', 'due_date': '2026-11-01',
                               'currency_code': 'CNY', 'amount_orig': '100'},
                              self.cookie)
        self.assertEqual(s, 400, d)

    def test_inactive_partner_rejected(self):
        s, d, _, _ = self.raw('POST', '/api/partners',
                              {'name': '加固停用客户', 'partner_type': 'CUSTOMER'},
                              self.cookie)
        self.assertEqual(s, 200, d)
        s, d, _, _ = self.raw('GET', '/api/partners', None, self.cookie)
        p = next(x for x in json.loads(d) if x['name'] == '加固停用客户')
        s, d, _, _ = self.raw('PUT', f"/api/partners/{p['id']}",
                              {'name': '加固停用客户', 'partner_type': 'CUSTOMER',
                               'default_currency': 'CNY', 'default_credit_days': 30,
                               'is_active': 0}, self.cookie)
        self.assertEqual(s, 200, d)
        s, d, _, _ = self.raw('POST', '/api/docs',
                              {'direction': 'AR', 'partner_id': p['id'],
                               'doc_date': '2026-11-01', 'currency_code': 'CNY',
                               'amount_orig': '10'}, self.cookie)
        self.assertEqual(s, 400, d)

    def test_invalid_enums_rejected(self):
        s, d, _, _ = self.raw('POST', '/api/accounts',
                              {'name': '非法类型', 'account_type': 'HACK',
                               'currency_code': 'CNY'}, self.cookie)
        self.assertEqual(s, 400, d)
        s, d, _, _ = self.raw('POST', '/api/categories',
                              {'name': '非法方向', 'direction': 'XX'}, self.cookie)
        self.assertEqual(s, 400, d)
        s, d, _, _ = self.raw('POST', '/api/partners',
                              {'name': '非法类型客户', 'partner_type': 'HACK'},
                              self.cookie)
        self.assertEqual(s, 400, d)

    # --- v3.5.6：客户地址 + 资金账户开户行地址/联系人/电话 + 客户删除
    def test_partner_address_roundtrip(self):
        s, d, _, _ = self.raw('POST', '/api/partners',
                              {'name': '地址客户A', 'partner_type': 'CUSTOMER',
                               'contact': '王工', 'phone': '0755-8888 6666',
                               'address': '深圳市南山区科技园 1 栋'}, self.cookie)
        self.assertEqual(s, 200, d)
        s, d, _, _ = self.raw('GET', '/api/partners', None, self.cookie)
        p = next(x for x in json.loads(d) if x['name'] == '地址客户A')
        self.assertEqual(p['address'], '深圳市南山区科技园 1 栋')
        self.assertEqual(p['phone'], '0755-8888 6666')
        s, d, _, _ = self.raw('PUT', f"/api/partners/{p['id']}",
                              {'name': '地址客户A', 'partner_type': 'CUSTOMER',
                               'default_currency': 'CNY', 'default_credit_days': 30,
                               'contact': '王工', 'phone': '0755-8888 6666',
                               'address': '深圳市南山区科技园 2 栋', 'is_active': 1},
                              self.cookie)
        self.assertEqual(s, 200, d)
        s, d, _, _ = self.raw('GET', '/api/partners', None, self.cookie)
        p = next(x for x in json.loads(d) if x['name'] == '地址客户A')
        self.assertEqual(p['address'], '深圳市南山区科技园 2 栋')
        s, d, _, _ = self.raw('DELETE', f"/api/partners/{p['id']}", None, self.cookie)
        self.assertEqual(s, 200, d)
        s, d, _, _ = self.raw('GET', '/api/oplog?action=PARTNER_DEL&limit=5', None, self.cookie)
        self.assertTrue(any('地址客户A' in (x.get('detail') or '')
                            for x in json.loads(d)), d)

    def test_partner_field_validation(self):
        s, d, _, _ = self.raw('POST', '/api/partners',
                              {'name': '坏电话客户', 'phone': 'abc'}, self.cookie)
        self.assertEqual(s, 400, d)
        s, d, _, _ = self.raw('POST', '/api/partners',
                              {'name': '长地址客户', 'address': 'x' * 201}, self.cookie)
        self.assertEqual(s, 400, d)
        s, d, _, _ = self.raw('POST', '/api/accounts',
                              {'name': '坏电话账户', 'currency_code': 'CNY',
                               'phone': '12'}, self.cookie)
        self.assertEqual(s, 400, d)

    def test_account_bank_contact_roundtrip(self):
        s, d, _, _ = self.raw('POST', '/api/accounts',
                              {'name': '测试开户账户', 'account_type': 'BANK',
                               'currency_code': 'CNY', 'bank_name': '招商银行',
                               'account_no': '6225 0000 1111',
                               'bank_address': '深圳市福田区深南大道 7088 号',
                               'contact': '李经理', 'phone': '0755-1234 5678'}, self.cookie)
        self.assertEqual(s, 200, d)
        s, d, _, _ = self.raw('GET', '/api/accounts', None, self.cookie)
        a = next(x for x in json.loads(d) if x['name'] == '测试开户账户')
        self.assertEqual(a['bank_address'], '深圳市福田区深南大道 7088 号')
        self.assertEqual(a['contact'], '李经理')
        self.assertEqual(a['phone'], '0755-1234 5678')
        s, d, _, _ = self.raw('PUT', f"/api/accounts/{a['id']}",
                              {'name': '测试开户账户', 'account_type': 'BANK',
                               'currency_code': 'CNY', 'bank_name': '招商银行',
                               'account_no': '6225 0000 1111',
                               'bank_address': '深圳市福田区新地址 1 号',
                               'contact': '张经理', 'phone': '0755-9999 0000',
                               'opening_balance': '0', 'is_active': 1}, self.cookie)
        self.assertEqual(s, 200, d)
        s, d, _, _ = self.raw('GET', '/api/accounts', None, self.cookie)
        a = next(x for x in json.loads(d) if x['name'] == '测试开户账户')
        self.assertEqual(a['contact'], '张经理')
        self.assertTrue(a['bank_address'].endswith('新地址 1 号'), a)

    def test_account_financial_fields_frozen_after_transactions(self):
        s, d, _, _ = self.raw('POST', '/api/accounts',
                              {'name': '流水账户', 'account_type': 'BANK',
                               'currency_code': 'CNY', 'opening_balance': '0'}, self.cookie)
        self.assertEqual(s, 200, d)
        s, d, _, _ = self.raw('GET', '/api/accounts', None, self.cookie)
        aid = next(x['id'] for x in json.loads(d) if x['name'] == '流水账户')
        s, d, _, _ = self.raw('POST', '/api/txns',
                              {'txn_type': 'RECEIPT', 'partner_id': self.pid,
                               'account_id': aid, 'txn_date': core.today(),
                               'currency_code': 'CNY', 'amount_orig': '10'}, self.cookie)
        self.assertEqual(s, 200, d)

        base = {'name': '流水账户', 'account_type': 'BANK',
                'currency_code': 'USD', 'opening_balance': '0', 'is_active': 1}
        s, d, _, _ = self.raw('PUT', f'/api/accounts/{aid}', base, self.cookie)
        self.assertEqual(s, 400, d)
        self.assertIn('不能修改币种', json.loads(d)['error'])
        s, d, _, _ = self.raw('PUT', f'/api/accounts/{aid}',
                              {**base, 'currency_code': 'CNY',
                               'opening_balance': '20'}, self.cookie)
        self.assertEqual(s, 400, d)
        self.assertIn('不能修改期初余额', json.loads(d)['error'])

        s, d, _, _ = self.raw('PUT', f'/api/accounts/{aid}',
                              {**base, 'currency_code': 'CNY', 'is_active': 0}, self.cookie)
        self.assertEqual(s, 200, d)
        s, d, _, _ = self.raw('GET', '/api/reports/summary', None, self.cookie)
        summary = json.loads(d)
        inactive = next(x for x in summary['cash']['accounts'] if x['id'] == aid)
        self.assertEqual(inactive['balance'], '10.00')
        s, d, _, _ = self.raw('POST', '/api/txns',
                              {'txn_type': 'RECEIPT', 'partner_id': self.pid,
                               'account_id': aid, 'txn_date': core.today(),
                               'currency_code': 'CNY', 'amount_orig': '1'}, self.cookie)
        self.assertEqual(s, 400, d)
        self.assertIn('停用', json.loads(d)['error'])

        s, d, _, _ = self.raw('POST', '/api/accounts',
                              {'name': '有期初余额账户', 'account_type': 'CASH',
                               'currency_code': 'CNY', 'opening_balance': '5'}, self.cookie)
        self.assertEqual(s, 200, d)
        s, d, _, _ = self.raw('GET', '/api/accounts', None, self.cookie)
        aid2 = next(x['id'] for x in json.loads(d) if x['name'] == '有期初余额账户')
        s, d, _, _ = self.raw('DELETE', f'/api/accounts/{aid2}', None, self.cookie)
        self.assertEqual(s, 400, d)
        self.assertIn('期初余额', json.loads(d)['error'])

    def test_partner_delete_guard(self):
        s, d, _, _ = self.raw('POST', '/api/partners',
                              {'name': '有单据客户', 'partner_type': 'CUSTOMER'}, self.cookie)
        self.assertEqual(s, 200, d)
        s, d, _, _ = self.raw('GET', '/api/partners', None, self.cookie)
        pid = next(x['id'] for x in json.loads(d) if x['name'] == '有单据客户')
        s, d, _, _ = self.raw('POST', '/api/docs',
                              {'direction': 'AR', 'partner_id': pid,
                               'doc_date': '2026-11-01', 'currency_code': 'CNY',
                               'amount_orig': '10'}, self.cookie)
        self.assertEqual(s, 200, d)
        s, d, _, _ = self.raw('DELETE', f'/api/partners/{pid}', None, self.cookie)
        self.assertEqual(s, 400, d)
        self.assertIn('不能删除', json.loads(d)['error'])
        # 资金账户：管理员可删没有流水的账户，有流水则拒绝（余额不能凭空消失）
        s, d, _, _ = self.raw('POST', '/api/accounts',
                              {'name': '可删账户', 'account_type': 'CASH',
                               'currency_code': 'CNY'}, self.cookie)
        self.assertEqual(s, 200, d)
        s, d, _, _ = self.raw('GET', '/api/accounts', None, self.cookie)
        aid = next(x['id'] for x in json.loads(d) if x['name'] == '可删账户')
        s, d, _, _ = self.raw('DELETE', f'/api/accounts/{aid}', None, self.cookie)
        self.assertEqual(s, 200, d)
        s, d, _, _ = self.raw('DELETE', '/api/partners/999999', None, self.cookie)
        self.assertEqual(s, 400, d)

    # --- v3.5.7：基础资料变更申请（非管理员提交、管理员审核）
    def _clerk(self, tag):
        login = f'mreq_{tag}'
        pwd = 'Mreq#2026a'
        self.raw('POST', '/api/users', {'login': login, 'name': f'申请员{tag}',
                                        'password': pwd, 'role': 'CLERK'}, self.cookie)
        s, d, ck, _ = self.raw('POST', '/api/auth/login', {'login': login, 'password': pwd})
        body = json.loads(d) if d else {}
        if s == 200 and body.get('must_change_pwd'):
            pwd2 = 'Mreq#2026b'
            s, d, ck, _ = self.raw('POST', '/api/auth/password',
                                   {'old_password': pwd, 'new_password': pwd2}, ck)
            self.assertEqual(s, 200, d)
        self.assertEqual(s, 200, d)
        return ck

    def test_master_request_create_flow(self):
        ck = self._clerk('create')
        # 非管理员不能直接新增，错误码要让前端能识别成"去提申请"
        s, d, _, _ = self.raw('POST', '/api/partners',
                              {'name': '申请新增客户'}, ck)
        self.assertEqual(s, 403, d)
        self.assertEqual(json.loads(d).get('code'), 'NEED_APPROVAL')

        s, d, _, _ = self.raw('POST', '/api/master-requests',
                              {'kind': 'partner', 'action': 'create',
                               'payload': {'name': '申请新增客户', 'partner_type': 'CUSTOMER',
                                           'default_currency': 'CNY',
                                           'address': '深圳市南山区申请路 1 号'},
                               'reason': '新客户签约'}, ck)
        self.assertEqual(s, 200, d)
        rid = json.loads(d)['id']

        # 待审核：记录尚不存在，业务上也用不了
        s, d, _, _ = self.raw('GET', '/api/partners', None, self.cookie)
        self.assertNotIn('申请新增客户', [x['name'] for x in json.loads(d)])

        # 非管理员不能自己批
        s, d, _, _ = self.raw('POST', f'/api/master-requests/{rid}/approve', {}, ck)
        self.assertEqual(s, 403, d)

        s, d, _, _ = self.raw('POST', f'/api/master-requests/{rid}/approve', {}, self.cookie)
        self.assertEqual(s, 200, d)
        result_id = json.loads(d)['result_id']
        s, d, _, _ = self.raw('GET', '/api/partners', None, self.cookie)
        row = next(x for x in json.loads(d) if x['id'] == result_id)
        self.assertEqual(row['name'], '申请新增客户')
        self.assertEqual(row['address'], '深圳市南山区申请路 1 号')

    def test_master_request_delete_freeze(self):
        s, d, _, _ = self.raw('POST', '/api/partners',
                              {'name': '待删客户', 'partner_type': 'CUSTOMER'}, self.cookie)
        self.assertEqual(s, 200, d)
        s, d, _, _ = self.raw('GET', '/api/partners', None, self.cookie)
        pid = next(x['id'] for x in json.loads(d) if x['name'] == '待删客户')

        ck = self._clerk('delete')
        s, d, _, _ = self.raw('POST', '/api/master-requests',
                              {'kind': 'partner', 'action': 'delete',
                               'target_id': pid, 'reason': '客户已注销'}, ck)
        self.assertEqual(s, 200, d)
        rid = json.loads(d)['id']

        # 待审期间记录仍在，但被标记为待删除且不能用于新业务
        s, d, _, _ = self.raw('GET', '/api/partners', None, self.cookie)
        row = next(x for x in json.loads(d) if x['id'] == pid)
        self.assertTrue(row['pending_delete'])
        s, d, _, _ = self.raw('POST', '/api/docs',
                              {'direction': 'AR', 'partner_id': pid,
                               'doc_date': '2026-11-01', 'currency_code': 'CNY',
                               'amount_orig': '10'}, self.cookie)
        self.assertEqual(s, 400, d)
        self.assertIn('待审核的删除申请', json.loads(d)['error'])

        s, d, _, _ = self.raw('POST', f'/api/master-requests/{rid}/approve', {}, self.cookie)
        self.assertEqual(s, 200, d)
        s, d, _, _ = self.raw('GET', '/api/partners', None, self.cookie)
        self.assertNotIn(pid, [x['id'] for x in json.loads(d)])

    def test_master_request_reject_cancel_and_dup(self):
        ck = self._clerk('reject')
        s, d, _, _ = self.raw('POST', '/api/master-requests',
                              {'kind': 'account', 'action': 'create',
                               'payload': {'name': '申请账户甲', 'account_type': 'BANK',
                                           'currency_code': 'CNY'}}, ck)
        self.assertEqual(s, 200, d)
        rid = json.loads(d)['id']
        # 同名重复提交要拦住
        s, d, _, _ = self.raw('POST', '/api/master-requests',
                              {'kind': 'account', 'action': 'create',
                               'payload': {'name': '申请账户甲', 'account_type': 'BANK',
                                           'currency_code': 'CNY'}}, ck)
        self.assertEqual(s, 400, d)

        s, d, _, _ = self.raw('POST', f'/api/master-requests/{rid}/reject',
                              {'note': '信息不全'}, self.cookie)
        self.assertEqual(s, 200, d)
        s, d, _, _ = self.raw('GET', '/api/master-requests', None, ck)
        row = next(x for x in json.loads(d) if x['id'] == rid)
        self.assertEqual(row['status'], 'REJECTED')
        self.assertEqual(row['decision_note'], '信息不全')
        s, d, _, _ = self.raw('GET', '/api/accounts', None, self.cookie)
        self.assertNotIn('申请账户甲', [x['name'] for x in json.loads(d)])

        # 撤回自己的申请
        s, d, _, _ = self.raw('POST', '/api/master-requests',
                              {'kind': 'account', 'action': 'create',
                               'payload': {'name': '申请账户乙', 'account_type': 'CASH',
                                           'currency_code': 'CNY'}}, ck)
        rid2 = json.loads(d)['id']
        s, d, _, _ = self.raw('POST', f'/api/master-requests/{rid2}/cancel', {}, ck)
        self.assertEqual(s, 200, d)
        # 已处理的申请不能重复操作
        s, d, _, _ = self.raw('POST', f'/api/master-requests/{rid2}/approve', {}, self.cookie)
        self.assertEqual(s, 400, d)

    def test_master_request_delete_with_refs_rejected(self):
        s, d, _, _ = self.raw('POST', '/api/partners',
                              {'name': '有单客户', 'partner_type': 'CUSTOMER'}, self.cookie)
        s, d, _, _ = self.raw('GET', '/api/partners', None, self.cookie)
        pid = next(x['id'] for x in json.loads(d) if x['name'] == '有单客户')
        self.raw('POST', '/api/docs',
                 {'direction': 'AR', 'partner_id': pid, 'doc_date': '2026-11-02',
                  'currency_code': 'CNY', 'amount_orig': '50'}, self.cookie)
        ck = self._clerk('refs')
        s, d, _, _ = self.raw('POST', '/api/master-requests',
                              {'kind': 'partner', 'action': 'delete',
                               'target_id': pid}, ck)
        rid = json.loads(d)['id']
        s, d, _, _ = self.raw('POST', f'/api/master-requests/{rid}/approve', {}, self.cookie)
        self.assertEqual(s, 400, d)
        self.assertIn('不能删除', json.loads(d)['error'])
        # 审核失败后申请仍是待审核，管理员可以改为驳回
        s, d, _, _ = self.raw('GET', '/api/master-requests?status=PENDING', None, self.cookie)
        self.assertIn(rid, [x['id'] for x in json.loads(d)])

    # --- v3.5.8：开票信息 / 收付款银行账号 / 结算单号 / 付款方账户
    def test_partner_invoice_info_and_bank_accounts(self):
        s, d, _, _ = self.raw('POST', '/api/partners',
                              {'name': '开票信息客户', 'partner_type': 'CUSTOMER',
                               'invoice_title': '开票信息客户有限公司',
                               'invoice_tax_no': '91310115MA1HAYEY9E',
                               'invoice_bank': '招商银行深圳分行',
                               'invoice_account': '6225 8888 0000 1111',
                               'invoice_address': '深圳市南山区科技园 1 栋',
                               'invoice_phone': '0755-8888 6666'}, self.cookie)
        self.assertEqual(s, 200, d)
        s, d, _, _ = self.raw('GET', '/api/partners', None, self.cookie)
        p = next(x for x in json.loads(d) if x['name'] == '开票信息客户')
        self.assertEqual(p['invoice_tax_no'], '91310115MA1HAYEY9E')
        self.assertEqual(p['invoice_bank'], '招商银行深圳分行')
        self.assertEqual(p['invoice_account'], '6225 8888 0000 1111')

        # 校验：税号长度/字符、账号字符
        s, d, _, _ = self.raw('POST', '/api/partners',
                              {'name': '坏税号客户', 'invoice_tax_no': '123'}, self.cookie)
        self.assertEqual(s, 400, d)
        self.assertIn('税号', json.loads(d)['error'])
        s, d, _, _ = self.raw('POST', '/api/partners',
                              {'name': '坏账号客户', 'invoice_account': '12'}, self.cookie)
        self.assertEqual(s, 400, d)

        # 银行账号：首个自动默认，重复账号被拒
        s, d, _, _ = self.raw('POST', f"/api/partners/{p['id']}/bank-accounts",
                              {'bank_name': '招商银行', 'account_no': '6225888800001111',
                               'account_name': '开票信息客户', 'currency_code': 'CNY'}, self.cookie)
        self.assertEqual(s, 200, d)
        s, d, _, _ = self.raw('POST', f"/api/partners/{p['id']}/bank-accounts",
                              {'bank_name': '招商银行', 'account_no': '6225888800001111'}, self.cookie)
        self.assertEqual(s, 400, d)
        s, d, _, _ = self.raw('POST', f"/api/partners/{p['id']}/bank-accounts",
                              {'bank_name': '工商银行', 'account_no': '6222022200002222'}, self.cookie)
        self.assertEqual(s, 200, d)
        s, d, _, _ = self.raw('GET', f"/api/partners/{p['id']}/bank-accounts", None, self.cookie)
        accs = json.loads(d)
        self.assertEqual(len(accs), 2)
        self.assertEqual(sum(1 for a in accs if a['is_default']), 1)
        first = next(a for a in accs if a['account_no'] == '6225888800001111')
        second = next(a for a in accs if a['account_no'] == '6222022200002222')
        self.assertEqual(first['is_default'], 1)

        # 设为默认会把原默认取消
        s, d, _, _ = self.raw('PUT', f"/api/partners/{p['id']}/bank-accounts/{second['id']}",
                              {'bank_name': '工商银行', 'account_no': '6222022200002222',
                               'currency_code': 'CNY', 'is_default': 1}, self.cookie)
        self.assertEqual(s, 200, d)
        s, d, _, _ = self.raw('GET', f"/api/partners/{p['id']}/bank-accounts", None, self.cookie)
        accs = json.loads(d)
        self.assertEqual([a['account_no'] for a in accs if a['is_default']],
                         ['6222022200002222'])

        # 删除默认账号后，剩余账号自动接任默认
        s, d, _, _ = self.raw('DELETE', f"/api/partners/{p['id']}/bank-accounts/{second['id']}",
                              None, self.cookie)
        self.assertEqual(s, 200, d)
        s, d, _, _ = self.raw('GET', f"/api/partners/{p['id']}/bank-accounts", None, self.cookie)
        accs = json.loads(d)
        self.assertEqual(len(accs), 1)
        self.assertEqual(accs[0]['is_default'], 1)

        # 录入员可查看，不能新增
        ck = self._clerk('bank')
        s, d, _, _ = self.raw('GET', f"/api/partners/{p['id']}/bank-accounts", None, ck)
        self.assertEqual(s, 200, d)
        self.assertEqual(len(json.loads(d)), 1)
        s, d, _, _ = self.raw('POST', f"/api/partners/{p['id']}/bank-accounts",
                              {'account_no': '6222000000003333'}, ck)
        self.assertEqual(s, 403, d)

    def test_settlement_no_and_search(self):
        s, d, _, _ = self.raw('POST', '/api/docs',
                              {'direction': 'AR', 'partner_id': self.pid,
                               'doc_date': '2026-11-03', 'currency_code': 'CNY',
                               'amount_orig': '120', 'settlement_no': 'JS-2026-0001'}, self.cookie)
        self.assertEqual(s, 200, d)
        did = json.loads(d)['id']
        s, d, _, _ = self.raw('GET', '/api/docs?direction=AR&q=JS-2026', None, self.cookie)
        self.assertIn(did, [x['id'] for x in json.loads(d)])
        s, d, _, _ = self.raw('GET', '/api/docs?direction=AR&settlement_no=0001', None, self.cookie)
        self.assertIn(did, [x['id'] for x in json.loads(d)])
        # 草稿可改结算单号
        s, d, _, _ = self.raw('PUT', f'/api/docs/{did}',
                              {'partner_id': self.pid, 'doc_date': '2026-11-03',
                               'currency_code': 'CNY', 'amount_orig': '120',
                               'settlement_no': 'JS-2026-0002'}, self.cookie)
        self.assertEqual(s, 200, d)
        s, d, _, _ = self.raw('GET', f'/api/docs/{did}', None, self.cookie)
        self.assertEqual(json.loads(d)['settlement_no'], 'JS-2026-0002')

        s, d, _, _ = self.raw('POST', '/api/invoices',
                              {'invoice_type': 'OUTPUT', 'partner_id': self.pid,
                               'invoice_date': '2026-11-03', 'currency_code': 'CNY',
                               'amount_orig': '120', 'invoice_no': 'JSINV20260001',
                               'settlement_no': 'JS-2026-0002'}, self.cookie)
        self.assertEqual(s, 200, d)
        iid = json.loads(d)['id']
        s, d, _, _ = self.raw('GET', '/api/invoices?q=JS-2026-0002', None, self.cookie)
        self.assertIn(iid, [x['id'] for x in json.loads(d)])
        # 按发票号也能搜到
        s, d, _, _ = self.raw('GET', '/api/invoices?q=JSINV2026', None, self.cookie)
        self.assertIn(iid, [x['id'] for x in json.loads(d)])
        # 历史数据（无结算单号）不影响列表
        s, d, _, _ = self.raw('GET', '/api/invoices', None, self.cookie)
        self.assertIsInstance(json.loads(d), list)

    # --- v3.5.9：P0 可用性修复（日期区间 / 筛选下推 / 类别维护）
    def test_docs_date_range_filter(self):
        for dt, amt in (('2026-03-05', '11'), ('2026-04-05', '22'), ('2026-05-05', '33')):
            s, d, _, _ = self.raw('POST', '/api/docs',
                                  {'direction': 'AR', 'partner_id': self.pid, 'doc_date': dt,
                                   'currency_code': 'CNY', 'amount_orig': amt}, self.cookie)
            self.assertEqual(s, 200, d)
        s, d, _, _ = self.raw(
            'GET', '/api/docs?direction=AR&from=2026-04-01&to=2026-04-30&limit=500', None, self.cookie)
        self.assertEqual(s, 200, d)
        dates = [x['doc_date'] for x in json.loads(d)]
        self.assertTrue(dates and all(x.startswith('2026-04') for x in dates), dates)
        # 只有 from / 只有 to
        s, d, _, _ = self.raw('GET', '/api/docs?direction=AR&from=2026-05-01&limit=500', None, self.cookie)
        self.assertTrue(all(x['doc_date'] >= '2026-05-01' for x in json.loads(d)))
        s, d, _, _ = self.raw('GET', '/api/docs?direction=AR&to=2026-03-31&limit=500', None, self.cookie)
        self.assertTrue(all(x['doc_date'] <= '2026-03-31' for x in json.loads(d)))
        # 非法区间/非法日期必须报错，不能静默返回全量
        s, d, _, _ = self.raw(
            'GET', '/api/docs?direction=AR&from=2026-05-01&to=2026-04-01', None, self.cookie)
        self.assertEqual(s, 400, d)
        s, d, _, _ = self.raw('GET', '/api/docs?direction=AR&from=2026-13-01', None, self.cookie)
        self.assertEqual(s, 400, d)

    def test_txns_and_invoices_filter_pushdown(self):
        s, d, _, _ = self.raw('GET', '/api/txns?type=RECEIPT&limit=500', None, self.cookie)
        self.assertEqual(s, 200, d)
        self.assertTrue(all(x['txn_type'] == 'RECEIPT' for x in json.loads(d)))
        s, d, _, _ = self.raw('GET', '/api/txns?unalloc=1&limit=500', None, self.cookie)
        self.assertEqual(s, 200, d)
        self.assertTrue(all(x['txn_type'] in ('RECEIPT', 'PAYMENT') for x in json.loads(d)))

        for itype, no, amt in (('OUTPUT', 'P0-OUT-1', '100'), ('INPUT', 'P0-IN-1', '60')):
            s, d, _, _ = self.raw('POST', '/api/invoices',
                                  {'invoice_type': itype, 'partner_id': self.pid,
                                   'invoice_date': '2026-04-10', 'currency_code': 'CNY',
                                   'amount_orig': amt, 'invoice_no': no}, self.cookie)
            self.assertEqual(s, 200, d)
        s, d, _, _ = self.raw('GET', '/api/invoices?type=INPUT&limit=500', None, self.cookie)
        self.assertTrue(all(x['invoice_type'] == 'INPUT' for x in json.loads(d)))
        s, d, _, _ = self.raw(
            'GET', '/api/invoices?stats=1&from=2026-04-01&to=2026-04-30', None, self.cookie)
        self.assertEqual(s, 200, d)
        st = json.loads(d)
        self.assertEqual(st['OUTPUT']['count'], 1)
        self.assertEqual(st['INPUT']['count'], 1)
        self.assertEqual(float(st['OUTPUT']['amount_base']), 100.0)
        self.assertEqual(float(st['INPUT']['amount_base']), 60.0)

    def test_category_maintenance(self):
        # 重名拒绝
        s, d, _, _ = self.raw('POST', '/api/categories',
                              {'name': 'P0类别', 'direction': 'IN'}, self.cookie)
        self.assertEqual(s, 200, d)
        s, d, _, _ = self.raw('POST', '/api/categories',
                              {'name': 'P0类别', 'direction': 'IN'}, self.cookie)
        self.assertEqual(s, 400, d)
        self.assertIn('同名', json.loads(d)['error'])
        s, d, _, _ = self.raw('GET', '/api/categories', None, self.cookie)
        cid = next(x['id'] for x in json.loads(d) if x['name'] == 'P0类别')

        # 改名 + 停用
        s, d, _, _ = self.raw('PUT', f'/api/categories/{cid}',
                              {'name': 'P0类别改', 'direction': 'IN', 'is_active': 0}, self.cookie)
        self.assertEqual(s, 200, d)
        s, d, _, _ = self.raw('GET', '/api/bootstrap', None, self.cookie)
        self.assertNotIn(cid, [x['id'] for x in json.loads(d)['categories']])
        s, d, _, _ = self.raw('PUT', f'/api/categories/{cid}',
                              {'name': 'P0类别改', 'direction': 'IN', 'is_active': 1}, self.cookie)
        self.assertEqual(s, 200, d)

        # 无引用可删；录入员不可删
        ck = self._clerk('cat')
        s, d, _, _ = self.raw('DELETE', f'/api/categories/{cid}', None, ck)
        self.assertEqual(s, 403, d)
        s, d, _, _ = self.raw('DELETE', f'/api/categories/{cid}', None, self.cookie)
        self.assertEqual(s, 200, d)

        # 有引用不可删
        s, d, _, _ = self.raw('POST', '/api/categories',
                              {'name': 'P0在用类别', 'direction': 'IN'}, self.cookie)
        s, d, _, _ = self.raw('GET', '/api/categories', None, self.cookie)
        cid2 = next(x['id'] for x in json.loads(d) if x['name'] == 'P0在用类别')
        s, d, _, _ = self.raw('POST', '/api/docs',
                              {'direction': 'AR', 'partner_id': self.pid,
                               'doc_date': '2026-06-01', 'currency_code': 'CNY',
                               'amount_orig': '9', 'category_id': cid2}, self.cookie)
        self.assertEqual(s, 200, d)
        s, d, _, _ = self.raw('DELETE', f'/api/categories/{cid2}', None, self.cookie)
        self.assertEqual(s, 400, d)
        self.assertIn('停用', json.loads(d)['error'])

    def test_payer_bank_account_on_txn(self):
        # 付款的往来单位应为供应商（v3.5.10 起类型不符需 allow_cross_type）
        s, d, _, _ = self.raw('POST', '/api/partners',
                              {'name': '付款测试供应商', 'partner_type': 'SUPPLIER'}, self.cookie)
        self.assertEqual(s, 200, d)
        s, d, _, _ = self.raw('GET', '/api/partners', None, self.cookie)
        sup = next(x['id'] for x in json.loads(d) if x['name'] == '付款测试供应商')
        s, d, _, _ = self.raw('POST', '/api/txns',
                              {'txn_type': 'PAYMENT', 'partner_id': sup,
                               'account_id': self.acc, 'txn_date': '2026-11-04',
                               'currency_code': 'CNY', 'amount_orig': '30',
                               'payer_bank_account': '招商银行 6225888800001111'}, self.cookie)
        self.assertEqual(s, 200, d)
        tid = json.loads(d)['id']
        s, d, _, _ = self.raw('GET', f'/api/txns/{tid}', None, self.cookie)
        self.assertEqual(json.loads(d)['payer_bank_account'], '招商银行 6225888800001111')

    # --- v3.5.10：收付款类型/字段一致性 + 编辑/作废
    def test_txn_type_and_field_consistency(self):
        s, d, _, _ = self.raw('POST', '/api/partners',
                              {'name': '一致性供应商', 'partner_type': 'SUPPLIER'}, self.cookie)
        s, d, _, _ = self.raw('GET', '/api/partners', None, self.cookie)
        sup = next(x['id'] for x in json.loads(d) if x['name'] == '一致性供应商')
        s, d, _, _ = self.raw('GET', '/api/bootstrap', None, self.cookie)
        boot = json.loads(d)
        inc = next(c['id'] for c in boot['categories'] if c['direction'] == 'IN')
        acc2 = next(a['id'] for a in boot['accounts'] if a['id'] != self.acc)

        base = {'txn_type': 'RECEIPT', 'partner_id': sup, 'account_id': self.acc,
                'txn_date': '2026-11-05', 'currency_code': 'CNY', 'amount_orig': '10'}
        # 收款挂供应商：默认拒绝，显式跨类型才允许
        s, d, _, _ = self.raw('POST', '/api/txns', base, self.cookie)
        self.assertEqual(s, 400, d)
        self.assertIn('跨类型', json.loads(d)['error'])
        s, d, _, _ = self.raw('POST', '/api/txns', {**base, 'allow_cross_type': 1}, self.cookie)
        self.assertEqual(s, 200, d)

        # 收付款不接受类别 / 转入账户 / 付款方账户（付款方账户仅付款）
        for extra in ({'category_id': inc}, {'to_account_id': acc2},
                      {'payer_bank_account': 'X 银行 1234'}):
            s, d, _, _ = self.raw('POST', '/api/txns', {**base, **extra}, self.cookie)
            self.assertEqual(s, 400, d)

        # 其他收支：类别方向必须与金额符号一致
        neg = {'txn_type': 'OTHER', 'account_id': self.acc, 'txn_date': '2026-11-05',
               'currency_code': 'CNY', 'amount_orig': '-10', 'category_id': inc}
        s, d, _, _ = self.raw('POST', '/api/txns', neg, self.cookie)
        self.assertEqual(s, 400, d)
        s, d, _, _ = self.raw('POST', '/api/txns',
                              {**neg, 'amount_orig': '10'}, self.cookie)
        self.assertEqual(s, 200, d)
        s, d, _, _ = self.raw('POST', '/api/txns',
                              {**neg, 'amount_orig': '-10', 'category_id': None}, self.cookie)
        self.assertEqual(s, 200, d)

    def test_txn_update_and_void_lock(self):
        s, d, _, _ = self.raw('POST', '/api/txns',
                              {'txn_type': 'RECEIPT', 'partner_id': self.pid,
                               'account_id': self.acc, 'txn_date': '2026-11-05',
                               'currency_code': 'CNY', 'amount_orig': '50'}, self.cookie)
        self.assertEqual(s, 200, d)
        tid = json.loads(d)['id']
        # 未核销可改金额/日期
        s, d, _, _ = self.raw('PUT', f'/api/txns/{tid}',
                              {'amount_orig': '60', 'txn_date': '2026-11-06',
                               'remark': '改过'}, self.cookie)
        self.assertEqual(s, 200, d)
        s, d, _, _ = self.raw('GET', f'/api/txns/{tid}', None, self.cookie)
        row = json.loads(d)
        self.assertEqual(row['amount_orig'], '60.00')
        self.assertEqual(row['txn_date'], '2026-11-06')

        # 已核销不能改、不能作废
        s, d, _, _ = self.raw('POST', '/api/docs',
                              {'direction': 'AR', 'partner_id': self.pid,
                               'doc_date': '2026-11-05', 'currency_code': 'CNY',
                               'amount_orig': '100', 'confirm': True}, self.cookie)
        did = json.loads(d)['id']
        s, d, _, _ = self.raw('POST', f'/api/txns/{tid}/allocate',
                              {'doc_id': did, 'amount': '60'}, self.cookie)
        self.assertEqual(s, 200, d)
        s, d, _, _ = self.raw('PUT', f'/api/txns/{tid}', {'amount_orig': '70'}, self.cookie)
        self.assertEqual(s, 400, d)
        s, d, _, _ = self.raw('POST', f'/api/txns/{tid}/void', {}, self.cookie)
        self.assertEqual(s, 400, d)

        # 锁月作废：应被期间锁定拦住
        s, d, _, _ = self.raw('POST', '/api/txns',
                              {'txn_type': 'RECEIPT', 'partner_id': self.pid,
                               'account_id': self.acc, 'txn_date': '2026-11-07',
                               'currency_code': 'CNY', 'amount_orig': '20'}, self.cookie)
        tid2 = json.loads(d)['id']
        s, d, _, _ = self.raw('POST', '/api/admin/periods', {'period': '2026-11'}, self.cookie)
        self.assertEqual(s, 200, d)
        s, d, _, _ = self.raw('POST', f'/api/txns/{tid2}/void',
                              {'reason': '锁月测试'}, self.cookie)
        self.assertEqual(s, 400, d)
        self.assertIn('锁定', json.loads(d)['error'])
        self.raw('DELETE', '/api/admin/periods/2026-11', None, self.cookie)
        s, d, _, _ = self.raw('POST', f'/api/txns/{tid2}/void',
                              {'reason': '解锁后作废'}, self.cookie)
        self.assertEqual(s, 200, d)

    def test_tax_gt_amount_rejected(self):
        s, d, _, _ = self.raw('POST', '/api/invoices',
                              {'invoice_type': 'OUTPUT', 'partner_id': self.pid,
                               'invoice_date': '2026-11-01', 'currency_code': 'CNY',
                               'amount_orig': '100', 'tax_amount_orig': '200',
                               'invoice_no': 'HARD-TAX-001'}, self.cookie)
        self.assertEqual(s, 400, d)

    def test_double_void_txn_rejected(self):
        s, d, _, _ = self.raw('POST', '/api/txns',
                              {'txn_type': 'RECEIPT', 'partner_id': self.pid,
                               'account_id': self.acc, 'txn_date': '2026-11-01',
                               'currency_code': 'CNY', 'amount_orig': '10'},
                              self.cookie)
        tid = json.loads(d)['id']
        self.raw('POST', f'/api/txns/{tid}/void', None, self.cookie)
        s, d, _, _ = self.raw('POST', f'/api/txns/{tid}/void', None, self.cookie)
        self.assertEqual(s, 400, d)

    def test_reset_clears_attachments(self):
        did = self._new_doc('50')
        s, d, _, _ = self.raw('POST', '/api/attachments',
                              {'biz_type': 'DOC', 'biz_id': did, 'filename': 'x.png',
                               'data': base64.b64encode(PNG).decode()}, self.cookie)
        self.assertEqual(s, 200, d)
        con = db.connect()
        row = con.execute("SELECT stored_name FROM attachment "
                          "ORDER BY id DESC LIMIT 1").fetchone()
        con.close()
        path = os.path.join(db.DB_DIR, 'attachments', row['stored_name'])
        self.assertTrue(os.path.exists(path))
        s, d, _, _ = self.raw('POST', '/api/admin/reset', {}, self.cookie)
        self.assertEqual(s, 200, d)
        con = db.connect()
        n = con.execute("SELECT COUNT(*) FROM attachment").fetchone()[0]
        con.close()
        self.assertEqual(n, 0)
        self.assertFalse(os.path.exists(path), '附件文件应同步删除')
        # 清空后财务分析不应 500（空数据 SUM 为 NULL 的兜底）
        s, d, _, _ = self.raw('GET', '/api/reports/analysis?from=2026-01-01&to=2026-12-31',
                              None, self.cookie)
        self.assertEqual(s, 200, d)

    def test_tax_undo_cleans_partner(self):
        tax = ('发票号码,开票日期,销方名称,购买方名称,价税合计,税额,发票票种,发票状态,是否正数发票\n'
               'HARD-UNDO-001,2026-11-01,示例科技有限公司,加固残留客户,10,1,'
               '电子普通发票,正常,是\n')
        b64 = base64.b64encode(tax.encode('gbk')).decode()
        s, d, _, _ = self.raw('POST', '/api/tax-import',
                              {'filename': 'u.csv', 'data': b64, 'dry_run': '0'},
                              self.cookie)
        self.assertEqual(s, 200, d)
        batch = json.loads(d)['batch']
        s, d, _, _ = self.raw('POST', f'/api/import-batches/{batch}/undo',
                              {}, self.cookie)
        self.assertEqual(s, 200, d)
        self.assertGreaterEqual(json.loads(d).get('deleted_partner', 0), 1, d)
        s, d, _, _ = self.raw('GET', '/api/partners', None, self.cookie)
        self.assertFalse(any(p['name'] == '加固残留客户' for p in json.loads(d)))


class TestAuthSecurity(unittest.TestCase):
    """密码找回 + TOTP 双因素 + 强制策略。"""

    @classmethod
    def setUpClass(cls):
        db.init_db()
        cls.httpd = ThreadingHTTPServer(('127.0.0.1', 0), web.Handler)
        cls.port = cls.httpd.server_address[1]
        threading.Thread(target=cls.httpd.serve_forever, daemon=True).start()
        s, data, ck, _ = cls.raw('POST', '/api/auth/login',
                                 {'login': 'admin', 'password': 'admin123'})
        if s != 200:
            s, data, ck, _ = cls.raw('POST', '/api/auth/login',
                                     {'login': 'admin', 'password': 'admin2026x'})
        else:
            # 改密轮换当前 token：必须换成响应里新下发的 cookie
            _s, _d, ck, _ = cls.raw('POST', '/api/auth/password',
                                    {'old_password': 'admin123',
                                     'new_password': 'admin2026x'}, ck)
        cls.cookie = ck

    @classmethod
    def tearDownClass(cls):
        cls.httpd.shutdown()
        cls.httpd.server_close()

    @classmethod
    def raw(cls, method, path, body=None, cookie=None):
        c = http.client.HTTPConnection('127.0.0.1', cls.port, timeout=15)
        h = {'Content-Type': 'application/json'}
        if cookie:
            h['Cookie'] = cookie
        payload = json.dumps(body, ensure_ascii=False).encode() if body is not None else None
        c.request(method, path, body=payload, headers=h)
        r = c.getresponse(); data = r.read()
        sc = r.getheader('Set-Cookie') or ''
        c.close()
        return r.status, data, (sc.split(';')[0] if sc else cookie), r.getheader('Content-Type') or ''

    def _create(self, login, email=None, role='CLERK', pwd='Sec@2026x'):
        s, d, _, _ = self.raw('POST', '/api/users',
                              {'login': login, 'name': login, 'password': pwd,
                               'role': role, 'email': email}, self.cookie)
        self.assertEqual(s, 200, d)

    def _activate(self, login, pwd='Sec@2026x', newpwd='Sec@2026y'):
        s, d, ck, _ = self.raw('POST', '/api/auth/login',
                               {'login': login, 'password': pwd})
        self.assertEqual(s, 200, d)
        # 改密轮换 token：用响应里的新 cookie，否则后续请求 401
        s, d, ck, _ = self.raw('POST', '/api/auth/password',
                               {'old_password': pwd, 'new_password': newpwd}, ck)
        self.assertEqual(s, 200, d)
        return ck

    def test_totp_rfc_vector(self):
        secret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ'
        self.assertEqual(auth.totp_at(secret, 59, digits=8), '94287082')
        self.assertEqual(auth.totp_at(secret, 59, digits=6), '287082')
        self.assertTrue(auth.verify_totp(secret, '287082', timestamp=59))
        self.assertFalse(auth.verify_totp(secret, '000000', timestamp=59))

    def test_email_validation(self):
        s, d, _, _ = self.raw('POST', '/api/users',
                              {'login': 'bademail', 'name': 'bademail',
                               'password': 'Sec@2026x', 'role': 'CLERK',
                               'email': 'not-an-email'}, self.cookie)
        self.assertEqual(s, 400, d)

    def test_password_reset_flow(self):
        login = 'resetflow'
        self._create(login, email='reset@example.com')
        ck = self._activate(login)
        s, d, _, _ = self.raw('GET', '/api/auth/me', None, ck)
        self.assertEqual(s, 200, d)

        con = db.connect()
        for k, v in (('smtp_host', 'smtp.example.com'), ('smtp_user', 'u'),
                     ('smtp_pass', 'p'), ('mail_from', 'u@example.com')):
            con.execute("INSERT OR REPLACE INTO sys_config(key,value) VALUES(?,?)", (k, v))
        con.close()

        sent = {}
        orig = web.reminders.send_mail_to

        def fake(conn, to, subject, text):
            sent['to'] = to
            sent['text'] = text
            return True, 'ok'

        web.reminders.send_mail_to = fake
        try:
            s, d, _, _ = self.raw('POST', '/api/auth/forgot', {'login': login})
            self.assertEqual(s, 200, d)
            for _ in range(60):
                if sent.get('text'):
                    break
                time.sleep(0.05)
        finally:
            web.reminders.send_mail_to = orig

        self.assertEqual(sent.get('to'), 'reset@example.com')
        m = re.search(r'token=([A-Za-z0-9_-]+)', sent.get('text', ''))
        self.assertTrue(m, sent)
        token = m.group(1)

        s, d, _, _ = self.raw('POST', '/api/auth/reset',
                              {'token': token, 'new_password': 'New@2026z'})
        self.assertEqual(s, 200, d)

        # 旧会话被吊销
        s, d, _, _ = self.raw('GET', '/api/auth/me', None, ck)
        self.assertEqual(s, 401)
        # 旧密码失效，新密码可登录
        s, d, _, _ = self.raw('POST', '/api/auth/login',
                              {'login': login, 'password': 'Sec@2026y'})
        self.assertEqual(s, 401)
        s, d, _, _ = self.raw('POST', '/api/auth/login',
                              {'login': login, 'password': 'New@2026z'})
        self.assertEqual(s, 200, d)
        # 令牌一次性
        s, d, _, _ = self.raw('POST', '/api/auth/reset',
                              {'token': token, 'new_password': 'New@2026w'})
        self.assertEqual(s, 400)

    def test_forgot_no_enumeration(self):
        called = []
        orig = web.reminders.send_mail_to
        web.reminders.send_mail_to = lambda *a, **k: (called.append(a) or (True, 'ok'))
        try:
            s, d, _, _ = self.raw('POST', '/api/auth/forgot',
                                  {'login': 'ghost_no_such_user'})
            self.assertEqual(s, 200)
            self.assertEqual(called, [])
        finally:
            web.reminders.send_mail_to = orig

    def test_totp_login_and_recovery(self):
        login = 'totpuser'
        self._create(login, email='totp@example.com')
        ck = self._activate(login)
        s, d, _, _ = self.raw('POST', '/api/auth/totp/setup', {}, ck)
        self.assertEqual(s, 200, d)
        secret = json.loads(d)['secret']
        code = auth.totp_at(secret)
        s, d, _, _ = self.raw('POST', '/api/auth/totp/enable', {'code': code}, ck)
        self.assertEqual(s, 200, d)
        codes = json.loads(d)['recovery_codes']
        self.assertEqual(len(codes), 10)
        self.raw('POST', '/api/auth/logout', None, ck)

        s, d, _, _ = self.raw('POST', '/api/auth/login',
                              {'login': login, 'password': 'Sec@2026y'})
        body = json.loads(d)
        self.assertTrue(body.get('totp_required'), body)
        challenge = body['challenge']

        bad = '000000' if auth.totp_at(secret) != '000000' else '111111'
        s, d, _, _ = self.raw('POST', '/api/auth/login/totp',
                              {'challenge': challenge, 'code': bad})
        self.assertEqual(s, 401)
        s, d, ck2, _ = self.raw('POST', '/api/auth/login/totp',
                                {'challenge': challenge, 'code': auth.totp_at(secret)})
        self.assertEqual(s, 200, d)

        # 恢复码登录 + 一次性
        self.raw('POST', '/api/auth/logout', None, ck2)
        s, d, _, _ = self.raw('POST', '/api/auth/login',
                              {'login': login, 'password': 'Sec@2026y'})
        ch2 = json.loads(d)['challenge']
        s, d, ck3, _ = self.raw('POST', '/api/auth/login/totp',
                                {'challenge': ch2, 'code': codes[0]})
        self.assertEqual(s, 200, d)
        self.raw('POST', '/api/auth/logout', None, ck3)
        s, d, _, _ = self.raw('POST', '/api/auth/login',
                              {'login': login, 'password': 'Sec@2026y'})
        ch3 = json.loads(d)['challenge']
        s, d, _, _ = self.raw('POST', '/api/auth/login/totp',
                              {'challenge': ch3, 'code': codes[0]})
        self.assertEqual(s, 401)

    def test_totp_enforcement(self):
        login = 'enforceclerk'
        self._create(login)
        ck = self._activate(login)
        con = db.connect()
        con.execute("INSERT OR REPLACE INTO sys_config(key,value) "
                    "VALUES('require_2fa_roles','CLERK')")
        con.close()
        try:
            s, d, _, _ = self.raw('GET', '/api/auth/me', None, ck)
            self.assertEqual(s, 200)
            self.assertTrue(json.loads(d)['must_setup_totp'])
            s, d, _, _ = self.raw('GET', '/api/docs', None, ck)
            self.assertEqual(s, 428, d)
            self.assertEqual(json.loads(d).get('code'), 'TOTP_REQUIRED')
            s, d, _, _ = self.raw('GET', '/api/bootstrap', None, ck)
            self.assertEqual(s, 200, d)
            boot = json.loads(d)
            self.assertEqual(boot.get('partners'), [], '2FA 未完成时不应返回往来单位')
            self.assertEqual(boot.get('accounts'), [], '2FA 未完成时不应返回账户')
            s, d, _, _ = self.raw('POST', '/api/auth/totp/setup', {}, ck)
            secret = json.loads(d)['secret']
            s, d, _, _ = self.raw('POST', '/api/auth/totp/enable',
                                  {'code': auth.totp_at(secret)}, ck)
            self.assertEqual(s, 200, d)
            s, d, _, _ = self.raw('GET', '/api/docs', None, ck)
            self.assertEqual(s, 200, d)
        finally:
            con = db.connect()
            con.execute("INSERT OR REPLACE INTO sys_config(key,value) "
                        "VALUES('require_2fa_roles','')")
            con.close()

    def test_security_settings(self):
        s, d, _, _ = self.raw('GET', '/api/settings/security', None, self.cookie)
        self.assertEqual(s, 200, d)
        old = json.loads(d)
        s, d, _, _ = self.raw('PUT', '/api/settings/security',
                              {'require_2fa_roles': 'APPROVER',
                               'public_base_url': 'https://books.example.com'},
                              self.cookie)
        self.assertEqual(s, 200, d)
        s, d, _, _ = self.raw('GET', '/api/settings/security', None, self.cookie)
        cur = json.loads(d)
        self.assertEqual(cur['require_2fa_roles'], 'APPROVER')
        self.assertEqual(cur['public_base_url'], 'https://books.example.com')
        self.raw('PUT', '/api/settings/security', old, self.cookie)

    def test_export_audit(self):
        s, d, _, _ = self.raw('GET', '/api/export/ledger?kind=AR&format=csv',
                              None, self.cookie)
        self.assertEqual(s, 200, d)
        s, d, _, _ = self.raw('GET', '/api/oplog?action=EXPORT', None, self.cookie)
        self.assertEqual(s, 200)
        self.assertTrue(any(x['action'] == 'EXPORT' for x in json.loads(d)), d)

    def test_admin_reset_totp(self):
        login = 'reset2fa'
        self._create(login)
        ck = self._activate(login)
        s, d, _, _ = self.raw('POST', '/api/auth/totp/setup', {}, ck)
        secret = json.loads(d)['secret']
        self.raw('POST', '/api/auth/totp/enable',
                 {'code': auth.totp_at(secret)}, ck)
        s, d, _, _ = self.raw('GET', '/api/users', None, self.cookie)
        uid = next(u['id'] for u in json.loads(d) if u['login'] == login)
        s, d, _, _ = self.raw('POST', f'/api/users/{uid}/totp-reset',
                              {}, self.cookie)
        self.assertEqual(s, 200, d)
        s, d, _, _ = self.raw('POST', '/api/auth/login',
                              {'login': login, 'password': 'Sec@2026y'})
        self.assertEqual(s, 200)
        self.assertFalse(json.loads(d).get('totp_required'))

    def _uid(self, login):
        s, d, _, _ = self.raw('GET', '/api/users', None, self.cookie)
        return next(u['id'] for u in json.loads(d) if u['login'] == login)

    def test_reset_password_revokes_sessions(self):
        """重置密码必须踢掉旧会话，否则"发现盗号→重置"根本赶不走人。"""
        login = 'revoke1'
        self._create(login)
        ck = self._activate(login)
        s, d, _, _ = self.raw('GET', '/api/auth/me', None, ck)
        self.assertEqual(s, 200, d)
        s, d, _, _ = self.raw('POST', f'/api/users/{self._uid(login)}/reset',
                              {'password': 'Sec@2026z'}, self.cookie)
        self.assertEqual(s, 200, d)
        self.assertGreaterEqual(json.loads(d).get('sessions_revoked', 0), 1)
        s, d, _, _ = self.raw('GET', '/api/auth/me', None, ck)
        self.assertEqual(s, 401, d)
        # 旧会话不能借"强制改密"通道去绑新的 TOTP
        s, d, _, _ = self.raw('POST', '/api/auth/totp/setup', {}, ck)
        self.assertEqual(s, 401, d)

    def test_totp_reset_revokes_sessions(self):
        login = 'revoke2'
        self._create(login)
        ck = self._activate(login)
        s, d, _, _ = self.raw('POST', '/api/auth/totp/setup', {}, ck)
        secret = json.loads(d)['secret']
        self.raw('POST', '/api/auth/totp/enable', {'code': auth.totp_at(secret)}, ck)
        s, d, _, _ = self.raw('POST', f'/api/users/{self._uid(login)}/totp-reset',
                              {}, self.cookie)
        self.assertEqual(s, 200, d)
        self.assertGreaterEqual(json.loads(d).get('sessions_revoked', 0), 1)
        s, d, _, _ = self.raw('GET', '/api/auth/me', None, ck)
        self.assertEqual(s, 401, d)

    def test_force_logout(self):
        login = 'revoke3'
        self._create(login)
        ck = self._activate(login)
        s, d, _, _ = self.raw('POST', f'/api/users/{self._uid(login)}/force-logout',
                              {}, self.cookie)
        self.assertEqual(s, 200, d)
        self.assertGreaterEqual(json.loads(d).get('sessions_revoked', 0), 1)
        s, d, _, _ = self.raw('GET', '/api/auth/me', None, ck)
        self.assertEqual(s, 401, d)

    def test_must_change_blocks_totp_setup(self):
        """强制改密阶段不能碰任何能改变账号安全状态的接口。"""
        login = 'mustchg'
        self._create(login)
        s, d, ck, _ = self.raw('POST', '/api/auth/login',
                               {'login': login, 'password': 'Sec@2026x'})
        self.assertEqual(s, 200, d)
        self.assertEqual(json.loads(d)['must_change_pwd'], 1)
        s, d, _, _ = self.raw('POST', '/api/auth/totp/setup', {}, ck)
        self.assertEqual(s, 428, d)
        self.assertEqual(json.loads(d)['code'], 'PASSWORD_CHANGE_REQUIRED')

    def test_login_name_limits(self):
        for bad in ('x' * 100, 'ab', '带空格 的名字', 'UPPER!bad'):
            s, d, _, _ = self.raw('POST', '/api/users',
                                  {'login': bad, 'name': 'x', 'password': 'Sec@2026x',
                                   'role': 'CLERK'}, self.cookie)
            self.assertEqual(s, 400, f'{bad!r} 应被拒绝：{d}')


class TestSettingsAndCompany(unittest.TestCase):
    """系统设置：字段校验、变更留痕、公司信息、账套接口权限。"""

    @classmethod
    def setUpClass(cls):
        db.init_db()
        cls.httpd = ThreadingHTTPServer(('127.0.0.1', 0), web.Handler)
        cls.port = cls.httpd.server_address[1]
        threading.Thread(target=cls.httpd.serve_forever, daemon=True).start()
        s, data, ck, _ = cls.raw('POST', '/api/auth/login',
                                 {'login': 'admin', 'password': 'admin123'})
        if s != 200:
            s, data, ck, _ = cls.raw('POST', '/api/auth/login',
                                     {'login': 'admin', 'password': 'admin2026x'})
        else:
            cls.raw('POST', '/api/auth/password',
                    {'old_password': 'admin123', 'new_password': 'admin2026x'}, ck)
        cls.cookie = ck

    @classmethod
    def tearDownClass(cls):
        cls.httpd.shutdown()
        cls.httpd.server_close()

    @classmethod
    def raw(cls, method, path, body=None, cookie=None):
        c = http.client.HTTPConnection('127.0.0.1', cls.port, timeout=15)
        h = {'Content-Type': 'application/json'}
        if cookie:
            h['Cookie'] = cookie
        payload = json.dumps(body, ensure_ascii=False).encode() if body is not None else None
        c.request(method, path, body=payload, headers=h)
        r = c.getresponse(); data = r.read()
        sc = r.getheader('Set-Cookie') or ''
        c.close()
        return r.status, data, (sc.split(';')[0] if sc else cookie), r.getheader('Content-Type') or ''

    def test_push_settings_validation(self):
        bad = [({'remind_hour': 'abc'}, '小时'),
               ({'remind_hour': '24'}, '小时'),
               ({'smtp_port': '0'}, '端口'),
               ({'smtp_port': '70000'}, '端口'),
               ({'remind_email': 'yes'}, '0 或 1'),
               ({'wecom_webhook': 'http://evil/x'}, 'https'),
               ({'mail_to': 'a@b.com, bad'}, '格式')]
        for body, hint in bad:
            s, d, _, _ = self.raw('PUT', '/api/settings', body, self.cookie)
            self.assertEqual(s, 400, f'{body} 应被拒绝：{d}')
            self.assertIn(hint, json.loads(d)['error'])
        s, d, _, _ = self.raw('PUT', '/api/settings',
                              {'remind_hour': '9', 'smtp_port': '465'}, self.cookie)
        self.assertEqual(s, 200, d)

    def test_settings_change_is_audited(self):
        self.raw('PUT', '/api/settings',
                 {'smtp_host': 'smtp.example.com'}, self.cookie)
        s, d, _, _ = self.raw('GET', '/api/oplog?limit=30', None, self.cookie)
        acts = [r['action'] for r in json.loads(d)]
        self.assertIn('SETTINGS_UPDATE', acts)

    def test_smtp_password_masked_and_clearable(self):
        self.raw('PUT', '/api/settings', {'smtp_pass': 'secret-pass'}, self.cookie)
        s, d, _, _ = self.raw('GET', '/api/settings', None, self.cookie)
        data = json.loads(d)
        self.assertNotIn('smtp_pass', data)
        self.assertTrue(data['smtp_pass_set'])
        self.raw('PUT', '/api/settings', {'smtp_pass_clear': '1'}, self.cookie)
        s, d, _, _ = self.raw('GET', '/api/settings', None, self.cookie)
        self.assertFalse(json.loads(d)['smtp_pass_set'])

    def test_webhook_not_returned_in_clear(self):
        hook = 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=abcd1234'
        self.raw('PUT', '/api/settings', {'wecom_webhook': hook}, self.cookie)
        s, d, _, _ = self.raw('GET', '/api/settings', None, self.cookie)
        self.assertNotIn('key=abcd1234', d.decode('utf-8'))
        self.assertTrue(json.loads(d)['wecom_webhook_set'])

    def test_company_info_roundtrip(self):
        s, d, _, _ = self.raw('PUT', '/api/settings/company', {
            'company_name': '测试科技有限公司', 'company_short': '测试',
            'company_tax_no': '91440300MA5TEST01K', 'company_phone': '0755-1',
            'company_email': 'a@b.com', 'company_note': '请按时付款'}, self.cookie)
        self.assertEqual(s, 200, d)
        s, d, _, _ = self.raw('GET', '/api/settings/company', None, self.cookie)
        c = json.loads(d)
        self.assertEqual(c['company_name'], '测试科技有限公司')
        self.assertEqual(c['company_tax_no'], '91440300MA5TEST01K')
        s, d, _, _ = self.raw('PUT', '/api/settings/company',
                              {'company_email': 'bad'}, self.cookie)
        self.assertEqual(s, 400, d)
        s, d, _, _ = self.raw('PUT', '/api/settings/company',
                              {'company_name': '   '}, self.cookie)
        self.assertEqual(s, 400, d)

    def test_security_base_url_requires_host(self):
        s, d, _, _ = self.raw('PUT', '/api/settings/security',
                              {'public_base_url': 'https://'}, self.cookie)
        self.assertEqual(s, 400, d)
        s, d, _, _ = self.raw('PUT', '/api/settings/security',
                              {'public_base_url': 'https://books.example.com'}, self.cookie)
        self.assertEqual(s, 200, d)
        s, d, _, _ = self.raw('PUT', '/api/settings/security',
                              {'public_base_url': ''}, self.cookie)
        self.assertEqual(s, 200, d)
        # 非法角色值被拒；注意不要真的设成 ADMIN——那会立刻把当前管理员
        # 锁进"必须先绑 2FA"的状态，后续用例全部 428。
        s, d, _, _ = self.raw('PUT', '/api/settings/security',
                              {'require_2fa_roles': 'SUPERUSER'}, self.cookie)
        self.assertEqual(s, 400, d)

    def test_ledger_list_public_but_create_admin_only(self):
        s, d, _, _ = self.raw('GET', '/api/ledgers')
        self.assertEqual(s, 200, d)
        self.assertTrue(json.loads(d)['single'])
        s, d, _, _ = self.raw('POST', '/api/ledgers',
                              {'code': 'x2026', 'name': 'x'}, self.cookie)
        self.assertEqual(s, 400, d)      # 单账套模式拒绝建账套


class TestZDataReset(unittest.TestCase):
    """清空数据必须先备份（放在最后执行，避免影响其他用例）。"""

    @classmethod
    def setUpClass(cls):
        db.init_db()
        cls.httpd = ThreadingHTTPServer(('127.0.0.1', 0), web.Handler)
        cls.port = cls.httpd.server_address[1]
        threading.Thread(target=cls.httpd.serve_forever, daemon=True).start()
        s, data, ck, _ = cls.raw('POST', '/api/auth/login',
                                 {'login': 'admin', 'password': 'admin123'})
        if s != 200:
            s, data, ck, _ = cls.raw('POST', '/api/auth/login',
                                     {'login': 'admin', 'password': 'admin2026x'})
        cls.cookie = ck

    @classmethod
    def tearDownClass(cls):
        cls.httpd.shutdown()
        cls.httpd.server_close()

    @classmethod
    def raw(cls, method, path, body=None, cookie=None):
        c = http.client.HTTPConnection('127.0.0.1', cls.port, timeout=30)
        h = {'Content-Type': 'application/json'}
        if cookie:
            h['Cookie'] = cookie
        payload = json.dumps(body, ensure_ascii=False).encode() if body is not None else None
        c.request(method, path, body=payload, headers=h)
        r = c.getresponse(); data = r.read()
        sc = r.getheader('Set-Cookie') or ''
        c.close()
        return r.status, data, (sc.split(';')[0] if sc else cookie), r.getheader('Content-Type') or ''

    def test_reset_makes_backup_first(self):
        s, d, _, _ = self.raw('POST', '/api/admin/reset', {}, self.cookie)
        self.assertEqual(s, 200, d)
        name = json.loads(d)['backup']
        self.assertTrue(name.endswith('.zip'))
        s, d, _, _ = self.raw('GET', '/api/admin/backups', None, self.cookie)
        self.assertIn(name, [x['name'] for x in json.loads(d)])
        s, d, _, _ = self.raw('GET', '/api/docs', None, self.cookie)
        self.assertEqual(json.loads(d), [])


class TestMultiLedger(unittest.TestCase):
    """多账套：一账套一库，创建/隔离/编码校验。"""

    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix='books_lg_', dir=TMP_DIR)
        self.old_root = db.DATA_ROOT
        self.old_single = db.SINGLE_MODE
        db.DATA_ROOT = self.tmp
        db.SINGLE_MODE = False
        db.set_current(None)

    def tearDown(self):
        db.set_current(None)
        db.DATA_ROOT = self.old_root
        db.SINGLE_MODE = self.old_single
        shutil.rmtree(self.tmp, ignore_errors=True)

    @staticmethod
    def _admin(pwd='Abcd1234'):
        return {'login': 'admin', 'name': '管理员', 'pwd_hash': auth.hash_password(pwd),
                'must_change_pwd': 0, 'email': None}

    def test_layout_and_isolation(self):
        import control
        ledgers, created = control.ensure_layout(demo=False)
        self.assertTrue(created)
        self.assertEqual([x['code'] for x in ledgers], ['main'])
        lg = control.create('2026', '2026 年度账', self._admin())
        self.assertEqual(lg['code'], '2026')
        db.set_current(lg['path'])
        try:
            c = db.connect()
            try:
                self.assertEqual(c.execute("SELECT COUNT(*) c FROM app_user").fetchone()['c'], 1)
                self.assertEqual(c.execute("SELECT COUNT(*) c FROM ar_ap_doc").fetchone()['c'], 0)
                self.assertEqual(c.execute("SELECT COUNT(*) c FROM currency").fetchone()['c'], 5)
            finally:
                c.close()
        finally:
            db.set_current(None)
        # 主账套不受影响
        self.assertEqual(len(control.list_ledgers()), 2)

    def test_reject_bad_code(self):
        import control
        control.ensure_layout(demo=False)
        for bad in ('../etc', 'A B', 'x', 'control', ''):
            with self.assertRaises(ValueError, msg=bad):
                control.create(bad, '坏账套', self._admin())
        with self.assertRaises(ValueError):
            control.create('ok1', '', self._admin())


if __name__ == '__main__':
    unittest.main(verbosity=2)
