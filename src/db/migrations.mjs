// 迁移注册表：每版必须 up/down 成对、版本号连续。
// 只描述「计划」，执行器由驱动层实现（SQL.js / 测试用 SQLite）。
export const MIGRATIONS = [
  {
    version: 1,
    description: 'initial local schema: account/category/txn/import_*/op_log/meta/device_lock',
    up: 'src/db/schema/v1.sql',
    down: 'src/db/schema/v1.down.sql',
  },
  {
    version: 2,
    description: 'import external_ref on txn + monthly/category composite index',
    up: 'src/db/schema/v2.sql',
    down: 'src/db/schema/v2.down.sql',
  },
  {
    version: 3,
    description: 'add REFUND txn type (table rebuild) + optional refund_of_txn_id link',
    up: 'src/db/schema/v3.sql',
    down: 'src/db/schema/v3.down.sql',
  },
];

export const LATEST_VERSION = MIGRATIONS[MIGRATIONS.length - 1].version;

export function validateRegistry(list = MIGRATIONS) {
  if (!Array.isArray(list) || list.length === 0) throw new Error('EMPTY_REGISTRY');
  const seen = new Set();
  list.forEach((m, i) => {
    if (m.version !== i + 1) throw new Error(`VERSION_NOT_CONTIGUOUS:${m.version}!=${i + 1}`);
    if (seen.has(m.version)) throw new Error(`DUPLICATE_VERSION:${m.version}`);
    seen.add(m.version);
    if (!m.up || !m.down) throw new Error(`MISSING_UP_OR_DOWN:v${m.version}`);
    if (!m.description) throw new Error(`MISSING_DESCRIPTION:v${m.version}`);
  });
  return true;
}

/**
 * 生成迁移计划（含回滚）。
 * @returns {{direction:'up'|'down', from:number, to:number, migration:object}[]}
 */
export function plan(fromVersion, toVersion, list = MIGRATIONS) {
  validateRegistry(list);
  if (!Number.isInteger(fromVersion) || !Number.isInteger(toVersion)) throw new Error('INVALID_VERSION');
  if (fromVersion === toVersion) return [];
  const steps = [];
  if (toVersion > fromVersion) {
    for (let v = fromVersion + 1; v <= toVersion; v += 1) {
      const m = list.find((x) => x.version === v);
      if (!m) throw new Error(`NO_MIGRATION_FOR:${v}`);
      steps.push({ direction: 'up', from: v - 1, to: v, migration: m });
    }
  } else {
    for (let v = fromVersion; v > toVersion; v -= 1) {
      const m = list.find((x) => x.version === v);
      if (!m) throw new Error(`NO_DOWN_MIGRATION_FOR:${v}`);
      steps.push({ direction: 'down', from: v, to: v - 1, migration: m });
    }
  }
  return steps;
}
