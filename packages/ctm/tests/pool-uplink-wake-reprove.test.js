'use strict';

// tests/pool-uplink-wake-reprove.test.js — the wake rules: a
// system WAKE counts as a network change.
//
// The wake signal already exists and is shared: `packages/shared/network/link-watch.js` ticks every 5 s
// and reports `REASON_WAKE` when a tick's gap exceeds `DEFAULT_GAP_MS` (15 s, `:30`, `:163`) — the
// slept-machine signature — and `REASON_NETWORK_CHANGE` on an interface-fingerprint delta (`:170`). The
// reach dialer starts that watch (`lib/reach-dialer.js:688-690`) and `_onLinkSuspect(reason)`
// (`lib/reach-dialer.js:406-437`) probes every live loop AND forwards the SAME reason to `onLinkChange`
// (`:432-437`) — the hook `lib/pool-uplink.js:912` forwards and `lib/pool-uplink-boot.js` `_onLinkChange`
// consumes. So a wake and a network change already share one path.
//
// What the path must DO on a link change:
//   1. clear the coordinator's transport-FAIL verdicts (as before) — but NOT an OK verdict,
//      and an OK verdict for a remembered origin is deliberately kept;
//   2. RESET THE PROOF BACKOFF — without this a wake cannot re-prove at all, because the shared helper
//      (`lib/verified-origin-identity.js:69`) answers from its own 2,4,8,…60 s failed-proof cache,
//      so the proof must be forgotten before it can run again;
//   3. nudge the tick, DEBOUNCED by `LINK_CHANGE_DEBOUNCE_MS` — a wake and the interface change that
//      follows it are ONE event;
//   4. `uplink.redial('link_change')` when the dialer is not connected. `redial` refuses by itself for a
//      loop that reports a connected row (`lib/pool-uplink.js:467`), so a wake over a live attach is a
//      no-op and never tears down a healthy link.
//
//   Relay proven and remembered, link dropped; a wake starts ONE dial at once (reason
//         `link_change`, no 30 s tick, no backoff wait); the re-proof that runs beside it returns
//         `probe_failed` and does NOT remove the relay from the plan (no dial-list churn); then
//         the interface map moves ("added") and the uplink dials and re-proves
//         again with no backoff wait, and the passing proof dials over the live verdict;
//   Two link-change events inside the debounce window produce ONE redial; a later one is a new
//         event;
//   A wake over a CONNECTED loop is a no-op (the failure path of the call `_onLinkChange` added).
//
// This section continues here because the fix is a PLAN rule that only a wake can exercise. The
// incident: an outbound-only member was suspended for 12 s, and afterwards every relay proof
// failed `probe_failed` for 5.5 h. A relay candidate was admitted only on a PASSING proof (or when it was
// REMEMBERED), so the plan collapsed to the coordinator's LAN url — the one address the member cannot
// reach off the coordinator's LAN. An outbound-only member has NO LAN route, so a TRANSPORT-class failure
// is never a reason to forget its only lane; only `origin_foreign` (a DIFFERENT instance answered —
// identity is not a transport fact) still demotes it, and a member WITH a LAN route keeps the old rule
// exactly:
//   outbound-only, relay NOT remembered, proof fails right after the wake, then several ticks with
//         no further event ⇒ the relay is still in the dial list (the 5.5 h incident's shape);
//   outbound-only and the proof is `origin_foreign` ⇒ the relay IS dropped;
//   NOT outbound-only (a LAN route exists) ⇒ today's rule, the unproven relay is dropped;
//   a kept failure is placed AFTER every passing candidate and BEFORE the loopback forwards.
//
// Tier: unit, hermetic. The clock, every timer and the WebSocket are injected; the origin proof is a stub
// the test resolves by hand; the origin memory lives in a per-file temp CTM_DATA_DIR. Nothing is waited
// on, no port is bound, nothing is written inside the tree. Generic names only.

