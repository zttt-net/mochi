// 用无头 Chrome 把 SVG 按目标尺寸渲染成 PNG（供 tools/gen-icons.mjs 打包 ico/icns）。
//
// 为什么不用 Electron：Electron 在这个仓库里是好用的（桌面壳），但当"一次性渲染工具"用
// 会在部分环境里卡在窗口/合成阶段（GUI 子进程没有可靠的首帧信号）。无头 Chrome 是本仓库
// E2E 已经在用的路径，尺寸、缩放、透明背景都可控，且与用户浏览器/Electron 看到的
// 渲染结果同源（都是 Chromium）。
//
// 小尺寸（≤32px）自动切简化版：去掉两条细高光，避免 16px 下糊成一片。
import { spawn, spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync, rmSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { CDP, sleep } from './cdp.mjs';

const arg = (name, fallback = null) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : fallback;
};

const ROOT = resolve('.');
const SVG = readFileSync(arg('svg'), 'utf8').replace(/<!--[\s\S]*?-->/g, '').trim();
const OUT = arg('out');
const SIZES = arg('sizes', '256').split(',').map(Number);
const PORT = Number(arg('port', 9277));
// profile 放系统临时目录：放在工作区的 .tmp 下时，Chrome 在部分沙箱环境里起不来
const PROFILE = join(tmpdir(), `mochi-icons-${process.pid}`);

const CHROME = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
if (!existsSync(CHROME)) throw new Error(`找不到 Chrome：${CHROME}（可用 CHROME_PATH 指定）`);

/**
 * 按尺寸生成页面。
 * ≤24px：把画布裁掉一圈（viewBox 收到 896），让图案占满像素 —— 16px 下如果还保留
 * 22% 的圆角留白，实际内容只剩 9px，任务栏里会糊成一个小点。这是图标设计里的常规
 * 「小尺寸光学补偿」，只改取景不改造型。
 * ≤32px：隐掉两条细高光，避免变成脏点。
 */
const htmlFor = (size) => {
  const compact = size <= 24;
  const svg = compact
    ? SVG.replace(/viewBox="0 0 1024 1024"/, 'viewBox="64 64 896 896"')
    : SVG;
  return `<!doctype html><meta charset="utf-8">
<style>
  html,body{margin:0;padding:0;background:transparent;overflow:hidden}
  svg{display:block;width:${size}px;height:${size}px}
  ${size <= 32 ? '.detail{display:none}' : ''}
</style>${svg}`;
};

mkdirSync(OUT, { recursive: true });
rmSync(PROFILE, { recursive: true, force: true });

const chromeArgs = [
  '--headless=new',
  `--remote-debugging-port=${PORT}`,
  `--user-data-dir=${PROFILE}`,
  '--hide-scrollbars',
  '--force-device-scale-factor=1',
  '--disable-lcd-text',
  '--no-first-run',
  '--no-default-browser-check',
  '--disable-extensions',
  '--disable-background-timer-throttling',
  '--disable-renderer-backgrounding',
  'about:blank',
];
const chrome = spawn(CHROME, chromeArgs, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
let chromeErr = '';
chrome.stderr.on('data', (d) => { chromeErr += d.toString(); });

let failed = null;
try {
  const A = await new CDP(PORT).connect();
  await A.send('Page.enable');
  // 透明底：用 CDP 覆盖默认背景色（启动参数 --default-background-color=00000000
  // 在 Chrome 157 的 headless=new 下会让初始 page target 消失，只能走这条路）
  await A.send('Emulation.setDefaultBackgroundColorOverride', { color: { r: 0, g: 0, b: 0, a: 0 } });
  await A.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }] });

  for (const size of SIZES) {
    await A.send('Emulation.setDeviceMetricsOverride', {
      width: size, height: size, deviceScaleFactor: 1, mobile: false,
    });
    const url = `data:text/html;base64,${Buffer.from(htmlFor(size), 'utf8').toString('base64')}`;
    await A.send('Page.navigate', { url });
    await sleep(180);

    const box = await A.evalx(`(() => { const s = document.querySelector('svg'); if (!s) return null;
      const r = s.getBoundingClientRect(); return { w: Math.round(r.width), h: Math.round(r.height) }; })()`);
    if (!box || box.w !== size || box.h !== size) throw new Error(`${size}px 布局尺寸不对：${JSON.stringify(box)}`);

    const { data } = await A.send('Page.captureScreenshot', {
      format: 'png',
      captureBeyondViewport: false,
      clip: { x: 0, y: 0, width: size, height: size, scale: 1 },
    });
    const png = Buffer.from(data, 'base64');
    if (png.length < 300) throw new Error(`${size}px 渲染结果过小（${png.length}B），可能是空白`);
    writeFileSync(join(OUT, `icon-${size}.png`), png);
    console.log(`  ${String(size).padStart(4)}px  ${String(png.length).padStart(6)}B`);
  }
} catch (e) {
  failed = e;
} finally {
  try {
    spawnSync('taskkill', ['/PID', String(chrome.pid), '/T', '/F'], { stdio: 'ignore' });
  } catch { /* ignore */ }
  rmSync(PROFILE, { recursive: true, force: true });
}

if (failed) {
  console.error(`✗ 渲染失败：${failed.message}`);
  if (chromeErr.trim()) console.error(`Chrome 输出：\n${chromeErr.trim().split('\n').slice(0, 8).join('\n')}`);
  process.exit(1);
}
console.log(`· 渲染完成 ${SIZES.length} 个尺寸`);
