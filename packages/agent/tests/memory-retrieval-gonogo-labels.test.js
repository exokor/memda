'use strict';

// The go/no-go report prints COVERAGE under BOTH need labels — need-first FIRST and
// marked unvalidated — plus an INTEGRITY line counting the turns whose receipts disagree.
//
// Pure unit file: `gonogo.analyze` / `formatText` / `parseArgs` / `integrityExitCode` are pure over
// in-memory rows, so this needs NO brain, no cloneDb and no temp dir. `bin/memory-retrieval-gonogo`
// loads without opening a database (its brain handle is only opened inside `main`).

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const gonogo = require('../bin/memory-retrieval-gonogo');
// The pure degenerate-label rule + its line suffix live in the coverage module (the report
// only calls the suffix on the need-first line), so the boundary cases are tested on it directly.
const coverage = require('../memory/memory-gonogo-coverage');
// The population literal is the judge's OWN rubric (rubric 3), never a hard-coded 2.
const judge = require('../memory/memory-judge');
// The pure label-collapse rule, its stale-label line and its exit-code helper.
const gateHealth = require('../memory/memory-gate-health');

const NOW = Date.parse('2026-11-25T00:00:00Z');
const OLD_MS = NOW - 3 * 60 * 60 * 1000;

const NOTE_A = 'knowledge:gonogo-label-note-a';
const NOTE_B = 'knowledge:gonogo-label-note-b';

/** One CTM wire row (the shape the ledger read produces). */
function wireRow(receiptId, overrides = {}) {
  return {
    receipt_id: receiptId, session_id: 'sess-1', prompt_id: 't1', client: 'claude',
    arm: 'inject', outcome: 'delivered', job_kind: 'recall',
    note_ids: [NOTE_A], elapsed_ms: 400, at_ms: OLD_MS,
    plan_outcome: 'planned', planner_ms: 512, ...overrides,
  };
}

/**
 * A `readModelJudgments`-shaped family built in memory. `entries` are
 * `[receiptId, noteId, relevance, opts]` with `opts = {needed?, neededFirst?, rubric?, arm?, poolSource?}`;
 * a noteId of `''` is a receipt-level label row (the needed/needed_first carriers, and the row whose
 * `rubric_version` is the receipt's LABEL rubric) and a non-empty noteId is a judged note row. The maps
 * are keyed by receipt id: `labelRubricByReceipt` is what lets a rubric-scoped run ignore a label
 * written under another rubric (a turn straddling the judge's rubric change), and `inContextByKey`
 * is the `poolSource: 'in_context'` credit subset of `byKey`.
 */
function family(entries) {
  const byKey = new Map();
  const neededByReceipt = new Map();
  const neededFirstByReceipt = new Map();
  const labelRubricByReceipt = new Map();
  const inContextByKey = new Map();
  for (const [receiptId, noteId, relevance, opts = {}] of entries) {
    const rubric = opts.rubric === undefined ? judge.RUBRIC_VERSION : opts.rubric;
    if (!noteId) {
      if (opts.needed !== undefined) neededByReceipt.set(receiptId, opts.needed);
      if (opts.neededFirst !== undefined) neededFirstByReceipt.set(receiptId, opts.neededFirst);
      labelRubricByReceipt.set(receiptId, rubric);
      continue;
    }
    const key = `${receiptId}\u0000${noteId}`;
    const label = {
      receipt_id: receiptId, note_id: noteId, relevance, usage: 'used',
      arm: opts.arm === undefined ? 'inject' : opts.arm,
      rubric_version: rubric,
      // 'in_context' marks a credit row; the default (null) is an ordinary ledger note.
      pool_source: opts.poolSource === undefined ? null : opts.poolSource,
      injected_at_ms: OLD_MS,
    };
    byKey.set(key, label);
    if (label.pool_source === 'in_context') inContextByKey.set(key, label);
  }
  return { byKey, neededByReceipt, neededFirstByReceipt, labelRubricByReceipt, inContextByKey };
}

