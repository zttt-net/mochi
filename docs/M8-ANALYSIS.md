# M8 财务分析页 · 方案 v2 + 实施记录

> 状态：**已实现**（v0.4.0 候选，schema v3）。§0–§9 保留口径确认时的方案原文；  
> §10 记录实施结果与对方案的偏差，以后者为准。  
> 目标版本：**v0.4.0（minor）**，schema **v2 → v3**。  
> 基线：`fff6126`（v0.3.0 之后，工作区干净）。

---

## 0. 先说冲突：Q1=C 与既有硬约束矛盾

你在上一轮选了 **Q1=C（新增 `REFUND` 类型）**。这与两条既有约束直接冲突，必须先讲清：

1. **你的原始口径要求**原文写着：「退款按现有模型的表示方式处理，先在口径表写明并给我确认，**不得发明新类型**」。我在方案 v1 里据此把 C 列为排除项（「C：新增 `REFUND` 类型 —— 你明确说"不得发明新类型"，排除」）。你现在选 C，等于**主动推翻**了这条约束。
2. **`txn.type` 有 CHECK 硬约束**，见 `src/db/schema/v1.sql:53`：
   ```sql
   type TEXT NOT NULL CHECK (type IN ('INCOME','EXPENSE','TRANSFER')),
   ```
   同文件 `76-88` 行还有一条方向 CHECK，只认这三种类型。SQLite **不支持 `ALTER TABLE ... 修改 CHECK`**，只能走「建新表 → 拷数据 → 删旧表 → 改名 → 重建索引」的表重建流程。所以 C 不是改一行枚举，而是 **schema v3 迁移**。

**我的判断：C 是更正确的长期设计**（退款在会计上是「支出冲减」而非「收入」，混进 INCOME 会让收入虚高、储蓄率失真，尤其信用卡退款），但它把本次改动从「纯前端加一页」变成「带表重建的 schema 迁移 + 导入链路改口径」。代价可控（1 万笔表重建在 SQL.js 内存里约 10~30ms），但**必须你点头**。

**结论：我按 C 继续，但下面 Q6/Q7/Q8 三个子问题需要你定，否则口径无法写死。**

---

## 1. 指标口径表（v2，写死，进代码注释与测试）

所有指标**只在 SQL 层聚合**，不把流水拉进内存。以下为唯一口径来源。

### 1.1 通用过滤（所有指标共用，顺序固定）

| #  | 条件                               | 说明                                                                                       |
| -- | -------------------------------- | ---------------------------------------------------------------------------------------- |
| F1 | `deleted_at IS NULL`             | 软删除不计入。**唯一**删除判据                                                                        |
| F2 | `status = 'CONFIRMED'`           | `VOID` 不计入。现有唯一写入点是撤销导入（`src/db/import-plan.mjs:104`，同时写 `deleted_at`），故 F1 已覆盖；F2 为冗余保险 |
| F3 | `currency_code = 'CNY'`          | **Q2=1**：只统计 CNY。被排除的非 CNY 笔数单独查一次，在页面底部提示「已排除 N 笔非 CNY 记录」                              |
| F4 | `txn_date BETWEEN :from AND :to` | 闭区间，字符串比较（`YYYY-MM-DD` 定长，可直接比）                                                          |
| F5 | 账户筛选                             | 选了账户时：`(from_account_id = ? OR to_account_id = ?)`                                       |
| F6 | 归档账户                             | **Q3**：流水分析排除 `account.is_active = 0` 的账户所涉流水（`NOT EXISTS` 子查询）；**账户余额卡片始终包含**归档账户       |

> F6 的实现注意：`is_active` 在 `account` 表，不在 `txn`。要么 `JOIN account`，要么在 JS 侧拿到归档账户 id 列表后拼 `AND from_account_id NOT IN (...)`。**推荐后者**：账户数量是常数级（个位数），拼接后仍能走 `idx_txn_from`，且避免 JOIN 破坏索引选择。

### 1.2 核心指标

