'use strict';

// @test-inputs: ../server/parts/11-authorize-ws.js ../lib/transport-security.js ../../shared/request-provenance.js ../lib/auth-rules/init/*.js ../lib/api/settings-write.js ../lib/api/static.js ../server/init/08.js
//
// The browser-origin matrix, implemented as
// Part 1. Two independent defects, one matrix:
//
//   1. server/parts/11-authorize-ws.js returned `true` for an UNRULED loopback request BEFORE the
//      browser-origin gate (`S.authorizeRequestOrigin`), so a page served by another local origin —
//      another port on the owner's machine — could drive every unruled state-changing handler with
//      `Origin: http://127.0.0.1:<other>`.
//   2. packages/shared/request-provenance.js `isLoopbackRequest` ignored `Sec-Fetch-Site`, so a page on
//      another site (`cross-site`, no Origin, no Referer) reached unruled GET handlers and ruled
//      reads with anonymous-local privilege.
//
// The test boots the REAL server through the shared fixture and drives the real HTTP listener, so
// the listener boundary (`rejectInvalidOriginRequest`) and the wall (`_authorizeHttpRequest`) are
// exercised exactly as a network caller hits them. Two routes per class, chosen so every ALLOWED row
// is side-effect free:
//
//   U unruled      /api/__s10b-unruled-probe__  POST and GET — no auth rule at all, so a 404 is the
//                                               proof the wall let the request through to routing
//   R mutation     PUT /api/settings            — rule: admin, mutation:true; body `{}` writes nothing
//   R read         GET /api/auth/me             — rule: read, mutation:false
//
// The matrix is the measured table plus the two INTENDED cells:
//   * U-POST/U-GET carrying `Origin: http://127.0.0.1:<other>` — U-POST is now refused 403
//     origin_not_allowed (U-GET is unchanged in this part);
//   * `Sec-Fetch-Site: cross-site` — the request is no longer loopback, so the unruled rows answer
//     403 auth_rule_missing and the ruled rows fall through to normal authentication (401).
// The navigation triple (`cross-site` + `navigate` + `document`, GET /) must keep serving the page:
// the static leg runs OUTSIDE the wall (server/parts/11-authorize-ws.js — `handleStaticRequest` is
// reached on the non-`/api/` tail, after every `_authorizeHttpRequest` call site).

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const { startServer } = require('./helpers/server-fixture');
const { hangGuardMsFor } = require('../../../tools/wait-for');

const UNRULED_PATH = '/api/__s10b-unruled-probe__';
const OTHER_LOOPBACK_PORT = 9999;

let server = null;
let dataDir = '';
let ownOrigin = '';

before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-s10b-wall-'));
  server = await startServer({ dataDir, readyTimeoutMs: hangGuardMsFor() });
  ownOrigin = `http://127.0.0.1:${server.port}`;
});

after(async () => {
  if (server) await server.stop();
  if (dataDir) fs.rmSync(dataDir, { recursive: true, force: true });
  server = null;
});

// Raw HTTP so the `host` header (and every browser header) is under the test's control; `setHost:
// false` stops Node from adding its own. Default Host is this server's own loopback authority.
function send({ method, path: requestPath, headers = {}, body }) {
  const finalHeaders = { host: `127.0.0.1:${server.port}`, ...headers };
  if (body !== undefined) finalHeaders['content-length'] = Buffer.byteLength(body);
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port: server.port,
      method,
      path: requestPath,
      headers: finalHeaders,
      setHost: false,
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let parsed = null;
        try { parsed = JSON.parse(text); } catch { /* expected: the HTML page is not JSON */ }
        resolve({
          status: res.statusCode,
          contentType: String(res.headers['content-type'] || ''),
          location: String(res.headers.location || ''),
          text,
          body: parsed,
        });
      });
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

// A row's expectation: the HTTP status, plus — when the row is a REFUSAL — the code the wall wrote
// into the JSON body (the wall answers `{"error":"<code>"}`). A `reached` row (no code) is served by
// the routing tail instead, whose 404 body does not carry a wall code.
function expect(status, code) {
  return { status, code: code || '' };
}

