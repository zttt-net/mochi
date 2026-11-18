// 第 2 轮：应付、部分核销/反核销/作废、银行与税票导入、搜索筛选、CSV 导出
import {
  setup, goto, shot, check, anomaly, has, text, count, until, click, clickAct,
  fill, setSelect, setFile, sleep, loginAdmin, logout, nav, ev, summary,
} from './cdp.mjs';
import fs from 'node:fs';
import path from 'node:path';

const BASE = process.env.BASE_URL;
const ROOT = process.env.ROUND_DIR;

async function selectByText(sel, txt) {
  const ok = await ev(`(() => {
    const el = document.querySelector(${JSON.stringify(sel)});
    if (!el) return false;
    const o = [...el.options].find((x) => x.textContent.includes(${JSON.stringify(txt)}));
    if (!o) return false;
    el.value = o.value; el.dispatchEvent(new Event('change', { bubbles: true })); return true;
  })()`);
  if (!ok) anomaly('select-by-text', `${sel} 找不到 ${txt}`);
  return ok;
}
const rowsText = () => ev(`[...document.querySelectorAll('#view tbody tr')].map((t)=>t.innerText.replace(/\\s+/g,' ').trim())`);
const norm = (s) => s.replace(/,/g, '');

await setup();
check('第 2 轮登录（新实例强制改密）', await loginAdmin('Admin#2026abc'), 'login');

// ---------- 1. 供应商 + 付款账户 ----------
await nav('#/master');
await click('[data-act="master-tab"][data-v="partners"]');
await click('[data-act="new-master"][data-k="partners"]');
await fill('#fName', '实操供应商乙');
await setSelect('#fType', 'SUPPLIER');
await click('#mOk');
await sleep(900);
check('新建供应商', (await rowsText()).some((r) => r.includes('实操供应商乙')), 'supplier');

await click('[data-act="master-tab"][data-v="accounts"]');
await click('[data-act="new-master"][data-k="accounts"]');
await fill('#fName', '实操付款户');
await setSelect('#fType', 'BANK');
await fill('#fOpen', '10000');
await click('#mOk');
await sleep(900);
check('新建付款账户', (await rowsText()).some((r) => r.includes('实操付款户')), 'account');

// ---------- 2. 应付单 800 → 付款 300（部分核销）----------
await nav('#/ap');
await click('[data-act="new-doc"][data-dir="AP"]');
await until(`!!document.querySelector('#fAmount')`, 4000, '应付单弹窗');
await selectByText('#fPartner', '实操供应商乙');
await fill('#fAmount', '800');
await fill('#fRemark', '第二单应付');
await click('#mOk');
await sleep(1200);
check('应付单创建并确认', (await rowsText()).some((r) => norm(r).includes('800.00')), JSON.stringify((await rowsText()).slice(0, 2)));
await shot('ap-doc');

await click('[data-act="settle-doc"]');
await until(`!!document.querySelector('#fAcc')`, 4000, '付款弹窗');
await selectByText('#fAcc', '实操付款户');
await fill('#fAmt', '300');
await click('#mOk');
await sleep(1200);
check('部分付款后状态为部分结清', (await rowsText()).some((r) => r.includes('部分结清') || r.includes('PARTIAL')),
  JSON.stringify((await rowsText()).slice(0, 2)));
await shot('ap-partial');

// ---------- 3. 反核销 → 恢复 → 重新核销 ----------
await nav('#/cash');
await sleep(900);
const unalloc = await has('[data-act="unalloc"]');
check('资金流水页出现反核销入口', unalloc, 'unalloc');
await click('[data-act="unalloc"]');
await sleep(1200);
await nav('#/ap');
await sleep(700);
check('反核销后单据回到已确认', (await rowsText()).some((r) => r.includes('已确认')), JSON.stringify((await rowsText()).slice(0, 2)));

await nav('#/cash');
await sleep(800);
await click('[data-act="alloc"]');
await until(`!!document.querySelector('#fDoc')`, 4000, '核销弹窗');
await fill('#fAmt', '300');
await click('#mOk');
await sleep(1200);
check('重新核销成功', await text('#view') !== '', 'realloc');
await nav('#/ap');
await sleep(700);
check('重新核销后回到部分结清', (await rowsText()).some((r) => r.includes('部分结清')), JSON.stringify((await rowsText()).slice(0, 2)));
await shot('ap-realloc');

// ---------- 4. 草稿 → 编辑 → 确认 → 作废 ----------
await click('[data-act="new-doc"][data-dir="AP"]');
await until(`!!document.querySelector('#fAmount')`, 4000, '应付单弹窗2');
await selectByText('#fPartner', '实操供应商乙');
await fill('#fAmount', '66.1234');
await fill('#fRemark', '草稿四小数');
await click('#mDraft');
await sleep(1200);
let rows = await rowsText();
check('保存草稿成功', rows.some((r) => r.includes('草稿')), JSON.stringify(rows.slice(0, 2)));
await click('[data-act="edit-doc"]');
await until(`!!document.querySelector('#fAmount')`, 4000, '编辑弹窗');
const editAmt = await ev(`document.querySelector('#fAmount').value`);
check('编辑回填保留 4 位小数', editAmt === '66.1234', `got=${editAmt}`);
await fill('#fAmount', '88.88');
await click('#mOk');
await sleep(1200);
check('编辑草稿成功', (await rowsText()).some((r) => norm(r).includes('88.88')), 'edited');
await click('[data-act="confirm-doc"]');
await sleep(1000);
check('草稿确认成功', (await rowsText()).some((r) => r.includes('已确认')), 'confirmed');
await click('[data-act="void-doc"]');
await sleep(1200);
rows = await rowsText();
check('作废单据成功', rows.some((r) => r.includes('作废')), JSON.stringify(rows.slice(0, 2)));
await shot('ap-void');

