#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""业务服务层：应收应付、收付款、核销、发票、状态重算。"""
import re
import sqlite3

from core import (RATE_SCALE, InputError, parse_amount, parse_date, parse_rate,
                  require_enum, mul_rate, div_rate, fmt_amount, fmt_rate, today, add_days,
                  DIRECTIONS, TXN_TYPES, INVOICE_TYPES)
from db import base_currency, cfg, get_rate, next_no, pending_delete

DOC_SQL = """
SELECT d.*, p.name AS partner_name, cat.name AS category_name,
       c.decimal_places AS dp, c.symbol AS sym
FROM ar_ap_doc d
JOIN partner p ON p.id = d.partner_id
JOIN currency c ON c.code = d.currency_code
LEFT JOIN category cat ON cat.id = d.category_id
"""

TXN_SQL = """
SELECT t.*, p.name AS partner_name, a.name AS account_name, a2.name AS to_account_name,
       c.decimal_places AS dp, c.symbol AS sym, cat.name AS category_name
FROM cash_txn t
JOIN account a ON a.id = t.account_id
JOIN currency c ON c.code = t.currency_code
LEFT JOIN account a2 ON a2.id = t.to_account_id
LEFT JOIN partner p ON p.id = t.partner_id
LEFT JOIN category cat ON cat.id = t.category_id
"""

INV_SQL = """
SELECT i.*, p.name AS partner_name, c.decimal_places AS dp, c.symbol AS sym,
       (SELECT COALESCE(SUM(amount_orig),0) FROM invoice_link WHERE invoice_id=i.id) AS linked,
       (SELECT COUNT(*) FROM invoice_link WHERE invoice_id=i.id) AS doc_count
FROM invoice i
JOIN partner p ON p.id = i.partner_id
JOIN currency c ON c.code = i.currency_code
"""


# ---------------------------------------------------------------- 重算
def recalc_doc(conn, doc_id):
    doc = conn.execute("SELECT * FROM ar_ap_doc WHERE id=?", (doc_id,)).fetchone()
    if not doc:
        return
    settled = conn.execute(
        "SELECT COALESCE(SUM(amount_orig),0) a FROM allocation WHERE doc_id=?", (doc_id,)).fetchone()
    invoiced = conn.execute(
        "SELECT COALESCE(SUM(l.amount_orig),0) a FROM invoice_link l "
        "JOIN invoice i ON i.id=l.invoice_id WHERE l.doc_id=? AND i.status='VALID'",
        (doc_id,)).fetchone()['a']

    # DATA-04：已核销本位币按「单据汇率」折算，与 amount_base 同口径；
    # 实际结算汇率与单据汇率的差额只留在 allocation.fx_diff_base（汇兑损益），
    # 这样全额结清时 settled_base==amount_base，outstanding_base 不会变负。
    s_orig = settled['a']
    s_base = mul_rate(s_orig, doc['rate'])
    if invoiced <= 0:
        inv_status = 'NONE'
    elif invoiced >= doc['amount_orig']:
        inv_status = 'FULL'
    else:
        inv_status = 'PARTIAL'

    status = doc['doc_status']
    if status not in ('VOID', 'DRAFT', 'CLOSED'):
        if s_orig >= doc['amount_orig']:
            status = 'SETTLED'
        elif s_orig > 0:
            status = 'PARTIAL_SETTLED'
        else:
            status = 'CONFIRMED'

    conn.execute(
        "UPDATE ar_ap_doc SET settled_orig=?, settled_base=?, invoiced_orig=?, "
        "doc_status=?, invoice_status=?, updated_at=datetime('now','localtime') WHERE id=?",
        (s_orig, s_base, invoiced, status, inv_status, doc_id))


def recalc_txn(conn, txn_id):
    r = conn.execute(
        "SELECT COALESCE(SUM(txn_amount_orig),0) a, COALESCE(SUM(fx_diff_base),0) b "
        "FROM allocation WHERE txn_id=?", (txn_id,)).fetchone()
    conn.execute("UPDATE cash_txn SET allocated_orig=?, fx_diff_base=? WHERE id=?",
                 (r['a'], r['b'], txn_id))


def _check_currency(conn, code):
    """币种必须存在且启用（BIZ-06）：否则会生成页面看不见、报表却计入的幽灵单据。"""
    code = (code or '').strip()
    row = conn.execute("SELECT * FROM currency WHERE code=? AND is_active=1",
                       (code,)).fetchone()
    if not row:
        raise InputError(f'币种不存在或已停用：{code or "(空)"}')
    return row['code']


RATE_DEVIATION_MAX = 0.10   # 允许与汇率表偏离 10%（银行结汇价）


def _resolve_rate(conn, ccy, date_str, given):
    """确定记账汇率：默认取汇率表，允许小幅偏离，拒绝任意篡改。

    出于真实业务需要，银行结汇价可能略偏离中间价，所以允许 ±10%；
    但绝不允许把 1000 USD 按 0.01 记成本位币 10 元这类操作。
    """
    market = get_rate(conn, ccy, date_str)
    r = parse_rate(given)
    if r is None:
        return market
    if market and abs(r - market) > market * RATE_DEVIATION_MAX:
        raise InputError(
            f"{ccy} 汇率偏离过大：{r / 1000000:.4f} vs 汇率表 "
            f"{market / 1000000:.4f}，超出 {int(RATE_DEVIATION_MAX * 100)}% 上限；"
            f"请先在「基础资料 → 汇率」维护正确汇率")
    return r


def assert_period_open(conn, date_str, action='记账'):
    """锁定的会计期间禁止补录/改单/审核（C1）。

    期间按 YYYY-MM 粒度；未锁定直接放行。
    """
    period = str(date_str or '')[:7]
    if len(period) != 7:
        return
    row = conn.execute("SELECT 1 FROM period_lock WHERE period=?", (period,)).fetchone()
    if row:
        raise InputError(f'{period} 期间已锁定，不能{action}；'
                         f'如需修改请先在「系统设置 → 期间锁定」解锁')


def lock_period(conn, period, user_name='', note=''):
    """锁定一个会计期间（YYYY-MM）。"""
    period = str(period or '').strip()[:7]
    if len(period) != 7 or period[4] != '-':
        raise InputError('期间格式应为 YYYY-MM')
    conn.execute("INSERT OR REPLACE INTO period_lock(period,locked_by,note) VALUES(?,?,?)",
                 (period, user_name, note))
    return period


def unlock_period(conn, period):
    period = str(period or '').strip()[:7]
    n = conn.execute("DELETE FROM period_lock WHERE period=?", (period,)).rowcount
    return n


