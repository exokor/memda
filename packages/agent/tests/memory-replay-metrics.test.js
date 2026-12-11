'use strict';

// The replay metrics'
// M1R — the relevant-ONLY precision of injected notes, over the SAME condensed denominator M1 uses. M1
// (relevant OR partial) stays, labelled secondary, so a change that swaps a relevant note for a partial
// one is visible in M1R while M1 does not move.
//
// Pure units: `metrics.scoreTurn` / `metrics.aggregate` take plain objects — no brain, no temp dir, no I/O.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const metrics = require('../eval/memory-replay/metrics');

/** One hand-shaped replayed turn: `injected` ids against a gold `labels` map. */
const row = (injected, labels) => metrics.scoreTurn(
  { injected_ids: injected, elapsed_ms: 1 }, { turn_key: 't', session_key: 's' }, { needed: 'yes', labels },
);

describe('M1R is the relevant-only precision of the injected notes', () => {
  it('one injected gold-partial note scores M1 100 and M1R 0', () => {
    const scored = row(['p'], { p: 'partial' });
    assert.equal(scored.injected_target, 0, 'a partial note is never the target label');
    const agg = metrics.aggregate([scored]);
    assert.equal(agg.M1, 100, 'partial counts as useful for M1');
    assert.equal(agg.M1R, 0, 'partial is not the target label, so M1R is 0');
  });

  it('one relevant and one partial injected scores M1R 50 over the same denominator', () => {
    const agg = metrics.aggregate([row(['r', 'p'], { r: 'relevant', p: 'partial' })]);
    assert.equal(agg.M1, 100);
    assert.equal(agg.M1R, 50);
  });

  it('M1R is null when nothing was judged — the condensed list leaves the denominator at 0', () => {
    const agg = metrics.aggregate([row(['x'], {})]);
    assert.equal(agg.M1, null);
    assert.equal(agg.M1R, null);
  });

  it('irrelevant and stale_or_wrong injected notes are not target-relevant', () => {
    const agg = metrics.aggregate([row(['i', 's', 'r'], { i: 'irrelevant', s: 'stale_or_wrong', r: 'relevant' })]);
    assert.equal(agg.M1R, 100 / 3);
  });

  it('M1R sums numerators and denominators across turns (micro, like M1)', () => {
    const agg = metrics.aggregate([
      row(['r'], { r: 'relevant' }),
      row(['p'], { p: 'partial' }),
      row(['r2', 'p2'], { r2: 'relevant', p2: 'partial' }),
    ]);
    // target-injected: 1 + 0 + 1 = 2; judged injected: 1 + 1 + 2 = 4.
    assert.equal(agg.M1R, 50);
  });
});
