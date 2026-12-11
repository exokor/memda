'use strict';

// The rule evaluator's boundaries. Every case is a
// pure fixture — `evaluateCell` reads no clock and no database, so `now` is an argument.

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  DAY_MS,
  REASONS,
  evaluateCell,
} = require('../lib/helper-rules/evaluate');

const WATCH_CELL = 'wait-watch|default|route-a';
const EXPLORE_CELL = 'explore|default|claude';

function watchCell(state, extra = {}) {
  return { cell_key: WATCH_CELL, kind: 'wait-watch', state, user_veto: 0, state_changed_at: null, ...extra };
}

function exploreCell(state, extra = {}) {
  return { cell_key: EXPLORE_CELL, kind: 'explore', state, user_veto: 0, state_changed_at: null, ...extra };
}

/** A wait-watch window: `useful` useful wakes then `empty` empty ones, newest first. */
function watchWindow(useful, empty, extra = {}) {
  const rows = [];
  for (let i = 0; i < useful; i += 1) rows.push({ label: 'useful', decision: 'WAKE_LEAD', ...extra });
  for (let i = 0; i < empty; i += 1) rows.push({ label: 'empty', decision: 'WAKE_LEAD', ...extra });
  return rows;
}

function silentWindow(silentUseful, silentEmpty) {
  const rows = [];
  for (let i = 0; i < silentUseful; i += 1) rows.push({ label: 'silent_useful', decision: 'KEEP_WAITING' });
  for (let i = 0; i < silentEmpty; i += 1) rows.push({ label: 'silent_empty', decision: 'KEEP_WAITING' });
  return rows;
}

function closedWindow(handoff, fallback, extra = {}) {
  const rows = [];
  for (let i = 0; i < handoff; i += 1) rows.push({ decision: 'handoff', ...extra });
  for (let i = 0; i < fallback; i += 1) rows.push({ decision: 'fallback', ...extra });
  return rows;
}

test('nine labelled wakes never change the cell (below MIN_LABELLED)', () => {
  const verdict = evaluateCell(watchCell('on'), watchWindow(1, 8), { now: 0 });
  assert.equal(verdict.state, 'on');
  assert.equal(verdict.reason, null);
  assert.equal(verdict.metrics.labelled, 9);
  assert.equal(verdict.metrics.collecting, true);
});

test('ten labelled wakes at precision 0.45 turn the cell off; 0.5 does not', () => {
  // 9 useful / 11 empty = 0.45 over the 20-row window.
  const off = evaluateCell(watchCell('on'), watchWindow(9, 11), { now: 0 });
  assert.equal(off.state, 'off');
  assert.equal(off.reason, REASONS.WATCH_PRECISION_BELOW);
  assert.equal(off.metrics.precision, 9 / 20);
  assert.equal(off.metrics.labelled, 20);
  assert.equal(off.metrics.collecting, false);

  // Exactly at WATCH_OFF_BELOW is not below it.
  const stays = evaluateCell(watchCell('on'), watchWindow(10, 10), { now: 0 });
  assert.equal(stays.state, 'on');
  assert.equal(stays.reason, null);
});

test('an off wait-watch cell probes once its off state is 7 days old, and never before', () => {
  const now = Date.parse('2026-10-21T12:00:00Z');
  const aged = evaluateCell(watchCell('off', { state_changed_at: new Date(now - 7 * DAY_MS).toISOString() }), [], { now });
  assert.equal(aged.state, 'probe');
  assert.equal(aged.reason, REASONS.EXPLORE_PROBE_AFTER);
  assert.equal(aged.reason, 'probe_after_7_days');

  // 6.9 days is not 7 days.
  const early = evaluateCell(watchCell('off', { state_changed_at: new Date(now - 6.9 * DAY_MS).toISOString() }), [], { now });
  assert.equal(early.state, 'off');
  assert.equal(early.reason, null);

  // A vetoed route never probes, however long it has been off.
  const vetoed = evaluateCell(
    watchCell('off', { user_veto: 1, state_changed_at: new Date(now - 30 * DAY_MS).toISOString() }), [], { now },
  );
  assert.equal(vetoed.state, 'off');
  assert.equal(vetoed.reason, null);

  // No state_changed_at reads as zero elapsed days, exactly as explore does.
  assert.equal(evaluateCell(watchCell('off'), [], { now }).state, 'off');
});

