'use strict';

// The live go/no-go report:
// bin/memory-retrieval-gonogo.js — the report that turns the planner telemetry
// (CTM's `memory_injections` ledger + the brain's `memory_judgments` verdicts) into a PASS / FAIL /
// INSUFFICIENT verdict, per judge and per arm.
//
//   * Precision (relevant / rel+partial / noise) for planned vs lexical vs declined, per judge.
//   * The gates: planned precision >= PLANNED_MIN_PRECISION percent (an ABSOLUTE bar since
//            the holdout was retired) on >= 50 cross-family pairs; owner-turn recall p95 <=
//            RECALL_P95_MS (raised from 1,500 to 3,000);
//            fallback_* <= 10% of non-gated turns. NEVER PASS without enough cross-family traffic (the
//            memory-review.js:16 rule) — it prints INSUFFICIENT instead.
//   * The cross-family judge resolves from ITS OWN `model_defaults` row and makes ZERO
//            provider requests while that row is unset; when it is set, the report re-judges the same
//            pairs in memory and prints the two judges' agreement.
//
// Hermetic: a cloned fixture brain (tests/helpers/temp-brain-db.js) and a test-owned ledger sqlite
// file under the test tmpdir. The model seam is a FAKE — no network, no port, no live brain.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const brain = require('../brain');
const gonogo = require('../bin/memory-retrieval-gonogo');
// The "rubric-current" population literal IS the judge's rubric (judge.RUBRIC_VERSION) — never a bare 2,
// which silently stops matching the PRIMARY population as soon as the judge's card changes.
const judge = require('../memory/memory-judge');
const gateHealth = require('../memory/memory-gate-health');
const { cloneDb } = require('../tests/helpers/temp-brain-db');

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'wgn-'));
const NOW = Date.parse('2026-11-25T00:00:00Z');
const OLD_MS = NOW - 3 * 60 * 60 * 1000;

const NOTE_A = 'knowledge:gonogo-note-a';
const NOTE_B = 'knowledge:gonogo-note-b';
const CROSS_MODEL = 'claude-haiku-4-5-20251001';

let dataDir = null;

function insertNote(id, subject) {
  brain.getDb().prepare(`
    INSERT INTO knowledge (id, category, subject, predicate, object, confidence, first_seen, last_confirmed, status, extraction_method, metadata_json)
    VALUES (?, 'fact', ?, 'is', 'a remembered fact', 0.9, '2026-11-01T00:00:00Z', '2026-11-01T00:00:00Z', 'active', 'llm', NULL)
  `).run(id, subject);
}

/** One CTM wire row (the shape the ledger read produces). */
function wireRow(receiptId, overrides = {}) {
  return {
    receipt_id: receiptId, session_id: 'sess-1', prompt_id: `p-${receiptId}`, client: 'claude',
    arm: 'inject', outcome: 'delivered', job_kind: 'recall',
    note_ids: [NOTE_A], elapsed_ms: 400, at_ms: OLD_MS,
    plan_outcome: 'planned', planner_ms: 512, ...overrides,
  };
}

/** A test-owned ledger sqlite file, with or without the v85 plan columns. */
function writeLedger(filePath, rows, { planColumns = true } = {}) {
  const Database = require('better-sqlite3');
  const db = new Database(filePath);
  try {
    db.exec(`CREATE TABLE memory_injections (
      receipt_id TEXT PRIMARY KEY, session_id TEXT, prompt_id TEXT, client TEXT, arm TEXT, outcome TEXT,
      carrier_stage TEXT, job_kind TEXT, note_ids_json TEXT, ranks_json TEXT, scores_json TEXT,
      notice_chars INTEGER, elapsed_ms INTEGER, holdout_u TEXT, at_ms INTEGER, updated_at_ms INTEGER
      ${planColumns ? ', plan_outcome TEXT, planner_ms INTEGER' : ''})`);
    const insert = db.prepare(`INSERT INTO memory_injections
      (receipt_id, session_id, prompt_id, client, arm, outcome, carrier_stage, job_kind, note_ids_json,
       ranks_json, scores_json, notice_chars, elapsed_ms, holdout_u, at_ms, updated_at_ms${planColumns ? ', plan_outcome, planner_ms' : ''})
      VALUES (@receipt_id, @session_id, @prompt_id, @client, @arm, @outcome, NULL, @job_kind, @note_ids_json,
       @ranks_json, @scores_json, NULL, @elapsed_ms, NULL, @at_ms, @at_ms${planColumns ? ', @plan_outcome, @planner_ms' : ''})`);
    for (const row of rows) {
      insert.run({
        receipt_id: row.receipt_id, session_id: row.session_id, prompt_id: row.prompt_id, client: row.client,
        arm: row.arm, outcome: row.outcome, job_kind: row.job_kind,
        note_ids_json: JSON.stringify(row.note_ids || []), ranks_json: JSON.stringify(row.ranks || []),
        scores_json: JSON.stringify(row.scores || []), elapsed_ms: row.elapsed_ms == null ? null : row.elapsed_ms,
        at_ms: row.at_ms, plan_outcome: row.plan_outcome || null, planner_ms: row.planner_ms == null ? null : row.planner_ms,
      });
    }
  } finally { db.close(); }
}

/** A fake completion seam: extract the shown ids from the card, label each from `byLabel`. */
function fakeComplete(byLabel = () => 'relevant') {
  const calls = [];
  const complete = async (args) => {
    calls.push(args);
    const card = args.messages.map((m) => m.content).join('\n');
    const ids = [...card.matchAll(/^- id=(\S+)/gm)].map((m) => m[1]);
    return JSON.stringify({ needed: 'yes', notes: ids.map((id) => ({ id, relevance: byLabel(id), usage: 'used' })) });
  };
  return { complete, calls };
}

/** A CTM stub that answers turns for every receipt. */
function ctmStub() {
  return {
    getInjectionTurn: async ({ receiptId }) => ({
      receipt_id: receiptId, prompt_text: 'What is the deploy window?', reply_text: 'Tuesday.', next_prompt_text: '',
    }),
    listInjections: async () => ({ rows: [], next_cursor: null }),
  };
}

/** Verdicts keyed `receipt\u0000note`, the shape readModelJudgments builds. */
function labelsFor(entries) {
  const byKey = new Map();
  for (const [receiptId, noteId, relevance] of entries) {
    byKey.set(`${receiptId}\u0000${noteId}`, { receipt_id: receiptId, note_id: noteId, relevance, usage: 'used' });
  }
  return { byKey, neededByReceipt: new Map() };
}

/**
 * Verdicts keyed `receipt\u0000note`, WITH the verdict's own time (`injected_at_ms`) and the
 * receipt's judge `needed` label — the two extra fields the post-gate tables read.
 * Entry shape: `[receiptId, noteId, relevance, needed, injectedAtMs]`.
 */
function postFamily(entries) {
  const byKey = new Map();
  const neededByReceipt = new Map();
  for (const [receiptId, noteId, relevance, needed = null, injectedAtMs = OLD_MS] of entries) {
    byKey.set(`${receiptId}\u0000${noteId}`, {
      receipt_id: receiptId, note_id: noteId, relevance, usage: 'used', injected_at_ms: injectedAtMs,
    });
    neededByReceipt.set(receiptId, needed);
  }
  return { byKey, neededByReceipt };
}

/** A test-owned telemetry sqlite file with `session_diagnostics` attempt rows. */
function writeTelemetry(filePath, rows) {
  const Database = require('better-sqlite3');
  const db = new Database(filePath);
  try {
    db.exec(`CREATE TABLE session_diagnostics (
      id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, event TEXT, details_json TEXT, created_at TEXT)`);
    const insert = db.prepare('INSERT INTO session_diagnostics (session_id, event, details_json, created_at) VALUES (?, ?, ?, ?)');
    for (const row of rows) insert.run('sess-1', 'agent-memory-attempt', row.details_json, row.created_at);
  } finally { db.close(); }
}

/** Run `main` in-process, capturing stdout text and the exit code it set (restores both). */
async function runMain(argv) {
  const chunks = [];
  const originalWrite = process.stdout.write;
  const savedExitCode = process.exitCode;
  process.stdout.write = (chunk) => { chunks.push(String(chunk)); return true; };
  try {
    await gonogo.main(argv);
    return { text: chunks.join(''), exitCode: process.exitCode };
  } finally {
    process.stdout.write = originalWrite;
    process.exitCode = savedExitCode;
  }
}

before(() => {
  dataDir = fs.mkdtempSync(path.join(TMP_ROOT, 'brain-'));
  cloneDb(dataDir);
  insertNote(NOTE_A, 'Deploy window');
  insertNote(NOTE_B, 'Zebra stripes');
});

after(() => {
  brain.closeDb();
  fs.rmSync(TMP_ROOT, { recursive: true, force: true });
});

describe('the ledger read is version-stable', () => {
  it('reads plan_outcome/planner_ms from a v85 ledger', () => {
    const file = path.join(TMP_ROOT, 'v85.db');
    writeLedger(file, [wireRow('rcpt-v85', { plan_outcome: 'planned', planner_ms: 512 })], { planColumns: true });
    const rows = gonogo.readLedgerFile(file);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].plan_outcome, 'planned');
    assert.equal(rows[0].planner_ms, 512);
    assert.deepEqual(rows[0].note_ids, [NOTE_A]);
  });

  it('lists a pre-v85 ledger with null plan fields, never a missing key', () => {
    const file = path.join(TMP_ROOT, 'pre85.db');
    writeLedger(file, [wireRow('rcpt-pre85')], { planColumns: false });
    const rows = gonogo.readLedgerFile(file);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].plan_outcome, null);
    assert.equal(rows[0].planner_ms, null);
    assert.ok('plan_outcome' in rows[0] && 'planner_ms' in rows[0]);
  });
});

