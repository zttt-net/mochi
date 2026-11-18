#!/usr/bin/env node
// 图标生成：从 assets/icon.svg 渲染出各平台需要的所有位图，并打包 .ico / .icns。
//
// 用真 Chromium 渲染（而不是自己写 SVG 光栅化），保证任务栏、窗口、安装包、界面里
// 看到的图标与矢量源逐像素一致；每个尺寸都是**按目标尺寸单独渲染**，不是把 1024 缩小。
//
// 产物：
//   desktop/resources/icon.ico        Windows：exe 图标 + 安装包/卸载项 + 任务栏/标题栏（多尺寸）
//   desktop/resources/icon.icns       macOS：.app 图标（本仓库暂不出 mac 包，资产先备好）
//   desktop/resources/icon.png        Linux：electron-builder 顶层图标（512）
//   desktop/resources/icons/*.png     Linux：hicolor 尺寸阶梯
//   web/icons/icon.svg                界面 favicon 的矢量源（与 assets 同步）
//   web/icons/icon-180.png             iOS 主屏 / apple-touch-icon
//   web/icons/icon-192.png、icon-512.png  PWA / 分享预览用
//
// 运行：node tools/gen-icons.mjs      （内部会启动一次 Electron 做渲染）
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync, copyFileSync, existsSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';

const ROOT = resolve('.');
const SRC_SVG = join(ROOT, 'assets', 'icon.svg');
const TMP = join(ROOT, '.tmp', 'icons');
const RES = join(ROOT, 'desktop', 'resources');

/* ---------------------------------------------------------------- 渲染 */

const RENDER_SIZES = [16, 20, 24, 32, 40, 48, 64, 96, 128, 180, 192, 256, 512, 1024];

function renderAll() {
  rmSync(TMP, { recursive: true, force: true });
  mkdirSync(TMP, { recursive: true });
  // 渲染子进程也是普通 Node（无头 Chrome 由它拉起），不需要 Electron；
  // 清掉 NODE_OPTIONS，避免环境里注入的钩子干扰临时目录清理。
  const env = { ...process.env };
  delete env.NODE_OPTIONS;
  delete env.ELECTRON_RUN_AS_NODE;
  const r = spawnSync(process.execPath, [join(ROOT, 'tools', 'lib', 'icon-render.mjs'),
    '--svg', SRC_SVG, '--out', TMP, '--sizes', RENDER_SIZES.join(',')], {
    cwd: ROOT, env, encoding: 'utf8', timeout: 240000,
  });
  if (r.stdout) process.stdout.write(r.stdout);
  if (r.stderr) process.stderr.write(r.stderr);
  if (r.status !== 0) {
    console.error(`✗ 渲染失败（status=${r.status}, signal=${r.signal || '-'}）`);
    process.exit(r.status || 1);
  }
}

/* ---------------------------------------------------------------- 容器格式 */

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]);

/** ICO：多帧，每帧内嵌 PNG（Vista+ 支持；16×16 用 PNG 也一样被接受） */
function packIco(frames) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(frames.length, 4);

  let offset = 6 + frames.length * 16;
  const entries = [];
  for (const f of frames) {
    const e = Buffer.alloc(16);
    e[0] = f.size >= 256 ? 0 : f.size;
    e[1] = f.size >= 256 ? 0 : f.size;
    e[2] = 0; e[3] = 0;
    e.writeUInt16LE(1, 4);   // planes
    e.writeUInt16LE(32, 6);  // bpp
    e.writeUInt32LE(f.png.length, 8);
    e.writeUInt32LE(offset, 12);
    offset += f.png.length;
    entries.push(e);
  }
  return Buffer.concat([header, ...entries, ...frames.map((f) => f.png)]);
}

/** ICNS：PNG 直存（macOS 10.7+ 支持 ic07~ic14；icp4~icp6 覆盖 16/32/64） */
const ICNS_TYPES = [
  ['icp4', 16], ['icp5', 32], ['icp6', 64],
  ['ic07', 128], ['ic08', 256], ['ic09', 512], ['ic10', 1024],
  ['ic11', 32], ['ic12', 64], ['ic13', 256], ['ic14', 512],
];

function packIcns(bySize) {
  const blocks = [];
  for (const [type, size] of ICNS_TYPES) {
    const png = bySize.get(size);
    if (!png) continue;
    const head = Buffer.alloc(8);
    head.write(type, 0, 'latin1');
    head.writeUInt32BE(png.length + 8, 4);
    blocks.push(Buffer.concat([head, png]));
  }
  const body = Buffer.concat(blocks);
  const head = Buffer.alloc(8);
  head.write('icns', 0, 'latin1');
  head.writeUInt32BE(body.length + 8, 4);
  return Buffer.concat([head, body]);
}

