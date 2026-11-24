import { getLang, setLang, t, errText, money, monthLabel, dateLabel } from './i18n.mjs';
import * as store from './data.mjs';
import { LeaderLock } from './leader-lock.mjs';
import { passphraseStrength } from '../src/backup/crypto.mjs';
import { formatCents } from '../src/domain/money.mjs';
import { APP_VERSION } from '../src/app-version.mjs';
import { localDateKey } from '../src/domain/time.mjs';
import { analysisView, bindAnalysis, resetAnalysisState } from './analysis.mjs';
import { requireVault, currentVault, lockVault } from './vault-ui.mjs';
import { accountViews, requestVaultSwitch, requestVaultCreate } from './local-account-ui.mjs';
import { prefs, device } from './platform.mjs';
// bl-* 组件库：只注册自定义元素 + 注入 components.css（选择器全部带 bl- 前缀，不影响既有样式）。
// 文案走 i18n 注入而非硬编码，t() 内部按当前语言取值，所以切语言不需要重新注入。
import { setTranslator } from './components/index.mjs';
import { autoBackupStatus, startAutoBackupScheduler, maybeAutoBackup, enableAutoBackup, disableAutoBackup, setAutoBackupInterval } from './auto-backup.mjs';
import { DEFAULT_TZ } from '../src/domain/time.mjs';
import { storageStatus, switchStorageMode, syncStorageNow, isDesktopShell } from './storage-location.mjs';
import { serverApi } from './server-api.mjs';
import { showServerAuth } from './server-auth-ui.mjs';
import { MODE_SERVER } from '../src/storage-mode.mjs';

setTranslator((key) => t(key));

// 只暴露预热入口；真正调用推迟到锁屏可交互后，避免 WASM 与 40 个模块抢首屏带宽。
window.__mochiPrewarmSql = () => store.prewarmSql?.();

// PWA：仅 http(s) 下注册 Service Worker；桌面 app:// 由 Electron 自己的协议层处理缓存。
if ('serviceWorker' in navigator && /^https?:$/.test(location.protocol)) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register(new URL('./sw.js', import.meta.url)).catch(() => {});
  }, { once: true });
}
setTimeout(() => document.getElementById('bootSplash')?.classList.add('is-hidden'), 8000);


const ROUTES = ['dashboard', 'cash', 'analysis', 'reports', 'master', 'data', 'settings', 'search', 'accounts'];
const filters = { month: null, accountId: '', categoryId: '', q: '' };
let draft = null;
let lock = null;
// 默认 AUTO：用户丢进来的第一份账单不必先猜它属于哪家，识别不出来再让用户手选。
const imp = { source: 'AUTO', bytes: null, filename: '', preview: null, selected: new Set(), accountId: '', currency: 'CNY', dayFirst: false, mapping: {} };
// month 为 undefined 时表示"还没初始化"，首次渲染时取当前月
const exp = { month: undefined, accountId: '', categoryId: '', includeDeleted: false, format: 'CSV' };
const fmtImp = (cents, cur) => formatCents(cents, { locale: getLang() === 'zh' ? 'zh-CN' : 'en-US', symbol: cur === 'THB' ? '฿' : '¥' });
const LS_AT = 'bl.lastBackupAt'; const LS_FP = 'bl.backupFp'; const LS_SNOOZE = 'bl.backupSnooze';
function currentFp() {
  const c = store.counts();
  const latest = store.listTxns({})[0]?.created_at_utc ?? '';
  return `${c.txns}:${latest}`;
}
function backupReminder() {
  if (Date.now() < (Number(prefs.get(LS_SNOOZE)) || 0)) return null;
  const c = store.counts();
  if (c.txns === 0) return null;
  const at = Number(prefs.get(LS_AT)) || 0;
  if (!at) return c.txns >= 10 ? { kind: 'never' } : null;
  const days = Math.floor((Date.now() - at) / 86400000);
  if (days >= 14 && (prefs.get(LS_FP) || '') !== currentFp()) return { kind: 'days', days };
  return null;
}

const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const todayKey = () => localDateKey(new Date(), 'Asia/Shanghai');

/* Apple 风格分类图标：按分类名关键词映射到 emoji，未知分类用统一占位。
 * 只影响视觉，不改动分类 id / 名称 / 数据流。 */
const CAT_EMOJI = [
  [/餐饮|饭|食|餐|food|dining|breakfast|lunch|dinner/i, '🍜'],
  [/交通|地铁|公交|打车|车|油|transport|transit|taxi/i, '🚌'],
  [/购物|商场|淘宝|shopping/i, '🛍️'],
  [/娱乐|电影|游戏|ktv|entertain|movie|game/i, '🎮'],
  [/住房|房租|物业|house|rent/i, '🏠'],
  [/医疗|药|医院|health|medical/i, '💊'],
  [/教育|书|学费|education|book/i, '📚'],
  [/工资|收入|薪资|salary|income/i, '💰'],
  [/水果|生鲜|fruit/i, '🍎'],
  [/咖啡|饮料|奶茶|coffee|drink/i, '☕'],
  [/旅行|旅游|酒店|travel|trip/i, '✈️'],
  [/数码|电子|手机|digital|electron/i, '📱'],
];
const catEmoji = (name) => {
  const s = String(name || '');
  for (const [re, ico] of CAT_EMOJI) if (re.test(s)) return ico;
  return '✨';
};

