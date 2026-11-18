// 账单导入 - 值归一：金额→分、日期→UTC、方向/状态枚举、脱敏、余额链
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseAmountToCents, parseDateCell, mapDirection, classifyStatus,
  maskName, maskSerial, normHeader, balanceChainOk,
} from '../src/import/normalize.mjs';

for (const [input, expected] of [
  ['1,234.56', 123456],
  ['(32.50)', -3250],
  ['32.50-', -3250],
  ['¥32.50', 3250],
  ['abc', null],
  ['1.234', null], // 三位小数拒绝，避免把千分位误当小数
]) {
  test(`金额解析 ${JSON.stringify(input)} -> ${expected}`, () => {
    assert.equal(parseAmountToCents(input), expected);
  });
}

test('decimalComma 模式：1.234,56 -> 123456', () => {
  assert.equal(parseAmountToCents('1.234,56', { decimalComma: true }), 123456);
});

test('金额解析：空值与数字输入', () => {
  assert.equal(parseAmountToCents(''), null);
  assert.equal(parseAmountToCents(null), null);
  assert.equal(parseAmountToCents(32.5), 3250);
  assert.equal(parseAmountToCents(-32.5), -3250);
});

for (const [input, txnDate, time] of [
  ['2026-11-01', '2026-11-01', '00:00:00'],
  ['2026/11/01 12:30:00', '2026-11-01', '12:30:00'],
  ['20261101', '2026-11-01', '00:00:00'],
]) {
  test(`日期解析 ${JSON.stringify(input)} -> ${txnDate}`, () => {
    const r = parseDateCell(input);
    assert.equal(r.txnDate, txnDate);
    assert.equal(r.time, time);
  });
}

test('Excel 1900 日期序列 46328 -> 2026-11-02', () => {
  assert.equal(parseDateCell(46328).txnDate, '2026-11-02');
});

test('佛历 2569-11-02 -> 2026-11-02', () => {
  assert.equal(parseDateCell('2569-11-02').txnDate, '2026-11-02');
});

test('dayFirst 下 02/11/2026 与 02/11/26 均解析为 2026-11-02', () => {
  assert.equal(parseDateCell('02/11/2026', { dayFirst: true }).txnDate, '2026-11-02');
  assert.equal(parseDateCell('02/11/26', { dayFirst: true }).txnDate, '2026-11-02');
});

test('非法日期 2026-13-40 返回 null', () => {
  assert.equal(parseDateCell('2026-13-40'), null);
});

test('offsetMinutes=480 时本地 2026-11-01 08:00 -> 2026-11-01T00:00:00.000Z', () => {
  const r = parseDateCell('2026-11-01 08:00', { offsetMinutes: 480 });
  assert.equal(r.occurredAtUtc, '2026-11-01T00:00:00.000Z');
  assert.equal(r.tzOffsetMinutes, 480);
});

for (const [input, expected] of [
  ['收入', 'IN'],
  ['支出', 'OUT'],
  ['不计收支', 'NEUTRAL'],
  ['借', 'OUT'],
  ['贷', 'IN'],
  ['Cr', 'IN'],
  ['DR', 'OUT'],
  ['credit', 'IN'],
  ['debit', 'OUT'],
  ['', 'UNKNOWN'],
]) {
  test(`mapDirection(${JSON.stringify(input)}) -> ${expected}`, () => {
    assert.equal(mapDirection(input), expected);
  });
}

for (const [input, expected] of [
  ['退款', 'REFUNDED'],
  ['已关闭', 'VOID'],
  ['失败', 'FAILED'],
  ['处理中', 'PENDING'],
  ['成功', 'SETTLED'],
  ['', 'UNKNOWN'],
]) {
  test(`classifyStatus(${JSON.stringify(input)}) -> ${expected}`, () => {
    assert.equal(classifyStatus(input), expected);
  });
}

test('脱敏：姓名首字保留、流水号保留首尾', () => {
  assert.equal(maskName('张三'), '张*');
  assert.equal(maskName('某餐厅'), '某**');
  assert.equal(maskName('/'), '');
  assert.equal(maskSerial('45000000000000000000000001'), '4500***001');
  assert.equal(maskSerial('S001'), 'S0***');
});

test('normHeader 去掉空白、统一全角括号与斜杠并小写', () => {
  assert.equal(normHeader(' 金额 （元）／含税 '), '金额(元)/含税');
});

test('balanceChainOk：期初+贷-借=期末 时连续', () => {
  const rows = [
    { direction: 'IN', amountCents: 1200000, balanceCents: 1200000 },
    { direction: 'OUT', amountCents: 3250, balanceCents: 1196750 },
    { direction: 'OUT', amountCents: 100000, balanceCents: 1096750 },
  ];
  assert.equal(balanceChainOk(rows), true);
  assert.equal(balanceChainOk([...rows.slice(0, 2), { ...rows[2], balanceCents: 1 }]), false);
});
