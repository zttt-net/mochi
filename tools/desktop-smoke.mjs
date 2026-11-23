#!/usr/bin/env node
// 桌面版冒烟：真启动 Electron（或打包后的 exe），在 app:// 协议下跑完整流程。
//
// 和 verify:ui:* 的区别：那些脚本用系统 Chrome 开 http 端口；这里必须跑在
// Electron + app:// 下，因为要验证的地基恰恰是「file:// 和 http 服务都给不了」的东西：
//   · app:// 是 secure context → crypto.subtle 可用（账本加解密的地基）
//   · origin 恒定 → IndexedDB 不因重启/换端口而丢
//   · 不开监听端口 → 零外连、不触发防火墙
//
// 用法：
//   node tools/desktop-smoke.mjs                        # 跑源码（electron desktop/main.mjs）
//   APP_DIR=dist-desktop/win-unpacked node tools/desktop-smoke.mjs   # 跑打包产物
import { mkdirSync, existsSync, readdirSync, statSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { CDP, sleep } from './lib/cdp.mjs';
import { createVaultThroughUi, unlockThroughUi, VAULT_PASS } from './lib/vault-e2e.mjs';

const ROOT = resolve('.');
const CDP_PORT = Number(process.env.CDP_PORT || 9241);
const USER_DATA = resolve('.tmp/desktop-smoke/profile-a');
const USER_DATA_B = resolve('.tmp/desktop-smoke/profile-b');
const SAVE_DIR = resolve('.tmp/desktop-smoke/saves');
const SHOTS = resolve('reports/desktop');
const REPORT = resolve('reports/desktop-smoke.json');
const OUT_URL = 'app://bookslite/web/index.html';

const report = { generatedAt: new Date().toISOString(), mode: process.env.APP_DIR ? 'packaged' : 'source', steps: [] };
const add = (name, ok, detail = '') => {
  report.steps.push({ name, ok, detail: String(detail) });
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
};
async function check(name, fn) {
  try { const d = await fn(); add(name, true, d ?? ''); return true; } catch (e) { add(name, false, e?.message || e); return false; }
}
const fail = (m) => { throw new Error(m); };

/* ------------------------------------------------------------------ 启动器 */

function electronBin() {
  const local = process.platform === 'win32'
    ? join(ROOT, 'node_modules/electron/dist/electron.exe')
    : join(ROOT, 'node_modules/electron/dist/electron');
  if (!existsSync(local)) fail('找不到 Electron 二进制，先跑 npm install');
  return local;
}

/**
 * 关键坑：如果环境里带了 ELECTRON_RUN_AS_NODE=1，electron.exe 会当普通 Node 跑，
 * 表现为 "Cannot read properties of undefined (reading 'whenReady')" 这类看起来毫不相干的报错。
 * NODE_OPTIONS 里注入的 --require 也会污染主进程，一并清掉。
 */
function cleanEnv(extra = {}) {
  const env = { ...process.env, ...extra };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.NODE_OPTIONS;
  return env;
}

async function portBusy(port) {
  try { await (await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(500) })).json(); return true; }
  catch { return false; }
}

function killTree(proc) {
  if (!proc?.pid) return;
  if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore' });
  else try { proc.kill('SIGKILL'); } catch { /* ignore */ }
}

function packagedExe(dir) {
  for (const name of ['mochi-ledger.exe', '麻薯账本.exe', 'electron.exe', 'mochi-ledger', '麻薯账本']) {
    const p = join(dir, name);
    if (existsSync(p)) return p;
  }
  fail(`APP_DIR 里没找到可执行文件：${dir}（期望 mochi-ledger.exe 或 麻薯账本.exe）`);
}