describe('both COVERAGE lines print, need-first first and unvalidated', () => {
  // t1 has an inject receipt (r1, note A relevant) and its shadow sibling (s1, note B irrelevant);
  // every receipt carries the same rubric-3 labels, so nothing conflicts.
  const ledgerRows = [
    wireRow('r1', { note_ids: [NOTE_A] }),
    wireRow('s1', { arm: 'shadow', outcome: 'selected', plan_outcome: null, note_ids: [NOTE_B] }),
  ];
  const sameFamily = family([
    ['r1', '', null, { needed: 'yes', neededFirst: 'yes' }],
    ['s1', '', null, { needed: 'yes', neededFirst: 'yes' }],
    ['r1', NOTE_A, 'relevant'],
    ['s1', NOTE_B, 'irrelevant'],
  ]);
  const report = gonogo.analyze({ ledgerRows, sameFamily, cross: null, windowDays: 7, now: NOW });
  const text = gonogo.formatText(report);

  it('prints the need-first line BEFORE the pooled-card line', () => {
    const first = text.indexOf('COVERAGE need-first (unvalidated)');
    const pooled = text.indexOf('COVERAGE pooled-card');
    assert.ok(first >= 0, 'the need-first line is printed');
    assert.ok(pooled > first, 'the pooled-card line follows it');
  });

  it('BOTH COVERAGE lines carry (unvalidated), need-first first', () => {
    // The coverage label is unvalidated (kappa 0.26 < 0.6), so neither line may read as validated.
    const lines = text.split('\n').filter((line) => line.trim().startsWith('COVERAGE'));
    assert.equal(lines.length, 2, 'exactly two COVERAGE lines');
    assert.match(lines[0], /COVERAGE need-first \(unvalidated\)/);
    assert.match(lines[1], /COVERAGE pooled-card needed=yes turns \(unvalidated\) \(inject \| shadow\)/);
    assert.ok(lines.every((line) => line.includes('(unvalidated)')), 'both lines say unvalidated');
  });

  it('prints the need-first numbers on the need-first line', () => {
    assert.match(
      text,
      /COVERAGE need-first \(unvalidated\) {2}covered 1\/1 = 100% \[[0-9., ]+\] \| strict 1\/1 \(100%\) \[[0-9., ]+\]/,
    );
  });

  it('keeps the pooled-card line on the existing numbers', () => {
    assert.match(
      text,
      /COVERAGE pooled-card needed=yes turns \(unvalidated\) \(inject \| shadow\) {2}covered 1\/1 = 100% \[[0-9., ]+\] \| strict 1\/1 \(100%\) \[[0-9., ]+\]/,
    );
  });

  it('counts zero conflicting turns at rubric 3 (no n/a)', () => {
    assert.equal(report.integrity.conflicting, 0);
    assert.equal(report.integrity.rubric, judge.RUBRIC_VERSION);
    assert.match(text, /INTEGRITY turns with conflicting needed labels: 0/);
    assert.doesNotMatch(text, /INTEGRITY turns with conflicting needed labels: n\/a/);
  });

  it('adds the need-first construct to the JSON report (additive, pooled key unchanged)', () => {
    assert.equal(report.coverage.turns, 1, 'the pooled-card coverage key is unchanged');
    assert.equal(report.coverage_need_first.turns, 1);
    assert.equal(report.coverage_need_first.covered, 1);
  });

  it('both coverage JSON objects carry validated=false (from the constant)', () => {
    assert.equal(gonogo.COVERAGE_LABEL_VALIDATED, false, 'no needed label has cleared the kappa bar');
    assert.equal(report.coverage.validated, false);
    assert.equal(report.coverage_need_first.validated, false);
  });
});

describe('a rubric-2 flipped pair conflicts and prints INTEGRITY 1', () => {
  // One turn whose two receipts disagree on `needed` (r1 yes, s1 no) — only possible below rubric 3.
  const ledgerRows = [
    wireRow('r1', { note_ids: [NOTE_A] }),
    wireRow('s1', { arm: 'shadow', outcome: 'selected', plan_outcome: null, note_ids: [NOTE_B] }),
  ];
  const sameFamily = family([
    ['r1', '', null, { needed: 'yes', neededFirst: 'yes', rubric: 2 }],
    ['s1', '', null, { needed: 'no', neededFirst: 'yes', rubric: 2 }],
    ['r1', NOTE_A, 'relevant', { rubric: 2 }],
    ['s1', NOTE_B, 'irrelevant', { rubric: 2 }],
  ]);
  const report = gonogo.analyze({ ledgerRows, sameFamily, cross: null, windowDays: 7, now: NOW, rubric: 2 });
  const text = gonogo.formatText(report);

  it('counts the disagreeing turn once', () => {
    assert.equal(report.integrity.conflicting, 1);
    assert.match(text, /INTEGRITY turns with conflicting needed labels: 1/);
  });

  it('keeps the pooled-card line byte-for-byte on the existing numbers (the OR rule is unmoved)', () => {
    // The OR over the turn's receipts makes it a needed turn; r1 keeps a relevant note, so covered 1/1.
    assert.match(
      text,
      /COVERAGE pooled-card needed=yes turns \(unvalidated\) \(inject \| shadow\) {2}covered 1\/1 = 100% \[[0-9., ]+\] \| strict 1\/1 \(100%\) \[[0-9., ]+\]/,
    );
  });

  it('is not stale (n/a) below rubric 3 even with no rubric-3 rows', () => {
    assert.equal(report.integrity.conflicting, 1);
  });
});

