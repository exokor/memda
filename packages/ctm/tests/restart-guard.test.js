'use strict';

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { summarizeRestartGuard, restartBlockerWhyText, restartSupervisorOf, OPEN_TURN_HOLD_MS, OPEN_TURNS_CUT_MAX, openTurnHoldEnabled } = require('../lib/restart-guard');
const restartLedger = require('../lib/restart-ledger');

// The flag is read at CALL time, so a
// test pins it per call and restores the environment afterwards (never set at module top level).
function withEnv(name, value, fn) {
  const previous = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
  try {
    return fn();
  } finally {
    if (previous === undefined) delete process.env[name];
    else process.env[name] = previous;
  }
}

const OPEN_TURN_HOLD_FLAG = 'CTM_RESTART_OPEN_TURN_HOLD';

/** Run `fn` with the hold flag pinned, restoring the environment afterwards. */
function withHoldFlag(value, fn) {
  return withEnv(OPEN_TURN_HOLD_FLAG, value, fn);
}

describe('summarizeRestartGuard', () => {
  it('blocks only running or waiting sessions', () => {
    const result = summarizeRestartGuard([
      { id: 'running', label: 'Active task', standupStatus: 'running' },
      { id: 'approval', label: 'Approval', standupStatus: 'waiting_input' },
      { id: 'review', label: 'Ready review', standupStatus: 'idle' },
      { id: 'later', label: 'Continue later', standupStatus: 'idle' },
    ]);

    assert.strictEqual(result.totalCount, 4);
    assert.strictEqual(result.blockingCount, 2);
    assert.strictEqual(result.restorableCount, 2);
    assert.deepStrictEqual(result.blockers.map(item => item.id), ['running', 'approval']);
  });

  it('does not block restart for idle restorable sessions', () => {
    const result = summarizeRestartGuard([
      { id: 'review', label: 'Ready review', standupStatus: 'idle' },
      { id: 'later', label: 'Continue later', status: 'idle' },
    ]);

    assert.strictEqual(result.blockingCount, 0);
    assert.strictEqual(result.restorableCount, 2);
  });

  it('lets live status callbacks override stale session fields', () => {
    const result = summarizeRestartGuard([
      { id: 'stale-running', label: 'Old status', standupStatus: 'running' },
      { id: 'fresh-running', label: 'New status', standupStatus: 'idle' },
    ], {
      statusForSession: (session) => session.id === 'fresh-running' ? 'running' : 'idle',
    });

    assert.deepStrictEqual(result.blockers.map(item => item.id), ['fresh-running']);
    assert.deepStrictEqual(result.restorable.map(item => item.id), ['stale-running']);
  });
});

// The restart preflight classifies every live session exactly once.
describe('computeRestartPreflight + guard', () => {
  const { computeRestartPreflight } = require('../lib/restart-preflight');
  const hostOf = { ok: 'h-ok', up: 'h-up', stale: 'h-stale', dead: 'h-dead' };
  const manager = {
    hostCompatibility: new Map([
      ['h-ok', { reason: 'compatible' }],
      ['h-up', { reason: 'upgrade-pending' }],
      ['h-stale', { reason: 'upgrade-pending', staleHost: true }],
      ['h-dead', { reason: 'compatible' }],
    ]),
    hostIdForSession: (id) => ({ s1: hostOf.ok, s2: hostOf.up, s3: hostOf.stale, s4: hostOf.dead, s5: 'h-missing' })[id] || null,
    hostRecordForId: () => null,
  };
  const hostRecords = [
    { hostId: 'h-ok', pid: 101 }, { hostId: 'h-up', pid: 102 }, { hostId: 'h-stale', pid: 103 }, { hostId: 'h-dead', pid: 999 },
  ];
  const sessions = ['s1', 's2', 's3', 's4', 's5', 's6'].map(id => ({ id, standupStatus: 'running' }));
  const compute = () => computeRestartPreflight({
    sessions, sessionHostManager: manager, hostRecords,
    isProcessAlive: (pid) => pid !== 999, isRunning: () => true,
  });

  it('each of 6 sessions lands in exactly one array with the right reason', () => {
    const p = compute();
    assert.deepStrictEqual(p.willAdopt, ['s1']);
    assert.deepStrictEqual(p.willHandoff, ['s2']);
    assert.deepStrictEqual(p.willRevive, [
      { sessionId: 's3', reason: 'stale-host' },
      { sessionId: 's4', reason: 'host-dead' },
      { sessionId: 's5', reason: 'no-host-record' },
      { sessionId: 's6', reason: 'not-hosted' },
    ]);
  });

  it('exited sessions are skipped entirely; the same hosted session with no host record still revives when not exited', () => {
    const args = { sessions: [{ id: 's5' }], sessionHostManager: manager, hostRecords, isProcessAlive: () => true, isRunning: () => true };
    const skipped = computeRestartPreflight({ ...args, isExited: () => true });
    // `proxy` is the fourth key, defaulted when not injected.
    assert.deepStrictEqual(skipped, { willAdopt: [], willHandoff: [], willRevive: [], proxy: { action: 'none', pid: null, openStreams: null, closureDiffers: null } });
    const kept = computeRestartPreflight({ ...args, isExited: () => false });
    assert.deepStrictEqual(kept.willRevive, [{ sessionId: 's5', reason: 'no-host-record' }]);
  });

  it('willRevive blocks (names the sessions, carries all three arrays); empty willRevive is not a blocker', () => {
    const blocked = summarizeRestartGuard(sessions, { isHostedSession: s => s.id !== 's6', preflight: compute() });
    assert.deepStrictEqual(blocked.blockers.map(b => b.id).sort(), ['s3', 's4', 's5', 's6']);
    assert.strictEqual(blocked.blockers.find(b => b.id === 's3').revive, 'stale-host');
    assert.deepStrictEqual(Object.keys(blocked.preflight).sort(), ['proxy', 'willAdopt', 'willHandoff', 'willRevive']);
    const clear = summarizeRestartGuard(sessions.slice(0, 2), {
      isHostedSession: () => true,
      preflight: computeRestartPreflight({ sessions: sessions.slice(0, 2), sessionHostManager: manager, hostRecords, isProcessAlive: () => true }),
    });
    assert.strictEqual(clear.blockingCount, 0);
    assert.deepStrictEqual(clear.preflight.willAdopt, ['s1']);
  });
});

// An in-flight CREATE has no session row, so it is passed in by the caller and appended
// verbatim to `blockers` — which is what makes it count in `blockingCount`.
describe('summarizeRestartGuard pendingCreates', () => {
  it('a pendingCreates entry blocks, verbatim, with no live sessions at all', () => {
    const result = summarizeRestartGuard([], {
      pendingCreates: [{ id: 'create-intent', kind: 'create_in_progress' }],
    });
    assert.strictEqual(result.blockingCount, 1);
    assert.strictEqual(result.totalCount, 0);
    assert.strictEqual(result.restorableCount, 0);
    // The entry keeps its verbatim shape and gains `why` (= its kind) plus the
    // human `why_text` the 409 body, the confirm and the mobile notice all render.
    assert.deepStrictEqual(result.blockers, [{
      id: 'create-intent', kind: 'create_in_progress', why: 'create_in_progress', why_text: 'a session is being created',
    }]);
  });

  it('pendingCreates append AFTER the session blockers and coexist with them', () => {
    const result = summarizeRestartGuard(
      [{ id: 'running', label: 'Active task', standupStatus: 'running' }],
      { pendingCreates: [{ id: 'worktree-job:abc', kind: 'create_in_progress', jobId: 'abc' }] },
    );
    assert.strictEqual(result.blockingCount, 2);
    assert.strictEqual(result.totalCount, 1, 'a pending create is not a session and must not inflate totalCount');
    assert.deepStrictEqual(result.blockers.map(b => b.id), ['running', 'worktree-job:abc']);
  });

  it('absent or empty pendingCreates leaves every existing shape unchanged', () => {
    const sessions = [
      { id: 'running', label: 'Active task', standupStatus: 'running' },
      { id: 'idle', label: 'Idle', standupStatus: 'idle' },
    ];
    const absent = summarizeRestartGuard(sessions);
    const empty = summarizeRestartGuard(sessions, { pendingCreates: [] });
    assert.deepStrictEqual(absent, empty);
    assert.strictEqual(absent.blockingCount, 1);
    assert.strictEqual(absent.blockers.length, 1);
    assert.strictEqual(absent.blockers[0].kind, undefined, 'no create_in_progress row is invented');
  });

  it('a falsy entry never becomes a blocker row', () => {
    const result = summarizeRestartGuard([], { pendingCreates: [null, undefined, { id: 'x', kind: 'create_in_progress' }] });
    assert.deepStrictEqual(result.blockers, [{
      id: 'x', kind: 'create_in_progress', why: 'create_in_progress', why_text: 'a session is being created',
    }]);
    assert.strictEqual(result.blockingCount, 1);
  });

  it('a hosted running session blocks only when its host would not survive; absent option keeps today behaviour', () => {
    const sessions = [{ id: 'h', label: 'Hosted', standupStatus: 'running' }];
    const base = { isHostedSession: () => true };
    // The old boolean `hostSurvivesRestart: () => false` is the evidence `{proven:false}`.
    const dies = summarizeRestartGuard(sessions, {
      ...base, hostSurvival: () => ({ proven: false, why: 'same_cgroup', basis: 'cgroup' }),
    });
    assert.deepStrictEqual(dies.blockers.map(b => b.id), ['h']);
    assert.strictEqual(dies.blockers[0].hostSurvives, false);
    const lives = summarizeRestartGuard(sessions, {
      ...base, hostSurvival: () => ({ proven: true, why: 'own_scope', basis: 'cgroup' }),
    });
    assert.strictEqual(lives.blockingCount, 0);
    assert.deepStrictEqual(lives.restorable.map(b => b.id), ['h']);
    assert.strictEqual(lives.restorable[0].hostSurvives, true);
    // Absent the option, the pre-evidence truth holds -- a hosted session is proven.
    const absent = summarizeRestartGuard(sessions, base);
    assert.strictEqual(absent.blockingCount, 0);
    const notHosted = summarizeRestartGuard(sessions, { isHostedSession: () => false });
    assert.strictEqual(notHosted.blockers[0].hostSurvives, null);
  });
});

