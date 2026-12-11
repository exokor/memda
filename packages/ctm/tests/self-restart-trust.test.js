'use strict';

// @test-inputs: ../lib/self-restart-trust.js ../lib/self-restart-policy.js ../lib/restart-guard.js ../lib/self-restart-judging.js

// The self-restart TRUST module, pure.
// Design: the self-restart watchdog rules — trust by cause, promotion,
// judging every restart and shadow verdict, and automatic demotion.
//
// Tier: unit, hermetic. The module is pure — no clock, no timer, no I/O — so every case below is a
// table lookup driven by injected `now`. Nothing binds, sleeps, spawns or writes.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const trust = require('../lib/self-restart-trust');
const { DEFAULTS, DECISIVE_CAUSES } = require('../lib/self-restart-policy');

const HOUR = 3600_000;
const DAY = 24 * HOUR;
const T0 = 1_800_000_000_000;

function healthy(at) {
  return { at, kind: 'healthy', cause: null, reason: null };
}
function unhealthy(at, cause) {
  return { at, kind: 'unhealthy', cause, reason: cause };
}
function healthyRun(n, start = T0, step = 30_000) {
  const out = [];
  for (let i = 0; i < n; i += 1) out.push(healthy(start + i * step));
  return out;
}

// =============================================================================================
// Trust by cause: the constants and initialTrust
// =============================================================================================

test('initialTrust starts decisive causes in restart and the other four in shadow', () => {
  const map = trust.initialTrust(T0);
  for (const cause of DECISIVE_CAUSES) {
    assert.equal(map[cause].mode, 'restart', `${cause} starts in restart`);
  }
  for (const cause of ['main_reset', 'main_timeout', 'lan_reset', 'lan_timeout']) {
    assert.equal(map[cause].mode, 'shadow', `${cause} starts in shadow`);
    assert.equal(map[cause].since, T0);
    assert.equal(map[cause].reason, 'initial');
  }
});

test('the constants are the documented values, imported from the policy DEFAULTS', () => {
  assert.equal(trust.PROMOTE_WINDOW_MS, 14 * DAY);
  assert.equal(trust.PROMOTE_MIN_TRUE, 1);
  assert.equal(trust.SHADOW_PERSIST_MS, 10 * 60_000);
  assert.equal(trust.SHADOW_ESCALATE_MS, 60 * 60_000);
  assert.equal(trust.JUDGE_HEALTHY_TICKS, 10);
  assert.equal(trust.RECUR_WINDOW_MS, 6 * HOUR);
  assert.equal(trust.FALSE_FD_PCT, 0.5);
  // ...and they ARE the policy's, not copies.
  assert.equal(trust.PROMOTE_WINDOW_MS, DEFAULTS.PROMOTE_WINDOW_MS);
  assert.equal(trust.RECUR_WINDOW_MS, DEFAULTS.RECUR_WINDOW_MS);
  assert.equal(trust.FALSE_FD_PCT, DEFAULTS.FALSE_FD_PCT);
});

// =============================================================================================
// judgeRestart, each outcome from its stated inputs
// =============================================================================================

test('fixed — 10 healthy post-grace ticks and the fault confirmed before the restart', () => {
  const pending = { restartId: 'r-1', cause: 'fd_exhausted', verdictAt: T0, evidenceId: 'ev-1', peer: null };
  const res = trust.judgeRestart(pending, healthyRun(10), null);
  assert.equal(res.outcome, 'fixed');
  // A promoted, non-decisive cause is also fixed — the fault was confirmed by the peer.
  const promoted = { cause: 'lan_reset', verdictAt: T0, peer: { verdict: 'confirmed', at: T0 } };
  assert.equal(trust.judgeRestart(promoted, healthyRun(10), null).outcome, 'fixed');
});

test('fixed needs the full run — 9 healthy ticks is only awaiting', () => {
  const pending = { cause: 'fd_exhausted', verdictAt: T0, peer: null };
  assert.equal(trust.judgeRestart(pending, healthyRun(9), null).outcome, null);
});

