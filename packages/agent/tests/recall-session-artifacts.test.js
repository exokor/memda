'use strict';
// @test-inputs: ../brain/agent-memory-recall.js ../memory/session-artifacts-candidates.js ../lib/agent-memory-tools.js

// The session-artifacts recall leg — the caller's OWN CTM session artifacts offered to AUTOMATIC
// recall as note-shaped candidates, so a follow-up turn ("redo the inventory audit in a new tab, same
// format as before") is never answered with nothing merely because the session's own work is not a
// brain row.
//
// Synthetic fixtures ONLY: every id, label, url, session and date below is made up for this file.
//
// Three layers, each with its own seam:
//   * `memory/session-artifacts-candidates.js` against an INJECTED store + db handle — the candidate
//     shape, the session-scoping rule, the flag and the fail-open contract.
//   * `brain/agent-memory-recall.js#recallAgentMemory` against the REAL brain store (cloneDb) with the
//     leg module stubbed in `require.cache`, so the merge into the candidate window is proved without
//     depending on a CTM checkout being linked into this package.
//   * `lib/agent-memory-tools.js#executeRecall` with the verifier stubbed the way the existing recall
//     tests stub it — the candidate rides through the SAME (real) verifier as every other note.

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { cloneDb } = require('./helpers/temp-brain-db');
const candidates = require('../memory/session-artifacts-candidates');
const tools = require('../lib/agent-memory-tools');

const SESSION = 'ctm-fixture-session-artifacts';
const OTHER_SESSION = 'ctm-fixture-session-other';
const DOC_KEY = 'gdoc:EXAMPLEDOCID0001';
const DOC_URL = 'https://docs.example.com/document/d/EXAMPLEDOCID0001/edit';
const LABEL = 'Example Inventory Tracker';
// A synthetic follow-up prompt with the shape the incident turn had.
const PROMPT = 'redo the inventory audit in a new tab, same format as before';

// One ledger row in the shape CTM's session-artifacts store hands back (labels_json is the stored JSON
// array; `context` is the store's newest-last join and `rank` its FTS rank).
function ledgerRow(over = {}) {
  return {
    session_id: SESSION,
    artifact_key: DOC_KEY,
    kind: 'gdoc',
    url: DOC_URL,
    action: 'edited',
    labels_json: JSON.stringify([LABEL, 'inventory']),
    context: 'open the tracker | opened it\nupdate the numbers Tuesday tab | updated the Tuesday tab numbers',
    first_seen_ms: Date.parse('2026-12-05T09:00:00.000Z'),
    last_seen_ms: Date.parse('2026-12-08T10:30:00.000Z'),
    touch_count: 2,
    last_turn_id: 'turn-2',
    rank: -1.5,
    ...over,
  };
}

// A store double implementing the store's documented read contract — `searchArtifacts(db, {query,
// limit, sessionIds})` -> rows. The REAL store (FTS, DDL, session filter) is exercised in
// packages/ctm/tests/agent-memory-session-artifacts-leg.test.js, inside its own package.
function storeDouble(rows, calls = []) {
  return {
    calls,
    searchArtifacts(db, args) {
      calls.push({ db, args });
      return rows.filter((row) => args.sessionIds.includes(row.session_id));
    },
  };
}

function withFlag(value, fn) {
  const prev = process.env.MEMDA_RECALL_SESSION_ARTIFACTS;
  if (value === undefined) delete process.env.MEMDA_RECALL_SESSION_ARTIFACTS;
  else process.env.MEMDA_RECALL_SESSION_ARTIFACTS = value;
  try { return fn(); } finally {
    if (prev === undefined) delete process.env.MEMDA_RECALL_SESSION_ARTIFACTS;
    else process.env.MEMDA_RECALL_SESSION_ARTIFACTS = prev;
  }
}

