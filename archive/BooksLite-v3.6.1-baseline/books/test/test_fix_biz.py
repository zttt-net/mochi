#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""业务/报表修复回归测试（BooksLite v3.4 修复批次 · biz-fixer）。

覆盖：
  BIZ-01 资金余额方向（演示库账户 1 = 506,360.00，不允许把付款/转出当流入）
  BIZ-02 流入/流出/净额方向（收款1000/付款300/转账500/其他支出-200 → 1000/500/500）
  BIZ-03 截止日口径（余额按 as_of 截断核销与流水；逾期用 as_of）
  BIZ-05 跨往来单位核销/发票关联被拒
  BIZ-06 幽灵币种被拒（不存在/停用）
  BIZ-07 核销超额（0.01 也拒绝；仅 ≤0.0001 容差按结清）
  BIZ-08 跨币种结算汇率偏离需确认 + 汇兑损益入 summary/pnl
  BIZ-09 close_doc 规则 + reopen_doc
  BIZ-11 开票情况表行集合/列口径/覆盖率上限
  BIZ-27 报表起止日期顺序校验
  DATA-01 报表缓存按账套隔离
  DATA-04 settled_base 用单据汇率
  DATA-15/BIZ-26 报表缺汇率抛错
  FE-06 doc_dict.amount_orig_raw（4 位小数字符串）

