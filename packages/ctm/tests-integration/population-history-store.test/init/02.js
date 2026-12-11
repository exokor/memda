'use strict';
const S = require('../state');
const pstoreAs = require('../parts/01-store-as');
const assert = require('node:assert/strict');
const STANDBY = 'ctm-hist-standby';
const LEAF_A = 'ctm-hist-leaf-a';
const LEAF_B = 'ctm-hist-leaf-b';



S.test('C: the bootstrap pages CURRENT ownership — transferred-in rows are seeded and the birth origin is preserved', () => {
  const pool = 'pool-seed-owner';
  pstoreAs.useAsPrimary(pool);
  const d = S.db.getDomainDb('core');
  d.prepare("INSERT INTO folders (name, origin_instance_id, current_owner_instance_id) VALUES ('c-in', ?, ?)").run(LEAF_A, S.SELF);
  d.prepare("INSERT INTO folders (name, origin_instance_id, current_owner_instance_id) VALUES ('c-out', ?, ?)").run(S.SELF, LEAF_A);

  const page = S.readSeedPage({ getTableDb: (table) => S.db.dbFor(table) }, {
    phase: 'folders', cursor: '', limit: 100, selfInstanceId: S.SELF,
  });
  const names = page.rows.map((row) => row.payload.folder.name);
  assert.ok(names.includes('c-in'), 'a row transferred IN (foreign birth origin, local current owner) is OURS');
  assert.ok(!names.includes('c-out'), 'a row that moved AWAY (local birth origin, foreign owner) is NOT ours');
  const transferred = page.rows.find((row) => row.payload.folder.name === 'c-in');
  assert.equal(transferred.originInstanceId, LEAF_A, 'the ORIGINAL birth origin is preserved, never re-stamped local');
  assert.equal(transferred.currentOwnerInstanceId, S.SELF, 'the current owner is what makes it ours');
});

S.test('D: the retired raw-file drain serves nothing and refuses a planted job by NAME', () => {
  const pool = 'pool-file-fault';
  pstoreAs.useAsPrimary(pool);
  const d = S.db.getDomainDb('core');
  // No producer enqueues a raw-file job
  // any more, so the walk below leaves the work list EMPTY. A row can only exist on a box holding
  // shrink-era state, planted here by hand.
  assert.equal(S.db.populationHistoryMutate('nextFileSeed', { poolId: pool }).job, null,
    'with no work list there is no job to serve');
  assert.equal(S.db.populationHistoryMutate('status', { poolId: pool }).pendingFiles, 0);

  d.prepare(`
    INSERT OR IGNORE INTO population_history_file_seed
      (pool_id, source_instance_id, session_id, state, error, attempts, updated_at)
    VALUES (?, ?, 'hist-job-planted', 'pending', '', 0, ?)
  `).run(pool, S.SELF, Date.now());
  // The descriptor reader that used to build the job's file list is gone with the copy. A planted row is
  // therefore a NAMED refusal — never a "successful" job with nothing to copy — and the row is left
  // exactly as it was (nothing here deletes a work-list row either).
  const named = pstoreAs.refusalOf(() => S.db.populationHistoryMutate('nextFileSeed', { poolId: pool }));
  assert.equal(named.code, 'history_file_sources_unavailable', 'the retired descriptor reader is not wired');
  assert.equal(S.db.populationHistoryMutate('status', { poolId: pool }).pendingFiles, 1, 'the planted row remains');
  // The outcome recorder is still the store\'s own bounded write, and it never reports a job as seeded
  // when no file work ran: `finishFileSeed` records the state and the source settles only on 0 pending.
  const done = S.db.populationHistoryMutate('finishFileSeed', { poolId: pool, sessionId: 'hist-job-planted', state: 'ok' });
  assert.equal(done.pendingFiles, 0, 'the recorded outcome closes the planted row');
});

// The chunk-PLANNER cases (`planTranscriptFileOps` streaming and array modes) are DELETED
// with the planner: no transcript chunk is ever
// planned for shipping. tests/transcript-copy-retired.test.js pins the module surface that is gone.

