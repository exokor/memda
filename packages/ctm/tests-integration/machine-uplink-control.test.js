'use strict';

// The "Owner drops the uplink" flow: the owner's
// drop / relink route, POST /api/machine-self/uplink.
//
// TWO PROOFS IN ONE FILE:
//
//  1. THROUGH THE REAL WALL (a real spawned CTM, tests/helpers/server-fixture.js). A fresh box is not
//     a pool member, so the route answers 409 `no_uplink` — and the fact that it answers at all proves
//     the route is registered, the loopback owner clears the auth wall, and the handler runs. The same
//     call with a bad action answers 400 BEFORE the membership read, and GET /api/machine-self carries
//     `uplinkSuspendedUntil: null`.
//
//  2. THE HANDLER CONTRACT over the REAL state machines. `deps.uplink`/`deps.mesh` are real
//     `createPoolUplink` / `createPoolLinkMesh` instances (fake dialer, mutable clock, fake timer — no
//     socket), so a 200 `linked`/`suspendedUntil` answer is computed from the shipped state machine,
//     not a stub. This is an in-process two-role proof in place of a dev pair: the
//     member's real uplink + real mesh, driven by the real handler.
//
// @test-inputs: ../lib/api/machine-uplink-control.js ../lib/pool-uplink.js ../lib/pool-link-mesh.js
//               ../lib/api/machine-pool/parts/01-refuse-non.js ../lib/auth-rate-limit.js
//               ../tests/helpers/server-fixture.js

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const { hangGuardMsFor } = require('../../../tools/wait-for');
const { startServer } = require('../tests/helpers/server-fixture');
const { handleUplinkPost, DEFAULT_HOLD_MS, MAX_HOLD_MS } = require('../lib/api/machine-uplink-control');
const { createPoolUplink } = require('../lib/pool-uplink');
const { createPoolLinkMesh } = require('../lib/pool-link-mesh');

const HANG_GUARD_MS = hangGuardMsFor(__filename);
const KIND_OPTOUT = {
  CTM_SYNC_SETTINGS_ENABLED: '0',
  CTM_SYNC_SESSIONS_ENABLED: '0',
  CTM_SYNC_POLL_INTERVAL_MS: '600000',
};

// ── 1. through the real wall ────────────────────────────────────────────────────────────────────

let tmpRoot = '';
let box = null;

function api(method, pathname, body) {
  const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
  const headers = {};
  if (payload !== null) {
    headers['Content-Type'] = 'application/json';
    headers['Content-Length'] = payload.length;
  }
  return new Promise((resolve, reject) => {
    const req = http.request(`${box.url}${pathname}`, { method, agent: false, headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { json = null; } // expected: a non-JSON body is asserted on as text
        resolve({ status: res.statusCode, text, json });
      });
    });
    req.on('error', reject);
    req.end(payload === null ? undefined : payload);
  });
}

before(async () => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-uplink-ctl-'));
  const dir = path.join(tmpRoot, 'box');
  const home = path.join(dir, 'home');
  fs.mkdirSync(home, { recursive: true });
  const server = await startServer({
    dataDir: dir,
    readyTimeoutMs: HANG_GUARD_MS,
    env: () => ({
      CTM_SYNC_PEER_TOKEN: '',
      CTM_SYNC_PEER_TOKENS: '',
      CTM_INSTANCE_ID: '',
      CTM_INSTANCE_TAG: 'uplink-ctl-test',
      HOME: home,
      ...KIND_OPTOUT,
    }),
  });
  box = { dir, url: server.url, server };
});

after(async () => {
  if (box && box.server) await box.server.stop();
  if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true });
});

test('real wall: a non-member box answers 409 no_uplink, and the route is live', async () => {
  const dropped = await api('POST', '/api/machine-self/uplink', { action: 'drop' });
  assert.equal(dropped.status, 409, `expected no_uplink, got ${dropped.status} ${dropped.text.slice(0, 200)}`);
  assert.equal(dropped.json && dropped.json.ok, false);
  assert.equal(dropped.json && dropped.json.code, 'no_uplink');

  const relinked = await api('POST', '/api/machine-self/uplink', { action: 'relink' });
  assert.equal(relinked.status, 409, 'a box with no uplink answers 409 for relink too');
});

