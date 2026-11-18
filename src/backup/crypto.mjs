// 备份容器：BLBK1 自有格式（WebCrypto AES-GCM + PBKDF2）
// 布局：'BLBK1'(5B) | uint32BE(headerLen) | headerJSON(utf8, 作为 AAD) | ciphertext(含 GCM tag)
// 安全属性：AEAD 认证完整性 + 口令派生 + 头部绑定；checksum 不替代认证标签。
export const MAGIC = 'BLBK1';
export const KDF_ITERATIONS = 210_000;
export const MIN_PASSPHRASE = 8;

const COMMON = new Set([
  '12345678','123456789','1234567890','password','password1','passw0rd','qwertyui','qwerty123',
  'abc12345','admin123','iloveyou','11111111','88888888','66666666','00000000','bookslite','ledger123',
]);

/** 口令强度：weak / ok / strong（长度 + 字符集粗估，不引第三方库） */
export function passphraseStrength(p) {
  const s = String(p || '');
  if (s.length < MIN_PASSPHRASE) return 'weak';
  const classes = [/[a-z]/, /[A-Z]/, /\d/, /[^A-Za-z0-9]/].filter((re) => re.test(s)).length;
  if (COMMON.has(s.toLowerCase())) return 'weak';
  if (s.length >= 12 && classes >= 3) return 'strong';
  if (s.length >= 10 && classes >= 2) return 'ok';
  return classes >= 2 ? 'ok' : 'weak';
}

export function assertPassphrase(p) {
  const s = String(p || '');
  if (s.length < MIN_PASSPHRASE) throw err('BACKUP_WEAK_PASSPHRASE', `need >=${MIN_PASSPHRASE} chars`);
  if (/^\d+$/.test(s)) throw err('BACKUP_WEAK_PASSPHRASE', 'digits only');
  if (COMMON.has(s.toLowerCase())) throw err('BACKUP_WEAK_PASSPHRASE', 'too common');
  if (new Set(s).size <= 2) throw err('BACKUP_WEAK_PASSPHRASE', 'too repetitive');
}

const enc = new TextEncoder();
const dec = new TextDecoder();

const err = (code, msg) => Object.assign(new Error(`${code}: ${msg || code}`), { code });

function toB64(bytes) {
  const a = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let s = '';
  for (let i = 0; i < a.length; i += 0x8000) s += String.fromCharCode(...a.subarray(i, i + 0x8000));
  return btoa(s);
}

function fromB64(str) {
  const bin = atob(str);
  const a = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) a[i] = bin.charCodeAt(i);
  return a;
}

async function deriveKey(passphrase, salt, iterations) {
  assertPassphrase(passphrase);
  const base = await crypto.subtle.importKey('raw', enc.encode(String(passphrase)), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations, hash: 'SHA-256' },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

/** 创建加密备份，返回 Uint8Array */
export async function createBackup(snapshot, passphrase, { schemaVersion = 1, counts = {}, now = new Date(), iterations = KDF_ITERATIONS } = {}) {
  const bytes = snapshot instanceof Uint8Array ? snapshot : new Uint8Array(snapshot);
  if (!bytes.byteLength) throw err('BACKUP_EMPTY', 'empty snapshot');
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));

  const header = {
    format: MAGIC,
    formatVersion: 1,
    schemaVersion,
    createdAtUtc: now.toISOString(),
    kdf: { alg: 'PBKDF2', hash: 'SHA-256', iterations, salt: toB64(salt) },
    cipher: { alg: 'AES-GCM', iv: toB64(iv) },
    payload: { kind: 'sqlite', bytes: bytes.byteLength, counts },
  };
  const headerBytes = enc.encode(JSON.stringify(header));
  const key = await deriveKey(passphrase, salt, iterations);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: headerBytes }, key, bytes));

  const out = new Uint8Array(MAGIC.length + 4 + headerBytes.length + ct.length);
  out.set(enc.encode(MAGIC), 0);
  new DataView(out.buffer).setUint32(MAGIC.length, headerBytes.length, false);
  out.set(headerBytes, MAGIC.length + 4);
  out.set(ct, MAGIC.length + 4 + headerBytes.length);
  return out;
}

/** 只读解析头部（不解密），用于恢复前展示元数据 */
export function readBackupHeader(bytes) {
  const a = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (a.byteLength < MAGIC.length + 4 + 2) throw err('BACKUP_FORMAT', 'too short');
  const magic = dec.decode(a.subarray(0, MAGIC.length));
  if (magic !== MAGIC) throw err('BACKUP_FORMAT', 'bad magic');
  const len = new DataView(a.buffer, a.byteOffset).getUint32(MAGIC.length, false);
  if (len <= 0 || MAGIC.length + 4 + len > a.byteLength) throw err('BACKUP_FORMAT', 'bad header length');
  let header;
  try {
    header = JSON.parse(dec.decode(a.subarray(MAGIC.length + 4, MAGIC.length + 4 + len)));
  } catch {
    throw err('BACKUP_FORMAT', 'bad header json');
  }
  if (header.format !== MAGIC) throw err('BACKUP_FORMAT', 'header format mismatch');
  return { header, headerBytes: a.subarray(MAGIC.length + 4, MAGIC.length + 4 + len), ciphertext: a.subarray(MAGIC.length + 4 + len) };
}

/** 解密并校验；返回 { snapshot, header } */
export async function openBackup(bytes, passphrase, { appSchemaVersion = 99 } = {}) {
  const { header, headerBytes, ciphertext } = readBackupHeader(bytes);
  if (Number(header.schemaVersion) > appSchemaVersion) {
    throw err('BACKUP_VERSION_NEWER', `backup v${header.schemaVersion} > app v${appSchemaVersion}`);
  }
  if (header.payload?.bytes + 16 !== ciphertext.byteLength) throw err('BACKUP_TAMPERED', 'length mismatch');

  const salt = fromB64(header.kdf.salt);
  const iv = fromB64(header.cipher.iv);
  const key = await deriveKey(passphrase, salt, header.kdf.iterations);
  let plain;
  try {
    plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData: headerBytes }, key, ciphertext);
  } catch {
    throw err('BACKUP_DECRYPT_FAILED', 'wrong passphrase or tampered file');
  }
  const snapshot = new Uint8Array(plain);
  if (snapshot.byteLength !== header.payload.bytes) throw err('BACKUP_TAMPERED', 'plain length mismatch');
  return { snapshot, header };
}
