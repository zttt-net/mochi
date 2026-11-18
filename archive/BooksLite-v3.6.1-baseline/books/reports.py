#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""报表查询层：只读聚合，全部以本位币为汇总口径。"""
import datetime
import time

from core import InputError, fmt_amount, mul_rate, today
from db import base_currency, current_path, get_rate


# 缓存按「账套库路径」隔离（DATA-01）：key = (db.current_path(), 逻辑 key)
_CACHE = {}
CACHE_TTL = 60


def invalidate(path=None):
    """清缓存。path=None 清全部账套；否则只清指定账套（多账套互不串账）。"""
    if path is None:
        _CACHE.clear()
        return
    for k in [k for k in _CACHE if isinstance(k, tuple) and k and k[0] == path]:
        _CACHE.pop(k, None)


def _cached(key, fn):
    now = time.time()
    k = (current_path(), key)
    hit = _CACHE.get(k)
    if hit and now - hit[0] < CACHE_TTL:
        return hit[1]
    val = fn()
    _CACHE[k] = (now, val)
    return val


def summary(conn):
    return _cached('summary', lambda: _summary_impl(conn))


def _summary_impl(conn):
    bc = base_currency(conn)
    cur = conn.execute("SELECT * FROM currency WHERE code=?", (bc,)).fetchone()

    def agg(direction, extra='', args=()):
        r = conn.execute(
            f"SELECT COALESCE(SUM(amount_base-settled_base),0) t, COUNT(*) c FROM ar_ap_doc "
            f"WHERE direction=? AND doc_status IN ('CONFIRMED','PARTIAL_SETTLED') {extra}",
            (direction,) + args).fetchone()
        return r['t'], r['c']

    ar_t, ar_c = agg('AR')
    ap_t, ap_c = agg('AP')
    ar_od, ar_odc = agg('AR', 'AND due_date < ?', (today(),))
    ap_od, ap_odc = agg('AP', 'AND due_date < ?', (today(),))

    accs = conn.execute("SELECT * FROM account ORDER BY id").fetchall()
    # 资金方向（BIZ-01）：必须按 txn_type 带方向，不能把付款/转出当流入。
    #   收款 +、付款 −、转账转出 −、转入 +、其他收支/退款按带符号金额。
    deltas = {x['account_id']: x['d'] for x in conn.execute(
        "SELECT account_id, SUM(delta) d FROM ("
        "  SELECT account_id, CASE"
        "    WHEN txn_type='RECEIPT' THEN amount_orig"
        "    WHEN txn_type IN ('PAYMENT','TRANSFER') THEN -amount_orig"
        "    ELSE amount_orig END AS delta"                    # OTHER/REFUND 按正负号
        "  FROM cash_txn WHERE status='CONFIRMED'"
        "  UNION ALL"
        "  SELECT to_account_id AS account_id, amount_orig AS delta FROM cash_txn "
        "  WHERE status='CONFIRMED' AND txn_type='TRANSFER' AND to_account_id IS NOT NULL"
        ") GROUP BY account_id")}
    ccy_meta = {x['code']: x for x in conn.execute("SELECT * FROM currency")}
    rate_cache = {}
    missing = set()

    def to_base(units, ccy):
        if ccy == bc:
            return units
        if ccy not in rate_cache:
            # 缺汇率不再让整页挂掉：按 0 计并在 warnings 里点名，用户可自行补维护
            try:
                rate_cache[ccy] = get_rate(conn, ccy, today())
            except InputError:
                rate_cache[ccy] = 0
                missing.add(ccy)
        return mul_rate(units, rate_cache[ccy])

    cash_total, acc_list = 0, []
    for a in accs:
        bal = a['opening_balance'] + deltas.get(a['id'], 0)
        if not a['is_active'] and bal == 0:
            continue
        base = to_base(bal, a['currency_code'])
        cash_total += base
        c = ccy_meta.get(a['currency_code'])
        dp = c['decimal_places'] if c else 2
        acc_list.append({'id': a['id'], 'name': a['name'], 'currency': a['currency_code'],
                         'balance': fmt_amount(bal, dp),
                         'symbol': c['symbol'] if c else '',
                         'balance_base': fmt_amount(base, 2)})

    month = today()[:7]
    # 流出取正数（BIZ-02）：PAYMENT 用 +amount_base，净额 = 流入 − 流出
    io = conn.execute(
        "SELECT COALESCE(SUM(CASE WHEN txn_type='RECEIPT' OR (txn_type IN ('OTHER','REFUND') "
        "AND amount_orig>0) THEN amount_base ELSE 0 END),0) i, "
        "COALESCE(SUM(CASE WHEN txn_type='PAYMENT' THEN amount_base "
        "WHEN txn_type IN ('OTHER','REFUND') AND amount_orig<0 THEN -amount_base "
        "ELSE 0 END),0) o "
        "FROM cash_txn WHERE status='CONFIRMED' AND substr(txn_date,1,7)=?", (month,)).fetchone()

    # 汇兑损益（BIZ-08）：期间内核销产生的汇兑差额单独汇总，不混入收支
    fx_diff = conn.execute(
        "SELECT COALESCE(SUM(a.fx_diff_base),0) v FROM allocation a "
        "JOIN cash_txn t ON t.id=a.txn_id "
        "WHERE t.status='CONFIRMED' AND substr(t.txn_date,1,7)=?", (month,)).fetchone()['v']

    un = conn.execute(
        "SELECT COALESCE(SUM(CAST(ROUND((amount_orig-allocated_orig)*rate/1000000.0) "
        "AS INTEGER)),0) v, "
        "COALESCE(SUM(CASE WHEN txn_type='RECEIPT' THEN CAST(ROUND((amount_orig-allocated_orig)"
        "*rate/1000000.0) AS INTEGER) ELSE 0 END),0) r, "
        "COALESCE(SUM(CASE WHEN txn_type='PAYMENT' THEN CAST(ROUND((amount_orig-allocated_orig)"
        "*rate/1000000.0) AS INTEGER) ELSE 0 END),0) p, "
        "COUNT(*) c FROM cash_txn WHERE status='CONFIRMED' "
        "AND txn_type IN ('RECEIPT','PAYMENT') AND amount_orig > allocated_orig").fetchone()

    pend = conn.execute(
        "SELECT COALESCE(SUM(CAST(ROUND((settled_orig-invoiced_orig)*rate/1000000.0) "
        "AS INTEGER)),0) o, COUNT(*) c FROM ar_ap_doc "
        "WHERE direction='AR' AND doc_status IN ('CONFIRMED','PARTIAL_SETTLED','SETTLED') "
        "AND settled_orig > invoiced_orig").fetchone()

    return {
        'base': {'code': bc, 'name': cur['name'], 'symbol': cur['symbol']},
        'ar': {'total': fmt_amount(ar_t, 2), 'count': ar_c,
               'overdue': fmt_amount(ar_od, 2), 'overdue_count': ar_odc},
        'ap': {'total': fmt_amount(ap_t, 2), 'count': ap_c,
               'overdue': fmt_amount(ap_od, 2), 'overdue_count': ap_odc},
        'cash': {'total': fmt_amount(cash_total, 2), 'accounts': acc_list},
        'month': {'label': month, 'inflow': fmt_amount(io['i'], 2),
                  'outflow': fmt_amount(io['o'], 2),
                  'net': fmt_amount(io['i'] - io['o'], 2)},
        'fx_diff': {'label': month, 'amount': fmt_amount(fx_diff, 2)},
        'pending_invoice': {'amount': fmt_amount(pend['o'], 2), 'count': pend['c']},
        'unallocated': {
            'amount': fmt_amount(un['v'], 2), 'count': un['c'],
            'receipt': fmt_amount(un['r'], 2), 'payment': fmt_amount(un['p'], 2)},
        'warnings': _rate_warnings(missing),
    }


