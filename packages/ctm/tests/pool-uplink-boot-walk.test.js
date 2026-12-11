'use strict';

// tests/pool-uplink-boot-walk.test.js — the off-LAN BOOT WALK to the relay, with NO owner action
//
// THE GAP. `lib/pool-uplink-boot.js` `_poolPlan()` keeps a relay/alias candidate only once identity has
// PROVEN the origin (`_originVerified`). On a cold boot the first plan read is synchronous, a cache miss
// kicks ONE background proof and answers `false`, so the FIRST plan names only the `lan` candidate. Off
// the home LAN the `lan` dial black-holes; the loop re-aims onto relay only when a later plan read
// admits it. The question this file pins: how long, and does it happen with no owner action.
//
// THE FIX (this change, all in lib/pool-uplink-boot.js):
//   * PRE-WARM — the proofs are kicked OFF the tick at `startPoolUplinkAtBoot` time (the plan read runs
//     synchronously and the proof in the background), so they are in flight from boot, not only from the
//     first dial;
//   * NUDGE — `_onVerdict` re-reads the plan the moment a proof LANDS, so a candidate the proof just
//     admitted is dialled at once rather than on the next 30 s tick;
//   * FAILURE RETRY — a FAILED verdict is cached on `lib/verified-origin-identity.js`'s own escalating
//     window (2,4,8,…60 s), not the flat 60 s a pass holds, and `_onVerdict` schedules the next plan read
//     at that window — but only while the loop has no live link (the flat window is kept once linked).
//
// The origin memory narrows that walk for a REMEMBERED
// origin: one a past proof passed for the coordinator is offered on EVERY plan read and SEEDED ok,
// so it is dialled on the first plan while its fresh proof runs alongside. Only a row-named relay
// whose origin was never proven still walks proof-first.
//
// Tier: unit. Every timer and the clock are injected, the dialer is a fake that records `start`/`stop`,
// and the identity proof is a stub the test resolves by hand — nothing is waited on, no port is bound.

const { test, before, beforeEach, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const boot = require('../lib/pool-uplink-boot');
const poolUplinkModule = require('../lib/pool-uplink');
const { TICK_MS } = require('../lib/pool-uplink');
const { REACH_DIAL_HANDSHAKE_MS, BACKOFF_MIN_MS } = require('../lib/reach-dialer');
const memory = require('../lib/pool-uplink-origin-memory');

// Generic names only.
const LAN_URL = 'https://lan.example:3656';         // the coordinator's pinned LAN url — black-holes off-LAN
const RELAY_URL = 'https://relay.example.test';      // the coordinator's relay origin — the off-LAN candidate
const REMEMBERED_URL = 'https://c.r.example.test';   // an origin a PRIOR proof passed for
const REMEMBERED_URL_2 = 'https://d.r.example.test'; // a second remembered origin (newest-first ordering)
const FINGERPRINT = 'a'.repeat(64);

// The origin memory file lives in `getDataDir()` — a per-file temp
// CTM_DATA_DIR here, so a boot walk never touches the real data dir and never leaks between tests.
let dataDir = '';
let savedDataDir;

before(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-pool-uplink-walk-'));
  savedDataDir = process.env.CTM_DATA_DIR;
  process.env.CTM_DATA_DIR = dataDir;
});

beforeEach(() => {
  fs.rmSync(memory.filePath(dataDir), { force: true });
});

after(() => {
  if (savedDataDir === undefined) delete process.env.CTM_DATA_DIR;
  else process.env.CTM_DATA_DIR = savedDataDir;
  fs.rmSync(dataDir, { recursive: true, force: true });
});

