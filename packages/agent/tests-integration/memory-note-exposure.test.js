'use strict';

// The memory-usage-followup report's
// "exposure counters": WHAT RECALL RETURNED, and how often one note
// repeats inside one session.
//
//   * The counters: the same note+revision twice in ONE session is returned=2 /
//     repeat_returned=1; the same note in two sessions is 2 / 0; a new revision is a first return;
//     a surface or proof outside the closed list is dropped and counted NOWHERE, never thrown.
//   * The recall path itself writes nothing — the counts live in process memory and land only
//     with the 60 s usage flush — proved with a write spy over a real `recallAgentMemory` run and over
//     the CHAT surface's recording site, `chat/phases/prepare-run.js` (the main process that owns the
//     flusher, not the brain-owner worker that writes the recall log).
//   * The table is HOST-LOCAL: in no replication list, under no capture trigger, and refused by
//     the replicated-row reader even when a caller names it by hand.
//   * The report's exposure section on a temp brain: notes returned at least once, the top-10
//     share, the repeat share, active eligible notes never returned, and the split by proof — and
//     'not recorded' (never 0) on a brain that has no such table.
//   * The recall TOTALS come from `mcp_tool_outcomes`; the CTM attempt-row section is a SAMPLE.
//
// MIGRATION STATUS. brain/mcp-usage-schema.js exports `ensureMemoryNoteExposureSchema`, and ladder
// version 116 is registered (MIGRATIONS[116] + its SCHEMA_INVARIANTS row) with the release-schema
// manifests bumped. This file still creates the table with the SAME function the ladder calls, so the
// counters, the store writer and the report are proved against the real DDL regardless.
//
// Everything runs over the sanctioned isolated-brain fixture (tests/helpers/temp-brain-db.js `cloneDb`)
// with stubbed embeddings: no live data dir, no port, no sleep, no network. Every id, repository id and
// session id in here is invented.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const brain = require('../brain');
const { cloneDb } = require('../tests/helpers/temp-brain-db');
const embeddings = require('../embeddings');
const usage = require('../lib/mcp-usage');
const createMcpUsageStoreModule = require('../brain/mcp-usage-store');
const { ensureMemoryNoteExposureSchema } = require('../brain/mcp-usage-schema');
const { memoryNoteProof } = require('../brain/knowledge-search');
const { recallAgentMemory } = require('../brain/agent-memory-recall');
const { REPLICATED_TABLES, CLOCK_SEED_ORDER, readReplicatedRow } = require('../brain/brain-sync-store');
const { SECTIONS, buildReport, renderText } = require('../bin/memory-usage-report');

const TABLE = 'memory_note_exposure';

// ── invented identities only ──────────────────────────────────────────────────────────────────────
const HEX = (char) => char.repeat(64);
const PORTABLE = `memory-repository:v1:${HEX('a')}`;
const REVISION = HEX('c');
const LOCAL = 'inst-wp7-local';
const FOREIGN = 'inst-wp7-foreign';
const SESSION = 'ctm-session-wp7-a';
const OTHER_SESSION = 'ctm-session-wp7-b';
const QUERY = 'zebra stripes';
const BODY = 'Rule: zebra stripes are recorded in the release lane.';
const SUMMARY = `${QUERY} derived document`;
const RECALLED_ID = 'knowledge:wp7-note-recalled';
const AGENT_ID = 'knowledge:wp7-note-agent';
const LOCAL_ID = 'knowledge:wp7-note-local';
const NOTE_A = 'knowledge:wp7-note-alpha';
const NOTE_B = 'knowledge:wp7-note-bravo';
const NOTE_C = 'knowledge:wp7-note-charlie';
const NOTE_D = 'knowledge:wp7-note-delta';
const NOTE_E = 'knowledge:wp7-note-echo';

const STUBBED = ['isAvailable', 'getEmbeddingModel', 'getModelConfig', 'computeEmbedding', 'batchComputeEmbeddings',
  'searchSimilarKnowledge', 'hasEmbedding', 'storeEmbedding', 'storeEmbeddingsBatch', 'getEmbeddingProviderHealth'];

