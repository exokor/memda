'use strict';

// tests/pool-uplink-dial-from-disk.test.js — the uplink DIALS THE REMEMBERED ORIGIN FROM DISK.
//
//   *      a cold boot with an empty verdict map, a row naming no relay and memory holding O: the FIRST
//          plan already names O, before any proof resolves;
//   *      a row naming a dead relay D and memory holding O: the plan names D then O, both before the
//          loopback forward (always a candidate);
//   *      the proof for O returns http_401, probe_failed, http_502: O stays in every plan and on disk
//          (a coordinator restart is not demotion);
//   *      the proof returns origin_foreign: O leaves the plan, foreignAt is set on disk, and a restart
//          (fresh verdict map, fresh plan read) does not offer it again;
//   *      the aliases come from the alias graph: a re-keyed coordinator C still finds A's origin.
//
// Tier: unit. Every timer and the clock are injected, the dialer is a fake that records `start`/`stop`,
// the identity proof is a stub the test resolves by hand, and the origin memory lives in a per-file temp
// CTM_DATA_DIR — nothing is waited on, no port is bound. Generic names only.

const { test, before, beforeEach, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const boot = require('../lib/pool-uplink-boot');
const poolUplinkModule = require('../lib/pool-uplink');
const memory = require('../lib/pool-uplink-origin-memory');
const continuity = require('../lib/machine-identity-continuity');

// Generic fixtures only.
const LAN_URL = 'https://lan.example:3656';
const DEAD_RELAY = 'https://dead.r.example.test';   // a row-named relay origin that no longer works
const REMEMBERED = 'https://c.r.example.test';      // an origin a PRIOR proof passed for the coordinator
const ROW_RELAY = 'https://row.r.example.test';     // a row-named relay origin a PRIOR proof passed for
const ALIAS_URL = 'https://alias.r.example.test';   // the coordinator alias anchor
const LOOPBACK_URL = 'http://box.localhost:3556';
const FINGERPRINT = 'a'.repeat(64);

let dataDir = '';
let savedDataDir;

before(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-pool-uplink-disk-'));
  savedDataDir = process.env.CTM_DATA_DIR;
  process.env.CTM_DATA_DIR = dataDir;
});

beforeEach(() => {
  fs.rmSync(memory.filePath(dataDir), { force: true });
  continuity._resetForTests();
});

after(() => {
  if (savedDataDir === undefined) delete process.env.CTM_DATA_DIR;
  else process.env.CTM_DATA_DIR = savedDataDir;
  fs.rmSync(dataDir, { recursive: true, force: true });
});

/** A hand-driven clock: `now` moves only when a timer fires. */
function makeClock(start = 1_000_000) {
  let now = start;
  let seq = 0;
  const timers = new Map();
  return {
    now: () => now,
    setTimeout(fn, ms) { seq += 1; timers.set(seq, { at: now + Math.max(0, Number(ms) || 0), seq, fn }); return seq; },
    clearTimeout(id) { timers.delete(id); },
    pending: () => timers.size,
    fireNext() {
      let best = null;
      for (const [id, t] of timers) if (!best || t.at < best.at || (t.at === best.at && t.seq < best.seq)) best = { id, t };
      if (!best) return false;
      timers.delete(best.id);
      now = best.t.at;
      best.t.fn();
      return true;
    },
  };
}

/** A fake pool dialer: records every start/stop; its loop STANDS while it dials. */
function makeDialer() {
  const starts = [];
  let stops = 0;
  let connected = false;
  return {
    starts,
    stops: () => stops,
    setLive: (v) => { connected = v === true; },
    start: (args) => { starts.push({ coordinatorId: args.coordinatorId, urls: args.urls.slice() }); },
    stop: () => { stops += 1; connected = false; },
    isLive: () => true,
    status: () => [{ grantId: 'g', state: connected ? 'connected' : 'connecting', url: '', lastError: null }],
  };
}

