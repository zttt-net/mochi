// 平台能力适配层 —— Web 版与未来小程序版之间唯一的「平台接缝」。
//
// 设计意图：src/ 是纯计算（金额/时间/加解密/压缩/分析口径），不碰平台 API；
// 但 Web 壳层历史上把 localStorage / crypto.randomUUID / crypto.subtle.digest
// 直接写在了 i18n、data、leader-lock 等文件里。小程序没有 localStorage、
// 没有 standard WebCrypto（尤其 subtle.digest 与 randomUUID），迁移时这些点
// 必须逐处替换。本模块把它们收敛到一个实现文件：移植到小程序时，只需替换
// 本文件（改用 wx.getStorageSync / 小程序加密能力），其余业务代码无需改动。
//
// 当前 Web 实现与改造前逐字等价，不改变任何行为或测试断言。

/* ---------- 偏好存储（小程序：wx.getStorageSync / setStorageSync） ---------- */
export const prefs = {
  get(key) {
    try { return localStorage.getItem(key); } catch { return null; }
  },
  set(key, value) {
    try { localStorage.setItem(key, value); } catch { /* 隐私模式或配额满：忽略，不影响主流程 */ }
  },
  remove(key) {
    try { localStorage.removeItem(key); } catch { /* 同上 */ }
  },
};

/* ---------- 随机 ID（小程序：自建 UUID 或用加密库） ---------- */
export function randomId() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  // 回退：某些 WebView / 小程序容器没有 randomUUID，用 getRandomValues 拼一个 v4。
  const bytes = new Uint8Array(16);
  (globalThis.crypto?.getRandomValues ?? fallbackRandom)(bytes);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const h = [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}
function fallbackRandom(arr) {
  for (let i = 0; i < arr.length; i++) arr[i] = Math.floor(Math.random() * 256);
}

/* ---------- SHA-256 摘要（小程序：替换为等价哈希实现） ---------- */
export async function sha256Hex(bytes) {
  const buf = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/* ---------- 设备/环境检测（供移动端逻辑判断；小程序版返回对应标记） ---------- */
export const device = {
  /** 是否窄屏（与 styles.css 的 760px 断点保持一致） */
  get isMobile() {
    return typeof matchMedia === 'function' ? matchMedia('(max-width: 760px)').matches : false;
  },
  /** 是否触屏优先 */
  get isTouch() {
    return typeof matchMedia === 'function' ? matchMedia('(pointer: coarse)').matches : false;
  },
  /** 是否安全上下文（WebCrypto 可用前提） */
  get isSecureContext() {
    return globalThis.isSecureContext === true;
  },
  /** 是否小程序容器（本文件被小程序版替换时返回 true） */
  get isMiniProgram() {
    return false;
  },
};
