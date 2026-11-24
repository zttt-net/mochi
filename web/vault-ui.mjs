// 账本锁屏：创建 / 解锁 / 切换 / 改名 / 删除。
//
// 设计要点：
//  * 这是**唯一的入口**：app.mjs 的 boot() 必须先 await requireVault() 才能 init 数据层。
//  * 密钥只在内存（current.key）；锁定/切换走 location.reload()，重载后内存清空 = 重新上锁。
//  * 口令不写 localStorage、不写 URL、不进 console；输入框 autocomplete=new-password。
//  * 用户名即账本名，仅用于选择/显示，不参与密钥派生。
import { t, errText } from './i18n.mjs';
import * as reg from './vault-registry.mjs';
import { passphraseStrength } from '../src/vault/crypto.mjs';
import { takePendingAccountAction } from './local-account-ui.mjs';
import { currentStorageMode } from './storage-location.mjs';
import { MODE_SERVER } from '../src/storage-mode.mjs';
import { serverApi } from './server-api.mjs';
import { showServerAuth } from './server-auth-ui.mjs';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const $ = (s) => document.querySelector(s);

let current = null;                       // { vaultId, key, vault }
export const currentVault = () => current?.vault ?? null;
export const lockVault = () => location.reload();

const ui = { mode: 'unlock', selected: '', error: '', info: '', busy: false, remember: false, inited: false };

// ---- 「记住账本名」：只存账本 id（不含名称、不含口令），用户可随时取消 ----
// 为什么不存名称：名称可能被改名，id 才是稳定标识；显示时始终从账本清单读最新名称。
// 为什么默认不记住：本应用的姿态是「不静默持久化任何东西」，记住与否必须由用户显式勾选。
const PICK_KEY = 'bookslite.vault.pick';
function readPick() {
  try {
    const raw = localStorage.getItem(PICK_KEY);
    if (!raw) return null;
    const o = JSON.parse(raw);
    return o && typeof o.id === 'string' && o.id ? o : null;
  } catch { return null; }
}
function writePick(id) {
  try { localStorage.setItem(PICK_KEY, JSON.stringify({ id })); } catch { /* 隐私模式 / 配额满：降级为不记住 */ }
}
function clearPick() {
  try { localStorage.removeItem(PICK_KEY); } catch { /* ignore */ }
}
export const rememberedVaultId = () => readPick()?.id ?? null;

/** 返回 Promise<{vaultId, key, vault}>；只有解锁成功才 resolve。 */
export function requireVault() {
  const root = $('#vaultRoot');
  if (!root) return Promise.reject(new Error('VAULT_ROOT_MISSING'));
  return new Promise((resolve) => {
    const start = () => {
      const pending = takePendingAccountAction();
      if (pending.mode === 'create') ui.mode = 'create';
      if (pending.target) {
        ui.selected = pending.target;
        // 跳过「记住账本」的首次选中，否则它会把刚点的切换目标覆盖掉。
        ui.inited = true;
      }
      render(root, resolve);
    };
    if (currentStorageMode() !== MODE_SERVER) { start(); return; }
    // 真实服务器模式：必须先有服务端会话，再列服务端账套。
    serverApi.me().then((me) => {
      if (me.authenticated) start();
      else showServerAuth(root, { onAuthenticated: start });
    }).catch((e) => {
      ui.error = e.code || e.message || 'SERVER_AUTH_FAILED';
      start();
    });
  });
}