describe('analyze: per-judge per-outcome precision', () => {
  it('buckets planned / lexical / declined and computes precision on the same-family judge', () => {
    const ledgerRows = [
      wireRow('p1'), wireRow('p2'),
      wireRow('l1', { plan_outcome: 'fallback_timeout' }),
      wireRow('h1', { arm: 'shadow', outcome: 'selected', plan_outcome: null }),
      wireRow('d1', { plan_outcome: 'declined' }),
    ];
    const sameFamily = labelsFor([
      ['p1', NOTE_A, 'relevant'], ['p2', NOTE_A, 'irrelevant'], ['l1', NOTE_A, 'irrelevant'],
      ['h1', NOTE_A, 'irrelevant'], ['d1', NOTE_A, 'stale_or_wrong'],
    ]);
    const report = gonogo.analyze({ ledgerRows, sameFamily, cross: null, windowDays: 7, now: NOW });
    const planned = report.judges['same-family'].by_outcome.planned;
    assert.equal(planned.pairs, 2);
    assert.equal(planned.precision_relevant, 50);
    assert.equal(planned.precision_relevant_or_partial, 50);
    assert.equal(planned.noise_share, 50);
    const lexical = report.judges['same-family'].by_outcome.lexical;
    assert.equal(lexical.pairs, 1, 'the inject-arm lexical fallback only');
    assert.equal(lexical.noise_share, 100);
    assert.equal(report.judges['same-family'].by_outcome.declined.precision_relevant, 0);
    assert.equal(report.ledger.buckets.planned, 2);
    assert.equal(report.ledger.buckets.lexical, 1);
    // The lexical bucket is INFORMATIONAL — it never feeds a gate, and with no cross judge the
    // gate reports the skip rather than a number.
    assert.equal(report.gonogo.gates[0].status, 'INSUFFICIENT');
    assert.match(report.gonogo.gates[0].detail, /cross judge skipped \(cross_judge_not_run\)/);
  });

  it('the withheld shadow row is its OWN bucket, kept out of `lexical`', () => {
    const ledgerRows = [
      wireRow('p1'),
      wireRow('l1', { plan_outcome: 'fallback_timeout' }),
      wireRow('h1', { arm: 'shadow', outcome: 'selected', plan_outcome: null }),
    ];
    const report = gonogo.analyze({
      ledgerRows,
      sameFamily: labelsFor([['p1', NOTE_A, 'relevant'], ['l1', NOTE_A, 'irrelevant'], ['h1', NOTE_A, 'relevant']]),
      cross: null, windowDays: 7, now: NOW,
    });
    assert.equal(report.ledger.buckets.lexical, 1, 'the shadow row is NOT counted as lexical');
    assert.equal(report.ledger.buckets.shadow, 1);
    const lexical = report.judges['same-family'].by_outcome.lexical;
    assert.equal(lexical.pairs, 1, 'only the inject-arm fallback, never the withheld note');
    assert.equal(lexical.relevant, 0);
    const shadow = report.judges['same-family'].by_outcome.shadow;
    assert.equal(shadow.pairs, 1);
    assert.equal(shadow.relevant, 1, 'the withheld note is counted HERE');
    // The POST-GATE tables too: the withheld row is its own by_plan bucket and is OUTSIDE `overall`.
    assert.equal(report.post_gate.by_plan.shadow.judged, 1);
    assert.equal(report.post_gate.overall.judged, 2, 'overall counts the two inject rows only');
    assert.equal(report.post_gate.overall.useful, 1, 'p1 relevant; the withheld h1 is NOT in overall');
    for (const line of Object.values(report.post_gate.by_repeat)) assert.equal(line.judged <= 2, true);
    assert.match(gonogo.formatText(report), /shadow \(withheld\)\s+pairs=\s+1\b/);
    assert.match(gonogo.formatText(report), /ledger rows: 3 \(planned 1, lexical 1, declined 0, other 0, shadow 1\)/);
  });

  it('the lexical bucket is fallback_* / planner_unavailable; the shadow row is its own', () => {
    const ledgerRows = [
      wireRow('lex-shadow', { arm: 'shadow', outcome: 'selected', plan_outcome: null }),
      wireRow('lex-timeout', { plan_outcome: 'fallback_timeout' }),
      wireRow('lex-parse', { plan_outcome: 'fallback_parse' }),
      wireRow('lex-unavail', { plan_outcome: 'planner_unavailable' }),
      wireRow('lex-planned', { plan_outcome: 'planned' }),
      wireRow('lex-declined', { plan_outcome: 'declined' }),
      wireRow('lex-off', { plan_outcome: 'planner_off' }),
    ];
    for (const row of ledgerRows) {
      assert.equal(gonogo.outcomeBucket(row) === 'lexical',
        ['lex-timeout', 'lex-parse', 'lex-unavail'].includes(row.receipt_id),
        `lexical bucket of ${row.receipt_id}`);
    }
    assert.equal(gonogo.outcomeBucket(ledgerRows[0]), 'shadow', 'the withheld row is its own bucket');
    const report = gonogo.analyze({ ledgerRows, sameFamily: labelsFor([]), cross: null, windowDays: 7, now: NOW });
    assert.equal(report.ledger.buckets.lexical, 3, 'the three inject-arm lexical fallbacks');
    assert.equal(report.ledger.buckets.shadow, 1, 'the withheld row, on its own');
    assert.equal(report.ledger.buckets.planned, 1);
    assert.equal(report.ledger.buckets.declined, 1);
    assert.equal(report.ledger.buckets.other, 1, 'planner_off stays `other`');
  });
});

describe('evaluateGonogo: PASS / FAIL / INSUFFICIENT', () => {
  const planned = { precision_relevant: 30 };
  function call(overrides) {
    return gonogo.evaluateGonogo({
      crossPairs: 60, crossSkipped: null, planned,
      recallP95: 800, recallSamples: 100, fallbackShare: 0.01, nonGated: 100, ...overrides,
    });
  }

  it('PASSes when every gate clears with enough traffic', () => {
    assert.equal(call({}).status, 'PASS');
  });
  it('gate 1 is the absolute bar, not a holdout ratio', () => {
    assert.equal(gonogo.PLANNED_MIN_PRECISION, 12.6);
    assert.match(call({}).gates[0].name, /planned precision >= 12\.6% on >= 50 cross-family pairs/);
  });
  it('is INSUFFICIENT below the 50-pair cross-family floor', () => {
    assert.equal(call({ crossPairs: 49 }).status, 'INSUFFICIENT');
  });
  it('FAILs when planned precision is under the absolute floor', () => {
    const verdict = call({ planned: { precision_relevant: 12.5 } });
    assert.equal(verdict.status, 'FAIL');
    assert.equal(verdict.gates[0].status, 'FAIL');
    assert.match(verdict.gates[0].detail, /floor 12\.6%/);
  });
  it('PASSes exactly AT the floor', () => {
    assert.equal(call({ planned: { precision_relevant: 12.6 } }).gates[0].status, 'PASS');
  });
  it('FAILs on a slow p95 or a fat fallback share', () => {
    // The p95 gate value is RECALL_P95_MS (3,000), so the FAIL sample is one over it and
    // the boundary itself passes — pinned against the exported constant, never a restated literal.
    assert.equal(call({ recallP95: gonogo.RECALL_P95_MS + 1 }).status, 'FAIL');
    assert.equal(call({ recallP95: gonogo.RECALL_P95_MS }).status, 'PASS', `the p95 gate is inclusive at ${gonogo.RECALL_P95_MS} ms`);
    assert.equal(call({ fallbackShare: 0.2 }).status, 'FAIL');
  });
  it('is INSUFFICIENT (never PASS) when the cross judge was skipped', () => {
    const verdict = call({ crossPairs: 0, crossSkipped: 'model_unset' });
    assert.equal(verdict.status, 'INSUFFICIENT');
    assert.match(verdict.gates[0].detail, /skipped \(model_unset\)/);
  });
});

describe('the cross-family pass makes zero provider requests while its row is unset', () => {
  it('skips with model_unset and never calls complete', async () => {
    const { complete, calls } = fakeComplete();
    const ledgerRows = [wireRow('x1'), wireRow('x2')];
    const sameFamily = labelsFor([['x1', NOTE_A, 'relevant'], ['x2', NOTE_A, 'relevant']]);
    const report = await gonogo.buildReport({
      brain, ledgerRows, ctmClient: ctmStub(), complete, getDb: () => brain.getDb(), now: NOW,
    });
    assert.equal(calls.length, 0, 'no provider call while the cross row is unset');
    assert.equal(report.judges['cross-family'].skipped, 'model_unset');
    assert.equal(report.judges['cross-family'].by_outcome, null);
    assert.equal(report.gonogo.status, 'INSUFFICIENT');
    assert.equal(sameFamily.byKey.size, 2);
  });
});

describe('the cross-family pass judges the same pairs and the report prints agreement', () => {
  before(() => {
    // The cross model is the OWNER's pick in its own row — this test seeds one on the fixture brain.
    brain.upsertModelProvider({ id: 'anthropic-cross', name: 'Anthropic', type: 'anthropic', apiKeyEncrypted: 'unit-key' });
    brain.upsertModelRegistryEntry({ id: `anthropic-cross:${CROSS_MODEL}`, providerId: 'anthropic-cross', modelId: CROSS_MODEL, displayName: 'Haiku' });
    brain.setModelDefault('memory-judge-cross', `anthropic-cross:${CROSS_MODEL}`);
  });
  after(() => {
    brain.setModelDefault('memory-judge-cross', null);
  });

  it('re-judges the same-family pairs in memory and reports exact agreement', async () => {
    const ledgerRows = [wireRow('c1', { note_ids: [NOTE_A] }), wireRow('c2', { note_ids: [NOTE_A] })];
    // The same-family verdicts live in the brain (buildReport reads them there); the cross pass then
    // re-judges exactly those receipts' pairs in memory.
    const db = brain.getDb();
    db.prepare('DELETE FROM memory_judgments WHERE receipt_id IN (?, ?)').run('c1', 'c2');
    for (const [receiptId, relevance] of [['c1', 'relevant'], ['c2', 'irrelevant']]) {
      db.prepare(`INSERT INTO memory_judgments (receipt_id, note_id, judge, relevance, usage, needed, arm, judge_model, rubric_version, session_id, prompt_id, injected_at_ms, judged_at)
        VALUES (?, ?, 'model', ?, 'used', 'yes', 'inject', 'judge-x', 1, 'sess-1', ?, ?, '2026-11-24T00:00:00Z')`)
        .run(receiptId, NOTE_A, relevance, `p-${receiptId}`, OLD_MS);
    }
    // The cross judge agrees on c1's note and is stricter on c2's.
    const { complete, calls } = fakeComplete(() => 'relevant');
    const report = await gonogo.buildReport({
      brain, ledgerRows, ctmClient: ctmStub(), complete, getDb: () => brain.getDb(), now: NOW,
    });
    assert.equal(report.judges['same-family'].rows, 2);
    assert.ok(calls.length >= 1, 'the cross judge ran');
    assert.equal(report.judges['cross-family'].model, CROSS_MODEL);
    assert.equal(report.judges['cross-family'].by_outcome.planned.pairs, 2);
    // The gate-1 floor counts the judged PLANNED pairs — the lexical and declined buckets are not
    // part of the sample the planned precision rests on.
    assert.match(report.gonogo.gates[0].detail, /cross pairs=2 planned=100% \(floor 12\.6%\)/);
    assert.equal(report.gonogo.status, 'INSUFFICIENT', '2 cross pairs is under the 50-pair floor');
    assert.equal(report.agreement.shared_pairs, 2);
    assert.equal(report.agreement.exact, 1);
    assert.equal(report.agreement.exact_share, 50);
    assert.equal(report.agreement.cross_stricter, 0);
  });
});

// ── A cross failure is counted ONCE under its real reason, and the report says why ─────────────────
//
// The regression this pins: `runCrossPass` used to build its `skipped` counter from an ad-hoc literal
// lacking `parse_reasons`/`parse_samples`/`turn_reasons`/`turn_samples`, so the judge's own
// `recordParseFailure`/`recordTurnFailure` threw `TypeError: Cannot read properties of undefined
// (reading 'provider_error')` — the reason was lost and the row was counted TWICE as `parse_error`
// (once in `buildVerdict`, once in `runCrossPass`'s catch). Seeded from `emptySkips()` instead, each
// failure lands once under its class, and the report carries/prints the detail (`skipped_detail`).

