// E2E 公共辅助：应用现在必须先解锁账本，所有浏览器脚本都要走这里。
//
// 注意：这不是「绕过登录的后门」。辅助函数仍然通过正规 API 创建账本、用真实口令
// 走 UI 解锁；只是把重复的填表动作抽出来。注入数据时用派生出来的 CryptoKey
// 经 IdbSlotStore.commit() 加密写入，和真实写入路径完全一致。
import { sleep } from './cdp.mjs';

export const VAULT_NAME = 'E2E 账本';
export const VAULT_PASS = 'E2E-Str0ng!Pass-2026';

/** 页面里创建账本 + （可选）加密注入一份已有的 SQLite 字节 */
export async function seedVault(A, { b64 = null, schemaVersion = 3, name = VAULT_NAME, pass = VAULT_PASS } = {}) {
  return A.evalx(`(async () => {
    const reg = await import(new URL('./src/vault/registry.mjs', document.querySelector('script[type=module]').src).href).catch(() => import(new URL('../src/vault/registry.mjs', document.querySelector('script[type=module]').src).href));
    const { IdbSlotStore } = await import(new URL('./idb-slots.mjs', document.querySelector('script[type=module]').src).href);
    const r = await reg.createVault({ name: ${JSON.stringify(name)}, passphrase: ${JSON.stringify(pass)} });
    let injected = false;
    if (${b64 ? 'true' : 'false'}) {
      const bin = Uint8Array.from(atob(${JSON.stringify(b64 || '')}), c => c.charCodeAt(0));
      const slots = new IdbSlotStore({ vaultId: r.vaultId, key: r.key });
      await slots.commit(bin, { schemaVersion: ${schemaVersion} });
      injected = true;
    }
    return { vaultId: r.vaultId, injected };
  })()`);
}

/** 在锁屏上填口令并解锁，等到 __appReady */
export async function unlockThroughUi(A, { pass = VAULT_PASS, timeout = 15000 } = {}) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const hasPass = await A.evalx("!!document.getElementById('vPass')");
    if (hasPass) break;
    await sleep(150);
  }
  const ok = await A.evalx(`(() => {
    const p = document.getElementById('vPass');
    const b = document.getElementById('vSubmit');
    if (!p || !b) return false;
    p.value = ${JSON.stringify(pass)};
    p.dispatchEvent(new Event('input'));
    b.click();
    return true;
  })()`);
  if (!ok) throw new Error('锁屏上没有找到口令输入框/解锁按钮');
  await A.ready();
  return true;
}

/** 通过 UI 创建第一个账本（用于「完全真人路径」的脚本） */
export async function createVaultThroughUi(A, { name = VAULT_NAME, pass = VAULT_PASS } = {}) {
  const ok = await A.evalx(`(() => {
    const n = document.getElementById('vName');
    const p1 = document.getElementById('vPass1');
    const p2 = document.getElementById('vPass2');
    const b = document.getElementById('vSubmit');
    if (!n || !p1 || !p2 || !b) return false;
    n.value = ${JSON.stringify(name)};
    p1.value = ${JSON.stringify(pass)};
    p2.value = ${JSON.stringify(pass)};
    p1.dispatchEvent(new Event('input'));
    b.click();
    return true;
  })()`);
  if (!ok) throw new Error('锁屏上没有找到创建账本表单');
  await A.ready();
  return true;
}

/**
 * 一键准备一个干净的、已解锁的应用。
 * @param {object} A CDP 实例
 * @param {{b64?:string, schemaVersion?:number, url:string}} opts b64 为要注入的 SQLite 明文字节（base64）
 */
export async function prepareApp(A, { b64 = null, schemaVersion = 3, url } = {}) {
  if (!url) throw new Error('prepareApp 需要 url');
  const origin = new URL(url).origin;
  await A.send('Storage.clearDataForOrigin', { origin, storageTypes: 'all' });
  await A.goto(url);                       // 先建立同源 IndexedDB，应用会停在锁屏
  await seedVault(A, { b64, schemaVersion });
  await A.goto(url);                       // 重新渲染锁屏，显示刚建的账本
  await unlockThroughUi(A);
  const err = await A.evalx('String(window.__appError||"")');
  if (err) throw new Error(`解锁后启动失败：${err}`);
  return true;
}

