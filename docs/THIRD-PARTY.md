# 第三方依赖与许可证登记

> 规则：**引入即登记**。未登记的依赖不得进入构建产物。CI 门禁（S-15 / R-S22）会核对本表与 lock 文件一致。
> 状态说明：`已引入` / `计划引入` / `已排除`。

## 运行时（前端 / 双端）

| 依赖 | 版本 | 用途 | 许可证 | 状态 | 备注 |
|---|---|---|---|---|---|
| SQL.js（sql.js / SQLite WASM） | 1.16.0 | 本地 SQLite 引擎（A/B 双槽 + IndexedDB） | **MIT**（SQLite 本身 Public Domain） | **已引入** | `web/vendor/sql-wasm.{js,wasm}` 本地打包，不走 CDN；wasm 约 673KB |
| Vite | — | 仅打包（不换框架） | MIT | **已排除** | M1 未引入：工程保持零构建（原生 ESM + 静态托管），启动更快、审计面更小。若后续需要 tree-shaking 再评估 |
| ~~XLSX 解析库（SheetJS `xlsx`）~~ | ~~0.18.5~~ | 曾计划用于银行/支付宝/微信 XLSX 读取 | ~~Apache-2.0~~ | **已排除** | 2026-11-14 引入前核对发现：npm 上最后的社区版 `0.18.5` 存在已公开高危漏洞（原型污染 / 正则 ReDoS），**官方不再发布修复版**（修复仅在商业 CDN 版）。已 `npm uninstall xlsx`，改为自研 `src/import/xlsx-reader.mjs`（读：ZIP + sharedStrings + worksheet，用原生 `DecompressionStream('deflate-raw')`）与 `src/export/xlsx-writer.mjs`（写：ZIP store + 最小 OOXML + 自实现 CRC32），**零第三方解析依赖**。 |
| CSV 解析（自研） | — | 引号 / `""` 转义 / 字段内换行 / 分隔符探测 | 无第三方依赖 | **已实现（自研）** | `src/import/csv.mjs`，约 50 行，无需登记许可证 |
| OCR 引擎（tesseract.js 等） | — | 图片/扫描件文字识别 | — | **已排除（永久）** | 产品明确不含 OCR：账单导入只接受 CSV/XLSX 结构化数据。**不得引入任何 OCR 依赖或占位逻辑**（见 `docs/M3-M4-IMPORT.md` §1.2） |
| PDF 文本抽取（pdf.js 等） | — | PDF 对账单解析 | — | **已排除（本期）** | PDF 命中 `IMPORT_BINARY` 直接拒绝；逐页表格抽取风险高、金额不可靠，不做 |
| Capacitor Core / CLI | 待定 | Android / iOS 壳 | MIT | 计划引入 | M7 |
| Capacitor 生物识别 / 安全存储插件 | 待定 | 设备锁、密钥托管 | 待核 | 计划引入 | M7，需按平台核对 |
| Capacitor SQLite 插件（可选） | 待定 | 二期原生加速（非 MVP） | 待核 | 已排除（MVP） | 若启用需重新评估 |

## 仅开发/测试期

| 依赖 | 版本 | 用途 | 许可证 | 状态 | 备注 |
|---|---|---|---|---|---|
| `electron` | **33.4.11**（精确锁定） | Windows 桌面壳（v0.7.0 起） | MIT | **已引入（devDependency）** | 运行期随包（自带 Chromium）。asar 白名单打包，`node_modules` 不进包；见 `docs/DESKTOP.md` §6 |
| Chromium / Node.js（Electron 内置） | 随 Electron | 渲染引擎与主进程运行时 | BSD-3-Clause 等多种 | **已引入（随 Electron）** | 组件许可清单随包分发：`LICENSES.chromium.html`（electron-builder 默认包含）。**不持有版权声明、不修改也不替换其组件** |
| `electron-builder` | **26.18.0**（精确锁定） | 打包（NSIS + portable） | MIT | **已引入（devDependency）** | 不随包；首次构建需联网下载 Electron 二进制与 NSIS 资源 |
| Chrome CDP 自研脚本 | — | E2E（`tools/ui-verify.mjs`、`tools/ui-import-verify.mjs`） | 无第三方依赖（Node 内置 `WebSocket`/`fetch` + 本机 Chrome） | **已实现（自研）** | P-18 结论：不引入 Playwright，避免 ~300MB 浏览器包与额外许可证面 |
| Python 3 + `cryptography` | 3.x / ≥42.0 | **仅**用于运行源端对照 oracle（不入产物） | Apache-2.0 / BSD | 已排除（产物） | 源包运行时依赖，新栈不继承；仅离线对照测试使用 |

## 源端依赖（不再继承）

| 依赖 | 用途 | 处理 |
|---|---|---|
| `cryptography>=42.0`（Fernet / TOTP） | TOTP 密钥加密、备份口令加密 | **不进入新产物**；备份加密改用 WebCrypto AES-GCM + PBKDF2 |
| nginx / systemd | 生产部署 | 不进入新产物（PWA 改为静态托管；App 用 Capacitor 壳） |
| `openpyxl`（测试期未声明） | 源端测试读 XLSX | 不继承；`test_bank_header_mapping.py` 用自研 `xlsx.build_xlsx`，不依赖它 |

---

## 审查清单（引入每个依赖时逐项确认）

- [ ] 许可证类型明确，且允许闭源分发（若产品闭源）
- [ ] 无 GPL/AGPL 传染性条款（除非已确认可接受）
- [ ] 版本锁定（lock 文件），记录 integrity
- [ ] 无已知高危 CVE（引入时与每次升级前扫描）
- [ ] 体积可接受（PWA 首屏敏感）
- [ ] 是否含遥测/联网行为（**必须为零**，否则违反「不得静默上传」）
