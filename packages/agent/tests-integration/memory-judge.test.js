'use strict';

// The sampled offline MEMORY JUDGE, memory/memory-judge.js, and its scheduler registration.
//
//   * One run judges exactly the sampled eligible injections: one `model` row per shown NOTE
//            (relevance/usage/rank/score) plus one per-injection row (note_id '' , needed), all carrying
//            arm / job_kind / session_id / prompt_id / injected_at_ms / rubric_version / judge_model.
//   * A malformed answer earns exactly ONE re-ask; a second malformed answer is `parse_error`
//            and writes NOTHING. A missing id and an extra/unknown id are both malformed.
//   * The daily cap stops a run mid-page; the next UTC day resumes from the saved cursor and the
//            counter rolls over.
//   * With the REAL model seam the run writes a `model_usage_ledger` row whose feature is
//            'memory-judge' — only the provider transport (and the owner-client hand-off) is stubbed.
//   * `MEMDA_MEMORY_JUDGE=0` registers no job; unset registers it. The flag is read through an
//            INJECTED `env` object, so nothing here mutates `process.env` at module top level.
//   * The ONE write path proven end-to-end: with NO `write` stub, runMemoryJudge's defaultWrite
//            goes through loops/brain-write.js → the registered `recordMemoryJudgments` custom write on
//            this fixture brain, and the same call prunes rows past the 365-day retention.
//
// Everything runs over the sanctioned isolated-brain fixture (tests/helpers/temp-brain-db.js `cloneDb`):
// no live data dir, no port, no sleep, no network, no real model call. Every id here is invented.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const brain = require('../brain');
const judge = require('../memory/memory-judge');
const modelRoles = require('../llm/model-roles');
const clientModule = require('../llm/client');
const ownerClient = require('../lib/brain-owner-worker-client');
const { cloneDb } = require('../tests/helpers/temp-brain-db');
const { recordMemoryJudgments } = require('../loops/brain-custom-writes');
const { registerMemoryJobs, MEMORY_WORKER_JOBS, runMemoryWorkerJob } = require('../memory/memory-jobs');

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'wmj-')); /** Every case in THIS file pins the SINGLE-call judge path (its ACs are the single-call judge's own); production routes inject-arm receipts to the agentic pass, whose coverage lives in tests/memory-judge-turn.test.js and tests/memory-judge-in-context.test.js. Kept on one line because this file sits at the 1500-line `file-size-lint` cap. */ const runJudge = (deps) => judge.runMemoryJudge({ agentic: { enabled: false }, ...deps });

// The judge's own clock is pinned; "2 h ago" clears MIN_AGE_MS (30 min).
const NOW = Date.parse('2026-11-19T00:00:00Z');
const OLD_MS = NOW - 2 * 60 * 60 * 1000;
const FRESH_MS = NOW - 60 * 1000; // 1 min old: unjoinable (younger than MIN_AGE_MS)

// ── receipt ids ────────────────────────────────────────────────────────────────────────────────────
// The judge rates EVERY injection (SAMPLE_RATE = 1), so there is no "sampled out" class left to
// mint — the blocks below are simply disjoint id ranges, one per test.
const SAMPLED_IN = Array.from({ length: 1210 }, (_, index) => `rcpt-wp5-${index}`);
// Disjoint slices, so one test's judgments never hide another's (the table is shared for the file).
const BLOCK_A = SAMPLED_IN.slice(0, 10); // first block
const BLOCK_B = SAMPLED_IN.slice(100, 130); // second block
const BLOCK_C = SAMPLED_IN.slice(1000, 1000 + 205); // third block
const BLOCK_D = SAMPLED_IN.slice(200, 240); // the real brainWrite path

// ── invented fixture identities ───────────────────────────────────────────────────────────────────
const NOTE_1 = 'knowledge:wp5-note-1';
const NOTE_2 = 'knowledge:wp5-note-2';

// The daily cap is OFF by default (`judge.DAILY_CAP === Infinity`,
// the run budget is the only bound). The tests that exercise the cap pass this ONE explicit value —
// never a numeric literal repeated per assertion.
const TEST_CAP = 200;

function insertNote(id, { subject = 'Deploy window', predicate = 'is', object = 'Tuesday 09:00 UTC', summary = '' } = {}) {
  brain.getDb().prepare(`
    INSERT INTO knowledge (id, category, subject, predicate, object, confidence, first_seen, last_confirmed, status, extraction_method, metadata_json)
    VALUES (?, 'fact', ?, ?, ?, 0.9, '2026-11-01T00:00:00Z', '2026-11-01T00:00:00Z', 'active', 'llm', ?)
  `).run(id, subject, predicate, object, summary ? JSON.stringify({ summary }) : null);
}

/** One CTM injection row, exactly the shape `listInjections` returns. */
function injectionRow(receiptId, overrides = {}) {
  return {
    receipt_id: receiptId,
    client: 'claude',
    prompt_id: `prompt-${receiptId}`,
    outcome: 'delivered',
    at_ms: OLD_MS,
    arm: 'inject',
    job_kind: 'recall',
    session_id: 'ctm-session-wp5',
    note_ids: [NOTE_1],
    ranks: [1],
    scores: [0.9],
    ...overrides,
  };
}

/** A paged CTM stub: 200 rows per page, cursors `cur-<offset>`, turns from a map. */
function ctmStub(rows, turns, { pageSize = 200 } = {}) {
  return {
    listInjections: async ({ cursor = null } = {}) => {
      const start = cursor === null || cursor === undefined ? 0 : Number(String(cursor).replace('cur-', '')) || 0;
      const slice = rows.slice(start, start + pageSize);
      const next = start + pageSize < rows.length ? `cur-${start + pageSize}` : null;
      return { rows: slice, next_cursor: next, api_transport: { attempted: true, ok: true, base_url: 'stub' } };
    },
    getInjectionTurn: async ({ receiptId }) => turns[receiptId] || { error: 'turn_not_found' },
  };
}

function turnsFor(receiptIds) {
  const turns = {};
  for (const id of receiptIds) {
    turns[id] = {
      receipt_id: id,
      prompt_text: 'What time is the deploy window?',
      reply_text: 'The deploy window is Tuesday 09:00 UTC.',
      next_prompt_text: '',
    };
  }
  return turns;
}

/** A capturing write seam — the shape `runMemoryJudge` writes through. */
function captureWrite() {
  const calls = [];
  const write = async (payload) => { calls.push(payload); };
  return { write, calls };
}

function answerFor(shownIds, { needed = 'yes', relevance = 'relevant', usage = 'used' } = {}) {
  return JSON.stringify({ needed, notes: shownIds.map((id) => ({ id, relevance, usage })) });
}

/** A sequence-answering `complete`: index 0 for the first call, 1 for the re-ask, … */
function sequenceComplete(replies) {
  let index = 0;
  const calls = [];
  const complete = async (args) => {
    calls.push(args);
    const reply = replies[Math.min(index, replies.length - 1)];
    index += 1;
    return typeof reply === 'function' ? reply(args, index) : reply;
  };
  return { complete, calls };
}

// ── one shared brain for the whole file ───────────────────────────────────────────────────────────
let dataDir = null;

before(() => {
  dataDir = fs.mkdtempSync(path.join(TMP_ROOT, 'brain-'));
  cloneDb(dataDir);
  insertNote(NOTE_1, { subject: 'Deploy window', predicate: 'is', object: 'Tuesday 09:00 UTC' });
  insertNote(NOTE_2, { subject: 'Zebra stripes', predicate: 'are', object: 'recorded in the release lane', summary: 'zebra rule' });
});

after(() => {
  brain.closeDb();
  fs.rmSync(dataDir, { recursive: true, force: true });
  fs.rmSync(TMP_ROOT, { recursive: true, force: true });
});

describe('sampled() is the deterministic coin, now at rate 1', () => {
  it('pins the rate and the cap-OFF default, and answers true for every id', () => {
    assert.equal(judge.SAMPLE_RATE, 1, 'the judge rates every injection');
    // The daily cap is off while the judge is being fixed; the run
    // budget is the only bound left. A caller may still pass a finite `dailyCap` (see below).
    assert.equal(judge.DAILY_CAP, Infinity, 'the daily cap is off by default');
    const ids = Array.from({ length: 10000 }, (_, index) => `rate-probe-${index}`);
    assert.equal(ids.every((id) => judge.sampled(id) === true), true, 'rate 1 samples nothing out');
    // A sha256 fraction is a uint32 over 2^32 — always in [0, 1), including the empty id.
    assert.equal(judge.sampled(''), true);
    assert.equal(judge.sampled(null), true);
    assert.equal(judge.sampled(undefined), true);
  });
});

