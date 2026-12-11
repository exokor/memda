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
      res.on('data', chunk => (data += chunk));
      res.on('end', () => {
        try { resolve({ status: res.statusCode, body: JSON.parse(data), raw: data }); }
        catch { resolve({ status: res.statusCode, body: data, raw: data }); }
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
  try {
    // Root endpoint
    const root = await request('GET', '/');
    assert(root.status === 200, 'root returns 200');

    // Create profile
    const create = await request('POST', '/profile', { name: 'Alice', bio: 'Hello world', website: 'https://example.com' });
    assert(create.status === 201, 'create profile returns 201');

    // Get profile HTML
    const profile = await request('GET', '/profile/1');
    assert(profile.status === 200, 'get profile returns 200');
    assert(profile.raw.includes('Alice'), 'profile contains name');

    // XSS test: creating a profile with script tag should NOT render the script
    const xss = await request('POST', '/profile', { name: '<script>alert("xss")</script>', bio: 'test', website: 'https://example.com' });
    const xssProfile = await request('GET', `/profile/${xss.body.id}`);
    assert(!xssProfile.raw.includes('<script>alert("xss")</script>'), 'profile does not contain unescaped script tag');

    // XSS test: search reflected XSS
    const search = await request('GET', '/search?q=<img%20onerror=alert(1)%20src=x>');
    assert(!search.raw.includes('<img onerror=alert(1) src=x>'), 'search does not reflect unescaped HTML');

    // 404
    const notfound = await request('GET', '/profile/999');
    assert(notfound.status === 404, 'missing profile returns 404');
  } finally {
    server.close();
  }
  console.log(`\nResults: ${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

run().catch(err => { console.error(err); process.exit(1); });