| 指标               | 公式                                                    | 边界                                                            | 备注                                                  |                      |                         |
| ---------------- | ----------------------------------------------------- | ------------------------------------------------------------- | --------------------------------------------------- | -------------------- | ----------------------- |
| 收入 `income`      | `SUM(amount_cents) WHERE type='INCOME'`               | 无数据 → `0`                                                     |                                                     |                      |                         |
| 支出 `expense`     | `SUM(amount_cents) WHERE type='EXPENSE'`              | 无数据 → `0`                                                     | **毛额**，不扣退款                                         |                      |                         |
| 退款 `refund`      | `SUM(amount_cents) WHERE type='REFUND'`               | 无数据 → `0`                                                     | 金额恒正，方向由 `to_account_id` 表达                         |                      |                         |
| 净支出 `netExpense` | `expense − refund`                                    | 可为负（退款超过支出）                                                   | 页面显示负号                                              |                      |                         |
| 净储蓄 `netSaving`  | `income − netExpense`                                 |                                                               |                                                     |                      |                         |
| 储蓄率 `savingRate` | `netSaving / income`                                  | **`income = 0` → `N/A`**；`income < 0` 不可能（金额恒正）               | 保留一位小数，如 `55.3%`                                    |                      |                         |
| 分类占比             | `该分类净支出 / netExpense`                                 | **`netExpense = 0` → 整块空态**；`netExpense < 0` → 显示金额、占比列 `N/A` | 分母用**净**支出，保证各项占比之和为 100%                           |                      |                         |
| 账户余额             | `opening_balance_cents + Σ收入 + Σ退款 − Σ支出 + Σ转入 − Σ转出` | 全期累计，**不受时间筛选影响**                                             | 含归档账户；含已删除账户？→ **不含**（`account.deleted_at IS NULL`） |                      |                         |
| 账户本期变动           | 同余额公式，但只算 `txn_date BETWEEN :from AND :to`            |                                                               |                                                     |                      |                         |
| 环比               | \`(本期 − 上期) /                                         | 上期                                                            | \`                                                  | **`上期 = 0` → `N/A`** | 分母取绝对值，避免负分母翻转符号；保留一位小数 |
| Top5             | 按一级分类净支出降序取 5                                         | `netExpense = 0` → 空态；净额为负的分类不进榜                              |                                                     |                      |                         |

### 1.3 退款的归属规则（Q6 决定，见 §2）

- 退款行 `category_id` = **原支出的分类**（不新建「退款」分类）。
- 若退款未挂分类 → 归入虚拟桶 `__none__`，显示为「未归属退款」，**只冲减 `netExpense` 分母，不参与任何分类的净额**。此时各分类占比之和 < 100%，页面在该行标注「未归属」。
- 退款挂在**二级分类**时，向上归到其一级父分类统计（下钻时落到该二级）。

### 1.4 明确不做的口径

- **不计算投资收益、不计年化、不做预算对比**（非本期范围）。
- **不把转账计入收支**（`TRANSFER` 在 `income`/`expense` 里完全不出现）。
- **不做币种换算**（非 CNY 直接排除，不按汇率折算）。

---

## 2. 需要你定的 3 个口径（阻塞项）

### Q6 · 退款如何进入收支口径？

| 选项              | 公式                                                                          | 影响                                               |
| --------------- | --------------------------------------------------------------------------- | ------------------------------------------------ |
| **6A 冲减支出（推荐）** | `netExpense = expense − refund`；`savingRate = (income − netExpense)/income` | 会计上正确。信用卡退款不会让收入虚高。代价：需要 §1.3 的归属规则              |
| 6B 计为收入         | `netSaving = (income + refund) − expense`                                   | 实现最简，但「收入」被退款污染，储蓄率失真（月薪 8000 + 退款 1500 → 储蓄率虚高） |
| 6C 双轨           | 概览显示净支出，趋势图显示毛额                                                             | 两套数字，用户必然困惑。**不推荐**                              |

### Q7 · 退款行是否必须关联原支出？

| 选项              | 做法                                                                                                 | 影响                                 |
| --------------- | -------------------------------------------------------------------------------------------------- | ---------------------------------- |
| **7A 可选关联（推荐）** | 新增可空列 `refund_of_txn_id TEXT REFERENCES txn(id)`；为空时按 `category_id` 归属；`category_id` 也为空 → 「未归属退款」 | 手工记账不卡流程；导入时匹配不到原支出也能落库            |
| 7B 必须关联         | 手工记账强制选原支出；导入时匹配失败即拒收该行                                                                            | 数据最干净，但支付宝/微信账单里退款行常拿不到原单号，会导致大量拒收 |

### Q8 · 导入侧是否改为导入退款行？

|                                                                                                                              |                |
| ---------------------------------------------------------------------------------------------------------------------------- | -------------- |
| 现状：`src/import/pipeline.mjs:137` 把 `REFUNDED` 状态的行**跳过不导入**（`code: 'REFUND_SKIPPED'`），`src/import/normalize.mjs:148` 用 \`/退款 | refund/i\` 识别。 |

| 选项                      | 做法                                             | 影响                                                                                               |
| ----------------------- | ---------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| **8A 改为导入为 REFUND（推荐）** | 删掉 `REFUND_SKIPPED` 分支，退款行按 `type='REFUND'` 落库 | 与 C 一致。历史批次里被跳过的退款行**不会自动补录**，需「撤销该批次 → 用同一文件重新导入」才会以 REFUND 落库（这些行当时没写 `import_hash`，重导不会撞唯一索引） |
| 8B 保持跳过                 | `REFUND` 只用于手工记账                               | C 的价值只剩一半，导入的对账单仍然缺退款                                                                            |

### 另需你知情的一个连带改动（默认执行，如反对请说）

现有 `monthlyStats()`（`web/data.mjs:165`）**不过滤 `status` 和 `currency_code`**，而新分析页按 §1.1 过滤。同一月份，首页卡片和分析页会给出不同数字 —— 这是缺陷，不是设计。

**我的处理：让 `monthlyStats()` 复用同一套过滤条件**（只改 `web/data.mjs` 一个函数体的 WHERE，Q5 已授权改 data.mjs）。不新增文件、不动 UI。若你要求首页数字保持原样，请明确说，我就在分析页脚注「口径与首页不同」。

---

## 3. 页面线框与交互

### 3.1 路由与导航

- 新增路由 `analysis`，插在 `cash` 之后：`['dashboard','cash','analysis','reports','master','data','search']`（`web/app.mjs:9`）
- `web/index.html:23` 前插入 `<button data-route="analysis">分析</button>`
- `web/app.mjs` 的 `views` 对象加一行；视图实现放**新文件** `web/analysis.mjs`（`analysisView()` + `bindAnalysis()`），`app.mjs` 只加 import 与 1 个 `views` 条目 —— 避免把 600 行的 `app.mjs` 撑到 900 行
- i18n 新增 `nav.analysis` 与约 30 个 `analysis.*` 键（zh/en 各一份）

### 3.2 线框

```
┌ 财务分析 ───────────────────────────────────────────────────────────────┐
│ [本月 ▾]  [账户: 全部 ▾]                             2026-11-01 ~ 11-14 │
├─────────────────────────────────────────────────────────────────────────┤
│ ┌ 收入 ────────┐ ┌ 支出 ────────┐ ┌ 净储蓄 ──────┐ ┌ 储蓄率 ──────┐   │
│ │ ¥8,000.00    │ │ ¥3,592.50    │ │ ¥4,422.50    │ │ 55.3%        │   │
│ │ 环比 0.0%    │ │ 环比 -1.2%   │ │ 环比 +1.0%   │ │              │   │
│ └──────────────┘ └──────────────┘ └──────────────┘ └──────────────┘   │
├─────────────────────────────────────────────────────────────────────────┤
│ 收支趋势                                    [近6月] [近12月]           │
│  ▁▃▂▅▄▆   手写内联 SVG：柱=净支出，线=净储蓄，横轴月份标签             │
├──────────────────────────────────┬──────────────────────────────────────┤
│ 本月支出构成（一级）              │ 本月 vs 上月                         │
│  房租   ███████████████ ¥3,500.00│ 收入    ¥8,000 → ¥8,000   0.0%      │
│  餐饮   ██ ¥62.50        1.7%    │ 净支出  ¥3,620 → ¥3,577.5 -1.2%     │
│  交通   █ ¥15.00         0.4%    │ 净储蓄  ¥4,380 → ¥4,422.5 +1.0%     │
│  ▸ 点「餐饮」展开二级：外卖 ¥62.50│                                      │
├──────────────────────────────────┼──────────────────────────────────────┤
│ 账户余额（含归档）                │ Top5 支出分类               =         │
│  招行储蓄卡 ¥17,500.00 +¥4,000   │ 1  房租   ¥3,500.00                  │
│  现金       ¥991.00    +¥491     │ 2  餐饮   ¥62.50                     │
│  支付宝     ¥311.50    -¥68.50   │ 3  交通   ¥15.00                     │
│  旧工资卡   ¥922.23    -¥77.77 ⌐已归档                               │
├──────────────────────────────────┴──────────────────────────────────────┤
│ 已排除 1 笔非 CNY 记录 · 已排除 1 笔归档账户流水（余额仍计入）          │
└─────────────────────────────────────────────────────────────────────────┘
```

### 3.3 交互细节

| 交互     | 行为                                                                                                                                     |
| ------ | -------------------------------------------------------------------------------------------------------------------------------------- |
| 时间范围   | `<select>`：本月 / 上月 / 近6月 / 今年 / 自定义。**Q4**：今年 = `YYYY-01-01` ~ 今天；自定义 = 两个 `<input type="date">`，跨度上限 **24 个月**，超出则夹紧到 24 个月并 toast 提示 |
| 账户筛选   | 只列 `is_active=1` 且未删除的账户 + 「全部」。选中后：流水分析（A/B/C/E/F）只算该账户；D 账户余额卡片**仍显示全部账户**（Q3），但选中的那个加 `.on` 高亮                                      |
| 趋势图粒度  | 跟随时间范围：本月/上月 → 按天（最多 31 桶）；近6月/近12月/今年/自定义 → 按月。近6月/近12月固定按钮覆盖时间范围选择                                                                   |
| 分类下钻   | 点一级分类行 → 原地展开该分类的二级列表；再点收起。状态存组件局部变量，不进 URL                                                                                            |
| 空态     | 区间内无任何流水 → 整页 `.empty`：「这段时间没有账单」+ 「去记一笔」按钮（`openAdd()`）                                                                               |
| 收入为 0  | 储蓄率卡片显示 `N/A`（键 `analysis.na`），不显示 `0%`、不显示 `—`，便于测试断言                                                                                 |
| 不足两月   | 三格环比全 `N/A` + 一行说明「所选区间不足两个月，无法环比」                                                                                                     |
| 净支出为 0 | 支出构成块空态；Top5 空态                                                                                                                        |
| 净支出为负  | 金额正常显示（负号），占比列 `N/A`，并加一行提示「本期退款超过支出」                                                                                                  |
| 加载态    | 聚合是同步 SQL（1 万笔约 20~80ms），**不做骨架屏**；只做「计算中」按钮禁用，防连点重复查询                                                                                 |

### 3.4 图表选型

**手写内联 SVG，零新增依赖（+0 KB）。**

| 方案       | 体积       | 结论                            |
| -------- | -------- | ----------------------------- |
| 手写 SVG   | **0 KB** | ✅ 采用。只需柱 + 折线 + 轴标签，约 120 行代码 |
| uPlot    | ~40 KB   | 唯一值得考虑的轻量库，但为两种图引入 40KB 不划算   |
| Chart.js | ~200 KB  | 过重                            |
| ECharts  | ~1 MB    | 完全不可接受                        |

现有 vendor 已 725 KB（`sql-wasm.wasm` 671 KB + `sql-wasm.js` 54 KB），再加图表库会让首屏雪上加霜。SVG 由 `viewBox` + `preserveAspectRatio` 自适应，`currentColor` + CSS 变量取色，暗色主题自动跟随。

---

## 4. SQL 聚合草案

统一入口：新文件 `src/db/analysis-queries.mjs`，导出**纯函数**（拼 SQL + 参数），不碰数据库句柄 —— 这样能脱离浏览器单测。`web/data.mjs` 只做「调用 + 映射」。

公共片段（JS 里拼字符串，避免 SQL 层重复）：

```js
const WHERE = [
  't.deleted_at IS NULL',
  "t.status = 'CONFIRMED'",
  "t.currency_code = 'CNY'",
  't.txn_date BETWEEN ? AND ?',
];
// accId: 追加 'AND (t.from_account_id = ? OR t.to_account_id = ?)'
// archived: 追加 'AND t.from_account_id NOT IN (?,?)' + 'AND (t.to_account_id IS NULL OR t.to_account_id NOT IN (?,?))'
```

### S1 概览（1 条 SQL）

```sql
SELECT
  COALESCE(SUM(CASE WHEN t.type='INCOME'  THEN t.amount_cents END), 0) AS income_cents,
  COALESCE(SUM(CASE WHEN t.type='EXPENSE' THEN t.amount_cents END), 0) AS expense_cents,
  COALESCE(SUM(CASE WHEN t.type='REFUND'  THEN t.amount_cents END), 0) AS refund_cents
