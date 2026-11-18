#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""银行流水导入：识别常见银行导出的 CSV / Excel，去重后写入资金流水。

支持的列名组合（中英文常见叫法）：
  日期：交易日 / 交易日期 / 记账日 / 记账日期 / 入账日 / 入账日期 / 日期
  摘要：摘要 / 备注 / 用途 / 附言 / 交易摘要
  对方：对方户名 / 对方账户名称 / 收(付)方名称 / 交易对手 / 收付款方
  金额：收入+支出 两列，或 金额/交易金额 单列（可带正负号）
  余额：余额（可选，仅展示）
"""
import csv
import datetime
import hashlib
import io
import re
import time

from core import InputError, SCALE, fmt_amount, today
from db import base_currency, get_rate
import services
import xlsx

ALIASES = {
    'date': ['交易日', '交易日期', '记账日', '记账日期', '入账日', '入账日期',
             '日期', 'Date', 'TransactionDate', 'ValueDate', 'PostingDate'],
    'memo': ['摘要', '备注', '用途', '附言', '交易摘要', '说明',
             'Description', 'Narrative', 'Memo', 'Remarks', 'Details'],
    'party': ['对方户名', '对方账户名称', '对方名称', '交易对手', '对方单位',
              '收付款方', '对方', '收(付)方名称', '收（付）方名称', '收付方名称',
              'Counterparty', 'Payee', 'Payer', 'Name'],
    'in': ['收入', '收入金额', '贷方发生额', '贷方金额', '存入', '贷方',
           'Credit', 'CreditAmount', 'Deposit', 'Inflow'],
    'out': ['支出', '支出金额', '借方发生额', '借方金额', '支取', '借方',
            'Debit', 'DebitAmount', 'Withdrawal', 'Outflow'],
    'amount': ['金额', '交易金额', '发生额', 'Amount', 'TransactionAmount'],
    'balance': ['余额', '账户余额', 'Balance', 'RunningBalance'],
    # 银行流水号/交易序号：去重必须优先使用它（BIZ-14），没有时才退化为文件内序号
    'serial': ['流水号', '交易流水号', '交易序号', '交易编号', '业务编号', '业务流水号',
               '凭证号', '回单号', '交易参考号', 'TransactionID', 'TransactionId',
               'Serial', 'SerialNo', 'Reference', 'RefNo'],
}

MAX_ROWS = 5000
SUPPORTED = ('.csv', '.txt', '.xlsx')


def _norm(s):
    return re.sub(r'\s+', '', str(s or '')).replace('（', '(').replace('）', ')')


def _decode(data):
    for enc in ('utf-8-sig', 'gb18030', 'utf-16', 'utf-8'):
        try:
            return data.decode(enc)
        except (UnicodeDecodeError, UnicodeError):
            continue
    raise InputError('无法识别文件编码，请另存为 UTF-8 或 GBK 的 CSV')


def _parse_amount(v):
    if v is None:
        return 0
    if isinstance(v, (int, float)):
        return int(round(float(v) * SCALE))
    t = str(v).strip().replace(',', '').replace('¥', '').replace('￥', '').replace(' ', '')
    if t in ('', '-', '--'):
        return 0
    neg = False
    if t.startswith('(') and t.endswith(')'):
        neg, t = True, t[1:-1]
    if t.endswith('-'):
        neg, t = True, t[:-1]
    try:
        n = float(t)
    except ValueError:
        raise InputError(f'金额无法识别：{v!r}')
    units = int(round(abs(n) * SCALE))
    return -units if (n < 0 or neg) else units


def _parse_date(v):
    if isinstance(v, datetime.datetime):
        return v.date().isoformat()
    if isinstance(v, datetime.date):
        return v.isoformat()
    if isinstance(v, (int, float)) and 20000 < float(v) < 80000:
        return (datetime.date(1899, 12, 30) + datetime.timedelta(days=int(v))).isoformat()
    s = str(v or '').strip()
    m = re.match(r'^(\d{4})\D?(\d{1,2})\D?(\d{1,2})', s)
    if not m:
        raise InputError(f'日期无法识别：{v!r}')
    try:
        return datetime.date(int(m.group(1)), int(m.group(2)), int(m.group(3))).isoformat()
    except ValueError:
        raise InputError(f'日期非法：{v!r}')


def _split_header(line):
    if '\t' in line:
        return [c for c in line.split('\t')]
    if ';' in line and line.count(';') > line.count(','):
        return [c for c in line.split(';')]
    return [c for c in line.split(',')]


# 表头里明确是“日期”的列，优先于“时间”列。
# 银行对账单经常同时有「交易日」和「交易时间」两列，早期版本会把
# 「交易时间」当成日期，导致每一行都报“日期无法识别：'08:51:53'”。
_DATE_HEADERS = {'交易日', '交易日期', '记账日', '记账日期', '入账日', '入账日期', '日期'}
_TIME_HEADERS = {'交易时间', '时间'}


def _date_column_score(rows, header_row, col, header_text):
    """给日期候选列打分：表头像日期 + 样本值可解析为日期。"""
    score = 0
    if header_text in _DATE_HEADERS:
        score += 3
    elif header_text in _TIME_HEADERS:
        score -= 3
    for r in rows[header_row + 1:header_row + 9]:
        if col < len(r) and r[col] not in (None, ''):
            try:
                _parse_date(r[col])
                score += 3
            except InputError:
                score -= 1
            break
    return score


def _find_header(rows):
    """返回 (表头行号, 列映射)。找不到抛错。

    日期列可能有多个候选（交易日/交易时间/起息日），按“表头语义 + 样本值”
    选最像日期的一列；纯时间列不再被误判为日期。
    """
    for i, row in enumerate(rows[:30]):
        cells = [_norm(c).lower() for c in row]
        hit, date_cols = {}, []
        for j, c in enumerate(cells):
            if not c:
                continue
            for key, names in ALIASES.items():
                if c in [n.lower() for n in names]:
                    if key == 'date':
                        if j not in date_cols:
                            date_cols.append(j)
                    else:
                        hit.setdefault(key, j)
        if not date_cols or not ('amount' in hit or 'in' in hit or 'out' in hit):
            continue
        best = max(date_cols, key=lambda j: _date_column_score(rows, i, j, cells[j]))
        if _date_column_score(rows, i, best, cells[best]) <= 0:
            # 只有「交易时间」这类纯时间列：继续找下一行，避免整表误判
            continue
        hit['date'] = best
        return i, hit
    raise InputError('没有识别到表头，请确认文件包含「交易日期」与「金额/收入/支出」列')


def _read_rows(data, filename):
    name = (filename or '').lower()
    if data[:2] == b'PK' or name.endswith('.xlsx'):
        return xlsx.parse_xlsx(data)
    text = _decode(data)
    lines = text.splitlines()
    head_i, _ = _find_header([_split_header(ln) for ln in lines])
    csv_text = '\n'.join(lines[head_i:])
    try:
        dialect = csv.Sniffer().sniff(csv_text[:4096], delimiters=',;\t')
    except csv.Error:
        dialect = csv.excel
    return [r for r in csv.reader(io.StringIO(csv_text), dialect)]


def parse(data, filename=''):
    rows = _read_rows(data, filename)
    head_i, cols = _find_header(rows)
    body = [r for r in rows[head_i + 1:] if any(_norm(c) for c in r)]
    if len(body) > MAX_ROWS:
        raise InputError(f'单次最多导入 {MAX_ROWS} 行')

    out = []
    for idx, r in enumerate(body, start=head_i + 2):
        def cell(k):
            j = cols.get(k)
            if j is None or j >= len(r):
                return None
            return r[j]

        try:
            date = _parse_date(cell('date'))
            if cols.get('in') is not None or cols.get('out') is not None:
                # BIZ-15：先取绝对值再相减，避免银行把支出写成 -300 时被反转成收款
                amt = abs(_parse_amount(cell('in'))) - abs(_parse_amount(cell('out')))
            else:
                amt = _parse_amount(cell('amount'))
            if amt == 0:
                raise InputError('金额为 0')
            balance_raw = (_parse_amount(cell('balance'))
                           if cell('balance') not in (None, '') else None)
            out.append({
                'line': idx,
                'date': date,
                'amount': amt,
                'memo': str(cell('memo') or '').strip()[:200],
                'party': str(cell('party') or '').strip()[:120],
                'serial': str(cell('serial') or '').strip()[:64],
                'balance_raw': balance_raw,
                'balance': fmt_amount(balance_raw, 2) if balance_raw is not None else '',
                'error': '',
            })
        except InputError as e:
            out.append({'line': idx, 'date': '', 'amount': 0, 'memo': '', 'party': '',
                        'serial': '', 'balance_raw': None, 'balance': '',
                        'error': str(e)})
    return out


def _hash(account_id, date, amount, party, memo, serial='', balance='', ordinal=1):
    """流水去重指纹。

    BIZ-14：原指纹只有 account|date|amount|party|memo，同日同额同对方同摘要的两笔
    合法交易会被误判重复而漏单。现在把银行流水号、账户余额纳入；两者都没有时
    用文件内序号区分（同文件重复导入仍稳定幂等）。
    """
    raw = f'{account_id}|{date}|{amount}|{party}|{memo}|{serial}|{balance}|#{ordinal}'
    return hashlib.sha1(raw.encode('utf-8')).hexdigest()


def _parsed_hash(account_id, p, ordinal=1):
    return _hash(account_id, p['date'], p['amount'], p['party'], p['memo'],
                 p.get('serial') or '',
                 '' if p.get('balance_raw') is None else p['balance_raw'],
                 ordinal)


def preview(conn, account_id, data, filename=''):
    acc = conn.execute("SELECT * FROM account WHERE id=?", (account_id,)).fetchone()
    if not acc:
        raise InputError('资金账户不存在')
    parsed = parse(data, filename)

    hashes = []
    ordinals = {}
    for p in parsed:
        if p['error']:
            p['hash'] = ''
        else:
            # 同文件内业务键完全相同的多笔，用出现序号区分（第 1 笔、第 2 笔…），
            # 既不会误杀合法重复交易，也保证同一文件重复导入时指纹稳定。
            key = (p['date'], p['amount'], p['party'], p['memo'],
                   p.get('serial') or '', p.get('balance_raw'))
            n = ordinals.get(key, 0) + 1
            ordinals[key] = n
            p['hash'] = _parsed_hash(account_id, p, n)
        hashes.append(p['hash'])

    existing = set()
    known = [h for h in hashes if h]
    for i in range(0, len(known), 400):
        chunk = known[i:i + 400]
        marks = ','.join('?' * len(chunk))
        for r in conn.execute(f"SELECT import_hash FROM cash_txn WHERE import_hash IN ({marks})",
                              chunk):
            existing.add(r['import_hash'])

    partners = {_norm(r['name']): r for r in conn.execute("SELECT id,name FROM partner")}
    seen = set()
    rows = []
    for p in parsed:
        status, pid, pname = 'new', None, ''
        if p['error']:
            status = 'invalid'
        elif p['hash'] in existing:
            status = 'dup'
        elif p['hash'] in seen:
            status = 'dup'
        else:
            seen.add(p['hash'])
            hit = partners.get(_norm(p['party']))
            if hit:
                pid, pname = hit['id'], hit['name']
        rows.append({
            'line': p['line'], 'date': p['date'],
            'amount': fmt_amount(p['amount'], 2) if not p['error'] else '',
            'memo': p['memo'], 'party': p['party'], 'balance': p['balance'],
            'serial': p.get('serial') or '', 'hash': p['hash'],
            'status': status, 'error': p['error'],
            'partner_id': pid, 'partner_name': pname,
        })

    rate_missing = False
    if acc['currency_code'] != base_currency(conn):
        try:
            get_rate(conn, acc['currency_code'], today())
        except InputError:
            rate_missing = True

    return {
        'account': {'id': acc['id'], 'name': acc['name'], 'currency': acc['currency_code']},
        'rows': rows,
        'rate_missing': rate_missing,
        'summary': {
            'total': len(rows),
            'new': sum(1 for r in rows if r['status'] == 'new'),
            'dup': sum(1 for r in rows if r['status'] == 'dup'),
            'invalid': sum(1 for r in rows if r['status'] == 'invalid'),
            'matched': sum(1 for r in rows if r['partner_id']),
        },
    }


def commit(conn, account_id, data, filename='', force=False, user_name='', user=None):
    pv = preview(conn, account_id, data, filename)
    if pv.get('rate_missing'):
        raise InputError('该账户为外币账户且缺少汇率，请先在「基础资料 → 汇率」维护')
    acc = conn.execute("SELECT * FROM account WHERE id=?", (account_id,)).fetchone()
    batch = f"bank-{today()}-{int(time.time() * 1000)}"
    created = 0
    for r in pv['rows']:
        if r['status'] == 'invalid':
            continue
        if r['status'] == 'dup' and not force:
            continue
        amount = _parse_amount(r['amount'])
        tid = services.create_txn(conn, {
            'txn_type': 'RECEIPT' if amount > 0 else 'PAYMENT',
            'partner_id': r['partner_id'],
            'account_id': account_id,
            'txn_date': r['date'],
            'currency_code': acc['currency_code'],
            'amount_orig': fmt_amount(abs(amount), 2),
            'remark': (r['memo'] or '') + (f" · {r['party']}" if r['party'] else '') or '银行流水导入',
        }, allow_cross_type=True, user=user)   # 银行流水可能含退款/往来调整
        conn.execute("UPDATE cash_txn SET import_hash=?, import_batch=? WHERE id=?",
                     (r['hash'], batch, tid))
        created += 1
    conn.execute(
        "INSERT INTO import_log(batch,kind,filename,created,skipped,user_name) "
        "VALUES(?,?,?,?,?,?)",
        (batch, 'bank', filename, created,
         pv['summary']['dup'] + pv['summary']['invalid'], user_name))
    return {'created': created, 'skipped': pv['summary']['dup'] + pv['summary']['invalid'],
            'batch': batch, 'summary': pv['summary']}