def cashflow(conn, months=12):
    # 流出取正数（BIZ-02）：PAYMENT 为 +amount_base；OTHER/REFUND 负数才是流出
    rows = conn.execute(
        "SELECT substr(txn_date,1,7) m, "
        "SUM(CASE WHEN txn_type='RECEIPT' OR (txn_type IN ('OTHER','REFUND') AND amount_orig>0) "
        "THEN amount_base ELSE 0 END) i, "
        "SUM(CASE WHEN txn_type='PAYMENT' THEN amount_base "
        "WHEN txn_type IN ('OTHER','REFUND') AND amount_orig<0 THEN -amount_base "
        "ELSE 0 END) o "
        "FROM cash_txn WHERE status='CONFIRMED' GROUP BY m ORDER BY m DESC LIMIT ?",
        (months,)).fetchall()
    return {'data': [{'month': r['m'], 'inflow': fmt_amount(r['i'], 2),
                      'outflow': fmt_amount(r['o'], 2),
                      'net': fmt_amount(r['i'] - r['o'], 2)} for r in reversed(rows)]}


def aging(conn, direction='AR'):
    if direction not in ('AR', 'AP'):
        raise InputError('方向非法')
    rows = conn.execute(
        "SELECT d.*, p.name partner_name, c.decimal_places dp FROM ar_ap_doc d "
        "JOIN partner p ON p.id=d.partner_id JOIN currency c ON c.code=d.currency_code "
        "WHERE d.direction=? AND d.doc_status IN ('CONFIRMED','PARTIAL_SETTLED')",
        (direction,)).fetchall()
    buckets = {'current': 0, 'd30': 0, 'd60': 0, 'd90': 0, 'over90': 0}
    detail = []
    t = datetime.date.today()
    for r in rows:
        days = (t - datetime.date.fromisoformat(r['due_date'])).days if r['due_date'] else 0
        out = r['amount_base'] - r['settled_base']
        k = 'current' if days <= 0 else 'd30' if days <= 30 else 'd60' if days <= 60 \
            else 'd90' if days <= 90 else 'over90'
        buckets[k] += out
        detail.append({'doc_no': r['doc_no'], 'partner': r['partner_name'],
                       'due_date': r['due_date'], 'days': days,
                       'currency': r['currency_code'],
                       'outstanding': fmt_amount(r['amount_orig'] - r['settled_orig'], r['dp']),
                       'outstanding_base': fmt_amount(out, 2)})
    return {'buckets': {k: fmt_amount(v, 2) for k, v in buckets.items()},
            'total': fmt_amount(sum(buckets.values()), 2), 'detail': detail}


