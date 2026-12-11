'use strict';

// The memory-usage report's `effectiveness` section, lib/memory-report-effectiveness.js.
//
//   On a fixture `memory_judgments` table the section's numbers equal the HAND-COMPUTED values:
//          judged injections / shown notes, precision@shown, precision by rank 1..5, abstention
//          violation, the needed=no share, utilization, misled (and its share), the same per job_kind,
//          the judge model(s) and rubric version(s), and the owner-agreement κ + its status.
//          A brain with no `memory_judgments` table degrades the WHOLE section to `{unavailable:
//          'table_missing'}` — never to zeros.
//
// The table is built with the SAME DDL function the migration ladder calls
// (brain/mcp-usage-schema.js `ensureMemoryJudgmentsSchema`), over temp files under os.tmpdir(); no
// live data dir, no port, no network, no model call. Every id here is invented.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const { ensureMemoryJudgmentsSchema } = require('../brain/mcp-usage-schema');
const effectiveness = require('../lib/memory-report-effectiveness');
const { buildReport, renderText } = require('../bin/memory-usage-report');

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'wme-'));
const SINCE = '2026-11-01';
const IN_WINDOW = Date.parse('2026-11-10T00:00:00Z');
const BEFORE_WINDOW = Date.parse('2026-10-01T00:00:00Z');

// ── the hand-computed fixture ─────────────────────────────────────────────────────────────────────
// Five shown notes over three judged injections:
//   r1: n1 relevant/used rank1, n2 partial/ignored rank2   (job_kind 'recall', needed yes)
//   r2: n3 irrelevant/ignored rank1, n4 stale_or_wrong/used rank3 (job_kind 'recall', needed no)
//   r3: n5 relevant/used rank1                              (job_kind 'other',  needed unclear)
// precision@shown = (2 relevant + 0.5·1 partial) / 5 = 0.5
// precision by rank: r1 = (1 + 0.5·0)/1 … ranks 1: n1,n3,n5 → 2/3 ; 2: n2 → 0.5 ; 3: n4 → 0 ; 4,5: null
// utilization = used/(relevant+partial) = 3/(2+1) = 1
// misled = stale_or_wrong AND used = 1 ; misled_share = 1/5 = 0.2
// abstention violation = 1/3 (only r2 shows no bearing note) ; needed=no share = 1/3
// by job_kind: recall → 2 injections / 4 notes / (1 + 0.5)/4 = 0.375 ; other → 1 / 1 / 1
// owner agreement: 5 pairs → 'uncalibrated: n<30' with κ = 0.48/0.68 ≈ 0.70588
const NOTE_ROWS = [
  ['r1', 'n1', 'relevant', 'used', 1, 'recall'],
  ['r1', 'n2', 'partial', 'ignored', 2, 'recall'],
  ['r2', 'n3', 'irrelevant', 'ignored', 1, 'recall'],
  ['r2', 'n4', 'stale_or_wrong', 'used', 3, 'recall'],
  ['r3', 'n5', 'relevant', 'used', 1, 'other'],
];
const INJECTION_ROWS = [
  ['r1', 'yes', 'recall'],
  ['r2', 'no', 'recall'],
  ['r3', 'unclear', 'other'],
];
const OWNER_ROWS = [
  ['r1', 'n1', 'relevant'],
  ['r1', 'n2', 'partial'],
  ['r2', 'n3', 'irrelevant'],
  ['r2', 'n4', 'relevant'], // the model said stale_or_wrong: the one disagreement
  ['r3', 'n5', 'relevant'],
];

const INSERT = `INSERT INTO memory_judgments
  (receipt_id, note_id, judge, relevance, usage, needed, owner_correction, arm, rank, score,
   job_kind, judge_model, rubric_version, session_id, prompt_id, injected_at_ms, judged_at)
  VALUES (?, ?, ?, ?, ?, ?, NULL, 'inject', ?, ?, ?, 'judge-model-x', 1, 's', 'p', ?, '2026-11-10T00:00:00Z')`;

