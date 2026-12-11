'use strict';

// tests/pool-uplink-reprove-redial.test.js — the urgent redial case:
// after the uplink drops, a later PASSING proof must re-dial AT ONCE — a CTM boot must not be the
// only thing that dials again.
//
// Root cause: `_startDial` latches
// `dialing = true` (lib/pool-uplink.js:405/:411) and the only clearers need the dialer's loop ROW to
// vanish; the reach dialer keeps its row while it backs off (lib/reach-dialer.js:349-372). So a proof
// that flips failed→ok changes no dial list and reaches no start rule — the uplink waits forever.
//
//   The link is up; it drops (the loop row still stands, backing off); the plan list does NOT
//           change; a proof then PASSES ⇒ a fresh dial happens at once, with no tick in between;
//   The dialer GAVE UP (its loop row is gone) before the proof came back ⇒ the redial still
//           dials (a fresh loop), and the uplink stays dialing;
//   The redial is refused while the owner has the uplink dropped ('suspended') and on an
//           unarmed uplink ('idle'), and never restarts an already-linked loop;
//   Every dial attempt logs `[pool-uplink] dial attempt url=<origin> reason=<...>` (an origin,
//           never a token/query) and a link that closes logs `[pool-uplink] link closed reason=<...>`.
//
// The `describe` at the bottom of this file pins a SECOND behaviour of the same wiring (moved in from
// the former tests/pool-uplink-proof-log.test.js, which exercised the same lib/pool-uplink-boot.js):
//
// THE INCIDENT. An outbound-only member suspended for 12 s; afterwards every relay proof failed
// `probe_failed` for 5.5 h. The log showed ONE
//   `[pool-uplink] origin proof kind=relay ok=false code=probe_failed`
// line at the start and nothing after, and the error that made the proof fail was discarded — so the
// reason was unrecoverable from the box's own log.
//
// WHAT THE MOVED TESTS PIN:
//   a `verifyOriginIdentity` fetch rejection carries its error code as `cause`
//          (`UND_ERR_CONNECT_TIMEOUT` here); a non-2xx is `http_<status>`; an unreadable body is `body`;
//          a manifest naming no instance is `no_instance`; a response with no usable status is `no_status`.
//   three identical failed verdicts for one key inside 10 min print exactly ONE line; a fourth,
//          at +10 min, prints ONE more line naming `fails=4`.
//   after `_onLinkChange` (or the `_resetOriginLogStamps` it calls) the next identical failure
//          prints again.
//   no printed line ever contains a url, a `Bearer` header or a token.
//
// Also pinned (shapes the moved tests did not get from a prompt example): the `err.code` / `err.name` /
// nameless fallback chain, the 40-character bound, an HTTP response object with NO usable status, a PASS
// carrying no `cause` at all, a failure whose CAUSE changed mid-run, and an identical PASS never
// repeating.
//
// Tier: unit, hermetic by construction — the injected clock owns every timer, the dialer is a fake, and
// nothing binds a port, spawns a process or writes inside the tree. Generic names only.

const { test, describe, before, beforeEach, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const poolUplinkModule = require('../lib/pool-uplink');
const { createPoolUplink } = poolUplinkModule;
const boot = require('../lib/pool-uplink-boot');
const peerIdentity = require('../lib/peer-identity');
const helper = require('../lib/verified-origin-identity');
const memory = require('../lib/pool-uplink-origin-memory');

// The proof-pass wiring writes the proven origin to the on-disk memory — a per-file temp CTM_DATA_DIR
// keeps it off the real one. Nothing binds a port.
let dataDir = '';
let savedDataDir;
before(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-redial-'));
  savedDataDir = process.env.CTM_DATA_DIR;
  process.env.CTM_DATA_DIR = dataDir;
});
after(() => {
  if (savedDataDir === undefined) delete process.env.CTM_DATA_DIR;
  else process.env.CTM_DATA_DIR = savedDataDir;
  fs.rmSync(dataDir, { recursive: true, force: true });
});
beforeEach(() => {
  poolUplinkModule._resetForTests();
  boot._resetOriginVerdictsForTests();
});

const flush = () => new Promise((resolve) => setImmediate(resolve));

const COORD = 'coord-a';
const SELF = 'member-b';
const LAN = 'https://lan.example:3656';
const RELAY = 'https://relay.example';

