#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""导入导出：Excel 模板、历史单据/流水批量导入、台账与往来对账单导出。"""
import csv
import datetime
import io
import json
import os
import re
import secrets
import urllib.parse

from core import InputError, add_days, fmt_amount, fmt_rate, parse_amount, parse_date, today
from db import base_currency, cfg
import reports
import services
import xlsx

DOC_STATUS_CN = {'DRAFT': '草稿', 'CONFIRMED': '已确认', 'PARTIAL_SETTLED': '部分结清',
                'SETTLED': '已结清', 'CLOSED': '已关闭', 'VOID': '已作废'}
TXN_CN = {'RECEIPT': '收款', 'PAYMENT': '付款', 'TRANSFER': '转账',
          'OTHER': '其他收支', 'REFUND': '退款'}

DOC_HEADERS = ['方向', '业务日期', '往来单位', '币种', '金额', '汇率', '到期日', '分类', '备注',
               '结算单号']
TXN_HEADERS = ['类型', '日期', '往来单位', '账户', '币种', '金额', '分类', '备注']

ALIASES = {
    '方向': 'direction', '类型': 'type', '业务日期': 'date', '日期': 'date',
    '往来单位': 'partner', '客户': 'partner', '供应商': 'partner',
    '币种': 'ccy', '金额': 'amount', '汇率': 'rate', '到期日': 'due',
    '分类': 'category', '类别': 'category', '备注': 'remark',
    '账户': 'account', '资金账户': 'account',
    '结算单号': 'settlement_no', '结算单': 'settlement_no',
}

TXN_MAP = {'收款': 'RECEIPT', '付款': 'PAYMENT', '其他收支': 'OTHER',
           '其他': 'OTHER', '转账': 'TRANSFER'}
DIR_MAP = {'应收': 'AR', '应付': 'AP', 'AR': 'AR', 'AP': 'AP'}

MAX_IMPORT_ROWS = 2000


def _norm(s):
    return re.sub(r'\s+', '', str(s or '')).replace('（', '').replace('）', '')


def _header_map(row):
    out = {}
    for i, cell in enumerate(row):
        key = ALIASES.get(_norm(cell))
        if key and key not in out:
            out[key] = i
    return out


def _cell(row, idx):
    if idx is None or idx >= len(row):
        return None
    v = row[idx]
    return None if isinstance(v, str) and v.strip() == '' else v


def _date(v, field='日期'):
    if isinstance(v, (int, float)) and 20000 < v < 80000:
        # Excel 序列日期（1899-12-30 起）
        return (datetime.date(1899, 12, 30) + datetime.timedelta(days=int(v))).isoformat()
    if isinstance(v, datetime.datetime):
        return v.date().isoformat()
    if isinstance(v, datetime.date):
        return v.isoformat()
    s = str(v).strip().replace('/', '-').replace('.', '-')
    m = re.match(r'^(\d{4})-(\d{1,2})-(\d{1,2})', s)
    if m:
        try:
            return datetime.date(int(m.group(1)), int(m.group(2)), int(m.group(3))).isoformat()
        except ValueError:
            raise InputError(f'{field}不是有效日期：{v!r}')
    raise InputError(f'{field}格式无法识别：{v!r}')


def _amount(v, field='金额', allow_negative=False):
    if isinstance(v, (int, float)):
        return parse_amount(str(v), field, allow_negative=allow_negative)
    return parse_amount(v, field, allow_negative=allow_negative)


def _find_partner(conn, name, direction, auto_create):
    name = str(name or '').strip()
    if not name:
        raise InputError('往来单位不能为空')
    row = conn.execute("SELECT id FROM partner WHERE name=?", (name,)).fetchone()
    if row:
        return row['id']
    if not auto_create:
        raise InputError(f'往来单位「{name}」不存在（可勾选自动创建）')
    ptype = 'CUSTOMER' if direction == 'AR' else 'SUPPLIER'
    return conn.execute(
        "INSERT INTO partner(name,partner_type,default_currency,default_credit_days) "
        "VALUES(?,?,?,30)", (name, ptype, base_currency(conn))).lastrowid


def _find_category(conn, name):
    if not name:
        return None
    row = conn.execute("SELECT id FROM category WHERE name=?", (str(name).strip(),)).fetchone()
    return row['id'] if row else None


def _find_account(conn, name):
    name = str(name or '').strip()
    if not name:
        raise InputError('资金账户不能为空')
    row = conn.execute("SELECT * FROM account WHERE name=?", (name,)).fetchone()
    if not row:
        raise InputError(f'资金账户「{name}」不存在，请先在基础资料中创建')
    return row


# ---------------------------------------------------------------- 导入去重键
def _doc_key(direction, doc_date, partner_name, ccy, amount_str, due_date, remark):
    """单据业务键：用于导入幂等（BIZ-18）。同一业务键视为已导入，跳过。"""
    return (direction, doc_date, _norm(partner_name), str(ccy or '').upper(),
            amount_str, due_date or '', str(remark or ''))


def _existing_doc_keys(conn):
    out = set()
    for r in conn.execute(
            "SELECT d.direction, d.doc_date, p.name partner_name, d.currency_code, "
            "d.amount_orig, d.due_date, d.remark FROM ar_ap_doc d "
            "JOIN partner p ON p.id=d.partner_id"):
        out.add(_doc_key(r['direction'], r['doc_date'], r['partner_name'],
                         r['currency_code'], fmt_amount(r['amount_orig']),
                         r['due_date'], r['remark']))
    return out