FROM txn t
WHERE /* 公共过滤 */;
```

### S2 月度/日度趋势（1 条 SQL，SQL 分桶）

```sql
SELECT substr(t.txn_date, 1, 7) AS ym,
  COALESCE(SUM(CASE WHEN t.type='INCOME'  THEN t.amount_cents END), 0) AS income_cents,
  COALESCE(SUM(CASE WHEN t.type='EXPENSE' THEN t.amount_cents END), 0) AS expense_cents,
  COALESCE(SUM(CASE WHEN t.type='REFUND'  THEN t.amount_cents END), 0) AS refund_cents
FROM txn t
WHERE /* 公共过滤 */
GROUP BY ym ORDER BY ym;
```

按天时把 `substr(...,1,7)` 换成 `t.txn_date`。

**注意**：`GROUP BY substr(txn_date,1,7)` 无法用索引完成分组，SQLite 会先按 `idx_txn_date` 做范围扫描、再用临时 B-tree 分组。1 万笔实测预期 15~40ms，可接受。空桶（某月无数据）在 **JS 侧补零**，不依赖 SQL 生成完整月份序列。

### S3 分类占比（2 条 SQL：一级 + 二级，均在 SQL 内聚合）

```sql
-- 一级
SELECT COALESCE(c.parent_id, c.id, '__none__') AS top_id,
       SUM(CASE WHEN t.type='EXPENSE' THEN t.amount_cents ELSE -t.amount_cents END) AS net_cents,
       SUM(CASE WHEN t.type='EXPENSE' THEN t.amount_cents ELSE 0 END) AS gross_cents
FROM txn t LEFT JOIN category c ON c.id = t.category_id
WHERE /* 公共过滤 */ AND t.type IN ('EXPENSE','REFUND')
GROUP BY top_id ORDER BY net_cents DESC;

-- 二级（下钻用，同一 CTE 只改 GROUP BY）
SELECT COALESCE(c.id, '__none__') AS leaf_id,
       COALESCE(c.parent_id, c.id, '__none__') AS top_id,
       SUM(CASE WHEN t.type='EXPENSE' THEN t.amount_cents ELSE -t.amount_cents END) AS net_cents
