#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""人工实操复测新增回归：单条单据/流水/发票详情接口（前端编辑/核销/开票依赖）。

背景：FE-03 修复后前端会先请求 GET /api/docs/<id>、/api/txns/<id>、/api/invoices/<id>，
但服务端原来没有这三个接口（返回 405），只能靠分页扫描兜底——超过 2500 张单据时
编辑/核销会失效。本轮实操复测补齐了接口，这里锁死行为。

运行：python tools/run_tests.py test_fix_manual -v
"""
import http.client
import json
import os
import secrets
import sys
import unittest
from http.server import ThreadingHTTPServer
import threading

TMP_DIR = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
                       '.tmp', 'fix_manual')
os.makedirs(TMP_DIR, exist_ok=True)
# 与 test_api 共用同一个测试库（若同进程已设置 BOOKS_DB 则沿用），避免影响既有用例
os.environ.setdefault('BOOKS_DB', os.path.join(TMP_DIR, 'test.db'))
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import db          # noqa: E402
import server as web  # noqa: E402


def call(port, method, path, body=None, cookie=None):
    c = http.client.HTTPConnection('127.0.0.1', port, timeout=15)
    h = {'Content-Type': 'application/json'}
    if cookie:
        h['Cookie'] = cookie
    payload = json.dumps(body, ensure_ascii=False).encode() if body is not None else None
    c.request(method, path, body=payload, headers=h)
    r = c.getresponse()
    data = r.read()
    sc = r.getheader('Set-Cookie') or ''
    c.close()
    return r.status, data, (sc.split(';')[0] if sc else cookie)


class ManualRegression(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        db.init_db()
        cls.httpd = ThreadingHTTPServer(('127.0.0.1', 0), web.Handler)
        cls.port = cls.httpd.server_address[1]
        threading.Thread(target=cls.httpd.serve_forever, daemon=True).start()
        cls.cookie = cls._admin_cookie()

    @classmethod
    def tearDownClass(cls):
        cls.httpd.shutdown()
        cls.httpd.server_close()

    @classmethod
    def _admin_cookie(cls):
        for pwd in ('admin2026x', 'admin123'):
            s, d, ck = call(cls.port, 'POST', '/api/auth/login',
                            {'login': 'admin', 'password': pwd})
            if s == 429:
                raise AssertionError('admin 被登录限流：%r' % (d,))
            if s != 200:
                continue
            if pwd == 'admin123':
                s2, d2, ck2 = call(cls.port, 'POST', '/api/auth/password',
                                   {'old_password': 'admin123',
                                    'new_password': 'admin2026x'}, ck)
                if s2 == 200:
                    return ck2
                raise AssertionError('admin 改密失败：%r' % (d2,))
            return ck
        raise AssertionError('无法用已知密码登录 admin')

    def _json(self, method, path, body=None, cookie=None):
        s, data, ck = call(self.port, method, path, body,
                           self.cookie if cookie is None else cookie)
        try:
            return s, json.loads(data), ck
        except Exception:
            return s, data, ck

    def _post(self, path, body):
        return self._json('POST', path, body)

    # ---------------------------------------------------------------- 用例
    def test_single_doc_detail(self):
        s, d, _ = self._post('/api/docs', {
            'direction': 'AR', 'partner_id': 1, 'doc_date': '2026-11-01',
            'currency_code': 'CNY', 'amount_orig': '1234.5678'})
        self.assertEqual(s, 200, d)
        did = d['id']
        s, d, _ = self._json('GET', f'/api/docs/{did}')
        self.assertEqual(s, 200, d)
        self.assertEqual(d['id'], did)
        self.assertEqual(d['amount_orig_raw'], '1234.5678')
        self.assertIn('doc_no', d)
        self.assertIn('partner_name', d)

    def test_single_txn_detail(self):
        s, d, _ = self._post('/api/txns', {
            'txn_type': 'RECEIPT', 'partner_id': 1, 'account_id': 1,
            'txn_date': '2026-11-01', 'currency_code': 'CNY', 'amount_orig': '10'})
        self.assertEqual(s, 200, d)
        tid = d['id']
        s, d, _ = self._json('GET', f'/api/txns/{tid}')
        self.assertEqual(s, 200, d)
        self.assertEqual(d['id'], tid)
        self.assertEqual(d['txn_type'], 'RECEIPT')
        self.assertIsInstance(d.get('allocations'), list)

    def test_single_invoice_detail(self):
        no = 'MANUAL-INV-' + secrets.token_hex(4).upper()
        s, d, _ = self._post('/api/invoices', {
            'invoice_no': no, 'invoice_type': 'OUTPUT',
            'partner_id': 1, 'invoice_date': '2026-11-01',
            'currency_code': 'CNY', 'amount_orig': '10'})
        self.assertEqual(s, 200, d)
        iid = d['id']
        s, d, _ = self._json('GET', f'/api/invoices/{iid}')
        self.assertEqual(s, 200, d)
        self.assertEqual(d['id'], iid)
        self.assertIsInstance(d.get('links'), list)

    def test_single_detail_404(self):
        for path in ('/api/docs/999999', '/api/txns/999999', '/api/invoices/999999'):
            s, d, _ = self._json('GET', path)
            self.assertEqual(s, 404, (path, d))

    def test_single_detail_requires_login(self):
        for path in ('/api/docs/1', '/api/txns/1', '/api/invoices/1'):
            s, d, _ = call(self.port, 'GET', path)
            self.assertEqual(s, 401, (path, d))

    # ------------------------------------------------ 常用分类（v3.5）
    def test_preset_categories_idempotent(self):
        s, d, _ = self._post('/api/categories/presets', {})
        self.assertEqual(s, 200, d)
        self.assertIn('added', d)
        s, d, _ = self._post('/api/categories/presets', {})
        self.assertEqual(s, 200, d)
        self.assertEqual(d['added'], 0, '重复导入不应重复插入')
        s, cats, _ = self._json('GET', '/api/categories')
        self.assertEqual(s, 200)
        names = {c['name'] for c in cats}
        for want in ('技术服务收入', '采购成本', '办公费', '房租物业', '工资薪金'):
            self.assertIn(want, names)

    def _clerk_cookie(self):
        login = 'clerk_cat_' + secrets.token_hex(3)
        s, d, _ = self._post('/api/users', {
            'login': login, 'name': '类别测试员', 'password': 'Clerk#2026a',
            'role': 'CLERK'})
        self.assertEqual(s, 200, d)
        s, d, ck = call(self.port, 'POST', '/api/auth/login',
                        {'login': login, 'password': 'Clerk#2026a'})
        self.assertEqual(s, 200, d)
        s, d, ck = call(self.port, 'POST', '/api/auth/password',
                        {'old_password': 'Clerk#2026a',
                         'new_password': 'Clerk#2026b'}, ck)
        self.assertEqual(s, 200, d)
        return ck

    def test_clerk_can_create_category_but_not_edit(self):
        ck = self._clerk_cookie()
        name = '测试类别-' + secrets.token_hex(3)
        s, d, _ = call(self.port, 'POST', '/api/categories',
                       {'name': name, 'direction': 'OUT'}, ck)
        self.assertEqual(s, 200, d)
        s, cats, _ = self._json('GET', '/api/categories')
        row = next(c for c in cats if c['name'] == name)
        s, d, _ = call(self.port, 'PUT', f"/api/categories/{row['id']}",
                       {'name': name + '改', 'direction': 'OUT'}, ck)
        self.assertEqual(s, 403, d)
        s, d, _ = call(self.port, 'DELETE', f"/api/categories/{row['id']}", None, ck)
        self.assertEqual(s, 403, d)
        # 录入员也可以触发常用分类批量导入（只增不改）
        s, d, _ = call(self.port, 'POST', '/api/categories/presets', {}, ck)
        self.assertEqual(s, 200, d)


if __name__ == '__main__':
    unittest.main(verbosity=2)