test('unneeded — fd.pct 0.49 with an empty local-errno ring', () => {
  const pending = { cause: 'fd_exhausted', verdictAt: T0, peer: null };
  const evidence = { fd: { pct: 0.49 }, recentErrors: [] };
  assert.equal(trust.judgeRestart(pending, healthyRun(10), evidence).outcome, 'unneeded');
  // At/above the threshold it is not "no fault" — the run stays the deciding input.
  const atThreshold = { fd: { pct: 0.5 }, recentErrors: [] };
  assert.equal(trust.judgeRestart(pending, healthyRun(10), atThreshold).outcome, 'fixed');
  // A non-empty errno ring is a fault signal, so the evidence no longer says "unneeded".
  const ring = { fd: { pct: 0.2 }, recentErrors: [{ at: T0, code: 'EMFILE' }] };
  assert.equal(trust.judgeRestart(pending, healthyRun(10), ring).outcome, 'fixed');
});

test('unneeded — a recorded peer answer of reached:true', () => {
  const pending = { cause: 'fd_exhausted', verdictAt: T0, peer: { verdict: 'peer_disagrees', hubs: [{ reached: true }] } };
  assert.equal(trust.judgeRestart(pending, healthyRun(10), null).outcome, 'unneeded');
});

test('not_fixed — one same-cause unhealthy tick in the first 10', () => {
  const pending = { cause: 'fd_exhausted', verdictAt: T0, peer: null };
  const ticks = healthyRun(10);
  ticks[3] = unhealthy(T0 + 3 * 30_000, 'fd_exhausted');
  assert.equal(trust.judgeRestart(pending, ticks, null).outcome, 'not_fixed');
  // A DIFFERENT cause is not this fault, so it is not `not_fixed` — but it is still not a 10-healthy
  // run, so the verdict waits rather than claiming `fixed`.
  const other = healthyRun(10);
  other[3] = unhealthy(T0 + 3 * 30_000, 'lan_reset');
  assert.equal(trust.judgeRestart(pending, other, null).outcome, null);
});

test('a missing evidence file (null) is unknown, never a crash and never "unneeded"', () => {
  const pending = { cause: 'fd_exhausted', verdictAt: T0, peer: null };
  assert.equal(trust.judgeRestart(pending, healthyRun(10), null).outcome, 'fixed');
  assert.equal(trust.judgeRestart(pending, healthyRun(10), undefined).outcome, 'fixed');
});

test('fixed for a non-decisive cause needs a confirming peer — a bare 10-healthy run is not enough', () => {
  const pending = { cause: 'lan_reset', verdictAt: T0, peer: { verdict: 'no_peer' } };
  assert.equal(trust.judgeRestart(pending, healthyRun(10), null).outcome, null, 'the fault was never confirmed');
});

test('unjudged — no ticks at all', () => {
  const pending = { cause: 'fd_exhausted', verdictAt: T0 };
  assert.equal(trust.judgeRestart(pending, [], null).outcome, 'unjudged');
});

// =============================================================================================
// Recurred
// =============================================================================================

test('a fixed restart recurs at 5 h 59 m -> recurred; at 6 h 01 m -> unchanged', () => {
  const fixed = { id: 'o-1', at: T0, cause: 'fd_exhausted', kind: 'restart', outcome: 'fixed' };
  const near = [{ ...fixed }];
  trust.relabelRecurred(near, { cause: 'fd_exhausted' }, T0 + 5 * HOUR + 59 * 60_000);
  assert.equal(near[0].outcome, 'recurred', 'inside the window: relabelled');

  const far = [{ ...fixed }];
  trust.relabelRecurred(far, { cause: 'fd_exhausted' }, T0 + 6 * HOUR + 60_000);
  assert.equal(far[0].outcome, 'fixed', 'outside the window: untouched');

  const otherCause = [{ ...fixed }];
  trust.relabelRecurred(otherCause, { cause: 'lan_reset' }, T0 + HOUR);
  assert.equal(otherCause[0].outcome, 'fixed', 'a different cause does not relabel it');
});