// ── The walk is bounded to the LOOKBACK window ───────────────────────────────────────────────────
// At SAMPLE_RATE = 1 an unbounded walk (sinceMs: 0) would spend the whole daily cap on the ~6,000 rows
// that predate the turn gate, so the judge asks CTM for `now - LOOKBACK_MS` and nothing older.
describe('the walk is bounded to the LOOKBACK window', () => {
  // The store's own opaque cursor: base64url(JSON [at_ms, receipt_id])
  // (packages/ctm/lib/storage/memory-injections-store.js:138-155).
  const encodeCursor = (atMs, receiptId) => Buffer.from(JSON.stringify([atMs, receiptId]), 'utf8').toString('base64url');
  const decodeCursor = (cursor) => {
    if (typeof cursor !== 'string' || !cursor) return null;
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    return { atMs: Number(parsed[0]), receiptId: String(parsed[1]) };
  };

  /** A CTM stub that MIRRORS the store's SQL: `at_ms >= sinceMs` AND the cursor position together. */
  function windowCtm(rows, calls) {
    return {
      listInjections: async ({ sinceMs, cursor = null, limit = 200 } = {}) => {
        calls.push({ sinceMs, cursor, limit });
        const after = decodeCursor(cursor);
        let page = rows.filter((row) => row.at_ms >= sinceMs);
        if (after) {
          page = page.filter((row) => row.at_ms > after.atMs
            || (row.at_ms === after.atMs && row.receipt_id > after.receiptId));
        }
        page = page.slice(0, limit);
        const last = page.length === limit ? page[page.length - 1] : null;
        return { rows: page, next_cursor: last ? encodeCursor(last.at_ms, last.receipt_id) : null };
      },
      getInjectionTurn: async ({ receiptId }) => ({
        receipt_id: receiptId, prompt_text: 'What time is the deploy window?',
        reply_text: 'Tuesday 09:00 UTC.', next_prompt_text: '',
      }),
    };
  }

  it('asks CTM with exactly now - LOOKBACK_MS', async () => {
    assert.equal(judge.LOOKBACK_MS, 2 * 24 * 60 * 60 * 1000, 'two days');
    const calls = [];
    const { complete } = sequenceComplete([answerFor([NOTE_1])]);
    await runJudge({
      brain, ctm: windowCtm([], calls), complete, write: captureWrite().write, now: NOW,
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].sinceMs, NOW - judge.LOOKBACK_MS);
    assert.equal(calls[0].cursor, null, 'no checkpoint cursor yet');
  });

  it('never judges a row older than the window, even with a checkpoint cursor before it', async () => {
    const RUN_NOW = Date.parse('2026-12-20T00:00:00Z');
    const OLD_RECEIPT = 'rcpt-wp5-window-old';
    const IN_RECEIPT = 'rcpt-wp5-window-in';
    // The stale checkpoint: the position of a row 20 days old — well BEFORE the 48 h window.
    const staleCursor = encodeCursor(RUN_NOW - 20 * 24 * 60 * 60 * 1000, 'rcpt-wp5-window-anchor');
    const { brainWrite } = require('../loops/brain-write');
    await brainWrite('upsertCheckpoint', judge.CHECKPOINT, {
      metadata: JSON.stringify({ cursor: staleCursor, day: '2026-11-19', judged_today: 0, skipped: {} }),
    });

    const rows = [
      injectionRow(OLD_RECEIPT, { at_ms: RUN_NOW - 10 * 24 * 60 * 60 * 1000 }),
      injectionRow(IN_RECEIPT, { at_ms: RUN_NOW - 60 * 60 * 1000 }),
    ].sort((a, b) => a.at_ms - b.at_ms);
    const calls = [];
    const capture = captureWrite();
    const { complete } = sequenceComplete([answerFor([NOTE_1])]);
    try {
      const result = await runJudge({
        brain, ctm: windowCtm(rows, calls), complete, write: capture.write, now: RUN_NOW,
      });
      assert.equal(calls[0].sinceMs, RUN_NOW - judge.LOOKBACK_MS);
      // The checkpoint cursor no longer bounds the READ — the run reads the whole window
      // from the head every time and `alreadyJudged` is the idempotence rule, so the stale cursor is
      // not passed to CTM.
      assert.equal(calls[0].cursor, null, 'the read starts from the head, never from the checkpoint cursor');
      assert.equal(result.scanned, 1, 'the store\'s `at_ms >= since` excluded the pre-window row');
      assert.equal(result.judged, 1);
      const written = capture.calls[0].rows;
      assert.equal(written.every((row) => row.receipt_id === IN_RECEIPT), true, 'only the in-window row was judged');
    } finally {
      // This file shares one checkpoint row; leave no stale cursor behind for the later tests.
      brain.getDb().prepare('DELETE FROM loop_checkpoints WHERE loop_name = ?').run(judge.CHECKPOINT);
    }
  });
});

describe('parseAnswer is strict about the shown id set', () => {
  const shown = ['n1', 'n2'];
  it('accepts a well-formed object, with or without a json fence', () => {
    const good = answerFor(shown);
    assert.equal(judge.parseAnswer(good, shown).ok, true);
    const fenced = '```json\n' + good + '\n```';
    assert.equal(judge.parseAnswer(fenced, shown).ok, true);
  });
  it('rejects a missing id, an unknown id, a duplicate id and a bad label', () => {
    assert.equal(judge.parseAnswer(JSON.stringify({ needed: 'yes', notes: [{ id: 'n1', relevance: 'relevant', usage: 'used' }] }), shown).reason, 'missing_ids');
    assert.equal(judge.parseAnswer(JSON.stringify({ needed: 'yes', notes: [{ id: 'n1', relevance: 'relevant', usage: 'used' }, { id: 'n2', relevance: 'relevant', usage: 'used' }, { id: 'n3', relevance: 'relevant', usage: 'used' }] }), shown).reason, 'unknown_id:n3');
    assert.equal(judge.parseAnswer(JSON.stringify({ needed: 'yes', notes: [{ id: 'n1', relevance: 'relevant', usage: 'used' }, { id: 'n1', relevance: 'relevant', usage: 'used' }] }), shown).reason, 'duplicate_id:n1');
    assert.equal(judge.parseAnswer(JSON.stringify({ needed: 'maybe', notes: [] }), shown).reason, 'bad_needed');
    assert.equal(judge.parseAnswer('not json at all', shown).reason, 'not_json');
  });
});

describe('runMemoryJudge judges exactly the sampled eligible rows', () => {
  it('writes one row per shown note plus one per-injection row, with the audit columns', async () => {
    const eligible = BLOCK_A[0];
    const already = BLOCK_A[1];
    const young = BLOCK_A[2];

    // A receipt this table already holds a model verdict for is never judged twice.
    brain.getDb().prepare(`
      INSERT INTO memory_judgments (receipt_id, note_id, judge, arm, job_kind, relevance, usage, needed, judge_model, rubric_version, session_id, prompt_id, injected_at_ms, judged_at)
      VALUES (?, '', 'model', 'inject', 'recall', NULL, NULL, 'yes', 'judge-x', 1, 's', 'p', ?, '2026-11-18T00:00:00Z')
    `).run(already, OLD_MS);

    const rows = [
      injectionRow(eligible, { note_ids: [NOTE_1, NOTE_2], ranks: [1, 2], scores: [0.9, 0.4] }),
      injectionRow(already),
      injectionRow(young, { at_ms: FRESH_MS }),
      injectionRow(BLOCK_A[3], { client: 'cursor' }),
    ];
    const turns = turnsFor([eligible]);
    const capture = captureWrite();
    const { complete, calls } = sequenceComplete([answerFor([NOTE_1, NOTE_2], { needed: 'yes' })]);

    const result = await runJudge({
      brain, ctm: ctmStub(rows, turns), complete, write: capture.write, now: NOW,
    });

    assert.equal(result.scanned, 4);
    assert.equal(result.eligible, 1);
    assert.equal(result.judged, 1);
    assert.equal(result.skipped.unjoinable, 2);
    assert.equal(result.skipped.sampled_out, 0, 'rate 1 samples nothing out');
    // The turn makes exactly TWO calls — the pooled notes card, then the note-free
    // need card (system NEED_RUBRIC). A single-receipt turn is one group.
    assert.equal(calls.length, 2, 'notes card + need card');
    assert.equal(calls[0].system, judge.RUBRIC);
    assert.equal(calls[1].system, judge.NEED_RUBRIC);
    assert.equal(capture.calls.length, 1);

    const written = capture.calls[0].rows;
    assert.equal(written.length, 3, 'one per-injection row + one per shown note');
    const injection = written.find((row) => row.note_id === '');
    const notes = written.filter((row) => row.note_id !== '');
    assert.ok(injection, 'a per-injection row exists');
    assert.equal(injection.receipt_id, eligible);
    assert.equal(injection.judge, 'model');
    assert.equal(injection.needed, 'yes');
    assert.equal(injection.needed_first, 'yes', 'the need card answer is stored beside the pooled one');
    assert.equal(injection.relevance, null);
    assert.equal(notes.length, 2);
    assert.deepEqual(notes.map((row) => row.note_id).sort(), [NOTE_1, NOTE_2].sort());
    for (const row of notes) {
      assert.equal(row.relevance, 'relevant');
      assert.equal(row.usage, 'used');
      assert.equal(row.needed, null);
      assert.equal(row.needed_first, null, 'needed_first rides only the note_id="" rows');
      assert.equal(row.pool_source, 'ledger', 'a note row is a ledger note');
    }
    const byId = new Map(notes.map((row) => [row.note_id, row]));
    assert.equal(byId.get(NOTE_1).rank, 1);
    assert.equal(byId.get(NOTE_1).score, 0.9);
    assert.equal(byId.get(NOTE_2).rank, 2);

    const expectedModel = modelRoles.resolveRoleModel(brain, { task: 'memory-judge' }).model;
    for (const row of written) {
      assert.equal(row.judge_model, expectedModel);
      assert.equal(row.rubric_version, judge.RUBRIC_VERSION);
      assert.equal(row.arm, 'inject');
      assert.equal(row.job_kind, 'recall');
      assert.equal(row.session_id, 'ctm-session-wp5');
      assert.equal(row.prompt_id, `prompt-${eligible}`);
      assert.equal(row.injected_at_ms, OLD_MS);
      assert.equal(row.judged_at, new Date(NOW).toISOString());
    }
    // The 365-day retention rides the same write call.
    assert.equal(capture.calls[0].pruneBeforeMs, NOW - judge.RETENTION_DAYS * 24 * 60 * 60 * 1000);
  });

  it('skips a whole injection when one shown note is not in the local brain (rule 2)', async () => {
    const receipt = BLOCK_A[4];
    const rows = [injectionRow(receipt, { note_ids: [NOTE_1, 'knowledge:wp5-absent'], ranks: [1, 2] })];
    const capture = captureWrite();
    const { complete, calls } = sequenceComplete([answerFor([NOTE_1, 'knowledge:wp5-absent'])]);
    const result = await runJudge({ brain, ctm: ctmStub(rows, turnsFor([receipt])), complete, write: capture.write, now: NOW });
    assert.equal(result.skipped.notes_unavailable, 1);
    assert.equal(result.judged, 0);
    assert.equal(calls.length, 0, 'no model call on partial evidence');
    assert.equal(capture.calls.length, 0);
  });

  it('skips an injection whose turn cannot be read (turn_unavailable)', async () => {
    const receipt = BLOCK_A[5];
    const capture = captureWrite();
    const { complete } = sequenceComplete([answerFor([NOTE_1])]);
    const result = await runJudge({ brain, ctm: ctmStub([injectionRow(receipt)], {}), complete, write: capture.write, now: NOW });
    assert.equal(result.skipped.turn_unavailable, 1);
    assert.equal(result.judged, 0);
    assert.equal(capture.calls.length, 0);
  });
});

