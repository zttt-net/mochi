// 导出的批次记录：与导入一样走「纯计划 + applyPlan」，避免又长出一条无法单测的写入路径。

const ERR = (code, msg = code) => Object.assign(new Error(`${code}: ${msg}`), { code });

/** EXP-YYYYMMDDHHmmss-xxxx，与导入批次号同构但前缀不同，便于区分 */
export function makeExportBatchNo(now = new Date(), rand = Math.random) {
  const stamp = now.toISOString().replace(/[-:TZ.]/g, '').slice(0, 14);
  const tail = rand().toString(16).slice(2, 6).padEnd(4, '0');
  return `EXP-${stamp}-${tail}`;
}

/**
 * @param {object} o
 * @param {string} o.batchNo
 * @param {'CSV'|'XLSX'} o.format
 * @param {object} o.scope  { month, accountId, categoryId, includeDeleted }
 * @param {number} o.rowCount
 * @param {string} o.now
 * @param {() => string} o.id
 */
export function buildExportBatchPlan({ batchNo, format, scope, rowCount, now, id }) {
  if (!batchNo) throw ERR('EXPORT_INPUT', 'batchNo required');
  if (format !== 'CSV' && format !== 'XLSX') throw ERR('EXPORT_FORMAT', `unsupported ${format}`);
  if (!now || typeof id !== 'function') throw ERR('EXPORT_INPUT', 'now/id required');
  if (!Number.isInteger(rowCount) || rowCount < 0) throw ERR('EXPORT_INPUT', 'rowCount must be a non-negative integer');

  return {
    batchNo,
    statements: [{
      sql: `INSERT INTO export_batch(id,batch_no,scope_json,format,row_count,file_ref,created_at_utc)
            VALUES(?,?,?,?,?,NULL,?)`,
      params: [id(), batchNo, JSON.stringify(scope ?? {}), format, rowCount, now],
    }],
  };
}
