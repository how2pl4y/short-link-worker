import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { test } from 'node:test';

// Match Wrangler's Text rule for the browser component when loading the Worker in Node.
registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith('/1017k-ui.js')) {
      return { format: 'module', source: `export default ${JSON.stringify(readFileSync(new URL(url), 'utf8'))}`, shortCircuit: true };
    }
    return nextLoad(url, context);
  }
});
const { default: worker } = await import('../src/worker.js');

const origin = 'https://share.example.test';
const session = 'A'.repeat(43);
const allPermissions = ['links.create.basic', 'links.read', 'links.create', 'links.update', 'links.delete'];
const policy = { url: 'https://example.com/', expireDays: 7, maxVisits: 100 };

function fixture(role, permissions = [], error = null) {
  const records = new Map();
  const state = { role, permissions, error };
  const env = {
    APP_ID: 'short-link', APP_ORIGIN: origin, AUTH_ORIGIN: 'https://key.example.test',
    APP_SECRET: 'B'.repeat(43), TX_SECRET: 'C'.repeat(43),
    AUTH: {
      async verifySession() {
        if (state.error) return { ok: false, error: { code: state.error, message: 'test' } };
        return { ok: true, data: { user: {
          id: 'test-id', username: 'test', displayName: 'Test', avatar: null,
          appId: 'short-link', role: state.role, permissions: state.permissions,
          sessionExpiresAt: Math.floor(Date.now() / 1000) + 3600
        } } };
      },
      async revokeAppSession() {
        state.error = 'unauthenticated';
        return { ok: true, data: { signedOut: true } };
      }
    },
    LINKS: {
      async get(key, type) {
        const value = records.get(key) ?? null;
        return value && type === 'json' ? JSON.parse(value) : value;
      },
      async put(key, value) { records.set(key, value); },
      async delete(key) { records.delete(key); },
      async list({ prefix }) {
        return { keys: [...records.keys()].filter(key => key.startsWith(prefix)).map(name => ({ name })), list_complete: true };
      }
    }
  };
  const request = (path, { method = 'GET', body, csrf, authenticated = role !== null, requestOrigin = origin, navigate = false } = {}) => {
    const headers = new Headers();
    if (authenticated) headers.set('cookie', `__Host-1017s=${session}`);
    if (navigate) headers.set('sec-fetch-mode', 'navigate');
    if (method === 'POST') headers.set('origin', requestOrigin);
    if (body) headers.set('content-type', 'application/json');
    if (csrf) headers.set('x-csrf-token', csrf);
    return worker.fetch(new Request(origin + path, { method, headers, body: body && JSON.stringify(body) }), env);
  };
  const csrf = async () => (await (await request('/auth/csrf')).json()).data.csrfToken;
  return { request, csrf, records, state };
}

const adminRoutes = [
  ['/admin', 'GET'], ['/admin/api/list', 'GET'], ['/admin/api/link?code=abc', 'GET'],
  ['/admin/api/create', 'POST'], ['/admin/api/update', 'POST'], ['/admin/api/delete', 'POST']
];

for (const [role, permissions, status] of [
  [null, [], 401], ['guest', allPermissions, 403], ['unknown', allPermissions, 403],
  ['member', allPermissions, 403], ['__proto__', allPermissions, 403]
]) {
  test(`${role ?? 'anonymous'} gets public access but no protected access`, async () => {
    const { request, records } = fixture(role, permissions);
    assert.equal((await request('/')).status, 200);
    assert.equal((await request('/signed-out')).status, 200);
    records.set('link:abc', JSON.stringify({ url: 'https://example.com/', visits: 0, maxVisits: 2 }));
    assert.equal((await request('/abc')).status, 302);
    for (const path of ['/api/create-ticket', '/api/create']) {
      assert.equal((await request(path, { method: 'POST', body: policy })).status, status);
    }
    for (const [path, method] of adminRoutes) {
      assert.equal((await request(path, { method })).status, status);
    }
  });
}