async function render(root, resolve) {
  const vaults = await reg.listVaults();
  const legacy = await reg.hasLegacyData();
  if (!vaults.length) ui.mode = 'create';

  // 首次渲染才套用「记住的账本」；之后的选中一律以用户当前操作为准，不被存储回写覆盖。
  if (!ui.inited) {
    ui.inited = true;
    const pick = readPick();
    const hit = pick ? vaults.find((v) => v.id === pick.id) : null;
    if (hit) { ui.selected = hit.id; ui.remember = true; }
    else {
      if (pick) clearPick();          // 记住的账本已被删除：清掉脏记录，不提示（避免噪音）
      ui.selected = vaults[0]?.id ?? '';
    }
  } else if (!vaults.some((v) => v.id === ui.selected)) {
    ui.selected = vaults[0]?.id ?? '';
  }
  const selectedVault = vaults.find((v) => v.id === ui.selected) || null;

  const nameOf = (v) => v.name || t('vault.untitled');
  const optionsHtml = vaults.map((v) => `<option value="${esc(v.id)}" data-vault="${esc(v.id)}"${v.id === ui.selected ? ' selected' : ''}>${esc(nameOf(v))}</option>`).join('');

  let body = '';
  if (ui.mode === 'create') {
    body = `
      <h3>${t('vault.createTitle')}</h3>
      ${legacy ? `<div class="vault-note">${t('vault.legacyNote')}</div>` : ''}
      <div class="field"><label for="vName">${t('vault.user')}</label>
        <input id="vName" maxlength="40" autocomplete="username" placeholder="${t('vault.userPh')}" /></div>
      <div class="field"><label for="vPass1">${t('vault.pass')}</label>
        <input id="vPass1" type="password" autocomplete="new-password" aria-describedby="vStrength" />
        <div class="muted" id="vStrength" role="status" aria-live="polite" style="font-size:11px;margin-top:4px"></div></div>
      <div class="field"><label for="vPass2">${t('vault.passConfirm')}</label>
        <input id="vPass2" type="password" autocomplete="new-password" /></div>
      <div class="vault-warn">${t('vault.noRecovery')}</div>
      <div class="vault-actions">
        <button class="primary" id="vSubmit">${t('vault.create')}</button>
        ${vaults.length ? `<button class="ghost" id="vBack">${t('btn.cancel')}</button>` : ''}
      </div>`;
  } else if (ui.mode === 'rename') {
    body = `
      <h3>${t('vault.renameTitle')}</h3>
      <div class="field"><label for="vRename">${t('vault.user')}</label>
        <input id="vRename" maxlength="40" value="${esc(selectedVault?.name || '')}" /></div>
      <div class="vault-actions">
        <button class="primary" id="vSubmit">${t('btn.save')}</button>
        <button class="ghost" id="vBack">${t('btn.cancel')}</button>
      </div>`;
  } else if (ui.mode === 'delete') {
    body = `
      <h3>${t('vault.deleteTitle')}</h3>
      <div class="vault-warn">${t('vault.deleteWarn', { name: selectedVault?.name || '' })}</div>
      <div class="field"><label for="vPass">${t('vault.pass')}</label>
        <input id="vPass" type="password" autocomplete="current-password" /></div>
      <div class="vault-actions">
        <button class="danger" id="vSubmit">${t('vault.delete')}</button>
        <button class="ghost" id="vBack">${t('btn.cancel')}</button>
      </div>`;
  } else {
    const many = vaults.length > 1;
    body = `
      <h3>${t('vault.title')}</h3>
      <p class="vault-sub">${t('vault.subtitle')}</p>
      <div class="field">
        <label for="vSelect">${t('vault.name')}</label>
        <div class="vault-select">
          <select id="vSelect" autocomplete="username" ${many ? '' : 'disabled'}>${optionsHtml}</select>
          <span class="vault-caret" aria-hidden="true"></span>
        </div>
        ${many ? '' : `<div class="vault-onlyone">${t('vault.onlyOne')}</div>`}
      </div>
      <label class="vault-remember" for="vRemember">
        <input type="checkbox" id="vRemember" ${ui.remember ? 'checked' : ''} aria-describedby="vRememberHint" />
        <span class="vault-remember-txt">
          <strong>${t('vault.remember')}</strong>
          <small id="vRememberHint">${t('vault.rememberHint')}</small>
        </span>
      </label>
      <div class="field">
        <label for="vPass">${t('vault.pass')}</label>
        <div class="vault-pass">
          <input id="vPass" type="password" autocomplete="current-password"${ui.error ? ' aria-invalid="true" aria-describedby="vaultErr"' : ''} />
          <button type="button" class="vault-eye" id="vEye" aria-pressed="false" aria-controls="vPass">${t('vault.showPass')}</button>
        </div>
      </div>
      <div class="vault-actions">
        <button class="primary" id="vSubmit">${t('vault.unlock')}</button>
        <button class="ghost" id="vNew">${t('vault.newVault')}</button>
      </div>
      <div class="vault-links">
        <button id="vRename">${t('vault.rename')}</button>
        <button id="vDelete">${t('vault.delete')}</button>
      </div>`;
  }

  root.innerHTML = `
    <div class="vault-screen" id="vaultScreen">
      <div class="vault-card">
        <div class="vault-brand"><span class="logo">¥</span>
          <div><strong>${t('app.title')}</strong><small>${t('app.sub')}</small></div></div>
        ${ui.error ? `<div class="vault-err" id="vaultErr" role="alert">${esc(errText(ui.error))}</div>` : ''}
        ${ui.info ? `<div class="vault-note">${esc(ui.info)}</div>` : ''}
        ${body}
      </div>
      <div class="vault-foot">${t('vault.localOnly')}</div>
    </div>`;
  // 锁屏已可交互：移除首屏闪屏（纯 CSS，首帧立即可见，不必等 47 个模块加载完）
  document.getElementById('bootSplash')?.classList.add('is-hidden');
  // 锁屏可交互后再预热 WASM：与用户输入口令并行，不与首屏模块加载抢占带宽。
  const prewarm = window.__mochiPrewarmSql;
  if (prewarm) {
    if (typeof requestIdleCallback === 'function') requestIdleCallback(prewarm, { timeout: 1200 });
    else setTimeout(prewarm, 0);
  }

  const clearMsg = () => { ui.error = ''; ui.info = ''; };
  // 下拉切换账本：重新渲染（口令框清空是正确的——换了账本就要换口令），并同步「记住」的落盘值
  const sel = $('#vSelect');
  if (sel) sel.onchange = () => {
    ui.selected = sel.value;
    if (ui.remember) writePick(ui.selected);
    clearMsg();
    render(root, resolve).then(() => $('#vPass')?.focus());
  };
  // 记住账本名：勾选即立刻落盘当前选择，取消即删除，无需再点保存
  const rem = $('#vRemember');
  if (rem) rem.onchange = () => {
    ui.remember = rem.checked;
    if (ui.remember) writePick(ui.selected); else clearPick();
  };
  // 口令可见性切换（移动端长口令几乎必需；只改 input type，不复制口令）
  const eye = $('#vEye');
  if (eye) eye.onclick = () => {
    const p = $('#vPass');
    if (!p) return;
    const show = p.type === 'password';
    p.type = show ? 'text' : 'password';
    eye.textContent = show ? t('vault.hidePass') : t('vault.showPass');
    eye.setAttribute('aria-pressed', String(show));
    p.focus();
  };
  const back = $('#vBack');
  if (back) back.onclick = () => { ui.mode = 'unlock'; clearMsg(); render(root, resolve); };
  const nw = $('#vNew');
  if (nw) nw.onclick = () => { ui.mode = 'create'; clearMsg(); render(root, resolve); };
  const rn = $('#vRename');
  if (rn) rn.onclick = () => { ui.mode = 'rename'; clearMsg(); render(root, resolve); };
  const del = $('#vDelete');
  if (del) del.onclick = () => { ui.mode = 'delete'; clearMsg(); render(root, resolve); };

  const s1 = $('#vPass1');
  if (s1) s1.oninput = () => {
    const box = $('#vStrength');
    if (box) box.textContent = s1.value ? t(`vault.strength.${passphraseStrength(s1.value)}`) : '';
  };
  const submit = $('#vSubmit');
  if (submit) submit.onclick = async () => {
    if (ui.busy) return;
    ui.busy = true; submit.disabled = true; clearMsg();
    try {
      await submitAction(root, resolve, selectedVault);
    } catch (e) {
      ui.error = e.code || e.message || 'VAULT_FAILED';
      render(root, resolve);
    } finally {
      ui.busy = false;
    }
  };
  // 回车提交
  root.querySelectorAll('input').forEach((el) => {
    el.onkeydown = (e) => { if (e.key === 'Enter' && submit) submit.click(); };
  });
  if (ui.mode === 'create') $('#vName')?.focus();
  else if (ui.mode === 'unlock' && vaults.length > 1 && !ui.remember) $('#vSelect')?.focus();
  else $('#vPass')?.focus();
}

