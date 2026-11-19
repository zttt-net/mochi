# M2 完成报告：迁移 up/down 与加密备份恢复

**日期**：2026-11-14
**范围**：schema v2 迁移与回滚演练；AES-GCM 加密备份；口令恢复；跨设备恢复；失败保护
**依赖**：M1 的 SQL.js 存储、A/B 双槽、迁移注册表

---

## 1. 交付文件

| 文件 | 作用 |
|---|---|
| `src/db/schema/v2.sql` | v2：`txn.external_ref` + `idx_txn_month_cat(txn_date, category_id)` |
| `src/db/schema/v2.down.sql` | v2 降级：删索引 + 删列，**保留数据行** |
| `src/db/migrations.mjs` | 注册 v2；`LATEST_VERSION`；`plan(from,to)` 支持多步与回滚 |
| `src/backup/crypto.mjs` | BLBK1 容器：PBKDF2-SHA256(210k) + AES-GCM，头部作为 AAD |
| `src/backup/restore.mjs` | 恢复编排：解密→校验→写备用槽→切指针；失败不动旧库 |
| `web/data.mjs` | `exportBackup/restoreBackup`；恢复后重新载入内存镜像 |
| `web/app.mjs`（数据页） | 创建备份（下载 `.blbk`）、选择文件恢复、口令校验、结果提示 |
| `tests/m2-migration.test.mjs` | v1→v2→v1 往返、数据保留、顺序依赖 |
| `tests/m2-restore.test.mjs` | 成功切换、错口令不写、校验失败不切换、高版本拒绝 |

## 2. 备份格式（BLBK1）

```
'BLBK1' (5B) | uint32BE(headerLen) | headerJSON(utf8, AAD) | ciphertext(含 GCM tag)
header = {
  format:'BLBK1', formatVersion:1, schemaVersion:2, createdAtUtc,
  kdf:{alg:'PBKDF2', hash:'SHA-256', iterations:210000, salt:b64},
  cipher:{alg:'AES-GCM', iv:b64},
  payload:{kind:'sqlite', bytes:N, counts:{accounts,categories,txns}}
}
```

- **安全属性**：AEAD 认证完整性（篡改 1 字节即失败）、头部绑定（改 schemaVersion/参数即失败）、口令派生。
- **checksum 不参与安全判定**：认证由 GCM tag 承担。
- **不兼容旧版**：源端 `BLENC1`/Fernet 包无法解密；旧数据需先在旧版导出明文包，再导入并重导。

## 3. 恢复流程与失败保护

```
选择 .blbk + 口令
  → 解析头部（版本 > 当前 → 拒绝，不触碰存储）
  → PBKDF2 派生 → AES-GCM 解密（失败 → 口令错误或篡改，不触碰存储）
  → PRAGMA integrity_check（失败 → 拒绝）
  → 版本必须等于当前（低于当前 → 拒绝，避免降级踩坑）
  → 写入备用槽 → 原子切换 meta 指针
  → 重载内存镜像
```

任一步失败：**指针不变，原库可继续记账**。

## 4. 验证结果

```
npm run verify:schema  → 26 项断言（含 v2 up/down、数据保留）全绿
npm test               → 43 项（v2 往返、备份 7、恢复 4、口令策略 2）全绿
tools/ui-verify.mjs    → 18 项端到端全绿（含旧备份升级、双标签只读），A/B/第二标签控制台 0 错误
```

端到端实测（两个独立浏览器 profile 模拟两台设备）：

| 步骤 | 结果 |
|---|---|
| 设备 A 载入演示 + 记一笔 66.66 | 支出 ¥231.16 |
| 刷新页面 | 仍 ¥231.16 |
| 创建加密备份 | 下载 `ledger-*.blbk`，魔数 `BLBK1` |
| **关闭并重启浏览器**（同 profile） | 仍 ¥231.16、5 条最近记录 |
| 设备 B（空库）恢复同一备份 | 提示「恢复完成 · 6 txns」，支出 ¥231.16 |
| 篡改 1 字节后恢复 | 拒绝（`BACKUP_DECRYPT_FAILED`），设备 B 数据仍 ¥231.16 |

## 5. 已知限制（需你确认后决定是否本期解决）

1. **未实现字段级加密（K_db）**：因此备份包内是整库密文，恢复不需要 `K_db→K_bk` 二次转换。计划中的 D5 两步流程要等 P-34 字段级加密落地；当前跨设备恢复已验证可用。
2. **已支持旧备份自动升级**：低版本备份在候选库上跑 up 迁移后再提交；高版本仍拒绝；`user_version=0` 拒绝。仅支持「向后兼容」的迁移，不可逆迁移需显式声明不支持。
3. **口令策略已收紧**：≥8 位，拒绝纯数字/常见口令/重复字符，输入时给弱/中/强提示；仍无找回。
4. **已加备份提醒**：首页横幅在「从未备份且 ≥10 笔」或「14 天未备份且有新账单」时出现，可稍后 3 天；仍无自动备份。
5. **未做 v18 真实库导入工具**（`tools/v18_import.py`）：按 P-04 决定「MVP 不迁移旧库」，故未实现。
