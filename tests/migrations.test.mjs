import test from 'node:test';
import assert from 'node:assert/strict';
import { MIGRATIONS, validateRegistry, plan } from '../src/db/migrations.mjs';

test('注册表合法：版本从 1 连续，up/down 成对', () => {
  assert.equal(validateRegistry(), true);
  assert.equal(MIGRATIONS[0].version, 1);
  assert.ok(MIGRATIONS[0].up.endsWith('v1.sql'));
  assert.ok(MIGRATIONS[0].down.endsWith('v1.down.sql'));
});

test('升级计划：0->2 两步 up', () => {
  const steps = plan(0, 2);
  assert.equal(steps.length, 2);
  assert.equal(steps[1].to, 2);
});

test('单步升级：0->1', () => {
  const steps = plan(0, 1);
  assert.equal(steps.length, 1);
  assert.equal(steps[0].direction, 'up');
  assert.equal(steps[0].to, 1);
});

test('降级计划：1->0 一步 down（迁移可回滚）', () => {
  const steps = plan(1, 0);
  assert.equal(steps.length, 1);
  assert.equal(steps[0].direction, 'down');
  assert.equal(steps[0].migration.version, 1);
});

test('同版本无操作', () => {
  assert.deepEqual(plan(1, 1), []);
});

test('缺失版本时报错，不静默跳过', () => {
  // 用「最新版 + 1」而不是写死数字，避免每次加迁移都要改这条测试
  const beyond = MIGRATIONS[MIGRATIONS.length - 1].version + 1;
  assert.throws(() => plan(0, beyond), new RegExp(`NO_MIGRATION_FOR:${beyond}`));
});

test('v3 已注册：描述含 REFUND，up/down 指向 v3 脚本', () => {
  const v3 = MIGRATIONS.find((m) => m.version === 3);
  assert.ok(v3, 'v3 未注册');
  assert.match(v3.description, /REFUND/);
  assert.ok(v3.up.endsWith('v3.sql'));
  assert.ok(v3.down.endsWith('v3.down.sql'));
});

test('注册表缺 down 时校验失败', () => {
  assert.throws(
    () => validateRegistry([{ version: 1, description: 'x', up: 'a.sql', down: '' }]),
    /MISSING_UP_OR_DOWN/,
  );
});