test('real wall: action validation runs BEFORE the membership read', async () => {
  const bogus = await api('POST', '/api/machine-self/uplink', { action: 'detonate' });
  assert.equal(bogus.status, 400, `expected bad_action, got ${bogus.status} ${bogus.text.slice(0, 200)}`);
  assert.equal(bogus.json && bogus.json.code, 'bad_action');

  const missing = await api('POST', '/api/machine-self/uplink', {});
  assert.equal(missing.status, 400, 'no action is a bad action, never a silent drop');
});

test('real wall: GET /api/machine-self carries uplinkSuspendedUntil (null when not dropped)', async () => {
  const res = await api('GET', '/api/machine-self');
  assert.equal(res.status, 200, res.text.slice(0, 200));
  assert.equal(res.json && res.json.ok, true);
  assert.ok('uplinkSuspendedUntil' in res.json, 'the field must be present next to the other link fields');
  assert.equal(res.json.uplinkSuspendedUntil, null, 'nothing is dropped on a fresh box');
  assert.equal(res.json.isolated, false, 'and the box is not isolated');
});

// ── 2. the handler over the real state machines ─────────────────────────────────────────────────

/** A response recorder with the `writeHead`/`end` shape the machine-pool `_send` uses. */
function makeRes() {
  return {
    status: 0,
    json: null,
    writeHead(status) { this.status = status; },
    end(body) { try { this.json = JSON.parse(body); } catch { this.json = null; } },
  };
}

const OWNER = Object.freeze({ authenticated: true, isLoopback: true, source: 'loopback' });
const DEVICE_OWNER = Object.freeze({ authenticated: true, isLoopback: false, source: 'device-token' });
const STRANGER = Object.freeze({ authenticated: true, isLoopback: false, source: 'reach' });

/** A real uplink + real mesh over a fake dialer/clock, the way tests/pool-uplink-suspend.test.js builds them. */
function makeMachines({ withCoordinator = true } = {}) {
  let live = false;
  const calls = { upStart: 0, upStop: 0, meshStart: 0, meshStop: 0 };
  const clock = { t: 1_000_000 };
  const uplink = createPoolUplink({
    enabled: true,
    outboundOnly: () => true,
    assignment: () => (withCoordinator
      ? { coordinatorId: 'ctm-coord', selfId: 'ctm-self', urls: ['http://coord.example.test:3456'] }
      : null),
    probeReader: () => null,
    lanReader: () => false,
    dialer: {
      start: () => { calls.upStart += 1; live = true; },
      stop: () => { calls.upStop += 1; live = false; },
      isLive: () => live,
      status: () => (live ? [{ id: 'pool-link', state: 'connected' }] : []),
    },
    logger: null,
    now: () => clock.t,
    setInterval: () => ({ unref() {} }),
    clearInterval: () => {},
  });
  const mesh = createPoolLinkMesh({
    now: () => clock.t,
    outboundOnly: () => true,
    selfId: () => 'ctm-self',
    coordinatorId: () => 'ctm-coord',
    roster: () => [{ instanceId: 'ctm-peer', displayName: 'p', url: '', urls: [], peer: { relayOrigins: ['https://p.r.example.test'] } }],
    dialerFactory: () => ({
      start: () => { calls.meshStart += 1; },
      stop: () => { calls.meshStop += 1; },
      isLive: () => true,
      status: () => [{ id: 'peer-link', state: 'connected' }],
    }),
    logger: null,
    setInterval: () => ({ unref() {} }),
    clearInterval: () => {},
  });
  return { uplink, mesh, calls, clock };
}

/** Call the real handler with an injected body reader and the given auth context. */
async function callHandler({ auth = OWNER, body = {}, machines, uplink, mesh, readJson } = {}) {
  const res = makeRes();
  const req = { ctmAuth: auth, method: 'POST' };
  await handleUplinkPost(req, res, {
    send: (r, status, payload) => { r.writeHead(status); r.end(JSON.stringify(payload)); },
    readJson: readJson || (() => Promise.resolve(body)),
    uplink: uplink !== undefined ? uplink : (machines && machines.uplink),
    mesh: mesh !== undefined ? mesh : (machines && machines.mesh),
  });
  return res;
}