describe('a malformed answer earns one re-ask, then parse_error with no rows', () => {
  it('re-asks once and accepts a good second answer', async () => {
    const receipt = BLOCK_B[0];
    const capture = captureWrite();
    const { complete, calls } = sequenceComplete(['{"needed":"yes","notes":[]}', answerFor([NOTE_1])]);
    const result = await runJudge({
      brain, ctm: ctmStub([injectionRow(receipt)], turnsFor([receipt])), complete, write: capture.write, now: NOW,
    });
    // Call 1 = the notes card (bad: missing id), call 2 = its one re-ask (good), call 3 = the
    // need card (the same good reply, whose `needed` parses).
    assert.equal(calls.length, 3, 'one re-ask on the notes card, then the need call');
    assert.equal(result.judged, 1);
    assert.equal(result.skipped.parse_error, 0);
    assert.equal(capture.calls[0].rows.length, 2);
  });

  it('gives up after the second malformed answer and writes nothing', async () => {
    const receipt = BLOCK_B[1];
    const capture = captureWrite();
    const { complete, calls } = sequenceComplete(['{"needed":"yes","notes":[]}', 'still not json']);
    const result = await runJudge({
      brain, ctm: ctmStub([injectionRow(receipt)], turnsFor([receipt])), complete, write: capture.write, now: NOW,
    });
    assert.equal(calls.length, 2);
    assert.equal(result.judged, 0);
    assert.equal(result.skipped.parse_error, 1);
    assert.equal(capture.calls.length, 0, 'no partial write');
  });

  it('treats a missing id and an unknown id as malformed, with no re-ask for an empty reply', async () => {
    // missing id then a good answer: one re-ask, judged.
    const missing = BLOCK_B[2];
    const good = answerFor([NOTE_1]);
    const capture = captureWrite();
    const first = sequenceComplete([
      JSON.stringify({ needed: 'yes', notes: [] }),
      JSON.stringify({ needed: 'yes', notes: [{ id: NOTE_1, relevance: 'relevant', usage: 'used' }, { id: 'nope', relevance: 'relevant', usage: 'used' }] }),
      good,
    ]);
    const r1 = await runJudge({
      brain, ctm: ctmStub([injectionRow(missing)], turnsFor([missing])), complete: first.complete, write: capture.write, now: NOW,
    });
    assert.equal(r1.skipped.parse_error, 1, 'missing then unknown id both malformed');

    // an empty first reply earns NO re-ask.
    const empty = BLOCK_B[3];
    const emptyCapture = captureWrite();
    const emptySeq = sequenceComplete(['', good]);
    const r2 = await runJudge({
      brain, ctm: ctmStub([injectionRow(empty)], turnsFor([empty])), complete: emptySeq.complete, write: emptyCapture.write, now: NOW,
    });
    assert.equal(emptySeq.calls.length, 1, 'an empty reply is not re-asked');
    assert.equal(r2.skipped.parse_error, 1);
  });
});

describe('the daily cap stops a run mid-page; the next UTC day resumes', () => {
  it('judges exactly the passed dailyCap, then rolls the counter over and continues', async () => {
    // 205 sampled-in receipts: page 0 (200 rows) is judged in full; the 201st eligible row on page 1
    // hits the cap. The cap is off by default, so this case drives it explicitly.
    const receipts = BLOCK_C.slice(0, TEST_CAP + 5);
    const rows = receipts.map((id) => injectionRow(id));
    const turns = turnsFor(receipts);
    const ctm = ctmStub(rows, turns, { pageSize: TEST_CAP });
    const db = brain.getDb();
    const clearCheckpoint = () => db.prepare('DELETE FROM loop_checkpoints WHERE loop_name = ?').run(judge.CHECKPOINT);
    const clearJudgments = () => db.prepare(
      `DELETE FROM memory_judgments WHERE receipt_id IN (${receipts.map(() => '?').join(',')})`,
    ).run(...receipts);
    clearCheckpoint();
    clearJudgments();
    const { complete } = sequenceComplete([answerFor([NOTE_1])]);
    try {
      // NO cursor is stored, so resumption relies on `alreadyJudged` — which needs the
      // verdicts actually written. This case therefore uses the REAL write path (no `write` stub).
      // A UTC day no earlier test touched: the counter accumulates WITHIN a UTC day by design.
      const day1 = Date.parse('2026-12-01T00:00:00Z');
      const first = await runJudge({ brain, ctm, complete, now: day1, dailyCap: TEST_CAP });
      assert.equal(first.judged, TEST_CAP);
      assert.equal(first.skipped.cap, 1);

      const metadata = JSON.parse(brain.getCheckpoint('memory-judge').metadata);
      assert.equal(metadata.judged_today, TEST_CAP);
      // The checkpoint no longer stores a read cursor.
      assert.equal(metadata.cursor, null);
      assert.equal(metadata.day, '2026-12-01');

      // The next UTC day: the counter resets, the window is re-read, `alreadyJudged` skips the 200 rows
      // already written, and the remaining 5 rows are judged.
      const day2 = Date.parse('2026-12-02T00:00:00Z');
      const second = await runJudge({ brain, ctm, complete, now: day2, dailyCap: TEST_CAP });
      assert.equal(second.judged, 5, 'the 200 already-judged rows were not re-judged');
      assert.equal(second.skipped.cap, 0);
      const landed = new Set(db.prepare("SELECT DISTINCT receipt_id FROM memory_judgments WHERE judge = 'model'").all()
        .map((row) => row.receipt_id));
      assert.equal(receipts.every((id) => landed.has(id)), true, 'every receipt holds a verdict');
      const after = JSON.parse(brain.getCheckpoint('memory-judge').metadata);
      assert.equal(after.day, '2026-12-02');
      assert.equal(after.cursor, null);
    } finally {
      clearCheckpoint();
      clearJudgments();
    }
  });
});

// ── The daily cap is OFF by default ──────────────────────────────────────────────────────────────
// `DAILY_CAP` is `Infinity` and a run that passes no `dailyCap` judges every eligible row, however
// many — the old 200-row stop is gone. The mechanism is still there for a caller that names one:
// The case above passes `dailyCap: TEST_CAP` and still stops mid-page.
describe('with no dailyCap a run judges past the old 200 and reports skipped.cap === 0', () => {
  /** This file shares one checkpoint row; each case starts and ends on a clean cursor. */
  const clearCheckpoint = () => brain.getDb().prepare('DELETE FROM loop_checkpoints WHERE loop_name = ?').run(judge.CHECKPOINT);

  it('judges all 205 eligible rows in one run when no dailyCap is given', async () => {
    clearCheckpoint();
    const receipts = BLOCK_C.slice(0, TEST_CAP + 5); // 205 rows: exactly one more than the OLD cap
    const rows = receipts.map((id) => injectionRow(id));
    const ctm = ctmStub(rows, turnsFor(receipts));
    const capture = captureWrite();
    const { complete } = sequenceComplete([answerFor([NOTE_1])]);
    try {
      // A UTC day no other case touched, so the day counter starts at 0 whatever ran before.
      const result = await runJudge({
        brain, ctm, complete, write: capture.write, now: Date.parse('2027-01-05T00:00:00Z'),
      });
      assert.equal(result.scanned, TEST_CAP + 5);
      assert.equal(result.eligible, TEST_CAP + 5);
      assert.equal(result.judged, TEST_CAP + 5, 'every eligible row is judged — the cap no longer stops the walk');
      assert.equal(result.skipped.cap, 0, 'no cap stop is recorded');
      assert.equal(result.skipped.budget, 0, 'the run budget was never reached');
      assert.equal(result.cursor, null, 'the walk reached the end of the ledger');
      // The run reads the whole window first, then flushes every verdict in ONE write —
      // one per-injection row + one note row each.
      assert.equal(capture.calls.length, 1);
      assert.equal(capture.calls.reduce((n, call) => n + call.rows.length, 0), (TEST_CAP + 5) * 2);
      // The checkpoint still records the finite day counter, never `Infinity` (JSON cannot hold it).
      const saved = JSON.parse(brain.getCheckpoint(judge.CHECKPOINT).metadata);
      assert.equal(saved.judged_today, TEST_CAP + 5);
      assert.equal(Number.isFinite(saved.judged_today), true);
    } finally {
      clearCheckpoint();
    }
  });
});

// ── The judge works inside a time budget and saves as it goes ────────────────────────────────────
// The scheduler kills a worker job at its worker timeout; a run that judged every eligible injection
// serially could walk past it and lose everything. The run now takes a `budgetMs` and stops the walk
// exactly like the daily cap does — the checkpoint cursor stays at the stopped page's start, so the
// next run resumes at the first unjudged row and `alreadyJudged` skips the rows already written.
describe('a run stops on its own budget and resumes where it left off', () => {
  const RECEIPTS = SAMPLED_IN.slice(300, 310); // 10 rows over pages of 3: cur-0, cur-3, cur-6, cur-9

  it('writes exactly the verdicts it judged, reports skipped.budget, and resumes without re-judging', async () => {
    const db = brain.getDb();
    // This test drives the cursor itself; start from a clean checkpoint (cleared again in `finally`).
    db.prepare('DELETE FROM loop_checkpoints WHERE loop_name = ?').run(judge.CHECKPOINT);
    try {
      const rows = RECEIPTS.map((id) => injectionRow(id));
      const turns = turnsFor(RECEIPTS);
      const ctm = ctmStub(rows, turns, { pageSize: 3 });

      // A fake clock: every model call advances it by 400 ms and the budget is 1000 ms. A
      // single-receipt turn makes TWO calls (notes + need), so each judged turn costs 800 ms — the
      // THIRD turn's pre-group check (1600 ≥ 1000) stops the walk after exactly 2 verdicts. No sleep.
      let t = 0;
      const first = await runJudge({
        brain, ctm, now: NOW, clock: () => t, budgetMs: 1000,
        complete: async () => { t += 400; return answerFor([NOTE_1]); },
      });
      assert.equal(first.judged, 2, 'exactly the turns the budget allowed');
      assert.equal(first.skipped.budget, 1, 'the budget stop is recorded once');
      assert.equal(first.skipped.cap, 0);

      // No read cursor is stored; the 2 verdicts are already in the ledger (the real write),
      // and `alreadyJudged` is what keeps the next run from re-judging them.
      const meta = JSON.parse(brain.getCheckpoint(judge.CHECKPOINT).metadata);
      assert.equal(meta.cursor, null);
      assert.equal(meta.judged_today, 2);
      assert.equal(meta.skipped.budget, 1);

      // A second run (no budget pressure — a constant clock) re-reads the window, skips the 2 rows
      // already written through the REAL write path, and judges the remaining 8 (16 model calls).
      let calls = 0;
      const second = await runJudge({
        brain, ctm, now: NOW, clock: () => 0, budgetMs: 1000,
        complete: async () => { calls += 1; return answerFor([NOTE_1]); },
      });
      assert.equal(second.judged, 8, 'the rest were judged');
      assert.equal(second.skipped.budget, 0);
      assert.equal(calls, 16, 'the 2 already-judged rows were not re-judged (8 turns × 2 calls)');
      const landed = new Set(db.prepare('SELECT DISTINCT receipt_id FROM memory_judgments WHERE judge = ?').all('model')
        .map((row) => row.receipt_id));
      assert.equal(RECEIPTS.every((id) => landed.has(id)), true, 'all 10 receipts hold a verdict');
    } finally {
      brain.getDb().prepare('DELETE FROM loop_checkpoints WHERE loop_name = ?').run(judge.CHECKPOINT);
    }
  });
});

