'use strict';

// THE WRITING MACHINE STAMPS ITS PROOF ON EACH NATIVE NOTE.
//
// A native memory-file note can only be PROVEN on the machine that holds its file (binding →
// symlink-free path → SHA equality), so a replica on another machine is never recallable. This file
// proves the origin machine records the proof it just ran, and records it in a way that replicates:
//
//   One ingest tick stamps a registered row with the repository id + its own source_revision;
//   A symlinked memory folder, or a namespace no registration proves, carries no stamp and is
//          counted under its fixed reason on the verdict line;
//   Editing the file re-stamps with the NEW revision in the same tick; removing the registration
//          removes the stamp on the next tick;
//   A second unchanged tick writes 0 rows (asserted on the row clock);
//   The stamp reaches a second brain through ONE v2 feed round (brain/brain-sync-v2.js);
//   A row another machine originated is never stamped and never unstamped here;
//   When CTM cannot be reached the tick stamps nothing and removes nothing.
//
// Plus the WRITE SEAM: the metal patch rides brainWrite's `commitNativeProof` opcode, proved through a
// real brain-owner worker over its RPC (the read-only ingest worker's path) — never a stubbed client.
//
// Everything is a TEMP brain + a TEMP memory tree (H-3: never ~/.memda, never a real port). The
// repository list is the shape CTM's GET /api/agent-memory/repositories answers (the objects the scope
// builder builds), so the proof here is the production proof.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const { cloneDb, ensureTemplate } = require('../tests/helpers/temp-brain-db');
const brain = require('../brain.js');
const ingest = require('../loops/ingest');
const ClaudeMemoryAdapter = require('../adapters/claude-memory');
const v2 = require('../brain/brain-sync-v2');
const { buildReport, renderText } = require('../bin/memory-usage-report');

// Invented identifiers only: a synthetic git common dir, a synthetic portable id, a synthetic host
// identity. Nothing here names a real path, remote or machine.
const REPO = '/srv/git/example.test/tools/.git';
const PORTABLE = 'memory-repository:v1:local-x';
const LOCAL_INSTANCE = 'inst-local';
const FOREIGN_INSTANCE = 'inst-foreign';

function note(name, type, description, body = 'Body text.') {
  return `---\nname: ${name}\ndescription: ${description}\nmetadata:\n  type: ${type}\n  modified: 2026-10-01T00:00:00.000Z\n---\n\n${body}\n`;
}

// The binding objects CTM answers with: ONE claude-memory binding per registered repository, whose
// `namespaces` are the worktree namespaces this repository is allowed to read.
function repositoriesFor({ namespaces, roots }) {
  return [{
    memory_repository_id: PORTABLE,
    repository_id: REPO,
    native_memory: {
      version: 1,
      bindings: [{
        source: 'claude-memory',
        project: namespaces[0],
        namespaces,
        repository_id: REPO,
        project_paths: roots,
        roots,
      }],
    },
  }];
}

// The reader the ingest loop takes through `opts.memoryRepositories` — the same seam CTM's
// /api/agent-memory/repositories client fills in production.
const readerOf = (repositories) => async () => ({ ok: true, repositories });

const knowledgeRows = () => brain.getDb()
  .prepare("SELECT * FROM knowledge WHERE extraction_method = 'memory-file'").all();
// The ACTIVE row for a predicate: a re-derived note leaves its predecessor behind (superseded/retracted),
// and only the active row is what the stamp step is allowed to consider.
const rowByPredicate = (predicate) => knowledgeRows()
  .find((row) => row.predicate === predicate && row.status === 'active') || null;
const metadataOf = (row) => JSON.parse(row.metadata_json);
const clockOf = (rowId) => brain.getDb()
  .prepare("SELECT origin_instance_id, origin_seq, updated_at, deleted FROM brain_row_clock WHERE table_name = 'knowledge' AND row_id = ?")
  .get(rowId) || null;

// Console capture for the INGEST VERDICT LINE (the counts it must make readable).
function captureLogs() {
  const lines = [];
  const real = console.log;
  console.log = (...args) => lines.push(args.map(String).join(' '));
  return {
    lines,
    restore() { console.log = real; },
    stamps() {
      const line = lines.find((entry) => entry.includes('knowledge verdicts: '));
      if (!line) return null;
      return JSON.parse(line.slice(line.indexOf('knowledge verdicts: ') + 'knowledge verdicts: '.length)).stamps;
    },
  };
}

