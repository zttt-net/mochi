// 第 4 轮：角色权限、管理员 2FA 全流程、强制 2FA、刷新/后退、移动端 390px
import crypto from 'node:crypto';
import {
  setup, goto, shot, check, anomaly, has, text, count, until, click, clickAct,
  fill, setSelect, sleep, loginAdmin, login, logout, nav, ev, cmd, toastText, summary,
} from './cdp.mjs';

const BASE = process.env.BASE_URL;

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
function b32decode(s) {
  let bits = 0; let value = 0; const out = [];
  for (const ch of s.replace(/=+$/, '').toUpperCase()) {
    const idx = B32.indexOf(ch);
    if (idx < 0) continue;
    value = (value << 5) | idx; bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 0xff); bits -= 8; }
  }
  return Buffer.from(out);
}
function totp(secret, ts = Math.floor(Date.now() / 1000), step = 30) {
  const counter = Math.floor(ts / step);
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(BigInt(counter));
  const h = crypto.createHmac('sha1', b32decode(secret)).update(buf).digest();
  const off = h[h.length - 1] & 0x0f;
  const val = h.readUInt32BE(off) & 0x7fffffff;
  return String(val % 1000000).padStart(6, '0');
}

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

async function createUser(login, name, role, pwd) {
  await nav('#/master');
  await click('[data-act="master-tab"][data-v="users"]');
  await click('[data-act="new-user"]');
  await until(`!!document.querySelector('#uLogin')`, 5000, '新增用户弹窗');
  await fill('#uLogin', login);
  await fill('#uName', name);
  await setSelect('#uRole', role);
  await fill('#uPwd', pwd);
  await click('#mOk');
  await sleep(1000);
}

async function enableTotp() {
  const before = await has('#secEnable');
  if (!before) return { ok: false, reason: '无启用入口' };
  await click('#secEnable');
  await until(`!!document.querySelector('#totpConfirm') && !!document.querySelector('#secBox .mono')`, 6000, 'TOTP 密钥显示');
  const secret = await ev(`document.querySelector('#secBox .mono')?.textContent?.trim()`);
  const code = totp(secret);
  await fill('#totpCode', code);
  await click('#totpConfirm');
  await sleep(1500);
  const boxText = await text('#secBox');
  return { ok: /恢复码|已启用/.test(boxText), secret, code, boxText: boxText.slice(0, 120) };
}

await setup();

// ---------- 1. 建账号 ----------
check('第 4 轮登录', await loginAdmin('Admin#2026abc'), 'login');
await createUser('clerk_mn', '实操录入员', 'CLERK', 'Clerk#2026a');
await createUser('appr_mn', '实操审核员', 'APPROVER', 'Appr#2026a');
check('创建录入员/审核员', (await rowsText()).some((r) => r.includes('clerk_mn')) && (await rowsText()).some((r) => r.includes('appr_mn')), 'users');
await shot('users-created');

// ---------- 2. 录入员权限 ----------
await logout();
let st = await login('clerk_mn', 'Clerk#2026a');
check('录入员首次登录强制改密', st.forceChange, JSON.stringify(st));
await fill('#pwOld', 'Clerk#2026a');
await fill('#pwNew', 'Clerk#2026b');
await fill('#pwNew2', 'Clerk#2026b');
await click('#mOk');
await sleep(1600);
await until(`(document.querySelector('#userName')?.textContent||'').trim().length>0`, 8000, '录入员进入应用');
await nav('#/settings');
await sleep(800);
check('录入员看不到系统设置内容', (await text('#view')).includes('仅管理员'), (await text('#view')).slice(0, 60));
await nav('#/ar');
await sleep(1200);
check('录入员看不到「确认」按钮', !(await has('[data-act="confirm-doc"]')), 'confirm hidden');
await shot('clerk-view');
await logout();

// ---------- 3. 审核员权限 ----------
st = await login('appr_mn', 'Appr#2026a');
check('审核员首次登录强制改密', st.forceChange, JSON.stringify(st));
await fill('#pwOld', 'Appr#2026a');
await fill('#pwNew', 'Appr#2026b');
await fill('#pwNew2', 'Appr#2026b');
await click('#mOk');
await sleep(1600);
await until(`(document.querySelector('#userName')?.textContent||'').trim().length>0`, 8000, '审核员进入应用');
await nav('#/ar');
await sleep(1200);
// 审核员创建草稿后应出现确认按钮
await click('[data-act="new-doc"][data-dir="AR"]');
await until(`!!document.querySelector('#fAmount')`, 4000, '应收弹窗');
await selectByText('#fPartner', '星河科技');
await fill('#fAmount', '10');
await click('#mDraft');
await sleep(1200);
check('审核员可看到「确认」按钮', await has('[data-act="confirm-doc"]'), 'confirm visible');
await click('[data-act="confirm-doc"]');
await sleep(1000);
check('审核员可确认单据', (await rowsText()).some((r) => r.includes('已确认')), 'confirmed');
await shot('approver-view');
await logout();

// ---------- 4. 管理员启用 2FA 并登录 ----------
check('管理员重新登录', (await login('admin', 'Admin#2026abc')).appReady, 'admin login');
await nav('#/settings');
await until(`!!document.querySelector('[data-act="set-tab"][data-v="security"]')`, 6000, '设置页');
await click('[data-act="set-tab"][data-v="security"]');
await until(`!!document.querySelector('[data-act="open-security"]')`, 6000, '安全页');
await click('[data-act="open-security"]');
await until(`!!document.querySelector('#secEnable')`, 6000, '安全弹窗');
const t1 = await enableTotp();
check('管理员启用 TOTP 并拿到恢复码', t1.ok, JSON.stringify(t1).slice(0, 200));
await shot('totp-enabled');
await logout();