// =============================================================================================
// Demotion and promotion
// =============================================================================================

test('an unneeded fd_exhausted demotes even a decisive cause to shadow', () => {
  const map = trust.initialTrust(T0);
  const { demoted } = trust.applyOutcome(map, { id: 'o-9', cause: 'fd_exhausted', outcome: 'unneeded' }, T0 + 1000);
  assert.equal(demoted, 'fd_exhausted');
  assert.equal(map.fd_exhausted.mode, 'shadow');
  assert.equal(map.fd_exhausted.since, T0 + 1000);
  assert.equal(map.fd_exhausted.reason, 'unneeded');
  assert.equal(map.fd_exhausted.outcomeId, 'o-9');
});

test('not_fixed and shadow_false demote; fixed and shadow_true do not', () => {
  for (const [outcome, want] of [['not_fixed', 'fd_exhausted'], ['shadow_false', 'fd_exhausted'], ['fixed', null], ['shadow_true', null]]) {
    const map = trust.initialTrust(T0);
    const { demoted } = trust.applyOutcome(map, { id: 'o', cause: 'fd_exhausted', outcome }, T0 + 1);
    assert.equal(demoted, want, `${outcome} -> demoted ${want}`);
    if (want) assert.equal(map.fd_exhausted.mode, 'shadow');
    else assert.equal(map.fd_exhausted.mode, 'restart');
  }
});

test('promotion needs 14 d in shadow, 1 shadow_true and 0 false', () => {
  const promotedMap = { lan_reset: { mode: 'shadow', since: T0, reason: 'initial' } };
  const outcomes = [{ id: 'o-1', at: T0 + 13 * DAY, cause: 'lan_reset', kind: 'shadow', outcome: 'shadow_true' }];
  const promoted = trust.promote(promotedMap, outcomes, T0 + 14 * DAY);
  assert.deepEqual(promoted.promoted, ['lan_reset']);
  assert.equal(promotedMap.lan_reset.mode, 'restart');
  assert.equal(promotedMap.lan_reset.reason, 'promoted');
});

test('14 d with 0 shadow_true stays in shadow (silence is not evidence)', () => {
  const map = { lan_reset: { mode: 'shadow', since: T0, reason: 'initial' } };
  assert.deepEqual(trust.promote(map, [], T0 + 14 * DAY).promoted, []);
  assert.equal(map.lan_reset.mode, 'shadow');
});

test('a false outcome in the trailing window blocks promotion', () => {
  const map = { lan_reset: { mode: 'shadow', since: T0, reason: 'initial' } };
  const outcomes = [
    { id: 'o-1', at: T0 + 13 * DAY, cause: 'lan_reset', kind: 'shadow', outcome: 'shadow_true' },
    { id: 'o-2', at: T0 + 13.5 * DAY, cause: 'lan_reset', kind: 'shadow', outcome: 'shadow_false' },
  ];
  assert.deepEqual(trust.promote(map, outcomes, T0 + 14 * DAY).promoted, [], 'a false blocks it');
});

test('less than 14 d in shadow is not enough, and a decisive cause is never "promoted"', () => {
  const young = { lan_reset: { mode: 'shadow', since: T0 + 1 * DAY, reason: 'initial' } };
  const outcomes = [{ id: 'o', at: T0 + 14 * DAY - 1, cause: 'lan_reset', kind: 'shadow', outcome: 'shadow_true' }];
  assert.deepEqual(trust.promote(young, outcomes, T0 + 14 * DAY).promoted, [], 'young shadow clock');

  const restart = { fd_exhausted: { mode: 'restart', since: T0, reason: 'initial' } };
  assert.deepEqual(trust.promote(restart, outcomes, T0 + 14 * DAY).promoted, [], 'already restart');
});

