#!/usr/bin/env node
// 发布构建：把「运行期真正需要的文件」打成可分发的 zip + 目录 + 校验清单。
//
// 这个项目是零构建的（原生 ESM，无打包器），所以"构建"不是编译，而是：
//   1) 只挑运行期文件；发布包里源码并入 web/src/，web/ 目录拖走即可独立运行（不再依赖同级 src/）
//   2) 逐文件 SHA-256，产出可复核的清单
//   3) 用自研 ZIP（store）打包，零第三方依赖
//
// 不做的事：不跑测试（CI 门禁负责）、不加密（备份格式 BLBK1 是另一条路径）。
import { readFileSync, writeFileSync, mkdirSync, readdirSync, statSync, rmSync, existsSync, copyFileSync } from 'node:fs';
import { join, dirname, relative, posix } from 'node:path';
import { createHash } from 'node:crypto';
import { execSync } from 'node:child_process';
import { zipStore } from '../src/zip/zip-store.mjs';

const ROOT = process.cwd();
const DIST = join(ROOT, 'dist');
const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
const VERSION = pkg.version;
// 包名与 npm 包名同源：v0.7.1 定名「麻薯账本」后不能再用 bookslite-personal，
// 否则产物名、校验清单、发布说明三处对不上（verify-release.py 也读同一来源）。
const NAME = pkg.name;
const PKG_DIR = join(DIST, `${NAME}-${VERSION}`);
const ZIP_PATH = join(DIST, `${NAME}-${VERSION}.zip`);

// 运行期目录 + 说明文档；顺序即打包顺序（清单可复现）
const INCLUDE_DIRS = ['web', 'src', 'docs', 'tests'];
const INCLUDE_FILES = ['README.md', 'CHANGELOG.md', 'LICENSE', 'package.json'];
const SKIP_NAMES = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini']);

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

function walk(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_NAMES.has(entry.name)) continue;
    const abs = join(dir, entry.name);
    if (entry.isDirectory()) walk(abs, out);
    else if (entry.isFile()) out.push(abs);
  }
  return out;
}

function collect() {
  const files = [];
  for (const d of INCLUDE_DIRS) {
    const abs = join(ROOT, d);
    if (!existsSync(abs)) continue;
    for (const f of walk(abs)) {
      // 发布产物自包含：源码放到 web/src/，web/index.html 不再依赖外部同级 src/。
      // 只改发布包内的路径，不碰工作区源码，开发时仍是 web/ 与 src/ 同级。
      const rel = relative(ROOT, f).split('\\').join('/');
      const outPath = d === 'src' ? `web/src/${rel.slice(4)}` : rel;
      files.push({ abs: f, outPath });
    }
  }
  for (const f of INCLUDE_FILES) {
    const abs = join(ROOT, f);
    if (!existsSync(abs)) throw new Error(`缺少必需文件：${f}`);
    files.push({ abs, outPath: f });
  }
  // 统一成 posix 相对路径并排序，保证多次构建清单一致
  return files
    .map(({ abs, outPath }) => ({ abs, path: outPath }))
    .sort((a, b) => (a.path < b.path ? -1 : 1));
}

function gitCommit() {
  try { return execSync('git rev-parse --short HEAD', { encoding: 'utf8' }).trim(); } catch { return 'unknown'; }
}
function gitDirty() {
  try {
    const lines = execSync('git status --porcelain --untracked-files=all', { encoding: 'utf8' })
      .split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    // 发布脚本自己的输出（清单 + 冒烟报告/截图）落在入库的 reports/ 下。
    // 它们是「构建产物」而不是源码：不排除的话，第二次构建会被第一次留下的
    // 未跟踪报告弄脏，--strict 就把自己拦下了（v0.4.0 首次发版时踩到）。
    // 已跟踪文件的改动、以及任何其它未跟踪源码，依然会让这里返回 true。
    const generated = /^\?\? reports\/(release-.*\.json|ui\/release-.*-smoke\.png)$/;
    return lines.some((l) => !generated.test(l));
  } catch { return true; }
}