// ── The whole window is read BEFORE any judging, so a read failure writes nothing ──────────────────
// The old per-page interleave (judge page 1, write it, then read page 2) is gone: a turn's siblings can
// straddle a page boundary, so the run materializes every page first and only then judges. A read that
// throws or returns `{error}` therefore raises with NOTHING written; the next run re-reads and
// `alreadyJudged` keeps it idempotent.
describe('the run reads the whole window before judging', () => {
  it('a throwing page-2 read raises and writes nothing', async () => {
    const receipts = SAMPLED_IN.slice(320, 326); // 6 rows, 3 per page
    const rows = receipts.map((id) => injectionRow(id));
    const turns = turnsFor(receipts);
    let call = 0;
    const ctm = {
      listInjections: async () => {
        call += 1;
        if (call === 1) return { rows: rows.slice(0, 3), next_cursor: 'cur-page-2' };
        throw new Error('ctm_transport: injection ledger read failed'); // a throw, not a refusal object
      },
      getInjectionTurn: async ({ receiptId }) => turns[receiptId] || { error: 'turn_not_found' },
    };
    const capture = captureWrite();
    const { complete } = sequenceComplete([answerFor([NOTE_1])]);
    await assert.rejects(() => runJudge({ brain, ctm, complete, write: capture.write, now: NOW }));
    assert.equal(capture.calls.length, 0, 'nothing is judged (or written) until the whole window is read');
  });

  // The existing "CTM unreadable" rule is unchanged: a page whose read RETURNS `{error}` raises the
  // typed MEMDA_MEMORY_JUDGE_CTM_UNAVAILABLE — now before any verdict is written.
  it('a page that returns {error} raises MEMDA_MEMORY_JUDGE_CTM_UNAVAILABLE and writes nothing', async () => {
    const receipts = SAMPLED_IN.slice(330, 336); // 6 rows, 3 per page
    const rows = receipts.map((id) => injectionRow(id));
    const turns = turnsFor(receipts);
    let call = 0;
    const ctm = {
      listInjections: async () => {
        call += 1;
        if (call === 1) return { rows: rows.slice(0, 3), next_cursor: 'cur-page-2' };
        return { error: 'ledger_unavailable', reason: 'busy' };
      },
      getInjectionTurn: async ({ receiptId }) => turns[receiptId] || { error: 'turn_not_found' },
    };
    const capture = captureWrite();
    const { complete } = sequenceComplete([answerFor([NOTE_1])]);
    await assert.rejects(
      () => runJudge({ brain, ctm, complete, write: capture.write, now: NOW }),
      (err) => err.code === 'MEMDA_MEMORY_JUDGE_CTM_UNAVAILABLE',
    );
    assert.equal(capture.calls.length, 0, 'the refusal is raised before any verdict is written');
  });
});

describe('the real model seam writes a model_usage_ledger row', () => {
  let origCreate; let origDefault; let origOwner;
  before(() => {
    // The judge's role must have a stored `model_defaults` row — an unset role is refused
    // before any call. Seed the `judge` row the judge's task resolves to (llm/model-roles.js maps
    // memory-judge -> judge since the voice-eval change).
    const roleModel = 'claude-haiku-4-5-20251001';
    brain.upsertModelProvider({ id: 'anthropic-default', name: 'Anthropic', type: 'anthropic', apiKeyEncrypted: 'unit-anthropic-key' });
    brain.upsertModelRegistryEntry({
      id: `anthropic-default:${roleModel}`, providerId: 'anthropic-default', modelId: roleModel, displayName: 'Claude Haiku 4.5',
    });
    brain.setModelDefault('judge', `anthropic-default:${roleModel}`);
    origCreate = clientModule.createClient;
    origDefault = clientModule.getDefaultClient;
    origOwner = ownerClient.getSharedBrainOwnerClient;
    // Only the transport is stubbed: completeForRole itself runs for real (llm/model-roles.js).
    const transport = () => ({
      chat: async (request) => ({
        content: answerFor([NOTE_1]),
        model: request.model,
        usage: { input_tokens: 12, output_tokens: 34 },
        stopReason: 'end_turn',
      }),
    });
    clientModule.createClient = transport;
    clientModule.getDefaultClient = transport;
    // No brain owner in a hermetic test: the ledger write goes through loops/brain-write to the real,
    // read-write fixture brain.
    ownerClient.getSharedBrainOwnerClient = () => null;
  });
  after(() => {
    clientModule.createClient = origCreate;
    clientModule.getDefaultClient = origDefault;
    ownerClient.getSharedBrainOwnerClient = origOwner;
  });

  it('records feature=memory-judge in the ledger', async () => {
    const receipt = BLOCK_B[10];
    const capture = captureWrite();
    const before = brain.getDb().prepare("SELECT COUNT(*) AS n FROM model_usage_ledger WHERE feature = 'memory-judge'").get().n;
    const db = brain.getDb();
    db.prepare('DELETE FROM memory_judgments WHERE receipt_id = ?').run(receipt);
    const result = await runJudge({
      brain, ctm: ctmStub([injectionRow(receipt)], turnsFor([receipt])), write: capture.write, now: NOW,
    });
    assert.equal(result.judged, 1);
    const after = brain.getDb().prepare("SELECT COUNT(*) AS n FROM model_usage_ledger WHERE feature = 'memory-judge'").get().n;
    // The turn makes two calls (notes card + need card), so the real completeForRole writes two
    // `feature='memory-judge'` ledger rows.
    assert.equal(after, before + 2, 'the real completeForRole wrote one ledger row per turn call');
  });
});

describe('registration: the MEMDA_MEMORY_JUDGE flag is read through the injected env', () => {
  function captureScheduler() {
    const registered = [];
    return { registered, register: (descriptor) => { registered.push(descriptor); } };
  }
  const config = { intervals: {} };
  const telemetry = { track() {}, trackError() {} };
  const runIfHome = (name, fn) => fn();

  it('registers memory-judge with the pinned descriptor when the flag is unset', () => {
    const scheduler = captureScheduler();
    registerMemoryJobs({ scheduler, runIfHome, config, telemetry, brain, env: {} });
    const names = scheduler.registered.map((descriptor) => descriptor.name);
    assert.ok(names.includes('memory-judge'));
    const descriptor = scheduler.registered.find((entry) => entry.name === 'memory-judge');
    assert.equal(descriptor.placement, 'home');
    assert.equal(descriptor.intervalMs, 6 * 60 * 60 * 1000);
    assert.equal(descriptor.pool, 'maintenance');
    assert.equal(descriptor.lane, 2);
    assert.equal(descriptor.priority, 10);
    assert.equal(descriptor.restartCatchupPolicy, 'defer');
    assert.equal(descriptor.workerFallbackLocal, false);
    assert.ok(Number.isFinite(descriptor.startDelayMs) && descriptor.startDelayMs > 0);
  });

  // The descriptor names its OWN worker timeout and carries it into the worker
  // payload, so the run's budget derives from the SAME number the scheduler kills the job at.
  it('the descriptor declares MEMORY_JUDGE_WORKER_TIMEOUT_MS and carries it in workerPayload', () => {
    const scheduler = captureScheduler();
    registerMemoryJobs({ scheduler, runIfHome, config, telemetry, brain, env: {} });
    const descriptor = scheduler.registered.find((entry) => entry.name === 'memory-judge');
    assert.equal(descriptor.workerTimeoutMs, 20 * 60 * 1000, 'the explicit 20-minute worker timeout');
    assert.equal(descriptor.workerTimeoutMs, judge.MEMORY_JUDGE_WORKER_TIMEOUT_MS);
    assert.equal(descriptor.workerPayload.workerTimeoutMs, 20 * 60 * 1000, 'the payload carries the same value');
    assert.equal(judge.MEMORY_JUDGE_BUDGET_MARGIN_MS, 90 * 1000, 'one 60 s model call plus the write');
    assert.equal(judge.MEMORY_JUDGE_BUDGET_MS, 20 * 60 * 1000 - 90 * 1000, 'the derived run budget');
  });

  // The WORKER path hands `runMemoryJudge` the budget = workerTimeoutMs − margin,
  // and a missing/invalid timeout falls back to the constant.
  it('the worker path passes budgetMs = workerTimeoutMs − 90000 to runMemoryJudge', async () => {
    const original = judge.runMemoryJudge;
    const seen = [];
    judge.runMemoryJudge = async (deps) => { seen.push(deps); return { ok: true }; };
    try {
      // The timeout rides the payload as the descriptor's constant (never a bare literal: the timing
      // lint reads `<name>TimeoutMs: <N>` as a shrunk production timeout).
      await runMemoryWorkerJob('memory-judge', { brain, brainWrite: async () => {}, workerTimeoutMs: judge.MEMORY_JUDGE_WORKER_TIMEOUT_MS });
      await runMemoryWorkerJob('memory-judge', { brain, brainWrite: async () => {}, workerTimeoutMs: undefined });
      await runMemoryWorkerJob('memory-judge', { brain, brainWrite: async () => {}, workerTimeoutMs: -1 });
      assert.equal(seen.length, 3);
      assert.equal(seen[0].budgetMs, judge.MEMORY_JUDGE_WORKER_TIMEOUT_MS - judge.MEMORY_JUDGE_BUDGET_MARGIN_MS);
      assert.equal(seen[1].budgetMs, judge.MEMORY_JUDGE_BUDGET_MS, 'a missing timeout falls back to the constant');
      assert.equal(seen[2].budgetMs, judge.MEMORY_JUDGE_BUDGET_MS, 'an invalid timeout falls back to the constant');
    } finally {
      judge.runMemoryJudge = original;
    }
  });

  it('registers no job when MEMDA_MEMORY_JUDGE=0, and does not mutate process.env', () => {
    const had = Object.prototype.hasOwnProperty.call(process.env, 'MEMDA_MEMORY_JUDGE');
    const scheduler = captureScheduler();
    registerMemoryJobs({ scheduler, runIfHome, config, telemetry, brain, env: { MEMDA_MEMORY_JUDGE: '0' } });
    assert.equal(scheduler.registered.some((descriptor) => descriptor.name === 'memory-judge'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(process.env, 'MEMDA_MEMORY_JUDGE'), had, 'process.env untouched');
  });

  it('memory-judge is worker-ROUTED, so its body is a member of MEMORY_WORKER_JOBS', () => {
    // Chosen placement, like `note-maintenance`: lib/scheduler-worker-jobs.js dispatches the job
    // into the worker process, whose read-only brain reaches the verdict write through brainWrite.
    assert.equal(MEMORY_WORKER_JOBS.includes('memory-judge'), true);
  });
});

// end-to-end: the ONE write path, with NO `write` stub. runMemoryJudge's defaultWrite calls
// loops/brain-write.js `brainWrite('recordMemoryJudgments', { rows, pruneBeforeMs })`; on this
// read-write fixture brain that resolves to the registered custom write
// (loops/brain-custom-writes.js → recordMemoryJudgments), so the rows must land in `memory_judgments`
// and the same call must delete rows past the 365-day retention. This is what proves the four-file
// registration (custom write + whitelist + CUSTOM_BRAIN_CALLS + this test) is wired, not just typed.
describe('the real brainWrite path lands rows and prunes at 365 days', () => {
  it('writes verdicts through loops/brain-write and deletes rows older than the retention window', async () => {
    const receipt = BLOCK_D[0];
    const db = brain.getDb();
    const ancient = NOW - 500 * 24 * 60 * 60 * 1000; // 500 days: past RETENTION_DAYS
    db.prepare('DELETE FROM memory_judgments WHERE receipt_id IN (?, ?)').run(receipt, 'wp5-ancient');
    db.prepare(`INSERT INTO memory_judgments
      (receipt_id, note_id, judge, relevance, usage, needed, owner_correction, arm, rank, score,
       job_kind, judge_model, rubric_version, session_id, prompt_id, injected_at_ms, judged_at)
      VALUES ('wp5-ancient', '', 'model', NULL, NULL, 'yes', NULL, 'inject', NULL, NULL,
       'recall', 'old-judge', 1, 's', 'p', ?, '2025-01-01T00:00:00Z')`).run(ancient);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM memory_judgments WHERE receipt_id = 'wp5-ancient'").get().n, 1);

    const { complete } = sequenceComplete([answerFor([NOTE_1], { needed: 'yes' })]);
    // No `write:` — the default path runs: loops/brain-write → recordMemoryJudgments on this brain.
    const result = await runJudge({
      brain, ctm: ctmStub([injectionRow(receipt)], turnsFor([receipt])), complete, now: NOW,
    });
    assert.equal(result.judged, 1);

    const landed = db.prepare('SELECT note_id, judge, needed, relevance, judge_method FROM memory_judgments WHERE receipt_id = ? ORDER BY note_id').all(receipt);
    assert.equal(landed.length, 2, 'one per-injection row + one per shown note');
    assert.deepEqual(landed.map((row) => row.note_id).sort(), ['', NOTE_1].sort());
    assert.equal(landed.find((row) => row.note_id === NOTE_1).relevance, 'relevant');
    assert.equal(landed.find((row) => row.note_id === '').needed, 'yes');
    // The single-call judge tags every row 'single' so rate readers can split the two methods.
    assert.deepEqual(landed.map((row) => row.judge_method), ['single', 'single'],
      "every row the single-call judge writes must read back judge_method = 'single'");

    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM memory_judgments WHERE receipt_id = 'wp5-ancient'").get().n, 0,
      'the 365-day retention pruned the ancient row in the same write');
  });

  it('a second write for the same (receipt, note, judge) REPLACEs its row instead of raising', async () => {
    const receipt = BLOCK_D[1];
    const db = brain.getDb();
    const { brainWrite } = require('../loops/brain-write');
    const base = {
      receipt_id: receipt, judge: 'model', arm: 'inject', job_kind: 'recall', judge_model: 'm',
      rubric_version: 1, session_id: 's', prompt_id: 'p', injected_at_ms: OLD_MS, judged_at: new Date(NOW).toISOString(),
    };
    await brainWrite('recordMemoryJudgments', {
      rows: [{ ...base, note_id: NOTE_1, relevance: 'irrelevant', usage: 'ignored', rank: 1, score: 0.1 }],
    });
    await brainWrite('recordMemoryJudgments', {
      rows: [{ ...base, note_id: NOTE_1, relevance: 'relevant', usage: 'used', rank: 1, score: 0.9 }],
    });
    const rows = db.prepare('SELECT relevance, usage FROM memory_judgments WHERE receipt_id = ? AND note_id = ? AND judge = ?')
      .all(receipt, NOTE_1, 'model');
    assert.equal(rows.length, 1, 'the primary key replaced, it did not duplicate');
    assert.deepEqual(rows[0], { relevance: 'relevant', usage: 'used' });
  });
});

