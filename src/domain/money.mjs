// 金额：整数分（缩放因子恒 100）。禁止浮点参与计算。
export const SCALE = 100;
export const MAX_CENTS = 10 ** 13; // 1000 亿元，防溢出/误输入

const MONEY_RE = /^-?\d{1,12}(?:,\d{3})*(?:\.\d+)?$/;

/**
 * 把用户输入的「元」解析为整数分。
 * 允许：1234 / 1,234.56 / ¥1,234.56 / 空格；拒绝：超过 2 位小数、科学计数、空值、非数字。
 * 舍入：四舍五入（ROUND_HALF_UP），仅在 2 位小数内，不产生隐性舍入。
 */
export function parseYuanToCents(input, { allowNegative = false } = {}) {
  if (input === null || input === undefined) throw new Error('AMOUNT_EMPTY');
  let s = String(input).trim().replace(/[¥￥\s]/g, '');
  if (s === '') throw new Error('AMOUNT_EMPTY');
  if (/[eE]/.test(s)) throw new Error('AMOUNT_INVALID');
  if (!MONEY_RE.test(s)) throw new Error('AMOUNT_INVALID');

  const neg = s.startsWith('-');
  if (neg) s = s.slice(1);
  s = s.replace(/,/g, '');

  const [intPart, fracPart = ''] = s.split('.');
  if (fracPart.length > 2) throw new Error('AMOUNT_TOO_MANY_DECIMALS');

  const cents = Number(intPart) * SCALE + Number((fracPart + '00').slice(0, 2));
  if (!Number.isSafeInteger(cents)) throw new Error('AMOUNT_INVALID');
  if (cents > MAX_CENTS) throw new Error('AMOUNT_TOO_LARGE');
  if (!allowNegative && neg && cents !== 0) throw new Error('AMOUNT_NEGATIVE');
  return neg ? -cents : cents;
}

/** 整数分相加；只接受安全整数，拒绝浮点。 */
export function addCents(...list) {
  let total = 0;
  for (const v of list) {
    if (!Number.isSafeInteger(v)) throw new Error('CENTS_NOT_INTEGER');
    total += v;
    if (!Number.isSafeInteger(total)) throw new Error('CENTS_OVERFLOW');
  }
  return total;
}

/** 整数分求和（数组），用于月度统计。 */
export function sumCents(values) {
  return addCents(...values);
}

/**
 * 格式化整数分为展示字符串。整数部分与小数部分分离，绝不 cents/100 后参与计算。
 * dp 来自 currency 数据（如 JPY=0），不由 locale 决定。
 */
export function formatCents(cents, { locale = 'en-US', symbol = '¥', dp = 2 } = {}) {
  if (!Number.isSafeInteger(cents)) throw new Error('CENTS_NOT_INTEGER');
  if (dp !== 0 && dp !== 2) throw new Error('DP_UNSUPPORTED');
  const neg = cents < 0;
  const abs = Math.abs(cents);
  const intPart = Math.trunc(abs / SCALE);
  const frac = abs % SCALE;
  const grouped = new Intl.NumberFormat(locale, { useGrouping: true, maximumFractionDigits: 0 }).format(intPart);
  const fracStr = dp === 0 ? '' : `.${String(frac).padStart(2, '0')}`;
  return `${neg ? '-' : ''}${symbol}${grouped}${fracStr}`;
}