describe('a cross provider failure is counted once, with its reason, and reported', () => {
  const CROSS_THROW_MODEL = 'claude-haiku-4-5-20251001';

  before(() => {
    brain.upsertModelProvider({ id: 'anthropic-cross-throw', name: 'Anthropic', type: 'anthropic', apiKeyEncrypted: 'unit-key' });
    brain.upsertModelRegistryEntry({ id: `anthropic-cross-throw:${CROSS_THROW_MODEL}`, providerId: 'anthropic-cross-throw', modelId: CROSS_THROW_MODEL, displayName: 'Haiku' });
    brain.setModelDefault('memory-judge-cross', `anthropic-cross-throw:${CROSS_THROW_MODEL}`);
  });
  after(() => {
    brain.setModelDefault('memory-judge-cross', null);
  });

  /** A cross seam that THROWS whenever the shown card carries `throwNoteId`, and answers the rest. */
  function throwingComplete(throwNoteId) {
    const calls = [];
    const complete = async (args) => {
      calls.push(args);
      const card = args.messages.map((m) => m.content).join('\n');
      if (card.includes(throwNoteId)) {
        const error = new Error('Invalid bearer token');
        error.code = 'provider_error';
        throw error;
      }
      const ids = [...card.matchAll(/^- id=(\S+)/gm)].map((m) => m[1]);
      return JSON.stringify({ needed: 'yes', notes: ids.map((id) => ({ id, relevance: 'relevant', usage: 'used' })) });
    };
    return { complete, calls };
  }

  /** Seed the same-family verdicts `buildReport` reads, so both receipts become cross rows. */
  function seedSameFamilyVerdicts(entries) {
    const db = brain.getDb();
    db.prepare('DELETE FROM memory_judgments WHERE receipt_id = ?').run(entries[0][0]);
    db.prepare('DELETE FROM memory_judgments WHERE receipt_id = ?').run(entries[1][0]);
    for (const [receiptId, noteId] of entries) {
      db.prepare(`INSERT INTO memory_judgments (receipt_id, note_id, judge, relevance, usage, needed, arm, judge_model, rubric_version, session_id, prompt_id, injected_at_ms, judged_at)
        VALUES (?, ?, 'model', 'relevant', 'used', 'yes', 'inject', 'judge-x', 1, 'sess-1', ?, ?, '2026-11-24T00:00:00Z')`)
        .run(receiptId, noteId, `p-${receiptId}`, OLD_MS);
    }
  }

  it('records the failure once under provider_error (no TypeError) and prints the shortfall line', async () => {
    const ledgerRows = [wireRow('w1', { note_ids: [NOTE_A] }), wireRow('w2', { note_ids: [NOTE_B] })];
    seedSameFamilyVerdicts([['w1', NOTE_A], ['w2', NOTE_B]]);
    const { complete } = throwingComplete(NOTE_B);
    const report = await gonogo.buildReport({
      brain, ledgerRows, ctmClient: ctmStub(), complete, getDb: () => brain.getDb(), now: NOW,
    });
    const detail = report.judges['cross-family'].skipped_detail;
    assert.ok(detail, 'the JSON report carries skipped_detail');
    assert.equal(detail.attempted, 2);
    assert.equal(detail.not_labelled, 1);
    // The regression: 2 (double-counted) would mean the TypeError path fired; it is exactly 1.
    assert.equal(detail.parse_error, 1, 'the failed row is counted once, not twice');
    assert.equal(detail.parse_reasons.provider_error, 1, 'the reason class is preserved');
    assert.equal(detail.turn_unavailable, 0);
    assert.equal(detail.notes_unavailable, 0);
    // Counts and reason codes only — the reply-text sample arrays never reach the report.
    assert.ok(!('parse_samples' in detail) && !('turn_samples' in detail), 'samples stay local to the judge');
    // The one good row was labelled, so the two judges can still be compared on it.
    assert.equal(report.judges['cross-family'].by_outcome.planned.pairs, 1);
    assert.ok(report.cross.skipped_detail, 'report.cross carries the same detail');
    assert.equal(report.cross.skipped_detail.parse_reasons.provider_error, 1);
    // The text report says exactly why, in counts and reason codes only — never sample text.
    assert.match(gonogo.formatText(report),
      /CROSS\s+not labelled: 1 of 2 rows \(parse_error 1; reasons: provider_error 1\)/);
    assert.doesNotMatch(gonogo.formatText(report), /Invalid bearer token/);
  });

  it('prints no shortfall line when every cross row was labelled', async () => {
    const ledgerRows = [wireRow('s1', { note_ids: [NOTE_A] }), wireRow('s2', { note_ids: [NOTE_B] })];
    seedSameFamilyVerdicts([['s1', NOTE_A], ['s2', NOTE_B]]);
    const { complete } = fakeComplete(() => 'relevant');
    const report = await gonogo.buildReport({
      brain, ledgerRows, ctmClient: ctmStub(), complete, getDb: () => brain.getDb(), now: NOW,
    });
    const detail = report.judges['cross-family'].skipped_detail;
    assert.ok(detail, 'skipped_detail is present even on a clean pass');
    assert.equal(detail.not_labelled, 0);
    assert.equal(detail.parse_error, 0);
    const text = gonogo.formatText(report);
    assert.doesNotMatch(text, /not labelled/);
    assert.match(text, /CROSS\s+same rows, cross judge/);
  });
});

// ── A cross failure that came from the PINNED row names that route, not the fallback ──────────────
//
// `llm/model-roles.js#completeForRole` attaches the pinned `model_defaults` row's own failure
// (`rowError`) and its route (`rowFailedFrom`) to the throw when the pinned row failed AND the fallback
// also threw. The judge keeps the collapsed class `provider_error` (so existing `parse_error`/
// `parse_reasons` totals are unmoved) and leads its sample with the pinned message; this report counts
// the pinned ROUTE beside it, in `row_failed_from`, so a recurrence is visible in the JSON detail
// without printing any reply text.

describe('a cross failure is classified from the PINNED row when the throw carries rowError', () => {
  const CROSS_PIN_MODEL = 'claude-haiku-4-5-20251001';

  before(() => {
    brain.upsertModelProvider({ id: 'anthropic-cross-pin', name: 'Anthropic', type: 'anthropic', apiKeyEncrypted: 'unit-key' });
    brain.upsertModelRegistryEntry({ id: `anthropic-cross-pin:${CROSS_PIN_MODEL}`, providerId: 'anthropic-cross-pin', modelId: CROSS_PIN_MODEL, displayName: 'Haiku' });
    brain.setModelDefault('memory-judge-cross', `anthropic-cross-pin:${CROSS_PIN_MODEL}`);
  });
  after(() => {
    brain.setModelDefault('memory-judge-cross', null);
  });

  /** The throw `completeForRole` produces: the FALLBACK's message, plus the pinned row's own failure. */
  function pinnedThrow({ message = 'fb boom', rowError = { message: 'claude CLI not found', code: 'ENOENT' }, rowFailedFrom = 'pin-row-1' } = {}) {
    const error = new Error(message);
    error.rowError = rowError;
    error.rowFailedFrom = rowFailedFrom;
    return error;
  }

  it('classifies the pinned cause: the collapsed class, a pinned CLASS and the pinned ROUTE', () => {
    assert.deepEqual(gonogo.crossFailureReason(pinnedThrow()), { reason: 'provider_error', class: 'ENOENT', rowFailedFrom: 'pin-row-1' });
    // No code on the pinned error: the message's first token is the class.
    assert.deepEqual(
      gonogo.crossFailureReason(pinnedThrow({ rowError: { message: 'ECONNREFUSED 127.0.0.1:443' }, rowFailedFrom: 'pin-row-2' })),
      { reason: 'provider_error', class: 'ECONNREFUSED', rowFailedFrom: 'pin-row-2' },
    );
    // No pinned error: the original rule (the message's first token) is unchanged, and class-less.
    assert.deepEqual(gonogo.crossFailureReason(new Error('rate limited by the route')), { reason: 'rate', class: null, rowFailedFrom: null });
    // A non-object throw cannot carry a pinned error.
    assert.deepEqual(gonogo.crossFailureReason('boom'), { reason: 'cross_pass_error', class: null, rowFailedFrom: null });
  });

  it('counts a throw that escaped buildVerdict once, under the pinned route', async () => {
    // A row whose `note_ids` read throws: the one throw `buildVerdict` does NOT record itself, so
    // `runCrossPass`'s own catch must classify it (the defensive path this counter guards).
    const row = wireRow('pinned-throw');
    Object.defineProperty(row, 'note_ids', { get() { throw pinnedThrow(); } });
    const result = await gonogo.runCrossPass({
      brain, rows: [row], ctmClient: ctmStub(), complete: async () => 'relevant', now: NOW,
    });
    const detail = result.skipped_detail;
    assert.ok(detail, 'the cross pass reports its skip detail');
    assert.equal(detail.attempted, 1);
    assert.equal(detail.not_labelled, 1);
    assert.equal(detail.parse_error, 1, 'the escaped throw is counted once, not twice');
    assert.equal(detail.parse_reasons.provider_error, 1, 'the collapsed reason class is preserved');
    assert.equal(detail.row_failed_from['pin-row-1'], 1, 'the pinned route is recorded');
    assert.ok(!('parse_samples' in detail) && !('turn_samples' in detail), 'samples stay local to the judge');
  });

  it('reports the pinned failure under the unchanged class, and prints nothing but counts and codes', async () => {
    const ledgerRows = [wireRow('j1', { note_ids: [NOTE_A] }), wireRow('j2', { note_ids: [NOTE_B] })];
    // Seed the same-family verdicts so both receipts become cross rows (the report reads them from the
    // brain); the cross seam then throws the pinned-row error on j2's card only.
    const db = brain.getDb();
    for (const [receiptId, noteId] of [['j1', NOTE_A], ['j2', NOTE_B]]) {
      db.prepare('DELETE FROM memory_judgments WHERE receipt_id = ?').run(receiptId);
      db.prepare(`INSERT INTO memory_judgments (receipt_id, note_id, judge, relevance, usage, needed, arm, judge_model, rubric_version, session_id, prompt_id, injected_at_ms, judged_at)
        VALUES (?, ?, 'model', 'relevant', 'used', 'yes', 'inject', 'judge-x', 1, 'sess-1', ?, ?, '2026-11-24T00:00:00Z')`)
        .run(receiptId, noteId, `p-${receiptId}`, OLD_MS);
    }
    const complete = async (args) => {
      const card = args.messages.map((m) => m.content).join('\n');
      if (card.includes(NOTE_B)) throw pinnedThrow();
      const ids = [...card.matchAll(/^- id=(\S+)/gm)].map((m) => m[1]);
      return JSON.stringify({ needed: 'yes', notes: ids.map((id) => ({ id, relevance: 'relevant', usage: 'used' })) });
    };
    const report = await gonogo.buildReport({
      brain, ledgerRows, ctmClient: ctmStub(), complete, getDb: () => brain.getDb(), now: NOW,
    });
    const detail = report.judges['cross-family'].skipped_detail;
    assert.equal(detail.parse_error, 1);
    assert.equal(detail.parse_reasons.provider_error, 1, 'the reason class is unchanged');
    // Inside the report the throw is recorded by `buildVerdict` itself (it never rethrows), so the
    // pinned ROUTE counter — which `runCrossPass`'s own catch owns — is not populated here; the pinned
    // message stays in the judge's local sample, which the report never renders.
    assert.equal(detail.row_failed_from, undefined);
    // The text report says exactly why in counts and reason codes only — never the pinned or fallback text.
    assert.match(gonogo.formatText(report),
      /CROSS\s+not labelled: 1 of 2 rows \(parse_error 1; reasons: provider_error 1\)/);
    assert.doesNotMatch(gonogo.formatText(report), /claude CLI not found/);
    assert.doesNotMatch(gonogo.formatText(report), /fb boom/);
  });
});

