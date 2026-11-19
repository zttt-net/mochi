# 麻薯账本（Mochi）· 个人/家庭离线记账

**当前版本：v0.8.0（修订版本）** · 变更见 [CHANGELOG.md](./CHANGELOG.md)

由 BooksLite v3.6.1 裁剪而来的个人记账应用。第一阶段目标：**离线优先的 Web(PWA) + Windows 桌面 + Android + iOS**，单机本地库为账务唯一 source of truth，中英双语，支持支付宝/微信/银行账单导入。

> **v0.7.0 起提供 Windows 桌面版（exe），v0.7.1 定名「麻薯账本（Mochi）」**：双击即用，不需要装 .NET / VC++ / WebView2 / Node，
> 也不需要管理员权限；零联网、零遥测。安装说明与设计细节见 [docs/DESKTOP.md](./docs/DESKTOP.md)。
> Web 版与桌面版**双轨保留**，靠 `.blbk` 互通。

## 源码合并记录（2026-11-18）

> 本节记录一次**源码级合并**，**不改名、不改版本号、不重新出安装包**：
> 本站仍是麻薯账本（Mochi）v0.7.1，`downloads/` 下的两个 exe 与校验和保持原样。
> 合入的是以下三项本站原先没有的功能源码（来自另一开发分支的功能成果）：

- **登录页账本名下拉 + 「记住账本名」**：多账本用下拉选择，单账本禁用；勾选后只在
  `localStorage` 存 `vaultId`，不存名称、不存口令，随时可取消；另有口令显示/隐藏切换
- **`bl-*` 组件库**：8 个 light DOM 自定义元素（button/dialog/empty-state/field/badge/
  toast/segmented/progress-bar）+ 示例页 `web/components-demo.html`，零依赖零构建
- **组件库接入分析页**：储蓄率进度条、账户行徽标、空态组件；语言切换自动同步文案

品牌区、吉祥物 SVG 图标、桌面壳、发布包与下载页全部保留本站原有实现。
详见 `docs/UI-COMPONENTS.md` 与 `docs/V1-VAULT.md` §4.1。

## 当前状态

| 里程碑 | 状态 |
|---|---|
| M0 基线、备份与门禁 | ✅ 完成（见 `docs/M0-BASELINE.md`） |
| M1 数据层 + 最小记账闭环 | ✅ 完成：SQL.js(SQLite WASM) + IndexedDB A/B 双槽；11 表 schema、CRUD、筛选、月度统计、7 页 UI；重启后数据不丢（见 `docs/M1-DATA-LAYER.md`） |
| M2 迁移演练 + 加密备份/恢复 | ✅ 完成：up/down 成对、候选库迁移失败不切指针；BLBK1（PBKDF2-SHA256 210k + AES-GCM）；跨设备恢复、旧备份升级、双标签只读与接管（见 `docs/M2-MIGRATION-BACKUP.md`） |
| M3 账单解析内核 | ✅ 完成：编码自适应 / CSV / 自研 XLSX / 三类 profile / 列映射 / 值归一 / 去重指纹（见 `docs/M3-M4-IMPORT.md`） |
| M4 导入落库与撤销 | ✅ 完成：先预览后导入、逐行状态与错误码、批次历史、整批软删除撤销、脱敏审计日志 |
| M5 导出 | ✅ 完成：CSV（UTF-8 BOM）/ XLSX（自研写入，零依赖）；按月份/账户/分类筛选、含已删除开关、导出批次记录、明文提示（见 `docs/M5-EXPORT.md`） |
| M8 财务分析页 + REFUND / schema v3 | ✅ 完成：4 卡概览、趋势 SVG、一级/二级分类占比、账户余额、Top5、环比、6 种时间范围；SQL 层聚合；见 `docs/M8-ANALYSIS.md` |
| V1 账本锁屏 + 本地整库加密 | ✅ 完成：用户名 + 口令登录、多账本隔离、AES-GCM-256 密文存储、旧明文自动收编；见 `docs/V1-VAULT.md` |
| M9 Windows 桌面版（exe） | ✅ 完成：Electron + `app://` 特权协议，WebCrypto/WASM/ESM 原样跑通；NSIS 安装包 + 便携版；零联网双保险；20/20 自动化冒烟；见 `docs/DESKTOP.md` |
| M6 PWA（真离线冷启动） | 未开始 |
| M7 Capacitor（Android / iOS） | 未开始 |

