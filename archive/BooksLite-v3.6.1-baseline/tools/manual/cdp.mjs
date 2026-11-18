// 人工实操测试公共 CDP 驱动（不依赖第三方库）
// 用法：被 round_*.mjs import，由 run_manual.ps1 启动服务后执行。
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const CHROME = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const BASE = process.env.BASE_URL || 'http://127.0.0.1:18701';
const ROOT = process.env.ROUND_DIR || path.resolve('.manual');
const SHOTS = path.join(ROOT, 'shots');
const DOWNLOADS = path.join(ROOT, 'downloads');
const CDP_PORT = Number(process.env.CDP_PORT || 9400);
const ROUND = process.env.ROUND_NAME || 'round';

fs.mkdirSync(SHOTS, { recursive: true });
fs.mkdirSync(DOWNLOADS, { recursive: true });

const results = [];
const anomalies = [];
const consoleErrors = [];
const networkErrors = [];
let shotSeq = 0;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const chrome = spawn(CHROME, [
  '--headless=new', '--disable-gpu', '--no-sandbox', '--disable-dev-shm-usage',
  '--no-first-run', `--remote-debugging-port=${CDP_PORT}`,
  `--user-data-dir=${path.join(ROOT, 'chrome-' + CDP_PORT)}`,
  '--window-size=1440,1000', 'about:blank',
], { stdio: 'ignore' });

let target = null;
for (let i = 0; i < 80 && !target; i++) {
  try {
    const list = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json();
    target = list.find((t) => t.type === 'page');
  } catch { /* wait */ }
  if (!target) await sleep(250);
}
if (!target) {
  console.log('FATAL Chrome 未就绪');
  process.exit(2);
}
const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((r) => ws.addEventListener('open', r, { once: true }));

let id = 0;
const pending = new Map();
ws.addEventListener('message', (ev) => {
  const m = JSON.parse(ev.data);
  if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); return; }
  if (m.method === 'Runtime.exceptionThrown') {
    const d = m.params.exceptionDetails || {};
    consoleErrors.push('EXC: ' + (d.exception?.description || d.text || 'unknown'));
  }
  if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') {
    consoleErrors.push('CONSOLE: ' + m.params.args.map((a) => a.value ?? a.description ?? '').join(' '));
  }
  if (m.method === 'Network.responseReceived') {
    const r = m.params.response;
    if (r.status >= 400 && /\/api\//.test(r.url)) {
      networkErrors.push(`${r.status} ${r.url}`);
    }
  }
  // 原生 confirm/alert 会阻塞渲染进程（CDP eval 挂起）：统一自动确认
  if (m.method === 'Page.javascriptDialogOpening') {
    ws.send(JSON.stringify({
      id: ++id, method: 'Page.handleJavaScriptDialog', params: { accept: true },
    }));
    if (m.params.type === 'confirm' || m.params.type === 'prompt') {
      anomalies.push({ kind: 'native-dialog', detail: `${m.params.type}: ${m.params.message}` });
    }
  }
});

export function cmd(method, params = {}) {
  const mid = ++id;
  return new Promise((res) => {
    pending.set(mid, res);
    ws.send(JSON.stringify({ id: mid, method, params }));
  });
}

export async function ev(expr) {
  const work = cmd('Runtime.evaluate', {
    expression: expr, awaitPromise: true, returnByValue: true, userGesture: true,
  });
  const timeout = new Promise((_, reject) => setTimeout(
    () => reject(new Error('eval timeout: ' + expr.slice(0, 80))), 20000));
  const r = await Promise.race([work, timeout]);
  if (r.result?.exceptionDetails) {
    throw new Error(r.result.exceptionDetails.exception?.description || 'eval error');
  }
  return r.result?.result?.value;
}

export { sleep };

export async function setup() {
  await cmd('Runtime.enable');
  await cmd('Page.enable');
  await cmd('Network.enable');
  await cmd('DOM.enable');
  await cmd('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: DOWNLOADS });
}

export async function goto(url) {
  await cmd('Page.navigate', { url });
  await sleep(1200);
}

export async function shot(name) {
  shotSeq += 1;
  const file = path.join(SHOTS, `${ROUND}-${String(shotSeq).padStart(2, '0')}-${name}.png`);
  const r = await cmd('Page.captureScreenshot', { format: 'png' });
  if (r.result?.data) fs.writeFileSync(file, Buffer.from(r.result.data, 'base64'));
  return file;
}

export function check(name, ok, detail = '') {
  const item = { name, ok: !!ok, detail: String(detail).slice(0, 400) };
  results.push(item);
  console.log(`${item.ok ? 'PASS' : 'FAIL'}  ${name}` + (item.ok ? '' : `  <- ${item.detail}`));
  return !!ok;
}

/** 记录"用户视角的异常现象"，不一定是断言失败 */
export function anomaly(kind, detail) {
  anomalies.push({ kind, detail: String(detail).slice(0, 500) });
  console.log(`ANOMALY [${kind}] ${detail}`);
}

export async function has(sel) {
  return ev(`!!document.querySelector(${JSON.stringify(sel)})`);
}

export async function text(sel) {
  return ev(`(document.querySelector(${JSON.stringify(sel)})?.textContent || '')`);
}

export async function count(sel) {
  return ev(`document.querySelectorAll(${JSON.stringify(sel)}).length`);
}

export async function until(expr, timeout = 8000, label = expr) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    try { if (await ev(expr)) return true; } catch { /* retry */ }
    await sleep(200);
  }
  anomaly('timeout', label);
  return false;
}

