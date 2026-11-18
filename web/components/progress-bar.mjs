// bl-progress-bar：role=progressbar + aria-valuemin/max/now/valuetext；越界钳制并进入错误视觉
// （⚠ 文案，不静默吞错）；indeterminate 时省略 aria-valuenow；--pos 仅作图形（条填充）；
// 数值用 <bdi> 包裹；无事件。
import { define, txt, setText, clearTexts, tr } from './base.mjs';

function apply(el) {
  const root = el.__root; if (!root) return;
  const min = Number(el.min), max = Number(el.max), raw = Number(el.value);
  const bad = !Number.isFinite(raw) || raw < min || raw > max || max <= min;
  const v = Math.min(max, Math.max(min, Number.isFinite(raw) ? raw : min));
  const ind = !!el.indeterminate;
  el.__fill.style.width = (ind || max <= min ? 0 : ((v - min) / (max - min)) * 100) + '%';
  root.dataset.tone = el.tone || 'brand';
  root.classList.toggle('is-error', bad);
  root.classList.toggle('is-indeterminate', ind);
  el.__err.hidden = !bad;
  if (bad) el.__errRec = setText(el.__errRec, 'bl.range', { fb: '数值超出范围' });
  if (ind) root.removeAttribute('aria-valuenow');
  else root.setAttribute('aria-valuenow', String(v));
  root.setAttribute('aria-valuemin', String(min));
  root.setAttribute('aria-valuemax', String(max));
  const vt = tr(el.valueText, el.valueText) || `${v}/${max}`;
  root.setAttribute('aria-valuetext', vt);
  const show = !!el.showValue;
  el.__valBox.hidden = !show;
  if (show) el.__valTxtRec = setText(el.__valTxtRec, el.valueText || `${v}/${max}`, { fb: el.valueText || `${v}/${max}` });
}

export default {
  tag: 'bl-progress-bar',
  observed: ['value', 'max', 'min', 'label', 'value-text', 'tone', 'show-value', 'indeterminate'],
  defaults: { value: 0, max: 100, min: 0, label: '', valueText: '', tone: 'brand', showValue: false, indeterminate: false },
  onInit(el) {
    if (el.__built) return;
    el.__built = true;
    const root = document.createElement('div'); root.className = 'bl-pb';
    root.setAttribute('role', 'progressbar');
    const head = document.createElement('div'); head.className = 'bl-pb-head';
    const label = document.createElement('span'); label.className = 'bl-pb-label'; label.dir = 'auto';
    const valBox = document.createElement('span'); valBox.className = 'bl-pb-val';
    const bdi = document.createElement('bdi'); bdi.className = 'bl-pb-num';
    valBox.appendChild(bdi);
    head.append(label, valBox);
    const track = document.createElement('div'); track.className = 'bl-pb-track';
    const fill = document.createElement('i'); fill.className = 'bl-pb-fill';
    track.appendChild(fill);
    const err = document.createElement('div'); err.className = 'bl-pb-err'; err.setAttribute('role', 'alert');
    const errSym = document.createElement('span'); errSym.className = 'bl-pb-errsym'; errSym.setAttribute('aria-hidden', 'true'); errSym.textContent = '⚠ ';
    const errTxt = document.createElement('span'); errTxt.dir = 'auto';
    err.append(errSym, errTxt);
    root.append(head, track, err); el.appendChild(root);
    el.__root = root; el.__fill = fill; el.__valBox = valBox; el.__err = err;
    el.__labelRec = txt(el, label, el.label, null, { fb: el.label });
    el.__valTxtRec = txt(el, bdi, el.valueText || `${el.value}/${el.max}`, null, { fb: el.valueText || `${el.value}/${el.max}` });
    el.__errRec = txt(el, errTxt, 'bl.range', null, { fb: '数值超出范围' });
    apply(el);
  },
  onUpdate(el, p, v) {
    if (p === 'label') el.__labelRec = setText(el.__labelRec, v, { fb: v });
    apply(el);
  },
  onDestroy(el) { clearTexts(el); },
};
