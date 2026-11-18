// core.js · 基础层：DOM 选择、格式化、请求封装、弹窗与提示、无障碍增强
// 由 index.html 在 app.js 之前加载，二者共享全局作用域
'use strict';

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/** 统一图标：引用 index.html 中的 SVG 精灵，24×24 / 1.8px 圆头描边 */
function icon(name, size = 18, cls = '') {
  return `<svg class="icon ${cls}" width="${size}" height="${size}" aria-hidden="true">`
    + `<use href="#i-${name}"></use></svg>`;
}

function num(v, dp = 2) {
  const n = Number(v || 0);
  return n.toLocaleString('zh-CN', { minimumFractionDigits: dp, maximumFractionDigits: dp });
}
/** 金额符号来自服务端（币种可被管理员配置），必须转义后再拼 HTML */
function money(v, symbol = '¥', dp = 2) { return `${esc(symbol)}${num(v, dp)}`; }
/** 本地日期（不要用 toISOString：那是 UTC，跨时区会差一天） */
function todayStr() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/* ---------------- 请求层：超时、并发取消、401/428 统一处理 ---------------- */
const API_TIMEOUT_MS = 15000;
let apiSignal = null;           // 当前视图的 AbortSignal（切页签时取消旧请求）
function setApiSignal(sig) { apiSignal = sig; }

function requestSignal() {
  const timeout = (typeof AbortSignal !== 'undefined' && AbortSignal.timeout)
    ? AbortSignal.timeout(API_TIMEOUT_MS) : undefined;
  if (timeout && apiSignal && AbortSignal.any) return AbortSignal.any([apiSignal, timeout]);
  return apiSignal || timeout;
}

function normalizeFetchError(e) {
  if (e && e.name === 'TimeoutError') {
    const err = new Error('请求超时（15 秒），请检查网络后重试');
    err.status = 0; err.code = 'TIMEOUT';
    return err;
  }
  return e;   // AbortError 交给调用方按“过期请求”忽略
}

/** 统一的 401（回登录）/428（强制改密或绑定 2FA）处理；由 app.js 注册回调 */
function handleAuthError(err, path) {
  if (err.status === 401) {
    if (/^\/auth\/(login|forgot|reset)/.test(path || '')) return;
    if (typeof window.__onUnauthorized === 'function') window.__onUnauthorized();
  } else if (err.status === 428) {
    if (typeof window.__onAuthGate === 'function') window.__onAuthGate(err);
  }
}

/** 列表接口：返回 {items, total}，total 来自 X-Total-Count 响应头 */
async function apiList(path) {
  const r = await fetch('/api' + path, { signal: requestSignal() })
    .catch((e) => { throw normalizeFetchError(e); });
  const data = await r.json().catch(() => ({}));
  if (!r.ok || data.error) {
    const err = new Error(data.error || `请求失败 (${r.status})`);
    err.status = r.status;
    err.code = data.code;
    handleAuthError(err, path);
    throw err;
  }
  const items = Array.isArray(data) ? data : [];
  return { items, total: Number(r.headers.get('X-Total-Count') || items.length) };
}

/** 列表分页条：页码 + 上一页/下一页（offset 由服务端处理，突破 500 条） */
function pagerHtml(shown, total, key = '') {
  if (!total) return '';
  const size = 100;
  const pages = Math.max(1, Math.ceil(total / size));
  const page = Math.max(1, Math.min(pages, (S.page && S.page[key]) || 1));
  if (!key) {
    return `<div class="pager"><span>已显示 ${shown} / 共 ${total} 条</span></div>`;
  }
  const btn = (v, text, disabled) => `<button class="btn sm" data-act="page"
    data-k="${key}" data-v="${v}" ${disabled ? 'disabled' : ''}>${text}</button>`;
  return `<div class="pager"><span>第 ${page} / ${pages} 页 · 共 ${total} 条</span>
    ${btn('prev', '上一页', page <= 1)}${btn('next', '下一页', page >= pages)}</div>`;
}

async function api(path, method = 'GET', body) {
  const opt = { method, headers: {}, signal: requestSignal() };
  if (body) { opt.headers['Content-Type'] = 'application/json'; opt.body = JSON.stringify(body); }
  const r = await fetch('/api' + path, opt).catch((e) => { throw normalizeFetchError(e); });
  const data = await r.json().catch(() => ({}));
  if (!r.ok || data.error) {
    const err = new Error(data.error || `请求失败 (${r.status})`);
    err.status = r.status;
    err.code = data.code;
    handleAuthError(err, path);
    throw err;
  }
  return data;
}

function toast(msg, isErr) {
  const el = document.createElement('div');
  el.className = 'toast' + (isErr ? ' err' : '');
  el.textContent = msg;
  el.setAttribute('role', 'status');
  el.setAttribute('aria-live', 'polite');
  document.body.appendChild(el);
  setTimeout(() => el.remove(), 2600);
}

/* ---------------- 弹窗 ---------------- */
let modalPrevFocus = null;
let modalKeyHandler = null;

function closeModal() {
  if (modalKeyHandler) {
    document.removeEventListener('keydown', modalKeyHandler);
    modalKeyHandler = null;
  }
  const root = $('#modalRoot');
  if (root) root.innerHTML = '';
  if (modalPrevFocus && typeof modalPrevFocus.focus === 'function') {
    try { modalPrevFocus.focus(); } catch { /* 元素可能已被刷新移除 */ }
  }
  modalPrevFocus = null;
}

