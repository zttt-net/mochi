// bl-button：light DOM 按钮/链接。状态优先级 loading > disabled > error；
// loading 隐含 disabled、aria-busy=true 并拦截 bl-click；loading 锁定 min-width 防跳动；
// error 不阻塞交互，叠加 "!" 符号与可读 aria-label（不靠颜色）。
import { define, emit, txt, setText, unbind, clearTexts, errKey } from './base.mjs';

const blocked = el => !!(el.loading || el.disabled);

function sync(el) {
  const b = el.__b; if (!b) return;
  const load = !!el.loading;
  const off = blocked(el);
  b.classList.toggle('is-loading', load);
  b.classList.toggle('is-disabled', !!el.disabled && !load);
  b.classList.toggle('is-error', !!el.errorCode);
  b.classList.toggle('is-full', !!el.fullWidth);
  b.setAttribute('aria-busy', load ? 'true' : 'false');
  if (b.tagName === 'A') {
    b.setAttribute('aria-disabled', off ? 'true' : 'false');
    b.classList.toggle('is-off', off);
  } else {
    b.disabled = off;
    b.type = el.type || 'button';
  }
  b.dataset.variant = el.variant || 'ghost';
  el.__ico.textContent = el.icon || '';
  el.__ico.hidden = !el.icon;
  // 错误符号 + 文案（文案随语言刷新），符号与 aria-label 分离避免互相覆盖
  el.__err.textContent = el.errorCode ? '!' : '';
  el.__err.hidden = !el.errorCode;
  if (el.errorCode) {
    if (!el.__errRec) el.__errRec = txt(el, el.__err, errKey(el.errorCode), 'aria-label', { fb: el.errorCode });
    else setText(el.__errRec, errKey(el.errorCode), { fb: el.errorCode });
  } else if (el.__errRec) { unbind(el.__errRec); el.__errRec = null; }
  // loading 进入时锁宽，退出时还原
  if (load && !el.__lockW) {
    el.__lockW = Math.round(b.getBoundingClientRect().width);
    if (el.__lockW) b.style.minWidth = el.__lockW + 'px';
  } else if (!load && el.__lockW) {
    b.style.minWidth = ''; el.__lockW = 0;
  }
}

export default {
  tag: 'bl-button',
  observed: ['variant', 'type', 'disabled', 'loading', 'error-code', 'icon', 'full-width', 'href'],
  defaults: { variant: 'ghost', type: 'button', disabled: false, loading: false, errorCode: '', icon: '', fullWidth: false, href: '' },
  onInit(el) {
    if (el.__built) { sync(el); return; }
    el.__built = true;
    const b = document.createElement(el.href ? 'a' : 'button');
    b.className = 'bl-btn'; b.part = 'btn';
    if (el.href) b.href = el.href;
    while (el.firstChild) b.appendChild(el.firstChild);
    const ico = document.createElement('span');
    ico.className = 'bl-ico'; ico.setAttribute('aria-hidden', 'true');
    b.prepend(ico);
    const err = document.createElement('span');
    err.className = 'bl-err'; err.setAttribute('aria-hidden', 'false');
    b.appendChild(err);
    const spin = document.createElement('span');
    spin.className = 'bl-spin'; spin.setAttribute('aria-hidden', 'true');
    b.appendChild(spin);
    txt(el, spin, 'bl.loading', null, { fb: '处理中' });
    el.append(b);
    el.__b = b; el.__ico = ico; el.__err = err;
    b.addEventListener('click', e => {
      if (blocked(el)) { e.preventDefault(); e.stopImmediatePropagation(); return; }
      emit(el, 'bl-click', { originalEvent: e });
    });
    sync(el);
  },
  onUpdate(el, p, v) {
    if (p === 'href' && el.__b && el.__b.tagName === 'A') el.__b.href = v || '';
    sync(el);
  },
  onDestroy(el) { clearTexts(el); },
};