describe('--rubric <n> selects the population rubric', () => {
  it('defaults to the judge rubric and parses an explicit --rubric', () => {
    assert.equal(gonogo.parseArgs([]).rubric, judge.RUBRIC_VERSION);
    assert.equal(gonogo.parseArgs(['--rubric', '2']).rubric, 2);
    assert.equal(gonogo.parseArgs(['--rubric', '3']).rubric, 3);
    assert.equal(gonogo.parseArgs(['--all-rubrics']).allRubrics, true);
  });

  it('analyze: --rubric 2 selects the rubric-2 population (a rubric-3 row drops out)', () => {
    const ledgerRows = [wireRow('p3', { prompt_id: 'ta' }), wireRow('p2', { prompt_id: 'tb' })];
    const sameFamily = family([
      ['p3', NOTE_A, 'relevant', { rubric: 3 }],
      ['p2', NOTE_A, 'relevant', { rubric: 2 }],
    ]);
    const rubric2 = gonogo.analyze({ ledgerRows, sameFamily, cross: null, windowDays: 7, now: NOW, rubric: 2 });
    const rubric3 = gonogo.analyze({ ledgerRows, sameFamily, cross: null, windowDays: 7, now: NOW, rubric: 3 });
    assert.equal(rubric2.primary.rubric_version, 2);
    assert.equal(rubric2.primary.judged, 1, 'only the rubric-2 note');
    assert.equal(rubric3.primary.judged, 1, 'only the rubric-3 note');
    assert.match(gonogo.formatText(rubric2), /PRIMARY {2}rubric v2 \| arm=inject/);
    assert.match(gonogo.formatText(rubric3), /PRIMARY {2}rubric v3 \| arm=inject/);
  });
});

describe('a zero-note turn enters only the need-first denominator', () => {
  // A recalled turn that injected nothing: a shadow-only row with no note ids. Its pooled asked
  // is skipped (needed is NULL) but its note-free need-first answer still counts.
  const ledgerRows = [
    wireRow('z1', { arm: 'shadow', outcome: 'empty', plan_outcome: 'declined', note_ids: [] }),
  ];
  const sameFamily = family([['z1', '', null, { needed: null, neededFirst: 'yes' }]]);
  const report = gonogo.analyze({ ledgerRows, sameFamily, cross: null, windowDays: 7, now: NOW });

  it('is skipped under the pooled label and counted under need-first', () => {
    assert.equal(report.coverage.turns, 0, 'the pooled-card denominator skips it (needed is NULL)');
    assert.equal(report.coverage_need_first.turns, 1, 'the need-first denominator counts it');
    assert.equal(report.coverage_need_first.covered, 0, 'nothing was delivered, so it is a coverage miss');
    assert.match(
      gonogo.formatText(report),
      /COVERAGE need-first \(unvalidated\) {2}covered 0\/1 = 0% \[[0-9., ]+\]/,
    );
  });
});

describe('the INTEGRITY exit code (rubric >= 3, non-zero N)', () => {
  it('flags a conflict at the current (or newer) rubric and stays silent otherwise', () => {
    // The invariant is checked only at the CURRENT rubric or newer (rubric < RUBRIC_VERSION is stale
    // traffic). RUBRIC_VERSION moved 3 -> 4, so the case is pinned to the constant, never a literal.
    assert.equal(gonogo.integrityExitCode({ rubric: judge.RUBRIC_VERSION, conflicting: 1 }), 3);
    assert.equal(gonogo.integrityExitCode({ rubric: judge.RUBRIC_VERSION + 1, conflicting: 2 }), 3);
    assert.equal(gonogo.integrityExitCode({ rubric: judge.RUBRIC_VERSION, conflicting: 0 }), 0, 'a clean current-rubric run is silent');
    assert.equal(gonogo.integrityExitCode({ rubric: judge.RUBRIC_VERSION - 1, conflicting: 1 }), 0, 'an older rubric is not the current invariant');
    assert.equal(gonogo.integrityExitCode({ rubric: judge.RUBRIC_VERSION, conflicting: null }), 0, 'n/a (no rows) is silent');
    assert.equal(gonogo.integrityExitCode({ rubric: null, conflicting: 5 }), 0, '--all-rubrics mixes rubrics and is silent');
    assert.equal(gonogo.integrityExitCode(null), 0);
  });

  it('reports n/a when the selected rubric is >= 3 but no rubric-3 rows exist', () => {
    // A rubric-2-only fixture read with the default (rubric 3) population: the invariant cannot be
    // checked (no rubric-3 traffic yet), so the line reads n/a and sets no exit code.
    const ledgerRows = [wireRow('o1', { prompt_id: 'to' })];
    const sameFamily = family([['o1', NOTE_A, 'relevant', { rubric: 2 }]]);
    const report = gonogo.analyze({ ledgerRows, sameFamily, cross: null, windowDays: 7, now: NOW });
    assert.equal(report.integrity.conflicting, null);
    assert.equal(report.integrity.rubric, judge.RUBRIC_VERSION);
    assert.match(gonogo.formatText(report), /INTEGRITY turns with conflicting needed labels: n\/a/);
    assert.equal(gonogo.integrityExitCode(report.integrity), 0);
  });
});