// ── the open young-turn hold ─────────────────────────────
// A session whose turn is OPEN and YOUNG blocks a non-force restart and the update gate, hosted or
// not. The failure mode: a guarded fleet-apply restart cut a hosted lane's open turn;
// the STATUS-only rule exempts a hosted session by design, and its host was
// dead at boot anyway (stale-record), so the turn itself has to be consulted.
//
// The hold is opt-in per call site (`options.openTurnAgeMs`), read at call time, and the flag
// `CTM_RESTART_OPEN_TURN_HOLD` (default ON in source) restores today's guard exactly when 0.

describe('summarizeRestartGuard open young turn', () => {
  // Survival is EVIDENCE now, and the hold covers only UNPROVEN survival. `same_cgroup`
  // is the shape (a host that was NOT moved out of CTM's cgroup); the PROVEN counterpart (a
  // carried young turn) is pinned in the host-survival block below. `hostSurvivesRestart` is gone.
  const UNPROVEN = { proven: false, why: 'same_cgroup', basis: 'cgroup' };
  const PROVEN = { proven: true, why: 'own_scope', basis: 'cgroup' };
  const hosted = () => ({
    id: 'hosted-lane',
    label: 'Live agent turn',
    standupStatus: 'running',
    type: 'pty',
  });
  // A session the STATUS rule misses (`stalled`) with an UNPROVEN host: only the open-turn rule can
  // block it, so a test that uses it measures the hold ALONE -- exactly the hole the open-turn hold exists for.
  const quietTurn = () => ({ id: 'quiet-lane', label: 'Quiet turn', standupStatus: 'stalled', type: 'pty' });
  const hostedOpts = (ageMs, extra = {}) => ({
    isHostedSession: () => true,
    hostSurvival: () => UNPROVEN,
    openTurnAgeMs: () => ageMs,
    ...extra,
  });

  it('a hosted running session with a 2-min-old open turn is a blocker with reason open_turn', () => {
    const result = withHoldFlag(undefined, () => summarizeRestartGuard([hosted()], hostedOpts(2 * 60_000)));
    assert.strictEqual(result.blockingCount, 1);
    assert.deepStrictEqual(result.restorable.map(b => b.id), []);
    assert.strictEqual(result.blockers[0].id, 'hosted-lane');
    assert.strictEqual(result.blockers[0].reason, 'open_turn');
    assert.strictEqual(result.blockers[0].openTurnAgeMs, 120_000);
    // Survival is UNPROVEN here (same cgroup), so the guard holds the turn -- and `why` names the reason.
    assert.strictEqual(result.blockers[0].hostSurvives, false);
    assert.strictEqual(result.blockers[0].why, 'open_turn_unproven:same_cgroup');
  });

  it('an 11-min-old turn is restorable, and the boundary is strict at OPEN_TURN_HOLD_MS ± 1 ms', () => {
    const young = withHoldFlag(undefined, () => summarizeRestartGuard([quietTurn()], hostedOpts(OPEN_TURN_HOLD_MS - 1)));
    assert.deepStrictEqual(young.blockers.map(b => b.id), ['quiet-lane'], 'one ms inside the hold still blocks');
    assert.strictEqual(young.blockers[0].reason, 'open_turn');

    const edge = withHoldFlag(undefined, () => summarizeRestartGuard([quietTurn()], hostedOpts(OPEN_TURN_HOLD_MS)));
    assert.strictEqual(edge.blockingCount, 0, 'exactly at the hold the turn is old enough to be restorable');
    assert.deepStrictEqual(edge.restorable.map(b => b.id), ['quiet-lane']);

    const old = withHoldFlag(undefined, () => summarizeRestartGuard([quietTurn()], hostedOpts(11 * 60_000)));
    assert.strictEqual(old.blockingCount, 0);
    assert.strictEqual(old.restorable[0].hostSurvives, false, 'the host is unproven; the turn is simply old');

    const older = withHoldFlag(undefined, () => summarizeRestartGuard([quietTurn()], hostedOpts(OPEN_TURN_HOLD_MS + 1)));
    assert.strictEqual(older.blockingCount, 0);
  });

  it('an unknown turn start, no open turn, or an absent option keeps today\'s result', () => {
    const base = { isHostedSession: () => true, hostSurvival: () => PROVEN };
    for (const unknown of [null, undefined, '', NaN, 'not-a-number']) {
      const result = withHoldFlag(undefined, () => summarizeRestartGuard([hosted()], { ...base, openTurnAgeMs: () => unknown }));
      assert.strictEqual(result.blockingCount, 0, `unknown start ${String(unknown)} must not add a block`);
      assert.strictEqual(result.restorable[0].reason, undefined, 'and must not stamp a reason');
    }
    const absent = withHoldFlag(undefined, () => summarizeRestartGuard([hosted()], base));
    assert.strictEqual(absent.blockingCount, 0);
    assert.strictEqual(absent.restorable[0].openTurnAgeMs, undefined);

    // A non-hosted running session still blocks exactly as today, and gains no reason from the hold
    // when its turn is unknown.
    const notHosted = withHoldFlag(undefined, () => summarizeRestartGuard(
      [{ id: 'plain', label: 'Turn', standupStatus: 'running' }],
      { openTurnAgeMs: () => null },
    ));
    assert.deepStrictEqual(notHosted.blockers.map(b => b.id), ['plain']);
    assert.strictEqual(notHosted.blockers[0].reason, undefined);
  });

  it('a stalled verdict with an open young turn blocks (the status-only rule missed it)', () => {
    const session = { id: 'stalled-lane', label: 'Quiet turn', standupStatus: 'stalled', type: 'pty' };
    const today = withHoldFlag('0', () => summarizeRestartGuard([session], hostedOpts(2 * 60_000)));
    assert.strictEqual(today.blockingCount, 0, 'stalled is not a blocking status today');
    const held = withHoldFlag(undefined, () => summarizeRestartGuard([session], hostedOpts(2 * 60_000)));
    assert.deepStrictEqual(held.blockers.map(b => b.id), ['stalled-lane']);
    assert.strictEqual(held.blockers[0].reason, 'open_turn');
    assert.strictEqual(held.blockers[0].status, 'stalled');
  });

  it('with the hold flag off, the guard is today\'s exactly; the flag parses like every other', () => {
    // Use a session the STATUS rule does not block (`stalled`, unproven host) so the flag's
    // effect is what this test measures -- the status rule blocks a hosted `running` session on status alone.
    const off = withHoldFlag('0', () => summarizeRestartGuard([quietTurn()], hostedOpts(2 * 60_000)));
    assert.strictEqual(off.blockingCount, 0);
    assert.deepStrictEqual(off.restorable.map(b => b.id), ['quiet-lane']);
    assert.strictEqual(off.restorable[0].reason, undefined);

    // OFF tokens, and the ON tokens/unset/empty that keep the source default.
    for (const token of ['0', 'false', 'no', 'off', 'FALSE', ' off ']) {
      assert.strictEqual(withHoldFlag(token, openTurnHoldEnabled), false, `${JSON.stringify(token)} reads OFF`);
      assert.strictEqual(withHoldFlag(token, () => summarizeRestartGuard([quietTurn()], hostedOpts(2 * 60_000))).blockingCount, 0);
    }
    for (const token of [undefined, '', '1', 'true', 'yes', 'on']) {
      assert.strictEqual(withHoldFlag(token, openTurnHoldEnabled), true, `${JSON.stringify(token)} reads ON`);
      assert.strictEqual(withHoldFlag(token, () => summarizeRestartGuard([quietTurn()], hostedOpts(2 * 60_000))).blockingCount, 1);
    }

    // The hold's bound is exported, and it is ten minutes.
    assert.strictEqual(OPEN_TURN_HOLD_MS, 10 * 60_000);
  });

  // Every restart RECORDS the open turns it cuts -- session, turn age,
  // hosted-ness -- so "is 10 minutes the right bound?" is answered from the ledger, not from
  // guesswork. The list is the complement of the hold.
  it('a non-force restart records the turns it cuts; a forced one records every open turn', () => {
    const sessions = [
      // Status `stalled` (not a blocking status) so the TURN is the only thing that can block.
      { id: 'young-turn', label: 'Young', standupStatus: 'stalled', turnAgeMs: 2 * 60_000 },
      { id: 'old-turn', label: 'Old', standupStatus: 'stalled', turnAgeMs: 11 * 60_000 },
    ];
    const opts = (extra = {}) => ({
      isHostedSession: () => true,
      hostSurvival: () => UNPROVEN,
      openTurnAgeMs: (session) => session.turnAgeMs,
      ...extra,
    });

    const nonForce = withHoldFlag(undefined, () => summarizeRestartGuard(sessions, opts()));
    assert.deepStrictEqual(nonForce.blockers.map(b => b.id), ['young-turn'], 'exactly one blocker: the young turn');
    assert.deepStrictEqual(nonForce.openTurnsCut, [
      { sessionId: 'old-turn', openTurnAgeMs: 11 * 60_000, hosted: true, proven: false, why: 'same_cgroup' },
    ], 'the 11-min turn is the one this restart cuts');

    const forced = withHoldFlag(undefined, () => summarizeRestartGuard(sessions, opts({ force: true })));
    assert.deepStrictEqual(forced.blockers.map(b => b.id), ['young-turn'], 'force never changes the block decision');
    assert.deepStrictEqual(
      forced.openTurnsCut,
      [
        { sessionId: 'young-turn', openTurnAgeMs: 2 * 60_000, hosted: true, proven: false, why: 'same_cgroup' },
        { sessionId: 'old-turn', openTurnAgeMs: 11 * 60_000, hosted: true, proven: false, why: 'same_cgroup' },
      ],
      'a forced restart cuts every open turn, young ones included',
    );

    // `hosted` reports the caller's own discriminator; a session the guard cannot measure is never
    // recorded, and neither is a session with no open turn.
    const notHosted = withHoldFlag(undefined, () => summarizeRestartGuard(
      [
        { id: 'plain-turn', label: 'Plain', standupStatus: 'running', turnAgeMs: 30 * 60_000 },
        { id: 'closed-turn', label: 'Closed', standupStatus: 'idle', turnAgeMs: null },
      ],
      { isHostedSession: () => false, openTurnAgeMs: (session) => session.turnAgeMs },
    ));
    assert.deepStrictEqual(notHosted.openTurnsCut, [
      { sessionId: 'plain-turn', openTurnAgeMs: 30 * 60_000, hosted: false, proven: false, why: 'not_hosted' },
    ]);
  });

  it('the cut list is empty when the flag is off or the option is absent, and is capped', () => {
    const opts = { isHostedSession: () => true, hostSurvival: () => UNPROVEN, openTurnAgeMs: () => 11 * 60_000 };
    const flaggedOff = withHoldFlag('0', () => summarizeRestartGuard([hosted()], { ...opts, force: true }));
    assert.deepStrictEqual(flaggedOff.openTurnsCut, [], 'flag off measures nothing, forced or not');
    const absent = withHoldFlag(undefined, () => summarizeRestartGuard([hosted()], { force: true }));
    assert.deepStrictEqual(absent.openTurnsCut, [], 'no reader supplied => nothing to record');
    const noTurns = withHoldFlag(undefined, () => summarizeRestartGuard([hosted()], { ...opts, openTurnAgeMs: () => null }));
    assert.deepStrictEqual(noTurns.openTurnsCut, []);

    // Cap: 60 measured turns, 50 recorded -- in the order the sessions were handed in.
    const many = Array.from({ length: 60 }, (_, i) => ({ id: `s-${i}`, label: `S${i}`, standupStatus: 'running' }));
    const capped = withHoldFlag(undefined, () => summarizeRestartGuard(many, { ...opts, openTurnAgeMs: () => 20 * 60_000 }));
    assert.strictEqual(OPEN_TURNS_CUT_MAX, 50);
    assert.strictEqual(capped.openTurnsCut.length, OPEN_TURNS_CUT_MAX);
    assert.strictEqual(capped.openTurnsCut[0].sessionId, 's-0');
    assert.strictEqual(capped.openTurnsCut[capped.openTurnsCut.length - 1].sessionId, 's-49');
  });

  // ── the hold is bounded PER RESTART ATTEMPT, not per turn ─────────────────────────
  // The hold is measured from the turn's own start, so on a box with ~50 live sessions some turn
  // is almost always younger than OPEN_TURN_HOLD_MS and the gate never clears. The waiver bounds the WAIT:
  // an attempt that has already waited the hold proceeds and cuts the open turns it was holding for.
  // The option is that attempt's own verdict (`?open_turn_hold=0`), and it only ever REMOVES a block
  // the open-turn rule itself added.
  it('a waived attempt cuts an open-turn-ONLY blocker instead of holding for it', () => {
    // `quietTurn` is unproven-status-clear, so the open-turn rule is its ONLY block -- the shape
    // the waiver is allowed to clear.
    const waived = withHoldFlag(undefined, () => summarizeRestartGuard(
      [quietTurn()],
      hostedOpts(2 * 60_000, { openTurnHoldWaived: true }),
    ));
    assert.strictEqual(waived.blockingCount, 0, 'the attempt proceeds instead of waiting a turn out');
    assert.deepStrictEqual(waived.restorable.map((b) => b.id), ['quiet-lane']);
    assert.deepStrictEqual(waived.openTurnsCut, [
      { sessionId: 'quiet-lane', openTurnAgeMs: 2 * 60_000, hosted: true, proven: false, why: 'same_cgroup' },
    ], 'the guard records the turn this attempt cuts, exactly as it does for a forced one');

    // Without the option nothing changes -- every caller that never waited sees the plain hold's result.
    const held = withHoldFlag(undefined, () => summarizeRestartGuard([quietTurn()], hostedOpts(2 * 60_000)));
    assert.strictEqual(held.blockingCount, 1);
    assert.deepStrictEqual(held.openTurnsCut, []);
  });

  it('a session that blocks for another reason too stays a blocker, waived or not', () => {
    const turnAgeOf = (session) => session.turnAgeMs;
    // A non-hosted running turn: the status rule blocks it, and the waiver may not cut that.
    const plain = withHoldFlag(undefined, () => summarizeRestartGuard(
      [{ id: 'plain', label: 'Non-hosted turn', standupStatus: 'running', turnAgeMs: 2 * 60_000 }],
      { isHostedSession: () => false, openTurnAgeMs: turnAgeOf, openTurnHoldWaived: true },
    ));
    assert.deepStrictEqual(plain.blockers.map((b) => b.id), ['plain'], 'the waiver never widens what blocks');
    assert.strictEqual(plain.restorableCount, 0);

    // A session stopped at an approval prompt on an UNPROVEN host: blocked by the WAIT, not by the turn
    // (the waiver may not cut it). A PROVEN-host wait is carried instead -- see the host-survival block below.
    const approval = withHoldFlag(undefined, () => summarizeRestartGuard(
      [{
        id: 'approval',
        label: 'Install approval',
        standupStatus: 'waiting_input',
        waitingForInput: true,
        waitingReason: 'approval',
        turnAgeMs: 2 * 60_000,
      }],
      {
        isHostedSession: () => true,
        hostSurvival: () => UNPROVEN,
        openTurnAgeMs: turnAgeOf,
        openTurnHoldWaived: true,
        isBlockingWaitingForInput: (session) => session.waitingReason === 'approval',
      },
    ));
    assert.deepStrictEqual(approval.blockers.map((b) => b.id), ['approval']);
    assert.strictEqual(approval.blockers[0].why, 'approval_wait', 'a wait is not a turn');

    // Mixed: the waived young turn stops blocking and the non-hosted running turn still blocks — which
    // is the caller's own "every remaining blocker is an open turn" precondition, read off the summary.
    // `young` is unproven and status-clear (`stalled`) so the waiver is what clears it; `plain`
    // is non-hosted, so the status rule blocks it and the waiver may not cut it.
    const mixed = withHoldFlag(undefined, () => summarizeRestartGuard(
      [
        { id: 'young', label: 'Young', standupStatus: 'stalled', turnAgeMs: 2 * 60_000, hosted: true },
        { id: 'plain', label: 'Non-hosted', standupStatus: 'running', turnAgeMs: 2 * 60_000 },
      ],
      {
        isHostedSession: (session) => session.hosted === true,
        hostSurvival: () => UNPROVEN,
        openTurnAgeMs: turnAgeOf,
        openTurnHoldWaived: true,
      },
    ));
    assert.deepStrictEqual(mixed.blockers.map((b) => b.id), ['plain']);
    assert.deepStrictEqual(mixed.restorable.map((b) => b.id), ['young']);
  });

  it('the waiver is inert with the flag off, an unmeasurable turn, or no option', () => {
    const off = withHoldFlag('0', () => summarizeRestartGuard([quietTurn()], hostedOpts(2 * 60_000, { openTurnHoldWaived: true })));
    assert.strictEqual(off.blockingCount, 0, 'CTM_RESTART_OPEN_TURN_HOLD=0 means the hold is off: nothing to waive');
    assert.deepStrictEqual(off.openTurnsCut, [], 'and nothing is measured, so nothing is recorded');

    const unknown = withHoldFlag(undefined, () => summarizeRestartGuard(
      [quietTurn()],
      { isHostedSession: () => true, openTurnAgeMs: () => null, openTurnHoldWaived: true },
    ));
    assert.strictEqual(unknown.blockingCount, 0);
    assert.deepStrictEqual(unknown.openTurnsCut, []);

    const absentOption = withHoldFlag(undefined, () => summarizeRestartGuard([quietTurn()], {
      isHostedSession: () => true, hostSurvival: () => PROVEN, openTurnHoldWaived: true,
    }));
    assert.strictEqual(absentOption.blockingCount, 0, 'no reader supplied => no hold, waived or not');
  });
});