function seed(db, { judge = 'model', noteRows = NOTE_ROWS } = {}) {
  for (const [receipt, note, relevance, usage, rank, jobKind] of noteRows) {
    db.prepare(INSERT).run(receipt, note, judge, relevance, usage, null, rank, 0.5, jobKind, IN_WINDOW);
  }
  if (judge === 'model') {
    for (const [receipt, needed, jobKind] of INJECTION_ROWS) {
      db.prepare(INSERT).run(receipt, '', judge, null, null, needed, null, null, jobKind, IN_WINDOW);
    }
  }
  for (const [receipt, note, relevance] of OWNER_ROWS) {
    db.prepare(INSERT).run(receipt, note, 'owner', relevance, null, null, null, null, null, IN_WINDOW);
  }
  // One row OUTSIDE the window: it must not be counted by any metric.
  db.prepare(INSERT).run('r-old', 'n-old', 'model', 'relevant', 'used', null, 1, 1, 'recall', BEFORE_WINDOW);
}

let fullPath = null;
let emptyTablePath = null;
let noTablePath = null;

before(() => {
  fullPath = path.join(TMP_ROOT, 'full.db');
  const full = new Database(fullPath);
  ensureMemoryJudgmentsSchema(full);
  seed(full);
  full.close();

  emptyTablePath = path.join(TMP_ROOT, 'empty.db');
  const empty = new Database(emptyTablePath);
  ensureMemoryJudgmentsSchema(empty);
  empty.close();

  noTablePath = path.join(TMP_ROOT, 'none.db');
  const none = new Database(noTablePath);
  none.exec('CREATE TABLE memories (id TEXT PRIMARY KEY)');
  none.close();
});

after(() => {
  fs.rmSync(TMP_ROOT, { recursive: true, force: true });
});

function openFull() {
  return new Database(fullPath, { readonly: true, fileMustExist: true });
}

describe('effectiveness numbers equal the hand-computed values', () => {
  it('computes every report metric over the window', () => {
    const db = openFull();
    try {
      const section = effectiveness.effectivenessSection(db, SINCE);
      assert.equal(section.source, 'brain');
      assert.equal(section.since, SINCE);
      assert.equal(section.judged_injections, 3);
      assert.equal(section.shown_notes, 5);
      assert.equal(section.precision_at_shown, 0.5);
      assert.equal(section.abstention_violation, 1 / 3);
      assert.equal(section.needed_no_share, 1 / 3);
      assert.equal(section.utilization, 1);
      assert.equal(section.misled, 1);
      assert.equal(section.misled_share, 0.2);

      const ranks = new Map(section.precision_by_rank.map((row) => [row.rank, row]));
      assert.deepEqual([...ranks.keys()], [1, 2, 3, 4, 5]);
      assert.equal(ranks.get(1).notes, 3);
      assert.equal(ranks.get(1).precision, 2 / 3);
      assert.equal(ranks.get(2).notes, 1);
      assert.equal(ranks.get(2).precision, 0.5);
      assert.equal(ranks.get(3).notes, 1);
      assert.equal(ranks.get(3).precision, 0);
      assert.equal(ranks.get(4).notes, 0);
      assert.equal(ranks.get(4).precision, null);
      assert.equal(ranks.get(5).precision, null);

      assert.deepEqual(section.judge_models, ['judge-model-x']);
      assert.deepEqual(section.rubric_versions, [1]);

      // Agreement is reported PER judge model id (here a single one).
      assert.equal(section.calibration.by_judge_model.length, 1);
      assert.equal(section.calibration.by_judge_model[0].judge_model, 'judge-model-x');
      assert.equal(section.calibration.by_judge_model[0].pairs, 5);
      assert.equal(section.calibration.by_judge_model[0].status, 'uncalibrated: n<30');
      assert.ok(Math.abs(section.calibration.by_judge_model[0].kappa - (0.48 / 0.68)) < 1e-9);
    } finally {
      db.close();
    }
  });

  it('splits the same metrics by job_kind', () => {
    const db = openFull();
    try {
      const section = effectiveness.effectivenessSection(db, SINCE);
      assert.deepEqual(section.by_job_kind.map((row) => row.job_kind), ['other', 'recall']);
      const recall = section.by_job_kind.find((row) => row.job_kind === 'recall');
      assert.equal(recall.judged_injections, 2);
      assert.equal(recall.shown_notes, 4);
      assert.equal(recall.precision_at_shown, 0.375);
      assert.equal(recall.utilization, 1);
      assert.equal(recall.misled, 1);
      const other = section.by_job_kind.find((row) => row.job_kind === 'other');
      assert.equal(other.judged_injections, 1);
      assert.equal(other.shown_notes, 1);
      assert.equal(other.precision_at_shown, 1);
      assert.equal(other.misled, 0);
    } finally {
      db.close();
    }
  });

  it('an EMPTY table is a real reading with null ratios, never 0', () => {
    const db = new Database(emptyTablePath, { readonly: true, fileMustExist: true });
    try {
      const section = effectiveness.effectivenessSection(db, SINCE);
      assert.equal(section.unavailable, undefined);
      assert.equal(section.judged_injections, 0);
      assert.equal(section.shown_notes, 0);
      assert.equal(section.precision_at_shown, null);
      assert.equal(section.utilization, null);
      assert.equal(section.abstention_violation, null);
      assert.equal(section.misled, 0);
      assert.equal(section.misled_share, null);
      assert.deepEqual(section.calibration.by_judge_model, []);
    } finally {
      db.close();
    }
  });

  it('a brain with no memory_judgments degrades the whole section (never zeros)', () => {
    const db = new Database(noTablePath, { readonly: true, fileMustExist: true });
    try {
      assert.deepEqual(effectiveness.effectivenessSection(db, SINCE), { unavailable: 'table_missing' });
    } finally {
      db.close();
    }
  });
});

