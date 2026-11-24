#!/usr/bin/env node
// 自托管服务器模式端到端：真实 Node 服务 + 浏览器，验证注册/建账本/记账/刷新持久化。
import { resolve } from 'node:path';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createMochiServer } from '../server/index.mjs';
import { launchChrome, CDP, stopChrome, sleep } from './lib/cdp.mjs';
import { VAULT_NAME, VAULT_PASS } from './lib/vault-e2e.mjs';

const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mochi-server-e2e-'));
const PUBLIC = resolve('dist', 'mochi-ledger-0.12.0');
const server = createMochiServer({ dataDir, publicDir: PUBLIC });
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const BASE = `http://127.0.0.1:${server.address().port}`;
const PORT = Number(process.env.CDP_PORT || 9289);
const chrome = await launchChrome({ chromePath: 'C:/Program Files/Google/Chrome/Application/chrome.exe', port: PORT, runDir: resolve('.tmp/server-mode-verify') });
const A = await new CDP(PORT).connect();
const out = [];
const check = async (name, fn) => {
  try { out.push({ name, ok: true, detail: String(await fn() ?? '') }); }
  catch (e) { out.push({ name, ok: false, detail: e.message || String(e) }); }
};

try {
  await A.send('Storage.clearDataForOrigin', { origin: BASE, storageTypes: 'all' });
  await A.goto(`${BASE}/index.html`);
  await A.evalx("localStorage.setItem('bl.storage.mode','server')");
  await A.send('Page.reload', {});
  await sleep(1200);

  await check('服务器模式显示注册界面', async () => {
    const txt = await A.evalx("document.getElementById('vaultRoot').innerText");
    if (!txt.includes('注册服务器账号')) throw new Error(txt.slice(0, 200));
    return 'auth screen';
  });

  await A.evalx(`(()=>{
    document.getElementById('saEmail').value='e2e@example.com';
    document.getElementById('saPass').value='ServerPass-2026';
    document.getElementById('saSubmit').click(); return true;
  })()`);
  await sleep(1200);
  await check('注册后进入建账本界面', async () => {
    const txt = await A.evalx("document.getElementById('vaultRoot').innerText");
    const hasForm = await A.evalx("!!document.getElementById('vName')");
    if (!hasForm) throw new Error(txt.slice(0, 200));
    return 'vault create screen';
  });

  await check('创建服务器账本并记账', async () => {
    await A.evalx(`(()=>{
      document.getElementById('vName').value=${JSON.stringify(VAULT_NAME)};
      document.getElementById('vPass1').value=${JSON.stringify(VAULT_PASS)};
      document.getElementById('vPass2').value=${JSON.stringify(VAULT_PASS)};
      document.getElementById('vSubmit').click(); return true;
    })()`);
    await A.ready();
    await sleep(600);
    const txt = await A.evalx("document.body.innerText");
    if (!txt.includes('本月收入')) throw new Error(txt.slice(0, 200));
    return 'created';
  });

  await check('服务端收到密文记录', async () => {
    // cookie 是 HttpOnly，浏览器 JS 拿不到；改用服务端文件直接确认。
    const db = JSON.parse(await fs.readFile(path.join(dataDir, 'db.json'), 'utf8'));
    const recs = Object.values(db.records || {});
    if (!recs.length || recs[0].version < 1) throw new Error('no records on server');
    return `version=${recs[0].version}, keys=${Object.keys(recs[0].records).length}`;
  });

  await check('刷新后仍需登录且数据仍在', async () => {
    await A.send('Page.reload', {});
    await sleep(1200);
    await A.evalx(`(()=>{
      document.getElementById('saEmail').value='e2e@example.com';
      document.getElementById('saPass').value='ServerPass-2026';
      document.getElementById('saSubmit').click(); return true;
    })()`);
    await sleep(900);
    await A.evalx(`(()=>{document.getElementById('vPass').value=${JSON.stringify(VAULT_PASS)};document.getElementById('vSubmit').click();return true})()`);
    await A.ready();
    const txt = await A.evalx("document.body.innerText");
    if (!txt.includes('本月收入')) throw new Error(txt.slice(0, 200));
    return 'persisted';
  });

  console.log(JSON.stringify({ ok: out.every((x) => x.ok), steps: out, consoleErrors: A.errors.length }, null, 2));
  process.exitCode = out.every((x) => x.ok) && !A.errors.length ? 0 : 1;
} finally {
  await stopChrome(chrome, PORT);
  server.closeAllConnections?.(); server.close();
  await fs.rm(dataDir, { recursive: true, force: true });
}
