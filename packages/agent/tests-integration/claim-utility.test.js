'use strict';

// The
// feedback reader — the judge ledger (`memory_judgments`) turned into each note's `confidence`, with
// learned claims withdrawn and owner claims / imported file notes proposed instead.
//
// Everything runs on an isolated brain fixture (`tests/helpers/temp-brain-db.js`), through the REAL
// store and the REAL owner write. Fixture ids are made up (`fixture-*`); nothing here reads a path, a
// name or an id specific to one install, and `process.env` is never mutated.

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const brain = require('../brain');
const { cloneDb } = require('../tests/helpers/temp-brain-db');
const { brainWrite } = require('../loops/brain-write');
const { ensureMemoryJudgmentsSchema } = require('../brain/mcp-usage-schema');
const { wilsonLower, wilsonUpper } = require('../brain/agent-memory-claims');
const { BRAIN_CALL_WHITELIST } = require('../brain/owner-call-whitelist');
const customWrites = require('../loops/brain-custom-writes');
const { setKnowledgeConfidence } = require('../brain/knowledge-confidence');
const {
  MIN_JUDGED, RETIRE_UPPER_BOUND, CONFIDENCE_CEILING, claimUtility, applyUtility,
} = require('../memory/claim-utility');
// The
// automatic-surface standing rule (the VERDICT-HISTORY gate): a note whose most recent
// current-revision verdict is not the target label `relevant` is stood down.
const {
  STANDING_RULE_VERSION, latestVerdictSuppresses, suppressedAutomaticNoteIds,
} = require('../brain/automatic-note-standing');

const QUIET_LOG = { log() {}, warn() {}, error() {} };
const SEEN = '2026-11-01T00:00:00.000Z';
const LATER = Date.parse('2026-11-10T00:00:00.000Z');
const EARLIER = Date.parse('2026-10-01T00:00:00.000Z');

let testDir = null;

// The three wilson values this file pins, computed once from the SAME module under test's contract
// (brain/agent-memory-claims.js). Recomputed here rather than hardcoded so a formula change cannot
// silently pass: `claimUtility` must report exactly these numbers.
const LOWER_8_OF_10 = wilsonLower(8, 10);
const LOWER_10_OF_10 = wilsonLower(10, 10);
const UPPER_1_OF_10 = wilsonUpper(1, 10);

function db() {
  return brain.getDb();
}

