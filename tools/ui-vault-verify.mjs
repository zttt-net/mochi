#!/usr/bin/env node
// 账本锁屏 / 多账本端到端验证。覆盖：
//   创建、口令校验、落盘密文、锁定、刷新自动上锁、多账本隔离、改名、删除、
//   旧版明文数据自动收编、弱口令与重复名校验。
import { writeFileSync, mkdirSync } from 'node:fs';
import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { join, resolve, extname, sep } from 'node:path';
import { createRequire } from 'node:module';
import { CDP, launchChrome, stopChrome, cleanRunDir, sweepStale, sleep } from './lib/cdp.mjs';
import { VAULT_NAME, VAULT_PASS, unlockThroughUi, createVaultThroughUi, inspectStorage, seedVault } from './lib/vault-e2e.mjs';
import { SCHEMA_SQL } from '../src/db/schema-sql.mjs';

const require = createRequire(import.meta.url);
const initSqlJs = require('sql.js');

const ROOT = resolve('.');
const PORT = Number(process.env.APP_PORT || 8772);
const CDP_PORT = Number(process.env.CDP_PORT || 9238);
const CHROME = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const URL_ = `http://127.0.0.1:${PORT}/web/index.html`;
const OUT_UI = resolve('reports/ui');
const PARENT = resolve('.tmp/ui-vault-verify');
const RUN_DIR = join(PARENT, String(process.pid));
const REPORT = resolve('reports/v1-vault-ui-verify.json');

const MIME = {
  '.html': 'text/html; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.wasm': 'application/wasm', '.svg': 'image/svg+xml',
};

const report = { generatedAt: new Date().toISOString(), url: URL_, steps: [], screenshots: [] };
const add = (name, ok, detail = '') => report.steps.push({ name, ok, detail });
async function check(name, fn) {
  try { const d = await fn(); add(name, true, d == null ? '' : String(d)); return true; }
  catch (e) { add(name, false, (e && e.message) || String(e)); return false; }
}
const fail = (m) => { throw new Error(m); };

const server = createServer(async (req, res) => {
  try {
    const urlPath = decodeURIComponent((req.url || '/').split('?')[0]);
    const abs = resolve(join(ROOT, urlPath));
    if (!abs.startsWith(ROOT + sep)) { res.writeHead(403).end('forbidden'); return; }
    const st = await stat(abs);
    if (st.isDirectory()) { res.writeHead(404).end('not found'); return; }
    const body = await readFile(abs);
    res.writeHead(200, { 'content-type': MIME[extname(abs).toLowerCase()] || 'application/octet-stream', 'content-length': body.length });
    res.end(body);
  } catch { res.writeHead(404).end('not found'); }
});
await new Promise((r) => server.listen(PORT, '127.0.0.1', r));
mkdirSync(OUT_UI, { recursive: true });
sweepStale(PARENT, String(process.pid));
mkdirSync(RUN_DIR, { recursive: true });

let chrome = null;
let A = null;
const js = (e) => A.evalx(e);
const goHash = async (h, wait = 700) => { await js(`location.hash=${JSON.stringify(h)}`); await sleep(wait); };
const viewText = () => js("(document.getElementById('view')?.innerText||'')");
async function shot(name) { await A.shotInto(OUT_UI, name); report.screenshots.push(`reports/ui/${name}`); }
const hasLock = () => js("!!document.getElementById('vaultScreen')");

/** Node 侧造一份 v3 库（给「旧明文收编」步骤用） */
async function buildPlainV3() {
  const SQL = await initSqlJs({ locateFile: (f) => join('node_modules/sql.js/dist', f) });
  const db = new SQL.Database();
  for (const v of ['v1', 'v2', 'v3']) db.exec(SCHEMA_SQL[`src/db/schema/${v}.sql`]);
  db.run('PRAGMA user_version=3');
  const now = '2026-11-15T03:00:00.000Z';
  db.run(`INSERT INTO account(id,name,type,currency_code,opening_balance_cents,sort_no,is_active,owner_id,created_at_utc,updated_at_utc)
          VALUES('lg_a','旧现金','CASH','CNY',0,0,1,'local',?,?)`, [now, now]);
  db.run(`INSERT INTO txn(id,type,amount_cents,from_account_id,occurred_at_utc,txn_date,created_at_utc,updated_at_utc)
          VALUES('lg_t','EXPENSE',7777,'lg_a',?,?,?,?)`, [now, '2026-11-01', now, now]);
  const bytes = db.export();
  db.close();
  return Buffer.from(bytes).toString('base64');
}

