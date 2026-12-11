'use strict';

// @test-inputs: ../lib/self-restart-policy.js ../lib/restart-guard.js

// The self-restart POLICY, pure.
// Design: the self-restart watchdog rules — classification,
// guard hold, budget/escalate/latch, role class, trust,
// second vantage, pool lease, and the API and the v2 state.
//
// Tier: unit, hermetic. The module is pure — no clock, no timer, no I/O — so every case below is a
// table lookup driven by an injected `now`. Nothing binds, sleeps, spawns or writes.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  DEFAULTS,
  DECISIVE_CAUSES,
  classifyTick,
  step,
  initialState,
  initialTrust,
} = require('../lib/self-restart-policy');
const { OPEN_TURN_HOLD_MS } = require('../lib/restart-guard');

const T0 = 1_800_000_000_000;
const UNHEALTHY_STREAK = DEFAULTS.UNHEALTHY_STREAK;
const SPAN_MS = DEFAULTS.UNHEALTHY_MIN_SPAN_MS;
const STEP_MS = SPAN_MS / (UNHEALTHY_STREAK - 1);

// =============================================================================================
// harness
// =============================================================================================

/** A tick ctx with every exclusion already satisfied (boot long ago, no resume, not busy). */
function ctxAt(now, extra = {}) {
  return {
    now,
    bootAt: T0 - 10_000_000,
    lastResumeAt: 0,
    shuttingDown: false,
    supervisor: 'dev-loop',
    restartEnabled: true,
    holdFilePresent: false,
    roleClass: 'box',
    guardBlockingCount: 0,
    elu: 0,
    timerLateMs: 0,
    ...extra,
  };
}

const probeTable = {
  fd_exhausted: () => ({ fd: { ok: false, code: 'EMFILE' } }),
  main_errno: () => ({ fd: { ok: true, code: null }, main: { ok: false, failure: 'local_errno', code: 'ENFILE' } }),
  lan_errno: () => ({ fd: { ok: true, code: null }, main: { ok: true }, lan: [{ ip: '192.0.2.10', port: 3466, ok: false, failure: 'local_errno', code: 'EMFILE' }] }),
  main_reset: () => ({ fd: { ok: true, code: null }, main: { ok: false, failure: 'reset' } }),
  lan_reset: () => ({ fd: { ok: true, code: null }, main: { ok: true }, lan: [{ ip: '192.0.2.10', port: 3466, ok: false, failure: 'reset' }] }),
  main_timeout: () => ({ fd: { ok: true, code: null }, main: { ok: false, failure: 'timeout' } }),
  lan_timeout: () => ({ fd: { ok: true, code: null }, main: { ok: true }, lan: [{ ip: '192.0.2.10', port: 3466, ok: false, failure: 'timeout' }] }),
  outbound_errno: () => ({ fd: { ok: true, code: null }, main: { ok: true }, lan: [], outbound: [{ kind: 'reach', state: 'dialing', lastErrorCode: 'EMFILE' }] }),
  healthy: () => ({ fd: { ok: true, code: null }, main: { ok: true }, lan: [{ ip: '192.0.2.10', port: 3466, ok: true }], outbound: [] }),
};

function tickOf(cause, at) {
  return { at, kind: 'unhealthy', cause, reason: cause };
}

/**
 * One tick, run to a terminal action. The runtime performs `capture`/`ask_peer`/`ask_lease` and
 * calls step() again at the SAME `now` — this is that loop, with the answers the caller chooses.
 *
 * @param {object} answers { peer, lease, evidenceId } — the string 'stop' stops at that ask.
 */
function drive(stateIn, tick, ctxIn = {}, answers = {}) {
  const ctx = {
    roleClass: 'box', supervisor: 'dev-loop', restartEnabled: true,
    holdFilePresent: false, guardBlockingCount: 0, ...ctxIn,
  };
  let state = stateIn;
  const actions = [];
  for (let i = 0; i < 16; i += 1) {
    const out = step(state, tick, ctx);
    state = out.state;
    const action = out.action;
    if (!action) break;
    actions.push(action);
    if (action.type === 'capture') {
      ctx.evidenceId = answers.evidenceId || 'ev-1';
      continue;
    }
    if (action.type === 'ask_peer') {
      if (answers.peer === 'stop') break;
      ctx.peer = answers.peer || { verdict: 'no_peer', at: ctx.now };
      continue;
    }
    if (action.type === 'ask_lease') {
      if (answers.lease === 'stop') break;
      ctx.lease = answers.lease || { verdict: 'local_fallback', at: ctx.now };
      continue;
    }
    break;
  }
  return { state, actions, types: actions.map((a) => a.type) };
}