S.test('F: the bootstrap honours the existing per-kind switches — a disabled phase is skipped and file jobs follow transcripts', () => {
  const pool = 'pool-seed-switch';
  pstoreAs.useAsPrimary(pool);
  const disabled = { folders: false, transcripts: false };
  const store = S.createPopulationHistoryStore({
    getCoreDb: () => S.db.getDomainDb('core'),
    getTableDb: (table) => S.db.dbFor(table),
    selfInstanceId: S.SELF,
    applySyncEntries: (options) => S.db.applySyncEntries(options),
    projectStartupTask: (row) => row,
    sessionContentGeneration: () => 1,
    featureEnabled: (kind) => disabled[kind] !== false,
    flushWal: () => {},
  });
  const first = store.mutate('seed', { poolId: pool, limit: 5 });
  assert.equal(first.phase, 'prompts', 'the disabled folders phase is skipped, never read');
  assert.equal(first.skipped, 'folders');
  assert.equal(first.captured, 0);

  let step = first;
  for (let i = 0; i < 40 && !step.seedDone && step.phase !== 'files'; i += 1) {
    step = store.mutate('seed', { poolId: pool, limit: 100 });
  }
  assert.equal(step.phase, 'files', 'the walk still reaches the raw-file phase');
  assert.equal(step.pendingFiles, 0, 'transcripts are switched OFF, so no raw-file job was enqueued');
  assert.equal(store.mutate('seed', { poolId: pool }).seedDone, true, 'the seed still completes instead of stalling');
});

S.test('G: raw ids/sequence numbers are validated on their ORIGINAL values (no coercion) and alias conflicts are refused', () => {
  const pool = 'pool-raw-validate';
  const { digest } = pstoreAs.useAsPrimary(pool);
  const wrapper = (sourceSeq) => ({
    sourceInstanceId: LEAF_A,
    sourceSeq,
    entry: {
      operationId: 'raw-op', entityType: 'folder', entityId: 'raw-1', op: 'upsert',
      payload: { folder: { id: 1 } }, sourceInstanceId: LEAF_A, currentOwnerInstanceId: LEAF_A,
    },
  });
  const tryUpload = (entry) => pstoreAs.refusalOf(() => S.db.populationHistoryMutate('applyUpload', {
    poolId: pool, assignmentDigest: digest, sourceInstanceId: LEAF_A, entries: [entry],
  }));
  for (const bad of ['1', 1.5, -1, 0, Number.NaN, null]) {
    assert.equal(tryUpload(wrapper(bad)).code, 'history_invalid', `sourceSeq ${String(bad)} is refused on the raw value`);
  }
  const conflict = tryUpload({ ...wrapper(1), source_seq: 2 });
  assert.equal(conflict.code, 'history_invalid');
  assert.match(conflict.message, /both sourceSeq and source_seq/);
  const innerConflict = tryUpload({ ...wrapper(1), entry: { ...wrapper(1).entry, sourceSeq: 1, seq: 2 } });
  assert.equal(innerConflict.code, 'history_invalid');
  const nonStringId = tryUpload({ ...wrapper(1), sourceInstanceId: 12345 });
  assert.equal(nonStringId.code, 'history_invalid', 'a source id is validated as an id, never String()-coerced');
  assert.equal(pstoreAs.journalRows(pool).entries.length, 0, 'nothing was written by any refusal');
});

