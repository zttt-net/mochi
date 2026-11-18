// 来源 profile：表头定位 + 字段抽取。值归一与方向判定在 pipeline 统一处理。
import { normHeader } from './normalize.mjs';

const joinParts = (...xs) => xs.map((x) => String(x ?? '').trim()).filter((x) => x && x !== '/' && x !== '--').join(' · ');

const ALIAS = {
  date: ['交易日', '交易日期', '记账日', '记账日期', '入账日', '入账日期', '日期', '交易时间', 'date', 'transactiondate', 'valuedate', 'postingdate'],
  memo: ['摘要', '备注', '用途', '附言', '交易摘要', '说明', '商品', '商品说明', '交易分类', 'description', 'narrative', 'memo', 'remarks', 'details', 'particulars'],
  party: ['对方户名', '对方账户名称', '对方名称', '交易对手', '对方单位', '收付款方', '收付款方名称', '交易对方', 'counterparty', 'payee', 'payer', 'name'],
  in: ['收入', '收入金额', '贷方发生额', '贷方金额', '存入', '贷方', 'credit', 'creditamount', 'deposit', 'inflow'],
  out: ['支出', '支出金额', '借方发生额', '借方金额', '支取', '借方', 'debit', 'debitamount', 'withdrawal', 'outflow'],
  amount: ['金额', '交易金额', '发生额', '金额(元)', 'amount', 'transactionamount', 'transamt'],
  balance: ['余额', '账户余额', 'balance', 'runningbalance', 'ยอดคงเหลือ'],
  serial: ['流水号', '交易流水号', '交易序号', '交易编号', '业务编号', '业务流水号', '凭证号', '回单号', '交易参考号', '交易订单号', '交易单号', 'transactionid', 'serial', 'serialno', 'reference', 'refno'],
  dir: ['收/支', '收支', '借贷', 'dcflg', 'drcr', 'direction'],
  status: ['交易状态', '当前状态', '状态', 'status'],
  channel: ['收/付款方式', '支付方式', '渠道', 'channel', 'via'],
};

export function buildIndex(headerRow) {
  const idx = {};
  headerRow.forEach((h, i) => { idx[normHeader(h)] = i; });
  return idx;
}

function findCol(idx, aliases) {
  for (const a of aliases) {
    const key = normHeader(a);
    if (key in idx) return idx[key];
  }
  for (const [k, i] of Object.entries(idx)) {
    for (const a of aliases) {
      if (k.includes(normHeader(a))) return i;
    }
  }
  return -1;
}

function pick(row, i) { return i >= 0 ? (row[i] ?? '') : ''; }

export function resolveColumns(headerRow, mapping = {}) {
  const idx = buildIndex(headerRow);
  const cols = {};
  for (const key of Object.keys(ALIAS)) {
    const custom = mapping[key];
    if (custom && normHeader(custom) in idx) { cols[key] = idx[normHeader(custom)]; continue; }
    cols[key] = findCol(idx, ALIAS[key]);
  }
  return cols;
}

export const PROFILES = {
  ALIPAY: {
    id: 'ALIPAY', label: '支付宝', currency: 'CNY', dayFirst: false, offsetMinutes: 480,
    headerIndex(rows) {
      return rows.findIndex((r) => String(r[0] ?? '').startsWith('交易时间') && r.some((c) => String(c).includes('收/支')));
    },
    required: ['date', 'amount', 'dir'],
    extract(row, cols) {
      const desc = joinParts(pick(row, cols.memo), pick(row, cols.party));
      return {
        dateRaw: pick(row, cols.date),
        amountRaw: pick(row, cols.amount),
        directionRaw: pick(row, cols.dir),
        statusRaw: pick(row, cols.status),
        serialRaw: String(pick(row, cols.serial) ?? '').replace(/\t/g, '').trim(),
        descRaw: desc,
        partyRaw: pick(row, cols.party),
        channelRaw: pick(row, cols.channel),
      };
    },
  },

  WECHAT: {
    id: 'WECHAT', label: '微信', currency: 'CNY', dayFirst: false, offsetMinutes: 480,
    headerIndex(rows) {
      return rows.findIndex((r) => r.some((c) => String(c).startsWith('交易时间'))
        && r.some((c) => String(c).includes('金额')) && r.some((c) => String(c).includes('收/支')));
    },
    required: ['date', 'amount', 'dir'],
    extract(row, cols) {
      const desc = joinParts(pick(row, cols.memo), pick(row, cols.channel));
      return {
        dateRaw: pick(row, cols.date),
        amountRaw: pick(row, cols.amount),
        directionRaw: pick(row, cols.dir),
        statusRaw: pick(row, cols.status),
        serialRaw: String(pick(row, cols.serial) ?? '').trim(),
        descRaw: desc,
        partyRaw: pick(row, cols.party),
        channelRaw: pick(row, cols.channel),
      };
    },
  },

  BANK: {
    id: 'BANK', label: '银行（CSV/XLSX）', currency: 'CNY', dayFirst: false, offsetMinutes: 480,
    headerIndex(rows) {
      for (let i = 0; i < Math.min(rows.length, 60); i += 1) {
        const r = rows[i];
        const idx = buildIndex(r);
        const hasDate = findCol(idx, ALIAS.date) >= 0;
        const hasAmt = findCol(idx, ALIAS.amount) >= 0 || findCol(idx, ALIAS.in) >= 0 || findCol(idx, ALIAS.out) >= 0;
        if (hasDate && hasAmt) return i;
      }
      return -1;
    },
    required: ['date'],
    // 兜底：只要求有日期列。用户显式选了银行模板却缺金额列时，靠它把表头定位成功，
    // 好让 pipeline 报 IMPORT_COLUMN（缺少必填列）而不是误导性的 IMPORT_HEADER。
    headerIndexLoose(rows) {
      for (let i = 0; i < Math.min(rows.length, 60); i += 1) {
        if (findCol(buildIndex(rows[i]), ALIAS.date) >= 0) return i;
      }
      return -1;
    },
    extract(row, cols) {
      return {
        dateRaw: pick(row, cols.date),
        amountRaw: pick(row, cols.amount),
        inRaw: pick(row, cols.in),
        outRaw: pick(row, cols.out),
        balanceRaw: pick(row, cols.balance),
        directionRaw: pick(row, cols.dir),
        statusRaw: pick(row, cols.status),
        serialRaw: String(pick(row, cols.serial) ?? '').trim(),
        descRaw: joinParts(pick(row, cols.memo), pick(row, cols.party)),
        partyRaw: pick(row, cols.party),
        channelRaw: pick(row, cols.channel),
      };
    },
  },
};

export const SOURCE_LIST = Object.values(PROFILES).map((p) => ({ id: p.id, label: p.label }));
