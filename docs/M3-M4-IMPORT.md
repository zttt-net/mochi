# M3 / M4 账单导入：实现范围、接口与数据流

> 里程碑：M3（解析内核与列映射）+ M4（数据落库、批次与撤销）
> 结论前置：**本模块只接收结构化表格（CSV / XLSX），不含任何 OCR、PDF、图片或扫描件处理能力**，不引入相关第三方依赖，也不留占位逻辑。

---

## 1. 范围

### 1.1 本期做什么

| 能力 | 说明 |
|---|---|
| 三类来源识别 | 支付宝（CSV/GBK）、微信（XLSX）、通用银行流水（CSV/XLSX）；来源下拉默认「自动识别」，识别不出再手选三家之一 |
| 编码自适应 | UTF-8 / UTF-8-BOM / GB18030(GBK/GB2312 超集) / UTF-16LE / UTF-16BE |
| 可配置列映射 | 表头别名自动匹配 + 用户在预览页下拉覆写，映射按「来源 + 账户」持久化 |
| 值归一 | 日期（多格式 + Excel 序列 + 佛历 + 2 位年）、金额（千分位/括号负/尾负号/小数逗号）→ **整数分** |
| 方向判定 | 六级优先级，逐级降级，绝不静默猜 |
| 去重 | SHA-256 指纹 + 库内已有指纹比对 + 批次内序号，幂等可重放 |
| 先预览后导入 | 逐行状态（OK / DUP / SKIP / INVALID）与错误码，人工勾选后才落库 |
| 批次可回滚 | 一次导入 = 一个 `import_batch`，整批软删除，批次记录保留 |
| 结果反馈 | 预览摘要、行级错误码、批次历史、脱敏审计日志、`op_log` 留痕 |

### 1.2 本期明确不做

| 不做的能力 | 原因 |
|---|---|
| **OCR / 图片文字识别** | 用户明确要求排除；不引入 tesseract 等依赖，不写占位函数 |
| **PDF 解析** | PDF 是版式容器，逐页表格抽取属高风险低收益；遇到 PDF 直接报 `IMPORT_BINARY` |
| 扫描件/截图导入 | 同上，且无法保证金额正确性（账务不容许"大概对"） |
| 自动配分类 | 分类是用户的语义判断，机器猜错比留空更糟；导入行的 `category_id` 恒为 `NULL` |
| 自动配对转账 | 支付宝「转账」与银行「转出」需要跨文件匹配，属 M5 之后议题；本期一律按单边收/支入账 |
| 云端上传/解析 | 违反「不得静默上传」；全部在浏览器内存中完成 |

> **对用户的可见承诺**：导入面板固定展示一行提示——「仅支持 CSV / XLSX 结构化账单；不支持 PDF、图片或扫描件（本版本无 OCR）」。选择 `.pdf` 文件会在扩展名校验处被拦下。

---

## 2. 模块地图

```
web/index.html            # 挂载入口
web/app.mjs               # 导入面板 UI：impPanelHtml / impPreviewHtml / doParse / 事件绑定
web/data.mjs              # 应用层门面：previewImport / commitImport / undoImport / listImportBatches
                          #              readImportProfile / saveImportProfile / existingImportHashes
        │
        ▼
src/import/pipeline.mjs   # 编排：解码 → 读表 → 选 profile → 定位表头 → 列映射 → 归一 → 方向 → 状态 → 去重 → 预览行
        ├── encoding.mjs      # 字节 → 文本 + 编码标签
        ├── csv.mjs           # 分隔符探测 + RFC4180 风格解析
        ├── xlsx-reader.mjs   # 自研 XLSX 读取（ZIP + sharedStrings + worksheet）
        ├── profiles.mjs      # ALIPAY / WECHAT / BANK：headerIndex + required + extract
        └── normalize.mjs     # 金额、日期、方向、状态、脱敏、余额链

src/db/import-plan.mjs    # 写路径纯构建器：选行 → 批次号 → SQL 语句集；applyPlan 管事务边界
                          # （时钟/id/批次号全部注入，可在 Node 里用 sql.js 直接执行并断言）
```

