/* BooksLite 前端 · 无框架实现 */
'use strict';
// 依赖 core.js 提供的：$ / $$ / esc / num / money / todayStr / api / apiList /
// pagerHtml / toast / modal / closeModal

const S = {
  boot: null,
  me: null,
  route: 'dashboard',
  q: '',
  globalQ: '',
  limit: 100,
  page: { docs: 1, cash: 1, inv: 1, master: 1 },
  cashQ: '',
  cashAccount: '',
  cashMin: '',
  cashMax: '',
  docsFilter: 'all',
  cashFilter: 'all',
  invFilter: 'OUTPUT',
  masterTab: 'partners',
  masterQ: '',
  rateFilter: '',
  agingDir: 'AR',
  groupFilter: '',
  oplogAction: '',
  repTab: 'reports',
  repRange: 'month',
  repFrom: null,
  repTo: null,
};

/* ---------------- 视图竞态 / 全局认证拦截 ---------------- */
let viewSeq = 0;          // 视图代次：只接受最新一次 refresh 的结果
let viewCtl = null;       // 当前视图请求的 AbortController
function forceLogin(msg) {
  if ($('#loginMask') && !S.boot) return;
  if (viewCtl) { try { viewCtl.abort(); } catch { /* ignore */ } }
  closeModal();
  S.boot = null; S.me = null;
  const v = $('#view'); if (v) v.innerHTML = '';
  showLogin(msg);
}
window.__onUnauthorized = () => { if (!S.boot && !S.me) return; forceLogin('登录已过期，请重新登录'); };
window.__onAuthGate = (err) => {
  if (!S.boot) return;
  if ($('#modalRoot .modal')) return;          // 已有弹窗时不叠加
  if (err && err.code === 'TOTP_REQUIRED') return securityModal(true);
  if (err && err.code === 'PASSWORD_CHANGE_REQUIRED') return passwordModal(true);
};

const RANK = { CLERK: 1, APPROVER: 2, ADMIN: 3 };
function can(role) { return (RANK[S.me && S.me.role] || 0) >= RANK[role]; }

const DOC_STATUS = {
  DRAFT: ['草稿', 't-gray'], CONFIRMED: ['已确认', 't-blue'],
  PARTIAL_SETTLED: ['部分结清', 't-amber'], SETTLED: ['已结清', 't-green'],
  CLOSED: ['已关闭', 't-gray'], VOID: ['已作废', 't-gray'],
};
const INV_STATUS = { NONE: ['未开票', 't-gray'], PARTIAL: ['部分开票', 't-amber'], FULL: ['已开票', 't-green'] };
const TXN_TYPE = { RECEIPT: '收款', PAYMENT: '付款', TRANSFER: '转账', OTHER: '其他收支', REFUND: '退款' };
const PTYPE = { CUSTOMER: '客户', SUPPLIER: '供应商', BOTH: '客户+供应商', EMPLOYEE: '员工' };

/* ---------------- 本地偏好：常用分类 / 常用币种 / 最近使用 ----------------
 * 轻量存在 localStorage：每个用户每台设备自己的习惯，不落库、不影响账务数据。
 * 用户随时可以 ★ 勾选/取消；新建分类不受"常用"限制（全部类别仍然可选）。 */
const PREF = {
  get(k, def) {
    try { const v = localStorage.getItem('bl.' + k); return v ? JSON.parse(v) : def; }
    catch { return def; }
  },
  set(k, v) { try { localStorage.setItem('bl.' + k, JSON.stringify(v)); } catch { /* ignore */ } },
};
const favCats = () => PREF.get('favCats', []).map(Number);
const favCcies = () => PREF.get('favCcies', ['CNY', 'USD']);
const isFavCat = (id) => favCats().includes(Number(id));
const isFavCcy = (code) => favCcies().includes(code);
function toggleFavCat(id) {
  const a = favCats(); const i = a.indexOf(Number(id));
  if (i >= 0) a.splice(i, 1); else a.push(Number(id));
  PREF.set('favCats', a); return a;
}
function toggleFavCcy(code) {
  const a = favCcies(); const i = a.indexOf(code);
  if (i >= 0) a.splice(i, 1); else a.push(code);
  PREF.set('favCcies', a); return a;
}
const remember = (k, v) => PREF.set('last.' + k, v);
const lastOf = (k, d) => PREF.get('last.' + k, d);

/** 常用在前、其余按原顺序 */
function favFirst(list, isFav, keyOf = (x) => x) {
  return [...list].sort((a, b) => (isFav(keyOf(b)) ? 1 : 0) - (isFav(keyOf(a)) ? 1 : 0));
}

/** 常用分类 chips（最多 12 个，★ 置顶）；全部类别仍在下拉里可选。
 *  v3.6：同名不同方向的类别必须都保留（按 id），标签带方向后缀。 */
function catsFor(dir) {
  return S.boot.categories.filter((c) => c.is_active !== 0
    && (!dir || c.direction === dir || c.direction === 'BOTH'));
}
function catLabel(c, list) {
  const same = (list || []).filter((x) => x.name === c.name);
  if (same.length < 2) return c.name;
  return c.name + (c.direction === 'IN' ? '（收）' : c.direction === 'OUT' ? '（支）' : '（通用）');
}
function categoryChipsHtml(list, sel) {
  const favs = favCats();
  const ordered = [...list].sort((a, b) => (favs.includes(b.id) ? 1 : 0) - (favs.includes(a.id) ? 1 : 0)
    || a.id - b.id).slice(0, 12);
  return `<div class="chips" id="catChips">${ordered.map((c) => `
    <button type="button" class="chip ${String(c.id) === String(sel) ? 'on' : ''}"
      data-chip-cat="${c.id}">${favs.includes(c.id) ? '<i class="chip-fav">★</i>' : ''}${esc(catLabel(c, list))}</button>`).join('')}
    <button type="button" class="chip chip-new" data-new-cat>＋ 新建</button></div>`;
}
function catFieldHtml(sel, dir) {
  const list = catsFor(dir);
  return `<div id="catFieldWrap" data-dir="${dir || 'BOTH'}">
    ${categoryChipsHtml(list, sel)}
    <div class="cat-new" id="catNew" hidden>
      <input id="newCatName" placeholder="新类别名称，如：软件订阅" maxlength="20">
      <select id="newCatDir">
        <option value="IN" ${dir === 'IN' ? 'selected' : ''}>收入</option>
        <option value="OUT" ${dir === 'OUT' ? 'selected' : ''}>支出</option>
        <option value="BOTH" ${!dir || dir === 'BOTH' ? 'selected' : ''}>通用</option>
      </select>
      <button type="button" class="btn sm primary" data-new-cat-ok>添加</button>
      <button type="button" class="btn sm" data-new-cat-cancel>取消</button>
    </div>
    <select id="fCat" class="cat-select" aria-label="全部收支类别">${optCategories(sel, dir)}</select>
  </div>`;
}
function wireCatField(dir) {
  const wrap = $('#catFieldWrap');
  if (!wrap) return;
  const pick = (id) => {
    $('#fCat').value = id;
    $$('#catChips .chip[data-chip-cat]').forEach((x) => x.classList.toggle('on', x.dataset.chipCat === String(id)));
    remember('cat.' + (dir || 'BOTH'), Number(id));
  };
  $$('#catChips .chip[data-chip-cat]').forEach((b) => {
    b.onclick = () => pick(b.dataset.chipCat);
  });
  const toggleNew = (show) => { const box = $('#catNew'); if (box) { box.hidden = !show; if (show) $('#newCatName').focus(); } };
  const nb = $('#catChips .chip-new');
  if (nb) nb.onclick = () => toggleNew(true);
  const cancel = $('[data-new-cat-cancel]');
  if (cancel) cancel.onclick = () => toggleNew(false);
  const ok = $('[data-new-cat-ok]');
  if (ok) ok.onclick = async () => {
    const name = ($('#newCatName').value || '').trim();
    if (!name) return toast('请输入类别名称', true);
    ok.disabled = true;
    try {
      await api('/categories', 'POST', { name, direction: $('#newCatDir').value });
      await loadBoot();
      const sel = $('#fCat') ? $('#fCat').value : '';
      wrap.outerHTML = catFieldHtml(sel, dir);
      wireCatField(dir);
      toast('类别已添加');
    } catch (e) {
      ok.disabled = false;
      toast(e.message, true);
    }
  };
  const sel = $('#fCat');
  if (sel) sel.onchange = () => remember('cat.' + (dir || 'BOTH'), Number(sel.value) || '');
}

/* ---------------- 认证 ---------------- */
function loginShell(inner, msg) {
  const old = $('#loginMask');
  if (old) old.remove();
  const el = document.createElement('div');
  el.className = 'login-mask';
  el.id = 'loginMask';
  el.innerHTML = `
    <div class="login-card">
      <div class="brand2"><div class="logo">B</div><b>BooksLite</b></div>
      <h2>登录</h2>
      <p>内部记账系统 · 请使用分配的账号登录</p>
      <div class="login-err" id="loginErr">${esc(msg || '')}</div>
      <div id="loginBody">${inner}</div>
    </div>`;
  document.body.appendChild(el);
  const err = $('#loginErr');
  if (msg) err.style.display = 'block';
  return el;
}

function showLogin(msg) {
  const el = loginShell(`
    <div class="field" id="lgLedgerWrap" style="display:none"><label>账套</label>
      <select id="lgLedger"></select></div>
    <div class="field"><label>登录名</label><input id="lgLogin" autocomplete="username"></div>
    <div class="field"><label>密码</label>
      <input id="lgPwd" type="password" autocomplete="current-password"></div>
    <button class="btn primary" id="lgBtn">登录</button>
    <div style="text-align:right;margin-top:8px">
      <button type="button" id="lgForgot" class="muted small linkish">忘记密码？</button></div>`, msg);
  const err = $('#loginErr');
  api('/ledgers').then((r) => {
    if (!r || r.single || !r.items || r.items.length <= 1) return;
    const sel = $('#lgLedger');
    const label = (x) => (x.name ? `${x.name}（${x.code}）` : x.code);
    sel.innerHTML = r.items.map((x) => `<option value="${esc(x.code)}"
      ${x.code === r.current ? 'selected' : ''}>${esc(label(x))}</option>`).join('');
    $('#lgLedgerWrap').style.display = '';
  }).catch(() => { /* 单账套或旧版本后端，忽略 */ });
  const submit = async () => {
    const btn = $('#lgBtn');
    btn.disabled = true;
    try {
      const sel = $('#lgLedger');
      if (sel && $('#lgLedgerWrap').style.display !== 'none') {
        // 先把账套写进 cookie，登录才会落到对应的库
        await api('/ledgers/select', 'POST', { code: sel.value });
      }
      const r = await api('/auth/login', 'POST',
        { login: $('#lgLogin').value.trim(), password: $('#lgPwd').value });
      if (r && r.totp_required) return showTotp(el, r.challenge);
      location.reload();
    } catch (e) {
      err.textContent = e.message;
      err.style.display = 'block';
      btn.disabled = false;
    }
  };
  $('#lgBtn').onclick = submit;
  $('#lgPwd').addEventListener('keydown', (e) => { if (e.key === 'Enter') submit(); });
  $('#lgForgot').onclick = () => showForgot(el);
  setTimeout(() => $('#lgLogin').focus(), 50);
}

function showTotp(el, challenge) {
  const err = $('#loginErr');
  err.style.display = 'none';
  $('#loginBody').innerHTML = `
    <p class="hint">请输入身份验证器中的 6 位验证码；验证器丢失时可输入一个恢复码。</p>
    <div class="field"><label>验证码 / 恢复码</label>
      <input id="otpCode" autocomplete="one-time-code" inputmode="numeric"></div>
    <button class="btn primary" id="otpBtn">验证</button>
    <div style="text-align:right;margin-top:8px">
      <button type="button" id="otpBack" class="muted small linkish">返回登录</button></div>`;
  const submit = async () => {
    const btn = $('#otpBtn'); btn.disabled = true;
    try {
      await api('/auth/login/totp', 'POST',
        { challenge, code: $('#otpCode').value.trim() });
      location.reload();
    } catch (e) {
      err.textContent = e.message; err.style.display = 'block'; btn.disabled = false;
    }
  };
  $('#otpBtn').onclick = submit;
  $('#otpCode').addEventListener('keydown', (e) => { if (e.key === 'Enter') submit(); });
  $('#otpBack').onclick = () => showLogin();
  setTimeout(() => $('#otpCode').focus(), 50);
}

function showForgot(el) {
  const err = $('#loginErr');
  err.style.display = 'none';
  $('#loginBody').innerHTML = `
    <p class="hint">输入登录名，系统会向该账号绑定的邮箱发送重置链接。未配置邮箱请联系管理员。</p>
    <div class="field"><label>登录名</label><input id="fgLogin" autocomplete="username"></div>
    <button class="btn primary" id="fgBtn">发送重置邮件</button>
    <div style="text-align:right;margin-top:8px">
      <button type="button" id="fgBack" class="muted small linkish">返回登录</button></div>`;
  const submit = async () => {
    const btn = $('#fgBtn'); btn.disabled = true;
    try {
      const r = await api('/auth/forgot', 'POST', { login: $('#fgLogin').value.trim() });
      $('#loginBody').innerHTML = `<p class="hint">${esc(r.message || '如果账号存在，重置邮件已发送')}</p>
        <button class="btn primary" id="fgBack2">返回登录</button>`;
      $('#fgBack2').onclick = () => showLogin();
    } catch (e) {
      err.textContent = e.message; err.style.display = 'block'; btn.disabled = false;
    }
  };
  $('#fgBtn').onclick = submit;
  $('#fgLogin').addEventListener('keydown', (e) => { if (e.key === 'Enter') submit(); });
  $('#fgBack').onclick = () => showLogin();
  setTimeout(() => $('#fgLogin').focus(), 50);
}

function showResetPage(token) {
  const el = loginShell(`
    <p class="hint">请设置新密码（至少 8 位，含字母和数字）。</p>
    <div class="field"><label>新密码</label><input id="rsPwd" type="password"></div>
    <div class="field"><label>确认新密码</label><input id="rsPwd2" type="password"></div>
    <button class="btn primary" id="rsBtn">确认重置</button>
    <div style="text-align:right;margin-top:8px">
      <button type="button" id="rsBack" class="muted small linkish">返回登录</button></div>`, '');
  el.querySelector('.login-card h2').textContent = '重置密码';
  el.querySelector('.login-card p').textContent = '通过邮件链接重置 BooksLite 密码';
  const err = $('#loginErr');
  const submit = async () => {
    if ($('#rsPwd').value !== $('#rsPwd2').value) {
      err.textContent = '两次输入的新密码不一致'; err.style.display = 'block'; return;
    }
    const btn = $('#rsBtn'); btn.disabled = true;
    try {
      await api('/auth/reset', 'POST', { token, new_password: $('#rsPwd').value });
      history.replaceState(null, '', location.pathname);
      showLogin('密码已重置，请使用新密码登录');
    } catch (e) {
      err.textContent = e.message; err.style.display = 'block'; btn.disabled = false;
    }
  };
  $('#rsBtn').onclick = submit;
  $('#rsPwd2').addEventListener('keydown', (e) => { if (e.key === 'Enter') submit(); });
  $('#rsBack').onclick = () => {
    history.replaceState(null, '', location.pathname); showLogin();
  };
  setTimeout(() => $('#rsPwd').focus(), 50);
}

function passwordModal(force) {
  modal({
    title: force ? '首次登录，请修改初始密码' : '修改密码',
    dismissible: !force,
    body: `<div class="form">
      <div class="field full"><label>原密码</label><input type="password" id="pwOld"></div>
      <div class="field full"><label>新密码（至少 8 位，含字母和数字）</label>
        <input type="password" id="pwNew"></div>
      <div class="field full"><label>确认新密码</label><input type="password" id="pwNew2"></div>
    </div>`,
    okText: '确认修改',
    foot: force ? '<button class="btn primary" id="mOk">确认修改</button>'
      : `<button class="btn" data-close>取消</button><button class="btn primary" id="mOk">确认修改</button>`,
    onOk: async () => {
      if ($('#pwNew').value !== $('#pwNew2').value) throw new Error('两次输入的新密码不一致');
      await api('/auth/password', 'POST',
        { old_password: $('#pwOld').value, new_password: $('#pwNew').value });
      toast('密码已修改');
      setTimeout(() => location.reload(), 600);
    },
  });
}

async function securityModal(force = false) {
  let me = null;
  try { me = await api('/auth/me'); } catch (e) { toast(e.message, true); return; }
  // 强制 2FA 阶段后端只放行白名单接口，policy 拉取失败不能阻止弹窗渲染（否则管理员被锁在 UI 外）
  let policy = null;
  if (me.role === 'ADMIN') {
    try { policy = await api('/settings/security'); } catch (e) { policy = null; }
  }
  const body = me.totp_enabled ? `
    <div class="hint">双因素认证已启用。恢复码可在验证器丢失时登录。</div>
    <div style="margin-top:14px;display:flex;gap:8px;flex-wrap:wrap">
      <button class="btn" id="secRecovery">重新生成恢复码</button>
      <button class="btn danger" id="secDisable">关闭双因素</button>
    </div>` : `
    <div class="hint">启用后，登录时需要输入身份验证器中的 6 位验证码。建议管理员和审核员启用。</div>
    ${me.email ? `<div class="hint">找回邮箱：${esc(me.email)}</div>`
    : '<div class="hint">尚未配置邮箱，密码找回需联系管理员。</div>'}
    <div style="margin-top:14px"><button class="btn primary" id="secEnable">启用双因素</button></div>`;
  const adminBox = policy ? `
    <div style="margin-top:18px;border-top:1px solid var(--line);padding-top:14px">
      <h3 style="font-size:13px;margin:0 0 8px">安全策略（管理员）</h3>
      <div class="form">
        <div class="field"><label>强制 2FA 角色</label>
          <input id="secRoles" value="${esc(policy.require_2fa_roles || '')}"
            placeholder="ADMIN,APPROVER（留空不强制）"></div>
      <div class="field"><label>重置链接基址</label>
          <input id="secBase" value="${esc(policy.public_base_url || '')}"
            placeholder="https://books.example.com"></div>
      </div>
      <button class="btn" id="secSavePolicy">保存安全策略</button>
      <div class="hint" style="margin-top:6px">外网暴露前建议填 ADMIN,APPROVER，并配置 HTTPS 基址。</div>
    </div>` : '';
  modal({
    title: '安全设置',
    body: `<div id="secBox">${body}</div>${adminBox}`,
    foot: force ? '<span class="hint">完成启用后才能继续使用系统</span>'
      : '<button class="btn" data-close>关闭</button>',
    wide: true,
    dismissible: !force,
  });
  if (me.totp_enabled) {
    const rec = $('#secRecovery'), dis = $('#secDisable');
    if (rec) rec.onclick = () => totpRecoveryModal();
    if (dis) dis.onclick = () => totpDisableModal();
  } else {
    const en = $('#secEnable');
    if (en) en.onclick = () => totpEnableFlow();
  }
  const savePolicy = $('#secSavePolicy');
  if (policy && savePolicy) {
    savePolicy.onclick = async () => {
      try {
        await api('/settings/security', 'PUT', {
          require_2fa_roles: $('#secRoles').value.trim(),
          public_base_url: $('#secBase').value.trim(),
        });
        toast('安全策略已保存');
        await loadBoot();
      } catch (e) { toast(e.message, true); }
    };
  }
}

async function totpEnableFlow() {
  try {
    const r = await api('/auth/totp/setup', 'POST', {});
    $('#secBox').innerHTML = `
      <div class="hint">1. 在身份验证器中手动添加以下密钥（Google Authenticator / 1Password / 微软 Authenticator）：</div>
      <div class="mono" style="font-size:16px;letter-spacing:2px;padding:10px;background:var(--panel2);border-radius:8px;margin:8px 0;word-break:break-all">${esc(r.secret)}</div>
      <div class="hint">或使用 otpauth URI：</div>
      <div class="mono small" style="word-break:break-all;background:var(--panel2);padding:8px;border-radius:8px;margin:6px 0">${esc(r.uri)}</div>
      <div style="margin:8px 0"><a class="btn" href="${esc(r.uri)}">在验证器 App 中打开</a></div>
      <div class="field" style="margin-top:12px"><label>输入验证器当前 6 位验证码</label>
        <input id="totpCode" inputmode="numeric" autocomplete="one-time-code"></div>
      <button class="btn primary" id="totpConfirm">确认启用</button>`;
    $('#totpConfirm').onclick = async () => {
      try {
        const res = await api('/auth/totp/enable', 'POST',
          { code: $('#totpCode').value.trim() });
        $('#secBox').innerHTML = `
          <div class="hint">已启用。请立即保存以下恢复码（只显示一次，每个只能用一次）：</div>
          <pre class="mono" style="background:var(--panel2);padding:12px;border-radius:10px;line-height:1.8">${esc(res.recovery_codes.join('\n'))}</pre>
          <div class="hint">建议打印或存入密码管理器。</div>
          <div style="margin-top:12px"><button class="btn primary" id="totpDone">我已保存，继续使用</button></div>`;
        toast('双因素认证已启用');
        const done = $('#totpDone');
        if (done) done.onclick = () => { closeModal(); location.reload(); };
        await loadBoot();
      } catch (e) { toast(e.message, true); }
    };
    setTimeout(() => $('#totpCode')?.focus(), 50);
  } catch (e) { toast(e.message, true); }
}

function totpRecoveryModal() {
  modal({
    title: '重新生成恢复码',
    body: `<div class="form"><div class="field full">
      <label>当前密码</label><input id="recPwd" type="password">
      <div class="hint">生成后旧恢复码全部失效</div></div></div>`,
    okText: '生成',
    onOk: async () => {
      const r = await api('/auth/totp/recovery', 'POST', { password: $('#recPwd').value });
      setTimeout(() => {
        modal({
          title: '新的恢复码',
          body: `<div class="hint">请立即保存，只显示一次：</div>
            <pre class="mono" style="background:var(--panel2);padding:12px;border-radius:10px;line-height:1.8">${esc(r.recovery_codes.join('\n'))}</pre>`,
          foot: '<button class="btn" data-close>我已保存</button>',
        });
      }, 100);
    },
  });
}

function totpDisableModal() {
  modal({
    title: '关闭双因素认证',
    body: `<div class="form">
      <div class="field full"><label>当前密码</label><input id="disPwd" type="password"></div>
      <div class="field full"><label>验证码 / 恢复码</label><input id="disCode"></div>
    </div>`,
    okText: '确认关闭',
    onOk: async () => {
      await api('/auth/totp/disable', 'POST',
        { password: $('#disPwd').value, code: $('#disCode').value.trim() });
      toast('已关闭双因素认证');
      await loadBoot();
    },
  });
}

async function logout() {
  try { await api('/auth/logout', 'POST'); } catch (e) { /* ignore */ }
  location.reload();
}

function paintUser() {
  if (!S.me) return;
  $('#userChip').style.display = 'flex';
  $('#userName').textContent = S.me.name;
  $('#userRole').textContent = S.me.role_name;
  $('#userDot').textContent = S.me.name.slice(0, 1);
  const ns = $('#navSettings');
  if (ns) ns.style.display = can('ADMIN') ? '' : 'none';
}

function optCurrencies(sel) {
  const list = favFirst(S.boot.currencies, (c) => isFavCcy(c.code));
  return list.map((c) =>
    `<option value="${c.code}" ${c.code === sel ? 'selected' : ''}>${isFavCcy(c.code) ? '★ ' : ''}${c.code} · ${esc(c.name)}</option>`).join('');
}
function optPartners(sel, types) {
  return S.boot.partners.filter((p) => !types || types.includes(p.partner_type))
    .map((p) => `<option value="${p.id}" ${p.id == sel ? 'selected' : ''}>${esc(p.name)}</option>`).join('');
}
function optAccounts(sel, ccy) {
  return S.boot.accounts.map((a) =>
    `<option value="${a.id}" data-ccy="${a.currency_code}" ${a.id == sel ? 'selected' : ''}>
      ${esc(a.name)} (${a.currency_code})</option>`).join('');
}
function optCategories(sel, dir) {
  const list = favFirst(catsFor(dir), (c) => isFavCat(c.id));
  return list.map((c) => `<option value="${c.id}" ${c.id == sel ? 'selected' : ''}>${isFavCat(c.id) ? '★ ' : ''}${esc(catLabel(c, list))}</option>`).join('');
}
/** 参考汇率下拉：该币种最近 8 条历史汇率，选中即填入汇率输入框 */
function ratePickOptions(ccy, date) {
  if (!ccy || ccy === S.boot.config.base_currency) return '';
  const rows = (S.boot.rates || []).filter((r) => r.currency_code === ccy
    && (!date || r.rate_date <= date))
    .sort((a, b) => (a.rate_date < b.rate_date ? 1 : -1)).slice(0, 8);
  return rows.map((r) => `<option value="${r.rate}">${esc(r.rate_date)} · ${esc(r.rate)}</option>`).join('');
}
function latestRate(ccy, date) {
  if (ccy === S.boot.config.base_currency) return '1';
  const rows = S.boot.rates.filter((r) => r.currency_code === ccy && (!date || r.rate_date <= date))
    .sort((a, b) => a.rate_date < b.rate_date ? 1 : -1);
  return rows.length ? rows[0].rate : '1';
}

/* ---------------- 首页 ---------------- */
async function viewDashboard() {
  const [sum, flow] = await Promise.all([
    api('/reports/summary'), api('/reports/cashflow?months=12')]);
  const sym = sum.base.symbol;
  const docs = await api('/docs?pending=1');
  const overdue = (await api('/docs?open=1')).filter((d) => d.overdue).slice(0, 6);

  const net = Number(sum.month.net);
  const lastIn = flow.data.length ? Number(flow.data[flow.data.length - 1].inflow) : 0;
  const prevIn = flow.data.length > 1 ? Number(flow.data[flow.data.length - 2].inflow) : 0;
  const diff = lastIn - prevIn;
  const hasPrev = flow.data.length > 1;
  const pct = prevIn > 0 ? Math.abs(diff / prevIn * 100).toFixed(1) : null;

  const asset = Number(sum.ar.total);
  const liability = Number(sum.ap.total);
  const base = asset + liability || 1;
  const assetPct = Math.max(6, Math.min(94, asset / base * 100));

  const warnBar = (sum.warnings && sum.warnings.length)
    ? `<div class="card" style="border-color:#f3d38a;background:#fffaf0;margin-bottom:14px">
         <div style="display:flex;gap:8px;align-items:flex-start">
           <span style="font-size:16px">⚠️</span>
           <div class="small" style="line-height:1.7">
             ${sum.warnings.map((w) => esc(w)).join('<br>')}
           </div></div></div>`
    : '';
  $('#view').innerHTML = warnBar + `
    <div class="page-head">
      <div><h1>你好，${esc(S.boot.config.operator)} 👋</h1>
        <p>${esc(S.boot.config.company_name || '未设置公司名称')} · 数据截至 ${esc(S.boot.config.today)}</p></div>
      <div class="head-actions">
        <button class="btn" data-act="new-doc" data-dir="AP">${icon('plus', 16)}应付单</button>
        <button class="btn primary" data-act="new-doc" data-dir="AR">${icon('plus', 16)}应收单</button>
      </div>
    </div>

    <div class="quick-grid">
      <button class="quick q-blue" data-act="new-doc" data-dir="AR">
        <span class="qi">${icon('receivable', 18)}</span>
        <span class="qt"><b>新建应收单</b><i>客户欠款 / 开票前登记</i></span></button>
      <button class="quick q-amber" data-act="new-doc" data-dir="AP">
        <span class="qi">${icon('payable', 18)}</span>
        <span class="qt"><b>新建应付单</b><i>供应商欠款 / 采购费用</i></span></button>
      <button class="quick q-green" data-act="new-txn" data-type="RECEIPT">
        <span class="qi">${icon('cash', 18)}</span>
        <span class="qt"><b>登记收款</b><i>到账后核销到单据</i></span></button>
      <button class="quick q-violet" data-act="new-txn" data-type="PAYMENT">
        <span class="qi">${icon('transfer', 18)}</span>
        <span class="qt"><b>登记付款</b><i>付款后冲抵应付</i></span></button>
      <button class="quick q-slate" data-act="go" data-v="reports">
        <span class="qi">${icon('reports', 18)}</span>
        <span class="qt"><b>看报表</b><i>收支 / 账龄 / 现金流</i></span></button>
    </div>

    <div class="dash">
      <div class="dash-main">
        <div class="card hero clickable" data-act="drill" data-dir="AR" data-filter="open"
          title="查看应收未结清单">
          <div class="hero-head">
            <div>
              <div class="hero-label">应收合计
                <span class="drill-arrow">${icon('chevron-right', 14)}</span></div>
              <div class="hero-value">${money(sum.ar.total, sym)}</div>
              <div class="hero-meta">
                ${hasPrev ? `<span class="delta ${diff >= 0 ? 'up' : 'down'}">
                  ${icon(diff >= 0 ? 'arrow-up' : 'arrow-down', 14)} ${money(Math.abs(diff), sym)}${pct !== null
      ? `（${pct}%）` : ''}</span><span>收入较上月</span>`
      : `<span>本月收入 ${money(lastIn, sym)}</span>`}
              </div>
            </div>
            <div class="hero-note"><button type="button" class="linkish" data-act="go" data-v="reports"
              title="查看现金流量表">近 12 个月 · 本位币 ${icon('chevron-right', 12)}</button></div>
          </div>
          ${lineChart(flow.data)}
          <div class="legend">
            <span><i style="background:#2563eb"></i>收入</span>
            <span><i style="background:#c7d2fe"></i>支出</span>
          </div>
        </div>

        <div class="card list-card">
          <div class="sect-head">
            <h3>待开票业务</h3>
            <span class="tag t-amber">${sum.pending_invoice.count} 单</span>
            <span style="margin-left:auto;font-weight:660;font-variant-numeric:tabular-nums">
              ${money(sum.pending_invoice.amount, sym)}</span>
            <button type="button" class="linkish" data-act="drill" data-dir="AR" data-filter="pending"
              title="查看全部待开票" style="margin-left:8px">${icon('chevron-right', 16)}</button>
          </div>
          ${docs.length ? docs.slice(0, 5).map((d) => `
            <div class="lrow clickable" data-act="drill" data-dir="${d.direction || 'AR'}"
              data-filter="pending" data-no="${esc(d.doc_no)}" title="查看单据">
              <div class="ic amber">票</div>
              <div class="who"><div>${esc(d.partner_name)}</div>
                <div>${esc(d.doc_no)} · 已收款未开票</div></div>
              <div class="amt"><b>${d.currency_code}
                ${num(Number(d.settled_orig) - Number(d.invoiced_orig), d.dp)}</b>
                <span class="drill-arrow">${icon('chevron-right', 12)}</span>
                <span>待开票</span></div>
            </div>`).join('') : '<div class="empty">暂无待开票业务</div>'}
        </div>

        <div class="card list-card">
          <div class="sect-head">
            <h3>待核销款项</h3>
            <span class="tag t-gray">${sum.unallocated.count} 笔</span>
            <span style="margin-left:auto;font-weight:660;font-variant-numeric:tabular-nums">
              ${money(sum.unallocated.amount, sym)}</span>
            <button type="button" class="linkish" data-act="drill-cash" data-filter="UNALLOC"
              title="查看未核销款项" style="margin-left:8px">${icon('chevron-right', 16)}</button>
          </div>
          <div class="lrow clickable" data-act="drill-cash" data-filter="UNALLOC"
            title="查看未核销收款">
            <div class="ic green">收</div>
            <div class="who"><div>预收（收款未核销）</div>
              <div>银行流水导入后常见，需核销到具体单据</div></div>
            <div class="amt"><b>${money(sum.unallocated.receipt, sym)}</b>
              <span class="drill-arrow">${icon('chevron-right', 12)}</span></div>
          </div>
          <div class="lrow clickable" data-act="drill-cash" data-filter="UNALLOC"
            title="查看未核销付款">
            <div class="ic violet">付</div>
            <div class="who"><div>预付（付款未核销）</div>
              <div>已付款但尚未冲抵应付单</div></div>
            <div class="amt"><b>${money(sum.unallocated.payment, sym)}</b>
              <span class="drill-arrow">${icon('chevron-right', 12)}</span></div>
          </div>
        </div>

        <div class="card list-card">
          <div class="sect-head">
            <h3>逾期提醒</h3><span class="tag t-red">${overdue.length} 条</span>
            <button type="button" class="linkish" data-act="drill" data-dir="AR" data-filter="overdue"
              title="查看逾期应收" style="margin-left:auto">${icon('chevron-right', 16)}</button>
          </div>
          ${overdue.length ? overdue.map((d) => `
            <div class="lrow clickable" data-act="drill" data-dir="${d.direction}"
              data-filter="overdue" data-no="${esc(d.doc_no)}" title="查看单据">
              <div class="ic ${d.direction === 'AR' ? 'red' : 'violet'}">
                ${d.direction === 'AR' ? '收' : '付'}</div>
              <div class="who"><div>${esc(d.partner_name)}</div>
                <div>${esc(d.doc_no)} · 到期 ${esc(d.due_date)}</div></div>
              <div class="amt"><b style="color:var(--red)">${money(d.outstanding_base, sym)}</b>
                <span class="drill-arrow">${icon('chevron-right', 12)}</span>
                <span>未结</span></div>
            </div>`).join('') : '<div class="empty">没有逾期单据 👍</div>'}
        </div>
      </div>

      <aside class="dash-rail">
        <div class="card">
          <div class="sect-head"><h3>概览</h3></div>
          <div class="rail-total">
            <span>净应收（应收 − 应付）</span>
            <b>${money(asset - liability, sym)}</b>
          </div>
          <div class="rail-bar">
            <i style="width:${assetPct}%;background:linear-gradient(90deg,#60a5fa,#2563eb)"></i>
            <i style="flex:1;background:linear-gradient(90deg,#fbbf24,#f59e0b)"></i>
          </div>

          <div class="stat clickable" data-act="drill" data-dir="AR" data-filter="open"
            title="查看应收清单">
            <div class="lbl"><span class="dotc" style="background:#2563eb"></span>应收合计
              <span class="drill-arrow">${icon('chevron-right', 12)}</span>
              <span class="pill" style="margin-left:auto">${sum.ar.count} 单</span></div>
            <div class="val">${money(sum.ar.total, sym)}</div>
            <div class="sub">其中逾期 <button type="button" class="linkish" data-act="drill" data-dir="AR"
              data-filter="overdue"><b>${money(sum.ar.overdue, sym)}</b></button>（${sum.ar.overdue_count} 单）</div>
          </div>
          <div class="stat clickable" data-act="drill" data-dir="AP" data-filter="open"
            title="查看应付清单">
            <div class="lbl"><span class="dotc" style="background:#f59e0b"></span>应付合计
              <span class="drill-arrow">${icon('chevron-right', 12)}</span>
              <span class="pill" style="margin-left:auto">${sum.ap.count} 单</span></div>
            <div class="val">${money(sum.ap.total, sym)}</div>
            <div class="sub">其中逾期 <button type="button" class="linkish" data-act="drill" data-dir="AP"
              data-filter="overdue"><b>${money(sum.ap.overdue, sym)}</b></button>（${sum.ap.overdue_count} 单）</div>
          </div>
          <div class="stat clickable" data-act="go" data-v="reports" title="查看财务报表">
            <div class="lbl"><span class="dotc" style="background:#12b76a"></span>本月收支
              <span class="drill-arrow" style="margin-left:auto">${icon('chevron-right', 12)}</span></div>
            <div class="val" style="color:${net >= 0 ? '#0a8f5b' : 'var(--red)'}">
              ${net >= 0 ? '+' : ''}${money(net, sym)}</div>
            <div class="sub">收入 ${money(sum.month.inflow, sym)} · 支出 ${money(sum.month.outflow, sym)}</div>
          </div>
          <div class="stat clickable" data-act="drill-cash" data-filter="all" title="查看资金流水">
            <div class="lbl"><span class="dotc" style="background:#7c5cff"></span>资金余额
              <span class="drill-arrow" style="margin-left:auto">${icon('chevron-right', 12)}</span></div>
            <div class="val">${money(sum.cash.total, sym)}</div>
            <div class="sub">${sum.cash.accounts.length} 个账户，按币种折算</div>
          </div>
        </div>

        <div class="card list-card">
          <div class="sect-head"><h3>账户余额</h3></div>
          ${sum.cash.accounts.map((a, i) => `
            <div class="lrow clickable" data-act="drill-cash" data-filter="all"
              title="查看资金流水">
              <div class="ic ${['blue', 'green', 'amber', 'violet', 'blue'][i % 5]}">
                ${esc(String(a.name).slice(0, 1))}</div>
              <div class="who"><div>${esc(a.name)}</div><div>${esc(a.currency)}</div></div>
              <div class="amt"><b>${money(a.balance, a.symbol)}</b>
                <span class="drill-arrow">${icon('chevron-right', 12)}</span>
                ${a.currency !== sum.base.code
      ? `<span>≈ ${money(a.balance_base, sym)}</span>` : ''}</div>
            </div>`).join('')}
        </div>
      </aside>
    </div>`;
}