// A brain's own identity, stamped exactly the way the fixture in tests-integration/brain-sync-v2-feed
// does it: the clock triggers read `brain_local_identity`, and the instance record is what makes a row
// addressable on the feed.
function setIdentity(db, instanceId) {
  db.prepare(`INSERT INTO brain_local_identity (id, instance_id) VALUES (1, ?)
    ON CONFLICT(id) DO UPDATE SET instance_id = excluded.instance_id`).run(instanceId);
  db.prepare(`INSERT INTO kv_store (key, value, updated_at) VALUES ('brain_instance_identity', ?, datetime('now'))
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`)
    .run(JSON.stringify({ instanceId }));
  db.prepare("DELETE FROM owner WHERE key = 'instance_id'").run();
}

const SYNCED_TABLES = ['memories', 'knowledge', 'entities', 'people', 'brain_row_clock',
  'brain_member_vv', 'brain_sync_conflicts', 'brain_vv', 'brain_local_seq'];

// `brain.closeDb()` fires the write-audit JSONL stream's close without awaiting it, and the stream's
// own lazy `fs.open`/write/close run on the libuv thread pool, so they can land after `closeDb()`
// returns. Teardown therefore awaits `brain.whenWriteAuditClosed()` (that close's promise)
// and then yields a few turns for any remaining handle close before removing the temp tree.
async function settle() {
  for (let turn = 0; turn < 3; turn += 1) await new Promise((resolve) => setImmediate(resolve));
}

// Remove a temp dir after settle(). The three-turn yield above is a best-effort courtesy, NOT a
// guarantee: on a loaded host the fire-and-forget audit `close()` can still be mid-write when the
// recursive rm reaches the directory, and the rmdir then reports ENOTEMPTY (on a loaded host, as
// `<tmp>/memda-native-proof-report-*`). `maxRetries` re-runs the removal on exactly
// that errno (and EBUSY/EPERM) with a linear backoff, so teardown waits for the one outstanding
// writer instead of sleeping a fixed number of turns — the same remedy as
// tests-integration/brain-sync-v2.test.js.
function rmTempDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
}

