#!/usr/bin/env node
// 桌面版打包：生成 build-info.json → 调 electron-builder → 出校验和与构建报告。
//
// 产物（dist-desktop/）：
//   麻薯账本-Setup-<ver>-x64.exe  NSIS 安装包（按用户安装，不请求 UAC）
//   麻薯账本-<ver>-x64.exe        便携版（单文件，免安装）
//   win-unpacked/                 解包目录（冒烟与排障用）
//   SHA256SUMS-desktop-<ver>.txt  逐文件校验和（在 dist-desktop 里直接 sha256sum -c 可验）
//   RELEASE-DESKTOP.json          版本 / commit / dirty / 文件数 / 各产物哈希
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, existsSync, readdirSync, statSync, mkdirSync, copyFileSync, rmSync } from 'node:fs';
import { join, resolve, relative, sep } from 'node:path';
import { spawnSync } from 'node:child_process';

const ROOT = resolve('.');
const CONFIG = join(ROOT, 'desktop', 'electron-builder.yml');

const fail = (m) => { console.error(`✗ ${m}`); process.exit(1); };
const sh = (cmd, args) => spawnSync(cmd, args, { cwd: ROOT, encoding: 'utf8', shell: process.platform === 'win32' });

/* ---------- 1. 版本一致性 ---------- */

const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
const verFile = readFileSync(join(ROOT, 'src', 'app-version.mjs'), 'utf8');
const verMatch = verFile.match(/APP_VERSION\s*=\s*'([^']+)'/);
if (!verMatch) fail('src/app-version.mjs 里没有 APP_VERSION');
if (verMatch[1] !== pkg.version) {
  fail(`版本漂移：package.json=${pkg.version} / app-version.mjs=${verMatch[1]}，先跑 npm run gen:version`);
}
const VERSION = pkg.version;

// 每次构建进独立的版本目录：上一版的残留文件不会混进本版校验和。
// DESKTOP_OUT 可改输出位置（CI / 临时构建用）。
const OUT_REL = process.env.DESKTOP_OUT || `dist-desktop/v${VERSION}`;
const OUT = join(ROOT, OUT_REL);

// 先清空本版产物目录。Windows 上如果应用还在跑（或刚跑完、asar 仍被映射），
// 删不掉 app.asar 就会停在 EBUSY —— 与其让 electron-builder 在深层报错，不如在这里说清楚。
if (existsSync(OUT)) {
  try {
    rmSync(OUT, { recursive: true, force: true });
  } catch (e) {
    fail(`清不掉 ${OUT_REL}（${e.code || e.message}）：先关掉正在运行的麻薯账本，再重试`);
  }
}

/* ---------- 2. 构建元数据 ---------- */

const gitHead = sh('git', ['rev-parse', '--short', 'HEAD']);
if (gitHead.status !== 0) fail('取不到 git commit（这个仓库应当有 git 历史）');
const commit = (gitHead.stdout || '').trim();
const status = sh('git', ['status', '--porcelain']);
const dirty = (status.stdout || '').trim().length > 0;

let sqljs = '1.16.0';
try { sqljs = JSON.parse(readFileSync(join(ROOT, 'node_modules', 'sql.js', 'package.json'), 'utf8')).version; }
catch { /* 没装依赖时用声明版本 */ }

const buildInfo = { version: VERSION, commit, dirty, sqljs, builtAt: new Date().toISOString() };
writeFileSync(join(ROOT, 'build-info.json'), `${JSON.stringify(buildInfo, null, 2)}\n`);
console.log(`· build-info：v${VERSION} · ${commit}${dirty ? ' (dirty)' : ''} · sql.js ${sqljs}`);

/* ---------- 3. 调 electron-builder ---------- */

// 直接跑 cli.js 的 JS 入口：项目路径里有空格（"POEM H"），走 .cmd + shell 会被拆词
const builderCli = join(ROOT, 'node_modules', 'electron-builder', 'cli.js');
if (!existsSync(builderCli)) fail('没装 electron-builder，先跑 npm install');

