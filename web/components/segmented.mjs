// bl-segmented：role=radiogroup/radio + aria-checked + roving tabindex；方向键/Home/End 导航；
// loading/disabled 隐含禁用并拦截 bl-change；error 用 ⚠ 符号 + aria-invalid（不只靠颜色）；
// options 用 JS property 赋值；选中底色 #eef2ff 上用 --brand 文字；detail 为纯值。
import { define, emit, txt, setText, unbind, clearTexts, errKey } from './base.mjs';

const isOff = el => !!(el.loading || el.disabled);

function sync(el) {
  const g = el.__group; if (!g) return;
  const off = isOff(el);
  g.setAttribute('aria-busy', el.loading ? 'true' : 'false');
  if (el.errorCode) {
    g.setAttribute('aria-invalid', 'true');
    el.__err.hidden = false;
    el.__errRec = setText(el.__errRec, errKey(el.errorCode), { fb: el.errorCode });
  } else { g.removeAttribute('aria-invalid'); el.__err.hidden = true; }
  g.dataset.size = el.size || 'normal';
  const opts = Array.isArray(el.options) ? el.options : [];
  const items = [...g.querySelectorAll('.bl-seg-item')];
  let anySel = false;
  items.forEach((b, i) => {
    const o = opts[i] || {};
    const on = String(o.value) === String(el.value);
    if (on) anySel = true;
    b.setAttribute('aria-checked', on ? 'true' : 'false');
    b.tabIndex = on ? 0 : -1;
    b.disabled = off;
    b.classList.toggle('is-on', on);
  });
  if (!anySel && items.length) items[0].tabIndex = 0;
}
function select(el, i) {
  if (isOff(el)) return;
  const o = (el.options || [])[i]; if (!o) return;
  const previousValue = el.value;
  if (o.value === previousValue) return;
  el.value = o.value;
  emit(el, 'bl-change', { value: o.value, label: o.label, previousValue });
}
function nav(e, el) {
  const items = [...el.__group.querySelectorAll('.bl-seg-item')];
  const i = items.indexOf(e.target);
  if (i < 0) return;
  let n = i;
  if (e.key === 'ArrowRight' || e.key === 'ArrowDown') n = (i + 1) % items.length;
  else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') n = (i - 1 + items.length) % items.length;
  else if (e.key === 'Home') n = 0;
  else if (e.key === 'End') n = items.length - 1;
  else return;
  e.preventDefault();
  if (items[n]) { items[n].focus(); select(el, n); }
}
function build(el) {
  const g = el.__group; if (!g) return;
  const opts = Array.isArray(el.options) ? el.options : [];
  const sig = JSON.stringify(opts);
  if (sig !== el.__sig) {
    (el.__optRecs || []).forEach(unbind); el.__optRecs = [];
    g.textContent = '';
    opts.forEach((o, i) => {
      const b = document.createElement('button');
      b.type = 'button'; b.className = 'bl-seg-item'; b.setAttribute('role', 'radio');
      const t = document.createElement('span'); t.className = 'bl-seg-label'; t.dir = 'auto';
      b.appendChild(t); g.appendChild(b);
      el.__optRecs.push(txt(el, t, o.label ?? String(o.value ?? ''), null, { fb: o.label ?? String(o.value ?? '') }));
      b.addEventListener('click', () => select(el, i));
      b.addEventListener('keydown', e => nav(e, el));
    });
    el.__sig = sig;
  }
  sync(el);
}

export default {
  tag: 'bl-segmented',
  observed: ['value', 'name', 'disabled', 'loading', 'error-code', 'size'],
  defaults: { value: '', name: '', disabled: false, loading: false, errorCode: '', size: 'normal', options: [] },
  onInit(el) {
    if (el.__built) return;
    el.__built = true;
    const wrap = document.createElement('div'); wrap.className = 'bl-seg-wrap';
    const g = document.createElement('div'); g.className = 'bl-seg'; g.setAttribute('role', 'radiogroup');
    const err = document.createElement('div'); err.className = 'bl-seg-err'; err.setAttribute('role', 'alert');
    const errSym = document.createElement('span'); errSym.className = 'bl-seg-errsym'; errSym.setAttribute('aria-hidden', 'true'); errSym.textContent = '⚠ ';
    const errTxt = document.createElement('span'); errTxt.dir = 'auto';
    err.append(errSym, errTxt);
    wrap.append(g, err); el.appendChild(wrap);
    el.__group = g; el.__err = err;
    el.__errRec = txt(el, errTxt, errKey(el.errorCode), null, { fb: el.errorCode });
    if (el.name) g.dataset.name = el.name;
    build(el);
  },
  onUpdate(el) { build(el); },
  onDestroy(el) { (el.__optRecs || []).forEach(unbind); clearTexts(el); },
};
