# V1 账本锁屏与本地加密 · 设计说明

> 状态：已实现（v0.5.0）。**本地库结构仍是 schema v3，没有 schema 变更**；
> 变的是 IndexedDB 里的数据格式（明文 → LVLT1 密文 + 按账本命名空间隔离）。

## 1. 为什么不是「加个登录框」

只做界面拦截等于假安全：账目以明文 SQLite 字节存在 IndexedDB，任何人打开 DevTools
读 `kv` 就能拿到全部数据。因此本版把**口令真正用于加密整库**：

```
口令 ──PBKDF2(随机 salt, 210k, SHA-256)──> AES-GCM-256 密钥（只在内存）
                                              │
SQLite 字节 ─────────── seal(LVLT1) ─────────> IndexedDB（密文）
```

不解锁时磁盘上没有任何明文账目。用户名不参与密钥派生（改名字不会锁死数据）。

## 2. 容器格式 LVLT1

| 偏移 | 长度 | 内容 |
|---|---|---|
| 0..5 | 6 | `LVLT1` + 版本 `0x01`，同时作为 AES-GCM 的 AAD |
| 6..17 | 12 | 随机 IV（每次 seal 都重新生成） |
| 18.. | n+16 | AES-GCM-256 密文 + 16 字节 tag |

- 头部绑定为 AAD：改 magic/version 会导致解密失败
- 篡改密文 / IV / tag / 截断都会被 GCM 拒绝，抛 `VAULT_DECRYPT_FAILED`
- `checksum` 算在**密文**上，不泄漏明文哈希
- 不存口令、不存口令哈希；只存 `verifier` = `seal(key, 固定明文)`，解锁时尝试解密判定口令对错

## 3. IndexedDB 键布局

| 键 | 内容 | 是否加密 |
|---|---|---|
| `vaults` | `[{id, name, saltB64, verifierB64, kdfIterations, createdAtUtc, format}]` | 否（不含账目与口令） |
| `<vaultId>:meta` | `{activeSlot, seq, checksum, schemaVersion, utcCommittedAt}` | 否（不含账目） |
| `<vaultId>:slot:A` / `:B` | `{blob, checksum, schemaVersion}` | **是** |
| `<vaultId>:safety:<key>` | `{blob, checksum, label, schemaVersion, atUtc}` | **是** |

A/B 双槽 + 原子切 `meta` 指针的语义不变；`web/data.mjs` 的所有写路径
（记账 / 导入 / 导出批次 / schema 迁移 / 备份恢复）都经 `flush() → slots.commit()` 自动加密。

## 4. 多账本

- 每个账本有独立随机 salt、独立派生密钥、独立命名空间
- 登录页用**下拉框**选账本（用户名即账本名），可新建 / 改名 / 删除 / 切换；只有一个账本时下拉禁用并给出提示
- 删除账本需输入该账本口令二次确认；删除后槽与安全快照全部清除，**不可恢复**
- 改名只改 `vaults` 里的显示名，不动密钥、不动数据

### 4.1 「记住账本名」

- 登录页有一个 `记住账本名` 勾选框，**默认不勾选**：本应用的姿态是不静默持久化任何东西
- 勾选后写入 `localStorage['bookslite.vault.pick'] = {"id":"<vaultId>"}`，**只有 id**：
  不存账本名（改名后 id 仍是稳定标识，显示时实时从 `vaults` 读最新名称）、不存口令、不存 salt
- 下次打开自动选中该账本；勾选状态下切换下拉会立刻更新记录；取消勾选立刻删除
- 若记住的账本被删除，登录页会静默清掉这条记录并回落到第一个账本（不弹提示，避免噪音）
- `localStorage` 不可用（隐私模式 / 配额满）时降级为「不记住」，不影响解锁

## 5. 生命周期

```
打开 / 刷新 ──> 锁屏（requireVault）
                  │ 选账本 + 输口令
                  ├─ 新建：createVault →（若有旧明文数据）adoptLegacy
                  └─ 解锁：unlockVault（校验 verifier）
                  ▼
             {vaultId, CryptoKey} 只在内存
                  ▼
       store.init({vaultId, key}) → 解密槽 → SQL.js → loadMirror → 渲染
                  ▼
       「立即锁定」/ 切换 / 关闭标签 / 刷新 = 丢弃内存密钥 = 重新上锁
```

- 每个标签页**独立解锁**；密钥不写 localStorage、不写 sessionStorage、不跨标签传递
- 第二个标签解锁后仍受既有 `LeaderLock` 约束进入只读模式

## 6. 从 0.4.0 升级（旧明文自动收编）

检测条件：无 `vaults` 键但存在旧的无前缀 `meta`。创建第一个账本时 `adoptLegacy()`：

1. 逐条读出旧 `slot:A/B`、`safety:*` 的明文字节
2. 用新账本密钥 `seal()` 后写到 `<vaultId>:` 命名空间，checksum 改算密文
3. 沿用旧 `meta.activeSlot` / `seq` 写 `<vaultId>:meta`，checksum 指向新活动槽密文
4. 成功后删除旧的无前缀明文键

`adoptLegacy()` 判断的是「旧 `meta` 还在」，**不是** `hasLegacyData()`——因为
`createVault()` 已经写入 `vaults`，那时后者会返回 false，旧数据会被静默漏掉。

> 注意：浏览器删除 IndexedDB 记录后，底层存储页是否残留无法由 JS 保证安全擦除。
> 对高敏感场景，建议在升级后导出加密备份、清除站点数据、再从备份恢复一次。

## 7. 口令策略与「没有后门」

- 至少 8 位；拒绝纯数字、全重复字符、常见弱口令
- `PBKDF2 210,000` 次迭代（与备份容器同量级）
- **忘记口令没有任何找回途径**：只能用已有 `.blbk` 备份（用备份口令）恢复，
  或删除该账本重来。应用在创建页明确提示这一点
- 攻击者拿到 IndexedDB 仍可做离线口令爆破，210k 迭代只是把成本抬高；
  这不是服务端限流，弱口令依然危险

## 8. 验证

| 项目 | 位置 | 结果 |
|---|---|---|
| 加密原语（错口令 / 篡改 / 截断 / 随机 IV / verifier） | `tests/vault.test.mjs` | 9/9 |
| 锁屏、多账本隔离、落盘无明文、刷新上锁、旧明文收编 | `tools/ui-vault-verify.mjs` | 12/12 |
| 账本名下拉 / 记住开关 / 口令显示切换（本次源码合并起） | `tools/ui-vault-verify.mjs` 第 11 步 | 通过 |
| 1 万笔性能（解锁 132ms + 启动 483ms） | `tools/analysis-bench.mjs` | p95 657ms < 1500ms |

`navigationStart → ready` 现在包含「等人输口令」的时间，不再作为性能指标；
判定改用 `__vaultUnlockMs + __appInitMs`，详见 bench 报告。

## 9. 已知限制

- 多标签各自解锁（不共享密钥），比旧版多一步
- 无法在浏览器里安全擦除旧明文数据的物理残留
- 锁屏界面暂不提供语言切换（沿用上次设置的语言；进入应用后可切）
- 断网冷启动（M6 PWA）、Android/iOS 打包（M7）仍未实现
