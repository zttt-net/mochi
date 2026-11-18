// 账单导入 - pipeline 端到端：支付宝/微信/银行 fixture、去重、错误码
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { previewStatement } from '../src/import/pipeline.mjs';
import { balanceChainOk } from '../src/import/normalize.mjs';

const bytesOf = (name) => new Uint8Array(readFileSync(new URL(`./fixtures/${name}`, import.meta.url)));

test('支付宝 CSV：表头在第 24 行（1-based），5 行中 4 OK / 1 SKIP（v3 起退款落 REFUND）', async () => {
  const r = await previewStatement({ bytes: bytesOf('alipay-synthetic.csv'), filename: 'alipay-synthetic.csv', source: 'ALIPAY' });
  assert.equal(r.profile, 'ALIPAY');
  assert.equal(r.encoding, 'utf-8');
  assert.equal(r.headerIndex, 24);
  assert.deepEqual(
    { total: r.summary.total, ok: r.summary.ok, skip: r.summary.skip, dup: r.summary.dup, invalid: r.summary.invalid },
    { total: 5, ok: 4, skip: 1, dup: 0, invalid: 0 },
  );

  // 唯一跳过的行是「交易关闭」
  const codes = r.rows.filter((x) => x.status === 'SKIP').map((x) => x.code);
  assert.deepEqual(codes, ['VOID']);

  const ok = r.rows.filter((x) => x.status === 'OK');
  assert.deepEqual(ok.map((x) => x.direction), ['OUT', 'IN', 'NEUTRAL', 'OUT']);
  assert.deepEqual(ok.map((x) => x.amountCents), [3250, 10000, 3250, 400]);
  // 支付宝的「退款成功 / 不计收支」行落成 REFUND，而不是当成支出或跳过
  assert.deepEqual(ok.map((x) => x.txnType), ['EXPENSE', 'INCOME', 'REFUND', 'EXPENSE']);
  assert.equal(ok[0].date, '2026-11-02');
  assert.equal(ok[0].occurredAtUtc, '2026-11-02T04:30:00.000Z');
  assert.equal(ok[0].currency, 'CNY');
  assert.equal(ok[0].fingerprint.length, 64);
});

test('微信 XLSX：encoding 为 xlsx，4 行中 3 OK / 1 SKIP（方向为支出的退款行仍跳过）', async () => {
  const r = await previewStatement({ bytes: bytesOf('wechat-synthetic.xlsx'), filename: 'wechat-synthetic.xlsx', source: 'WECHAT' });
  assert.equal(r.profile, 'WECHAT');
  assert.equal(r.encoding, 'xlsx');
  assert.deepEqual(
    { total: r.summary.total, ok: r.summary.ok, skip: r.summary.skip },
    { total: 4, ok: 3, skip: 1 },
  );
  const skipped = r.rows.filter((x) => x.status === 'SKIP');
  assert.equal(skipped[0].code, 'REFUND_SKIPPED');
  assert.equal(skipped[0].skipReason, 'OUT_DIRECTION');
  assert.deepEqual(r.rows.filter((x) => x.status === 'OK').map((x) => x.amountCents), [3250, 10000, 300]);
});

test('银行 CSV：3 行全 OK，方向 IN/OUT/OUT，余额链连续且无 warning', async () => {
  const r = await previewStatement({ bytes: bytesOf('bank-synthetic.csv'), filename: 'bank-synthetic.csv', source: 'BANK' });
  assert.equal(r.profile, 'BANK');
  assert.equal(r.headerIndex, 1);
  assert.deepEqual(
    { total: r.summary.total, ok: r.summary.ok, skip: r.summary.skip, invalid: r.summary.invalid },
    { total: 3, ok: 3, skip: 0, invalid: 0 },
  );
  const ok = r.rows.filter((x) => x.status === 'OK');
  assert.deepEqual(ok.map((x) => x.direction), ['IN', 'OUT', 'OUT']);
  assert.deepEqual(ok.map((x) => x.amountCents), [1200000, 3250, 100000]);
  assert.deepEqual(ok.map((x) => x.balanceCents), [1200000, 1196750, 1096750]);
  assert.equal(r.summary.warnings, 0);
  assert.equal(balanceChainOk(ok), true);
});