for (const role of ['user', 'admin']) {
  test(`${role} can create with an empty detailed permission array`, async () => {
    const { request, csrf, records } = fixture(role);
    const token = await csrf();
    assert.match(await (await request('/')).text(), /id="form"/);
    const post = (path, body, extra = {}) => request(path, { method: 'POST', body, csrf: token, ...extra });
    assert.equal((await post('/api/create-ticket', { ...policy, expireDays: 8 })).status, 400);
    assert.equal((await post('/api/create-ticket', { ...policy, maxVisits: 101 })).status, 400);
    assert.equal((await post('/api/create-ticket', policy, { csrf: undefined })).status, 403);
    assert.equal((await post('/api/create-ticket', policy, { requestOrigin: 'https://evil.test' })).status, 403);
    const issue = await post('/api/create-ticket', policy);
    assert.equal(issue.status, 200);
    const { ticket } = await issue.json();
    const create = await post('/api/create', { url: policy.url, ticket });
    assert.equal(create.status, 200);
    const { code } = await create.json();
    assert.equal(JSON.parse(records.get('link:' + code)).maxVisits, 100);
    assert.equal((await request('/' + code, { authenticated: false })).status, 302);
    if (role === 'user') {
      for (const [path, method] of adminRoutes) {
        assert.equal((await request(path, { method, csrf: token })).status, 403);
      }
    }
  });
}

test('admin group grants complete management with empty detailed permissions', async () => {
  const { request, csrf } = fixture('admin');
  const token = await csrf();
  const page = await request('/admin');
  assert.equal(page.status, 200);
  const html = await page.text();
  const data = JSON.parse(html.match(/<script type="application\/json" id="initial">(.*?)<\/script>/s)[1]);
  assert.deepEqual(data.permissions, allPermissions);
  const post = (path, body, extra = {}) => request('/admin/api/' + path, { method: 'POST', body, csrf: token, ...extra });
  const body = { url: policy.url, code: 'test', expireDays: 0, maxVisits: 0 };
  assert.equal((await post('create', body, { csrf: undefined })).status, 403);
  assert.equal((await post('create', body)).status, 200);
  assert.equal((await request('/admin/api/link?code=test')).status, 200);
  assert.equal((await request('/admin/api/list')).status, 200);
  assert.equal((await post('update', { ...body, maxVisits: 3 })).status, 200);
  assert.equal((await post('delete', { code: 'test' })).status, 200);
  assert.equal((await request('/test')).status, 404);
});

test('detailed permissions cannot elevate the user group', async () => {
  const { request, csrf } = fixture('user', allPermissions);
  const token = await csrf();
  for (const [path, method] of adminRoutes) {
    assert.equal((await request(path, { method, csrf: token })).status, 403);
  }
});

test('group changes, revocation, expiry, sign-out and authentication failures take effect', async () => {
  const { request, csrf, state } = fixture('admin');
  assert.equal((await request('/admin/api/list')).status, 200);
  state.role = 'user';
  assert.equal((await request('/admin/api/list')).status, 403);
  state.error = 'forbidden';
  assert.equal((await request('/')).status, 200);
  assert.equal((await request('/admin/api/list')).status, 403);
  state.error = 'unauthenticated';
  assert.equal((await request('/admin/api/list')).status, 401);
  state.error = 'unavailable';
  assert.equal((await request('/')).status, 503);
  assert.equal((await request('/admin/api/list')).status, 503);
  state.error = null;
  assert.equal((await request('/auth/logout', { method: 'POST', csrf: await csrf() })).status, 200);
  assert.equal((await request('/api/create-ticket', { method: 'POST', body: policy })).status, 401);
  const redirect = await request('/admin?tab=all', { authenticated: false, navigate: true });
  assert.equal(redirect.status, 303);
  assert.equal(new URL(redirect.headers.get('location')).pathname, '/authorize');
});