export async function click(sel) {
  const ok = await ev(`(() => { const el = document.querySelector(${JSON.stringify(sel)});
    if (!el) return false; el.click(); return true; })()`);
  if (!ok) anomaly('selector-missing', `click ${sel}`);
  await sleep(350);
  return ok;
}

export async function clickAct(act, extra = '') {
  return click(`[data-act="${act}"]${extra}`);
}

export async function fill(sel, value) {
  const ok = await ev(`(() => { const el = document.querySelector(${JSON.stringify(sel)});
    if (!el) return false;
    el.value = ${JSON.stringify(String(value))};
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return true; })()`);
  if (!ok) anomaly('selector-missing', `fill ${sel}`);
  return ok;
}

export async function setSelect(sel, value) {
  const ok = await ev(`(() => { const el = document.querySelector(${JSON.stringify(sel)});
    if (!el) return false;
    el.value = ${JSON.stringify(String(value))};
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return el.value === ${JSON.stringify(String(value))}; })()`);
  if (!ok) anomaly('select-failed', `select ${sel} = ${value}`);
  return ok;
}

/** 通过 CDP 设置 <input type=file> 的文件（等价于人工选择文件），再触发 change */
export async function setFile(sel, filePath) {
  const doc = await cmd('DOM.getDocument', { depth: 1 });
  const rootId = doc.result?.root?.nodeId;
  if (!rootId) { anomaly('file', 'DOM.getDocument failed'); return false; }
  const q = await cmd('DOM.querySelector', { nodeId: rootId, selector: sel });
  const nodeId = q.result?.nodeId;
  if (!nodeId) { anomaly('selector-missing', `file ${sel}`); return false; }
  const r = await cmd('DOM.setFileInputFiles', { files: [filePath], nodeId });
  if (r.error) { anomaly('file', `setFileInputFiles ${sel}: ${r.error.message}`); return false; }
  await ev(`document.querySelector(${JSON.stringify(sel)})?.dispatchEvent(new Event('change', { bubbles: true }))`);
  await sleep(600);
  return true;
}

export async function toastText() {
  return text('.toast');
}

/** 首次登录（fresh 实例）：admin/admin123 + 强制改密到 newPwd */
export async function loginAdmin(newPwd = 'Admin#2026abc', ledger = '') {
  await goto(BASE + '/');
  await until(`!!document.querySelector('#lgLogin')`, 8000, '登录页渲染');
  if (ledger) {
    await until(`document.querySelectorAll('#lgLedger option').length > 0`, 5000, '账套下拉');
    await setSelect('#lgLedger', ledger);
  }
  await fill('#lgLogin', 'admin');
  await fill('#lgPwd', 'admin123');
  await click('#lgBtn');
  await sleep(1200);
  if (await has('#pwOld')) {
    await fill('#pwOld', 'admin123');
    await fill('#pwNew', newPwd);
    await fill('#pwNew2', newPwd);
    await click('#mOk');
    await sleep(1500);
  }
  const ok = await until(
    `(document.querySelector('#userName')?.textContent || '').trim().length > 0
     && !document.querySelector('#pwOld')`,
    12000, '登录后进入应用');
  return ok;
}

export async function login(loginName, pwd, ledger = '') {
  await goto(BASE + '/');
  await until(`!!document.querySelector('#lgLogin')`, 8000, '登录页');
  if (ledger) await setSelect('#lgLedger', ledger);
  await fill('#lgLogin', loginName);
  await fill('#lgPwd', pwd);
  await click('#lgBtn');
  await sleep(1200);
  return {
    forceChange: await has('#pwOld'),
    totpRequired: await has('#otpCode'),
    appReady: await has('#userName'),
  };
}

export async function logout() {
  await ev(`fetch('/api/auth/logout',{method:'POST',headers:{'Content-Type':'application/json'}})`);
  await sleep(300);
  await goto(BASE + '/');
  await until(`!!document.querySelector('#lgLogin')`, 8000, '登出回登录页');
}

export async function nav(hash) {
  await ev(`location.hash = ${JSON.stringify(hash)}`);
  await sleep(900);
}

export function summary() {
  const pass = results.filter((r) => r.ok).length;
  const fail = results.length - pass;
  console.log(`\n===== ${ROUND}：${pass}/${results.length} 通过，${fail} 失败，${anomalies.length} 个用户视角异常 =====`);
  if (fail) {
    console.log('失败项：');
    results.filter((r) => !r.ok).forEach((r) => console.log(`  - ${r.name}: ${r.detail}`));
  }
  if (anomalies.length) {
    console.log('异常记录：');
    anomalies.forEach((a) => console.log(`  - [${a.kind}] ${a.detail}`));
  }
  if (consoleErrors.length) {
    console.log('页面 JS 报错（前 8 条）：');
    consoleErrors.slice(0, 8).forEach((e) => console.log('  - ' + e));
  }
  if (networkErrors.length) {
    console.log('接口 4xx/5xx（前 10 条）：');
    networkErrors.slice(0, 10).forEach((e) => console.log('  - ' + e));
  }
  const out = { round: ROUND, pass, total: results.length, results, anomalies, consoleErrors, networkErrors };
  fs.writeFileSync(path.join(ROOT, `${ROUND}-result.json`), JSON.stringify(out, null, 2));
  ws.close();
  chrome.kill();
  return fail;
}
