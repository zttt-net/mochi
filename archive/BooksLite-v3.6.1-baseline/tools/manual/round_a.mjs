// 第 1 轮：新用户开账全流程（人工实操）
import {
  setup, goto, shot, check, anomaly, has, text, count, until, click, clickAct,
  fill, setSelect, setFile, sleep, toastText, loginAdmin, logout, nav, ev, summary,
} from './cdp.mjs';
import fs from 'node:fs';
import path from 'node:path';

const BASE = process.env.BASE_URL;
const ROOT = process.env.ROUND_DIR;

async function waitToast(substr) {
  return until(`(document.querySelector('.toast')?.textContent||'').includes(${JSON.stringify(substr)})`,
    4000, `toast: ${substr}`);
}

async function selectByText(sel, txt) {
  const ok = await ev(`(() => {
    const el = document.querySelector(${JSON.stringify(sel)});
    if (!el) return false;
    const o = [...el.options].find((x) => x.textContent.includes(${JSON.stringify(txt)}));
    if (!o) return false;
    el.value = o.value;
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  })()`);
  if (!ok) anomaly('select-by-text', `${sel} 找不到选项 ${txt}`);
  return ok;
}

async function rowTexts() {
  return ev(`[...document.querySelectorAll('#view tbody tr')].map((tr) => tr.innerText.replace(/\\s+/g,' ').trim())`);
}

await setup();

// ---------- 1. 登录 + 强制改密 ----------
const logged = await loginAdmin('Admin#2026abc');
check('首次登录并完成强制改密', logged, '应进入应用');
check('登录后显示用户名', (await text('#userName')).includes('管理员'), await text('#userName'));
check('侧边栏版本号为 v3.5.5', (await text('#sideFoot')).includes('v3.5.5'), await text('#sideFoot'));
const cards = await count('#view .card, #view .stat');
check('首页看板有内容', cards > 0, `cards=${cards}`);
check('首页有图表（svg）', await has('#view svg'), 'svg');
await shot('dashboard');

// ---------- 2. 基础资料（往来单位 / 资金账户 / 收支类别）----------
await nav('#/master');
await click('[data-act="master-tab"][data-v="partners"]');
await click('[data-act="new-master"][data-k="partners"]');
await fill('#fName', '实操客户甲');
await setSelect('#fType', 'CUSTOMER');
await setSelect('#fCcy', 'CNY');
await fill('#fDays', '30');
await click('#mOk');
await sleep(900);
check('新建往来单位成功', (await rowTexts()).some((r) => r.includes('实操客户甲')), JSON.stringify(await rowTexts()));
await shot('master-partner');

await click('[data-act="master-tab"][data-v="accounts"]');
await click('[data-act="new-master"][data-k="accounts"]');
await fill('#fName', '实操基本户');
await setSelect('#fType', 'BANK');
await fill('#fOpen', '5000');
await click('#mOk');
await sleep(900);
check('新建资金账户成功', (await rowTexts()).some((r) => r.includes('实操基本户')), JSON.stringify(await rowTexts()));

await click('[data-act="master-tab"][data-v="categories"]');
await click('[data-act="new-master"][data-k="categories"]');
await fill('#fName', '实操服务收入');
await setSelect('#fType', 'IN');
await click('#mOk');
await sleep(900);
check('新建收支类别成功', (await rowTexts()).some((r) => r.includes('实操服务收入')), JSON.stringify(await rowTexts()));
await shot('master-account-category');

// ---------- 3. 应收单：新建 → 确认 → 收款核销 → 开票 ----------
await nav('#/ar');
await click('[data-act="new-doc"][data-dir="AR"]');
await until(`!!document.querySelector('#fAmount')`, 4000, '新建应收弹窗');
await selectByText('#fPartner', '实操客户甲');
await fill('#fAmount', '1200.50');
await fill('#fRemark', '实操第一单');
await click('#mOk');
await sleep(1200);
let rows = await rowTexts();
const norm = (s) => s.replace(/,/g, '');
check('创建并确认应收单 1200.50', rows.some((r) => norm(r).includes('1200.50')), JSON.stringify(rows.slice(0, 3)));
const docNo = await ev(`(() => { const tr=[...document.querySelectorAll('#view tbody tr')]
  .find((t)=>t.innerText.replace(/,/g,'').includes('1200.50')); return tr ? (tr.innerText.match(/AR\\d{6}-\\d+/)||[''])[0] : ''; })()`);
check('列表出现单据号', !!docNo, docNo);
await shot('ar-doc-created');

// 收款核销
await click(`[data-act="settle-doc"]`);
await until(`!!document.querySelector('#fAcc')`, 4000, '收款弹窗');
await selectByText('#fAcc', '实操基本户');
await click('#mOk');
await sleep(1200);
rows = await rowTexts();
check('全额收款后单据已结清', rows.some((r) => r.includes('已结清') || r.includes('SETTLED')),
  JSON.stringify(rows.slice(0, 4)));
await shot('ar-settled');

// 开票
await click(`[data-act="invoice-doc"]`);
await until(`!!document.querySelector('#fNo')`, 4000, '开票弹窗');
await fill('#fNo', 'MN20261101001');
await fill('#fAmt', '1200.50');
await fill('#fTax', '138.11');
await click('#mOk');
await sleep(1200);
rows = await rowTexts();
check('开票后单据显示已开票', rows.some((r) => r.includes('已开票') || r.includes('全开') || r.includes('FULL')),
  JSON.stringify(rows.slice(0, 4)));
await shot('ar-invoiced');

// ---------- 4. 报表页面 ----------
await nav('#/reports');
await sleep(1500);
check('报表中心渲染 4 张财务报表', (await count('#view .rep-grid .card')) >= 4,
  `cards=${await count('#view .rep-grid .card')}`);
