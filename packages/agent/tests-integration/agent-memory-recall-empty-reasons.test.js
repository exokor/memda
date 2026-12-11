'use strict';

// An EMPTY
// `memda_memory_recall` says WHY it is empty.
//
// Why it matters: a spike of `empty` outcomes against `ok` could not be
// attributed at all — the ledger recorded a bare empty. The three codes pinned here separate
// the three genuinely different situations: the prompt carried no searchable term at all
// (`no_signal_terms`), the store really matched nothing (`no_candidates`), or a note WAS selected and
// the budget delivered none of it (`budget_omitted`).
//
// Everything runs through the REAL surfaces — lib/agent-memory-tools' executeRecall, the real recall
// store, the real briefing renderer — over the sanctioned isolated-brain fixture
// (tests/helpers/temp-brain-db.js cloneDb); never the live data dir, no port, no sleep. Only the
// outbound CTM scope read and the read-through client are injected (and the read-through is ABSENT, so
// each case is decided by this box's own store).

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
const { brainWrite } = require('../loops/brain-write');
const { hashSourceContent } = require('../brain/agent-memory-evidence');

const SESSION = 'ctm-session-empty-a';
const REPO = '/repo/empty';
// A prompt whose every token is policy noise: no lexical leg is built for it at all.
const STOPWORD_QUERY = 'the a of and please continue';
// A prompt with real signal terms that the fixture store simply does not contain.
const NO_HIT_QUERY = 'quixotic marmalade';
// Matches ONLY the long note below.
const LONG_QUERY = 'zebra crossing policy';
// Matches ONLY the short note below.
const SHORT_QUERY = 'pineapple release train';

const LONG_BODY = (() => {
  const unit = 'zebra crossing policy: the owner records that the release train waits for the green lane. ';
  let body = '';
  while (body.length < 2000) body += unit;
  return body.slice(0, 2000);
})();
const SHORT_BODY = 'Pineapple release train: the owner records the pineapple release train.';

let testDir = null;

/** The dep bundle mcp-server hands executeRecall, with the read-through leg absent. */
function makeDeps() {
  const counts = { local: 0, scopes: 0 };
  const deps = {
    ctmContextClient: {
      agentMemoryScope: async () => {
        counts.scopes += 1;
        // The scope envelope CTM proves: all five primitives are required, so an incomplete stub is
        // refused rather than served (lib/agent-memory-tools.js#_scopePrimitives).
        return {
          ok: true, session_id: SESSION, provider_session_id: `${SESSION}-provider`,
          repository_id: REPO, process_generation: 1, client: 'claude',
        };
      },
    },
    recall: {
      recallAgentMemory: async (args) => { counts.local += 1; return agentMemoryRecall.recallAgentMemory(args); },
      readAgentMemory: (args) => agentMemoryRecall.readAgentMemory(args),
    },
    brainWrite: (action, options) => brainWrite(action, options),
    briefing: agentMemoryBriefing,
    readthrough: null,
  };
  return { deps, counts };
}

