import test from 'node:test';
import assert from 'node:assert/strict';
import { createBackup, openBackup, readBackupHeader, KDF_ITERATIONS } from '../src/backup/crypto.mjs';

const snap = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]);
const PASS = 'correct-horse-battery';

test('加密备份可被正确口令解开，字节一致', async () => {
  const blob = await createBackup(snap, PASS, { schemaVersion: 2, counts: { txns: 3 } });
  assert.ok(blob.byteLength > snap.byteLength);
  const { snapshot, header } = await openBackup(blob, PASS, { appSchemaVersion: 2 });
  assert.deepEqual([...snapshot], [...snap]);
  assert.equal(header.schemaVersion, 2);
  assert.equal(header.payload.counts.txns, 3);
  assert.equal(header.kdf.iterations, KDF_ITERATIONS);
});

test('头部可在不知道口令时读取，用于恢复前展示', async () => {
  const blob = await createBackup(snap, PASS, { schemaVersion: 2 });
  const { header } = readBackupHeader(blob);
  assert.equal(header.format, 'BLBK1');
  assert.equal(header.cipher.alg, 'AES-GCM');
  assert.equal(header.payload.bytes, snap.byteLength);
  assert.ok(header.kdf.salt.length > 10);
});

test('错误口令被拒绝', async () => {
  const blob = await createBackup(snap, PASS);
  await assert.rejects(() => openBackup(blob, 'wrong-passphrase'), /BACKUP_DECRYPT_FAILED/);
});

test('篡改任意 1 字节被拒绝', async () => {
  const blob = await createBackup(snap, PASS);
  const tampered = Uint8Array.from(blob);
  tampered[tampered.length - 20] ^= 0xff;
  await assert.rejects(() => openBackup(tampered, PASS), /BACKUP_DECRYPT_FAILED|BACKUP_TAMPERED/);
});

test('高于当前版本的备份被拒绝，且不解密', async () => {
  const blob = await createBackup(snap, PASS, { schemaVersion: 9 });
  await assert.rejects(() => openBackup(blob, PASS, { appSchemaVersion: 2 }), /BACKUP_VERSION_NEWER/);
});

test('过短口令与空快照被拒绝', async () => {
  await assert.rejects(() => createBackup(snap, '123'), /BACKUP_WEAK_PASSPHRASE/);
  await assert.rejects(() => createBackup(new Uint8Array(0), PASS), /BACKUP_EMPTY/);
});

test('非本格式文件被拒绝', async () => {
  assert.throws(() => readBackupHeader(new Uint8Array([1, 2, 3, 4, 5, 6])), /BACKUP_FORMAT/);
});

test('口令策略：长度、纯数字、常见口令、重复字符均拒绝', async () => {
  const { assertPassphrase } = await import('../src/backup/crypto.mjs');
  assert.throws(() => assertPassphrase('abc1234'), /BACKUP_WEAK_PASSPHRASE/);
  assert.throws(() => assertPassphrase('12345678'), /BACKUP_WEAK_PASSPHRASE/);
  assert.throws(() => assertPassphrase('password'), /BACKUP_WEAK_PASSPHRASE/);
  assert.throws(() => assertPassphrase('aaaaaaaa'), /BACKUP_WEAK_PASSPHRASE/);
  assert.equal(assertPassphrase('verify-pass-123'), undefined);
});

test('口令强度分级', async () => {
  const { passphraseStrength } = await import('../src/backup/crypto.mjs');
  assert.equal(passphraseStrength('abc1234'), 'weak');
  assert.equal(passphraseStrength('abcdefgh12'), 'ok');
  assert.equal(passphraseStrength('Str0ng-Pass-2026'), 'strong');
});
