# Windows 桌面版（exe）实施说明 · v0.7.1

> 状态：**已实施并通过验证**。基线：v0.6.0（schema v3，零构建原生 ESM；当时产品名还是「轻账」，v0.7.1 更名为「麻薯账本（Mochi）」）。
> 桌面壳只做一层皮：业务逻辑、加解密、SQL、导入导出**一行没改**。v0.7.1 为改名与图标，只动了
> `web/index.html`（标题/图标/brand 区）、`web/styles.css`（.logo）与 `web/i18n.mjs`（app.title 文案）。

---

## 0. 结论先讲

- **技术栈**：Electron 33.4.11（固定版本）+ 自定义特权协议 `app://bookslite`
- **零联网**：CSP `connect-src 'self'` + 主进程 `webRequest` 双重强制，实测外连被拒
- **零运行时依赖**：不需要 .NET / VC++ / WebView2 / Node；安装不请求管理员权限
- **产物**：NSIS 按用户安装包（76.6MB）+ 便携版单文件（70.3MB），安装后约 **230MB**
- **首版不签代码签名**：首次运行会有 SmartScreen 提示，属预期

---

## 1. 技术选型：为什么绕不开 Electron

关键约束来自现有代码，不是偏好问题：账本加密用 `crypto.subtle`（AES-GCM-256）、
SQLite 是 WASM、模块是原生 ESM。这三条同时满足的路径只有一条。

| 方案 | 结论 | 实测/原因 |
|---|---|---|
| **Electron + `app://`** | ✅ 采用 | 自带 Chromium；`app://` 注册 `secure: true` 后 `isSecureContext === true`，`crypto.subtle` 可用（**已实测**：AES-GCM 往返、PBKDF2 210k 派生均通过）；origin 恒定 `app://bookslite`，IndexedDB 不因重启丢数据；**不开监听端口**，不触发防火墙 |
| `file://` 直开 | ❌ | Chromium 禁止 `file://` 加载 ES Module；且不是安全上下文 → WebCrypto 不可用 → 账本加解密直接失效 |
| 本地 http 服务 + 系统浏览器 | ❌ | 端口被占用后换端口就换 origin → IndexedDB 等于丢库；且用户会看到地址栏 |
| Tauri | ⚠️ 备选 | 包更小，但依赖系统 WebView2：老机器/精简系统要额外装 bootstrapper，与「双击即用、不装任何东西」冲突；还需 Rust 工具链 |
| NW.js / WPF+WebView2 | ❌ | 前者维护活跃度不如 Electron；后者同样卡 WebView2 依赖 |

协议注册（`desktop/protocol.mjs`）：

```js
protocol.registerSchemesAsPrivileged([{
  scheme: 'app',
  privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true },
}]);
```

`secure: true` 是地基，`supportFetchAPI: true` 是 sql.js 用 `fetch` 取 `.wasm` 的前提。
`app://` 的处理器只做三件事：路径穿越防护（`../`、编码绕行都挡住了）、**显式 MIME**
（`.mjs` → `text/javascript`、`.wasm` → `application/wasm`，漏一个就模块被拒或 WASM 编译失败）、
下发 CSP 响应头。

---

## 2. 功能清单

### 2.1 已有功能（原样保留，未重写）

| # | 功能 | 作用 |
|---|---|---|
| 1 | 账本锁屏 + 整库加密 | PBKDF2(口令, 随机 salt, 210k, SHA-256) → AES-GCM-256；磁盘上只有密文；多账本各自独立密钥与命名空间 |
| 2 | 记一笔（支出/收入/转账/退款） | 金额整数分存储；`occurred_at_utc` + 本地 `txn_date` + 时区三者同时记录 |
| 3 | 账户与分类管理 | 4 个预置账户 + 14 个预置分类，可改可删；期初余额不可改（历史余额基准） |
| 4 | 账单列表 + 筛选/搜索 | 按月、账户、分类过滤；关键字跨备注/商户/分类/账户 |
| 5 | 统计报表 | 按月与按分类的收支汇总、分类占比条 |
| 6 | 财务分析 | 趋势、结构、Top 支出、储蓄率；手写 SVG 图表 |
| 7 | 账单导入 | 支付宝/微信/银行 CSV/XLSX；自动识别编码与表头；去重指纹、幂等键、整批可回滚 |
| 8 | 导出 | CSV / XLSX，可读回校验 |
| 9 | 加密备份 / 恢复 | `.blbk` 容器（BLBK1，PBKDF2 210k + AES-GCM），跨设备迁移的唯一可靠路径 |
| 10 | 中英双语 | 界面与错误文案双语 |
| 11 | 单实例 / 只读保护 | 桌面版由单实例锁保证只有一个窗口；同一账本仍走 LeaderLock |

