#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""发票与应收应付的智能推荐关联。

规则全部来自配置（sys_config.invoice_match_rules），默认值只是初始建议，
可在「系统设置 → 发票匹配规则」里调整权重、开关、候选窗口，不需要改代码。

推荐只做排序与解释，不会自动建立关联；关联必须由用户在前端确认后调用
link/link-batch 接口完成。
"""
import json

from core import InputError, fmt_amount
import db

DEFAULT_CONFIG = {
    'window_days': 365,          # 候选单据日期窗口（发票日期前后 N 天）
    'max_candidates': 20,        # 返回给前端的候选数量
    'min_confidence': 0,         # 低于该置信度的候选不返回（0-100）
    'rules': [
        {'key': 'settlement_no', 'label': '结算单号精确匹配', 'weight': 45, 'enabled': True},
        {'key': 'invoice_no', 'label': '票号等于单据结算单号', 'weight': 40, 'enabled': True},
        {'key': 'amount_exact', 'label': '可关联金额完全相等', 'weight': 30, 'enabled': True},
        {'key': 'amount_partial', 'label': '金额可部分匹配', 'weight': 16, 'enabled': True},
        {'key': 'date_near', 'label': '开票日与业务日相近', 'weight': 15, 'enabled': True},
        {'key': 'partner', 'label': '往来单位一致', 'weight': 15, 'enabled': True},
        {'key': 'tax_amount', 'label': '价税合计与单据金额一致', 'weight': 10, 'enabled': True},
    ],
}
RULE_KEYS = {r['key'] for r in DEFAULT_CONFIG['rules']}


def load_config(conn):
    raw = db.cfg(conn, 'invoice_match_rules', '') or ''
    conf = json.loads(json.dumps(DEFAULT_CONFIG))       # deep copy
    if raw:
        try:
            user_conf = json.loads(raw)
        except ValueError:
            user_conf = {}
        if isinstance(user_conf, dict):
            for key in ('window_days', 'max_candidates', 'min_confidence'):
                if key in user_conf:
                    conf[key] = user_conf[key]
            if isinstance(user_conf.get('rules'), list):
                by_key = {r['key']: r for r in user_conf['rules']
                          if isinstance(r, dict) and r.get('key') in RULE_KEYS}
                merged = []
                for base in DEFAULT_CONFIG['rules']:
                    r = dict(base)
                    if base['key'] in by_key:
                        r['weight'] = by_key[base['key']].get('weight', r['weight'])
                        r['enabled'] = bool(by_key[base['key']].get('enabled', True))
                        r['label'] = by_key[base['key']].get('label') or r['label']
                    merged.append(r)
                conf['rules'] = merged
    return conf


def save_config(conn, data):
    if not isinstance(data, dict):
        raise InputError('配置格式不正确')
    conf = load_config(conn)
    for key, lo, hi in (('window_days', 1, 3650), ('max_candidates', 1, 100),
                        ('min_confidence', 0, 100)):
        if key in data:
            try:
                v = int(data[key])
            except (TypeError, ValueError):
                raise InputError(f'{key} 必须是整数')
            if not lo <= v <= hi:
                raise InputError(f'{key} 需在 {lo}-{hi} 之间')
            conf[key] = v
    if isinstance(data.get('rules'), list):
        by_key = {r['key']: r for r in data['rules']
                  if isinstance(r, dict) and r.get('key') in RULE_KEYS}
        rules = []
        for base in conf['rules']:
            r = dict(base)
            if base['key'] in by_key:
                src = by_key[base['key']]
                if 'weight' in src:
                    try:
                        w = int(src['weight'])
                    except (TypeError, ValueError):
                        raise InputError('权重必须是整数')
                    if not 0 <= w <= 100:
                        raise InputError('权重需在 0-100 之间')
                    r['weight'] = w
                if 'enabled' in src:
                    r['enabled'] = bool(src['enabled'])
            rules.append(r)
        conf['rules'] = rules
    conn.execute("INSERT OR REPLACE INTO sys_config(key,value) VALUES('invoice_match_rules',?)",
                 (json.dumps(conf, ensure_ascii=False),))
    return conf


def _rule_map(conf):
    return {r['key']: r for r in conf['rules'] if r.get('enabled', True)}


def _match(conf, inv, doc, prev_unlinked=False):
    """对单个候选打分，返回 (score, max_score, reasons, warnings, matched_fields)。"""
    rules = _rule_map(conf)
    reasons, warnings, fields = [], [], []
    score = 0
    # 分母固定为「所有启用规则的权重和」：缺项会降低置信度，而不是把分母缩小。
    max_score = sum(int(r['weight']) for r in rules.values())

    def add(key, detail, factor=1.0):
        nonlocal score
        r = rules.get(key)
        if not r:
            return
        w = int(r['weight'])
        got = round(w * factor, 1)
        score += got
        if factor > 0:
            reasons.append({'key': key, 'label': r['label'], 'detail': detail,
                            'weight': w, 'score': got})

    remain_inv = inv['amount_orig'] - inv['linked']
    remain_doc = doc['amount_orig'] - doc['invoiced_orig']

    # 1) 结算单号 / 票号精确匹配
    inv_sn = (inv['settlement_no'] or '').strip()
    doc_sn = (doc['settlement_no'] or '').strip()
    if inv_sn and doc_sn and inv_sn == doc_sn:
        add('settlement_no', f'结算单号同为 {inv_sn}')
        fields.append('settlement_no')
    if (inv['invoice_no'] or '').strip() and (inv['invoice_no'] or '').strip() == doc_sn:
        add('invoice_no', f'票号与单据结算单号一致（{doc_sn}）')
        fields.append('invoice_no')

    # 2) 金额
    if remain_inv > 0 and remain_doc > 0:
        if remain_inv == remain_doc:
            add('amount_exact', f'可关联余额均为 {fmt_amount(remain_inv, 2)}')
            fields.append('amount')
        else:
            small, big = sorted((remain_inv, remain_doc))
            ratio = small / big if big else 0
            if ratio >= 0.3:
                add('amount_partial', f'发票余 {fmt_amount(remain_inv, 2)}，'
                                     f'单据未开票 {fmt_amount(remain_doc, 2)}（可部分关联）',
                    factor=round(ratio, 2))
                fields.append('amount')
            else:
                warnings.append(f'金额差异较大：发票余 {fmt_amount(remain_inv, 2)} / '
                                f'单据未开票 {fmt_amount(remain_doc, 2)}')

    # 3) 日期
    try:
        import datetime
        d1 = datetime.date.fromisoformat(inv['invoice_date'])
        d2 = datetime.date.fromisoformat(doc['doc_date'])
        days = abs((d1 - d2).days)
        if days <= 3:
            add('date_near', f'开票日与业务日相差 {days} 天')
            fields.append('date')
        elif days <= 15:
            add('date_near', f'相差 {days} 天', 0.7)
            fields.append('date')
        elif days <= 45:
            add('date_near', f'相差 {days} 天', 0.4)
            fields.append('date')
        elif days <= 90:
            add('date_near', f'相差 {days} 天', 0.2)
            fields.append('date')
        else:
            warnings.append(f'开票日与业务日相差 {days} 天，请确认是否同一笔业务')
    except ValueError:
        pass

    # 4) 往来单位
    if inv['partner_id'] and inv['partner_id'] == doc['partner_id']:
        add('partner', '往来单位一致')
        fields.append('partner')
    elif inv['partner_id'] != doc['partner_id']:
        warnings.append('往来单位不一致，不能直接关联')

    # 5) 价税合计（发票不含税金额 == 单据金额）
    inv_net = inv['amount_orig'] - (inv['tax_amount_orig'] or 0)
    if remain_doc > 0 and inv_net == remain_doc:
        add('tax_amount', f'不含税金额 {fmt_amount(inv_net, 2)} 与单据未开票额一致')
        fields.append('tax_amount')

    if remain_doc <= 0:
        warnings.append('该单据已开票完毕，只能查看或先解除已有开票关联')
    if prev_unlinked:
        warnings.append('该发票与这张单据曾解除过关联，确认是否重新建立')

    # 精确键命中时给一个下限，避免金额差异把强匹配压下去
    if ('settlement_no' in fields or 'invoice_no' in fields) and max_score:
        score = max(score, max_score * 0.9)
    return score, max_score, reasons, warnings, fields


def _confidence(score, max_score):
    if max_score <= 0:
        return 0
    return max(0, min(99, round(score / max_score * 100)))


def _prev_unlinked(conn, invoice_id):
    rows = conn.execute(
        "SELECT doc_id, action FROM invoice_link_log WHERE invoice_id=? ORDER BY id DESC",
        (invoice_id,)).fetchall()
    out, seen = set(), set()
    for r in rows:
        if r['doc_id'] in seen:            # 只看每张单据最近一次动作
            continue
        seen.add(r['doc_id'])
        if r['action'] == 'UNLINK':
            out.add(r['doc_id'])
    return out


def recommend_for_invoice(conn, inv_id, limit=None, include_unlinked=False):
    inv = conn.execute(
        "SELECT i.*, p.name AS partner_name, c.decimal_places AS dp,"
        " (SELECT COALESCE(SUM(amount_orig),0) FROM invoice_link WHERE invoice_id=i.id) AS linked"
        " FROM invoice i JOIN partner p ON p.id=i.partner_id"
        " JOIN currency c ON c.code=i.currency_code WHERE i.id=?", (inv_id,)).fetchone()
    if not inv:
        raise InputError('发票不存在')
    if inv['status'] != 'VALID':
        raise InputError('发票已作废，不能推荐关联')
    conf = load_config(conn)
    window = int(conf['window_days'])
    direction = 'AR' if inv['invoice_type'] == 'OUTPUT' else 'AP'
    import datetime
    d = datetime.date.fromisoformat(inv['invoice_date'])
    start = (d - datetime.timedelta(days=window)).isoformat()
    end = (d + datetime.timedelta(days=window)).isoformat()
    inv_sn = (inv['settlement_no'] or '').strip()
    invoice_no = (inv['invoice_no'] or '').strip()

    # 候选集只走索引列（方向/币种/往来单位/日期），避免全表扫描
    rows = conn.execute(
        "SELECT d.*, p.name AS partner_name, c.decimal_places AS dp"
        " FROM ar_ap_doc d JOIN partner p ON p.id=d.partner_id"
        " JOIN currency c ON c.code=d.currency_code"
        " WHERE d.direction=? AND d.currency_code=?"
        " AND d.doc_status IN ('CONFIRMED','PARTIAL_SETTLED','SETTLED')"
        " AND (d.partner_id=? OR (d.settlement_no IS NOT NULL AND d.settlement_no<>''"
        "      AND d.settlement_no IN (?,?)))"
        " AND (d.amount_orig > d.invoiced_orig"
        "      OR (d.settlement_no IS NOT NULL AND d.settlement_no<>''"
        "          AND d.settlement_no IN (?,?)))"
        " AND d.doc_date BETWEEN ? AND ?"
        " ORDER BY d.doc_date DESC, d.id DESC LIMIT 300",
        (direction, inv['currency_code'], inv['partner_id'], inv_sn, invoice_no,
         inv_sn, invoice_no, start, end)).fetchall()

    prev = _prev_unlinked(conn, inv_id)
    candidates = []
    for doc in rows:
        if doc['id'] in prev and not include_unlinked:
            continue
        score, max_score, reasons, warnings, fields = _match(
            conf, inv, doc, prev_unlinked=doc['id'] in prev)
        conf_pct = _confidence(score, max_score)
        if conf_pct < int(conf['min_confidence']):
            continue
        remain_doc = doc['amount_orig'] - doc['invoiced_orig']
        suggest = min(inv['amount_orig'] - inv['linked'], remain_doc)
        linkable = (inv['amount_orig'] - inv['linked'] > 0 and remain_doc > 0
                    and doc['partner_id'] == inv['partner_id'])
        candidates.append({
            'doc_id': doc['id'], 'doc_no': doc['doc_no'], 'doc_date': doc['doc_date'],
            'due_date': doc['due_date'], 'partner_id': doc['partner_id'],
            'partner_name': doc['partner_name'], 'currency_code': doc['currency_code'],
            'amount_orig': fmt_amount(doc['amount_orig'], doc['dp']),
            'invoiced_orig': fmt_amount(doc['invoiced_orig'], doc['dp']),
            'uninvoiced_orig': fmt_amount(remain_doc, doc['dp']),
            'settlement_no': doc['settlement_no'] or '',
            'doc_status': doc['doc_status'], 'invoice_status': doc['invoice_status'],
            'score': round(score, 1), 'max_score': max_score, 'confidence': conf_pct,
            'reasons': reasons, 'matched_fields': fields, 'warnings': warnings,
            'suggested_amount': fmt_amount(suggest, doc['dp']) if suggest > 0 else '0.00',
            'linkable': linkable,
            'previously_unlinked': doc['id'] in prev,
        })
    candidates.sort(key=lambda x: (-x['score'], x['doc_date']))
    limit = int(limit or conf['max_candidates'])
    return {
        'invoice': {
            'id': inv['id'], 'invoice_no': inv['invoice_no'],
            'invoice_type': inv['invoice_type'], 'partner_name': inv['partner_name'],
            'invoice_date': inv['invoice_date'], 'currency_code': inv['currency_code'],
            'amount_orig': fmt_amount(inv['amount_orig'], inv['dp']),
            'tax_amount_orig': fmt_amount(inv['tax_amount_orig'], inv['dp']),
            'settlement_no': inv_sn,
            'unlinked_orig': fmt_amount(inv['amount_orig'] - inv['linked'], inv['dp']),
            'dp': inv['dp'],
        },
        'config': {k: conf[k] for k in ('window_days', 'max_candidates', 'min_confidence')},
        'rules': conf['rules'],
        'candidates': candidates[:limit],
    }


def recommend_for_doc(conn, doc_id, limit=None):
    """反向：给一张应收/应付推荐可关联发票。"""
    doc = conn.execute(
        "SELECT d.*, p.name AS partner_name, c.decimal_places AS dp"
        " FROM ar_ap_doc d JOIN partner p ON p.id=d.partner_id"
        " JOIN currency c ON c.code=d.currency_code WHERE d.id=?", (doc_id,)).fetchone()
    if not doc:
        raise InputError('单据不存在')
    if doc['doc_status'] in ('DRAFT', 'VOID', 'CLOSED'):
        raise InputError('该单据当前状态不可开票')
    conf = load_config(conn)
    window = int(conf['window_days'])
    itype = 'OUTPUT' if doc['direction'] == 'AR' else 'INPUT'
    import datetime
    d = datetime.date.fromisoformat(doc['doc_date'])
    start = (d - datetime.timedelta(days=window)).isoformat()
    end = (d + datetime.timedelta(days=window)).isoformat()
    doc_sn = (doc['settlement_no'] or '').strip()
    rows = conn.execute(
        "SELECT i.*, p.name AS partner_name, c.decimal_places AS dp,"
        " (SELECT COALESCE(SUM(amount_orig),0) FROM invoice_link WHERE invoice_id=i.id) AS linked"
        " FROM invoice i JOIN partner p ON p.id=i.partner_id"
        " JOIN currency c ON c.code=i.currency_code"
        " WHERE i.invoice_type=? AND i.currency_code=? AND i.status='VALID'"
        " AND (i.partner_id=? OR (i.settlement_no IS NOT NULL AND i.settlement_no<>''"
        "      AND i.settlement_no=?))"
        " AND i.amount_orig > (SELECT COALESCE(SUM(amount_orig),0) FROM invoice_link"
        "                      WHERE invoice_id=i.id)"
        " AND i.invoice_date BETWEEN ? AND ?"
        " ORDER BY i.invoice_date DESC, i.id DESC LIMIT 300",
        (itype, doc['currency_code'], doc['partner_id'], doc_sn, start, end)).fetchall()
    out = []
    for inv in rows:
        score, max_score, reasons, warnings, fields = _match(conf, inv, doc)
        conf_pct = _confidence(score, max_score)
        if conf_pct < int(conf['min_confidence']):
            continue
        remain_inv = inv['amount_orig'] - inv['linked']
        remain_doc = doc['amount_orig'] - doc['invoiced_orig']
        out.append({
            'invoice_id': inv['id'], 'invoice_no': inv['invoice_no'],
            'invoice_date': inv['invoice_date'], 'partner_name': inv['partner_name'],
            'currency_code': inv['currency_code'],
            'amount_orig': fmt_amount(inv['amount_orig'], inv['dp']),
            'unlinked_orig': fmt_amount(remain_inv, inv['dp']),
            'settlement_no': inv['settlement_no'] or '',
            'score': round(score, 1), 'max_score': max_score, 'confidence': conf_pct,
            'reasons': reasons, 'matched_fields': fields, 'warnings': warnings,
            'suggested_amount': fmt_amount(min(remain_inv, remain_doc), doc['dp'])
            if min(remain_inv, remain_doc) > 0 else '0.00',
            'linkable': remain_inv > 0 and remain_doc > 0
                        and inv['partner_id'] == doc['partner_id'],
        })
    out.sort(key=lambda x: (-x['score'], x['invoice_date']))
    limit = int(limit or conf['max_candidates'])
    return {
        'doc': {
            'id': doc['id'], 'doc_no': doc['doc_no'], 'direction': doc['direction'],
            'partner_name': doc['partner_name'], 'doc_date': doc['doc_date'],
            'currency_code': doc['currency_code'],
            'amount_orig': fmt_amount(doc['amount_orig'], doc['dp']),
            'uninvoiced_orig': fmt_amount(doc['amount_orig'] - doc['invoiced_orig'], doc['dp']),
            'dp': doc['dp'],
        },
        'config': {k: conf[k] for k in ('window_days', 'max_candidates', 'min_confidence')},
        'rules': conf['rules'],
        'candidates': out[:limit],
    }