# ---------------------------------------------------------------- 应收应付
def _opt_text(data, key, label, limit):
    """可选文本：去首尾空格、限长，空串存 NULL。"""
    v = str(data.get(key) or '').strip()
    if len(v) > limit:
        raise InputError(f'{label}最多 {limit} 个字符')
    return v or None


IDEM_TABLES = {'doc': 'ar_ap_doc', 'txn': 'cash_txn', 'invoice': 'invoice'}


def normalize_idem_key(value):
    """提交幂等键：8-64 位字母数字/_/-；不合法或为空视为未提供。"""
    s = str(value or '').strip()
    return s if re.fullmatch(r'[A-Za-z0-9_-]{8,64}', s) else None


def find_idem(conn, kind, key):
    """按幂等键查已创建的实体（返回 Row 或 None）。"""
    table = IDEM_TABLES.get(kind)
    if not table or not key:
        return None
    return conn.execute(f"SELECT id FROM {table} WHERE idempotency_key=?", (key,)).fetchone()


def _assert_no_pending_delete(conn, kind, rid, label):
    """待审核删除期间冻结该档案：不能再被新单据/流水/发票引用。

    否则审核通过时数据关系已变，删除会失败或留下孤儿；
    冻结也让"待删除"的含义在业务上成立（只读、不新增引用）。
    """
    if rid and pending_delete(conn, kind, rid):
        raise InputError(f'{label}有待审核的删除申请，审核通过前不能用于新业务')


def _category_name(conn, category_id):
    if not category_id:
        return None
    row = conn.execute("SELECT name FROM category WHERE id=?", (category_id,)).fetchone()
    return row['name'] if row else None


def create_doc(conn, data, user=None):
    direction = require_enum(data.get('direction'), DIRECTIONS, '单据方向')
    ccy = _check_currency(conn, data.get('currency_code') or base_currency(conn))
    doc_date = parse_date(data.get('doc_date') or today(), '业务日期')
    amount = parse_amount(data.get('amount_orig'), '金额')
    if amount <= 0:
        raise InputError('金额必须大于 0')
    assert_period_open(conn, doc_date, '录入单据')
    # 汇率以「基础资料 → 汇率」为准，只允许 ±10% 的结汇价偏离；
    # 否则低权限用户可把 USD 单据的本位币金额任意改大/改小，且报表看不出来。
    rate = _resolve_rate(conn, ccy, doc_date, data.get('rate'))
    base = mul_rate(amount, rate)

    partner = conn.execute("SELECT * FROM partner WHERE id=?", (data.get('partner_id'),)).fetchone()
    if not partner:
        raise InputError('往来单位不存在')
    if not partner['is_active']:
        raise InputError('往来单位已停用')
    _assert_no_pending_delete(conn, 'partner', partner['id'], '该往来单位')
    category_id = data.get('category_id')
    if category_id:
        if not conn.execute("SELECT 1 FROM category WHERE id=?", (category_id,)).fetchone():
            raise InputError('收支类别不存在')
    else:
        category_id = None

    due = data.get('due_date')
    due = parse_date(due, '到期日', allow_empty=True) if due else None
    if not due:
        days = partner['default_credit_days']
        due = add_days(doc_date, days if days is not None else 30)
    if due < doc_date:
        raise InputError('到期日不能早于业务日期')

    sql = ("INSERT INTO ar_ap_doc(doc_no,direction,partner_id,doc_date,due_date,currency_code,"
           "amount_orig,rate,amount_base,doc_status,is_opening,category_id,category_name,remark,"
           "settlement_no,idempotency_key,created_by,creator_user_id,updated_at) "
           "VALUES(?,?,?,?,?,?,?,?,?,'DRAFT',?,?,?,?,?,?,?,?,datetime('now','localtime'))")
    args = (direction, data['partner_id'], doc_date, due, ccy, amount, rate, base,
            1 if data.get('is_opening') else 0, category_id, _category_name(conn, category_id),
            data.get('remark'), _opt_text(data, 'settlement_no', '结算单号', 64),
            normalize_idem_key(data.get('idempotency_key')),
            (user['name'] if user else cfg(conn, 'operator', '管理员')),
            user['id'] if user else None)
    return _insert_with_docno(conn, 'ar_ap_doc', direction, doc_date, sql, args)


def update_doc(conn, doc_id, data):
    doc = conn.execute("SELECT * FROM ar_ap_doc WHERE id=?", (doc_id,)).fetchone()
    if not doc:
        raise InputError('单据不存在')
    if doc['doc_status'] != 'DRAFT':
        raise InputError('仅草稿可编辑，已确认单据请先反审核')
    if doc['settled_orig'] > 0 or doc['invoiced_orig'] > 0:
        raise InputError('已有核销或开票，不可修改金额')

    ccy = _check_currency(conn, data.get('currency_code') or doc['currency_code'])
    doc_date = parse_date(data.get('doc_date') or doc['doc_date'], '业务日期')
    amount = parse_amount(data.get('amount_orig'), '金额')
    if amount <= 0:
        raise InputError('金额必须大于 0')
    assert_period_open(conn, doc_date, '修改单据')
    assert_period_open(conn, doc['doc_date'], '修改单据')
    new_pid = data.get('partner_id', doc['partner_id'])
    partner = conn.execute("SELECT * FROM partner WHERE id=?", (new_pid,)).fetchone()
    if not partner:
        raise InputError('往来单位不存在')
    if not partner['is_active']:
        raise InputError('往来单位已停用')
    _assert_no_pending_delete(conn, 'partner', partner['id'], '该往来单位')
    # 同 create_doc：汇率以汇率表为准，仅容忍 10% 偏离
    rate = _resolve_rate(conn, ccy, doc_date, data.get('rate'))
    category_id = data.get('category_id')
    if category_id:
        if not conn.execute("SELECT 1 FROM category WHERE id=?", (category_id,)).fetchone():
            raise InputError('收支类别不存在')
    else:
        category_id = None
    due = data.get('due_date')
    due = parse_date(due, '到期日', allow_empty=True) if due else doc['due_date']
    if due and due < doc_date:
        raise InputError('到期日不能早于业务日期')
    conn.execute("UPDATE ar_ap_doc SET partner_id=?,doc_date=?,due_date=?,currency_code=?,"
                 "amount_orig=?,rate=?,amount_base=?,category_id=?,category_name=?,remark=?,"
                 "settlement_no=?,updated_at=datetime('now','localtime') WHERE id=?",
                 (new_pid, doc_date, due, ccy,
                  amount, rate, mul_rate(amount, rate), category_id,
                  _category_name(conn, category_id),
                  data.get('remark'), _opt_text(data, 'settlement_no', '结算单号', 64), doc_id))