def quadrant(conn):
    rows = conn.execute(
        "SELECT direction, "
        "SUM(CASE WHEN invoiced_orig>0 AND settled_orig+100>=amount_orig THEN amount_base ELSE 0 END) inv_paid,"
        "SUM(CASE WHEN invoiced_orig>0 AND settled_orig+100<amount_orig THEN amount_base ELSE 0 END) inv_unpaid,"
        "SUM(CASE WHEN invoiced_orig=0 AND settled_orig+100>=amount_orig THEN amount_base ELSE 0 END) uninv_paid,"
        "SUM(CASE WHEN invoiced_orig=0 AND settled_orig+100<amount_orig THEN amount_base ELSE 0 END) uninv_unpaid "
        "FROM ar_ap_doc WHERE doc_status IN ('CONFIRMED','PARTIAL_SETTLED','SETTLED') "
        "GROUP BY direction").fetchall()
    out = {}
    for r in rows:
        out[r['direction']] = {
            'invoiced_paid': fmt_amount(r['inv_paid'], 2),
            'invoiced_unpaid': fmt_amount(r['inv_unpaid'], 2),
            'uninvoiced_paid': fmt_amount(r['uninv_paid'], 2),
            'uninvoiced_unpaid': fmt_amount(r['uninv_unpaid'], 2)}
    empty = {'invoiced_paid': '0.00', 'invoiced_unpaid': '0.00',
             'uninvoiced_paid': '0.00', 'uninvoiced_unpaid': '0.00'}
    return {'AR': out.get('AR', empty), 'AP': out.get('AP', empty)}


def currency(conn):
    doc_rows = conn.execute(
        "SELECT currency_code, direction, "
        "COALESCE(SUM(amount_orig-settled_orig),0) o, "
        "COALESCE(SUM(amount_base-settled_base),0) b FROM ar_ap_doc "
        "WHERE doc_status IN ('CONFIRMED','PARTIAL_SETTLED') "
        "GROUP BY currency_code, direction").fetchall()
    txn_rows = conn.execute(
        "SELECT currency_code, "
        "COALESCE(SUM(CASE WHEN txn_type='RECEIPT' OR (txn_type IN ('OTHER','REFUND') "
        "AND amount_orig>0) THEN amount_orig ELSE 0 END),0) in_o, "
        "COALESCE(SUM(CASE WHEN txn_type='RECEIPT' OR (txn_type IN ('OTHER','REFUND') "
        "AND amount_orig>0) THEN amount_base ELSE 0 END),0) in_b, "
        "COALESCE(SUM(CASE WHEN txn_type='PAYMENT' THEN amount_orig "
        "WHEN txn_type IN ('OTHER','REFUND') AND amount_orig<0 THEN -amount_orig "
        "ELSE 0 END),0) out_o, "
        "COALESCE(SUM(CASE WHEN txn_type='PAYMENT' THEN amount_base "
        "WHEN txn_type IN ('OTHER','REFUND') AND amount_orig<0 THEN -amount_base "
        "ELSE 0 END),0) out_b "
        "FROM cash_txn WHERE status='CONFIRMED' GROUP BY currency_code").fetchall()
    dmap = {(r['currency_code'], r['direction']): r for r in doc_rows}
    tmap = {r['currency_code']: r for r in txn_rows}
    out = []
    for c in conn.execute("SELECT * FROM currency WHERE is_active=1 ORDER BY is_base DESC, code"):
        dp = c['decimal_places']
        ar, ap, t = dmap.get((c['code'], 'AR')), dmap.get((c['code'], 'AP')), tmap.get(c['code'])
        out.append({
            'code': c['code'], 'name': c['name'], 'symbol': c['symbol'], 'dp': dp,
            'ar_orig': fmt_amount(ar['o'] if ar else 0, dp),
            'ar_base': fmt_amount(ar['b'] if ar else 0, 2),
            'ap_orig': fmt_amount(ap['o'] if ap else 0, dp),
            'ap_base': fmt_amount(ap['b'] if ap else 0, 2),
            'in_orig': fmt_amount(t['in_o'] if t else 0, dp),
            'in_base': fmt_amount(t['in_b'] if t else 0, 2),
            'out_orig': fmt_amount(t['out_o'] if t else 0, dp),
            'out_base': fmt_amount(t['out_b'] if t else 0, 2)})
    return out