async function submitAction(root, resolve, selectedVault) {
  if (ui.mode === 'create') {
    const name = ($('#vName')?.value || '').trim();
    const p1 = $('#vPass1')?.value || '';
    const p2 = $('#vPass2')?.value || '';
    if (p1 !== p2) throw Object.assign(new Error('VAULT_PASS_MISMATCH'), { code: 'VAULT_PASS_MISMATCH' });
    const r = await reg.createVault({ name, passphrase: p1 });
    // 0.4.0 及以前的明文库自动收编（必须在 createVault 之后、init 之前）
    const adopted = await reg.adoptLegacy({ vaultId: r.vaultId, key: r.key });
    if (ui.remember) writePick(r.vaultId);   // 用户勾了「记住」就把新建的账本也记上
    current = r;
    root.innerHTML = '';
    resolve({ ...r, adopted, passphrase: p1 });
    return;
  }
  if (ui.mode === 'rename') {
    const name = ($('#vRename')?.value || '').trim();
    if (!selectedVault) throw Object.assign(new Error('VAULT_NOT_FOUND'), { code: 'VAULT_NOT_FOUND' });
    await reg.renameVault(selectedVault.id, name);
    ui.mode = 'unlock'; ui.info = t('vault.renamed');
    render(root, resolve);
    return;
  }
  if (ui.mode === 'delete') {
    const pass = $('#vPass')?.value || '';
    if (!selectedVault) throw Object.assign(new Error('VAULT_NOT_FOUND'), { code: 'VAULT_NOT_FOUND' });
    const deletedId = selectedVault.id;
    // 删除前必须能用该账本口令解锁：防止随手删掉别人的账本
    await reg.unlockVault(deletedId, pass);
    await reg.deleteVault(deletedId);
    // 删掉的正好是「记住的账本」：一并清掉，否则下次会指向一个不存在的 id
    if (readPick()?.id === deletedId) { clearPick(); ui.remember = false; }
    ui.mode = 'unlock'; ui.selected = ''; ui.info = t('vault.deleted');
    render(root, resolve);
    return;
  }
  // unlock
  const pass = $('#vPass')?.value || '';
  if (!ui.selected) throw Object.assign(new Error('VAULT_NOT_FOUND'), { code: 'VAULT_NOT_FOUND' });
  // 纯计算耗时：PBKDF2 派生 + verifier 解密。不含人输口令的时间，
  // 供 tools/analysis-bench.mjs 把「登录成本」和「应用启动成本」分开报。
  const t0 = performance.now();
  const r = await reg.unlockVault(ui.selected, pass);
  window.__vaultUnlockMs = Math.round(performance.now() - t0);
  if (ui.remember) writePick(ui.selected);
  current = r;
  root.innerHTML = '';
  resolve({ ...r, passphrase: pass });
}