**分层原则**：`src/import/*` 是**纯函数区**，不接触 SQLite、不接触 DOM、不读文件系统，输入字节/行、输出普通对象，因此可在 Node 里直接单测；`web/data.mjs` 是**唯一写入点**，所有落库、事务、审计都在这一层。UI 只负责取值与渲染，不含业务判断。

### 2.1 为什么 XLSX 要自研

原计划引入 SheetJS。引入前核对发现 `xlsx@0.18.5`（npm 上最后一个社区版）存在已公开的高危原型污染/正则拒绝服务问题，且**官方不再发布修复版**，修复只存在于其商业 CDN 版本。对离线记账这种"数据不出设备"的产品，为一个只用到 5% 能力（读单元格文本）的依赖承担该风险不划算，因此改为自研：

- ZIP 解析：读 EOCD → 遍历 central directory → 按需取 `xl/sharedStrings.xml` 与 `xl/worksheets/sheet1.xml`（兼容 `sheetN.xml`）。
- 解压：仅 `store`（不压缩）与 `deflate` 两种方法，用浏览器原生 `DecompressionStream('deflate-raw')`，零依赖、零 wasm。
- 单元格：`<c r="B12" t="s">` 的共享字符串索引、`t="inlineStr"` 内联串、数字原样、公式取 `<v>` 缓存值。
- **行号对齐**：按 `r="N"` 回填到 `rows[N-1]`，空行占位不塌缩——否则预览里的行号会和用户 Excel 里看到的对不上（这是最初实现的一个真实 bug，已修复并有回归测试）。

代价：不支持 `.xls`（BIFF 二进制）、加密 XLSX、多 sheet 合并。遇到 `.xls` 应提示用户另存为 `.xlsx`/`.csv`。

---

## 3. 数据流

### 3.1 预览（只读，不写账务）

```
用户选文件
  └─ File.arrayBuffer() → Uint8Array
       └─ previewImport({bytes, filename, source, currency, dayFirst, mapping, accountId})
            ├─ readImportProfile(source, accountId)   // 取上次的映射/币种/日先月
            ├─ existingImportHashes()                 // SELECT import_hash WHERE deleted_at IS NULL
            └─ previewStatement({...})
                 ├─ 魔数判定：50 4B → XLSX，否则按文本
                 ├─ decodeBytes()  → {text, encoding}
                 ├─ parseCsv() / readXlsx() → rows[][]
                 ├─ 选 profile（显式 source 优先，AUTO 依次探测）
                 ├─ profile.headerIndex(rows) → 表头行号（1-based 回显）
                 ├─ resolveColumns(headerRow, mapping) → {date, amount, in, out, balance, dir, status, serial, memo, party, channel}
                 ├─ required 校验 → IMPORT_COLUMN
                 ├─ 逐行：extract → parseDateCell → parseAmountToCents → mapDirection → classifyStatus
                 │        → 余额链校验 → 指纹计算 → 与 existingHashes/批次内 seen 比对
                 └─ 输出 {profile, encoding, headerIndex, header, columns, rows[], summary}
            └─ 回填 imp.preview / imp.selected（默认勾选所有 OK）
  └─ route() 重渲染预览表格
```

预览阶段**唯一的写入**是 `saveImportProfile`（写 `app_meta` 的 `import_profile:<source>:<accountId>`，存映射与币种偏好）。它不写 `txn`、不写 `import_batch`，因此解析失败或用户放弃不会留下任何账务残留。

### 3.2 提交（单事务）

```
commitImport({preview, rowNos, accountId, fileSize})
  ├─ assertWritable()                        // 只读标签页直接拒绝
  ├─ 过滤 preview.rows：status === 'OK' 且 rowNo ∈ rowNos
  ├─ 空选 → IMPORT_NOTHING_SELECTED
  ├─ BEGIN IMMEDIATE
  │   ├─ INSERT import_batch(status='PREVIEW', total_rows, selected_rows)
  │   ├─ for each row:
  │   │    ├─ INSERT txn(...)               // IN→INCOME/EXPENSE，from/to 二选一，category_id NULL
  │   │    └─ INSERT import_row(..., status='OK', doc_id=txnId)
  │   ├─ UPDATE import_batch SET success=?, status = 全成功?'DONE':'PARTIAL'
  │   ├─ INSERT import_log(level='INFO', event='IMPORT_COMMIT', masked_detail='rows=N total=M')
  │   └─ appendOp('import_batch', batchNo, 'IMPORT', 'N rows')   // op_log 哈希链留痕
  └─ COMMIT（异常 ROLLBACK，批次与账目一并消失）
  └─ loadMirror() + flush()                  // 内存镜像刷新 + 写回 IndexedDB 槽位
```