def assert_not_self_review(conn, doc_id, user):
    """双人复核：用稳定用户 ID 判断，旧数据无 ID 时只对唯一匹配文本做兼容。"""
    if not user or str(cfg(conn, 'sod_enforce', '0')) != '1':
        return
    row = conn.execute(
        "SELECT creator_user_id,created_by,doc_no FROM ar_ap_doc WHERE id=?", (doc_id,)).fetchone()
    if not row:
        return
    creator_id = row['creator_user_id']
    if creator_id is not None:
        is_same_user = int(creator_id) == int(user['id'])
    else:
        identities = {str(user['name'] or ''), str(user['login'] or '')}
        is_same_user = bool(row['created_by']) and row['created_by'] in identities
    if is_same_user:
        raise InputError(
            f"单据 {row['doc_no']} 由你本人录入，不能自己审核；"
            f"请由另一位审核员确认（已开启双人复核）")


def confirm_doc(conn, doc_id, user=None):
    doc = conn.execute("SELECT * FROM ar_ap_doc WHERE id=?", (doc_id,)).fetchone()
    if not doc:
        raise InputError('单据不存在')
    if doc['doc_status'] != 'DRAFT':
        raise InputError('只有草稿可以确认')
    assert_period_open(conn, doc['doc_date'], '确认单据')
    assert_not_self_review(conn, doc_id, user)
    conn.execute(
        "UPDATE ar_ap_doc SET doc_status='CONFIRMED', "
        "category_name=COALESCE((SELECT name FROM category WHERE id=ar_ap_doc.category_id),"
        " category_name), confirmed_at=datetime('now','localtime') WHERE id=?", (doc_id,))


def unconfirm_doc(conn, doc_id):
    doc = conn.execute("SELECT * FROM ar_ap_doc WHERE id=?", (doc_id,)).fetchone()
    if not doc:
        raise InputError('单据不存在')
    if doc['doc_status'] != 'CONFIRMED':
        raise InputError('仅未核销的已确认单据可反审核')
    if doc['settled_orig'] > 0 or doc['invoiced_orig'] > 0:
        raise InputError('已有核销或开票，不能反审核')
    assert_period_open(conn, doc['doc_date'], '反审核单据')
    conn.execute("UPDATE ar_ap_doc SET doc_status='DRAFT', confirmed_at=NULL WHERE id=?", (doc_id,))


def void_doc(conn, doc_id, reason=''):
    doc = conn.execute("SELECT * FROM ar_ap_doc WHERE id=?", (doc_id,)).fetchone()
    if not doc:
        raise InputError('单据不存在')
    if doc['doc_status'] == 'VOID':
        raise InputError('单据已作废')
    if doc['doc_status'] == 'CLOSED':
        raise InputError('已关闭的单据不能作废')
    if doc['settled_orig'] > 0:
        raise InputError('已核销的单据不能作废，请先反核销')
    if doc['invoiced_orig'] > 0:
        raise InputError('已开票的单据不能作废，请先红冲发票')
    assert_period_open(conn, doc['doc_date'], '作废单据')
    conn.execute("UPDATE ar_ap_doc SET doc_status='VOID', void_reason=? WHERE id=?",
                 (reason, doc_id))


def close_doc(conn, doc_id, reason=''):
    """关闭单据（BIZ-09）：必须写原因、不能有开票；关闭后仍支持 reopen_doc。"""
    doc = conn.execute("SELECT * FROM ar_ap_doc WHERE id=?", (doc_id,)).fetchone()
    if not doc:
        raise InputError('单据不存在')
    if not (reason or '').strip():
        raise InputError('关闭单据必须填写原因')
    if doc['doc_status'] not in ('CONFIRMED', 'PARTIAL_SETTLED'):
        raise InputError('只有未结清的已确认单据可以关闭')
    if doc['invoiced_orig'] != 0:
        raise InputError('已开票的单据不能关闭，请先红冲发票')
    # 关单会让该单据退出应收/收入统计，等价于改账，必须受期间锁定
    assert_period_open(conn, doc['doc_date'], '关闭单据')
    conn.execute("UPDATE ar_ap_doc SET doc_status='CLOSED', void_reason=?, "
                 "updated_at=datetime('now','localtime') WHERE id=?", (reason.strip(), doc_id))


def reopen_doc(conn, doc_id, user_name=None, reason=''):
    """重新打开已关闭单据（BIZ-09）。

    仅 CLOSED → 按已核销额恢复到 CONFIRMED / PARTIAL_SETTLED（不产生坏账，
    避免状态与 settled_orig 不一致）。
    权限控制（仅 ADMIN/APPROVER）与 op_log 记录由调用方负责；user_name/reason
    参数供调用方传审计信息，本函数不落库。
    返回恢复后的状态字符串。
    """
    doc = conn.execute("SELECT * FROM ar_ap_doc WHERE id=?", (doc_id,)).fetchone()
    if not doc:
        raise InputError('单据不存在')
    if doc['doc_status'] != 'CLOSED':
        raise InputError('只有已关闭的单据可以重新打开')
    assert_period_open(conn, doc['doc_date'], '重新打开单据')
    if doc['settled_orig'] >= doc['amount_orig']:
        status = 'SETTLED'
    elif doc['settled_orig'] > 0:
        status = 'PARTIAL_SETTLED'
    else:
        status = 'CONFIRMED'
    conn.execute("UPDATE ar_ap_doc SET doc_status=?, void_reason=NULL, "
                 "updated_at=datetime('now','localtime') WHERE id=?", (status, doc_id))
    return status


# ---------------------------------------------------------------- 收付款
# 收付款允许的往来单位类型：收款对客户、付款对供应商/员工；
# 跨类型（退客户款、供应商退款）需显式 allow_cross_type，避免误选后变成无主预收/预付。
TXN_PARTNER_TYPES = {'RECEIPT': ('CUSTOMER', 'BOTH'),
                     'PAYMENT': ('SUPPLIER', 'BOTH', 'EMPLOYEE')}
TXN_TYPE_CN = {'RECEIPT': '收款', 'PAYMENT': '付款'}


def _txn_partner_check(partner, txn_type, allow_cross_type):
    allowed = TXN_PARTNER_TYPES.get(txn_type)
    if not allowed or not partner:
        return
    if partner['partner_type'] in allowed:
        return
    if allow_cross_type:
        return
    raise InputError(
        f"{TXN_TYPE_CN[txn_type]}的往来单位类型不符（当前为 {partner['partner_type']}）；"
        f"如确属退款或往来调整，请勾选「跨类型往来」后再保存")


