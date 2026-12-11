'use strict';

// The doc SNAPSHOT register over the seam PRODUCTION actually uses — the archive worker's store proxy
// (workers/transcript-archive-worker.js), the rpc bridge back to the main thread
// (lib/transcript-archive-client.js) and the db-owner op that executes it
// (workers/db-owner-worker/parts/02-run-op.js, `transcriptManifestOp`). In production the idle digest runs
// inside that worker, and the proxy used to hard-code three arguments, so every snapshot the pass produced
// was dropped on the floor: the table stayed empty while the payload rows arrived.
//
// tests/agent-doc-snapshots.test.js covers the pass and the store function in isolation; this file covers
// the wiring, which unit tests of either side cannot see. The fixture is invented — a 44-character doc id
// and invented paragraph text — and lives under os.tmpdir(). Nothing here reads a real transcript root, the
// live CTM database, or a port.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { loadSqliteDriver } = require('../lib/sqlite-driver');
const { ensureSessionDurabilitySchema } = require('../lib/migrations/v33-session-durability');
const manifest = require('../lib/transcript-manifest-store');
const archiver = require('../lib/transcript-archiver');
const { runTranscriptGuard, STORE_METHODS } = require('../lib/transcript-archive-client');

const Database = loadSqliteDriver({ source: 'agent-doc-snapshots-worker-path-test' });
const DAY = 24 * 60 * 60 * 1000;
const opened = [];
let scratch;
let projectsRoot;
let dataDir;

test.before(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-doc-snapshots-worker-'));
});
test.after(() => {
  for (const db of opened) db.close();
  fs.rmSync(scratch, { recursive: true, force: true });
});
test.beforeEach(() => {
  const root = fs.mkdtempSync(path.join(scratch, 'case-'));
  projectsRoot = path.join(root, 'projects');
  dataDir = path.join(root, 'data');
  for (const dir of [projectsRoot, dataDir]) fs.mkdirSync(dir, { recursive: true });
});

// ---- the fixture transcript -------------------------------------------------------------------------

const ts = (i) => `2026-09-01T10:00:${String(i % 60).padStart(2, '0')}.000Z`;
// The production shape: a 44-character id, named by a VARIABLE (`DOC = '<id>'`), inside an argv list.
const DOC = '1AbCdEfGhIjKlMnOpQrStUvWxYz'.padEnd(44, 'q');
const para = (n, word) => `${word} ${String(n).repeat(20)} ${word}`.padEnd(120, 'e');
const P1 = para(1, 'Alpha');
const P2 = para(2, 'Beta');
const P3 = para(3, 'Gamma');
const P2_EDITED = P2.replace('Beta', 'BetaEditedByTheOwner');
const DOC_TEXT = `Garden notes\n${P1}\n${P2}\n${P3}`;
const DOC_TEXT_EDITED = DOC_TEXT.replace(P2, P2_EDITED);
const SESSION_ID = '00000000-0000-4000-8000-000000000001';

const writeCmd = (text) => [
  "python3 - <<'PY'",
  'from gws import cli',
  `DOC = '${DOC}'`,
  `body = ${JSON.stringify(text)}`,
  "cli('gws','docs','documents','batchUpdate', params={'documentId':DOC},",
  "    json={'requests':[{'insertText':{'text':body}}]})",
  'PY',
].join('\n');
const readCmd = () => [
  "python3 - <<'PY'",
  'from gws import cli',
  `DOC = '${DOC}'`,
  "print(cli('gws','docs','documents','get', params={'documentId':DOC}))",
  'PY',
].join('\n');

const cUse = (id, name, input, i) => JSON.stringify({
  type: 'assistant', uuid: `a-${id}`, timestamp: ts(i),
  message: { role: 'assistant', model: 'claude-test', content: [{ type: 'tool_use', id, name, input }] },
});
const cResult = (id, content, i) => JSON.stringify({
  type: 'user', uuid: `r-${id}`, timestamp: ts(i),
  message: { role: 'user', content: [{ tool_use_id: id, type: 'tool_result', content }] },
});

