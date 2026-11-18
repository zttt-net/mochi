#!/usr/bin/env node
// 用 CDP 驱动无头 Chrome：打开页面、点按钮、截图、收集控制台错误。
// 用法：node tools/ui-shot.mjs <url> <outDir>
import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const URL_ = process.argv[2] || 'http://127.0.0.1:8765/web/index.html';
const OUT = process.argv[3] || 'reports/ui';
const DEBUG_PORT = process.env.CDP_PORT || 9223;

mkdirSync(OUT, { recursive: true });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function target() {
  for (let i = 0; i < 40; i += 1) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/list`)).json();
      const page = list.find((t) => t.type === 'page');
      if (page?.webSocketDebuggerUrl) return page.webSocketDebuggerUrl;
    } catch { /* retry */ }
    await sleep(200);
  }
  throw new Error('CDP target not found');
}

const wsUrl = await target();
const ws = new WebSocket(wsUrl);
let seq = 0;
const pending = new Map();
const consoleErrors = [];

ws.addEventListener('message', (ev) => {
  const msg = JSON.parse(ev.data);
  if (msg.id && pending.has(msg.id)) {
    const { resolve, reject } = pending.get(msg.id);
    pending.delete(msg.id);
    msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result);
  }
  if (msg.method === 'Runtime.exceptionThrown') {
    consoleErrors.push(msg.params.exceptionDetails?.exception?.description || 'exception');
  }
  if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
    consoleErrors.push(msg.params.args.map((a) => a.value ?? a.description).join(' '));
  }
});
await new Promise((r) => ws.addEventListener('open', r, { once: true }));

function send(method, params = {}) {
  const id = ++seq;
  ws.send(JSON.stringify({ id, method, params }));
  return new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
}

async function evaluate(expression) {
  const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.text || 'eval failed');
  return r.result?.value;
}

async function shot(name) {
  const { data } = await send('Page.captureScreenshot', { format: 'png' });
  const file = join(OUT, name);
  writeFileSync(file, Buffer.from(data, 'base64'));
  console.log('saved', file);
}

await send('Page.enable');
await send('Runtime.enable');
await send('Page.navigate', { url: URL_ });
await sleep(1200);

await evaluate("document.getElementById('addBtn').click()");
await sleep(400);
await shot('modal-add.png');

// 填一笔：金额 + 备注，保存，验证列表与统计变化
await evaluate(`(() => {
  const a = document.getElementById('mAmount');
  a.value = '66.66'; a.dispatchEvent(new Event('input'));
  const n = document.getElementById('mNote');
  n.value = 'UI smoke'; n.dispatchEvent(new Event('input'));
  document.getElementById('mSave').click();
})()`);
await sleep(500);
await shot('after-save.png');

// 切换英文
await evaluate("document.getElementById('langBtn').click()");
await sleep(400);
const lang = await evaluate('document.documentElement.lang');
await shot('dashboard-en.png');

// 打开账单页（英文）
await evaluate("location.hash = '#/cash'");
await sleep(500);
await shot('cash-en.png');

// 回到中文并打开统计
await evaluate("document.getElementById('langBtn').click()");
await sleep(300);
await evaluate("location.hash = '#/reports'");
await sleep(500);
await shot('reports-after-save.png');

console.log(JSON.stringify({ lang, consoleErrors }, null, 2));
ws.close();
process.exit(consoleErrors.length ? 1 : 0);
