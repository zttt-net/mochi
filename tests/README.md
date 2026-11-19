# 随包测试

这个发布包里带的是**单元测试与脱敏夹具**，用来验证加密、Schema、导入、导出、备份恢复等关键路径。

## 运行

```bash
# 包内已带 package.json；首次需要安装依赖（sql.js）
npm install --omit=dev

# 全部单元测试（约 186 项，与发布门禁一致）
node --test tests/*.test.mjs
```

测试不需要浏览器，也不读写真实账本；夹具在 `tests/fixtures/`，全是合成数据。

## E2E

仓库里另有 `tools/ui-*-verify.mjs`、`tools/desktop-smoke.mjs` 等浏览器/Electron 端到端脚本，
它们依赖开发工具链，不随发布包分发。需要复跑完整 E2E 请从源码仓库操作。

## 重点覆盖

- `vault.test.mjs`：AES-GCM-256、错口令/篡改/截断、PBKDF2 参数、容器版本
- `migrations.test.mjs` / `m2-*.test.mjs`：schema v1→v3 双向迁移与双槽升级
- `import-*.test.mjs`：支付宝 / 微信 / 银行 CSV/XLSX 解析与归一化
- `export.test.mjs`：CSV / XLSX 导出与读回
- `analysis.test.mjs`：月度统计、类别下钻、退款/支出净额