/* 平滑曲线：Catmull-Rom 转三次贝塞尔，避免折线生硬 */
function smoothPath(pts) {
  if (!pts.length) return '';
  if (pts.length === 1) return `M${pts[0].x},${pts[0].y}`;
  let d = `M${pts[0].x.toFixed(1)},${pts[0].y.toFixed(1)}`;
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[i - 1] || pts[i];
    const p1 = pts[i];
    const p2 = pts[i + 1];
    const p3 = pts[i + 2] || p2;
    const c1x = p1.x + (p2.x - p0.x) / 6;
    const c1y = p1.y + (p2.y - p0.y) / 6;
    const c2x = p2.x - (p3.x - p1.x) / 6;
    const c2y = p2.y - (p3.y - p1.y) / 6;
    d += ` C${c1x.toFixed(1)},${c1y.toFixed(1)} ${c2x.toFixed(1)},${c2y.toFixed(1)} `
      + `${p2.x.toFixed(1)},${p2.y.toFixed(1)}`;
  }
  return d;
}

function axisTick(v, max) {
  if (!v) return '0';
  if (max >= 1e6) return (v / 1e6).toFixed(1) + 'M';
  if (max >= 1000) return (v / 1000).toFixed(v >= 10000 ? 0 : 1) + 'k';
  return String(Math.round(v));
}

function lineChart(data) {
  const W = 760, H = 210, PL = 46, PR = 14, PT = 16, PB = 28;
  if (!data.length) return `<div class="empty">暂无数据</div>`;
  const max = Math.max(1, ...data.map((d) => Math.max(Number(d.inflow), Number(d.outflow))));
  const step = (W - PL - PR) / Math.max(1, data.length - 1);
  const x = (i) => PL + i * step;
  const y = (v) => PT + (H - PT - PB) * (1 - v / max);
  const inPts = data.map((d, i) => ({ x: x(i), y: y(Number(d.inflow)) }));
  const outPts = data.map((d, i) => ({ x: x(i), y: y(Number(d.outflow)) }));

  const ticks = [0, 0.5, 1].map((r) => {
    const v = max * r;
    return `<line x1="${PL}" y1="${y(v).toFixed(1)}" x2="${W - PR}" y2="${y(v).toFixed(1)}"
      stroke="#eef1f6" stroke-width="1"/>
      <text x="${PL - 10}" y="${(y(v) + 3).toFixed(1)}" text-anchor="end">${axisTick(v, max)}</text>`;
  }).join('');

  const labels = data.map((d, i) =>
    `<text x="${x(i).toFixed(1)}" y="${H - 8}" text-anchor="middle">${d.month.slice(2)}</text>`).join('');

  const area = `${smoothPath(inPts)} L${x(data.length - 1).toFixed(1)},${H - PB} `
    + `L${x(0).toFixed(1)},${H - PB} Z`;
  const last = inPts[inPts.length - 1];

  return `<svg class="chart" viewBox="0 0 ${W} ${H}">
    <defs>
      <linearGradient id="g1" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0%" stop-color="#2563eb" stop-opacity=".18"/>
        <stop offset="100%" stop-color="#2563eb" stop-opacity="0"/>
      </linearGradient>
      <linearGradient id="g2" x1="0" y1="0" x2="1" y2="0">
        <stop offset="0%" stop-color="#3b82f6"/><stop offset="100%" stop-color="#2563eb"/>
      </linearGradient>
    </defs>
    ${ticks}
    <path d="${area}" fill="url(#g1)"/>
    <path d="${smoothPath(outPts)}" fill="none" stroke="#c7d2fe" stroke-width="2"
      stroke-linecap="round" stroke-dasharray="5 4"/>
    <path d="${smoothPath(inPts)}" fill="none" stroke="url(#g2)" stroke-width="2.4"
      stroke-linecap="round"/>
    <circle cx="${last.x.toFixed(1)}" cy="${last.y.toFixed(1)}" r="4.5" fill="#2563eb"
      stroke="#fff" stroke-width="2.5"/>
    ${labels}
  </svg>`;
}

/* ---------------- 应收 / 应付 ---------------- */
/* ---------------- 列表日期区间（v3.5.9） ---------------- */
const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;

/** 把任意输入归一化为 yyyy-mm-dd；空值/非法值（含 2026-02-31）返回 ''。 */
function readStoredDate(v) {
  const s = typeof v === 'string' ? v.trim() : '';
  if (!DATE_ONLY_RE.test(s)) return '';
  const d = new Date(s + 'T00:00:00');
  if (Number.isNaN(d.getTime())) return '';
  const back = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
    + `-${String(d.getDate()).padStart(2, '0')}`;
  return back === s ? s : '';
}

/** 日期取值统一入口：元素不存在、被清空、格式非法都返回 ''，绝不抛错。 */
function readDateValue(domId) {
  const node = typeof document !== 'undefined' ? document.getElementById(domId) : null;
  if (!node || typeof node.value !== 'string') return '';
  return readStoredDate(node.value);
}

function rangeState(k) {
  if (!S.ranges) S.ranges = {};
  if (!S.ranges[k]) S.ranges[k] = { from: '', to: '' };
  // 历史状态可能是非法/过期的值，统一归一化，避免把脏日期带进查询参数
  const r = S.ranges[k];
  S.ranges[k] = { from: readStoredDate(r.from), to: readStoredDate(r.to) };
  return S.ranges[k];
}

function rangeQS(k) {
  const r = rangeState(k);
  return (r.from ? '&from=' + encodeURIComponent(r.from) : '')
    + (r.to ? '&to=' + encodeURIComponent(r.to) : '');
}

function rangePreset(v) {
  const t = new Date();
  const iso = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
    + `-${String(d.getDate()).padStart(2, '0')}`;
  if (v === 'all') return ['', ''];
  if (v === 'last') {
    const y = t.getMonth() === 0 ? t.getFullYear() - 1 : t.getFullYear();
    const m = t.getMonth() === 0 ? 11 : t.getMonth() - 1;
    return [iso(new Date(y, m, 1)), iso(new Date(y, m + 1, 0))];
  }
  return presetRange(v);
}

function rangeBar(k) {
  const r = rangeState(k);
  const active = r.from || r.to;
  const p = (v) => `data-act="range-preset" data-k="${k}" data-v="${v}"`;
  return `<div class="range-bar">
    <span class="muted small">日期</span>
    <input type="date" class="date-in" id="rgFrom-${k}" value="${esc(r.from)}" aria-label="起始日期">
    <span class="muted small">至</span>
    <input type="date" class="date-in" id="rgTo-${k}" value="${esc(r.to)}" aria-label="结束日期">
    <button class="btn sm" data-act="range-apply" data-k="${k}">应用</button>
    ${active ? `<button class="btn sm" data-act="range-clear" data-k="${k}">清除</button>` : ''}
    <div class="seg" style="margin-left:4px">
      <button ${p('month')}>本月</button><button ${p('last')}>上月</button>
      <button ${p('quarter')}>本季</button><button ${p('year')}>今年</button>
      <button ${p('all')}>全部</button>
    </div>
  </div>`;
}

async function viewDocs(dir) {
  const f = S.docsFilter;
  const extra = f === 'overdue' ? '&overdue=1'
    : f === 'pending' ? '&pending=1'
      : f === 'open' ? '&open=1'
        : f === 'uninvoiced' ? '&uninvoiced=1'
          : f === 'DRAFT' ? '&status=DRAFT' : '';
  const pageNo = S.page.docs || 1;
  const page = await apiList(`/docs?direction=${dir}&limit=100&offset=${(pageNo - 1) * 100}${extra}`
    + rangeQS('docs')
    + (S.q ? '&q=' + encodeURIComponent(S.q) : ''));
  const list = page.items;
  const filtered = list.filter((d) => {
    if (f === 'all') return true;
    if (f === 'open') return ['CONFIRMED', 'PARTIAL_SETTLED'].includes(d.doc_status);
    if (f === 'overdue') return d.overdue;
    if (f === 'uninvoiced') return Number(d.uninvoiced_orig) > 0 && d.doc_status !== 'DRAFT';
    if (f === 'pending') return Number(d.settled_orig) > Number(d.invoiced_orig) && d.doc_status !== 'DRAFT';
    return d.doc_status === f;
  });
  const isAR = dir === 'AR';
  const live = filtered.filter((d) => d.doc_status !== 'VOID');
  const totBase = live.reduce((s, d) => s + Number(d.amount_base), 0);
  const outBase = live.filter((d) => ['CONFIRMED', 'PARTIAL_SETTLED'].includes(d.doc_status))
    .reduce((s, d) => s + Number(d.outstanding_base), 0);

  const rows = filtered.map((d) => {
    const [stTxt, stCls] = DOC_STATUS[d.doc_status] || [esc(d.doc_status), 't-gray'];
    const [ivTxt, ivCls] = INV_STATUS[d.invoice_status] || [esc(d.invoice_status), 't-gray'];
    const canPay = ['CONFIRMED', 'PARTIAL_SETTLED'].includes(d.doc_status);
    const canInv = Number(d.uninvoiced_orig) > 0 && ['CONFIRMED', 'PARTIAL_SETTLED', 'SETTLED'].includes(d.doc_status);
    return `<tr>
      <td><div class="mono" style="font-weight:600">${esc(d.doc_no)}</div>
          <div class="muted small">${esc(d.doc_date)}</div></td>
      <td class="mono small">${d.settlement_no ? esc(d.settlement_no) : '<span class="muted">—</span>'}</td>
      <td>${esc(d.partner_name)}</td>
      <td class="num">${esc(d.currency_code)} ${num(d.amount_orig, d.dp)}
          ${d.currency_code === S.boot.config.base_currency ? ''
      : `<span class="rate">@ ${num(d.rate, 4)} → ${num(d.amount_base)}</span>`}</td>
      <td class="num">${num(d.settled_orig, d.dp)}
          <span class="rate">${num(d.outstanding_orig, d.dp)} 未结</span></td>
      <td><span class="tag ${ivCls}">${ivTxt}</span>
          <span class="rate">已开 ${num(d.invoiced_orig, d.dp)}</span></td>
      <td><span class="tag ${stCls}">${stTxt}</span>
          ${d.overdue ? '<span class="tag t-red" style="margin-left:4px">逾期</span>' : ''}
          ${d.attach_count ? `<span class="clip" style="margin-left:4px">${icon('paperclip', 12)}${d.attach_count}</span>` : ''}</td>
      <td class="muted small">${esc(d.due_date || '-')}</td>
      <td style="white-space:nowrap">
        ${d.doc_status === 'DRAFT' && can('APPROVER')
      ? `<button class="btn sm" data-act="confirm-doc" data-id="${d.id}">${icon('check', 14)}确认</button>` : ''}
        ${d.doc_status === 'DRAFT'
      ? `<button class="btn sm" data-act="edit-doc" data-id="${d.id}" data-dir="${dir}">${icon('pencil', 14)}编辑</button>` : ''}
        ${canPay ? `<button class="btn sm" data-act="settle-doc" data-id="${d.id}" data-dir="${dir}">${icon(isAR ? 'receivable' : 'payable', 14)}${isAR ? '收款' : '付款'}</button>` : ''}
        ${canInv ? `<button class="btn sm" data-act="invoice-doc" data-id="${d.id}" data-dir="${dir}">${icon('invoice', 14)}开票</button>
          <button class="btn sm" data-act="doc-recommend" data-id="${d.id}">${icon('search', 14)}推荐发票</button>` : ''}
        <button class="btn sm" data-act="attach" data-biz="DOC" data-id="${d.id}"
          data-title="${esc(d.doc_no)}">${icon('paperclip', 14)}附件</button>
        ${d.doc_status === 'DRAFT' && can('APPROVER')
      ? `<button class="btn sm danger" data-act="void-doc" data-id="${d.id}">${icon('trash', 14)}作废</button>` : ''}
        ${d.doc_status === 'CONFIRMED' && Number(d.settled_orig) === 0
      && Number(d.invoiced_orig) === 0 && can('APPROVER')
      ? `<button class="btn sm" data-act="unconfirm-doc" data-id="${d.id}">${icon('refresh', 14)}反审核</button>` : ''}
      </td></tr>`;
  }).join('');

  $('#view').innerHTML = `
    <div class="page-head">
      <div><h1>${isAR ? '应收管理' : '应付管理'}</h1>
        <p>${isAR ? '客户欠我们的钱' : '我们欠供应商的钱'} · 当前显示 ${list.length} / 共 ${page.total} 单</p></div>
      <div style="display:flex;gap:8px">
        <button class="btn" data-act="new-txn" data-type="${isAR ? 'RECEIPT' : 'PAYMENT'}">${icon(isAR ? 'receivable' : 'payable', 16)}登记${isAR ? '收款' : '付款'}</button>
        <button class="btn primary" data-act="new-doc" data-dir="${dir}">${icon('plus', 16)}新建${isAR ? '应收' : '应付'}单</button>
      </div>
    </div>
    <div class="grid g4" style="margin-bottom:14px">
      <div class="stat"><div class="lbl">单据总额（当前显示 ${live.length} 单，本位币）</div><div class="val">${money(totBase)}</div></div>
      <div class="stat"><div class="lbl">未结余额（当前显示）</div><div class="val">${money(outBase)}</div></div>
      <div class="stat"><div class="lbl">逾期单据（当前显示）</div><div class="val">${filtered.filter((d) => d.overdue).length} 单</div></div>
      <div class="stat"><div class="lbl">未开票单据（当前显示）</div><div class="val">${filtered.filter((d) => Number(d.uninvoiced_orig) > 0 && d.doc_status !== 'DRAFT').length} 单</div></div>
    </div>
    <div style="margin-bottom:10px">${rangeBar('docs')}</div>
    <div class="toolbar">
      <div class="seg">
        ${[['all', '全部'], ['open', '未结清'], ['overdue', '逾期'], ['uninvoiced', '未开票'],
      ['pending', '待开票'], ['DRAFT', '草稿']]
      .map(([k, t]) => `<button class="${f === k ? 'on' : ''}" data-act="doc-filter" data-v="${k}">${t}</button>`).join('')}
      </div>
      ${S.q ? `<span class="pill" style="margin-left:8px">筛选：${esc(S.q)}
        <button type="button" class="linkish" data-act="clear-q" title="清除筛选"
          style="margin-left:4px;color:var(--faint)">${icon('close', 12)}</button></span>` : ''}
      <div class="spacer"></div>
      <button class="btn sm" data-act="export-current" data-kind="${dir}">导出当前筛选</button>
      <span class="muted small">金额均为原币，括号内为本位币折算</span>
    </div>
    <div class="tbl-wrap">
      <table><thead><tr>
        <th>单据号 / 日期</th><th>结算单号</th><th>往来单位</th><th class="num">金额</th><th class="num">已结 / 未结</th>
        <th>开票状态</th><th>单据状态</th><th>到期日</th><th>操作</th>
      </tr></thead><tbody>${rows || `<tr><td colspan="9"><div class="empty">暂无单据</div></td></tr>`}</tbody></table>
    </div>
    ${pagerHtml(list.length, page.total, 'docs')}`;
}

/* ---------------- 导出记录 / 导出批次 ---------------- */
async function exportBatchesModal(filter) {
  const f = filter || { q: '', from: '', to: '' };
  const params = new URLSearchParams();
  if (f.q) params.set('q', f.q);
  if (f.from) params.set('from', f.from);
  if (f.to) params.set('to', f.to);
  let list = [];
  let err = '';
  try {
    list = await api('/export-batches?' + params.toString());
  } catch (e) { err = e.message; }
  const rows = list.map((b) => `<tr>
      <td class="mono small">${esc(b.batch_no)}</td>
      <td>${b.kind === 'STATEMENT' ? '对账单' : esc(b.kind)}</td>
      <td>${esc(b.user_name || '')}</td>
      <td class="muted small">${esc(b.created_at || '')}</td>
      <td class="num">${b.row_count}</td>
      <td class="num">${num(b.total_amount, 2)}</td>
      <td><span class="tag ${b.status === 'DONE' ? 't-green' : 't-red'}">${b.status === 'DONE' ? '成功' : '失败'}</span></td>
      <td style="white-space:nowrap">
        <button class="btn sm" data-act="export-batch-view" data-no="${esc(b.batch_no)}">查看明细</button>
        ${b.status === 'DONE' ? `<button class="btn sm" data-act="export-batch-download"
          data-no="${esc(b.batch_no)}">下载</button>` : ''}
      </td></tr>`).join('');
  const body = `
    <div class="toolbar">
      <input id="expQ" class="date-in" style="width:200px" value="${esc(f.q)}"
        placeholder="批次号 / 导出人" aria-label="搜索导出批次">
      <input type="date" id="expFrom" class="date-in" value="${esc(f.from)}" aria-label="开始日期">
      <span class="muted small">至</span>
      <input type="date" id="expTo" class="date-in" value="${esc(f.to)}" aria-label="结束日期">
      <button class="btn sm primary" data-act="export-batches-search">查询</button>
    </div>
    ${err ? `<div class="hint warn">${esc(err)}</div>` : ''}
    <div class="tbl-wrap"><table><thead><tr>
      <th>批次号</th><th>类型</th><th>导出人</th><th>导出时间</th>
      <th class="num">行数</th><th class="num">汇总金额</th><th>状态</th><th>操作</th>
    </tr></thead><tbody>${rows || '<tr><td colspan="8"><div class="empty">暂无导出记录</div></td></tr>'}</tbody></table></div>
    <div class="hint">导出文件保存在账套目录 exports/ 下；明细可按批次号重新查看，不依赖文件。</div>`;
  modal({ title: '导出记录', body, wide: true, foot: '<button class="btn" data-close>关闭</button>' });
}

async function exportBatchDetail(no) {
  const data = await api('/export-batches/' + encodeURIComponent(no));
  const b = data.batch || {};
  const rows = data.rows || [];
  const flt = b.filters || {};
  const body = `
    <div class="grid g4" style="margin-bottom:12px">
      <div class="stat"><div class="lbl">批次号</div><div class="val small mono">${esc(b.batch_no || '')}</div></div>
      <div class="stat"><div class="lbl">导出人 / 时间</div><div class="val small">${esc(b.user_name || '')}<br>${esc(b.created_at || '')}</div></div>
      <div class="stat"><div class="lbl">行数 / 汇总金额</div><div class="val">${b.row_count || 0} 行<br>${num(b.total_amount, 2)}</div></div>
      <div class="stat"><div class="lbl">筛选条件</div><div class="val small">单位 ${esc(flt.partner_id || '')} ·
        ${esc(flt.direction || '')}<br>${esc(flt.from || '')} ~ ${esc(flt.to || '')}</div></div>
    </div>
    ${data.detail_error ? `<div class="hint warn">明细重建失败：${esc(data.detail_error)}</div>` : ''}
    <div class="tbl-wrap"><table><thead><tr>
      <th>日期</th><th>单据号</th><th class="num">金额(原币)</th><th class="num">本位币</th>
      <th class="num">已结</th><th class="num">未结</th><th>状态</th><th>发票</th><th>核销流水</th>
    </tr></thead><tbody>${rows.length ? rows.map((r) => `<tr>
      <td>${esc(r.doc_date)}</td><td class="mono small">${esc(r.doc_no)}</td>
      <td class="num">${esc(r.amount_orig)}</td><td class="num">${num(r.amount_base, 2)}</td>
      <td class="num">${num(r.settled_base, 2)}</td><td class="num">${num(r.outstanding_base, 2)}</td>
      <td>${esc(DOC_STATUS[r.doc_status] ? DOC_STATUS[r.doc_status][0] : r.doc_status)}</td>
      <td class="small">${esc((r.invoices || []).join('、'))}</td>
      <td class="small">${esc((r.txns || []).join('、'))}</td></tr>`).join('')
    : '<tr><td colspan="9"><div class="empty">该批次没有可重建的明细（可能源数据已删除）</div></td></tr>'}</tbody></table></div>`;
  modal({ title: '导出批次明细', body, wide: true, foot: '<button class="btn" data-close>关闭</button>' });
}

/* ---------------- 发票 ↔ 应收应付：推荐关联 / 解除 / 历史 ---------------- */
function recConfBar(pct) {
  const color = pct >= 75 ? '#15803d' : pct >= 45 ? '#b45309' : '#94a3b8';
  return `<div style="min-width:90px">
    <div style="height:6px;background:#eef2f7;border-radius:3px;overflow:hidden">
      <div style="width:${Math.max(2, pct)}%;height:100%;background:${color}"></div></div>
    <div class="small muted" style="margin-top:2px">${pct}% · ${pct >= 75 ? '高' : pct >= 45 ? '中' : '低'}</div>
  </div>`;
}

function recBodyHtml(subject, candidates, kind) {
  const idKey = kind === 'invoice' ? 'doc_id' : 'invoice_id';
  const noKey = kind === 'invoice' ? 'doc_no' : 'invoice_no';
  const dateKey = kind === 'invoice' ? 'doc_date' : 'invoice_date';
  const remainKey = kind === 'invoice' ? 'uninvoiced_orig' : 'unlinked_orig';
  const rows = candidates.map((c) => `<tr data-row="${c[idKey]}">
    <td><input type="checkbox" data-rec="${c[idKey]}" ${c.linkable ? '' : 'disabled'}></td>
    <td><div class="mono" style="font-weight:600">${esc(c[noKey])}</div>
        <div class="muted small">${esc(c[dateKey])}</div></td>
    <td>${esc(c.partner_name)}
        ${c.settlement_no ? `<div class="muted small">结算 ${esc(c.settlement_no)}</div>` : ''}</td>
    <td class="num">${esc(c.currency_code)} ${esc(c[remainKey])}</td>
    <td><input class="date-in" style="width:110px" inputmode="decimal" data-amt="${c[idKey]}"
        value="${esc(c.suggested_amount)}" disabled></td>
    <td>${recConfBar(c.confidence)}</td>
    <td class="small">${(c.reasons || []).map((r) => `<span class="tag t-green" title="${esc(r.detail)}"
        style="margin:0 4px 4px 0">${esc(r.label)}</span>`).join('')}
        ${(c.warnings || []).map((w) => `<div style="color:#b45309;margin-top:2px">⚠ ${esc(w)}</div>`).join('')}</td>
  </tr>`).join('');
  return `<div style="background:#f7f9fd;border:1px solid var(--line);border-radius:8px;
      padding:12px;margin-bottom:12px;font-size:12.5px">${subject}</div>
    <div class="toolbar" style="gap:8px;margin-bottom:8px">
      <button class="btn sm" data-rec-all>选取得分最高</button>
      <button class="btn sm" data-rec-none>清空选择</button>
      <span class="pill" id="recCount">已选 0 张</span>
      <div class="spacer"></div>
      <span class="small muted">推荐仅供参考，确认后才会建立关联</span>
    </div>
    <div class="tbl-wrap"><table id="recTable"><thead><tr>
      <th style="width:34px"></th><th>${kind === 'invoice' ? '单据号 / 日期' : '发票号 / 日期'}</th>
      <th>往来单位</th><th class="num">可关联余额</th><th>本次关联金额</th>
      <th>匹配度</th><th>匹配理由 / 提示</th>
    </tr></thead><tbody>${rows || `<tr><td colspan="7"><div class="empty">
      没有找到匹配的候选，可改用「手动关联」。</div></td></tr>`}</tbody></table></div>`;
}

function bindRecEvents({ kind, candidates, remain, onConfirm }) {
  const idKey = kind === 'invoice' ? 'doc_id' : 'invoice_id';
  const picked = new Map();
  const table = document.querySelector('#recTable');
  const countEl = $('#recCount');
  const totalEl = $('#recTotal');
  const okBtn = $('#recOk');
  const byId = new Map(candidates.map((c) => [String(c[idKey]), c]));
  const update = () => {
    let total = 0;
    picked.forEach((v) => { total += Number(v) || 0; });
    if (countEl) countEl.textContent = `已选 ${picked.size} 张`;
    if (totalEl) {
      totalEl.textContent = `本次合计 ${total.toFixed(2)} / 可关联 ${Number(remain).toFixed(2)}`;
      totalEl.style.color = total > Number(remain) + 0.001 ? '#b42318' : '';
    }
    if (okBtn) okBtn.disabled = !picked.size || total > Number(remain) + 0.001;
  };
  if (table) {
    table.addEventListener('change', (e) => {
      const cb = e.target.closest('input[data-rec]');
      if (!cb) return;
      const id = cb.dataset.rec;
      const amt = table.querySelector(`input[data-amt="${id}"]`);
      if (cb.checked) {
        const c = byId.get(id);
        picked.set(id, c ? c.suggested_amount : '0');
        if (amt) { amt.disabled = false; amt.value = picked.get(id); }
      } else {
        picked.delete(id);
        if (amt) amt.disabled = true;
      }
      update();
    });
    table.addEventListener('input', (e) => {
      const amt = e.target.closest('input[data-amt]');
      if (!amt || amt.disabled) return;
      picked.set(amt.dataset.amt, amt.value);
      update();
    });
  }
  const allBtn = document.querySelector('[data-rec-all]');
  if (allBtn) {
    // 只选取得分最高的一条：多选由用户自行勾选，避免默认把多张单据
    // 一次性选中后合计金额超过可关联余额（超额会被服务端拒绝）。
    allBtn.onclick = () => {
      picked.clear();
      const top = candidates.find((c) => c.linkable);
      if (top) picked.set(String(top[idKey]), top.suggested_amount);
      if (table) {
        table.querySelectorAll('input[data-rec]').forEach((cb) => {
          cb.checked = picked.has(cb.dataset.rec);
          const amt = table.querySelector(`input[data-amt="${cb.dataset.rec}"]`);
          if (amt) amt.disabled = !cb.checked;
        });
      }
      update();
    };
  }
  const noneBtn = document.querySelector('[data-rec-none]');
  if (noneBtn) {
    noneBtn.onclick = () => {
      picked.clear();
      if (table) {
        table.querySelectorAll('input[data-rec]').forEach((cb) => { cb.checked = false; });
        table.querySelectorAll('input[data-amt]').forEach((x) => { x.disabled = true; });
      }
      update();
    };
  }
  if (okBtn) okBtn.onclick = () => onConfirm(picked);
  update();
}

async function invoiceRecommendModal(inv) {
  const data = await api(`/invoices/${inv.id}/recommend`);
  const subject = `<b>${esc(inv.invoice_no)}</b> · ${esc(inv.partner_name)} ·
    ${esc(inv.invoice_date)} · ${esc(inv.currency_code)} ${num(inv.amount_orig, inv.dp)}
    <span class="tag t-blue" style="margin-left:6px">可关联 ${num(inv.unlinked_orig, inv.dp)}</span>
    <div class="muted small" style="margin-top:4px">候选窗口 ${data.config.window_days} 天 ·
      规则权重可在「系统设置 → 发票匹配规则」调整（当前 ${data.rules.filter((r) => r.enabled).length} 条启用）</div>`;
  modal({
    title: '智能推荐关联单据',
    body: recBodyHtml(subject, data.candidates, 'invoice'),
    wide: true,
    foot: `<span class="small muted" id="recTotal" style="margin-right:auto"></span>
      <button class="btn" data-close>取消</button>
      <button class="btn primary" id="recOk">确认关联</button>`,
  });
  bindRecEvents({
    kind: 'invoice', candidates: data.candidates, remain: inv.unlinked_orig,
    onConfirm: async (picked) => {
      if (!picked.size) return toast('请先选择要关联的单据', true);
      const items = [...picked].map(([docId, amount]) => ({ doc_id: Number(docId), amount }));
      try {
        await api(`/invoices/${inv.id}/link-batch`, 'POST', { items, method: 'RECOMMEND' });
        toast(`已关联 ${items.length} 张单据`);
        closeModal();
        await refresh();
      } catch (e) { toast(e.message, true); }
    },
  });
}

async function docRecommendModal(doc) {
  const data = await api(`/docs/${doc.id}/recommend-invoices`);
  const subject = `<b>${esc(doc.doc_no)}</b> · ${esc(doc.partner_name)} · ${esc(doc.doc_date)} ·
    ${esc(doc.currency_code)} ${num(doc.amount_orig, doc.dp)}
    <span class="tag t-blue" style="margin-left:6px">未开票 ${num(doc.uninvoiced_orig, doc.dp)}</span>
    <div class="muted small" style="margin-top:4px">候选窗口 ${data.config.window_days} 天；
      推荐只排序不自动关联</div>`;
  modal({
    title: '智能推荐可关联发票',
    body: recBodyHtml(subject, data.candidates, 'doc'),
    wide: true,
    foot: `<span class="small muted" id="recTotal" style="margin-right:auto"></span>
      <button class="btn" data-close>取消</button>
      <button class="btn primary" id="recOk">确认关联</button>`,
  });
  bindRecEvents({
    kind: 'doc', candidates: data.candidates, remain: doc.uninvoiced_orig,
    onConfirm: async (picked) => {
      if (!picked.size) return toast('请先选择要关联的发票', true);
      const items = [...picked].map(([invId, amount]) => ({ invoice_id: Number(invId), amount }));
      try {
        await api(`/docs/${doc.id}/link-invoices`, 'POST', { items, method: 'RECOMMEND' });
        toast(`已关联 ${items.length} 张发票`);
        closeModal();
        await refresh();
      } catch (e) { toast(e.message, true); }
    },
  });
}

async function invoiceLinksModal(inv) {
  const links = await api(`/invoices/${inv.id}/links`);
  const rows = links.map((l) => `<tr>
    <td class="mono">${esc(l.doc_no)}</td>
    <td class="num">${num(l.amount, inv.dp)}</td>
    <td><span class="tag ${l.method === 'RECOMMEND' ? 't-blue' : 't-gray'}">
      ${l.method === 'RECOMMEND' ? '推荐' : '手动'}</span></td>
    <td class="small">${esc(l.created_by || '—')}<br><span class="muted">${esc(l.created_at)}</span></td>
    <td>${can('ADMIN') ? `<button class="btn sm danger" data-act="inv-unlink"
      data-inv="${inv.id}" data-invno="${esc(inv.invoice_no)}" data-link="${l.id}" data-doc="${esc(l.doc_no)}"
      data-amt="${esc(l.amount)}" data-at="${esc(l.created_at)}"
      data-by="${esc(l.created_by || '')}">解除</button>` : '<span class="muted small">仅管理员可解除</span>'}</td>
  </tr>`).join('');
  modal({
    title: `关联明细 · ${inv.invoice_no}`,
    body: `<div class="hint" style="margin-bottom:8px">已关联 ${links.length} 张单据；
        解除后双方余额与开票状态会回退，并记录审计日志。</div>
      <div class="tbl-wrap"><table><thead><tr>
        <th>单据号</th><th class="num">关联金额</th><th>方式</th><th>操作人 / 时间</th><th>操作</th>
      </tr></thead><tbody>${rows || '<tr><td colspan="5"><div class="empty">尚未关联单据</div></td></tr>'}</tbody></table></div>`,
    wide: true,
    foot: '<button class="btn" data-close>关闭</button>',
  });
}

