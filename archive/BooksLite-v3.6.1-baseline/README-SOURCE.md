# BooksLite 源码包 v3.6.1

**版本**：v3.6.1（数据库结构 v18）
**打包日期**：2026-11-14
**技术栈**：Python 3 标准库 + SQLite + 原生 JS（唯一第三方依赖 `cryptography>=42.0`）

## 目录

```
books/                 后端 + 前端源码
  server.py              HTTP 服务、路由表、各 API 处理器
  services.py            业务规则（单据/流水/核销/发票关联/期间锁定）
  reports.py             报表与 KPI
  exports.py             导入导出、台账、模板
  match.py               发票智能推荐打分
  bulk_import.py         批量导入（预览/提交/回执/批次）
  bank.py                 银行流水解析
  auth.py                 认证（PBKDF2 + 会话 + TOTP）
  db.py                   建表与版本迁移（v18）
  control.py              多账套控制面
  schema.sql              表结构
  static/                 原生 JS 前端（app.js / core.js / style.css）
  test/                   283 个测试
  deploy/                 systemd / nginx / 安装脚本
tools/                  部署验收、打包、测试入口
用户手册.md              最终用户操作说明
腾讯云部署手册.md        生产部署步骤
版本说明-v3.6.1.md       本版变更（含导入批次 500 修复）
环境与运行说明.md        本地运行环境要求
```

## 本地运行

```bash
cd books
pip install -r requirements.txt      # 仅 cryptography，TOTP/加密备份需要
python server.py --port 8080 --data-dir ./data
```

浏览器打开 http://127.0.0.1:8080，初始账号 `admin / admin123`，首次登录强制改密。

> 生产部署必须设置 `BOOKS_ADMIN_PASSWORD`，否则非本机监听会拒绝启动。

## 跑测试

```bash
cd books/test
PYTHONPATH=.. python -m unittest test_api          # 127 项
PYTHONPATH=.. python -m unittest test_batches_api   # 5 项（v3.6.1 新增）
PYTHONPATH=.. python e2e_flow.py                    # 32 项
```

部署验收（起临时库、98 项）：

```bash
python tools/deploy_test.py --port 18080
```

## 未包含（刻意排除）

- `books/data/`、`books/shots/`、`*.db`、`*.log`：运行时数据，含真实业务库与截图
- `__pycache__`、`*.pyc`：编译产物
- `.deploy-test`、`.tmp`：临时目录

## 与发行包的区别

发行包（`BooksLite-v3.6.1-cloud-*.zip`）供部署，**不含 `books/test/`**；
本源码包完整保留测试、部署脚本与文档，供二次开发与审计使用。