describe('formatText renders the whole report', () => {
  it('prints the precision table, the skip line and the gates', () => {
    const report = gonogo.analyze({
      ledgerRows: [wireRow('z1')], sameFamily: labelsFor([['z1', NOTE_A, 'relevant']]), cross: null, windowDays: 7, now: NOW,
    });
    const text = gonogo.formatText(report);
    assert.match(text, /go\/no-go evidence/);
    assert.match(text, /planned \(inject\)/);
    assert.match(text, /lexical \(fallback, inject\)/);
    assert.match(text, /shadow \(withheld\)/);
    assert.match(text, /lexical 0, declined 0, other 0, shadow 0/);
    assert.match(text, /cross-family .* — SKIPPED \(cross_judge_not_run\)/);
    assert.match(text, /=> INSUFFICIENT/);
  });
});

// ── The post-gate population ──

const FAST_MS = OLD_MS + 60 * 1000;

/** The post-gate fixture: 10 judged pairs over 10 ledger rows, exercising all four tables. */
function postGateFixture() {
  const ledgerRows = [
    wireRow('p1'), wireRow('p2'), wireRow('p3'), wireRow('p4'),
    wireRow('d1', { plan_outcome: 'declined' }),
    wireRow('l1', { plan_outcome: 'fallback_timeout' }),
    wireRow('l2', { arm: 'shadow', outcome: 'selected', plan_outcome: null }),
    wireRow('o1', { plan_outcome: 'planner_off' }),
    wireRow('p5', { note_ids: [NOTE_B] }),
    wireRow('p6', { note_ids: [NOTE_B], at_ms: FAST_MS }),
  ];
  const sameFamily = postFamily([
    ['p1', NOTE_A, 'relevant', 'yes'], ['p2', NOTE_A, 'partial', 'no'],
    ['p3', NOTE_A, 'irrelevant', 'unclear'], ['p4', NOTE_A, 'irrelevant', null],
    ['d1', NOTE_A, 'relevant', 'yes'], ['l1', NOTE_A, 'irrelevant', 'no'],
    ['l2', NOTE_A, 'relevant', 'unclear'], ['o1', NOTE_A, 'irrelevant', null],
    ['p5', NOTE_B, 'partial', 'yes'], ['p6', NOTE_B, 'irrelevant', 'no'],
  ]);
  const attempts = [
    { status: 'ok', plan_outcome: 'planned' },
    { status: 'ok', plan_outcome: 'declined' },
    { status: 'ok', plan_outcome: 'fallback_timeout' },
    { status: 'empty', plan_outcome: null },
  ];
  return { ledgerRows, sameFamily, attempts };
}

describe('postGate: the four tables reconcile and the Wilson interval is hand-computed', () => {
  const report = gonogo.analyze({ ...postGateFixture(), cross: null, windowDays: 7, now: NOW });
  const pg = report.post_gate;
  const sumJudged = (table) => Object.values(table).reduce((n, d) => n + d.judged, 0);

  it('prints the tables plus attempts, and every INJECT table reconciles to overall.judged', () => {
    // `overall` is the INJECT-arm aggregate; the withheld `shadow` row (l2) is its own bucket,
    // outside every inject table and outside `overall` — so the reconciliation is over the four inject
    // plan buckets only.
    const injectPlan = Object.fromEntries(Object.entries(pg.by_plan).filter(([key]) => key !== 'shadow'));
    assert.equal(pg.overall.judged, 9);
    assert.equal(sumJudged(injectPlan), pg.overall.judged);
    assert.equal(sumJudged(pg.by_repeat), pg.overall.judged);
    assert.equal(sumJudged(pg.by_needed), pg.overall.judged);
    assert.equal(pg.by_plan.shadow.judged, 1, 'the withheld row is its own bucket, outside overall');
    assert.equal(sumJudged(pg.by_plan), 10, 'all five plan buckets together');
    assert.equal(pg.attempts.total, 4);
    const text = gonogo.formatText(report);
    assert.match(text, /Post-gate usefulness/);
    assert.match(text, /overall \(inject arm\)/);
    assert.match(text, /attempts: total=4 declined_share=/);
  });

  it('computes the overall usefulness and its 95% Wilson interval (z = WILSON_Z)', () => {
    assert.equal(gonogo.WILSON_Z, 1.96);
    // Hand-computed over the INJECT arm: n = 9, p̂ = 4/9, z = 1.96 -> 44.4% [18.9, 73.3].
    assert.deepEqual(pg.overall, { judged: 9, useful: 4, relevant: 2, useful_rate: 44.4, ci95: [18.9, 73.3] });
  });

  it('splits by plan outcome, repeat bucket and the judge needed label', () => {
    assert.deepEqual(pg.by_plan.planned, { judged: 6, useful: 3, relevant: 1, useful_rate: 50, ci95: [18.8, 81.2] });
    assert.equal(pg.by_plan.lexical.judged, 1, 'only the inject-arm fallback (l1); l2 is the shadow bucket');
    assert.equal(pg.by_plan.shadow.judged, 1);
    assert.equal(pg.by_plan.shadow.useful, 1, 'l2 was judged relevant — the withheld-useful evidence');
    assert.equal(pg.by_plan.declined.useful, 1);
    assert.equal(pg.by_plan.other.judged, 1);
    assert.deepEqual(Object.keys(pg.by_repeat), [...gonogo.REPEAT_BUCKETS]);
    assert.equal(pg.by_repeat['1'].judged, 1);
    assert.equal(pg.by_repeat['2-3'].judged, 1);
    assert.equal(pg.by_repeat['4-9'].judged, 7, 'l2 is excluded from the inject repeat tables');
    assert.equal(pg.by_repeat['10+'].ci95, null); // nothing judged -> null interval
    assert.equal(pg.by_needed.yes.useful, 3);
    assert.equal(pg.by_needed.none.judged, 2);
  });
});

describe('postGate: the attempt counts and the declined share', () => {
  it('counts a declined attempt and computes declined_share over plan-carrying rows', () => {
    const pg = gonogo.postGate({
      ledgerRows: [], sameFamily: postFamily([]),
      attempts: [
        { status: 'ok', plan_outcome: 'planned' },
        { status: 'ok', plan_outcome: 'declined' },
        { status: 'ok', plan_outcome: 'fallback_timeout' },
      ],
      sinceMs: null,
    });
    assert.equal(pg.attempts.total, 3);
    assert.equal(pg.attempts.by_status.ok.declined, 1);
    assert.equal(pg.attempts.declined_share, 1 / 3);
  });

  it('reads a telemetry file read-only, windows by created_at and counts a malformed row unparsable', () => {
    const file = path.join(TMP_ROOT, 'telemetry.db');
    writeTelemetry(file, [
      { details_json: JSON.stringify({ status: 'ok', observation: { plan_outcome: 'planned' } }), created_at: '2026-11-25 01:00:00' },
      { details_json: JSON.stringify({ status: 'ok', observation: { plan_outcome: 'declined' } }), created_at: '2026-11-25 02:00:00' },
      { details_json: '{not json', created_at: '2026-11-25 03:00:00' },
      { details_json: JSON.stringify({ status: 'ok', observation: { plan_outcome: 'planned' } }), created_at: '2026-11-01 00:00:00' },
    ]);
    const attempts = gonogo.readTelemetryAttempts(file, Date.parse('2026-11-25T00:00:00Z'));
    assert.equal(attempts.length, 3, 'the pre-window row is excluded');
    assert.deepEqual(attempts.map((a) => `${a.status}/${a.plan_outcome || 'none'}`).sort(),
      ['ok/declined', 'ok/planned', 'unparsable/none']);
    const summary = gonogo.summarizeAttempts(attempts);
    assert.equal(summary.by_status.unparsable.none, 1);
    assert.equal(summary.declined_share, 0.5);
  });
});

describe('--since windows the report', () => {
  it('excludes ledger rows and judgments older than the window start', () => {
    const since = OLD_MS + 1;
    const report = gonogo.analyze({
      cross: null, windowDays: 7, now: NOW, sinceMs: since,
      ledgerRows: [wireRow('old1', { at_ms: OLD_MS }), wireRow('new1', { at_ms: NOW })],
      sameFamily: postFamily([
        ['old1', NOTE_A, 'relevant', 'yes', OLD_MS],
        ['new1', NOTE_A, 'relevant', 'yes', NOW],
      ]),
    });
    assert.equal(report.since_ms, since);
    assert.equal(report.ledger.rows, 1);
    assert.equal(report.post_gate.overall.judged, 1);
    assert.equal(report.post_gate.by_plan.planned.judged, 1);
    assert.match(gonogo.formatText(report), /window: since /);
  });

  it('parses --since as ISO-8601 or epoch-ms and rejects nonsense', () => {
    assert.equal(gonogo.parseSinceMs('2026-11-25T00:00:00Z'), NOW);
    assert.equal(gonogo.parseSinceMs(String(NOW)), NOW);
    assert.throws(() => gonogo.parseSinceMs('not-a-time'));
  });
});

describe('judge freshness gates the exit code', () => {
  const ledgerFile = path.join(TMP_ROOT, 'main-ledger.db');
  before(() => { writeLedger(ledgerFile, [wireRow('m1')]); });

  it('exits 2 and prints the STALE line when the memory-judge checkpoint is missing', async () => {
    brain.getDb().prepare("DELETE FROM loop_checkpoints WHERE loop_name = 'memory-judge'").run();
    const { text, exitCode } = await runMain(['--brain', brain.getDbPath(), '--ledger', ledgerFile]);
    assert.equal(exitCode, 2);
    assert.match(text, /^STALE: memory-judge checkpoint missing/);
  });

  it('does not exit 2 when the checkpoint is fresh', async () => {
    const iso = new Date().toISOString();
    brain.getDb().prepare(`INSERT OR REPLACE INTO loop_checkpoints (loop_name, last_run_at, last_memory_at, metadata, updated_at)
      VALUES ('memory-judge', ?, NULL, NULL, ?)`).run(iso, iso);
    const { text, exitCode } = await runMain(['--brain', brain.getDbPath(), '--ledger', ledgerFile]);
    assert.notEqual(exitCode, 2);
    assert.doesNotMatch(text, /^STALE:/m);
    assert.match(text, /judge freshness: .* \(fresh\)/);
  });
});

describe('the recall tool no longer describes an active shadow holdout', () => {
  it('the prompt_id description does not claim the holdout is live', () => {
    const agentMemoryTools = require('../lib/agent-memory-tools');
    const recall = agentMemoryTools.TOOLS.find((tool) => tool.name === 'memda_memory_recall');
    const description = recall.inputSchema.properties.prompt_id.description;
    assert.doesNotMatch(description, /deterministic 10%|used only to pick/i);
    assert.match(description, /retired/i);
  });
});

// ── The target population ──
// The report must measure the TARGET population — rubric-current, arm='inject' — not the mixed
// "overall" (which blends stale rubric versions and retired shadow rows into the current traffic).
// A mixed fixture (v1 rows + shadow rows + inject rows + a cross label set) pins each line's counts.

/**
 * Verdicts keyed `receipt\u0000note`, carrying the two population columns (rubric_version, arm)
 * the PRIMARY line selects on. `entries` are `[receiptId, noteId, relevance, opts]` with
 * `opts = {needed?, arm?, rubric_version?, at_ms?}`.
 */