describe('a turn straddling the judge rubric change is scoped to the selected rubric', () => {
  // The judge moved from rubric 2 to rubric 3 while one turn was in flight: the shadow sibling `rA` was
  // judged at rubric 2 (its need call answered `no`) and the inject receipt `rB` was judged later at
  // rubric 3. `turnLabelsOf` copies only rubric-3 labels, so `rB` ran its own need call and
  // answered `yes`. Under `--rubric 3` the rubric-2 label is not evidence about the rubric-3 turn rule:
  // it contributes neither a label nor a conflict, so the count is `rB` alone and INTEGRITY stays 0 —
  // no false red, no exit 3. Coverage is measured on the inject receipt's notes (existing rule), so the
  // rubric-3 relevant note on `rB` is the one that covers the turn.
  const ledgerRows = [
    wireRow('rA', { arm: 'shadow', outcome: 'selected', plan_outcome: null, note_ids: [NOTE_A] }),
    wireRow('rB', { note_ids: [NOTE_B] }),
  ];
  const sameFamily = family([
    ['rA', '', null, { needed: 'no', neededFirst: 'no', rubric: 2 }],
    ['rB', '', null, { needed: 'yes', neededFirst: 'yes', rubric: 3 }],
    ['rA', NOTE_A, 'irrelevant', { rubric: 2 }],
    ['rB', NOTE_B, 'relevant', { rubric: 3 }],
  ]);

  it('--rubric 3 counts rB alone: INTEGRITY 0, no false conflict', () => {
    const report = gonogo.analyze({ ledgerRows, sameFamily, cross: null, windowDays: 7, now: NOW, rubric: 3 });
    assert.equal(report.integrity.conflicting, 0, 'the rubric-2 label is not a conflict for the rubric-3 rule');
    assert.equal(report.integrity.labelled, 1, 'only the rubric-3 receipt was checkable');
    assert.equal(report.coverage.turns, 1, "rB's yes is the only counted pooled label");
    assert.equal(report.coverage.covered, 1, 'rB carries the rubric-3 relevant note');
    assert.equal(report.coverage_need_first.turns, 1, 'the need-first label is scoped the same way');
    assert.match(gonogo.formatText(report), /INTEGRITY turns with conflicting needed labels: 0/);
    assert.equal(gonogo.integrityExitCode(report.integrity), 0);
  });

  it('--rubric 2 counts rA alone', () => {
    const report = gonogo.analyze({ ledgerRows, sameFamily, cross: null, windowDays: 7, now: NOW, rubric: 2 });
    assert.equal(report.integrity.conflicting, 0);
    assert.equal(report.integrity.labelled, 1, 'only the rubric-2 receipt was checkable');
    assert.equal(report.coverage.turns, 0, 'rA answered no, so the turn is not a needed turn at rubric 2');
  });

  it("--all-rubrics keeps today's behaviour: the mixed labels conflict", () => {
    const report = gonogo.analyze({ ledgerRows, sameFamily, cross: null, windowDays: 7, now: NOW, rubric: null });
    assert.equal(report.integrity.conflicting, 1, 'with no rubric scope both labels count, so they disagree');
    assert.equal(report.integrity.labelled, 1);
    assert.equal(report.coverage.turns, 1);
    assert.match(gonogo.formatText(report), /INTEGRITY turns with conflicting needed labels: 1/);
  });
});

describe('in-context credit rows never enter PRIMARY or WITHHELD', () => {
  // One inject turn (r1) and its shadow sibling (s1); each carries a ledger note AND an in-context credit
  // note. The credit rows are in the verdict map ('in_context') but must be invisible to both lines.
  const ledgerRows = [
    wireRow('r1', { note_ids: [NOTE_A] }),
    wireRow('s1', { arm: 'shadow', outcome: 'selected', plan_outcome: null, note_ids: [NOTE_B] }),
  ];
  const sameFamily = family([
    ['r1', '', null, { needed: 'yes', neededFirst: 'yes' }],
    ['s1', '', null, { needed: 'yes', neededFirst: 'yes' }],
    ['r1', NOTE_A, 'relevant', { poolSource: 'ledger' }],
    ['r1', 'knowledge:credit-a', 'relevant', { poolSource: 'in_context' }],
    ['s1', NOTE_B, 'irrelevant', { poolSource: 'ledger', arm: 'shadow' }],
    ['s1', 'knowledge:credit-b', 'relevant', { poolSource: 'in_context', arm: 'shadow' }],
  ]);
  const report = gonogo.analyze({ ledgerRows, sameFamily, cross: null, windowDays: 7, now: NOW });

  it('PRIMARY counts only the ledger inject note', () => {
    assert.equal(report.primary.judged, 1, 'the in-context credit note is not a PRIMARY row');
    assert.equal(report.primary.useful, 1);
    assert.equal(report.primary.relevant, 1);
  });

  it('WITHHELD counts only the ledger shadow note', () => {
    assert.equal(report.withheld.judged, 1, 'the in-context credit note is not a WITHHELD row');
    assert.equal(report.withheld.useful, 0, 'the ledger shadow note is irrelevant');
  });

  it('the credit rows are still present in the verdict map (so coverage can credit them)', () => {
    assert.equal(sameFamily.inContextByKey.size, 2);
  });
});