let tmpDir = null;
let db = null;
let telemetry = null;
let store = null;
const saved = {};
let savedEmbeddedFlag;

function stubEmbeddings() {
  embeddings.isAvailable = () => false;
  embeddings.getEmbeddingModel = () => 'stub-model';
  embeddings.getModelConfig = () => ({ provider: 'stub', name: 'stub-model', key: 'stub', dimensions: 3 });
  embeddings.getEmbeddingProviderHealth = () => ({ disabled: false });
  embeddings.computeEmbedding = async () => null;
  embeddings.batchComputeEmbeddings = async (texts) => texts.map(() => null);
  embeddings.searchSimilarKnowledge = () => [];
  embeddings.hasEmbedding = () => false;
  embeddings.storeEmbedding = async () => {};
  embeddings.storeEmbeddingsBatch = async () => ({ stored: 0, skipped: 0, failedEntityIds: [] });
}

// ── fixtures ──────────────────────────────────────────────────────────────────────────────────────
const setIdentity = (value) => db.prepare(`INSERT INTO brain_local_identity (id, instance_id) VALUES (1, ?)
  ON CONFLICT(id) DO UPDATE SET instance_id = excluded.instance_id`).run(value);
const setOrigin = (id, origin) => db.prepare("UPDATE brain_row_clock SET origin_instance_id = ? WHERE table_name = 'knowledge' AND row_id = ?")
  .run(origin, id);

function insertKnowledge(id, { method = 'memory-file', status = 'active', object = SUMMARY } = {}) {
  db.prepare(`INSERT INTO knowledge (id, category, subject, predicate, object, confidence, first_seen, last_confirmed, status, extraction_method, metadata_json, source_memory_ids)
    VALUES (?, 'work', 'Owner', 'recall', ?, 0.5, '2026-05-01T00:00:00Z', '2026-05-01T00:00:00Z', ?, ?, ?, '[]')`)
    .run(id, object, status, method, JSON.stringify({}));
}

// The metadata a machine that PROVED a memory file writes (`native_proof`, admitted as a
// stamped replica): the portable repository id it registered and the revision it hashed.
const stampedMeta = () => ({
  source: 'claude-memory',
  source_id: `wp7/${RECALLED_ID}.md`,
  file: '/srv/memory/wp7/wp7.md',
  type: 'project',
  source_summary: SUMMARY,
  content_sha: REVISION,
  source_revision: REVISION,
  body: BODY,
  native_proof: { memory_repository_id: PORTABLE, revision: REVISION },
});

// A native row whose FILE lives on another machine (the origin ledger calls it foreign), so the
// dispatcher admits it through the STAMPED branch and no file is ever opened here.
function seedForeignStamped(id) {
  insertKnowledge(id);
  db.prepare('UPDATE knowledge SET metadata_json = ? WHERE id = ?').run(JSON.stringify(stampedMeta()), id);
  setOrigin(id, FOREIGN);
}

// The recall identity lib/agent-memory-tools.js composes, plus the surface it reads.
const recallIdentity = (surface, over = {}) => ({
  session_id: SESSION,
  repository_id: null,
  memory_repository_id: PORTABLE,
  allow_global: false,
  native_memory: null,
  surface,
  ...over,
});

const countExposureRows = (where = '', params = []) => Number(
  db.prepare(`SELECT COUNT(*) AS n FROM ${TABLE} ${where}`).get(...params).n,
) || 0;
const storedRow = (noteId) => db.prepare(`SELECT * FROM ${TABLE} WHERE note_id = ?`).get(noteId);
function clearExposure() {
  db.prepare(`DELETE FROM ${TABLE}`).run();
}
function clearKnowledge() {
  db.prepare('DELETE FROM knowledge').run();
  db.prepare("DELETE FROM brain_row_clock WHERE table_name = 'knowledge'").run();
  db.prepare('DELETE FROM knowledge_recall').run();
}

