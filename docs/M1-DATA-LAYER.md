# M1 数据层完成报告（第一批）

**日期**：2026-11-14
**范围**：schema v1 + 迁移 up/down + 领域层（金额/时间）+ A/B 双槽状态机 + CI 门禁
**未包含**：仓储 CRUD、列表/筛选/搜索、月度统计、UI 页面（M1 第二批）

---

## 1. 交付文件

| 文件 | 作用 |
|---|---|
| `src/db/schema/v1.sql` | 本地库 v1：11 表 + 索引 + CHECK 约束 |
| `src/db/schema/v1.down.sql` | v1 降级脚本（与 up 严格成对） |
| `src/db/migrations.mjs` | 迁移注册表 + `plan(from,to)`（含回滚、缺版报错） |
| `src/db/slots.mjs` | IndexedDB A/B 双槽 + meta 指针原子切换（存储可注入） |
| `src/db/backup-gate.mjs` | 改库前备份门禁（缺 sha256 / 完整性未确认即阻断） |
| `src/domain/money.mjs` | 整数分解析/加法/求和/格式化（零浮点） |
| `src/domain/time.mjs` | UTC ISO + 本地日历日 + 时区偏移 + 月份键 |
| `tools/verify_schema.py` | 真实 SQLite 校验 schema 与约束（19 项） |
| `tools/check-backup.mjs` | 备份门禁 CLI（`--strict` 用于发布） |
| `tests/*.test.mjs` | 5 个测试文件、26 项用例 |
| `.github/workflows/ci.yml` | CI：schema 校验 → 单测 → 发布 tag 强制备份门禁 |

## 2. 关键不变量（已测试）

| 不变量 | 验证方式 | 结果 |
|---|---|---|
| 金额只以整数分存储，缩放因子恒 100 | `parseYuanToCents` 6 组边界 + 拒绝 >2 位小数 | ✅ |
| 拒绝静默舍入 / 科学计数 / 负数（未显式允许） | 单测断言抛错码 | ✅ |
| 转账必须一条记录、`from ≠ to`、无分类 | SQLite CHECK 实测 | ✅ |
| 金额必须 > 0 | SQLite CHECK 实测 | ✅ |
| 支出不得带 `to_account_id`、收入不得带 `from_account_id` | SQLite CHECK 实测 | ✅ |
| 软删除后可重新导入同一 fingerprint | 部分唯一索引 `WHERE deleted_at IS NULL` 实测 | ✅ |
| 软删除默认过滤但底层行仍在 | `COUNT(*)` vs `COUNT(*) WHERE deleted_at IS NULL` | ✅ |
| down 脚本可完整回退 | 执行后业务表数 = 0 | ✅ |
| 迁移缺版/缺 down 必须报错 | `plan()` 与 `validateRegistry()` 单测 | ✅ |
| 双槽首个写入不覆盖、指针最后切换 | `SlotStore` 单测（含「指针写入失败仍读旧快照」） | ✅ |
| 两槽都损坏必须抛错、不返回空库 | 单测 `ALL_SLOTS_CORRUPT` | ✅ |
| 备份门禁缺任一要素即阻断 | 5 项断言 | ✅ |

## 3. 验证结果

```
npm run verify:schema   → 19/19 checks ok, exit 0
npm test                → 26 tests, 26 pass, 0 fail
node tools/check-backup.mjs（开发态）→ 放行（发布须 --strict 且有备份）
```

## 4. 与计划的对应

- 覆盖 G.1 中 M1 的：整数分、UTC+`txn_date`+`tz_id`+`tz_offset_minutes`、`deleted_at` 软删除、单条 transfer、二级分类、11 张表、up/down 执行器、强制备份钩子（CI 可阻断）。
- 尚未覆盖：账户/分类/交易 CRUD 仓储、列表筛选（按月/账户/分类/搜索）、月度统计、7 个 hash 页面、`route()` 白名单收缩、企业调用点解耦（新工程无企业表，等价于「不移植」）。

## 5. 回滚

```bash
git revert <本次提交>
# 若已建用户库：先备份 -> 执行 src/db/schema/v1.down.sql（空库）或恢复备份
```

## 6. 存储接入（SQL.js 已完成）

- `web/data.mjs`：SQL.js(SQLite WASM) 建库/迁移/查询/写入；启动时从 IndexedDB 活动槽载入二进制，写入后 `db.export()` 提交到备用槽并原子切换指针。
- `web/idb-slots.mjs`：IndexedDB A/B 双槽（异步版），校验和用 SHA-256；两槽损坏抛 `ALL_SLOTS_CORRUPT`，绝不返回空库。
- 迁移：启动读 `PRAGMA user_version`，按注册表逐版执行 `v1.sql`/`v2.sql`，完成后提交快照。
- UI：7 页可用；「数据」页显示 schema 版本与记录数，并提供加密备份/恢复入口。

**实测**：重启浏览器（同 profile）后支出仍为 ¥231.16；`integrity_check=ok`；控制台 0 错误。

**加固（同批）**：启动期不再 fetch（schema SQL 代码化）；`web/leader-lock.mjs` 单写者选举，第二标签只读、主标签关闭后自动接管。

## 7. 下一步

- M3：银行解析器 + 预览/回执（依赖已备：`external_ref`、`import_*` 表）。
- M2 已并行完成，见 `docs/M2-MIGRATION-BACKUP.md`。
