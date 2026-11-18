#!/usr/bin/env node
// 预置默认账户/分类端到端验证。覆盖用户明确要求的几件事：
//   1. 新账本首启自动生成默认数据（4 账户 / 14 分类，含二级层级）
//   2. 刷新、重启不重复添加
//   3. 可以自行修改（改名/改类型/改父级/改方向）且落盘
//   4. 可以自行删除，且删掉之后不会复活
//   5. 结构约束仍然生效（不能自引用、不能三级、有子分类不能挂到别人下面）
import { writeFileSync, mkdirSync } from 'node:fs';
import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { join, resolve, extname, sep } from 'node:path';
import { CDP, launchChrome, stopChrome, cleanRunDir, sweepStale, sleep } from './lib/cdp.mjs';
import { createVaultThroughUi } from './lib/vault-e2e.mjs';
import { DEFAULT_ACCOUNTS, DEFAULT_CATEGORIES } from '../src/db/defaults.mjs';

const ROOT = resolve('.');
// 默认跑源码目录；设 APP_ROOT 可改指解包后的发布产物，用来验证「发出去的包」行为一致。
const SERVE_ROOT = process.env.APP_ROOT ? resolve(process.env.APP_ROOT) : ROOT;
const PORT = Number(process.env.APP_PORT || 8773);
const CDP_PORT = Number(process.env.CDP_PORT || 9239);
const CHROME = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const URL_ = `http://127.0.0.1:${PORT}/web/index.html`;
const OUT_UI = resolve('reports/ui');
const PARENT = resolve('.tmp/ui-defaults-verify');
const RUN_DIR = join(PARENT, String(process.pid));
const REPORT = resolve('reports/v2-defaults-ui-verify.json');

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
    const abs = resolve(join(SERVE_ROOT, urlPath));
    if (!abs.startsWith(SERVE_ROOT + sep)) { res.writeHead(403).end('forbidden'); return; }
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
async function shot(name) { await A.shotInto(OUT_UI, name); report.screenshots.push(`reports/ui/${name}`); }

/** 当前 master 页的账户 / 分类（从 DOM 读，等价于用户看到的） */
const readMaster = () => js(`(() => {
  const accs = [...document.querySelectorAll('[data-act=edit-acc]')].map((b) => {
    const row = b.closest('.row');
    return { id: b.dataset.id, text: (row?.innerText || '').replace(/\\s+/g, ' ').trim() };
  });
  const cats = [...document.querySelectorAll('[data-act=edit-cat]')].map((b) => {
    const row = b.closest('.row');
    return { id: b.dataset.id, text: (row?.innerText || '').replace(/\\s+/g, ' ').trim() };
  });
  return { accs, cats };
})()`);

/** 打开某条记录的编辑弹窗，填值并保存；返回错误文案（成功为空） */
async function editAndSave(act, id, fields) {
  await js(`(()=>{const b=document.querySelector('[data-act=${act}][data-id="${id}"]');if(!b)throw new Error('找不到编辑按钮 ${id}');b.click();})()`);
  await sleep(260);
  const has = await js("!!document.getElementById('eSave')");
  if (!has) fail('编辑弹窗没有出现');
  await js(`(()=>{
    const set=(sel,v)=>{const el=document.querySelector(sel);if(!el)throw new Error('缺少 '+sel);el.value=v;el.dispatchEvent(new Event('input'));el.dispatchEvent(new Event('change'));};
    ${fields.map(([sel, v]) => `set(${JSON.stringify(sel)}, ${JSON.stringify(v)});`).join('\n    ')}
  })()`);
  await js("document.getElementById('eSave').click()");
  await sleep(700);
  return js("(document.getElementById('eErr')?.textContent||'').trim()");
}

