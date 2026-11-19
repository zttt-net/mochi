# M0 基线报告（Baseline）

**日期**：2026-11-14
**阶段**：M0 —— 基线、备份与门禁（**不改业务代码、不改数据库**）
**结论**：✅ **通过**（4 项出口全部达标）

---

## 1. 输入与归档

| 项 | 值 |
|---|---|
| 源码包 | `C:\Users\Mr Jack\WorkBuddy AI\2026-10-31-23-18-41\deliverables\BooksLite-source-v3.6.1-2026-11-14.zip` |
| 包 SHA-256 | `690b1c3e6424027b696eb34f0198783d0e62df15456230d2e7c87563c815697a` |
| 包大小 | 473,267 bytes |
| 归档目录 | `archive/BooksLite-v3.6.1-baseline/`（只读副本，未做任何修改） |
| 归档生成工具 | `tools/m0_baseline.py`（可重复执行，幂等） |

> 归档按 `MANIFEST.json` 的 sha256 反查路径写盘，规避 zip 内中文文件名编码损坏问题；同一哈希对应多个路径时全部落盘（`用户手册.md` 存在重复内容）。

## 2. 完整性断言（全绿）

| 断言 | 期望 | 实测 | 结果 |
|---|---|---|---|
| zip 成员数 | 72 | 72 | ✅ |
| `MANIFEST.files` 条目 | 70 | 70 | ✅ |
| 归档文件数 | 72 | 72 | ✅ |
| manifest 缺失文件 | 0 | 0 | ✅ |
| manifest 哈希不一致 | 0 | 0 | ✅ |
| 归档内无 `.db/.sqlite` | true | true | ✅ |

结论：**归档与原始包逐文件哈希一致，可作为唯一可信基线**。后续任何「源码被改」都可由此检出。

## 3. schema 冻结

- 快照：`docs/schema-v18.sql`
- SHA-256：`74d762446d405e5cbefb80b11a5882b26826e05f3741c1af5bf3c1c31ce1d6fe`
- `CREATE TABLE` 数量：**30**（与团队复核值一致；此前简报的 33 无法复现）

表清单：`account, allocation, app_user, ar_ap_doc, attachment, auth_attempt, cash_txn, category, currency, exchange_rate, export_batch, import_batch, import_log, import_row, invoice, invoice_link, invoice_link_log, login_challenge, master_request, op_log, partner, partner_bank_account, partner_group, password_reset, period_lock, reminder_log, sys_config, totp_recovery, totp_used, user_session`

## 4. CHK 基线（仅记录，允许失败）

> 规则：**M0 只出基线报告，不阻断**；CHK-01~03 自 **M5（i18n）** 起须 0 命中；CHK-04/05 自 **M6/M7** 起须 0 命中。

| 指标 | 基线值 | 目标 |
|---|---|---|
| `toLocaleString('zh-CN')` | **2**（`core.js:18`、`app.js:1442`） | 0 |
| `<html lang="zh-CN">` 硬编码 | **1**（`index.html:2`） | 0 |
| `Intl.` 使用 | **0** | 由 `fmt*` 统一引入 |
| 含中文行 / 总行（index.html） | 32 / 195 | 0 / — |
| 含中文行 / 总行（app.js） | **1284 / 5099**（含注释；UI 中文约 1200 行） | 0 / — |
| 含中文行 / 总行（core.js） | 34 / 259 | 0 / — |
| 含中文行 / 总行（style.css） | 43 / 752 | 0 / — |
| 汉字总数（四个静态文件） | 214 + 10962 + 428 + 394 = **11,998** | — |
| `innerHTML` 使用 | **62**（计划按 60，实测 62，**以此为准**） | 0（改文本节点渲染） |
| `fetch(` | **4** | 0（产物内） |
| `XMLHttpRequest` / `WebSocket` / `sendBeacon` | 0 / 0 / 0 | 0 |
| `localtime` | **64**（schema 24 + `.py` 40） | 0 |
| 服务端 `InputError` 含中文（启发式） | 365 | 0（错误码化） |

机器可读明细：`reports/chk-baseline-2026-11-14.json`

## 5. 已确认决策（2026-11-14）

| 项 | 决策 |
|---|---|
| 源码授权 | **本人自研** → 可自由裁剪/改名/分发；仍需补 `LICENSE` 与第三方许可清单 |
| 金额单位 | **整数分**（缩放因子 100），`decimal_places` 仅展示位 |
| 目标平台 | **Web(PWA) + Android + iOS**，交付顺序 PWA → Android → iOS |
| 脱敏样本 | 按需提供；**M4 前 3 天**索取 |
| 构建链 | **采纳最小 Vite（仅打包，不换框架）**，`app.js` 渐进改造 |

## 6. 登记与未决

| 项 | 状态 |
|---|---|
| 真实业务库备份 | **NA** —— 归档内无 `*.db`，当前无真实库可备份；若你另有生产库，请提供路径，我按同一 SOP 补备份 |
| `LICENSE` | 已建 `LICENSE` 占位（Proprietary / All rights reserved），**版权人与年份待你填写**；若打算开源可换 MIT/Apache-2.0 |
| 第三方依赖许可 | `docs/THIRD-PARTY.md` 已建骨架；**尚未安装任何前端依赖**，引入时逐项登记 |
| iOS 构建环境 | **未确认**（是否有 Mac/Xcode；否则用云端 macOS CI + Apple Developer 账号）——不阻塞 M0–M6 |
| 数据库结构变更 | **无**（M0 不建库、不迁移） |

## 7. 回滚方法

M0 未修改任何业务文件、未创建数据库，回滚无数据风险：

```bash
# 1) 删除归档副本
rm -rf archive/BooksLite-v3.6.1-baseline

# 2) 撤销基线 tag 与提交（若已提交）
git tag -d m0-baseline
git reset --hard <M0 之前的提交或空仓>

# 3) 需要重建基线时重跑（幂等）
python tools/m0_baseline.py \
  --zip "<源码包路径>" --root .
```

## 8. M1 开工门禁核对

| 门禁 | 状态 |
|---|---|
| D（ADR）定稿 | ⚠️ 待你确认采纳 D1（SQL.js 双槽）/ D2（v1 重编号）/ D3（后端退役） |
| P-10 构建链 | ✅ 已确认（最小 Vite） |
| up/down 执行器 + 强制备份钩子 | ⏳ M1 同批交付（不得先建表后补迁移） |
| CI 强制阻断（备份/哈希/integrity_check） | ⏳ M1 交付时落地 |

> 下一步：你确认 ADR 三条后，进入 M1（数据层 + 最小记账闭环）。
