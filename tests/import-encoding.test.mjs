// 账单导入 - 编码探测：BOM 优先、UTF-8 原样、二进制/空文件拦截
import test from 'node:test';
import assert from 'node:assert/strict';
import { decodeBytes } from '../src/import/encoding.mjs';

const utf8 = (s) => new TextEncoder().encode(s);

test('UTF-8 中文按原样通过，encoding 为 utf-8', () => {
  const r = decodeBytes(utf8('交易时间,金额\n2026-11-01,32.50'));
  assert.equal(r.encoding, 'utf-8');
  assert.equal(r.text, '交易时间,金额\n2026-11-01,32.50');
});

test('UTF-8 BOM：识别为 utf-8-bom 且 text 不含 \\uFEFF', () => {
  const bytes = new Uint8Array([0xef, 0xbb, 0xbf, ...utf8('交易时间,金额')]);
  const r = decodeBytes(bytes);
  assert.equal(r.encoding, 'utf-8-bom');
  assert.equal(r.text, '交易时间,金额');
  assert.equal(r.text.startsWith('\uFEFF'), false);
});

test('含 0x00 的二进制字节抛 IMPORT_BINARY', () => {
  const bytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x00, 0x01, 0x02]);
  assert.throws(() => decodeBytes(bytes), (e) => e.code === 'IMPORT_BINARY');
});

test('空字节抛 IMPORT_EMPTY', () => {
  assert.throws(() => decodeBytes(new Uint8Array(0)), (e) => e.code === 'IMPORT_EMPTY');
});

test('UTF-16LE BOM 文本可解码，encoding 为 utf-16le', () => {
  const body = Buffer.from('交易时间,金额', 'utf16le');
  const bytes = new Uint8Array([0xff, 0xfe, ...body]);
  const r = decodeBytes(bytes);
  assert.equal(r.encoding, 'utf-16le');
  assert.equal(r.text.includes('交易时间'), true);
  assert.equal(r.text.startsWith('\uFEFF'), false);
});