FROM txn t LEFT JOIN category c ON c.id = t.category_id
WHERE /* 公共过滤 */ AND t.type IN ('EXPENSE','REFUND')
GROUP BY leaf_id ORDER BY net_cents DESC;
```

返回行数 ≤ 分类数（常数级），JS 侧按 `top_id` 嵌套。**没有把流水拉进内存。**

### S4 账户余额与本期变动（1 条 SQL，UNION ALL 分支各自走索引）

```sql
WITH flow AS (
  SELECT t.to_account_id   AS acc_id,  t.amount_cents AS delta, t.txn_date
    FROM txn t WHERE /* 公共过滤 */ AND t.type IN ('INCOME','REFUND')
  UNION ALL
  SELECT t.from_account_id AS acc_id, -t.amount_cents AS delta, t.txn_date
    FROM txn t WHERE /* 公共过滤 */ AND t.type = 'EXPENSE'
  UNION ALL
  SELECT t.from_account_id AS acc_id, -t.amount_cents AS delta, t.txn_date
    FROM txn t WHERE /* 公共过滤 */ AND t.type = 'TRANSFER'
  UNION ALL
  SELECT t.to_account_id   AS acc_id,  t.amount_cents AS delta, t.txn_date
    FROM txn t WHERE /* 公共过滤 */ AND t.type = 'TRANSFER'
)
SELECT a.id, a.name, a.type, a.is_active, a.opening_balance_cents,
       a.opening_balance_cents + COALESCE(SUM(f.delta), 0) AS balance_cents,
       COALESCE(SUM(f.delta), 0) AS period_delta_cents
FROM account a
LEFT JOIN flow f ON f.acc_id = a.id
WHERE a.deleted_at IS NULL
GROUP BY a.id
ORDER BY a.sort_no, a.name;
```


**关键点**：

- 余额是**全期**累计，所以这条 SQL 的 `txn_date` 过滤不能是「本期」——它必须是「全期」（即不传 `:from/:to`，或传 `'0000-01-01'`~`'9999-12-31'`）。本期变动用 `SUM(CASE WHEN t.txn_date BETWEEN ? AND ? THEN f.delta ELSE 0 END)` 单独算。**这是本方案唯一容易写错的地方，代码里必须有注释。**
- 用 `UNION ALL` 四分支而不是 `JOIN ... ON (from=a OR to=a)`：后者会让 `OR` 破坏索引选择，退化成笛卡尔扫描。
- 归档账户**不参与**公共过滤里的归档排除（Q3）。

### S5 Top5 一级分类

```sql
SELECT COALESCE(c.parent_id, c.id, '__none__') AS top_id,
       SUM(CASE WHEN t.type='EXPENSE' THEN t.amount_cents ELSE -t.amount_cents END) AS net_cents
FROM txn t LEFT JOIN category c ON c.id = t.category_id
WHERE /* 公共过滤 */ AND t.type IN ('EXPENSE','REFUND')
GROUP BY top_id
HAVING net_cents > 0
ORDER BY net_cents DESC LIMIT 5;
```

### S6 环比

复用 S2 的结果（相邻两桶），**不额外查询**。相邻月判定用整数序数 `y*12 + (m-1)` 做差，**禁止用字符串减法** —— 否则 12 月 → 次年 1 月会算错。

### S7 被排除的笔数（2 条小查询）

```sql
SELECT COUNT(*) AS n FROM txn t
WHERE t.deleted_at IS NULL AND t.status='CONFIRMED'
  AND t.currency_code <> 'CNY' AND t.txn_date BETWEEN ? AND ?;

SELECT COUNT(*) AS n FROM txn t
WHERE t.deleted_at IS NULL AND t.status='CONFIRMED' AND t.currency_code='CNY'
  AND t.txn_date BETWEEN ? AND ?
  AND (t.from_account_id IN (/*归档账户 id*/) OR t.to_account_id IN (/*归档账户 id*/));
```

### 4.1 所需索引

**结论：现有索引已完全覆盖，v3 不新增索引，只在表重建时原样重建。**

| 查询                | 用到的现有索引                            | 位置             |
| ----------------- | ---------------------------------- | -------------- |
| S1 / S2 / S3 / S5 | `idx_txn_date`（范围扫描）               | `v1.sql:91`    |
| S4                | `idx_txn_to` / `idx_txn_from`      | `v1.sql:92-93` |
| S3 的 JOIN         | `idx_txn_category` + `category` 主键 | `v1.sql:94`    |
| S7                | `idx_txn_date`                     | `v1.sql:91`    |

**若 bench 实测 S2/S3 超过 300ms**，再加一条部分覆盖索引（v4 或并入 v3）：

```sql
CREATE INDEX idx_txn_analysis ON txn(txn_date, type, amount_cents, status, currency_code)
  WHERE deleted_at IS NULL;
```

先不预置 —— 10k 量级下临时 B-tree 分组是够的，加了反而拖慢写入与增大库体积。

---

## 5. schema v3 设计（REFUND）

### 5.1 目标结构

```sql
-- type 枚举 + 方向 CHECK 同时修改，只能整表重建
CREATE TABLE txn_new (
  id                TEXT PRIMARY KEY,
  type              TEXT NOT NULL CHECK (type IN ('INCOME','EXPENSE','TRANSFER','REFUND')),
  amount_cents      INTEGER NOT NULL CHECK (amount_cents > 0),
  from_account_id   TEXT REFERENCES account(id),
  to_account_id     TEXT REFERENCES account(id),
  category_id       TEXT REFERENCES category(id),
  refund_of_txn_id  TEXT REFERENCES txn_new(id),        -- 新增，可空（Q7=7A）
  occurred_at_utc   TEXT NOT NULL,
  txn_date          TEXT NOT NULL,
  tz_id             TEXT NOT NULL DEFAULT 'Asia/Shanghai',
  tz_offset_minutes INTEGER NOT NULL DEFAULT 480,
  note              TEXT,
  payee             TEXT,
  currency_code     TEXT NOT NULL DEFAULT 'CNY',
  import_batch_id   TEXT,
  import_hash       TEXT,
  idempotency_key   TEXT,
  status            TEXT NOT NULL DEFAULT 'CONFIRMED' CHECK (status IN ('CONFIRMED','VOID')),
  void_reason       TEXT,
  owner_id          TEXT NOT NULL DEFAULT 'local',
  household_id      TEXT,
  member_id         TEXT,
  external_ref      TEXT,                                -- v2 已有，必须带上
  created_at_utc    TEXT NOT NULL,
  updated_at_utc    TEXT NOT NULL,
  deleted_at        TEXT,
  CHECK (
    (type = 'TRANSFER'
      AND from_account_id IS NOT NULL AND to_account_id IS NOT NULL
      AND from_account_id <> to_account_id AND category_id IS NULL)
    OR (type = 'EXPENSE'
      AND from_account_id IS NOT NULL AND to_account_id IS NULL)
    OR (type = 'INCOME'
      AND to_account_id IS NOT NULL AND from_account_id IS NULL)
    OR (type = 'REFUND'                                     -- 新增分支
      AND to_account_id IS NOT NULL AND from_account_id IS NULL
      AND refund_of_txn_id IS NULL OR (type='REFUND' AND refund_of_txn_id IS NOT NULL))
  )
);
```

> ⚠️ 上面最后一行 CHECK 写法需要收紧，正式脚本里用：
>
> ```sql
> OR (type = 'REFUND' AND to_account_id IS NOT NULL AND from_account_id IS NULL)
> ```
>
> 并在 `refund_of_txn_id` 上加独立 CHECK：`CHECK (refund_of_txn_id IS NULL OR type = 'REFUND')` —— 即「只有退款能关联原支出」，但**不强制**退款必须关联（Q7=7A）。

### 5.2 迁移步骤（`src/db/schema/v3.sql`）

```sql
PRAGMA legacy_alter_table = 1;      -- 避免 RENAME 时改写其他对象里的引用
BEGIN;
CREATE TABLE txn_new (...);         -- 见 5.1
INSERT INTO txn_new (id,type,amount_cents,from_account_id,to_account_id,category_id,
                     occurred_at_utc,txn_date,tz_id,tz_offset_minutes,note,payee,
                     currency_code,import_batch_id,import_hash,idempotency_key,
                     status,void_reason,owner_id,household_id,member_id,external_ref,
                     created_at_utc,updated_at_utc,deleted_at)
  SELECT id,type,amount_cents,from_account_id,to_account_id,category_id,
         occurred_at_utc,txn_date,tz_id,tz_offset_minutes,note,payee,
         currency_code,import_batch_id,import_hash,idempotency_key,
         status,void_reason,owner_id,household_id,member_id,external_ref,
         created_at_utc,updated_at_utc,deleted_at
  FROM txn;