function populationFamily(entries) {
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

/** The mixed LedgerRow set the target-population fixture measures (turns t1..t6 in one session). */
function populationLedger() {
  return [
    wireRow('r1', { prompt_id: 't1' }),
    wireRow('s1', { prompt_id: 't1', arm: 'shadow', outcome: 'selected', plan_outcome: null }),
    wireRow('r2', { prompt_id: 't2' }),
    wireRow('r3', { prompt_id: 't3', plan_outcome: 'declined' }),
    wireRow('v1', { prompt_id: 't4' }),
    wireRow('v2', { prompt_id: 't5' }),
    wireRow('v3', { prompt_id: 't6' }),
  ];
}

/** The mixed verdict set: 3 rubric-v1 inject rows, 3 rubric-current inject rows, 1 rubric-current shadow row. */
function populationVerdicts() {
  return populationFamily([
    // rubric v1 (the earlier rubric) — EXCLUDED from PRIMARY, counted by SECONDARY
    ['v1', NOTE_A, 'relevant', { rubric_version: 1 }],
    ['v2', NOTE_A, 'relevant', { rubric_version: 1 }],
    ['v3', NOTE_A, 'relevant', { rubric_version: 1 }],
    // rubric-current, arm='inject' — the PRIMARY population (the populationFamily default is judge.RUBRIC_VERSION)
    ['r1', NOTE_A, 'relevant', { needed: 'yes' }],
    ['r2', NOTE_A, 'irrelevant', { needed: 'yes' }],
    ['r3', NOTE_A, 'partial', { needed: 'no' }],
    // rubric-current, arm='shadow' — WITHHELD, and t1's sibling row
    ['s1', NOTE_B, 'irrelevant', { arm: 'shadow', needed: 'yes' }],
    // a rubric-v1 shadow row — WITHHELD must exclude it under the rubric-current filter
    ['s0', NOTE_B, 'relevant', { arm: 'shadow', rubric_version: 1 }],
  ]);
}

describe('the PRIMARY line measures rubric-current inject rows', () => {
  const ledgerRows = populationLedger();
  const report = gonogo.analyze({ ledgerRows, sameFamily: populationVerdicts(), cross: null, windowDays: 7, now: NOW });
  const primary = report.primary;

  it('excludes the rubric-v1 rows and the shadow rows', () => {
    // Hand-computed: rubric-current inject note rows are r1 (relevant), r2 (irrelevant), r3 (partial).
    assert.equal(primary.rubric_version, gonogo.RUBRIC_VERSION);
    assert.equal(primary.arm, 'inject');
    assert.equal(primary.judged, 3);
    assert.equal(primary.useful, 2);
    assert.equal(primary.relevant, 1);
    assert.equal(primary.useful_rate, 66.7);
    assert.deepEqual(primary.ci95, [20.8, 93.9], 'Wilson 95% for 2/3');
    assert.deepEqual(primary.ci95, gonogo.wilsonInterval(2, 3));
    assert.equal(primary.claim_n, 100);
    assert.equal(primary.claim_ready, false, 'n = 3 is far below the n >= 100 claim floor');
  });

  it('the SECONDARY line is the OLD overall (any rubric, any arm)', () => {
    // Hand-computed: 3 v1 rows (all relevant) + 3 rubric-current inject + 1 rubric-current shadow + 1 v1 shadow = 8 judged;
    // useful = 3 + 2 + 0 + 1 = 6 -> 75%.
    assert.equal(report.secondary.judged, 8);
    assert.equal(report.secondary.useful, 6);
    assert.equal(report.secondary.useful_rate, 75);
    // SECONDARY is the deliberately MIXED, all-arm old headline and is now computed directly
    // (`primaryPopulation({ rubric: null })`, the rename of the old `rubricCurrent = false`), NOT read
    // off `post_gate.overall` — the post-gate
    // overall is an INJECT-arm aggregate the withheld `shadow` rows are excluded from. Here s1 (which has
    // a shadow ledger row) leaves `overall` for its own bucket; s0 has NO ledger row, so it stays the
    // pre-existing `other` catch-all. 8 mixed − 1 shadow = 7.
    assert.equal(report.post_gate.overall.judged, 7, 'post-gate overall drops the withheld shadow row');
    assert.equal(report.post_gate.by_plan.shadow.judged, 1, 'the shadow row with a ledger row');
  });

  it('prints the target-population block with the PRIMARY token and the n >= 100 note', () => {
    const text = gonogo.formatText(report);
    assert.match(text, /Target population/);
    // The line leads with the relevant-only TARGET (1/3 here, r1 relevant),
    // then the relevant + partial "not the target" line (2/3: r1 relevant + r3 partial).
    assert.match(text, new RegExp(`PRIMARY {2}rubric v${judge.RUBRIC_VERSION} \\| arm=inject \\| since last 7 days {2}TARGET relevant-only 1\\/3 = 33\\.3% \\[6\\.1, 79\\.2\\] {2}\\(claim needs n >= 100\\)`));
    assert.match(text, /PRIMARY {2}relevant \+ partial \(not the target\) 2\/3 = 66\.7% \[20\.8, 93\.9\]/);
    assert.match(text, /SECONDARY old overall \(any rubric, any arm\) {2}useful 6\/8 = 75%/);
  });
});

describe('--all-rubrics restores the OLD population byte for byte', () => {
  it('makes PRIMARY the old overall (any rubric, any arm)', () => {
    const ledgerRows = populationLedger();
    const sameFamily = populationVerdicts();
    const old = gonogo.analyze({ ledgerRows, sameFamily, cross: null, windowDays: 7, now: NOW });
    const all = gonogo.analyze({ ledgerRows, sameFamily, cross: null, windowDays: 7, now: NOW, rubricCurrent: false });
    // The headline population IS the old overall — same counts, same rate, same interval.
    assert.equal(all.primary.rubric_version, null);
    assert.equal(all.primary.arm, null);
    assert.equal(all.primary.judged, old.secondary.judged);
    assert.equal(all.primary.useful, old.secondary.useful);
    assert.equal(all.primary.useful_rate, old.secondary.useful_rate);
    assert.deepEqual(all.primary.ci95, old.secondary.ci95);
    assert.deepEqual(all.primary.ci95, [40.9, 92.9], 'Wilson 95% for 6/8');
    // And the printed PRIMARY not-the-target line carries exactly those numbers under the "any rubric"
    // label (the relevant-only TARGET line above it would read 5/8).
    assert.match(gonogo.formatText(all), /PRIMARY {2}relevant \+ partial \(not the target\) 6\/8 = 75% \[40\.9, 92\.9\]/);
  });

  it('parseArgs: --rubric-current is the default, --all-rubrics flips it', () => {
    assert.equal(gonogo.parseArgs([]).allRubrics, false);
    assert.equal(gonogo.parseArgs(['--all-rubrics']).allRubrics, true);
    assert.equal(gonogo.parseArgs(['--all-rubrics', '--rubric-current']).allRubrics, false);
  });
});

describe('COVERAGE counts needed=yes turns that keep a useful inject note', () => {
  const report = gonogo.analyze({ ledgerRows: populationLedger(), sameFamily: populationVerdicts(), cross: null, windowDays: 7, now: NOW });

  it('groups by (session_id, prompt_id) and covers t1 only (t2 has no useful note)', () => {
    // Turns t1..t6; needed=yes on t1 (r1 and its shadow sibling s1) and t2 (r2) -> 2 needed=yes turns.
    // t1 keeps a useful inject note (r1 relevant); t2's only note is irrelevant -> covered 1/2.
    assert.equal(report.coverage.turns, 2);
    assert.equal(report.coverage.covered, 1);
    assert.equal(report.coverage.covered_rate, 50);
    assert.deepEqual(report.coverage.ci95, [9.5, 90.5], 'Wilson 95% for 1/2');
    // The pooled card's coverage line is now labelled `pooled-card`; its numbers are
    // unchanged, and the need-first line above it is covered by memory-retrieval-gonogo-labels.test.js.
    // The pooled line now also carries the `(unvalidated)` tag (its label's kappa is
    // 0.07), and both COVERAGE lines carry it while the label is unvalidated.
    assert.match(gonogo.formatText(report), /COVERAGE pooled-card needed=yes turns \(unvalidated\) \(inject \| shadow\) {2}covered 1\/2 = 50% \[9\.5, 90\.5\]/);
  });

  it('counts only the turns inside --since (a windowed population)', () => {
    // Regression: analyze() windows its rows for every other line, so COVERAGE must read the WINDOWED
    // rows too — a direct analyze({ledgerRows, sinceMs}) caller must not count pre-window turns.
    const inWindow = NOW - 30 * 60 * 1000;
    const ledgerRows = [
      wireRow('win-a', { prompt_id: 't-in', at_ms: inWindow }),
      wireRow('win-b', { prompt_id: 't-out', at_ms: OLD_MS }), // OLD_MS = NOW - 3h, outside the window
    ];
    const sameFamily = populationFamily([
      ['win-a', NOTE_A, 'relevant', { needed: 'yes', at_ms: inWindow }],
      ['win-b', NOTE_A, 'relevant', { needed: 'yes', at_ms: OLD_MS }],
    ]);
    const report = gonogo.analyze({ ledgerRows, sameFamily, cross: null, windowDays: 7, now: NOW, sinceMs: NOW - 3600000 });
    assert.equal(report.coverage.turns, 1, 'only the in-window turn is counted');
    assert.equal(report.coverage.covered, 1);
    assert.equal(report.primary.judged, 1, 'PRIMARY is windowed the same way');
    assert.equal(report.secondary.judged, 1);
  });
});

describe('WITHHELD is useful/total over shadow rows', () => {
  it('counts only rubric-current shadow rows', () => {
    const report = gonogo.analyze({ ledgerRows: populationLedger(), sameFamily: populationVerdicts(), cross: null, windowDays: 7, now: NOW });
    // s1 (rubric-current) is irrelevant; s0 (rubric 1) is excluded by the rubric-current filter.
    assert.equal(report.withheld.judged, 1);
    assert.equal(report.withheld.useful, 0);
    assert.equal(report.withheld.useful_rate, 0);
    assert.match(gonogo.formatText(report), /WITHHELD shadow notes judged useful \(verifier misses\) {2}0\/1 = 0%/);
  });
});

describe('CORRECTED is the labeller-corrected estimate from --blind-check', () => {
  it('applies p x precision + (1 - p) x miss', () => {
    // p is the PRIMARY judge-useful share (30/40 = 0.75), not the blind sample's 30/30 split:
    // 0.75*80 + 0.25*12 = 60 + 3 = 63.
    const corrected = gonogo.computeCorrected(
      { useful_precision: 80, miss_rate: 12, n_useful: 30, n_not: 30 }, { judged: 40, useful: 30 });
    assert.deepEqual(corrected, {
      computed: true, useful_precision: 80, miss_rate: 12, n_useful: 30, n_not: 30, p: 0.75, value: 63,
    });
  });

  it('prints "not computed" with no --blind-check file', () => {
    const report = gonogo.analyze({ ledgerRows: populationLedger(), sameFamily: populationVerdicts(), cross: null, windowDays: 7, now: NOW });
    assert.equal(report.corrected.computed, false);
    assert.match(gonogo.formatText(report), /CORRECTED not computed \(pass --blind-check <file>\)/);
  });

  it('refuses invalid or empty inputs', () => {
    assert.equal(gonogo.computeCorrected(null).computed, false);
    assert.equal(gonogo.computeCorrected({ useful_precision: 'x', miss_rate: 1, n_useful: 1, n_not: 1 }).computed, false);
    assert.equal(gonogo.computeCorrected({ useful_precision: 1, miss_rate: 1, n_useful: 0, n_not: 0 }, { judged: 4, useful: 2 }).computed, false);
    // No PRIMARY rows: nothing to correct.
    assert.equal(gonogo.computeCorrected({ useful_precision: 80, miss_rate: 12, n_useful: 30, n_not: 30 }, { judged: 0, useful: 0 }).computed, false);
  });

  it('readBlindCheck reads a file and turns a missing/invalid one into null', () => {
    const good = path.join(TMP_ROOT, 'blind-check.json');
    fs.writeFileSync(good, JSON.stringify({ useful_precision: 77.8, miss_rate: 5, n_useful: 28, n_not: 8 }));
    const parsed = gonogo.readBlindCheck(good);
    // p = PRIMARY 28/36; 28/36*77.8 + 8/36*5 = 60.51 + 1.11 = 61.62 -> 61.6
    assert.equal(gonogo.computeCorrected(parsed, { judged: 36, useful: 28 }).value, 61.6);
    assert.equal(gonogo.readBlindCheck(path.join(TMP_ROOT, 'does-not-exist.json')), null);
    const bad = path.join(TMP_ROOT, 'blind-check-bad.json');
    fs.writeFileSync(bad, '{not json');
    assert.equal(gonogo.readBlindCheck(bad), null);
  });
});

describe('readModelJudgments carries the population columns', () => {
  const receipts = ['rubric-v1', 'rubric-v2'];
  before(() => {
    const db = brain.getDb();
    db.prepare('DELETE FROM memory_judgments WHERE receipt_id IN (?, ?)').run(...receipts);
    const insert = db.prepare(`INSERT INTO memory_judgments (receipt_id, note_id, judge, relevance, usage, needed, arm, judge_model, rubric_version, session_id, prompt_id, injected_at_ms, judged_at)
      VALUES (?, ?, 'model', ?, 'used', 'yes', 'inject', 'judge-x', ?, 'sess-1', ?, ?, '2026-11-24T00:00:00Z')`);
    insert.run('rubric-v1', NOTE_A, 'relevant', 1, 'p1', OLD_MS);
    insert.run('rubric-v2', NOTE_A, 'relevant', 2, 'p2', OLD_MS);
  });
  after(() => { brain.getDb().prepare('DELETE FROM memory_judgments WHERE receipt_id IN (?, ?)').run(...receipts); });

  it('reads rubric_version and arm onto each label', () => {
    const { byKey } = gonogo.readModelJudgments(() => brain.getDb());
    assert.equal(byKey.get(`rubric-v1\u0000${NOTE_A}`).rubric_version, 1);
    assert.equal(byKey.get(`rubric-v2\u0000${NOTE_A}`).rubric_version, 2);
    assert.equal(byKey.get(`rubric-v2\u0000${NOTE_A}`).arm, 'inject');
  });
});

describe('the CROSS line is the cross judge on the PRIMARY rows', () => {
  const CROSS2 = 'claude-haiku-4-5-20251001';
  const receipts = ['xa1', 'xa2', 'xa3'];
  before(() => {
    brain.upsertModelProvider({ id: 'anthropic-xa', name: 'Anthropic', type: 'anthropic', apiKeyEncrypted: 'unit-key' });
    brain.upsertModelRegistryEntry({ id: `anthropic-xa:${CROSS2}`, providerId: 'anthropic-xa', modelId: CROSS2, displayName: 'Haiku' });
    brain.setModelDefault('memory-judge-cross', `anthropic-xa:${CROSS2}`);
    const db = brain.getDb();
    db.prepare('DELETE FROM memory_judgments WHERE receipt_id IN (?, ?, ?)').run(...receipts);
    const insert = db.prepare(`INSERT INTO memory_judgments (receipt_id, note_id, judge, relevance, usage, needed, arm, judge_model, rubric_version, session_id, prompt_id, injected_at_ms, judged_at)
      VALUES (?, ?, 'model', ?, 'used', 'yes', 'inject', 'judge-x', ?, 'sess-xa', ?, ?, '2026-11-24T00:00:00Z')`);
    insert.run('xa1', NOTE_A, 'relevant', judge.RUBRIC_VERSION, 'pa1', OLD_MS);
    insert.run('xa2', NOTE_A, 'irrelevant', judge.RUBRIC_VERSION, 'pa2', OLD_MS);
    insert.run('xa3', NOTE_A, 'relevant', 1, 'pa3', OLD_MS); // rubric v1 -> NOT primary
  });
  after(() => {
    brain.setModelDefault('memory-judge-cross', null);
    brain.getDb().prepare('DELETE FROM memory_judgments WHERE receipt_id IN (?, ?, ?)').run(...receipts);
  });

  it('restricts the rate and the agreement to the primary rows', async () => {
    const ledgerRows = receipts.map((id) => wireRow(id, { session_id: 'sess-xa', prompt_id: `pa-${id}` }));
    // The cross judge agrees on xa1 (relevant) and is stricter on xa2 (irrelevant vs irrelevant -> exact).
    const { complete, calls } = fakeComplete((id) => (id === NOTE_A ? 'irrelevant' : 'relevant'));
    const report = await gonogo.buildReport({
      brain, ledgerRows, ctmClient: ctmStub(), complete, getDb: () => brain.getDb(), now: NOW,
    });
    assert.ok(calls.length >= 1, 'the cross judge ran');
    // PRIMARY = xa1, xa2 (xa3 is rubric v1)
    assert.equal(report.primary.judged, 2);
    // CROSS restricted to PRIMARY rows: both labelled irrelevant -> 0 useful.
    assert.equal(report.cross.skipped, null);
    assert.equal(report.cross.judged, 2);
    assert.equal(report.cross.useful, 0);
    // xa1: cross irrelevant vs primary relevant -> NOT exact; xa2: both irrelevant -> exact.
    assert.equal(report.cross.shared_pairs, 2);
    assert.equal(report.cross.exact, 1);
    assert.equal(report.cross.agreement_share, 50);
    assert.equal(report.cross.cross_stricter, 1, 'the cross judge was stricter on xa1');
    // The CROSS line also leads with relevant-only (0/2 here — the cross
    // judge called both primary rows irrelevant) then the not-the-target rate, then the agreement segment.
    assert.match(gonogo.formatText(report), /CROSS {4}same rows, cross judge \(claude-haiku-4-5-20251001\) {2}TARGET relevant-only 0\/2 = 0% \[0, 65\.8\] \| relevant \+ partial \(not the target\) 0\/2 = 0% \[0, 65\.8\] \| agreement with primary 50% \(1\/2\)/);
  });

  it('prints the existing skip reason (no crash) while the cross row is unset', async () => {
    brain.setModelDefault('memory-judge-cross', null);
    const ledgerRows = receipts.map((id) => wireRow(id, { session_id: 'sess-xa', prompt_id: `pa-${id}` }));
    const { complete, calls } = fakeComplete(() => 'relevant');
    const report = await gonogo.buildReport({
      brain, ledgerRows, ctmClient: ctmStub(), complete, getDb: () => brain.getDb(), now: NOW,
    });
    assert.equal(calls.length, 0, 'no provider call while the cross row is unset');
    assert.equal(report.cross.skipped, 'model_unset');
    assert.match(gonogo.formatText(report), /CROSS {4}same rows, cross judge — SKIPPED \(model_unset\)/);
  });
});

describe('the local turn reader runs the cross pass with no HTTP', () => {
  const ledgerFile = path.join(TMP_ROOT, 'local-ledger.db');
  const transcriptFile = path.join(TMP_ROOT, 'local-transcript.jsonl');
  before(() => {
    writeLedger(ledgerFile, [
      wireRow('lr1', { session_id: 'sess-local', prompt_id: 'lp1' }),
      wireRow('lr-missing', { session_id: 'sess-none', prompt_id: 'lp-missing' }),
    ]);
    // transcript_files: the ledger file is the SAME read-only handle the reader resolves through.
    const Database = require('better-sqlite3');
    const db = new Database(ledgerFile);
    try {
      db.exec('CREATE TABLE transcript_files (jsonl_path TEXT, agent_session_id TEXT, ctm_session_id TEXT)');
      db.prepare('INSERT INTO transcript_files (jsonl_path, agent_session_id, ctm_session_id) VALUES (?, ?, ?)')
        .run(transcriptFile, 'sess-local', '');
    } finally { db.close(); }
    fs.writeFileSync(transcriptFile, [
      JSON.stringify({ type: 'user', promptId: 'lp1', message: { content: 'What is the deploy window?' } }),
      JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'Tuesday.' }] } }),
      JSON.stringify({ type: 'user', promptId: 'lp-next', message: { content: 'Thanks' } }),
    ].join('\n') + '\n');
  });

  it('reads the turn through the ledger + transcript, read-only', async () => {
    const reader = gonogo.createLocalTurnReader({ ledgerPath: ledgerFile });
    try {
      const turn = await reader.getInjectionTurn({ receiptId: 'lr1' });
      assert.equal(turn.prompt_text, 'What is the deploy window?');
      assert.equal(turn.reply_text, 'Tuesday.');
      assert.equal(turn.next_prompt_text, 'Thanks');
      // An unknown receipt and an unresolvable transcript are the client's own `{error}` shape.
      assert.deepEqual(await reader.getInjectionTurn({ receiptId: 'nope' }), { error: 'injection_not_found' });
      assert.deepEqual(await reader.getInjectionTurn({ receiptId: 'lr-missing' }), { error: 'transcript_unavailable' });
    } finally {
      reader.close();
    }
  });
});