/** A hand-driven clock: `now` moves only when a timer fires, and every delay is recorded. */
function makeClock(start = 1_000_000) {
  let now = start;
  let seq = 0;
  const timers = new Map();
  const delays = [];
  return {
    now: () => now,
    delays,
    setTimeout(fn, ms) {
      seq += 1;
      delays.push(Number(ms) || 0);
      timers.set(seq, { at: now + Math.max(0, Number(ms) || 0), seq, fn });
      return seq;
    },
    clearTimeout(id) { timers.delete(id); },
    pending: () => timers.size,
    /** Advance to the next armed timer and fire it (returning false when none is armed). */
    fireNext() {
      let best = null;
      for (const [id, t] of timers) {
        if (!best || t.at < best.t.at || (t.at === best.t.at && t.seq < best.t.seq)) best = { id, t };
      }
      if (!best) return false;
      timers.delete(best.id);
      now = best.t.at;
      best.t.fn();
      return true;
    },
  };
}

/**
 * A fake pool dialer: records every start/stop. Its loop STANDS (`isLive()` true) while it dials the
 * coordinator; `setLive(true)` turns that into a live ATTACH (`status()` `'connected'`), which is the
 * second "is this loop linked?" signal the re-aim rule reads.
 */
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
    isLive: () => true, // a dial loop stands (it is dialling/backing off)
    status: () => [{ grantId: 'g', state: connected ? 'connected' : 'connecting', url: '', lastError: null }],
  };
}

/** A proof stub: every call parks a resolver the test settles by hand (in call order). */
function makeProofStub() {
  const calls = [];
  return {
    calls,
    /** `verifyOriginIdentity(origin, expectedId)` — a promise the test resolves via `settle`. */
    verify: (origin, expectedId) => new Promise((resolve) => { calls.push({ origin, expectedId, resolve }); }),
    settle: (index, verdict) => calls[index].resolve(verdict),
  };
}

const coordinatorRow = () => ({
  instanceId: 'coord',
  url: LAN_URL,
  urls: [LAN_URL],
  lanTls: { fingerprint: FINGERPRINT, urls: [LAN_URL] },
  peer: { memberKey: 'k', relayOrigins: [RELAY_URL] },
});

// The OBSERVED shape — an outbound-only member's coordinator row with NO peer block, NO pin and a
// single LAN url (a hub ssh-forward copy black-holes off-LAN), while the member's own relay is off (so
// no alias anchor). Nothing here names a relay origin, so only the memory can offer one.
const lanOnlyRow = () => ({
  instanceId: 'coord',
  url: LAN_URL,
  urls: [LAN_URL],
  lanTls: null,
  peer: {},
});

// A row whose ONLY address is a dead loopback forward (`*.localhost`) — it is dialled LAST.
const LOOPBACK_URL = 'http://box.localhost:3556';
const loopbackOnlyRow = () => ({
  instanceId: 'coord',
  url: LOOPBACK_URL,
  urls: [LOOPBACK_URL],
  lanTls: null,
  peer: {},
});

/**
 * Boot the production wiring with injected fakes. Returns the handles a test drives: the fake dialer,
 * the proof stub, the clock, and `tick()` (the module singleton the production nudge calls).
 */
function bootRig({ proof, outboundOnly = true, row = coordinatorRow() } = {}) {
  const clock = makeClock();
  const dialer = makeDialer();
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
    now: () => clock.now(),
    setTimeout: (fn, ms) => clock.setTimeout(fn, ms),
    clearTimeout: (id) => clock.clearTimeout(id),
    outboundOnly: () => outboundOnly,
    dialer,
    aliasOrigin: '', // no alias candidate: this file pins the LAN + relay walk only
    logger: null,
    machineLink: {},
    mesh: null,
    verifyOriginIdentity: proof.verify,
    // The proof PASSES store the member key; a unit file must never reach the real DB writer.
    upsertMachineRow: async () => {},
  });
  return { S, clock, dialer, proof, tick: () => poolUplinkModule.tick() };
}

/** Let every parked promise chain run (microtasks + one macrotask turn). */
const flush = () => new Promise((resolve) => setImmediate(resolve));

