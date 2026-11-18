#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""到期提醒：汇总逾期应收应付与待开票业务，通过邮件 / 企业微信机器人推送。"""
import datetime
import ipaddress
import json
import re
import smtplib
import socket
import ssl
import urllib.error
import urllib.parse
import urllib.request
from email.header import Header
from email.mime.text import MIMEText
from email.utils import formataddr

from core import InputError, fmt_amount, today
from db import cfg

SETTING_KEYS = ('remind_hour', 'remind_email', 'smtp_host', 'smtp_port', 'smtp_tls',
                'smtp_user', 'smtp_pass', 'mail_from', 'mail_to',
                'remind_wecom', 'wecom_webhook')

# 审计时脱敏的键：值只记"已改"，不落明文
SECRET_KEYS = {'smtp_pass'}
FLAG_KEYS = {'remind_email', 'remind_wecom', 'smtp_tls'}
EMAIL_RE = re.compile(r'^[^@\s,;]+@[^@\s,;]+\.[^@\s,;]+$')
HOST_RE = re.compile(r'^[A-Za-z0-9]([A-Za-z0-9._-]*[A-Za-z0-9])?$')

# BIZ-22：Webhook 只允许企业微信官方域名，并拒绝解析到内网/回环/链路本地地址（SSRF）
WECOM_HOSTS = {'qyapi.weixin.qq.com'}
# BIZ-19：失败退避与当日重试上限
RETRY_BACKOFF = datetime.timedelta(minutes=30)
MAX_FAILS_PER_DAY = 3


class _NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    """禁止跟随 3xx：避免官方域名被重定向到内网地址（SSRF 绕过）。"""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


_WECOM_OPENER = urllib.request.build_opener(_NoRedirectHandler())


def check_webhook(url):
    """校验企业微信 Webhook：https + 域名白名单 + 解析结果不得是内网地址。"""
    u = str(url or '').strip()
    if not u:
        return ''
    if len(u) > 512:
        raise InputError('企业微信 Webhook 过长')
    try:
        parsed = urllib.parse.urlparse(u)
    except ValueError:
        raise InputError('企业微信 Webhook 格式不正确')
    if parsed.scheme != 'https' or not parsed.netloc:
        raise InputError('企业微信 Webhook 必须以 https:// 开头且包含主机名')
    host = (parsed.hostname or '').lower()
    if host not in WECOM_HOSTS:
        raise InputError('企业微信 Webhook 域名不在白名单（仅允许 qyapi.weixin.qq.com）')
    try:
        infos = socket.getaddrinfo(host, None)
    except OSError:
        infos = []              # 离线/解析失败时放行，真正发送时仍会受超时与白名单约束
    for info in infos:
        try:
            ip = ipaddress.ip_address(info[4][0])
        except ValueError:
            continue
        if (ip.is_private or ip.is_loopback or ip.is_link_local
                or ip.is_reserved or ip.is_multicast or ip.is_unspecified):
            raise InputError('企业微信 Webhook 解析到非公网地址，已拒绝')
    return u


def settings(conn):
    out = {}
    for k in SETTING_KEYS:
        v = cfg(conn, k, '')
        out[k] = '' if v is None else v
    out['smtp_pass_set'] = bool(out.get('smtp_pass'))
    out.pop('smtp_pass', None)          # 不回传密码
    # webhook URL 里的 key 就是凭据，只回是否设置（L5）
    hook = out.pop('wecom_webhook', '') or ''
    out['wecom_webhook_set'] = bool(hook)
    out['wecom_webhook_host'] = hook.split('//', 1)[-1].split('/', 1)[0] if hook else ''
    return out


def _int_range(value, label, lo, hi, default=None):
    if value is None or (isinstance(value, str) and value.strip() == ''):
        return '' if default is None else str(default)
    try:
        n = int(str(value).strip())
    except (TypeError, ValueError):
        raise InputError(f'{label}必须是 {lo}–{hi} 之间的整数')
    if not lo <= n <= hi:
        raise InputError(f'{label}必须是 {lo}–{hi} 之间的整数')
    return str(n)


def _emails(value, label):
    raw = str(value or '').strip()
    if not raw:
        return ''
    parts = [x.strip() for x in raw.replace(';', ',').split(',') if x.strip()]
    for p in parts:
        if not EMAIL_RE.match(p):
            raise InputError(f'{label}格式不正确：{p}')
    return ','.join(parts)


