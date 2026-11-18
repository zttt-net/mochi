// 恢复编排：解密 -> 校验 -> 写入备用槽 -> 切指针。任一步失败，指针不变。
import { openBackup } from './crypto.mjs';

const err = (code, msg) => Object.assign(new Error(`${code}: ${msg || code}`), { code });

/**
 * @param {object} p
 * @param {Uint8Array} p.bytes 备份文件
 * @param {string} p.passphrase
 * @param {{meta:Function, commit:Function}} p.slots 异步槽存储
 * @param {number} p.appSchemaVersion
 * @param {(snapshot:Uint8Array)=>Promise<boolean>} [p.verify] 完整性校验（如 PRAGMA integrity_check）
 */
export async function restoreIntoSlots({ bytes, passphrase, slots, appSchemaVersion, verify }) {
  const { snapshot, header } = await openBackup(bytes, passphrase, { appSchemaVersion });
  if (header.payload?.kind !== 'sqlite') throw err('BACKUP_KIND', 'not a sqlite snapshot');
  if (typeof verify === 'function') {
    const ok = await verify(snapshot);
    if (!ok) throw err('BACKUP_INTEGRITY', 'snapshot failed integrity check');
  }

  const before = await slots.meta();
  await slots.commit(snapshot, { schemaVersion: Number(header.schemaVersion) || 1 });
  const after = await slots.meta();

  if (!after || after.activeSlot === before?.activeSlot) {
    throw err('BACKUP_COMMIT_FAILED', 'pointer did not switch');
  }
  return { header, snapshot, before, after, switched: true };
}
