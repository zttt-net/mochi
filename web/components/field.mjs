// bl-field：light DOM 表单字段。label for 强关联 + 自动 id；error 用 aria-invalid +
// aria-describedby；loading 隐含 disabled 且置 aria-busy；输入 font-size≥16px（移动端不缩放）；
// 文案随语言增量刷新、输入值更新时跳过聚焦节点以保焦点；options 用 JS property 赋值。
import { define, emit, txt, setText, unbind, clearTexts, uid, errKey } from './base.mjs';

function buildOptions(el) {
  if (el.type !== 'select') return;
  const sel = el.__sel;
  const opts = Array.isArray(el.options) ? el.options : [];
  const sig = JSON.stringify(opts);
  if (sig === el.__optSig) return;
  (el.__optRecs || []).forEach(unbind); el.__optRecs = [];
  const focused = document.activeElement === sel;
  sel.textContent = '';
  for (const o of opts) {
    const op = document.createElement('option');
    op.value = o.value ?? '';
    op.dir = 'auto';
    sel.appendChild(op);
    el.__optRecs.push(txt(el, op, o.label ?? String(o.value ?? ''), null, { fb: o.label ?? String(o.value ?? '') }));
  }
  el.__optSig = sig;
  if (focused) sel.focus();
}
function sync(el) {
  const input = el.__input, sel = el.__sel; if (!input) return;
  const off = !!(el.loading || el.disabled);
  const isSel = el.type === 'select';
  input.hidden = isSel; sel.hidden = !isSel;
  if (isSel) buildOptions(el);
  const c = isSel ? sel : input;
  input.type = el.type && el.type !== 'select' ? el.type : 'text';
  const ml = Number(el.maxlength);
  if (el.maxlength != null && el.maxlength !== '' && Number.isFinite(ml) && ml >= 0) input.maxLength = ml;
  else input.removeAttribute('maxlength');
  input.autocomplete = el.autocomplete || 'off';
  for (const x of [input, sel]) {
    x.disabled = off;
    x.name = el.name || '';
    x.required = !!el.required;
    x.setAttribute('aria-busy', el.loading ? 'true' : 'false');
    x.setAttribute('aria-invalid', el.errorCode ? 'true' : 'false');
    if (el.errorCode) x.setAttribute('aria-describedby', el.__err.id);
    else if (el.hint) x.setAttribute('aria-describedby', el.__hint.id);
    else x.removeAttribute('aria-describedby');
    if (document.activeElement !== x) x.value = el.value ?? '';
  }
  el.__req.hidden = !el.required;
  el.__err.hidden = !el.errorCode;
  el.__hint.hidden = !el.hint;
  if (el.errorCode) el.__errRec = setText(el.__errRec, errKey(el.errorCode), { fb: el.errorCode });
  if (el.hint) el.__hintRec = setText(el.__hintRec, el.hint, { fb: el.hint });
  if (el.placeholder) el.__phRec = setText(el.__phRec, el.placeholder, { fb: el.placeholder });
  if (el.label) el.__labRec = setText(el.__labRec, el.label, { fb: el.label });
}

export default {
  tag: 'bl-field',
  observed: ['label', 'name', 'type', 'value', 'placeholder', 'hint', 'error-code', 'required', 'disabled', 'loading', 'maxlength', 'autocomplete'],
  defaults: { label: '', name: '', type: 'text', value: '', placeholder: '', hint: '', errorCode: '', required: false, disabled: false, loading: false, maxlength: null, autocomplete: '', options: [] },
  onInit(el) {
    if (el.__built) return;
    el.__built = true;
    const id = uid('bl-f');
    const wrap = document.createElement('label'); wrap.className = 'bl-field'; wrap.htmlFor = id;
    const lab = document.createElement('span'); lab.className = 'bl-label';
    const labTxt = document.createElement('span'); labTxt.dir = 'auto';
    const req = document.createElement('span'); req.className = 'bl-req'; req.setAttribute('aria-hidden', 'true'); req.textContent = '*';
    lab.append(labTxt, req);
    const ctl = document.createElement('span'); ctl.className = 'bl-ctl';
    const input = document.createElement('input'); input.className = 'bl-input'; input.dir = 'auto'; input.id = id;
    const sel = document.createElement('select'); sel.className = 'bl-input'; sel.dir = 'auto'; sel.id = id;
    ctl.append(input, sel);
    const hint = document.createElement('span'); hint.className = 'bl-hint'; hint.id = uid('bl-h');
    const err = document.createElement('span'); err.className = 'bl-err'; err.id = uid('bl-e'); err.setAttribute('role', 'alert');
    const errSym = document.createElement('span'); errSym.className = 'bl-errsym'; errSym.setAttribute('aria-hidden', 'true'); errSym.textContent = '!';
    const errTxt = document.createElement('span'); errTxt.dir = 'auto';
    err.append(errSym, errTxt);
    wrap.append(lab, ctl, hint, err);
    el.appendChild(wrap);
    el.__input = input; el.__sel = sel; el.__req = req; el.__hint = hint; el.__err = err; el.__errTxt = errTxt;
    el.__labRec = txt(el, labTxt, el.label, null, { fb: el.label });
    el.__hintRec = txt(el, hint, el.hint, null, { fb: el.hint });
    el.__errRec = txt(el, errTxt, errKey(el.errorCode), null, { fb: el.errorCode });
    el.__phRec = txt(el, input, el.placeholder, 'placeholder', { fb: el.placeholder });
    for (const x of [input, sel]) {
      x.addEventListener('input', () => emit(el, 'bl-input', { value: x.value }));
      x.addEventListener('change', () => emit(el, 'bl-change', { value: x.value }));
      x.addEventListener('invalid', () => emit(el, 'bl-invalid', { value: x.value }));
    }
    sync(el);
  },
  onUpdate(el) { sync(el); },
  onDestroy(el) { (el.__optRecs || []).forEach(unbind); clearTexts(el); },
};