`txn` 字段映射：

| 来源字段 | txn 列 |
|---|---|
| `direction='IN'` | `type='INCOME'`, `to_account_id=accountId`, `from_account_id=NULL` |
| `direction='OUT'` | `type='EXPENSE'`, `from_account_id=accountId`, `to_account_id=NULL` |
| `amountCents` | `amount_cents`（整数分，恒正） |
| `txnDate` + `occurredAtUtc` | `txn_date`（本地日历日）+ `occurred_at_utc`（UTC ISO Z） |
| `preview.currency` | `currency_code` |
| `fingerprint` | `import_hash`（部分唯一索引，`WHERE deleted_at IS NULL`） |
| — | `tz_id='Asia/Shanghai'`, `tz_offset_minutes=480`（沿用 profile） |
| — | `status='CONFIRMED'`, `owner_id='local'` |

### 3.3 撤销（整批软删除）

```
undoImport(batchNo)
  ├─ assertWritable()
  ├─ BEGIN IMMEDIATE
  │   ├─ UPDATE txn SET status='VOID', deleted_at=now, void_reason='UNDO_IMPORT:<batchNo>' WHERE import_batch_id=? AND deleted_at IS NULL
  │   ├─ UPDATE import_row SET status='UNDONE'
  │   ├─ UPDATE import_batch SET status='ROLLED_BACK', undone_at_utc=now
  │   ├─ INSERT import_log(event='IMPORT_UNDO', masked_detail='rows=N')
  │   └─ appendOp(..., 'ROLLBACK', 'N rows')
  └─ COMMIT
```

撤销**不物理删除**：`import_batch` / `import_row` / `import_log` 全部保留，账目只做软删。因此：

- 8 类出口按 `deleted_at IS NULL` 过滤，撤销后账目立刻从总览/列表消失；
- 指纹唯一索引带 `WHERE deleted_at IS NULL`，所以**同一文件在撤销后可以重新导入**（"撤销后可重做"），而重复导入未撤销的批次会被判 DUP；
- 审计链 `op_log` 记录 CREATE + ROLLBACK 两条，金额明细不入日志。

---

## 4. 接口契约

### 4.1 `src/import/*`（纯函数）

| 函数 | 入参 | 返回 | 抛出 |
|---|---|---|---|
| `decodeBytes(bytes)` | `Uint8Array` | `{text, encoding}`；`encoding ∈ utf-8-bom / utf-16le / utf-16be / utf-8 / gb18030` | `IMPORT_EMPTY`、`IMPORT_BINARY`、`IMPORT_ENCODING` |
| `detectDelimiter(text)` | string | `',' \| ';' \| '\t'` | — |
| `parseCsv(text,{delimiter})` | string | `{rows, delimiter, rowCount}` | `CSV_INPUT`、`CSV_EMPTY` |
| `readXlsx(bytes)` | `Uint8Array` | `{rows, sheetName}`（行按 `r="N"` 对齐） | `XLSX_MAGIC`、`XLSX_ZIP`、`XLSX_SHEET`、`XLSX_INFLATE` |
| `parseAmountToCents(v,{decimalComma})` | any | `number \| null`（整数分，可为负） | — |
| `parseDateCell(v,{dayFirst,offsetMinutes})` | any | `{txnDate, time, occurredAtUtc, tzOffsetMinutes} \| null` | — |
| `mapDirection(raw)` | string | `IN \| OUT \| NEUTRAL \| UNKNOWN` | — |
| `classifyStatus(raw)` | string | `SETTLED \| VOID \| REFUNDED \| FAILED \| PENDING \| UNKNOWN` | — |
| `resolveColumns(headerRow, mapping)` | `string[]`, `object` | `{date, amount, in, out, balance, dir, status, serial, memo, party, channel}`，未命中为 `-1` | — |
| `previewStatement(opts)` | 见下 | 预览对象（结构见 4.3） | `IMPORT_*`、`XLSX_*` |

