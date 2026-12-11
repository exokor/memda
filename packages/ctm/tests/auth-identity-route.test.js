'use strict';

// The atomic private-scope identity read.
//
// The private scope used to prove its lease with THREE reads
// (/api/auth/me -> /api/instance/manifest -> /api/auth/me) at two call sites;
// that tripled request rate fed a 429 livelock on the Linux nightly. It now
// issues ONE read, GET /api/auth/identity.
//
// The atomicity guarantee is only worth anything if the single response carries
// exactly what the two legacy reads carried, so this test boots the REAL server
// and compares the identity payload against both of them for the same request
// context:
//   - identity.auth deep-equals /api/auth/me's auth;
//   - identity.manifest.instanceId matches /api/instance/manifest's;
//   - the response is conditional like the reads it replaces (ETag, 304 on a match, no-store);
//   - /api/auth/me keeps the device-cookie duty; identity never mints one.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { startServer } = require('./helpers/server-fixture');
const { hangGuardMsFor } = require('../../../tools/wait-for');
const { testFetch } = require('../../../tools/test-http');
const { getHttpAuthRule } = require('../lib/auth-rules');

let server = null;
let dataDir = '';

before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-auth-identity-'));
  server = await startServer({ dataDir, readyTimeoutMs: hangGuardMsFor() });
});

after(async () => {
  if (server) await server.stop();
  if (dataDir) fs.rmSync(dataDir, { recursive: true, force: true });
  server = null;
});

async function getJson(pathname) {
  const res = await testFetch(`${server.url}${pathname}`);
  const text = await res.text();
  let body = null;
  try {
    body = JSON.parse(text);
  } catch {
    /* expected: a non-JSON body is reported through `text` by the assertions */ // eslint-disable-line
  }
  return { status: res.status, headers: res.headers, text, body };
}

test('GET /api/auth/identity carries /api/auth/me auth and the /api/instance/manifest instanceId', async () => {
  const identity = await getJson('/api/auth/identity');
  const authMe = await getJson('/api/auth/me');
  const manifest = await getJson('/api/instance/manifest');

  assert.equal(identity.status, 200, identity.text);
  assert.equal(authMe.status, 200, authMe.text);
  assert.equal(manifest.status, 200, manifest.text);

  assert.equal(identity.body.ok, true, `identity body must be ok:true, got ${identity.text}`);
  assert.equal(identity.body.auth.authenticated, true, 'the loopback owner request is authenticated');

  // ONE atomic read must not drift from either legacy read.
  assert.deepEqual(identity.body.auth, authMe.body.auth, 'identity auth must deep-equal /api/auth/me auth');
  assert.equal(identity.body.manifest.instanceId, manifest.body.instanceId,
    'identity manifest.instanceId must match /api/instance/manifest');
  assert.equal(identity.body.manifest.identity.instanceId, manifest.body.identity.instanceId,
    'identity manifest.identity.instanceId must match /api/instance/manifest');
  assert.equal(identity.body.manifest.identity.instanceId, identity.body.manifest.instanceId,
    'the client compares these two; they are the same instance');
});

test('GET /api/auth/identity is conditional (ETag/304, no-store) and never mints the device cookie', async () => {
  const identity = await getJson('/api/auth/identity');
  assert.equal(identity.status, 200, identity.text);
  assert.match(String(identity.headers.get('cache-control')), /no-store/);
  const etag = identity.headers.get('etag');
  assert.match(String(etag), /^"[0-9a-f]{16}"$/, 'a content-hash ETag, as /api/auth/me and the manifest send');
  assert.equal(identity.headers.get('set-cookie'), null,
    'minting the device cookie stays /api/auth/me\'s duty');
  const authMe = await getJson('/api/auth/me');
  assert.equal(identity.headers.get('referrer-policy'), authMe.headers.get('referrer-policy'),
    'the identity read carries the same Referrer-Policy handleAuthMe sets for this principal');
  // Dev Tunnel egress: a caller holding these exact bytes gets a bodyless 304, and the tag skips
  // the manifest's per-read noise (ctm.uptime), so two reads of an unchanged identity share it.
  const again = await testFetch(`${server.url}/api/auth/identity`, { headers: { 'If-None-Match': etag } });
  assert.equal(again.status, 304);
  assert.equal(await again.text(), '');
  assert.equal(again.headers.get('etag'), etag);
});

test('GET /api/auth/identity is a read-scope, never-step-up rule like its two legacy reads', () => {
  const identityRule = getHttpAuthRule('GET', '/api/auth/identity');
  assert.ok(identityRule, 'the identity route has an auth rule');
  assert.equal(identityRule.scope, 'read');
  assert.equal(identityRule.stepUp, 'never');
  assert.equal(identityRule.scope, getHttpAuthRule('GET', '/api/auth/me').scope);
  assert.equal(identityRule.scope, getHttpAuthRule('GET', '/api/instance/manifest').scope);
});
