'use strict';

// The fact off → every list, manifest and advertisement is byte-identical to today: on a box that never set
// `machine_self.outbound_only` (the default), listeners, advertisement and join all behave as they do
// on main. This file pins the in-process items; the real-child-CTM item lives in
// (tests-integration/outbound-only-default-off-process.test.js).
//
// Everything is injected / stubbed — no socket, no real DB, no devtunnel. Where a value is a literal
// on main (e.g. main's `GET /api/machine-self` returned exactly `{ ok, self }`) the literal is
// asserted; everywhere else the expected value is derived from the pre-change rule, not from the new
// module.
//
// @test-inputs: ../lib/outbound-only.js ../lib/env-flags.js ../lib/machine-self.js ../lib/server-config.js ../lib/server-listeners.js ../lib/lan-pairing-window.js ../lib/lan-listener.js ../lib/lan-direct-flag.js ../lib/microsoft-dev-tunnel-setup.js ../lib/microsoft-dev-tunnel-setup/part-01.js ../lib/api/setup-network.js ../lib/pool-uplink.js ../lib/pool-link-mesh.js ../lib/member-dial-candidates.js ../lib/instance-manifest.js ../lib/instance-identity-access.js ../lib/peer-identity.js ../lib/api/machine-pool.js ../lib/api/machine-pairing-requests.js ../lib/auth-rate-limit.js

const test = require('node:test');
const assert = require('node:assert/strict');

const { outboundOnlyInForce } = require('../lib/outbound-only');
const serverConfig = require('../lib/server-config');
const { applyOutboundOnlyBindPolicy, resolveOutboundOnlyBind, bindHostClass } = serverConfig;
const { buildCtmListenerConfigs } = require('../lib/server-listeners');
const machineSelf = require('../lib/machine-self');
const lanListener = require('../lib/lan-listener');
const lanWindow = require('../lib/lan-pairing-window');
const { lanDirectEnabled } = require('../lib/lan-direct-flag');
const devtunnel = require('../lib/microsoft-dev-tunnel-setup');
const setupNetwork = require('../lib/api/setup-network');
const { createPoolUplink } = require('../lib/pool-uplink');
const { createPoolLinkMesh } = require('../lib/pool-link-mesh');
const dial = require('../lib/member-dial-candidates');
const { buildInstanceManifest } = require('../lib/instance-manifest');
const identityAccess = require('../lib/instance-identity-access');
const peerIdentity = require('../lib/peer-identity');
const machinePoolApi = require('../lib/api/machine-pool');
const machinePairingRequests = require('../lib/api/machine-pairing-requests');

const TAILNET = '100.101.102.103';
const LOOPBACK = '127.0.0.1';
const TUNNEL_START = '/api/setup/network/microsoft-dev-tunnel/start';
const FP = 'a'.repeat(64);
const LAN_URL = 'https://192.0.2.5:3556';
const ORIGIN = 'https://m.example.test';
const SELF_ID = 'ctm-m-1';
// The cache row a box that never set the fact has — lib/machine-self.js's own default literal.
// main's cache default row (box-a main added the `loaded` read-settled flag, false until a store read settles)
const DEFAULT_ROW = { displayName: '', favorite: false, hidden: false, outboundOnly: false, updatedAt: 0, loaded: false };

/** Run `fn` with `process.env[name]` temporarily set, restoring it (absent stays absent). */
function withEnv(name, value, fn) {
  const prev = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
  try {
    return fn();
  } finally {
    if (prev === undefined) delete process.env[name];
    else process.env[name] = prev;
  }
}

/** Make the machine-self cache answer `row`; returns a restore fn. */
function stubMachineSelf(row) {
  const real = machineSelf.current;
  machineSelf.current = () => row;
  return () => { machineSelf.current = real; };
}

/** Drain the microtask queue + one macrotask, enough for a queued reconcile to settle. */
async function flush() {
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
  await new Promise((resolve) => setImmediate(resolve));
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
}

function fakeRes() {
  const chunks = [];
  const headers = {};
  return {
    statusCode: null,
    writeHead(status) { this.statusCode = status; },
    end(payload) { chunks.push(payload == null ? '' : String(payload)); },
    json() { return JSON.parse(chunks.join('')); },
    _headers: headers,
  };
}

const _realLanListeners = lanListener.currentLanListeners;
const _realIdentity = identityAccess.getInstanceIdentity;