function toast(msg) {
  const el = $('#toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toast.t);
  toast.t = setTimeout(() => el.classList.remove('show'), 1900);
}
function hideToast() { $('#toast').classList.remove('show'); }

function applyLeaderState(isLeader, mode) {
  const ro = !isLeader;
  const banner = $('#readonlyBanner');
  if (banner) {
    banner.hidden = !ro;
    banner.textContent = mode === 'single-tab-assumed' ? t('lock.assumed') : t('lock.readonly');
  }
  document.body.classList.toggle('readonly', ro);
  const add = $('#addBtn');
  if (add) add.disabled = ro;
}

function closeMore() {
  const panel = document.getElementById('navMore');
  const btn = document.getElementById('moreBtn');
  if (panel) panel.classList.remove('open');
  if (btn) btn.setAttribute('aria-expanded', 'false');
}

function chrome() {
  $('#brandName').textContent = t('app.title');
  $('#brandSub').textContent = t('app.sub');
  $('#offlineBadge').textContent = getLang() === 'zh' ? '离线可用 · 仅本机' : 'Offline · on-device only';
  $('#addBtn').textContent = `＋ ${t('btn.add')}`;
  $('#langBtn').textContent = t('btn.lang');
  document.querySelectorAll('#nav button[data-route]').forEach((b) => {
    const label = b.querySelector('.nl') || b;
    label.textContent = t(`nav.${b.dataset.route}`);
  });
  const moreLabel = document.querySelector('#moreBtn .nl');
  if (moreLabel) moreLabel.textContent = getLang() === 'zh' ? '更多' : 'More';
}

async function route() {
  const raw = (location.hash || '#/dashboard').replace(/^#\//, '');
  const name = ROUTES.includes(raw) ? raw : 'dashboard';
  if (name !== 'analysis') resetAnalysisState();
  $('#pageTitle').textContent = t(`nav.${name}`);
  let activeBtn = null;
  // 只让顶层 3 个主 tab 参与高亮；「更多」里的按钮同属 #nav，需排除以免误判
  document.querySelectorAll('#nav > .nav-tab[data-route]').forEach((b) => {
    const on = b.dataset.route === name;
    b.classList.toggle('active', on);
    if (on) activeBtn = b;
  });
  document.querySelectorAll('#navMore button[data-route]').forEach((b) => {
    b.classList.toggle('active', b.dataset.route === name);
  });
  // 当前页不在主 tab 中时，高亮「更多」提示用户位置
  const moreBtn = document.getElementById('moreBtn');
  if (moreBtn) moreBtn.classList.toggle('active', !activeBtn);
  closeMore();
  $('#view').innerHTML = await views[name]();
  bindView(name);
}


function impPanelHtml() {
  const accs = store.accounts();
  if (!imp.accountId && accs.length) imp.accountId = accs[0].id;
  const p = imp.preview;
  const srcOpts = [['AUTO', t('import.sourceAuto')], ['ALIPAY', t('import.sourceAlipay')], ['WECHAT', t('import.sourceWechat')], ['BANK', t('import.sourceBank')]]
    .map(([v, l]) => `<option value="${v}" ${imp.source === v ? 'selected' : ''}>${l}</option>`).join('');
  const accOpts = accs.map((a) => `<option value="${a.id}" ${imp.accountId === a.id ? 'selected' : ''}>${esc(a.name)}</option>`).join('');
  const batches = store.listImportBatches(8);
  return `
    <div class="panel"><h2>${t('import.title')} <span class="badge">CSV / XLSX</span></h2>
      <div class="toolbar">
        <select id="impSource">${srcOpts}</select>
        <select id="impAccount"><option value="">${t('import.account')}</option>${accOpts}</select>
        <select id="impCurrency"><option value="CNY" ${imp.currency === 'CNY' ? 'selected' : ''}>CNY</option><option value="THB" ${imp.currency === 'THB' ? 'selected' : ''}>THB</option></select>
        <label class="muted" style="font-size:12px"><input type="checkbox" id="impDayFirst" ${imp.dayFirst ? 'checked' : ''}/> ${t('import.dayFirst')}</label>
        <input type="file" id="impFile" accept=".csv,.txt,.xlsx" />
        <button class="primary" data-act="imp-parse">${t('import.parse')}</button>
      </div>
      <div class="muted" style="font-size:12px;margin-bottom:10px">${t('import.hint')}</div>
      ${p ? impPreviewHtml(p) : ''}
      ${batches.length ? `<div style="margin-top:14px"><h2>${t('import.batchHistory')}</h2>
        ${batches.map((b) => `<div class="row"><span>${esc(b.batch_no)} <span class="badge">${esc(b.source)}</span> <span class="badge">${esc(b.status)}</span></span>
          <span class="muted">${b.success}/${b.selected_rows}
          ${b.status === 'ROLLED_BACK' ? '' : `<button class="danger" data-act="imp-undo" data-batch="${esc(b.batch_no)}">${t('import.undo')}</button>`}</span></div>`).join('')}
      </div>` : ''}
    </div>`;
}

function expPanelHtml() {
  const accs = store.accounts();
  const cats = store.categories();
  const months = store.ledgerMonths();
  if (exp.month === undefined) exp.month = store.currentMonth();
  const monthOpts = [`<option value="" ${exp.month === '' ? 'selected' : ''}>${t('export.allMonths')}</option>`]
    .concat(months.map((m) => `<option value="${m}" ${exp.month === m ? 'selected' : ''}>${m}</option>`)).join('');
  const accOpts = [`<option value="" ${exp.accountId === '' ? 'selected' : ''}>${t('export.allAccounts')}</option>`]
    .concat(accs.map((a) => `<option value="${a.id}" ${exp.accountId === a.id ? 'selected' : ''}>${esc(a.name)}</option>`)).join('');
  const catOpts = [`<option value="" ${exp.categoryId === '' ? 'selected' : ''}>${t('export.allCategories')}</option>`]
    .concat(cats.filter((c) => !c.parent_id).map((p) => {
      const kids = cats.filter((k) => k.parent_id === p.id);
      return `<option value="${p.id}" ${exp.categoryId === p.id ? 'selected' : ''}>${esc(p.name)}</option>`
        + kids.map((k) => `<option value="${k.id}" ${exp.categoryId === k.id ? 'selected' : ''}>&nbsp;&nbsp;${esc(k.name)}</option>`).join('');
    })).join('');
  return `
    <div class="panel"><h2>${t('export.title')} <span class="badge">CSV / XLSX</span></h2>
      <div class="toolbar">
        <select id="expMonth">${monthOpts}</select>
        <select id="expAccount">${accOpts}</select>
        <select id="expCategory">${catOpts}</select>
        <select id="expFormat">
          <option value="CSV" ${exp.format === 'CSV' ? 'selected' : ''}>CSV</option>
          <option value="XLSX" ${exp.format === 'XLSX' ? 'selected' : ''}>XLSX</option>
        </select>
        <label class="muted" style="font-size:12px"><input type="checkbox" id="expDel" ${exp.includeDeleted ? 'checked' : ''}/> ${t('export.includeDeleted')}</label>
        <button class="primary" data-act="export">${t('export.do')}</button>
      </div>
      <div class="muted" style="font-size:12px">${t('export.hint')}</div>
      ${(() => {
    const bs = store.listExportBatches(5);
    if (!bs.length) return '';
    return `<div style="margin-top:12px"><h2 style="font-size:14px">${t('export.batchHistory')}</h2>
        ${bs.map((b) => `<div class="row"><span>${esc(b.batch_no)} <span class="badge">${esc(b.format)}</span></span>
          <span class="muted" data-exp-batch="${esc(b.batch_no)}" data-exp-rows="${b.row_count}">${b.row_count} ${t('export.rowsUnit')}</span></div>`).join('')}
      </div>`;
  })()}
    </div>`;
}

function impPreviewHtml(p) {
  const max = 150;
  const rows = p.rows.slice(0, max);
  const mapSel = (field, label, req) => {
    // columns[field] 可能是 -1（该来源没有这一列，如银行用「收入/支出」双列时没有「金额」列）。
    // 此时若直接 p.header[-1]，拿到的是 undefined，浏览器会默认选第一项，看起来像"映射到了交易日期"。
    const idx = p.columns[field];
    const cur = idx >= 0 ? String(p.header[idx] ?? '') : '';
    return `<label class="muted" style="font-size:12px">${label}${req ? ' *' : ''}<br>
      <select class="imp-map" data-field="${field}">
        <option value="" ${cur === '' ? 'selected' : ''}>${t('import.auto')}</option>
        ${p.header.map((h) => `<option value="${esc(h)}" ${String(h) === cur ? 'selected' : ''}>${esc(h || '—')}</option>`).join('')}
      </select></label>`;
  };
  const dirLabel = (d) => (d === 'IN' ? t('import.dirIn') : d === 'OUT' ? t('import.dirOut') : d === 'NEUTRAL' ? t('import.dirNo') : (d || ''));
  const profLabel = (id) => { const k = `import.source${id === 'ALIPAY' ? 'Alipay' : id === 'WECHAT' ? 'Wechat' : id === 'BANK' ? 'Bank' : ''}`; const v = t(k); return v === k ? '' : v; };
  const stLabel = (s) => { const k = `import.st.${s}`; const v = t(k); return v === k ? s : v; };
  return `
    <div class="muted" style="font-size:12px;margin-bottom:8px">
      ${t('import.profile')}: <b>${esc(profLabel(p.profile) || p.profileLabel)}</b> · ${t('import.encoding')}: ${esc(p.encoding)} · ${t('import.headerLine')}: ${p.headerIndex}
    </div>
    <div class="toolbar" style="align-items:flex-end;gap:12px">
      ${mapSel('date', t('import.colDate'), true)}
      ${mapSel('amount', t('import.colAmount'), p.profile !== 'BANK')}
      ${mapSel('dir', t('import.colDir'), false)}
      <button class="ghost" data-act="imp-parse" data-reuse="1">${t('import.reparse')}</button>
    </div>
    <div class="muted" style="font-size:12px;margin:6px 0">
      ${t('import.summary', p.summary)} · ${t('import.dupHint')}
    </div>
    <div class="tbl-scroll" style="max-height:360px;overflow:auto">
      <table class="tbl"><thead><tr>
        <th></th><th>#</th><th>${t('import.colDate')}</th><th>${t('import.colDir')}</th>
        <th>${t('import.colAmount')}</th><th>${t('import.colDesc')}</th><th>${t('import.colStatus')}</th>
      </tr></thead><tbody>
      ${rows.map((r) => `<tr>
        <td><input type="checkbox" data-imp-row="${r.rowNo}" ${imp.selected.has(r.rowNo) ? 'checked' : ''} ${r.status === 'OK' ? '' : 'disabled'}></td>
        <td>${r.rowNo}</td><td>${r.date || ''}</td><td>${esc(dirLabel(r.direction))}</td>
        <td class="${r.direction === 'IN' ? 'pos' : r.direction === 'OUT' ? 'neg' : ''}">${r.amountCents != null ? fmtImp(r.amountCents, r.currency || p.currency) : ''}</td>
        <td class="memo">${esc(r.descMasked || '')}</td>
        <td>${esc(stLabel(r.status))}${r.code ? ` · ${esc(r.code)}` : ''}${r.warning ? ` ⚠ ${esc(r.warning)}` : ''}</td>
      </tr>`).join('')}
      </tbody></table>
      ${p.rows.length > max ? `<div class="muted" style="font-size:12px;padding:6px">${t('import.more', { n: max })}</div>` : ''}
    </div>
    <div class="toolbar" style="margin-top:10px">
      <button class="ghost" data-act="imp-all">${t('import.selectAll')}</button>
      <button class="primary" data-act="imp-commit">${t('import.commit')} (${imp.selected.size})</button>
    </div>`;
}

async function doParse(useStored = false) {
  let bytes = imp.bytes;
  let filename = imp.filename;
  if (!useStored) {
    const f = $('#impFile')?.files?.[0];
    if (!f) return toast(t('import.fileOnly'));
    if (!/\.(csv|txt|xlsx)$/i.test(f.name)) return toast(t('import.fileType'));
    bytes = new Uint8Array(await f.arrayBuffer());
    filename = f.name;
    imp.bytes = bytes;
    imp.filename = filename;
  }
  if (!bytes) return toast(t('import.fileOnly'));
  try {
    const p = await store.previewImport({
      bytes, filename, source: imp.source, currency: imp.currency,
      dayFirst: imp.dayFirst, mapping: imp.mapping, accountId: imp.accountId,
    });
    imp.preview = p;
    imp.selected = new Set(p.rows.filter((r) => r.status === 'OK').map((r) => r.rowNo));
    if (imp.accountId) await store.saveImportProfile(imp.source, imp.accountId, { mapping: imp.mapping, currency: imp.currency, dayFirst: imp.dayFirst });
    route();
  } catch (e) {
    toast(errText(e.code || e.message));
  }
}

function saveBytes(bytes, filename, mime) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([bytes], { type: mime }));
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}