async function unlinkInvoice(linkId, invoiceId, info) {
  if (!can('ADMIN')) return toast('仅管理员可解除关联', true);
  const reason = await modalAsk({
    title: '解除发票关联',
    message: `发票：${info.invoiceNo}
单据：${info.docNo}
关联金额：${info.amount}
`
      + `关联时间：${info.createdAt} · 操作人：${info.createdBy || '—'}

`
      + '解除后该单据的已开票金额与状态会回退，发票可关联余额同步恢复；'
      + '系统不会自动重建，需重新推荐并确认。请填写解除原因：',
    placeholder: '例如：关联错单据 / 金额录入错误 / 发票重开',
    okText: '确认解除',
  });
  if (reason === null) return;
  if (!reason.trim()) return toast('必须填写解除原因', true);
  try {
    await api(`/invoices/${invoiceId}/links/${linkId}`, 'DELETE', { reason: reason.trim() });
    toast('已解除关联');
    closeModal();
    await refresh();
  } catch (e) { toast(e.message, true); }
}

async function invoiceLinkHistoryModal(filter) {
  const f = filter || { invoice_no: '', doc_no: '', user: '', action: '', from: '', to: '' };
  const qs = new URLSearchParams();
  Object.entries(f).forEach(([k, v]) => { if (v) qs.set(k, v); });
  const list = await api('/invoices/link-history?' + qs.toString());
  const rows = list.map((x) => `<tr>
    <td class="mono small">${esc(x.invoice_no)}</td>
    <td class="mono small">${esc(x.doc_no)}</td>
    <td><span class="tag ${x.action === 'LINK' ? 't-green' : 't-red'}">
      ${x.action === 'LINK' ? '关联' : '解除'}</span></td>
    <td class="num">${num(x.amount_orig, 2)}</td>
    <td>${x.method === 'RECOMMEND' ? '推荐' : '手动'}</td>
    <td class="small">${esc(x.user_name || '')}<br><span class="muted">${esc(x.created_at)}</span></td>
    <td class="small">${esc(x.reason || '')}${x.detail ? `<div class="muted">${esc(x.detail)}</div>` : ''}</td>
  </tr>`).join('');
  modal({
    title: '关联变更历史',
    body: `<div class="toolbar" style="gap:8px;flex-wrap:wrap">
        <input id="lhInv" class="date-in" style="width:150px" placeholder="发票号" value="${esc(f.invoice_no)}">
        <input id="lhDoc" class="date-in" style="width:150px" placeholder="单据号" value="${esc(f.doc_no)}">
        <input id="lhUser" class="date-in" style="width:110px" placeholder="操作人" value="${esc(f.user)}">
        <select id="lhAction" class="date-in" style="width:auto">
          <option value="">全部动作</option>
          <option value="LINK" ${f.action === 'LINK' ? 'selected' : ''}>关联</option>
          <option value="UNLINK" ${f.action === 'UNLINK' ? 'selected' : ''}>解除</option>
        </select>
        <input type="date" id="lhFrom" class="date-in" value="${esc(f.from)}">
        <span class="muted small">至</span>
        <input type="date" id="lhTo" class="date-in" value="${esc(f.to)}">
        <button class="btn sm primary" data-act="inv-link-history-search">查询</button>
      </div>
      <div class="tbl-wrap" style="margin-top:10px"><table><thead><tr>
        <th>发票号</th><th>单据号</th><th>动作</th><th class="num">金额</th><th>方式</th>
        <th>操作人 / 时间</th><th>原因 / 变更</th>
      </tr></thead><tbody>${rows || '<tr><td colspan="7"><div class="empty">没有关联变更记录</div></td></tr>'}</tbody></table></div>`,
    wide: true,
    foot: '<button class="btn" data-close>关闭</button>',
  });
}

/* ---------------- 新建单据：草稿 / 关闭确认 / 幂等键 ---------------- */
// 草稿存储封装：默认 localStorage，接口保持 get/set/remove，
// 以后要换成后端草稿接口只需替换这三个方法。
const DraftStore = {
  prefix: 'books.draft.v1.',
  get(key) {
    try {
      const raw = localStorage.getItem(this.prefix + key);
      if (!raw) return null;
      const d = JSON.parse(raw);
      if (!d || !d.fields) return null;
      if (d.updated_at && Date.now() - d.updated_at > 7 * 86400000) {
        this.remove(key);
        return null;
      }
      return d;
    } catch { return null; }
  },
  set(key, data) {
    try {
      localStorage.setItem(this.prefix + key, JSON.stringify({ ...data, updated_at: Date.now() }));
      return true;
    } catch { return false; }
  },
  remove(key) {
    try { localStorage.removeItem(this.prefix + key); } catch { /* 忽略 */ }
  },
};

const TAB_ID = Math.random().toString(36).slice(2);

function newIdemKey() {
  const raw = (typeof crypto !== 'undefined' && crypto.randomUUID)
    ? crypto.randomUUID()
    : `k${Date.now()}${Math.random().toString(36).slice(2)}`;
  return raw.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64);
}

/** 轻量选择弹层：独立挂在 body 上，不会覆盖 #modalRoot 里正在填写的表单。 */
function modalChoice({ title, message, options }) {
  return new Promise((resolve) => {
    const wrap = document.createElement('div');
    wrap.className = 'mask';
    wrap.style.zIndex = '10001';
    wrap.innerHTML = `<div class="modal" role="dialog" aria-modal="true" style="max-width:420px">
      <div class="modal-head"><h2>${esc(title)}</h2></div>
      <div class="modal-body"><div style="line-height:1.7">${esc(message)}</div></div>
      <div class="modal-foot">${options.map((o) => `<button type="button"
        class="btn ${o.primary ? 'primary' : ''}" data-choice="${esc(o.v)}">${esc(o.label)}</button>`).join('')}
      </div></div>`;
    const done = (v) => {
      document.removeEventListener('keydown', onKey);
      wrap.remove();
      resolve(v);
    };
    const onKey = (e) => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); done('resume'); }
    };
    wrap.addEventListener('click', (e) => {
      if (e.target === wrap) return;                       // 点遮罩不关闭，避免误触
      const btn = e.target.closest('[data-choice]');
      if (btn) done(btn.dataset.choice);
    });
    document.addEventListener('keydown', onKey);
    document.body.appendChild(wrap);
    const first = wrap.querySelector('.btn.primary') || wrap.querySelector('.btn');
    if (first) first.focus();
  });
}

/** 带输入框的确认弹层：用于「确认导入疑似重复」等需要留原因的场景。
 *  返回输入文本；取消返回 null。空文本由调用方校验。 */
function modalAsk({ title, message, placeholder = '', okText = '确认' }) {
  return new Promise((resolve) => {
    const wrap = document.createElement('div');
    wrap.className = 'mask';
    wrap.style.zIndex = '10001';
    wrap.innerHTML = `<div class="modal" role="dialog" aria-modal="true" style="max-width:460px">
      <div class="modal-head"><h2>${esc(title)}</h2></div>
      <div class="modal-body">
        <div style="line-height:1.7;margin-bottom:10px;white-space:pre-line">${esc(message)}</div>
        <textarea id="askText" rows="3" maxlength="200" placeholder="${esc(placeholder)}"
          style="width:100%;padding:8px 10px;border:1px solid var(--line);border-radius:8px;
          font:inherit;resize:vertical"></textarea>
      </div>
      <div class="modal-foot">
        <button type="button" class="btn" data-choice="cancel">取消</button>
        <button type="button" class="btn primary" data-choice="ok">${esc(okText)}</button>
      </div></div>`;
    const done = (v) => {
      document.removeEventListener('keydown', onKey);
      wrap.remove();
      resolve(v);
    };
    const onKey = (e) => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); done(null); }
    };
    wrap.addEventListener('click', (e) => {
      if (e.target === wrap) return;
      const btn = e.target.closest('[data-choice]');
      if (!btn) return;
      done(btn.dataset.choice === 'ok' ? (wrap.querySelector('#askText').value || '') : null);
    });
    document.addEventListener('keydown', onKey);
    document.body.appendChild(wrap);
    wrap.querySelector('#askText').focus();
  });
}

function docModal(dir, doc) {
  const isEdit = !!doc;
  const ccy0 = isEdit ? doc.currency_code : lastOf('ccy', S.boot.config.base_currency);
  const catDir = dir === 'AR' ? 'IN' : 'OUT';
  const cat0 = isEdit ? doc.category_id : lastOf('cat.' + dir, '');
  const d = doc || { doc_date: todayStr(), currency_code: ccy0, doc_status: 'DRAFT',
    partner_id: lastOf('partner.' + dir, ''), category_id: cat0 };
  const draftKey = 'doc.' + dir;
  const savedDraft = isEdit ? null : DraftStore.get(draftKey);
  const draftTime = savedDraft && savedDraft.updated_at
    ? new Date(savedDraft.updated_at).toLocaleString('zh-CN', { hour12: false }) : '';
  const draftBanner = savedDraft ? `<div id="draftBar" style="background:#fff8e6;border:1px solid #f0d79a;
      border-radius:8px;padding:10px 12px;margin-bottom:12px;display:flex;gap:10px;align-items:center;
      justify-content:space-between;flex-wrap:wrap">
      <div style="font-size:13px">检测到未完成的单据草稿（${esc(draftTime)}），是否恢复？</div>
      <div style="display:flex;gap:8px">
        <button type="button" class="btn sm primary" id="draftRestore">恢复草稿</button>
        <button type="button" class="btn sm" id="draftDiscard">重新填写</button>
      </div></div>` : '';
  const body = `${draftBanner}
    <div class="form">
      <div class="field"><label>往来单位 *</label>
        <select id="fPartner">${optPartners(d.partner_id, dir === 'AR' ? ['CUSTOMER', 'BOTH'] : ['SUPPLIER', 'BOTH', 'EMPLOYEE'])}</select></div>
      <div class="field"><label>业务日期 *</label><input type="date" id="fDate" value="${esc(d.doc_date)}"></div>
      <div class="field"><label>币种 *</label><select id="fCcy">${optCurrencies(d.currency_code)}</select></div>
      <div class="field"><label>金额（原币）*</label>
        <input id="fAmount" value="${isEdit ? esc(d.amount_orig_raw || d.amount_orig) : ''}" placeholder="0.00" inputmode="decimal"></div>
      <div class="field"><label>汇率（1 原币 = ? 本位币）</label>
        <div class="rate-row">
          <input id="fRate" value="${isEdit ? esc(d.rate) : ''}" placeholder="留空自动取当日汇率" inputmode="decimal">
          <select id="fRatePick" class="rate-pick" aria-label="选择参考汇率"><option value="">参考汇率</option></select>
        </div>
        <div class="hint" id="rateHint"></div></div>
      <div class="field"><label>到期日</label><input type="date" id="fDue" value="${esc(d.due_date || '')}">
        <div class="hint">留空按往来单位账期自动计算</div></div>
      <div class="field"><label>结算单号</label>
        <input id="fSettleNo" maxlength="64" value="${esc(d.settlement_no || '')}"
          placeholder="客户/供应商的结算单号，可留空">
        <div class="hint">用于和对方的结算单对账，可按此搜索</div></div>
      <div class="field full"><label>收支类别 <span class="muted small">（常用类别会显示在下方，可一键选择）</span></label>
        ${catFieldHtml(d.category_id, catDir)}</div>
      <div class="field full"><label>备注</label><input id="fRemark" value="${esc(d.remark || '')}"></div>
    </div>
    <div class="hint" style="margin-top:10px">金额按「应结总额（含税）」填写，不做价税分离。</div>`;

  modal({
    title: (isEdit ? '编辑' : '新建') + (dir === 'AR' ? '应收单' : '应付单'),
    body,
    foot: `<button class="btn" data-close>取消</button>
           <button class="btn" id="mDraft">存为草稿</button>
           <button class="btn primary" id="mOk">保存并确认</button>`,
    onOk: null,
    // 点遮罩不关闭；× / 取消 / Esc 都先走这里：有内容时二次确认
    maskClosable: false,
    beforeClose: () => guardClose(),
  });

  wireCatField(catDir);

  const syncRate = () => {
    const ccy = $('#fCcy').value, date = $('#fDate').value;
    if (ccy === S.boot.config.base_currency) {
      $('#fRate').value = '1'; $('#fRate').disabled = true;
      if ($('#fRatePick')) $('#fRatePick').hidden = true;
    } else {
      $('#fRate').disabled = false;
      if (!$('#fRate').dataset.touched) $('#fRate').value = latestRate(ccy, date);
      const pick = $('#fRatePick');
      if (pick) {
        pick.hidden = false;
        pick.innerHTML = `<option value="">参考汇率</option>${ratePickOptions(ccy, date)}`;
      }
    }
    $('#rateHint').textContent = ccy === S.boot.config.base_currency
      ? '本位币，汇率固定为 1'
      : `参考汇率（${date}）；可从右侧选择历史汇率，留空按当日汇率自动计算`;
  };
  $('#fCcy').onchange = syncRate;
  $('#fDate').onchange = syncRate;
  $('#fRate').addEventListener('input', (e) => { e.target.dataset.touched = '1'; });
  const rp = $('#fRatePick');
  if (rp) rp.onchange = () => {
    if (!rp.value) return;
    $('#fRate').value = rp.value;
    $('#fRate').dataset.touched = '1';
  };
  syncRate();

  // ---- 草稿 / 脏检查 / 关闭拦截 ----
  const FIELDS = ['fPartner', 'fDate', 'fCcy', 'fAmount', 'fRate', 'fDue',
    'fSettleNo', 'fCat', 'fRemark'];
  const snap = () => FIELDS.map((id) => {
    const el = $('#' + id);
    return el ? String(el.value) : '';
  }).join('\u0001');
  let baseSnapshot = snap();
  const isDirty = () => !isEdit && snap() !== baseSnapshot;

  const collect = () => {
    const fields = {};
    FIELDS.forEach((id) => {
      const el = $('#' + id);
      if (el) fields[id] = el.value;
    });
    return { fields, direction: dir };
  };
  const saveDraft = () => {
    if (isEdit || !isDirty()) return false;
    return DraftStore.set(draftKey, collect());
  };
  const clearDraft = () => DraftStore.remove(draftKey);

  const onUnload = (e) => {
    if (!isDirty()) return;
    e.preventDefault();
    e.returnValue = '';
  };
  const removeUnload = () => window.removeEventListener('beforeunload', onUnload);
  if (!isEdit) window.addEventListener('beforeunload', onUnload);

  // 自动暂存：输入/失焦后 2 秒防抖；存储失败静默，不阻塞填写
  let saveTimer = null;
  let closed = false;
  const scheduleSave = () => {
    if (isEdit || closed) return;
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      if (closed) return;
      try { saveDraft(); } catch { /* 存储不可用时不打断用户 */ }
    }, 2000);
  };
  const formEl = document.querySelector('#modalRoot .modal-body');
  if (formEl) {
    formEl.addEventListener('input', scheduleSave);
    formEl.addEventListener('change', scheduleSave);
    formEl.addEventListener('focusout', scheduleSave);
  }

  const restoreDraft = () => {
    if (!savedDraft) return;
    const missing = [];
    Object.entries(savedDraft.fields || {}).forEach(([id, v]) => {
      const el = $('#' + id);
      if (!el) return;
      if (el.tagName === 'SELECT') {
        const opt = [...el.options].find((o) => String(o.value) === String(v));
        if (opt) el.value = v;
        else missing.push(id === 'fCat' ? '收支类别' : id === 'fPartner' ? '往来单位' : id);
      } else {
        el.value = v;
      }
    });
    if ($('#fCcy') && $('#fCcy').value !== S.boot.config.base_currency) syncRate();
    const catSel = $('#fCat');
    if (catSel) catSel.dispatchEvent(new Event('change', { bubbles: true }));
    // 恢复后表单里已有内容：不再把快照对齐成"干净"，
    // 否则点取消会直接关闭、丢掉屏幕上的内容（草稿虽在，但用户无感知）。
    $('#draftBar')?.remove();
    if (missing.length) toast(`草稿已恢复；以下选项已失效，请重新选择：${missing.join('、')}`, true);
    else toast('草稿已恢复');
    scheduleSave();
  };
  if (savedDraft) {
    $('#draftRestore')?.addEventListener('click', restoreDraft);
    $('#draftDiscard')?.addEventListener('click', () => {
      clearDraft();
      $('#draftBar')?.remove();
      toast('已清除旧草稿');
    });
  }

  // 关闭确认：继续填写 / 暂存并关闭 / 放弃并关闭
  async function guardClose() {
    if (!isDirty()) { removeUnload(); return true; }
    const choice = await modalChoice({
      title: '单据尚未保存',
      message: '关闭后已填写内容将丢失。是否继续关闭？',
      options: [
        { v: 'resume', label: '继续填写', primary: true },
        { v: 'draft', label: '暂存并关闭' },
        { v: 'discard', label: '放弃并关闭' },
      ],
    });
    if (choice === 'resume' || choice === 'cancel') return false;
    if (choice === 'draft') {
      if (!saveDraft()) toast('暂存失败（浏览器存储不可用），请先不要关闭', true);
      else toast('已暂存草稿，下次新建可恢复');
    } else {
      clearDraft();
    }
    closed = true;
    clearTimeout(saveTimer);
    removeUnload();
    return true;
  }

  let submitting = false;
  let dupAcknowledged = false;
  const idemKey = newIdemKey();

  const submit = async (confirm) => {
    if (submitting) return;                 // 防双击：提交期间忽略重复点击
    const payload = {
      direction: dir,
      partner_id: Number($('#fPartner').value),
      doc_date: $('#fDate').value,
      due_date: $('#fDue').value || null,
      currency_code: $('#fCcy').value,
      amount_orig: $('#fAmount').value,
      rate: $('#fRate').value || null,
      category_id: Number($('#fCat').value) || null,
      remark: $('#fRemark').value,
      settlement_no: $('#fSettleNo').value.trim(),
      confirm,
    };
    if (!isEdit) payload.idempotency_key = idemKey;   // 同一次填写复用同一个键

    // 多标签页：另一个页面 30 秒内正在提交同类单据时先提示
    if (!isEdit) {
      try {
        const lockKey = 'books.submit.doc.' + dir;
        const lock = JSON.parse(localStorage.getItem(lockKey) || 'null');
        if (lock && lock.tab !== TAB_ID && Date.now() - lock.at < 30000) {
          const go = await modalChoice({
            title: '该单据正在其他页面提交',
            message: '检测到其他标签页刚提交过同类单据，继续可能产生重复。仍要提交吗？',
            options: [{ v: 'cancel', label: '取消', primary: true },
              { v: 'go', label: '仍要提交' }],
          });
          if (go !== 'go') return;
        }
        localStorage.setItem(lockKey, JSON.stringify({ tab: TAB_ID, at: Date.now() }));
      } catch { /* 存储不可用时不做多标签页拦截 */ }
    }

    // 疑似重复：同方向 + 同往来单位 + 同业务日期 + 同金额（仅提示，不阻断）
    if (!isEdit && !dupAcknowledged && payload.amount_orig && payload.partner_id) {
      try {
        const dup = await api(`/docs/duplicates?direction=${dir}`
          + `&partner_id=${payload.partner_id}&doc_date=${encodeURIComponent(payload.doc_date)}`
          + `&amount_orig=${encodeURIComponent(payload.amount_orig)}`);
        if (Array.isArray(dup) && dup.length) {
          const first = dup[0];
          const choice = await modalChoice({
            title: '检测到可能重复的单据',
            message: `单号 ${first.doc_no}（${first.doc_date}，金额 ${first.amount_orig}），是否查看？`,
            options: [{ v: 'view', label: '查看已有单据' },
              { v: 'create', label: '仍要创建', primary: true },
              { v: 'cancel', label: '取消' }],
          });
          if (choice === 'view') {
            closeModal();
            S.q = first.doc_no;
            location.hash = dir === 'AR' ? '#/ar' : '#/ap';
            return;
          }
          if (choice !== 'create') return;
          dupAcknowledged = true;
        }
      } catch { /* 检测接口失败不阻塞提交，后端唯一索引仍兜底 */ }
    }

    submitting = true;
    const draftBtn = $('#mDraft'), okBtn = $('#mOk');
    const okLabel = okBtn ? okBtn.innerHTML : '';
    [draftBtn, okBtn].forEach((b) => { if (b) b.disabled = true; });
    if (okBtn) okBtn.textContent = '提交中…';
    try {
      if (isEdit) await api(`/docs/${doc.id}`, 'PUT', payload);
      else await api('/docs', 'POST', payload);
      remember('partner.' + dir, payload.partner_id);
      remember('ccy', payload.currency_code);
      if (payload.category_id) remember('cat.' + dir, payload.category_id);
      clearDraft();                       // 成功后清草稿，避免恢复后重复提交
      closed = true;
      clearTimeout(saveTimer);
      removeUnload();
      closeModal();
      toast(confirm ? '已保存并确认' : '已存为草稿');
      await refresh();
    } catch (e) {
      toast(e.message, true);
      submitting = false;
      [draftBtn, okBtn].forEach((b) => { if (b) b.disabled = false; });
      if (okBtn) okBtn.innerHTML = okLabel;
    }
  };
  $('#mDraft').onclick = () => { submit(false); };
  $('#mOk').onclick = () => { submit(true); };
}

function settleModal(doc) {
  const isAR = doc.direction === 'AR';
  const sameCcy = S.boot.accounts.filter((a) => a.currency_code === doc.currency_code);
  const defAcc = sameCcy.length ? sameCcy[0].id : S.boot.accounts[0].id;
  const body = `
    <div style="background:#f7f9fd;border:1px solid var(--line);border-radius:8px;padding:12px;margin-bottom:14px">
      <div style="display:flex;justify-content:space-between;font-size:12.5px">
        <span class="muted">${esc(doc.doc_no)} · ${esc(doc.partner_name)}</span>
        <span class="tag t-blue">未结 ${doc.currency_code} ${num(doc.outstanding_orig, doc.dp)}</span>
      </div>
    </div>
    <div class="form">
      <div class="field"><label>${isAR ? '收款' : '付款'}账户 *</label>
        <select id="fAcc">${optAccounts(defAcc)}</select></div>
      <div class="field"><label>${isAR ? '收款' : '付款'}日期 *</label>
        <input type="date" id="fDate" value="${todayStr()}"></div>
      <div class="field"><label>本次核销金额（${doc.currency_code}）*</label>
        <input id="fAmt" value="${doc.outstanding_orig}" inputmode="decimal"></div>
      <div class="field" id="settleWrap" style="display:none"><label>实收/实付金额（账户币种）*</label>
        <input id="fSettle" placeholder="结汇后的实际到账金额" inputmode="decimal">
        <div class="hint warn">账户币种与单据币种不同，按结汇处理，差额计入汇兑损益</div>
        <label class="small muted" style="display:flex;gap:6px;margin-top:6px;align-items:flex-start">
          <input type="checkbox" id="fFxConfirm" style="margin-top:2px">
          <span>我确认按此到账金额结算（与单据汇率偏离较大时需勾选）</span></label></div>
      ${isAR ? '' : `<div class="field"><label>付款方银行账户</label>
        <input id="fPayerBank" maxlength="128" placeholder="可留空，或从该单位已登记账号中填写"></div>`}
      <div class="field full"><label>备注</label><input id="fRemark" placeholder="选填"></div>
    </div>`;
  modal({
    title: isAR ? '登记收款并核销' : '登记付款并核销', body, okText: '确认核销',
    onOk: async () => {
      const acc = S.boot.accounts.find((a) => a.id == $('#fAcc').value);
      const cross = acc.currency_code !== doc.currency_code;
      const amt = Number($('#fAmt').value);
      if (!isFinite(amt) || amt <= 0) throw new Error('核销金额必须是大于 0 的数字');
      if (cross) {
        const sa = Number($('#fSettle').value);
        if (!isFinite(sa) || sa <= 0) throw new Error('跨币种需填写大于 0 的实收/实付金额');
      }
      const payload = {
        txn_type: isAR ? 'RECEIPT' : 'PAYMENT',
        partner_id: doc.partner_id,
        account_id: acc.id,
        txn_date: $('#fDate').value,
        currency_code: acc.currency_code,
        amount_orig: cross ? $('#fSettle').value : amt,
        remark: $('#fRemark').value || `${doc.doc_no} ${isAR ? '收款' : '付款'}`,
        payer_bank_account: isAR ? null : ($('#fPayerBank') ? $('#fPayerBank').value.trim() : null),
        allocations: [{ doc_id: doc.id, amount: amt,
          settle_amount: cross ? $('#fSettle').value : null,
          confirm_fx: cross ? !!($('#fFxConfirm') && $('#fFxConfirm').checked) : false }],
      };
      await api('/txns', 'POST', payload);
      toast('已核销');
    },
  });
  const sync = () => {
    const acc = S.boot.accounts.find((a) => a.id == $('#fAcc').value);
    const cross = acc.currency_code !== doc.currency_code;
    $('#settleWrap').style.display = cross ? '' : 'none';
    if (cross) $('#fSettle').value = (Number($('#fAmt').value) * Number(doc.rate) / Number(latestRate(acc.currency_code))).toFixed(2);
  };
  $('#fAcc').onchange = sync;
  $('#fAmt').oninput = sync;
  sync();
}

function invoiceForDocModal(doc) {
  const invIdem = newIdemKey();
  const body = `
    <div style="background:#f7f9fd;border:1px solid var(--line);border-radius:8px;padding:12px;margin-bottom:14px">
      <div style="display:flex;justify-content:space-between;font-size:12.5px">
        <span class="muted">${esc(doc.doc_no)} · ${esc(doc.partner_name)}</span>
        <span class="tag t-amber">未开票 ${doc.currency_code} ${num(doc.uninvoiced_orig, doc.dp)}</span>
      </div>
    </div>
    <div class="form">
      <div class="field"><label>发票号码 *</label><input id="fNo" placeholder="如 24417000000123456789"></div>
      <div class="field"><label>开票日期 *</label><input type="date" id="fDate" value="${todayStr()}"></div>
      <div class="field"><label>开票金额（${doc.currency_code}）*</label>
        <input id="fAmt" value="${doc.uninvoiced_orig}" inputmode="decimal"></div>
      <div class="field"><label>其中税额（仅登记）</label><input id="fTax" placeholder="0.00" inputmode="decimal"></div>
      <div class="field full"><label>备注</label><input id="fRemark" placeholder="选填"></div>
    </div>`;
  modal({
    title: '登记发票并关联', body, okText: '保存并关联',
    onOk: async () => {
      await api('/invoices', 'POST', {
        idempotency_key: invIdem,
        invoice_no: $('#fNo').value.trim(),
        invoice_type: doc.direction === 'AR' ? 'OUTPUT' : 'INPUT',
        partner_id: doc.partner_id,
        invoice_date: $('#fDate').value,
        currency_code: doc.currency_code,
        amount_orig: $('#fAmt').value,
        tax_amount_orig: $('#fTax').value || 0,
        remark: $('#fRemark').value,
        links: [{ doc_id: doc.id, amount: $('#fAmt').value }],
      });
      toast('发票已登记并关联');
    },
  });
}

/* ---------------- 资金流水 ---------------- */
async function viewCash() {
  const f = S.cashFilter;
  // v3.5.9：筛选下推到服务端（后端已支持 type/unalloc），不再用前端 list.filter，
  // 否则分页与总数仍是未筛选口径，会出现"筛选后 0 条却写 100/共 500"。
  const extra = f === 'UNALLOC' ? '&unalloc=1' : f === 'all' ? '' : '&type=' + f;
  const pageNo = S.page.cash || 1;
  const page = await apiList(`/txns?limit=100&offset=${(pageNo - 1) * 100}${extra}`
    + `${rangeQS('cash')}${S.cashQ ? '&q=' + encodeURIComponent(S.cashQ) : ''}`
    + `${S.cashAccount ? '&account_id=' + encodeURIComponent(S.cashAccount) : ''}`
    + `${S.cashMin ? '&amount_min=' + encodeURIComponent(S.cashMin) : ''}`
    + `${S.cashMax ? '&amount_max=' + encodeURIComponent(S.cashMax) : ''}`);
  const list = page.items;
  const rows = list.map((t) => {
    const allocs = t.allocations.map((a) =>
      `<span class="pill">${esc(a.doc_no)} ${num(a.amount, t.dp)}
        ${can('APPROVER') ? `<button type="button" class="linkish" data-act="unalloc" data-id="${a.id}" title="撤销这笔核销">${icon('close', 12)}</button>` : ''}</span>`).join(' ');
    const needAlloc = ['RECEIPT', 'PAYMENT'].includes(t.txn_type);
    const isVoid = t.status === 'VOID';
    // 已作废的收付款单不能再核销、编辑或重复作废；状态以服务端返回为准，
    // 列表刷新/重新加载后按钮自然同步，不依赖内存标记。
    const editable = !isVoid && Number(t.allocated_orig) === 0;
    const allocCell = isVoid
      ? '<span class="muted small">已作废</span>'
      : (allocs || (needAlloc ? '<span class="muted small">未核销</span>' : '<span class="muted small">—</span>'));
    return `<tr>
      <td><div class="mono" style="font-weight:600">${esc(t.doc_no)}</div>
          <div class="muted small">${esc(t.txn_date)}</div></td>
      <td><span class="tag ${t.txn_type === 'RECEIPT' ? 't-green' : t.txn_type === 'PAYMENT' ? 't-violet' : 't-gray'}">
          ${esc(TXN_TYPE[t.txn_type] || t.txn_type)}</span></td>
      <td>${esc(t.partner_name || '-')}<div class="muted small">${esc(t.account_name)}${t.to_account_name ? ' → ' + esc(t.to_account_name) : ''}</div></td>
      <td class="num" style="font-weight:600;color:${Number(t.amount_orig) < 0 ? 'var(--red)' : 'var(--ink)'}">
        ${esc(t.currency_code)} ${num(t.amount_orig, t.dp)}
        <span class="rate">≈ ${num(t.amount_base)}</span></td>
      <td>${allocCell}
          ${Number(t.fx_diff_base) !== 0 ? `<div class="muted small">汇兑损益 ${num(t.fx_diff_base)}</div>` : ''}</td>
      <td class="muted small">${t.payer_bank_account ? esc(t.payer_bank_account) : '<span class="muted">—</span>'}</td>
      <td class="muted small">${esc(t.remark || '')}</td>
      <td style="white-space:nowrap">
        ${!isVoid && needAlloc && Number(t.unallocated_orig) > 0
      ? `<button class="btn sm" data-act="alloc" data-id="${t.id}">${icon('link', 14)}核销</button>` : ''}
        ${editable ? `<button class="btn sm" data-act="edit-txn" data-id="${t.id}">${icon('pencil', 14)}编辑</button>` : ''}
        ${editable && can('APPROVER')
      ? `<button class="btn sm danger" data-act="void-txn" data-id="${t.id}"
          data-no="${esc(t.doc_no)}">${icon('trash', 14)}作废</button>` : ''}
      </td></tr>`;
  }).join('');

  $('#view').innerHTML = `
    <div class="page-head">
      <div><h1>资金流水</h1><p>所有钱的进出都在这里，未核销的部分即为预收 / 预付</p></div>
      <div style="display:flex;gap:8px">
        <button class="btn" data-act="new-txn" data-type="OTHER">${icon('plus', 16)}其他收支</button>
        <button class="btn" data-act="new-txn" data-type="TRANSFER">${icon('plus', 16)}转账</button>
        <button class="btn" data-act="new-txn" data-type="PAYMENT">${icon('plus', 16)}付款</button>
        <button class="btn primary" data-act="new-txn" data-type="RECEIPT">${icon('plus', 16)}收款</button>
      </div>
    </div>
    <div style="margin-bottom:10px">${rangeBar('cash')}</div>
    <div class="toolbar">
      <div class="seg">
        ${[['all', '全部'], ['RECEIPT', '收款'], ['PAYMENT', '付款'], ['OTHER', '其他收支'],
      ['UNALLOC', '未核销']]
      .map(([k, t]) => `<button class="${f === k ? 'on' : ''}" data-act="cash-filter" data-v="${k}">${t}</button>`).join('')}
      </div>
      <div class="spacer"></div>
      <input id="cashQ" class="date-in" style="width:170px" placeholder="单号 / 单位 / 备注 / 付款账号"
        value="${esc(S.cashQ || '')}" aria-label="搜索流水">
      <select id="cashAcc" class="date-in" style="width:auto" aria-label="资金账户">
        <option value="">全部账户</option>
        ${S.boot.accounts.map((a) => `<option value="${a.id}" ${String(S.cashAccount) === String(a.id) ? 'selected' : ''}>${esc(a.name)}</option>`).join('')}
      </select>
      <input id="cashMin" class="date-in" style="width:90px" placeholder="金额≥"
        value="${esc(S.cashMin || '')}" inputmode="decimal">
      <input id="cashMax" class="date-in" style="width:90px" placeholder="金额≤"
        value="${esc(S.cashMax || '')}" inputmode="decimal">
      <button class="btn sm" data-act="cash-search">查询</button>
      ${S.cashQ || S.cashAccount || S.cashMin || S.cashMax
      ? '<button class="btn sm" data-act="cash-search-clear">清除</button>' : ''}
      <button class="btn sm" data-act="export-current" data-kind="TXN">导出当前筛选</button>
      <span class="muted small">当前显示 ${list.length} / 共 ${page.total} 笔</span>
    </div>
    <div class="tbl-wrap"><table><thead><tr>
      <th>单号 / 日期</th><th>类型</th><th>往来 / 账户</th><th class="num">金额</th>
      <th>核销单据</th><th>付款方账户</th><th>备注</th><th>操作</th>
    </tr></thead><tbody>${rows || `<tr><td colspan="8"><div class="empty">暂无流水</div></td></tr>`}</tbody></table></div>
    ${pagerHtml(list.length, page.total, 'cash')}`;
}

const TXN_PARTNER_TYPES = {
  RECEIPT: ['CUSTOMER', 'BOTH'],
  PAYMENT: ['SUPPLIER', 'BOTH', 'EMPLOYEE'],
};

