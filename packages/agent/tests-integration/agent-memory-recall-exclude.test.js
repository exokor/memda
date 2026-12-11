'use strict';

// (no-repeat delivery): `memda_memory_recall` accepts the caller's `exclude_ids` and never
// returns a note the caller has already been handed since its last compaction.
//
// Why it matters: CTM's broker asks for the same session's notes on EVERY prompt, and most
// deliveries were repeats of a note already sent in that session. The broker now names those
// ids; this side must honour them in EVERY leg — the scored query leg, the standing-guidance fallback
// — and, crucially, an excluded note must NOT spend the caller's result budget: the next eligible
// candidate takes its place.
//
// Everything runs through the REAL surfaces — lib/agent-memory-tools' executeRecall, the real recall
// store, the real briefing renderer — over the sanctioned isolated-brain fixture
// (tests/helpers/temp-brain-db.js cloneDb); never the live data dir, no port, no sleep. Only the
// outbound CTM scope read and the read-through client are injected (and the read-through is ABSENT,
// so each case is decided by this box's own store).

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const brain = require('../brain');
const { cloneDb } = require('../tests/helpers/temp-brain-db');
const agentMemoryTools = require('../lib/agent-memory-tools');
const agentMemoryRecall = require('../brain/agent-memory-recall');
const agentMemoryBriefing = require('../context/agent-memory-briefing');
const runningFacts = require('../brain/running-facts');
const { brainWrite } = require('../loops/brain-write');
const { hashSourceContent } = require('../brain/agent-memory-evidence');
// The judge ledger the standing rule reads. The fixture brain already carries it; the fail-open
// case drops it deliberately and this restores exactly what the migration ladder installed.
const { ensureMemoryJudgmentsSchema } = require('../brain/mcp-usage-schema');

const SESSION = 'ctm-fixture-session-exclude-a';
const REPO = '/repo/fixture/exclude';

// The ONE query both fact notes answer. `object` (the FTS-indexed column) is the note `summary`, so a
// HIGHER term frequency in ALPHA's summary ranks it above BETA — two DIFFERENT fusion scores in one
// result set, alpha first.
const SHARED_QUERY = 'orchard lantern';
const ALPHA_BODY = 'The owner records that orchard lantern orchard lantern orchard lantern orchard '
  + 'lantern routine for the green lane, kept as the release policy.';
const ALPHA_SUMMARY = ALPHA_BODY.slice(0, 120);
const BETA_BODY = 'The owner records a single orchard lantern mention for the beta lane.';
const BETA_SUMMARY = BETA_BODY.slice(0, 45);
// A preference note the shared query does NOT match, so the standing-guidance fallback can serve it.
const PREF_BODY = 'Prefer the quiet kitchen shelf over the noisy one for every morning routine.';
const PREF_SUMMARY = PREF_BODY.slice(0, 40);
// A prompt whose every token is policy noise: no lexical leg is built, so the recall falls back to
// standing guidance — the leg an exclusion must reach too.
const STOPWORD_QUERY = 'the a of and please continue';

let testDir = null;

/** The dep bundle mcp-server hands executeRecall, with the read-through leg absent. */
function makeDeps() {
  return {
    ctmContextClient: {
      agentMemoryScope: async () => ({
        ok: true, session_id: SESSION, provider_session_id: `${SESSION}-provider`,
        repository_id: REPO, process_generation: 1, client: 'claude',
      }),
    },
    recall: {
      recallAgentMemory: async (args) => agentMemoryRecall.recallAgentMemory(args),
      readAgentMemory: (args) => agentMemoryRecall.readAgentMemory(args),
    },
    brainWrite: (action, options) => brainWrite(action, options),
    briefing: agentMemoryBriefing,
    readthrough: null,
  };
}

const recall = (args = {}) => agentMemoryTools.executeRecall(
  makeDeps(), { parent_agent_session_id: SESSION, ...args }, {},
);

/** ONE note through the REAL write path (extractive evidence, owner-attributed source). */
async function writeNote(noteSpec, content) {
  const memory = brain.insertMemory({
    source: 'memda-chat', memory_type: 'user_message',
    content, timestamp: '2026-05-01T10:00:00.000Z',
  });
  const row = brain.getMemory(memory.id);
  const written = await brainWrite('commitAgentMemory', {
    action: 'remember',
    note: noteSpec,
    evidence: [{ source_id: memory.id, revision: hashSourceContent(row.content), role: 'user', quote: content }],
    context: { session_id: SESSION, repository_id: REPO, allow_global: false, native_memory: null },
  });
  assert.equal(written.ok, true, `the fixture note must be written: ${JSON.stringify(written)}`);
  return written.id;
}

