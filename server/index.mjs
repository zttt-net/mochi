#!/usr/bin/env node
// MOCHI 自托管服务：零依赖 Node HTTP 服务器。
// 只保存「用户身份 + 加密后的账套槽字节」，绝不接触明文账目或账本密钥。
// 用法：node server/index.mjs [port]，数据目录用 MOCHI_SERVER_DATA 指定。
import http from 'node:http';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const PORT = Number(process.argv[2] || process.env.PORT || 8080);
const DATA_DIR = process.env.MOCHI_SERVER_DATA || path.join(ROOT, 'server-data');
const PUBLIC_DIR = process.env.MOCHI_PUBLIC_DIR || path.join(HERE, 'public');
const SESSION_HOURS = 24;
const MAX_BODY = 20 * 1024 * 1024;

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.webmanifest': 'application/manifest+json',
  '.wasm': 'application/wasm', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.ico': 'image/x-icon', '.txt': 'text/plain; charset=utf-8', '.md': 'text/markdown; charset=utf-8',
  '.blbk': 'application/octet-stream', '.zip': 'application/zip',
};

const json = (res, status, obj, headers = {}) => {
  const body = Buffer.from(JSON.stringify(obj));
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': body.length,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...headers,
  });
  res.end(body);
};
const err = (res, status, code, message = code) => json(res, status, { ok: false, code, message });
const b64 = (u8) => Buffer.from(u8).toString('base64');
const unb64 = (s) => Buffer.from(String(s || ''), 'base64');
const hashEmail = (email) => crypto.createHash('sha256').update(email).digest('hex');
const randomId = () => crypto.randomBytes(16).toString('hex');
const timingSafe = (a, b) => {
  const x = Buffer.from(String(a)); const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};
const passHash = (password, salt) => crypto.scryptSync(password, salt, 64).toString('base64');
const safeName = (name) => String(name ?? '').trim().slice(0, 80);

async function readBody(req) {
  let size = 0; const chunks = [];
  for await (const c of req) {
    size += c.length;
    if (size > MAX_BODY) throw Object.assign(new Error('BODY_TOO_LARGE'), { code: 'BODY_TOO_LARGE' });
    chunks.push(c);
  }
  if (!size) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw Object.assign(new Error('BAD_JSON'), { code: 'BAD_JSON' }); }
}

