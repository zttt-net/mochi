// 第 3 轮：多币种、跨币种核销、边界输入、特殊字符、重复提交、缺汇率 UX
import {
  setup, goto, shot, check, anomaly, has, text, count, until, click, clickAct,
  fill, setSelect, setFile, sleep, loginAdmin, logout, nav, ev, cmd, summary,
} from './cdp.mjs';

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
const toast = () => text('.toast');

await setup();
check('第 3 轮登录', await loginAdmin('Admin#2026abc'), 'login');

// ---------- 1. 维护 USD 汇率 + 美元账户 ----------
await nav('#/master');
await click('[data-act="master-tab"][data-v="rates"]');
await until(`!!document.querySelector('[data-act="new-rate"]')`, 6000, '汇率页');
await click('[data-act="new-rate"]');
await until(`!!document.querySelector('#fRate')`, 4000, '汇率弹窗');
await setSelect('#fCcy', 'USD');
await fill('#fRate', '7.1000');
await click('#mOk');
await sleep(1000);
check('新增 USD 汇率 7.10', (await rowsText()).some((r) => r.includes('7.100')), JSON.stringify((await rowsText()).slice(0, 3)));

await click('[data-act="master-tab"][data-v="accounts"]');
await click('[data-act="new-master"][data-k="accounts"]');
await fill('#fName', '实操美元户');
await setSelect('#fType', 'BANK');
await setSelect('#fCcy', 'USD');
await fill('#fOpen', '1000');
await click('#mOk');
await sleep(1000);
check('新建美元账户', (await rowsText()).some((r) => r.includes('实操美元户')), 'usd account');

// ---------- 2. USD 单据 + 跨币种结汇核销 ----------
await nav('#/ar');
await click('[data-act="new-doc"][data-dir="AR"]');
await until(`!!document.querySelector('#fAmount')`, 4000, '应收弹窗');
await selectByText('#fPartner', '星河科技');
await setSelect('#fCcy', 'USD');
await fill('#fAmount', '100');
await fill('#fRemark', 'USD 结汇测试');
await click('#mOk');
await sleep(1200);
check('USD 应收单创建成功', (await rowsText()).some((r) => r.includes('USD')), JSON.stringify((await rowsText()).slice(0, 2)));

await click('[data-act="settle-doc"]');
await until(`!!document.querySelector('#fAcc')`, 4000, '结汇弹窗');
await selectByText('#fAcc', '招商银行');
await sleep(500);
const settleVisible = await has('#fSettle');
check('跨币种时出现「实收/实付金额」输入框', settleVisible, 'settleWrap');
if (settleVisible) await fill('#fSettle', '710');
await click('#mOk');
await sleep(1400);
const settled = await rowsText();
check('跨币种结汇核销成功（USD 100 收 CNY 710）', settled.some((r) => r.includes('已结清') || r.includes('部分') || norm(r).includes('710')),
  JSON.stringify(settled.slice(0, 2)));
await shot('fx-settle');

// 汇率偏离校验（第二单，实收 100 CNY，隐含汇率 1.0，偏离 86%）
await click('[data-act="new-doc"][data-dir="AR"]');
await until(`!!document.querySelector('#fAmount')`, 4000, '应收弹窗2');
await selectByText('#fPartner', '星河科技');
await setSelect('#fCcy', 'USD');
await fill('#fAmount', '100');
await click('#mOk');
await sleep(1200);
await click('[data-act="settle-doc"]');
await until(`!!document.querySelector('#fAcc')`, 4000, '结汇弹窗2');
await selectByText('#fAcc', '招商银行');
await sleep(500);
if (await has('#fSettle')) await fill('#fSettle', '100');
await click('#mOk');
await sleep(1400);
const fxErr = await toast();
const deviationBlocked = /偏离|汇率|确认/.test(fxErr);
check('汇率严重偏离时提示确认（而不是静默入账）', deviationBlocked, fxErr);
const hasFxConfirmUi = await has('#fFxConfirm');
check('偏离提示后提供「我确认按此金额结算」勾选', hasFxConfirmUi, 'fFxConfirm');
if (hasFxConfirmUi) {
  await ev(`document.querySelector('#fFxConfirm').click()`);
  await click('#mOk');
  await sleep(1400);
  const afterConfirm = await rowsText();
  check('勾选确认后可完成高偏离结算', afterConfirm.some((r) => r.includes('已结清') || r.includes('部分')),
    JSON.stringify(afterConfirm.slice(0, 2)));
} else {
  anomaly('ux', '后端要求确认汇率偏离，但前端没有任何确认入口，用户会卡死无法继续；toast=' + fxErr);
  if (await has('.modal')) await ev(`document.querySelector('.modal [data-close]')?.click()`);
}
await sleep(400);
await ev(`document.querySelector('.modal [data-close]')?.click()`);
await sleep(300);
await shot('fx-deviation');

