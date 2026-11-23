// 本地账号 UI 适配：把「切换/新建账套」意图落到不透明待处理项，再重载进入锁屏。
// 重载会丢弃内存密钥，因此切换必须重新输入目标账套口令，绝不跨账套复用密钥。
import * as reg from '../src/vault/registry.mjs';
import { prefs } from './platform.mjs';
import {
  internalAccountView, externalAccountView,
  PENDING_TARGET_KEY, PENDING_MODE_KEY, pendingSwitch, pendingCreate,
} from '../src/local-account.mjs';

export async function accountViews(activeId = '') {
  const vaults = await reg.listVaults();
  return {
    internal: internalAccountView(vaults, activeId),
    external: externalAccountView(vaults),
  };
}

/** 读取并清空待处理项；只在首次进入锁屏时调用一次。 */
export function takePendingAccountAction() {
  const target = prefs.get(PENDING_TARGET_KEY) || '';
  const mode = prefs.get(PENDING_MODE_KEY) || '';
  prefs.remove(PENDING_TARGET_KEY);
  prefs.remove(PENDING_MODE_KEY);
  return { target, mode };
}

export function requestVaultSwitch(id) {
  for (const [k, v] of Object.entries(pendingSwitch(id))) prefs.set(k, v);
  prefs.remove(PENDING_MODE_KEY);
  location.reload();
}

export function requestVaultCreate() {
  for (const [k, v] of Object.entries(pendingCreate())) prefs.set(k, v);
  prefs.remove(PENDING_TARGET_KEY);
  location.reload();
}
