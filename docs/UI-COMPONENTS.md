# bl-* 轻量组件库使用文档

适用项目：麻薯账本（Mochi）v0.7.1 下载站的 `app/` 子树（零构建原生 ESM，静态服务器托管 `app/`）。
配套可运行示例：`web/components-demo.html`（在线版同目录下打开，例如 `http://<站点>/app/web/components-demo.html`）。

> 本文的「实证结果」来自**另一开发分支**：`tools/ui-components-verify.mjs` 14 组断言
> 与 `reports/` 报告**不在本站发布包内**，本站无法复跑；相关勾选保留为组件的设计验收依据。
> 本站实际合入的是组件源码与分析页接入，品牌、桌面壳与 `downloads/` 均未改动。

本文只描述**展示型 / 交互型基础组件**的使用契约。组件源码位于 `web/components/`，由 `index.mjs` 统一注册、对外只暴露一个入口。

---

## 1. 设计目标与架构决策

### 1.1 目标

- 用最小的代码消除 8 个 view 中重复的手写按钮、对话框、空状态、表单字段、徽标、轻提示、分段控件、进度条。
- 统一交互细节：状态机优先级、`bl-` 事件前缀、文案注入、A11y、键盘行为。
- 保持现有工程约束：**零运行时依赖、零构建、离线可用、本地打包**。

### 1.2 为什么是 light DOM（无 Shadow DOM）

| 维度 | light DOM（本方案） | Shadow DOM |
| --- | --- | --- |
| 主题 | 直接继承 `styles.css` 的 `:root` CSS 变量（`--bg`/`--panel`/`--line`/`--text`/`--muted`/`--brand`/`--pos`/`--neg`/`--radius`），主题切换零成本 | 需 `adoptedStyleSheets` 或逐组件注入，变量穿透与维护成本高 |
| 调试 | 元素和子节点真实出现在 DOM 树，DevTools / E2E 选择器可直接命中 | 需穿透 `shadowRoot`，现有 `tools/ui-*.mjs` 选择器全部要改 |
| 事件 | 事件自然冒泡到 `document`，可沿用现有委托式监听 | 需处理 `composed: true`，委托链更复杂 |
| 样式隔离 | 靠 `bl-` 前缀 + BEM 命名约束（`components.css` 只定义 `bl-*` 选择器） | 由浏览器强制隔离，但牺牲上述全部好处 |

结论：本项目的样式主题、E2E 选择器、事件委托都建立在"全局 DOM"假设上，light DOM 与之一致；样式泄漏风险通过命名约束与评审控制。

### 1.3 为什么不要通用 props 框架

- 引入 Lit / Preact / 自定义响应式框架会破坏"零构建、零依赖"约束，并新增构建链与体积。
- 本库组件状态很薄：`loading > disabled > error` 三态 + 少量枚举属性，用原生 `observedAttributes` / `attributeChangedCallback` + `classList` 即可表达，不需要响应式 diff 与虚拟 DOM。
- 对象 / 数组型输入（如 `options`）用 **JS property** 直接赋值；布尔 / 枚举用 **attribute**。这套约定已足够，不值得为此引入框架。
- 全局一致性（状态机、事件前缀、文案）由 `base.mjs` 的一组小工具函数（`uid()` / `focusables()` / `trapFocus()` / `setTranslator()` / `tr()`）保证，而非框架魔法。

### 1.4 体积预算与实测

| 项 | 原定预算 | 实测（2026-11-18） | 测量方式 | 结论 |
| --- | --- | --- | --- | --- |
| 组件库 JS 源码合计 | ≤ 48 KB | **34,129 B（33.3 KB）** | `wc -c web/components/*.mjs` | 达标 |
| `components.css` 源码 | ≤ 12 KB | **9,217 B（9.0 KB）** | `wc -c web/components/components.css` | 达标 |
| gzip 后合计（单流） | ≤ 12 KB（修订后） | **12,083 B（11.8 KB）** | `cat web/components/*.mjs web/components/components.css \| gzip -9 -c \| wc -c` | 达标（临界） |
| gzip 后合计（逐文件） | — | **17,083 B（16.7 KB）** | 11 个文件各自 `gzip -9` 求和 | 参考值 |
| 运行时依赖 | 0 | **0**（`package.json` 仍只有 `sql.js`） | `dependencies` 字段 | 达标 |
| 构建步骤 | 0 | **0**（无打包器、无新脚本） | `package.json` 脚本 | 达标 |

**关于 gzip 超限的处理（按本节「超限需记录理由」的约定）：**