afterEach(() => {
  try { poolUplinkModule.stop(); } catch { /* expected: never armed in some tests */ }
  poolUplinkModule._resetForTests();
  boot._resetOriginVerdictsForTests();
});

// =============================================================================================
// The first plan names ONLY lan; the fix re-aims it onto relay off the tick
// =============================================================================================

test('the first plan is lan-only, and a fast proof re-aims the loop onto relay with NO tick and no owner action', async () => {
  const proof = makeProofStub();
  const rig = bootRig({ proof });
  await flush(); // the proof kick is queued off the plan read; let it reach the verifier

  // The pre-warm kicked the relay proof at boot (the plan read runs it in the background) and the first
  // tick joined that one proof — never a second dial for the same origin.
  assert.equal(proof.calls.length, 1, 'exactly ONE proof in flight at boot (the pre-warm, joined by tick 1)');
  assert.equal(proof.calls[0].origin, RELAY_URL);
  assert.equal(proof.calls[0].expectedId, 'coord');

  // THE GAP: the first plan names the black-holed lan candidate alone — relay is not admitted yet.
  assert.equal(rig.dialer.starts.length, 1, 'the first tick started exactly one dial loop');
  assert.deepEqual(rig.dialer.starts[0].urls, [LAN_URL], 'the first plan is lan-only (the proof has not landed)');
  assert.equal(rig.dialer.starts[0].urls.includes(RELAY_URL), false, 'relay is not in the first plan');

  // The proof lands (a pass). The nudge re-reads the plan AT ONCE — no clock advance, no second tick.
  proof.settle(0, { ok: true, code: 'ok', peer: { memberKey: 'k', relayOrigins: [RELAY_URL] } });
  await flush();

  assert.equal(rig.clock.now(), 1_000_000, 'the re-aim cost ZERO simulated time (it did not wait for a tick)');
  assert.equal(rig.dialer.stops(), 1, 'the stale lan-only loop was stopped once');
  assert.equal(rig.dialer.starts.length, 2, 'the loop was re-aimed onto the new list');
  assert.deepEqual(rig.dialer.starts[1].urls, [LAN_URL, RELAY_URL], 'the new list names relay (LAN first)');
  assert.deepEqual(rig.dialer.starts[1].urls, [LAN_URL, RELAY_URL]);

  // A pass is cached for the flat window once, so no retry timer was armed.
  assert.equal(rig.clock.pending(), 0, 'a PASS arms no retry timer');
});

test('a LINKED loop is never restarted (the nudge only re-reads; the rules keep a linked loop)', async () => {
  const proof = makeProofStub();
  const rig = bootRig({ proof });
  rig.dialer.setLive(true); // the loop really attached
  await flush();

  proof.settle(0, { ok: true, code: 'ok', peer: { memberKey: 'k', relayOrigins: [RELAY_URL] } });
  await flush();

  assert.equal(rig.dialer.starts.length, 1, 'a LINKED loop is never restarted by the nudge');
  assert.equal(rig.dialer.stops(), 0, 'and never stopped');
});

// =============================================================================================
// The NEGATIVE case: the first proof FAILS, then succeeds after the cache window
// =============================================================================================

