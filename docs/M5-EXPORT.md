# M5 导出：格式规格、数据流与安全边界

> 结论前置：导出**只产生明文文件**（CSV / XLSX），全程在本地生成，**不发任何网络请求**；文件含完整金额与账户名，UI 上固定提示「请自行保管」。

---

## 1. 范围

| 做什么 | 说明 |
|---|---|
| 两种格式 | CSV（UTF-8 BOM + CRLF）、XLSX（自研写入，零第三方依赖） |
| 三种筛选 | 月份、账户（含转入/转出两侧）、分类（选父分类自动带子分类） |
| 含已删除 | 默认关闭；勾选后把软删除的账目也导出来（对账/审计场景） |
| 批次记录 | 每次成功导出写 `export_batch`（批次号、格式、行数、筛选条件快照） |
| 只读标签 | 允许导出，但**不写批次**（只读标签不该产生任何写入），toast 明确告知 |
| 明文警示 | 面板固定提示；不进日志、不弹二次确认（避免打扰高频导出） |

### 不做什么

| 不做的能力 | 原因 |
|---|---|
| PDF 导出 | 版式渲染是另一个量级的工作，且个人记账的真实需求是"能被 Excel 打开" |
| 加密导出 | 备份已经用 BLBK1（AES-GCM）覆盖了"加密归档"场景；导出的目的是**给别的工具消费**，加密反而挡路 |
| 定时/自动导出到磁盘 | 浏览器没有静默写盘能力，且违反「不得静默上传/落盘」的既定约束 |
| 云端同步 | 非目标 |
| 导出行数分页流式 | 单次上限 20000 行（`exportRecords` 的 `limit`），超出按筛选条件分批导；真需要百万行时再考虑流式 |

---

## 2. 格式规格

### 2.1 列定义（10 列，顺序固定）

| # | 列 | 取值 |
|---|---|---|
| 1 | 日期 | `txn_date`（本地日历日，`YYYY-MM-DD`） |
| 2 | 类型 | 收入 / 支出 / 转账（按当前语言） |
| 3 | 金额 | **恒正**，元，两位小数（整数分换算，见下） |
| 4 | 币种 | `currency_code` |
| 5 | 转出账户 | 支出/转账时的账户名，否则空 |
| 6 | 转入账户 | 收入/转账时的账户名，否则空 |
| 7 | 分类 | 分类名，未分类为空 |
| 8 | 备注 | 完整备注（**不做脱敏**——导出是给用户自己的） |
| 9 | 对方 | `payee` |
| 10 | 导入批次 | `import_batch_id`，手工记账为空 |

**为什么金额恒正 + 单独一列「类型」**：转账的金额既不是收入也不是支出，用正负号表达会失真（一笔 500 元的转账会变成 +500/-500 或 0）。保留类型列后，用户可以在 Excel 里自己加辅助列算净额。

**金额精度**：库里是整数分，输出时 `cents / 100`；CSV 走 `toFixed(2)` 得到精确的两位小数字符串，XLSX 写成**数字单元格**（可被 Excel 直接求和）。不存在"用浮点算余额"的问题——计算仍全部在整数分上完成，这里只做展示换算。

### 2.2 CSV

| 项 | 取值 | 原因 |
|---|---|---|
| 编码 | UTF-8 **带 BOM** | 没有 BOM 时 Excel（尤其中文 Windows）会按 GBK 打开，中文表头变乱码 |
| 行尾 | CRLF | Excel/Windows 友好；程序消费也兼容 |
| 引号 | RFC4180：字段含 `,` `"` CR LF 时用双引号包裹，内部 `"` 双写 | |
| 金额列 | 固定两位小数，**不加引号**（保持数值语义） | |
| 公式注入 | 文本字段以 `=` `+` `-` `@` TAB CR 开头时，前置一个单引号 | 见 §4.2 |

### 2.3 XLSX（自研写入器）