// ── host survival evidence ────────────────────────────
// Survival is EVIDENCE now, not a constant. `options.hostSurvival(session)` returns the
// SurvivalEvidence for that session's host; the guard holds only what it cannot PROVE survives.
//
// The failure mode: a UI restart was refused with blockers, every one
// `{reason:'open_turn', status:'running', hostSurvives:true}`; forced past, the sessions were
// re-adopted. The old rule consulted only `hostSurvivesRestart` for the STATUS rule and never the
// hold. The guard now narrows the hold to unproven survival and uses the same evidence for the status rule.
describe('summarizeRestartGuard host survival evidence', () => {
  const EVIDENCE_PROVEN = { proven: true, why: 'own_scope', basis: 'cgroup', hostPid: 4242 };

  it('a PROVEN host carries its young open turn instead of holding the restart (incident replay)', () => {
    const id = '11111111-2222-4333-8444-555555555555';
    const result = withHoldFlag(undefined, () => summarizeRestartGuard(
      [{ id, label: 'Live agent turn', standupStatus: 'running' }],
      {
        isHostedSession: () => true,
        openTurnAgeMs: () => 18834,
        hostSurvival: () => EVIDENCE_PROVEN,
      },
    ));
    assert.strictEqual(result.blockingCount, 0, 'a proven host never blocks, whatever the turn age');
    assert.deepStrictEqual(result.openTurnsCut, [
      { sessionId: id, openTurnAgeMs: 18834, hosted: true, proven: true, why: 'own_scope' },
    ], 'a carried turn is still RECORDED, now flagged proven');
  });

  it('the same turn on an UNPROVEN host blocks, with why naming the survival detail', () => {
    const id = '11111111-2222-4333-8444-555555555555';
    const result = withHoldFlag(undefined, () => summarizeRestartGuard(
      [{ id, label: 'Live agent turn', standupStatus: 'running' }],
      {
        isHostedSession: () => true,
        openTurnAgeMs: () => 18834,
        hostSurvival: () => ({ proven: false, why: 'same_cgroup', basis: 'cgroup', hostPid: 4242 }),
      },
    ));
    assert.strictEqual(result.blockingCount, 1);
    assert.strictEqual(result.blockers[0].reason, 'open_turn');
    assert.strictEqual(result.blockers[0].why, 'open_turn_unproven:same_cgroup');
    assert.strictEqual(result.blockers[0].hostSurvives, false);
    assert.deepStrictEqual(result.blockers[0].survival, { proven: false, why: 'same_cgroup', basis: 'cgroup' });
    assert.deepStrictEqual(result.openTurnsCut, [], 'a held turn is not a carried one');
  });

  it('a hosted IDLE session with a young turn is held when survival is unproven (idle-host incident replay)', () => {
    const id = '11111111-2222-4333-8444-555555555555';
    const result = withHoldFlag(undefined, () => summarizeRestartGuard(
      [{ id, label: 'Quiet host', standupStatus: 'idle' }],
      {
        isHostedSession: () => true,
        openTurnAgeMs: () => 2162,
        hostSurvival: () => ({ proven: false, why: 'pgid_unknown', basis: 'pgid', hostPid: 4242 }),
      },
    ));
    assert.strictEqual(result.blockingCount, 1, 'idle is not a blocking status -- the turn is what blocks');
    assert.strictEqual(result.blockers[0].reason, 'open_turn');
    assert.strictEqual(result.blockers[0].why, 'open_turn_unproven:pgid_unknown');
    assert.strictEqual(result.blockers[0].openTurnAgeMs, 2162);
  });

  it('a NON-hosted running session blocks with why not_hosted, whatever the callback says', () => {
    const id = '11111111-2222-4333-8444-555555555555';
    const result = withHoldFlag(undefined, () => summarizeRestartGuard(
      [{ id, label: 'Bare turn', standupStatus: 'running' }],
      {
        isHostedSession: () => false,
        // A callback that would (wrongly) claim proof: a session with no host cannot be proven to survive.
        hostSurvival: () => EVIDENCE_PROVEN,
      },
    ));
    assert.strictEqual(result.blockingCount, 1);
    assert.strictEqual(result.blockers[0].why, 'not_hosted');
    assert.strictEqual(result.blockers[0].hostSurvives, null, 'a non-hosted session has no host survival');
    assert.deepStrictEqual(result.blockers[0].survival, { proven: false, why: 'not_hosted', basis: 'none' });
  });

  it('with no hostSurvival option survival is the pre-evidence truth (hosted proven, non-hosted not)', () => {
    const sessions = [
      { id: 'hosted', label: 'Hosted', standupStatus: 'running' },
      { id: 'bare', label: 'Bare', standupStatus: 'running' },
    ];
    const result = summarizeRestartGuard(sessions, { isHostedSession: (s) => s.id === 'hosted' });
    const hosted = result.restorable.find((s) => s.id === 'hosted');
    assert.strictEqual(hosted.survival.proven, true);
    assert.strictEqual(hosted.survival.why, 'own_scope');
    assert.strictEqual(hosted.survival.basis, 'none');
    assert.strictEqual(hosted.hostSurvives, true);
    const bare = result.blockers.find((s) => s.id === 'bare');
    assert.deepStrictEqual(bare.survival, { proven: false, why: 'not_hosted', basis: 'none' });
  });

  it('a waived attempt cuts an unproven young turn and carries a PROVEN one; both are recorded', () => {
    const unprovenId = '11111111-2222-4333-8444-555555555555';
    const provenId = '66666666-7777-4888-8999-000000000000';
    const sessions = [
      // status `stalled` on both: the survival evidence, not the status rule, is what splits them here.
      { id: unprovenId, label: 'Unproven', standupStatus: 'stalled' },
      { id: provenId, label: 'Proven', standupStatus: 'stalled' },
    ];
    const opts = {
      isHostedSession: () => true,
      openTurnAgeMs: () => 30_000,
      openTurnHoldWaived: true,
      hostSurvival: (session) => (session.id === provenId
        ? EVIDENCE_PROVEN
        : { proven: false, why: 'same_cgroup', basis: 'cgroup', hostPid: 4242 }),
    };
    const waived = withHoldFlag(undefined, () => summarizeRestartGuard(sessions, opts));
    assert.strictEqual(waived.blockingCount, 0, 'the waiver clears the unproven young turn; the proven one is carried');
    assert.deepStrictEqual(waived.openTurnsCut, [
      { sessionId: unprovenId, openTurnAgeMs: 30_000, hosted: true, proven: false, why: 'same_cgroup' },
      { sessionId: provenId, openTurnAgeMs: 30_000, hosted: true, proven: true, why: 'own_scope' },
    ], 'the guard records both: the waived cut and the carried turn');

    // Without the waiver the unproven turn is held and the proven one is still carried, so the
    // ticket carries a strictly larger set -- the same difference the plain hold drew, now on the survival axis.
    const held = withHoldFlag(undefined, () => summarizeRestartGuard(sessions, { ...opts, openTurnHoldWaived: false }));
    assert.deepStrictEqual(held.blockers.map((b) => b.id), [unprovenId]);
    assert.deepStrictEqual(held.openTurnsCut, [
      { sessionId: provenId, openTurnAgeMs: 30_000, hosted: true, proven: true, why: 'own_scope' },
    ]);
  });
});