def _default_due(conn, partner_name, doc_date):
    """导入行未填到期日时，create_doc 会按往来单位信用天数生成到期日；
    去重键必须用同一口径，否则重复导入会漏判。"""
    row = conn.execute("SELECT default_credit_days FROM partner WHERE name=?",
                       (str(partner_name or '').strip(),)).fetchone()
    days = row['default_credit_days'] if row and row['default_credit_days'] is not None else 30
    return add_days(doc_date, days)


def _txn_key(txn_type, txn_date, partner_name, account_id, ccy, amount_str, remark):
    return (txn_type, txn_date, _norm(partner_name), int(account_id),
            str(ccy or '').upper(), amount_str, str(remark or ''))


def _existing_txn_keys(conn):
    out = set()
    for r in conn.execute(
            "SELECT t.txn_type, t.txn_date, p.name partner_name, t.account_id, "
            "t.currency_code, t.amount_orig, t.remark FROM cash_txn t "
            "LEFT JOIN partner p ON p.id=t.partner_id"):
        out.add(_txn_key(r['txn_type'], r['txn_date'], r['partner_name'],
                         r['account_id'], r['currency_code'],
                         fmt_amount(r['amount_orig']), r['remark']))
    return out


# ---------------------------------------------------------------- 模板
def template(kind):
    if kind == 'docs':
        rows = [DOC_HEADERS,
                ['应收', '2026-01-15', '星河科技（深圳）有限公司', 'CNY', 120000, '', '2026-02-14',
                 '技术服务收入', '示例行，导入前请删除', ''],
                ['应付', '2026-01-20', '华信印刷有限公司', 'USD', 3200, 7.20, '', '外包服务', '', '']]
        return xlsx.build_xlsx([('应收应付导入模板', rows)]), '应收应付导入模板.xlsx'
    if kind == 'txns':
        rows = [TXN_HEADERS,
                ['收款', '2026-01-16', '星河科技（深圳）有限公司', '招商银行 · 基本户', 'CNY',
                 50000, '技术服务收入', '示例行，导入前请删除'],
                ['其他收支', '2026-01-18', '', '现金', 'CNY', -1200, '办公费', '支出填负数']]
        return xlsx.build_xlsx([('资金流水导入模板', rows)]), '资金流水导入模板.xlsx'
    if kind == 'bank':
        rows = [['交易日期', '交易流水号', '对方户名', '摘要', '收入', '支出', '余额'],
                ['2026-01-05', 'SN202601050001', '星河科技（深圳）有限公司', '货款',
                 50000, '', 150000],
                ['2026-01-08', 'SN202601080002', '华信印刷有限公司', '印刷费',
                 '', 3200, 146800]]
        return xlsx.build_xlsx([('银行流水导入模板', rows)]), '银行流水导入模板.xlsx'
    if kind == 'tax':
        rows = [['发票号码', '数电发票号码', '销方名称', '购买方名称', '开票日期',
                 '价税合计', '税额', '发票票种', '发票状态', '是否正数发票'],
                ['', '23312000000094200001', '上海XX国际贸易有限公司',
                 '上海盒马物联网有限公司', '2023-10-08', 8051.47, 926.28,
                 '数电发票（增值税专用发票）', '正常', '是']]
        return xlsx.build_xlsx([('税局发票导入模板', rows)]), '税局发票导入模板.xlsx'
    raise InputError('模板类型非法')


# ---------------------------------------------------------------- 导入
def _read_rows(data, filename):
    rows = xlsx.read_table(data, filename)
    rows = [r for r in rows if r and any(str(c).strip() for c in r if c is not None)]
    if len(rows) < 2:
        raise InputError('文件没有数据行')
    if len(rows) - 1 > MAX_IMPORT_ROWS:
        raise InputError(f'单次最多导入 {MAX_IMPORT_ROWS} 行')
    return rows


