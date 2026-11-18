#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""核心工具层：金额换算、输入校验、安全辅助。纯函数，无数据库依赖，可单测。"""
import os
import datetime
from decimal import Decimal, InvalidOperation, ROUND_HALF_UP
from urllib.parse import urlparse, unquote

SCALE = 10000          # 金额：1 单位 = 0.0001
RATE_SCALE = 1000000   # 汇率：1 单位 = 0.000001
EPS = 100              # 0.01 的容差（单位）

MAX_AMOUNT_UNITS = 10 ** 14    # 单笔上限 100 亿（防溢出/误输入）
MAX_RATE_UNITS = 10 ** 8       # 汇率上限 100
MAX_BODY_BYTES = 1024 * 1024   # 普通 JSON 体 1MB；附件/导入按倍数放宽到 20MB

DOC_STATUSES = ('DRAFT', 'CONFIRMED', 'PARTIAL_SETTLED', 'SETTLED', 'CLOSED', 'VOID')
TXN_TYPES = ('RECEIPT', 'PAYMENT', 'TRANSFER', 'OTHER', 'REFUND')
INVOICE_TYPES = ('OUTPUT', 'INPUT')
DIRECTIONS = ('AR', 'AP')


class InputError(ValueError):
    """用户输入错误，HTTP 层映射为 400"""


# ---------------------------------------------------------------- 金额
def parse_amount(value, field='金额', allow_empty=False, allow_negative=False):
    """用户输入 -> 整数单位。非法输入抛 InputError（而非 500）。"""
    if value is None or (isinstance(value, str) and value.strip() == ''):
        if allow_empty:
            return 0
        raise InputError(f'{field}不能为空')
    try:
        d = Decimal(str(value).replace(',', '').strip())
    except (InvalidOperation, ValueError, TypeError):
        raise InputError(f'{field}格式不正确：{value!r}')
    if not d.is_finite():
        raise InputError(f'{field}格式不正确')
    if not allow_negative and d < 0:
        raise InputError(f'{field}不能为负数')
    units = int((d * SCALE).quantize(Decimal('1'), rounding=ROUND_HALF_UP))
    if abs(units) > MAX_AMOUNT_UNITS:
        raise InputError(f'{field}超出允许范围')
    return units


def parse_rate(value, field='汇率', allow_empty=True):
    if value is None or (isinstance(value, str) and value.strip() == ''):
        if allow_empty:
            return None
        raise InputError(f'{field}不能为空')
    try:
        d = Decimal(str(value).strip())
    except (InvalidOperation, ValueError, TypeError):
        raise InputError(f'{field}格式不正确：{value!r}')
    if not d.is_finite() or d <= 0:
        raise InputError(f'{field}必须为正数')
    units = int((d * RATE_SCALE).quantize(Decimal('1'), rounding=ROUND_HALF_UP))
    if units <= 0 or units > MAX_RATE_UNITS:
        raise InputError(f'{field}超出允许范围')
    return units


def fmt_amount(units, dp=2):
    d = (Decimal(units) / SCALE).quantize(Decimal(1).scaleb(-dp), rounding=ROUND_HALF_UP)
    return f"{d:.{dp}f}"


def fmt_rate(units):
    return f"{(Decimal(units) / RATE_SCALE).quantize(Decimal('0.000001'), rounding=ROUND_HALF_UP):f}"


def mul_rate(amount_units, rate_units):
    """金额单位 × 汇率 -> 本位币金额单位"""
    return int((Decimal(amount_units * rate_units) / Decimal(RATE_SCALE))
               .quantize(Decimal('1'), rounding=ROUND_HALF_UP))


def div_rate(base_units, amount_units):
    """由本位币金额与原币金额反算汇率单位"""
    if amount_units == 0:
        return 0
    return int((Decimal(base_units) * RATE_SCALE / Decimal(amount_units))
               .quantize(Decimal('1'), rounding=ROUND_HALF_UP))


# ---------------------------------------------------------------- 日期
def today():
    return datetime.date.today().isoformat()