def pnl(conn, start, end):
    period = _period(start, end)          # BIZ-27：起止日期顺序校验
    rows = conn.execute(
        "SELECT COALESCE(t.category_name,cat.name,'未分类') cname, "
        "SUM(CASE WHEN t.amount_orig>0 THEN t.amount_base ELSE 0 END) i, "
        "SUM(CASE WHEN t.amount_orig<0 THEN -t.amount_base ELSE 0 END) o "
        "FROM cash_txn t LEFT JOIN category cat ON cat.id=t.category_id "
        "WHERE t.status='CONFIRMED' AND t.txn_date BETWEEN ? AND ? "
        "AND t.txn_type IN ('OTHER','REFUND') "
        "GROUP BY COALESCE(t.category_name,cat.name,'未分类') ORDER BY i DESC",
        (start, end)).fetchall()
    return {'from': start, 'to': end, 'period': period,
            'data': [{'name': r['cname'], 'inflow': fmt_amount(r['i'], 2),
                      'outflow': fmt_amount(r['o'], 2)} for r in rows],
            'total_in': fmt_amount(sum(r['i'] for r in rows), 2),
            'total_out': fmt_amount(sum(r['o'] for r in rows), 2)}


# ================================================================ 财务报告
VALID_DOC = "('CONFIRMED','PARTIAL_SETTLED','SETTLED')"


def _period(start, end):
    try:
        d = (datetime.date.fromisoformat(end) - datetime.date.fromisoformat(start)).days + 1
    except ValueError:
        raise InputError('报表日期格式应为 YYYY-MM-DD')
    if d < 1:                              # BIZ-27：start>end 不能静默返回空表
        raise InputError('开始日期不能晚于结束日期')
    return {'from': start, 'to': end, 'days': d}


def _rate_warnings(codes):
    """缺汇率的币种集合 → 用户可读提示（不阻断整页渲染）。"""
    return [f'缺少 {c} 对本位币的汇率，相关金额暂按 0 计；'
            f'请到「基础资料 → 汇率」维护后再看此报表' for c in sorted(codes)]


def _pct(v, total):
    return f'{(v / total * 100):.1f}%' if total else '0.0%'


def _income_expense(conn, start, end):
    """收入/支出按类别汇总：业务单据（权责）+ 其他收支（收付），两者不重叠。"""
    inc, exp = {}, {}
    for r in conn.execute(
            f"SELECT COALESCE(d.category_name,c.name,'未分类') n, SUM(d.amount_base) v "
            f"FROM ar_ap_doc d LEFT JOIN category c ON c.id=d.category_id "
            f"WHERE d.direction='AR' AND d.doc_status IN {VALID_DOC} "
            f"AND (d.is_opening=0 OR d.is_opening IS NULL) "
            f"AND d.doc_date BETWEEN ? AND ? GROUP BY n", (start, end)):
        inc[r['n']] = inc.get(r['n'], 0) + r['v']
    for r in conn.execute(
            f"SELECT COALESCE(d.category_name,c.name,'未分类') n, SUM(d.amount_base) v "
            f"FROM ar_ap_doc d LEFT JOIN category c ON c.id=d.category_id "
            f"WHERE d.direction='AP' AND d.doc_status IN {VALID_DOC} "
            f"AND (d.is_opening=0 OR d.is_opening IS NULL) "
            f"AND d.doc_date BETWEEN ? AND ? GROUP BY n", (start, end)):
        exp[r['n']] = exp.get(r['n'], 0) + r['v']
    for r in conn.execute(
            "SELECT COALESCE(t.category_name,c.name,'未分类') n, SUM(t.amount_base) v FROM cash_txn t "
            "LEFT JOIN category c ON c.id=t.category_id "
            "WHERE t.status='CONFIRMED' AND t.txn_type IN ('OTHER','REFUND') "
            "AND t.txn_date BETWEEN ? AND ? GROUP BY n, CASE WHEN t.amount_orig>0 THEN 1 ELSE 0 END",
            (start, end)):
        if r['v'] > 0:
            inc[r['n']] = inc.get(r['n'], 0) + r['v']
        else:
            exp[r['n']] = exp.get(r['n'], 0) + abs(r['v'])
    return inc, exp


def pnl_report(conn, start, end):
    inc, exp = _income_expense(conn, start, end)
    ti = sum(inc.values())
    te = sum(exp.values())
    # 汇兑损益（BIZ-08）：单独成行，不混入收入/支出（避免重复计税口径）
    fx = conn.execute(
        "SELECT COALESCE(SUM(a.fx_diff_base),0) v FROM allocation a "
        "JOIN cash_txn t ON t.id=a.txn_id "
        "WHERE t.status='CONFIRMED' AND t.txn_date BETWEEN ? AND ?",
        (start, end)).fetchone()['v']
    rows = []
    for name, v in sorted(inc.items(), key=lambda x: -x[1]):
        rows.append({'name': name, 'direction': '收入', 'amount': fmt_amount(v, 2),
                     'share': _pct(v, ti)})
    for name, v in sorted(exp.items(), key=lambda x: -x[1]):
        rows.append({'name': name, 'direction': '支出', 'amount': fmt_amount(v, 2),
                     'share': _pct(v, te)})
    rows.append({'name': '汇兑损益', 'direction': '汇兑', 'amount': fmt_amount(fx, 2),
                 'share': '—'})
    return {
        'kind': 'pnl', 'title': '收支汇总表', 'subtitle': '按类别汇总收入与支出',
        'columns': [{'key': 'name', 'label': '类别', 'align': 'left'},
                    {'key': 'direction', 'label': '方向', 'align': 'left'},
                    {'key': 'amount', 'label': '金额（本位币）', 'align': 'right'},
                    {'key': 'share', 'label': '占同类比', 'align': 'right'}],
        'rows': rows,
        'totals': [{'label': '收入合计', 'value': fmt_amount(ti, 2)},
                   {'label': '支出合计', 'value': fmt_amount(te, 2)},
                   {'label': '净额', 'value': fmt_amount(ti - te, 2)},
                   {'label': '汇兑损益（不计入收支）', 'value': fmt_amount(fx, 2)}],
        'note': '收入含应收单与其他收入流水；支出含应付单与其他支出流水，两者不重复计算。'
                '汇兑损益=外币核销产生的本位币差额，单独列示，不计入收入/支出。',
        'period': _period(start, end),
    }


