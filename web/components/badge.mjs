// bl-badge：纯展示标记。tone 用 符号 + 颜色 双通道表达状态（不靠颜色单独表达）；
// --pos 只作图形（边框）不作小字；选中底色 #eef2ff 上改用 --brand 而非 --muted；
// label 超过 max-chars 省略并写 title（title 与文本均随语言刷新）。无事件。
import { define, txt, setText, clearTexts } from './base.mjs';

const SYM = { pos: '+', neg: '−', error: '!', arch: '◷', brand: '', neutral: '' };

function sync(el) {
  const b = el.__b; if (!b) return;
  const tone = el.tone || 'neutral';
  b.dataset.tone = tone;
  const sym = el.__sym;
  sym.textContent = SYM[tone] || '';
  sym.hidden = !sym.textContent;
  const max = Number(el.maxChars) || 12;
  el.__txtRec = setText(el.__txtRec, el.label, { fb: el.label, max });
  el.__titleRec = setText(el.__titleRec, el.label, { fb: el.label });
}

export default {
  tag: 'bl-badge',
  observed: ['tone', 'label', 'max-chars'],
  defaults: { tone: 'neutral', label: '', maxChars: 12 },
  onInit(el) {
    if (el.__built) return;
    el.__built = true;
    const b = document.createElement('span');
    b.className = 'bl-badge'; b.part = 'badge';
    const sym = document.createElement('span');
    sym.className = 'bl-badge-sym'; sym.setAttribute('aria-hidden', 'true');
    const t = document.createElement('span');
    t.className = 'bl-badge-text';
    const bdi = document.createElement('bdi'); bdi.dir = 'auto';
    t.appendChild(bdi);
    b.append(sym, t); el.appendChild(b);
    el.__b = b; el.__sym = sym;
    const max = Number(el.maxChars) || 12;
    el.__txtRec = txt(el, bdi, el.label, null, { fb: el.label, max });
    el.__titleRec = txt(el, bdi, el.label, 'title', { fb: el.label });
    sync(el);
  },
  onUpdate(el) { sync(el); },
  onDestroy(el) { clearTexts(el); },
};