S.test('H: the replica native-applies in FANOUT order (runs coalesced), and refuses an unsupported op/owner before any apply', () => {
  const pool = 'pool-replica-order';
  const { digest } = pstoreAs.useAsPrimary(pool);
  const calls = [];
  const store = S.createPopulationHistoryStore({
    getCoreDb: () => S.db.getDomainDb('core'),
    getTableDb: (table) => S.db.dbFor(table),
    selfInstanceId: STANDBY,
    applySyncEntries: (options) => {
      calls.push({ source: options.sourceInstanceId, seqs: options.entries.map((entry) => entry.seq) });
      return { ok: true, applied: options.entries.length };
    },
    projectStartupTask: (row) => row,
    sessionContentGeneration: () => 1,
    flushWal: () => {},
  });
  const mk = (source, seq, fanoutSeq) => ({
    fanoutSeq,
    sourceInstanceId: source,
    sourceSeq: seq,
    entry: {
      operationId: `${source}-o-${seq}`, entityType: 'folder', entityId: `${source}-e-${seq}`, op: 'upsert',
      payload: { folder: { id: seq } }, sourceInstanceId: source, currentOwnerInstanceId: source,
    },
  });
  const result = store.mutate('applyReplica', {
    poolId: pool, assignmentDigest: digest, primaryInstanceId: S.SELF,
    entries: [mk(LEAF_A, 1, 1), mk(LEAF_B, 1, 2), mk(LEAF_A, 2, 3)],
  });
  assert.equal(result.applied, 3);
  assert.deepEqual(calls, [
    { source: LEAF_A, seqs: [1] },
    { source: LEAF_B, seqs: [1] },
    { source: LEAF_A, seqs: [2] },
  ], 'interleaved sources are applied in the fanout order the primary wrote, not regrouped per source');

  const badOp = pstoreAs.refusalOf(() => store.mutate('applyReplica', {
    poolId: pool, assignmentDigest: digest, primaryInstanceId: S.SELF,
    entries: [{ ...mk(LEAF_A, 3, 4), entry: { ...mk(LEAF_A, 3, 4).entry, op: 'merge' } }],
  }));
  assert.equal(badOp.code, 'history_unsupported_entity');
  const badOwner = pstoreAs.refusalOf(() => store.mutate('applyReplica', {
    poolId: pool, assignmentDigest: digest, primaryInstanceId: S.SELF,
    entries: [{ ...mk(LEAF_A, 3, 4), entry: { ...mk(LEAF_A, 3, 4).entry, currentOwnerInstanceId: LEAF_B } }],
  }));
  assert.equal(badOwner.code, 'history_self_upload');
  assert.equal(calls.length, 3, 'a refused page never reached the native applier');
  assert.equal(pstoreAs.journalRows(pool).entries.filter((row) => row.source_instance_id === LEAF_A).length, 2);
});

S.test('I: status reads back ONE peer cursor (point lookup) and sums the POOL\'s encoded journal bytes', () => {
  const pool = 'pool-status-peer';
  const { digest } = pstoreAs.useAsPrimary(pool);
  // This box's OWN row, then a peer's page (the primary holds foreign rows too).
  S.db.populationHistoryMutate('captureOwn', { entry: pstoreAs.oneEntry('folder', 'status-own-1') });
  S.db.populationHistoryMutate('captureOwn', { entry: pstoreAs.oneEntry('folder', 'status-own-2') });
  const peerEntry = (seq) => ({
    sourceInstanceId: LEAF_A,
    sourceSeq: seq,
    entry: {
      operationId: `status-peer-${seq}`, entityType: 'folder', entityId: `status-peer-${seq}`, op: 'upsert',
      payload: { folder: { id: seq } }, sourceInstanceId: LEAF_A, currentOwnerInstanceId: LEAF_A,
    },
  });
  S.db.populationHistoryMutate('applyUpload', {
    poolId: pool, assignmentDigest: digest, sourceInstanceId: LEAF_A, entries: [peerEntry(1)],
  });

  const own = S.db.populationHistoryMutate('status', { poolId: pool });
  assert.equal(own.ownThrough, 2, 'ownThrough is always THIS box\'s local cursor');
  assert.equal(own.sourceInstanceId, S.SELF, 'no source asked: the read-back defaults to self');
  assert.equal(own.sourceThrough, 2);

  // The primary's RECEIVER calls this with the authenticated peer id to read back the cursor it ACKs.
  const peer = S.db.populationHistoryMutate('status', { poolId: pool, sourceInstanceId: LEAF_A });
  assert.equal(peer.ownThrough, 2, 'asking about a peer never moves our own cursor');
  assert.equal(peer.sourceInstanceId, LEAF_A);
  assert.equal(peer.sourceThrough, 1, 'the peer cursor is a single point lookup');
  assert.deepEqual(Object.keys(peer).sort(), Object.keys(own).sort(), 'the same constant shape for every source read');

  const unknown = S.db.populationHistoryMutate('status', { poolId: pool, sourceInstanceId: 'ctm-hist-never-seen' });
  assert.equal(unknown.sourceThrough, 0, 'a source with no row yet reads 0, not a refusal');
  const malformed = pstoreAs.refusalOf(() => S.db.populationHistoryMutate('status', { poolId: pool, sourceInstanceId: 'bad id' }));
  assert.equal(malformed.code, 'history_invalid', 'a malformed id is refused before any SQL');
  assert.equal(pstoreAs.refusalOf(() => S.db.populationHistoryMutate('status', { poolId: pool, sourceInstanceId: 7 })).code, 'history_invalid');

  // retainedBytes is the POOL total (both sources), on the stated logical basis.
  const d = S.db.getDomainDb('core');
  const rows = d.prepare('SELECT source_instance_id, stored_bytes FROM population_history_sources WHERE pool_id = ?').all(pool);
  const summed = rows.reduce((total, row) => total + Number(row.stored_bytes), 0);
  assert.equal(rows.length, 2, 'both the local and the peer source row are accounted');
  assert.equal(own.retainedBytes, summed, 'retainedBytes covers every source in the pool, not just our own row');
  assert.ok(own.retainedBytes > Number(rows[0].stored_bytes || 0), 'strictly more than the local row alone');
  assert.equal(own.retainedBytesBasis, 'encoded-journal', 'the basis is stated: logical encoded payload, not disk/wire');
  const entryBytes = d.prepare(
    'SELECT COALESCE(SUM(length(entry_json)), 0) AS n FROM population_history_entries WHERE pool_id = ?',
  ).get(pool).n;
  assert.equal(own.retainedBytes, Number(entryBytes), 'exactly the journaled payload bytes (ASCII here) — no extra JSON or double counting');
});