/** A full verdict: UNHEALTHY_STREAK ticks ending at `endAt`, the last one run to its terminal action. */
function toVerdict(stateIn, cause, endAt, ctxIn = {}, answers = {}) {
  const ticks = [];
  for (let i = UNHEALTHY_STREAK - 1; i >= 0; i -= 1) ticks.push(endAt - i * STEP_MS);
  let state = stateIn;
  let types = [];
  ticks.forEach((at, index) => {
    const last = index === ticks.length - 1;
    const out = drive(state, tickOf(cause, at), ctxAt(at, ctxIn), last ? answers : {});
    state = out.state;
    types = out.types;
  });
  return { state, types };
}

// =============================================================================================
// The classification table
// =============================================================================================

test('rows classify to the stated kind and cause', () => {
  const at = T0;
  const rows = [
    ['fd_exhausted', { kind: 'unhealthy', cause: 'fd_exhausted' }],
    ['main_errno', { kind: 'unhealthy', cause: 'fd_exhausted' }],
    ['lan_errno', { kind: 'unhealthy', cause: 'fd_exhausted' }],
    ['main_reset', { kind: 'unhealthy', cause: 'main_reset' }],
    ['lan_reset', { kind: 'unhealthy', cause: 'lan_reset' }],
    ['main_timeout', { kind: 'unhealthy', cause: 'main_timeout' }],
    ['lan_timeout', { kind: 'unhealthy', cause: 'lan_timeout' }],
    ['outbound_errno', { kind: 'unhealthy', cause: 'outbound_local_errno' }],
    ['healthy', { kind: 'healthy', cause: null }],
  ];
  for (const [name, want] of rows) {
    const got = classifyTick(probeTable[name](), ctxAt(at));
    assert.equal(got.kind, want.kind, `${name} kind`);
    assert.equal(got.cause, want.cause, `${name} cause`);
  }
});

test('an outbound errno that is NOT process-local is never a cause', () => {
  const probes = { fd: { ok: true }, main: { ok: true }, lan: [], outbound: [{ kind: 'reach', lastErrorCode: 'ECONNRESET' }] };
  assert.equal(classifyTick(probes, ctxAt(T0)).kind, 'healthy');
});

test('exclusions never count (boot grace, shutting down, resume)', () => {
  assert.equal(classifyTick(probeTable.fd_exhausted(), ctxAt(T0, { bootAt: T0 - 1_000 })).reason, 'boot_grace');
  assert.equal(classifyTick(probeTable.fd_exhausted(), ctxAt(T0, { shuttingDown: true })).reason, 'shutting_down');
  assert.equal(classifyTick(probeTable.fd_exhausted(), ctxAt(T0, { lastResumeAt: T0 - 1_000 })).reason, 'resume');
  // ...and each is INCONCLUSIVE, so it neither counts toward nor resets the streak.
  for (const extra of [{ bootAt: T0 - 1_000 }, { shuttingDown: true }, { lastResumeAt: T0 - 1_000 }]) {
    assert.equal(classifyTick(probeTable.fd_exhausted(), ctxAt(T0, extra)).kind, 'inconclusive');
  }
});

test('busy masks a TIMEOUT but never a reset or a local errno', () => {
  const busyHigh = ctxAt(T0, { elu: 0.95 });
  const busyLate = ctxAt(T0, { timerLateMs: 1_500 });
  for (const ctx of [busyHigh, busyLate]) {
    assert.deepEqual(classifyTick(probeTable.main_timeout(), ctx), { kind: 'inconclusive', cause: null, reason: 'busy' });
    assert.equal(classifyTick(probeTable.lan_timeout(), ctx).kind, 'inconclusive');
    assert.equal(classifyTick(probeTable.fd_exhausted(), ctx).cause, 'fd_exhausted');
    assert.equal(classifyTick(probeTable.main_reset(), ctx).cause, 'main_reset');
  }
  // Just below both thresholds is not busy.
  assert.equal(classifyTick(probeTable.main_timeout(), ctxAt(T0, { elu: 0.5, timerLateMs: 10 })).cause, 'main_timeout');
});