async function launch({ userData, appDir = null }) {
  if (await portBusy(CDP_PORT)) fail(`CDP 端口 ${CDP_PORT} 被占用，先结束残留进程`);
  mkdirSync(userData, { recursive: true });
  const args = [`--remote-debugging-port=${CDP_PORT}`];
  const bin = appDir ? packagedExe(appDir) : electronBin();
  if (!appDir) args.unshift('.'); // 用 package.json 的 main，app.getVersion() 才走真实版本号
  const proc = spawn(bin, args, {
    stdio: 'ignore',
    windowsHide: true,
    env: cleanEnv({ MOCHI_USER_DATA: userData, MOCHI_AUTO_SAVE_DIR: SAVE_DIR }),
  });
  const A = await new CDP(CDP_PORT).connect();
  return { proc, A };
}

/* ------------------------------------------------------------------ 断言辅助 */

const dashTotal = (A) => A.evalx("document.querySelectorAll('.card .value')[1]?.textContent ?? ''");

/** 等页面里出现某个东西，避免刚启动就连上去抢跑 */
async function waitFor(A, expr, timeoutMs = 20000, label = expr) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const ok = await A.evalx(`(() => { try { return !!(${expr}); } catch { return false; } })()`);
    if (ok) return true;
    await sleep(200);
  }
  fail(`等待超时：${label}`);
}

async function waitFile(dir, ext, sinceMs, timeoutMs = 8000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const hit = (existsSync(dir) ? readdirSync(dir) : [])
      .filter((f) => f.toLowerCase().endsWith(ext) && statSync(join(dir, f)).mtimeMs >= sinceMs - 1500)
      .sort((a, b) => statSync(join(dir, b)).mtimeMs - statSync(join(dir, a)).mtimeMs)[0];
    if (hit) return join(dir, hit);
    await sleep(200);
  }
  return null;
}

/* ------------------------------------------------------------------ 主流程 */

const appDir = process.env.APP_DIR ? resolve(process.env.APP_DIR) : null;
if (appDir) {
  const names = process.platform === 'win32'
    ? ['mochi-ledger.exe', '麻薯账本.exe', 'electron.exe']
    : ['mochi-ledger', '麻薯账本', 'electron'];
  const exe = names.map((n) => join(appDir, n)).find((p) => existsSync(p));
  if (!exe) {
    console.error(`APP_DIR 里没找到可执行文件：${appDir}`);
    process.exit(2);
  }
}

rmSync(SAVE_DIR, { recursive: true, force: true });
mkdirSync(SAVE_DIR, { recursive: true });
mkdirSync(SHOTS, { recursive: true });
// 每轮都从干净 profile 起跑，否则上一轮的账本会让「首启」断言失真
rmSync(USER_DATA, { recursive: true, force: true });
rmSync(USER_DATA_B, { recursive: true, force: true });
for (const f of existsSync('reports') ? readdirSync('reports') : []) {
  if (f === 'desktop-smoke.json') rmSync(join('reports', f));
}

let app = null;
let exitCode = 0;