不引入第三方库的理由与导入侧一致：`xlsx` 社区版有已公开高危漏洞且无修复版。写入比读取简单——**store 模式（不压缩）**就不必实现 deflate，只需要正确的 ZIP 结构与 CRC32。

文件由 6 个部分构成：

```
[Content_Types].xml
_rels/.rels
xl/workbook.xml
xl/_rels/workbook.xml.rels
xl/styles.xml
xl/worksheets/sheet1.xml
```

| 实现选择 | 原因 |
|---|---|
| 单元格一律 `t="inlineStr"` | 不生成 sharedStrings，结构更简单；读取器已支持 |
| 数字单元格写 `<v>` | 让 Excel 能求和，而不是把金额当文本 |
| 样式只留 3 个 cellXfs：常规 / 表头加粗 / 金额 `0.00` | 够用且不易被 Excel 判为损坏 |
| 固定 DOS 时间戳（2026-01-01） | 同一份数据两次导出字节一致，便于比对与测试 |
| 工作表名替换 `: \ / ? * [ ]` 并截断 31 字符 | Excel 的硬限制，不处理会直接报文件损坏 |
| 清除 XML 1.0 非法控制字符 | 备注里的粘贴内容常带 `\u0001` 之类，会让 Excel 拒绝打开 |

**往返保证**：`tests/export.test.mjs` 把写出的 XLSX 用**导入侧同一个读取器**读回来逐格比对。这条测试同时约束两端——写入结构退化或读取器退化都会红。

---

## 3. 数据流

```
UI（数据页导出面板：月份/账户/分类/格式/含已删除）
  └─ doExport()  —— 表头与类型文案由 UI 按当前语言提供（数据层不依赖 i18n）
       └─ store.exportLedger({ scope, format, headers, typeLabels, sheetName })
            ├─ exportRecords(scope)              // 只读 SQL，LEFT JOIN 账户/分类
            │     WHERE deleted_at IS NULL（可关）
            │       AND substr(txn_date,1,7)=?  （月份）
            │       AND (from=? OR to=?)        （账户，两侧都算）
            │       AND (category=? OR parent=?)（分类，父带子）
            │     ORDER BY txn_date, occurred_at_utc, id  LIMIT 20000
            ├─ ledgerTable(records, { headers, typeLabels })   // 二维表 + 金额列下标
            ├─ toCsv(...) | toXlsx(...)          // 纯函数，产出 Uint8Array
            ├─ if (isWritable()) applyPlan({ run }, buildExportBatchPlan(...))
            │     // 写 export_batch：批次号/格式/行数/scope_json 快照
            └─ return { bytes, count, batchNo, format }
       └─ saveBytes(bytes, `ledger-<月份|all>.<csv|xlsx>`, mime)   // Blob + a[download]
```

**为什么批次写库放在文件生成之后**：只有字节真的生成成功，这条批次才有意义；生成失败（比如行数为 0）就不该留记录。`exportLedger` 里先算 `records` / 生成字节，最后才落 `export_batch`。

**只读标签的处理**：`isWritable()` 为假时跳过批次写入，但仍返回字节让用户下载，`batchNo` 为 `null`，UI 追加「只读标签未记录导出批次」。

---

## 4. 安全与隐私

### 4.1 明文与本地性

- 导出内容含**完整金额、账户名、备注、对方户名**，是明文文件；UI 固定提示，且提示文案写明「不会上传到任何服务器」。
- 生成过程零网络请求：`toCsv` / `toXlsx` 是纯字节操作，`saveBytes` 走 `Blob` + `URL.createObjectURL`。
- 不写 `op_log`/`import_log` 级别的明细；`export_batch` 只存批次号、格式、行数与**筛选条件**（`scope_json`），不含任何账目内容。

### 4.2 公式注入（CSV）

CSV 被 Excel 打开时，以 `=` `+` `-` `@` 开头的单元格会被当公式求值。备注来自用户输入或账单导入，可能包含 `=cmd|'/c calc'!A1` 这类内容。防御：