test('a LAN row marked skipped is not probed at all', () => {
  const probes = { fd: { ok: true }, main: { ok: true }, lan: [{ ip: '192.0.2.10', port: 3466, ok: false, failure: 'reset', skipped: true }] };
  assert.equal(classifyTick(probes, ctxAt(T0)).kind, 'healthy');
});

// =============================================================================================
// The streak verdict
// =============================================================================================

test('6 unhealthy ticks spanning >= 150 s capture ONCE then restart ONCE', () => {
  let state = initialState(T0);
  const types = [];
  for (let i = 0; i < UNHEALTHY_STREAK; i += 1) {
    const at = T0 + i * STEP_MS;
    const out = drive(state, tickOf('fd_exhausted', at), ctxAt(at));
    state = out.state;
    types.push(...out.types);
  }
  assert.deepEqual(types, ['capture', 'ask_peer', 'ask_lease', 'restart'], 'one capture, one restart, nothing else');
  assert.equal(state.restarts.length, 1, 'exactly one restart recorded');
  assert.equal(state.restarts[0].cause, 'fd_exhausted');
  assert.equal(state.pendingJudgement.cause, 'fd_exhausted');
  assert.ok(state.pendingJudgement.verdictAt >= T0 + SPAN_MS, 'the verdict is stamped at the 6th tick');
});

test('5 unhealthy ticks do nothing at all', () => {
  let state = initialState(T0);
  for (let i = 0; i < UNHEALTHY_STREAK - 1; i += 1) {
    const at = T0 + i * STEP_MS;
    const out = drive(state, tickOf('fd_exhausted', at), ctxAt(at));
    state = out.state;
    assert.deepEqual(out.types, [], `tick ${i + 1} takes no action`);
  }
  assert.equal(state.restarts.length, 0);
  assert.equal(state.streak.count, UNHEALTHY_STREAK - 1);
});

test('6 ticks inside 150 s do NOT open a verdict (the span is part of the rule)', () => {
  let state = initialState(T0);
  const types = [];
  for (let i = 0; i < UNHEALTHY_STREAK; i += 1) {
    const at = T0 + i * 1_000; // 6 ticks over 5 s
    const out = drive(state, tickOf('fd_exhausted', at), ctxAt(at));
    state = out.state;
    types.push(...out.types);
  }
  assert.deepEqual(types, [], 'no capture, no restart — the span is too short');
  assert.equal(state.streak.count, UNHEALTHY_STREAK, 'the ticks were counted, the verdict was withheld');
});

test('a healthy tick clears the streak, and a resume clears it however old it is', () => {
  let state = initialState(T0);
  state = drive(state, tickOf('fd_exhausted', T0), ctxAt(T0)).state;
  state = drive(state, tickOf('fd_exhausted', T0 + STEP_MS), ctxAt(T0 + STEP_MS)).state;
  assert.equal(state.streak.count, 2);
  state = drive(state, { at: T0 + 2 * STEP_MS, kind: 'healthy', cause: null, reason: null }, ctxAt(T0 + 2 * STEP_MS)).state;
  assert.equal(state.streak.count, 0, 'a healthy tick resets the streak');

  // A resume resets it even though the streak started long before the resume — through classifyTick,
  // so the tick really does carry reason 'resume'.
  for (let i = 0; i < 3; i += 1) state = drive(state, tickOf('fd_exhausted', T0 + i * STEP_MS), ctxAt(T0 + i * STEP_MS)).state;
  assert.equal(state.streak.count, 3);
  const resumedCtx = ctxAt(T0 + 10 * STEP_MS, { lastResumeAt: T0 + 10 * STEP_MS - 1 });
  const resumedTick = classifyTick(probeTable.fd_exhausted(), resumedCtx);
  assert.equal(resumedTick.reason, 'resume');
  state = drive(state, resumedTick, resumedCtx).state;
  assert.equal(state.streak.count, 0, 'the resume cleared it');
});

// =============================================================================================
// The budget, the latch, and its survival across a reload
// =============================================================================================

