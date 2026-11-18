#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""生成脱敏的导入 fixture（CSV / XLSX），不依赖任何第三方库。
输出：tests/fixtures/{alipay-synthetic.csv, wechat-synthetic.xlsx, bank-synthetic.csv}
所有姓名/账号均为虚构，金额为演示值。
"""
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / 'tests' / 'fixtures'
OUT.mkdir(parents=True, exist_ok=True)


def esc(s: str) -> str:
    return (s.replace('&', '&amp;').replace('<', '&lt;').replace('>', '&gt;')
            .replace('"', '&quot;'))


def write_alipay():
    header = ['交易时间', '交易分类', '交易对方', '对方账号', '商品说明', '收/支',
              '金额', '收/付款方式', '交易状态', '交易订单号', '商家订单号', '备注']
    rows = [
        ['2026-11-02 12:30', '餐饮美食', '某餐厅', '/', '午餐', '支出', '32.5', '余额宝', '交易成功', '2026110222001', 'M001', ''],
        ['2026-11-03 09:00', '转账红包', '张三', 'zh***@example.com', '转账', '收入', '100', '余额', '交易成功', '2026110322002', 'M002', ''],
        ['2026-11-04 10:00', '日用百货', '某超市', '/', '日用品', '支出', '88', '招商银行储蓄卡(****1234)', '交易关闭', '2026110422003', 'M003', ''],
        ['2026-11-05 11:00', '退款', '某商户', '/', '退款', '不计收支', '32.5', '余额宝', '退款成功', '2026110522004*REFUND_1', 'M004', ''],
        ['2026-11-06 08:00', '交通出行', '地铁', '/', '地铁', '支出', '4', '余额宝', '支付成功', '2026110622005', 'M005', ''],
    ]
    lines = ['------' + ',' * 11, '账户信息：', '测试用户', '支付宝账户：t***@example.com',
             '起始时间：[2026-11-01 00:00:00] 至 终止时间：[2026-11-30 23:59:59]',
             '筛选类型：[全部]', '导出时间：[2026-11-14 18:00:00]', '共5笔记录',
             '收入：1笔 100.00元', '支出：3笔 124.50元', '不计收支：1笔 32.50元', '',
             '特别提示：', '本文件仅供测试', '请勿用于真实对账', '', '', '', '', '', '', '',
             '------ 电子客户回单 ------']
    lines += [','.join(header)]
    lines += [','.join(r) for r in rows]
    (OUT / 'alipay-synthetic.csv').write_text('\n'.join(lines) + '\n', encoding='utf-8')


def write_bank():
    header = ['交易日期', '摘要', '对方户名', '收入', '支出', '余额', '流水号']
    rows = [
        ['2026-11-01', '工资', '某公司', '12000.00', '', '12000.00', 'S001'],
        ['2026-11-02', '午餐', '某餐厅', '', '32.50', '11967.50', 'S002'],
        ['2026-11-03', '转账', '李四', '', '1000.00', '10967.50', 'S003'],
    ]
    content = ','.join(header) + '\n' + '\n'.join(','.join(r) for r in rows) + '\n'
    (OUT / 'bank-synthetic.csv').write_text(content, encoding='utf-8')


def col(i: int) -> str:
    s = ''
    i += 1
    while i:
        i, r = divmod(i - 1, 26)
        s = chr(65 + r) + s
    return s


def sheet_xml(rows):
    out = ['<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
           '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>']
    for ri, row in enumerate(rows, start=1):
        out.append(f'<row r="{ri}">')
        for ci, v in enumerate(row):
            ref = f'{col(ci)}{ri}'
            if isinstance(v, (int, float)):
                out.append(f'<c r="{ref}"><v>{v}</v></c>')
            elif v is None:
                continue
            else:
                out.append(f'<c r="{ref}" t="inlineStr"><is><t>{esc(str(v))}</t></is></c>')
        out.append('</row>')
    out.append('</sheetData></worksheet>')
    return ''.join(out)


def write_wechat():
    header = ['交易时间', '交易类型', '交易对方', '商品', '收/支', '金额(元)',
              '支付方式', '当前状态', '交易单号', '商户单号', '备注']
    rows = [[] for _ in range(17)]
    rows[0] = ['微信支付账单明细']
    rows[1] = ['微信昵称：[测**]']
    rows[2] = ['起始时间：[2026-11-01 00:00:00] 终止时间：[2026-11-30 23:59:59]']
    rows[3] = ['导出类型：[全部账单]']
    rows[5] = ['共4笔记录']
    rows[6] = ['收入：1笔 100.00元']
    rows[7] = ['支出：3笔 92.50元']
    rows[15] = ['------微信支付账单明细列表------']
    rows.append(header)
    # Excel 序列号：2026-11-02 12:30 ≈ 46340.520833
    rows.append([46328.520833, '商户消费', '某餐厅', '/', '支出', 32.5, '零钱', '支付成功', '45000000000000000000000001', 'WX001', '/'])
    rows.append([46329.375, '转账', '张三', '转账', '收入', 100, '/', '已存入零钱', '45000000000000000000000002', '/', '/'])
    rows.append([46330.416667, '商户消费', '某超市', '日用品', '支出', 60, '零钱', '已全额退款', '45000000000000000000000003', '', '/'])
    rows.append([46331.333333, '扫二维码付款', '地铁', '地铁', '支出', 3, '零钱', '支付成功', '45000000000000000000000004', 'WX004', '/'])

    content_types = ('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
                     '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
                     '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
                     '<Default Extension="xml" ContentType="application/xml"/>'
                     '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'
                     '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>'
                     '</Types>')
    rels = ('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
            '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>'
            '</Relationships>')
    workbook = ('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
                '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" '
                'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
                '<sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>')
    wb_rels = ('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
               '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
               '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>'
               '</Relationships>')

    with zipfile.ZipFile(OUT / 'wechat-synthetic.xlsx', 'w', zipfile.ZIP_DEFLATED) as z:
        z.writestr('[Content_Types].xml', content_types)
        z.writestr('_rels/.rels', rels)
        z.writestr('xl/workbook.xml', workbook)
        z.writestr('xl/_rels/workbook.xml.rels', wb_rels)
        z.writestr('xl/worksheets/sheet1.xml', sheet_xml(rows))


if __name__ == '__main__':
    write_alipay()
    write_bank()
    write_wechat()
    print('fixtures written to', OUT)