test('a wait-watch probe is decided by the first 10 labelled rows of its own regime', () => {
  const now = Date.parse('2026-10-21T12:00:00Z');
  const changed = new Date(now - 8 * DAY_MS).toISOString();
  const after = new Date(now - 2 * DAY_MS).toISOString();
  const probe = watchCell('probe', { state_changed_at: changed });

  // Nine labelled rows since the probe started: still running.
  const nine = evaluateCell(probe, watchWindow(6, 3, { created_at: after }), { now });
  assert.equal(nine.state, 'probe');
  assert.equal(nine.reason, null);
  assert.equal(nine.metrics.probed, 9);

  // A `late` row and a row from before the probe started are neither the probe's window nor a
  // labelled row.
  const stale = evaluateCell(probe, [
    ...watchWindow(9, 0, { created_at: after }),
    { label: 'late', decision: 'KEEP_WAITING', created_at: after },
    ...watchWindow(0, 1, { created_at: new Date(now - 30 * DAY_MS).toISOString() }),
  ], { now });
  assert.equal(stale.state, 'probe');
  assert.equal(stale.metrics.probed, 9);

  // Ten labelled rows: 0.7 passes, 0.6 fails.
  const passing = evaluateCell(probe, watchWindow(7, 3, { created_at: after }), { now });
  assert.equal(passing.state, 'on');
  assert.equal(passing.reason, REASONS.EXPLORE_PROBE_PASSED);
  assert.deepEqual(passing.metrics.probed, 10);

  const failing = evaluateCell(probe, watchWindow(6, 4, { created_at: after }), { now });
  assert.equal(failing.state, 'off');
  assert.equal(failing.reason, REASONS.EXPLORE_PROBE_FAILED);
});

test('an on cell reads only its current regime, so the rows it probed over cannot demote it', () => {
  const now = Date.parse('2026-10-21T12:00:00Z');
  const changed = new Date(now - 1 * DAY_MS).toISOString();
  const before = new Date(now - 8 * DAY_MS).toISOString();
  const after = new Date(now).toISOString();

  // The live cell the row after a 7/10 probe pass: 10 regime rows (7 useful) above 10 old empties.
  const rows = [...watchWindow(7, 3, { created_at: after }), ...watchWindow(0, 10, { created_at: before })];
  const stays = evaluateCell(watchCell('on', { state_changed_at: changed }), rows, { now });
  assert.equal(stays.state, 'on');
  assert.equal(stays.reason, null);
  assert.equal(stays.metrics.labelled, 10);
  assert.equal(stays.metrics.precision, 0.7);

  // The same rows with the old empties dated AFTER the transition are part of the regime: 7/20 < 0.5.
  const demoted = evaluateCell(watchCell('on', { state_changed_at: before }), rows, { now });
  assert.equal(demoted.state, 'off');
  assert.equal(demoted.reason, REASONS.WATCH_PRECISION_BELOW);
  assert.equal(demoted.metrics.labelled, 20);
  assert.equal(demoted.metrics.precision, 7 / 20);
});

test('silent rows never move an off wait-watch cell (Memda no longer produces them)', () => {
  const now = Date.parse('2026-10-21T12:00:00Z');
  const verdict = evaluateCell(
    watchCell('off', { state_changed_at: new Date(now - 1 * DAY_MS).toISOString() }),
    silentWindow(20, 0),
    { now },
  );
  assert.equal(verdict.state, 'off');
  assert.equal(verdict.reason, null);
});