describe('the native proof stamp', () => {
  let tmpDir;
  let claudeRoot; // the binding root: it holds `projects/<namespace>/memory/*.md`
  let root; // the adapter root = <claudeRoot>/projects
  let aFile; // projects/proj-a/memory/a-project.md — provable, always registered
  let bFile; // projects/proj-b/memory/b-note.md — provable only while its namespace is registered
  let symFile; // projects/proj-sym/memory/sym-note.md — `memory` itself is a SYMLINK

  const adapter = () => new ClaudeMemoryAdapter({ roots: [root] });

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-native-proof-stamp-'));
    cloneDb(tmpDir, { brainModule: brain, name: 'brain.db' });
    brain.setOwner('name', 'Test Owner');
    setIdentity(brain.getDb(), LOCAL_INSTANCE);

    claudeRoot = fs.realpathSync(fs.mkdirSync(path.join(tmpDir, 'claude'), { recursive: true }) || path.join(tmpDir, 'claude'));
    root = path.join(claudeRoot, 'projects');
    for (const project of ['proj-a', 'proj-b', 'proj-sym']) {
      fs.mkdirSync(path.join(root, project, 'memory'), { recursive: true });
    }
    aFile = path.join(root, 'proj-a', 'memory', 'a-project.md');
    bFile = path.join(root, 'proj-b', 'memory', 'b-note.md');
    fs.writeFileSync(aFile, note('a-project', 'project', 'A project fact'));
    fs.writeFileSync(bFile, note('b-note', 'reference', 'Where the docs live'));

    // The memory folder itself is a symlink. The note is a real file behind it, so the row is
    // imported — and can never be proven, because every segment below the configured root must be a
    // real, non-symlink directory.
    const realMem = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-native-proof-symtarget-'));
    fs.writeFileSync(path.join(realMem, 'sym-note.md'), note('sym-note', 'project', 'Behind a symlinked folder'));
    fs.rmdirSync(path.join(root, 'proj-sym', 'memory'));
    fs.symlinkSync(realMem, path.join(root, 'proj-sym', 'memory'), 'dir');
    symFile = path.join(root, 'proj-sym', 'memory', 'sym-note.md');
  });

  after(async () => {
    try { brain.closeDb(true); } catch { /* expected: the handle may already be closed */ }
    await brain.whenWriteAuditClosed();
    await settle();
    rmTempDir(tmpDir);
  });

  it('one tick stamps every PROVED row with its repository id and revision, and counts the rest', async () => {
    const logs = captureLogs();
    try {
      await ingest.runOnce([adapter()], { memoryRepositories: readerOf(repositoriesFor({ namespaces: ['proj-a', 'proj-b', 'proj-sym'], roots: [claudeRoot] })) });
    } finally {
      logs.restore();
    }
    const a = rowByPredicate('a-project');
    const b = rowByPredicate('b-note');
    const sym = rowByPredicate('sym-note');
    assert.ok(a && b && sym, 'all three notes were imported as native rows');

    // The proof names the repository CTM registered AND the revision the validator just hashed.
    assert.deepEqual(metadataOf(a).native_proof, { memory_repository_id: PORTABLE, revision: metadataOf(a).source_revision });
    assert.deepEqual(metadataOf(b).native_proof, { memory_repository_id: PORTABLE, revision: metadataOf(b).source_revision });

    // The symlinked folder proves nothing — its namespace IS registered in this tick, so the
    // refusal can only come from the symlink.
    assert.equal('native_proof' in metadataOf(sym), false, 'a symlinked memory folder carries no proof');
    const stamps = logs.stamps();
    assert.deepEqual(stamps, { stamped: 2, unstamped: 0, unchanged: 0, refused: { binding_path_unproven: 1 } });
  });

  it('dropping a namespace from the registration removes that row\'s stamp on the next tick', async () => {
    const clockBefore = clockOf(rowByPredicate('a-project').id);
    const logs = captureLogs();
    try {
      await ingest.runOnce([adapter()], { memoryRepositories: readerOf(repositoriesFor({ namespaces: ['proj-a'], roots: [claudeRoot] })) });
    } finally {
      logs.restore();
    }
    // proj-a is still proved and its proof is unchanged; proj-b's namespace is no longer registered.
    assert.deepEqual(metadataOf(rowByPredicate('a-project')).native_proof,
      { memory_repository_id: PORTABLE, revision: metadataOf(rowByPredicate('a-project')).source_revision });
    assert.equal('native_proof' in metadataOf(rowByPredicate('b-note')), false, 'an unregistered namespace carries no proof');
    assert.equal('native_proof' in metadataOf(rowByPredicate('sym-note')), false, 'and the symlinked folder still does not');
    assert.deepEqual(logs.stamps(), { stamped: 0, unstamped: 1, unchanged: 1, refused: { binding_path_unproven: 1 } });
    // One of the three rows was rewritten (the unstamp); the unchanged one's clock row is untouched.
    assert.deepEqual(clockOf(rowByPredicate('a-project').id), clockBefore);
  });

  it('a second tick with nothing changed writes 0 rows', async () => {
    const before = knowledgeRows().map((row) => [row.id, row.metadata_json, JSON.stringify(clockOf(row.id))]);
    const logs = captureLogs();
    try {
      await ingest.runOnce([adapter()], { memoryRepositories: readerOf(repositoriesFor({ namespaces: ['proj-a'], roots: [claudeRoot] })) });
    } finally {
      logs.restore();
    }
    const afterRows = knowledgeRows().map((row) => [row.id, row.metadata_json, JSON.stringify(clockOf(row.id))]);
    assert.deepEqual(afterRows, before, 'no knowledge row and no row clock moved');
    assert.deepEqual(logs.stamps(), { stamped: 0, unstamped: 0, unchanged: 1, refused: { binding_path_unproven: 2 } });
  });

  it('an edited file re-stamps with the NEW revision in the same tick', async () => {
    const oldRevision = metadataOf(rowByPredicate('a-project')).source_revision;
    fs.writeFileSync(aFile, note('a-project', 'project', 'A project fact, revised', 'Rule.\n\n**Why:** the proof is re-run.\n'));
    const future = new Date(Date.now() + 5000);
    fs.utimesSync(aFile, future, future);

    const logs = captureLogs();
    try {
      await ingest.runOnce([adapter()], { memoryRepositories: readerOf(repositoriesFor({ namespaces: ['proj-a', 'proj-b'], roots: [claudeRoot] })) });
    } finally {
      logs.restore();
    }
    const a = rowByPredicate('a-project');
    const meta = metadataOf(a);
    assert.match(a.object, /revised/, 'the edit was imported');
    assert.notEqual(meta.source_revision, oldRevision, 'the revision moved with the file');
    assert.deepEqual(meta.native_proof, { memory_repository_id: PORTABLE, revision: meta.source_revision },
      'the stamp carries the SAME revision the row was just re-imported with');
    assert.deepEqual(metadataOf(rowByPredicate('b-note')).native_proof,
      { memory_repository_id: PORTABLE, revision: metadataOf(rowByPredicate('b-note')).source_revision },
      'and a namespace that came back is re-proved');
    assert.deepEqual(logs.stamps(), { stamped: 2, unstamped: 0, unchanged: 0, refused: { binding_path_unproven: 1 } });
  });

  it('an unreachable CTM stamps nothing and removes nothing', async () => {
    const before = knowledgeRows().map((row) => [row.id, row.metadata_json, JSON.stringify(clockOf(row.id))]);
    const logs = captureLogs();
    try {
      await ingest.runOnce([adapter()], {
        memoryRepositories: async () => { const err = new Error('connect ECONNREFUSED'); err.code = 'ctm_repositories_unavailable'; throw err; },
      });
    } finally {
      logs.restore();
    }
    const afterRows = knowledgeRows().map((row) => [row.id, row.metadata_json, JSON.stringify(clockOf(row.id))]);
    assert.deepEqual(afterRows, before, 'every row and every clock row is exactly as it was');
    assert.ok(rowByPredicate('a-project').metadata_json.includes('native_proof'), 'the existing stamps are still there');
    assert.deepEqual(logs.stamps(), { stamped: 0, unstamped: 0, unchanged: 0, refused: { ctm_unavailable: 1 } },
      'the failure is a COUNTED refusal, never an empty repository list');
  });

  it('a row another machine originated is never stamped and never unstamped here', async () => {
    const a = rowByPredicate('a-project');
    const b = rowByPredicate('b-note');
    assert.ok(metadataOf(a).native_proof && metadataOf(b).native_proof, 'both local rows start out proved');
    const foreignProof = a.metadata_json;
    // The row is now KNOWN FOREIGN: its clock row says another machine wrote it (the same predicate the
    // recall path uses — brain/knowledge-search.js). An unchanged file means the adapter writes nothing,
    // so the clock keeps saying so.
    brain.getDb().prepare("UPDATE brain_row_clock SET origin_instance_id = ? WHERE table_name = 'knowledge' AND row_id = ?")
      .run(FOREIGN_INSTANCE, a.id);

    // (1) A tick that would (re-)affirm every proved row does not touch the foreign one.
    let logs = captureLogs();
    try {
      await ingest.runOnce([adapter()], { memoryRepositories: readerOf(repositoriesFor({ namespaces: ['proj-a', 'proj-b'], roots: [claudeRoot] })) });
    } finally {
      logs.restore();
    }
    assert.equal(rowByPredicate('a-project').metadata_json, foreignProof, 'a foreign row is never re-stamped here');
    assert.deepEqual(logs.stamps(), { stamped: 0, unstamped: 0, unchanged: 1, refused: { foreign_origin: 1, binding_path_unproven: 1 } });

    // (2) A tick that would UNSTAMP everything (no registration at all) leaves the foreign row's proof
    // alone while the local row beside it loses its own.
    logs = captureLogs();
    try {
      await ingest.runOnce([adapter()], { memoryRepositories: readerOf([]) });
    } finally {
      logs.restore();
    }
    assert.equal(rowByPredicate('a-project').metadata_json, foreignProof, 'never unstamped either');
    assert.equal('native_proof' in metadataOf(rowByPredicate('b-note')), false, 'the local row in the same tick IS unstamped');
    assert.deepEqual(logs.stamps(), { stamped: 0, unstamped: 1, unchanged: 0, refused: { foreign_origin: 1, binding_unavailable: 1 } });
  });
});

