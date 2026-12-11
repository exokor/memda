'use strict';

// tests/pool-uplink-self-id.test.js — the uplink's own self id:
//
// The pool uplink announced and attached under an env-derived placeholder id
// (`ctm-unknown-host-3456`) because lib/pool-uplink-boot.js passed no `selfId` and
// lib/pool-uplink.js's default built one from `$HOSTNAME` (which launchd never sets). The
// coordinator then filed the link under that id, could not find it by the member's REAL id, and every
// population push to the member failed.
//
// The uplink announces and attaches under `S.populationSelfInstanceId()` — the same function
// its `assignment()` reader already reports as `selfId`.
// `createPoolDialer` has NO environment-derived default. With no usable `deps.selfId` (empty, or
// matching `/^ctm-unknown-host-/`), `start()` returns false, opens no socket, sends no announce, and
// records `lastError: 'no_self_id'`.
//
// @test-inputs: ../lib/pool-uplink.js ../lib/pool-uplink-boot.js ../lib/reach-dialer.js

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

const poolUplinkModule = require('../lib/pool-uplink');

const POOL_TOKEN = 'ctmpool1_selfidtest.dGVzdC1zZWNyZXQtMDE';

/** The upgrade `lib/reach-dialer.js` opens, recorded: `last()` is the most recent one. */
function dialRig() {
  const opened = [];
  class FakeWebSocket extends EventEmitter {
    constructor(url, options) {
      super();
      this.url = url;
      this.options = options;
      opened.push(this);
    }
    close() { /* the rig never re-opens a closed loop */ }
    ping() { /* the fake never answers a pong — this file never reaches a ping tick */ }
  }
  const inert = () => ({ close() { /* no session to tear down */ } });
  return { opened, FakeWebSocket, inert, last: () => opened[opened.length - 1] };
}

// ── The dialer carries ONE id — the caller's `selfId` — on the announce and the attach ─────

test('the announce body, the announce header and the attach header all name the dialer’s id', async () => {
  const rig = dialRig();
  const announces = [];
  const dialer = poolUplinkModule.createPoolDialer({
    credential: () => POOL_TOKEN,
    selfId: () => 'ctm-test-a-3456',
    selfName: () => 'Box A',
    fetchImpl: async (url, options) => {
      announces.push({ url, options, body: JSON.parse(options.body) });
      return { status: 200 };
    },
    WebSocketImpl: rig.FakeWebSocket,
    createWebSocketStream: rig.inert,
    serveLink: rig.inert,
  });

  assert.notEqual(dialer.start({ urls: ['http://coord:6600'], coordinatorId: 'coord' }), false,
    'a dialer with an id dials');

  // The attach upgrade header.
  assert.equal(rig.last().options.headers['x-ctm-sync-peer'], 'ctm-test-a-3456',
    'the attach names the dialer’s id');
  assert.equal(rig.last().url, 'ws://coord:6600/api/reach/attach');

  // The announce (fire-and-forget) — flush a microtask so its fetch has run.
  await Promise.resolve();
  assert.equal(announces.length, 1, 'the announce landed');
  assert.equal(announces[0].url, 'http://coord:6600/api/reach/links', 'POST /api/reach/links creates the row');
  assert.equal(announces[0].body.grantorInstanceId, 'ctm-test-a-3456', 'the announce BODY names the id');
  assert.equal(announces[0].options.headers['x-ctm-sync-peer'], 'ctm-test-a-3456', 'and so does the announce HEADER');
  assert.equal(announces[0].body.grantorName, 'Box A');
  assert.equal(announces[0].options.headers.authorization, `Bearer ${POOL_TOKEN}`);
  // …and never the placeholder the bug produced.
  assert.equal(JSON.stringify(announces[0].body).includes('unknown-host'), false);
});

