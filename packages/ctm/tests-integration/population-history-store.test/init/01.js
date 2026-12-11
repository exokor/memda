'use strict';
const S = require('../state');
const pstoreAs = require('../parts/01-store-as');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const STANDBY = 'ctm-hist-standby';
const LEAF_A = 'ctm-hist-leaf-a';
const LEAF_B = 'ctm-hist-leaf-b';



// The OWNER HALF of the population runtime: the linear CTM history journal, driven for real.
//
// WHY INTEGRATION. Every guarantee here is a REAL SQLite fact plus a REAL producer/consumer path: the
// per-source dense sequence, the UNIQUE(pool, source, operation_id) idempotency key, the ONE pool-wide
// fanout order, the bounded keyset bootstrap, and the native `applySyncEntries` transaction the journal
// drives per source. A mocked store would prove none of it. The suite therefore opens ONE real cloned
// CTM database (`cloneDb` on the shared template — no bare db.initDb()) and talks to it through db.js's
// OWN bound action (`db.populationHistoryMutate`) for the local/primary half, and through a second,
// identity-injected instance of the same store module for the standby/leaf half.
//
// The one out-of-tree write is the transcript fixture: a real (tiny) jsonl under os.tmpdir, and — for
// the replay case — a throwaway $HOME so the consumer's own project-dir resolution lands inside the
// test's scratch dir instead of the real one.
//
// No port, no network, no sleep, no timer: every verdict is on stored rows or on a returned coded
// refusal.

{ const __split_t = require('node:test'); S.test = __split_t.test; S.before = __split_t.before; S.after = __split_t.after; }






{ const __split_t = require('../../../lib/storage/population-history-store'); S.createPopulationHistoryStore = __split_t.createPopulationHistoryStore; S.POPULATION_HISTORY_OPS = __split_t.POPULATION_HISTORY_OPS; S.SUPPORTED_ENTITY_TYPES = __split_t.SUPPORTED_ENTITY_TYPES; }
{ const __split_t = require('../../../lib/migrations/population-history'); S.POPULATION_HISTORY_TABLES = __split_t.POPULATION_HISTORY_TABLES; }
{ const __split_t = require('../../../lib/db-domain-tables'); S.TABLE_DOMAINS = __split_t.TABLE_DOMAINS; }
{ const __split_t = require('../../../lib/db-schema-source-files'); S.SCHEMA_SOURCE_FILES = __split_t.SCHEMA_SOURCE_FILES; }
{ const __split_t = require('@memda/shared/storage/contract'); S.OP_META = __split_t.OP_META; }
{ const __split_t = require('../../../lib/population-contract'); S.assignmentDigest = __split_t.assignmentDigest; }
S.syncTranscriptFile = require('../../../lib/sync-transcript-file');
{ const __split_t = require('../../../lib/storage/population-history-seed'); S.readSeedPage = __split_t.readSeedPage; }
{ const __split_t = require('../../../lib/remote-tab-interests'); S.HINT_SETTING_KEY = __split_t.SETTING_KEY; }

S.db = undefined;
S.tmpDir = undefined;
S.cloneDir = undefined;
S.priorEnv = undefined;
S.SELF = undefined;





S.before(() => {
  S.priorEnv = Object.fromEntries(['CTM_DATA_DIR', 'CTM_INSTANCE_ID', 'CTM_TEST_TEMPLATE_ROOT', 'CTM_SYNC_PEERS']
    .map((key) => [key, process.env[key]]));
  delete process.env.CTM_SYNC_PEERS; // the journal needs NO env peers
  S.tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-population-history-'));
  process.env.CTM_DATA_DIR = S.tmpDir;
  process.env.CTM_INSTANCE_ID = 'ctm-hist-primary';
  process.env.CTM_TEST_TEMPLATE_ROOT = path.join(S.tmpDir, 'template');
  delete S.__require.cache[S.__require.resolve('../db.js')];
  S.db = require('../../../db.js');
  S.cloneDir = path.join(S.tmpDir, 'clone');
  fs.mkdirSync(S.cloneDir);
  process.env.CTM_DATA_DIR = S.cloneDir;
  require('../../../tests/helpers/temp-db').cloneDb(S.cloneDir, { dbModule: S.db });
  S.SELF = S.db.getCurrentHostedInstanceId();
});

