// 把 SQL 查询出的账目记录整形为「二维表」：导出器（CSV/XLSX）只认 headers + rows。
// 这样格式与数据解耦：表头文案由调用方按当前语言传入，导出的列顺序只在这里定义一次。

/**
 * @param {Array<object>} records 来自 exportLedger 的查询结果
 * @param {object} o
 * @param {string[]} o.headers 10 个表头，按调用方语言
 * @param {Record<string,string>} o.typeLabels  TYPES.EXPENSE→「支出」等
 */
export function ledgerTable(records, { headers, typeLabels }) {
  const rows = records.map((r) => [
    r.txn_date,
    typeLabels[r.type] ?? r.type,
    Number(r.amount_cents) / 100,
    r.currency_code,
    r.from_name ?? '',
    r.to_name ?? '',
    r.cat_name ?? '',
    r.note ?? '',
    r.payee ?? '',
    r.import_batch_id ?? '',
  ]);
  return { headers, rows, moneyCols: [2], count: rows.length };
}

export const LEDGER_COLUMNS = 10;