def import_docs(conn, data, filename='', auto_create=True, confirm=False, is_opening=False,
                user=None):
    rows = _read_rows(data, filename)
    hm = _header_map(rows[0])
    for need, label in (('direction', '方向'), ('date', '业务日期'),
                        ('partner', '往来单位'), ('amount', '金额')):
        if need not in hm:
            raise InputError(f'缺少必需列：{label}')

    errors, parsed = [], []
    for i, row in enumerate(rows[1:], start=2):
        try:
            raw_dir = _norm(_cell(row, hm['direction']))
            direction = DIR_MAP.get(raw_dir)
            if not direction:
                raise InputError('方向只能填「应收」或「应付」')
            ccy = str(_cell(row, hm.get('ccy')) or base_currency(conn)).strip().upper()
            rate_cell = _cell(row, hm.get('rate'))
            partner_name = str(_cell(row, hm['partner']) or '').strip()
            if not partner_name:
                raise InputError('往来单位不能为空')
            parsed.append({
                'direction': direction,
                'doc_date': _date(_cell(row, hm['date']), '业务日期'),
                'partner_name': partner_name,
                'currency_code': ccy,
                'amount_orig': fmt_amount(_amount(_cell(row, hm['amount']))),
                'rate': (str(rate_cell).strip() if rate_cell is not None else None),
                'due_date': (_date(_cell(row, hm.get('due')), '到期日')
                             if _cell(row, hm.get('due')) else None),
                'category_name': _cell(row, hm.get('category')),
                'remark': str(_cell(row, hm.get('remark')) or ''),
            })
        except InputError as e:
            errors.append(f'第 {i} 行：{e}')

    if errors:
        raise InputError('导入失败，共 %d 处问题：\n%s' % (len(errors), '\n'.join(errors[:20])))

    # BIZ-18：按业务键去重，同一文件重复导入不会重复入账
    existing = _existing_doc_keys(conn)
    seen, pending, skipped = set(), [], 0
    for p in parsed:
        due_for_key = p['due_date'] or _default_due(conn, p['partner_name'], p['doc_date'])
        key = _doc_key(p['direction'], p['doc_date'], p['partner_name'],
                       p['currency_code'], p['amount_orig'], due_for_key, p['remark'])
        if key in existing or key in seen:
            skipped += 1
            continue
        seen.add(key)
        pending.append(p)

    conn.execute('SAVEPOINT imp')
    try:
        created = 0
        for p in pending:
            pid = _find_partner(conn, p['partner_name'], p['direction'], auto_create)
            did = services.create_doc(conn, {
                'direction': p['direction'], 'partner_id': pid, 'doc_date': p['doc_date'],
                'due_date': p['due_date'], 'currency_code': p['currency_code'],
                'amount_orig': p['amount_orig'], 'rate': p['rate'],
                'category_id': _find_category(conn, p['category_name']),
                'remark': p['remark'], 'is_opening': bool(is_opening)}, user=user)
            if confirm:
                services.confirm_doc(conn, did, user=user)
            created += 1
        conn.execute('RELEASE imp')
    except Exception:
        conn.execute('ROLLBACK TO imp')
        conn.execute('RELEASE imp')
        raise
    return {'created': created, 'skipped': skipped, 'confirmed': bool(confirm)}


def import_txns(conn, data, filename='', auto_create=True, user=None):
    rows = _read_rows(data, filename)
    hm = _header_map(rows[0])
    for need, label in (('type', '类型'), ('date', '日期'),
                        ('account', '账户'), ('amount', '金额')):
        if need not in hm:
            raise InputError(f'缺少必需列：{label}')

    errors, parsed = [], []
    for i, row in enumerate(rows[1:], start=2):
        try:
            t = TXN_MAP.get(_norm(_cell(row, hm['type'])))
            if not t:
                raise InputError('类型只能填 收款/付款/其他收支')
            acc = _find_account(conn, _cell(row, hm['account']))
            ccy = str(_cell(row, hm.get('ccy')) or acc['currency_code']).strip().upper()
            if ccy != acc['currency_code']:
                raise InputError(f'币种 {ccy} 与账户币种 {acc["currency_code"]} 不一致')
            parsed.append({
                'txn_type': t,
                'txn_date': _date(_cell(row, hm['date']), '日期'),
                'partner_name': str(_cell(row, hm['partner']) or '').strip(),
                'account_id': acc['id'],
                'currency_code': ccy,
                'amount_orig': fmt_amount(_amount(_cell(row, hm['amount']),
                                                 allow_negative=(t == 'OTHER'))),
                'category_name': _cell(row, hm.get('category')),
                'remark': str(_cell(row, hm.get('remark')) or ''),
            })
        except InputError as e:
            errors.append(f'第 {i} 行：{e}')

    if errors:
        raise InputError('导入失败，共 %d 处问题：\n%s' % (len(errors), '\n'.join(errors[:20])))

    # BIZ-18：流水导入同样按业务键去重
    existing = _existing_txn_keys(conn)
    seen, pending, skipped = set(), [], 0
    for p in parsed:
        key = _txn_key(p['txn_type'], p['txn_date'], p['partner_name'],
                       p['account_id'], p['currency_code'], p['amount_orig'], p['remark'])
        if key in existing or key in seen:
            skipped += 1
            continue
        seen.add(key)
        pending.append(p)

    conn.execute('SAVEPOINT imp')
    try:
        created = 0
        for p in pending:
            pid = None
            if p['partner_name']:
                pid = _find_partner(conn, p['partner_name'],
                                    'AP' if p['txn_type'] == 'PAYMENT' else 'AR', auto_create)
            # v3.5.10：收付款/转账的类别由单据承担，导入时忽略类别列；其余类型按方向校验
            cat = _find_category(conn, p['category_name']) \
                if p['txn_type'] in ('OTHER', 'REFUND') else None
            services.create_txn(conn, {
                'txn_type': p['txn_type'], 'partner_id': pid, 'account_id': p['account_id'],
                'txn_date': p['txn_date'], 'currency_code': p['currency_code'],
                'amount_orig': p['amount_orig'],
                'category_id': cat,
                'remark': p['remark']}, allow_cross_type=True, user=user)
            created += 1
        conn.execute('RELEASE imp')
    except Exception:
        conn.execute('ROLLBACK TO imp')
        conn.execute('RELEASE imp')
        raise
    return {'created': created, 'skipped': skipped}


# ---------------------------------------------------------------- 导出
STATUS_CN = {'DRAFT': '草稿', 'CONFIRMED': '已确认', 'PARTIAL_SETTLED': '部分结清',
             'SETTLED': '已结清', 'CLOSED': '已关闭', 'VOID': '已作废'}
INV_CN = {'NONE': '未开票', 'PARTIAL': '部分开票', 'FULL': '已开票'}