DROP TABLE txn;
ALTER TABLE txn_new RENAME TO txn;
-- 重建 v1 的 8 个普通索引 + 2 个部分唯一索引（v2 的 idx_txn_month_cat 也要重建）
CREATE INDEX idx_txn_occurred ON txn(occurred_at_utc);
CREATE INDEX idx_txn_date     ON txn(txn_date);
CREATE INDEX idx_txn_from     ON txn(from_account_id);
CREATE INDEX idx_txn_to       ON txn(to_account_id);
CREATE INDEX idx_txn_category ON txn(category_id);
CREATE INDEX idx_txn_type     ON txn(type);
CREATE INDEX idx_txn_status   ON txn(status);
CREATE INDEX idx_txn_deleted  ON txn(deleted_at);
CREATE INDEX idx_txn_month_cat ON txn(txn_date, category_id);
CREATE UNIQUE INDEX uq_txn_import_hash ON txn(import_hash) WHERE import_hash IS NOT NULL AND deleted_at IS NULL;
CREATE UNIQUE INDEX uq_txn_idem        ON txn(idempotency_key) WHERE idempotency_key IS NOT NULL AND deleted_at IS NULL;
COMMIT;
```

**事实核对**：`PRAGMA foreign_keys` 在本项目**从未开启**（`grep -rn "foreign_keys" src/ web/` 无结果），SQLite 默认 OFF，故表重建不需要处理 FK 约束顺序。但**不要**因此假设 FK 生效 —— 这是既有事实，不是本方案引入的。

### 5.3 回滚脚本（`src/db/schema/v3.down.sql`）

Down 不能直接重建回 v2 表 —— 那样 `REFUND` 行会被 CHECK 拒绝而**丢数据**。做法：

```sql
-- 1. 先把 REFUND 降级为 INCOME（保数据不丢，语义近似：钱确实回到了账户）
UPDATE txn SET type='INCOME', refund_of_txn_id=NULL WHERE type='REFUND';
-- 2. 再重建回 v2 结构（type 三值 + 无 refund_of_txn_id）
-- 3. 重建索引
```

脚本头部注释必须写明：**down 是有损的（退款语义丢失），执行前必须先备份**。回滚优先走备份恢复，`v3.down.sql` 只是兜底。

### 5.4 迁移执行器的既有缺口（本次要补）

`web/data.mjs:64-72` 的 `migrateTo()` 直接 `database.exec(up)` 后 `PRAGMA user_version=N`，**没有迁移前备份**，而 `docs/MIGRATION_LOG.md` 规则 1 要求「任何 schema 变更前必须先备份」。

现状下失败是安全的（迁移在内存副本上跑，`flush()` 未执行 → 磁盘旧槽不变，重启回到 v2）。但用户看不到任何备份产物。**M-A 要在 `migrateTo()` 前加一次快照**：失败则不继续迁移。

> **实施结果（§10）**：浏览器没有文件系统，快照最终落在 IndexedDB 的  
> `safety:pre-migrate-v<N>` 键（`web/idb-slots.mjs` 的 `putSafety`），不是 `.blbk` 文件；  
> `data/backup/pre-migrate-v<N>.blbk` 是方案阶段的设想，未采用。

### 5.5 v3 连带影响清单（逐项，已核对代码）

| 文件:行                                    | 现状                                                     | 改动                                                                     |
| --------------------------------------- | ------------------------------------------------------ | ---------------------------------------------------------------------- |
| `web/data.mjs:258`                      | `if (!['EXPENSE','INCOME','TRANSFER'].includes(type))` | 加 `'REFUND'`                                                           |
| `web/data.mjs:273-285`                  | 三路分支设 from/to/cat                                      | 加 `REFUND` 分支：`to` 必填、`from` 必须为空、`cat` 可选、`refundOfTxnId` 可选          |
| `web/data.mjs:150-164` `accountBalance` | 内存遍历，处理 INCOME/EXPENSE/TRANSFER                        | 加 `REFUND`（`to_account_id === id` → `+amount`）                         |
| `web/data.mjs:165-179` `monthlyStats`   | 只取 INCOME/EXPENSE                                      | 加 REFUND 与 §1.1 过滤（见 §2 末）                                             |
| `src/db/import-plan.mjs:61`             | `isIn ? 'INCOME' : 'EXPENSE'`                          | 三分支：退款行 → `'REFUND'`                                                   |
| `src/import/pipeline.mjs:137`           | `REFUNDED` → SKIP                                      | 按 Q8 处理                                                                |
| `web/app.mjs:239-241`                   | `typeLabels` 三键                                        | 加 `REFUND: t('export.typeRefund')`                                     |
| `web/app.mjs:408-416`                   | 列表符号/颜色 `+/-/⇄`                                        | 加 REFUND（`+`、`.pos`、`↩`）                                               |
| `web/app.mjs:587-651` `openAdd`         | 三类型按钮 + 分支                                             | 加「退款」按钮；选退款时只显示「退回账户」+ 可选「原支出」                                         |
| `src/export/ledger-rows.mjs`            | 类型列取 `typeLabels`                                      | 无需改代码，靠 i18n 补键                                                        |
| `web/i18n.mjs`                          | 204 键                                                  | 加 `form.refund`、`export.typeRefund`、`err.REFUND_*` 等                   |
| `tools/verify_schema.py`                | 19 项断言                                                 | 加：REFUND 方向 CHECK 生效、`refund_of_txn_id` 只允许 REFUND、v3 表重建后索引齐全、旧数据行数不变 |
| `tools/gen-schema-sql.mjs`              | 生成 `schema-sql.mjs`                                    | 跑一次 `npm run gen:schema-sql` 并 `--check` 入 gate                        |
| `docs/MIGRATION_LOG.md`                 | 4 条记录                                                  | 加第 5 条                                                                 |

---

## 6. 固定 fixture 与手算期望值

新文件 `tools/gen_analysis_fixture.mjs` 生成确定性数据（固定 id、固定日期，无随机），供单测与 bench 共用。

**账户**：现金 `a_cash`（期初 ¥200）、招行 `a_bank`（期初 ¥5,000）、支付宝 `a_alipay`（期初 ¥500）、旧工资卡 `a_old`（期初 ¥1,000，**归档** `is_active=0`）  
**分类**：餐饮 `c_food` → 外卖 `c_food_take`；交通 `c_traffic` → 地铁 `c_traffic_metro`；房租 `c_home`；工资 `c_salary`

**流水（17 笔）**

| #  | 日期         | type     | 金额(分)  | from     | to       | 分类              | 备注                     |
| -- | ---------- | -------- | ------ | -------- | -------- | --------------- | ---------------------- |
| 1  | 2026-11-02 | EXPENSE  | 350000 | a_bank   | —        | c_home          | 房租                     |
| 2  | 2026-11-03 | EXPENSE  | 3250   | a_alipay | —        | c_food_take     | 午饭                     |
| 3  | 2026-11-04 | EXPENSE  | 4500   | a_alipay | —        | c_food_take     | 晚饭                     |
| 4  | 2026-11-05 | EXPENSE  | 600    | a_alipay | —        | c_traffic_metro | 地铁                     |
| 5  | 2026-11-06 | EXPENSE  | 900    | a_cash   | —        | c_traffic       | 打车                     |
| 6  | 2026-11-10 | INCOME   | 800000 | —        | a_bank   | c_salary        | 月薪                     |
| 7  | 2026-11-12 | REFUND   | 1500   | —        | a_alipay | c_food_take     | 外卖退款（`refund_of` = #2） |
| 8  | 2026-11-13 | TRANSFER | 50000  | a_bank   | a_cash   | —               | 取现                     |
| 9  | 2026-11-07 | EXPENSE  | 9999   | a_cash   | —        | c_food          | **已软删除**               |
| 10 | 2026-11-08 | EXPENSE  | 7777   | a_old    | —        | c_food          | **归档账户**               |
| 11 | 2026-11-09 | INCOME   | 100    | —        | a_alipay | —               | **USD**（排除）            |
| 12 | 2026-10-02 | EXPENSE  | 350000 | a_bank   | —        | c_home          | 房租                     |
| 13 | 2026-10-10 | INCOME   | 800000 | —        | a_bank   | c_salary        | 月薪                     |
| 14 | 2026-10-15 | EXPENSE  | 12000  | a_alipay | —        | c_food          | 吃饭                     |
| 15 | 2026-09-02 | EXPENSE  | 350000 | a_bank   | —        | c_home          | 房租                     |
| 16 | 2026-09-10 | INCOME   | 780000 | —        | a_bank   | c_salary        | 月薪                     |
| 17 | 2026-09-20 | TRANSFER | 30000  | a_bank   | a_cash   | —               | 取现                     |

**手算期望（本月 2026-11，账户=全部）**

| 指标         | 值                                                               | 推导                                                  |
| ---------- | --------------------------------------------------------------- | --------------------------------------------------- |
| income     | `800000`                                                        | #6                                                  |
| expense    | `359250`                                                        | 350000+3250+4500+600+900（#9 软删、#10 归档、#11 非CNY 均排除） |
| refund     | `1500`                                                          | #7                                                  |
| netExpense | `357750`                                                        | 359250−1500                                         |
| netSaving  | `442250`                                                        | 800000−357750                                       |
| savingRate | `55.3%`                                                         | 442250/800000 = 0.5528125                           |
| 分类净支出      | 房租 `350000`、餐饮 `6250`、交通 `1500`                                 | 餐饮 3250+4500−1500；交通 600+900                        |
| 占比         | 97.8% / 1.7% / 0.4%                                             | 350000/357750、6250/357750、1500/357750               |
| Top5       | 房租、餐饮、交通（仅 3 项）                                                 | 净额 > 0 的分类只有 3 个                                    |
| 账户余额       | a_cash `99100`、a_bank `1750000`、a_alipay `31150`、a_old `92223`  | 见下                                                  |
| 本期变动       | a_cash `+49100`、a_bank `+400000`、a_alipay `−6850`、a_old `−7777` |                                                     |
| 环比 收入      | `0.0%`                                                          | (800000−800000)/800000                              |
| 环比 净支出     | `−1.2%`                                                         | 10月净支出 362000 → (357750−362000)/362000 = −1.174%    |
| 环比 净储蓄     | `+1.0%`                                                         | 10月净储蓄 438000 → (442250−438000)/438000 = +0.971%    |


**余额推导**
- `a_cash` = 20000 − 900(#5) + 50000(#8转入) + 30000(#17转入) = **99100**
- `a_bank` = 500000 + 800000(#6) + 800000(#13) + 780000(#16) − 350000(#1) − 350000(#12) − 350000(#15) − 50000(#8转出) − 30000(#17转出) = **1750000**
- `a_alipay` = 50000 − 3250 − 4500 − 600 − 12000(#14) + 1500(#7) = **31150**
- `a_old` = 100000 − 7777(#10) = **92223**（归档账户，余额卡片仍显示）

这些常量**手写进测试**，不从被测代码里算 —— 否则测试跟着 bug 一起错。

---

## 7. 实施计划（4 个里程碑）

### M-A · schema v3 + REFUND 全链路（阻塞项确认后开工）

**变更文件**
- 新增：`src/db/schema/v3.sql`、`v3.down.sql`、`tests/schema-v3.test.mjs`
- 修改：`src/db/migrations.mjs`（+1 条，`LATEST_VERSION` 自动变 3）、`src/db/schema-sql.mjs`（重新生成）、`web/data.mjs`（`createTxn`/`accountBalance`/`monthlyStats`/`migrateTo` 备份）、`src/db/import-plan.mjs`、`src/import/pipeline.mjs`、`src/import/normalize.mjs`（若需区分退款类型）、`web/app.mjs`（手工记账第 4 类型）、`web/i18n.mjs`、`tools/verify_schema.py`、`docs/MIGRATION_LOG.md`

**测试**
- `v2 → v3 → v2` 往返：行数不变、`external_ref` 不丢、索引齐全、`PRAGMA integrity_check='ok'`
- REFUND 方向 CHECK：`from` 非空被拒、`to` 为空被拒
- `refund_of_txn_id` 挂在非 REFUND 行被拒
- 旧 v2 库升级后所有历史查询结果与升级前逐字节一致（用 fixture 快照比对）
- 导入含退款的对账单 → 退款行落库为 REFUND，不再 SKIP

**回滚**：`git revert` + 用户库执行 `v3.down.sql`（有损，先备份）；或直接恢复 IndexedDB 的 `safety:pre-migrate-v2` 安全快照

---

### M-B · 聚合层（纯函数 + 门面）

**变更文件**
- 新增：`src/db/analysis-queries.mjs`（S1~S7 的 SQL 构造器，纯函数）、`tests/analysis-queries.test.mjs`、`tools/gen_analysis_fixture.mjs`
- 修改：`web/data.mjs`（新增 6 个门面：`analysisSummary`/`analysisTrend`/`analysisByCategory`/`analysisAccounts`/`analysisTop`/`analysisExcluded`）

**测试**：用 §6 fixture 逐条断言 §6 的期望常量；另测收入为 0、单月、跨年（2026-12 → 2027-01 环比）、净支出为 0、净支出为负 五个边界。

**回滚**：`git revert`。纯新增，不影响既有页面。

---

### M-C · 页面与 i18n

**变更文件**
- 新增：`web/analysis.mjs`（`analysisView()` + `bindAnalysis()`，含手写 SVG 图表）
- 修改：`web/app.mjs`（路由 + 挂视图 + 退款弹窗，共 4 处）、`web/index.html`（导航 1 行）、`web/i18n.mjs`（zh/en **各新增 54 键**，其中 `analysis.*` 41 个，258/258 完全对齐）、`web/styles.css`（分析页样式块）

**测试**：`tools/ui-analysis-verify.mjs`（CDP E2E）——中英切换后标签/货币/日期/轴标签全对、空态、单月、跨年、断网（`Network.emulateNetworkConditions offline`）后页面完整可用。

**回滚**：`git revert`。导航按钮与分析页一起消失，其余页面不受影响。

---

### M-D · 性能实测 + 发布

**变更文件**：新增 `tools/analysis-bench.mjs`、`CHANGELOG.md` 加 0.4.0 条目、`package.json` 升 `0.4.0`（minor）

**实测方法（写进报告，可复现）**
1. 生成 1 万笔 fixture（24 个月 × 5 账户 × 12 分类，确定性随机种子）
2. CDP 打开应用，`performance.now()` 在 `DOMContentLoaded` 与 `#analysisReady` 各打一点
3. 「首屏可交互」定义：`init()` 完成 + 首页 DOM 渲染完成 + 首个可点元素响应点击，取 `performance.now() - navigationStart`
4. 跑 10 轮，报 p50 / p95；同时单独计时 S1~S7 每条 SQL
5. 阈值：**p95 < 1500ms**。超了先查 `loadMirror()`（`web/data.mjs:74-80` 启动时全量读 txn），必要时改成惰性加载 —— 那属于 M1 数据层的既有问题，会单独报给你，不在本模块偷偷改