test('a wait-watch window reports its watcher spend and the cost per useful wake', () => {
  // The store reads the ledger and hands the window's spend over as one object.
  const verdict = evaluateCell(watchCell('on'), watchWindow(2, 2), { now: 0, watcherUsd: { usd: 0.03, rows: 3 } });
  assert.equal(verdict.metrics.watcher_usd_window, 0.03);
  assert.equal(verdict.metrics.usd_per_useful_wake, 0.015);
  assert.equal(verdict.state, 'on', 'watcher spend is a reported metric: no threshold reads it');
  assert.equal(verdict.reason, null);

  // No ledger row matched (the store passes null), or the window names no worker: both are null,
  // never 0 -- the panel must be able to say "not measured".
  for (const watcherUsd of [undefined, null, { usd: 0, rows: 0 }]) {
    const none = evaluateCell(watchCell('on'), watchWindow(2, 2), { now: 0, watcherUsd });
    assert.equal(none.metrics.watcher_usd_window, null);
    assert.equal(none.metrics.usd_per_useful_wake, null);
  }

  // Spend with no useful wake: the total is real, the per-wake ratio is not.
  const noUseful = evaluateCell(watchCell('on'), watchWindow(0, 4), { now: 0, watcherUsd: { usd: 0.04, rows: 4 } });
  assert.equal(noUseful.metrics.watcher_usd_window, 0.04);
  assert.equal(noUseful.metrics.usd_per_useful_wake, null);

  // A genuine zero-cost window (rows matched, all free) reports 0, not null.
  const free = evaluateCell(watchCell('on'), watchWindow(2, 2), { now: 0, watcherUsd: { usd: 0, rows: 3 } });
  assert.equal(free.metrics.watcher_usd_window, 0);
  assert.equal(free.metrics.usd_per_useful_wake, 0);

  // The veto short-circuit path reports the same shape for a wait-watch cell.
  const vetoed = evaluateCell(watchCell('on', { user_veto: 1 }), watchWindow(2, 2), { now: 0, watcherUsd: { usd: 0.03, rows: 3 } });
  assert.equal(vetoed.state, 'off');
  assert.equal(vetoed.metrics.watcher_usd_window, 0.03);
  assert.equal(vetoed.metrics.usd_per_useful_wake, 0.015);
});

test('late and silent labels are counted but never change a cell on their own', () => {
  const verdict = evaluateCell(watchCell('on'), [...watchWindow(2, 3), { label: 'late', decision: 'KEEP_WAITING' }], { now: 0 });
  assert.equal(verdict.state, 'on');
  assert.equal(verdict.metrics.late, 1);
  assert.equal(verdict.metrics.labelled, 5);
});

test('explore: a fallback rate above 0.3 over 10 closed rows turns the cell off; 0.3 does not', () => {
  const off = evaluateCell(exploreCell('on'), closedWindow(6, 4), { now: 0, leadBurstUsd: 0.46 });
  assert.equal(off.state, 'off');
  assert.equal(off.reason, REASONS.EXPLORE_FALLBACK_ABOVE);
  assert.equal(off.metrics.fallback_rate, 0.4);
  assert.equal(off.metrics.closed, 10);
  assert.equal(off.metrics.collecting, false);

  const stays = evaluateCell(exploreCell('on'), closedWindow(7, 3), { now: 0, leadBurstUsd: 0.46 });
  assert.equal(stays.state, 'on');
  assert.equal(stays.reason, null);
});

test('explore: open rows are excluded from the closed window', () => {
  const rows = [...closedWindow(2, 0), { decision: 'open' }, { decision: null }];
  const verdict = evaluateCell(exploreCell('on'), rows, { now: 0, leadBurstUsd: 0.46 });
  assert.equal(verdict.state, 'on');
  assert.equal(verdict.metrics.n_window, 4);
  assert.equal(verdict.metrics.closed, 2);
  assert.equal(verdict.metrics.collecting, true);
});

test('a window that is mostly no-data is not measurable, so it can never demote the cell', () => {
  // (i) 8 closed (all fallback) + 12 unmeasured: the fallback rate is 1.0, but only 8 of 20 rows
  // measured a result at all — that is not evidence, so the cell stays on.
  const rows = [...closedWindow(0, 8), ...Array.from({ length: 12 }, () => ({ decision: 'unmeasured' }))];
  const verdict = evaluateCell(exploreCell('on'), rows, { now: 0, leadBurstUsd: 0.46 });
  assert.equal(verdict.metrics.n_window, 20);
  assert.equal(verdict.metrics.closed, 8);
  assert.equal(verdict.metrics.unmeasured, 12);
  assert.equal(verdict.metrics.measurable, false);
  assert.equal(verdict.state, 'on');
  assert.equal(verdict.reason, null);
  assert.equal(verdict.metrics.collecting, true);
});

