// bl-toast：单实例常驻 aria-live 容器，只改文本不重建（播报稳定、保焦点）；
// show(message,opts)/hide() 方法；duration 默认 1900ms；visible 切换 class 显隐；
// tone 用符号 i/✓/! + 文案双通道；width calc(100vw-28px)；z-index 60；
// disconnectedCallback 清理定时器；文案随语言刷新。
import { define, emit, txt, setText, clearTexts } from './base.mjs';

function apply(el) {
  const r = el.__root; if (!r) return;
  const on = !!el.visible;
  r.classList.toggle('is-on', on);
  const tone = el.tone || 'info';
  r.dataset.tone = tone;
  el.__sym.textContent = tone === 'success' ? '✓' : tone === 'error' ? '!' : 'i';
  if (el.message) el.__msgRec = setText(el.__msgRec, el.message, { fb: el.message });
  if (on && !el.__shown) { el.__shown = true; emit(el, 'bl-show', el.message); }
  else if (!on && el.__shown) { el.__shown = false; emit(el, 'bl-hide', true); }
}

export default {
  tag: 'bl-toast',
  observed: ['message', 'tone', 'duration', 'visible'],
  defaults: { message: '', tone: 'info', duration: 1900, visible: false },
  onInit(el) {
    if (el.__built) return;
    el.__built = true;
    const root = document.createElement('div');
    root.className = 'bl-toast'; root.setAttribute('role', 'status'); root.setAttribute('aria-live', 'polite');
    const sym = document.createElement('span'); sym.className = 'bl-ico'; sym.setAttribute('aria-hidden', 'true');
    const msg = document.createElement('span'); msg.className = 'bl-msg'; msg.dir = 'auto';
    root.append(sym, msg);
    el.appendChild(root);
    el.__root = root; el.__sym = sym;
    el.__msgRec = txt(el, msg, el.message, null, { fb: el.message });
    // 实例方法
    el.show = (message, opts = {}) => {
      if (message != null) el.message = message;
      if (opts.tone) el.tone = opts.tone;
      if (opts.duration != null) el.duration = opts.duration;
      el.visible = true;
      clearTimeout(el.__timer);
      el.__timer = setTimeout(() => { el.visible = false; }, Number(el.duration) || 1900);
    };
    el.hide = () => { clearTimeout(el.__timer); el.visible = false; };
    apply(el);
  },
  onUpdate(el) { apply(el); },
  onDestroy(el) { clearTimeout(el.__timer); clearTexts(el); },
};
