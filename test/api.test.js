'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'harpoon-store-test-'));
process.env.HARPOON_DATA_DIR = dataDir;
process.env.PORT = '0';
process.env.AUTH_LIMIT_MAX = '100';

const { app, db } = require('../server');

function dbRun(sql, ...p) {
  return new Promise((res, rej) => db.run(sql, p, function (e) { e ? rej(e) : res(this); }));
}
function dbGet(sql, ...p) {
  return new Promise((res, rej) => db.get(sql, p, (e, r) => e ? rej(e) : res(r))); 
}
function hash(pw, salt) { return crypto.scryptSync(pw, salt, 32).toString('hex'); }

let baseUrl;
let server;
let cookie = '';

function setCookieFrom(response) {
  const values = typeof response.headers.getSetCookie === 'function'
    ? response.headers.getSetCookie()
    : (response.headers.raw ? response.headers.raw()['set-cookie'] : []);
  for (const v of (values || [])) {
    const part = String(v).split(';')[0];
    if (part.startsWith('connect.sid=')) cookie = part;
  }
}

async function api(pathname, options = {}) {
  const headers = Object.assign({ 'Accept': 'application/json' }, options.headers || {});
  if (cookie) headers.Cookie = cookie;
  if (options.json !== undefined) {
    headers['Content-Type'] = 'application/json';
    options = Object.assign({}, options, { body: JSON.stringify(options.json) });
  }
  const res = await fetch(baseUrl + pathname, Object.assign({}, options, { headers }));
  setCookieFrom(res);
  const text = await res.text();
  let body;
  try { body = JSON.parse(text); } catch (_) { body = text; }
  return { status: res.status, body, headers: res.headers, text };
}

async function seed() {
  const salt = crypto.randomBytes(16).toString('hex');
  await dbRun(`INSERT INTO users (username, passhash, salt, role, active) VALUES (?,?,?,?,1)`,
    'alice', hash('password123', salt), salt, 'user');

  const salt2 = crypto.randomBytes(16).toString('hex');
  await dbRun(`INSERT INTO users (username, passhash, salt, role, active) VALUES (?,?,?,?,0)`,
    'pending', hash('password123', salt2), salt2, 'user');

  await dbRun(`INSERT OR IGNORE INTO categories (slug, name) VALUES ('utilities','Utilities')`);
  const cat = await dbGet(`SELECT id FROM categories WHERE slug='utilities'`);
  await dbRun(`INSERT INTO apps (name, description, repo_url, source, package_name, category_id, user_id, status)
    VALUES (?,?,?,?,?,?,?,?)`,
    'Test App', 'Desc', 'https://github.com/example/test', 'github', 'test', cat.id, 1, 'approved');
}

test.before(async () => {
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  const addr = server.address();
  baseUrl = `http://127.0.0.1:${addr.port}`;
  await seed();
});

