#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""构建发行包：默认正式包（不含 books/test），--dev 含测试。

用法：
  python tools/package.py --version 3.6.0
  python tools/package.py --version 3.6.0 --dev
"""
import argparse
import datetime
import hashlib
import json
import os
import zipfile

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SKIP_DIRS = {'__pycache__', 'data', '.git', 'shots', 'manual', '.deploy-test', '.tmp'}
SKIP_EXT = {'.pyc', '.pyo', '.db', '.db-wal', '.db-shm', '.log', '.mjs', '.old'}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--version', required=True)
    ap.add_argument('--dev', action='store_true')
    ap.add_argument('--date', default=datetime.date.today().isoformat())
    ap.add_argument('--out', default=os.path.join(ROOT, 'deliverables'))
    args = ap.parse_args()
    name = f"BooksLite-v{args.version}-cloud-{args.date}" + ('-dev' if args.dev else '')
    out_dir = args.out if os.path.isabs(args.out) else os.path.join(ROOT, args.out)
    out = os.path.join(out_dir, name + '.zip')
    os.makedirs(os.path.dirname(out), exist_ok=True)

    def walk(src, prefix):
        items = []
        for base, dirs, files in os.walk(src):
            dirs[:] = [d for d in dirs if d not in SKIP_DIRS]
            if not args.dev and os.path.abspath(base).startswith(
                    os.path.join(ROOT, 'books', 'test')):
                continue
            for fn in files:
                if os.path.splitext(fn)[1].lower() in SKIP_EXT or fn == 'error.log':
                    continue
                full = os.path.join(base, fn)
                rel = os.path.relpath(full, src).replace(os.sep, '/')
                items.append((full, f'{prefix}/{rel}'))
        return items

    items = []
    for fn in ('用户手册.md', '腾讯云部署手册.md', f'版本说明-v{args.version}.md'):
        p = os.path.join(ROOT, fn)
        if not os.path.exists(p):
            raise SystemExit(f'缺少文档：{p}')
        items.append((p, f'{name}/{fn}'))
    items += walk(os.path.join(ROOT, 'books'), f'{name}/books')
    items += walk(os.path.join(ROOT, 'tools'), f'{name}/tools')
    manifest = []
    with zipfile.ZipFile(out, 'w', zipfile.ZIP_DEFLATED) as z:
        for full, arc in sorted(items, key=lambda x: x[1]):
            data = open(full, 'rb').read()
            z.writestr(arc, data)
            manifest.append({'path': arc, 'size': len(data),
                             'sha256': hashlib.sha256(data).hexdigest()})
        z.writestr(f'{name}/MANIFEST.json', json.dumps(
            {'name': name, 'dev': args.dev, 'built_at': datetime.datetime.now().isoformat(),
             'files': manifest}, ensure_ascii=False, indent=2))
    print(f'{out}\n{len(items) + 1} files, {os.path.getsize(out)/1024:.0f} KB, dev={args.dev}')


if __name__ == '__main__':
    main()