async function doExport() {
  const headers = [
    t('export.colDate'), t('export.colType'), t('export.colAmount'), t('export.colCurrency'),
    t('export.colFrom'), t('export.colTo'), t('export.colCategory'), t('export.colNote'),
    t('export.colPayee'), t('export.colBatch'),
  ];
  const typeLabels = {
    EXPENSE: t('export.typeExpense'), INCOME: t('export.typeIncome'),
    TRANSFER: t('export.typeTransfer'), REFUND: t('export.typeRefund'),
  };
  try {
    const r = await store.exportLedger({
      scope: {
        month: exp.month || '',
        accountId: exp.accountId,
        categoryId: exp.categoryId,
        includeDeleted: exp.includeDeleted,
      },
      format: exp.format,
      headers,
      typeLabels,
      sheetName: t('export.sheetName'),
    });
    if (!r.count) return toast(t('export.empty'));
    const stamp = exp.month || 'all';
    saveBytes(
      r.bytes,
      `ledger-${stamp}.${r.format.toLowerCase()}`,
      r.format === 'CSV' ? 'text/csv;charset=utf-8' : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    );
    toast(`${t('export.done', { n: r.count })}${r.batchNo ? '' : ` · ${t('export.readonly')}`}`);
  } catch (e) { toast(errText(e.code || e.message)); }
}

/* ---------------- views ---------------- */