/** 往来单位下拉：主列表按类型过滤，其余放进「退款/往来调整」分组，避免误选又不堵死退款 */
function partnerOptionsFor(sel, t) {
  const allowed = TXN_PARTNER_TYPES[t];
  if (!allowed) return optPartners(sel);
  const pick = (p) => `<option value="${p.id}" ${p.id == sel ? 'selected' : ''}>${esc(p.name)}</option>`;
  const primary = S.boot.partners.filter((p) => allowed.includes(p.partner_type)).map(pick).join('');
  const others = S.boot.partners.filter((p) => !allowed.includes(p.partner_type)).map(pick).join('');
  return primary + (others ? `<optgroup label="其他往来单位（退款 / 往来调整）">${others}</optgroup>` : '');
}

function txnModal(type, txn) {
  const idemKey = newIdemKey();
  const isEdit = !!txn;
  const t0 = isEdit ? txn.txn_type : type;
  // REFUND 类型后端保留，但库里触发器只允许 OTHER 记负数，暂不开放前端入口；
  // 退款场景请用「其他收支」负数登记（见版本说明 v3.5.10）。
  const types = ['RECEIPT', 'PAYMENT', 'OTHER', 'TRANSFER'];
  const needCat = (t) => t === 'OTHER' || t === 'REFUND';
  const body = `
    <div class="form">
      <div class="field"><label>类型 *</label>
        <select id="fType" ${isEdit ? 'disabled' : ''}>
          ${types.map((t) =>
    `<option value="${t}" ${t === t0 ? 'selected' : ''}>${TXN_TYPE[t]}</option>`).join('')}
        </select>${isEdit ? '<div class="hint">类型不可修改，如需变更请作废后重录</div>' : ''}</div>
      <div class="field"><label>日期 *</label>
        <input type="date" id="fDate" value="${esc(isEdit ? txn.txn_date : todayStr())}"></div>
      <div class="field"><label>往来单位</label>
        <select id="fPartner"><option value="">—</option>
          ${partnerOptionsFor(isEdit ? txn.partner_id : '', t0)}</select>
        <label class="small muted" id="crossWrap" style="display:none;gap:6px;margin-top:6px;align-items:flex-start">
          <input type="checkbox" id="fCross" style="margin-top:2px">
          <span>跨类型往来（退款 / 往来调整），我确认这不是选错了单位</span></label></div>
      <div class="field"><label>资金账户 *</label>
        <select id="fAcc">${optAccounts(isEdit ? txn.account_id : lastOf('account', ''))}</select></div>
      <div class="field" id="toAccWrap" style="display:none"><label>转入账户 *</label>
        <select id="fToAcc">${optAccounts(isEdit ? txn.to_account_id : '')}</select>
        <div class="hint">转出与转入账户币种需一致</div></div>
      <div class="field" id="payerBankWrap" style="display:none"><label>付款方银行账户</label>
        <input id="fPayerBank" list="payerBankList" maxlength="128"
          value="${esc(isEdit && txn.payer_bank_account ? txn.payer_bank_account : '')}"
          placeholder="如 招商银行 6225 **** 8891">
        <datalist id="payerBankList"></datalist>
        <div class="hint">可从该往来单位已登记的账号中选，也可直接填写</div></div>
      <div class="field"><label>金额 *</label>
        <input id="fAmt" inputmode="decimal"
          value="${esc(isEdit ? (txn.amount_orig_raw || txn.amount_orig) : '')}"
          placeholder="0.00">
        <div class="hint" id="amtHint"></div></div>
      <div class="field full" id="catWrap"><label>收支类别
          <span class="muted small">（收入填正数、支出填负数；类别方向需与金额一致）</span></label>
        ${catFieldHtml(isEdit ? txn.category_id : lastOf('cat.OTHER', ''), '')}</div>
      <div class="field full"><label>备注</label>
        <input id="fRemark" value="${esc(isEdit ? (txn.remark || '') : '')}" placeholder="选填"></div>
    </div>`;
  modal({
    title: (isEdit ? '编辑' : '登记') + (TXN_TYPE[t0] || '流水'),
    body, okText: '保存',
    onOk: async () => {
      const acc = S.boot.accounts.find((a) => a.id == $('#fAcc').value);
      if (!acc) throw new Error('请选择资金账户');
      const t = $('#fType').value;
      const rawAmt = ($('#fAmt').value || '').trim();
      if (!rawAmt || !isFinite(Number(rawAmt)) || Number(rawAmt) === 0) {
        throw new Error('金额必须是有效数字且不为 0');
      }
      let toAcc = null;
      if (t === 'TRANSFER') {
        toAcc = S.boot.accounts.find((a) => a.id == $('#fToAcc').value);
        if (!toAcc) throw new Error('请选择转入账户');
        if (toAcc.id === acc.id) throw new Error('转出与转入账户不能相同');
        if (toAcc.currency_code !== acc.currency_code) throw new Error('转出与转入账户币种需一致');
      }
      const pid = Number($('#fPartner').value) || null;
      const p = S.boot.partners.find((x) => x.id === pid);
      const allowed = TXN_PARTNER_TYPES[t];
      const cross = allowed && p && !allowed.includes(p.partner_type);
      if (cross && !($('#fCross') && $('#fCross').checked)) {
        throw new Error('该往来单位类型与本次' + TXN_TYPE[t] + '不符；如属退款/往来调整，请勾选「跨类型往来」');
      }
      const payload = {
        txn_type: t,
        partner_id: pid,
        account_id: acc.id,
        to_account_id: toAcc ? toAcc.id : null,
        txn_date: $('#fDate').value,
        currency_code: acc.currency_code,
        amount_orig: rawAmt,
        category_id: needCat(t) && $('#fCat') ? (Number($('#fCat').value) || null) : null,
        remark: $('#fRemark').value,
        payer_bank_account: t === 'PAYMENT' ? $('#fPayerBank').value.trim() : null,
        allow_cross_type: cross ? 1 : 0,
      };
      if (!isEdit) payload.idempotency_key = idemKey;   // 重试复用同一键
      if (isEdit) await api(`/txns/${txn.id}`, 'PUT', payload);
      else await api('/txns', 'POST', payload);
      remember('account', acc.id);
      if (needCat(t) && payload.category_id) remember('cat.OTHER', payload.category_id);
      toast(isEdit ? '已保存' : '已登记');
    },
  });
  // 类别字段始终渲染（按类型显隐），这里统一绑一次事件
  wireCatField('');
  const loadPayerBanks = async () => {
    const pid = Number($('#fPartner').value);
    const dl = $('#payerBankList');
    if (!dl) return;
    dl.innerHTML = '';
    if (!pid) return;
    try {
      const list = await api(`/partners/${pid}/bank-accounts`);
      dl.innerHTML = list.map((b) => {
        const label = `${b.bank_name || ''} ${b.account_no}`.trim();
        return `<option value="${esc(label)}">${esc(b.account_name || '')}</option>`;
      }).join('');
    } catch { /* 没有账号或无权查看时静默降级为手填 */ }
  };
  const syncCross = () => {
    const t = $('#fType').value;
    const pid = Number($('#fPartner').value);
    const p = S.boot.partners.find((x) => x.id === pid);
    const allowed = TXN_PARTNER_TYPES[t];
    const wrap = $('#crossWrap');
    const cross = allowed && p && !allowed.includes(p.partner_type);
    if (wrap) wrap.style.display = cross ? 'flex' : 'none';
    if (!cross && $('#fCross')) $('#fCross').checked = false;
  };
  $('#fPartner').onchange = () => { loadPayerBanks(); syncCross(); };
  loadPayerBanks();

  const syncType = () => {
    const t = $('#fType').value;
    $('#toAccWrap').style.display = t === 'TRANSFER' ? '' : 'none';
    const pb = $('#payerBankWrap');
    if (pb) pb.style.display = t === 'PAYMENT' ? '' : 'none';
    const cw = $('#catWrap');
    if (cw) cw.style.display = needCat(t) ? '' : 'none';
    $('#fPartner').closest('.field').style.opacity = t === 'TRANSFER' ? '.4' : '1';
    const hints = {
      RECEIPT: '收款填正数；分类由对应应收单承担',
      PAYMENT: '付款填正数；分类由对应应付单承担',
      TRANSFER: '转账填正数，账户间划转不影响收支',
      OTHER: '收入填正数，支出填负数；类别方向需与金额一致',
    };
    const h = $('#amtHint');
    if (h) h.textContent = hints[t] || '';
    syncCross();
  };
  $('#fType').onchange = () => {
    $('#fPartner').innerHTML = `<option value="">—</option>` + partnerOptionsFor('', $('#fType').value);
    syncType();
  };
  syncType();
}

async function allocModal(txn) {
  const dir = txn.txn_type === 'RECEIPT' ? 'AR' : 'AP';
  // v3.5.10：带 partner_id 取数，避免单据多时前 100 条里没有目标单位的单据
  const docs = (await api(`/docs?direction=${dir}&open=1&limit=500`
    + (txn.partner_id ? `&partner_id=${txn.partner_id}` : '')))
    .filter((d) => d.partner_id === txn.partner_id || !txn.partner_id);
  const body = `
    <div style="background:#f7f9fd;border:1px solid var(--line);border-radius:8px;padding:12px;margin-bottom:14px;
      display:flex;justify-content:space-between;font-size:12.5px">
      <span class="muted">${esc(txn.doc_no)} · ${esc(txn.partner_name || '无往来单位')}</span>
      <span class="tag t-blue">可核销 ${txn.currency_code} ${num(txn.unallocated_orig, txn.dp)}</span>
    </div>
    <div class="form">
      <div class="field full"><label>选择单据 *</label>
        <select id="fDoc">${docs.map((d) => `<option value="${d.id}" data-ccy="${d.currency_code}"
          data-out="${d.outstanding_orig}" data-rate="${d.rate}">
          ${esc(d.doc_no)} · ${esc(d.partner_name)} · ${esc(d.currency_code)} ${num(d.outstanding_orig, d.dp)} 未结</option>`).join('')}</select>
        ${docs.length ? '' : '<div class="hint warn">没有可核销的单据，请先创建应收/应付单</div>'}</div>
      <div class="field"><label>核销金额（单据币种）*</label><input id="fAmt" inputmode="decimal"></div>
      <div class="field" id="settleWrap" style="display:none"><label>实收/实付金额（${txn.currency_code}）*</label>
        <input id="fSettle" inputmode="decimal">
        <label class="small muted" style="display:flex;gap:6px;margin-top:6px;align-items:flex-start">
          <input type="checkbox" id="fFxConfirm" style="margin-top:2px">
          <span>我确认按此到账金额结算（与单据汇率偏离较大时需勾选）</span></label></div>
    </div>`;
  modal({
    title: '核销到单据', body, okText: '确认核销',
    onOk: async () => {
      const o = $('#fDoc').selectedOptions[0];
      if (!o) throw new Error('没有可核销单据');
      const cross = o.dataset.ccy !== txn.currency_code;
      await api(`/txns/${txn.id}/allocate`, 'POST', {
        doc_id: Number($('#fDoc').value),
        amount: $('#fAmt').value,
        settle_amount: cross ? $('#fSettle').value : null,
        confirm_fx: cross ? !!($('#fFxConfirm') && $('#fFxConfirm').checked) : false,
      });
      toast('已核销');
    },
  });
  const sync = () => {
    const o = $('#fDoc').selectedOptions[0];
    if (!o) return;
    $('#fAmt').value = o.dataset.out;
    const cross = o.dataset.ccy !== txn.currency_code;
    $('#settleWrap').style.display = cross ? '' : 'none';
    if (cross) $('#fSettle').value = txn.unallocated_orig;
  };
  $('#fDoc').onchange = sync;
  sync();
}

/* ---------------- 发票 ---------------- */
async function viewInvoice() {
  const f = S.invFilter;
  const q = S.invQ || '';
  // v3.5.9：type/日期/q 全部下推；统计卡改由 /invoices?stats=1 按筛选后口径返回，
  // 不再对"当前页未过滤列表"求和（原来会出现进项合计为 0、张数偏小）。
  const qs = (q ? '&q=' + encodeURIComponent(q) : '') + rangeQS('inv');
  const [page, stats] = await Promise.all([
    apiList(`/invoices?limit=100&offset=${((S.page.inv || 1) - 1) * 100}&type=${f}${qs}`),
    api('/invoices?stats=1' + qs).catch(() => null),
  ]);
  const list = page.items;
  const rows = list.map((i) => `
    <tr>
      <td><div class="mono" style="font-weight:600">${esc(i.invoice_no)}
          ${i.attach_count ? `<span class="clip">${icon('paperclip', 12)}${i.attach_count}</span>` : ''}</div>
          <div class="muted small">${esc(i.invoice_date)}</div></td>
      <td class="mono small">${i.settlement_no ? esc(i.settlement_no) : '<span class="muted">—</span>'}</td>
      <td>${esc(i.partner_name)}</td>
      <td class="num">${esc(i.currency_code)} ${num(i.amount_orig, i.dp)}
          <span class="rate">≈ ${num(i.amount_base)}</span></td>
      <td class="num">${num(i.linked_orig, i.dp)}<span class="rate">${i.doc_count} 张单据</span></td>
      <td class="num">${num(i.unlinked_orig, i.dp)}</td>
      <td>${i.status === 'VALID' ? '<span class="tag t-green">有效</span>'
      : '<span class="tag t-gray">已作废</span>'}</td>
      <td style="white-space:nowrap">
        ${i.status === 'VALID' && Number(i.unlinked_orig) > 0
      ? `<button class="btn sm primary" data-act="inv-recommend" data-id="${i.id}">${icon('search', 14)}智能推荐</button>
         <button class="btn sm" data-act="inv-link" data-id="${i.id}">${icon('link', 14)}手动关联</button>` : ''}
        ${i.doc_count > 0
      ? `<button class="btn sm" data-act="inv-links" data-id="${i.id}">${icon('link', 14)}关联明细</button>` : ''}
        <button class="btn sm" data-act="attach" data-biz="INVOICE" data-id="${i.id}"
          data-title="${esc(i.invoice_no)}">${icon('paperclip', 14)}附件</button>
        ${i.status === 'VALID' && !i.doc_count
      ? `<button class="btn sm" data-act="edit-invoice" data-id="${i.id}">${icon('pencil', 14)}编辑</button>` : ''}
        ${i.status === 'VALID' && can('APPROVER')
      ? `<button class="btn sm danger" data-act="inv-void" data-id="${i.id}">${icon('trash', 14)}作废</button>` : ''}
      </td></tr>`).join('');

  const st = stats || { OUTPUT: { count: 0, amount_base: '0', unlinked_base: '0' },
    INPUT: { count: 0, amount_base: '0', unlinked_base: '0' } };
  const sumOut = Number(st.OUTPUT.amount_base || 0);
  const sumIn = Number(st.INPUT.amount_base || 0);
  const sumUnlinked = Number(st.OUTPUT.unlinked_base || 0) + Number(st.INPUT.unlinked_base || 0);
  const invCount = Number(st.OUTPUT.count_all != null ? st.OUTPUT.count_all : st.OUTPUT.count || 0)
    + Number(st.INPUT.count_all != null ? st.INPUT.count_all : st.INPUT.count || 0);

  $('#view').innerHTML = `
    <div class="page-head">
      <div><h1>发票登记</h1><p>只做登记与业务关联，不涉及税务申报</p></div>
      <div style="display:flex;gap:8px">
        <button class="btn" data-act="inv-link-history">${icon('search', 16)}关联历史</button>
        <button class="btn primary" data-act="new-invoice" data-type="${f}">${icon('plus', 16)}登记发票</button>
      </div>
    </div>
    <div class="grid g4" style="margin-bottom:14px">
      <div class="stat"><div class="lbl">销项发票合计（有效·筛选范围）</div><div class="val">${money(sumOut)}</div></div>
      <div class="stat"><div class="lbl">进项发票合计（有效·筛选范围）</div><div class="val">${money(sumIn)}</div></div>
      <div class="stat"><div class="lbl">待关联金额（筛选范围）</div>
        <div class="val">${money(sumUnlinked)}</div></div>
      <div class="stat"><div class="lbl">发票张数（含作废·筛选范围）</div><div class="val">${invCount} 张</div></div>
    </div>
    <div style="margin-bottom:10px">${rangeBar('inv')}</div>
    <div class="toolbar">
      <div class="seg">
        <button class="${f === 'OUTPUT' ? 'on' : ''}" data-act="inv-filter" data-v="OUTPUT">销项发票</button>
        <button class="${f === 'INPUT' ? 'on' : ''}" data-act="inv-filter" data-v="INPUT">进项发票</button>
      </div>
      <div style="display:flex;gap:6px;margin-left:10px;align-items:center">
        <input id="invQ" class="date-in" style="width:200px" value="${esc(q)}"
          placeholder="发票号 / 结算单号 / 往来单位" aria-label="搜索发票">
        <button class="btn sm" data-act="inv-search">${icon('search', 14)}搜索</button>
        ${q ? '<button class="btn sm" data-act="inv-search-clear">清除</button>' : ''}
        <button class="btn sm" data-act="export-current" data-kind="INVOICE">导出当前筛选</button>
      </div>
    </div>
    <div class="tbl-wrap"><table><thead><tr>
      <th>发票号码 / 日期</th><th>结算单号</th><th>往来单位</th><th class="num">价税合计</th>
      <th class="num">已关联</th><th class="num">未关联</th><th>状态</th><th>操作</th>
    </tr></thead><tbody>${rows || `<tr><td colspan="8"><div class="empty">暂无发票</div></td></tr>`}</tbody></table></div>
    ${pagerHtml(list.length, page.total, 'inv')}`;
}

function invoiceModal(type, inv) {
  const isEdit = !!inv;
  const invIdem = isEdit ? null : newIdemKey();
  const v = (x) => esc(x == null ? '' : x);
  const body = `
    <div class="form">
      <div class="field"><label>发票类型 *</label>
        <select id="fType">
          <option value="OUTPUT" ${(isEdit ? inv.invoice_type : type) === 'OUTPUT' ? 'selected' : ''}>销项（开给客户）</option>
          <option value="INPUT" ${(isEdit ? inv.invoice_type : type) === 'INPUT' ? 'selected' : ''}>进项（供应商开给我们）</option>
        </select></div>
      <div class="field"><label>发票号码 *</label><input id="fNo" maxlength="32"
        value="${v(isEdit ? inv.invoice_no : '')}" placeholder="20 位发票号码"></div>
      <div class="field"><label>往来单位 *</label><select id="fPartner">
        ${optPartners(isEdit ? inv.partner_id : null)}</select></div>
      <div class="field"><label>开票日期 *</label><input type="date" id="fDate"
        value="${v(isEdit ? inv.invoice_date : todayStr())}"></div>
      <div class="field"><label>币种 *</label><select id="fCcy">
        ${optCurrencies(isEdit ? inv.currency_code : 'CNY')}</select></div>
      <div class="field"><label>价税合计 *</label><input id="fAmt" placeholder="0.00"
        inputmode="decimal" value="${v(isEdit ? inv.amount_orig : '')}"></div>
      <div class="field"><label>其中税额（仅登记）</label><input id="fTax" placeholder="0.00"
        inputmode="decimal" value="${v(isEdit ? inv.tax_amount_orig : '')}"></div>
      <div class="field"><label>结算单号</label>
        <input id="fSettleNo" maxlength="64" placeholder="对方结算单号，可留空"
          value="${v(isEdit ? inv.settlement_no : '')}">
        <div class="hint">列表、详情与搜索都按同一字段匹配</div></div>
      <div class="field"><label>备注</label><input id="fRemark"
        value="${v(isEdit ? (inv.remark || '') : '')}"></div>
    </div>`;
  modal({
    title: isEdit ? '编辑发票' : '登记发票', body, okText: '保存',
    onOk: async () => {
      const payload = {
        invoice_no: $('#fNo').value.trim(),
        invoice_type: $('#fType').value,
        partner_id: Number($('#fPartner').value),
        invoice_date: $('#fDate').value,
        currency_code: $('#fCcy').value,
        amount_orig: $('#fAmt').value,
        tax_amount_orig: $('#fTax').value || 0,
        settlement_no: $('#fSettleNo').value.trim(),
        remark: $('#fRemark').value,
      };
      if (isEdit) await api(`/invoices/${inv.id}`, 'PUT', payload);
      else {
        payload.idempotency_key = invIdem;
        await api('/invoices', 'POST', payload);
      }
      toast(isEdit ? '发票已更新' : '发票已登记，可后续关联单据');
    },
  });
}

async function invLinkModal(inv) {
  const dir = inv.invoice_type === 'OUTPUT' ? 'AR' : 'AP';
  const docs = (await api(`/docs?direction=${dir}&uninvoiced=1`))
    .filter((d) => d.currency_code === inv.currency_code && d.partner_id === inv.partner_id);
  const body = `
    <div style="background:#f7f9fd;border:1px solid var(--line);border-radius:8px;padding:12px;margin-bottom:14px;
      display:flex;justify-content:space-between;font-size:12.5px">
      <span class="muted">${esc(inv.invoice_no)} · ${esc(inv.partner_name)}</span>
      <span class="tag t-blue">可关联 ${inv.currency_code} ${num(inv.unlinked_orig, inv.dp)}</span>
    </div>
    <div class="form">
      <div class="field full"><label>关联单据 *</label>
        <select id="fDoc">${docs.map((d) => `<option value="${d.id}" data-un="${d.uninvoiced_orig}">
          ${esc(d.doc_no)} · ${esc(d.doc_date)} · 未开票 ${num(d.uninvoiced_orig, d.dp)}</option>`).join('')}</select>
        ${docs.length ? '' : '<div class="hint warn">该往来单位没有同币种的未开票单据</div>'}</div>
      <div class="field"><label>关联金额 *</label><input id="fAmt" inputmode="decimal"></div>
    </div>`;
  modal({
    title: '发票关联业务单据', body, okText: '关联',
    onOk: async () => {
      await api(`/invoices/${inv.id}/link`, 'POST', {
        doc_id: Number($('#fDoc').value), amount: $('#fAmt').value,
      });
      toast('已关联');
    },
  });
  const sync = () => {
    const o = $('#fDoc').selectedOptions[0];
    if (!o) return;
    $('#fAmt').value = Math.min(Number(o.dataset.un), Number(inv.unlinked_orig)).toFixed(inv.dp);
  };
  $('#fDoc').onchange = sync;
  sync();
}

/* ---------------- 全局搜索 ---------------- */
async function viewSearch() {
  const q = (S.globalQ || '').trim();
  if (!q) {
    $('#view').innerHTML = `<div class="page-head"><div><h1>搜索</h1>
      <p>按单号、结算单号、往来单位或备注搜索</p></div></div>
      <div class="empty-state"><div class="es-ico">${icon('search', 28)}</div>
      <h3>输入关键词开始搜索</h3></div>`;
    return;
  }
  const d = await api('/search?q=' + encodeURIComponent(q));
  const sec = (title, rows, kind, cols) => {
    const body = rows.length ? rows.map((r) => `<tr>
      <td class="mono">${esc(r.doc_no || r.invoice_no || '')}</td>
      <td>${esc(r.doc_date || r.invoice_date || r.txn_date || '')}</td>
      <td>${esc(r.partner_name || '—')}</td>
      <td class="num">${esc(r.currency_code || '')} ${num(r.amount_orig, r.dp || 2)}</td>
      <td class="small muted">${esc(r.doc_status || r.status || TXN_TYPE[r.txn_type] || '')}</td>
      <td><button class="btn sm" data-act="search-open" data-kind="${kind}"
        data-no="${esc(r.doc_no || r.invoice_no || '')}"
        data-id="${r.id}">打开</button></td></tr>`).join('')
      : `<tr><td colspan="6"><div class="empty">没有匹配的${title}</div></td></tr>`;
    return `<div class="card" style="margin-bottom:14px"><div class="sect-head">
        <h3>${title}（${rows.length}）</h3></div>
      <div class="tbl-wrap" style="border:0"><table><thead><tr>
        <th>${cols[0]}</th><th>日期</th><th>往来单位</th><th class="num">金额</th>
        <th>状态/类型</th><th></th></tr></thead><tbody>${body}</tbody></table></div></div>`;
  };
  $('#view').innerHTML = `
    <div class="page-head"><div><h1>搜索「${esc(q)}」</h1>
      <p>应收应付、发票、资金流水三组结果，最多各 20 条</p></div>
      <button class="btn" data-act="search-back">返回</button></div>
    ${sec('应收应付单据', d.docs || [], 'doc', ['单据号'])}
    ${sec('发票', d.invoices || [], 'inv', ['发票号'])}
    ${sec('资金流水', d.txns || [], 'txn', ['流水号'])}`;
}

/* ---------------- 报表中心 ---------------- */
function presetRange(p) {
  const t = new Date();
  const iso = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
    + `-${String(d.getDate()).padStart(2, '0')}`;
  const y = t.getFullYear(), m = t.getMonth();
  if (p === 'quarter') return [iso(new Date(y, Math.floor(m / 3) * 3, 1)), iso(t)];
  if (p === 'year') return [iso(new Date(y, 0, 1)), iso(t)];
  return [iso(new Date(y, m, 1)), iso(t)];
}

async function viewReports() {
  if (!S.repFrom) {
    const r = presetRange(S.repRange);
    S.repFrom = r[0]; S.repTo = r[1];
  }
  const tab = S.repTab || 'reports';
  let body = '';
  if (tab === 'reports') body = await reportsTab();
  else if (tab === 'analysis') body = await analysisTab();
  else body = await opsTab();
  const custom = S.repRange === 'custom';

  $('#view').innerHTML = `
    <div class="page-head">
      <div><h1>报表中心</h1><p>财务报告、经营分析与导出</p></div>
      <div class="head-actions">
        <div class="seg">
          ${[['month', '本月'], ['quarter', '本季'], ['year', '本年'], ['custom', '自定义']]
      .map(([k, t]) => `<button class="${S.repRange === k ? 'on' : ''}"
        data-act="range" data-v="${k}">${t}</button>`).join('')}
        </div>
        <button class="btn primary" data-act="export-bundle">${icon('download', 16)}导出全部</button>
      </div>
    </div>
    <div class="toolbar">
      <div class="seg">
        ${[['reports', '财务报告'], ['analysis', '财务分析'], ['ops', '业务视图']]
      .map(([k, t]) => `<button class="${tab === k ? 'on' : ''}"
        data-act="rep-tab" data-v="${k}">${t}</button>`).join('')}
      </div>
      <div class="spacer"></div>
      ${custom ? `<input type="date" id="rf" value="${S.repFrom}" class="date-in">
          <span class="muted small">至</span>
          <input type="date" id="rt" value="${S.repTo}" class="date-in">
          <button class="btn sm" data-act="range-apply">应用</button>`
      : `<span class="muted small">期间 ${S.repFrom} 至 ${S.repTo}</span>`}
    </div>
    ${body}`;
}

async function reportsTab() {
  const kinds = ['pnl', 'balance', 'invoice', 'cashflow'];
  const fins = await Promise.all(kinds.map((k) =>
    api(`/reports/financial?kind=${k}&from=${S.repFrom}&to=${S.repTo}`)));
  return `<div class="grid g2 rep-grid">${fins.map(reportCard).join('')}</div>`;
}

function reportCard(fin) {
  const cell = (c, v) => {
    const s = String(v == null ? '' : v);
    if (/^-?\d+(\.\d+)?$/.test(s)) return c.align === 'right' ? num(s) : esc(s);
    return esc(s);   // 默认转义：后端新增文本列也不会绕过 esc()
  };
  const hasDrill = fin.rows.some((r) => r.drill);
  const rows = fin.rows.length
    ? fin.rows.map((r) => {
      const attr = r.drill
        ? ` class="clickable" data-act="drill" data-dir="${r.drill.dir}" data-filter="${r.drill.filter}"`
        : '';
      return `<tr${attr}>${fin.columns.map((c, i) =>
        `<td class="${c.align === 'right' ? 'num' : ''}">${cell(c, r[c.key])}${
          r.drill && i === fin.columns.length - 1
            ? ` <span class="drill-arrow">${icon('chevron-right', 14)}</span>` : ''}</td>`).join('')}</tr>`;
    }).join('')
    : `<tr><td colspan="${fin.columns.length}"><div class="empty">本期无数据</div></td></tr>`;
  return `<div class="card report-card">
    <div class="sect-head">
      <h3>${esc(fin.title)}</h3>
      <div class="report-acts">
        <button class="btn sm" data-act="rep-export" data-kind="${fin.kind}"
          data-fmt="xlsx">Excel</button>
        <button class="btn sm" data-act="rep-export" data-kind="${fin.kind}"
          data-fmt="csv">CSV</button>
      </div>
    </div>
    <div class="hint" style="margin:-6px 0 10px">${esc(fin.subtitle)}</div>
    <div class="rep-tbl"><table><thead><tr>${fin.columns.map((c) =>
      `<th class="${c.align === 'right' ? 'num' : ''}">${esc(c.label)}</th>`).join('')}
    </tr></thead><tbody>${rows}</tbody></table></div>
    <div class="rep-totals">${fin.totals.map((t) => `<div><span>${esc(t.label)}</span>
      <b>${/^-?\d+(\.\d+)?$/.test(String(t.value)) ? num(t.value) : esc(t.value)}</b></div>`).join('')}</div>
    <div class="hint" style="margin-top:10px">${esc(fin.note)}</div>
    ${hasDrill ? '<div class="hint" style="margin-top:4px">带箭头行可点击查看明细</div>' : ''}
  </div>`;
}

async function analysisTab() {
  const d = await api(`/reports/analysis?from=${S.repFrom}&to=${S.repTo}`);
  const ageColors = ['#12b76a', '#2563eb', '#f59e0b', '#e5484d'];
  const mixColors = ['#2563eb', '#7c5cff', '#06aed4', '#f59e0b', '#e5484d'];
  const aging = Object.entries(d.charts.aging).map(([name, value]) => ({ name, value }));

  return `
    <div class="grid g4" style="margin-bottom:16px">
      ${d.kpis.map((k) => {
      const dr = {
        '应收周转天数': ['AR', 'open'],
        '应付周转天数': ['AP', 'open'],
        '逾期率': ['AR', 'overdue'],
        '开票覆盖率': ['AR', 'uninvoiced'],
      }[k.label];
      return `<div class="stat ${dr ? 'clickable' : ''}"${dr
        ? ` data-act="drill" data-dir="${dr[0]}" data-filter="${dr[1]}" title="点击查看明细"` : ''}>
        <div class="lbl">${esc(k.label)}${dr
        ? ` <span class="drill-arrow">${icon('chevron-right', 12)}</span>` : ''}</div>
        <div class="val" style="${k.tone === 'green' ? 'color:#0a8f5b'
      : k.tone === 'red' ? 'color:var(--red)' : ''}">${
      /^-?\d+(\.\d+)?$/.test(String(k.value)) ? num(k.value) : esc(k.value)}
          <span style="font-size:12px;color:var(--muted);font-weight:500;margin-left:2px">${esc(k.unit)}</span>
        </div>
        <div class="sub">${esc(k.hint)}</div>
      </div>`;
    }).join('')}
    </div>

    <div class="grid g2">
      <div class="card">
        <div class="sect-head"><h3>月度收支</h3>
          <span class="pill">按业务发生日</span></div>
        ${barChart(d.charts.monthly)}
        <div class="legend"><span><i style="background:#2563eb"></i>收入</span>
          <span><i style="background:#c7d2fe"></i>支出</span></div>
      </div>
      <div class="card">
        <div class="sect-head"><h3>应收账龄分布</h3></div>
        ${hbars(aging, ageColors)}
      </div>
      <div class="card">
        <div class="sect-head"><h3>费用结构 Top5</h3></div>
        ${hbars(d.charts.expense_mix, mixColors)}
      </div>
      <div class="card">
        <div class="sect-head"><h3>客户收入 Top5</h3>
          <span class="pill">集中度 ${esc(d.concentration)}</span></div>
        ${hbars(d.charts.top_customers, mixColors)}
      </div>
      <div class="card">
        <div class="sect-head"><h3>客户分组贡献</h3>
          <span class="pill">按往来单位分组</span></div>
        ${hbars(d.charts.group_mix || [], mixColors)}
      </div>
    </div>`;
}

function hbars(items, colors) {
  if (!items.length) return '<div class="empty">暂无数据</div>';
  const max = Math.max(1, ...items.map((i) => Number(i.value)));
  return items.map((it, i) => `<div class="hb">
    <div class="hb-l" title="${esc(it.name)}">${esc(it.name)}</div>
    <div class="hb-t"><i style="width:${Math.max(2, Number(it.value) / max * 100)}%;
      background:${colors[i % colors.length]}"></i></div>
    <div class="hb-v">${money(it.value)}</div>
  </div>`).join('');
}

function barChart(data) {
  const W = 620, H = 220, PL = 52, PR = 10, PT = 14, PB = 26;
  if (!data.length) return '<div class="empty">本期无数据</div>';
  const max = Math.max(1, ...data.map((d) => Math.max(Number(d.income), Number(d.expense))));
  const slot = (W - PL - PR) / data.length;
  const bw = Math.max(6, Math.min(18, slot / 3));
  const y = (v) => PT + (H - PT - PB) * (1 - v / max);
  let bars = '', labels = '';
  data.forEach((d, i) => {
    const cx = PL + slot * i + slot / 2;
    const ih = Math.max(1, H - PB - y(Number(d.income)));
    const eh = Math.max(1, H - PB - y(Number(d.expense)));
    bars += `<rect x="${(cx - bw - 1).toFixed(1)}" y="${y(Number(d.income)).toFixed(1)}"
      width="${bw}" height="${ih.toFixed(1)}" rx="3" fill="#2563eb"/>`;
    bars += `<rect x="${(cx + 1).toFixed(1)}" y="${y(Number(d.expense)).toFixed(1)}"
      width="${bw}" height="${eh.toFixed(1)}" rx="3" fill="#c7d2fe"/>`;
    labels += `<text x="${cx.toFixed(1)}" y="${H - 8}" text-anchor="middle">${
      d.month.slice(2)}</text>`;
  });
  const ticks = [0, 0.5, 1].map((r) => {
    const v = max * r;
    return `<line x1="${PL}" y1="${y(v).toFixed(1)}" x2="${W - PR}" y2="${y(v).toFixed(1)}"
      stroke="#eef1f6"/><text x="${PL - 8}" y="${(y(v) + 3).toFixed(1)}"
      text-anchor="end">${axisTick(v, max)}</text>`;
  }).join('');
  return `<svg class="chart" viewBox="0 0 ${W} ${H}">${ticks}${bars}${labels}</svg>`;
}

