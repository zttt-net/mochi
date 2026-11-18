// 账单导入 - XLSX 读取：行号按 r="N" 落位，空行不左移
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { readXlsx } from '../src/import/xlsx-reader.mjs';

/** 极简 ZIP 写入器（仅 store 模式，无压缩/无 CRC 校验），用于构造最小 XLSX */
function zipStore(files) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const { name, data } of files) {
    const nameBuf = Buffer.from(name, 'utf8');
    const dataBuf = Buffer.from(data, 'utf8');

    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(0, 8); // method=0 store
    lh.writeUInt32LE(0, 14); // crc32 未校验
    lh.writeUInt32LE(dataBuf.length, 18);
    lh.writeUInt32LE(dataBuf.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    locals.push(lh, nameBuf, dataBuf);

    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(0, 10); // method=0 store
    ch.writeUInt32LE(0, 16);
    ch.writeUInt32LE(dataBuf.length, 20);
    ch.writeUInt32LE(dataBuf.length, 24);
    ch.writeUInt16LE(nameBuf.length, 28);
    ch.writeUInt32LE(offset, 42);
    centrals.push(ch, nameBuf);

    offset += 30 + nameBuf.length + dataBuf.length;
  }
  const localPart = Buffer.concat(locals);
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(localPart.length, 16);
  return new Uint8Array(Buffer.concat([localPart, cd, eocd]));
}

const SHEET_XML = `<?xml version="1.0" encoding="UTF-8"?>
<worksheet><sheetData>
<row r="1"><c r="A1" t="inlineStr"><is><t>表头</t></is></c></row>
<row r="4"><c r="A4" t="inlineStr"><is><t>数据A</t></is></c><c r="C4"><v>42</v></c></row>
</sheetData></worksheet>`;

test('行号按 r="N" 落位：r=1 与 r=4 之间留出空数组，不左移', async () => {
  const bytes = zipStore([{ name: 'xl/worksheets/sheet1.xml', data: SHEET_XML }]);
  const { rows } = await readXlsx(bytes);
  assert.equal(rows.length, 4);
  assert.deepEqual(rows[1], []);
  assert.deepEqual(rows[2], []);
  assert.deepEqual(rows[3], ['数据A', '', 42]);
});

test('单元格按列引用落位：B 列空缺补空串', async () => {
  const xml = `<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>a</t></is></c><c r="C1" t="inlineStr"><is><t>c</t></is></c></row></sheetData></worksheet>`;
  const { rows } = await readXlsx(zipStore([{ name: 'xl/worksheets/sheet1.xml', data: xml }]));
  assert.deepEqual(rows[0], ['a', '', 'c']);
});

test('非 ZIP 字节抛 XLSX_MAGIC', async () => {
  await assert.rejects(() => readXlsx(new Uint8Array([1, 2, 3])), (e) => e.code === 'XLSX_MAGIC');
});

test('微信 fixture：头部说明行、空行与数据行按物理行号保留', async () => {
  const bytes = new Uint8Array(readFileSync(new URL('./fixtures/wechat-synthetic.xlsx', import.meta.url)));
  const { rows } = await readXlsx(bytes);
  assert.equal(rows.length, 22);
  assert.equal(rows[0][0], '微信支付账单明细');
  assert.deepEqual(rows[8], []);
  assert.deepEqual(rows[14], []);
  assert.equal(rows[17][0], '交易时间');
  assert.equal(rows[21][5], 3); // 最后一行金额
});
