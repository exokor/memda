'use strict';
// @test-inputs: ../lib/api/owner-asks.js ../lib/api-router.js ../lib/owner-asks.js ../lib/owner-ask-ledger.js ../lib/owner-asks-hub.js ../lib/mobile-notification-dispatcher.js

// The "Alarm-once test": the
// UNSEEN SWEEP — the 30 s timer that turns an ask nobody's screen reported displaying into
// exactly one alarm: one log line, one `notifyOwnerAsk` push (reason `unseen`), and one rebuilt frame whose
// `unseenSince` reaches every hub with a bumped `seq`.
//
// TIER: integration, not unit. The sweep lives in the route module (`../lib/api/owner-asks`), which requires
// `../lib/api-router` at its top level — tools/classify-test-tier.js tags such a file `requires-heavy-module`
// and tools/tier-placement-lint.js is a ratchet over the unit tier only.
//
// DI + fake timers only: the clock, the interval functions, the socket-count seam and the push sink are all
// injected, so nothing here opens a port, a real timer, a db or a wall clock. Fixtures are invented
// (box-a1, hub-z9, ids like 0a1b2c3d) — never a real machine name or ask id.

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  _unseenSweepTick,
  _startUnseenSweep,
  _notifyOwnerAskEvent,
  OWNER_ASK_UNSEEN_SWEEP_MS,
} = require('../lib/api/owner-asks');
const ownerAsks = require('../lib/owner-asks');
const { createOwnerAskLedger, OWNER_ASK_UNSEEN_ALARM_MS } = require('../lib/owner-ask-ledger');
const { createOwnerAskHub } = require('../lib/owner-asks-hub');
const { MobileNotificationDispatcher } = require('../lib/mobile-notification-dispatcher');
const { PEER_CONTROL_SCOPE } = require('../lib/auth-rules');

const BOX = 'box-a1';
const ASK_ID = 'grant:0a1b2c3d';

/** The outbox test's fake clock, copied so this file owns no real timer. */
function makeTimers() {
  let nowMs = 1_000_000;
  let nextId = 1;
  const timers = new Map();
  return {
    now: () => nowMs,
    setNow: (ms) => { nowMs = ms; },
    setTimeout: (fn, ms) => { const id = nextId++; timers.set(id, { id, fn, at: nowMs + Number(ms || 0), interval: 0 }); return id; },
    clearTimeout: (id) => { timers.delete(id); },
    setInterval: (fn, ms) => { const id = nextId++; timers.set(id, { id, fn, at: nowMs + Number(ms || 0), interval: Math.max(1, Number(ms || 0)) }); return id; },
    clearInterval: (id) => { timers.delete(id); },
    advance(ms) {
      const target = nowMs + ms;
      for (let guard = 0; guard < 10000; guard += 1) {
        let earliest = null;
        for (const timer of timers.values()) if (!earliest || timer.at < earliest.at) earliest = timer;
        if (!earliest || earliest.at > target) break;
        nowMs = earliest.at;
        if (earliest.interval) earliest.at = nowMs + earliest.interval;
        else timers.delete(earliest.id);
        earliest.fn();
      }
      nowMs = target;
    },
    pendingCount: () => timers.size,
  };
}

/** An in-memory ledger (no data dir, no file): the sweep's only input is what `observe()` recorded. */
function makeLedger(clock) {
  return createOwnerAskLedger({
    dataDir: '',
    appendLine: () => {},
    readLines: () => [],
    now: clock,
    selfInstanceId: () => BOX,
    log: () => {},
  });
}

function grantAsk(overrides = {}) {
  return {
    id: ASK_ID, kind: 'grant', machine: BOX, machineName: 'box-a1', sessionId: 'sess-1',
    sessionLabel: 'lane 1', title: 'Ship it', detail: '', createdAt: 1_000_000,
    expiresAt: null, actions: ['open'], ref: {}, ...overrides,
  };
}