def _validate(key, value):
    """逐项校验并返回归一化后的字符串。

    以前这里什么也不校验，管理员把 remind_hour 填成 abc 也照存；
    结果 should_run_now() 每 10 分钟抛一次 ValueError，提醒与推送全部静默停摆。
    """
    if key == 'remind_hour':
        return _int_range(value, '每日检查时间（小时）', 0, 23, 9)
    if key == 'smtp_port':
        return _int_range(value, 'SMTP 端口', 1, 65535, 465)
    if key in FLAG_KEYS:
        v = str(value if value is not None else '').strip()
        if v not in ('0', '1'):
            raise InputError(f'{key} 只能是 0 或 1')
        return v
    if key == 'smtp_host':
        v = str(value or '').strip()
        if v and not HOST_RE.match(v):
            raise InputError('SMTP 主机格式不正确')
        return v
    if key == 'smtp_user':
        v = str(value or '').strip()
        if len(v) > 128:
            raise InputError('SMTP 账号过长')
        return v
    if key in ('mail_from', 'mail_to'):
        return _emails(value, '发件人' if key == 'mail_from' else '收件人')
    if key == 'wecom_webhook':
        return check_webhook(value)
    return str(value if value is not None else '')


def save_settings(conn, data):
    """保存推送设置，返回实际变更的键（供调用方写审计日志）。"""
    changed = {}
    for k, v in data.items():
        if k == 'smtp_pass_clear':          # L4：允许清空，而不是只能设不能清
            if str(v) in ('1', 'true', 'True'):
                if cfg(conn, 'smtp_pass', ''):
                    conn.execute("INSERT OR REPLACE INTO sys_config(key,value) "
                                 "VALUES('smtp_pass','')")
                    changed['smtp_pass'] = ('***', '***')
            continue
        if k == 'smtp_pass':
            if v:
                conn.execute("INSERT OR REPLACE INTO sys_config(key,value) VALUES('smtp_pass',?)",
                             (str(v),))
                changed['smtp_pass'] = ('***', '***')
            continue
        if k not in SETTING_KEYS:
            continue
        new = _validate(k, v)
        old = cfg(conn, k, '')
        if (old or '') == new:
            continue
        conn.execute("INSERT OR REPLACE INTO sys_config(key,value) VALUES(?,?)", (k, new))
        if k in SECRET_KEYS:
            changed[k] = ('***', '***')
        elif k == 'wecom_webhook':
            changed[k] = ('已设置' if old else '未设置', '已设置' if new else '未设置')
        else:
            changed[k] = (old or '', new)
    return changed


# ---------------------------------------------------------------- 汇总
def collect(conn):
    t = today()
    overdue = conn.execute(
        "SELECT d.doc_no, d.direction, d.due_date, p.name partner_name, d.currency_code, "
        "d.amount_orig, d.settled_orig, d.amount_base, d.settled_base, c.decimal_places dp "
        "FROM ar_ap_doc d JOIN partner p ON p.id=d.partner_id "
        "JOIN currency c ON c.code=d.currency_code "
        "WHERE d.doc_status IN ('CONFIRMED','PARTIAL_SETTLED') AND d.due_date < ? "
        "ORDER BY d.due_date", (t,)).fetchall()

    pending = conn.execute(
        "SELECT d.doc_no, p.name partner_name, d.currency_code, c.decimal_places dp, "
        "d.settled_orig-d.invoiced_orig o, d.rate, d.doc_date "
        "FROM ar_ap_doc d JOIN partner p ON p.id=d.partner_id "
        "JOIN currency c ON c.code=d.currency_code "
        "WHERE d.direction='AR' AND d.doc_status IN ('CONFIRMED','PARTIAL_SETTLED','SETTLED') "
        "AND d.settled_orig > d.invoiced_orig ORDER BY d.doc_date").fetchall()

    ar_items, ap_items = [], []
    ar_units = ap_units = 0
    for r in overdue:
        days = (datetime.date.fromisoformat(t) - datetime.date.fromisoformat(r['due_date'])).days
        base = r['amount_base'] - r['settled_base']
        item = {'doc_no': r['doc_no'], 'partner': r['partner_name'], 'due_date': r['due_date'],
                'days': days, 'currency': r['currency_code'],
                'outstanding': fmt_amount(r['amount_orig'] - r['settled_orig'], r['dp']),
                'outstanding_base': fmt_amount(base, 2)}
        if r['direction'] == 'AR':
            ar_items.append(item)
            ar_units += base
        else:
            ap_items.append(item)
            ap_units += base

    pend_units = 0
    pend_items = []
    for r in pending:
        base = int(r['o'] * r['rate'] / 1000000)
        pend_units += base
        pend_items.append({'doc_no': r['doc_no'], 'partner': r['partner_name'],
                           'currency': r['currency_code'],
                           'amount': fmt_amount(r['o'], r['dp']),
                           'amount_base': fmt_amount(base, 2)})

    return {
        'date': t,
        'overdue_ar': ar_items, 'overdue_ap': ap_items, 'pending_invoice': pend_items,
        'totals': {'ar': fmt_amount(ar_units, 2), 'ap': fmt_amount(ap_units, 2),
                   'pending': fmt_amount(pend_units, 2)},
        'counts': {'ar': len(ar_items), 'ap': len(ap_items), 'pending': len(pend_items)},
    }


