const { Readable } = require('stream');
const app = require('./server');

let passed = 0;
let failed = 0;

function request(method, path, body) {
  return new Promise((resolve, reject) => {
    const req = new Readable({ read() {} });
    req.method = method;
    req.url = path;
    req.headers = body ? { 'content-type': 'application/json' } : {};
    const res = {
      statusCode: 200,
      headers: {},
      writeHead(statusCode, headers = {}) {
        this.statusCode = statusCode;
        this.headers = { ...this.headers, ...headers };
      },
      end(data = '') {
        try { resolve({ status: this.statusCode, body: JSON.parse(String(data)) }); }
        catch { resolve({ status: this.statusCode, body: String(data) }); }
      },
    };
    req.on('error', reject);
    try {
      app.emit('request', req, res);
      if (body) req.push(JSON.stringify(body));
      req.push(null);
    } catch (err) {
      reject(err);
    }
  });
}

function assert(condition, msg) {
  if (condition) { passed++; console.log(`  PASS: ${msg}`); }
  else { failed++; console.log(`  FAIL: ${msg}`); }
}

async function run() {
  // Basic endpoint
  console.log('GET /');
  const root = await request('GET', '/');
  assert(root.status === 200, 'root status is 200');
  assert(root.body.message === 'hello', 'root body has message: hello');

  // Users
  console.log('GET /users');
  const usersRes = await request('GET', '/users');
  assert(usersRes.status === 200, 'users status is 200');
  assert(Array.isArray(usersRes.body), 'users body is array');
  assert(usersRes.body.length >= 2, 'users has at least 2 entries');

  // WP-2 oracle (agent-002): POST /users input validation
  console.log('POST /users validation');
  const badName = await request('POST', '/users', { name: '', email: 'bob@example.com' });
  assert(badName.status === 400, 'POST /users rejects empty name with 400');
  const badEmail = await request('POST', '/users', { name: 'Carol', email: 'not-an-email' });
  assert(badEmail.status === 400, 'POST /users rejects invalid email with 400');
  const goodUser = await request('POST', '/users', { name: 'Dave', email: 'dave@example.com' });
  assert(goodUser.status === 201, 'POST /users accepts valid data with 201');

  // Items - existing item
  console.log('GET /items/1');
  const item1 = await request('GET', '/items/1');
  assert(item1.status === 200, 'item 1 status is 200');
  assert(item1.body.name === 'Widget', 'item 1 name is Widget');

  // Items - non-existent item (should be 404)
  console.log('GET /items/999');
  const item999 = await request('GET', '/items/999');
  assert(item999.status === 404, 'non-existent item returns 404');

  // Search - should return results sorted by relevance descending
  console.log('GET /search');
  const searchRes = await request('GET', '/search');
  assert(searchRes.status === 200, 'search status is 200');
  assert(Array.isArray(searchRes.body), 'search body is array');
  // Verify sorted by relevance (highest first)
  const relevances = searchRes.body.map(r => r.relevance);
  const sorted = [...relevances].sort((a, b) => b - a);
  assert(JSON.stringify(relevances) === JSON.stringify(sorted), 'search results sorted by relevance desc');

  // 404 for unknown route
  console.log('GET /unknown');
  const unknown = await request('GET', '/unknown');
  assert(unknown.status === 404, 'unknown route returns 404');

  console.log(`\nResults: ${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

run().catch((err) => { console.error(err); process.exit(1); });
