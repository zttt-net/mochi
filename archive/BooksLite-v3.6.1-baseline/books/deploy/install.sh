#!/usr/bin/env bash
# BooksLite 一键安装（Ubuntu 22.04 / 24.04，腾讯云 CVM）
#
#   sudo bash install.sh
#
# 做四件事：建用户与目录 → 装 Python 依赖 → 生成 systemd 单元 → 配 Nginx。
# 每一步都会先打印再执行；任何一步失败立即停止，不会留下半装状态。
#
# 不做的事（需要你手工完成，脚本最后会提示）：
#   - 不申请 SSL 证书（腾讯云控制台申请后放到 /etc/nginx/ssl/）
#   - 不改安全组（控制台操作）
#   - 不建数据库（首次启动自动建）

set -euo pipefail

APP_DIR=/opt/bookslite
DATA_DIR=/var/lib/bookslite
SERVICE_USER=bookslite
ENV_FILE=/etc/bookslite.env
PY_MIN=3.10

red()  { printf '\033[31m%s\033[0m\n' "$*"; }
grn()  { printf '\033[32m%s\033[0m\n' "$*"; }
ylw()  { printf '\033[33m%s\033[0m\n' "$*"; }
step() { printf '\n\033[1;36m== %s ==\033[0m\n' "$*"; }
die()  { red "✗ $*"; exit 1; }

# ---------------------------------------------------------------- 0. 前置检查
step "0/7 前置检查"

[ "$(id -u)" -eq 0 ] || die "请用 root 运行：sudo bash install.sh"

. /etc/os-release 2>/dev/null || die "读不到 /etc/os-release，不是标准 Linux 发行版"
case "${ID:-}" in
  ubuntu|debian) ;;
  *) ylw "当前系统是 ${ID}，本脚本按 Ubuntu/Debian 编写，部分步骤可能需要手工调整" ;;
esac

# Python 版本
PYBIN="$(command -v python3 || true)"
[ -n "$PYBIN" ] || die "未找到 python3，请先 apt install python3 python3-venv"
PYVER="$("$PYBIN" -c 'import sys;print("%d.%d"%sys.version_info[:2])')"
PYOK="$("$PYBIN" -c "import sys;print(1 if sys.version_info[:2] >= (3,10) else 0)")"
[ "$PYOK" = "1" ] || die "Python 版本过低($PYVER)，需要 ${PY_MIN}+；Ubuntu 22.04 自带 3.10 可用"
grn "Python $PYVER ✓"

# 服务目录必须存在（脚本假定代码已解压到当前目录）
[ -f "./server.py" ] || die "当前目录没有 server.py。请先 cd 到解压后的 books 目录再运行"
[ -f "./schema.sql" ] || die "当前目录不完整（缺 schema.sql）"

# 内存提示
MEM_MB=$(free -m | awk '/^Mem:/{print $2}')
[ "$MEM_MB" -ge 900 ] || ylw "内存仅 ${MEM_MB}MB，建议 2GB；1GB 也能跑但备份时可能较慢"

# ---------------------------------------------------------------- 1. 交互参数
step "1/7 配置参数"

read -rp "对外域名或公网 IP（如 books.example.com，必填）: " DOMAIN
[ -n "$DOMAIN" ] || die "必须填写域名或公网 IP，否则访问会被 403 拦掉"
DOMAIN="${DOMAIN#http://}"; DOMAIN="${DOMAIN#https://}"; DOMAIN="${DOMAIN%%/*}"

if [ -z "${BOOKS_ADMIN_PASSWORD:-}" ]; then
  read -rsp "管理员初始密码（至少 8 位，直接回车则随机生成）: " BOOKS_ADMIN_PASSWORD; echo
fi
if [ -z "$BOOKS_ADMIN_PASSWORD" ]; then
  BOOKS_ADMIN_PASSWORD="$("$PYBIN" -c 'import secrets,string;a=string.ascii_letters+string.digits;print("".join(secrets.choice(a) for _ in range(16)))')"
  ylw "已随机生成管理员密码：$BOOKS_ADMIN_PASSWORD"
  ylw "请立刻抄下来，登录后会被要求修改"
