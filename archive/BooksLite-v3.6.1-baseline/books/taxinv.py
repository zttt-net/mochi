#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""税局「全量发票查询」表导入。

识别常见列名（按优先级匹配，避免「金额」与「价税合计」混淆），
自动判断销项/进项（以销方名称是否包含本公司名称为准），匹配往来单位，
按发票号码聚合明细行后去重，导入前先预览。

字段别名按「最具体优先」顺序排列：同一语义下，靠前的别名优先命中。
例如 amount 把「价税合计」排在「金额」之前——参考表中「金额」为不含税金额，
系统需要的是含税价税合计，必须优先。
"""
import csv
import datetime
import io
import re
import time
import uuid

from core import InputError, fmt_amount, today
from db import base_currency, cfg, get_rate
import services
import xlsx

# 字段别名表：按 (内部字段, 别名) 顺序，同一字段靠前的别名优先命中。
# 内部字段含义：
#   no/no2    发票号码（no 优先；no2 为数电发票号码回退）
#   date      开票日期（兼容含时分秒）
#   seller    销方名称    buyer  购方/购买方名称
#   amount    价税合计（含税，优先于不含税的「金额」）
#   tax       税额
#   type      发票票种/种类（仅用于红字判定兜底）
#   status    发票状态（正常/作废…）
#   currency  币种
#   positive  是否正数发票（红字判定的主要依据）
FIELD_ALIASES = [
    ('no', '发票号码'), ('no', '发票号'), ('no', '号码'), ('no', '发票编号'),
    # 数电发票的「发票号码」列常为空，号码在「数电发票号码」列，作为逐行回退
    ('no2', '数电发票号码'),
    ('date', '开票日期'), ('date', '日期'), ('date', '开票时间'),
    ('seller', '销方名称'), ('seller', '销售方名称'), ('seller', '销方'),
    ('seller', '开票方'), ('seller', '销售方'),
    ('buyer', '购买方名称'), ('buyer', '购方名称'), ('buyer', '购方'),
    ('buyer', '受票方'), ('buyer', '购买方'),
    # 价税合计必须在「金额」之前：参考表「金额」=不含税金额
    ('amount', '价税合计'), ('amount', '含税金额'), ('amount', '开票金额'),
    ('amount', '合计金额'), ('amount', '金额'),
    ('tax', '税额'), ('tax', '合计税额'), ('tax', '增值税额'),
    ('type', '发票票种'), ('type', '发票种类'), ('type', '发票类型'), ('type', '票种'),
    ('status', '发票状态'), ('status', '状态'), ('status', '票状态'),
    ('currency', '币种'), ('currency', '货币'),
    ('positive', '是否正数发票'),
]

ZERO_AMOUNT_TYPES = ('红字', '红冲')
MAX_ROWS = 5000


def _norm(s):
    return re.sub(r'\s+', '', str(s or '')).replace('（', '(').replace('）', ')')


def _decode(data):
    for enc in ('utf-8-sig', 'gb18030', 'utf-16', 'utf-8'):
        try:
            return data.decode(enc)
        except (UnicodeDecodeError, UnicodeError):
            continue
    raise InputError('无法识别文件编码，请另存为 UTF-8 或 GBK 的 CSV')


def _split(line):
    if '\t' in line:
        return line.split('\t')
    return line.split(',')


def _find_header(rows):
    for i, row in enumerate(rows[:30]):
        cells = [_norm(c) for c in row]
        hit = {}
        # 按 FIELD_ALIASES 顺序，同一字段首次命中即采用（最具体别名优先）
        for key, alias in FIELD_ALIASES:
            if key in hit:
                continue
            na = _norm(alias)
            for j, c in enumerate(cells):
                if c == na:
                    hit[key] = j
                    break
        if ('no' in hit or 'no2' in hit) and ('amount' in hit or 'tax' in hit):
            return i, hit
    raise InputError('没有识别到表头，请确认文件包含「发票号码/数电发票号码」与「价税合计/税额」列')


def _read_rows(data, filename):
    name = (filename or '').lower()
    if data[:2] == b'PK' or name.endswith('.xlsx'):
        return xlsx.parse_xlsx(data)
    text = _decode(data)
    lines = text.splitlines()
    head_i, _ = _find_header([_split(ln) for ln in lines])
    csv_text = '\n'.join(lines[head_i:])
    try:
        dialect = csv.Sniffer().sniff(csv_text[:4096], delimiters=',;\t')
    except csv.Error:
        dialect = csv.excel
    return list(csv.reader(io.StringIO(csv_text), dialect))


def _amount(v):
    """解析金额，保留前导/后置负号（红字、折扣行）。

    修复 BIZ-12：原实现用 abs() 把 "-500.00" 变成 +500，折扣/负数明细行会被
    当正数累加，价税合计虚增；现在负数原样返回，由调用方按红字拒绝。
    """
    if v is None:
        return 0
    if isinstance(v, (int, float)):
        return int(round(float(v) * 10000))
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
    units = int(round(abs(n) * 10000))
    return -units if (n < 0 or neg) else units


def _date(v):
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


def _status(text):
    t = _norm(text)
    if not t or '正常' in t or '有效' in t:
        return 'VALID'
    if '作废' in t:
        return 'VOID'
    return 'VALID'


def parse(conn, data, filename=''):
    rows = _read_rows(data, filename)
    head_i, cols = _find_header(rows)
    body = [r for r in rows[head_i + 1:] if any(_norm(c) for c in r)]
    if len(body) > MAX_ROWS:
        raise InputError(f'单次最多导入 {MAX_ROWS} 行')

    company = _norm(cfg(conn, 'company_name', ''))
    if not company:
        # 方向靠「销方是否含本公司名称」判断，公司名为空会让所有行都判不出来
        raise InputError('请先在「系统设置 → 公司信息」填写公司名称，'
                         '税局发票导入需要据此判断销项/进项')
    base = base_currency(conn)
    partners = {_norm(r['name']): r for r in conn.execute("SELECT id,name FROM partner")}
    existing = {(r['invoice_no'], r['invoice_type'])
                for r in conn.execute("SELECT invoice_no, invoice_type FROM invoice")}

    # 参考表是「按发票明细行」导出：同一张发票可能有多行（正数行 + 折扣/负数行）。
    # 因此先按「发票号码 + 方向」聚合，再落库为一张发票；否则同一发票的第二行会被误判为重复而漏计。
    groups = {}          # (invoice_no, direction) -> 聚合后的发票
    order = []           # 保持首次出现顺序
    errors = []

    for idx, r in enumerate(body, start=head_i + 2):
        def cell(k):
            j = cols.get(k)
            if j is None or j >= len(r):
                return None
            return r[j]

        try:
            raw_no = cell('no') or cell('no2')
            # 数电发票号码常以数值存储，转成整数字符串，避免 2.33e+19 这类科学计数法
            if isinstance(raw_no, float) and raw_no.is_integer():
                raw_no = str(int(raw_no))
            no = str(raw_no or '').strip().replace(' ', '')
            if not no:
                raise InputError('发票号码为空（数电发票请确认「数电发票号码」列有值）')
            date = _date(cell('date'))
            amount = _amount(cell('amount'))
            tax = _amount(cell('tax'))
            # BIZ-12：负数明细行（红字/折扣）不得 abs 转正后入账；价税必须勾稽。
            if amount < 0 or tax < 0:
                raise InputError('负数明细行（红字/折扣）请手工处理，系统不自动入账')
            if amount == 0:
                raise InputError('价税合计为 0，请核对发票数据')
            if tax > amount:
                raise InputError(f'税额 {fmt_amount(tax, 2)} 大于价税合计 '
                                 f'{fmt_amount(amount, 2)}，请核对发票数据')
            seller = str(cell('seller') or '').strip()
            buyer = str(cell('buyer') or '').strip()

            kind = str(cell('type') or '')
            positive = _norm(cell('positive'))
            # 红字判定：优先看「是否正数发票」（参考表用「否」标记红字/红冲），
            # 其次兼容票种里直接写「红字/红冲」的表。
            if positive and positive not in ('是', '正数', 'Y', 'YES'):
                raise InputError('红字/负数发票请手工处理')
            if any(z in kind for z in ZERO_AMOUNT_TYPES):
                raise InputError('红字发票请手工处理')
            if not (seller or buyer):
                raise InputError('缺少销方/购方名称')

            # BIZ-13：方向必须由「本公司名称出现在销方还是购方」确定；
            # 两边都不匹配时明确报行级错误，不再静默按 INPUT 猜测。
            seller_n, buyer_n = _norm(seller), _norm(buyer)
            if company and company in seller_n:
                direction, party = 'OUTPUT', buyer
            elif company and company in buyer_n:
                direction, party = 'INPUT', seller
            else:
                raise InputError('无法判断发票方向：销方/购方名称均不含本公司名称，'
                                 '请核对「设置 → 公司信息」或发票抬头后手工处理')
            if not party:
                raise InputError('缺少往来单位名称（购方/销方为空）')

            key = (no, direction)
            g = groups.get(key)
            if g is None:
                hit = partners.get(_norm(party))
                g = {
                    'line': idx, 'lines': 0, 'invoice_no': no, 'date': date,
                    'direction': direction, 'party': party,
                    'amount_i': 0, 'tax_i': 0,
                    'currency': str(cell('currency') or base).strip().upper(),
                    'status': _status(cell('status')),
                    'partner_id': hit['id'] if hit else None,
                    'partner_name': hit['name'] if hit else '',
                }
                groups[key] = g
                order.append(key)
            # 同一张发票的多行明细累加（价税合计、税额均按有符号求和）
            g['amount_i'] += amount
            g['tax_i'] += tax
            g['lines'] += 1
        except InputError as e:
            errors.append({'line': idx, 'invoice_no': '', 'date': '', 'direction': '',
                           'party': '', 'amount': '', 'tax': '', 'currency': '',
                           'status': '', 'partner_id': None, 'partner_name': '',
                           'lines': 0, 'dup': False, 'error': str(e)})

    out = []
    for key in order:
        g = groups[key]
        out.append({
            'line': g['line'], 'lines': g['lines'],
            'invoice_no': g['invoice_no'], 'date': g['date'],
            'direction': g['direction'], 'party': g['party'],
            'amount': fmt_amount(g['amount_i'], 2),
            'tax': fmt_amount(g['tax_i'], 2),
            'currency': g['currency'], 'status': g['status'],
            'partner_id': g['partner_id'], 'partner_name': g['partner_name'],
            'dup': key in existing, 'error': '',
        })
    # 异常行按原始行号插回，保持预览顺序
    out.extend(errors)
    out.sort(key=lambda x: x['line'])
    return out


def preview(conn, data, filename=''):
    rows = parse(conn, data, filename)
    valid = [r for r in rows if not r['error']]
    return {
        'rows': rows,
        'summary': {
            'total': len(rows),
            'new': sum(1 for r in rows if not r['error'] and not r['dup']),
            'dup': sum(1 for r in rows if r['dup']),
            'invalid': sum(1 for r in rows if r['error']),
            'output': sum(1 for r in valid if r['direction'] == 'OUTPUT'),
            'input': sum(1 for r in valid if r['direction'] == 'INPUT'),
            'matched': sum(1 for r in valid if r['partner_id']),
        },
    }


def _partner_for(conn, name, direction, batch=None):
    name = (name or '').strip()
    if not name:
        return None
    row = conn.execute("SELECT id FROM partner WHERE name=?", (name,)).fetchone()
    if row:
        return row['id']
    return conn.execute(
        "INSERT INTO partner(name,partner_type,default_currency,default_credit_days,import_batch) "
        "VALUES(?,?,?,30,?)",
        (name, 'CUSTOMER' if direction == 'OUTPUT' else 'SUPPLIER',
         base_currency(conn), batch)).lastrowid


def commit(conn, data, filename='', batch=None, user_name=''):
    pv = preview(conn, data, filename)
    # BIZ-20：批次号加毫秒+随机后缀，避免同一秒内两次导入撞 import_log.batch 唯一约束
    batch = batch or (f'taxinv-{today()}-{int(time.time() * 1000)}-'
                      f'{uuid.uuid4().hex[:6]}')
    created = 0
    pending = [r for r in pv['rows'] if not r['error'] and not r['dup']]
    for r in pending:
        services.assert_period_open(conn, r['date'], '导入发票')
    for r in pending:
        amt = _amount(r['amount'])
        tax = _amount(r['tax'])
        if amt <= 0 or tax < 0 or tax > amt:
            raise InputError(f"发票 {r['invoice_no']} 价税数据不合法"
                             f"（价税合计 {fmt_amount(amt, 2)}，税额 {fmt_amount(tax, 2)}）")
        pid = r['partner_id'] or _partner_for(conn, r['party'], r['direction'], batch)
        if not pid:
            continue
        base_ccy = base_currency(conn)
        rate = 1000000 if r['currency'] == base_ccy else get_rate(conn, r['currency'], r['date'])
        conn.execute(
            "INSERT INTO invoice(invoice_no,invoice_type,partner_id,invoice_date,currency_code,"
            "amount_orig,rate,amount_base,tax_amount_orig,status,remark,import_batch) "
            "VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
            (r['invoice_no'], r['direction'], pid, r['date'], r['currency'],
             amt, rate, int(round(amt * rate / 1000000)), tax,
             r['status'], '税局发票导入', batch))
        created += 1
    conn.execute(
        "INSERT INTO import_log(batch,kind,filename,created,skipped,user_name) "
        "VALUES(?,?,?,?,?,?)",
        (batch, 'taxinv', filename, created,
         pv['summary']['dup'] + pv['summary']['invalid'], user_name))
    return {'created': created, 'batch': batch,
            'skipped': pv['summary']['dup'] + pv['summary']['invalid'],
            'summary': pv['summary']}
