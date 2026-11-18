import test from 'node:test';
import assert from 'node:assert/strict';
import { assertBackupGate, isBackupGatePass } from '../src/db/backup-gate.mjs';

const ok = {
  path: 'data/backup/ledger-pre-m1.bak',
  sha256: 'a'.repeat(64),
  integrityOk: true,
  schemaVersion: 1,
  createdAtUtc: '2026-11-14T09:00:00.000Z',
};

test('完整备份记录通过门禁', () => {
  assert.equal(assertBackupGate(ok), true);
  assert.equal(isBackupGatePass(ok), true);
});

test('缺 sha256 / 完整性未确认 / 版本非法 均阻断', () => {
  assert.throws(() => assertBackupGate({ ...ok, sha256: 'abc' }), /BACKUP_GATE_BLOCKED/);
  assert.throws(() => assertBackupGate({ ...ok, integrityOk: false }), /INTEGRITY_NOT_OK/);
  assert.throws(() => assertBackupGate({ ...ok, schemaVersion: 0 }), /INVALID_SCHEMA_VERSION/);
  assert.throws(() => assertBackupGate(null), /MISSING_RECORD/);
});

test('阻断时返回具体原因，便于 CI 输出', () => {
  try {
    assertBackupGate({ ...ok, sha256: '' });
    assert.fail('should throw');
  } catch (e) {
    assert.equal(e.code, 'BACKUP_GATE_BLOCKED');
    assert.ok(e.problems.includes('INVALID_SHA256'));
  }
});