test('去重：把首轮 OK 行 fingerprint 作为 existingHashes 再跑，全部变 DUP', async () => {
  const opts = { bytes: bytesOf('alipay-synthetic.csv'), source: 'ALIPAY' };
  const first = await previewStatement(opts);
  const okRows = first.rows.filter((r) => r.status === 'OK');
  assert.equal(okRows.length, 4);

  const existingHashes = new Set(okRows.map((r) => r.fingerprint));
  const second = await previewStatement({ ...opts, existingHashes });
  assert.deepEqual(
    { total: second.summary.total, ok: second.summary.ok, dup: second.summary.dup, skip: second.summary.skip },
    { total: 5, ok: 0, dup: 4, skip: 1 },
  );
  for (const row of second.rows.filter((r) => r.status === 'DUP')) {
    assert.equal(row.code, 'DUPLICATE');
    assert.equal(existingHashes.has(row.fingerprint), true);
  }
  // SKIP 行不参与去重
  assert.deepEqual(second.rows.filter((r) => r.status === 'SKIP').map((r) => r.code), ['VOID']);
});

test('source=ALIPAY 喂银行 CSV 抛 IMPORT_HEADER', async () => {
  await assert.rejects(
    () => previewStatement({ bytes: bytesOf('bank-synthetic.csv'), source: 'ALIPAY' }),
    (e) => e.code === 'IMPORT_HEADER',
  );
});

test('source=BANK 喂只有「日期」一列的内容抛 IMPORT_COLUMN（宽松定位后进入列校验）', async () => {
  const bytes = new TextEncoder().encode('日期\n2026-11-01');
  await assert.rejects(
    () => previewStatement({ bytes, source: 'BANK' }),
    (e) => e.code === 'IMPORT_COLUMN',
  );
});

test('两级表头定位：同一份「仅日期列」内容，AUTO 抛 IMPORT_PROFILE 而显式 BANK 抛 IMPORT_COLUMN', async () => {
  const bytes = new TextEncoder().encode('日期,备注\n2026-11-01,午餐');

  // AUTO 只用严格 headerIndex（date + 金额列），三个 profile 均为 -1 → 认不出来源
  await assert.rejects(
    () => previewStatement({ bytes, source: 'AUTO' }),
    (e) => e.code === 'IMPORT_PROFILE',
  );
  // 显式指定来源时退到宽松 headerIndexLoose（只看日期列），把错误收敛到「缺金额列」
  await assert.rejects(
    () => previewStatement({ bytes, source: 'BANK' }),
    (e) => e.code === 'IMPORT_COLUMN',
  );
  // 未传 source 等价于 AUTO
  await assert.rejects(
    () => previewStatement({ bytes }),
    (e) => e.code === 'IMPORT_PROFILE',
  );
});

test('回归：宽松定位不影响银行 fixture 的严格命中（仍 3 行全 OK）', async () => {
  const r = await previewStatement({ bytes: bytesOf('bank-synthetic.csv'), filename: 'bank-synthetic.csv', source: 'BANK' });
  assert.equal(r.headerIndex, 1);
  assert.deepEqual(r.rows.map((x) => x.status), ['OK', 'OK', 'OK']);
  assert.deepEqual(
    { total: r.summary.total, ok: r.summary.ok, dup: r.summary.dup, invalid: r.summary.invalid },
    { total: 3, ok: 3, dup: 0, invalid: 0 },
  );
});

test('缺必需列（支付宝表无金额列）抛 IMPORT_COLUMN', async () => {
  const bytes = new TextEncoder().encode('交易时间,收/支,备注\n2026-11-01,支出,午餐');
  await assert.rejects(
    () => previewStatement({ bytes, source: 'ALIPAY' }),
    (e) => e.code === 'IMPORT_COLUMN',
  );
});

test('空字节抛 IMPORT_EMPTY', async () => {
  await assert.rejects(
    () => previewStatement({ bytes: new Uint8Array(0), source: 'ALIPAY' }),
    (e) => e.code === 'IMPORT_EMPTY',
  );
});