/** 回读校验：结构对不对，别把一个坏 icns 交付出去 */
function verifyIcns(buf) {
  if (buf.subarray(0, 4).toString('latin1') !== 'icns') throw new Error('icns 魔数不对');
  const total = buf.readUInt32BE(4);
  if (total !== buf.length) throw new Error(`icns 长度字段 ${total} ≠ 实际 ${buf.length}`);
  let p = 8;
  const seen = [];
  while (p < buf.length) {
    const type = buf.subarray(p, p + 4).toString('latin1');
    const len = buf.readUInt32BE(p + 4);
    if (len < 8 || p + len > buf.length) throw new Error(`icns 块 ${type} 长度非法`);
    const payload = buf.subarray(p + 8, p + len);
    if (!payload.subarray(0, 8).equals(PNG_SIG)) throw new Error(`icns 块 ${type} 不是 PNG`);
    seen.push(type);
    p += len;
  }
  return seen;
}

function verifyIco(buf, expect) {
  if (buf.readUInt16LE(2) !== 1) throw new Error('ico 类型字段不对');
  const n = buf.readUInt16LE(4);
  if (n !== expect) throw new Error(`ico 帧数 ${n} ≠ ${expect}`);
  for (let i = 0; i < n; i += 1) {
    const off = 6 + i * 16;
    const len = buf.readUInt32LE(off + 8);
    const at = buf.readUInt32LE(off + 12);
    if (at + len > buf.length) throw new Error(`ico 第 ${i} 帧越界`);
    if (!buf.subarray(at, at + 8).equals(PNG_SIG)) throw new Error(`ico 第 ${i} 帧不是 PNG`);
  }
  return n;
}

/* ---------------------------------------------------------------- 主流程 */

renderAll();

const bySize = new Map();
for (const size of RENDER_SIZES) {
  const p = join(TMP, `icon-${size}.png`);
  if (!existsSync(p)) {
    console.error(`✗ 缺少 ${size}px 渲染结果`);
    process.exit(1);
  }
  bySize.set(size, readFileSync(p));
}
console.log(`· 渲染完成：${RENDER_SIZES.join(' / ')} px`);

mkdirSync(RES, { recursive: true });
mkdirSync(join(RES, 'icons'), { recursive: true });
mkdirSync(join(ROOT, 'web', 'icons'), { recursive: true });

// Windows：16/20/24/32/40/48/64/96/128/256（覆盖 100%/125%/150%/200%/250%/300% 缩放下的常见取值）
const ICO_SIZES = [16, 20, 24, 32, 40, 48, 64, 96, 128, 256];
const ico = packIco(ICO_SIZES.map((s) => ({ size: s, png: bySize.get(s) })));
writeFileSync(join(RES, 'icon.ico'), ico);
const icoCount = verifyIco(ico, ICO_SIZES.length);
console.log(`✓ icon.ico · ${icoCount} 帧 · ${(ico.length / 1024).toFixed(1)} KB`);

// macOS
const icns = packIcns(bySize);
writeFileSync(join(RES, 'icon.icns'), icns);
const icnsTypes = verifyIcns(icns);
console.log(`✓ icon.icns · ${icnsTypes.length} 块 (${icnsTypes.join(',')}) · ${(icns.length / 1024).toFixed(1)} KB`);

// Linux
writeFileSync(join(RES, 'icon.png'), bySize.get(512));
for (const s of [16, 32, 48, 64, 128, 256, 512]) {
  writeFileSync(join(RES, 'icons', `${s}x${s}.png`), bySize.get(s));
}
console.log('✓ icon.png (512) · icons/{16,32,48,64,128,256,512}.png');

// Web / 界面
copyFileSync(SRC_SVG, join(ROOT, 'web', 'icons', 'icon.svg'));
writeFileSync(join(ROOT, 'web', 'icons', 'icon-180.png'), bySize.get(180));
writeFileSync(join(ROOT, 'web', 'icons', 'icon-192.png'), bySize.get(192));
writeFileSync(join(ROOT, 'web', 'icons', 'icon-512.png'), bySize.get(512));
console.log('✓ web/icons/{icon.svg, icon-180.png, icon-192.png, icon-512.png}');

rmSync(TMP, { recursive: true, force: true });
console.log('\n全部图标已从 assets/icon.svg 重新生成。');