**回滚**：版本号回退 + `git revert`，无 schema 变更。

---

## 8. 验收对照

| 验收项 | 覆盖位置 |
|---|---|
| fixture 下指标与手算一致 | §6 常量 → `tests/analysis.test.mjs` |
| 转账不计收支 | fixture #8/#17，断言 `income`/`expense` 不含 50000/30000 |
| 退款按确认口径冲减 | fixture #7，`netExpense` = 357750 |
| 收入为 0 → 储蓄率与环比 N/A | `tests/analysis.test.mjs` 边界用例 |
| 中英切换无硬编码 | `tools/ui-analysis-verify.mjs` 双语截图 + 断言文本 |
| 断网可用 | E2E 离线模式 |
| 空数据 / 单月 / 跨年 | 3 个独立用例 |
| 1 万笔首屏 < 1.5s | `tools/analysis-bench.mjs` p95 |
| 聚合在 SQL 层 | 代码审查：`analysis-queries.mjs` 里没有任何 `SELECT *` 拉流水 |

---

## 9. 口径确认结果（已确认，2026-11-15）

用户答复「按你推荐的走」，据此锁定：

| 问题 | 结论 |
|---|---|
| Q1 新增 REFUND | **确认 C** —— 推翻原「不得发明新类型」的约束，接受 schema v3 表重建 |
| Q6 退款口径 | **6A 冲减支出**：净支出 = 支出 − 退款 |
| Q7 关联原支出 | **7A 可选关联**（`refund_of_txn_id` 可空） |
| Q8 导入侧退款 | **8A 导入为 REFUND** |
| 首页口径统一 | **同意**，`monthlyStats()` 复用分析页过滤条件 |
| 附带的 Q2/Q3/Q4/Q5 | 只统计 CNY + 提示排除笔数；流水排除归档账户但余额卡片始终包含；今年 = 1/1~今天、自定义上限 24 月；允许改 `index.html` / `ROUTES` / `data.mjs` |