### 2.2 桌面版新增（只加壳）

| # | 功能 | 实现位置 | 说明 |
|---|---|---|---|
| 12 | 应用窗口 | `main.mjs` | 无地址栏、无标签页；尺寸/位置/最大化状态记忆；再次双击 exe 只聚焦已有窗口（`requestSingleInstanceLock`） |
| 13 | 系统「另存为」对话框 | `main.mjs` `wireDownloads()` | 导出 CSV/XLSX、`.blbk` 备份时弹原生对话框，并记住上次保存目录。**实现方式零侵入**：拦截 `session.on('will-download')`，给 `DownloadItem` 设 `setSaveDialogOptions`，`web/app.mjs` 里那套 `Blob + a.download` 完全不用改 |
| 14 | 打开数据目录 | 菜单「文件 → 打开数据目录」 | `shell.openPath(%APPDATA%\MochiLedger)`，方便冷备与排障（快捷键 `Ctrl+Shift+D`） |
| 15 | 关于 / 许可页 | `main.mjs` `showAbout()` | 版本、构建 commit、Electron/Chromium/Node/sql.js 版本、数据目录；附「第三方许可」按钮（把 asar 里的 `docs/THIRD-PARTY.md` 拷到临时目录再打开） |
| 16 | 中文原生菜单 | `main.mjs` `buildMenu()` | 文件（打开数据目录/日志/退出）、编辑（撤销/重做/剪切/复制/粘贴/全选）、视图（重载/缩放/全屏）、帮助（关于/许可） |
| 17 | 便携版 | `electron-builder.yml` | 单文件 exe 免安装；**数据仍写 `%APPDATA%`**，不写 exe 同目录（避免 U 盘只读/权限问题） |

> 刻意不做：自动更新、云同步、账号体系、OCR、托盘常驻、多窗口。前四项与「离线、只存本机」冲突；
> 托盘常驻会增加「关不掉的后台进程」这一误解成本。

---

## 3. 运行环境

| 项目 | 要求 |
|---|---|
| 操作系统 | **Windows 10 1809 (x64) 及以上**、**Windows 11 (x64)**；不支持 Win7/8/8.1（Electron 自身限制） |
| CPU / 内存 | x64 双核 1.6GHz / 4GB（应用常驻约 180–260MB，建议 8GB） |
| 磁盘 | 安装后约 **230MB**（实测 `win-unpacked` 230MB）；数据每万笔约 3–6MB |
| 显示 | 1024×700 起（窗口最小 900×620） |
| .NET / VC++ / WebView2 / Node | **都不需要** |
| 管理员权限 | **不需要**（按用户安装到 `%LOCALAPPDATA%`） |

---

## 4. 安装、卸载与对系统的影响

### 4.1 安装

| 形态 | 行为 |
|---|---|
| **安装版**（主推） | NSIS 向导式（`oneClick: false`），装到 `%LOCALAPPDATA%\Programs\麻薯账本\`；不写 `Program Files`、不请求 UAC；创建开始菜单项 + 桌面快捷方式 |
| **便携版** | 单个 exe（70.3MB），双击即用；首次运行会自解压到临时目录 |

### 4.2 对系统的写入（全部可枚举、可清除）

1. `%LOCALAPPDATA%\Programs\麻薯账本\` —— 程序文件（仅安装版）
2. `%APPDATA%\MochiLedger\` —— **账本数据与配置**（Chromium profile：IndexedDB / Local Storage / 缓存 / 日志）
3. `HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall\...` —— 卸载入口（仅安装版）
4. 快捷方式：开始菜单、桌面

**明确不做**：不装服务、不装驱动、不注册计划任务、**不开监听端口**（`app://` 无端口 → 不触发防火墙提示）、
不改 PATH、不改文件关联。