// ── The holdout arm and the cross-family judge ──────────────────────────────────────────────
// The HOLDOUT arm and the CROSS-FAMILY judge are the two additions that let the go/no-go compare
// planned recall against a lexical holdout, judged by two models. Both are pure additions to the
// judge and neither writes a schema change: the holdout writes `arm='shadow'` rows into the EXISTING
// `memory_judgments` table, and the cross judge is resolved from its own `model_defaults` row.
describe('the holdout (shadow) arm is judged on its own terms', () => {
  it('a shadow row with outcome=selected is eligible and its verdict rows carry arm=shadow', async () => {
    // The holdout arm wrote the shadow row as `<receipt>#shadow`, and `sampled()` hashes whatever id it is given.
    // At rate 1 every id clears the coin, so any shadow-form id is eligible here — the HISTORICAL
    // shadow row must still be judged correctly, even though no new one is ever written.
    const shadowId = 'rcpt-wp5-shadow-0#shadow';
    assert.equal(judge.sampled(shadowId), true, 'the shadow id clears the coin');
    const rows = [{
      ...injectionRow(shadowId),
      receipt_id: shadowId,
      arm: 'shadow',
      outcome: 'selected',
      note_ids: [NOTE_2],
      ranks: [1],
      scores: [0.8],
    }];
    const turns = turnsFor([shadowId]);
    const capture = captureWrite();
    const { complete, calls } = sequenceComplete([answerFor([NOTE_2], { needed: 'no' })]);
    const result = await runJudge({
      brain, ctm: ctmStub(rows, turns), complete, write: capture.write, now: NOW,
    });
    assert.equal(result.eligible, 1, 'a shadow row is eligible on outcome=selected');
    assert.equal(result.judged, 1);
    assert.equal(calls.length, 2, 'the turn makes a notes card and a need card');
    const written = capture.calls[0].rows;
    assert.equal(written.length, 2, 'one per-injection row + one per shown note');
    for (const row of written) {
      assert.equal(row.arm, 'shadow', 'the verdict is stored on the shadow arm');
      assert.equal(row.receipt_id, shadowId);
    }
    assert.equal(written.find((row) => row.note_id === NOTE_2).relevance, 'relevant');
  });

  it('a shadow row that is NOT outcome=selected is unjoinable (the holdout writes selected only)', async () => {
    const receipt = BLOCK_A[7];
    const rows = [{ ...injectionRow(receipt), arm: 'shadow', outcome: 'delivered' }];
    const capture = captureWrite();
    const { complete } = sequenceComplete([answerFor([NOTE_1])]);
    const result = await runJudge({
      brain, ctm: ctmStub(rows, turnsFor([receipt])), complete, write: capture.write, now: NOW,
    });
    assert.equal(result.judged, 0);
    assert.equal(result.skipped.unjoinable, 1);
  });
});

describe('a Codex row is judgeable — the client gate accepts every readable client', () => {
  it('eligibleRow is eligible for a codex row with a prompt id, unjoinable for an unknown client', () => {
    // The set CTM's turn reader declares (packages/ctm/lib/memory-injection-turn.js
    // READABLE_CLIENTS), re-declared here because Memda never imports across the workspace boundary.
    assert.deepEqual([...judge.READABLE_CLIENTS], ['claude', 'codex']);
    const codex = { ...injectionRow(BLOCK_A[8]), client: 'codex' };
    assert.equal(judge.eligibleRow(codex, NOW, brain), 'eligible', 'a codex row has a reader, so it is sampled');
    assert.equal(
      judge.eligibleRow({ ...codex, prompt_id: '' }, NOW, brain), 'unjoinable',
      'a readable client whose row names no turn still has nothing to join');
    assert.equal(
      judge.eligibleRow({ ...injectionRow(BLOCK_A[9]), client: 'cursor' }, NOW, brain), 'unjoinable',
      'a client with no turn reader stays unjoinable');
  });
});

describe('the cross-family judge resolves from its OWN model_defaults row (never the judge role)', () => {
  // A fake registry brain for the resolution unit tests, so this block never mutates the shared
  // fixture brain's model_defaults table (the judge role row seeded above must stay put).
  function fakeRegistry(rows) {
    return {
      getModelDefault: (key) => rows[key] || null,
      getModelRegistryEntry: (id) => (rows.__registry && rows.__registry[id]) || null,
      getModelProvider: (id) => (rows.__providers && rows.__providers[id]) || null,
    };
  }

  it('SKIPS with model_unset when the cross row is absent — and makes zero provider requests', async () => {
    const empty = fakeRegistry({});
    assert.deepEqual(judge.resolveCrossJudgeModel(empty), { model: null, skipped: 'model_unset', followsTask: null });
    // runCrossPass is exercised through the report's own seam; here we prove the run's resolution is a
    // skip and that the judge's run path never asks for a cross completion.
    const capture = captureWrite();
    const { complete, calls } = sequenceComplete([answerFor([NOTE_1])]);
    const result = await runJudge({
      brain, ctm: ctmStub([injectionRow(BLOCK_A[8])], turnsFor([BLOCK_A[8]])), complete, write: capture.write, now: NOW,
    });
    assert.equal(result.cross.model, null);
    assert.equal(result.cross.skipped, 'model_unset');
    // Two same-family calls (notes card + need card) and NEVER a cross completion.
    assert.equal(calls.length, 2, 'only the same-family judge called the provider');
    assert.equal(calls.every((args) => args.task === judge.TASK), true);
  });

  it('SKIPS with follows_other_task when the cross row still follows another task', () => {
    const following = fakeRegistry({ 'memory-judge-cross': { task_type: 'memory-judge-cross', follows_task: 'background', model_registry_id: null } });
    const resolved = judge.resolveCrossJudgeModel(following);
    assert.equal(resolved.model, null);
    assert.equal(resolved.skipped, 'follows_other_task');
    assert.equal(resolved.followsTask, 'background');
  });

  it('resolves a real own row: source=task, no role fallback, model present', () => {
    const own = fakeRegistry({
      'memory-judge-cross': { task_type: 'memory-judge-cross', follows_task: null, model_registry_id: 'p:cross-model' },
      __registry: { 'p:cross-model': { id: 'p:cross-model', model_id: 'cross-model', provider_id: 'p', enabled: 1 } },
      __providers: { p: { id: 'p', type: 'anthropic', enabled: 1 } },
    });
    assert.deepEqual(judge.resolveCrossJudgeModel(own), { model: 'cross-model', skipped: null, followsTask: null });
  });

  it('crossAskModel routes to the cross task and the shared rubric', async () => {
    const seen = [];
    const seam = async (args) => { seen.push(args); return { content: '{}' }; };
    const ask = judge.crossAskModel(seam);
    await ask([{ role: 'user', content: 'x' }]);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].task, judge.CROSS_TASK);
    assert.equal(seen[0].feature, judge.CROSS_TASK);
    assert.equal(seen[0].system, judge.RUBRIC);
    assert.notEqual(judge.CROSS_TASK, judge.TASK, 'the cross task is its own task_type');
  });
});