describe('the report answers what is stamped, split by origin', () => {
  let tmpDir;
  let claudeRoot;
  let root;

  const proofRows = (report) => report.stamps.rows.map((row) => ({
    origin: row.origin, stamped: row.stamped, count: row.count,
  }));

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-native-proof-report-'));
    cloneDb(tmpDir, { brainModule: brain, name: 'brain.db' });
    brain.setOwner('name', 'Test Owner');
    setIdentity(brain.getDb(), LOCAL_INSTANCE);

    claudeRoot = fs.realpathSync(fs.mkdirSync(path.join(tmpDir, 'claude'), { recursive: true }) || path.join(tmpDir, 'claude'));
    root = path.join(claudeRoot, 'projects');
    for (const project of ['proj-a', 'proj-b']) {
      fs.mkdirSync(path.join(root, project, 'memory'), { recursive: true });
    }
    fs.writeFileSync(path.join(root, 'proj-a', 'memory', 'a-project.md'), note('a-project', 'project', 'A project fact'));
    fs.writeFileSync(path.join(root, 'proj-b', 'memory', 'b-note.md'), note('b-note', 'reference', 'Where the docs live'));

    // proj-a is registered (so its row is proved); proj-b is not (so it is imported and unproved).
    await ingest.runOnce([new ClaudeMemoryAdapter({ roots: [root] })], {
      memoryRepositories: readerOf(repositoriesFor({ namespaces: ['proj-a'], roots: [claudeRoot] })),
    });
  });

  after(async () => {
    try { brain.closeDb(true); } catch { /* expected: the handle may already be closed */ }
    await brain.whenWriteAuditClosed();
    await settle();
    rmTempDir(tmpDir);
  });

  it('stamps: an active proved local row is counted stamped, an unproved one unstamped', () => {
    const report = buildReport({ brainDb: brain.getDb() });
    assert.equal(report.stamps.source, 'brain-native-proof');
    assert.equal(report.stamps.origin, 'recorded');
    assert.deepEqual(proofRows(report), [
      { origin: 'local', stamped: true, count: 1 },
      { origin: 'local', stamped: false, count: 1 },
    ]);
    assert.equal(report.stamps.total, 2);
    assert.equal(report.stamps.stamped, 1);
    assert.equal(report.stamps.unstamped, 1);

    // Reads through the report too: a row another machine originated is its own bucket.
    brain.getDb().prepare("UPDATE brain_row_clock SET origin_instance_id = ? WHERE table_name = 'knowledge' AND row_id = ?")
      .run(FOREIGN_INSTANCE, rowByPredicate('a-project').id);
    const split = buildReport({ brainDb: brain.getDb() });
    assert.deepEqual(proofRows(split), [
      { origin: 'foreign', stamped: true, count: 1 },
      { origin: 'local', stamped: false, count: 1 },
    ]);
  });

  it('stamps: renderText prints the section, and a brain without the clock says "not recorded"', () => {
    const text = renderText(buildReport({ brainDb: brain.getDb() }));
    assert.match(text, /^## stamps$/m);
    assert.match(text, /origin split: recorded/);
    assert.match(text, /total: 2 \(stamped=1 unstamped=1\)/);

    // A brain with the knowledge table but no replication clock cannot answer the split: the numbers
    // it cannot compute are reported as 'not recorded', never as a silent 0.
    const barePath = path.join(tmpDir, 'bare.db');
    const bare = new Database(barePath);
    bare.exec(`CREATE TABLE knowledge (
      id TEXT PRIMARY KEY, category TEXT, subject TEXT, predicate TEXT, object TEXT,
      first_seen TEXT, last_confirmed TEXT, status TEXT, extraction_method TEXT, metadata_json TEXT)`);
    try {
      const bareReport = buildReport({ brainDb: bare });
      assert.equal(bareReport.stamps.origin, 'not recorded');
      assert.deepEqual(proofRows(bareReport), [], 'a knowledge table with no native rows has no stamp rows');
      assert.equal(bareReport.stamps.total, 0);
      assert.match(renderText(bareReport), /origin split: not recorded/);
    } finally {
      bare.close();
    }
  });
});

