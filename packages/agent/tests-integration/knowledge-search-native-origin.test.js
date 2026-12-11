'use strict';

// A native
// `memory-file` row can only be PROVEN on the machine whose native ingest wrote it — the runtime proof
// in brain/agent-memory-native.js needs the raw file on local disk. A row REPLICATED from another
// machine therefore competes for the bounded scoped candidate window and is then refused
// (`binding_path_unproven`), which crowds the bounded candidate window and can leave recall degraded
// for as long as the foreign rows keep arriving. The predicate excludes a row only when it is KNOWN
// to be foreign, BEFORE the LIMIT, and its JS twin makes the same call for the same row.
//
// This file owns the whole contract: the scoped search, the no-identity brain,
// the SQL/JS twin agreement over local/foreign/no-clock rows, the pre-sync-brain guard, and
// the proof that the predicate stays inside the NATIVE branch (a canonical note from another machine
// is untouched — the scope rules and the policy gate are out of scope here).
//
// Fixture policy: real temp brain via the shared `cloneDb` helper (AGENTS.md H-4: one initDb per file, in
// `before`), stubbed embeddings (a scoped query never runs the KNN leg). Every identity in here is
// invented — never a real machine or session id.

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { cloneDb } = require('../tests/helpers/temp-brain-db');
const brain = require('../brain');
const embeddings = require('../embeddings');
const {
  buildScopeFilterSql, rowEligibleForScope, createOriginLedger,
} = require('../brain/knowledge-search');
// The stored-body bound IS the
// raw-file bound, and the import/read path is driven through the production adapter + ingest loop.
const { readNativeMemory, BODY_MAX, RAW_MAX } = require('../brain/agent-memory-native');
const ClaudeMemoryAdapter = require('../adapters/claude-memory');
const { contentSha } = require('../adapters/memory-files-common');
const ingest = require('../loops/ingest');

// Invented identities only.
const LOCAL = 'local-x';
const FOREIGN = 'foreign-y';
const QUERY = 'zebra stripes';
// The caller's trusted binding pair, as brain/agent-memory-recall.js composes it.
const NATIVE = {
  session_id: 'S1',
  repository_id: 'R1',
  native_memory: {
    version: 1,
    bindings: [
      { source: 'claude-memory', project: 'ns-mine', namespaces: ['ns-mine'], repository_id: 'R1', project_paths: ['/repo/app'], roots: ['/home/u/.claude'] },
      { source: 'codex-memory', repository_id: 'R1', project_paths: ['/repo/app'], roots: ['/home/u/.codex'] },
    ],
  },
};
// The ledger a brain with NO origin tables answers: nothing is known foreign, so nothing is excluded.
// This is also what "today's query" means for the comparisons below.
const NO_LEDGER = { present: false, foreignOrigin: () => false };

const STUBBED = ['isAvailable', 'getEmbeddingModel', 'getModelConfig', 'computeEmbedding', 'batchComputeEmbeddings',
  'searchSimilarKnowledge', 'hasEmbedding', 'storeEmbedding', 'storeEmbeddingsBatch', 'getEmbeddingProviderHealth'];

let tmpDir;
let db;
let savedEmbeddedFlag;
const saved = {};