test('10 closed + 10 abandoned is measurable — the abandoned half is inside the share, and 0.4 fallback demotes', () => {
  // (ii) unmeasured (0) + abandoned (10) = 10 <= 20 * 0.5, so the window IS measurable and the
  // fallback rate of 0.4 is a real verdict.
  const rows = [...closedWindow(6, 4), ...Array.from({ length: 10 }, () => ({ decision: 'abandoned' }))];
  const verdict = evaluateCell(exploreCell('on'), rows, { now: 0, leadBurstUsd: 0.46 });
  assert.equal(verdict.metrics.closed, 10);
  assert.equal(verdict.metrics.abandoned, 10);
  assert.equal(verdict.metrics.unmeasured, 0);
  assert.equal(verdict.metrics.measurable, true);
  assert.equal(verdict.metrics.fallback_rate, 0.4);
  assert.equal(verdict.state, 'off');
  assert.equal(verdict.reason, REASONS.EXPLORE_FALLBACK_ABOVE);

  // One row over the share (11 abandoned) and the same window measures nothing.
  const overShare = [...closedWindow(6, 4), ...Array.from({ length: 11 }, () => ({ decision: 'abandoned' }))];
  const stays = evaluateCell(exploreCell('on'), overShare, { now: 0, leadBurstUsd: 0.46 });
  assert.equal(stays.metrics.measurable, false);
  assert.equal(stays.state, 'on');
});

test('explore: median helper cost at or above the lead burst cost turns the cell off', () => {
  const verdict = evaluateCell(
    exploreCell('on'),
    closedWindow(10, 0, { helper_usd: 0.5 }),
    { now: 0, leadBurstUsd: 0.46 },
  );
  assert.equal(verdict.state, 'off');
  assert.equal(verdict.reason, REASONS.EXPLORE_HELPER_USD_AT_OR_ABOVE);
  assert.equal(verdict.metrics.median_helper_usd, 0.5);
  assert.equal(verdict.metrics.lead_burst_usd, 0.46);

  // Just under the ceiling is fine.
  const cheaper = evaluateCell(exploreCell('on'), closedWindow(10, 0, { helper_usd: 0.45 }), { now: 0, leadBurstUsd: 0.46 });
  assert.equal(cheaper.state, 'on');
});

test('explore: median reread rate above 0.5 and a poor sufficient rate each turn the cell off', () => {
  const reread = evaluateCell(exploreCell('on'), closedWindow(10, 0, { helper_usd: 0.1, reread_rate: 0.75 }), { now: 0, leadBurstUsd: 0.46 });
  assert.equal(reread.state, 'off');
  assert.equal(reread.reason, REASONS.EXPLORE_REREAD_ABOVE);
  assert.equal(reread.metrics.median_reread, 0.75);

  const sufficient = evaluateCell(
    exploreCell('on'),
    closedWindow(10, 0, { helper_usd: 0.1, grade_json: JSON.stringify({ sufficient: false, coverage: 'little' }) }),
    { now: 0, leadBurstUsd: 0.46 },
  );
  assert.equal(sufficient.state, 'off');
  assert.equal(sufficient.reason, REASONS.EXPLORE_SUFFICIENT_BELOW);
  assert.equal(sufficient.metrics.graded, 10);
  assert.equal(sufficient.metrics.sufficient_rate, 0);
});

test('explore: an unavailable grade is excluded from the graded count', () => {
  const rows = [
    ...closedWindow(9, 0, { helper_usd: 0.1, grade_json: JSON.stringify({ sufficient: true, coverage: 'all' }) }),
    { decision: 'handoff', helper_usd: 0.1, grade_json: JSON.stringify({ unavailable: true }) },
  ];
  const verdict = evaluateCell(exploreCell('on'), rows, { now: 0, leadBurstUsd: 0.46 });
  assert.equal(verdict.metrics.closed, 10);
  assert.equal(verdict.metrics.graded, 9);
  assert.equal(verdict.metrics.sufficient_rate, 1);
  assert.equal(verdict.state, 'on');
});