describe('COVERAGE prints +in-context with and without credit, on both labels', () => {
  // One needed turn whose ONLY ledger note is irrelevant: covered 0/1 without credit. Its credit note is
  // relevant: covered 1/1 WITH credit. Both labels carry the same answer.
  const ledgerRows = [wireRow('r1', { note_ids: [NOTE_A] })];
  const sameFamily = family([
    ['r1', '', null, { needed: 'yes', neededFirst: 'yes' }],
    ['r1', NOTE_A, 'irrelevant', { poolSource: 'ledger' }],
    ['r1', 'knowledge:credit-a', 'relevant', { poolSource: 'in_context' }],
  ]);
  const report = gonogo.analyze({ ledgerRows, sameFamily, cross: null, windowDays: 7, now: NOW });
  const text = gonogo.formatText(report);

  it('adds the credit-inclusive numbers as a NEW key, leaving coverage/coverage_need_first unchanged', () => {
    assert.equal(report.coverage.turns, 1);
    assert.equal(report.coverage.covered, 0, 'without credit the turn is a miss');
    assert.equal(report.coverage_credit.covered, 1, 'with credit the turn is covered');
    assert.equal(report.coverage_need_first.covered, 0);
    assert.equal(report.coverage_need_first_credit.covered, 1);
    // The unchanged segment is byte-identical: no credit note leaked into `covered_strict` either.
    assert.equal(report.coverage.covered_strict, 0);
    assert.equal(report.coverage_credit.covered_strict, 1, 'the credit note is relevant, so strict covers too');
  });

  it('prints the +in-context segment LAST on BOTH coverage lines', () => {
    assert.match(
      text,
      /COVERAGE need-first \(unvalidated\) {2}covered 0\/1 = 0% \[[0-9., ]+\] \| strict 0\/1 \(0%\) \[[0-9., ]+\] \| \+in-context 1\/1 \(100%\) \[[0-9., ]+\]/,
    );
    assert.match(
      text,
      /COVERAGE pooled-card needed=yes turns \(unvalidated\) \(inject \| shadow\) {2}covered 0\/1 = 0% \[[0-9., ]+\] \| strict 0\/1 \(0%\) \[[0-9., ]+\] \| \+in-context 1\/1 \(100%\) \[[0-9., ]+\]/,
    );
  });
});

describe('a credit row on the shadow sibling still covers the turn', () => {
  // A turn whose shadow receipt is its FIRST receipt; the credit row lands there. coverageTurnRows resolves
  // it through the all-arm receipt map, so the turn is covered with credit even though no INJECT note is
  // useful.
  const ledgerRows = [
    wireRow('s1', { arm: 'shadow', outcome: 'selected', plan_outcome: null, note_ids: [NOTE_B] }),
    wireRow('r1', { note_ids: [NOTE_A] }),
  ];
  const sameFamily = family([
    ['s1', '', null, { needed: 'yes', neededFirst: 'yes' }],
    ['r1', '', null, { needed: 'yes', neededFirst: 'yes' }],
    ['s1', NOTE_B, 'irrelevant', { poolSource: 'ledger', arm: 'shadow' }],
    ['r1', NOTE_A, 'irrelevant', { poolSource: 'ledger' }],
    ['s1', 'knowledge:credit-s', 'relevant', { poolSource: 'in_context', arm: 'shadow' }],
  ]);
  const report = gonogo.analyze({ ledgerRows, sameFamily, cross: null, windowDays: 7, now: NOW });

  it('covered 0/1 without credit, 1/1 with credit', () => {
    assert.equal(report.coverage.turns, 1);
    assert.equal(report.coverage.covered, 0);
    assert.equal(report.coverage_credit.covered, 1);
  });
});