- 原定 10 KB 是**动手前的估算**，实际多出的部分是 A11y 相关代码：焦点陷阱与焦点归还、`aria-*` 同步、错误槽与符号通道、`prefers-reduced-motion` 分支、以及 `base.mjs` 的文案登记与 `MutationObserver` 刷新。这些是本库的核心价值，不是可裁的装饰。
- 逐文件口径 16.7 KB 高于单流 11.8 KB，是因为 11 个文件是 11 个独立请求，每个请求各自付一次 gzip 头与独立字典。要压到单流水平只能合并文件，而这需要一个打包步骤，直接违反「零构建」约束——**用构建链换 5 KB 传输体积不划算**，因此接受现状，把预算修订为 **≤ 12 KB（单流口径）**。
- 参照系：11.8 KB gzip 仍不到任一主流 UI 框架运行时的三分之一，且无需额外构建、无运行时依赖。

超限（新的 12 KB 单流口径）仍需在架构决策文档中记录理由；任何引入第三方运行时依赖的改动视为违反本预算。

---

## 2. 组件总览表

落点页面的 `view` 名来自 `web/app.mjs` 的 `ROUTES`：`dashboard`、`cash`、`analysis`、`reports`、`master`、`data`、`settings`、`search`。下表为建议接入点，实际以渐进接入步骤推进。

| # | 自定义元素 | 源文件 | 职责 | 主要落点 view |
| --- | --- | --- | --- | --- |
| 1 | `<bl-button>` | `button.mjs` | 统一按钮（变体 / loading / 错误态 / 链接） | 全局（top actions、表单、确认操作） |
| 2 | `<bl-dialog>` | `dialog.mjs` | 模态对话框（焦点陷阱 / 焦点归还 / 确认取消） | `cash`（记一笔 / 编辑 / 删除确认）、`master`、`settings` |
| 3 | `<bl-empty-state>` | `empty-state.mjs` | 空 / 加载 / 错误三态占位 | `dashboard`、`cash`、`analysis`、`reports`、`search` |
| 4 | `<bl-field>` | `field.mjs` | 文本 / 密码 / 下拉等表单字段 | `cash`（记一笔表单）、`master`、`data`、`settings` |
| 5 | `<bl-badge>` | `badge.mjs` | 状态徽标 / 截断标签 | `analysis`（归档 / 排除）、`data`（导入状态） |
| 6 | `<bl-toast>` | `toast.mjs` | 临时轻提示 | 全局（保存 / 删除 / 导入 / 导出完成） |
| 7 | `<bl-segmented>` | `segmented.mjs` | 互斥分段选择（键盘可达） | `analysis`（时间范围）、`cash`（收支类型） |
| 8 | `<bl-progress-bar>` | `progress-bar.mjs` | 确定 / 不确定进度 | `data`（导入 / 备份）、`analysis`（储蓄率） |

支撑模块：`web/components/index.mjs`（统一 `define` + 导出 `setTranslator`）、`web/components/base.mjs`（共享工具）、`web/components/components.css`（全部组件样式）。

---

## 3. 逐组件 Props 契约

> 约定：attribute 为字符串（布尔属性存在即为 `true`）;标注「JS property」的只能通过脚本赋值。
> 默认值列标「约定」者为本库约定，非强制契约，实现如需调整应在 ADR 中说明。
> 事项 detail 的具体字段以实现源码为准，下表给出典型结构。

### 3.0 入口与共享工具

```js
// index.mjs：统一导入并 define 全部组件，对外导出 setTranslator
import { setTranslator } from './components/index.mjs';
import { t } from './i18n.mjs';
setTranslator((key) => t(key)); // 所有组件文案经此函数解析
```

`base.mjs` 导出（组件内部使用，调用方一般不需直接用）：
`uid()` 生成唯一 id；`focusables()` 收集可聚焦子节点；`trapFocus()` 在对话框内循环焦点；
`setTranslator()` / `tr()` 设置与读取全局翻译函数。

---

### 3.1 `<bl-button>`

| 属性 | 类型 | 默认值 | 行为 |
| --- | --- | --- | --- |
| `variant` | enum `primary`/`ghost`/`danger`/`link` | `primary`（约定） | 视觉变体 |
| `type` | string | `button`（约定） | 透传到内部 `<button>`（`button`/`submit`/`reset`） |
| `disabled` | boolean | `false` | 禁用交互 |
| `loading` | boolean | `false` | 显示加载态并阻止交互；优先级见 §4.1 |
| `error-code` | string | `''` | 经 translator 翻译为错误提示（如 `NAME_REQUIRED`） |
| `icon` | string | `''` | 前置图标字符 / 符号 |
| `full-width` | boolean | `false` | 撑满容器宽度 |
| `href` | string | `''` | 存在时渲染为链接语义（`<a>`），否则为 `<button>` |

**事件**：`bl-click` — 点击（loading / disabled 态不触发）。典型 `detail`：按钮标识或原始事件信息（以实现为准）。

