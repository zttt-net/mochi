// 自托管服务 API：同源 fetch，cookie 由浏览器管理；不打印口令/令牌。
const post = async (path, body) => {
  const r = await fetch(path, {
    method: 'POST', credentials: 'same-origin',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body || {}),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok || data.ok === false) throw Object.assign(new Error(data.code || `HTTP_${r.status}`), { code: data.code || `HTTP_${r.status}` });
  return data;
};
const send = async (method, path, body) => {
  const r = await fetch(path, {
    method, credentials: 'same-origin',
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok || data.ok === false) throw Object.assign(new Error(data.code || `HTTP_${r.status}`), { code: data.code || `HTTP_${r.status}` });
  return data;
};

export const serverApi = {
  me: () => send('GET', '/api/me'),
  register: (email, password) => post('/api/register', { email, password }),
  login: (email, password) => post('/api/login', { email, password }),
  logout: () => post('/api/logout'),
  listVaults: async () => (await send('GET', '/api/vaults')).vaults,
  createVault: (meta) => post('/api/vaults', meta),
  renameVault: (id, name) => send('PATCH', `/api/vaults/${encodeURIComponent(id)}`, { name }),
  deleteVault: (id) => send('DELETE', `/api/vaults/${encodeURIComponent(id)}`),
  getRecords: (id) => send('GET', `/api/vaults/${encodeURIComponent(id)}/records`),
  putRecords: (id, expectedVersion, records) => send('PUT', `/api/vaults/${encodeURIComponent(id)}/records`, { expectedVersion, records }),
};