describe('credit rows change NO number except the coverage credit keys', () => {
  // The SAME ledger, judged twice: once with only ledger labels, once with the same labels PLUS in-context
  // credit rows (one on the inject receipt r1, one on a withheld shadow receipt sh-1). A CROSS pass runs
  // (`cross.labels` non-null) and `attempts` is non-null, so every consumer of the verdict map
  // named — PRIMARY, WITHHELD, CROSS/secondary, the buckets, the post-gate tables and GATE HEALTH — is
  // present and must be byte-identical. Only the four COVERAGE keys (and the two COVERAGE lines) may move.
  const ledgerRows = [
    wireRow('r1', { note_ids: [NOTE_A] }),
    wireRow('sh-1', { prompt_id: 't2', arm: 'shadow', outcome: 'empty', plan_outcome: 'declined', note_ids: [NOTE_B] }),
  ];
  const attempts = [{ status: 'ok', plan_outcome: 'planned' }];
  // The cross judge labels one ledger pair; the credited run ALSO puts a credit row in its map (carrying
  // the `pool_source` a verdict-map-shaped label has, so the shared predicate can be locked here — in the
  // real pipeline the cross labels are built from ledger rows alone and never contain a credit row).
  const crossLabels = new Map([[`r1\u0000${NOTE_A}`, { relevance: 'relevant', usage: 'used', pool_source: null }]]);
  const crossLabelsCredit = new Map(crossLabels);
  crossLabelsCredit.set('r1\u0000knowledge:credit-a', { relevance: 'relevant', usage: 'used', pool_source: 'in_context' });
  const cross = (labels) => ({ skipped: null, model: 'cross-model-x', labels });
  const ledgerOnly = family([
    ['r1', '', null, { needed: 'yes', neededFirst: 'yes' }],
    ['sh-1', '', null, { needed: 'yes', neededFirst: 'yes' }],
    ['r1', NOTE_A, 'irrelevant', { poolSource: 'ledger' }],
    ['sh-1', NOTE_B, 'irrelevant', { poolSource: 'ledger', arm: 'shadow' }],
  ]);
  const withCredit = family([
    ['r1', '', null, { needed: 'yes', neededFirst: 'yes' }],
    ['sh-1', '', null, { needed: 'yes', neededFirst: 'yes' }],
    ['r1', NOTE_A, 'irrelevant', { poolSource: 'ledger' }],
    ['sh-1', NOTE_B, 'irrelevant', { poolSource: 'ledger', arm: 'shadow' }],
    ['r1', 'knowledge:credit-a', 'relevant', { poolSource: 'in_context' }],
    ['sh-1', 'knowledge:credit-b', 'relevant', { poolSource: 'in_context', arm: 'shadow' }],
  ]);
  const base = gonogo.analyze({ ledgerRows, sameFamily: ledgerOnly, cross: cross(crossLabels), attempts, windowDays: 7, now: NOW });
  const credited = gonogo.analyze({ ledgerRows, sameFamily: withCredit, cross: cross(crossLabelsCredit), attempts, windowDays: 7, now: NOW });

  /** The report minus the four COVERAGE keys — the only numbers credit may move. */
  function withoutCoverage(report) {
    const {
      coverage, coverage_credit, coverage_need_first, coverage_need_first_credit, ...rest
    } = report;
    return rest;
  }

  it('the CROSS line and the GATE HEALTH block are actually present (so this test covers them)', () => {
    assert.equal(base.cross.skipped, null, 'the cross pass ran');
    assert.equal(base.cross.judged, 1, 'one shared ledger pair');
    assert.ok(base.gate_health, 'attempts were supplied, so GATE HEALTH was computed');
  });

  it('every non-coverage number is identical to the same fixture without the credit rows', () => {
    assert.deepEqual(withoutCoverage(credited), withoutCoverage(base));
  });

  it('renders identical text on every line except the two COVERAGE lines', () => {
    const drop = (text) => text.split('\n').filter((line) => !line.trim().startsWith('COVERAGE'));
    assert.deepEqual(drop(gonogo.formatText(credited)), drop(gonogo.formatText(base)));
  });

  it('the only difference is the coverage credit keys', () => {
    assert.equal(base.coverage_credit.covered, 0, 'without credit the turns are misses');
    assert.equal(credited.coverage_credit.covered, 2, 'the credit notes cover both turns');
    assert.equal(base.coverage_need_first_credit.covered, 0);
    assert.equal(credited.coverage_need_first_credit.covered, 2);
    // The non-credit coverage numbers are untouched too.
    assert.deepEqual(credited.coverage, base.coverage);
    assert.deepEqual(credited.coverage_need_first, base.coverage_need_first);
  });
});

describe('the GATE HEALTH formatter renders advisories as [ADVISORY] lines', () => {
  // While the coverage label is unvalidated a fired coverage_drop is ADVISORY, so the block
  // keeps its `GATE HEALTH ok` line and prints the advisory on its own line (after any alarms).
  it('prints GATE HEALTH ok then the [ADVISORY] lines when only advisories exist', () => {
    const lines = gonogo.fmtGateHealth({
      ok: true,
      signals: [],
      advisories: [{ code: 'coverage_drop', detail: 'coverage -40 pp over the newest 30 vs the previous 30' }],
      drop_windows: { coverage_drop: { n: 60, window: 30, enough: true, delta_pp: -40, ci95: [-58.3, -21.7], fired: true } },
    });
    assert.equal(lines[0], '  GATE HEALTH ok');
    assert.match(lines[1], /^ {2}\[ADVISORY\] coverage_drop coverage -40 pp/);
    assert.ok(lines.every((line) => !line.includes('[ALARM]')), 'no ALARM line when only advisories exist');
    assert.ok(lines.some((line) => line.includes('coverage_drop measured')), 'the window line still prints');
  });

  it('prints alarms BEFORE advisories when both exist', () => {
    const lines = gonogo.fmtGateHealth({
      ok: false,
      signals: [{ code: 'useful_drop', detail: 'primary useful -20 pp' }],
      advisories: [{ code: 'coverage_drop', detail: 'coverage -40 pp' }],
    });
    const alarmAt = lines.findIndex((line) => line.includes('[ALARM] useful_drop'));
    const advisoryAt = lines.findIndex((line) => line.includes('[ADVISORY] coverage_drop'));
    assert.ok(alarmAt >= 0 && advisoryAt > alarmAt, 'the advisory follows the alarm');
    assert.ok(!lines.includes('  GATE HEALTH ok'), 'no ok line when a signal fired');
  });
});

