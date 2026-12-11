'use strict';

// The eligibility twin test: ANY POOL MACHINE CAN RECALL A STAMPED NOTE FOR THE SAME
// REPOSITORY.
//
// A native `memory-file` note can only be PROVEN by the machine that holds its file. The
// machine that proved it therefore records the proof INSIDE the row (`metadata_json.native_proof =
// { memory_repository_id, revision }`) and the stamp replicates. This file owns the READ side:
//
//   * the TWIN TEST — the stamped SQL branch of buildScopeFilterSql and the JS validator
//     (brain/agent-memory-native.js#validateStampedRow), plus the JS twin
//     (knowledge-search.js#rowStampedReplicaEligible), admit EXACTLY the same rows over ten row
//     shapes. Removing the stamp predicate from the SQL branch alone must fail this test;
//   * A portable-id-scoped search returns the replicated stamped note — a different id, or none,
//     does not;
//   * An unstamped (or revision-drifted) replica is not returned and does not occupy a slot, even
//     when sixty of them rank above the one eligible row;
//   * A locally written note is still refused by the LOCAL proof when its file is gone or its
//     recorded hash no longer matches — stamp or no stamp;
//   * A member read (`agent_memory.recall`) carrying `memory_repository_id` returns stamped notes
//     of ANY origin the serving brain holds; without the key it behaves as today;
//   * A malformed `memory_repository_id` is refused by the closed-list check;
//   * The returned text is `metadata_json.body` through the existing projection, and the injected
//     block has the SAME SHAPE as a file-proven note's.
//
// Everything runs over the sanctioned isolated-brain fixture (tests/helpers/temp-brain-db.js cloneDb)
// with stubbed embeddings: no live data dir, no port, no sleep. Every id, repository id and session id
// in here is invented.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const brain = require('../brain');
const { cloneDb } = require('../tests/helpers/temp-brain-db');
const embeddings = require('../embeddings');
const {
  buildScopeFilterSql, rowStampedReplicaEligible, createOriginLedger,
} = require('../brain/knowledge-search');
const nativeReader = require('../brain/agent-memory-native');
const agentMemoryRecall = require('../brain/agent-memory-recall');
const agentMemoryBriefing = require('../context/agent-memory-briefing');
const populationReads = require('../memory/population-storage-reads');
const ingest = require('../loops/ingest');
const ClaudeMemoryAdapter = require('../adapters/claude-memory');

// ── invented identities only ──────────────────────────────────────────────────────────────────────
const HEX = (char) => char.repeat(64);
const PORTABLE = `memory-repository:v1:${HEX('a')}`;
const OTHER_PORTABLE = `memory-repository:v1:${HEX('b')}`;
const REVISION = HEX('c');
const OTHER_REVISION = HEX('d');
const LOCAL = 'inst-stamped-local';
const FOREIGN = 'inst-stamped-foreign';
const SESSION = 'ctm-session-stamped-a';
const REPO = '/srv/git/example.test/stamped/.git';
const NS = 'stamped-ns';
const QUERY = 'zebra stripes';
const BODY = 'Rule: zebra stripes are recorded in the release lane.\n\n**Why:** the lane is the record.';
const SUMMARY = `${QUERY} derived document`;

const STUBBED = ['isAvailable', 'getEmbeddingModel', 'getModelConfig', 'computeEmbedding', 'batchComputeEmbeddings',
  'searchSimilarKnowledge', 'hasEmbedding', 'storeEmbedding', 'storeEmbeddingsBatch', 'getEmbeddingProviderHealth'];

let tmpDir = null;
let db = null;
let claudeRoot = null;
let nativeFile = null;
/** The id of the ONE file-proven row the ingest fixture wrote (never deleted by a test). */
let fixtureId = null;
const saved = {};
let savedEmbeddedFlag;