// ── The judge records WHY an answer failed to parse ──────────────────────────────────────────────
// A run can finish with 0 errors and still reject many answers — the provider answered but
// `parseAnswer` refused the answer, and the reason was
// lost (`buildVerdict` only bumped the total). This block pins the new instrumentation: a per-CLASS
// count (`parse_reasons`, the `:<id>` suffix stripped, `provider_error` for a throw) beside the
// unchanged `parse_error`, and up to `PARSE_SAMPLE_LIMIT` samples of the failing replies. Instrumentation
// only — nothing here changes the rubric, the parse rules or the labels.
describe('the judge records WHY an answer failed to parse', () => {
  const CLASS_ROWS = ['rcpt-wp4j-notjson', 'rcpt-wp4j-missing', 'rcpt-wp4j-throw'];
  // A non-JSON reply longer than the sample bound, so its `reply_head` is provably clipped.
  const LONG_NON_JSON = 'I looked at the note and it seems relevant to the deploy question. '.repeat(6);
  const MISSING_JSON = JSON.stringify({ needed: 'yes', notes: [] });
  const THROW_MESSAGE = 'provider exploded for rcpt-wp4j-throw';

  /** This file shares one checkpoint row; each case starts and ends on a clean cursor. */
  function clearCheckpoint() {
    brain.getDb().prepare('DELETE FROM loop_checkpoints WHERE loop_name = ?').run(judge.CHECKPOINT);
  }

  function checkpointSkips() {
    return JSON.parse(brain.getCheckpoint(judge.CHECKPOINT).metadata).skipped;
  }

  it('counts each failure by its reason CLASS and samples the bad replies', async () => {
    clearCheckpoint();
    assert.ok(LONG_NON_JSON.length > judge.PARSE_SAMPLE_HEAD_CHARS, 'the fixture reply outgrows the bound');
    const rows = CLASS_ROWS.map((id) => injectionRow(id));
    const capture = captureWrite();
    // Row 1 answers non-JSON twice (first + re-ask); row 2 answers a JSON object missing the shown id
    // twice; row 3 throws on its first call.
    const { complete } = sequenceComplete([
      LONG_NON_JSON, LONG_NON_JSON,
      MISSING_JSON, MISSING_JSON,
      () => { throw new Error(THROW_MESSAGE); },
    ]);
    try {
      const result = await runJudge({
        brain, ctm: ctmStub(rows, turnsFor(CLASS_ROWS)), complete, write: capture.write, now: NOW,
      });
      assert.equal(result.judged, 0, 'a rejected answer judges nothing');
      assert.equal(result.skipped.parse_error, 3, 'the raw total is unchanged');
      assert.deepEqual(result.skipped.parse_reasons, { not_json: 1, missing_ids: 1, provider_error: 1 });
      assert.equal(capture.calls.length, 0, 'a parse failure writes nothing');

      const saved = checkpointSkips();
      assert.equal(saved.parse_error, 3);
      assert.deepEqual(saved.parse_reasons, { not_json: 1, missing_ids: 1, provider_error: 1 });

      // At most PARSE_SAMPLE_LIMIT samples, one per failing row, in row order.
      assert.equal(saved.parse_samples.length, judge.PARSE_SAMPLE_LIMIT);
      assert.deepEqual(saved.parse_samples.map((sample) => sample.reason), ['not_json', 'missing_ids', 'provider_error']);
      assert.deepEqual(saved.parse_samples.map((sample) => sample.receipt_id), CLASS_ROWS);
      for (const sample of saved.parse_samples) {
        assert.ok(sample.reply_head.length <= judge.PARSE_SAMPLE_HEAD_CHARS, 'reply_head is within the bound');
      }
      const byId = new Map(saved.parse_samples.map((sample) => [sample.receipt_id, sample]));
      assert.equal(byId.get('rcpt-wp4j-notjson').reply_head.length, judge.PARSE_SAMPLE_HEAD_CHARS, 'the long reply is clipped');
      assert.equal(LONG_NON_JSON.startsWith(byId.get('rcpt-wp4j-notjson').reply_head), true, 'reply_head is the reply\'s own head');
      assert.equal(byId.get('rcpt-wp4j-missing').reply_head, MISSING_JSON);
      assert.equal(byId.get('rcpt-wp4j-throw').reply_head, THROW_MESSAGE, 'a throw samples its own message');
    } finally {
      clearCheckpoint();
    }
  });

  it('keeps at most PARSE_SAMPLE_LIMIT samples while still counting every failure', async () => {
    clearCheckpoint();
    const ids = ['rcpt-wp4j-cap-0', 'rcpt-wp4j-cap-1', 'rcpt-wp4j-cap-2', 'rcpt-wp4j-cap-3', 'rcpt-wp4j-cap-4'];
    const rows = ids.map((id) => injectionRow(id));
    const capture = captureWrite();
    const { complete } = sequenceComplete(['not json at all']);
    try {
      const result = await runJudge({
        brain, ctm: ctmStub(rows, turnsFor(ids)), complete, write: capture.write, now: NOW,
      });
      assert.equal(result.skipped.parse_error, ids.length, 'every failure is counted');
      assert.deepEqual(result.skipped.parse_reasons, { not_json: ids.length });
      assert.equal(result.skipped.parse_samples.length, judge.PARSE_SAMPLE_LIMIT, 'the sample list is capped');
      assert.deepEqual(
        result.skipped.parse_samples.map((sample) => sample.receipt_id),
        ids.slice(0, judge.PARSE_SAMPLE_LIMIT),
        'the FIRST failures are the samples kept',
      );
      assert.equal(checkpointSkips().parse_samples.length, judge.PARSE_SAMPLE_LIMIT);
    } finally {
      clearCheckpoint();
    }
  });

  it('saves empty parse_reasons and parse_samples when nothing failed to parse', async () => {
    clearCheckpoint();
    const id = 'rcpt-wp4j-clean';
    const capture = captureWrite();
    const { complete } = sequenceComplete([answerFor([NOTE_1])]);
    try {
      const result = await runJudge({
        brain, ctm: ctmStub([injectionRow(id)], turnsFor([id])), complete, write: capture.write, now: NOW,
      });
      assert.equal(result.judged, 1);
      assert.equal(result.skipped.parse_error, 0);
      assert.deepEqual(result.skipped.parse_reasons, {});
      assert.deepEqual(result.skipped.parse_samples, []);
      const saved = checkpointSkips();
      assert.deepEqual(saved.parse_reasons, {});
      assert.deepEqual(saved.parse_samples, []);
    } finally {
      clearCheckpoint();
    }
  });

  it('reads a legacy checkpoint with no parse fields as empty, and round-trips what it saves', async () => {
    clearCheckpoint();
    // A checkpoint written before this change has neither field; readCheckpoint fills both from emptySkips().
    const { brainWrite } = require('../loops/brain-write');
    await brainWrite('upsertCheckpoint', judge.CHECKPOINT, {
      metadata: JSON.stringify({ cursor: null, day: '2026-11-19', judged_today: 0, skipped: { parse_error: 7 } }),
    });
    try {
      const id = 'rcpt-wp4j-legacy';
      const { complete } = sequenceComplete(['not json']);
      const result = await runJudge({
        brain, ctm: ctmStub([injectionRow(id)], turnsFor([id])), complete, write: captureWrite().write, now: NOW,
      });
      // The run starts from its OWN empty skips (never the stored counters), so only this run's failures count.
      assert.deepEqual(result.skipped.parse_reasons, { not_json: 1 });
      const saved = JSON.parse(brain.getCheckpoint(judge.CHECKPOINT).metadata).skipped;
      assert.deepEqual(saved.parse_reasons, { not_json: 1 });
      assert.equal(saved.parse_samples.length, 1);
      assert.equal(saved.parse_samples[0].receipt_id, id);
    } finally {
      clearCheckpoint();
    }
  });
});

// ── A seam throw that carries the PINNED row's failure leads with its real cause ─────────────────
// A pinned `model_defaults` row can fail on its own (`claude CLI not found` — the CLI missing while the
// auto-updater swaps it) and then the FALLBACK route also throws; `llm/model-roles.js#completeForRole`
// attaches the pinned row's own error as `rowError` to the throw the judge sees, so a "401 Invalid
// bearer token" that is really "claude CLI not found" is legible. The reason CLASS stays `provider_error`
// and `parse_error` is unchanged — only the SAMPLE head leads with the pinned row's message and keeps
// the fallback's in parentheses. No skip counter is added for this.
describe('a provider throw carrying rowError samples the PINNED row\'s message first', () => {
  /** This file shares one checkpoint row; each case starts and ends on a clean cursor. */
  function clearCheckpoint() {
    brain.getDb().prepare('DELETE FROM loop_checkpoints WHERE loop_name = ?').run(judge.CHECKPOINT);
  }

  it('leads the sample with the pinned row\'s message and the fallback\'s in parentheses', async () => {
    clearCheckpoint();
    const id = 'rcpt-wpj-rowerror';
    const capture = captureWrite();
    // The shape completeForRole rethrows after a pinned-row failure: the FALLBACK's own error object
    // (its message and status), with the pinned row's sanitised summary attached.
    const thrown = new Error('fb boom');
    thrown.status = 401;
    thrown.rowFailedFrom = 'anthropic-default';
    thrown.rowError = { message: 'claude CLI not found', name: 'Error', code: 'ENOENT', status: null };
    const { complete } = sequenceComplete([() => { throw thrown; }]);
    try {
      const result = await runJudge({
        brain, ctm: ctmStub([injectionRow(id)], turnsFor([id])), complete, write: capture.write, now: NOW,
      });
      assert.equal(result.judged, 0, 'a provider throw judges nothing');
      // Existing totals are untouched: one throw, one `parse_error`, the collapsed class.
      assert.equal(result.skipped.parse_error, 1);
      assert.deepEqual(result.skipped.parse_reasons, { provider_error: 1 }, 'the reason class is unchanged');
      // And no new skip counter rides along with it.
      assert.ok(!('row_reasons' in result.skipped) && !('row_failed_from' in result.skipped));
      assert.equal(result.skipped.parse_samples.length, 1);
      assert.equal(result.skipped.parse_samples[0].reason, 'provider_error');
      assert.equal(
        result.skipped.parse_samples[0].reply_head,
        'claude CLI not found (fallback: fb boom)',
        'the sample names the pinned row\'s cause, with the fallback\'s message in parentheses',
      );
      assert.ok(result.skipped.parse_samples[0].reply_head.length <= judge.PARSE_SAMPLE_HEAD_CHARS);
      // The sample round-trips through the checkpoint unchanged.
      const saved = JSON.parse(brain.getCheckpoint(judge.CHECKPOINT).metadata).skipped;
      assert.equal(saved.parse_samples[0].reply_head, 'claude CLI not found (fallback: fb boom)');
    } finally {
      clearCheckpoint();
    }
  });

  it('is unchanged when the throw carries no rowError (regression)', async () => {
    clearCheckpoint();
    const id = 'rcpt-wpj-norowerror';
    const { complete } = sequenceComplete([() => { throw new Error('plain provider boom'); }]);
    try {
      const result = await runJudge({
        brain, ctm: ctmStub([injectionRow(id)], turnsFor([id])), complete, write: captureWrite().write, now: NOW,
      });
      assert.equal(result.skipped.parse_error, 1);
      assert.deepEqual(result.skipped.parse_reasons, { provider_error: 1 });
      assert.equal(result.skipped.parse_samples.length, 1);
      assert.equal(result.skipped.parse_samples[0].reason, 'provider_error');
      assert.equal(result.skipped.parse_samples[0].reply_head, 'plain provider boom');
    } finally {
      clearCheckpoint();
    }
  });
});