// ── The turn-join refusal is generic and COUNTED, never silent ───────────────────────────────
//
// ROOT CAUSE (evidence). CTM's ONE turn reader parses the Claude Code JSONL shape only — its entries
// carry a top-level `promptId` (packages/ctm/lib/memory-injection-turn.js:70,109-111) and read
// `message.content` text blocks (:86-97). The resolver beside it is Claude-only
// (packages/ctm/lib/api/agent-memory-injections.js:482), and CTM's own route refuses every other
// client there (:476, `row.client !== 'claude'` -> 409 `unjoinable`). The LIVE memory judge reaches turns
// through that exact route (packages/agent/memory/memory-judge.js:785-791 `readTurn` -> `getInjectionTurn`) and
// gates non-Claude rows again in `eligibleRow` (:675). No Codex turn reader exists anywhere — the only
// Codex rollout reader, packages/ctm/lib/codex-turn-context.js, reads model/posture, never prompt
// or reply text — so a second transcript parser is NOT written. Instead the refusal is explicit (it names
// the client) and the report COUNTs it per client, so a Codex/gemini/cursor/opencode turn is never
// silently dropped.

describe('a non-Claude turn is refused explicitly and counted per client (never dropped)', () => {
  it('classifies a row by client: only the Claude shape is joinable', () => {
    assert.deepEqual(gonogo.turnJoinRefusal(wireRow('c1')), { reason: '', client: 'claude' });
    // A Codex row WITH a turn key is still refused — the client, not a missing id, is the reason.
    assert.deepEqual(gonogo.turnJoinRefusal(wireRow('x1', { client: 'codex', prompt_id: 'cp1' })),
      { reason: 'unjoinable', client: 'codex' });
    // The route's own `!prompt_id` arm: a Claude row with no turn key is refused too.
    assert.deepEqual(gonogo.turnJoinRefusal(wireRow('x2', { prompt_id: '' })),
      { reason: 'unjoinable', client: 'claude' });
  });

  it('counts refusals per client, never one lump', () => {
    assert.deepEqual(gonogo.countUnjoinableByClient([
      wireRow('a'), wireRow('b', { client: 'codex', prompt_id: 'cp1' }),
      wireRow('c', { client: 'codex', prompt_id: 'cp2' }), wireRow('d', { client: 'gemini', prompt_id: 'gp1' }),
      wireRow('e', { client: 'cursor', prompt_id: 'up1' }), wireRow('f', { client: 'opencode', prompt_id: 'zp1' }),
    ]), { codex: 2, gemini: 1, cursor: 1, opencode: 1 });
    // An all-Claude ledger has NOTHING refused (no false positives), and a null list is empty, not a throw.
    assert.deepEqual(gonogo.countUnjoinableByClient([wireRow('a'), wireRow('a2')]), {});
    assert.deepEqual(gonogo.countUnjoinableByClient(null), {});
  });

  it('the report prints `CROSS unjoinable by client: codex N, ...` on a mixed ledger', () => {
    const ledgerRows = [
      wireRow('mix-c', { prompt_id: 'mp-c' }),
      wireRow('mix-x1', { client: 'codex', prompt_id: 'mp-x1' }),
      wireRow('mix-x2', { client: 'codex', prompt_id: 'mp-x2' }),
      wireRow('mix-g', { client: 'gemini', prompt_id: 'mp-g' }),
    ];
    const report = gonogo.analyze({
      ledgerRows, sameFamily: labelsFor([['mix-c', NOTE_A, 'relevant']]), cross: null, windowDays: 7, now: NOW,
    });
    assert.deepEqual(report.cross.unjoinable_by_client, { codex: 2, gemini: 1 });
    assert.match(gonogo.formatText(report), /CROSS\s+unjoinable by client: codex 2, gemini 1$/m);
  });

  it('an all-Claude ledger prints no unjoinable line', () => {
    const report = gonogo.analyze({
      ledgerRows: [wireRow('only-c', { prompt_id: 'op-c' })], sameFamily: labelsFor([]), cross: null, windowDays: 7, now: NOW,
    });
    assert.deepEqual(report.cross.unjoinable_by_client, {});
    assert.doesNotMatch(gonogo.formatText(report), /unjoinable by client/);
  });

  it('the local turn reader refuses a Codex row NAMING its client (one shared rule)', async () => {
    const file = path.join(TMP_ROOT, 'c10-codex-ledger.db');
    writeLedger(file, [wireRow('cx1', { client: 'codex', prompt_id: 'cp1', session_id: 'sess-cx' })]);
    const reader = gonogo.createLocalTurnReader({ ledgerPath: file });
    try {
      // The refusal is the client's own `{error}` shape, now carrying WHICH client — so a caller counts
      // it instead of losing it. The reader returns before it ever looks for a transcript.
      assert.deepEqual(await reader.getInjectionTurn({ receiptId: 'cx1' }), { error: 'unjoinable', client: 'codex' });
    } finally {
      reader.close();
    }
  });
});

