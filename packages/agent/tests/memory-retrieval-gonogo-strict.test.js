'use strict';

// The strict relevant-only rates on the go/no-go report.
//
// The RELEVANT-ONLY rate becomes the pass/fail TARGET: the PRIMARY and CROSS
// lines now LEAD with `TARGET relevant-only k/n = p% [lo, hi]` (from the strict fields), and the old
// relevant + partial "useful" number is demoted to the line right below, labelled `not the target`.
// COVERAGE keeps its strict twin as before. Nothing else on the report changes.
//
// Pure unit file: `gonogo.analyze` / `formatText` / `wilsonInterval` are pure over in-memory rows, so
// this needs NO brain DB, no cloneDb and no temp dir. `bin/memory-retrieval-gonogo` loads without opening
// a database (verified: `node -e "require('./bin/memory-retrieval-gonogo')"` with no MEMDA_* env).

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const gonogo = require('../bin/memory-retrieval-gonogo');
// The population literal is the judge's OWN rubric (rubric 3), never a hard-coded 2 —
// a bare literal here silently stops matching the moment the judge's card changes.
const judge = require('../memory/memory-judge');

const NOW = Date.parse('2026-11-25T00:00:00Z');
const OLD_MS = NOW - 3 * 60 * 60 * 1000;

const NOTE_A = 'knowledge:gonogo-note-a';

/** One CTM wire row (the shape the ledger read produces). */
function wireRow(receiptId, overrides = {}) {
  return {
    receipt_id: receiptId, session_id: 'sess-1', prompt_id: `p-${receiptId}`, client: 'claude',
    arm: 'inject', outcome: 'delivered', job_kind: 'recall',
    note_ids: [NOTE_A], elapsed_ms: 400, at_ms: OLD_MS,
    plan_outcome: 'planned', planner_ms: 512, ...overrides,
  };
}

/**
 * Verdicts keyed `receipt\u0000note`, carrying the population columns (rubric_version, arm) the
 * PRIMARY line selects on. `entries` are `[receiptId, noteId, relevance, opts]` with
 * `opts = {needed?, arm?, rubric_version?, at_ms?}`.
 */
function verdictFamily(entries) {
  const byKey = new Map();
  const neededByReceipt = new Map();
  for (const [receiptId, noteId, relevance, opts = {}] of entries) {
    byKey.set(`${receiptId}\u0000${noteId}`, {
      receipt_id: receiptId, note_id: noteId, relevance, usage: 'used',
      arm: opts.arm === undefined ? 'inject' : opts.arm,
      rubric_version: opts.rubric_version === undefined ? judge.RUBRIC_VERSION : opts.rubric_version,
      injected_at_ms: opts.at_ms === undefined ? OLD_MS : opts.at_ms,
    });
    if (opts.needed !== undefined) neededByReceipt.set(receiptId, opts.needed);
  }
  return { byKey, neededByReceipt };
}

describe('the PRIMARY line carries a strict relevant-only twin', () => {
  // One needed turn, one inject receipt with 4 judged notes: 2 relevant + 1 partial + 1 irrelevant.
  const NOTES = ['knowledge:gna-c1', 'knowledge:gna-c2', 'knowledge:gna-c3', 'knowledge:gna-c4'];
  const ledgerRows = [wireRow('p1', { prompt_id: 't1', note_ids: NOTES })];
  const sameFamily = verdictFamily([
    ['p1', NOTES[0], 'relevant', { needed: 'yes' }],
    ['p1', NOTES[1], 'relevant', { needed: 'yes' }],
    ['p1', NOTES[2], 'partial', { needed: 'yes' }],
    ['p1', NOTES[3], 'irrelevant', { needed: 'yes' }],
  ]);
  const report = gonogo.analyze({ ledgerRows, sameFamily, cross: null, windowDays: 7, now: NOW });

  it('keeps useful 3/4 and adds strict relevant 2/4, each with a Wilson interval', () => {
    assert.equal(report.primary.judged, 4);
    assert.equal(report.primary.useful, 3, 'relevant + partial');
    assert.equal(report.primary.relevant, 2, 'relevant only');
    assert.equal(report.primary.useful_rate, 75);
    assert.equal(report.primary.strict_rate, 50);
    assert.equal(report.primary.target, 'relevant-only', 'the JSON target is the relevant-only population');
    assert.deepEqual(report.primary.ci95, gonogo.wilsonInterval(3, 4));
    assert.deepEqual(report.primary.strict_ci95, gonogo.wilsonInterval(2, 4));
    assert.deepEqual(report.primary.strict_ci95, [15, 85], 'Wilson 95% for 2/4');
  });

  it('marks the turn covered AND covered_strict', () => {
    assert.equal(report.coverage.turns, 1);
    assert.equal(report.coverage.covered, 1);
    assert.equal(report.coverage.covered_strict, 1);
    assert.equal(report.coverage.strict_rate, 100);
    assert.deepEqual(report.coverage.strict_ci95, gonogo.wilsonInterval(1, 1));
  });

  it('prints the TARGET line first, then the not-the-target line', () => {
    const text = gonogo.formatText(report);
    // PRIMARY leads with the relevant-only TARGET, then the relevant +
    // partial "not the target" line directly below it.
    const lines = text.split('\n');
    const targetAt = lines.findIndex((line) => line.includes('TARGET relevant-only'));
    const notTargetAt = lines.findIndex((line) => line.includes('relevant + partial (not the target)'));
    assert.ok(targetAt >= 0, 'a TARGET relevant-only line is printed');
    assert.ok(notTargetAt > targetAt, 'the not-the-target line comes AFTER the TARGET line');
    assert.match(
      text,
      new RegExp(`PRIMARY {2}rubric v${judge.RUBRIC_VERSION} \\| arm=inject \\| since last 7 days {2}TARGET relevant-only 2\\/4 = 50% \\[15, 85\\] {2}\\(claim needs n >= 100\\)`),
    );
    assert.match(
      text,
      /PRIMARY {2}relevant \+ partial \(not the target\) 3\/4 = 75% \[30\.1, 95\.4\]/,
    );
    // The pooled card's coverage line is now labelled `pooled-card`; its numbers and the
    // strict twin are unchanged. The need-first line is asserted in memory-retrieval-gonogo-labels.test.js.
    // The pooled line also carries `(unvalidated)` — the coverage label's kappa (0.07)
    // is below the 0.6 bar.
    assert.match(
      text,
      /COVERAGE pooled-card needed=yes turns \(unvalidated\) \(inject \| shadow\) {2}covered 1\/1 = 100% \[[0-9., ]+\] \| strict 1\/1 \(100%\) \[[0-9., ]+\]/,
    );
  });
});