def create_txn(conn, data, allow_cross_type=False, user=None):
    txn_type = require_enum(data.get('txn_type', 'RECEIPT'), TXN_TYPES, '流水类型')
    ccy = _check_currency(conn, data.get('currency_code') or base_currency(conn))
    date_str = parse_date(data.get('txn_date') or today(), '日期')
    amount = parse_amount(data.get('amount_orig'), '金额',
                          allow_negative=(txn_type == 'OTHER'))
    if txn_type in ('RECEIPT', 'PAYMENT', 'TRANSFER') and amount <= 0:
        raise InputError('金额必须大于 0')
    if txn_type == 'REFUND' and amount == 0:
        raise InputError('退款金额不能为 0')

    account = conn.execute("SELECT * FROM account WHERE id=?", (data.get('account_id'),)).fetchone()
    if not account:
        raise InputError('资金账户不存在')
    if not account['is_active']:
        raise InputError('资金账户已停用')
    if account['currency_code'] != ccy:
        raise InputError('币种与账户币种不一致')
    _assert_no_pending_delete(conn, 'account', account['id'], '该资金账户')
    pid = data.get('partner_id')
    partner = None
    if pid:
        partner = conn.execute("SELECT * FROM partner WHERE id=?", (pid,)).fetchone()
        if not partner:
            raise InputError('往来单位不存在')
        if not partner['is_active']:
            raise InputError('往来单位已停用')
        _assert_no_pending_delete(conn, 'partner', partner['id'], '该往来单位')
        _txn_partner_check(partner, txn_type, allow_cross_type)
    category_id = data.get('category_id')
    if txn_type in ('RECEIPT', 'PAYMENT', 'TRANSFER'):
        # 方案 A：收付款/转账的分类由单据承担，流水层不再接收类别，
        # 既避免"一笔收款核销多张不同类别单据"时无法表达，也避免死字段误导。
        if category_id:
            raise InputError('收款/付款/转账不需要收支类别；分类请维护在对应单据上')
        category_id = None
    elif category_id:
        cat = conn.execute("SELECT * FROM category WHERE id=?", (category_id,)).fetchone()
        if not cat:
            raise InputError('收支类别不存在')
        if cat['direction'] != 'BOTH':
            need = 'IN' if amount > 0 else 'OUT'
            if cat['direction'] != need:
                raise InputError(
                    f"类别「{cat['name']}」是{'收入' if cat['direction'] == 'IN' else '支出'}类别，"
                    f"与本次{'收入' if amount > 0 else '支出'}方向不一致")
    else:
        category_id = None

    to_id = data.get('to_account_id')
    if txn_type == 'TRANSFER':
        if not to_id:
            raise InputError('转账需要指定转入账户')
        to_acc = conn.execute("SELECT * FROM account WHERE id=?", (to_id,)).fetchone()
        if not to_acc:
            raise InputError('转入账户不存在')
        if not to_acc['is_active']:
            raise InputError('转入资金账户已停用')
        if to_acc['id'] == account['id']:
            raise InputError('转出与转入账户不能相同')
        if to_acc['currency_code'] != account['currency_code']:
            raise InputError('转出与转入账户币种需一致')
        _assert_no_pending_delete(conn, 'account', to_acc['id'], '转入资金账户')
    elif to_id:
        raise InputError('只有转账可以指定转入账户')

    payer = _opt_text(data, 'payer_bank_account', '付款方银行账户', 128)
    if payer and txn_type != 'PAYMENT':
        raise InputError('只有付款可以填写付款方银行账户')

    assert_period_open(conn, date_str, '登记流水')
    # 同 create_doc：汇率以汇率表为准，仅容忍 10% 偏离（银行结汇价）
    rate = _resolve_rate(conn, ccy, date_str, data.get('rate'))
    base = mul_rate(amount, rate)
    prefix = {'RECEIPT': 'RC', 'PAYMENT': 'PY', 'TRANSFER': 'TR',
              'OTHER': 'OT', 'REFUND': 'RF'}[txn_type]
    sql = ("INSERT INTO cash_txn(doc_no,txn_type,partner_id,account_id,to_account_id,txn_date,"
           "currency_code,amount_orig,rate,amount_base,category_id,category_name,status,remark,"
           "payer_bank_account,idempotency_key,created_by,creator_user_id) "
           "VALUES(?,?,?,?,?,?,?,?,?,?,?,?,'CONFIRMED',?,?,?,?,?)")
    args = (txn_type, pid, account['id'], to_id, date_str,
            ccy, amount, rate, base, category_id, _category_name(conn, category_id),
            data.get('remark'), payer,
            normalize_idem_key(data.get('idempotency_key')),
            (user['name'] if user else cfg(conn, 'operator', '管理员')),
            user['id'] if user else None)
    txn_id = _insert_with_docno(conn, 'cash_txn', prefix, date_str, sql, args)

    for a in data.get('allocations') or []:
        allocate(conn, txn_id, a['doc_id'], a.get('amount'), a.get('settle_amount'),
                 confirm_fx=bool(a.get('confirm_fx')))
    return txn_id


