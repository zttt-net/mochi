// 导入写路径的「纯构建器」：只产出 SQL 语句与参数，不碰数据库、不取随机数、不读时钟。
//
// 为什么单独抽出来：这层原来写在 web/data.mjs 里，依赖 SQL.js + IndexedDB，
// 在 Node 里跑不起来，于是 commit/undo 长期只有 E2E 覆盖。BUG-1（`let ok` 声明在
// try 内、return 在 try 外 → 事务已 COMMIT 却抛 ReferenceError）就是这样逃过单测的。
// 抽出后，测试可以用 sql.js 建真实 SQLite 直接执行这些语句，连 CHECK 约束与
// 部分唯一索引都会被真正验证，而不是靠 mock 假装通过。

import { DEFAULT_TZ, offsetMinutesFor } from '../domain/time.mjs';

const ERR = (code, msg = code) => Object.assign(new Error(`${code}: ${msg}`), { code });

/** 批次号：IMP-YYYYMMDDHHmmss-xxxx。now/rand 可注入，便于测试确定性 */
export function makeBatchNo(now = new Date(), rand = Math.random) {
  const stamp = now.toISOString().replace(/[-:TZ.]/g, '').slice(0, 14);
  const tail = rand().toString(16).slice(2, 6).padEnd(4, '0');
  return `IMP-${stamp}-${tail}`;
}

/** 只保留「状态为 OK 且被勾选」的行；一条都没有则报 IMPORT_NOTHING_SELECTED */
export function selectCommitRows(preview, rowNos) {
  if (!preview || !Array.isArray(preview.rows)) throw ERR('IMPORT_NOTHING_SELECTED', 'no preview');
  if (!Array.isArray(rowNos) || !rowNos.length) throw ERR('IMPORT_NOTHING_SELECTED', 'nothing selected');
  const picked = new Set(rowNos);
  const rows = preview.rows.filter((r) => r.status === 'OK' && picked.has(r.rowNo));
  if (!rows.length) throw ERR('IMPORT_NOTHING_SELECTED', 'no OK rows selected');
  return rows;
}

const safeFileName = (filename) => {
  const ext = String(filename || '').split('.').pop().toLowerCase();
  return `statement.${ext || 'csv'}`;
};

/**
 * 提交计划。语句顺序：建批次 → 逐行建 txn + import_row → 回写批次统计 → 写导入日志。
 * op_log 的哈希链由调用方在 beforeCommit 里追加（它需要读上一条记录的 hash）。
 * @returns {{batchNo:string, ok:number, statements:Array, preview:object}}
 */
export function buildCommitPlan({ preview, rows, accountId, batchNo, now, id }) {
  if (!preview) throw ERR('IMPORT_NOTHING_SELECTED', 'no preview');
  if (!Array.isArray(rows) || !rows.length) throw ERR('IMPORT_NOTHING_SELECTED', 'no rows');
  if (!accountId) throw ERR('IMPORT_ACCOUNT_REQUIRED', 'accountId required');
  if (!batchNo || !now || typeof id !== 'function') throw ERR('IMPORT_PLAN_INPUT', 'batchNo/now/id required');

  const statements = [];
  statements.push({
    sql: `INSERT INTO import_batch(id,batch_no,source,kind,file_name,encoding,column_mapping_json,fingerprint_rule_ver,total_rows,selected_rows,success,failed,skipped,duplicate,status,created_at_utc,updated_at_utc)
          VALUES(?,?,?,?,?,?,?,?,?,?,0,0,0,0,'PREVIEW',?,?)`,
    params: [
      id(), batchNo, preview.profile, 'txns', safeFileName(preview.filename), preview.encoding,
      JSON.stringify(preview.mapping || {}), 'v1', preview.summary?.total ?? rows.length, rows.length, now, now,
    ],
  });

  for (const r of rows) {
    const txnId = id();
    // 类型优先取 pipeline 给出的 txnType（退款单独成类），缺省按方向回落，
    // 这样旧调用方（只给 direction）行为不变。
    const txnType = r.txnType || (r.direction === 'IN' ? 'INCOME' : 'EXPENSE');
    // 钱进入账户的一侧：收入与退款都是 to_account_id
    const inflow = txnType === 'INCOME' || txnType === 'REFUND';
    statements.push({
      sql: `INSERT INTO txn(id,type,amount_cents,from_account_id,to_account_id,category_id,occurred_at_utc,txn_date,tz_id,tz_offset_minutes,note,payee,currency_code,status,owner_id,created_at_utc,updated_at_utc,import_hash,import_batch_id)
            VALUES(?,?,?,?,?,NULL,?,?,?,?,?,?,?,'CONFIRMED','local',?,?,?,?)`,
      params: [
        txnId, txnType, r.amountCents,
        inflow ? null : accountId, inflow ? accountId : null,
        r.occurredAtUtc, r.date, DEFAULT_TZ, r.tzOffsetMinutes ?? offsetMinutesFor(new Date(r.occurredAtUtc), DEFAULT_TZ),
        r.desc || '', '', r.currency || preview.currency, now, now, r.fingerprint, batchNo,
      ],
    });
    statements.push({
      sql: `INSERT INTO import_row(id,batch_no,row_no,row_key,summary,payload,status,error_code,message,doc_id,updated_at_utc)
            VALUES(?,?,?,?,?,?, 'OK', '', '', ?, ?)`,
      params: [
        id(), batchNo, r.rowNo, r.fingerprint, `${r.date} ${r.direction} ${r.amountCents}`,
        JSON.stringify({ d: r.date, dir: r.direction, a: r.amountCents, c: r.currency, t: txnType }), txnId, now,
      ],
    });
  }

  statements.push({
    // 整批在一个事务里：要么全成、要么全回滚，所以这里恒为 DONE。
    // 保留 PARTIAL 枚举值是为了兼容历史数据与后续"逐行容错"模式。
    sql: 'UPDATE import_batch SET success=?, status=?, updated_at_utc=? WHERE batch_no=?',
    params: [rows.length, 'DONE', now, batchNo],
  });
  statements.push({
    sql: 'INSERT INTO import_log(id,batch_no,level,event,masked_detail,created_at_utc) VALUES(?,?,?,?,?,?)',
    params: [id(), batchNo, 'INFO', 'IMPORT_COMMIT', `rows=${rows.length} total=${preview.summary?.total ?? rows.length}`, now],
  });

  // ok 在构建期就已确定，不存在"算完要跨作用域再取一次"的问题
  return { batchNo, ok: rows.length, statements, preview };
}

