#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""批量导入：解析预览 → 勾选提交 → 逐行回执 → 失败重试。

设计要点
- 预览阶段把每一行归一化后落到 import_row，状态为 PENDING / INVALID / DUP / IMPORTED；
- 提交阶段只处理用户勾选的行，逐行独立 SAVEPOINT，单行失败不影响其他行；
- 同一批次重复提交（带同一 idempotency_key）直接返回已有回执，不会重复建单；
- 跨批次用业务键指纹（row_key）判重，已成功导入的行默认拒绝再次导入。
"""
import datetime
import hashlib
import json
import secrets

from core import InputError, fmt_amount, parse_amount
import db
import exports
import services

KINDS = ('docs', 'txns')
KIND_LABEL = {'docs': '应收应付单', 'txns': '资金流水'}

# 行状态：PENDING 待导入 / INVALID 校验失败 / DUP 疑似重复 /
#         IMPORTED 已导入过 / OK 成功 / FAIL 失败 / SKIP 跳过
ROW_STATUS_LABEL = {
    'PENDING': '可导入', 'INVALID': '校验失败', 'DUP': '疑似重复',
    'IMPORTED': '已导入', 'OK': '成功', 'FAIL': '失败', 'SKIP': '跳过',
}
TERMINAL = ('OK', 'FAIL', 'SKIP', 'IMPORTED')


def new_batch_no(kind):
    return (f"IMP-{kind.upper()}-{datetime.datetime.now():%Y%m%d-%H%M%S}-"
            f"{secrets.token_hex(3).upper()}")


def required_role(conn, kind):
    """导入权限按单据类型可配置（sys_config.import_roles，默认都要求管理员）。"""
    raw = db.cfg(conn, 'import_roles', '') or ''
    try:
        conf = json.loads(raw) if raw else {}
    except ValueError:
        conf = {}
    role = str(conf.get(kind) or 'ADMIN').upper()
    return role if role in ('CLERK', 'APPROVER', 'ADMIN') else 'ADMIN'


def _key_hash(key):
    return hashlib.sha1(repr(key).encode('utf-8')).hexdigest()


def _doc_summary(p):
    return (f"{'应收' if p['direction'] == 'AR' else '应付'} · {p['doc_date']} · "
            f"{p['partner_name']} · {p['currency_code']} {p['amount_orig']}")


def _txn_summary(p):
    label = {'RECEIPT': '收款', 'PAYMENT': '付款', 'OTHER': '其他收支',
             'TRANSFER': '转账', 'REFUND': '退款'}.get(p['txn_type'], p['txn_type'])
    return (f"{label} · {p['txn_date']} · {p['partner_name'] or '—'} · "
            f"{p['currency_code']} {p['amount_orig']}")


def _parse_docs(conn, rows, hm):
    for need, label in (('direction', '方向'), ('date', '业务日期'),
                        ('partner', '往来单位'), ('amount', '金额')):
        if need not in hm:
            raise InputError(f'缺少必需列：{label}')
    parsed = []
    for i, row in enumerate(rows[1:], start=2):
        try:
            raw_dir = exports._norm(exports._cell(row, hm['direction']))
            direction = exports.DIR_MAP.get(raw_dir)
            if not direction:
                raise InputError('方向只能填「应收」或「应付」')
            ccy = str(exports._cell(row, hm.get('ccy')) or db.base_currency(conn)).strip().upper()
            if not conn.execute("SELECT 1 FROM currency WHERE code=? AND is_active=1",
                                (ccy,)).fetchone():
                raise InputError(f'币种 {ccy} 不存在或已停用')
            partner_name = str(exports._cell(row, hm['partner']) or '').strip()
            if not partner_name:
                raise InputError('往来单位不能为空')
            doc_date = exports._date(exports._cell(row, hm['date']), '业务日期')
            due = (exports._date(exports._cell(row, hm.get('due')), '到期日')
                   if exports._cell(row, hm.get('due')) else None)
            if due and due < doc_date:
                raise InputError('到期日不能早于业务日期')
            amount = fmt_amount(exports._amount(exports._cell(row, hm['amount'])), 2)
            if float(amount) <= 0:
                raise InputError('金额必须大于 0')
            rate_cell = exports._cell(row, hm.get('rate'))
            if rate_cell is not None:
                try:
                    float(str(rate_cell).replace(',', ''))
                except ValueError:
                    raise InputError('汇率必须是数字')
            parsed.append({
                'row_no': i,
                'payload': {
                    'direction': direction, 'doc_date': doc_date,
                    'partner_name': partner_name, 'currency_code': ccy,
                    'amount_orig': amount,
                    'rate': (str(rate_cell).strip() if rate_cell is not None else None),
                    'due_date': due,
                    'category_name': exports._cell(row, hm.get('category')),
                    'remark': str(exports._cell(row, hm.get('remark')) or ''),
                    'settlement_no': str(exports._cell(row, hm.get('settlement_no')) or ''),
                },
                'error': None,
            })
        except InputError as e:
            parsed.append({'row_no': i, 'payload': None, 'error': str(e)})
    return parsed


def _parse_txns(conn, rows, hm):
    for need, label in (('type', '类型'), ('date', '日期'),
                        ('account', '账户'), ('amount', '金额')):
        if need not in hm:
            raise InputError(f'缺少必需列：{label}')
    parsed = []
    for i, row in enumerate(rows[1:], start=2):
        try:
            t = exports.TXN_MAP.get(exports._norm(exports._cell(row, hm['type'])))
            if not t:
                raise InputError('类型只能填 收款/付款/其他收支/转账')
            acc = exports._find_account(conn, exports._cell(row, hm['account']))
            ccy = str(exports._cell(row, hm.get('ccy')) or acc['currency_code']).strip().upper()
            if ccy != acc['currency_code']:
                raise InputError(f'币种 {ccy} 与账户币种 {acc["currency_code"]} 不一致')
            txn_date = exports._date(exports._cell(row, hm['date']), '日期')
            amount = fmt_amount(exports._amount(exports._cell(row, hm['amount']),
                                                allow_negative=(t == 'OTHER')), 2)
            if t != 'OTHER' and float(amount) <= 0:
                raise InputError('金额必须大于 0')
            parsed.append({
                'row_no': i,
                'payload': {
                    'txn_type': t, 'txn_date': txn_date,
                    'partner_name': str(exports._cell(row, hm['partner']) or '').strip(),
                    'account_id': acc['id'], 'account_name': acc['name'],
                    'currency_code': ccy, 'amount_orig': amount,
                    'category_name': exports._cell(row, hm.get('category')),
                    'remark': str(exports._cell(row, hm.get('remark')) or ''),
                },
                'error': None,
            })
        except InputError as e:
            parsed.append({'row_no': i, 'payload': None, 'error': str(e)})
    return parsed


def _txn_row_key(p):
    return _key_hash(exports._txn_key(
        p['txn_type'], p['txn_date'], p['partner_name'], p['account_id'],
        p['currency_code'], p['amount_orig'], p['remark']))


def _existing_keys(conn, kind):
    return exports._existing_doc_keys(conn) if kind == 'docs' else exports._existing_txn_keys(conn)


def _row_key(conn, kind, p):
    if kind == 'docs':
        due = p['due_date']
        if not due:
            due = exports._default_due(conn, p['partner_name'], p['doc_date'])
        return _key_hash(exports._doc_key(
            p['direction'], p['doc_date'], p['partner_name'], p['currency_code'],
            p['amount_orig'], due, p['remark']))
    return _txn_row_key(p)


def preview(conn, kind, data, filename, options, user_name):
    """解析文件并落批次，返回批次详情（含每行状态与原因）。"""
    if kind not in KINDS:
        raise InputError('不支持的导入类型')
    rows = exports._read_rows(data, filename)
    hm = exports._header_map(rows[0])
    parsed = _parse_docs(conn, rows, hm) if kind == 'docs' else _parse_txns(conn, rows, hm)

    existing = _existing_keys(conn, kind)
    seen = set()
    batch_no = new_batch_no(kind)
    conn.execute(
        "INSERT INTO import_batch(batch_no,kind,filename,user_name,total_rows,"
        "status,options,updated_at) VALUES(?,?,?,?,?,'PREVIEW',?,datetime('now','localtime'))",
        (batch_no, kind, filename, user_name, len(parsed),
         json.dumps(options or {}, ensure_ascii=False)))

    for item in parsed:
        p = item['payload']
        status, error, row_key, summary = 'INVALID', item['error'], None, ''
        if p:
            row_key = _row_key(conn, kind, p)
            summary = _doc_summary(p) if kind == 'docs' else _txn_summary(p)
            status, error = 'PENDING', None
            imported = conn.execute(
                "SELECT batch_no FROM import_row WHERE row_key=? AND status='OK' "
                "AND batch_no<>? ORDER BY id DESC LIMIT 1", (row_key, batch_no)).fetchone()
            if row_key in existing or row_key in seen:
                status, error = 'DUP', '与已有数据或文件内其他行业务键相同'
            elif imported:
                # 跨批次同业务键同样按「疑似重复」处理：允许用户确认后导入，
                # 但默认跳过，避免网络重传/误操作产生重复单据。
                status, error = 'DUP', f"与已导入数据相同（批次 {imported['batch_no']}）"
        seen.add(row_key)
        conn.execute(
            "INSERT INTO import_row(batch_no,row_no,row_key,summary,payload,status,error,"
            "updated_at) VALUES(?,?,?,?,?,?,?,datetime('now','localtime'))",
            (batch_no, item['row_no'], row_key, summary,
             json.dumps(p, ensure_ascii=False) if p else None, status, error))
    _recount(conn, batch_no)
    return detail(conn, batch_no)


def _recount(conn, batch_no):
    counts = {'PENDING': 0, 'INVALID': 0, 'DUP': 0, 'IMPORTED': 0,
              'OK': 0, 'FAIL': 0, 'SKIP': 0}
    for r in conn.execute("SELECT status, COUNT(*) c FROM import_row WHERE batch_no=? "
                          "GROUP BY status", (batch_no,)):
        counts[r['status']] = r['c']
    pending = conn.execute(
        "SELECT COUNT(*) c FROM import_row WHERE batch_no=? AND status IN ('PENDING','DUP')",
        (batch_no,)).fetchone()['c']
    acted = counts['OK'] + counts['FAIL'] + counts['SKIP']
    if acted == 0:
        status = 'PREVIEW'
    elif counts['FAIL'] == 0 and pending == 0:
        status = 'DONE'
    else:
        status = 'PARTIAL'
    conn.execute(
        "UPDATE import_batch SET success=?, failed=?, skipped=?, duplicate=?, status=?,"
        " updated_at=datetime('now','localtime') WHERE batch_no=?",
        (counts['OK'], counts['FAIL'], counts['SKIP'],
         counts['DUP'] + counts['IMPORTED'], status, batch_no))
    return counts


def detail(conn, batch_no):
    b = conn.execute("SELECT * FROM import_batch WHERE batch_no=?", (batch_no,)).fetchone()
    if not b:
        raise InputError('导入批次不存在')
    rows = conn.execute(
        "SELECT * FROM import_row WHERE batch_no=? ORDER BY row_no", (batch_no,)).fetchall()
    out_rows = []
    for r in rows:
        out_rows.append({
            'row_no': r['row_no'], 'status': r['status'],
            'status_label': ROW_STATUS_LABEL.get(r['status'], r['status']),
            'summary': r['summary'], 'error': r['error'] or '',
            'doc_id': r['doc_id'], 'doc_no': r['doc_no'],
            'payload': json.loads(r['payload']) if r['payload'] else None,
        })
    opts = {}
    try:
        opts = json.loads(b['options'] or '{}')
    except ValueError:
        pass
    return {
        'batch_no': b['batch_no'], 'kind': b['kind'], 'kind_label': KIND_LABEL.get(b['kind']),
        'filename': b['filename'], 'user_name': b['user_name'],
        'created_at': b['created_at'], 'status': b['status'],
        'total_rows': b['total_rows'], 'selected_rows': b['selected_rows'],
        'success': b['success'], 'failed': b['failed'], 'skipped': b['skipped'],
        'duplicate': b['duplicate'], 'options': opts, 'rows': out_rows,
    }


def commit(conn, batch_no, row_nos, allow_duplicate=False, dup_reason='',
           idem_key=None, user_name='', user=None):
    b = conn.execute("SELECT * FROM import_batch WHERE batch_no=?", (batch_no,)).fetchone()
    if not b:
        raise InputError('导入批次不存在')
    # 同一批次、同一幂等键重复提交：直接返回已有回执，绝不重复建单。
    if idem_key and b['idempotency_key'] == idem_key:
        return detail(conn, batch_no)

    if row_nos:
        try:
            wanted = sorted({int(x) for x in row_nos})
        except (TypeError, ValueError):
            raise InputError('行号不合法')
    else:
        wanted = [r['row_no'] for r in conn.execute(
            "SELECT row_no FROM import_row WHERE batch_no=? AND status IN ('PENDING','DUP','FAIL')"
            " ORDER BY row_no", (batch_no,))]
    if not wanted:
        raise InputError('请至少选择一行要导入的数据')

    rows = conn.execute(
        f"SELECT * FROM import_row WHERE batch_no=? AND row_no IN ({','.join('?' * len(wanted))})"
        f" ORDER BY row_no", [batch_no] + wanted).fetchall()
    if not rows:
        raise InputError('选中的行不存在')

    opts = {}
    try:
        opts = json.loads(b['options'] or '{}')
    except ValueError:
        pass
    auto = bool(opts.get('auto_create', True))
    confirm = bool(opts.get('confirm', False))

    has_dup = any(r['status'] == 'DUP' for r in rows)
    if has_dup and allow_duplicate and not str(dup_reason or '').strip():
        raise InputError('确认导入疑似重复数据时必须填写原因')

    if idem_key:
        conn.execute("UPDATE import_batch SET idempotency_key=? WHERE batch_no=?",
                     (idem_key, batch_no))

    for r in rows:
        if r['status'] in ('OK', 'IMPORTED'):
            continue
        if r['status'] == 'INVALID':
            conn.execute("UPDATE import_row SET status='SKIP', error=?, "
                         "updated_at=datetime('now','localtime') WHERE id=?",
                         (f"校验未通过：{r['error'] or ''}", r['id']))
            continue
        if r['status'] == 'DUP' and not allow_duplicate:
            conn.execute("UPDATE import_row SET status='SKIP', error=?, "
                         "updated_at=datetime('now','localtime') WHERE id=?",
                         ('疑似重复，未勾选「确认导入」', r['id']))
            continue
        if r['row_key'] and not allow_duplicate:
            other = conn.execute(
                "SELECT batch_no, doc_no FROM import_row WHERE row_key=? AND status='OK' "
                "AND batch_no<>? LIMIT 1", (r['row_key'], batch_no)).fetchone()
            if other:
                conn.execute("UPDATE import_row SET status='SKIP', error=?, "
                             "updated_at=datetime('now','localtime') WHERE id=?",
                             (f"已导入（批次 {other['batch_no']}）", r['id']))
                continue

        payload = json.loads(r['payload']) if r['payload'] else None
        if not payload:
            conn.execute("UPDATE import_row SET status='FAIL', error='行数据为空', "
                         "updated_at=datetime('now','localtime') WHERE id=?", (r['id'],))
            continue
        conn.execute('SAVEPOINT imp_row')
        try:
            if b['kind'] == 'docs':
                pid = exports._find_partner(conn, payload['partner_name'],
                                            payload['direction'], auto)
                did = services.create_doc(conn, {
                    'direction': payload['direction'], 'partner_id': pid,
                    'doc_date': payload['doc_date'], 'due_date': payload.get('due_date'),
                    'currency_code': payload['currency_code'],
                    'amount_orig': payload['amount_orig'], 'rate': payload.get('rate'),
                    'category_id': exports._find_category(conn, payload.get('category_name')),
                    'remark': payload.get('remark'),
                    'settlement_no': payload.get('settlement_no')}, user=user)
                if confirm:
                    services.confirm_doc(conn, did, user=user)
                doc_no = conn.execute("SELECT doc_no FROM ar_ap_doc WHERE id=?",
                                      (did,)).fetchone()['doc_no']
            else:
                pid = None
                if payload['partner_name']:
                    pid = exports._find_partner(
                        conn, payload['partner_name'],
                        'AP' if payload['txn_type'] == 'PAYMENT' else 'AR', auto)
                cat = exports._find_category(conn, payload.get('category_name')) \
                    if payload['txn_type'] in ('OTHER', 'REFUND') else None
                did = services.create_txn(conn, {
                    'txn_type': payload['txn_type'], 'partner_id': pid,
                    'account_id': payload['account_id'],
                    'txn_date': payload['txn_date'],
                    'currency_code': payload['currency_code'],
                    'amount_orig': payload['amount_orig'],
                    'category_id': cat, 'remark': payload.get('remark')},
                    allow_cross_type=True, user=user)
                doc_no = conn.execute("SELECT doc_no FROM cash_txn WHERE id=?",
                                      (did,)).fetchone()['doc_no']
            conn.execute('RELEASE imp_row')
            conn.execute("UPDATE import_row SET status='OK', error=NULL, doc_id=?, doc_no=?, "
                         "updated_at=datetime('now','localtime') WHERE id=?",
                         (did, doc_no, r['id']))
        except Exception as e:                       # 单行失败只回滚本行
            conn.execute('ROLLBACK TO imp_row')
            conn.execute('RELEASE imp_row')
            conn.execute("UPDATE import_row SET status='FAIL', error=?, "
                         "updated_at=datetime('now','localtime') WHERE id=?",
                         (str(e)[:300], r['id']))

    conn.execute(
        "UPDATE import_batch SET selected_rows=(SELECT COUNT(*) FROM import_row "
        "WHERE batch_no=? AND status IN ('OK','FAIL','SKIP')) WHERE batch_no=?",
        (batch_no, batch_no))
    _recount(conn, batch_no)
    if user_name:
        db.log_op(conn, user_name, 'IMPORT_COMMIT', 'IMPORT', None,
                  f"{batch_no} 选中 {len(rows)} 行"
                  + (f"（确认重复原因：{dup_reason[:80]}）" if allow_duplicate and dup_reason else ''))
    return detail(conn, batch_no)


def list_batches(conn, qs, user=None):
    where, args = " WHERE 1=1", []
    if qs.get('kind'):
        where += " AND kind=?"
        args.append(qs['kind'])
    if qs.get('status'):
        where += " AND status=?"
        args.append(qs['status'])
    if qs.get('q'):
        kw = f"%{qs['q'].strip()}%"
        where += " AND (batch_no LIKE ? OR filename LIKE ? OR user_name LIKE ?)"
        args += [kw, kw, kw]
    if qs.get('from'):
        where += " AND date(created_at)>=?"
        args.append(qs['from'])
    if qs.get('to'):
        where += " AND date(created_at)<=?"
        args.append(qs['to'])
    # 录入员只看自己的批次；审核员及以上看全部。
    # 注意：user 来自 auth.get_session()，是 sqlite3.Row，不支持字典的取值方法，
    # 必须用下标访问；误用会让整个接口 500（v3.5.14 引入，v3.6.1 修复）。
    if user is not None and user['role'] == 'CLERK':
        where += " AND user_name=?"
        args.append(user['name'])
    try:
        limit = max(1, min(int(qs.get('limit') or 50), 200))
    except (TypeError, ValueError):
        limit = 50
    rows = conn.execute(
        "SELECT * FROM import_batch" + where + " ORDER BY id DESC LIMIT ?",
        args + [limit]).fetchall()
    return [{'batch_no': r['batch_no'], 'kind': r['kind'],
             'kind_label': KIND_LABEL.get(r['kind'], r['kind']),
             'filename': r['filename'], 'user_name': r['user_name'],
             'created_at': r['created_at'], 'status': r['status'],
             'total_rows': r['total_rows'], 'selected_rows': r['selected_rows'],
             'success': r['success'], 'failed': r['failed'], 'skipped': r['skipped'],
             'duplicate': r['duplicate']} for r in rows]
