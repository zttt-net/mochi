# 麻薯账本（Mochi）v0.9.0 发布说明

**发布日期**：2026-11-19
**版本类型**：minor —— 数据安全性与发布工程升级
**源提交**：`cb96a57`（tag `v0.9.0`）
**本地库**：schema v3，与 v0.8.0 的 `.blbk` 备份互通，无需迁移。

## 产物

| 产物 | 文件 | SHA256 |
|---|---|---|
| Web 包 | `mochi-ledger-web-0.9.0.zip` | `b5bc008196061e98`（以最终校验清单为准） |
| 桌面安装包 | `mochi-ledger-Setup-0.9.0-x64.exe` | `bed63d5fbffc47cb` |
| 桌面便携版 | `mochi-ledger-0.9.0-x64.exe` | `8ad80e5b276bcb7` |
| 部署站点包 | `mochi-ledger-site-0.9.0.zip` | `ca8f02dffb02de33`（以最终校验清单为准） |
| 源码归档 | `mochi-ledger-source-0.9.0.zip` | 见 `SHA256SUMS-0.9.0-release-files.txt` |

权威校验清单：`releases/SHA256SUMS-0.9.0-release-files.txt`。
用户下载件清单：`downloads/SHA256SUMS-downloads-0.9.0.txt`（站点包内）。

## 新增与改进（相对 v0.8.0）

- **自动备份**（默认关闭）：桌面写入用户选定目录，Web 用 File System Access API；只保存加密 `.blbk`，
  口令只在内存，每 1/7 天可配，写入后与每小时各检查一次。
- **运行时时区**：不再写死 Asia/Shanghai；`tz_id`/`tz_offset_minutes` 按本机 `Intl` 时区计算，
  schema 默认值改为中性值；历史账本字段不迁移。
- **加载性能**：首屏闪屏 + 桌面立即显示、`app://` 静态资源短缓存、WASM 在锁屏可交互后 idle 预热。
- **发布工程**：Web 发布包自包含（内置 `web/src`）、`tests/` 随包、下载文件名 ASCII 化、
  用户校验清单只列下载件、PWA Service Worker 支持离线回落。
- **依赖溯源**：`web/vendor/README.md` 记录 sql.js 1.16.0 的来源、许可与哈希。

## 验证

- `npm run gate`：186/186
- Web：`verify:release` `problems: []`、`smoke:release` 7/7
- 桌面：`desktop:smoke` 20/20（含 app:// 安全上下文、Crypto/WASM、备份恢复往返）
- 站点：`verify:site` 4/4；Service Worker 断网回落实测通过
- 自动备份：CDP 模拟桌面 IPC，生成 192,870 B 加密备份，0 控制台错误

## 已知限制

- 桌面版未签名，首次运行有 SmartScreen 提示。
- 自动备份在 Web 版依赖 Edge/Chrome 的 File System Access API；不支持的浏览器按钮禁用。
- PBKDF2 210k 为兼容既有账本保留，未提高。