/** One recorded tick: the log lines, the pushes and the outbox rebuild reasons it produced. */
function makeSweep({ ledger, clock, hubs = 2 }) {
  const logs = [];
  const pushed = [];
  const dirty = [];
  const S = {
    ownerAskOutbox: {
      controlSocketCount: () => hubs,
      markDirty: (why) => dirty.push(why),
    },
  };
  const tick = () => _unseenSweepTick({
    S,
    ledger,
    machineNameFor: (machine) => (machine === BOX ? 'box-a1' : machine),
    notifyEvent: (item, reason) => pushed.push({ reason, id: item.id, machineName: item.machineName, createdAt: item.createdAt, shortRef: item.shortRef, title: item.title }),
    now: clock,
    log: (message) => logs.push(message),
  });
  return { tick, logs, pushed, dirty, S };
}

// ---------------------------------------------------------------------------------------------
// The alarm fires exactly once (the alarm-once test)
// ---------------------------------------------------------------------------------------------

test('an ask with no receipt alarms once at ≥120 s — one log line, one unseen push, one rebuild', () => {
  const timers = makeTimers();
  const clock = () => timers.now();
  const ledger = makeLedger(clock);
  ledger.observe([grantAsk({ createdAt: timers.now() })]);
  const { tick, logs, pushed, dirty } = makeSweep({ ledger, clock });

  timers.setNow(1_000_000 + OWNER_ASK_UNSEEN_ALARM_MS - 1);
  assert.deepEqual(tick(), [], 'one millisecond short of the window: nothing crosses');
  assert.deepEqual(logs, [], 'and no line is written');
  assert.deepEqual(pushed, []);

  timers.setNow(1_000_000 + OWNER_ASK_UNSEEN_ALARM_MS);
  const crossed = tick();
  assert.equal(crossed.length, 1, 'exactly the one ask crosses');
  const ref = ledger.get(ASK_ID).shortRef;
  assert.equal(logs.length, 1, 'one log line');
  assert.equal(logs[0], `[owner-asks] unseen #${ref} grant age=120s hubs=2`, 'the line names ref, kind, age and hub count');
  assert.deepEqual(pushed, [{
    reason: 'unseen', id: ASK_ID, machineName: 'box-a1', createdAt: 1_000_000, shortRef: ref, title: 'Ship it',
  }], 'one unseen push, naming the honest machine and the raise time');
  assert.deepEqual(dirty, ['unseen'], 'the frame rebuild is triggered through the outbox’s own hook');
  assert.equal(ledger.unseenSinceFor(ASK_ID), timers.now(), 'the ledger stamped the alarm instant');

  // Ten more sweeps (5 minutes) add nothing.
  for (let i = 0; i < 10; i += 1) { timers.setNow(timers.now() + OWNER_ASK_UNSEEN_SWEEP_MS); tick(); }
  assert.equal(logs.length, 1, 'alarmed exactly once');
  assert.deepEqual(pushed.length, 1);
  assert.deepEqual(dirty, ['unseen'], 'and no second rebuild');
});

test('a sweep with no ledger, or a ledger with nothing overdue, is silent (never a throw)', () => {
  const timers = makeTimers();
  const clock = () => timers.now();
  const logs = [];
  const pushed = [];
  const S = { ownerAskOutbox: { controlSocketCount: () => 0, markDirty: () => logs.push('dirty') } };
  assert.deepEqual(_unseenSweepTick({ S, ledger: null, now: clock, log: () => {} }), [], 'no ledger: nothing to sweep');
  const ledger = makeLedger(clock);
  ledger.observe([grantAsk({ createdAt: timers.now() })]);
  assert.deepEqual(_unseenSweepTick({ S, ledger, now: clock, log: (m) => logs.push(m), notifyEvent: (i, r) => pushed.push(r) }), [], 'inside the window');
  assert.deepEqual(logs, [], 'silent');
  assert.deepEqual(pushed, []);

  // A THROWING socket-count seam reads as "no hub can show this" — the alarm still fires with hubs=0.
  timers.setNow(1_000_000 + OWNER_ASK_UNSEEN_ALARM_MS);
  const bad = {
    ownerAskOutbox: { controlSocketCount: () => { throw new Error('socket table down'); }, markDirty: () => {} },
  };
  const crossed = _unseenSweepTick({ S: bad, ledger, now: clock, log: (m) => logs.push(m), notifyEvent: () => {} });
  assert.equal(crossed.length, 1, 'the alarm is never lost to a socket-count fault');
  assert.match(logs[logs.length - 1], /hubs=0$/, 'the line reports hubs=0 rather than failing');
});