test('a verdict 15 min after a restart is DEFERRED, then restarts at 30 min', () => {
  let state = initialState(T0);
  state.restarts.push({ at: T0, restartId: 'r1', cause: 'fd_exhausted', evidenceId: 'ev-1' });

  const first = toVerdict(state, 'fd_exhausted', T0 + 15 * 60_000);
  state = first.state;
  assert.equal(first.types.includes('restart'), false, 'inside the minimum interval: no restart');
  assert.equal(first.types[first.types.length - 1], 'defer', 'the verdict is deferred');
  assert.equal(state.restarts.length, 1, 'nothing was recorded');

  // Still unhealthy at the 30 min mark: the deferred verdict restarts.
  const second = drive(state, tickOf('fd_exhausted', T0 + 30 * 60_000), ctxAt(T0 + 30 * 60_000));
  assert.equal(second.types.includes('restart'), true, 'the interval has passed');
  assert.equal(second.state.restarts.length, 2);
});

test('the deferral is CLEARED by a healthy tick — no later restart', () => {
  let state = initialState(T0);
  state.restarts.push({ at: T0, restartId: 'r1', cause: 'fd_exhausted', evidenceId: 'ev-1' });
  state = toVerdict(state, 'fd_exhausted', T0 + 15 * 60_000).state;
  assert.ok(state.verdict, 'a verdict is open');

  const healthy = drive(state, { at: T0 + 20 * 60_000, kind: 'healthy', cause: null, reason: null }, ctxAt(T0 + 20 * 60_000));
  state = healthy.state;
  assert.equal(state.verdict, null, 'the healthy tick closed the open verdict');
  assert.deepEqual(healthy.types, []);
  const later = drive(state, tickOf('fd_exhausted', T0 + 31 * 60_000), ctxAt(T0 + 31 * 60_000));
  assert.equal(later.types.includes('restart'), false, 'a single unhealthy tick cannot restart');
});

test('3 verdicts in 6 h, each >= 30 min apart -> 2 restarts then 1 escalate', () => {
  let state = initialState(T0);
  const rounds = [];
  for (const endAt of [T0 + 5 * 60_000, T0 + 40 * 60_000, T0 + 80 * 60_000]) {
    const out = toVerdict(state, 'fd_exhausted', endAt);
    state = out.state;
    rounds.push(out.types[out.types.length - 1]);
  }
  assert.deepEqual(rounds, ['restart', 'restart', 'escalate']);
  assert.equal(state.restarts.length, 2, 'exactly MAX_SELF_RESTARTS were used');
  assert.ok(state.escalated && typeof state.escalated.at === 'number', 'the latch is set');
});

test('a later verdict does nothing while the latch is set, and the latch survives a reload', () => {
  let state = initialState(T0);
  state = toVerdict(state, 'fd_exhausted', T0 + 5 * 60_000).state;
  state = toVerdict(state, 'fd_exhausted', T0 + 40 * 60_000).state;
  state = toVerdict(state, 'fd_exhausted', T0 + 80 * 60_000).state;
  assert.ok(state.escalated, 'latched');

  // Reload: the state written to state.json is plain JSON, and the verdict state is built from it.
  const reloaded = JSON.parse(JSON.stringify(state));
  assert.equal(reloaded.v, 2);
  assert.ok(reloaded.escalated && reloaded.escalated.at === state.escalated.at, 'the latch survives the reload');

  const later = drive(reloaded, tickOf('fd_exhausted', T0 + 120 * 60_000), ctxAt(T0 + 120 * 60_000));
  assert.equal(later.types.includes('restart'), false, 'a latched machine never restarts');
  assert.equal(later.types.includes('escalate'), false, 'and never escalates twice');
  assert.equal(later.state.restarts.length, 2, 'the budget is untouched');
});

test('a NEW verdict cannot refine the budget into a third restart', () => {
  // Restarts recorded by another path (a fleet restart) still consume the window.
  const state = initialState(T0);
  state.restarts.push({ at: T0 - 1_000, restartId: 'x1', cause: 'fd_exhausted', evidenceId: null });
  state.restarts.push({ at: T0 - 500, restartId: 'x2', cause: 'fd_exhausted', evidenceId: null });
  const out = toVerdict(state, 'fd_exhausted', T0 + 60 * 60_000);
  assert.equal(out.types[out.types.length - 1], 'escalate');
  assert.equal(out.state.restarts.length, 2, 'no third restart was added');
});

// =============================================================================================
// The guard hold, cancel and the forced restart at 10 min
// =============================================================================================