/** A proof stub: every call parks a resolver the test settles by hand (in call order). */
function makeProofStub() {
  const calls = [];
  return {
    calls,
    verify: (origin, expectedId) => new Promise((resolve) => { calls.push({ origin, expectedId, resolve }); }),
    settle: (index, verdict) => calls[index].resolve(verdict),
    /** The most recent un-settled call index, or -1. */
    lastUnsettled: () => calls.length - 1,
  };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

/** A coordinator row with no relay/alias candidate and no pin — only the LAN url. */
const lanOnlyRow = (coordinatorId = 'coord') => ({
  instanceId: coordinatorId, url: LAN_URL, urls: [LAN_URL], lanTls: null, peer: {},
});

/** A coordinator row with a PINNED LAN url (so its `lan` candidate survives) and no relay of its own. */
const pinnedRow = (coordinatorId = 'coord', extra = {}) => ({
  instanceId: coordinatorId, url: LAN_URL, urls: [LAN_URL],
  lanTls: { fingerprint: FINGERPRINT, urls: [LAN_URL] }, peer: {}, ...extra,
});

/** Boot the production wiring with injected fakes. `coordinatorId` is the assignment's coordinator. */
function bootRig({ proof, row = lanOnlyRow(), coordinatorId = 'coord', outboundOnly = true, aliasOrigin = '' } = {}) {
  const clock = makeClock();
  const dialer = makeDialer();
  const S = {
    populationConfiguration: {
      currentPopulationConfiguration: () => ({ configured: true, assignment: { poolId: 'pool-1', coordinatorIds: [coordinatorId] } }),
      activePoolId: () => 'pool-1',
    },
    machineRegistry: { listMachines: () => ({ machines: [row] }) },
    dbModule: {},
    populationSelfInstanceId: () => 'me',
    _ctmStartTime: 0,
    _listenerServers: [],
    _reachAppServer: null,
  };
  // Capture the readers the boot hands `uplink.start`, so a test can read the plan's own
  // `candidateKinds` (the kind list, never a url) off the same closure the wiring uses.
  const captured = {};
  const originalStart = poolUplinkModule.start;
  poolUplinkModule.start = (opts) => { captured.opts = opts; return originalStart.call(poolUplinkModule, opts); };
  try {
    boot.startPoolUplinkAtBoot(S, {
      refreshSession: { _buildInstanceManifest: () => ({ executionHost: { displayName: 'Me' } }) },
      reachApi: { _defaultSelfIdentity: () => ({ displayName: 'Me' }) },
      now: () => clock.now(),
      setTimeout: (fn, ms) => clock.setTimeout(fn, ms),
      clearTimeout: (id) => clock.clearTimeout(id),
      outboundOnly: () => outboundOnly,
      dialer,
      aliasOrigin,
      logger: null,
      machineLink: {},
      mesh: null,
      verifyOriginIdentity: proof.verify,
      upsertMachineRow: async () => {},
    });
  } finally {
    poolUplinkModule.start = originalStart;
  }
  return {
    S,
    clock,
    dialer,
    proof,
    tick: () => poolUplinkModule.tick(),
    kinds: () => {
      try {
        const reader = captured.opts && captured.opts.candidateKinds;
        return typeof reader === 'function' ? reader() : null;
      } catch {
        return null; // expected: no captured reader in a test that never armed the uplink
      }
    },
  };
}

/** The plan urls the standing loop was LAST started on (the observable dial list). */
function lastPlanUrls(dialer) {
  return dialer.starts.length ? dialer.starts[dialer.starts.length - 1].urls : [];
}

afterEach(() => {
  try { poolUplinkModule.stop(); } catch { /* expected: never armed in some tests */ }
  poolUplinkModule._resetForTests();
  boot._resetOriginVerdictsForTests();
});

// =============================================================================================
// Cold boot: the remembered origin is dialled at once
// =============================================================================================

test('the first plan names the remembered origin O before any proof resolves', async () => {
  memory.rememberOrigin('coord', REMEMBERED, { now: 1 });

  const proof = makeProofStub();
  const rig = bootRig({ proof });
  await flush();

  assert.deepEqual(lastPlanUrls(rig.dialer), [LAN_URL, REMEMBERED],
    'the first plan already names O — no proof has to land first');
  assert.equal(proof.calls.length, 1, 'and the fresh proof for O is still kicked');
  assert.equal(proof.calls[0].origin, REMEMBERED);
  assert.equal(proof.calls[0].expectedId, 'coord');
});

// =============================================================================================
// A dead row relay does not hide the remembered origin
// =============================================================================================

test('a row naming a dead relay D plus memory O plans D then O, both before loopback', async () => {
  memory.rememberOrigin('coord', REMEMBERED, { now: 1 });
  const row = {
    instanceId: 'coord',
    url: LAN_URL,
    urls: [LAN_URL, LOOPBACK_URL],
    lanTls: null,
    peer: { relayOrigins: [DEAD_RELAY] },
  };

  const proof = makeProofStub();
  const rig = bootRig({ proof, row });
  await flush();

  // D is proof-first (non-remembered), so the first plan holds O but not D.
  assert.deepEqual(lastPlanUrls(rig.dialer), [LAN_URL, REMEMBERED, LOOPBACK_URL],
    'O is already a candidate; D is not admitted until its proof passes');
  assert.ok(proof.calls.some((call) => call.origin === DEAD_RELAY), 'D is being proven');
  const dIndex = proof.calls.findIndex((call) => call.origin === DEAD_RELAY);
  proof.settle(dIndex, { ok: true, code: 'ok', peer: { memberKey: 'k' } });
  await flush();

  const urls = lastPlanUrls(rig.dialer);
  const loopbackAt = urls.indexOf(LOOPBACK_URL);
  assert.ok(urls.indexOf(DEAD_RELAY) !== -1 && urls.indexOf(REMEMBERED) !== -1, 'both D and O are in the plan');
  assert.ok(urls.indexOf(DEAD_RELAY) < urls.indexOf(REMEMBERED), 'D comes before O');
  assert.ok(urls.indexOf(REMEMBERED) < loopbackAt, 'both stay before the loopback forward');
});

// =============================================================================================
// A coordinator restart is NOT a demotion
// =============================================================================================

test('401, probe_failed and 502 all keep O in the plan and on disk', async () => {
  memory.rememberOrigin('coord', REMEMBERED, { now: 1 });

  const proof = makeProofStub();
  const rig = bootRig({ proof });
  await flush();
  assert.deepEqual(lastPlanUrls(rig.dialer), [LAN_URL, REMEMBERED], 'O is dialled at boot');

  for (const code of ['http_401', 'probe_failed', 'http_502']) {
    // A fresh verdict map models a later plan read / a restart of the proof loop.
    boot._resetOriginVerdictsForTests();
    rig.tick();
    await flush();
    const index = proof.calls.length - 1;
    assert.equal(proof.calls[index].origin, REMEMBERED, `a fresh proof for O runs for ${code}`);
    proof.settle(index, { ok: false, code });
    await flush();

    assert.deepEqual(lastPlanUrls(rig.dialer), [LAN_URL, REMEMBERED], `O survives a ${code} verdict`);
    assert.deepEqual(memory.readRememberedOrigins('coord'), [REMEMBERED], `O is still on disk after ${code}`);
    assert.equal(rig.dialer.starts.length, 1, 'the standing loop is never restarted down to LAN-only');
  }
});

// =============================================================================================
// Only origin_foreign demotes
// =============================================================================================

test('origin_foreign drops O from the plan, marks foreignAt on disk, and never offers it again', async () => {
  memory.rememberOrigin('coord', REMEMBERED, { now: 1 });

  const proof = makeProofStub();
  const rig = bootRig({ proof });
  await flush();
  assert.deepEqual(lastPlanUrls(rig.dialer), [LAN_URL, REMEMBERED], 'O is offered before the verdict');

  proof.settle(0, { ok: false, code: 'origin_foreign' });
  await flush();

  assert.deepEqual(lastPlanUrls(rig.dialer), [LAN_URL], 'O left the plan');
  assert.equal(rig.dialer.starts.length, 2, 'the loop was re-aimed off O');
  assert.deepEqual(memory.readRememberedOrigins('coord'), [], 'O is not offered from memory');
  const raw = JSON.parse(fs.readFileSync(memory.filePath(dataDir), 'utf8'));
  assert.equal(raw.coordinators.coord[0].foreignAt > 0, true, 'foreignAt is set on disk for audit');

  // A restart: a fresh verdict map must not resurrect O — it is no longer a candidate at all.
  boot._resetOriginVerdictsForTests();
  const before = proof.calls.length;
  rig.tick();
  await flush();
  assert.equal(proof.calls.length, before, 'O is not re-proven: it is not a candidate any more');
  assert.deepEqual(lastPlanUrls(rig.dialer), [LAN_URL], 'the restart still plans LAN-only');
});

// =============================================================================================
// Aliases come from the alias graph
// =============================================================================================

test('a re-keyed coordinator C finds an origin remembered under its prior id A', async () => {
  memory.rememberOrigin('coord-old', REMEMBERED, { now: 1 });

  // Stand in for the alias graph: every id that canonicalizes to 'coord-new'.
  const original = continuity.aliasesOf;
  continuity.aliasesOf = (id) => (String(id) === 'coord-new' ? ['coord-old', 'coord-new'] : original(id));
  try {
    const proof = makeProofStub();
    const rig = bootRig({ proof, row: lanOnlyRow('coord-new'), coordinatorId: 'coord-new' });
    await flush();

    assert.deepEqual(lastPlanUrls(rig.dialer), [LAN_URL, REMEMBERED],
      'the origin remembered under A is offered for its successor C');
    assert.equal(proof.calls.length, 1);
    assert.equal(proof.calls[0].origin, REMEMBERED);
    assert.equal(proof.calls[0].expectedId, 'coord-new', 'it is still proven against the CURRENT id');
  } finally {
    continuity.aliasesOf = original;
  }
});

// =============================================================================================
// A ROW relay / ALIAS candidate already proven on disk is
// remembered too: an alias proof can fail `probe_failed` when the network drops and
// the plan falling back to LAN-only, because the alias candidate was de-duped away from the
// remembered list and stayed proof-first.
// =============================================================================================

test('an ALIAS candidate proven once on disk is dialled at once and survives probe_failed', async () => {
  // The alias origin has a passing proof on disk for this coordinator (as pool-uplink-origin-memory
  // records for BOTH relay and alias passes).
  memory.rememberOrigin('coord', ALIAS_URL, { now: 1 });

  const proof = makeProofStub();
  const rig = bootRig({ proof, row: pinnedRow(), aliasOrigin: ALIAS_URL });
  await flush();

  assert.deepEqual(lastPlanUrls(rig.dialer), [LAN_URL, ALIAS_URL],
    'the alias is dialled at once — LAN is not the only candidate');
  assert.deepEqual(rig.kinds(), ['lan', 'alias'], 'the alias stays a candidate KIND, not only the row url');

  // Wi-Fi drops: the alias proof fails with probe_failed and no network.
  const aliasIndex = proof.calls.findIndex((call) => call.origin === ALIAS_URL);
  assert.ok(aliasIndex >= 0, 'the fresh alias proof was kicked');
  proof.settle(aliasIndex, { ok: false, code: 'probe_failed' });
  await flush();

  assert.deepEqual(lastPlanUrls(rig.dialer), [LAN_URL, ALIAS_URL],
    'a probe_failed (no network) does NOT demote the alias — the plan keeps it, LAN-only is not the fallback');
  assert.deepEqual(rig.kinds(), ['lan', 'alias'], 'and its kind is still offered');
  assert.equal(rig.dialer.starts.length, 1, 'the standing loop is never restarted down to LAN-only');
});

test('a ROW relay url proven once on disk is dialled at once and survives probe_failed', async () => {
  memory.rememberOrigin('coord', ROW_RELAY, { now: 1 });

  const row = pinnedRow('coord', { peer: { relayOrigins: [ROW_RELAY] } });
  const proof = makeProofStub();
  const rig = bootRig({ proof, row });
  await flush();

  assert.deepEqual(lastPlanUrls(rig.dialer), [LAN_URL, ROW_RELAY],
    'the row relay url is remembered, so it is dialled at once rather than proof-first');
  assert.deepEqual(rig.kinds(), ['lan', 'relay'], 'the row relay is a relay candidate, not only the LAN url');

  const relayIndex = proof.calls.findIndex((call) => call.origin === ROW_RELAY);
  assert.ok(relayIndex >= 0, 'the fresh row-relay proof was kicked');
  proof.settle(relayIndex, { ok: false, code: 'probe_failed' });
  await flush();

  assert.deepEqual(lastPlanUrls(rig.dialer), [LAN_URL, ROW_RELAY],
    'a probe_failed keeps the remembered row relay in the plan');
  assert.equal(rig.dialer.starts.length, 1, 'the standing loop is never restarted down to LAN-only');
});

test('an ALIAS candidate NEVER proven stays proof-first — the keep rule must not over-tag', async () => {
  // The same rig as above, but nothing is remembered on disk: the keep-ok rule must NOT leak onto
  // a url with no passing proof — a row/alias url never proven keeps proof-first.
  const proof = makeProofStub();
  const rig = bootRig({ proof, row: pinnedRow(), aliasOrigin: ALIAS_URL });
  await flush();

  assert.deepEqual(lastPlanUrls(rig.dialer), [LAN_URL], 'the unproven alias is not dialled yet');
  const first = proof.calls.findIndex((call) => call.origin === ALIAS_URL);
  assert.ok(first >= 0, 'but its proof is kicked');
  proof.settle(first, { ok: false, code: 'probe_failed' });
  await flush();
  // off-LAN keep rule: this rig is outbound-only, so a never-proven alias that failed with
  // anything but origin_foreign stays in the plan after the LAN url, instead of collapsing to LAN-only.
  assert.deepEqual(lastPlanUrls(rig.dialer), [LAN_URL, ALIAS_URL], 'off-LAN, a probe_failed alias stays in the plan');
  assert.deepEqual(rig.kinds(), ['lan', 'alias'], 'and the plan is not LAN-only');

  // A later pass admits it (proof-first then proven).
  boot._resetOriginVerdictsForTests();
  rig.tick();
  await flush();
  const second = proof.calls.length - 1;
  assert.equal(proof.calls[second].origin, ALIAS_URL, 'a fresh proof runs for the alias');
  proof.settle(second, { ok: true, code: 'ok' });
  await flush();
  assert.deepEqual(lastPlanUrls(rig.dialer), [LAN_URL, ALIAS_URL], 'a passing proof admits the alias');
});

// =============================================================================================
// The reach link watch's `network_change` reaches the boot's
// `onLinkChange` end to end and re-proves at once. The production site: lib/reach-dialer.js
// `createLinkWatch({ onSuspect: _onLinkSuspect, … })` (:665-666) → `_onLinkSuspect` (:408-412) →
// the injected `onLinkChange`; lib/pool-uplink.js forwards it (:791); lib/pool-uplink-boot.js
// `_onLinkChange` clears the transport FAIL verdicts and nudges the tick. The event itself is the
// shared monitor's `REASON_NETWORK_CHANGE` with its fingerprint delta (`packages/shared/network/
// link-watch.js:169-171`, delivered at `:177`).
// =============================================================================================

/** setInterval/clearInterval the test drives by hand: the reach link watch's tick is `tick()`. */
function makeWatchInterval() {
  const handles = [];
  return {
    setIntervalImpl(fn, ms) { const h = { fn, ms, unref() {} }; handles.push(h); return h; },
    clearIntervalImpl() {},
    get handle() { return handles[handles.length - 1] || null; },
    tick() { return this.handle.fn(); },
  };
}

/** A WebSocket that records its handlers and never opens on its own (the probe path needs no open). */
class FakeWebSocket {
  constructor(url, options) { this.url = url; this.options = options; this._handlers = new Map(); }
  on(event, fn) {
    const list = this._handlers.get(event) || [];
    list.push(fn);
    this._handlers.set(event, list);
    return this;
  }
  emit(event, ...args) { for (const fn of [...(this._handlers.get(event) || [])]) fn(...args); return this; }
  ping() {}
  close() {}
  terminate() { this.emit('close', 1006, ''); }
}

test('a reach-dialer network_change reaches the boot onLinkChange and re-proves at once', async () => {
  // Production shape: the boot builds the REAL pool dialer (no `dialer` seam), so the reach link watch
  // is the real one. The watch seams are injected through the factory, so the tick is fired by hand and
  // the clock NEVER advances past the verdict backoff — the re-proof must be the link change's doing.
  const row = pinnedRow('coord', { peer: { relayOrigins: [DEAD_RELAY] } });
  const proof = makeProofStub();
  const clock = makeClock();
  const watch = makeWatchInterval();
  const ifaces = { current: { en0: [{ address: '192.0.2.10', family: 'IPv4', internal: false }] } };
  const originalCreate = poolUplinkModule.createPoolDialer;
  poolUplinkModule.createPoolDialer = (opts) => originalCreate({
    ...opts,
    credential: () => 'tok',
    fetchImpl: async () => ({ status: 200 }),
    WebSocketImpl: FakeWebSocket,
    createWebSocketStream: () => ({ on() {}, pipe() {}, destroy() {} }),
    serveLink: () => ({ close() {} }),
    random: () => 0.5,
    now: () => clock.now(),
    setTimeout: (fn, ms) => clock.setTimeout(fn, ms),
    clearTimeout: (id) => clock.clearTimeout(id),
    setIntervalImpl: (fn, ms) => watch.setIntervalImpl(fn, ms),
    clearIntervalImpl: (h) => watch.clearIntervalImpl(h),
    interfaces: () => ifaces.current,
  });
  const S = {
    populationConfiguration: {
      currentPopulationConfiguration: () => ({ configured: true, assignment: { poolId: 'pool-1', coordinatorIds: ['coord'] } }),
      activePoolId: () => 'pool-1',
    },
    machineRegistry: { listMachines: () => ({ machines: [row] }) },
    dbModule: {},
    populationSelfInstanceId: () => 'me',
    _ctmStartTime: 0,
    _listenerServers: [],
    _reachAppServer: null,
  };
  try {
    boot.startPoolUplinkAtBoot(S, {
      refreshSession: { _buildInstanceManifest: () => ({ executionHost: { displayName: 'Me' } }) },
      reachApi: { _defaultSelfIdentity: () => ({ displayName: 'Me' }) },
      now: () => clock.now(),
      setTimeout: (fn, ms) => clock.setTimeout(fn, ms),
      clearTimeout: (id) => clock.clearTimeout(id),
      outboundOnly: () => true,
      aliasOrigin: '',
      logger: null,
      machineLink: {},
      mesh: null,
      verifyOriginIdentity: proof.verify,
      upsertMachineRow: async () => {},
    });
    await flush();

    // The row relay D is proof-first; its proof FAILS as a transport-class error (http_502).
    const dIndex = proof.calls.findIndex((call) => call.origin === DEAD_RELAY);
    assert.ok(dIndex >= 0, 'D was proven on the first plan read');
    proof.settle(dIndex, { ok: false, code: 'http_502' });
    await flush();

    // The reach dialer started its link watch; change the interface map (an ADDRESS WAS ADDED) and fire
    // the tick — the real `network_change` path, not a synthetic callback call.
    assert.ok(watch.handle, 'the reach dialer started its link watch');
    ifaces.current = { en0: [{ address: '198.51.100.7', family: 'IPv4', internal: false }] };
    const callsBefore = proof.calls.length;
    assert.equal(watch.tick(), 'network_change', 'the watch reported a network_change with its fingerprint delta');

    // The boot's onLinkChange cleared the transport FAIL verdict and nudged the uplink: D is RE-PROVEN
    // at once — the clock never advanced, so this is the link change, never the verdict backoff.
    await flush();
    assert.ok(proof.calls.length > callsBefore, 'the FAIL verdict was cleared and D re-proven at once');
    assert.equal(proof.calls[proof.calls.length - 1].origin, DEAD_RELAY, 'the fresh proof is for D');
  } finally {
    poolUplinkModule.createPoolDialer = originalCreate;
    poolUplinkModule.stop();
    boot._resetOriginVerdictsForTests();
  }
});

// =============================================================================================
// clearTransportFailVerdicts + the boot wiring (fake timers, no 30 s wait)
// =============================================================================================

test('clearTransportFailVerdicts drops a transport-class FAIL and keeps origin_foreign', async () => {
  const row = { instanceId: 'coord', url: LAN_URL, urls: [LAN_URL], lanTls: null, peer: { relayOrigins: [DEAD_RELAY] } };

  // A transport-class failure: the relay proof fails http_502 -> a FAIL verdict is cached.
  const proofA = makeProofStub();
  const rigA = bootRig({ proof: proofA, row });
  await flush();
  proofA.settle(0, { ok: false, code: 'http_502' });
  await flush();
  assert.equal(boot.clearTransportFailVerdicts('coord'), 1, 'the transport-class FAIL is dropped');
  const before = proofA.calls.length;
  rigA.tick();
  await flush();
  assert.ok(proofA.calls.length > before, 'a fresh proof runs after the verdict is cleared');
  poolUplinkModule.stop();
  boot._resetOriginVerdictsForTests();

  // An identity failure: origin_foreign is NOT a transport-class failure, so it is kept.
  const proofB = makeProofStub();
  bootRig({ proof: proofB, row });
  await flush();
  proofB.settle(0, { ok: false, code: 'origin_foreign' });
  await flush();
  assert.equal(boot.clearTransportFailVerdicts('coord'), 0, 'origin_foreign is kept (identity, not transport)');
  const beforeB = proofB.calls.length;
  poolUplinkModule.tick();
  await flush();
  assert.equal(proofB.calls.length, beforeB, 'no re-proof is forced for a kept identity verdict');
  poolUplinkModule.stop();
  boot._resetOriginVerdictsForTests();
});

test('the pool dialer the boot builds is passed an onLinkChange that re-plans and clears verdicts', async () => {
  // The production path: boot calls uplink.createPoolDialer(...) with an onLinkChange. Capture it by
  // standing in for createPoolDialer (the module object boot requires at call time).
  const row = { instanceId: 'coord', url: LAN_URL, urls: [LAN_URL], lanTls: null, peer: { relayOrigins: [DEAD_RELAY] } };
  const proof = makeProofStub();
  const captured = {};
  const dialer = makeDialer();
  const original = poolUplinkModule.createPoolDialer;
  poolUplinkModule.createPoolDialer = (opts) => { captured.onLinkChange = opts.onLinkChange; return dialer; };
  try {
    const S = {
      populationConfiguration: {
        currentPopulationConfiguration: () => ({ configured: true, assignment: { poolId: 'pool-1', coordinatorIds: ['coord'] } }),
        activePoolId: () => 'pool-1',
      },
      machineRegistry: { listMachines: () => ({ machines: [row] }) },
      dbModule: {},
      populationSelfInstanceId: () => 'me',
      _ctmStartTime: 0,
      _listenerServers: [],
      _reachAppServer: null,
    };
    boot.startPoolUplinkAtBoot(S, {
      refreshSession: { _buildInstanceManifest: () => ({ executionHost: { displayName: 'Me' } }) },
      reachApi: { _defaultSelfIdentity: () => ({ displayName: 'Me' }) },
      outboundOnly: () => true,
      aliasOrigin: '',
      logger: null,
      machineLink: {},
      mesh: null,
      setTimeout: () => 1,
      clearTimeout: () => {},
      verifyOriginIdentity: proof.verify,
      upsertMachineRow: async () => {},
    });
    await flush();

    assert.equal(typeof captured.onLinkChange, 'function', 'boot wires onLinkChange into the dialer');

    // Cache a transport-class FAIL verdict for the coordinator's relay.
    const dIndex = proof.calls.findIndex((call) => call.origin === DEAD_RELAY);
    assert.ok(dIndex >= 0, 'D was proven on the first plan read');
    proof.settle(dIndex, { ok: false, code: 'http_502' });
    await flush();
    // off-LAN keep rule: this boot is outbound-only, so a transport-class FAIL keeps D in the
    // plan after the LAN url (only origin_foreign drops it); the link change below still re-proves it.
    assert.deepEqual(lastPlanUrls(dialer), [LAN_URL, DEAD_RELAY], 'off-LAN, D stays in the plan while its FAIL verdict holds');

    // The network change: the wiring clears the transport verdict and ticks at once, so D is re-proven
    // without waiting out the verdict window (no 30 s tick in this test — the clock never advances).
    const callsBefore = proof.calls.length;
    captured.onLinkChange('network_change');
    await flush();
    assert.ok(proof.calls.length > callsBefore, 'the FAIL verdict was cleared and D re-proven at once');
    assert.equal(proof.calls[proof.calls.length - 1].origin, DEAD_RELAY);
  } finally {
    poolUplinkModule.createPoolDialer = original;
    poolUplinkModule.stop();
    boot._resetOriginVerdictsForTests();
  }
});