const { test, before, beforeEach, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { DEFAULT_GAP_MS, REASON_WAKE, REASON_NETWORK_CHANGE } = require('@memda/shared/network/link-watch');
const boot = require('../lib/pool-uplink-boot');
const poolUplinkModule = require('../lib/pool-uplink');
const memory = require('../lib/pool-uplink-origin-memory');
const continuity = require('../lib/machine-identity-continuity');

// Generic fixtures only.
const LAN_URL = 'https://lan.example:3656';
const RELAY = 'https://relay.example'; // a remembered relay origin a PRIOR proof passed for the coord
const FINGERPRINT = 'a'.repeat(64);
const PROOF_PASS = { ok: true, code: 'ok', peer: { memberKey: 'k' } };
const PROOF_FAIL = { ok: false, code: 'probe_failed' };

let dataDir = '';
let savedDataDir;

before(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-pool-uplink-wake-'));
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

/** A hand-driven clock: `now` moves only when a timer fires or `advance` is called. */
function makeClock(start = 1_000_000) {
  let now = start;
  let seq = 0;
  const timers = new Map();
  return {
    now: () => now,
    advance(ms) { now += Math.max(0, Number(ms) || 0); },
    setTimeout(fn, ms) { seq += 1; timers.set(seq, { at: now + Math.max(0, Number(ms) || 0), seq, fn }); return seq; },
    clearTimeout(id) { timers.delete(id); },
  };
}

/**
 * A proof stub: every call parks a resolver the test settles by hand, newest-first by origin. Pass
 * `auto` to answer every call with that verdict immediately (the "this origin is proven" case).
 */
function makeProofStub(auto = null) {
  const calls = [];
  return {
    calls,
    verify: (origin, expectedId) => {
      if (auto) { calls.push({ origin, expectedId, settled: true, verdict: auto }); return Promise.resolve(auto); }
      return new Promise((resolve) => { calls.push({ origin, expectedId, settled: false, resolve }); });
    },
    settleOrigin(origin, verdict) {
      for (let i = calls.length - 1; i >= 0; i -= 1) {
        if (calls[i].origin === origin && calls[i].settled !== true) {
          calls[i].settled = true;
          calls[i].resolve(verdict);
          return i;
        }
      }
      return -1;
    },
    callsFor: (origin) => calls.filter((call) => call.origin === origin),
  };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

/** A coordinator row with a PINNED LAN url and no relay of its own — the relay comes from memory. */
const pinnedRow = (coordinatorId) => ({
  instanceId: coordinatorId, url: LAN_URL, urls: [LAN_URL],
  lanTls: { fingerprint: FINGERPRINT, urls: [LAN_URL] }, peer: {},
});

/** a coordinator row that NAMES its relay origin (`peer.relayOrigins`) — no memory involved. */
const relayRow = (coordinatorId, extra = {}) => ({
  ...pinnedRow(coordinatorId),
  peer: { relayOrigins: [RELAY] },
  ...extra,
});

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

/** The boot state object every rig here hands to `startPoolUplinkAtBoot`. */
function makeBootState(row, coordinatorId = 'coord') {
  return {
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
}

/** A dialer double that dials nothing — for the rigs that read the PLAN and never run the loop. */
function makeIdleDialer() {
  return { start() {}, stop() {}, isLive: () => true, status: () => [] };
}

/**
 * Boot the production wiring with the REAL pool dialer (so the reach link watch is the real one) and
 * capture every `dialer.start` — the observable dial list and its reason — plus the reach dialer's own
 * forwarded `onLinkChange` seam. `forceConnected` makes the dialer report a live attach.
 */
function bootRig({ proof, row = pinnedRow('coord'), coordinatorId = 'coord', forceConnected = false, outboundOnly = true } = {}) {
  const clock = makeClock();
  const watch = makeWatchInterval();
  const ifaces = { current: { en0: [{ address: '192.0.2.10', family: 'IPv4', internal: false }] } };
  const starts = [];
  let onLinkChange = null;
  const originalCreate = poolUplinkModule.createPoolDialer;
  poolUplinkModule.createPoolDialer = (opts) => {
    onLinkChange = opts.onLinkChange;
    const dialer = originalCreate({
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
    if (forceConnected) {
      dialer.status = () => [{ grantId: 'g', state: 'connected', url: `${LAN_URL}/api/reach/attach`, remote: '203.0.113.9:443', since: 1, lastError: null, lastErrorCode: null }];
    }
    const originalStart = dialer.start;
    dialer.start = (args) => {
      starts.push({ urls: (args && args.urls ? args.urls : []).slice(), reason: (args && args.reason) || '' });
      return originalStart.call(dialer, args);
    };
    return dialer;
  };
  try {
    boot.startPoolUplinkAtBoot(makeBootState(row, coordinatorId), {
      refreshSession: { _buildInstanceManifest: () => ({ executionHost: { displayName: 'Me' } }) },
      reachApi: { _defaultSelfIdentity: () => ({ displayName: 'Me' }) },
      now: () => clock.now(),
      setTimeout: (fn, ms) => clock.setTimeout(fn, ms),
      clearTimeout: (id) => clock.clearTimeout(id),
      setInterval: () => ({ unref() {} }),
      clearInterval: () => {},
      outboundOnly: () => outboundOnly,
      aliasOrigin: '',
      logger: null,
      machineLink: {},
      mesh: null,
      verifyOriginIdentity: proof.verify,
      upsertMachineRow: async () => {},
    });
  } finally {
    poolUplinkModule.createPoolDialer = originalCreate;
  }
  return {
    clock, watch, ifaces, starts,
    /** The reach dialer's own forwarded link-change seam (what its watch calls). */
    onLinkChange: (reason) => onLinkChange(reason),
  };
}

/**
 * boot with `uplink.start` CAPTURED instead of run, so a test can read the PLAN
 * (`assignment()` + `candidateKinds()`) for a member the uplink would never dial — the only way to
 * observe the rule for a member that is NOT outbound-only.
 */
function capturePlan({ proof, row = relayRow('coord'), outboundOnly = true } = {}) {
  const clock = makeClock();
  const captured = [];
  const realStart = poolUplinkModule.start;
  poolUplinkModule.start = (deps) => { captured.push(deps); return true; };
  try {
    boot.startPoolUplinkAtBoot(makeBootState(row), {
      refreshSession: { _buildInstanceManifest: () => ({ executionHost: { displayName: 'Me' } }) },
      reachApi: { _defaultSelfIdentity: () => ({ displayName: 'Me' }) },
      now: () => clock.now(),
      setTimeout: () => ({ unref() {} }),
      clearTimeout: () => {},
      outboundOnly: () => outboundOnly,
      aliasOrigin: '',
      logger: null,
      machineLink: {},
      mesh: null,
      dialer: makeIdleDialer(),
      verifyOriginIdentity: proof.verify,
      upsertMachineRow: async () => {},
    });
  } finally {
    poolUplinkModule.start = realStart;
  }
  return {
    clock,
    plan() {
      const deps = captured[captured.length - 1];
      if (!deps) return { urls: [], kinds: [] };
      const assignment = deps.assignment() || {};
      const kinds = typeof deps.candidateKinds === 'function' ? (deps.candidateKinds() || []) : [];
      return { urls: (assignment.urls || []).slice(), kinds: kinds.slice() };
    },
    settle(verdict) { return proof.settleOrigin(RELAY, verdict); },
  };
}

/** The dial list of the LAST start (the standing loop's own plan). */
const lastUrls = (rig) => (rig.starts.length ? rig.starts[rig.starts.length - 1].urls : []);
/** The reason of the LAST start. */
const lastReason = (rig) => (rig.starts.length ? rig.starts[rig.starts.length - 1].reason : '');
/** Does the uplink report a live attach? (the same rows /api/machine-self projects) */
const isConnected = () => {
  const rows = (poolUplinkModule.status() || {}).dialer;
  return Array.isArray(rows) && rows.some((row) => row && row.state === 'connected');
};
/** Move the interface map so the real watch reports a fingerprint delta ("an address was added"). */
function networkUp(rig, address = '198.51.100.7') {
  rig.ifaces.current = { en0: [{ address, family: 'IPv4', internal: false }] };
}

afterEach(() => {
  try { poolUplinkModule.stop(); } catch { /* expected: never armed in some tests */ }
  poolUplinkModule._resetForTests();
  boot._resetOriginVerdictsForTests();
});

// =============================================================================================
// A wake dials at once over a proven relay; the failing re-proof keeps the plan;
// the network coming up dials and re-proves again with no backoff wait.
// =============================================================================================

test('a wake dials at once, probe_failed keeps the plan, and the network coming up dials again', async () => {
  // The relay is in memory because a PRIOR proof passed for it (`_rememberProvenOrigin` writes on a
  // pass); the member then slept off-LAN and the network never came back.
  memory.rememberOrigin('coord', RELAY, { now: 1 });
  const proof = makeProofStub();
  const rig = bootRig({ proof });
  await flush();

  // Boot: the remembered relay is a candidate on the very first plan and the loop dialled it.
  assert.ok(lastUrls(rig).includes(RELAY), 'the remembered relay is dialled at boot');
  assert.equal(lastReason(rig), 'outbound_only', 'the boot dial names its own reason');

  // The boot proof fails while the network is down. The plan keeps a REMEMBERED origin dialled, so the
  // relay stays in the plan and on disk — a failed proof is not a demotion.
  assert.ok(proof.settleOrigin(RELAY, PROOF_FAIL) >= 0, 'the boot proof ran');
  await flush();
  assert.ok(lastUrls(rig).includes(RELAY), 'the relay stays in the plan');
  assert.equal(isConnected(), false, 'the link is down');

  // W A K E — a 15-minute sleep, then the real monitor sees the >15 s timer gap and forwards `wake`.
  const dialsBeforeWake = rig.starts.length;
  rig.clock.advance(15 * 60_000);
  assert.equal(rig.watch.tick(), REASON_WAKE, 'a >15 s timer gap is a WAKE (link-watch.js:163)');
  await flush();
  assert.equal(rig.starts.length, dialsBeforeWake + 1, 'the wake started ONE dial at once — no 30 s tick waited');
  assert.equal(lastReason(rig), 'link_change', 'and the wake dial names its own reason');

  // The wake also RESET THE PROOF BACKOFF: the re-prove reaches the network instead of being answered
  // from the shared helper's failed-proof cache (without the reset `verifyOriginIdentity` is never
  // called).
  assert.equal(proof.callsFor(RELAY).length, 2, 'the wake re-proved the relay — the proof backoff was reset');

  // The network is still down, so that fresh proof FAILS. The plan must not churn — this is the
  // "dial list changed" storm the keep rule removes.
  const dialsBeforeFail = rig.starts.length;
  assert.ok(proof.settleOrigin(RELAY, PROOF_FAIL) >= 0, 'the wake\'s fresh proof failed');
  await flush();
  assert.ok(lastUrls(rig).includes(RELAY), 'the failing proof still holds the relay candidate');
  assert.equal(rig.starts.length, dialsBeforeFail, 'and the dial list did not churn');

  // The network comes UP ("an address was added"): the interface delta is a network change, and it
  // dials at once (the re-prove is pinned above: a wake's fresh proof reaches the network). The gap here
  // is 5 s, BELOW the monitor's 15 s wake threshold, so the reason really is `network_change` and not
  // `wake` (link-watch.js:163 wins the reason when the gap is large: :163-170).
  rig.clock.advance(5_000);
  networkUp(rig);
  assert.equal(rig.watch.tick(), REASON_NETWORK_CHANGE, 'the interface delta is a network_change');
  await flush();
  assert.equal(rig.starts.length, dialsBeforeFail + 1, 'the network change dialled at once');
  assert.equal(lastReason(rig), 'link_change', 'with the link-change reason');
  assert.ok(lastUrls(rig).includes(RELAY), 'the relay is still the plan');
});

// =============================================================================================
// The same wake over a relay whose proof is currently PASSING — the dial happens, and the pass
// (which costs nothing to keep) refreshes the verdict rather than churning the plan.
// =============================================================================================

test('a wake over a proven, remembered relay dials at once and never churns the plan', async () => {
  memory.rememberOrigin('coord', RELAY, { now: 1 });
  const proof = makeProofStub();
  const rig = bootRig({ proof });
  await flush();
  assert.ok(proof.settleOrigin(RELAY, PROOF_PASS) >= 0, 'the relay was PROVEN');
  await flush();
  assert.equal(lastReason(rig), 'proof_proven', 'the pass dialled over the fresh verdict');

  const dialsBeforeWake = rig.starts.length;
  rig.clock.advance(15 * 60_000);
  assert.equal(rig.watch.tick(), REASON_WAKE);
  await flush();
  assert.ok(rig.starts.length > dialsBeforeWake, 'the wake dialled at once');
  // The wake's OWN dial comes first, with the link-change reason; the cached pass that answers the
  // re-prove beside it may then refresh the verdict (`proof_proven`) — a pass costs nothing to keep, so
  // that second dial is expected, not a churn of the plan.
  assert.equal(rig.starts[dialsBeforeWake].reason, 'link_change', 'the wake dial is the link-change dial');
  assert.ok(lastUrls(rig).includes(RELAY), 'the proven relay is still the plan');
});

// =============================================================================================
// A wake and the event that follows it inside the window are ONE link change.
// =============================================================================================

test('two link-change events inside the debounce window produce one redial', async () => {
  memory.rememberOrigin('coord', RELAY, { now: 1 });
  const proof = makeProofStub();
  const rig = bootRig({ proof });
  await flush();
  assert.ok(proof.settleOrigin(RELAY, PROOF_PASS) >= 0);
  await flush();
  const before = rig.starts.length;

  // W A K E — one dial.
  rig.clock.advance(DEFAULT_GAP_MS + 1_000);
  assert.equal(rig.watch.tick(), REASON_WAKE);
  await flush();
  assert.equal(rig.starts.length, before + 1, 'the wake dialled once');
  assert.equal(lastReason(rig), 'link_change');

  // A SECOND wake 500 ms later — delivered on the reach dialer's own forwarded seam (the monitor cannot
  // emit two `wake`s inside 1 s: `wake` needs a >15 s tick gap, link-watch.js:30/:163, so the same-second
  // pair it CAN produce is wake + network_change). It must NOT dial again.
  rig.clock.advance(500);
  rig.onLinkChange(REASON_WAKE);
  await flush();
  assert.equal(rig.starts.length, before + 1, 'the coalesced second wake did not dial again');

  // Past the window, a genuinely new event dials again.
  rig.clock.advance(5_000);
  rig.onLinkChange(REASON_NETWORK_CHANGE);
  await flush();
  assert.equal(rig.starts.length, before + 2, 'a later link change is a new event');
  assert.equal(lastReason(rig), 'link_change');
});

// =============================================================================================
// The failure path of the call `_onLinkChange` added — a wake over a CONNECTED loop is a no-op.
// =============================================================================================

test('a wake over a live attach does not dial again (redial refuses a connected loop)', async () => {
  memory.rememberOrigin('coord', RELAY, { now: 1 });
  const proof = makeProofStub();
  const rig = bootRig({ proof, forceConnected: true });
  await flush();
  assert.equal(isConnected(), true, 'the harness reports a live attach');

  const before = rig.starts.length;
  rig.clock.advance(DEFAULT_GAP_MS + 1_000);
  assert.equal(rig.watch.tick(), REASON_WAKE, 'the wake is still reported');
  await flush();
  assert.equal(rig.starts.length, before, 'a wake over a healthy link never restarts it');
  assert.equal(isConnected(), true, 'and the attach is still there');
});

// =============================================================================================
// The third failure path of the call `_onLinkChange` added — a wake must never override the
// owner's DROP (`redial` refuses a suspended uplink, lib/pool-uplink.js:455).
// =============================================================================================

test('a wake while the owner has dropped the uplink never dials', async () => {
  memory.rememberOrigin('coord', RELAY, { now: 1 });
  const proof = makeProofStub();
  const rig = bootRig({ proof });
  await flush();
  const dialsBeforeDrop = rig.starts.length;
  assert.ok(dialsBeforeDrop >= 1, 'the uplink dialled before the owner dropped it');

  poolUplinkModule.suspend(60_000);
  assert.equal(poolUplinkModule.isSuspended(), true, 'the owner dropped the uplink');

  // The drop stops the dialer, which stops AND clears its link watch (`lib/reach-dialer.js:723-727`), so
  // after a drop there is no watch left to tick — a wake can only arrive on the reach dialer's own
  // forwarded seam. Deliver it there: it must still not dial.
  rig.clock.advance(DEFAULT_GAP_MS + 1_000);
  rig.onLinkChange(REASON_WAKE);
  await flush();
  assert.equal(rig.starts.length, dialsBeforeDrop, 'a wake never overrides the owner\'s drop');
});

// =============================================================================================
// an outbound-only member keeps its ONLY lane when the proof fails.
// =============================================================================================

test('off-LAN, an un-remembered relay survives a failed proof — through a wake and quiet ticks', async () => {
  // The relay is NOT in memory (`rememberOrigin` is never called): this is the incident's shape — the
  // row names its relay origin, and nothing has ever proven it on this box.
  const proof = makeProofStub();
  const rig = bootRig({ proof, row: relayRow('coord') });
  await flush();

  // Boot: the relay proof is in flight, so the plan is proof-first — only the pinned LAN url is dialled.
  assert.equal(proof.callsFor(RELAY).length, 1, 'the boot plan read kicked the relay proof');
  assert.ok(!lastUrls(rig).includes(RELAY), 'an UNPROVEN relay is not dialled yet (proof-first, unchanged)');

  // The proof fails with a TRANSPORT code. Off-LAN this is the member's only lane: the plan keeps it.
  assert.ok(proof.settleOrigin(RELAY, PROOF_FAIL) >= 0, 'the boot proof failed');
  await flush();
  assert.ok(lastUrls(rig).includes(RELAY), 'a transport failure off-LAN still dials the relay');

  // W A K E — the machine slept; the real monitor reports it and `_onLinkChange` clears the failed
  // verdicts and re-proves. The fresh proof fails again, exactly as it did for 5.5 h in the incident.
  rig.clock.advance(DEFAULT_GAP_MS + 1_000);
  assert.equal(rig.watch.tick(), REASON_WAKE, 'the sleep is a wake');
  await flush();
  assert.ok(proof.callsFor(RELAY).length >= 2, 'the wake re-proved the relay (the backoff was reset)');
  assert.ok(proof.settleOrigin(RELAY, PROOF_FAIL) >= 0, 'the wake\'s fresh proof failed too');
  await flush();
  assert.ok(lastUrls(rig).includes(RELAY), 'the relay is dialled again after the wake');

  // Several ticks with NO further event. A drop would churn the list down to LAN-only (`dial_list_changed`);
  // the run must be steady instead.
  for (let i = 0; i < 4; i += 1) {
    rig.clock.advance(30_000);
    poolUplinkModule.tick();
    await flush();
    assert.ok(lastUrls(rig).includes(RELAY), `tick ${i + 1}: the relay is still the only off-LAN lane`);
  }
});

// =============================================================================================
// `origin_foreign` is still a demotion — a DIFFERENT instance answered.
// =============================================================================================

test('off-LAN, a relay whose proof is `origin_foreign` IS dropped', async () => {
  const proof = makeProofStub();
  const rig = bootRig({ proof, row: relayRow('coord') });
  await flush();
  assert.equal(proof.callsFor(RELAY).length, 1, 'the relay proof ran');

  assert.ok(proof.settleOrigin(RELAY, { ok: false, code: 'origin_foreign', instanceId: 'someone-else' }) >= 0);
  await flush();
  assert.ok(!lastUrls(rig).includes(RELAY), 'identity is not a transport fact: a foreign instance demotes the relay');
  assert.ok(lastUrls(rig).includes(LAN_URL), 'and the plan falls back to the row\'s own addresses');
});

// =============================================================================================
// a member WITH a LAN route keeps today's rule — an unproven relay is dropped.
// =============================================================================================

test('a member that is NOT outbound-only keeps today\'s plan rule exactly', async () => {
  const proof = makeProofStub();
  // `uplink.start` is captured rather than run: the plan is what this test is about, and a non-outbound
  // member dials nothing anyway.
  const { plan, settle } = capturePlan({ proof, row: relayRow('coord'), outboundOnly: false });
  await flush();
  assert.equal(proof.callsFor(RELAY).length, 1, 'the plan read kicked the relay proof');

  settle(PROOF_FAIL);
  await flush();
  const failed = plan();
  assert.deepEqual(failed.urls, [LAN_URL], 'with a LAN route an unproven relay is still dropped');
  assert.deepEqual(failed.kinds, ['lan'], 'and only the LAN candidate remains');

  // The same plan DOES admit the relay once its proof passes — the rule is proof-first, not
  // relay-blind. Both caches are process module state, so drop the first rig's verdicts before the
  // second boot reads the same `coord|<relay>` key.
  boot._resetOriginVerdictsForTests();
  require('../lib/verified-origin-identity')._resetForTests();
  const passed = capturePlan({ proof: makeProofStub(PROOF_PASS), row: relayRow('coord'), outboundOnly: false });
  await flush();
  assert.deepEqual(passed.plan().urls, [LAN_URL, RELAY], 'a PROVEN relay is in the plan');
});

test('a kept failure goes after every passing candidate and before the loopback forwards', async () => {
  const LOOPBACK = 'http://127.0.0.1:3556';
  const proof = makeProofStub();
  const row = relayRow('coord', { urls: [LAN_URL, LOOPBACK] });
  const { plan, settle } = capturePlan({ proof, row, outboundOnly: true });
  await flush();
  settle(PROOF_FAIL);
  await flush();
  const withFailure = plan();
  assert.deepEqual(withFailure.urls, [LAN_URL, RELAY, LOOPBACK], 'the kept relay precedes the loopback forward');
  assert.deepEqual(withFailure.kinds, ['lan', 'relay', 'loopback'], 'and its kind is still `relay`');
});