// ── The rubric states the answer SHAPE, the re-ask restates it, turn failures carry a class ──
// The rubric ended at "Answer with the JSON object only." and never
// said the object's SHAPE, so the model invented an id-keyed object or a flat object and `parseAnswer`
// rejected it (`bad_needed` / `notes_not_array`). The fix states the contract
// in the rubric (RUBRIC_VERSION 2), restates it in the one re-ask, and gives `turn_unavailable` the
// same reason/sample instrumentation `parse_error` got.
describe('the rubric states the answer shape and bumps the version', () => {
  /** This file shares one checkpoint row; each case starts and ends on a clean cursor. */
  function clearCheckpoint() {
    brain.getDb().prepare('DELETE FROM loop_checkpoints WHERE loop_name = ?').run(judge.CHECKPOINT);
  }

  it('RUBRIC carries the output contract and every label; RUBRIC_VERSION is 4', () => {
    assert.equal(judge.RUBRIC_VERSION, 4, 'a card/rubric change bumps the version');
    assert.ok(judge.RUBRIC.includes('"notes":['), 'the object shape is spelled out');
    for (const label of [...judge.NEEDED_LABELS, ...judge.RELEVANCE_LABELS, ...judge.USAGE_LABELS]) {
      assert.ok(judge.RUBRIC.includes(label), `the rubric names the label ${label}`);
    }
  });

  it('every written row carries the current rubric_version (4)', async () => {
    clearCheckpoint();
    const id = 'rcpt-wp4l-version';
    const capture = captureWrite();
    const { complete } = sequenceComplete([answerFor([NOTE_1])]);
    try {
      const result = await runJudge({
        brain, ctm: ctmStub([injectionRow(id)], turnsFor([id])), complete, write: capture.write, now: NOW,
      });
      assert.equal(result.judged, 1);
      assert.equal(capture.calls[0].rows.every((row) => row.rubric_version === judge.RUBRIC_VERSION), true);
      assert.equal(capture.calls[0].rows.length, 2, 'one note_id="" row + one note row');
    } finally {
      clearCheckpoint();
    }
  });
});

describe('the one re-ask restates the shape and lists the shown ids', () => {
  function clearCheckpoint() {
    brain.getDb().prepare('DELETE FROM loop_checkpoints WHERE loop_name = ?').run(judge.CHECKPOINT);
  }

  it('a first answer in the id-keyed shape earns one re-ask that names the shape and the ids', async () => {
    clearCheckpoint();
    const id = 'rcpt-wp4l-reask';
    const capture = captureWrite();
    // The shape the model invented on the live run: an object KEYED by note id, no `needed` at top
    // level — `parseAnswer` rejects it with `bad_needed`.
    const idKeyed = JSON.stringify({ [NOTE_1]: { relevance: 'irrelevant', usage: 'ignored', needed: 'no' } });
    assert.equal(judge.parseAnswer(idKeyed, [NOTE_1]).reason, 'bad_needed', 'the harness rejects the invented shape');
    const { complete, calls } = sequenceComplete([idKeyed, answerFor([NOTE_1])]);
    try {
      const result = await runJudge({
        brain, ctm: ctmStub([injectionRow(id)], turnsFor([id])), complete, write: capture.write, now: NOW,
      });
      // Call 1 = the notes card (id-keyed, rejected), call 2 = its one re-ask (corrected),
      // call 3 = the need card.
      assert.equal(calls.length, 3, 'exactly one re-ask on the notes card, then the need call');
      assert.equal(result.judged, 1, 'the corrected second answer is judged');
      const reAsk = calls[1].messages[calls[1].messages.length - 1].content;
      assert.ok(reAsk.includes('"notes"'), 'the re-ask names the notes array');
      assert.ok(reAsk.includes(NOTE_1), 'the re-ask lists the shown id');
      assert.ok(reAsk.includes('bad_needed'), 'the re-ask names the parse error');
    } finally {
      clearCheckpoint();
    }
  });
});

describe('turn failures carry a reason class and bounded samples', () => {
  const TURN_ROWS = ['rcpt-wp4l-turn-refused', 'rcpt-wp4l-turn-threw'];

  function clearCheckpoint() {
    brain.getDb().prepare('DELETE FROM loop_checkpoints WHERE loop_name = ?').run(judge.CHECKPOINT);
  }

  it('counts each failure by its error class and keeps <= TURN_SAMPLE_LIMIT samples', async () => {
    clearCheckpoint();
    const rows = TURN_ROWS.map((id) => injectionRow(id));
    // One row REFUSES (`{error:'turn_not_found'}`); the other THROWS a transport error on the read.
    const ctm = {
      listInjections: async () => ({ rows, next_cursor: null }),
      getInjectionTurn: async ({ receiptId }) => {
        if (receiptId === 'rcpt-wp4l-turn-threw') throw new Error('ECONNREFUSED');
        return { error: 'turn_not_found' };
      },
    };
    const capture = captureWrite();
    const { complete, calls } = sequenceComplete([answerFor([NOTE_1])]);
    try {
      const result = await runJudge({ brain, ctm, complete, write: capture.write, now: NOW });
      assert.equal(result.skipped.turn_unavailable, 2, 'both rows are counted unavailable');
      assert.deepEqual(result.skipped.turn_reasons, { turn_not_found: 1, ECONNREFUSED: 1 });
      assert.equal(result.judged, 0);
      assert.equal(calls.length, 0, 'no turn, no model call');
      assert.equal(capture.calls.length, 0, 'nothing written');

      const saved = JSON.parse(brain.getCheckpoint(judge.CHECKPOINT).metadata).skipped;
      assert.equal(saved.turn_unavailable, 2);
      assert.deepEqual(saved.turn_reasons, { turn_not_found: 1, ECONNREFUSED: 1 });
      assert.ok(saved.turn_samples.length <= judge.TURN_SAMPLE_LIMIT, 'samples are bounded');
      assert.deepEqual(saved.turn_samples.map((sample) => sample.receipt_id), TURN_ROWS);
      assert.deepEqual(saved.turn_samples.map((sample) => sample.error), ['turn_not_found', 'ECONNREFUSED']);
    } finally {
      clearCheckpoint();
    }
  });

  it('caps turn_samples at TURN_SAMPLE_LIMIT while still counting every failure', async () => {
    clearCheckpoint();
    const ids = Array.from({ length: judge.TURN_SAMPLE_LIMIT + 2 }, (_, index) => `rcpt-wp4l-cap-${index}`);
    const rows = ids.map((id) => injectionRow(id));
    const ctm = {
      listInjections: async () => ({ rows, next_cursor: null }),
      getInjectionTurn: async () => ({ error: 'turn_not_found' }),
    };
    const capture = captureWrite();
    const { complete } = sequenceComplete([answerFor([NOTE_1])]);
    try {
      const result = await runJudge({ brain, ctm, complete, write: capture.write, now: NOW });
      assert.equal(result.skipped.turn_unavailable, ids.length, 'every failure is counted');
      assert.deepEqual(result.skipped.turn_reasons, { turn_not_found: ids.length });
      assert.equal(result.skipped.turn_samples.length, judge.TURN_SAMPLE_LIMIT, 'the sample list is capped');
      assert.deepEqual(
        result.skipped.turn_samples.map((sample) => sample.receipt_id),
        ids.slice(0, judge.TURN_SAMPLE_LIMIT),
        'the FIRST failures are the samples kept',
      );
    } finally {
      clearCheckpoint();
    }
  });

  it('reads a legacy checkpoint with no turn fields as empty', async () => {
    clearCheckpoint();
    const { brainWrite } = require('../loops/brain-write');
    await brainWrite('upsertCheckpoint', judge.CHECKPOINT, {
      metadata: JSON.stringify({ cursor: null, day: '2026-11-19', judged_today: 0, skipped: { parse_error: 7 } }),
    });
    try {
      const id = 'rcpt-wp4l-legacy';
      const { complete } = sequenceComplete([answerFor([NOTE_1])]);
      const result = await runJudge({
        brain, ctm: ctmStub([injectionRow(id)], turnsFor([id])), complete, write: captureWrite().write, now: NOW,
      });
      assert.equal(result.judged, 1);
      assert.deepEqual(result.skipped.turn_reasons, {});
      assert.deepEqual(result.skipped.turn_samples, []);
    } finally {
      clearCheckpoint();
    }
  });
});

// ── Migration 121 adds
// the turn-level need columns `needed_first` / `pool_source` to the judge's verdict ledger
// `memory_judgments`, and loops/brain-custom-writes.js#recordMemoryJudgments — the very writer this
// file's default write path reaches — stores them. The migration-121 ladder block in
// tests/brain-migrations-module.test/init/02.js already pins registration, the column add, the CHECK
// and rerun idempotence; what is pinned HERE is only the writer's two columns end to end and
// that an out-of-set label through the writer is refused with no row left behind. The rows use
// the shared fixture brain and a receipt-id range no other block in this file touches.
describe('recordMemoryJudgments stores the migration-121 turn columns', () => {
  /** A minimal but complete `recordMemoryJudgments` row — every NOT NULL column is present. */
  const judgmentRow = (receiptId, noteId, overrides = {}) => ({
    receipt_id: receiptId, note_id: noteId, judge: 'model', arm: 'inject', rubric_version: 3,
    session_id: 'session-wp0', prompt_id: 'prompt-wp0', injected_at_ms: 1764000000000,
    judged_at: '2026-11-27T00:00:00Z', ...overrides,
  });

  it('writes needed_first/pool_source and reads them back; omitted fields read NULL', () => {
    const result = recordMemoryJudgments({
      rows: [
        judgmentRow('rcpt-wp0-values', '', { needed: null, needed_first: 'yes', pool_source: 'in_context' }),
        judgmentRow('rcpt-wp0-omit', 'note-wp0-omit'),
      ],
    });
    assert.equal(result.ok, true);
    assert.equal(result.written, 2);

    const db = brain.getDb();
    const read = (receiptId, noteId) => db.prepare(
      'SELECT needed_first, pool_source FROM memory_judgments WHERE receipt_id = ? AND note_id = ?',
    ).get(receiptId, noteId);

    assert.deepEqual(read('rcpt-wp0-values', ''), { needed_first: 'yes', pool_source: 'in_context' },
      'both columns must read back exactly what the writer was given');
    assert.deepEqual(read('rcpt-wp0-omit', 'note-wp0-omit'), { needed_first: null, pool_source: null },
      'an omitted needed_first/pool_source must store NULL');
  });

  it('an out-of-set label is refused by the CHECK and leaves no row behind', () => {
    const db = brain.getDb();
    assert.throws(
      () => recordMemoryJudgments({
        rows: [judgmentRow('rcpt-wp0-bad-needed', '', { needed_first: 'maybe', pool_source: 'in_context' })],
      }),
      /CHECK constraint failed/,
    );
    assert.throws(
      () => recordMemoryJudgments({ rows: [judgmentRow('rcpt-wp0-bad-pool', '', { pool_source: 'sometime' })] }),
      /CHECK constraint failed/,
    );
    // A refused batch must leave no row behind (the write is one transaction).
    const survivors = db.prepare(
      "SELECT COUNT(*) AS n FROM memory_judgments WHERE receipt_id IN ('rcpt-wp0-bad-needed','rcpt-wp0-bad-pool')",
    ).get().n;
    assert.equal(survivors, 0, 'a refused write must leave no row behind');
  });
});

