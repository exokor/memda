'use strict';

// The box's `POST /api/hub-bridge/put` lane against TWO REAL CTM instances — the real HTTP gate, the real auth
// context, the real router, the real WS dispatch, the real `fs.put` op on the hub and the
// real access decision in between. Nothing is stubbed: the file really crosses the lane.
//
// Topology (tests/helpers/remote-pair.js, the same fixture tests-integration/hub-bridge-two-instance
// uses): the hub registers the box through the REAL POST /api/machines pin, a create relayed by the
// hub mirrors the caller session on the hub (ownership) and opens the hub's CONTROL link to the
// box.
//
//  with no exec grant the box's put comes back `hub_grant_required` (tier exec); after ONE
//          exec grant from the hub user, a 1 MiB random file lands under the HUB's data dir
//          `hub-inbox/<callerSession>/<name>` with the same SHA-256, mode 0o600.
//  `POST /api/hub-bridge/put` is the same loopback-only admin row as /call — a non-loopback
//          principal (including the box's peer bearer) is refused by the auth gate.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const { hangGuardMsFor, waitFor } = require('../../../tools/wait-for');
const { startServer } = require('../tests/helpers/server-fixture');
const { getHttpAuthRule, authorize } = require('../lib/auth-rules');
const {
  HUB_TAG,
  BOX_TAG,
  PEER_TOKENS,
  configureRemotePair,
  hostEnv,
  api,
  readInstanceId,
  createOnBox,
  liveCreateFrame,
} = require('../tests/helpers/remote-pair');

const HANG_GUARD_MS = hangGuardMsFor(__filename);

// The box's OWN peer bearer — the credential the hub accepts on sync/peer-control rows
// and the one every BOX-side hub-bridge row must refuse.
const boxPeerToken = Object.fromEntries(PEER_TOKENS.split(',').map((pair) => pair.split('=')))[BOX_TAG];

const CALLER_ID = 'wp1put-caller-0000-0000-000000000001';
const PUT_NAME = 'wp1-put-1mib.bin';
const PAYLOAD_BYTES = 1024 * 1024;
// One chunk is 160 KiB, so 1 MiB is seven of them.
const EXPECTED_CHUNKS = Math.ceil(PAYLOAD_BYTES / (160 * 1024));

let tmpRoot = '';
let hubDir = '';
let boxDir = '';
let hub = null;
let box = null;
let hubInstanceId = '';
let boxInstanceId = '';
let callerSessionId = '';
let sourcePath = '';
let payload = null;

/** The box's HTTP `POST /api/hub-bridge/put`, as Memda drives it (loopback, admin). */
function putOnBox(body, extra = {}) {
  return api(box, 'POST', '/api/hub-bridge/put', { ...body, ...extra });
}

/** Poll the box's status route until the hub's CONTROL link is registered. */
function waitForBoxLink() {
  return waitFor(async () => {
    const res = await api(box, 'GET', '/api/hub-bridge/status');
    return res.status === 200 && res.body && res.body.role === 'box' && res.body.hubs.length === 1 ? res.body : false;
  }, { timeoutMs: Math.min(HANG_GUARD_MS, 30000), intervalMs: 100, label: 'the box registers the hub CONTROL link' });
}

before(async () => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-hub-bridge-put-'));
  hubDir = path.join(tmpRoot, 'hub');
  boxDir = path.join(tmpRoot, 'box');
  fs.mkdirSync(hubDir, { recursive: true });
  fs.mkdirSync(boxDir, { recursive: true });

  box = await startServer({ dataDir: boxDir, env: hostEnv(BOX_TAG), readyTimeoutMs: HANG_GUARD_MS });
  hub = await startServer({ dataDir: hubDir, env: hostEnv(HUB_TAG), readyTimeoutMs: HANG_GUARD_MS });
  hubInstanceId = await readInstanceId(hub);
  boxInstanceId = await readInstanceId(box);
  assert.notEqual(hubInstanceId, boxInstanceId, 'the hub and the box are distinct machines');
  configureRemotePair({ hangGuardMs: HANG_GUARD_MS, wsUrl: `ws://127.0.0.1:${hub.port}`, boxInstanceId });

  // The REAL pin, exactly as the two-instance fixture does.
  const registered = await api(hub, 'POST', '/api/machines', { url: box.url, displayName: 'Box A' });
  assert.equal(registered.status, 200, `POST /api/machines: ${registered.status} ${registered.text.slice(0, 400)}`);
  assert.equal(registered.body.machine.instanceId, boxInstanceId);

  // The source file lives under a TEMP ROOT (os.tmpdir() root — the incident's own staging
  // place), never inside CTM's data dir.
  sourcePath = path.join(tmpRoot, 'wp1-source.bin');
  payload = crypto.randomBytes(PAYLOAD_BYTES);
  fs.writeFileSync(sourcePath, payload);
});

