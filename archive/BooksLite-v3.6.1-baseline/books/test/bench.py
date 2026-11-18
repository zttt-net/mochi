#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""接口性能基准：统计 SQL 查询次数与响应耗时（用于验证 N+1 优化）。"""
import json
import os
import statistics
import sys
import tempfile
import threading
import time
import http.client
from http.server import ThreadingHTTPServer

TMP = tempfile.mkdtemp(prefix='books_bench_')
os.environ['BOOKS_DB'] = os.path.join(TMP, 'bench.db')
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import db          # noqa: E402
import server as web  # noqa: E402

COUNTER = {'n': 0}
_orig_connect = db.connect


def counting_connect():
    conn = _orig_connect()
    conn.set_trace_callback(lambda s: COUNTER.__setitem__('n', COUNTER['n'] + 1))
    return conn


db.connect = counting_connect
web.connect = counting_connect

db.init_db()
httpd = ThreadingHTTPServer(('127.0.0.1', 0), web.Handler)
port = httpd.server_address[1]
threading.Thread(target=httpd.serve_forever, daemon=True).start()


def hit(path, times=5):
    lat = []
    COUNTER['n'] = 0
    for _ in range(times):
        t0 = time.perf_counter()
        c = http.client.HTTPConnection('127.0.0.1', port, timeout=10)
        c.request('GET', path)
        r = c.getresponse()
        r.read()
        c.close()
        lat.append((time.perf_counter() - t0) * 1000)
    return COUNTER['n'] / times, statistics.median(lat)


rows = []
for p in ('/api/docs?direction=AR', '/api/txns', '/api/invoices',
          '/api/reports/summary', '/api/reports/quadrant', '/api/reports/currency',
          '/api/reports/aging?direction=AR', '/api/reports/cashflow?months=12'):
    q, ms = hit(p)
    rows.append((p, q, ms))

print(f"{'接口':<38}{'SQL/次':>8}{'中位耗时(ms)':>14}")
print('-' * 62)
for p, q, ms in rows:
    print(f"{p:<38}{q:>8.1f}{ms:>14.1f}")

n_txn = json.loads(http.client.HTTPConnection('127.0.0.1', port).request(
    'GET', '/api/txns') or 'null') if False else None
httpd.shutdown()
