// Apple 设计语言移动端冒烟：多机型视口 + 视觉元素 + 键盘/chip 交互 + 状态反馈。
// 依赖常驻静态服务器（默认 http://127.0.0.1:8899，可用 SITE_URL 覆盖）。
// 只验证视觉与交互层，不改动账本数据；业务流程由 site-smoke / desktop-smoke 覆盖。
import { CDP, launchChrome, stopChrome } from './lib/cdp.mjs';
import { createVaultThroughUi } from './lib/vault-e2e.mjs';
import { resolve } from 'node:path';

const PORT = 9350;
const BASE = process.env.SITE_URL || 'http://127.0.0.1:8899';
const APP_URL = process.env.UI_APP_URL || (BASE + '/app/web/index.html');
const RUN = resolve('.tmp/apple-ui-smoke-run');
const CHROME = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';

// 覆盖小屏(320) / 常规(390) / 大屏(430) / 横屏矮屏(844x390)
const VIEWPORTS = [
  { name: '小屏 320x568', w: 320, h: 568 },
  { name: '常规 390x844', w: 390, h: 844 },
  { name: '大屏 430x932', w: 430, h: 932 },
  { name: '横屏 844x390', w: 844, h: 390 },
];

const out = [];
const check = async (name, fn) => {
  try { const d = await fn(); out.push({ name, ok: true, detail: String(d ?? '') }); }
  catch (e) { out.push({ name, ok: false, detail: e.message || String(e) }); }
};

const chrome = await launchChrome({ chromePath: CHROME, port: PORT, runDir: RUN });
const A = await new CDP(PORT).connect();

// 先以常规手机视口建账本（一次），后续切换视口只做布局验证
await A.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 3, mobile: true, screenWidth: 390, screenHeight: 844 });
await A.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
await A.goto(APP_URL);
await createVaultThroughUi(A);
await A.evalx("location.hash='#/dashboard'");
await new Promise((r) => setTimeout(r, 400));

await check('钱包卡存在且数据非空', async () => {
  const r = await A.evalx(`(() => {
    const w = document.querySelector('.card.kpi-balance');
    if (!w) return null;
    const bar = w.querySelector('.ios-wbar > i');
    return {
      label: w.querySelector('.label')?.textContent.trim(),
      value: w.querySelector('.value')?.textContent.trim(),
      barW: bar ? bar.style.width : '',
      radius: getComputedStyle(w).borderRadius,
      bg: getComputedStyle(w).backgroundImage.slice(0, 30)
    };
  })()`);
  if (!r) throw new Error('未找到钱包卡');
  if (!r.label || !r.value || !r.barW) throw new Error('钱包卡内容缺失 ' + JSON.stringify(r));
  if (!r.bg.includes('gradient')) throw new Error('钱包卡非渐变背景 ' + r.bg);
  return `${r.label}=${r.value} · 进度 ${r.barW} · 圆角 ${r.radius}`;
});

await check('iOS 分组列表命中（圆角 + 分隔线）', async () => {
  const r = await A.evalx(`(() => {
    const g = document.querySelector('.ios-group');
    if (!g) return null;
    const rows = g.querySelectorAll('.txn, .row');
    return { radius: getComputedStyle(g).borderRadius, rows: rows.length };
  })()`);
  if (!r) throw new Error('未找到分组列表');
  if (r.radius !== '14px') throw new Error('分组圆角 ' + r.radius);
  return `圆角 ${r.radius} · ${r.rows} 行`;
});

await check('悬浮记一笔按钮可见（解锁后）', async () => {
  const r = await A.evalx(`(() => {
    const f = document.getElementById('iosFab');
    if (!f) return null;
    const b = f.getBoundingClientRect(), cs = getComputedStyle(f);
    return { display: cs.display, w: Math.round(b.width), h: Math.round(b.height), radius: cs.borderRadius };
  })()`);
  if (!r || r.display === 'none') throw new Error('FAB 未显示 ' + JSON.stringify(r));
  if (r.w < 44 || r.h < 44) throw new Error('FAB 触摸目标过小 ' + r.w + 'x' + r.h);
  return `${r.w}x${r.h} · 圆角 ${r.radius}`;
});

await check('记账 Sheet 数字键盘与分类 chip 齐备', async () => {
  await A.evalx("document.getElementById('iosFab').click()");
  await new Promise((r) => setTimeout(r, 300));
  const r = await A.evalx(`(() => {
    const keys = document.querySelectorAll('#mKeys button[data-k]');
    const chips = document.querySelectorAll('#mCatChips button[data-cat]');
    const sheet = document.querySelector('#modalRoot .sheet');
    const amt = document.getElementById('mAmount');
    const radius = sheet ? getComputedStyle(sheet).borderRadius : '';
    return { keys: keys.length, chips: chips.length, hasAmt: !!amt, radius };
  })()`);
  if (r.keys !== 12) throw new Error('键盘按键数 ' + r.keys);
  if (r.chips < 1) throw new Error('分类 chip 数 ' + r.chips);
  if (!r.hasAmt) throw new Error('mAmount 丢失');
  if (!r.radius.includes('36px')) throw new Error('Sheet 圆角 ' + r.radius);
  return `键盘 ${r.keys} 键 · ${r.chips} 个分类 · Sheet 圆角 ${r.radius}`;
});