---

## 10. 实施记录（以本节为准）

### 10.1 里程碑结果

| 里程碑 | 变更文件 | 测试结果 | 回滚方法 |
|---|---|---|---|
| **M-A** schema v3 + REFUND 全链路 | 新增 `src/db/schema/v3.sql`、`v3.down.sql`；改 `src/db/migrations.mjs`（注册 v3）、`src/db/schema-sql.mjs`（重生成）、`tools/verify_schema.py`（62 项断言）、`web/idb-slots.mjs`（`putSafety`/`getSafety`）、`web/data.mjs`（migrateTo 备份 + createTxn/accountBalance/monthlyStats）、`src/db/import-plan.mjs`、`src/import/pipeline.mjs`、`web/app.mjs`、`web/i18n.mjs`、`docs/MIGRATION_LOG.md` | `verify_schema.py` 62 项全绿：v2→v3→v2 往返、`external_ref` 取值与 12 个索引不丢、REFUND 方向 CHECK 5 类非法写入全被拒；`npm test` 167 例全绿 | `git revert`；用户库优先恢复 `safety:pre-migrate-v2` 快照，兜底 `v3.down.sql`（**有损**：REFUND→INCOME） |
| **M-B** 聚合层 + fixture | 新增 `src/db/analysis-queries.mjs`、`tools/gen_analysis_fixture.mjs`、`tests/analysis.test.mjs`；`web/data.mjs` 新增 `analysisData()` 门面 | 28 例手算常量断言全绿，覆盖转账/退款/软删/归档/非CNY/收入为0/空区间/单月/跨年/24 月上限 | `git revert`，纯新增，不影响既有页面 |
| **M-C** 页面 + i18n | 新增 `web/analysis.mjs`；改 `web/app.mjs`（路由/挂视图/退款弹窗）、`web/index.html`、`web/i18n.mjs`（zh/en 各 34 键）、`web/styles.css` | `tools/ui-analysis-verify.mjs` 21/21；`tools/ui-analysis-walkthrough.mjs` **真人路径 12/12**；中英切换、断网切页均通过 | `git revert`，导航与分析页一起消失 |
| **M-D** 实测 + 发布准备 | 新增 `tools/analysis-bench.mjs`、`tools/ui-analysis-verify.mjs`、`tools/ui-analysis-walkthrough.mjs`；改 `package.json`（0.4.0 + 3 个脚本）、`CHANGELOG.md`、`docs/MIGRATION_LOG.md` | `npm run gate` 167/167；bench 见 §10.3 | 版本号回退 + `git revert` |