/** A fake pool dialer whose loop row STANDS while it backs off, and can be made to vanish ("gave up"). */
function makeDialer() {
  const starts = [];
  let stops = 0;
  let connected = false;
  let live = true;
  // The url the CURRENT attempt is on (the reach dialer walks the roster; a reconnect moves it).
  let url = LAN;
  let lastError = null;
  return {
    starts,
    stops: () => stops,
    setConnected: (v) => { connected = v === true; },
    setLive: (v) => { live = v === true; },
    setUrl: (v) => { url = v; },
    setLastError: (v) => { lastError = v; },
    start: (args) => { starts.push({ coordinatorId: args.coordinatorId, urls: args.urls.slice(), reason: args.reason }); },
    stop: () => { stops += 1; },
    isLive: () => live,
    status: () => (live
      ? [{ grantId: 'g', state: connected ? 'connected' : 'backoff', url, remote: '', since: 0, lastError, lastErrorCode: null }]
      : []),
  };
}

function makeClock(start = 1_000_000) {
  let now = start;
  return { now: () => now };
}

function makeUplink({ outboundOnly = true, probe = () => null, lan = () => false, urls = [LAN, RELAY] } = {}) {
  const clock = makeClock();
  const dialer = makeDialer();
  const lines = [];
  const timers = [];
  const uplink = createPoolUplink({
    enabled: true,
    outboundOnly: () => outboundOnly,
    assignment: () => ({ coordinatorId: COORD, selfId: SELF, urls }),
    probeReader: probe,
    lanReader: lan,
    dialer,
    logger: { info: (m, meta) => lines.push({ level: 'info', message: m, meta }), warn: (m, meta) => lines.push({ level: 'warn', message: m, meta }) },
    now: () => clock.now(),
    setInterval: (fn, ms) => { timers.push({ fn, ms }); return { unref() {} }; },
    clearInterval: () => {},
  });
  return { uplink, dialer, lines, timers };
}

/** The plan urls the standing loop was last started on. */
const lastStartUrls = (dialer) => (dialer.starts.length ? dialer.starts[dialer.starts.length - 1].urls : []);

// ── a proof pass re-dials at once, list unchanged ───────────────────────────────────────────────────

test('a proof PASS re-dials at once even when the plan list did not change', () => {
  const rig = makeUplink({ outboundOnly: true });
  rig.uplink.start(); // tick 1: outbound-only dials at once
  assert.equal(rig.dialer.starts.length, 1, 'the first dial happened');
  assert.deepEqual(lastStartUrls(rig.dialer), [LAN, RELAY]);

  // The link comes up.
  rig.dialer.setConnected(true);
  assert.equal(rig.uplink.tick(), 'dialing', 'tick 2: still dialing, linked');
  assert.equal(rig.dialer.starts.length, 1, 'a linked loop is never restarted');

  // The link DROPS. The reach dialer keeps its loop row while it backs off (`isLive()` stays true), so
  // the uplink's own "the loop ended on its own" reset never fires, and the plan list is unchanged:
  // on the current code NOTHING can dial again.
  rig.dialer.setConnected(false);
  rig.dialer.setLastError('ping_timeout');
  assert.equal(rig.uplink.tick(), 'dialing', 'tick 3: the loop still stands, backing off');
  assert.equal(rig.dialer.starts.length, 1, 'a backoff with no list change does not dial (the latch)');

  // Proofs fail for a while.
  for (let i = 0; i < 5; i += 1) rig.uplink.tick();
  assert.equal(rig.dialer.starts.length, 1, 'no proof, no dial');

  // A proof PASSES for a candidate already in the plan. The uplink is NOT linked.
  rig.dialer.setUrl(RELAY);
  const out = rig.uplink.redial('proof_proven');
  assert.equal(out, 'dialing', 'the redial dialled');
  assert.equal(rig.dialer.starts.length, 2, 'a FRESH dial happened at once — no tick in between');
  assert.equal(rig.dialer.stops(), 1, 'the stale backing-off loop was stopped once');
  assert.deepEqual(lastStartUrls(rig.dialer), [LAN, RELAY], 'the new loop is on the current plan');

  // And it keeps standing: the next tick does not restart it again.
  rig.uplink.tick();
  assert.equal(rig.dialer.starts.length, 2, 'no redial churn on the next tick');
  rig.uplink.stop();
});

// ── a proof pass re-dials after the dialer gave up ──────────────────────────────────────────────────