`previewStatement` 入参：
```js
{
  bytes,              // Uint8Array，必填
  filename = '',      // 仅用于回显与批次记录
  source = 'AUTO',    // 'ALIPAY' | 'WECHAT' | 'BANK' | 'AUTO'
  currency,           // 缺省取 profile.currency
  dayFirst,           // 缺省取 profile.dayFirst
  decimalComma = false,
  mapping = {},       // {date:'交易日期', amount:'支出', ...} 用原始列名
  existingHashes = new Set(),
  offsetMinutes,      // 缺省取 profile.offsetMinutes
}
```
单文件上限 `MAX_ROWS = 5000`，超出抛 `IMPORT_TOO_MANY_ROWS`（防止浏览器标签页被百万行流水拖死）。

### 4.2 `web/data.mjs`（应用层）

| 函数 | 作用 | 是否写库 |
|---|---|---|
| `existingImportHashes()` | 取当前库内未删除的 `import_hash` 集合 | 否 |
| `previewImport(opts)` | 合并已保存偏好后调 `previewStatement` | 否（仅 `app_meta` 偏好，另见 `saveImportProfile`） |
| `readImportProfile(source, accountId)` | 读 `import_profile:<source>:<accountId>` | 否 |
| `saveImportProfile(source, accountId, profile)` | 存映射/币种/日先月偏好 | `app_meta` |
| `commitImport({preview,rowNos,accountId,fileSize})` | 单事务落库，返回 `{batchNo, ok}` | `txn`/`import_batch`/`import_row`/`import_log`/`op_log` |
| `listImportBatches(limit=10)` | 批次历史（倒序） | 否 |
| `undoImport(batchNo)` | 整批软删除，返回 `{undone}` | `txn`/`import_row`/`import_batch`/`import_log`/`op_log` |

### 4.3 预览对象

```js
{
  profile: 'BANK', profileLabel: '银行（CSV/XLSX）', encoding: 'utf-8',
  headerIndex: 1,                       // 1-based，回显"表头行"
  header: ['交易日期','摘要', ...],       // 原始表头，供映射下拉
  columns: {date:0, amount:-1, in:3, out:4, ...},
  mapping: {},                          // 用户覆写的列名
  currency: 'CNY', dayFirst: false, offsetMinutes: 480,
  rows: [{
    rowNo: 2, status: 'OK', code: '',
    date: '2026-11-01', time: '00:00:00', occurredAtUtc: '2026-10-31T16:00:00.000Z',
    direction: 'IN', amountCents: 1200000, balanceCents: 1200000,
    desc, descMasked, partyMasked, serialMasked, accountMasked,
    fingerprint, warning: ''
  }, ...],
  summary: { total, ok, dup, skip, invalid, warnings },
  filename: 'bank.csv'
}
```

---

## 5. 数据校验（分层）

