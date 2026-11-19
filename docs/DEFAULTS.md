# 预置默认账户与分类 · 设计说明

> 状态：已实现（v0.6.0）。**无 schema 变更**（仍是 v3），只新增了一张 `app_meta` 标记。
> 目的：把新用户的初始配置成本降到零——打开就能记第一笔账，不用先建账户建分类。

## 1. 要解决什么

空白账本的第一屏是空的：没有账户就记不了账，没有分类统计就是一团。
如果让用户从零配置，绝大多数人会在第一步就放弃。但预置做过头也会反噬：

| 风险 | 本方案的处理 |
|---|---|
| 分类塞太多，选起来比新建还累 | 一级只有 10 个，二级只在真正需要细分的地方出现 |
| 预置项被当成「系统内置」不能动 | 全部是普通记录，没有任何只读标记，可改名、可删除 |
| 每次启动重复插入，账户列表越用越长 | `app_meta` 标记 + 空表检查，双保险幂等 |
| 老用户升级后被塞进一堆陌生账户 | 已有数据的库只补标记，**一条都不插** |
| 删光了又冒出来 | 标记先于数据落盘，删空后不会复活 |

## 2. 数据集

### 账户（4 个，期初余额一律 0）

| id | 中文 | English | 类型 |
|---|---|---|---|
| `def_acc_cash` | 现金 | Cash | `CASH` |
| `def_acc_bank` | 银行卡 | Bank card | `BANK` |
| `def_acc_alipay` | 支付宝 | Alipay | `PLATFORM` |
| `def_acc_wechat` | 微信钱包 | WeChat Wallet | `PLATFORM` |

选这四个的理由：覆盖了国内日常记账 99% 的资金入口（现金 + 一张主卡 + 两个支付平台）。
不预置信用卡、花呗、投资账户——这些是**少数人**的额外配置，让需要的人自己加一行更合适。

### 分类（14 项 = 10 个一级 + 4 个二级）

| 一级 | 二级 | 方向 |
|---|---|---|
| 餐饮 `def_cat_food` | 外卖 `def_cat_takeout`、买菜 `def_cat_grocery` | OUT |
| 交通 `def_cat_traffic` | 公共交通 `def_cat_transit`、打车 `def_cat_taxi` | OUT |
| 购物 `def_cat_shop` | 日用品 `def_cat_daily` | OUT |
| 居家 `def_cat_home` | 房租 `def_cat_rent` | OUT |
| 娱乐 `def_cat_fun` | — | OUT |
| 其他支出 `def_cat_other_out` | — | OUT |
| 工资 `def_cat_salary` | — | IN |
| 其他收入 `def_cat_other_in` | — | IN |

层级设计原则：**只有「同一笔钱经常需要区分」的地方才开二级**。
餐饮里外卖和买菜是两笔完全不同的支出，值得分；娱乐没必要拆电影/KTV/游戏。
`其他支出` / `其他收入` 是兜底——有兜底，用户才不会因为找不到合适分类而放弃记账。

分类最多两级（`parent_id` 自引用 + `CATEGORY_DEPTH_MAX_2` 校验），这是 schema 既有约束，预置集不突破。

## 3. 幂等：三种结局

`seedDefaults(db, { now, lang })` 永远只可能返回三种结果：

```
                      ┌─ 有 defaults.v1 标记 ──────────→ ALREADY_MARKED（什么都不做）
seedDefaults(db) ─────┼─ account/category 非空 ────────→ EXISTING_DATA（只写 skipped 标记）
                      └─ 两者都空 ────────────────────→ FRESH（事务内插入 + 写标记）
```

| reason | 何时 | 副作用 |
|---|---|---|
| `FRESH` | 全新账本 | 插入 4 账户 + 14 分类，写 `defaults.v1 = {lang, at}` |
| `EXISTING_DATA` | 库里已有账户或分类 | **不插入任何行**，只写 `defaults.v1 = skipped:existing-data` |
| `ALREADY_MARKED` | 标记已存在 | 无 |