def _open_as_of(conn, direction, as_of, overdue_only=False):
    """截至 as_of 的未结余额（本位币）。

    BIZ-03：核销额只计「收付款单日期 <= as_of」的部分——之前的实现用单据当前
    settled_base，会把期后收款抵掉历史应收，历史余额表无法对账。
    """
    sql = (f"SELECT d.amount_base, d.rate, "
           f"COALESCE((SELECT SUM(a.amount_orig) FROM allocation a "
           f"          JOIN cash_txn t ON t.id=a.txn_id "
           f"          WHERE a.doc_id=d.id AND t.txn_date<=?),0) settled "
           f"FROM ar_ap_doc d WHERE d.direction=? AND d.doc_status IN {VALID_DOC} "
           f"AND d.doc_date<=?")
    args = [as_of, direction, as_of]
    if overdue_only:
        sql += " AND d.due_date < ?"
        args.append(as_of)
    return sum(r['amount_base'] - mul_rate(r['settled'], r['rate'])
               for r in conn.execute(sql, args))


def balance_report(conn, as_of):
    ar = _open_as_of(conn, 'AR', as_of)
    ap = _open_as_of(conn, 'AP', as_of)
    # 逾期口径同样用 as_of（BIZ-03），而不是系统今天
    overdue = _open_as_of(conn, 'AR', as_of, overdue_only=True)

    # 现金/账户余额只计 txn_date<=as_of 的流水，且同样按类型带方向（BIZ-01/03）
    deltas = {x['account_id']: x['d'] for x in conn.execute(
        "SELECT account_id, SUM(delta) d FROM ("
        "  SELECT account_id, CASE"
        "    WHEN txn_type='RECEIPT' THEN amount_orig"
        "    WHEN txn_type IN ('PAYMENT','TRANSFER') THEN -amount_orig"
        "    ELSE amount_orig END AS delta"
        "  FROM cash_txn WHERE status='CONFIRMED' AND txn_date<=?"
        "  UNION ALL"
        "  SELECT to_account_id AS account_id, amount_orig AS delta FROM cash_txn "
        "  WHERE status='CONFIRMED' AND txn_type='TRANSFER' AND to_account_id IS NOT NULL "
        "  AND txn_date<=?"
        ") GROUP BY account_id", (as_of, as_of))}
    bc = base_currency(conn)
    cash = 0
    rate_cache, missing = {}, set()
    for a in conn.execute("SELECT * FROM account"):
        bal = a['opening_balance'] + deltas.get(a['id'], 0)
        if not a['is_active'] and bal == 0:
            continue
        if a['currency_code'] == bc:
            cash += bal
        else:
            if a['currency_code'] not in rate_cache:
                try:
                    rate_cache[a['currency_code']] = get_rate(conn, a['currency_code'], as_of)
                except InputError:
                    rate_cache[a['currency_code']] = 0
                    missing.add(a['currency_code'])
            cash += mul_rate(bal, rate_cache[a['currency_code']])

    rows = [
        {'name': '应收账款', 'amount': fmt_amount(ar, 2), 'note': '客户尚未支付的金额',
         'drill': {'dir': 'AR', 'filter': 'open'}},
        {'name': '其中：已逾期', 'amount': fmt_amount(overdue, 2), 'note': '已过到期日',
         'drill': {'dir': 'AR', 'filter': 'overdue'}},
        {'name': '应付账款', 'amount': fmt_amount(ap, 2), 'note': '我方尚未支付的金额',
         'drill': {'dir': 'AP', 'filter': 'open'}},
        {'name': '净头寸（应收−应付）', 'amount': fmt_amount(ar - ap, 2), 'note': '不含资金账户'},
        {'name': '现金及存款', 'amount': fmt_amount(cash, 2), 'note': '各账户余额折本位币'},
    ]
    return {
        'kind': 'balance', 'title': '应收应付余额表', 'subtitle': f'截至 {as_of}',
        'columns': [{'key': 'name', 'label': '项目', 'align': 'left'},
                    {'key': 'amount', 'label': '金额（本位币）', 'align': 'right'},
                    {'key': 'note', 'label': '说明', 'align': 'left'}],
        'rows': rows,
        'totals': [{'label': '应收', 'value': fmt_amount(ar, 2)},
                   {'label': '应付', 'value': fmt_amount(ap, 2)},
                   {'label': '净头寸+存款', 'value': fmt_amount(ar - ap + cash, 2)}],
        'note': '余额口径：单据金额减截至该日已核销金额，按单据记账汇率折算；'
                '现金仅计该日及之前的流水，外币账户按该日汇率折算。',
        'period': {'to': as_of},
        'warnings': _rate_warnings(missing),
    }