describe('the stamp travels with the row (one v2 feed round)', () => {
  let tmpDir;
  let claudeRoot;
  let root;
  let b = null;

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-native-proof-sync-'));
    cloneDb(tmpDir, { brainModule: brain, name: 'a.db' });
    brain.setOwner('name', 'Test Owner');
    setIdentity(brain.getDb(), LOCAL_INSTANCE);

    claudeRoot = fs.realpathSync(fs.mkdirSync(path.join(tmpDir, 'claude'), { recursive: true }) || path.join(tmpDir, 'claude'));
    root = path.join(claudeRoot, 'projects');
    fs.mkdirSync(path.join(root, 'proj-a', 'memory'), { recursive: true });
    fs.writeFileSync(path.join(root, 'proj-a', 'memory', 'a-project.md'), note('a-project', 'project', 'A project fact'));

    // Brain A: the origin machine. One real ingest tick writes the row AND stamps it, so the
    // row the feed carries is the stamped one.
    await ingest.runOnce([new ClaudeMemoryAdapter({ roots: [root] })], {
      memoryRepositories: readerOf(repositoriesFor({ namespaces: ['proj-a'], roots: [claudeRoot] })),
    });
    const stamped = rowByPredicate('a-project');
    assert.ok(stamped && metadataOf(stamped).native_proof, 'brain A stamped the row');

    // Brain B: a second temp brain opened on its OWN handle (the brain module's singleton is A), built
    // from the same pre-migrated template the fixtures use, with its own identity.
    const bPath = path.join(tmpDir, 'b.db');
    fs.copyFileSync(ensureTemplate({}), bPath);
    fs.chmodSync(bPath, 0o600); // the published template is read-only; this copy is brain B
    b = new Database(bPath);
    setIdentity(b, 'inst-b');
    for (const table of SYNCED_TABLES) b.prepare(`DELETE FROM "${table}"`).run();

    const page = v2.changesSince(brain.getDb(), { since: {}, limit: 500 });
    assert.ok(page.entries.length > 0, 'brain A has something to ship');
    const applied = v2.applyChanges(b, { sourceInstanceId: LOCAL_INSTANCE, entries: page.entries });
    assert.equal(applied.applied, page.entries.length, 'the whole page applied');
  });

  after(async () => {
    try { b?.close(); } catch { /* expected: may already be closed */ }
    try { brain.closeDb(true); } catch { /* expected: may already be closed */ }
    await brain.whenWriteAuditClosed();
    await settle();
    rmTempDir(tmpDir);
  });

  it('brain B holds the stamp brain A wrote, with A\'s repository id and revision', () => {
    const local = rowByPredicate('a-project');
    const replicated = b.prepare("SELECT * FROM knowledge WHERE predicate = 'a-project'").get();
    assert.ok(replicated, 'the row replicated');
    assert.equal(replicated.metadata_json, local.metadata_json, 'the replicated metadata IS the stamped metadata');
    assert.deepEqual(JSON.parse(replicated.metadata_json).native_proof, metadataOf(local).native_proof);
    // The replica still knows where it came from, which is what makes it ineligible to re-stamp locally.
    const clock = b.prepare("SELECT origin_instance_id AS origin FROM brain_row_clock WHERE table_name = 'knowledge' AND row_id = ?").get(replicated.id);
    assert.equal(clock.origin, LOCAL_INSTANCE);
  });
});