function stubEmbeddings({ available = false } = {}) {
  embeddings.isAvailable = () => available;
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
function setIdentity(value) {
  db.prepare(`INSERT INTO brain_local_identity (id, instance_id) VALUES (1, ?)
              ON CONFLICT(id) DO UPDATE SET instance_id = excluded.instance_id`).run(value);
}
const setOrigin = (id, origin) => db.prepare("UPDATE brain_row_clock SET origin_instance_id = ? WHERE table_name = 'knowledge' AND row_id = ?").run(origin, id);
const clockOrigin = (id) => {
  const row = db.prepare("SELECT origin_instance_id AS origin FROM brain_row_clock WHERE table_name = 'knowledge' AND row_id = ?").get(id);
  return row ? String(row.origin) : null;
};

// A native `memory-file` row, inserted through the real table (so the capture triggers run exactly as
// they do in production). `rawMetadata` bypasses JSON.stringify for the malformed-metadata shape.
function insertNative(id, metadata, { rawMetadata = null, object = SUMMARY, method = 'memory-file', status = 'active', confidence = 0.5 } = {}) {
  db.prepare(`INSERT INTO knowledge (id, category, subject, predicate, object, confidence, first_seen, last_confirmed, status, extraction_method, metadata_json, source_memory_ids)
    VALUES (?, 'work', 'Owner', 'recall', ?, ?, '2026-05-01T00:00:00Z', '2026-05-01T00:00:00Z', ?, ?, ?, '[]')`)
    .run(id, object, confidence, status, method, rawMetadata == null ? JSON.stringify(metadata) : rawMetadata);
}
const rowOf = (id) => db.prepare('SELECT * FROM knowledge WHERE id = ?').get(id);
const metadataOf = (id) => JSON.parse(rowOf(id).metadata_json);

// The metadata a machine that PROVED the file writes: the note's own declared identity, the revision
// it hashed, and the portable repository id it registered (`stampNativeProofs`).
function stampedMeta(over = {}) {
  const base = {
    source: 'claude-memory',
    source_project: NS,
    source_id: `${NS}/note.md`,
    file: `/srv/memory/${NS}/note.md`,
    type: 'project',
    name: 'note',
    source_summary: SUMMARY,
    content_sha: REVISION,
    source_revision: REVISION,
    body: BODY,
    native_proof: { memory_repository_id: PORTABLE, revision: REVISION },
  };
  const merged = { ...base, ...over };
  for (const key of Object.keys(merged)) if (merged[key] === undefined) delete merged[key];
  return merged;
}

// A caller's resolved scope, as brain/agent-memory-recall.js composes it.
const scopeFor = (over = {}) => ({
  session_id: SESSION,
  repository_id: null,
  memory_repository_id: PORTABLE,
  native_memory: null,
  remote_caller: false,
  ...over,
});

// The read-through identity the RECALL module takes (a LOCAL caller: this box's CTM proved it).
const localIdentity = (over = {}) => ({
  session_id: SESSION,
  repository_id: null,
  memory_repository_id: PORTABLE,
  allow_global: false,
  native_memory: null,
  ...over,
});

const scopedRowIds = (scope, ledger = createOriginLedger(db)) => {
  const filter = buildScopeFilterSql(scope, ledger);
  return db.prepare(`SELECT k.id FROM knowledge k WHERE 1 = 1${filter.sql} ORDER BY k.id`)
    .all(...filter.params).map((row) => row.id);
};
const searchIds = async (scope, limit = 5) => (await brain.searchKnowledge({ query: QUERY, memoryScope: scope, limit, embedding: false }))
  .map((row) => row.id).sort();

/** Delete every ad-hoc row a test inserted, keeping the ingest fixture (and its clock row). */
function clearExtras() {
  db.prepare('DELETE FROM knowledge WHERE id <> ?').run(fixtureId || '');
  db.prepare("DELETE FROM brain_row_clock WHERE table_name = 'knowledge' AND row_id <> ?").run(fixtureId || '');
}

// The binding CTM answers with for this repository: the LOCAL axis the native file proof needs. A
// function, because the temp root does not exist until `before`.
const nativeBinding = () => ({
  version: 1,
  bindings: [{
    source: 'claude-memory', project: NS, namespaces: [NS], repository_id: REPO,
    project_paths: [claudeRoot], roots: [claudeRoot],
  }],
});

describe('the stamped replica read path', () => {
  before(async () => {
    savedEmbeddedFlag = process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM;
    process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = '1';
    for (const key of STUBBED) saved[key] = embeddings[key];
    stubEmbeddings({ available: false });

    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-stamped-'));
    db = cloneDb(tmpDir, { brainModule: brain });
    brain.setOwner('name', 'Test Owner');
    setIdentity(LOCAL);

    // ONE real native note on this disk, imported by the REAL ingest loop, so the assertions
    // are proved against a genuinely file-proven row rather than a hand-built one.
    claudeRoot = fs.realpathSync(fs.mkdirSync(path.join(tmpDir, 'claude'), { recursive: true }) || path.join(tmpDir, 'claude'));
    const memDir = path.join(claudeRoot, 'projects', NS, 'memory');
    fs.mkdirSync(memDir, { recursive: true });
    nativeFile = path.join(memDir, 'note.md');
    fs.writeFileSync(nativeFile, `---\nname: note\ndescription: ${SUMMARY}\nmetadata:\n  type: project\n---\n\n${BODY}\n`);

    await ingest.runOnce([new ClaudeMemoryAdapter({ roots: [path.join(claudeRoot, 'projects')] })], {
      memoryRepositories: async () => ({
        ok: true,
        repositories: [{ memory_repository_id: PORTABLE, repository_id: REPO, native_memory: nativeBinding() }],
      }),
    });
    const proven = db.prepare("SELECT id FROM knowledge WHERE extraction_method = 'memory-file' AND status = 'active'").get();
    assert.ok(proven, 'the ingest fixture wrote a native row');
    fixtureId = proven.id;
    assert.ok(metadataOf(fixtureId).native_proof, 'and the origin machine stamped it');
    assert.equal(clockOrigin(fixtureId), LOCAL, 'the fixture row is LOCAL-origin: this brain holds its file');
  });

  after(() => {
    if (savedEmbeddedFlag === undefined) delete process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM;
    else process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = savedEmbeddedFlag;
    for (const key of STUBBED) embeddings[key] = saved[key];
    try { brain.closeDb(); } catch { /* expected: the handle may already be closed */ }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // ── THE ELIGIBILITY TWIN TEST ───────────────────────────────────────────────────────
  it('the stamped SQL branch and validateStampedRow admit EXACTLY the same rows', () => {
    clearExtras();
    // Ten row shapes. Eight are the twin-test set; the last two guard the branch's own terms (a NON-native
    // row carrying a perfect stamp, and metadata that is not even JSON).
    const shapes = [
      ['shape-stamped', stampedMeta(), true, null],
      ['shape-no-stamp', stampedMeta({ native_proof: undefined }), false, 'stamp_missing'],
      ['shape-foreign-repo', stampedMeta({ native_proof: { memory_repository_id: OTHER_PORTABLE, revision: REVISION } }), false, 'stamp_repository_mismatch'],
      ['shape-revision-drift', stampedMeta({ native_proof: { memory_repository_id: PORTABLE, revision: OTHER_REVISION } }), false, 'stamp_revision_mismatch'],
      ['shape-revision-missing', stampedMeta({ source_revision: undefined }), false, 'stamp_revision_mismatch'],
      // A non-string half is not a stamped name at all: `stamp_missing`, which is the closed reason the
      // SQL branch's `json_type(...) = 'text'` term also expresses.
      ['shape-repo-nonstring', stampedMeta({ native_proof: { memory_repository_id: 42, revision: REVISION } }), false, 'stamp_missing'],
      ['shape-body-empty', stampedMeta({ body: '' }), false, 'body_missing'],
      ['shape-body-truncated', stampedMeta({ body_truncated: true }), false, 'body_missing'],
      ['shape-not-native', stampedMeta(), false, 'stamp_missing'],
      ['shape-bad-json', stampedMeta(), false, 'stamp_missing'],
    ];
    for (const [id, meta] of shapes) {
      insertNative(id, meta, id === 'shape-not-native'
        ? { method: 'agent-memory' }
        : { rawMetadata: id === 'shape-bad-json' ? '{"source":' : null });
    }
    // One row per ORIGIN, so the twin is proved independent of the origin term: a REMOTE caller omits it.
    setOrigin('shape-stamped', FOREIGN);

    const ledger = createOriginLedger(db);
    const scope = scopeFor({ remote_caller: true });
    const sql = buildScopeFilterSql(scope, ledger).sql;
    // The branch under test really is emitted, and it really is the stamped one.
    assert.equal(sql.includes('$.native_proof.memory_repository_id'), true, 'the stamped branch is emitted');
    assert.equal(sql.includes('brain_row_clock'), false, 'a remote caller omits the origin term');

    const rows = db.prepare("SELECT * FROM knowledge WHERE status = 'active'").all();
    const sqlIds = scopedRowIds(scope, ledger);
    const validatorIds = rows.filter((row) => nativeReader.validateStampedRow({ row, context: { memory_repository_id: PORTABLE, remote_caller: true } }).ok)
      .map((row) => row.id).sort();
    const twinIds = rows.filter((row) => rowStampedReplicaEligible(row, scope, ledger)).map((row) => row.id).sort();

    // The ingest fixture is a fully stamped row too (local origin, and this scope is a REMOTE caller's),
    // so it is the control that the branch admits: only the unstamped/drifted shapes are excluded.
    assert.equal(rows.length, shapes.length + 1, 'every shape, plus the ingest fixture');
    assert.deepEqual(validatorIds, sqlIds, 'the SQL branch and validateStampedRow accept exactly the same rows');
    assert.deepEqual(twinIds, sqlIds, 'and so does the JS twin of the SQL branch');
    assert.deepEqual(sqlIds, ['shape-stamped', fixtureId].sort(), 'exactly the fully stamped rows are eligible');
    // …and each refusal is the CLOSED reason the row shape earns (never a bare false).
    for (const [id, , ok, reason] of shapes) {
      if (ok) continue;
      assert.equal(nativeReader.validateStampedRow({ row: rowOf(id), context: { memory_repository_id: PORTABLE, remote_caller: true } }).reason, reason, `${id} refusal reason`);
    }
  });

  it('a LOCAL caller admits a stamped row only when it is KNOWN foreign', () => {
    clearExtras();
    insertNative('local-origin', stampedMeta());
    insertNative('foreign-origin', stampedMeta());
    setOrigin('foreign-origin', FOREIGN);

    const local = scopeFor();
    const ledger = createOriginLedger(db);
    assert.equal(clockOrigin('local-origin'), LOCAL);
    assert.equal(buildScopeFilterSql(local, ledger).sql.includes('brain_row_clock'), true, 'a local caller keeps the origin term');

    // The local-origin row is the ORDINARY native proof's to admit (and here it has no file binding),
    // so the stamped branch never doubles it into eligibility — the ingest fixture beside it is
    // local-origin for the same reason.
    assert.deepEqual(scopedRowIds(local, ledger), ['foreign-origin']);
    // A REMOTE caller omits the origin term — every stamped row the serving brain holds qualifies,
    // whichever machine wrote it (the ingest fixture included).
    assert.deepEqual(scopedRowIds(scopeFor({ remote_caller: true }), ledger),
      [fixtureId, 'foreign-origin', 'local-origin'].sort());
  });

  // ── The portable-id-scoped search ────────────────────────────────────────────────────────
  it('a recall whose scope carries the portable repository id returns the replicated stamped note', async () => {
    clearExtras();
    insertNative('a-replica', stampedMeta());
    setOrigin('a-replica', FOREIGN);

    assert.deepEqual(await searchIds(scopeFor()), ['a-replica'], 'the caller\'s own portable id matches the stamp');
    assert.deepEqual(await searchIds(scopeFor({ memory_repository_id: OTHER_PORTABLE })), [], 'a different portable id does not');
    assert.deepEqual(await searchIds(scopeFor({ memory_repository_id: null })), [], 'and neither does no portable id at all');
    // The portable axis is never aliased to the local one: the LOCAL repository id cannot reach it.
    assert.deepEqual(await searchIds(scopeFor({ memory_repository_id: null, repository_id: REPO })), []);
  });

  // ── No slot for a row that can never be delivered ────────────────────────────────────────
  it('sixty unstamped replicas ranked above one eligible row do not take its slot', async () => {
    clearExtras();
    for (let i = 0; i < 60; i += 1) {
      const id = `b-unstamped-${String(i).padStart(2, '0')}`;
      insertNative(id, stampedMeta({ native_proof: undefined }), { object: QUERY, confidence: 0.99 });
      setOrigin(id, FOREIGN);
    }
    // A revision-drifted replica is the same story: the stamp is not the row's own revision.
    insertNative('b-drifted', stampedMeta({ native_proof: { memory_repository_id: PORTABLE, revision: OTHER_REVISION } }), { object: QUERY, confidence: 0.99 });
    setOrigin('b-drifted', FOREIGN);
    // The ONE eligible row, ranked BELOW all sixty-one by the lexical leg (bm25 prefers the short,
    // exact-match documents above it).
    insertNative('b-eligible', stampedMeta(), {
      object: `${QUERY} ${'and the release lane keeps its own record of the lane '.repeat(6)}`, confidence: 0.6,
    });
    setOrigin('b-eligible', FOREIGN);

    const unfiltered = await brain.searchKnowledge({ query: QUERY, limit: 5, embedding: false });
    assert.equal(unfiltered.some((row) => row.id === 'b-eligible'), false,
      'the sixty-one really do rank above the eligible row (so a post-LIMIT filter would have lost it)');
    assert.deepEqual(await searchIds(scopeFor(), 5), ['b-eligible'], 'the predicate excludes them BEFORE the LIMIT');
  });

  // ── The LOCAL proof still governs locally written notes ──────────────────────────────────
  it('a locally written note is refused when its file is missing or its hash no longer matches — stamp or no stamp', async () => {
    clearExtras();
    const identity = localIdentity({ repository_id: REPO, allow_global: true, native_memory: nativeBinding() });
    const stamped = metadataOf(fixtureId).native_proof;
    assert.ok(stamped, 'the fixture is a stamped local row');

    const before = await agentMemoryRecall.readAgentMemory({ id: fixtureId, identity });
    assert.equal(before.found, true, JSON.stringify(before));
    assert.equal(before.provenance, 'derived-document');

    // (1) The file is gone. The stamp is still on the row, and the row is not rescued by it.
    const text = fs.readFileSync(nativeFile, 'utf8');
    fs.rmSync(nativeFile);
    const missing = await agentMemoryRecall.readAgentMemory({ id: fixtureId, identity });
    assert.equal(missing.found, false, 'a missing file is not a document, whatever the row is stamped with');
    assert.notEqual(missing.status, 'ok');

    // (2) The file is back, but the hash the row recorded no longer matches its source.
    fs.writeFileSync(nativeFile, text);
    db.prepare("UPDATE knowledge SET metadata_json = json_set(metadata_json, '$.source_revision', ?) WHERE id = ?").run(OTHER_REVISION, fixtureId);
    const drifted = await agentMemoryRecall.readAgentMemory({ id: fixtureId, identity });
    assert.equal(drifted.found, false, 'a recorded hash that no longer matches refuses the note');
    assert.notEqual(drifted.status, 'ok');
    // …and the stamp is untouched by all of this: the refusal is the local proof's, not the stamp's.
    assert.deepEqual(metadataOf(fixtureId).native_proof, stamped);

    // Put the fixture back exactly as the ingest loop wrote it.
    db.prepare("UPDATE knowledge SET metadata_json = json_set(metadata_json, '$.source_revision', ?) WHERE id = ?").run(stamped.revision, fixtureId);
    const restored = await agentMemoryRecall.readAgentMemory({ id: fixtureId, identity });
    assert.equal(restored.found, true, 'the fixture is restored for the tests below');
  });

  // ── The member read carries the key ──────────────────────────────────────────────────────
  it('an agent_memory.recall member read with memory_repository_id returns stamped notes of any origin', async () => {
    clearExtras();
    insertNative('d-foreign', stampedMeta());
    setOrigin('d-foreign', FOREIGN);
    insertNative('d-local', stampedMeta());

    const deps = {
      recallAgentMemory: (args) => agentMemoryRecall.recallAgentMemory(args),
    };
    const request = (payload) => ({ v: 1, operation: 'agent_memory.recall', payload });
    const idsOf = (result) => (result.result.notes || []).map((note) => note.id).sort();

    // WITH the key: the serving brain hands back its stamped notes of ANY origin — the replicated one
    // and the local-origin one whose file this machine simply does not need to open.
    const withKey = await populationReads.dispatchPopulationRead(request({
      query: QUERY, limit: 5, session_id: SESSION, repository_id: null, memory_repository_id: PORTABLE, allow_global: false,
    }), deps);
    assert.equal(withKey.ok, true, JSON.stringify(withKey));
    // …including the ingest fixture: it is a stamped note this brain holds, and a request served FOR
    // another machine does not care which origin wrote it.
    assert.deepEqual(idsOf(withKey), ['d-foreign', 'd-local', fixtureId].sort());

    // WITHOUT the key: today's behaviour — no portable axis, so no stamp is trusted and nothing native
    // is returned (the wire carries no local native binding at all).
    const without = await populationReads.dispatchPopulationRead(request({
      query: QUERY, limit: 5, session_id: SESSION, repository_id: null, allow_global: false,
    }), deps);
    assert.equal(without.ok, true, JSON.stringify(without));
    assert.deepEqual(idsOf(without), []);

    // A DIFFERENT repository's key reaches nothing on this serving brain.
    const other = await populationReads.dispatchPopulationRead(request({
      query: QUERY, limit: 5, session_id: SESSION, repository_id: null, memory_repository_id: OTHER_PORTABLE, allow_global: false,
    }), deps);
    assert.deepEqual(idsOf(other), []);
  });

  // ── The closed-list shape check ──────────────────────────────────────────────────────────
  it('a malformed memory_repository_id is refused by the closed-list check', () => {
    const request = (value) => ({
      v: 1, operation: 'agent_memory.recall',
      payload: { query: QUERY, session_id: SESSION, repository_id: null, allow_global: false, ...(value === undefined ? {} : { memory_repository_id: value }) },
    });
    // The three legitimate spellings: absent, null, and the full portable id.
    for (const value of [undefined, null, PORTABLE]) {
      const result = populationReads.validateRequest(request(value));
      assert.equal(result.ok, true, `accepted: ${String(value)}`);
      assert.equal(result.payload.memory_repository_id ?? null, value ?? null, 'the key rides through byte for byte');
    }
    // Everything else is refused — never trimmed, never coerced into a different scope.
    const malformed = [
      'not-a-portable-id',
      '',
      `${PORTABLE} `,
      PORTABLE.toUpperCase(),
      `memory-repository:v1:${HEX('a').slice(0, 63)}`,
      `memory-repository:v2:${HEX('a')}`,
      `memory-repository:v1:${HEX('g')}`,
      42,
      { id: PORTABLE },
      [PORTABLE],
    ];
    for (const value of malformed) {
      const result = populationReads.validateRequest(request(value));
      assert.equal(result.ok, false, `refused: ${JSON.stringify(value)}`);
      assert.equal(result.code, 'population_read_payload_invalid');
      assert.equal(result.field, 'memory_repository_id');
    }
    // The key is not part of any OTHER operation's closed projection.
    const readResult = populationReads.validateRequest({
      v: 1, operation: 'agent_memory.read',
      payload: { id: fixtureId, session_id: SESSION, repository_id: null, allow_global: true, memory_repository_id: PORTABLE },
    });
    assert.equal(readResult.ok, false);
    assert.equal(readResult.code, 'population_read_forbidden_field');
  });

  // ── The same projection, the same block ──────────────────────────────────────────────────
  it('the returned text is metadata_json.body, and the injected block matches a file-proven note', async () => {
    clearExtras();
    // A REPLICA of the fixture row: the same declared identity and content, written by another machine
    // (so the local proof can never run here) and carrying the same stamp.
    const fixtureMeta = metadataOf(fixtureId);
    const replicaMeta = { ...fixtureMeta, native_proof: { memory_repository_id: PORTABLE, revision: fixtureMeta.source_revision } };
    insertNative('f-replica', replicaMeta);
    setOrigin('f-replica', FOREIGN);
    assert.equal(clockOrigin('f-replica'), FOREIGN);

    const nativeIdentity = localIdentity({ repository_id: REPO, allow_global: true, native_memory: nativeBinding() });
    const fileRead = await agentMemoryRecall.readAgentMemory({ id: fixtureId, identity: nativeIdentity });
    const replicaRead = await agentMemoryRecall.readAgentMemory({ id: 'f-replica', identity: localIdentity({ repository_id: REPO, allow_global: true }) });
    assert.equal(fileRead.found, true, JSON.stringify(fileRead));
    assert.equal(replicaRead.found, true, JSON.stringify(replicaRead));

    // (1) The text is the row's OWN metadata body, through the existing projection — never a re-note.
    assert.equal(replicaRead.note.body, metadataOf('f-replica').body, 'the body comes from metadata_json.body');
    assert.equal(replicaRead.note.body, fileRead.note.body, 'and it is the same text the file proves');

    // (2) The two reads are the same SHAPE: the envelope and the note carry identical key sets, so no
    // caller (and no renderer) can tell a replica from a file-proven note by structure.
    assert.deepEqual(Object.keys(replicaRead).sort(), Object.keys(fileRead).sort());
    assert.deepEqual(Object.keys(replicaRead.note).sort(), Object.keys(fileRead.note).sort());
    assert.equal(replicaRead.provenance, fileRead.provenance);
    assert.equal(replicaRead.revision, fileRead.revision);

    // (3) …and the INJECTED BLOCK is byte-identical in shape: the derived-document record renders the
    // same lines, in the same order, for both — only the id and the cited source differ.
    const projections = (await agentMemoryRecall.recallAgentMemory({
      query: QUERY,
      limit: 5,
      identity: localIdentity({ repository_id: REPO, allow_global: true, native_memory: nativeBinding() }),
    })).notes;
    const blocks = new Map();
    for (const note of projections) blocks.set(note.id, agentMemoryBriefing.format({ notes: [note], budget: 8000 }).text);
    assert.equal(blocks.size, 2, `both notes reached the brief: ${JSON.stringify([...blocks.keys()])}`);
    // The normaliser collapses every line that legitimately carries the NOTE'S OWN id: the record's
    // first line, and the `full note:` pointer (added after this test was written — see
    // tests/memory-section-study.test.js, which pins that the pointer names the note's own id), and the
    // cited sources. Everything else must still match line for line, in order.
    const shape = (text) => text.split('\n')
      .map((line) => line
        .replace(/^- \[.*? r\d+\]/, '- [<id> r<n>]')
        .replace(/full note: memda_memory_read id=\S+/, 'full note: memda_memory_read id=<id>')
        .replace(/sources: .*$/, 'sources: <sources>'))
      .join('\n');
    assert.equal(shape(blocks.get('f-replica')), shape(blocks.get(fixtureId)),
      'the replica renders the same block shape as the file-proven note');
  });
});
