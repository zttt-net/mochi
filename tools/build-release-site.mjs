#!/usr/bin/env node
// 组装「可直接丢到 Web 服务器根目录」的线上发布站。
//
// 为什么需要这一层：build-release 产出的是 zip（给人下载/解包），desktop-build 产出的是
// exe（给人安装），但用户说「放到服务器测试」需要的是一个打开域名就能用的站点：
//   - 根 index.html：落地页，给出三条入口 + 安全上下文自检 + 校验和
//   - app/         ：自包含 Web 版（web/ 内含 web/src/，不再要求同级目录）
//   - downloads/   ：桌面安装包 / 便携版 / Web 源码包 + 各自的校验清单
//
// 脚本会先核对 exe 与桌面校验清单的哈希一致，避免站点上挂着过期的校验和。
// 所有名字/哈希都从 package.json 与清单读取，不写死版本号。
import { readFileSync, writeFileSync, mkdirSync, rmSync, cpSync, existsSync, statSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';

const ROOT = process.cwd();
const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
const { name, version } = pkg;

const OUT = join(ROOT, 'dist-release');
const WEB_DIR = join(ROOT, 'dist', `${name}-${version}`);
const WEB_ZIP = join(ROOT, 'dist', `${name}-${version}.zip`);
const WEB_SUMS = join(ROOT, 'dist', `SHA256SUMS-${version}.txt`);
const DESK_DIR = join(ROOT, 'dist-desktop', `v${version}`);
const DESK_SUMS = join(DESK_DIR, `SHA256SUMS-desktop-${version}.txt`);
const SETUP = join(DESK_DIR, `mochi-ledger-Setup-${version}-x64.exe`);
const PORTABLE = join(DESK_DIR, `mochi-ledger-${version}-x64.exe`);
const ICON_SVG = join(ROOT, 'assets', 'icon.svg');
const COPYRIGHT = join(ROOT, 'docs', 'COPYRIGHT.md');
const PRIVACY = join(ROOT, 'docs', 'PRIVACY.md');

const sha256 = (p) => createHash('sha256').update(readFileSync(p)).digest('hex');
const mb = (p) => `${(statSync(p).size / 1048576).toFixed(1)} MB`;
const fail = (m) => { console.error(`✗ ${m}`); process.exit(1); };

/* ---------- 前置检查 ---------- */
for (const [p, label] of [
  [WEB_DIR, 'Web 解包目录'], [WEB_ZIP, 'Web zip'], [WEB_SUMS, 'Web 校验清单'],
  [DESK_SUMS, '桌面校验清单'], [SETUP, '安装包'], [PORTABLE, '便携版'], [ICON_SVG, '图标源'],
  [COPYRIGHT, '版权声明'], [PRIVACY, '隐私协议'],
]) {
  if (!existsSync(p)) fail(`缺少${label}：${p}（先跑 npm run release 与 npm run desktop:build）`);
}

// exe 哈希必须和清单一致，否则站点上挂的是过期校验和
const deskSumsText = readFileSync(DESK_SUMS, 'utf8');
for (const exe of [SETUP, PORTABLE]) {
  const base = exe.split(/[\\/]/).pop();
  const line = deskSumsText.split(/\r?\n/).find((l) => l.endsWith(`  ${base}`));
  if (!line) fail(`桌面校验清单里没有 ${base}`);
  const expect = line.trim().split(/\s+/)[0];
  const actual = sha256(exe);
  if (expect !== actual) fail(`${base} 哈希不符（清单 ${expect.slice(0, 12)}… / 实际 ${actual.slice(0, 12)}…）`);
}

const sumOf = (text, base) => {
  const line = text.split(/\r?\n/).find((l) => l.endsWith(`  ${base}`));
  return line ? line.trim().split(/\s+/)[0] : '';
};
const webSumsText = readFileSync(WEB_SUMS, 'utf8');
const webZipName = `${name}-${version}.zip`;
const setupName = `mochi-ledger-Setup-${version}-x64.exe`;
const portableName = `mochi-ledger-${version}-x64.exe`;
const hashes = {
  webZip: sumOf(webSumsText, webZipName),
  setup: sumOf(deskSumsText, setupName),
  portable: sumOf(deskSumsText, portableName),
};

/* ---------- 组装目录 ---------- */
rmSync(OUT, { recursive: true, force: true });
mkdirSync(join(OUT, 'downloads'), { recursive: true });
mkdirSync(join(OUT, 'assets'), { recursive: true });
cpSync(join(WEB_DIR, 'web'), join(OUT, 'app', 'web'), { recursive: true }); // web/ 已自带 web/src/，拖走即用
cpSync(join(WEB_DIR, 'tests'), join(OUT, 'app', 'tests'), { recursive: true }); // 随包测试
cpSync(join(WEB_DIR, 'RELEASE.json'), join(OUT, 'app', 'RELEASE.json'));
cpSync(SETUP, join(OUT, 'downloads', setupName));
cpSync(PORTABLE, join(OUT, 'downloads', portableName));
cpSync(WEB_ZIP, join(OUT, 'downloads', webZipName));
cpSync(DESK_SUMS, join(OUT, 'downloads', `SHA256SUMS-desktop-${version}.txt`));
cpSync(WEB_SUMS, join(OUT, 'downloads', `SHA256SUMS-web-${version}.txt`));
// 用户真正下载的是这三个文件；另出一份只含它们的清单，避免受众错位。
writeFileSync(join(OUT, 'downloads', `SHA256SUMS-downloads-${version}.txt`), [
  `${hashes.webZip}  ${webZipName}`,
  `${hashes.setup}  ${setupName}`,
  `${hashes.portable}  ${portableName}`,
].join('\n') + '\n');
cpSync(ICON_SVG, join(OUT, 'assets', 'icon.svg'));
cpSync(COPYRIGHT, join(OUT, 'COPYRIGHT.md'));   // 法律文件放站点根目录，便于用户提供入口
cpSync(PRIVACY, join(OUT, 'PRIVACY.md'));

/* ---------- 落地页 ---------- */
// 内联同一份 SVG：落地页、Web 版、exe 用同一个造型，不存在「某处还是旧图标」。
const svg = readFileSync(ICON_SVG, 'utf8').replace(/<!--[\s\S]*?-->/g, '').trim();
const iconHref = `data:image/svg+xml,${encodeURIComponent(svg)}`;

const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>麻薯账本（Mochi）· 下载与在线版</title>
<link rel="icon" type="image/svg+xml" href="${iconHref}">
<style>
  :root{--bg:#f6f8fb;--card:#fff;--ink:#232a36;--muted:#6b7280;--line:#e6e9ef;--pink:#F2A0A1;--green:#8A9A5B;--cream:#FFFBF5}
  *{box-sizing:border-box}
  body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.6 system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif}
  .wrap{max-width:960px;margin:0 auto;padding:48px 20px 64px}
  header{display:flex;align-items:center;gap:18px;margin-bottom:28px}
  header .logo{width:72px;height:72px;flex:none;filter:drop-shadow(0 3px 8px rgba(0,0,0,.08))}
  h1{margin:0;font-size:28px;letter-spacing:.3px}
  .sub{color:var(--muted);font-size:14px;margin-top:2px}
  .badge{display:inline-block;background:var(--cream);border:1px solid var(--line);border-radius:999px;padding:2px 12px;font-size:12px;color:#8a6d3b;margin-left:8px;vertical-align:middle}
  #env{display:flex;gap:12px;align-items:flex-start;border-radius:12px;padding:14px 16px;margin-bottom:26px;font-size:14px}
  #env.ok{background:#eef7ee;border:1px solid #cfe6cf;color:#2f6b31}
  #env.warn{background:#fff8e6;border:1px solid #f0dda8;color:#8a6100}
  #env b{white-space:nowrap}
  .grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:16px}
  .card{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:22px;display:flex;flex-direction:column;gap:10px;box-shadow:0 2px 10px rgba(20,30,50,.04)}
  .card h2{margin:0;font-size:18px}
  .card .tag{font-size:12px;color:var(--muted)}
  .card p{margin:0;color:var(--muted);font-size:13.5px;flex:1}
  .btn{display:block;text-align:center;text-decoration:none;padding:10px 14px;border-radius:9px;font-weight:600;font-size:14px}
  .btn.primary{background:var(--pink);color:#5a2f31}
  .btn.ghost{background:#f3f5f8;color:var(--ink);border:1px solid var(--line)}
  details{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:16px 20px;margin-top:20px}
  summary{cursor:pointer;font-weight:600}
  code{font:12px/1.7 ui-monospace,Consolas,monospace;background:#f3f5f8;padding:1px 6px;border-radius:4px;word-break:break-all}
  .kv{display:grid;grid-template-columns:150px 1fr;gap:6px 14px;margin-top:12px;font-size:13px}
  footer{margin-top:28px;color:var(--muted);font-size:13px;text-align:center}
</style>
</head>
<body>
<div class="wrap">
  <header>
    <img class="logo" src="${iconHref}" alt="麻薯账本图标">
    <div>
      <h1>麻薯账本（Mochi）<span class="badge">v${version}</span></h1>
      <div class="sub">个人 / 家庭离线记账 · 数据只存本机 · 零联网</div>
    </div>
  </header>

  <div id="env"></div>

  <div class="grid">
    <div class="card">
      <h2>在线版</h2>
      <div class="tag">浏览器直接打开，无需安装</div>
      <p>数据与桌面版同源，账号密码在本机派生密钥，云端不保存任何账目。需要 HTTPS（或 localhost）。</p>
      <a class="btn primary" href="./app/web/index.html">打开在线版 →</a>
    </div>
    <div class="card">
      <h2>Windows 安装包</h2>
      <div class="tag">${mb(SETUP)} · NSIS 按用户安装</div>
      <p>双击安装，不请求管理员权限，装到 %LOCALAPPDATA%\\Programs\\；卸载干净，账本数据保留。</p>
      <a class="btn primary" href="./downloads/${setupName}">下载安装包 ↓</a>
    </div>
    <div class="card">
      <h2>Windows 便携版</h2>
      <div class="tag">${mb(PORTABLE)} · 单文件免安装</div>
      <p>拷到 U 盘或任意目录双击即用，不写注册表；适合临时机器和快速验证。</p>
      <a class="btn ghost" href="./downloads/${portableName}">下载便携版 ↓</a>
    </div>
  </div>

  <details>
    <summary>校验和（SHA-256）与校验方法</summary>
    <div class="kv">
      <span>安装包</span><code>${hashes.setup}</code>
      <span>便携版</span><code>${hashes.portable}</code>
      <span>Web 源码包</span><code>${hashes.webZip}</code>
    </div>
    <p style="color:var(--muted);font-size:13px;margin:12px 0 0">
      下载后在文件所在目录执行 <code>sha256sum -c SHA256SUMS-downloads-${version}.txt</code>。
      该清单只列上面三个下载件，随包放在 <code>downloads/</code>；开发用清单另外保留。
    </p>
  </details>

  <footer>
    <a href="./README-DEPLOY.md">服务器部署说明</a> ·
    <a href="./COPYRIGHT.md">版权声明</a> ·
    <a href="./PRIVACY.md">隐私协议</a>
    <br>账本加密使用 PBKDF2-SHA256 (210k) + AES-GCM-256，密钥不落盘
  </footer>
</div>
<script>
(function () {
  var el = document.getElementById('env');
  if (window.isSecureContext) {
    el.className = 'ok';
    el.innerHTML = '<b>✓ 安全上下文</b><span>当前是 HTTPS 或 localhost，在线版的账本加密可正常使用。</span>';
  } else {
    el.className = 'warn';
    el.innerHTML = '<b>⚠ HTTP 非安全地址</b><span>浏览器会禁用 WebCrypto，在线版无法创建/解锁账本。请给站点配置 HTTPS（本机用 localhost 也可），或先下载桌面版测试。</span>';
  }
})();
</script>
</body>
</html>
`;
writeFileSync(join(OUT, 'index.html'), html);

/* ---------- 部署说明 ---------- */
const deploy = `# 麻薯账本（Mochi）v${version} · 服务器部署说明

## 一、放哪里

把本目录（\`dist-release/\`）整个丢到 Web 服务器的站点根目录，打开域名即可：

| 路径 | 内容 |
|---|---|
| \`/index.html\` | 落地页（三条入口 + 环境自检 + 校验和） |
| \`/app/web/index.html\` | **在线版入口** |
| \`/app/web/\` | **自包含在线版**（源码已并入 \`app/web/src/\`，拖走即用） |
| \`/app/tests/\` | 随包单元测试与脱敏夹具 |
| \`/downloads/*.exe\` | 桌面安装包 / 便携版（ASCII 文件名） |
| \`/downloads/SHA256SUMS-downloads-*.txt\` | 用户下载件校验清单 |

## 二、HTTPS 是硬要求（最重要）

账本加密走浏览器 \`crypto.subtle\`（PBKDF2 210k → AES-GCM-256），而 WebCrypto **只在安全上下文可用**：

- \`https://\` 域名 → ✅ 完整可用
- \`http://localhost\` / \`http://127.0.0.1\` → ✅ 完整可用（本机测试最省事）
- \`http://<局域网 IP 或域名>\` → ❌ \`crypto.subtle\` 不存在，建账本直接失败

落地页会自动检测并提示，但**功能不会自动降级**。测试建议：

\`\`\`bash
# 在本机跑，localhost 天然是安全上下文
cd dist-release
python -m http.server 8080 --bind 127.0.0.1
# 浏览器打开 http://127.0.0.1:8080/
\`\`\`

对外提供则务必上 HTTPS（Let's Encrypt 即可）。桌面版是 \`app://\` 特权协议，不受此限制。

## 三、MIME 配置

原生 ESM + WASM 对 MIME 敏感，静态服务器需正确返回：

| 扩展名 | Content-Type |
|---|---|
| \`.mjs\` / \`.js\` | \`text/javascript; charset=utf-8\` |
| \`.wasm\` | \`application/wasm\` |
| \`.svg\` | \`image/svg+xml\` |
| \`.json\` | \`application/json; charset=utf-8\` |
| \`.webmanifest\` | \`application/manifest+json\` |

Nginx 示例：

\`\`\`nginx
types {
  text/javascript                  js mjs;
  application/wasm                 wasm;
  image/svg+xml                    svg;
  application/json; charset=utf-8  json;
  application/manifest+json        webmanifest;
}
location / {
  try_files $uri $uri/ =404;
}
\`\`\`

Python \`http.server\` 对 \`.mjs\` 可能返回 \`application/octet-stream\`；若控制台报
"Failed to load module script"，换 Nginx/Caddy 或补一行 MIME 映射。

## 四、数据说明

- 账本默认存在**浏览器本地 IndexedDB**，不上传服务器；origin 变了（换域名/换端口）等于换了一台机器，
  需要用数据页的 \`.blbk\` 备份迁移。
- 服务器当前只是静态文件托管，不接收、不保存任何账目，也不需要任何后端或数据库。
- 设置页可切到「服务器（本地模拟）」：它只是本机第二个 IndexedDB（\`mochi-server-sim\`），
  **不是远程服务器**，仅用于验证位置切换与状态显示，不能当作云备份。
- 桌面版数据存在 \`%APPDATA%\\MochiLedger\`，与浏览器版互不共享，靠 \`.blbk\` 互导。

## 五、正式服务器存储要求（当前未启用）

若要上线真正的"服务器存储"，必须先在 WorkBuddy 开通云服务并使用同一 \`applicationId\` 发布，
然后满足：邮箱注册/登录与会话、按 \`userId\` 严格隔离账套、服务端只存密文槽、前端只用 \`publicConfig\`
的 \`endpoint\`/\`publishableKey\`/\`oauthRelayBaseUrl\`（禁止硬编码）、全站 HTTPS、离线与配额失败提示、
乐观并发控制避免两端写入互相覆盖。详见包内 \`docs/SERVER-STORAGE.md\`。

**在云服务开通并验收前，不要向用户宣称支持服务器存储。**

## 六、校验

\`\`\`bash
cd downloads
sha256sum -c SHA256SUMS-downloads-${version}.txt   # 用户下载件（exe + Web zip）
# 下面两份是开发用清单，列的是包内逐文件，用户通常不需要
sha256sum -c SHA256SUMS-desktop-${version}.txt
sha256sum -c SHA256SUMS-web-${version}.txt
\`\`\`

## 七、重新生成

\`\`\`bash
npm run release          # Web 包：gate → build → verify → smoke
npm run desktop:build    # 桌面 exe（或 npm run desktop:release 全套）
npm run release:site     # 组装本目录
\`\`\`
`;
writeFileSync(join(OUT, 'README-DEPLOY.md'), deploy);

/* ---------- 自检 ---------- */
const required = ['index.html', 'README-DEPLOY.md', 'COPYRIGHT.md', 'PRIVACY.md',
  'app/web/index.html', 'app/web/src/app-version.mjs', 'app/web/sw.js', 'app/tests/README.md',
  'assets/icon.svg', `downloads/${setupName}`, `downloads/${portableName}`, `downloads/${webZipName}`];
for (const rel of required) {
  if (!existsSync(join(OUT, rel))) fail(`组装后缺少 ${rel}`);
}
// 复制后复核哈希，确保站点上的文件与清单一致
for (const [rel, expect] of [[`downloads/${setupName}`, hashes.setup], [`downloads/${portableName}`, hashes.portable], [`downloads/${webZipName}`, hashes.webZip]]) {
  if (sha256(join(OUT, rel)) !== expect) fail(`复制后哈希不符：${rel}`);
}
let count = 0; let bytes = 0;
(function walk(d) {
  for (const n of readdirSync(d)) {
    const a = join(d, n);
    if (statSync(a).isDirectory()) walk(a);
    else { count += 1; bytes += statSync(a).size; }
  }
})(OUT);

console.log(JSON.stringify({
  ok: true, version, site: 'dist-release/', files: count,
  sizeMB: Number((bytes / 1048576).toFixed(1)),
  entry: 'dist-release/index.html',
  webEntry: 'dist-release/app/web/index.html',
  hashes,
}, null, 2));