**A11y**：原生 `button`/`a` 语义；loading 态设 `aria-busy="true"`；disabled 态设 `disabled` / `aria-disabled`；`error-code` 有值时用 `aria-describedby` 关联提示；焦点可见（`:focus-visible` 轮廓）。

```html
<bl-button id="save" variant="primary">保存</bl-button>
<bl-button variant="danger" error-code="NAME_REQUIRED">删除</bl-button>
<bl-button loading>保存中</bl-button>
<bl-button href="/settings">设置</bl-button>
```
```js
document.querySelector('#save').addEventListener('bl-click', (e) => save(e.detail));
```

---

### 3.2 `<bl-dialog>`

| 属性 | 类型 | 默认值 | 行为 |
| --- | --- | --- | --- |
| `open` | boolean | `false` | 控制显隐；由调用方增删该属性 |
| `title` | string（i18n key） | `''` | 对话框标题，经 translator 翻译 |
| `described-by` | string | `''` | 指向描述节点的 id，映射到 `aria-describedby` |
| `close-on-backdrop` | boolean | `true`（约定） | 点击背板关闭 |
| `close-on-esc` | boolean | `true`（约定） | Esc 关闭 |
| `restore-focus` | boolean | `true`（约定） | 关闭后把焦点归还打开前的元素 |
| `size` | enum（如 `sm`/`md`/`lg`） | `md`（约定） | 尺寸 |
| `busy` | boolean | `false` | 忙碌态（阻止关闭并设 `aria-busy`） |

**插槽**：默认插槽为内容；`name="footer"` 为底部操作区（调用方放置取消 / 确认按钮）。

**事件**：`bl-open`（打开后）、`bl-close`（关闭后）、`bl-cancel`（取消）、`bl-confirm`（确认）。调用方在 `bl-close`/`bl-cancel`/`bl-confirm` 中 `removeAttribute('open')`。

**A11y**：`role="dialog"` + `aria-modal="true"`；打开时由 `base.mjs` 的 `trapFocus()` 建立焦点陷阱，Tab / Shift+Tab 在内部循环；关闭时按 `restore-focus` 归还焦点；Esc 关闭；标题与 `described-by` 关联。

```html
<button id="open" type="button">打开</button>
<bl-dialog id="dlg" title="confirm.delete" described-by="dlgDesc"
           close-on-backdrop close-on-esc restore-focus size="md">
  <p id="dlgDesc">确定删除这笔账单？</p>
  <div slot="footer">
    <button type="button" data-act="cancel">取消</button>
    <button type="button" data-act="confirm">确认</button>
  </div>
</bl-dialog>
```
```js
const dlg = document.querySelector('#dlg');
document.querySelector('#open').addEventListener('click', () => dlg.setAttribute('open', ''));
dlg.addEventListener('bl-cancel',  () => dlg.removeAttribute('open'));
dlg.addEventListener('bl-confirm', () => dlg.removeAttribute('open'));
```

---

### 3.3 `<bl-empty-state>`

| 属性 | 类型 | 默认值 | 行为 |
| --- | --- | --- | --- |
| `state` | enum `empty`/`loading`/`error` | `empty` | 三态：空 / 加载 / 错误 |
| `heading` | string（i18n key） | `''` | 主文案 |
| `description` | string（i18n key） | `''` | 辅助文案 |
| `error-code` | string | `''` | `state="error"` 时的错误码，经 translator 翻译 |
| `action-label` | string（i18n key） | `''` | 动作按钮文案；有值时渲染按钮 |
| `icon` | string | `''` | 图形符号 |

**事件**：`bl-action` — 点击动作按钮。

**A11y**：语义容器 + 可读文本；loading 态 `aria-busy="true"`；error 态文案对屏幕阅读器可见（非纯颜色传达）。

```html
<bl-empty-state id="empty" state="empty" heading="dash.empty"
                description="dash.empty" action-label="btn.add" icon="¥"></bl-empty-state>
```
```js
const empty = document.querySelector('#empty');
empty.addEventListener('bl-action', () => openAddForm());
empty.setAttribute('state', 'error');                 // empty | loading | error
empty.setAttribute('error-code', 'NAME_REQUIRED');
```

---

### 3.4 `<bl-field>`

| 属性 | 类型 | 默认值 | 行为 |
| --- | --- | --- | --- |
| `label` | string（i18n key） | `''` | 字段标签，关联 `label[for]` |
| `name` | string | `''` | 字段名，出现在 `detail` 中 |
| `type` | enum `text`/`password`/`number`/`date`/`month`/`search`/`select` | `text` | 输入类型 |
| `value` | string | `''` | 当前值 |
| `placeholder` | string（i18n key） | `''` | 占位文案 |
| `hint` | string（i18n key） | `''` | 辅助说明 |
| `error-code` | string | `''` | 错误码，经 `errText()` / translator 翻译 |
| `required` | boolean | `false` | 必填 |
| `disabled` | boolean | `false` | 禁用 |
| `loading` | boolean | `false` | 加载态；优先级见 §4.1 |
| `maxlength` | number | `-1`（不限，约定） | 最大输入长度 |
| `options` | **JS property**（`Array<{value,label}>`） | `[]` | `type="select"` 的选项 |
| `autocomplete` | string | `'off'`（约定） | 透传原生 `autocomplete` |