def _csv_table(head, body, filename):
    buf = io.StringIO()
    w = csv.writer(buf)
    w.writerow([_csv_safe(c) for c in head])
    for r in body:
        w.writerow([_csv_safe(c) for c in r])
    return ('\ufeff' + buf.getvalue()).encode('utf-8'), filename.replace('.xlsx', '.csv')


TXN_STATUS_CN = {'CONFIRMED': '有效', 'VOID': '已作废'}


def ledger(conn, kind, fmt='xlsx', filters=None):
    """台账导出：支持日期、状态、往来单位、类型、关键词筛选，导出=当前筛选结果。"""
    is_csv = str(fmt).lower() == 'csv'
    f = filters or {}
    start, end = f.get('from'), f.get('to')
    ftype, status = (f.get('type') or '').strip(), (f.get('status') or '').strip()
    partner_id, kw = f.get('partner_id'), (f.get('q') or '').strip()
    tag = ''
    if start or end:
        tag = f"-{start or '开始'}_{end or '结束'}"

    def num(units, dp):
        """CSV 按币种小数位输出（1000.00），xlsx 仍写数值单元格（BIZ-17）。"""
        text = fmt_amount(units, dp)
        return text if is_csv else float(text)

    def like(v):
        return f"%{v.replace('%', '\\%').replace('_', '\\_')}%"

    if kind in ('AR', 'AP'):
        where, args = " WHERE d.direction=?", [kind]
        if start:
            where += " AND d.doc_date>=?"; args.append(start)
        if end:
            where += " AND d.doc_date<=?"; args.append(end)
        if status:
            where += " AND d.doc_status=?"; args.append(status)
        if partner_id:
            where += " AND d.partner_id=?"; args.append(partner_id)
        if kw:
            where += (" AND (p.name LIKE ? ESCAPE '\\' OR d.doc_no LIKE ? ESCAPE '\\'"
                      " OR d.settlement_no LIKE ? ESCAPE '\\' OR d.remark LIKE ? ESCAPE '\\')")
            args += [like(kw)] * 4
        rows = conn.execute(
            "SELECT d.*, p.name partner_name, g.name group_name, c.decimal_places dp "
            "FROM ar_ap_doc d JOIN partner p ON p.id=d.partner_id "
            "LEFT JOIN partner_group g ON g.id=p.group_id "
            "JOIN currency c ON c.code=d.currency_code" + where +
            " ORDER BY d.doc_date, d.id", args).fetchall()
        head = ['单据号', '业务日期', '往来单位', '分组', '币种', '金额(原币)', '汇率',
                '本位币金额', '已结(原币)', '未结(原币)', '未结(本位币)',
                '开票状态', '单据状态', '到期日', '备注']
        body = [[r['doc_no'], r['doc_date'], r['partner_name'], r['group_name'] or '',
                 r['currency_code'],
                 num(r['amount_orig'], r['dp']), num(r['rate'], 6),
                 num(r['amount_base'], 2),
                 num(r['settled_orig'], r['dp']),
                 num(r['amount_orig'] - r['settled_orig'], r['dp']),
                 num(r['amount_base'] - r['settled_base'], 2),
                 INV_CN.get(r['invoice_status'], r['invoice_status']),
                 STATUS_CN.get(r['doc_status'], r['doc_status']),
                 r['due_date'] or '', r['remark'] or ''] for r in rows]
        name = '应收台账' if kind == 'AR' else '应付台账'
        fname = f'{name}{tag or "-" + today()}.xlsx'
        if is_csv:
            return _csv_table(head, body, fname)
        return xlsx.build_xlsx([(name, [head] + body)]), fname

    if kind == 'INVOICE':
        where, args = " WHERE 1=1", []
        if start:
            where += " AND i.invoice_date>=?"; args.append(start)
        if end:
            where += " AND i.invoice_date<=?"; args.append(end)
        if ftype:
            where += " AND i.invoice_type=?"; args.append(ftype)
        if status:
            where += " AND i.status=?"; args.append(status)
        if partner_id:
            where += " AND i.partner_id=?"; args.append(partner_id)
        if kw:
            where += (" AND (i.invoice_no LIKE ? ESCAPE '\\' OR i.settlement_no LIKE ? ESCAPE '\\'"
                      " OR p.name LIKE ? ESCAPE '\\' OR i.remark LIKE ? ESCAPE '\\')")
            args += [like(kw)] * 4
        rows = conn.execute(
            "SELECT i.*, p.name partner_name, c.decimal_places dp, "
            "(SELECT COALESCE(SUM(amount_orig),0) FROM invoice_link WHERE invoice_id=i.id) linked "
            "FROM invoice i "
            "JOIN partner p ON p.id=i.partner_id JOIN currency c ON c.code=i.currency_code"
            + where + " ORDER BY i.invoice_date, i.id", args).fetchall()
        head = ['发票号码', '类型', '开票日期', '往来单位', '币种', '价税合计', '本位币金额',
                '已关联', '未关联', '状态', '备注']
        body = [[r['invoice_no'], '销项' if r['invoice_type'] == 'OUTPUT' else '进项',
                 r['invoice_date'], r['partner_name'], r['currency_code'],
                 num(r['amount_orig'], r['dp']),
                 num(r['amount_base'], 2),
                 num(r['linked'], r['dp']),
                 num(r['amount_orig'] - r['linked'], r['dp']),
                 '有效' if r['status'] == 'VALID' else '已作废', r['remark'] or '']
                for r in rows]
        fname = f'发票台账{tag or "-" + today()}.xlsx'
        if is_csv:
            return _csv_table(head, body, fname)
        return xlsx.build_xlsx([('发票台账', [head] + body)]), fname

    if kind == 'TXN':
        # BIZ-17：台账默认排除作废流水，并显示状态列，便于审计甄别
        where, args = " WHERE t.status!='VOID'", []
        if status:
            where = " WHERE t.status=?"; args.append(status)
        if start:
            where += " AND t.txn_date>=?"; args.append(start)
        if end:
            where += " AND t.txn_date<=?"; args.append(end)
        if ftype:
            where += " AND t.txn_type=?"; args.append(ftype)
        if partner_id:
            where += " AND t.partner_id=?"; args.append(partner_id)
        if f.get('account_id'):
            where += " AND t.account_id=?"; args.append(f['account_id'])
        if kw:
            where += (" AND (t.doc_no LIKE ? ESCAPE '\\' OR p.name LIKE ? ESCAPE '\\'"
                      " OR t.remark LIKE ? ESCAPE '\\' OR t.payer_bank_account LIKE ? ESCAPE '\\')")
            args += [like(kw)] * 4
        rows = conn.execute(
            "SELECT t.*, p.name partner_name, a.name account_name, "
            "COALESCE(t.category_name, cat.name) cat_name, c.decimal_places dp "
            "FROM cash_txn t JOIN account a ON a.id=t.account_id "
            "JOIN currency c ON c.code=t.currency_code "
            "LEFT JOIN partner p ON p.id=t.partner_id "
            "LEFT JOIN category cat ON cat.id=t.category_id"
            + where + " ORDER BY t.txn_date, t.id", args).fetchall()
        head = ['单号', '日期', '类型', '往来单位', '账户', '币种', '金额(原币)',
                '本位币金额', '分类', '状态', '备注']
        cn = {'RECEIPT': '收款', 'PAYMENT': '付款', 'TRANSFER': '转账',
              'OTHER': '其他收支', 'REFUND': '退款'}
        body = [[r['doc_no'], r['txn_date'], cn.get(r['txn_type'], r['txn_type']),
                 r['partner_name'] or '', r['account_name'], r['currency_code'],
                 num(r['amount_orig'], r['dp']),
                 num(r['amount_base'], 2),
                 r['cat_name'] or '', TXN_STATUS_CN.get(r['status'], r['status']),
                 r['remark'] or ''] for r in rows]
        fname = f'资金流水{tag or "-" + today()}.xlsx'
        if is_csv:
            return _csv_table(head, body, fname)
        return xlsx.build_xlsx([('资金流水', [head] + body)]), fname

    raise InputError('导出类型非法')