test('pool-uplink-boot.js wires the dialer’s selfId to S.populationSelfInstanceId()', async () => {
  // The boot module is unit-loadable with its three collaborators stubbed in require.cache, exactly as
  // tests/machines-reach.test.js does (the shipped module runs; nothing about the boot ladder is
  // touched). The uplink module is stubbed so its `createPoolDialer` captures the deps it is handed.
  const fs = require('node:fs');
  const path = require('node:path');
  const boxPath = require.resolve('../lib/hub-bridge-box');
  const meshPath = require.resolve('../lib/hub-bridge-mesh');
  const uplinkPath = require.resolve('../lib/pool-uplink');

  let capturedDialerDeps = null;
  const uplinkStub = {
    start: () => true,
    stop: () => {},
    createPoolDialer: (deps) => { capturedDialerDeps = deps; return deps; },
  };
  const S = {
    populationConfiguration: {
      currentPopulationConfiguration: () => ({ configured: true, assignment: { poolId: 'p', coordinatorIds: ['coord'] } }),
      activePoolId: () => 'p',
    },
    populationSelfInstanceId: () => 'ctm-test-a-3456',
    machineRegistry: { listMachines: () => ({ machines: [{ instanceId: 'coord', urls: ['http://coord:6600'] }] }) },
    _listenerServers: [],
    _ctmStartTime: 0,
  };
  const saved = { box: require.cache[boxPath], mesh: require.cache[meshPath], uplink: require.cache[uplinkPath] };
  require.cache[boxPath] = { id: boxPath, filename: boxPath, loaded: true, exports: { isEnabled: () => false, hubLinkKinds: () => ({}) } };
  require.cache[meshPath] = { id: meshPath, filename: meshPath, loaded: true, exports: { MESH_INTERVAL_MS: 30_000 } };
  require.cache[uplinkPath] = { id: uplinkPath, filename: uplinkPath, loaded: true, exports: uplinkStub };
  try {
    require('../lib/pool-uplink-boot').startPoolUplinkAtBoot(S, {
      refreshSession: { _buildInstanceManifest: () => ({ executionHost: { displayName: 'Box A' } }) },
      reachApi: { _defaultSelfIdentity: () => ({ instanceId: 'ctm-test-a-3456', displayName: 'Fallback' }) },
      now: () => 0,
    });
  } finally {
    for (const [id, previous] of [[boxPath, saved.box], [meshPath, saved.mesh], [uplinkPath, saved.uplink]]) {
      if (previous) require.cache[id] = previous;
      else delete require.cache[id];
    }
  }

  assert.ok(capturedDialerDeps, 'boot built the dialer with createPoolDialer');
  assert.equal(typeof capturedDialerDeps.selfId, 'function', 'boot PASSES a selfId (it used to pass none)');
  assert.equal(capturedDialerDeps.selfId(), 'ctm-test-a-3456',
    'and it returns S.populationSelfInstanceId() — the same source its assignment() reader uses');
  // A source-level cross-check (the stub above proves the WIRING; this proves nothing else crept in).
  const bootSrc = fs.readFileSync(path.join(__dirname, '..', 'lib', 'pool-uplink-boot.js'), 'utf8');
  assert.match(bootSrc, /selfId:\s*\(\)\s*=>\s*S\.populationSelfInstanceId\(\)/,
    'the boot source passes selfId: () => S.populationSelfInstanceId()');
});

// ── No id (or the placeholder) ⇒ refuse — no socket, no announce, `no_self_id` ────────────

test('createPoolDialer with no selfId refuses to start (no fetch, no dial, no_self_id)', async () => {
  const rig = dialRig();
  let fetched = 0;
  const dialer = poolUplinkModule.createPoolDialer({
    credential: () => POOL_TOKEN,
    fetchImpl: async () => { fetched += 1; return { status: 200 }; },
    WebSocketImpl: rig.FakeWebSocket,
    createWebSocketStream: rig.inert,
    serveLink: rig.inert,
  });

  assert.equal(dialer.start({ urls: ['http://x'], coordinatorId: 'c' }), false, 'start() returns false');
  await Promise.resolve();
  assert.equal(fetched, 0, 'no announce fetch');
  assert.equal(rig.opened.length, 0, 'no attach socket');
  assert.equal(dialer.lastError(), 'no_self_id', 'the dialer names WHY it did not start');
});

test('a selfId that resolves to the env placeholder is refused the same way', async () => {
  const rig = dialRig();
  let fetched = 0;
  const dialer = poolUplinkModule.createPoolDialer({
    credential: () => POOL_TOKEN,
    selfId: () => 'ctm-unknown-host-3456',
    fetchImpl: async () => { fetched += 1; return { status: 200 }; },
    WebSocketImpl: rig.FakeWebSocket,
    createWebSocketStream: rig.inert,
    serveLink: rig.inert,
  });

  assert.equal(dialer.start({ urls: ['http://x'], coordinatorId: 'c' }), false, 'start() returns false');
  await Promise.resolve();
  assert.equal(fetched, 0, 'no announce fetch');
  assert.equal(rig.opened.length, 0, 'no attach socket');
  assert.equal(dialer.lastError(), 'no_self_id', 'the placeholder is refused, never announced');
});

test('the refusal is not sticky — a real id on a later start dials', async () => {
  const rig = dialRig();
  let id = '';
  const dialer = poolUplinkModule.createPoolDialer({
    credential: () => POOL_TOKEN,
    selfId: () => id,
    fetchImpl: async () => ({ status: 200 }),
    WebSocketImpl: rig.FakeWebSocket,
    createWebSocketStream: rig.inert,
    serveLink: rig.inert,
  });

  assert.equal(dialer.start({ urls: ['http://x'], coordinatorId: 'c' }), false);
  assert.equal(dialer.lastError(), 'no_self_id');
  id = 'ctm-test-a-3456';
  assert.notEqual(dialer.start({ urls: ['http://x'], coordinatorId: 'c' }), false, 'a real id dials');
  assert.equal(dialer.lastError(), '', 'a live dial is not an error');
  assert.equal(rig.opened.length, 1, 'the attach opened once');
});