// ── The memory GATE health check ──────────────────────────────────────────────────────────────────
//
// memory/memory-gate-health.js is pure (no I/O), so its unit proofs are plain fixtures; the report
// integration (the GATE HEALTH block and its exit code 3) is driven through `runMain` like the rest of
// this file. A broken always-decline planner/verifier would otherwise silently stop every injection.

/** One attempt record shaped exactly as `attemptRowToRecord` produces it. */
function gateAttempt(planOutcome, { status = 'ok', reason = null } = {}) {
  return { status, plan_outcome: planOutcome, reason };
}
/** n copies of one attempt. */
function gateRepeat(n, planOutcome, opts) { return Array.from({ length: n }, () => gateAttempt(planOutcome, opts)); }
/** The fired signal codes, sorted. */
function gateCodes(result) { return result.signals.map((s) => s.code).sort(); }
/** A telemetry `details_json` for one attempt row (the wire shape CTM writes). */
function attemptDetails(status, planOutcome, reason = null) {
  return JSON.stringify({ status, reason, observation: planOutcome ? { plan_outcome: planOutcome } : null });
}
/** A `YYYY-MM-DD HH:MM:SS` UTC stamp inside the report's default 7-day window (main uses the real clock). */
function recentStamp(offsetMinutes = 0) {
  return new Date(Date.now() - offsetMinutes * 60000).toISOString().slice(0, 19).replace('T', ' ');
}

describe('assessGateHealth: a gate that declines everything', () => {
  it('never fires single_outcome on an all-planned window (the healthy baseline holds 28 planned in a row)', () => {
    const attempts = Array.from({ length: 30 }, () => ({ status: 'ok', reason: null, plan_outcome: 'planned' }));
    const health = require('../memory/memory-gate-health').assessGateHealth({ attempts, shadowVerdicts: [] });
    assert.deepEqual(health.signals.map((s) => s.code), []);
  });

  it('trips decline_share_high, all_declined_with_human_turns and single_outcome', () => {
    const result = gateHealth.assessGateHealth({ attempts: gateRepeat(25, 'declined', { reason: 'planner_declined' }) });
    assert.equal(result.ok, false);
    assert.deepEqual(gateCodes(result), ['all_declined_with_human_turns', 'decline_share_high', 'single_outcome']);
    for (const signal of result.signals) assert.ok(signal.detail.length > 0, 'every signal carries a detail line');
  });

  it('counts a verifier_withheld turn as a decline even on a planned outcome', () => {
    const attempts = [...gateRepeat(12, 'planned', { reason: 'verifier_withheld' }), ...gateRepeat(8, 'declined', { reason: 'planner_declined' })];
    const result = gateHealth.assessGateHealth({ attempts });
    assert.ok(gateCodes(result).includes('decline_share_high'));
    assert.ok(gateCodes(result).includes('all_declined_with_human_turns'));
  });

  it('excludes machine_turn attempts from the human-turn signal', () => {
    const result = gateHealth.assessGateHealth({ attempts: gateRepeat(20, 'declined', { status: 'skipped', reason: 'machine_turn' }) });
    assert.deepEqual(gateCodes(result), ['decline_share_high', 'single_outcome']);
  });
});

describe('assessGateHealth: an unavailable planner', () => {
  it('trips planner_unavailable_high and single_outcome', () => {
    const result = gateHealth.assessGateHealth({ attempts: gateRepeat(30, 'planner_unavailable') });
    assert.equal(result.ok, false);
    assert.deepEqual(gateCodes(result), ['planner_unavailable_high', 'single_outcome']);
  });

  it('drives the unavailable share from fallback_* as well', () => {
    // 21/40 = 52.5% unavailable, above the 50% bar; 40 clears MIN_ATTEMPTS so single_outcome does not fire.
    const result = gateHealth.assessGateHealth({ attempts: [...gateRepeat(21, 'fallback_timeout'), ...gateRepeat(19, 'planned')] });
    assert.deepEqual(gateCodes(result), ['planner_unavailable_high']);
  });
});

describe('assessGateHealth: missed needs on withheld notes', () => {
  it('trips missed_need when most judged shadow rows were needed and useful', () => {
    const shadowVerdicts = [
      ...Array.from({ length: 8 }, () => ({ needed: 'yes', relevance: 'relevant' })),
      { needed: 'yes', relevance: 'irrelevant' }, { needed: 'no', relevance: 'irrelevant' },
    ];
    const result = gateHealth.assessGateHealth({ attempts: [], shadowVerdicts });
    assert.equal(result.ok, false);
    assert.deepEqual(gateCodes(result), ['missed_need']);
  });

  it('stays silent below the MIN_SHADOW floor', () => {
    const shadowVerdicts = Array.from({ length: 9 }, () => ({ needed: 'yes', relevance: 'partial' }));
    assert.deepEqual(gateHealth.assessGateHealth({ attempts: [], shadowVerdicts }), { ok: true, signals: [], advisories: [] });
  });
});

describe('assessGateHealth: a healthy box and the floors', () => {
  it('trips nothing on a mixed fixture shaped like the measured baseline', () => {
    const attempts = [
      ...gateRepeat(48, 'planned'),
      ...gateRepeat(14, 'declined', { reason: 'planner_declined' }),
      ...gateRepeat(10, 'fallback_timeout'),
      ...gateRepeat(5, 'planner_unavailable'),
      ...gateRepeat(20, null, { status: 'skipped', reason: 'machine_turn' }),
    ];
    const shadowVerdicts = [
      ...Array.from({ length: 14 }, () => ({ needed: 'no', relevance: 'irrelevant' })),
      { needed: 'yes', relevance: 'partial' },
    ];
    assert.deepEqual(gateHealth.assessGateHealth({ attempts, shadowVerdicts }), { ok: true, signals: [], advisories: [] });
  });

  it('never fires below MIN_ATTEMPTS', () => {
    // Machine turns, so the human-turn signal (floor MIN_HUMAN) cannot apply either.
    const result = gateHealth.assessGateHealth({ attempts: gateRepeat(19, 'declined', { status: 'skipped', reason: 'machine_turn' }) });
    assert.equal(result.ok, true, '19 < MIN_ATTEMPTS (20)');
    assert.deepEqual(result.signals, []);
  });

  it('returns ok on empty / missing input and honours a thresholds override', () => {
    assert.deepEqual(gateHealth.assessGateHealth({}), { ok: true, signals: [], advisories: [] });
    assert.deepEqual(gateHealth.assessGateHealth(), { ok: true, signals: [], advisories: [] });
    const silenced = gateHealth.assessGateHealth({
      attempts: gateRepeat(25, 'declined', { reason: 'planner_declined' }),
      thresholds: { minAttempts: 100, minHuman: 100 },
    });
    assert.equal(silenced.ok, true, 'floors above the sample silence every floor-gated signal');
  });
});

describe('the report prints a GATE HEALTH block and exits 3 on a fired signal', () => {
  const alarmLedger = path.join(TMP_ROOT, 'alarm-ledger.db');
  const alarmTelemetry = path.join(TMP_ROOT, 'alarm-telemetry.db');
  const okTelemetry = path.join(TMP_ROOT, 'ok-telemetry.db');
  before(() => {
    // Date the window's ONE candidate turn "now" so gate health still proves ok (no `no_traffic`).
    writeLedger(alarmLedger, [wireRow('gf1', { at_ms: Date.now() })]);
    // The always-decline gate: 25 human turns, every one declined.
    writeTelemetry(alarmTelemetry, Array.from({ length: 25 }, (_, i) => ({
      details_json: attemptDetails('ok', 'declined', 'planner_declined'), created_at: recentStamp(i),
    })));
    // A healthy mix: 40 planned, 10 declined, 5 fallback, 20 machine turns.
    writeTelemetry(okTelemetry, [
      ...Array.from({ length: 40 }, (_, i) => ({ details_json: attemptDetails('ok', 'planned'), created_at: recentStamp(i) })),
      ...Array.from({ length: 10 }, (_, i) => ({ details_json: attemptDetails('ok', 'declined', 'planner_declined'), created_at: recentStamp(50 + i) })),
      ...Array.from({ length: 5 }, (_, i) => ({ details_json: attemptDetails('ok', 'fallback_timeout'), created_at: recentStamp(70 + i) })),
      ...Array.from({ length: 20 }, (_, i) => ({ details_json: attemptDetails('skipped', null, 'machine_turn'), created_at: recentStamp(80 + i) })),
    ]);
    // Keep the judge fresh so the exit code under test is the GATE HEALTH one, not the stale-judge 2.
    const iso = new Date().toISOString();
    brain.getDb().prepare(`INSERT OR REPLACE INTO loop_checkpoints (loop_name, last_run_at, last_memory_at, metadata, updated_at)
      VALUES ('memory-judge', ?, NULL, NULL, ?)`).run(iso, iso);
  });

  it('prints one [ALARM] line per signal and sets exit code 3', async () => {
    const { text, exitCode } = await runMain(['--brain', brain.getDbPath(), '--ledger', alarmLedger, '--telemetry', alarmTelemetry, '--cross-limit', '0']);
    assert.match(text, /GATE HEALTH/);
    assert.match(text, /\[ALARM\] decline_share_high declined\/withheld 25\/25 = 100% > 80%/);
    assert.match(text, /\[ALARM\] all_declined_with_human_turns all 25 human turn\(s\) declined\/withheld/);
    assert.match(text, /\[ALARM\] single_outcome all 25 plan-carrying attempts settled declined/);
    assert.equal(exitCode, 3, 'a fired signal is exit code 3');
  });

  it('prints GATE HEALTH ok and does not exit 3 on a healthy window', async () => {
    const { text, exitCode } = await runMain(['--brain', brain.getDbPath(), '--ledger', alarmLedger, '--telemetry', okTelemetry, '--cross-limit', '0']);
    assert.match(text, /GATE HEALTH\n {2}GATE HEALTH ok/);
    assert.doesNotMatch(text, /\[ALARM\]/);
    assert.notEqual(exitCode, 3);
  });

  it('says "not read" and never exits 3 without --telemetry', async () => {
    const { text, exitCode } = await runMain(['--brain', brain.getDbPath(), '--ledger', alarmLedger, '--cross-limit', '0']);
    assert.match(text, /GATE HEALTH not read \(pass --telemetry <path>\)/);
    assert.notEqual(exitCode, 3);
  });
});

