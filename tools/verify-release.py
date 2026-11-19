#!/usr/bin/env python3
"""发布包独立校验：不依赖项目自身的 ZIP 实现（用标准库 zipfile），逐条比对 reports/release-<ver>.json。

用法：python tools/verify-release.py [--version <版本号>]
不传 --version 时从 package.json 读取。
退出码 0 = 通过；1 = 失败。
"""
import hashlib
import json
import os
import sys
import zipfile


def main() -> int:
    version = None
    argv = sys.argv[1:]
    if "--version" in argv:
        version = argv[argv.index("--version") + 1]
    if not version:
        with open("package.json", encoding="utf-8") as f:
            version = json.load(f)["version"]

    with open("package.json", encoding="utf-8") as f:
        name = json.load(f)["name"]
    zp = f"dist/{name}-{version}.zip"
    man_path = f"reports/release-{version}.json"
    out = {"version": version, "name": name, "zip": zp}

    if not os.path.exists(zp):
        print(json.dumps({"ok": False, "error": f"缺少 {zp}，先运行 node tools/build-release.mjs"}, ensure_ascii=False))
        return 1
    if not os.path.exists(man_path):
        print(json.dumps({"ok": False, "error": f"缺少 {man_path}"}, ensure_ascii=False))
        return 1

    with open(man_path, encoding="utf-8") as f:
        man = json.load(f)

    out["zipBytes"] = os.path.getsize(zp)
    expect = {x["path"]: x["sha256"] for x in man["files"]}
    problems = []

    with zipfile.ZipFile(zp) as z:
        bad_crc = z.testzip()
        out["crcTest"] = bad_crc
        if bad_crc is not None:
            problems.append(f"CRC 损坏：{bad_crc}")
        names = z.namelist()
        out["entries"] = len(names)

        for n in names:
            raw = z.read(n)
            h = hashlib.sha256(raw).hexdigest()
            if n == "RELEASE.json":
                inner = json.loads(raw.decode("utf-8"))
                out["innerVersion"] = inner.get("version")
                out["innerCommit"] = inner.get("commit")
                out["innerDirty"] = inner.get("dirty")
                if inner.get("version") != version:
                    problems.append(f"包内版本 {inner.get('version')} != {version}")
                if inner.get("dirty"):
                    problems.append("包内标记 dirty=true（产物来自未提交的工作区）")
                continue
            if n not in expect:
                problems.append(f"清单外的文件：{n}")
            elif expect[n] != h:
                problems.append(f"哈希不符：{n}")

        missing = [p for p in expect if p not in names]
        for m in missing[:10]:
            problems.append(f"缺少文件：{m}")

    # SHA256SUMS 第一行必须是 zip 自身的哈希
    real_zip_sha = hashlib.sha256(open(zp, "rb").read()).hexdigest()
    out["zipSha256"] = real_zip_sha
    sums_path = "dist/SHA256SUMS.txt"
    if os.path.exists(sums_path):
        with open(sums_path, encoding="utf-8") as f:
            first = f.readline().split()
        if not first or first[0] != real_zip_sha:
            problems.append("SHA256SUMS.txt 第一行与 zip 实际哈希不符")
    else:
        problems.append("缺少 dist/SHA256SUMS.txt")

    # 关键运行期文件必须存在（防止误加忽略规则导致漏打）
    required = [
        "web/index.html", "web/app.mjs", "web/data.mjs", "web/vendor/sql-wasm.js",
        "web/vendor/sql-wasm.wasm", "web/src/app-version.mjs", "web/src/db/schema-sql.mjs",
        "web/src/import/pipeline.mjs", "web/src/export/xlsx-writer.mjs", "web/src/zip/zip-store.mjs",
        "web/sw.js", "tests/vault.test.mjs", "tests/README.md",
        "LICENSE", "README.md", "CHANGELOG.md", "package.json",
    ]
    with zipfile.ZipFile(zp) as z:
        names = set(z.namelist())
    for r in required:
        if r not in names:
            problems.append(f"缺少关键文件：{r}")

    # 产物里绝不能出现数据库、备份、密钥、开发目录——发布包是要分发给别人打开的
    forbidden_suffix = (".db", ".db-journal", ".db-wal", ".db-shm", ".sqlite", ".sqlite3",
                        ".blbk", ".enc", ".totp_key")
    forbidden_prefix = ("data/", "node_modules/", "archive/", "tools/", "reports/", ".tmp/")
    for n in sorted(names):
        if n.endswith(forbidden_suffix):
            problems.append(f"产物含敏感/本地文件：{n}")
        if n.startswith(forbidden_prefix):
            problems.append(f"产物含开发目录：{n}")
        if n.startswith(".env"):
            problems.append(f"产物含环境配置：{n}")

    out["problems"] = problems[:15]
    out["ok"] = not problems
    print(json.dumps(out, ensure_ascii=False, indent=1))
    return 0 if out["ok"] else 1

if __name__ == "__main__":
    sys.exit(main())