test('blockers hold; a healthy tick cancels; 10 min of blockers forces the restart', () => {
  const held = toVerdict(initialState(T0), 'fd_exhausted', T0 + SPAN_MS, { guardBlockingCount: 2 });
  assert.equal(held.types[held.types.length - 1], 'hold', 'blockers hold the restart');
  assert.equal(held.state.restarts.length, 0);

  const cancelled = drive(held.state, { at: T0 + SPAN_MS + 1_000, kind: 'healthy', cause: null, reason: null }, ctxAt(T0 + SPAN_MS + 1_000));
  assert.equal(cancelled.types[cancelled.types.length - 1], 'cancel_hold', 'the machine recovered while holding');
  assert.equal(cancelled.state.verdict, null);

  // Rebuild the verdict with blockers, then sit on it for the full hold.
  let state = toVerdict(initialState(T0), 'fd_exhausted', T0 + SPAN_MS, { guardBlockingCount: 2 }).state;
  const before = drive(state, tickOf('fd_exhausted', T0 + SPAN_MS + 60_000), ctxAt(T0 + SPAN_MS + 60_000, { guardBlockingCount: 2 }));
  assert.equal(before.types[before.types.length - 1], 'hold', 'still holding at 1 minute');
  state = before.state;

  const forced = drive(state, tickOf('fd_exhausted', T0 + SPAN_MS + OPEN_TURN_HOLD_MS), ctxAt(T0 + SPAN_MS + OPEN_TURN_HOLD_MS, { guardBlockingCount: 2 }));
  const last = forced.actions[forced.actions.length - 1];
  assert.equal(last.type, 'restart');
  assert.equal(last.force, true, 'the hold expired, so the restart is forced');
  assert.equal(forced.state.restarts.length, 1);
});

test('the hold bound IS restart-guard\'s OPEN_TURN_HOLD_MS, not a copy', () => {
  assert.equal(DEFAULTS.HOLD_MAX_MS, OPEN_TURN_HOLD_MS);
  assert.equal(OPEN_TURN_HOLD_MS, 10 * 60_000);
});

// =============================================================================================
// Trust by cause, with role class in front
// =============================================================================================

test('with NO ctx.trust, fd_exhausted restarts and lan_reset on a box yields shadow + ask_peer', () => {
  const decisive = toVerdict(initialState(T0), 'fd_exhausted', T0 + SPAN_MS, { roleClass: 'box' });
  assert.equal(decisive.types[decisive.types.length - 1], 'restart');

  const shadow = toVerdict(initialState(T0), 'lan_reset', T0 + SPAN_MS, { roleClass: 'box' });
  assert.deepEqual(shadow.types.slice(-2), ['ask_peer', 'shadow'], 'it asks the peer, then records shadow');
  assert.equal(shadow.types.includes('restart'), false, 'a shadow cause NEVER restarts');
  assert.equal(shadow.state.restarts.length, 0);
});

test('initialTrust is decisive=restart, the network causes=shadow', () => {
  const trust = initialTrust(T0);
  for (const cause of DECISIVE_CAUSES) assert.equal(trust[cause].mode, 'restart', `${cause} starts in restart`);
  for (const cause of ['main_reset', 'main_timeout', 'lan_reset', 'lan_timeout']) {
    assert.equal(trust[cause].mode, 'shadow', `${cause} starts in shadow`);
    assert.equal(trust[cause].since, T0);
  }
});

test('ctx.trust promoting lan_reset to restart needs a CONFIRMED peer inside the freshness bound', () => {
  const trust = { lan_reset: { mode: 'restart', since: T0, reason: 'promoted' } };
  const now = T0 + SPAN_MS;
  const confirmed = toVerdict(initialState(T0), 'lan_reset', now, { roleClass: 'box', trust }, { peer: { verdict: 'confirmed', at: now } });
  assert.equal(confirmed.types[confirmed.types.length - 1], 'restart', 'a confirmed peer permits the restart');

  const disagreed = toVerdict(initialState(T0), 'lan_reset', now, { roleClass: 'box', trust }, { peer: { verdict: 'peer_disagrees', at: now } });
  assert.equal(disagreed.types[disagreed.types.length - 1], 'detect_only');
  assert.equal(disagreed.types.includes('restart'), false);

  const noPeer = toVerdict(initialState(T0), 'lan_reset', now, { roleClass: 'box', trust }, { peer: { verdict: 'no_peer', at: now } });
  assert.equal(noPeer.types[noPeer.types.length - 1], 'detect_only');

  // A STALE confirmed answer is not a confirmation: it falls back to detect_only.
  const stale = { verdict: 'confirmed', at: now - DEFAULTS.VANTAGE_MAX_AGE_MS - 1 };
  const staleOut = toVerdict(initialState(T0), 'lan_reset', now, { roleClass: 'box', trust }, { peer: stale });
  assert.equal(staleOut.types[staleOut.types.length - 1], 'detect_only', 'a stale vantage is no vantage');
});

