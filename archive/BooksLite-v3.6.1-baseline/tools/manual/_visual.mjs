// 临时视觉检查脚本：截取新版 UI 关键页面
import { setup, goto, shot, loginAdmin, nav, click, sleep, ev, summary } from './cdp.mjs';

await setup();
const ok = await loginAdmin('Admin#2026abc');
console.log('login', ok);
await shot('v350-dashboard');
await click('#quickNew');
await sleep(400);
await shot('v350-quick-menu');
await ev(`document.querySelector('#quickMenu [data-act="new-doc"][data-dir="AR"]')?.click()`);
await sleep(900);
await shot('v350-doc-modal');
await ev(\(() => { const s=document.querySelector('#fCcy'); s.value='USD'; s.dispatchEvent(new Event('change',{bubbles:true})); return true; })()\);
await sleep(500);
console.log('rate options:', await ev(\document.querySelectorAll('#fRatePick option').length\));
await shot('v350-doc-modal-usd');
await ev(`document.querySelector('.modal [data-close]')?.click()`);
await nav('#/master');
await sleep(900);
await click('[data-act="master-tab"][data-v="categories"]');
await sleep(900);
await shot('v350-categories');
await click('[data-act="master-tab"][data-v="rates"]');
await sleep(900);
await shot('v350-rates');
await click('[data-act="master-tab"][data-v="categories"]');
await sleep(800);
await shot('v350-categories-2');
await nav('#/dashboard');
await sleep(800);
await ev(`document.documentElement.style.setProperty('--x','1')`);
await shot('v350-dashboard-2');

// 移动端
const { cmd } = await import('./cdp.mjs');
await cmd('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
await goto(javaScriptBaseUrl());
await sleep(1500);
await shot('v350-mobile');
await cmd('Emulation.clearDeviceMetricsOverride');
function javaScriptBaseUrl() { return process.env.BASE_URL + '/#/dashboard'; }
summary();
process.exit(0);