def new_batch_no(prefix='EXP'):
    """导出批次号：前缀-日期-时间-随机串，便于人工识别与追溯。"""
    return f"{prefix}-{datetime.datetime.now():%Y%m%d-%H%M%S}-{secrets.token_hex(3).upper()}"


def _export_dir():
    import db
    # 多账套下必须用当前线程的账套目录，不能用模块级 DB_PATH（默认账套）
    base = db.current_dir() if hasattr(db, 'current_dir') else os.getcwd()
    path = os.path.join(base, 'exports')
    os.makedirs(path, exist_ok=True)
    return path


def save_batch_file(batch_no, data, filename):
    """把导出文件落到账套目录 exports/，返回 (file_name, size)。"""
    safe = re.sub(r'[\\/:*?"<>|]', '_', filename)[:120] or f'{batch_no}.xlsx'
    path = os.path.join(_export_dir(), f'{batch_no}-{safe}')
    with open(path, 'wb') as f:
        f.write(data)
    return os.path.basename(path), len(data)


def record_batch(conn, batch_no, kind, user_name, filters, row_count, total_amount,
                 status='DONE', error=None, file_name=None, file_size=0):
    conn.execute(
        "INSERT INTO export_batch(batch_no,kind,user_name,filters,row_count,total_amount,"
        "status,error,file_name,file_size) VALUES(?,?,?,?,?,?,?,?,?,?)",
        (batch_no, kind, user_name, json.dumps(filters, ensure_ascii=False),
         int(row_count), int(total_amount), status, error, file_name, int(file_size)))
    return batch_no


def batch_file_path(conn, batch_no):
    row = conn.execute("SELECT file_name FROM export_batch WHERE batch_no=?", (batch_no,)).fetchone()
    if not row or not row['file_name']:
        return None
    return os.path.join(_export_dir(), row['file_name'])


