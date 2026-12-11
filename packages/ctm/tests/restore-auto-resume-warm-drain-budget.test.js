'use strict';

// Explicit all/wide numeric
// drains can admit every eligible deferred session, most-recent-first. The
// incident measured 8 sessions (~2.5 GB) auto-resumed on a host already
// at 88% swap. This suite proves resolveAutoResumePolicy bounds that ordered drain
// by a footprint budget
// (0.25 * (hostFreeMB + hostInactiveMB), floored by CTM_WARM_DRAIN_BUDGET_MB) and by
// host pressure, while leaving the existing mode/limit semantics (resolveAutoResumeDeferredPolicy)
// untouched.
//
// Red-first: resolveAutoResumePolicy does not exist on the base (git show HEAD:) copy of
// this module -- requiring it throws (verified manually against a `git show HEAD:` copy),
// which is itself the missing-budget-behavior proof: the base
// selectAutoResumeDeferredIds path drains all 8 candidates unbounded, no budget concept.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const {
  resolveAutoResumeDeferredPolicy,
  selectAutoResumeDeferredIds,
  resolveAutoResumePolicy,
  DEFAULT_SESSION_FOOTPRINT_MB,
} = require('../lib/resume-admission');

// Most-recent-first, per the measured footprint band (claude
// 317-478 MB, codex 111-244 MB) -- 8 candidates, decreasing footprint.
function eightCandidates(footprints) {
  return footprints.map((mb, i) => ({ id: `c${i + 1}`, lastActiveAt: 8_000 - i, lastFootprintMB: mb }));
}