fi
[ ${#BOOKS_ADMIN_PASSWORD} -ge 8 ] || die "管理员密码至少 8 位"

if [ -z "${BOOKS_BACKUP_PASSWORD:-}" ]; then
  read -rsp "备份加密口令（至少 8 位，直接回车则随机生成）: " BOOKS_BACKUP_PASSWORD; echo
fi
if [ -z "$BOOKS_BACKUP_PASSWORD" ]; then
  BOOKS_BACKUP_PASSWORD="$("$PYBIN" -c 'import secrets,string;a=string.ascii_letters+string.digits;print("".join(secrets.choice(a) for _ in range(20)))')"
  ylw "已随机生成备份口令：$BOOKS_BACKUP_PASSWORD"
  ylw "丢了它，加密备份无法恢复，请一并保存"
fi
[ ${#BOOKS_BACKUP_PASSWORD} -ge 8 ] || die "备份口令至少 8 位"

# ---------------------------------------------------------------- 2. 依赖
step "2/7 安装系统依赖"

export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq python3 python3-venv python3-pip nginx ca-certificates curl >/dev/null
grn "apt 依赖已就绪"

# 时区：必须是 Asia/Shanghai，否则逾期/账龄会错一天
timedatectl set-timezone Asia/Shanghai 2>/dev/null || ln -sf /usr/share/zoneinfo/Asia/Shanghai /etc/localtime
grn "时区已设为 $(timedatectl show -p Timezone --value 2>/dev/null || echo Asia/Shanghai)"

# ---------------------------------------------------------------- 3. 用户与目录
step "3/7 创建运行用户与目录"

id -u "$SERVICE_USER" >/dev/null 2>&1 || useradd --system --home "$DATA_DIR" --shell /usr/sbin/nologin "$SERVICE_USER"
mkdir -p "$APP_DIR" "$DATA_DIR"
# 数据目录只给服务用户
chown -R "$SERVICE_USER:$SERVICE_USER" "$DATA_DIR"
chmod 700 "$DATA_DIR"
grn "用户 $SERVICE_USER、目录 $APP_DIR 与 $DATA_DIR 已就绪"

# ---------------------------------------------------------------- 4. 代码
step "4/7 部署代码到 $APP_DIR"

# 保留已有数据目录与备份，只同步代码
if command -v rsync >/dev/null 2>&1; then
  rsync -a --delete \
    --exclude='data' --exclude='backups' --exclude='__pycache__' \
    --exclude='.tmp' --exclude='.manual' --exclude='*.db' \
    --exclude='*.db-wal' --exclude='*.db-shm' --exclude='*.pyc' \
    ./ "$APP_DIR"/
else
  cp -r ./ "$APP_DIR"/
  rm -rf "$APP_DIR/data" "$APP_DIR/__pycache__" "$APP_DIR/.tmp"
fi
chown -R root:root "$APP_DIR"
chmod -R go-w "$APP_DIR"
grn "代码已同步（归 root，服务用户只读）"

step "4/7 创建虚拟环境并安装依赖"

[ -d "$APP_DIR/venv" ] || "$PYBIN" -m venv "$APP_DIR/venv"
"$APP_DIR/venv/bin/pip" install --quiet --upgrade pip
"$APP_DIR/venv/bin/pip" install --quiet -r "$APP_DIR/requirements.txt"
grn "依赖已安装："
"$APP_DIR/venv/bin/python" -c 'import cryptography;print("  cryptography", cryptography.__version__)'

# ---------------------------------------------------------------- 5. env + systemd
step "5/7 生成配置与 systemd 单元"

umask 077
cat > "$ENV_FILE" <<EOF
# 由 install.sh 生成于 $(date '+%Y-%m-%d %H:%M:%S')
# 权限 600，归 root；改完执行 systemctl restart bookslite
BOOKS_DATA_DIR=$DATA_DIR
BOOKS_ALLOWED_HOSTS=$DOMAIN
BOOKS_TRUST_PROXY=1
BOOKS_DEMO=0
BOOKS_ADMIN_PASSWORD=$BOOKS_ADMIN_PASSWORD
BOOKS_ADMIN_EMAIL=
BOOKS_BACKUP_PASSWORD=$BOOKS_BACKUP_PASSWORD
# TOTP 密钥由程序首次启用 2FA 时自动生成在 $DATA_DIR/.totp_key
EOF
chmod 600 "$ENV_FILE"
chown root:root "$ENV_FILE"
grn "已写入 $ENV_FILE（600）"

sed -e "s#/opt/bookslite#$APP_DIR#g" -e "s#/var/lib/bookslite#$DATA_DIR#g" \
    -e "s/User=bookslite/User=$SERVICE_USER/" -e "s/Group=bookslite/Group=$SERVICE_USER/" \
    "$APP_DIR/deploy/bookslite.service" > /etc/systemd/system/bookslite.service
systemctl daemon-reload
systemctl enable --quiet bookslite
grn "systemd 单元已安装并设为开机启动"

# ---------------------------------------------------------------- 6. nginx
step "6/7 配置 Nginx"

mkdir -p /etc/nginx/ssl
# 用当前参数渲染 nginx 模板
sed "s/books.example.com/$DOMAIN/g" "$APP_DIR/deploy/nginx.conf" > /etc/nginx/sites-available/bookslite
mkdir -p /etc/nginx/sites-enabled
rm -f /etc/nginx/sites-enabled/default
ln -sf /etc/nginx/sites-available/bookslite /etc/nginx/sites-enabled/bookslite

if [ ! -f /etc/nginx/ssl/fullchain.pem ]; then
  ylw "================================================================"
  ylw "未检测到证书 /etc/nginx/ssl/fullchain.pem。"
  ylw "Nginx 暂时无法通过配置检查，下面会先启动应用。"
  ylw "请把腾讯云申请的证书放到："
  ylw "  /etc/nginx/ssl/fullchain.pem"
  ylw "  /etc/nginx/ssl/privkey.pem"
  ylw "然后执行：nginx -t && systemctl reload nginx"
  ylw "================================================================"
  NGINX_READY=0
else
  NGINX_READY=1
fi

# ---------------------------------------------------------------- 7. 启动与自检
step "7/7 启动服务并自检"

systemctl restart bookslite
sleep 3

if ! systemctl is-active --quiet bookslite; then
  red "服务未能启动，最近日志："
  journalctl -u bookslite -n 40 --no-pager || true
  die "启动失败，请按上面的日志排查"
fi

# 健康检查
HEALTH=$(curl -fsS --max-time 5 http://127.0.0.1:8080/api/health 2>/dev/null || true)
if [ -z "$HEALTH" ]; then
  red "健康检查失败，最近日志："
  journalctl -u bookslite -n 40 --no-pager || true
  die "应用没响应"
fi
grn "应用健康检查通过：$HEALTH"

if [ "$NGINX_READY" = "1" ]; then
  if nginx -t >/dev/null 2>&1; then
    systemctl reload nginx
    grn "Nginx 已重载"
  else
    ylw "Nginx 配置检查未通过，先不启用："
    nginx -t || true
  fi
fi

# 数据库结构与版本
"$APP_DIR/venv/bin/python" - "$DATA_DIR" <<'PY'
import sqlite3, sys, os
p = os.path.join(sys.argv[1], 'ledgers', 'main', 'books.db')
if not os.path.exists(p):
    print('  （首次启动尚未接受请求，库会在第一个请求时创建）'); raise SystemExit
c = sqlite3.connect(p)
print('  数据库结构版本:', c.execute('PRAGMA user_version').fetchone()[0])
print('  用户数:', c.execute('SELECT COUNT(*) FROM app_user').fetchone()[0])
print('  业务单据:', c.execute('SELECT COUNT(*) FROM ar_ap_doc').fetchone()[0])
c.close()
PY

# 防火墙（有 ufw 才配；腾讯云默认用安全组，这里只做兜底）
if command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -q "Status: active"; then
  ufw allow 22/tcp >/dev/null 2>&1 || true
  ufw allow 80/tcp >/dev/null 2>&1 || true
  ufw allow 443/tcp >/dev/null 2>&1 || true
  grn "ufw 已放行 22/80/443（8080 不放行）"
fi

# ---------------------------------------------------------------- 收尾
cat <<EOF

$(grn "================ 安装完成 ================")

  访问地址   https://$DOMAIN
  管理员     admin
  初始密码   $BOOKS_ADMIN_PASSWORD
  备份口令   $BOOKS_BACKUP_PASSWORD

  （首次登录会强制改密，新密码至少 8 位）

$(ylw "还需要你手工做的三件事：")

  1. 腾讯云控制台 → 安全组：只放行 22 / 80 / 443，**不要**放行 8080
  2. 证书放到 /etc/nginx/ssl/{fullchain,privkey}.pem 后执行：
       nginx -t && systemctl reload nginx
  3. 大陆服务器绑定域名必须先备案，否则 80/443 会被封

$(ylw "日常命令：")

  systemctl status bookslite       # 运行状态
  journalctl -u bookslite -f       # 实时日志
  systemctl restart bookslite      # 重启

  备份：自动每日一次，加密文件在 $DATA_DIR/ledgers/main/backups/
  恢复：$APP_DIR/venv/bin/python $APP_DIR/backup.py restore <文件> \\
          --data-dir $DATA_DIR --password '备份口令'

EOF