/**
 * The status read publishes EVERY replica cursor this box HOLDS for the pool,
 * not only the current assignment's primary. A switch can leave the target box in exactly this
 * state — a replica row for the source that WAS primary, still on disk after the switch moved the
 * post to this box — and the drain check reads `history[oldPrimary]` off the facts vector.
 */
S.test('status publishes every HELD replica cursor, including one from a source that is no longer the primary', () => {
  const pool = 'pool-replica-vector';
  const OLD_PRIMARY = 'ctm-hist-old-primary';
  pstoreAs.useAsPrimary(pool, { standby: OLD_PRIMARY });

  // While OLD_PRIMARY held the post, THIS box replicated its feed through the real applyReplica path.
  const before = S.db.hubRoleStoreMutate('populationRead', {}).population.revision;
  const asOldPrimary = { poolId: pool, authorityId: 'owner-pinned-1', revision: 2, coordinatorIds: [OLD_PRIMARY, S.SELF] };
  S.db.hubRoleStoreMutate('populationSet', { assignment: asOldPrimary, expectedRevision: before, at: 0 });
  const mk = (source, seq, fanoutSeq) => ({
    fanoutSeq,
    sourceInstanceId: source,
    sourceSeq: seq,
    entry: {
      operationId: `${source}-vec-${seq}`, entityType: 'folder', entityId: `${source}-vec-${seq}`, op: 'upsert',
      payload: { folder: { id: seq } }, sourceInstanceId: source, currentOwnerInstanceId: source,
    },
  });
  const replicaWriter = S.createPopulationHistoryStore({
    getCoreDb: () => S.db.getDomainDb('core'),
    getTableDb: (table) => S.db.dbFor(table),
    selfInstanceId: S.SELF,
    applySyncEntries: (options) => ({ ok: true, applied: options.entries.length }),
    projectStartupTask: (row) => row,
    sessionContentGeneration: () => 1,
    flushWal: () => {},
  });
  const replicated = replicaWriter.mutate('applyReplica', {
    poolId: pool,
    assignmentDigest: S.assignmentDigest(asOldPrimary),
    primaryInstanceId: OLD_PRIMARY,
    entries: [mk(LEAF_A, 1, 1), mk(LEAF_B, 1, 2)],
  });
  assert.equal(replicated.applied, 2, 'the old primary\'s feed was replicated for real');
  assert.equal(pstoreAs.journalRows(pool).replicas[0].primary_instance_id, OLD_PRIMARY);

  // …then the switch moved the post BACK here: the assignment names THIS box primary and the
  // OLD_PRIMARY replica row is still on disk, exactly as a completed switch leaves it.
  const back = S.db.hubRoleStoreMutate('populationRead', {}).population.revision;
  S.db.hubRoleStoreMutate('populationSet', {
    assignment: { poolId: pool, authorityId: 'owner-pinned-1', revision: 3, coordinatorIds: [S.SELF, OLD_PRIMARY] },
    expectedRevision: back,
    at: 0,
  });

  const status = S.db.populationHistoryMutate('status', { poolId: pool });
  assert.equal(status.primaryInstanceId, S.SELF, 'the current assignment names this box the primary');
  assert.equal(status.replicaThrough, 0, 'replicaThrough still reports ONLY the current primary (which holds no row)');
  assert.deepEqual(status.replicas, [{ primaryInstanceId: OLD_PRIMARY, lastSeq: 2 }],
    'every HELD replica cursor is published, whatever the current assignment says');

  // A pool this box is not configured for holds nothing: the vector is EMPTY, never a refusal and
  // never a guessed row.
  const unconfigured = S.db.populationHistoryMutate('status', { poolId: 'pool-never-configured' });
  assert.equal(unconfigured.ok, true);
  assert.deepEqual(unconfigured.replicas, []);
});

