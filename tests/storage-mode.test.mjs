import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MODE_LOCAL, MODE_SERVER_SIM, LOCAL_DB, SIM_DB, LS_MODE, LS_COPIED_AT,
  normalizeMode, dbNameFor, describeMode, isServerSim,
} from '../src/storage-mode.mjs';

test('未知模式一律回落到本机', () => {
  assert.equal(normalizeMode(undefined), MODE_LOCAL);
  assert.equal(normalizeMode('bad'), MODE_LOCAL);
  assert.equal(normalizeMode('server-sim'), MODE_SERVER_SIM);
});

test('模式映射到两个不同的 IndexedDB 库', () => {
  assert.equal(dbNameFor(MODE_LOCAL), LOCAL_DB);
  assert.equal(dbNameFor(MODE_SERVER_SIM), SIM_DB);
  assert.notEqual(LOCAL_DB, SIM_DB);
});

test('模拟服务器必须显式标注为非真实云端', () => {
  const zh = describeMode(MODE_SERVER_SIM, 'zh');
  assert.equal(zh.simulated, true);
  assert.match(zh.label, /模拟/);
  assert.match(zh.hint, /不是真实云端/);
  const en = describeMode(MODE_SERVER_SIM, 'en');
  assert.equal(en.simulated, true);
  assert.match(en.hint, /NOT real cloud/);
  const local = describeMode(MODE_LOCAL, 'zh');
  assert.equal(local.simulated, false);
  assert.equal(isServerSim(MODE_SERVER_SIM), true);
  assert.equal(isServerSim(MODE_LOCAL), false);
});

test('模式与复制时间使用稳定键名', () => {
  assert.equal(LS_MODE, 'bl.storage.mode');
  assert.equal(LS_COPIED_AT, 'bl.storage.lastCopiedAt');
});