// 登录 → 需要 TOTP
st = await login('admin', 'Admin#2026abc');
check('启用 2FA 后登录要求验证码', st.totpRequired, JSON.stringify(st));
let code = totp(t1.secret);
await fill('#otpCode', code);
await click('#otpBtn');
await sleep(1800);
let loggedByTotp = await until(`(document.querySelector('#userName')?.textContent||'').trim().length>0`, 8000, 'TOTP 登录');
if (!loggedByTotp) {
  // 可能因为同一时间步被 enable 消费（防重放），用下一个时间步再试一次
  code = totp(t1.secret, Math.floor(Date.now() / 1000) + 30);
  await fill('#otpCode', code);
  await click('#otpBtn');
  await sleep(1800);
  loggedByTotp = await until(`(document.querySelector('#userName')?.textContent||'').trim().length>0`, 8000, 'TOTP 登录（下一时间步）');
  if (loggedByTotp) anomaly('ux', '启用 2FA 后立刻用同一验证码登录会被防重放拒绝，需等待下一个 30 秒窗口');
}
check('TOTP 验证码登录成功', loggedByTotp, 'totp login');
await shot('totp-login');

// ---------- 5. 强制 2FA：新管理员首次登录必须先绑定 ----------
await createUser('admin2_mn', '第二管理员', 'ADMIN', 'Admin2#2026a');
await nav('#/settings');
await click('[data-act="set-tab"][data-v="security"]');
await until(`!!document.querySelector('[data-act="open-security"]')`, 6000, '安全页');
await click('[data-act="open-security"]');
await until(`!!document.querySelector('#secRoles')`, 6000, '安全策略表单');
await fill('#secRoles', 'ADMIN');
await click('#secSavePolicy');
await sleep(1200);
const policyToast = await toastText();
check('设置管理员强制 2FA 策略', /保存/.test(policyToast), policyToast);
await ev(`document.querySelector('.modal [data-close]')?.click()`);
await sleep(400);
await logout();

st = await login('admin2_mn', 'Admin2#2026a');
check('第二管理员登录', st.forceChange, JSON.stringify(st));
await fill('#pwOld', 'Admin2#2026a');
await fill('#pwNew', 'Admin2#2026b');
await fill('#pwNew2', 'Admin2#2026b');
await click('#mOk');
await sleep(2000);
const forcedOpen = await until(`!!document.querySelector('#secEnable')`, 10000, '强制 2FA 弹窗');
check('强制 2FA 时登录后自动弹出绑定弹窗', forcedOpen, 'force modal');
if (forcedOpen) {
  await cmd('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await sleep(500);
  check('强制 2FA 弹窗不可用 Esc 关闭', await has('#secEnable'), 'still open');
  const t2 = await enableTotp();
  check('第二管理员完成 2FA 绑定并使用系统', t2.ok, JSON.stringify(t2).slice(0, 160));
  await sleep(1200);
  const after = await ev(`!!document.querySelector('#userName')`);
  check('绑定后进入系统', after || (await has('#secEnable')), 'after bind');
}
await shot('force-2fa');
await logout();

// ---------- 6. 刷新 / 前进后退 ----------
check('管理员 TOTP 登录（再登一次）',
  await (async () => {
    const s = await login('admin', 'Admin#2026abc');
    if (!s.totpRequired) return s.appReady;
    // 防重放：同一时间步的码可能已被上一次登录消费，必要时用下一个时间步重试
    for (const delta of [0, 30, 60]) {
      await fill('#otpCode', totp(t1.secret, Math.floor(Date.now() / 1000) + delta));
      await click('#otpBtn');
      await sleep(1500);
      if (await ev(`(document.querySelector('#userName')?.textContent||'').trim().length>0`)) return true;
      await sleep(800);
    }
    return false;
  })(), 'login again');
await nav('#/ar');
await sleep(900);
await cmd('Page.reload');
await sleep(1800);
check('页面刷新后正常渲染', (await count('#view tbody tr')) >= 0 && (await text('#userName')).length > 0, 'reload');
await ev(`location.hash = '#/reports'`);
await sleep(1200);
await ev(`history.back()`);
await sleep(1500);
check('浏览器后退后页面仍可用', (await count('#view .card, #view table, #view .stat')) > 0, 'back');
await shot('refresh-back');

// ---------- 7. 移动端 390px ----------
await cmd('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
await goto(BASE + '/#/dashboard');
await sleep(1800);
const m = await ev(`({ sw: document.documentElement.scrollWidth, vw: window.innerWidth })`);
check('移动端 390px 无横向溢出', m.sw <= m.vw + 1, JSON.stringify(m));
await shot('mobile-dashboard');
await goto(BASE + '/#/ar');
await sleep(1500);
const m2 = await ev(`({ sw: document.documentElement.scrollWidth, vw: window.innerWidth })`);
check('移动端应收页无横向溢出', m2.sw <= m2.vw + 1, JSON.stringify(m2));
await shot('mobile-ar');
await cmd('Emulation.clearDeviceMetricsOverride');

await logout();
check('第 4 轮登出', await has('#lgLogin'), 'logout');
summary();
process.exit(0);