test.after(() => {
  lanListener.currentLanListeners = _realLanListeners;
  identityAccess.getInstanceIdentity = _realIdentity;
  peerIdentity._setProbeFetchForTests(null);
  peerIdentity._setProbeSelfInstanceIdForTests(null);
  peerIdentity._resetForTests();
  machineSelf._resetForTests();
  serverConfig.noteOutboundOnlyBind(null);
});

// =================================================================================================
// Item 1 — the accessor is false with the fact unset, with outboundOnly:false, and under the kill
//          switch; and it never throws on an unreadable cache or flag map.
// =================================================================================================

test('item 1: outboundOnlyInForce() is false for the default cache row and for outboundOnly:false', () => {
  // The cache's OWN default (a box that never set the fact) — read through the real module.
  machineSelf._resetForTests();
  withEnv('CTM_OUTBOUND_ONLY_POLICY', undefined, () => {
    assert.equal(outboundOnlyInForce(), false, 'the cache default is not outbound-only');
    assert.deepEqual(machineSelf.current(), DEFAULT_ROW, 'the cache default is main’s literal row');
  });
  // And with the row spelled out, through the injected seam (no process.env dependency).
  assert.equal(outboundOnlyInForce({ machineSelf: { current: () => ({ outboundOnly: false }) }, env: {} }), false);
  assert.equal(outboundOnlyInForce({ machineSelf: { current: () => DEFAULT_ROW }, env: {} }), false);
});

test('item 1: the fact ON with CTM_OUTBOUND_ONLY_POLICY=0 (kill switch) is not in force', () => {
  assert.equal(
    outboundOnlyInForce({ machineSelf: { current: () => ({ outboundOnly: true }) }, env: { CTM_OUTBOUND_ONLY_POLICY: '0' } }),
    false,
    'the kill switch wins over a fact that is on',
  );
  // Positive control: the SAME row with the flag at its default IS in force, so the false above is
  // the kill switch and not a broken reader.
  assert.equal(
    outboundOnlyInForce({ machineSelf: { current: () => ({ outboundOnly: true }) }, env: {} }),
    true,
    'the fact on with the flag default is in force',
  );
});

test('item 1: outboundOnlyInForce() never throws on an unreadable cache or flag map', () => {
  const throwingCache = { current() { throw new Error('cache read failed'); } };
  assert.equal(outboundOnlyInForce({ machineSelf: throwingCache, env: {} }), false, 'a cache fault reads “not in force”');
  // An env map that throws on ANY key read must be swallowed too (the parser is the first read).
  const throwingEnv = new Proxy({}, { get() { throw new Error('env read failed'); } });
  assert.equal(
    outboundOnlyInForce({ machineSelf: { current: () => ({ outboundOnly: true }) }, env: throwingEnv }),
    false,
    'a flag-map fault reads “not in force”',
  );
});

// =================================================================================================
// Item 2 — listeners: the primary bind, the LAN window's shouldServe, the dev-tunnel refusal, and the
//          managed-tunnel desired-running rule are all today's when the fact is unset.
// =================================================================================================

test('item 2: the fact unset keeps the primary bind (a tailnet host is NOT downgraded, nothing logged)', () => {
  const lines = [];
  const decision = applyOutboundOnlyBindPolicy({
    host: TAILNET,
    outboundOnly: false,
    logger: { log: (message) => lines.push(String(message)) },
  });
  assert.deepEqual(decision, { host: TAILNET, downgraded: false, hostClass: 'tailnet' });
  assert.deepEqual(lines, [], 'no bind_downgraded_outbound_only line is logged');
  assert.equal(bindHostClass(TAILNET), 'tailnet');

  // The primary bind is exactly what the pre-change resolution gives for the ambient host.
  const ambient = serverConfig.HOST;
  assert.equal(resolveOutboundOnlyBind({ host: ambient, outboundOnly: false }).host, ambient, 'the resolved host is untouched');
  const configs = buildCtmListenerConfigs({ host: TAILNET, port: 3456, tlsEnabled: true, outboundOnly: false });
  assert.deepEqual(configs.map((listener) => listener.id), ['primary', 'loopback-http'], 'today’s two-listener shape');
  assert.equal(configs[0].host, TAILNET, 'the primary keeps the requested host');
});

