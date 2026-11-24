# 麻薯账本自托管服务器（v0.12.0）

零依赖 Node.js 服务：只提供邮箱账号、按用户隔离的账套元数据与**加密后的账本槽**，不接触明文账目。

## 运行

需要 Node.js 20+（建议 22 LTS）：

```bash
cd mochi-server-0.12.0
# Linux / macOS
./start.sh
# Windows
start.bat
# 或手动
PORT=8080 node server.mjs
```

默认监听 `8080`，数据写在同目录 `server-data/db.json`。可用环境变量覆盖：

| 变量 | 默认 | 说明 |
|---|---|---|
| `PORT` | `8080` | 监听端口 |
| `MOCHI_SERVER_DATA` | `./server-data` | 数据目录（务必持久化备份） |
| `MOCHI_PUBLIC_DIR` | `./public` | 静态站点目录 |

## 必须放在 HTTPS 反向代理后面

服务本身只监听本机 HTTP，不处理 TLS。请用 Nginx/Caddy 终结 HTTPS，并把 `/api/` 与静态文件都代理到本服务。

- 浏览器 `crypto.subtle` 只在 HTTPS / localhost 可用；
- 登录 cookie 是 `HttpOnly; SameSite=Strict`；如果你在代理层配置正确，建议再加 `Secure`（当前版本未自动识别 HTTPS，见下方说明）。

Nginx 示例：

```nginx
server {
  listen 443 ssl http2;
  server_name ledger.example.com;
  ssl_certificate     /etc/letsencrypt/live/ledger.example.com/fullchain.pem;
  ssl_certificate_key /etc/letsencrypt/live/ledger.example.com/privkey.pem;

  location / {
    proxy_pass http://127.0.0.1:8080;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Proto https;
  }
}
```

## 防火墙与备份

- 只让反向代理访问 `8080`，不要直接暴露公网。
- 定期备份 `server-data/db.json`；它包含用户哈希口令、账套元数据与密文槽。丢失即无法恢复。
- 服务端没有账本密钥；即使数据库泄露，攻击者拿到的也只是 LVLT1 密文，仍需离线爆破每个账套口令（PBKDF2 210k）。

## 已知限制

- 尚未内置速率限制、邮件验证、账号找回；生产环境请在代理层加限流，并自行接入邮件服务。
- 未自动给 cookie 加 `Secure` 标志：如果把服务暴露在 HTTPS 域名后，请确保浏览器只通过 HTTPS 访问。
- 单进程 JSON 存储，适合个人/家庭规模；不适合高并发或多实例部署。
- 版本冲突（两端同时写）返回 409，客户端必须重新拉取后再写。

## API

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/api/register` | `{email,password}` 注册并建会话 |
| POST | `/api/login` | 登录 |
| POST | `/api/logout` | 退出 |
| GET | `/api/me` | 会话状态 |
| GET/POST | `/api/vaults` | 账套列表/创建或更新元数据 |
| GET/PATCH/DELETE | `/api/vaults/:id` | 账套元数据 |
| GET/PUT | `/api/vaults/:id/records` | 密文槽（PUT 带 `expectedVersion`） |
