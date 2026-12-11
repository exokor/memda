'use strict';

// The relayable op `presence.read` — its registration (local op + relay form), its tier, and the contract that it
// answers the SAME body the route answers (one builder: lib/api/owner-presence.js#buildBody).
//
// Hermetic: a fake op registry, a fake forward leg and a fake clock. No socket, no port, no DB.

const test = require('node:test');
const assert = require('node:assert/strict');

const hubBridge = require('../lib/hub-bridge');
const { registerHostOps, registerRelayOps, createRelayOp } = require('../lib/hub-bridge-ops');
const route = require('../lib/api/owner-presence');
const runtime = require('../lib/owner-presence-runtime');

const T0 = 1_700_000_000_000;
const LOCAL_ID = 'laptop-a';
const TARGET_ID = 'desk-b';

const OWNER_LOOPBACK = Object.freeze({
  authenticated: true, isLoopback: true, source: 'loopback',
  scopes: new Set(['read', 'respond', 'create', 'admin', 'sync']), stepUpFresh: true,
});

function responseRecorder() {
  return {
    status: 0, headers: null, body: '',
    writeHead(status, headers) { this.status = status; this.headers = headers; },
    end(body) { this.body = String(body || ''); },
  };
}

/** The registration seam: a bridge that only records what was registered. */
function capturingBridge() {
  const registry = new Map();
  const fake = { registerOp: (name, def) => registry.set(name, def) };
  registerHostOps(fake, {});
  registerRelayOps(fake, { machineRows: () => [], access: { decideRelay: () => ({ allow: true }) } });
  return registry;
}

function configureRoute() {
  runtime._resetForTest();
  runtime.configure({
    now: () => T0,
    bootId: 'boot-test-op',
    selfIdentity: () => ({ instanceId: LOCAL_ID, displayName: 'laptop-a' }),
  });
  route._resetForTest();
  route.configure({ registryRows: () => [{ instanceId: LOCAL_ID, displayName: 'laptop-a' }] });
}

function teardown() {
  route._resetForTest();
  runtime._resetForTest();
}

test('presence.read: local op and relay form are both registered at tier read, relayable, not machine-scoped', () => {
  const registry = capturingBridge();
  assert.ok(registry.has('presence.read'), 'the local op is registered');
  assert.equal(registry.get('presence.read').tier, 'read');
  assert.ok(registry.has('relay.presence.read'), 'the relay form is registered');
  assert.equal(registry.get('relay.presence.read').tier, 'read');
  assert.notEqual(registry.get('relay.presence.read').machineScoped, true);
  assert.ok(hubBridge.RELAYABLE_OPS.includes('presence.read'), 'the local-origin lane can run it');
  // machineScoped is impossible for a tier-`read` op: lib/hub-bridge-access.js `decide()` refuses an
  // empty caller session for any tier but `none`, before it reads trust.
  assert.equal(hubBridge.MACHINE_SCOPED_RELAY_OPS.includes('presence.read'), false);
});

test('the local op answers exactly the route body (one shared builder, no duplication)', async (t) => {
  t.after(teardown);
  configureRoute();
  runtime.noteSocketInput({ clientId: 'sock-1', auth: OWNER_LOOPBACK });

  const registry = capturingBridge();
  const opBody = await registry.get('presence.read').run({});
  const res = responseRecorder();
  await route.handler({ method: 'GET', headers: {} }, res);
  assert.deepEqual(opBody, JSON.parse(res.body), 'the op body and the route body are equal');
  assert.equal(opBody.ok, true);
  assert.equal(opBody.observedBy.instanceId, LOCAL_ID);
  assert.equal(opBody.active.heardAgeMs, 0);
});

test('the relay form forwards to the named member and returns that member’s own view', async () => {
  const forwarded = [];
  const op = createRelayOp('presence.read', 'read', {
    machineRows: () => [{ instanceId: TARGET_ID, displayName: 'desk-b', enabled: true }],
    selfInstanceId: () => LOCAL_ID,
    forward: async (request) => {
      forwarded.push(request);
      return {
        ok: true,
        status: 200,
        text: JSON.stringify({ ok: true, result: { ok: true, observedBy: { instanceId: TARGET_ID, displayName: 'desk-b' } } }),
      };
    },
    access: { decideRelay: () => ({ allow: true }) },
    runLocalOp: async () => { throw new Error('this hub is not the target'); },
  });

  const body = await op.run({ target: 'desk-b', args: {} }, { machineInstanceId: LOCAL_ID, callerSessionId: 'sess-1' });
  assert.equal(forwarded.length, 1, 'the relay leg was used, not a local run');
  assert.equal(forwarded[0].pathname, '/api/hub-bridge/relay');
  assert.equal(JSON.parse(forwarded[0].body).op, 'presence.read');
  assert.deepEqual(body, { ok: true, observedBy: { instanceId: TARGET_ID, displayName: 'desk-b' } });
});

test('the relay form refuses a target-less call (the local op is the caller’s own machine)', async () => {
  const op = createRelayOp('presence.read', 'read', {
    machineRows: () => [],
    selfInstanceId: () => LOCAL_ID,
    forward: async () => { throw new Error('never forwarded'); },
    access: { decideRelay: () => ({ allow: true }) },
    runLocalOp: async () => { throw new Error('never run locally'); },
  });
  await assert.rejects(() => op.run({ args: {} }, { machineInstanceId: LOCAL_ID, callerSessionId: 'sess-1' }),
    (error) => error.code === 'bad_request');
});
