// MOCHI Web 版 Service Worker：只缓存同源 GET 静态资源，不碰账本数据/IndexedDB。
// 桌面 app:// 下不注册；这里注册了也会被 protocol 的 CSP 拦下，故由 app.mjs 做协议判断。
const CACHE = 'mochi-ledger-web-v0.8.0';

// 首装即缓存的最小集合；其余模块首次在线访问后按 fetch 事件加入缓存。
// 故意不列 ./src/**，因为工作区里 src/ 是 web/ 的兄弟目录；发布包会把源码并入 web/src/，
// 运行时请求自然会被缓存，不在这里硬编码。
const CORE = [
  './', './index.html', './styles.css', './components/components.css',
  './vendor/sql-wasm.js', './vendor/sql-wasm.wasm',
  './icons/icon.svg', './manifest.webmanifest',
  './app.mjs', './i18n.mjs', './vault-ui.mjs', './data.mjs', './analysis.mjs',
  './store.mjs', './idb-slots.mjs', './leader-lock.mjs', './platform.mjs',
  './components/index.mjs', './components/base.mjs', './components/button.mjs',
  './components/dialog.mjs', './components/empty-state.mjs', './components/field.mjs',
  './components/badge.mjs', './components/toast.mjs', './components/segmented.mjs',
  './components/progress-bar.mjs',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE)
      .then((cache) => cache.addAll(CORE).catch(() => {}))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith('mochi-ledger-web-') && k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  // API 绝不进 SW 缓存：会话、账套列表、密文槽必须由服务器实时返回。
  if (url.pathname.startsWith('/api/')) return;

  // 导航：优先网络拿最新入口，离线时回落到缓存的 index.html
  if (req.mode === 'navigate') {
    event.respondWith(
      fetch(req)
        .then((res) => {
          if (res && res.ok) caches.open(CACHE).then((c) => c.put('./index.html', res.clone()));
          return res;
        })
        .catch(() => caches.match('./index.html')),
    );
    return;
  }

  // 静态资源：缓存优先，后台更新由下一次 activate/清理负责
  event.respondWith(
    caches.match(req).then((hit) => hit || fetch(req).then((res) => {
      if (res && res.ok) caches.open(CACHE).then((c) => c.put(req, res.clone()));
      return res;
    })),
  );
});
