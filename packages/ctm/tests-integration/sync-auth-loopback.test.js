'use strict';

// A sync credential presented over LOOPBACK must be authenticated as
// the peer it claims.
//
// The laptop sits behind NAT and pushes to the secondary host through an SSH forward, so its request
// arrives on 127.0.0.1. `resolveAuthContext`'s loopback shortcut used to run FIRST and
// unconditionally: it answered `{authenticated:true, isLoopback:true, scopes:allScopes}` with
// NO `peerInstanceId`, which (a) made every per-peer refusal in the sync routes unreachable —
// apiSyncApply's `sync_source_peer_mismatch` needs a principal, and (b) let a forged
// `X-CTM-Sync-Peer` header ride the loopback blanket instead of failing.
//
// Now `_syncCredentialPresented` (a sync bearer on /api/sync/*, or an X-CTM-Sync-Peer header)
// routes such a request through the sync-token path, which binds `peerInstanceId` and answers
// 4xx when the credential does not match the peer it names. The plain loopback shortcut still
// applies to the local UI, which presents no sync credential.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { resolveAuthContext } = require('../lib/auth-context');
const { authorize, getHttpAuthRule } = require('../lib/auth-rules');
const { startServer } = require('../tests/helpers/server-fixture');
const { hangGuardMsFor } = require('../../../tools/wait-for');
const { testFetch } = require('../../../tools/test-http');

const PEER_ID = 'peer-laptop';
const PEER_TOKEN = 'sync-loopback-token';
const OTHER_TOKEN = 'sync-loopback-other-token';

function bearerFrom(req) {
  const match = String(req?.headers?.authorization || '').match(/^Bearer\s+(.+)$/i);
  return match ? match[1] : '';
}

function resolveLoopback({ headers = {}, pathname = '/api/sync/apply', method = 'POST', env = {} }) {
  const req = { method, url: pathname, headers };
  const url = new URL(`http://127.0.0.1:9${pathname}`);
  const auth = resolveAuthContext(req, url, {
    env,
    config: {},
    getAuthToken: bearerFrom,
    isLocalhost: () => true,
  });
  const rule = getHttpAuthRule(method, url.pathname);
  return { auth, rule, decision: authorize(auth, rule, { enforceStepUp: true }) };
}

// ---------------------------------------------------------------------------
// Unit: the credential path itself
// ---------------------------------------------------------------------------

test('F7: a loopback request carrying a sync bearer binds the peer identity instead of the loopback blanket', () => {
  const { auth, decision } = resolveLoopback({
    headers: { authorization: `Bearer ${PEER_TOKEN}`, 'x-ctm-sync-peer': PEER_ID },
    env: { CTM_SYNC_PEER_TOKENS: `${PEER_ID}=${PEER_TOKEN}` },
  });

  assert.equal(auth.authenticated, true);
  assert.equal(auth.source, 'sync-peer-token', 'the sync-token path, not the loopback shortcut');
  assert.equal(auth.isLoopback, false);
  assert.equal(auth.peerInstanceId, PEER_ID, 'the principal the sync routes check per-peer refusals against');
  assert.equal(auth.peer_instance_id, PEER_ID);
  assert.equal(auth.scopes.has('sync'), true);
  assert.equal(auth.scopes.has('admin'), false, 'a peer is not an admin just because it arrived on 127.0.0.1');
  assert.equal(decision.ok, true);
});

test('F7: a loopback request with a FORGED peer header is not authenticated at all', () => {
  // The token belongs to peer-laptop; the header claims a different identity.
  const { auth, decision } = resolveLoopback({
    headers: { authorization: `Bearer ${PEER_TOKEN}`, 'x-ctm-sync-peer': 'peer-impostor' },
    env: { CTM_SYNC_PEER_TOKENS: `${PEER_ID}=${PEER_TOKEN}` },
  });

  assert.equal(auth.authenticated, false, 'a forged X-CTM-Sync-Peer must not ride the loopback blanket');
  assert.equal(decision.ok, false);
  assert.equal(decision.status, 401, 'lib/auth-rules.js answers an unauthenticated sync request 401');
});

