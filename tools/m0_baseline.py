#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""M0 基线工具：只读归档 + 完整性校验 + CHK 基线扫描。

设计原则：
- 不修改任何源文件，只做「读 zip -> 写归档副本」。
- 以 MANIFEST.json 的 sha256 为唯一权威：zip 内中文文件名可能因编码损坏，
  因此按 sha256 匹配 manifest 路径写盘，保证归档路径正确。
- 所有断言失败只记录，不删除任何文件（M0 允许 CHK 基线失败）。
用法：
  python tools/m0_baseline.py --zip <path> --root <bookslite-personal>
"""
import argparse
import hashlib
import json
import re
import sys
from pathlib import Path
from zipfile import ZipFile

sys.stdout.reconfigure(encoding="utf-8")

CJK = re.compile(r"[\u4e00-\u9fff]")
CREATE_TABLE = re.compile(r"CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([A-Za-z_][A-Za-z0-9_]*)", re.I)


def sha256_bytes(b: bytes) -> str:
    return hashlib.sha256(b).hexdigest()


def sha256_file(p: Path) -> str:
    h = hashlib.sha256()
    with p.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def strip_root(name: str, root_prefix: str) -> str:
    n = name.replace("\\", "/")
    if root_prefix and n.startswith(root_prefix + "/"):
        return n[len(root_prefix) + 1 :]
    return n


def scan_text(path: Path) -> dict:
    text = path.read_text(encoding="utf-8", errors="replace")
    lines = text.splitlines()
    return {
        "path": str(path),
        "lines": len(lines),
        "cjk_lines": sum(1 for ln in lines if CJK.search(ln)),
        "cjk_chars": len(CJK.findall(text)),
    }


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--zip", required=True)
    ap.add_argument("--root", required=True)
    args = ap.parse_args()

    zip_path = Path(args.zip).resolve()
    root = Path(args.root).resolve()
    archive = root / "archive" / "BooksLite-v3.6.1-baseline"
    docs = root / "docs"
    reports = root / "reports"
    for d in (archive, docs, reports):
        d.mkdir(parents=True, exist_ok=True)

    result = {
        "zip": str(zip_path),
        "zip_sha256": sha256_file(zip_path),
        "zip_bytes": zip_path.stat().st_size,
        "archive_dir": str(archive),
        "assertions": {},
        "chk": {},
        "errors": [],
    }

    with ZipFile(zip_path) as zf:
        members = [i for i in zf.infolist() if not i.is_dir()]
        blobs = {i.filename: zf.read(i.filename) for i in members}

        # 定位并解析 MANIFEST
        manifest_name = next((n for n in blobs if n.endswith("MANIFEST.json")), None)
        if not manifest_name:
            result["errors"].append("MANIFEST.json 未找到")
            print(json.dumps(result, ensure_ascii=False, indent=2))
            return 2
        manifest = json.loads(blobs[manifest_name].decode("utf-8"))
        files = manifest.get("files", [])

        # 包根前缀（如 BooksLite-source-v3.6.1-2026-11-14）
        root_prefix = manifest_name.split("/")[0] if "/" in manifest_name else ""

        # 同一 sha256 可能对应多个 manifest 路径（如重复文档），必须全部落盘
        by_hash: dict[str, list[str]] = {}
        for f in files:
            by_hash.setdefault(f["sha256"], []).append(strip_root(f["path"], root_prefix))

        written = {}
        for info in members:
            data = blobs[info.filename]
            h = sha256_bytes(data)
            rels = by_hash.get(h)
            if not rels:
                base = Path(info.filename.replace("\\", "/")).name
                if base == "MANIFEST.json":
                    rels = ["MANIFEST.json"]
                elif base == "README-SOURCE.md":
                    rels = ["README-SOURCE.md"]
                else:
                    rels = ["_unmatched/" + base]
                    result["errors"].append(f"未匹配 manifest 的成员：{info.filename}")
            for rel in rels:
                dest = archive / rel
                dest.parent.mkdir(parents=True, exist_ok=True)
                dest.write_bytes(data)
                written[rel] = {"sha256": h, "bytes": len(data)}

        # 校验：manifest 每个条目都存在且哈希一致
        missing, mismatch = [], []
        for f in files:
            rel = strip_root(f["path"], root_prefix)
            p = archive / rel
            if not p.exists():
                missing.append(rel)
            elif sha256_file(p) != f["sha256"]:
                mismatch.append(rel)

        result["assertions"]["zip_members"] = len(members)
        result["assertions"]["manifest_entries"] = len(files)
        result["assertions"]["archive_files"] = sum(1 for p in archive.rglob("*") if p.is_file())
        result["assertions"]["manifest_missing"] = missing
        result["assertions"]["manifest_mismatch"] = mismatch
        result["assertions"]["members_eq_72"] = len(members) == 72
        result["assertions"]["manifest_eq_70"] = len(files) == 70
        result["assertions"]["hashes_all_ok"] = not missing and not mismatch
        result["assertions"]["no_database_files"] = not any(
            p.suffix.lower() in (".db", ".sqlite", ".sqlite3") for p in archive.rglob("*") if p.is_file()
        )

        # schema 快照 + 表数
        schema_src = archive / "books" / "schema.sql"
        tables = []
        if schema_src.exists():
            schema_text = schema_src.read_text(encoding="utf-8", errors="replace")
            tables = CREATE_TABLE.findall(schema_text)
            (docs / "schema-v18.sql").write_text(schema_text, encoding="utf-8")
            result["assertions"]["schema_sha256"] = hashlib.sha256(
                schema_src.read_bytes()
            ).hexdigest()
            result["assertions"]["schema_tables"] = len(set(tables))
            result["assertions"]["schema_tables_eq_30"] = len(set(tables)) == 30
            result["assertions"]["table_names"] = sorted(set(tables))
        else:
            result["errors"].append("books/schema.sql 未找到")

        # CHK 基线扫描
        static_dir = archive / "books" / "static"
        chk = {"static": [], "counts": {}}
        for name in ("index.html", "app.js", "core.js", "style.css"):
            p = static_dir / name
            if p.exists():
                chk["static"].append(scan_text(p))

        html = (static_dir / "index.html").read_text(encoding="utf-8", errors="replace") if (static_dir / "index.html").exists() else ""
        js = "\n".join(
            (static_dir / n).read_text(encoding="utf-8", errors="replace")
            for n in ("app.js", "core.js")
            if (static_dir / n).exists()
        )
        all_static = html + "\n" + js

        py_text = ""
        for p in (archive / "books").rglob("*.py"):
            py_text += p.read_text(encoding="utf-8", errors="replace") + "\n"

        chk["counts"] = {
            "toLocaleString_zh_CN": len(re.findall(r"toLocaleString\(\s*['\"]zh-CN['\"]", all_static)),
            "html_lang_zh_CN": len(re.findall(r"<html[^>]*lang=['\"]zh-CN['\"]", html, re.I)),
            "Intl_dot": len(re.findall(r"\bIntl\.", all_static)),
            "innerHTML": len(re.findall(r"\.innerHTML\b", all_static)),
            "fetch": len(re.findall(r"\bfetch\s*\(", all_static)),
            "xhr": len(re.findall(r"XMLHttpRequest", all_static)),
            "websocket": len(re.findall(r"\bWebSocket\b", all_static)),
            "sendBeacon": len(re.findall(r"sendBeacon", all_static)),
            "localtime": len(re.findall(r"localtime", py_text)) + len(re.findall(r"localtime", (archive / "books" / "schema.sql").read_text(encoding="utf-8", errors="replace") if (archive / "books" / "schema.sql").exists() else "")),
            "inputError_cjk_blocks": len(re.findall(r"InputError\(\s*f?['\"][^'\"]*" + CJK.pattern, py_text)),
        }
        result["chk"] = chk

    (reports / "chk-baseline-2026-11-14.json").write_text(
        json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8"
    )
    print(json.dumps(result["assertions"], ensure_ascii=False, indent=2))
    print(json.dumps(result["chk"]["counts"], ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