/** One knowledge row; `origin`/`type` ride the `agent_memory` overlay the claim store reads. */
function insertNote({
  id, firstSeen = SEEN, extraction = 'agent-memory', origin = null, type = null, standing = null,
  status = 'active', confidence = 0.5,
}) {
  const overlay = origin === null && type === null ? null : {
    type, origin, scope_verified: true, ...(standing ? { standing } : {}),
  };
  db().prepare(`INSERT INTO knowledge
    (id, category, subject, predicate, object, confidence, first_seen, last_confirmed, status,
     extraction_method, metadata_json)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
    .run(id, 'fixture', `subject-${id}`, 'predicate', `object-${id}`, confidence, firstSeen,
      '2026-11-15T00:00:00.000Z', status, extraction,
      overlay ? JSON.stringify({ agent_memory: overlay }) : null);
}

/** `count` judgment rows for one note: the first `relevant` of them `relevant`, the rest `irrelevant`. */
function insertJudgments(noteId, { relevant, count, judge = 'model', at = LATER, prefix = 'fixture-r' }) {
  for (let i = 0; i < count; i += 1) {
    db().prepare(`INSERT INTO memory_judgments
      (receipt_id, note_id, judge, relevance, usage, needed, arm, rubric_version, session_id, prompt_id,
       injected_at_ms, judged_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(`${prefix}-${i}`, noteId, judge, i < relevant ? 'relevant' : 'irrelevant', null, null,
        'inject', 1, 'fixture-session', 'fixture-prompt', at, new Date(at).toISOString());
  }
}

function agentMemoryOf(id) {
  const row = brain.getKnowledge(id);
  return row && row.metadata_json ? JSON.parse(row.metadata_json).agent_memory : null;
}

describe('the feedback reader', () => {
  before(() => {
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-claim-utility-'));
    cloneDb(testDir);
    ensureMemoryJudgmentsSchema(db());
  });

  after(() => {
    try { brain.closeDb(); } catch { /* expected: the fixture brain may already be closed by the runner */ }
    if (testDir) fs.rmSync(testDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    db().prepare('DELETE FROM knowledge').run();
    db().prepare('DELETE FROM memory_judgments').run();
  });

  it('decided/relevant follow the owner-over-model rule, the first_seen floor and a non-null relevance', () => {
    insertNote({ id: 'fixture-note-a' });
    insertJudgments('fixture-note-a', { relevant: 8, count: 11 });          // r0..r10: 8 relevant, 3 not
    // r9 is re-judged by the OWNER as relevant: the owner row replaces the model row for that receipt.
    db().prepare(`INSERT INTO memory_judgments
      (receipt_id, note_id, judge, relevance, arm, rubric_version, session_id, prompt_id, injected_at_ms, judged_at)
      VALUES (?,?,?,?,?,?,?,?,?,?)`)
      .run('fixture-r-9', 'fixture-note-a', 'owner', 'relevant', 'inject', 1, 'fixture-session',
        'fixture-prompt', LATER, new Date(LATER).toISOString());
    // Injected BEFORE the row's first_seen ⇒ never counts (a revision does not inherit old verdicts).
    insertJudgments('fixture-note-a', { relevant: 1, count: 1, at: EARLIER, prefix: 'fixture-old' });
    // relevance NULL ⇒ not decided at all.
    db().prepare(`INSERT INTO memory_judgments
      (receipt_id, note_id, judge, relevance, arm, rubric_version, session_id, prompt_id, injected_at_ms, judged_at)
      VALUES (?,?,?,?,?,?,?,?,?,?)`)
      .run('fixture-null', 'fixture-note-a', 'model', null, 'inject', 1, 'fixture-session',
        'fixture-prompt', LATER, new Date(LATER).toISOString());

    // A second note: 10 rows of which the owner overturns one ⇒ 10 decided, 1 relevant.
    insertNote({ id: 'fixture-note-b' });
    insertJudgments('fixture-note-b', { relevant: 0, count: 10 });
    db().prepare(`INSERT INTO memory_judgments
      (receipt_id, note_id, judge, relevance, arm, rubric_version, session_id, prompt_id, injected_at_ms, judged_at)
      VALUES (?,?,?,?,?,?,?,?,?,?)`)
      .run('fixture-r-0', 'fixture-note-b', 'owner', 'relevant', 'inject', 1, 'fixture-session',
        'fixture-prompt', LATER, new Date(LATER).toISOString());

    const utility = claimUtility(db(), { noteIds: ['fixture-note-a', 'fixture-note-b', 'fixture-absent'] });

    const a = utility.get('fixture-note-a');
    assert.equal(a.decided, 11, '11 counted rows: the earlier and the NULL-relevance rows are out');
    assert.equal(a.relevant, 9, '8 model rows + the owner row that replaced fixture-r-9');
    assert.equal(a.lower, wilsonLower(9, 11));
    assert.equal(a.upper, wilsonUpper(9, 11));

    const b = utility.get('fixture-note-b');
    assert.equal(b.decided, 10);
    assert.equal(b.relevant, 1, 'the owner verdict replaced the model verdict for that receipt');
    assert.equal(b.upper, UPPER_1_OF_10);

    assert.equal(utility.has('fixture-absent'), false, 'a note with no judgments has no utility');
  });

  it('a non-stated note with 10 decided (8 relevant) takes min(lower, 0.7); 9 decided is untouched', async () => {
    insertNote({ id: 'fixture-note-low', origin: 'measured', type: 'claim', confidence: 0.9 });
    insertJudgments('fixture-note-low', { relevant: 8, count: 10 });

    insertNote({ id: 'fixture-note-nine', origin: 'measured', type: 'claim', confidence: 0.9 });
    insertJudgments('fixture-note-nine', { relevant: 8, count: MIN_JUDGED - 1 });

    insertNote({ id: 'fixture-note-high', origin: 'probed', type: 'claim', confidence: 0.1 });
    insertJudgments('fixture-note-high', { relevant: 10, count: 10 });

    const result = await applyUtility({ brain, log: QUIET_LOG });

    assert.equal(brain.getKnowledge('fixture-note-low').confidence, LOWER_8_OF_10);
    assert.ok(LOWER_8_OF_10 < CONFIDENCE_CEILING, 'the fixture lower bound is under the ceiling');
    assert.equal(brain.getKnowledge('fixture-note-nine').confidence, 0.9, 'under MIN_JUDGED: untouched');
    assert.equal(brain.getKnowledge('fixture-note-high').confidence, CONFIDENCE_CEILING,
      'a lower bound above the ceiling is capped at exactly the ceiling');
    assert.ok(LOWER_10_OF_10 > CONFIDENCE_CEILING, 'the fixture lower bound really is above the ceiling');

    assert.deepEqual([...result.rescored].sort(), ['fixture-note-high', 'fixture-note-low']);
    assert.deepEqual(result.demoted, [], 'nothing here clears the retire bound');
    assert.deepEqual(result.proposals, []);

    // A second pass with no new judgments writes no row.
    const again = await applyUtility({ brain, log: QUIET_LOG });
    assert.equal(again.rescored.length, 2, 'the same two notes are re-scored');
    const writes = [];
    await applyUtility({ brain, write: (method, payload) => { writes.push([method, payload]); return { ok: true }; }, log: QUIET_LOG });
    assert.equal(writes.every(([method]) => method === 'knowledgeSetConfidence'), true);
    assert.equal(brain.getKnowledge('fixture-note-low').confidence, LOWER_8_OF_10, 'idempotent');
  });

  it('a stated claim and a stated writing rule are never re-scored and refuse a confidence write', async () => {
    insertNote({
      id: 'fixture-note-stated-claim', origin: 'stated', type: 'claim', confidence: 0.9,
      standing: { state: 'supported', for: 8, against: 2, since: SEEN },
    });
    insertJudgments('fixture-note-stated-claim', { relevant: 8, count: 10 });

    insertNote({ id: 'fixture-note-stated-rule', origin: 'stated', type: 'writing_rule', confidence: 0.8 });
    insertJudgments('fixture-note-stated-rule', { relevant: 8, count: 10 });

    const result = await applyUtility({ brain, log: QUIET_LOG });

    assert.equal(brain.getKnowledge('fixture-note-stated-claim').confidence, 0.9, 'never re-scored');
    assert.equal(brain.getKnowledge('fixture-note-stated-rule').confidence, 0.8, 'never re-scored');
    assert.deepEqual(result.rescored, []);

    const refused = setKnowledgeConfidence(brain, 'fixture-note-stated-claim', 0.2);
    assert.deepEqual(refused, { ok: false, reason: 'stated_rule_immutable' });
    assert.equal(brain.getKnowledge('fixture-note-stated-claim').confidence, 0.9, 'the row is unchanged');

    assert.deepEqual(setKnowledgeConfidence(brain, 'fixture-note-absent', 0.2), { ok: false, reason: 'not_found' });
    assert.deepEqual(setKnowledgeConfidence(brain, 'fixture-note-stated-rule', 1.5), { ok: false, reason: 'invalid_confidence' });
    assert.deepEqual(setKnowledgeConfidence(brain, 'fixture-note-stated-rule', Number.NaN), { ok: false, reason: 'invalid_confidence' });
  });

  it('upper < 0.5 withdraws a learned claim, stands a stated one down, and only proposes the rest', async () => {
    insertNote({
      id: 'fixture-note-induced', origin: 'induced', type: 'claim', confidence: 0.9,
      standing: { state: 'supported', for: 9, against: 1, since: SEEN },
    });
    insertJudgments('fixture-note-induced', { relevant: 1, count: 10 });

    insertNote({
      id: 'fixture-note-measured', origin: 'measured', type: 'claim', confidence: 0.9,
      standing: { state: 'supported', for: 9, against: 1, since: SEEN },
    });
    insertJudgments('fixture-note-measured', { relevant: 1, count: 10 });

    insertNote({
      id: 'fixture-note-stated', origin: 'stated', type: 'claim', confidence: 0.9,
      standing: { state: 'supported', for: 9, against: 1, since: SEEN },
    });
    insertJudgments('fixture-note-stated', { relevant: 1, count: 10 });

    insertNote({
      id: 'fixture-note-quarantined', origin: 'stated', type: 'claim', status: 'disputed', confidence: 0.9,
      standing: { state: 'quarantined', reason: 'facts', question_id: 'fixture-q', for: 2, against: 8 },
    });
    insertJudgments('fixture-note-quarantined', { relevant: 1, count: 10 });

    insertNote({ id: 'fixture-note-file', extraction: 'memory-file', confidence: 0.7 });
    insertJudgments('fixture-note-file', { relevant: 1, count: 10 });

    const result = await applyUtility({ brain, log: QUIET_LOG });

    for (const id of ['fixture-note-induced', 'fixture-note-measured']) {
      const row = brain.getKnowledge(id);
      assert.equal(row.status, 'disputed', `${id} is withdrawn`);
      const am = agentMemoryOf(id);
      assert.equal(am.standing.state, 'unhelpful');
      assert.equal(am.standing.for, 9, 'the rest of the standing is kept');
      assert.equal(row.confidence, Math.min(wilsonLower(1, 10), CONFIDENCE_CEILING),
        'a learned claim still takes its judged confidence');
    }
    assert.ok(UPPER_1_OF_10 < RETIRE_UPPER_BOUND, 'the fixture really clears the retire bound');

    const stated = brain.getKnowledge('fixture-note-stated');
    assert.equal(stated.status, 'active', 'a stated claim stays active');
    assert.equal(agentMemoryOf('fixture-note-stated').standing.state, 'unhelpful');
    assert.equal(stated.confidence, 0.9, 'a stated row is never re-scored');

    const quarantined = brain.getKnowledge('fixture-note-quarantined');
    assert.equal(quarantined.status, 'disputed', 'the quarantine is left exactly as it is');
    assert.equal(quarantined.confidence, 0.9, 'a stated row is never re-scored');
    assert.deepEqual(agentMemoryOf('fixture-note-quarantined').standing,
      { state: 'quarantined', reason: 'facts', question_id: 'fixture-q', for: 2, against: 8 });

    assert.equal(brain.getKnowledge('fixture-note-file').confidence, Math.min(wilsonLower(1, 10), CONFIDENCE_CEILING),
      'an imported file note only takes the confidence');
    assert.equal(brain.getKnowledge('fixture-note-file').status, 'active', 'and is never retired by the loop');
    assert.deepEqual(result.proposals, [{ id: 'fixture-note-file', decided: 10, relevant: 1 }]);

    assert.deepEqual([...result.demoted].sort(),
      ['fixture-note-induced', 'fixture-note-measured', 'fixture-note-stated']);
    assert.deepEqual([...result.rescored].sort(),
      ['fixture-note-file', 'fixture-note-induced', 'fixture-note-measured'],
      'every non-stated note is re-scored, withdrawn or not');
  });

  it('knowledgeSetConfidence is whitelisted, exported by the custom-writes map, and reachable through brainWrite', async () => {
    assert.equal(BRAIN_CALL_WHITELIST.has('knowledgeSetConfidence'), true, 'the owner-call whitelist names it');
    assert.equal(typeof customWrites.knowledgeSetConfidence, 'function', 'the custom-writes map has the entry');

    insertNote({ id: 'fixture-note-write', origin: 'probed', type: 'claim', confidence: 0.5 });
    const written = await brainWrite('knowledgeSetConfidence', { id: 'fixture-note-write', confidence: 0.25 });
    assert.deepEqual(written, { ok: true, id: 'fixture-note-write', confidence: 0.25, changed: true });
    assert.equal(brain.getKnowledge('fixture-note-write').confidence, 0.25);
  });

  // The automatic-surface standing reader under the VERDICT-HISTORY gate: a note is stood down
  // when the MOST RECENT verdict on its current revision is anything other than the target label
  // `relevant`. The truth table below spells the gate out; the rows [partial], [partial, irrelevant],
  // [relevant, partial] and [stale_or_wrong] are the ones that FAIL on the old v1 tally
  // (irrelevant >= 1 ∧ no relevant/partial), which is why they carry a "(v1 admitted it)" note.
  describe('the automatic-surface standing reader', () => {
    const IRRELEVANT = 'irrelevant';
    const RELEVANT = 'relevant';
    const PARTIAL = 'partial';
    const STALE = 'stale_or_wrong';
    // The chunk probe needs MORE ids than one statement binds (the reader chunks its IN list), so the
    // wrapped id is only reachable through a second chunk.
    const ID_CHUNK_PROBE = 205;
    const MISSING_TABLE_IDS = ['fixture-no-ledger'];
    // Three increasing verdict times. Every verdict(...) call below names its own `at` explicitly, so
    // the "most recent" rule never depends on the order the rows happen to be inserted.
    const T1 = LATER;
    const T2 = LATER + 1000;
    const T3 = LATER + 2000;

    /** ONE verdict row with the ledger's own closed label set. `at` is REQUIRED, so order is explicit. */
    function verdict(noteId, receipt, relevance, at, { judge = 'model', arm = 'inject' } = {}) {
      db().prepare(`INSERT INTO memory_judgments
        (receipt_id, note_id, judge, relevance, arm, rubric_version, session_id, prompt_id, injected_at_ms, judged_at)
        VALUES (?,?,?,?,?,?,?,?,?,?)`)
        .run(receipt, noteId, judge, relevance, arm, 1, 'fixture-session', 'fixture-prompt', at,
          new Date(at).toISOString());
    }

    function stoodDown(noteIds) {
      return suppressedAutomaticNoteIds(db(), { noteIds });
    }

    /** Insert many pre-built verdict rows in one transaction (the meta-test below). */
    function insertVerdictRows(rows) {
      const stmt = db().prepare(`INSERT INTO memory_judgments
        (receipt_id, note_id, judge, relevance, arm, rubric_version, session_id, prompt_id, injected_at_ms, judged_at)
        VALUES (?,?,?,?,?,?,?,?,?,?)`);
      db().transaction((list) => {
        for (const row of list) {
          stmt.run(row.receiptId, row.noteId, row.judge, row.relevance, 'inject', 1, 'fixture-session',
            'fixture-prompt', row.at, new Date(row.at).toISOString());
        }
      })(rows);
    }

    /** A tiny seeded PRNG so the meta-test's 10,000 rows are identical on every run. */
    function mulberry32(seed) {
      let a = seed >>> 0;
      return () => {
        a = (a + 0x6D2B79F5) >>> 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
      };
    }

    it('One partial verdict stands a note down (the v1 tally admitted it)', () => {
      insertNote({ id: 'fixture-d2-partial' });
      assert.equal(stoodDown(['fixture-d2-partial']).has('fixture-d2-partial'), false,
        'no verdict at all is admitted, under both rules');
      verdict('fixture-d2-partial', 'a-1', PARTIAL, T1);
      assert.equal(STANDING_RULE_VERSION, 4, 'v4: a shadow verdict lifts a stand-down but never imposes one');
      assert.equal(stoodDown(['fixture-d2-partial']).has('fixture-d2-partial'), true,
        'the only current-revision verdict is partial: not the target label');
      // v1 (irrelevant>=1 ∧ useful==0) counted partial as USEFUL, so this note had useful=1 and was
      // ADMITTED — this assertion is the one that fails on the old rule.
    });

    it('A later irrelevant stands it down (the partial no longer exempts it)', () => {
      insertNote({ id: 'fixture-d2-partial-irrelevant' });
      verdict('fixture-d2-partial-irrelevant', 'b-1', PARTIAL, T1);
      verdict('fixture-d2-partial-irrelevant', 'b-2', IRRELEVANT, T2);
      assert.equal(stoodDown(['fixture-d2-partial-irrelevant']).has('fixture-d2-partial-irrelevant'), true,
        'the LATEST verdict is irrelevant');
      // v1 saw irrelevant=1 AND useful=1 (partial), so the `useful === 0` clause exempted it — the
      // old rule ADMITTED this note.
    });

    it('rows [irrelevant, relevant] and [relevant, partial]', () => {
      // [irrelevant, relevant] → a later relevant verdict RE-ADMITS.
      insertNote({ id: 'fixture-d2-irrelevant-relevant' });
      verdict('fixture-d2-irrelevant-relevant', 'c-1', IRRELEVANT, T1);
      verdict('fixture-d2-irrelevant-relevant', 'c-2', RELEVANT, T2);
      assert.equal(stoodDown(['fixture-d2-irrelevant-relevant']).has('fixture-d2-irrelevant-relevant'), false,
        'the latest verdict is the target label');

      // [relevant, partial] → the latest verdict is partial, so SUPPRESSED (v1 admitted it: no irrelevant).
      insertNote({ id: 'fixture-d2-relevant-partial' });
      verdict('fixture-d2-relevant-partial', 'd-1', RELEVANT, T1);
      verdict('fixture-d2-relevant-partial', 'd-2', PARTIAL, T2);
      assert.equal(stoodDown(['fixture-d2-relevant-partial']).has('fixture-d2-relevant-partial'), true,
        'the latest verdict is partial; v1 had no irrelevant verdict and admitted it');
    });

    it('row [stale_or_wrong]; the unknown-label rule lives in the pure unit test', () => {
      // Row [stale_or_wrong]: the ONLY verdict is stale_or_wrong ⇒ SUPPRESSED. v1 counted
      // stale_or_wrong neither way, so it had irrelevant=0 and ADMITTED the note — this row fails on base.
      insertNote({ id: 'fixture-d2-stale' });
      verdict('fixture-d2-stale', 'e-1', STALE, T1);
      assert.equal(stoodDown(['fixture-d2-stale']).has('fixture-d2-stale'), true,
        'stale_or_wrong is not the target label');

      // …and a later stale_or_wrong overrides an earlier relevant verdict (v1 kept the useful=1 and
      // admitted it).
      insertNote({ id: 'fixture-d2-relevant-stale' });
      verdict('fixture-d2-relevant-stale', 'e-2', RELEVANT, T1);
      verdict('fixture-d2-relevant-stale', 'e-3', STALE, T2);
      assert.equal(stoodDown(['fixture-d2-relevant-stale']).has('fixture-d2-relevant-stale'), true,
        'the latest verdict is stale_or_wrong');

      // The [unknown label] row cannot be inserted here: the ledger's own
      // `CHECK (relevance IN (...RELEVANCE_LABELS))` (brain/mcp-usage-schema.js:103) forbids a label
      // outside the closed vocabulary, so the read path never sees one. The rule — an unknown label is
      // ignored, `counts neither way` — is pinned directly on latestVerdictSuppresses in the unit test
      // below, which is the only layer where such a label can reach it.

      // v4 restores this row to ADMITTED: a shadow verdict may LIFT a stand-down but never
      // IMPOSE one (v3 read the shadow arm as decisive and stood the note down). See the v4 describe
      // below for the full shadow table.
      insertNote({ id: 'fixture-d2-shadow' });
      verdict('fixture-d2-shadow', 'g-1', IRRELEVANT, T1, { arm: 'shadow' });
      verdict('fixture-d2-shadow', 'g-2', IRRELEVANT, T2, { arm: 'shadow' });
      assert.equal(stoodDown(['fixture-d2-shadow']).has('fixture-d2-shadow'), false,
        'a shadow non-relevant can never stand the note down');

      insertNote({ id: 'fixture-d2-null' });
      verdict('fixture-d2-null', 'h-1', null, T1);
      assert.equal(stoodDown(['fixture-d2-null']).has('fixture-d2-null'), false,
        'a NULL relevance is no verdict at all');
    });

    it('no verdict, a pre-floor verdict, a missing knowledge row, a missing ledger, a null db, an absent id — all admit', () => {
      // No verdict at all.
      insertNote({ id: 'fixture-d2-noverdict' });
      assert.equal(stoodDown(['fixture-d2-noverdict']).has('fixture-d2-noverdict'), false);

      // Only verdicts BEFORE the row's first_seen: they belong to the row it replaced ⇒ ADMITTED.
      insertNote({ id: 'fixture-d2-prefloor' });
      verdict('fixture-d2-prefloor', 'i-1', IRRELEVANT, EARLIER);
      verdict('fixture-d2-prefloor', 'i-2', PARTIAL, EARLIER);
      assert.equal(stoodDown(['fixture-d2-prefloor']).has('fixture-d2-prefloor'), false,
        'nothing on the current revision counts');
      // The same note at the row's own revision time IS now stood down.
      verdict('fixture-d2-prefloor', 'i-3', IRRELEVANT, T1);
      assert.equal(stoodDown(['fixture-d2-prefloor']).has('fixture-d2-prefloor'), true);

      // A verdict with no knowledge row: nothing dates the revision ⇒ fail open.
      verdict('fixture-d2-orphan', 'j-1', IRRELEVANT, T1);
      verdict('fixture-d2-orphan', 'j-2', IRRELEVANT, T2);
      assert.equal(stoodDown(['fixture-d2-orphan']).has('fixture-d2-orphan'), false,
        'with no knowledge row there is no revision to date');
      assert.equal(stoodDown(['fixture-d2-absent']).size, 0, 'an id with no verdicts is not suppressed');

      // A fresh install has no `memory_judgments` table at all: the reader answers the empty set rather
      // than throwing, so recall is untouched. `null` db behaves the same.
      const bare = new Database(':memory:');
      try {
        bare.exec('CREATE TABLE knowledge (id TEXT, status TEXT, extraction_method TEXT, first_seen TEXT, metadata_json TEXT)');
        assert.equal(suppressedAutomaticNoteIds(bare, { noteIds: MISSING_TABLE_IDS }).size, 0);
        assert.equal(suppressedAutomaticNoteIds(null, { noteIds: MISSING_TABLE_IDS }).size, 0);
      } finally {
        bare.close();
      }
    });

    it('an owner verdict REPLACES the model verdict for the same receipt, and a time tie breaks by receipt_id', () => {
      // Owner RELEVANT over model IRRELEVANT: the owner row replaces it ⇒ ADMITTED.
      insertNote({ id: 'fixture-d2-owner' });
      verdict('fixture-d2-owner', 'o-1', IRRELEVANT, T1);
      assert.equal(stoodDown(['fixture-d2-owner']).has('fixture-d2-owner'), true,
        'the model irrelevant stands the note down');
      verdict('fixture-d2-owner', 'o-1', RELEVANT, T1, { judge: 'owner' });
      assert.equal(stoodDown(['fixture-d2-owner']).has('fixture-d2-owner'), false,
        'the owner row replaced the model row for that receipt');

      // Owner IRRELEVANT over a model RELEVANT ⇒ SUPPRESSED.
      insertNote({ id: 'fixture-d2-owner-b' });
      verdict('fixture-d2-owner-b', 's-1', RELEVANT, T1);
      assert.equal(stoodDown(['fixture-d2-owner-b']).has('fixture-d2-owner-b'), false,
        'the model relevant admits the note');
      verdict('fixture-d2-owner-b', 's-1', IRRELEVANT, T1, { judge: 'owner' });
      assert.equal(stoodDown(['fixture-d2-owner-b']).has('fixture-d2-owner-b'), true,
        'the owner row replaced the model relevant');

      // A tie on injected_at_ms is resolved by receipt_id ASCENDING, last wins.
      insertNote({ id: 'fixture-d2-tie-admit' });
      verdict('fixture-d2-tie-admit', 'j-1', IRRELEVANT, T1);
      verdict('fixture-d2-tie-admit', 'j-2', RELEVANT, T1);
      assert.equal(stoodDown(['fixture-d2-tie-admit']).has('fixture-d2-tie-admit'), false,
        "'j-2' > 'j-1', so the relevant row is the latest");

      insertNote({ id: 'fixture-d2-tie-suppress' });
      verdict('fixture-d2-tie-suppress', 'k-1', RELEVANT, T1);
      verdict('fixture-d2-tie-suppress', 'k-2', IRRELEVANT, T1);
      assert.equal(stoodDown(['fixture-d2-tie-suppress']).has('fixture-d2-tie-suppress'), true,
        "'k-2' > 'k-1', so the irrelevant row is the latest");
    });

    it('latestVerdictSuppresses is pure: empty, unknown labels, time order and the tie-break', () => {
      assert.equal(latestVerdictSuppresses([]), false, 'no entries admits');
      assert.equal(latestVerdictSuppresses(undefined), false, 'a non-array admits');
      assert.equal(latestVerdictSuppresses([null]), false, 'a null entry is skipped');
      assert.equal(latestVerdictSuppresses([{ relevance: 'nonsense', injectedAt: T1, receiptId: 'x' }]), false,
        'a label outside the vocabulary is not a verdict');
      assert.equal(latestVerdictSuppresses([
        { relevance: IRRELEVANT, injectedAt: T1, receiptId: 'x' },
        { relevance: 'nonsense', injectedAt: T2, receiptId: 'y' },
      ]), true, 'an unknown label does not mask the known one — the irrelevant verdict still decides');

      assert.equal(latestVerdictSuppresses([
        { relevance: PARTIAL, injectedAt: T2, receiptId: 'x' },
        { relevance: RELEVANT, injectedAt: T3, receiptId: 'y' },
        { relevance: IRRELEVANT, injectedAt: T1, receiptId: 'z' },
      ]), false, 'the largest injectedAt is the relevant verdict');

      assert.equal(latestVerdictSuppresses([
        { relevance: RELEVANT, injectedAt: T1, receiptId: 'a' },
        { relevance: IRRELEVANT, injectedAt: T1, receiptId: 'b' },
      ]), true, "equal times: 'b' > 'a', so the irrelevant row is latest");
      assert.equal(latestVerdictSuppresses([
        { relevance: IRRELEVANT, injectedAt: T1, receiptId: 'a' },
        { relevance: RELEVANT, injectedAt: T1, receiptId: 'b' },
      ]), false, "equal times: 'b' > 'a', so the relevant row is latest");
    });

    it('meta: 10,000 rows over 200 ids match a reference grouping, in either insert order', () => {
      const NOTE_N = 200;
      const ROW_N = 10000;
      const LABELS = [RELEVANT, PARTIAL, IRRELEVANT, STALE];
      const rnd = mulberry32(20261128);
      const noteIds = [];
      for (let i = 0; i < NOTE_N; i += 1) noteIds.push(`fixture-meta-${i}`);

      // Rows drawn from a seeded PRNG over small id pools, so many (receipt, note) pairs recur — often
      // with BOTH judges on the same pair. The ledger's PK is (receipt_id, note_id, judge), so the
      // generator keeps those triples unique (a duplicate triple is simply redrawn).
      const seen = new Set();
      const rows = [];
      while (rows.length < ROW_N) {
        const row = {
          noteId: noteIds[Math.floor(rnd() * NOTE_N)],
          receiptId: `fixture-mr-${Math.floor(rnd() * 1200)}`,
          judge: rnd() < 0.35 ? 'owner' : 'model',
          relevance: LABELS[Math.floor(rnd() * LABELS.length)],
          at: T1 + Math.floor(rnd() * 5) * 1000,
        };
        const key = `${row.receiptId}\n${row.noteId}\n${row.judge}`;
        if (seen.has(key)) continue;
        seen.add(key);
        rows.push(row);
      }

      // The reference: the SAME rules (owner beats model per (receipt, note), then latest verdict),
      // computed in memory with no SQL and no chunking — so this validates the read path end to end.
      const referenceSuppressed = (list) => {
        const picked = new Map();
        for (const row of list) {
          const key = `${row.receiptId}\n${row.noteId}`;
          const prior = picked.get(key);
          if (prior && prior.judge === 'owner' && row.judge !== 'owner') continue;
          picked.set(key, {
            noteId: row.noteId, relevance: row.relevance, injectedAt: row.at, receiptId: row.receiptId,
            judge: row.judge,
          });
        }
        const byNote = new Map();
        for (const entry of picked.values()) {
          const group = byNote.get(entry.noteId);
          if (group) group.push(entry);
          else byNote.set(entry.noteId, [entry]);
        }
        const out = new Set();
        for (const [noteId, entries] of byNote) if (latestVerdictSuppresses(entries)) out.add(noteId);
        return out;
      };

      const expected = referenceSuppressed(rows);
      assert.ok(expected.size > 0 && expected.size < NOTE_N,
        `the fixture must exercise both outcomes (suppressed ${expected.size} of ${NOTE_N})`);

      // A seeded Fisher–Yates shuffle, so the insert order is random but reproducible.
      const shuffle = (list) => {
        const out = [...list];
        for (let i = out.length - 1; i > 0; i -= 1) {
          const j = Math.floor(rnd() * (i + 1));
          const tmp = out[i]; out[i] = out[j]; out[j] = tmp;
        }
        return out;
      };

      for (const id of noteIds) insertNote({ id });
      insertVerdictRows(shuffle(rows));
      assert.deepEqual([...stoodDown(noteIds)].sort(), [...expected].sort(),
        'the reader agrees with the in-memory reference grouping');

      db().prepare('DELETE FROM memory_judgments').run();
      insertVerdictRows([...rows].reverse());
      assert.deepEqual([...stoodDown(noteIds)].sort(), [...expected].sort(),
        'the suppressed set is identical when the same rows are inserted in reverse order');
    });

    it('binds the caller\'s ids in chunks, and never reports an id it was not given', () => {
      insertNote({ id: 'fixture-standing-chunked' });
      verdict('fixture-standing-chunked', 'c-1', IRRELEVANT, T1);
      verdict('fixture-standing-chunked', 'c-2', IRRELEVANT, T2);
      // The suppressed id is bound LAST, past the first chunk's width, so only a second statement
      // reaches it.
      const ids = [];
      for (let i = 0; i < ID_CHUNK_PROBE - 1; i += 1) ids.push(`fixture-absent-${i}`);
      ids.push('fixture-standing-chunked');
      assert.ok(ids.length > 200, 'the probe really crosses a chunk boundary');
      assert.deepEqual([...stoodDown(ids)], ['fixture-standing-chunked']);
      // An id that IS stood down but was not passed is not reported: the rule is scoped to the window.
      assert.equal(stoodDown(['fixture-absent-0']).has('fixture-standing-chunked'), false);
    });
  });

  // ── v4 (delivery-collapse) — a shadow verdict LIFTS a stand-down but never IMPOSES one ─────
  // The shadow arm is graded by the SAME judge path — the same `buildVerdict`
  // (memory/memory-judge.js:1193) over the same note text (`noteTextForJudge`, :312,338), under the
  // same `judge:'model'`, `judge_model` and `RUBRIC_VERSION` (:67, :1250-1253), recording the same
  // ordering key `injected_at_ms = row.at_ms` (:1256) — so a shadow `relevant` IS evidence the note is
  // useful and MAY bring a stood-down note back (why v3 read both arms). But the shadow arm is graded
  // on the notes the verifier WITHHELD, against the prompt they were withheld on: relevance is
  // prompt-conditional, so a shadow non-`relevant` is not evidence about the note's standing and must
  // not stand it down globally. v4 therefore reads the inject-arm verdicts PLUS only the shadow-arm
  // verdicts whose label is `relevant`; the latest of those decides. A shadow receipt id is DISTINCT
  // (`<receipt>#shadow`, `SHADOW_RECEIPT_SUFFIX`), so owner-over-model precedence per
  // (receipt_id, note_id) is untouched.
  describe('v4: the standing rule reads inject verdicts + shadow `relevant` only', () => {
    const IRRELEVANT = 'irrelevant';
    const RELEVANT = 'relevant';
    const PARTIAL = 'partial';
    const STALE = 'stale_or_wrong';
    const T1 = LATER;
    const T2 = LATER + 1000;

    /** ONE verdict row; `arm` defaults to the delivered arm, `judge` to the model. `at` is REQUIRED. */
    function verdict(noteId, receipt, relevance, at, { judge = 'model', arm = 'inject' } = {}) {
      db().prepare(`INSERT INTO memory_judgments
        (receipt_id, note_id, judge, relevance, arm, rubric_version, session_id, prompt_id, injected_at_ms, judged_at)
        VALUES (?,?,?,?,?,?,?,?,?,?)`)
        .run(receipt, noteId, judge, relevance, arm, 1, 'fixture-session', 'fixture-prompt', at,
          new Date(at).toISOString());
    }

    function stoodDown(noteIds) {
      return suppressedAutomaticNoteIds(db(), { noteIds });
    }

    it('the comeback: a later shadow `relevant` admits a note the delivered row left non-relevant', () => {
      // Pins the inject `irrelevant` → shadow `relevant` comeback; the `partial` variant behaves
      // identically under v4 (an inject non-relevant survives until a later shadow `relevant` lifts it),
      // so both are pinned here.
      for (const [id, label] of [
        ['fixture-8e', PARTIAL],
        ['fixture-8e-irrelevant', IRRELEVANT],
      ]) {
        insertNote({ id });
        verdict(id, `${id}-inject-1`, label, T1, { arm: 'inject' });
        verdict(id, `${id}-inject-1#shadow`, RELEVANT, T2, { arm: 'shadow' });
        assert.equal(stoodDown([id]).has(id), false,
          `the LATEST surviving verdict — the shadow relevant over an inject ${label} — is the target label`);
      }
    });

    it('a note whose ONLY verdict is a shadow non-relevant is admitted (v3 stood it down)', () => {
      for (const [id, label] of [
        ['fixture-8-r1-irrelevant', IRRELEVANT],
        ['fixture-8-r1-partial', PARTIAL],
        ['fixture-8-r1-stale', STALE],
      ]) {
        insertNote({ id });
        verdict(id, `${id}-s1`, label, T1, { arm: 'shadow' });
        verdict(id, `${id}-s2`, label, T2, { arm: 'shadow' });
        assert.equal(stoodDown([id]).has(id), false, `a shadow ${label} can never impose a stand-down`);
      }
    });

    it('the latest inject non-relevant still suppresses (precision guard kept)', () => {
      insertNote({ id: 'fixture-8-r2-irrelevant' });
      verdict('fixture-8-r2-irrelevant', 'r2-1', IRRELEVANT, T1, { arm: 'inject' });
      assert.equal(stoodDown(['fixture-8-r2-irrelevant']).has('fixture-8-r2-irrelevant'), true);

      insertNote({ id: 'fixture-8-r2-partial' });
      verdict('fixture-8-r2-partial', 'r2-2a', RELEVANT, T1, { arm: 'inject' });
      verdict('fixture-8-r2-partial', 'r2-2b', PARTIAL, T2, { arm: 'inject' });
      assert.equal(stoodDown(['fixture-8-r2-partial']).has('fixture-8-r2-partial'), true,
        'a later inject partial is not the target label');
    });

    it('inject `relevant` followed by a later shadow `irrelevant` stays admitted', () => {
      insertNote({ id: 'fixture-8-r4' });
      verdict('fixture-8-r4', 'r4-1', RELEVANT, T1, { arm: 'inject' });
      verdict('fixture-8-r4', 'r4-1#shadow', IRRELEVANT, T2, { arm: 'shadow' });
      assert.equal(stoodDown(['fixture-8-r4']).has('fixture-8-r4'), false,
        'the shadow irrelevant is dropped, so the inject relevant is latest');
    });

    it('ordering — an OLDER shadow `relevant` does not rescue a NEWER inject `irrelevant`', () => {
      insertNote({ id: 'fixture-8-r5' });
      verdict('fixture-8-r5', 'r5-shadow', RELEVANT, T1, { arm: 'shadow' });
      verdict('fixture-8-r5', 'r5-inject', IRRELEVANT, T2, { arm: 'inject' });
      assert.equal(stoodDown(['fixture-8-r5']).has('fixture-8-r5'), true,
        'the latest surviving verdict is the inject irrelevant');
    });

    it('a shadow-only note is NOT decided by its shadow non-relevant verdict', () => {
      insertNote({ id: 'fixture-8-shadow-only' });
      verdict('fixture-8-shadow-only', 'g-shadow-1', RELEVANT, T1, { arm: 'shadow' });
      verdict('fixture-8-shadow-only', 'g-shadow-2', IRRELEVANT, T2, { arm: 'shadow' });
      assert.equal(stoodDown(['fixture-8-shadow-only']).has('fixture-8-shadow-only'), false,
        'the later shadow irrelevant is dropped, so only the shadow relevant survives');
    });

    it('the revision floor does not arm-split: a shadow non-relevant never stands a note down', () => {
      insertNote({ id: 'fixture-8-floor' });
      // before the row's own first_seen ⇒ belongs to the row it replaced.
      verdict('fixture-8-floor', 'h-shadow-old', IRRELEVANT, EARLIER, { arm: 'shadow' });
      assert.equal(stoodDown(['fixture-8-floor']).has('fixture-8-floor'), false,
        'a pre-floor shadow verdict is not on the current revision — and admits anyway');
      // The SAME note at the row's own revision time is still admitted under v4.
      verdict('fixture-8-floor', 'h-shadow-new', IRRELEVANT, T1, { arm: 'shadow' });
      assert.equal(stoodDown(['fixture-8-floor']).has('fixture-8-floor'), false,
        'a post-floor shadow non-relevant still cannot stand the note down');
    });

    it('an owner verdict on the inject receipt replaces the model verdict for THAT receipt only', () => {
      insertNote({ id: 'fixture-8-owner' });
      verdict('fixture-8-owner', 'o-inject-1', IRRELEVANT, T1, { arm: 'inject' });
      assert.equal(stoodDown(['fixture-8-owner']).has('fixture-8-owner'), true,
        'the model irrelevant on the delivered row stands the note down');

      // The owner corrects the DELIVERED row on its own receipt; the shadow receipt is a DISTINCT pair.
      verdict('fixture-8-owner', 'o-inject-1', RELEVANT, T1, { judge: 'owner', arm: 'inject' });
      assert.equal(stoodDown(['fixture-8-owner']).has('fixture-8-owner'), false,
        'owner-over-model on the inject receipt admits the note');

      // A later shadow partial on `<receipt>#shadow` is a distinct pair, but under v4 only a shadow
      // `relevant` may decide — so the note stays admitted.
      verdict('fixture-8-owner', 'o-inject-1#shadow', PARTIAL, T2, { arm: 'shadow' });
      assert.equal(stoodDown(['fixture-8-owner']).has('fixture-8-owner'), false,
        'the shadow partial is a distinct pair but cannot impose a stand-down');
    });

    it('latestVerdictSuppresses is pure: an arm-less entry is read as the delivered arm', () => {
      assert.equal(latestVerdictSuppresses([]), false, 'no entries admits');
      assert.equal(latestVerdictSuppresses(undefined), false, 'a non-array admits');
      assert.equal(latestVerdictSuppresses([null]), false, 'a null entry is skipped');
      assert.equal(latestVerdictSuppresses([{ relevance: 'nonsense', injectedAt: T1, receiptId: 'x' }]), false,
        'a label outside the vocabulary is not a verdict');
      assert.equal(latestVerdictSuppresses([{ relevance: IRRELEVANT, injectedAt: T1, receiptId: 'x' }]), true,
        'an entry with no arm counts as a delivered verdict');
      assert.equal(latestVerdictSuppresses([
        { relevance: IRRELEVANT, injectedAt: T1, receiptId: 'x', arm: 'shadow' },
      ]), false, 'a shadow non-relevant is dropped');
      assert.equal(latestVerdictSuppresses([
        { relevance: IRRELEVANT, injectedAt: T1, receiptId: 'x', arm: 'shadow' },
        { relevance: RELEVANT, injectedAt: T2, receiptId: 'y', arm: 'shadow' },
      ]), false, 'a later shadow relevant admits');
      assert.equal(latestVerdictSuppresses([
        { relevance: RELEVANT, injectedAt: T1, receiptId: 'x', arm: 'inject' },
        { relevance: IRRELEVANT, injectedAt: T2, receiptId: 'y', arm: 'shadow' },
      ]), false, 'the shadow irrelevant is dropped, so the inject relevant is latest');
    });

    it('missing table, null db and a thrown read all admit (fail open)', () => {
      // A fresh install has no `memory_judgments` table; `null` db behaves the same.
      const bare = new Database(':memory:');
      try {
        bare.exec('CREATE TABLE knowledge (id TEXT, status TEXT, extraction_method TEXT, first_seen TEXT, metadata_json TEXT)');
        assert.equal(suppressedAutomaticNoteIds(bare, { noteIds: ['fixture-8-bare'] }).size, 0);
        assert.equal(suppressedAutomaticNoteIds(null, { noteIds: ['fixture-8-bare'] }).size, 0);
      } finally {
        bare.close();
      }
      // A ledger that is present (`sqlite_master` proves the table) but throws on read: the reader
      // swallows the fault and answers the empty set rather than breaking recall.
      const throwing = {
        prepare(sql) {
          if (String(sql).includes('sqlite_master')) return { get: () => ({ name: 'memory_judgments' }) };
          return {
            all() { throw new Error('fixture: ledger unreadable'); },
            get() { throw new Error('fixture: ledger unreadable'); },
          };
        },
      };
      assert.equal(suppressedAutomaticNoteIds(throwing, { noteIds: ['fixture-8-bare'] }).size, 0,
        'a thrown read is fail-open');
    });

    it('STANDING_RULE_VERSION is 4 — a shadow verdict lifts but never imposes', () => {
      assert.equal(STANDING_RULE_VERSION, 4, 'v4 is the shadow-lift rule');
    });
  });
});
