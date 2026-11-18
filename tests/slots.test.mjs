import test from 'node:test';
import assert from 'node:assert/strict';
import { SlotStore, MemoryStorage } from '../src/db/slots.mjs';

const fixedNow = () => new Date('2026-11-14T09:00:00.000Z');

test('首次读取无快照时抛错，不返回空库', () => {
  const s = new SlotStore(new MemoryStorage(), { now: fixedNow });
  assert.throws(() => s.read(), /NO_SNAPSHOT/);
});

test('A/B 交替写入，meta 指针始终指向最新完整快照', () => {
  const storage = new MemoryStorage();
  const s = new SlotStore(storage, { now: fixedNow });
  const m1 = s.commit('db-1');
  assert.equal(m1.activeSlot, 'B', '首个快照写入非活动槽 B，避免覆盖');
  assert.equal(m1.seq, 1);
  assert.equal(s.read().data, 'db-1');

  const m2 = s.commit('db-2');
  assert.equal(m2.activeSlot, 'A');
  assert.equal(m2.seq, 2);
  assert.deepEqual(s.read().data, 'db-2');
  assert.equal(s.read().recovered, false);
});

test('活动槽损坏时回退到另一槽', () => {
  const storage = new MemoryStorage();
  const s = new SlotStore(storage, { now: fixedNow });
  s.commit('db-1'); // B
  s.commit('db-2'); // A 为活动
  const rec = JSON.parse(storage.getItem('slot:A'));
  rec.data = 'tampered';
  storage.setItem('slot:A', JSON.stringify(rec));
  const r = s.read();
  assert.equal(r.slot, 'B');
  assert.equal(r.data, 'db-1');
  assert.equal(r.recovered, true);
});

test('两槽都损坏时抛 ALL_SLOTS_CORRUPT，绝不静默', () => {
  const storage = new MemoryStorage();
  const s = new SlotStore(storage, { now: fixedNow });
  s.commit('db-1');
  s.commit('db-2');
  for (const k of ['slot:A', 'slot:B']) {
    const rec = JSON.parse(storage.getItem(k));
    rec.data = 'bad';
    storage.setItem(k, JSON.stringify(rec));
  }
  assert.throws(() => s.read(), /ALL_SLOTS_CORRUPT/);
});

test('指针写入失败时，旧指针仍指向旧快照（原子切换）', () => {
  const storage = new MemoryStorage();
  let fail = false;
  const s = new SlotStore(storage, {
    now: fixedNow,
    hooks: { beforeMetaWrite: () => { if (fail) throw new Error('CRASH_BEFORE_POINTER'); } },
  });
  s.commit('db-1');
  fail = true;
  assert.throws(() => s.commit('db-2'), /CRASH_BEFORE_POINTER/);
  fail = false;
  assert.equal(s.read().data, 'db-1', '失败后仍读到完整旧快照');
});

test('拒绝空快照', () => {
  const s = new SlotStore(new MemoryStorage(), { now: fixedNow });
  assert.throws(() => s.commit(''), /EMPTY_SNAPSHOT/);
});