test('item 2: the LAN window’s shouldServe is exactly lanDirectEnabled() && (hasPool || offersLive)', async () => {
  assert.equal(lanDirectEnabled(), true, 'the LAN-direct flag defaults on in this environment');
  const realCurrent = lanListener.currentLanListeners;
  const realStart = lanListener.startLanListeners;
  let live = [];
  lanListener.currentLanListeners = () => live;
  lanListener.startLanListeners = async () => {
    live = [{ ip: '192.0.2.5', port: 3556, url: LAN_URL, fingerprint: FP, spki: 'b'.repeat(64) }];
    return { stop: async () => { live = []; } };
  };
  const combos = [[true, true], [true, false], [false, true], [false, false]];
  try {
    for (const [hasPool, offersLive] of combos) {
      const window = lanWindow.createLanPairingWindow({
        handler: (req, res) => { res.writeHead(200); res.end('ok'); },
        hasPool: () => hasPool,
        offersLive: () => offersLive,
        outboundOnly: () => false, // the fact is unset
        subscribeOutboundOnly: () => () => {},
      });
      try {
        const expected = lanDirectEnabled() && (hasPool || offersLive);
        assert.equal((await window.reconcile()).serving, expected, `hasPool=${hasPool} offersLive=${offersLive}`);
      } finally {
        await window.close();
      }
    }
  } finally {
    lanListener.currentLanListeners = realCurrent;
    lanListener.startLanListeners = realStart;
  }
});

async function dispatchTunnelStart() {
  setupNetwork.configure({
    CONFIG_DIR: '/tmp/ctm-outbound-only-default-off-test',
    PORT: 3456,
    _readSetupJsonBody: async () => ({}),
  });
  const res = fakeRes();
  const handled = await setupNetwork.dispatchSetupNetwork(
    { method: 'POST', url: TUNNEL_START },
    res,
    new URL(`http://localhost${TUNNEL_START}`),
  );
  return { handled, res, payload: res.json() };
}

test('item 2: the dev-tunnel start route is not refused outbound_only_machine when the fact is unset', async () => {
  const savedFlag = process.env.CTM_OUTBOUND_ONLY_POLICY;
  delete process.env.CTM_OUTBOUND_ONLY_POLICY; // the flag at its default (on) — the fact is what decides
  const restore = stubMachineSelf({ outboundOnly: false });
  try {
    const { handled, res, payload } = await dispatchTunnelStart();
    assert.equal(handled, true, 'the start route handled the request');
    // The outbound-only refusal is a BARE 409 {error:'outbound_only_machine'}. With the fact unset a
    // later, PRE-EXISTING gate may still answer 409 — that is unrelated and carries its own
    // `code`/`app_auth` shape. What must NOT happen is our outbound-only refusal.
    assert.notEqual(payload && payload.error, 'outbound_only_machine', 'never the outbound-only refusal');
    if (res.statusCode === 409) assert.ok('code' in payload, 'a 409 here is the pre-existing gate, not ours');

    // Contrast: the fact ON with no kill switch answers the bare outbound-only refusal, proving the
    // guard exists and that the fact-off case above installed the pre-change behaviour.
    const on = stubMachineSelf({ outboundOnly: true });
    try {
      const second = await dispatchTunnelStart();
      assert.equal(second.res.statusCode, 409);
      assert.deepEqual(second.payload, { error: 'outbound_only_machine' });
    } finally {
      on();
    }
  } finally {
    restore();
    if (savedFlag === undefined) delete process.env.CTM_OUTBOUND_ONLY_POLICY;
    else process.env.CTM_OUTBOUND_ONLY_POLICY = savedFlag;
  }
});

test('item 2: managedTunnelDesiredRunning keeps today’s rule with the fact unset', () => {
  const restore = stubMachineSelf({ outboundOnly: false });
  try {
    withEnv('CTM_OUTBOUND_ONLY_POLICY', undefined, () => {
      assert.equal(devtunnel.managedTunnelDesiredRunning({ desired_running: true }), true);
      assert.equal(devtunnel.managedTunnelDesiredRunning({ desired_running: false }), false);
      assert.equal(devtunnel.managedTunnelDesiredRunning({ stopped_at: 1 }), false);
      assert.equal(devtunnel.managedTunnelDesiredRunning({ tunnel_id: 't', origin: 'https://x.devtunnels.ms' }), true);
      assert.equal(devtunnel.managedTunnelDesiredRunning({}), false);
    });
  } finally {
    restore();
  }
});