def parse_date(value, field='日期', allow_empty=False):
    if value is None or (isinstance(value, str) and value.strip() == ''):
        if allow_empty:
            return None
        raise InputError(f'{field}不能为空')
    s = str(value).strip()[:10]
    try:
        d = datetime.date.fromisoformat(s)
    except ValueError:
        raise InputError(f'{field}格式应为 YYYY-MM-DD')
    if not (2000 <= d.year <= 2100):
        raise InputError(f'{field}年份超出范围')
    return d.isoformat()


def add_days(date_str, days):
    return (datetime.date.fromisoformat(date_str) + datetime.timedelta(days=days)).isoformat()


def parse_int(value, field='参数', default=None, minimum=None, maximum=None):
    if value is None or value == '':
        return default
    try:
        n = int(str(value).strip())
    except (ValueError, TypeError):
        raise InputError(f'{field}必须是整数')
    if minimum is not None and n < minimum:
        raise InputError(f'{field}不能小于 {minimum}')
    if maximum is not None and n > maximum:
        raise InputError(f'{field}不能大于 {maximum}')
    return n


def require_enum(value, allowed, field='参数'):
    if value not in allowed:
        raise InputError(f'{field}取值非法：{value!r}')
    return value


# ---------------------------------------------------------------- 安全
def safe_static_path(static_dir, url_path):
    """把 URL 路径安全地映射到静态目录内的文件，越界返回 None。

    修复点：仅用 startswith 前缀比较时，../static_evil/x 可绕过（同前缀目录）。
    """
    if '\x00' in url_path:
        return None
    rel = unquote(url_path).lstrip('/')
    if rel == '':
        rel = 'index.html'
    if rel.startswith('/') or '..' in rel.split('/'):
        return None
    base = os.path.normpath(static_dir)
    full = os.path.normpath(os.path.join(base, rel))
    try:
        if os.path.commonpath([base, full]) != base:
            return None
    except ValueError:      # 不同盘符
        return None
    return full


def origin_allowed(origin, host_header, extra_hosts=()):
    """校验 Origin 是否同源，缓解 CSRF / DNS rebinding。

    浏览器跨站请求一定带 Origin；非浏览器客户端（curl/脚本）通常不带，
    这类请求没有 cookie 可被利用，放行。

    只比对主机名、忽略端口：部署在非 443 端口或反代改写了端口时，
    Origin 会带 `:8443` 之类的端口，严格比对会让所有写请求 403。
    """
    if not origin:
        return True
    try:
        p = urlparse(origin)
    except ValueError:
        return False
    if not p.netloc:
        return False
    host = hostname_of(p.netloc)
    if not host:
        return False
    if host_header and host == hostname_of(host_header):
        return True
    return host_allowed(host, extra_hosts)


def hostname_of(value):
    """从 Host 头或 Origin 的 netloc 中取出小写主机名。

    去端口、去 IPv6 方括号，使 `books.example.com`、`books.example.com:8443`、
    `[::1]:8080` 都能归一成可比较的主机名。
    """
    h = (value or '').strip().lower()
    if not h:
        return ''
    if h.startswith('['):            # IPv6 字面量 [::1]:8080
        return h[1:].split(']')[0]
    if h.count(':') == 1:            # 域名/IPv4 + 端口
        return h.split(':')[0]
    return h                         # 裸 IPv6 或纯主机名


def host_allowed(host_header, allowed_hosts):
    """Host 白名单校验，支持 `*.example.com` 通配子域。

    空 Host 放行：HTTP/1.0 客户端与部分健康检查不带 Host，此时没有
    DNS rebinding 的载体，放行不影响安全性。
    """
    if not host_header:
        return True
    h = hostname_of(host_header)
    if not h:
        return True
    allowed = {str(x).strip().lower() for x in allowed_hosts if str(x).strip()}
    if h in allowed:
        return True
    for pat in allowed:
        if pat.startswith('*.') and (h == pat[2:] or h.endswith(pat[1:])):
            return True
    return False
