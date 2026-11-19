# 小程序移植指引 · 麻薯账本（Mochi）

> 本文回答一个问题：**将来做微信 / 支付宝小程序时，哪些代码能直接用、哪些要改、哪些必须重写。**
> 结论基于对当前代码库（v0.7.1）的逐文件核对，不写空泛建议。
>
> 配套的架构改动：`web/platform.mjs` 是 Web 与小程序之间**唯一的平台接缝**。
> 移植时优先替换这一个文件，而不是满仓库改 `localStorage` / `crypto`。

---

## 0. 一句话结论

**领域层（`src/` 约 80%）是纯计算，可直接复用；存储层和 UI 层要重写。**
三处硬骨头：**SQLite WASM 引擎、WebCrypto、UI 模板**。项目"计算与平台分离"做得比较到位，
这是移植最大的本钱——不是从零开始。

---

## 1. 分层与复用总表

| 层 | 目录/文件 | 小程序处置 | 成本 |
|---|---|---|---|
| 领域计算 | `src/domain/*`（金额整数分、时间时区） | ✅ 直接复用（少量 `Intl` polyfill） | 低 |
| 领域计算 | `src/zip/*`（自研 ZIP store） | ✅ 直接复用（纯 `Uint8Array`/`DataView`） | 低 |
| 领域计算 | `src/db/*`（SQL 生成、迁移计划、导入导出计划） | ✅ 复用逻辑，SQL 需引擎执行（见 §4.1） | 低~中 |
| 领域计算 | `src/export/*`（CSV/XLSX 生成） | ✅ 基本复用（`TextEncoder` polyfill 后） | 低 |
| 领域计算 | `src/import/*`（账单解析归一化） | ⚠️ CSV 路径可直接用；XLSX 解压分支要改（见 §4.3） | 中 |
| 加密 | `src/vault/crypto.mjs`、`src/backup/crypto.mjs` | ⚠️ 逻辑复用，WebCrypto → 小程序加密能力（见 §4.2） | 中 |
| 存储元数据 | `src/vault/registry.mjs` | ⚠️ 当前硬编码 IndexedDB，需改为存储注入（见 §4.4） | 中 |
| **平台接缝** | `web/platform.mjs` | 🔁 **整文件替换**（见 §3） | 低 |
| 存储引擎 | `web/data.mjs`、`web/idb-slots.mjs` | ❌ 重写：SQLite WASM + IndexedDB → 小程序存储 | 高 |
| 多标签选主 | `web/leader-lock.mjs` | ❌ 删除（小程序单实例，无多标签概念） | 低 |
| UI | `web/app.mjs`、`analysis.mjs`、`vault-ui.mjs`、`i18n.mjs`、`index.html`、`styles.css` | ❌ 重写为 WXML/AXML + WXSS（业务逻辑调用可留） | 高 |

---

## 2. 可直接复用的部分（不用改）

`src/` 全域**没有任何 DOM 操作**（`innerHTML`/`createElement`/`getComputedStyle` 零命中），
这是关键前提。以下模块拿到小程序工程里即可用：

- `src/domain/money.mjs`：金额一律整数分、缩放因子 100，禁止浮点。
- `src/domain/time.mjs`：UTC ISO-8601 + `txn_date` 本地日历日 + `tz_id` + `tz_offset_minutes`。
- `src/export/csv-writer.mjs`、`xlsx-writer.mjs`、`ledger-rows.mjs`：导出内容生成。
- `src/zip/zip-store.mjs`：自研 ZIP，无第三方依赖。
- `src/db/analysis-queries.mjs`：只产出 SQL 字符串（不碰句柄/时钟/随机），口径单一来源。
- `src/db/import-plan.mjs`、`export-plan.mjs`、`defaults.mjs`、`backup-gate.mjs`：计划与校验逻辑。

> 注意：`Intl.DateTimeFormat` 的 `formatToParts` / `notation:'compact'` 在小程序端支持不完整，
> `src/domain/time.mjs` 与 `src/db/analysis-queries.mjs` 的 Intl 用法需在目标基础库版本上验证，
> 必要时补轻量 polyfill。

---

## 3. 平台接缝：`web/platform.mjs`（移植第一步）

当前 Web 版已把下列平台能力收敛到 `web/platform.mjs`，业务代码只认这个模块：

| 导出 | Web 实现 | 小程序替换目标 |
|---|---|---|
| `prefs.get/set/remove` | `localStorage` | `wx.getStorageSync` / `wx.setStorageSync` / `wx.removeStorageSync`（支付宝为 `my.*`） |
| `randomId()` | `crypto.randomUUID`（带 fallback） | 自建 UUID v4（可用加密库的随机数） |
| `sha256Hex(bytes)` | `crypto.subtle.digest('SHA-256')` | 小程序可用的 SHA-256 实现（见 §4.2） |
| `device.isMobile/isTouch/isSecureContext/isMiniProgram` | `matchMedia` / `isSecureContext` | `wx.getSystemInfoSync` 的平台字段；`isMiniProgram` 固定 `true` |

**替换策略**：小程序工程里保留同名导出、换掉实现，Web 业务文件（`app.mjs`、`data.mjs`、
`i18n.mjs`、`idb-slots.mjs`、`leader-lock.mjs`）不用改。这是最低成本的接缝。

---

## 4. 三处硬骨头

### 4.1 SQLite WASM 引擎（`web/data.mjs`）

