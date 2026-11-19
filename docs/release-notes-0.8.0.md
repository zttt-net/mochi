# 麻薯账本（Mochi）v0.8.0 发布说明

**发布日期**：2026-11-19
**版本类型**：minor —— 统一整合后的首个完整发布（Web + Windows 桌面 + 部署站点）。
**本地库**：schema v3，与 v0.7.1 的 `.blbk` 备份互通。

## 产物

| 产物 | 文件 | 大小 | SHA256（前 16 位） |
|---|---|---|---|
| Web 源码包 | `mochi-ledger-web-0.8.0.zip` | 1,547,090 B | `78b1e28a32bd0754` |
| 桌面安装包 | `mochi-ledger-desktop-0.8.0/麻薯账本-Setup-0.8.0-x64.exe` | 77 MB | 见 `SHA256SUMS-desktop-0.8.0.txt` |
| 桌面便携版 | `mochi-ledger-desktop-0.8.0/麻薯账本-0.8.0-x64.exe` | 71 MB | 见 `SHA256SUMS-desktop-0.8.0.txt` |
| 部署站点包 | `mochi-ledger-site-0.8.0.zip` | 156,701,831 B | `9449ebe8b57ac5ba` |
| 源码归档 | `mochi-ledger-source-0.8.0.zip` | 1,041,383 B | `a72c3437d8bfe9b0` |

## 新增
- 登录页账本名下拉框；单账本时禁用并提示。
- 「记住账本名」开关：默认关闭，只在本机保存 `vaultId`，不保存名称/口令，可随时取消。
- 口令显示 / 隐藏切换，带 `aria-pressed`。
- `bl-*` 组件库（8 个 light DOM 自定义元素）+ 示例页；分析页接入储蓄率进度条、账户徽标与空态。
- PWA manifest、移动适配样式与 iOS 风格的记一笔面板（来自另一模型输出，已合并去重）。
- 页面级 CSP（`script-src 'self' 'wasm-unsafe-eval'`）；桌面壳保留响应头 CSP。

## 兼容性
- Web 与桌面共用同一套 `web/` + `src/`，数据与 `.blbk` 备份互通。
- 桌面安装包未签名，首次运行会有 SmartScreen 提示（更多信息 → 仍要运行）。
- 桌面数据目录：`%APPDATA%\MochiLedger`；卸载默认保留，需手动删除。

## 验证
- `npm run gate`：186/186。
- Web：`verify:release` `problems: []`、`smoke:release` 7/7。
- 桌面：`desktop:smoke` **20/20**（app:// 安全上下文、Crypto/WASM、CSP、无 Node 能力、记账、重启、CSV/`.blbk` 往返）。
- 站点：`verify:site` 4/4（安全上下文、建账本、记账、刷新留存）。
