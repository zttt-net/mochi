// 编码探测：BOM → UTF-8 → GB18030 → UTF-16，全部失败则报错。
// 不静默替换乱码：UTF-8 必须 fatal，否则 GBK 会被"成功"解成满屏 �。
const ERR = (code, msg) => Object.assign(new Error(`${code}: ${msg || code}`), { code });

export function decodeBytes(buffer) {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  if (!bytes.byteLength) throw ERR('IMPORT_EMPTY', 'empty file');
  // 二进制检测（PDF/图片/zip 等）
  const probe = bytes.subarray(0, 512);
  if (probe.includes(0) && !(probe[0] === 0xff && probe[1] === 0xfe) && !(probe[0] === 0xfe && probe[1] === 0xff)) {
    throw ERR('IMPORT_BINARY', 'binary file is not supported (CSV/XLSX only)');
  }

  const tryDecode = (label, fatal = true) => {
    try {
      const text = new TextDecoder(label, { fatal }).decode(bytes);
      return { text, encoding: label };
    } catch { return null; }
  };

  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    const r = tryDecode('utf-8');
    if (r) return { text: r.text.replace(/^\uFEFF/, ''), encoding: 'utf-8-bom' };
  }
  if (bytes[0] === 0xff && bytes[1] === 0xfe) {
    const r = tryDecode('utf-16le');
    if (r) return { ...r, encoding: 'utf-16le' };
  }
  if (bytes[0] === 0xfe && bytes[1] === 0xff) {
    const r = tryDecode('utf-16be');
    if (r) return { ...r, encoding: 'utf-16be' };
  }

  for (const label of ['utf-8', 'gb18030', 'utf-16le']) {
    const r = tryDecode(label);
    if (r) return r;
  }
  throw ERR('IMPORT_ENCODING', 'cannot decode as UTF-8 / GB18030 / UTF-16');
}
