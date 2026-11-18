#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Web 层：HTTP 路由、认证、报表分发、导入导出、启动入口。

启动：
  python server.py [--port 8080] [--host 127.0.0.1]
                   [--allowed-host 账套域名] [--trust-proxy]
                   [--no-demo] [--data-dir /var/lib/bookslite]
                   [--cert 证书 --key 私钥]

云服务器部署：**只绑回环**（默认 127.0.0.1），前面挂 Nginx 反代 443，
安全组不要放行 8080；`--trust-proxy` 仅在确实位于反代之后才开启，
否则客户端可伪造 X-Forwarded-For 绕过登录限流。详见 deploy/DEPLOY.md。
"""
import ipaddress
import inspect
import json
import mimetypes
import os
import posixpath
import re
import signal
import socket
import sqlite3
import ssl
import sys
import threading
import time
import traceback
import datetime
from http.cookies import SimpleCookie
from http.server import ThreadingHTTPServer, BaseHTTPRequestHandler
from urllib.parse import urlparse, parse_qs

from core import (MAX_BODY_BYTES, InputError, fmt_amount, fmt_rate, parse_int, parse_date,
                  parse_amount, origin_allowed, host_allowed, safe_static_path, today)
import auth
import backup
import bank
import control
import db
import services
import taxinv
import exports
import files
import reminders
import reports
from auth import AuthError
from db import connect, cfg, base_currency, init_db
from services import (DOC_SQL, TXN_SQL, INV_SQL, doc_dict, txn_dict, invoice_dict,
                      create_doc, update_doc, confirm_doc, unconfirm_doc, void_doc, close_doc,
                      create_txn, update_txn, allocate, unallocate, void_txn,
                      create_invoice, update_invoice, link_invoice, unlink_invoice, void_invoice,
                      normalize_idem_key, find_idem)
import bulk_import
import match

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
STATIC_DIR = os.path.join(BASE_DIR, 'static')
ERROR_LOG = os.path.join(db.DB_DIR, 'error.log')
MAX_LOG_BYTES = 5 * 1024 * 1024       # error.log 轮转阈值

ALLOWED_HOSTS = {'127.0.0.1', 'localhost', '::1'}
BIND_HOST = '127.0.0.1'
TRUST_PROXY = False      # 置于可信反代之后时置 True，才采信 X-Forwarded-For
MAX_ROWS = 500
PARTNER_TYPES = {'CUSTOMER', 'SUPPLIER', 'BOTH', 'EMPLOYEE'}
ACCOUNT_TYPES = {'BANK', 'CASH', 'PLATFORM'}
CATEGORY_DIRECTIONS = {'IN', 'OUT', 'BOTH'}
# 可选文本字段：键 -> (中文名, 最大长度)。前后端共用同一套上限，避免只在前端截断。
PARTNER_TEXT_FIELDS = {
    'code': ('编号', 32),
    'tax_no': ('税号', 32),
    'contact': ('联系人', 32),
    'phone': ('联系电话', 32),
    'email': ('邮箱', 64),
    'address': ('地址', 200),
}
ACCOUNT_TEXT_FIELDS = {
    'bank_name': ('开户行', 64),
    'account_no': ('账号', 64),
    'bank_address': ('开户行地址', 128),
    'contact': ('联系人', 32),
    'phone': ('联系电话', 32),
}
# 开票信息（v14）：开票抬头/税号/开户行/账号/地址/电话，均可空
PARTNER_INVOICE_FIELDS = {
    'invoice_title': ('开票抬头', 100),
    'invoice_tax_no': ('开票税号', 20),
    'invoice_bank': ('开票开户行', 64),
    'invoice_account': ('开票银行账号', 40),
    'invoice_address': ('开票地址', 128),
    'invoice_phone': ('开票电话', 32),
}
# 往来单位收付款银行账号（v14，一对多）
BANK_ACCOUNT_FIELDS = {
    'bank_name': ('开户行', 64),
    'account_name': ('账户名称', 64),
    'account_no': ('银行账号', 40),
    'remark': ('备注', 100),
}
BANK_ACCOUNT_NO_RE = r'[0-9A-Za-z\- ]{6,40}'
TAX_NO_RE = r'[0-9A-Z]{15,20}'
PHONE_RE = r'[0-9+\-() ]{6,32}'
EMAIL_RE = r'[^@\s]+@[^@\s]+\.[^@\s]+'


def _control_ledger_code():
    """控制面锚定 main；历史环境没有 main 时使用最早登记账套。"""
    if db.SINGLE_MODE:
        return 'main'
    rows = control.list_ledgers()
    if any(x['code'] == 'main' for x in rows):
        return 'main'
    return rows[0]['code'] if rows else None


def _opt_text(data, key, label, limit, pattern=None):
    """可选文本字段统一处理：去首尾空格、限长、按需格式校验；空串存 NULL。"""
    v = str(data.get(key) or '').strip()
    if not v:
        return None
    if len(v) > limit:
        raise InputError(f'{label}最多 {limit} 个字符')
    if pattern and not re.fullmatch(pattern, v):
        raise InputError(f'{label}格式不正确')
    return v


def _texts(data, fields):
    """按字段表批量取值，返回 {列名: 清洗后的值}。"""
    return {k: _opt_text(data, k, label, limit,
                         PHONE_RE if k == 'phone' else EMAIL_RE if k == 'email' else None)
            for k, (label, limit) in fields.items()}


def _ref_id(conn, table, value, label):
    """校验并返回外键 ID；空值返回 None，不存在抛 400。"""
    if value in (None, '', 0, '0'):
        return None
    rid = parse_int(value, label)
    if not conn.execute(f"SELECT 1 FROM {table} WHERE id=?", (rid,)).fetchone():
        raise InputError(f'{label}不存在')
    return rid


def _category_parent_check(conn, parent_id, self_id=None):
    """父类别存在、不能自引用、不能成环；返回 parent_id。"""
    if not parent_id:
        return None
    parent_id = int(parent_id)
    if self_id and parent_id == int(self_id):
        raise InputError('父类别不能是自己')
    if not conn.execute("SELECT 1 FROM category WHERE id=?", (parent_id,)).fetchone():
        raise InputError('父类别不存在')
    if self_id:
        cur, depth = parent_id, 0
        while cur and depth < 50:
            if int(cur) == int(self_id):
                raise InputError('父类别会形成循环引用')
            row = conn.execute("SELECT parent_id FROM category WHERE id=?", (cur,)).fetchone()
            cur = row['parent_id'] if row else None
            depth += 1
        if depth >= 50:
            raise InputError('类别层级过深')
    return parent_id


def _brief_doc(conn, doc_id):
    """取单据关键字段做留痕摘要（金额/汇率/伙伴/状态）。"""
    r = conn.execute(
        "SELECT doc_no,direction,partner_id,currency_code,amount_orig,rate,"
        "amount_base,doc_status,doc_date FROM ar_ap_doc WHERE id=?", (doc_id,)).fetchone()
    if not r:
        return f'id={doc_id}'
    return (f"{r['doc_no']} {r['direction']} {r['doc_date']} "
            f"{r['amount_orig']} {r['currency_code']} @{r['rate']} = {r['amount_base']} "
            f"[{r['doc_status']}]")


def _allocate(conn, tid, data):
    """核销流水：兼容 services.allocate 是否已支持 confirm_fx（BIZ-08 跨币种确认）。"""
    args = (conn, tid, data['doc_id'], data.get('amount'), data.get('settle_amount'))
    if _accepts_kwarg(allocate, 'confirm_fx'):
        allocate(*args, confirm_fx=bool(data.get('confirm_fx')))
    else:
        allocate(*args)


def _check_currency(conn, code):
    code = (code or '').strip().upper()
    if not conn.execute("SELECT 1 FROM currency WHERE code=?", (code,)).fetchone():
        raise InputError('币种不存在')
    return code


# ---------- 往来单位 / 资金账户：校验与写入拆开，供「管理员直改」与「审核通过」共用
def _partner_values(conn, d):
    """校验并归一化往来单位字段（不写库）。"""
    name = (d.get('name') or '').strip()
    if not name:
        raise InputError('名称必填')
    ptype = (d.get('partner_type') or 'CUSTOMER').upper()
    if ptype not in PARTNER_TYPES:
        raise InputError('往来单位类型非法')
    t = _texts(d, PARTNER_TEXT_FIELDS)
    inv = _texts(d, PARTNER_INVOICE_FIELDS)
    tax_no = inv.get('invoice_tax_no')
    if tax_no and not re.fullmatch(TAX_NO_RE, tax_no.upper()):
        raise InputError('开票税号应为 15-20 位数字或大写字母')
    if tax_no:
        inv['invoice_tax_no'] = tax_no.upper()
    if inv.get('invoice_account') and not re.fullmatch(BANK_ACCOUNT_NO_RE, inv['invoice_account']):
        raise InputError('开票银行账号格式不正确（数字/字母，可含空格和短横线，6-40 位）')
    if inv.get('invoice_phone') and not re.fullmatch(PHONE_RE, inv['invoice_phone']):
        raise InputError('开票电话格式不正确')
    return {
        'code': t.get('code'), 'name': name, 'partner_type': ptype,
        'default_currency': _check_currency(conn, d.get('default_currency') or 'CNY'),
        'default_credit_days': parse_int(d.get('default_credit_days'), '账期', 30, 0, 3650),
        'tax_no': t.get('tax_no'), 'contact': t.get('contact'), 'phone': t.get('phone'),
        'email': t.get('email'), 'address': t.get('address'),
        'group_id': _ref_id(conn, 'partner_group', d.get('group_id'), '分组'),
        'invoice_title': inv.get('invoice_title'), 'invoice_tax_no': inv.get('invoice_tax_no'),
        'invoice_bank': inv.get('invoice_bank'), 'invoice_account': inv.get('invoice_account'),
        'invoice_address': inv.get('invoice_address'), 'invoice_phone': inv.get('invoice_phone'),
    }


def _insert_partner(conn, v):
    cur = conn.execute(
        "INSERT INTO partner(code,name,partner_type,default_currency,default_credit_days,"
        "tax_no,contact,phone,email,address,group_id,"
        "invoice_title,invoice_tax_no,invoice_bank,invoice_account,invoice_address,invoice_phone) "
        "VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        (v['code'], v['name'], v['partner_type'], v['default_currency'],
         v['default_credit_days'], v['tax_no'], v['contact'], v['phone'],
         v['email'], v['address'], v['group_id'],
         v['invoice_title'], v['invoice_tax_no'], v['invoice_bank'],
         v['invoice_account'], v['invoice_address'], v['invoice_phone']))
    return cur.lastrowid


def _bank_account_values(conn, d):
    """校验往来单位的收付款银行账号字段（不写库）。"""
    t = _texts(d, BANK_ACCOUNT_FIELDS)
    no = (t.get('account_no') or '').strip()
    if not no:
        raise InputError('银行账号必填')
    if not re.fullmatch(BANK_ACCOUNT_NO_RE, no):
        raise InputError('银行账号格式不正确（数字/字母，可含空格和短横线，6-40 位）')
    return {
        'bank_name': t.get('bank_name'),
        'account_name': t.get('account_name'),
        'account_no': no,
        'currency_code': _check_currency(conn, d.get('currency_code') or 'CNY'),
        'remark': t.get('remark'),
        'is_default': str(d.get('is_default') or '0') in ('1', 'true', 'True'),
    }


def _account_values(conn, d):
    """校验并归一化资金账户字段（不写库）。"""
    name = (d.get('name') or '').strip()
    if not name:
        raise InputError('名称必填')
    atype = (d.get('account_type') or 'BANK').upper()
    if atype not in ACCOUNT_TYPES:
        raise InputError('账户类型非法')
    t = _texts(d, ACCOUNT_TEXT_FIELDS)
    return {
        'name': name, 'account_type': atype,
        'currency_code': _check_currency(conn, d.get('currency_code') or 'CNY'),
        'bank_name': t.get('bank_name'), 'account_no': t.get('account_no'),
        'bank_address': t.get('bank_address'), 'contact': t.get('contact'),
        'phone': t.get('phone'),
        'opening_balance': parse_amount(d.get('opening_balance'), '期初余额',
                                        allow_empty=True, allow_negative=True),
    }


def _insert_account(conn, v):
    cur = conn.execute(
        "INSERT INTO account(name,account_type,currency_code,bank_name,account_no,"
        "bank_address,contact,phone,opening_balance) VALUES(?,?,?,?,?,?,?,?,?)",
        (v['name'], v['account_type'], v['currency_code'], v['bank_name'],
         v['account_no'], v['bank_address'], v['contact'], v['phone'],
         v['opening_balance']))
    return cur.lastrowid


def _create_master(conn, kind, d, user_name=''):
    """新增往来单位/资金账户；kind 取 'partner' / 'account'。返回新记录 id。"""
    if kind == 'partner':
        v = _partner_values(conn, d)
        rid = _insert_partner(conn, v)
        db.log_op(conn, user_name, 'PARTNER_ADD', 'PARTNER', rid,
                  f"{v['code'] or ''} {v['name']}")
    elif kind == 'account':
        v = _account_values(conn, d)
        rid = _insert_account(conn, v)
        db.log_op(conn, user_name, 'ACCOUNT_ADD', 'ACCOUNT', rid, v['name'])
    else:
        raise InputError('申请类型非法')
    return rid


def _delete_partner(conn, pid, user_name=''):
    """删除往来单位；有业务引用一律拒绝（证书可追溯）。返回被删记录。"""
    row = conn.execute("SELECT * FROM partner WHERE id=?", (pid,)).fetchone()
    if not row:
        raise InputError('记录不存在')
    used = []
    for label, unit, sql in (
            ('单据', '张', "SELECT COUNT(*) c FROM ar_ap_doc WHERE partner_id=?"),
            ('收付款', '笔', "SELECT COUNT(*) c FROM cash_txn WHERE partner_id=?"),
            ('发票', '张', "SELECT COUNT(*) c FROM invoice WHERE partner_id=?")):
        n = conn.execute(sql, (pid,)).fetchone()['c']
        if n:
            used.append(f'{n} {unit}{label}')
    if used:
        raise InputError(f"「{row['name']}」已有{'、'.join(used)}，不能删除；"
                         f"如果不再使用，请改为「停用」")
    conn.execute("DELETE FROM partner WHERE id=?", (pid,))
    db.log_op(conn, user_name, 'PARTNER_DEL', 'PARTNER', pid,
              f"{row['code'] or ''} {row['name']}")
    return row


def _delete_account(conn, aid, user_name=''):
    """删除资金账户；有余额或流水一律拒绝（否则历史资金无从归属）。"""
    row = conn.execute("SELECT * FROM account WHERE id=?", (aid,)).fetchone()
    if not row:
        raise InputError('记录不存在')
    if row['opening_balance']:
        raise InputError(f"「{row['name']}」期初余额不为零，不能删除；"
                         f"请先通过业务流水调整或改为停用")
    n = conn.execute("SELECT COUNT(*) c FROM cash_txn WHERE account_id=? OR to_account_id=?",
                     (aid, aid)).fetchone()['c']
    if n:
        raise InputError(f"「{row['name']}」已有 {n} 笔收付款，不能删除；"
                         f"如果不再使用，请改为「停用」")
    conn.execute("DELETE FROM account WHERE id=?", (aid,))
    db.log_op(conn, user_name, 'ACCOUNT_DEL', 'ACCOUNT', aid, row['name'])
    return row


MASTER_REQ_KINDS = {'partner': '往来单位', 'account': '资金账户'}
MASTER_REQ_STATUS = {'PENDING': '待审核', 'APPROVED': '已通过',
                     'REJECTED': '已驳回', 'CANCELLED': '已撤回'}


def _date_range(qs, column, where, args):
    """解析 from/to 并拼进 where。

    v3.5.9：列表以前完全不认 from/to，未知参数被静默忽略，用户会误以为
    已经按期间筛过。这里统一解析并校验，非法日期直接 400。
    """
    frm, to = (qs.get('from') or '').strip(), (qs.get('to') or '').strip()
    if frm:
        frm = parse_date(frm, '起始日期')
        where += f" AND {column}>=?"
        args.append(frm)
    if to:
        to = parse_date(to, '结束日期')
        where += f" AND {column}<=?"
        args.append(to)
    if frm and to and frm > to:
        raise InputError('起始日期不能晚于结束日期')
    return where, args


def _pending_delete_ids(conn, kind):
    """待审核删除的目标 id 集合（列表页标「待删除」用）。"""
    try:
        return {r['target_id'] for r in conn.execute(
            "SELECT target_id FROM master_request WHERE kind=? AND action='delete' "
            "AND status='PENDING'", (kind,))}
    except Exception:          # 迁移未完成的残缺库：退化为"无待审删除"
        return set()


def _mreq_dict(row, with_payload=False):
    out = {k: row[k] for k in ('id', 'kind', 'action', 'target_id', 'summary', 'reason',
                               'status', 'created_by', 'created_at', 'decided_by',
                               'decided_at', 'decision_note', 'result_id')}
    out['kind_name'] = MASTER_REQ_KINDS.get(row['kind'], row['kind'])
    out['status_name'] = MASTER_REQ_STATUS.get(row['status'], row['status'])
    if with_payload:
        try:
            out['payload'] = json.loads(row['payload'] or '{}')
        except ValueError:
            out['payload'] = {}
    return out


COMPANY_FIELDS = {
    'company_name': ('公司名称', 64),
    'company_short': ('公司简称', 32),
    'company_tax_no': ('税号', 32),
    'company_address': ('地址', 128),
    'company_phone': ('电话', 32),
    'company_email': ('邮箱', 64),
    'company_bank': ('开户行', 64),
    'company_bank_account': ('银行账号', 64),
    'company_note': ('对账单备注', 200),
}


def company_info(conn):
    """公司信息：导出对账单抬头、提醒邮件署名都用它。"""
    out = {k: (cfg(conn, k, '') or '') for k in COMPANY_FIELDS}
    if not out.get('company_name'):
        out['company_name'] = '未命名公司'
    return out


def save_company_info(conn, data):
    """校验并保存公司信息，返回实际变更的键。"""
    changed = {}
    for k, (label, limit) in COMPANY_FIELDS.items():
        if k not in data:
            continue
        v = str(data.get(k) or '').strip()
        if len(v) > limit:
            raise InputError(f'{label}最多 {limit} 个字符')
        if k == 'company_email' and v and not re.fullmatch(r'[^@\s]+@[^@\s]+\.[^@\s]+', v):
            raise InputError('公司邮箱格式不正确')
        if k == 'company_name' and not v:
            raise InputError('公司名称不能为空')
        old = cfg(conn, k, '') or ''
        if old == v:
            continue
        conn.execute("INSERT OR REPLACE INTO sys_config(key,value) VALUES(?,?)", (k, v))
        changed[k] = (old, v)
    return changed


def _email(value):
    v = (value or '').strip()
    if v and not re.fullmatch(r'[^@\s]+@[^@\s]+\.[^@\s]+', v):
        raise InputError('邮箱格式不正确')
    return v or None


def _is_public_ip(value):
    """是否是可信来源之外的公网地址；解析失败一律视为不可信。"""
    try:
        ip = ipaddress.ip_address((value or '').strip())
    except ValueError:
        return False
    return not (ip.is_private or ip.is_loopback or ip.is_link_local
                or ip.is_reserved or ip.is_multicast)


def local_addresses():
    """枚举本机地址（IP + 主机名），供绑定 0.0.0.0/:: 时做 Host 校验。

    只绑定 127.0.0.1 时不需要；一旦对内网开放，客户端实际发送的是局域网 IP，
    而不是 0.0.0.0，必须把这些地址加入白名单，否则所有 API 都会被判非法 Host。
    """
    out = set()
    names = {socket.gethostname(), socket.getfqdn()}
    for name in names:
        if not name:
            continue
        out.add(name.lower())
        try:
            for info in socket.getaddrinfo(name, None):
                addr = info[4][0]
                if addr:
                    out.add(addr)
        except OSError:
            continue
    return out

PUBLIC_PATHS = {'/api/health', '/api/auth/login', '/api/auth/login/totp',
                '/api/auth/forgot', '/api/auth/reset', '/api/ledgers/select'}
LEDGER_COOKIE = 'lid'


def public_path(path, method):
    """登录前可访问的接口。

    账套列表只有 GET 是公开的（登录页要选账套），POST 建账套必须走管理员校验。
    """
    if path in PUBLIC_PATHS:
        return True
    return method == 'GET' and path == '/api/ledgers'
# 强制改密阶段只放行"改密 / 登出 / 看自己"，不放行任何能改账号安全状态的操作。
# 尤其是 totp/setup|enable：一旦放行，管理员重置密码后，被盗号的旧会话就能
# 把自己的验证器绑到受害者账号上（改密都救不回来）。
MUST_CHANGE_ALLOWED = {'/api/auth/me', '/api/auth/password', '/api/auth/logout'}
TOTP_ALLOWED = {'/api/auth/me', '/api/auth/password', '/api/auth/logout',
                '/api/bootstrap', '/api/auth/totp/setup', '/api/auth/totp/enable',
                '/api/auth/totp/recovery',
                # 强制 2FA 时管理员前端仍要能读到安全策略，否则页面无法引导绑定
                '/api/settings/security'}

# HTTP 状态 -> 稳定错误码，前端可据此做分支处理（文案仍保留中文，便于人读）
STATUS_CODE = {400: 'VALIDATION', 401: 'UNAUTHORIZED', 403: 'FORBIDDEN',
               404: 'NOT_FOUND', 405: 'METHOD_NOT_ALLOWED', 413: 'PAYLOAD_TOO_LARGE',
               428: 'PASSWORD_CHANGE_REQUIRED', 429: 'RATE_LIMITED',
               500: 'INTERNAL', 503: 'UNAVAILABLE'}

# 路由级权限兜底：即使某个 handler 忘了校验，敏感路由也进不去。
# handler 内仍保留更细的业务级判断（例如"保存并确认"需要审核员）。
POLICY = [
    (r'^/api/docs/\d+/(confirm|unconfirm|void|close|reopen)$', 'APPROVER'),
    (r'^/api/invoices/\d+/void$', 'APPROVER'),
    (r'^/api/invoices/\d+/links/\d+$', 'ADMIN'),
    (r'^/api/txns/\d+/void$', 'APPROVER'),
    (r'^/api/allocations/\d+$', 'APPROVER'),
    (r'^/api/attachments/\d+$', 'APPROVER'),
    (r'^/api/(partners|accounts|currencies|rates|partner-groups)(/|$)', 'ADMIN'),
    (r'^/api/(users|settings|admin)(/|$)', 'ADMIN'),
    (r'^/api/reminders/send$', 'ADMIN'),
]
DEFAULT_WRITE_ROLE = 'CLERK'

DEFAULT_LIMIT = 100
MAX_LIMIT = 500


class ApiError(Exception):
    def __init__(self, msg, code=400, err=None):
        super().__init__(msg)
        self.msg = msg
        self.code = code
        self.err = err or STATUS_CODE.get(code, 'ERROR')


class Download:
    def __init__(self, data, filename, mime='application/vnd.openxmlformats-officedocument.'
                                          'spreadsheetml.sheet'):
        self.data = data
        self.filename = filename
        self.mime = mime


def log_error(msg):
    """错误日志：超过阈值轮转为 .1（只保留一代）；轮转失败就截断继续写。

    Windows 上 error.log 可能被其他进程/杀软占用，os.replace 抛 OSError；
    以前直接 pass 会让文件无限增长，现在降级为原地截断。
    """
    try:
        log_dir = os.path.dirname(ERROR_LOG)
        if log_dir:
            os.makedirs(log_dir, exist_ok=True)
        if os.path.exists(ERROR_LOG) and os.path.getsize(ERROR_LOG) > MAX_LOG_BYTES:
            rotated = False
            try:
                os.replace(ERROR_LOG, ERROR_LOG + '.1')
                rotated = True
            except OSError:
                rotated = False
            if not rotated:
                try:
                    with open(ERROR_LOG, 'w', encoding='utf-8'):
                        pass
                except OSError:
                    pass
        with open(ERROR_LOG, 'a', encoding='utf-8') as f:
            f.write(f"[{datetime.datetime.now():%Y-%m-%d %H:%M:%S}] {msg}\n")
    except OSError:
        pass


def _ledger_file_missing(path):
    """账套库是否缺失/不可用。0 字节文件也算缺失：SQLite 的库不可能 0 字节，
    出现它说明是某个 auto-create 的空壳，继续用会丢数据（应提示从备份恢复）。"""
    try:
        return (not os.path.isfile(path)) or os.path.getsize(path) == 0
    except OSError:
        return True


def _connect_ledger():
    """连接已确认存在的账套库；传 create_missing=False 防止竞态下又自动建空库。"""
    if _accepts_kwarg(connect, 'create_missing'):
        return connect(create_missing=False)
    return connect()


def _db_busy(exc):
    """SQLite 写锁/忙：可重试的服务端问题，应返回 503 而不是 500。

    并发写同一库时，Windows 下 SQLite 会报 `attempt to write a readonly database`
    （而非 locked），语义上同样是"此刻写不了、稍后可重试"，必须一并识别，
    否则会退化成 500「服务器内部错误」。
    """
    s = str(exc or '').lower()
    return any(k in s for k in (
        'database is locked', 'database is busy',
        'database table is locked', 'readonly database',
    ))


def _safe_rollback(conn):
    """回滚失败（例如连接已损坏）不能掩盖真正的错误。"""
    if conn is None:
        return
    try:
        conn.execute('ROLLBACK')
    except sqlite3.Error:
        pass


def _clean_log_text(value, limit=40):
    """进审计日志的自由文本：只保留可打印字符并限长，防换行注入伪记录。"""
    s = ''.join(ch for ch in str(value or '') if ch.isprintable())
    s = s.strip()
    return s[:limit] or '-'


def _accepts_kwarg(fn, name):
    """函数是否接受某个关键字参数（跨模块接口过渡期兼容）。"""
    try:
        return name in inspect.signature(fn).parameters
    except (TypeError, ValueError):
        return False


def _revoke_sessions(conn, uid, keep_token=None):
    """吊销某用户的全部会话，返回受影响条数。

    库里只存 sha256(token)，keep_token 传浏览器里的原始 token，这里按哈希比较。
    """
    if keep_token:
        return conn.execute("DELETE FROM user_session WHERE user_id=? AND token<>?",
                            (uid, auth.hash_token(keep_token))).rowcount
    return conn.execute("DELETE FROM user_session WHERE user_id=?", (uid,)).rowcount


class Handler(BaseHTTPRequestHandler):
    server_version = 'BooksLite'
    sys_version = ''

    def log_message(self, fmt, *args):
        pass

    # ---------- 响应
    def _send(self, code, body, ctype='application/json; charset=utf-8', extra=None):
        if isinstance(body, str):
            body = body.encode('utf-8')
        self.send_response(code)
        self.send_header('Content-Type', ctype)
        self.send_header('Content-Length', str(len(body)))
        if not extra or 'Cache-Control' not in extra:
            self.send_header('Cache-Control', 'no-store')
        self.send_header('X-Content-Type-Options', 'nosniff')
        if code == 413:
            self.send_header('Connection', 'close')
        self.send_header('X-Frame-Options', 'DENY')
        self.send_header('Referrer-Policy', 'no-referrer')
        if self._is_https():
            self.send_header('Strict-Transport-Security', 'max-age=31536000; includeSubDomains')
        if ctype.startswith('text/html'):
            self.send_header('Content-Security-Policy',
                             "default-src 'self'; img-src 'self' data:; "
                             "style-src 'self' 'unsafe-inline'; script-src 'self'; "
                             "frame-ancestors 'none'; base-uri 'none'")
        for k, v in (extra or {}).items():
            if isinstance(v, (list, tuple)):
                for item in v:
                    self.send_header(k, item)
            else:
                self.send_header(k, v)
        self.end_headers()
        if self.command != 'HEAD':
            self.wfile.write(body)

    def _json(self, data, code=200, extra=None):
        # 提前返回（401/403/428 等）时把未读的请求体排空，避免客户端收到 RST
        self._drain_body()
        headers = dict(getattr(self, '_extra_headers', {}) or {})
        headers.update(extra or {})
        self._send(code, json.dumps(data, ensure_ascii=False, default=str), extra=headers)

    def _drain_body(self, limit=MAX_BODY_BYTES * 8):
        if getattr(self, '_body_read', False):
            return
        try:
            n = int(self.headers.get('Content-Length') or 0)
        except (TypeError, ValueError):
            return
        if n <= 0:
            return
        remaining = min(n, limit)
        while remaining > 0:
            chunk = self.rfile.read(min(65536, remaining))
            if not chunk:
                break
            remaining -= len(chunk)
        self._body_read = True

    def _set_header(self, key, value):
        self._extra_headers = getattr(self, '_extra_headers', {})
        self._extra_headers[key] = value

    def _download(self, d):
        from urllib.parse import quote
        ext = os.path.splitext(d.filename)[1] or '.bin'
        self._send(200, d.data, d.mime,
                   extra={'Content-Disposition':
                          f"attachment; filename=export{ext}; "
                          f"filename*=UTF-8''{quote(d.filename)}"})

    def _body(self):
        try:
            n = int(self.headers.get('Content-Length') or 0)
        except ValueError:
            raise ApiError('Content-Length 非法')
        if n > MAX_BODY_BYTES * 20:     # 附件/导入走 base64，放宽到 20MB（与 nginx 对齐）
            # 先把已到达的数据读掉（有上限），否则客户端会收到 RST 而不是干净的 413
            drained = 0
            while drained < min(n, MAX_BODY_BYTES * 16):
                chunk = self.rfile.read(min(65536, n - drained))
                if not chunk:
                    break
                drained += len(chunk)
            self._body_read = True
            raise ApiError('请求体过大', 413)
        if not n:
            return {}
        raw = self.rfile.read(n)
        self._body_read = True
        try:
            data = json.loads(raw.decode('utf-8'))
        except (UnicodeDecodeError, json.JSONDecodeError):
            raise ApiError('请求体不是合法 JSON')
        if not isinstance(data, dict):
            raise ApiError('请求体必须是 JSON 对象')
        return data

    def _is_https(self):
        """直连 TLS 或反代声明 X-Forwarded-Proto: https 时视为安全传输。"""
        if isinstance(self.connection, ssl.SSLSocket):
            return True
        return (self.headers.get('X-Forwarded-Proto') or '').strip().lower() == 'https'

    def _secure_suffix(self):
        return '; Secure' if self._is_https() else ''

    def client_ip(self):
        """真实客户端 IP。

        直连时就是 TCP 对端地址。置于 Nginx 等反代之后时，对端恒为
        127.0.0.1，若不解析 X-Forwarded-For，登录限流会把所有人算成同一个人
        （一个坏人连错 5 次就能锁死某账号），审计日志里的 ip 也全部失效。

        仅在 TRUST_PROXY 打开时采信该头。**只取最右一个合法 IP（最近一跳）**：
        nginx 用 $proxy_add_x_forwarded_for 把自己的对端地址追加在最右，
        左侧全部可被客户端伪造。最右不是合法 IP 时回退对端地址，
        绝不因"最右是私网"而改取最左（那等于让客户端自选限流 key，可绕过锁定/
        定向锁死他人账号——SEC-06）。
        """
        peer = (self.client_address[0] or '').strip()
        if not TRUST_PROXY:
            return peer
        raw = (self.headers.get('X-Forwarded-For') or '').strip()
        if not raw:
            return peer
        hops = [h.strip() for h in raw.split(',') if h.strip()]
        if not hops:
            return peer
        last = hops[-1]
        try:
            ipaddress.ip_address(last)
        except ValueError:
            return peer
        return last

    def _run_rollback_hooks(self):
        for fn in getattr(self, '_after_rollback', []):
            try:
                fn()
            except Exception:
                pass
        self._after_rollback = []

    def _run_commit_hooks(self):
        """提交后钩子：文件类同步执行（附件 rename/删除必须早于响应，否则紧随其后的
        下载会 404），发信等慢操作由 _after_commit_async 丢线程执行。"""
        for fn in getattr(self, '_after_commit', []):
            try:
                fn()
            except Exception:
                log_error('after_commit hook\n' + traceback.format_exc())
        self._after_commit = []
        for fn in getattr(self, '_after_commit_async', []):
            threading.Thread(target=fn, daemon=True).start()
        self._after_commit_async = []

    # ---------- 跨模块事务钩子（files.py 等写外部文件的模块用）
    # 传 hooks=self 时，其他模块可直接 hooks.after_commit.append(fn)，
    # 或调用 hooks.add_after_commit(fn)；请求提交/回滚时统一执行。
    @property
    def after_commit(self):
        return self._after_commit

    @property
    def after_rollback(self):
        return self._after_rollback

    def add_after_commit(self, fn):
        self._after_commit.append(fn)

    def add_after_rollback(self, fn):
        self._after_rollback.append(fn)

    def _record_login_fail(self):
        keys = getattr(self, '_login_key', None)
        if not keys:
            return
        if isinstance(keys, str):
            keys = [keys]
        c2 = db.connect()
        try:
            for key in keys:
                auth.record_fail(c2, key)
        finally:
            c2.close()

    def _public_base_url(self, conn):
        """优先使用配置；未配置/仍为 localhost 时按请求 Host 推导。"""
        configured = cfg(conn, 'public_base_url', '').strip().rstrip('/')
        if configured and '127.0.0.1' not in configured and 'localhost' not in configured:
            return configured
        host = (self.headers.get('Host') or '').strip()
        if host:
            scheme = 'https' if self._is_https() else 'http'
            return f'{scheme}://{host}'
        return configured or 'http://127.0.0.1:8080'

    def _cookie(self, name):
        raw = self.headers.get('Cookie')
        if not raw:
            return None
        c = SimpleCookie()
        try:
            c.load(raw)
        except Exception:
            return None
        m = c.get(name)
        return m.value if m else None

    # ---------- 静态资源
    def _static(self, path):
        full = safe_static_path(STATIC_DIR, path)
        if not full or not os.path.isfile(full):
            self._send(404, 'Not Found', 'text/plain; charset=utf-8')
            return
        ctype = mimetypes.guess_type(full)[0] or 'application/octet-stream'
        if ctype.startswith('text/') or ctype in ('application/javascript', 'application/json'):
            ctype += '; charset=utf-8'
        # HTML 每次协商（引用带 ?v= 的静态资源），其余静态资源允许浏览器缓存一天
        cache = 'no-cache' if ctype.startswith('text/html') else 'public, max-age=86400'
        with open(full, 'rb') as f:
            self._send(200, f.read(), ctype, extra={'Cache-Control': cache})

    # ---------- 入口
    def do_GET(self):
        self._dispatch('GET')

    def do_HEAD(self):
        self._dispatch('GET')

    def do_POST(self):
        self._dispatch('POST')

    def do_PUT(self):
        self._dispatch('PUT')

    def do_DELETE(self):
        self._dispatch('DELETE')

    def _dispatch(self, method):
        parsed = urlparse(self.path)
        path = parsed.path
        qs = {k: v[0] for k, v in parse_qs(parsed.query).items()}
        self._extra_headers = {}
        self._login_attempt = None
        self._login_key = None
        self._auth_fail_action = 'LOGIN_FAIL'
        self._after_commit = []
        self._after_commit_async = []
        self._after_rollback = []
        self._body_read = False
        self._pending_cookies = []

        if not path.startswith('/api/'):
            return self._static(path)

        if not host_allowed(self.headers.get('Host'), ALLOWED_HOSTS):
            return self._json({'error': '非法 Host'}, 403)
        if method != 'GET':
            if not origin_allowed(self.headers.get('Origin'), self.headers.get('Host'),
                                  ALLOWED_HOSTS):
                return self._json({'error': '跨站请求被拒绝'}, 403)

        parts = [p for p in path.split('/') if p][1:]
        conn = None
        in_txn = False
        try:
            ledger = self._resolve_ledger()
            if ledger and _ledger_file_missing(ledger['path']):
                # 账套已登记但库文件丢失：在 connect() 与会话校验之前直接 503。
                # 绝不能 connect()——sqlite 会自动建空库，看起来"可用"，实际拿着
                # 一个没有 app_user/session 的空壳返回 401，掩盖了数据丢失。
                db.set_current(None)
                raise ApiError('账套数据文件缺失，请从备份恢复', 503)
            self._ledger = ledger
            db.set_current(ledger['path'] if ledger else None)
            try:
                conn = _connect_ledger() if ledger else connect()
            except FileNotFoundError:
                # db.connect(create_missing=False) 在库文件缺失时抛此异常。
                # 绝不能回 500，也绝不能自动建空库掩盖问题。
                db.set_current(None)
                raise ApiError('账套数据文件缺失，请从备份恢复', 503)
            if method != 'GET':
                conn.execute('BEGIN IMMEDIATE')
                in_txn = True

            user = None
            if not public_path(path, method):
                user = auth.get_session(conn, self._cookie(auth.COOKIE_NAME))
                if not user:
                    raise AuthError('请先登录', 401)
                if user['must_change_pwd'] and path not in MUST_CHANGE_ALLOWED:
                    raise ApiError('请先修改初始密码', 428)
                required_2fa = auth.parse_roles(cfg(conn, 'require_2fa_roles', ''))
                if auth.must_setup_totp(user, required_2fa) and path not in TOTP_ALLOWED:
                    raise ApiError('请先启用双因素认证', 428, 'TOTP_REQUIRED')
                if method != 'GET':
                    self._authorize(user, path)

            result = self.route(conn, method, parts, qs, user)
            if in_txn:
                conn.execute('COMMIT')
                reports.invalidate()
            # 提交后执行外部副作用：文件类钩子同步（避免下载 404），发信类丢线程
            self._run_commit_hooks()

            if isinstance(result, Download):
                self._download(result)
            else:
                extra = {}
                cookies = getattr(self, '_pending_cookies', [])
                if cookies:
                    extra['Set-Cookie'] = list(cookies)
                self._json(result if result is not None else {'ok': True}, extra=extra)
        except (ApiError, InputError) as e:
            if in_txn:
                _safe_rollback(conn)
            self._run_rollback_hooks()
            status = getattr(e, 'code', 400)
            self._extra_headers = {}
            self._json({'error': str(e),
                        'code': getattr(e, 'err', None) or STATUS_CODE.get(status, 'ERROR')}, status)
        except AuthError as e:
            if in_txn:
                _safe_rollback(conn)
            self._run_rollback_hooks()
            # 登录失败留痕：必须在回滚之后用独立连接写，否则会被请求事务回滚
            if getattr(self, '_login_attempt', None):
                try:
                    c2 = db.connect()
                    try:
                        db.log_op(c2, self._login_attempt,
                                  getattr(self, '_auth_fail_action', 'LOGIN_FAIL'),
                                  'USER', None, f'ip={self.client_ip()}')
                    finally:
                        c2.close()
                except Exception:
                    pass
            self._extra_headers = {}
            self._json({'error': e.msg,
                        'code': getattr(e, 'err', None) or STATUS_CODE.get(e.code, 'ERROR')}, e.code)
        except sqlite3.IntegrityError:
            # 外键/非空/唯一约束兜底：属于客户端数据问题，返回 400 而不是 500
            if in_txn:
                _safe_rollback(conn)
            self._run_rollback_hooks()
            self._extra_headers = {}
            self._json({'error': '数据校验失败：存在无效的关联或必填项',
                        'code': 'VALIDATION'}, 400)
        except sqlite3.OperationalError as e:
            # database is locked/busy 是可重试的服务端繁忙，返回 503 而不是 500
            if in_txn:
                _safe_rollback(conn)
            self._run_rollback_hooks()
            self._extra_headers = {}
            if _db_busy(e):
                self._json({'error': '系统繁忙，请稍后重试', 'code': 'UNAVAILABLE'}, 503,
                           {'Retry-After': '2'})
            else:
                log_error(f"{method} {path}\n{traceback.format_exc()}")
                self._json({'error': '服务器内部错误，详情见 data/error.log',
                            'code': 'INTERNAL'}, 500)
        except Exception:
            if in_txn:
                _safe_rollback(conn)
            self._run_rollback_hooks()
            log_error(f"{method} {path}\n{traceback.format_exc()}")
            self._extra_headers = {}
            self._json({'error': '服务器内部错误，详情见 data/error.log', 'code': 'INTERNAL'}, 500)
        finally:
            if conn is not None:
                conn.close()
            db.set_current(None)

    def _resolve_ledger(self):
        """按 cookie 解析当前账套；单账套模式返回 None。"""
        if db.SINGLE_MODE:
            return None
        code = (self._cookie(LEDGER_COOKIE) or '').strip().lower()
        if not code:
            return control.default_ledger()
        lg = control.get(code)
        if not lg:
            # 不再静默回落主账套：否则用户以为在 B 账套，实际写进 main，且事后难发现
            raise ApiError(f'账套「{code}」不存在或已删除，请重新选择账套', 400,
                           'LEDGER_NOT_FOUND')
        return lg

    def _authorize(self, user, path):
        """路由级权限兜底：命中策略表则按表校验，否则至少要求录入员。

        匹配前先规范化路径：`/api//partners`、`/api/./partners` 这类变形
        以前匹配不到策略表，会静默落到"录入员"兜底，等于兜底失效。
        """
        norm = posixpath.normpath(path or '/')
        for pattern, role in POLICY:
            if re.match(pattern, norm):
                # 基础资料写操作只有管理员能做；非管理员给出可执行的提示，
                # 而不是一句笼统的"需要管理员权限"。
                if (role == 'ADMIN' and auth.RANK.get(user['role'], 0) < auth.RANK['ADMIN']
                        and re.match(r'^/api/(partners|accounts)(/|$)', norm)):
                    raise ApiError('新增或删除往来单位/资金账户需管理员审核，'
                                   '请改用「提交申请」', 403, 'NEED_APPROVAL')
                auth.require(user, role)
                return
        auth.require(user, DEFAULT_WRITE_ROLE)

    def _require_post(self, method):
        """状态变更接口只接受 POST；GET/HEAD 一律 405（CSRF 防线，SEC-01）。"""
        if method != 'POST':
            raise ApiError('不支持的操作', 405)

    def _range(self, qs):
        end = parse_date(qs.get('to') or today(), '结束日期')
        start = parse_date(qs.get('from') or (end[:8] + '01'), '开始日期')
        if start > end:
            raise InputError('开始日期不能晚于结束日期')
        return start, end

    def _page(self, qs):
        limit = parse_int(qs.get('limit'), '每页条数', DEFAULT_LIMIT, 1, MAX_LIMIT)
        offset = parse_int(qs.get('offset'), '偏移量', 0, 0, 10 ** 9)
        return limit, offset

    # ---------- 路由
    def routes(self):
        """路由表：名称 -> 处理器，统一签名 (conn, method, parts, qs, user)。

        新增接口只需在表里加一行，不再往 if/elif 链里塞分支。
        敏感路由的粗粒度权限由 `_authorize` 的 POLICY 兜底，
        细粒度（如"保存并确认"需要审核员）仍由各 handler 自己判断。
        """
        return {
            'health':          lambda c, m, p, q, u: {'ok': True, 'today': today()},
            'auth':            lambda c, m, p, q, u: self.auth_api(c, m, p, u),
            'bootstrap':       self._r_bootstrap,
            'currencies':      lambda c, m, p, q, u: self.currencies(c, m, p, u),
            'rates':           lambda c, m, p, q, u: self.rates(c, m, p, u),
            'partners':        lambda c, m, p, q, u: self.master(c, m, 'partners', p, q, u),
            'accounts':        lambda c, m, p, q, u: self.master(c, m, 'accounts', p, q, u),
            'categories':      lambda c, m, p, q, u: self.master(c, m, 'categories', p, q, u),
            'partner-groups':  lambda c, m, p, q, u: self.partner_groups(c, m, p, u),
            'master-requests': lambda c, m, p, q, u: self.master_requests(c, m, p, q, u),
            'bank-import':     lambda c, m, p, q, u: self.bank_import(c, m, u),
            'tax-import':      lambda c, m, p, q, u: self.tax_import(c, m, u),
            'import-batches':  lambda c, m, p, q, u: self.import_batches(c, m, p, u),
            'search':          lambda c, m, p, q, u: self.search(c, m, p, q, u),
            'docs':            lambda c, m, p, q, u: self.docs(c, m, p, q, u),
            'txns':            lambda c, m, p, q, u: self.txns(c, m, p, q, u),
            'invoices':        lambda c, m, p, q, u: self.invoices(c, m, p, q, u),
            'attachments':     lambda c, m, p, q, u: self.attachments(c, m, p, q, u),
            'allocations':     self._r_allocations,
            'reports':         self._r_reports,
            'reminders':       lambda c, m, p, q, u: self.reminders_api(c, m, p, u),
            'settings':        self._r_settings,
            'users':           lambda c, m, p, q, u: self.users(c, m, p, u),
            'oplog':           self._r_oplog,
            'import':          lambda c, m, p, q, u: self.import_api(c, m, p, q, u),
            'export':          lambda c, m, p, q, u: self.export_api(c, m, p, q, u),
            'export-batches':  lambda c, m, p, q, u: self.export_batches(c, m, p, q, u),
            'admin':           self._r_admin,
            'ledgers':         self._r_ledgers,
        }

    def route(self, conn, method, parts, qs, user):
        name = parts[0] if parts else ''
        handler = self.routes().get(name)
        if handler is None:
            raise ApiError('接口不存在', 404)
        return handler(conn, method, parts, qs, user)

    # ---------- 路由表里的复合处理器
    def _r_bootstrap(self, conn, method, parts, qs, user):
        auth.require(user, 'CLERK')
        return self.bootstrap(conn, user)

    def _r_allocations(self, conn, method, parts, qs, user):
        if method != 'DELETE' or len(parts) < 2:
            raise ApiError('不支持的操作', 405)
        auth.require(user, 'APPROVER')
        aid = parse_int(parts[1], '核销记录 ID')
        unallocate(conn, aid)
        db.log_op(conn, user['name'], 'UNALLOCATE', 'ALLOCATION', aid)
        return {'ok': True}

    def _r_reports(self, conn, method, parts, qs, user):
        auth.require(user, 'CLERK')
        return self.report(conn, parts[1] if len(parts) > 1 else '', qs)

    def _r_settings(self, conn, method, parts, qs, user):
        auth.require(user, 'ADMIN')
        if parts[1:] == ['company']:
            if method == 'GET':
                return company_info(conn)
            if method == 'PUT':
                changed = save_company_info(conn, self._body())
                if changed:
                    detail = '; '.join(f'{k}: {o or "-"}→{n or "-"}'
                                       for k, (o, n) in sorted(changed.items()))
                    db.log_op(conn, user['name'], 'COMPANY_UPDATE', 'SYSTEM', None, detail[:800])
                return {'ok': True, 'changed': sorted(changed)}
            raise ApiError('不支持的操作', 405)
        if parts[1:] == ['security']:
            if method == 'GET':
                return {'require_2fa_roles': cfg(conn, 'require_2fa_roles', ''),
                        'public_base_url': cfg(conn, 'public_base_url', ''),
                        'sod_enforce': cfg(conn, 'sod_enforce', '0')}
            if method == 'PUT':
                d = self._body()
                roles = auth.parse_roles(d.get('require_2fa_roles', ''))
                if not roles <= set(auth.ROLES):
                    raise InputError('角色非法')
                base = (d.get('public_base_url') or '').strip().rstrip('/')
                if base:
                    # 只校验前缀会把 https:// 这种空主机放过去，找回链接变成 https:///api/...
                    p = urlparse(base)
                    if p.scheme not in ('http', 'https') or not p.netloc:
                        raise InputError('重置链接基址需形如 https://books.example.com')
                conn.execute("INSERT OR REPLACE INTO sys_config(key,value) "
                             "VALUES('require_2fa_roles',?)",
                             (','.join(sorted(roles)),))
                conn.execute("INSERT OR REPLACE INTO sys_config(key,value) "
                             "VALUES('public_base_url',?)", (base,))
                if 'sod_enforce' in d:
                    sod = '1' if str(d.get('sod_enforce')) == '1' else '0'
                    conn.execute("INSERT OR REPLACE INTO sys_config(key,value) "
                                 "VALUES('sod_enforce',?)", (sod,))
                db.log_op(conn, user['name'], 'SECURITY_SETTINGS', 'SYSTEM', None,
                          f"2FA={','.join(sorted(roles)) or '-'} base={base or '-'}")
                return {'ok': True}
            raise ApiError('不支持的操作', 405)
        if method == 'GET':
            return reminders.settings(conn)
        if method == 'PUT':
            changed = reminders.save_settings(conn, self._body())
            if changed:
                # 改 smtp_host 等于改"找回密码邮件发到哪"，必须留痕
                detail = '; '.join(f'{k}: {o}→{n}' for k, (o, n) in sorted(changed.items()))
                db.log_op(conn, user['name'], 'SETTINGS_UPDATE', 'SYSTEM', None, detail[:800])
            return {'ok': True, 'changed': sorted(changed)}
        raise ApiError('不支持的操作', 405)

    def _r_oplog(self, conn, method, parts, qs, user):
        auth.require(user, 'ADMIN')
        limit = parse_int(qs.get('limit'), '条数', 30, 1, 500)
        sql, args = "SELECT * FROM op_log WHERE 1=1", []
        if qs.get('action'):
            sql += " AND action=?"
            args.append(qs['action'])
        if qs.get('from'):
            sql += " AND at >= ?"
            args.append(parse_date(qs['from'], '开始日期'))
        if qs.get('to'):
            sql += " AND at <= ?"
            args.append(parse_date(qs['to'], '结束日期') + ' 23:59:59')
        sql += " ORDER BY id DESC LIMIT ?"
        args.append(limit)
        return [{'at': x['at'], 'user': x['user_name'], 'action': x['action'],
                 'biz_type': x['biz_type'], 'biz_id': x['biz_id'], 'detail': x['detail']}
                for x in conn.execute(sql, args)]

    def _r_ledgers(self, conn, method, parts, qs, user):
        """账套：列表/切换对所有人开放（登录前就要用），新建与统计仅管理员。

        登录页必须展示账套名称，否则多账套时无法选择（v3.5.1 修复）。
        匿名列表只保留 code/name；创建人、规模、统计等元信息仍只在登录后返回。
        """
        action = parts[1] if len(parts) > 1 else ''
        if method == 'GET' and not action:
            items = [{'code': x['code'], 'name': x['name']}
                     for x in control.list_ledgers()]
            cur = getattr(self, '_ledger', None) or {}
            return {'items': items, 'current': cur.get('code') or 'main',
                    'single': db.SINGLE_MODE}
        if action == 'select' and method == 'POST':
            d = self._body()
            code = (d.get('code') or '').strip().lower()
            if not db.SINGLE_MODE and not control.get(code):
                raise InputError('账套不存在或已停用')
            self._pending_cookies.append(
                f'{LEDGER_COOKIE}={code}; Path=/; HttpOnly; SameSite=Lax; '
                f'Max-Age={365 * 86400}{self._secure_suffix()}')
            return {'ok': True, 'code': code}
        auth.require(user, 'ADMIN')
        current = (getattr(self, '_ledger', None) or {}).get('code') or (
            'main' if db.SINGLE_MODE else None)
        control_code = _control_ledger_code()
        if current != control_code:
            raise ApiError(
                f'账套管理仅允许控制账套「{control_code}」的管理员操作，'
                f'请切换到该账套后再试', 403, 'CONTROL_PLANE_FORBIDDEN')
        if action == 'stats' and method == 'GET':
            return control.stats()
        # 删除账套：不物理删除，目录归档到 data/trash/<code>-时间戳（可人工恢复），
        # control.db 登记同时移除，之后同 code 可以重新创建。v3.5.3 起默认账套 main
        # 也可以删除（演示账套用完即删），但"当前正在使用的账套"不允许删（先切换），
        # 且必须至少保留一个账套；删除要求输入编码二次确认。
        if action and method == 'DELETE':
            if db.SINGLE_MODE:
                raise ApiError('单账套模式不支持删除账套', 400)
            code = action.strip().lower()
            cur = (getattr(self, '_ledger', None) or {}).get('code')
            if code == cur:
                raise InputError('不能删除当前正在使用的账套，请先切换到其他账套再删')
            if len(control.list_ledgers()) <= 1:
                raise InputError('至少保留一个账套，不能删除最后一个账套')
            d = self._body()
            if (d.get('confirm') or '').strip().lower() != code:
                raise InputError('请输入账套编码确认删除')
            lg = control.get(code)
            if not lg:
                raise InputError('账套不存在或已停用')
            try:
                row = control.delete(code, purge=False)
            except ValueError as e:
                raise InputError(str(e))
            db.log_op(conn, user['name'], 'LEDGER_DELETE', 'SYSTEM', None,
                      f"{code} {lg['name']} → {row.get('archived_to', '')}")
            return {'ok': True, 'code': code,
                    'archived_to': row.get('archived_to')}
        # 重命名账套显示名（编码不变）；默认账套 main 也可以改名，例如改成「演示账套」
        if action and method == 'PUT':
            if db.SINGLE_MODE:
                raise ApiError('单账套模式不支持修改账套', 400)
            code = action.strip().lower()
            d = self._body()
            try:
                row = control.rename(code, d.get('name'))
            except ValueError as e:
                raise InputError(str(e))
            db.log_op(conn, user['name'], 'LEDGER_RENAME', 'SYSTEM', None,
                      f"{code} → {row['name']}")
            return {'ok': True, 'code': code, 'name': row['name']}
        if not action and method == 'POST':
            if db.SINGLE_MODE:
                raise ApiError('单账套模式不支持新增账套，请去掉 BOOKS_DB 后以多账套模式启动', 400)
            d = self._body()
            try:
                lg = control.create(d.get('code'), d.get('name'), user,
                                    policy={'require_2fa_roles':
                                            cfg(conn, 'require_2fa_roles', '')})
            except ValueError as e:
                raise InputError(str(e))
            db.log_op(conn, user['name'], 'LEDGER_CREATE', 'SYSTEM', None,
                      f"{lg['code']} {lg['name']}")
            return {'ok': True, 'code': lg['code'], 'name': lg['name']}
        raise ApiError('不支持的操作', 405)

    def _r_admin(self, conn, method, parts, qs, user):
        auth.require(user, 'ADMIN')
        # /api/admin 本身没有子路径：先拦掉，避免 parts[1] 越界变成 500
        if len(parts) < 2:
            raise ApiError('不支持的操作', 404)
        if parts[1:] == ['backup'] and method == 'POST':
            return backup.run(conn, reason='manual', user_name=user['name'])
        if parts[1:] == ['backups'] and method == 'GET':
            return backup.list_files()
        if parts[1:] == ['backup', 'password']:
            if method == 'GET':
                env_set = bool((os.environ.get('BOOKS_BACKUP_PASSWORD') or '').strip())
                cfg_set = bool((cfg(conn, 'backup_password', '') or '').strip())
                return {'configured': env_set or cfg_set,
                        'source': 'env' if env_set else ('config' if cfg_set else None)}
            if method == 'PUT':
                d = self._body()
                pwd = (d.get('password') or '').strip()
                if pwd and len(pwd) < 8:
                    raise InputError('备份口令至少 8 位；留空表示取消加密')
                conn.execute("INSERT OR REPLACE INTO sys_config(key,value) "
                             "VALUES('backup_password',?)", (pwd,))
                db.log_op(conn, user['name'], 'BACKUP_PWD_SET', 'SYSTEM', None,
                          '已设置备份口令' if pwd else '已清除备份口令（备份转为明文）')
                return {'ok': True, 'configured': bool(pwd)}
            raise ApiError('不支持的操作', 405)
        if parts[1:] == ['oplog', 'verify'] and method == 'GET':
            # 校验审计日志哈希链：链断了说明有人直连改过库
            r = db.verify_oplog_chain(conn)
            if not r['ok']:
                db.log_op(conn, user['name'], 'OPLOG_TAMPER', 'SYSTEM', r['broken_at'],
                          f"审计链在 id={r['broken_at']} 处断裂")
            return r
        if parts[1] == 'periods':
            if method == 'GET' and len(parts) == 2:
                return [dict(r) for r in conn.execute(
                    "SELECT period,locked_at,locked_by,note FROM period_lock ORDER BY period DESC")]
            if method == 'POST' and len(parts) == 2:
                d = self._body()
                p = services.lock_period(conn, d.get('period'), user['name'],
                                         d.get('note') or '')
                db.log_op(conn, user['name'], 'PERIOD_LOCK', 'SYSTEM', None, p)
                return {'ok': True, 'period': p}
            if method == 'DELETE' and len(parts) == 3:
                p = services.unlock_period(conn, parts[2])
                db.log_op(conn, user['name'], 'PERIOD_UNLOCK', 'SYSTEM', None, parts[2])
                return {'ok': True, 'removed': p}
            raise ApiError('不支持的操作', 405)
        if parts[1:] == ['export'] and method == 'POST':
            # 数据导出：生成 zip（可选口令加密）并直接下载
            d = self._body()
            pwd = (d.get('password') or '').strip()
            if pwd and len(pwd) < 8:
                raise InputError('加密口令至少 8 位')
            data, fname = backup.export_package(conn, user['name'], password=pwd or None)
            db.log_op(conn, user['name'], 'DATA_EXPORT', 'SYSTEM', None,
                      f"{fname} {'（已加密）' if pwd else '（未加密）'} {len(data)} 字节")
            return Download(data, fname, 'application/zip')
        if parts[1:] == ['reset'] and method == 'POST':
            # 不可逆操作：先落一份快照再动手。备份失败就整体失败，不允许裸删。
            snap = backup.run(conn, reason='pre-reset', user_name=user['name'])
            removed = files.purge_all(conn, hooks=self)
            for t in ('allocation', 'invoice_link', 'invoice', 'cash_txn', 'ar_ap_doc'):
                conn.execute(f"DELETE FROM {t}")
            conn.execute("DELETE FROM import_log")
            db.log_op(conn, user['name'], 'DATA_RESET', 'SYSTEM', None,
                      f'清空全部业务数据（附件 {removed} 个），前置备份 {snap["file"]}')
            return {'ok': True, 'attachments': removed, 'backup': snap['file']}
        raise ApiError('接口不存在', 404)

    # ---------- 认证
    def _set_session_cookie(self, conn, user_id, ip):
        """签发新会话并登记 Set-Cookie，返回原始 token（库里只存哈希）。"""
        token, _ = auth.create_session(conn, user_id, ip)
        self._pending_cookies.append(
            f'{auth.COOKIE_NAME}={token}; Path=/; HttpOnly; SameSite=Lax; '
            f'Max-Age={auth.SESSION_DAYS * 86400}{self._secure_suffix()}')
        return token

    def _rotate_session(self, conn, user):
        """改密后轮换当前会话：旧 token 立即失效，下发新 token 覆盖 cookie。

        其它设备上的会话一并吊销；只有本浏览器继续在线。
        """
        auth.revoke_user_sessions(conn, user['id'])
        return self._set_session_cookie(conn, user['id'], self.client_ip())

    def _issue_session(self, conn, row, ip, detail=''):
        conn.execute("UPDATE app_user SET last_login_at=datetime('now','localtime') WHERE id=?",
                     (row['id'],))
        self._set_session_cookie(conn, row['id'], ip)
        db.log_op(conn, row['name'], 'LOGIN', 'USER', row['id'], detail or f'ip={ip}')
        self._login_attempt = None
        required = auth.parse_roles(cfg(conn, 'require_2fa_roles', ''))
        return auth.public_user(row, required)

    def auth_api(self, conn, method, parts, user):
        action = '/'.join(parts[1:]) if len(parts) > 1 else ''
        required = auth.parse_roles(cfg(conn, 'require_2fa_roles', ''))

        if action == 'me' and method == 'GET':
            if not user:
                raise AuthError('未登录', 401)
            return auth.public_user(user, required)

        if action == 'login' and method == 'POST':
            d = self._body()
            ip = self.client_ip()
            login_raw = (d.get('login') or '').strip().lower()
            self._login_attempt = _clean_log_text(d.get('login'))
            # 同时记 IP 维度与账号维度：换 IP 也绕不过同一账号的失败上限（C4）
            _ln = _clean_log_text(login_raw)
            self._login_key = [f"{ip}|{_ln}", f"acct|{_ln}"]
            try:
                row = auth.authenticate(conn, d.get('login'), d.get('password'), ip)
            except AuthError as e:
                if e.code == 401:
                    self._after_rollback.append(self._record_login_fail)
                raise
            auth.purge_expired(conn)
            if row['totp_enabled']:
                challenge = auth.create_login_challenge(conn, row['id'], ip)
                self._login_attempt = None
                return {'totp_required': True, 'challenge': challenge,
                        'expires_in': auth.CHALLENGE_MINUTES * 60}
            return self._issue_session(conn, row, ip)

        if action == 'login/totp' and method == 'POST':
            d = self._body()
            ip = self.client_ip()
            token = d.get('challenge') or ''
            ch = auth.get_login_challenge(conn, token)
            if not ch:
                raise AuthError('验证已过期，请重新登录', 401)
            if ch['ip'] and ch['ip'] != ip:
                raise AuthError('验证环境已变化，请重新登录', 401)
            row = conn.execute("SELECT * FROM app_user WHERE id=? AND is_active=1",
                               (ch['user_id'],)).fetchone()
            if not row:
                raise AuthError('账号不可用', 401)
            key = f'otp|{auth.hash_token(token)}'
            user_key = f'totp|{row["id"]}'
            self._login_key = [key, user_key]
            remain = auth.lock_remaining(conn, key)
            if not remain:
                # 全局按用户累计：挑战可无限重开，只按挑战限流等于没限（SEC-04）
                remain = auth.totp_lock_remaining(conn, row['id'])
            if remain:
                raise AuthError(f'验证失败次数过多，请 {remain} 秒后重试', 429)
            code = str(d.get('code') or '').strip()
            secret = auth.read_totp_secret(conn, row)
            step = auth.verify_totp(secret, code)
            if step is not None:
                if not auth.consume_totp_step(conn, row['id'], step):
                    self._after_rollback.append(self._record_login_fail)
                    self._login_attempt = row['login']
                    self._auth_fail_action = 'TOTP_FAIL'
                    raise AuthError('验证码已使用，请等待下一个验证码', 401)
                ok = True
            else:
                ok = auth.verify_recovery_code(conn, row['id'], code)
            if not ok:
                self._after_rollback.append(self._record_login_fail)
                self._login_attempt = row['login']
                self._auth_fail_action = 'TOTP_FAIL'
                raise AuthError('验证码错误', 401)
            auth.clear_fail(conn, key)
            auth.clear_totp_fail(conn, row['id'])
            if not auth.mark_login_challenge_used(conn, ch['id']):
                raise AuthError('验证已过期，请重新登录', 401)
            return self._issue_session(conn, row, ip, f'ip={ip} totp=1')

        if action == 'logout' and method == 'POST':
            auth.delete_session(conn, self._cookie(auth.COOKIE_NAME))
            self._pending_cookies.append(
                f'{auth.COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; '
                f'Max-Age=0{self._secure_suffix()}')
            return {'ok': True}

        if action == 'password' and method == 'POST':
            auth.require(user, 'CLERK')
            d = self._body()
            if not auth.verify_password(d.get('old_password') or '', user['pwd_hash']):
                raise InputError('原密码不正确')
            auth.set_password(conn, user['id'], d.get('new_password') or '')
            # 改密必须轮换当前会话：否则被盗的旧 token 在改密后仍然有效（SEC-05/SEC-13）
            self._rotate_session(conn, user)
            db.log_op(conn, user['name'], 'PWD_CHANGE', 'USER', user['id'], '已轮换当前会话')
            return {'ok': True}

        if action == 'forgot' and method == 'POST':
            d = self._body()
            ip = self.client_ip()
            login_name = (d.get('login') or '').strip()
            key = f'reset|{ip}|{login_name.lower()}'
            if auth.reset_rate_ok(conn, key):
                auth.record_reset(conn, key)
                row = auth.get_user_by_login(conn, login_name)
                if row and row['email'] and reminders.mail_ready(conn):
                    token = auth.create_password_reset(conn, row['id'], ip)
                    base = self._public_base_url(conn)
                    link = f'{base}/#/reset?token={token}'
                    subject = 'BooksLite 密码重置'
                    text = (f'您好 {row["name"]}：\n\n'
                            f'请在 {auth.RESET_MINUTES} 分钟内打开以下链接重置密码：\n'
                            f'{link}\n\n如非本人操作，请忽略本邮件。')
                    email = row['email']
                    # 提交后钩子跑在新线程，threading.local 不继承；若不显式带回
                    # 账套路径，db.connect() 会回落 main，拿到别的账套的 SMTP 配置。
                    mail_ledger = db.current_path()

                    def _send():
                        c2 = None
                        try:
                            db.set_current(mail_ledger)
                            c2 = db.connect()
                            ok, msg = reminders.send_mail_to(c2, email, subject, text)
                            if not ok:
                                log_error(f'password reset mail failed: {msg}')
                        except Exception:
                            log_error('password reset mail\n' + traceback.format_exc())
                        finally:
                            if c2 is not None:
                                c2.close()
                            db.set_current(None)

                    self._after_commit_async.append(_send)
            return {'ok': True,
                    'message': '如果账号存在且已配置邮箱，重置邮件已发送'}

        if action == 'reset' and method == 'POST':
            d = self._body()
            new_pwd = d.get('new_password') or ''
            auth.validate_password(new_pwd)
            uid = auth.consume_password_reset(conn, d.get('token') or '')
            if not uid:
                raise InputError('重置链接无效或已过期')
            row = conn.execute("SELECT * FROM app_user WHERE id=?", (uid,)).fetchone()
            auth.set_password(conn, uid, new_pwd)
            auth.revoke_user_sessions(conn, uid)
            db.log_op(conn, row['name'] if row else 'system', 'PWD_RESET_SELF',
                      'USER', uid, 'via email token')
            return {'ok': True}

        if action == 'totp/setup' and method == 'POST':
            auth.require(user, 'CLERK')
            if user['totp_enabled']:
                raise InputError('双因素认证已启用')
            secret = auth.generate_totp_secret()
            # 库里只存加密后的密钥（enc:v1:...），返回给用户的仍是明文用于扫码
            conn.execute("UPDATE app_user SET totp_secret=?, totp_enabled=0, "
                         "totp_confirmed_at=NULL WHERE id=?",
                         (auth.encrypt_totp_secret(secret), user['id']))
            return {'secret': secret, 'uri': auth.totp_uri(secret, user['login'])}

        if action == 'totp/enable' and method == 'POST':
            auth.require(user, 'CLERK')
            if user['totp_enabled']:
                raise InputError('双因素认证已启用')
            d = self._body()
            secret = auth.read_totp_secret(conn, user)
            if not secret:
                raise InputError('请先生成密钥')
            key = f'totp_enable|{user["id"]}'
            remain = auth.lock_remaining(conn, key)
            if remain:
                raise InputError(f'尝试次数过多，请 {remain} 秒后重试')
            if auth.verify_totp(secret, d.get('code')) is None:
                self._login_key = key
                self._after_rollback.append(self._record_login_fail)
                raise InputError('验证码错误')
            auth.clear_fail(conn, key)
            conn.execute("UPDATE app_user SET totp_enabled=1, "
                         "totp_confirmed_at=datetime('now','localtime') WHERE id=?",
                         (user['id'],))
            _revoke_sessions(conn, user['id'], keep_token=self._cookie(auth.COOKIE_NAME))
            codes = auth.generate_recovery_codes(conn, user['id'])
            db.log_op(conn, user['name'], 'TOTP_ENABLE', 'USER', user['id'])
            return {'ok': True, 'recovery_codes': codes}

        if action == 'totp/disable' and method == 'POST':
            auth.require(user, 'CLERK')
            if user['role'] in required:
                raise InputError('当前角色强制启用双因素，不能关闭')
            if not user['totp_enabled']:
                raise InputError('双因素认证未启用')
            d = self._body()
            if not auth.verify_password(d.get('password') or '', user['pwd_hash']):
                raise InputError('密码不正确')
            code = d.get('code') or ''
            secret = auth.read_totp_secret(conn, user)
            if not (auth.verify_totp(secret, code) is not None
                    or auth.verify_recovery_code(conn, user['id'], code)):
                raise InputError('验证码错误')
            conn.execute("UPDATE app_user SET totp_secret=NULL, totp_enabled=0, "
                         "totp_confirmed_at=NULL WHERE id=?", (user['id'],))
            conn.execute("DELETE FROM totp_recovery WHERE user_id=?", (user['id'],))
            conn.execute("DELETE FROM totp_used WHERE user_id=?", (user['id'],))
            _revoke_sessions(conn, user['id'], keep_token=self._cookie(auth.COOKIE_NAME))
            db.log_op(conn, user['name'], 'TOTP_DISABLE', 'USER', user['id'])
            return {'ok': True}

        if action == 'totp/recovery' and method == 'POST':
            auth.require(user, 'CLERK')
            d = self._body()
            if not auth.verify_password(d.get('password') or '', user['pwd_hash']):
                raise InputError('密码不正确')
            if not user['totp_enabled']:
                raise InputError('请先启用双因素认证')
            codes = auth.generate_recovery_codes(conn, user['id'])
            db.log_op(conn, user['name'], 'TOTP_RECOVERY', 'USER', user['id'])
            return {'ok': True, 'recovery_codes': codes}

        raise ApiError('接口不存在', 404)

    # ---------- 用户管理
    def users(self, conn, method, parts, user):
        auth.require(user, 'ADMIN')
        if method == 'GET':
            return [{'id': r['id'], 'login': r['login'], 'name': r['name'],
                     'role': r['role'], 'role_name': auth.ROLE_NAME.get(r['role']),
                     'is_active': r['is_active'], 'last_login_at': r['last_login_at'],
                     'email': r['email'] or '', 'totp_enabled': bool(r['totp_enabled'])}
                    for r in conn.execute("SELECT * FROM app_user ORDER BY id")]
        # 重置密码必须先于通用创建分支，且创建分支限定为单段路径，
        # 否则 POST /users/{id}/reset 会被当成“创建用户”吞掉。
        if len(parts) >= 3 and parts[2] == 'reset' and method == 'POST':
            d = self._body()
            uid = parse_int(parts[1], '用户 ID')
            if not conn.execute("SELECT 1 FROM app_user WHERE id=?", (uid,)).fetchone():
                raise InputError('用户不存在')
            auth.set_password(conn, uid, d.get('password') or '')
            conn.execute("UPDATE app_user SET must_change_pwd=1 WHERE id=?", (uid,))
            # 必须踢掉该用户已有会话：否则"发现盗号→重置密码"根本赶不走入侵者，
            # 对方还能用旧会话把 TOTP 绑到自己手机上。重置自己时轮换当前会话。
            if uid == user['id']:
                n = conn.execute("SELECT COUNT(*) c FROM user_session WHERE user_id=?",
                                 (uid,)).fetchone()['c']
                self._rotate_session(conn, user)
                n = max(n, 1)
            else:
                n = _revoke_sessions(conn, uid)
            db.log_op(conn, user['name'], 'PWD_RESET', 'USER', uid,
                      f'强制改密，吊销会话 {n} 个')
            return {'ok': True, 'sessions_revoked': n}
        if len(parts) >= 3 and parts[2] == 'totp-reset' and method == 'POST':
            uid = parse_int(parts[1], '用户 ID')
            if not conn.execute("SELECT 1 FROM app_user WHERE id=?", (uid,)).fetchone():
                raise InputError('用户不存在')
            conn.execute("UPDATE app_user SET totp_secret=NULL, totp_enabled=0, "
                         "totp_confirmed_at=NULL WHERE id=?", (uid,))
            conn.execute("DELETE FROM totp_recovery WHERE user_id=?", (uid,))
            conn.execute("DELETE FROM totp_used WHERE user_id=?", (uid,))
            # 与重置密码同理：不踢会话的话，攻击者可以反复重绑，管理员永远清不掉。
            n = _revoke_sessions(conn, uid, keep_token=self._cookie(auth.COOKIE_NAME)
                                 if uid == user['id'] else None)
            db.log_op(conn, user['name'], 'TOTP_RESET', 'USER', uid, f'吊销会话 {n} 个')
            return {'ok': True, 'sessions_revoked': n}
        if len(parts) >= 3 and parts[2] == 'force-logout' and method == 'POST':
            uid = parse_int(parts[1], '用户 ID')
            if not conn.execute("SELECT 1 FROM app_user WHERE id=?", (uid,)).fetchone():
                raise InputError('用户不存在')
            n = _revoke_sessions(conn, uid, keep_token=self._cookie(auth.COOKIE_NAME)
                                 if uid == user['id'] else None)
            db.log_op(conn, user['name'], 'FORCE_LOGOUT', 'USER', uid, f'吊销会话 {n} 个')
            return {'ok': True, 'sessions_revoked': n}
        if method == 'POST' and len(parts) == 1:
            d = self._body()
            uid = auth.create_user(conn, d.get('login'), d.get('name'), d.get('password'),
                                   d.get('role', 'CLERK'), must_change=1,
                                   email=_email(d.get('email')))
            return {'id': uid}
        if method == 'PUT' and len(parts) >= 2:
            d = self._body()
            uid = parse_int(parts[1], '用户 ID')
            row = conn.execute("SELECT * FROM app_user WHERE id=?", (uid,)).fetchone()
            if not row:
                raise InputError('用户不存在')
            name = auth.check_display_name(d.get('name'))
            new_role = d.get('role') or row['role']
            if new_role not in auth.ROLES:
                raise InputError('角色非法')
            new_active = parse_int(d.get('is_active'), '状态', 1, 0, 1)
            if uid == user['id'] and new_role != row['role']:
                raise InputError('不能修改自己的角色，请由其他管理员操作')
            if uid == user['id'] and not new_active:
                raise InputError('不能停用当前登录账号')
            # 最后一个启用管理员保护：降级或停用前统计
            if row['role'] == 'ADMIN' and row['is_active'] and (new_role != 'ADMIN' or not new_active):
                n = conn.execute(
                    "SELECT COUNT(*) c FROM app_user WHERE role='ADMIN' AND is_active=1").fetchone()['c']
                if n <= 1:
                    raise InputError('系统至少保留一个启用的管理员')
            conn.execute("UPDATE app_user SET name=?, role=?, is_active=?, email=? WHERE id=?",
                         (name, new_role, new_active, _email(d.get('email')), uid))
            db.log_op(conn, user['name'], 'USER_UPDATE', 'USER', uid,
                      f"{row['role']}→{new_role}, active {row['is_active']}→{new_active}")
            return {'ok': True}
        raise ApiError('不支持的操作', 405)

    # ---------- 基础资料
    def currencies(self, conn, method, parts, user):
        if method == 'GET':
            auth.require(user, 'CLERK')
            return [dict(x) for x in conn.execute(
                "SELECT * FROM currency ORDER BY is_base DESC, code")]
        auth.require(user, 'ADMIN')
        if method == 'POST':
            d = self._body()
            code = (d.get('code') or '').strip().upper()
            if not code or len(code) != 3:
                raise InputError('币种代码必须为 3 位字母')
            try:
                conn.execute("INSERT INTO currency(code,name,symbol,decimal_places) VALUES(?,?,?,?)",
                             (code, d.get('name') or code, d.get('symbol', ''),
                              parse_int(d.get('decimal_places'), '小数位', 2, 0, 4)))
            except Exception:
                raise InputError('币种已存在')
            return {'ok': True}
        raise ApiError('不支持的操作', 405)

    def rates(self, conn, method, parts, user):
        if method == 'GET':
            auth.require(user, 'CLERK')
            rows = conn.execute(
                "SELECT r.*, c.name cname FROM exchange_rate r JOIN currency c ON c.code=r.currency_code "
                "ORDER BY rate_date DESC, currency_code").fetchall()
            return [{'id': x['id'], 'currency_code': x['currency_code'], 'cname': x['cname'],
                     'rate_date': x['rate_date'], 'rate': fmt_rate(x['rate'])} for x in rows]
        auth.require(user, 'ADMIN')
        if method == 'POST':
            d = self._body()
            ccy = d.get('currency_code')
            if not conn.execute("SELECT 1 FROM currency WHERE code=?", (ccy,)).fetchone():
                raise InputError('币种不存在')
            from core import parse_rate
            rate = parse_rate(d.get('rate'), '汇率', allow_empty=False)
            conn.execute("INSERT OR REPLACE INTO exchange_rate(currency_code,rate_date,rate,source) "
                         "VALUES(?,?,?,'MANUAL')",
                         (ccy, parse_date(d.get('rate_date'), '生效日期'), rate))
            return {'ok': True}
        if method == 'DELETE' and len(parts) >= 2:
            conn.execute("DELETE FROM exchange_rate WHERE id=?", (parse_int(parts[1], 'ID'),))
            return {'ok': True}
        raise ApiError('不支持的操作', 405)

    def master(self, conn, method, kind, parts, qs, user):
        table = {'partners': 'partner', 'accounts': 'account', 'categories': 'category'}[kind]
        # 往来单位下的收付款银行账号（一对多）：/api/partners/{id}/bank-accounts
        if len(parts) >= 3 and parts[2] == 'bank-accounts':
            return self._partner_bank_accounts(conn, method, parts, user)
        if method == 'GET':
            auth.require(user, 'CLERK')
            where, args = " WHERE 1=1", []
            kw = (qs.get('q') or '').strip()
            if kw:
                like = f"%{kw.replace('%', '\\%').replace('_', '\\_')}%"
                if kind == 'partners':
                    where += (" AND (p.name LIKE ? ESCAPE '\\' OR p.code LIKE ? ESCAPE '\\'"
                              " OR p.contact LIKE ? ESCAPE '\\' OR p.phone LIKE ? ESCAPE '\\'"
                              " OR p.invoice_tax_no LIKE ? ESCAPE '\\')")
                elif kind == 'accounts':
                    where += (" AND (name LIKE ? ESCAPE '\\' OR bank_name LIKE ? ESCAPE '\\'"
                              " OR account_no LIKE ? ESCAPE '\\')")
                else:
                    where += " AND name LIKE ? ESCAPE '\\'"
                args += [like] * (5 if kind == 'partners' else 3 if kind == 'accounts' else 1)
            if qs.get('active') in ('0', '1'):
                where += " AND is_active=?"
                args.append(int(qs['active']))
            if kind == 'partners' and qs.get('group_id'):
                where += " AND p.group_id=?"
                args.append(parse_int(qs['group_id'], '分组'))
            limit, offset = self._page(qs)
            if kind == 'partners':
                total = conn.execute(
                    "SELECT COUNT(*) c FROM partner p" + where, args).fetchone()['c']
                rows = conn.execute(
                    "SELECT p.*, g.name AS group_name FROM partner p "
                    "LEFT JOIN partner_group g ON g.id=p.group_id" + where +
                    " ORDER BY p.id LIMIT ? OFFSET ?", args + [limit, offset]).fetchall()
            else:
                total = conn.execute(
                    f"SELECT COUNT(*) c FROM {table}" + where, args).fetchone()['c']
                rows = conn.execute(
                    f"SELECT * FROM {table}" + where + " ORDER BY id LIMIT ? OFFSET ?",
                    args + [limit, offset]).fetchall()
            self._set_header('X-Total-Count', str(total))
            out = []
            pending = set()
            if kind in ('partners', 'accounts'):
                pending = _pending_delete_ids(conn, 'partner' if kind == 'partners' else 'account')
            for x in rows:
                d = dict(x)
                if kind == 'accounts':
                    c = conn.execute("SELECT decimal_places dp, symbol FROM currency WHERE code=?",
                                     (x['currency_code'],)).fetchone()
                    d['opening_balance_s'] = fmt_amount(x['opening_balance'], c['dp'] if c else 2)
                    d['symbol'] = c['symbol'] if c else ''
                if kind in ('partners', 'accounts'):
                    d['pending_delete'] = x['id'] in pending
                out.append(d)
            return out

        # 收支类别：录入员也能新建/导入常用分类（记账时需要随手补类别）；
        # 修改/停用仍要求管理员。其它基础资料写操作仍仅管理员。
        if kind == 'categories' and method == 'POST':
            auth.require(user, 'CLERK')
            if parts[1:2] == ['presets']:
                added = db.ensure_preset_categories(conn)
                if added:
                    db.log_op(conn, user['name'], 'CATEGORY_PRESETS', 'SYSTEM', None,
                              f'新增 {added} 个常用分类')
                return {'added': added}
        else:
            auth.require(user, 'ADMIN')
        d = self._body() if method in ('POST', 'PUT') else {}
        if method == 'POST':
            name = (d.get('name') or '').strip()
            if not name:
                raise InputError('名称必填')
            if kind in ('partners', 'accounts'):
                _create_master(conn, 'partner' if kind == 'partners' else 'account',
                               d, user['name'])
            else:
                parent = _category_parent_check(
                    conn, _ref_id(conn, 'category', d.get('parent_id'), '父类别'))
                direction = (d.get('direction') or 'BOTH').upper()
                if direction not in CATEGORY_DIRECTIONS:
                    raise InputError('收支方向非法')
                sort_no = parse_int(d.get('sort_no'), '排序', 0, 0, 9999)
                # v3.5.9：重名类别会让下拉去重后第二个永远不可选、报表又按名称合并，
                # 必须在写入前拦住（同名称 + 同方向视为重复）。
                if conn.execute("SELECT 1 FROM category WHERE name=? AND direction=?",
                                (name, direction)).fetchone():
                    raise InputError(f'已存在同名类别「{name}」（方向相同），请直接使用或改名')
                try:
                    conn.execute(
                        "INSERT INTO category(name,direction,parent_id,sort_no) VALUES(?,?,?,?)",
                        (name, direction, parent, sort_no))
                except sqlite3.IntegrityError:
                    raise InputError(f'已存在同名类别「{name}」（方向相同）')
            return {'ok': True}

        if method == 'PUT' and len(parts) >= 2:
            i = parse_int(parts[1], 'ID')
            old_row = conn.execute(f"SELECT * FROM {table} WHERE id=?", (i,)).fetchone()
            if not old_row:
                raise InputError('记录不存在')
            name = (d.get('name') or '').strip()
            if not name:
                raise InputError('名称必填')
            if kind == 'partners':
                v = _partner_values(conn, d)
                conn.execute("UPDATE partner SET code=?,name=?,partner_type=?,default_currency=?,"
                             "default_credit_days=?,contact=?,phone=?,email=?,address=?,is_active=?,"
                             "group_id=?,invoice_title=?,invoice_tax_no=?,invoice_bank=?,"
                             "invoice_account=?,invoice_address=?,invoice_phone=? WHERE id=?",
                             (v['code'], v['name'], v['partner_type'], v['default_currency'],
                              v['default_credit_days'], v['contact'], v['phone'], v['email'],
                              v['address'], parse_int(d.get('is_active'), '状态', 1, 0, 1),
                              v['group_id'], v['invoice_title'], v['invoice_tax_no'],
                              v['invoice_bank'], v['invoice_account'], v['invoice_address'],
                              v['invoice_phone'], i))
            elif kind == 'accounts':
                ccy = _check_currency(conn, d.get('currency_code') or old_row['currency_code'])
                atype = (d.get('account_type') or old_row['account_type']).upper()
                if atype not in ACCOUNT_TYPES:
                    raise InputError('账户类型非法')
                t = _texts(d, ACCOUNT_TEXT_FIELDS)
                opening = (parse_amount(d.get('opening_balance'), '期初余额',
                                        allow_empty=True, allow_negative=True)
                           if 'opening_balance' in d else old_row['opening_balance'])
                n = conn.execute(
                    "SELECT COUNT(*) c FROM cash_txn WHERE account_id=? OR to_account_id=?",
                    (i, i)).fetchone()['c']
                if n and ccy != old_row['currency_code']:
                    raise InputError('资金账户已有流水，不能修改币种；'
                                     '请新建目标币种账户并使用业务流水迁移')
                if n and opening != old_row['opening_balance']:
                    raise InputError('资金账户已有流水，不能修改期初余额；'
                                     '如需更正请通过业务流水调整')
                conn.execute("UPDATE account SET name=?,account_type=?,currency_code=?,bank_name=?,"
                             "account_no=?,bank_address=?,contact=?,phone=?,opening_balance=?,"
                             "is_active=? WHERE id=?",
                             (name, atype, ccy, t.get('bank_name'),
                              t.get('account_no'), t.get('bank_address'),
                              t.get('contact'), t.get('phone'),
                              opening,
                              parse_int(d.get('is_active'), '状态', 1, 0, 1), i))
                changes = []
                if ccy != old_row['currency_code']:
                    changes.append(f'币种 {old_row["currency_code"]}→{ccy}')
                if opening != old_row['opening_balance']:
                    changes.append(f'期初余额 {fmt_amount(old_row["opening_balance"])}'
                                   f'→{fmt_amount(opening)}')
                new_active = parse_int(d.get('is_active'), '状态', 1, 0, 1)
                if new_active != old_row['is_active']:
                    changes.append(f'状态 {old_row["is_active"]}→{new_active}')
                db.log_op(conn, user['name'], 'ACCOUNT_UPDATE', 'ACCOUNT', i,
                          f"{old_row['name']}：" + ('; '.join(changes) or '基础信息更新'))
            else:
                direction = (d.get('direction') or 'BOTH').upper()
                if direction not in CATEGORY_DIRECTIONS:
                    raise InputError('收支方向非法')
                if conn.execute("SELECT 1 FROM category WHERE name=? AND direction=? AND id<>?",
                                (name, direction, i)).fetchone():
                    raise InputError(f'已存在同名类别「{name}」（方向相同），请改名后再保存')
                parent = _category_parent_check(
                    conn, _ref_id(conn, 'category',
                                  d.get('parent_id', old_row['parent_id']), '父类别'), i)
                sort_no = parse_int(d.get('sort_no'), '排序',
                                    old_row['sort_no'] or 0, 0, 9999)
                try:
                    conn.execute(
                        "UPDATE category SET name=?,direction=?,is_active=?,parent_id=?,sort_no=? "
                        "WHERE id=?",
                        (name, direction,
                         parse_int(d.get('is_active'), '状态', 1, 0, 1),
                         parent, sort_no, i))
                except sqlite3.IntegrityError:
                    raise InputError(f'已存在同名类别「{name}」（方向相同）')
            return {'ok': True}

        if method == 'DELETE' and len(parts) >= 2:
            # 仅管理员可达（路由策略兜底）：有业务引用的记录一律拒绝删除，
            # 引导改为「停用」，保证账证与资金可追溯。
            i = parse_int(parts[1], 'ID')
            if kind == 'partners':
                _delete_partner(conn, i, user['name'])
            elif kind == 'accounts':
                _delete_account(conn, i, user['name'])
            elif kind == 'categories':
                row = conn.execute("SELECT * FROM category WHERE id=?", (i,)).fetchone()
                if not row:
                    raise InputError('记录不存在')
                if conn.execute("SELECT 1 FROM category WHERE parent_id=?", (i,)).fetchone():
                    raise InputError(f'「{row["name"]}」下还有子类别，请先处理子类别')
                used = []
                for label, sql in (
                        ('单据', "SELECT COUNT(*) c FROM ar_ap_doc WHERE category_id=?"),
                        ('收付款', "SELECT COUNT(*) c FROM cash_txn WHERE category_id=?")):
                    n = conn.execute(sql, (i,)).fetchone()['c']
                    if n:
                        used.append(f'{n} 笔{label}')
                if used:
                    raise InputError(f"「{row['name']}」已被{'、'.join(used)}使用，不能删除；"
                                     f"请改为「停用」")
                conn.execute("DELETE FROM category WHERE id=?", (i,))
                db.log_op(conn, user['name'], 'CATEGORY_DEL', 'CATEGORY', i, row['name'])
            else:
                raise ApiError('不支持的操作', 405)
            return {'ok': True}
        raise ApiError('不支持的操作', 405)

    # ---------- 往来单位的收付款银行账号
    def _partner_bank_accounts(self, conn, method, parts, user):
        """一个往来单位可登记多个收款/付款账号，仅一个默认。

        GET 录入员可看（登记付款时要选账号）；增删改仅管理员。
        """
        pid = parse_int(parts[1], '往来单位 ID')
        if not conn.execute("SELECT 1 FROM partner WHERE id=?", (pid,)).fetchone():
            raise InputError('往来单位不存在')
        if method == 'GET' and len(parts) == 3:
            auth.require(user, 'CLERK')
            rows = conn.execute(
                "SELECT * FROM partner_bank_account WHERE partner_id=? "
                "ORDER BY is_default DESC, id", (pid,)).fetchall()
            return [dict(r) for r in rows]

        auth.require(user, 'ADMIN')
        d = self._body() if method in ('POST', 'PUT') else {}
        if method == 'POST' and len(parts) == 3:
            v = _bank_account_values(conn, d)
            if conn.execute("SELECT 1 FROM partner_bank_account "
                            "WHERE partner_id=? AND account_no=?",
                            (pid, v['account_no'])).fetchone():
                raise InputError('该账号已登记，请勿重复添加')
            n = conn.execute("SELECT COUNT(*) c FROM partner_bank_account WHERE partner_id=?",
                             (pid,)).fetchone()['c']
            is_default = 1 if (v['is_default'] or n == 0) else 0
            if is_default:
                conn.execute("UPDATE partner_bank_account SET is_default=0 WHERE partner_id=?",
                             (pid,))
            cur = conn.execute(
                "INSERT INTO partner_bank_account(partner_id,bank_name,account_name,account_no,"
                "currency_code,is_default,remark) VALUES(?,?,?,?,?,?,?)",
                (pid, v['bank_name'], v['account_name'], v['account_no'],
                 v['currency_code'], is_default, v['remark']))
            db.log_op(conn, user['name'], 'PARTNER_BANK_ADD', 'PARTNER', pid,
                      f"{v['bank_name'] or ''} {v['account_no']}")
            return {'id': cur.lastrowid}

        if method == 'PUT' and len(parts) >= 4:
            bid = parse_int(parts[3], '账号 ID')
            row = conn.execute("SELECT * FROM partner_bank_account WHERE id=? AND partner_id=?",
                               (bid, pid)).fetchone()
            if not row:
                raise InputError('账号不存在')
            v = _bank_account_values(conn, d)
            if conn.execute("SELECT 1 FROM partner_bank_account "
                            "WHERE partner_id=? AND account_no=? AND id<>?",
                            (pid, v['account_no'], bid)).fetchone():
                raise InputError('该账号已登记，请勿重复添加')
            keep_default = 1 if (v['is_default'] or row['is_default']) else 0
            if keep_default:
                conn.execute("UPDATE partner_bank_account SET is_default=0 WHERE partner_id=?",
                             (pid,))
            conn.execute(
                "UPDATE partner_bank_account SET bank_name=?,account_name=?,account_no=?,"
                "currency_code=?,is_default=?,remark=? WHERE id=?",
                (v['bank_name'], v['account_name'], v['account_no'], v['currency_code'],
                 keep_default, v['remark'], bid))
            db.log_op(conn, user['name'], 'PARTNER_BANK_UPDATE', 'PARTNER', pid,
                      f"{v['bank_name'] or ''} {v['account_no']}")
            return {'ok': True}

        if method == 'DELETE' and len(parts) >= 4:
            bid = parse_int(parts[3], '账号 ID')
            row = conn.execute("SELECT * FROM partner_bank_account WHERE id=? AND partner_id=?",
                               (bid, pid)).fetchone()
            if not row:
                raise InputError('账号不存在')
            conn.execute("DELETE FROM partner_bank_account WHERE id=?", (bid,))
            if row['is_default']:
                nxt = conn.execute("SELECT id FROM partner_bank_account WHERE partner_id=? "
                                   "ORDER BY id LIMIT 1", (pid,)).fetchone()
                if nxt:
                    conn.execute("UPDATE partner_bank_account SET is_default=1 WHERE id=?",
                                 (nxt['id'],))
            db.log_op(conn, user['name'], 'PARTNER_BANK_DEL', 'PARTNER', pid,
                      f"{row['bank_name'] or ''} {row['account_no']}")
            return {'ok': True}
        raise ApiError('不支持的操作', 405)

    # ---------- 基础资料变更申请（新增/删除走审批）
    def master_requests(self, conn, method, parts, qs, user):
        """非管理员提交、管理员审核；通过后才落库/删库。

        状态机：PENDING → APPROVED / REJECTED / CANCELLED（后三者均为终态）。
        PENDING 期间 create 的目标记录不存在、delete 的目标记录被冻结，
        因此"待审核数据不可使用"由数据结构保证，无需前端配合。
        """
        is_admin = user['role'] == 'ADMIN'
        sub = parts[2] if len(parts) > 2 else ''

        if method == 'GET' and len(parts) == 1:
            auth.require(user, 'CLERK')
            where, args = " WHERE 1=1", []
            if not is_admin:                     # 非管理员只看自己的申请
                where += " AND created_by=?"
                args.append(user['name'])
            if qs.get('status') in MASTER_REQ_STATUS:
                where += " AND status=?"
                args.append(qs['status'])
            limit = parse_int(qs.get('limit'), '条数', 100, 1, 500)
            rows = conn.execute(
                "SELECT * FROM master_request" + where +
                " ORDER BY CASE status WHEN 'PENDING' THEN 0 ELSE 1 END, id DESC LIMIT ?",
                args + [limit]).fetchall()
            pending = conn.execute(
                "SELECT COUNT(*) c FROM master_request WHERE status='PENDING'").fetchone()['c']
            self._set_header('X-Pending-Count', str(pending))
            return [_mreq_dict(r, with_payload=is_admin) for r in rows]

        if method == 'POST' and len(parts) == 1:
            auth.require(user, 'CLERK')
            return self._submit_master_request(conn, self._body(), user)

        if method == 'POST' and len(parts) >= 3:
            rid = parse_int(parts[1], '申请 ID')
            if sub not in ('approve', 'reject', 'cancel'):
                raise ApiError('不支持的操作', 405)
            row = conn.execute("SELECT * FROM master_request WHERE id=?", (rid,)).fetchone()
            if not row:
                raise InputError('申请不存在')
            if sub in ('approve', 'reject'):
                auth.require(user, 'ADMIN')      # 只有管理员能审核
            else:
                auth.require(user, 'CLERK')
                if row['created_by'] != user['name'] and not is_admin:
                    raise ApiError('只能撤回自己提交的申请', 403)
            if row['status'] != 'PENDING':
                raise InputError(f"该申请{MASTER_REQ_STATUS.get(row['status'], row['status'])}，"
                                 f"不能重复处理")
            d = self._body()
            note = (d.get('note') or '').strip()
            if len(note) > 200:
                raise InputError('审核意见最多 200 个字符')

            if sub == 'approve':
                return self._apply_master_request(conn, row, note, user)
            status = 'REJECTED' if sub == 'reject' else 'CANCELLED'
            conn.execute(
                "UPDATE master_request SET status=?,decided_by=?,"
                "decided_at=datetime('now','localtime'),decision_note=? WHERE id=?",
                (status, user['name'], note or None, rid))
            db.log_op(conn, user['name'],
                      {'reject': 'MASTER_REQ_REJECT',
                       'cancel': 'MASTER_REQ_CANCEL'}[sub],
                      'MASTER_REQ', rid,
                      f"{'驳回' if sub == 'reject' else '撤回'} "
                      f"{MASTER_REQ_KINDS.get(row['kind'], '')} {row['summary']}"
                      + (f"：{note}" if note else ''))
            return {'ok': True, 'status': status}
        raise ApiError('不支持的操作', 405)

    def _submit_master_request(self, conn, d, user):
        kind = str(d.get('kind') or '').strip().lower()
        if kind not in MASTER_REQ_KINDS:
            raise InputError('申请类型只支持往来单位或资金账户')
        act = str(d.get('action') or 'create').strip().lower()
        if act not in ('create', 'delete'):
            raise InputError('申请动作只支持新增或删除')
        reason = str(d.get('reason') or '').strip()
        if len(reason) > 200:
            raise InputError('申请说明最多 200 个字符')

        if act == 'create':
            payload = d.get('payload') or {}
            if not isinstance(payload, dict):
                raise InputError('申请内容不合法')
            # 与管理员直改共用同一套校验：非法数据在提交时就被拦住
            v = _partner_values(conn, payload) if kind == 'partner' \
                else _account_values(conn, payload)
            name, target_id, payload_s = v['name'], None, json.dumps(
                payload, ensure_ascii=False)
            dup = conn.execute(
                "SELECT 1 FROM master_request WHERE kind=? AND action='create' "
                "AND status='PENDING' AND summary=?", (kind, name)).fetchone()
            if dup:
                raise InputError(f'「{name}」已有待审核的新增申请，请勿重复提交')
        else:
            target_id = parse_int(d.get('target_id'), '目标记录')
            table = 'partner' if kind == 'partner' else 'account'
            row = conn.execute(f"SELECT * FROM {table} WHERE id=?", (target_id,)).fetchone()
            if not row:
                raise InputError('要删除的记录不存在')
            name, payload_s = row['name'], None
            if db.pending_delete(conn, kind, target_id):
                raise InputError(f'「{name}」已有待审核的删除申请，请勿重复提交')

        cur = conn.execute(
            "INSERT INTO master_request(kind,action,target_id,payload,summary,reason,created_by) "
            "VALUES(?,?,?,?,?,?,?)",
            (kind, act, target_id, payload_s, name, reason or None, user['name']))
        db.log_op(conn, user['name'], 'MASTER_REQ_SUBMIT', 'MASTER_REQ', cur.lastrowid,
                  f"{'新增' if act == 'create' else '删除'}"
                  f"{MASTER_REQ_KINDS[kind]} {name}")
        return {'id': cur.lastrowid, 'status': 'PENDING',
                'message': '已提交，等待管理员审核'}

    def _apply_master_request(self, conn, row, note, user):
        """通过审核：create 落库、delete 删库。失败时整体回滚，申请保持 PENDING。"""
        rid = row['id']
        result_id = None
        if row['action'] == 'create':
            try:
                payload = json.loads(row['payload'] or '{}')
            except ValueError:
                raise InputError('申请内容已损坏，请驳回后重新提交')
            result_id = _create_master(conn, row['kind'], payload, user['name'])
        else:
            if row['kind'] == 'partner':
                _delete_partner(conn, row['target_id'], user['name'])
            else:
                _delete_account(conn, row['target_id'], user['name'])
        conn.execute(
            "UPDATE master_request SET status='APPROVED',decided_by=?,"
            "decided_at=datetime('now','localtime'),decision_note=?,result_id=? WHERE id=?",
            (user['name'], note or None, result_id, rid))
        db.log_op(conn, user['name'], 'MASTER_REQ_APPROVE', 'MASTER_REQ', rid,
                  f"通过 {MASTER_REQ_KINDS.get(row['kind'], '')} "
                  f"{'新增' if row['action'] == 'create' else '删除'} {row['summary']}"
                  + (f"：{note}" if note else ''))
        return {'ok': True, 'status': 'APPROVED', 'result_id': result_id}

    # ---------- 往来单位分组
    def partner_groups(self, conn, method, parts, user):
        if method == 'GET':
            auth.require(user, 'CLERK')
            rows = conn.execute(
                "SELECT g.*, COUNT(p.id) c FROM partner_group g "
                "LEFT JOIN partner p ON p.group_id=g.id "
                "GROUP BY g.id ORDER BY g.sort_no, g.id").fetchall()
            return [{'id': r['id'], 'name': r['name'], 'sort_no': r['sort_no'],
                     'count': r['c']} for r in rows]
        auth.require(user, 'ADMIN')
        if method == 'POST':
            name = (self._body().get('name') or '').strip()
            if not name:
                raise InputError('分组名称不能为空')
            try:
                cur = conn.execute("INSERT INTO partner_group(name) VALUES(?)", (name,))
            except Exception:
                raise InputError(f'分组「{name}」已存在')
            return {'id': cur.lastrowid}
        if method == 'PUT' and len(parts) >= 2:
            d = self._body()
            name = (d.get('name') or '').strip()
            gid = parse_int(parts[1], '分组 ID')
            if not name:
                raise InputError('分组名称不能为空')
            conn.execute("UPDATE partner_group SET name=?, sort_no=? WHERE id=?",
                         (name, parse_int(d.get('sort_no'), '排序', 0, 0, 9999), gid))
            return {'ok': True}
        if method == 'DELETE' and len(parts) >= 2:
            gid = parse_int(parts[1], '分组 ID')
            conn.execute("UPDATE partner SET group_id=NULL WHERE group_id=?", (gid,))
            conn.execute("DELETE FROM partner_group WHERE id=?", (gid,))
            return {'ok': True}
        raise ApiError('不支持的操作', 405)

    # ---------- 银行流水导入
    def bank_import(self, conn, method, user):
        auth.require(user, 'ADMIN')
        if method != 'POST':
            raise ApiError('不支持的操作', 405)
        d = self._body()
        aid = parse_int(d.get('account_id'), '资金账户')
        import base64
        try:
            raw = base64.b64decode((d.get('data') or '').split(',')[-1], validate=True)
        except Exception:
            raise InputError('文件内容不合法')
        if not raw:
            raise InputError('文件为空')
        if len(raw) > MAX_BODY_BYTES * 8:
            raise InputError('文件过大（上限约 8MB）')
        if str(d.get('dry_run', '1')) == '1':
            return bank.preview(conn, aid, raw, d.get('filename', ''))
        res = bank.commit(conn, aid, raw, d.get('filename', ''),
                          force=str(d.get('force', '0')) == '1', user_name=user['name'],
                          user=user)
        db.log_op(conn, user['name'], 'BANK_IMPORT', 'IMPORT', None,
                  f"{d.get('filename', '')} 导入 {res['created']} 笔")
        return res

    # ---------- 税局发票导入
    def tax_import(self, conn, method, user):
        auth.require(user, 'ADMIN')
        if method != 'POST':
            raise ApiError('不支持的操作', 405)
        d = self._body()
        import base64
        try:
            raw = base64.b64decode((d.get('data') or '').split(',')[-1], validate=True)
        except Exception:
            raise InputError('文件内容不合法')
        if not raw:
            raise InputError('文件为空')
        if str(d.get('dry_run', '1')) == '1':
            return taxinv.preview(conn, raw, d.get('filename', ''))
        res = taxinv.commit(conn, raw, d.get('filename', ''), user_name=user['name'])
        db.log_op(conn, user['name'], 'TAX_INV_IMPORT', 'IMPORT', None,
                  f"{d.get('filename', '')} 导入 {res['created']} 张")
        return res

    # ---------- 导入批次（撤销）
    def import_batches(self, conn, method, parts, user):
        auth.require(user, 'CLERK')
        if method == 'GET':
            rows = conn.execute("SELECT * FROM import_log ORDER BY id DESC LIMIT 20").fetchall()
            return [dict(r) for r in rows]
        if method == 'POST' and len(parts) >= 3 and parts[2] == 'undo':
            auth.require(user, 'APPROVER')
            batch = parts[1]
            # 撤销逻辑统一由 exports 实现（BIZ-23）：不静默留残，也不删除批次记录；
            # 返回 deleted_txn/invoice/partner、kept、kept_detail、partial。
            res = exports.undo_import_batch(conn, batch, user_name=user['name'])
            db.log_op(conn, user['name'], 'IMPORT_UNDO', 'IMPORT', None,
                      f"撤销 {batch}：流水 {res['deleted_txn']} 笔、"
                      f"发票 {res['deleted_invoice']} 张、"
                      f"自动建单位 {res['deleted_partner']} 个，"
                      f"保留 {res['kept']} 项")
            return res
        raise ApiError('不支持的操作', 405)

    # ---------- 全局搜索
    def search(self, conn, method, parts, qs, user):
        auth.require(user, 'CLERK')
        if method != 'GET' or len(parts) != 1:
            raise ApiError('不支持的操作', 405)
        kw = (qs.get('q') or '').strip()[:64]
        limit = parse_int(qs.get('limit'), '条数', 20, 1, 50)
        empty = {'q': kw, 'docs': [], 'invoices': [], 'txns': []}
        if not kw:
            return empty
        like = f"%{kw.replace('%', '\\%').replace('_', '\\_')}%"
        docs = conn.execute(
            "SELECT d.id,d.doc_no,d.doc_date,d.settlement_no,d.amount_orig,d.doc_status,"
            " d.currency_code, p.name partner_name, c.decimal_places dp "
            "FROM ar_ap_doc d JOIN partner p ON p.id=d.partner_id "
            "JOIN currency c ON c.code=d.currency_code "
            "WHERE p.name LIKE ? ESCAPE '\\' OR d.doc_no LIKE ? ESCAPE '\\'"
            " OR d.settlement_no LIKE ? ESCAPE '\\' OR d.remark LIKE ? ESCAPE '\\'"
            " ORDER BY d.doc_date DESC,d.id DESC LIMIT ?",
            [like] * 4 + [limit]).fetchall()
        invoices = conn.execute(
            "SELECT i.id,i.invoice_no,i.invoice_date,i.settlement_no,i.amount_orig,i.status,"
            " i.currency_code, p.name partner_name, c.decimal_places dp "
            "FROM invoice i JOIN partner p ON p.id=i.partner_id "
            "JOIN currency c ON c.code=i.currency_code "
            "WHERE i.invoice_no LIKE ? ESCAPE '\\' OR i.settlement_no LIKE ? ESCAPE '\\'"
            " OR p.name LIKE ? ESCAPE '\\' OR i.remark LIKE ? ESCAPE '\\'"
            " ORDER BY i.invoice_date DESC,i.id DESC LIMIT ?",
            [like] * 4 + [limit]).fetchall()
        txns = conn.execute(
            "SELECT t.id,t.doc_no,t.txn_date,t.txn_type,t.amount_orig,t.currency_code,"
            " p.name partner_name, c.decimal_places dp "
            "FROM cash_txn t LEFT JOIN partner p ON p.id=t.partner_id "
            "JOIN currency c ON c.code=t.currency_code "
            "WHERE t.doc_no LIKE ? ESCAPE '\\' OR p.name LIKE ? ESCAPE '\\'"
            " OR t.remark LIKE ? ESCAPE '\\' OR t.payer_bank_account LIKE ? ESCAPE '\\'"
            " ORDER BY t.txn_date DESC,t.id DESC LIMIT ?",
            [like] * 4 + [limit]).fetchall()
        def money(rows, key='amount_orig'):
            out = []
            for r in rows:
                d = dict(r)
                d[key] = fmt_amount(d[key], d['dp'])
                out.append(d)
            return out
        return {'q': kw, 'docs': money(docs), 'invoices': money(invoices),
                'txns': money(txns)}

    # ---------- 应收应付
    def docs(self, conn, method, parts, qs, user):
        if method == 'GET' and len(parts) == 1:
            auth.require(user, 'CLERK')
            where = " WHERE 1=1"
            args = []
            if qs.get('direction'):
                where += " AND d.direction=?"
                args.append(qs['direction'])
            if qs.get('status'):
                where += " AND d.doc_status=?"
                args.append(qs['status'])
            if qs.get('partner_id'):
                where += " AND d.partner_id=?"
                args.append(parse_int(qs['partner_id'], '往来单位'))
            if qs.get('q'):
                kw = qs['q'].replace('\\', '\\\\').replace('%', '\\%').replace('_', '\\_')
                where += (" AND (p.name LIKE ? ESCAPE '\\' OR d.doc_no LIKE ? ESCAPE '\\'"
                          " OR d.settlement_no LIKE ? ESCAPE '\\' OR d.remark LIKE ? ESCAPE '\\')")
                args += [f"%{kw}%"] * 4
            if qs.get('settlement_no'):
                kw = qs['settlement_no'].replace('\\', '\\\\').replace('%', '\\%').replace('_', '\\_')
                where += " AND d.settlement_no LIKE ? ESCAPE '\\'"
                args.append(f"%{kw}%")
            if qs.get('open') == '1':
                where += " AND d.doc_status IN ('CONFIRMED','PARTIAL_SETTLED')"
            if qs.get('uninvoiced') == '1':
                where += (" AND d.invoiced_orig < d.amount_orig "
                          "AND d.doc_status IN ('CONFIRMED','PARTIAL_SETTLED','SETTLED')")
            if qs.get('pending') == '1':
                where += (" AND d.settled_orig > d.invoiced_orig "
                          "AND d.doc_status IN ('CONFIRMED','PARTIAL_SETTLED','SETTLED')")
            if qs.get('overdue') == '1':
                where += (" AND d.due_date < ? "
                          "AND d.doc_status IN ('CONFIRMED','PARTIAL_SETTLED')")
                args.append(today())
            where, args = _date_range(qs, 'd.doc_date', where, args)

            total = conn.execute(
                "SELECT COUNT(*) c FROM ar_ap_doc d JOIN partner p ON p.id=d.partner_id" + where,
                args).fetchone()['c']
            limit, offset = self._page(qs)
            rows = conn.execute(
                DOC_SQL + where + " ORDER BY d.doc_date DESC, d.id DESC LIMIT ? OFFSET ?",
                args + [limit, offset]).fetchall()
            self._set_header('X-Total-Count', str(total))

            counts = files.count_map(conn, 'DOC', [r['id'] for r in rows])
            out = []
            for r in rows:
                d = doc_dict(r)
                d['attach_count'] = counts.get(r['id'], 0)
                out.append(d)
            return out

        if method == 'GET' and len(parts) == 2 and parts[1] == 'duplicates':
            # 提交前疑似重复检测：同方向 + 同往来单位 + 同业务日期 + 同金额
            # 只做提示，不阻断创建；最终防重由幂等键 + 唯一索引兜底。
            auth.require(user, 'CLERK')
            direction = (qs.get('direction') or '').upper()
            if direction not in ('AR', 'AP'):
                raise InputError('单据方向非法')
            pid = parse_int(qs.get('partner_id'), '往来单位')
            ddate = parse_date(qs.get('doc_date'), '业务日期')
            amt = parse_amount(qs.get('amount_orig'), '金额')
            rows = conn.execute(
                "SELECT id,doc_no,doc_date,amount_orig,doc_status FROM ar_ap_doc "
                "WHERE direction=? AND partner_id=? AND doc_date=? AND amount_orig=? "
                "AND doc_status<>'VOID' ORDER BY id DESC LIMIT 5",
                (direction, pid, ddate, amt)).fetchall()
            return [{'id': r['id'], 'doc_no': r['doc_no'], 'doc_date': r['doc_date'],
                     'amount_orig': fmt_amount(r['amount_orig'], 2),
                     'doc_status': r['doc_status']} for r in rows]

        if method == 'GET' and len(parts) == 2:
            auth.require(user, 'CLERK')
            did = parse_int(parts[1], '单据 ID')
            row = conn.execute(DOC_SQL + " WHERE d.id=?", (did,)).fetchone()
            if not row:
                raise ApiError('单据不存在', 404)
            d = doc_dict(row)
            d['attach_count'] = files.count_map(conn, 'DOC', [did]).get(did, 0)
            return d

        if method == 'POST' and len(parts) == 1:
            auth.require(user, 'CLERK')
            d = self._body()
            key = normalize_idem_key(d.get('idempotency_key'))
            if key:
                hit = find_idem(conn, 'doc', key)
                if hit:                      # 同一份表单重复提交：返回原单据
                    return {'id': hit['id'], 'duplicate': True}
            try:
                did = create_doc(conn, d, user=user)
            except InputError as e:
                # 并发兜底：唯一索引拦下的同键请求，返回已创建的那张单据
                if key and 'idempotency_key' in str(e):
                    hit = find_idem(conn, 'doc', key)
                    if hit:
                        return {'id': hit['id'], 'duplicate': True}
                raise
            db.log_op(conn, user['name'], 'DOC_CREATE', 'DOC', did, _brief_doc(conn, did))
            if d.get('confirm'):
                auth.require(user, 'APPROVER')
                confirm_doc(conn, did, user=user)
                db.log_op(conn, user['name'], 'DOC_CONFIRM', 'DOC', did,
                          '保存并确认 ' + _brief_doc(conn, did))
            return {'id': did}

        # 单据侧智能推荐可关联发票（反向推荐，供「一条应收/应付 → 多张发票」）
        if method == 'GET' and len(parts) == 3 and parts[2] == 'recommend-invoices':
            auth.require(user, 'CLERK')
            return match.recommend_for_doc(conn, parse_int(parts[1], '单据 ID'),
                                           limit=qs.get('limit'))

        # 单据侧批量关联多张发票（原子提交，超额整批拒绝）
        if method == 'POST' and len(parts) == 3 and parts[2] == 'link-invoices':
            auth.require(user, 'CLERK')
            did = parse_int(parts[1], '单据 ID')
            d = self._body()
            items = d.get('items') or []
            if not isinstance(items, list) or not items:
                raise InputError('请选择要关联的发票')
            if len(items) > 100:
                raise InputError('单次最多关联 100 张发票')
            doc = conn.execute("SELECT * FROM ar_ap_doc WHERE id=?", (did,)).fetchone()
            if not doc:
                raise ApiError('单据不存在', 404)
            remain = doc['amount_orig'] - doc['invoiced_orig']
            total = 0
            for item in items:
                total += parse_amount(item.get('amount'), '关联金额')
            if total > remain + 1:
                raise InputError(f'合计关联金额超过单据可开票余额 {fmt_amount(remain, 2)}')
            conn.execute('SAVEPOINT doc_link_batch')
            try:
                for item in items:
                    link_invoice(conn, item.get('invoice_id'), did, item.get('amount'),
                                 user=user, method=d.get('method', 'RECOMMEND'),
                                 note=d.get('note'))
                conn.execute('RELEASE doc_link_batch')
            except Exception:
                conn.execute('ROLLBACK TO doc_link_batch')
                conn.execute('RELEASE doc_link_batch')
                raise
            db.log_op(conn, user['name'], 'INVOICE_LINK_BATCH', 'DOC', did,
                      f"单据关联 {len(items)} 张发票 合计 {fmt_amount(total, 2)}")
            return {'linked': len(items), 'amount': fmt_amount(total, 2)}

        if len(parts) >= 3:
            # 状态变更接口只接受 POST：GET/HEAD 一律 405。
            # 否则 SameSite=Lax 的会话 cookie 会随"顶层导航 GET"发出，
            # 审核员点一下链接就能被跨站确认/反审核/作废（SEC-01）。
            self._require_post(method)
            did = parse_int(parts[1], '单据 ID')
            action = parts[2]
            auth.require(user, 'APPROVER')
            if action == 'confirm':
                confirm_doc(conn, did, user=user)
                db.log_op(conn, user['name'], 'DOC_CONFIRM', 'DOC', did, _brief_doc(conn, did))
                return {'ok': True}
            if action == 'unconfirm':
                before = _brief_doc(conn, did)
                unconfirm_doc(conn, did)
                db.log_op(conn, user['name'], 'DOC_UNCONFIRM', 'DOC', did,
                          f'{before} → {_brief_doc(conn, did)}')
                return {'ok': True}
            if action == 'void':
                reason = self._body().get('reason', '')
                void_doc(conn, did, reason)
                db.log_op(conn, user['name'], 'DOC_VOID', 'DOC', did, reason)
                return {'ok': True}
            if action == 'close':
                reason = self._body().get('reason', '')
                close_doc(conn, did, reason)
                db.log_op(conn, user['name'], 'DOC_CLOSE', 'DOC', did, reason)
                return {'ok': True}
            if action == 'reopen':
                # 关闭单据的逆向操作由 services.reopen_doc 实现（biz 层提供）
                reason = self._body().get('reason', '')
                reopen = getattr(services, 'reopen_doc', None)
                if not callable(reopen):
                    raise ApiError('接口不存在', 404)
                if _accepts_kwarg(reopen, 'reason'):
                    state = reopen(conn, did, reason=reason)
                else:
                    state = reopen(conn, did, reason)
                db.log_op(conn, user['name'], 'DOC_REOPEN', 'DOC', did, reason)
                return {'ok': True, 'doc_status': state}

        if method == 'PUT' and len(parts) == 2:
            auth.require(user, 'CLERK')
            did = parse_int(parts[1], '单据 ID')
            before = _brief_doc(conn, did)
            update_doc(conn, did, self._body())
            db.log_op(conn, user['name'], 'DOC_UPDATE', 'DOC', did,
                      f'{before} → {_brief_doc(conn, did)}')
            return {'ok': True}

        raise ApiError('不支持的操作', 405)

    # ---------- 收付款
    def txns(self, conn, method, parts, qs, user):
        if method == 'GET' and len(parts) == 1:
            auth.require(user, 'CLERK')
            where = " WHERE 1=1"
            args = []
            if qs.get('type'):
                where += " AND t.txn_type=?"
                args.append(qs['type'])
            if qs.get('unalloc') == '1':
                where += (" AND t.amount_orig > t.allocated_orig"
                          " AND t.txn_type IN ('RECEIPT','PAYMENT')")
            if qs.get('partner_id'):
                where += " AND t.partner_id=?"
                args.append(parse_int(qs['partner_id'], '往来单位'))
            if qs.get('account_id'):
                where += " AND t.account_id=?"
                args.append(parse_int(qs['account_id'], '资金账户'))
            if qs.get('q'):
                kw = qs['q'].replace('\\', '\\\\').replace('%', '\\%').replace('_', '\\_')
                where += (" AND (t.doc_no LIKE ? ESCAPE '\\' OR p.name LIKE ? ESCAPE '\\'"
                          " OR t.remark LIKE ? ESCAPE '\\'"
                          " OR t.payer_bank_account LIKE ? ESCAPE '\\')")
                args += [f"%{kw}%"] * 4
            if qs.get('amount_min'):
                where += " AND t.amount_orig >= ?"
                args.append(parse_amount(qs['amount_min'], '最小金额', allow_negative=True))
            if qs.get('amount_max'):
                where += " AND t.amount_orig <= ?"
                args.append(parse_amount(qs['amount_max'], '最大金额', allow_negative=True))
            where, args = _date_range(qs, 't.txn_date', where, args)

            total = conn.execute(
                "SELECT COUNT(*) c FROM cash_txn t LEFT JOIN partner p ON p.id=t.partner_id"
                + where, args).fetchone()['c']
            limit, offset = self._page(qs)
            rows = conn.execute(
                TXN_SQL + where + " ORDER BY t.txn_date DESC, t.id DESC LIMIT ? OFFSET ?",
                args + [limit, offset]).fetchall()
            self._set_header('X-Total-Count', str(total))

            alloc_map = {}
            if rows:
                ids = [x['id'] for x in rows]
                marks = ','.join('?' * len(ids))
                for a in conn.execute(
                        f"SELECT a.*, d.doc_no, d.doc_date FROM allocation a "
                        f"JOIN ar_ap_doc d ON d.id=a.doc_id "
                        f"WHERE a.txn_id IN ({marks}) ORDER BY a.id", ids):
                    alloc_map.setdefault(a['txn_id'], []).append(a)
            counts = files.count_map(conn, 'TXN', [x['id'] for x in rows])

            out = []
            for x in rows:
                d = txn_dict(x)
                d['attach_count'] = counts.get(x['id'], 0)
                d['allocations'] = [{
                    'id': a['id'], 'doc_id': a['doc_id'], 'doc_no': a['doc_no'],
                    'doc_date': a['doc_date'], 'amount': fmt_amount(a['amount_orig'], d['dp']),
                    'fx_diff': fmt_amount(a['fx_diff_base'], 2)}
                    for a in alloc_map.get(x['id'], [])]
                out.append(d)
            return out

        if method == 'GET' and len(parts) == 2:
            auth.require(user, 'CLERK')
            tid = parse_int(parts[1], '流水 ID')
            row = conn.execute(TXN_SQL + " WHERE t.id=?", (tid,)).fetchone()
            if not row:
                raise ApiError('流水不存在', 404)
            d = txn_dict(row)
            d['attach_count'] = files.count_map(conn, 'TXN', [tid]).get(tid, 0)
            d['allocations'] = [{
                'id': a['id'], 'doc_id': a['doc_id'], 'doc_no': a['doc_no'],
                'doc_date': a['doc_date'], 'amount': fmt_amount(a['amount_orig'], d['dp']),
                'fx_diff': fmt_amount(a['fx_diff_base'], 2)}
                for a in conn.execute(
                    "SELECT a.*, doc.doc_no, doc.doc_date FROM allocation a "
                    "JOIN ar_ap_doc doc ON doc.id=a.doc_id "
                    "WHERE a.txn_id=? ORDER BY a.id", (tid,))]
            return d

        if method == 'POST' and len(parts) == 1:
            auth.require(user, 'CLERK')
            d = self._body()
            key = normalize_idem_key(d.get('idempotency_key'))
            if key:
                hit = find_idem(conn, 'txn', key)
                if hit:
                    return {'id': hit['id'], 'duplicate': True}
            try:
                tid = create_txn(
                    conn, d, user=user,
                    allow_cross_type=str(d.get('allow_cross_type', '0')) in ('1', 'true', 'True'))
            except InputError as e:
                if key and 'idempotency_key' in str(e):
                    hit = find_idem(conn, 'txn', key)
                    if hit:
                        return {'id': hit['id'], 'duplicate': True}
                raise
            db.log_op(conn, user['name'], 'TXN_CREATE', 'TXN', tid,
                      f"{d.get('txn_type')} {d.get('amount_orig')} "
                      f"{d.get('currency_code','')} {d.get('txn_date','')}"
                      + ('（跨类型往来）' if str(d.get('allow_cross_type', '0')) in ('1', 'true', 'True') else ''))
            return {'id': tid}

        if method == 'PUT' and len(parts) == 2:
            auth.require(user, 'CLERK')
            tid = parse_int(parts[1], '流水 ID')
            d = self._body()
            old = conn.execute("SELECT * FROM cash_txn WHERE id=?", (tid,)).fetchone()
            if not old:
                raise InputError('流水不存在')
            update_txn(conn, tid, d,
                       allow_cross_type=str(d.get('allow_cross_type', '0')) in ('1', 'true', 'True'))
            new = conn.execute("SELECT * FROM cash_txn WHERE id=?", (tid,)).fetchone()
            db.log_op(conn, user['name'], 'TXN_UPDATE', 'TXN', tid,
                      f"{old['doc_no']} {fmt_amount(old['amount_orig'], 4)} "
                      f"{old['txn_date']} → {fmt_amount(new['amount_orig'], 4)} {new['txn_date']}")
            return {'ok': True}

        if len(parts) >= 3:
            self._require_post(method)
            tid = parse_int(parts[1], '流水 ID')
            action = parts[2]
            if action == 'allocate':
                auth.require(user, 'CLERK')
                d = self._body()
                _allocate(conn, tid, d)
                db.log_op(conn, user['name'], 'TXN_ALLOCATE', 'TXN', tid,
                          f"核销到单据 {d.get('doc_id')} 金额 {d.get('amount')}")
                return {'ok': True}
            if action == 'void':
                auth.require(user, 'APPROVER')
                d = self._body()
                void_txn(conn, tid)
                reason = (d.get('reason') or '').strip()[:120]
                db.log_op(conn, user['name'], 'TXN_VOID', 'TXN', tid,
                          f"作废 {tid}" + (f"：{reason}" if reason else ''))
                return {'ok': True}
        raise ApiError('不支持的操作', 405)

    # ---------- 发票
    def invoices(self, conn, method, parts, qs, user):
        if method == 'GET' and len(parts) == 1:
            auth.require(user, 'CLERK')
            where = " WHERE 1=1"
            args = []
            if qs.get('type'):
                where += " AND i.invoice_type=?"
                args.append(qs['type'])
            if qs.get('q'):
                kw = qs['q'].replace('\\', '\\\\').replace('%', '\\%').replace('_', '\\_')
                where += (" AND (i.invoice_no LIKE ? ESCAPE '\\'"
                          " OR i.settlement_no LIKE ? ESCAPE '\\'"
                          " OR p.name LIKE ? ESCAPE '\\' OR i.remark LIKE ? ESCAPE '\\')")
                args += [f"%{kw}%"] * 4
            if qs.get('settlement_no'):
                kw = qs['settlement_no'].replace('\\', '\\\\').replace('%', '\\%').replace('_', '\\_')
                where += " AND i.settlement_no LIKE ? ESCAPE '\\'"
                args.append(f"%{kw}%")
            where, args = _date_range(qs, 'i.invoice_date', where, args)

            # v3.5.9：统计卡改由服务端按「筛选后」口径汇总，避免前端拿未过滤/单页数据求和
            if qs.get('stats') == '1':
                agg = conn.execute(
                    "SELECT i.invoice_type t, COUNT(*) c_all,"
                    " SUM(CASE WHEN i.status='VALID' THEN 1 ELSE 0 END) c,"
                    " COALESCE(SUM(CASE WHEN i.status='VALID' THEN i.amount_base ELSE 0 END),0) b,"
                    " COALESCE(SUM(CASE WHEN i.status='VALID' AND i.amount_orig>0 THEN"
                    "   ROUND((i.amount_orig-COALESCE(l.linked,0))*1.0*i.amount_base/i.amount_orig)"
                    "   ELSE 0 END),0) ub"
                    " FROM invoice i JOIN partner p ON p.id=i.partner_id"
                    " LEFT JOIN (SELECT invoice_id,SUM(amount_orig) linked FROM invoice_link"
                    "            GROUP BY invoice_id) l ON l.invoice_id=i.id"
                    + where + " GROUP BY i.invoice_type", args).fetchall()
                by = {r['t']: r for r in agg}
                out = {'OUTPUT': {'count': 0, 'count_all': 0, 'amount_base': '0.00',
                                  'unlinked_base': '0.00'},
                       'INPUT': {'count': 0, 'count_all': 0, 'amount_base': '0.00',
                                 'unlinked_base': '0.00'}}
                for t, r in by.items():
                    out[t] = {'count': r['c'], 'count_all': r['c_all'],
                              'amount_base': fmt_amount(r['b'], 2),
                              'unlinked_base': fmt_amount(r['ub'], 2)}
                return out

            total = conn.execute("SELECT COUNT(*) c FROM invoice i "
                                 "JOIN partner p ON p.id=i.partner_id" + where,
                                 args).fetchone()['c']
            limit, offset = self._page(qs)
            rows = conn.execute(
                INV_SQL + where + " ORDER BY i.invoice_date DESC, i.id DESC LIMIT ? OFFSET ?",
                args + [limit, offset]).fetchall()
            self._set_header('X-Total-Count', str(total))

            link_map = {}
            if rows:
                ids = [x['id'] for x in rows]
                marks = ','.join('?' * len(ids))
                for l in conn.execute(
                        f"SELECT l.*, doc.doc_no FROM invoice_link l "
                        f"JOIN ar_ap_doc doc ON doc.id=l.doc_id "
                        f"WHERE l.invoice_id IN ({marks})", ids):
                    link_map.setdefault(l['invoice_id'], []).append(l)
            counts = files.count_map(conn, 'INVOICE', [x['id'] for x in rows])

            out = []
            for x in rows:
                d = invoice_dict(x)
                d['attach_count'] = counts.get(x['id'], 0)
                d['links'] = [{'id': l['id'], 'doc_id': l['doc_id'], 'doc_no': l['doc_no'],
                               'amount': fmt_amount(l['amount_orig'], d['dp'])}
                              for l in link_map.get(x['id'], [])]
                out.append(d)
            return out

        # 关联变更历史：按发票号 / 单据号 / 操作人 / 时间查询（审计用）
        if method == 'GET' and len(parts) == 2 and parts[1] == 'link-history':
            auth.require(user, 'CLERK')
            sql = ("SELECT l.*, i.invoice_no, d.doc_no, p.name AS doc_partner "
                   "FROM invoice_link_log l JOIN invoice i ON i.id=l.invoice_id "
                   "JOIN ar_ap_doc d ON d.id=l.doc_id "
                   "LEFT JOIN partner p ON p.id=d.partner_id WHERE 1=1")
            args = []
            if qs.get('invoice_no'):
                sql += " AND i.invoice_no LIKE ?"; args.append(f"%{qs['invoice_no']}%")
            if qs.get('doc_no'):
                sql += " AND d.doc_no LIKE ?"; args.append(f"%{qs['doc_no']}%")
            if qs.get('user'):
                sql += " AND l.user_name=?"; args.append(qs['user'])
            if qs.get('action'):
                sql += " AND l.action=?"; args.append(qs['action'])
            if qs.get('from'):
                sql += " AND date(l.created_at)>=?"
                args.append(parse_date(qs['from'], '开始日期'))
            if qs.get('to'):
                sql += " AND date(l.created_at)<=?"
                args.append(parse_date(qs['to'], '结束日期'))
            limit = parse_int(qs.get('limit'), '条数', 100, 1, 500)
            sql += " ORDER BY l.id DESC LIMIT ?"; args.append(limit)
            out = []
            for r in conn.execute(sql, args):
                d = dict(r)
                d['amount_orig'] = fmt_amount(d['amount_orig'], 2)
                out.append(d)
            return out

        # 推荐规则配置：所有人可读，只有管理员可改
        if len(parts) == 2 and parts[1] == 'match-rules':
            if method == 'GET':
                auth.require(user, 'CLERK')
                return match.load_config(conn)
            if method == 'PUT':
                auth.require(user, 'ADMIN')
                conf = match.save_config(conn, self._body())
                db.log_op(conn, user['name'], 'MATCH_RULES_UPDATE', 'SYSTEM', None,
                          json.dumps(conf, ensure_ascii=False)[:800])
                return conf
            raise ApiError('不支持的操作', 405)

        if method == 'GET' and len(parts) == 2:
            auth.require(user, 'CLERK')
            iid = parse_int(parts[1], '发票 ID')
            row = conn.execute(INV_SQL + " WHERE i.id=?", (iid,)).fetchone()
            if not row:
                raise ApiError('发票不存在', 404)
            d = invoice_dict(row)
            d['attach_count'] = files.count_map(conn, 'INVOICE', [iid]).get(iid, 0)
            d['links'] = [{'id': l['id'], 'doc_id': l['doc_id'], 'doc_no': l['doc_no'],
                           'amount': fmt_amount(l['amount_orig'], d['dp']),
                           'created_at': l['created_at'],
                           'created_by': l['created_by'] if 'created_by' in l.keys() else None,
                           'method': (l['method'] if 'method' in l.keys() else 'MANUAL'),
                           'note': l['note'] if 'note' in l.keys() else None}
                          for l in conn.execute(
                              "SELECT l.*, doc.doc_no FROM invoice_link l "
                              "JOIN ar_ap_doc doc ON doc.id=l.doc_id "
                              "WHERE l.invoice_id=? ORDER BY l.id", (iid,))]
            return d

        if method == 'PUT' and len(parts) == 2:
            auth.require(user, 'CLERK')
            iid = parse_int(parts[1], '发票 ID')
            before = conn.execute(INV_SQL + " WHERE i.id=?", (iid,)).fetchone()
            if not before:
                raise ApiError('发票不存在', 404)
            d = self._body()
            update_invoice(conn, iid, d)
            after = conn.execute(INV_SQL + " WHERE i.id=?", (iid,)).fetchone()
            db.log_op(conn, user['name'], 'INVOICE_UPDATE', 'INVOICE', iid,
                      f"{before['invoice_no']} {fmt_amount(before['amount_orig'], 2)} "
                      f"{before['invoice_date']} → {after['invoice_no']} "
                      f"{fmt_amount(after['amount_orig'], 2)} {after['invoice_date']}")
            return {'ok': True}

        if method == 'POST' and len(parts) == 1:
            auth.require(user, 'CLERK')
            d = self._body()
            key = normalize_idem_key(d.get('idempotency_key'))
            if key:
                hit = find_idem(conn, 'invoice', key)
                if hit:
                    return {'id': hit['id'], 'duplicate': True}
            try:
                iid = create_invoice(conn, d)
            except InputError as e:
                if key and 'idempotency_key' in str(e):
                    hit = find_idem(conn, 'invoice', key)
                    if hit:
                        return {'id': hit['id'], 'duplicate': True}
                raise
            db.log_op(conn, user['name'], 'INVOICE_CREATE', 'INVOICE', iid,
                      f"{d.get('invoice_no','')} {d.get('amount_orig')} "
                      f"{d.get('currency_code','')} {d.get('invoice_date','')}")
            return {'id': iid}

        if len(parts) >= 3:
            iid = parse_int(parts[1], '发票 ID')
            action = parts[2]

            # 推荐：只读，返回候选 + 匹配字段 + 得分 + 理由，不自动关联
            if method == 'GET' and action == 'recommend' and len(parts) == 3:
                auth.require(user, 'CLERK')
                return match.recommend_for_invoice(
                    conn, iid,
                    limit=qs.get('limit'),
                    include_unlinked=str(qs.get('include_unlinked', '0')) in ('1', 'true'))

            # 关联列表（含操作人、方式、时间），供解除前核对
            if method == 'GET' and action == 'links' and len(parts) == 3:
                auth.require(user, 'CLERK')
                inv = conn.execute("SELECT currency_code FROM invoice WHERE id=?",
                                   (iid,)).fetchone()
                if not inv:
                    raise ApiError('发票不存在', 404)
                dp = conn.execute("SELECT decimal_places dp FROM currency WHERE code=?",
                                  (inv['currency_code'],)).fetchone()['dp']
                return [{'id': l['id'], 'doc_id': l['doc_id'], 'doc_no': l['doc_no'],
                         'amount': fmt_amount(l['amount_orig'], dp),
                         'created_at': l['created_at'],
                         'created_by': l['created_by'] if 'created_by' in l.keys() else None,
                         'method': l['method'] if 'method' in l.keys() else 'MANUAL',
                         'note': l['note'] if 'note' in l.keys() else None}
                        for l in conn.execute(
                            "SELECT l.*, doc.doc_no FROM invoice_link l "
                            "JOIN ar_ap_doc doc ON doc.id=l.doc_id "
                            "WHERE l.invoice_id=? ORDER BY l.id", (iid,))]

            # 解除关联：仅管理员，必须填原因，留痕且不自动重建
            if method == 'DELETE' and action == 'links' and len(parts) == 4:
                auth.require(user, 'ADMIN')
                lid = parse_int(parts[3], '关联 ID')
                d = self._body()
                res = unlink_invoice(conn, iid, lid, d.get('reason'), user=user)
                db.log_op(conn, user['name'], 'INVOICE_UNLINK', 'INVOICE', iid,
                          f"解除关联 单据 {res['doc_no']} 金额 {res['amount_orig']} "
                          f"原因：{res['reason']}")
                return res

            self._require_post(method)
            if action == 'void':
                auth.require(user, 'APPROVER')
                void_invoice(conn, iid)
                db.log_op(conn, user['name'], 'INVOICE_VOID', 'INVOICE', iid)
                return {'ok': True}

            if action == 'link':
                auth.require(user, 'CLERK')
                d = self._body()
                link_invoice(conn, iid, d['doc_id'], d.get('amount'), user=user,
                             method=d.get('method', 'MANUAL'), note=d.get('note'))
                db.log_op(conn, user['name'], 'INVOICE_LINK', 'INVOICE', iid,
                          f"关联单据 {d['doc_id']} 金额 {d.get('amount')} "
                          f"方式 {d.get('method', 'MANUAL')}")
                return {'ok': True}

            if action == 'link-batch':
                auth.require(user, 'CLERK')
                d = self._body()
                items = d.get('items') or []
                if not isinstance(items, list) or not items:
                    raise InputError('请选择要关联的单据')
                if len(items) > 100:
                    raise InputError('单次最多关联 100 张单据')
                inv = conn.execute("SELECT * FROM invoice WHERE id=?", (iid,)).fetchone()
                if not inv:
                    raise ApiError('发票不存在', 404)
                linked = conn.execute(
                    "SELECT COALESCE(SUM(amount_orig),0) a FROM invoice_link WHERE invoice_id=?",
                    (iid,)).fetchone()['a']
                remain = inv['amount_orig'] - linked
                total = 0
                for item in items:
                    total += parse_amount(item.get('amount'), '关联金额')
                if total > remain + 1:
                    raise InputError(f'合计关联金额超过发票可关联余额 '
                                     f'{fmt_amount(remain, 2)}')
                conn.execute('SAVEPOINT link_batch')
                try:
                    for item in items:
                        link_invoice(conn, iid, item.get('doc_id'), item.get('amount'),
                                     user=user, method=d.get('method', 'RECOMMEND'),
                                     note=d.get('note'))
                    conn.execute('RELEASE link_batch')
                except Exception:
                    conn.execute('ROLLBACK TO link_batch')
                    conn.execute('RELEASE link_batch')
                    raise
                db.log_op(conn, user['name'], 'INVOICE_LINK_BATCH', 'INVOICE', iid,
                          f"关联 {len(items)} 张单据 合计 {fmt_amount(total, 2)} "
                          f"方式 {d.get('method', 'RECOMMEND')}")
                return {'linked': len(items), 'amount': fmt_amount(total, 2)}
        raise ApiError('不支持的操作', 405)

    # ---------- 附件
    def attachments(self, conn, method, parts, qs, user):
        auth.require(user, 'CLERK')
        if method == 'GET' and len(parts) == 1:
            return files.list_for(conn, qs.get('biz_type'), parse_int(qs.get('biz_id'), 'ID'))
        if method == 'GET' and len(parts) >= 3 and parts[2] == 'file':
            row = files.get_by_uuid(conn, parts[1])
            if not row:
                raise ApiError('附件不存在', 404)
            # 仅凭 uuid 就能取文件，等于把随机串当访问凭证。要求下载链接里
            # 的业务对象与附件记录一致，且该对象真实存在，堵住 uuid 枚举。
            biz = (qs.get('biz') or '').strip()
            expect = f"{row['biz_type']}-{row['biz_id']}"
            if biz != expect:
                raise ApiError('附件归属校验失败', 403)
            btype, _, bid = biz.rpartition('-')
            try:
                files._check_biz(conn, btype, int(bid))
            except (ValueError, InputError):
                raise ApiError('附件关联的业务对象不存在', 404)
            path = files.abs_path(row)
            if not os.path.isfile(path):
                raise ApiError('附件文件已丢失', 404)
            with open(path, 'rb') as f:
                data = f.read()
            from urllib.parse import quote
            return Download(data, row['filename'], row['mime'] or 'application/octet-stream')
        if method == 'POST':
            d = self._body()
            aid = files.save(conn, d.get('biz_type'), parse_int(d.get('biz_id'), 'ID'),
                             d.get('filename'), d.get('data'), user_name=user['name'],
                             hooks=self)
            return {'id': aid}
        if method == 'DELETE' and len(parts) >= 2:
            auth.require(user, 'APPROVER')
            aid = parse_int(parts[1], '附件 ID')
            row = files.get(conn, aid)
            files.delete(conn, aid, hooks=self)
            db.log_op(conn, user['name'], 'ATTACH_DEL', 'ATTACHMENT', aid,
                      row['filename'] if row else '')
            return {'ok': True}
        raise ApiError('不支持的操作', 405)

    # ---------- 提醒
    def reminders_api(self, conn, method, parts, user):
        auth.require(user, 'CLERK')
        if method == 'GET':
            data = reminders.collect(conn)
            data['settings'] = reminders.settings(conn) if auth.RANK[user['role']] >= 3 else None
            data['log'] = [{'kind': r['kind'], 'target': r['target'], 'sent_at': r['sent_at'],
                            'result': r['result'], 'detail': r['detail']}
                           for r in conn.execute(
                               "SELECT * FROM reminder_log ORDER BY id DESC LIMIT 10")]
            return data
        if method == 'POST' and parts[1:2] == ['send']:
            auth.require(user, 'ADMIN')
            return reminders.dispatch(conn, force=True)
        raise ApiError('不支持的操作', 405)

    # ---------- 导入导出
    def import_api(self, conn, method, parts, qs, user):
        kind = qs.get('kind', 'docs')

        # 模板下载：只读，不含业务数据；bank/tax 模板也走这个入口
        if method == 'GET' and parts[1:2] == ['template']:
            auth.require(user, 'CLERK')
            data, name = exports.template(kind)
            return Download(data, name)

        if kind not in bulk_import.KINDS:
            raise InputError('不支持的导入类型')

        # 批次列表：录入员只看自己的批次
        if method == 'GET' and len(parts) == 2 and parts[1] == 'batches':
            auth.require(user, 'CLERK')
            return bulk_import.list_batches(conn, qs, user)

        # 批次详情 / 逐行回执
        if method == 'GET' and len(parts) == 2:
            auth.require(user, 'CLERK')
            data = bulk_import.detail(conn, parts[1])
            if (user['role'] == 'CLERK' and data['user_name']
                    and data['user_name'] != user['name']):
                raise ApiError('无权查看他人的导入批次', 403)
            return data

        # 提交选中的行（幂等：同一批次 + 同一 idempotency_key 直接返回已有回执）
        if method == 'POST' and len(parts) >= 3 and parts[2] == 'commit':
            batch = bulk_import.detail(conn, parts[1])
            auth.require(user, bulk_import.required_role(conn, batch['kind']))
            if (user['role'] == 'CLERK' and batch['user_name']
                    and batch['user_name'] != user['name']):
                raise ApiError('无权操作他人的导入批次', 403)
            d = self._body()
            rows = d.get('rows') or d.get('row_nos') or []
            if not isinstance(rows, list):
                raise InputError('rows 需为行号数组')
            res = bulk_import.commit(
                conn, parts[1], rows,
                allow_duplicate=str(d.get('allow_duplicate', '0')) in ('1', 'true', 'True'),
                dup_reason=str(d.get('dup_reason') or ''),
                idem_key=normalize_idem_key(d.get('idempotency_key')),
                user_name=user['name'], user=user)
            return res

        # 旧接口：整文件直接导入（保留兼容），新前端走 preview + commit
        if method == 'POST' and len(parts) == 1:
            auth.require(user, bulk_import.required_role(conn, kind))
            d = self._body()
            mode = str(d.get('mode') or '').lower()
            import base64
            try:
                raw = base64.b64decode(d.get('data') or '', validate=True)
            except Exception:
                raise InputError('文件内容不合法')
            auto = str(d.get('auto_create', '1')) != '0'
            confirm = str(d.get('confirm', '0')) == '1'
            if mode in ('preview', 'batch'):
                batch = bulk_import.preview(
                    conn, kind, raw, d.get('filename', ''),
                    {'auto_create': auto, 'confirm': confirm}, user['name'])
                db.log_op(conn, user['name'], 'IMPORT_PREVIEW', 'IMPORT', None,
                          f"{batch['batch_no']} {batch['total_rows']} 行")
                return batch
            if kind == 'docs':
                res = exports.import_docs(conn, raw, d.get('filename', ''), auto, confirm,
                                          user=user)
                db.log_op(conn, user['name'], 'IMPORT', 'DOC', None,
                          f"直接导入 {res.get('created', 0)} 行 {d.get('filename', '')}")
                return res
            res = exports.import_txns(conn, raw, d.get('filename', ''), auto, user=user)
            db.log_op(conn, user['name'], 'IMPORT', 'TXN', None,
                      f"直接导入 {res.get('created', 0)} 行 {d.get('filename', '')}")
            return res
        raise ApiError('不支持的操作', 405)

    def export_api(self, conn, method, parts, qs, user):
        auth.require(user, 'CLERK')
        if len(parts) >= 2 and parts[1] == 'report':
            start, end = self._range(qs)
            fin = reports.financial(conn, qs.get('kind', 'pnl'), start, end)
            fmt = (qs.get('format') or 'xlsx').lower()
            if fmt not in ('xlsx', 'csv'):
                raise InputError('仅支持 xlsx / csv 格式')
            data, name = exports.report_file(fin, fmt)
            db.log_op(conn, user['name'], 'EXPORT', 'REPORT', None,
                      f"{fin.get('kind')} {start}~{end} {fmt}")
            mime = ('text/csv; charset=utf-8' if fmt == 'csv' else
                    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
            return Download(data, name, mime)
        if len(parts) >= 2 and parts[1] == 'report-bundle':
            start, end = self._range(qs)
            data, name = exports.bundle(conn, start, end)
            db.log_op(conn, user['name'], 'EXPORT', 'REPORT', None,
                      f'bundle {start}~{end}')
            return Download(data, name)
        if len(parts) >= 2 and parts[1] == 'statement':
            partner_id = parse_int(qs.get('partner_id'), '往来单位')
            direction = 'AP' if str(qs.get('direction', 'AR')).upper() == 'AP' else 'AR'
            start = parse_date(qs.get('from'), '开始日期', allow_empty=True) or '2000-01-01'
            end = parse_date(qs.get('to'), '结束日期', allow_empty=True) or today()
            filters = {'partner_id': partner_id, 'direction': direction,
                       'from': start, 'to': end}
            batch_no = exports.new_batch_no('STMT')
            try:
                data, name, meta = exports.statement_detail(
                    conn, partner_id, direction, start, end,
                    batch_no=batch_no, user_name=user['name'])
            except Exception as e:                       # 失败也要留批次痕迹
                exports.record_batch(conn, batch_no, 'STATEMENT', user['name'],
                                     filters, 0, 0, 'FAILED', str(e)[:300])
                raise
            fname, size = exports.save_batch_file(batch_no, data, name)
            exports.record_batch(conn, batch_no, 'STATEMENT', user['name'], filters,
                                 meta['row_count'], meta['total_base'], 'DONE',
                                 None, fname, size)
            db.log_op(conn, user['name'], 'EXPORT', 'STATEMENT', None,
                      f"{batch_no} partner={partner_id} {direction} "
                      f"{meta['row_count']} 行 合计 {fmt_amount(meta['total_base'], 2)}")
            return Download(data, name)
        fmt = (qs.get('format') or 'xlsx').lower()
        if fmt not in ('xlsx', 'csv'):
            raise InputError('仅支持 xlsx / csv 格式')
        filters = {
            'from': parse_date(qs.get('from'), '开始日期', allow_empty=True),
            'to': parse_date(qs.get('to'), '结束日期', allow_empty=True),
            'status': (qs.get('status') or '').strip(),
            'type': (qs.get('type') or '').strip(),
            'q': (qs.get('q') or '').strip(),
            'partner_id': parse_int(qs.get('partner_id'), '往来单位') if qs.get('partner_id') else None,
            'account_id': parse_int(qs.get('account_id'), '资金账户') if qs.get('account_id') else None,
        }
        data, name = exports.ledger(conn, qs.get('kind', 'AR'), fmt, filters)
        db.log_op(conn, user['name'], 'EXPORT', 'LEDGER', None,
                  f"{qs.get('kind', 'AR')} {fmt} {filters}")
        mime = ('text/csv; charset=utf-8' if fmt == 'csv' else
                'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
        return Download(data, name, mime)

    # ---------- 导出批次（记录 / 明细 / 文件）
    def export_batches(self, conn, method, parts, qs, user):
        auth.require(user, 'CLERK')
        if method == 'GET' and len(parts) == 1:
            where, args = " WHERE 1=1", []
            if qs.get('kind'):
                where += " AND kind=?"; args.append(qs['kind'])
            if qs.get('q'):
                kw = f"%{qs['q'].strip()}%"
                where += " AND (batch_no LIKE ? OR user_name LIKE ?)"; args += [kw, kw]
            if qs.get('from'):
                where += " AND date(created_at)>=?"; args.append(parse_date(qs['from'], '开始日期'))
            if qs.get('to'):
                where += " AND date(created_at)<=?"; args.append(parse_date(qs['to'], '结束日期'))
            # 普通录入员只看自己的导出；管理员/审核员看全部
            if auth.RANK.get(user['role'], 0) < auth.RANK['APPROVER']:
                where += " AND user_name=?"; args.append(user['name'])
            limit = parse_int(qs.get('limit'), '条数', 50, 1, 200)
            rows = conn.execute(
                "SELECT batch_no,kind,user_name,created_at,filters,row_count,total_amount,"
                "status,error,file_name,file_size FROM export_batch" + where +
                " ORDER BY id DESC LIMIT ?", args + [limit]).fetchall()
            out = []
            for r in rows:
                d = dict(r)
                try:
                    d['filters'] = json.loads(d['filters'] or '{}')
                except ValueError:
                    d['filters'] = {}
                d['total_amount'] = fmt_amount(d['total_amount'], 2)
                out.append(d)
            return out
        if method == 'GET' and len(parts) >= 2:
            no = parts[1]
            row = conn.execute("SELECT * FROM export_batch WHERE batch_no=?", (no,)).fetchone()
            if not row:
                raise ApiError('导出批次不存在', 404)
            if (auth.RANK.get(user['role'], 0) < auth.RANK['APPROVER']
                    and row['user_name'] != user['name']):
                raise ApiError('无权查看他人的导出记录', 403)
            if len(parts) >= 3 and parts[2] == 'file':
                path = exports.batch_file_path(conn, no)
                if not path or not os.path.exists(path):
                    raise ApiError('导出文件不存在或已清理', 404)
                with open(path, 'rb') as f:
                    data = f.read()
                return Download(data, row['file_name'] or f'{no}.xlsx')
            meta = dict(row)
            try:
                meta['filters'] = json.loads(meta['filters'] or '{}')
            except ValueError:
                meta['filters'] = {}
            meta['total_amount'] = fmt_amount(meta['total_amount'], 2)
            rows = []
            if row['kind'] == 'STATEMENT' and meta['filters'].get('partner_id'):
                f = meta['filters']
                try:
                    _d, _n, m = exports.statement_detail(
                        conn, f['partner_id'], f.get('direction', 'AR'),
                        f.get('from'), f.get('to'))
                    rows = m['rows']
                except Exception as e:                   # 源数据变化时不让整页 500
                    meta['detail_error'] = str(e)[:200]
            return {'batch': meta, 'rows': rows}
        raise ApiError('不支持的操作', 405)

    # ---------- 报表
    def report(self, conn, name, qs):
        if name == 'summary':
            return reports.summary(conn)
        if name == 'cashflow':
            return reports.cashflow(conn, parse_int(qs.get('months'), '月份数', 12, 1, 60))
        if name == 'aging':
            return reports.aging(conn, qs.get('direction', 'AR'))
        if name == 'quadrant':
            return reports.quadrant(conn)
        if name == 'currency':
            return reports.currency(conn)
        if name == 'pnl':
            start = parse_date(qs.get('from') or today()[:4] + '-01-01', '开始日期')
            end = parse_date(qs.get('to') or today(), '结束日期')
            if start > end:
                raise InputError('开始日期不能晚于结束日期')
            return reports.pnl(conn, start, end)
        if name == 'financial':
            start, end = self._range(qs)
            return reports.financial(conn, qs.get('kind', 'pnl'), start, end)
        if name == 'analysis':
            start, end = self._range(qs)
            return reports.analysis(conn, start, end)
        raise ApiError('报表不存在', 404)

    # ---------- 初始化数据
    def bootstrap(self, conn, user):
        bc = base_currency(conn)
        cur = conn.execute("SELECT * FROM currency WHERE code=?", (bc,)).fetchone()
        required = auth.parse_roles(cfg(conn, 'require_2fa_roles', ''))
        lg = getattr(self, '_ledger', None) or {}
        ledger_code = lg.get('code') or 'main'
        base = {
            'config': {'base_currency': bc, 'company_name': cfg(conn, 'company_name'),
                       'operator': user['name'] if user else cfg(conn, 'operator'),
                       'base_symbol': cur['symbol'] if cur else '¥', 'today': today()},
            'company': company_info(conn),
            'ledger': {'code': ledger_code, 'name': lg.get('name') or '主账套',
                       'single': db.SINGLE_MODE,
                       'control_code': _control_ledger_code(),
                       'can_manage': (auth.RANK.get(user['role'], 0) >= auth.RANK['ADMIN']
                                      and ledger_code == _control_ledger_code())},
            'me': auth.public_user(user, required),
        }
        if auth.must_setup_totp(user, required):
            # 2FA 未完成前只返回最小信息，避免主数据旁路
            return {**base, 'currencies': [], 'partners': [], 'groups': [],
                    'accounts': [], 'categories': [], 'rates': []}
        # 待审核删除的单位/账户不出现在下拉里：即便后端已冻结，也不该让用户选了才报错
        frozen_p = _pending_delete_ids(conn, 'partner')
        frozen_a = _pending_delete_ids(conn, 'account')
        return {
            **base,
            'currencies': [dict(x) for x in conn.execute(
                "SELECT * FROM currency WHERE is_active=1 ORDER BY is_base DESC, code")],
            'partners': [dict(x) for x in conn.execute(
                "SELECT * FROM partner WHERE is_active=1 ORDER BY id")
                if x['id'] not in frozen_p],
            'groups': [dict(x) for x in conn.execute(
                "SELECT * FROM partner_group ORDER BY sort_no, id")],
            'accounts': [dict(x) for x in conn.execute(
                "SELECT * FROM account WHERE is_active=1 ORDER BY id")
                if x['id'] not in frozen_a],
            'categories': [dict(x) for x in conn.execute(
                "SELECT * FROM category WHERE is_active=1 "
                "ORDER BY CASE direction WHEN 'IN' THEN 0 WHEN 'OUT' THEN 1 ELSE 2 END, sort_no, id")],
            'rates': [{'currency_code': x['currency_code'], 'rate_date': x['rate_date'],
                       'rate': fmt_rate(x['rate'])} for x in conn.execute(
                "SELECT * FROM exchange_rate ORDER BY rate_date DESC, currency_code")],
        }


def _daily_maintenance(conn):
    """每日一次的维护：自动备份 + 清理 730 天前的 op_log。

    purge_oplog 由数据层提供；未就绪时用 getattr 容错跳过，不影响备份/提醒。
    """
    if not backup.should_run_daily(conn):
        return
    backup.run(conn, reason='auto', user_name='system')
    backup.mark_ran(conn)
    purge = getattr(db, 'purge_oplog', None)
    if callable(purge):
        try:
            purge(conn, 730)
        except Exception:
            log_error('purge_oplog\n' + traceback.format_exc())


# worker 对"账套库缺失"只告警一次，避免每 10 分钟刷一次 error.log
_WORKER_MISSING_LOGGED = set()


def _worker_targets():
    """worker 要巡检的账套库路径。

    只挑 control.db 中 exists=1 的账套：已登记但库文件被删的账套绝不能交给
    connect()，否则 sqlite 会创建一个 0 字节空库，下次启动 init_db 还会把它
    初始化成"全新空账套"，用 401 掩盖真正的数据丢失。
    """
    if db.SINGLE_MODE:
        return [None]
    return [x['path'] for x in control.list_ledgers() if x.get('exists')]


def _worker_log_missing(key):
    if key in _WORKER_MISSING_LOGGED:
        return
    _WORKER_MISSING_LOGGED.add(key)
    log_error(f'reminder worker: 账套数据文件缺失，已跳过（请从备份恢复）: {key}')


def reminder_worker():
    while True:
        try:
            for path in _worker_targets():
                db.set_current(path)
                key = path or 'default'
                try:
                    # 再核一次：exists 与真正连接之间可能被删/被移走
                    if path and _ledger_file_missing(path):
                        _worker_log_missing(key)
                        continue
                    try:
                        conn = _connect_ledger() if path else \
                            (connect(create_missing=False)
                             if _accepts_kwarg(connect, 'create_missing') else connect())
                    except FileNotFoundError:
                        _worker_log_missing(key)
                        continue
                    _WORKER_MISSING_LOGGED.discard(key)
                    try:
                        _daily_maintenance(conn)
                        if reminders.should_run_now(conn):
                            reminders.dispatch(conn)
                    finally:
                        conn.close()
                except Exception:
                    # 单个账套出错不能拖垮其他账套的定时任务
                    log_error(f'reminder worker [{path or "default"}]\n'
                              + traceback.format_exc())
                finally:
                    db.set_current(None)
        except Exception:
            log_error('reminder worker\n' + traceback.format_exc())
        time.sleep(600)


def _arg(name, default=None, argv=None):
    """读取 `--name value` 或 `--name=value`；缺省返回 default。"""
    argv = argv if argv is not None else sys.argv
    for i, a in enumerate(argv):
        if a == name and i + 1 < len(argv):
            return argv[i + 1]
        if a.startswith(name + '='):
            return a.split('=', 1)[1]
    return default


def _args_all(name, argv=None):
    """收集可重复参数，如多次 `--allowed-host a --allowed-host b`。"""
    argv = argv if argv is not None else sys.argv
    out = []
    for i, a in enumerate(argv):
        if a == name and i + 1 < len(argv):
            out.append(argv[i + 1])
        elif a.startswith(name + '='):
            out.append(a.split('=', 1)[1])
    return out


def _flag(name):
    return name in sys.argv


def _split_hosts(*values):
    out = set()
    for v in values:
        for part in str(v or '').replace(';', ',').split(','):
            part = part.strip().lower()
            if part:
                out.add(part)
    return out


def _apply_data_dir(path):
    """把库、附件、日志、备份统一切到指定目录（容器挂卷 / 权限分离用）。"""
    global ERROR_LOG
    path = os.path.abspath(os.path.expanduser(path))
    os.makedirs(path, exist_ok=True)
    db.set_data_root(path)
    ERROR_LOG = os.path.join(path, 'error.log')


def _external_hosts():
    """白名单里除本机/网卡地址之外的条目，即真正对外暴露的域名或公网 IP。"""
    local = local_addresses() | {'127.0.0.1', 'localhost', '::1', '0.0.0.0', '::'}
    return {h for h in ALLOWED_HOSTS if h not in local}


def _startup_checks(conn, demo, cert, key):
    """启动自检：把"上云之后才发现"的配置问题直接写进启动日志。"""
    warns = []
    if demo:
        n = conn.execute("SELECT COUNT(*) c FROM ar_ap_doc").fetchone()['c']
        if n:
            warns.append(f'库中含 {n} 张演示单据。生产请用 --no-demo 重建空库，'
                         f'或在系统里逐张作废后再开账')
    # 只在"确实对外提供服务"时才唠叨 2FA / 对外域名，纯本机自用不必打扰
    exposed = TRUST_PROXY or BIND_HOST not in ('127.0.0.1', 'localhost', '::1')
    if exposed:
        roles = auth.parse_roles(db.cfg(conn, 'require_2fa_roles', ''))
        if 'ADMIN' not in roles:
            warns.append('未强制管理员双因素：对外暴露前请在「安全设置」勾选 ADMIN 强制 2FA')
        if not backup._backup_password(conn):
            warns.append('未设置备份口令：每日备份是明文 zip，拿到备份文件即可读全部账目。'
                         '请在「系统设置 → 数据备份」设置，或用环境变量 BOOKS_BACKUP_PASSWORD')
        pub = (db.cfg(conn, 'public_base_url', '') or '').strip()
        if not pub or '127.0.0.1' in pub or 'localhost' in pub:
            warns.append('public_base_url 仍指向本机：密码找回链接会拼错，'
                         '请在「系统设置」改成对外域名（如 https://books.example.com）')
    if BIND_HOST not in ('127.0.0.1', 'localhost', '::1'):
        if not (cert and key):
            warns.append('未启用 TLS：若前面没有 HTTPS 反向代理，密码与 Cookie 会明文传输')
        if not TRUST_PROXY:
            warns.append('未声明 --trust-proxy：反代后所有请求的来源 IP 都会被记成 127.0.0.1，'
                         '登录限流与审计日志失效')
        if not _external_hosts():
            warns.append('未配置对外域名：用域名或公网 IP 访问会返回 403「非法 Host」，'
                         '请加 --allowed-host 你的域名')
    row = conn.execute("SELECT must_change_pwd FROM app_user WHERE login='admin'").fetchone()
    if row and row['must_change_pwd']:
        warns.append('admin 仍是初始密码：首次登录会强制改密，请尽快完成')
    n_totp = conn.execute(
        "SELECT COUNT(*) c FROM app_user WHERE totp_enabled=1").fetchone()['c']
    # 按真实能力给出提示：装了 cryptography 就是加密存储，不再谎称"明文存库"
    if auth.totp_crypto_mode() == 'plain':
        allow_plain = (os.environ.get('BOOKS_ALLOW_PLAIN_TOTP') or '').strip().lower() \
            in ('1', 'true', 'yes', 'on')
        if exposed and not allow_plain:
            # 生产不能带着"双因素密钥明文存库"上线：宁可起不来，也不要静默降级
            raise SystemExit(
                '\n[致命] 当前对外提供服务，但未安装 cryptography。\n'
                '  后果：TOTP 密钥会以明文（plain:）存库，等于双因素形同失效；\n'
                '        备份加密也会不可用。\n'
                '  修复：pip install cryptography  然后重启\n'
                '  如确实只是本机/内网试用，可显式设 BOOKS_ALLOW_PLAIN_TOTP=1 接受该风险。\n')
        if n_totp:
            warns.append('未安装 cryptography：现有 TOTP 密钥无法解密，2FA 登录会全部失败，'
                         '请 pip install cryptography 或 python admin_tool.py reset-2fa 重置')
        warns.append('未安装 cryptography：TOTP 密钥以明文（plain:）存库，'
                     '已按 BOOKS_ALLOW_PLAIN_TOTP 显式接受该风险')
    elif n_totp:
        try:
            src = auth.totp_key_source()
            if src == 'file':
                warns.append('TOTP 密钥加密密钥来自数据目录 .totp_key：请单独备份/保管，'
                             '不要随数据库与备份一起分发；丢失后只能 admin_tool.py reset-2fa')
        except Exception as e:
            warns.append(f'TOTP 密钥加载失败（2FA 将无法验证）：{e}')
    return warns


def _has_any_ledger_db():
    """首次启动判定：不创建目录，只检查是否已有账套库。"""
    if db.SINGLE_MODE:
        return os.path.exists(db.current_path())
    base = os.path.join(db.DATA_ROOT, 'ledgers')
    if not os.path.isdir(base):
        return False
    for name in os.listdir(base):
        if os.path.exists(os.path.join(base, name, 'books.db')):
            return True
    return False


def main():
    global BIND_HOST, TRUST_PROXY
    port = int(_arg('--port', os.environ.get('BOOKS_PORT', 8080)))
    BIND_HOST = _arg('--host', os.environ.get('BOOKS_HOST', '127.0.0.1'))
    cert = _arg('--cert', os.environ.get('BOOKS_CERT'))
    key = _arg('--key', os.environ.get('BOOKS_KEY'))
    data_dir = _arg('--data-dir', os.environ.get('BOOKS_DATA_DIR'))
    no_demo = _flag('--no-demo') or \
        os.environ.get('BOOKS_DEMO', '').strip().lower() in ('0', 'false', 'no', 'off')
    TRUST_PROXY = _flag('--trust-proxy') or \
        os.environ.get('BOOKS_TRUST_PROXY', '').strip().lower() in ('1', 'true', 'yes', 'on')

    if data_dir:
        _apply_data_dir(data_dir)

    # v3.6：首次初始化 + 非本机监听 + 未设初始口令时拒绝启动。
    # 已有账套不阻断（升级兼容）；本机试用保留 admin123，但明确告警。
    exposed = BIND_HOST not in ('127.0.0.1', 'localhost', '::1')
    admin_env = (os.environ.get('BOOKS_ADMIN_PASSWORD') or '').strip()
    if not _has_any_ledger_db() and not admin_env:
        if exposed:
            print('拒绝启动：首次初始化且监听非本机地址，必须设置 BOOKS_ADMIN_PASSWORD。')
            print('生成示例：python -c "import secrets,string;'
                  'print(\'\'.join(secrets.choice(string.ascii_letters+string.digits) for _ in range(16)))"')
            raise SystemExit(2)
        print('  [WARN] 本机首次启动未设置 BOOKS_ADMIN_PASSWORD，'
              '将使用 admin/admin123 并强制首次登录改密；生产请设置强口令。')

    ALLOWED_HOSTS.add(BIND_HOST.lower())
    if BIND_HOST in ('0.0.0.0', '::'):
        # 绑定全部网卡时，客户端用的是具体网卡地址，必须一并放行
        ALLOWED_HOSTS.update(local_addresses())
    ALLOWED_HOSTS.update(_split_hosts(os.environ.get('BOOKS_ALLOWED_HOSTS'),
                                      *_args_all('--allowed-host')))

    if db.SINGLE_MODE:
        fresh = init_db(demo=not no_demo)
        ledgers = []
    else:
        ledgers, fresh = control.ensure_layout(demo=not no_demo)
    scheme = 'https' if (cert and key) else 'http'
    print('=' * 62)
    print('  BooksLite 内部记账系统')
    print(f'  地址: {scheme}://{BIND_HOST}:{port}')
    if db.SINGLE_MODE:
        print(f'  数据库: {db.current_path()}（单账套模式）')
    else:
        print(f'  数据目录: {db.DATA_ROOT}')
        print(f'  账套: {len(ledgers)} 个'
              f'（{"、".join(x["name"] for x in ledgers)}）')
    print(f'  演示数据: {"已写入" if (fresh and not no_demo) else "未写入"}'
          f'   反代识别: {"开" if TRUST_PROXY else "关"}')
    hosts = sorted(_external_hosts()) or sorted(ALLOWED_HOSTS)
    print(f'  允许的 Host: {", ".join(hosts) if hosts else "(仅本机)"}')
    if fresh:
        if os.environ.get('BOOKS_ADMIN_PASSWORD'):
            print('  初始账号: admin  （密码取自 BOOKS_ADMIN_PASSWORD）')
        else:
            print('  初始账号: admin / admin123  （首次登录需修改密码）')

    check_ledger = None
    if not db.SINGLE_MODE:
        check_ledger = control.get('main') or (ledgers[0] if ledgers else None)
        if check_ledger:
            db.set_current(check_ledger['path'])
    conn = db.connect()
    try:
        warns = _startup_checks(conn, demo=(fresh and not no_demo), cert=cert, key=key)
    finally:
        conn.close()
        db.set_current(None)
    for w in warns:
        print(f'  [WARN] {w}')
    # 数据层（db.py）在初始化时收集的告警，如 --data-dir 与 BOOKS_DB 同时指定
    try:
        for w in (db.pop_warnings() or []):
            print(f'  [WARN] {w}')
    except Exception:
        pass
    print(f'  TOTP 密钥存储: '
          f'{"Fernet 加密（enc:v1:）" if auth.totp_crypto_mode() == "fernet" else "明文降级（未安装 cryptography，plain:）"}')
    print('=' * 62)

    threading.Thread(target=reminder_worker, daemon=True).start()
    srv = ThreadingHTTPServer((BIND_HOST, port), Handler)
    if cert and key:
        ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        ctx.load_cert_chain(cert, key)
        srv.socket = ctx.wrap_socket(srv.socket, server_side=True)
        print(f'  TLS: {cert}')

    def _on_signal(signum, _frame):
        print(f'\n收到信号 {signum}，正在停止…', flush=True)
        # shutdown() 会阻塞到 serve_forever 退出，放到子线程避免自锁
        threading.Thread(target=srv.shutdown, daemon=True).start()

    for sig in (signal.SIGTERM, signal.SIGINT):
        try:
            signal.signal(sig, _on_signal)
        except (ValueError, OSError):
            pass

    try:
        srv.serve_forever()
    finally:
        srv.server_close()
        # 停机前把每个账套的 WAL 落盘并截断，避免 systemctl restart 后残留 -wal
        try:
            targets = [None] if db.SINGLE_MODE else \
                [x['path'] for x in control.list_ledgers()]
            for p in targets:
                db.set_current(p)
                try:
                    c = db.connect()
                    try:
                        c.execute('PRAGMA wal_checkpoint(TRUNCATE)')
                    finally:
                        c.close()
                finally:
                    db.set_current(None)
        except Exception:
            pass
        print('已停止', flush=True)


if __name__ == '__main__':
    main()