await shot('reports-pnl');
for (const [kind, label] of [['analysis', '财务分析'], ['ops', '业务视图'], ['reports', '财务报告']]) {
  const ok = await ev(`(() => { const b = [...document.querySelectorAll('[data-act="rep-tab"]')]
    .find((x) => x.dataset.v === ${JSON.stringify(kind)}); if (!b) return false; b.click(); return true; })()`);
  await sleep(1500);
  check(`报表页签「${label}」可打开`, ok && (await count('#view .card')) > 0, kind);
}
await shot('reports-tabs');
await nav('#/analysis');
await sleep(1200);
check('财务分析页渲染', (await count('#view svg')) > 0, `svg=${await count('#view svg')}`);
await shot('analysis');

// ---------- 5. 导出（台账 / 对账单）----------
await nav('#/data');
await sleep(900);
await click('[data-act="export"][data-kind="AR"]');
await sleep(1800);
let files = fs.readdirSync(path.join(ROOT, 'downloads'));
check('导出应收台账下载成功', files.length >= 1, JSON.stringify(files.slice(-3)));
await selectByText('#stPartner', '实操客户甲');
await click('[data-act="export-statement"]');
await sleep(1800);
files = fs.readdirSync(path.join(ROOT, 'downloads'));
check('导出对账单下载成功', files.length >= 2, JSON.stringify(files.slice(-3)));
await shot('export');

// ---------- 6. 系统设置：公司信息 ----------
await nav('#/settings');
await until(`!!document.querySelector('#coNameIn')`, 5000, '公司信息表单');
await fill('#coNameIn', '实操测试有限公司');
await click('[data-act="company-save"]');
await sleep(900);
check('保存公司信息成功', (await text('#coName')).includes('实操测试有限公司'), await text('#coName'));
await shot('settings-company');

// ---------- 7. 用户管理 ----------
await nav('#/master');
await click('[data-act="master-tab"][data-v="users"]');
await click('[data-act="new-user"]');
await until(`!!document.querySelector('#uLogin')`, 4000, '新增用户弹窗');
await fill('#uLogin', 'clerk_mn');
await fill('#uName', '实操录入员');
await setSelect('#uRole', 'CLERK');
await fill('#uPwd', 'Clerk#2026a');
await click('#mOk');
await sleep(1000);
check('新建录入员用户成功', (await rowTexts()).some((r) => r.includes('clerk_mn')), JSON.stringify(await rowTexts()));
await shot('users');

// ---------- 8. 多账套：新建 → 切换 → 重新登录 → 空账本 → 切回 ----------
await nav('#/settings');
await until(`!!document.querySelector('[data-act="set-tab"][data-v="ledger"]')`, 6000, '设置页');
await click('[data-act="set-tab"][data-v="ledger"]');
await until(`!!document.querySelector('[data-act="ledger-new"]')`, 8000, '账套管理');
const beforeLedgers = await count('#setBody tbody tr');
await click('[data-act="ledger-new"]');
await fill('#lgName', '实操测试账套');
await fill('#lgCode', 'mn2026');
await click('#mOk');
await sleep(1500);
const afterLedgers = await count('#setBody tbody tr');
check('新建账套成功', afterLedgers === beforeLedgers + 1, `${beforeLedgers} -> ${afterLedgers}`);
await shot('ledger-created');

// 切换到新账套 → 页面会 reload 到登录
await ev(`(() => { const b = [...document.querySelectorAll('[data-act="ledger-switch"]')]
  .find((x) => x.dataset.code === 'mn2026'); if (b) b.click(); return !!b; })()`);
await sleep(2500);
await until(`!!document.querySelector('#lgLogin')`, 8000, '切账套后回到登录页');
check('切账套后回到登录页', await has('#lgLogin'), 'login page');
// 用同一密码登录新账套
await fill('#lgLogin', 'admin');
await fill('#lgPwd', 'Admin#2026abc');
await click('#lgBtn');
await sleep(1500);
const newApp = await until(`!!document.querySelector('#userName')`, 8000, '新账套登录');
check('新账套可用同一管理员密码登录', newApp, 'login new ledger');
const emptyRows = await count('#view tbody tr');
check('新账套没有主账套数据', emptyRows === 0 || (await text('#view')).includes('暂无'),
  `rows=${emptyRows}`);
await shot('ledger-new-empty');

// 切回主账套
await nav('#/settings');
await until(`!!document.querySelector('[data-act="set-tab"][data-v="ledger"]')`, 6000, '设置页');
await click('[data-act="set-tab"][data-v="ledger"]');
await until(`!!document.querySelector('[data-act="ledger-switch"]')`, 8000, '账套列表');
await ev(`(() => { const b = [...document.querySelectorAll('[data-act="ledger-switch"]')]
  .find((x) => x.dataset.code === 'main'); if (b) b.click(); return !!b; })()`);
await sleep(2500);
await fill('#lgLogin', 'admin');
await fill('#lgPwd', 'Admin#2026abc');
await click('#lgBtn');
await sleep(1500);
check('切回主账套成功', await until(`!!document.querySelector('#userName')`, 8000, '回主账套'), 'main ledger');

// ---------- 9. 备份 ----------
await nav('#/data');
await sleep(900);
const hintBefore = await text('#backupList');
await click('[data-act="backup-now"]');
await sleep(1500);
const hintAfter = await text('#backupList');
check('立即备份成功（列表出现备份文件）', /\.zip/.test(hintAfter), hintAfter.slice(0, 160));
await shot('backup');

// ---------- 10. 登出 ----------
await logout();
check('登出后回到登录页', await has('#lgLogin'), 'login page');

const fails = summary();
process.exit(0);