// The measured matrix. `headers` is a function so each row builds fresh header objects, and OWN is
// this server's own origin (only known after boot).
const matrix = [
  {
    name: 'no browser evidence (a local CLI/hook/curl/Node client)',
    headers: () => ({}),
    unruledPost: expect(404), unruledGet: expect(404),
    ruledMutation: expect(200), ruledRead: expect(200),
  },
  {
    name: 'Origin https://evil.example',
    headers: () => ({ origin: 'https://evil.example' }),
    unruledPost: expect(403, 'auth_rule_missing'), unruledGet: expect(403, 'auth_rule_missing'),
    ruledMutation: expect(401, 'unauthorized'), ruledRead: expect(401, 'unauthorized'),
  },
  {
    name: 'Origin null (opaque origin, refused at the listener)',
    headers: () => ({ origin: 'null' }),
    unruledPost: expect(403, 'origin_not_allowed'), unruledGet: expect(403, 'origin_not_allowed'),
    ruledMutation: expect(403, 'origin_not_allowed'), ruledRead: expect(403, 'origin_not_allowed'),
  },
  {
    name: 'foreign Referer only',
    headers: () => ({ referer: 'https://evil.example/page' }),
    unruledPost: expect(403, 'auth_rule_missing'), unruledGet: expect(403, 'auth_rule_missing'),
    ruledMutation: expect(401, 'unauthorized'), ruledRead: expect(401, 'unauthorized'),
  },
  {
    name: 'Host rebinding (Host: evil.example)',
    headers: () => ({ host: 'evil.example' }),
    unruledPost: expect(403, 'auth_rule_missing'), unruledGet: expect(403, 'auth_rule_missing'),
    ruledMutation: expect(401, 'unauthorized'), ruledRead: expect(401, 'unauthorized'),
  },
  {
    name: 'Sec-Fetch-Site: cross-site, no Origin/Referer',
    headers: () => ({ 'sec-fetch-site': 'cross-site' }),
    unruledPost: expect(403, 'auth_rule_missing'), unruledGet: expect(403, 'auth_rule_missing'),
    ruledMutation: expect(401, 'unauthorized'), ruledRead: expect(401, 'unauthorized'),
  },
  {
    // A cross-site CORS fetch from a CTM page on another local origin (e.g. a page at localhost:A
    // probing 127.0.0.1:B, allow-listed through CTM_PROFILE_PROBE_ORIGINS) names its page: it keeps
    // loopback trust for reads, and the origin gate still refuses its state-changing requests.
    name: 'Sec-Fetch-Site: cross-site WITH a loopback Origin (another local origin, CORS fetch)',
    headers: () => ({ 'sec-fetch-site': 'cross-site', origin: `http://localhost:${OTHER_LOOPBACK_PORT}` }),
    unruledPost: expect(403), unruledGet: expect(404),
    ruledMutation: expect(403), ruledRead: expect(200),
  },
  {
    name: 'Sec-Fetch-Site: cross-site WITH a loopback Referer only',
    headers: () => ({ 'sec-fetch-site': 'cross-site', referer: `http://localhost:${OTHER_LOOPBACK_PORT}/` }),
    unruledPost: expect(403), unruledGet: expect(404),
    ruledMutation: expect(403), ruledRead: expect(200),
  },
  {
    name: 'Sec-Fetch-Site: cross-site WITH a foreign Referer (a website that sends its referrer)',
    headers: () => ({ 'sec-fetch-site': 'cross-site', referer: 'https://evil.example/page' }),
    unruledPost: expect(403, 'auth_rule_missing'), unruledGet: expect(403, 'auth_rule_missing'),
    ruledMutation: expect(401, 'unauthorized'), ruledRead: expect(401, 'unauthorized'),
  },
  {
    name: 'Origin http://127.0.0.1:<another port> (another local origin)',
    headers: () => ({ origin: `http://127.0.0.1:${OTHER_LOOPBACK_PORT}` }),
    unruledPost: expect(403, 'origin_not_allowed'), unruledGet: expect(404),
    ruledMutation: expect(403, 'origin_not_allowed'), ruledRead: expect(200),
  },
  {
    name: 'same-origin Origin (the CTM page itself)',
    headers: () => ({ origin: ownOrigin }),
    unruledPost: expect(404), unruledGet: expect(404),
    ruledMutation: expect(200), ruledRead: expect(200),
  },
  {
    name: 'Sec-Fetch-Site: same-site GET (the CTM page probing a sibling instance)',
    headers: () => ({ 'sec-fetch-site': 'same-site' }),
    // A same-site state-changing request is refused by the fetch-site half of the SAME gate (only
    // same-origin/none pass), which is why this row's code differs from the foreign-loopback-origin
    // row above.
    unruledPost: expect(403, 'fetch_site_not_allowed'), unruledGet: expect(404),
    ruledMutation: expect(403, 'fetch_site_not_allowed'), ruledRead: expect(200),
  },
];

function assertCell(rowName, cellName, expected, actual) {
  assert.equal(actual.status, expected.status, `${rowName} / ${cellName}: HTTP status (body: ${actual.text.slice(0, 200)})`);
  if (expected.code) {
    assert.equal(String(actual.body?.error || ''), expected.code, `${rowName} / ${cellName}: refusal code`);
  }
}