test('a shadow_false on an ALREADY-shadow cause restarts its promotion clock', () => {
  const map = { lan_reset: { mode: 'shadow', since: T0, reason: 'initial' } };
  trust.applyOutcome(map, { id: 'o', cause: 'lan_reset', outcome: 'shadow_false' }, T0 + 5 * DAY);
  assert.equal(map.lan_reset.mode, 'shadow');
  assert.equal(map.lan_reset.since, T0 + 5 * DAY, 'the clock restarted');
  // ...so at T0 + 14 d only 9 d have passed since the restart — still not promotable.
  const outcomes = [{ id: 'o', at: T0 + 13 * DAY, cause: 'lan_reset', kind: 'shadow', outcome: 'shadow_true' }];
  assert.deepEqual(trust.promote(map, outcomes, T0 + 14 * DAY).promoted, []);
});

// =============================================================================================
// outcomeStats
// =============================================================================================

test('outcomeStats carries byCause, falseRate and shadowFalseRate over the 30 d window', () => {
  const outcomes = [
    { id: '1', at: T0, cause: 'fd_exhausted', kind: 'restart', outcome: 'fixed' },
    { id: '2', at: T0 + 1, cause: 'fd_exhausted', kind: 'restart', outcome: 'unneeded' },
    { id: '3', at: T0 + 2, cause: 'fd_exhausted', kind: 'restart', outcome: 'not_fixed' },
    { id: '4', at: T0 + 3, cause: 'lan_reset', kind: 'shadow', outcome: 'shadow_true' },
    { id: '5', at: T0 + 4, cause: 'lan_reset', kind: 'shadow', outcome: 'shadow_false' },
    { id: '6', at: T0 + 5, cause: 'lan_reset', kind: 'shadow', outcome: 'shadow_unknown' },
  ];
  const stats = trust.outcomeStats(outcomes, T0 + 6);
  assert.equal(stats.byCause.fd_exhausted.fixed, 1);
  assert.equal(stats.byCause.fd_exhausted.unneeded, 1);
  assert.equal(stats.byCause.fd_exhausted.not_fixed, 1);
  assert.equal(stats.byCause.lan_reset.shadow_true, 1);
  // falseRate = (unneeded + not_fixed) / judged restarts = 2/3
  assert.equal(stats.falseRate, 0.667);
  // shadowFalseRate = shadow_false / judged shadow verdicts = 1/3
  assert.equal(stats.shadowFalseRate, 0.333);
});

test('outcomes older than 30 d fall out of the rates', () => {
  const outcomes = [
    { id: '1', at: T0 - 40 * DAY, cause: 'fd_exhausted', kind: 'restart', outcome: 'unneeded' },
    { id: '2', at: T0, cause: 'fd_exhausted', kind: 'restart', outcome: 'fixed' },
  ];
  const stats = trust.outcomeStats(outcomes, T0 + 1);
  assert.equal(stats.falseRate, 0, 'the stale false is outside the window');
});

// =============================================================================================
// judgeShadow, each outcome from its stated inputs
// =============================================================================================

test('a lan_reset shadow streak that clears within 10 min -> shadow_false', () => {
  const verdict = { id: 'v-1', cause: 'lan_reset', verdictAt: T0 };
  const ticks = [unhealthy(T0 + 30_000, 'lan_reset'), healthy(T0 + 60_000)];
  assert.equal(trust.judgeShadow(verdict, ticks, { verdict: 'no_peer' }).outcome, 'shadow_false');
});

test('a persistent lan_reset with a confirming peer -> shadow_true', () => {
  const verdict = { id: 'v-1', cause: 'lan_reset', verdictAt: T0 };
  const ticks = [unhealthy(T0 + 30_000, 'lan_reset'), unhealthy(T0 + 60_000, 'lan_reset')];
  assert.equal(trust.judgeShadow(verdict, ticks, { verdict: 'confirmed' }).outcome, 'shadow_true');
});

test('a persistent lan_reset with no peer -> shadow_unknown', () => {
  const verdict = { id: 'v-1', cause: 'lan_reset', verdictAt: T0 };
  const ticks = [unhealthy(T0 + 60_000, 'lan_reset')];
  assert.equal(trust.judgeShadow(verdict, ticks, { verdict: 'no_peer' }).outcome, 'shadow_unknown');
});