def invoice_report(conn, start, end):
    """开票情况表（BIZ-11）。

    行集合 = 期间内有销项发票「或」有应收单的往来单位（LEFT JOIN 语义），
    只从单据侧生成行会漏掉「有票无单」的单位。
    列口径互不重叠：
      invoiced  期间销项发票金额（本位币）
      uninvoiced 期间应收单未开票部分 = (amount_orig-invoiced_orig)×单据汇率
      pending   已收款未开票（settled>invoiced 的部分），参考列，不参与相加
      coverage  invoiced ÷ 期间单据总额，超过 100% 截到 100%
    """
    issued = {r['partner_id']: r['v'] for r in conn.execute(
        "SELECT partner_id, SUM(amount_base) v FROM invoice "
        "WHERE invoice_type='OUTPUT' AND status='VALID' AND invoice_date BETWEEN ? AND ? "
        "GROUP BY partner_id", (start, end))}

    agg = {}
    for d in conn.execute(
            f"SELECT partner_id, amount_orig, invoiced_orig, settled_orig, rate, amount_base "
            f"FROM ar_ap_doc WHERE direction='AR' AND doc_status IN {VALID_DOC} "
            f"AND doc_date BETWEEN ? AND ?", (start, end)):
        x = agg.setdefault(d['partner_id'], {'amt': 0, 'unin': 0, 'pend': 0})
        x['amt'] += d['amount_base']
        x['unin'] += mul_rate(d['amount_orig'] - d['invoiced_orig'], d['rate'])
        if d['settled_orig'] > d['invoiced_orig']:
            x['pend'] += mul_rate(d['settled_orig'] - d['invoiced_orig'], d['rate'])

    names = {r['id']: r['name'] for r in conn.execute("SELECT id,name FROM partner")}

    rows = []
    t_iss = t_unin = t_pend = t_doc = 0
    for pid in sorted(set(issued) | set(agg)):
        iss = issued.get(pid, 0)
        a = agg.get(pid, {'amt': 0, 'unin': 0, 'pend': 0})
        if not (iss or a['amt']):
            continue
        t_iss += iss
        t_unin += a['unin']
        t_pend += a['pend']
        t_doc += a['amt']
        if a['amt']:
            cov = _pct(min(iss / a['amt'], 1.0), 1.0)     # 超 100% 截到 100%
        else:
            cov = '—'                                    # 无期间单据，覆盖率无定义
        rows.append({'name': names.get(pid, '-'),
                     'invoiced': fmt_amount(iss, 2),
                     'uninvoiced': fmt_amount(a['unin'], 2),
                     'pending': fmt_amount(a['pend'], 2),
                     'coverage': cov})
    rows.sort(key=lambda x: -float(x['uninvoiced'].replace(',', '')))
    return {
        'kind': 'invoice', 'title': '开票情况表', 'subtitle': '按往来单位汇总开票进度',
        'columns': [{'key': 'name', 'label': '往来单位', 'align': 'left'},
                    {'key': 'invoiced', 'label': '已开票（期间发票）', 'align': 'right'},
                    {'key': 'uninvoiced', 'label': '未开票（期间单据）', 'align': 'right'},
                    {'key': 'pending', 'label': '已收款未开票（参考）', 'align': 'right'},
                    {'key': 'coverage', 'label': '开票覆盖率', 'align': 'right'}],
        'rows': rows,
        'totals': [{'label': '已开票', 'value': fmt_amount(t_iss, 2)},
                   {'label': '未开票', 'value': fmt_amount(t_unin, 2)},
                   {'label': '已收款未开票（参考）', 'value': fmt_amount(t_pend, 2)},
                   {'label': '期间单据总额', 'value': fmt_amount(t_doc, 2)}],
        'note': '行=期间内有销项发票或有应收单的往来单位；已开票=期间销项发票金额，'
                '未开票=期间应收单未开票部分（单据汇率折算），两者口径互不重叠；'
                '已收款未开票为参考列，不与前两列相加；覆盖率=已开票÷期间单据总额，上限 100%。',
        'period': _period(start, end),
    }


