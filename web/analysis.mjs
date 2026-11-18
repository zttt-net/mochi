// 财务分析页（M8）：视图 + 事件绑定 + 手写内联 SVG 图表。
//
// 为什么单独一个文件：web/app.mjs 已经 700 行，分析页再有 400 行会难以维护。
// app.mjs 只负责 views.analysis → analysisView()、bindView → bindAnalysis()。
//
// 约定：
//   * 所有数字来自 store.analysisData()（SQL 聚合），本文件不做任何统计计算
//   * 所有文案走 i18n，所有金额走 money()，不硬编码货币符号或日期格式
//   * 图表是手写 SVG（0 KB 依赖），配色走 CSS 变量，暗色主题自动跟随
import * as store from './data.mjs';
import { t, money, getLang } from './i18n.mjs';
import { formatRate } from '../src/db/analysis-queries.mjs';
import { localDateKey } from '../src/domain/time.mjs';

const TZ = 'Asia/Shanghai';
const todayKey = () => localDateKey(new Date(), TZ);

const state = {
  kind: 'month',
  from: '',
  to: '',
  accountId: '',
  expanded: new Set(),
};

/** 离开分析页时清掉下钻状态（app.mjs 在 route() 里调用） */
export function resetAnalysisState() {
  state.expanded.clear();
}

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const locale = () => (getLang() === 'zh' ? 'zh-CN' : 'en-US');

const RANGE_KEYS = [
  ['month', 'analysis.rangeMonth'],
  ['lastMonth', 'analysis.rangeLastMonth'],
  ['m6', 'analysis.range6m'],
  ['m12', 'analysis.range12m'],
  ['year', 'analysis.rangeYear'],
  ['custom', 'analysis.rangeCustom'],
];

/** 横轴标签：月桶显示短月份，日桶显示日号 */
function bucketLabel(bucket) {
  if (/^\d{4}-\d{2}$/.test(bucket)) {
    const [y, m] = bucket.split('-').map(Number);
    return new Intl.DateTimeFormat(locale(), { month: 'short' }).format(new Date(y, m - 1, 1));
  }
  return String(Number(bucket.slice(8, 10)));
}

function dayLabel(dateKey) {
  return new Intl.DateTimeFormat(locale(), { month: 'short', day: 'numeric' }).format(new Date(`${dateKey}T12:00:00`));
}

const catName = (id) => (id === '__none__' ? t('analysis.unattributed') : (store.categoryName(id) || t('master.none')));

/* ---------------- 图表（手写 SVG） ---------------- */

const VB_W = 680;
const VB_H = 190;
const PAD = { l: 40, r: 10, t: 12, b: 26 };