const views = {
  dashboard() {
    const m = filters.month || store.currentMonth();
    const s = store.monthlyStats(m);
    const accs = store.accounts();
    const recent = store.listTxns({ month: m }).slice(0, 5);
    const remind = backupReminder();
    return `
      ${remind ? `<div class="banner" style="display:flex;justify-content:space-between;align-items:center;gap:10px">
        <span>${remind.kind === 'never' ? t('backup.never') : t('backup.remind', { days: remind.days })}</span>
        <span style="display:flex;gap:8px"><button class="primary" data-act="go-backup">${t('backup.now')}</button>
        <button class="ghost" data-act="snooze-backup">${t('backup.later')}</button></span></div>` : ''}
      ${(() => {
        // 预算进度：支出 / (收入 || 支出) —— 无收入时按支出占比显示，纯视觉，不动统计口径
        const pct = s.income > 0 ? Math.min(100, Math.round((s.expense / s.income) * 100))
          : (s.expense > 0 ? 100 : 0);
        return `<div class="cards">
          <div class="card kpi-income"><div class="label">${t('dash.income')}</div><div class="value pos">${money(s.income)}</div></div>
          <div class="card kpi-expense"><div class="label">${t('dash.expense')}</div><div class="value neg">${money(s.expense)}</div></div>
          <div class="card kpi-balance"><div class="label">${t('dash.balance')}</div><div class="value">${money(s.balance)}</div>
            <div class="ios-wbar"><i style="width:${pct}%"></i></div>
            <div class="ios-wsub"><span>${t('dash.expense')} ${money(s.expense)}</span><b>${pct}%</b></div>
          </div>
        </div>`;
      })()}
      ${accs.length === 0 ? `<div class="panel"><div class="empty">${t('dash.noAccount')}</div></div>` : ''}
      <div class="panel"><h2>${t('dash.accounts')}</h2>
        <div class="ios-group">
        ${accs.length ? accs.map((a) => `
          <div class="row"><span>${esc(a.name)} <span class="badge">${a.type}</span></span>
          <strong class="${store.accountBalance(a.id) >= 0 ? 'pos' : 'neg'}">${money(store.accountBalance(a.id))}</strong></div>`).join('')
        : `<div class="empty">—</div>`}
        </div>
      </div>
      <div class="panel"><h2>${t('dash.recent')}</h2>
        <div class="ios-group">
        ${recent.length ? recent.map(txnRow).join('') : `<div class="empty">${t('dash.empty')}</div>`}
        </div>
      </div>`;
  },

  cash() {
    const month = filters.month || store.currentMonth();
    return `
      <div class="toolbar">
        <input type="month" id="fMonth" value="${month}" />
        <select id="fAccount"><option value="">${t('cash.allAccounts')}</option>
          ${store.accounts().map((a) => `<option value="${a.id}" ${filters.accountId === a.id ? 'selected' : ''}>${esc(a.name)}</option>`).join('')}
        </select>
        <select id="fCategory"><option value="">${t('cash.allCategories')}</option>
          ${store.categories().map((c) => `<option value="${c.id}" ${filters.categoryId === c.id ? 'selected' : ''}>${esc(store.categoryName(c.id))}</option>`).join('')}
        </select>
        <input type="search" id="fQ" value="${esc(filters.q)}" placeholder="${t('cash.search')}" />
      </div>
      <div class="panel" id="txnList">${cashListHtml()}</div>`;
  },

  // 财务分析页的实现放在 ./analysis.mjs：app.mjs 只负责挂路由与转发事件，
  // 免得这个文件继续膨胀（口径与 SQL 都在 src/db/analysis-queries.mjs）。
  analysis() {
    return analysisView();
  },

  reports() {
    const m = filters.month || store.currentMonth();
    const s = store.monthlyStats(m);
    const max = Math.max(1, ...s.byCategory.map(([, v]) => v));
    return `
      <div class="toolbar"><input type="month" id="rMonth" value="${m}" />
        <span class="muted" style="align-self:center">${monthLabel(m)}</span></div>
      <div class="cards">
        <div class="card"><div class="label">${t('dash.income')}</div><div class="value pos">${money(s.income)}</div></div>
        <div class="card"><div class="label">${t('dash.expense')}</div><div class="value neg">${money(s.expense)}</div></div>
        <div class="card"><div class="label">${t('dash.balance')}</div><div class="value">${money(s.balance)}</div></div>
      </div>
      <div class="panel"><h2>${t('reports.byCategory')}</h2>
        ${s.byCategory.length ? s.byCategory.map(([cid, v]) => `
          <div style="padding:8px 0">
            <div class="row" style="border:0;padding:0"><span>${esc(cid === '__none__' ? t('master.none') : store.categoryName(cid))}</span><strong>${money(v)}</strong></div>
            <div class="bar"><i style="width:${Math.max(0, Math.round((v / max) * 100))}%"></i></div>
          </div>`).join('') : `<div class="empty">${t('reports.empty')}</div>`}
      </div>`;
  },

  master() {
    const accs = store.accounts();
    const cats = store.categories();
    return `
      <div class="hint">${t('master.defaultsHint')}</div>
      <div class="grid2">
        <div class="panel"><h2>${t('master.accounts')}</h2>
          ${accs.map((a) => `<div class="row"><span>${esc(a.name)} <span class="badge">${a.type}</span></span>
            <span class="row-actions">
              <button class="ghost" data-act="edit-acc" data-id="${a.id}">${t('master.edit')}</button>
              <button class="danger" data-act="del-acc" data-id="${a.id}">${t('btn.delete')}</button>
            </span></div>`).join('') || `<div class="empty">—</div>`}
          <form class="stack" id="accForm" style="margin-top:12px">
            <label>${t('master.addAccount')}</label>
            <input name="name" placeholder="${t('master.name')}" />
            <select name="type"><option value="CASH">${t('master.cash')}</option><option value="BANK">${t('master.bank')}</option><option value="PLATFORM">${t('master.platform')}</option></select>
            <input name="opening" placeholder="${t('master.opening')}" value="0" />
            <button class="primary" type="submit">${t('btn.save')}</button>
          </form>
        </div>
        <div class="panel"><h2>${t('master.categories')}</h2>
          ${cats.map((c) => `<div class="row"><span>${esc(store.categoryName(c.id))} <span class="badge">${c.direction}</span></span>
            <span class="row-actions">
              <button class="ghost" data-act="edit-cat" data-id="${c.id}">${t('master.edit')}</button>
              <button class="danger" data-act="del-cat" data-id="${c.id}">${t('btn.delete')}</button>
            </span></div>`).join('') || `<div class="empty">—</div>`}
          <form class="stack" id="catForm" style="margin-top:12px">
            <label>${t('master.addCategory')}</label>
            <input name="name" placeholder="${t('master.name')}" />
            <select name="parentId"><option value="">${t('master.none')}</option>
              ${cats.filter((c) => !c.parent_id).map((c) => `<option value="${c.id}">${esc(c.name)}</option>`).join('')}
            </select>
            <select name="direction"><option value="OUT">${t('master.dirOut')}</option><option value="IN">${t('master.dirIn')}</option><option value="BOTH">${t('master.dirBoth')}</option></select>
            <button class="primary" type="submit">${t('btn.save')}</button>
          </form>
        </div>
      </div>`;
  },

  data() {
    const c = store.counts();
    return `
      <div class="panel"><h2>${t('data.counts')} <span class="badge">schema v${store.schemaVersion}</span></h2>
        <div class="row"><span>${t('master.accounts')}</span><strong>${c.accounts}</strong></div>
        <div class="row"><span>${t('master.categories')}</span><strong>${c.categories}</strong></div>
        <div class="row"><span>${t('nav.cash')}</span><strong>${c.txns}</strong></div>
      </div>
      ${impPanelHtml()}
      ${expPanelHtml()}
      <div class="panel"><h2>${t('data.backup')}</h2>
        <div class="field"><label>${t('data.pass')}</label><input id="bkPass" type="password" autocomplete="new-password" />
          <div class="muted" id="passHint" style="font-size:12px;margin-top:4px"></div></div>
        <div class="toolbar">
          <button class="primary" data-act="backup">${t('data.create')}</button>
          <input id="bkFile" type="file" accept=".blbk,application/octet-stream" />
          <button class="ghost" data-act="restore">${t('data.restore')}</button>
        </div>
        <div class="muted" style="font-size:12px;margin-top:8px">${t('data.backupHint')}</div>
      </div>`;  },

  async accounts() {
    const active = currentVault()?.id || '';
    const { internal, external } = await accountViews(active);
    // 每次进入账套页刷新外部快照；它仍只含不透明 ref 与数量。
    window.__mochiAccountExternal = external;
    const rows = internal.vaults.map((v) => `
      <div class="row" style="align-items:center;gap:10px">
        <div style="flex:1;min-width:0">
          <strong>${esc(v.name)}</strong>${v.active ? ' <span class="badge">当前</span>' : ''}
          <div class="muted" style="font-size:12px">${esc(v.ref)} · ${esc(v.createdAtUtc.slice(0, 10))}</div>
        </div>
        ${v.active ? '' : `<button class="ghost" data-act="account-switch" data-id="${esc(v.id)}">${t('accounts.switch')}</button>`}
      </div>`).join('');
    return `<div class="panel"><h2>${t('accounts.title')}</h2>
      <div class="row"><span>${t('accounts.account')}</span><strong>${esc(internal.account.internalName)}</strong></div>
      <div class="muted" style="font-size:12px;margin:8px 0">${t('accounts.hint')}</div>
      ${rows || `<div class="empty">${t('accounts.noVault')}</div>`}
      <div class="toolbar" style="margin-top:12px">
        <button class="primary" data-act="account-create">${t('accounts.create')}</button>
      </div>
    </div>`;
  },

  async settings() {
    const vault = currentVault();
    const st = await storageStatus(vault?.id, getLang());
    const desk = isDesktopShell();
    const storagePanel = `<div class="panel"><h2>${t('storage.title')}</h2>
      <div class="row"><span>${t('storage.current')}</span><strong>${esc(st.desc.label)}</strong></div>
      ${st.simulated ? `<div class="row"><span class="badge">${t('storage.simBadge')}</span></div>` : ''}
      <div class="muted" style="font-size:12px;margin:8px 0">${esc(st.desc.hint)}</div>
      <div class="row"><span>${t('storage.local')}</span><span class="muted">${st.local.exists ? t('storage.present') : t('storage.absent')} · ${st.local.count} keys</span></div>
      <div class="row"><span>${t('storage.sim')}</span><span class="muted">${st.sim.exists ? t('storage.present') : t('storage.absent')} · ${st.sim.count} keys</span></div>
      <div class="row"><span>${t('storage.lastCopy')}</span><span class="muted">${st.lastCopiedAt ? new Date(st.lastCopiedAt).toLocaleString() : t('storage.never')}</span></div>
      ${st.mode === MODE_SERVER ? `<div class="row"><span>${t('server.account')}</span><strong>${esc(st.account?.email || '—')}</strong></div>
        <div class="row"><span>${t('server.loggedIn')}</span><span class="muted">${st.account?.authenticated ? '✓' : '—'}</span></div>` : ''}
      <div class="toolbar" style="margin-top:10px">
        ${desk
          ? `<span class="muted" style="font-size:12px">${t('storage.desktopHint')}</span>`
          : `<button class="primary" data-act="storage-local" ${st.mode === 'local' ? 'disabled' : ''}>${t('storage.chooseLocal')}</button>
             <button class="ghost" data-act="storage-sim" ${st.simulated ? 'disabled' : ''}>${t('storage.chooseSim')}</button>
             <button class="ghost" data-act="storage-server" ${st.mode === MODE_SERVER ? 'disabled' : ''}>${t('storage.chooseServer')}</button>
             <button class="ghost" data-act="storage-sync">${t('storage.sync')}</button>
             ${st.mode === MODE_SERVER
               ? (st.account?.authenticated
                 ? `<button class="ghost" data-act="server-logout">${t('server.logoutBtn')}</button>`
                 : `<button class="ghost" data-act="server-login">${t('server.loginBtn')}</button>`)
               : ''}`}
      </div>
    </div>`;
    return `<div class="panel"><h2>${t('settings.language')}</h2>
      <div class="seg" style="max-width:260px">
        <button data-act="lang" data-lang="zh" class="${getLang() === 'zh' ? 'on' : ''}">简体中文</button>
        <button data-act="lang" data-lang="en" class="${getLang() === 'en' ? 'on' : ''}">English</button>
      </div></div>
      <div class="panel"><h2>${t('vault.panelTitle')}</h2>
        <div class="row"><span>${t('vault.current')}</span><strong>${esc(vault?.name || '—')}</strong></div>
        <div class="row"><span>${t('vault.lockHint')}</span></div>
        <div class="toolbar" style="margin:10px 0 0">
          <button class="primary" data-act="vault-lock">${t('vault.lock')}</button>
          <button class="ghost" data-act="vault-switch">${t('vault.switch')}</button>
        </div>
      </div>
      <div class="panel"><h2>${t('autoBackup.title')}</h2>
        ${(() => {
          const s = autoBackupStatus();
          return `<div class="row"><span>${t('autoBackup.status')}</span><strong>${s.enabled ? t('autoBackup.enabled') : t('autoBackup.disabled')}</strong></div>
          <div class="row"><span>${t('autoBackup.timezone')}</span><span class="muted">${esc(DEFAULT_TZ)}</span></div>
          <div class="row"><span>${t('autoBackup.freq')}</span>
            <select id="autoBackupFreq" ${s.enabled ? '' : 'disabled'}>
              <option value="1" ${s.intervalDays === 1 ? 'selected' : ''}>${t('autoBackup.daily')}</option>
              <option value="7" ${s.intervalDays === 7 ? 'selected' : ''}>${t('autoBackup.weekly')}</option>
            </select></div>
          ${s.destination ? `<div class="row"><span>${t('autoBackup.dest')}</span><span class="muted" style="word-break:break-all">${esc(s.destination)}</span></div>` : ''}
          <div class="row"><span>${t('autoBackup.last')}</span><span class="muted">${s.lastAt ? new Date(s.lastAt).toLocaleString() : t('autoBackup.never')}</span></div>
          <div class="toolbar" style="margin-top:10px">
            ${s.enabled
              ? `<button class="ghost" data-act="auto-backup-off">${t('autoBackup.stop')}</button>`
              : `<button class="primary" data-act="auto-backup-on" ${s.supported ? '' : 'disabled'}>${t('autoBackup.choose')}</button>`}
            <button class="ghost" data-act="auto-backup-now" ${s.enabled ? '' : 'disabled'}>${t('autoBackup.now')}</button>
          </div>
          <div class="muted" style="font-size:12px;margin-top:8px">${s.supported ? t('autoBackup.hint') : t('autoBackup.unsupported')}</div>`;
        })()}
      </div>
      ${storagePanel}
      <div class="panel"><h2>${t('settings.about')}</h2>
        <div class="row"><span>${t('settings.version')}</span><span class="muted" id="appVersion">v${APP_VERSION}</span></div>
        <div class="row"><span>${t('data.schema')}</span><span class="muted">v${store.schemaVersion} · SQLite WASM · 本地</span></div>
        <div class="row"><span>${t('settings.privacy')}</span></div>
        <div class="row"><span>${t('settings.demo')}</span><button class="danger" data-act="demo">${t('settings.demo')}</button></div>
      </div>`;
  },

  search() {
    return `<div class="toolbar"><input type="search" id="sQ" placeholder="${t('search.ph')}" /></div>
      <div class="panel" id="searchList"><div class="empty">${t('search.ph')}</div></div>`;
  },
};

