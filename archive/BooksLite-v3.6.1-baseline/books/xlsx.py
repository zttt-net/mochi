#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""零依赖的 xlsx 读写（zipfile + ElementTree 实现），另附 CSV 解析兜底。

只覆盖记账场景需要的子集：多工作表写入、首工作表读取、内联字符串/共享字符串/
数字/布尔。不做公式、图表、合并单元格。
"""
import csv
import io
import re
import unicodedata
import zipfile
from decimal import Decimal
from xml.etree import ElementTree as ET
from xml.sax.saxutils import escape

from core import InputError

NS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'
RELNS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'

# Excel 单元格上限 32767 字符；超出时截断并加提示，避免生成"损坏"文件。
CELL_MAX_CHARS = 32767
TRUNC_MARK = '…[已截断]'
# XML 1.0 不允许的控制字符（含孤立代理项）会让 xlsx 无法打开，写入前必须剥离。
_XML_ILLEGAL = re.compile('[\x00-\x08\x0b\x0c\x0e-\x1f\ud800-\udfff\ufffe\uffff]')

# CSV 导入支持的多编码（顺序与 bank/taxinv 一致）：UTF-8(BOM) / GBK / UTF-16
CSV_ENCODINGS = ('utf-8-sig', 'gb18030', 'utf-16', 'utf-8')

CONTENT_TYPES = '''<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>
<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
{sheet_overrides}
<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
</Types>'''

ROOT_RELS = '''<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>'''

STYLES = '''<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
<fonts count="2"><font><sz val="11"/><name val="Calibri"/></font>
<font><b/><sz val="11"/><name val="Calibri"/></font></fonts>
<fills count="2"><fill><patternFill patternType="none"/></fill>
<fill><patternFill patternType="gray125"/></fill></fills>
<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>
<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
<cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>
<xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/></cellXfs>
</styleSheet>'''


def col_letter(idx):
    s = ''
    idx += 1
    while idx:
        idx, r = divmod(idx - 1, 26)
        s = chr(65 + r) + s
    return s


def col_index(letters):
    n = 0
    for ch in letters:
        n = n * 26 + (ord(ch.upper()) - 64)
    return n - 1


def clean_text(value):
    """清洗将写入 xlsx 的文本：剥离 XML 1.0 非法控制字符并限制单元格长度。

    openpyxl/Excel 对非法控制字符会直接报文件损坏（BIZ-16）；备注、往来单位名
    等用户可控字段可经 API 写入 \\u0008 之类字符，导出前必须处理。
    """
    s = _XML_ILLEGAL.sub('', str(value))
    if len(s) > CELL_MAX_CHARS:
        keep = CELL_MAX_CHARS - len(TRUNC_MARK)
        s = s[:keep] + TRUNC_MARK
    return s


def display_width(value):
    """按显示宽度计数：中文/全角字符算 2，ASCII 算 1（列宽估算用，BIZ-25）。"""
    w = 0
    for ch in str(value):
        w += 2 if unicodedata.east_asian_width(ch) in ('W', 'F') else 1
    return w


def _sheet_xml(rows, header_rows=1):
    widths = {}
    for r in rows:
        for i, v in enumerate(r):
            if v is None:
                continue
            w = min(42, max(8, display_width(v) * 1.2 + 2))
            widths[i] = max(widths.get(i, 8), w)
    cols = ''.join(
        f'<col min="{i+1}" max="{i+1}" width="{widths[i]:.1f}" customWidth="1"/>'
        for i in sorted(widths))
    out = ['<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
           f'<worksheet xmlns="{NS}">']
    if cols:
        out.append(f'<cols>{cols}</cols>')
    out.append('<sheetData>')
    for ri, row in enumerate(rows):
        cells = []
        for ci, val in enumerate(row):
            if val is None or val == '':
                continue
            ref = f'{col_letter(ci)}{ri + 1}'
            style = 1 if ri < header_rows else 0
            if isinstance(val, bool):
                cells.append(f'<c r="{ref}" t="b" s="{style}"><v>{1 if val else 0}</v></c>')
            elif isinstance(val, (int, float)):
                cells.append(f'<c r="{ref}" s="{style}"><v>{val}</v></c>')
            else:
                cells.append(f'<c r="{ref}" t="inlineStr" s="{style}">'
                             f'<is><t xml:space="preserve">{escape(clean_text(val))}</t></is></c>')
        out.append(f'<row r="{ri + 1}">{"".join(cells)}</row>')
    out.append('</sheetData></worksheet>')
    return ''.join(out)


def build_xlsx(sheets, header_rows=1):
    """sheets: [(sheet_name, rows)]，rows 为二维列表。返回 xlsx 字节流。"""
    if not sheets:
        raise ValueError('至少需要一个工作表')
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, 'w', zipfile.ZIP_DEFLATED) as z:
        overrides = '\n'.join(
            f'<Override PartName="/xl/worksheets/sheet{i+1}.xml" '
            f'ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>'
            for i in range(len(sheets)))
        z.writestr('[Content_Types].xml', CONTENT_TYPES.format(sheet_overrides=overrides))
        z.writestr('_rels/.rels', ROOT_RELS)
        z.writestr('xl/styles.xml', STYLES)

        sheet_tags = []
        rel_tags = []
        for i, (name, rows) in enumerate(sheets):
            safe = clean_text(re.sub(r'[\[\]\*\?/\\:]', '_', str(name)))[:31] or f'Sheet{i+1}'
            sheet_tags.append(f'<sheet name="{escape(safe)}" sheetId="{i+1}" r:id="rId{i+1}"/>')
            rel_tags.append(f'<Relationship Id="rId{i+1}" '
                            f'Type="{RELNS}/worksheet" Target="worksheets/sheet{i+1}.xml"/>')
            z.writestr(f'xl/worksheets/sheet{i+1}.xml', _sheet_xml(rows, header_rows))

        rel_tags.append(f'<Relationship Id="rId{len(sheets)+1}" '
                        f'Type="{RELNS}/styles" Target="styles.xml"/>')
        z.writestr('xl/workbook.xml',
                   f'<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
                   f'<workbook xmlns="{NS}" xmlns:r="{RELNS}"><sheets>'
                   f'{"".join(sheet_tags)}</sheets></workbook>')
        z.writestr('xl/_rels/workbook.xml.rels',
                   '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
                   '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
                   + ''.join(rel_tags) + '</Relationships>')
    return buf.getvalue()


# ---------------------------------------------------------------- 读取
def _local(tag):
    return tag.rsplit('}', 1)[-1]


def _shared_strings(z):
    try:
        root = ET.fromstring(z.read('xl/sharedStrings.xml'))
    except (KeyError, ET.ParseError):
        return []
    out = []
    for si in root:
        if _local(si.tag) != 'si':
            continue
        out.append(''.join(t.text or '' for t in si.iter() if _local(t.tag) == 't'))
    return out


def _first_sheet_path(z):
    try:
        wb = ET.fromstring(z.read('xl/workbook.xml'))
        rels = ET.fromstring(z.read('xl/_rels/workbook.xml.rels'))
    except (KeyError, ET.ParseError):
        return 'xl/worksheets/sheet1.xml'
    rid = None
    for el in wb.iter():
        if _local(el.tag) == 'sheet':
            rid = el.attrib.get(f'{{{RELNS}}}id')
            break
    if rid:
        for el in rels:
            if el.attrib.get('Id') == rid:
                target = el.attrib.get('Target', '').lstrip('/')
                return target if target.startswith('xl/') else 'xl/' + target
    return 'xl/worksheets/sheet1.xml'


def _num(text):
    try:
        if re.fullmatch(r'-?\d+', text):
            return int(text)
        # 科学计数法表示的整数（如 20 位数电发票号码 2.3312E+19）：
        # 用 Decimal 按十进制还原为 int，避免 float 二进制舍入产生 ...94199808 这类伪精度尾数。
        if re.fullmatch(r'-?\d+(?:\.\d+)?[eE][+-]?\d+', text):
            d = Decimal(text)
            if d == d.to_integral_value():
                return int(d)
            return float(d)
        return float(text)
    except (TypeError, ValueError, ArithmeticError):
        return text


def parse_xlsx(data):
    """返回二维列表（首工作表），空单元格为 None。

    文件不是合法 xlsx（坏 zip / 缺部件 / XML 损坏）时统一抛 InputError，
    由 HTTP 层映射为 400，而不是让 zipfile/ElementTree 异常冒成 500（BIZ-21）。
    """
    try:
        with zipfile.ZipFile(io.BytesIO(data)) as z:
            shared = _shared_strings(z)
            path = _first_sheet_path(z)
            try:
                root = ET.fromstring(z.read(path))
            except KeyError:
                raise InputError('文件不是有效的 xlsx（找不到工作表）')
    except zipfile.BadZipFile:
        raise InputError('文件不是有效的 xlsx（无法解压，可能已损坏或扩展名与实际格式不符）')
    except zipfile.LargeZipFile:
        raise InputError('文件不是有效的 xlsx（压缩包过大）')
    except ET.ParseError:
        raise InputError('文件不是有效的 xlsx（XML 内容损坏）')
    except (OSError, EOFError):
        raise InputError('文件不是有效的 xlsx（读取失败）')
    rows = []
    for row in root.iter():
        if _local(row.tag) != 'row':
            continue
        cells = {}
        for c in row:
            if _local(c.tag) != 'c':
                continue
            ref = c.attrib.get('r', '')
            m = re.match(r'([A-Z]+)(\d+)', ref)
            ci = col_index(m.group(1)) if m else len(cells)
            t = c.attrib.get('t')
            val = None
            if t == 'inlineStr':
                val = ''.join(x.text or '' for x in c.iter() if _local(x.tag) == 't')
            else:
                v = next((x for x in c if _local(x.tag) == 'v'), None)
                if v is not None and v.text is not None:
                    if t == 's':
                        idx = int(v.text)
                        val = shared[idx] if 0 <= idx < len(shared) else ''
                    elif t in ('str', 'e'):
                        val = v.text
                    elif t == 'b':
                        val = (v.text == '1')
                    else:
                        val = _num(v.text)
            cells[ci] = val
        if cells:
            width = max(cells) + 1
            rows.append([cells.get(i) for i in range(width)])
    # 去掉尾部全空行
    while rows and all(v is None or v == '' for v in rows[-1]):
        rows.pop()
    return rows


def _decode_csv(data):
    """CSV 多编码解码：UTF-8(BOM) / GBK / UTF-16 / UTF-8。

    银行、税局与 Excel 另存的 CSV 常见 GBK；原来只按 utf-8-sig 并 errors='replace'
    解码，中文表头会变乱码并报"缺少必需列"，用户无法定位原因（BIZ-24）。
    """
    for enc in CSV_ENCODINGS:
        try:
            return data.decode(enc)
        except (UnicodeDecodeError, UnicodeError, ValueError):
            continue
    raise InputError('编码不支持：请把文件另存为 UTF-8 或 GBK 编码的 CSV 后重试')


def parse_csv(data):
    text = _decode_csv(data)
    sample = text[:4096]
    try:
        dialect = csv.Sniffer().sniff(sample, delimiters=',\t;')
    except csv.Error:
        dialect = csv.excel
    rows = [r for r in csv.reader(io.StringIO(text), dialect)]
    while rows and all(v in (None, '') for v in rows[-1]):
        rows.pop()
    return [[c.strip() if isinstance(c, str) else c for c in r] for r in rows]


def read_table(data, filename=''):
    """按扩展名分派；xlsx 与 csv 都返回二维列表。

    只要扩展名是 .xlsx 就走严格 xlsx 解析（内容不是 zip 时抛 InputError），
    避免"改错扩展名的 .xls/裸文本"被当 CSV 静默解析出错误数据。
    """
    name = (filename or '').lower()
    if name.endswith('.csv'):
        return parse_csv(data)
    if name.endswith('.xlsx') or data[:2] == b'PK':
        return parse_xlsx(data)
    return parse_csv(data)