### 10.2 对方案 v2 的偏差（如实登记）

| # | 方案原文 | 实际做法 | 原因 |
|---|---|---|---|
| 1 | 本月 = 1 号 ~ 今天 | **本月取整月**（1 号 ~ 月末） | 环比要和「上月整月」可比；半个月比整月会算出 −50% 的假信号 |
| 2 | 环比 = 本期 vs 上期（未定义上期） | `previousRange()`：紧邻的**等长前区间**；整月对齐时首尾对齐到月初/月末 | 避免「今年 vs 去年同期」的歧义；已在 CHANGELOG 已知限制里写明 |
| 3 | 迁移前备份写入 `data/backup/pre-migrate-v<N>.blbk` | **IndexedDB `safety:pre-migrate-v<N>` 键** | 浏览器没有文件系统；`createBackup` 需要用户口令，自动迁移拿不到 |
| 4 | 「现有索引已覆盖，v3 不新增索引」 | 表重建时**新增 `idx_txn_refund_of`** | 新列 `refund_of_txn_id` 需要按原支出反查退款；新建表时顺带建，无额外写入开销 |
| 5 | Q8「退款行不再跳过」 | **只导入 `direction !== OUT` 的退款行**；「支出 + 已全额退款」（微信那种）仍跳过，记 `REFUND_SKIPPED` / `skipReason=OUT_DIRECTION` | 那一行其实是「原支出被标注退款」，账单没给退款入账的独立凭证；当 REFUND 会吞掉整笔支出，当 EXPENSE 又会高估支出 |
| 6 | 未提及 | **「不计收支」（NEUTRAL）行显式跳过** | 实跑发现这类行（支付宝余额宝存取、内部划转）此前被当成 EXPENSE 落库，虚增支出，与「转账不计收支」口径冲突 |
| 7 | 趋势图折线 = 净储蓄 | 日视图折线改为**累计净储蓄**，月视图仍为期间净储蓄 | 按天的净储蓄会在发薪日冲出单点尖峰，把其余 29 天的柱子压成一条线 |
| 8 | 真人实跑前未发现 | 手工记退款关联原支出时，**退回账户自动对齐到原支出的付款账户** | 原先默认是「第二个账户」，现金付的款却退到银行卡，两个账户余额都不对 |
| 9 | 「断网状态页面完整可用」 | 验收口径收窄为**页面加载后断网仍完整可用** | 断网冷启动需要 Service Worker 预缓存，属 M6 PWA，本版未实现；CDP 的 offline 会连本地静态资源一起掐断，无法用「断网后刷新」来测 |

### 10.3 1 万笔性能实测（`reports/m8-analysis-bench.json`）

数据：10,000 笔 / 24 个月 / 5 账户 / 12 分类，确定性种子 `20261115`，库约 3.8 MB。

| 指标 | p50 | p95 | 阈值 | 结论 |
|---|---|---|---|---|
| 首屏可交互（`__appReadyAt`，零点即 navigationStart，8 轮） | 566 ms | **736 ms** | < 1500 ms | ✅ |
| 分析页渲染（hash 切换 → `#analysisReady`，含 9 条聚合 SQL + SVG） | 83.2 ms | 131.5 ms | — | ✅ |
| 最慢单条 SQL（S4 账户余额，20 轮） | 42.0 ms | 75.6 ms | — | ✅ |
| 其余 8 条 SQL | 3.3–8.5 ms | 5.3–16.5 ms | — | ✅ |

聚合返回行数：S1 = 1、S2 = 6/168 桶、S3 ≤ 10、S5 = 5、S4 = 5（账户数），**没有任何全量流水入内存**。
首屏时间主要来自 `loadMirror()`（M1 既有实现，启动时全量读 txn），不是本次新增代码；本模块没有改动它。

### 10.4 真人操作路径（`tools/ui-analysis-walkthrough.mjs`，12/12）

清空站点数据 → 设置页点「载入演示数据」→ 点「记一笔」→ 切「退款」→ 填 ¥15.00 并关联「午餐」原支出 → 保存 → 首页支出从 ¥164.50 变 **¥149.50** → 点导航「分析」→ 四卡 **¥12,000.00 / ¥149.50 / ¥11,850.50 / 98.8%**、环比 N/A → 下钻「餐饮」见「午餐 ¥17.50」→ 上月空态 → 近 6 月趋势 → 中英切换 → 加载后断网切页仍可用。
截图 11 张在 `reports/ui/walk-*.png`，报告在 `reports/m8-walkthrough.json`。

### 10.5 尚未完成 / 需你决定

- **v0.4.0 已于 2026-11-15 发布**（`reports/release-0.4.0.json`）；仓库仍无 remote，产物以 zip + git bundle 形式交付。
  发布后补测**浏览器端 v2→v3 迁移 E2E 9/9**（`tools/ui-migration-v3-verify.mjs`）：注入真实 v2 库 →
  `init()` 自动升级 → 读回槽字节核对 `user_version=3` / 数据零丢失 / 安全快照逐字节一致 /
  刷新不重复迁移。§10.5 原先列的头号风险点已闭环。
- 发版前修好两处发布链路缺陷：`build-release.mjs` 不再清空整个 `dist/`（保住 0.3.0 产物），`release-smoke.mjs` 的报告名/版本断言/截图名改为从 `package.json` 派生。
- M6 PWA 真离线冷启动、M7 Capacitor 仍未开始。

---

以及一句确认：**Q1=C 会推翻你原来"不得发明新类型"的要求，需要走 schema v3 表重建，你确认这个取舍吗？**（已于 2026-11-15 确认）