当前架构：sql.js（SQLite 编译成 WASM）在内存建库，读走内存镜像，写走 SQL 事务后
flush 到 IndexedDB A/B 双槽。小程序不能跑标准 WASM + `import.meta.url`，两条路：

1. **保留 SQL，换执行方式**（推荐先评估）：把 sql.js 的 `db.exec/prepare/step` 调用封装成
   一个 `sqlEngine` 接口（`web/data.mjs` 里已经集中在 `all/one/run/versionOf/integrityOk`
   几个 helper），小程序端换成纯 JS SQL 实现或 WASM 模块（需确认目标基础库支持 WASM）。
2. **换成 KV/结构化存储**：若放弃 SQL，则 `src/db/analysis-queries.mjs` 产出的 SQL 无法直接执行，
   要改成在内存镜像上跑 JS 过滤/聚合——口径必须与 SQL 版逐条对齐（用现有测试做对拍）。

无论哪条路，都先只替换那几个 helper，别动 `createTxn`/`import`/`export` 的业务流程。

### 4.2 WebCrypto（`src/vault/crypto.mjs`、`src/backup/crypto.mjs`）

当前：PBKDF2-SHA256 210k → AES-GCM-256，密钥仅内存；`.blbk` 备份同等级。
小程序**没有 standard WebCrypto**（尤其 `subtle.deriveKey` / `subtle.encrypt`）。方案：

- 用小程序侧的加密库实现同算法（PBKDF2-SHA256 + AES-GCM），**保证与 Web 版密文互通**——
  这是跨端迁移 `.blbk` 备份的前提。互通性必须用固定向量对拍（Web 端加密 → 小程序端解密）。
- `btoa/atob`、`TextEncoder/TextDecoder` 在小程序需 polyfill。
- 安全底线不变：密钥只内存、口令不落盘、密文 checksum 算在密文上。

### 4.3 XLSX 导入解压（`src/import/xlsx-reader.mjs`）

当前用 `Blob.stream()` + `DecompressionStream('deflate-raw')`，并有 `node:zlib` 条件分支。
小程序的 Web Streams / `DecompressionStream` 支持差，需换成小程序可用的 inflate 实现
（纯 JS 的 raw-deflate 解压库）。CSV 路径不受影响。

### 4.4 `src/vault/registry.mjs` 的 IndexedDB 依赖

这是 `src/` 里唯一"伪领域层"：账本清单的 `kvGet/kvSet/kvDel/kvKeys` 直接用了 `indexedDB`。
与同目录 `src/db/slots.mjs` 的"注入式存储"设计不一致。移植前建议先把它改成存储注入
（构造函数接收 storage），Web 端传 IndexedDB 实现，小程序端传自己的实现——这一步对
**当前 Web 版也是纯重构、行为不变**，可以独立先做。

---

## 5. UI 层重写要点

`web/app.mjs` 的渲染有清晰接缝，可利用：

- `views` 注册表（`app.mjs` 的 `const views = {...}`）：8 个页面各自是返回 HTML 字符串的函数。
  → 小程序里改成页面/组件模板（WXML/AXML），每个 `views.xxx()` 对应一个页面。
- 单一渲染入口 `route()`：`innerHTML = views[name]()` + `bindView(name)`。
  → 改成小程序页面路由（`wx.navigateTo` / 页面栈）。
- 事件委托 `onClick()` 用 `data-act` + `closest()`。
  → 改成 `bindtap` + `data-act`，分发逻辑（`onClick` 里的业务分支）可大部分保留。
- 账本锁屏 `web/vault-ui.mjs`：全屏覆盖、解锁前不构造数据层。
  → 小程序里做成启动页/锁屏页，安全语义（密钥不落盘）照搬。

**业务调用可留**：`views` 里对 `store.*` 的调用、`onClick` 里对 `createTxn`/导出/备份的调用，
在替换了 `platform.mjs` 和 `data.mjs` 后无需改。

---

## 6. 移植前必须先做的对拍测试

移植最容易出错的是"口径漂移"（金额、日期、加密、导出格式）。在写小程序 UI 之前，先建一套
跨端对拍：

1. **加密互通**：Web 加密的 `.blbk` / LVLT1 密文，小程序端能解；反之亦然（固定向量）。
2. **金额/日期**：同一组输入，`src/domain/*` 在两端输出逐字节一致。
3. **分析口径**：`src/db/analysis-queries.mjs` 的 SQL 结果与小程序端 JS 聚合结果对拍。
4. **导出格式**：CSV/XLSX 字节一致（ZIP 时间戳可用注入时钟固定）。

这些对拍在当前 Web 版已有单测（`npm test` 186 例）与端到端脚本作为参考基线。

---

## 7. 现在已为移植做好的准备（v0.7.1）

- ✅ `web/platform.mjs` 平台接缝就绪：`prefs` / `randomId` / `sha256Hex` / `device` 四类能力
  已从 `i18n` / `data` / `idb-slots` / `leader-lock` / `app` 收敛到单一文件，行为与改造前等价。
- ✅ `src/` 领域层为纯计算，DOM 零命中。
- ✅ 所有 `.mjs` 的 import 都是相对路径，无裸模块说明符；唯一的 Node 专有分支
  （`xlsx-reader.mjs` 的 `node:zlib`）是条件探测，小程序环境不会走到。
- ✅ 移动端适配（`styles.css` 的媒体查询、`index.html` 的 PWA 元信息 + `manifest.webmanifest`）
  让 Web 版在手机浏览器上接近原生体验，可作为小程序 UI 的交互参照。