function stubEmbeddings({ available = true } = {}) {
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

describe('knowledge search — native memory-file origin predicate', () => {
  before(() => {
    savedEmbeddedFlag = process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM;
    process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = '1';
    for (const key of STUBBED) saved[key] = embeddings[key];
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-kg-native-origin-'));
    db = cloneDb(tmpDir, { brainModule: brain });
  });

  after(() => {
    if (savedEmbeddedFlag === undefined) delete process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM;
    else process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = savedEmbeddedFlag;
    for (const key of STUBBED) embeddings[key] = saved[key];
    brain.closeDb();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    stubEmbeddings({ available: false });
    db.exec('DELETE FROM knowledge;');
    db.exec("DELETE FROM brain_row_clock WHERE table_name = 'knowledge';");
    // Every test starts from a brain that knows its own identity, so a row inserted here is stamped
    // local by the capture trigger unless the test says otherwise.
    setIdentity(LOCAL);
  });

  // ── fixtures ────────────────────────────────────────────────────────────────────────────────────
  // This brain's own identity, as the capture triggers read it (`brain_local_identity`, id = 1).
  function setIdentity(value) {
    db.prepare(`INSERT INTO brain_local_identity (id, instance_id) VALUES (1, ?)
                ON CONFLICT(id) DO UPDATE SET instance_id = excluded.instance_id`).run(value);
  }
  function clearIdentity() {
    db.prepare('DELETE FROM brain_local_identity WHERE id = 1').run();
  }
  // A native derived DOCUMENT that matches the caller's binding, inserted through the real table (so
  // the capture triggers run exactly as they do in production).
  function nativeRow(id, { object = 'zebra stripes scoped recall', project = 'ns-mine' } = {}) {
    db.prepare(`INSERT INTO knowledge (id, category, subject, predicate, object, confidence, first_seen, last_confirmed, status, extraction_method, metadata_json)
      VALUES (?, 'preference', 'Owner', 'recall', ?, 0.5, '2026-05-01T00:00:00Z', '2026-05-01T00:00:00Z', 'active', 'memory-file', ?)`)
      .run(id, object, JSON.stringify({ source: 'claude-memory', source_project: project, source_id: `${project}/${id}.md`, type: 'feedback' }));
  }
  // A scope-VERIFIED canonical note (the pre-native-binding predicate), for the "native branch only" proof.
  function canonicalRow(id) {
    db.prepare(`INSERT INTO knowledge (id, category, subject, predicate, object, confidence, first_seen, last_confirmed, status, extraction_method, metadata_json)
      VALUES (?, 'work', 'Owner', 'recall', 'zebra stripes scoped recall', 0.5, '2026-05-01T00:00:00Z', '2026-05-01T00:00:00Z', 'active', 'agent-memory', ?)`)
      .run(id, JSON.stringify({ agent_memory: { scope: { kind: 'session', id: 'S1' }, scope_verified: true, policy_version: 3 } }));
  }
  const clockOrigin = (id) => {
    const row = db.prepare("SELECT origin_instance_id AS origin FROM brain_row_clock WHERE table_name = 'knowledge' AND row_id = ?").get(id);
    return row ? String(row.origin) : null;
  };
  const setOrigin = (id, origin) => db.prepare("UPDATE brain_row_clock SET origin_instance_id = ? WHERE table_name = 'knowledge' AND row_id = ?").run(origin, id);
  const dropClock = (id) => db.prepare("DELETE FROM brain_row_clock WHERE table_name = 'knowledge' AND row_id = ?").run(id);
  // Every row the given scope predicate admits, in id order (no FTS, no ranking — the PREDICATE's own
  // row set, which is what "is a candidate at all" means).
  const scopedRowIds = (scope) => db.prepare(`SELECT k.id FROM knowledge k WHERE 1 = 1${scope.sql} ORDER BY k.id`)
    .all(...scope.params).map((row) => row.id);
  const searchIds = async (opts = {}) => (await brain.searchKnowledge({ query: QUERY, ...opts }))
    .map((row) => row.id).sort();

  // ────────────────────────────────────────────────────────────────────────────────────────────────
  it('60 foreign-origin native rows cannot take the scoped window from the one local row', async () => {
    for (let i = 0; i < 60; i += 1) {
      nativeRow(`foreign-${i}`);
      setOrigin(`foreign-${i}`, FOREIGN);
    }
    nativeRow('local-doc');

    // The trigger stamped THIS brain's identity on the row this brain captured — the fixture is real.
    assert.equal(clockOrigin('local-doc'), LOCAL);
    assert.equal(clockOrigin('foreign-0'), FOREIGN);

    // BEFORE (the predicate-free statement the box ran): all 61 rows are candidates for the same
    // 50-candidate window, so 50 hub-origin rows can be — and were — examined first.
    assert.equal(scopedRowIds(buildScopeFilterSql(NATIVE, NO_LEDGER)).length, 61);

    // AFTER: exactly the local row is a candidate, so the window is never spent on rows this machine
    // cannot prove. The scoped search (the entry brain/agent-memory-recall.js calls, asking for the
    // whole window) returns it and nothing else.
    assert.deepEqual(scopedRowIds(buildScopeFilterSql(NATIVE, createOriginLedger(db))), ['local-doc']);
    assert.deepEqual(await searchIds({ memoryScope: NATIVE, limit: 50 }), ['local-doc']);
  });

  // ────────────────────────────────────────────────────────────────────────────────────────────────
  it('with no brain_local_identity row nothing is KNOWN foreign — the result set is today\'s', async () => {
    nativeRow('local-doc');
    nativeRow('foreign-doc');
    setOrigin('foreign-doc', FOREIGN);
    clearIdentity(); // a pre-identity brain: the `<>` comparison is against NULL

    const scoped = buildScopeFilterSql(NATIVE, createOriginLedger(db));
    const today = buildScopeFilterSql(NATIVE, NO_LEDGER);
    // The predicate is still emitted (the tables exist) but excludes NOTHING: same row set, foreign
    // rows still candidates. Proven against the predicate-free statement, not against a claim.
    assert.equal(scoped.sql.includes('brain_row_clock'), true);
    assert.deepEqual(scopedRowIds(scoped), scopedRowIds(today));
    assert.deepEqual(scopedRowIds(scoped), ['foreign-doc', 'local-doc']);
    // ...and the end-to-end scoped search returns the foreign-origin row exactly as it did before.
    assert.deepEqual(await searchIds({ memoryScope: NATIVE, limit: 5 }), ['foreign-doc', 'local-doc']);
  });

  // ────────────────────────────────────────────────────────────────────────────────────────────────
  it('the SQL leg and the JS twin agree row-for-row on local, foreign, no-clock and empty-origin rows', async () => {
    nativeRow('n-local');
    nativeRow('n-foreign');
    setOrigin('n-foreign', FOREIGN);
    nativeRow('n-no-clock');
    dropClock('n-no-clock'); // captured before the v2 clock existed
    nativeRow('n-empty-origin');
    setOrigin('n-empty-origin', ''); // the v1 "this host" convention

    const ledger = createOriginLedger(db);
    assert.equal(ledger, createOriginLedger(db), 'ONE ledger per handle — both legs read the same object');
    const sqlKept = scopedRowIds(buildScopeFilterSql(NATIVE, ledger));
    const jsKept = db.prepare("SELECT * FROM knowledge WHERE status = 'active'").all()
      .filter((row) => rowEligibleForScope(row, NATIVE, ledger)).map((row) => row.id).sort();
    assert.deepEqual(jsKept, sqlKept);
    // Only the KNOWN-foreign row is excluded: a missing clock row and an empty origin are kept.
    assert.deepEqual(sqlKept, ['n-empty-origin', 'n-local', 'n-no-clock']);
    assert.equal(ledger.foreignOrigin('n-foreign'), true);
    assert.equal(ledger.foreignOrigin('n-local'), false);
    assert.equal(ledger.foreignOrigin('n-no-clock'), false);
    assert.equal(ledger.foreignOrigin('n-empty-origin'), false);
  });

  // ── the pre-sync guard ──────────────────────────────────────────────────────────────────────────
  it('guard: a brain with no origin tables keeps today\'s SQL bytes exactly, and never errors', async () => {
    const bare = new Database(':memory:');
    try {
      const ledger = createOriginLedger(bare);
      assert.equal(ledger.present, false);
      assert.equal(ledger.foreignOrigin('local-doc'), false);
      const scoped = buildScopeFilterSql(NATIVE, ledger);
      assert.equal(scoped.sql.includes('brain_row_clock'), false);
      assert.equal(scoped.sql, buildScopeFilterSql(NATIVE, NO_LEDGER).sql);
    } finally {
      bare.close();
    }
    // The exported twins are also driven by brain/agent-memory-recall.js, which owns no handle: with no
    // explicit ledger the probe resolves through this process's brain, so that caller gets the SAME
    // bytes this module's own search legs emit.
    assert.equal(buildScopeFilterSql(NATIVE).sql, buildScopeFilterSql(NATIVE, createOriginLedger(db)).sql);
  });

  // ── the predicate stays inside the NATIVE branch ────────────────────────────────────────────────
  it('a canonical note replicated from another machine is untouched — only `memory-file` rows carry an origin', async () => {
    nativeRow('n-foreign');
    setOrigin('n-foreign', FOREIGN);
    canonicalRow('s-foreign-repo-note');
    setOrigin('s-foreign-repo-note', FOREIGN); // a canonical capture from the hub, same clock

    const ledger = createOriginLedger(db);
    assert.deepEqual(scopedRowIds(buildScopeFilterSql(NATIVE, ledger)), ['s-foreign-repo-note']);
    assert.deepEqual(await searchIds({ memoryScope: NATIVE, limit: 5 }), ['s-foreign-repo-note']);
    // ...and the JS twin makes the same call on the same two rows.
    const every = db.prepare("SELECT * FROM knowledge WHERE status = 'active'").all();
    assert.deepEqual(every.filter((row) => rowEligibleForScope(row, NATIVE, ledger)).map((row) => row.id).sort(),
      ['s-foreign-repo-note']);
  });
  // ────────────────────────────────────────────────────────────────────────────────────────
  //
  // NO PROVEN NATIVE FILE IS CUT OR HIDDEN. The stored body bound EQUALS the 64 KiB raw-file bound the
  // proof already enforces, so every file the proof can read is stored whole, is a recall candidate, and
  // reads back in full; a file OVER the raw cap keeps its typed refusal (`source_too_large`). The import
  // is driven through the PRODUCTION adapter + ingest loop (a temp memory tree, a temp brain), and the
  // read through the production proof, so nothing here re-implements the importer or the reader.
  //
  // Fails against the old `BODY_MAX = 8000` constant (proved by running this file once with that
  // bound restored); the read path on the same note and the unchanged cap above RAW_MAX are also covered;
  // the heal case rewrites a row an older build cut the next time its UNCHANGED file is re-imported.
  describe('native stored-body bound = the raw-file bound', () => {
    let fixtureRoot; // the binding root: it holds `projects/<namespace>/memory/*.md`

    const noteText = (name, type, description, body) =>
      `---\nname: ${name}\ndescription: ${description}\nmetadata:\n  type: ${type}\n  modified: 2026-10-01T00:00:00.000Z\n---\n\n${body}\n`;
    const write = (ns, file, text) => {
      const dir = path.join(fixtureRoot, 'projects', ns, 'memory');
      fs.mkdirSync(dir, { recursive: true });
      const target = path.join(dir, file);
      fs.writeFileSync(target, text);
      return target;
    };
    const adapterRoot = () => path.join(fixtureRoot, 'projects');
    const adapter = () => new ClaudeMemoryAdapter({ roots: [adapterRoot()] });
    // The binding objects CTM answers with, exactly as brain/agent-memory-recall.js composes them.
    const repositoriesFor = (namespaces) => [{
      memory_repository_id: 'memory-repository:v1:local-x',
      repository_id: 'R1',
      native_memory: {
        version: 1,
        bindings: [{
          source: 'claude-memory', project: namespaces[0], namespaces, repository_id: 'R1',
          project_paths: [fixtureRoot], roots: [fixtureRoot],
        }],
      },
    }];
    const scopeFor = (ns) => ({
      session_id: 'S1',
      repository_id: 'R1',
      native_memory: { version: 1, bindings: repositoriesFor([ns])[0].native_memory.bindings },
    });
    const readerOf = (repositories) => async () => ({ ok: true, repositories });
    const runIngest = (ns) => ingest.runOnce([adapter()], { memoryRepositories: readerOf(repositoriesFor([ns])) });
    // The content the ADAPTER itself composes (`description\n\nbody`, trimmed) — the expectation is read
    // off the production scan rather than re-derived here.
    const importedContent = (ns, file) => adapter().scan()
      .find((item) => item.source_id === `${ns}/${file}`).memory.content;
    const rowsFor = (predicate) => db.prepare(
      "SELECT * FROM knowledge WHERE extraction_method = 'memory-file' AND predicate = ?").all(predicate);
    const activeFor = (predicate) => rowsFor(predicate).find((row) => row.status === 'active') || null;
    const rowById = (id) => db.prepare('SELECT * FROM knowledge WHERE id = ?').get(id);
    // The importer's "unchanged file" cursor, written the way loops/ingest.js persists it. A cursor that
    // predates the policy marker is version 1 and owes the bounded re-derivation pass exactly once
    // (adapters/memory-file-adapter.js#reconcile) — which is what re-offers an UNCHANGED file.
    const seedCursor = (shas, version) => db.prepare(`
      INSERT INTO loop_checkpoints (loop_name, last_run_at, last_memory_at, metadata, updated_at)
      VALUES ('ingest:claude-memory', datetime('now'), NULL, ?, datetime('now'))
      ON CONFLICT(loop_name) DO UPDATE SET metadata = excluded.metadata`).run(
      JSON.stringify({ shas, knowledge_policy_version: version }));

    before(() => {
      fixtureRoot = fs.realpathSync(fs.mkdtempSync(path.join(tmpDir, 'native-origin-')));
      // The importer derives a knowledge row only for a named owner (`buildEntry` needs one); the
      // fixtures above never import, so this file's owner name is set here.
      brain.setOwner('name', 'Test Owner');
    });

    beforeEach(() => {
      // A test's own tree only: the adapter scans exactly one project per case below.
      fs.rmSync(path.join(fixtureRoot, 'projects'), { recursive: true, force: true });
      db.exec("DELETE FROM memories WHERE source = 'claude-memory';");
      db.exec("DELETE FROM loop_checkpoints WHERE loop_name LIKE 'ingest:%';");
    });

    it('a 12,000-char memory file imports whole and is a recall candidate', async () => {
      assert.equal(BODY_MAX, RAW_MAX, 'the stored body bound IS the raw-file bound');
      write('proj-big', 'big.md', noteText('wp3-big', 'feedback', 'Zebra stripes big note', `Zebra stripes. ${'x'.repeat(12000)}`));
      const expected = importedContent('proj-big', 'big.md');
      assert.ok(expected.length > 12000, `the fixture is genuinely over the old 8,000 bound (${expected.length})`);

      await runIngest('proj-big');

      const row = activeFor('wp3-big');
      assert.ok(row, 'the 12,000-char note derived a knowledge row');
      const md = JSON.parse(row.metadata_json);
      assert.equal(md.body_truncated, false);
      assert.equal(md.body, expected); // the WHOLE body, never a cut one
      assert.equal(md.body.length, expected.length);

      // ...and it is a CANDIDATE: the scoped search returns it (an 8,000-bound row is excluded by the
      // `body_truncated` predicate before it can occupy a window slot).
      const ids = (await brain.searchKnowledge({ query: QUERY, memoryScope: scopeFor('proj-big'), limit: 50 }))
        .map((result) => result.id);
      assert.deepEqual(ids, [row.id]);
    });

    it('the read path returns ok:true with the whole body', async () => {
      write('proj-big', 'big.md', noteText('wp3-big', 'feedback', 'Zebra stripes big note', `Zebra stripes. ${'x'.repeat(12000)}`));
      const expected = importedContent('proj-big', 'big.md');

      await runIngest('proj-big');

      const read = readNativeMemory({ db, row: activeFor('wp3-big'), context: scopeFor('proj-big') });
      assert.equal(read.ok, true, read.reason);
      assert.equal(read.note.body, expected);
      assert.equal(read.note.body.length, expected.length);
      assert.equal(read.note.provenance, 'derived-document');
    });

    it('a 70 KiB file is still refused with source_too_large, never stored as if whole', async () => {
      const file = write('proj-huge', 'huge.md', noteText('wp3-huge', 'project', 'Zebra stripes huge note', 'y'.repeat(1000)));
      await runIngest('proj-huge');
      const row = activeFor('wp3-huge');
      assert.ok(row, 'the note imported while it was under the cap');

      // (1) The file grows past RAW_MAX after the import. The stored row still matches the proof's own
      // snapshot, so the refusal is the RAW-FILE cap's (`source_too_large`) — unchanged, and never
      // a hash taken over a short read.
      fs.writeFileSync(file, noteText('wp3-huge', 'project', 'Zebra stripes huge note', 'y'.repeat(70 * 1024)));
      const grown = readNativeMemory({ db, row, context: scopeFor('proj-huge') });
      assert.equal(grown.ok, false);
      assert.equal(grown.reason, 'source_too_large');

      // (2) A re-import of the over-cap file DECLARES the cut instead of pretending to be whole, so the
      // row is never a candidate: the raw cap stays a refusal, and a cut body is never admitted as a doc.
      await runIngest('proj-huge');
      const cut = activeFor('wp3-huge');
      assert.notEqual(cut.id, row.id, 'a changed file supersedes its stored row');
      const md = JSON.parse(cut.metadata_json);
      assert.equal(md.body_truncated, true);
      assert.equal(md.body.length, RAW_MAX, 'the stored body stops exactly at the raw cap');
      assert.deepEqual(await brain.searchKnowledge({ query: QUERY, memoryScope: scopeFor('proj-huge'), limit: 50 }), []);
    });

    it('heal: a row an older build cut is rewritten whole by the next import of the UNCHANGED file', async () => {
      const file = write('proj-heal', 'heal.md', noteText('wp3-heal', 'feedback', 'Zebra stripes heal note', `Zebra stripes. ${'z'.repeat(12000)}`));
      const expected = importedContent('proj-heal', 'heal.md');
      const rawSha = contentSha(fs.readFileSync(file, 'utf8'));

      await runIngest('proj-heal');
      const cut = activeFor('wp3-heal');
      assert.equal(JSON.parse(cut.metadata_json).body_truncated, false, 'the fixture itself is stored whole first');

      // Seed the row EXACTLY as the old 8,000-bound build stored it: a stored bound that no longer applies.
      db.prepare('UPDATE knowledge SET metadata_json = ? WHERE id = ?').run(
        JSON.stringify({ ...JSON.parse(cut.metadata_json), body: expected.slice(0, 8000), body_truncated: true }), cut.id);
      const truncated = rowById(cut.id);
      // BEFORE: the cut row is not a readable document (the snapshot comparison refuses it) — this is the
      // note that could never reach an agent.
      const before = readNativeMemory({ db, row: truncated, context: scopeFor('proj-heal') });
      assert.equal(before.ok, false);
      assert.equal(before.reason, 'source_snapshot_mismatch');

      // The NEXT import of the SAME unchanged file. The cursor is the v1 cursor a pre-marker build wrote,
      // so the bounded re-derivation pass re-offers this file with its UNCHANGED content sha.
      seedCursor({ 'proj-heal/heal.md': rawSha }, 1);
      await runIngest('proj-heal');

      const healed = activeFor('wp3-heal');
      assert.ok(healed, 'exactly one active row for the note');
      assert.notEqual(healed.id, cut.id, 'the cut row became a successor, not a replay');
      assert.equal(rowById(cut.id).status, 'superseded');
      const md = JSON.parse(healed.metadata_json);
      assert.equal(md.body_truncated, false);
      assert.equal(md.body, expected);
      // The same revision: this was a re-import of an unchanged file, not an edit (the heal is the bound,
      // never the content).
      assert.equal(md.source_revision, rawSha);
      assert.equal(readNativeMemory({ db, row: healed, context: scopeFor('proj-heal') }).note.body, expected);
    });

    it('heal: a replay of an already-whole row is still a no-op (the heal happens at most once)', async () => {
      write('proj-heal', 'heal.md', noteText('wp3-heal', 'feedback', 'Zebra stripes heal note', `Zebra stripes. ${'z'.repeat(12000)}`));
      const first = contentSha(fs.readFileSync(path.join(fixtureRoot, 'projects', 'proj-heal', 'memory', 'heal.md'), 'utf8'));

      await runIngest('proj-heal');
      const row = activeFor('wp3-heal');

      seedCursor({ 'proj-heal/heal.md': first }, 1);
      await runIngest('proj-heal');

      const after = activeFor('wp3-heal');
      assert.equal(after.id, row.id, 'a whole row is confirmed-by-replay, never rewritten');
      assert.equal(rowsFor('wp3-heal').length, 1);
    });

    // The OLD `_staleStoredBound` returned true whenever `body_truncated === true`, so a file
    // OVER the 64 KiB raw cap — stored LEGITIMATELY cut at RAW_MAX every time — was "stale" on every
    // same-revision re-derivation: `decideVerdict` churned a fresh successor id each pass, and "the heal
    // happens at most once per row" was false. The stored bound now matches the import, so the replay is a
    // NOOP. Red on the flag-only rule; green on the length comparison.
    it('re-derivation: an over-cap row is NOT superseded again (stale is the LENGTH comparison)', async () => {
      const file = write('proj-cap', 'cap.md', noteText('wp3-cap', 'project', 'Zebra stripes cap note', 'z'.repeat(70 * 1024)));
      const rawSha = contentSha(fs.readFileSync(file, 'utf8'));

      await runIngest('proj-cap');
      const first = activeFor('wp3-cap');
      assert.ok(first, 'an over-cap file still derives a row');
      const firstMeta = JSON.parse(first.metadata_json);
      assert.equal(firstMeta.body_truncated, true, 'a file over the raw cap declares its cut');
      assert.equal(firstMeta.body.length, RAW_MAX, 'the stored body stops exactly at the raw cap');

      // The SAME unchanged file is re-offered (a v1 cursor owes one bounded upgrade pass), so the row is
      // re-derived from this very revision with a body identical to the stored one.
      seedCursor({ 'proj-cap/cap.md': rawSha }, 1);
      await runIngest('proj-cap');

      const after = activeFor('wp3-cap');
      assert.equal(after.id, first.id, 'a row whose stored body matches the import is a NOOP, not a successor');
      assert.equal(rowsFor('wp3-cap').length, 1, 'no successor was churned');
      assert.equal(rowById(first.id).status, 'active');
    });

    // `decideVerdict` superseded EVERY row the identity lookup returned, with no origin
    // filter — so a heal could touch another machine's replicated row. The origin ledger
    // (brain/knowledge-search.js, already read by the proof stamp) excludes foreign rows from the
    // stale/supersede decision: a foreign stale row is left alone, and it can never trigger a heal here.
    // Red (the foreign row is superseded) on the unfiltered rule; green with the origin filter.
    it('a foreign-origin same-identity row is left ACTIVE by the heal (never superseded)', async () => {
      const file = write('proj-foreign', 'f.md', noteText('wp3-foreign', 'feedback', 'Zebra stripes foreign note', `Zebra stripes. ${'q'.repeat(12000)}`));
      const expected = importedContent('proj-foreign', 'f.md');
      const rawSha = contentSha(fs.readFileSync(file, 'utf8'));

      await runIngest('proj-foreign');
      const local = activeFor('wp3-foreign');
      assert.ok(local, 'the local file derived a row');

      // Another machine's REPLICA of the SAME identity (namespace + source_id + project), its own row id,
      // its own clock origin, stored CUT — exactly the row an un-filtered heal would supersede.
      const foreignId = 'foreign-replica-wp3';
      db.prepare(`INSERT INTO knowledge (id, category, subject, predicate, object, confidence, first_seen, last_confirmed, status, extraction_method, metadata_json)
        VALUES (?, 'preference', 'Owner', 'wp3-foreign', 'Zebra stripes foreign note', 0.5, '2026-05-01T00:00:00Z', '2026-05-01T00:00:00Z', 'active', 'memory-file', ?)`)
        .run(foreignId, JSON.stringify({ ...JSON.parse(local.metadata_json), body: expected.slice(0, 8000), body_truncated: true }));
      setOrigin(foreignId, FOREIGN);
      assert.equal(clockOrigin(foreignId), FOREIGN, 'the replica is genuinely foreign-origin');

      // The LOCAL row is also an old-build cut, so a heal is genuinely due on this identity.
      db.prepare('UPDATE knowledge SET metadata_json = ? WHERE id = ?')
        .run(JSON.stringify({ ...JSON.parse(local.metadata_json), body: expected.slice(0, 8000), body_truncated: true }), local.id);

      seedCursor({ 'proj-foreign/f.md': rawSha }, 1);
      await runIngest('proj-foreign');

      // The local cut row is healed into a successor; the foreign row is neither the trigger nor a casualty.
      assert.equal(rowById(local.id).status, 'superseded', 'the local cut row became a successor');
      const actives = rowsFor('wp3-foreign').filter((row) => row.status === 'active');
      assert.equal(actives.length, 2, 'the heal added ONE successor beside the untouched replica');
      const healed = actives.find((row) => row.id !== foreignId);
      assert.ok(healed && healed.id !== local.id, 'a new local successor exists');
      assert.equal(JSON.parse(healed.metadata_json).body, expected, 'the successor carries the whole body');
      assert.equal(rowById(foreignId).status, 'active', 'a row from another machine is left alone by the heal');
    });

    // The census helper, driven through the test runner (a bare
    // `node -e` cannot reach it — the shared sqlite-owner guard refuses an embedded brain from this
    // process role; the sanctioned path is the runner, which sets the flag in its own `before`).
    it('census: a row an old build cut is counted once, and not after its file is healed', async () => {
      write('proj-census', 'census.md', noteText('wp3-census', 'feedback', 'Zebra stripes census note', `Zebra stripes. ${'c'.repeat(9000)}`));
      const rawSha = contentSha(fs.readFileSync(path.join(fixtureRoot, 'projects', 'proj-census', 'memory', 'census.md'), 'utf8'));
      await runIngest('proj-census');
      const row = activeFor('wp3-census');
      const total = (groups) => groups.reduce((n, g) => n + g.truncated_rows, 0);
      // cloneDb() copies the template to `<tmpDir>/brain.db` and initDb()s it (tests/helpers/temp-brain-db.js).
      const brainDbPath = path.join(tmpDir, 'brain.db');

      assert.equal(total(countTruncatedNativeByOrigin(brainDbPath)), 0, 'a whole row is never counted');

      // The same simulated old-build row the heal case uses: a stored bound that no longer applies.
      db.prepare('UPDATE knowledge SET metadata_json = ? WHERE id = ?').run(
        JSON.stringify({ ...JSON.parse(row.metadata_json), body: 'cut', body_truncated: true }), row.id);
      const seen = countTruncatedNativeByOrigin(brainDbPath);
      assert.equal(total(seen), 1);
      assert.equal(seen[0].origin6.length, 6, 'origins are reported as 6-char heads');

      seedCursor({ 'proj-census/census.md': rawSha }, 1);
      await runIngest('proj-census');
      assert.equal(total(countTruncatedNativeByOrigin(brainDbPath)), 0, 'the heal removes the last truncated row');
    });
  });
});

// ── Truncation census ────────────────────────────────────────────────────────────────────────────────
//
// The read-only count of live native rows still declaring a bounded body, grouped by the ORIGIN instance
// that wrote them (`brain_row_clock.origin_instance_id` — the same ledger brain/knowledge-search.js
// reads). This is a CENSUS, never a repair: a row from a machine still on an older build keeps showing
// as truncated until that machine updates. It opens the given path read-only and
// file-must-exist (`{ readonly: true, fileMustExist: true }`; better-sqlite3 does not enable URI filenames,
// so `file:<path>?mode=ro` would be read as a literal name); point it at the live brain, never at a
// writable handle.
//
// Exact read-only SQL (against a live brain db via
// `sqlite3 -readonly "file:$DB?mode=ro"`):
//
//   SELECT substr(COALESCE(c.origin_instance_id, '<no-clock-row>'), 1, 6) AS origin6, COUNT(*) AS truncated_rows
//     FROM knowledge k
//     LEFT JOIN brain_row_clock c ON c.table_name = 'knowledge' AND c.row_id = k.id
//    WHERE k.extraction_method = 'memory-file' AND k.status = 'active' AND json_valid(k.metadata_json)
//      AND json_type(k.metadata_json, '$.body_truncated') = 'true'
//    GROUP BY 1 ORDER BY 2 DESC;
//
// Example: one origin dominates, a second contributes a few, a third the rest.
function countTruncatedNativeByOrigin(brainDbPath) {
  const handle = new Database(brainDbPath, { readonly: true, fileMustExist: true });
  try {
    return handle.prepare(`
      SELECT substr(COALESCE(c.origin_instance_id, '<no-clock-row>'), 1, 6) AS origin6, COUNT(*) AS truncated_rows
        FROM knowledge k
        LEFT JOIN brain_row_clock c ON c.table_name = 'knowledge' AND c.row_id = k.id
       WHERE k.extraction_method = 'memory-file' AND k.status = 'active' AND json_valid(k.metadata_json)
         AND json_type(k.metadata_json, '$.body_truncated') = 'true'
       GROUP BY 1 ORDER BY 2 DESC
    `).all();
  } finally {
    handle.close();
  }
}

module.exports = { countTruncatedNativeByOrigin };
