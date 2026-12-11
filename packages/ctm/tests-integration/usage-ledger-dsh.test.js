'use strict';

// Usage-ledger dsh integration test. Drives the REAL ledger -- lib/usage-ledger/ingest.js
// against a real usage.db and the
// REAL read model -- over a synthetic `<dataDir>/dsh-usage/` tree, which is the layout the model
// proxy writes (lib/acp/dsh-usage-log.js owns that contract; this file never reimplements it).
//
// What this proves end to end:
//   1. a dsh usage file is ingested under provider='dsh', attributed to the CTM session its NAME
//      carries, and a malformed line is skipped and COUNTED rather than fatal;
//   2. an append resumes from the checkpoint and adds exactly the new calls;
//   3. the session read resolves that spend from the CTM session id, and its coverage shows the
//      usage file as the source -- never the CTM-owned transcript;
//   4. a dsh session with no usage file reads as EMPTY, without an error;
//   5. cold-start discovery finds `<dataDir>/dsh-usage/*.jsonl` (the backfill's flat scan, derived
//      from the ledger's own database path) and the LIVE lane ingests a dsh root's directory.
//
// Synthetic data only: no real session ids, transcript content, models or paths outside os.tmpdir()
// Every store is closed and every temp dir removed in after().

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const { openUsageLedger } = require('../lib/usage-ledger/store');
const { createUsageIngestor, fileProvider } = require('../lib/usage-ledger/ingest');
const { createBackfill } = require('../lib/usage-ledger/backfill');
const { createLiveLane } = require('../lib/usage-ledger/live');
const { startUsageLedger } = require('../lib/usage-ledger/client');
const { waitFor } = require('../../../tools/wait-for');
const {
  resolveScope,
  readLedgerSession,
  readLedgerCalls,
  runLedgerReadOperation,
  CURRENT_PARSER_VERSION,
} = require('../lib/usage-ledger/read');

const TMP_DIRS = [];
const STORES = [];
const CORE_DBS = [];
const CLIENTS = [];

function makeDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  TMP_DIRS.push(dir);
  return dir;
}

function openStore(dbPath) {
  const store = openUsageLedger(dbPath);
  STORES.push(store);
  return store;
}

// The same directory sweep the worker entrypoint injects into the live lane / backfill (this
// module has no fs of its own by design).
function testListDir(dir) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    return []; // expected: directory absent
  }
  return entries.map((entry) => ({ name: entry.name, isFile: entry.isFile(), isDirectory: entry.isDirectory() }));
}

