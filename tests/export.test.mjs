// M5 导出：写入器与整形的单元测试。
// XLSX 用「写出来再读回来」做往返断言——读的是导入侧同一套自研读取器，
// 所以这条测试同时约束了两端：写出的 OOXML/ZIP 结构不合法，或读取器退化，都会红。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { toCsv } from '../src/export/csv-writer.mjs';
import { toXlsx, crc32, colName } from '../src/export/xlsx-writer.mjs';
import { ledgerTable, LEDGER_COLUMNS } from '../src/export/ledger-rows.mjs';
import { buildExportBatchPlan, makeExportBatchNo } from '../src/db/export-plan.mjs';
import { applyPlan } from '../src/db/import-plan.mjs';
import { readXlsx } from '../src/import/xlsx-reader.mjs';
import { SCHEMA_SQL } from '../src/db/schema-sql.mjs';

const require = createRequire(import.meta.url);
const initSqlJs = require('sql.js');
const SQL = await initSqlJs({ locateFile: (f) => join('node_modules/sql.js/dist', f) });

const decoder = new TextDecoder('utf-8');
const csvText = (bytes) => decoder.decode(bytes).replace(/^\uFEFF/, '');

const HEADERS = ['日期', '类型', '金额', '币种', '转出账户', '转入账户', '分类', '备注', '对方', '导入批次'];
const TYPES = { EXPENSE: '支出', INCOME: '收入', TRANSFER: '转账' };
const recs = [
  { txn_date: '2026-11-01', type: 'INCOME', amount_cents: 1200000, currency_code: 'CNY', from_name: null, to_name: '招商银行', cat_name: '工资', note: '月薪', payee: '某公司', import_batch_id: 'B1' },
  { txn_date: '2026-11-02', type: 'EXPENSE', amount_cents: 3250, currency_code: 'CNY', from_name: '现金', to_name: null, cat_name: '餐饮', note: '公司楼下, 含"引号"', payee: '', import_batch_id: '' },
  { txn_date: '2026-11-03', type: 'TRANSFER', amount_cents: 50000, currency_code: 'CNY', from_name: '招商银行', to_name: '现金', cat_name: null, note: '取现', payee: '', import_batch_id: '' },
];

test('colName 生成 Excel 列号', () => {
  assert.deepEqual([0, 1, 25, 26, 27, 51, 52].map(colName), ['A', 'B', 'Z', 'AA', 'AB', 'AZ', 'BA']);
});

test('crc32 与已知值一致', () => {
  // "123456789" 的 CRC-32 标准校验值
  assert.equal(crc32(new TextEncoder().encode('123456789')), 0xcbf43926);
  assert.equal(crc32(new Uint8Array(0)), 0);
});

test('ledgerTable 输出 10 列，金额为两位小数语义，转账两侧账户都在', () => {
  const t = ledgerTable(recs, { headers: HEADERS, typeLabels: TYPES });
  assert.equal(LEDGER_COLUMNS, 10);
  assert.equal(t.headers.length, LEDGER_COLUMNS);
  assert.equal(t.rows.length, 3);
  assert.deepEqual(t.rows[0], ['2026-11-01', '收入', 12000, 'CNY', '', '招商银行', '工资', '月薪', '某公司', 'B1']);
  assert.deepEqual(t.rows[2].slice(4, 7), ['招商银行', '现金', '']);
  assert.deepEqual(t.moneyCols, [2]);
});

test('CSV：BOM、CRLF、金额两位小数、含逗号/引号的字段被正确包裹', () => {
  const t = ledgerTable(recs, { headers: HEADERS, typeLabels: TYPES });
  const bytes = toCsv(t);
  assert.deepEqual([...bytes.slice(0, 3)], [0xef, 0xbb, 0xbf], '必须有 UTF-8 BOM（Excel 双击不乱码）');
  const text = csvText(bytes);
  const lines = text.split('\r\n');
  assert.equal(lines[0], HEADERS.join(','));
  assert.ok(text.includes('12000.00'), `金额未按两位小数输出：${text}`);
  assert.ok(text.includes('"公司楼下, 含""引号"""'), `引号未正确转义：${text}`);
  assert.ok(lines.length >= 4);
});

test('CSV：公式注入被中和（=、+、-、@ 开头加单引号）', () => {
  const risky = [{ txn_date: '2026-11-01', type: 'EXPENSE', amount_cents: 100, currency_code: 'CNY', from_name: 'a', to_name: null, cat_name: '', note: '=cmd|\' /c calc\'!A1', payee: '@SUM(1)', import_batch_id: '' }];
  const t = ledgerTable(risky, { headers: HEADERS, typeLabels: TYPES });
  const text = csvText(toCsv(t));
  assert.ok(text.includes("'=cmd"), `公式未被中和：${text}`);
  assert.ok(text.includes("'@SUM(1)"), `@ 未被中和：${text}`);
  // 数字列不能被加上单引号（否则金额变成文本）
  assert.ok(/,\d+\.\d{2},/.test(text), `金额列被污染：${text}`);
});