**验证现状**：`npm run gate` **186 例全绿**（含 schema 62 项校验）；账本 E2E 12/12、分析页 21/21、真人路径 12/12、迁移 9/9、导入与导出 E2E 均通过；**桌面版冒烟 20/20**（含 `app://` 下 WebCrypto/WASM、断网、恢复备份往返）；1 万笔性能实测 `startupWork` p95 **657ms**（< 1500ms）。报告在 `reports/`。

> **v0.5.0 起必须先创建账本并输入口令才能进入应用**。忘记口令没有后门，只能用已有的
> `.blbk` 加密备份恢复或删除账本重来。数据只在本机解密，不上传、不同步。

**账单导入不含 OCR**：只接受 CSV / XLSX 结构化账单，不处理 PDF、图片或扫描件，也不引入任何 OCR 依赖或占位逻辑。

`archive/BooksLite-v3.6.1-baseline/` 为只读原始基线（72 文件，哈希与 MANIFEST 全一致），**勿改**。

## 目录结构

```
bookslite-personal/
├── archive/BooksLite-v3.6.1-baseline/   只读源码基线（勿改）
├── src/
│   ├── db/                              schema(v1/v2 + down)、迁移注册表、A/B 槽、备份门禁
│   ├── domain/                          money（整数分）、time（UTC + 本地日历日）
│   ├── backup/                          BLBK1 加解密、恢复入槽
│   ├── vault/                           LVLT1 账本加密原语 + 多账本清单/旧明文收编
│   ├── db/analysis-queries.mjs           财务分析 SQL 聚合（纯函数）
│   ├── db/import-plan.mjs               导入写路径纯构建器（可在 Node 用 sql.js 直接测）
│   ├── export/                          csv-writer / xlsx-writer（ZIP store + OOXML）/ ledger-rows
│   └── import/                          encoding / csv / xlsx-reader / normalize / profiles / pipeline
├── web/                                 零构建前端：index.html + app.mjs + data.mjs + analysis.mjs + vault-ui.mjs + i18n + vendor/sql-wasm
├── tests/                               单测与 fixture（含三份脱敏账单）
├── tools/                               schema 校验、fixture 生成、E2E（CDP）、备份门禁
├── docs/
│   ├── M0-BASELINE.md                   M0 基线报告（证据与断言）
│   ├── M1-DATA-LAYER.md                 M1 数据层设计
│   ├── M2-MIGRATION-BACKUP.md           M2 迁移与备份
│   ├── M3-M4-IMPORT.md                  导入范围、接口、数据流、校验与反馈
│   ├── M4-STATEMENT-SAMPLES.md          对账单样本分析（国内/国外差异）
│   ├── M5-EXPORT.md                     导出格式规格、数据流与安全边界
│   ├── DECISIONS-M1M2.md                M1/M2 五项待决设计问题的结论
│   ├── MIGRATION_LOG.md                 变更/迁移唯一台账
│   ├── DEFAULTS.md                      预置默认账户/分类的设计与幂等策略
│   ├── THIRD-PARTY.md                   第三方依赖与许可证登记（含 OCR 永久排除）
│   └── schema-v18.sql                   冻结的源 schema 快照（30 表）
├── assets/icon.svg                      应用图标唯一矢量源（ico/icns/png 都由它生成）
├── desktop/                             桌面壳（v0.7.0 新增，只加壳不改业务）
│   ├── main.mjs                         主进程：app:// 注册、窗口、单实例、菜单、另存为、零联网拦截
│   ├── protocol.mjs                     app:// 处理器：路径校验 + 显式 MIME + CSP
│   ├── preload.cjs                      contextBridge 只暴露 3 个键
│   ├── electron-builder.yml             打包配置（NSIS + portable，语言包瘦身）
│   └── resources/                       icon.ico / icon.icns / icon.png / icons/*.png（npm run icons 生成）
├── reports/                             基线报告、UI 截图、E2E JSON
├── data/backup/                         本地备份（已 gitignore）
├── CHANGELOG.md                         已发布版本的更新日志
├── dist/                                Web 版发布产物（构建生成，不入库）
├── dist-desktop/v<版本>/                 桌面版产物（构建生成，不入库）
├── LICENSE                              私有许可（权利所有人：吴松）
└── .gitignore
```

## 常用命令