def cashflow_report(conn, start, end):
    # 期初 = 账户期初余额 + 起始日之前的带方向流水（BIZ-01/BIZ-03）
    deltas = {x['account_id']: x['d'] for x in conn.execute(
        "SELECT account_id, SUM(delta) d FROM ("
        "  SELECT account_id, CASE"
        "    WHEN txn_type='RECEIPT' THEN amount_orig"
        "    WHEN txn_type IN ('PAYMENT','TRANSFER') THEN -amount_orig"
        "    ELSE amount_orig END AS delta"
        "  FROM cash_txn WHERE status='CONFIRMED' AND txn_date<?"
        "  UNION ALL"
        "  SELECT to_account_id AS account_id, amount_orig AS delta FROM cash_txn "
        "  WHERE status='CONFIRMED' AND txn_type='TRANSFER' AND to_account_id IS NOT NULL "
        "  AND txn_date<?"
        ") GROUP BY account_id", (start, start))}
    bc = base_currency(conn)
    opening = 0
    rate_cache, missing = {}, set()
    for a in conn.execute("SELECT * FROM account"):
        bal = a['opening_balance'] + deltas.get(a['id'], 0)
        if not a['is_active'] and bal == 0:
            continue
        if a['currency_code'] == bc:
            opening += bal
        else:
            if a['currency_code'] not in rate_cache:
                try:
                    rate_cache[a['currency_code']] = get_rate(conn, a['currency_code'], start)
                except InputError:
                    rate_cache[a['currency_code']] = 0
                    missing.add(a['currency_code'])
            opening += mul_rate(bal, rate_cache[a['currency_code']])

    # 流出取正数（BIZ-02），转账不计入流入/流出
    rows = conn.execute(
        "SELECT substr(txn_date,1,7) m, "
        "SUM(CASE WHEN txn_type='RECEIPT' OR (txn_type IN ('OTHER','REFUND') AND amount_orig>0) "
        "THEN amount_base ELSE 0 END) i, "
        "SUM(CASE WHEN txn_type='PAYMENT' THEN amount_base "
        "WHEN txn_type IN ('OTHER','REFUND') AND amount_orig<0 THEN -amount_base "
        "ELSE 0 END) o FROM cash_txn WHERE status='CONFIRMED' "
        "AND txn_date BETWEEN ? AND ? GROUP BY m ORDER BY m", (start, end)).fetchall()

    out, running = [], opening
    for r in rows:
        running += r['i'] - r['o']
        out.append({'month': r['m'], 'inflow': fmt_amount(r['i'], 2),
                    'outflow': fmt_amount(r['o'], 2), 'net': fmt_amount(r['i'] - r['o'], 2),
                    'balance': fmt_amount(running, 2)})
    return {
        'kind': 'cashflow', 'title': '现金流量表', 'subtitle': '按月汇总资金进出',
        'columns': [{'key': 'month', 'label': '月份', 'align': 'left'},
                    {'key': 'inflow', 'label': '流入', 'align': 'right'},
                    {'key': 'outflow', 'label': '流出', 'align': 'right'},
                    {'key': 'net', 'label': '净额', 'align': 'right'},
                    {'key': 'balance', 'label': '期末资金', 'align': 'right'}],
        'rows': out,
        'totals': [{'label': '期初资金', 'value': fmt_amount(opening, 2)},
                   {'label': '本期净额', 'value': fmt_amount(running - opening, 2)},
                   {'label': '期末资金', 'value': fmt_amount(running, 2)}],
        'note': '转账不计入流入流出，仅影响账户间分布。',
        'period': _period(start, end),
        'warnings': _rate_warnings(missing),
    }


def financial(conn, kind, start, end):
    if kind == 'pnl':
        return pnl_report(conn, start, end)
    if kind == 'balance':
        return balance_report(conn, end)
    if kind == 'invoice':
        return invoice_report(conn, start, end)
    if kind == 'cashflow':
        return cashflow_report(conn, start, end)
    raise InputError('报表类型非法')