/** 读取 IndexedDB 里所有键与记录形状（用于「落盘无明文」断言） */
export async function inspectStorage(A) {  return A.evalx(`(async () => {
    const db = await new Promise((res, rej) => {
      const r = indexedDB.open('bookslite', 1);
      r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
    });
    const out = await new Promise((res, rej) => {
      const tx = db.transaction('kv', 'readonly');
      const s = tx.objectStore('kv');
      const kr = s.getAllKeys(); const vr = s.getAll();
      tx.oncomplete = () => res({ keys: kr.result, vals: vr.result });
      tx.onerror = () => rej(tx.error);
    });
    const b64 = (u8) => { let s = ''; const C = 0x8000;
      for (let i = 0; i < u8.length; i += C) s += String.fromCharCode.apply(null, u8.subarray(i, i + C));
      return btoa(s); };
    return out.keys.map((k, i) => {
      const v = out.vals[i];
      return {
        key: String(k),
        hasPlainBytes: !!v?.bytes,
        blobB64: v?.blob ? b64(v.blob instanceof Uint8Array ? v.blob : new Uint8Array(v.blob)) : null,
        hasPassword: JSON.stringify(v ?? {}).includes(${JSON.stringify(VAULT_PASS)}),
      };
    });
  })()`);
}

/**
 * 用已知口令把当前账本的槽/快照**解密后**读回 Node，供迁移类测试核对明文字节。
 * 返回 { vaults, records: [{key, blobB64, plainB64?|null, corrupt, ...}] }。
 */
export async function readVaultState(A, { pass = VAULT_PASS } = {}) {
  return A.evalx(`(async () => {
    const reg = await import(new URL('./src/vault/registry.mjs', document.querySelector('script[type=module]').src).href).catch(() => import(new URL('../src/vault/registry.mjs', document.querySelector('script[type=module]').src).href));
    const cr = await import(new URL('./src/vault/crypto.mjs', document.querySelector('script[type=module]').src).href).catch(() => import(new URL('../src/vault/crypto.mjs', document.querySelector('script[type=module]').src).href));
    const db = await new Promise((res, rej) => {
      const r = indexedDB.open('bookslite', 1);
      r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
    });
    const all = await new Promise((res, rej) => {
      const tx = db.transaction('kv', 'readonly'); const s = tx.objectStore('kv');
      const kr = s.getAllKeys(); const vr = s.getAll();
      tx.oncomplete = () => res({ keys: kr.result, vals: vr.result });
      tx.onerror = () => rej(tx.error);
    });
    const vaults = await reg.listVaults();
    const v0 = vaults[0];
    let key = null;
    if (v0) key = await cr.deriveVaultKey(${JSON.stringify(pass)}, cr.fromB64(v0.saltB64), v0.kdfIterations);
    const b64 = (u8) => { let s = ''; const C = 0x8000;
      for (let i = 0; i < u8.length; i += C) s += String.fromCharCode.apply(null, u8.subarray(i, i + C));
      return btoa(s); };
    const records = [];
    for (let i = 0; i < all.keys.length; i += 1) {
      const k = String(all.keys[i]); const v = all.vals[i];
      const rec = { key: k, hasPlainBytes: !!v?.bytes,
        checksum: v?.checksum ?? null, schemaVersion: v?.schemaVersion ?? null,
        label: v?.label ?? null, atUtc: v?.atUtc ?? null,
        blobB64: v?.blob ? b64(v.blob instanceof Uint8Array ? v.blob : new Uint8Array(v.blob)) : null,
        plainB64: null, plainBytesB64: v?.bytes ? b64(v.bytes) : null };
      if (rec.blobB64 && key) {
        try { rec.plainB64 = b64(await cr.unseal(key, cr.fromB64(rec.blobB64))); }
        catch { rec.corrupt = true; }
      }
      records.push(rec);
    }
    return { vaults, records };
  })()`);
}