def statement_detail(conn, partner_id, direction='AR', start=None, end=None,
                     batch_no=None, user_name=''):
    """往来对账单：汇总 + 单据明细 + 核销明细，返回 (xlsx 字节, 文件名, meta)。

    meta 里带 row_count / total_base / settled_base / outstanding_base / rows，
    供导出批次记录与「导出明细」再次查看使用。
    """
    p = conn.execute("SELECT * FROM partner WHERE id=?", (partner_id,)).fetchone()
    if not p:
        raise InputError('往来单位不存在')
    direction = 'AP' if str(direction).upper() == 'AP' else 'AR'
    start = start or '2000-01-01'
    end = end or today()

    # 对账单只含已确认/部分结清/已结清单据，草稿、已关闭、已作废不进入对外对账。
    rows = conn.execute(
        "SELECT d.*, c.decimal_places dp FROM ar_ap_doc d JOIN currency c ON c.code=d.currency_code "
        "WHERE d.partner_id=? AND d.direction=? "
        "AND d.doc_status IN ('CONFIRMED','PARTIAL_SETTLED','SETTLED') "
        "AND d.doc_date BETWEEN ? AND ? ORDER BY d.doc_date, d.id",
        (partner_id, direction, start, end)).fetchall()
    ids = [r['id'] for r in rows]

    settled_map, alloc_map, inv_map = {}, {}, {}
    for i in range(0, len(ids), 400):
        chunk = ids[i:i + 400]
        marks = ','.join('?' * len(chunk))
        # 已收付只统计对账期间内的核销（按收款/付款日期 txn_date），期后收款不计入本期。
        for x in conn.execute(
                f"SELECT a.doc_id, COALESCE(SUM(a.amount_base),0) v FROM allocation a "
                f"JOIN cash_txn t ON t.id=a.txn_id "
                f"WHERE a.doc_id IN ({marks}) AND t.status='CONFIRMED' "
                f"AND t.txn_date BETWEEN ? AND ? GROUP BY a.doc_id",
                chunk + [start, end]):
            settled_map[x['doc_id']] = x['v']
        # 核销明细（含来源收付款单号，便于逐笔追溯）
        for x in conn.execute(
                f"SELECT a.doc_id, a.amount_orig, a.amount_base, a.fx_diff_base, "
                f"t.doc_no txn_no, t.txn_date, t.txn_type, t.currency_code txn_ccy, "
                f"acc.name account_name, t.remark txn_remark "
                f"FROM allocation a JOIN cash_txn t ON t.id=a.txn_id "
                f"LEFT JOIN account acc ON acc.id=t.account_id "
                f"WHERE a.doc_id IN ({marks}) AND t.status='CONFIRMED' "
                f"AND t.txn_date BETWEEN ? AND ? ORDER BY t.txn_date, t.id",
                chunk + [start, end]):
            alloc_map.setdefault(x['doc_id'], []).append(x)
        # 关联发票号（VALID）
        for x in conn.execute(
                f"SELECT l.doc_id, i.invoice_no, i.invoice_type, l.amount_orig "
                f"FROM invoice_link l JOIN invoice i ON i.id=l.invoice_id "
                f"WHERE l.doc_id IN ({marks}) AND i.status='VALID' ORDER BY i.invoice_no",
                chunk):
            inv_map.setdefault(x['doc_id'], []).append(x)

    head = ['日期', '单据类型', '单据号', '结算单号', '币种', '金额(原币)', '汇率', '本位币金额',
            '已收付(本位币)', '未结(本位币)', '开票状态', '单据状态', '到期日',
            '已开票(原币)', '发票号', '核销流水号', '备注', '操作人', '创建时间']
    body, detail = [], []
    total = settled_total = invoiced_total = 0
    for r in rows:
        settled = settled_map.get(r['id'], 0)
        allocs = alloc_map.get(r['id'], [])
        invs = inv_map.get(r['id'], [])
        total += r['amount_base']
        settled_total += settled
        invoiced_total += r['invoiced_orig']
        body.append([
            r['doc_date'], '应收' if direction == 'AR' else '应付', r['doc_no'],
            r['settlement_no'] or '', r['currency_code'],
            float(fmt_amount(r['amount_orig'], r['dp'])), float(fmt_rate(r['rate'])),
            float(fmt_amount(r['amount_base'], 2)), float(fmt_amount(settled, 2)),
            float(fmt_amount(r['amount_base'] - settled, 2)),
            INV_CN.get(r['invoice_status'], r['invoice_status']),
            DOC_STATUS_CN.get(r['doc_status'], r['doc_status']), r['due_date'] or '',
            float(fmt_amount(r['invoiced_orig'], r['dp'])),
            '、'.join(x['invoice_no'] for x in invs),
            '、'.join(x['txn_no'] for x in allocs),
            r['remark'] or '', r['created_by'] or '', r['created_at'] or '',
        ])
        detail.append({
            'doc_date': r['doc_date'], 'doc_no': r['doc_no'],
            'doc_type': 'AR' if direction == 'AR' else 'AP',
            'settlement_no': r['settlement_no'] or '', 'currency_code': r['currency_code'],
            'amount_orig': fmt_amount(r['amount_orig'], r['dp']),
            'amount_base': fmt_amount(r['amount_base'], 2),
            'settled_base': fmt_amount(settled, 2),
            'outstanding_base': fmt_amount(r['amount_base'] - settled, 2),
            'invoice_status': r['invoice_status'], 'doc_status': r['doc_status'],
            'invoices': [x['invoice_no'] for x in invs],
            'txns': [x['txn_no'] for x in allocs],
            'remark': r['remark'] or '', 'created_by': r['created_by'] or '',
            'created_at': r['created_at'] or '',
        })
    body.append(['合计', '', '', '', '', '', '', float(fmt_amount(total, 2)),
                 float(fmt_amount(settled_total, 2)),
                 float(fmt_amount(total - settled_total, 2)), '', '', '', '', '', '', '', ''])

    alloc_head = ['收付日期', '单据号', '收付款单号', '类型', '账户', '币种',
                  '核销金额(原币)', '核销金额(本位币)', '汇兑损益(本位币)', '备注']
    alloc_body = []
    for r in rows:
        for a in alloc_map.get(r['id'], []):
            alloc_body.append([
                a['txn_date'], r['doc_no'], a['txn_no'],
                TXN_CN.get(a['txn_type'], a['txn_type']), a['account_name'] or '',
                a['txn_ccy'], float(fmt_amount(a['amount_orig'], r['dp'])),
                float(fmt_amount(a['amount_base'], 2)),
                float(fmt_amount(a['fx_diff_base'], 2)), a['txn_remark'] or '',
            ])

    comp = {k: (cfg(conn, k, '') or '') for k in
            ('company_name', 'company_short', 'company_tax_no', 'company_address',
             'company_phone', 'company_bank', 'company_bank_account', 'company_note')}
    info = [['往来对账单'], ['导出批次', batch_no or '—'], ['导出人', user_name or '—'],
            ['我方单位', comp['company_name'] or '—']]
    if comp['company_tax_no']:
        info.append(['我方税号', comp['company_tax_no']])
    if comp['company_address'] or comp['company_phone']:
        info.append(['联系方式', ' · '.join(x for x in (comp['company_address'],
                                                     comp['company_phone']) if x)])
    if comp['company_bank'] or comp['company_bank_account']:
        info.append(['收款账户', ' '.join(x for x in (comp['company_bank'],
                                                   comp['company_bank_account']) if x)])
    info += [
        ['单位名称', p['name']],
        ['类型', '应收（客户欠款）' if direction == 'AR' else '应付（我方欠款）'],
        ['期间', f'{start} 至 {end}'],
        ['统计口径', '仅含已确认/部分结清/已结清单据（不含草稿、已关闭、已作废）；'
                   '已收付按对账期间内的收付款核销日期统计'],
        ['币种口径', '原币列示，本位币折算（按单据记账汇率）'],
        ['制表时间', datetime.datetime.now().strftime('%Y-%m-%d %H:%M')],
        ['单据数', len(rows)],
        ['本位币合计', float(fmt_amount(total, 2))],
        ['已结金额', float(fmt_amount(settled_total, 2))],
        ['未结金额', float(fmt_amount(total - settled_total, 2))],
        ['已开票金额(原币)', float(fmt_amount(invoiced_total, 2))],
    ]
    if comp['company_note']:
        info.append(['备注', comp['company_note']])

    data = xlsx.build_xlsx([
        ('对账单明细', [head] + body),
        ('核销明细', [alloc_head] + alloc_body),
        ('汇总', info),
    ])
    fname = f'对账单-{p["name"]}-{start}_{end}.xlsx'
    meta = {
        'row_count': len(rows), 'total_base': total, 'settled_base': settled_total,
        'outstanding_base': total - settled_total, 'invoiced_orig': invoiced_total,
        'partner_name': p['name'], 'direction': direction, 'from': start, 'to': end,
        'rows': detail,
    }
    return data, fname, meta


