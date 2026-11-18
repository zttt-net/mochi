import test from 'node:test';
import assert from 'node:assert/strict';
import { toUtcIso, parseUtcIso, offsetMinutesFor, localDateKey, monthKey, timeFields } from '../src/domain/time.mjs';

test('UTC ISO 序列化与解析', () => {
  const d = new Date('2026-11-14T09:00:00.000Z');
  assert.equal(toUtcIso(d), '2026-11-14T09:00:00.000Z');
  assert.equal(parseUtcIso('2026-11-14T09:00:00.000Z').getTime(), d.getTime());
  assert.throws(() => parseUtcIso('not-a-date'), /INVALID_UTC_ISO/);
  assert.throws(() => toUtcIso(new Date('x')), /INVALID_DATE/);
});

test('时区偏移：上海 +480，UTC 0', () => {
  const d = new Date('2026-11-14T09:00:00.000Z');
  assert.equal(offsetMinutesFor(d, 'Asia/Shanghai'), 480);
  assert.equal(offsetMinutesFor(d, 'UTC'), 0);
});

test('本地日历日跨日正确（16:30Z 在上海为次日）', () => {
  assert.equal(localDateKey(new Date('2026-11-14T09:00:00.000Z'), 'Asia/Shanghai'), '2026-11-14');
  assert.equal(localDateKey(new Date('2026-11-14T16:30:00.000Z'), 'Asia/Shanghai'), '2026-11-15');
  assert.equal(localDateKey(new Date('2026-11-14T16:30:00.000Z'), 'UTC'), '2026-11-14');
});

test('月份键用于按月筛选', () => {
  assert.equal(monthKey('2026-11-14'), '2026-11');
  assert.throws(() => monthKey('2026/11/14'), /INVALID_DATE_KEY/);
});

test('timeFields 同时给出 UTC 与本地日历日', () => {
  const f = timeFields(new Date('2026-11-14T16:30:00.000Z'), 'Asia/Shanghai');
  assert.equal(f.occurred_at_utc, '2026-11-14T16:30:00.000Z');
  assert.equal(f.txn_date, '2026-11-15');
  assert.equal(f.tz_id, 'Asia/Shanghai');
  assert.equal(f.tz_offset_minutes, 480);
});
