import { DEFAULT_TZ, offsetMinutesFor } from '../domain/time.mjs';
// 值归一：日期→UTC/本地日历日；金额→整数分；方向→IN/OUT/NEUTRAL；状态→枚举。
const pad = (n, w = 2) => String(n).padStart(w, '0');

export function normHeader(s) {
  return String(s ?? '')
    .replace(/[\s\u00A0\u202F]/g, '')
    .replace(/[（）]/g, (c) => (c === '（' ? '(' : ')'))
    .replace(/[／]/g, '/')
    .toLowerCase();
}

export function maskName(s) {
  const t = String(s ?? '').trim();
  if (!t || t === '/') return '';
  if (t.length <= 2) return `${t[0]}*`;
  return `${t[0]}${'*'.repeat(Math.min(3, t.length - 1))}`;
}

export function maskAccount(s) {
  const t = String(s ?? '').trim();
  if (!t || t === '/') return '';
  const tail = t.replace(/\s/g, '').slice(-4);
  return `****${tail}`;
}

export function maskSerial(s) {
  const t = String(s ?? '').trim();
  if (!t) return '';
  return t.length <= 6 ? `${t.slice(0, 2)}***` : `${t.slice(0, 4)}***${t.slice(-3)}`;
}

/** 金额 -> 整数分；无法解析返回 null（由调用方给错误码） */
export function parseAmountToCents(value, { decimalComma = false } = {}) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null;
    return Math.round(value * 100);
  }
  let s = String(value).trim();
  if (!s) return null;
  let neg = false;
  if (/^\(.*\)$/.test(s)) { neg = true; s = s.slice(1, -1); }
  if (/-$/.test(s)) { neg = true; s = s.replace(/-$/, ''); }
  s = s.replace(/[^\d.,+\-]/g, '');
  if (s.startsWith('-')) { neg = true; s = s.slice(1); }
  s = s.replace(/\+/g, '');
  if (!s) return null;

  if (decimalComma) s = s.replace(/\./g, '').replace(/,/g, '.');
  else s = s.replace(/,/g, '');

  const parts = s.split('.');
  if (parts.length > 2) return null;
  const [ip, fp = ''] = parts;
  if (!/^\d*$/.test(ip) || !/^\d*$/.test(fp)) return null;
  if (fp.length > 2) return null;
  const cents = Number(ip || 0) * 100 + Number((fp + '00').slice(0, 2));
  if (!Number.isSafeInteger(cents)) return null;
  return neg ? -cents : cents;
}

function buildDate(y, mo, d, h, mi, sec, offsetMinutes) {
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59 || sec > 59) return null;
  const utcMs = Date.UTC(y, mo - 1, d, h, mi, sec);
  if (!Number.isFinite(utcMs)) return null;
  const check = new Date(utcMs);
  if (check.getUTCMonth() !== mo - 1 || check.getUTCDate() !== d) return null;
  return {
    txnDate: `${y}-${pad(mo)}-${pad(d)}`,
    time: `${pad(h)}:${pad(mi)}:${pad(sec)}`,
    occurredAtUtc: new Date(utcMs - offsetMinutes * 60000).toISOString(),
    tzOffsetMinutes: offsetMinutes,
  };
}

/** 日期单元格 -> {txnDate,time,occurredAtUtc}；无法解析返回 null */
export function parseDateCell(value, { dayFirst = false, offsetMinutes = offsetMinutesFor(new Date(), DEFAULT_TZ) } = {}) {
  if (value === null || value === undefined || value === '') return null;

  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return null;
    return buildDate(value.getUTCFullYear(), value.getUTCMonth() + 1, value.getUTCDate(),
      value.getUTCHours(), value.getUTCMinutes(), value.getUTCSeconds(), offsetMinutes);
  }

  if (typeof value === 'number') {
    // Excel 1900 日期序列（20000~80000 天 ≈ 1954–2119）
    if (value > 20000 && value < 80000) {
      const ms = Date.UTC(1899, 11, 30) + Math.round(value * 86400000);
      const d = new Date(ms);
      return buildDate(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate(),
        d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds(), offsetMinutes);
    }
    return null;
  }

  let s = String(value).trim()
    .replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xFEE0))
    .replace(/[（(][^）)]*[）)]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!s) return null;

  let m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?/.exec(s);
  if (!m && dayFirst) {
    m = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?/.exec(s);
    if (m) {
      const [, dd, mm, yy, hh = '0', mi = '0', ss = '0'] = m;
      let y = Number(yy);
      if (y < 100) y += y < 80 ? 2000 : 1900;
      if (y >= 2400) y -= 543; // 佛历
      return buildDate(y, Number(mm), Number(dd), Number(hh), Number(mi), Number(ss), offsetMinutes);
    }
  }
  if (m) {
    let y = Number(m[1]);
    if (y >= 2400) y -= 543;
    return buildDate(y, Number(m[2]), Number(m[3]), Number(m[4] || 0), Number(m[5] || 0), Number(m[6] || 0), offsetMinutes);
  }

  m = /^(\d{4})年(\d{1,2})月(\d{1,2})日(?:\s*(\d{1,2}):(\d{2})(?::(\d{2}))?)?/.exec(s);
  if (m) {
    let y = Number(m[1]);
    if (y >= 2400) y -= 543;
    return buildDate(y, Number(m[2]), Number(m[3]), Number(m[4] || 0), Number(m[5] || 0), Number(m[6] || 0), offsetMinutes);
  }

  m = /^(\d{4})(\d{2})(\d{2})$/.exec(s);
  if (m) return buildDate(Number(m[1]), Number(m[2]), Number(m[3]), 0, 0, 0, offsetMinutes);

  return null;
}

export function mapDirection(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return 'UNKNOWN';
  if (/不计收支|中性|neutral|transfer|内部划转/i.test(s)) return 'NEUTRAL';
  if (/^(收入|收|入|贷方?|Cr|CR|credit|deposit|inflow|in)$/i.test(s)) return 'IN';
  if (/^(支出|支|出|借方?|Dr|DR|debit|withdrawal|outflow|out)$/i.test(s)) return 'OUT';
  if (/借.*dr|dr.*借/i.test(s)) return 'OUT';
  if (/贷.*cr|cr.*贷/i.test(s)) return 'IN';
  return 'UNKNOWN';
}

export function classifyStatus(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return 'UNKNOWN';
  if (/退款|refund/i.test(s)) return 'REFUNDED';
  if (/关闭|撤销|作废|void|cancel/i.test(s)) return 'VOID';
  if (/失败|fail|error/i.test(s)) return 'FAILED';
  if (/处理中|待|pending|processing/i.test(s)) return 'PENDING';
  if (/成功|已转账|已存入|已收钱|settled|completed|success|paid/i.test(s)) return 'SETTLED';
  return 'UNKNOWN';
}

/** 简单总额校验：期初 + 贷 − 借 = 期末 */
export function balanceChainOk(rows) {
  let prev = null;
  for (const r of rows) {
    if (r.balanceCents === null || r.balanceCents === undefined) continue;
    if (prev !== null) {
      const delta = r.direction === 'IN' ? r.amountCents : r.direction === 'OUT' ? -r.amountCents : 0;
      if (prev + delta !== r.balanceCents) return false;
    }
    prev = r.balanceCents;
  }
  return true;
}
