#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""BooksLite 部署验收测试（真实服务 + 干净数据目录 + 完整业务链路）。

用法：
  .venv\\Scripts\\python.exe tools\\deploy_test.py [--port 18080] [--keep]

输出：控制台 PASS/FAIL 明细 + bookslite/deploy-test-report.md
断言范围：部署冒烟 / 认证与权限 / 单据核销 / 报表数字（含修复项）/ 发票附件 /
多账套 / 备份恢复 / TOTP / 导入导出 / 安全加固。
"""
import argparse
import base64
import hashlib
import hmac
import http.client
import json
import os
import shutil
import socket
import sqlite3
import struct
import subprocess
import sys
import time
import zipfile

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
BOOKS = os.path.join(ROOT, 'books')
PY = sys.executable
DATA = os.path.join(ROOT, '.deploy-test')
PORT = 18080
RESULTS = []       # (scope, name, ok, detail)
NOTES = []
srv = None
logf = None


# ---------------------------------------------------------------- 基础设施
def wait_port(timeout=40):
    t0 = time.time()
    while time.time() - t0 < timeout:
        try:
            with socket.create_connection(('127.0.0.1', PORT), timeout=1):
                return True
        except OSError:
            time.sleep(0.25)
    return False


def start_server():
    global srv, logf
    env = dict(os.environ, PYTHONIOENCODING='utf-8')
    logf = open(os.path.join(ROOT, '.deploy-test-server.log'), 'w', encoding='utf-8')
    srv = subprocess.Popen([PY, 'server.py', '--port', str(PORT), '--data-dir', DATA,
                            '--no-demo'],
                           cwd=BOOKS, env=env, stdout=logf, stderr=subprocess.STDOUT)
    return wait_port()


def stop_server():
    global srv, logf
    if srv:
        try:
            srv.terminate()
            srv.wait(timeout=15)
        except Exception:
            srv.kill()
        srv = None
    if logf:
        logf.close()
        logf = None


def req(method, path, body=None, cookie=None, headers=None, raw=False):
    c = http.client.HTTPConnection('127.0.0.1', PORT, timeout=30)
    h = {'Content-Type': 'application/json'}
    if cookie:
        h['Cookie'] = cookie
    if headers:
        h.update(headers)
    data = None
    if body is not None:
        data = json.dumps(body, ensure_ascii=False).encode() if not isinstance(body, bytes) else body
        h['Content-Length'] = str(len(data))
    try:
        c.request(method, path, body=data, headers=h)
        r = c.getresponse()
        payload = r.read()
        ct = r.getheader('Content-Type') or ''
        hdrs = {k.lower(): v for k, v in r.getheaders()}
        if raw:
            return r.status, payload, hdrs
        try:
            j = json.loads(payload.decode())
        except Exception:
            j = {'_raw': payload[:300].decode('utf-8', 'replace')}
        return r.status, j, hdrs
    finally:
        c.close()


def check(scope, name, ok, detail=''):
    RESULTS.append((scope, name, bool(ok), str(detail)))
    print(f"{'PASS' if ok else 'FAIL'} [{scope}] {name}" + ('' if ok else f"  <- {detail}"))


def check_eq(scope, name, got, want):
    check(scope, name, got == want, f'got={got!r} want={want!r}')


def login(login_name, pwd):
    st, j, h = req('POST', '/api/auth/login', {'login': login_name, 'password': pwd})
    ck = None
    sc = h.get('set-cookie')
    if sc:
        ck = sc.split(';')[0]
    return st, j, ck


def login_in_ledger(login_name, pwd, lid_cookie):
    """账套 cookie 与会话 cookie 一起发，登录的是该账套自己的用户库。"""
    st, j, h = req('POST', '/api/auth/login', {'login': login_name, 'password': pwd},
                   cookie=lid_cookie)
    sc = h.get('set-cookie') or ''
    return st, j, (sc.split(';')[0] if sc else None)


def body_of(j):
    return j if isinstance(j, dict) else {'_raw': j}


def totp_code(secret, ts=None, step=30, digits=6):
    pad = '=' * ((8 - len(secret) % 8) % 8)
    key = base64.b32decode(secret + pad)
    counter = int((time.time() if ts is None else ts) // step)
    digest = hmac.new(key, struct.pack('>Q', counter), hashlib.sha1).digest()
    off = digest[-1] & 0x0F
    val = struct.unpack('>I', digest[off:off + 4])[0] & 0x7FFFFFFF
    return str(val % (10 ** digits)).zfill(digits)


def q(sql, args=()):
    """读部署库（只读）。"""
    path = os.path.join(DATA, 'ledgers', 'main', 'books.db')
    conn = sqlite3.connect(path)
    try:
        conn.row_factory = sqlite3.Row
        return [dict(r) for r in conn.execute(sql, args)]
    finally:
        conn.close()


PNG = bytes.fromhex(
    '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489'
    '0000000d49444154789c6360000002000100ffff03000006000557bfabd4000000'
    '49454e44ae426082')


# ---------------------------------------------------------------- 测试主体
def main():
    global PORT
    ap = argparse.ArgumentParser()
    ap.add_argument('--port', type=int, default=PORT)
    ap.add_argument('--keep', action='store_true')
    args = ap.parse_args()
    PORT = args.port

    shutil.rmtree(DATA, ignore_errors=True)
    os.makedirs(DATA, exist_ok=True)
    if not start_server():
        print('SERVER FAILED TO START; log: .deploy-test-server.log')
        stop_server()
        return 1

    try:
        run_all()
    finally:
        stop_server()
        write_report()
    return 0 if all(r[2] for r in RESULTS) else 1


def run_all():
    admin = None
    clerk = None
    appr = None

    # ============ A. 部署冒烟 ============
    st, j, h = req('GET', '/api/health')
    check_eq('deploy', '健康检查', st, 200)
    st, _body, h = req('GET', '/', raw=True)
    check('deploy', '首页 200 且含 CSP', st == 200 and 'content-security-policy' in h, h.get('content-security-policy'))
    check('deploy', '安全响应头', 'x-frame-options' in h and h.get('x-content-type-options') == 'nosniff',
          str({k: h.get(k) for k in ('x-frame-options', 'x-content-type-options', 'referrer-policy')}))
    st, _b, _h = req('GET', '/core.js', raw=True)
    check_eq('deploy', '静态资源 core.js', st, 200)

    # ============ B. 认证与权限 ============
    st, j, admin = login('admin', 'admin123')
    check('auth', '初始管理员登录', st == 200 and body_of(j).get('must_change_pwd') == 1, j)
    st, _j, _h = req('GET', '/api/partners', cookie=admin)
    check_eq('auth', '强制改密门禁 428', st, 428)
    st, j, _h = req('POST', '/api/auth/password',
                    {'old_password': 'admin123', 'new_password': 'Admin#2026abc'}, cookie=admin)
    check_eq('auth', '修改初始密码', st, 200)
    check_eq('auth', '旧密码失效', login('admin', 'admin123')[0], 401)
    st, j, admin = login('admin', 'Admin#2026abc')
    check_eq('auth', '新密码登录', st, 200)
    check_eq('auth', '会话可用', req('GET', '/api/auth/me', cookie=admin)[0], 200)
    # 建用户
    for name, role in (('clerk1', 'CLERK'), ('appr1', 'APPROVER')):
        st, j, _h = req('POST', '/api/users', {'login': name, 'name': name, 'password': 'Init#2026a',
                                               'role': role}, cookie=admin)
        check_eq('auth', f'创建用户 {name}', st, 200)
    st, _j, clerk = login('clerk1', 'Init#2026a')
    st, _j, _h = req('POST', '/api/auth/password',
                     {'old_password': 'Init#2026a', 'new_password': 'Clerk#2026b'}, cookie=clerk)
    check_eq('auth', 'CLERK 首次改密', st, 200)
    st, _j, appr = login('appr1', 'Init#2026a')
    st, _j, _h = req('POST', '/api/auth/password',
                     {'old_password': 'Init#2026a', 'new_password': 'Appr#2026b'}, cookie=appr)
    check_eq('auth', 'APPROVER 首次改密', st, 200)
    st, _j, clerk = login('clerk1', 'Clerk#2026b')
    st, _j, appr = login('appr1', 'Appr#2026b')
    check_eq('auth', 'CLERK 不能读用户列表', req('GET', '/api/users', cookie=clerk)[0], 403)
    check_eq('auth', 'CLERK 不能建往来单位', req('POST', '/api/partners', {'name': 'x'}, cookie=clerk)[0], 403)

    # ============ C. 基础资料 ============
    st, _j, _h = req('POST', '/api/partners',
                     {'name': '部署客户甲', 'partner_type': 'CUSTOMER'}, cookie=admin)
    st2, plist, _h = req('GET', '/api/partners', cookie=admin)
    p1 = next((x['id'] for x in plist if x.get('name') == '部署客户甲'), None) if isinstance(plist, list) else None
    st, _j, _h = req('POST', '/api/partners',
                     {'name': '部署客户乙', 'partner_type': 'CUSTOMER'}, cookie=admin)
    st2, plist, _h = req('GET', '/api/partners', cookie=admin)
    p2 = next((x['id'] for x in plist if x.get('name') == '部署客户乙'), None) if isinstance(plist, list) else None
    check('base', '创建往来单位', bool(p1 and p2), (p1, p2))
    st, _j, _h = req('POST', '/api/accounts',
                     {'name': '部署账户A', 'account_type': 'BANK', 'currency_code': 'CNY',
                      'opening_balance': '1000.00'}, cookie=admin)
    st, _j, _h = req('POST', '/api/accounts',
                     {'name': '部署账户B', 'account_type': 'BANK', 'currency_code': 'CNY',
                      'opening_balance': '0'}, cookie=admin)
    st, alist, _h = req('GET', '/api/accounts', cookie=admin)
    amap = {x['name']: x['id'] for x in alist} if isinstance(alist, list) else {}
    acc_a, acc_b = amap.get('部署账户A'), amap.get('部署账户B')
    check('base', '创建资金账户', bool(acc_a and acc_b), (acc_a, acc_b))
    st, j, _h = req('POST', '/api/rates',
                    {'currency_code': 'USD', 'rate_date': '2026-11-01', 'rate': '7.1000'}, cookie=admin)
    check('base', '维护汇率', st == 200, j)

    # ---- v3.5.6：客户地址 / 账户开户行联系信息 / 客户删除守卫 ----
    st, _j, _h = req('POST', '/api/partners',
                     {'name': '地址客户', 'code': 'C900', 'partner_type': 'CUSTOMER',
                      'contact': '王工', 'phone': '0755-8888 6666',
                      'address': '深圳市南山区科技园 1 栋'}, cookie=admin)
    st2, plist, _h = req('GET', '/api/partners', cookie=admin)
    pa = next((x for x in plist if x.get('name') == '地址客户'), None) if isinstance(plist, list) else None
    check('fix(FE-30)', '客户地址/电话可写入并回读',
          st == 200 and pa and pa.get('address') == '深圳市南山区科技园 1 栋'
          and pa.get('phone') == '0755-8888 6666', (st, pa))
    st, _j, _h = req('PUT', f"/api/partners/{pa['id']}",
                     {'name': '地址客户', 'code': 'C900', 'partner_type': 'CUSTOMER',
                      'default_currency': 'CNY', 'default_credit_days': 30,
                      'contact': '王工', 'phone': '0755-8888 6666',
                      'address': '深圳市南山区科技园 2 栋', 'is_active': 1}, cookie=admin)
    st2, plist, _h = req('GET', '/api/partners', cookie=admin)
    pa = next((x for x in plist if x.get('name') == '地址客户'), None) if isinstance(plist, list) else None
    check('fix(FE-30)', '客户地址可编辑',
          st == 200 and pa and pa.get('address') == '深圳市南山区科技园 2 栋', (st, pa))
    check_eq('fix(FE-30)', '客户电话格式非法被拒（400）',
             req('POST', '/api/partners', {'name': '坏电话客户', 'phone': 'abc'},
                 cookie=admin)[0], 400)

    st, _j, _h = req('POST', '/api/accounts',
                     {'name': '部署账户C', 'account_type': 'BANK', 'currency_code': 'CNY',
                      'bank_name': '招商银行', 'account_no': '6225 0000 1111',
                      'bank_address': '深圳市福田区深南大道 7088 号',
                      'contact': '李经理', 'phone': '0755-1234 5678'}, cookie=admin)
    st2, alist, _h = req('GET', '/api/accounts', cookie=admin)
    ac = next((x for x in alist if x.get('name') == '部署账户C'), None) if isinstance(alist, list) else None
    check('fix(FE-31)', '账户开户行地址/联系人/电话可录入',
          st == 200 and ac and ac.get('bank_address') == '深圳市福田区深南大道 7088 号'
          and ac.get('contact') == '李经理' and ac.get('phone') == '0755-1234 5678', (st, ac))
    st, _j, _h = req('PUT', f"/api/accounts/{ac['id']}",
                     {'name': '部署账户C', 'account_type': 'BANK', 'currency_code': 'CNY',
                      'bank_name': '招商银行', 'account_no': '6225 0000 1111',
                      'bank_address': '深圳市福田区新地址 1 号', 'contact': '张经理',
                      'phone': '0755-9999 0000', 'opening_balance': '0', 'is_active': 1},
                     cookie=admin)
    st2, alist, _h = req('GET', '/api/accounts', cookie=admin)
    ac = next((x for x in alist if x.get('name') == '部署账户C'), None) if isinstance(alist, list) else None
    check('fix(FE-31)', '账户联系信息可编辑',
          st == 200 and ac and ac.get('contact') == '张经理'
          and ac.get('bank_address') == '深圳市福田区新地址 1 号', (st, ac))
    # 无业务往来的客户可以删除；有单据的不能删；账户不提供删除
    check_eq('fix(FE-30)', '无业务客户可删除',
             req('DELETE', f"/api/partners/{pa['id']}", cookie=admin)[0], 200)
    check_eq('feat(REQ-01)', '管理员可删无流水的账户',
             req('DELETE', f'/api/accounts/{ac["id"]}', cookie=admin)[0], 200)

    # ---- v3.5.7：非管理员新增/删除必须走审批 ----
    st, j, _h = req('POST', '/api/partners', {'name': '越权客户'}, cookie=clerk)
    check('feat(REQ-01)', '录入员不能直接新增客户（403 NEED_APPROVAL）',
          st == 403 and body_of(j).get('code') == 'NEED_APPROVAL', (st, j))
    st, j, _h = req('POST', '/api/master-requests',
                    {'kind': 'partner', 'action': 'create',
                     'payload': {'name': '审批客户', 'partner_type': 'CUSTOMER',
                                 'default_currency': 'CNY'},
                     'reason': '新客户签约'}, cookie=clerk)
    mrid = body_of(j).get('id')
    check('feat(REQ-01)', '录入员提交新增申请', st == 200 and bool(mrid), (st, j))
    st, plist, _h = req('GET', '/api/partners', cookie=admin)
    check('feat(REQ-01)', '待审核期间客户不存在',
          all(x.get('name') != '审批客户' for x in plist), st)
    st, j, _h = req('POST', f'/api/master-requests/{mrid}/approve', {}, cookie=clerk)
    check('feat(REQ-01)', '录入员不能自己审批（403）', st == 403, (st, j))
    st, j, _h = req('POST', f'/api/master-requests/{mrid}/approve', {}, cookie=admin)
    check('feat(REQ-01)', '管理员通过后申请生效', st == 200, (st, j))
    st, plist, _h = req('GET', '/api/partners', cookie=admin)
    check('feat(REQ-01)', '通过后客户出现在列表',
          any(x.get('name') == '审批客户' for x in plist), st)

    # ---- v3.5.8：导入模板下载（四类导入都要有模板） ----
    for kind, label in (('docs', '应收应付'), ('txns', '资金流水'),
                        ('bank', '银行流水'), ('tax', '税局发票')):
        st, payload, _hd = req('GET', f'/api/import/template?kind={kind}',
                               cookie=admin, raw=True)
        check('feat(TPL-01)', f'{label}导入模板可下载',
              st == 200 and payload[:2] == b'PK', (st, payload[:8]))
    st, payload, _hd = req('GET', '/api/import/template?kind=nope', cookie=admin, raw=True)
    check_eq('feat(TPL-01)', '未知模板类型返回 400', st, 400)

    # ============ D. 单据 / 核销 / 安全加固 ============
    st, j, _h = req('POST', '/api/docs',
                    {'direction': 'AR', 'partner_id': p1, 'doc_date': '2026-11-02',
                     'currency_code': 'CNY', 'amount_orig': '1000', 'confirm': True}, cookie=appr)
    d1 = body_of(j).get('id')
    check_eq('docs', '创建并确认应收单', st, 200)
    check_eq('fix(FE-30)', '有单据的客户不可删除（400）',
             req('DELETE', f'/api/partners/{p1}', cookie=admin)[0], 400)
    st, _j, _h = req('GET', f'/api/docs/{d1}/confirm', cookie=appr,
                     headers={'Origin': 'https://evil.example'})
    check('fix(SEC-01)', 'GET 确认单据被拒（405）', st == 405, st)
    st, j, _h = req('POST', f'/api/docs/{d1}/unconfirm', {}, cookie=appr)
    check_eq('docs', 'POST 反审核可用', st, 200)
    st, j, _h = req('POST', f'/api/docs/{d1}/confirm', {}, cookie=appr)
    check_eq('docs', 'POST 确认可用', st, 200)

    # 跨单位核销必须被拒（BIZ-05）
    st, j, _h = req('POST', '/api/txns',
                    {'txn_type': 'RECEIPT', 'partner_id': p2, 'account_id': acc_a,
                     'txn_date': '2026-11-03', 'currency_code': 'CNY', 'amount_orig': '1000',
                     'allocations': [{'doc_id': d1, 'amount': '1000'}]}, cookie=clerk)
    check('fix(BIZ-05)', '跨客户核销被拒（400）', st == 400, j)
    # 正常核销
    st, j, _h = req('POST', '/api/txns',
                    {'txn_type': 'RECEIPT', 'partner_id': p1, 'account_id': acc_a,
                     'txn_date': '2026-11-03', 'currency_code': 'CNY', 'amount_orig': '1000',
                     'allocations': [{'doc_id': d1, 'amount': '1000'}]}, cookie=clerk)
    check_eq('docs', '正常收款核销', st, 200)
    st, docs, _h = req('GET', '/api/docs?direction=AR&limit=500', cookie=clerk)
    row = next((x for x in docs if x.get('id') == d1), {}) if isinstance(docs, list) else {}
    check('docs', '单据状态 SETTLED', row.get('doc_status') == 'SETTLED', row.get('doc_status'))

    # 幽灵币种（BIZ-06）
    st, j, _h = req('POST', '/api/docs',
                    {'direction': 'AR', 'partner_id': p1, 'doc_date': '2026-11-02',
                     'currency_code': 'ZZZ', 'rate': '1.0', 'amount_orig': '100'}, cookie=clerk)
    check('fix(BIZ-06)', '不存在的币种被拒（400）', st == 400, j)

    # 超额核销（BIZ-07）
    st, j, _h = req('POST', '/api/docs',
                    {'direction': 'AR', 'partner_id': p1, 'doc_date': '2026-11-04',
                     'currency_code': 'CNY', 'amount_orig': '100'}, cookie=clerk)
    d2 = body_of(j).get('id')
    req('POST', f'/api/docs/{d2}/confirm', {}, cookie=appr)
    st, j, _h = req('POST', '/api/txns',
                    {'txn_type': 'RECEIPT', 'partner_id': p1, 'account_id': acc_a,
                     'txn_date': '2026-11-05', 'currency_code': 'CNY', 'amount_orig': '150',
                     'allocations': [{'doc_id': d2, 'amount': '150'}]}, cookie=clerk)
    check('fix(BIZ-07)', '超额核销被拒（400）', st == 400, j)

    # 发票 + 关闭规则（BIZ-09）
    st, j, _h = req('POST', '/api/docs',
                    {'direction': 'AR', 'partner_id': p1, 'doc_date': '2026-11-06',
                     'currency_code': 'CNY', 'amount_orig': '500'}, cookie=clerk)
    d3 = body_of(j).get('id')
    req('POST', f'/api/docs/{d3}/confirm', {}, cookie=appr)
    st, j, _h = req('POST', '/api/invoices',
                    {'invoice_no': 'DEPLOY-INV-1', 'invoice_type': 'OUTPUT', 'partner_id': p1,
                     'invoice_date': '2026-11-06', 'currency_code': 'CNY', 'amount_orig': '500',
                     'links': [{'doc_id': d3, 'amount': '500'}]}, cookie=clerk)
    check_eq('invoice', '登记发票并关联', st, 200)
    st, j, _h = req('POST', f'/api/docs/{d3}/close', {'reason': '测试关闭'}, cookie=appr)
    check('fix(BIZ-09)', '已开票单据不可关闭（400）', st == 400, j)
    # 关闭后重开
    st, j, _h = req('POST', f'/api/docs/{d2}/close', {}, cookie=appr)
    check('fix(BIZ-09)', '关闭必须填原因（400）', st == 400, j)
    st, j, _h = req('POST', f'/api/docs/{d2}/close', {'reason': '坏账核销'}, cookie=appr)
    check_eq('fix(BIZ-09)', '填写原因后可关闭', st, 200)
    st, j, _h = req('POST', f'/api/docs/{d2}/reopen', {'reason': '重新核对'}, cookie=appr)
    check_eq('fix(BIZ-09)', '关闭后可重开', st, 200)

    # 资金方向（BIZ-01/02）：A 初始 1000 + 收 500 - 付 200，转账 100 到 B
    for payload in (
            {'txn_type': 'RECEIPT', 'partner_id': p1, 'account_id': acc_a,
             'txn_date': '2026-11-10', 'currency_code': 'CNY', 'amount_orig': '500'},
            {'txn_type': 'PAYMENT', 'partner_id': p1, 'account_id': acc_a,
             'txn_date': '2026-11-11', 'currency_code': 'CNY', 'amount_orig': '200',
             'allow_cross_type': 1},   # 本节只验资金方向，允许客户退款式付款
            {'txn_type': 'TRANSFER', 'account_id': acc_a, 'to_account_id': acc_b,
             'txn_date': '2026-11-12', 'currency_code': 'CNY', 'amount_orig': '100'}):
        st, j, _h = req('POST', '/api/txns', payload, cookie=clerk)
        check_eq('cash', f"流水 {payload['txn_type']}", st, 200)
    st, summ, _h = req('GET', '/api/reports/summary', cookie=clerk)
    s = body_of(summ)
    # 账户A：初始 1000 + 收 D1 1000 + 收 500 − 付 200 − 转出 100 = 2200；B：转入 100
    check('fix(BIZ-01)', '资金总额方向正确（2300.00）',
          s.get('cash', {}).get('total') == '2300.00', s.get('cash', {}).get('total'))
    accs = {x['name']: x['balance'] for x in s.get('cash', {}).get('accounts', [])}
    check('fix(BIZ-01)', '账户 A 余额 2200 / B 余额 100',
          accs.get('部署账户A') == '2200.00' and accs.get('部署账户B') == '100.00', accs)
    month = s.get('month', {})
    # 本月：收 D1 1000 + 收 500 = 1500 流入；付款 200 流出；转账不计收支
    check('fix(BIZ-02)', '本月流入/流出/净额方向',
          month.get('inflow') == '1500.00' and month.get('outflow') == '200.00'
          and month.get('net') == '1300.00', month)

    # ============ E. 附件 ============
    st, j, _h = req('POST', '/api/attachments',
                    {'biz_type': 'DOC', 'biz_id': d1, 'filename': 'receipt.png',
                     'data': 'data:image/png;base64,' + base64.b64encode(PNG).decode()}, cookie=clerk)
    check_eq('attach', '上传附件', st, 200)
    att = {}
    st_a, lst_a, _h = req('GET', f'/api/attachments?biz_type=DOC&biz_id={d1}', cookie=clerk)
    if isinstance(lst_a, list) and lst_a:
        att = lst_a[0]
    if att.get('uuid'):
        # v3.5.5 起下载必须带业务归属（?biz=类型-ID），直接用列表返回的 url
        furl = att.get('url') or f"/api/attachments/{att['uuid']}/file?biz=DOC-{d1}"
        st, payload, h = req('GET', furl, cookie=clerk, raw=True)
        check('attach', '附件可下载且类型正确', st == 200 and h.get('content-type', '').startswith('image/png'),
              (st, h.get('content-type')))
        check_eq('attach', '匿名不可下载附件', req('GET', furl)[0], 401)
    else:
        check('attach', '附件返回 uuid', False, att)

    # ============ F. 报表与历史口径 ============
    st, j, _h = req('GET', '/api/reports/financial?kind=pnl&from=2026-01-01&to=2026-12-31', cookie=appr)
    check_eq('report', '收支汇总表', st, 200)
    for kind in ('balance', 'invoice', 'cashflow'):
        st, j, _h = req('GET', f'/api/reports/financial?kind={kind}&from=2026-01-01&to=2026-12-31',
                        cookie=appr)
        check_eq('report', f'{kind} 报表', st, 200)
    st, j, _h = req('GET', '/api/reports/financial?kind=balance&from=2026-11-01&to=2026-11-30', cookie=appr)
    check_eq('report', '余额表 as_of 参数', st, 200)
    st, j, _h = req('GET', '/api/reports/pnl?from=2026-12-31&to=2026-01-01', cookie=appr)
    check('fix(BIZ-27)', '起止日期倒置被拒（400）', st == 400, j)
    # 历史截止：12 月的收款不得进入 11-30 余额（BIZ-03）
    st, j, _h = req('POST', '/api/docs',
                    {'direction': 'AR', 'partner_id': p1, 'doc_date': '2026-12-20',
                     'currency_code': 'CNY', 'amount_orig': '777', 'confirm': True}, cookie=appr)
    d_future = body_of(j).get('id')
    st, b1, _h = req('GET', '/api/reports/financial?kind=balance&from=2026-11-01&to=2026-11-30',
                    cookie=appr)
    st, b2, _h = req('GET', '/api/reports/financial?kind=balance&from=2026-11-01&to=2027-01-31',
                    cookie=appr)
    check('fix(BIZ-03)', 'as_of 历史余额不含期后单据', st == 200 and b1 != b2, (b1, b2))
    # 缺汇率：新增 JPY 账户（未维护汇率）后 summary 应报错（DATA-15）
    st, _j, _h = req('POST', '/api/accounts',
                     {'name': '日元测试户', 'account_type': 'BANK', 'currency_code': 'JPY',
                      'opening_balance': '100'}, cookie=admin)
    jpy_acc = None
    st, alist, _h = req('GET', '/api/accounts', cookie=admin)
    if isinstance(alist, list):
        jpy_acc = next((x['id'] for x in alist if x.get('name') == '日元测试户'), None)
    st, j, _h = req('GET', '/api/reports/summary', cookie=clerk)
    _warn = (j or {}).get('warnings') if isinstance(j, dict) else None
    check('fix(DATA-15)', '缺汇率时汇总给出 warnings 而不是整页报错',
          st == 200 and any('JPY' in w for w in (_warn or [])), (st, j))
    if jpy_acc:
        req('DELETE', f'/api/accounts/{jpy_acc}', cookie=admin)

    # ============ G. 导出 / 导入 ============
    st, payload, h = req('GET', '/api/export/ledger?kind=AR&from=2026-01-01&to=2026-12-31',
                         cookie=appr, raw=True)
    ok = st == 200 and payload[:2] == b'PK'
    check('export', '应收台账 xlsx 下载', ok, (st, payload[:8]))
    if ok:
        try:
            import openpyxl
            wb = openpyxl.load_workbook(__import__('io').BytesIO(payload))
            ws = wb.active
            header = [str(c.value or '') for c in ws[1]]
            check('export', '台账含状态列', any('状态' in x for x in header), header[:12])
        except Exception as e:
            check('export', 'xlsx 可被 openpyxl 打开', False, repr(e))
    # 先造一张**确定是草稿**的单据，用它验证对账单会排除草稿
    # （原来写死单号 AR202611-0002，那个单在库里其实是 CONFIRMED，属假阳性）
    import datetime as _dt
    _today = _dt.date.today().isoformat()
    st, j, _h = req('POST', '/api/docs',
                    {'direction': 'AR', 'partner_id': p1, 'doc_date': _today,
                     'currency_code': 'CNY', 'amount_orig': '8888.00'}, cookie=admin)
    draft_id = (j or {}).get('id')
    draft_no = ''
    if draft_id:
        st2, j2, _h2 = req('GET', f'/api/docs/{draft_id}', cookie=admin)
        draft_no = (j2 or {}).get('doc_no') or ''

    st, payload, h = req('GET', f'/api/export/statement?partner_id={p1}&direction=AR',
                         cookie=appr, raw=True)
    check('export', '对账单下载', st == 200 and payload[:2] == b'PK', st)
    if payload[:2] == b'PK':
        try:
            import openpyxl
            wb = openpyxl.load_workbook(__import__('io').BytesIO(payload))
            text = '\n'.join(str(c.value) for ws in wb.worksheets for row in ws.iter_rows() for c in row if c.value)
            check('fix(BIZ-04)', '对账单不含草稿单',
                  bool(draft_no) and draft_no not in text,
                  f'draft={draft_no} 出现={draft_no in text}')
        except Exception as e:
            check('fix(BIZ-04)', '对账单可读', False, repr(e))
    # 清掉这张草稿，别影响后面的台账/账龄断言
    if draft_id:
        req('POST', f'/api/docs/{draft_id}/void', {'reason': '验收用草稿'}, cookie=admin)

    # 银行导入（GBK） + 负号支出（BIZ-15）
    csv_text = ('交易日期,摘要,对方户名,收入,支出,余额\n'
                '2026-11-15,货款,部署客户乙,800.00,,800.00\n'
                '2026-11-16,退款,部署客户乙,,-300.00,500.00\n')
    data = base64.b64encode(csv_text.encode('gbk')).decode()
    st, j, _h = req('POST', '/api/bank-import',
                    {'account_id': acc_a, 'filename': 'deploy-bank.csv', 'dry_run': '0',
                     'data': data}, cookie=clerk)
    check_eq('import', 'CLERK 不能执行银行导入（403）', st, 403)
    st, j, _h = req('POST', '/api/bank-import',
                    {'account_id': acc_a, 'filename': 'deploy-bank.csv', 'dry_run': '0',
                     'data': data}, cookie=admin)
    created = body_of(j).get('created')
    check('import', '银行流水导入 2 笔', st == 200 and created == 2, j)
    st, j, _h = req('POST', '/api/bank-import',
                    {'account_id': acc_a, 'filename': 'deploy-bank.csv', 'dry_run': '1',
                     'data': data}, cookie=admin)
    sm = body_of(j).get('summary', {})
    check('fix(BIZ-14)', '重复导入全部识别为重复', sm.get('dup') == 2 and sm.get('new') == 0, sm)
    txns = req('GET', '/api/txns?limit=500', cookie=clerk)[1]
    neg = next((x for x in txns if isinstance(x, dict) and x.get('amount_orig') == '300.00'
                and x.get('txn_date') == '2026-11-16'), None)
    check('fix(BIZ-15)', '负号支出记为付款而非收款', bool(neg) and neg.get('txn_type') == 'PAYMENT', neg)

    # 税局发票：非法价税被拒 + 合法导入
    bad = ('发票号码,开票日期,销方名称,购方名称,价税合计,税额,发票种类,发票状态\n'
           'TAXBAD01,2026-11-17,示例科技有限公司,部署客户乙,1000,9000,电子普通发票,正常\n')
    st, j, _h = req('POST', '/api/tax-import',
                    {'filename': 'tax-bad.csv',
                     'data': base64.b64encode(bad.encode('gbk')).decode(), 'dry_run': '0'},
                    cookie=admin)
    check('fix(BIZ-12)', '税额大于价税合计被拒', st == 400 or body_of(j).get('created') == 0, j)
    # v3.5.4：空库不再预填公司名，税票导入靠公司名判定方向，先补上
    req('PUT', '/api/settings/company',
        {'company_name': '示例科技有限公司'}, cookie=admin)
    good = ('发票号码,开票日期,销方名称,购方名称,价税合计,税额,发票种类,发票状态\n'
            'TAXGOOD01,2026-11-17,示例科技有限公司,部署客户乙,2000,113.21,电子普通发票,正常\n')
    st, j, _h = req('POST', '/api/tax-import',
                    {'filename': 'tax-good.csv',
                     'data': base64.b64encode(good.encode('gbk')).decode(), 'dry_run': '0'},
                    cookie=admin)
    check('import', '税局发票导入 1 张', st == 200 and body_of(j).get('created') == 1, j)

    # ============ H. 备份 / 恢复（含附件） ============
    st, j, _h = req('POST', '/api/admin/backup', {}, cookie=admin)
    bfile = body_of(j).get('file', '')
    check('backup', '手动备份返回 zip', st == 200 and bfile.endswith('.zip'), j)
    bpath = os.path.join(DATA, 'ledgers', 'main', 'backups', bfile)
    names = []
    if os.path.exists(bpath):
        with zipfile.ZipFile(bpath) as z:
            names = z.namelist()
    check('fix(DATA-02)', '备份包含数据库与附件',
          any(n.endswith('books.db') for n in names) and any(n.startswith('attachments/') for n in names),
          names[:8])
    # 恢复：停服 → 删除附件 → restore zip → 重启 → 附件可下载
    stop_server()
    att_dir = os.path.join(DATA, 'ledgers', 'main', 'attachments')
    before = len(os.listdir(att_dir)) if os.path.isdir(att_dir) else 0
    shutil.rmtree(att_dir, ignore_errors=True)
    env = dict(os.environ, PYTHONIOENCODING='utf-8')
    r = subprocess.run([PY, 'backup.py', 'restore', bpath, '--data-dir', DATA, '--ledger', 'main'],
                       cwd=BOOKS, env=env, capture_output=True, text=True)
    check('fix(DATA-02)', 'backup.py restore 执行成功', r.returncode == 0, (r.returncode, r.stderr[-300:]))
    after = len(os.listdir(att_dir)) if os.path.isdir(att_dir) else 0
    check('fix(DATA-02)', '恢复后附件文件回来了', after >= before and after > 0, (before, after))
    if not start_server():
        check('deploy', '恢复后服务可重启', False)
        return
    st, _j, admin = login('admin', 'Admin#2026abc')
    st, docs, _h = req('GET', '/api/docs?direction=AR&limit=500', cookie=admin)
    check('fix(DATA-02)', '恢复后业务数据可读', st == 200 and isinstance(docs, list) and len(docs) > 0, st)

    # ============ I. TOTP（加密 + 防重放） ============
    st, j, _h = req('POST', '/api/auth/totp/setup', {}, cookie=admin)
    secret = body_of(j).get('secret')
    check('totp', 'setup 返回密钥', bool(secret), st)
    code = totp_code(secret) if secret else ''
    st, j, _h = req('POST', '/api/auth/totp/enable', {'code': code}, cookie=admin)
    check('fix(SEC-03/04)', 'TOTP 启用成功', st == 200 and body_of(j).get('recovery_codes'), j)
    # 库中密钥必须加密
    row = q("SELECT totp_secret FROM app_user WHERE login='admin'")
    stored = row[0]['totp_secret'] if row else ''
    check('fix(SEC-03)', '库中 TOTP 密钥为密文', str(stored).startswith(('enc:v1:', 'enc:')), str(stored)[:24])
    # 登录 → TOTP → 重放同一码
    stop_server()
    start_server()
    st, j, _h = login('admin', 'Admin#2026abc')
    chal = body_of(j).get('challenge')
    check('totp', '登录要求 TOTP', st == 200 and body_of(j).get('totp_required') is True, j)
    # 启用 2FA 时已消耗当前时间步（服务端按 user_id+step 防重放），
    # 登录必须换一个未使用的步。这里统一"等新窗口 → 用当前码"，
    # 并对窗口临界/时钟抖动最多重试 3 次，避免偶发误报。
    time.sleep(30 - (time.time() % 30) + 0.6)
    st = None
    for _attempt in range(3):
        code2 = totp_code(secret)
        _s, j2, _h2 = login('admin', 'Admin#2026abc')
        chal = body_of(j2).get('challenge')
        st, j, _h = req('POST', '/api/auth/login/totp', {'challenge': chal, 'code': code2})
        if st == 200:
            break
        time.sleep(30 - (time.time() % 30) + 0.6)
    admin = j if False else admin
    sc = (_h.get('set-cookie') or '')
    admin = sc.split(';')[0] if sc else admin
    check('totp', 'TOTP 登录成功', st == 200, j)
    st2, j2, h2 = login('admin', 'Admin#2026abc')
    chal2 = body_of(j2).get('challenge')
    st3, j3, _h3 = req('POST', '/api/auth/login/totp', {'challenge': chal2, 'code': code2})
    check('fix(SEC-04)', '同一 TOTP 码不可重放', st3 == 401, (st3, j3))
    # 强制 2FA 策略下 UI 依赖接口可读（FE-01 服务端）
    st, _j, _h = req('PUT', '/api/settings/security', {'require_2fa_roles': 'ADMIN'}, cookie=admin)
    check_eq('fix(FE-01)', '设置强制 ADMIN 2FA', st, 200)
    st, j, _h = req('GET', '/api/settings/security', cookie=admin)
    check_eq('fix(FE-01)', '强制 2FA 时 security 接口可读（200）', st, 200)
    req('PUT', '/api/settings/security', {'require_2fa_roles': ''}, cookie=admin)

    # ============ J. 多账套 ============
    st, j, _h = req('POST', '/api/ledgers', {'code': 'dep2', 'name': '部署测试账套'}, cookie=admin)
    check_eq('ledger', '新建账套', st, 200)
    st, j, _h = req('POST', '/api/ledgers/select', {'code': 'dep2'}, cookie=admin)
    lid = (_h.get('set-cookie') or '').split(';')[0]
    check_eq('ledger', '切换账套', st, 200)
    st, j, ck_dep2 = login_in_ledger('admin', 'Admin#2026abc', lid)   # 新账套独立会话
    check('ledger', '新账套可登录', st == 200 and bool(ck_dep2), j)
    st, summ, _h = req('GET', '/api/reports/summary', cookie=lid + '; ' + ck_dep2)
    s2 = body_of(summ)
    check('fix(DATA-01)', '新账套汇总为空（不串 main 数据）',
          st == 200 and s2.get('cash', {}).get('total') == '0.00', s2.get('cash', {}).get('total'))
    # 账套库缺失 → 503（会话也在该库里，但 503 必须早于会话校验）
    dep2_path = os.path.join(DATA, 'ledgers', 'dep2', 'books.db')
    stop_server()
    os.remove(dep2_path)
    start_server()
    st, j, _h = req('GET', '/api/reports/summary', cookie=lid + '; ' + ck_dep2)
    check('fix(DATA-07)', '账套库缺失返回 503', st == 503, (st, j))
    st, j, _h = req('POST', '/api/ledgers/select', {'code': 'main'}, cookie=admin)

    # ============ K. 收尾 ============
    st, _j, _h = req('POST', '/api/auth/logout', {}, cookie=admin)
    check_eq('auth', '登出', st, 200)


def write_report():
    passed = sum(1 for r in RESULTS if r[2])
    total = len(RESULTS)
    lines = [f'# BooksLite 部署验收测试报告', '',
             f'- 时间：{time.strftime("%Y-%m-%d %H:%M:%S")}',
             f'- 数据目录：`{DATA}`（全新空库，--no-demo）',
             f'- 端口：{PORT}；Python：{PY}',
             f'- 结果：**{passed}/{total} 通过**', '',
             '| # | 范围 | 检查项 | 结果 | 详情 |', '|---|---|---|---|---|']
    for i, (scope, name, ok, detail) in enumerate(RESULTS, 1):
        d = detail.replace('|', '\\|')[:160]
        lines.append(f'| {i} | {scope} | {name} | {"PASS" if ok else "FAIL"} | {d} |')
    fails = [r for r in RESULTS if not r[2]]
    lines += ['', '## 失败项', '']
    if fails:
        for scope, name, ok, detail in fails:
            lines.append(f'- **[{scope}] {name}**：{detail[:300]}')
    else:
        lines.append('无。')
    lines += ['', '## 说明', '',
              '- 本测试在**真实服务进程**（server.py，多账套模式，干净 --no-demo 数据目录）上执行，'
              '涵盖部署冒烟、认证权限、业务链路、报表数字、多账套、备份恢复、TOTP、导入导出与安全修复项。',
              '- 每个 PASS 均来自实际 HTTP 请求/数据库/备份文件检查，失败项已附实际返回值。']
    out = os.path.join(ROOT, 'deploy-test-report.md')
    with open(out, 'w', encoding='utf-8') as f:
        f.write('\n'.join(lines) + '\n')
    print(f'\n部署验收：{passed}/{total} 通过；报告：{out}')


if __name__ == '__main__':
    sys.exit(main())


