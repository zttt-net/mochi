#!/usr/bin/env node
// 生成自托管服务器部署包：Node 服务 + 静态 Web + 运行说明。
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { zipStore } from '../src/zip/zip-store.mjs';

const ROOT = process.cwd();
const pkg = JSON.parse(await fs.readFile(path.join(ROOT, 'package.json'), 'utf8'));
const VERSION = pkg.version;
const OUT = path.join(ROOT, 'dist-server');
const DIR = path.join(OUT, `mochi-server-${VERSION}`);
const ZIP = path.join(OUT, `mochi-server-${VERSION}.zip`);
const WEB_SRC = path.join(ROOT, 'dist', `mochi-ledger-${VERSION}`, 'web');

await fs.rm(DIR, { recursive: true, force: true });
await fs.rm(ZIP, { force: true });
await fs.mkdir(DIR, { recursive: true });
await fs.mkdir(path.join(DIR, 'public'), { recursive: true });

const copy = async (from, to) => fs.copyFile(from, to);
await copy(path.join(ROOT, 'server', 'index.mjs'), path.join(DIR, 'server.mjs'));
await copy(path.join(ROOT, 'server', 'README.md'), path.join(DIR, 'README.md'));

async function walk(dir, base = dir, out = []) {
  for (const e of await fs.readdir(dir, { withFileTypes: true })) {
    const abs = path.join(dir, e.name);
    if (e.isDirectory()) await walk(abs, base, out);
    else out.push(abs);
  }
  return out;
}
for (const abs of await walk(WEB_SRC)) {
  const rel = path.relative(WEB_SRC, abs);
  const dest = path.join(DIR, 'public', rel);
  await fs.mkdir(path.dirname(dest), { recursive: true });
  await copy(abs, dest);
}

const start = `#!/usr/bin/env bash
cd "$(dirname "$0")"
export PORT=\${PORT:-8080}
export MOCHI_SERVER_DATA="\${MOCHI_SERVER_DATA:-./server-data}"
exec node server.mjs
`;
await fs.writeFile(path.join(DIR, 'start.sh'), start, { mode: 0o755 });
await fs.writeFile(path.join(DIR, 'start.bat'), '@echo off\r\ncd /d "%~dp0"\r\nif "%PORT%"=="" set PORT=8080\r\nnode server.mjs\r\npause\r\n');

const entries = [];
for (const abs of await walk(DIR)) {
  const rel = path.relative(DIR, abs).split(path.sep).join('/');
  entries.push({ name: rel, data: new Uint8Array(await fs.readFile(abs)) });
}
const zipBytes = zipStore(entries);
await fs.writeFile(ZIP, zipBytes);
console.log(JSON.stringify({
  version: VERSION,
  dir: path.relative(ROOT, DIR).split(path.sep).join('/'),
  zip: path.relative(ROOT, ZIP).split(path.sep).join('/'),
  sha256: createHash('sha256').update(zipBytes).digest('hex'),
  files: entries.length,
}, null, 2));