describe('memda_memory_recall honours the caller\'s exclude_ids', () => {
  let alphaId = null;
  let betaId = null;
  let prefId = null;

  before(async () => {
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-exclude-'));
    cloneDb(testDir);
    brain.setOwner('name', 'Test User');
    alphaId = await writeNote({
      key: 'exclude-alpha', type: 'fact', summary: ALPHA_SUMMARY, body: ALPHA_BODY,
      scope: { kind: 'repository', id: REPO },
    }, ALPHA_BODY);
    betaId = await writeNote({
      key: 'exclude-beta', type: 'fact', summary: BETA_SUMMARY, body: BETA_BODY,
      scope: { kind: 'repository', id: REPO },
    }, BETA_BODY);
    prefId = await writeNote({
      key: 'exclude-kitchen-shelf', type: 'preference', summary: PREF_SUMMARY, body: PREF_BODY,
      scope: { kind: 'repository', id: REPO },
    }, PREF_BODY);
  });

  after(() => {
    try { brain.closeDb(); } catch { /* expected: the fixture brain may already be closed by the runner */ }
    if (testDir) fs.rmSync(testDir, { recursive: true, force: true });
  });

  it('an excluded note is not returned, and another eligible note takes its place', async () => {
    const plain = await recall({ query: SHARED_QUERY, limit: 1 });
    assert.equal(plain.status, 'ok', `diagnostics: ${JSON.stringify(plain.diagnostics)}`);
    assert.deepEqual(plain.notes.map((note) => note.id), [alphaId], 'alpha is the top-ranked note');

    const excluded = await recall({ query: SHARED_QUERY, limit: 1, exclude_ids: [alphaId] });
    assert.equal(excluded.status, 'ok', `diagnostics: ${JSON.stringify(excluded.diagnostics)}`);
    assert.deepEqual(excluded.notes.map((note) => note.id), [betaId],
      'the excluded note spends no output slot — the next eligible note is returned');
    assert.equal(excluded.notes[0].rank, 1, 'the replacement is ranked from the output position, as always');
  });

  it('the exclusion reaches the STANDING-GUIDANCE leg too', async () => {
    const plain = await recall({ query: STOPWORD_QUERY });
    assert.equal(plain.status, 'ok', `diagnostics: ${JSON.stringify(plain.diagnostics)}`);
    assert.ok(plain.notes.some((note) => note.id === prefId),
      'with no exclusion the zero-match fallback serves the preference note');
    assert.ok(plain.diagnostics.some((entry) => entry.code === 'standing_guidance'));

    const excluded = await recall({ query: STOPWORD_QUERY, exclude_ids: [prefId] });
    assert.equal(excluded.notes.some((note) => note.id === prefId), false,
      'an already-delivered standing-guidance note is never handed back');
  });

  it('an absent or empty exclude_ids list behaves exactly as before', async () => {
    const absent = await recall({ query: SHARED_QUERY });
    const empty = await recall({ query: SHARED_QUERY, exclude_ids: [] });
    assert.deepEqual(empty, absent, 'an empty list is the pre-feature request, byte for byte');
  });

  it('a malformed list is IGNORED, never refused — only the bounded strings are honoured', async () => {
    const result = await recall({
      query: SHARED_QUERY,
      // A non-string, a null, an over-long id, a duplicate and a real id: the junk is dropped and the
      // real id is still honoured.
      exclude_ids: [null, 7, 'x'.repeat(201), alphaId, alphaId, { id: alphaId }],
    });
    assert.equal(result.status, 'ok', `a bad hint must never break the recall: ${JSON.stringify(result.diagnostics)}`);
    assert.equal(result.notes.some((note) => note.id === alphaId), false);
    assert.equal(result.notes.some((note) => note.id === betaId), true, 'the rest of the answer is untouched');
  });

  it('the list is bounded to 64 ids — anything past that is not honoured', async () => {
    // 64 ids that name nothing, then the real id at position 65: the bound keeps the FIRST 64, so
    // alpha is still eligible and comes back.
    const filler = [];
    for (let i = 0; i < 64; i += 1) filler.push(`note-fixture-absent-${i}`);
    const result = await recall({ query: SHARED_QUERY, exclude_ids: [...filler, alphaId] });
    assert.equal(result.status, 'ok');
    assert.equal(result.notes.some((note) => note.id === alphaId), true,
      'only the first 64 ids are honoured');
    // …and a non-array is simply no exclusion at all.
    const scalar = await recall({ query: SHARED_QUERY, exclude_ids: alphaId });
    assert.equal(scalar.notes.some((note) => note.id === alphaId), true, 'a non-array excludes nothing');
  });

  it('the recall store itself refuses an excluded id before spending the window', async () => {
    const identity = {
      session_id: SESSION, repository_id: REPO, memory_repository_id: null,
      remote_caller: false, native_memory: null,
    };
    const plain = await agentMemoryRecall.recallAgentMemory({ query: SHARED_QUERY, limit: 1, identity });
    assert.deepEqual(plain.notes.map((note) => note.id), [alphaId]);
    const excluded = await agentMemoryRecall.recallAgentMemory({
      query: SHARED_QUERY, limit: 1, identity, excludeIds: [alphaId],
    });
    assert.deepEqual(excluded.notes.map((note) => note.id), [betaId]);
    // An empty exclusion list is the unchanged path.
    const none = await agentMemoryRecall.recallAgentMemory({ query: SHARED_QUERY, limit: 1, identity, excludeIds: [] });
    assert.deepEqual(none.notes.map((note) => note.id), [alphaId]);
  });

  // ── The automatic-surface stand-down ───────────────────────────
  // The AUTOMATIC surface stands a note down once the judge has called it irrelevant, with no useful
  // verdict for its current revision (precision-80,
  // K = 2 -> 1). Explicit recall is never touched — that is the whole point of a
  // suppression that is a DELIVERY decision, not a verdict on the note.
  describe('the automatic surface stands down a note the judge keeps calling irrelevant', () => {
    const AUTOMATIC = 'automatic';
    const EXPLICIT = 'explicit';
    const IRRELEVANT = 'irrelevant';
    const PARTIAL = 'partial';
    const RELEVANT = 'relevant';

    /** The SAME recall, labelled with the transport surface the daemon stamps (`_memorySurface`). */
    const recallOn = (surface, args = {}) => agentMemoryTools.executeRecall(
      makeDeps(), { parent_agent_session_id: SESSION, ...args }, { memoryTelemetry: { surface } },
    );

    const ledger = () => brain.getDb();

    function clearVerdicts() {
      ledger().prepare('DELETE FROM memory_judgments').run();
    }

    /** `offsetMs` shifts the verdict relative to the note row's own revision floor. */
    function writeVerdicts(noteId, labels, offsetMs = 0) {
      const row = ledger().prepare('SELECT first_seen FROM knowledge WHERE id = ?').get(noteId);
      const at = Date.parse(row.first_seen) + offsetMs;
      labels.forEach((relevance, index) => {
        ledger().prepare(`INSERT INTO memory_judgments
          (receipt_id, note_id, judge, relevance, arm, rubric_version, session_id, prompt_id, injected_at_ms, judged_at)
          VALUES (?,?,?,?,?,?,?,?,?,?)`)
          .run(`fixture-receipt-${noteId}-${index}`, noteId, 'model', relevance, 'inject', 1, SESSION,
            'fixture-prompt', at, new Date(at).toISOString());
      });
    }

    /** An OWNER verdict on one of the model receipts already written above. */
    function writeOwnerVerdict(noteId, index, relevance) {
      const row = ledger().prepare('SELECT first_seen FROM knowledge WHERE id = ?').get(noteId);
      const at = Date.parse(row.first_seen) + 1;
      ledger().prepare(`INSERT INTO memory_judgments
        (receipt_id, note_id, judge, relevance, arm, rubric_version, session_id, prompt_id, injected_at_ms, judged_at)
        VALUES (?,?,?,?,?,?,?,?,?,?)`)
        .run(`fixture-receipt-${noteId}-${index}`, noteId, 'owner', relevance, 'inject', 1, SESSION,
          'fixture-prompt', at, new Date(at).toISOString());
    }

    const idsOf = (result) => (result.notes || []).map((note) => note.id);

    it('a stood-down top candidate spends no output slot, and explicit recall is unchanged', async () => {
      clearVerdicts();
      const before = await recallOn(AUTOMATIC, { query: SHARED_QUERY, limit: 1 });
      assert.deepEqual(idsOf(before), [alphaId], 'with no verdicts the automatic surface is unchanged');

      writeVerdicts(alphaId, [IRRELEVANT, IRRELEVANT]);
      const automatic = await recallOn(AUTOMATIC, { query: SHARED_QUERY, limit: 1 });
      assert.equal(automatic.status, 'ok', `diagnostics: ${JSON.stringify(automatic.diagnostics)}`);
      assert.deepEqual(idsOf(automatic), [betaId],
        'the stood-down note spends no output slot — the next eligible note is returned');
      assert.equal(automatic.notes[0].rank, 1, 'the replacement is ranked from the output position');

      const wide = await recallOn(AUTOMATIC, { query: SHARED_QUERY });
      assert.equal(wide.notes.some((note) => note.id === alphaId), false,
        'a wider automatic request never hands it back either');

      const explicit = await recallOn(EXPLICIT, { query: SHARED_QUERY, limit: 1 });
      assert.deepEqual(idsOf(explicit), [alphaId], 'EXPLICIT recall is byte-for-byte unchanged');
      // An unlabelled caller (no surface field at all) is the pre-feature read: nothing is suppressed.
      assert.deepEqual(idsOf(await recall({ query: SHARED_QUERY, limit: 1 })), [alphaId]);
    });

    // The stand-down rule: the MOST RECENT surviving current-revision verdict
    // decides — a note is withheld unless it is `relevant`. It reads the inject arm plus only the
    // shadow-arm `relevant` verdicts, so a shadow non-`relevant` can never stand a note down. Same-time
    // verdicts order by receipt id.
    it('the latest verdict decides — irrelevant or partial stands the note down, relevant keeps it', async () => {
      clearVerdicts();
      writeVerdicts(alphaId, [IRRELEVANT]);
      assert.deepEqual(idsOf(await recallOn(AUTOMATIC, { query: SHARED_QUERY, limit: 1 })), [betaId],
        'one irrelevant verdict on the current revision is enough');

      clearVerdicts();
      writeVerdicts(alphaId, [IRRELEVANT, IRRELEVANT, PARTIAL]);
      assert.deepEqual(idsOf(await recallOn(AUTOMATIC, { query: SHARED_QUERY, limit: 1 })), [betaId],
        'a latest partial verdict is not the target label, so it is suppressed too');

      clearVerdicts();
      writeVerdicts(alphaId, [IRRELEVANT, IRRELEVANT, RELEVANT]);
      assert.deepEqual(idsOf(await recallOn(AUTOMATIC, { query: SHARED_QUERY, limit: 1 })), [alphaId],
        'nor is two irrelevant plus one relevant');
    });

    it('an owner verdict on the same receipt clears it', async () => {
      clearVerdicts();
      writeVerdicts(alphaId, [IRRELEVANT, IRRELEVANT]);
      assert.deepEqual(idsOf(await recallOn(AUTOMATIC, { query: SHARED_QUERY, limit: 1 })), [betaId],
        'precondition: two model irrelevant verdicts stand the note down');
      writeOwnerVerdict(alphaId, 0, RELEVANT);
      assert.deepEqual(idsOf(await recallOn(AUTOMATIC, { query: SHARED_QUERY, limit: 1 })), [alphaId],
        'the owner row replaced the model row for that receipt, so one irrelevant verdict is left');
    });

    it('a new revision clears it — verdicts older than the row\'s own revision floor do not count', async () => {
      clearVerdicts();
      // The floor is the row's OWN `first_seen`: a new memory-file revision is a NEW knowledge row
      // (adapters/memory-file-knowledge.js#decideVerdict), so verdicts that predate this row belong to
      // the row it replaced and are not evidence about this one.
      writeVerdicts(alphaId, [IRRELEVANT, IRRELEVANT], -60000);
      assert.deepEqual(idsOf(await recallOn(AUTOMATIC, { query: SHARED_QUERY, limit: 1 })), [alphaId],
        'both verdicts predate the current revision: nothing is suppressed');

      clearVerdicts();
      writeVerdicts(alphaId, [IRRELEVANT, IRRELEVANT]);
      assert.deepEqual(idsOf(await recallOn(AUTOMATIC, { query: SHARED_QUERY, limit: 1 })), [betaId],
        'the same two verdicts at the current revision do stand it down');
    });

    it('the situation facts are unchanged by the standing rule', async () => {
      clearVerdicts();
      const identity = {
        session_id: SESSION, repository_id: REPO, memory_repository_id: null,
        remote_caller: false, native_memory: null, surface: AUTOMATIC,
      };
      const before = await agentMemoryRecall.recallAgentMemory({ query: SHARED_QUERY, limit: 1, identity });
      writeVerdicts(alphaId, [IRRELEVANT, IRRELEVANT]);
      const after = await agentMemoryRecall.recallAgentMemory({ query: SHARED_QUERY, limit: 1, identity });
      assert.deepEqual(idsOf(after), [betaId], 'precondition: alpha is stood down');
      assert.deepEqual(after.situation, before.situation, 'the situation slot is not filtered by suppression');
    });

    it('fail-open: with no memory_judgments table at all, recall is unchanged', async () => {
      clearVerdicts();
      writeVerdicts(alphaId, [IRRELEVANT, IRRELEVANT]);
      assert.deepEqual(idsOf(await recallOn(AUTOMATIC, { query: SHARED_QUERY, limit: 1 })), [betaId],
        'precondition: alpha is stood down');
      ledger().exec('DROP TABLE memory_judgments');
      try {
        const automatic = await recallOn(AUTOMATIC, { query: SHARED_QUERY, limit: 1 });
        assert.equal(automatic.status, 'ok', `diagnostics: ${JSON.stringify(automatic.diagnostics)}`);
        assert.deepEqual(idsOf(automatic), [alphaId], 'a fresh install has no ledger — nothing is stood down');
      } finally {
        ensureMemoryJudgmentsSchema(ledger());
      }
    });

    // ── The shadow arm ─────────────────────────────────────────────
    // A note the standing rule skips used to disappear from the turn entirely, so the judge could never
    // grade it again. Now the skipped ids ride the recall result as `standing_withheld_ids`, the tool
    // layer forwards them, and the turn carries them as `shadow_ids` — the field CTM writes its shadow
    // ledger row from. Nothing is delivered that was not delivered before.
    const automaticIdentity = () => ({
      session_id: SESSION, repository_id: REPO, memory_repository_id: null,
      remote_caller: false, native_memory: null, surface: AUTOMATIC,
    });

    it('a stood-down note is reported for the shadow arm and never returned', async () => {
      clearVerdicts();
      writeVerdicts(alphaId, [IRRELEVANT]);
      const direct = await agentMemoryRecall.recallAgentMemory({
        query: SHARED_QUERY, limit: 3, identity: automaticIdentity(),
      });
      assert.equal(direct.notes.some((note) => note.id === alphaId), false,
        'the stood-down note spends no output slot');
      assert.deepEqual(direct.standing_withheld_ids, [alphaId], '…but the id is reported so it can be graded');
      // The tool layer forwards it: the same turn carries it as `shadow_ids`, CTM's shadow-row input.
      const viaTool = await recallOn(AUTOMATIC, { query: SHARED_QUERY, limit: 3 });
      assert.equal((viaTool.included_ids || []).includes(alphaId), false);
      assert.ok(Array.isArray(viaTool.shadow_ids) && viaTool.shadow_ids.includes(alphaId),
        `the tool result carries the stood-down id as a shadow id: ${JSON.stringify(viaTool.shadow_ids)}`);
    });

    it('an id skipped only because the caller excluded it is NOT reported', async () => {
      clearVerdicts();
      writeVerdicts(alphaId, [IRRELEVANT]);
      writeVerdicts(betaId, [IRRELEVANT]);
      const result = await agentMemoryRecall.recallAgentMemory({
        query: SHARED_QUERY, limit: 3, identity: automaticIdentity(), excludeIds: [alphaId],
      });
      assert.deepEqual(result.standing_withheld_ids, [betaId],
        'the caller\'s own no-repeat window is not a standing skip');
    });

    it('an explicit recall carries no standing_withheld_ids field', async () => {
      clearVerdicts();
      writeVerdicts(alphaId, [IRRELEVANT]);
      const identity = { ...automaticIdentity(), surface: EXPLICIT };
      const result = await agentMemoryRecall.recallAgentMemory({ query: SHARED_QUERY, limit: 3, identity });
      assert.equal('standing_withheld_ids' in result, false, 'explicit recall is byte-for-byte unchanged');
      assert.equal(result.notes.some((note) => note.id === alphaId), true, 'nothing is stood down on explicit');
    });

    it('a standing-lookup fault reports no ids (fail open)', async () => {
      clearVerdicts();
      writeVerdicts(alphaId, [IRRELEVANT]);
      ledger().exec('DROP TABLE memory_judgments');
      try {
        const result = await agentMemoryRecall.recallAgentMemory({
          query: SHARED_QUERY, limit: 3, identity: automaticIdentity(),
        });
        assert.equal('standing_withheld_ids' in result, false, 'a fault reports nothing');
        assert.equal(result.notes.some((note) => note.id === alphaId), true, 'fail open: the note is still returned');
      } finally {
        ensureMemoryJudgmentsSchema(ledger());
      }
    });
  });

  // ── A shadow verdict lifts but never imposes, at RECALL level ────────────
  // Under the earlier rule the shadow arm's non-`relevant` verdicts — graded on the notes the verifier WITHHELD,
  // against the prompt they were withheld on — stood notes down GLOBALLY, so a candidate window whose
  // notes each carried one shadow verdict produced ZERO candidates. The current rule keeps the shadow `relevant` comeback and drops the side effect: the same
  // window still yields candidates, while a delivered-arm non-relevant still withholds (precision guard)
  // and EXPLICIT recall stays byte-for-byte unchanged.
  describe('the shadow arm cannot ratchet the automatic candidate window to empty', () => {
    const AUTOMATIC = 'automatic';
    const EXPLICIT = 'explicit';
    const IRRELEVANT = 'irrelevant';
    const PARTIAL = 'partial';
    const RELEVANT = 'relevant';
    const NOTE_N = 4;
    // A query ONLY these notes answer, so the window is exactly the ratchet fixture and an earlier-rule stand-down
    // would empty it (alpha/beta/pref in this file do not match it).
    const RATCHET_QUERY = 'quokka ledger';
    const ratchetBody = (i) => `The owner records the quokka ledger quokka ledger quokka ledger routine number ${i} for the green lane.`;
    const ratchetIds = [];

    const recallOn = (surface, args = {}) => agentMemoryTools.executeRecall(
      makeDeps(), { parent_agent_session_id: SESSION, ...args }, { memoryTelemetry: { surface } },
    );
    const ledger = () => brain.getDb();

    /** ONE verdict on a note at its own revision floor. `arm` defaults to the delivered arm. */
    function writeArmVerdict(noteId, index, relevance, arm = 'inject') {
      const row = ledger().prepare('SELECT first_seen FROM knowledge WHERE id = ?').get(noteId);
      const at = Date.parse(row.first_seen) + 1 + index;
      ledger().prepare(`INSERT INTO memory_judgments
        (receipt_id, note_id, judge, relevance, arm, rubric_version, session_id, prompt_id, injected_at_ms, judged_at)
        VALUES (?,?,?,?,?,?,?,?,?,?)`)
        .run(`fixture-ratchet-${noteId}-${index}`, noteId, 'model', relevance, arm, 1, SESSION,
          'fixture-prompt', at, new Date(at).toISOString());
    }

    const idsOf = (result) => (result.notes || []).map((note) => note.id);

    before(async () => {
      for (let i = 0; i < NOTE_N; i += 1) {
        ratchetIds.push(await writeNote({
          key: `ratchet-note-${i}`, type: 'fact', summary: ratchetBody(i).slice(0, 120), body: ratchetBody(i),
          scope: { kind: 'repository', id: REPO },
        }, ratchetBody(i)));
      }
    });

    it('a window of notes that each carry one shadow non-relevant verdict still yields candidates', async () => {
      ledger().prepare('DELETE FROM memory_judgments').run();
      // A shadow non-relevant on EVERY note in the window: under the earlier rule this emptied the candidate window.
      ratchetIds.forEach((id, index) => writeArmVerdict(id, index, IRRELEVANT, 'shadow'));

      const result = await recallOn(AUTOMATIC, { query: RATCHET_QUERY, limit: NOTE_N });
      assert.equal(result.status, 'ok', `diagnostics: ${JSON.stringify(result.diagnostics)}`);
      assert.equal(result.notes.length, NOTE_N,
        'a shadow-only window must not ratchet to empty (the earlier rule returned no candidates here)');
      assert.equal((result.shadow_ids || []).length, 0,
        'no note is reported stood down by a shadow non-`relevant`');
    });

    it('a shadow non-relevant does not hide a note the delivered arm never judged', async () => {
      ledger().prepare('DELETE FROM memory_judgments').run();
      writeArmVerdict(ratchetIds[0], 0, PARTIAL, 'shadow');
      const result = await recallOn(AUTOMATIC, { query: RATCHET_QUERY, limit: NOTE_N });
      assert.equal(idsOf(result).includes(ratchetIds[0]), true,
        'a shadow partial cannot stand the note down (the earlier rule withheld it)');
    });

    it('precision guard kept: an inject non-relevant on the top note still withholds it at recall level', async () => {
      ledger().prepare('DELETE FROM memory_judgments').run();
      const top = idsOf(await recallOn(AUTOMATIC, { query: RATCHET_QUERY, limit: 1 }))[0];
      writeArmVerdict(top, 0, IRRELEVANT, 'inject');

      const result = await recallOn(AUTOMATIC, { query: RATCHET_QUERY, limit: 1 });
      assert.equal(result.status, 'ok', `diagnostics: ${JSON.stringify(result.diagnostics)}`);
      assert.equal(idsOf(result).includes(top), false, 'the delivered-arm irrelevant still stands the note down');
      assert.ok(result.notes.length > 0, 'the next eligible candidate takes its place');
    });

    it('an inject non-relevant later lifted by a shadow `relevant` is delivered again', async () => {
      ledger().prepare('DELETE FROM memory_judgments').run();
      const top = idsOf(await recallOn(AUTOMATIC, { query: RATCHET_QUERY, limit: 1 }))[0];
      writeArmVerdict(top, 0, IRRELEVANT, 'inject');
      assert.equal(idsOf(await recallOn(AUTOMATIC, { query: RATCHET_QUERY, limit: 1 })).includes(top), false,
        'precondition: the inject irrelevant stands the note down');
      writeArmVerdict(top, 1, RELEVANT, 'shadow');
      assert.equal(idsOf(await recallOn(AUTOMATIC, { query: RATCHET_QUERY, limit: 1 })).includes(top), true,
        'the later shadow relevant lifts the stand-down');
    });

    it('the automatic surface still leaves EXPLICIT recall byte-for-byte unchanged', async () => {
      ledger().prepare('DELETE FROM memory_judgments').run();
      ratchetIds.forEach((id, index) => writeArmVerdict(id, index, IRRELEVANT, 'shadow'));
      const explicit = await recallOn(EXPLICIT, { query: RATCHET_QUERY, limit: NOTE_N });
      assert.equal('standing_withheld_ids' in explicit, false, 'explicit recall carries no standing field');
      assert.equal(explicit.notes.length, NOTE_N, 'every note is delivered on explicit recall');
    });
  });

  // ── Running facts under the same rule ────────────────────────────────
  // A RUNNING FACT reaches the agent through the "Current situation" group (`_situationForRecall`),
  // a path the standing rule never consulted. The rule is the SAME one the candidate window uses
  // (`suppressedAutomaticNoteIds`), gated the SAME way: only the automatic surface withholds, a fault
  // is fail-open, and EXPLICIT recall stays byte-for-byte unchanged.
  describe('the automatic surface stands a running fact down by the same rule', () => {
    const AUTOMATIC = 'automatic';
    const EXPLICIT = 'explicit';
    const IRRELEVANT = 'irrelevant';
    const FACT_KIND = 'fixture-widget';

    const recallOn = (surface, args = {}) => agentMemoryTools.executeRecall(
      makeDeps(), { parent_agent_session_id: SESSION, ...args }, { memoryTelemetry: { surface } },
    );
    const ledger = () => brain.getDb();

    let seq = 0;
    before(() => {
      ledger().prepare('DELETE FROM memory_judgments').run();
      runningFacts.registerFactSubject({
        kind: FACT_KIND,
        resolve: async (name) => (typeof name === 'string' && name.startsWith('wf-')
          ? { id: name, display: name } : null),
        names: async () => [],
        touch: async () => [],
        aspects: { mode: { states: ['on', 'off', 'unknown'], blockingStates: [], delivery: 'focus' } },
      });
    });

    /**
     * A running fact written through the REAL store and focused onto THIS session's id, so the
     * situation leg delivers it. The focus stamp uses the real clock (the focus TTL is 6 h).
     */
    async function focusedFact(state = 'off') {
      seq += 1;
      const name = `wf-${seq}`;
      const now = Date.now();
      const written = await runningFacts.setFact({ callerSessionId: SESSION, now }, {
        subject: { kind: FACT_KIND, name }, aspect: 'mode', state,
        origin: 'reported', evidence: [{ kind: 'tool_result', ref: 'fixture' }],
      });
      assert.equal(written.ok, true, `the fixture fact must be written: ${JSON.stringify(written)}`);
      runningFacts.touchFocus(SESSION, { kind: FACT_KIND, id: name }, now);
      return { id: written.id, name };
    }

    /** Model verdicts on a running-fact ROW id, at its own revision floor — exactly like the notes. */
    function writeFactVerdicts(noteId, labels) {
      const row = ledger().prepare('SELECT first_seen FROM knowledge WHERE id = ?').get(noteId);
      const at = Date.parse(row.first_seen) + 1;
      labels.forEach((relevance, index) => {
        ledger().prepare(`INSERT INTO memory_judgments
          (receipt_id, note_id, judge, relevance, arm, rubric_version, session_id, prompt_id, injected_at_ms, judged_at)
          VALUES (?,?,?,?,?,?,?,?,?,?)`)
          .run(`fixture-fact-receipt-${noteId}-${index}`, noteId, 'model', relevance, 'inject', 1, SESSION,
            'fixture-prompt', at, new Date(at).toISOString());
      });
    }

    it('a non-relevant fact leaves the automatic surface and stays on explicit', async () => {
      const { id } = await focusedFact();
      const beforeAutomatic = await recallOn(AUTOMATIC, { query: SHARED_QUERY, limit: 1 });
      assert.equal(beforeAutomatic.included_ids.includes(id), true,
        'with no verdict the running fact is delivered automatically');
      assert.equal((await recallOn(EXPLICIT, { query: SHARED_QUERY, limit: 1 })).included_ids.includes(id), true,
        'and on explicit recall');

      writeFactVerdicts(id, [IRRELEVANT, IRRELEVANT]);
      const automatic = await recallOn(AUTOMATIC, { query: SHARED_QUERY, limit: 1 });
      assert.equal(automatic.included_ids.includes(id), false,
        'the stood-down running fact is withheld from the automatic surface');
      const explicit = await recallOn(EXPLICIT, { query: SHARED_QUERY, limit: 1 });
      assert.equal(explicit.included_ids.includes(id), true, 'EXPLICIT recall is unchanged');
      const unlabelled = await recall({ query: SHARED_QUERY, limit: 1 });
      assert.equal(unlabelled.included_ids.includes(id), true, 'an unlabelled caller is unchanged');
    });

    it('a fact whose state changes is delivered again (a change is a new row with a new floor)', async () => {
      const { id, name } = await focusedFact('off');
      writeFactVerdicts(id, [IRRELEVANT, IRRELEVANT]);
      const stood = await recallOn(AUTOMATIC, { query: SHARED_QUERY, limit: 1 });
      assert.equal(stood.included_ids.includes(id), false, 'precondition: the non-relevant fact is withheld');

      const changed = await runningFacts.setFact({ callerSessionId: SESSION, now: Date.now() }, {
        subject: { kind: FACT_KIND, name }, aspect: 'mode', state: 'on',
        origin: 'reported', evidence: [{ kind: 'tool_result', ref: 'fixture' }],
      });
      assert.equal(changed.ok, true, JSON.stringify(changed));
      assert.notEqual(changed.id, id, 'a changed state writes a NEW row — the measured revision shape');
      const after = await recallOn(AUTOMATIC, { query: SHARED_QUERY, limit: 1 });
      assert.equal(after.included_ids.includes(changed.id), true,
        'the changed fact has no verdicts on its new row, so it is delivered again');
      assert.equal(after.included_ids.includes(id), false, 'and the superseded row is not');
    });
  });
});