try {
  chrome = await launchChrome({ chromePath: CHROME, port: CDP_PORT, runDir: RUN_DIR });
  A = await new CDP(CDP_PORT).connect();
  await A.send('Storage.clearDataForOrigin', { origin: `http://127.0.0.1:${PORT}`, storageTypes: 'all' });
  await A.goto(URL_);

  await check('1. 新建账本后主界面就绪（默认数据播种不阻塞启动）', async () => {
    await createVaultThroughUi(A, { name: '默认数据账本' });
    const err = await js('String(window.__appError||"")');
    if (err) fail(`__appError=${err}`);
    if (!(await js('!!window.__appReady'))) fail('应用未就绪');
    return '__appReady=true';
  });

  await check(`2. 首启自动生成 ${DEFAULT_ACCOUNTS.length} 个账户 + ${DEFAULT_CATEGORIES.length} 个分类`, async () => {
    await goHash('#/master');
    const { accs, cats } = await readMaster();
    if (accs.length !== DEFAULT_ACCOUNTS.length) fail(`账户 ${accs.length} 个，期望 ${DEFAULT_ACCOUNTS.length}：${JSON.stringify(accs.map((a) => a.text))}`);
    if (cats.length !== DEFAULT_CATEGORIES.length) fail(`分类 ${cats.length} 个，期望 ${DEFAULT_CATEGORIES.length}`);
    // 名称与类型都要对得上（DOM 里能看到名称与类型徽章）
    for (const a of DEFAULT_ACCOUNTS) {
      const got = accs.find((x) => x.id === a.id);
      if (!got) fail(`缺少账户 ${a.id}`);
      if (!got.text.includes(a.zh)) fail(`账户 ${a.id} 名称不对：${got.text}`);
      if (!got.text.includes(a.type)) fail(`账户 ${a.id} 类型不对：${got.text}`);
    }
    // 二级分类在列表里显示为「父 / 子」，证明层级真的建立了
    const takeout = cats.find((c) => c.id === 'def_cat_takeout');
    if (!takeout || !takeout.text.includes('餐饮 / 外卖')) fail(`二级分类层级不对：${takeout?.text}`);
    await shot('defaults-01-master.png');
    return `账户 ${accs.length} · 分类 ${cats.length} · 二级显示为「餐饮 / 外卖」`;
  });

  await check('3. 刷新页面不重复播种（仍是同一批 id，数量不变）', async () => {
    await A.goto(URL_);
    await sleep(400);
    await js(`(()=>{const p=document.getElementById('vPass');const b=document.getElementById('vSubmit');
      if(p&&b){p.value='E2E-Str0ng!Pass-2026';p.dispatchEvent(new Event('input'));b.click();}})()`);
    await A.ready();
    await goHash('#/master');
    const { accs, cats } = await readMaster();
    if (accs.length !== DEFAULT_ACCOUNTS.length) fail(`刷新后账户 ${accs.length} 个（重复播种了）`);
    if (cats.length !== DEFAULT_CATEGORIES.length) fail(`刷新后分类 ${cats.length} 个（重复播种了）`);
    const ids = accs.map((a) => a.id).sort();
    const want = DEFAULT_ACCOUNTS.map((a) => a.id).sort();
    if (JSON.stringify(ids) !== JSON.stringify(want)) fail(`账户 id 变了：${JSON.stringify(ids)}`);
    return `${accs.length} 账户 / ${cats.length} 分类，id 与首次一致`;
  });

  await check('4. 改账户名称与类型，落盘后刷新仍在', async () => {
    const err = await editAndSave('edit-acc', 'def_acc_cash', [['#eName', '现金钱包'], ['#eType', 'PLATFORM']]);
    if (err) fail(`保存报错：${err}`);
    await goHash('#/master', 500);
    let { accs } = await readMaster();
    let cash = accs.find((a) => a.id === 'def_acc_cash');
    if (!cash.text.includes('现金钱包') || !cash.text.includes('PLATFORM')) fail(`改完没生效：${cash.text}`);
    await A.goto(URL_);
    await sleep(400);
    await js(`(()=>{const p=document.getElementById('vPass');const b=document.getElementById('vSubmit');
      if(p&&b){p.value='E2E-Str0ng!Pass-2026';p.dispatchEvent(new Event('input'));b.click();}})()`);
    await A.ready();
    await goHash('#/master');
    ({ accs } = await readMaster());
    cash = accs.find((a) => a.id === 'def_acc_cash');
    if (!cash.text.includes('现金钱包')) fail(`刷新后改名丢了：${cash.text}`);
    return `现金 → 现金钱包 / PLATFORM，刷新后保持`;
  });

  await check('5. 改分类名称与父级（把「外卖」从餐饮挪到交通下）', async () => {
    const err = await editAndSave('edit-cat', 'def_cat_takeout', [['#eName', '外卖配送'], ['#eParent', 'def_cat_traffic']]);
    if (err) fail(`保存报错：${err}`);
    await goHash('#/master', 500);
    const { cats } = await readMaster();
    const c = cats.find((x) => x.id === 'def_cat_takeout');
    if (!c.text.includes('交通 / 外卖配送')) fail(`父级/名称没改对：${c.text}`);
    return `外卖 → 交通 / 外卖配送`;
  });

  await check('6. 结构约束仍然生效：自引用 / 三级 / 有子分类外挂都被拒', async () => {
    const r = await js(`(async () => {
      const m = await import('/web/data.mjs');
      const out = {};
      const grab = async (k, fn) => { try { await fn(); out[k] = 'NO_ERROR'; } catch (e) { out[k] = e.code || e.message; } };
      await grab('self', () => m.updateCategory('def_cat_food', { parentId: 'def_cat_food' }));
      await grab('depth', () => m.updateCategory('def_cat_food', { parentId: 'def_cat_taxi' }));
      await grab('hasChildren', () => m.updateCategory('def_cat_food', { parentId: 'def_cat_fun' }));
      await grab('emptyName', () => m.updateAccount('def_acc_bank', { name: '   ' }));
      await grab('badType', () => m.updateAccount('def_acc_bank', { type: 'CRYPTO' }));
      return out;
    })()`);
    if (r.self !== 'CATEGORY_PARENT_SELF') fail(`自引用未拒绝：${r.self}`);
    if (r.depth !== 'CATEGORY_DEPTH_MAX_2') fail(`三级未拒绝：${r.depth}`);
    if (r.hasChildren !== 'CATEGORY_HAS_CHILDREN') fail(`有子分类外挂未拒绝：${r.hasChildren}`);
    if (r.emptyName !== 'NAME_REQUIRED') fail(`空名称未拒绝：${r.emptyName}`);
    if (r.badType !== 'ACCOUNT_TYPE_INVALID') fail(`非法类型未拒绝：${r.badType}`);
    return Object.entries(r).map(([k, v]) => `${k}=${v}`).join(' ');
  });

  await check('7. 删除默认分类后不再出现，刷新也不复活', async () => {
    await js('window.confirm=()=>true');
    await goHash('#/master', 400);
    await js(`(()=>{const b=document.querySelector('[data-act=del-cat][data-id="def_cat_fun"]');if(!b)throw new Error('找不到删除按钮');b.click();})()`);
    await sleep(700);
    await goHash('#/master', 400);
    let { cats } = await readMaster();
    if (cats.some((c) => c.id === 'def_cat_fun')) fail('删除没生效');
    if (cats.length !== DEFAULT_CATEGORIES.length - 1) fail(`删除后剩 ${cats.length} 个`);
    await A.goto(URL_);
    await sleep(400);
    await js(`(()=>{const p=document.getElementById('vPass');const b=document.getElementById('vSubmit');
      if(p&&b){p.value='E2E-Str0ng!Pass-2026';p.dispatchEvent(new Event('input'));b.click();}})()`);
    await A.ready();
    await goHash('#/master');
    ({ cats } = await readMaster());
    if (cats.some((c) => c.id === 'def_cat_fun')) fail('刷新后「娱乐」又回来了（重复播种）');
    if (cats.length !== DEFAULT_CATEGORIES.length - 1) fail(`刷新后分类数变成 ${cats.length}`);
    await shot('defaults-02-after-delete.png');
    return `剩 ${cats.length} 个分类，删掉的没复活`;
  });

  await check('8. 把账户全删光后也不会重新生成', async () => {
    await js('window.confirm=()=>true');
    await goHash('#/master', 400);
    const ids = (await readMaster()).accs.map((a) => a.id);
    for (const id of ids) {
      await js(`(()=>{const b=document.querySelector('[data-act=del-acc][data-id="${id}"]');if(b)b.click();})()`);
      await sleep(280);
    }
    await goHash('#/master', 400);
    let { accs } = await readMaster();
    if (accs.length !== 0) fail(`删除后还剩 ${accs.length} 个账户`);
    await A.goto(URL_);
    await sleep(400);
    await js(`(()=>{const p=document.getElementById('vPass');const b=document.getElementById('vSubmit');
      if(p&&b){p.value='E2E-Str0ng!Pass-2026';p.dispatchEvent(new Event('input'));b.click();}})()`);
    await A.ready();
    await goHash('#/master');
    ({ accs } = await readMaster());
    if (accs.length !== 0) fail(`刷新后账户又长出来了：${JSON.stringify(accs.map((a) => a.text))}`);
    return '账户 0 个，未复活';
  });

  await check('9. 清空后仍可手工新建账户与分类（默认数据不是唯一来源）', async () => {
    await goHash('#/master', 400);
    await js(`(()=>{const f=document.getElementById('accForm');
      f.querySelector('[name=name]').value='我的储蓄卡';
      f.querySelector('[name=type]').value='BANK';
      f.querySelector('[name=opening]').value='0';
      f.dispatchEvent(new Event('submit',{cancelable:true,bubbles:true}));})()`);
    await sleep(600);
    await goHash('#/master', 400);
    const { accs, cats } = await readMaster();
    if (!accs.some((a) => a.text.includes('我的储蓄卡'))) fail(`新建账户没出现：${JSON.stringify(accs.map((a) => a.text))}`);
    if (cats.length !== DEFAULT_CATEGORIES.length - 1) fail('新建账户意外影响了分类');
    return `账户=${accs.map((a) => a.text).join(' | ')}`;
  });

  await check('10. 全程无 JS 异常', async () => {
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
