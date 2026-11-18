#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""用真实 SQLite 校验 schema v1/v2/v3 与 down 脚本（不依赖前端依赖）。

校验项：
1. v1.sql 可执行，生成 11 张业务表与关键索引（含部分唯一索引）
2. 金额/转账/方向 三类 CHECK 约束真实生效
3. 软删除 + 部分唯一索引：软删后可重新导入同一 fingerprint
4. 四出口过滤口径可落地（deleted_at IS NULL 计数）
5. v2 up/down、v3 up/down 成对可执行，v3 整表重建后行/列/索引/取值不丢
6. v3 的 REFUND 方向约束与 refund_of_txn_id 约束真实生效
7. v1.down.sql 可执行，业务表全部移除
失败即退出码 1。
"""
import json
import sqlite3
import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8")

ROOT = Path(__file__).resolve().parents[1]
V1 = ROOT / "src/db/schema/v1.sql"
DOWN = ROOT / "src/db/schema/v1.down.sql"
V2 = ROOT / "src/db/schema/v2.sql"
DOWN2 = ROOT / "src/db/schema/v2.down.sql"
V3 = ROOT / "src/db/schema/v3.sql"
DOWN3 = ROOT / "src/db/schema/v3.down.sql"

TXN_INDEXES_V3 = (
    "idx_txn_occurred", "idx_txn_date", "idx_txn_from", "idx_txn_to",
    "idx_txn_category", "idx_txn_type", "idx_txn_status", "idx_txn_deleted",
    "idx_txn_month_cat", "idx_txn_refund_of", "uq_txn_import_hash", "uq_txn_idem",
)

EXPECTED_TABLES = {
    "schema_version", "account", "category", "txn", "import_batch", "import_row",
    "import_log", "export_batch", "op_log", "app_meta", "device_lock",
}

results = {"checks": [], "errors": []}


def check(name, ok, detail=""):
    results["checks"].append({"name": name, "ok": bool(ok), "detail": detail})
    if not ok:
        results["errors"].append(f"{name}: {detail}")


def tables(conn):
    return {
        r[0] for r in conn.execute(
            "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'"
        )
    }


def main():
    if not V1.exists() or not DOWN.exists():
        print(json.dumps({"error": "schema 文件缺失"}, ensure_ascii=False))
        return 2
    v1_sql = V1.read_text(encoding="utf-8")
    down_sql = DOWN.read_text(encoding="utf-8")
    v2_sql = V2.read_text(encoding="utf-8")
    down2_sql = DOWN2.read_text(encoding="utf-8")
    v3_sql = V3.read_text(encoding="utf-8")
    down3_sql = DOWN3.read_text(encoding="utf-8")
    check("v1.sql 非空", len(v1_sql) > 500, f"{len(v1_sql)} chars")
    check("v1.down.sql 非空（up/down 成对）", len(down_sql) > 100, f"{len(down_sql)} chars")
    check("v3.sql 非空（up/down 成对）", len(v3_sql) > 500 and len(down3_sql) > 500,
          f"{len(v3_sql)}/{len(down3_sql)} chars")

    conn = sqlite3.connect(":memory:")
    conn.execute("PRAGMA foreign_keys=ON")

    # 1. up
    try:
        conn.executescript(v1_sql)
        check("v1.sql 执行成功", True)
    except Exception as e:  # noqa: BLE001
        check("v1.sql 执行成功", False, str(e))
        print(json.dumps(results, ensure_ascii=False, indent=2))
        return 1

    t = tables(conn)
    check("业务表数量 = 11", len(t) == 11, f"actual={len(t)} {sorted(t)}")
    check("表名与设计一致", t == EXPECTED_TABLES, f"missing={EXPECTED_TABLES - t} extra={t - EXPECTED_TABLES}")

    idx = {r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type='index'")}
    for name in ("uq_txn_import_hash", "uq_txn_idem", "idx_txn_deleted", "idx_txn_date"):
        check(f"索引存在 {name}", name in idx)

    now = "2026-11-14T09:00:00.000Z"
    conn.execute("INSERT INTO account(id,name,type,currency_code,opening_balance_cents,created_at_utc,updated_at_utc) VALUES ('a1','现金','CASH','CNY',0,?,?)", (now, now))
    conn.execute("INSERT INTO account(id,name,type,currency_code,opening_balance_cents,created_at_utc,updated_at_utc) VALUES ('a2','银行卡','BANK','CNY',100000,?,?)", (now, now))
    conn.execute("INSERT INTO category(id,name,direction,created_at_utc,updated_at_utc) VALUES ('c1','餐饮','OUT',?,?)", (now, now))
    conn.execute("INSERT INTO category(id,name,parent_id,direction,created_at_utc,updated_at_utc) VALUES ('c2','午餐','c1','OUT',?,?)", (now, now))

    # 合法支出
    conn.execute(
        "INSERT INTO txn(id,type,amount_cents,from_account_id,category_id,occurred_at_utc,txn_date,created_at_utc,updated_at_utc)"
        " VALUES ('t1','EXPENSE',3250,'a1','c2',?,?,?,?)", (now, "2026-11-14", now, now))
    check("合法支出可写入", True)

    # 合法转账
    conn.execute(
        "INSERT INTO txn(id,type,amount_cents,from_account_id,to_account_id,occurred_at_utc,txn_date,created_at_utc,updated_at_utc)"
        " VALUES ('t2','TRANSFER',10000,'a2','a1',?,?,?,?)", (now, "2026-11-14", now, now))
    check("合法转账（一条记录含 from/to）可写入", True)

    # 非法：转账 from=to
    try:
        conn.execute(
            "INSERT INTO txn(id,type,amount_cents,from_account_id,to_account_id,occurred_at_utc,txn_date,created_at_utc,updated_at_utc)"
            " VALUES ('t3','TRANSFER',100,'a1','a1',?,?,?,?)", (now, "2026-11-14", now, now))
        check("转账 from=to 被拒绝", False, "未触发 CHECK")
    except sqlite3.IntegrityError:
        check("转账 from=to 被拒绝", True)

    # 非法：金额为 0
    try:
        conn.execute(
            "INSERT INTO txn(id,type,amount_cents,from_account_id,occurred_at_utc,txn_date,created_at_utc,updated_at_utc)"
            " VALUES ('t4','EXPENSE',0,'a1',?,?,?,?)", (now, "2026-11-14", now, now))
        check("amount_cents=0 被拒绝", False, "未触发 CHECK")
    except sqlite3.IntegrityError:
        check("amount_cents=0 被拒绝", True)

    # 非法：支出带了 to_account
    try:
        conn.execute(
            "INSERT INTO txn(id,type,amount_cents,from_account_id,to_account_id,occurred_at_utc,txn_date,created_at_utc,updated_at_utc)"
            " VALUES ('t5','EXPENSE',100,'a1','a2',?,?,?,?)", (now, "2026-11-14", now, now))
        check("支出带 to_account 被拒绝", False, "未触发 CHECK")
    except sqlite3.IntegrityError:
        check("支出带 to_account 被拒绝", True)

    # 部分唯一索引：软删后可重做
    conn.execute("UPDATE txn SET import_hash='fp1' WHERE id='t1'")
    try:
        conn.execute(
            "INSERT INTO txn(id,type,amount_cents,from_account_id,occurred_at_utc,txn_date,import_hash,created_at_utc,updated_at_utc)"
            " VALUES ('t6','EXPENSE',999,'a1',?,?, 'fp1',?,?)", (now, "2026-11-14", now, now))
        check("重复 fingerprint 被拒绝", False, "未触发唯一索引")
    except sqlite3.IntegrityError:
        check("重复 fingerprint 被拒绝", True)

    conn.execute("UPDATE txn SET deleted_at=? WHERE id='t1'", (now,))
    conn.execute(
        "INSERT INTO txn(id,type,amount_cents,from_account_id,occurred_at_utc,txn_date,import_hash,created_at_utc,updated_at_utc)"
        " VALUES ('t7','EXPENSE',999,'a1',?,?, 'fp1',?,?)", (now, "2026-11-14", now, now))
    check("软删除后可重新导入同一 fingerprint（部分唯一索引生效）", True)

    # 四出口口径：deleted_at IS NULL
    live = conn.execute("SELECT COUNT(*) FROM txn WHERE deleted_at IS NULL").fetchone()[0]
    total = conn.execute("SELECT COUNT(*) FROM txn").fetchone()[0]
    # 预期：t1(已软删) + t2 + t7 = 3 行；存活 2 行
    check("软删除默认过滤（live < total 且底层行仍在）", total == 3 and live == 2, f"live={live} total={total}")

    # 4b. v2 up：结构变更 + 数据保留
    try:
        conn.executescript(v2_sql)
        cols = {r[1] for r in conn.execute("PRAGMA table_info(txn)")}
        check("v2 新增 txn.external_ref", "external_ref" in cols)
        idx2 = {r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type='index'")}
        check("v2 新增 idx_txn_month_cat", "idx_txn_month_cat" in idx2)
        conn.execute("UPDATE txn SET external_ref='BANK-001' WHERE id='t2'")
        check("v2 可写入 external_ref", True)
    except Exception as e:  # noqa: BLE001
        check("v2 up 执行", False, str(e))

    # 4c. v3 up：txn 整表重建，新增 REFUND 类型与 refund_of_txn_id
    try:
        conn.executescript(v3_sql)
        check("v3.sql 执行成功（txn 整表重建）", True)
    except Exception as e:  # noqa: BLE001
        check("v3.sql 执行成功（txn 整表重建）", False, str(e))
        print(json.dumps(results, ensure_ascii=False, indent=2))
        return 1

    txn_sql = conn.execute("SELECT sql FROM sqlite_master WHERE name='txn'").fetchone()[0]
    check("v3 type 枚举含 REFUND", "'REFUND'" in txn_sql)
    check("v3 重建后不残留中间表名 txn_v3", "txn_v3" not in txn_sql)
    cols3 = {r[1] for r in conn.execute("PRAGMA table_info(txn)")}
    check("v3 新增 refund_of_txn_id", "refund_of_txn_id" in cols3)
    check("v3 保留 external_ref 列", "external_ref" in cols3)
    idx3 = {r[0] for r in conn.execute(
        "SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='txn'")}
    for name in TXN_INDEXES_V3:
        check(f"v3 重建索引 {name}", name in idx3)
    check("v3 迁移不丢行", conn.execute("SELECT COUNT(*) FROM txn").fetchone()[0] == 3)
    check("v3 迁移保留 external_ref 取值",
          conn.execute("SELECT external_ref FROM txn WHERE id='t2'").fetchone()[0] == "BANK-001")

    ins = ("INSERT INTO txn(id,type,amount_cents,from_account_id,to_account_id,category_id,"
           "refund_of_txn_id,occurred_at_utc,txn_date,created_at_utc,updated_at_utc)"
           " VALUES (?,?,?,?,?,?,?,?,?,?,?)")
    conn.execute(ins, ("e1", "EXPENSE", 4500, "a1", None, "c2", None, now, "2026-11-10", now, now))
    check("v3 支出可写入", True)
    conn.execute(ins, ("r1", "REFUND", 1500, None, "a1", "c2", "e1", now, "2026-11-11", now, now))
    check("v3 退款（关联原支出）可写入", True)
    conn.execute(ins, ("r2", "REFUND", 500, None, "a1", None, None, now, "2026-11-12", now, now))
    check("v3 退款（不关联原支出）可写入", True)

    for label, args in [
        ("v3 退款带 from_account 被拒绝", ("rx1", "REFUND", 100, "a1", "a2", None, None, now, "2026-11-13", now, now)),
        ("v3 退款缺 to_account 被拒绝", ("rx2", "REFUND", 100, None, None, None, None, now, "2026-11-13", now, now)),
        ("v3 非退款挂 refund_of 被拒绝", ("ex1", "EXPENSE", 100, "a1", None, "c2", "e1", now, "2026-11-13", now, now)),
        ("v3 退款关联自己 被拒绝", ("rx3", "REFUND", 100, None, "a1", None, "rx3", now, "2026-11-13", now, now)),
        ("v3 未知类型被拒绝", ("xx1", "BOGUS", 100, None, "a1", None, None, now, "2026-11-13", now, now)),
    ]:
        try:
            conn.execute(ins, args)
            check(label, False, "未触发 CHECK")
        except sqlite3.IntegrityError:
            check(label, True)

    # 口径：净支出 = 支出 − 退款（docs/M8-ANALYSIS.md §1）
    # 此时存活的 EXPENSE 是 t7(999，软删后重导的那笔) + e1(4500)；退款 r1+r2 = 2000
    exp_sum = conn.execute(
        "SELECT COALESCE(SUM(amount_cents),0) FROM txn WHERE deleted_at IS NULL AND type='EXPENSE'"
    ).fetchone()[0]
    ref_sum = conn.execute(
        "SELECT COALESCE(SUM(amount_cents),0) FROM txn WHERE deleted_at IS NULL AND type='REFUND'"
    ).fetchone()[0]
    check("v3 存活支出合计 = 5499（t7 999 + e1 4500）", exp_sum == 5499, f"exp={exp_sum}")
    check("v3 存活退款合计 = 2000（r1 1500 + r2 500）", ref_sum == 2000, f"ref={ref_sum}")
    net = conn.execute(
        "SELECT SUM(CASE WHEN type='EXPENSE' THEN amount_cents WHEN type='REFUND' THEN -amount_cents"
        " ELSE 0 END) FROM txn WHERE deleted_at IS NULL AND type IN ('EXPENSE','REFUND')"
    ).fetchone()[0]
    check("v3 退款冲减支出（净支出 = 支出 − 退款）", net == exp_sum - ref_sum, f"net={net}")

    # 4d. v3 down：REFUND 降级为 INCOME，结构回到 v2
    try:
        conn.executescript(down3_sql)
        cols4 = {r[1] for r in conn.execute("PRAGMA table_info(txn)")}
        check("v3 down 移除 refund_of_txn_id", "refund_of_txn_id" not in cols4)
        txn_sql2 = conn.execute("SELECT sql FROM sqlite_master WHERE name='txn'").fetchone()[0]
        check("v3 down type 枚举不含 REFUND", "'REFUND'" not in txn_sql2)
        check("v3 down 不丢行（退款降级为收入）",
              conn.execute("SELECT COUNT(*) FROM txn").fetchone()[0] == 6)
        check("v3 down 退款行变为 INCOME",
              conn.execute("SELECT COUNT(*) FROM txn WHERE id IN ('r1','r2') AND type='INCOME'").fetchone()[0] == 2)
        idx4 = {r[0] for r in conn.execute(
            "SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='txn'")}
        check("v3 down 移除 idx_txn_refund_of", "idx_txn_refund_of" not in idx4)
        check("v3 down 保留 idx_txn_month_cat", "idx_txn_month_cat" in idx4)
    except Exception as e:  # noqa: BLE001
        check("v3 down 执行", False, str(e))

    # 4e. v2 down：移除列与索引，数据行保留
    try:
        conn.executescript(down2_sql)
        cols2 = {r[1] for r in conn.execute("PRAGMA table_info(txn)")}
        check("v2 down 移除 external_ref", "external_ref" not in cols2)
        idx5 = {r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type='index'")}
        check("v2 down 移除 idx_txn_month_cat", "idx_txn_month_cat" not in idx5)
        check("v2 down 后数据保留", conn.execute("SELECT COUNT(*) FROM txn").fetchone()[0] == 6)
    except Exception as e:  # noqa: BLE001
        check("v2 down 执行", False, str(e))

    # 5. down
    try:
        conn.executescript(down_sql)
        remain = tables(conn)
        check("v1.down.sql 执行成功", True)
        check("down 后业务表全部移除", remain == set(), f"remain={sorted(remain)}")
    except Exception as e:  # noqa: BLE001
        check("v1.down.sql 执行成功", False, str(e))

    conn.close()
    results["ok"] = not results["errors"]
    print(json.dumps(results, ensure_ascii=False, indent=2))
    return 0 if results["ok"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
