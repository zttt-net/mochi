#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""修复回归：导入导出 / 提醒（BIZ-04、BIZ-12~25）。

运行： python tools/run_tests.py test_fix_io -v
"""
import datetime
import io
import os
import shutil
import sys
import tempfile
import unittest

BOOKS = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, BOOKS)

import bank            # noqa: E402
import core            # noqa: E402
import db              # noqa: E402
import exports         # noqa: E402
import reminders       # noqa: E402
import services        # noqa: E402
import taxinv          # noqa: E402
import xlsx            # noqa: E402
from openpyxl import load_workbook  # noqa: E402

TMP = tempfile.mkdtemp(prefix='books_fix_io_')
DB_PATH = os.path.join(TMP, 'io.db')
_SAVED_PATH = None


def setUpModule():
    global _SAVED_PATH
    _SAVED_PATH = getattr(db._local, 'db_path', None)
    db.set_current(DB_PATH)
    db.init_db(demo=False)


def tearDownModule():
    db.set_current(_SAVED_PATH)
    shutil.rmtree(TMP, ignore_errors=True)


PUSH_KEYS = ('remind_hour', 'remind_email', 'remind_wecom', 'smtp_host', 'smtp_port',
             'smtp_tls', 'smtp_user', 'smtp_pass', 'mail_from', 'mail_to', 'wecom_webhook')


def reset_db():
    """清空业务与推送配置，保留币种/用户等基础数据。"""
    conn = db.connect()
    conn.execute('BEGIN IMMEDIATE')
    for t in ('allocation', 'invoice_link', 'invoice', 'cash_txn', 'ar_ap_doc',
              'import_log', 'reminder_log', 'period_lock'):
        conn.execute(f'DELETE FROM {t}')
    for t in ('partner', 'account', 'category', 'exchange_rate'):
        conn.execute(f'DELETE FROM {t}')
    for k in PUSH_KEYS:
        conn.execute("INSERT OR REPLACE INTO sys_config(key,value) VALUES(?,?)",
                     (k, '0' if k in ('remind_email', 'remind_wecom', 'smtp_tls') else ''))
    conn.execute("INSERT OR REPLACE INTO sys_config(key,value) VALUES('company_name','测试有限公司')")
    conn.execute("COMMIT")
    return conn


def seed_master(conn, usd_rate=None):
    conn.execute("INSERT INTO partner(name,partner_type,default_currency,default_credit_days) "
                 "VALUES('客户甲','CUSTOMER','CNY',30)")
    conn.execute("INSERT INTO partner(name,partner_type,default_currency,default_credit_days) "
                 "VALUES('客户乙','CUSTOMER','CNY',30)")
    conn.execute("INSERT INTO partner(name,partner_type,default_currency,default_credit_days) "
                 "VALUES('供应商丙','SUPPLIER','CNY',30)")
    conn.execute("INSERT INTO account(name,account_type,currency_code,opening_balance) "
                 "VALUES('基本户','BANK','CNY',0)")
    conn.execute("INSERT INTO category(name,direction) VALUES('技术服务收入','IN')")
    conn.execute("INSERT INTO category(name,direction) VALUES('办公费','OUT')")
    if usd_rate:
        conn.execute("INSERT INTO exchange_rate(currency_code,rate_date,rate) VALUES('USD','2026-01-01',?)",
                     (usd_rate,))


def partner_id(conn, name):
    return conn.execute("SELECT id FROM partner WHERE name=?", (name,)).fetchone()['id']


def account_id(conn, name='基本户'):
    return conn.execute("SELECT id FROM account WHERE name=?", (name,)).fetchone()['id']


def make_doc(conn, direction='AR', partner='客户甲', date='2026-10-01', due='2026-10-31',
             amount='1000', confirm=True, status=None):
    pid = partner_id(conn, partner) if isinstance(partner, str) else partner
    did = services.create_doc(conn, {'direction': direction, 'partner_id': pid,
                                     'doc_date': date, 'due_date': due,
                                     'currency_code': 'CNY', 'amount_orig': amount})
    if confirm:
        services.confirm_doc(conn, did)
    if status == 'CLOSED':
        conn.execute("UPDATE ar_ap_doc SET doc_status='CLOSED' WHERE id=?", (did,))
    return did


def make_receipt(conn, date, amount, partner='客户甲'):
    pid = partner_id(conn, partner)
    return services.create_txn(conn, {'txn_type': 'RECEIPT', 'partner_id': pid,
                                      'account_id': account_id(conn),
                                      'txn_date': date, 'currency_code': 'CNY',
                                      'amount_orig': amount})


def csv_bytes(text, enc='gbk'):
    return text.encode(enc)


def xlsx_bytes(rows):
    return xlsx.build_xlsx([('数据', rows)])


def first_sheet(data):
    return load_workbook(io.BytesIO(data)).worksheets[0]


class BaseCase(unittest.TestCase):
    def setUp(self):
        self.conn = reset_db()
        seed_master(self.conn)

    def tearDown(self):
        self.conn.close()


# ---------------------------------------------------------------- 对账单
class TestStatement(BaseCase):
    def test_excludes_draft_closed_and_uses_period_settlement(self):
        pid = partner_id(self.conn, '客户甲')
        confirmed = make_doc(self.conn, amount='1000')            # 期间内确认
        make_doc(self.conn, amount='500', confirm=False)           # 草稿
        make_doc(self.conn, amount='700', status='CLOSED')         # 已关闭
        in_period = make_receipt(self.conn, '2026-10-15', '300')
        services.allocate(self.conn, in_period, confirmed, '300')
        after_period = make_receipt(self.conn, '2026-11-20', '400')
        services.allocate(self.conn, after_period, confirmed, '400')

        data, name = exports.statement(self.conn, pid, 'AR', '2026-10-01', '2026-10-31')
        ws = first_sheet(data)
        rows = [[c.value for c in r] for r in ws.iter_rows()]
        detail = [r for r in rows[1:] if r[0] != '合计']
        self.assertEqual(len(detail), 1, f'对账单应只含已确认单据，实际 {detail}')
        # v3.5.13 起列顺序：日期/单据类型/单据号/结算单号/币种/金额/汇率/本位币/
        # 已收付/未结/开票状态/单据状态/到期日/已开票/发票号/核销流水号/备注/操作人/创建时间
        self.assertEqual(detail[0][1], '应收')
        self.assertEqual(detail[0][2], 'AR202610-0001')
        self.assertEqual(detail[0][8], 300.0, '已收付只计期间内核销')
        self.assertEqual(detail[0][9], 700.0, '期后收款不应冲减本期未结')
        self.assertTrue(detail[0][15], '核销流水号应可追溯')
        amounts = {r[5] for r in detail}
        self.assertNotIn(500.0, amounts, '草稿单据不应出现')
        self.assertNotIn(700.0, amounts, '已关闭单据不应出现')

        # 汇总页注明口径
        wb = load_workbook(io.BytesIO(data))
        info_rows = [[c.value for c in r] for r in wb['汇总'].iter_rows()]
        info = {r[0]: r[1] for r in info_rows if r and r[0]}
        self.assertIn('统计口径', info)
        self.assertIn('不含草稿', info['统计口径'])
        self.assertEqual(info['已结金额'], 300.0)
        self.assertEqual(info['未结金额'], 700.0)


# ---------------------------------------------------------------- 税局发票
class TestTaxInvoice(BaseCase):
    TAX_HEAD = '发票号码,开票日期,销方名称,购买方名称,价税合计,税额\n'

    def tax_csv(self):
        return csv_bytes(
            self.TAX_HEAD +
            'NO1,2026-10-01,测试有限公司,客户甲,1130.00,130.00\n'          # 正常销项
            'NO2,2026-10-02,测试有限公司,客户甲,1000.00,5000.00\n'         # 税额>价税合计
            'NO3,2026-10-03,测试有限公司,客户甲,-500.00,10.00\n'           # 负数明细行
            'NO4,2026-10-04,某外部公司,另一外部公司,1000.00,100.00\n'      # 方向无法判断
            'NO5,2026-10-05,测试有限公司,客户甲,1000.00,-10.00\n'          # 负税额
            'NO6,2026-10-06,供应商丙,测试有限公司,5000.00,300.00\n')       # 正常进项

    def test_amount_keeps_negative_sign(self):
        self.assertEqual(taxinv._amount('-500.00'), -5000000)
        self.assertEqual(taxinv._amount('(300.50)'), -3005000)
        self.assertEqual(taxinv._amount('1234.56'), 12345600)

    def test_preview_flags_invalid_rows_with_line_numbers(self):
        rows = taxinv.preview(self.conn, self.tax_csv(), 'tax.csv')
        summary = rows['summary']
        self.assertEqual(summary['new'], 2, summary)
        self.assertEqual(summary['invalid'], 4, summary)
        errors = [r['error'] for r in rows['rows'] if r['error']]
        self.assertTrue(any('税额' in e or '价税' in e for e in errors), errors)
        self.assertTrue(any('负数' in e for e in errors), errors)
        self.assertTrue(any('无法判断发票方向' in e for e in errors), errors)
        lines = {r['line'] for r in rows['rows'] if r['error']}
        self.assertEqual(lines, {3, 4, 5, 6}, '错误行必须带原始行号')

    def test_commit_rejects_invalid_and_validates_tax(self):
        res = taxinv.commit(self.conn, self.tax_csv(), 'tax.csv')
        self.assertEqual(res['created'], 2, res)
        invoices = self.conn.execute(
            "SELECT invoice_no, amount_orig, tax_amount_orig, invoice_type FROM invoice "
            "ORDER BY invoice_no").fetchall()
        self.assertEqual([r['invoice_no'] for r in invoices], ['NO1', 'NO6'])
        for r in invoices:
            self.assertGreater(r['amount_orig'], 0)
            self.assertGreaterEqual(r['tax_amount_orig'], 0)
            self.assertLessEqual(r['tax_amount_orig'], r['amount_orig'])
        self.assertEqual({r['invoice_type'] for r in invoices}, {'OUTPUT', 'INPUT'})

    def test_import_rejects_locked_invoice_period(self):
        services.lock_period(self.conn, '2026-10', 'admin', '月报完成')
        csv = csv_bytes(self.TAX_HEAD +
                        'OPEN1,2026-09-30,测试有限公司,客户甲,100,10\n'
                        'LOCK1,2026-10-01,测试有限公司,客户甲,100,10\n')
        with self.assertRaises(core.InputError):
            taxinv.commit(self.conn, csv, 'locked.csv')
        self.assertEqual(
            self.conn.execute("SELECT COUNT(*) c FROM invoice").fetchone()['c'], 0)

    def test_batch_number_unique_within_same_second(self):
        for i in range(3):
            csv = csv_bytes(self.TAX_HEAD +
                            f'SAME{i},2026-10-0{i + 1},测试有限公司,客户甲,100,10\n')
            res = taxinv.commit(self.conn, csv, f's{i}.csv')
            self.assertEqual(res['created'], 1)
        batches = [r['batch'] for r in self.conn.execute(
            "SELECT batch FROM import_log WHERE kind='taxinv'")]
        self.assertEqual(len(batches), 3)
        self.assertEqual(len(set(batches)), 3, '批次号不得重复')


# ---------------------------------------------------------------- 银行流水
class TestBankImport(BaseCase):
    def test_identical_legit_transactions_both_imported_and_idempotent(self):
        aid = account_id(self.conn)
        csv = csv_bytes('交易日期,对方户名,摘要,收入,支出\n'
                        '2026-10-01,客户甲,货款,500.00,\n'
                        '2026-10-01,客户甲,货款,500.00,\n')
        pv = bank.preview(self.conn, aid, csv, 'b.csv')
        self.assertEqual(pv['summary']['new'], 2, '同额同摘要的两笔合法交易不得被误判重复')
        res = bank.commit(self.conn, aid, csv, 'b.csv')
        self.assertEqual(res['created'], 2, res)
        # 同一文件重复导入：全部识别为重复，不重复入账
        pv2 = bank.preview(self.conn, aid, csv, 'b.csv')
        self.assertEqual(pv2['summary']['dup'], 2, pv2)
        self.assertEqual(bank.commit(self.conn, aid, csv, 'b.csv')['created'], 0)

    def test_balance_and_serial_distinguish_duplicates(self):
        aid = account_id(self.conn)
        csv = csv_bytes('交易日期,对方户名,摘要,收入,支出,余额,流水号\n'
                        '2026-10-01,客户甲,货款,500.00,,10000.00,B001\n'
                        '2026-10-01,客户甲,货款,500.00,,10500.00,B002\n')
        pv = bank.preview(self.conn, aid, csv, 'b.csv')
        self.assertEqual(pv['summary']['new'], 2, pv['rows'])
        self.assertNotEqual(bank._hash(1, '2026-10-01', 5000000, '客户甲', '货款', 'B001'),
                            bank._hash(1, '2026-10-01', 5000000, '客户甲', '货款', 'B002'))

    def test_negative_out_column_not_reversed(self):
        aid = account_id(self.conn)
        csv = csv_bytes('交易日期,对方户名,摘要,收入,支出\n'
                        '2026-10-03,客户甲,付款,,-300.00\n')
        pv = bank.preview(self.conn, aid, csv, 'b.csv')
        self.assertEqual(pv['rows'][0]['amount'], '-300.00')
        bank.commit(self.conn, aid, csv, 'b.csv')
        t = self.conn.execute("SELECT txn_type, amount_orig FROM cash_txn").fetchone()
        self.assertEqual(t['txn_type'], 'PAYMENT')
        self.assertEqual(t['amount_orig'], 3000000)


# ---------------------------------------------------------------- xlsx / 解析
class TestXlsxWriter(BaseCase):
    def test_control_chars_removed_and_readable(self):
        bad = '备注\x08\x0b\x00\x1f含控制字符'
        data = xlsx.build_xlsx([('表', [['备注'], [bad], ['长' * 40000]])])
        wb = load_workbook(io.BytesIO(data))       # 修复前这里会 ParseError
        ws = wb['表']
        self.assertEqual(ws['A2'].value, '备注含控制字符')
        self.assertLessEqual(len(ws['A3'].value), xlsx.CELL_MAX_CHARS)

    def test_cjk_column_width_double(self):
        data = xlsx.build_xlsx([('t', [['中文字段名'], ['abcdefgh']])])
        ws = load_workbook(io.BytesIO(data))['t']
        self.assertGreater(ws.column_dimensions['A'].width, 8)

    def test_bad_zip_becomes_input_error(self):
        from core import InputError
        with self.assertRaises(InputError):
            xlsx.parse_xlsx(b'not a zip')
        with self.assertRaises(InputError):
            xlsx.read_table(b'not a zip', 'x.xlsx')
        with self.assertRaises(InputError):
            bank.preview(self.conn, account_id(self.conn), b'not a zip', 'x.xlsx')
        with self.assertRaises(InputError):
            exports.import_docs(self.conn, b'not a zip', 'x.xlsx')

    def test_csv_multiencoding(self):
        text = '方向,业务日期,往来单位,币种,金额\n应收,2026-09-01,编码客户,CNY,100\n'
        for enc in ('utf-8-sig', 'gb18030', 'utf-16'):
            rows = xlsx.parse_csv(text.encode(enc))
            self.assertEqual(rows[1][2], '编码客户', enc)
        from core import InputError
        with self.assertRaises(InputError):
            xlsx.parse_csv(b'\xff\xff\xff\xff\xff')
        with self.assertRaises(InputError):
            xlsx.read_table(b'\xff\xff\xff\xff\xff', 'x.csv')

    def test_content_disposition_encodes_slash(self):
        cd = exports.content_disposition('对账单-A/B.xlsx')
        self.assertIn('%2F', cd)
        self.assertNotIn('A/B', cd)


# ---------------------------------------------------------------- 单据/流水导入幂等
class TestImportIdempotent(BaseCase):
    DOC_ROWS = [['方向', '业务日期', '往来单位', '币种', '金额', '汇率', '到期日', '分类', '备注'],
                ['应收', '2026-09-01', '导入客户A', 'CNY', '8800', '', '2026-10-01', '技术服务收入', ''],
                ['应付', '2026-09-05', '供应商丙', 'CNY', '1200', '', '', '办公费', 'x']]

    def test_docs_import_is_idempotent(self):
        data = xlsx_bytes(self.DOC_ROWS)
        # server 的调用形态：5 个位置参数
        first = exports.import_docs(self.conn, data, 'd.xlsx', True, True)
        self.assertEqual((first['created'], first['skipped']), (2, 0), first)
        second = exports.import_docs(self.conn, data, 'd.xlsx', True, True)
        self.assertEqual((second['created'], second['skipped']), (0, 2), second)
        n = self.conn.execute("SELECT COUNT(*) c FROM ar_ap_doc").fetchone()['c']
        self.assertEqual(n, 2)
        # is_opening 默认 False
        flags = [r['is_opening'] for r in self.conn.execute("SELECT is_opening FROM ar_ap_doc")]
        self.assertEqual(flags, [0, 0])

    def test_docs_is_opening_parameterized(self):
        rows = [self.DOC_ROWS[0],
                ['应收', '2026-09-09', '期初客户', 'CNY', '500', '', '2026-10-09', '', '期初']]
        res = exports.import_docs(self.conn, xlsx_bytes(rows), 'o.xlsx', True, False,
                                  is_opening=True)
        self.assertEqual(res['created'], 1)
        pid = partner_id(self.conn, '期初客户')
        flag = self.conn.execute("SELECT is_opening FROM ar_ap_doc WHERE partner_id=?",
                                 (pid,)).fetchone()['is_opening']
        self.assertEqual(flag, 1)

    def test_txns_import_is_idempotent(self):
        rows = [['类型', '日期', '往来单位', '账户', '币种', '金额', '分类', '备注'],
                ['收款', '2026-09-01', '客户甲', '基本户', 'CNY', '1000', '技术服务收入', '']]
        data = xlsx_bytes(rows)
        first = exports.import_txns(self.conn, data, 't.xlsx')
        self.assertEqual((first['created'], first['skipped']), (1, 0), first)
        second = exports.import_txns(self.conn, data, 't.xlsx')
        self.assertEqual((second['created'], second['skipped']), (0, 1), second)
        n = self.conn.execute("SELECT COUNT(*) c FROM cash_txn").fetchone()['c']
        self.assertEqual(n, 1)


# ---------------------------------------------------------------- 台账导出
class TestLedger(BaseCase):
    def test_txn_ledger_status_and_excludes_void(self):
        tid = make_receipt(self.conn, '2026-10-01', '1000')
        void = make_receipt(self.conn, '2026-10-02', '200')
        services.void_txn(self.conn, void)
        data, name = exports.ledger(self.conn, 'TXN', 'xlsx')
        ws = first_sheet(data)
        head = [c.value for c in ws[1]]
        self.assertIn('状态', head)
        self.assertEqual(ws.max_row, 2, '作废流水不应出现在台账')
        self.assertEqual(ws.cell(row=2, column=head.index('状态') + 1).value, '有效')

        csv_data, _ = exports.ledger(self.conn, 'TXN', 'csv')
        self.assertIn('有效', csv_data.decode('utf-8-sig'))

    def test_csv_amount_precision(self):
        make_doc(self.conn, amount='1000')
        data, _ = exports.ledger(self.conn, 'AR', 'csv')
        text = data.decode('utf-8-sig')
        self.assertIn('1000.00', text)
        self.assertNotIn('1000.0,', text)
        # xlsx 仍是数值
        wb = load_workbook(io.BytesIO(exports.ledger(self.conn, 'AR', 'xlsx')[0]))
        ws = wb.worksheets[0]
        self.assertEqual(ws.cell(row=2, column=6).value, 1000.0)


# ---------------------------------------------------------------- 批次撤销
class TestUndoImportBatch(BaseCase):
    BANK_CSV = csv_bytes('交易日期,对方户名,摘要,收入,支出,余额\n'
                         '2026-10-01,客户甲,货款,500.00,,10000.00\n')

    def test_full_undo_keeps_import_log(self):
        aid = account_id(self.conn)
        batch = bank.commit(self.conn, aid, self.BANK_CSV, 'b.csv')['batch']
        res = exports.undo_import_batch(self.conn, batch)
        self.assertEqual(res['deleted_txn'], 1, res)
        self.assertEqual(res['kept'], 0)
        log = self.conn.execute("SELECT filename FROM import_log WHERE batch=?",
                                (batch,)).fetchone()
        self.assertIsNotNone(log, '批次记录不得删除')
        self.assertIn('已撤销', log['filename'])
        n = self.conn.execute("SELECT COUNT(*) c FROM cash_txn").fetchone()['c']
        self.assertEqual(n, 0)

    def test_partial_undo_reports_kept_items(self):
        aid = account_id(self.conn)
        batch = bank.commit(self.conn, aid, self.BANK_CSV, 'b.csv')['batch']
        txn = self.conn.execute("SELECT id FROM cash_txn").fetchone()['id']
        did = make_doc(self.conn, amount='500')
        services.allocate(self.conn, txn, did, '500')
        res = exports.undo_import_batch(self.conn, batch)
        self.assertEqual(res['deleted_txn'], 0)
        self.assertGreaterEqual(res['kept'], 1)
        self.assertTrue(res['partial'])
        self.assertTrue(any(x['kind'] == 'txn' for x in res['kept_detail']))
        log = self.conn.execute("SELECT filename FROM import_log WHERE batch=?",
                                (batch,)).fetchone()
        self.assertIn('部分撤销', log['filename'])
        self.assertEqual(self.conn.execute("SELECT COUNT(*) c FROM cash_txn").fetchone()['c'], 1)

    def test_undo_rejects_locked_transaction_period_atomically(self):
        aid = account_id(self.conn)
        batch = bank.commit(self.conn, aid, self.BANK_CSV, 'b.csv')['batch']
        services.lock_period(self.conn, '2026-10', 'admin', '月报完成')
        with self.assertRaises(core.InputError):
            exports.undo_import_batch(self.conn, batch)
        self.assertEqual(
            self.conn.execute("SELECT COUNT(*) c FROM cash_txn").fetchone()['c'], 1)
        log = self.conn.execute("SELECT filename FROM import_log WHERE batch=?",
                                (batch,)).fetchone()
        self.assertNotIn('已撤销', log['filename'])


# ---------------------------------------------------------------- 提醒
class TestReminders(BaseCase):
    def setUp(self):
        super().setUp()
        # 固定到当天 12:00：用例里会构造 base-3h 的「当日失败记录」，
        # 若用真实当前时间，在凌晨 0:00–3:00 跑就会跨天、被算作前一天而失败（时间炸弹）。
        self.base = datetime.datetime.now().replace(hour=12, minute=0, second=0,
                                                    microsecond=0)

    def set_push(self, **kw):
        defaults = {'remind_hour': '0', 'remind_email': '1', 'remind_wecom': '0'}
        defaults.update(kw)
        for k, v in defaults.items():
            self.conn.execute("INSERT OR REPLACE INTO sys_config(key,value) VALUES(?,?)", (k, v))

    def add_overdue(self):
        make_doc(self.conn, amount='1000', date='2026-01-01', due='2026-01-31')
        return True

    def test_no_items_does_not_loop(self):
        self.set_push()
        self.assertFalse(reminders.should_run_now(self.conn, self.base),
                         '无待办不应触发')
        first = reminders.dispatch(self.conn, now=self.base)
        self.assertTrue(first['skipped'])
        reminders.dispatch(self.conn, now=self.base)
        n = self.conn.execute("SELECT COUNT(*) c FROM reminder_log WHERE result='SKIP'").fetchone()['c']
        self.assertEqual(n, 1, '无待办当天只记一条 SKIP')

    def test_backoff_and_resume(self):
        self.add_overdue()
        self.set_push()
        calls = {'n': 0}

        def failing_send(*a, **k):
            calls['n'] += 1
            return False, 'smtp down'

        orig_email = reminders.send_email
        reminders.send_email = failing_send
        try:
            self.assertTrue(reminders.should_run_now(self.conn, self.base))
            reminders.dispatch(self.conn, now=self.base)
            self.assertEqual(calls['n'], 1)
            # 10 分钟内不重试
            self.assertFalse(reminders.should_run_now(
                self.conn, self.base + datetime.timedelta(minutes=10)))
            # 30 分钟后补发
            self.assertTrue(reminders.should_run_now(
                self.conn, self.base + datetime.timedelta(minutes=31)))
            reminders.dispatch(self.conn, now=self.base + datetime.timedelta(minutes=31))
            self.assertEqual(calls['n'], 2)
            # 当日失败 3 次后不再尝试
            for _ in range(3):
                self.conn.execute(
                    "INSERT INTO reminder_log(kind,target,result,detail,sent_at) "
                    "VALUES('EMAIL','x@y.com','FAIL','x',?)",
                    ((self.base - datetime.timedelta(hours=3)).strftime('%Y-%m-%d %H:%M:%S'),))
            self.assertFalse(reminders.should_run_now(
                self.conn, self.base + datetime.timedelta(minutes=95)))
        finally:
            reminders.send_email = orig_email

    def test_channels_recorded_separately_and_retried(self):
        self.add_overdue()
        self.set_push(remind_wecom='1')
        sent = {'email': 0, 'wecom': 0}
        orig_email, orig_wecom = reminders.send_email, reminders.send_wecom

        def ok_email(*a, **k):
            sent['email'] += 1
            return True, 'ok'

        def bad_wecom(*a, **k):
            sent['wecom'] += 1
            return False, 'wecom down'

        reminders.send_email, reminders.send_wecom = ok_email, bad_wecom
        try:
            res = reminders.dispatch(self.conn, now=self.base)
            self.assertEqual({r['channel'] for r in res['results']}, {'email', 'wecom'})
            kinds = {r['kind']: r['result'] for r in self.conn.execute(
                "SELECT kind, result FROM reminder_log WHERE kind IN ('EMAIL','WECOM')")}
            self.assertEqual(kinds.get('EMAIL'), 'OK')
            self.assertEqual(kinds.get('WECOM'), 'FAIL')
            self.assertFalse(reminders.should_run_now(
                self.conn, self.base + datetime.timedelta(minutes=10)),
                '退避期内不应重试')
            self.assertTrue(reminders.should_run_now(
                self.conn, self.base + datetime.timedelta(minutes=31)),
                '失败渠道应在退避后补发')

            def ok_wecom(*a, **k):
                sent['wecom'] += 1
                return True, 'ok'

            reminders.send_wecom = ok_wecom
            res2 = reminders.dispatch(self.conn, now=self.base + datetime.timedelta(minutes=31))
            channels = {r['channel']: r for r in res2['results']}
            self.assertTrue(channels['email'].get('skipped'), '已成功的渠道不重复发送')
            self.assertTrue(channels['wecom']['ok'])
            self.assertEqual(sent, {'email': 1, 'wecom': 2})
        finally:
            reminders.send_email, reminders.send_wecom = orig_email, orig_wecom

    def test_webhook_whitelist_and_private_ip_rejected(self):
        from core import InputError
        for bad in ('http://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=1',
                    'https://127.0.0.1:8443/x',
                    'https://169.254.169.254/latest/meta-data/',
                    'https://10.0.0.8/secret',
                    'https://evil.example.com/x'):
            with self.assertRaises(InputError, msg=bad):
                reminders._validate('wecom_webhook', bad)
        # 官方域名接受（离线时 DNS 解析失败也放行）
        self.assertEqual(
            reminders.check_webhook('https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=ok'),
            'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=ok')
        # DNS 被投毒解析到内网地址时必须拒绝
        orig = reminders.socket.getaddrinfo

        def fake_getaddrinfo(host, *a, **k):
            return [(2, 1, 6, '', ('127.0.0.1', 0))]

        reminders.socket.getaddrinfo = fake_getaddrinfo
        try:
            with self.assertRaises(InputError):
                reminders.check_webhook(
                    'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=ok')
        finally:
            reminders.socket.getaddrinfo = orig


if __name__ == '__main__':
    unittest.main()