test('a proof PASS re-dials after the dialer gave up with its row gone', () => {
  const rig = makeUplink({ outboundOnly: true });
  rig.uplink.start();
  assert.equal(rig.dialer.starts.length, 1);
  // The dialer GAVE UP: its loop row is gone (an ended/orphaned loop), but the uplink has not ticked yet
  // — `dialing` is still latched true.
  rig.dialer.setLive(false);
  rig.dialer.setConnected(false);
  assert.equal(rig.dialer.status().length, 0, 'no loop row stands');

  // The proof comes back before any tick.
  const out = rig.uplink.redial('proof_proven');
  assert.equal(out, 'dialing');
  assert.equal(rig.dialer.starts.length, 2, 'a fresh loop was dialled');
  assert.deepEqual(lastStartUrls(rig.dialer), [LAN, RELAY], 'on the current plan');

  // A later tick keeps it dialing (the gave-up row no longer trips the reset).
  rig.dialer.setLive(true);
  assert.equal(rig.uplink.tick(), 'dialing');
  assert.equal(rig.dialer.starts.length, 2, 'no churn');
  rig.uplink.stop();
});

// ── the redial is refused while suspended, unarmed or linked ─────────────────────────────────────────

test('the redial is refused while suspended, on an unarmed uplink, and for a linked loop', () => {
  const rig = makeUplink({ outboundOnly: true });
  // Unarmed: no tick loop has ever run ⇒ nothing to re-dial.
  assert.equal(rig.uplink.redial('proof_proven'), 'idle');
  assert.equal(rig.dialer.starts.length, 0);

  rig.uplink.start();
  assert.equal(rig.dialer.starts.length, 1);

  // Already linked: a proof landing must never tear a working link down.
  rig.dialer.setConnected(true);
  assert.equal(rig.uplink.redial('proof_proven'), 'linked');
  assert.equal(rig.dialer.starts.length, 1, 'no restart of a linked loop');
  assert.equal(rig.dialer.stops(), 0);

  // The owner dropped the uplink: a proof landing must not fight the drop.
  rig.dialer.setConnected(false);
  rig.uplink.suspend(30_000);
  assert.equal(rig.uplink.redial('proof_proven'), 'suspended');
  assert.equal(rig.dialer.starts.length, 1, 'no dial while dropped');
  rig.uplink.resume();
  rig.uplink.stop();
});

// ── every dial attempt and link close is logged ───────────────────────────────────────────────────

test('every dial attempt and every link close is logged with an origin and a reason', () => {
  const rig = makeUplink({ outboundOnly: true, urls: [`${RELAY}/reach?token=SUPERSECRET`, LAN] });
  rig.uplink.start();

  const dialLines = rig.lines.filter((line) => String(line.message).startsWith('[pool-uplink] dial attempt'));
  assert.ok(dialLines.length >= 1, 'the first dial was logged');
  assert.match(dialLines[0].message, /^\[pool-uplink\] dial attempt url=https:\/\/relay\.example reason=outbound_only$/);
  assert.equal(dialLines[0].meta.url, 'https://relay.example', 'logged as an ORIGIN — no path, no query');
  assert.equal(dialLines[0].meta.reason, 'outbound_only');
  assert.ok(!JSON.stringify(rig.lines).includes('SUPERSECRET'), 'no token ever reaches a log line');

  // The link comes up, then closes. The uplink notices on the next tick and names the reason.
  rig.dialer.setConnected(true);
  rig.uplink.tick();
  rig.dialer.setConnected(false);
  rig.dialer.setLastError('ping_timeout');
  rig.uplink.tick();

  const closeLines = rig.lines.filter((line) => String(line.message).startsWith('[pool-uplink] link closed'));
  assert.equal(closeLines.length, 1, 'exactly one link-close line');
  assert.equal(closeLines[0].message, '[pool-uplink] link closed reason=ping_timeout', 'the dialer\'s own reason is named');

  // The redial logs its own attempt with the caller's reason.
  rig.uplink.redial('proof_proven');
  const after = rig.lines.filter((line) => String(line.message).startsWith('[pool-uplink] dial attempt'));
  assert.equal(after.length, 2, 'the redial logged its attempt too');
  assert.equal(after[1].meta.reason, 'proof_proven');
  rig.uplink.stop();
});

// ── the production wiring actually calls it ────────────────────────────────────────────────────────

