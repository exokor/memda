'use strict';

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const { createServer } = require('./server');
const { resetStore } = require('./data');

// Suppress logs during tests
process.env.API_QUIET = '1';

let server;
let baseUrl;

function request(path, options = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(path, baseUrl);
    const reqOptions = {
      hostname: url.hostname,
      port: url.port,
      path: url.pathname,
      method: options.method || 'GET',
      headers: { 'Content-Type': 'application/json', ...options.headers },
    };

    const req = http.request(reqOptions, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        let json;
        try { json = JSON.parse(body); } catch { json = body; }
        resolve({ status: res.statusCode, body: json });
      });
    });
    req.on('error', reject);
    if (options.body) req.write(JSON.stringify(options.body));
    req.end();
  });
}

describe('api', () => {
  before((_, done) => {
    server = createServer();
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      baseUrl = `http://127.0.0.1:${addr.port}`;
      done();
    });
  });

  after((_, done) => {
    server.close(done);
  });

  beforeEach(() => {
    resetStore();
  });

  it('GET /users returns user list', async () => {
    const res = await request('/users');
    assert.equal(res.status, 200);
    assert.equal(res.body.users.length, 2);
    assert.equal(res.body.users[0].name, 'Alice');
  });

  it('POST /users creates a user with valid email', async () => {
    const res = await request('/users', {
      method: 'POST',
      body: { name: 'Charlie', email: 'charlie@test.com' },
    });
    assert.equal(res.status, 201);
    assert.equal(res.body.user.name, 'Charlie');
    assert.equal(res.body.user.id, 3);
  });

  it('POST /users rejects invalid email', async () => {
    const res = await request('/users', {
      method: 'POST',
      body: { name: 'Bad', email: 'not-an-email' },
    });
    assert.equal(res.status, 400);
    assert.ok(res.body.error.includes('email'));
  });

  it('GET /items returns items', async () => {
    const res = await request('/items');
    assert.equal(res.status, 200);
    assert.equal(res.body.items.length, 2);
  });

  it('POST /items creates item with auto-slug', async () => {
    const res = await request('/items', {
      method: 'POST',
      body: { title: 'My New Widget!', ownerId: 1 },
    });
    assert.equal(res.status, 201);
    assert.equal(res.body.item.slug, 'my-new-widget');
  });

  it('GET /users/:id returns single user', async () => {
    const res = await request('/users/1');
    assert.equal(res.status, 200);
    assert.equal(res.body.user.name, 'Alice');
  });

  it('GET /users/:id returns 404 for missing user', async () => {
    const res = await request('/users/999');
    assert.equal(res.status, 404);
  });

  it('GET /unknown returns 404', async () => {
    const res = await request('/unknown');
    assert.equal(res.status, 404);
  });
});