// =================================================================================================
// Item 3 — the uplink keeps today’s 2-tick start and LAN-stop rules, and the link mesh never starts.
// =================================================================================================

function dialerRig() {
  const calls = { start: [], stop: 0 };
  let live = false;
  return {
    calls,
    dialer: {
      start: (args) => { calls.start.push({ ...args }); live = true; },
      stop: () => { calls.stop += 1; live = false; },
      isLive: () => live,
      status: () => [],
    },
  };
}

test('item 3: the fact unset keeps the 2-tick unreachable start and the LAN-stop rule', () => {
  let reachable = false;
  const rig = dialerRig();
  const uplink = createPoolUplink({
    enabled: true,
    outboundOnly: () => false,
    assignment: () => ({ coordinatorId: 'ctm-coord', selfId: 'ctm-member', urls: ['http://coord.example.test:3456'] }),
    probeReader: () => ({ reachable }),
    lanReader: () => true,
    dialer: rig.dialer,
    logger: null,
    now: () => 1000,
  });
  assert.equal(uplink.tick(), 'waiting', 'tick 1: the unreachable rule has not yet seen 2 ticks');
  assert.equal(rig.calls.start.length, 0);
  assert.equal(uplink.tick(), 'dialing', 'tick 2: today’s 2-tick rule dials');
  assert.equal(rig.calls.start.length, 1);
  reachable = true;
  assert.equal(uplink.tick(), 'dialing', 'tick 3: one LAN tick, no stop yet');
  assert.equal(uplink.tick(), 'lan', 'tick 4: today’s LAN-stop rule fires');
  assert.equal(rig.calls.stop, 1);
});

test('item 3: the link mesh never starts with the fact unset, even for a roster of enabled peers', () => {
  let factoryCalls = 0;
  const mesh = createPoolLinkMesh({
    roster: () => [
      { instanceId: 'peer-1', enabled: true, url: 'https://192.0.2.9:3556' },
      { instanceId: 'peer-2', enabled: 1, url: 'https://192.0.2.10:3556' },
    ],
    selfId: () => 'self',
    coordinatorId: () => 'coord',
    outboundOnly: () => false,
    dialerFactory: () => { factoryCalls += 1; return dialerRig().dialer; },
    setInterval: () => ({ unref() {} }),
    clearInterval: () => {},
  });
  try {
    assert.equal(mesh.start(), true, 'start() arms');
    mesh.reconcile();
    assert.deepEqual(mesh.status(), [], 'no link is held with the fact off');
    assert.equal(factoryCalls, 0, 'no dialer was ever created');
  } finally {
    mesh.stop();
  }
  // An unreadable policy reader also reads “not in force” — the mesh still holds nothing.
  let throwsFactory = 0;
  const mesh2 = createPoolLinkMesh({
    roster: () => [{ instanceId: 'peer-1', enabled: true, url: 'https://192.0.2.9:3556' }],
    selfId: () => 'self',
    coordinatorId: () => 'coord',
    outboundOnly: () => { throw new Error('policy read failed'); },
    dialerFactory: () => { throwsFactory += 1; return dialerRig().dialer; },
    setInterval: () => ({ unref() {} }),
    clearInterval: () => {},
  });
  try {
    mesh2.start();
    assert.deepEqual(mesh2.status(), []);
    assert.equal(throwsFactory, 0);
  } finally {
    mesh2.stop();
  }
});

// =================================================================================================
// Item 4 — advertisement: the manifest carry no reach key, selfUrls/lanTls/relay stay, and the dial
//          lists are unchanged for a row without the mark; a stored mark is honoured by design.
// =================================================================================================

function manifestEnv() {
  return { HOSTNAME: 'm.example.test', CTM_HOST: '127.0.0.1', CTM_PORT: '3999', CTM_INSTANCE_TAG: SELF_ID, CTM_PEER_DIRECT: '0' };
}

function withManifestStubs(fn) {
  const restoreSelf = stubMachineSelf({ outboundOnly: false });
  lanListener.currentLanListeners = () => [{ ip: '192.0.2.5', port: 3556, url: LAN_URL, fingerprint: FP }];
  identityAccess.getInstanceIdentity = () => ({ instanceId: SELF_ID });
  peerIdentity._setProbeFetchForTests(() => Promise.resolve({ status: 401 }));
  peerIdentity._setProbeSelfInstanceIdForTests(() => SELF_ID);
  peerIdentity._resetForTests();
  try {
    return fn();
  } finally {
    restoreSelf();
  }
}

