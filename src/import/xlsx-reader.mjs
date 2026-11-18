// 自研最小 XLSX 读取器：ZIP(store/deflate) + sharedStrings + 第一个工作表 XML。
// 只做「取二维单元格值」，不处理样式/图表/公式；日期以 Excel 序列号或字符串返回，由上层按列解析。
const ERR = (code, msg) => Object.assign(new Error(`${code}: ${msg || code}`), { code });
const utf8 = new TextDecoder('utf-8');

function u16(dv, o) { return dv.getUint16(o, true); }
function u32(dv, o) { return dv.getUint32(o, true); }

async function inflateRaw(bytes) {
  if (typeof DecompressionStream !== 'undefined') {
    try {
      const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
      return new Uint8Array(await new Response(stream).arrayBuffer());
    } catch { /* fall back */ }
  }
  if (typeof process !== 'undefined' && process.versions?.node) {
    const zlib = await import('node:zlib');
    return new Uint8Array(zlib.inflateRawSync(bytes));
  }
  throw ERR('XLSX_INFLATE', 'deflate-raw unsupported');
}

function findEocd(bytes, dv) {
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65558); i -= 1) {
    if (u32(dv, i) === 0x06054b50) return i;
  }
  throw ERR('XLSX_ZIP', 'EOCD not found');
}

async function unzip(bytes) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const eocd = findEocd(bytes, dv);
  const count = u16(dv, eocd + 10);
  let p = u32(dv, eocd + 16);
  const files = new Map();

  for (let n = 0; n < count; n += 1) {
    if (u32(dv, p) !== 0x02014b50) break;
    const method = u16(dv, p + 10);
    const csize = u32(dv, p + 20);
    const fnLen = u16(dv, p + 28);
    const exLen = u16(dv, p + 30);
    const cmLen = u16(dv, p + 32);
    const localOff = u32(dv, p + 42);
    const name = utf8.decode(bytes.subarray(p + 46, p + 46 + fnLen));

    const lfn = u16(dv, localOff + 26);
    const lex = u16(dv, localOff + 28);
    const start = localOff + 30 + lfn + lex;
    const raw = bytes.subarray(start, start + csize);
    if (method === 0) files.set(name, raw);
    else if (method === 8) files.set(name, await inflateRaw(raw));
    else throw ERR('XLSX_ZIP', `unsupported method ${method} in ${name}`);
    p += 46 + fnLen + exLen + cmLen;
  }
  return files;
}

function decodeXmlEntities(s) {
  return s
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function textRuns(xml) {
  const out = [];
  const re = /<t\b[^>]*>([\s\S]*?)<\/t>/g;
  let m;
  while ((m = re.exec(xml))) out.push(decodeXmlEntities(m[1]));
  return out.join('');
}

function colIndex(ref) {
  const letters = String(ref).replace(/\d+/g, '').toUpperCase();
  let n = 0;
  for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

function parseSheet(xml, shared) {
  const rows = [];
  const rowRe = /<row\b([^>]*)>([\s\S]*?)<\/row>/g;
  let rm;
  while ((rm = rowRe.exec(xml))) {
    const rowNo = Number(/\br="(\d+)"/.exec(rm[1])?.[1] || 0);
    const cells = [];
    const cellRe = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g;
    let cm;
    while ((cm = cellRe.exec(rm[2]))) {
      const attrs = cm[1] || '';
      const body = cm[2] || '';
      const r = /r="([A-Z]+\d+)"/i.exec(attrs)?.[1];
      const t = /t="([^"]+)"/i.exec(attrs)?.[1] || 'n';
      const idx = r ? colIndex(r) : cells.length;
      let value = '';
      if (t === 's') {
        const v = /<v>([\s\S]*?)<\/v>/.exec(body)?.[1];
        value = v !== undefined ? (shared[Number(v)] ?? '') : '';
      } else if (t === 'inlineStr') {
        value = textRuns(body);
      } else if (t === 'str' || t === 'e') {
        value = decodeXmlEntities(/<v>([\s\S]*?)<\/v>/.exec(body)?.[1] ?? '');
      } else if (t === 'b') {
        value = /<v>([\s\S]*?)<\/v>/.exec(body)?.[1] === '1';
      } else {
        const v = /<v>([\s\S]*?)<\/v>/.exec(body)?.[1];
        if (v === undefined) value = '';
        else {
          const num = Number(v);
          value = Number.isFinite(num) ? num : decodeXmlEntities(v);
        }
      }
      while (cells.length < idx) cells.push('');
      cells[idx] = value;
    }
    if (rowNo > 0) {
      while (rows.length < rowNo - 1) rows.push([]);
      rows[rowNo - 1] = cells;
    } else {
      rows.push(cells);
    }
  }
  return rows;
}

export async function readXlsx(buffer) {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  if (!(bytes[0] === 0x50 && bytes[1] === 0x4b)) throw ERR('XLSX_MAGIC', 'not a zip/xlsx');
  const files = await unzip(bytes);

  const sharedXml = files.get('xl/sharedStrings.xml');
  const shared = [];
  if (sharedXml) {
    const xml = utf8.decode(sharedXml);
    const re = /<si\b[^>]*>([\s\S]*?)<\/si>/g;
    let m;
    while ((m = re.exec(xml))) shared.push(textRuns(m[1]));
  }

  let sheetPath = null;
  let sheetName = '';
  const wb = files.get('xl/workbook.xml');
  const rels = files.get('xl/_rels/workbook.xml.rels');
  if (wb && rels) {
    const wbXml = utf8.decode(wb);
    const first = /<sheet\b[^>]*name="([^"]*)"[^>]*r:id="([^"]+)"/i.exec(wbXml)
      || /<sheet\b[^>]*r:id="([^"]+)"[^>]*name="([^"]*)"/i.exec(wbXml);
    if (first) {
      const isNameFirst = /name=/.exec(first[0]).index < /r:id=/.exec(first[0]).index;
      sheetName = isNameFirst ? first[1] : first[2];
      const rid = isNameFirst ? first[2] : first[1];
      const relXml = utf8.decode(rels);
      const relRe = new RegExp(`<Relationship\\b[^>]*Id="${rid}"[^>]*Target="([^"]+)"`, 'i');
      const target = relRe.exec(relXml)?.[1];
      if (target) sheetPath = target.startsWith('/') ? target.slice(1) : `xl/${target.replace(/^\.\//, '')}`;
    }
  }
  if (!sheetPath) {
    sheetPath = [...files.keys()].find((k) => /^xl\/worksheets\/sheet\d+\.xml$/.test(k)) || null;
  }
  if (!sheetPath || !files.get(sheetPath)) throw ERR('XLSX_SHEET', 'worksheet not found');

  const rows = parseSheet(utf8.decode(files.get(sheetPath)), shared);
  return { rows, sheetName, sheetNames: [sheetName || 'Sheet1'] };
}
