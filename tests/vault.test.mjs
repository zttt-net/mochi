// 账本加密原语单测：真 WebCrypto（Node 22 的 globalThis.crypto.subtle），不打 mock。
// 目标是把「口令 → 密钥 → 密文」这条不可逆链路的关键性质钉死：
//   错口令 / 换 salt / 篡改任一字节 / 截断，都必须解密失败，绝不静默返回明文。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  VAULT_MAGIC, VAULT_VERSION, VAULT_KDF_ITERATIONS, VAULT_MIN_PASSPHRASE,
  passphraseIssue, passphraseStrength, randomSalt, toB64, fromB64, sha256Hex,
  deriveVaultKey, seal, unseal, makeVerifier, checkVerifier, bytesEqual,
} from '../src/vault/crypto.mjs';

// 210k 次 PBKDF2 在测试里跑很多轮会慢，用较低轮数验证「算法性质」，
// 另外单独断言生产默认值没被偷偷调低。
const ITER = 1000;
const keyOf = (pass = 'Str0ng!Passphrase', salt = randomSalt()) => deriveVaultKey(pass, salt, ITER);
const utf8 = (s) => new TextEncoder().encode(s);

test('生产参数没被调低：PBKDF2 210k、口令至少 8 位、容器版本固定', () => {
  assert.equal(VAULT_KDF_ITERATIONS, 210_000);
  assert.equal(VAULT_MIN_PASSPHRASE, 8);
  assert.equal(VAULT_MAGIC, 'LVLT1');
  assert.equal(VAULT_VERSION, 1);
});

test('seal / unseal 往返：任意二进制（含 0 字节与高位字节）逐字节还原', async () => {
  const key = await keyOf();
  const plain = new Uint8Array(4096);
  for (let i = 0; i < plain.length; i += 1) plain[i] = (i * 37 + 11) % 256;
  const blob = await seal(key, plain);
  assert.equal(String.fromCharCode(...blob.subarray(0, 5)), VAULT_MAGIC);
  assert.equal(blob[5], VAULT_VERSION);
  assert.equal(blob.length, 6 + 12 + plain.length + 16, 'IV 12 + GCM tag 16');
  const back = await unseal(key, blob);
  assert.equal(bytesEqual(plain, back), true);
});

test('同一明文两次 seal 结果不同（随机 IV），但都能解开', async () => {
  const key = await keyOf();
  const p = utf8('same plaintext');
  const a = await seal(key, p);
  const b = await seal(key, p);
  assert.equal(bytesEqual(a, b), false, 'IV 复用会破坏 GCM 安全性');
  assert.equal(new TextDecoder().decode(await unseal(key, a)), 'same plaintext');
  assert.equal(new TextDecoder().decode(await unseal(key, b)), 'same plaintext');
});

test('错口令 / 不同 salt 派生出的密钥都解不开，且错误码是 VAULT_DECRYPT_FAILED', async () => {
  const salt = randomSalt();
  const k1 = await deriveVaultKey('Str0ng!Passphrase', salt, ITER);
  const k2 = await deriveVaultKey('Str0ng!PassphrasX', salt, ITER);
  const k3 = await deriveVaultKey('Str0ng!Passphrase', randomSalt(), ITER);
  const blob = await seal(k1, utf8('secret ledger'));
  for (const k of [k2, k3]) {
    await assert.rejects(() => unseal(k, blob), (e) => e.code === 'VAULT_DECRYPT_FAILED');
  }
});

test('篡改密文 / IV / magic / 截断，全部被 GCM tag 或头部校验拒绝', async () => {
  const key = await keyOf();
  const blob = await seal(key, utf8('tamper me'));
  const mutate = (fn) => { const c = new Uint8Array(blob); fn(c); return c; };
  const cases = [
    mutate((c) => { c[c.length - 1] ^= 0xff; }),                 // tag
    mutate((c) => { c[30] ^= 0x01; }),                           // ciphertext
    mutate((c) => { c[8] ^= 0x01; }),                            // IV
    mutate((c) => { c[0] = 0x58; }),                             // magic
    mutate((c) => { c[5] = 0x02; }),                             // version / AAD
    blob.subarray(0, blob.length - 1),
    new Uint8Array(10),
  ];
  for (const bad of cases) {
    await assert.rejects(() => unseal(key, bad), (e) => e.code === 'VAULT_DECRYPT_FAILED');
  }
});

test('verifier：正确口令通过，错误口令与乱码失败，且不抛异常', async () => {
  const salt = randomSalt();
  const key = await deriveVaultKey('Str0ng!Passphrase', salt, ITER);
  const verifier = await makeVerifier(key);
  assert.equal(await checkVerifier(key, verifier), true);
  const wrong = await deriveVaultKey('wrong-passphrase', salt, ITER);
  assert.equal(await checkVerifier(wrong, verifier), false);
  assert.equal(await checkVerifier(key, 'not-base64!!'), false);
  assert.equal(await checkVerifier(key, toB64(new Uint8Array(40))), false);
});

test('口令强度：短 / 纯数字 / 重复字符 / 常见口令被拒，强口令通过', () => {
  assert.equal(passphraseIssue('abc'), 'VAULT_PASSPHRASE_TOO_SHORT');
  assert.equal(passphraseIssue('12345678'), 'VAULT_PASSPHRASE_WEAK');
  assert.equal(passphraseIssue('aaaaaaaa'), 'VAULT_PASSPHRASE_WEAK');
  assert.equal(passphraseIssue('password'), 'VAULT_PASSPHRASE_WEAK');
  assert.equal(passphraseIssue('PASSWORD'), 'VAULT_PASSPHRASE_WEAK');
  assert.equal(passphraseIssue('Str0ng!Passphrase'), null);
  assert.equal(passphraseStrength('Str0ng!Passphrase-2026'), 'strong');
  assert.equal(passphraseStrength('abcdefgh'), 'ok');
  assert.equal(passphraseStrength('12345678'), 'weak');
});

test('base64 大数组往返（分块路径）与 sha256 已知向量', async () => {
  const big = new Uint8Array(200_000);
  for (let i = 0; i < big.length; i += 1) big[i] = i % 256;
  assert.equal(bytesEqual(big, fromB64(toB64(big))), true);
  assert.equal(await sha256Hex(utf8('abc')), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
});

test('salt 是 16 字节随机值，两次不重复', () => {
  const a = randomSalt();
  const b = randomSalt();
  assert.equal(a.length, 16);
  assert.equal(bytesEqual(a, b), false);
});