def statement(conn, partner_id, direction='AR', start=None, end=None):
    """兼容旧调用：只要文件与文件名。"""
    data, name, _meta = statement_detail(conn, partner_id, direction, start, end)
    return data, name


def content_disposition(filename):
    # safe='' ：文件名里的 / 也必须转义成 %2F，避免部分客户端把 filename* 当路径
    quoted = urllib.parse.quote(filename, safe='')
    return f"attachment; filename=export.xlsx; filename*=UTF-8''{quoted}"


# ---------------------------------------------------------------- 批次撤销
def undo_import_batch(conn, batch, user_name=''):
    """撤销导入批次（BIZ-23）：不静默留残，也不删除批次记录。

    - 未核销流水、未关联发票、无引用的自动创建往来单位：删除；
    - 已核销流水、已关联发票及其往来单位：保留，并在 kept_detail 中说明原因；
    - import_log 记录保留，filename 追加「[已撤销]/[部分撤销]」标记。
    返回 {deleted_txn, deleted_invoice, deleted_partner, kept, kept_detail, partial}。
    """
    log = conn.execute("SELECT * FROM import_log WHERE batch=?", (batch,)).fetchone()
    if not log:
        raise InputError('导入批次不存在或已撤销')
    deleted_txn = deleted_invoice = deleted_partner = 0
    kept = []
    txns = conn.execute(
        "SELECT id, doc_no, txn_type, txn_date, allocated_orig FROM cash_txn "
        "WHERE import_batch=? ORDER BY id", (batch,)).fetchall()
    invoices = conn.execute(
        "SELECT id, invoice_no, invoice_date FROM invoice WHERE import_batch=? ORDER BY id",
        (batch,)).fetchall()
    # 先完成整个批次的可撤销校验，避免直接调用时删到一半才发现锁定期间。
    for t in txns:
        if not t['allocated_orig']:
            services.assert_period_open(conn, t['txn_date'], '撤销导入流水')
    for inv in invoices:
        links = conn.execute("SELECT COUNT(*) c FROM invoice_link WHERE invoice_id=?",
                             (inv['id'],)).fetchone()['c']
        if not links:
            services.assert_period_open(conn, inv['invoice_date'], '撤销导入发票')

    for t in txns:
        if t['allocated_orig']:
            kept.append({'kind': 'txn', 'id': t['id'], 'no': t['doc_no'],
                         'reason': f"已核销 {fmt_amount(t['allocated_orig'])}"})
        else:
            conn.execute("DELETE FROM cash_txn WHERE id=?", (t['id'],))
            deleted_txn += 1

    for inv in invoices:
        links = conn.execute("SELECT COUNT(*) c FROM invoice_link WHERE invoice_id=?",
                             (inv['id'],)).fetchone()['c']
        if links:
            kept.append({'kind': 'invoice', 'id': inv['id'], 'no': inv['invoice_no'],
                         'reason': f'已关联 {links} 条单据'})
        else:
            conn.execute("DELETE FROM invoice WHERE id=?", (inv['id'],))
            deleted_invoice += 1

    for p in conn.execute("SELECT id, name FROM partner WHERE import_batch=?", (batch,)).fetchall():
        refs = conn.execute(
            "SELECT (SELECT COUNT(*) FROM ar_ap_doc WHERE partner_id=?) + "
            "(SELECT COUNT(*) FROM cash_txn WHERE partner_id=?) + "
            "(SELECT COUNT(*) FROM invoice WHERE partner_id=?) AS c",
            (p['id'], p['id'], p['id'])).fetchone()['c']
        if refs:
            kept.append({'kind': 'partner', 'id': p['id'], 'no': p['name'],
                         'reason': f'仍被 {refs} 条记录引用'})
        else:
            conn.execute("DELETE FROM partner WHERE id=?", (p['id'],))
            deleted_partner += 1

    # 保留批次并标记状态；不 DELETE，保证"数据残留可追溯"
    mark = ' [部分撤销]' if kept else ' [已撤销]'
    fname = log['filename'] or ''
    if mark not in fname:
        fname = (fname + mark)[:255]
    conn.execute("UPDATE import_log SET filename=? WHERE batch=?", (fname, batch))
    return {'deleted_txn': deleted_txn, 'deleted_invoice': deleted_invoice,
            'deleted_partner': deleted_partner, 'kept': len(kept),
            'kept_detail': kept, 'batch': batch, 'partial': bool(kept)}