// ---------------------------------------------------------------------------------------------
// A receipt inside the window means no alarm
// ---------------------------------------------------------------------------------------------

test('a receipt at 60 s means no alarm, even long after 120 s', () => {
  const timers = makeTimers();
  const clock = () => timers.now();
  const ledger = makeLedger(clock);
  ledger.observe([grantAsk({ createdAt: timers.now() })]);
  const { tick, logs, pushed } = makeSweep({ ledger, clock });

  timers.setNow(1_000_000 + 60_000);
  assert.equal(ledger.seen([ASK_ID], { surface: 'phone', at: timers.now() }), 1, 'the phone reported it drew the ask');

  timers.setNow(1_000_000 + OWNER_ASK_UNSEEN_ALARM_MS);
  assert.deepEqual(tick(), [], 'the receipt suppressed the alarm');
  timers.setNow(1_000_000 + 30 * 60_000);
  assert.deepEqual(tick(), [], 'and it stays suppressed a half hour later');
  assert.deepEqual(logs, []);
  assert.deepEqual(pushed, []);
  assert.equal(ledger.unseenSinceFor(ASK_ID), 0, 'no alarm instant was ever stamped');
});

// ---------------------------------------------------------------------------------------------
// The alarm reaches the next frame, with a bumped seq
// ---------------------------------------------------------------------------------------------

test('after the alarm the next frame carries unseenSince and a bumped seq (through the outbox hook)', () => {
  const timers = makeTimers();
  const clock = () => timers.now();
  const ledger = makeLedger(clock);
  const control = { peerLink: 'control', readyState: 1, auth: { authenticated: true, isLoopback: false, scopes: new Set(['sync', PEER_CONTROL_SCOPE]), source: 'machine-pool' }, sent: [] };
  const outbox = ownerAsks.createOwnerAskOutbox({
    selfInstanceId: () => BOX,
    selfName: () => 'box-a1',
    sources: { grant: () => [grantAsk({ createdAt: 1_000_000 })] },
    controlSockets: () => [control],
    send: (ws, json) => ws.sent.push(JSON.parse(json)),
    now: clock,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    setInterval: timers.setInterval,
    clearInterval: timers.clearInterval,
    randomUUID: () => 'boot-1',
    log: () => {},
    ledger,
  });

  outbox.markDirty('wait');
  timers.advance(ownerAsks.OWNER_ASKS_DEBOUNCE_MS);
  assert.equal(control.sent.length, 1, 'the first frame went out');
  const first = control.sent[0];
  assert.equal(first.seq, 1);
  assert.equal(first.asks[0].unseenSince, undefined, 'nothing alarmed yet');

  const alarmAt = 1_000_000 + OWNER_ASK_UNSEEN_ALARM_MS;
  timers.setNow(alarmAt);
  // The sweep is wired to the REAL outbox here (`S.ownerAskOutbox`), so its `markDirty('unseen')` is the
  // production path: the next debounce/keepalive flush rebuilds the frame — no second send path.
  const pushed = [];
  const crossed = _unseenSweepTick({
    S: { ownerAskOutbox: { controlSocketCount: () => 1, markDirty: (why) => outbox.markDirty(why) } },
    ledger,
    machineNameFor: () => 'box-a1',
    notifyEvent: (item, reason) => pushed.push({ reason, unseenSince: item.unseenSince }),
    now: clock,
    log: () => {},
  });
  assert.equal(crossed.length, 1, 'the sweep crossed the alarm');
  assert.deepEqual(pushed.map((p) => p.reason), ['unseen'], 'the box pushed its own alarm');

  // The outbox legitimately re-sends the current frame on its 30 s keepalive, so the contract asserted
  // here is on the FRAMES, not on a send count: the first frame after the alarm carries a BUMPED seq
  // (a hub drops a repeat), and every frame after the alarm carries the alarm instant.
  timers.advance(ownerAsks.OWNER_ASKS_DEBOUNCE_MS);
  const afterAlarm = control.sent.slice(1);
  assert.ok(afterAlarm.length >= 1, 'the rebuild reached the wire');
  assert.equal(afterAlarm[0].seq, first.seq + 1, 'with a BUMPED seq — a hub would have dropped a repeat');
  for (const frame of afterAlarm) {
    assert.equal(frame.asks[0].unseenSince, alarmAt, 'every frame after the alarm carries the alarm instant');
  }
});

