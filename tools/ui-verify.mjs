#!/usr/bin/env node
// M1+M2 UI 验证：SQL.js 启动、记账、加密备份、旧备份升级、跨设备恢复、双标签只读。
// 前提：两个无头 Chrome 监听 9225（设备 A）/ 9226（设备 B）。
import { writeFileSync, mkdirSync, readdirSync, statSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { createBackup } from '../src/backup/crypto.mjs';
import { SCHEMA_SQL } from '../src/db/schema-sql.mjs';
import { prepareApp, unlockThroughUi } from './lib/vault-e2e.mjs';

const require = createRequire(import.meta.url);
const initSqlJs = require('sql.js');

const URL_ = 'http://127.0.0.1:8765/web/index.html';
const OUT = 'reports/ui';
const DL = resolve('reports/ui/downloads');
const PASS = 'verify-pass-123';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
mkdirSync(OUT, { recursive: true });
mkdirSync(DL, { recursive: true });
// 清理上一轮下载，避免误选旧文件
for (const f of readdirSync(DL)) if (f.endsWith('.blbk')) rmSync(join(DL, f));

class CDP {
  constructor(port, wsUrl = null) { this.port = port; this.wsUrl = wsUrl; this.id = 0; this.pending = new Map(); this.errors = []; this.pageId = null; }
  async connect() {
    let url = this.wsUrl;
    if (!url) {
      for (let i = 0; i < 50; i += 1) {
        try {
          const list = await (await fetch(`http://127.0.0.1:${this.port}/json/list`)).json();
          const page = list.find((t) => t.type === 'page');
          if (page) { url = page.webSocketDebuggerUrl; this.pageId = page.id; break; }
        } catch { /* retry */ }
        await sleep(200);
      }
    }
    if (!url) throw new Error(`no target on ${this.port}`);
    this.ws = new WebSocket(url);
    await new Promise((r) => this.ws.addEventListener('open', r, { once: true }));
    this.ws.addEventListener('message', (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id && this.pending.has(m.id)) { this.pending.get(m.id)(m); this.pending.delete(m.id); }
      if (m.method === 'Runtime.exceptionThrown') this.errors.push(m.params.exceptionDetails?.exception?.description || 'exception');
      if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') this.errors.push(m.params.args.map((a) => a.value ?? a.description).join(' '));
    });
    await this.send('Page.enable'); await this.send('Runtime.enable'); await this.send('DOM.enable');
    return this;
  }
  send(method, params = {}) {
    const id = ++this.id;
    this.ws.send(JSON.stringify({ id, method, params }));
    return new Promise((res, rej) => this.pending.set(id, (m) => (m.error ? rej(new Error(`${method}: ${m.error.message}`)) : res(m.result))));
  }
  async evalx(expression) {
    const r = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.text || 'eval failed');
    return r.result?.value;
  }
  async goto(url) { await this.send('Page.navigate', { url }); await sleep(1500); }
  async ready() {
    for (let i = 0; i < 40; i += 1) {
      if (await this.evalx('!!window.__appReady || !!window.__appError')) return;
      await sleep(250);
    }
    throw new Error('app not ready');
  }
  async shot(name) {
    const { data } = await this.send('Page.captureScreenshot', { format: 'png' });
    writeFileSync(join(OUT, name), Buffer.from(data, 'base64'));
  }
  async nodeId(selector) {
    const { root } = await this.send('DOM.getDocument', { depth: 0 });
    const { nodeId } = await this.send('DOM.querySelector', { nodeId: root.nodeId, selector });
    if (!nodeId) throw new Error(`selector not found: ${selector}`);
    return nodeId;
  }
  async setFile(selector, file) {
    await this.send('DOM.setFileInputFiles', { files: [file], nodeId: await this.nodeId(selector) });
  }
}

const result = { steps: [], errors: [], ok: false };
const step = (name, ok, detail = '') => { result.steps.push({ name, ok, detail }); if (!ok) result.errors.push(`${name}: ${detail}`); };