test('the boot wiring redials the moment a proof PASSES while nothing is linked', async () => {
  const boot = require('../lib/pool-uplink-boot');
  const poolUplinkModule = require('../lib/pool-uplink');
  const dialer = makeDialer();
  const proof = {
    calls: [],
    verify: (origin, expectedId) => new Promise((resolve) => { proof.calls.push({ origin, expectedId, resolve }); }),
  };
  const row = { instanceId: COORD, url: LAN, urls: [LAN], lanTls: null, peer: { relayOrigins: [RELAY] } };
  const S = {
    populationConfiguration: {
      currentPopulationConfiguration: () => ({ configured: true, assignment: { poolId: 'pool-1', coordinatorIds: [COORD] } }),
      activePoolId: () => 'pool-1',
    },
    machineRegistry: { listMachines: () => ({ machines: [row] }) },
    dbModule: {},
    populationSelfInstanceId: () => SELF,
    _ctmStartTime: 0,
    _listenerServers: [],
    _reachAppServer: null,
  };
  boot.startPoolUplinkAtBoot(S, {
    refreshSession: { _buildInstanceManifest: () => ({ executionHost: { displayName: 'Me' } }) },
    reachApi: { _defaultSelfIdentity: () => ({ displayName: 'Me' }) },
    now: () => 1_000_000,
    setTimeout: () => ({ unref() {} }),
    clearTimeout: () => {},
    outboundOnly: () => true,
    dialer,
    aliasOrigin: '',
    logger: null,
    machineLink: {},
    mesh: null,
    verifyOriginIdentity: proof.verify,
    upsertMachineRow: async () => {},
  });

  // The boot tick dialled the plan it had (the relay candidate is proof-first, so it is not in it yet).
  assert.equal(dialer.starts.length, 1, 'the boot tick dialled');
  assert.ok(!dialer.starts[0].urls.includes(RELAY), 'the unproven relay is not dialled yet');
  await flush(); // the proof runs off the plan read (a microtask), never synchronously
  const relayCall = proof.calls.find((call) => call.origin === RELAY);
  assert.ok(relayCall, 'the relay candidate was proof-read');

  // The proof PASSES while nothing is linked.
  relayCall.resolve({ ok: true, code: 'ok', peer: { memberKey: 'k' } });
  await flush(); await flush(); await flush();

  assert.ok(dialer.starts.length >= 2, 'a proof PASS forced a fresh dial — no 30 s tick, no boot');
  assert.equal(dialer.starts[dialer.starts.length - 1].reason, 'proof_proven', 'the proof-driven redial ran');
  assert.ok(dialer.starts[dialer.starts.length - 1].urls.includes(RELAY), 'on the plan that now admits the relay');

  poolUplinkModule.stop();
});

// ── while a candidate is proven, the reconnect backoff is capped ────────────────────────────────────

class FakeWs {
  static instances = [];
  static reset() { FakeWs.instances = []; }
  static get last() { return FakeWs.instances[FakeWs.instances.length - 1]; }
  constructor(url, options) { this.url = url; this.options = options; this._h = new Map(); FakeWs.instances.push(this); }
  on(event, fn) { const l = this._h.get(event) || []; l.push(fn); this._h.set(event, l); return this; }
  emit(event, ...args) { for (const fn of [...(this._h.get(event) || [])]) fn(...args); return this; }
  ping() {}
  close() {}
}

/** A reach dialer whose dial ALWAYS fails: every close schedules the next attempt on the ladder. */
function makeFailingReach({ maxBackoffMs } = {}) {
  const GRANT = 'grant-redial01';
  const ATTACH_TOKEN = 'ctmattach1_' + 'fixtureid0003.' + 'z'.repeat(12) + '';
  const record = { grantId: GRANT, attachToken: ATTACH_TOKEN, revokedAt: null, orphanedAt: null, expiresAt: null, urls: ['http://127.0.0.1:1'] };
  const pending = new Map();
  let seq = 0;
  const delays = [];
  const deps = {
    grants: { get: () => record, list: () => [record], markOrphaned: () => {}, flush: () => Promise.resolve() },
    httpServer: null,
    WebSocketImpl: FakeWs,
    createWebSocketStream: () => ({ on() {}, pipe() {}, destroy() {} }),
    serveLink: () => ({ close() {} }),
    now: () => 1_000_000,
    setTimeout: (fn, ms) => { delays.push(ms); seq += 1; pending.set(seq, fn); return seq; },
    clearTimeout: (id) => { pending.delete(id); },
    random: () => 0.999999,
    rowForUrl: () => null,
    isLanHost: () => false,
  };
  if (maxBackoffMs !== undefined) deps.maxBackoffMs = maxBackoffMs;
  const { createReachDialer } = require('../lib/reach-dialer');
  const dialer = createReachDialer(deps);
  return {
    dialer,
    delays,
    /** Fail the current dial and immediately run the reconnect timer it armed. */
    failAndRetry() {
      const ws = FakeWs.last;
      ws.emit('error', Object.assign(new Error('boom'), { code: 'ECONNREFUSED' }));
      ws.emit('close', 1006, '');
      const id = [...pending.keys()][pending.size - 1];
      const fn = pending.get(id);
      pending.delete(id);
      if (fn) fn();
    },
  };
}