// ---------------------------------------------------------------------------------------------
// The timer itself — armed once, unref'd, and stoppable (no real interval anywhere here)
// ---------------------------------------------------------------------------------------------

test('_startUnseenSweep arms ONE 30 s unref’d interval, is idempotent, and its stopper clears it', () => {
  const timers = makeTimers();
  const clock = () => timers.now();
  const ledger = makeLedger(clock);
  ledger.observe([grantAsk({ createdAt: timers.now() })]);
  const armed = [];
  const cleared = [];
  const S = {};
  const timer = _startUnseenSweep({
    S,
    ledger,
    machineNameFor: () => 'box-a1',
    setInterval: (fn, ms) => { const t = { fn, ms, unrefd: false, unref() { t.unrefd = true; } }; armed.push(t); return t; },
    clearInterval: (t) => cleared.push(t),
  });
  assert.equal(OWNER_ASK_UNSEEN_SWEEP_MS, 30000, 'the cadence is the documented 30 s');
  assert.equal(armed.length, 1, 'exactly one interval');
  assert.equal(armed[0].ms, OWNER_ASK_UNSEEN_SWEEP_MS);
  assert.equal(armed[0].unrefd, true, 'unref()d, so the sweep never holds the process open');
  assert.equal(timer, armed[0]);
  assert.equal(typeof S._ownerAskUnseenSweepStop, 'function', 'the stopper is stored on S');

  let rearmed = 0;
  assert.equal(_startUnseenSweep({ S, ledger, setInterval: () => { rearmed += 1; return null; } }), null, 'already armed: no second timer');
  assert.equal(rearmed, 0, 'and the timer factory was never even called');

  // Firing the interval runs one tick: the alarm crosses through the injected sink. The ledger's clock has
  // to be past the window first — the sweep reads it, never the wall clock (that is the moment an ask
  // becomes unseen, not the moment the timer happens to fire).
  const pushed = [];
  const before = 1_000_000 + OWNER_ASK_UNSEEN_ALARM_MS;
  timers.setNow(before);
  const S2 = { ownerAskOutbox: { controlSocketCount: () => 1, markDirty: () => {} } };
  _startUnseenSweep({
    S: S2,
    ledger,
    machineNameFor: () => 'box-a1',
    notifyEvent: (item, reason) => pushed.push(reason),
    log: () => {},
    setInterval: (fn) => { fn(); fn(); return { unref() {} }; },
    clearInterval: () => {},
  });
  assert.deepEqual(pushed, ['unseen'], 'the first fire alarms once; the second is silent');
  assert.equal(clock(), before, 'the tick never moves the clock on its own');

  S._ownerAskUnseenSweepStop();
  assert.deepEqual(cleared, [armed[0]], 'the stopper cleared the one interval');
});

// ---------------------------------------------------------------------------------------------
// ONE ask, ONE unseen push — the two unseen paths must name the same id
// ---------------------------------------------------------------------------------------------