S.after(() => {
  try {
    S.db.closeDb({ checkpointMode: 'TRUNCATE' });
  } finally {
    delete S.__require.cache[S.__require.resolve('../db.js')];
    for (const [key, value] of Object.entries(S.priorEnv)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    fs.rmSync(S.tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------------------------

// A. The REAL producer path. Declared FIRST on purpose: this is the only test that can observe the
// unconfigured state, because every later test pins an owner assignment (and there is deliberately no
// "unset" op). The hook used to call a private `store.captureOwn` that the factory never returned — a
// TypeError on EVERY legacy outbox write; this drives `db.enqueueSyncOutbox` itself, both ways.
S.test('the real outbox producer neither throws unconfigured nor captures, then captures with the assignment alone', () => {
  const pool = 'pool-a-capture';
  assert.equal(process.env.CTM_SYNC_PEERS, undefined, 'the proof runs with NO env peers');
  assert.equal(S.db._syncFeatureEnabled('folders'), false, 'no peers and no assignment: the producers stay off');

  const row = S.db.enqueueSyncOutbox({
    operationId: 'a-no-assignment', entityType: 'folder', entityId: 'a-folder', op: 'upsert',
    payload: { folder: { id: 1, name: 'a' } },
  });
  assert.ok(row, 'the legacy outbox write returned a row (the capture hook must not throw)');
  assert.ok(S.db.dbFor('sync_outbox').prepare('SELECT 1 AS ok FROM sync_outbox WHERE operation_id = ?').get('a-no-assignment'),
    'the legacy outbox row was committed — an unconfigured box is byte-identical to today');
  const probe = S.db.populationHistoryMutate('captureOwn', { entry: pstoreAs.oneEntry('folder', 'a-probe') });
  assert.equal(probe.captured, false);
  assert.equal(probe.skipped, 'not_configured', 'with no owner-pinned assignment there is nothing to capture');
  assert.equal(pstoreAs.journalRows(pool).entries.length, 0, 'and nothing was journaled');

  pstoreAs.useAsPrimary(pool);
  const before = pstoreAs.journalRows(pool).entries.length;
  S.db.enqueueSyncOutbox({
    operationId: 'a-with-assignment', entityType: 'folder', entityId: 'a-folder-2', op: 'upsert',
    payload: { folder: { id: 2, name: 'b' } },
  });
  assert.equal(pstoreAs.journalRows(pool).entries.length, before + 1, 'the SAME producer now journals its own row through the store');
});

S.test('the five journal tables are created ensure-only with the required keys, and the domain map agrees', () => {
  // Creating the tables at all is the write below (ensure-only, no ladder step).
  S.db.populationHistoryMutate('captureOwn', { entry: pstoreAs.oneEntry('folder', 'ddl-probe') });
  const names = S.db.getDomainDb('core')
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'population_history_%' ORDER BY name")
    .all().map((row) => row.name);
  assert.deepEqual(names, [...S.POPULATION_HISTORY_TABLES].sort(), 'exactly the five journal tables');

  const d = S.db.getDomainDb('core');
  const uniqueSides = (table) => d.prepare(`PRAGMA index_list('${table}')`).all()
    .filter((row) => Number(row.unique) === 1)
    .map((row) => d.prepare(`PRAGMA index_info('${row.name}')`).all().map((c) => c.name).join(','));
  assert.ok(uniqueSides('population_history_entries').includes('pool_id,source_instance_id,source_seq'), 'the per-source sequence is the PK');
  assert.ok(uniqueSides('population_history_entries').includes('pool_id,source_instance_id,operation_id'), 'the operation id is the idempotency key');
  assert.ok(uniqueSides('population_history_fanout').includes('pool_id,fanout_seq'), 'the fanout order is the PK');
  assert.ok(uniqueSides('population_history_fanout').includes('pool_id,source_instance_id,source_seq'), 'one entry appears in the fanout at most once');
  assert.ok(uniqueSides('population_history_replicas').includes('pool_id,primary_instance_id'), 'replica cursors are per primary');
  assert.ok(uniqueSides('population_history_file_seed').includes('pool_id,source_instance_id,session_id'), 'one raw-file job per session');

  const entriesDdl = String(d.prepare("SELECT sql FROM sqlite_master WHERE name = 'population_history_entries'").get().sql);
  assert.match(entriesDdl, /entry_json/, 'the entry payload column exists');
  assert.match(entriesDdl, /entry_sha256/, 'the entry digest column exists');
  assert.match(entriesDdl, /CHECK \(length\(pool_id\) BETWEEN 1 AND 160/, 'pool ids are bounded at the schema level');
  const fanoutDdl = String(d.prepare("SELECT sql FROM sqlite_master WHERE name = 'population_history_fanout'").get().sql);
  assert.match(fanoutDdl, /REFERENCES population_history_entries/, 'the fanout addresses entries by their logical keys');
  assert.doesNotMatch(fanoutDdl, /entry_json/, 'the fanout stores NO second payload copy');

  for (const table of S.POPULATION_HISTORY_TABLES) {
    assert.equal(S.TABLE_DOMAINS[table], 'core', `${table} is a core row`);
  }
  assert.ok(S.SCHEMA_SOURCE_FILES.includes('lib/migrations/population-history.js'), 'the DDL module is a declared schema source');
  assert.deepEqual(S.OP_META.populationHistoryMutate, {
    kind: 'write', equality: 'exact', requiresPg: true, domain: 'core', tables: [...S.POPULATION_HISTORY_TABLES],
  }, 'the storage contract classifies the one action like applySyncEntries (write, requiresPg, core, five tables)');
  assert.deepEqual([...S.POPULATION_HISTORY_OPS], [
    'status', 'seed', 'captureOwn', 'ownPage', 'fanoutPage', 'applyUpload', 'applyReplica', 'nextFileSeed', 'finishFileSeed',
    'rearmTranscriptFiles',
  ], 'the closed ten-op vocabulary');
});

S.test('an owner-pinned assignment alone turns the producers on, and every real producer funnels into the journal', () => {
  const pool = 'pool-producers';
  assert.equal(process.env.CTM_SYNC_PEERS, undefined, 'no env peers anywhere in this suite');
  pstoreAs.useAsPrimary(pool);
  assert.equal(S.db._syncFeatureEnabled('folders'), true, 'an owner-pinned assignment ALONE enables the producers (no CTM_SYNC_PEERS)');

  // REAL producers, not a hand-built entry: the startup-task path is the one every session travels.
  const sessionId = 'hist-session-producer';
  S.db.addStartupTask(sessionId, 'hist label', 'echo', [], S.cloneDir, null, 'pty', null);
  S.db.setSetting('hist.setting', { mode: 'on' });
  S.db.enqueueSyncOutbox({
    operationId: 'hist-folder-op', entityType: 'folder', entityId: 'hist-folder', op: 'upsert',
    payload: { folder: { id: 1, name: 'x' } },
  });

  const { entries, sources, fanout } = pstoreAs.journalRows(pool);
  assert.ok(entries.length >= 2, `the real producers were captured (saw ${entries.length})`);
  assert.ok(entries.every((row) => row.source_instance_id === S.SELF), 'only this box is captured');
  const sessionEntry = entries.find((row) => row.entity_type === 'ctm_session');
  assert.ok(sessionEntry, 'the startup-task producer landed in the journal');
  const parsed = JSON.parse(sessionEntry.entry_json);
  assert.equal(parsed.seq, parsed.sourceSeq, 'entry.seq IS the new protocol source seq, never the global outbox seq');
  assert.equal(parsed.sourceSeq, sessionEntry.source_seq);
  assert.ok(parsed.operationId.length > 0, 'the original operation id is preserved');
  assert.equal(parsed.payload.sessionId, sessionId, 'the payload is the producer\'s own');
  assert.equal(fanout.length, entries.length, 'the primary mapped every captured entry into the one fanout order');
  assert.deepEqual(fanout.map((row) => row.fanout_seq), fanout.map((_row, index) => index + 1), 'the pool-wide order is dense from 1');
  assert.equal(sources.length, 1);
  assert.equal(sources[0].source_instance_id, S.SELF);
  assert.equal(sources[0].last_seq, entries.length, 'the cursor equals the number of captured entries');

  const status = S.db.populationHistoryMutate('status', { poolId: pool });
  assert.deepEqual(Object.keys(status).sort(), [
    'ok', 'ownThrough', 'pendingFiles', 'primaryInstanceId', 'replicaThrough', 'replicas', 'retainedBytes',
    'retainedBytesBasis', 'seedDone', 'seedPhase', 'selfInstanceId', 'sourceInstanceId', 'sourceThrough',
  ], 'status answers the scalar cursors plus the bounded held-replica vector');
  assert.equal(status.primaryInstanceId, S.SELF);
  assert.equal(status.ownThrough, entries.length);
  assert.equal(status.seedDone, false);

  const page = S.db.populationHistoryMutate('ownPage', { poolId: pool, afterSeq: 0, limit: 100 });
  assert.equal(page.sourceInstanceId, S.SELF);
  assert.equal(page.entries.length, entries.length);
  assert.deepEqual(page.entries.map((row) => row.sourceSeq), entries.map((row) => row.source_seq), 'ownPage is dense and ordered');
  assert.equal(page.more, false);
  assert.equal(page.throughSeq, entries.length);
});

S.test('a foreign source, a foreign owner or an unsupported entity is never captured', () => {
  const pool = 'pool-foreign';
  pstoreAs.useAsPrimary(pool);
  const beforeCount = pstoreAs.journalRows(pool).entries.length;
  const foreignSource = S.db.populationHistoryMutate('captureOwn', { entry: pstoreAs.oneEntry('folder', 'f1', { sourceInstanceId: LEAF_A }) });
  assert.equal(foreignSource.captured, false);
  assert.equal(foreignSource.skipped, 'foreign_source');
  const foreignOwner = S.db.populationHistoryMutate('captureOwn', {
    entry: pstoreAs.oneEntry('folder', 'f2', { currentOwnerInstanceId: LEAF_A }),
  });
  assert.equal(foreignOwner.captured, false);
  assert.equal(foreignOwner.skipped, 'foreign_owner');
  const unsupported = S.db.populationHistoryMutate('captureOwn', { entry: pstoreAs.oneEntry('unknown_kind', 'f3') });
  assert.equal(unsupported.captured, false);
  assert.equal(unsupported.skipped, 'unsupported_entity');
  assert.ok(S.SUPPORTED_ENTITY_TYPES.includes('transcript_file'), 'the closed set carries the raw-file type');
  assert.equal(pstoreAs.journalRows(pool).entries.length, beforeCount, 'nothing foreign was journaled');
});

S.test('the journal\'s source sequence is its own: a legacy sync_hwm hole leaves it dense from 1', () => {
  const pool = 'pool-hwm';
  const { digest } = pstoreAs.useAsPrimary(pool);
  // A legacy feed for this source that is ALREADY at seq 5 — exactly the case the global outbox cannot
  // filter. The new journal must not care: its per-source namespace starts at 1.
  S.db.getDomainDb('core').prepare(
    "INSERT INTO sync_hwm (source_instance_id, last_seq, updated_at) VALUES (?, 5, datetime('now'))",
  ).run(LEAF_A);

  const leafEntry = (seq) => ({
    sourceInstanceId: LEAF_A,
    sourceSeq: seq,
    entry: {
      operationId: `leaf-op-${seq}`, entityType: 'folder', entityId: `leaf-${seq}`, op: 'upsert',
      payload: { folder: { id: seq } }, sourceInstanceId: LEAF_A, currentOwnerInstanceId: LEAF_A,
    },
  });
  const applied = S.db.populationHistoryMutate('applyUpload', {
    poolId: pool, assignmentDigest: digest, sourceInstanceId: LEAF_A, entries: [leafEntry(1), leafEntry(2)],
  });
  assert.equal(applied.ok, true);
  assert.equal(applied.throughSeq, 2);
  assert.equal(applied.applied, 2);

  const { entries, fanout } = pstoreAs.journalRows(pool);
  const leafSeqs = entries.filter((row) => row.source_instance_id === LEAF_A).map((row) => row.source_seq);
  assert.deepEqual(leafSeqs, [1, 2], 'the new per-source namespace starts at 1 and is dense');
  assert.equal(S.db.getSyncHighWaterMark(LEAF_A), 5, 'the legacy global hwm is untouched by the journal');
  assert.deepEqual(fanout.map((row) => row.fanout_seq), [1, 2]);
  assert.ok(fanout.every((row) => row.source_instance_id === LEAF_A));

  // A leaf never re-emits a foreign row: its own store cannot mint a fanout order at all.
  const leaf = pstoreAs.storeAs(LEAF_A);
  const notPrimary = pstoreAs.refusalOf(() => leaf('fanoutPage', { poolId: pool, afterSeq: 0 }));
  assert.equal(notPrimary.code, 'history_not_primary');
});

S.test('the bounded bootstrap pages by keyset and is idempotent — the retired raw-file phase enqueues nothing', () => {
  const pool = 'pool-seed';
  pstoreAs.useAsPrimary(pool);
  const d = S.db.getDomainDb('core');
  for (const name of ['seed-a', 'seed-b', 'seed-c', 'seed-d', 'seed-e']) {
    d.prepare('INSERT INTO folders (name) VALUES (?)').run(name);
  }
  const folderIds = d.prepare("SELECT id FROM folders WHERE name LIKE 'seed-%' ORDER BY id").all().map((row) => String(row.id));
  assert.equal(folderIds.length, 5);
  d.prepare('INSERT INTO prompts (title, content) VALUES (?, ?)').run('seed prompt', 'body');
  S.db.setSetting('hist.seed.setting', 'value-1');
  const stoppedSession = 'hist-seed-stopped';
  S.db.addStartupTask(stoppedSession, 'stopped', 'echo', [], S.cloneDir, null, 'pty', null);
  d.prepare("UPDATE startup_tasks SET status = 'exited' WHERE ctm_session_id = ?").run(stoppedSession);

  // ONE bounded page per call: a small limit proves the page (never the whole room) is what moves.
  const first = S.db.populationHistoryMutate('seed', { poolId: pool, limit: 2 });
  assert.equal(first.ok, true);
  assert.equal(first.captured, 2, 'a call captures at most `limit` rows — never the whole room');
  assert.equal(first.phase, 'folders');
  assert.notEqual(first.cursor, '', 'the keyset cursor is persisted on the source row');
  let step = first;
  let calls = 1;
  while (step.phase === 'folders' && calls < 10) {
    step = S.db.populationHistoryMutate('seed', { poolId: pool, limit: 2 });
    calls += 1;
  }
  assert.equal(step.phase, 'prompts', 'the keyset pages walk the folders phase to its end');
  assert.ok(calls >= 3, 'five rows at two per call is at least three calls');
  const folders = pstoreAs.journalRows(pool).entries.filter((row) => row.entity_type === 'folder');
  const capturedFolderIds = folders.map((row) => JSON.parse(row.entry_json).entityId);
  for (const id of folderIds) assert.ok(capturedFolderIds.includes(id), `folder ${id} was captured`);
  assert.equal(new Set(capturedFolderIds).size, capturedFolderIds.length, 'and exactly once');

  let guard = 0;
  while (!step.seedDone && guard < 20) {
    step = S.db.populationHistoryMutate('seed', { poolId: pool, limit: 100 });
    guard += 1;
  }
  assert.equal(step.phase, 'files', 'the metadata phases finish at the raw-file phase');
  // `phase` is the phase the walk is AT after the call, so `step.captured` counts the LAST `sessions`
  // page it moved — the raw-file phase is entered, not captured. Asking once more, with the walk sitting
  // on `files`, is the pure-settle form of "the files phase captures no metadata row" (the phase reads
  // nothing at all; it exists so a pending work list can drain).
  // The `transcripts`
  // producer kind is pinned OFF, so the walk reaches the raw-file phase and enqueues NOTHING — the
  // phase is what lets the seed finish, not a work list.
  assert.equal(step.pendingFiles, 0, 'the retired raw-file phase enqueues no job at all');
  assert.equal(step.seedDone, true, 'with no job pending the seed completes in the same walk');
  const settled = S.db.populationHistoryMutate('seed', { poolId: pool, limit: 100 });
  assert.equal(settled.captured, 0, 'the files phase captures no metadata row');
  assert.equal(settled.phase, 'done', 'and the walk is complete');
  assert.equal(
    S.db.getDomainDb('core').prepare('SELECT COUNT(*) AS n FROM population_history_file_seed WHERE pool_id = ?').get(pool).n, 0,
    'the bootstrap wrote no raw-file work-list row',
  );
  const status = S.db.populationHistoryMutate('status', { poolId: pool });
  assert.equal(status.seedDone, true);
  assert.equal(status.seedPhase, 'done');
  assert.equal(status.pendingFiles, 0);

  // Idempotent by construction: a full re-run of the bootstrap captures NOTHING new (deterministic
  // operation ids), so a restart cannot duplicate a seeded row.
  const replayed = S.db.populationHistoryMutate('seed', { poolId: pool, limit: 100 });
  assert.equal(replayed.captured, 0);
  assert.equal(replayed.done, true);
  const rows = pstoreAs.journalRows(pool).entries;
  const ids = rows.map((row) => row.operation_id);
  assert.equal(new Set(ids).size, ids.length, 'no operation id was journaled twice');
  assert.deepEqual(rows.map((row) => row.source_seq), rows.map((_row, index) => index + 1), 'the bootstrap filled the sequence densely');
  // The bootstrap reads ONE bounded page per call from the same keyset reader the store uses.
  const page = S.readSeedPage({ getTableDb: (table) => S.db.dbFor(table) }, { phase: 'folders', cursor: 0, limit: 2, selfInstanceId: S.SELF });
  assert.equal(page.rows.length, 2);
  assert.equal(page.exhausted, false);

  // A WHITESPACE-ONLY session id is a real row SQL returns. It must never be emitted, and — the bug
  // this pins — it must never be mistaken for the END of the phase: exhaustion is the SQL page size,
  // not the number of rows the loop accepted, or every later session would be silently lost.
  d.prepare(`INSERT OR REPLACE INTO startup_tasks (ctm_session_id, label, cwd, origin_instance_id, current_owner_instance_id)
    VALUES (' ', 'blank', ?, '', ?)`).run(S.cloneDir, S.SELF);
  d.prepare(`INSERT OR REPLACE INTO startup_tasks (ctm_session_id, label, cwd, origin_instance_id, current_owner_instance_id)
    VALUES ('!seed-after-blank', 'after', ?, '', ?)`).run(S.cloneDir, S.SELF);
  const seedDeps = {
    getTableDb: (table) => S.db.dbFor(table),
    projectStartupTask: (row) => row,
    sessionContentGeneration: () => 1,
  };
  const blank = S.readSeedPage(seedDeps, { phase: 'sessions', cursor: '', limit: 1, selfInstanceId: S.SELF });
  assert.deepEqual(blank.rows, [], 'the whitespace-only id is never emitted');
  assert.equal(blank.cursor, ' ', 'the keyset cursor advanced PAST the raw key it refused');
  assert.equal(blank.exhausted, false, 'a page with a skipped row is NOT the end of the phase');
  assert.equal(blank.nextPhase, 'sessions', 'so the phase does not advance early');
  const afterBlank = S.readSeedPage(seedDeps, { phase: 'sessions', cursor: blank.cursor, limit: 1, selfInstanceId: S.SELF });
  assert.equal(afterBlank.rows.length, 1, 'the later valid session is still reachable');
  assert.equal(afterBlank.rows[0].entityId, '!seed-after-blank');

  // The generation read follows the same rule as the transcript reader: a MISSING record keeps the
  // documented 1, but a THROWN read is a real failure and propagates (the owner rolls the seed back)
  // instead of inventing a generation for a row it never really read.
  assert.throws(() => S.readSeedPage({
    getTableDb: (table) => S.db.dbFor(table),
    projectStartupTask: (row) => row,
    sessionContentGeneration: () => { throw new Error('database is locked'); },
  }, { phase: 'sessions', cursor: '', limit: 100, selfInstanceId: S.SELF }), /database is locked/,
  'a real generation read failure propagates instead of defaulting to 1');
  const missingGeneration = S.readSeedPage({
    getTableDb: (table) => S.db.dbFor(table),
    projectStartupTask: (row) => row,
    sessionContentGeneration: () => undefined,
  }, { phase: 'sessions', cursor: '', limit: 100, selfInstanceId: S.SELF });
  assert.ok(missingGeneration.rows.length > 0, 'the phase still reads its sessions');
  assert.ok(missingGeneration.rows.every((row) => row.contentGeneration === 1),
    'a missing generation RECORD keeps the documented 1');
});

S.test('two leaves upload once each: the primary journals both sources and mints ONE fanout order', () => {
  const pool = 'pool-two-leaves';
  const { digest } = pstoreAs.useAsPrimary(pool);
  const leafEntry = (source, seq, entityId) => ({
    sourceInstanceId: source,
    sourceSeq: seq,
    entry: {
      operationId: `${source}-op-${seq}`, entityType: 'folder', entityId, op: 'upsert',
      payload: { folder: { id: seq, name: entityId } }, sourceInstanceId: source, currentOwnerInstanceId: source,
    },
  });
  const first = S.db.populationHistoryMutate('applyUpload', {
    poolId: pool, assignmentDigest: digest, sourceInstanceId: LEAF_A,
    entries: [leafEntry(LEAF_A, 1, 'a-one'), leafEntry(LEAF_A, 2, 'a-two')],
  });
  assert.equal(first.applied, 2);
  const second = S.db.populationHistoryMutate('applyUpload', {
    poolId: pool, assignmentDigest: digest, sourceInstanceId: LEAF_B, entries: [leafEntry(LEAF_B, 1, 'b-one')],
  });
  assert.equal(second.applied, 1);

  const { entries, fanout, sources } = pstoreAs.journalRows(pool);
  assert.deepEqual(fanout.map((row) => `${row.source_instance_id}#${row.source_seq}`),
    [`${LEAF_A}#1`, `${LEAF_A}#2`, `${LEAF_B}#1`], 'ONE pool-wide order across both sources');
  assert.deepEqual(fanout.map((row) => row.fanout_seq), [1, 2, 3]);
  assert.equal(entries.filter((row) => row.source_instance_id === LEAF_A).length, 2);
  assert.equal(entries.filter((row) => row.source_instance_id === LEAF_B).length, 1);
  const leafCursor = sources.find((row) => row.source_instance_id === LEAF_A);
  assert.equal(leafCursor.last_seq, 2, 'the same sources table records an accepted foreign cursor');
  assert.ok(leafCursor.stored_bytes > 0, 'retained bytes are accounted per source');

  // An EXACT retry of a whole page is idempotent: nothing is journaled twice, the ACK stays put.
  const retry = S.db.populationHistoryMutate('applyUpload', {
    poolId: pool, assignmentDigest: digest, sourceInstanceId: LEAF_A,
    entries: [leafEntry(LEAF_A, 1, 'a-one'), leafEntry(LEAF_A, 2, 'a-two')],
  });
  assert.equal(retry.applied, 0);
  assert.equal(retry.duplicate, 2);
  assert.equal(retry.throughSeq, 2);
  assert.equal(pstoreAs.journalRows(pool).entries.filter((row) => row.source_instance_id === LEAF_A).length, 2, 'a replayed page adds no row');

  // A second pool cannot reuse the same source sequence: the pool id is part of every key.
  const other = 'pool-two-leaves-b';
  const otherDigest = pstoreAs.useAsPrimary(other).digest;
  const otherApply = S.db.populationHistoryMutate('applyUpload', {
    poolId: other, assignmentDigest: otherDigest, sourceInstanceId: LEAF_A, entries: [leafEntry(LEAF_A, 1, 'a-one')],
  });
  assert.equal(otherApply.applied, 1);
  assert.equal(pstoreAs.journalRows(other).entries[0].source_seq, 1, 'the other pool starts its own namespace at 1');
});

S.test('a hole, a mixed-source page or a body-hash conflict is refused WHOLE: zero ACK, zero journal rows', () => {
  const pool = 'pool-refusals';
  const { digest } = pstoreAs.useAsPrimary(pool);
  const entry = (source, seq, extra = {}) => ({
    sourceInstanceId: source,
    sourceSeq: seq,
    entry: {
      operationId: `${source}-r-${seq}`, entityType: 'folder', entityId: `r-${source}-${seq}`, op: 'upsert',
      payload: { folder: { id: seq } }, sourceInstanceId: source, currentOwnerInstanceId: source, ...extra,
    },
  });
  const beforeCount = pstoreAs.journalRows(pool).entries.length;

  const hole = pstoreAs.refusalOf(() => S.db.populationHistoryMutate('applyUpload', {
    poolId: pool, assignmentDigest: digest, sourceInstanceId: LEAF_A, entries: [entry(LEAF_A, 2)],
  }));
  assert.equal(hole.code, 'history_sequence_gap');
  assert.equal(hole.status, 409);

  const mixed = pstoreAs.refusalOf(() => S.db.populationHistoryMutate('applyUpload', {
    poolId: pool, assignmentDigest: digest, sourceInstanceId: LEAF_A, entries: [entry(LEAF_A, 1), entry(LEAF_B, 2)],
  }));
  assert.equal(mixed.code, 'history_mixed_source');

  const unsupported = pstoreAs.refusalOf(() => S.db.populationHistoryMutate('applyUpload', {
    poolId: pool, assignmentDigest: digest, sourceInstanceId: LEAF_A,
    entries: [{ ...entry(LEAF_A, 1), entry: { ...entry(LEAF_A, 1).entry, entityType: 'not_a_type' } }],
  }));
  assert.equal(unsupported.code, 'history_unsupported_entity');

  assert.equal(pstoreAs.journalRows(pool).entries.length, beforeCount, 'a refused page wrote NOTHING (whole-page validation)');

  // Accepted once, then the SAME operation id with a different body is a coded divergence.
  const ok = S.db.populationHistoryMutate('applyUpload', {
    poolId: pool, assignmentDigest: digest, sourceInstanceId: LEAF_A, entries: [entry(LEAF_A, 1)],
  });
  assert.equal(ok.applied, 1);
  const conflict = pstoreAs.refusalOf(() => S.db.populationHistoryMutate('applyUpload', {
    poolId: pool, assignmentDigest: digest, sourceInstanceId: LEAF_A,
    entries: [{ ...entry(LEAF_A, 1), entry: { ...entry(LEAF_A, 1).entry, payload: { folder: { id: 99 } } } }],
  }));
  assert.equal(conflict.code, 'history_entry_conflict');

  // The wrong assignment digest is refused before anything else.
  const digestRefusal = pstoreAs.refusalOf(() => S.db.populationHistoryMutate('applyUpload', {
    poolId: pool, assignmentDigest: 'f'.repeat(64), sourceInstanceId: LEAF_A, entries: [entry(LEAF_A, 2)],
  }));
  assert.equal(digestRefusal.code, 'population_assignment_mismatch');
  assert.equal(pstoreAs.journalRows(pool).entries.length, beforeCount + 1, 'exactly the one accepted entry exists');
});

S.test('a native refusal rolls the journal and the cursor back before any ACK', () => {
  const pool = 'pool-native-refusal';
  const { digest } = pstoreAs.useAsPrimary(pool);
  const d = S.db.getDomainDb('core');
  const sessionId = 'hist-native-refusal';
  S.db.addStartupTask(sessionId, 'gen', 'echo', [], S.cloneDir, null, 'pty', null);
  d.prepare('UPDATE startup_tasks SET content_generation = 3 WHERE ctm_session_id = ?').run(sessionId);

  const stale = {
    sourceInstanceId: LEAF_A,
    sourceSeq: 1,
    entry: {
      operationId: 'stale-generation-op', entityType: 'ctm_session', entityId: sessionId, op: 'upsert',
      payload: { sessionId, task: { ctm_session_id: sessionId }, contentGeneration: 1 },
      contentGeneration: 1, sourceInstanceId: LEAF_A, currentOwnerInstanceId: LEAF_A,
    },
  };
  const beforeRefusal = pstoreAs.journalRows(pool); // the baseline this refusal must leave untouched
  const refusal = pstoreAs.refusalOf(() => S.db.populationHistoryMutate('applyUpload', {
    poolId: pool, assignmentDigest: digest, sourceInstanceId: LEAF_A, entries: [stale],
  }));
  assert.equal(refusal.code, 'history_apply_refused');
  assert.equal(refusal.reason, 'content_generation_stale', 'the native owner/generation guard decides, before any ACK');
  // A refusal is compared against the SNAPSHOT taken before it, not against an arbitrary zero: this
  // box legitimately captures its OWN rows (the startup-task producer above), so "0 rows" was never the
  // contract — "nothing from THIS page was accepted" is. The absolute assertions below are the real
  // rollback proof: no foreign row, no foreign cursor, no fanout mapping, and no ACK.
  const after = pstoreAs.journalRows(pool);
  assert.ok(!after.entries.some((row) => row.source_instance_id === LEAF_A), 'the refused foreign entry was rolled back');
  assert.ok(!after.sources.some((row) => row.source_instance_id === LEAF_A), 'no cursor moved for a refused page');
  assert.equal(after.fanout.length, beforeRefusal.fanout.length, 'the refusal minted no fanout mapping');
  assert.deepEqual(
    after.entries.map((row) => `${row.source_instance_id}:${row.source_seq}`),
    beforeRefusal.entries.map((row) => `${row.source_instance_id}:${row.source_seq}`),
    'every row that existed before the refusal is unchanged — and nothing was added',
  );
  assert.equal(after.replicas.length, beforeRefusal.replicas.length, 'no replica cursor advanced');
});

S.test('the standby replays the primary fanout page: raw metadata only, and mints no order of its own', () => {
  const pool = 'pool-replica';
  const { digest } = pstoreAs.useAsPrimary(pool);
  // This case used to plan a REAL
  // transcript chunk with `planTranscriptFileOps` and watch the standby assemble it byte-identically.
  // That producer and its transport are retired, so the page below carries METADATA only — and the two
  // contracts that still matter are asserted: the standby replays the whole page under its own logical
  // keys, and it mints NO fanout order of its own (no re-emission cycle).
  const replicasBefore = S.db.dbFor('sync_transcript_replicas')
    .prepare('SELECT COUNT(*) AS n FROM sync_transcript_replicas').get().n;

  S.db.addStartupTask('hist-replica-session', 'replica', 'echo', [], S.cloneDir, null, 'pty', null);
  const own = S.db.populationHistoryMutate('captureOwn', { entry: pstoreAs.oneEntry('folder', 'replica-own') });
  assert.equal(own.captured, true);
  assert.ok(own.fanoutSeq >= 1);
  for (const [source, seq] of [[LEAF_A, 1], [LEAF_B, 1]]) {
    const applied = S.db.populationHistoryMutate('applyUpload', {
      poolId: pool, assignmentDigest: digest, sourceInstanceId: source,
      entries: [{
        sourceInstanceId: source, sourceSeq: seq,
        entry: {
          operationId: `${source}-rep-${seq}`, entityType: 'folder', entityId: `${source}-rep`, op: 'upsert',
          payload: { folder: { id: seq } }, sourceInstanceId: source, currentOwnerInstanceId: source,
        },
      }],
    });
    assert.equal(applied.applied, 1);
  }

  const page = S.db.populationHistoryMutate('fanoutPage', { poolId: pool, afterSeq: 0, limit: 100 });
  const sourcesInPage = page.entries.map((row) => row.sourceInstanceId);
  assert.ok(sourcesInPage.includes(LEAF_A) && sourcesInPage.includes(LEAF_B) && sourcesInPage.includes(S.SELF), 'the fanout mixes every source');
  assert.deepEqual(page.entries.map((row) => row.fanoutSeq), page.entries.map((_row, index) => index + 1));
  assert.equal(
    page.entries.some((row) => ['transcript_file', 'transcript_manifest'].includes(row.entry && row.entry.entityType)), false,
    'no transcript entity travels in the feed any more',
  );

  pstoreAs.clearPoolJournal(pool); // the standby has never seen this pool: its journal starts empty
  const standby = pstoreAs.storeAs(STANDBY);
  const replayed = standby('applyReplica', { poolId: pool, assignmentDigest: digest, primaryInstanceId: S.SELF, entries: page.entries });
  assert.equal(replayed.ok, true);
  assert.equal(replayed.applied, page.entries.length);
  assert.equal(replayed.throughSeq, page.entries[page.entries.length - 1].fanoutSeq);

  const replica = pstoreAs.journalRows(pool);
  assert.equal(replica.replicas.length, 1);
  assert.equal(replica.replicas[0].primary_instance_id, S.SELF);
  assert.equal(replica.replicas[0].last_seq, page.entries[page.entries.length - 1].fanoutSeq);
  assert.equal(replica.fanout.length, 0, 'the replica minted NO order of its own (no re-emission cycle)');
  assert.equal(replica.entries.length, page.entries.length, 'every raw entry was stored under its own logical keys');
  // Replaying a feed writes NO `sync_transcript_replicas` row — the retired copy was its
  // only writer.
  assert.equal(
    S.db.dbFor('sync_transcript_replicas').prepare('SELECT COUNT(*) AS n FROM sync_transcript_replicas').get().n,
    replicasBefore, 'a replica replay creates no sync_transcript_replicas row',
  );

  // The standby refuses to serve or mint a fanout page of its own.
  const notPrimary = pstoreAs.refusalOf(() => standby('fanoutPage', { poolId: pool, afterSeq: 0 }));
  assert.equal(notPrimary.code, 'history_not_primary');
  // A replay of the same page is idempotent, and never re-applies over the standby's own rows.
  const again = standby('applyReplica', { poolId: pool, assignmentDigest: digest, primaryInstanceId: S.SELF, entries: page.entries });
  assert.equal(again.applied, 0);
  assert.equal(again.duplicate, page.entries.length);
});

/**
 * Pin the owner's population assignment for a pool with an EXPLICIT coordinator ORDER — `coordinatorIds[0]`
 * is the primary and `[1]` the standby, exactly as the shared contract reads them — so a test can put
 * THIS box in the standby slot and later promote it. That is the real coordinator switch that leaves a
 * freshly promoted primary's fanout log starting MID-journal.
 */
function pinAssignment(poolId, coordinatorIds, { revision = 1, historyMode = 'existing', enabled = true } = {}) {
  const role = S.db.hubRoleStoreMutate('read', {}).role;
  S.db.hubRoleStoreMutate('commit', {
    requestId: `hist-mid-role-${(role ? role.revision : 0) + 1}`,
    actorPrincipalId: 'owner',
    preflightId: 'hist-mid-preflight',
    expectedRevision: role ? role.revision : 0,
    enabled,
    historyMode,
    coordinatorIds: [],
  });
  const current = S.db.hubRoleStoreMutate('populationRead', {}).population;
  const assignment = { poolId, authorityId: 'owner-pinned-1', revision, coordinatorIds };
  S.db.hubRoleStoreMutate('populationSet', { assignment, expectedRevision: current ? current.revision : 0 });
  return { assignment, digest: S.assignmentDigest(assignment) };
}

/** The LOWEST source_seq this pool's fanout log names — the cheap read that shows "starts mid-journal". */
function fanoutMinSourceSeq(poolId) {
  return S.db.getDomainDb('core')
    .prepare('SELECT MIN(source_seq) AS m FROM population_history_fanout WHERE pool_id = ?').get(poolId).m;
}

S.test('a primary whose fanout log started mid-journal completes it before serving a fresh standby', () => {
  const pool = 'pool-mid-journal';
  const K = 3;

  // 1. This box journals its OWN rows while it is NOT the pool primary: a pool member captures locally,
  //    but only the primary mints the pool-wide fanout order.
  pinAssignment(pool, [STANDBY, S.SELF]);
  for (let seq = 1; seq <= K; seq += 1) {
    const captured = S.db.populationHistoryMutate('captureOwn', { entry: pstoreAs.oneEntry('folder', `mid-own-${seq}`) });
    assert.equal(captured.captured, true);
    assert.equal(captured.fanoutSeq, null, 'a non-primary mints no fanout mapping');
  }
  assert.equal(pstoreAs.journalRows(pool).fanout.length, 0, 'the pre-promotion rows have no fanout mapping at all');

  // 2. PROMOTION: the same box now captures, and the fresh primary mints its ONE pool-wide order —
  //    starting at fanout_seq 1, which names source_seq K+1. That IS the live defect.
  const { digest } = pinAssignment(pool, [S.SELF, STANDBY], { revision: 2 });
  for (let seq = K + 1; seq <= K + 2; seq += 1) {
    const captured = S.db.populationHistoryMutate('captureOwn', { entry: pstoreAs.oneEntry('folder', `mid-own-${seq}`) });
    assert.equal(captured.fanoutSeq, seq - K, 'the promoted primary mints from 1: its log starts mid-journal');
  }
  const start = pstoreAs.journalRows(pool);
  assert.equal(start.entries.length, K + 2);
  assert.equal(start.fanout.length, 2, 'the stale log covers ONLY the post-promotion rows');
  assert.equal(start.fanout[0].source_seq, K + 1, 'fanout #1 names the first POST-promotion entry — the defect');

  // 3. A MID-FEED page (afterSeq > 0) never rebuilds — the repair is only for a receiver that
  //    holds NOTHING from this primary, so a cursor already mid-feed is never renumbered under it.
  const midFeed = S.db.populationHistoryMutate('fanoutPage', { poolId: pool, afterSeq: 1, limit: 100 });
  assert.equal(midFeed.ok, true);
  assert.equal(midFeed.entries.length, 1, 'only the rows above the cursor');
  assert.equal(fanoutMinSourceSeq(pool), K + 1, 'a mid-feed page left the stale log exactly as it was');

  // 4. The receiver's FIRST page (afterSeq === 0) completes the log from the journal. THIS is the call
  //    the driver makes for a receiver whose cursor is 0.
  const page = S.db.populationHistoryMutate('fanoutPage', { poolId: pool, afterSeq: 0, limit: 100 });
  assert.equal(page.ok, true);

  // 5. The FRESH standby takes that page. BEFORE the repair this page began at source seq K+1 and
  //    the receiver refused it `history_sequence_gap` (nothing committed, and the driver re-sent the
  //    identical page on every tick) — asserted FIRST on purpose, so the red run names that refusal.
  pstoreAs.clearPoolJournal(pool); // the standby has never seen this pool: its cursor is 0
  const standby = pstoreAs.storeAs(STANDBY);
  const refusal = pstoreAs.refusalOf(() => standby('applyReplica', {
    poolId: pool, assignmentDigest: digest, primaryInstanceId: S.SELF, entries: page.entries,
  }));
  assert.equal(refusal, null, refusal ? `${refusal.code}: ${refusal.message}` : 'the standby committed the page');

  assert.equal(page.entries.length, K + 2, 'every journaled entry is mapped');
  assert.deepEqual(page.entries.map((row) => row.fanoutSeq), page.entries.map((_row, index) => index + 1),
    'the fanout order is dense from 1');
  assert.deepEqual(page.entries.map((row) => row.sourceSeq), [1, 2, 3, 4, 5], 'per source dense from 1');
  assert.ok(page.entries.every((row) => row.sourceInstanceId === S.SELF), 'one source, every entry');
  const replica = pstoreAs.journalRows(pool);
  assert.deepEqual(replica.entries.map((row) => row.source_seq), [1, 2, 3, 4, 5],
    'the standby holds every entry, per source dense from 1');
  assert.equal(replica.replicas[0].primary_instance_id, S.SELF);
  assert.equal(replica.replicas[0].last_seq, K + 2, 'the receiver cursor advanced past 0');
  assert.equal(replica.fanout.length, 0, 'the replica minted no order of its own (no re-emission cycle)');

  // 6. The standby's append put the entries back with NO fanout mapping, so the next fresh-page
  //    call repairs the log again — and the call AFTER that is a NO-OP. A rebuild DELETEs the fanout rows
  //    and re-mints them (with a fresh created_at), so a sentinel planted in the complete log can only
  //    survive if nothing rewrote it.
  const repaired = S.db.populationHistoryMutate('fanoutPage', { poolId: pool, afterSeq: 0, limit: 100 });
  assert.equal(repaired.entries.length, K + 2, 'the log is complete again');
  S.db.getDomainDb('core')
    .prepare('UPDATE population_history_fanout SET created_at = 424242 WHERE pool_id = ?').run(pool);
  const second = S.db.populationHistoryMutate('fanoutPage', { poolId: pool, afterSeq: 0, limit: 100 });
  assert.equal(second.entries.length, K + 2, 'the complete log serves the same page');
  assert.ok(pstoreAs.journalRows(pool).fanout.every((row) => row.created_at === 424242),
    'the already-complete log was served AS-IS (the second call rewrote nothing)');

  // 7. A hole INSIDE a source is still refused — a fanout-DENSE page whose source skips a seq is
  //    exactly what the per-source density check exists for, and the repair never relaxes it.
  const holedPool = 'pool-mid-journal-hole';
  const holed = pinAssignment(holedPool, [S.SELF, STANDBY]);
  const holedStandby = pstoreAs.storeAs(STANDBY);
  const holedEntry = (seq, fanoutSeq) => ({
    fanoutSeq,
    sourceInstanceId: LEAF_A,
    sourceSeq: seq,
    entry: {
      operationId: `mid-hole-${seq}`, entityType: 'folder', entityId: `mid-hole-${seq}`, op: 'upsert',
      payload: { folder: { id: seq } }, sourceInstanceId: LEAF_A, currentOwnerInstanceId: LEAF_A,
    },
  });
  const hole = pstoreAs.refusalOf(() => holedStandby('applyReplica', {
    poolId: holedPool, assignmentDigest: holed.digest, primaryInstanceId: S.SELF,
    entries: [holedEntry(1, 1), holedEntry(3, 2)],
  }));
  assert.equal(hole.code, 'history_sequence_gap', 'a hole inside a source is still refused');
  assert.equal(hole.sourceInstanceId, LEAF_A);
  assert.equal(pstoreAs.journalRows(holedPool).entries.length, 0, 'the refusal committed nothing');
});

/* ------------------------------------------------------------------------------------------------
 * Every journal reader
 * accepts a page with HOLES and never reorders. The page carries the cursor the sender paged from
 * (`afterSeq`); an absent echo is an OLD SENDER and keeps today's exact `cursor + 1` rule.
 * ---------------------------------------------------------------------------------------------- */

S.test('an upload page with a HOLE above the cursor applies iff it echoes the reader\'s cursor — and never reorders or writes below it', () => {
  const pool = 'pool-gap-upload';
  const { digest } = pstoreAs.useAsPrimary(pool);
  const wrapper = (seq) => ({
    sourceInstanceId: LEAF_A,
    sourceSeq: seq,
    entry: {
      operationId: `${LEAF_A}-gap-op-${seq}`, entityType: 'folder', entityId: `gap-${seq}`, op: 'upsert',
      payload: { folder: { id: seq } }, sourceInstanceId: LEAF_A, currentOwnerInstanceId: LEAF_A,
    },
  });
  const upload = (entries, args = {}) => S.db.populationHistoryMutate('applyUpload', {
    poolId: pool, assignmentDigest: digest, sourceInstanceId: LEAF_A, entries, ...args,
  });
  const sourceRow = () => pstoreAs.journalRows(pool).sources.find((row) => row.source_instance_id === LEAF_A);
  const leafSeqs = () => pstoreAs.journalRows(pool).entries
    .filter((row) => row.source_instance_id === LEAF_A).map((row) => row.source_seq);

  // The leaf's journal was PRUNED by hand: it holds 1..2 and 6..7, never 3..5. Its first page is
  // normal (`afterSeq: 0`) and the primary mints its ONE pool-wide order as it journals.
  const first = upload([wrapper(1), wrapper(2)], { afterSeq: 0 });
  assert.equal(first.applied, 2);
  assert.equal(first.throughSeq, 2);
  assert.equal(sourceRow().last_seq, 2, 'the cursor is the reader\'s own');
  assert.deepEqual(pstoreAs.journalRows(pool).fanout.map((row) => row.fanout_seq), [1, 2]);

  // The SAME page WITHOUT the echo is an old sender and keeps `cursor + 1` — refused, and
  // NOTHING is written (the whole page is validated before any effect).
  const oldFormat = pstoreAs.refusalOf(() => upload([wrapper(6), wrapper(7)]));
  assert.equal(oldFormat.code, 'history_sequence_gap');
  assert.equal(oldFormat.check, 'upload_gap');
  assert.equal(oldFormat.expectedSeq, 3, 'the exact cursor + 1 rule');
  assert.equal(oldFormat.actualSeq, 6);
  assert.deepEqual(leafSeqs(), [1, 2], 'the refused page committed nothing');

  // A page whose afterSeq is NOT this reader's cursor is refused — in either direction, so a
  // sender that believes we are AHEAD (it skipped rows) and one that believes we are BEHIND both stop.
  for (const wrong of [1, 3, 0]) {
    const refusal = pstoreAs.refusalOf(() => upload([wrapper(6), wrapper(7)], { afterSeq: wrong }));
    assert.equal(refusal.code, 'history_page_mismatch', `afterSeq ${wrong} is not this reader's cursor`);
    assert.equal(refusal.check, 'upload_after_seq');
    assert.equal(refusal.expectedSeq, 2, 'the cursor this reader answered with');
    assert.equal(refusal.actualSeq, wrong, 'what the page echoed');
  }
  assert.deepEqual(leafSeqs(), [1, 2], 'no mismatch committed anything');

  // With the RIGHT echo the hole is accepted, the cursor lands on the leaf's max, and the
  // primary's state for that source is the leaf's latest state.
  const hole = upload([wrapper(6), wrapper(7)], { afterSeq: 2 });
  assert.equal(hole.committed, true);
  assert.equal(hole.applied, 2);
  assert.equal(hole.throughSeq, 7);
  assert.equal(sourceRow().last_seq, 7, 'the cursor landed on the leaf\'s max');
  assert.deepEqual(leafSeqs(), [1, 2, 6, 7], 'the hole is RETAINED as a hole — nothing is backfilled or renumbered');
  assert.deepEqual(pstoreAs.journalRows(pool).fanout.map((row) => row.fanout_seq), [1, 2, 3, 4],
    'the fanout log grew by APPENDING above MAX, in arrival order');

  // A page that repeats a seq above the cursor is not strictly increasing — refused whole-page.
  const repeated = pstoreAs.refusalOf(() => upload([wrapper(8), wrapper(8)], { afterSeq: 7 }));
  assert.equal(repeated.code, 'history_invalid', 'a gap-tolerant page is still strictly increasing');
  assert.deepEqual(leafSeqs(), [1, 2, 6, 7]);

  // A page that DECREASES a source (a backfilled seq after a later one) is a REORDER — refused too.
  const reordered = pstoreAs.refusalOf(() => upload([wrapper(9), wrapper(8)], { afterSeq: 7 }));
  assert.equal(reordered.code, 'history_invalid', 'a gap-tolerant page never reorders a source');
  assert.deepEqual(leafSeqs(), [1, 2, 6, 7]);

  // Inserting BELOW the cursor is never allowed: a row at or below it that the journal does NOT hold is a
  // conflict (the pruned prefix is not a licence to write underneath the cursor).
  const below = pstoreAs.refusalOf(() => upload([wrapper(3)], { afterSeq: 7 }));
  assert.equal(below.code, 'history_entry_conflict');
  assert.equal(below.check, 'upload_duplicate_missing', 'a missing below-cursor row is a conflict, never a write');
  assert.deepEqual(leafSeqs(), [1, 2, 6, 7]);

  // And a REPLAY of an already-journaled prefix is still a verified duplicate, never a blind ACK.
  const replay = upload([wrapper(6), wrapper(7)], { afterSeq: 7 });
  assert.equal(replay.applied, 0);
  assert.equal(replay.duplicate, 2);
});

S.test('a journal COMPACTED together with its fanout rows stays COVERED — completeFanoutLog never runs, no fanout_seq changes', () => {
  const pool = 'pool-gap-compacted';
  const { journalIsCovered } = require('../../../lib/storage/population-history-gaps');
  pstoreAs.useAsPrimary(pool);
  for (let seq = 1; seq <= 5; seq += 1) {
    S.db.populationHistoryMutate('captureOwn', { entry: pstoreAs.oneEntry('folder', `cmp-own-${seq}`) });
  }
  assert.deepEqual(pstoreAs.journalRows(pool).fanout.map((row) => row.fanout_seq), [1, 2, 3, 4, 5]);

  // COMPACTION: delete source_seq 1..2 AND their fanout rows in ONE
  // step. Per-source counts still agree and no fanout row dangles, so the log stays COVERED — a compacted
  // PREFIX does NOT trip the mid-journal repair (the coverage rule no longer looks at MIN(source_seq) == 1).
  const core = S.db.getDomainDb('core');
  core.prepare('DELETE FROM population_history_fanout WHERE pool_id = ? AND source_seq <= 2').run(pool);
  core.prepare('DELETE FROM population_history_entries WHERE pool_id = ? AND source_seq <= 2').run(pool);
  assert.equal(journalIsCovered(core, pool), true,
    'a row deleted WITH its mapping leaves the log covered — no rebuild, no renumbering');

  // A sentinel: a rebuild DELETEs and re-mints every row with a fresh created_at, so a surviving sentinel
  // is the proof that completeFanoutLog was never invoked.
  core.prepare('UPDATE population_history_fanout SET created_at = 424242 WHERE pool_id = ?').run(pool);
  const before = pstoreAs.journalRows(pool).fanout.map((row) => [row.fanout_seq, row.source_seq, row.created_at]);

  const page = S.db.populationHistoryMutate('fanoutPage', { poolId: pool, afterSeq: 0, limit: 100 });
  assert.equal(page.ok, true);
  assert.equal(page.afterSeq, 0, 'the page echoes the cursor it was asked for');
  assert.deepEqual(page.entries.map((row) => row.fanoutSeq), [3, 4, 5], 'the compacted log serves only the SURVIVING rows');
  assert.deepEqual(page.entries.map((row) => row.sourceSeq), [3, 4, 5],
    'the hole is served AS a hole — nothing backfilled, nothing renumbered');
  const after = pstoreAs.journalRows(pool).fanout.map((row) => [row.fanout_seq, row.source_seq, row.created_at]);
  assert.deepEqual(after, before, 'the fanout rows are byte-identical — completeFanoutLog changed nothing');

  // And a MID-FEED page never even reaches the repair.
  const midFeed = S.db.populationHistoryMutate('fanoutPage', { poolId: pool, afterSeq: 3, limit: 100 });
  assert.equal(midFeed.afterSeq, 3);
  assert.deepEqual(midFeed.entries.map((row) => row.sourceSeq), [4, 5], 'only the rows above the cursor');
});

S.test('a replica page with fanout holes applies against the echo; without it, or out of order, it is refused', () => {
  const pool = 'pool-gap-replica';
  const { digest } = pstoreAs.useAsPrimary(pool);
  pstoreAs.clearPoolJournal(pool); // a REAL fresh receiver: this box has never seen the pool
  const standby = pstoreAs.storeAs(STANDBY);
  const row = (fanoutSeq, sourceInstanceId, sourceSeq) => ({
    fanoutSeq,
    sourceInstanceId,
    sourceSeq,
    entry: {
      operationId: `${sourceInstanceId}-app-${sourceSeq}`, entityType: 'folder', entityId: `${sourceInstanceId}-app-${sourceSeq}`, op: 'upsert',
      payload: { folder: { id: sourceSeq } }, sourceInstanceId, currentOwnerInstanceId: sourceInstanceId,
    },
  });
  // A compacted log served with HOLES: fanout_seq 1 and 4 were pruned, and each source's OWN rows are
  // strictly increasing inside the page (a source is never reordered).
  const entries = [row(2, LEAF_A, 2), row(3, LEAF_B, 5), row(5, LEAF_A, 3), row(6, LEAF_B, 8)];
  const replica = (args) => standby('applyReplica', {
    poolId: pool, assignmentDigest: digest, primaryInstanceId: S.SELF, ...args,
  });

  // An OLD-FORMAT page (no echo) keeps `cursor + 1` — the fanout hole is refused.
  const oldFormat = pstoreAs.refusalOf(() => replica({ entries }));
  assert.equal(oldFormat.code, 'history_sequence_gap');
  assert.equal(oldFormat.check, 'replica_fanout_gap');
  assert.equal(pstoreAs.journalRows(pool).entries.length, 0, 'the refusal committed nothing');

  // An echo that is NOT this replica's cursor is refused, whatever the page's own order.
  const mismatch = pstoreAs.refusalOf(() => replica({ entries, afterSeq: 1 }));
  assert.equal(mismatch.code, 'history_page_mismatch');
  assert.equal(mismatch.check, 'replica_after_seq');
  assert.equal(mismatch.expectedSeq, 0, 'this replica\'s cursor for the primary');
  assert.equal(mismatch.actualSeq, 1);

  // An out-of-order page (fanout_seq not strictly increasing) is still refused.
  const backwards = pstoreAs.refusalOf(() => replica({ entries: [row(2, LEAF_A, 2), row(1, LEAF_A, 3)], afterSeq: 0 }));
  assert.equal(backwards.code, 'history_invalid');
  assert.equal(pstoreAs.journalRows(pool).entries.length, 0, 'nothing partial was written');

  // A SOURCE whose seqs DECREASE inside the page is a REORDER — refused, so an older
  // version of a key can never be applied over a newer one.
  const reorder = pstoreAs.refusalOf(() => replica({ entries: [row(2, LEAF_A, 3), row(3, LEAF_A, 2)], afterSeq: 0 }));
  assert.equal(reorder.code, 'history_invalid', 'a reordered source is never applied');
  // A REPEAT of a source seq above the cursor is not strictly increasing either.
  const repeat = pstoreAs.refusalOf(() => replica({ entries: [row(2, LEAF_A, 2), row(3, LEAF_A, 2)], afterSeq: 0 }));
  assert.equal(repeat.code, 'history_invalid');

  // With the RIGHT echo the whole page applies — holes, interleaving and gaps and all.
  const applied = replica({ entries, afterSeq: 0 });
  assert.equal(applied.ok, true);
  assert.equal(applied.committed, true);
  assert.equal(applied.applied, 4);
  assert.equal(applied.throughSeq, 6, 'the cursor landed on the last fanout seq');
  const rows = pstoreAs.journalRows(pool);
  assert.deepEqual(
    rows.entries.map((r) => `${r.source_instance_id}#${r.source_seq}`),
    [`${LEAF_A}#2`, `${LEAF_A}#3`, `${LEAF_B}#5`, `${LEAF_B}#8`],
    'each source keeps its holes — nothing backfilled, nothing renumbered',
  );
  assert.equal(rows.fanout.length, 0, 'the replica minted no order of its own (no re-emission cycle)');
  assert.equal(rows.replicas[0].last_seq, 6);

  // A row AT OR BELOW a source's cursor that the journal does NOT hold can never be inserted —
  // that is exactly the backfill/reorder the cursor exists to stop.
  const below = pstoreAs.refusalOf(() => replica({ entries: [row(7, LEAF_A, 1)], afterSeq: 6 }));
  assert.equal(below.code, 'history_entry_conflict');
  assert.equal(below.check, 'replica_duplicate_missing', 'a missing below-cursor row is a conflict, never a write');

  // The echo the driver sends next is the ADVANCED cursor: the stale page is refused, the current one
  // is a verified replay — idempotent retry survives, a stale frame does not.
  const stale = pstoreAs.refusalOf(() => replica({ entries, afterSeq: 0 }));
  assert.equal(stale.code, 'history_page_mismatch', 'the stale echo is refused: our cursor moved to 6');
  const replay = replica({ entries, afterSeq: 6 });
  assert.equal(replay.applied, 0);
  assert.equal(replay.duplicate, 4);
});

S.test('this build ADVERTISES history_gaps_v1, and the wire accepts the afterSeq echo it sends', () => {
  const driver = require('../../../lib/population-history');
  const api = require('../../../lib/api/population-history');
  // This build advertises ONE
  // reader capability — the gap reader. `transcript_manifest_v1` is RETIRED: no manifest is ever
  // requested or shipped between machines, so the driver no longer advertises it.
  assert.deepEqual([...driver.OWN_CAPABILITIES], ['history_gaps_v1'],
    'this build advertises the gap reader ONLY');
  assert.equal(driver.OWN_CAPABILITIES.includes('transcript_manifest_v1'), false,
    'the retired manifest capability is no longer advertised');

  // The intersection rule, on the exported pure helper: our own set is NON-empty, so a roster
  // that answers with it intersects to it, and any member that lacks it (or has not answered) empties it.
  const d = {
    selfInstanceId: S.SELF,
    configuration: {
      currentPopulationConfiguration: () => ({ poolId: 'pool-gap-cap', coordinatorIds: [S.SELF, STANDBY] }),
      activePoolId: () => 'pool-gap-cap',
    },
  };
  assert.deepEqual(driver.poolCapabilitiesFor(new Map([[STANDBY, ['history_gaps_v1']]]), d), ['history_gaps_v1'],
    'every member advertises it => the pool intersection carries it');
  assert.deepEqual(driver.poolCapabilitiesFor(new Map(), d), [],
    'a roster member nobody has heard from empties the intersection');
  assert.deepEqual(driver.poolCapabilitiesFor(new Map([[STANDBY, ['transcript_manifest_v1']]]), d), [],
    'a member advertising ONLY the retired manifest capability intersects to nothing');
  assert.deepEqual(driver.poolCapabilitiesFor(new Map([[STANDBY, ['some_other_v9']]]), d), [],
    'a member advertising something NEITHER side holds empties the intersection');

  // The RECEIVER's closed envelope now carries the echo AND the two chunk fields (`manifests`
  // for a wants request, `chunks` for a chunk page) — both always present, empty on a plain page.
  const self = S.SELF;
  const accepted = api.validateEnvelope({ v: 1, op: 'replica', targetInstanceId: self, entries: [], afterSeq: 3 }, self);
  assert.deepEqual(accepted,
    { ok: true, op: 'replica', entries: [], more: false, seedDone: false, afterSeq: 3, manifests: [], chunks: [] });
  const absent = api.validateEnvelope({ v: 1, op: 'replica', targetInstanceId: self, entries: [] }, self);
  assert.equal(absent.ok, true);
  assert.equal(absent.afterSeq, undefined, 'an old sender simply carries no echo');
  for (const bad of ['3', 1.5, -1, null, true]) {
    const refused = api.validateEnvelope({ v: 1, op: 'replica', targetInstanceId: self, entries: [], afterSeq: bad }, self);
    assert.equal(refused.ok, false, `afterSeq ${JSON.stringify(bad)} must be refused`);
    assert.equal(refused.field, 'afterSeq', 'never coerced into a cursor');
  }
  assert.ok(api.ENVELOPE_FIELDS.includes('afterSeq'), 'the field is part of the CLOSED envelope');
});

S.test('the replica never overwrites its own captured row when the primary\'s copy disagrees', () => {
  const pool = 'pool-self-compare';
  const { digest } = pstoreAs.useAsPrimary(pool);
  const standby = pstoreAs.storeAs(STANDBY);
  // The standby is a pool member too: it captures its OWN entry first (its local journal is its own).
  const owned = {
    operationId: 'standby-own-1', entityType: 'folder', entityId: 'standby-owned', op: 'upsert',
    payload: { folder: { id: 7, name: 'mine' } }, sourceInstanceId: STANDBY, currentOwnerInstanceId: STANDBY,
  };
  const captured = standby('captureOwn', { entry: owned });
  assert.equal(captured.captured, true, 'the standby captures its own row (a member of the pool)');
  assert.equal(captured.fanoutSeq, null, 'a non-primary mints no fanout order');
  const fanoutSeq = pstoreAs.journalRows(pool).fanout.length + 1;

  const mismatched = pstoreAs.refusalOf(() => standby('applyReplica', {
    poolId: pool, assignmentDigest: digest, primaryInstanceId: S.SELF,
    entries: [{
      fanoutSeq, sourceInstanceId: STANDBY, sourceSeq: 1,
      entry: { ...owned, payload: { folder: { id: 7, name: 'somebody else' } } },
    }],
  }));
  assert.equal(mismatched.code, 'history_entry_conflict', 'a foreign copy never overwrites our own captured bytes');
  const rows = pstoreAs.journalRows(pool).entries.filter((row) => row.source_instance_id === STANDBY);
  assert.equal(rows.length, 1);
  assert.deepEqual(JSON.parse(rows[0].entry_json).payload, { folder: { id: 7, name: 'mine' } }, 'our own row is untouched');

  // The agreeing copy is a duplicate: skipped, never re-applied over ourselves.
  const agreed = standby('applyReplica', {
    poolId: pool, assignmentDigest: digest, primaryInstanceId: S.SELF,
    entries: [{ fanoutSeq, sourceInstanceId: STANDBY, sourceSeq: 1, entry: owned }],
  });
  assert.equal(agreed.applied, 0);
  assert.equal(agreed.duplicate, 1);
});

S.test('every conflict/gap refusal carries its bounded `check` tag, so the entry is nameable', () => {
  // The store tags EVERY
  // history_entry_conflict / history_sequence_gap with the check that refused it (plus the item's
  // fanoutSeq on the replica side), and the bounded detail travels in the message too — the db-owner IPC
  // rebuilds a rejection from `{message, code}` alone, so own properties alone would be dropped.
  const pool = 'pool-detail-tags';
  const { digest } = pstoreAs.useAsPrimary(pool);
  const entry = (source, seq, payload = { folder: { id: seq } }) => ({
    sourceInstanceId: source, sourceSeq: seq,
    entry: {
      operationId: `${source}-tag-${seq}`, entityType: 'folder', entityId: `tag-${source}-${seq}`, op: 'upsert',
      payload, sourceInstanceId: source, currentOwnerInstanceId: source,
    },
  });
  const detailOf = (error) => {
    const at = String(error.message).lastIndexOf(' detail=');
    assert.ok(at > 0, `the refusal message carries its bounded detail marker: ${error.message}`);
    return JSON.parse(String(error.message).slice(at + ' detail='.length));
  };

  // (a) own-upload ingest: a first seq of 3 over an empty cursor is a named GAP.
  const gap = pstoreAs.refusalOf(() => S.db.populationHistoryMutate('applyUpload', {
    poolId: pool, assignmentDigest: digest, sourceInstanceId: LEAF_A, entries: [entry(LEAF_A, 3)],
  }));
  assert.equal(gap.code, 'history_sequence_gap');
  assert.equal(gap.check, 'upload_gap', 'the store names which check refused the page');
  assert.equal(gap.sourceSeq, 3);
  assert.equal(gap.expectedSeq, 1);
  assert.deepEqual(detailOf(gap), { check: 'upload_gap', sourceInstanceId: LEAF_A, sourceSeq: 3, expectedSeq: 1, actualSeq: 3 });

  // (b) own-upload ingest: a replay of seq 1 with different bytes is a named CONFLICT.
  assert.equal(S.db.populationHistoryMutate('applyUpload', {
    poolId: pool, assignmentDigest: digest, sourceInstanceId: LEAF_A, entries: [entry(LEAF_A, 1)],
  }).applied, 1);
  const conflict = pstoreAs.refusalOf(() => S.db.populationHistoryMutate('applyUpload', {
    poolId: pool, assignmentDigest: digest, sourceInstanceId: LEAF_A, entries: [entry(LEAF_A, 1, { folder: { id: 99 } })],
  }));
  assert.equal(conflict.code, 'history_entry_conflict');
  assert.equal(conflict.check, 'upload_duplicate');
  assert.equal(conflict.sourceSeq, 1);
  assert.equal(detailOf(conflict).sourceSeq, 1);

  // (c) the replica feed: a fanout seq the cursor never reached is a named FANOUT GAP.
  const standby = pstoreAs.storeAs(STANDBY);
  const fanoutGap = pstoreAs.refusalOf(() => standby('applyReplica', {
    poolId: pool, assignmentDigest: digest, primaryInstanceId: S.SELF,
    entries: [{ fanoutSeq: 5, sourceInstanceId: LEAF_A, sourceSeq: 1, entry: entry(LEAF_A, 1).entry }],
  }));
  assert.equal(fanoutGap.code, 'history_sequence_gap');
  assert.equal(fanoutGap.check, 'replica_fanout_gap');
  assert.equal(fanoutGap.fanoutSeq, 5);
  assert.equal(detailOf(fanoutGap).fanoutSeq, 5);

  // (d) the replica feed: the primary's copy of one of the standby's OWN seqs, which the standby never
  // captured, is a named SELF conflict — a foreign copy never becomes the standby's own bytes.
  const selfPool = 'pool-detail-tags-self';
  const selfDigest = pstoreAs.useAsPrimary(selfPool).digest;
  const selfStandby = pstoreAs.storeAs(STANDBY);
  const ownEntry = {
    operationId: 'own-tag-1', entityType: 'folder', entityId: 'own-tag', op: 'upsert',
    payload: { folder: { id: 7, name: 'mine' } }, sourceInstanceId: STANDBY, currentOwnerInstanceId: STANDBY,
  };
  assert.equal(selfStandby('captureOwn', { entry: ownEntry }).captured, true, 'the standby captures its own seq 1');
  const selfConflict = pstoreAs.refusalOf(() => selfStandby('applyReplica', {
    poolId: selfPool, assignmentDigest: selfDigest, primaryInstanceId: S.SELF,
    entries: [{
      fanoutSeq: 1, sourceInstanceId: STANDBY, sourceSeq: 2,
      entry: { ...ownEntry, payload: { folder: { id: 8, name: 'theirs' } } },
    }],
  }));
  assert.equal(selfConflict.code, 'history_entry_conflict');
  assert.equal(selfConflict.check, 'replica_self_missing');
  assert.equal(selfConflict.sourceSeq, 2);
  assert.equal(selfConflict.sourceInstanceId, STANDBY);
  assert.equal(detailOf(selfConflict).check, 'replica_self_missing');
});

// The strict per-session seed and the legacy fire-and-forget producer cases that used to live
// here are DELETED with the producer they pinned — no session transcript is seeded for shipping any more
// The retirement itself is pinned by
// tests/transcript-copy-retired.test.js and tests-integration/transcript-copy-retired.test.js.

// K. The ONE local saved-tab OWNER HINT key is THIS box's own
// intent, so it must cross no sync boundary in EITHER direction. Settings sync is genuinely ON here (a
// configured peer plus the owner-pinned assignment), so every assertion is about a REAL sender path —
// the incremental producer, the full resync snapshot, the bounded keyset bootstrap page and the repair
// sweep each export the ordinary setting beside it, and none of them ever exports the hint.
S.test('K: the local saved-tab owner hint never leaves this box, and an inbound peer copy never lands', () => {
  const pool = 'pool-local-hint';
  const HINT = S.HINT_SETTING_KEY;
  const ORDINARY = 'hist.local-hint.ordinary';
  const PROBE = 'ui_remote_tab_owners_probe'; // an ORDINARY setting that sorts immediately after HINT
  const INBOUND = 'ctm-hist-hint-peer';
  const switches = ['PROMPTS', 'FOLDERS', 'SESSIONS'].map((kind) => `CTM_SYNC_${kind}_ENABLED`);
  const priorPeers = process.env.CTM_SYNC_PEERS;
  const priorSwitches = switches.map((name) => [name, process.env[name]]);
  const settingsDb = () => S.db.dbFor('settings');
  try {
    process.env.CTM_SYNC_PEERS = 'http://127.0.0.1:9'; // settings sync ON; nothing below ever dials it
    pstoreAs.useAsPrimary(pool);
    assert.equal(S.db._syncFeatureEnabled('settings'), true, 'settings sync is on for this whole test');

    // 1. ACTUAL producers. This box is population-configured (a configured peer AND the owner-pinned
    //    assignment), so the legacy `sync_outbox` is DEAD here by design: its routes refuse with
    //    population_protocol_required, and the producer skips the INSERT entirely. The ordinary
    //    setting therefore travels through the POPULATION JOURNAL; the hint travels through NEITHER path
    //    — no outbox row, no journal entry, and therefore no hole in any source sequence.
    const hint = { v: 1, tabs: [{ id: 'tab-1', machineInstanceId: 'machine-a' }] }; // the module's real v1 envelope
    S.db.setSetting(ORDINARY, { mode: 'on' });
    S.db.setSetting(HINT, hint);
    assert.equal(require('../../../db/parts/01-sync-outbox')._populationHistoryConfigured(), true,
      'the owner-pinned assignment makes this box population-configured — the state where the legacy outbox is dead');
    const outbox = S.db.dbFor('sync_outbox');
    assert.equal(outbox.prepare("SELECT COUNT(*) AS n FROM sync_outbox WHERE entity_type = 'setting'").get().n, 0,
      'on a configured box the dead legacy outbox holds NO setting row at all — neither the ordinary key nor the hint');
    // The journal row is (pool_id, source_instance_id, source_seq, operation_id, entity_type, entry_json):
    // the entity identity lives INSIDE the encoded entry, so the assertion decodes the real payload.
    const entries = pstoreAs.journalRows(pool).entries;
    const journalEntries = entries.map((row) => JSON.parse(row.entry_json));
    assert.ok(journalEntries.some((entry) => entry.entityType === 'setting' && entry.entityId === ORDINARY && entry.payload.key === ORDINARY), 'the ordinary setting reached the journal with its real payload');
    assert.equal(entries.some((row) => row.entry_json.includes(HINT)), false, 'the hint appears in no encoded journal entry — no source sequence, no entry');
    assert.deepEqual(S.db.getSetting(HINT, null), hint, 'the hint is still saved locally, exactly as written');

    // 2. A second ordinary setting that sorts immediately AFTER the hint, plus the hint as the NEWEST
    //    row: a page that applied its LIMIT before the key filter would hand its one slot to the hint.
    settingsDb().prepare("INSERT INTO settings (key, value, updated_at) VALUES (?, ?, datetime('now','+30 minutes'))").run(PROBE, JSON.stringify('plain'));
    settingsDb().prepare("UPDATE settings SET updated_at = datetime('now','+1 hour') WHERE key = ?").run(HINT);
    const beforeHint = settingsDb().prepare('SELECT key FROM settings WHERE key < ? ORDER BY key DESC LIMIT 1').get(HINT).key;

    // 3. The FULL resync snapshot: every settings row is a candidate, and the hint is not one of them.
    const snapshotSettings = S.db.createSyncResyncSnapshot({}).entries.filter((entry) => entry.entityType === 'setting');
    assert.ok(snapshotSettings.some((entry) => entry.entityId === ORDINARY && entry.payload.value.mode === 'on'), 'the snapshot carries the ordinary setting with its real decoded value');
    assert.ok(snapshotSettings.some((entry) => entry.entityId === PROBE), 'and the newer ordinary one');
    assert.equal(snapshotSettings.some((entry) => entry.entityId === HINT || entry.payload.key === HINT), false, 'the snapshot never names the local hint');

    // 4. The BOUNDED bootstrap page, filtered by its own SQL BEFORE the LIMIT: the private key eats no
    //    page slot, and a window holding ONLY the private key still reports the phase exhausted.
    const seedDeps = { getTableDb: (table) => S.db.dbFor(table) };
    const page = S.readSeedPage(seedDeps, { phase: 'settings', cursor: beforeHint, limit: 1, selfInstanceId: S.SELF });
    assert.equal(page.rows.length, 1, 'the private key consumed no page slot');
    assert.equal(page.rows[0].entityId, PROBE);
    assert.equal(page.rows[0].payload.value, 'plain', 'the page carries the row\'s real encoded value');
    settingsDb().prepare('DELETE FROM settings WHERE key = ?').run(PROBE);
    const tail = S.readSeedPage(seedDeps, { phase: 'settings', cursor: beforeHint, limit: 1, selfInstanceId: S.SELF });
    assert.equal(tail.rows.some((row) => row.entityId === HINT), false, 'the private key is never emitted');
    assert.equal(tail.exhausted, tail.rows.length === 0, 'exhaustion is the SQL page\'s OWN verdict — the hint was filtered BEFORE the LIMIT, not counted and dropped after it');

    // 5. The repair sweep, other kinds switched off so the settings page is the one under test: one
    //    slot, and the hint (the newest row of all) is not the row that gets it. Phase 4 DELETED the
    //    probe to empty that keyset window, so it is restored here — same ordinary key, same value and
    //    +30 min stamp, still never produced, so the repair must find and repair it rather than the hint.
    settingsDb().prepare("INSERT INTO settings (key, value, updated_at) VALUES (?, ?, datetime('now','+30 minutes'))").run(PROBE, JSON.stringify('plain'));
    for (const name of switches) process.env[name] = '0';
    const repair = S.db.reconcileSyncOutbox({ limit: 1 });
    assert.deepEqual(repair.rows, [{ entityType: 'setting', entityId: PROBE, op: 'upsert' }], 'the repair exported the ordinary setting, never the newer private key');
    // On a configured box the repair sweep (like the live producer changed) reports what it repaired
    // but writes NO dead legacy `sync_outbox` row — the journal is the only sink here.
    assert.equal(outbox.prepare("SELECT COUNT(*) AS n FROM sync_outbox WHERE entity_type = 'setting'").get().n, 0,
      'the repair sweep on a configured box writes no dead outbox row — its repair is reported, not enqueued');
    for (const [name, value] of priorSwitches) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }

    // 6. The RECEIVER. A peer's copy of the hint — upsert then delete — changes nothing here, while the
    //    ordinary entries around it apply and the source cursor advances contiguously across all four.
    const inbound = (seq, key, op, value) => ({
      seq, operationId: `inbound-${seq}`, entityType: 'setting', entityId: key, op,
      payload: { key, value }, sourceInstanceId: INBOUND, currentOwnerInstanceId: INBOUND,
    });
    const applied = S.db.applySyncEntries({
      sourceInstanceId: INBOUND,
      enforceContinuity: true,
      entries: [
        inbound(1, HINT, 'upsert', { hijacked: true }),
        inbound(2, ORDINARY, 'upsert', 'from-peer'),
        inbound(3, HINT, 'delete', null),
        inbound(4, 'hist.local-hint.peer-2', 'upsert', 'peer-2'),
      ],
    });
    assert.equal(applied.ok, true);
    assert.deepEqual(applied.results.map((row) => [row.seq, row.applied, row.materialized, row.localOnly]), [
      [1, true, false, true], [2, true, true, undefined], [3, true, false, true], [4, true, true, undefined],
    ], 'the refused local-key entries still ACK, and the entries after them apply');
    assert.deepEqual(S.db.getSetting(HINT, null), hint, 'the inbound upsert and delete left this box\'s own hint untouched');
    assert.ok(settingsDb().prepare('SELECT 1 AS ok FROM settings WHERE key = ?').get(HINT), 'the inbound delete never removed the local row');
    assert.equal(S.db.getSetting(ORDINARY, null), 'from-peer', 'the ordinary peer setting DID apply');
    assert.equal(S.db.getSetting('hist.local-hint.peer-2', null), 'peer-2');
    assert.equal(S.db.getSyncHighWaterMark(INBOUND), 4, 'the source cursor advanced contiguously past every entry');
  } finally {
    if (priorPeers === undefined) delete process.env.CTM_SYNC_PEERS; else process.env.CTM_SYNC_PEERS = priorPeers;
    for (const [name, value] of priorSwitches) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
  }
});

// The incremental-producer case that used to drive the legacy fire-and-forget producer over a
// two-chunk temp file is DELETED with the producer:
// `markStartupTaskExited`/`markStartupTaskParked` no longer enqueue a transcript entity at all.

S.test('a reopen retains both cursors', () => {
  const pool = 'pool-reopen';
  const { digest } = pstoreAs.useAsPrimary(pool);
  S.db.populationHistoryMutate('captureOwn', { entry: pstoreAs.oneEntry('folder', 'reopen-1') });
  S.db.populationHistoryMutate('applyUpload', {
    poolId: pool, assignmentDigest: digest, sourceInstanceId: LEAF_A,
    entries: [{
      sourceInstanceId: LEAF_A, sourceSeq: 1,
      entry: {
        operationId: 'reopen-leaf-op', entityType: 'folder', entityId: 'reopen-leaf', op: 'upsert',
        payload: { folder: { id: 1 } }, sourceInstanceId: LEAF_A, currentOwnerInstanceId: LEAF_A,
      },
    }],
  });
  const standby = pstoreAs.storeAs(STANDBY);
  const page = S.db.populationHistoryMutate('fanoutPage', { poolId: pool, afterSeq: 0, limit: 100 });
  standby('applyReplica', { poolId: pool, assignmentDigest: digest, primaryInstanceId: S.SELF, entries: page.entries });
  const beforeStatus = S.db.populationHistoryMutate('status', { poolId: pool });
  assert.equal(beforeStatus.ownThrough, 1);
  assert.equal(beforeStatus.replicaThrough, page.entries.length);

  require('../../../tests/helpers/temp-db').restartClonedDb(S.db, path.join(S.cloneDir, 'task-manager.db'));
  S.SELF = S.db.getCurrentHostedInstanceId();
  const afterStatus = S.db.populationHistoryMutate('status', { poolId: pool });
  assert.equal(afterStatus.ownThrough, beforeStatus.ownThrough, 'the own cursor survives a restart');
  assert.equal(afterStatus.replicaThrough, beforeStatus.replicaThrough, 'the replica cursor survives a restart');
  assert.equal(afterStatus.retainedBytes, beforeStatus.retainedBytes);
  const pageAfter = S.db.populationHistoryMutate('ownPage', { poolId: pool, afterSeq: 0, limit: 100 });
  assert.equal(pageAfter.entries.length, 1, 'the journal rows are durable');
});

S.test('B: membership is the local assignment, not the hub-role flag — an ordinary leaf still owns its own history', () => {
  const pool = 'pool-membership';
  const { digest } = pstoreAs.useAsPrimary(pool); // THIS box is the pinned PRIMARY (SELF)
  pstoreAs.setLocalHubRole({ enabled: false, historyMode: 'existing' });
  const role = S.db.hubRoleStoreMutate('read', {}).role;
  assert.equal(Number(role.enabled), 0, 'the hub role is explicitly NOT enabled on this box');

  // The ORDINARY LEAF is a DIFFERENT machine (LEAF_A): not the primary, not the standby, same disabled
  // role row. Its own history must still be journaled — the owner-pinned assignment IS the consent.
  const leaf = pstoreAs.storeAs(LEAF_A);
  const own = leaf('captureOwn', {
    entry: pstoreAs.oneEntry('folder', 'leaf-own', { sourceInstanceId: LEAF_A, currentOwnerInstanceId: LEAF_A }),
  });
  assert.equal(own.captured, true, 'the leaf journals its OWN row even though hub_role.enabled = 0');
  assert.equal(own.fanoutSeq, null, 'a non-primary leaf mints no fanout order');
  assert.equal(own.sourceInstanceId, LEAF_A);
  const page = leaf('ownPage', { poolId: pool, afterSeq: 0 });
  assert.equal(page.entries.length, 1, 'the leaf serves its own page');
  const seeded = leaf('seed', { poolId: pool, limit: 5 });
  assert.equal(seeded.ok, true, 'and the bounded bootstrap runs on it');
  assert.notEqual(seeded.skipped, 'not_population_node');
  assert.equal(S.db.populationHistoryMutate('status', { poolId: pool }).ownThrough, 0,
    'the leaf captured on ITS OWN source, not on the primary\'s');

  // RECEIVING a foreign upload is the one place the serving flag still decides — and this
  // box IS the pinned primary, so the refusal is exactly the role check, not a primary check.
  const refusal = pstoreAs.refusalOf(() => S.db.populationHistoryMutate('applyUpload', {
    poolId: pool, assignmentDigest: digest, sourceInstanceId: LEAF_A, entries: [],
  }));
  assert.equal(refusal.code, 'history_role_not_enabled', 'a disabled role admits no foreign upload');

  // An EXPLICIT offline replica reads the feed regardless of the flag; the default mode does not.
  pstoreAs.setLocalHubRole({ enabled: false, historyMode: 'existing' });
  assert.equal(pstoreAs.refusalOf(() => leaf('applyReplica', {
    poolId: pool, assignmentDigest: digest, primaryInstanceId: S.SELF, entries: [],
  })).code, 'history_replica_refused', 'enabled=0 + existing is neither standby nor offline');
  pstoreAs.setLocalHubRole({ enabled: false, historyMode: 'offline' });
  const offline = leaf('applyReplica', { poolId: pool, assignmentDigest: digest, primaryInstanceId: S.SELF, entries: [] });
  assert.equal(offline.ok, true, 'history_mode=offline alone admits the replica read, enabled or not');
});