test('unavailable grades are counted and stay out of the graded rate', () => {
  const rows = [
    ...closedWindow(3, 0, { helper_usd: 0.1, grade_json: JSON.stringify({ sufficient: true, coverage: 'all' }) }),
    { decision: 'handoff', helper_usd: 0.1, grade_json: JSON.stringify({ unavailable: true, error: 'grade_unparsed' }) },
    { decision: 'handoff', helper_usd: 0.1, grade_json: JSON.stringify({ unavailable: true, error: 'grade_unparsed' }) },
  ];
  const verdict = evaluateCell(exploreCell('on'), rows, { now: 0, leadBurstUsd: 0.46 });
  assert.equal(verdict.metrics.grade_unavailable, 2);
  assert.equal(verdict.metrics.graded, 3);
  assert.equal(verdict.metrics.sufficient_rate, 1);

  // A row with no grade at all, and one with an unparsable value, are neither graded nor unavailable.
  const mixed = evaluateCell(exploreCell('on'), [
    ...closedWindow(1, 0, { grade_json: JSON.stringify({ available: true }) }),
    { decision: 'handoff', grade_json: 'not json' },
    { decision: 'handoff' },
  ], { now: 0, leadBurstUsd: 0.46 });
  assert.equal(mixed.metrics.grade_unavailable, 0);
});

test('explore: an off cell probes after 7 days', () => {
  const now = Date.parse('2026-10-21T12:00:00Z');
  const changed = new Date(now - 7 * DAY_MS).toISOString();
  const verdict = evaluateCell(
    exploreCell('off', { state_changed_at: changed }),
    closedWindow(10, 0, { helper_usd: 0.1 }),
    { now, leadBurstUsd: 0.46 },
  );
  assert.equal(verdict.state, 'probe');
  assert.equal(verdict.reason, REASONS.EXPLORE_PROBE_AFTER);

  // Six days and eight hours is not seven days.
  const early = evaluateCell(
    exploreCell('off', { state_changed_at: new Date(now - 6.5 * DAY_MS).toISOString() }),
    closedWindow(10, 0, { helper_usd: 0.1 }),
    { now, leadBurstUsd: 0.46 },
  );
  assert.equal(early.state, 'off');
  assert.equal(early.reason, null);
});

test('explore: a probe whose next 10 closed rows pass turns the cell on, and off when they fail', () => {
  const now = Date.parse('2026-10-21T12:00:00Z');
  const changed = new Date(now - 8 * DAY_MS).toISOString();
  const after = new Date(now - 2 * DAY_MS).toISOString();

  const passing = [
    ...closedWindow(10, 0, { helper_usd: 0.1, created_at: after }),
    // Older than the probe started: outside the PROBE_N window.
    ...closedWindow(0, 10, { helper_usd: 9, created_at: new Date(now - 30 * DAY_MS).toISOString() }),
  ];
  const on = evaluateCell(exploreCell('probe', { state_changed_at: changed }), passing, { now, leadBurstUsd: 0.46 });
  assert.equal(on.state, 'on');
  assert.equal(on.reason, REASONS.EXPLORE_PROBE_PASSED);
  assert.equal(on.metrics.probed, 10);

  const failing = closedWindow(5, 5, { helper_usd: 0.1, created_at: after });
  const off = evaluateCell(exploreCell('probe', { state_changed_at: changed }), failing, { now, leadBurstUsd: 0.46 });
  assert.equal(off.state, 'off');
  assert.equal(off.reason, REASONS.EXPLORE_PROBE_FAILED);

  // Fewer than PROBE_N rows since the probe started: the probe is still running.
  const waiting = evaluateCell(
    exploreCell('probe', { state_changed_at: changed }),
    closedWindow(9, 0, { helper_usd: 0.1, created_at: after }),
    { now, leadBurstUsd: 0.46 },
  );
  assert.equal(waiting.state, 'probe');
  assert.equal(waiting.reason, null);
});

