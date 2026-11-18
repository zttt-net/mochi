#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""导入批次列表回归 + 全路由 5xx 冒烟（v3.6.1）。

背景：`GET /api/import/batches` 曾因 `bulk_import.list_batches()` 把
`auth.get_session()` 返回的 `sqlite3.Row` 当 dict 用（`user.get('role')`）
而稳定 500，且三套测试（test_api / test_v3514 / deploy_test）都没有覆盖该接口。

本文件的两条防线：
1. 真实登录态（不手工构造 user dict）打该接口，覆盖 ADMIN / CLERK / 空库 / 有批次；
2. 全路由冒烟：遍历 server.Handler.routes() 里所有顶层 GET，断言不返回 5xx
   —— 这类"变量类型不对导致整页 500"的问题能一次拦住。
"""
import http.client
import inspect
import json
import os
import re
import sys
import tempfile
import threading
import unittest
from http.server import ThreadingHTTPServer
from urllib.parse import quote

TMP_DIR = tempfile.mkdtemp(prefix='books_batches_')
os.environ['BOOKS_DB'] = os.path.join(TMP_DIR, 'test.db')
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import db                        # noqa: E402
import server as web             # noqa: E402
import xlsx                      # noqa: E402

ADMIN_PWD = 'Batch#2026adm'
CLERK_PWD = 'Batch#2026clk'

DOC_HEADERS = ['方向', '业务日期', '往来单位', '币种', '金额', '汇率',
               '到期日', '分类', '备注', '结算单号']


class BatchesApiTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        db.init_db()
        cls.httpd = ThreadingHTTPServer(('127.0.0.1', 0), web.Handler)
        cls.port = cls.httpd.server_address[1]
        threading.Thread(target=cls.httpd.serve_forever, daemon=True).start()
        cls.admin = cls._login('admin', 'admin123')
        if cls.admin is None:
            raise unittest.SkipTest('admin 登录失败')
        cls.clerk = cls._make_clerk()

    @classmethod
    def tearDownClass(cls):
        cls.httpd.shutdown()
        cls.httpd.server_close()

    # ---------- HTTP 辅助
    @classmethod
    def raw(cls, method, path, body=None, cookie=None):
        c = http.client.HTTPConnection('127.0.0.1', cls.port, timeout=20)
        h = {'Content-Type': 'application/json'}
        if cookie:
            h['Cookie'] = cookie
        c.request(method, quote(path, safe='/?&=%'),
                  body=json.dumps(body, ensure_ascii=False).encode()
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
        except ValueError:
            return s, data, ck

    @classmethod
    def _login(cls, login, pwd, new_pwd=None):
        s, d, ck = cls.j('POST', '/api/auth/login', {'login': login, 'password': pwd})
        if s != 200:
            return None
        if d.get('must_change_pwd'):
            target = new_pwd or pwd
            s2, d2, _ = cls.j('POST', '/api/auth/password',
                              {'old_password': pwd, 'new_password': target}, ck)
            if s2 != 200:
                return None
            s, d, ck = cls.j('POST', '/api/auth/login',
                             {'login': login, 'password': target})
            if s != 200:
                return None
        return ck

    @classmethod
    def _make_clerk(cls):
        s, d, _ = cls.j('POST', '/api/users', {
            'name': '批次录入员', 'login': 'batches_clerk',
            'password': CLERK_PWD, 'role': 'CLERK'}, cls.admin)
        if s != 200:
            return None
        return cls._login('batches_clerk', CLERK_PWD, 'Batch#2026clk2')

    # ---------- 用例
    def test_01_empty_batches_admin(self):
        """空库：ADMIN 查批次列表必须 200 + 空数组（曾为 500）。"""
        s, d, _ = self.j('GET', '/api/import/batches', cookie=self.admin)
        self.assertEqual(s, 200, d)
        self.assertIsInstance(d, list)
        self.assertEqual(d, [])

    def test_02_empty_batches_clerk(self):
        """空库：CLERK 同样 200（user 是 sqlite3.Row，不能用 .get()）。"""
        if not self.clerk:
            self.skipTest('CLERK 账号创建失败')
        s, d, _ = self.j('GET', '/api/import/batches', cookie=self.clerk)
        self.assertEqual(s, 200, d)
        self.assertIsInstance(d, list)

    def test_03_after_preview(self):
        """预览产生批次后：列表 200，且 13 个字段齐全。"""
        rows = [DOC_HEADERS,
                ['应收', '2026-11-10', '批次客户', 'CNY', 1500, '', '2026-12-10',
                 '技术服务收入', '批次回归', 'JS-BATCH-1']]
        b64 = __import__('base64').b64encode(
            xlsx.build_xlsx([('S', rows)])).decode()
        s, d, _ = self.j('POST', '/api/import?kind=docs', {
            'filename': 'batch.xlsx', 'data': b64, 'mode': 'preview',
            'auto_create': '1', 'confirm': '1'}, self.admin)
        self.assertEqual(s, 200, d)
        batch_no = d['batch_no']

        s, lst, _ = self.j('GET', '/api/import/batches', cookie=self.admin)
        self.assertEqual(s, 200, lst)
        self.assertIsInstance(lst, list)
        hit = [x for x in lst if x['batch_no'] == batch_no]
        self.assertEqual(len(hit), 1, lst)
        for key in ('batch_no', 'kind', 'kind_label', 'filename', 'user_name',
                    'created_at', 'status', 'total_rows', 'selected_rows',
                    'success', 'failed', 'skipped', 'duplicate'):
            self.assertIn(key, hit[0])

        # 带筛选参数同样不能 500
        s, lst2, _ = self.j('GET', '/api/import/batches?kind=docs&limit=5',
                            cookie=self.admin)
        self.assertEqual(s, 200, lst2)
        self.assertIsInstance(lst2, list)

        # 录入员只看自己的批次：管理员建的批次不应出现在 CLERK 结果里
        if self.clerk:
            s, mine, _ = self.j('GET', '/api/import/batches', cookie=self.clerk)
            self.assertEqual(s, 200, mine)
            self.assertNotIn(batch_no, [x['batch_no'] for x in mine])

    def test_04_admin_root_not_500(self):
        """/api/admin 没有子路径，应 404 而不是 parts[1] 越界 500。"""
        s, d, _ = self.j('GET', '/api/admin', cookie=self.admin)
        self.assertLess(s, 500, d)
        self.assertIn(s, (400, 404))

    def test_05_no_5xx_on_get_routes(self):
        """全路由冒烟：顶层 GET + 关键子路径 GET，断言不出现 5xx。

        只扫顶层会漏掉 `/api/import/batches` 这类子路径接口——而本 bug 恰好
        就藏在那里（`/api/import` 顶层返回 405，看起来一切正常）。
        新增子路径接口时，把路径补进 EXTRA_GET_PATHS。
        """
        src = inspect.getsource(web.Handler.routes)
        names = sorted(set(re.findall(r"'([a-z][a-z0-9-]*)'\s*:", src)))
        self.assertGreater(len(names), 20, names)
        paths = [f'/api/{n}' for n in names] + self.EXTRA_GET_PATHS
        bad = []
        for path in paths:
            s, data, _ = self.raw('GET', path, cookie=self.admin)
            if s >= 500:
                bad.append((path, s, data[:120].decode('utf-8', 'ignore')))
        self.assertEqual(bad, [], f'以下 GET 返回 5xx：{bad}')

    # 关键子路径：这些接口靠 parts[1] 分支，顶层探测发现不了
    EXTRA_GET_PATHS = [
        '/api/import/batches',
        '/api/import/batches?kind=docs&limit=5',
        '/api/import/template?kind=docs',
        '/api/import/template?kind=txns',
        '/api/invoices/link-history',
        '/api/invoices/match-rules',
        '/api/admin/backups',
        '/api/admin/periods',
        '/api/admin/backup/password',
        '/api/admin/oplog/verify',
        '/api/export-batches',
        '/api/ledgers',
        '/api/settings',
        '/api/reminders',
    ]


if __name__ == '__main__':
    unittest.main(verbosity=2)