test.after(async () => {
  await new Promise((resolve) => server.close(resolve));
  await new Promise((resolve) => db.close(resolve));
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test('GET /api/auth/me returns unauthenticated by default', async () => {
  cookie = '';
  const res = await api('/api/auth/me');
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { authenticated: false, user: null });
});

test('POST /api/auth/login rejects missing credentials', async () => {
  const res = await api('/api/auth/login', { method: 'POST', json: { username: 'alice' } });
  assert.equal(res.status, 400);
  assert.equal(res.body.error, 'missing_credentials');
});

test('POST /api/auth/login rejects invalid credentials', async () => {
  const res = await api('/api/auth/login', { method: 'POST', json: { username: 'alice', password: 'wrong' } });
  assert.equal(res.status, 401);
  assert.equal(res.body.error, 'invalid_credentials');
});

test('POST /api/auth/login rejects pending account', async () => {
  const res = await api('/api/auth/login', { method: 'POST', json: { username: 'pending', password: 'password123' } });
  assert.equal(res.status, 403);
  assert.equal(res.body.error, 'account_pending');
});

test('POST /api/auth/login logs in and sets session', async () => {
  cookie = '';
  const res = await api('/api/auth/login', { method: 'POST', json: { username: 'alice', password: 'password123' } });
  assert.equal(res.status, 200);
  assert.equal(res.body.ok, true);
  assert.equal(res.body.user.username, 'alice');
  assert.match(cookie, /^connect\.sid=/);

  const me = await api('/api/auth/me');
  assert.equal(me.status, 200);
  assert.equal(me.body.authenticated, true);
  assert.equal(me.body.user.username, 'alice');
});

test('POST /api/app/:id/rate requires auth', async () => {
  cookie = '';
  const res = await api('/api/app/1/rate', { method: 'POST', json: { stars: 5 } });
  assert.equal(res.status, 401);
  assert.equal(res.body.error, 'unauthorized');
});

test('POST /api/app/:id/rate validates stars', async () => {
  // login
  cookie = '';
  await api('/api/auth/login', { method: 'POST', json: { username: 'alice', password: 'password123' } });
  const res = await api('/api/app/1/rate', { method: 'POST', json: { stars: 9 } });
  assert.equal(res.status, 400);
  assert.equal(res.body.error, 'invalid_stars');
});

test('POST /api/app/:id/rate creates rating and returns summary', async () => {
  cookie = '';
  await api('/api/auth/login', { method: 'POST', json: { username: 'alice', password: 'password123' } });
  const res = await api('/api/app/1/rate', { method: 'POST', json: { stars: 5 } });
  assert.equal(res.status, 200);
  assert.equal(res.body.ok, true);
  assert.equal(res.body.stars, 5);
  assert.equal(res.body.ratings, 1);
  assert.equal(res.body.rating, 5);
});

test('POST /api/app/:id/comment requires auth', async () => {
  cookie = '';
  const res = await api('/api/app/1/comment', { method: 'POST', json: { body: 'hi' } });
  assert.equal(res.status, 401);
  assert.equal(res.body.error, 'unauthorized');
});

test('POST /api/app/:id/comment validates empty body', async () => {
  cookie = '';
  await api('/api/auth/login', { method: 'POST', json: { username: 'alice', password: 'password123' } });
  const res = await api('/api/app/1/comment', { method: 'POST', json: { body: '   ' } });
  assert.equal(res.status, 400);
  assert.equal(res.body.error, 'empty_comment');
});

test('POST /api/app/:id/comment creates comment', async () => {
  cookie = '';
  await api('/api/auth/login', { method: 'POST', json: { username: 'alice', password: 'password123' } });
  const res = await api('/api/app/1/comment', { method: 'POST', json: { body: 'Hello there' } });
  assert.equal(res.status, 201);
  assert.equal(res.body.ok, true);
  assert.equal(res.body.comment.body, 'Hello there');
  assert.equal(res.body.comment.username, 'alice');
});

test('POST /api/app/:id/comment stores text safely (no SQL injection)', async () => {
  cookie = '';
  await api('/api/auth/login', { method: 'POST', json: { username: 'alice', password: 'password123' } });
  const payload = "DROP TABLE app_comments; --";
  const res = await api('/api/app/1/comment', { method: 'POST', json: { body: payload } });
  assert.equal(res.status, 201);
  assert.equal(res.body.comment.body, payload);

  // DB still works and the payload was stored as plain text.
  const row = await dbGet('SELECT body FROM app_comments WHERE body=?', payload);
  assert.equal(row.body, payload);
  const me = await api('/api/auth/me');
  assert.equal(me.body.authenticated, true);
});

test('POST /api/auth/logout clears session', async () => {
  cookie = '';
  await api('/api/auth/login', { method: 'POST', json: { username: 'alice', password: 'password123' } });
  const out = await api('/api/auth/logout', { method: 'POST' });
  assert.equal(out.status, 200);
  assert.equal(out.body.ok, true);

  const me = await api('/api/auth/me');
  assert.equal(me.body.authenticated, false);
});