test('with a candidate proven the reconnect ladder is capped at PROVEN_BACKOFF_MAX_MS', () => {
  const { PROVEN_BACKOFF_MAX_MS } = require('../lib/reach-dialer');
  assert.equal(PROVEN_BACKOFF_MAX_MS, 3_000, 'the named constant and its value');

  FakeWs.reset();
  const capped = makeFailingReach({ maxBackoffMs: () => PROVEN_BACKOFF_MAX_MS });
  capped.dialer.start();
  for (let i = 0; i < 4; i += 1) capped.failAndRetry();
  assert.ok(capped.delays.length >= 3, 'the ladder scheduled several attempts');
  assert.ok(Math.max(...capped.delays) <= PROVEN_BACKOFF_MAX_MS, `every delay ≤ ${PROVEN_BACKOFF_MAX_MS} (got ${capped.delays.join(',')})`);
  assert.ok(capped.delays[capped.delays.length - 1] > 0, 'the ladder still backs off — not a hot loop');
  capped.dialer.stop();

  // Contrast: the default ladder climbs past the cap.
  FakeWs.reset();
  const uncapped = makeFailingReach();
  uncapped.dialer.start();
  for (let i = 0; i < 4; i += 1) uncapped.failAndRetry();
  assert.ok(Math.max(...uncapped.delays) > PROVEN_BACKOFF_MAX_MS, `the default ladder exceeds the cap (got ${uncapped.delays.join(',')})`);
  uncapped.dialer.stop();
});

// =============================================================================================
// — a failed origin proof names its cause; an identical failure re-prints at a bounded rate
// =============================================================================================
//
// Moved here from tests/pool-uplink-proof-log.test.js (the landing gate's test-file-count and
// test-reach ceilings both count a new file; see the header). Both files drove the same
// lib/pool-uplink-boot.js wiring, so the fixtures keep their own hooks inside this `describe` and
// cannot leak into the tests above.
//
// Tier: UNIT, hermetic. The clock, every timer and the dialer are injected; the proof is a stub the test
// settles; the origin memory lives in a per-file temp CTM_DATA_DIR. Nothing is waited on, no port is
// bound, nothing is written inside the tree. Generic names only.