| 层 | 校验 | 失败表现 |
|---|---|---|
| 文件层 | 空字节 | `IMPORT_EMPTY`「文件为空」 |
| 文件层 | 前 512 字节含 `0x00` 且非 UTF-16 BOM → 视为二进制（PDF/图片/zip） | `IMPORT_BINARY`「这是二进制/扫描件，本版本不支持」 |
| 文件层 | 扩展名非 `.csv/.txt/.xlsx` | UI 前置拦截，「不支持该文件类型（仅 CSV/XLSX，无 OCR）」 |
| 文件层 | 行数 > 5000 | `IMPORT_TOO_MANY_ROWS` |
| 结构层 | 三种 profile 的 headerIndex 均未命中 | `IMPORT_PROFILE`「无法识别账单类型，请手动选择来源」 |
| 结构层 | 指定来源但找不到表头 | `IMPORT_HEADER`「找不到表头行」 |
| 列层 | ALIPAY/WECHAT 缺 date/amount/dir | `IMPORT_COLUMN`「缺少必填列」 |
| 列层 | BANK 缺 date，或 amount/in/out 全缺 | `IMPORT_COLUMN` |
| 行层 | 日期无法解析 | `INVALID · DATE_INVALID`（该行不进库） |
| 行层 | 金额无法解析 | `INVALID · AMOUNT_INVALID` |
| 行层 | 借贷双列同时有非零值 | `INVALID · AMOUNT_AMBIGUOUS` |
| 行层 | 六级方向判定全部失败 | `INVALID · DIRECTION_UNKNOWN` |
| 行层 | 状态为作废/退款/失败/处理中/中性 | `SKIP · VOID / REFUND_SKIPPED / FAILED / PENDING / NEUTRAL` |
| 行层 | 余额链与上一行不连续 | 保留行，打 `warning: BALANCE_MISMATCH`（不阻断，仅提示） |
| 账务层 | 指纹已在库内或本批次已出现 | `DUP · DUPLICATE`，默认不勾选 |
| 账务层 | 提交时未勾选任何 OK 行 | `IMPORT_NOTHING_SELECTED` |
| 账务层 | 只读标签页尝试提交 | `assertWritable()` 拒绝（单写者锁） |
| 账务层 | `txn` 的 CHECK 约束（金额>0、转账 from≠to、收支方向互斥） | SQLite 报错 → 事务 ROLLBACK |

**表头定位分两级**（`pipeline.mjs`）：先走严格定位（BANK 要求「日期列 + 金额/借方/贷方至少一列」），供 AUTO 自动判定使用，能压低误判；严格定位失败且用户已显式选来源时，再走 `headerIndexLoose`（BANK 只要求日期列）。这样「选了银行模板但文件缺金额列」报的是 `IMPORT_COLUMN`（缺少必填列），而不是误导性的「找不到表头行」。

### 5.1 方向判定优先级（关键设计）

```
1. 枚举文本      mapDirection()：收入/支出/借/贷/Cr/Dr/credit/debit/不计收支 …
2. 双列          in 列有值 → IN；out 列有值 → OUT（阿里/银行常见）
3. 符号          金额为负 → OUT，取绝对值
4. 余额差        与上一行余额比较，余额变大 → IN，变小 → OUT
5. 关键字        备注含"退款/退汇"等（保守，仅前述全失败时）
6. 仍未知        DIRECTION_UNKNOWN → 该行 INVALID，交人工处理
```
优先级这样排的原因：真实样本里同一列在不同银行语义不同（「发生额」有的带符号、有的恒正），**余额差是最强的物理证据**，但它要求上一行有余额，所以放在枚举与双列之后作为兜底，而不是首选——避免把跨行汇总/分页断档误判成方向反转。

### 5.2 去重指纹

```
fingerprint = sha256( `${profile}|${currency}|${txnDate}|${direction}|${amountCents}|${serial}|${desc[:40]}|${ordinal}` )
```
- `serial` 为空时退化为描述前缀，仍能区分同额同日多笔；
- `ordinal` 是该指纹在本批次内的出现序号（第 1、2、3… 次），保证"同一天买了两次 3 块钱的水"能各自入库，同时**重放同一文件时序号序列一致**，从而全部判重；
- 指纹落 `txn.import_hash`，配部分唯一索引 `WHERE import_hash IS NOT NULL AND deleted_at IS NULL`：未撤销时物理上不可能重复入库；撤销后可重新导入。

---

## 6. 异常提示与结果反馈

### 6.1 错误码 → 用户文案（中英双语，来自 `web/i18n.mjs`）

| 错误码 | 中文 | 英文 |
|---|---|---|
| `IMPORT_EMPTY` | 文件为空 | Empty file |
| `IMPORT_BINARY` | 这是二进制/扫描件，本版本不支持（仅 CSV/XLSX） | Binary/scan file is not supported |
| `IMPORT_ENCODING` | 无法识别编码（尝试 UTF-8 / GB18030 / UTF-16） | Cannot detect encoding |
| `IMPORT_PROFILE` | 无法识别账单类型，请手动选择来源 | Cannot detect statement type |
| `IMPORT_HEADER` | 找不到表头行 | Header row not found |
| `IMPORT_COLUMN` | 缺少必填列（日期/金额） | Required column missing |
| `IMPORT_TOO_MANY_ROWS` | 行数超过 5000 | More than 5000 rows |
| `IMPORT_NOTHING_SELECTED` | 没有勾选可导入的行 | No rows selected |
| `IMPORT_FILE_TYPE` | 不支持该文件类型 | Unsupported file type |
| `XLSX_MAGIC` / `XLSX_ZIP` / `XLSX_SHEET` / `XLSX_INFLATE` | 不是有效的 XLSX / 结构无法解析 / 找不到工作表 / 解压失败 | 对应英文 |