describe('labelDegenerate flags a one-class label and its DEGENERATE line suffix', () => {
  it('the live case {yes:1,no:341,unclear:0} is degenerate, majority `no`', () => {
    const counts = { yes: 1, no: 341, unclear: 0 };
    const result = coverage.labelDegenerate(counts);
    assert.equal(result.degenerate, true);
    assert.equal(result.n, 342);
    assert.equal(result.majority, 'no');
    assert.ok(Math.abs(result.share - 341 / 342) < 1e-12, `share must be 341/342, got ${result.share}`);
    // The printed form: 1 dp, the majority class, and the row count.
    assert.equal(coverage.degenerateSuffix(counts), ' DEGENERATE (99.7% no over n=342)');
  });

  it('n below minN is never degenerate, whatever the share', () => {
    const counts = { yes: 35, no: 7, unclear: 5 }; // n = 47 < 100
    const result = coverage.labelDegenerate(counts);
    assert.equal(result.degenerate, false);
    assert.equal(result.n, 47);
    assert.equal(result.majority, 'yes');
    assert.equal(coverage.degenerateSuffix(counts), '', 'no suffix when not degenerate');
  });

  it('an empty label has no majority and is not degenerate', () => {
    const result = coverage.labelDegenerate({ yes: 0, no: 0, unclear: 0 });
    assert.equal(result.degenerate, false);
    assert.equal(result.n, 0);
    assert.equal(result.share, 0);
    assert.equal(result.majority, null);
  });

  it('the 98% boundary is inclusive at n = 100', () => {
    const atBoundary = coverage.labelDegenerate({ yes: 98, no: 2, unclear: 0 });
    assert.equal(atBoundary.n, 100);
    assert.equal(atBoundary.share, 0.98);
    assert.equal(atBoundary.degenerate, true);
    assert.equal(atBoundary.majority, 'yes');
    // One more minority row and the share falls below the bar.
    assert.equal(coverage.labelDegenerate({ yes: 97, no: 3, unclear: 0 }).degenerate, false);
  });

  it('minN / maxShare are overridable', () => {
    assert.equal(coverage.labelDegenerate({ yes: 5, no: 5, unclear: 0 }, { minN: 10, maxShare: 0.5 }).degenerate, true);
    assert.equal(coverage.labelDegenerate({ yes: 4, no: 4, unclear: 2 }, { minN: 10, maxShare: 0.5 }).degenerate, false);
  });

  it('the need-first COVERAGE line prints the DEGENERATE suffix when the label is one class', () => {
    // 100 turns, one `yes` and 99 `no` under needed_first: a label so one-sided no coverage estimate can use it.
    const ledgerRows = []; const entries = [];
    for (let i = 0; i < 100; i += 1) {
      const receiptId = `deg-r${i}`;
      ledgerRows.push(wireRow(receiptId, { prompt_id: `deg-p${i}`, note_ids: [] }));
      entries.push([receiptId, '', null, { needed: i === 0 ? 'yes' : 'no', neededFirst: i === 0 ? 'yes' : 'no' }]);
    }
    const report = gonogo.analyze({ ledgerRows, sameFamily: family(entries), windowDays: 7, now: NOW });
    assert.deepEqual(report.coverage_need_first.label_counts, { yes: 1, no: 99, unclear: 0 });
    const line = gonogo.formatText(report).split('\n').find((row) => row.includes('COVERAGE need-first'));
    assert.match(line, /DEGENERATE \(99\.0% no over n=100\)$/);
    // The pooled-card line is NOT scoped by this label and carries no suffix.
    const pooled = gonogo.formatText(report).split('\n').find((row) => row.includes('COVERAGE pooled-card'));
    assert.ok(!pooled.includes('DEGENERATE'), 'the alarm is on the needed_first line only');
  });

  it('a small balanced label prints no DEGENERATE suffix', () => {
    const ledgerRows = []; const entries = [];
    for (let i = 0; i < 10; i += 1) {
      const receiptId = `bal-r${i}`;
      ledgerRows.push(wireRow(receiptId, { prompt_id: `bal-p${i}`, note_ids: [] }));
      entries.push([receiptId, '', null, { needed: i < 5 ? 'yes' : 'no', neededFirst: i < 5 ? 'yes' : 'no' }]);
    }
    const report = gonogo.analyze({ ledgerRows, sameFamily: family(entries), windowDays: 7, now: NOW });
    assert.equal(report.coverage_need_first.label_counts.n, undefined, 'label_counts carries class keys, not n');
    assert.deepEqual(report.coverage_need_first.label_counts, { yes: 5, no: 5, unclear: 0 });
    const line = gonogo.formatText(report).split('\n').find((row) => row.includes('COVERAGE need-first'));
    assert.ok(!line.includes('DEGENERATE'), `below minN the label is not flagged: ${line}`);
  });
});

// ── The pure label-collapse rule ────────────────────────────────────────────────
// A judge label with at least `labelCollapseMinRows` (50) non-null values that holds exactly ONE class
// measures nothing and alarms. The two receipt-level NEED labels ride on `labelRows`; the note-level
// `relevance` rides on the delivery-ordered `primaryNotes` rows. `assessGateHealth` is pure, so these
// are plain in-memory fixtures — no brain, no temp dir.