/**
 * 撤销计划：整批软删除。affected 由事务内 COUNT 得到，再回填到日志参数里，
 * 这样日志里的 rows=N 与真实受影响行数一致（不是预估）。
 */
export function buildUndoPlan({ batchNo, now, id }) {
  if (!batchNo) throw ERR('IMPORT_UNDO_INPUT', 'batchNo required');
  if (!now || typeof id !== 'function') throw ERR('IMPORT_UNDO_INPUT', 'now/id required');
  return {
    batchNo,
    statements: [
      { collect: 'affected', sql: 'SELECT COUNT(*) AS n FROM txn WHERE import_batch_id=? AND deleted_at IS NULL', params: [batchNo] },
      {
        sql: "UPDATE txn SET status='VOID', deleted_at=?, void_reason=?, updated_at_utc=? WHERE import_batch_id=? AND deleted_at IS NULL",
        params: [now, `UNDO_IMPORT:${batchNo}`, now, batchNo],
      },
      { sql: "UPDATE import_row SET status='UNDONE', updated_at_utc=? WHERE batch_no=?", params: [now, batchNo] },
      {
        sql: "UPDATE import_batch SET status='ROLLED_BACK', undone_at_utc=?, updated_at_utc=? WHERE batch_no=?",
        params: [now, now, batchNo],
      },
      {
        sql: 'INSERT INTO import_log(id,batch_no,level,event,masked_detail,created_at_utc) VALUES(?,?,?,?,?,?)',
        params: (ctx) => [id(), batchNo, 'INFO', 'IMPORT_UNDO', `rows=${ctx.affected}`, now],
      },
    ],
  };
}

/**
 * 在事务里执行计划。exec = { run(sql, params), scalar(sql, params) }。
 * 任一步失败 → ROLLBACK 后抛出，不会留下半批数据。
 * @returns 收集到的上下文（如 undo 的 affected）
 */
export async function applyPlan(exec, plan, { begin = 'BEGIN IMMEDIATE', beforeCommit } = {}) {
  const ctx = {};
  exec.run(begin);
  try {
    for (const s of plan.statements) {
      if (s.collect) { ctx[s.collect] = exec.scalar(s.sql, s.params ?? []); continue; }
      const p = typeof s.params === 'function' ? s.params(ctx) : (s.params ?? []);
      exec.run(s.sql, p);
    }
    if (beforeCommit) await beforeCommit(ctx);
    exec.run('COMMIT');
  } catch (e) {
    try { exec.run('ROLLBACK'); } catch { /* 事务可能已结束，忽略 */ }
    throw e;
  }
  return ctx;
}