// ── why_text ────────────────────────────────
// The refusal has to name WHAT would really break and WHY. Every blocker already carried the machine
// `why`; it gains the human `why_text` here, computed once so the 409 body, the desktop
// confirm, the mobile notice and bin/restart-ctm.sh all read the same string.
describe('summarizeRestartGuard why_text', () => {
  const ID = '11111111-2222-4333-8444-555555555555';

  it('an unproven open turn names its survival detail; the same PROVEN host is not a blocker', () => {
    const session = { id: ID, label: 'Live agent turn', standupStatus: 'running' };
    const held = withHoldFlag(undefined, () => summarizeRestartGuard([session], {
      isHostedSession: () => true,
      openTurnAgeMs: () => 18834,
      hostSurvival: () => ({ proven: false, why: 'same_cgroup', basis: 'cgroup', hostPid: 4242 }),
    }));
    assert.strictEqual(held.blockingCount, 1);
    assert.strictEqual(held.blockers[0].why, 'open_turn_unproven:same_cgroup');
    assert.strictEqual(held.blockers[0].why_text, 'turn in progress; its host may not survive the restart (same_cgroup)');

    // The same session with a proven host is CARRIED, so it is not listed at all.
    const carried = withHoldFlag(undefined, () => summarizeRestartGuard([session], {
      isHostedSession: () => true,
      openTurnAgeMs: () => 18834,
      hostSurvival: () => ({ proven: true, why: 'own_scope', basis: 'cgroup' }),
    }));
    assert.strictEqual(carried.blockingCount, 0);
    assert.deepStrictEqual(carried.blockers, []);
    assert.strictEqual(carried.restorable[0].why_text, undefined, 'why_text is written on blockers, not on carried rows');
  });

  it('restartBlockerWhyText maps every reason row, and an unknown/empty token falls back', () => {
    assert.strictEqual(restartBlockerWhyText('open_turn_unproven:same_cgroup'), 'turn in progress; its host may not survive the restart (same_cgroup)');
    assert.strictEqual(restartBlockerWhyText('unproven:pgid_unknown'), 'running; its host may not survive the restart (pgid_unknown)');
    assert.strictEqual(restartBlockerWhyText('approval_wait'), 'waiting for your approval or choice');
    assert.strictEqual(restartBlockerWhyText('not_hosted'), 'running outside a session host; a restart stops it');
    assert.strictEqual(restartBlockerWhyText('revive:stale_host'), 'its host is gone; it would be relaunched (stale_host)');
    assert.strictEqual(restartBlockerWhyText('create_in_progress'), 'a session is being created');
    assert.strictEqual(restartBlockerWhyText('restore_in_progress'), 'CTM is still restoring sessions after boot');
    for (const unknown of ['', '   ', undefined, null, 'something_new', 'future_reason:x']) {
      assert.strictEqual(restartBlockerWhyText(unknown), 'would be interrupted', `unknown token ${JSON.stringify(unknown)} falls back`);
    }
  });

  it('a pendingCreates entry is copied, never mutated, and its copy carries why_text', () => {
    const entry = { id: 'worktree-job:abc', kind: 'create_in_progress', jobId: 'abc' };
    const snapshot = { ...entry };
    const result = summarizeRestartGuard([], { pendingCreates: [entry] });
    assert.deepStrictEqual(entry, snapshot, "the caller's lease/job object is never written to");
    assert.strictEqual(Object.prototype.hasOwnProperty.call(entry, 'why_text'), false);
    assert.deepStrictEqual(result.blockers, [{
      id: 'worktree-job:abc', kind: 'create_in_progress', jobId: 'abc',
      why: 'create_in_progress', why_text: 'a session is being created',
    }]);
  });

  it('every blocker of a mixed guard carries a non-empty why_text', () => {
    const result = withHoldFlag(undefined, () => summarizeRestartGuard(
      [
        { id: 'approval', label: 'Install', standupStatus: 'waiting_input', waitingForInput: true, waitingReason: 'approval' },
        { id: 'bare', label: 'Bare turn', standupStatus: 'running' },
      ],
      {
        isHostedSession: () => false,
        isBlockingWaitingForInput: (session) => session.waitingReason === 'approval',
      },
    ));
    assert.strictEqual(result.blockingCount, 2);
    for (const blocker of result.blockers) {
      assert.strictEqual(typeof blocker.why_text, 'string');
      assert.ok(blocker.why_text.length > 0, `${blocker.id} has a why_text`);
    }
    assert.strictEqual(result.blockers.find((b) => b.id === 'approval').why_text, 'waiting for your approval or choice');
    assert.strictEqual(result.blockers.find((b) => b.id === 'bare').why_text, 'running outside a session host; a restart stops it');
  });
});

// ── The caller's NON-BLOCKING warnings are echoed, never turned into a block ─────────────────
describe('summarizeRestartGuard warnings', () => {
  it('echoes normalized warnings and leaves blockingCount untouched (a warning is not a blocker)', () => {
    const withWarnings = summarizeRestartGuard([], {
      warnings: [{ code: 'relay_last_link', title: 'Restarting may leave this computer offline', detail: 'the relay refuses new connections' }],
    });
    assert.deepStrictEqual(withWarnings.warnings, [{
      code: 'relay_last_link',
      title: 'Restarting may leave this computer offline',
      detail: 'the relay refuses new connections',
    }]);
    assert.strictEqual(withWarnings.blockingCount, 0, 'a warning never counts as a blocker');
    // Same sessions, no warnings: the result shape and the block count are byte-for-byte unchanged.
    const without = summarizeRestartGuard([]);
    assert.strictEqual(Object.prototype.hasOwnProperty.call(without, 'warnings'), false, 'the key is ABSENT, not an empty array');
    assert.strictEqual(without.blockingCount, withWarnings.blockingCount);
  });

  it('drops malformed/nameless warning rows and coerces the rest to strings', () => {
    const result = summarizeRestartGuard([], {
      warnings: [
        null, 'nope', 7, {}, { title: 'no code' }, { code: '   ' },
        { code: 'relay_last_link', title: 42, detail: null },
      ],
    });
    assert.deepStrictEqual(result.warnings, [{ code: 'relay_last_link', title: '42', detail: '' }]);
  });

  it('a non-array warnings option is "no warnings" (the key stays absent)', () => {
    for (const warnings of [undefined, null, 'relay_last_link', { code: 'x' }]) {
      const result = summarizeRestartGuard([], { warnings });
      assert.strictEqual(Object.prototype.hasOwnProperty.call(result, 'warnings'), false, String(warnings));
    }
  });
});