test('handler: the loopback owner drops the uplink — 200, the loop stops, the window is reported', async () => {
  const machines = makeMachines();
  machines.uplink.start(); // arms the tick and dials once (outbound-only ⇒ first tick dials)
  machines.mesh.reconcile();
  assert.equal(machines.uplink.status().hasCoordinator, true);
  assert.equal(machines.uplink.status().dialer[0].state, 'connected', 'linked before the drop');

  const res = await callHandler({ machines, body: { action: 'drop', holdMs: 45_000 } });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  assert.equal(res.json.ok, true);
  assert.equal(res.json.linked, false, 'the drop closed the loop, so nothing is linked');
  assert.equal(res.json.suspendedUntil, machines.clock.t + 45_000);

  // The real machine is genuinely suspended: a tick dials nothing, and the mesh link is gone.
  const startsBefore = machines.calls.upStart;
  assert.equal(machines.uplink.tick(), 'suspended');
  assert.equal(machines.calls.upStart, startsBefore, 'no tick while dropped may dial');
  assert.equal(machines.uplink.status().suspended, true);
  assert.equal(machines.mesh.status().length, 0, 'the mesh half of the drop tore the peer link down');
  assert.equal(machines.calls.meshStop, 1);
});

test('handler: relink ends the window at once — 200 and the loop comes back', async () => {
  const machines = makeMachines();
  machines.uplink.start();
  await callHandler({ machines, body: { action: 'drop', holdMs: MAX_HOLD_MS } });
  assert.equal(machines.uplink.isSuspended(), true);

  const res = await callHandler({ machines, body: { action: 'relink' } });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  assert.equal(res.json.ok, true);
  assert.equal(res.json.suspendedUntil, null, 'nothing is suspended after relink');
  assert.equal(machines.uplink.isSuspended(), false);
  // The armed relink dialled immediately, so the status reads linked again.
  assert.equal(res.json.linked, true);
  assert.equal(machines.uplink.status().dialer[0].state, 'connected');
});

test('handler: a device-token owner principal (not loopback) is admitted — the same gate as machine-self', async () => {
  const machines = makeMachines();
  machines.uplink.start();
  const res = await callHandler({ machines, auth: DEVICE_OWNER, body: { action: 'drop', holdMs: 1000 } });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  assert.equal(res.json.suspendedUntil, machines.clock.t + 1000);
});

test('handler: a non-owner is refused 403 owner_only and the machine is untouched', async () => {
  const machines = makeMachines();
  machines.uplink.start();
  const res = await callHandler({ machines, auth: STRANGER, body: { action: 'drop', holdMs: 1000 } });
  assert.equal(res.status, 403, JSON.stringify(res.json));
  assert.equal(res.json.code, 'owner_only');
  assert.equal(machines.uplink.isSuspended(), false, 'a refused caller never reaches the machine');
  assert.equal(machines.uplink.status().dialer[0].state, 'connected');

  // An unauthenticated caller is refused the same way.
  const anon = await callHandler({ machines, auth: { authenticated: false, isLoopback: false }, body: { action: 'drop' } });
  assert.equal(anon.status, 403);
  assert.equal(anon.json.code, 'owner_only');
});

test('handler: a box with no uplink answers 409 no_uplink for both actions', async () => {
  const machines = makeMachines({ withCoordinator: false });
  machines.uplink.start(); // armed, but the plan names no coordinator ⇒ not a member
  for (const action of ['drop', 'relink']) {
    const res = await callHandler({ machines, body: { action } });
    assert.equal(res.status, 409, `${action}: ${JSON.stringify(res.json)}`);
    assert.equal(res.json.code, 'no_uplink');
  }

  // A never-started uplink (not armed) is also not a member.
  const fresh = makeMachines();
  const res = await callHandler({ machines: fresh, body: { action: 'drop' } });
  assert.equal(res.status, 409);
});

