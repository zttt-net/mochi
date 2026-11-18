# BooksLite 云服务器部署手册

适用：Ubuntu 22.04 / 24.04 LTS、Debian 12（其他发行版把 apt 换成对应包管理器即可）。
目标形态：**Nginx 终止 TLS → 本机 127.0.0.1:8080 跑 BooksLite → 数据放持久化目录**。

---

## 0. 一分钟结论

代码本身可以直接跑在云上，但有 **3 个参数必须显式给**，否则会出现"首页能打开、一登录就报错"：

| 参数 | 不给会怎样 |
|---|---|
| `--allowed-host 你的域名` | 用域名访问所有 API 返回 403「非法 Host」 |
| `--trust-proxy` | 所有请求的来源 IP 被记成 127.0.0.1，登录限流与审计日志失效 |
| `--no-demo` | 新库自动写入 6 个假客户、5 个假账户（含 28.5 万期初余额）、假单据 |

Nginx 侧还有 3 行不能省：`Host`、`X-Forwarded-For`、`X-Forwarded-Proto`。
漏掉 `Host` → 所有写操作返回 403「跨站请求被拒绝」。

---

## 1. 服务器规格

| 项 | 建议 |
|---|---|
| CPU / 内存 | 1 核 2G 起步；50 人以内、单账套足够 |
| 磁盘 | 40G SSD；附件与备份都在这块盘上 |
| 系统盘 vs 数据盘 | **数据必须放独立挂载点或云盘**，重建实例不丢账 |
| 出网 | 需要能访问 SMTP（465/587）才能发密码找回与逾期提醒 |
| 端口 | 只放行 80 / 443；**8080 不要对公网开放** |
| 时区 | 必须是 `Asia/Shanghai`，见下 |

**时区必须设对**。云服务器默认 UTC，北京时间 0:00–8:00 这 8 小时里系统认为"今天"还是昨天：
逾期天数、账龄分档、默认单据日期、备份日期全部错一天。systemd 单元里已经写了
`Environment=TZ=Asia/Shanghai`；手工启动时记得 `export TZ=Asia/Shanghai`。

```bash
sudo timedatectl set-timezone Asia/Shanghai
timedatectl | grep "Time zone"
```

---

## 2. 建用户与目录

```bash
sudo useradd --system --create-home --home-dir /var/lib/bookslite --shell /usr/sbin/nologin bookslite
sudo mkdir -p /opt/bookslite /var/lib/bookslite
sudo chown -R bookslite:bookslite /var/lib/bookslite
```

`/opt/bookslite` 放代码（只读），`/var/lib/bookslite` 放数据（可写）。
库文件、附件、备份、`error.log` 全部落在数据目录，**这一个目录就是全部家当**，备份它即可。

---

## 3. 上传代码

```bash
# 本地打包（排除缓存、本地库、测试残留）
# 注意必须排 .tmp 和 tests 的临时库：里面可能带已知口令的调试账号
tar --exclude='__pycache__' --exclude='data' --exclude='shots' \
    --exclude='.tmp' --exclude='.manual' --exclude='*.db' \
    --exclude='*.db-wal' --exclude='*.db-shm' --exclude='*.pyc' \
    -czf bookslite.tar.gz books/

scp bookslite.tar.gz root@你的服务器:/tmp/
ssh root@你的服务器
tar -xzf /tmp/bookslite.tar.gz -C /tmp
sudo cp -r /tmp/books/* /opt/bookslite/
sudo chown -R root:root /opt/bookslite
```

代码目录归 root、只读；运行用户 `bookslite` 只能写数据目录。

---

## 4. Python 环境

```bash
sudo apt update
sudo apt install -y python3 python3-venv python3-pip nginx certbot python3-certbot-nginx
python3 -V          # 需要 3.11+；Ubuntu 22.04 自带 3.10 请改用 24.04 或 deadsnakes PPA

sudo python3 -m venv /opt/bookslite/venv
sudo /opt/bookslite/venv/bin/pip install -r /opt/bookslite/requirements.txt
```