// The ingest loop runs in the read-only scheduler worker, so the stamp write must be reachable through
// the OWNER RPC — `brainWrite('commitNativeProof', …)` in a worker with no writable brain of its own
// resolves to workers/brain-owner-custom-calls.js. A stubbed client is exactly what hid the nine
// embeddingCas* ops before their opcodes existed (brain/owner-call-whitelist.js and
// tests-integration/brain-owner-brain-call-whitelist.test.js's own header), so this drives the REAL
// worker process and client, end to end: the payload has to survive brainWrite's array-passing
// convention (`args[0]`), the row has to be patched, and an unknown row must be refused by name.
describe('the stamp write rides the owner RPC (the read-only ingest worker\'s path)', () => {
  let tmpDir;
  let client;
  let rowId;

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-native-proof-owner-'));
    const { createBrainOwnerWorkerClient } = require('../lib/brain-owner-worker-client');
    client = createBrainOwnerWorkerClient({
      dbPath: path.join(tmpDir, 'brain.db'),
      requestTimeoutMs: 0, // no request timer: a real process must not race a wall-clock deadline under host load
      logger: { log: () => {}, warn: () => {}, error: () => {} },
    });
    const inserted = await client.brainCall('insertKnowledge', [{
      category: 'work', subject: 'owner-seam-proof', predicate: 'owner-seam-proof', object: 'o',
      extraction_method: 'memory-file', metadata_json: '{"source_revision":"rev-1"}',
      source_memory_ids: '[]',
    }]);
    assert.ok(inserted.result && inserted.result.id, 'the owner inserted the row');
    rowId = inserted.result.id;
  });

  after(async () => {
    try { await client?.close(); } catch { /* expected: close() on an already-degraded/closed worker must not fail teardown */ }
    if (tmpDir) rmTempDir(tmpDir);
  });

  it('commitNativeProof patches the row over the owner RPC, and refuses a missing row / a bad payload', async () => {
    const meta = JSON.stringify({ source_revision: 'rev-2', native_proof: { memory_repository_id: PORTABLE, revision: 'rev-2' } });
    const written = await client.brainCall('commitNativeProof', [{ row_id: rowId, metadata_json: meta }]);
    assert.deepEqual(written.result, { ok: true }, 'the owner op reports the patch');

    const read = new Database(path.join(tmpDir, 'brain.db'), { readonly: true });
    try {
      const row = read.prepare('SELECT metadata_json FROM knowledge WHERE id = ?').get(rowId);
      assert.equal(row.metadata_json, meta, 'the bytes the stamp wrote are the bytes on the row');
    } finally {
      read.close();
    }

    const missing = await client.brainCall('commitNativeProof', [{ row_id: 'no-such-row', metadata_json: meta }]);
    assert.deepEqual(missing.result, { ok: false, reason: 'row_missing' });
    const invalid = await client.brainCall('commitNativeProof', [{}]);
    assert.deepEqual(invalid.result, { ok: false, reason: 'invalid_payload' });
  });
});