// ── Wiring: server/parts/52-restart-guard.js is the one production supplier ──────────────────
// Booting server.js here is impossible (real ports, real workers), so the part is loaded with
// `server/state.js` replaced by a stub through `require.cache` -- the same sliced harness
// tests/restart-guard-boot-restore.test.js uses. The part reads every field off `S` at CALL time, so
// a plain object is enough; this block proves the part derives the turn age from the ledger verdict's
// own turn start and hands it to the REAL summarizer, and that `?force=true` bypasses it as before.
const STATE_PATH = require.resolve('../server/state.js');
after(() => {
  // Leave the module graph the way this file found it.
  delete require.cache[STATE_PATH];
  delete require.cache[require.resolve('../server/parts/52-restart-guard.js')];
});

describe('restart guard snapshot wiring', () => {

  class HostedPtyAdapter {}
  const S = {
    sessions: new Map(),
    _worktreeCreateJobs: new Map(),
    activeCreateIntent: () => null,
    summarizeRestartGuard,
    _computeRestartPreflight: () => ({ willAdopt: [], willHandoff: [], willRevive: [] }),
    sessionHostManager: null,
    // The part now asks for the EVIDENCE, not a boolean. Unproven by default so the
    // wiring block pins the held/carried split; a case that needs proof overrides S.hostSurvivalEvidence.
    hostSurvivalEvidence: () => ({ proven: false, why: 'same_cgroup', basis: 'cgroup', hostPid: null }),
    HostedPtyAdapter,
    idleNotifyState: new Map(),
    autoApprovalBuffers: new Map(),
    LEDGER_WAITING_INPUT_GRACE_MS: 30_000,
    RESTORE_INTERRUPTION_STALE_MS: 30 * 60_000,
    _restoreInProgress: false,
    // The ledger verdict, in the shape lib/session-status-ledger.js#verdict answers: `turn.open` plus
    // the turn's OWN start. `_openTurnAgeMs` (the part) and `_sessionHasOpenTurn` (19-mark-server)
    // both read this, so the session's `_openTurnAgeMs` field is the turn's exact age at `now`.
    _statusLedgerVerdict: (session, now) => ({
      status: session._verdictStatus || 'running',
      turn: Number.isFinite(session._openTurnAgeMs) ? { open: true, startedAt: now - session._openTurnAgeMs } : null,
    }),
    // lib/session-status-runtime.js#liveStatus (S._ledgerLiveStatus) answers `{ status, reason, verdict }`
    // and the part reads `.status` off it — a bare string here would leave every PTY session reading
    // as idle and hide the status rule (a non-hosted `running` session blocks) from every case below.
    _ledgerLiveStatus: (_session, verdict) => ({ status: (verdict && verdict.status) || 'idle', reason: '' }),
    // The part hands this guard object straight to `ledgerRestartAttempt`, which writes it
    // beside the requester and force fields on the restart ledger's `requested` row. The stub records
    // the input so the wiring test can assert exactly what that row would carry.
    _restartLedger: {
      guardApiRestart: () => false,
      // apiRestartCtm builds the ledger requester itself now (restartCtmInProcess never sees
      // `req`), so the stub answers the same shape lib/restart-ledger.js#requesterFromRequest does.
      requesterFromRequest: (req, extra) => ({ source: 'test', clientId: extra.clientId, sessionId: extra.sessionId }),
      ledgerRestartAttempt: (input) => { S._lastRestartAttempt = input; return { restartId: 'restart-test-wiring' }; },
    },
    _bootBuildSha: 'test-build-sha',
    _restartProfile: { reset() {}, measure: (label, fn) => fn(), measureAsync: async (label, fn) => fn(), current: () => null, summary: () => '' },
    wss: { clients: new Set() },
    closeWebSocketClients: async () => ({}),
    stopAcceptingHttpRequests: async () => ([]),
    runtimeGoalContinuationDispatcher: { close() {} },
    serverConfig: {},
    quiesceRecentlyIdleAnalysisScheduler: () => ({ timedOut: false }),
    sdNotify: { stopping() {} },
    _createTeardownExpiry: () => () => {},
    // The accepted path schedules its teardown 300 ms later; the deadline helper is where the teardown
    // STOPS, so no step runs, nothing exits and no port is touched.
    _withTeardownDeadline: () => new Promise(() => {}),
  };
  require.cache[STATE_PATH] = { id: STATE_PATH, filename: STATE_PATH, loaded: true, exports: S };
  const part = require('../server/parts/52-restart-guard.js');
  assert.ok(part._restartGuardSnapshot, 'the part must expose _restartGuardSnapshot');

  const makeRes = () => ({
    statusCode: null,
    headers: null,
    body: '',
    writeHead(code, headers) { this.statusCode = code; this.headers = headers; },
    end(chunk) { this.body = chunk === undefined ? '' : String(chunk); },
  });
  const jsonOf = (res) => JSON.parse(res.body || '{}');
  // `_verdictStatus: 'stalled'` is a status the STATUS rule misses (the status rule no longer blocks a
  // hosted session on status once its survival is proven, and an unproven hosted `running` session is
  // blocked by the status rule itself) -- so these cases measure the open-turn hold alone.
  const hostedSession = (id, ageMs) => ({
    id,
    label: 'Live agent turn',
    _verdictStatus: 'stalled',
    ptyProcess: new HostedPtyAdapter(),
    _openTurnAgeMs: ageMs,
  });
  it('the snapshot blocks a hosted session whose open turn is 2 min old, with reason open_turn', () => {
    S.sessions.set('wired-lane', hostedSession('wired-lane', 2 * 60_000));
    const now = Date.now();
    const guard = withHoldFlag(undefined, () => part._restartGuardSnapshot(now));
    assert.strictEqual(guard.blockingCount, 1);
    assert.strictEqual(guard.blockers[0].id, 'wired-lane');
    assert.strictEqual(guard.blockers[0].reason, 'open_turn');
    assert.strictEqual(guard.blockers[0].openTurnAgeMs, 2 * 60_000);
    // The stub's evidence is unproven, so the guard holds the turn and `why` names the reason.
    assert.strictEqual(guard.blockers[0].hostSurvives, false);
    assert.strictEqual(guard.blockers[0].why, 'open_turn_unproven:same_cgroup');

    // The same session with an 11-min-old turn is today's restorable result again.
    S.sessions.set('wired-lane', hostedSession('wired-lane', 11 * 60_000));
    assert.strictEqual(withHoldFlag(undefined, () => part._restartGuardSnapshot(Date.now())).blockingCount, 0);
    S.sessions.clear();
  });

  it('_openTurnAgeMs answers null for a closed turn and for a Memda tab (no ledger turn start)', () => {
    const now = Date.now();
    const closed = { id: 'c', type: 'pty', _openTurnAgeMs: undefined };
    assert.strictEqual(part._openTurnAgeMs(closed, now), null);
    const open = { id: 'o', type: 'pty', _openTurnAgeMs: 90_000 };
    assert.strictEqual(part._openTurnAgeMs(open, now), 90_000);
    // A Memda tab has no ledger: `_sessionHasOpenTurn` is its abortController, whose start is unknown.
    const memda = { id: 'w', type: 'memda', abortController: {}, _openTurnAgeMs: 1000 };
    assert.strictEqual(part._openTurnAgeMs(memda, now), null);
  });

  // `apiInstanceUpdateGate` now serves the
  // additive `restart_gate` block, so it awaits `readRestartGate()` before it writes its response
  // (the gate's own verdict comes from async seams; only a COLD cache awaits the evaluation). The
  // door's `ok`/`gate`/`reason` and the status code are unchanged -- only the WRITE is now a
  // microtask later, so every caller in this file awaits the handler.
  it('the hold flag off restores today\'s snapshot; ?force=true is unchanged', async () => {
    S.sessions.set('wired-lane', hostedSession('wired-lane', 2 * 60_000));
    const off = withHoldFlag('0', () => part._restartGuardSnapshot(Date.now()));
    assert.strictEqual(off.blockingCount, 0, 'CTM_RESTART_OPEN_TURN_HOLD=0 is today\'s guard exactly');

    const on = withHoldFlag(undefined, () => part._restartGuardSnapshot(Date.now()));
    assert.strictEqual(on.blockingCount, 1);
    const gate = makeRes();
    await part.apiInstanceUpdateGate({}, gate);
    assert.strictEqual(gate.statusCode, 409);
    assert.strictEqual(jsonOf(gate).blocking_sessions[0].reason, 'open_turn');

    // Non-force is blocked by it; ?force=true takes the accepted branch, exactly as for any blocker.
    const blocked = makeRes();
    await part.apiRestartCtm({ url: '/api/restart/ctm' }, blocked);
    assert.strictEqual(blocked.statusCode, 409);
    // The 409 error names the blocker and WHY it would really break.
    assert.match(
      jsonOf(blocked).error,
      /^Blocked: 1 session would really be interrupted \([^)]*\): Live agent turn — turn in progress; its host may not survive the restart \(same_cgroup\)\./,
    );
    const forced = makeRes();
    await part.apiRestartCtm({ url: '/api/restart/ctm?force=true' }, forced);
    assert.strictEqual(forced.statusCode, 200);
    assert.strictEqual(jsonOf(forced).ok, true);
    S.sessions.clear();
  });

  // The verdict the part hands the restart ledger on EACH apiRestartCtm attempt carries the
  // open turns that attempt cuts, so one ledger row per restart answers "was 10 minutes right?".
  it('the verdict handed to the restart ledger carries openTurnsCut, non-force and forced', async () => {
    S.sessions.set('wired-young', hostedSession('wired-young', 2 * 60_000));
    S.sessions.set('wired-old', hostedSession('wired-old', 11 * 60_000));

    const blocked = makeRes();
    await part.apiRestartCtm({ url: '/api/restart/ctm' }, blocked);
    assert.strictEqual(blocked.statusCode, 409, 'the young turn still blocks a non-force restart');
    assert.strictEqual(S._lastRestartAttempt.force, false, 'the ledger row carries the attempt, force included');
    assert.deepStrictEqual(S._lastRestartAttempt.guard.openTurnsCut, [
      { sessionId: 'wired-old', openTurnAgeMs: 11 * 60_000, hosted: true, proven: false, why: 'same_cgroup' },
    ], 'only the turn the hold did not save is recorded as cut');

    const forced = makeRes();
    await part.apiRestartCtm({ url: '/api/restart/ctm?force=true' }, forced);
    assert.strictEqual(forced.statusCode, 200);
    assert.strictEqual(S._lastRestartAttempt.force, true);
    assert.deepStrictEqual(
      S._lastRestartAttempt.guard.openTurnsCut.map((row) => row.sessionId),
      ['wired-young', 'wired-old'],
      'a forced attempt records every open turn it cuts',
    );
    S.sessions.clear();
  });

  // `?open_turn_hold=0` is a caller that has already waited the hold out. Both handlers
  // read it the way they read `force`, and the gate answers the waiver's own precondition as a field so no
  // caller has to re-derive it.
  it('open_turn_hold=0 waives an open-turn-ONLY block on the gate and on the restart', async () => {
    S.sessions.set('wired-lane', hostedSession('wired-lane', 2 * 60_000));

    const gate = makeRes();
    await part.apiInstanceUpdateGate({ url: '/api/instance/update-gate' }, gate);
    assert.strictEqual(gate.statusCode, 409);
    assert.strictEqual(jsonOf(gate).open_turn_only, true, 'the block is open turns alone, and it says so');

    const waivedGate = makeRes();
    await part.apiInstanceUpdateGate({ url: '/api/instance/update-gate?open_turn_hold=0' }, waivedGate);
    assert.strictEqual(waivedGate.statusCode, 200);
    assert.strictEqual(jsonOf(waivedGate).ok, true);

    const waivedRestart = makeRes();
    await part.apiRestartCtm({ url: '/api/restart/ctm?open_turn_hold=0' }, waivedRestart);
    assert.strictEqual(waivedRestart.statusCode, 200, 'a waived attempt is not a blocked attempt');
    assert.strictEqual(S._lastRestartAttempt.guard.blockingCount, 0);
    assert.deepStrictEqual(S._lastRestartAttempt.guard.openTurnsCut, [
      { sessionId: 'wired-lane', openTurnAgeMs: 2 * 60_000, hosted: true, proven: false, why: 'same_cgroup' },
    ], 'the ledger records the turn this waived attempt cut');

    // Anything but the literal 0 is no waiver: the plain hold is what an ordinary caller gets.
    const notWaived = makeRes();
    await part.apiInstanceUpdateGate({ url: '/api/instance/update-gate?open_turn_hold=1' }, notWaived);
    assert.strictEqual(notWaived.statusCode, 409);
    assert.strictEqual(jsonOf(notWaived).open_turn_only, true);
    S.sessions.clear();
  });

  it('a waived attempt still blocks on every other reason, and open_turn_only says so', async () => {
    S.sessions.set('wired-young', hostedSession('wired-young', 2 * 60_000));
    // A non-hosted running session (its own turn is old): blocked by the status rule, never waivable.
    S.sessions.set('wired-plain', { id: 'wired-plain', label: 'Non-hosted turn', standupStatus: 'running', _openTurnAgeMs: 30 * 60_000 });

    const gate = makeRes();
    await part.apiInstanceUpdateGate({ url: '/api/instance/update-gate' }, gate);
    assert.strictEqual(gate.statusCode, 409);
    assert.strictEqual(jsonOf(gate).open_turn_only, false, 'the caller can see this is NOT open turns alone');

    const waived = makeRes();
    await part.apiInstanceUpdateGate({ url: '/api/instance/update-gate?open_turn_hold=0' }, waived);
    assert.strictEqual(waived.statusCode, 409, 'the waiver cuts open turns and nothing else');
    assert.strictEqual(jsonOf(waived).active_sessions, 1, 'only the open-turn blocker was waived away');
    assert.strictEqual(jsonOf(waived).blocking_sessions[0].id, 'wired-plain');
    assert.strictEqual(jsonOf(waived).open_turn_only, false);

    const restart = makeRes();
    await part.apiRestartCtm({ url: '/api/restart/ctm?open_turn_hold=0' }, restart);
    assert.strictEqual(restart.statusCode, 409);
    // The 409 error names the non-hosted blocker and its why_text.
    assert.match(
      jsonOf(restart).error,
      /^Blocked: 1 session would really be interrupted \([^)]*\): Non-hosted turn — running outside a session host; a restart stops it\./,
    );
    // The waived young turn is the one this attempt treats as cut; the old turn is recorded as before.
    assert.deepStrictEqual(
      S._lastRestartAttempt.guard.openTurnsCut.map((row) => row.sessionId),
      ['wired-young', 'wired-plain'],
    );

    // force=true is still the wider door, and both waive and force may arrive together.
    const forced = makeRes();
    await part.apiRestartCtm({ url: '/api/restart/ctm?force=true&open_turn_hold=0' }, forced);
    assert.strictEqual(forced.statusCode, 200);
    S.sessions.clear();
  });

  // The `server-restarting` notice is the in-band half of "this is a planned
  // restart"; the close code is the half that survives a page that never rendered the notice. The
  // teardown already sends it: right after the notice, `apiRestartCtm` hands the shutdown helper
  // `code: 1012` ("service restart" RFC 6455) with `preCloseDelayMs: 50` so the notice
  // flushes first. This test pins that existing wiring -- it does not add a second close.
  it('a restart notifies every client, then closes them with 1012 after the notice flushes', async () => {
    const wsOutbound = require('../server/parts/01-ws-outbound');
    const originalSend = wsOutbound._wsSend;
    const originalClose = S.closeWebSocketClients;
    const events = [];
    const clients = [{ id: 'client-a' }, { id: 'client-b' }];
    S.wss.clients = new Set(clients);
    S.closeWebSocketClients = async (wss, options) => {
      events.push({ kind: 'close-all', wss, options });
      return { closed: clients.length, terminated: 0, total: clients.length };
    };
    wsOutbound._wsSend = (target, payload) => { events.push({ kind: 'notice', id: target.id, payload }); };
    try {
      const res = makeRes();
      await part.apiRestartCtm({ url: '/api/restart/ctm?force=true' }, res);
      assert.strictEqual(res.statusCode, 200);
    } finally {
      wsOutbound._wsSend = originalSend;
      S.closeWebSocketClients = originalClose;
      S.wss.clients = new Set();
    }
    assert.deepStrictEqual(events.map((e) => `${e.id || 'all'}:${e.kind}`), [
      'client-a:notice', 'client-b:notice', 'all:close-all',
    ], 'every client hears the notice before the teardown closes the sockets');
    assert.strictEqual(JSON.parse(events[0].payload).type, 'server-restarting');
    const close = events[2].options;
    assert.strictEqual(close.code, 1012, '1012 is the registered "service restart" close code');
    assert.strictEqual(close.reason, 'CTM restart');
    assert.strictEqual(close.preCloseDelayMs, 50, 'the notice gets 50 ms to flush before the sockets close');
    assert.ok(Number(close.graceMs) > 0, 'the close itself is graced, not abrupt');
  });
});

