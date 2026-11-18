// 轻量 CSV 解析：支持引号、双引号转义、字段内逗号/换行、CRLF。
// 分隔符探测：前 20 行里 , / ; / \t 哪个在多数行中列数最稳定。
const ERR = (code, msg) => Object.assign(new Error(`${code}: ${msg || code}`), { code });

export function detectDelimiter(text) {
  const lines = text.split(/\r?\n/).filter((l) => l.trim()).slice(0, 20);
  const candidates = [',', ';', '\t'];
  let best = { d: ',', score: -1 };
  for (const d of candidates) {
    const counts = lines.map((l) => l.split(d).length);
    const max = Math.max(...counts, 0);
    const stable = counts.filter((c) => c === max).length;
    const score = max > 1 ? stable * 100 + max : 0;
    if (score > best.score) best = { d, score };
  }
  return best.d;
}

export function parseCsv(text, { delimiter } = {}) {
  if (typeof text !== 'string') throw ERR('CSV_INPUT', 'text required');
  const d = delimiter || detectDelimiter(text);
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  let i = 0;

  const pushField = () => { row.push(field); field = ''; };
  const pushRow = () => { pushField(); rows.push(row); row = []; };

  while (i < text.length) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') { field += '"'; i += 2; continue; }
        inQuotes = false; i += 1; continue;
      }
      field += ch; i += 1; continue;
    }
    if (ch === '"') { inQuotes = true; i += 1; continue; }
    if (ch === d) { pushField(); i += 1; continue; }
    if (ch === '\r') { i += 1; continue; }
    if (ch === '\n') { pushRow(); i += 1; continue; }
    field += ch; i += 1;
  }
  if (field.length || row.length) pushRow();

  // 去掉尾部全空行
  while (rows.length && rows[rows.length - 1].every((c) => String(c).trim() === '')) rows.pop();
  if (!rows.length) throw ERR('CSV_EMPTY', 'no rows parsed');
  return { rows, delimiter: d, rowCount: rows.length };
}