test('a FAILED first proof retries sooner than 60 s (while unlinked) and still re-aims within the bound', async () => {
  const proof = makeProofStub();
  const rig = bootRig({ proof });
  await flush();
  assert.deepEqual(rig.dialer.starts[0].urls, [LAN_URL], 'the first plan is lan-only');

  // The first proof FAILS: the verdict is a failure, so the boot arms a retry on the SHORT window
  // (`PROOF_RETRY.firstMs` = 2 s), NOT the flat 60 s a pass holds.
  proof.settle(0, { ok: false, code: 'probe_failed' });
  await flush();

  assert.deepEqual(rig.clock.delays, [2_000], 'a failed verdict retries after the helper’s 2 s window');
  assert.equal(rig.clock.pending(), 1, 'exactly one retry is armed');
  assert.equal(rig.dialer.starts.length, 1, 'the loop is not re-aimed onto nothing while relay is unproven');

  // The window elapses. `lib/verified-origin-identity.js` caches its own verdict on the REAL clock, so
  // the test drops both caches to model "the window elapsed" (its own TTL is the same 2 s in production).
  boot._resetOriginVerdictsForTests();
  assert.equal(rig.clock.fireNext(), true, 'the retry timer fired');
  await flush(); // the retry's plan read kicks the proof off the tick

  // The retry re-reads the plan and kicks the proof again; THIS time it passes.
  assert.equal(proof.calls.length, 2, 'the retry proved the origin again');
  proof.settle(1, { ok: true, code: 'ok', peer: { memberKey: 'k', relayOrigins: [RELAY_URL] } });
  await flush();

  assert.equal(rig.dialer.stops(), 1, 'the stale lan-only loop was stopped once');
  assert.equal(rig.dialer.starts.length, 2, 'the loop was re-aimed onto the new list');
  assert.deepEqual(rig.dialer.starts[1].urls, [LAN_URL, RELAY_URL], 'the new list names relay');

  // THE BOUND: the whole walk fits inside one tick's worth of simulated time plus the dial walk, and it
  // finished WITHOUT ever reaching the second 30 s tick — no owner action, no `only` filter.
  const elapsed = rig.clock.now() - 1_000_000;
  const bound = TICK_MS + REACH_DIAL_HANDSHAKE_MS + BACKOFF_MIN_MS;
  assert.equal(elapsed, 2_000, 'the re-aim waited the 2 s failure window only');
  assert.ok(elapsed < TICK_MS, `re-aimed inside one tick (${elapsed} ms < ${TICK_MS} ms)`);
  assert.ok(elapsed + REACH_DIAL_HANDSHAKE_MS + BACKOFF_MIN_MS <= bound,
    `boot-to-relay is bounded (${elapsed + REACH_DIAL_HANDSHAKE_MS + BACKOFF_MIN_MS} ms ≤ ${bound} ms)`);
});

test('the failure window escalates (2,4,8,…) so a repeated failure cannot storm', async () => {
  const proof = makeProofStub();
  const rig = bootRig({ proof });
  await flush();

  proof.settle(0, { ok: false, code: 'probe_failed' });
  await flush();
  assert.deepEqual(rig.clock.delays, [2_000], 'first failure: 2 s');

  // Drop only the SHARED HELPER's cache (its TTL runs on the real clock, so a simulated-window test must
  // model its expiry). The boot module's own verdict map is KEPT — it is what carries the CONSECUTIVE
  // failure count across attempts, and `rig.clock.fireNext()` already advanced past its 2 s window.
  require('../lib/verified-origin-identity')._resetForTests();
  rig.clock.fireNext();
  await flush(); // the retry's plan read kicks the proof off the tick
  proof.settle(1, { ok: false, code: 'probe_failed' });
  await flush();
  assert.deepEqual(rig.clock.delays, [2_000, 4_000], 'second consecutive failure: 4 s (escalating, not a flat 60 s)');
});

// =============================================================================================
// No candidate is dialled unproven; the plan read stays synchronous
// =============================================================================================

test('relay is dialled ONLY after its proof passes — an unproven relay is never in a plan', async () => {
  const proof = makeProofStub();
  const rig = bootRig({ proof });
  await flush();

  // Drive several ticks with the proof still in flight: relay must never appear.
  for (let i = 0; i < 3; i += 1) rig.tick();
  assert.equal(rig.dialer.starts.length, 1, 'a standing loop is not re-dialled while nothing links it');
  assert.deepEqual(rig.dialer.starts[0].urls, [LAN_URL], 'relay is only ever dialled after its proof passes');
  assert.equal(proof.calls.length, 1, 'the in-flight proof is joined, never duplicated');
});