// The owner-descriptor and strict-seeder cases that used to live here are DELETED with the
// copy: the store no longer reads a session's
// transcript descriptors into a raw-file job, and no per-session seed journals a manifest or a chunk.
// tests/transcript-copy-retired.test.js pins the retired module surface, and the surviving path helper
// (`transcriptTargetPath`) is pinned in the flow suite.

// The back-fill case (the per-session seed -> manifest -> wants/chunks -> landed bytes)
// is DELETED with the transport it pinned. The shrink-era state it described — a session whose
// transcript is on disk with no journal row — is now simply never back-filled: the raw-file phase
// enqueues nothing (see case D) and `rearmTranscriptFiles` refuses by name (see the re-arm block below).
/* ------------------------------------------------------------------------------------------------
 * The two sender-pushed chunk
 * ops (`transcriptWants` / `transcriptChunk`) are RETIRED as a transport: no code ships a transcript
 * file, chunk or manifest between machines any more. They stay in the transport's CLOSED op set and in
 * the api envelope so a not-yet-upgraded peer's frame is ACKNOWLEDGED and dropped instead of 400-ing —
 * the retirement itself is pinned by tests-integration/transcript-copy-retired.test.js. What this
 * section keeps is the transport's own closed-set contract, with an injected peer that is never dialled
 * by a refusal (no db, no server, no port).
 * ---------------------------------------------------------------------------------------------- */

const transportModule = require('../../../lib/population-history-transport');

const APP_SELF = 'transport-sender';
const APP_PEER = 'transport-receiver';
const APP_ROW = { instanceId: APP_PEER, url: 'http://127.0.0.1:4711', enabled: true };

/** A peer whose identity probe answers, so `openExchange` can pin; the refusal cases never POST. */
function recordingPeer() {
  const seen = [];
  const fetchImpl = async (url, options) => {
    seen.push(`${options.method} ${url}`);
    return { status: 200, headers: { get: () => null }, text: async () => JSON.stringify({ ok: true, instanceId: APP_PEER }) };
  };
  return { fetchImpl, seen };
}

S.test('the transport op allowlist stays CLOSED, and the two legacy chunk ops keep their bulk metering', () => {
  assert.deepEqual([...transportModule.CLOSED_OPS], ['cursor', 'upload', 'replica', 'transcriptWants', 'transcriptChunk'],
    'the two legacy chunk ops stay in the closed set, so an old peer is ACKNOWLEDGED rather than 400-ed');
  assert.deepEqual([...transportModule.BULK_OPS], ['upload', 'replica', 'transcriptChunk'],
    'a pushed chunk page is still metered like upload/replica; the small wants request is not');
});

S.test('an op outside the allowlist is still refused `population_op_invalid`, and never dials', async () => {
  const peer = recordingPeer();
  const transport = transportModule.createHistoryTransport({ fetchImpl: peer.fetchImpl, selfInstanceId: APP_SELF, storageBrand: 'memda' });
  const exchange = await transport.openExchange({ row: APP_ROW, scope: 'own-origin' });
  assert.equal(exchange.ok, true);
  const refused = await transport.send(exchange, { op: 'transcriptDelete', prepared: '{}', bytes: 2 });
  exchange.close();
  assert.equal(refused.ok, false);
  assert.equal(refused.code, 'population_op_invalid', 'the op set stays CLOSED — widening it took a named decision, not a fallthrough');
  assert.equal(peer.seen.filter((call) => call.startsWith('POST ')).length, 0, 'a refused op never dials');
});

