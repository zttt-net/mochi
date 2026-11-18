// 导入 pipeline：解码/读表 -> 定位表头 -> 列映射 -> 值归一 -> 方向/状态 -> 去重 -> 预览行
import { decodeBytes } from './encoding.mjs';
import { parseCsv } from './csv.mjs';
import { readXlsx } from './xlsx-reader.mjs';
import { PROFILES, resolveColumns } from './profiles.mjs';
import {
  parseDateCell, parseAmountToCents, mapDirection, classifyStatus, maskName, maskSerial, maskAccount,
} from './normalize.mjs';

const ERR = (code, msg) => Object.assign(new Error(`${code}: ${msg || code}`), { code });
const MAX_ROWS = 5000;

async function sha256Hex(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function isSummaryRow(cells) {
  const first = String(cells.find((c) => String(c).trim() !== '') ?? '').trim();
  return /^(合计|总计|小计|汇总|Total|打印完毕|备注[:：])/i.test(first) && !/\d{4}[-/.年]\d{1,2}/.test(first);
}

export async function previewStatement({
  bytes, filename = '', source = 'AUTO', currency, dayFirst, decimalComma = false,
  mapping = {}, existingHashes = new Set(), offsetMinutes,
}) {
  const buf = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (!buf.byteLength) throw ERR('IMPORT_EMPTY', 'empty file');

  const isXlsx = buf[0] === 0x50 && buf[1] === 0x4b;
  let rows;
  let encoding = 'xlsx';
  if (isXlsx) {
    rows = (await readXlsx(buf)).rows;
  } else {
    const d = decodeBytes(buf);
    encoding = d.encoding;
    rows = parseCsv(d.text).rows;
  }
  if (!rows.length) throw ERR('IMPORT_EMPTY', 'no rows');

  // 选 profile
  let profile = null;
  if (source && source !== 'AUTO' && PROFILES[source]) profile = PROFILES[source];
  else {
    profile = ['ALIPAY', 'WECHAT', 'BANK'].map((k) => PROFILES[k]).find((p) => p.headerIndex(rows) >= 0) || null;
  }
  if (!profile) throw ERR('IMPORT_PROFILE', 'cannot detect statement type');

  // 严格表头定位（date + 金额列）用于 AUTO 判定，能降低误判；
  // 但用户显式选了来源时，退一步用宽松定位，让下面的列校验给出更准的错误码。
  let hi = profile.headerIndex(rows);
  if (hi < 0 && typeof profile.headerIndexLoose === 'function') hi = profile.headerIndexLoose(rows);
  if (hi < 0) throw ERR('IMPORT_HEADER', 'header row not found');

  const headerRow = rows[hi];
  const cols = resolveColumns(headerRow, mapping);
  for (const need of profile.required) {
    if (!(need in cols) || cols[need] < 0) throw ERR('IMPORT_COLUMN', `required column missing: ${need}`);
  }
  if (profile.id === 'BANK' && cols.amount < 0 && cols.in < 0 && cols.out < 0) {
    throw ERR('IMPORT_COLUMN', 'required column missing: amount / debit / credit');
  }

  const cur = currency || profile.currency;
  const df = dayFirst ?? profile.dayFirst;
  const off = offsetMinutes ?? profile.offsetMinutes;

  const out = [];
  const seen = new Set();
  const ordinals = new Map();
  let prevBalance = null;
  let warningCount = 0;

  for (let i = hi + 1; i < rows.length; i += 1) {
    const row = rows[i];
    const rowNo = i + 1;
    if (!row || row.every((c) => String(c).trim() === '')) continue;
    if (isSummaryRow(row)) continue;
    if (out.length + 1 > MAX_ROWS) throw ERR('IMPORT_TOO_MANY_ROWS', `>${MAX_ROWS}`);

    const x = profile.extract(row, cols);
    const d = parseDateCell(x.dateRaw, { dayFirst: df, offsetMinutes: off });
    if (!d) {
      // 非日期行（页脚/说明/续表）不计入错误，仅当有金额时提示
      if (String(x.amountRaw ?? '').trim() !== '') {
        out.push({ rowNo, status: 'INVALID', code: 'DATE_INVALID', date: '', direction: 'UNKNOWN', amountCents: null });
      }
      continue;
    }

    let amountCents = parseAmountToCents(x.amountRaw, { decimalComma });
    if (amountCents === null) {
      const inC = parseAmountToCents(x.inRaw, { decimalComma });
      const outC = parseAmountToCents(x.outRaw, { decimalComma });
      if (inC !== null && outC !== null && inC !== 0 && outC !== 0) {
        out.push({ rowNo, status: 'INVALID', code: 'AMOUNT_AMBIGUOUS', date: d.txnDate, direction: 'UNKNOWN', amountCents: null });
        continue;
      }
      amountCents = inC ?? outC;
    }
    if (amountCents === null) {
      out.push({ rowNo, status: 'INVALID', code: 'AMOUNT_INVALID', date: d.txnDate, direction: 'UNKNOWN', amountCents: null });
      continue;
    }

    // 方向
    let dir = mapDirection(x.directionRaw);
    if (dir === 'UNKNOWN' && String(x.inRaw ?? '').trim() !== '' && !Number.isNaN(parseAmountToCents(x.inRaw, { decimalComma }))) dir = 'IN';
    if (dir === 'UNKNOWN' && String(x.outRaw ?? '').trim() !== '' && !Number.isNaN(parseAmountToCents(x.outRaw, { decimalComma }))) dir = 'OUT';
    if (dir === 'UNKNOWN' && amountCents < 0) dir = 'OUT';
    amountCents = Math.abs(amountCents);

    const bal = parseAmountToCents(x.balanceRaw, { decimalComma });
    if (dir === 'UNKNOWN' && bal !== null && prevBalance !== null) {
      if (bal > prevBalance) dir = 'IN';
      else if (bal < prevBalance) dir = 'OUT';
    }
    if (bal !== null) prevBalance = bal;

    let warning = '';
    if (bal !== null && dir !== 'UNKNOWN') {
      // 余额链校验（相对上一行）
      const prev = out.filter((r) => r.status !== 'INVALID' && r.balanceCents !== undefined).pop();
      if (prev && prev.balanceCents !== null) {
        const expect = prev.balanceCents + (dir === 'IN' ? amountCents : -amountCents);
        if (expect !== bal) { warning = 'BALANCE_MISMATCH'; warningCount += 1; }
      }
    }

    if (dir === 'UNKNOWN') {
      out.push({ rowNo, status: 'INVALID', code: 'DIRECTION_UNKNOWN', date: d.txnDate, direction: 'UNKNOWN', amountCents, balanceCents: bal, warning });
      continue;
    }

    const st = classifyStatus(x.statusRaw);
    const isRefund = st === 'REFUNDED';

    // 退款行（v3 起不再一律跳过，见 docs/M8-ANALYSIS.md §2 Q8=8A）：
    //   direction 不是「支出」→ 钱确实回到了账户，落成 REFUND（金额恒正，方向由 to_account_id 表达）
    //   direction 是「支出」  → 这是「原支出被标注为已退款」（微信「已全额退款」那种），
    //                           账单没有给出退款入账的独立凭证：当成 REFUND 会把支出整笔吞掉，
    //                           当成 EXPENSE 又会高估支出，两害相权保持跳过，并把原因写进 skipReason。
    if (isRefund && dir === 'OUT') {
      out.push({
        rowNo, status: 'SKIP', code: 'REFUND_SKIPPED', skipReason: 'OUT_DIRECTION',
        date: d.txnDate, direction: dir, amountCents, balanceCents: bal,
        descMasked: maskName(x.descRaw), partyMasked: maskName(x.partyRaw), warning,
      });
      continue;
    }

    if (st === 'VOID' || st === 'NEUTRAL' || st === 'FAILED' || st === 'PENDING') {
      out.push({
        rowNo, status: 'SKIP', code: st,
        date: d.txnDate, direction: dir, amountCents, balanceCents: bal,
        descMasked: maskName(x.descRaw), partyMasked: maskName(x.partyRaw), warning,
      });
      continue;
    }

    // 「不计收支」：支付宝把余额宝存取、内部划转这类行标成不计收支，平台自己就没算进收支。
    // 这类行以前会被当成 EXPENSE 落库（dir 不是 IN 就按支出走），直接虚增支出，
    // 与「转账不计入收支」的口径冲突，因此显式跳过。退款行不受此限（退款本身就是收支冲减）。
    if (dir === 'NEUTRAL' && !isRefund) {
      out.push({
        rowNo, status: 'SKIP', code: 'NEUTRAL_SKIPPED', skipReason: 'NEUTRAL_DIRECTION',
        date: d.txnDate, direction: dir, amountCents, balanceCents: bal,
        descMasked: maskName(x.descRaw), partyMasked: maskName(x.partyRaw), warning,
      });
      continue;
    }

    const base = `${profile.id}|${cur}|${d.txnDate}|${dir}|${amountCents}|${x.serialRaw}|${String(x.descRaw).slice(0, 40)}`;
    const n = (ordinals.get(base) ?? 0) + 1;
    ordinals.set(base, n);
    const fp = await sha256Hex(`${base}|${n}`);
    if (existingHashes.has(fp) || seen.has(fp)) {
      out.push({
        rowNo, status: 'DUP', code: 'DUPLICATE', date: d.txnDate, direction: dir, amountCents,
        balanceCents: bal, fingerprint: fp, descMasked: maskName(x.descRaw), partyMasked: maskName(x.partyRaw), warning,
      });
      continue;
    }
    seen.add(fp);

    out.push({
      rowNo, status: 'OK', code: '',
      date: d.txnDate, time: d.time, occurredAtUtc: d.occurredAtUtc, tzOffsetMinutes: d.tzOffsetMinutes,
      direction: dir, amountCents, currency: cur, balanceCents: bal,
      // 落库类型：退款单独成类，其余按方向。下游 buildCommitPlan 直接用它，不再自行推断。
      txnType: isRefund ? 'REFUND' : (dir === 'IN' ? 'INCOME' : 'EXPENSE'),
      desc: String(x.descRaw ?? '').slice(0, 200),
      descMasked: maskName(x.descRaw), partyMasked: maskName(x.partyRaw),
      serialMasked: maskSerial(x.serialRaw), serial: x.serialRaw,
      accountMasked: maskAccount(x.partyRaw),
      fingerprint: fp, warning,
    });
  }

  const summary = { total: out.length, ok: 0, dup: 0, skip: 0, invalid: 0, warnings: warningCount };
  for (const r of out) summary[r.status === 'OK' ? 'ok' : r.status === 'DUP' ? 'dup' : r.status === 'SKIP' ? 'skip' : 'invalid'] += 1;

  return {
    profile: profile.id, profileLabel: profile.label, encoding, headerIndex: hi + 1,
    header: headerRow.map((h) => String(h)),
    columns: cols, mapping, currency: cur, dayFirst: df, offsetMinutes: off,
    rows: out, summary, filename,
  };
}