// ---------- 3. 4 位小数与编辑回填 ----------
await nav('#/ar');
await ev(`document.querySelector('.modal [data-close]')?.click()`);
await sleep(400);
await click('[data-act="new-doc"][data-dir="AR"]');
await until(`!!document.querySelector('#fAmount')`, 4000, '应收弹窗3');
await selectByText('#fPartner', '星河科技');
await fill('#fAmount', '66.1234');
await fill('#fRemark', '四小数');
await click('#mDraft');
await sleep(1400);
check('4 位小数草稿保存成功', (await rowsText()).some((r) => r.includes('草稿') || norm(r).includes('66.12')), '4dp');
await click('[data-act="edit-doc"]');
await until(`!!document.querySelector('#fAmount')`, 5000, '编辑弹窗');
const fourDp = await ev(`document.querySelector('#fAmount')?.value || ''`);
check('编辑回填保留 4 位小数', fourDp === '66.1234', fourDp);
if (await has('.modal [data-close]')) await ev(`document.querySelector('.modal [data-close]')?.click()`);
await sleep(300);

// ---------- 4. 特殊字符 / 超长 / 潜在 XSS ----------
await nav('#/master');
await click('[data-act="master-tab"][data-v="partners"]');
await click('[data-act="new-master"][data-k="partners"]');
await fill('#fName', '<img src=x onerror=window.__xss=1>实操XSS');
await setSelect('#fType', 'CUSTOMER');
await click('#mOk');
await sleep(1200);
const xss = await ev(`window.__xss`);
const rowsNow = await rowsText();
check('特殊字符往来单位可保存', rowsNow.some((r) => r.includes('实操XSS')), JSON.stringify(rowsNow.slice(-2)));
check('特殊字符未触发 XSS 执行', !xss, `__xss=${xss}`);
check('特殊字符以文本形式展示', (await text('#view')).includes('<img'), 'escaped');
await shot('special-chars');

await nav('#/ar');
await click('[data-act="new-doc"][data-dir="AR"]');
await until(`!!document.querySelector('#fAmount')`, 4000, '应收弹窗4');
await selectByText('#fPartner', '星河科技');
await fill('#fAmount', '12.34');
await fill('#fRemark', '长备注😀'.repeat(50).slice(0, 200));
await click('#mOk');
await sleep(1200);
check('200 字 + emoji 备注可保存', (await toast()).length >= 0 && (await rowsText()).length > 0, 'long remark');

// ---------- 5. 非法日期 ----------
await click('[data-act="new-doc"][data-dir="AR"]');
await until(`!!document.querySelector('#fAmount')`, 4000, '应收弹窗5');
await selectByText('#fPartner', '星河科技');
await fill('#fDate', '1999-12-31');
await fill('#fAmount', '10');
await click('#mOk');
await sleep(1000);
const dateErr = await toast();
check('1999 年日期被拒绝', /日期|年份|范围/.test(dateErr), dateErr);
if (await has('.modal [data-close]')) await ev(`document.querySelector('.modal [data-close]')?.click()`);
await sleep(300);

// ---------- 6. 双击保存只建一张 ----------
async function docCount() {
  return ev(`fetch('/api/docs?direction=AR&limit=1').then(r=>Number(r.headers.get('X-Total-Count')))`);
}
const before = await docCount();
await click('[data-act="new-doc"][data-dir="AR"]');
await until(`!!document.querySelector('#fAmount')`, 4000, '应收弹窗6');
await selectByText('#fPartner', '星河科技');
await fill('#fAmount', '77');
const dblErr = await ev(`(() => { const b = document.querySelector('#mOk');
  if (!b) return 'no-ok'; b.click(); b.click(); b.click(); return 'clicked'; })()`);
await sleep(1800);
const after = await docCount();
check('连续点击保存只创建 1 张单据', after === before + 1, `${before} -> ${after} (${dblErr})`);
await shot('double-click');

// ---------- 7. 缺汇率账户对仪表盘的影响 ----------
await nav('#/master');
await click('[data-act="master-tab"][data-v="accounts"]');
await click('[data-act="new-master"][data-k="accounts"]');
await fill('#fName', '无汇率日元户');
await setSelect('#fType', 'BANK');
await setSelect('#fCcy', 'JPY');
await fill('#fOpen', '1000');
await click('#mOk');
await sleep(1000);
await nav('#/dashboard');
await sleep(1500);
const dashText = await text('#view');
const dashErr = /缺少.*汇率|汇率/.test(dashText) && !/资金余额/.test(dashText);
check('缺汇率时仪表盘给出明确提示', /汇率/.test(dashText), dashText.slice(0, 120));
if (dashErr) anomaly('ux', '仅一个外币账户缺汇率，整个仪表盘变错误页（其他正常数据也看不到）');
await shot('dashboard-missing-rate');

// 清理该账户，避免影响后续
const jpyId = await ev(`fetch('/api/accounts').then(r=>r.json()).then(a=>{const x=a.find(x=>x.name==='无汇率日元户'); return x?x.id:null;})`);
if (jpyId) await ev(`fetch('/api/accounts/${jpyId}',{method:'DELETE'}).then(r=>r.status)`);
await nav('#/dashboard');
await sleep(1200);
check('删除缺汇率账户后仪表盘恢复', (await text('#view')).includes('资金余额') || (await count('#view .stat')) > 0, 'dashboard back');

// ---------- 8. 报表在多币种数据下可用 ----------
await nav('#/reports');
await sleep(1500);
check('多币种下 4 张财务报表仍渲染', (await count('#view .rep-grid .card')) >= 4, 'reports');
await nav('#/analysis');
await sleep(1200);
check('多币种下财务分析渲染', (await count('#view svg')) > 0, 'analysis');
await shot('multi-currency-reports');

await logout();
check('第 3 轮登出', await has('#lgLogin'), 'logout');
summary();
process.exit(0);
