// 账本注册选择层：本地/模拟模式用本地注册；真实服务器模式用服务端注册。
import * as local from '../src/vault/registry.mjs';
import * as remote from './server-vault-registry.mjs';
import { currentStorageMode } from './storage-location.mjs';
import { MODE_SERVER } from '../src/storage-mode.mjs';

const active = () => (currentStorageMode() === MODE_SERVER ? remote : local);

export const listVaults = (...a) => active().listVaults(...a);
export const getVault = (...a) => active().getVault(...a);
export const createVault = (...a) => active().createVault(...a);
export const unlockVault = (...a) => active().unlockVault(...a);
export const renameVault = (...a) => active().renameVault(...a);
export const deleteVault = (...a) => active().deleteVault(...a);
export const hasLegacyData = (...a) => active().hasLegacyData(...a);
export const adoptLegacy = (...a) => active().adoptLegacy(...a);
