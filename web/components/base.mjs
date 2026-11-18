// 组件基础设施（light DOM）：元素注册 / 属性反射 / A11y 焦点工具 / i18n 文案注入。
// 关键约束：不缓存翻译、不引第三方库；文案由外部 setTranslator(fn) 注入；
// 监听 <html lang> 变化后只刷新已登记的文本节点，不重建 DOM（保焦点）。
let trFn = null;
const texts = new Set();
let seq = 0;
export const uid = (p = 'bl') => `${p}-${(++seq).toString(36)}`;
export const emit = (el, name, detail) => el.dispatchEvent(new CustomEvent(name, { bubbles: true, composed: true, detail }));
export function setTranslator(fn) { trFn = typeof fn === 'function' ? fn : null; refresh(); }
export function tr(key, fb) { const s = trFn ? trFn(key) : key; return fb != null && s === key ? fb : s; }
export const errKey = code => code ? 'err.' + code : code;
function apply(r) {
  let s = tr(r.key, r.fb);
  if (r.max && s.length > r.max) s = s.slice(0, r.max) + '…';
  if (r.attr) r.node.setAttribute(r.attr, s); else r.node.textContent = s;
}
function refresh() { for (const r of texts) apply(r); }
export function bindText(node, key, attr, opts = {}) {
  const r = { node, key, attr, fb: opts.fb, max: opts.max }; texts.add(r); apply(r); return r;
}
export function txt(el, node, key, attr, opts) { // 登记到宿主便于统一清理
  const r = bindText(node, key, attr, opts); (el.__texts || (el.__texts = [])).push(r); return r;
}
export const unbind = r => texts.delete(r);
export function setText(rec, key, opts) { if (!rec) return rec; rec.key = key; if (opts) Object.assign(rec, opts); apply(rec); return rec; }
export function clearTexts(el) { (el.__texts || []).forEach(r => texts.delete(r)); el.__texts = []; }
if (typeof document !== 'undefined') new MutationObserver(refresh).observe(document.documentElement, { attributes: true, attributeFilter: ['lang'] });
export const focusables = root => [...root.querySelectorAll(
  'a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])'
)].filter(el => !el.hidden && el.getClientRects().length);
export function trapFocus(e, container) {
  if (e.key !== 'Tab') return;
  const f = focusables(container);
  if (!f.length) { e.preventDefault(); return; }
  const first = f[0], last = f[f.length - 1];
  if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
  else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
}
const camel = s => s.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
// observed 既做反射属性也进 observedAttributes；defaults 中的布尔值代表 boolean 属性（存在即 true）；
// 仅出现在 defaults 的键为纯 JS 响应式属性（如 options），不做 attribute 反射。
export function define(tag, { observed = [], defaults = {}, onInit, onUpdate, onDestroy } = {}) {
  const attrs = observed.slice(), A = {};
  attrs.forEach(a => { A[camel(a)] = a; });
  const props = new Set([...Object.keys(defaults), ...Object.keys(A)]);
  const isBool = p => typeof defaults[p] === 'boolean';
  const read = (p, raw) => typeof defaults[p] === 'number' ? Number(raw) : raw;
  class El extends HTMLElement {
    static get observedAttributes() { return attrs; }
    constructor() {
      super();
      this.__v = Object.assign({}, defaults); this.__busy = false; this.__mounted = false;
      for (const p of props) Object.defineProperty(this, p, {
        configurable: true, enumerable: true,
        get() { return this.__v[p]; },
        set(x) {
          this.__v[p] = x;
          const a = A[p];
          if (a && !this.__busy) {
            this.__busy = true;
            if (isBool(p)) x ? this.setAttribute(a, '') : this.removeAttribute(a);
            else if (x == null) this.removeAttribute(a);
            else this.setAttribute(a, String(x));
            this.__busy = false;
          }
          if (this.__mounted && onUpdate) onUpdate(this, p, x);
        },
      });
    }
    connectedCallback() {
      this.__busy = true;
      for (const a of attrs) {
        if (!this.hasAttribute(a)) continue;
        const p = camel(a); this.__v[p] = isBool(p) ? true : read(p, this.getAttribute(a));
      }
      this.__busy = false; this.__mounted = true;
      if (onInit) onInit(this);
    }
    attributeChangedCallback(a, o, n) {
      if (o === n) return;
      const p = camel(a); this.__v[p] = isBool(p) ? this.hasAttribute(a) : read(p, n);
      if (this.__mounted && !this.__busy && onUpdate) onUpdate(this, p, this.__v[p]);
    }
    disconnectedCallback() { this.__mounted = false; if (onDestroy) onDestroy(this); }
  }
  if (typeof customElements !== 'undefined' && !customElements.get(tag)) customElements.define(tag, El);
}