// The self-restart watchdog
// ledgers itself through the SAME door the HTTP path uses — but with no `req` and no `reqUrl`, since
// it never makes an HTTP request to itself. The row lands with method 'self-watchdog'
// and requester source 'self-watchdog', and readRestartLedgerEntries returns it.
describe('an in-process self-watchdog restart ledgers itself with no req/reqUrl', () => {
  let dir;
  let filePath;
  let priorPath;

  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-restart-self-watchdog-'));
    filePath = path.join(dir, 'restart-ledger.jsonl');
    priorPath = process.env.CTM_RESTART_LEDGER_PATH;
    process.env.CTM_RESTART_LEDGER_PATH = filePath;
  });

  after(() => {
    if (priorPath === undefined) delete process.env.CTM_RESTART_LEDGER_PATH;
    else process.env.CTM_RESTART_LEDGER_PATH = priorPath;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('writes method/requester as given and does not throw on the missing request', () => {
    const receipt = restartLedger.ledgerRestartAttempt({
      // No `req`, no `reqUrl` — exactly how the watchdog calls it.
      method: 'self-watchdog',
      requester: { source: 'self-watchdog', pid: process.pid },
      request: { verdict: 'restart', evidenceId: 'ev-1' },
      reason: 'self-restart:fd_exhausted',
      guard: { blockingCount: 0, blockers: [] },
      force: false,
      build: 'test-build',
    });
    assert.ok(receipt.restartId, 'the attempt returns a restartId');

    const rows = restartLedger.readRestartLedgerEntries({ filePath }).filter((row) => row.stage === 'requested');
    assert.strictEqual(rows.length, 1, 'exactly one requested row was written');
    assert.strictEqual(rows[0].method, 'self-watchdog',
      "VALID_METHODS must accept 'self-watchdog' (an unknown method is coerced to 'api')");
    assert.strictEqual(rows[0].requester.source, 'self-watchdog');
    assert.strictEqual(rows[0].requester.pid, process.pid);
    assert.strictEqual(rows[0].reason, 'self-restart:fd_exhausted');
    assert.strictEqual(rows[0].restartId, receipt.restartId);
  });
});