class Store {
  constructor(dir) { this.file = path.join(dir, 'db.json'); this.lock = Promise.resolve(); }
  async load() {
    try { return JSON.parse(await fs.readFile(this.file, 'utf8')); }
    catch (e) { if (e.code === 'ENOENT') return { users: [], vaults: {}, records: {}, sessions: {} }; throw e; }
  }
  async mutate(fn) {
    const prev = this.lock;
    let release;
    this.lock = new Promise((r) => { release = r; });
    await prev;
    try {
      const db = await this.load();
      const result = await fn(db);
      await fs.mkdir(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp`;
      await fs.writeFile(tmp, JSON.stringify(db, null, 2));
      await fs.rename(tmp, this.file);
      return result;
    } finally { release(); }
  }
}

async function serveStatic(req, res, url, publicDir, publicRoot) {
  let rel = decodeURIComponent(url.pathname);
  if (rel === '/' || rel.endsWith('/')) rel += 'index.html';
  const abs = path.resolve(publicDir, `.${rel}`);
  if (!abs.startsWith(publicRoot + path.sep)) { err(res, 403, 'FORBIDDEN'); return; }
  try {
    const st = await fs.stat(abs);
    if (!st.isFile()) throw Object.assign(new Error('NOT_FOUND'), { code: 'ENOENT' });
    const data = await fs.readFile(abs);
    res.writeHead(200, {
      'content-type': MIME[path.extname(abs).toLowerCase()] || 'application/octet-stream',
      'content-length': data.length,
      'x-content-type-options': 'nosniff',
    });
    res.end(req.method === 'HEAD' ? undefined : data);
  } catch (e) {
    // SPA/PWA 回落到入口；API 不回落。
    if (e.code === 'ENOENT' && !rel.startsWith('/api/')) {
      try {
        const data = await fs.readFile(path.join(publicRoot, 'index.html'));
        res.writeHead(200, { 'content-type': MIME['.html'], 'content-length': data.length });
        res.end(data);
      } catch { err(res, 404, 'NOT_FOUND'); }
      return;
    }
    err(res, 404, 'NOT_FOUND');
  }
}

export function createMochiServer({ dataDir = DATA_DIR, publicDir = PUBLIC_DIR } = {}) {
  const store = new Store(dataDir);
  const publicRoot = path.resolve(publicDir);

  return http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    if (!url.pathname.startsWith('/api/')) return serveStatic(req, res, url, publicDir, publicRoot);
    try {
      const body = ['POST', 'PUT', 'PATCH'].includes(req.method) ? await readBody(req) : {};
      const cookie = req.headers.cookie || '';
      const token = /(?:^|;\s*)mochi_session=([^;]+)/.exec(cookie)?.[1] || '';
      const email = String(body.email || '').trim().toLowerCase();
      const password = String(body.password || '');
      const emailHash = hashEmail(email);

      if (url.pathname === '/api/register' && req.method === 'POST') {
        if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return err(res, 400, 'BAD_EMAIL');
        if (password.length < 10) return err(res, 400, 'PASSWORD_TOO_SHORT');
        const userId = await store.mutate((db) => {
          if (db.users.some((u) => u.emailHash === emailHash)) throw Object.assign(new Error('EMAIL_TAKEN'), { code: 'EMAIL_TAKEN' });
          const salt = crypto.randomBytes(16).toString('base64');
          const user = { id: randomId(), email, emailHash, salt, passHash: passHash(password, salt), createdAtUtc: new Date().toISOString() };
          db.users.push(user);
          return user.id;
        });
        const session = randomId();
        await store.mutate((db) => { db.sessions[session] = { userId, expiresAtUtc: new Date(Date.now() + SESSION_HOURS * 3600000).toISOString() }; });
        return json(res, 200, { ok: true, userId, email }, {
          'set-cookie': `mochi_session=${session}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${SESSION_HOURS * 3600}`,
        });
      }

      if (url.pathname === '/api/login' && req.method === 'POST') {
        const found = await store.mutate((db) => {
          const u = db.users.find((x) => x.emailHash === emailHash);
          if (!u) throw Object.assign(new Error('BAD_CREDENTIALS'), { code: 'BAD_CREDENTIALS' });
          if (!timingSafe(u.passHash, passHash(password, u.salt))) throw Object.assign(new Error('BAD_CREDENTIALS'), { code: 'BAD_CREDENTIALS' });
          return { id: u.id, email: u.email };
        });
        const session = randomId();
        await store.mutate((db) => { db.sessions[session] = { userId: found.id, expiresAtUtc: new Date(Date.now() + SESSION_HOURS * 3600000).toISOString() }; });
        return json(res, 200, { ok: true, ...found }, {
          'set-cookie': `mochi_session=${session}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${SESSION_HOURS * 3600}`,
        });
      }

      let userId = '';
      if (token) {
        userId = await store.mutate((db) => {
          const s = db.sessions[token];
          if (!s || new Date(s.expiresAtUtc).getTime() < Date.now()) return '';
          return s.userId;
        });
      }
      const authed = () => { if (!userId) throw Object.assign(new Error('UNAUTHORIZED'), { code: 'UNAUTHORIZED' }); };
      const ownVault = (db, id) => {
        const v = db.vaults[id];
        if (!v || v.ownerId !== userId) throw Object.assign(new Error('NOT_FOUND'), { code: 'NOT_FOUND' });
        return v;
      };

      if (url.pathname === '/api/logout' && req.method === 'POST') {
        if (token) await store.mutate((db) => { delete db.sessions[token]; });
        return json(res, 200, { ok: true }, { 'set-cookie': 'mochi_session=; Path=/; HttpOnly; Max-Age=0' });
      }
      if (url.pathname === '/api/me') {
        const me = userId ? await store.mutate((db) => {
          const u = db.users.find((x) => x.id === userId);
          return { ok: true, authenticated: true, userId, email: u?.email || '' };
        }) : { ok: true, authenticated: false, userId: '', email: '' };
        return json(res, 200, me);
      }

      authed();
      if (url.pathname === '/api/vaults' && req.method === 'GET') {
        return json(res, 200, { ok: true, vaults: await store.mutate((db) => Object.values(db.vaults).filter((v) => v.ownerId === userId)) });
      }
      if (url.pathname === '/api/vaults' && req.method === 'POST') {
        const v = await store.mutate((db) => {
          const id = String(body.id || '');
          if (!/^v_[A-Za-z0-9_-]+$/.test(id)) throw Object.assign(new Error('BAD_VAULT_ID'), { code: 'BAD_VAULT_ID' });
          if (db.vaults[id] && db.vaults[id].ownerId !== userId) throw Object.assign(new Error('VAULT_ID_TAKEN'), { code: 'VAULT_ID_TAKEN' });
          const isNew = !db.vaults[id];
          const own = Object.values(db.vaults).filter((x) => x.ownerId === userId && x.id !== id);
          if (own.some((x) => x.name.toLowerCase() === safeName(body.name).toLowerCase())) throw Object.assign(new Error('VAULT_NAME_TAKEN'), { code: 'VAULT_NAME_TAKEN' });
          const rec = {
            id, ownerId: userId, name: safeName(body.name),
            saltB64: String(body.saltB64 || ''), verifierB64: String(body.verifierB64 || ''),
            kdfIterations: Number(body.kdfIterations || 210000), createdAtUtc: String(body.createdAtUtc || db.vaults[id]?.createdAtUtc || new Date().toISOString()),
            format: Number(body.format || 1), updatedAtUtc: new Date().toISOString(),
          };
          db.vaults[id] = rec;
          // 同账号同名 id 视为「更新元数据」：保留已有密文槽与版本，不能重置为空。
          if (isNew) db.records[id] = { version: 0, records: {}, updatedAtUtc: rec.updatedAtUtc };
          return rec;
        });
        return json(res, 200, { ok: true, vault: v });
      }

      const m = /^\/api\/vaults\/([^/]+)(?:\/(records))?$/.exec(url.pathname);
      if (!m) return err(res, 404, 'NOT_FOUND');
      const vaultId = m[1];
      if (req.method === 'GET' && !m[2]) {
        const v = await store.mutate((db) => ownVault(db, vaultId));
        return json(res, 200, { ok: true, vault: v });
      }
      if (req.method === 'PATCH' && !m[2]) {
        const v = await store.mutate((db) => {
          const x = ownVault(db, vaultId);
          x.name = safeName(body.name); x.updatedAtUtc = new Date().toISOString(); return x;
        });
        return json(res, 200, { ok: true, vault: v });
      }
      if (req.method === 'DELETE' && !m[2]) {
        await store.mutate((db) => { ownVault(db, vaultId); delete db.vaults[vaultId]; delete db.records[vaultId]; });
        return json(res, 200, { ok: true });
      }
      if (m[2] && req.method === 'GET') {
        const rec = await store.mutate((db) => { ownVault(db, vaultId); return db.records[vaultId] || { version: 0, records: {} }; });
        return json(res, 200, { ok: true, ...rec });
      }
      if (m[2] && req.method === 'PUT') {
        const expected = Number(body.expectedVersion || 0);
        const result = await store.mutate((db) => {
          ownVault(db, vaultId);
          const cur = db.records[vaultId] || { version: 0, records: {} };
          if (cur.version !== expected) throw Object.assign(new Error('VERSION_CONFLICT'), { code: 'VERSION_CONFLICT' });
          const next = { version: cur.version + 1, records: body.records || {}, updatedAtUtc: new Date().toISOString() };
          db.records[vaultId] = next;
          return next;
        });
        return json(res, 200, { ok: true, ...result });
      }
      return err(res, 405, 'METHOD_NOT_ALLOWED');
    } catch (e) {
      const status = e.code === 'UNAUTHORIZED' || e.code === 'BAD_CREDENTIALS' ? 401
        : e.code === 'VERSION_CONFLICT' || e.code === 'EMAIL_TAKEN' || e.code === 'VAULT_ID_TAKEN' || e.code === 'VAULT_NAME_TAKEN' ? 409
          : e.code === 'BAD_EMAIL' || e.code === 'PASSWORD_TOO_SHORT' || e.code === 'BAD_JSON' || e.code === 'BODY_TOO_LARGE' ? 400
            : e.code === 'NOT_FOUND' ? 404 : 500;
      if (status === 500) console.error('[server]', e.message);
      return err(res, status, e.code || 'SERVER_ERROR');
    }
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  await fs.mkdir(DATA_DIR, { recursive: true });
  createMochiServer().listen(PORT, () => console.log(`MOCHI server listening on http://localhost:${PORT} · data=${DATA_DIR}`));
}