def update_txn(conn, txn_id, data, allow_cross_type=False):
    """修改未核销流水（v3.5.10）。

    已核销的必须先在流水页反核销——否则改金额/账户会让核销记录与余额脱节。
    类型不可改（收款不能改成付款），需要改类型请作废重录。
    """
    t = conn.execute("SELECT * FROM cash_txn WHERE id=?", (txn_id,)).fetchone()
    if not t:
        raise InputError('流水不存在')
    if t['status'] == 'VOID':
        raise InputError('已作废的流水不能修改')
    if t['allocated_orig']:
        raise InputError('已核销的收付款不能修改，请先反核销')

    txn_type = t['txn_type']
    date_str = parse_date(data.get('txn_date') or t['txn_date'], '日期')
    amount = parse_amount(
        data.get('amount_orig', fmt_amount(t['amount_orig'], 4)), '金额',
        allow_negative=(txn_type == 'OTHER'))
    if txn_type in ('RECEIPT', 'PAYMENT', 'TRANSFER') and amount <= 0:
        raise InputError('金额必须大于 0')
    if txn_type == 'REFUND' and amount == 0:
        raise InputError('退款金额不能为 0')

    account = conn.execute(
        "SELECT * FROM account WHERE id=?",
        (data.get('account_id') or t['account_id'],)).fetchone()
    if not account:
        raise InputError('资金账户不存在')
    if not account['is_active']:
        raise InputError('资金账户已停用')
    if data.get('currency_code') and data['currency_code'] != account['currency_code']:
        raise InputError('币种与账户币种不一致')
    _assert_no_pending_delete(conn, 'account', account['id'], '该资金账户')
    ccy = account['currency_code']

    pid = data.get('partner_id', t['partner_id'])
    if pid in ('', 0):
        pid = None
    if pid:
        partner = conn.execute("SELECT * FROM partner WHERE id=?", (pid,)).fetchone()
        if not partner:
            raise InputError('往来单位不存在')
        if not partner['is_active']:
            raise InputError('往来单位已停用')
        _assert_no_pending_delete(conn, 'partner', partner['id'], '该往来单位')
        _txn_partner_check(partner, txn_type, allow_cross_type)

    category_id = data.get('category_id', t['category_id'])
    if txn_type in ('RECEIPT', 'PAYMENT', 'TRANSFER'):
        if category_id:
            raise InputError('收款/付款/转账不需要收支类别；分类请维护在对应单据上')
        category_id = None
    elif category_id:
        cat = conn.execute("SELECT * FROM category WHERE id=?", (category_id,)).fetchone()
        if not cat:
            raise InputError('收支类别不存在')
        if cat['direction'] != 'BOTH':
            need = 'IN' if amount > 0 else 'OUT'
            if cat['direction'] != need:
                raise InputError(
                    f"类别「{cat['name']}」与本次{'收入' if amount > 0 else '支出'}方向不一致")

    to_id = data.get('to_account_id', t['to_account_id'])
    if txn_type == 'TRANSFER':
        if not to_id:
            raise InputError('转账需要指定转入账户')
        to_acc = conn.execute("SELECT * FROM account WHERE id=?", (to_id,)).fetchone()
        if not to_acc:
            raise InputError('转入账户不存在')
        if not to_acc['is_active']:
            raise InputError('转入资金账户已停用')
        if to_acc['id'] == account['id']:
            raise InputError('转出与转入账户不能相同')
        if to_acc['currency_code'] != account['currency_code']:
            raise InputError('转出与转入账户币种需一致')
    else:
        to_id = None

    payer = _opt_text(data, 'payer_bank_account', '付款方银行账户', 128) \
        if 'payer_bank_account' in data else t['payer_bank_account']
    if payer and txn_type != 'PAYMENT':
        raise InputError('只有付款可以填写付款方银行账户')

    assert_period_open(conn, t['txn_date'], '修改流水')
    assert_period_open(conn, date_str, '修改流水')
    if data.get('rate') not in (None, ''):
        rate = _resolve_rate(conn, ccy, date_str, data.get('rate'))
    elif ccy == t['currency_code']:
        rate = t['rate']
    else:
        rate = _resolve_rate(conn, ccy, date_str, None)

    conn.execute(
        "UPDATE cash_txn SET partner_id=?,account_id=?,to_account_id=?,txn_date=?,"
        "currency_code=?,amount_orig=?,rate=?,amount_base=?,category_id=?,category_name=?,"
        "remark=?,payer_bank_account=? WHERE id=?",
        (pid, account['id'], to_id, date_str, ccy, amount, rate,
         mul_rate(amount, rate), category_id, _category_name(conn, category_id),
         data.get('remark', t['remark']), payer, txn_id))


def allocate(conn, txn_id, doc_id, amount_doc, settle_amount=None, confirm_fx=False):
    """核销：把一笔收付款关联到应收/应付单。

    confirm_fx（BIZ-08）：跨币种结算的隐含汇率相对单据汇率偏离超过 30% 时，
    必须显式确认（服务端把请求体 confirm_fx 透传进来），否则拒绝，防止误填/
    恶意实收金额任意调节结清与折算。
    """
    txn = conn.execute("SELECT * FROM cash_txn WHERE id=?", (txn_id,)).fetchone()
    doc = conn.execute("SELECT * FROM ar_ap_doc WHERE id=?", (doc_id,)).fetchone()
    if not txn or not doc:
        raise InputError('单据不存在')
    if txn['status'] == 'VOID':
        raise InputError('该收付款单已作废')
    if txn['txn_type'] not in ('RECEIPT', 'PAYMENT'):
        raise InputError('只有收款单/付款单可以核销')
    # 期间锁定必须覆盖核销：否则锁了月份仍能改已核销额，余额与账龄照变
    assert_period_open(conn, txn['txn_date'], '核销')
    assert_period_open(conn, doc['doc_date'], '核销该单据')
    if doc['doc_status'] in ('DRAFT', 'VOID', 'CLOSED'):
        raise InputError(f"单据 {doc['doc_no']} 当前状态不可核销")
    if (txn['txn_type'] == 'RECEIPT' and doc['direction'] != 'AR') or \
       (txn['txn_type'] == 'PAYMENT' and doc['direction'] != 'AP'):
        raise InputError('收款只能核销应收单，付款只能核销应付单')
    # BIZ-05：跨往来单位核销会把 A 的收款冲掉 B 的欠款（应收/账龄/对账单全错位）。
    # 双方都有往来单位时必须一致；空往来单位（预收/预付款）允许。
    if txn['partner_id'] and doc['partner_id'] and txn['partner_id'] != doc['partner_id']:
        raise InputError('收付款单与单据的往来单位不一致，不能核销')

    # 事务内重新读取余额（配合 BEGIN IMMEDIATE，防止并发超额核销）
    remain_doc = doc['amount_orig'] - doc['settled_orig']
    remain_txn = txn['amount_orig'] - txn['allocated_orig']

    amt = remain_doc if amount_doc in (None, '', 'all') else parse_amount(amount_doc, '核销金额')
    if amt <= 0:
        raise InputError('核销金额必须大于 0')

    cross = txn['currency_code'] != doc['currency_code']
    if cross:
        if settle_amount in (None, ''):
            raise InputError('跨币种核销需填写实收金额')
        txn_amt = parse_amount(settle_amount, '实收金额')
        if txn_amt <= 0:
            raise InputError('实收金额必须大于 0')
    else:
        txn_amt = amt

    # BIZ-07：超额判断去掉 EPS 容差；仅当差额 ≤1 unit（0.0001）时按结清处理（取未结额）
    if amt > remain_doc:
        if amt - remain_doc <= 1:
            amt = remain_doc
            if not cross:
                txn_amt = amt
        else:
            raise InputError(f"核销金额超过单据未结余额（可核销 {fmt_amount(remain_doc)}）")
    if txn_amt > remain_txn:
        if txn_amt - remain_txn <= 1:
            txn_amt = remain_txn
        else:
            raise InputError(f"超过收付款单未核销余额（可用 {fmt_amount(remain_txn)}）")
    if amt <= 0:
        raise InputError('单据已结清，无需核销')

    base = mul_rate(txn_amt, txn['rate'])
    if cross:
        rate_txn = div_rate(base, amt)          # 结算隐含汇率（本位币/单据币种）
        doc_rate = doc['rate']
        # BIZ-08：|隐含汇率-单据汇率| / 单据汇率 > 30% 时要求显式确认
        if doc_rate > 0 and abs(rate_txn - doc_rate) * 100 > doc_rate * 30 and not confirm_fx:
            raise InputError(
                f'汇率偏离较大：本次结算隐含汇率 {fmt_rate(rate_txn)}，'
                f'单据汇率 {fmt_rate(doc_rate)}，偏离超过 30%。'
                f'如确认按此金额结算，请勾选「我确认按此到账金额结算」后重试。')
    else:
        rate_txn = txn['rate']

    fx = base - mul_rate(amt, doc['rate'])
    conn.execute(
        "INSERT INTO allocation(txn_id,doc_id,direction,amount_orig,txn_amount_orig,"
        "rate_txn,rate_doc,amount_base,fx_diff_base) VALUES(?,?,?,?,?,?,?,?,?)",
        (txn_id, doc_id, doc['direction'], amt, txn_amt, rate_txn, doc['rate'], base, fx))
    recalc_doc(conn, doc_id)
    recalc_txn(conn, txn_id)


