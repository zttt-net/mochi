// 账套删除 UI 验证（scoped: 临时实例，不动用户数据）
import { setup, shot, loginAdmin, nav, click, fill, sleep, text, ev, until, summary } from './cdp.mjs';

await setup();
console.log('login', await loginAdmin('Admin#2026abc'));

// 造一个可删账套
const created = await ev(`(async () => {
  const r = await fetch('/api/ledgers', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: 'tmp2026', name: '临时账套' }) });
  return { status: r.status, body: await r.text() };
})()`);
console.log('create', JSON.stringify(created));

await nav('#/settings');
await click('[data-act="set-tab"][data-v="ledger"]');
await sleep(900);
await shot('ledger-settings');
const rows = await text('#setBody');
const mainDelete = await ev(`!!document.querySelector('[data-act="ledger-delete"][data-code="main"]')`);
const tmpDelete = await ev(`!!document.querySelector('[data-act="ledger-delete"][data-code="tmp2026"]')`);
console.log('has delete buttons', JSON.stringify({ mainDelete, tmpDelete, hasTrashHint: rows.includes('data/trash') }));

await click('[data-act="ledger-delete"][data-code="tmp2026"]');
await until(`!!document.querySelector('#modalRoot .modal')`, 5000, 'delete modal');
await fill('#lgDelCode', 'wrongcode');
await click('#mOk');
await sleep(900);
const wrongStillOpen = await ev(`!!document.querySelector('#modalRoot .modal')`);
const wrongErr = await text('#modalRoot');
console.log('wrong-confirm blocked', JSON.stringify({ wrongStillOpen, msg: /编码不一致/.test(wrongErr) }));
await shot('ledger-delete-wrong');

await fill('#lgDelCode', 'tmp2026');
await click('#mOk');
await sleep(1600);
const stillThere = (await ev(`!!document.querySelector('[data-act="ledger-delete"][data-code="tmp2026"]')`));
const list = await ev(`fetch('/api/ledgers').then(r=>r.json())`);
console.log('after delete', JSON.stringify({ stillThere, codes: list.items.map(x => x.code) }));
await shot('ledger-delete-done');
summary();
process.exit(0);