提示走统一 toast（`errText(code)` 兜底原文），**不弹 alert**，不阻塞界面；失败后保留用户已选的来源/账户/文件，改一下映射即可重试（`重新解析` 按钮复用已读入内存的 `bytes`，不要求重新选文件）。

### 6.2 导入结果反馈的四层

1. **预览摘要**（一行文字）：`共 N 行：可导入 a · 重复 b · 跳过 c · 无效 d`，另加"重复行默认不勾选；如需导入请手选"。
2. **行级状态**（表格末列）：`OK` / `DUP · DUPLICATE` / `SKIP · REFUND_SKIPPED` / `INVALID · DATE_INVALID`，余额不符追加 `⚠ BALANCE_MISMATCH`。行号 `#` 是**源文件真实行号**，用户能直接回 Excel 定位。
3. **批次历史**（面板底部）：`批次号 + 来源 + 状态 + 成功数/选中数`，未撤销批次带「撤销本批次」按钮。
4. **审计日志 + 操作链**：`import_log` 记 `IMPORT_COMMIT` / `IMPORT_UNDO` 与 `rows=N total=M`（**只记数量，不记账号、不记金额明细**）；`op_log` 追加哈希链条目，供后续"操作历史"页面消费。

### 6.3 脱敏

预览表格只渲染 `descMasked` / `partyMasked` / `serialMasked`：

- 姓名/户名：`张*`（≤2 字）或 `张***`（>2 字）；
- 账号：`****1234`（仅末 4 位）；
- 流水号：`S001***002` 形态（长度 ≤6 时 `S0***`）；
- 完整描述只写进 `txn.note`（本地库），不出现在日志与预览。

---

## 7. 实测结果（脱敏 fixture）

`tests/fixtures/` 由 `tools/gen_import_fixtures.py` 生成，结构与真实样本一致但不含真实账号。

| fixture | 来源 | 编码 | 表头行 | total | ok | skip | 说明 |
|---|---|---|---|---|---|---|---|
| `alipay-synthetic.csv` | ALIPAY | utf-8 | 24 | 5 | 3 | 2 | 跳过 1 笔「退款成功」、1 笔「交易关闭」，验证 `REFUND_SKIPPED` / `VOID` |
| `wechat-synthetic.xlsx` | WECHAT | xlsx | 18 | 4 | 3 | 1 | 走 XLSX 分支，验证空行行号不塌缩 |
| `bank-synthetic.csv` | BANK | utf-8 | 1 | 3 | 3 | 0 | 收入/支出双列，余额链连续、`warnings=0` |

真实样本（非仓库内，用户提供）上的验证结论：支付宝文件为 **GB18030** 编码、表头在第 24 行、92 条明细中 83 条可导入；微信文件为 XLSX、表头在第 18 行、145 条中 141 条可导入。两者方向与金额归一均正确。

---

## 8. 边界与已知限制