def unallocate(conn, allocation_id):
    a = conn.execute("SELECT * FROM allocation WHERE id=?", (allocation_id,)).fetchone()
    if not a:
        raise InputError('核销记录不存在')
    # 反核销同样改余额，必须受期间锁定约束
    t = conn.execute("SELECT txn_date FROM cash_txn WHERE id=?", (a['txn_id'],)).fetchone()
    d = conn.execute("SELECT doc_date FROM ar_ap_doc WHERE id=?", (a['doc_id'],)).fetchone()
    if t:
        assert_period_open(conn, t['txn_date'], '反核销')
    if d:
        assert_period_open(conn, d['doc_date'], '反核销该单据')
    conn.execute("DELETE FROM allocation WHERE id=?", (allocation_id,))
    recalc_doc(conn, a['doc_id'])
    recalc_txn(conn, a['txn_id'])


def void_txn(conn, txn_id):
    t = conn.execute("SELECT * FROM cash_txn WHERE id=?", (txn_id,)).fetchone()
    if not t:
        raise InputError('流水不存在')
    if t['status'] == 'VOID':
        raise InputError('该收付款单已作废')
    if t['allocated_orig'] != 0:
        raise InputError('已核销的收付款单不能作废，请先反核销')
    # v3.5.10：作废同样改余额，必须与 void_doc / unallocate 一样受期间锁定约束
    assert_period_open(conn, t['txn_date'], '作废流水')
    conn.execute("UPDATE cash_txn SET status='VOID' WHERE id=?", (txn_id,))


# ---------------------------------------------------------------- 发票
def create_invoice(conn, data):
    itype = require_enum(data.get('invoice_type'), INVOICE_TYPES, '发票类型')
    ccy = _check_currency(conn, data.get('currency_code') or base_currency(conn))
    date_str = parse_date(data.get('invoice_date') or today(), '开票日期')
    amount = parse_amount(data.get('amount_orig'), '发票金额')
    if amount <= 0:
        raise InputError('发票金额必须大于 0')
    no = (data.get('invoice_no') or '').strip()
    if not no:
        raise InputError('发票号码不能为空')
    partner = conn.execute("SELECT * FROM partner WHERE id=?", (data.get('partner_id'),)).fetchone()
    if not partner:
        raise InputError('往来单位不存在')
    if not partner['is_active']:
        raise InputError('往来单位已停用')
    _assert_no_pending_delete(conn, 'partner', partner['id'], '该往来单位')
    assert_period_open(conn, date_str, '登记发票')
    # 同 create_doc：汇率以汇率表为准，仅容忍 10% 偏离
    rate = _resolve_rate(conn, ccy, date_str, data.get('rate'))
    tax = parse_amount(data.get('tax_amount_orig'), '税额', allow_empty=True)
    if tax < 0:
        raise InputError('税额不能为负')
    if tax > amount:
        raise InputError('税额不能大于价税合计')

    try:
        cur = conn.execute(
            "INSERT INTO invoice(invoice_no,invoice_type,partner_id,invoice_date,currency_code,"
            "amount_orig,rate,amount_base,tax_amount_orig,status,remark,settlement_no,"
            "idempotency_key) "
            "VALUES(?,?,?,?,?,?,?,?,?,'VALID',?,?,?)",
            (no, itype, data['partner_id'], date_str, ccy, amount, rate,
             mul_rate(amount, rate), tax, data.get('remark'),
             _opt_text(data, 'settlement_no', '结算单号', 64),
             normalize_idem_key(data.get('idempotency_key'))))
    except sqlite3.IntegrityError:
        raise InputError(f'发票号码 {no} 已登记，请勿重复录入')
    inv_id = cur.lastrowid
    for l in data.get('links') or []:
        link_invoice(conn, inv_id, l['doc_id'], l.get('amount'))
    return inv_id


def update_invoice(conn, inv_id, data):
    """编辑未关联的有效发票（v3.6）。

    已关联单据的发票不允许直接改：金额/票号一变，关联余额与单据开票状态会失真。
    需要修改时先由管理员解除关联，再编辑。
    """
    inv = conn.execute("SELECT * FROM invoice WHERE id=?", (inv_id,)).fetchone()
    if not inv:
        raise InputError('发票不存在')
    if inv['status'] != 'VALID':
        raise InputError('已作废发票不能编辑')
    linked = conn.execute(
        "SELECT COALESCE(SUM(amount_orig),0) a FROM invoice_link WHERE invoice_id=?",
        (inv_id,)).fetchone()['a']
    if linked > 0:
        raise InputError('该发票已关联单据，请先解除关联后再编辑')

    itype = require_enum(data.get('invoice_type') or inv['invoice_type'],
                         INVOICE_TYPES, '发票类型')
    ccy = _check_currency(conn, data.get('currency_code') or inv['currency_code'])
    date_str = parse_date(data.get('invoice_date') or inv['invoice_date'], '开票日期')
    amount = parse_amount(data.get('amount_orig', fmt_amount(inv['amount_orig'], 4)), '发票金额')
    if amount <= 0:
        raise InputError('发票金额必须大于 0')
    no = (data.get('invoice_no') if 'invoice_no' in data else inv['invoice_no'])
    no = (no or '').strip()
    if not no:
        raise InputError('发票号码不能为空')
    partner = conn.execute(
        "SELECT * FROM partner WHERE id=?",
        (data.get('partner_id') or inv['partner_id'],)).fetchone()
    if not partner:
        raise InputError('往来单位不存在')
    if not partner['is_active']:
        raise InputError('往来单位已停用')
    _assert_no_pending_delete(conn, 'partner', partner['id'], '该往来单位')
    assert_period_open(conn, inv['invoice_date'], '修改发票')
    assert_period_open(conn, date_str, '修改发票')
    rate = _resolve_rate(conn, ccy, date_str, data.get('rate', fmt_rate(inv['rate'])))
    tax = parse_amount(data.get('tax_amount_orig',
                                fmt_amount(inv['tax_amount_orig'], 4)), '税额', allow_empty=True)
    if tax < 0:
        raise InputError('税额不能为负')
    if tax > amount:
        raise InputError('税额不能大于价税合计')
    if conn.execute("SELECT 1 FROM invoice WHERE invoice_no=? AND invoice_type=? "
                    "AND status='VALID' AND id<>?", (no, itype, inv_id)).fetchone():
        raise InputError(f'发票号码 {no} 已登记，请勿重复录入')
    try:
        conn.execute(
            "UPDATE invoice SET invoice_no=?,invoice_type=?,partner_id=?,invoice_date=?,"
            "currency_code=?,amount_orig=?,rate=?,amount_base=?,tax_amount_orig=?,remark=?,"
            "settlement_no=? WHERE id=?",
            (no, itype, partner['id'], date_str, ccy, amount, rate,
             mul_rate(amount, rate), tax, data.get('remark', inv['remark']),
             _opt_text(data, 'settlement_no', '结算单号', 64), inv_id))
    except sqlite3.IntegrityError:
        raise InputError(f'发票号码 {no} 已登记，请勿重复录入')


