#!/usr/bin/env node
// 桌面包产物校验：对齐 Web 版 verify-release 的思路，但检查桌面特有的东西。
//
// 检查项：
//   1. RELEASE-DESKTOP.json / SHA256SUMS-desktop-<ver>.txt 存在，版本与 package.json 一致
//   2. 清单里每个文件的哈希重新算一遍必须一致（防止打包后被误改）
//   3. asar 里不能有 node_modules / tests / tools / reports / archive（体积与攻击面）
//   4. locales 只保留 zh-CN / en-US
//   5. exe 的 ProductVersion 与版本号一致（PowerShell 读版本资源）
//   6. 明确记录「未签名」这一事实，避免被误判成漏签
import { createHash } from 'node:crypto';
import { readFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

const ROOT = resolve('.');
const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
const VERSION = pkg.version;
const OUT = join(ROOT, 'dist-desktop', `v${VERSION}`);

const problems = [];
const notes = [];
const ok = (m) => console.log(`ok   ${m}`);
const bad = (m) => { console.log(`FAIL ${m}`); problems.push(m); };

if (!existsSync(OUT)) {
  console.error(`✗ 找不到产物目录 ${OUT}，先跑 npm run desktop:build`);
  process.exit(2);
}

/* ---------- 1. 报告与清单 ---------- */

const reportPath = join(OUT, 'RELEASE-DESKTOP.json');
const sumsPath = join(OUT, `SHA256SUMS-desktop-${VERSION}.txt`);
if (!existsSync(reportPath)) bad('缺少 RELEASE-DESKTOP.json');
if (!existsSync(sumsPath)) bad('缺少 SHA256SUMS 清单');
if (problems.length) { console.error('✗ 产物不完整'); process.exit(1); }

const report = JSON.parse(readFileSync(reportPath, 'utf8'));
if (report.version !== VERSION) bad(`报告版本 ${report.version} ≠ package.json ${VERSION}`);
else ok(`版本一致 v${VERSION}（${report.commit}${report.dirty ? ' dirty' : ''}）`);

/* ---------- 2. 逐文件哈希 ---------- */

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');
let hashOk = 0;
for (const f of report.files) {
  const abs = join(OUT, f.path);
  if (!existsSync(abs)) { bad(`清单里的文件不存在：${f.path}`); continue; }
  const st = statSync(abs);
  if (st.size !== f.bytes) { bad(`${f.path} 字节数不符（${st.size} ≠ ${f.bytes}）`); continue; }
  const h = sha256(readFileSync(abs));
  if (h !== f.sha256) bad(`${f.path} 哈希不符`);
  else hashOk += 1;
}
if (hashOk === report.files.length) ok(`${hashOk} 个文件哈希全部匹配`);

/* ---------- 3. 校验和清单自身可验 ---------- */

const sums = readFileSync(sumsPath, 'utf8').trim().split(/\r?\n/).filter(Boolean);
let sumsOk = 0;
for (const line of sums) {
  const m = line.match(/^([0-9a-f]{64})\s\s(.+)$/);
  if (!m) { bad(`清单行格式不对：${line.slice(0, 70)}`); continue; }
  const [, want, rel] = m;
  const abs = join(OUT, rel);
  if (!existsSync(abs)) { bad(`清单指向的文件不存在：${rel}`); continue; }
  if (sha256(readFileSync(abs)) === want) sumsOk += 1;
  else bad(`清单哈希不符：${rel}`);
}
if (sumsOk === sums.length && sums.length === report.files.length) {
  ok(`SHA256SUMS-desktop-${VERSION}.txt 可验（${sums.length} 行，与报告一致）`);
}

/* ---------- 4. asar 内容白名单 ---------- */

const asarPath = join(OUT, 'win-unpacked', 'resources', 'app.asar');
if (!existsSync(asarPath)) {
  bad('缺少 win-unpacked/resources/app.asar');
} else {
  try {
    const asar = await import('@electron/asar');
    const entries = asar.listPackage(asarPath).map((p) => p.replace(/\\/g, '/').replace(/^\//, ''));
    const forbidden = ['node_modules', 'tests', 'tools', 'reports', 'archive', 'shots', 'dist-desktop'];
    const hit = entries.filter((p) => forbidden.some((f) => p === f || p.startsWith(`${f}/`)));
    if (hit.length) bad(`asar 里混进了不该发布的目录：${[...new Set(hit.map((p) => p.split(/[\\/]/)[0]))].join(', ')}`);
    else ok(`asar 内容干净（${entries.length} 项，无 node_modules/tests/tools/reports/archive）`);

    const must = ['web/index.html', 'web/app.mjs', 'web/vendor/sql-wasm.wasm', 'src/app-version.mjs',
      'desktop/main.mjs', 'desktop/protocol.mjs', 'desktop/preload.cjs', 'desktop/resources/icon.png',
      'web/icons/icon.svg', 'web/icons/icon-192.png', 'package.json'];
    const missing = must.filter((m) => !entries.includes(m));
    if (missing.length) bad(`asar 缺少关键文件：${missing.join(', ')}`);
    else ok('关键文件齐备（web/src/desktop/package.json）');
  } catch (e) {
    notes.push(`跳过 asar 内容检查（${e.message}）`);
  }
}

/* ---------- 5. 语言包瘦身 ---------- */

const localesDir = join(OUT, 'win-unpacked', 'locales');
if (existsSync(localesDir)) {
  const paks = readdirSync(localesDir).filter((f) => f.endsWith('.pak')).map((f) => f.replace('.pak', ''));
  const extra = paks.filter((p) => !['zh-CN', 'en-US'].includes(p));
  if (extra.length) bad(`locales 里多出 ${extra.length} 个语言包（应只留 zh-CN/en-US）`);
  else ok(`locales 已瘦身（${paks.join(', ')}）`);
}

/* ---------- 6. exe 版本资源 ---------- */

const exe = readdirSync(OUT).find((f) => /^麻薯账本-[\d.]+-x64\.exe$/.test(f));
if (exe && process.platform === 'win32') {
  const ps = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command',
    `(Get-Item -LiteralPath '${join(OUT, exe)}').VersionInfo.ProductVersion`], { encoding: 'utf8' });
  const got = (ps.stdout || '').trim();
  if (got === VERSION) ok(`exe ProductVersion = ${got}`);
  else if (got) bad(`exe ProductVersion = ${got}，期望 ${VERSION}`);
  else notes.push('读不到 exe 版本资源（PowerShell 不可用）');
}

/* ---------- 7. 图标一致性（四处必须同源） ---------- */

const ICON_SRC = join(ROOT, 'assets', 'icon.svg');
if (!existsSync(ICON_SRC)) bad('缺少图标矢量源 assets/icon.svg');
else ok('图标矢量源存在（assets/icon.svg）');

const icoPath = join(ROOT, 'desktop', 'resources', 'icon.ico');
if (!existsSync(icoPath)) {
  bad('缺少 desktop/resources/icon.ico（exe/安装包/任务栏图标来源）');
} else {
  const ico = readFileSync(icoPath);
  const frames = ico.readUInt16LE(4);
  const sizes = [];
  for (let i = 0; i < frames; i += 1) {
    const o = 6 + i * 16;
    sizes.push(ico[o] === 0 ? 256 : ico[o]);
  }
  const need = [16, 24, 32, 48, 256];
  const missing = need.filter((s) => !sizes.includes(s));
  if (missing.length) bad(`icon.ico 缺少必要尺寸：${missing.join(', ')}`);
  else ok(`icon.ico 含 ${frames} 帧（${sizes.join('/')}），覆盖 16~256`);
}

const icnsPath = join(ROOT, 'desktop', 'resources', 'icon.icns');
if (!existsSync(icnsPath)) bad('缺少 desktop/resources/icon.icns（macOS 图标）');
else {
  const b = readFileSync(icnsPath);
  if (b.subarray(0, 4).toString('latin1') !== 'icns') bad('icon.icns 魔数不对');
  else if (b.readUInt32BE(4) !== b.length) bad('icon.icns 长度字段与实际不符');
  else ok(`icon.icns 结构有效（${b.length} B）`);
}

const linuxIcons = join(ROOT, 'desktop', 'resources', 'icons');
const linuxPngs = existsSync(linuxIcons) ? readdirSync(linuxIcons).filter((f) => f.endsWith('.png')) : [];
if (linuxPngs.length < 5) bad(`Linux 图标阶梯不足（${linuxPngs.length} 个 png）`);
else ok(`Linux 图标阶梯 ${linuxPngs.length} 个尺寸`);

const webIcons = ['icon.svg', 'icon-180.png', 'icon-192.png', 'icon-512.png']
  .filter((f) => existsSync(join(ROOT, 'web', 'icons', f)));
if (webIcons.length < 4) bad(`web/icons 缺少文件（只有 ${webIcons.join(',')}）`);
else ok('web/icons 齐备（界面 favicon / apple-touch / PWA 预览）');

// exe 是否真的把 icon.ico 的每一帧塞进了 PE 资源：ICO 里的帧是完整 PNG，
// 直接在这三个可执行文件里按字节找，命中即证明「exe / 安装包 / 便携版」用的是同一套图标。
if (existsSync(icoPath)) {
  const ico = readFileSync(icoPath);
  const frames = [];
  for (let i = 0; i < ico.readUInt16LE(4); i += 1) {
    const o = 6 + i * 16;
    frames.push({ size: ico[o] === 0 ? 256 : ico[o], png: ico.subarray(ico.readUInt32LE(o + 12), ico.readUInt32LE(o + 12) + ico.readUInt32LE(o + 8)) });
  }
  const exes = readdirSync(OUT).filter((f) => f.toLowerCase().endsWith('.exe'));
  const unpackedExe = existsSync(join(OUT, 'win-unpacked'))
    ? readdirSync(join(OUT, 'win-unpacked')).filter((f) => f.toLowerCase().endsWith('.exe'))
    : [];
  let checked = 0;
  for (const name of [...exes, ...unpackedExe.map((f) => `win-unpacked/${f}`)]) {
    const buf = readFileSync(join(OUT, name));
    const hit = frames.filter((f) => buf.includes(f.png)).length;
    if (hit !== frames.length) bad(`${name} 内嵌图标帧不全（${hit}/${frames.length}）`);
    else { checked += 1; ok(`${name} 内嵌 ${hit} 帧图标（与 icon.ico 逐字节一致）`); }
  }
  if (!checked) bad('没找到可检查的可执行文件');
}

/* ---------- 8. 签名状态：如实记录 ---------- */

notes.push('未做代码签名（首版决定）：首次运行会有 SmartScreen 提示，需点「更多信息 → 仍要运行」');

/* ---------- 汇总 ---------- */

console.log('');
for (const n of notes) console.log(`· ${n}`);
const exes = report.artifacts.map((a) => `${a.path} ${(a.bytes / 1024 / 1024).toFixed(1)}MB`);
console.log(`· 产物：${exes.join(' · ')}`);

if (problems.length) {
  console.error(`\n✗ ${problems.length} 项不通过`);
  process.exit(1);
}
console.log(`\n✓ 桌面包校验通过 v${VERSION}`);