try {
  app = await launch({ userData: USER_DATA, appDir: appDir });
  let { A } = app;

  /* ---- 1. 壳与协议 ---- */
  await check('窗口加载 app:// 页面', async () => {
    const title = await A.evalx('document.title');
    const href = await A.evalx('location.href');
    if (href !== OUT_URL) fail(`href=${href}`);
    return `${title} · ${href}`;
  });
  await check('origin 恒定（IndexedDB 不会因重启换 origin）', async () => {
    const o = await A.evalx('location.origin');
    if (o !== 'app://bookslite') fail(`origin=${o}`);
    return o;
  });

  /* ---- 2. 地基：WebCrypto ---- */
  await check('app:// 是 secure context', async () => {
    const v = await A.evalx('window.isSecureContext');
    if (!v) fail('isSecureContext=false，WebCrypto 会不可用');
    return 'isSecureContext=true';
  });
  await check('crypto.subtle 可用且 AES-GCM 往返一致', async () => {
    const r = await A.evalx(`(async () => {
      const k = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, k, new TextEncoder().encode('麻薯账本-地基校验'));
      return new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, k, ct));
    })()`);
    if (r !== '麻薯账本-地基校验') fail(`往返结果=${r}`);
    return 'AES-GCM-256 往返 OK';
  });
  await check('PBKDF2 210k 派生可用（账本口令路径）', async () => {
    const t0 = Date.now();
    const r = await A.evalx(`(async () => {
      const base = await crypto.subtle.importKey('raw', new TextEncoder().encode('pw'), 'PBKDF2', false, ['deriveKey']);
      const k = await crypto.subtle.deriveKey({ name: 'PBKDF2', salt: new Uint8Array(16), iterations: 210000, hash: 'SHA-256' },
        base, { name: 'AES-GCM', length: 256 }, true, ['encrypt']);
      return (await crypto.subtle.exportKey('raw', k)).byteLength;
    })()`);
    if (r !== 32) fail(`派生密钥长度=${r}`);
    return `256-bit，耗时 ${Date.now() - t0}ms`;
  });

  /* ---- 3. WASM：sql.js 真的编译起来了 ---- */
  await check('sql.js WASM 在 app:// 下可编译', async () => {
    const ok = await A.evalx(`(async () => {
      if (!window.initSqlJs) return 'initSqlJs 未加载';
      const SQL = await window.initSqlJs({ locateFile: (f) => new URL('./vendor/' + f, location.href).href });
      const db = new SQL.Database();
      db.run('create table t(x)'); db.run('insert into t values (42)');
      const v = db.exec('select x from t')[0].values[0][0];
      db.close();
      return v === 42 ? 'ok' : 'value=' + v;
    })()`);
    if (ok !== 'ok') fail(ok);
    return 'SQLite WASM 可读写';
  });

  /* ---- 4. 零联网：CSP + 主进程拦截 ---- */
  await check('CSP 响应头已下发且无 unsafe-eval', async () => {
    const csp = await A.evalx(`fetch(location.href).then(r => r.headers.get('content-security-policy') || '')`);
    if (!csp) fail('文档没有 CSP 响应头');
    const scriptSrc = (csp.match(/script-src[^;]*/) || [''])[0];
    if (scriptSrc.includes("'unsafe-eval'")) fail(`script-src 里出现了 'unsafe-eval'：${scriptSrc}`);
    if (!csp.includes("connect-src 'self'")) fail(`connect-src 不是 'self'：${csp}`);
    if (csp.includes("connect-src 'none'")) fail('connect-src=none 会把同源 WASM 也挡掉');
    return scriptSrc;
  });
  await check('内联脚本被 CSP 拦下（script-src 无 unsafe-inline）', async () => {
    const r = await A.evalx(`(async () => {
      const s = document.createElement('script');
      s.textContent = 'window.__cspInlineRan = true';
      document.head.appendChild(s);
      await new Promise((res) => setTimeout(res, 80));
      return window.__cspInlineRan === true ? 'INLINE RAN' : 'blocked';
    })()`);
    if (r !== 'blocked') fail(r);
    return '内联脚本未执行';
  });
  await check('外连请求被拦截（webRequest + CSP）', async () => {
    const r = await A.evalx(`(async () => {
      try { await fetch('https://example.com/', { mode: 'no-cors' }); return 'CONNECTED'; }
      catch (e) { return 'blocked:' + e.name; }
    })()`);
    if (!String(r).startsWith('blocked')) fail(`fetch 竟然通了：${r}`);
    return r;
  });
  await check('无外部导航（window.open / 链接都出不去）', async () => {
    const r = await A.evalx(`(() => { const w = window.open('https://example.com/'); return w === null ? 'blocked' : 'OPENED'; })()`);
    if (r !== 'blocked') fail(r);
    return 'window.open 返回 null';
  });

  /* ---- 5. 安全基线 ---- */
  await check('渲染进程无 Node 能力（nodeIntegration=false + contextIsolation）', async () => {
    const r = await A.evalx(`JSON.stringify({
      require: typeof window.require, process: typeof window.process,
      module: typeof window.module, electron: typeof window.electron })`);
    const o = JSON.parse(r);
    if (o.require !== 'undefined' || o.process !== 'undefined' || o.module !== 'undefined' || o.electron !== 'undefined') fail(r);
    return 'require/process/module/electron 均不存在';
  });
  await check('preload 只暴露白名单方法', async () => {
    const keys = await A.evalx('Object.keys(window.booksliteDesktop || {}).sort().join(",")');
    if (keys !== 'chooseBackupDir,info,isDesktop,openDataDir,writeBackup') fail(`实际暴露：${keys}`);
    const info = await A.evalx('window.booksliteDesktop.info().then(i => JSON.stringify({ v: i.version, p: i.packaged, d: !!i.dataDir }))');
    return `${keys} · ${info}`;
  });

  /* ---- 6. 真实业务路径：建账本 → 记账 ---- */
  await check('首启停在锁屏并能创建账本（真实 UI 路径）', async () => {
    await waitFor(A, "document.getElementById('vName')", 20000, '锁屏创建账本表单');
    await createVaultThroughUi(A);
    const err = await A.evalx('String(window.__appError || "")');
    if (err) fail(`启动失败：${err}`);
    return `账本「E2E 账本」已解锁`;
  });
  await check('账套管理页内部可见、外部投影脱敏', async () => {
    await A.evalx("location.hash='#/accounts'");
    await sleep(700);
    const r = await A.evalx(`({
      text: document.getElementById('view')?.innerText || '',
      ext: JSON.stringify(window.__mochiAccountExternal || {}),
      title: document.title
    })`);
    if (!r.text.includes('本机用户') || !r.text.includes('E2E 账本')) fail('内部账套页缺少账号或账套名');
    if (r.ext.includes('E2E 账本') || r.ext.includes('本机用户')) fail(`外部投影泄露名称：${r.ext}`);
    if (r.title.includes('E2E 账本')) fail(`窗口标题泄露账套名：${r.title}`);
    await A.evalx("location.hash='#/dashboard'");
    await sleep(400);
    return '内部可见 / 外部仅 ref';
  });
  await check('新账本带预置账户与分类（4 账户 / 14 分类）', async () => {
    await A.evalx("location.hash='#/master'");
    await sleep(600);
    const txt = await A.evalx('document.body.innerText');
    for (const name of ['现金', '银行卡', '支付宝', '微信钱包', '餐饮', '交通']) {
      if (!txt.includes(name)) fail(`账户分类页没看到「${name}」`);
    }
    await A.evalx("location.hash='#/dashboard'");
    await sleep(500);
    return '现金/银行卡/支付宝/微信钱包 + 餐饮/交通 均可见';
  });
  await check('记一笔 66.66 后汇总更新', async () => {
    await A.evalx("document.getElementById('addBtn').click()");
    await sleep(300);
    await A.evalx(`(() => {
      const a = document.getElementById('mAmount'); a.value = '66.66'; a.dispatchEvent(new Event('input'));
      const n = document.getElementById('mNote'); n.value = 'desktop smoke'; n.dispatchEvent(new Event('input'));
      document.getElementById('mSave').click();
    })()`);
    await sleep(900);
    const total = await dashTotal(A);
    if (!total.includes('66.66')) fail(`支出合计=${total}`);
    return `支出 ${total.trim()}`;
  });
  await A.shotInto(SHOTS, 'desktop-01-dashboard.png');

  /* ---- 7. 重启后数据仍在（IndexedDB origin 稳定性） ---- */
  await check('重启应用后账本与数据仍在', async () => {
    const saved = await dashTotal(A);
    killTree(app.proc);
    await sleep(1500);
    if (await portBusy(CDP_PORT)) killTree(app.proc);
    app = await launch({ userData: USER_DATA, appDir: appDir });
    A = app.A;
    await unlockThroughUi(A);
    const after = await dashTotal(A);
    if (after !== saved) fail(`重启前 ${saved} / 重启后 ${after}`);
    return `支出仍为 ${after.trim()}`;
  });

  /* ---- 8. 导出：走「另存为」路径（自动化时落到 BOOKSLITE_AUTO_SAVE_DIR） ---- */
  await check('导出 CSV 落到选定目录并可读回', async () => {
    await A.evalx("location.hash='#/data'");
    await sleep(500);
    const t0 = Date.now();
    await A.evalx(`(() => {
      const sel = document.querySelector('#expFormat, [data-exp-format]');
      if (sel) { sel.value = 'CSV'; sel.dispatchEvent(new Event('change')); }
      document.querySelector('[data-act=export], #expBtn').click();
    })()`);
    const f = await waitFile(SAVE_DIR, '.csv', t0);
    if (!f) fail('8s 内没等到 csv 落盘');
    const text = readFileSync(f, 'utf8');
    if (!text.includes('66.66')) fail('导出的 csv 里没有 66.66');
    return `${f.split(/[\\/]/).pop()} · ${statSync(f).size}B`;
  });

  /* ---- 9. 加密备份 ---- */
  let bkFile = null;
  await check('导出 .blbk 加密备份（BLBK1 魔数）', async () => {
    const t0 = Date.now();
    await A.evalx(`(() => {
      const p = document.getElementById('bkPass'); p.value = '${VAULT_PASS}'; p.dispatchEvent(new Event('input'));
      document.querySelector('[data-act=backup]').click();
    })()`);
    const f = await waitFile(SAVE_DIR, '.blbk', t0);
    if (!f) fail('8s 内没等到 .blbk 落盘');
    if (readFileSync(f).subarray(0, 5).toString('latin1') !== 'BLBK1') fail('魔数不对');
    bkFile = f;
    return `${f.split(/[\\/]/).pop()} · ${statSync(f).size}B`;
  });

  /* ---- 10. 换一台「机器」恢复备份，账目一致 ---- */
  await check('新 profile 恢复 .blbk，支出合计一致', async () => {
    if (!bkFile) fail('没有备份文件可恢复');
    await A.evalx("location.hash='#/dashboard'");
    await sleep(600);
    const before = await dashTotal(A);
    if (!before.trim()) fail('备份前读不到支出合计');
    killTree(app.proc);
    await sleep(1500);
    app = await launch({ userData: USER_DATA_B, appDir: appDir });
    A = app.A;
    await waitFor(A, "document.getElementById('vName')", 20000, 'B 机器锁屏创建表单');
    await createVaultThroughUi(A);
    await A.evalx("location.hash='#/data'");
    await sleep(600);
    await waitFor(A, "document.querySelector('[data-act=restore]')", 15000, '数据页恢复面板');
    await A.evalx(`(() => {
      const p = document.getElementById('bkPass'); p.value = '${VAULT_PASS}'; p.dispatchEvent(new Event('input'));
    })()`);
    await A.setFile('#bkFile', bkFile);
    await A.evalx(`document.querySelector('[data-act=restore]').click()`);
    await A.ready().catch(() => {});
    await sleep(1500);
    if (await A.evalx("!!document.getElementById('vPass')")) await unlockThroughUi(A);
    await A.evalx("location.hash='#/dashboard'");
    await sleep(700);
    const after = await dashTotal(A);
    if (after !== before) fail(`恢复前 ${before} / 恢复后 ${after}`);
    return `恢复后支出 ${after.trim()}`;
  });
  await A.shotInto(SHOTS, 'desktop-02-restored.png');

  /* ---- 11. 日志与端口 ---- */
  await check('主进程日志写在数据目录（不外发）', async () => {
    const f = join(USER_DATA, 'logs', 'main.log');
    if (!existsSync(f)) fail('没有 main.log');
    const text = readFileSync(f, 'utf8');
    return `${text.split('\n').filter(Boolean).length} 行`;
  });
} catch (e) {
  add('冒烟流程中断', false, e?.stack || String(e));
  exitCode = 1;
} finally {
  try { killTree(app?.proc); } catch { /* ignore */ }
  await sleep(800);
  const failed = report.steps.filter((s) => !s.ok);
  report.summary = { total: report.steps.length, passed: report.steps.length - failed.length, failed: failed.length };
  mkdirSync('reports', { recursive: true });
  (await import('node:fs')).writeFileSync(REPORT, JSON.stringify(report, null, 2));
  console.log(`\n${report.summary.passed}/${report.summary.total} 通过 · 报告 ${REPORT}`);
  if (failed.length || exitCode) process.exit(1);
}