def link_invoice(conn, inv_id, doc_id, amount, user=None, method='MANUAL', note=None):
    inv = conn.execute("SELECT * FROM invoice WHERE id=?", (inv_id,)).fetchone()
    doc = conn.execute("SELECT * FROM ar_ap_doc WHERE id=?", (doc_id,)).fetchone()
    if not inv or not doc:
        raise InputError('单据不存在')
    if inv['status'] != 'VALID':
        raise InputError('发票已作废')
    if inv['currency_code'] != doc['currency_code']:
        raise InputError('发票币种与单据币种不一致')
    if (inv['invoice_type'] == 'OUTPUT') != (doc['direction'] == 'AR'):
        raise InputError('销项发票只能关联应收单，进项发票只能关联应付单')
    # BIZ-05：发票与单据的往来单位必须一致（双方都有值时）
    if inv['partner_id'] and doc['partner_id'] and inv['partner_id'] != doc['partner_id']:
        raise InputError('发票与单据的往来单位不一致，不能关联')
    assert_period_open(conn, inv['invoice_date'], '关联发票')
    assert_period_open(conn, doc['doc_date'], '关联该单据')
    if doc['doc_status'] in ('DRAFT', 'VOID', 'CLOSED'):
        raise InputError('该单据当前状态不可开票')

    linked_inv = conn.execute(
        "SELECT COALESCE(SUM(amount_orig),0) a FROM invoice_link WHERE invoice_id=?",
        (inv_id,)).fetchone()['a']
    remain_inv = inv['amount_orig'] - linked_inv
    remain_doc = doc['amount_orig'] - doc['invoiced_orig']

    amt = remain_doc if amount in (None, '', 'all') else parse_amount(amount, '关联金额')
    if amt <= 0:
        raise InputError('关联金额必须大于 0')
    # BIZ-07 同口径：超额判断去掉 EPS，仅差额 ≤1 unit 按结清处理
    if amt > remain_inv:
        if amt - remain_inv <= 1:
            amt = remain_inv
        else:
            raise InputError(f"超过发票可关联余额（{fmt_amount(remain_inv)}）")
    if amt > remain_doc:
        if amt - remain_doc <= 1:
            amt = remain_doc
        else:
            raise InputError(f"超过单据可开票余额（{fmt_amount(remain_doc)}）")
    if amt <= 0:
        raise InputError('发票或单据已无可用开票额度')

    link_id = conn.execute(
        "INSERT INTO invoice_link(invoice_id,doc_id,amount_orig,created_by,method,note) "
        "VALUES(?,?,?,?,?,?)",
        (inv_id, doc_id, amt, (user['name'] if user else None),
         'RECOMMEND' if str(method).upper() == 'RECOMMEND' else 'MANUAL', note)).lastrowid
    conn.execute(
        "INSERT INTO invoice_link_log(link_id,invoice_id,doc_id,action,amount_orig,method,"
        "user_name,reason,detail) VALUES(?,?,?, 'LINK',?,?,?,?,?)",
        (link_id, inv_id, doc_id, amt, 'RECOMMEND' if str(method).upper() == 'RECOMMEND'
         else 'MANUAL', (user['name'] if user else None), note,
         f"发票可关联余额 {fmt_amount(remain_inv, 2)}；单据未开票 {fmt_amount(remain_doc, 2)}"))
    recalc_doc(conn, doc_id)


def unlink_invoice(conn, inv_id, link_id, reason, user=None):
    """解除发票与单据的关联（仅管理员）。保留审计记录，不自动重建。

    解除后 recalc_doc 会把该单据的已开票金额与开票状态回退，
    发票的可关联余额通过实时子查询计算，同样自动恢复。
    """
    reason = str(reason or '').strip()
    if len(reason) < 2:
        raise InputError('请填写解除关联的原因（至少 2 个字）')
    link = conn.execute(
        "SELECT * FROM invoice_link WHERE id=? AND invoice_id=?", (link_id, inv_id)).fetchone()
    if not link:
        raise InputError('关联记录不存在或已解除')
    inv = conn.execute("SELECT * FROM invoice WHERE id=?", (inv_id,)).fetchone()
    doc = conn.execute("SELECT * FROM ar_ap_doc WHERE id=?", (link['doc_id'],)).fetchone()
    if not inv or not doc:
        raise InputError('发票或单据不存在')
    assert_period_open(conn, inv['invoice_date'], '解除发票关联')
    assert_period_open(conn, doc['doc_date'], '解除该单据的发票关联')

    before = {
        'invoice_no': inv['invoice_no'], 'doc_no': doc['doc_no'],
        'amount_orig': link['amount_orig'],
        'invoiced_orig': doc['invoiced_orig'],
        'invoice_status': doc['invoice_status'],
        'doc_status': doc['doc_status'],
        'method': link['method'] if 'method' in link.keys() else 'MANUAL',
        'created_at': link['created_at'],
        'created_by': link['created_by'] if 'created_by' in link.keys() else None,
    }
    conn.execute("DELETE FROM invoice_link WHERE id=?", (link_id,))
    recalc_doc(conn, doc['id'])
    after = conn.execute("SELECT invoiced_orig, invoice_status, doc_status FROM ar_ap_doc "
                         "WHERE id=?", (doc['id'],)).fetchone()
    detail = (f"解除前：已开票 {fmt_amount(before['invoiced_orig'], 2)}、"
              f"状态 {before['invoice_status']}/{before['doc_status']}；"
              f"解除后：已开票 {fmt_amount(after['invoiced_orig'], 2)}、"
              f"状态 {after['invoice_status']}/{after['doc_status']}")
    conn.execute(
        "INSERT INTO invoice_link_log(link_id,invoice_id,doc_id,action,amount_orig,method,"
        "user_name,reason,detail) VALUES(?,?,?, 'UNLINK',?,?,?,?,?)",
        (link_id, inv_id, doc['id'], link['amount_orig'],
         (link['method'] if 'method' in link.keys() else 'MANUAL'),
         (user['name'] if user else None), reason, detail))
    return {
        'invoice_id': inv_id, 'invoice_no': inv['invoice_no'],
        'doc_id': doc['id'], 'doc_no': doc['doc_no'],
        'amount_orig': fmt_amount(link['amount_orig'], 2),
        'before': before, 'after': dict(after), 'reason': reason,
    }