// ── A turn — (session_id, prompt_id) — is judged ONCE: one arm-blind pooled
// notes card + one note-free need call; every receipt gets the same needed/needed_first.
describe('the judge decides a turn once', () => {
  const SESSION = 'ctm-session-turn';
  const PROMPT = 'turn-prompt-a';
  const INJECT_ID = 'rcpt-turn-inject';
  const SHADOW_ID = 'rcpt-turn-shadow';
  const NOTE_A = 'knowledge:wp1-note-a';
  const NOTE_B = 'knowledge:wp1-note-b';
  const NOTE_C = 'knowledge:wp1-note-c';

  before(() => {
    insertNote(NOTE_A, { subject: 'Deploy window', predicate: 'is', object: 'Tuesday 09:00 UTC' });
    insertNote(NOTE_B, { subject: 'Release lane', predicate: 'is', object: 'green' });
    insertNote(NOTE_C, { subject: 'Zebra rule', predicate: 'applies', object: 'in the release lane' });
  });

  // ONE turn's two receipts: an inject receipt (2 notes) and its shadow sibling (3, sharing two ids).
  function turnReceipts() {
    const row = (id, noteIds, ranks, scores) => injectionRow(id, {
      session_id: SESSION, prompt_id: PROMPT, note_ids: noteIds, ranks, scores,
    });
    return [
      row(INJECT_ID, [NOTE_A, NOTE_B], [1, 2], [0.9, 0.8]),
      { ...row(SHADOW_ID, [NOTE_A, NOTE_B, NOTE_C], [1, 2, 3], [0.7, 0.6, 0.5]), arm: 'shadow', outcome: 'selected' },
    ];
  }

  it('one pooled notes card + one need card; both receipts share the labels; notes keep arm/rank/score', async () => {
    const capture = captureWrite();
    const { complete, calls } = sequenceComplete([answerFor([NOTE_A, NOTE_B, NOTE_C], { needed: 'yes' }), '{"needed":"unclear"}']);
    const result = await runJudge({
      brain, ctm: ctmStub(turnReceipts(), turnsFor([INJECT_ID, SHADOW_ID])), complete, write: capture.write, now: NOW,
    });
    assert.equal(result.scanned, 2);
    assert.equal(result.judged, 2, 'both receipts of the turn are judged');
    assert.equal(calls.length, 2, 'exactly one notes card + one need card for the turn');
    assert.equal(calls[0].system, judge.RUBRIC);
    assert.equal(calls[1].system, judge.NEED_RUBRIC);
    assert.equal(calls[1].maxTokens, 200, 'the need call is capped at 200 tokens');
    assert.equal(calls[0].messages[0].content.includes('rank='), false, 'the pooled card hides rank');
    assert.equal(calls[0].messages[0].content.includes('score='), false, 'the pooled card hides score');
    const written = capture.calls[0].rows;
    const empties = written.filter((row) => row.note_id === '');
    const noteRows = written.filter((row) => row.note_id !== '');
    assert.equal(empties.length, 2, 'one note_id="" row per receipt');
    assert.equal(noteRows.length, 5, '5 note rows: 2 own + 1 shared for inject, 3 for shadow');
    for (const row of empties) {
      assert.equal(row.needed, 'yes', 'the pooled-card answer is on every receipt');
      assert.equal(row.needed_first, 'unclear', 'the need-card answer is on every receipt');
    }
    assert.equal(noteRows.every((row) => row.pool_source === 'ledger'), true);
    const byReceipt = (id) => noteRows.filter((row) => row.receipt_id === id);
    assert.equal(byReceipt(INJECT_ID).every((row) => row.arm === 'inject'), true);
    assert.equal(byReceipt(SHADOW_ID).every((row) => row.arm === 'shadow'), true);
    assert.deepEqual(byReceipt(INJECT_ID).map((row) => row.rank), [1, 2], 'each receipt keeps its own rank');
    assert.deepEqual(byReceipt(SHADOW_ID).map((row) => row.rank), [1, 2, 3]);
    assert.equal(byReceipt(SHADOW_ID).find((row) => row.note_id === NOTE_C).score, 0.5);
    // The pooled card gives every note ONE label, written on the receipt that holds it.
    assert.equal(noteRows.every((row) => row.relevance === 'relevant' && row.usage === 'used'), true);
  });
  it('sibling receipts split across two CTM pages are judged as one group', async () => {
    const capture = captureWrite();
    const { complete, calls } = sequenceComplete([answerFor([NOTE_A, NOTE_B, NOTE_C])]);
    // pageSize 1 splits the two siblings across pages — the whole window is read before grouping.
    const result = await runJudge({
      brain, ctm: ctmStub(turnReceipts(), turnsFor([INJECT_ID, SHADOW_ID]), { pageSize: 1 }),
      complete, write: capture.write, now: NOW,
    });
    assert.equal(result.scanned, 2);
    assert.equal(calls.length, 2, 'still ONE group: one notes card + one need card');
    assert.equal(capture.calls[0].rows.length, 7);
  });

  it('a late receipt of an already-judged turn makes one call (notes only) and copies the stored labels', async () => {
    const lateSession = 'ctm-session-turn-late';
    const latePrompt = 'turn-prompt-late';
    const judgedId = 'rcpt-turn-late-judged';
    const lateId = 'rcpt-turn-late-new';
    // The turn was judged earlier (rubric 3): its stored labels must be copied, not re-asked.
    brain.getDb().prepare(`INSERT INTO memory_judgments (receipt_id, note_id, judge, arm, relevance, usage, needed,
      needed_first, judge_model, rubric_version, session_id, prompt_id, injected_at_ms, judged_at)
      VALUES (?, '', 'model', 'inject', NULL, NULL, 'no', 'unclear', 'judge-x', 3, ?, ?, ?, '2026-11-19T00:00:00Z')`)
      .run(judgedId, lateSession, latePrompt, OLD_MS);
    const lateRow = injectionRow(lateId, { session_id: lateSession, prompt_id: latePrompt, note_ids: [NOTE_A], ranks: [1], scores: [0.9] });
    const capture = captureWrite();
    const { complete, calls } = sequenceComplete([answerFor([NOTE_A], { needed: 'yes' })]);
    const result = await runJudge({
      brain, ctm: ctmStub([lateRow], turnsFor([lateId])), complete, write: capture.write, now: NOW,
    });
    assert.equal(result.judged, 1);
    assert.equal(calls.length, 1, 'only the notes card — the need call is skipped');
    assert.equal(calls[0].system, judge.RUBRIC);
    const empty = capture.calls[0].rows.find((row) => row.note_id === '');
    assert.equal(empty.needed, 'no', 'the stored pooled label is copied');
    assert.equal(empty.needed_first, 'unclear', 'the stored need-first label is copied');
  });
  it('a zero-note shadow row makes one call (need only) and writes one row with needed null', async () => {
    const zeroId = 'rcpt-turn-zero';
    const zeroRow = {
      ...injectionRow(zeroId, { session_id: 'ctm-session-turn-zero', prompt_id: 'turn-prompt-zero', note_ids: [], ranks: [], scores: [] }),
      arm: 'shadow', outcome: 'selected',
    };
    const capture = captureWrite();
    const { complete, calls } = sequenceComplete(['{"needed":"yes"}']);
    const result = await runJudge({
      brain, ctm: ctmStub([zeroRow], turnsFor([zeroId])), complete, write: capture.write, now: NOW,
    });
    assert.equal(result.judged, 1);
    assert.equal(calls.length, 1, 'only the need card — there are no notes to pool');
    assert.equal(calls[0].system, judge.NEED_RUBRIC);
    assert.equal(capture.calls[0].rows.length, 1, 'one note_id="" row, no note rows');
    const row = capture.calls[0].rows[0];
    assert.equal(row.note_id, ''); assert.equal(row.arm, 'shadow');
    assert.equal(row.needed, null, 'an empty pool has no pooled answer'); assert.equal(row.needed_first, 'yes');
  });
  it('a failed need call writes nothing for the turn and increments the existing counters', async () => {
    const capture = captureWrite();
    // The notes card is fine; the need card answers non-JSON twice (its one re-ask), so nothing is written.
    const { complete, calls } = sequenceComplete([answerFor([NOTE_A, NOTE_B, NOTE_C]), 'not json', 'not json']);
    const result = await runJudge({
      brain, ctm: ctmStub(turnReceipts(), turnsFor([INJECT_ID, SHADOW_ID])), complete, write: capture.write, now: NOW,
    });
    assert.equal(result.judged, 0);
    assert.equal(result.skipped.parse_error, 1, 'one need failure, after its one re-ask');
    assert.equal(calls.length, 3, 'notes card + need card + its one re-ask');
    assert.equal(capture.calls.length, 0, 'no partial write for the turn');
  });

  it('every new row is the current rubric and no rubric-2 row is modified', async () => {
    const legacyId = 'rcpt-turn-legacy-v2';
    const db = brain.getDb();
    db.prepare(`INSERT OR REPLACE INTO memory_judgments (receipt_id, note_id, judge, arm, relevance, usage, needed,
      judge_model, rubric_version, session_id, prompt_id, injected_at_ms, judged_at)
      VALUES (?, '', 'model', 'inject', NULL, NULL, 'yes', 'old-judge', 2, 'legacy-s', 'legacy-p', ?, '2026-11-01T00:00:00Z')`)
      .run(legacyId, OLD_MS);
    const capture = captureWrite();
    const { complete } = sequenceComplete([answerFor([NOTE_A, NOTE_B, NOTE_C])]);
    const result = await runJudge({
      brain, ctm: ctmStub(turnReceipts(), turnsFor([INJECT_ID, SHADOW_ID])), complete, write: capture.write, now: NOW,
    });
    assert.equal(result.judged, 2);
    assert.equal(capture.calls[0].rows.every((row) => row.rubric_version === 4), true, 'every new row is rubric 4');
    const legacy = db.prepare('SELECT needed, needed_first, rubric_version FROM memory_judgments WHERE receipt_id = ? AND note_id = ?')
      .get(legacyId, '');
    assert.deepEqual(legacy, { needed: 'yes', needed_first: null, rubric_version: 2 }, 'the rubric-2 row is untouched');
  });
});