console.log('· 开始打包（首次会下载 NSIS 等打包资源，需要联网；产物本身零联网）…');
// 清掉 NODE_OPTIONS：某些环境会注入 --require 钩子（例如把 fs.rm 改成走回收站），
// electron-builder 内部要递归删 appOutDir，被钩子拦下会直接失败。
const childEnv = { ...process.env };
delete childEnv.NODE_OPTIONS;
delete childEnv.ELECTRON_RUN_AS_NODE;
const r = spawnSync(process.execPath, [
  builderCli,
  '--config', CONFIG,
  '--config.directories.output', OUT_REL,
  '--win', 'nsis', 'portable',
], {
  cwd: ROOT, stdio: 'inherit', env: childEnv,
});
if (r.status !== 0) fail(`electron-builder 退出码 ${r.status}`);

/* ---------- 4. 校验和与构建报告 ---------- */

function walk(dir, acc = []) {
  for (const name of readdirSync(dir)) {
    const abs = join(dir, name);
    const st = statSync(abs);
    if (st.isDirectory()) walk(abs, acc);
    else acc.push({ abs, bytes: st.size });
  }
  return acc;
}
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

// 只对「分发物」出哈希：两个 exe + 解包目录。updater 的 .blockmap 之类不进清单。
const topLevel = readdirSync(OUT)
  .filter((n) => /\.exe$/i.test(n) && !/uninstaller/i.test(n))
  .sort();

const files = [];
for (const name of topLevel) {
  const abs = join(OUT, name);
  files.push({ path: name, bytes: statSync(abs).size, sha256: sha256(readFileSync(abs)) });
}
const unpacked = join(OUT, 'win-unpacked');
if (existsSync(unpacked)) {
  for (const f of walk(unpacked).sort((a, b) => a.abs.localeCompare(b.abs))) {
    files.push({
      path: relative(OUT, f.abs).split(sep).join('/'),
      bytes: f.bytes,
      sha256: sha256(readFileSync(f.abs)),
    });
  }
}

if (files.length === 0) fail('dist-desktop 里没有 .exe，打包可能被静默跳过');

const sumsName = `SHA256SUMS-desktop-${VERSION}.txt`;
writeFileSync(join(OUT, sumsName), files.map((f) => `${f.sha256}  ${f.path}`).join('\n') + '\n');

// 发布说明一起放进产物目录，分发时不用再拼
const notes = join(ROOT, 'release-notes-' + VERSION + '.md');
if (existsSync(notes)) copyFileSync(notes, join(OUT, `release-notes-${VERSION}.md`));

const exes = files.filter((f) => f.path.endsWith('.exe') && !f.path.includes('/'));
const report = {
  ...buildInfo,
  name: pkg.name,
  electron: JSON.parse(readFileSync(join(ROOT, 'node_modules', 'electron', 'package.json'), 'utf8')).version,
  artifacts: exes,
  fileCount: files.length,
  totalBytes: files.reduce((s, f) => s + f.bytes, 0),
  sumsFile: sumsName,
  files,
};
writeFileSync(join(OUT, 'RELEASE-DESKTOP.json'), `${JSON.stringify(report, null, 2)}\n`);

/* ---------- 5. 汇总 ---------- */

const mb = (n) => `${(n / 1024 / 1024).toFixed(1)} MB`;
console.log('\n· 产物：');
for (const a of exes) console.log(`  ${a.path}  ${mb(a.bytes)}  ${a.sha256.slice(0, 16)}…`);
console.log(`  win-unpacked/  ${files.length - exes.length} 个文件`);
console.log(`  ${sumsName} · RELEASE-DESKTOP.json`);
console.log(`\n✓ 打包完成 v${VERSION}（${commit}${dirty ? ' dirty' : ''}）`);