// Regression: the write-audit JSONL stream (`db/write-audit.js`) opens `<data dir>/brain-wal.jsonl`
// lazily on the first write and `brain.closeDb()` closes it fire-and-forget, so its async open/write/close
// can land AFTER closeDb() returns. A teardown that removes the data dir must AWAIT
// `brain.whenWriteAuditClosed()` first — otherwise the recursive rm walks the tree while the open recreates
// a dirent and fails ENOTEMPTY (the strict-release flake this proves fixed).
describe('teardown awaits the write-audit stream close before removing the data dir', () => {
  let tmpDir;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-native-proof-walclose-'));
    cloneDb(tmpDir, { brainModule: brain, name: 'brain.db' });
  });

  after(async () => {
    // The test body closes the db itself; this only runs if the body threw before its own close.
    try { brain.closeDb(true); } catch { /* expected: the handle may already be closed */ }
    await brain.whenWriteAuditClosed();
    if (tmpDir) { try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* expected: already removed by the test body */ } }
  });

  it('awaiting brain.whenWriteAuditClosed() lets the temp dir be removed cleanly', async () => {
    // A plain brain write (not the ingest loop) still reaches `logWrite` (brain.js insertKnowledge),
    // which opens the audit stream and its lazy async open of <tmpDir>/brain-wal.jsonl — the exact
    // late writer the teardown chases.
    brain.insertKnowledge({ category: 'work', subject: 'wal-close-proof', predicate: 'wal-close-proof', object: 'o' });

    brain.closeDb(true); // synchronous: fires the audit-stream close without awaiting it
    await brain.whenWriteAuditClosed(); // the seam: the close has now completed

    // The awaited close has landed the file in the data dir (proves the writer is this dir, and that
    // awaiting it is what makes the removal deterministic).
    assert.ok(fs.existsSync(path.join(tmpDir, 'brain-wal.jsonl')), 'the write-audit file landed in the data dir');
    await settle();

    assert.doesNotThrow(() => fs.rmSync(tmpDir, { recursive: true }), 'the audit stream is no longer writing into the tree');
    assert.equal(fs.existsSync(tmpDir), false, 'the temp dir is gone');
    tmpDir = null; // the after() has nothing left to clean
  });
});