describe('the section is wired into the report through the same read-only handle', () => {
  it('buildReport carries the seeded numbers and renderText prints the block', () => {
    const report = buildReport({ brainDb: fullPath, telemetryDb: null, since: SINCE });
    assert.equal(report.effectiveness.judged_injections, 3);
    assert.equal(report.effectiveness.precision_at_shown, 0.5);
    const text = renderText(report);
    assert.ok(text.includes('## effectiveness'));
    assert.ok(text.includes('precision@shown: 50.0%'));
    assert.ok(text.includes('uncalibrated: n<30'));
  });

  it('a brain without the table reports {unavailable: table_missing} in the report', () => {
    const report = buildReport({ brainDb: noTablePath, telemetryDb: null, since: SINCE });
    assert.deepEqual(report.effectiveness, { unavailable: 'table_missing' });
  });
});

describe('the calibration helpers', () => {
  it('cohenKappa is null on no pairs and on a degenerate marginal', () => {
    assert.equal(effectiveness.cohenKappa([]), null);
    assert.equal(effectiveness.cohenKappa([{ model: 'relevant', owner: 'relevant' }]), null);
  });

  it('calibrationStatus uses the < 30 pairs and κ < 0.6 floors, printing the κ value', () => {
    assert.equal(effectiveness.calibrationStatus(29, 0.9), effectiveness.UNCALIBRATED_SMALL_N);
    assert.equal(effectiveness.calibrationStatus(30, 0.5), 'uncalibrated: κ=0.500');
    assert.equal(effectiveness.calibrationStatus(30, null), 'uncalibrated: κ=null');
    assert.equal(effectiveness.calibrationStatus(30, 0.6), 'calibrated');
    assert.equal(effectiveness.calibrationStatus(100, 0.75), 'calibrated');
  });

  it('the pure metric helpers never invent a value from an empty denominator', () => {
    assert.equal(effectiveness.ratio(1, 0), null);
    assert.equal(effectiveness.ratio(1, 4), 0.25);
    assert.equal(effectiveness.precisionOf([]), null);
    assert.equal(effectiveness.utilizationOf([]), null);
    assert.equal(effectiveness.misledOf([]), 0);
  });
});

// ── κ is computed PER judge model ────────────────────────────────────────────────────────────────
// Three judge models share one fixture table, each with its own hand-computed κ:
//   judge-small  29 pairs → fewer than the 30-pair floor: "uncalibrated: n<30"
//   judge-low    30 pairs → po = 20/30, pe = 0.5 → κ = (2/3 − 0.5)/0.5 = 1/3 ≈ 0.333: "uncalibrated: κ=0.333"
//   judge-high   40 pairs → po = 34/40 = 0.85, pe = 0.5² + 0.25² + 0.25² = 0.375 → κ = 0.475/0.625 = 0.76: "calibrated"
const PER_MODEL_INSERT = `INSERT INTO memory_judgments
  (receipt_id, note_id, judge, relevance, usage, needed, owner_correction, arm, rank, score,
   job_kind, judge_model, rubric_version, session_id, prompt_id, injected_at_ms, judged_at)
  VALUES (?, ?, ?, ?, NULL, NULL, NULL, 'inject', 1, 0.5, 'recall', ?, 1, 's', 'p', ?, '2026-11-10T00:00:00Z')`;