def void_invoice(conn, inv_id):
    inv = conn.execute("SELECT * FROM invoice WHERE id=?", (inv_id,)).fetchone()
    if not inv:
        raise InputError('发票不存在')
    if inv['status'] != 'VALID':
        raise InputError('发票已作废')
    assert_period_open(conn, inv['invoice_date'], '作废发票')
    # 修复点：保留 invoice_link 记录（审计需要），仅置发票为 VOID；
    # recalc_doc 只统计 VALID 发票，额度会自动释放。
    docs = conn.execute(
        "SELECT d.id,d.doc_date FROM invoice_link l JOIN ar_ap_doc d ON d.id=l.doc_id "
        "WHERE l.invoice_id=?", (inv_id,)).fetchall()
    for d in docs:
        assert_period_open(conn, d['doc_date'], '作废该单据关联的发票')
    doc_ids = [d['id'] for d in docs]
    conn.execute("UPDATE invoice SET status='VOID' WHERE id=?", (inv_id,))
    for d in doc_ids:
        recalc_doc(conn, d)


# ---------------------------------------------------------------- 内部工具
def _insert_with_docno(conn, table, prefix, date_str, sql, args):
    """生成单号并插入，遇到唯一冲突自动重试（并发下的重号保护）。"""
    for attempt in range(5):
        no = next_no(conn, table, prefix, date_str)
        try:
            return conn.execute(sql, (no,) + tuple(args)).lastrowid
        except sqlite3.IntegrityError as e:
            msg = str(e)
            # 只有单号唯一冲突才重试；触发器/其他约束错误必须原样暴露，
            # 否则会被误报成"单号冲突"，掩盖真正的数据问题。
            if 'UNIQUE' in msg.upper() and 'DOC_NO' in msg.upper():
                if attempt == 4:
                    raise InputError('单据号生成冲突，请重试')
                continue
            raise InputError(f'数据校验未通过：{msg}')
    raise InputError('单据号生成冲突，请重试')


# ---------------------------------------------------------------- 序列化
def doc_dict(r):
    dp = r['dp']
    return {
        'id': r['id'], 'doc_no': r['doc_no'], 'direction': r['direction'],
        'partner_id': r['partner_id'], 'partner_name': r['partner_name'],
        'doc_date': r['doc_date'], 'due_date': r['due_date'],
        'currency_code': r['currency_code'], 'symbol': r['sym'], 'dp': dp,
        'amount_orig': fmt_amount(r['amount_orig'], dp),
        # FE-06：编辑回填用 4 位小数字符串，避免 2 位显示把金额截断
        'amount_orig_raw': fmt_amount(r['amount_orig'], 4),
        'rate': fmt_rate(r['rate']),
        'amount_base': fmt_amount(r['amount_base'], 2),
        'settled_orig': fmt_amount(r['settled_orig'], dp),
        'settled_base': fmt_amount(r['settled_base'], 2),
        'invoiced_orig': fmt_amount(r['invoiced_orig'], dp),
        'outstanding_orig': fmt_amount(r['amount_orig'] - r['settled_orig'], dp),
        'outstanding_base': fmt_amount(r['amount_base'] - r['settled_base'], 2),
        'uninvoiced_orig': fmt_amount(r['amount_orig'] - r['invoiced_orig'], dp),
        'doc_status': r['doc_status'], 'invoice_status': r['invoice_status'],
        'is_opening': r['is_opening'], 'category_id': r['category_id'],
        'category_name': r['category_name'], 'remark': r['remark'],
        'settlement_no': r['settlement_no'] or '',
        'created_at': r['created_at'], 'confirmed_at': r['confirmed_at'],
        'void_reason': r['void_reason'],
        'overdue': bool(r['due_date'] and r['due_date'] < today()
                        and r['doc_status'] in ('CONFIRMED', 'PARTIAL_SETTLED')),
    }


def txn_dict(r):
    dp = r['dp']
    return {
        'id': r['id'], 'doc_no': r['doc_no'], 'txn_type': r['txn_type'],
        'partner_id': r['partner_id'], 'partner_name': r['partner_name'],
        'account_id': r['account_id'], 'account_name': r['account_name'],
        'to_account_id': r['to_account_id'], 'to_account_name': r['to_account_name'],
        'txn_date': r['txn_date'], 'currency_code': r['currency_code'],
        'symbol': r['sym'], 'dp': dp,
        'amount_orig': fmt_amount(r['amount_orig'], dp),
        'rate': fmt_rate(r['rate']),
        'amount_base': fmt_amount(r['amount_base'], 2),
        'allocated_orig': fmt_amount(r['allocated_orig'], dp),
        'unallocated_orig': fmt_amount(r['amount_orig'] - r['allocated_orig'], dp),
        'category_name': r['category_name'], 'status': r['status'],
        'fx_diff_base': fmt_amount(r['fx_diff_base'], 2), 'remark': r['remark'],
        'payer_bank_account': r['payer_bank_account'] or '',
    }


def invoice_dict(r):
    dp = r['dp']
    return {
        'id': r['id'], 'invoice_no': r['invoice_no'], 'invoice_type': r['invoice_type'],
        'partner_id': r['partner_id'], 'partner_name': r['partner_name'],
        'invoice_date': r['invoice_date'], 'currency_code': r['currency_code'],
        'symbol': r['sym'], 'dp': dp,
        'amount_orig': fmt_amount(r['amount_orig'], dp),
        'amount_base': fmt_amount(r['amount_base'], 2),
        'tax_amount_orig': fmt_amount(r['tax_amount_orig'], dp),
        'status': r['status'], 'remark': r['remark'],
        'settlement_no': r['settlement_no'] or '',
        'linked_orig': fmt_amount(r['linked'], dp),
        'unlinked_orig': fmt_amount(r['amount_orig'] - r['linked'], dp),
        'doc_count': r['doc_count'],
    }