function trendSvg(trend, bucket = 'month') {
  if (!trend.length) return '';
  const W = VB_W - PAD.l - PAD.r;
  const H = VB_H - PAD.t - PAD.b;
  // 日视图的折线画「累计净储蓄」：按天的净储蓄会在发薪日冲出一个尖峰，
  // 把其他所有柱子压成一条线，图就没信息量了。月视图按期间净储蓄画即可。
  const isDay = bucket === 'day';
  let running = 0;
  const line = trend.map((r) => {
    running += r.net_saving_cents;
    return isDay ? running : r.net_saving_cents;
  });
  const values = [...trend.map((r) => r.net_expense_cents), ...line];
  const max = Math.max(0, ...values);
  const min = Math.min(0, ...values);
  const span = Math.max(1, max - min);
  const y = (v) => PAD.t + ((max - v) / span) * H;
  const band = W / trend.length;
  const barW = Math.max(2, band * 0.55);
  const zeroY = y(0);

  const bars = trend.map((r, i) => {
    const v = r.net_expense_cents;
    // 净支出为 0 的桶不画柱子：否则 1px 的最小高度会在零轴上连成一条假线
    if (v === 0) return '';
    const cx = PAD.l + band * i + band / 2;
    const top = v > 0 ? y(v) : zeroY;
    const h = Math.max(1, Math.abs(zeroY - y(v)));
    return `<rect class="an-bar" x="${(cx - barW / 2).toFixed(1)}" y="${top.toFixed(1)}" width="${barW.toFixed(1)}" height="${h.toFixed(1)}" rx="2"><title>${esc(bucketLabel(r.bucket))} · ${esc(t('analysis.netExpense'))} ${esc(money(v))}</title></rect>`;
  }).join('');

  const pts = line.map((v, i) => `${(PAD.l + band * i + band / 2).toFixed(1)},${y(v).toFixed(1)}`);
  const dots = line.map((v, i) => {
    const cx = PAD.l + band * i + band / 2;
    return `<circle class="an-dot" cx="${cx.toFixed(1)}" cy="${y(v).toFixed(1)}" r="2.5"><title>${esc(bucketLabel(trend[i].bucket))} · ${esc(t(isDay ? 'analysis.cumSaving' : 'analysis.netSaving'))} ${esc(money(v))}</title></circle>`;
  }).join('');

  // 横轴标签最多 7 个，避免挤成一团
  const step = Math.max(1, Math.ceil(trend.length / 7));
  const labels = trend.map((r, i) => {
    if (i % step !== 0 && i !== trend.length - 1) return '';
    const cx = PAD.l + band * i + band / 2;
    return `<text class="an-lbl" x="${cx.toFixed(1)}" y="${VB_H - 8}" text-anchor="middle">${esc(bucketLabel(r.bucket))}</text>`;
  }).join('');

  const gridY = [max, 0, min];
  const grid = gridY.map((v, i) => {
    const yy = y(v);
    const cls = i === 1 ? 'an-zero' : 'an-grid';
    const label = new Intl.NumberFormat(locale(), { notation: 'compact', maximumFractionDigits: 0 }).format(v / 100);
    return `<line class="${cls}" x1="${PAD.l}" y1="${yy.toFixed(1)}" x2="${VB_W - PAD.r}" y2="${yy.toFixed(1)}"/>
      <text class="an-lbl" x="${PAD.l - 6}" y="${(yy + 3).toFixed(1)}" text-anchor="end">${esc(label)}</text>`;
  }).join('');

  return `<svg class="an-chart" viewBox="0 0 ${VB_W} ${VB_H}" role="img"
      aria-label="${esc(t('analysis.trend'))}">
      ${grid}
      ${bars}
      <polyline class="an-line" points="${pts.join(' ')}"/>
      ${dots}
      ${labels}
    </svg>
    <div class="an-legend">
      <span><i class="sw neg"></i>${t('analysis.netExpense')}</span>
      <span><i class="sw pos"></i>${t(isDay ? 'analysis.cumSaving' : 'analysis.netSaving')}</span>
    </div>`;
}

/* ---------------- 各区块 ---------------- */

function cardsHtml(d) {
  const m = d.metrics;
  const rate = formatRate(m.savingRate, t('analysis.na'));
  // 储蓄率是 0..1 的比例（income 为 0 时是 null）。负储蓄率在进度条上没有意义，
  // 因此钳到 0..100 再交给组件——不把越界值丢给 bl-progress-bar 触发它的错误视觉。
  const ratePct = m.savingRate == null ? null : Math.round(m.savingRate * 100);
  const rateBar = ratePct == null ? '' :
    `<bl-progress-bar class="an-rate" value="${Math.max(0, Math.min(100, ratePct))}" max="100"
        tone="${ratePct < 0 ? 'neg' : 'brand'}" value-text="${ratePct}%"></bl-progress-bar>`;
  const refundNote = m.refundCents > 0
    ? `<div class="tiny">${t('analysis.grossExpense')} ${money(m.expenseCents)} − ${t('analysis.refund')} ${money(m.refundCents)}</div>`
    : '';
  return `<div class="cards cards4">
    <div class="card"><div class="label">${t('analysis.income')}</div>
      <div class="value pos">${money(m.incomeCents)}</div>
      <div class="tiny">${t('analysis.colDelta')} ${formatRate(d.changes.income, t('analysis.na'))}</div></div>
    <div class="card"><div class="label">${t('analysis.netExpense')}</div>
      <div class="value neg">${money(m.netExpenseCents)}</div>
      <div class="tiny">${t('analysis.colDelta')} ${formatRate(d.changes.netExpense, t('analysis.na'))}</div>
      ${refundNote}</div>
    <div class="card"><div class="label">${t('analysis.netSaving')}</div>
      <div class="value ${m.netSavingCents >= 0 ? 'pos' : 'neg'}">${money(m.netSavingCents)}</div>
      <div class="tiny">${t('analysis.colDelta')} ${formatRate(d.changes.netSaving, t('analysis.na'))}</div></div>
    <div class="card"><div class="label">${t('analysis.savingRate')}</div>
      <div class="value">${rate}</div>
      ${rateBar}
      <div class="tiny">${t('analysis.colCur')}: ${dayLabel(d.range.from)} – ${dayLabel(d.range.to)}</div></div>
  </div>`;
}