S.test('a chunk page over the 8 MiB body cap is refused by name, never truncated', async () => {
  const peer = recordingPeer();
  const transport = transportModule.createHistoryTransport({ fetchImpl: peer.fetchImpl, selfInstanceId: APP_SELF, storageBrand: 'memda' });
  const exchange = await transport.openExchange({ row: APP_ROW, scope: 'own-origin' });
  const prepared = 'x'.repeat(transportModule.MAX_HTTP_BODY_BYTES + 1);
  const refused = await transport.send(exchange, { op: 'transcriptChunk', prepared, bytes: prepared.length });
  exchange.close();
  assert.equal(refused.ok, false);
  assert.equal(refused.code, transportModule.TOO_LARGE_CODE, 'an oversize page is refused, never ACKed');
});

/* ------------------------------------------------------------------------------------------------
 * The OWNER/LOCAL transcript
 * back-fill re-arm, `rearmTranscriptFiles`, is RETIRED. Nothing ships a transcript any more, so there
 * is nothing to re-arm: the store's `transcripts` producer kind is pinned OFF (db/parts/01-sync-outbox.js),
 * so the op refuses by NAME and writes nothing. The op and its route stay reachable (it is a local
 * maintenance write) so an old caller gets a coded answer instead of a missing-op 400.
 * ---------------------------------------------------------------------------------------------- */

/** Insert one `ctm_sessions` parent + its `agent_sessions` row; `origin` defaults to '' (born here). */
function seedRearmAgent(agentDb, sessionId, agentSessionId, over = {}) {
  // agent_sessions.ctm_session_id REFERENCES ctm_sessions(id): the parent row must exist first.
  S.db.getDomainDb('core').prepare(`INSERT OR REPLACE INTO ctm_sessions
    (id, provider, cwd, origin_instance_id, current_owner_instance_id, updated_at)
    VALUES (?, 'claude', ?, ?, ?, datetime('now'))`).run(sessionId, S.cloneDir, S.SELF, S.SELF);
  agentDb.prepare(`
    INSERT OR REPLACE INTO agent_sessions
      (agent_session_id, ctm_session_id, provider, provider_resume_id, jsonl_path, origin_instance_id)
    VALUES (?, ?, 'claude', ?, ?, ?)
  `).run(agentSessionId, sessionId, agentSessionId,
    over.jsonlPath || `/tmp/${agentSessionId}.jsonl`, over.origin === undefined ? '' : over.origin);
}

/**
 * The candidate read is GLOBAL (`agent_sessions` has no pool column), so each block NEUTRALISES every
 * pre-existing row rather than deleting it: rows inserted by an earlier case carry child rows
 * (transcript_files) and a delete would hit a foreign key. Blanking `jsonl_path` and flipping `status`
 * off 'running' is enough to make them ineligible.
 */
function clearRearmTables(pool) {
  S.db.dbFor('agent_sessions').prepare("UPDATE agent_sessions SET jsonl_path = ''").run();
  S.db.dbFor('startup_tasks').prepare("UPDATE startup_tasks SET status = 'exited'").run();
  const core = S.db.getDomainDb('core');
  core.prepare('DELETE FROM population_history_fanout WHERE pool_id = ?').run(pool);
  core.prepare('DELETE FROM population_history_file_seed WHERE pool_id = ?').run(pool);
  core.prepare('DELETE FROM population_history_entries WHERE pool_id = ?').run(pool);
  core.prepare('DELETE FROM population_history_sources WHERE pool_id = ?').run(pool);
}