describe('gate health raises label_collapse on a one-class judge label', () => {
  const many = (n, value) => Array.from({ length: n }, () => value);

  it('50 `needed_first` rows, one class → label_collapse (label, class, rows)', () => {
    const result = gateHealth.assessGateHealth({ attempts: [], labelRows: many(50, { needed_first: 'no' }) });
    assert.equal(result.ok, false);
    const signal = result.signals.find((s) => s.code === 'label_collapse');
    assert.ok(signal, 'the collapsed label alarms');
    assert.equal(signal.label, 'needed_first');
    assert.equal(signal.class, 'no');
    assert.equal(signal.rows, 50);
    assert.ok(gateHealth.SIGNAL_CODES.includes('label_collapse'), 'it is a closed signal code');
  });

  it('49 rows is under the floor → not raised, and the stale window is reported', () => {
    const result = gateHealth.assessGateHealth({ attempts: [], labelRows: many(49, { needed_first: 'no' }) });
    assert.equal(result.ok, true);
    assert.deepEqual(result.signals, []);
    assert.deepEqual(result.label_check, { rows: 49, min: 50 });
    assert.deepEqual(gateHealth.fmtLabelCheck(result.label_check), ['  label check: 49 < 50']);
  });

  it('two classes over 50 rows is a real label → not raised', () => {
    const labelRows = [...many(25, { needed_first: 'no' }), ...many(25, { needed_first: 'yes' })];
    const result = gateHealth.assessGateHealth({ attempts: [], labelRows });
    assert.equal(result.ok, true);
    assert.deepEqual(result.signals, []);
  });

  it('an all-null window is "not judged", never a collapse', () => {
    const result = gateHealth.assessGateHealth({ attempts: [], labelRows: many(50, { needed: null, needed_first: null }) });
    assert.equal(result.ok, true);
    assert.deepEqual(result.signals, []);
  });

  it('checks the pooled `needed` label as well as `needed_first`', () => {
    const result = gateHealth.assessGateHealth({ attempts: [], labelRows: many(60, { needed: 'yes' }) });
    assert.deepEqual(result.signals.map((s) => `${s.label}=${s.class}`), ['needed=yes']);
  });

  it('checks the note-level `relevance` through the existing primaryNotes input', () => {
    const primaryNotes = many(50, { useful: 0, relevance: 'irrelevant', session_id: 's', at_ms: 0 });
    const result = gateHealth.assessGateHealth({ attempts: [], primaryNotes });
    assert.deepEqual(result.signals.map((s) => s.label), ['relevance']);
  });

  it('a missing labelRows raises nothing and returns no label_check (today’s callers are unchanged)', () => {
    const result = gateHealth.assessGateHealth({ attempts: [], shadowVerdicts: [] });
    assert.deepEqual(result, { ok: true, signals: [], advisories: [] });
    assert.equal('label_check' in result, false, 'no label check without label rows');
  });
});

// ── The report surfaces the collapse and gates on it ─────────────────────────────
// The same alarm, driven through `analyze`/`formatText` — the report path the go/no-go runs. Exit code 3
// is the report's own rule (`gateHealthExitCode`), the one `main` applies.

describe('the report alarms on a collapsed need label and its exit code is 3', () => {
  // 50 receipt-level label rows at the checking floor: `needed` alternates (a real two-class label),
  // `needed_first` is 'no' on every one — the live 161/161 collapse, at n = 50.
  const entries = [];
  for (let i = 0; i < 50; i += 1) {
    entries.push([`lc${i}`, '', null, { needed: i % 2 ? 'yes' : 'no', neededFirst: 'no' }]);
  }
  entries.push(['lc0', NOTE_A, 'relevant'], ['lc1', NOTE_B, 'partial']);
  const ledgerRows = entries.filter(([, noteId]) => !noteId).map(([receiptId]) => wireRow(receiptId));
  const report = gonogo.analyze({ ledgerRows, sameFamily: family(entries), cross: null, attempts: [], windowDays: 7, now: NOW });

  it('prints one [ALARM] label_collapse line naming needed_first, its class and rows', () => {
    assert.match(gonogo.formatText(report), /\[ALARM\] label_collapse needed_first label holds ONE class 'no' over 50 rows/);
  });

  it('the collapse alone sets the gate-health exit code to 3', () => {
    assert.equal(report.gate_health.ok, false);
    assert.equal(gateHealth.gateHealthExitCode(report.gate_health), 3);
    assert.equal(gonogo.gateHealthExitCode(report.gate_health), 3, 'the report re-exports the same rule');
  });

  it('a label window under the floor prints the stale `label check: n < 50` line instead', () => {
    const small = family([['sc0', '', null, { needed: 'yes', neededFirst: 'no' }], ['sc0', NOTE_A, 'relevant']]);
    const smallReport = gonogo.analyze({ ledgerRows: [wireRow('sc0')], sameFamily: small, cross: null, attempts: [], windowDays: 7, now: NOW });
    assert.deepEqual(smallReport.gate_health.label_check, { rows: 1, min: 50 });
    assert.match(gonogo.formatText(smallReport), /label check: 1 < 50/);
  });
});