# ---------------------------------------------------------------- 报表导出
def _table(fin):
    head = [c['label'] for c in fin['columns']]
    body = [[r.get(c['key'], '') for c in fin['columns']] for r in fin['rows']]
    return head, body


def _meta_rows(fin):
    p = fin.get('period') or {}
    rows = [['报表名称', fin['title']],
            ['统计期间', f"{p.get('from', '')} 至 {p.get('to', '')}".strip(' 至')],
            ['生成时间', datetime.datetime.now().strftime('%Y-%m-%d %H:%M')],
            ['合计项', '；'.join(f"{t['label']} {t['value']}" for t in fin.get('totals', []))],
            ['口径说明', fin.get('note', '')]]
    return rows


def report_workbook(fin):
    head, body = _table(fin)
    total_row = ['合计'] + [t['value'] for t in fin.get('totals', [])]
    total_row += [''] * (len(head) - len(total_row))
    data = xlsx.build_xlsx([
        (fin['title'], [head] + body + [total_row]),
        ('说明', _meta_rows(fin)),
    ])
    return data, f"{fin['title']}-{fin['period'].get('to') or today()}.xlsx"


def _csv_safe(v):
    """防 CSV 公式注入：以 = + - @ 开头的文本在 Excel 里会被当公式执行。

    数值（含负数）必须原样保留，只有"不是纯数字"的字符串才加前导单引号。
    """
    if isinstance(v, (int, float)):
        return v
    s = str(v if v is not None else '')
    if not s:
        return s
    try:
        float(s.replace(',', ''))
        return s
    except ValueError:
        pass
    if s[0] in ('=', '+', '-', '@', '\t', '\r'):
        return "'" + s
    return s


def report_csv(fin):
    head, body = _table(fin)
    buf = io.StringIO()
    w = csv.writer(buf)
    w.writerow([_csv_safe(c) for c in head])
    for r in body:
        w.writerow([_csv_safe(c) for c in r])
    w.writerow(['合计'] + [t['value'] for t in fin.get('totals', [])])
    w.writerow([])
    for row in _meta_rows(fin):
        w.writerow(row)
    return ('\ufeff' + buf.getvalue()).encode('utf-8'), \
        f"{fin['title']}-{fin['period'].get('to') or today()}.csv"


def report_file(fin, fmt='xlsx'):
    if str(fmt).lower() == 'csv':
        return report_csv(fin)
    return report_workbook(fin)


def bundle(conn, start, end):
    """批量导出：4 张报表各一个 Sheet + 概览页。"""
    sheets, overview = [], [['财务报表合集'], ['期间', f'{start} 至 {end}'],
                            ['生成时间', datetime.datetime.now().strftime('%Y-%m-%d %H:%M')], []]
    overview.append(['报表', '合计项'])
    for kind in ('pnl', 'balance', 'invoice', 'cashflow'):
        fin = reports.financial(conn, kind, start, end)
        head, body = _table(fin)
        total_row = ['合计'] + [t['value'] for t in fin.get('totals', [])]
        total_row += [''] * (len(head) - len(total_row))
        sheets.append((fin['title'], [head] + body + [total_row]))
        overview.append([fin['title'],
                         '；'.join(f"{t['label']} {t['value']}" for t in fin.get('totals', []))])
    sheets.insert(0, ('概览', overview))
    return xlsx.build_xlsx(sheets), f'财务报表-{start}_{end}.xlsx'