function repeatPair(pair, times) {
  return Array.from({ length: times }, () => pair);
}
const SMALL_PAIRS = [...repeatPair(['relevant', 'relevant'], 15), ...repeatPair(['irrelevant', 'irrelevant'], 14)];
const LOW_PAIRS = [
  ...repeatPair(['relevant', 'relevant'], 10),
  ...repeatPair(['relevant', 'irrelevant'], 5),
  ...repeatPair(['irrelevant', 'relevant'], 5),
  ...repeatPair(['irrelevant', 'irrelevant'], 10),
];
const HIGH_PAIRS = [
  ...repeatPair(['relevant', 'relevant'], 18),
  ...repeatPair(['partial', 'partial'], 8),
  ...repeatPair(['irrelevant', 'irrelevant'], 8),
  ...repeatPair(['relevant', 'partial'], 1),
  ...repeatPair(['relevant', 'irrelevant'], 1),
  ...repeatPair(['partial', 'relevant'], 1),
  ...repeatPair(['partial', 'irrelevant'], 1),
  ...repeatPair(['irrelevant', 'relevant'], 1),
  ...repeatPair(['irrelevant', 'partial'], 1),
];

let perModelPath = null;

function seedPairs(db, judgeModel, pairs) {
  pairs.forEach(([modelRelevance, ownerRelevance], index) => {
    const receipt = `${judgeModel}-r${index}`;
    const note = `${judgeModel}-n${index}`;
    db.prepare(PER_MODEL_INSERT).run(receipt, note, 'model', modelRelevance, judgeModel, IN_WINDOW);
    db.prepare(PER_MODEL_INSERT).run(receipt, note, 'owner', ownerRelevance, null, IN_WINDOW);
  });
}

describe('κ is computed per judge model on relevance', () => {
  before(() => {
    perModelPath = path.join(TMP_ROOT, 'per-model.db');
    const db = new Database(perModelPath);
    ensureMemoryJudgmentsSchema(db);
    seedPairs(db, 'judge-small', SMALL_PAIRS);
    seedPairs(db, 'judge-low', LOW_PAIRS);
    seedPairs(db, 'judge-high', HIGH_PAIRS);
    db.close();
  });

  it('reports one entry per judge_model, each with its own κ, n and banner', () => {
    const db = new Database(perModelPath, { readonly: true, fileMustExist: true });
    try {
      const section = effectiveness.effectivenessSection(db, SINCE);
      const by = new Map(section.calibration.by_judge_model.map((entry) => [entry.judge_model, entry]));
      assert.deepEqual([...by.keys()].sort(), ['judge-high', 'judge-low', 'judge-small']);

      assert.equal(by.get('judge-small').pairs, 29);
      assert.equal(by.get('judge-small').status, 'uncalibrated: n<30');

      assert.equal(by.get('judge-low').pairs, 30);
      assert.ok(Math.abs(by.get('judge-low').kappa - (1 / 3)) < 1e-9, `κ=${by.get('judge-low').kappa}`);
      assert.equal(by.get('judge-low').status, 'uncalibrated: κ=0.333');

      assert.equal(by.get('judge-high').pairs, 40);
      assert.ok(Math.abs(by.get('judge-high').kappa - 0.76) < 1e-9, `κ=${by.get('judge-high').kappa}`);
      assert.equal(by.get('judge-high').status, 'calibrated');
    } finally {
      db.close();
    }
  });

  it('prints one owner-agreement line per judge model', () => {
    const text = renderText(buildReport({ brainDb: perModelPath, telemetryDb: null, since: SINCE }));
    assert.ok(text.includes('uncalibrated: n<30'), 'the 29-pair rater is under the floor');
    assert.ok(text.includes('uncalibrated: κ=0.333'), 'the low-κ rater prints its value');
    assert.ok(text.includes('owner agreement [judge-high]: 0.760 over 40 pairs — calibrated'), text.slice(0, 400));
  });
});
