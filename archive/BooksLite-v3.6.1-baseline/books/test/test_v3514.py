#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""v3.5.14：批量导入勾选/回执/幂等、发票推荐关联、管理员解除关联与审计。"""
import base64
import http.client
import json
import os
import shutil
import sys
import tempfile
import threading
import unittest
from http.server import ThreadingHTTPServer

TMP_DIR = tempfile.mkdtemp(prefix='books_v3514_')
os.environ['BOOKS_DB'] = os.path.join(TMP_DIR, 'test.db')
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import auth                      # noqa: E402
import db                        # noqa: E402
import exports                   # noqa: E402
import server as web             # noqa: E402
import xlsx                      # noqa: E402


def tearDownModule():
    shutil.rmtree(TMP_DIR, ignore_errors=True)


def docs_xlsx(rows):
    return xlsx.build_xlsx([('S', [exports.DOC_HEADERS] + rows)])


class V3514Test(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        db.init_db()
        cls.httpd = ThreadingHTTPServer(('127.0.0.1', 0), web.Handler)
        cls.port = cls.httpd.server_address[1]
        threading.Thread(target=cls.httpd.serve_forever, daemon=True).start()
        cls.admin = cls._login_admin()
        conn = db.connect()
        if not conn.execute("SELECT 1 FROM app_user WHERE login='clerk1'").fetchone():
            conn.execute(
                "INSERT INTO app_user(login,name,pwd_hash,role,is_active) VALUES(?,?,?,?,1)",
                ('clerk1', '录入员一', auth.hash_password('Clerk#2026abc'), 'CLERK'))
        conn.close()
        cls.clerk = cls._login('clerk1', 'Clerk#2026abc')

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
        payload = (json.dumps(body, ensure_ascii=False).encode('utf-8')
                   if body is not None else None)
        c.request(method, path, body=payload, headers=h)
        r = c.getresponse()
        data = r.read()
        sc = r.getheader('Set-Cookie') or ''
        c.close()
        return r.status, data, (sc.split(';')[0] if sc else cookie)

    @classmethod
    def j(cls, method, path, body=None, cookie=None):
        s, data, _ = cls.raw(method, path, body, cookie)
        try:
            return s, json.loads(data)
        except Exception:
            return s, data

    @classmethod
    def _login_admin(cls):
        s, raw, ck = cls.raw('POST', '/api/auth/login',
                             {'login': 'admin', 'password': 'admin123'})
        d = json.loads(raw or b'{}')
        if s == 200:
            if d.get('must_change_pwd'):
                s, d, ck = cls.raw('POST', '/api/auth/password',
                                   {'old_password': 'admin123', 'new_password': 'V3514#pass'},
                                   ck)
                assert s == 200, d
                s, d, ck = cls.raw('POST', '/api/auth/login',
                                   {'login': 'admin', 'password': 'V3514#pass'})
            return ck
        s, raw, ck = cls.raw('POST', '/api/auth/login',
                             {'login': 'admin', 'password': 'V3514#pass'})
        assert s == 200, raw
        return ck

    @classmethod
    def _login(cls, login, pwd):
        s, raw, ck = cls.raw('POST', '/api/auth/login', {'login': login, 'password': pwd})
        d = json.loads(raw or b'{}')
        assert s == 200, raw
        if d.get('must_change_pwd'):
            s, d, ck = cls.raw('POST', '/api/auth/password',
                               {'old_password': pwd, 'new_password': pwd + 'x'}, ck)
            s, d, ck = cls.raw('POST', '/api/auth/login', {'login': login, 'password': pwd + 'x'})
        return ck

    # ---------------------------------------------------------------- 导入
    def _preview(self, rows, confirm='1'):
        data = base64.b64encode(docs_xlsx(rows)).decode()
        return self.j('POST', '/api/import?kind=docs', {
            'filename': 't.xlsx', 'data': data, 'mode': 'preview',
            'auto_create': '1', 'confirm': confirm}, self.admin)

    def test_01_preview_only_imports_selected_rows(self):
        s, b = self._preview([
            ['应收', '2026-11-01', '批次测试客户', 'CNY', 1111, '', '2026-12-01', '', '甲', 'SEL-1'],
            ['收付', '2026-11-02', '批次测试客户', 'CNY', 222, '', '', '', '方向错误', ''],
            ['应收', '2026-11-03', '批次测试客户', 'CNY', 3333, '', '2026-12-03', '', '丙', 'SEL-3'],
        ])
        self.assertEqual(s, 200, b)
        self.assertEqual(b['total_rows'], 3)
        status = {r['row_no']: r['status'] for r in b['rows']}
        self.assertEqual(status[2], 'PENDING')
        self.assertEqual(status[3], 'INVALID')
        self.assertEqual(status[4], 'PENDING')

        batch = b['batch_no']
        s, r1 = self.j('POST', f'/api/import/{batch}/commit',
                       {'rows': [2], 'idempotency_key': 'idemkey-v3514-01'}, self.admin)
        self.assertEqual(s, 200, r1)
        self.assertEqual(r1['success'], 1, r1)
        row2 = next(x for x in r1['rows'] if x['row_no'] == 2)
        self.assertEqual(row2['status'], 'OK')
        self.assertTrue(row2['doc_no'])
        # 未勾选的第 4 行仍然没有入库
        self.assertEqual(next(x for x in r1['rows'] if x['row_no'] == 4)['status'], 'PENDING')

        # 同一批次同一幂等键重复提交：返回已有回执，不重复建单
        conn = db.connect()
        before = conn.execute("SELECT COUNT(*) c FROM ar_ap_doc").fetchone()['c']
        s, r2 = self.j('POST', f'/api/import/{batch}/commit',
                       {'rows': [2], 'idempotency_key': 'idemkey-v3514-01'}, self.admin)
        self.assertEqual(s, 200)
        after = conn.execute("SELECT COUNT(*) c FROM ar_ap_doc").fetchone()['c']
        self.assertEqual(before, after, '同一幂等键不得重复建单')
        self.assertEqual(r2['success'], 1)

        # 再次预览同一文件：已成功的行标记为疑似重复（需确认才能再导）
        s, b2 = self._preview([
            ['应收', '2026-11-01', '批次测试客户', 'CNY', 1111, '', '2026-12-01', '', '甲', 'SEL-1'],
            ['收付', '2026-11-02', '批次测试客户', 'CNY', 222, '', '', '', '方向错误', ''],
            ['应收', '2026-11-03', '批次测试客户', 'CNY', 3333, '', '2026-12-03', '', '丙', 'SEL-3'],
        ])
        st2 = {r['row_no']: r['status'] for r in b2['rows']}
        self.assertEqual(st2[2], 'DUP')
        # 未确认的重复行再次提交会被跳过，不新建
        s, r3 = self.j('POST', f"/api/import/{b2['batch_no']}/commit", {'rows': [2]}, self.admin)
        self.assertEqual(s, 200)
        self.assertEqual(r3['success'], 0)
        conn.close()

    def test_02_duplicate_needs_reason_and_selection(self):
        rows = [['应收', '2026-11-05', '重复测试客户', 'CNY', 888, '', '2026-12-05', '', '重复', 'DUP-1']]
        s, b = self._preview(rows)
        s, r = self.j('POST', f"/api/import/{b['batch_no']}/commit", {'rows': [2]}, self.admin)
        self.assertEqual(r['success'], 1)

        s, b2 = self._preview(rows)
        dup = next(x for x in b2['rows'] if x['row_no'] == 2)
        self.assertEqual(dup['status'], 'DUP')
        # 勾选重复行但未确认：跳过，不建单
        s, r2 = self.j('POST', f"/api/import/{b2['batch_no']}/commit", {'rows': [2]}, self.admin)
        self.assertEqual(r2['success'], 0)
        self.assertEqual(next(x for x in r2['rows'] if x['row_no'] == 2)['status'], 'SKIP')
        # 确认导入但没填原因：400
        s, b3 = self._preview(rows)
        s, bad = self.j('POST', f"/api/import/{b3['batch_no']}/commit",
                        {'rows': [2], 'allow_duplicate': '1'}, self.admin)
        self.assertEqual(s, 400, bad)
        # 填原因后可导入
        s, ok = self.j('POST', f"/api/import/{b3['batch_no']}/commit",
                       {'rows': [2], 'allow_duplicate': '1', 'dup_reason': '客户确认是另一笔同额订单'},
                       self.admin)
        self.assertEqual(s, 200, ok)
        self.assertEqual(ok['success'], 1)

    def test_03_import_permission_by_role(self):
        s, _ = self.j('POST', '/api/import?kind=docs', {
            'filename': 'x.xlsx', 'mode': 'preview',
            'data': base64.b64encode(docs_xlsx([['应收', '2026-11-09', '权限客户', 'CNY', 1,
                                                 '', '', '', '', '']])).decode()}, self.clerk)
        self.assertEqual(s, 403)

    # ---------------------------------------------------------------- 推荐 / 关联
    def test_04_recommend_link_and_unlink(self):
        # 造一张应收单
        s, boot = self.j('GET', '/api/bootstrap', cookie=self.admin)
        partner = next(p for p in boot['partners'] if p['partner_type'] in ('CUSTOMER', 'BOTH'))
        s, doc = self.j('POST', '/api/docs', {
            'direction': 'AR', 'partner_id': partner['id'], 'doc_date': '2026-11-06',
            'currency_code': 'CNY', 'amount_orig': '2000', 'settlement_no': 'REC-V3514',
            'confirm': True}, self.admin)
        self.assertEqual(s, 200, doc)
        s, inv = self.j('POST', '/api/invoices', {
            'invoice_no': 'INV-V3514-1', 'invoice_type': 'OUTPUT', 'partner_id': partner['id'],
            'invoice_date': '2026-11-07', 'currency_code': 'CNY', 'amount_orig': '2000',
            'tax_amount_orig': '0', 'settlement_no': 'REC-V3514'}, self.admin)
        self.assertEqual(s, 200, inv)

        s, rec = self.j('GET', f"/api/invoices/{inv['id']}/recommend", cookie=self.admin)
        self.assertEqual(s, 200, rec)
        self.assertTrue(rec['candidates'], rec)
        top = rec['candidates'][0]
        self.assertEqual(top['doc_id'], doc['id'])
        self.assertGreaterEqual(top['confidence'], 60)
        self.assertTrue(top['reasons'], '必须给出可解释的匹配理由')
        self.assertIn('settlement_no', top['matched_fields'])
        self.assertTrue(rec['rules'], '规则必须可由配置返回')

        # 推荐不等于自动关联
        s, inv_before = self.j('GET', f"/api/invoices/{inv['id']}", cookie=self.admin)
        self.assertEqual(inv_before['links'], [])

        s, linked = self.j('POST', f"/api/invoices/{inv['id']}/link-batch", {
            'items': [{'doc_id': doc['id'], 'amount': '2000'}], 'method': 'RECOMMEND'},
            self.admin)
        self.assertEqual(s, 200, linked)
        s, inv_after = self.j('GET', f"/api/invoices/{inv['id']}", cookie=self.admin)
        self.assertEqual(len(inv_after['links']), 1)
        self.assertEqual(inv_after['links'][0]['method'], 'RECOMMEND')
        s, doc_after = self.j('GET', f"/api/docs/{doc['id']}", cookie=self.admin)
        self.assertEqual(doc_after['invoice_status'], 'FULL')

        # 普通用户不能解除
        s, denied = self.j('DELETE', f"/api/invoices/{inv['id']}/links/{inv_after['links'][0]['id']}",
                           {'reason': '普通用户尝试'}, self.clerk)
        self.assertEqual(s, 403, denied)

        # 管理员必须填原因
        s, bad = self.j('DELETE', f"/api/invoices/{inv['id']}/links/{inv_after['links'][0]['id']}",
                        {'reason': ''}, self.admin)
        self.assertEqual(s, 400, bad)
        s, un = self.j('DELETE', f"/api/invoices/{inv['id']}/links/{inv_after['links'][0]['id']}",
                       {'reason': '关联错单据，重新推荐'}, self.admin)
        self.assertEqual(s, 200, un)
        s, doc_restored = self.j('GET', f"/api/docs/{doc['id']}", cookie=self.admin)
        self.assertEqual(doc_restored['invoice_status'], 'NONE', '解除后开票状态应回退')
        self.assertEqual(doc_restored['invoiced_orig'], '0.00')

        # 审计历史可查
        s, hist = self.j('GET', '/api/invoices/link-history?invoice_no=INV-V3514-1', cookie=self.admin)
        self.assertEqual(s, 200)
        actions = [x['action'] for x in hist]
        self.assertIn('LINK', actions)
        self.assertIn('UNLINK', actions)
        unlink_row = next(x for x in hist if x['action'] == 'UNLINK')
        self.assertEqual(unlink_row['reason'], '关联错单据，重新推荐')
        self.assertTrue(unlink_row['user_name'])

        # 解除后默认不再推荐这张单据（除非显式 include_unlinked）
        s, rec2 = self.j('GET', f"/api/invoices/{inv['id']}/recommend", cookie=self.admin)
        self.assertTrue(all(x['doc_id'] != doc['id'] for x in rec2['candidates']))
        s, rec3 = self.j('GET', f"/api/invoices/{inv['id']}/recommend?include_unlinked=1",
                         cookie=self.admin)
        self.assertTrue(any(x['doc_id'] == doc['id'] and x['previously_unlinked']
                            for x in rec3['candidates']))

        # 反向推荐
        s, rdoc = self.j('GET', f"/api/docs/{doc['id']}/recommend-invoices", cookie=self.admin)
        self.assertEqual(s, 200)
        self.assertTrue(any(x['invoice_id'] == inv['id'] for x in rdoc['candidates']))

    def test_05_over_link_is_rejected(self):
        s, boot = self.j('GET', '/api/bootstrap', cookie=self.admin)
        partner = next(p for p in boot['partners'] if p['partner_type'] in ('CUSTOMER', 'BOTH'))
        s, doc = self.j('POST', '/api/docs', {
            'direction': 'AR', 'partner_id': partner['id'], 'doc_date': '2026-11-08',
            'currency_code': 'CNY', 'amount_orig': '100', 'confirm': True}, self.admin)
        s, inv = self.j('POST', '/api/invoices', {
            'invoice_no': 'INV-V3514-OVER', 'invoice_type': 'OUTPUT', 'partner_id': partner['id'],
            'invoice_date': '2026-11-08', 'currency_code': 'CNY', 'amount_orig': '100'},
            self.admin)
        s, bad = self.j('POST', f"/api/invoices/{inv['id']}/link-batch", {
            'items': [{'doc_id': doc['id'], 'amount': '100'},
                      {'doc_id': doc['id'], 'amount': '100'}]}, self.admin)
        self.assertEqual(s, 400, bad)

    def test_06_match_rules_configurable(self):
        s, conf = self.j('GET', '/api/invoices/match-rules', cookie=self.admin)
        self.assertEqual(s, 200)
        self.assertEqual(len(conf['rules']), 7)
        rules = [{'key': r['key'], 'enabled': r['enabled'],
                  'weight': (5 if r['key'] == 'partner' else r['weight'])} for r in conf['rules']]
        s, saved = self.j('PUT', '/api/invoices/match-rules', {
            'window_days': 180, 'max_candidates': 10, 'min_confidence': 0, 'rules': rules},
            self.admin)
        self.assertEqual(s, 200, saved)
        s, conf2 = self.j('GET', '/api/invoices/match-rules', cookie=self.admin)
        self.assertEqual(conf2['window_days'], 180)
        self.assertEqual(next(r for r in conf2['rules'] if r['key'] == 'partner')['weight'], 5)
        s, bad = self.j('PUT', '/api/invoices/match-rules', {'window_days': 0}, self.admin)
        self.assertEqual(s, 400, bad)
        # 普通用户只读，不能改
        s, _ = self.j('PUT', '/api/invoices/match-rules', {'window_days': 30}, self.clerk)
        self.assertEqual(s, 403)


if __name__ == '__main__':
    unittest.main()