| 限制 | 影响 | 处理建议 |
|---|---|---|
| 不支持 `.xls`（BIFF） | 老版 Excel 导出无法直读 | 提示用户另存为 `.xlsx` 或 `.csv` |
| 不支持加密 XLSX / 带密码的 ZIP | 读取报 `XLSX_ZIP` | 用户先在 Excel 里解除密码 |
| 单文件 5000 行上限 | 超大流水被拒 | 按月拆分文件；上限是常量 `MAX_ROWS`，可评估后放宽 |
| 列映射只按「来源 + 账户」存 | 换账户需重配 | 属预期行为：不同账户的银行模板常不同 |
| 转账不配对 | 支付宝「转账」按单边收支入账，会造成收支虚高 | 属本期设计取舍；M5 之后评估跨文件配对 |
| 分类恒为空 | 导入后需人工归类 | 后续可做"按摘要关键词批量归类"，但不在导入链路里猜 |
| KBank 类双金额行 | 税局缴款等行可能同时给出两个金额 | 命中 `AMOUNT_AMBIGUOUS` 直接判 INVALID，不强猜 |
| 时区固定 `Asia/Shanghai` | 海外账户（如曼谷银行）时间戳偏移不准 | 币种/时区目前由 profile 常量给定，海外账户建议按账单本地时间入账并在 M6 引入账户级时区 |

---

## 9. 测试

| 类型 | 位置 | 用例数 | 覆盖 |
|---|---|---|---|
| 单元 | `tests/import-encoding.test.mjs` | 5 | BOM / 二进制拦截 / 空文件 / UTF-16 |
| 单元 | `tests/import-csv.test.mjs` | 9 | 引号、`""` 转义、字段内换行、CRLF、分隔符探测 |
| 单元 | `tests/import-normalize.test.mjs` | 35 | 金额/日期/方向/状态/脱敏/余额链 |
| 单元 | `tests/import-profiles.test.mjs` | 7 | 三来源表头定位、列映射覆写与回退、BANK 两级定位契约 |
| 单元 | `tests/import-xlsx-reader.test.mjs` | 4 | 共享字符串、行号对齐（空行不塌缩）、坏 ZIP |
| 集成 | `tests/import-pipeline.test.mjs` | 10 | 三 fixture 端到端 + 去重 + 两级表头定位 + 错误码 |
| 集成 | `tests/import-commit.test.mjs` | 13 | 真实 SQLite 执行提交/撤销：方向与账户归属、批次状态、唯一索引拦重、三种回滚、软删后可重做 |
| E2E | `tools/ui-import-verify.mjs` | 17 步 | 预览 → 提交（含预览清空）→ 重复判重 → 撤销 → 微信 XLSX → 支付宝 AUTO → 三类异常提示 → 失败路径不脏写 |

**实测结果**：导入相关 83 例（解析 70 + 写路径 13），全仓 `npm test` **126 例全绿**（`# pass 126 / # fail 0`）；`verify_schema.py` 26 项断言全绿；E2E **17 步全 PASS**（`ok=true`，`failedSteps=[]`）。另在 `TZ=America/New_York` 下复跑导入用例 70/70 通过，证明日期断言不依赖机器时区。

运行：`npm test`（单元+集成）、`node tools/ui-import-verify.mjs`（E2E，需本地静态服务器与 Chrome）。

---

## 10. 已修复缺陷（回归用例已覆盖）

| ID | 严重度 | 现象 | 根因 | 修复 |
|---|---|---|---|---|
| BUG-1 | **高** | 导入数据已落库，但界面弹错误、预览不消失、调用方以为失败 | `web/data.mjs` 的 `commitImport` 里 `let ok = 0;` 声明在 `try {}` 块内，而 `return { batchNo, ok };` 在 `try/catch` 之外。执行顺序是 INSERT → `COMMIT` → `loadMirror()` → `flush()`（数据已落盘）→ 最后返回时抛 `ReferenceError: ok is not defined` | 把 `let ok = 0;` 提到 `run('BEGIN IMMEDIATE')` 之前；代码留注释说明该陷阱 |
| BUG-2 | 中 | XLSX 预览行号与用户在 Excel 里看到的对不上（空行被塌缩） | `xlsx-reader` 用「按顺序 push」收集行，遇到空行被跳过 | 按单元格 `r="N"` 回填到 `rows[N-1]`，空行占位 |
| BUG-3 | 低 | 摘要列显示成 `/***` | `joinParts` 未过滤占位符 `/`、`--` | 过滤后再拼接 |
| BUG-4 | 中 | 「选了银行模板但文件缺金额列」提示"找不到表头行"，误导用户 | `BANK.headerIndex` 同时要求日期列与金额列，缺金额列时直接返回 -1，走不到列校验 | 增加 `headerIndexLoose`（只要求日期列）作为显式来源时的二级兜底，报 `IMPORT_COLUMN` |
| BUG-5 | 中 | 来源下拉**没有「自动识别」选项**，且默认写死支付宝——用户直接丢一份银行流水会报「找不到表头行」 | 解析层支持 AUTO，但 UI 只列了三家；`imp.source` 初值为 `'ALIPAY'` | 下拉新增 AUTO 并设为默认；三家标签也走 i18n |
| BUG-6 | 中 | 列映射下拉在「金额」「收/支」未解析出列时，全都显示成第一列表头（看起来像映射到了「交易日期」） | `p.header[p.columns[field]]` 在 `columns[field] === -1` 时取到 `undefined`，浏览器默认选第一项 | 首项改为「自动匹配」（空值），并按解析结果显式 `selected` |
| BUG-7 | 低 | 预览表渲染 `IN` / `OK` / `DUP` 原始枚举；来源选项标签硬编码中文 | 直接输出内部状态值 | 状态与方向改 `t()` 键（`可导入/重复/跳过/无效`、`收入/支出`），错误码仍随行显示以便定位 |

