// 账本加密原语（LVLT1）。独立于备份容器 BLBK1：
//   * 备份是「用户可携带的文件」，salt 随文件走；
//   * 账本是「本机 IndexedDB 里的静态数据」，salt 存在账本清单里。
// 两者生命周期不同，因此各自实现一份，避免互相牵连。
//
// 容器格式（字节）：
//   [0..5]   'LVLT1' + 0x01  —— magic + version，同时作为 AES-GCM 的 AAD
//   [6..17]  IV (12 bytes)
//   [18..]   AES-GCM-256 密文 + 16 字节 tag
//
// 不存口令、不存口令哈希。只存「用派生密钥加密固定明文」得到的 verifier：
// 解锁时尝试解密它来判断口令对错。攻击者拿到 IndexedDB 仍需离线爆破 PBKDF2(210k)。

export const VAULT_MAGIC = 'LVLT1';
export const VAULT_VERSION = 1;
export const VAULT_KDF_ITERATIONS = 210_000;
export const VAULT_MIN_PASSPHRASE = 8;

const enc = new TextEncoder();
const HEADER = enc.encode(`${VAULT_MAGIC}\x01`);           // 6 bytes
const VERIFIER_PLAIN = enc.encode('liteledger-vault-v1');

const COMMON = new Set([
  'password', 'password1', 'passw0rd', '12345678', '123456789', '1234567890',
  'qwertyui', 'qwerty123', 'iloveyou', 'admin123', 'abc12345', 'letmein1',
]);

/** 返回错误码，通过则返回 null。与备份口令保持同样的下限与弱口令约束。 */
export function passphraseIssue(p) {
  const s = String(p ?? '');
  if (s.length < VAULT_MIN_PASSPHRASE) return 'VAULT_PASSPHRASE_TOO_SHORT';
  if (/^\d+$/.test(s)) return 'VAULT_PASSPHRASE_WEAK';
  if (COMMON.has(s.toLowerCase())) return 'VAULT_PASSPHRASE_WEAK';
  if (/^(.)\1+$/.test(s)) return 'VAULT_PASSPHRASE_WEAK';
  return null;
}

export function passphraseStrength(p) {
  const s = String(p ?? '');
  if (passphraseIssue(s)) return 'weak';
  const kinds = [/[a-z]/.test(s), /[A-Z]/.test(s), /\d/.test(s), /[^A-Za-z0-9]/.test(s)].filter(Boolean).length;
  if (s.length >= 14 && kinds >= 3) return 'strong';
  return 'ok';
}

export function randomSalt() { return crypto.getRandomValues(new Uint8Array(16)); }

const CHUNK = 0x8000;
export function toB64(u8) {
  let s = '';
  for (let i = 0; i < u8.length; i += CHUNK) s += String.fromCharCode.apply(null, u8.subarray(i, i + CHUNK));
  return btoa(s);
}
export function fromB64(str) {
  const s = atob(String(str ?? ''));
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i += 1) out[i] = s.charCodeAt(i);
  return out;
}

export async function sha256Hex(buf) {
  const d = await crypto.subtle.digest('SHA-256', buf);
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export async function deriveVaultKey(passphrase, salt, iterations = VAULT_KDF_ITERATIONS) {
  const base = await crypto.subtle.importKey(
    'raw', enc.encode(String(passphrase)), 'PBKDF2', false, ['deriveKey'],
  );
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations, hash: 'SHA-256' },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

export async function seal(key, plain) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const src = plain instanceof Uint8Array ? plain : new Uint8Array(plain);
  const ct = new Uint8Array(await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: HEADER, tagLength: 128 }, key, src,
  ));
  const out = new Uint8Array(HEADER.length + iv.length + ct.length);
  out.set(HEADER, 0);
  out.set(iv, HEADER.length);
  out.set(ct, HEADER.length + iv.length);
  return out;
}

const decryptErr = () => Object.assign(
  new Error('VAULT_DECRYPT_FAILED: 口令错误或数据被篡改'),
  { code: 'VAULT_DECRYPT_FAILED' },
);

export async function unseal(key, blob) {
  const b = blob instanceof Uint8Array ? blob : new Uint8Array(blob ?? []);
  if (b.length < HEADER.length + 12 + 16) throw decryptErr();
  for (let i = 0; i < HEADER.length; i += 1) if (b[i] !== HEADER[i]) throw decryptErr();
  const iv = b.slice(HEADER.length, HEADER.length + 12);
  const ct = b.slice(HEADER.length + 12);
  try {
    return new Uint8Array(await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv, additionalData: HEADER, tagLength: 128 }, key, ct,
    ));
  } catch { throw decryptErr(); }
}

export async function makeVerifier(key) { return toB64(await seal(key, VERIFIER_PLAIN)); }

export async function checkVerifier(key, verifierB64) {
  try {
    const p = await unseal(key, fromB64(verifierB64));
    if (p.length !== VERIFIER_PLAIN.length) return false;
    return VERIFIER_PLAIN.every((v, i) => v === p[i]);
  } catch { return false; }
}

export const bytesEqual = (a, b) => a instanceof Uint8Array && b instanceof Uint8Array
  && a.length === b.length && a.every((v, i) => v === b[i]);
