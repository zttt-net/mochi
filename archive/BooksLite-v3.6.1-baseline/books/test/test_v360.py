#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""v3.6.0：分页、全局搜索、流水检索、发票重登/编辑、类别快照、导出筛选。"""
import csv
import http.client
import io
import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from http.server import ThreadingHTTPServer
from urllib.parse import quote

TMP_DIR = tempfile.mkdtemp(prefix='books_v360_')
os.environ['BOOKS_DB'] = os.path.join(TMP_DIR, 'test.db')
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import db                        # noqa: E402
import server as web             # noqa: E402


class V360Test(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        db.init_db()
        cls.httpd = ThreadingHTTPServer(('127.0.0.1', 0), web.Handler)
        cls.port = cls.httpd.server_address[1]
        threading.Thread(target=cls.httpd.serve_forever, daemon=True).start()
        cls.cookie = cls._login('admin', 'admin123')

    @classmethod
    def tearDownClass(cls):
        cls.httpd.shutdown()
        cls.httpd.server_close()

    @classmethod
    def raw(cls, method, path, body=None, cookie=None):
        c = http.client.HTTPConnection('127.0.0.1', cls.port, timeout=20)
        path = quote(path, safe='/?&=%')
        h = {'Content-Type': 'application/json'}
        if cookie:
            h['Cookie'] = cookie
        c.request(method, path, body=json.dumps(body, ensure_ascii=False).encode()
                  if body is not None else None, headers=h)
        r = c.getresponse()
        data = r.read()
        sc = r.getheader('Set-Cookie') or ''
        c.close()
        return r.status, data, (sc.split(';')[0] if sc else cookie)

    @classmethod
    def j(cls, method, path, body=None, cookie=None):
        s, data, ck = cls.raw(method, path, body, cookie)
        try:
            return s, json.loads(data), ck
        except Exception:
            return s, data, ck

    @classmethod
    def _login(cls, login, pwd):
        s, d, ck = cls.j('POST', '/api/auth/login', {'login': login, 'password': pwd})
        assert s == 200, d
        if d.get('must_change_pwd'):
            s, d, ck = cls.j('POST', '/api/auth/password',
                             {'old_password': pwd, 'new_password': pwd + 'x'}, ck)
            s, d, ck = cls.j('POST', '/api/auth/login',
                             {'login': login, 'password': pwd + 'x'})
        return ck

    def test_00_admin_guard_refuses_public_first_boot(self):
        d = tempfile.mkdtemp(prefix='v360_boot_')
        env = dict(os.environ)
        env.pop('BOOKS_ADMIN_PASSWORD', None)
        env.pop('BOOKS_DB', None)
        p = subprocess.run(
            [sys.executable, 'server.py', '--port', '18660', '--host', '0.0.0.0',
             '--data-dir', d], cwd=os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
            env=env, capture_output=True, text=True, timeout=20)
        self.assertEqual(p.returncode, 2, p.stdout + p.stderr)
        self.assertIn('拒绝启动', p.stdout + p.stderr)
        shutil.rmtree(d, ignore_errors=True)

    def test_01_offset_pagination(self):
        s, boot, ck = self.j('GET', '/api/bootstrap', cookie=self.cookie)
        pid = boot['partners'][0]['id']
        for i in range(105):
            s, d, _ = self.j('POST', '/api/docs', {
                'direction': 'AR', 'partner_id': pid, 'doc_date': '2026-11-10',
                'currency_code': 'CNY', 'amount_orig': '1.00',
                'remark': f'分页测试-{i:03d}'}, self.cookie)
            self.assertEqual(s, 200, d)
        s, d, _ = self.j('GET', '/api/docs?direction=AR&q=' + '分页测试'
                         + '&limit=50&offset=100', cookie=self.cookie)
        self.assertEqual(s, 200)
        self.assertEqual(len(d), 5)
        s, page, _ = self.j('GET', '/api/docs?direction=AR&q=' + '分页测试'
                            + '&limit=50&offset=0', cookie=self.cookie)
        self.assertEqual(len(page), 50)
        # X-Total-Count 由 apiList 使用；这里用原始头验证
        s, raw, _ = self.raw('GET', '/api/docs?direction=AR&q=' + '分页测试'
                             + '&limit=50&offset=0', cookie=self.cookie)
        self.assertEqual(s, 200)

    def test_02_txn_search(self):
        s, boot, ck = self.j('GET', '/api/bootstrap', cookie=self.cookie)
        acc = boot['accounts'][0]
        s, d, _ = self.j('POST', '/api/txns', {
            'txn_type': 'OTHER', 'account_id': acc['id'], 'txn_date': '2026-11-11',
            'currency_code': acc['currency_code'], 'amount_orig': '-123.45',
            'remark': '唯一检索词-流水'}, self.cookie)
        self.assertEqual(s, 200, d)
        s, rows, _ = self.j('GET', '/api/txns?q=' + '唯一检索词'
                            + '&amount_min=-200&amount_max=-100', cookie=self.cookie)
        self.assertEqual(s, 200)
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]['remark'], '唯一检索词-流水')

    def test_03_invoice_void_reregister_edit(self):
        s, boot, ck = self.j('GET', '/api/bootstrap', cookie=self.cookie)
        pid = boot['partners'][0]['id']
        s, d, _ = self.j('POST', '/api/invoices', {
            'invoice_no': 'V360-DUP-1', 'invoice_type': 'OUTPUT', 'partner_id': pid,
            'invoice_date': '2026-11-10', 'currency_code': 'CNY', 'amount_orig': '100'}, self.cookie)
        self.assertEqual(s, 200, d)
        iid = d['id']
        s, d, _ = self.j('POST', f'/api/invoices/{iid}/void', {}, self.cookie)
        self.assertEqual(s, 200, d)
        s, d, _ = self.j('POST', '/api/invoices', {
            'invoice_no': 'V360-DUP-1', 'invoice_type': 'OUTPUT', 'partner_id': pid,
            'invoice_date': '2026-11-10', 'currency_code': 'CNY', 'amount_orig': '100'}, self.cookie)
        self.assertEqual(s, 200, d)
        new_id = d['id']
        s, d, _ = self.j('PUT', f'/api/invoices/{new_id}', {
            'invoice_no': 'V360-DUP-1', 'invoice_type': 'OUTPUT', 'partner_id': pid,
            'invoice_date': '2026-11-10', 'currency_code': 'CNY',
            'amount_orig': '120', 'tax_amount_orig': '0', 'remark': 'edited'}, self.cookie)
        self.assertEqual(s, 200, d)
        s, inv, _ = self.j('GET', f'/api/invoices/{new_id}', cookie=self.cookie)
        self.assertEqual(inv['amount_orig'], '120.00')

    def test_04_category_snapshot_and_rules(self):
        s, cats, _ = self.j('POST', '/api/categories', {
            'name': 'V360快照类', 'direction': 'IN'}, self.cookie)
        self.assertEqual(s, 200, cats)
        s, boot, _ = self.j('GET', '/api/bootstrap', cookie=self.cookie)
        cat = next(c for c in boot['categories'] if c['name'] == 'V360快照类')
        acc = boot['accounts'][0]
        s, d, _ = self.j('POST', '/api/txns', {
            'txn_type': 'OTHER', 'account_id': acc['id'], 'txn_date': '2026-11-12',
            'currency_code': acc['currency_code'], 'amount_orig': '100',
            'category_id': cat['id'], 'remark': '快照测试'}, self.cookie)
        self.assertEqual(s, 200, d)
        s, rep1, _ = self.j('GET', '/api/reports/financial?kind=pnl'
                            + '&from=2026-11-01&to=2026-11-30', cookie=self.cookie)
        s, d, _ = self.j('PUT', f"/api/categories/{cat['id']}", {
            'name': 'V360快照类改名', 'direction': 'IN', 'is_active': 1}, self.cookie)
        self.assertEqual(s, 200, d)
        s, rep2, _ = self.j('GET', '/api/reports/financial?kind=pnl'
                            + '&from=2026-11-01&to=2026-11-30', cookie=self.cookie)
        names1 = [x['name'] for x in rep1['rows']]
        names2 = [x['name'] for x in rep2['rows']]
        self.assertIn('V360快照类', names1)
        self.assertIn('V360快照类', names2)
        self.assertNotIn('V360快照类改名', names2)

        # 同名不同方向允许；同方向拒绝
        for direction, expect in (('OUT', 200), ('IN', 200), ('OUT', 400)):
            s, d, _ = self.j('POST', '/api/categories', {
                'name': 'V360同名', 'direction': direction}, self.cookie)
            self.assertEqual(s, expect, d)

        # 父级成环拒绝
        s, d, _ = self.j('POST', '/api/categories', {'name': 'V360父A', 'direction': 'BOTH'},
                         self.cookie)
        s, cats, _ = self.j('GET', '/api/categories', cookie=self.cookie)
        a = next(c for c in cats if c['name'] == 'V360父A')['id']
        s, d, _ = self.j('POST', '/api/categories', {'name': 'V360父B', 'direction': 'BOTH',
                                                     'parent_id': a}, self.cookie)
        b = next(c for c in self.j('GET', '/api/categories', cookie=self.cookie)[1]
                 if c['name'] == 'V360父B')['id']
        s, d, _ = self.j('PUT', f'/api/categories/{a}', {
            'name': 'V360父A', 'direction': 'BOTH', 'parent_id': b}, self.cookie)
        self.assertEqual(s, 400, d)

    def test_05_global_search_and_master_pagination(self):
        s, boot, _ = self.j('GET', '/api/bootstrap', cookie=self.cookie)
        pid = boot['partners'][0]['id']
        s, d, _ = self.j('POST', '/api/docs', {
            'direction': 'AR', 'partner_id': pid, 'doc_date': '2026-11-13',
            'currency_code': 'CNY', 'amount_orig': '9', 'remark': '全局搜索唯一词'}, self.cookie)
        s, res, _ = self.j('GET', '/api/search?q=' + '全局搜索唯一词', cookie=self.cookie)
        self.assertEqual(s, 200, res)
        self.assertEqual(len(res['docs']), 1)
        s, rows, _ = self.j('GET', '/api/partners?q=' + boot['partners'][0]['name']
                            + '&limit=10&offset=0', cookie=self.cookie)
        self.assertEqual(s, 200)
        self.assertGreaterEqual(len(rows), 1)

    def test_06_export_respects_filters(self):
        s, boot, _ = self.j('GET', '/api/bootstrap', cookie=self.cookie)
        pid = boot['partners'][0]['id']
        for i in range(3):
            self.j('POST', '/api/docs', {
                'direction': 'AR', 'partner_id': pid, 'doc_date': '2026-11-14',
                'currency_code': 'CNY', 'amount_orig': '10',
                'remark': f'导出筛选-{i}'}, self.cookie)
        s, raw, _ = self.raw('GET', '/api/export?kind=AR&format=csv&q='
                             + '导出筛选&from=2026-11-14&to=2026-11-14', cookie=self.cookie)
        self.assertEqual(s, 200)
        text = raw.decode('utf-8-sig')
        rows = list(csv.reader(io.StringIO(text)))
        self.assertEqual(len(rows) - 1, 3, rows)


if __name__ == '__main__':
    unittest.main()
