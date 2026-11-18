import { CDP, launchChrome, stopChrome } from './lib/cdp.mjs';
import { createVaultThroughUi } from './lib/vault-e2e.mjs';
import { resolve } from 'node:path';

const PORT = 9344;
const BASE = process.env.SITE_URL || 'http://127.0.0.1:8899';
const RUN = resolve('.tmp/site-smoke-run');
const chrome = await launchChrome({ chromePath: 'C:/Program Files/Google/Chrome/Application/chrome.exe', port: PORT, runDir: RUN });
const A = await new CDP(PORT).connect();
const out = [];
const check = async (name, fn) => {
  try { const d = await fn(); out.push({ name, ok: true, detail: String(d ?? '') }); }
  catch (e) { out.push({ name, ok: false, detail: e.message || String(e) }); }
};
await check('落地页环境自检显示安全上下文', async () => {
  await A.goto(BASE + '/');
  await new Promise(r => setTimeout(r, 500));
  const env = await A.evalx("document.getElementById('env')?.innerText||''");
  if (!env.includes('安全上下文') || env.includes('HTTP 非安全')) throw new Error('env=' + env);
  const cards = await A.evalx("document.querySelectorAll('.card').length");
  if (cards !== 3) throw new Error('cards=' + cards);
  return env.slice(0, 40);
});
await check('在线版可建账本并解锁', async () => {
  await A.goto(BASE + '/app/web/index.html');
  await new Promise(r => setTimeout(r, 600));
  const safe = await A.evalx('window.isSecureContext');
  if (!safe) throw new Error('isSecureContext=false');
  await createVaultThroughUi(A);
  const err = await A.evalx('String(window.__appError||"")');
  if (err) throw new Error(err);
  return 'vault created';
});
await check('在线版可记账', async () => {
  await A.evalx("location.hash='#/dashboard'");
  await new Promise(r => setTimeout(r, 500));
  await A.evalx("document.getElementById('addBtn').click()");
  await new Promise(r => setTimeout(r, 300));
  await A.evalx(`(()=>{const a=document.getElementById('mAmount');a.value='12.34';a.dispatchEvent(new Event('input'));
    const n=document.getElementById('mNote');n.value='site smoke';n.dispatchEvent(new Event('input'));
    document.getElementById('mSave').click();})()`);
  await new Promise(r => setTimeout(r, 800));
  const body = await A.evalx('document.body.innerText');
  if (!body.includes('12.34')) throw new Error('金额未出现');
  return '12.34 入账';
});
await check('刷新后数据仍在（IndexedDB origin 稳定）', async () => {
  await A.goto(BASE + '/app/web/index.html');
  await new Promise(r => setTimeout(r, 1200));
  const locked = await A.evalx("!!document.getElementById('vName')");
  if (locked) throw new Error('刷新后回到建账本页，数据丢了');
  return '仍解锁';
});
console.log(JSON.stringify({ ok: out.every(x=>x.ok), steps: out }, null, 2));
stopChrome(chrome, PORT);
process.exit(out.every(x=>x.ok) ? 0 : 1);