describe('sessionArtifactCandidates — the caller own artifacts, as note-shaped candidates', () => {
  it('a matching ledger row becomes one sa: candidate in the pinned text shape', () => {
    const store = storeDouble([ledgerRow()]);
    const out = candidates.sessionArtifactCandidates({
      sessionId: SESSION, query: PROMPT, store, openDb: () => ({}),
    });
    assert.equal(out.length, 1);
    const [note] = out;
    assert.equal(note.id, `sa:${SESSION}:${DOC_KEY}`);
    assert.equal(note.kind, 'session_artifact');
    assert.equal(note.status, 'active');
    // `This session <action> <label or key> (<url or path>) on <YYYY-MM-DD>. Context: <newest line>`.
    assert.match(note.text, /^This session edited Example Inventory Tracker \(https:\/\/docs\.example\.com\//);
    assert.match(note.text, / on 2026-12-08\. Context: update the numbers Tuesday tab \| updated the Tuesday tab numbers$/);
    assert.equal(note.summary, note.text, 'the renderer and the verifier read the SAME text');
    // The ledger row genuinely matched the prompt: the store was asked with the caller's own session.
    assert.equal(store.calls.length, 1);
    assert.deepEqual(store.calls[0].args.sessionIds, [SESSION]);
    assert.equal(store.calls[0].args.query, PROMPT);
  });

  it('a row of ANOTHER session is never a candidate, even when the store hands one over', () => {
    const store = {
      calls: [],
      searchArtifacts(db, args) { // a hostile/loose store that ignores the sessionIds filter
        store.calls.push(args);
        return [ledgerRow({ session_id: OTHER_SESSION, artifact_key: 'gdoc:OTHERDOCID0002' }), ledgerRow()];
      },
    };
    const out = candidates.sessionArtifactCandidates({ sessionId: SESSION, query: PROMPT, store, openDb: () => ({}) });
    assert.deepEqual(out.map((note) => note.id), [`sa:${SESSION}:${DOC_KEY}`]);
    for (const note of out) assert.ok(!note.text.includes(OTHER_SESSION));
  });

  it('the flag OFF removes the leg entirely — the store is never even asked', () => {
    const store = storeDouble([ledgerRow()]);
    withFlag('0', () => {
      assert.deepEqual(
        candidates.sessionArtifactCandidates({ sessionId: SESSION, query: PROMPT, store, openDb: () => ({}) }),
        [],
      );
    });
    assert.equal(store.calls.length, 0, 'a disabled leg does no ledger read at all');
    assert.equal(candidates.sessionArtifactsRecallEnabled(), true, 'the source default is ON');
    withFlag(undefined, () => assert.equal(candidates.sessionArtifactsRecallEnabled(), true));
    withFlag('1', () => assert.equal(candidates.sessionArtifactsRecallEnabled(), true));
  });

  it('no match on any search is NO candidate (the full listing is a different surface)', () => {
    const store = storeDouble([]);
    const out = candidates.sessionArtifactCandidates({ sessionId: SESSION, query: PROMPT, store, openDb: () => ({}) });
    assert.deepEqual(out, []);
  });

  it('an unreadable ledger, a store with no read API, and an unresolved session/db all answer []', () => {
    // A store that throws — the store's ensure is a no-op when the table exists and throws
    // SQLITE_READONLY when the CTM ledger has never created it; both answer "no rows".
    const throwing = { searchArtifacts() { throw Object.assign(new Error('readonly'), { code: 'SQLITE_READONLY' }); } };
    assert.deepEqual(candidates.sessionArtifactCandidates({ sessionId: SESSION, query: PROMPT, store: throwing, openDb: () => ({}) }), []);
    // A resolved module that is not a store at all.
    assert.deepEqual(candidates.sessionArtifactCandidates({ sessionId: SESSION, query: PROMPT, store: {}, openDb: () => ({}) }), []);
    // No session id, no query, and no readable CTM handle (the read refused, or the ledger is absent).
    assert.deepEqual(candidates.sessionArtifactCandidates({ sessionId: '', query: PROMPT, store: storeDouble([ledgerRow()]), openDb: () => ({}) }), []);
    assert.deepEqual(candidates.sessionArtifactCandidates({ sessionId: SESSION, query: '   ', store: storeDouble([ledgerRow()]), openDb: () => ({}) }), []);
    assert.deepEqual(candidates.sessionArtifactCandidates({ sessionId: SESSION, query: PROMPT, store: storeDouble([ledgerRow()]), openDb: () => null }), []);
    assert.deepEqual(candidates.sessionArtifactCandidates({ sessionId: SESSION, query: PROMPT, store: null, openDb: () => null }), []);
  });

  it('the planner queries widen the search and each candidate carries its own retrieval provenance', () => {
    const prRow = ledgerRow({
      artifact_key: 'github-pr:examplecorp/example-repo#7',
      kind: 'github-pr',
      url: 'https://github.example.com/examplecorp/example-repo/pull/7',
      action: 'created',
      labels_json: '["Add inventory audit tab"]',
      last_seen_ms: Date.parse('2026-12-09T08:00:00.000Z'),
    });
    const calls = [];
    const store = {
      searchArtifacts(db, args) { calls.push(args.query); return args.query === PROMPT ? [ledgerRow()] : [prRow]; },
    };
    const out = candidates.sessionArtifactCandidates({
      sessionId: SESSION, query: PROMPT, queries: ['inventory audit tab'], store, openDb: () => ({}),
    });
    assert.deepEqual(calls, [PROMPT, 'inventory audit tab']);
    // Search order: the lexical prompt's own match first (query_index null = the lexical leg), then the
    // planner's query (index 0), each with its 1-based position. The query TEXT never crosses.
    assert.deepEqual(out.map((note) => note.recall_provenance), [
      { leg: 'session_artifacts', query_index: null, query: null, query_rank: 1 },
      { leg: 'session_artifacts', query_index: 0, query: null, query_rank: 2 },
    ]);
    assert.deepEqual(out.map((note) => note.id), [`sa:${SESSION}:${DOC_KEY}`, `sa:${SESSION}:github-pr:examplecorp/example-repo#7`]);
    assert.equal(candidates.CANDIDATE_LEG, 'session_artifacts');
  });

  it('a missing label falls back to the key, a malformed labels_json never throws, and the context is capped', () => {
    const out = candidates.sessionArtifactCandidates({
      sessionId: SESSION,
      query: PROMPT,
      store: storeDouble([ledgerRow({ labels_json: '{not json', context: `old | line\n${'y'.repeat(400)} | tail` })]),
      openDb: () => ({}),
    });
    assert.equal(out.length, 1);
    assert.match(out[0].text, new RegExp(`^This session edited ${DOC_KEY} \\(`));
    assert.equal(out[0].text.split('Context: ')[1].length, candidates.MAX_CONTEXT_CHARS);
    // A row with no key at all is dropped, never rendered bare.
    assert.deepEqual(candidates.sessionArtifactCandidates({
      sessionId: SESSION, query: PROMPT, store: storeDouble([ledgerRow({ artifact_key: '' })]), openDb: () => ({}),
    }), []);
  });

  it('the candidate cap bounds one turn (never an inventory dump)', () => {
    const rows = Array.from({ length: 9 }, (unused, index) => ledgerRow({ artifact_key: `gdoc:EXAMPLEDOCID000${index}`, labels_json: '[]', context: '' }));
    const out = candidates.sessionArtifactCandidates({ sessionId: SESSION, query: PROMPT, store: storeDouble(rows), openDb: () => ({}) });
    assert.equal(out.length, candidates.MAX_CANDIDATES);
  });
});

// ── the leg inside recallAgentMemory ─────────────────────────────────────────────────────────────
//
// The REAL brain store (cloneDb) runs the rest of recall; the leg module is stubbed in `require.cache`
// BEFORE recall is exercised, so this file proves the MERGE (scope gate, cap, provenance, rank) with no
// dependency on a CTM checkout being linked into this package. The candidate module itself is covered
// above; the REAL CTM store/ledger is covered in the CTM-side test.

let tmpDir = null;
let brainDb = null;
const STUB_NOTES = { sessionArtifactCandidates: () => [], MAX_CANDIDATES: 5 };
const CANDIDATE_MODULE_PATH = require.resolve('../memory/session-artifacts-candidates');

describe('recallAgentMemory carries the session-artifacts leg into its candidate window', () => {
  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-recall-session-artifacts-'));
    brainDb = cloneDb(tmpDir);
    require.cache[CANDIDATE_MODULE_PATH] = {
      id: CANDIDATE_MODULE_PATH, filename: CANDIDATE_MODULE_PATH, loaded: true, exports: STUB_NOTES,
    };
  });

  after(() => {
    delete require.cache[CANDIDATE_MODULE_PATH];
    try { if (brainDb && typeof brainDb.close === 'function') brainDb.close(); } catch { /* expected: the fixture handle may already be closed */ }
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* expected: a temp fixture dir */ }
  });

  beforeEach(() => { STUB_NOTES.sessionArtifactCandidates = () => []; });

  const legNote = () => ({
    id: `sa:${SESSION}:${DOC_KEY}`,
    revision: 1, status: 'active', kind: 'session_artifact', title: 'Session artifacts',
    summary: 'fixture artifact note', text: 'fixture artifact note',
    why: null, how_to_apply: null, scope: null, sources: [], provenance: null,
    recall_provenance: { leg: 'session_artifacts', query_index: null, query: null, query_rank: 1 },
  });

  const recall = (identity, extra = {}) => require('../brain/agent-memory-recall').recallAgentMemory({
    query: PROMPT, limit: 10, identity, ...extra,
  });

  it('an automatic caller gets the leg candidate back in `notes`, ranked first', async () => {
    STUB_NOTES.sessionArtifactCandidates = () => [legNote()];
    const result = await recall({ session_id: SESSION, surface: 'automatic', allow_global: true });
    assert.deepEqual(result.notes.map((entry) => entry.id), [`sa:${SESSION}:${DOC_KEY}`]);
    assert.equal(result.notes[0].rank, 1, 'rank is the returned position, assigned by recall itself');
    assert.deepEqual(result.notes[0].recall_provenance, { leg: 'session_artifacts', query_index: null, query: null, query_rank: 1 });
    assert.equal(result.status, 'ok');
  });

  it('the leg is asked for the CALLER session only, with the caller prompt and the planner queries', async () => {
    const calls = [];
    STUB_NOTES.sessionArtifactCandidates = (args) => { calls.push(args); return []; };
    await recall({ session_id: SESSION, surface: 'automatic', allow_global: true }, {});
    assert.equal(calls.length, 1);
    assert.equal(calls[0].sessionId, SESSION);
    assert.equal(calls[0].query, PROMPT);
    assert.equal(calls[0].queries, null, 'a lexical-only turn asks with no planner queries');
    calls.length = 0;
    await recall({ session_id: SESSION, surface: 'automatic', allow_global: true }, { queries: ['inventory audit tab'] });
    assert.deepEqual(calls[0].queries, ['inventory audit tab']);
  });

  it('a leg candidate the caller was already handed is not re-offered (the no-repeat window)', async () => {
    STUB_NOTES.sessionArtifactCandidates = () => [legNote()];
    const again = await require('../brain/agent-memory-recall').recallAgentMemory({
      query: PROMPT, limit: 10, identity: { session_id: SESSION, surface: 'automatic', allow_global: true },
      excludeIds: [`sa:${SESSION}:${DOC_KEY}`],
    });
    assert.deepEqual(again.notes, []);
  });

  it('an explicit/unlabelled caller and the HOME box of a read-through never run the leg', async () => {
    const calls = [];
    STUB_NOTES.sessionArtifactCandidates = (args) => { calls.push(args); return [legNote()]; };
    const explicit = await recall({ session_id: SESSION, allow_global: true });
    assert.deepEqual(explicit.notes, []);
    const home = await recall({ session_id: SESSION, surface: 'automatic', remote_caller: true, allow_global: true });
    assert.deepEqual(home.notes, []);
    assert.equal(calls.length, 0, 'a leg that may not answer is never asked, so it cannot read another box data');
  });

  it('a leg that throws costs the recall nothing (its candidates, never the turn)', async () => {
    STUB_NOTES.sessionArtifactCandidates = () => { throw Object.assign(new Error('ledger gone'), { code: 'SQLITE_ERROR' }); };
    const result = await recall({ session_id: SESSION, surface: 'automatic', allow_global: true });
    assert.equal(result.notes.length, 0);
    assert.ok(result.status === 'empty' || result.status === 'degraded', result.status);
  });
});