/* ---------- 1. 清理并铺开目录 ---------- */
// 只清理「本次版本」的解包目录与 zip。原来用 rmSync(DIST) 清空整个 dist/，
// 发 0.4.0 时会把 0.3.0 的 zip / git bundle / release-notes 一起删掉，
// 而那些是已经交付过的可传输件，必须留档。
mkdirSync(DIST, { recursive: true });
if (existsSync(PKG_DIR)) rmSync(PKG_DIR, { recursive: true, force: true });
if (existsSync(ZIP_PATH)) rmSync(ZIP_PATH, { force: true });
mkdirSync(PKG_DIR, { recursive: true });

const entries = [];
const manifestFiles = [];
let totalBytes = 0;

for (const { abs, path } of collect()) {
  let data = readFileSync(abs);
  // web/ 根目录里的模块原来用 ../src/ 引用核心层；发布包里核心层已搬进 web/src/。
  if (path.startsWith('web/') && !path.startsWith('web/src/') && path.endsWith('.mjs')) {
    const text = data.toString('utf8');
    if (text.includes('../src/')) data = Buffer.from(text.split('../src/').join('./src/'), 'utf8');
  }
  const out = join(PKG_DIR, path.split('/').join('\\'));
  mkdirSync(dirname(out), { recursive: true });
  // 写入改写后的内容（不能 copyFileSync 原文件，否则包内文件与清单哈希不一致）
  writeFileSync(out, data);
  const hash = sha256(data);
  entries.push({ name: path, data: new Uint8Array(data) });
  manifestFiles.push({ path, bytes: data.length, sha256: hash });
  totalBytes += data.length;
}

/* ---------- 2. 包内自描述 ---------- */
const builtAt = new Date().toISOString();
const manifest = {
  name: NAME,
  version: VERSION,
  versionType: pkg.versionType ?? '',
  commit: gitCommit(),
  dirty: gitDirty(),
  builtAt,
  node: process.version,
  fileCount: manifestFiles.length,
  totalBytes,
  files: manifestFiles,
};
const manifestBytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`);
writeFileSync(join(PKG_DIR, 'RELEASE.json'), manifestBytes);
entries.push({ name: 'RELEASE.json', data: new Uint8Array(manifestBytes) });

/* ---------- 3. 打包 ---------- */
const zipBytes = zipStore(entries);
writeFileSync(ZIP_PATH, zipBytes);

/* ---------- 4. 校验清单 ---------- */
// v0.6.0 的坑：清单里写 <name>-<ver>/web/index.html，但 zip 内是平铺的 web/index.html，
// 用户 unzip 后 sha256sum -c 会 61 行全报 No such file。清单路径必须与 zip 内条目逐字一致。
const sums = [
  `${sha256(zipBytes)}  ${NAME}-${VERSION}.zip`,
  ...manifestFiles.map((f) => `${f.sha256}  ${f.path}`),
  `${sha256(manifestBytes)}  RELEASE.json`,
].join('\n') + '\n';
// SHA256SUMS.txt 保持「当前版本」语义（verify-release.py 与 CI 都读它），
// 同时另存一份带版本号的，免得下一版覆盖掉本版的校验和。
writeFileSync(join(DIST, 'SHA256SUMS.txt'), sums);
writeFileSync(join(DIST, `SHA256SUMS-${VERSION}.txt`), sums);

// 清单同时落一份到 reports/（reports 入库，dist 不入库），便于复核发布内容
mkdirSync(join(ROOT, 'reports'), { recursive: true });
writeFileSync(join(ROOT, 'reports', `release-${VERSION}.json`), `${JSON.stringify(manifest, null, 2)}\n`);

/* ---------- 5. 汇总 ---------- */
console.log(JSON.stringify({
  version: VERSION,
  versionType: pkg.versionType,
  commit: manifest.commit,
  dirty: manifest.dirty,
  files: manifestFiles.length,
  unpackedBytes: totalBytes,
  zipBytes: zipBytes.length,
  zip: posix.join('dist', `${NAME}-${VERSION}.zip`),
  unpackedDir: posix.join('dist', `${NAME}-${VERSION}`),
  manifest: posix.join('reports', `release-${VERSION}.json`),
}, null, 2));

if (manifest.dirty) {
  console.error('[warn] 工作区不干净（dirty=true）：正式发布应来自已提交的代码');
  if (process.argv.includes('--strict')) process.exit(2);
}
