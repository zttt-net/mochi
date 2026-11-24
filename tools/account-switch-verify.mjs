#!/usr/bin/env node
// 本地 EXE/Web 共用的账套切换回归：两账套 → 内部可见 → 外部投影脱敏 → 切换需重新输口令。
// 只验证，不改任何受版本控制的文件。
import { resolve } from 'node:path';
import { launchChrome, CDP, stopChrome, sleep } from './lib/cdp.mjs';
import { prepareApp, VAULT_PASS } from './lib/vault-e2e.mjs';

const BASE = process.env.APP_URL || 'http://127.0.0.1:8796';
const PORT = Number(process.env.CDP_PORT || 9277);
const SECOND_PASS = 'Second!Vault-2026';
const SECOND_NAME = '私密账套乙';

const chrome = await launchChrome({
  chromePath: process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  port: PORT,
  runDir: resolve('.tmp/account-switch-verify'),
});
const A = await new CDP(PORT).connect();
const out = [];
const check = async (name, fn) => {
  try { out.push({ name, ok: true, detail: String(await fn() ?? '') }); }
  catch (e) { out.push({ name, ok: false, detail: e.message || String(e) }); }
};

try {
  await A.send('Storage.clearDataForOrigin', { origin: BASE, storageTypes: 'all' });
  await prepareApp(A, { url: `${BASE}/web/index.html` });

  await check('创建第二个账套', () => A.evalx(`(async () => {
    const reg = await import(new URL('./src/vault/registry.mjs', document.querySelector('script[type=module]').src).href).catch(() => import(new URL('../src/vault/registry.mjs', document.querySelector('script[type=module]').src).href));
    await reg.createVault({ name: ${JSON.stringify(SECOND_NAME)}, passphrase: ${JSON.stringify(SECOND_PASS)} });
    return (await reg.listVaults()).length;
  })()`));

  await A.evalx("location.hash='#/accounts'");
  await sleep(500);

  await check('内部账套页显示名称', async () => {
    const text = await A.evalx("document.getElementById('view').innerText");
    if (!text.includes('E2E 账本') || !text.includes(SECOND_NAME)) throw new Error(text.slice(0, 200));
    return '2 names visible in app';
  });

  await check('外部快照只含不透明 ref', async () => {
    const v = await A.evalx("JSON.stringify(window.__mochiAccountExternal||{})");
    if (v.includes('E2E 账本') || v.includes(SECOND_NAME) || v.includes('本机用户')) throw new Error(v);
    const o = JSON.parse(v);
    if (o.vaultCount !== 2 || o.vaults.some((x) => 'name' in x)) throw new Error(JSON.stringify(o));
    return `vaultCount=${o.vaultCount}`;
  });

  await check('窗口标题不含账套名', async () => {
    const title = await A.evalx('document.title');
    if (title.includes('E2E 账本') || title.includes(SECOND_NAME)) throw new Error(title);
    return title;
  });

  await A.evalx("window.confirm=()=>true; document.querySelector('[data-act=account-switch]').click()");
  await sleep(900);

  await check('切换回到锁屏并预选目标', async () => {
    const r = await A.evalx(`({
      locked:!!document.getElementById('vaultScreen'),
      selected:document.getElementById('vSelect')?.value||'',
      pending:localStorage.getItem('bl.localAccount.pendingTarget'),
      mode:localStorage.getItem('bl.localAccount.pendingMode')
    })`);
    if (!r.locked || !r.selected || r.pending || r.mode) throw new Error(JSON.stringify(r));
    return 'target selected';
  });

  await check('旧口令不能解锁目标账套', async () => {
    await A.evalx(`(()=>{document.getElementById('vPass').value=${JSON.stringify(VAULT_PASS)};document.getElementById('vSubmit').click();return true})()`);
    await sleep(700);
    const err = await A.evalx("document.getElementById('vaultErr')?.innerText||''");
    if (!err) throw new Error('wrong passphrase unexpectedly unlocked target');
    return err.slice(0, 40);
  });

  await check('目标口令可解锁', async () => {
    await A.evalx(`(()=>{document.getElementById('vPass').value=${JSON.stringify(SECOND_PASS)};document.getElementById('vSubmit').click();return true})()`);
    await A.ready();
    return 'unlocked';
  });

  console.log(JSON.stringify({ ok: out.every((x) => x.ok), steps: out, consoleErrors: A.errors.length }, null, 2));
  process.exitCode = out.every((x) => x.ok) && !A.errors.length ? 0 : 1;
} finally {
  await stopChrome(chrome, PORT);
}