async function opsTab() {
  const [quad, aging, pnl, ccy] = await Promise.all([
    api('/reports/quadrant'),
    api(`/reports/aging?direction=${S.agingDir}`),
    api(`/reports/pnl?from=${S.repFrom}&to=${S.repTo}`),
    api('/reports/currency')]);
  const b = aging.buckets;
  const total = Number(aging.total) || 1;

  const ccyRows = ccy.map((c) => `<tr>
    <td><b>${c.code}</b> <span class="muted small">${esc(c.name)}</span></td>
    <td class="num">${num(c.ar_orig, c.dp)}</td><td class="num">${num(c.ar_base)}</td>
    <td class="num">${num(c.ap_orig, c.dp)}</td><td class="num">${num(c.ap_base)}</td>
    <td class="num">${num(c.in_orig, c.dp)}</td><td class="num">${num(c.out_orig, c.dp)}</td>
  </tr>`).join('');

  const quadCell = (k, label) => `<div class="cell"><b>${money(quad.AR[k])}</b>
    <span>应收 · ${label}</span>
    <div class="muted small" style="margin-top:8px">应付 ${money(quad.AP[k])}</div></div>`;

  return `
    <div class="card" style="margin-bottom:16px">
      <div class="sect-head"><h3>开票 × 结算 四象限</h3></div>
      <div class="quad">
        <div class="h"></div><div class="h">未收款</div><div class="h">已收款</div>
        <div class="h">已开票</div>
        ${quadCell('invoiced_unpaid', '已开票未收款')}
        ${quadCell('invoiced_paid', '已开票已收款')}
        <div class="h">未开票</div>
        ${quadCell('uninvoiced_unpaid', '未开票未收款')}
        ${quadCell('uninvoiced_paid', '已收款待开票')}
      </div>
      <div class="hint" style="margin-top:12px">
        右下角「已收款待开票」是最容易漏开的票，建议每周清一次。</div>
    </div>

    <div class="grid g2" style="margin-bottom:16px">
      <div class="card">
        <div class="sect-head"><h3>账龄分析</h3>
          <div class="seg" style="margin-left:auto">
            <button class="${S.agingDir === 'AR' ? 'on' : ''}" data-act="aging" data-v="AR">应收</button>
            <button class="${S.agingDir === 'AP' ? 'on' : ''}" data-act="aging" data-v="AP">应付</button>
          </div>
        </div>
        ${[['current', '未到期', '#12b76a'], ['d30', '1-30 天', '#2563eb'],
    ['d60', '31-60 天', '#f59e0b'], ['d90', '61-90 天', '#e5484d'],
    ['over90', '90 天以上', '#912018']].map(([k, t, c]) => `
          <div style="margin-bottom:11px">
            <div style="display:flex;justify-content:space-between;font-size:12.5px">
              <span>${t}</span><span style="font-variant-numeric:tabular-nums">${money(b[k])}</span></div>
            <div class="bar"><i style="width:${Math.min(100, Number(b[k]) / total * 100)}%;
              background:${c}"></i></div>
          </div>`).join('')}
        <div style="display:flex;justify-content:space-between;border-top:1px solid var(--line);
          padding-top:12px;margin-top:8px;font-weight:650"><span>合计</span>
          <span>${money(aging.total)}</span></div>
      </div>

      <div class="card">
        <div class="sect-head"><h3>收支结构（本期）</h3></div>
        <table><thead><tr><th>类别</th><th class="num">收入</th><th class="num">支出</th></tr></thead>
        <tbody>${pnl.data.map((r) => `<tr><td>${esc(r.name)}</td>
          <td class="num" style="color:#0a8f5b">${Number(r.inflow) ? money(r.inflow) : '-'}</td>
          <td class="num" style="color:var(--red)">${Number(r.outflow) ? money(r.outflow) : '-'}</td>
        </tr>`).join('') || '<tr><td colspan="3"><div class="empty">暂无分类收支</div></td></tr>'}
        </tbody></table>
        <div class="hint" style="margin-top:10px">仅统计「其他收支」类流水；收付款已体现在应收应付中。</div>
      </div>
    </div>

    <div class="card">
      <div class="sect-head"><h3>分币种汇总</h3></div>
      <div class="tbl-wrap" style="border:0;box-shadow:none">
        <table><thead><tr>
          <th>币种</th><th class="num">应收（原币）</th><th class="num">折本位币</th>
          <th class="num">应付（原币）</th><th class="num">折本位币</th>
          <th class="num">累计收入</th><th class="num">累计支出</th>
        </tr></thead><tbody>${ccyRows}</tbody></table>
      </div>
      <div class="hint" style="margin-top:10px">不同币种的原币金额不可直接相加，折本位币列才是可比口径。</div>
    </div>`;
}

/* ---------------- 基础资料 ---------------- */
async function viewMaster() {
  const tab = S.masterTab;
  const tabs = [['partners', '往来单位'], ['accounts', '资金账户'], ['categories', '收支类别'], ['rates', '汇率']];
  if (can('ADMIN')) tabs.push(['users', '用户与权限']);
  let head = '', rows = '', extra = '', toolbarExtra = '';
  const mq = (S.masterQ || '').trim();
  const mpage = S.page.master || 1;
  const mqs = `limit=100&offset=${(mpage - 1) * 100}` + (mq ? '&q=' + encodeURIComponent(mq) : '');
  const searchBar = `<input id="masterQ" class="date-in" style="width:190px"
      placeholder="搜索名称 / 编号 / 联系方式" value="${esc(mq)}">
    <button class="btn sm primary" data-act="master-search">查询</button>
    ${mq ? '<button class="btn sm" data-act="master-search-clear">清除</button>' : ''}`;
  let rowCount = 0, total = 0;
  if (tab === 'partners') {
    const gf = S.groupFilter;
    const [page, groups] = await Promise.all([
      apiList('/partners?' + mqs + (gf ? '&group_id=' + encodeURIComponent(gf) : '')),
      api('/partner-groups'),
    ]);
    const list = page.items; total = page.total; rowCount = list.length;
    const isAdmin = can('ADMIN');
    head = '<th>编号</th><th>名称</th><th>分组</th><th>类型</th><th>默认币种</th>'
      + '<th class="num">账期</th><th>联系方式</th><th>地址</th><th>操作</th>';
    rows = list.map((p) => `<tr>
      <td class="mono">${esc(p.code || '')}</td>
      <td><b title="${esc(p.name)}" style="display:inline-block;max-width:240px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;vertical-align:bottom">${esc(p.name)}</b>${p.pending_delete ? ' <span class="tag t-red" title="已有待审核的删除申请，审核通过前不能用于新业务">待删除</span>' : ''}</td>
      <td style="white-space:nowrap">${p.group_name ? `<span class="tag t-blue">${esc(p.group_name)}</span>`
      : '<span class="muted small">未分组</span>'}</td>
      <td><span class="tag t-gray">${PTYPE[p.partner_type] || p.partner_type}</span></td>
      <td>${esc(p.default_currency)}</td><td class="num">${p.default_credit_days} 天</td>
      <td class="muted small">${esc(p.contact || '')} ${esc(p.phone || '')}</td>
      <td class="muted small" title="${esc(p.address || '')}" style="max-width:220px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(p.address || '')}</td>
      <td style="white-space:nowrap">
        <button class="btn sm" data-act="partner-banks" data-id="${p.id}"
          data-name="${esc(p.name)}" title="查看/登记收付款银行账号">${icon('cash', 14)}银行账号</button>
        ${isAdmin ? `<button class="btn sm" data-act="edit-master" data-k="partners" data-id="${p.id}">${icon('pencil', 14)}编辑</button>` : ''}
        ${p.pending_delete ? '<span class="muted small">审核中</span>' : `<button class="btn sm" data-act="del-master" data-k="partners"
          data-id="${p.id}" data-name="${esc(p.name)}"
          title="${isAdmin ? '仅可删除从未发生业务的客户' : '提交删除申请，管理员审核后生效'}">${icon('trash', 14)}${isAdmin ? '删除' : '申请删除'}</button>`}
      </td>
    </tr>`).join('');
    toolbarExtra = `${searchBar}<span class="muted small" style="margin-left:14px">按分组</span>
      <div class="seg">
      <button class="${!gf ? 'on' : ''}" data-act="group-filter" data-v="">全部</button>
      ${groups.map((g) => `<button class="${String(gf) === String(g.id) ? 'on' : ''}"
        data-act="group-filter" data-v="${g.id}">${esc(g.name)} ${g.count}</button>`).join('')}
      </div>`;
  } else if (tab === 'accounts') {
    const page = await apiList('/accounts?' + mqs);
    const list = page.items; total = page.total; rowCount = list.length;
    toolbarExtra = searchBar;
    const isAdmin = can('ADMIN');
    head = '<th>账户名称</th><th>类型</th><th>币种</th><th>开户行 / 账号</th>'
      + '<th>开户行地址</th><th>联系人</th><th class="num">期初余额</th><th>操作</th>';
    rows = list.map((a) => `<tr><td><b>${esc(a.name)}</b>${a.pending_delete ? ' <span class="tag t-red" title="已有待审核的删除申请，审核通过前不能用于新业务">待删除</span>' : ''}</td>
      <td><span class="tag t-gray">${esc(a.account_type)}</span></td><td>${esc(a.currency_code)}</td>
      <td class="muted small">${esc(a.bank_name || '')} ${esc(a.account_no || '')}</td>
      <td class="muted small" title="${esc(a.bank_address || '')}" style="max-width:220px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(a.bank_address || '')}</td>
      <td class="muted small">${esc(a.contact || '')} ${esc(a.phone || '')}</td>
      <td class="num">${money(a.opening_balance_s, a.symbol)}</td>
      <td style="white-space:nowrap">
        ${isAdmin ? `<button class="btn sm" data-act="edit-master" data-k="accounts" data-id="${a.id}">${icon('pencil', 14)}编辑</button>` : ''}
        ${a.pending_delete ? '<span class="muted small">审核中</span>' : `<button class="btn sm" data-act="del-master" data-k="accounts"
          data-id="${a.id}" data-name="${esc(a.name)}"
          title="${isAdmin ? '仅有流水记录的账户不能删除' : '提交删除申请，管理员审核后生效'}">${icon('trash', 14)}${isAdmin ? '删除' : '申请删除'}</button>`}
      </td>
    </tr>`).join('');
  } else if (tab === 'categories') {
    const page = await apiList('/categories?' + mqs);
    const list = page.items; total = page.total; rowCount = list.length;
    toolbarExtra = searchBar;
    const isAdmin = can('ADMIN');
    head = '<th>类别名称</th><th>方向</th><th>状态</th><th>常用</th>'
      + (isAdmin ? '<th>操作</th>' : '');
    rows = list.map((c) => `<tr><td>${esc(c.name)}</td>
      <td><span class="tag ${c.direction === 'IN' ? 't-green' : c.direction === 'OUT' ? 't-violet' : 't-gray'}">
        ${c.direction === 'IN' ? '收入' : c.direction === 'OUT' ? '支出' : '通用'}</span></td>
      <td>${c.is_active ? '启用' : '<span class="muted">停用</span>'}</td>
      <td><button type="button" class="star ${isFavCat(c.id) ? 'on' : ''}" data-act="fav-cat"
        data-id="${c.id}" title="设为常用：新建单据时优先显示">${isFavCat(c.id) ? '★' : '☆'}</button></td>
      ${isAdmin ? `<td style="white-space:nowrap">
        <button class="btn sm" data-act="edit-master" data-k="categories" data-id="${c.id}">${icon('pencil', 14)}编辑</button>
        <button class="btn sm" data-act="toggle-cat" data-id="${c.id}" data-v="${c.is_active ? 0 : 1}">
          ${c.is_active ? '停用' : '启用'}</button>
        <button class="btn sm danger" data-act="del-cat" data-id="${c.id}"
          data-name="${esc(c.name)}" title="仅未被单据/流水使用的类别可删除">${icon('trash', 14)}删除</button>
      </td>` : ''}</tr>`).join('');
    if (!list.length && !mq) extra = `<div class="empty-state">
      <div class="es-ico">${icon('grid', 28)}</div>
      <h3>还没有收支类别</h3>
      <p>可以先导入一套常用分类（技术服务、采购成本、房租、工资……），以后随时可以新建或停用。</p>
      <button class="btn primary" data-act="import-presets">${icon('plus', 16)}导入常用分类</button></div>`;
  } else if (tab === 'users') {
    const list = await api('/users');
    head = '<th>登录名</th><th>姓名</th><th>角色</th><th>状态</th><th>2FA</th><th>最近登录</th><th>操作</th>';
    rows = list.map((u) => `<tr><td class="mono">${esc(u.login)}</td><td><b>${esc(u.name)}</b></td>
      <td><span class="tag ${u.role === 'ADMIN' ? 't-violet' : u.role === 'APPROVER' ? 't-blue' : 't-gray'}">
        ${u.role_name}</span></td>
      <td>${u.is_active ? '启用' : '<span class="muted">停用</span>'}</td>
      <td>${u.totp_enabled ? '<span class="tag t-green">已启用</span>'
      : '<span class="tag t-gray">未启用</span>'}</td>
      <td class="muted small">${esc(u.last_login_at || '-')}</td>
      <td style="white-space:nowrap">
        ${u.id === S.me.id ? '<span class="muted small">当前登录</span>' : `
        <button class="btn sm" data-act="user-role" data-id="${u.id}"
          data-role="${u.role}" data-name="${esc(u.name)}" data-active="${u.is_active}"
          data-email="${esc(u.email || '')}">${icon('user', 14)}调整</button>
        <button class="btn sm" data-act="user-reset" data-id="${u.id}">${icon('lock', 14)}重置密码</button>
        ${u.totp_enabled ? `<button class="btn sm" data-act="user-totp-reset"
          data-id="${u.id}">${icon('lock', 14)}重置2FA</button>` : ''}
        <button class="btn sm" data-act="user-logout" data-id="${u.id}"
          title="踢掉该用户所有已登录会话">下线</button>`}
      </td></tr>`).join('');
    const logs = await api(`/oplog?limit=20${S.oplogAction ? '&action=' + S.oplogAction : ''}`);
    const ACTION_CN = {
      DOC_VOID: '作废单据', DOC_CLOSE: '关闭单据', UNALLOCATE: '反核销',
      INVOICE_VOID: '作废发票', TXN_VOID: '作废流水', ATTACH_DEL: '删除附件',
      PWD_RESET: '重置密码', DATA_RESET: '清空数据', USER_UPDATE: '调整用户',
      LOGIN: '登录', LOGIN_FAIL: '登录失败', BACKUP: '数据备份',
      PWD_RESET_SELF: '邮件重置密码', TOTP_ENABLE: '启用2FA',
      TOTP_DISABLE: '关闭2FA', TOTP_RESET: '重置2FA', TOTP_RECOVERY: '重生成恢复码',
      TOTP_FAIL: '2FA验证失败', EXPORT: '导出', SECURITY_SETTINGS: '安全策略',
      PARTNER_ADD: '新增往来单位', PARTNER_DEL: '删除往来单位',
      ACCOUNT_ADD: '新增资金账户', ACCOUNT_DEL: '删除资金账户',
      MASTER_REQ_SUBMIT: '提交变更申请', MASTER_REQ_APPROVE: '通过变更申请',
      MASTER_REQ_REJECT: '驳回变更申请', MASTER_REQ_CANCEL: '撤回变更申请',
    };
    extra = `<div class="hint" style="margin-top:10px">
      录入员：建单/登记收付款与发票，不能确认与作废；
      审核员：可确认、反审核、作废、反核销；
      管理员：全部权限，含基础资料、导入、用户与提醒设置。</div>
      <div class="card" style="margin-top:14px">
        <h3>操作日志（最近 20 条）</h3>
        <select data-change="oplog" class="date-in" style="width:auto;margin-left:auto">
          <option value="">全部动作</option>
          ${['DOC_VOID', 'DOC_CLOSE', 'UNALLOCATE', 'INVOICE_VOID', 'TXN_VOID',
      'ATTACH_DEL', 'PWD_RESET', 'USER_UPDATE', 'DATA_RESET', 'BANK_IMPORT',
      'TAX_INV_IMPORT', 'IMPORT_UNDO', 'BACKUP', 'LOGIN', 'LOGIN_FAIL',
      'PWD_RESET_SELF', 'TOTP_ENABLE', 'TOTP_DISABLE', 'TOTP_RESET',
      'TOTP_RECOVERY', 'TOTP_FAIL', 'EXPORT', 'SECURITY_SETTINGS',
      'PARTNER_ADD', 'PARTNER_DEL', 'ACCOUNT_ADD', 'ACCOUNT_DEL',
      'MASTER_REQ_SUBMIT', 'MASTER_REQ_APPROVE', 'MASTER_REQ_REJECT',
      'MASTER_REQ_CANCEL']
      .map((a) => `<option value="${a}" ${S.oplogAction === a ? 'selected' : ''}>${
        ACTION_CN[a] || a}</option>`).join('')}
        </select>
        <div class="tbl-wrap" style="border:0"><table>
          <thead><tr><th>时间</th><th>操作人</th><th>动作</th><th>对象</th><th>说明</th></tr></thead>
          <tbody>${logs.length ? logs.map((l) => `<tr>
            <td class="muted small">${esc(l.at)}</td><td>${esc(l.user || '')}</td>
            <td><span class="tag t-gray">${esc(ACTION_CN[l.action] || l.action)}</span></td>
            <td class="mono small">${esc((l.biz_type || '') + (l.biz_id ? ' #' + l.biz_id : ''))}</td>
            <td class="muted small">${esc(l.detail || '')}</td></tr>`).join('')
      : '<tr><td colspan="5"><div class="empty">暂无记录</div></td></tr>'}</tbody></table></div>
      </div>`;
  } else {
    const list = await api('/rates');
    const filter = S.rateFilter;
    const shown = filter ? list.filter((r) => r.currency_code === filter) : list;
    head = '<th>币种</th><th>日期</th><th class="num">汇率（1 原币 = ? 本位币）</th><th>来源</th>';
    rows = shown.map((r) => `<tr><td><b>${esc(r.currency_code)}</b> <span class="muted small">${esc(r.cname)}</span></td>
      <td>${esc(r.rate_date)}</td><td class="num mono">${esc(r.rate)}</td><td class="muted small">${esc(r.source)}</td></tr>`).join('');
    const ccies = S.boot.currencies;
    toolbarExtra = `<span class="muted small" style="margin-left:14px">常用币种</span><div class="chips" style="margin:0">
      <button class="chip ${!filter ? 'on' : ''}" data-act="rate-filter" data-ccy="">全部</button>
      ${ccies.map((c) => `<button class="chip ${filter === c.code ? 'on' : ''}" data-act="rate-filter"
        data-ccy="${c.code}" title="筛选 ${c.code} 的汇率">${isFavCcy(c.code) ? '<i class="chip-fav">★</i>' : ''}${c.code}</button>`).join('')}
      </div>`;
  }

  // 基础资料的待审申请：管理员看全部待审，其他角色看自己的（用于按钮计数与「待审核」提示）
  let pendingReq = 0;
  if (tab === 'partners' || tab === 'accounts') {
    const reqs = await api('/master-requests?limit=200').catch(() => []);
    pendingReq = reqs.filter((r) => r.status === 'PENDING').length;
  }

  const canAdd = (tab === 'categories' || tab === 'partners' || tab === 'accounts'
    ? can('CLERK') : can('ADMIN')) && tab !== 'users';
  const isAdminRole = can('ADMIN');
  const addLabel = ['partners', 'accounts'].includes(tab) && !isAdminRole ? '申请新增' : '新增';
  $('#view').innerHTML = `
    <div class="page-head">
      <div><h1>基础资料</h1><p>本位币 ${S.boot.config.base_currency} · 初始化后不建议变更</p></div>
      <div style="display:flex;gap:8px;flex-wrap:wrap">
        ${tab === 'partners' && can('ADMIN')
      ? `<button class="btn" data-act="group-manage">${icon('settings', 16)}分组管理</button>` : ''}
        ${(tab === 'partners' || tab === 'accounts')
      ? `<button class="btn" data-act="master-requests">${icon('check', 16)}${isAdminRole ? '审核申请' : '我的申请'}${pendingReq ? ` (${pendingReq})` : ''}</button>` : ''}
        ${tab === 'categories' ? `<button class="btn" data-act="import-presets"
          title="按名称补齐常用分类，已存在的不会重复">${icon('download', 16)}导入常用分类</button>` : ''}
        ${tab === 'rates' && can('ADMIN')
      ? `<button class="btn" data-act="new-currency" title="新增币种后可维护汇率">${icon('plus', 16)}新增币种</button>` : ''}
        ${tab === 'users' ? `<button class="btn primary" data-act="new-user">${icon('plus', 16)}新增用户</button>`
      : !canAdd ? '' : tab === 'rates'
        ? `<button class="btn" data-act="new-rate">${icon('plus', 16)}新增汇率</button>`
        : `<button class="btn primary" data-act="new-master" data-k="${tab}">${icon('plus', 16)}${addLabel}</button>`}
      </div>
    </div>
    <div class="toolbar"><div class="seg">
      ${tabs.map(([k, t]) => `<button class="${tab === k ? 'on' : ''}" data-act="master-tab" data-v="${k}">${t}</button>`).join('')}
    </div>${toolbarExtra}</div>
    <div class="tbl-wrap"><table><thead><tr>${head}</tr></thead>
      <tbody>${rows || `<tr><td colspan="7"><div class="empty">${mq ? '没有匹配的数据' : '暂无数据'}</div></td></tr>`}</tbody></table></div>
    ${['partners', 'accounts', 'categories'].includes(tab) ? pagerHtml(rowCount, total, 'master') : ''}
    ${extra}`;
}

/** 基础资料新增/编辑。rec 传入即为编辑（回填并走 PUT）。 */
function masterModal(kind, rec) {
  const r = rec || {};
  const v = (x) => esc(x == null ? '' : x);
  const pick = (a, b) => (String(a) === String(b) ? 'selected' : '');
  const maps = {
    partners: `<div class="field"><label>名称 *</label><input id="fName" maxlength="64" value="${v(r.name)}"></div>
      <div class="field"><label>编号</label><input id="fCode" maxlength="32" value="${v(r.code)}" placeholder="可选，如 C001"></div>
      <div class="field"><label>类型</label><select id="fType">
        <option value="CUSTOMER" ${pick(r.partner_type, 'CUSTOMER')}>客户</option>
        <option value="SUPPLIER" ${pick(r.partner_type, 'SUPPLIER')}>供应商</option>
        <option value="BOTH" ${pick(r.partner_type, 'BOTH')}>客户+供应商</option>
        <option value="EMPLOYEE" ${pick(r.partner_type, 'EMPLOYEE')}>员工</option></select></div>
      <div class="field"><label>分组</label><select id="fGroup">
        <option value="">未分组</option>
        ${(S.boot.groups || []).map((g) => `<option value="${g.id}" ${pick(r.group_id, g.id)}>${esc(g.name)}</option>`).join('')}
      </select></div>
      <div class="field"><label>默认币种</label><select id="fCcy">${optCurrencies(r.default_currency || 'CNY')}</select></div>
      <div class="field"><label>账期（天）</label><input id="fDays" value="${r.default_credit_days == null ? 30 : Number(r.default_credit_days)}" inputmode="numeric"></div>
      <div class="field"><label>联系人</label><input id="fContact" maxlength="32" value="${v(r.contact)}"></div>
      <div class="field"><label>联系电话</label><input id="fPhone" maxlength="32" inputmode="tel"
        value="${v(r.phone)}" placeholder="如 0755-8888 6666"></div>
      <div class="field"><label>邮箱</label><input id="fEmail" maxlength="64" inputmode="email"
        value="${v(r.email)}" placeholder="对账单/提醒可发到此邮箱"></div>
      <div class="field full"><label>地址</label><input id="fAddress" maxlength="200"
        value="${v(r.address)}" placeholder="客户地址，用于对账单与资料核对"></div>
      <div class="full" style="border-top:1px dashed var(--line);margin-top:4px;padding-top:12px">
        <b>开票信息</b> <span class="muted small">（选填，开票与对账时使用）</span></div>
      <div class="field"><label>开票抬头</label><input id="fInvTitle" maxlength="100"
        value="${v(r.invoice_title)}" placeholder="默认同名称"></div>
      <div class="field"><label>开票税号</label><input id="fInvTax" maxlength="20"
        value="${v(r.invoice_tax_no)}" placeholder="15-20 位数字/大写字母"></div>
      <div class="field"><label>开票开户行</label><input id="fInvBank" maxlength="64"
        value="${v(r.invoice_bank)}"></div>
      <div class="field"><label>开票银行账号</label><input id="fInvAcc" maxlength="40"
        value="${v(r.invoice_account)}"></div>
      <div class="field"><label>开票地址</label><input id="fInvAddr" maxlength="128"
        value="${v(r.invoice_address)}"></div>
      <div class="field"><label>开票电话</label><input id="fInvPhone" maxlength="32"
        value="${v(r.invoice_phone)}"></div>`,
    accounts: `<div class="field"><label>账户名称 *</label><input id="fName" maxlength="64"
        value="${v(r.name)}" placeholder="如 招商银行 · 基本户"></div>
      <div class="field"><label>类型</label><select id="fType">
        <option value="BANK" ${pick(r.account_type, 'BANK')}>银行</option>
        <option value="CASH" ${pick(r.account_type, 'CASH')}>现金</option>
        <option value="PLATFORM" ${pick(r.account_type, 'PLATFORM')}>第三方支付</option></select></div>
      <div class="field"><label>币种 *</label><select id="fCcy">${optCurrencies(r.currency_code || 'CNY')}</select></div>
      <div class="field"><label>期初余额</label><input id="fOpen" inputmode="decimal"
        value="${v(r.opening_balance_s == null ? '0' : r.opening_balance_s)}"></div>
      <div class="field"><label>开户行</label><input id="fBank" maxlength="64" value="${v(r.bank_name)}"></div>
      <div class="field"><label>账号</label><input id="fNo" maxlength="64" value="${v(r.account_no)}"></div>
      <div class="field"><label>开户行地址</label><input id="fBankAddr" maxlength="128"
        value="${v(r.bank_address)}" placeholder="如 深圳市福田区深南大道 7088 号"></div>
      <div class="field"><label>联系人</label><input id="fContact" maxlength="32" value="${v(r.contact)}"></div>
      <div class="field"><label>联系电话</label><input id="fPhone" maxlength="32" inputmode="tel"
        value="${v(r.phone)}" placeholder="客户经理或柜台电话"></div>`,
    categories: `<div class="field"><label>类别名称 *</label><input id="fName" maxlength="64" value="${v(r.name)}"></div>
      <div class="field"><label>方向</label><select id="fType">
        <option value="IN" ${pick(r.direction, 'IN')}>收入</option>
        <option value="OUT" ${pick(r.direction, 'OUT')}>支出</option>
        <option value="BOTH" ${pick(r.direction, 'BOTH')}>通用</option></select></div>
      <div class="field"><label>父类别</label><select id="fParent">
        <option value="">无（顶级）</option>
        ${S.boot.categories.filter((c) => !rec || c.id !== rec.id).map((c) =>
    `<option value="${c.id}" ${pick(r.parent_id, c.id)}>${esc(c.name)}</option>`).join('')}
      </select></div>
      <div class="field"><label>排序</label><input id="fSort" type="number" min="0" max="9999"
        value="${Number(r.sort_no || 0)}"></div>
      ${rec ? `<div class="field"><label>状态</label><select id="fActive">
        <option value="1" ${pick(rec.is_active, 1)}>启用</option>
        <option value="0" ${pick(rec.is_active, 0)}>停用</option></select>
        <div class="hint">停用后新建单据不再显示，历史数据保留</div></div>` : ''}`,
  };
  // 联系电话只允许数字与常用分隔符，前后端同一套规则（服务端还会再校验一次）
  const PHONE_RE = /^[0-9+\-() ]{6,32}$/;
  const checkPhone = (val) => {
    const p = (val || '').trim();
    if (p && !PHONE_RE.test(p)) throw new Error('联系电话格式不正确（数字、空格、+ - ( ) 组成，6-32 位）');
    return p;
  };
  const requestMode = !can('ADMIN') && !rec && (kind === 'partners' || kind === 'accounts');
  modal({
    title: (rec ? '编辑' : requestMode ? '申请新增' : '新增')
      + ({ partners: '往来单位', accounts: '资金账户', categories: '收支类别' }[kind]),
    body: `<div class="form">${maps[kind]}${requestMode ? `
      <div class="field full"><label>申请说明</label><input id="fReason" maxlength="200"
        placeholder="为什么要新增？管理员审核时会看到（可留空）"></div>
      <div class="hint full">当前角色不能直接新增，提交后需管理员在「审核申请」里通过才会生效。</div>` : ''}</div>`,
    onOk: async () => {
      const name = $('#fName').value.trim();
      if (!name) throw new Error('名称必填');
      const path = `/${kind}${rec ? '/' + rec.id : ''}`;
      const method = rec ? 'PUT' : 'POST';
      let payload;
      if (kind === 'partners') {
        payload = {
          name, code: $('#fCode').value.trim(), partner_type: $('#fType').value,
          default_currency: $('#fCcy').value,
          default_credit_days: $('#fDays').value, contact: $('#fContact').value.trim(),
          phone: checkPhone($('#fPhone').value), email: $('#fEmail').value.trim(),
          address: $('#fAddress').value.trim(),
          invoice_title: $('#fInvTitle').value.trim(),
          invoice_tax_no: $('#fInvTax').value.trim(),
          invoice_bank: $('#fInvBank').value.trim(),
          invoice_account: $('#fInvAcc').value.trim(),
          invoice_address: $('#fInvAddr').value.trim(),
          invoice_phone: checkPhone($('#fInvPhone').value),
          group_id: Number($('#fGroup').value) || null,
        };
      } else if (kind === 'accounts') {
        payload = {
          name, account_type: $('#fType').value, currency_code: $('#fCcy').value,
          opening_balance: $('#fOpen').value, bank_name: $('#fBank').value.trim(),
          account_no: $('#fNo').value.trim(), bank_address: $('#fBankAddr').value.trim(),
          contact: $('#fContact').value.trim(), phone: checkPhone($('#fPhone').value),
        };
      } else {
        payload = { name, direction: $('#fType').value,
          parent_id: Number($('#fParent').value) || null,
          sort_no: Number($('#fSort').value) || 0 };
      }
      if (requestMode) {
        // 非管理员：只提交申请，不落库；通过后由管理员触发真正的 INSERT
        await api('/master-requests', 'POST', {
          kind: kind === 'partners' ? 'partner' : 'account',
          action: 'create', payload, reason: $('#fReason').value.trim(),
        });
        await loadBoot();
        toast('已提交，等待管理员审核');
        return;
      }
      await api(path, method, { ...payload,
        is_active: $('#fActive') ? Number($('#fActive').value)
          : (rec ? Number(rec.is_active) : 1) });
      await loadBoot();
      toast(rec ? '已保存' : '已新增');
    },
  });
}

/** 基础资料变更申请：管理员审核，其他角色只看自己的提交记录。 */
async function masterRequestsModal() {
  const list = await api('/master-requests?limit=200');
  const isAdmin = can('ADMIN');
  const myName = (S.me && S.me.name) || '';
  const pending = list.filter((r) => r.status === 'PENDING');
  const history = list.filter((r) => r.status !== 'PENDING').slice(0, 20);
  const badge = (s) => (s === 'PENDING' ? 't-blue' : s === 'APPROVED' ? 't-green' : 't-gray');
  const tr = (r) => `<tr>
    <td class="muted small">${esc(r.created_at || '')}</td>
    <td>${esc(r.kind_name)}</td>
    <td>${r.action === 'create' ? '<span class="tag t-blue">新增</span>'
      : '<span class="tag t-violet">删除</span>'}</td>
    <td><b>${esc(r.summary || '')}</b>${r.reason
      ? `<div class="muted small">说明：${esc(r.reason)}</div>` : ''}</td>
    <td>${esc(r.created_by)}</td>
    <td><span class="tag ${badge(r.status)}">${esc(r.status_name)}</span>
      ${r.decision_note ? `<div class="muted small">${esc(r.decided_by || '')}：${esc(r.decision_note)}</div>` : ''}</td>
    <td style="white-space:nowrap">${r.status !== 'PENDING' ? '<span class="muted small">已处理</span>' : `
      ${isAdmin ? `<button class="btn sm primary" data-act="mreq-approve" data-id="${r.id}">通过</button>
      <button class="btn sm" data-act="mreq-reject" data-id="${r.id}">驳回</button>` : ''}
      ${isAdmin || r.created_by === myName
      ? `<button class="btn sm" data-act="mreq-cancel" data-id="${r.id}">撤回</button>` : ''}`}
    </td></tr>`;
  const table = (rows, empty) => `<div class="tbl-wrap"><table>
    <thead><tr><th>提交时间</th><th>类型</th><th>动作</th><th>内容</th>
      <th>申请人</th><th>状态</th><th>操作</th></tr></thead>
    <tbody>${rows.map(tr).join('') || `<tr><td colspan="7"><div class="empty">${empty}</div></td></tr>`}</tbody>
    </table></div>`;
  modal({
    title: isAdmin ? '基础资料审核申请' : '我的申请',
    wide: true,
    body: `<div class="hint">新增 / 删除往来单位与资金账户只有管理员能直接执行；
      其他角色提交后需管理员通过才生效。待审核的删除申请会把该记录<b>冻结</b>，
      审核通过前不能用于新单据、收付款或发票。</div>
      <h3 style="margin:16px 0 8px">待审核（${pending.length}）</h3>
      ${table(pending, '没有待审核的申请')}
      <h3 style="margin:18px 0 8px">最近处理</h3>
      ${table(history, '还没有处理记录')}`,
    foot: '<button class="btn" data-close>关闭</button>',
  });
}