关键点：**标记先于/伴随数据一起判定**。用户把 14 个分类全删光，标记还在，所以不会重新长出来——
「删了就是删了」是用户对自己数据的合理预期。

`web/data.mjs` 的 `init()` 在迁移完成后调用它，`FRESH` 与 `EXISTING_DATA` 两种会触发一次
`flush()`，把结果（含标记）加密落到 IndexedDB。

## 4. 语言

名称是**用户数据**，不是 UI 文案：

- 按创建账本时的界面语言生成一次，写进 SQLite
- 之后切换界面语言，**不会**改变已生成的账户/分类名（和用户自己改名的行为一致）
- 中英两套名称都定义在 `src/db/defaults.mjs`，便于单测逐项对齐；未知语言回落中文

如果做成「跟随语言实时翻译」，用户改过名的分类会在切语言时被覆盖，那是 bug 不是特性。

## 5. 可编辑 / 可删除

预置项没有任何特殊标记，走的是和用户自建项**完全相同**的代码路径：

| 操作 | 入口 | 实现 | 约束 |
|---|---|---|---|
| 改名 / 改类型 | 设置页「编辑」 | `store.updateAccount(id, {name, type})` | 名称非空；类型 ∈ `BANK/CASH/PLATFORM`；**期初余额不可改**（它是历史余额基准） |
| 改名 / 改父级 / 改方向 | 设置页「编辑」 | `store.updateCategory(id, {name, parentId, direction})` | `CATEGORY_PARENT_SELF` / `PARENT_NOT_FOUND` / `CATEGORY_DEPTH_MAX_2` / `CATEGORY_HAS_CHILDREN` |
| 删除 | 设置页「删除」 | `removeAccount` / `removeCategory` | 软删除（`deleted_at`）；有子分类的分类不能删 |

期初余额刻意不做可编辑：余额 = 期初 + Σ流水，改期初会让所有历史月份的余额与对账结果一起漂移。
需要修正请用一笔「期初调整」记录，保留可追溯性。

## 6. 验证

| 层 | 位置 | 覆盖 |
|---|---|---|
| 单测 | `tests/defaults.test.mjs`（10 例） | 清单自洽、中英命名、空库播种、重复幂等、已有数据不写入、只有分类也算已有、删光不复活、软删不重播、层级约束 |
| 门禁 | `npm run gate` | 186 项全绿 |
| E2E | `npm run verify:ui:defaults`（`tools/ui-defaults-verify.mjs`，10 步） | 首启 4/14、刷新不重播、改账户名与类型并落盘、把二级分类挪到别的父级、五类非法输入被拒（自引用/三级/有子分类外挂/空名称/非法类型）、删分类不复活、删光账户不复活、清空后仍可手工新建、0 控制台异常 |
| E2E 回归 | `verify:ui:vault` / `verify:ui:import` / `verify:ui:analysis` / `walkthrough:analysis` / `verify:ui:migration` | 11/11、通过、21/21、12/12、9/9 —— 预置数据没有改变既有行为 |
| 产物验证 | `APP_ROOT=dist/bookslite-personal-0.6.0 node tools/ui-defaults-verify.mjs` | 同一套 10 步跑在解包后的发布产物上，10/10 —— 发出去的包与源码行为一致 |

## 7. 后续若要扩展

- **加一条默认项**：改 `DEFAULT_ACCOUNTS` / `DEFAULT_CATEGORIES` 并同步单测即可，**但只影响新账本**；
  老账本因为已有标记不会补插。若确实需要给老用户补，必须升 `DEFAULTS_VERSION` 到 `v2` 并写显式迁移
  （新标记 `defaults.v2`），不要复用 `defaults.v1`。
- **换默认语言策略**：只需改 `defaultData()`，不动播种逻辑。