test('an INTERACTIVE machine refuses a LAN-only verdict but still restarts fd_exhausted', () => {
  const lan = toVerdict(initialState(T0), 'lan_reset', T0 + SPAN_MS, { roleClass: 'interactive' });
  assert.equal(lan.types[lan.types.length - 1], 'detect_only');
  assert.equal(lan.state.restarts.length, 0);

  const fd = toVerdict(initialState(T0), 'fd_exhausted', T0 + SPAN_MS, { roleClass: 'interactive' });
  assert.equal(fd.types[fd.types.length - 1], 'restart', 'the real EMFILE surfaces as fd_exhausted');
});

test('the box latch is written to state so a reload keeps the role', () => {
  const state = toVerdict(initialState(T0), 'fd_exhausted', T0 + SPAN_MS, { roleClass: 'box' }).state;
  assert.equal(state.lastRoleClass.value, 'box');
  const reloaded = JSON.parse(JSON.stringify(state));
  assert.equal(reloaded.lastRoleClass.value, 'box', 'the role class survives state.json');
});

// =============================================================================================
// The pool lease inputs
// =============================================================================================

test('pool_spacing defers, pool_cap escalates, absent asks, local_fallback restarts', () => {
  const now = T0 + SPAN_MS;
  const asked = toVerdict(initialState(T0), 'fd_exhausted', now, {}, { lease: 'stop' });
  assert.equal(asked.types[asked.types.length - 1], 'ask_lease', 'no lease answer yet -> ask');

  const spacing = toVerdict(initialState(T0), 'fd_exhausted', now, {}, { lease: { verdict: 'pool_spacing', at: now } });
  assert.equal(spacing.types[spacing.types.length - 1], 'defer');
  assert.equal(spacing.state.restarts.length, 0);

  const cap = toVerdict(initialState(T0), 'fd_exhausted', now, {}, { lease: { verdict: 'pool_cap', at: now } });
  assert.equal(cap.types[cap.types.length - 1], 'escalate');
  assert.ok(cap.state.escalated, 'a pool cap latches just like a spent local budget');

  const local = toVerdict(initialState(T0), 'fd_exhausted', now, {}, { lease: { verdict: 'local_fallback', at: now } });
  assert.equal(local.types[local.types.length - 1], 'restart');

  const granted = toVerdict(initialState(T0), 'fd_exhausted', now, {}, { lease: { verdict: 'granted', at: now } });
  assert.equal(granted.types[granted.types.length - 1], 'restart');
});

// =============================================================================================
// The policy module is PURE (a source assertion)
// =============================================================================================

