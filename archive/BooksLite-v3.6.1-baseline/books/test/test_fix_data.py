#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""数据层修复回归（task-7 / DATA-02/03/07/08/09/10/11/13/14/16/17/18/19/20）。

覆盖：
- zip 备份含 books.db + attachments/ + meta.json，恢复后附件可读；
- 附件文件与事务同步（提交才落盘、回滚无孤儿、删除回滚不丢文件）；
- 账套库缺失不再静默建空库（control.require / connect(create_missing=False)）；
- restore 支持 zip/旧 .db、--ledger、先清 -wal/-shm、integrity_check、失败回滚；
- next_no ≥10000；触发器拒绝负金额/超额/零金额/悬空 partner；
- get_rate 不用未来汇率回填；备份同秒不覆盖；prune 按文件名且不删今天；
- control.set_active/delete；附件名控制字符过滤；op_log 清理；DB_PATH 绝对化。

运行： tools/run_tests.py "test_fix_data*.py" -v
"""
import base64
import datetime
import json
import os
import shutil
import sqlite3
import sys
import tempfile
import unittest
import zipfile

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))

import backup   # noqa: E402
import control  # noqa: E402
import db       # noqa: E402
import files    # noqa: E402
import services  # noqa: E402

PNG = bytes.fromhex(
    '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489'
    '0000000d49444154789c6360000002000100ffff03000006000557bfabd4000000000049454e44ae426082')


class Hooks:
    """模拟 server.Handler 的事务钩子容器（属性列表 + add_* 方法都提供）。"""

    def __init__(self):
        self.after_commit = []
        self.after_rollback = []

    def add_after_commit(self, fn):
        self.after_commit.append(fn)

    def add_after_rollback(self, fn):
        self.after_rollback.append(fn)

    def commit(self):
        for fn in self.after_commit:
            fn()
        self.after_commit = []

    def rollback(self):
        for fn in self.after_rollback:
            fn()
        self.after_rollback = []


class DataFixBase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix='books_fix_data_')
        self._saved = (db.DATA_ROOT, db.DB_DIR, db.DB_PATH, db.SINGLE_MODE)
        db.DATA_ROOT = self.tmp
        db.DB_DIR = self.tmp
        db.DB_PATH = os.path.join(self.tmp, 'books.db')
        db.SINGLE_MODE = True
        db.set_current(db.DB_PATH)
        db.init_db(demo=False, create_admin=False)
        self.conn = db.connect()
        self.conn.execute("INSERT INTO partner(code,name) VALUES('P1','客户一')")
        self.conn.execute("INSERT INTO account(name,currency_code) VALUES('现金','CNY')")

    def tearDown(self):
        try:
            self.conn.close()
        except sqlite3.Error:
            pass
        db.set_current(None)
        db.DATA_ROOT, db.DB_DIR, db.DB_PATH, db.SINGLE_MODE = self._saved
        shutil.rmtree(self.tmp, ignore_errors=True)

    # ---------- 夹具
    def _doc(self, amount='1000', ccy='CNY', confirm=True):
        did = services.create_doc(self.conn, {
            'direction': 'AR', 'partner_id': 1, 'doc_date': '2026-10-05',
            'currency_code': ccy, 'amount_orig': amount})
        if confirm:
            services.confirm_doc(self.conn, did)
        return did

    def _attachment(self, did, name='凭证.png', hooks=None):
        return files.save(self.conn, 'DOC', did, name,
                          base64.b64encode(PNG).decode(), 'tester', hooks=hooks)

    def _admin_row(self, login='admin'):
        return {'login': login, 'name': '管理员', 'pwd_hash': 'x',
                'must_change_pwd': 0, 'email': None}

    def _ledger(self, code, name):
        """多账套模式下建账套并切到该账套（连接也切过去）。"""
        db.SINGLE_MODE = False
        db.set_current(None)
        control.create(code, name, self._admin_row())
        db.set_current(db.ledger_path(code))
        self.conn.close()
        self.conn = db.connect()
        # 新账套是空库：补最小基础数据，便于建单据/附件
        self.conn.execute("INSERT INTO partner(code,name) VALUES('P1','客户一')")
        self.conn.execute("INSERT INTO account(name,currency_code) VALUES('现金','CNY')")
        return control.get(code)


# ---------------------------------------------------------------- DATA-02 备份含附件
class TestBackupZip(DataFixBase):
    def test_run_creates_zip_with_db_attachments_meta(self):
        did = self._doc()
        aid = self._attachment(did)
        row = files.get(self.conn, aid)
        res = backup.run(self.conn, reason='test')
        self.assertTrue(res['file'].endswith('.zip'), res)
        self.assertEqual(res['format'], 'zip')
        self.assertEqual(res['attachments'], 1)
        path = os.path.join(backup.backup_dir(), res['file'])
        self.assertTrue(os.path.isfile(path))
        self.assertEqual(res['size'], os.path.getsize(path))
        with zipfile.ZipFile(path) as z:
            names = set(z.namelist())
            meta = json.loads(z.read('meta.json').decode('utf-8'))
        self.assertIn('books.db', names)
        self.assertIn('meta.json', names)
        self.assertIn(f'attachments/{row["stored_name"]}', names)
        self.assertEqual(meta['ledger'], os.path.basename(self.tmp))
        self.assertEqual(meta['schema_version'], db.SCHEMA_VERSION)
        self.assertEqual(meta['attachments'], 1)
        self.assertIn('created_at', meta)
        # 备份后完整性：zip 里的库可独立通过 integrity_check
        with zipfile.ZipFile(path) as z:
            tmpdb = os.path.join(self.tmp, 'extract.db')
            with open(tmpdb, 'wb') as f:
                f.write(z.read('books.db'))
        try:
            c = sqlite3.connect(tmpdb)
            try:
                self.assertEqual(c.execute('PRAGMA integrity_check').fetchone()[0], 'ok')
            finally:
                c.close()
        finally:
            os.remove(tmpdb)
        # list_files 同时列 zip
        names = [x['name'] for x in backup.list_files()]
        self.assertIn(res['file'], names)

    def test_restore_zip_restores_attachment_bytes(self):
        did = self._doc()
        aid = self._attachment(did)
        stored = files.get(self.conn, aid)['stored_name']
        res = backup.run(reason='manual')
        zip_path = os.path.join(backup.backup_dir(), res['file'])
        # 灾难现场：删附件文件与业务行
        os.remove(files.abs_path(files.get(self.conn, aid)))
        for t in ('allocation', 'invoice_link', 'invoice', 'attachment', 'cash_txn', 'ar_ap_doc'):
            self.conn.execute(f'DELETE FROM {t}')
        self.conn.close()
        out = backup.restore(zip_path)
        self.conn = db.connect()
        self.assertEqual(out['format'], 'zip')
        self.assertEqual(out['attachments'], 1)
        self.assertEqual(out['target'], db.current_path())
        self.assertTrue(out['safety'] and os.path.isfile(out['safety']))
        rows = self.conn.execute("SELECT * FROM attachment").fetchall()
        self.assertEqual(len(rows), 1)
        final = os.path.join(files.attachment_dir(), stored)
        self.assertTrue(os.path.isfile(final))
        with open(final, 'rb') as f:
            self.assertEqual(f.read(), PNG)
        self.assertEqual(self.conn.execute("SELECT COUNT(*) c FROM ar_ap_doc").fetchone()['c'], 1)
        # 恢复后附件经 UUID 可读（模拟 HTTP 下载路径）
        got = files.get_by_uuid(self.conn, rows[0]['uuid'])
        with open(files.abs_path(got), 'rb') as f:
            self.assertEqual(f.read(), PNG)

    def test_restore_legacy_db(self):
        did = self._doc()
        bdir = backup.ensure_dir()
        legacy = os.path.join(bdir, 'books-legacy.db')
        # 旧版备份产物：用 sqlite backup API 生成的一致性 .db 快照
        src = sqlite3.connect(db.current_path())
        dst = sqlite3.connect(legacy)
        try:
            src.backup(dst)
        finally:
            dst.close()
            src.close()
        self.conn.execute('DELETE FROM ar_ap_doc WHERE id=?', (did,))
        self.conn.close()
        out = backup.restore(legacy)
        self.conn = db.connect()
        self.assertEqual(out['format'], 'db')
        self.assertEqual(out['attachments'], 0)     # 旧 .db 不动附件
        self.assertEqual(self.conn.execute("SELECT COUNT(*) c FROM ar_ap_doc").fetchone()['c'], 1)
        names = {x['name'] for x in backup.list_files()}
        self.assertIn('books-legacy.db', names)

    def test_encrypted_restore_uses_encrypted_safety_backup(self):
        self._doc()
        pwd = 'SafetyPass2026'
        src = backup.run(reason='manual', password=pwd)
        src_path = os.path.join(backup.backup_dir(), src['file'])
        self.assertTrue(src_path.endswith('.zip.enc'))
        self.conn.close()
        out = backup.restore(src_path, password=pwd)
        self.conn = db.connect()
        self.assertTrue(out['safety'].endswith('.zip.enc'), out)
        with open(out['safety'], 'rb') as f:
            self.assertEqual(f.read(6), b'BLENC1')

    def test_restore_rejects_corrupt_zip_without_touching_target(self):
        did = self._doc()
        bad = os.path.join(self.tmp, 'bad.zip')
        with zipfile.ZipFile(bad, 'w') as z:
            z.writestr('readme.txt', 'no db here')
        before = self.conn.execute("SELECT COUNT(*) c FROM ar_ap_doc").fetchone()['c']
        with self.assertRaises(SystemExit):
            backup.restore(bad)
        after = self.conn.execute("SELECT COUNT(*) c FROM ar_ap_doc").fetchone()['c']
        self.assertEqual(before, after)
        self.assertTrue(self.conn.execute("SELECT 1 FROM ar_ap_doc WHERE id=?", (did,)).fetchone())


# ---------------------------------------------------------------- DATA-13 恢复顺序/回滚
class TestRestoreOrder(DataFixBase):
    def test_stale_wal_shm_removed_before_restore(self):
        did = self._doc()
        res = backup.run(reason='manual')
        zip_path = os.path.join(backup.backup_dir(), res['file'])
        self.conn.execute('DELETE FROM ar_ap_doc WHERE id=?', (did,))
        target = db.current_path()
        self.conn.close()
        # 覆盖前放两个垃圾 -wal/-shm：若先 copy 再删，会读到损坏的旧 WAL
        for suffix in ('-wal', '-shm'):
            with open(target + suffix, 'wb') as f:
                f.write(b'\x00' * 64)
        out = backup.restore(zip_path)
        self.conn = db.connect()
        self.assertEqual(out['format'], 'zip')
        for suffix in ('-wal', '-shm'):
            self.assertFalse(os.path.exists(target + suffix),
                             f'恢复后不应残留 {suffix}')
        self.assertEqual(self.conn.execute("SELECT COUNT(*) c FROM ar_ap_doc").fetchone()['c'], 1)
        self.assertEqual(self.conn.execute('PRAGMA integrity_check').fetchone()[0], 'ok')

    def test_failed_restore_rolls_back(self):
        did = self._doc()
        aid = self._attachment(did)
        stored = files.get(self.conn, aid)['stored_name']
        res = backup.run(reason='manual')
        zip_path = os.path.join(backup.backup_dir(), res['file'])
        self.conn.execute("INSERT INTO ar_ap_doc(doc_no,direction,partner_id,doc_date,"
                          "currency_code,amount_orig,rate,amount_base) VALUES"
                          "('AR202611-9000','AR',1,'2026-11-01','CNY',1000000,1000000,1000000)")
        count_before = self.conn.execute("SELECT COUNT(*) c FROM ar_ap_doc").fetchone()['c']
        self.conn.close()
        real = backup._integrity_ok
        calls = {'n': 0}

        def fake(path):
            calls['n'] += 1
            return True if calls['n'] == 1 else False     # 源通过、恢复后校验失败

        backup._integrity_ok = fake
        try:
            with self.assertRaises(RuntimeError):
                backup.restore(zip_path)
        finally:
            backup._integrity_ok = real
        self.conn = db.connect()
        # 回滚到 pre-restore：行数与附件都恢复
        self.assertEqual(self.conn.execute("SELECT COUNT(*) c FROM ar_ap_doc").fetchone()['c'],
                         count_before)
        self.assertTrue(os.path.isfile(os.path.join(files.attachment_dir(), stored)))
        self.assertTrue(self.conn.execute("SELECT 1 FROM attachment WHERE id=?", (aid,)).fetchone())

    def test_rollback_failure_reports_safety_path_and_hard_failure(self):
        self._doc()
        res = backup.run(reason='manual')
        zip_path = os.path.join(backup.backup_dir(), res['file'])
        target = db.current_path()
        self.conn.close()
        real_copy = backup._copy_db
        real_rollback = backup._rollback_restore

        def fail_target_copy(src, dst):
            real_copy(src, dst)
            if os.path.abspath(dst) == os.path.abspath(target):
                raise RuntimeError('模拟复制失败')

        def fail_rollback(*_args, **_kwargs):
            raise RuntimeError('模拟回滚失败')

        backup._copy_db = fail_target_copy
        backup._rollback_restore = fail_rollback
        try:
            with self.assertRaises(RuntimeError) as ctx:
                backup.restore(zip_path)
            self.assertIn('自动回滚失败', str(ctx.exception))
            self.assertIn('pre-restore-', str(ctx.exception))
        finally:
            backup._copy_db = real_copy
            backup._rollback_restore = real_rollback


# ---------------------------------------------------------------- DATA-03 附件事务同步
class TestAttachmentHooks(DataFixBase):
    def _files(self):
        d = files.attachment_dir()
        return sorted(os.listdir(d)) if os.path.isdir(d) else []

    def test_save_rollback_leaves_no_orphan(self):
        did = self._doc()
        h = Hooks()
        self.conn.execute('BEGIN IMMEDIATE')
        files.save(self.conn, 'DOC', did, 'a.png', base64.b64encode(PNG).decode(), hooks=h)
        self.conn.execute('ROLLBACK')
        h.rollback()
        self.assertEqual(self.conn.execute("SELECT COUNT(*) c FROM attachment").fetchone()['c'], 0)
        self.assertEqual(self._files(), [], '回滚后不应留下 tmp/孤儿文件')

    def test_save_commit_renames_after_commit(self):
        did = self._doc()
        h = Hooks()
        self.conn.execute('BEGIN IMMEDIATE')
        aid = files.save(self.conn, 'DOC', did, 'b.png',
                         base64.b64encode(PNG).decode(), hooks=h)
        # 未提交前只有 tmp，没有正式文件
        pending = self._files()
        self.assertTrue(pending and all(n.endswith('.tmp') for n in pending), pending)
        self.conn.execute('COMMIT')
        h.commit()
        row = files.get(self.conn, aid)
        self.assertTrue(os.path.isfile(files.abs_path(row)))
        self.assertFalse(os.path.exists(files.abs_path(row) + '.tmp'))
        self.assertEqual(self._files(), [row['stored_name']])

    def test_delete_rollback_keeps_file(self):
        did = self._doc()
        aid = self._attachment(did)
        row = files.get(self.conn, aid)
        h = Hooks()
        self.conn.execute('BEGIN IMMEDIATE')
        files.delete(self.conn, aid, hooks=h)
        self.conn.execute('ROLLBACK')
        h.rollback()
        self.assertTrue(os.path.isfile(files.abs_path(row)), '删除回滚后文件必须还在')
        self.assertIsNotNone(files.get(self.conn, aid))

    def test_delete_commit_removes_file(self):
        did = self._doc()
        aid = self._attachment(did)
        row = files.get(self.conn, aid)
        h = Hooks()
        self.conn.execute('BEGIN IMMEDIATE')
        files.delete(self.conn, aid, hooks=h)
        self.conn.execute('COMMIT')
        h.commit()
        self.assertFalse(os.path.exists(files.abs_path(row)))
        self.assertIsNone(files.get(self.conn, aid))

    def test_purge_all_waits_for_commit(self):
        did = self._doc()
        for i in range(2):
            self._attachment(did, f'f{i}.png')
        h = Hooks()
        self.conn.execute('BEGIN IMMEDIATE')
        n = files.purge_all(self.conn, hooks=h)
        self.assertEqual(n, 2)
        self.conn.execute('ROLLBACK')
        h.rollback()
        self.assertEqual(len(self._files()), 2, 'purge 回滚不能删文件')
        self.assertEqual(self.conn.execute("SELECT COUNT(*) c FROM attachment").fetchone()['c'], 2)
        h = Hooks()
        self.conn.execute('BEGIN IMMEDIATE')
        files.purge_all(self.conn, hooks=h)
        self.conn.execute('COMMIT')
        h.commit()
        self.assertEqual(self._files(), [])
        self.assertEqual(self.conn.execute("SELECT COUNT(*) c FROM attachment").fetchone()['c'], 0)

    def test_hooks_dict_style(self):
        did = self._doc()
        hooks = {'after_commit': [], 'after_rollback': []}
        self.conn.execute('BEGIN IMMEDIATE')
        aid = files.save(self.conn, 'DOC', did, 'c.png',
                         base64.b64encode(PNG).decode(), hooks=hooks)
        self.conn.execute('COMMIT')
        for fn in hooks['after_commit']:
            fn()
        self.assertTrue(os.path.isfile(files.abs_path(files.get(self.conn, aid))))

    def test_no_hooks_keeps_legacy_behaviour(self):
        did = self._doc()
        aid = self._attachment(did)       # hooks=None：立即落盘
        self.assertTrue(os.path.isfile(files.abs_path(files.get(self.conn, aid))))


# ---------------------------------------------------------------- DATA-19 附件名
class TestAttachmentFilename(DataFixBase):
    def test_control_chars_stripped(self):
        did = self._doc()
        aid = files.save(self.conn, 'DOC', did,
                         'a\r\nX-Injected: yes\r\n\x00.png',
                         base64.b64encode(PNG).decode())
        name = files.get(self.conn, aid)['filename']
        self.assertFalse(any(ord(ch) < 0x20 for ch in name), repr(name))
        self.assertTrue(name.endswith('.png'), name)
        self.assertNotIn('\r', name)
        self.assertNotIn('\n', name)

    def test_long_filename_limited(self):
        did = self._doc()
        aid = files.save(self.conn, 'DOC', did, 'x' * 500 + '.png',
                         base64.b64encode(PNG).decode())
        name = files.get(self.conn, aid)['filename']
        self.assertLessEqual(len(name), 120, len(name))
        self.assertTrue(name.endswith('.png'))


# ---------------------------------------------------------------- DATA-07 账套缺失
class TestMissingLedger(DataFixBase):
    def test_require_and_connect_do_not_create_empty_db(self):
        db.SINGLE_MODE = False
        db.set_current(None)
        control._register('gone', '丢失账套')
        lg = control.get('gone')
        self.assertIsNotNone(lg)
        self.assertIn('exists', lg)
        self.assertFalse(lg['exists'])
        with self.assertRaises(ValueError):
            control.require('gone')
        path = lg['path']
        with self.assertRaises(FileNotFoundError):
            db.connect(path, create_missing=False)
        self.assertFalse(os.path.exists(path), '缺失账套不能被静默建成空库')
        self.assertFalse(os.path.isdir(os.path.dirname(path)), '不应创建账套目录')
        # 默认 create_missing=True 仍可显式新建（初始化新账套路径）
        c = db.connect(path)
        c.close()
        self.assertTrue(os.path.exists(path))

    def test_require_unknown_raises(self):
        with self.assertRaises(ValueError):
            control.require('ghost')

    def test_connect_relative_path_works(self):
        """DATA-17：dirname 为空串时不能 makedirs('') 崩溃。"""
        cwd = os.getcwd()
        os.chdir(self.tmp)
        try:
            c = db.connect('rel-books.db')
            c.close()
            self.assertTrue(os.path.isfile(os.path.join(self.tmp, 'rel-books.db')))
        finally:
            os.chdir(cwd)

    def test_db_path_is_absolute(self):
        self.assertTrue(os.path.isabs(db.DB_PATH), db.DB_PATH)

    def test_data_dir_conflict_warns(self):
        old_env = os.environ.get('BOOKS_DB')
        saved = (db.DATA_ROOT, db.DB_DIR, db.DB_PATH, db.SINGLE_MODE)
        os.environ['BOOKS_DB'] = db.DB_PATH
        db.SINGLE_MODE = True
        db.pop_warnings()
        try:
            db.set_data_root(os.path.join(self.tmp, 'other-data'))
            warns = db.pop_warnings()
            self.assertTrue(any('BOOKS_DB' in w for w in warns), warns)
        finally:
            if old_env is None:
                os.environ.pop('BOOKS_DB', None)
            else:
                os.environ['BOOKS_DB'] = old_env
            db.DATA_ROOT, db.DB_DIR, db.DB_PATH, db.SINGLE_MODE = saved
            db.set_current(saved[2])


# ---------------------------------------------------------------- DATA-08 多账套恢复
class TestMultiLedgerRestore(DataFixBase):
    def test_restore_to_named_ledger_and_cli(self):
        self._ledger('alpha', '甲账套')
        did = self._doc()
        aid = self._attachment(did)
        stored = files.get(self.conn, aid)['stored_name']
        res = backup.run(reason='alpha')
        zip_path = os.path.join(backup.backup_dir(), res['file'])
        with zipfile.ZipFile(zip_path) as z:
            meta = json.loads(z.read('meta.json').decode('utf-8'))
        self.assertEqual(meta['ledger'], 'alpha')
        self.assertEqual(meta['name'], '甲账套')
        # 破坏 alpha：删附件和单据
        os.remove(files.abs_path(files.get(self.conn, aid)))
        self.conn.execute('DELETE FROM attachment')
        self.conn.execute('DELETE FROM ar_ap_doc')
        # 指定账套恢复（覆盖库文件前后换连接）
        self.conn.close()
        out = backup.restore(zip_path, ledger='alpha')
        self.conn = db.connect()
        self.assertEqual(out['ledger'], 'alpha')
        self.assertEqual(out['target'], db.ledger_path('alpha'))
        self.assertEqual(self.conn.execute("SELECT COUNT(*) c FROM ar_ap_doc").fetchone()['c'], 1)
        self.assertTrue(os.path.isfile(os.path.join(files.attachment_dir(), stored)))
        # 不存在的账套必须拒绝
        with self.assertRaises(SystemExit):
            backup.restore(zip_path, ledger='ghost')
        # CLI：--data-dir + --ledger 恢复（当前连接也要先关掉）
        db.set_current(None)
        db.DATA_ROOT = self.tmp
        self.conn.close()
        backup.main(['restore', zip_path, '--data-dir', self.tmp, '--ledger', 'alpha'])
        self.conn = db.connect()
        self.assertEqual(self.conn.execute("SELECT COUNT(*) c FROM ar_ap_doc").fetchone()['c'], 1)

    def test_cli_list_and_backup(self):
        self._ledger('beta', '乙账套')
        self.assertIsNone(backup.main(['backup', '--data-dir', self.tmp, '--ledger', 'beta']))
        rows = backup.list_files(os.path.join(self.tmp, 'ledgers', 'beta', 'backups'))
        self.assertTrue(rows)
        self.assertTrue(all(x['format'] == 'zip' for x in rows))
        backup.main(['list', '--data-dir', self.tmp, '--ledger', 'beta'])


# ---------------------------------------------------------------- DATA-18 生命周期
class TestLedgerLifecycle(DataFixBase):
    def test_set_active_and_delete(self):
        self._ledger('gamma', '丙账套')
        db.set_current(None)
        db.SINGLE_MODE = False
        db.DATA_ROOT = self.tmp
        self.conn.close()
        control.set_active('gamma', 0)
        self.assertIsNone(control.get('gamma'))
        rows = {x['code']: x for x in control.list_ledgers(active_only=False)}
        self.assertEqual(rows['gamma']['is_active'], 0)
        control.set_active('gamma', 1)
        self.assertIsNotNone(control.get('gamma'))
        with self.assertRaises(ValueError):
            control.set_active('nope', 1)
        gdir = os.path.dirname(db.ledger_path('gamma'))
        self.assertTrue(os.path.isdir(gdir))
        res = control.delete('gamma')
        self.assertIsNone(control.get('gamma'))
        self.assertFalse(os.path.isdir(gdir), '删除后目录应被移走（同 code 可重建）')
        self.assertTrue(os.path.isdir(res['archived_to']))
        self.assertTrue(res['archived_to'].startswith(os.path.join(self.tmp, 'trash')))
        # 同 code 可以重新创建
        control.create('gamma', '丙账套2', self._admin_row())
        self.assertIsNotNone(control.get('gamma'))
        with self.assertRaises(ValueError):
            control.delete('nope')

    def test_purge_delete(self):
        self._ledger('delta', '丁账套')
        db.set_current(None)
        db.SINGLE_MODE = False
        db.DATA_ROOT = self.tmp
        self.conn.close()
        gdir = os.path.dirname(db.ledger_path('delta'))
        res = control.delete('delta', purge=True)
        self.assertFalse(os.path.isdir(gdir))
        self.assertNotIn('archived_to', res)
        self.assertIsNone(control.get('delta'))


# ---------------------------------------------------------------- DATA-09 next_no
class TestNextNo(DataFixBase):
    def test_sequence_beyond_9999(self):
        self.conn.execute(
            "INSERT INTO ar_ap_doc(doc_no,direction,partner_id,doc_date,currency_code,"
            "amount_orig,rate,amount_base) VALUES"
            "('AR202611-9999','AR',1,'2026-11-01','CNY',1000000,1000000,1000000)")
        self.assertEqual(db.next_no(self.conn, 'ar_ap_doc', 'AR', '2026-11-01'),
                         'AR202611-10000')
        self.conn.execute(
            "INSERT INTO ar_ap_doc(doc_no,direction,partner_id,doc_date,currency_code,"
            "amount_orig,rate,amount_base) VALUES"
            "('AR202611-10000','AR',1,'2026-11-01','CNY',1000000,1000000,1000000)")
        self.assertEqual(db.next_no(self.conn, 'ar_ap_doc', 'AR', '2026-11-01'),
                         'AR202611-10001')

    def test_sequence_ignores_other_month(self):
        self.conn.execute(
            "INSERT INTO ar_ap_doc(doc_no,direction,partner_id,doc_date,currency_code,"
            "amount_orig,rate,amount_base) VALUES"
            "('AR202610-0500','AR',1,'2026-10-01','CNY',1000000,1000000,1000000)")
        self.assertEqual(db.next_no(self.conn, 'ar_ap_doc', 'AR', '2026-11-01'),
                         'AR202611-0001')


# ---------------------------------------------------------------- DATA-10 约束加固
class TestDataGuards(DataFixBase):
    def _insert_doc(self, doc_no, amount, direction='AR'):
        self.conn.execute(
            "INSERT INTO ar_ap_doc(doc_no,direction,partner_id,doc_date,currency_code,"
            "amount_orig,rate,amount_base) VALUES(?,?,1,'2026-11-01','CNY',?,1000000,?)",
            (doc_no, direction, amount, amount))

    def _insert_txn(self, doc_no, amount, txn_type='OTHER', partner_id=None):
        self.conn.execute(
            "INSERT INTO cash_txn(doc_no,txn_type,partner_id,account_id,txn_date,"
            "currency_code,amount_orig,rate,amount_base) "
            "VALUES(?,?,?,1,'2026-11-01','CNY',?,1000000,?)",
            (doc_no, txn_type, partner_id, amount, amount))

    def test_reject_non_positive_doc_amount(self):
        self.conn.execute('PRAGMA foreign_keys=OFF')   # 证明守卫不依赖外键
        try:
            for i, amt in enumerate((0, -1)):
                with self.assertRaises(sqlite3.IntegrityError):
                    self._insert_doc(f'AR202611-80{i:02d}', amt)
        finally:
            self.conn.execute('PRAGMA foreign_keys=ON')

    def test_reject_settled_over_or_negative(self):
        self._insert_doc('AR202611-7001', 1000000)
        did = self.conn.execute(
            "SELECT id FROM ar_ap_doc WHERE doc_no='AR202611-7001'").fetchone()['id']
        with self.assertRaises(sqlite3.IntegrityError):
            self.conn.execute("UPDATE ar_ap_doc SET settled_orig=amount_orig+1 WHERE id=?",
                              (did,))
        with self.assertRaises(sqlite3.IntegrityError):
            self.conn.execute("UPDATE ar_ap_doc SET settled_orig=-1 WHERE id=?", (did,))
        with self.assertRaises(sqlite3.IntegrityError):
            self.conn.execute("UPDATE ar_ap_doc SET invoiced_orig=amount_orig+1 WHERE id=?",
                              (did,))
        with self.assertRaises(sqlite3.IntegrityError):
            self.conn.execute("UPDATE ar_ap_doc SET invoiced_orig=-1 WHERE id=?", (did,))
        # 旧 +100 容差必须已失效（只超 1 个最小单位也拒绝）
        with self.assertRaises(sqlite3.IntegrityError):
            self.conn.execute("UPDATE ar_ap_doc SET settled_orig=amount_orig+100 WHERE id=?",
                              (did,))
        # 合法：结算到正好等于金额
        self.conn.execute("UPDATE ar_ap_doc SET settled_orig=amount_orig WHERE id=?", (did,))
        self.assertEqual(self.conn.execute(
            "SELECT settled_orig FROM ar_ap_doc WHERE id=?", (did,)).fetchone()[0], 1000000)

    def test_reject_amount_below_settled(self):
        self._insert_doc('AR202611-7002', 1000000)
        did = self.conn.execute(
            "SELECT id FROM ar_ap_doc WHERE doc_no='AR202611-7002'").fetchone()['id']
        self.conn.execute("UPDATE ar_ap_doc SET settled_orig=500000 WHERE id=?", (did,))
        with self.assertRaises(sqlite3.IntegrityError):
            self.conn.execute("UPDATE ar_ap_doc SET amount_orig=400000 WHERE id=?", (did,))

    def test_reject_zero_or_negative_wrong_type_txn(self):
        with self.assertRaises(sqlite3.IntegrityError):
            self._insert_txn('OT202611-9001', 0)
        with self.assertRaises(sqlite3.IntegrityError):
            self._insert_txn('RC202611-9002', -100, txn_type='RECEIPT')
        # OTHER 允许负数（冲销/调整）
        self._insert_txn('OT202611-9003', -100, txn_type='OTHER')
        self.assertEqual(self.conn.execute(
            "SELECT amount_orig FROM cash_txn WHERE doc_no='OT202611-9003'").fetchone()[0],
            -100)

    def test_reject_dangling_partner(self):
        self.conn.execute('PRAGMA foreign_keys=OFF')
        try:
            with self.assertRaises(sqlite3.IntegrityError):
                self._insert_txn('RC202611-9004', 1000000, txn_type='RECEIPT',
                                 partner_id=99999)
        finally:
            self.conn.execute('PRAGMA foreign_keys=ON')

    def test_reject_non_positive_invoice(self):
        with self.assertRaises(sqlite3.IntegrityError):
            self.conn.execute(
                "INSERT INTO invoice(invoice_no,invoice_type,partner_id,invoice_date,"
                "currency_code,amount_orig,rate,amount_base) VALUES"
                "('INV-G-1','OUTPUT',1,'2026-11-01','CNY',0,1000000,0)")
        with self.assertRaises(sqlite3.IntegrityError):
            self.conn.execute(
                "INSERT INTO invoice(invoice_no,invoice_type,partner_id,invoice_date,"
                "currency_code,amount_orig,rate,amount_base) VALUES"
                "('INV-G-2','OUTPUT',1,'2026-11-01','CNY',-5,1000000,-5)")

    def test_normal_service_flow_still_works(self):
        did = self._doc()
        services.create_txn(self.conn, {
            'txn_type': 'RECEIPT', 'partner_id': 1, 'account_id': 1,
            'txn_date': '2026-10-06', 'currency_code': 'CNY', 'amount_orig': '1000',
            'allocations': [{'doc_id': did, 'amount': '1000'}]})
        row = self.conn.execute("SELECT * FROM ar_ap_doc WHERE id=?", (did,)).fetchone()
        self.assertEqual(row['doc_status'], 'SETTLED')
        self.assertEqual(row['settled_orig'], row['amount_orig'])


# ---------------------------------------------------------------- DATA-11 同秒备份
class TestBackupCollision(DataFixBase):
    def test_same_second_backups_do_not_overwrite(self):
        self._doc()
        old = backup._stamp
        backup._stamp = lambda: '20261101-120000'
        try:
            r1 = backup.run(reason='first')
            self.conn.execute(
                "INSERT INTO ar_ap_doc(doc_no,direction,partner_id,doc_date,currency_code,"
                "amount_orig,rate,amount_base) VALUES"
                "('AR202611-10001','AR',1,'2026-11-01','CNY',1000000,1000000,1000000)")
            r2 = backup.run(reason='second')
        finally:
            backup._stamp = old
        self.assertNotEqual(r1['file'], r2['file'])
        # 不硬编码具体后缀：备份目录里若已有同名文件，第一份也会带 -1，
        # 那不是缺陷。这里只要求两份都以同一时间戳开头且互不覆盖。
        self.assertTrue(r1['file'].startswith('books-20261101-120000'), r1['file'])
        self.assertTrue(r2['file'].startswith('books-20261101-120000'), r2['file'])
        # 保留策略按「每天一份」清理同日旧备份，所以最终只保留最新一份；
        # 这里校验最新一份存在，且内容确实包含第二次新增的单据（没被写坏）。
        names = {x['name'] for x in backup.list_files()}
        self.assertIn(r2['file'], names)
        p2 = os.path.join(backup.backup_dir(), r2['file'])
        with zipfile.ZipFile(p2) as z:
            tmp = os.path.join(self.tmp, 'second.db')
            with open(tmp, 'wb') as f:
                f.write(z.read('books.db'))
        c = sqlite3.connect(tmp)
        try:
            self.assertEqual(c.execute("SELECT COUNT(*) c FROM ar_ap_doc").fetchone()[0], 2)
        finally:
            c.close()
            os.remove(tmp)


# ---------------------------------------------------------------- DATA-14 保留策略
class TestPrune(DataFixBase):
    def _touch(self, name):
        path = os.path.join(backup.ensure_dir(), name)
        with open(path, 'wb') as f:
            f.write(b'x')
        return path

    def test_prune_keeps_today_and_uses_filename_time(self):
        now = datetime.datetime.now()
        today = now.strftime('%Y%m%d')
        old_day = (now - datetime.timedelta(days=10)).strftime('%Y%m%d')
        paths = [
            self._touch(f'books-{today}-000001.zip'),
            self._touch(f'books-{today}-235959.zip'),
            self._touch(f'books-{old_day}-000000.zip'),
            self._touch(f'books-{old_day}-120000.zip'),
            self._touch(f'books-{(now + datetime.timedelta(days=2)).strftime("%Y%m%d")}'
                        f'-000000.zip'),
        ]
        # mtime 故意改乱，验证判定不依赖 mtime
        os.utime(paths[0], (0, 0))
        backup._prune(backup.backup_dir())
        left = {x['name'] for x in backup.list_files()}
        self.assertIn(f'books-{today}-000001.zip', left, '今天全部保留')
        self.assertIn(f'books-{today}-235959.zip', left, '今天全部保留')
        future = f'books-{(now + datetime.timedelta(days=2)).strftime("%Y%m%d")}-000000.zip'
        self.assertIn(future, left, '未来时间文件保留')
        # 同日历史份只留最新
        self.assertIn(f'books-{old_day}-120000.zip', left)
        self.assertNotIn(f'books-{old_day}-000000.zip', left)

    def test_prune_does_not_delete_pre_restore(self):
        d = backup.ensure_dir()
        keep = os.path.join(d, 'pre-restore-20200101-000000.zip')
        with open(keep, 'wb') as f:
            f.write(b'x')
        backup._prune(d)
        self.assertTrue(os.path.isfile(keep), 'pre-restore 安全备份不在自动清理范围')


# ---------------------------------------------------------------- DATA-16 get_rate
class TestGetRate(DataFixBase):
    def test_no_future_rate_backfill(self):
        self.conn.execute("INSERT INTO exchange_rate(currency_code,rate_date,rate) "
                          "VALUES('USD','2026-10-01',7200000)")
        self.assertEqual(db.get_rate(self.conn, 'USD', '2026-10-01'), 7200000)
        self.assertEqual(db.get_rate(self.conn, 'USD', '2026-11-05'), 7200000)
        with self.assertRaises(Exception) as ctx:
            db.get_rate(self.conn, 'USD', '2026-01-01')
        self.assertIn('汇率', str(ctx.exception))

    def test_missing_currency_rate_raises(self):
        with self.assertRaises(Exception):
            db.get_rate(self.conn, 'EUR', '2026-11-01')

    def test_base_currency_rate_is_one(self):
        self.assertEqual(db.get_rate(self.conn, 'CNY', '2026-11-01'), 1000000)


# ---------------------------------------------------------------- DATA-20 op_log 清理
class TestOplogPurge(DataFixBase):
    def test_purge_oplog(self):
        self.conn.execute("INSERT INTO op_log(at,user_name,action) "
                          "VALUES('2020-01-01 00:00:00','u','OLD')")
        self.conn.execute("INSERT INTO op_log(at,user_name,action) "
                          "VALUES(datetime('now','localtime'),'u','NEW')")
        n = db.purge_oplog(self.conn, days=730)
        self.assertEqual(n, 1)
        left = [r['action'] for r in self.conn.execute("SELECT action FROM op_log")]
        # 清理动作本身要留痕，否则「删了哪些日志」无从追查
        self.assertEqual(left, ['NEW', 'OPLOG_PURGE'])
        # 兼容位置参数调用（server 用 purge_oplog(conn, 730)）
        self.conn.execute("INSERT INTO op_log(at,user_name,action) "
                          "VALUES('2020-02-02 00:00:00','u','OLD2')")
        self.assertEqual(db.purge_oplog(self.conn, 730), 1)

    def test_oplog_is_append_only(self):
        """哈希链能检出篡改，触发器则应让应用层的改/删直接失败。"""
        db.apply_oplog_guard(self.conn)
        # SQLite 的 BEFORE 触发器只在"确实命中行"时触发，空表 UPDATE/DELETE 不会报错，
        # 所以先落一条日志再试改/删。
        self.conn.execute("INSERT INTO op_log(at,user_name,action) "
                          "VALUES(datetime('now','localtime'),'u','TEST_ROW')")
        with self.assertRaises(sqlite3.IntegrityError):
            self.conn.execute("UPDATE op_log SET detail='tampered' WHERE action='TEST_ROW'")
        with self.assertRaises(sqlite3.IntegrityError):
            self.conn.execute("DELETE FROM op_log WHERE action='TEST_ROW'")
        self.assertEqual(self.conn.execute(
            "SELECT COUNT(*) c FROM op_log WHERE action='TEST_ROW'").fetchone()['c'], 1)

    def test_purge_oplog_zero_days_keeps_recent(self):
        self.conn.execute("INSERT INTO op_log(at,user_name,action) "
                          "VALUES(datetime('now','localtime'),'u','NEW')")
        self.assertGreaterEqual(db.purge_oplog(self.conn, days=0), 0)
        self.assertEqual(self.conn.execute("SELECT COUNT(*) c FROM op_log").fetchone()['c'], 1)


if __name__ == '__main__':
    unittest.main(verbosity=2)
