const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');
const http = require('http');
const createServer = require('./index');
const config = require('../config/test');
const fs = require('fs');

let server;
let db;
let baseUrl;

function request(method, path, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(path, baseUrl);
    const opts = {
      method,
      hostname: url.hostname,
      port: url.port,
      path: url.pathname + url.search,
      headers: {
        'Content-Type': 'application/json',
        ...headers,
      },
    };

    const req = http.request(opts, (res) => {
      let data = '';
      res.on('data', chunk => { data += chunk; });
      res.on('end', () => {
        let parsed;
        try { parsed = JSON.parse(data); } catch { parsed = data; }
        resolve({ status: res.statusCode, data: parsed, headers: res.headers });
      });
    });

    req.on('error', reject);
    if (body) req.write(JSON.stringify(body));
    req.end();
  });
}

describe('API Tests', () => {
  before((_, done) => {
    const result = createServer(config);
    server = result.server;
    db = result.db;
    server.listen(config.port, config.host, () => {
      const addr = server.address();
      baseUrl = `http://${addr.address}:${addr.port}`;
      done();
    });
  });

  after((_, done) => {
    server.close(() => {
      // Clean up test db file
      try { fs.unlinkSync(config.dbPath); } catch {}
      done();
    });
  });

  beforeEach(() => {
    db.reset();
  });

  // --- Auth tests ---

  it('should register a new user', async () => {
    const res = await request('POST', '/api/auth/register', {
      username: 'testuser',
      password: 'testpass123',
      email: 'test@example.com',
    });
    assert.strictEqual(res.status, 201);
    assert.strictEqual(res.data.username, 'testuser');
    assert.strictEqual(res.data.email, 'test@example.com');
    assert.ok(res.data.id);
    assert.strictEqual(res.data.passwordHash, undefined);
  });

  it('should reject duplicate registration', async () => {
    await request('POST', '/api/auth/register', { username: 'dup', password: 'pass' });
    const res = await request('POST', '/api/auth/register', { username: 'dup', password: 'pass2' });
    assert.strictEqual(res.status, 409);
  });

  it('should login with valid credentials', async () => {
    await request('POST', '/api/auth/register', { username: 'logme', password: 'mypass' });
    const res = await request('POST', '/api/auth/login', { username: 'logme', password: 'mypass' });
    assert.strictEqual(res.status, 200);
    assert.ok(res.data.token);
    assert.ok(res.data.userId);
  });

  it('should reject login with wrong password', async () => {
    await request('POST', '/api/auth/register', { username: 'user1', password: 'correct' });
    const res = await request('POST', '/api/auth/login', { username: 'user1', password: 'wrong' });
    assert.strictEqual(res.status, 401);
  });

  // --- Users tests ---

  it('should require auth to list users', async () => {
    const res = await request('GET', '/api/users');
    assert.strictEqual(res.status, 401);
  });

  it('should list users when authenticated', async () => {
    await request('POST', '/api/auth/register', { username: 'alice', password: 'pass' });
    const login = await request('POST', '/api/auth/login', { username: 'alice', password: 'pass' });
    const token = login.data.token;

    const res = await request('GET', '/api/users', null, { 'x-auth-token': token });
    assert.strictEqual(res.status, 200);
    assert.ok(Array.isArray(res.data));
    assert.strictEqual(res.data.length, 1);
    assert.strictEqual(res.data[0].username, 'alice');
    assert.strictEqual(res.data[0].passwordHash, undefined);
  });

  // --- Items tests ---

  it('should list items without auth (public)', async () => {
    const res = await request('GET', '/api/items');
    assert.strictEqual(res.status, 200);
    assert.ok(Array.isArray(res.data));
  });

  it('should create an item when authenticated', async () => {
    await request('POST', '/api/auth/register', { username: 'bob', password: 'pass' });
    const login = await request('POST', '/api/auth/login', { username: 'bob', password: 'pass' });
    const token = login.data.token;

    const res = await request('POST', '/api/items', {
      name: 'Widget',
      description: 'A test widget',
      price: 12.99,
    }, { 'x-auth-token': token });

    assert.strictEqual(res.status, 201);
    assert.strictEqual(res.data.name, 'Widget');
    assert.strictEqual(res.data.price, 12.99);
    assert.ok(res.data.id);
    assert.ok(res.data.ownerId);
  });

  it('should reject item creation without auth', async () => {
    const res = await request('POST', '/api/items', { name: 'Sneaky' });
    assert.strictEqual(res.status, 401);
  });

  it('should delete an item when authenticated', async () => {
    await request('POST', '/api/auth/register', { username: 'carol', password: 'pass' });
    const login = await request('POST', '/api/auth/login', { username: 'carol', password: 'pass' });
    const token = login.data.token;
    const headers = { 'x-auth-token': token };

    const created = await request('POST', '/api/items', { name: 'ToDelete', price: 5 }, headers);
    const itemId = created.data.id;

    const delRes = await request('DELETE', `/api/items/${itemId}`, null, headers);
    assert.strictEqual(delRes.status, 200);

    const listRes = await request('GET', '/api/items');
    assert.strictEqual(listRes.data.length, 0);
  });

  it('should return 404 for unknown API routes', async () => {
    const res = await request('GET', '/api/nonexistent');
    assert.strictEqual(res.status, 404);
  });

  it('should update a user profile', async () => {
    await request('POST', '/api/auth/register', { username: 'eve', password: 'pass' });
    const login = await request('POST', '/api/auth/login', { username: 'eve', password: 'pass' });
    const token = login.data.token;
    const userId = login.data.userId;
    const headers = { 'x-auth-token': token };

    const res = await request('PUT', `/api/users/${userId}`, { email: 'eve@example.com' }, headers);
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.data.email, 'eve@example.com');
  });

  it('should logout and invalidate token', async () => {
    await request('POST', '/api/auth/register', { username: 'frank', password: 'pass' });
    const login = await request('POST', '/api/auth/login', { username: 'frank', password: 'pass' });
    const token = login.data.token;
    const headers = { 'x-auth-token': token };

    // Logout
    await request('POST', '/api/auth/logout', null, headers);

    // Token should be invalid now
    const res = await request('GET', '/api/users', null, headers);
    assert.strictEqual(res.status, 401);
  });
});
