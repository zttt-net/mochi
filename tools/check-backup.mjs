#!/usr/bin/env node
// 备份门禁 CLI：发布/迁移前检查最近一次备份是否合规。
// 用法：
//   node tools/check-backup.mjs            # 开发态：缺失仅告警，退出 0
//   node tools/check-backup.mjs --strict   # CI/发布：缺失或不合法即退出 1
import { readFileSync, existsSync } from 'node:fs';
import { assertBackupGate } from '../src/db/backup-gate.mjs';

const strict = process.argv.includes('--strict');
const file = 'data/backup/last-backup.json';

if (!existsSync(file)) {
  const msg = `[backup-gate] 未找到 ${file}`;
  if (strict) {
    console.error(`${msg} —— strict 模式阻断`);
    process.exit(1);
  }
  console.warn(`${msg}（开发模式放行；发布前必须存在）`);
  process.exit(0);
}

try {
  const rec = JSON.parse(readFileSync(file, 'utf8'));
  assertBackupGate(rec);
  console.log(`[backup-gate] OK  ${rec.path}  sha256=${rec.sha256.slice(0, 12)}…  schema=v${rec.schemaVersion}`);
} catch (e) {
  console.error(`[backup-gate] BLOCKED  ${e.message}`);
  if (Array.isArray(e.problems)) console.error(`  problems: ${e.problems.join(', ')}`);
  process.exit(1);
}
