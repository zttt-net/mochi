// 时间：存储 UTC ISO-8601（...Z）；展示与「按月分组」按本地日历日。
/** 运行环境时区：优先浏览器/Node 的 Intl 结果，失败回退 UTC。
 *  不再写死 Asia/Shanghai；历史账本里已经存下的 tz_id 保持原值，不做迁移。 */
export const DEFAULT_TZ = (() => {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; }
  catch { return 'UTC'; }
})();

/** Date -> UTC ISO（带毫秒，稳定排序与哈希） */
export function toUtcIso(date = new Date()) {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) throw new Error('INVALID_DATE');
  return date.toISOString();
}

/** 解析 UTC ISO；非法抛错 */
export function parseUtcIso(s) {
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) throw new Error('INVALID_UTC_ISO');
  return d;
}

/** 某时刻在指定 IANA 时区的偏移分钟数（含夏令时） */
export function offsetMinutesFor(date, timeZone = DEFAULT_TZ) {
  const dtf = new Intl.DateTimeFormat('en-US', {
    timeZone, hour12: false,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  });
  const p = Object.fromEntries(dtf.formatToParts(date).filter((x) => x.type !== 'literal').map((x) => [x.type, x.value]));
  const asUtc = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour % 24, +p.minute, +p.second);
  return Math.round((asUtc - date.getTime()) / 60000);
}

/** 本地日历日 YYYY-MM-DD（禁止用 toISOString 取日，会跨时区差一天） */
export function localDateKey(date, timeZone = DEFAULT_TZ) {
  const dtf = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });
  return dtf.format(date); // en-CA 输出 YYYY-MM-DD
}

/** 由本地日历日取月份键 YYYY-MM（用于按月筛选/统计） */
export function monthKey(dateKey) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateKey)) throw new Error('INVALID_DATE_KEY');
  return dateKey.slice(0, 7);
}

/** 组装一条 txn 所需的时间字段 */
export function timeFields(date = new Date(), timeZone = DEFAULT_TZ) {
  return {
    occurred_at_utc: toUtcIso(date),
    txn_date: localDateKey(date, timeZone),
    tz_id: timeZone,
    tz_offset_minutes: offsetMinutesFor(date, timeZone),
  };
}