// restartSupervisorOf is pure — it reads ONLY the passed `env`/`platform`, so all four
// outcomes are unit-testable without touching the real process environment (with no supervisor
// the watchdog stays detect-only).
describe('restartSupervisorOf names the supervisor, or null when there is none', () => {
  it('the dev-loop declaration wins over launchd and systemd', () => {
    assert.strictEqual(
      restartSupervisorOf({ env: { CTM_RESTART_SUPERVISOR: 'dev-loop', CTM_MANAGED_BY_LAUNCHD: '1', INVOCATION_ID: 'x' }, platform: 'linux' }),
      'dev-loop',
    );
  });

  it("reads CTM_MANAGED_BY_LAUNCHD === '1' as launchd", () => {
    assert.strictEqual(restartSupervisorOf({ env: { CTM_MANAGED_BY_LAUNCHD: '1' }, platform: 'darwin' }), 'launchd');
  });

  it('reads linux + INVOCATION_ID as systemd', () => {
    assert.strictEqual(restartSupervisorOf({ env: { INVOCATION_ID: 'abc123' }, platform: 'linux' }), 'systemd');
  });

  it('does not mistake a darwin INVOCATION_ID for systemd', () => {
    assert.strictEqual(restartSupervisorOf({ env: { INVOCATION_ID: 'abc123' }, platform: 'darwin' }), null);
  });

  it('only the literal dev-loop counts, and an empty environment answers null', () => {
    assert.strictEqual(restartSupervisorOf({ env: { CTM_RESTART_SUPERVISOR: 'systemd' }, platform: 'darwin' }), null);
    assert.strictEqual(restartSupervisorOf({ env: {}, platform: 'linux' }), null);
  });
});

// The ONE guarded restart names
// its exit reason — 'self-restart' for the self-restart watchdog, 'api-restart' for the HTTP path
// (server/parts/52-restart-guard.js: `const exitReason = method === 'self-watchdog' ? …`). Booting
// server.js here is impossible (real ports, real workers), so the part is loaded with its
// collaborators replaced by stubs through `require.cache` — the same sliced harness the snapshot-wiring block
// above uses — and the exit is OBSERVED exactly where the part calls it:
// `12-golive-preflight._exitForLaunchdRestart(reason, …)`. `_withTeardownDeadline` runs the teardown
// inline (rather than parking it forever as the snapshot-wiring block does), so the exit really happens.
describe('exit reason: the watchdog exits self-restart, the HTTP path api-restart', () => {
  const { waitFor } = require('../../../tools/wait-for.js');
  const EXIT_STATE_PATH = require.resolve('../server/state.js');
  const EXIT_PART_PATH = require.resolve('../server/parts/52-restart-guard.js');
  // Every module the part requires EXCEPT state.js, in the order the part requires them. Spelled out as
  // literal specifiers (not `[].map((rel) => require.resolve(rel))`) so the impact graph and the
  // dynamic-require ratchet can follow them, exactly as the snapshot-wiring block above does.
  const DEP_PATHS = [
    require.resolve('../server/parts/01-ws-outbound'),
    require.resolve('../server/parts/03-complete-restore'),
    require.resolve('../server/parts/10-checkpoint-wal'),
    require.resolve('../server/parts/12-golive-preflight'),
    require.resolve('../server/parts/14-record-runtime'),
    require.resolve('../server/parts/16-recent-session'),
    require.resolve('../server/parts/17-schedule-recent'),
    require.resolve('../server/parts/19-mark-server'),
    require.resolve('../server/parts/41-read-stored'),
    require.resolve('../server/parts/47-refresh-session'),
    require.resolve('../server/parts/59-api-diagnostics-2'),
  ];

  const exits = [];
  let part;
  let saved;

  before(() => {
    saved = new Map([EXIT_STATE_PATH, ...DEP_PATHS].map((p) => [p, require.cache[p]]));
    const put = (p, exports_) => {
      require.cache[p] = { id: p, filename: p, loaded: true, exports: exports_ };
    };

    // The `S` the part reads at CALL time: just enough for the accepted path with no sessions.
    const S = {
      sessions: new Map(),
      _worktreeCreateJobs: new Map(),
      activeCreateIntent: () => null,
      summarizeRestartGuard,
      _computeRestartPreflight: () => ({ willAdopt: [], willHandoff: [], willRevive: [] }),
      sessionHostManager: null,
      hostSurvivalEvidence: () => ({ proven: false, why: 'not_hosted', basis: 'none', hostPid: null }),
      _restoreInProgress: false,
      _restartLedger: {
        guardApiRestart: () => false,
        requesterFromRequest: () => ({ source: 'test', pid: process.pid }),
        ledgerRestartAttempt: () => ({ restartId: 'restart-self-exit' }),
        recordRestartQuiesced: () => {},
      },
      _bootBuildSha: 'test-build',
      _restartProfile: {
        reset() {}, measure: (_label, fn) => fn(), measureAsync: async (_label, fn) => fn(),
        current: () => null, summary: () => '',
      },
      wss: { clients: new Set() },
      errorSink: { report: () => {} },
      runtimeGoalContinuationDispatcher: { close() {} },
      runtimeInteractionExpiryTimer: null,
      _ctmScheduler: null,
      _sessionCapture: null,
      _sessionStream: null,
      _jsonlWatcher: null,
      serverConfig: {},
      quiesceRecentlyIdleAnalysisScheduler: () => ({ timedOut: false }),
      _recentlyIdleAnalysisScheduler: null,
      sdNotify: { stopping() {} },
      usageLedgerRuntime: { currentUsageLedger: () => null },
      headlessWorker: { terminate: async () => {} },
      managedBrowserBroker: { close: async () => {} },
      runtimeGoalStore: { close: async () => {} },
      _dbCloseOutcome: () => 'clean',
      _createTeardownExpiry: () => () => {},
      // The seam: run the teardown (the snapshot-wiring stub parks it forever, which would never reach the exit).
      _withTeardownDeadline: (fn) => fn(),
    };
    put(EXIT_STATE_PATH, S);
    put(DEP_PATHS[0], { _wsSend: () => {}, _flushSessionDiagnosticsForExit: async () => {} });
    put(DEP_PATHS[1], { _isServerWaitingForInput: () => false });
    put(DEP_PATHS[2], { _closeMediaStore: async () => {}, _closeDbForProcessExit: async () => ({ checkpoint: null }) });
    // The observation point: capture the reason the part hands the exit door.
    put(DEP_PATHS[3], { _exitForLaunchdRestart: async (reason) => { exits.push(reason); } });
    put(DEP_PATHS[4], {});
    put(DEP_PATHS[5], {});
    put(DEP_PATHS[6], {});
    put(DEP_PATHS[7], {
      _sessionHasOpenTurn: () => false,
      _standupLiveStatusForSession: () => 'idle',
      _restartGuardBlocksWaitingForInput: () => false,
      _standupWaitingReason: () => null,
    });
    put(DEP_PATHS[8], {});
    put(DEP_PATHS[9], { _quiesceSessionsForProcessExit: async () => {}, _sessionIsHosted: () => false });
    put(DEP_PATHS[10], { _closeWebSocketClientsForRestart: () => ({}), _stopAcceptingHttpRequests: () => ({}) });

    delete require.cache[EXIT_PART_PATH];
    part = require('../server/parts/52-restart-guard.js');
  });

  after(() => {
    delete require.cache[EXIT_PART_PATH];
    for (const [p, entry] of saved) {
      if (entry === undefined) delete require.cache[p];
      else require.cache[p] = entry;
    }
  });

  it('a self-watchdog restart exits self-restart', async () => {
    exits.length = 0;
    const out = part.restartCtmInProcess({
      method: 'self-watchdog',
      reason: 'self-restart:fd_exhausted',
      requester: { source: 'self-watchdog', pid: process.pid },
      request: { verdict: { cause: 'fd_exhausted' }, evidenceId: 'ev-1' },
    });
    assert.strictEqual(out.accepted, true, 'the guard was clear, so the restart is accepted');
    // Wait on the condition with waitFor's own tier hang guard: an explicit shorter deadline would
    // turn a slow host into a verdict instead of letting the guard name a hang.
    await waitFor(() => exits.length >= 1, { label: 'self-watchdog exit' });
    assert.deepStrictEqual(exits, ['self-restart'], 'the watchdog names its own respawn self-restart');
  });

  it('an API restart exits api-restart', async () => {
    exits.length = 0;
    const res = {
      statusCode: null,
      writeHead(code) { this.statusCode = code; },
      end() {},
    };
    await part.apiRestartCtm({ url: '/api/restart/ctm?force=true' }, res);
    assert.strictEqual(res.statusCode, 200, 'the HTTP door answered 200 before the deferred teardown');
    await waitFor(() => exits.length >= 1, { label: 'api exit' });
    assert.deepStrictEqual(exits, ['api-restart'], 'the HTTP path keeps api-restart');
  });
});

