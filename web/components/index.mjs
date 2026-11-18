// 统一入口：导入全部 bl-* 组件定义并注册；注入 styles；对外仅暴露 setTranslator。
// 调用方在启动时 setTranslator(t) 注入 i18n 翻译函数；组件不缓存翻译，随 <html lang> 增量刷新文案。
import { define, setTranslator } from './base.mjs';
import button from './button.mjs';
import dialog from './dialog.mjs';
import emptyState from './empty-state.mjs';
import field from './field.mjs';
import badge from './badge.mjs';
import toast from './toast.mjs';
import segmented from './segmented.mjs';
import progressBar from './progress-bar.mjs';

for (const spec of [button, dialog, emptyState, field, badge, toast, segmented, progressBar]) {
  define(spec.tag, spec);
}
if (typeof document !== 'undefined' && !document.querySelector('link[data-bl-components]')) {
  const link = document.createElement('link');
  link.rel = 'stylesheet';
  link.href = new URL('./components.css', import.meta.url).href;
  link.dataset.blComponents = '';
  document.head.appendChild(link);
}
export { setTranslator };