`requirements.txt` 只有一项可选依赖 `cryptography`：装上之后 TOTP 密钥用 Fernet 加密存库
（未安装时降级为 `plain:` 明文并打印告警，仅建议本机试用）。**生产必须装**：

```bash
sudo /opt/bookslite/venv/bin/pip install cryptography
```

加密密钥的存放优先级（与数据库/备份分离保存，避免"库和钥匙一起丢"）：

1. 环境变量 `BOOKS_TOTP_KEY`（32 字节 urlsafe base64，44 字符左右）；
2. 否则自动生成在数据目录 `.totp_key`（权限 0600）。

> 更换/丢失密钥会导致已启用的 2FA 无法验证，需要管理员用 `admin_tool.py reset-2fa` 重置后重新绑定。
> 迁移服务器时务必把 `BOOKS_TOTP_KEY` 或 `.totp_key` 与数据库一起搬走。

---

## 5. 环境文件

```bash
sudo cp /opt/bookslite/deploy/bookslite.env.example /etc/bookslite.env
sudo chmod 600 /etc/bookslite.env
sudo nano /etc/bookslite.env
```

至少要改这三行：

```ini
BOOKS_DATA_DIR=/var/lib/bookslite
BOOKS_ALLOWED_HOSTS=books.example.com
BOOKS_TRUST_PROXY=1
```

首次启动建议同时设 `BOOKS_ADMIN_PASSWORD`（8 位以上、含字母和数字），
省掉"默认 admin123 + 首次登录强制改密"这一步。账号建好后把该行删掉。

---

## 6. systemd

```bash
sudo cp /opt/bookslite/deploy/bookslite.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now bookslite
sudo systemctl status bookslite --no-pager
```

正常启动会打印一段自检信息，**逐条看警告**：

```
  地址: http://127.0.0.1:8080
  数据库: /var/lib/bookslite/books.db
  演示数据: 未写入   反代识别: 开
  允许的 Host: books.example.com
  ⚠️  未强制管理员双因素：对外暴露前请在「安全设置」勾选 ADMIN 强制 2FA
  ⚠️  public_base_url 仍指向本机：密码找回链接会拼错…
```

看到「演示数据: 未写入」「反代识别: 开」「允许的 Host: 你的域名」三项都对，再往下走。

---

## 7. Nginx 与证书

```bash
sudo cp /opt/bookslite/deploy/nginx.conf /etc/nginx/sites-available/bookslite
sudo ln -sf /etc/nginx/sites-available/bookslite /etc/nginx/sites-enabled/bookslite
sudo rm -f /etc/nginx/sites-enabled/default
sudo nano /etc/nginx/sites-available/bookslite      # 把 books.example.com 换成你的域名
sudo nginx -t && sudo systemctl reload nginx
```

先拿证书（Nginx 配置里已留 acme-challenge 通道）：

```bash
sudo certbot --nginx -d books.example.com
```

`http2 on;` 需要 Nginx ≥ 1.25.1；Ubuntu 22.04 自带 1.18，请把该行删掉或改用
`listen 443 ssl http2;` 写法。

验证：

```bash
curl -sS https://books.example.com/api/health
# {"ok": true, "today": "2026-11-01"}
```

如果这里返回 403「非法 Host」→ `BOOKS_ALLOWED_HOSTS` 没配对，改完 `systemctl restart bookslite`。

---

## 8. 首次登录清单（10 分钟）

浏览器打开 `https://books.example.com`，用 admin 登录，按顺序做完：