test('item 4: the manifest has no executionHost.reach key (and keeps lanTls) with the fact unset', () => {
  withEnv('CTM_OUTBOUND_ONLY_POLICY', undefined, () => {
    withManifestStubs(() => {
      const manifest = buildInstanceManifest(manifestEnv());
      assert.ok(manifest.executionHost && typeof manifest.executionHost === 'object', 'the manifest carries executionHost');
      assert.equal('reach' in manifest.executionHost, false, 'no reach key on a fact-off box');
      assert.equal(manifest.executionHost.reach, undefined);
      // The LAN TLS pin is published — the fact is the thing that drops it, not its absence.
      assert.ok(manifest.lanTls && manifest.lanTls.fingerprint === FP, 'lanTls is published with the fact off');
    });
  });
});

test('item 4: selfUrls() returns today’s non-empty list with the fact unset, and [] only when in force', () => {
  const realCurrent = lanListener.currentLanListeners;
  lanListener.currentLanListeners = () => [{ ip: '192.0.2.5', port: 3556, url: LAN_URL, fingerprint: FP }];
  try {
    machinePoolApi.configure({
      listeners: () => [],
      publicOrigin: () => ORIGIN,
      machineSelf: { current: () => ({ outboundOnly: false }) },
    });
    const off = machinePoolApi.selfUrls();
    assert.ok(off.length >= 1, 'a box with a LAN listener names at least one url');
    assert.equal(off[0], LAN_URL, 'the LAN listener url is first');
    assert.deepEqual(machinePoolApi.selfUrls(), off, 'the list is deterministic');
    // Contrast: in force it is empty (this is the ONLY difference the fact makes here).
    machinePoolApi.configure({
      listeners: () => [],
      publicOrigin: () => ORIGIN,
      machineSelf: { current: () => ({ outboundOnly: true }) },
    });
    withEnv('CTM_OUTBOUND_ONLY_POLICY', undefined, () => {
      assert.deepEqual(machinePoolApi.selfUrls(), [], 'a link-only box names no address');
    });
  } finally {
    lanListener.currentLanListeners = realCurrent;
  }
});

test('item 4: the peer dial lists are identical for a row with reach unset and reach:""', () => {
  const base = {
    instanceId: 'peer-1',
    url: 'https://192.0.2.9:3556',
    urls: ['https://192.0.2.9:3556'],
    lanTls: { fingerprint: FP, urls: ['https://192.0.2.9:3556'] },
    peer: { relayOrigins: ['https://peer.r.example.test'] },
  };
  const withUnset = dial.memberDialCandidates(base);
  const withEmpty = dial.memberDialCandidates({ ...base, reach: '' });
  assert.deepEqual(withEmpty, withUnset, 'a stored reach:"" reads byte-for-byte the old row');
  assert.deepEqual(dial.applicationDialCandidates({ ...base, reach: '' }), dial.applicationDialCandidates(base));
  assert.deepEqual(dial.bearerDialCandidates({ ...base, reach: '' }), dial.bearerDialCandidates(base));
  // The relay origin (kept) and the pinned LAN url are both present — today’s advertisement.
  assert.ok(withUnset.some((candidate) => candidate.kind === 'relay' && candidate.url === 'https://peer.r.example.test'));
  assert.ok(withUnset.some((candidate) => candidate.kind === 'lan'));
});

test('item 4: a stored reach:"link-only" row is honoured by the reader INDEPENDENT of its own fact (by design)', () => {
  // This file runs with the fact unset. The mark is read from the TARGET row, so an unlinked link-only
  // row names NO dial address even here — a peer that knows M is link-only must not dial a stale pin.
  const row = {
    instanceId: 'peer-1',
    reach: 'link-only',
    url: 'https://192.0.2.9:3556',
    lanTls: { fingerprint: FP, urls: ['https://192.0.2.9:3556'] },
    peer: { relayOrigins: ['https://peer.r.example.test'] },
  };
  assert.equal(dial.linkOnlyRow(row), true);
  assert.deepEqual(dial.memberDialCandidates(row), [], 'unlinked link-only ⇒ no dial list');
  assert.deepEqual(dial.applicationDialCandidates(row), []);
  assert.deepEqual(dial.bearerDialCandidates(row), []);
  // A LINKED link-only row (the overlay rewrote url/urls and set transport) dials its own egress.
  const linked = { ...row, transport: 'reach', url: 'https://127.0.0.1:3999', urls: ['https://127.0.0.1:3999'], peer: null, lanTls: null };
  assert.deepEqual(dial.memberDialCandidates(linked), [{ kind: 'loopback', url: 'https://127.0.0.1:3999' }]);
  assert.deepEqual(dial.bearerDialCandidates(linked), [{ kind: 'loopback', url: 'https://127.0.0.1:3999' }]);
});

