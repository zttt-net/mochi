// CSV 写出：UTF-8 BOM（Excel 双击不乱码）+ RFC4180 引号规则 + 公式注入防护。
//
// 公式注入是导出功能真实存在的风险：备注里如果出现 `=cmd|...` 或 `@SUM(...)`，
// Excel 打开时会当公式执行。业界做法是在这类字段前加一个单引号，使其成为文本。
// 只对文本列生效——金额列是数字，不能被污染。

const utf8 = new TextEncoder();

/** 需要转义的 CSV 字段 */
function fieldOf(value, { money, excelSafe }) {
  let s;
  if (value === null || value === undefined) s = '';
  else if (typeof value === 'number' && Number.isFinite(value)) s = money ? value.toFixed(2) : String(value);
  else s = String(value);

  // 公式注入：以 = + - @ 或制表/回车开头的文本会被 Excel 当公式
  if (excelSafe && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;

  if (/[",\r\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

/**
 * 二维表 → CSV 字节。
 * @param {object} o
 * @param {string[]} o.headers
 * @param {Array<Array<string|number>>} o.rows
 * @param {number[]} [o.moneyCols] 需要固定两位小数的列
 * @param {boolean} [o.bom]        默认 true，Excel 兼容
 * @param {boolean} [o.excelSafe]  默认 true，防公式注入
 * @param {string} [o.eol]         默认 CRLF（Excel/Windows 友好）
 */
export function toCsv({ headers, rows, moneyCols = [], bom = true, excelSafe = true, eol = '\r\n' }) {
  const money = new Set(moneyCols);
  const line = (cells) => cells
    .map((v, i) => fieldOf(v, { money: money.has(i), excelSafe: excelSafe && typeof v !== 'number' }))
    .join(',');

  // 金额列即使是数字也要按两位小数输出，所以上面 excelSafe 只对非数字生效
  const out = [line(headers), ...rows.map(line)].join(eol) + eol;
  const bytes = utf8.encode(out);
  if (!bom) return bytes;
  const withBom = new Uint8Array(bytes.length + 3);
  withBom.set([0xef, 0xbb, 0xbf], 0);
  withBom.set(bytes, 3);
  return withBom;
}
