#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""银行流水表头映射回归：交易日/交易时间同列、半角括号对方名称。"""
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import bank          # noqa: E402
import core          # noqa: E402
import xlsx          # noqa: E402


def build(header, rows):
    """构造一个带报文头块、空行、表头的银行流水 xlsx（模拟真实对账单）。"""
    meta = [
        ['标题', '对账单', None, '账号名称', '测试公司'],
        ['接口版本', '2.0', None, '文件类型', 'ACCOUNT'],
        ['累计借金额', 19028.26, None, '累计借总笔数', 14],
        ['累计贷金额', 18438.90, None, '累计贷总笔数', 11],
        ['对账单期初余额', 613.23, None, '对账单余额', 23.87],
        ['查询开始日期', '20261001', None, '查询结束日期', '20261031'],
        ['记录条数', len(rows)],
        [],                       # 表头前空行
        header,
    ]
    return xlsx.build_xlsx([('Sheet1', meta + rows)])


class TestBankHeaderMapping(unittest.TestCase):
    def test_trade_date_not_trade_time(self):
        """真实对账单：交易日 + 交易时间两列，必须选交易日。"""
        header = ['交易日', '交易时间', '借方金额', '贷方金额', '余额',
                  '摘要', '流水号', '收(付)方名称']
        data = [['2026-10-02', '08:51:53', 17.52, None, 595.71,
                 '网银支付-跨行-异地手续费', 'C1747JF0000MQEZ', '网上电子汇划收入']]
        raw = build(header, data)

        rows = xlsx.parse_xlsx(raw)
        idx, cols = bank._find_header(rows)
        self.assertEqual(cols['date'], 0, '日期必须映射到「交易日」，不能是「交易时间」')
        self.assertEqual(cols['party'], 7)
        parsed = bank.parse(raw, 'bank.xlsx')
        self.assertEqual(len(parsed), 1)
        self.assertEqual(parsed[0]['error'], '')
        self.assertEqual(parsed[0]['date'], '2026-10-02')
        self.assertEqual(parsed[0]['amount'], -175200)   # 借方 17.52
        self.assertEqual(parsed[0]['party'], '网上电子汇划收入')
        self.assertEqual(parsed[0]['serial'], 'C1747JF0000MQEZ')

    def test_fullwidth_party_header(self):
        header = ['交易日期', '金额', '收（付）方名称']
        data = [['2026-10-08', 894.99, '润家商业（深圳）有限公司']]
        parsed = bank.parse(build(header, data), 'bank.xlsx')
        self.assertEqual(parsed[0]['date'], '2026-10-08')
        self.assertEqual(parsed[0]['amount'], 8949900)
        self.assertEqual(parsed[0]['party'], '润家商业（深圳）有限公司')

    def test_time_only_header_is_rejected(self):
        """只有交易时间、没有日期列时，不能把时间当日期。"""
        header = ['交易时间', '金额', '摘要']
        data = [['08:51:53', 100, '手续费']]
        rows = xlsx.parse_xlsx(build(header, data))
        with self.assertRaises(core.InputError):
            bank._find_header(rows)
        with self.assertRaises(core.InputError):
            bank.parse(build(header, data), 'bank.xlsx')

    def test_legacy_header_still_works(self):
        header = ['交易日期', '借方发生额', '贷方发生额', '对方户名']
        data = [['2026-10-09', None, 200, '客户甲']]
        parsed = bank.parse(build(header, data), 'bank.xlsx')
        self.assertEqual(parsed[0]['date'], '2026-10-09')
        self.assertEqual(parsed[0]['amount'], 2000000)


if __name__ == '__main__':
    unittest.main()