// ---------- 5. 非法输入 ----------
await click('[data-act="new-doc"][data-dir="AP"]');
await until(`!!document.querySelector('#fAmount')`, 4000, '应付单弹窗3');
await selectByText('#fPartner', '实操供应商乙');
await fill('#fAmount', '0');
await click('#mOk');
await sleep(1000);
const zeroErr = await text('.toast');
check('金额 0 被拒绝并提示', /金额|不能|必须/.test(zeroErr), zeroErr);
await fill('#fAmount', '-100');
await click('#mOk');
await sleep(900);
const negErr = await text('.toast');
check('负数金额被拒绝', /金额|不能|负数/.test(negErr), negErr);
await fill('#fAmount', '999999999999');
await click('#mOk');
await sleep(900);
const hugeErr = await text('.toast');
check('超大金额被拒绝', /金额|范围|超出/.test(hugeErr), hugeErr);
if (await has('.modal')) await ev(`document.querySelector('.modal [data-close]')?.click()`);
await sleep(400);
await shot('invalid-input');

// ---------- 6. 银行流水导入 ----------
const bankCsv = '交易日期,摘要,对方户名,收入,支出,余额\n'
  + '2026-11-02,货款,实操供应商乙,1500.00,,1500.00\n'
  + '2026-11-03,服务费,,,320.00,1180.00\n';
const bankFile = path.join(ROOT, 'bank-import.csv');
fs.writeFileSync(bankFile, bankCsv, 'utf8');
await nav('#/data');
await sleep(1000);
await selectByText('#bankAcc', '实操付款户');
check('银行导入页存在文件选择框', await has('#bankFile'), 'bankFile');
await setFile('#bankFile', bankFile);
await sleep(1500);
const bankPreview = await text('#bankPreview');
check('银行流水预览显示解析结果', /1500|320|预览|笔/.test(bankPreview), bankPreview.slice(0, 200));
await click('[data-act="bank-commit"]');
await sleep(1800);
const bankDone = await text('#bankPreview').catch(() => '');
check('银行流水提交成功', /导入|成功|笔/.test(bankDone), bankDone.slice(0, 200));
await shot('bank-import');

// ---------- 7. 税局发票导入 ----------
// 销方必须是本公司名称（示例科技有限公司），否则方向无法判定会被拒绝（BIZ-13 的预期行为）
const taxCsv = '发票号码,开票日期,销方名称,购方名称,价税合计,税额,发票种类,发票状态\n'
  + 'MNTAX2026110101,2026-11-04,示例科技有限公司,实操供应商乙,2000.00,113.21,电子普通发票,正常\n';
const taxFile = path.join(ROOT, 'tax-import.csv');
fs.writeFileSync(taxFile, taxCsv, 'utf8');
await setFile('#taxFile', taxFile);
await sleep(1500);
const taxPreview = await text('#taxPreview');
check('税票预览显示解析结果', /2000|1|预览|张/.test(taxPreview), taxPreview.slice(0, 200));
await click('[data-act="tax-commit"]');
await sleep(1800);
const taxDone = await text('#taxPreview').catch(() => '');
check('税票提交成功', /导入|成功|张/.test(taxDone), taxDone.slice(0, 200));
await shot('tax-import');

// 校验发票确实存在（销方=本公司 → 销项，默认页签即可见）
const invExists = await ev(`fetch('/api/invoices?limit=20&type=OUTPUT').then(r=>r.json())
  .then(list=>Array.isArray(list) && list.some(x=>x.invoice_no==='MNTAX2026110101'))`);
check('导入的销项发票进入发票列表（接口）', invExists, 'invoice api');
await nav('#/invoice');
await sleep(1000);
check('发票页面可见导入的发票', (await text('#view')).includes('MNTAX2026110101'), 'invoice row');

// ---------- 8. 搜索 / 筛选 ----------
await nav('#/ar');
await sleep(1000);
await fill('#globalSearch', '星河');
await ev(`document.querySelector('#globalSearch').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}))`);
await sleep(1200);
const searched = await text('#view');
check('全局搜索筛选应收单', searched.includes('星河') || !searched.includes('云启数据服务'), 'search');
if (await has('[data-act="clear-q"]')) await click('[data-act="clear-q"]');
await nav('#/cash');
await sleep(900);
await click('[data-act="cash-filter"][data-v="UNALLOC"]');
await sleep(1000);
check('未核销筛选可用', (await count('#view tbody tr')) >= 1, 'unalloc filter');
await shot('filters');

// ---------- 9. CSV 导出 ----------
await nav('#/data');
await sleep(900);
await setSelect('#expFmt', 'csv');
await click('[data-act="export"][data-kind="TXN"]');
await sleep(1800);
const files = fs.readdirSync(path.join(ROOT, 'downloads'));
const csvFile = files.find((f) => f.endsWith('.csv'));
check('CSV 台账导出成功', !!csvFile, JSON.stringify(files.slice(-3)));
if (csvFile) {
  const content = fs.readFileSync(path.join(ROOT, 'downloads', csvFile));
  check('CSV 带 BOM 且含状态列', content[0] === 0xEF && content[1] === 0xBB
    && content.toString('utf8').includes('状态'), csvFile);
}
await shot('csv-export');

await logout();
check('本轮结束可正常登出', await has('#lgLogin'), 'logout');
summary();
process.exit(0);