test('handler: holdMs is clamped — the default, the ceiling, zero, and junk', async () => {
  const machines = makeMachines();
  machines.uplink.start();

  const cases = [
    [undefined, DEFAULT_HOLD_MS],
    [null, DEFAULT_HOLD_MS],
    ['soon', DEFAULT_HOLD_MS],
    [10 ** 9, MAX_HOLD_MS],
    [1234, 1234],
    // A zero/negative window is a real, bounded answer: not suspended, so the field reads null (the
    // same spelling GET /api/machine-self uses for "not dropped").
    [-1, null],
    [0, null],
  ];
  for (const [holdMs, expected] of cases) {
    const res = await callHandler({ machines, body: { action: 'drop', holdMs } });
    assert.equal(res.status, 200, JSON.stringify(res.json));
    const want = expected === null ? null : machines.clock.t + expected;
    assert.equal(res.json.suspendedUntil, want, `holdMs ${JSON.stringify(holdMs)}`);
  }
  assert.equal(DEFAULT_HOLD_MS, 30_000);
  assert.equal(MAX_HOLD_MS, 600_000);
});

test('handler: drop and relink are idempotent, and a bad action never touches the machine', async () => {
  const machines = makeMachines();
  machines.uplink.start();

  const first = await callHandler({ machines, body: { action: 'drop', holdMs: 10_000 } });
  machines.clock.t += 5_000;
  const second = await callHandler({ machines, body: { action: 'drop', holdMs: 10_000 } });
  assert.equal(second.json.suspendedUntil, first.json.suspendedUntil + 5_000, 'a second drop moves the window');

  const relink = await callHandler({ machines, body: { action: 'relink' } });
  assert.equal(relink.status, 200);
  const relinkAgain = await callHandler({ machines, body: { action: 'relink' } });
  assert.equal(relinkAgain.status, 200, 'a redundant relink is a harmless no-op');

  const bad = await callHandler({ machines, body: { action: 'stop' } });
  assert.equal(bad.status, 400);
  assert.equal(bad.json.code, 'bad_action');
});

test('handler: an unparsable body is a 400 invalid_json, never a 500', async () => {
  const machines = makeMachines();
  const res = await callHandler({
    machines,
    readJson: () => Promise.reject(Object.assign(new Error('bad json'), { code: 'invalid_json' })),
  });
  assert.equal(res.status, 400);
  assert.equal(res.json.code, 'invalid_json');
});

test('handler: the peer reader’s other failures keep lib/peer-sign.js’s own status map', async () => {
  // `handleUplinkPost` maps a read failure through `peer-sign.peerBodyReadFailure`: a proven principal
  // whose bytes disagree with its signed digest is 401, an oversized body 413, everything else 400.
  const cases = [
    ['peer_digest_mismatch', 401, 'peer_digest_mismatch'],
    ['request_too_large', 413, 'request_too_large'],
    ['anything_else', 400, 'invalid_json'],
  ];
  for (const [code, status, expected] of cases) {
    const machines = makeMachines();
    const res = await callHandler({
      machines,
      readJson: () => Promise.reject(Object.assign(new Error(code), { code })),
    });
    assert.equal(res.status, status, `${code} ⇒ status`);
    assert.equal(res.json.code, expected, `${code} ⇒ code`);
    assert.equal(res.json.ok, false);
    assert.equal(machines.uplink.isSuspended(), false, `${code}: a refused body never reaches the machine`);
  }
});

test('handler: action only sets and clears the candidate-kind filter, owner only', async () => {
  const machines = makeMachines();
  machines.uplink.start();
  const set = await callHandler({ machines, body: { action: 'only', kinds: ['relay', 'alias', 'nonsense'] } });
  assert.equal(set.status, 200, JSON.stringify(set.json));
  assert.deepEqual(set.json.onlyKinds, ['relay', 'alias']);
  assert.deepEqual(machines.uplink.status().onlyKinds, ['relay', 'alias']);
  const cleared = await callHandler({ machines, body: { action: 'only' } });
  assert.equal(cleared.json.onlyKinds, null);
  const refused = await callHandler({ machines, auth: { authenticated: true, isLoopback: false, source: 'bearer' }, body: { action: 'only', kinds: ['relay'] } });
  assert.equal(refused.status, 403);
});