/** The REAL dispatcher with only `dispatch` captured, so the payload (and its `stateKey`) is the
 *  production one — a fake that re-derived the stateKey rule would prove nothing. */
function capturingDispatcher() {
  const payloads = [];
  const dispatcher = new MobileNotificationDispatcher({ webPush: {}, logger: { warn() {}, error() {} } });
  dispatcher.dispatch = (payload) => { payloads.push(payload); return Promise.resolve({ dispatched: 0 }); };
  return { dispatcher, payloads };
}

test('the sweep and the hub relay name the SAME unseen stateKey for one ask (one push, not two)', () => {
  const FULL_ID = 'access:0a1b2c3d'; // the ledger's / merged view's id, i.e. `<kind>:<raw id>`
  const RAW_ID = '0a1b2c3d'; // what the frame's item carries under ref.pendingId
  const { dispatcher, payloads } = capturingDispatcher();
  const S = { mobileNotifications: dispatcher, ownerAskOutbox: { controlSocketCount: () => 1, markDirty: () => {} } };

  // (a) the OWNING machine's own 30 s sweep — its item carries `id` and no `ref` at all.
  const timers = makeTimers();
  const clock = () => timers.now();
  const ledger = makeLedger(clock);
  ledger.observe([grantAsk({ id: FULL_ID, kind: 'access', ref: { pendingId: RAW_ID }, createdAt: timers.now() })]);
  timers.setNow(1_000_000 + OWNER_ASK_UNSEEN_ALARM_MS);
  assert.equal(_unseenSweepTick({ S, ledger, machineNameFor: () => 'box-a1', now: clock, log: () => {} }).length, 1,
    'the sweep alarmed on the ask');

  // (b) the HUB's relay of the merged item that first gained `unseenSince`, through the api module's own
  // sink — the wiring `_createOwnerAskHub` uses. This item DOES carry `ref.pendingId`.
  const hub = createOwnerAskHub({
    selfInstanceId: () => 'hub-z9',
    localSnapshot: () => null,
    now: () => timers.now(),
    log: () => {},
    notifyOwnerAskEvent: (item, reason) => _notifyOwnerAskEvent({ S, machineNameFor: () => 'box-a1', item, reason }),
  });
  const mergedAsk = (unseenSince) => ({
    id: FULL_ID, kind: 'access', machine: BOX, machineName: 'box-a1', sessionId: 'sess-1', sessionLabel: 'lane 1',
    title: 'Ship it', detail: '', createdAt: 1_000_000, expiresAt: null, actions: ['open'],
    ref: { pendingId: RAW_ID, callerMachine: BOX }, ...(unseenSince ? { unseenSince } : {}),
  });
  const frame = (seq, askRow) => ({
    type: 'owner-asks', machine: BOX, machineName: 'box-a1', bootId: 'boot-1', seq, at: 0, asks: [askRow], truncated: false,
  });
  hub.noteFrame(BOX, frame(1, mergedAsk(null)));
  hub.noteFrame(BOX, frame(2, mergedAsk(1_120_000)));

  const unseen = payloads.filter((payload) => String(payload.stateKey).startsWith('unseen:'));
  assert.equal(unseen.length, 2, 'both paths pushed: (a) the sweep, (b) the hub relay');
  assert.equal(unseen[0].stateKey, `unseen:${FULL_ID}`, 'the sweep names the FULL ask id');
  assert.equal(unseen[1].stateKey, `unseen:${FULL_ID}`, 'the hub relay names the same full ask id');
  assert.equal(unseen[0].stateKey, unseen[1].stateKey,
    'one ask, one dispatcher claim — a box that is also the hub must not push twice');

  // …and the `'new'` path is untouched: it still names the RAW id under its kind.
  const fresh = payloads.filter((payload) => String(payload.stateKey).startsWith('access:'));
  assert.deepEqual(fresh.map((payload) => payload.stateKey), [`access:${RAW_ID}`],
    'the new-ask path keeps its byte-identical access:<raw id> stateKey');
});
