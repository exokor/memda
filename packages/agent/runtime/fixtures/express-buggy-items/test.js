const http = require('http');
const app = require('./server');

let server;
let passed = 0;
let failed = 0;

function request(method, path, body) {
  return new Promise((resolve, reject) => {
    const addr = server.address();
    const options = { hostname: '127.0.0.1', port: addr.port, path, method };
    if (body) options.headers = { 'Content-Type': 'application/json' };

    const req = http.request(options, (res) => {
      let data = '';
      res.on('data', (chunk) => (data += chunk));
      res.on('end', () => {
        try { resolve({ status: res.statusCode, body: JSON.parse(data) }); }
        catch { resolve({ status: res.statusCode, body: data }); }
      });
    });
    req.on('error', reject);
    if (body) req.write(JSON.stringify(body));
    req.end();
  });
}

function assert(condition, msg) {
  if (condition) { passed++; console.log(`  PASS: ${msg}`); }
  else { failed++; console.log(`  FAIL: ${msg}`); }
}

async function run() {
  server = app.listen(0, '127.0.0.1');
  await new Promise((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });

  try {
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
  } finally {
    server.close();
  }

  console.log(`\nResults: ${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

run().catch((err) => { console.error(err); process.exit(1); });