test('a peer that reached us -> shadow_false, whatever the ticks say', () => {
  const verdict = { id: 'v-1', cause: 'lan_reset', verdictAt: T0 };
  const ticks = [unhealthy(T0 + 60_000, 'lan_reset')];
  const peer = { verdict: 'peer_disagrees', hubs: [{ reached: true }] };
  assert.equal(trust.judgeShadow(verdict, ticks, peer).outcome, 'shadow_false');
});

// =============================================================================================
// helpers — falseAlarmUntil and pruneOutcomes (the runtime's inputs)
// =============================================================================================

test('falseAlarmUntil is 24 h after the newest false outcome, and null once it expires', () => {
  const outcomes = [{ id: 'o', at: T0, cause: 'fd_exhausted', kind: 'restart', outcome: 'unneeded' }];
  assert.equal(trust.falseAlarmUntil(outcomes, T0 + HOUR), T0 + 24 * HOUR, 'still inside the window');
  assert.equal(trust.falseAlarmUntil(outcomes, T0 + 25 * HOUR), null, 'expired');
  assert.equal(trust.falseAlarmUntil([], T0), null, 'no false outcome at all');
});

test('pruneOutcomes keeps the newest 200 and drops anything older than 30 d, in place', () => {
  const rows = [];
  for (let i = 0; i < 250; i += 1) rows.push({ id: `o-${i}`, at: T0 + i, cause: 'fd_exhausted', kind: 'restart', outcome: 'fixed' });
  trust.pruneOutcomes(rows, T0 + 250);
  assert.equal(rows.length, 200, 'capped at 200');
  assert.equal(rows[rows.length - 1].id, 'o-249', 'the newest survived');

  const stale = [{ id: 'old', at: T0 - 40 * DAY, cause: 'fd_exhausted', kind: 'restart', outcome: 'fixed' }];
  trust.pruneOutcomes(stale, T0);
  assert.equal(stale.length, 0, 'the stale row was dropped');
});

// =============================================================================================
// The
// self_restart_false alarm is raised ONLY by a false outcome of a restart that actually happened.
// A shadow_false still demotes/journals but never raises the owner-facing banner.
// Red-before-green: the base counted every false outcome, so
// `falseAlarmUntil([shadow_false], T0+1)` returned T0+24h.
// (Moved here verbatim from tests/self-restart-watchdog.test.js so that file fits its size budget.)
// =============================================================================================

test('falseAlarmUntil counts only kind:restart unneeded/not_fixed, never shadow_false', () => {
  const shadow = [{ id: 'o', at: T0, cause: 'lan_timeout', kind: 'shadow', outcome: 'shadow_false' }];
  // A shadow_false row raises NO alarm (this assertion FAILED on the pre-fix code).
  assert.equal(trust.falseAlarmUntil(shadow, T0 + 1), null, 'shadow_false never raises self_restart_false');

  const unneeded = [{ id: 'r', at: T0, cause: 'fd_exhausted', kind: 'restart', outcome: 'unneeded', restartId: 'r-1' }];
  const notFixed = [{ id: 'r2', at: T0, cause: 'lan_reset', kind: 'restart', outcome: 'not_fixed', restartId: 'r-2' }];
  assert.equal(trust.falseAlarmUntil(unneeded, T0 + 1), T0 + 24 * 3600_000, 'restart unneeded -> at + 24 h');
  assert.equal(trust.falseAlarmUntil(notFixed, T0 + 1), T0 + 24 * 3600_000, 'restart not_fixed -> at + 24 h');
  // Expiry is unchanged: past the 24 h window there is no alarm.
  assert.equal(trust.falseAlarmUntil(unneeded, T0 + 24 * 3600_000), null, 'exactly at expiry: null');
  assert.equal(trust.falseAlarmUntil(unneeded, T0 + 24 * 3600_000 + 1), null, 'past expiry: null');
  // A `fixed` restart is never a false alarm.
  assert.equal(
    trust.falseAlarmUntil([{ id: 'f', at: T0, cause: 'fd_exhausted', kind: 'restart', outcome: 'fixed' }], T0 + 1),
    null,
    'a fixed restart is not a false alarm',
  );
  // The newest in-window restart false outcome wins.
  assert.equal(
    trust.falseAlarmUntil([
      { id: 'a', at: T0, cause: 'fd_exhausted', kind: 'restart', outcome: 'unneeded', restartId: 'a' },
      { id: 'b', at: T0 + 3600_000, cause: 'lan_reset', kind: 'restart', outcome: 'not_fixed', restartId: 'b' },
    ], T0 + 1),
    T0 + 3600_000 + 24 * 3600_000,
    'the newest in-window restart false outcome sets the alarm',
  );
  // Demotion is untouched: a shadow_false STILL demotes its cause.
  const demoted = trust.applyOutcome({ lan_timeout: { mode: 'restart', since: 0 } }, { id: 'o', cause: 'lan_timeout', outcome: 'shadow_false' }, T0);
  assert.equal(demoted.demoted, 'lan_timeout', 'shadow_false still demotes');
  assert.equal(demoted.trust.lan_timeout.mode, 'shadow', 'shadow_false sets shadow mode');
});