- 文本字段命中上述前缀时前置单引号（`'=...`），Excel 会当作纯文本；
- **只对文本列生效**，金额列是数字，加了引号就失去求和能力；
- 可用 `excelSafe: false` 关闭（给程序消费时不需要，且不希望字符被改写）。

### 4.3 XLSX 的结构性防护

- 工作表名做字符替换与截断，避免构造出非法路径或超长名；
- 清除 XML 1.0 不允许的控制字符，避免文件被判损坏；
- 所有文本走 XML 转义（`& < > " '`），不拼接未转义的用户输入。

---

## 5. 接口契约

| 函数 | 位置 | 说明 |
|---|---|---|
| `ledgerMonths(limit)` | `web/data.mjs` | 库内存在账目的月份（倒序），供下拉 |
| `exportRecords(scope)` | `web/data.mjs` | 只读查询，返回扁平记录（含 join 后的账户名/分类名） |
| `exportLedger({scope,format,headers,typeLabels,sheetName})` | `web/data.mjs` | 返回 `{bytes, count, batchNo, format}` |
| `listExportBatches(limit)` | `web/data.mjs` | 导出批次历史（UI 展示用） |
| `ledgerTable(records,{headers,typeLabels})` | `src/export/ledger-rows.mjs` | 整形为 `{headers, rows, moneyCols, count}` |
| `toCsv({headers,rows,moneyCols,bom,excelSafe,eol})` | `src/export/csv-writer.mjs` | 返回 `Uint8Array` |
| `toXlsx({headers,rows,moneyCols,sheetName})` | `src/export/xlsx-writer.mjs` | 返回 `Uint8Array`（ZIP store） |
| `crc32(bytes)` / `colName(i)` | `src/export/xlsx-writer.mjs` | ZIP 与列号工具（导出供测试） |
| `makeExportBatchNo(now,rand)` | `src/db/export-plan.mjs` | `EXP-YYYYMMDDHHmmss-xxxx`，可注入时钟 |
| `buildExportBatchPlan({...})` | `src/db/export-plan.mjs` | 纯语句集，复用导入侧的 `applyPlan` 事务骨架 |

---

## 6. 测试

| 类型 | 位置 | 用例数 | 覆盖 |
|---|---|---|---|
| 单测 | `tests/export.test.mjs` | 12 | CRC32/列号、CSV BOM 与引号、公式注入中和、XLSX 往返（含中文/特殊字符/emoji）、工作表名清洗、批次号与计划、`export_batch` 真实写入 |
| E2E | `tools/ui-export-verify.mjs` | 12 步 | 面板存在与明文提示、CSV 落盘（BOM/10 列/行数）、XLSX 读回且金额是数字、按账户筛选、删除后不含/含已删除、批次 UI 可见、只读标签可导出但不记批次、无控制台异常 |

**实测**：`npm test` 138 例全绿；导出 E2E 12 步 `ok=true`；导入 E2E 17 步仍 `ok=true`（导出改动未破坏导入路径）。

---

## 7. 已知限制

| 限制 | 影响 | 处理 |
|---|---|---|
| 单次上限 20000 行 | 超大区间被截断且无提示 | 目前靠筛选分批；后续可改为"超限即报错"而不是静默截断 |
| 日期列不含时分秒 | 同一天多笔无法按时间排序区分 | `ORDER BY` 已用 `occurred_at_utc` 保证行序正确；如需时间列可加一列（破坏列数契约，需版本化） |
| 转账被拆成一行（转出/转入两列） | 部分财务工具期望两条分录 | 这是刻意的：单行更贴近"一笔交易"的心智模型 |
| 不导出分类层级路径 | 子分类只显示自身名字 | 需要时可按 `parent_id` 补一列 |
| 只读标签不记批次 | 批次历史不完整 | 已在 UI 文案中明示；如需完整历史应切到主标签导出 |