S.test('`rearmTranscriptFiles` refuses by NAME on a configured box, and writes no work-list row', () => {
  const pool = 'pool-rearm-retired';
  pstoreAs.useAsPrimary(pool);
  const core = S.db.getDomainDb('core');
  // The shrink-orphan shape it used to repair, planted on purpose: a real on-disk path, no journal row.
  seedRearmAgent(S.db.dbFor('agent_sessions'), 'rearm-retired', 'rearm-retired-agent');
  const before = core.prepare('SELECT COUNT(*) AS n FROM population_history_file_seed WHERE pool_id = ?').get(pool).n;
  for (const dryRun of [true, false]) {
    const refusal = pstoreAs.refusalOf(() => S.db.populationHistoryMutate('rearmTranscriptFiles', { poolId: pool, dryRun }));
    assert.ok(refusal, 'a retired re-arm is a refusal, never a silent no-op that reads as success');
    assert.equal(refusal.code, 'history_transcripts_disabled', 'no transcript is shipped, so there is nothing to re-arm');
  }
  assert.equal(core.prepare('SELECT COUNT(*) AS n FROM population_history_file_seed WHERE pool_id = ?').get(pool).n, before,
    'a refused re-arm wrote no work-list row');
});
S.test('M: rearmTranscriptFiles refuses by NAME for every non-eligible configuration, and writes nothing', () => {
  const pool = 'pool-rearm-refuse';
  pstoreAs.useAsPrimary(pool);
  clearRearmTables(pool);
  seedRearmAgent(S.db.dbFor('agent_sessions'), 'rearm-off', 'rearm-off-agent');
  const core = S.db.getDomainDb('core');
  const offStore = S.createPopulationHistoryStore({
    getCoreDb: () => S.db.getDomainDb('core'),
    getTableDb: (table) => S.db.dbFor(table),
    selfInstanceId: S.SELF,
    featureEnabled: (kind) => kind !== 'transcripts',
    flushWal: () => {},
  });
  // (1) The transcripts producer is OFF: a named refusal, never a silent no-op that reads as success.
  const off = pstoreAs.refusalOf(() => offStore.mutate('rearmTranscriptFiles', { poolId: pool, dryRun: false }));
  assert.ok(off, 'an off switch is a refusal');
  assert.equal(off.code, 'history_transcripts_disabled');
  assert.equal(core.prepare('SELECT COUNT(*) AS n FROM population_history_file_seed WHERE pool_id = ?').get(pool).n, 0, 'nothing was enqueued');
  // Even a dry run refuses: with the producer off there is no work list to report.
  assert.equal(pstoreAs.refusalOf(() => offStore.mutate('rearmTranscriptFiles', { poolId: pool, dryRun: true })).code, 'history_transcripts_disabled');
  // (2) A pool this box is not pinned to is refused before anything is read.
  assert.equal(pstoreAs.refusalOf(() => offStore.mutate('rearmTranscriptFiles', { poolId: 'pool-never-pinned' })).code, 'history_not_configured');
  // (3) Producer ON but no per-table resolver: a NAMED 503, never an empty candidate list reported as
  //     "nothing to do" (which would read as a successful, complete re-arm).
  const noResolver = S.createPopulationHistoryStore({
    getCoreDb: () => S.db.getDomainDb('core'),
    selfInstanceId: S.SELF,
    featureEnabled: () => true,
    flushWal: () => {},
  });
  assert.equal(
    pstoreAs.refusalOf(() => noResolver.mutate('rearmTranscriptFiles', { poolId: pool, dryRun: true })).code,
    'history_file_sources_unavailable',
  );
  assert.equal(core.prepare('SELECT COUNT(*) AS n FROM population_history_file_seed WHERE pool_id = ?').get(pool).n, 0, 'no refusal wrote a row');
});

// ---------------------------------------------------------------------------------------------
// The ROUTE HALF of `POST /api/population/history/rearm-transcripts`
// (lib/api/population.js#handleRearmTranscripts). Driven IN-PROCESS with injected deps — no server,
// no port — exactly as the handler is exported for. These were originally intended for
// tests-integration/replication-outcomes.test.js (which already boots the api router), but that file
// is out of scope for this file, so they live beside the store cases that exercise the same op.
// ---------------------------------------------------------------------------------------------

/** A minimal ServerResponse stand-in capturing the status code and the parsed JSON body. */
function rearmRes() {
  return {
    statusCode: 0,
    body: null,
    writeHead(status) { this.statusCode = status; },
    end(text) { this.body = text ? JSON.parse(text) : null; },
  };
}

S.test('N: the route has an explicit loopbackOnly admin rule (an unruled route is 403 for EVERY caller)', () => {
  const authRules = require('../../../lib/auth-rules');
  const rule = authRules.getHttpAuthRule('POST', '/api/population/history/rearm-transcripts');
  assert.ok(rule, 'the route must have its own rule row — an unruled route is refused auth_rule_missing');
  assert.equal(rule.scope, 'admin');
  assert.equal(rule.mutation, true);
  assert.equal(rule.loopbackOnly, true);
  assert.equal(authRules.authorize({ authenticated: true, isLoopback: true, scopes: new Set(['admin']) }, rule).ok, true);
  assert.equal(authRules.authorize({ authenticated: true, isLoopback: false, scopes: new Set(['admin']) }, rule).code, 'loopback_only');
});