/* ---------------- 往来单位的收付款银行账号 ---------------- */
async function partnerBanksModal(partnerId, partnerName) {
  const list = await api(`/partners/${partnerId}/bank-accounts`);
  const isAdmin = can('ADMIN');
  const rows = list.map((b) => `<tr>
    <td>${esc(b.bank_name || '-')}</td>
    <td class="mono small">${esc(b.account_no)}${b.is_default
      ? ' <span class="tag t-blue">默认</span>' : ''}</td>
    <td>${esc(b.account_name || '-')}</td>
    <td>${esc(b.currency_code || 'CNY')}</td>
    <td class="muted small">${esc(b.remark || '')}</td>
    <td style="white-space:nowrap">${isAdmin ? `
      <button class="btn sm" data-act="pba-edit" data-pid="${partnerId}" data-id="${b.id}"
        data-name="${esc(partnerName)}">${icon('pencil', 14)}编辑</button>
      <button class="btn sm danger" data-act="pba-del" data-pid="${partnerId}" data-id="${b.id}"
        data-name="${esc(partnerName)}">${icon('trash', 14)}删除</button>`
      : '<span class="muted small">只读</span>'}</td>
  </tr>`).join('');
  modal({
    title: `银行账号 · ${partnerName}`,
    wide: true,
    body: `<div class="hint">登记该单位的收付款账号，付款登记时可从这里选；同一账号不能重复，默认账号只有一个。</div>
      ${isAdmin ? `<div style="margin:12px 0"><button class="btn primary" data-act="pba-new"
        data-pid="${partnerId}" data-name="${esc(partnerName)}">${icon('plus', 16)}新增账号</button></div>` : ''}
      <div class="tbl-wrap"><table><thead><tr>
        <th>开户行</th><th>账号</th><th>账户名称</th><th>币种</th><th>备注</th><th>操作</th>
      </tr></thead><tbody>${rows || `<tr><td colspan="6"><div class="empty">还没有登记银行账号</div></td></tr>`}</tbody></table></div>`,
    foot: '<button class="btn" data-close>关闭</button>',
  });
}

function bankAccountModal(partnerId, partnerName, rec) {
  const r = rec || {};
  const v = (x) => esc(x == null ? '' : x);
  modal({
    title: (rec ? '编辑' : '新增') + '银行账号',
    body: `<div class="form">
      <div class="field full"><label>所属单位</label><input value="${esc(partnerName)}" disabled></div>
      <div class="field"><label>开户行</label><input id="bBank" maxlength="64" value="${v(r.bank_name)}"
        placeholder="如 招商银行深圳分行"></div>
      <div class="field"><label>银行账号 *</label><input id="bNo" maxlength="40" value="${v(r.account_no)}"
        placeholder="数字/字母，6-40 位"></div>
      <div class="field"><label>账户名称</label><input id="bName" maxlength="64" value="${v(r.account_name)}"></div>
      <div class="field"><label>币种</label><select id="bCcy">${optCurrencies(r.currency_code || 'CNY')}</select></div>
      <div class="field"><label>备注</label><input id="bRemark" maxlength="100" value="${v(r.remark)}"></div>
      <div class="field"><label>设为默认</label>
        <label class="small" style="display:flex;gap:6px;align-items:center;height:38px">
          <input type="checkbox" id="bDefault" ${r.is_default ? 'checked' : ''}> 默认账号</label></div>
    </div>`,
    foot: `<button class="btn" data-close>取消</button>
      <button class="btn primary" id="bOk">${rec ? '保存' : '新增'}</button>`,
  });
  $('#bOk').onclick = async () => {
    const btn = $('#bOk');
    const payload = {
      bank_name: $('#bBank').value.trim(), account_no: $('#bNo').value.trim(),
      account_name: $('#bName').value.trim(), currency_code: $('#bCcy').value,
      remark: $('#bRemark').value.trim(), is_default: $('#bDefault').checked ? 1 : 0,
    };
    if (!payload.account_no) return toast('银行账号必填', true);
    if (!/^[0-9A-Za-z\- ]{6,40}$/.test(payload.account_no)) {
      return toast('银行账号格式不正确（数字/字母，可含空格和短横线，6-40 位）', true);
    }
    btn.disabled = true;
    try {
      const path = `/partners/${partnerId}/bank-accounts${rec ? '/' + rec.id : ''}`;
      await api(path, rec ? 'PUT' : 'POST', payload);
      closeModal();
      toast(rec ? '已保存' : '已新增');
      await refresh();
      await partnerBanksModal(partnerId, partnerName);
    } catch (e) {
      toast(e.message, true);
      btn.disabled = false;
    }
  };
}

function rateModal() {
  modal({
    title: '新增汇率', body: `<div class="form">
      <div class="field"><label>币种 *</label><select id="fCcy">${optCurrencies('USD')}</select></div>
      <div class="field"><label>生效日期 *</label><input type="date" id="fDate" value="${todayStr()}"></div>
      <div class="field full"><label>汇率（1 原币 = ? 本位币）*</label>
        <input id="fRate" placeholder="如 7.2250" inputmode="decimal">
        <div class="hint">常用币种会显示 ★；没有的币种可点上方「新增币种」添加</div></div>
    </div>`,
    onOk: async () => {
      await api('/rates', 'POST', {
        currency_code: $('#fCcy').value, rate_date: $('#fDate').value, rate: $('#fRate').value,
      });
      await loadBoot();
      toast('已保存');
    },
  });
}

function newCurrencyModal() {
  modal({
    title: '新增币种', body: `<div class="form">
      <div class="field"><label>币种代码 *</label>
        <input id="fNewCode" placeholder="如 SGD" maxlength="3" style="text-transform:uppercase"></div>
      <div class="field"><label>名称</label><input id="fNewName" placeholder="如 新加坡元"></div>
      <div class="field"><label>符号</label><input id="fNewSym" placeholder="如 S$"></div>
      <div class="field"><label>小数位</label><input id="fNewDp" value="2" inputmode="numeric"></div>
      <div class="hint full">新增币种后，到「汇率」页维护它的汇率；常用币种可以在汇率页勾选。</div>
    </div>`,
    onOk: async () => {
      await api('/currencies', 'POST', {
        code: ($('#fNewCode').value || '').trim().toUpperCase(),
        name: ($('#fNewName').value || '').trim() || undefined,
        symbol: ($('#fNewSym').value || '').trim(),
        decimal_places: Number($('#fNewDp').value) || 2,
      });
      await loadBoot();
      toast('币种已添加');
    },
  });
}

/* ---------------- 往来单位分组 ---------------- */
async function groupModal() {
  const groups = await api('/partner-groups');
  modal({
    title: '往来单位分组',
    body: `<div style="margin-bottom:14px">
      ${groups.length ? groups.map((g) => `<div class="lrow">
        <div class="ic blue">${esc(String(g.name).slice(0, 1))}</div>
        <div class="who"><div>${esc(g.name)}</div><div>${g.count} 个单位</div></div>
        <button class="btn sm" data-act="group-move" data-id="${g.id}" data-dir="-1">${icon('chevron-up', 14)}</button>
        <button class="btn sm" data-act="group-move" data-id="${g.id}" data-dir="1">${icon('chevron-down', 14)}</button>
        <button class="btn sm" data-act="group-rename" data-id="${g.id}"
          data-name="${esc(g.name)}">重命名</button>
        <button class="btn sm danger" data-act="group-del" data-id="${g.id}">删除</button>
      </div>`).join('') : '<div class="empty">还没有分组，先添加一个</div>'}
      </div>
      <div style="display:flex;gap:8px">
        <input id="gName" placeholder="如：华东客户、长期供应商"
          style="flex:1;padding:9px 11px;border:1px solid var(--line);border-radius:9px">
        <button class="btn primary" data-act="group-add">添加</button>
      </div>
      <div class="hint" style="margin-top:10px">
        删除分组不会删除单位，只会把组内单位变为「未分组」。</div>`,
    foot: '<button class="btn" data-close>关闭</button>',
  });
}

/* ---------------- 用户管理 ---------------- */
const ROLE_OPT = `<option value="CLERK">录入员</option>
  <option value="APPROVER">审核员</option><option value="ADMIN">管理员</option>`;

function userModal() {
  modal({
    title: '新增用户',
    body: `<div class="form">
      <div class="field"><label>登录名 *</label><input id="uLogin" placeholder="至少 3 位"></div>
      <div class="field"><label>姓名 *</label><input id="uName"></div>
      <div class="field"><label>角色 *</label><select id="uRole">${ROLE_OPT}</select></div>
      <div class="field"><label>邮箱（用于密码找回）</label>
        <input id="uEmail" type="email" placeholder="name@company.com"></div>
      <div class="field full"><label>初始密码 *</label><input id="uPwd" type="password">
        <div class="hint">至少 8 位，含字母和数字；首次登录需修改</div></div>
    </div>`,
    onOk: async () => {
      await api('/users', 'POST', {
        login: $('#uLogin').value.trim(), name: $('#uName').value.trim(),
        role: $('#uRole').value, password: $('#uPwd').value,
        email: $('#uEmail').value.trim(),
      });
      toast('已创建，请通知对方首次登录后修改密码');
    },
  });
}

function userEditModal(u) {
  modal({
    title: '调整用户 · ' + u.name,
    body: `<div class="form">
      <div class="field"><label>姓名</label><input id="uName" value="${esc(u.name)}"></div>
      <div class="field"><label>角色</label><select id="uRole">
        <option value="CLERK" ${u.role === 'CLERK' ? 'selected' : ''}>录入员</option>
        <option value="APPROVER" ${u.role === 'APPROVER' ? 'selected' : ''}>审核员</option>
        <option value="ADMIN" ${u.role === 'ADMIN' ? 'selected' : ''}>管理员</option>
      </select></div>
      <div class="field"><label>状态</label><select id="uActive">
        <option value="1" ${u.active == 1 ? 'selected' : ''}>启用</option>
        <option value="0" ${u.active == 0 ? 'selected' : ''}>停用</option>
      </select></div>
      <div class="field full"><label>邮箱（用于密码找回）</label>
        <input id="uEmail" type="email" value="${esc(u.email || '')}"
          placeholder="name@company.com"></div>
    </div>`,
    onOk: async () => {
      await api(`/users/${u.id}`, 'PUT', {
        name: $('#uName').value.trim(), role: $('#uRole').value,
        is_active: Number($('#uActive').value), email: $('#uEmail').value.trim(),
      });
      toast('已更新');
    },
  });
}

function userResetModal(id) {
  modal({
    title: '重置密码',
    body: `<div class="form"><div class="field full">
      <label>新密码</label><input id="uPwd" type="password">
      <div class="hint">重置后该用户下次登录需再次修改</div></div></div>`,
    onOk: async () => {
      const r = await api(`/users/${id}/reset`, 'POST', { password: $('#uPwd').value });
      toast(r.sessions_revoked
        ? `密码已重置，已踢下线 ${r.sessions_revoked} 个会话` : '密码已重置');
    },
  });
}

/* ---------------- 提醒中心 ---------------- */
async function viewReminders() {
  const d = await api('/reminders');
  const admin = can('ADMIN');
  const s = d.settings || {};
  const emptyRow = (n, t) => `<tr><td colspan="${n}"><div class="empty">${t}</div></td></tr>`;

  const table = (rows, cols, map) => `<div class="tbl-wrap" style="border:0">
    <table><thead><tr>${cols.map((c, i) =>
    `<th class="${i >= cols.length - 1 ? 'num' : ''}">${c}</th>`).join('')}</tr></thead>
    <tbody>${rows.length ? rows.map(map).join('') : emptyRow(cols.length, '暂无')}</tbody></table></div>`;

  $('#view').innerHTML = `
    <div class="page-head">
      <div><h1>提醒中心</h1><p>逾期与待开票事项汇总，可推送至邮箱或企业微信群</p></div>
      ${admin ? `<button class="btn primary" data-act="remind-send">${icon('reminders', 16)}立即推送</button>` : ''}
    </div>

    <div class="grid g4" style="margin-bottom:14px">
      <div class="stat clickable" data-act="drill" data-dir="AR" data-filter="overdue"
        title="点击查看逾期应收明细"><div class="lbl">逾期应收
          <span class="drill-arrow">${icon('chevron-right', 12)}</span></div>
        <div class="val" style="color:var(--red)">¥${num(d.totals.ar)}</div>
        <div class="sub">${d.counts.ar} 笔 · 点击查看</div></div>
      <div class="stat clickable" data-act="drill" data-dir="AP" data-filter="overdue"
        title="点击查看逾期应付明细"><div class="lbl">逾期应付
          <span class="drill-arrow">${icon('chevron-right', 12)}</span></div>
        <div class="val" style="color:var(--amber)">¥${num(d.totals.ap)}</div>
        <div class="sub">${d.counts.ap} 笔 · 点击查看</div></div>
      <div class="stat clickable" data-act="drill" data-dir="AR" data-filter="pending"
        title="点击查看已收款待开票明细"><div class="lbl">已收款待开票
          <span class="drill-arrow">${icon('chevron-right', 12)}</span></div>
        <div class="val">¥${num(d.totals.pending)}</div>
        <div class="sub">${d.counts.pending} 笔 · 点击查看</div></div>
      <div class="stat"><div class="lbl">统计日期</div>
        <div class="val" style="font-size:18px">${d.date}</div>
        <div class="sub">每日 ${s.remind_hour || 9}:00 自动检查</div></div>
    </div>

    <div class="grid g2" style="margin-bottom:14px">
      <div class="card"><h3>逾期应收（客户欠我们）</h3>
        ${table(d.overdue_ar, ['往来单位', '单据号', '逾期', '未结金额'],
    (x) => `<tr class="clickable" data-act="drill" data-dir="AR" data-filter="overdue"
          data-no="${esc(x.doc_no)}" title="查看单据">
          <td>${esc(x.partner)}</td>
          <td class="mono small">${esc(x.doc_no)}<div class="muted">${esc(x.due_date)}</div></td>
          <td><span class="tag t-red">${x.days} 天</span></td>
          <td class="num">${esc(x.currency)} ${num(x.outstanding, 2)}
            <span class="drill-arrow">${icon('chevron-right', 14)}</span></td></tr>`)}
      </div>
      <div class="card"><h3>逾期应付（我们欠供应商）</h3>
        ${table(d.overdue_ap, ['往来单位', '单据号', '逾期', '未结金额'],
      (x) => `<tr class="clickable" data-act="drill" data-dir="AP" data-filter="overdue"
          data-no="${esc(x.doc_no)}" title="查看单据">
          <td>${esc(x.partner)}</td>
          <td class="mono small">${esc(x.doc_no)}<div class="muted">${esc(x.due_date)}</div></td>
          <td><span class="tag t-amber">${x.days} 天</span></td>
          <td class="num">${esc(x.currency)} ${num(x.outstanding, 2)}
            <span class="drill-arrow">${icon('chevron-right', 14)}</span></td></tr>`)}
      </div>
    </div>

    <div class="card" style="margin-bottom:14px"><h3>已收款待开票</h3>
      ${table(d.pending_invoice, ['往来单位', '单据号', '币种', '待开票金额', '折本位币'],
    (x) => `<tr class="clickable" data-act="drill" data-dir="AR" data-filter="pending"
        data-no="${esc(x.doc_no)}" title="查看单据">
        <td>${esc(x.partner)}</td><td class="mono small">${esc(x.doc_no)}</td>
        <td>${esc(x.currency)}</td><td class="num">${num(x.amount, 2)}</td>
        <td class="num">¥${num(x.amount_base)}
          <span class="drill-arrow">${icon('chevron-right', 14)}</span></td></tr>`)}
    </div>

    ${admin ? `
    <div class="card" style="margin-bottom:14px">
      <h3>推送设置</h3>
      <div class="hint">推送渠道、SMTP 与检查时间已移到「系统设置 → 推送设置」统一管理。</div>
      <div style="margin-top:10px">
        <button class="btn" data-act="go" data-v="settings">${icon('sliders', 16)}前往系统设置</button>
      </div>
    </div>

    <div class="card"><h3>推送记录（最近 10 条）</h3>
      ${table(d.log, ['类型', '目标', '时间', '结果'],
    (x) => `<tr><td>${esc(x.kind)}</td><td class="small">${esc(x.target || '-')}</td>
        <td class="small muted">${esc(x.sent_at)}</td>
        <td><span class="tag ${x.result === 'OK' ? 't-green' : x.result === 'FAIL' ? 't-red' : 't-gray'}">
          ${esc(x.result)}</span> <span class="muted small">${esc(x.detail || '')}</span></td></tr>`)}
    </div>` : '<div class="card"><div class="hint">推送设置仅管理员可见。</div></div>'}
  `;
}

/* ---------------- 系统设置 ---------------- */
const SET_TABS = [['company', '公司信息'], ['push', '推送设置'],
  ['security', '安全策略'], ['match', '发票匹配'], ['ledger', '账套管理'], ['data', '数据备份']];

async function viewSettings() {
  if (!can('ADMIN')) {
    $('#view').innerHTML = '<div class="empty">系统设置仅管理员可访问</div>';
    return;
  }
  const tab = S.setTab || 'company';
  $('#view').innerHTML = `
    <div class="page-head">
      <div><h1>系统设置</h1><p>公司抬头、推送渠道、安全策略与账套管理</p></div>
    </div>
    <div class="toolbar"><div class="seg">
      ${SET_TABS.map(([k, t]) => `<button class="${tab === k ? 'on' : ''}"
        data-act="set-tab" data-v="${k}">${t}</button>`).join('')}
    </div></div>
    <div id="setBody"><div class="empty">加载中…</div></div>`;
  const body = $('#setBody');
  try {
    if (tab === 'company') await setCompany(body);
    else if (tab === 'push') await setPush(body);
    else if (tab === 'security') await setSecurity(body);
    else if (tab === 'match') await setMatchRules(body);
    else if (tab === 'data') await setDataBackup(body);
    else await setLedger(body);
  } catch (e) {
    body.innerHTML = `<div class="empty">加载失败：${esc(e.message)}</div>`;
  }
}

async function setMatchRules(body) {
  const conf = await api('/invoices/match-rules');
  const rules = (conf.rules || []).map((r) => `<tr class="mr-rule" data-key="${esc(r.key)}">
      <td><label style="display:flex;gap:6px;align-items:center">
        <input type="checkbox" class="mr-on" ${r.enabled ? 'checked' : ''}> 启用</label></td>
      <td>${esc(r.label)}</td>
      <td class="num"><input class="date-in mr-w" style="width:80px" inputmode="numeric"
        value="${Number(r.weight)}"></td>
    </tr>`).join('');
  body.innerHTML = `<div class="card"><h3>发票匹配规则</h3>
    <div class="hint">用于「智能推荐关联」打分。权重越高越重要；同一候选的所有匹配项累加后，
      除以全部启用规则的权重和得到置信度。修改后对新推荐立即生效，不影响已建立的关联。</div>
    <div class="form" style="margin-top:12px">
      <div class="field"><label>候选窗口（天）</label>
        <input id="mrWindow" class="date-in" inputmode="numeric" value="${Number(conf.window_days)}">
        <div class="hint">只在该时间范围内找候选，避免全表扫描</div></div>
      <div class="field"><label>返回候选数</label>
        <input id="mrMax" class="date-in" inputmode="numeric" value="${Number(conf.max_candidates)}"></div>
      <div class="field"><label>最低置信度（0-100）</label>
        <input id="mrMin" class="date-in" inputmode="numeric" value="${Number(conf.min_confidence)}"></div>
    </div>
    <div class="tbl-wrap" style="margin-top:12px"><table><thead><tr>
      <th style="width:90px">开关</th><th>规则</th><th class="num" style="width:100px">权重</th>
    </tr></thead><tbody>${rules}</tbody></table></div>
    <div style="margin-top:12px;display:flex;gap:8px;align-items:center">
      <button class="btn primary" data-act="match-save">保存规则</button>
      <span class="muted small">需要我确认的默认权重：结算单号 45 / 票号 40 / 金额 30 / 日期 15 / 单位 15</span>
    </div></div>`;
}

async function setCompany(body) {
  const c = await api('/settings/company');
  body.innerHTML = `<div class="card"><h3>公司信息</h3>
    <div class="hint">用于导出对账单抬头、提醒邮件署名，以及页面顶部显示。</div>
    <div class="form" style="margin-top:12px">
      <div class="field"><label>公司名称 *</label>
        <input id="coNameIn" value="${esc(c.company_name)}" maxlength="64"></div>
      <div class="field"><label>简称</label>
        <input id="coShort" value="${esc(c.company_short)}" maxlength="32"></div>
      <div class="field"><label>税号</label>
        <input id="coTax" value="${esc(c.company_tax_no)}" maxlength="32"></div>
      <div class="field"><label>电话</label>
        <input id="coPhone" value="${esc(c.company_phone)}" maxlength="32"></div>
      <div class="field"><label>邮箱</label>
        <input id="coEmail" type="email" value="${esc(c.company_email)}" maxlength="64"></div>
      <div class="field"><label>开户行</label>
        <input id="coBank" value="${esc(c.company_bank)}" maxlength="64"></div>
      <div class="field full"><label>地址</label>
        <input id="coAddr" value="${esc(c.company_address)}" maxlength="128"></div>
      <div class="field"><label>银行账号</label>
        <input id="coAcct" value="${esc(c.company_bank_account)}" maxlength="64"></div>
      <div class="field full"><label>对账单备注</label>
        <input id="coNote" value="${esc(c.company_note)}" maxlength="200"
          placeholder="如：请于到期日前付款，逾期请及时沟通"></div>
    </div>
    <div style="margin-top:12px"><button class="btn primary" data-act="company-save">保存公司信息</button></div>
  </div>`;
}

async function setPush(body) {
  const s = await api('/settings');
  body.innerHTML = `<div class="card"><h3>推送设置</h3>
    <div class="hint">逾期与待开票提醒每天检查一次；邮件走下面的 SMTP 配置。</div>
    <div class="form" style="margin-top:12px">
      <div class="field"><label>每日检查时间（小时，0–23）</label>
        <input id="sHour" type="number" min="0" max="23" step="1"
          value="${esc(s.remind_hour || '9')}"></div>
      <div class="field"><label>邮件通知</label>
        <select id="sEmailOn">
          <option value="1" ${s.remind_email === '1' ? 'selected' : ''}>开启</option>
          <option value="0" ${s.remind_email !== '1' ? 'selected' : ''}>关闭</option>
        </select></div>
      <div class="field"><label>SMTP 主机</label>
        <input id="sHost" value="${esc(s.smtp_host || '')}" placeholder="smtp.example.com"></div>
      <div class="field"><label>端口</label>
        <input id="sPort" type="number" min="1" max="65535"
          value="${esc(s.smtp_port || '465')}" placeholder="465=SSL / 587=STARTTLS"></div>
      <div class="field"><label>账号</label><input id="sUser" value="${esc(s.smtp_user || '')}"></div>
      <div class="field"><label>密码 / 授权码</label>
        <input id="sPass" type="password"
          placeholder="${s.smtp_pass_set ? '已设置，留空不修改' : '未设置'}">
        ${s.smtp_pass_set ? `<label class="small muted" style="display:flex;gap:6px;margin-top:6px">
          <input type="checkbox" id="sPassClear" style="width:auto">清除已保存的密码</label>` : ''}</div>
      <div class="field"><label>发件人</label><input id="sFrom" value="${esc(s.mail_from || '')}"></div>
      <div class="field"><label>收件人（逗号分隔）</label><input id="sTo" value="${esc(s.mail_to || '')}"></div>
      <div class="field"><label>企业微信通知</label>
        <select id="sWecomOn">
          <option value="1" ${s.remind_wecom === '1' ? 'selected' : ''}>开启</option>
          <option value="0" ${s.remind_wecom !== '1' ? 'selected' : ''}>关闭</option>
        </select></div>
      <div class="field"><label>企业微信 Webhook</label>
        <input id="sHook" placeholder="${s.wecom_webhook_set
    ? `已设置（${esc(s.wecom_webhook_host || '')}），留空不修改` : 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=...'}">
        ${s.wecom_webhook_set ? `<label class="small muted" style="display:flex;gap:6px;margin-top:6px">
          <input type="checkbox" id="sHookClear" style="width:auto">清除已保存的 Webhook</label>` : ''}</div>
    </div>
    <div style="margin-top:12px;display:flex;gap:8px;align-items:center">
      <button class="btn primary" data-act="remind-save">保存设置</button>
      <span class="hint">保存后可到「提醒中心 → 立即推送」验证</span>
    </div>
  </div>`;
}

async function setSecurity(body) {
  const p = await api('/settings/security');
  body.innerHTML = `<div class="card"><h3>安全策略</h3>
    <div class="form" style="margin-top:12px">
      <div class="field"><label>强制双因素的角色</label>
        <input id="secRoles" value="${esc(p.require_2fa_roles || '')}"
          placeholder="ADMIN,APPROVER（留空不强制）">
        <div class="hint">填 ADMIN 表示管理员必须绑定验证器才能使用系统。
          <b>保存后若你还没绑定，会立刻被要求去绑定</b>，请先准备好验证器 App。</div></div>
      <div class="field"><label>双人复核（SoD）</label>
        <select id="secSod">
          <option value="0" ${p.sod_enforce === '1' ? '' : 'selected'}>关闭（小团队单人可用）</option>
          <option value="1" ${p.sod_enforce === '1' ? 'selected' : ''}>开启：不能审核自己录入的单据</option>
        </select>
        <div class="hint">开启后录入员与审核员必须是两个人，适合有内控要求的团队。</div></div>
      <div class="field"><label>重置链接基址</label>
        <input id="secBase" value="${esc(p.public_base_url || '')}"
          placeholder="https://books.example.com">
        <div class="hint">密码找回邮件里的链接前缀，必须是完整地址。</div></div>
    </div>
    <div style="margin-top:12px"><button class="btn primary" data-act="sec-save">保存安全策略</button></div>
  </div>
  <div class="card" style="margin-top:14px"><h3>我的双因素</h3>
    <div class="hint">绑定验证器、生成恢复码、查看登录设备请在「安全」弹窗中操作。</div>
    <div style="margin-top:10px"><button class="btn" data-act="open-security">${icon('lock', 16)}打开安全设置</button></div>
  </div>`;
}

async function setLedger(body) {
  if (!(S.boot.ledger && S.boot.ledger.can_manage)) {
    body.innerHTML = `<div class="card"><h3>账套</h3>
      <div class="hint">账套的新建、改名、删除和规模统计仅允许控制账套
      <b>${esc(S.boot.ledger.control_code || 'main')}</b> 的管理员操作。<br>
      当前账套：<b>${esc(S.boot.ledger.name || S.boot.ledger.code)}</b>。
      如需切换账套，请退出后在登录页选择。</div></div>`;
    return;
  }
  const [list, stats] = await Promise.all([api('/ledgers'), api('/ledgers/stats')]);
  const cur = list.current;
  const rows = stats.map((x) => `<tr>
      <td><b>${esc(x.name)}</b>${x.code === cur
    ? ' <span class="tag t-green">当前</span>' : ''}</td>
      <td class="mono small">${esc(x.code)}</td>
      <td class="num">${x.users}</td>
      <td class="num">${x.docs}</td>
      <td class="num">${(x.size / 1024 / 1024).toFixed(2)} MB</td>
      <td class="muted small">${esc(x.created_at || '-')}</td>
      <td style="white-space:nowrap">
        <button class="btn sm" data-act="ledger-rename" data-code="${esc(x.code)}"
          data-name="${esc(x.name)}">改名</button>
        ${x.code === cur ? '<span class="muted small" style="margin-left:6px">使用中</span>'
    : `<button class="btn sm" data-act="ledger-switch" data-code="${esc(x.code)}">切换</button>
       <button class="btn sm danger" data-act="ledger-delete"
         data-code="${esc(x.code)}" data-name="${esc(x.name)}">删除</button>`}
      </td></tr>`).join('');
  body.innerHTML = `<div class="card"><h3>账套</h3>
    <div class="hint">一个账套一个独立数据库（含独立的用户与基础资料）。
      新建账套会用你当前的登录名和密码创建管理员。</div>
    <div class="tbl-wrap" style="border:0;margin-top:12px"><table>
      <thead><tr><th>名称</th><th>编码</th><th class="num">用户</th><th class="num">单据</th>
        <th class="num">大小</th><th>创建时间</th><th>操作</th></tr></thead>
      <tbody>${rows}</tbody></table></div>
    <div style="margin-top:14px">
      <button class="btn primary" data-act="ledger-new">${icon('plus', 16)}新增账套</button>
    </div>
    <div class="hint" style="margin-top:12px">
      删除账套：整个目录会归档到 <code>data/trash/&lt;编码&gt;-时间戳</code>（可人工恢复），
      账套登记同时移除，之后同编码可重新创建。<br>
      默认账套 main 也可以删除（演示数据用完即删），但「当前使用中」的账套不能删
      ——要删当前账套请先切换到其他账套；系统至少保留一个账套。删除前建议先做一次备份。</div>
  </div>
  <div class="card" style="margin-top:14px"><h3>切换说明</h3>
    <div class="hint">切换账套后需要重新登录——每个账套的账号体系是独立的。
      当前账套：<b>${esc((stats.find((x) => x.code === cur) || {}).name || cur)}</b>。</div>
  </div>`;
}

async function setDataBackup(body) {
  const [list, periods, bpwd] = await Promise.all([
    api('/admin/backups'), api('/admin/periods'), api('/admin/backup/password')]);
  const pwdState = bpwd.configured
    ? `<span style="color:#1a7f37">已启用加密</span>（来源：${
        bpwd.source === 'env' ? '环境变量 BOOKS_BACKUP_PASSWORD' : '下方设置项'}）`
    : '<span style="color:#b42318">未加密</span>：备份里只有账目、不含 2FA 密钥，但备份文件本身可被直接读取';
  const periodRows = (periods || []).map((x) => `<tr>
      <td class="mono">${esc(x.period)}</td>
      <td class="small">${esc(x.locked_by || '-')}</td>
      <td class="muted small">${esc(x.locked_at || '-')}</td>
      <td class="muted small">${esc(x.note || '')}</td>
      <td><button class="btn sm" data-act="period-unlock" data-p="${esc(x.period)}">解锁</button></td>
    </tr>`).join('') || '<tr><td colspan="5" class="muted small">还没有锁定任何期间</td></tr>';
  const rows = (list || []).slice(0, 10).map((x) => `<tr>
      <td class="mono small">${esc(x.file)}</td>
      <td class="num">${(x.size / 1024).toFixed(0)} KB</td>
      <td class="muted small">${esc(x.created_at || '-')}</td></tr>`).join('')
    || '<tr><td colspan="3" class="muted small">还没有备份</td></tr>';
  body.innerHTML = `<div class="card"><h3>备份加密</h3>
    <div class="hint">当前状态：${pwdState}</div>
    <div class="form" style="margin-top:12px">
      <div class="field"><label>备份口令（至少 8 位，留空取消加密）</label>
        <input id="bkpPwd" type="password" placeholder="设置后每日备份输出 .zip.enc">
        <div class="hint">生产建议用环境变量 <code>BOOKS_BACKUP_PASSWORD</code>，口令就不会存进数据库。
          启用后备份包含 TOTP 密钥，恢复时需同一口令。</div></div>
    </div>
    <div style="margin-top:10px"><button class="btn primary" data-act="backup-pwd">保存口令</button></div>
  </div>
  <div class="card" style="margin-top:14px"><h3>数据导出</h3>
    <div class="hint">导出一个完整数据包（数据库 + 附件 + 恢复所需密钥），可直接下载存档或搬到另一台机器恢复。
      <b>包含全部账务数据与密码哈希</b>，请按财务资料密级保管。</div>
    <div class="form" style="margin-top:12px">
      <div class="field"><label>加密口令（选填，至少 8 位）</label>
        <input id="expPwd" type="password" placeholder="留空则不加密，直接下载 zip">
        <div class="hint">填了口令会下载 .zip.enc，恢复时需要同一口令解密。</div></div>
    </div>
    <div style="margin-top:12px;display:flex;gap:8px">
      <button class="btn primary" data-act="data-export">导出数据包</button>
      <button class="btn" data-act="backup-now">仅在服务器留一份备份</button>
    </div>
  </div>
  <div class="card" style="margin-top:14px"><h3>会计期间锁定</h3>
    <div class="hint">锁定后该月禁止补录、改单、登记流水与发票，报表数字不再被追溯改动。
      建议月报确认后锁定上月。</div>
    <div class="form" style="margin-top:12px">
      <div class="field"><label>要锁定的月份</label>
        <input id="lockPeriod" type="month"></div>
      <div class="field"><label>备注（选填）</label>
        <input id="lockNote" placeholder="如：10 月月报已出"></div>
    </div>
    <div style="margin-top:10px"><button class="btn primary" data-act="period-lock">锁定该期间</button></div>
    <div class="tbl-wrap" style="border:0;margin-top:12px"><table>
      <thead><tr><th>已锁定期间</th><th>锁定人</th><th>时间</th><th>备注</th><th></th></tr></thead>
      <tbody>${periodRows}</tbody></table></div>
  </div>
  <div class="card" style="margin-top:14px"><h3>审计日志完整性</h3>
    <div class="hint">操作日志带哈希链：任何一条被改动或删除，后续链都会对不上。
      建议每周点一次，尤其在对账单导出前。</div>
    <div style="margin-top:10px"><button class="btn" data-act="oplog-verify">校验审计链</button></div>
    <div id="oplogResult" style="margin-top:10px"></div>
  </div>
  <div class="card" style="margin-top:14px"><h3>最近备份</h3>
    <div class="tbl-wrap" style="border:0"><table>
      <thead><tr><th>文件</th><th class="num">大小</th><th>时间</th></tr></thead>
      <tbody>${rows}</tbody></table></div>
    <div class="hint">备份保留：最近 7 天每日一份 + 最近 4 周每周一份。</div>
  </div>`;
}