# ================================================================ 财务分析
def analysis(conn, start, end):
    p = _period(start, end)
    inc, exp = _income_expense(conn, start, end)
    ti, te = sum(inc.values()), sum(exp.values())

    def owed(direction):
        return conn.execute(
            f"SELECT COALESCE(SUM(amount_base-settled_base),0) v FROM ar_ap_doc "
            f"WHERE direction=? AND doc_status IN {VALID_DOC}", (direction,)).fetchone()['v']

    ar_bal, ap_bal = owed('AR'), owed('AP')
    overdue = conn.execute(
        "SELECT COALESCE(SUM(amount_base-settled_base),0) v FROM ar_ap_doc "
        "WHERE direction='AR' AND doc_status IN ('CONFIRMED','PARTIAL_SETTLED') AND due_date<?",
        (today(),)).fetchone()['v']

    invoiced = conn.execute(
        "SELECT COALESCE(SUM(amount_base),0) v FROM invoice "
        "WHERE invoice_type='OUTPUT' AND status='VALID' AND invoice_date BETWEEN ? AND ?",
        (start, end)).fetchone()['v']
    ar_occur = conn.execute(
        f"SELECT COALESCE(SUM(amount_base),0) v FROM ar_ap_doc WHERE direction='AR' "
        f"AND doc_status IN {VALID_DOC} AND doc_date BETWEEN ? AND ?",
        (start, end)).fetchone()['v']

    dso = ar_bal / ti * p['days'] if ti else 0
    dpo = ap_bal / te * p['days'] if te else 0
    overdue_rate = overdue / ar_bal if ar_bal else 0
    coverage = invoiced / ar_occur if ar_occur else 0

    turn = conn.execute(
        "SELECT AVG(julianday(a.created_at) - julianday(d.doc_date)) v FROM allocation a "
        "JOIN ar_ap_doc d ON d.id=a.doc_id "
        "WHERE d.direction='AR' AND a.created_at BETWEEN ? AND ?",
        (start, end + ' 23:59:59')).fetchone()['v']

    top_customers = conn.execute(
        f"SELECT p.name n, SUM(d.amount_base) v FROM ar_ap_doc d JOIN partner p ON p.id=d.partner_id "
        f"WHERE d.direction='AR' AND d.doc_status IN {VALID_DOC} AND d.doc_date BETWEEN ? AND ? "
        f"GROUP BY p.id ORDER BY v DESC LIMIT 5", (start, end)).fetchall()
    cust_total = ar_occur or 1
    concentration = sum(r['v'] for r in top_customers) / cust_total

    aging = conn.execute(
        f"SELECT "
        f"COALESCE(SUM(CASE WHEN due_date>=? THEN amount_base-settled_base ELSE 0 END),0) cur, "
        f"COALESCE(SUM(CASE WHEN due_date<? AND due_date>=date(?, '-30 day') THEN amount_base-settled_base ELSE 0 END),0) d30, "
        f"COALESCE(SUM(CASE WHEN due_date<date(?, '-30 day') AND due_date>=date(?, '-60 day') THEN amount_base-settled_base ELSE 0 END),0) d60, "
        f"COALESCE(SUM(CASE WHEN due_date<date(?, '-60 day') THEN amount_base-settled_base ELSE 0 END),0) over60 "
        f"FROM ar_ap_doc WHERE direction='AR' AND doc_status IN ('CONFIRMED','PARTIAL_SETTLED')",
        (today(), today(), today(), today(), today(), today())).fetchone()

    monthly = conn.execute(
        "SELECT substr(doc_date,1,7) m, "
        "SUM(CASE WHEN direction='AR' THEN amount_base ELSE 0 END) i, "
        "SUM(CASE WHEN direction='AP' THEN amount_base ELSE 0 END) o "
        f"FROM ar_ap_doc WHERE doc_status IN {VALID_DOC} AND doc_date BETWEEN ? AND ? "
        "GROUP BY m ORDER BY m", (start, end)).fetchall()

    mix = sorted(exp.items(), key=lambda x: -x[1])[:5]

    top_groups = conn.execute(
        "SELECT COALESCE(g.name,'未分组') n, SUM(d.amount_base) v FROM ar_ap_doc d "
        "JOIN partner p ON p.id=d.partner_id "
        "LEFT JOIN partner_group g ON g.id=p.group_id "
        f"WHERE d.direction='AR' AND d.doc_status IN {VALID_DOC} "
        "AND d.doc_date BETWEEN ? AND ? GROUP BY n ORDER BY v DESC LIMIT 5",
        (start, end)).fetchall()

    kpis = [
        {'label': '本期收入', 'value': fmt_amount(ti, 2), 'unit': '元',
         'hint': '应收单 + 其他收入'},
        {'label': '本期支出', 'value': fmt_amount(te, 2), 'unit': '元',
         'hint': '应付单 + 其他支出'},
        {'label': '净额', 'value': fmt_amount(ti - te, 2), 'unit': '元',
         'hint': '收入 − 支出', 'tone': 'green' if ti - te >= 0 else 'red'},
        {'label': '应收周转天数', 'value': f'{dso:.0f}', 'unit': '天',
         'hint': '应收余额 ÷ 本期收入 × 天数'},
        {'label': '应付周转天数', 'value': f'{dpo:.0f}', 'unit': '天',
         'hint': '应付余额 ÷ 本期支出 × 天数'},
        {'label': '逾期率', 'value': f'{overdue_rate * 100:.1f}', 'unit': '%',
         'hint': '逾期应收 ÷ 应收余额', 'tone': 'red' if overdue_rate > 0.2 else ''},
        {'label': '开票覆盖率', 'value': f'{coverage * 100:.1f}', 'unit': '%',
         'hint': '已开票 ÷ 应收发生额'},
        {'label': '平均回款天数', 'value': f'{turn:.0f}' if turn else '—', 'unit': '天',
         'hint': '核销日 − 单据日'},
    ]
    return {
        'period': p,
        'kpis': kpis,
        'concentration': f'{concentration * 100:.1f}%',
        'charts': {
            'monthly': [{'month': r['m'], 'income': fmt_amount(r['i'], 2),
                         'expense': fmt_amount(r['o'], 2)} for r in monthly],
            'aging': {'未到期': fmt_amount(aging['cur'], 2),
                      '1-30天': fmt_amount(aging['d30'], 2),
                      '31-60天': fmt_amount(aging['d60'], 2),
                      '60天以上': fmt_amount(aging['over60'], 2)},
            'expense_mix': [{'name': n, 'value': fmt_amount(v, 2)} for n, v in mix],
            'top_customers': [{'name': r['n'], 'value': fmt_amount(r['v'], 2)}
                              for r in top_customers],
            'group_mix': [{'name': r['n'], 'value': fmt_amount(r['v'], 2)}
                          for r in top_groups],
        },
    }