```bash
npm run verify:schema    # 用真实 SQLite 校验 v1/v2 + down（26 项断言）
npm test                 # 领域层 / 数据层 / 导入 / 导出单测（186 例，零第三方测试框架）
npm run gate             # schema 校验 + schema-sql / 版本号漂移检查 + 单测（CI 用）
node tools/ui-verify.mjs        # M1/M2 端到端（需两个无头 Chrome：9225/9226）
node tools/ui-import-verify.mjs # M3/M4 账单导入端到端（需 8765 静态服务 + Chrome）
node tools/ui-export-verify.mjs # M5 导出端到端（CSV/XLSX 落盘并读回校验）
node tools/ui-vault-verify.mjs  # V1 账本锁屏 / 整库加密端到端（11 步）
node tools/ui-defaults-verify.mjs # 预置默认账户/分类端到端（10 步：播种/幂等/编辑/删除）
node tools/check-backup.mjs --strict   # 发布前备份门禁（缺备份即失败）

npm run build:release    # 打发布包（dist/*.zip + SHA256SUMS + 清单）
npm run verify:release   # 独立校验发布包（python zipfile，逐条比对哈希）
npm run smoke:release    # 用浏览器实测解包后的产物
npm run release          # gate → 构建 → 校验 → 冒烟

# 桌面版（Windows exe）
npm run icons            # 从 assets/icon.svg 重生成全部平台图标（ico/icns/png）
npm run desktop:dev      # 开发态直接起 Electron（app:// 加载源码目录）
npm run desktop:build    # NSIS 安装包 + 便携版 → dist-desktop/v<版本>/
npm run desktop:verify   # 逐文件哈希 + asar 白名单 + 语言包 + exe 版本资源
npm run desktop:smoke    # 真启动跑完整流程（协议/WebCrypto/WASM/断网/迁移，20 项）
npm run desktop:release  # gate → 打包 → 校验 → 冒烟
APP_DIR="dist-desktop/v0.7.0/win-unpacked" node tools/desktop-smoke.mjs  # 冒烟打包产物
```

## 发布前置检查（本地执行，不进 CI）

打 tag 之前确认：

1. `npm run gate` 全绿（schema 26 项 + schema-sql 漂移 + 版本号漂移 + 186 单测）。
2. **若本次改了 schema 或做了数据迁移**，先跑 `node tools/check-backup.mjs --strict`，
   确认已有合规备份（`data/backup/last-backup.json`）。纯功能发布且无 schema 变更时该门禁不适用。
3. `npm run release`：gate → 构建（--strict，要求工作区干净）→ 独立校验 → 产物冒烟。
4. 打 annotated tag：`git tag -a v<版本> -F <发布说明>`。

> 备份门禁**不在 CI**：CI 是干净检出，`data/` 被 gitignore，永远没有备份记录，
> 放在 tag 触发的 job 里会让每次发布必红。它校验的是「改库前有没有备份」，属于本地流程。

## 法律条款

- [版权声明](./docs/COPYRIGHT.md)（`LICENSE` 私有许可的摘要、第三方组件许可、禁止行为）
- [隐私协议](./docs/PRIVACY.md)（零收集 / 零联网 / 本地加密存储；Web 版服务器的访问日志边界亦如实说明）

> 权利所有人：**吴松** · 联系方式：**wuusong@live.com** · 网址：**www.zttt.net**。
> 完整授权条款见 [`LICENSE`](./LICENSE)，两份文档与其保持一致。

## 关键约束（来自计划）

- 金额一律**整数分**（缩放因子 100），禁止浮点参与计算。
- 时间存 **UTC ISO-8601**，另有 `txn_date` 本地日历日 + `tz_id` + `tz_offset_minutes`。
- 账务数据**只在本地**，零静默上传；导出/备份必须用户显式触发。
- 改库前必须备份；每个 `up` 必须配 `down`（见 `docs/MIGRATION_LOG.md`）。
- 不物理删除：业务数据用 `deleted_at` 软删除，append-only 操作历史不参与软删除过滤。
- 账单导入**只处理结构化表格**：CSV / XLSX；PDF、图片、扫描件一律拒绝（无 OCR）。

## 上游计划文档

完整计划（A–H 交付物、M0–M7 五要素、47 条决策记录）见：
`../deliverables/gstack/refactor-plan-personal-ledger-2026-11-14.md`