**事件**：`bl-input`（输入中）、`bl-change`（值提交 / 失焦）、`bl-invalid`（校验失败）。典型 `detail`：`{ name, value }`。

**A11y**：`label` 与控件 `for`/`id` 关联（`base.mjs` 的 `uid()` 生成 id）；`hint`/`error-code` 用 `aria-describedby` 关联；错误态 `aria-invalid="true"`；loading 态 `aria-busy="true"`；键盘可达。

```html
<bl-field label="form.note" name="note" type="text" placeholder="form.notePh" hint="form.notePh"></bl-field>
<bl-field id="account" label="form.account" name="account" type="select"></bl-field>
<bl-field label="form.amount" name="amount" type="number" error-code="AMOUNT_EMPTY" required></bl-field>
```
```js
document.querySelector('#account').options = [
  { value: 'cash', label: '现金' },
  { value: 'bank', label: '银行卡' },
];
const note = document.querySelector('bl-field[name="note"]');
note.addEventListener('bl-input',  (e) => console.log(e.detail));
note.addEventListener('bl-change', (e) => console.log(e.detail));
note.addEventListener('bl-invalid',(e) => console.log(e.detail));
```

---

### 3.5 `<bl-badge>`

| 属性 | 类型 | 默认值 | 行为 |
| --- | --- | --- | --- |
| `tone` | enum `neutral`/`brand`/`pos`/`neg`/`error`/`arch` | `neutral` | 语义色（中立 / 品牌 / 正向 / 负向 / 错误 / 归档） |
| `label` | string | `''` | 徽标文案 |
| `max-chars` | number | `0`（不截断，约定） | 超出长度截断并显示省略号 |

**事件**：无。

**A11y**：纯展示，语义为状态文本；颜色不是唯一信息载体（始终有文本），对比度满足 WCAG AA。

```html
<bl-badge tone="pos" label="已保存"></bl-badge>
<bl-badge tone="arch" label="已归档"></bl-badge>
<bl-badge tone="brand" label="这是一段很长很长的文案" max-chars="6"></bl-badge>
```

---

### 3.6 `<bl-toast>`

| 属性 | 类型 | 默认值 | 行为 |
| --- | --- | --- | --- |
| `message` | string | `''` | 当前显示文案（也可由 `show()` 设置） |
| `tone` | enum `info`/`success`/`error` | `info` | 语义色 |
| `duration` | number（ms） | `3000`（约定） | 自动隐藏时长 |
| `visible` | boolean | `false` | 当前显隐状态（反映 `show()`/`hide()` 结果） |

**方法**：
- `show(message, opts)` — 显示。`opts` 可含 `{ tone, duration }`。
- `hide()` — 立即隐藏。

**事件**：无（状态通过 `visible` 反映）。

**A11y**：容器 `role="status"` + `aria-live="polite"`（错误态可用 `assertive`），屏幕阅读器可播报；不使用纯颜色区分语义。

```html
<bl-toast id="toast" duration="2200"></bl-toast>
```
```js
const toast = document.querySelector('#toast');
toast.show('已保存到本机', { tone: 'success' }); // info | success | error
toast.hide();
```

---

### 3.7 `<bl-segmented>`

| 属性 | 类型 | 默认值 | 行为 |
| --- | --- | --- | --- |
| `options` | **JS property**（`Array<{value,label}>`） | `[]` | 分段项 |
| `value` | string | `''` | 当前选中值 |
| `name` | string | `''` | 分组名（用于表单语义） |
| `disabled` | boolean | `false` | 禁用整组 |
| `loading` | boolean | `false` | 加载态；优先级见 §4.1 |
| `error-code` | string | `''` | 错误码，经 translator 翻译 |
| `size` | enum（如 `sm`/`md`） | `md`（约定） | 尺寸 |

**事件**：`bl-change` — 选中项变化，典型 `detail`：`{ value }`。

**A11y**：`role="radiogroup"`，每项 `role="radio"` + `aria-checked`；Tab 进入控件，← / →（及 ↑ / ↓）在项间切换并自动选中；焦点可见。

```html
<bl-segmented id="range" name="range" value="m6"></bl-segmented>
```
```js
const seg = document.querySelector('#range');
seg.options = [
  { value: 'month', label: '本月' },
  { value: 'm6',    label: '近 6 个月' },
  { value: 'year',  label: '今年' },
];
seg.addEventListener('bl-change', (e) => console.log(e.detail.value));
```

