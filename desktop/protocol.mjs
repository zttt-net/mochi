// app:// 特权协议：把仓库里的 web/ 与 src/ 当静态站点提供。
//
// 为什么必须是自定义协议而不是 file:// 或本地 http 服务：
//   1. file:// 不是安全上下文 → crypto.subtle 不可用 → 账本加解密直接失效
//   2. 本地 http 服务端口会被占用，换端口就换 origin → IndexedDB 数据等于丢失
//   3. 自定义协议注册为 standard+secure 后，origin 恒定（app://bookslite），
//      且不开监听端口 → 不触发 Windows 防火墙提示
//
// 安全约定：只读、只允许 root 之内的路径、显式 MIME（.mjs/.wasm 必须对，否则模块和
// WASM 都加载不了）、响应头带 CSP（connect-src 'none' 强制零外连）。
import { protocol } from 'electron';
import path from 'node:path';
import fs from 'node:fs/promises';

export const SCHEME = 'app';
export const HOST = 'bookslite';
export const ORIGIN = `${SCHEME}://${HOST}`;
export const ENTRY_URL = `${ORIGIN}/web/index.html`;

// 显式映射：漏一个就会退回 application/octet-stream，模块会被拒、WASM 编译失败。
const MIME = new Map(Object.entries({
  '.html': 'text/html; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.cjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
  '.wasm': 'application/wasm',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/plain; charset=utf-8',
  '.woff2': 'font/woff2',
}));

// 'wasm-unsafe-eval' 是 Chromium 编译 WebAssembly 所需的 CSP 例外，不是放开 eval；
// script-src 里没有 'unsafe-eval'，也没有远程源。
//
// connect-src 必须是 'self' 而不是 'none'：sql.js 用 fetch 取同源的 sql-wasm.wasm，
// 'none' 会把 WASM 取回来这一步也挡掉。'self' 在 app:// 下就是"只允许读本地包内文件"，
// 真正的零外连由主进程 webRequest 拦截兜底（见 main.mjs lockDownNetwork）。
const CSP = [
  "default-src 'self'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self' data:",
  "worker-src 'self' blob:",
  "connect-src 'self'",
  "media-src 'none'",
  "object-src 'none'",
  "frame-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ');

/** 必须在 app ready 之前调用 */
export function registerPrivilegedScheme() {
  protocol.registerSchemesAsPrivileged([{
    scheme: SCHEME,
    privileges: {
      standard: true,
      secure: true,        // ← 关键：secure context，WebCrypto 才可用
      supportFetchAPI: true, // ← sql.js 用 fetch 取 .wasm
      corsEnabled: true,
      stream: true,
      bypassCSP: false,
    },
  }]);
}

/** 必须在 app ready 之后调用。root 是包含 web/ 与 src/ 的目录（dev 下是仓库根，打包后是 app.asar） */
export function installProtocolHandler({ root }) {
  const rootAbs = path.resolve(root);
  const prefix = rootAbs + path.sep;

  protocol.handle(SCHEME, async (request) => {
    let url;
    try {
      url = new URL(request.url);
    } catch {
      return new Response('bad request', { status: 400 });
    }
    if (url.host !== HOST) return new Response('not found', { status: 404 });
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return new Response('method not allowed', { status: 405 });
    }

    // 只接受 GET；路径做穿越防护（../、绝对路径、编码后的 %2e%2e 都要挡住）
    let rel;
    try {
      rel = decodeURIComponent(url.pathname).replace(/^\/+/, '');
    } catch {
      return new Response('bad request', { status: 400 });
    }
    if (!rel) rel = 'web/index.html';
    const abs = path.resolve(rootAbs, rel);
    if (abs !== rootAbs && !abs.startsWith(prefix)) {
      return new Response('forbidden', { status: 403 });
    }

    let data;
    try {
      data = await fs.readFile(abs); // fs 能直接读 asar 内的文件
    } catch {
      return new Response('not found', { status: 404 });
    }

    const type = MIME.get(path.extname(abs).toLowerCase()) ?? 'application/octet-stream';
    const isEntry = rel === 'web/index.html' || rel === 'index.html';
    const headers = {
      'content-type': type,
      'content-length': String(data.byteLength),
      'content-security-policy': CSP,
      'x-content-type-options': 'nosniff',
      // 入口 HTML 必须每次最新；其余静态资源允许短缓存，避免每次启动都重新读 47 个文件。
      // 5 分钟上限同时限制了升级后拿到旧资源的窗口；CSP 仍逐响应下发，不受缓存影响。
      'cache-control': isEntry ? 'no-store' : 'public, max-age=300',
    };
    return new Response(request.method === 'HEAD' ? null : data, { status: 200, headers });
  });
}