async function makeV1Backup(file) {
  const SQL = await initSqlJs({ locateFile: (f) => join('node_modules/sql.js/dist', f) });
  const db = new SQL.Database();
  db.exec(SCHEMA_SQL['src/db/schema/v1.sql']);
  db.run('PRAGMA user_version=1');
  const now = '2026-11-01T09:00:00.000Z';
  db.run(`INSERT INTO account(id,name,type,currency_code,opening_balance_cents,created_at_utc,updated_at_utc)
          VALUES('old-a','旧现金','CASH','CNY',0,'${now}','${now}')`);
  db.run(`INSERT INTO txn(id,type,amount_cents,from_account_id,occurred_at_utc,txn_date,note,created_at_utc,updated_at_utc)
          VALUES('old-t','EXPENSE',555,'old-a','${now}','2026-11-01','v1 backup','${now}','${now}')`);
  const blob = await createBackup(db.export(), PASS, { schemaVersion: 1, counts: { txns: 1 } });
  writeFileSync(file, blob);
  db.close();
}

const A = await new CDP(9225).connect();
await prepareApp(A, { url: URL_ });
step('账本解锁后启动', (await A.evalx('String(window.__appError||"")')) === '');
step('首次为空库（不自动灌演示数据）', (await A.evalx("document.querySelectorAll('.txn').length")) === 0);
await A.evalx("location.hash='#/data'"); await sleep(500);
step('结构版本 = v3', (await A.evalx("document.body.innerText.includes('schema v3')")) === true);

await A.evalx('window.confirm = () => true');
await A.evalx("location.hash='#/settings'"); await sleep(400);
await A.evalx("document.querySelector('[data-act=demo]').click()"); await sleep(1200);
await A.evalx("location.hash='#/dashboard'"); await sleep(600);
step('演示数据写入 SQL 并汇总', (await A.evalx("document.querySelectorAll('.card .value')[1].textContent")).includes('164.50'));

await A.evalx("document.getElementById('addBtn').click()"); await sleep(300);
await A.evalx(`(()=>{const a=document.getElementById('mAmount');a.value='66.66';a.dispatchEvent(new Event('input'));
  const n=document.getElementById('mNote');n.value='M1 verify';n.dispatchEvent(new Event('input'));
  document.getElementById('mSave').click();})()`);
await sleep(900);
step('记账后支出 = 231.16', (await A.evalx("document.querySelectorAll('.card .value')[1].textContent")).includes('231.16'));
await A.shot('m1-dashboard-sql.png');

await A.goto(URL_); await unlockThroughUi(A);
step('刷新并重新解锁后数据仍在', (await A.evalx("document.querySelectorAll('.card .value')[1].textContent")).includes('231.16'));

