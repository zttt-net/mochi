# 麻薯账本（Mochi）Web 版 v0.8.0 发布说明

**发布日期**：2026-11-18
**性质**：minor —— 首个包含统一整合新功能的 Web 发布版。
**产物**：`releases/mochi-ledger-web-0.8.0.zip`（1,232,103 B）
**SHA256**：`632574b62ed4dbd64353fe727f6b802bccd624eccd9e61255f09f2c42c31a778`
**源提交**：`9c49ebf` · tag `v0.8.0-web`

## 新增
- 登录页账本名下拉框；单账本时禁用并给出提示。
- 「记住账本名」开关：默认关闭，只在本机保存 `vaultId`，不保存名称/口令，可随时取消。
- 口令显示 / 隐藏切换，带 `aria-pressed`。
- `bl-*` 组件库（8 个 light DOM 自定义元素）+ 示例页；分析页接入储蓄率进度条、账户徽标与空态。
- PWA manifest 与移动适配样式（来自另一模型输出，已与组件库样式合并去重）。

## 兼容性
- 本地库结构仍是 schema v3，与 v0.7.1 的 `.blbk` 备份互通。
- `resources/downloads/` 里的 v0.7.1 桌面 exe 早于本次整合，**不含新功能**；桌面版需另行重建。

## 验证
- `npm run gate`：186/186。
- `npm run verify:release`：`problems: []`、`dirty: false`。
- `npm run smoke:release`：7/7（创建账本、记账、导入解析、CSV/XLSX 导出读回、0 未捕获异常）。
- 统一站点真机回归：10/10。