function categoryHtml(d) {
  if (!d.categories.length) return `<div class="empty">${t('analysis.emptyCategory')}</div>`;
  const max = Math.max(1, ...d.categories.map((c) => Math.abs(c.netCents)));
  return d.categories.map((c) => {
    const kids = d.leaves.filter((l) => l.topId === c.topId && l.leafId !== c.topId);
    const open = state.expanded.has(c.topId);
    const pct = c.share === null ? t('analysis.na') : formatRate(c.share, t('analysis.na'));
    const kidHtml = open && kids.length
      ? `<div class="an-kids">${kids.map((k) => `
          <div class="an-kid"><span>${esc(catName(k.leafId))}</span>
            <span class="${k.netCents < 0 ? 'pos' : 'neg'}">${money(k.netCents)}</span></div>`).join('')}</div>`
      : '';
    return `<div class="an-cat">
      <div class="row an-cat-head ${kids.length ? 'clickable' : ''}" ${kids.length ? `data-an-toggle="${esc(c.topId)}"` : ''}>
        <span>${kids.length ? `<i class="an-caret ${open ? 'on' : ''}">▸</i>` : '<i class="an-caret"></i>'}${esc(catName(c.topId))}</span>
        <span class="an-num"><span class="${c.netCents < 0 ? 'pos' : 'neg'}">${money(c.netCents)}</span>
          <span class="muted" style="margin-left:8px">${pct}</span></span>
      </div>
      <div class="bar"><i style="width:${Math.max(0, Math.round((Math.abs(c.netCents) / max) * 100))}%"></i></div>
      ${kidHtml}
    </div>`;
  }).join('');
}

function compareHtml(d) {
  const rows = [
    ['analysis.income', d.metrics.incomeCents, d.prevMetrics.incomeCents, d.changes.income, 'pos'],
    ['analysis.netExpense', d.metrics.netExpenseCents, d.prevMetrics.netExpenseCents, d.changes.netExpense, 'neg'],
    ['analysis.netSaving', d.metrics.netSavingCents, d.prevMetrics.netSavingCents, d.changes.netSaving, ''],
  ];
  const body = rows.map(([k, cur, prev, chg, cls]) => `
    <div class="row">
      <span>${t(k)}</span>
      <span class="an-num">
        <span class="${cls}">${money(cur)}</span>
        <span class="muted">← ${money(prev)}</span>
        <span class="${chg === null ? 'muted' : chg >= 0 ? 'pos' : 'neg'}" style="min-width:56px;display:inline-block;text-align:right">${formatRate(chg, t('analysis.na'))}</span>
      </span>
    </div>`).join('');
  const noPrev = d.prevMetrics.incomeCents === 0 && d.prevMetrics.expenseCents === 0 && d.prevMetrics.refundCents === 0;
  return `${body}${noPrev ? `<div class="tiny" style="margin-top:8px">${t('analysis.noCompare')}</div>` : ''}`;
}

function accountsHtml(d) {
  if (!d.accounts.length) return `<div class="empty">—</div>`;
  return d.accounts.map((a) => `
    <div class="row ${state.accountId && state.accountId !== a.id ? 'dim' : ''}">
      <span>${esc(a.name)}
        <bl-badge tone="neutral" label="${esc(a.type)}"></bl-badge>
        ${a.isActive ? '' : `<bl-badge class="an-arch" tone="arch" label="${esc(t('analysis.archived'))}"></bl-badge>`}</span>
      <span class="an-num">
        <strong class="${a.balanceCents >= 0 ? 'pos' : 'neg'}">${money(a.balanceCents)}</strong>
        <span class="${a.deltaCents >= 0 ? 'pos' : 'neg'} muted" style="margin-left:8px">${a.deltaCents >= 0 ? '+' : ''}${money(a.deltaCents)}</span>
      </span>
    </div>`).join('');
}

function topHtml(d) {
  if (!d.top.length) return `<div class="empty">${t('analysis.emptyCategory')}</div>`;
  return d.top.map((x, i) => `
    <div class="row"><span><span class="an-rank">${i + 1}</span>${esc(catName(x.topId))}</span>
      <span class="neg">${money(x.netCents)}</span></div>`).join('');
}

function hintsHtml(d) {
  const out = [];
  if (d.excluded.fx) out.push(t('analysis.excludedFx', { n: d.excluded.fx }));
  if (d.excluded.archived) out.push(t('analysis.excludedArchived', { n: d.excluded.archived }));
  if (d.refundOverExpense) out.push(t('analysis.refundOverExpense'));
  if (d.range.narrowed) out.push(t('analysis.rangeTooLong'));
  if (!out.length) return '';
  return `<div class="an-hints">${out.map((x) => `<span>${esc(x)}</span>`).join('')}</div>`;
}

/* ---------------- 主视图 ---------------- */