// The write spy: `prepare`/`exec` are shadowed on the handle and every non-read statement is
// recorded. It proves the recall path issued no write, not merely that the table is still empty.
function spyOnWrites(handle) {
  const writes = [];
  const ownPrepare = Object.prototype.hasOwnProperty.call(handle, 'prepare') ? handle.prepare : null;
  const ownExec = Object.prototype.hasOwnProperty.call(handle, 'exec') ? handle.exec : null;
  const realPrepare = handle.prepare.bind(handle);
  const realExec = handle.exec.bind(handle);
  const isWrite = (sql) => !/^\s*(SELECT|WITH|PRAGMA|EXPLAIN)\b/i.test(String(sql));
  handle.prepare = (sql) => {
    if (isWrite(sql)) writes.push(String(sql));
    return realPrepare(sql);
  };
  handle.exec = (sql) => {
    writes.push(String(sql));
    return realExec(sql);
  };
  return {
    writes,
    restore() {
      if (ownPrepare) handle.prepare = ownPrepare; else delete handle.prepare;
      if (ownExec) handle.exec = ownExec; else delete handle.exec;
    },
  };
}

describe('memory-note exposure counters', () => {
  before(() => {
    savedEmbeddedFlag = process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM;
    process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = '1';
    for (const key of STUBBED) saved[key] = embeddings[key];
    stubEmbeddings();

    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-exposure-'));
    db = cloneDb(tmpDir, { brainModule: brain });
    brain.setOwner('name', 'Test Owner');
    setIdentity(LOCAL);
    // The ladder step it adds (see the header): the SAME function migration 116 will call.
    ensureMemoryNoteExposureSchema(db);

    store = createMcpUsageStoreModule({ getDb: () => db });
    usage.setUsageWriter((rows, outcomeRows, memberRows, exposureRows) => (
      store.upsertMcpToolUsage(rows, outcomeRows, memberRows, exposureRows)
    ));

    // A CTM telemetry database with ONE recorded prompt attempt, for the sample label.
    const telemetryPath = path.join(tmpDir, 'telemetry.db');
    telemetry = new (require('better-sqlite3'))(telemetryPath);
    telemetry.exec('CREATE TABLE session_diagnostics (id INTEGER PRIMARY KEY AUTOINCREMENT, event TEXT, created_at TEXT, details_json TEXT)');
    telemetry.prepare('INSERT INTO session_diagnostics (event, created_at, details_json) VALUES (?, ?, ?)')
      .run('agent-memory-attempt', `${usage.utcDay()}T10:00:00Z`,
        JSON.stringify({ status: 'ok', reason: null, client: 'ctm', elapsed_ms: 12 }));
  });

  after(() => {
    if (savedEmbeddedFlag === undefined) delete process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM;
    else process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = savedEmbeddedFlag;
    for (const key of STUBBED) embeddings[key] = saved[key];
    usage.setUsageWriter(null);
    usage.resetExposureState();
    try { telemetry.close(); } catch { /* expected: nothing left to release */ }
    try { brain.closeDb(); } catch { /* expected: the handle may already be closed */ }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // ──────────────────────────────────────────────────────────────────────────────────────────────
  it('one note+revision twice in a session is one repeat; two sessions are none', async () => {
    clearExposure();
    usage.resetExposureState();
    const noteA = { id: NOTE_A, revision: 1, proof: 'agent' };
    assert.equal(usage.noteMemoryExposure({ surface: 'automatic', sessionId: SESSION, notes: [noteA] }), 1);
    assert.equal(usage.noteMemoryExposure({ surface: 'automatic', sessionId: SESSION, notes: [noteA] }), 1);
    const first = usage.peekExposureDeltas();
    assert.equal(first.length, 1);
    assert.equal(first[0].note_id, NOTE_A);
    assert.equal(first[0].surface, 'automatic');
    assert.equal(first[0].proof, 'agent');
    assert.equal(first[0].day, usage.utcDay());
    assert.equal(first[0].returned, 2);
    assert.equal(first[0].repeat_returned, 1);

    // The SAME note in a DIFFERENT session is a first return, not a repeat: the repeat is scoped to
    // one session, and the note is a different note (NOTE_B) so the counters cannot be confused.
    const noteB = { id: NOTE_B, revision: 1, proof: 'agent' };
    usage.noteMemoryExposure({ surface: 'automatic', sessionId: SESSION, notes: [noteB] });
    usage.noteMemoryExposure({ surface: 'automatic', sessionId: OTHER_SESSION, notes: [noteB] });
    const bravo = usage.peekExposureDeltas().find((row) => row.note_id === NOTE_B);
    assert.equal(bravo.returned, 2);
    assert.equal(bravo.repeat_returned, 0);

    // A NEW revision of a note this session already saw is a first return too.
    usage.noteMemoryExposure({ surface: 'automatic', sessionId: SESSION, notes: [{ id: NOTE_A, revision: 2, proof: 'agent' }] });
    assert.equal(usage.peekExposureDeltas().find((row) => row.note_id === NOTE_A).returned, 3);
    assert.equal(usage.peekExposureDeltas().find((row) => row.note_id === NOTE_A).repeat_returned, 1);

    // Nothing is in the table until the flush, and the flush writes the accumulated deltas.
    assert.equal(countExposureRows(), 0);
    await usage.flushNow();
    const row = storedRow(NOTE_A);
    assert.equal(row.day, usage.utcDay());
    assert.equal(row.surface, 'automatic');
    assert.equal(row.proof, 'agent');
    assert.equal(row.returned, 3);
    assert.equal(row.repeat_returned, 1);
    assert.match(String(row.last_returned_at), /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);
    // A second flush of the SAME (day, surface, note, proof) ADDS to the stored row.
    usage.noteMemoryExposure({ surface: 'automatic', sessionId: SESSION, notes: [{ id: NOTE_A, revision: 1, proof: 'agent' }] });
    await usage.flushNow();
    assert.equal(storedRow(NOTE_A).returned, 4);
    assert.equal(storedRow(NOTE_A).repeat_returned, 2);
  });

  it('a surface or proof outside the closed list is dropped and counted nowhere', () => {
    usage.resetExposureState();
    // An untaught surface ('mcp' is the knowledge-search caller's label, not one of the three)...
    assert.equal(usage.noteMemoryExposure({ surface: 'mcp', sessionId: SESSION, notes: [{ id: NOTE_A, revision: 1, proof: 'agent' }] }), 0);
    // ...an untaught proof, an id that is not a name, and a note that is not an object.
    assert.equal(usage.noteMemoryExposure({ surface: 'automatic', sessionId: SESSION, notes: [{ id: NOTE_A, revision: 1, proof: 'guess' }] }), 0);
    assert.equal(usage.noteMemoryExposure({
      surface: 'automatic',
      sessionId: SESSION,
      notes: [{ id: '', revision: 1, proof: 'agent' }, { revision: 1, proof: 'agent' }, null],
    }), 0);
    assert.deepEqual(usage.peekExposureDeltas(), []);
    // And a malformed call is never a throw: telemetry must not break the recall that produced it.
    assert.doesNotThrow(() => usage.noteMemoryExposure());
    assert.doesNotThrow(() => usage.noteMemoryExposure({ surface: 'automatic', sessionId: SESSION, notes: 'not-a-list' }));
    assert.deepEqual(usage.peekExposureDeltas(), []);
  });

  // ──────────────────────────────────────────────────────────────────────────────────────────────
  it('the automatic recall path writes nothing; the counts land only with the flush', async () => {
    clearExposure();
    clearKnowledge();
    usage.resetExposureState();
    seedForeignStamped(RECALLED_ID);

    const spy = spyOnWrites(db);
    let first = null;
    try {
      first = await recallAgentMemory({ query: QUERY, limit: 5, identity: recallIdentity('automatic') });
    } finally {
      spy.restore();
    }
    assert.equal(first.status, 'ok');
    assert.deepEqual(first.notes.map((note) => note.id), [RECALLED_ID]);
    assert.deepEqual(spy.writes, [], 'the recall path performs no DB write');
    assert.equal(countExposureRows(), 0, 'the counters are not in the table before the flush');

    const delta = usage.peekExposureDeltas();
    assert.equal(delta.length, 1);
    assert.deepEqual(
      { surface: delta[0].surface, note_id: delta[0].note_id, proof: delta[0].proof, returned: delta[0].returned, repeat_returned: delta[0].repeat_returned },
      { surface: 'automatic', note_id: RECALLED_ID, proof: 'stamp', returned: 1, repeat_returned: 0 },
    );

    await usage.flushNow();
    assert.equal(storedRow(RECALLED_ID).returned, 1);
    assert.equal(storedRow(RECALLED_ID).repeat_returned, 0);
    assert.equal(storedRow(RECALLED_ID).proof, 'stamp', 'a foreign-origin row is admitted by its STAMP');

    // The SAME note returned again in the SAME session is the repeat being counted.
    const again = await recallAgentMemory({ query: QUERY, limit: 5, identity: recallIdentity('automatic') });
    assert.deepEqual(again.notes.map((note) => note.id), [RECALLED_ID]);
    await usage.flushNow();
    assert.equal(storedRow(RECALLED_ID).returned, 2);
    assert.equal(storedRow(RECALLED_ID).repeat_returned, 1);
  });

  it('the chat surface counts the notes it injected, in the FLUSHER\'s process, with the proof that admitted each one', async () => {
    clearExposure();
    clearKnowledge();
    usage.resetExposureState();
    seedForeignStamped(RECALLED_ID);
    insertKnowledge(AGENT_ID, { method: 'agent-memory' });

    // The chat surface records the exposure, not `recordKnowledgeRecall`. The recall
    // LOG is written through the brain owner (`ctx.writeBrain`), whose `lib/mcp-usage` module state is a
    // DIFFERENT isolate from the 60 s flusher's — counters recorded there would never flush. So this
    // drives the REAL prepare-run phase: it counts in THIS process, the one that owns the flusher.
    const { prepareChatRunPhase } = require('../chat/phases/prepare-run');
    const writes = [];
    const STOP = new Error('prepare-run reached the provider setup');
    const runState = {};
    const prepareCtx = {
      message: 'How does the Quillfeather service deploy?', routingMessage: 'How does the Quillfeather service deploy?',
      effectiveCwd: null, opts: {}, intent: 'direct_action', channel: 'ctm', sessionId: SESSION, queryTopics: [],
      runState, timings: {}, chat: { _lastExpiry: Date.now() },
      _resolveChatPromptCapabilities: async () => ({ resolution: {}, context: '', workflowMatch: null }),
      _missingRequestedSkills: () => [], _formatMissingSkillReply: () => '', _requestedSkillProgressEvents: () => [],
      // The envelope the read worker would return: the ids the prompt injected, nothing else.
      readApi: async () => ({ text: '', stable: '', knowledge: [{ id: RECALLED_ID }, { id: AGENT_ID }], sources: [] }),
      readBrain: async () => [], rowToChatMessage: (r) => r, normalizeContextMessagesForChat: () => [],
      buildArtifactContext: () => null, buildConversationRuntime: () => ({ frame: null, validators: [] }),
      buildConversationFramePrompt: () => '', recordSessionFrame() {},
      shouldUseLocationForMessage: () => false, isCurrentLocationQuestion: () => false, isWeatherQuestion: () => false, isCodeReviewRequest: () => false,
      providerAvailability: { getConfiguredProviders: () => [], isAnyProviderAvailable: () => true },
      writeBrain: async (name, args) => { writes.push([name, args]); return 0; },
      errorSink: { report() {} },
      buildResponseLanguagePolicy: () => '',
      getDefaultProviderType() { throw STOP; }, // everything before the provider setup has run
    };
    await assert.rejects(() => prepareChatRunPhase(prepareCtx), (err) => err === STOP);

    // The usage log still goes through the owner, exactly as before...
    const recall = writes.find(([name]) => name === 'recordKnowledgeRecall');
    assert.ok(recall, 'recordKnowledgeRecall was written through the owner');
    // ...and the exposure counters are in THIS process's memory (the flusher's), one read for the
    // proof and NO write.
    assert.equal(countExposureRows(), 0);
    const byId = new Map(usage.peekExposureDeltas().map((row) => [row.note_id, row]));
    assert.equal(byId.get(RECALLED_ID).proof, 'stamp');
    assert.equal(byId.get(AGENT_ID).proof, 'agent');
    assert.equal(byId.get(RECALLED_ID).surface, 'chat');

    // ...and the SAME writer the flusher calls persists them (the "reaches the writer" half).
    await usage.flushNow();
    assert.equal(countExposureRows(), 2);
    assert.equal(storedRow(RECALLED_ID).proof, 'stamp');
    assert.equal(storedRow(AGENT_ID).proof, 'agent');
  });

  it('the daemon flusher forwards the exposure delta as its FOURTH array', async () => {
    // The production wiring: agent.js hands `startMcpUsageShutdown` the real brainWrite bridge, and
    // this process's 60 s flusher is the ONLY caller lib/mcp-usage.js ever makes. A flusher that
    // dropped the fourth argument would still write the other three and silently discard every
    // exposure count (the store's default `[]` makes the omission a no-op, never an error), so this
    // pins the arity of that one call.
    usage.resetExposureState();
    clearExposure();
    const calls = [];
    const shutdown = require('../lib/mcp-usage-shutdown').startMcpUsageShutdown(null, async (...args) => {
      calls.push(args);
      return 0;
    });
    try {
      usage.noteMemoryExposure({ surface: 'automatic', sessionId: SESSION, notes: [{ id: NOTE_A, revision: 1, proof: 'agent' }] });
      await shutdown.flush();
    } finally {
      // Leave the shared module singleton pointed back at the temp-brain store for the other tests.
      usage.setUsageWriter((rows, outcomeRows, memberRows, exposureRows) => (
        store.upsertMcpToolUsage(rows, outcomeRows, memberRows, exposureRows)
      ));
    }
    const write = calls.find((args) => args[0] === 'upsertMcpToolUsage');
    assert.ok(write, 'the canonical owner op was written');
    assert.strictEqual(write.length, 5, 'op + four aggregate arrays');
    const exposureRows = write[4];
    assert.ok(Array.isArray(exposureRows) && exposureRows.length === 1, 'the exposure delta rode the SAME call');
    assert.strictEqual(exposureRows[0].note_id, NOTE_A);
    assert.strictEqual(exposureRows[0].proof, 'agent');
  });

  it('the proof split is the admission path itself (file | stamp | agent)', () => {
    insertKnowledge(LOCAL_ID, { method: 'memory-file' });
    setOrigin(LOCAL_ID, LOCAL);
    assert.equal(memoryNoteProof({ extractionMethod: 'agent-memory', rowId: AGENT_ID, db }), 'agent');
    assert.equal(memoryNoteProof({ extractionMethod: 'memory-file', rowId: RECALLED_ID, db }), 'stamp');
    assert.equal(memoryNoteProof({ extractionMethod: 'memory-file', rowId: LOCAL_ID, db }), 'file');
    // A read served FOR another machine has the stamp, whatever this brain holds.
    assert.equal(memoryNoteProof({ extractionMethod: 'memory-file', rowId: LOCAL_ID, remoteCaller: true, db }), 'stamp');
    assert.equal(memoryNoteProof({}), 'agent');
  });

  // ──────────────────────────────────────────────────────────────────────────────────────────────
  it('the exposure table is host-local — in no replication list, under no capture trigger', () => {
    assert.equal(REPLICATED_TABLES.includes(TABLE), false, 'not a replicated table');
    assert.equal(CLOCK_SEED_ORDER.includes(TABLE), false, 'not a clock-seeded table');
    assert.throws(() => readReplicatedRow(db, TABLE, NOTE_A), /not a replicated table/);
    const captured = db.prepare("SELECT name, tbl_name, sql FROM sqlite_master WHERE type = 'trigger'").all()
      .filter((trigger) => String(trigger.sql || '').includes(TABLE));
    assert.deepEqual(captured, [], 'no replication capture trigger names the table');
  });

  // ──────────────────────────────────────────────────────────────────────────────────────────────
  it('the report prints the window\'s exposure numbers, and never 0 for a table it lacks', async () => {
    clearExposure();
    clearKnowledge();
    usage.resetExposureState();
    const day = usage.utcDay();
    const olderDay = '2026-01-02';
    const at = `${day}T09:00:00.000Z`;
    // Five active eligible notes, four of them in the recall corpus...
    insertKnowledge(NOTE_A, { method: 'memory-file' });
    insertKnowledge(NOTE_B, { method: 'agent-memory' });
    insertKnowledge(NOTE_C, { method: 'memory-file' });
    insertKnowledge(NOTE_D, { method: 'memory-file' });
    // ...and one that is not (a plain extracted note is not recall-eligible).
    insertKnowledge(NOTE_E, { method: 'llm' });
    store.upsertMcpToolUsage([], [], [], [
      { day, surface: 'automatic', note_id: NOTE_A, proof: 'stamp', returned: 5, repeat_returned: 3, last_returned_at: at },
      { day, surface: 'automatic', note_id: NOTE_B, proof: 'agent', returned: 3, repeat_returned: 0, last_returned_at: at },
      { day, surface: 'chat', note_id: NOTE_C, proof: 'file', returned: 2, repeat_returned: 1, last_returned_at: at },
      // Outside the window: it must not move any number above.
      { day: olderDay, surface: 'chat', note_id: NOTE_C, proof: 'file', returned: 9, repeat_returned: 9, last_returned_at: at },
    ]);

    const report = buildReport({ brainDb: db, telemetryDb: telemetry, since: day });
    assert.equal(report.exposure.unavailable, undefined);
    assert.equal(report.exposure.source, TABLE);
    assert.deepEqual(report.exposure.totals, { notes: 3, returned: 10, repeat_returned: 4, repeat_pct: 40 });
    assert.deepEqual(report.exposure.top, { limit: 10, notes: 3, returned: 10, share_pct: 100 });
    assert.deepEqual(report.exposure.top_notes.map((row) => [row.note_id, row.returned, row.repeat_returned]),
      [[NOTE_A, 5, 3], [NOTE_B, 3, 0], [NOTE_C, 2, 1]]);
    assert.deepEqual(report.exposure.by_proof, [
      { proof: 'stamp', notes: 1, returned: 5, repeat_returned: 3, repeat_pct: 60 },
      { proof: 'agent', notes: 1, returned: 3, repeat_returned: 0, repeat_pct: 0 },
      { proof: 'file', notes: 1, returned: 2, repeat_returned: 1, repeat_pct: 50 },
    ]);
    assert.deepEqual(report.exposure.eligible, { active: 4, never_returned: 1, never_returned_pct: 25 });
    assert.match(renderText(report), /^  active eligible notes: 4 never_returned=1 never_returned_pct=25$/m);

    // A brain that has never recorded an exposure says 'not recorded' — never 0, which would read as
    // "recall returned nothing".
    const bare = new (require('better-sqlite3'))(path.join(tmpDir, 'bare-brain.db'));
    try {
      bare.exec('CREATE TABLE knowledge (id TEXT PRIMARY KEY, category TEXT, status TEXT, extraction_method TEXT, last_confirmed TEXT, metadata_json TEXT)');
      const bareReport = buildReport({ brainDb: bare, since: day });
      assert.deepEqual(bareReport.exposure, { unavailable: 'not recorded' });
      assert.match(renderText(bareReport), /^## exposure\n  unavailable: not recorded$/m);
    } finally {
      bare.close();
    }
  });

  it('recall totals come from mcp_tool_outcomes and the CTM attempt rows are a sample', () => {
    const report = buildReport({ brainDb: db, telemetryDb: telemetry, since: usage.utcDay() });
    assert.equal(report.automatic_recall.totals_source, 'mcp_tool_outcomes');
    assert.equal(report.ctm_attempts.sample, true);
    assert.deepEqual(Object.keys(report.automatic_recall.totals),
      ['calls', 'by_outcome', 'ok', 'ok_pct']);

    const text = renderText(report);
    const headers = text.match(/^## .*$/gm) || [];
    assert.deepEqual(headers, SECTIONS.map((name) => `## ${name}`));
    assert.ok(SECTIONS.includes('exposure'), 'the exposure section is part of the report contract');
    assert.match(text, /^  totals_source: mcp_tool_outcomes$/m);
    assert.match(text, /^  sample: true /m);
  });
});