def has_items(data):
    return bool(data['overdue_ar'] or data['overdue_ap'] or data['pending_invoice'])


def build_text(data, company=''):
    lines = [f'【{company or "记账系统"}】{data["date"]} 财务提醒', '']
    if data['overdue_ar']:
        lines.append(f'■ 逾期应收 {data["counts"]["ar"]} 笔，合计 {data["totals"]["ar"]} 元')
        for x in data['overdue_ar'][:8]:
            lines.append(f'  · {x["partner"]} {x["doc_no"]} 逾期{x["days"]}天 '
                         f'{x["currency"]} {x["outstanding"]}')
        lines.append('')
    if data['overdue_ap']:
        lines.append(f'■ 逾期应付 {data["counts"]["ap"]} 笔，合计 {data["totals"]["ap"]} 元')
        for x in data['overdue_ap'][:8]:
            lines.append(f'  · {x["partner"]} {x["doc_no"]} 逾期{x["days"]}天 '
                         f'{x["currency"]} {x["outstanding"]}')
        lines.append('')
    if data['pending_invoice']:
        lines.append(f'■ 已收款待开票 {data["counts"]["pending"]} 笔，'
                     f'合计 {data["totals"]["pending"]} 元')
        for x in data['pending_invoice'][:8]:
            lines.append(f'  · {x["partner"]} {x["doc_no"]} {x["currency"]} {x["amount"]}')
        lines.append('')
    if not has_items(data):
        lines.append('今日无逾期与待开票事项。')
    return '\n'.join(lines)


# ---------------------------------------------------------------- 发送
def mail_ready(conn):
    """SMTP 是否具备发信条件（主机/账号/密码）。"""
    return bool(cfg(conn, 'smtp_host') and cfg(conn, 'smtp_user') and cfg(conn, 'smtp_pass'))


def send_mail_to(conn, to, subject, text):
    """向指定收件人发信；SMTP 配置复用提醒中心的设置。"""
    host = cfg(conn, 'smtp_host')
    port = int(cfg(conn, 'smtp_port', '465') or 465)
    user = cfg(conn, 'smtp_user')
    pwd = cfg(conn, 'smtp_pass')
    mail_from = cfg(conn, 'mail_from') or user
    if isinstance(to, str):
        to = [x.strip() for x in to.split(',') if x.strip()]
    else:
        to = [x for x in (to or []) if x]
    if not (host and user and pwd and to):
        return False, '邮件配置不完整（需 SMTP 主机/账号/密码/收件人）'

    msg = MIMEText(text, 'plain', 'utf-8')
    msg['Subject'] = Header(subject, 'utf-8')
    msg['From'] = formataddr((str(Header('记账系统', 'utf-8')), mail_from))
    msg['To'] = ', '.join(to)
    try:
        if port == 465:
            with smtplib.SMTP_SSL(host, port, timeout=15,
                                  context=ssl.create_default_context()) as s:
                s.login(user, pwd)
                s.sendmail(mail_from, to, msg.as_string())
        else:
            with smtplib.SMTP(host, port, timeout=15) as s:
                if cfg(conn, 'smtp_tls', '1') == '1':
                    s.starttls(context=ssl.create_default_context())
                s.login(user, pwd)
                s.sendmail(mail_from, to, msg.as_string())
        return True, f'已发送至 {len(to)} 个收件人'
    except Exception as e:
        return False, f'发送失败：{e}'


def send_email(conn, subject, text):
    return send_mail_to(conn, cfg(conn, 'mail_to'), subject, text)


def send_wecom(conn, text):
    url = cfg(conn, 'wecom_webhook')
    if not url:
        return False, '未配置企业微信 Webhook'
    try:
        url = check_webhook(url)
    except InputError as e:
        return False, f'企业微信 Webhook 校验失败：{e}'
    payload = json.dumps({'msgtype': 'text', 'text': {'content': text}},
                         ensure_ascii=False).encode('utf-8')
    req = urllib.request.Request(url, data=payload,
                                 headers={'Content-Type': 'application/json'})
    try:
        # 使用禁止重定向的 opener：3xx 重定向会抛 HTTPError，不会被带到内网地址
        with _WECOM_OPENER.open(req, timeout=15) as r:
            body = json.loads(r.read().decode('utf-8') or '{}')
        if body.get('errcode', 0) == 0:
            return True, '企业微信已推送'
        return False, f'企业微信返回错误：{body.get("errmsg")}'
    except (urllib.error.URLError, ValueError, OSError) as e:
        return False, f'企业微信推送失败：{e}'