test('CSV：excelSafe=false 时保留原样（供程序消费）', () => {
  const risky = [{ txn_date: '2026-11-01', type: 'EXPENSE', amount_cents: 100, currency_code: 'CNY', from_name: '', to_name: null, cat_name: '', note: '=1+1', payee: '', import_batch_id: '' }];
  const t = ledgerTable(risky, { headers: HEADERS, typeLabels: TYPES });
  assert.ok(csvText(toCsv(t, { excelSafe: false })).includes('=1+1'));
});

test('XLSX 往返：写出的文件能被自研读取器读回同样的表', async () => {
  const t = ledgerTable(recs, { headers: HEADERS, typeLabels: TYPES });
  const bytes = toXlsx({ ...t, sheetName: '账单 2026-11' });
  assert.deepEqual([...bytes.slice(0, 2)], [0x50, 0x4b], '必须是 ZIP 魔数 PK');

  const back = await readXlsx(bytes);
  assert.equal(back.sheetName, '账单 2026-11');
  assert.equal(back.rows.length, 4);              // 表头 + 3 行
  assert.deepEqual(back.rows[0], HEADERS);        // 中文表头原样
  // 尾随空单元格不写出（XLSX 常规做法），读回来要按列数补齐再比整行
  const pad = (r) => Array.from({ length: LEDGER_COLUMNS }, (_, i) => r[i] ?? '');
  assert.deepEqual(pad(back.rows[1]), ['2026-11-01', '收入', 12000, 'CNY', '', '招商银行', '工资', '月薪', '某公司', 'B1']);
  assert.deepEqual(pad(back.rows[2]), ['2026-11-02', '支出', 32.5, 'CNY', '现金', '', '餐饮', '公司楼下, 含"引号"', '', '']);
  assert.deepEqual(pad(back.rows[3]), ['2026-11-03', '转账', 500, 'CNY', '招商银行', '现金', '', '取现', '', '']);
});

test('XLSX：特殊字符与控制字符不破坏 XML', async () => {
  const t = {
    headers: ['a&b', '<tag>'],
    rows: [['x < y & z > 1', 'tab\there'], ['emoji 🧾', ' quote " ']],
    moneyCols: [],
  };
  const back = await readXlsx(toXlsx(t));
  assert.deepEqual(back.rows[0], ['a&b', '<tag>']);
  assert.deepEqual(back.rows[1], ['x < y & z > 1', 'tab\there']);
  assert.equal(back.rows[2][0], 'emoji 🧾');
});

test('XLSX：工作表名非法字符被替换且截断 31 字符', async () => {
  const long = '很长的名字'.repeat(10);
  const back = await readXlsx(toXlsx({ headers: ['h'], rows: [['v']], sheetName: `A/B:C*D?${long}` }));
  assert.ok(back.sheetName.length <= 31, back.sheetName);
  assert.ok(!/[:\\/?*[\]]/.test(back.sheetName), back.sheetName);
});

test('makeExportBatchNo 格式与可复现性', () => {
  const n = makeExportBatchNo(new Date('2026-11-14T12:34:56.789Z'), () => 0.5);
  assert.match(n, /^EXP-\d{14}-[0-9a-f]{4}$/);
  assert.equal(n, makeExportBatchNo(new Date('2026-11-14T12:34:56.789Z'), () => 0.5));
});

test('buildExportBatchPlan 拒绝非法格式与负数行数', () => {
  const base = { batchNo: 'E1', scope: {}, rowCount: 1, now: '2026-11-14T00:00:00.000Z', id: () => 'id-1' };
  assert.throws(() => buildExportBatchPlan({ ...base, format: 'PDF' }), (e) => e.code === 'EXPORT_FORMAT');
  assert.throws(() => buildExportBatchPlan({ ...base, format: 'CSV', rowCount: -1 }), (e) => e.code === 'EXPORT_INPUT');
  assert.throws(() => buildExportBatchPlan({ ...base, format: 'CSV', rowCount: 1.5 }), (e) => e.code === 'EXPORT_INPUT');
});

test('导出批次写入 export_batch（真实 SQLite）', async () => {
  const db = new SQL.Database();
  db.exec(SCHEMA_SQL['src/db/schema/v1.sql']);
  db.exec(SCHEMA_SQL['src/db/schema/v2.sql']);
  const plan = buildExportBatchPlan({
    batchNo: 'EXP-1', format: 'XLSX',
    scope: { month: '2026-11', accountId: 'acc-1', includeDeleted: false },
    rowCount: 3, now: '2026-11-14T00:00:00.000Z', id: () => 'id-1',
  });
  await applyPlan({ run: (s, p = []) => db.run(s, p), scalar: () => 0 }, plan);

  const st = db.prepare('SELECT * FROM export_batch');
  st.step();
  const row = st.getAsObject();
  st.free();
  assert.equal(row.batch_no, 'EXP-1');
  assert.equal(row.format, 'XLSX');
  assert.equal(Number(row.row_count), 3);
  assert.equal(JSON.parse(row.scope_json).month, '2026-11');
  db.close();
});
