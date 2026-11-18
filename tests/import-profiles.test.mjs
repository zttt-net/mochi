// 账单导入 - 来源 profile：表头定位 + 列解析 + 自定义映射回退
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseCsv } from '../src/import/csv.mjs';
import { readXlsx } from '../src/import/xlsx-reader.mjs';
import { PROFILES, resolveColumns } from '../src/import/profiles.mjs';

const readText = (name) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');
const readBytes = (name) => new Uint8Array(readFileSync(new URL(`./fixtures/${name}`, import.meta.url)));

const alipayRows = parseCsv(readText('alipay-synthetic.csv')).rows;
const bankRows = parseCsv(readText('bank-synthetic.csv')).rows;
const wechatRows = (await readXlsx(readBytes('wechat-synthetic.xlsx'))).rows;

test('ALIPAY headerIndex 为 23（0-based），表头含「交易时间」与「收/支」', () => {
  assert.equal(PROFILES.ALIPAY.headerIndex(alipayRows), 23);
  assert.equal(alipayRows[23][0], '交易时间');
});

test('WECHAT headerIndex 为 17（0-based），表头在空白行之后', () => {
  assert.equal(PROFILES.WECHAT.headerIndex(wechatRows), 17);
  assert.equal(wechatRows[17][0], '交易时间');
});

test('BANK headerIndex 为 0（0-based），首行即表头', () => {
  assert.equal(PROFILES.BANK.headerIndex(bankRows), 0);
  assert.equal(bankRows[0][0], '交易日期');
});

test('BANK 两级表头定位：仅日期列时严格返回 -1、宽松返回该行下标', () => {
  const onlyDate = [['日期'], ['2026-11-01']];
  assert.equal(PROFILES.BANK.headerIndex(onlyDate), -1);
  assert.equal(PROFILES.BANK.headerIndexLoose(onlyDate), 0);

  // 正常表（有金额/收入/支出列）两者一致
  assert.equal(PROFILES.BANK.headerIndexLoose(bankRows), 0);
});

test('resolveColumns 默认解析出 date / amount / dir', () => {
  const a = resolveColumns(alipayRows[23]);
  assert.equal(a.date, 0);
  assert.equal(a.amount, 6);
  assert.equal(a.dir, 5);

  const w = resolveColumns(wechatRows[17]);
  assert.equal(w.date, 0);
  assert.equal(w.amount, 5);
  assert.equal(w.dir, 4);

  // 银行表没有「收/支」列，方向靠收入/支出两列推断
  const b = resolveColumns(bankRows[0]);
  assert.equal(b.date, 0);
  assert.equal(b.amount, -1);
  assert.equal(b.dir, -1);
  assert.equal(b.in, 3);
  assert.equal(b.out, 4);
});

test('自定义 mapping {amount:"支出"} 时 cols.amount 指向「支出」列', () => {
  const b = resolveColumns(bankRows[0], { amount: '支出' });
  assert.equal(b.amount, 4);
  assert.equal(bankRows[0][b.amount], '支出');
});

test('mapping 给不存在的列名时回退到别名识别', () => {
  const a = resolveColumns(alipayRows[23], { amount: '不存在的列' });
  assert.equal(a.amount, 6);
  assert.equal(alipayRows[23][a.amount], '金额');
});
