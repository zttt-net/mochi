#!/usr/bin/env node
// 把 package.json 的版本号生成成前端可直接 import 的常量。
// 为什么要生成：版本号以前在 package.json（0.1.0）和界面文案（0.2.0）里各写一份，
// 发版时必然漂移。与 schema-sql 同样处理——单一来源 + CI 防漂移。
//
//   node tools/gen-version.mjs           生成
//   node tools/gen-version.mjs --check   只校验是否与 package.json 一致（CI 用）
import { readFileSync, writeFileSync } from 'node:fs';

const PKG = 'package.json';
const OUT = 'src/app-version.mjs';

const pkg = JSON.parse(readFileSync(PKG, 'utf8'));
if (!/^\d+\.\d+\.\d+([-+][0-9A-Za-z.-]+)?$/.test(pkg.version)) {
  console.error(`[version] package.json 的 version 不是合法 semver: ${pkg.version}`);
  process.exit(1);
}

const body = `// 自动生成，请勿手改。来源：package.json 的 version。
// 重新生成：node tools/gen-version.mjs
export const APP_VERSION = '${pkg.version}';
export const APP_VERSION_TYPE = '${pkg.versionType ?? ''}';
`;

const check = process.argv.includes('--check');
if (check) {
  let cur = '';
  try { cur = readFileSync(OUT, 'utf8'); } catch { cur = ''; }
  if (cur !== body) {
    console.error(`[version] ${OUT} 与 package.json 不一致，请运行 node tools/gen-version.mjs`);
    process.exit(1);
  }
  console.log(`[version] OK (${pkg.version})`);
  process.exit(0);
}

writeFileSync(OUT, body);
console.log(`[version] 已生成 ${OUT}（${pkg.version}）`);
