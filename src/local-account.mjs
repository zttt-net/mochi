// 本地账号与账套（vault）投影：纯计算，不碰 IndexedDB、不碰平台 API。
//
// 隐私边界：
//   * 内部投影（internalAccountView）只在解锁后的应用 UI 使用，能看到「本机用户」与账套名。
//   * 外部投影（externalAccountView）给诊断/系统信息/任何应用外消费者使用，
//     只有不透明 ref、创建时间与数量，**绝不包含账套名或账号显示名**。
export const LOCAL_ACCOUNT = Object.freeze({
  id: 'local',
  internalName: '本机用户',
});

// 待切换目标只存账套 id / 模式，不存名称、口令或密钥。
export const PENDING_TARGET_KEY = 'bl.localAccount.pendingTarget';
export const PENDING_MODE_KEY = 'bl.localAccount.pendingMode';

const refFor = (id) => `vlt_${String(id ?? '').slice(-8)}`;

/** 应用内部视图：包含账号显示名与账套名。调用方必须只把它渲染到解锁后的内部界面。 */
export function internalAccountView(vaults, activeId = '') {
  return {
    account: { ...LOCAL_ACCOUNT },
    vaults: (Array.isArray(vaults) ? vaults : []).map((v) => ({
      id: v.id,
      ref: refFor(v.id),
      name: String(v.name ?? ''),
      createdAtUtc: v.createdAtUtc || '',
      active: v.id === activeId,
    })),
  };
}

/** 应用外部视图：不含任何账套名或账号显示名，可安全用于系统信息/诊断出口。 */
export function externalAccountView(vaults) {
  const list = Array.isArray(vaults) ? vaults : [];
  return {
    accountId: LOCAL_ACCOUNT.id,
    vaultCount: list.length,
    vaults: list.map((v) => ({ ref: refFor(v.id), createdAtUtc: v.createdAtUtc || '' })),
  };
}

/** 切换/新建只生成不透明目标；名称不进入 localStorage。 */
export function pendingSwitch(id) {
  return { [PENDING_TARGET_KEY]: String(id ?? '') };
}
export function pendingCreate() {
  return { [PENDING_MODE_KEY]: 'create' };
}