const recall = (deps, args = {}) => agentMemoryTools.executeRecall(
  deps, { parent_agent_session_id: SESSION, ...args }, {},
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

describe('memda_memory_recall empty reasons', () => {
  let longNoteId = null;
  let shortNoteId = null;

  before(async () => {
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-empty-'));
    cloneDb(testDir);
    brain.setOwner('name', 'Test User');
    // Both notes are `fact` (NOT preference/procedure), so the standing-guidance fallback can never
    // turn one of these empty cases into a content answer.
    longNoteId = await writeNote({
      key: 'zebra-crossing-policy', type: 'fact',
      summary: LONG_BODY.slice(0, 180), body: LONG_BODY,
      scope: { kind: 'repository', id: REPO },
    }, LONG_BODY);
    shortNoteId = await writeNote({
      key: 'pineapple-release-train', type: 'fact',
      summary: SHORT_BODY.slice(0, 60), body: SHORT_BODY,
      scope: { kind: 'repository', id: REPO },
    }, SHORT_BODY);
  });

  after(() => {
    try { brain.closeDb(); } catch { /* expected: the fixture brain may already be closed by the runner */ }
    if (testDir) fs.rmSync(testDir, { recursive: true, force: true });
  });

  it('a stopword-only prompt is empty/no_signal_terms, never "nothing matched"', async () => {
    // The store itself says so: no lexical leg was built for this prompt.
    const store = await agentMemoryRecall.recallAgentMemory({
      query: STOPWORD_QUERY, identity: { session_id: SESSION, repository_id: REPO },
    });
    assert.equal(store.status, 'empty', `store diagnostics: ${JSON.stringify(store.diagnostics)}`);
    assert.deepEqual(store.diagnostics.filter((entry) => entry.code === 'no_signal_terms'),
      [{ code: 'no_signal_terms' }], 'the recall classifies the empty answer');
    assert.deepEqual(store.notes, []);

    const { deps } = makeDeps();
    const result = await recall(deps, { query: STOPWORD_QUERY });
    assert.equal(result.status, 'empty', `tool diagnostics: ${JSON.stringify(result.diagnostics)}`);
    assert.equal(result.reason, 'no_signal_terms');
    assert.deepEqual(result.notes, []);
    assert.equal(result.prompt_context, '');
    assert.deepEqual(result.included_ids, []);
  });

  it('signal terms with no match are empty/no_candidates', async () => {
    const store = await agentMemoryRecall.recallAgentMemory({
      query: NO_HIT_QUERY, identity: { session_id: SESSION, repository_id: REPO },
    });
    assert.equal(store.status, 'empty');
    assert.ok(!store.diagnostics.some((entry) => entry.code === 'no_signal_terms'),
      'this prompt DID build a lexical leg, so the reason must not be no_signal_terms');

    const { deps } = makeDeps();
    const result = await recall(deps, { query: NO_HIT_QUERY });
    assert.equal(result.status, 'empty');
    assert.equal(result.reason, 'no_candidates');
    assert.deepEqual(result.notes, []);
  });

  it('a selected note the budget cannot deliver is empty/budget_omitted', async () => {
    const { deps } = makeDeps();
    // One 2,000-character canonical note; a canonical record is rendered WHOLE or omitted, so a
    // 300-character budget delivers nothing at all.
    const result = await recall(deps, { query: LONG_QUERY, budget: 300 });
    assert.equal(result.status, 'empty');
    assert.equal(result.reason, 'budget_omitted');
    assert.equal(result.prompt_context, '');
    assert.deepEqual(result.included_ids, [], 'nothing was rendered');
    assert.ok(result.omitted_count > 0, 'the omission is counted');
    assert.equal(result.notes.length, 1, 'the note WAS selected — this is a budget outcome, not a miss');
    // The withheld canonical note keeps its content-free identity only.
    assert.equal(result.notes[0].owner_assertion, true);
    assert.equal(result.notes[0].body, undefined);
  });

  it('the reason is added ONLY on empty: ok and refused shapes are unchanged', async () => {
    const { deps } = makeDeps();
    const ok = await recall(deps, { query: SHORT_QUERY });
    assert.equal(ok.status, 'ok');
    assert.deepEqual(ok.included_ids, [shortNoteId]);
    assert.ok(!('reason' in ok), 'a delivered recall carries no reason field');

    const refused = await recall(deps, { query: '   ' });
    assert.equal(refused.status, 'refused');
    assert.equal(refused.reason, 'invalid_query');
  });

  it('does not change which notes are returned when notes exist', async () => {
    // A wider budget on the same query delivers the very same note (the `ok` shape again), and a
    // zero budget omits it — the reason rides ALONGSIDE the existing selection rules.
    const { deps } = makeDeps();
    const zero = await recall(deps, { query: SHORT_QUERY, budget: 0 });
    assert.equal(zero.status, 'empty');
    assert.equal(zero.reason, 'budget_omitted');
    assert.deepEqual(zero.included_ids, []);
    assert.equal(zero.notes[0].id, shortNoteId, 'the same note is still the selection');
  });

  // ── An all-withheld window is a healthy EMPTY, never `degraded` ─────────
  // Why it matters: the broker maps a `degraded` recall to `degraded/recall_degraded`, so a store that
  // called a window "degraded" merely because EVERY row was withheld (the caller's `exclude_ids`
  // no-repeat window, or the judge's standing set) reported a failure that never happened — nothing was
  // validated, so nothing could have failed. `scanned` (ids that reached `examine`) is the test.
  const storeIdentity = () => ({
    session_id: SESSION, repository_id: REPO, memory_repository_id: null,
    remote_caller: false, native_memory: null,
  });
  const withheldOf = (result) => result.diagnostics.filter((entry) => entry.code === 'candidates_withheld');

  it('a planned window whose every row is in exclude_ids is empty/candidates_withheld', async () => {
    // Store level: a PLANNED leg (explicit `queries`) whose only row is the caller's own no-repeat id.
    // `LONG_QUERY` matches the long note alone, so the whole window is the one withheld id.
    const store = await agentMemoryRecall.recallAgentMemory({
      query: LONG_QUERY, identity: storeIdentity(), excludeIds: [longNoteId], queries: [LONG_QUERY],
    });
    assert.equal(store.status, 'empty', `store diagnostics: ${JSON.stringify(store.diagnostics)}`);
    assert.deepEqual(withheldOf(store), [{ code: 'candidates_withheld', count: 1 }],
      'the withheld row is counted, and nothing was validated');
    assert.deepEqual(store.notes, []);

    // Tool level: the SAME request through executeRecall answers empty/candidates_withheld.
    const { deps } = makeDeps();
    const result = await recall(deps, { query: LONG_QUERY, exclude_ids: [longNoteId] });
    assert.equal(result.status, 'empty', `tool diagnostics: ${JSON.stringify(result.diagnostics)}`);
    assert.equal(result.reason, 'candidates_withheld');
    assert.deepEqual(result.notes, []);
  });

  it('a window with some rows withheld and one valid row is still ok', async () => {
    // `SHORT_QUERY` matches BOTH notes ("release train" is shared), so the window holds two rows;
    // withholding the long one leaves the short one eligible — a withheld row never turns a delivered
    // answer into a withheld one.
    const store = await agentMemoryRecall.recallAgentMemory({
      query: SHORT_QUERY, identity: storeIdentity(), excludeIds: [longNoteId],
    });
    assert.equal(store.status, 'ok', `store diagnostics: ${JSON.stringify(store.diagnostics)}`);
    assert.deepEqual(store.notes.map((note) => note.id), [shortNoteId], 'the eligible row is delivered');
    assert.deepEqual(withheldOf(store), [], 'a delivered recall is not classified as withheld');

    const { deps } = makeDeps();
    const result = await recall(deps, { query: SHORT_QUERY, exclude_ids: [longNoteId] });
    assert.equal(result.status, 'ok', `tool diagnostics: ${JSON.stringify(result.diagnostics)}`);
    assert.deepEqual(result.included_ids, [shortNoteId]);
    assert.ok(!('reason' in result), 'a delivered recall carries no reason field');
  });

  it('a row that REACHED validation and failed keeps the window degraded (regression guard)', async () => {
    // The `routing` type filter is a VALIDATION failure: the search proposes the row, `examine` reads
    // it, and the type filter refuses it — so `scanned` grows and the window is honestly degraded.
    const store = await agentMemoryRecall.recallAgentMemory({
      query: SHORT_QUERY, type: 'routing', identity: storeIdentity(),
    });
    assert.equal(store.status, 'degraded', `store diagnostics: ${JSON.stringify(store.diagnostics)}`);
    assert.ok(store.diagnostics.some((entry) => entry.code === 'scope_not_permitted'),
      'the failing validation names its code');

    const { deps } = makeDeps();
    const result = await recall(deps, { query: SHORT_QUERY, type: 'routing' });
    assert.equal(result.status, 'degraded', `tool diagnostics: ${JSON.stringify(result.diagnostics)}`);
    assert.ok(result.diagnostics.some((entry) => entry.code === 'scope_not_permitted'));
  });

  // ── The same healthy empty when the JUDGE, not the caller, withheld every row ────
  describe('a window every row of which the judge stood down', () => {
    const AUTOMATIC = 'automatic';
    const ledger = () => brain.getDb();
    const recallOn = (surface, args = {}) => agentMemoryTools.executeRecall(
      makeDeps().deps, { parent_agent_session_id: SESSION, ...args }, { memoryTelemetry: { surface } },
    );

    /** The judge's own verdict rows: `irrelevant` at the note row's `first_seen` revision floor. */
    function writeIrrelevant(noteId, count = 2) {
      const row = ledger().prepare('SELECT first_seen FROM knowledge WHERE id = ?').get(noteId);
      const at = Date.parse(row.first_seen);
      for (let i = 0; i < count; i += 1) {
        ledger().prepare(`INSERT INTO memory_judgments
          (receipt_id, note_id, judge, relevance, arm, rubric_version, session_id, prompt_id, injected_at_ms, judged_at)
          VALUES (?,?,?,?,?,?,?,?,?,?)`)
          .run(`receipt-${noteId}-${i}`, noteId, 'model', 'irrelevant', 'inject', 1, SESSION,
            'prompt', at, new Date(at).toISOString());
      }
    }

    it('every candidate stood down → empty/candidates_withheld, and explicit recall is untouched', async () => {
      ledger().prepare('DELETE FROM memory_judgments').run();
      // Two `irrelevant` verdicts at each note's own revision floor stand it down (SUPPRESS_MIN);
      // `SHORT_QUERY` proposes BOTH, so the whole window is withheld by the judge, not by the caller.
      writeIrrelevant(longNoteId, 2);
      writeIrrelevant(shortNoteId, 2);
      try {
        const store = await agentMemoryRecall.recallAgentMemory({
          query: SHORT_QUERY, identity: { ...storeIdentity(), surface: AUTOMATIC },
        });
        assert.equal(store.status, 'empty', `store diagnostics: ${JSON.stringify(store.diagnostics)}`);
        assert.deepEqual(withheldOf(store), [{ code: 'candidates_withheld', count: 2 }]);
        assert.deepEqual(store.notes, []);

        const result = await recallOn(AUTOMATIC, { query: SHORT_QUERY });
        assert.equal(result.status, 'empty', `tool diagnostics: ${JSON.stringify(result.diagnostics)}`);
        assert.equal(result.reason, 'candidates_withheld');
        assert.deepEqual(result.notes, []);

        // Suppression is a DELIVERY decision, not a verdict on the note: explicit recall still serves it.
        const explicit = await recall(makeDeps().deps, { query: SHORT_QUERY });
        assert.equal(explicit.status, 'ok');
        assert.deepEqual(explicit.included_ids, [shortNoteId]);
      } finally {
        ledger().prepare('DELETE FROM memory_judgments').run();
      }
    });
  });
});