after(async () => {
  for (const client of CLIENTS) {
    try {
      await client.stop();
    } catch (err) {
      /* expected: a test may already have stopped it */
    }
  }
  for (const store of STORES) {
    try {
      store.close();
    } catch {
      /* expected: a test may already have closed it */
    }
  }
  for (const db of CORE_DBS) {
    try {
      db.close();
    } catch {
      /* expected: a test may already have closed it */
    }
  }
  for (const dir of TMP_DIRS) fs.rmSync(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

// One line of the FROZEN proxy contract (lib/acp/dsh-usage-log.js), exactly seven keys.
function usageLine(over = {}) {
  return {
    ts: '2026-10-30T12:00:00.000Z',
    requestId: 'req-1',
    model: 'deepseek-v4p1-flash',
    input_tokens: 11,
    output_tokens: 7,
    cache_read_input_tokens: 3,
    cache_creation_input_tokens: 5,
    ...over,
  };
}

const serialize = (records) => records.map((record) => JSON.stringify(record)).join('\n') + '\n';

// A `<dataDir>` scene: the ledger plus the two directories a dsh session owns -- the CTM-owned
// TRANSCRIPT (never a usage source) and the proxy-written USAGE directory (the only one).
function scene(prefix) {
  const dataDir = makeDir(prefix);
  const usageDir = path.join(dataDir, 'dsh-usage');
  const transcriptsDir = path.join(dataDir, 'dsh-transcripts');
  fs.mkdirSync(usageDir);
  fs.mkdirSync(transcriptsDir);
  const ctmId = 'ctm-dsh-1';
  const acpId = 'acp-11111111-2222-3333-4444-555555555555';
  const usagePath = path.join(usageDir, `${ctmId}.jsonl`);
  const transcriptPath = path.join(transcriptsDir, `${acpId}.jsonl`);
  fs.writeFileSync(transcriptPath, '');
  return {
    dataDir,
    usageDir,
    transcriptsDir,
    ctmId,
    acpId,
    usagePath,
    transcriptPath,
    store: openStore(path.join(dataDir, 'usage.db')),
  };
}

// A minimal core db: only the columns the read model resolves scope and coverage from. A dsh row
// is a normal `agent_sessions` row whose `jsonl_path` is the CTM-owned TRANSCRIPT.
function buildCoreDb({ rows = [] } = {}) {
  const db = new Database(path.join(makeDir('usage-ledger-dsh-core-'), 'task-manager.db'));
  CORE_DBS.push(db);
  db.exec(`
    CREATE TABLE ctm_sessions (id TEXT PRIMARY KEY);
    CREATE TABLE agent_sessions (
      agent_session_id TEXT NOT NULL,
      provider TEXT,
      ctm_session_id TEXT,
      parent_agent_session_id TEXT,
      jsonl_path TEXT DEFAULT '',
      file_size INTEGER DEFAULT 0,
      modified_at TEXT DEFAULT '',
      compact_bak_size INTEGER DEFAULT 0,
      tokens_ctx INTEGER,
      tokens_window INTEGER,
      tokens_exact INTEGER DEFAULT 0,
      tokens_updated_at TEXT DEFAULT ''
    );
  `);
  const insert = db.prepare(`INSERT INTO agent_sessions
    (agent_session_id, provider, ctm_session_id, parent_agent_session_id, jsonl_path, tokens_exact, tokens_updated_at)
    VALUES (?, ?, ?, ?, ?, 0, '')`);
  for (const row of rows) {
    insert.run(row.session_id, row.provider, row.ctm_session_id, row.parent ?? null, row.jsonl_path);
  }
  return db;
}

// ---------------------------------------------------------------------------
// ingest, session identity, skipped lines, offset resume
// ---------------------------------------------------------------------------

test('a dsh usage file is ingested under provider=dsh, keyed by its file name, and a malformed line is counted', () => {
  const s = scene('usage-ledger-dsh-ingest-');
  // Three good calls and one TORN line (a writer killed mid-append): the torn line must be skipped
  // and COUNTED, never fatal, and never guessed at.
  fs.writeFileSync(s.usagePath, serialize([
    usageLine({ requestId: 'req-a', input_tokens: 10, output_tokens: 1 }),
    usageLine({ requestId: 'req-b', input_tokens: 20, output_tokens: 2, cache_read_input_tokens: 4 }),
  ]) + '{"ts":"2026-10-30T12:00:05.000Z","requestId":"req-torn"\n' + serialize([
    usageLine({ requestId: 'req-c', input_tokens: 30, output_tokens: 3, cache_creation_input_tokens: 6 }),
  ]));

  assert.equal(fileProvider(s.usagePath), 'dsh');
  const ingestor = createUsageIngestor({ store: s.store });
  const result = ingestor.ingestFile(s.usagePath);
  assert.equal(result.provider, 'dsh');
  assert.equal(result.calls, 3);
  assert.equal(result.status, 'current');
  assert.deepEqual(result.sessions, [s.ctmId], 'the file name IS the CTM session id');

  const fileRow = s.store.getFile(s.usagePath);
  assert.equal(fileRow.provider, 'dsh');
  assert.equal(fileRow.session_id, s.ctmId);
  assert.equal(fileRow.agent_id, '');
  assert.equal(fileRow.status, 'current');
  assert.equal(fileRow.skipped_lines, 1, 'the torn line is counted, not fatal');
  assert.equal(fileRow.read_offset, fs.statSync(s.usagePath).size);
  assert.equal(fileRow.parser_version, CURRENT_PARSER_VERSION);

  const calls = s.store.db.prepare('SELECT * FROM usage_calls ORDER BY call_key').all();
  assert.deepEqual(calls.map((row) => row.call_key), ['dsh:req-a', 'dsh:req-b', 'dsh:req-c']);
  assert.deepEqual(calls.map((row) => row.session_id), [s.ctmId, s.ctmId, s.ctmId]);
  assert.deepEqual(calls.map((row) => row.provider), ['dsh', 'dsh', 'dsh']);
  assert.deepEqual(calls.map((row) => row.input), [10, 20, 30]);
  assert.deepEqual(calls.map((row) => row.output), [1, 2, 3]);
  // cache_read / cache_creation come from the contract's own fields, per line, and the counts are
  // NOT split or netted: dsh speaks the Anthropic Messages shape, where input_tokens is uncached.
  assert.deepEqual(calls.map((row) => row.cache_read), [3, 4, 3]);
  assert.deepEqual(calls.map((row) => row.cache_write_5m), [5, 5, 6]);
  assert.deepEqual(calls.map((row) => row.agent_id), ['', '', '']);
  assert.deepEqual(calls.map((row) => row.prompt_id), [null, null, null]);
  assert.deepEqual(calls.map((row) => row.model), ['deepseek-v4p1-flash', 'deepseek-v4p1-flash', 'deepseek-v4p1-flash']);
  assert.deepEqual(calls.map((row) => row.request_id), ['req-a', 'req-b', 'req-c']);
  // The call is attached to the file that produced it (the rebuild/copy key, and the read's join).
  const fileIds = new Set(calls.map((row) => row.source_file_id));
  assert.deepEqual([...fileIds], [fileRow.file_id]);
  // A dsh file is not a transcript: the CTM-owned transcript must never be ingested as a source.
  assert.notEqual(fileProvider(s.transcriptPath), 'dsh');
  assert.equal(s.store.getFile(s.transcriptPath), null);
});

test('appending one line to the same file adds exactly ONE call (offset resume)', () => {
  const s = scene('usage-ledger-dsh-append-');
  const ingestor = createUsageIngestor({ store: s.store });
  // A real file is many calls long: the resume identity is (path, head_sha256, read_offset) and the
  // head is the first 4 KiB, so a file SMALLER than that has its whole content as its head and
  // every append legitimately re-reads it from 0. 30 calls keep the head stable across the append.
  const first = Array.from({ length: 30 }, (_, i) => usageLine({ requestId: `req-${String(i).padStart(2, '0')}` }));
  fs.writeFileSync(s.usagePath, serialize(first));
  assert.ok(fs.statSync(s.usagePath).size > 4096, 'the fixture must be longer than the head fingerprint');
  assert.equal(ingestor.ingestFile(s.usagePath).calls, 30);
  const headAfter = s.store.getFile(s.usagePath).head_sha256;

  fs.appendFileSync(s.usagePath, serialize([usageLine({ requestId: 'req-appended' })]));
  const appended = ingestor.ingestFile(s.usagePath);
  assert.equal(appended.calls, 1, 'the checkpoint resumed at the appended line, it did not re-read the file');
  assert.equal(appended.status, 'current');
  assert.equal(appended.bytes, Buffer.byteLength(serialize([usageLine({ requestId: 'req-appended' })])));
  const fileRow = s.store.getFile(s.usagePath);
  assert.equal(fileRow.head_sha256, headAfter, 'the head fingerprint is unchanged by an append');
  assert.equal(fileRow.read_offset, fs.statSync(s.usagePath).size);
  assert.equal(fileRow.size_seen, fs.statSync(s.usagePath).size);
  assert.equal(s.store.db.prepare('SELECT count(*) AS n FROM usage_calls').get().n, 31);
  assert.ok(s.store.db.prepare('SELECT 1 AS present FROM usage_calls WHERE call_key = ?').get('dsh:req-appended'));
  // Re-ingesting an unchanged file is a no-op (nothing new is claimed).
  assert.equal(ingestor.ingestFile(s.usagePath).calls, 0);
  assert.equal(s.store.db.prepare('SELECT count(*) AS n FROM usage_calls').get().n, 31);
});

test('re-reading a dsh file from 0 (a parser_version change) replaces its rows instead of duplicating them', () => {
  const s = scene('usage-ledger-dsh-reread-');
  const ingestor = createUsageIngestor({ store: s.store });
  fs.writeFileSync(s.usagePath, serialize([usageLine({ requestId: 'req-1', output_tokens: 4 }), usageLine({ requestId: 'req-2' })]));
  assert.equal(ingestor.ingestFile(s.usagePath).calls, 2);
  // The same bytes under an older reading: the checkpoint is discarded and the file is read again.
  s.store.db.prepare('UPDATE usage_files SET parser_version = 7 WHERE source_path = ?').run(s.usagePath);
  const reread = ingestor.ingestFile(s.usagePath);
  assert.equal(reread.calls, 2);
  assert.equal(s.store.db.prepare('SELECT count(*) AS n FROM usage_calls').get().n, 2, 'call_key is the durable identity');
  assert.equal(s.store.db.prepare('SELECT count(*) AS n FROM usage_files').get().n, 1);
});

// ---------------------------------------------------------------------------
// the read side
// ---------------------------------------------------------------------------

test('the session read returns the dsh spend from the CTM session id, sourced at the usage file', () => {
  const s = scene('usage-ledger-dsh-read-');
  const ingestor = createUsageIngestor({ store: s.store });
  fs.writeFileSync(s.usagePath, serialize([
    usageLine({
      requestId: 'req-a', ts: '2026-10-30T12:00:00.000Z',
      input_tokens: 10, output_tokens: 1, cache_read_input_tokens: 2, cache_creation_input_tokens: 0,
    }),
    usageLine({
      requestId: 'req-b', ts: '2026-10-30T12:05:00.000Z',
      input_tokens: 20, output_tokens: 3, cache_read_input_tokens: 4, cache_creation_input_tokens: 6,
    }),
  ]));
  assert.equal(ingestor.ingestFile(s.usagePath).calls, 2);

  // The core db knows the dsh session: its jsonl_path is the TRANSCRIPT and its ctm_session_id is
  // the CTM session id -- the same id the usage file is named after.
  const core = buildCoreDb({
    rows: [{ session_id: s.acpId, provider: 'dsh', ctm_session_id: s.ctmId, jsonl_path: s.transcriptPath }],
  });

  const scope = resolveScope(core, s.ctmId);
  assert.equal(scope.provider_sessions.length, 1);
  const entry = scope.provider_sessions[0];
  assert.equal(entry.provider, 'dsh');
  assert.equal(entry.session_id, s.ctmId, 'the ledger row is keyed by the CTM session id');
  assert.equal(entry.ctm_session_id, s.ctmId);
  assert.equal(entry.source_path, s.usagePath, 'the source is the usage file');
  assert.notEqual(entry.source_path, s.transcriptPath, 'the CTM-owned transcript is never published as a source');
  assert.equal(entry.expected_size, null, 'core-db metrics describe the transcript, so they are unknown here');
  assert.deepEqual(scope.missing_mappings, []);

  // The IPC the runtime actually uses (scope + ledger + coverage in one reply).
  const page = runLedgerReadOperation('readUsageLedgerSession', { ctmSessionId: s.ctmId }, { coreDb: core, ledgerDb: s.store.db });
  assert.equal(page.available, true);
  assert.equal(page.totals.calls, 2);
  assert.equal(page.totals.input, 30);
  assert.equal(page.totals.output, 4);
  assert.equal(page.totals.cache_read, 6);
  assert.equal(page.totals.cache_write_5m, 6);
  assert.equal(page.totals.output_lower_bound, 0, 'every dsh row is final');
  assert.equal(new Date(page.totals.first_ts).toISOString(), '2026-10-30T12:00:00.000Z');
  assert.equal(new Date(page.totals.last_ts).toISOString(), '2026-10-30T12:05:00.000Z');
  assert.equal(page.coverage.files_total, 1);
  assert.equal(page.coverage.skipped_lines, 0);
  assert.equal(page.coverage.expected_source_count, 1);
  assert.equal(page.coverage.discovered_source_count, 1);
  assert.equal(page.coverage.complete, true, 'the expected usage path IS the ingested one');
  assert.equal(page.coverage.discovered_sources[0].path, s.usagePath);
  assert.equal(page.coverage.discovered_sources[0].provider, 'dsh');
  assert.equal(page.coverage.discovered_sources[0].status, 'current');
  assert.ok(page.rollup.length > 0, 'the dsh spend rolls up like any other provider');
  assert.equal(page.rollup.reduce((sum, row) => sum + row.calls, 0), 2);
  assert.equal(page.rollup.reduce((sum, row) => sum + row.input, 0), 30);

  const calls = readLedgerCalls(s.store.db, [s.ctmId], {});
  assert.equal(calls.calls.length, 2);
  assert.deepEqual(calls.calls.map((row) => row.call_key).sort(), ['dsh:req-a', 'dsh:req-b']);

  // The read pool's own op shares this code path: source hints are what the runtime feeds the
  // writer, so the hint must name the usage file too (a transcript hint would be ingested as
  // claude rows by mistake).
  assert.deepEqual(page.source_hints.map((hint) => hint.path), [s.usagePath]);
});

test('a dsh session the proxy never wrote a file for reads as EMPTY, without an error', () => {
  const s = scene('usage-ledger-dsh-quiet-');
  const core = buildCoreDb({
    rows: [{ session_id: s.acpId, provider: 'dsh', ctm_session_id: s.ctmId, jsonl_path: s.transcriptPath }],
  });
  // No <ctmId>.jsonl exists: a dsh session on dsh's own key, or one killed before its first call.
  assert.equal(fs.existsSync(s.usagePath), false);
  const page = runLedgerReadOperation('readUsageLedgerSession', { ctmSessionId: s.ctmId }, { coreDb: core, ledgerDb: s.store.db });
  assert.equal(page.available, true);
  assert.equal(page.totals.calls, 0);
  assert.equal(page.totals.input, 0);
  assert.deepEqual(page.rollup, []);
  assert.deepEqual(page.prompts, []);
  assert.equal(page.coverage.files_total, 0);
  assert.equal(page.coverage.complete, false, '0/0 proves nothing');
  assert.equal(page.coverage.missing_source_count, 1);
  assert.equal(page.coverage.missing_sources[0].path, s.usagePath);
  assert.equal(page.coverage.missing_sources[0].reason, 'not_in_ledger');
  assert.deepEqual(page.scope.missing_mappings, [], 'the dsh mapping is known; only its file is absent');

  // A CTM session with NO dsh row at all is the same honest answer.
  const empty = runLedgerReadOperation('readUsageLedgerSession', { ctmSessionId: 'ctm-never-existed' }, { coreDb: core, ledgerDb: s.store.db });
  assert.equal(empty.totals.calls, 0);
  assert.equal(empty.scope.missing_mappings.length, 1);
  assert.equal(empty.scope.missing_mappings[0].reason, 'no_provider_mapping');
});

// ---------------------------------------------------------------------------
// discovery
// ---------------------------------------------------------------------------

test('cold-start backfill discovers <dataDir>/dsh-usage/*.jsonl with no caller-supplied root', () => {
  const s = scene('usage-ledger-dsh-backfill-');
  const other = path.join(s.usageDir, 'ctm-dsh-2.jsonl');
  fs.writeFileSync(s.usagePath, serialize([usageLine({ requestId: 'req-a' })]));
  fs.writeFileSync(other, serialize([usageLine({ requestId: 'req-b' }), usageLine({ requestId: 'req-c' })]));
  // A file that is NOT a usage file must not be swept in.
  fs.writeFileSync(path.join(s.usageDir, 'notes.txt'), 'not a usage file\n');
  const claudeProjectsDir = makeDir('usage-ledger-dsh-empty-corpus-');
  const codexSessionsDir = makeDir('usage-ledger-dsh-empty-codex-');

  const ingestor = createUsageIngestor({ store: s.store });
  // NOTE: no `dshUsageDir`. The worker entrypoint does not know it either: the directory is
  // derived from the ledger's own database path, which is the one thing in this process that
  // names <dataDir>.
  const backfill = createBackfill({
    store: s.store,
    ingestor,
    roots: { claudeProjectsDir, codexSessionsDir },
    parserVersion: CURRENT_PARSER_VERSION,
    listDir: testListDir,
    realpath: (p) => fs.realpathSync(p),
  });
  const runId = backfill.ensureRun('boot');
  assert.ok(runId > 0, 'a run was created');
  const queued = s.store.db.prepare('SELECT source_path FROM usage_backfill_queue WHERE run_id = ? ORDER BY source_path').all(runId)
    .map((row) => row.source_path);
  assert.deepEqual(queued, [other, s.usagePath].sort(), 'both dsh usage files are discovered, flat');
  let guard = 0;
  while (backfill.step() && guard < 50) guard += 1;
  assert.equal(s.store.db.prepare('SELECT count(*) AS n FROM usage_calls').get().n, 3);
  assert.equal(s.store.getFile(s.usagePath).provider, 'dsh');
  assert.equal(s.store.getFile(other).session_id, 'ctm-dsh-2');
  assert.equal(s.store.getFile(path.join(s.usageDir, 'notes.txt')), null);
  assert.equal(backfill.lastFailure(), null);
});

test('the LIVE lane ingests a dsh root (and discovers the flat directory beside it)', () => {
  const s = scene('usage-ledger-dsh-live-');
  fs.writeFileSync(s.usagePath, serialize([usageLine({ requestId: 'req-a' })]));
  const sibling = path.join(s.usageDir, 'ctm-dsh-9.jsonl');
  fs.writeFileSync(sibling, serialize([usageLine({ requestId: 'req-b', input_tokens: 5 })]));

  const ingestor = createUsageIngestor({ store: s.store });
  // Exactly the root server.js publishes for a live dsh session: provider 'dsh' and the USAGE
  // file, never the transcript.
  const lane = createLiveLane({ ingestor, store: s.store, listDir: testListDir });
  lane.setRoots([{ provider: 'dsh', path: s.usagePath }]);
  const tick = lane.tick();
  assert.equal(tick.errors.length, 0);
  assert.equal(s.store.getFile(s.usagePath).provider, 'dsh');
  assert.equal(s.store.getFile(s.usagePath).session_id, s.ctmId);
  // The flat directory is discovered too: one dsh root makes every session's file in it visible
  // (dsh has no catalog of its own).
  assert.equal(s.store.getFile(sibling).provider, 'dsh');
  assert.equal(s.store.getFile(sibling).session_id, 'ctm-dsh-9');
  assert.equal(s.store.db.prepare('SELECT count(*) AS n FROM usage_calls').get().n, 2);
  // Nothing outside the usage directory is touched, and a dsh root never walks a `subagents` tree.
  assert.equal(s.store.getFile(s.transcriptPath), null);
  assert.equal(s.store.db.prepare("SELECT count(*) AS n FROM usage_files WHERE provider != 'dsh'").get().n, 0);
  lane.close();
});

test('a live dsh root survives the client gate and the REAL worker ingests it end to end', async () => {
  // The whole main-thread -> worker path, with the real writer worker and the real client: this is
  // what proves the client's provider gate (lib/usage-ledger/client.js `requestSources`) admits
  // 'dsh' at all -- a source it refused would never reach the worker, and the wait below would
  // time out. `liveRoots` returns exactly what server.js publishes for a live dsh session.
  const dataDir = makeDir('usage-ledger-dsh-e2e-');
  const usageDir = path.join(dataDir, 'dsh-usage');
  fs.mkdirSync(usageDir);
  const ctmId = 'ctm-dsh-e2e';
  const usagePath = path.join(usageDir, `${ctmId}.jsonl`);
  fs.writeFileSync(usagePath, serialize([
    usageLine({ requestId: 'req-live-1', input_tokens: 12, output_tokens: 4 }),
    usageLine({ requestId: 'req-live-2', input_tokens: 8, output_tokens: 2 }),
  ]));

  const client = startUsageLedger({
    dataDir,
    liveRoots: () => [{ provider: 'dsh', path: usagePath }],
    pressure: () => ({ shedding: false }),
    decisionsRequestJson: async () => ({ status: 200, json: { configured: false, route: null } }),
    logger: { warn() {} },
    testHooks: true,
  });
  CLIENTS.push(client);

  const dbPath = path.join(dataDir, 'usage.db');
  await waitFor(() => fs.existsSync(dbPath), { intervalMs: 25, label: 'usage.db exists' });
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  CORE_DBS.push(db);
  await waitFor(() => {
    // usage.db exists from the worker's first open, BEFORE its schema is written: an ingest probe
    // against a table that is not there yet throws instead of reading "not yet" (a deterministic
    // property of a fresh open, not a timing guess). The schema being present is part of "ingested".
    const tables = db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name IN ('usage_files', 'usage_calls')").get().n;
    if (tables !== 2) return false;
    const row = db.prepare('SELECT provider, session_id, status FROM usage_files WHERE source_path = ?').get(usagePath);
    return row && row.status === 'current'
      && db.prepare('SELECT count(*) AS n FROM usage_calls WHERE session_id = ?').get(ctmId).n >= 2;
  }, { intervalMs: 50, label: 'the live worker ingested both dsh calls' });

  const fileRow = db.prepare('SELECT * FROM usage_files WHERE source_path = ?').get(usagePath);
  assert.equal(fileRow.provider, 'dsh');
  assert.equal(fileRow.session_id, ctmId);
  const calls = db.prepare('SELECT call_key, provider, session_id, input, output FROM usage_calls ORDER BY call_key').all();
  assert.deepEqual(calls.map((row) => row.call_key), ['dsh:req-live-1', 'dsh:req-live-2']);
  assert.deepEqual(calls.map((row) => row.provider), ['dsh', 'dsh']);
  assert.deepEqual(calls.map((row) => row.session_id), [ctmId, ctmId]);
  assert.deepEqual(calls.map((row) => row.input), [12, 8]);
});