> 目录名固定 ASCII `MochiLedger`，显示名才是「麻薯账本（Mochi）」：中文目录名在备份/杀软/命令行链路上容易出乱码。
> v0.7.1 之前叫 `BookslitePersonal`，首次启动会自动原地改名，账本不受影响。

### 4.3 卸载

- 入口：设置 → 应用 → 麻薯账本 → 卸载
- **默认保留** `%APPDATA%\MochiLedger\`（账本密文）；要连数据一起删，需手动删该目录
  （`deleteAppDataOnUninstall: false`，整库加密**没有后门**，删了就没了）

### 4.4 SmartScreen（必须提前告知）

未签名的 exe 首次运行会弹「Windows 已保护你的电脑」，点 **更多信息 → 仍要运行** 即可。
这是签名问题，不是功能问题。想彻底消除需要 OV/EV 证书（约 ¥1.5k–3k/年），首版不做。

---

## 5. 联网需求：零联网，两道保险

| 项目 | 结论 |
|---|---|
| 首次启动 | 不需联网、不需激活、不需登录 |
| 全部功能 | 记账、导入、导出、分析、备份恢复、多账本 —— 全本地 |
| 网络请求 | **0 条**（源码扫描：无 `fetch`/`XMLHttpRequest`/`WebSocket`/`sendBeacon`；`sql-wasm.wasm` 本地打包不走 CDN） |
| 保险一 | CSP：`default-src 'self'; connect-src 'self'; script-src 'self' 'wasm-unsafe-eval'; object-src 'none'; frame-ancestors 'none'` |
| 保险二 | 主进程 `webRequest.onBeforeRequest`：非 `app://`（及 `devtools:`/`data:`/`blob:`）的请求一律 `cancel`，并写日志计数 |
| 权限 | `setPermissionRequestHandler` 全部拒绝（摄像头/麦克风/定位/通知/剪贴板读取都不给） |
| 遥测 / 崩溃上报 | **无**。崩溃只写本地 `logs/main.log`（滚动，上限 5MB），不外发 |
| 可自证 | `desktop-smoke` 里有「外连被拒」「内联脚本被 CSP 拦下」「窗口不能外跳」三条断言 |

**关于 `connect-src 'self'` 的一个坑**（实测踩到）：最初写成 `connect-src 'none'`（方案里的原话），
结果 `sql.js` 取同源 `.wasm` 的那次 `fetch` 也被 CSP 挡了，报
`both async and sync fetching of the wasm failed`。所以这里必须是 `'self'`——
在 `app://` 下 `'self'` 就是「只允许读本地包内文件」，真正的零外连靠主进程拦截兜底。

---

## 6. 第三方依赖

| 依赖 | 版本 | 许可 | 用途 | 处理 |
|---|---|---|---|---|
| `sql.js` | **1.16.0（精确锁定）** | MIT | SQLite WASM | 以 `web/vendor/` 内的产物随包分发；npm 树**不进 asar** |
| SQLite | 随 sql.js | Public Domain | 存储引擎 | 同上 |
| `electron` | **33.4.11（精确锁定）** | MIT | 桌面壳 | devDependency，运行期随包（Chromium 内置） |
| `electron-builder` | **26.18.0（精确锁定）** | MIT | 打包 | devDependency，不随包 |

- 版本全部精确锁定（无 `^`/`~`），`package-lock.json` 入库
- **不引入任何 native 模块**（避开 node-gyp / ABI 绑定 / 二次签名）
- `asar` 白名单打包，`!node_modules/**/*` —— 实测 asar 里只剩 `web/ src/ desktop/ docs/THIRD-PARTY.md package.json LICENSE`
- 语言包只留 `zh-CN` + `en-US`：默认 50 多种语言占 41MB，对本应用毫无意义
- Chromium 自身的第三方组件许可随 Electron 的 `LICENSES.chromium.html` 一并分发

