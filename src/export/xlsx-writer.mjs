// 自研最小 XLSX 写入器：ZIP(store，不压缩) + 最小 OOXML。
//
// 为什么不用第三方库：与导入侧同样的理由——`xlsx` 社区版有已公开高危漏洞且无修复版。
// 我们只需要"把二维表写成 Excel 能打开的文件"，写入比读取更简单：
// 不压缩（method=0）就不必实现 deflate，只需要正确的 ZIP 结构与 CRC32。
//
// 与读取器的契约：单元格一律用 inlineStr（不生成 sharedStrings），数字用 <v> 直接写。
// 这样 src/import/xlsx-reader.mjs 能把它原样读回来，测试里做往返比对。

import { zipStore } from '../zip/zip-store.mjs';
export { crc32 } from '../zip/zip-store.mjs';

const utf8 = new TextEncoder();

/* ---------- OOXML ---------- */
const XML_HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
const NS_MAIN = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const NS_REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const NS_PKG_REL = 'http://schemas.openxmlformats.org/package/2006/relationships';

const esc = (s) => String(s ?? '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&apos;')
  // XML 1.0 不允许的控制字符会让 Excel 直接判定文件损坏
  .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '');

/** 列号 → A/B/.../AA */
export function colName(index) {
  let n = index + 1;
  let s = '';
  while (n > 0) {
    const r = (n - 1) % 26;
    s = String.fromCharCode(65 + r) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

const CONTENT_TYPES = `${XML_HEAD}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">`
  + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
  + '<Default Extension="xml" ContentType="application/xml"/>'
  + '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'
  + '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>'
  + '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>'
  + '</Types>';

const ROOT_RELS = `${XML_HEAD}<Relationships xmlns="${NS_PKG_REL}">`
  + `<Relationship Id="rId1" Type="${NS_REL}/officeDocument" Target="xl/workbook.xml"/>`
  + '</Relationships>';

const WB_RELS = `${XML_HEAD}<Relationships xmlns="${NS_PKG_REL}">`
  + `<Relationship Id="rId1" Type="${NS_REL}/worksheet" Target="worksheets/sheet1.xml"/>`
  + `<Relationship Id="rId2" Type="${NS_REL}/styles" Target="styles.xml"/>`
  + '</Relationships>';

// 样式：0=常规，1=表头加粗，2=金额（内置 numFmtId 2 = 0.00）
const STYLES = `${XML_HEAD}<styleSheet xmlns="${NS_MAIN}">`
  + '<fonts count="2"><font><sz val="11"/><name val="Calibri"/></font>'
  + '<font><b/><sz val="11"/><name val="Calibri"/></font></fonts>'
  + '<fills count="2"><fill><patternFill patternType="none"/></fill>'
  + '<fill><patternFill patternType="gray125"/></fill></fills>'
  + '<borders count="1"><border/></borders>'
  + '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>'
  + '<cellXfs count="3">'
  + '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>'
  + '<xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/>'
  + '<xf numFmtId="2" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>'
  + '</cellXfs></styleSheet>';

function cell(ref, value, styleId) {
  const s = styleId ? ` s="${styleId}"` : '';
  if (value === null || value === undefined || value === '') return '';
  if (typeof value === 'number' && Number.isFinite(value)) {
    return `<c r="${ref}"${s}><v>${value}</v></c>`;
  }
  return `<c r="${ref}"${s} t="inlineStr"><is><t xml:space="preserve">${esc(value)}</t></is></c>`;
}

/**
 * 二维表 → XLSX 字节。
 * @param {object} o
 * @param {string[]} o.headers   首行表头
 * @param {Array<Array<string|number>>} o.rows
 * @param {number[]} [o.moneyCols] 需要按 0.00 显示的列下标
 * @param {string} [o.sheetName]  最多 31 字符，不能含 : \ / ? * [ ]
 */
export function toXlsx({ headers, rows, moneyCols = [], sheetName = 'Sheet1' }) {
  const safeSheet = String(sheetName || 'Sheet1').replace(/[:\\/?*[\]]/g, '_').slice(0, 31) || 'Sheet1';
  const money = new Set(moneyCols);
  const lines = [];

  const head = headers.map((h, i) => cell(`${colName(i)}1`, h, 1)).join('');
  lines.push(`<row r="1">${head}</row>`);

  rows.forEach((row, ri) => {
    const r = ri + 2;
    const cells = row.map((v, ci) => cell(`${colName(ci)}${r}`, v, money.has(ci) ? 2 : 0)).join('');
    lines.push(`<row r="${r}">${cells}</row>`);
  });

  const dim = `A1:${colName(Math.max(headers.length - 1, 0))}${rows.length + 1}`;
  const sheet = `${XML_HEAD}<worksheet xmlns="${NS_MAIN}">`
    + `<dimension ref="${dim}"/><sheetData>${lines.join('')}</sheetData></worksheet>`;
  const workbook = `${XML_HEAD}<workbook xmlns="${NS_MAIN}" xmlns:r="${NS_REL}">`
    + `<sheets><sheet name="${esc(safeSheet)}" sheetId="1" r:id="rId1"/></sheets></workbook>`;

  return zipStore([
    { name: '[Content_Types].xml', data: CONTENT_TYPES },
    { name: '_rels/.rels', data: ROOT_RELS },
    { name: 'xl/workbook.xml', data: workbook },
    { name: 'xl/_rels/workbook.xml.rels', data: WB_RELS },
    { name: 'xl/styles.xml', data: STYLES },
    { name: 'xl/worksheets/sheet1.xml', data: sheet },
  ]);
}
