// 服务器账本注册：与 src/vault/registry.mjs 同接口，但元数据存自托管服务。
// 密钥仍由口令在本地派生；服务端只收 salt / verifier / 密文槽。
import {
  VAULT_KDF_ITERATIONS, passphraseIssue, randomSalt, toB64,
  deriveVaultKey, makeVerifier, checkVerifier,
} from '../src/vault/crypto.mjs';
import { serverApi } from './server-api.mjs';

const err = (code, message = code) => Object.assign(new Error(`${code}: ${message}`), { code });
const newId = () => `v_${Date.now().toString(36)}_${crypto.randomUUID().slice(0, 8)}`;

export async function listVaults() {
  const list = await serverApi.listVaults();
  return [...list].sort((a, b) => String(a.createdAtUtc).localeCompare(String(b.createdAtUtc)));
}
export async function getVault(id) { return (await listVaults()).find((v) => v.id === id) ?? null; }
export async function hasLegacyData() { return false; }
export async function adoptLegacy() { return false; }

export async function createVault({ name, passphrase, now = new Date() } = {}) {
  const n = String(name ?? '').trim();
  if (!n) throw err('VAULT_NAME_REQUIRED');
  if (n.length > 40) throw err('VAULT_NAME_TOO_LONG');
  const issue = passphraseIssue(passphrase);
  if (issue) throw err(issue);
  const existing = await listVaults();
  if (existing.some((v) => v.name.toLowerCase() === n.toLowerCase())) throw err('VAULT_NAME_TAKEN');
  const salt = randomSalt();
  const key = await deriveVaultKey(passphrase, salt, VAULT_KDF_ITERATIONS);
  const vault = {
    id: newId(), name: n, saltB64: toB64(salt),
    verifierB64: await makeVerifier(key), kdfIterations: VAULT_KDF_ITERATIONS,
    createdAtUtc: now.toISOString(), format: 1,
  };
  await serverApi.createVault(vault);
  return { vault, vaultId: vault.id, key };
}

export async function unlockVault(id, passphrase) {
  const vault = await getVault(id);
  if (!vault) throw err('VAULT_WRONG_PASSPHRASE');
  const key = await deriveVaultKey(passphrase, Uint8Array.from(atob(vault.saltB64), (c) => c.charCodeAt(0)), vault.kdfIterations);
  if (!(await checkVerifier(key, vault.verifierB64))) throw err('VAULT_WRONG_PASSPHRASE');
  return { vault, vaultId: vault.id, key };
}

export async function renameVault(id, name) { return serverApi.renameVault(id, name); }
export async function deleteVault(id) { return serverApi.deleteVault(id); }