---

## 7. 数据存储、备份与迁移

### 7.1 位置

```
%APPDATA%\MochiLedger\
  ├─ IndexedDB\app_bookslite_0.indexeddb.leveldb\   ← 账本密文（唯一真相）
  ├─ Local Storage\leveldb\                          ← 界面语言等偏好
  ├─ settings.json                                   ← 窗口位置、上次另存目录
  ├─ Cache\  GPUCache\                               ← 可随时删
  └─ logs\main.log                                   ← 本地日志（滚动，上限 5MB）
```

### 7.2 格式（与「一个 .db 文件」的直觉不同）

业务数据是 SQLite 字节流，但**落盘前整体 AES-GCM-256 加密**（LVLT1 容器），作为 value 存在
IndexedDB 的 `bookslite` / `kv` 里。磁盘上是 Chromium 的 LevelDB **多文件目录**，不是单个 `.db`。

> **不要用 SQLite 工具直接改这些文件**：改了也解不开，还会破坏 A/B 槽指针。

### 7.3 备份（三条路，推荐第 1 条）

| 方式 | 做法 | 适用 |
|---|---|---|
| **① 应用内 `.blbk`**（推荐） | 数据页 → 设口令 → 「创建」→ 系统另存为 | 跨设备迁移、长期归档、唯一可靠的「重装后能恢复」路径 |
| ② 整目录冷备 | 完全退出应用 → 复制 `%APPDATA%\MochiLedger\` | 整机搬迁（必须已退出，否则 LevelDB 可能不一致） |
| ③ 便携版随身 | 便携 exe + 定期 ① | 出差 / 临时机器 |

### 7.4 从浏览器版迁移

桌面版 origin 是 `app://bookslite`，浏览器版是 `http://127.0.0.1:xxxx`，**IndexedDB 不共享**。
迁移路径只有一条：浏览器版「数据 → 创建备份」导出 `.blbk` → 桌面版「数据 → 选择文件 → 恢复」→
核对账目条数与合计。这条已写进 `desktop-smoke` 的自动化断言（新 profile 恢复后支出合计一致）。

---

## 8. 构建、校验与分发

### 8.1 命令

```bash
npm install                 # 装 devDependencies（electron / electron-builder）
npm run gate                # schema + 漂移 + 版本一致性 + 186 单测
npm run desktop:build       # 生成 build-info.json → electron-builder → 校验和/报告
npm run desktop:verify      # 逐文件哈希 + asar 白名单 + 语言包 + exe 版本资源
npm run desktop:smoke       # 真启动跑完整流程（源码模式）
APP_DIR="dist-desktop/v0.7.0/win-unpacked" npm run desktop:smoke   # 跑打包产物
npm run desktop:release     # 上面四步串起来
```

### 8.2 产物（`dist-desktop/v<version>/`）

| 文件 | 说明 |
|---|---|
| `麻薯账本-Setup-<ver>-x64.exe` | NSIS 安装包（按用户安装，76.6MB） |
| `麻薯账本-<ver>-x64.exe` | 便携版单文件（70.3MB） |
| `win-unpacked/` | 解包目录（冒烟与排障用，230MB） |
| `SHA256SUMS-desktop-<ver>.txt` | 逐文件校验和，在该目录内 `sha256sum -c` 可直接验 |
| `RELEASE-DESKTOP.json` | 版本 / commit / dirty / 文件数 / 各产物哈希 |
| `release-notes-<ver>.md` | 发布说明 |