BUG-1 是 E2E 才抓得到的类型：单测跑不到浏览器里的 `commitImport` 返回路径，而它恰好发生在**事务已提交之后**，属于"静默数据不一致 + 假失败提示"叠加，最容易被误判成测试脚本的问题。

---

## 11. 单元测试 ↔ E2E 交叉覆盖

| 能力 | 单元/集成（`npm test`） | 端到端（`ui-import-verify.mjs`） |
|---|---|---|
| 编码探测 / BOM / 二进制拦截 | `import-encoding` 5 例 | 8a 二进制 toast、8b `.pdf` 扩展名拦截 |
| CSV 引号 / 转义 / 换行 / 分隔符 | `import-csv` 9 例 | 3（银行 CSV 全链路） |
| XLSX 读取 / 行号对齐 | `import-xlsx-reader` 4 例 | 7（微信 XLSX，表头行 18、编码显示 xlsx） |
| 金额 / 日期 / 方向 / 状态 / 脱敏 | `import-normalize` 35 例 | 3、5、7（金额与方向渲染、脱敏摘要） |
| 表头定位 / 列映射覆写 | `import-profiles` 7 例 | 3（银行严格命中）、7b（支付宝 AUTO 自动识别，表头行 24）、8c（来源错配报"找不到表头行"） |
| 预览汇总 / 行状态 / 去重指纹 | `import-pipeline` 10 例 | 3（3 行全可导入）、7b（5 行→3 可导入 2 跳过，含 `REFUND_SKIPPED`/`VOID`）、5（重复解析全 DUP）、7（微信 4-3-1） |
| **提交落库（事务）** | `import-commit`（sql.js 真实库执行）＋ `import-pipeline` | 4a（toast + 预览清空）、4c（`#/cash` 5→8） |
| **整批撤销（软删除）** | `import-commit`（软删语义、affected 计数、可重做） | 6（`cash` 8→5、批次 ROLLED_BACK、撤销按钮消失） |
| 失败路径不脏写 | `import-commit`（CHECK 失败 / beforeCommit 抛错 / 唯一索引冲突三种回滚） | 9（异常后行数与基线一致） |
| 批次历史 UI | — | 6 |

**写入路径已可单测**：`src/db/import-plan.mjs` 把「行过滤 → 批次号 → SQL 语句集」抽成纯构建器（时钟、id、批次号全部注入），`applyPlan` 负责事务边界。测试用 **sql.js 建真实 SQLite**（与运行时同一引擎）执行这些语句，因此 `amount_cents > 0` 的 CHECK、`uq_txn_import_hash` 部分唯一索引、软删除后可重做这些约束都是**被真正触发**的，不是 mock 假装通过。

这层缺口原本是 BUG-1 的温床：`commitImport` 依赖 SQL.js + IndexedDB，在 Node 里跑不起来，于是"事务已 COMMIT 却抛 ReferenceError"这种错误只能靠 E2E 发现。收敛后 `ok` 由 `plan.ok` 提供（构建期即确定），结构上不再存在"跨作用域再取一次累加变量"的可能。