describe('the origin proof failure log', () => {
  // generic fixtures only.
  const FINGERPRINT = 'a'.repeat(64);
  const CONNECT_TIMEOUT = { ok: false, code: 'probe_failed', cause: 'UND_ERR_CONNECT_TIMEOUT' };

  let proofDataDir = '';
  let savedProofDataDir;
  let realLog = null;
  let printed = [];

  before(() => {
    proofDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-pool-uplink-proof-log-'));
    savedProofDataDir = process.env.CTM_DATA_DIR;
    process.env.CTM_DATA_DIR = proofDataDir;
    realLog = console.log;
  });

  beforeEach(() => {
    fs.rmSync(memory.filePath(proofDataDir), { force: true });
    printed = [];
    // The origin-proof line is written to the box's own console (`_logOriginVerdictChange`); capture it.
    console.log = (...args) => { printed.push(args.map((value) => String(value)).join(' ')); };
  });

  afterEach(() => {
    console.log = realLog;
    try { poolUplinkModule.stop(); } catch { /* expected: never armed in some tests */ }
    poolUplinkModule._resetForTests();
    boot._resetOriginVerdictsForTests();
  });

  after(() => {
    if (savedProofDataDir === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = savedProofDataDir;
    fs.rmSync(proofDataDir, { recursive: true, force: true });
  });

  /** Every captured `[pool-uplink] origin proof …` line. */
  const proofLines = () => printed.filter((line) => line.startsWith('[pool-uplink] origin proof'));

  /** A hand-driven clock: `now` moves only when `advance` is called. */
  function makeClock(start = 1_000_000) {
    let now = start;
    return { now: () => now, advance(ms) { now += Math.max(0, Number(ms) || 0); } };
  }

  /** A fake dialer: records every start, reports "live but not connected" so a failure's window escalates. */
  function makeDialer() {
    const starts = [];
    return {
      starts,
      start: (args) => { starts.push({ coordinatorId: args.coordinatorId, urls: (args.urls || []).slice(), reason: args.reason }); },
      stop: () => {},
      isLive: () => true,
      status: () => [{ grantId: 'g', state: 'backoff', url: LAN, remote: '', since: 0, lastError: null, lastErrorCode: null }],
    };
  }

  /** A proof stub that resolves immediately with the verdict `set()` most recently held. */
  function makeProof(verdict = CONNECT_TIMEOUT) {
    const calls = [];
    let next = verdict;
    return {
      calls,
      set(value) { next = value; },
      verify: (origin, expectedId) => { calls.push({ origin, expectedId }); return Promise.resolve(next); },
    };
  }

  /** A coordinator row that names the relay origin (a `relay` candidate on every plan read). */
  const relayRow = (coordinatorId = COORD) => ({
    instanceId: coordinatorId, url: LAN, urls: [LAN],
    lanTls: { fingerprint: FINGERPRINT, urls: [LAN] }, peer: { relayOrigins: [RELAY] },
  });

  /**
   * Boot the production wiring with an injected clock, fake dialer and proof stub. The dialer factory is
   * patched only to capture the boot's own `onLinkChange` closure (so a test can drive a link change); the
   * uplink itself is the real module.
   */
  function bootRig({ proof, outboundOnly = true, row = relayRow() } = {}) {
    const clock = makeClock();
    const dialer = makeDialer();
    const originalCreate = poolUplinkModule.createPoolDialer;
    let onLinkChange = null;
    poolUplinkModule.createPoolDialer = (opts) => { onLinkChange = opts.onLinkChange; return dialer; };
    try {
      boot.startPoolUplinkAtBoot({
        populationConfiguration: {
          currentPopulationConfiguration: () => ({ configured: true, assignment: { poolId: 'pool-1', coordinatorIds: [COORD] } }),
          activePoolId: () => 'pool-1',
        },
        machineRegistry: { listMachines: () => ({ machines: [row] }) },
        dbModule: {},
        populationSelfInstanceId: () => 'me',
        _ctmStartTime: 0,
        _listenerServers: [],
        _reachAppServer: null,
      }, {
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
        verifyOriginIdentity: proof.verify,
        upsertMachineRow: async () => {},
      });
    } finally {
      poolUplinkModule.createPoolDialer = originalCreate;
    }
    return {
      clock,
      dialer,
      proof,
      tick: () => poolUplinkModule.tick(),
      linkChange: (reason) => onLinkChange(reason),
    };
  }

  /**
   * Run one more proof attempt: advance past the failure window, drop the shared helper's own real-clock
   * cache (it TTLs on `Date.now()`, so a simulated window must be modelled — see
   * tests/pool-uplink-boot-walk.test.js:310-313), then read the plan again.
   */
  async function nextProof(rig, advanceMs = 30_000) {
    rig.clock.advance(advanceMs);
    helper._resetForTests();
    rig.tick();
    await flush();
  }

  // =============================================================================================
  // — a failure verdict names its cause
  // =============================================================================================

  test('a fetch rejection carries its error code as `cause`', async () => {
    const error = Object.assign(new Error('connect timeout'), { cause: { code: 'UND_ERR_CONNECT_TIMEOUT' } });
    const verdict = await peerIdentity.verifyOriginIdentity(RELAY, COORD, {
      fetchImpl: () => Promise.reject(error), bearer: 'fixture-bearer', deadlineMs: 1_000,
    });
    assert.deepEqual(verdict, { ok: false, code: 'probe_failed', cause: 'UND_ERR_CONNECT_TIMEOUT' });
  });

  test('`err.code`, `err.name`, a non-2xx status, an unreadable body and no instance are all caused', async () => {
    const byCode = await peerIdentity.verifyOriginIdentity(RELAY, COORD, {
      fetchImpl: () => Promise.reject(Object.assign(new Error('dns'), { code: 'ENOTFOUND' })), bearer: '', deadlineMs: 1_000,
    });
    assert.equal(byCode.cause, 'ENOTFOUND', 'a bare `err.code` is named');

    const byName = await peerIdentity.verifyOriginIdentity(RELAY, COORD, {
      fetchImpl: () => Promise.reject(Object.assign(new Error('aborted'), { name: 'TimeoutError' })), bearer: '', deadlineMs: 1_000,
    });
    assert.equal(byName.cause, 'TimeoutError', 'a DOMException-style abort names only `name`');

    const unauthorized = await peerIdentity.verifyOriginIdentity(RELAY, COORD, {
      fetchImpl: () => Promise.resolve({ status: 401 }), bearer: '', deadlineMs: 1_000,
    });
    assert.deepEqual(unauthorized, { ok: false, code: 'http_401', cause: 'http_401' });

    const notJson = await peerIdentity.verifyOriginIdentity(RELAY, COORD, {
      fetchImpl: () => Promise.resolve({ status: 200, text: async () => '<html>nope</html>' }), bearer: '', deadlineMs: 1_000,
    });
    assert.deepEqual(notJson, { ok: false, code: 'probe_failed', cause: 'body' });

    const noInstance = await peerIdentity.verifyOriginIdentity(RELAY, COORD, {
      fetchImpl: () => Promise.resolve({ status: 200, text: async () => JSON.stringify({ peer: {} }) }), bearer: '', deadlineMs: 1_000,
    });
    assert.deepEqual(noInstance, { ok: false, code: 'probe_failed', cause: 'no_instance' });

    // A `cause` is bounded to 40 characters whatever the error names.
    const long = await peerIdentity.verifyOriginIdentity(RELAY, COORD, {
      fetchImpl: () => Promise.reject(Object.assign(new Error('x'), { code: 'E'.repeat(200) })), bearer: '', deadlineMs: 1_000,
    });
    assert.equal(long.cause.length, 40, 'the cause is capped at 40 characters');

    // An error naming NOTHING is still a bounded name — never `undefined`.
    const nameless = await peerIdentity.verifyOriginIdentity(RELAY, COORD, {
      fetchImpl: () => Promise.reject(new Error('no code, no name is still Error')),
      bearer: '', deadlineMs: 1_000,
    });
    assert.equal(nameless.cause, 'Error', 'the fallback chain ends at `err.name`');

    // A response object that is not an HTTP exchange at all (no usable status) never completed a
    // request — it is a `probe_failed`, not a 200 and not an `http_NaN`.
    const noStatus = await peerIdentity.verifyOriginIdentity(RELAY, COORD, {
      fetchImpl: () => Promise.resolve({}), bearer: '', deadlineMs: 1_000,
    });
    assert.deepEqual(noStatus, { ok: false, code: 'probe_failed', cause: 'no_status' });

    // A PASS is untouched: no `cause`, exactly as before.
    const pass = await peerIdentity.verifyOriginIdentity(RELAY, COORD, {
      fetchImpl: () => Promise.resolve({
        status: 200,
        text: async () => JSON.stringify({ instanceId: COORD, peer: { memberKey: 'k' } }),
      }),
      bearer: '', deadlineMs: 1_000,
    });
    assert.equal(pass.ok, true);
    assert.equal(pass.cause, undefined, 'a pass carries no `cause`');
  });

  // =============================================================================================
  // — an identical failure is re-printed at a bounded rate, naming the run
  // =============================================================================================

  test('three identical failures print one line; a fourth after 10 min prints again with fails=4', async () => {
    const proof = makeProof(CONNECT_TIMEOUT);
    const rig = bootRig({ proof });
    await flush();

    assert.equal(proof.calls.length, 1, 'the boot plan read kicks the relay proof');
    assert.equal(printed.length, 1, 'the first failure prints exactly one line');
    assert.equal(proofLines()[0],
      `[pool-uplink] origin proof kind=relay ok=false code=probe_failed cause=UND_ERR_CONNECT_TIMEOUT fails=1 since=${new Date(1_000_000).toISOString()}`,
      'the line names the kind, the code, the cause, the run of failures and when it started');

    // Two more IDENTICAL failures inside the repeat window: no further line.
    await nextProof(rig);
    await nextProof(rig);
    assert.equal(proof.calls.length, 3, 'three failures reached the prover');
    assert.equal(printed.length, 1, 'three identical failures print exactly ONE line');

    // The fourth failure 10 minutes after the first: the run is re-printed, with its count.
    await nextProof(rig, 600_000);
    assert.equal(proof.calls.length, 4, 'a fourth proof ran');
    const lines = proofLines();
    assert.equal(lines.length, 2, 'the 4th identical failure prints one more line');
    assert.match(lines[1], /fails=4/, 'the repeat line names the run of 4 failures');
    assert.match(lines[1], /since=\d{4}-\d{2}-\d{2}T/, 'and when the run started');
    assert.ok(lines[1].includes(`since=${new Date(1_000_000).toISOString()}`), 'the run start is the FIRST failure, not the fourth');
  });

  test('a failure whose CAUSE changed prints again at once — the stamp folds the cause in', async () => {
    const proof = makeProof(CONNECT_TIMEOUT);
    const rig = bootRig({ proof });
    await flush();
    assert.equal(printed.length, 1, 'the first failure printed');

    proof.set({ ok: false, code: 'probe_failed', cause: 'ECONNRESET' });
    await nextProof(rig);
    assert.equal(printed.length, 2, 'a DIFFERENT cause is a new line, not a repeat');
    assert.match(proofLines()[1], /cause=ECONNRESET/);
  });

  test('an identical PASS is printed once and never repeated', async () => {
    const proof = makeProof({ ok: true, code: 'ok' });
    const rig = bootRig({ proof });
    await flush();
    assert.equal(proofLines().length, 1, 'the pass printed one line');
    assert.equal(proofLines()[0], '[pool-uplink] origin proof kind=relay ok=true code=ok',
      'a pass carries no cause/fails/since — there is no run to describe');

    // A second identical pass, well past the repeat window: still silent (the window is for FAILURES).
    await nextProof(rig, 700_000);
    assert.equal(proofLines().length, 1, 'an identical pass never re-prints');
  });

  // =============================================================================================
  // — a link change re-prints the first proof, even when it fails identically
  // =============================================================================================

  test('after a link change the next identical failure prints again', async () => {
    const proof = makeProof(CONNECT_TIMEOUT);
    const rig = bootRig({ proof });
    await flush();
    await nextProof(rig);
    assert.equal(printed.length, 1, 'two identical failures printed one line');

    // A WAKE / network change: `_onLinkChange` clears the transport-class verdicts, resets the logged
    // lines and re-proves at once — the operator must SEE the fresh proof.
    rig.clock.advance(5_000);
    rig.linkChange('wake');
    await flush();
    await flush();
    assert.equal(printed.length, 2, 'the first proof after the link change prints');
    const [first, second] = proofLines();
    assert.equal(second.split(' since=')[0], first.split(' since=')[0],
      'the line is the SAME verdict — only the reset made it print again');
    // The link change cleared the transport-class verdict, so this is a FRESH run: `since` moves with it.
    assert.ok(second.includes(`since=${new Date(1_035_000).toISOString()}`),
      'the run start moved to the fresh proof (the wake cleared the failed verdict)');
    assert.ok(second.includes('fails=1'), 'the fresh run starts its count again');
  });

  test('`_resetOriginLogStamps` alone re-prints the next identical failure', async () => {
    const proof = makeProof(CONNECT_TIMEOUT);
    const rig = bootRig({ proof });
    await flush();
    await nextProof(rig);
    assert.equal(printed.length, 1);

    boot._resetOriginLogStamps(COORD);
    await nextProof(rig);
    assert.equal(printed.length, 2, 'the directly-driven reset also re-prints');
  });

  // =============================================================================================
  // — no printed line ever carries a url, a bearer header or a token
  // =============================================================================================

  test('no origin-proof line contains a url, a Bearer header or a token', async () => {
    // The relay origin is a real url in the plan; a pass would write a member key. Force two DIFFERENT
    // failures so both the first line and a repeat line exist, then a pass.
    const proof = makeProof({ ok: false, code: 'http_401', cause: 'http_401' });
    const rig = bootRig({ proof });
    await flush();
    proof.set({ ok: false, code: 'probe_failed', cause: 'UND_ERR_CONNECT_TIMEOUT' });
    await nextProof(rig, 600_000);
    assert.ok(printed.length >= 2, 'both lines were captured');

    for (const line of printed) {
      assert.ok(!line.includes('https://'), `no url in: ${line}`);
      assert.ok(!line.includes('Bearer'), `no bearer header in: ${line}`);
      assert.ok(!line.includes('fixture-bearer'), `no token in: ${line}`);
      assert.ok(!line.includes(LAN) && !line.includes(RELAY), 'neither origin appears');
    }
  });
});