> 每个版本一个独立目录：上一版的残留文件不会混进本版校验和。
> **若构建报 `EBUSY ... app.asar`**：说明上一次的产物还被占用（应用没退干净，或 asar 仍被映射）。
> 关掉麻薯账本后重试；退不掉就重启一次，或用 `DESKTOP_OUT=dist-desktop/v<版本>-b2 npm run desktop:build` 换个目录。
> **注意**：Web 版的 `SHA256SUMS-0.6.0.txt` 里路径带 `bookslite-personal-0.6.0/` 前缀，
> 但 zip 内是平铺结构，用户直接 `sha256sum -c` 会全部报 `No such file`。
> 桌面版这份清单的路径与目录结构是一一对应的，不会踩这个坑。

### 8.3 构建环境

- Windows x64 + Node 22
- **首次构建需要联网**：下载 Electron 二进制（约 100MB）与 NSIS/7zip 打包资源；之后可离线（`%LOCALAPPDATA%\electron\Cache`）
- 可复现：依赖精确锁版本 + lockfile 入库；产物记录 commit 与 `dirty` 标记

### 8.4 分发

| 渠道 | 说明 |
|---|---|
| **主渠道：本地/网盘/内网** | exe + `SHA256SUMS-desktop-<ver>.txt` + 发布说明，用户自行校验 |
| 备选：GitHub Releases | 仓库目前**没有配置 remote**（bundle 克隆出来的 origin 指向本地 bundle 文件），配了远端才能挂 Releases |
| 不做：应用商店 / 自动更新 | 与零联网定位冲突 |

---

## 9. 验证矩阵

### 9.1 自动化（`npm run desktop:smoke`，20 项）

| 分组 | 断言 |
|---|---|
| 壳与协议 | 加载 `app://bookslite/web/index.html`；origin 恒定为 `app://bookslite` |
| 地基 | `isSecureContext=true`；`crypto.subtle` AES-GCM-256 往返一致；PBKDF2 210k 派生 256-bit（约 150ms）；`sql.js` WASM 在 `app://` 下能编译并读写 |
| 零联网 | CSP 响应头存在且 `script-src` 无 `'unsafe-eval'`；内联脚本被 CSP 拦下；`fetch('https://example.com')` 被拒；`window.open` 返回 `null` |
| 安全基线 | `require`/`process`/`module`/`electron` 在渲染进程均不存在；preload 只暴露 `isDesktop/info/openDataDir` 三个键 |
| 业务 | 首启停在锁屏 → 创建账本 → 预置 4 账户 14 分类 → 记一笔 66.66 → 汇总更新 |
| 持久化 | 重启应用后同一 profile 数据仍在（origin 稳定性） |
| 导出 | CSV 落到选定目录且能读回 66.66 |
| 备份 | `.blbk` 落盘、魔数 `BLBK1` |
| 迁移 | **新 profile** 恢复该 `.blbk` 后支出合计一致 |
| 日志 | `logs/main.log` 写在数据目录 |

源码模式跑：**20/20 通过**。打包产物同样跑（`APP_DIR=dist-desktop/v0.7.0/win-unpacked`）：
**20/20 通过**，且 `info().packaged === true`、版本读到 0.7.0（说明走的是 asar 里的 `package.json`）。

### 9.2 另存为对话框（自动化覆盖不到的部分）

系统原生对话框点不了，所以单独验「它确实弹了，而不是静默落盘」：去掉 `BOOKSLITE_AUTO_SAVE_DIR`
启动应用 → 创建账本 → 点「创建备份」→ 等 7 秒 → 检查 `%USERPROFILE%\Downloads` 没有新增 `.blbk`、
主进程日志里没有「下载结束」这一行。结论：**下载停在对话框等待用户选择，没有静默保存**。

### 9.3 回归

`npm run gate` 186/186 全绿；Web 版 E2E（`verify:ui:*`）不受影响——`web/` 与 `src/` 未改动。

---

## 10. 已知限制