运行：python tools/run_tests.py test_fix_biz -v
"""
import os
import shutil
import sys
import tempfile
import unittest

TMP_DIR = tempfile.mkdtemp(prefix='books_fix_biz_')
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import core        # noqa: E402
import auth        # noqa: E402
import db          # noqa: E402
import reports     # noqa: E402
import services    # noqa: E402


def tearDownModule():
    shutil.rmtree(TMP_DIR, ignore_errors=True)


class BizBase(unittest.TestCase):
    """每个用例一个独立账套库，避免相互污染（报表缓存也按库路径隔离）。"""

    demo = False

    def setUp(self):
        self.path = os.path.join(TMP_DIR, f'{self.__class__.__name__}-{self._testMethodName}.db')
        if os.path.exists(self.path):
            os.remove(self.path)
        db.set_current(self.path)
        db.init_db(demo=self.demo, create_admin=False)
        reports.invalidate()
        self.conn = db.connect(self.path)

    def tearDown(self):
        reports.invalidate()
        self.conn.close()
        db.set_current(None)

    # ------------------------------------------------------------ 构造工具
    def _seed_min(self, partner_names=('客户甲', '客户乙')):
        """最小可测数据：往来单位 + 本币/美元账户 + USD 汇率 7.0。"""
        c = self.conn
        pids = {}
        for i, name in enumerate(partner_names, 1):
            code = f'P{i}'
            c.execute("INSERT INTO partner(code,name,partner_type,default_currency,"
                      "default_credit_days) VALUES(?,?,'CUSTOMER','CNY',30)", (code, name))
            pids[code] = c.execute("SELECT id FROM partner WHERE code=?", (code,)).fetchone()['id']
        for name, ccy in (('基本户', 'CNY'), ('美元户', 'USD')):
            c.execute("INSERT INTO account(name,account_type,currency_code,opening_balance) "
                      "VALUES(?,'BANK',?,0)", (name, ccy))
        acc = {r['currency_code']: r['id']
               for r in c.execute("SELECT id,currency_code FROM account")}
        c.execute("INSERT INTO exchange_rate(currency_code,rate_date,rate) "
                  "VALUES('USD','2026-01-01',?)", (7 * core.RATE_SCALE,))
        return pids, acc

    def _doc(self, partner_id=1, amount='1000', ccy='CNY', doc_date='2026-10-05',
             rate=None, due=None, direction='AR', confirm=True, actor=None):
        data = {'direction': direction, 'partner_id': partner_id, 'doc_date': doc_date,
                'currency_code': ccy, 'amount_orig': amount}
        if rate is not None:
            data['rate'] = rate
        if due:
            data['due_date'] = due
        did = services.create_doc(self.conn, data, user=actor)
        if confirm:
            services.confirm_doc(self.conn, did, user=actor)
        return did

    def _txn(self, txn_type='RECEIPT', account_id=1, amount='1000', ccy='CNY',
             partner_id=1, date=None, to_account_id=None, allocations=None, rate=None):
        data = {'txn_type': txn_type, 'account_id': account_id,
                'txn_date': date or core.today(), 'currency_code': ccy,
                'amount_orig': amount}
        if partner_id is not None:
            data['partner_id'] = partner_id
        if to_account_id:
            data['to_account_id'] = to_account_id
        if allocations:
            data['allocations'] = allocations
        if rate is not None:
            data['rate'] = rate
        # v3.5.10 起收付款校验往来单位类型；本套件关注资金方向，允许跨类型
        return services.create_txn(self.conn, data, allow_cross_type=True)

    def _doc_row(self, doc_id):
        return self.conn.execute("SELECT * FROM ar_ap_doc WHERE id=?", (doc_id,)).fetchone()

    def _allocs(self, txn_id):
        return self.conn.execute("SELECT * FROM allocation WHERE txn_id=?",
                                 (txn_id,)).fetchall()

    def _row(self, report, name):
        return next(r for r in report['rows'] if r['name'] == name)

    def _totals(self, report):
        return {t['label']: t['value'] for t in report['totals']}


# ================================================================ 黄金数据集：演示库
class TestDemoGolden(BizBase):
    """黄金数据集：演示库数字必须与审计基准一致（BIZ-01/02）。"""

    demo = True

    def test_account1_balance_is_506360(self):
        """账户 1「招商银行·基本户」正确余额 506,360.00（修复前误为 526,360.00）。"""
        s = reports.summary(self.conn)
        acc1 = next(a for a in s['cash']['accounts'] if a['id'] == 1)
        self.assertEqual(acc1['balance'], '506360.00')
        self.assertEqual(acc1['balance_base'], '506360.00')

        # 库内整数单位核验：506,360.00 元 = 5,063,600,000（万分之一单位）
        units = self.conn.execute(
            "SELECT o.opening_balance + COALESCE(("
            "  SELECT SUM(CASE WHEN txn_type='RECEIPT' THEN amount_orig "
            "                  WHEN txn_type IN ('PAYMENT','TRANSFER') THEN -amount_orig "
            "                  ELSE amount_orig END) "
            "  FROM cash_txn WHERE status='CONFIRMED' AND account_id=1),0) v "
            "FROM account o WHERE o.id=1").fetchone()['v']
        self.assertEqual(units, 506360 * core.SCALE)

    def test_cny_account_total(self):
        """CNY 账户合计 = 506,360 + 62,000 + 3,000 + 8,600 = 579,960.00。"""
        s = reports.summary(self.conn)
        cny = sum(core.parse_amount(a['balance']) for a in s['cash']['accounts']
                  if a['currency'] == 'CNY')
        self.assertEqual(cny, 579960 * core.SCALE)

    def test_cash_total_reconciles_across_reports(self):
        """summary.cash.total == 余额表现金 == 现金流量表期初资金（BIZ-01/BIZ-03）。"""
        s = reports.summary(self.conn)
        # 5 个演示账户：506,360(CNY) + 62,000(CNY) + 20,000USD×7.2250 + 3,000 + 8,600
        self.assertEqual(s['cash']['total'], '724460.00')

        b = reports.balance_report(self.conn, core.today())
        self.assertEqual(self._row(b, '现金及存款')['amount'], s['cash']['total'])

        month_start = core.today()[:8] + '01'
        cf = reports.cashflow_report(self.conn, month_start, core.today())
        self.assertEqual(self._totals(cf)['期初资金'], s['cash']['total'])


class TestCashDirection(BizBase):
    """BIZ-01/BIZ-02：收款/+ 付款/- 转账两侧/其他收支按符号，流出取正数。"""

    demo = True

    def test_month_flow_direction_and_account_deltas(self):
        today = core.today()
        self._txn('RECEIPT', account_id=1, amount='1000', partner_id=1, date=today)
        self._txn('PAYMENT', account_id=1, amount='300', partner_id=1, date=today)
        self._txn('TRANSFER', account_id=1, amount='500', to_account_id=2, date=today)
        self._txn('OTHER', account_id=1, amount='-200', partner_id=None, date=today,
                  allocations=None)
        reports.invalidate()

        s = reports.summary(self.conn)
        # 收款1000 / (付款300 + 其他支出200)=500 流出 / 净额 500；转账 500 不计入流入流出
        self.assertEqual(s['month']['inflow'], '1000.00')
        self.assertEqual(s['month']['outflow'], '500.00')
        self.assertEqual(s['month']['net'], '500.00')

        accs = {a['id']: a for a in s['cash']['accounts']}
        # 1000−300−500−200 = 0：账户 1 余额保持 506,360.00
        self.assertEqual(accs[1]['balance'], '506360.00')
        # 转账转入账户 2：62,000 + 500
        self.assertEqual(accs[2]['balance'], '62500.00')

        cf = reports.cashflow_report(self.conn, today[:8] + '01', today)
        row = next(r for r in cf['rows'] if r['month'] == today[:7])
        self.assertEqual((row['inflow'], row['outflow'], row['net']),
                         ('1000.00', '500.00', '500.00'))
        self.assertEqual(row['balance'], '724960.00')      # 期末资金 = 724,460 + 500 净流入

        # 旧版 /api/reports/cashflow 同源修复
        monthly = next(d for d in reports.cashflow(self.conn)['data']
                       if d['month'] == today[:7])
        self.assertEqual((monthly['inflow'], monthly['outflow'], monthly['net']),
                         ('1000.00', '500.00', '500.00'))

        # 币种报表流出为正（演示库 CNY 原 293,600/72,240，各 +1000/+500）
        cny = {x['code']: x for x in reports.currency(self.conn)}['CNY']
        self.assertEqual(cny['in_base'], '294600.00')
        self.assertEqual(cny['out_base'], '72740.00')
        self.assertEqual(cny['in_orig'], '294600.00')
        self.assertEqual(cny['out_orig'], '72740.00')


# ================================================================ BIZ-03 截止日
class TestAsOfBalance(BizBase):
    """历史截止日余额表：不含期后核销与期后流水；逾期用 as_of。"""

    def test_historical_balance_excludes_later_settlement_and_txn(self):
        pids, acc = self._seed_min()
        pid = pids['P1']
        did = self._doc(partner_id=pid, amount='3000', doc_date='2026-10-01',
                        due='2026-10-15')

        b = reports.balance_report(self.conn, '2026-10-10')
        self.assertEqual(self._row(b, '应收账款')['amount'], '3000.00')
        self.assertEqual(self._row(b, '其中：已逾期')['amount'], '0.00')   # 未到期
        self.assertEqual(self._row(b, '现金及存款')['amount'], '0.00')

        # 11-20 才收款核销（期后事项）
        self._txn('RECEIPT', account_id=acc['CNY'], amount='3000', partner_id=pid,
                  date='2026-11-20',
                  allocations=[{'doc_id': did, 'amount': 'all'}])

        # as_of=10-10 / 10-31：该单据仍为未结，现金不含 11-20 收款
        b = reports.balance_report(self.conn, '2026-10-10')
        self.assertEqual(self._row(b, '应收账款')['amount'], '3000.00')
        self.assertEqual(self._row(b, '现金及存款')['amount'], '0.00')

        b = reports.balance_report(self.conn, '2026-10-31')
        self.assertEqual(self._row(b, '应收账款')['amount'], '3000.00')
        self.assertEqual(self._row(b, '其中：已逾期')['amount'], '3000.00')  # 10-15 到期，用 as_of
        self.assertEqual(self._row(b, '现金及存款')['amount'], '0.00')

        # as_of=11-30：核销与收款生效
        b = reports.balance_report(self.conn, '2026-11-30')
        self.assertEqual(self._row(b, '应收账款')['amount'], '0.00')
        self.assertEqual(self._row(b, '现金及存款')['amount'], '3000.00')
        self.assertEqual(self._row(b, '其中：已逾期')['amount'], '0.00')

        # 现金流量表期初同样按 start 截断
        cf = reports.cashflow_report(self.conn, '2026-10-01', '2026-10-31')
        self.assertEqual(self._totals(cf)['期初资金'], '0.00')
        self.assertEqual(self._totals(cf)['期末资金'], '0.00')
        self.assertEqual(cf['rows'], [])
        cf = reports.cashflow_report(self.conn, '2026-11-01', '2026-11-30')
        self.assertEqual(self._totals(cf)['期初资金'], '0.00')
        self.assertEqual(self._totals(cf)['期末资金'], '3000.00')
        self.assertEqual(cf['rows'][0]['inflow'], '3000.00')


# ================================================================ BIZ-05/06/07/08
class TestAllocationRules(BizBase):
    def test_cross_partner_allocation_rejected(self):
        pids, acc = self._seed_min()
        p1, p2 = pids['P1'], pids['P2']
        did = self._doc(partner_id=p1, amount='1000')
        tid = self._txn('RECEIPT', account_id=acc['CNY'], amount='1000', partner_id=p2)
        with self.assertRaises(core.InputError):
            services.allocate(self.conn, tid, did, '1000')
        self.assertEqual(len(self._allocs(tid)), 0, '跨客户核销不得落库')

        # 发票与单据往来单位不一致同样拒绝
        inv = services.create_invoice(self.conn, {
            'invoice_no': 'INV-BIZ05', 'invoice_type': 'OUTPUT', 'partner_id': p2,
            'invoice_date': '2026-10-06', 'currency_code': 'CNY', 'amount_orig': '1000'})
        with self.assertRaises(core.InputError):
            services.link_invoice(self.conn, inv, did, '1000')

        # 往来单位为空（预收/预付）允许核销
        tid2 = self._txn('RECEIPT', account_id=acc['CNY'], amount='1000', partner_id=None)
        services.allocate(self.conn, tid2, did, '500')
        self.assertEqual(len(self._allocs(tid2)), 1)

    def test_ghost_currency_rejected(self):
        pids, acc = self._seed_min()
        pid = pids['P1']
        base = {'direction': 'AR', 'partner_id': pid, 'doc_date': '2026-10-05',
                'currency_code': 'ZZZ', 'amount_orig': '100', 'rate': '1.0'}
        with self.assertRaises(core.InputError):
            services.create_doc(self.conn, dict(base))
        with self.assertRaises(core.InputError):
            services.create_txn(self.conn, {
                'txn_type': 'RECEIPT', 'partner_id': pid, 'account_id': acc['CNY'],
                'txn_date': '2026-10-06', 'currency_code': 'ZZZ', 'amount_orig': '100',
                'rate': '1.0'})
        with self.assertRaises(core.InputError):
            services.create_invoice(self.conn, {
                'invoice_no': 'INV-ZZZ', 'invoice_type': 'OUTPUT', 'partner_id': pid,
                'invoice_date': '2026-10-06', 'currency_code': 'ZZZ',
                'amount_orig': '100', 'rate': '1.0'})
        self.assertEqual(
            self.conn.execute("SELECT COUNT(*) c FROM ar_ap_doc").fetchone()['c'], 0)

        # 停用币种同样不能录单
        self.conn.execute("UPDATE currency SET is_active=0 WHERE code='USD'")
        try:
            with self.assertRaises(core.InputError):
                services.create_doc(self.conn, {'direction': 'AR', 'partner_id': pid,
                                                'doc_date': '2026-10-05',
                                                'currency_code': 'USD',
                                                'amount_orig': '100', 'rate': '7.0'})
        finally:
            self.conn.execute("UPDATE currency SET is_active=1 WHERE code='USD'")

    def test_over_allocation_no_eps_tolerance(self):
        pids, acc = self._seed_min()
        pid = pids['P1']
        did = self._doc(partner_id=pid, amount='100')
        tid = self._txn('RECEIPT', account_id=acc['CNY'], amount='200', partner_id=pid)

        # 0.01 超额也必须拒绝（旧版 EPS=0.01 容差会放行，产生负未结）
        with self.assertRaises(core.InputError):
            services.allocate(self.conn, tid, did, '100.01')
        self.assertEqual(len(self._allocs(tid)), 0)
        row = self._doc_row(did)
        self.assertEqual(row['settled_orig'], 0)

        # 差额 ≤1 unit（0.0001）按结清处理：钳到未结额，不产生负数
        services.allocate(self.conn, tid, did, '100.0001')
        row = self._doc_row(did)
        self.assertEqual(row['settled_orig'], row['amount_orig'])
        self.assertEqual(row['doc_status'], 'SETTLED')
        d = services.doc_dict(self.conn.execute(
            services.DOC_SQL + " WHERE d.id=?", (did,)).fetchone())
        self.assertEqual(d['outstanding_orig'], '0.00')

        # 收付款单侧超额同样拒绝
        did2 = self._doc(partner_id=pid, amount='1000')
        tid2 = self._txn('RECEIPT', account_id=acc['CNY'], amount='500', partner_id=pid)
        with self.assertRaises(core.InputError):
            services.allocate(self.conn, tid2, did2, '500.01')

    def test_partial_cent_does_not_mark_doc_or_invoice_full(self):
        """0.01 的未结/未开票差额不能被 EPS 误判为结清或全额开票。"""
        pids, acc = self._seed_min()
        pid = pids['P1']
        did = self._doc(partner_id=pid, amount='100')
        tid = self._txn('RECEIPT', account_id=acc['CNY'], amount='99.99', partner_id=pid)
        services.allocate(self.conn, tid, did, '99.99')

        row = self._doc_row(did)
        self.assertEqual(row['settled_orig'], 999900)
        self.assertEqual(row['doc_status'], 'PARTIAL_SETTLED')
        d = services.doc_dict(self.conn.execute(
            services.DOC_SQL + " WHERE d.id=?", (did,)).fetchone())
        self.assertEqual(d['outstanding_orig'], '0.01')

        inv = services.create_invoice(self.conn, {
            'invoice_no': 'INV-PARTIAL-CENT', 'invoice_type': 'OUTPUT', 'partner_id': pid,
            'invoice_date': '2026-10-06', 'currency_code': 'CNY', 'amount_orig': '100',
            'links': [{'doc_id': did, 'amount': '99.99'}]})
        self.assertEqual(self._doc_row(did)['invoice_status'], 'PARTIAL')
        inv_row = self.conn.execute(
            "SELECT amount_orig FROM invoice WHERE id=?", (inv,)).fetchone()
        self.assertEqual(inv_row['amount_orig'], 1000000)

    def test_cross_currency_fx_deviation_requires_confirm(self):
        pids, acc = self._seed_min()
        pid = pids['P1']
        # USD 单据 1000 @7.0（本位币 7000）
        did = self._doc(partner_id=pid, amount='1000', ccy='USD', rate='7.0')
        # 只用 100 CNY 核销 1000 USD → 隐含汇率 0.1，偏离 98.6%
        tid = self._txn('RECEIPT', account_id=acc['CNY'], amount='100', partner_id=pid)
        with self.assertRaises(core.InputError) as ctx:
            services.allocate(self.conn, tid, did, '1000', '100')
        self.assertIn('汇率偏离较大', str(ctx.exception))
        self.assertEqual(len(self._allocs(tid)), 0)

        # 显式确认后允许，汇兑差额 = 100 − 7000 = −6900.00
        services.allocate(self.conn, tid, did, '1000', '100', confirm_fx=True)
        alloc = self._allocs(tid)[0]
        self.assertEqual(core.fmt_amount(alloc['fx_diff_base']), '-6900.00')
        row = self._doc_row(did)
        self.assertEqual(row['doc_status'], 'SETTLED')
        self.assertEqual(row['settled_base'], row['amount_base'])

        # 偏离在 30% 内的正常跨币种结算不打扰用户
        did2 = self._doc(partner_id=pid, amount='1000', ccy='USD', rate='7.0')
        tid2 = self._txn('RECEIPT', account_id=acc['CNY'], amount='6900', partner_id=pid)
        services.allocate(self.conn, tid2, did2, '1000', '6900')
        self.assertEqual(core.fmt_amount(self._allocs(tid2)[0]['fx_diff_base']), '-100.00')


# ================================================================ BIZ-09 关闭/重开
class TestCloseReopen(BizBase):
    def test_close_requires_reason_and_no_invoice(self):
        pids, acc = self._seed_min()
        pid = pids['P1']
        did = self._doc(partner_id=pid, amount='1000')

        with self.assertRaises(core.InputError):
            services.close_doc(self.conn, did)                  # 原因不能为空
        with self.assertRaises(core.InputError):
            services.close_doc(self.conn, did, '   ')

        services.close_doc(self.conn, did, '对方失联，坏账核销')
        row = self._doc_row(did)
        self.assertEqual(row['doc_status'], 'CLOSED')
        # 关闭后不进应收余额
        b = reports.balance_report(self.conn, core.today())
        self.assertEqual(self._row(b, '应收账款')['amount'], '0.00')

        # 已开票单据不能关闭，必须先红冲
        did2 = self._doc(partner_id=pid, amount='1000')
        services.create_invoice(self.conn, {
            'invoice_no': 'INV-CLOSE', 'invoice_type': 'OUTPUT', 'partner_id': pid,
            'invoice_date': '2026-10-06', 'currency_code': 'CNY', 'amount_orig': '1000',
            'links': [{'doc_id': did2, 'amount': '1000'}]})
        with self.assertRaises(core.InputError):
            services.close_doc(self.conn, did2, '原因')

        # 已结清/草稿单据不能关闭
        did3 = self._doc(partner_id=pid, amount='100')
        services.create_txn(self.conn, {
            'txn_type': 'RECEIPT', 'partner_id': pid, 'account_id': acc['CNY'],
            'txn_date': '2026-10-06', 'currency_code': 'CNY', 'amount_orig': '100',
            'allocations': [{'doc_id': did3, 'amount': 'all'}]})
        with self.assertRaises(core.InputError):
            services.close_doc(self.conn, did3, '原因')

    def test_reopen_doc_restores_status(self):
        pids, acc = self._seed_min()
        pid = pids['P1']
        did = self._doc(partner_id=pid, amount='1000')
        services.close_doc(self.conn, did, '误关闭测试')

        status = services.reopen_doc(self.conn, did, '管理员', '误操作恢复')
        self.assertEqual(status, 'CONFIRMED')
        self.assertEqual(self._doc_row(did)['doc_status'], 'CONFIRMED')
        # 重开后回到应收余额
        b = reports.balance_report(self.conn, core.today())
        self.assertEqual(self._row(b, '应收账款')['amount'], '1000.00')

        with self.assertRaises(core.InputError):
            services.reopen_doc(self.conn, did, '管理员')        # 非 CLOSED 不能重开

        # 部分核销后关闭 → 重开回到 PARTIAL_SETTLED（状态与 settled 一致）
        did2 = self._doc(partner_id=pid, amount='1000')
        services.create_txn(self.conn, {
            'txn_type': 'RECEIPT', 'partner_id': pid, 'account_id': acc['CNY'],
            'txn_date': '2026-10-06', 'currency_code': 'CNY', 'amount_orig': '400',
            'allocations': [{'doc_id': did2, 'amount': '400'}]})
        self.assertEqual(self._doc_row(did2)['doc_status'], 'PARTIAL_SETTLED')
        services.close_doc(self.conn, did2, '争议挂起')
        # 与 server.py 路由调用形态一致：reopen_doc(conn, doc_id, reason=...)
        self.assertEqual(services.reopen_doc(self.conn, did2, reason='误关闭恢复'),
                         'PARTIAL_SETTLED')
        self.assertEqual(self._doc_row(did2)['doc_status'], 'PARTIAL_SETTLED')


class TestPeriodLock(BizBase):
    def test_period_lock_covers_confirm_unconfirm_and_linked_invoice_void(self):
        pids, _ = self._seed_min()
        pid = pids['P1']

        draft = self._doc(partner_id=pid, amount='100', doc_date='2026-10-05', confirm=False)
        services.lock_period(self.conn, '2026-10', 'admin', '月报完成')
        with self.assertRaises(core.InputError):
            services.confirm_doc(self.conn, draft)
        self.assertEqual(self._doc_row(draft)['doc_status'], 'DRAFT')

        confirmed = self._doc(partner_id=pid, amount='100', doc_date='2026-11-05')
        services.lock_period(self.conn, '2026-11', 'admin', '月报完成')
        with self.assertRaises(core.InputError):
            services.unconfirm_doc(self.conn, confirmed)
        self.assertEqual(self._doc_row(confirmed)['doc_status'], 'CONFIRMED')

        linked_doc = self._doc(partner_id=pid, amount='100', doc_date='2026-12-05')
        inv = services.create_invoice(self.conn, {
            'invoice_no': 'INV-LINKED-LOCK', 'invoice_type': 'OUTPUT', 'partner_id': pid,
            'invoice_date': '2026-12-06', 'currency_code': 'CNY',
            'amount_orig': '100', 'links': [{'doc_id': linked_doc, 'amount': '100'}]})
        services.lock_period(self.conn, '2026-12', 'admin', '月报完成')
        with self.assertRaises(core.InputError):
            services.void_invoice(self.conn, inv)
        self.assertEqual(
            self.conn.execute("SELECT status FROM invoice WHERE id=?", (inv,)).fetchone()['status'],
            'VALID')
        self.assertEqual(self._doc_row(linked_doc)['invoice_status'], 'FULL')


class TestSeparationOfDuties(BizBase):
    def test_sod_uses_user_id_even_when_display_names_match(self):
        pids, _ = self._seed_min()
        clerk_id = auth.create_user(
            self.conn, 'clerk-a', '同名用户', 'Clerk1234', 'CLERK')
        approver_id = auth.create_user(
            self.conn, 'approver-b', '同名用户', 'Approver1234', 'APPROVER')
        self.conn.execute(
            "INSERT OR REPLACE INTO sys_config(key,value) VALUES('sod_enforce','1')")
        clerk = {'id': clerk_id, 'login': 'clerk-a', 'name': '同名用户'}
        approver = {'id': approver_id, 'login': 'approver-b', 'name': '同名用户'}

        did = self._doc(partner_id=pids['P1'], amount='100', confirm=False, actor=clerk)
        row = self._doc_row(did)
        self.assertEqual(row['creator_user_id'], clerk_id)
        with self.assertRaises(core.InputError):
            services.confirm_doc(self.conn, did, user=clerk)
        services.confirm_doc(self.conn, did, user=approver)
        self.assertEqual(self._doc_row(did)['doc_status'], 'CONFIRMED')


# ================================================================ DATA-04 汇率口径
class TestSettledBaseDocRate(BizBase):
    def test_settled_base_uses_doc_rate(self):
        pids, acc = self._seed_min()
        pid = pids['P1']
        # USD 单据 1000 @7.0 → amount_base 7000.00
        did = self._doc(partner_id=pid, amount='1000', ccy='USD', rate='7.0')
        # 实际按 7.1 收款（USD 账户），汇兑差额 +100.00 留在 allocation
        self._txn('RECEIPT', account_id=acc['USD'], amount='1000', ccy='USD',
                  partner_id=pid, rate='7.1',
                  allocations=[{'doc_id': did, 'amount': 'all'}])

        row = self._doc_row(did)
        self.assertEqual(row['doc_status'], 'SETTLED')
        # settled_base 必须用单据汇率 7.0 折算，不能是收付款汇率 7.1
        self.assertEqual(row['settled_base'], 7000 * core.SCALE)
        self.assertEqual(row['amount_base'], 7000 * core.SCALE)
        d = services.doc_dict(self.conn.execute(
            services.DOC_SQL + " WHERE d.id=?", (did,)).fetchone())
        self.assertEqual(d['outstanding_base'], '0.00')
        self.assertFalse(d['outstanding_base'].startswith('-'), '未结本位币不能为负')

        alloc = self.conn.execute("SELECT * FROM allocation WHERE doc_id=?",
                                  (did,)).fetchone()
        self.assertEqual(core.fmt_amount(alloc['fx_diff_base']), '100.00')
        # 汇兑差额不进报表收支，但 summary/pnl 单列
        self.assertEqual(row['settled_orig'], row['amount_orig'])


# ================================================================ BIZ-08 汇兑入报表
class TestFxDiffReports(BizBase):
    demo = True

    def test_fx_diff_in_summary_and_pnl(self):
        today = core.today()
        pid = 2                                # 演示库：Northwind Studio LLC（USD）
        did = self._doc(partner_id=pid, amount='1000', ccy='USD', rate='7.0',
                        doc_date=today)
        self._txn('RECEIPT', account_id=3, amount='1000', ccy='USD', partner_id=pid,
                  rate='7.1', date=today,
                  allocations=[{'doc_id': did, 'amount': 'all'}])
        reports.invalidate()

        alloc = self.conn.execute("SELECT * FROM allocation WHERE doc_id=?",
                                  (did,)).fetchone()
        self.assertEqual(core.fmt_amount(alloc['fx_diff_base']), '100.00')

        s = reports.summary(self.conn)
        self.assertEqual(s['fx_diff']['amount'], '100.00')
        # 原有键没有被破坏
        for key in ('base', 'ar', 'ap', 'cash', 'month', 'pending_invoice', 'unallocated'):
            self.assertIn(key, s)

        p = reports.pnl_report(self.conn, today[:8] + '01', today)
        fx_row = self._row(p, '汇兑损益')
        self.assertEqual(fx_row['amount'], '100.00')
        self.assertEqual(fx_row['direction'], '汇兑')
        totals = self._totals(p)
        self.assertEqual(totals['汇兑损益（不计入收支）'], '100.00')
        # 汇兑损益不混入收入/支出/净额
        self.assertEqual(totals['净额'],
                         core.fmt_amount(core.parse_amount(totals['收入合计'])
                                         - core.parse_amount(totals['支出合计'])))


# ================================================================ BIZ-11 开票表
class TestInvoiceReport(BizBase):
    def test_rows_columns_and_coverage_cap(self):
        pids, acc = self._seed_min(('甲', '乙', '丙', '丁'))
        p1, p2, p3, p4 = pids['P1'], pids['P2'], pids['P3'], pids['P4']

        # 甲：有应收单、无发票 → 未开票 1000
        self._doc(partner_id=p1, amount='1000', doc_date='2026-12-05')
        # 乙：单据 1200，发票 1300（关联 1200）→ 覆盖率应截到 100%
        did2 = self._doc(partner_id=p2, amount='1200', doc_date='2026-12-06')
        services.create_invoice(self.conn, {
            'invoice_no': 'INV-BIZ11-2', 'invoice_type': 'OUTPUT', 'partner_id': p2,
            'invoice_date': '2026-12-07', 'currency_code': 'CNY', 'amount_orig': '1300',
            'links': [{'doc_id': did2, 'amount': '1200'}]})
        # 丙：只有发票、没有应收单 → 行不能漏（修复前行只从单据生成）
        services.create_invoice(self.conn, {
            'invoice_no': 'INV-BIZ11-3', 'invoice_type': 'OUTPUT', 'partner_id': p3,
            'invoice_date': '2026-12-08', 'currency_code': 'CNY', 'amount_orig': '500'})
        # 丁：单据 800 已收款 300 未开票 → pending 参考列 300
        did4 = self._doc(partner_id=p4, amount='800', doc_date='2026-12-09')
        self._txn('RECEIPT', account_id=acc['CNY'], amount='300', partner_id=p4,
                  date='2026-12-10',
                  allocations=[{'doc_id': did4, 'amount': '300'}])

        rep = reports.invoice_report(self.conn, '2026-12-01', '2026-12-31')
        rows = {r['name']: r for r in rep['rows']}
        self.assertEqual(set(rows), {'甲', '乙', '丙', '丁'})    # 四行，含"有票无单"的丙

        self.assertEqual(rows['甲']['invoiced'], '0.00')
        self.assertEqual(rows['甲']['uninvoiced'], '1000.00')
        self.assertEqual(rows['丙']['invoiced'], '500.00')
        self.assertEqual(rows['丙']['uninvoiced'], '0.00')
        self.assertEqual(rows['丙']['coverage'], '—')           # 无期间单据，覆盖率无定义
        self.assertEqual(rows['乙']['coverage'], '100.0%')      # 1300/1200 截到 100%
        self.assertEqual(rows['丁']['pending'], '300.00')
        self.assertEqual(rows['丁']['uninvoiced'], '800.00')

        totals = self._totals(rep)
        self.assertEqual(totals['已开票'], '1800.00')           # 1300 + 500
        self.assertEqual(totals['未开票'], '1800.00')           # 1000 + 0 + 800
        self.assertEqual(totals['已收款未开票（参考）'], '300.00')
        self.assertEqual(totals['期间单据总额'], '3000.00')
        # 列 key 保持兼容
        keys = {c['key'] for c in rep['columns']}
        self.assertEqual(keys, {'name', 'invoiced', 'uninvoiced', 'pending', 'coverage'})


# ================================================================ DATA-01 缓存
class TestCachePerLedger(BizBase):
    demo = True

    def test_cache_keyed_by_ledger_path(self):
        a_path = self.path
        a_sum = reports.summary(self.conn)
        self.assertIn((a_path, 'summary'), reports._CACHE)

        # 第二个账套（空库）
        b_path = os.path.join(TMP_DIR, 'cache-ledger-b', 'books.db')
        os.makedirs(os.path.dirname(b_path), exist_ok=True)
        db.set_current(b_path)
        db.init_db(demo=False, create_admin=False)
        conn_b = db.connect(b_path)
        try:
            b_sum = reports.summary(conn_b)
            self.assertIn((a_path, 'summary'), reports._CACHE)
            self.assertIn((b_path, 'summary'), reports._CACHE)
            # 账套隔离：空账套不能看到演示账套的应收/资金
            self.assertEqual(b_sum['ar']['total'], '0.00')
            self.assertEqual(b_sum['cash']['total'], '0.00')
            self.assertEqual(a_sum['cash']['total'], '724460.00')

            # invalidate(path) 只清该账套
            reports.invalidate(b_path)
            self.assertNotIn((b_path, 'summary'), reports._CACHE)
            self.assertIn((a_path, 'summary'), reports._CACHE)

            # 再查空账套，不会命中 A 的缓存
            self.assertEqual(reports.summary(conn_b)['ar']['total'], '0.00')

            reports.invalidate()
            self.assertEqual(reports._CACHE, {})
        finally:
            conn_b.close()
            db.set_current(a_path)


# ================================================================ DATA-15 缺汇率
class TestMissingRate(BizBase):
    def test_reports_warn_when_rate_missing(self):
        """缺汇率不再让报表整页报错，改为 warnings 点名（体验修复）。"""
        self._seed_min()
        self.conn.execute("INSERT INTO currency(code,name,symbol,decimal_places) "
                          "VALUES('GBP','英镑','£',2)")
        self.conn.execute("INSERT INTO account(name,account_type,currency_code,opening_balance)"
                          " VALUES('英镑户','BANK','GBP',1000000)")
        reports.invalidate()

        s = reports.summary(self.conn)
        self.assertTrue(any('GBP' in w for w in s['warnings']), s['warnings'])
        b = reports.balance_report(self.conn, core.today())
        self.assertTrue(any('GBP' in w for w in b['warnings']), b['warnings'])
        c = reports.cashflow_report(self.conn, '2026-01-01', '2026-01-31')
        self.assertTrue(any('GBP' in w for w in c['warnings']), c['warnings'])


# ================================================================ BIZ-27 / FE-06
class TestPeriodAndDocDict(BizBase):
    def test_period_rejects_reversed_range(self):
        self._seed_min()
        with self.assertRaisesRegex(core.InputError, '开始日期'):
            reports._period('2026-12-31', '2026-01-01')
        with self.assertRaisesRegex(core.InputError, '开始日期'):
            reports.financial(self.conn, 'pnl', '2026-12-31', '2026-01-01')
        with self.assertRaisesRegex(core.InputError, '开始日期'):
            reports.financial(self.conn, 'invoice', '2026-12-31', '2026-01-01')
        with self.assertRaises(core.InputError):
            reports.pnl(self.conn, '2026-12-31', '2026-01-01')
        self.assertEqual(reports._period('2026-01-01', '2026-01-01')['days'], 1)

    def test_doc_dict_amount_orig_raw(self):
        pids, _ = self._seed_min()
        pid = pids['P1']
        did = self._doc(partner_id=pid, amount='1234.5678')
        d = services.doc_dict(self.conn.execute(
            services.DOC_SQL + " WHERE d.id=?", (did,)).fetchone())
        self.assertIn('amount_orig_raw', d)
        self.assertEqual(d['amount_orig_raw'], '1234.5678')     # 4 位，供编辑回填
        self.assertEqual(d['amount_orig'], '1234.57')           # 展示字段保持 2 位

        did2 = self._doc(partner_id=pid, amount='100')
        d2 = services.doc_dict(self.conn.execute(
            services.DOC_SQL + " WHERE d.id=?", (did2,)).fetchone())
        self.assertEqual(d2['amount_orig_raw'], '100.0000')


if __name__ == '__main__':
    unittest.main(verbosity=2)
