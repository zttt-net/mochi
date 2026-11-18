#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Project test runner with a workspace-safe tempfile.mkdtemp patch.

Usage:
  python tools/run_tests.py                 # run all test/test_*.py
  python tools/run_tests.py test_fix_biz    # run one module (pattern)
  python tools/run_tests.py -v              # verbose
"""
import argparse
import os
import secrets
import sys
import tempfile
import time
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
BOOKS = os.path.join(ROOT, 'books')
TESTS = os.path.join(BOOKS, 'test')
TMPROOT = os.path.join(ROOT, '.tmp')
os.makedirs(TMPROOT, exist_ok=True)


def _mkdtemp(prefix=None, dir=None):
    base = dir or TMPROOT
    os.makedirs(base, exist_ok=True)
    for _ in range(100):
        p = os.path.join(base, (prefix or 'tmp') + secrets.token_hex(8))
        try:
            os.makedirs(p, exist_ok=False)
            return p
        except FileExistsError:
            continue
    raise RuntimeError('cannot create temp dir')


tempfile.mkdtemp = _mkdtemp
os.environ['TMPDIR'] = TMPROOT
os.environ['TMP'] = TMPROOT
os.environ['TEMP'] = TMPROOT
sys.path.insert(0, BOOKS)
sys.path.insert(0, TESTS)

ap = argparse.ArgumentParser()
ap.add_argument('pattern', nargs='?', default='test_*.py',
                help='文件名模式，可省略 .py（如 test_fix_biz 或 test_fix_*.py）')
ap.add_argument('-v', '--verbose', action='store_true')
args = ap.parse_args()
pattern = args.pattern
if '*' not in pattern and not pattern.endswith('.py'):
    pattern += '.py'

t0 = time.time()
suite = unittest.defaultTestLoader.discover(TESTS, pattern=args.pattern)
res = unittest.TextTestRunner(verbosity=2 if args.verbose else 1).run(suite)
dt = time.time() - t0
print(f"\nRESULT pattern={args.pattern} run={res.testsRun} failures={len(res.failures)} "
      f"errors={len(res.errors)} skipped={len(res.skipped)} wall={dt:.1f}s")
sys.exit(0 if res.wasSuccessful() else 1)