describe('a partial-only turn is covered but NOT covered_strict', () => {
  const ledgerRows = [wireRow('q1', { prompt_id: 't1', note_ids: [NOTE_A] })];
  const sameFamily = verdictFamily([['q1', NOTE_A, 'partial', { needed: 'yes' }]]);
  const report = gonogo.analyze({ ledgerRows, sameFamily, cross: null, windowDays: 7, now: NOW });

  it('counts the partial note for the program target but not for strict', () => {
    assert.equal(report.primary.useful, 1, 'a partial note is useful for the program target');
    assert.equal(report.primary.relevant, 0);
    assert.equal(report.primary.strict_rate, 0);
    assert.equal(report.coverage.turns, 1);
    assert.equal(report.coverage.covered, 1, 'partial keeps the turn covered');
    assert.equal(report.coverage.covered_strict, 0, 'partial does not cover_strict');
    assert.equal(report.coverage.strict_rate, 0);
    assert.match(
      gonogo.formatText(report),
      new RegExp(`PRIMARY {2}rubric v${judge.RUBRIC_VERSION} \\| arm=inject .*TARGET relevant-only 0\\/1 = 0% \\[0, 79\\.3\\] {2}\\(claim needs n >= 100\\)`),
    );
    assert.match(
      gonogo.formatText(report),
      /PRIMARY {2}relevant \+ partial \(not the target\) 1\/1 = 100% \[20\.7, 100\]/,
    );
  });
});

describe('the CROSS line leads with the cross judge’s relevant-only target', () => {
  // Same 4-note inject receipt as the PRIMARY fixture; a fake cross-complete seam (the plain
  // `{skipped:null, model, labels}` object the other unit files pass as `cross`) labels the same 4 rows
  // with DIFFERENT relevances so the cross numbers are the cross judge's own:
  //   c1 relevant, c2 irrelevant, c3 partial, c4 irrelevant  -> relevant 1/4, useful 2/4.
  // Primary (self) is c1 relevant, c2 relevant, c3 partial, c4 irrelevant, so 3 of the 4 shared pairs agree.
  const NOTES = ['knowledge:gnc-c1', 'knowledge:gnc-c2', 'knowledge:gnc-c3', 'knowledge:gnc-c4'];
  const ledgerRows = [wireRow('x1', { prompt_id: 't1', note_ids: NOTES })];
  const sameFamily = verdictFamily([
    ['x1', NOTES[0], 'relevant', { needed: 'yes' }],
    ['x1', NOTES[1], 'relevant', { needed: 'yes' }],
    ['x1', NOTES[2], 'partial', { needed: 'yes' }],
    ['x1', NOTES[3], 'irrelevant', { needed: 'yes' }],
  ]);
  const crossLabels = new Map([
    [`x1\u0000${NOTES[0]}`, { relevance: 'relevant', usage: 'used' }],
    [`x1\u0000${NOTES[1]}`, { relevance: 'irrelevant', usage: 'used' }],
    [`x1\u0000${NOTES[2]}`, { relevance: 'partial', usage: 'used' }],
    [`x1\u0000${NOTES[3]}`, { relevance: 'irrelevant', usage: 'used' }],
  ]);
  const cross = { skipped: null, model: 'cross-model-x', labels: crossLabels };
  const report = gonogo.analyze({ ledgerRows, sameFamily, cross, windowDays: 7, now: NOW });

  it('carries the cross relevant count and its Wilson strict twin in the JSON', () => {
    assert.equal(report.cross.judged, 4);
    assert.equal(report.cross.relevant, 1, 'the cross judge’s relevant-only count');
    assert.equal(report.cross.strict_rate, 25);
    assert.deepEqual(report.cross.strict_ci95, gonogo.wilsonInterval(1, 4));
    assert.equal(report.cross.useful, 2, 'relevant + partial on the cross side');
    assert.equal(report.cross.useful_rate, 50);
    assert.equal(report.cross.shared_pairs, 4);
    assert.equal(report.cross.exact, 3);
    assert.equal(report.cross.agreement_share, 75);
  });

  it('prints the CROSS line with TARGET relevant-only, then relevant + partial (not the target)', () => {
    const text = gonogo.formatText(report);
    assert.match(
      text,
      /CROSS {4}same rows, cross judge \(cross-model-x\) {2}TARGET relevant-only 1\/4 = 25% \[4\.6, 69\.9\] \| relevant \+ partial \(not the target\) 2\/4 = 50% \[15, 85\] \| agreement with primary 75% \(3\/4\)/,
    );
  });
});