test('lastFalseRestart returns the row behind falseAlarmUntil, or null', () => {
  const unneeded = [{ id: 'r', at: T0, cause: 'fd_exhausted', kind: 'restart', outcome: 'unneeded', restartId: 'r-1' }];
  assert.deepEqual(trust.lastFalseRestart(unneeded, T0 + 1), {
    at: T0, cause: 'fd_exhausted', outcome: 'unneeded', restartId: 'r-1', interrupted: 0,
    interruptedSessions: [],
  });
  // A shadow row is invisible to it, exactly like falseAlarmUntil.
  assert.equal(
    trust.lastFalseRestart([{ id: 'o', at: T0, cause: 'lan_timeout', kind: 'shadow', outcome: 'shadow_false' }], T0 + 1),
    null,
  );
  // Outside the 24 h window it is gone; an empty/odd input is null, never a throw.
  assert.equal(trust.lastFalseRestart(unneeded, T0 + 24 * 3600_000), null);
  assert.equal(trust.lastFalseRestart(null, T0), null);
  assert.equal(trust.lastFalseRestart([{ id: 'x', at: 'nope', cause: 'c', kind: 'restart', outcome: 'unneeded' }], T0), null, 'a non-numeric at is skipped');
});

// =============================================================================================
// The trust module is PURE (a source assertion)
// =============================================================================================

