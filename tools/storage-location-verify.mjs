#!/usr/bin/env node
// Web 存储位置回归：本机 <-> 本地模拟服务器，密文复制后账目仍在。
// 只验证，不改任何受版本控制的文件。
import { resolve } from 'node:path';
import { launchChrome, CDP, stopChrome, sleep } from './lib/cdp.mjs';
import { prepareApp, unlockThroughUi, VAULT_PASS } from './lib/vault-e2e.mjs';

const BASE = process.env.APP_URL || 'http://127.0.0.1:8797';
const PORT = Number(process.env.CDP_PORT || 9285);
const chrome = await launchChrome({
  chromePath: process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  port: PORT,
  runDir: resolve('.tmp/storage-location-verify'),
});
const A = await new CDP(PORT).connect();
const out = [];
const check = async (name, fn) => {
  try { out.push({ name, ok: true, detail: String(await fn() ?? '') }); }
  catch (e) { out.push({ name, ok: false, detail: e.message || String(e) }); }
};

const countKeys = (db) => A.evalx(`new Promise((res, rej) => {
  const r = indexedDB.open(${JSON.stringify(db)}, 1);
  r.onsuccess = () => {
    const q = r.result.transaction('kv', 'readonly').objectStore('kv').getAllKeys();
    q.onsuccess = () => res(q.result.length); q.onerror = () => rej(q.error);
  };
  r.onerror = () => rej(r.error);
})`);

try {
  await A.send('Storage.clearDataForOrigin', { origin: BASE, storageTypes: 'all' });
  await prepareApp(A, { url: `${BASE}/web/index.html` });

  await check('初始状态为本机', async () => {
    const mode = await A.evalx("localStorage.getItem('bl.storage.mode') || 'local'");
    if (mode !== 'local') throw new Error(mode);
    return mode;
  });

  await A.evalx("location.hash='#/settings'");
  await sleep(500);
  await check('设置页显示当前保存位置', async () => {
    const txt = await A.evalx("document.getElementById('view').innerText");
    if (!txt.includes('数据位置') || !txt.includes('当前保存位置')) throw new Error(txt.slice(0, 200));
    return 'status visible';
  });
  await check('模拟库初始无数据', async () => {
    const n = await countKeys('mochi-server-sim');
    if (n !== 0) throw new Error('sim db not empty: ' + n);
    return '0 keys';
  });

  await A.evalx("window.confirm=()=>true; document.querySelector('[data-act=storage-sim]').click()");
  await sleep(1200);
  await check('切换后重新锁定', async () => {
    const locked = await A.evalx("!!document.getElementById('vaultScreen')");
    if (!locked) throw new Error('not locked');
    return 'locked';
  });
  await check('模式标记与模拟库已写入', async () => {
    const mode = await A.evalx("localStorage.getItem('bl.storage.mode')");
    const n = await countKeys('mochi-server-sim');
    if (mode !== 'server-sim' || n < 3) throw new Error(`mode=${mode}, keys=${n}`);
    return `${mode}, ${n} encrypted keys`;
  });
  await check('用原口令解锁后数据仍在', async () => {
    await unlockThroughUi(A);
    await A.evalx("location.hash='#/dashboard'");
    await sleep(500);
    const txt = await A.evalx("document.body.innerText");
    if (!txt.includes('本月收入')) throw new Error(txt.slice(0, 200));
    return 'data intact';
  });
  await check('设置页标注仅模拟', async () => {
    await A.evalx("location.hash='#/settings'");
    await sleep(500);
    const txt = await A.evalx("document.getElementById('view').innerText");
    if (!txt.includes('仅模拟') && !txt.includes('Simulation only')) throw new Error(txt.slice(0, 200));
    return 'labeled';
  });

  await A.evalx("window.confirm=()=>true; document.querySelector('[data-act=storage-local]').click()");
  await sleep(1200);
  await unlockThroughUi(A);
  await A.evalx("location.hash='#/dashboard'");
  await sleep(500);
  await check('切回本机后数据仍在', async () => {
    const mode = await A.evalx("localStorage.getItem('bl.storage.mode')");
    const txt = await A.evalx("document.body.innerText");
    if (mode !== 'local' || !txt.includes('本月收入')) throw new Error(`mode=${mode}`);
    return 'local, data intact';
  });

  console.log(JSON.stringify({ ok: out.every((x) => x.ok), steps: out, consoleErrors: A.errors.length }, null, 2));
  process.exitCode = out.every((x) => x.ok) && !A.errors.length ? 0 : 1;
} finally {
  await stopChrome(chrome, PORT);
}
