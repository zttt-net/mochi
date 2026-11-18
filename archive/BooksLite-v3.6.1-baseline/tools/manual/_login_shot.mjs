// 登录页账套下拉验证截图
import { setup, goto, shot, sleep, ev, summary } from './cdp.mjs';

const BASE = process.env.BASE_URL || 'http://127.0.0.1:8080';
await setup();
await goto(BASE + '/');
await sleep(1500);
const v = await ev(`(() => {
  const wrap = document.querySelector('#lgLedgerWrap');
  const sel = document.querySelector('#lgLedger');
  return {
    visible: !!(wrap && wrap.style.display !== 'none'),
    options: sel ? [...sel.options].map(o => o.textContent.trim()) : [],
    value: sel ? sel.value : '',
    loginVisible: !!document.querySelector('#lgLogin'),
  };
})()`);
console.log('LEDGER_DROPDOWN', JSON.stringify(v));
await shot('login-ledger-names');
summary();
process.exit(0);