// =============================================================================================
// The peer-to-peer shape is untouched: a non-outbound member booting the same row
// =============================================================================================

test('the normal (non-outbound) start rule is untouched — the nudge still re-reads and re-aims', async () => {
  const proof = makeProofStub();
  const rig = bootRig({ proof, outboundOnly: false });
  await flush();

  // No outbound-only override: the first tick reads the plan (kicking the proof) but starts nothing yet
  // (the probe is UNKNOWN inside the boot grace and the normal rules wait) — the first plan is lan-only.
  assert.equal(rig.dialer.starts.length, 0, 'the normal start rule has not fired on the first tick');

  proof.settle(0, { ok: true, code: 'ok', peer: { memberKey: 'k', relayOrigins: [RELAY_URL] } });
  await flush();
  // The nudge re-read the plan; the rules still wait (nothing links the loop), and no loop was started
  // behind the normal rule — the nudge changes WHEN the plan is read, never WHICH rule fires.
  assert.equal(rig.dialer.starts.length, 0, 'the nudge does not start a loop the normal rules would not');
});

// =============================================================================================
// The uplink REMEMBERS a proven origin
// =============================================================================================

test('a PASSING relay proof writes the origin to the memory file', async () => {
  const proof = makeProofStub();
  const rig = bootRig({ proof });
  await flush();

  assert.deepEqual(memory.readRememberedOrigins('coord'), [], 'nothing is remembered before a proof passes');
  proof.settle(0, { ok: true, code: 'ok', peer: { memberKey: 'k', relayOrigins: [RELAY_URL] } });
  await flush();

  assert.deepEqual(memory.readRememberedOrigins('coord'), [RELAY_URL], 'the passing origin is remembered');
  assert.equal(rig.dialer.starts.length >= 1, true);
});

test('a FAILING relay proof writes nothing', async () => {
  const proof = makeProofStub();
  bootRig({ proof });
  await flush();

  proof.settle(0, { ok: false, code: 'probe_failed' });
  await flush();
  assert.deepEqual(memory.readRememberedOrigins('coord'), [], 'a failed proof remembers nothing');
});

test('a row with no relay origin is offered the remembered origin at once, and re-proved alongside', async () => {
  // A PRIOR process proved this origin for 'coord' — the row no longer names it.
  memory.rememberOrigin('coord', REMEMBERED_URL, { now: 1 });

  const proof = makeProofStub();
  const rig = bootRig({ proof, row: lanOnlyRow() });
  await flush();

  // A remembered origin is SEEDED ok and
  // dialled on the FIRST plan — the fresh proof still runs alongside (identity is re-checked off the
  // tick), it just no longer GATES the dial. (The old rule admitted it only after the proof landed.)
  assert.equal(rig.dialer.starts.length, 1, 'the first tick started exactly one dial loop');
  assert.deepEqual(rig.dialer.starts[0].urls, [LAN_URL, REMEMBERED_URL], 'the remembered origin is dialled at once');
  assert.equal(proof.calls.length, 1, 'the remembered origin is re-proved alongside the dial');
  assert.equal(proof.calls[0].origin, REMEMBERED_URL);

  proof.settle(0, { ok: true, code: 'ok', peer: { memberKey: 'k' } });
  await flush();

  assert.deepEqual(rig.dialer.starts[rig.dialer.starts.length - 1].urls, [LAN_URL, REMEMBERED_URL],
    'a PASS keeps the same plan — the loop is never re-aimed off a remembered origin');
});