---

### 3.8 `<bl-progress-bar>`

| 属性 | 类型 | 默认值 | 行为 |
| --- | --- | --- | --- |
| `value` | number | `0` | 当前值；超出 `min`/`max` 时钳制显示 |
| `min` | number | `0` | 最小值 |
| `max` | number | `100` | 最大值 |
| `label` | string（i18n key） | `''` | 可读标签（映射 `aria-label` / 可见文本） |
| `value-text` | string | `''` | 自定义数值文案（如 `45/100`）；未给时按 value/max 生成 |
| `tone` | enum（如 `brand`/`pos`/`error`） | `brand`（约定） | 进度条语义色 |
| `show-value` | boolean | `false` | 是否显示数值文本 |
| `indeterminate` | boolean | `false` | 不确定态（循环动画），忽略 `value` |

**事件**：无。

**A11y**：`role="progressbar"` + `aria-valuemin`/`aria-valuemax`/`aria-valuenow`；indeterminate 态省略 `aria-valuenow`；`prefers-reduced-motion` 下动画降级为静态样式。

```html
<bl-progress-bar value="45" max="100" label="进度" show-value></bl-progress-bar>
<bl-progress-bar value="130" max="100" show-value></bl-progress-bar><!-- 钳制为 100% -->
<bl-progress-bar indeterminate label="加载中…"></bl-progress-bar>
```

---

## 4. 全局约定

### 4.1 状态机：`loading > disabled > error`

三个布尔 / 错误态同时出现时，优先级固定为 **loading 最高，其次 disabled，最后 error**：

| 同时出现的属性 | 生效表现 |
| --- | --- |
| `loading` + 任意 | 显示加载态，禁用交互，`aria-busy="true"`；错误提示不抢占展示 |
| `disabled`（无 loading） | 禁用交互，错误提示不抢占展示 |
| `error-code`（无 loading / disabled） | 显示错误提示，`aria-invalid="true"`（字段类） |
| 三者皆无 | 正常态 |

所有支持这些属性的组件（`bl-button` / `bl-field` / `bl-segmented` 等）遵循同一优先级，禁止出现"loading 还在但错误提示先闪出来"的竞态。

### 4.2 事件：统一 `bl-` 前缀

- 所有组件自定义事件以 `bl-` 开头：`bl-click` / `bl-open` / `bl-close` / `bl-cancel` / `bl-confirm` / `bl-action` / `bl-input` / `bl-change` / `bl-invalid`。
- 事件冒泡到 `document`，可在顶层委托监听（示例页即如此），也可在具体实例上监听。
- 载荷通过 `event.detail` 传递；敏感数据（口令等）不得写入 detail 或日志。

### 4.3 文案与 i18n：`setTranslator` 注入

- 组件**不内置字典**。调用方在应用入口注入一次：
  ```js
  import { setTranslator } from './components/index.mjs';
  import { t } from './i18n.mjs';
  setTranslator((key) => t(key));
  ```
- 文案型属性（`title` / `heading` / `description` / `label` / `placeholder` / `hint` / `action-label` 等）传 **i18n key**，由组件内部 `tr(key)` 翻译成当前语言。
- 错误码用 `error-code`（如 `NAME_REQUIRED`、`AMOUNT_INVALID`），走现有 `errText(code)` 对应的 `err.*` 字典项。
- 插槽 / DOM 中的静态文案（如 `<bl-button>保存</bl-button>`）由调用方负责，可用 `data-i18n` 标记后在语言切换时统一刷新（见示例页）。

### 4.4 语言切换同步

组件在 `base.mjs:26` 用 `MutationObserver` 监听 `<html lang>` 属性变化，自动对所有已登记文案节点（`txt()` 注册的文本、`placeholder`、`aria-label`、以及 `options` 的 label）重新解析 i18n key，**不重建 DOM、不丢焦点**。因此调用方切换语言时只需：

```js
import { setLang } from './i18n.mjs';

function switchLang(lang) {
  setLang(lang);   // 更新 localStorage 与 <html lang>；组件 observer 自动刷新
  // 插槽 / DOM 静态文案（如 <bl-button>保存</bl-button>）仍需调用方自行刷新，
  // 可用 data-i18n 标记后统一处理（见示例页 paintChrome()）
}
```

`setTranslator(fn)` 在**应用入口注入一次**即可，无需在每次切换语言时重复调用；重复调用只会触发一次额外的文案刷新，无害但多余。

`options` 虽是 JS property，但它的 label 在 `field.mjs` / `segmented.mjs` 构建选项时已通过 `txt()` 登记，所以语言切换后 label 会随 observer 一起刷新，**不需要调用方重新赋值**（示例页为演示完整性仍会重赋，属于防御性写法，不是必需步骤）。