| 项 | 现状 | 说明 |
|---|---|---|
| 代码签名 | 未签 | SmartScreen 提示；需要对外分发再上证书 |
| 自动更新 | 未做 | 与零联网冲突；将来若做，将是**唯一**联网点，必须显式开关且默认关闭 |
| arm64 | 未出包 | 只出 x64；Win11 ARM64 可通过 x64 模拟运行 |
| 菜单语言 | 只有中文 | 原生菜单不做双语；界面本体仍是中英双语 |
| 「打开数据目录」入口 | 在菜单，不在设置页 | 设置页是共享 UI，为守住「`web/` 零改动」把它放在原生菜单里 |
| 图标 | 已统一 | 单一矢量源 `assets/icon.svg`，`tools/gen-icons.mjs` 渲染出 ico/icns/png；见第 12 节 |
| 首次构建 | 需联网下 Electron | 仅构建机需要；用户侧全程离线 |

---

## 11. 风险与对策（实施后状态）

| 风险 | 状态 |
|---|---|
| 自定义协议下 WebCrypto 不可用 | ✅ 已实测通过（`isSecureContext` + AES-GCM + PBKDF2 全过） |
| `.wasm`/`.mjs` MIME 不对 | ✅ 协议处理器显式映射，`desktop:verify` 还检查 asar 里 `sql-wasm.wasm` 在不在 |
| CSP 把同源 WASM 也挡掉 | ✅ 已踩到并修正：`connect-src 'self'`（见第 5 节） |
| SmartScreen 拦截 | ⚠️ 已知，写进安装说明 |
| 体积 230MB 偏大 | ⚠️ 接受（离线优先）；已砍掉多余语言包（省 41MB）与 node_modules（省 29MB），比默认打包小约 70MB |
| 数据目录非单文件 | ⚠️ 文档 + 「打开数据目录」+ 主推 `.blbk` |
| 浏览器版数据不自动带过来 | ⚠️ 首次启动需手工 `.blbk` 迁移；已进冒烟断言 |
| Electron 安全配置失误 | ✅ `contextIsolation`/`sandbox`/`nodeIntegration=false`/CSP/禁 webview/拒权限，逐项有断言 |
| 环境里 `ELECTRON_RUN_AS_NODE=1` 导致 electron 当 Node 跑 | ✅ 冒烟与构建脚本都显式清掉该变量（否则报 `whenReady of undefined` 这类无关错误） |

---

## 12. 图标规范（v0.7.1）

### 12.1 唯一矢量源

`assets/icon.svg`：1024×1024 画布，圆角 224（≈21.9%），奶油底 `#FFFBF5` + 麻薯（`#F2A0A1`）
+ 叶子（`#8A9A5B`）+ 两条白色高光。**只改这份文件**，其余位图全部由脚本重生成：

```bash
npm run icons      # = node tools/gen-icons.mjs
```

脚本用**无头 Chrome**逐尺寸渲染（不是把 1024 缩小），保证小尺寸不发灰；渲染完再打
`.ico` / `.icns`，最后回读校验结构（帧数、块长度、PNG 魔数），坏文件不会交付。

### 12.2 产物、格式与命名

| 文件 | 格式 | 尺寸/内容 | 用在哪 |
|---|---|---|---|
| `desktop/resources/icon.ico` | ICO（每帧内嵌 PNG） | 16 / 20 / 24 / 32 / 40 / 48 / 64 / 96 / 128 / 256，共 10 帧 | **exe 内嵌资源**（资源管理器/任务栏/标题栏）、NSIS 安装包与卸载项、桌面与开始菜单快捷方式 |
| `desktop/resources/icon.icns` | ICNS（PNG 直存） | `icp4~icp6` + `ic07~ic14`，覆盖 16~1024（含 @2x），共 11 块 | macOS `.app`（当前不出 mac 包，资产先备好，`mac.icon` 已指向它） |
| `desktop/resources/icon.png` | PNG | 512×512 | Linux 顶层图标（electron-builder `linux.icon` 的兜底） |
| `desktop/resources/icons/{16,32,48,64,128,256,512}.png` | PNG ×7 | 尺寸阶梯 | Linux hicolor 主题（`linux.icon` 指向该目录） |
| `web/icons/icon.svg` | SVG | 矢量 | 浏览器标签页 favicon（任意 DPI 都清晰） |
| `web/icons/icon-180.png` | PNG | 180×180 | iOS 主屏 / `apple-touch-icon` |
| `web/icons/icon-192.png`、`icon-512.png` | PNG | 192 / 512 | PWA 清单与分享预览（PWA 本身还没做，资产先备好） |

