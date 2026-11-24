import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createMochiServer } from '../server/index.mjs';

const env = { dataDir: '', publicDir: '', server: null, base: '' };

test.before(async () => {
  env.dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mochi-server-test-'));
  env.publicDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mochi-public-test-'));
  await fs.writeFile(path.join(env.publicDir, 'index.html'), '<!doctype html>ok</html>');
  env.server = createMochiServer({ dataDir: env.dataDir, publicDir: env.publicDir });
  await new Promise((r) => env.server.listen(0, '127.0.0.1', r));
  env.base = `http://127.0.0.1:${env.server.address().port}`;
});

test.after(async () => {
  if (env.server) { env.server.closeAllConnections?.(); env.server.close(); }
  if (env.dataDir) await fs.rm(env.dataDir, { recursive: true, force: true });
  if (env.publicDir) await fs.rm(env.publicDir, { recursive: true, force: true });
});

const req = async (p, { method = 'GET', body, cookie } = {}) => {
  const r = await fetch(env.base + p, {
    method,
    headers: { connection: 'close', ...(body ? { 'content-type': 'application/json' } : {}), ...(cookie ? { cookie } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await r.json().catch(() => ({}));
  return { status: r.status, data, cookie: r.headers.get('set-cookie')?.split(';')[0] || '' };
};

test('注册、登录、会话与退出', async () => {
  const reg = await req('/api/register', { method: 'POST', body: { email: 'a@example.com', password: 'StrongPass-2026' } });
  assert.equal(reg.status, 200);
  assert.ok(reg.cookie.startsWith('mochi_session='));
  const me = await req('/api/me', { cookie: reg.cookie });
  assert.equal(me.data.authenticated, true);
  assert.equal(me.data.email, 'a@example.com');
  const login = await req('/api/login', { method: 'POST', body: { email: 'a@example.com', password: 'StrongPass-2026' } });
  assert.equal(login.status, 200);
  const bad = await req('/api/login', { method: 'POST', body: { email: 'a@example.com', password: 'wrong' } });
  assert.equal(bad.status, 401);
  await req('/api/logout', { method: 'POST', cookie: reg.cookie });
  const me2 = await req('/api/me', { cookie: reg.cookie });
  assert.equal(me2.data.authenticated, false);
});

test('重复邮箱被拒绝，弱口令被拒绝', async () => {
  const dup = await req('/api/register', { method: 'POST', body: { email: 'a@example.com', password: 'AnotherPass-2026' } });
  assert.equal(dup.status, 409);
  assert.equal(dup.data.code, 'EMAIL_TAKEN');
  const weak = await req('/api/register', { method: 'POST', body: { email: 'b@example.com', password: '123' } });
  assert.equal(weak.status, 400);
});

test('账套与密文槽按用户隔离', async () => {
  const a = await req('/api/register', { method: 'POST', body: { email: 'iso-a@example.com', password: 'StrongPass-2026' } });
  const b = await req('/api/register', { method: 'POST', body: { email: 'iso-b@example.com', password: 'StrongPass-2026' } });
  const meta = { id: 'v_test123', name: '共享名', saltB64: 'c2FsdA==', verifierB64: 'dmVy', kdfIterations: 210000, createdAtUtc: '2026-01-01T00:00:00.000Z', format: 1 };
  assert.equal((await req('/api/vaults', { method: 'POST', body: meta, cookie: a.cookie })).status, 200);
  const bCreate = await req('/api/vaults', { method: 'POST', body: meta, cookie: b.cookie });
  assert.equal(bCreate.status, 409);
  const bList = await req('/api/vaults', { cookie: b.cookie });
  assert.equal(bList.data.vaults.length, 0);
  const bGet = await req('/api/vaults/v_test123', { cookie: b.cookie });
  assert.equal(bGet.status, 404);
  const put = await req('/api/vaults/v_test123/records', { method: 'PUT', cookie: a.cookie, body: { expectedVersion: 0, records: { 'v_test123:meta': { activeSlot: 'A' } } } });
  assert.equal(put.status, 200);
  const conflict = await req('/api/vaults/v_test123/records', { method: 'PUT', cookie: a.cookie, body: { expectedVersion: 0, records: {} } });
  assert.equal(conflict.status, 409);
  const get = await req('/api/vaults/v_test123/records', { cookie: a.cookie });
  assert.equal(get.data.version, 1);
  assert.deepEqual(get.data.records['v_test123:meta'], { activeSlot: 'A' });
});

test('静态文件与目录穿越防护', async () => {
  const page = await fetch(env.base + '/', { headers: { connection: 'close' } });
  assert.equal(page.status, 200);
  assert.match(await page.text(), /ok/);
  const traverse = await fetch(env.base + '/../server-data/db.json', { headers: { connection: 'close' } });
  assert.equal(traverse.status, 200); // 回落到 index.html，不泄露文件
  assert.match(await traverse.text(), /ok/);
});