// One Claude transcript with a doc write (its tool_result is the write snapshot) and a later read-back of
// the same doc (its tool_result is the read snapshot). `ageMs` is how long ago it was last written: a day
// makes the digest cycle count it as idle, nine days the archive cycle (IDLE_MS is seven).
function writeTranscript(ageMs = DAY) {
  const dir = path.join(projectsRoot, '-p');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${SESSION_ID}.jsonl`);
  fs.writeFileSync(file, `${[
    cUse('t1', 'Bash', { command: writeCmd(DOC_TEXT) }, 0),
    cResult('t1', DOC_TEXT, 1),
    cUse('t2', 'Bash', { command: readCmd() }, 20),
    cResult('t2', DOC_TEXT_EDITED, 21),
  ].join('\n')}\n`);
  const t = (Date.now() - ageMs) / 1000;
  fs.utimesSync(file, t, t);
  return file;
}

function digestInput() {
  const codexDir = path.join(dataDir, 'codex-sessions');
  fs.mkdirSync(codexDir, { recursive: true });
  return { isPrimary: true, projectsRoot, dataDir, codexSessionsDir: codexDir };
}

// ---- the owner op ----------------------------------------------------------------------------------

// The method list the db-owner's `transcriptManifestOp` dispatches, read out of that file's own source so
// this store cannot drift from production: run-op builds `manifest[name](manifestDb(), ...args)` for every
// quoted name, then adds the two methods it dispatches by hand (`ctmSessionIds`, `applyArchive`).
function manifestOpNames() {
  const source = fs.readFileSync(path.join(__dirname, '..', 'workers', 'db-owner-worker', 'parts', '02-run-op.js'), 'utf8');
  const block = source.match(/const methods = \{([\s\S]*?)\n {6}\};/);
  assert.ok(block, 'the transcriptManifestOp dispatch table was found in 02-run-op.js');
  const names = new Set([...block[1].matchAll(/'([A-Za-z0-9_]+)'/g)].map((m) => m[1]));
  for (const m of block[1].matchAll(/^[ \t]+([A-Za-z0-9_]+):/gm)) names.add(m[1]);
  return [...names];
}

// The same shape the owner op executes: every dispatched method is the manifest store called with the
// manifest database first, so the op forwards every argument the worker sent.
function ownerStore(names = manifestOpNames()) {
  const db = new Database(':memory:');
  opened.push(db);
  ensureSessionDurabilitySchema(db);
  db.exec('CREATE TABLE IF NOT EXISTS agent_sessions (agent_session_id TEXT PRIMARY KEY, ctm_session_id TEXT)');
  // The importer's cursor table (as in tests-integration/transcript-archiver.test.js): the archive pass
  // refuses a transcript the importer has not read yet.
  db.exec(`CREATE TABLE IF NOT EXISTS transcript_files (jsonl_path TEXT PRIMARY KEY, offset INTEGER, size INTEGER,
    partial_line TEXT, status TEXT, agent_session_id TEXT, provider TEXT, dev TEXT, ino TEXT, mtime_ms INTEGER)`);
  const store = {};
  for (const name of names) {
    if (typeof manifest[name] === 'function') store[name] = (...args) => manifest[name](db, ...args);
  }
  // run-op dispatches this one by hand (`manifest.applyArchiveRows`).
  store.applyArchive = (...args) => manifest.applyArchiveRows(db, ...args);
  return { db, store, names };
}

const snapshotRows = (db) => db.prepare('SELECT * FROM agent_doc_snapshots ORDER BY at_ms').all();

// The importer has read the file: the archive pass only touches a transcript its importer cursor covers.
function markImported(db, file) {
  const size = fs.statSync(file).size;
  db.prepare("INSERT OR REPLACE INTO transcript_files (jsonl_path, offset, size, partial_line, status) VALUES (?, ?, ?, '', 'ok')")
    .run(file, size, size);
}

// ---- the snapshots survive the worker path ----------------------------------------------------------

test('a digest run inside the archive worker lands its doc snapshots in agent_doc_snapshots', async () => {
  const { db, store, names } = ownerStore();
  assert.ok(names.includes('replaceDocWrites') && names.includes('listDocSnapshots'), 'the owner op dispatches both');
  const file = writeTranscript();

  const out = await runTranscriptGuard('digest', digestInput(), { store });
  assert.deepEqual(out.errors, []);
  assert.equal(out.digested, 1);
  assert.equal(out.doc_write_files, 1);
  assert.equal(out.doc_write_rows, 1, 'the write call of the fixture is one payload row');
  // The regression this file exists for: the proxy used to forward three arguments, so this stayed 0 while
  // doc_write_rows was 1.
  assert.equal(out.doc_snapshots, 2, 'the worker forwarded the write snapshot and the read-back snapshot');

  const rows = snapshotRows(db);
  assert.deepEqual(rows.map((r) => [r.call_key, r.kind, r.doc_id]), [['t1', 'write', DOC], ['t2', 'read', DOC]]);
  assert.equal(rows[0].source_path, file, 'the snapshot names the transcript the digest read');
  assert.equal(rows[0].session_id, SESSION_ID);
  assert.equal(rows[0].text, DOC_TEXT, 'the write snapshot is the write call tool_result');
  assert.equal(rows[1].text, DOC_TEXT_EDITED, 'the read snapshot carries what the owner changed');
  assert.equal(rows[0].at_ms, Date.parse(ts(1)));
  assert.equal(rows[1].at_ms, Date.parse(ts(21)));

  // The read path the owner op exposes returns them, oldest first, and honours its arguments.
  assert.deepEqual((await store.listDocSnapshots({})).map((r) => r.call_key), ['t1', 't2']);
  assert.deepEqual((await store.listDocSnapshots({ sinceMs: Date.parse(ts(20)) })).map((r) => r.call_key), ['t2']);
  assert.deepEqual((await store.listDocSnapshots({ limit: 1 })).map((r) => r.call_key), ['t1']);

  // Both watermarks of that one read are recorded, so a second cycle neither re-reads nor rewrites it.
  assert.equal(manifest.docWriteScanSizes(db, [file])[file], fs.statSync(file).size);
  const again = await runTranscriptGuard('digest', digestInput(), { store });
  assert.deepEqual(again.errors, []);
  assert.equal(again.digested, 0, 'nothing is stale any more');
  assert.equal(snapshotRows(db).length, 2, 'and no snapshot was duplicated');
});

// ---- the archive path's compress pass carries the same read's snapshots ------------------------------

test('the archiver compress pass hands the snapshots of its one read to the owner op', async () => {
  const { db, store } = ownerStore();
  const codexDir = path.join(dataDir, 'codex-sessions');
  const memdaDir = path.join(dataDir, 'memda-sessions');
  const trashRoot = path.join(dataDir, 'trash');
  for (const dir of [codexDir, memdaDir, trashRoot]) fs.mkdirSync(dir, { recursive: true });
  const file = writeTranscript(9 * DAY); // IDLE_MS (7 days) is the archive pass's floor
  markImported(db, file);

  const out = await archiver.runArchiveCycle({
    isPrimary: true, store, projectsRoot, dataDir, codexSessionsDir: codexDir, memdaSessionsDir: memdaDir,
    trashRoot, now: Date.now(), minBytes: 1, reserveBytes: 0, maxUnits: 5, scanLimit: 50, recover: false,
  });
  assert.deepEqual(out.errors, []);
  assert.equal(out.archived, 1);
  assert.ok(fs.existsSync(file), 'the original stays where the provider left it');
  assert.deepEqual(snapshotRows(db).map((r) => [r.call_key, r.kind, r.doc_id]), [['t1', 'write', DOC], ['t2', 'read', DOC]]);
});

// ---- the extra argument is additive -----------------------------------------------------------------

test('a 3-argument caller and a 3-parameter store keep working, and record no snapshots', async () => {
  // (a) the earlier call shape on the owner op itself: three arguments, no snapshot register at all.
  const { db, store } = ownerStore();
  const legacyRow = {
    session_id: 'ctm-1', call_key: 'c1', provider: 'claude', tool_kind: 'shell', doc_id: null,
    text: 'x'.repeat(200), source_size: 12, created_at_ms: 5,
  };
  const written = await store.replaceDocWrites('/p/legacy.jsonl', 12, [legacyRow]);
  assert.equal(written.written, 1);
  assert.deepEqual(manifest.docWritePayloads(db).map((r) => r.call_key), ['c1']);
  assert.deepEqual(manifest.listDocSnapshots(db), [], 'a 3-argument caller records no snapshots');
  assert.equal(manifest.docWriteScanSizes(db, ['/p/legacy.jsonl'])['/p/legacy.jsonl'], 12, 'its scan watermark is recorded as before');

  // (b) a store that implements only the 3-parameter method (an older caller): the worker's 4th argument
  // is ignored instead of failing the run.
  const legacy = ownerStore(['ctmSessionIds', 'digestSizes', 'docWriteScanSizes', 'replaceDigest']);
  legacy.store.replaceDocWrites = (sourcePath, sourceSize, rows) => manifest.replaceDocWrites(legacy.db, sourcePath, sourceSize, rows);
  writeTranscript();
  const out = await runTranscriptGuard('digest', digestInput(), { store: legacy.store });
  assert.deepEqual(out.errors, []);
  assert.equal(out.digested, 1);
  assert.equal(out.doc_write_files, 1);
  assert.equal(out.doc_write_rows, 1, 'the payload register is written as before');
  // `doc_snapshots` counts what the PASS produced, not what the store kept — the store is what this test is
  // about, so the receipt is the table.
  assert.equal(out.doc_snapshots, 2);
  assert.equal(manifest.docWritePayloads(legacy.db).length, 1);
  assert.deepEqual(manifest.listDocSnapshots(legacy.db), [], 'the 3-parameter store recorded no snapshots');
});

// ---- every path that lists the store methods --------------------------------------------------------

test('listDocSnapshots is registered on every path that enumerates the store methods', () => {
  assert.ok(STORE_METHODS.has('replaceDocWrites') && STORE_METHODS.has('listDocSnapshots'), 'lib/transcript-archive-client.js');

  const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
  const quotedList = (rel, pattern) => {
    const match = read(rel).match(pattern);
    assert.ok(match, `${rel}: the store-method list was found`);
    return [...match[1].matchAll(/'([A-Za-z0-9_]+)'/g)].map((m) => m[1]);
  };

  const guard = quotedList('lib/transcript-guard-job.js', /const STORE_METHODS = \[([\s\S]*?)\];/);
  assert.ok(guard.includes('replaceDocWrites') && guard.includes('listDocSnapshots'), 'lib/transcript-guard-job.js');
  // A guard-job method the client does not allow fails the rpc at the parent: the two lists must agree.
  for (const method of guard) assert.ok(STORE_METHODS.has(method), `${method} is allowed by lib/transcript-archive-client.js`);

  const owner = manifestOpNames();
  assert.ok(owner.includes('replaceDocWrites') && owner.includes('listDocSnapshots'), 'workers/db-owner-worker/parts/02-run-op.js');

  // The worker's proxy is a method table: the four-argument forward is what the digest test above proves at runtime.
  const worker = read('workers/transcript-archive-worker.js').match(/const methods = \{([\s\S]*?)\n  \};/);
  assert.ok(worker, 'the worker store proxy was found');
  assert.match(worker[1], /replaceDocWrites: \([^)]*snapshots[^)]*\) => rpc\(requestId, 'replaceDocWrites', \[sourcePath, sourceSize, rows, snapshots\]\)/,
    'workers/transcript-archive-worker.js forwards every argument the store accepts');
  assert.ok(worker[1].includes('listDocSnapshots:'), 'workers/transcript-archive-worker.js');
});