命名不是随便起的：

- `icon.ico` / `icon.icns` / `icon.png` 是 **electron-builder 在 `buildResources` 目录下的约定名**，
  改了就得在每个 target 里显式写路径；保持约定名最省事。
- `web/icons/icon-<尺寸>.png` 是 Web 侧的常见约定（`<link sizes>` 直接对应文件名）。
- 还有一个历史包袱：`tools/gen-icon.mjs`（单数）是 v0.7.0 那个临时图标生成器，已被
  `tools/gen-icons.mjs` 取代，**不要再用**。

### 12.3 各平台适配方式

| 平台 / 位置 | 用的文件 | 适配做法 |
|---|---|---|
| Windows 任务栏 / 标题栏 | exe 内嵌 `icon.ico` | 由 electron-builder 在打包时把 `win.icon` 写进 exe 的 RT_ICON 资源；Windows 按当前 DPI（100%/125%/150%/200%）自动挑最接近的帧，所以 ico 里必须有 16/20/24/32/40/48 等多档，不能只放 256 |
| Windows 安装包 / 卸载项 | 同上 | NSIS 的安装器与卸载器图标默认取 `win.icon`；`appId` 同时作为 `AppUserModelId`（见 `main.mjs`），保证任务栏正确归组、通知归属正确 |
| Windows 快捷方式 | 同上（指向 exe） | 快捷方式不复制图标，直接引用 exe 资源，所以换图标只需换 exe |
| 桌面版窗口内 | `assets/icon.svg` 内联进 `web/index.html` 的 brand 区 | 内联而不是引外链：少一次请求、无加载闪烁，且任意缩放清晰（34px 显示，矢量绘制） |
| 浏览器标签页（Web 版） | `web/icons/icon.svg` | `<link rel="icon" type="image/svg+xml">`；不支持 SVG favicon 的老浏览器回落到 192 PNG |
| macOS（未出包） | `desktop/resources/icon.icns` | ICNS 里同时给 1x/2x 的 16~512，Dock、Finder、⌘-Tab 都能取到合适位图；`.app` 图标要求 1024 母版，`ic10` 就是 |
| Linux（未出包） | `desktop/resources/icons/*.png` | hicolor 主题按目录名分尺寸（`16x16/`…`512x512/`），桌面环境按面板大小自取 |

### 12.4 小尺寸与高 DPI 的处理

1. **逐尺寸渲染**：16px 就是按 16px 光栅化，不是缩 1024 的图（缩图会让 1px 笔画直接消失）。
2. **≤24px 光学补偿**：取景裁掉画布外圈 6.25%（`viewBox="64 64 896 896"`），让图案占满像素。
   22% 的圆角留白在 16px 下会吃掉近 4px，不裁的话任务栏里只剩一个小粉点。
3. **≤32px 隐掉两条细高光**：这个尺寸下它们只会变成脏点。
4. **透明角**：四角 alpha=0（已用 canvas 取点验证），浅色/深色任务栏都不会出现白边。
5. **不变形**：所有渲染都是正方形等比，SVG 里没有任何非等比缩放或拉伸。

### 12.5 一致性由谁保证

- 界面、窗口、任务栏、exe、安装包**都来自同一份 `assets/icon.svg`**，不存在"某处还是旧图标"的可能
- `npm run desktop:verify` 会检查：ico 帧数与必要尺寸（16/24/32/48/256）、icns 魔数与长度字段、
  Linux 尺寸阶梯数量、`web/icons` 四件套是否齐、asar 里有没有 `desktop/resources/icon.png`，
  并且**按字节**确认三个可执行文件（解包 exe、安装包、便携版）里都嵌着 icon.ico 的全部 10 帧 ——
  这是「exe/安装包/任务栏用的是同一套图标」最硬的证据，不靠肉眼
- `npm run desktop:smoke` 会截图 `reports/desktop/desktop-01-dashboard.png`，可直接肉眼确认界面左上角图标