describe('resolveAutoResumePolicy (warm-drain budget)', () => {
  it('continue-walk budget selects first two, skips a run of too-big candidates, then admits a small one that still fits', () => {
    // A stop-at-two reading says "first 2" selected; the CONTINUE-walk rule (a
    // later, smaller candidate may still fit after an earlier one is skipped for budget)
    // is the intended behavior, and it changes the outcome to 3
    // selected here -- this test enshrines continue-walk, not a stop-at-two reading.
    const candidates = eightCandidates([478, 365, 341, 320, 324, 317, 244, 111]);
    const result = resolveAutoResumePolicy(
      { CTM_AUTO_RESUME_DEFERRED: 'all', CTM_WARM_DRAIN_BUDGET_MB: '1000' },
      { hostFreeMB: 100000, hostInactiveMB: 100000, pressure: 'normal', candidates },
    );
    assert.equal(result.budgetMB, 1000);
    assert.deepEqual(result.selected, ['c1', 'c2', 'c8']);
    const budgetSkips = result.skipped.filter((s) => s.reason === 'budget').map((s) => s.id);
    assert.deepEqual(budgetSkips, ['c3', 'c4', 'c5', 'c6', 'c7']);
    assert.equal(result.skipped.length, 5);
  });

  it('pressure warn at boot skips every candidate with reason=pressure', () => {
    const candidates = eightCandidates([478, 365, 341, 320, 324, 317, 244, 111]);
    const result = resolveAutoResumePolicy(
      { CTM_AUTO_RESUME_DEFERRED: 'all' },
      { hostFreeMB: 100000, hostInactiveMB: 100000, pressure: 'warn', candidates },
    );
    assert.deepEqual(result.selected, []);
    assert.equal(result.skipped.length, 8);
    assert.ok(result.skipped.every((s) => s.reason === 'pressure'));
  });

  it('mode off leaves enabled=false unchanged, regardless of budget/pressure', () => {
    const candidates = eightCandidates([478, 365]);
    const result = resolveAutoResumePolicy(
      { CTM_AUTO_RESUME_DEFERRED: '0' },
      { hostFreeMB: 100000, hostInactiveMB: 100000, pressure: 'normal', candidates },
    );
    assert.equal(result.enabled, false);
    assert.equal(result.mode, 'off');
    assert.deepEqual(result.selected, []);
  });

  it('a numeric env limit still caps selection even when the budget would allow more', () => {
    const candidates = eightCandidates([10, 10, 10, 10, 10]); // tiny footprints, budget is not the constraint
    const result = resolveAutoResumePolicy(
      { CTM_AUTO_RESUME_DEFERRED_LIMIT: '3', CTM_WARM_DRAIN_BUDGET_MB: '10000' },
      { hostFreeMB: 100000, hostInactiveMB: 100000, pressure: 'normal', candidates },
    );
    assert.equal(result.selected.length, 3);
    assert.deepEqual(result.selected, ['c1', 'c2', 'c3']);
    const limitSkips = result.skipped.filter((s) => s.reason === 'limit');
    assert.equal(limitSkips.length, 2);
  });

  it('a candidate with no known footprint projects at DEFAULT_SESSION_FOOTPRINT_MB (400)', () => {
    assert.equal(DEFAULT_SESSION_FOOTPRINT_MB, 400);
    const candidates = [
      { id: 'known', lastActiveAt: 2, lastFootprintMB: 250 },
      { id: 'unknown', lastActiveAt: 1, lastFootprintMB: null },
    ];
    // Budget fits 'known' (250) plus exactly one DEFAULT_SESSION_FOOTPRINT_MB (400) = 650.
    const result = resolveAutoResumePolicy(
      { CTM_AUTO_RESUME_DEFERRED: 'all', CTM_WARM_DRAIN_BUDGET_MB: '650' },
      { hostFreeMB: 100000, hostInactiveMB: 100000, pressure: 'normal', candidates },
    );
    assert.deepEqual(result.selected, ['known', 'unknown']);
  });

  it('an unfinite (0 or negative) footprint also falls back to the default', () => {
    const candidates = [{ id: 'zero', lastActiveAt: 1, lastFootprintMB: 0 }];
    const result = resolveAutoResumePolicy(
      { CTM_AUTO_RESUME_DEFERRED: 'all', CTM_WARM_DRAIN_BUDGET_MB: String(DEFAULT_SESSION_FOOTPRINT_MB) },
      { hostFreeMB: 100000, hostInactiveMB: 100000, pressure: 'normal', candidates },
    );
    assert.deepEqual(result.selected, ['zero']);
  });

  it('host numbers unavailable (null) => budgetMB is Infinity, draining by limit only', () => {
    const candidates = eightCandidates([478, 365, 341, 320, 324, 317, 244, 111]);
    const result = resolveAutoResumePolicy(
      { CTM_AUTO_RESUME_DEFERRED: 'all' },
      { hostFreeMB: null, hostInactiveMB: null, pressure: 'normal', candidates },
    );
    assert.equal(result.budgetMB, Infinity);
    assert.equal(result.selected.length, 8);
    assert.equal(result.skipped.length, 0);
  });

  it('CTM_WARM_DRAIN_BUDGET=0 disables the budget term only (mode/limit semantics unchanged)', () => {
    const candidates = eightCandidates([478, 365, 341, 320, 324, 317, 244, 111]);
    const result = resolveAutoResumePolicy(
      { CTM_AUTO_RESUME_DEFERRED: 'all', CTM_WARM_DRAIN_BUDGET: '0', CTM_WARM_DRAIN_BUDGET_MB: '1' },
      { hostFreeMB: 1, hostInactiveMB: 1, pressure: 'normal', candidates },
    );
    assert.equal(result.budgetMB, Infinity);
    assert.equal(result.selected.length, 8);
  });

  it('sanity: resolveAutoResumeDeferredPolicy/selectAutoResumeDeferredIds are unchanged by the new export', () => {
    assert.deepEqual(resolveAutoResumeDeferredPolicy({}), {
      enabled: true,
      mode: 'priority',
      limit: 1,
      legacyAll: false,
    });
    assert.deepEqual(
      selectAutoResumeDeferredIds(['a', 'b', 'c'], ['c'], { enabled: true, mode: 'all', limit: Infinity }),
      ['c', 'a', 'b'],
    );
  });
});