// =================================================================================================
// Item 5 — join: GET /api/machine-self on a default box, and the inert reverse-join status route.
// =================================================================================================

/** Drive handleMachineSelfGet through its own configure() seam and return the captured response. */
async function readMachineSelf(row) {
  const captured = [];
  machinePoolApi.configure({
    machineSelf: { current: () => row },
    sendJsonResponse: (_res, status, payload) => { captured.push({ status, payload }); },
  });
  await machinePoolApi.handleMachineSelfGet({ method: 'GET' }, null);
  assert.equal(captured.length, 1, 'exactly one response');
  return captured[0];
}

test('item 5: GET /api/machine-self on a default box is main’s {ok,self} plus additive keys only', async () => {
  serverConfig.noteOutboundOnlyBind(null); // no boot record → the resolved HOST answers
  const response = await readMachineSelf(DEFAULT_ROW);
  assert.equal(response.status, 200);
  // Main returned exactly { ok: true, self }. Assert those two with their old values...
  assert.equal(response.payload.ok, true);
  assert.deepEqual(response.payload.self, DEFAULT_ROW, 'self is main’s literal default row');
  // ...and assert the additive keys are the ONLY difference.
  assert.deepEqual(
    Object.keys(response.payload).sort(),
    ['inForce', 'isolated', 'links', 'ok', 'outboundOnly', 'restart_required', 'self', 'uplinkSuspendedUntil'],
    'main’s two keys plus exactly the six additive ones',
  );
  assert.equal(response.payload.outboundOnly, false);
  assert.equal(response.payload.restart_required, false);
  assert.equal(response.payload.reason, undefined, 'no reason without a pending restart');
  assert.equal(response.payload.inForce, false);
  assert.deepEqual(response.payload.links, []);
  assert.equal(response.payload.isolated, false);
  // The owner's drop window reads null on a box that was never dropped — the same spelling
  // for "no uplink" that POST /api/machine-self/uplink returns.
  assert.equal(response.payload.uplinkSuspendedUntil, null);
});

test('item 5: GET /api/machine-pairing/join-outbound from a loopback owner principal is idle, and arms no timer', async () => {
  machinePairingRequests._resetJoinOutbound();
  const armed = [];
  const realSetInterval = global.setInterval;
  const realSetTimeout = global.setTimeout;
  global.setInterval = (...args) => { armed.push({ kind: 'interval', args: args.slice(1) }); return { unref() {} }; };
  global.setTimeout = (...args) => { armed.push({ kind: 'timeout', args: args.slice(1) }); return { unref() {} }; };
  try {
    const res = fakeRes();
    await machinePairingRequests.handleJoinOutboundStatus(
      { method: 'GET', ctmAuth: { authenticated: true, isLoopback: true, source: 'loopback' } },
      res,
    );
    assert.equal(res.statusCode, 200, 'the local owner is admitted');
    assert.deepEqual(res.json(), { ok: true, state: 'idle', requestId: null, compare: null, since: null });
    assert.equal(machinePairingRequests._joinOutboundAttempt(), null, 'no attempt was ever started');
    assert.deepEqual(armed, [], 'the inert route arms no background poll timer');
  } finally {
    global.setInterval = realSetInterval;
    global.setTimeout = realSetTimeout;
  }
});

test('item 5: the reverse-join status route refuses a non-owner (relayed) principal', async () => {
  machinePairingRequests._resetJoinOutbound();
  const res = fakeRes();
  await machinePairingRequests.handleJoinOutboundStatus(
    { method: 'GET', ctmAuth: { authenticated: true, isLoopback: false, source: 'reach_grant_wrong_ingress' } },
    res,
  );
  assert.equal(res.statusCode, 403);
  assert.deepEqual(res.json(), { ok: false, error: 'owner_only' });
});
