'use strict';
// @test-inputs: ../lib/storage/session-artifacts-store.js ../lib/migrations/v107-session-artifacts.js ../lib/agent-memory-plan-fields.js ../lib/api/agent-memory.js ../lib/storage/memory-injections-store.js ../lib/migrations/v76-memory-injections.js

// The CTM side of the session-artifacts recall leg.
//
//   * `session_artifacts` is a legal RECALL_LEG, so a delivered `sa:` note's retrieval
//           provenance survives the delivered-record → ledger write. The leg is a CLOSED literal: a
//           near-miss spelling is refused to NULL, never coerced.
//   * The selection ledger row stores the observation's own `empty_reason` (a literal of the
//           closed vocabulary, or NULL) instead of the NULL it hard-coded before.
//   * The REAL `session_artifacts` store — the DDL, the FTS index and the session filter —
//           returns the CALLER's own row for a matching prompt, and never another
//           session's row.
//
// Everything runs against isolated temp sqlite files: no live database is opened, no in-tree path is
// written, and every handle is closed in a `finally`. Synthetic fixtures ONLY.

const { test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const api = require('../lib/api/agent-memory');
const {
  searchArtifacts, listSessionArtifacts, recordArtifactRefs,
} = require('../lib/storage/session-artifacts-store');
const { ensureSessionArtifactsSchema } = require('../lib/migrations/v107-session-artifacts');
const { createMemoryInjectionsStore } = require('../lib/storage/memory-injections-store');
const {
  RECALL_LEGS, EMPTY_REASONS, boundedRecallEntry, boundedRecallProvenance, recallMetaEntry,
} = require('../lib/agent-memory-plan-fields');

afterEach(() => { api._resetForTest(); });

const CALLER = 'sess-fixture-caller';
const OTHER = 'sess-fixture-other';
const DOC_KEY = 'gdoc:EXAMPLEDOCID0001';
const DOC_URL = 'https://docs.example.com/document/d/EXAMPLEDOCID0001/edit';
const LABEL = 'Example Inventory Tracker';
// A synthetic follow-up prompt whose words name no brain row, but two of them name this session's own
// artifact.
const PROMPT = 'redo the inventory audit in a new tab, same format as before';
const D1 = Date.parse('2026-12-05T09:00:00.000Z');
const AT_MS = Date.now();

function withDb(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-session-artifacts-leg-'));
  let db = null;
  try {
    db = new Database(path.join(dir, 'task-manager.db'));
    return fn(db);
  } finally {
    try { if (db) db.close(); } catch { /* expected: a fixture handle is closed exactly once */ }
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// The store + the exact dispatch the production transport performs (the same seam
// tests/memory-injections-plan.test.js and tests-integration/memory-injections-store.test.js use).
function ledgerTransport(db) {
  const store = createMemoryInjectionsStore({ getDb: () => db });
  return (op, payload) => {
    if (op === 'recordMemoryInjection') return store.recordInjection(payload);
    if (op === 'markMemoryInjectionDelivery') return store.markDelivery(payload.receipt_id, payload.outcome, payload.carrier_stage, payload.at_ms);
    return assert.fail(`unexpected injection op ${op}`);
  };
}

// The record the CTM delivery sink receives for one SELECTED receipt (the broker's own field list —
// ids, closed codes, counts and times only).
function selectionRecord(extra = {}) {
  return {
    receipt_id: 'rcpt-sa-1', session_id: CALLER, prompt_id: 'turn-1', client: 'claude',
    outcome: 'selected', carrier_stage: 'selected', job_kind: 'code',
    included_ids: [`sa:${CALLER}:${DOC_KEY}`],
    included_meta: [{ rank: 1, score: null, leg: 'session_artifacts', query_index: null, query_rank: 1 }],
    notice_chars: 64, elapsed_ms: 3, at: AT_MS, ...extra,
  };
}

// ── the closed leg literal ───────────────────────────────────────────────────────────────────────

test('session_artifacts is a RECALL_LEG, and a near-miss spelling is refused', () => {
  assert.equal(Object.isFrozen(RECALL_LEGS), true);
  assert.deepEqual([...RECALL_LEGS], ['planned', 'lexical', 'standing', 'session_artifacts']);
  assert.equal(RECALL_LEGS.filter((leg) => leg === 'session_artifacts').length, 1);
  // The leg bounds through to a ledger entry carrying the position, never the query text.
  assert.deepEqual(
    boundedRecallEntry({ leg: 'session_artifacts', query_index: null, query_rank: 2, query: 'MUST-NOT-CROSS' }),
    { leg: 'session_artifacts', query_index: null, query_rank: 2 },
  );
  // A near-miss spelling is refused to NULL in place — never coerced onto the legal literal.
  assert.deepEqual(
    boundedRecallEntry({ leg: 'session-artifacts', query_index: null, query_rank: 2 }),
    { leg: null, query_index: null, query_rank: 2 },
  );
  assert.deepEqual(
    boundedRecallProvenance([{ leg: 'session_artifacts', query_index: 0, query_rank: 1 }, { leg: 'nope', query_index: -1, query_rank: 0 }]),
    [{ leg: 'session_artifacts', query_index: 0, query_rank: 1 }, null],
  );
  // The broker's per-note meta reads the same three fields.
  assert.deepEqual(
    recallMetaEntry({ rank: 1, score: null, recall_provenance: { leg: 'session_artifacts', query_index: null, query_rank: 1 } }),
    { rank: 1, score: null, leg: 'session_artifacts', query_index: null, query_rank: 1 },
  );
});

test('the CTM delivery sink stores the sa: note leg in provenance_json', async () => {
  await withDb((db) => {
    api.configure({ injectionTransport: ledgerTransport(db) });
    api.reportDeliveryDiagnostic(selectionRecord());
    const row = db.prepare("SELECT note_ids_json, ranks_json, provenance_json FROM memory_injections WHERE arm = 'inject'").get();
    assert.deepEqual(JSON.parse(row.note_ids_json), [`sa:${CALLER}:${DOC_KEY}`]);
    assert.deepEqual(JSON.parse(row.ranks_json), [1]);
    assert.deepEqual(JSON.parse(row.provenance_json), [
      { leg: 'session_artifacts', query_index: null, query_rank: 1 },
    ]);
  });
});

// ── The selection row carries WHY an empty turn was empty ─────────────────────────────────

test('the selection ledger row stores the observation empty_reason, and only a legal literal', async () => {
  await withDb((db) => {
    api.configure({ injectionTransport: ledgerTransport(db) });
    for (const [index, reason] of EMPTY_REASONS.entries()) {
      api.reportDeliveryDiagnostic(selectionRecord({
        receipt_id: `rcpt-reason-${index}`,
        included_ids: [],
        included_meta: [],
        observation: { empty_reason: reason },
      }));
      const row = db.prepare('SELECT empty_reason FROM memory_injections WHERE receipt_id = ?').get(`rcpt-reason-${index}`);
      assert.equal(row.empty_reason, reason, `${reason} round-trips`);
    }
    // A near-miss literal, a non-string and an absent field all stay NULL — never coerced, never invented.
    const cases = [
      { receipt_id: 'rcpt-reason-bad', observation: { empty_reason: 'made_up_reason' } },
      { receipt_id: 'rcpt-reason-num', observation: { empty_reason: 42 } },
      { receipt_id: 'rcpt-reason-none', observation: { candidate_count: 0 } },
      { receipt_id: 'rcpt-reason-null', observation: null },
    ];
    for (const extra of cases) {
      api.reportDeliveryDiagnostic(selectionRecord({ ...extra, included_ids: [], included_meta: [] }));
      const row = db.prepare('SELECT empty_reason FROM memory_injections WHERE receipt_id = ?').get(extra.receipt_id);
      assert.equal(row.empty_reason, null, `${extra.receipt_id} stays NULL`);
    }
    // A DELIVERED row never carries a reason: the tools layer writes the field on the empty status only.
    api.reportDeliveryDiagnostic(selectionRecord({ receipt_id: 'rcpt-delivered' }));
    const delivered = db.prepare('SELECT empty_reason FROM memory_injections WHERE receipt_id = ?').get('rcpt-delivered');
    assert.equal(delivered.empty_reason, null);
  });
});

// ── The REAL store, over a real table ─────────────────────────────────────────────

test('the real store finds the CALLER own row for the prompt and never another session row', async () => {
  await withDb((db) => {
    recordArtifactRefs(db, {
      sessionId: CALLER, turnId: 'turn-1', atMs: D1,
      refs: [{ key: DOC_KEY, kind: 'gdoc', url: DOC_URL, action: 'edited', labels: [LABEL, 'inventory'] }],
      promptText: 'update the inventory tracker', finalText: 'updated the Tuesday tab numbers',
    });
    recordArtifactRefs(db, {
      sessionId: OTHER, turnId: 'turn-1', atMs: D1,
      refs: [{ key: 'gdoc:OTHERDOCID0002', kind: 'gdoc', url: 'https://docs.example.com/document/d/OTHERDOCID0002/edit', action: 'edited', labels: ['Example Inventory Tracker'] }],
      promptText: 'update the inventory tracker', finalText: 'updated it',
    });

    const mine = searchArtifacts(db, { query: PROMPT, limit: 5, sessionIds: [CALLER] });
    assert.equal(mine.length, 1, 'exactly this session own match');
    assert.equal(mine[0].session_id, CALLER);
    assert.equal(mine[0].artifact_key, DOC_KEY);
    assert.equal(typeof mine[0].rank, 'number', 'the row carries the BM25 rank the leg orders by');

    // The live probe's own fault: the prompt shares its words with the OTHER session's row too, so the
    // session filter — not the query — is what keeps the answer scoped. Without it, BOTH match.
    const unfiltered = searchArtifacts(db, { query: PROMPT, limit: 5 });
    assert.deepEqual(new Set(unfiltered.map((row) => row.session_id)), new Set([CALLER, OTHER]));
    const theirs = searchArtifacts(db, { query: PROMPT, limit: 5, sessionIds: [OTHER] });
    assert.deepEqual(theirs.map((row) => row.artifact_key), ['gdoc:OTHERDOCID0002']);
    assert.equal(mine.some((row) => row.session_id !== CALLER), false, 'no other session row rides a caller-scoped search');
    // And the caller's own listing never leaks the other session either.
    assert.deepEqual(listSessionArtifacts(db, { sessionId: CALLER }).map((row) => row.session_id), [CALLER]);

    // A query that matches nothing in the ledger is an honest empty answer, never a listing.
    assert.deepEqual(searchArtifacts(db, { query: 'zwitterion quota telemetry', limit: 5, sessionIds: [CALLER] }), []);
  });
});

test('the read-only handle the agent leg opens answers "no rows" for a ledger that never existed', async () => {
  // The sanctioned direct-read seam opens CTM's DB read-only with `query_only = ON`, and the store's
  // ensure runs on every read. When the table is PRESENT that ensure is a no-op; when the machine never
  // recorded an artifact it is the first statement to notice, and it throws rather than writing — the
  // agent leg's own catch turns that into "no rows", never a failed recall.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-session-artifacts-ro-'));
  const file = path.join(dir, 'task-manager.db');
  let writer = null;
  let reader = null;
  try {
    writer = new Database(file);
    writer.exec('CREATE TABLE example_unrelated (id INTEGER PRIMARY KEY)');
    writer.close();
    writer = null;

    reader = new Database(file, { readonly: true });
    reader.pragma('query_only = ON');
    assert.throws(
      () => searchArtifacts(reader, { query: PROMPT, sessionIds: [CALLER] }),
      (error) => /SQLITE_READONLY|readonly/i.test(String(error && error.code) + String(error && error.message)),
      'the ensure may not create the ledger on a read-only handle',
    );
    // The handle is untouched: nothing was created by the failed read.
    const tables = reader.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'session_artifacts%'").all();
    assert.deepEqual(tables, []);
  } finally {
    try { if (reader) reader.close(); } catch { /* expected: closed exactly once */ }
    try { if (writer) writer.close(); } catch { /* expected: closed exactly once */ }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the store ensure is idempotent on a handle whose ledger is already present', async () => {
  await withDb((db) => {
    ensureSessionArtifactsSchema(db);
    const first = db.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'session_artifacts%' ORDER BY name").all().map((row) => row.name);
    assert.ok(first.includes('session_artifacts'));
    assert.ok(first.includes('session_artifacts_fts'));
    assert.doesNotThrow(() => ensureSessionArtifactsSchema(db));
    assert.deepEqual(
      db.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'session_artifacts%' ORDER BY name").all().map((row) => row.name),
      first,
    );
  });
});
