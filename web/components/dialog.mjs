// bl-dialog：light DOM 模态框。焦点陷阱（Tab 框内循环）+ Esc 关闭 + 关闭后焦点归还
// （触发元素，缺失则退到 #addBtn）+ aria-labelledby 指向标题 + hashchange 强制关闭。
// open 属性驱动；busy 阻止 backdrop/Esc；reason ∈ esc/backdrop/cancel/api；
// 默认内容进 body，slot="footer" 进页脚；宽度 min(460px,100%)，z-index 40。
import { define, emit, txt, setText, clearTexts, uid, trapFocus, focusables } from './base.mjs';

function applyOpen(el, on) {
  const ov = el.__ov; if (!ov) return;
  if (on) {
    if (!ov.hidden) return;
    el.__trigger = document.activeElement;
    ov.hidden = false;
    document.addEventListener('keydown', el.__key);
    window.addEventListener('hashchange', el.__hash);
    document.body.classList.add('bl-modal-open');
    requestAnimationFrame(() => {
      const t = focusables(el.__sheet)[0] || el.__sheet;
      t.focus();
    });
    emit(el, 'bl-open', true);
  } else {
    if (ov.hidden) return;
    ov.hidden = true;
    document.removeEventListener('keydown', el.__key);
    window.removeEventListener('hashchange', el.__hash);
    document.body.classList.remove('bl-modal-open');
    const reason = el.__reason || 'api'; el.__reason = '';
    emit(el, 'bl-close', reason);
    if (el.restoreFocus) {
      const t = el.__trigger;
      (t && t.isConnected ? t : document.querySelector('#addBtn'))?.focus();
    }
  }
}
function closeWith(el, reason) {
  if (!el.open) return;
  el.__reason = reason; el.open = false;
}
function sync(el) {
  const s = el.__sheet; if (!s) return;
  s.setAttribute('aria-labelledby', el.__title.id);
  s.dataset.size = el.size || 'medium';
  s.setAttribute('aria-busy', el.busy ? 'true' : 'false');
  s.classList.toggle('is-busy', !!el.busy);
  if (el.describedBy) s.setAttribute('aria-describedby', el.describedBy);
  else s.removeAttribute('aria-describedby');
  if (el.title) el.__titleRec = setText(el.__titleRec, el.title, { fb: el.title });
}

export default {
  tag: 'bl-dialog',
  observed: ['open', 'title', 'described-by', 'close-on-backdrop', 'close-on-esc', 'restore-focus', 'size', 'busy'],
  defaults: { open: false, title: '', describedBy: '', closeOnBackdrop: true, closeOnEsc: true, restoreFocus: true, size: 'medium', busy: false },
  onInit(el) {
    if (el.__built) return;
    el.__built = true;
    const ov = document.createElement('div');
    ov.className = 'bl-overlay'; ov.hidden = true;
    const sheet = document.createElement('div');
    sheet.className = 'bl-sheet'; sheet.tabIndex = -1;
    sheet.setAttribute('role', 'dialog'); sheet.setAttribute('aria-modal', 'true');
    const title = document.createElement('h3');
    title.className = 'bl-title'; title.id = uid('bl-dlg-t'); title.dir = 'auto';
    const body = document.createElement('div'); body.className = 'bl-body';
    const foot = document.createElement('div'); foot.className = 'bl-foot';
    [...el.childNodes].forEach(n => {
      if (n.nodeType === 1 && n.getAttribute('slot') === 'footer') foot.appendChild(n);
      else body.appendChild(n);
    });
    sheet.append(title, body, foot);
    ov.appendChild(sheet);
    el.appendChild(ov);
    el.__ov = ov; el.__sheet = sheet; el.__title = title; el.__body = body; el.__foot = foot;
    el.__titleRec = txt(el, title, el.title, null, { fb: el.title });

    el.__key = e => {
      if (!el.open) return;
      if (e.key === 'Escape') {
        if (!el.closeOnEsc || el.busy) return;
        e.preventDefault();
        emit(el, 'bl-cancel', true);
        closeWith(el, 'esc');
      } else trapFocus(e, sheet);
    };
    el.__hash = () => { if (el.open) closeWith(el, 'cancel'); };
    ov.addEventListener('click', e => {
      if (e.target === ov && el.closeOnBackdrop && !el.busy) closeWith(el, 'backdrop');
    });
    sheet.addEventListener('click', e => {
      const t = e.target.closest('[data-bl-confirm]');
      if (t) emit(el, 'bl-confirm', t.dataset.value ?? true);
    });
    sync(el);
    if (el.open) applyOpen(el, true);
  },
  onUpdate(el, p, v) {
    if (p === 'open') applyOpen(el, !!v); else sync(el);
  },
  onDestroy(el) {
    document.removeEventListener('keydown', el.__key);
    window.removeEventListener('hashchange', el.__hash);
    document.body.classList.remove('bl-modal-open');
    clearTexts(el);
  },
};