/**
 * 通用弹窗。
 * dismissible=false 用于强制改密 / 强制 2FA：遮罩、Esc、右上角关闭按钮全部失效，
 * 避免用户把强制流程关掉后留下一个所有请求都被 428 拒绝的空壳界面。
 */
function modal({ title, body, okText = '保存', onOk, wide, foot, dismissible = true, beforeClose, maskClosable = true }) {
  modalPrevFocus = document.activeElement;
  $('#modalRoot').innerHTML = `
    <div class="mask" data-mask>
      <div class="modal ${wide ? 'wide' : ''}" role="dialog" aria-modal="true" aria-labelledby="modalTitle">
        <div class="modal-head"><h2 id="modalTitle">${esc(title)}</h2>
          ${dismissible ? `<button class="x" data-close aria-label="关闭">${icon('close', 18)}</button>` : ''}</div>
        <div class="modal-body">${body}</div>
        <div class="modal-foot">
          ${foot || `${dismissible ? '<button class="btn" data-close>取消</button>' : ''}
            <button class="btn primary" id="mOk">${esc(okText)}</button>`}
        </div>
      </div>
    </div>`;
  // 所有关闭入口（遮罩 / 右上角 × / 取消 / Esc）统一走这里：
  // beforeClose 返回 false 时不关闭，让调用方决定"继续填写 / 暂存 / 放弃"。
  let closing = false;
  const requestClose = async () => {
    if (closing) return;
    if (typeof beforeClose === 'function') {
      closing = true;
      let ok = false;
      try { ok = await beforeClose(); } catch { ok = false; } finally { closing = false; }
      if (!ok) return;
    }
    closeModal();
  };
  const mask = $('#modalRoot .mask');
  if (mask) mask.addEventListener('click', (e) => {
    if (!dismissible) return;
    const onMask = e.target === mask;
    // 新建单据这类表单：点遮罩完全不响应，只能走明确的关闭按钮
    if (onMask && !maskClosable) return;
    if (e.target.closest('[data-close]') || onMask) requestClose();
  });

  const focusables = () => $$('.modal input, .modal select, .modal textarea, '
    + '.modal button, .modal [tabindex]:not([tabindex="-1"])')
    .filter((el) => !el.disabled && el.offsetParent !== null);
  const preferred = $$('.modal input, .modal select, .modal textarea')
    .filter((el) => !el.disabled && el.offsetParent !== null)[0]
    || $('#mOk') || focusables()[0];
  if (preferred) preferred.focus();

  modalKeyHandler = (e) => {
    if (e.key === 'Escape') {
      if (!dismissible) return;
      e.preventDefault(); requestClose(); return;
    }
    if (e.key !== 'Tab') return;
    const els = focusables();
    if (!els.length) return;
    const firstEl = els[0], lastEl = els[els.length - 1];
    if (e.shiftKey && document.activeElement === firstEl) {
      e.preventDefault(); lastEl.focus();
    } else if (!e.shiftKey && document.activeElement === lastEl) {
      e.preventDefault(); firstEl.focus();
    }
  };
  document.addEventListener('keydown', modalKeyHandler);
  enhanceA11y($('#modalRoot'));

  if (onOk) {
    const btn = $('#mOk');
    if (btn) btn.onclick = async () => {
      btn.disabled = true;
      try { await onOk(); closeModal(); await refresh(); }
      catch (err) { toast(err.message, true); btn.disabled = false; }
    };
  }
}

/* ---------------- 无障碍增强 ---------------- */
let a11ySeq = 0;
/** label 关联输入框；可点击行/卡片补 role+tabindex；纯图标按钮补 aria-label */
function enhanceA11y(root = document) {
  const scope = root.querySelectorAll ? root : document;
  scope.querySelectorAll('label').forEach((lab) => {
    if (lab.htmlFor) return;
    if (lab.querySelector('input, select, textarea')) return;   // 包裹式 label 天然关联
    const box = lab.closest('.field') || lab.parentElement;
    if (!box) return;
    const field = box.querySelector('input:not([type="hidden"]), select, textarea');
    if (!field) return;
    if (!field.id) field.id = 'fld-' + (++a11ySeq);
    lab.htmlFor = field.id;
  });
  scope.querySelectorAll('.clickable[data-act]:not([tabindex])').forEach((el) => {
    el.tabIndex = 0;
    if (!el.getAttribute('role')) el.setAttribute('role', 'button');
  });
  scope.querySelectorAll('a[title], button[title]').forEach((el) => {
    if (!el.getAttribute('aria-label') && !(el.textContent || '').trim()) {
      el.setAttribute('aria-label', el.title);
    }
  });
}

// 动态渲染（innerHTML）后自动补 a11y 属性；只观察子节点变化，避免属性写入自激
let a11yPending = false;
function scheduleA11y() {
  if (a11yPending) return;
  a11yPending = true;
  requestAnimationFrame(() => {
    a11yPending = false;
    try { enhanceA11y(document); } catch { /* 忽略 */ }
  });
}
if (document.body) {
  new MutationObserver(scheduleA11y).observe(document.body, { childList: true, subtree: true });
}
// 可点击行/卡片键盘可达（Enter / Space 触发点击）
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Enter' && e.key !== ' ') return;
  const t = e.target;
  if (!t || !t.closest) return;
  const el = t.closest('.clickable[data-act][tabindex]');
  if (!el) return;
  if (['BUTTON', 'A', 'INPUT', 'SELECT', 'TEXTAREA'].includes(t.tagName)) return;
  e.preventDefault();
  el.click();
});