after(async () => {
  for (const server of [box, hub]) {
    if (!server) continue;
    try {
      await server.stop();
    } catch {
      // expected: best-effort teardown
    }
  }
  box = null;
  hub = null;
  if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true });
});

test('a 1 MiB file crosses the lane into the HUB\'s hub-inbox once the exec tier is granted', async (t) => {
  // The caller session lives on the BOX and is mirrored on the hub — created through the hub
  // relay, which is also what opens the hub's CONTROL link to the box.
  const created = await createOnBox(t, liveCreateFrame({ id: CALLER_ID }), 'the box session the hub mirrors');
  assert.equal(created.frame.type, 'created', `the box created the caller session: ${JSON.stringify(created.frame)}`);
  callerSessionId = created.frame.id;
  await waitForBoxLink();

  // Deterministic starting point: this box asks (it is not trusted), so a pass below can only come
  // from the grant this test mints.
  const pinned = await api(hub, 'PUT', '/api/hub-bridge/trust', { machines: { [boxInstanceId]: 'ask' } });
  assert.equal(pinned.status, 200, `PUT /api/hub-bridge/trust: ${pinned.status} ${pinned.text.slice(0, 400)}`);
  assert.equal(pinned.body.machines[boxInstanceId], 'ask');

  // (1) WITHOUT a grant: the refusal names the tier the user must approve. The box driver sends its
  // first chunk, sees the refusal, aborts once and returns that refusal unchanged.
  const refused = await putOnBox({ callerSessionId, sourcePath, name: PUT_NAME });
  assert.equal(refused.status, 200, `a bridge refusal is data with HTTP 200: ${refused.status} ${refused.text.slice(0, 400)}`);
  assert.equal(refused.body.ok, false, `the put must be refused while ungranted: ${JSON.stringify(refused.body)}`);
  assert.equal(refused.body.error.code, 'hub_grant_required');
  assert.equal(refused.body.error.tier, 'exec', 'the hint names the exec tier');
  assert.equal(fs.existsSync(path.join(hubDir, 'hub-inbox', callerSessionId, PUT_NAME)), false, 'nothing landed while ungranted');

  //  ONE answer from the hub user, for THIS caller session.
  const minted = await api(hub, 'POST', '/api/hub-bridge/grants', {
    machineId: boxInstanceId,
    callerSessionId,
    tier: 'exec',
    ttlSec: 3600,
  });
  assert.equal(minted.status, 200, `POST /api/hub-bridge/grants: ${minted.status} ${minted.text.slice(0, 400)}`);
  assert.equal(minted.body.ok, true);
  assert.equal(minted.body.grant.tier, 'exec');

  // (3) The put now runs the whole way: 7 chunks + commit over the real lane, into the HUB's inbox.
  const sent = await putOnBox({ callerSessionId, sourcePath, name: PUT_NAME });
  assert.equal(sent.status, 200, `POST /api/hub-bridge/put: ${sent.status} ${sent.text.slice(0, 400)}`);
  assert.equal(sent.body.ok, true, `the put failed: ${JSON.stringify(sent.body).slice(0, 600)}`);
  const result = sent.body.result;
  const expectedPath = path.join(hubDir, 'hub-inbox', callerSessionId, PUT_NAME);
  assert.equal(result.path, expectedPath, 'the file landed in the HUB data dir\'s own inbox');
  assert.equal(result.bytes, PAYLOAD_BYTES);
  assert.equal(result.sha256, crypto.createHash('sha256').update(payload).digest('hex'));
  assert.equal(result.chunks, EXPECTED_CHUNKS, `${PAYLOAD_BYTES} B is ${EXPECTED_CHUNKS} chunks`);
  assert.equal(result.machine, '', 'no machine was named, so the result says so');

  // The bytes really are there, and mode holds (0o600 — never a group/world-readable file).
  const onDisk = fs.readFileSync(result.path);
  assert.equal(crypto.createHash('sha256').update(onDisk).digest('hex'), result.sha256, 'the hub\'s copy hashes the same');
  assert.deepEqual(onDisk, payload, 'byte for byte');
  assert.equal(fs.statSync(result.path).mode & 0o777, 0o600, 'the received file is 0o600');
  // The part file is gone — the commit renamed it, it was not copied.
  assert.deepEqual(fs.readdirSync(path.dirname(result.path)), [PUT_NAME], 'no .put-*.part left behind');

  // Negative: a DIFFERENT caller session of the same machine is still ungranted.
  const otherCaller = await createOnBox(t, liveCreateFrame({ id: 'wp1put-other-0000-0000-000000000002' }), 'a second box session');
  const otherRefused = await putOnBox({ callerSessionId: otherCaller.frame.id, sourcePath, name: 'other.bin' });
  assert.equal(otherRefused.body.ok, false, 'the grant is per caller session');
  assert.equal(otherRefused.body.error.code, 'hub_grant_required');

  // Reset the grant so nothing this test set is inherited.
  const revoked = await api(hub, 'DELETE', '/api/hub-bridge/grants', { machineId: boxInstanceId, callerSessionId });
  assert.equal(revoked.status, 200, `DELETE /api/hub-bridge/grants: ${revoked.status} ${revoked.text.slice(0, 400)}`);
  assert.equal(revoked.body.removed, 1);
});

