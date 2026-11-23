import test from 'node:test';
import assert from 'node:assert/strict';
import {
  LOCAL_ACCOUNT, internalAccountView, externalAccountView,
  PENDING_TARGET_KEY, PENDING_MODE_KEY, pendingSwitch, pendingCreate,
} from '../src/local-account.mjs';

const vaults = [
  { id: 'v_a1b2c3d4e5', name: '家庭账本', createdAtUtc: '2026-01-01T00:00:00.000Z' },
  { id: 'v_z9y8x7w6v5', name: '个人账本', createdAtUtc: '2026-02-01T00:00:00.000Z' },
];

test('本地账号只有一个固定身份', () => {
  assert.equal(LOCAL_ACCOUNT.id, 'local');
  assert.equal(LOCAL_ACCOUNT.internalName, '本机用户');
});

test('内部投影包含账套名与当前激活标记', () => {
  const view = internalAccountView(vaults, 'v_z9y8x7w6v5');
  assert.equal(view.account.internalName, '本机用户');
  assert.equal(view.vaults.length, 2);
  assert.equal(view.vaults[0].name, '家庭账本');
  assert.equal(view.vaults[1].active, true);
  assert.ok(view.vaults[0].ref.startsWith('vlt_'));
});

test('外部投影绝不暴露账套名或账号显示名', () => {
  const out = externalAccountView(vaults);
  const json = JSON.stringify(out);
  assert.equal(out.accountId, 'local');
  assert.equal(out.vaultCount, 2);
  assert.ok(!json.includes('家庭账本'));
  assert.ok(!json.includes('个人账本'));
  assert.ok(!json.includes('本机用户'));
  assert.ok(!('name' in out.vaults[0]));
});

test('切换/新建待处理项只写不透明 id 或模式', () => {
  const s = pendingSwitch('v_a1b2c3d4e5');
  assert.deepEqual(s, { [PENDING_TARGET_KEY]: 'v_a1b2c3d4e5' });
  assert.ok(!JSON.stringify(s).includes('家庭账本'));
  const c = pendingCreate();
  assert.deepEqual(c, { [PENDING_MODE_KEY]: 'create' });
});