test('a user veto forces off and a vetoed cell never probes', () => {
  const fresh = evaluateCell(watchCell('on', { user_veto: 1 }), watchWindow(20, 0), { now: 0 });
  assert.equal(fresh.state, 'off');
  assert.equal(fresh.reason, REASONS.USER_VETO);

  // Already off: no event-worthy change.
  const already = evaluateCell(watchCell('off', { user_veto: 1 }), watchWindow(20, 0), { now: 0 });
  assert.equal(already.state, 'off');
  assert.equal(already.reason, null);

  // 30 days elapsed on a vetoed explore cell: still off, never probe.
  const now = Date.parse('2026-10-21T12:00:00Z');
  const vetoed = evaluateCell(
    exploreCell('off', { user_veto: 1, state_changed_at: new Date(now - 30 * DAY_MS).toISOString() }),
    closedWindow(10, 0, { helper_usd: 0.1 }),
    { now, leadBurstUsd: 0.46 },
  );
  assert.equal(vetoed.state, 'off');
  assert.equal(vetoed.reason, null);
});

test('a missing or unparsable state reads as on, and an unknown kind is evaluated as wait-watch', () => {
  const verdict = evaluateCell({ cell_key: WATCH_CELL, state: undefined }, watchWindow(0, 10), { now: 0 });
  assert.equal(verdict.state, 'off');
  const unknown = evaluateCell({ cell_key: 'something|else', state: 'bogus' }, watchWindow(0, 10), { now: 0 });
  assert.equal(unknown.state, 'off');
  assert.equal(unknown.reason, REASONS.WATCH_PRECISION_BELOW);
});

// --- The delegate kind -------------------------------------------------
//
// Makes every launch open one `delegate|<task class>|<route>:<model>` row. The cell exists so
// the panel and the router can READ per-(route, model) outcomes: the evaluator measures
// it and never governs it, whatever the window says.

const DELEGATE_CELL = 'delegate|debug|route-a:model-a';

function delegateCell(state, extra = {}) {
  return { cell_key: DELEGATE_CELL, kind: 'delegate', state, user_veto: 0, state_changed_at: null, ...extra };
}

/** A delegate window: one row per label, newest first. `grades` seeds `grade_json` per row. */
function delegateWindow({ accepted = 0, reworked = 0, redone = 0, failed = 0, open = 0, usd = null, grades = null } = {}) {
  const rows = [];
  const push = (decision, count, generation) => {
    for (let i = 0; i < count; i += 1) {
      rows.push({
        decision,
        helper_usd: usd,
        facts_json: JSON.stringify({ generation }),
        ...(grades ? { grade_json: JSON.stringify(grades(rows.length, decision)) } : {}),
      });
    }
  };
  push('accepted', accepted, 1);
  push('reworked', reworked, 2);
  push('redone', redone, 1);
  push('failed', failed, 1);
  push('open', open, 1);
  return rows;
}

test('delegate: the window is counted by label and summarised by usd_p50', () => {
  // 5 accepted, 2 reworked (a resume to generation 2), 1 redone, 2 failed; the open row counts nowhere.
  const verdict = evaluateCell(delegateCell('on'), [
    ...delegateWindow({ accepted: 5, reworked: 2, redone: 1, failed: 2, open: 1, usd: 0.1 }),
  ], { now: 0 });
  assert.deepEqual(verdict.metrics, {
    n: 10, accepted: 5, reworked: 2, redone: 1, failed: 2, usd_p50: 0.1,
    graded: 0, agreement: null, skipped_same_family: 0,
  });
  assert.equal(verdict.state, 'on');
  assert.equal(verdict.reason, null);
});

test('delegate: an unreadable window is empty, never a throw', () => {
  const verdict = evaluateCell(delegateCell('on'), [{ decision: null }, { decision: 'unmeasured', facts_json: 'not json' }, null], { now: 0 });
  assert.deepEqual(verdict.metrics, {
    n: 0, accepted: 0, reworked: 0, redone: 0, failed: 0, usd_p50: null,
    graded: 0, agreement: null, skipped_same_family: 0,
  });
});