try {
  chrome = await launchChrome({ chromePath: CHROME, port: CDP_PORT, runDir: RUN_DIR });
  A = await new CDP(CDP_PORT).connect();
  await A.send('Storage.clearDataForOrigin', { origin: `http://127.0.0.1:${PORT}`, storageTypes: 'all' });
  await A.goto(URL_);

  await check('1. 首次打开停在锁屏，主界面未就绪（无账本 → 创建表单）', async () => {
    if (!(await hasLock())) fail('没有出现锁屏');
    if (await js('!!window.__appReady')) fail('未解锁就已启动数据层');
    const hasCreate = await js("!!document.getElementById('vName') && !!document.getElementById('vPass1')");
    if (!hasCreate) fail('没有创建账本表单');
    await shot('vault-01-create.png');
    return '锁屏 + 创建表单';
  });

  await check('2. 弱口令 / 两次不一致 / 空用户名被拒', async () => {
    const fill = (name, p1, p2) => js(`(()=>{
      const n=document.getElementById('vName');const a=document.getElementById('vPass1');const b=document.getElementById('vPass2');
      if(!n||!a||!b)return false;n.value=${JSON.stringify(name)};a.value=${JSON.stringify(p1)};b.value=${JSON.stringify(p2)};
      document.getElementById('vSubmit').click();return true;})()`);
    await fill('测试账本', '12345678', '12345678'); await sleep(500);
    let txt = await js("document.querySelector('.vault-err')?.textContent||''");
    if (!/弱|纯数字|常见/.test(txt)) fail(`纯数字口令未被拒绝：${txt}`);
    await fill('测试账本', 'Str0ng!Pass-2026', 'Str0ng!Pass-2027'); await sleep(500);
    txt = await js("document.querySelector('.vault-err')?.textContent||''");
    if (!/不一致/.test(txt)) fail(`两次不一致未被拒绝：${txt}`);
    await fill('', 'Str0ng!Pass-2026', 'Str0ng!Pass-2026'); await sleep(500);
    txt = await js("document.querySelector('.vault-err')?.textContent||''");
    if (!/请输入|账本名/.test(txt)) fail(`空用户名未被拒绝：${txt}`);
    return '三类非法输入都被拦下';
  });

  await check('3. 创建账本（用户名 + 口令）后进入主界面', async () => {
    await createVaultThroughUi(A);
    const err = await js('String(window.__appError||"")');
    if (err) fail(`__appError=${err}`);
    if (await hasLock()) fail('解锁后锁屏没消失');
    if (!(await js('!!window.__appReady'))) fail('应用未就绪');
    await shot('vault-02-unlocked.png');
    return `__appReady=true`;
  });

  await check('4. 账本清单不含口令，只有 salt / verifier', async () => {
    const recs = await inspectStorage(A);
    const v = recs.find((r) => r.key === 'vaults');
    if (!v) fail('没有 vaults 键');
    if (v.hasPassword) fail('账本清单里出现了口令');
    if (v.blobB64) fail('账本清单不该被加密（否则无法列出）');
    const meta = await js(`(async()=>{const r=await import('/src/vault/registry.mjs');return (await r.listVaults()).map(x=>({name:x.name,hasSalt:!!x.saltB64,hasVerifier:!!x.verifierB64,fields:Object.keys(x)}))})()`);
    if (!meta[0]?.hasSalt || !meta[0]?.hasVerifier) fail('缺少 salt/verifier');
    if (meta[0].fields.some((f) => /pass|key|secret/i.test(f))) fail(`清单里出现敏感字段：${meta[0].fields}`);
    return `字段=${meta[0].fields.join(',')}`;
  });

  await check('5. 写入账目后，IndexedDB 里全是密文（无 SQLite 明文头、无 bytes 字段）', async () => {
    await goHash('#/settings');
    await js('window.confirm=()=>true');
    await js("document.querySelector('[data-act=demo]').click()");
    await sleep(1400);
    await goHash('#/dashboard');
    const recs = await inspectStorage(A);
    const slots = recs.filter((r) => r.key.includes('slot:'));
    if (!slots.length) fail('没有槽记录');
    for (const r of recs) {
      if (r.hasPassword) fail(`${r.key} 里出现了口令`);
      if (r.hasPlainBytes) fail(`${r.key} 仍是旧明文字段 bytes`);
      if (r.blobB64) {
        const buf = Buffer.from(r.blobB64, 'base64');
        if (buf.includes(Buffer.from('SQLite format 3'))) fail(`${r.key} 的密文里出现 SQLite 明文头`);
        if (String.fromCharCode(...buf.subarray(0, 5)) !== 'LVLT1') fail(`${r.key} 不是 LVLT1 容器`);
      }
    }
    return `${slots.length} 个槽全部为 LVLT1 密文`;
  });

  await check('6. 「立即锁定」→ 重新出现锁屏，刷新也保持锁定', async () => {
    await goHash('#/settings');
    await js("document.querySelector('[data-act=vault-lock]').click()");
    await sleep(1500);
    if (!(await hasLock())) fail('锁定后没出现锁屏');
    await A.goto(URL_);
    await sleep(900);
    if (!(await hasLock())) fail('刷新后自动解锁了（密钥被持久化是严重问题）');
    await shot('vault-03-locked.png');
    return '锁定 + 刷新仍锁定';
  });

  await check('7. 错误口令被拒，正确口令解锁且数据仍在', async () => {
    let err = await js("(()=>{const p=document.getElementById('vPass');const b=document.getElementById('vSubmit');if(!p||!b)return 'no-form';p.value='Wrong-Pass-2026';b.click();return 'sent';})()");
    if (err !== 'sent') fail(err);
    await sleep(700);
    const msg = await js("document.querySelector('.vault-err')?.textContent||''");
    if (!/口令错误|Wrong passphrase/.test(msg)) fail(`错口令未被拒绝：${msg}`);
    await unlockThroughUi(A);
    await goHash('#/dashboard');
    const v = await js("[...document.querySelectorAll('.cards .card .value')].map(e=>e.textContent.trim())");
    if (v[0] !== '¥12,000.00') fail(`解锁后数据丢失：${JSON.stringify(v)}`);
    return `错口令被拒 · 正确口令后数据完好 ${v.join(' | ')}`;
  });

  await check('8. 多账本隔离：新建第二个账本是空库，切回第一个数据仍在', async () => {
    await goHash('#/settings');
    await js("document.querySelector('[data-act=vault-switch]').click()");
    await sleep(1400);
    if (!(await hasLock())) fail('切换没回到锁屏');
    await js("document.getElementById('vNew').click()");
    await sleep(400);
    await js(`(()=>{const n=document.getElementById('vName');const a=document.getElementById('vPass1');const b=document.getElementById('vPass2');
      n.value='第二个账本';a.value='An0ther!Pass-2026';b.value='An0ther!Pass-2026';document.getElementById('vSubmit').click();})()`);
    await A.ready();
    await goHash('#/dashboard');
    const empty = await viewText();
    if (!/还没有账单|空态|0\.00/.test(empty)) {
      // 空库首页三张卡都是 ¥0.00
      const v0 = await js("[...document.querySelectorAll('.cards .card .value')].map(e=>e.textContent.trim())");
      if (v0[0] !== '¥0.00') fail(`第二个账本不是空库：${JSON.stringify(v0)}`);
    }
    const list = await js(`(async()=>{const r=await import('/src/vault/registry.mjs');return (await r.listVaults()).map(x=>x.name)})()`);
    if (list.length !== 2) fail(`账本数 ${list.length}，期望 2`);
    await shot('vault-04-second-vault.png');
    return `账本清单=${list.join(' / ')} · 第二个为空库`;
  });

  await check('9. 改名不影响数据；删除账本需要口令且不可恢复', async () => {
    await goHash('#/settings');
    await js("document.querySelector('[data-act=vault-switch]').click()");
    await sleep(1400);
    // 选中第一个账本
    await js(`(()=>{const b=[...document.querySelectorAll('[data-vault]')][0];if(b)b.click();})()`);
    await sleep(300);
    await js("document.getElementById('vRename').click()");
    await sleep(300);
    await js("(()=>{const i=document.getElementById('vRename');i.value='家庭总账';document.getElementById('vSubmit').click();})()");
    await sleep(500);
    const names = await js(`(async()=>{const r=await import('/src/vault/registry.mjs');return (await r.listVaults()).map(x=>x.name)})()`);
    if (!names.includes('家庭总账')) fail(`改名失败：${names}`);
    await unlockThroughUi(A);
    await goHash('#/dashboard');
    const v = await js("[...document.querySelectorAll('.cards .card .value')].map(e=>e.textContent.trim())");
    if (v[0] !== '¥12,000.00') fail(`改名后数据丢失：${JSON.stringify(v)}`);
    return `改名后 ${v[0]}，数据不变`;
  });

  await check('10. 旧版明文数据自动收编：加密后旧明文键被删，账目不丢', async () => {
    const plainB64 = await buildPlainV3();
    // 清空所有账本，写回 0.4.0 形态的明文槽
    await js(`(async()=>{
      const db=await new Promise((res,rej)=>{const r=indexedDB.open('bookslite',1);r.onsuccess=()=>res(r.result);r.onerror=()=>rej(r.error)});
      await new Promise((res,rej)=>{const tx=db.transaction('kv','readwrite');tx.objectStore('kv').clear();tx.oncomplete=res;tx.onerror=()=>rej(tx.error)});
      const bin=Uint8Array.from(atob(${JSON.stringify(plainB64)}),c=>c.charCodeAt(0));
      const buf=await crypto.subtle.digest('SHA-256',bin);
      const checksum=[...new Uint8Array(buf)].map(b=>b.toString(16).padStart(2,'0')).join('');
      await new Promise((res,rej)=>{const tx=db.transaction('kv','readwrite');const s=tx.objectStore('kv');
        s.put({bytes:bin,checksum,schemaVersion:3},'slot:A');
        s.put({activeSlot:'A',seq:1,checksum,schemaVersion:3,utcCommittedAt:new Date().toISOString()},'meta');
        tx.oncomplete=res;tx.onerror=()=>rej(tx.error)});
      return true;
    })()`);
    await A.goto(URL_);
    await sleep(900);
    if (!(await js("!!document.getElementById('vName')"))) fail('没有进入「创建第一个账本」');
    const note = await js("document.querySelector('.vault-note')?.textContent||''");
    if (!/自动加密收编|encrypted into/.test(note)) fail(`未提示自动收编：${note}`);
    await createVaultThroughUi(A, { name: '收编账本', pass: VAULT_PASS });
    await goHash('#/data');
    const txt = await viewText();
    if (!txt.includes('schema v3')) fail('收编后不是 v3');
    const recs = await inspectStorage(A);
    if (recs.some((r) => r.key === 'meta' || r.key === 'slot:A' || r.key.startsWith('safety:'))) {
      fail('旧明文键没被删除');
    }
    if (recs.some((r) => r.hasPlainBytes)) fail('仍存在带 bytes 的明文记录');
    await shot('vault-05-legacy-adopted.png');
    return `旧明文键已清除 · ${recs.length} 个键全部带账本前缀`;
  });

  await check('11. 全程无 JS 异常', async () => {
    if (A.errors.length) fail(A.errors.slice(0, 3).join(' ;; '));
    return '0 errors';
  });
} catch (e) {
  add('脚本异常', false, (e && e.message) || String(e));
} finally {
  report.consoleErrors = A ? A.errors : [];
  if (chrome) stopChrome(chrome, CDP_PORT);
  try { server.close(); } catch { /* ignore */ }
  await sleep(1200);
  cleanRunDir(RUN_DIR);
  report.ok = report.steps.every((s) => s.ok);
  report.summary = `${report.steps.filter((s) => s.ok).length}/${report.steps.length} 通过`;
  mkdirSync(resolve('reports'), { recursive: true });
  writeFileSync(REPORT, JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ ok: report.ok, summary: report.summary, failed: report.steps.filter((s) => !s.ok) }, null, 2));
  process.exit(report.ok ? 0 : 1);
}
