'use strict';

// Every note `memda_memory_recall` returns carries the ranking evidence that
// produced it.
//
// Why it matters: the fusion score that ordered the candidate window is computed in
// `brain/knowledge-search.js` (RRF + confidence) but the recall scan loop discarded the row and kept
// only the note, so a caller saw an ORDER with no SCORE and no explicit POSITION. This pins the two
// new per-note fields:
//   * `rank`  — the integer 1-based position in the returned `notes` array (output order), assigned
//               after every leg has pushed and nothing re-orders or filters afterwards;
//   * `score` — the row's own fusion score rounded to 4 decimals, or `null` when no scored search row
//               admitted the note (the standing-guidance fallback).
// The fields travel on BOTH a delivered note and its content-free (undelivered) identity.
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
const { brainWrite } = require('../loops/brain-write');
const { hashSourceContent } = require('../brain/agent-memory-evidence');

const SESSION = 'ctm-session-rank-a';
const REPO = '/repo/rank';

// The ONE query both fact notes answer. `object` (the FTS-indexed column) is the note `summary`, so a
// HIGHER term frequency in ALPHA's summary ranks it above BETA — two DIFFERENT fusion scores in one
// result set, alpha first.
const SHARED_QUERY = 'orchard lantern';
// ALPHA repeats the term (a high BM25 term frequency); BETA carries it once. A note's `summary` must
// be a verbatim part of its `body` assertion (the write door refuses `summary_not_in_assertion`), so
// each summary is a prefix of its body.
const ALPHA_BODY = 'The owner records that orchard lantern orchard lantern orchard lantern orchard '
  + 'lantern routine for the green lane, kept as the release policy.';
const ALPHA_SUMMARY = ALPHA_BODY.slice(0, 120);
const BETA_BODY = 'The owner records a single orchard lantern mention for the beta lane.';
const BETA_SUMMARY = BETA_BODY.slice(0, 45);
// A preference note the shared query does NOT match, so the standing-guidance fallback can serve it.
const PREF_BODY = 'Prefer the quiet kitchen shelf over the noisy one for every morning routine.';
const PREF_SUMMARY = PREF_BODY.slice(0, 40);
// A prompt whose every token is policy noise: no lexical leg is built for it, so no scored search row
// exists and the recall falls back to standing guidance.
const STOPWORD_QUERY = 'the a of and please continue';

const round4 = (n) => Math.round(n * 1e4) / 1e4;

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

/** The scored search rows the recall's own query leg reads, for the SAME scope and window. */
async function searchRows(query) {
  return brain.searchKnowledge({
    query, limit: 50, embedding: false,
    memoryScope: {
      session_id: SESSION, repository_id: REPO, memory_repository_id: null,
      remote_caller: false, native_memory: null,
    },
  });
}

describe('memda_memory_recall ranks and scores every returned note', () => {
  let alphaId = null;
  let betaId = null;

  before(async () => {
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-rank-'));
    cloneDb(testDir);
    brain.setOwner('name', 'Test User');
    alphaId = await writeNote({
      key: 'orchard-lantern-alpha', type: 'fact',
      summary: ALPHA_SUMMARY, body: ALPHA_BODY,
      scope: { kind: 'repository', id: REPO },
    }, ALPHA_BODY);
    betaId = await writeNote({
      key: 'orchard-lantern-beta', type: 'fact',
      summary: BETA_SUMMARY, body: BETA_BODY,
      scope: { kind: 'repository', id: REPO },
    }, BETA_BODY);
    await writeNote({
      key: 'kitchen-shelf-preference', type: 'preference',
      summary: PREF_SUMMARY, body: PREF_BODY,
      scope: { kind: 'repository', id: REPO },
    }, PREF_BODY);
  });

  after(() => {
    try { brain.closeDb(); } catch { /* expected: the fixture brain may already be closed by the runner */ }
    if (testDir) fs.rmSync(testDir, { recursive: true, force: true });
  });

  it('every delivered note carries integer rank 1..n and a number|null score', async () => {
    const { deps } = makeDeps();
    const result = await recall(deps, { query: SHARED_QUERY });
    assert.equal(result.status, 'ok', `diagnostics: ${JSON.stringify(result.diagnostics)}`);
    assert.ok(result.notes.length >= 2, 'both fact notes matched the shared query');
    result.notes.forEach((note, i) => {
      assert.equal(note.rank, i + 1, `note ${i} carries its output position as rank`);
      assert.equal(Number.isInteger(note.rank), true);
      assert.ok(note.score === null || typeof note.score === 'number',
        `note ${i} score is a number or null, got ${JSON.stringify(note.score)}`);
    });
  });

  it('two notes with different fusion scores carry those scores, rounded to 4 decimals, alpha rank 1', async () => {
    const { deps } = makeDeps();
    const result = await recall(deps, { query: SHARED_QUERY });
    assert.equal(result.notes[0].id, alphaId, 'the higher-scoring note is returned first');
    assert.equal(result.notes[0].rank, 1, 'rank 1 is the first returned note');
    assert.equal(result.notes[1].id, betaId);
    assert.equal(result.notes[1].rank, 2);

    // The scores ARE the search rows' own fusion scores, rounded to 4 decimals — never re-derived here.
    const rows = await searchRows(SHARED_QUERY);
    const rowById = new Map(rows.map((row) => [row.id, row]));
    for (const note of result.notes) {
      const row = rowById.get(note.id);
      assert.ok(row, `the store produced a scored row for ${note.id}`);
      assert.equal(note.score, round4(row.score), 'the note score is the row score rounded to 4 decimals');
      assert.equal(note.score, round4(note.score), 'the returned score is already 4-decimal rounded');
    }
    assert.notEqual(result.notes[0].score, result.notes[1].score,
      'the two notes really carry different fusion scores');
    assert.ok(result.notes[0].score > result.notes[1].score, 'the first-ranked note scored higher');
  });

  it('an undelivered (content-free) note keeps its rank and score', async () => {
    const { deps } = makeDeps();
    // A canonical record is rendered WHOLE or omitted, so a zero budget delivers nothing at all — and
    // every selected note comes back through `_contentFreeNote`.
    const result = await recall(deps, { query: SHARED_QUERY, budget: 0 });
    assert.equal(result.status, 'empty');
    assert.ok(result.notes.length >= 1, 'the notes were SELECTED — this is a budget outcome, not a miss');
    result.notes.forEach((note, i) => {
      assert.equal(note.owner_assertion, true, 'a canonical note keeps its content-free identity');
      assert.equal(note.body, undefined, 'the withheld content is absent');
      assert.equal(note.rank, i + 1, 'the content-free note still carries its output rank');
      assert.ok(typeof note.score === 'number', 'the content-free note still carries its fusion score');
      assert.equal(note.score, round4(note.score), 'the score stays 4-decimal rounded');
    });
  });

  it('a standing-guidance note (no scored search row) reports score null with rank 1', async () => {
    // A stopword-only prompt builds NO lexical leg, so the query leg selects nothing and the fallback
    // serves the repository preference — a note with no search row, hence no score.
    const storeRows = await searchRows(STOPWORD_QUERY);
    assert.deepEqual(storeRows, [], 'this prompt matches no scored search row');

    const { deps } = makeDeps();
    const result = await recall(deps, { query: STOPWORD_QUERY });
    assert.ok(result.notes.length >= 1, 'the standing-guidance fallback served the preference note');
    assert.equal(result.notes[0].rank, 1, 'the first (only) returned note is rank 1');
    assert.equal(result.notes[0].score, null, 'a note with no scored search row reports score null');
  });
});
