// bl-empty-state：空/加载/错误占位。state 优先级 error > loading > empty；
// loading 置 aria-busy 并在 reduced-motion 下静态显示"处理中"；error 用 ⚠ 符号+文案；
// 状态不靠颜色单独表达；heading/description 文案由调用方传、随语言增量刷新。
import { define, emit, txt, setText, clearTexts, errKey } from './base.mjs';

function sync(el) {
  const r = el.__root; if (!r) return;
  r.dataset.state = el.state || 'empty';
  r.setAttribute('aria-busy', el.state === 'loading' ? 'true' : 'false');
  const ic = el.__ico;
  ic.hidden = el.state === 'loading';
  el.__spin.hidden = el.state !== 'loading';
  ic.textContent = el.icon || (el.state === 'error' ? '!' : '○');
  el.__err.hidden = el.state !== 'error';
  if (el.state === 'error') el.__errRec = setText(el.__errRec, errKey(el.errorCode) || 'bl.error', { fb: el.errorCode || '出错' });
  const showAction = (el.state === 'empty' || el.state === 'error') && !!el.actionLabel;
  el.__action.hidden = !showAction;
  if (showAction) el.__actionRec = setText(el.__actionRec, el.actionLabel, { fb: el.actionLabel });
}

export default {
  tag: 'bl-empty-state',
  observed: ['heading', 'description', 'state', 'error-code', 'action-label', 'icon'],
  defaults: { heading: '', description: '', state: 'empty', errorCode: '', actionLabel: '', icon: '' },
  onInit(el) {
    if (el.__built) return;
    el.__built = true;
    const root = document.createElement('div');
    root.className = 'bl-empty'; root.setAttribute('role', 'status');
    const wrap = document.createElement('div'); wrap.className = 'bl-empty-ico-wrap';
    const ico = document.createElement('span'); ico.className = 'bl-empty-ico'; ico.setAttribute('aria-hidden', 'true');
    const spin = document.createElement('span'); spin.className = 'bl-spin-dot'; spin.setAttribute('aria-hidden', 'true'); spin.hidden = true;
    const loadingTxt = document.createElement('span'); loadingTxt.className = 'bl-empty-loading';
    wrap.append(ico, spin, loadingTxt);
    const head = document.createElement('div'); head.className = 'bl-empty-heading'; head.dir = 'auto';
    const desc = document.createElement('div'); desc.className = 'bl-empty-desc'; desc.dir = 'auto';
    const err = document.createElement('div'); err.className = 'bl-empty-err'; err.dir = 'auto';
    const errSym = document.createElement('span'); errSym.className = 'bl-empty-errsym'; errSym.setAttribute('aria-hidden', 'true'); errSym.textContent = '⚠ ';
    const errTxt = document.createElement('span'); errTxt.dir = 'auto';
    err.append(errSym, errTxt);
    const action = document.createElement('button');
    action.type = 'button'; action.className = 'bl-empty-action';
    root.append(wrap, head, desc, err, action);
    el.appendChild(root);
    el.__root = root; el.__ico = ico; el.__spin = spin;
    el.__err = err; el.__action = action;
    el.__headRec = txt(el, head, el.heading, null, { fb: el.heading });
    el.__descRec = txt(el, desc, el.description, null, { fb: el.description });
    txt(el, loadingTxt, 'bl.loading', null, { fb: '处理中' });
    el.__errRec = txt(el, errTxt, 'bl.error', null, { fb: '出错' });
    el.__actionRec = txt(el, action, el.actionLabel, null, { fb: el.actionLabel });
    action.addEventListener('click', () => emit(el, 'bl-action', true));
    sync(el);
  },
  onUpdate(el, p, v) {
    if (p === 'heading') el.__headRec = setText(el.__headRec, v, { fb: v });
    else if (p === 'description') el.__descRec = setText(el.__descRec, v, { fb: v });
    sync(el);
  },
  onDestroy(el) { clearTexts(el); },
};