test('the policy source has no I/O require, no clock read and no timer', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'self-restart-policy.js'), 'utf8');
  const forbiddenRequire = /require\s*\(\s*['"](?:node:)?(?:fs|net|tls|http|https|child_process|worker_threads|dns|os)['"]\s*\)/;
  assert.equal(forbiddenRequire.test(source), false, 'the policy never requires an I/O module');
  assert.equal(/\bDate\s*\.\s*now\b/.test(source), false, 'the policy never reads the clock');
  assert.equal(/\bsetTimeout\s*\(/.test(source), false, 'the policy never arms a timer');
  assert.equal(/\bsetInterval\s*\(/.test(source), false, 'the policy never arms a timer');
  assert.equal(/\bprocess\s*\.\s*env\b/.test(source), false, 'the policy never reads the environment');
  // The ONE dependency is the hold constant, imported rather than copied.
  assert.match(source, /require\('\.\/restart-guard'\)/);
});

// =============================================================================================
// The v1 -> v2 upgrade
// =============================================================================================

test('a v1 state object upgrades to v2 in place, keeping its restarts', () => {
  const v1 = {
    v: 1,
    restarts: [{ at: T0 - 60_000, restartId: 'r-1', cause: 'fd_exhausted', evidenceId: 'ev-9' }],
    escalated: null,
    lastBoot: { at: T0 - 120_000, pid: 4242, previousRestartMethod: 'api' },
    lastRoleClass: { value: 'box', at: T0 - 120_000 },
  };
  const out = step(v1, { at: T0, kind: 'healthy', cause: null, reason: null }, ctxAt(T0, { roleClass: 'interactive' }));
  assert.equal(out.state.v, 2, 'the object was upgraded to v2');
  assert.equal(out.state.restarts.length, 1, 'its restarts survived');
  assert.equal(out.state.restarts[0].restartId, 'r-1');
  assert.equal(out.state.lastBoot.pid, 4242);
  assert.deepEqual(out.state.lastRoleClass, { value: 'box', at: T0 - 120_000 });
  assert.ok(out.state.trust && out.state.trust.fd_exhausted.mode === 'restart', 'the v2 trust map was added');
  assert.equal(out.state.pendingJudgement, null);
  assert.deepEqual(out.state.outcomes, []);
  assert.equal(out.state.incident, null);
  // The same object is handed back — the upgrade is in place, not a copy.
  assert.equal(out.state, v1);
});

test('a v1 state with a spent budget keeps its escalation latch', () => {
  const v1 = { v: 1, restarts: [], escalated: { at: T0 - 1_000, cause: 'fd_exhausted', evidenceId: null } };
  const out = step(v1, tickOf('fd_exhausted', T0), ctxAt(T0, { roleClass: 'interactive' }));
  assert.equal(out.state.v, 2);
  assert.equal(out.state.escalated.at, T0 - 1_000, 'the latch is untouched');
});

// =============================================================================================
// The constants live in DEFAULTS (the trust module imports them, never copies them)
// =============================================================================================

test('the constants are the documented values', () => {
  assert.equal(DEFAULTS.PROMOTE_WINDOW_MS, 14 * 24 * 3600_000);
  assert.equal(DEFAULTS.PROMOTE_MIN_TRUE, 1);
  assert.equal(DEFAULTS.SHADOW_PERSIST_MS, 10 * 60_000);
  assert.equal(DEFAULTS.SHADOW_ESCALATE_MS, 60 * 60_000);
  assert.equal(DEFAULTS.JUDGE_HEALTHY_TICKS, 10);
  assert.equal(DEFAULTS.RECUR_WINDOW_MS, 6 * 3600_000);
  assert.equal(DEFAULTS.FALSE_FD_PCT, 0.5);
});

// =============================================================================================
// The PURE half of the rows (the runtime half lives in
// tests/self-restart-watchdog.test.js). The role-class case above is the remaining pure half.
// =============================================================================================

test('a resume inside a streak resets it, and the 120 s grace is the boundary', () => {
  assert.equal(DEFAULTS.RESUME_GRACE_MS, 120_000, 'the grace the runtime reads is 120 s');

  // A timeout is the cause a resume must be able to mask: main_timeout is one of the network causes.
  let state = initialState(T0);
  for (let i = 0; i < 3; i += 1) {
    const at = T0 + i * STEP_MS;
    state = drive(state, tickOf('main_timeout', at), ctxAt(at)).state;
  }
  assert.equal(state.streak.count, 3, 'three no-resume timeout ticks accumulated');

  // The resume landed 1 s before the 4th tick: the tick is INCONCLUSIVE (reason resume)...
  const resumeAt = T0 + 3 * STEP_MS - 1_000;
  const resumeCtx = ctxAt(T0 + 3 * STEP_MS, { lastResumeAt: resumeAt });
  const resumeTick = classifyTick(probeTable.main_timeout(), resumeCtx);
  assert.equal(resumeTick.kind, 'inconclusive');
  assert.equal(resumeTick.reason, 'resume');
  // ...and steps the streak back to 0 (a resume at ANY time resets it).
  state = drive(state, resumeTick, resumeCtx).state;
  assert.equal(state.streak.count, 0, 'the resume reset the streak');

  // Every tick still inside the grace is inconclusive with reason resume...
  for (let k = 1; k <= 4; k += 1) {
    const at = resumeAt + k * 1_000;
    // busy/elu never applies here — the exclusion is the resume, checked before the probes.
    assert.equal(classifyTick(probeTable.main_timeout(), ctxAt(at, { lastResumeAt: resumeAt })).reason, 'resume');
  }
  // ...while the first tick past the grace is an ordinary timeout again (the boundary is exclusive).
  const past = ctxAt(resumeAt + DEFAULTS.RESUME_GRACE_MS + 1, { lastResumeAt: resumeAt });
  assert.equal(classifyTick(probeTable.main_timeout(), past).cause, 'main_timeout');

  // A full timeout streak with a resume inside its window never reaches a verdict.
  let s = initialState(T0);
  const types = [];
  for (let i = 0; i < UNHEALTHY_STREAK + 2; i += 1) {
    const at = T0 + i * STEP_MS;
    const ctx = ctxAt(at, i === 3 ? { lastResumeAt: at - 1_000 } : {});
    const out = drive(s, classifyTick(probeTable.main_timeout(), ctx), ctx);
    s = out.state;
    types.push(...out.types);
  }
  assert.deepEqual(types, [], 'a streak spanning a resume never reaches a verdict');
  assert.equal(s.restarts.length, 0);
});

test('non-local outbound codes and a vanished LAN list never restart', () => {
  // Only a PROCESS-LOCAL errno is a cause. Reachability codes describe the network, not this
  // process's own resource death, so each one is healthy while main/fd are healthy.
  for (const code of ['ECONNREFUSED', 'ETIMEDOUT', 'ENETUNREACH']) {
    const probes = {
      fd: { ok: true, code: null }, main: { ok: true }, lan: [],
      outbound: [{ kind: 'reach', state: 'dialing', lastErrorCode: code }],
    };
    const got = classifyTick(probes, ctxAt(T0));
    assert.equal(got.kind, 'healthy', `${code} is a network fact, not process-local death`);
    assert.equal(got.cause, null);
  }

  // The LAN address gone from the injected interface list ⇒ an EMPTY LAN row list, still healthy.
  const emptyLan = { fd: { ok: true, code: null }, main: { ok: true }, lan: [], outbound: [] };
  assert.equal(classifyTick(emptyLan, ctxAt(T0)).kind, 'healthy');

  // No verdict opens over a full streak of them: network loss alone never restarts.
  let state = initialState(T0);
  const types = [];
  for (let i = 0; i < UNHEALTHY_STREAK + 2; i += 1) {
    const at = T0 + i * STEP_MS;
    const probes = {
      fd: { ok: true, code: null }, main: { ok: true }, lan: [],
      outbound: [{ kind: 'reach', state: 'dialing', lastErrorCode: 'ECONNREFUSED' }],
    };
    const ctx = ctxAt(at);
    const out = drive(state, classifyTick(probes, ctx), ctx);
    state = out.state;
    types.push(...out.types);
  }
  assert.deepEqual(types, [], 'network loss alone never restarts');
  assert.equal(state.restarts.length, 0);
});

test('supervisor null, the off switch and the hold file stop a verdict', () => {
  const at = T0 + SPAN_MS;

  const noSup = toVerdict(initialState(T0), 'fd_exhausted', at, { supervisor: null });
  assert.equal(noSup.types[noSup.types.length - 1], 'detect_only', 'nobody would undo the exit');
  assert.equal(noSup.state.restarts.length, 0);

  const disabled = toVerdict(initialState(T0), 'fd_exhausted', at, { restartEnabled: false });
  assert.equal(disabled.types[disabled.types.length - 1], 'detect_only', 'the off switch only detects');
  assert.equal(disabled.state.restarts.length, 0);

  const held = toVerdict(initialState(T0), 'fd_exhausted', at, { holdFilePresent: true });
  assert.equal(held.types[held.types.length - 1], 'suppressed_by_hold', 'the operator hold wins');
  assert.equal(held.state.restarts.length, 0);

  // A shutting-down process never even classifies a fault (`isShuttingDown` is an exclusion).
  assert.equal(classifyTick(probeTable.fd_exhausted(), ctxAt(T0, { shuttingDown: true })).reason, 'shutting_down');
  let s = initialState(T0);
  const types = [];
  for (let i = 0; i < UNHEALTHY_STREAK + 2; i += 1) {
    const t = T0 + i * STEP_MS;
    const ctx = ctxAt(t, { shuttingDown: true });
    const out = drive(s, classifyTick(probeTable.fd_exhausted(), ctx), ctx);
    s = out.state;
    types.push(...out.types);
  }
  assert.deepEqual(types, [], 'a shutting-down process takes no action');
  assert.equal(s.restarts.length, 0);
});
