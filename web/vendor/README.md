# vendored dependency: sql.js

| 项目 | 值 |
|---|---|
| 包名 | `sql.js` |
| 版本 | **1.16.0**（与 `package.json` 的 `dependencies.sql.js` 一致） |
| 许可 | MIT |
| 来源 | https://www.npmjs.com/package/sql.js/v/1.16.0 |
| 上游仓库 | https://github.com/sql-js/sql.js |
| 引入方式 | 从 `node_modules/sql.js/dist/` 复制以下两个构建产物到本目录 |
| 用途 | SQLite 引擎 WASM；账本数据唯一来源，全部在浏览器/渲染进程本地运行 |

## 文件指纹（sha256）

| 文件 | 字节 | sha256 |
|---|---:|---|
| `sql-wasm.js` | 47621 | `9b96118841c6edfdf53c6f388c1419d1f473cf469df6a6fc2864b386d60bdb5e` |
| `sql-wasm.wasm` | 688197 | `43bbcdd44287e5a2db3b6b5af34b1a3485a7a441285d247976c1ebe3c61f8dbf` |

## 更新指引

1. 改 `package.json` 的版本并 `npm install`；
2. 用新文件的 sha256 覆盖上表；
3. 跑 `npm run gate` 与 `npm run smoke:release`，确认 WASM 在 `app://` 下可编译；
4. 在 CHANGELOG 记录版本与来源。不要只替换 wasm 而不改这里——否则下次安全更新无从判断。
