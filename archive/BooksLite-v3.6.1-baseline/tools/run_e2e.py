#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Run books/test/e2e_flow.py with a workspace-safe tempfile.mkdtemp patch."""
import os
import runpy
import secrets
import sys
import tempfile

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
BOOKS = os.path.join(ROOT, 'books')
TMPROOT = os.path.join(ROOT, '.tmp')
os.makedirs(TMPROOT, exist_ok=True)


def _mkdtemp(prefix=None, dir=None):
    base = dir or TMPROOT
    os.makedirs(base, exist_ok=True)
    p = os.path.join(base, (prefix or 'tmp') + secrets.token_hex(8))
    os.makedirs(p, exist_ok=False)
    return p


tempfile.mkdtemp = _mkdtemp
os.environ['TMPDIR'] = TMPROOT
os.environ['TMP'] = TMPROOT
os.environ['TEMP'] = TMPROOT
sys.path.insert(0, BOOKS)
script = os.path.join(BOOKS, 'test', 'e2e_flow.py')
sys.argv = [script]
try:
    runpy.run_path(script, run_name='__main__')
except SystemExit as e:
    print('E2E_EXIT', e.code)
    sys.exit(e.code or 0)