test('a remembered origin is merged even when the row names a relay of its own', async () => {
  memory.rememberOrigin('coord', REMEMBERED_URL, { now: 1 });

  const proof = makeProofStub();
  const rig = bootRig({ proof }); // coordinatorRow() names RELAY_URL in peer.relayOrigins
  await flush();

  // The remembered origin is a candidate on the FIRST plan (seeded, dialled at once); the row's own
  // unproven relay is proof-first, so it is not admitted until its proof passes. A row relay no longer
  // suppresses the remembered origin (the old `candidates.some(...)` gate is gone).
  assert.deepEqual(rig.dialer.starts[0].urls, [LAN_URL, REMEMBERED_URL],
    'the remembered origin is merged beside the row candidates, before any proof lands');

  const relayIndex = proof.calls.findIndex((call) => call.origin === RELAY_URL);
  assert.ok(relayIndex >= 0, 'the row relay is still proven');
  proof.settle(relayIndex, { ok: true, code: 'ok', peer: { memberKey: 'k', relayOrigins: [RELAY_URL] } });
  await flush();

  const urls = rig.dialer.starts[rig.dialer.starts.length - 1].urls;
  assert.deepEqual(urls, [LAN_URL, RELAY_URL, REMEMBERED_URL], 'both the row relay and the remembered origin are dialled');
});

test('a remembered relay is dialled BEFORE a dead loopback forward at once (loopback stays LAST)', async () => {
  memory.rememberOrigin('coord', REMEMBERED_URL, { now: 1 });

  const proof = makeProofStub();
  const rig = bootRig({ proof, row: loopbackOnlyRow() });
  await flush();
  assert.deepEqual(rig.dialer.starts[0].urls, [REMEMBERED_URL, LOOPBACK_URL],
    'the remembered origin is dialled at once, before the dead forward');
  assert.equal(proof.calls[0].origin, REMEMBERED_URL, 'the remembered origin is the proof subject');

  proof.settle(0, { ok: true, code: 'ok', peer: { memberKey: 'k' } });
  await flush();
  assert.deepEqual(rig.dialer.starts[rig.dialer.starts.length - 1].urls, [REMEMBERED_URL, LOOPBACK_URL],
    'the real origin stays before the dead forward');
});

test('a remembered origin equal to the row’s OWN url is not duplicated', async () => {
  // The row's own url IS the remembered relay origin (a relay origin carried as `url`). Classified by
  // what the url IS, the row already offers it, so the memory adds nothing (no duplicate dial).
  memory.rememberOrigin('coord', REMEMBERED_URL, { now: 1 });
  const row = { instanceId: 'coord', url: REMEMBERED_URL, urls: [REMEMBERED_URL], lanTls: null, peer: {} };

  const proof = makeProofStub();
  const rig = bootRig({ proof, row });
  await flush();

  const urls = rig.dialer.starts[rig.dialer.starts.length - 1].urls;
  assert.deepEqual(urls, [REMEMBERED_URL], 'the origin appears exactly once');
  assert.equal(proof.calls.length, 0, 'the row already names it (kind `other`), so the memory adds no proof subject');
});

test('every remembered origin for the coordinator is offered (LAN stays first)', async () => {
  memory.rememberOrigin('coord', REMEMBERED_URL, { now: 1 });
  memory.rememberOrigin('coord', REMEMBERED_URL_2, { now: 2 });

  const proof = makeProofStub();
  const rig = bootRig({ proof, row: lanOnlyRow() });
  await flush();
  assert.deepEqual(proof.calls.map((call) => call.origin).sort(), [REMEMBERED_URL, REMEMBERED_URL_2].sort(), 'both remembered origins are offered as candidates');

  proof.settle(0, { ok: true, code: 'ok', peer: { memberKey: 'k' } });
  proof.settle(1, { ok: true, code: 'ok', peer: { memberKey: 'k' } });
  await flush();
  const urls = rig.dialer.starts[rig.dialer.starts.length - 1].urls;
  assert.equal(urls[0], LAN_URL, 'the row’s own candidate stays first');
  assert.deepEqual(urls.slice(1).sort(), [REMEMBERED_URL, REMEMBERED_URL_2].sort(), 'both remembered origins follow');
});