// ── A CTM restart must never SIGKILL an in-flight daily backup ─────────────────────────
// The online backup holds a native `VACUUM INTO` on a worker thread that `worker.terminate()` cannot
// interrupt, so the restart teardown's `process.exit(42)` blocks on the joined thread; the watchdog
// then SIGKILLs CTM and the core member is left half-written. The standard restart command
// passes `?force=true`, so the block must NOT be waivable by `force` — only by an explicit
// `?abandon_backup=true`. The cases below pin restartCtmInProcess's 409 (no teardown) with and without
// force, the waive, today's behaviour with no runner, and the gate's reason + retry_after_s. Same
// sliced harness as the blocks above.
describe('restart guard refuses a restart while the daily backup is in flight', () => {
  let backupInfo = null;

  const S = {
    sessions: new Map(),
    _worktreeCreateJobs: new Map(),
    activeCreateIntent: () => null,
    summarizeRestartGuard,
    _computeRestartPreflight: () => ({ willAdopt: [], willHandoff: [], willRevive: [] }),
    sessionHostManager: null,
    hostSurvivalEvidence: () => ({ proven: false, why: 'same_cgroup', basis: 'cgroup', hostPid: null }),
    HostedPtyAdapter: class HostedPtyAdapter {},
    idleNotifyState: new Map(),
    autoApprovalBuffers: new Map(),
    LEDGER_WAITING_INPUT_GRACE_MS: 30_000,
    RESTORE_INTERRUPTION_STALE_MS: 30 * 60_000,
    _restoreInProgress: false,
    _statusLedgerVerdict: (session, now) => ({
      status: session._verdictStatus || 'running',
      turn: Number.isFinite(session._openTurnAgeMs) ? { open: true, startedAt: now - session._openTurnAgeMs } : null,
    }),
    _ledgerLiveStatus: (_session, verdict) => ({ status: (verdict && verdict.status) || 'idle', reason: '' }),
    // The runner the part reads. `runOnlineDbBackup` is what server/init/05.js publishes
    // (S.runOnlineDbBackup = S.createOnlineBackupRunner(...)); `backupInfo` is the test's snapshot.
    runOnlineDbBackup: { inFlightInfo: () => backupInfo },
    _restartLedger: {
      guardApiRestart: () => false,
      requesterFromRequest: (req, extra) => ({ source: 'test', clientId: extra.clientId, sessionId: extra.sessionId }),
      ledgerRestartAttempt: (input) => { S._lastRestartAttempt = input; return { restartId: 'restart-test-backup' }; },
    },
    _bootBuildSha: 'test-build-sha',
    _isShuttingDown: false,
    _restartProfile: { reset() {}, measure: (label, fn) => fn(), measureAsync: async (label, fn) => fn(), current: () => null, summary: () => '' },
    wss: { clients: new Set() },
    // The accepted path closes WS clients and stops the HTTP listeners (parts/59-api-diagnostics-2.js).
    closeWebSocketClients: async () => ({}),
    stopAcceptingHttpRequests: async () => ([]),
    runtimeGoalContinuationDispatcher: { close() {} },
    serverConfig: {},
    quiesceRecentlyIdleAnalysisScheduler: () => ({ timedOut: false }),
    sdNotify: { stopping() {} },
    _createTeardownExpiry: () => () => {},
    // The accepted path schedules its teardown 300 ms later; the deadline helper is where the teardown
    // STOPS, so no step runs, nothing exits and no port is touched.
    _withTeardownDeadline: () => new Promise(() => {}),
  };
  require.cache[STATE_PATH] = { id: STATE_PATH, filename: STATE_PATH, loaded: true, exports: S };
  // The part may already be cached by an earlier block's harness: drop it so THIS stub is the one it
  // resolves `./state` to (each earlier block keeps its own already-captured instance).
  delete require.cache[require.resolve('../server/parts/52-restart-guard.js')];
  const part = require('../server/parts/52-restart-guard.js');

  const makeRes = () => ({
    statusCode: null,
    body: '',
    writeHead(code) { this.statusCode = code; },
    end(chunk) { this.body = chunk === undefined ? '' : String(chunk); },
  });
  const jsonOf = (res) => JSON.parse(res.body || '{}');
  // The gate's own JSON body's `backup` key, or undefined when it is absent (proves no field leaks).
  const backupBody = (res) => jsonOf(res).backup;
  // The runner stub the part reads: server/init/05.js publishes `S.runOnlineDbBackup` and the test's
  // `backupInfo` stands in for its `inFlightInfo()` snapshot.
  const runner = () => ({ inFlightInfo: () => backupInfo });
  // `deadlineAt` in the future so retry_after_s lands in [60, 3600].
  const startedAt = Date.now() - 5 * 60 * 1000;
  const inFlight = (overrides = {}) => ({ startedAt, label: 'daily', budgetMs: 15 * 60 * 1000, deadlineAt: startedAt + 15 * 60 * 1000, ...overrides });

  beforeEach(() => {
    S.sessions.clear();
    S._isShuttingDown = false;
    S._lastRestartAttempt = null;
    S.runOnlineDbBackup = runner();
    backupInfo = null;
  });

  it('force=false is refused 409 backup_in_progress and schedules no teardown', async () => {
    backupInfo = inFlight();
    const res = makeRes();
    await part.apiRestartCtm({ url: '/api/restart/ctm' }, res);
    assert.strictEqual(res.statusCode, 409);
    const body = jsonOf(res);
    assert.strictEqual(body.ok, false);
    assert.strictEqual(body.error, 'backup_in_progress');
    assert.match(body.message, /^Blocked: the daily database backup is running \(started .+Z, budget ends .+Z\)\./);
    assert.strictEqual(body.backup.label, 'daily');
    assert.strictEqual(body.backup.started_at, new Date(startedAt).toISOString());
    assert.strictEqual(body.backup.deadline_at, new Date(startedAt + 15 * 60 * 1000).toISOString());
    assert.ok(body.retry_after_s >= 60 && body.retry_after_s <= 3600, `retry_after_s in range, got ${body.retry_after_s}`);
    assert.strictEqual(body.restart_id, 'restart-test-backup');
    // No teardown: the accepted path sets this synchronously; the refusal must not.
    assert.strictEqual(S._isShuttingDown, false, 'a refused restart must not begin teardown');
    // The refused attempt is still ledgered, exactly like the session-block refusal.
    assert.ok(S._lastRestartAttempt, 'the refused attempt is written to the restart ledger');
  });

  it('force=true does NOT waive the backup block — still 409 backup_in_progress', async () => {
    backupInfo = inFlight();
    const res = makeRes();
    await part.apiRestartCtm({ url: '/api/restart/ctm?force=true' }, res);
    assert.strictEqual(res.statusCode, 409, 'the standard restart command must not be able to SIGKILL a backup');
    assert.strictEqual(jsonOf(res).error, 'backup_in_progress');
    assert.strictEqual(jsonOf(res).backup.label, 'daily');
    assert.strictEqual(S._isShuttingDown, false);
  });

  it('a non-true abandon_backup value does not waive either', async () => {
    backupInfo = inFlight();
    const res = makeRes();
    await part.apiRestartCtm({ url: '/api/restart/ctm?abandon_backup=1' }, res);
    assert.strictEqual(res.statusCode, 409);
    assert.strictEqual(jsonOf(res).error, 'backup_in_progress');
  });

  it('abandonBackup=true waives the block and reaches the normal verdict', async () => {
    backupInfo = inFlight();
    const res = makeRes();
    await part.apiRestartCtm({ url: '/api/restart/ctm?abandon_backup=true' }, res);
    assert.strictEqual(res.statusCode, 200, 'the deliberate override reaches the accepted branch');
    assert.strictEqual(jsonOf(res).ok, true);
    assert.strictEqual(S._isShuttingDown, true, 'the restart teardown is scheduled');

    // The in-process primitive the watchdog and script callers use, the same way.
    S._isShuttingDown = false;
    const out = part.restartCtmInProcess({ reason: 'test', method: 'api', abandonBackup: true });
    assert.strictEqual(out.accepted, true);
    assert.strictEqual(S._isShuttingDown, true);
  });

  it('abandonBackup=true still obeys a session block (it waives the backup only)', async () => {
    backupInfo = inFlight();
    S.sessions.set('plain', { id: 'plain', label: 'Non-hosted turn', standupStatus: 'running', _openTurnAgeMs: 30 * 60_000 });
    const out = part.restartCtmInProcess({ reason: 'test', method: 'api', abandonBackup: true });
    assert.strictEqual(out.accepted, false);
    assert.strictEqual(out.status, 409);
    assert.match(out.body.error, /^Blocked: 1 session would really be interrupted/);
    assert.strictEqual(S._isShuttingDown, false);
  });

  it('with no backup runner, both doors are today\'s behaviour (see the hold-flag-off case above)', async () => {
    backupInfo = null;
    S.runOnlineDbBackup = undefined;
    const idle = makeRes();
    await part.apiRestartCtm({ url: '/api/restart/ctm' }, idle);
    assert.strictEqual(idle.statusCode, 200);

    // A blocking session is still the ordinary session 409, not a backup refusal.
    S.runOnlineDbBackup = { inFlightInfo: () => null };
    S._isShuttingDown = false;
    S.sessions.set('plain', { id: 'plain', label: 'Non-hosted turn', standupStatus: 'running', _openTurnAgeMs: 30 * 60_000 });
    const blocked = makeRes();
    await part.apiRestartCtm({ url: '/api/restart/ctm' }, blocked);
    assert.strictEqual(blocked.statusCode, 409);
    assert.match(jsonOf(blocked).error, /^Blocked: 1 session would really be interrupted/);
    assert.strictEqual(backupBody(blocked), undefined, 'no backup field on a session refusal');
  });

  it('apiInstanceUpdateGate reports reason backup_in_progress with retry_after_s', async () => {
    backupInfo = inFlight();
    const res = makeRes();
    await part.apiInstanceUpdateGate({ url: '/api/instance/update-gate' }, res);
    assert.strictEqual(res.statusCode, 409);
    const body = jsonOf(res);
    assert.strictEqual(body.ok, false);
    assert.strictEqual(body.gate, 'blocked');
    assert.strictEqual(body.reason, 'backup_in_progress');
    assert.strictEqual(body.backup.label, 'daily');
    assert.strictEqual(body.backup.started_at, new Date(startedAt).toISOString());
    assert.strictEqual(body.backup.deadline_at, new Date(startedAt + 15 * 60 * 1000).toISOString());
    assert.ok(body.retry_after_s >= 60 && body.retry_after_s <= 3600);
    // Every existing field is kept.
    assert.strictEqual(body.active_sessions, 0);
    assert.strictEqual(body.pending_creates, 0);
    assert.strictEqual(body.restore_in_progress, false);
    assert.deepStrictEqual(body.restorable_sessions, 0);
    assert.deepStrictEqual(body.blocking_sessions, []);
    assert.ok(Array.isArray(body.required_for));
    assert.strictEqual(body.open_turn_only, false);

    // No backup: the gate is clear and carries no backup field (unchanged shape).
    backupInfo = null;
    const clear = makeRes();
    await part.apiInstanceUpdateGate({ url: '/api/instance/update-gate' }, clear);
    assert.strictEqual(clear.statusCode, 200);
    assert.strictEqual(jsonOf(clear).reason, 'no_blocking_sessions');
    assert.strictEqual(backupBody(clear), undefined);

    // ?open_turn_hold=0 does not waive the backup block — nothing but abandon_backup does.
    backupInfo = inFlight();
    const waived = makeRes();
    await part.apiInstanceUpdateGate({ url: '/api/instance/update-gate?open_turn_hold=0' }, waived);
    assert.strictEqual(waived.statusCode, 409);
    assert.strictEqual(jsonOf(waived).reason, 'backup_in_progress');
  });

  // The bounded-wait cases live in tests/online-backup-in-flight-info.test.js
  // so this file stays under the 1500-line file-size cap; that file is the runner-side companion and
  // hosts them with its own require.cache stub harness.
});