test('the trust source has no I/O require, no clock read and no timer', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'self-restart-trust.js'), 'utf8');
  const forbiddenRequire = /require\s*\(\s*['"](?:node:)?(?:fs|net|tls|https?|child_process|worker_threads|dns|os)['"]\s*\)/;
  assert.equal(forbiddenRequire.test(source), false, 'the trust module never requires an I/O module');
  assert.equal(/\bDate\s*\.\s*now\b/.test(source), false, 'the trust module never reads the clock');
  assert.equal(/\bsetTimeout\s*\(/.test(source), false, 'the trust module never arms a timer');
  assert.equal(/\bsetInterval\s*\(/.test(source), false, 'the trust module never arms a timer');
  assert.equal(/\bprocess\s*\.\s*env\b/.test(source), false, 'the trust module never reads the environment');
  // The one dependency is the policy module, for its DEFAULTS and initialTrust.
  assert.match(source, /require\('\.\/self-restart-policy'\)/);
});

// =============================================================================================
// A self-restart records how many
// sessions the guard counted as blocking, on the restart row AND on the outcome it is judged
// into, so the banner can name the cost in plain words. 0 for a non-forced restart and for an old
// row written before the field existed. (The 1500-line self-restart-watchdog test has no room, so
// the policy/judging plumbing is exercised here with a small local harness.)
// =============================================================================================

const policy = require('../lib/self-restart-policy');
const { OPEN_TURN_HOLD_MS } = require('../lib/restart-guard');
const { createJudgingRuntime } = require('../lib/self-restart-judging');

/** Drive policy.step to the guard with `blocking` sessions: hold on first sight, force at the bound. */
function driveGuardedRestart(blocking, blockerIds) {
  let state = policy.initialState(T0);
  state.verdict = {
    id: 'v1', cause: 'fd_exhausted', causes: { fd_exhausted: 1 }, firstAt: T0 - 1000, verdictAt: T0 - 1000,
    lastAt: T0 - 1000, ticks: 3, captured: true, evidenceId: 'ev', peerAskedAt: null, leaseAskedAt: null,
    heldSince: null, peer: null,
  };
  const tick = { kind: 'unhealthy', cause: 'fd_exhausted', reason: 'fd_exhausted' };
  const run = (now) => {
    const ctx = {
      now, bootAt: T0 - 10_000_000, lastResumeAt: 0, shuttingDown: false, supervisor: 'dev-loop',
      restartEnabled: true, holdFilePresent: false, roleClass: 'box', guardBlockingCount: blocking,
      guardBlockerIds: blockerIds,
      elu: 0, timerLateMs: 0,
    };
    for (let i = 0; i < 16; i += 1) {
      const out = policy.step(state, tick, ctx);
      state = out.state;
      const action = out.action;
      if (!action) return null;
      if (action.type === 'capture') { ctx.evidenceId = 'ev'; continue; }
      if (action.type === 'ask_peer') { ctx.peer = { verdict: 'confirmed', at: ctx.now }; continue; }
      if (action.type === 'ask_lease') { ctx.lease = { verdict: 'local_fallback', at: ctx.now }; continue; }
      return action;
    }
    return null;
  };
  // With blockers the first run holds; with none it restarts at once. Either way, reach the restart.
  let forced = run(T0);
  if (forced && forced.type === 'hold') forced = run(T0 + OPEN_TURN_HOLD_MS);
  return { forced, state };
}

/** Run one pending judgement to its outcome through the real judging runtime (no I/O). */
async function judgeOne(pending) {
  const st = { v: 2, outcomes: [], trust: trust.initialTrust(T0), pendingJudgement: pending, incident: null };
  const runtime = createJudgingRuntime({
    getState: () => st, persist: async () => {}, journal: () => {}, log: () => {}, now: () => T0,
  });
  await runtime.judgePendingTick(pending, T0, { kind: 'unhealthy', cause: 'fd_exhausted', reason: 'fd_exhausted' });
  return st.outcomes[0];
}

test('a forced restart records the guard blockers as `interrupted` on the row and the pending judgement', () => {
  const { forced, state } = driveGuardedRestart(2);
  assert.equal(forced.type, 'restart');
  assert.equal(forced.force, true, 'the 10-min hold expired, so the restart is forced');
  assert.equal(state.restarts.length, 1);
  assert.equal(state.restarts[0].interrupted, 2, 'the restart row names the 2 sessions it cut short');
  assert.equal(state.pendingJudgement.interrupted, 2, 'the pending judgement carries the count forward');
});

test('a non-forced restart records interrupted 0 (the guard only passes with no blockers)', () => {
  const { forced, state } = driveGuardedRestart(0);
  assert.equal(forced.type, 'restart');
  assert.equal(forced.force, undefined, 'no blockers -> an ordinary restart');
  assert.equal(state.restarts[0].interrupted, 0);
  assert.equal(state.pendingJudgement.interrupted, 0);
});

test("the outcome row carries the pending row's interrupted count (0 for an old row)", async () => {
  const withCost = await judgeOne({ cause: 'fd_exhausted', verdictAt: T0 - 1000, evidenceId: null, interrupted: 2 });
  assert.equal(withCost.outcome, 'not_fixed');
  assert.equal(withCost.kind, 'restart');
  assert.equal(withCost.interrupted, 2, 'the outcome names the sessions the restart cut short');
  const oldRow = await judgeOne({ cause: 'fd_exhausted', verdictAt: T0 - 1000, evidenceId: null });
  assert.equal(oldRow.interrupted, 0, 'a pending row written before the field existed reads as 0');
});

test('lastFalseRestart surfaces interrupted, defaulting to 0 when the row has no field', () => {
  const rows = [{ id: 'r', at: T0, cause: 'fd_exhausted', kind: 'restart', outcome: 'unneeded', restartId: 'r-1', interrupted: 3 }];
  assert.equal(trust.lastFalseRestart(rows, T0 + 1).interrupted, 3);
  const legacy = [{ id: 'r', at: T0, cause: 'fd_exhausted', kind: 'restart', outcome: 'unneeded' }];
  assert.equal(trust.lastFalseRestart(legacy, T0 + 1).interrupted, 0);
});

// =============================================================================================
// A forced restart records WHICH
// sessions the guard counted as blocking (the guard's ctx.guardBlockerIds), capped at
// DEFAULTS.INTERRUPTED_SESSIONS_MAX, on the restart row AND on the pending judgement it is judged
// into, so the banner can link each one. A non-forced restart records [] (it interrupts nothing).
// =============================================================================================

test('a forced restart records the guard blocker ids (capped) on the row and the pending judgement', () => {
  const ids = Array.from({ length: 25 }, (_, i) => `s-${i}`);
  const { forced, state } = driveGuardedRestart(25, ids);
  assert.equal(forced.type, 'restart');
  assert.equal(forced.force, true);
  assert.equal(state.restarts[0].interrupted, 25);
  assert.deepEqual(state.restarts[0].interruptedSessions, ids.slice(0, policy.DEFAULTS.INTERRUPTED_SESSIONS_MAX));
  assert.equal(state.restarts[0].interruptedSessions.length, 20, 'capped at 20');
  assert.deepEqual(state.pendingJudgement.interruptedSessions, state.restarts[0].interruptedSessions);
});

test('a non-forced restart records interruptedSessions [] (the guard only passes with no blockers)', () => {
  const { forced, state } = driveGuardedRestart(0, []);
  assert.equal(forced.type, 'restart');
  assert.equal(forced.force, undefined);
  assert.deepEqual(state.restarts[0].interruptedSessions, []);
  assert.deepEqual(state.pendingJudgement.interruptedSessions, []);
});

test("the outcome row carries the pending row's interruptedSessions ([] for an old row)", async () => {
  const withIds = await judgeOne({
    cause: 'fd_exhausted', verdictAt: T0 - 1000, evidenceId: null, interrupted: 2, interruptedSessions: ['s-1', 's-2'],
  });
  assert.deepEqual(withIds.interruptedSessions, ['s-1', 's-2'], 'the outcome names the sessions the restart cut short');
  const oldRow = await judgeOne({ cause: 'fd_exhausted', verdictAt: T0 - 1000, evidenceId: null, interrupted: 2 });
  assert.deepEqual(oldRow.interruptedSessions, [], 'a pending row written before the field existed reads as []');
});

test('lastFalseRestart surfaces interruptedSessions, defaulting to [] when the row has no field', () => {
  const rows = [{
    id: 'r', at: T0, cause: 'fd_exhausted', kind: 'restart', outcome: 'unneeded', restartId: 'r-1',
    interrupted: 3, interruptedSessions: ['a', 'b', 'c'],
  }];
  assert.deepEqual(trust.lastFalseRestart(rows, T0 + 1).interruptedSessions, ['a', 'b', 'c']);
  const legacy = [{ id: 'r', at: T0, cause: 'fd_exhausted', kind: 'restart', outcome: 'unneeded' }];
  assert.deepEqual(trust.lastFalseRestart(legacy, T0 + 1).interruptedSessions, []);
  // Defensive: a non-string / empty id is dropped, never surfaced as a link target.
  const junk = [{
    id: 'r', at: T0, cause: 'fd_exhausted', kind: 'restart', outcome: 'unneeded', interruptedSessions: ['ok', '', 7, null],
  }];
  assert.deepEqual(trust.lastFalseRestart(junk, T0 + 1).interruptedSessions, ['ok']);
});
