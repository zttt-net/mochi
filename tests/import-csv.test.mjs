// 账单导入 - CSV 解析：引号、转义、字段内换行、CRLF、分隔符探测
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseCsv, detectDelimiter } from '../src/import/csv.mjs';

test('引号字段内的逗号不拆分列', () => {
  const { rows } = parseCsv('摘要,金额\n"午餐,咖啡",32.50', { delimiter: ',' });
  assert.deepEqual(rows[1], ['午餐,咖啡', '32.50']);
});

test('双引号 "" 转义为一个引号', () => {
  const { rows } = parseCsv('a,b\n"他说""你好""",z', { delimiter: ',' });
  assert.deepEqual(rows[1], ['他说"你好"', 'z']);
});

test('引号字段内的换行属于同一字段', () => {
  const { rows, rowCount } = parseCsv('a,b\n"line1\nline2",z', { delimiter: ',' });
  assert.equal(rowCount, 2);
  assert.deepEqual(rows[1], ['line1\nline2', 'z']);
});

test('CRLF 行尾被正确拆分', () => {
  const { rows, rowCount } = parseCsv('a,b\r\n1,2\r\n3,4\r\n', { delimiter: ',' });
  assert.equal(rowCount, 3);
  assert.deepEqual(rows[0], ['a', 'b']);
  assert.deepEqual(rows[2], ['3', '4']);
});

test('分号分隔符可被探测', () => {
  const text = '日期;金额\n2026-11-01;32,50';
  assert.equal(detectDelimiter(text), ';');
  const { rows, delimiter } = parseCsv(text);
  assert.equal(delimiter, ';');
  assert.deepEqual(rows[1], ['2026-11-01', '32,50']);
});

test('制表符分隔符可被探测', () => {
  const text = '日期\t金额\t余额\n2026-11-01\t32.50\t100.00';
  assert.equal(detectDelimiter(text), '\t');
  const { rows, delimiter } = parseCsv(text);
  assert.equal(delimiter, '\t');
  assert.deepEqual(rows[1], ['2026-11-01', '32.50', '100.00']);
});

test('列数不齐时逐行保留原样，不抛错', () => {
  const { rows, rowCount } = parseCsv('a,b,c\n1,2\n3,4,5,6', { delimiter: ',' });
  assert.equal(rowCount, 3);
  assert.equal(rows[1].length, 2);
  assert.equal(rows[2].length, 4);
  assert.deepEqual(rows[2], ['3', '4', '5', '6']);
});

test('全空内容抛 CSV_EMPTY', () => {
  assert.throws(() => parseCsv('\n\n'), (e) => e.code === 'CSV_EMPTY');
  assert.throws(() => parseCsv('   '), (e) => e.code === 'CSV_EMPTY');
});

test('返回 rowCount 与 delimiter，尾部空行被裁掉', () => {
  const r = parseCsv('a,b\n1,2\n,\n', { delimiter: ',' });
  assert.equal(r.rowCount, 2);
  assert.equal(r.delimiter, ',');
  assert.deepEqual(r.rows, [['a', 'b'], ['1', '2']]);
});
