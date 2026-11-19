# 迁移与变更日志（MIGRATION_LOG）

> 规则（来自 M0 基线）：
> 1. 任何 schema / 数据变更前，**必须先备份**（导出当前槽二进制 + `PRAGMA integrity_check='ok'` + 记录 sha256）。
> 2. 每个 `up(vN→vN+1)` 必须配 `down(vN+1→vN)`，二者均非空。
> 3. 迁移在**备用槽**执行，成功后原子切换 `meta` 指针；失败时指针不切换、旧槽数据不变。
> 4. 本文件为**唯一**变更台账，禁止只改代码不登记。

| # | 日期 | 版本 | 类型 | 变更摘要 | 备份 | 回滚方式 | 执行人 |
|---|------|------|------|----------|------|----------|--------|
| 1 | 2026-11-14 | M0 / schema v18（源） | 基线（**无 schema / 无数据变更**） | 只读归档 BooksLite v3.6.1（72 文件 / MANIFEST 70 项，哈希全一致）；冻结 `docs/schema-v18.sql`（30 表）；建立 CHK 基线报告；建立 git 基线 tag `m0-baseline` | 无需备份（未触碰数据库、未改业务代码） | 删除 `archive/BooksLite-v3.6.1-baseline`，`git tag -d m0-baseline`，`git reset --hard` 到基线前提交 | 主理人 |
| 2 | 2026-11-14 | v0 → v1（**本地新库定义**） | schema（**仅定义空库；未创建用户库、未写入任何用户数据**） | 新增 11 表 + 索引 + CHECK 约束；`up`(`src/db/schema/v1.sql`) 与 `down`(`v1.down.sql`) 成对；`tools/verify_schema.py` 19 项校验全绿（含转账 from≠to、金额>0、方向 CHECK、部分唯一索引、软删后可重做、down 清空） | 无需备份（当前不存在用户库；首次建库在 M1 收口时按 G.0 先备份） | 执行 `v1.down.sql`（空库）或 `git revert`；用户库回退一律走备份恢复，不直接跑 down 删数据 | 主理人 |

| 3 | 2026-11-14 | M3 / M4（**无 schema 变更**） | 功能（导入内核 + 落库/撤销），复用 v1 既有 `import_batch` / `import_row` / `import_log` 与 `txn.import_hash` | 新增 `src/import/*`（encoding/csv/xlsx-reader/normalize/profiles/pipeline）、`web/data.mjs` 六个导入门面、数据页导入面板、三类脱敏 fixture、`tools/ui-import-verify.mjs`；**明确不含 OCR/PDF**；运行期零新增第三方依赖（`xlsx@0.18.5` 已因高危漏洞卸载） | 无需备份（未改表结构、未迁移数据） | `git revert` 本里程碑提交；已导入的账目如需撤销，用面板「撤销本批次」（软删除），不改库结构 | 主理人 |
| 4 | 2026-11-14 | M5（**无 schema 变更**） | 功能（导出） | 新增 `src/export/*`（csv-writer / xlsx-writer / ledger-rows）与 `src/db/export-plan.mjs`；复用 v1 既有 `export_batch` 表记录批次；自研 XLSX 写入（ZIP store + 最小 OOXML + CRC32），**零新增第三方依赖**；导出为明文文件，全程无网络请求 | 无需备份（未改表结构） | `git revert` 本里程碑提交；已导出到用户磁盘的文件不受代码回滚影响 | 主理人 |
| 5 | 2026-11-15 | v2 → v3（M8） | schema（**`txn` 整表重建**） | 新增 `REFUND` 类型与可空 `refund_of_txn_id`。SQLite 不能 ALTER CHECK，故走「建 `txn_v3` → 搬行 → 删旧表 → 改名 → 重建 12 个索引」；up = `src/db/schema/v3.sql`，down = `v3.down.sql`（**有损**：REFUND 转写为 INCOME 以保住行与金额）。同步：`migrations.mjs` 注册 v3、`schema-sql.mjs` 重新生成、`verify_schema.py` 扩到 62 项（含 v2→v3→v2 往返、REFUND 方向 CHECK、重建后 `external_ref` 取值与索引不丢） | 迁移前由 `migrateTo()` 自动写 IndexedDB `safety:pre-migrate-v<N>` 安全快照（含 sha256），**备份失败即中止升级**；迁移后 `PRAGMA integrity_check='ok'` | 优先恢复安全快照；兜底执行 `v3.down.sql`（有损，须先备份）；代码层 `git revert` 本里程碑提交 | 主理人 |
| 6 | 2026-11-15 | v0.4.0 → v0.5.0（V1） | **存储格式**（**无 schema 变更**，仍 v3） | 新增账本锁屏与本地整库加密：`PBKDF2(210k)` → `AES-GCM-256` 的 LVLT1 容器；IndexedDB 键从无前缀 `meta` / `slot:A` / `slot:B` / `safety:*` 改为 `<vaultId>:` 命名空间且全部密文；新增 `vaults` 清单（仅 id/名称/salt/verifier）。设计见 `docs/V1-VAULT.md` | 创建第一个账本时 `adoptLegacy()` 先把旧明文逐条加密写入新命名空间，**成功后**才删旧键；`src/vault/registry.mjs` 判断依据是无前缀 `meta` 是否还在 | 数据层：`git revert` 回 0.4.0 后旧明文库已不存在，需先用 0.5.0 导出 `.blbk` 备份再在 0.4.0 恢复；代码层 `git revert` 本里程碑提交。升级前建议先做一次加密备份 | 主理人 |

---

## 待登记（后续里程碑）

| 里程碑 | 预期变更 | 备注 |
|---|---|---|
| M1 | 新建本地库 v1（11 表）；`schema_version` 表；up/down 执行器；软删除 `deleted_at` | 首个结构变更，**必须同批**交付 up/down 与备份钩子 |
| M2 | 迁移演练（v1→v2→v1）；加密备份/恢复；跨设备 `K_db→K_bk` 流程 | 备份格式为 WebCrypto AES-GCM，不沿用 BLENC1/Fernet |
| M3 | 导入批次/行/模板表；软删除式撤销 | 无 `DELETE FROM` 物理删除 |
| M4 | 支付宝/微信 profile 与 fixture | 依赖三类脱敏样本 |
| M5 | 无 schema 变更（i18n） | 语言包为静态资源 |
| M6 | 无 schema 变更（PWA） | SW/manifest 为静态资源 |
| M7 | Capacitor 打包；导出前端化 | 原生工程为新增目录 |

---

## 变更模板（复制使用）

```
| # | YYYY-MM-DD | vN→vN+1 | schema / data / config | 变更摘要 | 备份文件路径 + sha256 + integrity_check 结果 | down 脚本路径 / 恢复步骤 | 执行人 |
```
