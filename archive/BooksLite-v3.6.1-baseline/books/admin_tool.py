#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""离线运维工具：管理员被锁在门外时的最后一条路。

**必须停服执行**。它会直接改库、绕开在线鉴权，服务在跑的时候改会撞写锁。

用法：
    python admin_tool.py list-users
    python admin_tool.py reset-password admin
    python admin_tool.py reset-password admin --password 'Xxxx1234'
    python admin_tool.py reset-2fa admin
    python admin_tool.py unlock admin

多账套环境下用 --ledger 指定账套（默认 main）：
    python admin_tool.py --ledger 2026 reset-password admin
"""
import argparse
import getpass
import os
import sys

import auth
import control
import db


def _bootstrap(data_dir, ledger):
    if data_dir:
        db.set_data_root(data_dir)
    if db.SINGLE_MODE:
        return '单账套'
    lg = control.get(ledger) if ledger else control.default_ledger()
    if not lg:
        raise SystemExit(f'账套 {ledger or "(默认)"} 不存在')
    db.set_current(lg['path'])
    return f"{lg['name']}（{lg['code']}）"


def _user(conn, login):
    row = conn.execute("SELECT * FROM app_user WHERE login=?",
                       ((login or '').strip().lower(),)).fetchone()
    if not row:
        raise SystemExit(f'用户 {login} 不存在')
    return row


def main(argv=None):
    ap = argparse.ArgumentParser(description='BooksLite 离线运维工具（需停服执行）')
    ap.add_argument('--data-dir', default=os.environ.get('BOOKS_DATA_DIR'),
                    help='数据目录，默认取 BOOKS_DATA_DIR 或 books/data')
    ap.add_argument('--ledger', default='main', help='账套编码，默认 main')
    sub = ap.add_subparsers(dest='cmd', required=True)
    sub.add_parser('list-users', help='列出账号')
    p = sub.add_parser('reset-password', help='重置密码并强制下次登录修改')
    p.add_argument('login')
    p.add_argument('--password', help='不传则交互输入')
    p = sub.add_parser('reset-2fa', help='清除双因素密钥与恢复码')
    p.add_argument('login')
    p = sub.add_parser('unlock', help='清除登录失败锁定计数')
    p.add_argument('login')
    args = ap.parse_args(argv)

    where = _bootstrap(args.data_dir, args.ledger)
    print(f'账套: {where}')
    conn = db.connect()
    try:
        if args.cmd == 'list-users':
            rows = conn.execute(
                "SELECT login,name,role,is_active,must_change_pwd,totp_enabled,last_login_at "
                "FROM app_user ORDER BY id").fetchall()
            print(f'{"登录名":<20}{"姓名":<14}{"角色":<10}{"状态":<6}{"2FA":<6}最近登录')
            for r in rows:
                print(f"{r['login']:<20}{r['name']:<14}{r['role']:<10}"
                      f"{'启用' if r['is_active'] else '停用':<6}"
                      f"{'已启用' if r['totp_enabled'] else '未启用':<6}"
                      f"{r['last_login_at'] or '-'}")
            return 0

        row = _user(conn, args.login)
        conn.execute('BEGIN IMMEDIATE')
        try:
            if args.cmd == 'reset-password':
                pwd = args.password or getpass.getpass('新密码（至少 8 位，含字母和数字）：')
                auth.set_password(conn, row['id'], pwd)
                conn.execute("UPDATE app_user SET must_change_pwd=1 WHERE id=?", (row['id'],))
                n = conn.execute("DELETE FROM user_session WHERE user_id=?",
                                 (row['id'],)).rowcount
                db.log_op(conn, 'cli', 'PWD_RESET', 'USER', row['id'],
                          f'离线重置，吊销会话 {n} 个')
                msg = f"已重置 {row['login']} 的密码，下次登录需修改；已吊销 {n} 个会话"
            elif args.cmd == 'reset-2fa':
                # 库里的 totp_secret 现在是 Fernet 密文（enc:v1:），这里直接清空，
                # 不需要（也不该）解密；同时清掉防重放记录，重置后同一时间步可立即绑定。
                conn.execute("UPDATE app_user SET totp_secret=NULL, totp_enabled=0, "
                             "totp_confirmed_at=NULL WHERE id=?", (row['id'],))
                conn.execute("DELETE FROM totp_recovery WHERE user_id=?", (row['id'],))
                conn.execute("DELETE FROM totp_used WHERE user_id=?", (row['id'],))
                n = conn.execute("DELETE FROM user_session WHERE user_id=?",
                                 (row['id'],)).rowcount
                db.log_op(conn, 'cli', 'TOTP_RESET', 'USER', row['id'],
                          f'离线重置，吊销会话 {n} 个')
                msg = f"已清除 {row['login']} 的双因素，已吊销 {n} 个会话"
            else:  # unlock
                keys = (f'%|{row["login"]}', f'totp|{row["id"]}',
                        f'totp_enable|{row["id"]}')
                n = conn.execute("DELETE FROM auth_attempt WHERE key LIKE ? "
                                 "OR key=? OR key=?", keys).rowcount
                db.log_op(conn, 'cli', 'UNLOCK', 'USER', row['id'], f'清除 {n} 条失败计数')
                msg = f"已清除 {row['login']} 的 {n} 条登录/验证码失败记录"
            conn.execute('COMMIT')
        except Exception:
            conn.execute('ROLLBACK')
            raise
        print(msg)
        print('请重启服务后生效。')
        return 0
    finally:
        conn.close()


if __name__ == '__main__':
    sys.exit(main())
