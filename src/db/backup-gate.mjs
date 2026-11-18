// 改库前备份门禁：缺任一要素即拒绝，不允许「先改后补」。
// 对应计划 G.0 / M1 出口：CI 强制阻断。
const HEX64 = /^[0-9a-f]{64}$/;

export function assertBackupGate(record) {
  const problems = [];
  if (!record || typeof record !== 'object') problems.push('MISSING_RECORD');
  else {
    if (!record.path || typeof record.path !== 'string') problems.push('MISSING_PATH');
    if (!HEX64.test(String(record.sha256 || '').toLowerCase())) problems.push('INVALID_SHA256');
    if (record.integrityOk !== true) problems.push('INTEGRITY_NOT_OK');
    if (!Number.isInteger(record.schemaVersion) || record.schemaVersion < 1) problems.push('INVALID_SCHEMA_VERSION');
    if (!record.createdAtUtc || Number.isNaN(Date.parse(record.createdAtUtc))) problems.push('INVALID_TIMESTAMP');
  }
  if (problems.length) {
    const err = new Error(`BACKUP_GATE_BLOCKED: ${problems.join(',')}`);
    err.code = 'BACKUP_GATE_BLOCKED';
    err.problems = problems;
    throw err;
  }
  return true;
}

export function isBackupGatePass(record) {
  try { assertBackupGate(record); return true; } catch { return false; }
}