// ── The LIVE regression alarms — useful_drop / coverage_drop ──────────────────────────────────────
// The gate health must also say the recalled notes got WORSE, not just that the gate broke. Two
// non-overlapping windows of the newest judged traffic, compared with a SESSION-CLUSTERED bootstrap; a
// window pair smaller than the floors is REPORTED as "not enough data (n=…)" — never a silent pass.

/** `count` rows of `{[field]: 0|1}`: the first `hit` are 1, round-robin over `sessions`, at_ms rising. */
function windowRows(field, count, hit, sessions, startMs) {
  const out = [];
  for (let i = 0; i < count; i += 1) {
    out.push({ [field]: i < hit ? 1 : 0, session_id: `w${i % sessions}`, at_ms: startMs + i * 1000 });
  }
  return out;
}

describe('assessGateHealth: the live useful_drop / coverage_drop windows', () => {
  const call = (input) => gateHealth.assessGateHealth({ attempts: [], shadowVerdicts: [], ...input });

  it('fires useful_drop on a planted 20 pp drop (newest 100 vs the 100 before)', () => {
    const primaryNotes = [
      ...windowRows('useful', 100, 80, 20, 0),
      ...windowRows('useful', 100, 60, 20, 1e6),
    ];
    const result = call({ primaryNotes });
    assert.equal(result.ok, false);
    assert.deepEqual(gateCodes(result), ['useful_drop']);
    assert.equal(result.drop_windows.useful_drop.n, 200);
    assert.equal(result.drop_windows.useful_drop.enough, true);
    assert.equal(result.drop_windows.useful_drop.delta_pp, -20);
    assert.ok(result.drop_windows.useful_drop.ci95[1] < 0, 'the upper 95% bound is below zero');
    assert.equal(result.drop_windows.useful_drop.fired, true);
  });

  it('does NOT fire useful_drop on an A/A pair (same distribution both windows)', () => {
    const primaryNotes = [
      ...windowRows('useful', 100, 70, 20, 0),
      ...windowRows('useful', 100, 70, 20, 1e6),
    ];
    const result = call({ primaryNotes });
    assert.equal(result.ok, true);
    assert.deepEqual(result.signals, []);
    assert.equal(result.drop_windows.useful_drop.delta_pp, 0);
    assert.equal(result.drop_windows.useful_drop.fired, false);
  });

  it('a planted coverage_drop is ADVISORY while the label is unvalidated (default state)', () => {
    const coverageTurns = [
      ...windowRows('covered', 30, 27, 30, 0),
      ...windowRows('covered', 30, 15, 30, 1e6),
    ];
    const result = call({ coverageTurns });
    // The coverage label is unvalidated (kappa 0.26 < 0.6), so a fired coverage_drop
    // is advisory only — it reports its numbers but never enters `signals`, so `ok` stays true.
    assert.equal(result.ok, true);
    assert.deepEqual(result.signals, [], 'no signal while the coverage label is unvalidated');
    assert.deepEqual(result.advisories.map((a) => a.code), ['coverage_drop']);
    assert.ok(result.advisories[0].detail.length > 0, 'the advisory still carries a detail line');
    assert.equal(result.drop_windows.coverage_drop.n, 60);
    assert.equal(result.drop_windows.coverage_drop.delta_pp, -40);
    assert.ok(result.drop_windows.coverage_drop.ci95[1] < 0);
    assert.equal(result.drop_windows.coverage_drop.fired, true);
  });

  it('a validated coverage label fires coverage_drop as a signal again (options override)', () => {
    const coverageTurns = [
      ...windowRows('covered', 30, 27, 30, 0),
      ...windowRows('covered', 30, 15, 30, 1e6),
    ];
    // Drive the validated state through the thresholds options object (no env flag).
    const result = call({ coverageTurns, thresholds: { coverageLabelValidated: true } });
    assert.equal(result.ok, false);
    assert.deepEqual(gateCodes(result), ['coverage_drop']);
    assert.deepEqual(result.advisories, [], 'a validated label alarms, so there is no advisory');
    assert.equal(result.drop_windows.coverage_drop.fired, true);
  });

  it('does NOT fire coverage_drop on an A/A pair', () => {
    const coverageTurns = [
      ...windowRows('covered', 30, 20, 30, 0),
      ...windowRows('covered', 30, 20, 30, 1e6),
    ];
    const result = call({ coverageTurns });
    assert.equal(result.ok, true);
    assert.deepEqual(result.signals, []);
    assert.deepEqual(result.advisories, [], 'an A/A pair fires nothing, not even an advisory');
    assert.equal(result.drop_windows.coverage_drop.fired, false);
  });

  it('reports "not enough data (n=…)" below the window floors, and never alarms', () => {
    const result = call({
      primaryNotes: windowRows('useful', 199, 100, 20, 0),
      coverageTurns: windowRows('covered', 59, 30, 20, 0),
    });
    assert.equal(result.ok, true);
    assert.deepEqual(result.signals, []);
    assert.equal(result.drop_windows.useful_drop.enough, false);
    assert.equal(result.drop_windows.useful_drop.n, 199);
    assert.equal(result.drop_windows.coverage_drop.enough, false);
    assert.equal(result.drop_windows.coverage_drop.n, 59);
    const text = gonogo.fmtDropWindows(result.drop_windows).join('\n');
    assert.match(text, /useful_drop not enough data \(n=199, need 200\)/);
    assert.match(text, /coverage_drop not enough data \(n=59, need 60\)/);
  });

  it('keeps the gate-health surface when neither new input is supplied, and lists the codes', () => {
    const result = gateHealth.assessGateHealth({ attempts: [], shadowVerdicts: [] });
    assert.deepEqual(result, { ok: true, signals: [], advisories: [] });
    assert.equal('drop_windows' in result, false, 'no drop block without per-row evidence');
    assert.deepEqual(gonogo.fmtDropWindows(undefined), []);
    assert.ok(gateHealth.SIGNAL_CODES.includes('useful_drop'));
    assert.ok(gateHealth.SIGNAL_CODES.includes('coverage_drop'));
  });
});

describe('the report prints the live drop windows and exits 3', () => {
  const DROP_SESSIONS = 20;

  /** A window of `n` PRIMARY records: the first `usefulCount` judged relevant, the rest irrelevant. */
  function dropRecords(prefix, n, usefulCount, atBase) {
    const out = [];
    for (let i = 0; i < n; i += 1) {
      out.push({
        id: `${prefix}-${String(i).padStart(3, '0')}`,
        session_id: `h${i % DROP_SESSIONS}`,
        prompt_id: `${prefix}-t${i}`,
        at_ms: atBase + i,
        relevance: i < usefulCount ? 'relevant' : 'irrelevant',
      });
    }
    return out;
  }

  const prev = dropRecords('prev', 100, 80, 1_700_000_000_000);
  const next = dropRecords('next', 100, 60, 1_700_000_100_000);
  const records = [...prev, ...next];
  const dropLedger = path.join(TMP_ROOT, 'drop-ledger.db');
  const dropTelemetry = path.join(TMP_ROOT, 'drop-telemetry.db');

  before(() => {
    writeLedger(dropLedger, records.map((r) => wireRow(r.id, {
      session_id: r.session_id, prompt_id: r.prompt_id, at_ms: r.at_ms,
    })));
    // An empty attempt window: no gate-health signal can fire, so the exit code under test is the drop one.
    writeTelemetry(dropTelemetry, []);
    const insert = brain.getDb().prepare(`INSERT OR REPLACE INTO memory_judgments
      (receipt_id, note_id, judge, relevance, usage, needed, arm, judge_model, rubric_version,
       session_id, prompt_id, injected_at_ms, judged_at)
      VALUES (?, ?, 'model', ?, 'used', 'yes', 'inject', 'model', ?, ?, ?, ?, ?)`);
    const iso = new Date().toISOString();
    for (const r of records) {
      insert.run(r.id, NOTE_A, r.relevance, gonogo.RUBRIC_VERSION, r.session_id, r.prompt_id, r.at_ms, iso);
    }
  });

  it('analyze: the drop is wired from the ledger verdicts and formatText prints `measured`', () => {
    const report = gonogo.analyze({
      ledgerRows: records.map((r) => wireRow(r.id, { session_id: r.session_id, prompt_id: r.prompt_id, at_ms: r.at_ms })),
      // `needed` alternates yes/no so the label is not one class (collapse is proven in the labels file).
      sameFamily: populationFamily(records.map((r, i) => [r.id, NOTE_A, r.relevance, { needed: i % 2 ? 'yes' : 'no' }])),
      cross: null, attempts: [], windowDays: 7, now: NOW,
    });
    assert.equal(report.gate_health.ok, false);
    // The covered-turn drop is ADVISORY (label unvalidated), the primary-note drop an
    // ALARM. The fixture is fixed and historical -> no candidate turn in the last 24 h, so `no_traffic` too.
    assert.deepEqual(report.gate_health.signals.map((s) => s.code).sort(), ['no_traffic', 'useful_drop']);
    assert.deepEqual(report.gate_health.advisories.map((a) => a.code).sort(), ['coverage_drop']);
    assert.equal(report.gate_health.drop_windows.useful_drop.n, 200);
    assert.equal(report.gate_health.drop_windows.useful_drop.delta_pp, -20);
    const text = gonogo.formatText(report);
    assert.match(text, /GATE HEALTH/);
    assert.match(text, /\[ALARM\] useful_drop primary useful -20 pp over the newest 100 vs the previous 100/);
    assert.match(text, /\[ADVISORY\] coverage_drop coverage -?[\d.]+ pp over the newest 30 vs the previous 30/);
    assert.match(text, /useful_drop measured \(n=200, window 100, delta -20 pp, ci95 \[-?\d/);
  });

  it('main: a fired drop signal prints its window line and sets exit code 3', async () => {
    const { text, exitCode } = await runMain(['--brain', brain.getDbPath(), '--ledger', dropLedger, '--telemetry', dropTelemetry, '--cross-limit', '0']);
    assert.match(text, /GATE HEALTH/);
    assert.match(text, /\[ALARM\] useful_drop primary useful -20 pp over the newest 100 vs the previous 100/);
    assert.match(text, /useful_drop measured \(n=200, window 100, delta -20 pp, ci95/);
    assert.equal(exitCode, 3, 'a fired drop signal is exit code 3');
  });
});
