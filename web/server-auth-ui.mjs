// 自托管服务器账号界面：邮箱注册/登录。口令只通过同源 POST 发送，不写 localStorage、不进日志。
import { t, errText } from './i18n.mjs';
import { serverApi } from './server-api.mjs';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/** 在 root 渲染账号界面，成功后调用 onAuthenticated(me)。 */
export async function showServerAuth(root, { onAuthenticated } = {}) {
  if (!root) throw new Error('AUTH_ROOT_MISSING');
  let mode = 'login';
  let error = '';

  const render = () => {
    root.innerHTML = `
      <div class="vault-screen" id="serverAuthScreen">
        <div class="vault-card">
          <div class="vault-brand"><span class="logo">¥</span>
            <div><strong>${esc(t('app.title'))}</strong><small>${esc(t('server.sub'))}</small></div></div>
          ${error ? `<div class="vault-err" role="alert">${esc(errText(error))}</div>` : ''}
          <h3>${esc(t(mode === 'login' ? 'server.loginTitle' : 'server.registerTitle'))}</h3>
          <div class="field"><label>${esc(t('server.email'))}</label>
            <input id="saEmail" type="email" autocomplete="email" /></div>
          <div class="field"><label>${esc(t('server.password'))}</label>
            <input id="saPass" type="password" autocomplete="${mode === 'login' ? 'current-password' : 'new-password'}" /></div>
          <div class="muted" style="font-size:12px;margin:8px 0">${esc(t('server.passwordHint'))}</div>
          <div class="toolbar" style="margin-top:10px">
            <button class="primary" id="saSubmit">${esc(t(mode === 'login' ? 'server.login' : 'server.register'))}</button>
            <button class="ghost" id="saToggle">${esc(t(mode === 'login' ? 'server.toRegister' : 'server.toLogin'))}</button>
          </div>
          <div class="muted" style="font-size:12px;margin-top:10px">${esc(t('server.note'))}</div>
        </div>
      </div>`;
    root.querySelector('#saToggle').onclick = () => { mode = mode === 'login' ? 'register' : 'login'; error = ''; render(); };
    root.querySelector('#saSubmit').onclick = async () => {
      const email = root.querySelector('#saEmail').value.trim();
      const password = root.querySelector('#saPass').value;
      try {
        const me = mode === 'login' ? await serverApi.login(email, password) : await serverApi.register(email, password);
        root.innerHTML = '';
        if (onAuthenticated) await onAuthenticated(me);
      } catch (e) { error = e.code || e.message || 'SERVER_AUTH_FAILED'; render(); }
    };
    root.querySelector('#saEmail').focus();
  };
  render();
}
