import test from 'node:test';
import assert from 'node:assert/strict';
import { parseYuanToCents, addCents, sumCents, formatCents, MAX_CENTS } from '../src/domain/money.mjs';

test('解析元到整数分：基本与边界', () => {
  assert.equal(parseYuanToCents('0.01'), 1);
  assert.equal(parseYuanToCents('1'), 100);
  assert.equal(parseYuanToCents('12.34'), 1234);
  assert.equal(parseYuanToCents('1,234.56'), 123456);
  assert.equal(parseYuanToCents('¥1,234.56'), 123456);
  assert.equal(parseYuanToCents(' 88.8 '), 8880);
  assert.equal(parseYuanToCents('0'), 0);
});

test('拒绝非法输入，不静默舍入', () => {
  assert.throws(() => parseYuanToCents(''), /AMOUNT_EMPTY/);
  assert.throws(() => parseYuanToCents('abc'), /AMOUNT_INVALID/);
  assert.throws(() => parseYuanToCents('1e3'), /AMOUNT_INVALID/);
  assert.throws(() => parseYuanToCents('0.005'), /AMOUNT_TOO_MANY_DECIMALS/);
  assert.throws(() => parseYuanToCents('-1'), /AMOUNT_NEGATIVE/);
  assert.throws(() => parseYuanToCents('100000000000000'), /AMOUNT_INVALID|AMOUNT_TOO_LARGE/);
});

test('负数仅在显式允许时通过', () => {
  assert.equal(parseYuanToCents('-12.34', { allowNegative: true }), -1234);
});

test('金额上限为 MAX_CENTS', () => {
  assert.ok(MAX_CENTS === 10 ** 13);
  assert.equal(parseYuanToCents('100000000000'), MAX_CENTS);
  assert.throws(() => parseYuanToCents('100000000001'), /AMOUNT_TOO_LARGE/);
});

test('整数分相加/求和拒绝浮点', () => {
  assert.equal(addCents(1, 2, 3), 6);
  assert.equal(sumCents([1234, 5678]), 6912);
  assert.throws(() => addCents(1.5), /CENTS_NOT_INTEGER/);
});

test('格式化不改变数值精度', () => {
  assert.equal(formatCents(123456), '¥1,234.56');
  assert.equal(formatCents(1), '¥0.01');
  assert.equal(formatCents(-3250), '-¥32.50');
  assert.equal(formatCents(1200, { dp: 0, symbol: '¥' }), '¥12');
  assert.equal(formatCents(123456789, { locale: 'en-US', symbol: 'CN¥' }), 'CN¥1,234,567.89');
});