# ---------------------------------------------------------------- 去重/退避
def channel_state(conn, kind, day):
    """读取某渠道当天的发送状态：是否成功、失败次数、最后一次尝试时间。"""
    rows = conn.execute(
        "SELECT result, sent_at FROM reminder_log WHERE kind=? AND substr(sent_at,1,10)=? "
        "ORDER BY id", (kind, day)).fetchall()
    ok = any(r['result'] == 'OK' for r in rows)
    fails = sum(1 for r in rows if r['result'] == 'FAIL')
    last = rows[-1]['sent_at'] if rows else ''
    return {'ok': ok, 'fails': fails, 'last': last}


def channel_due(conn, kind, now):
    """渠道是否该发送：今日未成功、失败未超上限、且距上次尝试已过退避时间。"""
    day = now.date().isoformat()
    st = channel_state(conn, kind, day)
    if st['ok']:
        return False, '今日已成功发送'
    if st['fails'] >= MAX_FAILS_PER_DAY:
        return False, f'今日失败已达 {MAX_FAILS_PER_DAY} 次，暂停重试'
    if st['last']:
        try:
            last_dt = datetime.datetime.strptime(st['last'], '%Y-%m-%d %H:%M:%S')
        except ValueError:
            last_dt = None
        if last_dt is not None and now - last_dt < RETRY_BACKOFF:
            return False, '距上次尝试不足 30 分钟'
    return True, ''


def dispatch(conn, force=False, now=None):
    """汇总并推送。返回 {skipped, data, results}。

    BIZ-19：mail / wecom 分别记录与判断；失败按 30 分钟退避、当日最多 3 次；
    force=True（管理员"立即发送"）跳过退避，但仍按渠道配置执行。
    """
    now = now or datetime.datetime.now()
    data = collect(conn)
    if not has_items(data):
        day = now.date().isoformat()
        exists = conn.execute(
            "SELECT 1 FROM reminder_log WHERE kind='DAILY' AND result='SKIP' "
            "AND substr(sent_at,1,10)=? LIMIT 1", (day,)).fetchone()
        if not exists:      # 无待办当天只记一条 SKIP，不再每个周期重复写
            conn.execute("INSERT INTO reminder_log(kind,target,result,detail,sent_at) "
                         "VALUES('DAILY','-','SKIP','无待提醒事项',?)",
                         (now.strftime('%Y-%m-%d %H:%M:%S'),))
        return {'skipped': True, 'data': data, 'results': []}

    company = cfg(conn, 'company_name')
    subject = f'[{company}] {data["date"]} 逾期与待开票提醒'
    text = build_text(data, company)
    results = []
    channels = (
        ('EMAIL', 'remind_email', cfg(conn, 'mail_to'),
         lambda: send_email(conn, subject, text)),
        ('WECOM', 'remind_wecom', 'webhook',
         lambda: send_wecom(conn, text)),
    )
    for kind, flag_key, target, sender in channels:
        if cfg(conn, flag_key, '0') != '1':
            continue
        if not force:
            due, why = channel_due(conn, kind, now)
            if not due:
                results.append({'channel': kind.lower(), 'ok': False,
                                'skipped': True, 'msg': why})
                continue
        ok, msg = sender()
        results.append({'channel': kind.lower(), 'ok': ok, 'msg': msg})
        conn.execute("INSERT INTO reminder_log(kind,target,result,detail,sent_at) "
                     "VALUES(?,?,?,?,?)",
                     (kind, target, 'OK' if ok else 'FAIL', msg,
                      now.strftime('%Y-%m-%d %H:%M:%S')))
    return {'skipped': False, 'data': data, 'results': results}


def should_run_now(conn, now=None):
    """每日定时：到点后，只要还有「该发而未发」的渠道就触发。

    - 无待提醒事项：直接不跑（dispatch 里只记一条 SKIP），避免每 10 分钟空转；
    - 某渠道今日已成功：不再重复发；
    - 失败：30 分钟退避、当日最多 3 次，到期自动补发（含另一渠道成功后的失败渠道补发）。
    """
    now = now or datetime.datetime.now()
    try:
        hour = int(cfg(conn, 'remind_hour', '9') or 9)
    except (TypeError, ValueError):
        hour = 9
    if now.hour < hour:
        return False
    enabled = []
    if cfg(conn, 'remind_email', '0') == '1':
        enabled.append('EMAIL')
    if cfg(conn, 'remind_wecom', '0') == '1':
        enabled.append('WECOM')
    if not enabled:
        return False
    try:
        data = collect(conn)
    except Exception:
        data = None
    if data is not None and not has_items(data):
        return False
    return any(channel_due(conn, kind, now)[0] for kind in enabled)