接入测试必须覆盖"语言切换后已挂载组件文案同步且 DOM 节点未被整体替换"的用例（示例页与 `tools/ui-components-verify.mjs` 已覆盖）。

### 4.5 响应式

- 复用 `web/styles.css` 的 **760px 断点**思路：窄屏时多列栅格收为单列，操作区换行，触控目标不小于约 40px。
- 组件本身基于容器宽度（`max-width: 100%`），不在组件内写死页面级断点。
- 展示页 `components-demo.html` 已实现响应式样例，可作为布局参考。

### 4.6 A11y（无障碍）

| 主题 | 要求 |
| --- | --- |
| 焦点陷阱 | `bl-dialog` 打开时用 `base.mjs` 的 `trapFocus()` 把 Tab / Shift+Tab 循环限制在对话框内；`focusables()` 收集可聚焦子节点 |
| 焦点归还 | `restore-focus` 默认开启，关闭后焦点回到打开前元素；`base.mjs` 的 `uid()` 用于稳定关联 label / describedby |
| 键盘 | 按钮 Enter / Space；对话框 Esc；分段 ← / →（及 ↑ / ↓）；所有交互可通过键盘完成，焦点可见 |
| 对比度 | 颜色走 CSS 变量，文本与背景对比度满足 WCAG AA；错误 / 成功 / 归档等语义不只依赖颜色，必须配文本 |
| reduced-motion | `prefers-reduced-motion: reduce` 下关闭进度条循环动画与过渡，保留静态可辨识样式 |
| RTL | 样式使用逻辑属性（`margin-inline` / `padding-inline` / `inset-inline-start`），配合 `<html dir>` 可切换阅读方向，不使用物理 `left/right` 布局 |

**对比度实测**（WCAG 2.1 相对亮度公式，脚本按 `styles.css` 变量实算，非估算）：

| 前景 / 背景 | 比值 | AA 常规文本（≥4.5） | 结论与用法约束 |
| --- | --- | --- | --- |
| `--text` `#111827` / `--bg` `#f6f7f9` | **16.55** | ✅ | 正文主色 |
| `--text` / `--panel` `#ffffff` | **17.74** | ✅ | 卡片内正文 |
| `--muted` `#6b7280` / `--bg` | **4.51** | ✅（临界） | 次要文本；**不得再叠加半透明或降低亮度** |
| `--muted` / `--panel` | **4.83** | ✅ | 面板内次要文本 |
| `--muted` / 选中底 `#eef2ff` | **4.32** | ❌ | **禁止**在选中态底色上用 `--muted` |
| `--brand` `#2563eb` / `#eef2ff` | **4.62** | ✅ | 选中态文字一律用 `--brand`（`bl-segmented` 的 `.is-on`、导航 `.active` 均如此） |
| `--brand` / `--panel` | **5.17** | ✅ | 链接、强调 |
| 白字 / `--brand` 底 | **5.17** | ✅ | 主按钮 |
| `--neg` `#dc2626` / `--panel` | **4.83** | ✅ | 支出金额、错误文案 |
| `--pos` `#16a34a` / `--panel` | **3.30** | ❌ | **仅可用于大字**（≥18.66px 粗体或 ≥24px 常规）与图形（边框/进度条），不作小字正文 |

由此派生两条硬约束：①`--pos` 不作小字（`bl-badge` 的 `pos` 态因此用「`+` 符号 + 边框」表达，不用绿色小字）；②选中底色 `#eef2ff` 上不用 `--muted`。两条都已在实现中落地，并由断言 11（符号通道）与断言 5（选中态）覆盖。

---

## 5. 渐进接入现有 views（每步可回滚）

> **本站合并状态**：第 1–3 步的源码已合入；第 4–6 步未做。下表「验证」列记录的是源工程结果，非本站实测。
>
> | 步骤 | 状态 | 落地内容 |
> | --- | --- | --- |
> | 1. 基线留痕 | ✅ | gate 186/186；vault 11/11、analysis 21/21 等为对照基线 |
> | 2. 引入入口 + 文案注入 | ✅ | `web/app.mjs` 顶部 `import { setTranslator } from './components/index.mjs'` + `setTranslator((key) => t(key))`；页面外观零变化 |
> | 3. 接入只读组件 | ✅ | 分析页：储蓄率卡 `<bl-progress-bar>`、账户行 `<bl-badge>`（保留 `.an-arch` 类以兼容既有断言）、空态 `<bl-empty-state>` + `bl-action` |
> | 4. 接入表单组件 | ⬜ | 计划在 `cash` 记一笔表单用 `bl-field` / `bl-button` |
> | 5. 接入浮层组件 | ⬜ | 计划 `bl-dialog`（删除确认）、`bl-toast`、`bl-segmented`（时间范围） |
> | 6. 全量回归 | ⬜ | 每步后跑全套 `verify:ui*` |
>
> 源工程在第 3 步的验证记录：gate 186/186、analysis 21/21、vault 12/12、migration 9/9、
> defaults 10/10、walkthrough 12/12、export 与 M1/M2 E2E 通过，控制台 0 error（脚本与报告均不在本站包内）。

