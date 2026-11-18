import test from 'node:test';
import assert from 'node:assert/strict';
import { createBackup } from '../src/backup/crypto.mjs';
import { restoreIntoSlots } from '../src/backup/restore.mjs';

const PASS = 'correct-horse-battery';
const snap = new Uint8Array(32).fill(7);

class FakeSlots {
  constructor(seed = 'A') {
    this.slots = {};
    this.metaV = { activeSlot: seed, seq: 1, schemaVersion: 2 };
  }
  async meta() { return this.metaV; }
  async commit(bytes, { schemaVersion = 1 } = {}) {
    const target = this.metaV?.activeSlot === 'A' ? 'B' : 'A';
    this.slots[target] = bytes;
    this.metaV = { activeSlot: target, seq: (this.metaV?.seq ?? 0) + 1, schemaVersion };
    return this.metaV;
  }
}

test('恢复成功：写入备用槽并切换指针', async () => {
  const slots = new FakeSlots('A');
  const blob = await createBackup(snap, PASS, { schemaVersion: 2 });
  const r = await restoreIntoSlots({ bytes: blob, passphrase: PASS, slots, appSchemaVersion: 2 });
  assert.equal(r.switched, true);
  assert.equal(r.after.activeSlot, 'B');
  assert.deepEqual([...slots.slots.B], [...snap]);
});

test('错误口令：不写槽、指针不变', async () => {
  const slots = new FakeSlots('A');
  const blob = await createBackup(snap, PASS, { schemaVersion: 2 });
  await assert.rejects(
    () => restoreIntoSlots({ bytes: blob, passphrase: 'nope-nope', slots, appSchemaVersion: 2 }),
    /BACKUP_DECRYPT_FAILED/,
  );
  assert.equal(slots.metaV.activeSlot, 'A');
  assert.equal(Object.keys(slots.slots).length, 0);
});

test('完整性校验失败：不切换指针', async () => {
  const slots = new FakeSlots('A');
  const blob = await createBackup(snap, PASS, { schemaVersion: 2 });
  await assert.rejects(
    () => restoreIntoSlots({ bytes: blob, passphrase: PASS, slots, appSchemaVersion: 2, verify: async () => false }),
    /BACKUP_INTEGRITY/,
  );
  assert.equal(slots.metaV.activeSlot, 'A');
});

test('高版本备份被拒绝，且不触碰存储', async () => {
  const slots = new FakeSlots('A');
  const blob = await createBackup(snap, PASS, { schemaVersion: 9 });
  await assert.rejects(
    () => restoreIntoSlots({ bytes: blob, passphrase: PASS, slots, appSchemaVersion: 2 }),
    /BACKUP_VERSION_NEWER/,
  );
  assert.equal(slots.metaV.seq, 1);
});