test('F7: a loopback request with a forged header and another peer\'s token is refused too', () => {
  const { auth } = resolveLoopback({
    headers: { authorization: `Bearer ${OTHER_TOKEN}`, 'x-ctm-sync-peer': PEER_ID },
    env: { CTM_SYNC_PEER_TOKENS: `${PEER_ID}=${PEER_TOKEN},peer-desktop=${OTHER_TOKEN}` },
  });

  assert.equal(auth.authenticated, false, 'tokens are bound to the peer id they were configured for');
});

test('F7: the loopback shortcut still applies when no sync credential is presented', () => {
  const { auth, rule, decision } = resolveLoopback({
    headers: {},
    pathname: '/api/instance/manifest',
    method: 'GET',
    env: {},
  });

  assert.equal(auth.authenticated, true);
  assert.equal(auth.source, 'loopback');
  assert.equal(auth.isLoopback, true);
  assert.equal(auth.scopes.has('admin'), true, 'the local UI keeps its full scope set');
  assert.equal(auth.peerInstanceId || '', '', 'no peer identity is invented for a local request');
  assert.equal(decision.ok, true, `a local read is allowed, got ${JSON.stringify(decision)}`);
  assert.equal(rule.scope, 'read');
});

// ---------------------------------------------------------------------------
// Route: the same property through a real booted server
// ---------------------------------------------------------------------------

let server = null;
let dataDir = '';

before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-sync-auth-loopback-'));
  server = await startServer({
    dataDir,
    readyTimeoutMs: hangGuardMsFor(),
    env: {
      CTM_INSTANCE_ID: 'ctm-fixture-a',
      CTM_SYNC_PEER_TOKENS: `${PEER_ID}=${PEER_TOKEN}`,
    },
  });
});

after(async () => {
  if (server) await server.stop();
  if (dataDir) fs.rmSync(dataDir, { recursive: true, force: true });
  server = null;
});

async function postApply(body, headers = {}) {
  const res = await testFetch(`${server.url}/api/sync/apply`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* non-JSON error body */ }
  return { status: res.status, body: json, text };
}

test('F7: apiSyncApply refuses a loopback sync peer that names a different sourceInstanceId', async () => {
  // The fixture serves 127.0.0.1, so this request IS loopback. The token is valid for
  // peer-laptop; the batch claims to come from someone else.
  const { status, body, text } = await postApply(
    { sourceInstanceId: 'peer-impostor', entries: [] },
    { Authorization: `Bearer ${PEER_TOKEN}`, 'X-CTM-Sync-Peer': PEER_ID }
  );

  assert.equal(status, 403, `expected 403, got ${status}: ${text}`);
  assert.equal(body.error, 'sync_source_peer_mismatch');
});

test('F7: apiSyncApply answers 4xx (never 200) to a forged loopback peer header', async () => {
  const { status, body, text } = await postApply(
    { sourceInstanceId: 'peer-impostor', entries: [] },
    { Authorization: `Bearer ${PEER_TOKEN}`, 'X-CTM-Sync-Peer': 'peer-impostor' }
  );

  assert.ok(status >= 400 && status < 500, `expected 4xx, got ${status}: ${text}`);
  // The auth-failure body is `{ error: <code> }` (server.js _sendAuthFailure) — never `ok:true`.
  assert.equal(body?.ok === true, false, `a forged peer header must not be answered as success: ${text}`);
  assert.equal(typeof body?.error, 'string', `expected an error code, got: ${text}`);
  assert.notEqual(status, 200, 'a forged peer header must not be answered as success');
});

test('F7: apiSyncApply still applies an honest loopback peer batch', async () => {
  const { status, body, text } = await postApply(
    {
      sourceInstanceId: PEER_ID,
      entries: [{
        seq: 1,
        entityType: 'folder',
        entityId: 'loopback-folder-1',
        op: 'upsert',
        payload: { folder: { id: 'loopback-folder-1', name: 'Loopback Folder' } },
      }],
    },
    { Authorization: `Bearer ${PEER_TOKEN}`, 'X-CTM-Sync-Peer': PEER_ID }
  );

  assert.equal(status, 200, `expected 200, got ${status}: ${text}`);
  assert.equal(body.ok, true);
  assert.equal(body.applied, 1);
});