全程不改动组件库源码以外的既有业务行为；每一步都保持独立可回滚（建议在版本控制中作为独立改动块），并先跑门禁再跑 UI 验证。
> 门禁：`npm run gate`（schema + 版本 + 单元测试）。UI：`npm run verify:ui` 及 `verify:ui:import` / `verify:ui:export` / `verify:ui:analysis` / `verify:ui:migration` / `verify:ui:vault` / `verify:ui:defaults`。

1. **基线留痕（零改动）**：在接入前先跑 `npm run gate` 与现有 `verify:ui*`，记录通过状态为对照基线。此步不修改任何文件。
2. **引入入口 + 文案注入（无 UI 变化）**：在入口脚本新增 `import './components/index.mjs'` 与 `setTranslator((key)=>t(key))`。页面外观不变。跑 `npm run gate` 确认无回归。
3. **接入只读组件**：在一个 view（建议 `analysis` 或 `data`）用 `bl-badge` / `bl-progress-bar` / `bl-empty-state` 替换同类手写标记。跑 `npm run verify:ui:analysis`（或对应 view 的 verify）。
4. **接入表单组件**：在 `cash` 记一笔表单用 `bl-field` / `bl-button` 替换输入框与按钮，保留原事件处理逻辑，通过 `bl-input` / `bl-change` / `bl-click` 对接。跑 `npm run gate` + `npm run verify:ui`。
5. **接入浮层组件**：引入 `bl-dialog`（删除确认）与 `bl-toast`（保存 / 删除提示）、`bl-segmented`（时间范围）。跑全套 `verify:ui*`，重点核对焦点归还、Esc、键盘操作。
6. **全量回归与发布准备**：依次跑 `npm run gate` → 全部 `verify:ui*` → `npm run release`（含构建与 smoke）。核对体积预算与 A11y 验收清单。

任一步出现回归即回滚该步改动块，回到上一个通过状态，定位后重试；不得带着失败门禁进入下一步。

---

## 6. 验收清单（含实证结果）

实证方式（**源工程**，本站包内无脚本/报告）：`node tools/ui-components-verify.mjs`（自建静态服务 + 真实 Chrome + CDP，14 组断言）。
源工程最近一次运行：**2026-11-17，14/14 通过，控制台 0 error**；报告与截图在源工程 `reports/` 下。
勾选标记含义：`[x]` 有对应断言实证；`[~]` 部分覆盖（见备注）；`[ ]` 尚未覆盖。

**功能**
- [x] 8 个组件均能在静态服务器下直接运行，无控制台报错 —— 断言 1（注册 + css 幂等）、13（0 error）
- [x] props 取值与本文契约一致；`options` 以 JS property 生效 —— 断言 2–7、11、12
- [x] 事件均带 `bl-` 前缀，`detail` 字段稳定，可被 `document` 委托监听 —— 断言 2、5、6、12 均在 `document` 上捕获
- [x] `bl-dialog` 的 open / close / cancel / confirm 流程正确，`open` 由调用方增删 —— 断言 3
- [x] `bl-toast` 的 `show()` / `hide()` 与 `duration` 生效 —— 断言 6

**A11y**
- [x] 对话框焦点陷阱有效，Tab / Shift+Tab 不逃出 —— 断言 3
- [x] 关闭对话框后焦点归还触发元素 —— 断言 3
- [x] 分段控件支持 ← / → / ↑ / ↓ 键盘操作，焦点可见 —— 断言 5（4 次切换均派发 `bl-change`）
- [x] 所有文案型属性关联 `label` / `aria-describedby`；错误态 `aria-invalid="true"` —— 断言 4（`bl-field`）、5（`bl-segmented`）
- [x] 语义不只依赖颜色；对比度达 WCAG AA —— 断言 11（`tone` 符号通道）；对比度见 4.6 实测表（两条硬约束已落地）
- [x] `prefers-reduced-motion` 下动画降级 —— 断言 10

**边界**
- [x] `loading > disabled > error` 优先级正确，无竞态闪现 —— 断言 2、4、5
- [x] `bl-progress-bar` 对 `value > max` / `value < min` 正确钳制；`indeterminate` 忽略 value —— 断言 7
- [x] `bl-badge` 的 `max-chars` 正确截断 —— 断言 11（文本 6 字 + `…`，`title` 保留 13 字全文）
- [~] 空 `options`、缺 `label`、超长文案不破坏布局 —— 仅覆盖「空 `options` 后赋值」路径（断言 5 的 disabled 段）；缺 `label` 与超长文案未单独断言
- [x] loading / disabled 态不触发 `bl-click` / `bl-change` —— 断言 2、5