1. **改密码**（用默认密码时强制）
2. **安全设置 → 绑定 TOTP**，扫码后保存 10 个恢复码；勾选「强制 ADMIN 双因素」
3. **系统设置 → public_base_url** 改成 `https://books.example.com`（否则密码找回链接指向 localhost）
4. **系统设置 → 公司信息**，填公司名称、税号、地址、开户行（对账单抬头与提醒邮件都用它）
5. **基础资料**：往来单位、资金账户（填期初余额与启用日期）、收支类别
6. **汇率**：至少维护本月记账汇率，缺汇率时录入单据会直接报错（这是有意的，避免按 1:1 静默记账）
7. **用户**：给会计/主管建账号，分配 CLERK / APPROVER
8. **导入导出 → 数据备份**：点一次「立即备份」，确认备份列表里有文件

---

## 9. 备份

程序每天在 `remind_hour` 之后自动备份一次，本地保留 7 天 + 4 周。

**注意两件事**：

1. **内置备份是 zip，已包含附件**：`books.db` + `attachments/` + `meta.json` 一起打包，
   恢复时附件一并还原（v3.4.1 起；v3.4 及更早的 `.db` 备份不含附件，仍需整目录备份）。
2. **本地备份不算备份**，必须异地一份（整个数据目录 rsync / 云盘快照都可以）。

```bash
# /etc/cron.d/bookslite-offsite —— 整个数据目录（库 + 附件 + 备份）一起同步
30 3 * * * bookslite rsync -a --delete /var/lib/bookslite/ /mnt/backup/bookslite/ 2>&1 | logger -t bookslite-backup
```

云厂商的对象存储更稳（OSS/COS/S3），用 `rclone` 或厂商 CLI 替换 rsync 即可。
更省事的做法是给数据盘打**云盘快照**（每天一次，保留 7 天），快照天然包含附件。

**恢复演练**（每季度做一次，别等出事才试）：

```bash
sudo systemctl stop bookslite
sudo -u bookslite /opt/bookslite/venv/bin/python /opt/bookslite/backup.py list --data-dir /var/lib/bookslite
sudo -u bookslite /opt/bookslite/venv/bin/python /opt/bookslite/backup.py restore \
  /var/lib/bookslite/ledgers/main/backups/books-20261101-020000.zip \
  --data-dir /var/lib/bookslite --ledger main
sudo systemctl start bookslite
```

`restore` 会先把当前状态另存为 `pre-restore-*.zip` 再覆盖，恢复错了还能退回去；
恢复后自动跑 `PRAGMA integrity_check`，失败自动回滚。zip 与旧版 `.db` 都支持。

---

## 10. 监控

```bash
# 服务是否活着
curl -fsS http://127.0.0.1:8080/api/health || echo DOWN

# 应用错误
journalctl -u bookslite -n 100 --no-pager
tail -n 100 /var/lib/bookslite/error.log

# 磁盘（备份+附件会涨）
df -h /var/lib/bookslite
```

`/api/health` 返回 `{"ok": true, "today": "..."}`，接云监控的 HTTP 探针即可。
Nginx 里已限制该路径只允许内网访问。

---

## 11. 升级

```bash
sudo systemctl stop bookslite
sudo cp -a /var/lib/bookslite /var/lib/bookslite.bak-$(date +%F)   # 先留一份
sudo tar -xzf 新版本.tar.gz -C /tmp
sudo rsync -a --exclude='data' /tmp/books/ /opt/bookslite/
sudo systemctl start bookslite
journalctl -u bookslite -n 30 --no-pager
```

启动时会自动跑 `PRAGMA user_version` 迁移，幂等；但**降级不保证**，所以升级前先备份。

> **从 v3.4 升级到 v3.4.1（结构 v8 → v9）**：自动迁移，无需手工改表。会新增 `totp_used`
> 防重放表并收紧数据守卫触发器；升级后建议在「安全设置」重新检查 2FA 加密状态
> （`admin_tool.py` 可查看密钥来源）。另外 v3.4.1 会话 token 改为哈希入库，
> **升级后所有用户需要重新登录一次**（属预期行为）；备份格式由 `.db` 改为 `.zip`
> （含附件），旧 `.db` 备份仍可直接 restore。