// 每种类型的展示符号/配色。REFUND 用 +/绿，因为它让账户余额增加；
// 但它不计入收入（统计层按「支出冲减」处理），所以文字上单列类型。
const TYPE_UI = {
  INCOME: { sign: '+', cls: 'pos', dot: '↓' },
  EXPENSE: { sign: '-', cls: 'neg', dot: '↑' },
  TRANSFER: { sign: '', cls: '', dot: '⇄' },
  REFUND: { sign: '+', cls: 'pos', dot: '↩' },
};

function txnRow(x) {
  const isTransfer = x.type === 'TRANSFER';
  const isRefund = x.type === 'REFUND';
  const ui = TYPE_UI[x.type] || { sign: '', cls: '', dot: '·' };
  const title = x.note || store.categoryName(x.category_id)
    || (isTransfer ? t('form.transfer') : isRefund ? t('form.refund') : '—');
  const sub = isTransfer
    ? `${store.accountName(x.from_account_id)} → ${store.accountName(x.to_account_id)}`
    : isRefund
      ? `${store.categoryName(x.category_id) || t('master.none')} · ${t('form.refundTo', { acc: store.accountName(x.to_account_id) })}`
      : `${store.categoryName(x.category_id) || t('master.none')} · ${store.accountName(x.from_account_id || x.to_account_id)}`;
  return `<div class="txn">
    <div class="dot ${ui.cls}" title="${esc(ui.dot)}">${isTransfer ? '⇄' : catEmoji(store.categoryName(x.category_id) || title)}</div>
    <div class="body"><div class="t">${esc(title)}</div><div class="s">${esc(sub)}</div></div>
    <div class="amt ${ui.cls}">${ui.sign}${money(x.amount_cents)}</div>
    <button class="x" data-act="del-txn" data-id="${x.id}" title="${t('btn.delete')}">✕</button>
  </div>`;
}

function cashListHtml() {
  const rows = store.listTxns({
    month: filters.month || store.currentMonth(),
    accountId: filters.accountId, categoryId: filters.categoryId, q: filters.q,
  });
  if (!rows.length) return `<div class="empty">${t('cash.empty')}</div>`;
  const groups = new Map();
  rows.forEach((r) => {
    if (!groups.has(r.txn_date)) groups.set(r.txn_date, []);
    groups.get(r.txn_date).push(r);
  });
  return [...groups.entries()].map(([d, list]) => `<div class="day">${dateLabel(d)}</div>${list.map(txnRow).join('')}`).join('');
}

/* ---------------- binding ---------------- */

function bindView(name) {
  const view = $('#view');
  if (name === 'analysis') bindAnalysis();
  if (name === 'cash') {
    $('#fMonth').onchange = (e) => { filters.month = e.target.value || store.currentMonth(); $('#txnList').innerHTML = cashListHtml(); };
    $('#fAccount').onchange = (e) => { filters.accountId = e.target.value; $('#txnList').innerHTML = cashListHtml(); };
    $('#fCategory').onchange = (e) => { filters.categoryId = e.target.value; $('#txnList').innerHTML = cashListHtml(); };
    $('#fQ').oninput = (e) => { filters.q = e.target.value; $('#txnList').innerHTML = cashListHtml(); };
  }
  if (name === 'data') {
    const src = $('#impSource');
    if (src) src.onchange = () => { imp.source = src.value; imp.preview = null; imp.mapping = {}; route(); };
    const acc = $('#impAccount');
    if (acc) acc.onchange = () => { imp.accountId = acc.value; };
    const cur = $('#impCurrency');
    if (cur) cur.onchange = () => { imp.currency = cur.value; };
    const df = $('#impDayFirst');
    if (df) df.onchange = () => { imp.dayFirst = df.checked; };
    document.querySelectorAll('.imp-map').forEach((el) => {
      el.onchange = async () => { imp.mapping = { ...imp.mapping, [el.dataset.field]: el.value }; await doParse(true); };
    });
    document.querySelectorAll('[data-imp-row]').forEach((cb) => {
      cb.onchange = () => { const n = Number(cb.dataset.impRow); if (cb.checked) imp.selected.add(n); else imp.selected.delete(n); route(); };
    });
    const expBind = (sel, key, read) => { const el = $(sel); if (el) el.onchange = () => { exp[key] = read(el); }; };
    expBind('#expMonth', 'month', (el) => el.value);
    expBind('#expAccount', 'accountId', (el) => el.value);
    expBind('#expCategory', 'categoryId', (el) => el.value);
    expBind('#expFormat', 'format', (el) => el.value);
    expBind('#expDel', 'includeDeleted', (el) => el.checked);
    const pass = $('#bkPass');
    const hint = $('#passHint');
    const paint = () => {
      const v = pass.value;
      const lv = passphraseStrength(v);
      hint.textContent = v ? t(`data.strength.${lv}`) : '';
      hint.style.color = lv === 'weak' ? 'var(--neg)' : lv === 'strong' ? 'var(--pos)' : 'var(--muted)';
    };
    pass.oninput = paint;
  }
  if (name === 'reports') {
    $('#rMonth').onchange = (e) => { filters.month = e.target.value || store.currentMonth(); route(); };
  }
  if (name === 'search') {
    $('#sQ').oninput = (e) => {
      const rows = store.listTxns({ q: e.target.value });
      $('#searchList').innerHTML = rows.length ? rows.slice(0, 50).map(txnRow).join('') : `<div class="empty">${t('search.empty')}</div>`;
    };
  }
  if (name === 'master') {
    $('#accForm').onsubmit = async (e) => {
      e.preventDefault();
      const f = new FormData(e.target);
      try {
        await store.createAccount({ name: f.get('name'), type: f.get('type'), opening: f.get('opening') });
        toast(t('toast.saved')); route();
      } catch (err) { toast(errText(err.message)); }
    };
    $('#catForm').onsubmit = async (e) => {
      e.preventDefault();
      const f = new FormData(e.target);
      try {
        await store.createCategory({ name: f.get('name'), parentId: f.get('parentId') || null, direction: f.get('direction') });
        toast(t('toast.saved')); route();
      } catch (err) { toast(errText(err.message)); }
    };
  }
  view.onclick = onClick;
}