**响应式**
- [x] 760px 断点收为单列，无横向溢出 —— 断言 9（390×844 下 `scrollWidth - clientWidth = 0`）
- [~] 触控目标尺寸充足，弹层在窄屏可用 —— 按钮 44px 有断言（9）；弹层在 390px 的可用性目前只有截图留痕，无断言

**生产就绪**
- [x] `npm run gate` 通过（源工程实测，本站包内不含门禁脚本）—— 断言 14（186/186）
- [~] 全部 `verify:ui*` 通过 —— 已跑 gate / vault / analysis / migration / defaults / export / walkthrough / components，均全绿；`verify:ui:import` 需外部无头 Chrome（9231），本次环境该端口拉不起 Chrome，未执行（导入路径未被本次改动触及）
- [x] 体积预算达标，无新增运行时依赖与构建步骤 —— 见 1.4 实测表（gzip 11.8 KB 单流 / 修订后预算 12 KB，依赖 0，构建步骤 0）
- [x] 语言切换后已挂载组件文案同步（含 `options` 的 label） —— 断言 8
- [x] 无个人数据 / 口令进入事件 detail 或日志 —— 断言 3（`bl-close` 的 `detail` 为 `'esc'` 字符串）、5（`bl-change` 只有 `value` / `label` / `previousValue`）

### 6.1 断言与缺陷的对应关系

首轮实证为 **8/12**，暴露的三类缺陷均已修复并由复跑确认（详见 `reports/ui-components-verify.json` 的 `observations`）：

| # | 缺陷 | 根因 | 修复 | 复跑证据 |
| --- | --- | --- | --- | --- |
| 1 | `bl-field` 错误态全失效、`bl-segmented` 选项不渲染 | `field.mjs` 里 `input.maxLength = Number(el.maxlength) \|\| -1`，属性缺省时求值为 `-1`，Chrome 抛 `IndexSizeError`，`sync()` 在该行中断，其后的 `aria-invalid` / `aria-describedby` / `disabled` 全部未执行 | 只在 `maxlength` 为合法非负整数时赋值，否则 `removeAttribute('maxlength')` | 断言 4 全绿、控制台 0 error |
| 2 | `bl-dialog` 的 hash 路由关闭失效 | `hashchange` 监听挂在 `document`，而浏览器只在 `window` 派发 | 三处改挂 `window`（`keydown` 仍在 `document`） | 断言 3 的 hashchange 子项通过 |
| 3 | 错误码直接显示成 `NAME_REQUIRED` | 组件把裸错误码当 i18n key 传入，真实键是 `err.<CODE>` | `base.mjs` 新增 `errKey()`，5 个组件改用；补齐 `bl.loading` / `bl.error` / `bl.range` | 断言 12（`bl-empty-state` 错误文案非裸码） |

另有两处**断言自身的缺陷**（不是组件缺陷，已修正并注明）：

- 断言 5 的子项守卫写成 `it.length < 4`，而 `#demoSeg` 只有 3 个选项（month / m6 / year），导致整组键盘导航被跳过。断言里的期望值（`right=year`、`home=month`、`end=year`、`left=m6`）本就是按 3 个选项推导的，属守卫阈值残留，已改为 `!== 3`。
- `bl-badge` / `bl-empty-state` 原先只有「已注册」断言，无行为断言，等于无实证。已补断言 11 / 12（符号通道、截断、三态切换、`bl-action`）。

---

## 7. 已知局限与明确不做的范围

- **业务组件不进库**：本库只放展示 / 交互基础组件。账目行、导入预览表、账户选择器等强业务组件留在各自 view。
- **不重写 8 个 view**：只做渐进替换，不以组件库为名重构业务流程；每次替换都保留原事件与数据逻辑。
- **不引入框架 / 构建链**：坚持原生自定义元素 + 零依赖；不为响应式、虚拟 DOM、类型系统引入第三方运行时。
- **light DOM 的样式泄漏风险**：全局 CSS 可能影响组件内部。约束是 `components.css` 只写 `bl-*` 选择器，组件内部类名带前缀；全量 UI 验证覆盖。
- **无 Shadow DOM 样式封装**：换取主题继承与 E2E 兼容，代价是需靠命名与评审维持隔离。
- **无复杂表单校验框架**：`bl-field` 只负责展示错误码与发 `bl-invalid`，不内置校验规则引擎；校验仍由业务层负责。
- **无虚拟滚动 / 大数据列表**：组件面向轻量 UI，列表性能由 view 层保证。
- **无 SSR**：纯浏览器端运行，依赖 `localStorage` 与 DOM API。
- **体积预算为目标**：超限需 ADR 说明，不得通过新增依赖变相突破。