> 从 v3.3 及更早版本升级：首次启动会把老的 `data/books.db` 自动搬到
> `data/ledgers/main/books.db`，`attachments/`、`backups/` 一并移动，并登记为「主账套」。
> 迁移只做一次；迁移后 `data/books.db` 不再存在，属正常现象。

---

## 12. 多账套

一个账套一个独立数据库，互不影响：

```
/var/lib/bookslite/
  control.db                    账套清单（不含业务数据）
  ledgers/main/books.db         主账套
  ledgers/main/attachments/     该账套的附件
  ledgers/main/backups/         该账套的备份
  ledgers/2026/books.db         新建的账套
```

- 在「系统设置 → 账套管理」新建，管理员沿用创建者的登录名与密码
- 备份、提醒、附件都按账套隔离；异地备份仍按**整个数据目录**做（见第 9 节）
- 每个账套独立计数登录失败、独立会话，切账套等于换一套账号
- 最多 20 个账套；账套编码即目录名，只允许小写字母/数字/下划线/横线

---

## 13. 管理员被锁在门外

唯一管理员丢了手机、恢复码也没存时，用离线工具（**必须停服**）：

```bash
sudo systemctl stop bookslite
cd /opt/bookslite
sudo -u bookslite venv/bin/python admin_tool.py list-users
sudo -u bookslite venv/bin/python admin_tool.py reset-2fa admin
sudo -u bookslite venv/bin/python admin_tool.py reset-password admin
sudo -u bookslite venv/bin/python admin_tool.py unlock admin   # 清登录失败锁定
sudo systemctl start bookslite
```

多账套时加 `--ledger <编码>`，默认 `main`。所有操作都会写 `op_log`（操作人记为 `cli`），
重置密码/2FA 会同时吊销该用户全部会话。

---

## 14. 故障排查

| 现象 | 原因 | 处理 |
|---|---|---|
| 首页能开，登录提示「非法 Host」 | 域名不在白名单 | `BOOKS_ALLOWED_HOSTS` 加域名后重启 |
| 登录提示「跨站请求被拒绝」 | Nginx 没透传 `Host` | 加 `proxy_set_header Host $host;` |
| 登录后立刻掉线 / 一直跳登录页 | Cookie 没带 `Secure` 或没带 `X-Forwarded-Proto` | Nginx 加 `proxy_set_header X-Forwarded-Proto $scheme;` |
| 审计日志 ip 全是 127.0.0.1 | 没开 `--trust-proxy` | `BOOKS_TRUST_PROXY=1` |
| 上传附件 413 | Nginx `client_max_body_size` 太小 | 调到 `16m` |
| 导出大批量报表 504 | `proxy_read_timeout` 太短 | 调到 `120s` |
| 重启后数据"没了" | 数据目录在容器临时层 | `BOOKS_DATA_DIR` 指到挂载卷 |
| 502 Bad Gateway | 服务没起来 / 端口不对 | `systemctl status bookslite`，看自检输出 |
| 登录页没有账套下拉 | 只有一个账套 | 正常，两个以上才显示 |
| 切换账套后要求重新登录 | 每个账套账号独立 | 正常 |
| 升级后 `data/books.db` 不见了 | 已迁移为 `data/ledgers/main/books.db` | 正常，见第 11 节 |
| 新建账套后进不去 | 用创建时的登录名+密码 | 密码是创建者在**当时**那个账套的密码 |

---

## 15. 明确不要做的事

- **不要开多进程/多 worker**：SQLite + 进程内提醒线程，只能单实例。要横向扩展得先换 PostgreSQL。
- **不要直接 `--host 0.0.0.0` 暴露 8080**：TLS、限流、访问日志都没有，等于裸奔。
- **不要把 `data/` 放 `/tmp` 或容器可写层**：重启即丢账。
- **不要用 NFS/SMB 挂载数据目录**：SQLite 的 WAL 在网络文件系统上会损坏。
- **不要跳过备份演练**：备份文件损坏只有恢复时才发现。