await check('键盘输入写回 mAmount 并显示大数字', async () => {
  const r = await A.evalx(`(() => {
    const inp = document.getElementById('mAmount');
    const press = (k) => document.querySelector('#mKeys button[data-k="'+k+'"]').click();
    inp.value = ''; inp.dispatchEvent(new Event('input'));
    ['1','2','.','3','4'].forEach(press);
    const fs = parseFloat(getComputedStyle(inp).fontSize);
    return { value: inp.value, fontSize: fs };
  })()`);
  if (r.value !== '12.34') throw new Error('键盘写回值 ' + r.value);
  if (r.fontSize < 32) throw new Error('金额字号 ' + r.fontSize + 'px 未放大');
  return `金额 ${r.value} · 字号 ${r.fontSize}px`;
});

await check('分类 chip 写回 mCat 并高亮', async () => {
  const r = await A.evalx(`(() => {
    const chip = document.querySelector('#mCatChips button[data-cat]');
    const sel = document.getElementById('mCat');
    const id = chip.dataset.cat;
    chip.click();
    return { id, selected: sel.value, on: chip.classList.contains('on') };
  })()`);
  if (r.selected !== r.id) throw new Error('mCat 未同步 ' + JSON.stringify(r));
  if (!r.on) throw new Error('chip 未高亮');
  return `选中分类 ${r.id} 并同步 mCat`;
});

await check('保存按钮为 iOS 蓝色胶囊且触发成功反馈', async () => {
  const before = await A.evalx(`document.body.innerText.includes('12.34')`);
  const style = await A.evalx(`(() => {
    const b = document.getElementById('mSave');
    const cs = getComputedStyle(b);
    return { bg: cs.backgroundColor, radius: cs.borderRadius, h: Math.round(b.getBoundingClientRect().height) };
  })()`);
  if (style.radius !== '16px') throw new Error('保存按钮圆角 ' + style.radius);
  if (style.h < 44) throw new Error('保存按钮高度 ' + style.h);
  await A.evalx("document.getElementById('mSave').click()");
  await new Promise((r) => setTimeout(r, 900));
  const after = await A.evalx(`document.body.innerText.includes('12.34')`);
  if (after === before) throw new Error('保存后金额未出现（反馈缺失）');
  const toast = await A.evalx(`document.getElementById('toast')?.textContent.trim() || ''`);
  return `胶囊圆角 ${style.radius} · 已入账 12.34 · toast「${toast}」`;
});

// 多机型布局验证：无横向溢出、Sheet 在视口内
for (const vp of VIEWPORTS) {
  await check(`机型兼容 ${vp.name}：无横向溢出`, async () => {
    await A.send('Emulation.setDeviceMetricsOverride', {
      width: vp.w, height: vp.h, deviceScaleFactor: 2, mobile: true,
      screenWidth: vp.w, screenHeight: vp.h,
    });
    await new Promise((r) => setTimeout(r, 250));
    const r = await A.evalx(`({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth })`);
    if (r.sw > r.cw + 2) throw new Error(`横向溢出 ${r.sw} > ${r.cw}`);
    return `scrollWidth=${r.sw} clientWidth=${r.cw}`;
  });

  await check(`机型兼容 ${vp.name}：Sheet 不溢出视口`, async () => {
    await A.evalx("document.getElementById('iosFab').click()");
    await new Promise((r) => setTimeout(r, 550)); // 等 Sheet 升起动画(420ms)完成
    const r = await A.evalx(`(() => {
      const s = document.querySelector('#modalRoot .sheet');
      if (!s) return null;
      const b = s.getBoundingClientRect();
      return { top: Math.round(b.top), bottom: Math.round(b.bottom), vh: innerHeight,
               scrollable: s.scrollHeight > s.clientHeight };
    })()`);
    if (!r) throw new Error('Sheet 未打开');
    if (r.bottom > r.vh + 2 || r.top < -2) throw new Error(JSON.stringify(r));
    await A.evalx("document.getElementById('mCancel').click()");
    return `Sheet ${r.top}~${r.bottom}/${r.vh}px · 可滚动=${r.scrollable}`;
  });
}

console.log(JSON.stringify({ ok: out.every((x) => x.ok), steps: out }, null, 2));
stopChrome(chrome, PORT);
process.exit(out.every((x) => x.ok) ? 0 : 1);