async function onClick(e) {
  const btn = e.target.closest('[data-act]');
  if (!btn) return;
  const act = btn.dataset.act;
  if (act === 'del-txn') {
    if (!confirm(t('confirm.delete'))) return;
    await store.deleteTxn(btn.dataset.id);
    toast(t('toast.deleted')); route();
  } else if (act === 'edit-acc') {
    openEdit('account', btn.dataset.id);
  } else if (act === 'edit-cat') {
    openEdit('category', btn.dataset.id);
  } else if (act === 'del-acc') {
    await store.removeAccount(btn.dataset.id); toast(t('toast.saved')); route();
  } else if (act === 'del-cat') {
    try { await store.removeCategory(btn.dataset.id); toast(t('toast.saved')); route(); }
    catch (err) { toast(errText(err.message)); }
  } else if (act === 'imp-parse') {
    await doParse(btn.dataset.reuse === '1');
  } else if (act === 'imp-all') {
    if (imp.preview) { imp.selected = new Set(imp.preview.rows.filter((r) => r.status === 'OK').map((r) => r.rowNo)); route(); }
  } else if (act === 'imp-commit') {
    if (!imp.accountId) return toast(t('import.noAccount'));
    if (!imp.preview) return;
    try {
      const r = await store.commitImport({ preview: imp.preview, rowNos: [...imp.selected], accountId: imp.accountId });
      toast(`${t('import.done')} · ${r.ok}`);
      imp.preview = null; imp.selected = new Set(); imp.bytes = null; imp.filename = '';
      route();
    } catch (e) { toast(errText(e.code || e.message)); }
  } else if (act === 'imp-undo') {
    if (!confirm(t('import.confirmUndo'))) return;
    try {
      const r = await store.undoImport(btn.dataset.batch);
      toast(`${t('import.undoOk')} · ${r.undone}`); route();
    } catch (e) { toast(errText(e.code || e.message)); }
  } else if (act === 'export') {
    await doExport();
  } else if (act === 'go-backup') {
    location.hash = '#/data';
  } else if (act === 'snooze-backup') {
    prefs.set(LS_SNOOZE, String(Date.now() + 3 * 86400000));
    route();
  } else if (act === 'account-switch') {
    if (!confirm(t('accounts.switchConfirm'))) return;
    requestVaultSwitch(btn.dataset.id);
    return;
  } else if (act === 'account-create') {
    requestVaultCreate();
    return;
  } else if (act === 'server-login') {
    showServerAuth(document.getElementById('modalRoot'));
    return;
  } else if (act === 'server-logout') {
    try { await serverApi.logout(); toast(t('server.logoutOk')); lockVault(); } catch (e) { toast(e.code || e.message); }
    return;
  } else if (act === 'storage-local' || act === 'storage-sim' || act === 'storage-server') {
    if (!confirm(t('storage.switchConfirm'))) return;
    const mode = act === 'storage-local' ? 'local' : (act === 'storage-server' ? 'server' : 'server-sim');
    try {
      const r = await switchStorageMode(mode, currentVault()?.id);
      if (!r.changed) return;
      lockVault();
    } catch (e) { toast(e.code || e.message); }
    return;
  } else if (act === 'storage-sync') {
    if (!confirm(t('storage.syncConfirm'))) return;
    try {
      await syncStorageNow(currentVault()?.id);
      toast(t('toast.saved')); route();
    } catch (e) { toast(e.code || e.message); }
    return;
  } else if (act === 'auto-backup-on') {
    try {
      const r = await enableAutoBackup();
      if (r.cancelled) return;
      toast(r.ok ? t('autoBackup.ok') : `${t('autoBackup.fail')}: ${r.error || ''}`);
      route();
    } catch (e) { toast(t('autoBackup.unsupported')); }
  } else if (act === 'auto-backup-off') {
    disableAutoBackup(); toast(t('autoBackup.disabled')); route();
  } else if (act === 'auto-backup-now') {
    const r = await maybeAutoBackup({ force: true });
    toast(r.ok ? t('autoBackup.ok') : `${t('autoBackup.fail')}: ${r.error || 'skipped'}`);
    route();
  } else if (act === 'lang') {
    hideToast(); setLang(btn.dataset.lang); chrome(); route();
  } else if (act === 'vault-lock' || act === 'vault-switch') {
    // 重载页面 = 丢弃内存密钥，重新走锁屏；切换账本也只是重新选一个解锁
    lockVault();
  } else if (act === 'demo') {
    if (!confirm(t('settings.demoConfirm'))) return;
    await store.resetDemo(); toast(t('toast.saved')); route();
  } else if (act === 'backup') {
    const pass = $('#bkPass').value;
    if (!pass || pass.length < 6) return toast(t('data.needPass'));
    try {
      const bytes = await store.exportBackup(pass);
      const blob = new Blob([bytes], { type: 'application/octet-stream' });
      const a = document.createElement('a');
      const d = new Date();
      const stamp = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}-${String(d.getHours()).padStart(2, '0')}${String(d.getMinutes()).padStart(2, '0')}`;
      a.href = URL.createObjectURL(blob);
      a.download = `ledger-${stamp}.blbk`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 2000);
      prefs.set(LS_AT, String(Date.now()));
      prefs.set(LS_FP, currentFp());
      prefs.remove(LS_SNOOZE);
      toast(t('data.backupOk'));
    } catch (err) { toast(err.code || err.message); }
  } else if (act === 'restore') {
    const pass = $('#bkPass').value;
    if (!pass || pass.length < 6) return toast(t('data.needPass'));
    const file = $('#bkFile').files?.[0];
    if (!file) return toast(t('data.pickFirst'));
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const r = await store.restoreBackup(bytes, pass);
      filters.month = store.currentMonth();
      toast(`${t('data.restoreOk')} · ${r.counts.txns} txns${r.upgradedFrom ? ' · ' + t('data.upgraded', { from: r.upgradedFrom }) : ''}`);
      route();
    } catch (err) { toast(err.code ? errText(err.code) : errText(err.message)); }
  }
}

/* ---------------- 账户 / 分类编辑弹窗 ---------------- */

/** 预置的默认账户与分类也是普通记录，走同一套编辑逻辑，没有任何只读保护。 */
function openEdit(kind, id) {
  const isAcc = kind === 'account';
  const item = (isAcc ? store.accounts() : store.categories()).find((x) => x.id === id);
  if (!item) return;
  const parents = store.categories().filter((c) => !c.parent_id && c.id !== id);
  const typeOpts = ['CASH', 'BANK', 'PLATFORM']
    .map((v) => `<option value="${v}" ${item.type === v ? 'selected' : ''}>${t(`master.${v === 'CASH' ? 'cash' : v === 'BANK' ? 'bank' : 'platform'}`)}</option>`).join('');
  const dirOpts = ['OUT', 'IN', 'BOTH']
    .map((v) => `<option value="${v}" ${item.direction === v ? 'selected' : ''}>${t(`master.dir${v === 'OUT' ? 'Out' : v === 'IN' ? 'In' : 'Both'}`)}</option>`).join('');
  const parentOpts = [`<option value="">${t('master.none')}</option>`]
    .concat(parents.map((c) => `<option value="${c.id}" ${item.parent_id === c.id ? 'selected' : ''}>${esc(c.name)}</option>`)).join('');

  $('#modalRoot').innerHTML = `
    <div class="overlay" data-close="1">
      <div class="sheet" role="dialog" aria-modal="true">
        <h3>${t(isAcc ? 'master.editAccount' : 'master.editCategory')}</h3>
        <div class="field"><label>${t('master.name')}</label>
          <input id="eName" maxlength="40" value="${esc(item.name)}" /></div>
        ${isAcc ? `
          <div class="field"><label>${t('master.type')}</label><select id="eType">${typeOpts}</select></div>
        ` : `
          <div class="field"><label>${t('master.parent')}</label><select id="eParent">${parentOpts}</select></div>
          <div class="field"><label>${t('master.direction')}</label><select id="eDir">${dirOpts}</select></div>
        `}
        <div class="err" id="eErr"></div>
        <div class="foot">
          <button id="eCancel">${t('btn.cancel')}</button>
          <button class="primary" id="eSave">${t('btn.save')}</button>
        </div>
      </div>
    </div>`;

  const root = $('#modalRoot');
  root.querySelector('#eCancel').onclick = closeModal;
  root.querySelector('.overlay').onclick = (e) => { if (e.target.dataset.close) closeModal(); };
  root.querySelector('#eSave').onclick = async () => {
    try {
      const name = $('#eName').value;
      if (isAcc) await store.updateAccount(id, { name, type: $('#eType').value });
      else await store.updateCategory(id, { name, parentId: $('#eParent').value || null, direction: $('#eDir').value });
      closeModal(); route(); toast(t('toast.saved'));
    } catch (err) { $('#eErr').textContent = errText(err.code || err.message); }
  };
  $('#eName').focus();
}

/* ---------------- add modal ---------------- */

function openAdd(type = 'EXPENSE') {
  if (!store.isWritable()) { toast(t('err.READ_ONLY_TAB')); return; }
  const accs = store.accounts();
  if (!accs.length) { toast(t('dash.noAccount')); return; }
  draft = {
    type, amount: '', from: accs[0]?.id || '', to: accs[1]?.id || accs[0]?.id || '',
    cat: '', src: '', date: todayKey(), note: '',
  };
  renderModal();
}

function renderModal() {
  const accs = store.accounts();
  const isRefund = draft.type === 'REFUND';
  // 退款冲减的是「支出」，所以它的可选分类走 OUT 侧
  const wantDir = draft.type === 'INCOME' ? 'IN' : 'OUT';
  const cats = store.categories().filter((c) => c.direction === wantDir || c.direction === 'BOTH');
  const accountOpts = (sel) => accs.map((a) => `<option value="${a.id}" ${sel === a.id ? 'selected' : ''}>${esc(a.name)}</option>`).join('');
  const catOpts = cats.map((c) => `<option value="${c.id}" ${draft.cat === c.id ? 'selected' : ''}>${esc(store.categoryName(c.id))}</option>`).join('');
  // 彩色分类 chip：与 mCat 同源同值，点击写回 select 并触发 change（复用既有绑定）
  const catChips = cats.length ? `<div class="ios-cats" id="mCatChips">${cats.map((c) => {
    const nm = store.categoryName(c.id);
    return `<button type="button" data-cat="${c.id}" class="${draft.cat === c.id ? 'on' : ''}" title="${esc(nm)}">${catEmoji(nm)} ${esc(nm)}</button>`;
  }).join('')}</div>` : '';
  // 可选关联的原支出：只列未删除的支出，取最近 20 笔（足够覆盖「刚被退款」的场景）
  const sourceOpts = isRefund
    ? store.listTxns({}).filter((x) => x.type === 'EXPENSE').slice(0, 20)
      .map((x) => `<option value="${x.id}" ${draft.src === x.id ? 'selected' : ''}>${esc(x.txn_date)} · ${esc(store.categoryName(x.category_id) || t('master.none'))} · ${money(x.amount_cents)}</option>`)
      .join('')
    : '';

  $('#modalRoot').innerHTML = `
    <div class="overlay" data-close="1">
      <div class="sheet" role="dialog" aria-modal="true">
        <h3>${t('form.title')}</h3>
        <div class="seg">
          <button data-type="EXPENSE" class="${draft.type === 'EXPENSE' ? 'on' : ''}">${t('form.expense')}</button>
          <button data-type="INCOME" class="${draft.type === 'INCOME' ? 'on' : ''}">${t('form.income')}</button>
          <button data-type="REFUND" class="${draft.type === 'REFUND' ? 'on' : ''}">${t('form.refund')}</button>
          <button data-type="TRANSFER" class="${draft.type === 'TRANSFER' ? 'on' : ''}">${t('form.transfer')}</button>
        </div>
        <div class="field ios-amt-field"><label>${t('form.amount')}</label>
          <input id="mAmount" inputmode="decimal" placeholder="0.00" value="${esc(draft.amount)}" />
          <div class="err" id="mErr"></div></div>
        <div class="ios-keys" id="mKeys" aria-label="${t('form.amount')}">
          <button type="button" data-k="1">1</button><button type="button" data-k="2">2</button><button type="button" data-k="3">3</button>
          <button type="button" data-k="4">4</button><button type="button" data-k="5">5</button><button type="button" data-k="6">6</button>
          <button type="button" data-k="7">7</button><button type="button" data-k="8">8</button><button type="button" data-k="9">9</button>
          <button type="button" data-k="." class="dot">.</button><button type="button" data-k="0">0</button>
          <button type="button" data-k="del" class="del">⌫</button>
        </div>
        ${draft.type === 'TRANSFER' ? `
          <div class="field"><label>${t('form.from')}</label><select id="mFrom">${accountOpts(draft.from)}</select></div>
          <div class="field"><label>${t('form.to')}</label><select id="mTo">${accountOpts(draft.to)}</select></div>
        ` : isRefund ? `
          <div class="field"><label>${t('form.refundToAcc')}</label><select id="mAcc">${accountOpts(draft.to)}</select></div>
          <div class="field"><label>${t('form.refundSource')}</label>
            <select id="mSrc"><option value="">${t('form.refundNoSource')}</option>${sourceOpts}</select>
            <div class="muted" style="font-size:11px;margin-top:4px">${t('form.refundSourceHint')}</div></div>
          <div class="field"><label>${t('form.category')}</label><select id="mCat"><option value="">${t('master.none')}</option>${catOpts}</select></div>
          ${catChips}
        ` : `
          <div class="field"><label>${t('form.account')}</label><select id="mAcc">${accountOpts(draft.type === 'INCOME' ? draft.to : draft.from)}</select></div>
          <div class="field"><label>${t('form.category')}</label><select id="mCat"><option value="">${t('master.none')}</option>${catOpts}</select></div>
          ${catChips}
        `}
        <div class="field"><label>${t('form.date')}</label><input id="mDate" type="date" value="${draft.date}" /></div>
        <div class="field"><label>${t('form.note')}</label><input id="mNote" maxlength="200" placeholder="${t('form.notePh')}" value="${esc(draft.note)}" /></div>
        <div class="foot">
          <button id="mCancel">${t('btn.cancel')}</button>
          <button class="primary" id="mSave">${t('btn.save')}</button>
        </div>
      </div>
    </div>`;

  const root = $('#modalRoot');
  root.querySelectorAll('[data-type]').forEach((b) => { b.onclick = () => { draft.type = b.dataset.type; renderModal(); }; });
  root.querySelector('#mCancel').onclick = closeModal;
  root.querySelector('.overlay').onclick = (e) => { if (e.target.dataset.close) closeModal(); };
  root.querySelector('#mSave').onclick = saveModal;
  root.querySelector('#mAmount').oninput = (e) => { draft.amount = e.target.value; };
  root.querySelector('#mDate').oninput = (e) => { draft.date = e.target.value; };
  root.querySelector('#mNote').oninput = (e) => { draft.note = e.target.value; };
  const bindSel = (id, key) => { const el = root.querySelector(id); if (el) el.onchange = (e) => { draft[key] = e.target.value; }; };
  bindSel('#mFrom', 'from'); bindSel('#mTo', 'to');
  bindSel('#mAcc', (draft.type === 'INCOME' || isRefund) ? 'to' : 'from');
  bindSel('#mCat', 'cat');
  const srcEl = root.querySelector('#mSrc');
  if (srcEl) {
    srcEl.onchange = () => {
      draft.src = srcEl.value;
      // 选了原支出就把分类带过来，省得用户再选一次（仍可手动改）
      const t0 = draft.src ? store.listTxns({}).find((x) => x.id === draft.src) : null;
      if (t0?.category_id) draft.cat = t0.category_id;
      // 真人实跑发现的坑：退款的退回账户默认取「第二个账户」，如果用户关联了
      // 原支出却没手动改账户，钱会退到一个不相干的账户上 —— 现金付的款却退回银行卡，
      // 两个账户余额都不对。关联原支出时自动把退回账户对齐到原支出的付款账户。
      if (t0?.from_account_id) draft.to = t0.from_account_id;
      renderModal();
    };
  }
  // Apple 数字键盘：点击写回原生 #mAmount 并派发 input（与真键盘输入完全等价）
  const keysEl = root.querySelector('#mKeys');
  if (keysEl) {
    keysEl.onclick = (e) => {
      const btn = e.target.closest('button[data-k]');
      if (!btn) return;
      const inp = root.querySelector('#mAmount');
      const k = btn.dataset.k;
      let v = inp.value;
      if (k === 'del') v = v.length > 1 ? v.slice(0, -1) : '';
      else if (k === '.') { if (!v.includes('.')) v = (v || '0') + '.'; }
      else {
        const parts = v.split('.');
        if (parts[1] !== undefined && parts[1].length >= 2) return;
        if (parts[1] === undefined && parts[0].length >= 5) return;
        v = v === '0' ? k : v + k;
      }
      inp.value = v;
      inp.dispatchEvent(new Event('input', { bubbles: true }));
      btn.classList.add('hit');
      setTimeout(() => btn.classList.remove('hit'), 120);
    };
  }
  // 彩色分类 chip：写回原 #mCat 并派发 change，复用既有 bindSel('#mCat','cat')
  const chipsEl = root.querySelector('#mCatChips');
  if (chipsEl) {
    chipsEl.onclick = (e) => {
      const btn = e.target.closest('button[data-cat]');
      if (!btn) return;
      const sel = root.querySelector('#mCat');
      sel.value = btn.dataset.cat;
      sel.dispatchEvent(new Event('change', { bubbles: true }));
      chipsEl.querySelectorAll('button').forEach((b) => b.classList.toggle('on', b === btn));
    };
  }
  root.querySelector('#mAmount').focus();
}

function closeModal() { $('#modalRoot').innerHTML = ''; draft = null; }

async function saveModal() {
  try {
    await store.createTxn({
      type: draft.type, amount: draft.amount,
      fromAccountId: (draft.type === 'TRANSFER' || draft.type === 'EXPENSE') ? draft.from : null,
      toAccountId: draft.type === 'TRANSFER'
        ? draft.to
        : (draft.type === 'INCOME' || draft.type === 'REFUND') ? draft.to : null,
      categoryId: draft.cat || null,
      refundOfTxnId: draft.type === 'REFUND' ? (draft.src || null) : null,
      date: draft.date, note: draft.note,
    });
    closeModal(); chrome(); route(); toast(t('toast.saved'));
  } catch (err) {
    const box = $('#mErr');
    if (box) box.textContent = errText(err.message);
    else toast(errText(err.message));
  }
}

/* ---------------- boot ---------------- */

document.addEventListener('change', (e) => {
  if (e.target?.id === 'autoBackupFreq') { setAutoBackupInterval(e.target.value); toast(t('autoBackup.freq')); }
});

(async function boot() {
  try {
    // 账本锁屏是唯一入口：没解锁就绝不会构造数据层，也就不会读到任何账目。
    // 注意锁屏本身不依赖 store/data.mjs，只依赖 src/vault/* 与 i18n。
    setLang(getLang());
    const vault = await requireVault();
    window.__vaultReady = true;
    // 外部可见的账号快照：只含 accountId / vaultCount / 不透明 ref。
    // 任何diagnostic/系统信息消费者拿不到账套名；内部账套页才使用 internalAccountView。
    try { window.__mochiAccountExternal = (await accountViews()).external; } catch { /* 诊断失败不影响主流程 */ }
    const initStart = Math.round(performance.now());

    lock = new LeaderLock({ onChange: (isLeader, mode) => applyLeaderState(isLeader, mode) });
    const mode = await lock.start();
    // 启动期迁移需要写；先完成 init 再挂守卫（首启迁移幂等，后开标签通常无需迁移）
    await store.init({ vaultId: vault.vaultId, key: vault.key, lang: getLang() });
    store.onFlush(() => { maybeAutoBackup().catch(() => {}); });
    startAutoBackupScheduler(() => store.exportBackup(vault.passphrase));
    store.setWriteGuard(() => mode === 'single-tab-assumed' || lock.isLeader);
    applyLeaderState(lock.isLeader || mode === 'single-tab-assumed', mode);
    filters.month = store.currentMonth();
    chrome();
    document.querySelectorAll('#nav button[data-route]').forEach((b) => {
      b.onclick = () => { location.hash = `#/${b.dataset.route}`; };
    });
    const moreBtn = document.getElementById('moreBtn');
    if (moreBtn) moreBtn.onclick = (e) => {
      e.stopPropagation();
      const open = document.getElementById('navMore')?.classList.toggle('open');
      moreBtn.setAttribute('aria-expanded', String(!!open));
    };
    document.addEventListener('click', (e) => {
      if (!e.target.closest('#navMore') && !e.target.closest('#moreBtn')) closeMore();
    });
    $('#addBtn').onclick = () => openAdd('EXPENSE');
    const fab = $('#iosFab');
    if (fab) fab.onclick = () => openAdd('EXPENSE');
    document.body.classList.add('vault-ready');
    $('#langBtn').onclick = () => { hideToast(); setLang(getLang() === 'zh' ? 'en' : 'zh'); chrome(); applyLeaderState(lock.isLeader || mode === 'single-tab-assumed', mode); route(); };
    window.addEventListener('hashchange', route);
    if (!location.hash) location.hash = '#/dashboard';
    route();
    window.__appReady = true;
    window.__appInitMs = Math.round(performance.now() - initStart);
    // 首屏可交互的实测打点（tools/analysis-bench.mjs 读它算 p50/p95）。
    // performance.now() 的零点就是 navigationStart。注意这个值现在包含
    // 「用户输口令的等待时间」，评价性能请用 __vaultUnlockMs + __appInitMs。
    window.__appReadyAt = Math.round(performance.now());
  } catch (e) {
    $('#view').innerHTML = `<div class="panel"><h2>启动失败</h2><div class="muted">${esc(e.code || e.message)}</div>
      <div class="muted" style="margin-top:8px">数据未被修改。可尝试从「数据」页恢复备份，或清除站点数据后重试。</div></div>`;
    window.__appError = e.code || e.message;
    throw e;
  }
})();