test('POST /api/hub-bridge/put is the same loopback-only admin row as /call (and no peerControl)', async () => {
  const rule = getHttpAuthRule('POST', '/api/hub-bridge/put');
  const callRule = getHttpAuthRule('POST', '/api/hub-bridge/call');
  assert.ok(rule, 'the put route must have an auth rule');
  assert.equal(rule.kind, 'http');
  assert.equal(rule.method, 'POST');
  assert.equal(rule.exact, true);
  assert.equal(rule.scope, 'admin');
  assert.equal(rule.mutation, true);
  assert.equal(rule.stepUp, 'never');
  assert.equal(rule.loopbackOnly, true, 'only a LOCAL box process may drive the lane');
  assert.ok(!rule.peerControl, 'a paired hub must never read this box\'s files through the peer bearer');
  // The ONLY field that differs from its /call sibling is the path it is pinned to.
  assert.deepEqual({ ...rule, path: null }, { ...callRule, path: null }, 'the tuple is /call\'s, field for field');

  // The rule layer refuses before any handler runs.
  assert.equal(authorize({ authenticated: false, scopes: new Set() }, rule).status, 401);
  const peer = { authenticated: true, isLoopback: false, scopes: new Set(['sync', 'peer-control']) };
  const refusedPeer = authorize(peer, rule, { enforceStepUp: true });
  assert.equal(refusedPeer.ok, false, 'the peer bearer is refused');
  assert.equal(refusedPeer.status, 403);
  assert.equal(refusedPeer.code, 'loopback_only');
  // Even a full `admin` token is not enough off-loopback: the row is loopback-only.
  const remoteAdmin = { authenticated: true, isLoopback: false, scopes: new Set(['read', 'respond', 'create', 'admin', 'sync']) };
  assert.equal(authorize(remoteAdmin, rule, { enforceStepUp: true }).code, 'loopback_only');

  // ...and the real gate agrees on the wire: the box's own peer bearer cannot POST here.
  const peerName = 'wp1-put-peer-denied.bin';
  const peerPost = await new Promise((resolve, reject) => {
    const body = Buffer.from(JSON.stringify({ callerSessionId: CALLER_ID, sourcePath, name: peerName }));
    const req = http.request(`${box.url}/api/hub-bridge/put`, {
      method: 'POST',
      agent: false,
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': body.length,
        Authorization: `Bearer ${boxPeerToken}`,
        'X-CTM-Sync-Peer': BOX_TAG,
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end(body);
  });
  assert.equal(peerPost.status, 403, `a peer bearer must not reach the put handler: ${peerPost.text.slice(0, 300)}`);
  assert.match(peerPost.text, /loopback_only|insufficient_scope/);
  // Nothing was written anywhere for the refused request.
  assert.equal(fs.existsSync(path.join(hubDir, 'hub-inbox', CALLER_ID, peerName)), false);
});