S.test('O: handleRearmTranscripts dry run → 200 {dryRun:true}, calling the owner with the BOX pool and the body args', async () => {
  const api = require('../../../lib/api/population.js');
  const calls = [];
  api.configure({
    db: { populationHistoryMutate: async (op, args) => { calls.push({ op, args }); return { ok: true, dryRun: true, poolId: 'pool-x', sourceInstanceId: 'self', candidates: 4, wouldEnqueue: 4, sample: ['s1'] }; } },
    population: { activePoolId: () => 'pool-x' },
    readJsonRequestBody: async () => ({ limit: 7, dryRun: true }),
  });
  try {
    const res = rearmRes();
    await api.handleRearmTranscripts({ ctmAuth: { isLoopback: true } }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.dryRun, true);
    assert.equal(res.body.candidates, 4);
    // The pool is the BOX's own configuration; the limit/dryRun come from the JSON body.
    assert.deepEqual(calls, [{ op: 'rearmTranscriptFiles', args: { poolId: 'pool-x', limit: 7, dryRun: true } }]);
  } finally { api._resetForTests(); }
});

S.test('P: handleRearmTranscripts refuses a non-loopback caller 403 loopback_only and never calls the owner', async () => {
  const api = require('../../../lib/api/population.js');
  let called = 0;
  api.configure({
    db: { populationHistoryMutate: async () => { called += 1; return { ok: true }; } },
    population: { activePoolId: () => 'pool-x' },
    readJsonRequestBody: async () => ({}),
  });
  try {
    const res = rearmRes();
    await api.handleRearmTranscripts({ ctmAuth: { isLoopback: false } }, res);
    assert.equal(res.statusCode, 403);
    assert.deepEqual(res.body, { ok: false, code: 'loopback_only' });
    assert.equal(called, 0, 'a refused caller never reaches the owner');
  } finally { api._resetForTests(); }
});

S.test('Q: handleRearmTranscripts maps the store\'s named refusal to its status, and an unknown fault to 503', async () => {
  const api = require('../../../lib/api/population.js');
  const depsFor = (mutate) => ({
    db: { populationHistoryMutate: mutate },
    population: { activePoolId: () => 'pool-x' },
    readJsonRequestBody: async () => ({}),
  });
  try {
    // A thrown coded error (the store's own historyError) maps by NAME: 409 for a switched-off producer.
    api.configure(depsFor(async () => { const e = new Error('off'); e.code = 'history_transcripts_disabled'; throw e; }));
    let res = rearmRes();
    await api.handleRearmTranscripts({ ctmAuth: { isLoopback: true } }, res);
    assert.equal(res.statusCode, 409);
    assert.deepEqual(res.body, { ok: false, code: 'history_transcripts_disabled' });
    // An invalid limit is 400; a not-configured pool is 409 (both from the store's closed table).
    api.configure(depsFor(async () => { const e = new Error('bad'); e.code = 'history_invalid'; throw e; }));
    res = rearmRes();
    await api.handleRearmTranscripts({ ctmAuth: { isLoopback: true } }, res);
    assert.equal(res.statusCode, 400);
    assert.equal(res.body.code, 'history_invalid');
    // A thrown error with NO code is an owner-availability fault, never a silent 200.
    api.configure(depsFor(async () => { throw new Error('boom'); }));
    res = rearmRes();
    await api.handleRearmTranscripts({ ctmAuth: { isLoopback: true } }, res);
    assert.equal(res.statusCode, 503);
    assert.deepEqual(res.body, { ok: false, code: 'population_history_owner_unavailable' });
    // An oversize body is 413 and an unparseable one 400 (the shared bounded reader's contract).
    api.configure({
      db: { populationHistoryMutate: async () => ({ ok: true }) },
      population: { activePoolId: () => 'pool-x' },
      readJsonRequestBody: async () => { const e = new Error('request_body_too_large'); e.code = 'request_body_too_large'; throw e; },
    });
    res = rearmRes();
    await api.handleRearmTranscripts({ ctmAuth: { isLoopback: true } }, res);
    assert.equal(res.statusCode, 413);
    assert.equal(res.body.code, 'population_request_too_large');
  } finally { api._resetForTests(); }
});
