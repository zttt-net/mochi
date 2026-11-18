#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""端到端业务流程：登录 → 分组 → 建单 → 开票 → 收款核销 → 反核销 →
银行流水导入（含去重）→ 报表 → 导出 → 作废 → 操作日志。

用法：python test/e2e_flow.py [--round N]
每次运行使用独立临时库，互不影响。
"""
import base64
import http.client
import json
import os
import shutil
import sys
import tempfile
import threading
import time
import uuid
from http.server import ThreadingHTTPServer
from urllib.parse import quote

TMP = tempfile.mkdtemp(prefix='books_e2e_')
os.environ['BOOKS_DB'] = os.path.join(TMP, 'e2e.db')
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import db          # noqa: E402
import server as web  # noqa: E402

PASS, FAIL = [], []


def check(name, cond, detail=''):
    (PASS if cond else FAIL).append(name)
    print(f"{'PASS' if cond else 'FAIL'}  {name}" + ('' if cond else f'  ← {detail}'))


class Client:
    def __init__(self, port):
        self.port = port
        self.cookie = None

    def call(self, method, path, body=None, raw=False):
        c = http.client.HTTPConnection('127.0.0.1', self.port, timeout=20)
        h = {'Content-Type': 'application/json'}
        if self.cookie:
            h['Cookie'] = self.cookie
        data = None
        if body is not None:
            data = body if isinstance(body, bytes) else json.dumps(body, ensure_ascii=False).encode()
        c.request(method, path, body=data, headers=h)
        r = c.getresponse()
        payload = r.read()
        sc = r.getheader('Set-Cookie')
        total = r.getheader('X-Total-Count')
        if sc:
            self.cookie = sc.split(';')[0]
        c.close()
        if raw:
            return r.status, payload, total
        try:
            return r.status, json.loads(payload), total
        except Exception:
            return r.status, {'_raw': payload[:200]}, total


def bank_csv(n=3, dup=False):
    rows = ['账户交易明细（示例银行）', '',
            '交易日期,摘要,对方户名,收入,支出,余额']
    base = [
        ('2026-10-08', '货款', '星河科技（深圳）有限公司', '12000.00', '', '132000.00'),
        ('2026-10-09', '房租', '', '', '3200.00', '128800.00'),
        ('2026-10-10', '服务费', 'Northwind Studio LLC', '500.00', '', '129300.00'),
    ]
    for d, m, p, i, o, b in base[:n]:
        rows.append(f'{d},{m},{p},"{i}","{o}",{b}' if dup else f'{d},{m},{p},{i},{o},{b}')
    return '\n'.join(rows).encode('gbk')


def main():
    db.init_db()
    httpd = ThreadingHTTPServer(('127.0.0.1', 0), web.Handler)
    port = httpd.server_address[1]
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    c = Client(port)
    tag = uuid.uuid4().hex[:6]

    # 1. 登录
    s, d, _ = c.call('POST', '/api/auth/login', {'login': 'admin', 'password': 'admin123'})
    check('登录', s == 200, d)
    s, d, _ = c.call('POST', '/api/auth/password',
                     {'old_password': 'admin123', 'new_password': 'admin2026x'})
    check('首次改密', s == 200, d)

    # 2. 往来单位分组
    s, g, _ = c.call('POST', '/api/partner-groups', {'name': f'华东客户-{tag}'})
    check('创建分组', s == 200 and g.get('id'), g)
    gid = g['id']
    s, p, _ = c.call('POST', '/api/partners',
                     {'name': f'E2E客户-{tag}', 'partner_type': 'CUSTOMER', 'group_id': gid})
    check('创建带分组的往来单位', s == 200, p)
    s, plist, _ = c.call('GET', '/api/partners')
    me = next((x for x in plist if x['name'] == f'E2E客户-{tag}'), None)
    check('分组回显', bool(me and me.get('group_name')), me)
    s, glist, _ = c.call('GET', '/api/partner-groups')
    check('分组计数', any(x['id'] == gid and x['count'] == 1 for x in glist), glist)

    # 3. 应收单 → 确认
    s, d, _ = c.call('POST', '/api/docs', {
        'direction': 'AR', 'partner_id': me['id'], 'doc_date': '2026-10-05',
        'currency_code': 'CNY', 'amount_orig': '10000', 'category_id': 1, 'confirm': True})
    check('创建并确认应收单', s == 200, d)
    did = d['id']

    # 4. 发票登记并关联
    inv_no = f'INV{tag.upper()}'
    s, d, _ = c.call('POST', '/api/invoices', {
        'invoice_no': inv_no, 'invoice_type': 'OUTPUT', 'partner_id': me['id'],
        'invoice_date': '2026-10-06', 'currency_code': 'CNY', 'amount_orig': '10000',
        'links': [{'doc_id': did, 'amount': '10000'}]})
    check('登记发票并关联', s == 200, d)

    # 5. 收款核销
    s, d, _ = c.call('POST', '/api/txns', {
        'txn_type': 'RECEIPT', 'partner_id': me['id'], 'account_id': 1,
        'txn_date': '2026-10-07', 'currency_code': 'CNY', 'amount_orig': '10000',
        'allocations': [{'doc_id': did, 'amount': '10000'}]})
    check('登记收款并核销', s == 200, d)
    tid = d['id']

    s, docs, _ = c.call('GET', f'/api/docs?direction=AR&q={quote(f"E2E客户-{tag}")}')
    doc = docs[0]
    check('单据已结清且已开票',
          doc['doc_status'] == 'SETTLED' and doc['invoice_status'] == 'FULL', doc)

    # 6. 反核销 → 再核销
    s, txns, _ = c.call('GET', '/api/txns')
    txn = next(x for x in txns if x['id'] == tid)
    aid = txn['allocations'][0]['id']
    s, d, _ = c.call('DELETE', f'/api/allocations/{aid}')
    check('反核销', s == 200, d)
    s, docs, _ = c.call('GET', f'/api/docs?direction=AR&q={quote(f"E2E客户-{tag}")}')
    check('反核销后回到已确认', docs[0]['doc_status'] == 'CONFIRMED', docs[0]['doc_status'])
    s, d, _ = c.call('POST', f'/api/txns/{tid}/allocate', {'doc_id': did, 'amount': '10000'})
    check('重新核销', s == 200, d)

    # 7. 银行流水导入（GBK + 表头前有说明行）
    s, d, _ = c.call('POST', '/api/bank-import', {
        'account_id': 1, 'filename': 'bank.csv', 'dry_run': '1',
        'data': base64.b64encode(bank_csv()).decode()})
    check('银行流水预览', s == 200 and d['summary']['new'] == 3, d)
    s, d2, _ = c.call('POST', '/api/bank-import', {
        'account_id': 1, 'filename': 'bank.csv', 'dry_run': '0',
        'data': base64.b64encode(bank_csv()).decode()})
    check('银行流水导入', s == 200 and d2['created'] == 3, d2)
    s, d3, _ = c.call('POST', '/api/bank-import', {
        'account_id': 1, 'filename': 'bank.csv', 'dry_run': '1',
        'data': base64.b64encode(bank_csv()).decode()})
    check('重复导入被识别', d3['summary']['dup'] == 3 and d3['summary']['new'] == 0, d3)

    # 7.5 税局发票导入 + 撤销
    tax_csv = ('发票号码,开票日期,销方名称,购方名称,价税合计,税额,发票种类,发票状态\n'
               f'TAX{tag}01,2026-10-11,示例科技有限公司,E2E客户-{tag},2000,113.21,'
               '电子普通发票,正常\n')
    tdata = base64.b64encode(tax_csv.encode('gbk')).decode()
    s, d, _ = c.call('POST', '/api/tax-import',
                     {'filename': 'tax.csv', 'data': tdata, 'dry_run': '1'})
    check('税局发票预览', s == 200 and d['summary']['new'] == 1, d)
    s, d, _ = c.call('POST', '/api/tax-import',
                     {'filename': 'tax.csv', 'data': tdata, 'dry_run': '0'})
    check('税局发票导入', s == 200 and d['created'] == 1, d)
    tbatch = d.get('batch')
    s, d, _ = c.call('POST', f'/api/import-batches/{tbatch}/undo', {})
    check('撤销发票导入', s == 200 and d['deleted_invoice'] == 1, d)

    # 8. 报表
    s, summ, _ = c.call('GET', '/api/reports/summary')
    check('看板汇总', s == 200 and 'ar' in summ, summ)
    for kind in ('pnl', 'balance', 'invoice', 'cashflow'):
        s, fin, _ = c.call('GET', f'/api/reports/financial?kind={kind}'
                                  '&from=2026-01-01&to=2026-12-31')
        check(f'财务报告-{kind}', s == 200 and len(fin['columns']) >= 3, fin)
    s, ana, _ = c.call('GET', '/api/reports/analysis?from=2026-01-01&to=2026-12-31')
    check('财务分析', s == 200 and len(ana['kpis']) == 8, ana)

    # 9. 导出
    s, data, _ = c.call('GET', '/api/export/report?kind=pnl&format=xlsx'
                               '&from=2026-01-01&to=2026-12-31', raw=True)
    check('导出单张报表', s == 200 and data[:2] == b'PK', len(data))
    s, data, _ = c.call('GET', '/api/export/report-bundle?from=2026-01-01&to=2026-12-31',
                        raw=True)
    check('批量导出', s == 200 and data[:2] == b'PK', len(data))
    s, data, _ = c.call('GET', '/api/export/statement?partner_id=%d&direction=AR' % me['id'],
                        raw=True)
    check('导出对账单', s == 200 and data[:2] == b'PK', len(data))

    # 10. 作废 + 操作日志
    s, d, _ = c.call('POST', '/api/docs', {
        'direction': 'AR', 'partner_id': me['id'], 'doc_date': '2026-10-10',
        'currency_code': 'CNY', 'amount_orig': '88'})
    nid = d['id']
    s, d, _ = c.call('POST', f'/api/docs/{nid}/void', {'reason': 'E2E 作废'})
    check('作废草稿', s == 200, d)
    s, logs, _ = c.call('GET', '/api/oplog?limit=10')
    check('操作日志记录作废', any(x['action'] == 'DOC_VOID' and x['biz_id'] == nid for x in logs),
          logs)

    # 11. 权限
    s, d, _ = c.call('POST', '/api/users', {'login': f'clerk{tag}', 'name': 'E2E录入',
                                            'password': 'clerk1234', 'role': 'CLERK'})
    clerk = Client(port)
    s, d, _ = clerk.call('POST', '/api/auth/login', {'login': f'clerk{tag}',
                                                     'password': 'clerk1234'})
    if s == 200:
        clerk.call('POST', '/api/auth/password',
                   {'old_password': 'clerk1234', 'new_password': 'clerk1235'})
        s, d, _ = clerk.call('POST', f'/api/docs/{did}/confirm')
        check('录入员不能确认单据', s == 403, d)
        s, d, _ = clerk.call('POST', '/api/partner-groups', {'name': 'x'})
        check('录入员不能建分组', s == 403, d)

    httpd.shutdown()
    shutil.rmtree(TMP, ignore_errors=True)

    print(f'\n通过 {len(PASS)} / {len(PASS) + len(FAIL)}')
    return 0 if not FAIL else 1


if __name__ == '__main__':
    sys.exit(main())