async function exportDataPackage() {
  const pwd = ($('#expPwd')?.value || '').trim();
  if (pwd && pwd.length < 8) return toast('加密口令至少 8 位', true);
  const r = await fetch('/api/admin/export', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: pwd }),
  });
  if (!r.ok) {
    let msg = '导出失败';
    try { msg = (await r.json()).error || msg; } catch (_) { /* ignore */ }
    return toast(msg, true);
  }
  const blob = await r.blob();
  const cd = r.headers.get('Content-Disposition') || '';
  const m = /filename\*=UTF-8''([^;]+)/.exec(cd);
  const name = m ? decodeURIComponent(m[1]) : 'bookslite-export.zip';
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 3000);
  toast(pwd ? '已导出加密数据包' : '已导出数据包');
}

function ledgerNewModal() {
  modal({
    title: '新增账套',
    body: `<div class="form">
      <div class="field"><label>账套名称 *</label>
        <input id="lgName" placeholder="如：2026 年度账" maxlength="32"></div>
      <div class="field"><label>账套编码 *</label>
        <input id="lgCode" placeholder="如：2026（小写字母/数字/下划线）" maxlength="32"></div>
    </div>
    <div class="hint" style="margin-top:10px">
      新账套是独立数据库：自带一套币种与空的基础资料，不包含当前账套的任何业务数据。
      管理员账号沿用你现在的登录名与密码，首次进入建议立即核对「公司信息」。
    </div>`,
    okText: '创建',
    onOk: async () => {
      const r = await api('/ledgers', 'POST', {
        name: $('#lgName').value.trim(), code: $('#lgCode').value.trim().toLowerCase(),
      });
      toast(`账套「${r.name}」已创建，可用当前账号登录`);
      await refresh();
    },
  });
}

function ledgerDeleteModal(code, name) {
  modal({
    title: `删除账套「${name}」`,
    body: `<div class="hint" style="line-height:1.8">
      删除后：<b>整个账套目录</b>（数据库、附件、备份）会归档到
      <code>data/trash/${esc(code)}-时间戳</code>，账套登记同时移除；
      需要时可由管理员从 trash 目录人工恢复，同编码之后也可以重新创建。<br>
      默认账套 main 也可以删除，但当前使用中的账套不能删（要删当前账套请先切换）；
      系统至少保留一个账套。<br>
      建议删除前先在「导入导出」做一次备份。
    </div>
    <div class="field" style="margin-top:14px"><label>请输入账套编码 <b>${esc(code)}</b> 确认 *</label>
      <input id="lgDelCode" placeholder="${esc(code)}" autocomplete="off"></div>`,
    okText: '确认删除',
    onOk: async () => {
      const typed = ($('#lgDelCode').value || '').trim().toLowerCase();
      if (typed !== code) throw new Error('输入的编码不一致，已取消删除');
      const r = await api(`/ledgers/${encodeURIComponent(code)}`, 'DELETE', { confirm: code });
      toast(`已删除账套「${name}」，归档于 ${r.archived_to || 'data/trash/'}`);
      await refresh();
    },
  });
}

function ledgerRenameModal(code, name) {
  modal({
    title: `重命名账套「${name}」`,
    body: `<div class="hint">只改显示名称，账套编码 <b>${esc(code)}</b> 与数据都不变；改名后登录页立即显示新名称。</div>
      <div class="field" style="margin-top:14px"><label>账套名称 *</label>
        <input id="lgNewName" value="${esc(name)}" maxlength="32" placeholder="如：演示账套 / 2026 正式账"></div>`,
    okText: '保存',
    onOk: async () => {
      const v = ($('#lgNewName').value || '').trim();
      if (!v) throw new Error('账套名称必填');
      await api(`/ledgers/${encodeURIComponent(code)}`, 'PUT', { name: v });
      await loadBoot();
      toast('账套名称已更新');
      await refresh();
    },
  });
}

/* ---------------- 导入导出 ---------------- */
async function readB64(file) {
  return new Promise((res, rej) => {
    const r = new FileReader();
    r.onload = () => res(String(r.result).split(',')[1]);
    r.onerror = rej;
    r.readAsDataURL(file);
  });
}

async function viewData() {
  const admin = can('ADMIN');
  $('#view').innerHTML = `
    <div class="page-head"><div><h1>导入导出</h1>
      <p>台账与对账单导出、历史数据批量导入、银行流水导入</p></div></div>

    <div class="grid g2" style="margin-bottom:16px">
      <div class="card">
        <h3>导出台账</h3>
        <div class="hint" style="margin-bottom:12px">导出全部记录，本位币口径</div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
          <button class="btn" data-act="export" data-kind="AR">${icon('download', 16)}应收台账</button>
          <button class="btn" data-act="export" data-kind="AP">${icon('download', 16)}应付台账</button>
          <button class="btn" data-act="export" data-kind="INVOICE">${icon('download', 16)}发票台账</button>
          <button class="btn" data-act="export" data-kind="TXN">${icon('download', 16)}资金流水</button>
          <select id="expFmt" class="date-in" style="width:auto">
            <option value="xlsx">Excel</option><option value="csv">CSV</option>
          </select>
        </div>
      </div>

      <div class="card">
        <h3>往来对账单</h3>
        <div class="form">
          <div class="field"><label>往来单位</label>
            <select id="stPartner">${optPartners()}</select></div>
          <div class="field"><label>方向</label>
            <select id="stDir"><option value="AR">应收（对客户）</option>
              <option value="AP">应付（对供应商）</option></select></div>
          <div class="field"><label>起始日期</label><input type="date" id="stFrom"></div>
          <div class="field"><label>截止日期</label><input type="date" id="stTo" value="${todayStr()}"></div>
        </div>
        <div style="margin-top:12px;display:flex;gap:8px;flex-wrap:wrap">
          <button class="btn primary" data-act="export-statement">${icon('download', 16)}导出对账单</button>
          <button class="btn" data-act="export-batches">${icon('search', 16)}导出记录</button>
        </div>
      </div>
    </div>

    ${admin ? `
    <div class="card" style="margin-bottom:16px">
      <div class="sect-head"><h3>银行流水导入</h3>
        <div style="display:flex;gap:8px;align-items:center">
          <button class="btn sm" data-act="tpl" data-kind="bank">${icon('download', 14)}下载模板</button>
          <span class="pill">CSV / XLSX</span></div></div>
      <div class="hint">自动识别「交易日期 / 摘要 / 对方户名 / 收入 / 支出 / 余额」等常见列名，
        按「日期 + 金额 + 对方 + 摘要」去重，并尝试匹配往来单位。导入后为未核销的收付款，可在资金流水页核销。</div>
      <div class="form" style="margin-top:14px">
        <div class="field"><label>导入到账户 *</label><select id="bankAcc">${optAccounts()}</select></div>
        <div class="field"><label>流水文件 *</label>
          <div class="drop" id="bankDrop" style="padding:14px"><div style="margin-bottom:6px">${icon('upload', 20)}</div>点击选择文件，或拖到这里
            <input type="file" id="bankFile" accept=".csv,.txt,.xlsx" style="display:none"></div></div>
      </div>
      <div id="bankPreview" style="margin-top:14px"></div>
    </div>

    <div class="card" style="margin-bottom:16px">
      <div class="sect-head"><h3>税局发票导入</h3>
        <div style="display:flex;gap:8px;align-items:center">
          <button class="btn sm" data-act="tpl" data-kind="tax">${icon('download', 14)}下载模板</button>
          <span class="pill">全量发票查询表</span></div></div>
      <div class="hint">支持电子税局「全量发票查询」导出的 CSV / Excel。以销方名称是否包含本公司名称
        自动判定销项/进项，匹配往来单位（缺失自动创建），按发票号码聚合明细行后去重。</div>
      <div class="form" style="margin-top:14px">
        <div class="field full"><label>发票文件 *</label>
          <div class="drop" id="taxDrop" style="padding:14px"><div style="margin-bottom:6px">${icon('upload', 20)}</div>点击选择文件，或拖到这里
            <input type="file" id="taxFile" accept=".csv,.txt,.xlsx" style="display:none"></div></div>
      </div>
      <div id="taxPreview" style="margin-top:14px"></div>
    </div>
    ` : ''}

    <div class="card" style="margin-bottom:16px">
      <div class="sect-head"><h3>导入记录</h3>
        <span class="muted small">最近 20 次，可撤销（跳过已核销/已关联的数据）</span></div>
      <div id="batchList"><div class="hint">加载中…</div></div>
    </div>

    ${admin ? `
    <div class="card">
      <h3>批量导入历史数据</h3>
      <div class="hint" style="margin-bottom:12px">
        先下载模板，按列填写后上传。系统会先整体校验，任一行有问题则整批不导入。
      </div>
      <div style="display:flex;gap:8px;margin-bottom:14px;flex-wrap:wrap">
        <button class="btn" data-act="tpl" data-kind="docs">${icon('download', 16)}下载应收应付模板</button>
        <button class="btn" data-act="tpl" data-kind="txns">${icon('download', 16)}下载资金流水模板</button>
      </div>
      <div class="form">
        <div class="field"><label>导入类型</label>
          <select id="impKind">
            <option value="docs">应收应付单</option>
            <option value="txns">资金流水</option>
          </select></div>
        <div class="field"><label>选项</label>
          <select id="impConfirm">
            <option value="1">导入后直接确认（推荐）</option>
            <option value="0">导入为草稿</option>
          </select></div>
      </div>
      <div class="drop" id="impDrop" style="margin-top:12px">
        <div style="margin-bottom:6px">${icon('upload', 20)}</div>
        点击选择 .xlsx / .csv 文件，或把文件拖到这里
        <input type="file" id="impFile" accept=".xlsx,.csv" style="display:none">
      </div>
      <div id="impResult" style="margin-top:12px"></div>
      <div style="margin-top:10px;display:flex;gap:8px;flex-wrap:wrap">
        <button class="btn" data-act="imp-batches">${icon('search', 16)}导入批次</button>
        <span class="muted small">上传后可逐行勾选导入，未勾选的数据不会入库</span>
      </div>
    </div>

    <div class="card" style="margin-top:16px">
      <div class="sect-head"><h3>数据备份</h3><span class="pill">每日自动</span></div>
      <div class="hint">每日凌晨自动备份，保留 7 天日备 + 4 周周备。恢复需停服执行
        <code>python backup.py restore &lt;文件&gt;</code>，恢复前会自动备份当前库。</div>
      <div class="toolbar" style="margin-top:12px">
        <button class="btn primary" data-act="backup-now">${icon('download', 16)}立即备份</button>
        <span class="muted small" id="backupHint"></span>
      </div>
      <div id="backupList" class="small muted" style="margin-top:10px">加载中…</div>
    </div>` : ''}
  `;
  if (admin) loadBackups();

  // 银行流水：选文件 → 预览 → 确认
  const bdrop = $('#bankDrop'), bfile = $('#bankFile');
  if (bdrop) {
    bdrop.onclick = () => bfile.click();
    bdrop.ondragover = (e) => { e.preventDefault(); bdrop.classList.add('on'); };
    bdrop.ondragleave = () => bdrop.classList.remove('on');
    bdrop.ondrop = (e) => {
      e.preventDefault(); bdrop.classList.remove('on');
      if (e.dataTransfer.files[0]) bankPreview(e.dataTransfer.files[0]);
    };
    bfile.onchange = () => { if (bfile.files[0]) bankPreview(bfile.files[0]); };
  }

  const tdrop = $('#taxDrop'), tfile = $('#taxFile');
  if (tdrop) {
    tdrop.onclick = () => tfile.click();
    tdrop.ondragover = (e) => { e.preventDefault(); tdrop.classList.add('on'); };
    tdrop.ondragleave = () => tdrop.classList.remove('on');
    tdrop.ondrop = (e) => {
      e.preventDefault(); tdrop.classList.remove('on');
      if (e.dataTransfer.files[0]) taxPreview(e.dataTransfer.files[0]);
    };
    tfile.onchange = () => { if (tfile.files[0]) taxPreview(tfile.files[0]); };
  }
  loadBatches();

  if (!admin) return;
  const drop = $('#impDrop'), file = $('#impFile');
  drop.onclick = () => file.click();
  drop.ondragover = (e) => { e.preventDefault(); drop.classList.add('on'); };
  drop.ondragleave = () => drop.classList.remove('on');
  drop.ondrop = (e) => {
    e.preventDefault(); drop.classList.remove('on');
    if (e.dataTransfer.files[0]) { file.files = e.dataTransfer.files; doImport(e.dataTransfer.files[0]); }
  };
  file.onchange = () => { if (file.files[0]) doImport(file.files[0]); };
}

async function bankPreview(file) {
  const box = $('#bankPreview');
  box.innerHTML = '<div class="hint">解析中…</div>';
  try {
    const b64 = await readB64(file);
    window.__bankFile = { name: file.name, data: b64 };
    const d = await api('/bank-import', 'POST', {
      account_id: Number($('#bankAcc').value), filename: file.name, data: b64, dry_run: '1',
    });
    const S2 = d.summary;
    const rows = d.rows.map((r) => `<tr>
      <td class="muted small">${r.line}</td>
      <td class="small">${r.date || '-'}</td>
      <td class="small">${esc(r.memo || '')}</td>
      <td class="small">${esc(r.party || '')}</td>
      <td class="num">${r.amount || '-'}</td>
      <td>${r.status === 'new' ? '<span class="tag t-green">待导入</span>'
      : r.status === 'dup' ? '<span class="tag t-gray">重复</span>'
        : `<span class="tag t-red" title="${esc(r.error)}">无法识别</span>`}</td>
      <td class="small muted">${r.partner_name ? icon('check', 12) + ' ' + esc(r.partner_name) : '-'}</td>
    </tr>`).join('');

    box.innerHTML = `
      ${d.rate_missing ? `<div class="hint warn" style="margin-bottom:8px">
        ⚠️ 该账户为外币账户但缺少汇率，导入前请先在「基础资料 → 汇率」维护。</div>` : ''}
      <div class="toolbar">
        <span class="tag t-green">可导入 ${S2.new}</span>
        <span class="tag t-gray">重复 ${S2.dup}</span>
        <span class="tag t-red">异常 ${S2.invalid}</span>
        <span class="muted small">已匹配往来单位 ${S2.matched} 笔 · 共 ${S2.total} 行</span>
        <div class="spacer"></div>
        <label class="muted small" style="display:flex;align-items:center;gap:5px">
          <input type="checkbox" id="bankForce"> 含重复行</label>
        <button class="btn sm" data-act="bank-cancel">取消</button>
        <button class="btn sm primary" data-act="bank-commit"
          ${S2.new ? '' : 'disabled'}>确认导入 ${S2.new} 笔</button>
      </div>
      <div class="tbl-wrap" style="max-height:320px;overflow:auto"><table>
        <thead><tr><th>行</th><th>日期</th><th>摘要</th><th>对方</th>
          <th class="num">金额</th><th>状态</th><th>匹配</th></tr></thead>
        <tbody>${rows || '<tr><td colspan="7"><div class="empty">文件里没有数据行</div></td></tr>'}</tbody>
      </table></div>`;
  } catch (e) {
    box.innerHTML = `<div class="tag t-red">解析失败</div>
      <pre class="small" style="white-space:pre-wrap;color:#b42318;margin-top:8px">${esc(e.message)}</pre>`;
  }
}

async function bankCommit() {
  const f = window.__bankFile;
  if (!f) return toast('请先选择文件', true);
  const r = await api('/bank-import', 'POST', {
    account_id: Number($('#bankAcc').value), filename: f.name, data: f.data, dry_run: '0',
    force: $('#bankForce')?.checked ? '1' : '0',
  });
  toast(`已导入 ${r.created} 笔，跳过 ${r.skipped} 笔`);
  window.__bankFile = null;
  $('#bankPreview').innerHTML = `<div class="hint">已导入 ${r.created} 笔，可在「资金流水」页查看与核销。</div>`;
}

async function taxPreview(file) {
  const box = $('#taxPreview');
  box.innerHTML = '<div class="hint">解析中…</div>';
  try {
    const b64 = await readB64(file);
    window.__taxFile = { name: file.name, data: b64 };
    const d = await api('/tax-import', 'POST', {
      filename: file.name, data: b64, dry_run: '1',
    });
    const s2 = d.summary;
    const rows = d.rows.map((r) => `<tr>
      <td class="muted small">${r.line}</td>
      <td class="small">${r.date || '-'}</td>
      <td class="mono small">${esc(r.invoice_no || '')}</td>
      <td>${r.direction === 'OUTPUT' ? '<span class="tag t-blue">销项</span>'
      : r.direction ? '<span class="tag t-violet">进项</span>' : ''}</td>
      <td class="small">${esc(r.party || '')}</td>
      <td class="num">${r.amount || '-'}</td>
      <td class="small muted">${r.partner_name ? icon('check', 12) + ' ' + esc(r.partner_name) : '将新建'}</td>
      <td>${r.error ? `<span class="tag t-red" title="${esc(r.error)}">无法识别</span>`
      : r.dup ? '<span class="tag t-gray">重复</span>' : '<span class="tag t-green">待导入</span>'}</td>
    </tr>`).join('');

    box.innerHTML = `
      <div class="toolbar">
        <span class="tag t-green">可导入 ${s2.new}</span>
        <span class="tag t-gray">重复 ${s2.dup}</span>
        <span class="tag t-red">异常 ${s2.invalid}</span>
        <span class="muted small">销项 ${s2.output} · 进项 ${s2.input} · 匹配 ${s2.matched}</span>
        <div class="spacer"></div>
        <button class="btn sm" data-act="tax-cancel">取消</button>
        <button class="btn sm primary" data-act="tax-commit"
          ${s2.new ? '' : 'disabled'}>确认导入 ${s2.new} 张</button>
      </div>
      <div class="tbl-wrap" style="max-height:340px;overflow:auto"><table>
        <thead><tr><th>行</th><th>日期</th><th>发票号码</th><th>类型</th>
          <th>对方</th><th class="num">价税合计</th><th>往来单位</th><th>状态</th></tr></thead>
        <tbody>${rows || '<tr><td colspan="8"><div class="empty">没有数据行</div></td></tr>'}</tbody>
      </table></div>`;
  } catch (e) {
    box.innerHTML = `<div class="tag t-red">解析失败</div>
      <pre class="small" style="white-space:pre-wrap;color:#b42318;margin-top:8px">${esc(e.message)}</pre>`;
  }
}

async function taxCommit() {
  const f = window.__taxFile;
  if (!f) return toast('请先选择文件', true);
  const r = await api('/tax-import', 'POST', {
    filename: f.name, data: f.data, dry_run: '0',
  });
  toast(`已导入 ${r.created} 张发票`);
  window.__taxFile = null;
  $('#taxPreview').innerHTML = `<div class="hint">已导入 ${r.created} 张，可在「发票登记」页查看并关联单据。</div>`;
  loadBatches();
}

async function loadBackups() {
  const box = $('#backupList');
  if (!box) return;
  try {
    const list = await api('/admin/backups');
    box.innerHTML = list.length
      ? list.slice(0, 6).map((b) => `<div style="display:flex;justify-content:space-between;gap:12px;padding:4px 0">
          <span class="mono small">${esc(b.name)}</span>
          <span class="muted small">${esc(b.at)} · ${(b.size / 1024 / 1024).toFixed(1)} MB</span></div>`).join('')
      : '<span class="muted small">暂无备份</span>';
  } catch (e) {
    box.innerHTML = `<span class="muted small">${esc(e.message)}</span>`;
  }
}

async function backupNow() {
  try {
    const r = await api('/admin/backup', 'POST', {});
    toast(`已备份 ${r.file}`);
    loadBackups();
  } catch (e) { toast(e.message, true); }
}

async function loadBatches() {
  const box = $('#batchList');
  if (!box) return;
  const list = await api('/import-batches');
  if (!list.length) {
    box.innerHTML = '<div class="hint">暂无导入记录</div>';
    return;
  }
  const KIND = { bank: '银行流水', taxinv: '税局发票' };
  box.innerHTML = `<div class="tbl-wrap" style="border:0"><table>
    <thead><tr><th>时间</th><th>类型</th><th>文件</th><th class="num">新增</th>
      <th class="num">跳过</th><th>操作人</th><th></th></tr></thead>
    <tbody>${list.map((b) => `<tr>
      <td class="muted small">${esc(b.created_at)}</td>
      <td><span class="tag t-blue">${esc(KIND[b.kind] || b.kind)}</span></td>
      <td class="small">${esc(b.filename || '')}</td>
      <td class="num">${b.created}</td>
      <td class="num muted">${b.skipped}</td>
      <td class="small">${esc(b.user_name || '')}</td>
      <td>${can('APPROVER') ? `<button class="btn sm danger" data-act="batch-undo"
        data-id="${b.batch}">撤销</button>` : ''}</td>
    </tr>`).join('')}</tbody></table></div>`;
}

const IMP_TAG = { OK: 't-green', FAIL: 't-red', DUP: 't-amber', INVALID: 't-red',
  PENDING: 't-blue', IMPORTED: 't-gray', SKIP: 't-gray' };

function impSelectedRows() {
  const st = S.imp;
  if (!st) return [];
  return st.batch.rows.filter((r) => st.selected.has(r.row_no));
}

function impPreviewHtml() {
  const st = S.imp;
  const b = st.batch;
  const n = st.selected.size;
  const rows = b.rows.map((r) => {
    const locked = ['OK', 'IMPORTED', 'INVALID'].includes(r.status);
    const dup = r.status === 'DUP';
    return `<tr style="${dup ? 'background:#fff7ed' : ''}">
      <td><input type="checkbox" data-act="imp-toggle" data-row="${r.row_no}"
        ${st.selected.has(r.row_no) ? 'checked' : ''} ${locked ? 'disabled' : ''}></td>
      <td class="muted small">${r.row_no}</td>
      <td>${esc(r.summary || '—')}</td>
      <td><span class="tag ${IMP_TAG[r.status] || 't-gray'}">${esc(r.status_label)}</span></td>
      <td class="small">${esc(r.error || '')}
        ${r.doc_no ? `<div class="mono small" style="margin-top:2px">${esc(r.doc_no)}</div>` : ''}</td>
    </tr>`;
  }).join('');
  return `
    <div class="toolbar" style="gap:8px;flex-wrap:wrap">
      <button class="btn sm" data-act="imp-all">全选可导入</button>
      <button class="btn sm" data-act="imp-invert">反选</button>
      <button class="btn sm" data-act="imp-none">清空选择</button>
      <span class="pill">已选 ${n} 条</span>
      <div class="spacer"></div>
      <button class="btn primary" data-act="imp-commit" ${n && !st.busy ? '' : 'disabled'}>
        ${st.busy ? '导入中…' : `导入选中（${n}）`}</button>
    </div>
    <div class="small muted" style="margin:8px 0 10px;display:flex;gap:14px;flex-wrap:wrap">
      <span>批次 <b class="mono">${esc(b.batch_no)}</b></span>
      <span>文件 ${esc(b.filename || '')}</span>
      <span>共 ${b.total_rows} 行</span>
      <span>成功 ${b.success}</span><span>失败 ${b.failed}</span>
      <span>跳过 ${b.skipped}</span><span>重复/已导入 ${b.duplicate}</span>
    </div>
    <div class="tbl-wrap"><table><thead><tr>
      <th style="width:36px"></th><th style="width:52px">行号</th><th>内容</th>
      <th style="width:96px">状态</th><th>说明 / 单号</th>
    </tr></thead><tbody>${rows || '<tr><td colspan="5"><div class="empty">没有可导入的数据</div></td></tr>'}</tbody></table></div>
    <div class="hint">未勾选的行不会导入；校验失败的行需修改原文件后重新上传；重复行需确认并填写原因。</div>`;
}

function impRender() {
  const box = $('#impPreview');
  if (box) box.innerHTML = impPreviewHtml();
}

function importPreviewModal(batch) {
  S.imp = { batch, selected: new Set(batch.rows.filter((r) => r.status === 'PENDING')
    .map((r) => r.row_no)), busy: false, idem: null };
  modal({
    title: `导入预览 · ${batch.kind_label || ''}`,
    body: '<div id="impPreview"></div>',
    wide: true,
    foot: '<button class="btn" data-act="imp-close">关闭</button>',
  });
  impRender();
}

async function importCommit() {
  const st = S.imp;
  if (!st || st.busy) return;
  const rows = [...st.selected];
  if (!rows.length) return toast('请先勾选要导入的行', true);
  const dupRows = st.batch.rows.filter((r) => rows.includes(r.row_no) && r.status === 'DUP');
  let allow = false;
  let reason = '';
  if (dupRows.length) {
    const ans = await modalAsk({
      title: '确认导入疑似重复数据',
      message: `选中的 ${dupRows.length} 行与已有数据业务键相同。继续导入会新建单据，请填写原因以便审计。`,
      placeholder: '例如：客户确认是另一笔同额订单',
      okText: '仍要导入',
    });
    if (ans === null) return;
    if (!ans.trim()) return toast('必须填写确认原因', true);
    allow = true;
    reason = ans.trim();
  }
  if (!st.idem) st.idem = newIdemKey();     // 同一次提交复用，网络重试不会重复建单
  st.busy = true;
  impRender();
  try {
    const res = await api(`/import/${encodeURIComponent(st.batch.batch_no)}/commit`, 'POST', {
      rows, allow_duplicate: allow ? '1' : '0', dup_reason: reason,
      idempotency_key: st.idem,
    });
    st.batch = res;
    st.selected = new Set(res.rows.filter((r) => ['FAIL', 'PENDING'].includes(r.status))
      .map((r) => r.row_no));
    st.idem = null;                          // 成功后用户再点即新的提交
    toast(`导入完成：成功 ${res.success}，失败 ${res.failed}，跳过 ${res.skipped}`);
    await loadBoot();
  } catch (e) {
    toast(e.message, true);                  // 失败保留 idem，重试命中同一批次结果
  } finally {
    st.busy = false;
    impRender();
  }
}

async function importBatchesModal() {
  let list = [];
  try {
    list = await api('/import/batches?limit=50');
  } catch (e) { return toast(e.message, true); }
  const rows = list.map((b) => `<tr>
    <td class="mono small">${esc(b.batch_no)}</td>
    <td>${esc(b.kind_label)}</td>
    <td class="small">${esc(b.filename || '')}</td>
    <td class="small">${esc(b.user_name || '')}<br><span class="muted">${esc(b.created_at)}</span></td>
    <td class="num">${b.total_rows}</td>
    <td class="num">${b.success} / ${b.failed} / ${b.skipped}</td>
    <td><span class="tag ${b.status === 'DONE' ? 't-green' : b.status === 'PREVIEW' ? 't-blue' : 't-amber'}">
      ${b.status === 'DONE' ? '已完成' : b.status === 'PREVIEW' ? '待导入' : '部分完成'}</span></td>
    <td><button class="btn sm" data-act="imp-batch-open" data-no="${esc(b.batch_no)}">查看/继续</button></td>
  </tr>`).join('');
  modal({
    title: '导入批次',
    body: `<div class="hint" style="margin-bottom:8px">未勾选的行不会导入；已成功的行不能重复导入。</div>
      <div class="tbl-wrap"><table><thead><tr>
        <th>批次号</th><th>类型</th><th>文件</th><th>导入人 / 时间</th>
        <th class="num">总行数</th><th class="num">成功/失败/跳过</th><th>状态</th><th></th>
      </tr></thead><tbody>${rows || '<tr><td colspan="8"><div class="empty">暂无导入批次</div></td></tr>'}</tbody></table></div>`,
    wide: true,
    foot: '<button class="btn" data-close>关闭</button>',
  });
}

async function doImport(f) {
  const box = $('#impResult');
  box.innerHTML = '<div class="hint">解析中…</div>';
  try {
    const b64 = await readB64(f);
    const kind = $('#impKind').value;
    const batch = await api(`/import?kind=${kind}`, 'POST', {
      filename: f.name, data: b64, mode: 'preview', auto_create: '1',
      confirm: kind === 'docs' ? $('#impConfirm').value : '0',
    });
    box.innerHTML = `<div class="tag t-blue">解析完成</div>
      <span class="small" style="margin-left:8px">共 ${batch.total_rows} 行，请勾选后导入</span>
      <button class="btn sm" data-act="imp-open" style="margin-left:8px">查看待导入</button>`;
    S.impLast = batch;
    importPreviewModal(batch);
  } catch (e) {
    box.innerHTML = `<div class="tag t-red">解析失败</div>
      <pre class="small" style="white-space:pre-wrap;color:#b42318;margin-top:8px">${esc(e.message)}</pre>`;
  }
}

/* ---------------- 附件 ---------------- */
async function attachModal(biz, id, title) {
  const list = await api(`/attachments?biz_type=${biz}&biz_id=${id}`);
  const rows = list.map((a) => `<div class="attach-row">
      ${a.is_image
      ? `<img class="thumb" src="${a.url}" alt="">`
      : `<div class="thumb" style="display:grid;place-items:center;font-size:11px">PDF</div>`}
      <div style="flex:1;min-width:0">
        <div style="font-size:12.5px;font-weight:600;word-break:break-all">${esc(a.filename)}</div>
        <div class="muted small">${(a.size / 1024).toFixed(0)} KB · ${esc(a.uploaded_by || '')} · ${a.created_at}</div>
      </div>
      <a class="btn sm" href="${a.url}" target="_blank">查看</a>
      ${can('APPROVER') ? `<button class="btn sm danger" data-act="attach-del" data-id="${a.id}"
        data-biz="${biz}" data-bizid="${id}" data-title="${esc(title)}">删除</button>` : ''}
    </div>`).join('');

  modal({
    title: `附件 · ${title}`, wide: true,
    body: `<div style="margin-bottom:12px">${rows || '<div class="empty" style="padding:18px">还没有附件</div>'}</div>
      <div class="drop" id="attDrop">点击选择图片或 PDF（≤5MB）上传
        <input type="file" id="attFile" accept=".png,.jpg,.jpeg,.webp,.pdf" style="display:none"></div>`,
    foot: '<button class="btn" data-close>关闭</button>',
  });

  const drop = $('#attDrop'), file = $('#attFile');
  drop.onclick = () => file.click();
  file.onchange = async () => {
    const f = file.files[0];
    if (!f) return;
    if (f.size > 5 * 1024 * 1024) return toast('文件不能超过 5MB', true);
    try {
      const b64 = await new Promise((res, rej) => {
        const r = new FileReader();
        r.onload = () => res(String(r.result).split(',')[1]);
        r.onerror = rej;
        r.readAsDataURL(f);
      });
      await api('/attachments', 'POST', { biz_type: biz, biz_id: id, filename: f.name, data: b64 });
      toast('已上传');
      attachModal(biz, id, title);
      refresh();
    } catch (e) { toast(e.message, true); }
  };
}

/* ---------------- 路由 ---------------- */
async function refresh() {
  if (!S.boot) return;   // 未完成引导（如强制改密弹窗阶段）不渲染业务页
  const seq = ++viewSeq;
  if (viewCtl) { try { viewCtl.abort(); } catch { /* ignore */ } }
  viewCtl = new AbortController();
  setApiSignal(viewCtl.signal);
  try {
    $('#view').innerHTML = '<div class="empty">加载中…</div>';
    if (S.route === 'dashboard') await viewDashboard();
    else if (S.route === 'ar') await viewDocs('AR');
    else if (S.route === 'ap') await viewDocs('AP');
    else if (S.route === 'cash') await viewCash();
    else if (S.route === 'invoice') await viewInvoice();
    else if (S.route === 'search') await viewSearch();
    else if (S.route === 'reminders') await viewReminders();
    else if (S.route === 'data') await viewData();
    else if (S.route === 'reports') await viewReports();
    else if (S.route === 'master') await viewMaster();
    else if (S.route === 'settings') await viewSettings();
    $$('#nav a').forEach((a) => {
      const on = a.dataset.r === S.route;
      a.classList.toggle('active', on);
      if (on) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
    });
  } catch (e) {
    if (seq !== viewSeq || (e && e.name === 'AbortError')) return;   // 过期/被取消的响应直接丢弃
    $('#view').innerHTML = `<div class="empty">加载失败：${esc(e.message)}</div>`;
  } finally {
    if (seq === viewSeq) setApiSignal(null);
  }
}

function route() {
  const prev = S.route;
  const h = (location.hash || '#/dashboard').replace('#/', '');
  S.route = ['dashboard', 'ar', 'ap', 'cash', 'invoice', 'reminders', 'data',
    'reports', 'master', 'settings', 'search'].includes(h) ? h : 'dashboard';
  if (S.route !== prev) {
    if (S._keepQ) {
      S._keepQ = false;              // 下钻会主动带上搜索词，保留一次
    } else if (S.route !== 'search') {
      S.q = '';
      const gs = $('#globalSearch');
      if (gs) gs.value = '';
    }
    S.limit = 100;
    S.page = { docs: 1, cash: 1, inv: 1, master: 1 };
    // v3.5.9：筛选状态按模块隔离，避免在应付页还停着应收页选的"逾期"
    if (S.route === 'cash') S.cashFilter = 'all';
    if (S.route === 'invoice') S.invFilter = 'OUTPUT';
    if (S.route === 'ar' || S.route === 'ap') S.docsFilter = 'all';
  }
  refresh();
}