export function analysisView() {
  const today = todayKey();
  // 账户筛选只列活跃账户：归档账户的流水本来就被排除（Q3），列出来只会得到一堆 0
  const accs = store.accounts().filter((a) => a.is_active);
  if (state.kind !== 'custom') { state.from = ''; state.to = ''; }
  const d = store.analysisData({
    kind: state.kind, today, from: state.from, to: state.to, accountId: state.accountId,
  });

  const rangeOpts = RANGE_KEYS
    .map(([v, k]) => `<option value="${v}" ${state.kind === v ? 'selected' : ''}>${t(k)}</option>`).join('');
  const accOpts = [`<option value="">${t('analysis.allAccounts')}</option>`]
    .concat(accs.map((a) => `<option value="${a.id}" ${state.accountId === a.id ? 'selected' : ''}>${esc(a.name)}</option>`))
    .join('');
  const custom = state.kind === 'custom'
    ? `<input type="date" id="anFrom" value="${esc(d.range.from)}" />
       <input type="date" id="anTo" value="${esc(d.range.to)}" />`
    : '';
  const span = `${dayLabel(d.range.from)} – ${dayLabel(d.range.to)}`;

  const head = `
    <div class="toolbar an-toolbar">
      <select id="anRange">${rangeOpts}</select>
      ${custom}
      <select id="anAccount">${accOpts}</select>
      <span class="muted an-span" id="analysisReady">${esc(span)}</span>
    </div>`;

  const hints = hintsHtml(d);

  // 空态也要显示提示行：比如「区间被收窄到 24 个月」这条，正好发生在空区间上，
  // 藏在卡片区会让用户完全看不到自己选的区间被改过。
  if (d.isEmpty) {
    return `${head}
      ${hints}
      <div class="panel"><bl-empty-state data-an-empty state="empty"
        heading="${esc(t('analysis.empty'))}"
        action-label="${esc(t('btn.add'))}"></bl-empty-state></div>`;
  }

  return `${head}
    ${cardsHtml(d)}
    <div class="panel"><h2>${t('analysis.trend')}
        <span class="seg seg-inline">
          <button data-an-range="m6" class="${state.kind === 'm6' ? 'on' : ''}">${t('analysis.trend6')}</button>
          <button data-an-range="m12" class="${state.kind === 'm12' ? 'on' : ''}">${t('analysis.trend12')}</button>
        </span></h2>
      ${trendSvg(d.trend, d.range.bucket)}</div>
    <div class="grid2">
      <div class="panel"><h2>${t('analysis.byCategory')}</h2>${categoryHtml(d)}</div>
      <div class="panel"><h2>${t('analysis.compare')}</h2>${compareHtml(d)}</div>
    </div>
    <div class="grid2">
      <div class="panel"><h2>${t('analysis.accounts')}</h2>${accountsHtml(d)}</div>
      <div class="panel"><h2>${t('analysis.top5')}</h2>${topHtml(d)}</div>
    </div>
    ${hints}`;
}

/** 重新渲染自身（不经过 app.mjs 的 route()，避免 hash 不变时页面不刷新） */
function rerender() {
  const v = document.querySelector('#view');
  if (!v) return;
  v.innerHTML = analysisView();
  bindAnalysis();
}

export function bindAnalysis() {
  const range = document.querySelector('#anRange');
  if (range) {
    range.onchange = () => {
      state.kind = range.value;
      state.expanded.clear();
      rerender();
    };
  }
  const acc = document.querySelector('#anAccount');
  if (acc) {
    acc.onchange = () => { state.accountId = acc.value; rerender(); };
  }
  const from = document.querySelector('#anFrom');
  if (from) from.onchange = () => { state.from = from.value; rerender(); };
  const to = document.querySelector('#anTo');
  if (to) to.onchange = () => { state.to = to.value; rerender(); };

  document.querySelectorAll('[data-an-range]').forEach((b) => {
    b.onclick = () => { state.kind = b.dataset.anRange; state.expanded.clear(); rerender(); };
  });
  document.querySelectorAll('[data-an-toggle]').forEach((el) => {
    el.onclick = () => {
      const id = el.dataset.anToggle;
      if (state.expanded.has(id)) state.expanded.delete(id); else state.expanded.add(id);
      rerender();
    };
  });
  // 空态的动作按钮由 bl-empty-state 自己渲染并发 bl-action（原来是一个 data-an-add 按钮）
  const emptyState = document.querySelector('[data-an-empty]');
  if (emptyState) emptyState.addEventListener('bl-action', () => document.querySelector('#addBtn')?.click());
  const add = document.querySelector('[data-an-add]');
  if (add) add.onclick = () => document.querySelector('#addBtn')?.click();
}
