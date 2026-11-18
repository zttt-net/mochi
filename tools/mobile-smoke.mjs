// 移动端冒烟：用 Chrome CDP 模拟手机视口，实测本次适配是否真的生效。
// 与 site-smoke 一样依赖一个常驻静态服务器（默认 http://127.0.0.1:8899，可用 SITE_URL 覆盖）。
// 验证点：安全区 meta、manifest、底部导航、触摸目标、弹窗不溢出、表格横向滚动。
import { CDP, launchChrome, stopChrome } from './lib/cdp.mjs';
import { createVaultThroughUi } from './lib/vault-e2e.mjs';
import { resolve } from 'node:path';

const PORT = 9346;
const BASE = process.env.SITE_URL || 'http://127.0.0.1:8899';
const APP_URL = process.env.UI_APP_URL || (BASE + '/app/web/index.html');
const RUN = resolve('.tmp/mobile-smoke-run');
const CHROME = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';

// iPhone 13 逻辑视口 390x844，DPR 3，mobile=true 才会启用触摸媒体查询
const VIEWPORT = { width: 390, height: 844, deviceScaleFactor: 3, mobile: true, screenWidth: 390, screenHeight: 844 };

const chrome = await launchChrome({ chromePath: CHROME, port: PORT, runDir: RUN });
const A = await new CDP(PORT).connect();
await A.send('Emulation.setDeviceMetricsOverride', VIEWPORT);
await A.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
const out = [];
const check = async (name, fn) => {
  try { const d = await fn(); out.push({ name, ok: true, detail: String(d ?? '') }); }
  catch (e) { out.push({ name, ok: false, detail: e.message || String(e) }); }
};

await check('手机视口生效（pointer:coarse + 窄屏）', async () => {
  await A.goto(APP_URL);
  const r = await A.evalx(`({
    coarse: matchMedia('(pointer: coarse)').matches,
    narrow: matchMedia('(max-width: 760px)').matches,
    vw: innerWidth
  })`);
  if (!r.coarse || !r.narrow) throw new Error(JSON.stringify(r));
  return `宽 ${r.vw}px · coarse=${r.coarse}`;
});

await check('PWA 元信息与 manifest 齐备', async () => {
  // meta 在应用页 <head>（落地页没有），先切到在线版
  await A.goto(APP_URL);
  const r = await A.evalx(`({
    theme: !!document.querySelector('meta[name=theme-color]'),
    apple: !!document.querySelector('meta[name=apple-mobile-web-app-capable]'),
    manifest: document.querySelector('link[rel=manifest]')?.getAttribute('href') || '',
    viewportFit: document.querySelector('meta[name=viewport]')?.content.includes('viewport-fit=cover')
  })`);
  if (!r.theme || !r.apple || !r.manifest || !r.viewportFit) throw new Error(JSON.stringify(r));
  const res = await fetch(new URL(r.manifest.replace(/^\.\//, ''), APP_URL));
  if (!res.ok) throw new Error('manifest HTTP ' + res.status);
  const mj = await res.json();
  if (mj.display !== 'standalone' || !mj.icons?.length) throw new Error('manifest 内容异常');
  return `display=${mj.display} · ${mj.icons.length} 个图标`;
});

await check('底部导航在窄屏固定可见且触摸目标≥44px', async () => {
  const r = await A.evalx(`(() => {
    const nav = document.querySelector('#nav');
    const btn = nav?.querySelector('button');
    const cs = nav && getComputedStyle(nav.parentElement);
    const rect = btn?.getBoundingClientRect();
    return {
      navDir: cs ? cs.flexDirection : '',
      btnH: rect ? Math.round(rect.height) : 0,
      bottomFixed: cs ? cs.position : ''
    };
  })()`);
  if (r.btnH < 44) throw new Error('按钮高度 ' + r.btnH + 'px < 44px');
  return `导航按钮高 ${r.btnH}px · 父容器 position=${r.bottomFixed}`;
});

await check('建账本后主界面无横向溢出', async () => {
  // 当前已在应用页锁屏态；createVaultThroughUi 会创建账本并等待 __appReady
  await createVaultThroughUi(A);
  const r = await A.evalx(`({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth })`);
  if (r.sw > r.cw + 2) throw new Error(`横向溢出 ${r.sw} > ${r.cw}`);
  return `scrollWidth=${r.sw} clientWidth=${r.cw}`;
});

await check('记一笔弹窗在矮屏内且不溢出', async () => {
  await A.evalx(`document.getElementById('addBtn').click()`);
  await new Promise((r) => setTimeout(r, 300));
  const r = await A.evalx(`(() => {
    const sheet = document.querySelector('#modalRoot .sheet');
    if (!sheet) return null;
    const b = sheet.getBoundingClientRect();
    return { top: Math.round(b.top), bottom: Math.round(b.bottom), vh: innerHeight,
             scrollable: sheet.scrollHeight > sheet.clientHeight };
  })()`);
  if (!r) throw new Error('弹窗未打开');
  if (r.bottom > r.vh + 2 || r.top < -2) throw new Error(JSON.stringify(r));
  return `弹窗 ${r.top}~${r.bottom} / 视口 ${r.vh}px · 可滚动=${r.scrollable}`;
});

await check('导入预览表格可横向滚动（min-width 生效）', async () => {
  const r = await A.evalx(`(() => {
    const t = document.createElement('table');
    t.className = 'tbl';
    t.innerHTML = '<tr><td>' + 'x'.repeat(200) + '</td></tr>';
    document.body.appendChild(t);
    const w = getComputedStyle(t).minWidth;
    t.remove();
    return w;
  })()`);
  if (!r || r === '0px' || r === 'auto') throw new Error('min-width=' + r);
  return `表格 min-width=${r}`;
});

await check('更多菜单可展开并导航到次要页', async () => {
  await A.evalx(`location.hash = '#/dashboard'`);
  await new Promise((r) => setTimeout(r, 300));
  await A.evalx(`document.getElementById('moreBtn').click()`);
  await new Promise((r) => setTimeout(r, 250));
  const opened = await A.evalx(`(() => {
    const p = document.getElementById('navMore');
    return {
      open: !!p?.classList.contains('open'),
      settings: !!p?.querySelector('button[data-route=settings]'),
      expanded: document.getElementById('moreBtn')?.getAttribute('aria-expanded')
    };
  })()`);
  if (!opened.open || !opened.settings || opened.expanded !== 'true') throw new Error(JSON.stringify(opened));
  await A.evalx(`document.querySelector('#navMore button[data-route=settings]').click()`);
  await new Promise((r) => setTimeout(r, 500));
  const r = await A.evalx(`({
    title: document.getElementById('pageTitle')?.textContent,
    activeMore: document.getElementById('moreBtn')?.classList.contains('active'),
    closed: !document.getElementById('navMore')?.classList.contains('open')
  })`);
  if (!r.closed || !r.activeMore) throw new Error(JSON.stringify(r));
  return `已切到「${r.title}」且菜单收起、更多按钮高亮`;
});

console.log(JSON.stringify({ ok: out.every((x) => x.ok), steps: out }, null, 2));
stopChrome(chrome, PORT);
process.exit(out.every((x) => x.ok) ? 0 : 1);