// ── the candidate through the SAME verifier ──────────────────────────────────────────────────────
//
// The existing recall tests' own seam: a stubbed local store returning the candidate, the real
// verifier module behind a stubbed completion (one positional label per candidate, the verifier's own
// answer schema) and a stubbed brief. A `sa:` candidate must be graded exactly like any other note.

describe('executeRecall grades a session-artifacts candidate like any other note (the verifier seam)', () => {
  const frozenClock = () => 1_000_000; // no real sleep, no scheduler-widened stage timing
  const exposition = { memoryTelemetry: { surface: 'automatic' } };

  function makeDeps() {
    return {
      ctmContextClient: {
        agentMemoryScope: async () => ({
          ok: true, session_id: SESSION, provider_session_id: `${SESSION}-provider`,
          repository_id: '/repo/fixture/session-artifacts', process_generation: 1, client: 'claude',
        }),
      },
      recall: {
        recallAgentMemory: async () => ({
          status: 'ok',
          notes: [{
            id: `sa:${SESSION}:${DOC_KEY}`,
            revision: 1,
            status: 'active',
            kind: 'session_artifact',
            summary: 'fixture artifact note',
            scope: null,
            sources: [],
            recall_provenance: { leg: 'session_artifacts', query_index: null, query: null, query_rank: 1 },
          }],
          diagnostics: [],
          observation: {},
        }),
      },
      briefing: {
        format: ({ notes = [] }) => ({
          text: notes.map((entry) => `NOTE:${entry.id}`).join('\n'),
          included_ids: notes.map((entry) => entry.id),
          omitted_count: 0,
        }),
      },
      now: frozenClock,
      planComplete: async () => ({ content: JSON.stringify({ need_memory: true, queries: ['inventory audit tab'] }) }),
      // The verifier's own answer schema: ONE positional label per candidate, in display order.
      verifyComplete: async () => ({ content: JSON.stringify({ labels: ['relevant'] }) }),
    };
  }

  it('the sa: candidate is graded and delivered, and its label card echoes the sa: id', async () => {
    const out = await tools.executeRecall(
      makeDeps(),
      { parent_agent_session_id: SESSION, query: PROMPT },
      exposition,
    );
    assert.equal(out.status, 'ok');
    assert.deepEqual(out.included_ids, [`sa:${SESSION}:${DOC_KEY}`]);
    assert.equal(out.observation.candidate_count, 1, 'the candidate entered the verifier');
    assert.deepEqual(out.verifier_labels, [{ id: `sa:${SESSION}:${DOC_KEY}`, label: 'relevant' }]);
  });

  it('the same candidate the verifier calls irrelevant is withheld, and the turn is honestly empty', async () => {
    const deps = makeDeps();
    deps.verifyComplete = async () => ({ content: JSON.stringify({ labels: ['irrelevant'] }) });
    const out = await tools.executeRecall(deps, { parent_agent_session_id: SESSION, query: PROMPT }, exposition);
    assert.equal(out.status, 'empty');
    assert.deepEqual(out.included_ids, []);
    assert.equal(out.reason, 'verifier_withheld');
    assert.equal(out.observation.empty_reason, 'verifier_withheld');
  });
});