// The grader calibration is REPORTED, never governed. A window of
// perfect disagreement moves no state, and an unavailable/skipped sample never counts as a grade.
test('delegate: the grader calibration is reported as graded/agreement and never changes a state', () => {
  // Every grade disagreeing with its label: the counts are unchanged and the state does not move.
  const disagreeing = delegateWindow({
    accepted: 2, failed: 2, usd: 0.1,
    // Every verdict is the OPPOSITE of its label: an accepted row graded insufficient, a failed row
    // graded sufficient. The stored `agrees` bit is what the rate reads.
    grades: (index, decision) => ({
      sufficient: decision !== 'accepted',
      why: 'calibration',
      confidence: 'high',
      kind: 'delegate',
      label_at_grade: decision,
      grader_model: 'judge-a',
      skipped: null,
      agrees: false,
    }),
  });
  const verdict = evaluateCell(delegateCell('on'), disagreeing, { now: 0 });
  assert.equal(verdict.state, 'on');
  assert.equal(verdict.reason, null);
  assert.equal(verdict.metrics.n, 4);
  assert.equal(verdict.metrics.graded, 4);
  assert.equal(verdict.metrics.agreement, 0);

  // A skipped sample is not a grade (and not an agreeing one), and an unavailable sample is neither.
  const skipped = evaluateCell(delegateCell('on'), [
    { decision: 'accepted', facts_json: '{}', grade_json: JSON.stringify({ unavailable: true, error: 'grade_skipped_same_family', skipped: 'grade_skipped_same_family' }) },
    { decision: 'accepted', facts_json: '{}', grade_json: JSON.stringify({ unavailable: true, error: 'grade_unparsed' }) },
    { decision: 'accepted', facts_json: '{}', grade_json: JSON.stringify({ sufficient: true }) },
  ], { now: 0 });
  assert.equal(skipped.metrics.graded, 1, 'only the row with a verdict is graded');
  assert.equal(skipped.metrics.agreement, 1, 'a stored verdict with no `agrees` bit is re-derived from its label');
  assert.equal(skipped.metrics.skipped_same_family, 1);
});

test('delegate: no window ever changes state -- not a total failure, not an empty one', () => {
  // Every waiting rule is far past its threshold: 20 rows, 100% failed, spend well over the burst.
  const allFailed = evaluateCell(delegateCell('on'), delegateWindow({ failed: 20, usd: 9 }), { now: 0, leadBurstUsd: 0.46 });
  assert.equal(allFailed.state, 'on');
  assert.equal(allFailed.reason, null);
  assert.equal(allFailed.metrics.failed, 20);

  // …and an empty window leaves the stored state exactly where it was, probe included.
  const probe = evaluateCell(delegateCell('probe'), [], { now: 30 * DAY_MS });
  assert.equal(probe.state, 'probe');
  assert.equal(probe.reason, null);
});

test('delegate: a vetoed delegate cell reports the same metrics shape, and the key grammar is enough', () => {
  const vetoed = evaluateCell(delegateCell('on', { user_veto: 1 }), delegateWindow({ accepted: 3, usd: 0.2 }), { now: 0 });
  assert.equal(vetoed.state, 'off');
  assert.deepEqual(vetoed.metrics, {
    n: 3, accepted: 3, reworked: 0, redone: 0, failed: 0, usd_p50: 0.2,
    graded: 0, agreement: null, skipped_same_family: 0,
  });

  // A row written without `kind` (or a bare fixture) is recognised by the cell key alone.
  const keyOnly = evaluateCell({ cell_key: DELEGATE_CELL, state: 'on' }, delegateWindow({ accepted: 1 }), { now: 0 });
  assert.deepEqual(keyOnly.metrics, {
    n: 1, accepted: 1, reworked: 0, redone: 0, failed: 0, usd_p50: null,
    graded: 0, agreement: null, skipped_same_family: 0,
  });
  assert.equal(keyOnly.state, 'on');
});