async function loadBoot() {
  try {
    S.boot = await api('/bootstrap');
  } catch (e) {
    // 账套 cookie 指向已删除/不存在的账套：清掉重来，不让用户卡在报错页
    if (e.code === 'LEDGER_NOT_FOUND' && !sessionStorage.getItem('lidReset')) {
      sessionStorage.setItem('lidReset', '1');
      document.cookie = 'lid=; Path=/; Max-Age=0';
      location.reload();
      return;
    }
    throw e;
  }
  sessionStorage.removeItem('lidReset');
  S.me = S.boot.me;
  // 空库不再预填示例公司名：为空时给出明确占位，提示去设置里填
  const coName = (S.boot.config.company_name || '').trim();
  $('#coName').textContent = coName || '未设置公司名称';
  $('#coDot').textContent = (coName || '公').slice(0, 1);
  $('#coName').title = coName ? coName : '请在「系统设置 → 公司信息」填写公司名称';
  $('#todayLbl').textContent = S.boot.config.today;
  const lg = S.boot.ledger || { name: '主账套', single: true };
  $('#sideFoot').innerHTML = `本位币 ${esc(S.boot.config.base_currency)} · ${esc(lg.name)}<br>BooksLite v3.6.1`;
  const chip = $('#ledgerChip');
  if (chip) {
    chip.textContent = lg.name;
    chip.style.display = lg.single ? 'none' : '';
    chip.title = '当前账套：' + lg.name;
  }
  paintUser();
}

/* 按 ID 取单条记录：优先单条接口，其次分页扫描。
   不能再用“默认 100 条列表 find”，否则 >100 行时编辑会变成新建、核销会抛异常。 */
async function fetchPaged(base, pred) {
  for (let offset = 0, page = 0; page < 5; offset += 500, page++) {
    const r = await apiList(base + (base.includes('?') ? '&' : '?') + 'limit=500&offset=' + offset);
    const hit = r.items.find(pred);
    if (hit) return hit;
    if (r.items.length < 500) return null;
  }
  return null;
}
async function findDocById(dir, id) {
  try {
    const one = await api('/docs/' + id);
    if (one && !Array.isArray(one) && one.id) return one;
    if (Array.isArray(one)) { const hit = one.find((d) => d.id == id); if (hit) return hit; }
  } catch (e) { if (![404, 405].includes(e.status)) throw e; }
  return fetchPaged('/docs?direction=' + encodeURIComponent(dir), (d) => d.id == id);
}
async function findTxnById(id) {
  try {
    const one = await api('/txns/' + id);
    if (one && !Array.isArray(one) && one.id) return one;
  } catch (e) { if (![404, 405].includes(e.status)) throw e; }
  return fetchPaged('/txns?', (t) => t.id == id);
}
async function findInvoiceById(id) {
  try {
    const one = await api('/invoices/' + id);
    if (one && !Array.isArray(one) && one.id) return one;
  } catch (e) { if (![404, 405].includes(e.status)) throw e; }
  return fetchPaged('/invoices?', (i) => i.id == id);
}

/** 导出下载：先 fetch 检查权限/错误，再触发保存；失败时给出明确提示（FE-15） */
async function downloadFile(url, fallbackName = 'export.xlsx') {
  try {
    const r = await fetch(url, { signal: requestSignal() });
    if (!r.ok) {
      const data = await r.json().catch(() => ({}));
      throw new Error(data.error || ('导出失败 (' + r.status + ')'));
    }
    const blob = await r.blob();
    const disp = r.headers.get('Content-Disposition') || '';
    const m = /filename\*=UTF-8''([^;]+)/i.exec(disp);
    const name = m ? decodeURIComponent(m[1]) : fallbackName;
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
  } catch (e) {
    toast(e.name === 'TimeoutError' ? '请求超时（15 秒），请检查网络后重试' : e.message, true);
  }
}

function exportCurrent(kind) {
  const fmt = 'xlsx';
  const p = new URLSearchParams({ kind, format: fmt });
  const key = kind === 'TXN' ? 'cash' : kind === 'INVOICE' ? 'inv' : 'docs';
  const r = rangeState(key);
  if (r.from) p.set('from', r.from);
  if (r.to) p.set('to', r.to);
  if (kind === 'AR' || kind === 'AP') {
    if (S.q) p.set('q', S.q);
    if (S.docsFilter === 'DRAFT') p.set('status', 'DRAFT');
  } else if (kind === 'TXN') {
    if (S.cashQ) p.set('q', S.cashQ);
    if (S.cashAccount) p.set('account_id', S.cashAccount);
    if (['RECEIPT', 'PAYMENT', 'OTHER', 'TRANSFER', 'REFUND'].includes(S.cashFilter)) {
      p.set('type', S.cashFilter);
    }
  } else if (kind === 'INVOICE') {
    if (S.invQ) p.set('q', S.invQ);
    if (S.invFilter) p.set('type', S.invFilter);
  }
  return downloadFile('/api/export?' + p.toString(), `${kind}-${todayStr()}.${fmt}`);
}

/* ---------------- 事件 ---------------- */
document.addEventListener('click', async (e) => {
  const el = e.target.closest('[data-act]');
  if (!el) return;
  const act = el.dataset.act, id = el.dataset.id;
  try {
    if (act === 'page') {
      const k = el.dataset.k;
      const cur = S.page[k] || 1;
      S.page[k] = el.dataset.v === 'next' ? cur + 1 : Math.max(1, cur - 1);
      return refresh();
    }
    if (act === 'doc-filter') { S.docsFilter = el.dataset.v; S.page.docs = 1; return refresh(); }
    if (act === 'cash-filter') { S.cashFilter = el.dataset.v; S.page.cash = 1; return refresh(); }
    if (act === 'inv-filter') { S.invFilter = el.dataset.v; S.page.inv = 1; return refresh(); }
    if (act === 'inv-search') { S.invQ = ($('#invQ').value || '').trim(); S.page.inv = 1; return refresh(); }
    if (act === 'inv-search-clear') { S.invQ = ''; S.page.inv = 1; return refresh(); }
    if (act === 'cash-search') {
      S.cashQ = ($('#cashQ').value || '').trim();
      S.cashAccount = $('#cashAcc').value || '';
      S.cashMin = ($('#cashMin').value || '').trim();
      S.cashMax = ($('#cashMax').value || '').trim();
      S.page.cash = 1;
      return refresh();
    }
    if (act === 'cash-search-clear') {
      S.cashQ = ''; S.cashAccount = ''; S.cashMin = ''; S.cashMax = '';
      S.page.cash = 1;
      return refresh();
    }
    if (act === 'drill') {
      const dir = (el.dataset.dir || 'AR').toUpperCase();
      S.docsFilter = el.dataset.filter || 'all';
      S.q = el.dataset.no || '';
      S.limit = 100;
      const gs = $('#globalSearch');
      if (gs) gs.value = S.q;
      const target = '#/' + dir.toLowerCase();
      if (location.hash === target) return refresh();
      S._keepQ = true;
      location.hash = target;
      return;
    }
    if (act === 'clear-q') {
      S.q = '';
      const gs = $('#globalSearch');
      if (gs) gs.value = '';
      return refresh();
    }
    if (act === 'drill-cash') {
      S.cashFilter = el.dataset.filter || 'all';
      if (location.hash === '#/cash') return refresh();
      location.hash = '#/cash';
      return;
    }
    if (act === 'master-tab') {
      S.masterTab = el.dataset.v; S.masterQ = ''; S.page.master = 1; return refresh();
    }
    if (act === 'master-search') {
      S.masterQ = ($('#masterQ').value || '').trim(); S.page.master = 1; return refresh();
    }
    if (act === 'master-search-clear') {
      S.masterQ = ''; S.page.master = 1; return refresh();
    }
    if (act === 'aging') { S.agingDir = el.dataset.v; return refresh(); }
    if (act === 'rep-tab') { S.repTab = el.dataset.v; return refresh(); }
    if (act === 'backup-now') return backupNow();
    if (act === 'range') {
      S.repRange = el.dataset.v;
      if (S.repRange !== 'custom') {
        const r = presetRange(S.repRange);
        S.repFrom = r[0]; S.repTo = r[1];
      }
      return refresh();
    }
    if (act === 'range-apply') {
      // 列表日期栏（带 data-k）与报表中心自定义区间（不带 data-k）共用此入口。
      // 之前两处同名分支按代码顺序互相抢占：列表页点「应用」会去读报表的 #rf，
      // 元素不存在直接抛 "Cannot read properties of null (reading 'value')"。
      const k = el.dataset.k;
      if (k) {
        const from = readDateValue('rgFrom-' + k);
        const to = readDateValue('rgTo-' + k);
        if (from && to && from > to) return toast('起始日期不能晚于结束日期', true);
        S.ranges = S.ranges || {};
        // 单边留空 = 该侧不限制；两侧都空 = 清除筛选
        S.ranges[k] = { from, to };
        if (S.page && Object.prototype.hasOwnProperty.call(S.page, k)) S.page[k] = 1;
        return refresh();
      }
      const from = readDateValue('rf');
      const to = readDateValue('rt');
      if (!from || !to) return toast('请选择完整的起止日期', true);
      if (from > to) return toast('开始日期不能晚于结束日期', true);
      S.repFrom = from; S.repTo = to;
      return refresh();
    }
    if (act === 'rep-export') {
      return downloadFile(`/api/export/report?kind=${encodeURIComponent(el.dataset.kind)}`
        + `&format=${encodeURIComponent(el.dataset.fmt)}`
        + `&from=${S.repFrom}&to=${S.repTo}`, `report-${el.dataset.kind}.${el.dataset.fmt}`);
    }
    if (act === 'export-bundle') {
      if (!S.repFrom) {
        const r = presetRange(S.repRange);
        S.repFrom = r[0]; S.repTo = r[1];
      }
      return downloadFile(`/api/export/report-bundle?from=${S.repFrom}&to=${S.repTo}`,
        `report-bundle-${S.repFrom}_${S.repTo}.xlsx`);
    }
    if (act === 'go') { location.hash = '#/' + el.dataset.v; return; }

    if (act === 'new-doc') return docModal(el.dataset.dir);
    if (act === 'edit-doc') {
      const doc = await findDocById(el.dataset.dir, id);
      if (!doc) return toast('单据不存在或已被删除，请刷新后重试', true);
      return docModal(el.dataset.dir, doc);
    }
    if (act === 'new-txn') return txnModal(el.dataset.type);
    if (act === 'new-invoice') return invoiceModal(el.dataset.type);
    if (act === 'new-master') return masterModal(el.dataset.k);
    if (act === 'edit-master') {
      // 列表可能含已停用记录（不在 S.boot 里），统一回源取最新一条再回填
      const list = await api('/' + el.dataset.k);
      const rec = list.find((x) => String(x.id) === String(id));
      if (!rec) return toast('记录不存在，请刷新后重试', true);
      return masterModal(el.dataset.k, rec);
    }
    if (act === 'toggle-cat') {
      const list = await api('/categories');
      const c = list.find((x) => String(x.id) === String(id));
      if (!c) return toast('类别不存在，请刷新后重试', true);
      const on = Number(el.dataset.v);
      await api(`/categories/${id}`, 'PUT',
        { name: c.name, direction: c.direction, is_active: on });
      await loadBoot();
      toast(on ? '已启用' : '已停用');
      return refresh();
    }
    if (act === 'del-cat') {
      if (!confirm(`删除类别「${el.dataset.name}」？\n已被单据/流水使用的类别不能删除，可改为停用。`)) return;
      try {
        await api(`/categories/${id}`, 'DELETE');
      } catch (e) {
        return toast(e.message, true);
      }
      await loadBoot();
      toast('已删除');
      return refresh();
    }
    if (act === 'range-clear') {
      const k = el.dataset.k;
      S.ranges[k] = { from: '', to: '' };
      if (S.page && Object.prototype.hasOwnProperty.call(S.page, k)) S.page[k] = 1;
      return refresh();
    }
    if (act === 'range-preset') {
      const [f, t] = rangePreset(el.dataset.v);
      S.ranges[el.dataset.k] = { from: f, to: t };
      if (S.page && Object.prototype.hasOwnProperty.call(S.page, el.dataset.k)) S.page[el.dataset.k] = 1;
      return refresh();
    }
    if (act === 'del-master') {
      const k = el.dataset.k;                     // partners | accounts
      const kind = k === 'partners' ? 'partner' : 'account';
      const name = el.dataset.name || '';
      if (can('ADMIN')) {
        if (!confirm(`确定删除「${name}」？\n已发生业务的记录不能删除，可改为「停用」。`)) return;
        await api(`/${k}/${id}`, 'DELETE');
        await loadBoot();
        toast('已删除');
        return refresh();
      }
      // 非管理员：只提交删除申请，管理员通过后才真正删除
      const reason = prompt(`提交删除「${name}」的申请，请填写原因：`, '');
      if (reason === null) return;
      await api('/master-requests', 'POST',
        { kind, action: 'delete', target_id: Number(id), reason: reason.trim() });
      await loadBoot();
      toast('已提交，等待管理员审核');
      return refresh();
    }
    if (act === 'partner-banks') {
      return partnerBanksModal(Number(id), el.dataset.name || '往来单位');
    }
    if (act === 'pba-new') {
      return bankAccountModal(Number(el.dataset.pid), el.dataset.name || '往来单位', null);
    }
    if (act === 'pba-edit') {
      const pid = Number(el.dataset.pid);
      const list = await api(`/partners/${pid}/bank-accounts`);
      const rec = list.find((b) => String(b.id) === String(id));
      if (!rec) return toast('账号不存在，请重新打开', true);
      return bankAccountModal(pid, el.dataset.name || '往来单位', rec);
    }
    if (act === 'pba-del') {
      const pid = Number(el.dataset.pid);
      if (!confirm('删除这个银行账号？')) return;
      await api(`/partners/${pid}/bank-accounts/${id}`, 'DELETE');
      await refresh();
      return partnerBanksModal(pid, el.dataset.name || '往来单位');
    }
    if (act === 'master-requests') return masterRequestsModal();
    if (act === 'mreq-approve') {
      await api(`/master-requests/${id}/approve`, 'POST', {});
      await loadBoot();
      toast('已通过，立即生效');
      await refresh();
      return masterRequestsModal();
    }
    if (act === 'mreq-reject') {
      const note = prompt('驳回原因（申请人可见）：', '');
      if (note === null) return;
      await api(`/master-requests/${id}/reject`, 'POST', { note: note.trim() });
      await loadBoot();
      toast('已驳回');
      await refresh();
      return masterRequestsModal();
    }
    if (act === 'mreq-cancel') {
      if (!confirm('撤回这条申请？')) return;
      await api(`/master-requests/${id}/cancel`, 'POST', {});
      toast('已撤回');
      await refresh();
      return masterRequestsModal();
    }
    if (act === 'new-rate') return rateModal();
    if (act === 'new-currency') return newCurrencyModal();
    if (act === 'import-presets') {
      try {
        const r = await api('/categories/presets', 'POST', {});
        await loadBoot();
        toast(r.added ? `已导入 ${r.added} 个常用分类` : '常用分类已齐全');
        return refresh();
      } catch (e) { return toast(e.message, true); }
    }
    if (act === 'fav-cat') {
      toggleFavCat(el.dataset.id);
      return refresh();
    }
    if (act === 'rate-filter') {
      S.rateFilter = el.dataset.ccy || '';
      return refresh();
    }
    if (act === 'fav-ccy') {
      toggleFavCcy(el.dataset.ccy);
      await loadBoot();
      return refresh();
    }

    if (act === 'confirm-doc') {
      await api(`/docs/${id}/confirm`, 'POST'); toast('已确认，汇率已锁定'); return refresh();
    }
    if (act === 'unconfirm-doc') {
      if (!confirm('反审核后单据回到草稿状态，确认继续？')) return;
      await api(`/docs/${id}/unconfirm`, 'POST'); toast('已反审核'); return refresh();
    }
    if (act === 'void-doc') {
      const reason = prompt('作废原因：');
      if (reason === null) return;
      await api(`/docs/${id}/void`, 'POST', { reason }); toast('已作废'); return refresh();
    }
    if (act === 'settle-doc') {
      const doc = await findDocById(el.dataset.dir, id);
      if (!doc) return toast('单据不存在或已被删除，请刷新后重试', true);
      return settleModal(doc);
    }
    if (act === 'invoice-doc') {
      const doc = await findDocById(el.dataset.dir, id);
      if (!doc) return toast('单据不存在或已被删除，请刷新后重试', true);
      return invoiceForDocModal(doc);
    }
    if (act === 'alloc') {
      const txn = await findTxnById(id);
      if (!txn) return toast('流水不存在或已被删除，请刷新后重试', true);
      // 页面可能停留了旧 DOM（他人刚作废 / 浏览器后退），这里再兜一次，
      // 避免对已作废单据发起核销请求。
      if (txn.status === 'VOID') {
        toast('该收付款单已作废，不能核销', true);
        return refresh();
      }
      return allocModal(txn);
    }
    if (act === 'edit-txn') {
      const txn = await findTxnById(id);
      if (!txn) return toast('流水不存在或已被删除，请刷新后重试', true);
      return txnModal(txn.txn_type, txn);
    }
    if (act === 'void-txn') {
      const reason = prompt(`作废流水 ${el.dataset.no || ''}，请填写作废原因：`, '');
      if (reason === null) return;
      if (!reason.trim()) return toast('请填写作废原因', true);
      await api(`/txns/${id}/void`, 'POST', { reason: reason.trim() });
      toast('已作废');
      return refresh();
    }
    if (act === 'unalloc') {
      if (!confirm('撤销这笔核销？单据会回到未结清状态。')) return;
      await api(`/allocations/${id}`, 'DELETE'); toast('已反核销'); return refresh();
    }
    if (act === 'edit-invoice') {
      const inv = await findInvoiceById(id);
      if (!inv) return toast('发票不存在或已被删除，请刷新后重试', true);
      return invoiceModal(inv.invoice_type, inv);
    }
    if (act === 'search-open') {
      const kind = el.dataset.kind, no = el.dataset.no || '';
      if (kind === 'doc') { S.q = no; S._keepQ = true; location.hash = '#/ar'; }
      else if (kind === 'inv') { S.invQ = no; S.page.inv = 1; location.hash = '#/invoice'; }
      else { S.cashQ = no; S.page.cash = 1; location.hash = '#/cash'; }
      return;
    }
    if (act === 'search-back') { history.back(); return; }
    if (act === 'inv-link') {
      const inv = await findInvoiceById(id);
      if (!inv) return toast('发票不存在或已被删除，请刷新后重试', true);
      return invLinkModal(inv);
    }
    if (act === 'inv-recommend') {
      const inv = await findInvoiceById(id);
      if (!inv) return toast('发票不存在或已被删除，请刷新后重试', true);
      return invoiceRecommendModal(inv);
    }
    if (act === 'inv-links') {
      const inv = await findInvoiceById(id);
      if (!inv) return toast('发票不存在或已被删除，请刷新后重试', true);
      return invoiceLinksModal(inv);
    }
    if (act === 'inv-unlink') {
      return unlinkInvoice(Number(el.dataset.link), Number(el.dataset.inv), {
        invoiceNo: el.dataset.invno, docNo: el.dataset.doc, amount: el.dataset.amt,
        createdAt: el.dataset.at, createdBy: el.dataset.by,
      });
    }
    if (act === 'inv-link-history') return invoiceLinkHistoryModal();
    if (act === 'inv-link-history-search') {
      return invoiceLinkHistoryModal({
        invoice_no: ($('#lhInv')?.value || '').trim(),
        doc_no: ($('#lhDoc')?.value || '').trim(),
        user: ($('#lhUser')?.value || '').trim(),
        action: $('#lhAction')?.value || '',
        from: $('#lhFrom')?.value || '',
        to: $('#lhTo')?.value || '',
      });
    }
    if (act === 'doc-recommend') {
      const doc = await findDocById(id);
      if (!doc) return toast('单据不存在或已被删除，请刷新后重试', true);
      return docRecommendModal(doc);
    }
    if (act === 'inv-void') {
      if (!confirm('作废该发票？已关联的单据会释放开票额度。')) return;
      await api(`/invoices/${id}/void`, 'POST'); toast('已作废'); return refresh();
    }

    if (act === 'attach') {
      return attachModal(el.dataset.biz, id, el.dataset.title);
    }
    if (act === 'attach-del') {
      if (!confirm('删除该附件？')) return;
      await api(`/attachments/${id}`, 'DELETE');
      toast('已删除');
      attachModal(el.dataset.biz, el.dataset.bizid, el.dataset.title);
      return refresh();
    }
    if (act === 'export-current') return exportCurrent(el.dataset.kind);
    if (act === 'export') {
      const fmt = $('#expFmt') ? $('#expFmt').value : 'xlsx';
      return downloadFile(`/api/export?kind=${encodeURIComponent(el.dataset.kind)}`
        + `&format=${encodeURIComponent(fmt)}`, `${el.dataset.kind}.${fmt}`);
    }
    if (act === 'tpl') {
      return downloadFile(`/api/import/template?kind=${encodeURIComponent(el.dataset.kind)}`,
        `template-${el.dataset.kind}.xlsx`);
    }
    if (act === 'imp-open') {
      if (S.impLast) importPreviewModal(S.impLast);
      return;
    }
    if (act === 'imp-batches') return importBatchesModal();
    if (act === 'imp-batch-open') {
      const b = await api('/import/' + encodeURIComponent(el.dataset.no));
      return importPreviewModal(b);
    }
    if (act === 'imp-toggle') {
      const no = Number(el.dataset.row);
      if (el.checked) S.imp.selected.add(no); else S.imp.selected.delete(no);
      return impRender();
    }
    if (act === 'imp-all') {
      S.imp.batch.rows.forEach((r) => {
        if (['PENDING', 'DUP', 'FAIL'].includes(r.status)) S.imp.selected.add(r.row_no);
      });
      return impRender();
    }
    if (act === 'imp-invert') {
      S.imp.batch.rows.forEach((r) => {
        if (!['PENDING', 'DUP', 'FAIL'].includes(r.status)) return;
        if (S.imp.selected.has(r.row_no)) S.imp.selected.delete(r.row_no);
        else S.imp.selected.add(r.row_no);
      });
      return impRender();
    }
    if (act === 'imp-none') { S.imp.selected.clear(); return impRender(); }
    if (act === 'imp-commit') return importCommit();
    if (act === 'imp-close') {
      closeModal();
      if (S.route === 'data') refresh();
      return;
    }
    if (act === 'export-batches') return exportBatchesModal();
    if (act === 'export-batches-search') {
      return exportBatchesModal({
        q: ($('#expQ')?.value || '').trim(),
        from: $('#expFrom')?.value || '',
        to: $('#expTo')?.value || '',
      });
    }
    if (act === 'export-batch-view') return exportBatchDetail(el.dataset.no);
    if (act === 'export-batch-download') {
      return downloadFile(`/api/export-batches/${encodeURIComponent(el.dataset.no)}/file`,
        `${el.dataset.no}.xlsx`);
    }
    if (act === 'export-statement') {
      const q = new URLSearchParams({
        partner_id: $('#stPartner').value,
        direction: $('#stDir').value,
        from: $('#stFrom').value || '2000-01-01',
        to: $('#stTo').value || todayStr(),
      });
      return downloadFile('/api/export/statement?' + q.toString(), 'statement.xlsx');
    }
    if (act === 'remind-send') {
      const r = await api('/reminders/send', 'POST', {});
      if (r.skipped) return toast('当前没有需要提醒的事项');
      const msg = r.results.map((x) => `${x.channel}: ${x.msg}`).join('；') || '未开启任何推送渠道';
      toast(msg);
      return refresh();
    }
    if (act === 'remind-save') {
      const payload = {
        remind_hour: $('#sHour').value,
        remind_email: $('#sEmailOn').value,
        smtp_host: $('#sHost').value, smtp_port: $('#sPort').value,
        smtp_user: $('#sUser').value,
        mail_from: $('#sFrom').value, mail_to: $('#sTo').value,
        remind_wecom: $('#sWecomOn').value,
      };
      if ($('#sPass').value) payload.smtp_pass = $('#sPass').value;
      if ($('#sPassClear') && $('#sPassClear').checked) payload.smtp_pass_clear = '1';
      if ($('#sHook').value.trim()) payload.wecom_webhook = $('#sHook').value.trim();
      else if ($('#sHookClear') && $('#sHookClear').checked) payload.wecom_webhook = '';
      const r = await api('/settings', 'PUT', payload);
      toast(r.changed && r.changed.length ? `已保存，变更 ${r.changed.length} 项` : '没有变化');
      return refresh();
    }
    if (act === 'set-tab') { S.setTab = el.dataset.v; return refresh(); }
    if (act === 'open-security') return securityModal();
    if (act === 'match-save') {
      const rules = [...document.querySelectorAll('.mr-rule')].map((tr) => ({
        key: tr.dataset.key,
        enabled: tr.querySelector('.mr-on').checked,
        weight: Number(tr.querySelector('.mr-w').value),
      }));
      await api('/invoices/match-rules', 'PUT', {
        window_days: Number($('#mrWindow').value),
        max_candidates: Number($('#mrMax').value),
        min_confidence: Number($('#mrMin').value),
        rules,
      });
      toast('匹配规则已保存');
      return refresh();
    }
    if (act === 'company-save') {
      const r = await api('/settings/company', 'PUT', {
        company_name: $('#coNameIn').value.trim(),
        company_short: $('#coShort').value.trim(),
        company_tax_no: $('#coTax').value.trim(),
        company_phone: $('#coPhone').value.trim(),
        company_email: $('#coEmail').value.trim(),
        company_bank: $('#coBank').value.trim(),
        company_address: $('#coAddr').value.trim(),
        company_bank_account: $('#coAcct').value.trim(),
        company_note: $('#coNote').value.trim(),
      });
      toast(r.changed && r.changed.length ? '公司信息已保存' : '没有变化');
      await loadBoot();
      return refresh();
    }
    if (act === 'sec-save') {
      await api('/settings/security', 'PUT', {
        require_2fa_roles: $('#secRoles').value.trim(),
        public_base_url: $('#secBase').value.trim(),
        sod_enforce: $('#secSod').value,
      });
      toast('安全策略已保存');
      await loadBoot();
      return refresh();
    }
    if (act === 'data-export') return exportDataPackage();
    if (act === 'backup-pwd') {
      const pwd = ($('#bkpPwd')?.value || '').trim();
      if (pwd && pwd.length < 8) return toast('备份口令至少 8 位', true);
      await api('/admin/backup/password', 'PUT', { password: pwd });
      toast(pwd ? '备份已启用加密，下次备份输出 .zip.enc' : '已取消加密，备份转为明文');
      return refresh();
    }
    if (act === 'oplog-verify') {
      const r = await api('/admin/oplog/verify');
      const box = $('#oplogResult');
      if (r.ok) {
        box.innerHTML = `<div class="small" style="color:#1a7f37">✅ 链完整，已校验 ${r.checked} 条</div>`;
      } else {
        box.innerHTML = `<div class="small" style="color:#b42318">❌ 审计链在 id=${r.broken_at}
          处断裂（已校验 ${r.checked} 条）。这条日志之后的内容可能被直接改过库，请立即排查。</div>`;
      }
      return;
    }
    if (act === 'period-lock') {
      const p = $('#lockPeriod').value;
      if (!p) return toast('请选择要锁定的月份', true);
      await api('/admin/periods', 'POST', { period: p, note: $('#lockNote').value.trim() });
      toast(`已锁定 ${p}`);
      return refresh();
    }
    if (act === 'period-unlock') {
      await api(`/admin/periods/${encodeURIComponent(el.dataset.p)}`, 'DELETE');
      toast(`已解锁 ${el.dataset.p}`);
      return refresh();
    }
    if (act === 'ledger-new') return ledgerNewModal();
    if (act === 'ledger-delete') return ledgerDeleteModal(el.dataset.code, el.dataset.name);
    if (act === 'ledger-rename') return ledgerRenameModal(el.dataset.code, el.dataset.name);
    if (act === 'ledger-switch') {
      await api('/ledgers/select', 'POST', { code: el.dataset.code });
      toast('已切换账套，请重新登录');
      setTimeout(() => location.reload(), 400);
      return;
    }
    if (act === 'group-filter') {
      S.groupFilter = el.dataset.v; S.page.master = 1; return refresh();
    }
    if (act === 'group-manage') return groupModal();
    if (act === 'group-add') {
      const name = ($('#gName').value || '').trim();
      if (!name) return toast('请输入分组名称', true);
      await api('/partner-groups', 'POST', { name });
      await loadBoot(); toast('已添加'); return groupModal();
    }
    if (act === 'group-rename') {
      const name = prompt('新的分组名称：', el.dataset.name);
      if (!name || name === el.dataset.name) return;
      await api(`/partner-groups/${el.dataset.id}`, 'PUT', { name });
      await loadBoot(); toast('已重命名'); return groupModal();
    }
    if (act === 'group-move') {
      const list = await api('/partner-groups');
      const i = list.findIndex((g) => String(g.id) === String(el.dataset.id));
      const j = i + Number(el.dataset.dir);
      if (i < 0 || j < 0 || j >= list.length) return;
      const order = list.slice();
      [order[i], order[j]] = [order[j], order[i]];
      await Promise.all(order.map((g, idx) =>
        api(`/partner-groups/${g.id}`, 'PUT', { name: g.name, sort_no: idx })));
      await loadBoot(); return groupModal();
    }
    if (act === 'group-del') {
      if (!confirm('删除该分组？组内单位会变为未分组。')) return;
      await api(`/partner-groups/${el.dataset.id}`, 'DELETE');
      await loadBoot(); toast('已删除'); return groupModal();
    }
    if (act === 'tax-commit') return taxCommit();
    if (act === 'tax-cancel') {
      window.__taxFile = null; $('#taxPreview').innerHTML = ''; return;
    }
    if (act === 'batch-undo') {
      if (!confirm('撤销这次导入？已核销的流水与已关联的发票会被保留。')) return;
      const r = await api(`/import-batches/${encodeURIComponent(el.dataset.id)}/undo`, 'POST', {});
      toast(`已删除流水 ${r.deleted_txn} 笔、发票 ${r.deleted_invoice} 张，保留 ${r.kept} 条`);
      return refresh();
    }
    if (act === 'bank-commit') return bankCommit();
    if (act === 'bank-cancel') {
      window.__bankFile = null; $('#bankPreview').innerHTML = ''; return;
    }
    if (act === 'new-user') return userModal();
    if (act === 'user-role') {
      return userEditModal({ id, name: el.dataset.name, role: el.dataset.role,
        active: el.dataset.active, email: el.dataset.email });
    }
    if (act === 'user-reset') return userResetModal(id);
    if (act === 'user-logout') {
      return modal({
        title: '强制下线',
        body: '<div class="hint">立即吊销该用户的所有登录会话（不改密码、不动双因素）。'
          + '对方需要重新登录才能继续使用。</div>',
        okText: '确认下线',
        onOk: async () => {
          const r = await api(`/users/${id}/force-logout`, 'POST', {});
          toast(r.sessions_revoked
            ? `已吊销 ${r.sessions_revoked} 个会话` : '该用户当前没有登录会话');
        },
      });
    }
    if (act === 'user-totp-reset') {
      return modal({
        title: '重置双因素认证',
        body: '<div class="hint">将清除该用户的 TOTP 密钥与恢复码，用户下次登录需重新绑定。此操作会写入操作日志。</div>',
        okText: '确认重置',
        onOk: async () => {
          const r = await api(`/users/${id}/totp-reset`, 'POST', {});
          toast(r.sessions_revoked
            ? `已重置双因素，已踢下线 ${r.sessions_revoked} 个会话` : '已重置双因素认证');
        },
      });
    }
  } catch (err) { toast(err.message, true); }
});

$('#globalSearch').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    const q = e.target.value.trim();
    if (!q) return;
    S.globalQ = q;
    if (S.route === 'search') refresh();
    else location.hash = '#/search';
  }
});

window.addEventListener('hashchange', route);
function closeNav() {
  document.querySelector('.sidebar')?.classList.remove('open');
  $('#navMask').classList.remove('show');
}
$('#btnMenu').onclick = () => {
  document.querySelector('.sidebar')?.classList.add('open');
  $('#navMask').classList.add('show');
};
$('#navMask').onclick = closeNav;
$$('#nav a').forEach((a) => a.addEventListener('click', closeNav));

/* ---------------- 快捷入口 / 键盘快捷键 ---------------- */
function toggleQuickMenu(force) {
  const menu = $('#quickMenu');
  if (!menu) return;
  const show = force === undefined ? menu.hidden : force;
  menu.hidden = !show;
  $('#quickNew')?.classList.toggle('on', show);
  $('#fab')?.classList.toggle('open', show);
}
document.addEventListener('click', (e) => {
  if (e.target.closest('#quickNew') || e.target.closest('#fab')) {
    toggleQuickMenu();
    return;
  }
  if (e.target.closest('#quickMenu [data-act]')) {
    toggleQuickMenu(false);
    return;
  }
  if (!e.target.closest('#quickMenu')) toggleQuickMenu(false);
});
document.addEventListener('keydown', (e) => {
  const t = document.activeElement;
  const typing = t && (/INPUT|TEXTAREA|SELECT/.test(t.tagName) || t.isContentEditable);
  if (typing || !S.boot) return;
  if (e.key === '/' ) { e.preventDefault(); $('#globalSearch')?.focus(); }
  else if (e.key === 'n' || e.key === 'N') {
    if ($('#modalRoot .modal')) return;
    e.preventDefault(); docModal('AR');
  } else if (e.key === 'Escape') {
    toggleQuickMenu(false);
  }
});
document.addEventListener('change', (e) => {
  const el = e.target.closest('[data-change]');
  if (!el) return;
  if (el.dataset.change === 'oplog') {
    S.oplogAction = el.value;
    refresh();
  }
});
$('#btnLogout').onclick = logout;
$('#btnPwd').onclick = () => passwordModal(false);
$('#btnSecurity').onclick = () => securityModal();

(async function init() {
  try {
    const hash = location.hash || '';
    if (hash.startsWith('#/reset')) {
      const q = new URLSearchParams(hash.split('?')[1] || '');
      showResetPage(q.get('token') || '');
      return;
    }
    S.me = await api('/auth/me');
    // 必须先判断强制改密，否则后续业务请求会全部 428
    if (S.me.must_change_pwd) { await passwordModal(true); return; }
    if (S.me.must_setup_totp) { await loadBoot(); await securityModal(true); return; }
    await loadBoot();
    route();
  } catch (e) {
    if (e.status === 401) {
      showLogin();
    } else {
      $('#view').innerHTML = `<div class="empty">无法连接后端：${esc(e.message)}</div>`;
    }
  }
})();