for (const row of matrix) {
  test(`matrix — ${row.name}`, async () => {
    const headers = row.headers();
    const unruledPost = await send({ method: 'POST', path: UNRULED_PATH, headers, body: '{}' });
    assertCell(row.name, 'unruled POST', row.unruledPost, unruledPost);

    const unruledGet = await send({ method: 'GET', path: UNRULED_PATH, headers });
    assertCell(row.name, 'unruled GET', row.unruledGet, unruledGet);

    const ruledMutation = await send({ method: 'PUT', path: '/api/settings', headers, body: '{}' });
    assertCell(row.name, 'ruled mutation', row.ruledMutation, ruledMutation);

    const ruledRead = await send({ method: 'GET', path: '/api/auth/me', headers });
    assertCell(row.name, 'ruled read', row.ruledRead, ruledRead);
  });
}

test('the ruled-mutation probe is actually a mutation rule, and the unruled path really has no rule', () => {
  const { getHttpAuthRule } = require('../lib/auth-rules');
  const mutation = getHttpAuthRule('PUT', '/api/settings');
  assert.equal(mutation?.mutation, true, 'PUT /api/settings must stay a mutating rule (the ruled half of the matrix)');
  assert.equal(getHttpAuthRule('POST', UNRULED_PATH), null, 'the unruled probe path must have NO rule');
  assert.equal(getHttpAuthRule('GET', UNRULED_PATH), null, 'the unruled probe path must have NO rule');
});

test('the navigation triple still serves the page (static leg runs outside the wall)', async () => {
  const headers = {
    'sec-fetch-site': 'cross-site',
    'sec-fetch-mode': 'navigate',
    'sec-fetch-dest': 'document',
    referer: 'https://example.com/some/doc',
    accept: 'text/html',
  };
  const root = await send({ method: 'GET', path: '/', headers });
  assert.ok([200, 302].includes(root.status), `the CTM page must still load on a top-level cross-site navigation (got ${root.status}, body: ${root.text.slice(0, 120)})`);
  if (root.status === 302) {
    // The only redirect a local owner sees on `/` is the first-run setup / deep-link redirect
    // (lib/api/static.js:206), never an auth refusal.
    assert.match(root.location, /^\/index\.html/, `unexpected redirect target: ${root.location}`);
  } else {
    assert.match(root.contentType, /text\/html/, 'and it is the HTML page, not an error document');
  }

  const page = await send({ method: 'GET', path: '/index.html', headers });
  assert.equal(page.status, 200, `the HTML entry must be served on the same navigation headers (body: ${page.text.slice(0, 120)})`);
  assert.match(page.contentType, /text\/html/, 'the HTML entry is served as HTML');
  assert.match(page.text, /<html/i, 'the entry body is the CTM page');
});

test('a same-site probe of a ruled read is unchanged (loopback preserved for same-site)', async () => {
  const manifest = await send({
    method: 'GET',
    path: '/api/instance/manifest',
    headers: { 'sec-fetch-site': 'same-site' },
  });
  assert.equal(manifest.status, 200, `same-site GET /api/instance/manifest must keep today's behaviour (body: ${manifest.text.slice(0, 200)})`);
});

test('a header-less request with a state-changing verb on a ruled loopbackOnly route still reaches the handler', async () => {
  // POST /api/landing/submit is `write`, mutation:false, loopbackOnly today (a later change reclassifies
  // it); `{}` fails the handler's own validation, so the assertion is "the wall let it through to
  // the handler", not "it landed".
  const res = await send({
    method: 'POST',
    path: '/api/landing/submit',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  });
  assert.notEqual(res.status, 403, `a header-less local POST must not be refused by the wall (body: ${res.text.slice(0, 200)})`);
  assert.notEqual(res.status, 401, `a header-less local POST must not be refused by the wall (body: ${res.text.slice(0, 200)})`);
});

test('a foreign loopback Origin never lets a state-changing route ACT (the mutation:false rule is the origin gate\'s cell)', async () => {
  // POST /api/landing/submit is `write`, mutation:false, loopbackOnly on this base commit, so the
  // ruled path's `authorizeRequestOrigin(req, rule)` skips it (rule.mutation is false) and the
  // request reaches the handler — which refuses it itself (`{}` names no session). A later change
  // reclassifies the row to mutation:true, at which point the SAME gate this test covers turns the
  // cell into a 403 origin_not_allowed. Both outcomes are refused; neither acts.
  const res = await send({
    method: 'POST',
    path: '/api/landing/submit',
    headers: { 'content-type': 'application/json', origin: `http://127.0.0.1:${OTHER_LOOPBACK_PORT}` },
    body: '{}',
  });
  assert.ok([400, 403].includes(res.status), `another local origin must not ACT on a state-changing route (body: ${res.text.slice(0, 200)})`);
  if (res.status === 403) {
    assert.equal(res.body?.error, 'origin_not_allowed', 'with the reclassified rule, this must be the wall\'s own refusal');
  }
});