await A.send('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: DL });
await A.evalx("location.hash='#/data'"); await sleep(500);
await A.evalx(`(()=>{const p=document.getElementById('bkPass');p.value='${PASS}';p.dispatchEvent(new Event('input'));})()`);
step('口令强度提示出现', (await A.evalx("document.getElementById('passHint').textContent.length")) > 0);
const clickAt = Date.now();
await A.evalx("document.querySelector('[data-act=backup]').click()");
let bkFile = null;
for (let i = 0; i < 40; i += 1) {
  const f = readdirSync(DL).filter((x) => x.endsWith('.blbk') && statSync(join(DL, x)).mtimeMs >= clickAt - 1000);
  if (f.length) { bkFile = join(DL, f[0]); break; }
  await sleep(250);
}
step('加密备份已下载', !!bkFile && statSync(bkFile).size > 1000, bkFile || 'none');
if (bkFile) step('备份魔数 BLBK1', readFileSync(bkFile).subarray(0, 5).toString('latin1') === 'BLBK1');
await A.shot('m2-backup-panel.png');

const v1File = join(DL, 'v1-old.blbk');
await makeV1Backup(v1File);

const B = await new CDP(9226).connect();
await prepareApp(B, { url: URL_ });
step('设备 B 初始为空', (await B.evalx("document.querySelectorAll('.txn').length")) === 0);

await B.evalx("location.hash='#/data'"); await sleep(500);
await B.evalx(`(()=>{const p=document.getElementById('bkPass');p.value='${PASS}';p.dispatchEvent(new Event('input'));})()`);
await B.setFile('#bkFile', v1File);
await B.evalx("document.querySelector('[data-act=restore]').click()");
await sleep(1400);
const toastUp = await B.evalx("document.getElementById('toast').textContent");
step('旧 v1 备份自动升级并恢复', toastUp.includes('升级') || toastUp.includes('Upgraded'), toastUp);
await B.evalx("location.hash='#/dashboard'"); await sleep(600);
step('升级后旧数据可见（¥5.55）', (await B.evalx("document.body.innerText")).includes('5.55'));
await B.shot('m2-upgraded-from-v1.png');

await B.evalx("location.hash='#/data'"); await sleep(500);
await B.evalx(`(()=>{const p=document.getElementById('bkPass');p.value='${PASS}';p.dispatchEvent(new Event('input'));})()`);
await B.setFile('#bkFile', bkFile);
await B.evalx("document.querySelector('[data-act=restore]').click()");
await sleep(1400);
const toastB = await B.evalx("document.getElementById('toast').textContent");
step('跨设备恢复 v2 备份', toastB.includes('恢复完成') || toastB.includes('Restored'), toastB);
await B.evalx("location.hash='#/dashboard'"); await sleep(600);
step('设备 B 支出与 A 一致（231.16）', (await B.evalx("document.querySelectorAll('.card .value')[1].textContent")).includes('231.16'));
await B.shot('m2-restored-device-b.png');

const bad = Uint8Array.from(readFileSync(bkFile)); bad[bad.length - 20] ^= 0xff;
const badFile = join(DL, 'tampered.blbk'); writeFileSync(badFile, bad);
await B.evalx("location.hash='#/data'"); await sleep(500);
await B.evalx(`(()=>{const p=document.getElementById('bkPass');p.value='${PASS}';p.dispatchEvent(new Event('input'));})()`);
await B.setFile('#bkFile', badFile);
await B.evalx("document.querySelector('[data-act=restore]').click()");
await sleep(1000);
const toastBad = await B.evalx("document.getElementById('toast').textContent");
step('篡改备份被拒', /BACKUP_|错误|tampered/i.test(toastBad || ''), toastBad);
await B.evalx("location.hash='#/dashboard'"); await sleep(500);
step('篡改后原数据不变', (await B.evalx("document.querySelectorAll('.card .value')[1].textContent")).includes('231.16'));

const aErrors = [...A.errors];
const created = await A.send('Target.createTarget', { url: URL_ });
await sleep(2200);
const list = await (await fetch('http://127.0.0.1:9225/json/list')).json();
const page2 = list.find((t) => t.id === created.targetId);
const Tab2 = await new CDP(null, page2.webSocketDebuggerUrl).connect();
await unlockThroughUi(Tab2);
const ro = await Tab2.evalx("!document.getElementById('readonlyBanner').hidden");
const disabled = await Tab2.evalx("document.getElementById('addBtn').disabled");
step('第二个标签只读（横幅 + 禁用记账）', ro === true && disabled === true, `banner=${ro} disabled=${disabled}`);
await Tab2.shot('m2-readonly-tab.png');

await A.send('Target.closeTarget', { targetId: A.pageId });
await sleep(4000);
const promoted = await Tab2.evalx("document.getElementById('readonlyBanner').hidden && !document.getElementById('addBtn').disabled");
step('关闭主标签后自动接管', promoted === true);
await Tab2.shot('m2-takeover.png');

result.consoleErrors = { A: aErrors, B: B.errors, Tab2: Tab2.errors };
result.ok = result.errors.length === 0;
console.log(JSON.stringify(result, null, 2));
process.exit(result.ok ? 0 : 1);
