'use strict';

// The sync WRITE routes must never answer `200 {}`.
//
// apiSyncApply / apiSyncResync / apiSyncOutboxAck call DB-owner mutation actions through
// `require('./db-owner-client')`'s Proxy, which returns a PROMISE once the server has armed the
// owner worker (server.js `_prepareDbOwnerAndArm` -> `configureOwnerMutations`). The routes used
// to hand that promise straight to `res.end(JSON.stringify(...))`, and `JSON.stringify(promise)`
// is `{}` — so a batch the receiver REJECTED (sync_gap / content_generation_stale) was answered
// `200 {}`, identical to success, and the pusher advanced its outbox cursor past entries that
// were never applied (permanent loss; the receiver's gap never healed).
//
// This file drives the three handlers through a REAL booted server (tests/helpers/server-fixture
// `startServer`), which is the only place the owner-worker arming happens — an in-process unit
// test would call the sync functions synchronously and never see the promise. The receiver here
// is authenticated as a PEER (`CTM_SYNC_PEER_TOKENS`, map mode), so `req.ctmAuth.peerInstanceId`
// is bound and the per-peer checks in the routes are live.
//
// STATUS MAPPING NOTE: an unrecognised rejection maps to 409.
// apiSyncPurge already returned 409 for `['content_generation_stale','session_owned_locally']`
// and 400 otherwise, and lib/auth-rules.js answers an UNAUTHENTICATED sync request with 401
// (`unauthorized`) before the route body runs. lib/sync-push.js therefore maps the known
// conflict reasons (sync_gap, content_generation_*, source_instance_mismatch, session_owned_locally)
// to 409 and everything else (invalid_entry, sync_self_apply_rejected, ...) to 400 — a 4xx the
// pusher must not treat as an ack, which is the property this fix actually needs.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { startServer } = require('./helpers/server-fixture');
const { hangGuardMsFor } = require('../../../tools/wait-for');
const { testFetch } = require('../../../tools/test-http');
const { syncApplyResponseStatus, batchEntriesByBytes, jsonByteLength, MAX_BATCH_BYTES } = require('../lib/sync-push');
// The transcript-copy
// producer and its planners are GONE from lib/sync-transcript-file.js. Only the two path helpers
// survive (`resolvePeerCwd` has a live caller in lib/api/programs/parts/02-handle-post.js), and this
// file pins BOTH the retirement (the case below) and the surviving `transcriptTargetPath`.
const { transcriptTargetPath } = require('../lib/sync-transcript-file');
const { claudeProjectDirForCwd } = require('../lib/resume-cwd');
// The join leg's own chunk size (lib/memory-join.js pins 4 MiB) — NOT the retired transcript chunk
// size this file used to borrow: the case below charges the REAL join chunk on the wire.
const { CHUNK_BYTES } = require('../lib/memory-join');
const { extractReplicaDeleteDiagnostics } = require('./helpers/replica-delete-diagnostic');

const PEER_ID = 'peer-laptop';
const PEER_TOKEN = 'sync-apply-route-token';
const RECEIVER_INSTANCE_ID = 'ctm-box-a';

let server = null;
let dataDir = '';
// Second receiver, also on the DEFAULT (domain-split) topology — the case below needs its own HWM,
// not its own topology. It used to have to boot with CTM_DB_DOMAIN_SPLIT=0 to be able
// to apply a `ctm_session` entry at all; the base-resident handle fix removed that.
let staleServer = null;
let staleDataDir = '';

async function bootReceiver(label, extraEnv = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `ctm-sync-push-${label}-`));
  const srv = await startServer({
    dataDir: dir,
    readyTimeoutMs: hangGuardMsFor(),
    env: {
      CTM_INSTANCE_ID: RECEIVER_INSTANCE_ID,
      // Map mode: the token is bound to a peer id, and the request must name that peer.
      CTM_SYNC_PEER_TOKENS: `${PEER_ID}=${PEER_TOKEN}`,
      // No CTM_SYNC_PEERS: the receiver runs no outbound worker, so nothing races these writes.
      ...extraEnv,
    },
  });
  return { srv, dir };
}

before(async () => {
  ({ srv: server, dir: dataDir } = await bootReceiver('default'));
  ({ srv: staleServer, dir: staleDataDir } = await bootReceiver('stale'));
});

after(async () => {
  for (const [srv, dir] of [[server, dataDir], [staleServer, staleDataDir]]) {
    if (srv) await srv.stop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
  server = null;
  staleServer = null;
});

async function postSync(pathname, body, headers = {}, target = server) {
  const res = await testFetch(`${target.url}${pathname}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${PEER_TOKEN}`,
      'X-CTM-Sync-Peer': PEER_ID,
      ...headers,
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* non-JSON error body */ }
  return { status: res.status, body: json, text };
}

async function getSync(pathname) {
  const res = await testFetch(`${server.url}${pathname}`, {
    headers: {
      Authorization: `Bearer ${PEER_TOKEN}`,
      'X-CTM-Sync-Peer': PEER_ID,
    },
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* non-JSON error body */ }
  return { status: res.status, body: json, text };
}

// The three tests below share one receiver HWM and run in file order (node:test runs top-level
// tests sequentially). Order: accepted (seq 1) -> gap (seq 5) -> snapshot/stale (reset to 50).
test('/api/sync/apply applies an accepted batch and answers 200 with the real result (not {})', async () => {
  const { status, body, text } = await postSync('/api/sync/apply', {
    sourceInstanceId: PEER_ID,
    entries: [{
      seq: 1,
      entityType: 'folder',
      entityId: 'route-folder-1',
      op: 'upsert',
      payload: { folder: { id: 'route-folder-1', name: 'Route Test Folder' } },
    }],
  });

  assert.equal(status, 200, `expected 200, got ${status}: ${text}`);
  assert.equal(body.ok, true);
  assert.equal(body.applied, 1, 'the accepted entry must be counted applied (the un-awaited Promise serialised as "{}")');
  assert.equal(body.results[0].applied, true);
  assert.equal(body.results[0].duplicate, false);
  assert.equal(body.results[0].localEntityId !== undefined, true, 'the materialised local id proves the handler ran');
});

test('a batch with an entity type this build cannot apply is answered 409 unsupported_entity, not 200', async () => {
  // Runs right after the accepted batch (HWM 1, no open gap conflict yet): seq 2 is contiguous,
  // so the only reason to refuse it is the entity type. The HWM stays 1 for the gap case below.
  const { status, body, text } = await postSync('/api/sync/apply', {
    sourceInstanceId: PEER_ID,
    entries: [{
      seq: 2,
      entityType: 'reaction',
      entityId: 'route-reaction-1',
      op: 'upsert',
      payload: {},
    }],
  });
  assert.equal(status, 409, `expected 409, got ${status}: ${text}`);
  assert.equal(body.ok, false);
  assert.equal(body.conflict.reason, 'unsupported_entity');
  assert.equal(body.conflict.seq, 2);
  assert.equal(body.applied, 0);
});

test('a sync_gap batch is answered 409, never 200 (a rejected batch must not look applied)', async () => {
  // HWM is 1 after the accepted batch; seq 5 is not contiguous.
  const { status, body, text } = await postSync('/api/sync/apply', {
    sourceInstanceId: PEER_ID,
    entries: [{
      seq: 5,
      entityType: 'folder',
      entityId: 'route-folder-gap',
      op: 'upsert',
      payload: { folder: { id: 'route-folder-gap', name: 'Gap Folder' } },
    }],
  });

  assert.equal(status, 409, `expected 409, got ${status}: ${text}`);
  assert.equal(body.ok, false);
  assert.equal(body.applied, 0);
  assert.equal(body.conflict.reason, 'sync_gap');
  assert.equal(body.conflict.expectedSeq, 2);
  assert.equal(body.conflict.actualSeq, 5);
});

// NOTE: until the base-resident handle fix this case had to
// run against a CTM_DB_DOMAIN_SPLIT=0 receiver, because on the default topology a `ctm_session`
// entry answered 400 `no such table: conversation_content_generations` — the mutation runs in the
// CORE owner-worker (packages/shared/storage/contract.js tags applySyncSnapshot/applySyncEntries
// `domain: 'core'`), whose `getDb()` is core.db, while `_writeSessionContentGenerationOnHandle`
// resolved `conversation_content_generations` through dbFor() -> firehose -> `getDb()`. Firehose is
// physically the BASE file (task-manager.db). db.js now resolves base-resident tables through one
// cached writable base-file handle, so this runs on the default topology like every other receiver
// here. It still pins a real awaited result (never `200 {}`) in that topology.
test('a content_generation_stale batch is answered 409 and leaves the receiver generation alone', async () => {
  // Raise the receiver's generation for this session to 5 with a snapshot...
  const snapshot = await postSync('/api/sync/apply', {
    sourceInstanceId: PEER_ID,
    snapshot: true,
    resetHwmTo: 50,
    entries: [{
      entityType: 'ctm_session',
      entityId: 'sess-route-1',
      op: 'upsert',
      contentGeneration: 5,
      payload: { sessionId: 'sess-route-1', task: { label: 'route-session', status: 'exited' } },
    }],
  }, {}, staleServer);
  let cleanupDiagnostics = '';
  if (snapshot.status !== 200) {
    // Keep the real rejection visible and capture its per-table error from this
    // fixture's own receiver before teardown removes the isolated data directory.
    try {
      const healthResponse = await testFetch(`${staleServer.url}/api/health`);
      const health = await healthResponse.json();
      cleanupDiagnostics = `; receiver errors: ${JSON.stringify(health.errors)}`;
    } catch (error) {
      cleanupDiagnostics = `; receiver error diagnostics unavailable: ${error.message}`;
    }
    const replicaDeleteWitness = extractReplicaDeleteDiagnostics(staleServer.getLog());
    cleanupDiagnostics += `; replica delete witness: ${JSON.stringify(replicaDeleteWitness)}`;
  }
  assert.equal(snapshot.status, 200, `snapshot should be accepted: ${snapshot.text}${cleanupDiagnostics}`);
  assert.equal(snapshot.body.ok, true);
  assert.equal(snapshot.body.applied, 1);

  // ...then send an incremental entry that predates it.
  const { status, body, text } = await postSync('/api/sync/apply', {
    sourceInstanceId: PEER_ID,
    entries: [{
      seq: 51,
      entityType: 'ctm_session',
      entityId: 'sess-route-1',
      op: 'upsert',
      contentGeneration: 2,
      payload: { sessionId: 'sess-route-1', task: { label: 'stale-write' } },
    }],
  }, {}, staleServer);

  assert.equal(status, 409, `expected 409, got ${status}: ${text}`);
  assert.equal(body.ok, false);
  assert.equal(body.conflict.reason, 'content_generation_stale');
  assert.equal(body.conflict.contentGeneration, 2);
  assert.equal(body.conflict.currentGeneration, 5);
});

test('/api/sync/resync is awaited and returns a real snapshot (entries array + numeric resetHwmTo)', async () => {
  const { status, body, text } = await postSync('/api/sync/resync', { sourceInstanceId: PEER_ID });

  assert.equal(status, 200, `expected 200, got ${status}: ${text}`);
  assert.equal(body.ok, true);
  assert.ok(Array.isArray(body.entries), 'the un-awaited Promise answered `{}` — entries must be a live array');
  assert.equal(Number.isInteger(body.resetHwmTo), true, `resetHwmTo must be numeric, got ${JSON.stringify(body.resetHwmTo)}`);
});

test('/api/sync/outbox/ack is awaited and returns numeric delivered/appliedThrough counters', async () => {
  const { status, body, text } = await postSync('/api/sync/outbox/ack', { throughSeq: 3 });

  assert.equal(status, 200, `expected 200, got ${status}: ${text}`);
  assert.equal(body.ok, true);
  assert.equal(typeof body.delivered, 'number', `delivered must be numeric (the un-awaited Promise serialised as {}), got ${JSON.stringify(body.delivered)}`);
  assert.equal(typeof body.appliedThrough, 'number');
  assert.equal(body.throughSeq, 3);
});

// The route half: the server clamps `limit` itself, whatever the caller asks for
// (listSyncOutbox clamps too; this pins the declared API contract at the route).
test('GET /api/sync/outbox clamps an out-of-range limit instead of trusting the caller', async () => {
  const huge = await getSync('/api/sync/outbox?limit=100000');
  assert.equal(huge.status, 200, huge.text);
  assert.equal(huge.body.ok, true);
  assert.ok(Array.isArray(huge.body.entries));

  const negative = await getSync('/api/sync/outbox?limit=-5');
  assert.equal(negative.status, 200, negative.text);
  assert.equal(negative.body.ok, true);
  assert.ok(negative.body.entries.length <= 1, 'a negative limit clamps to 1, never to "everything"');
  assert.equal(negative.body.count, negative.body.entries.length);
});

// ---------------------------------------------------------------------------
// lib/sync-push.js itself (pure)
// ---------------------------------------------------------------------------

test('syncApplyResponseStatus: 200 for ok, 409 for every conflict-shaped rejection, 400 only for a malformed request, 500 for no result', () => {
  assert.equal(syncApplyResponseStatus({ ok: true }), 200);
  assert.equal(syncApplyResponseStatus({ ok: false, conflict: { reason: 'sync_gap' } }), 409);
  assert.equal(syncApplyResponseStatus({ ok: false, conflict: { reason: 'unsupported_entity' } }), 409);
  assert.equal(syncApplyResponseStatus({ ok: false, conflict: { reason: 'content_generation_future_fence' } }), 409);
  assert.equal(syncApplyResponseStatus({ ok: false, error: 'sync_entries_invalid' }), 409);
  assert.equal(syncApplyResponseStatus({ ok: false, error: 'missing_source_instance' }), 400);
  assert.equal(syncApplyResponseStatus(null), 500);
});

test('batchEntriesByBytes: the longest prefix within the budget, never empty, never over unless a single entry is', () => {
  // ~620 bytes each: the budget floors at 1024, so entries must be large enough for the floor to bite.
  const small = { seq: 1, payload: 'x'.repeat(600) };
  const entries = [small, { ...small, seq: 2 }, { ...small, seq: 3 }, { ...small, seq: 4 }];
  const one = jsonByteLength(small) + 1;
  const budget = Math.max(1024, 2 + one * 2 + 1);
  const batch = batchEntriesByBytes(entries, budget);
  assert.ok(batch.length >= 1 && batch.length < entries.length, `expected a strict prefix, got ${batch.length}`);
  assert.ok(jsonByteLength(batch) <= budget);
  assert.deepEqual(batch.map((e) => e.seq), entries.slice(0, batch.length).map((e) => e.seq));
  const huge = { seq: 9, payload: 'y'.repeat(MAX_BATCH_BYTES + 10) };
  assert.deepEqual(batchEntriesByBytes([huge, small], MAX_BATCH_BYTES).map((e) => e.seq), [9], 'an oversized single entry still ships alone');
  assert.deepEqual(batchEntriesByBytes([], 4096), []);
});

// ---------------------------------------------------------------------------
// The `transcript_file`
// producer and its planners are RETIRED, so the cases that drove them are deleted
// with them. What remains here is the retirement itself, plus the ONE surviving helper
// (`transcriptTargetPath`).
// ---------------------------------------------------------------------------

test('the module surface is EXACTLY the retired-name-free residue — no producer, planner or transport', () => {
  const mod = require('../lib/sync-transcript-file');
  // The pin is the whole surface, not a denylist: on the base commit this module exported the
  // `transcript_file` producer, its file/manifest/chunk planners, the chunk transport and the
  // capability advertisement alongside these, so this assertion FAILS there and PASSES here. Listing
  // the surface this way also keeps the retired identifiers out of the tree while
  // still making any future addition a visible, reviewed decision rather than a silent re-growth.
  assert.deepEqual(Object.keys(mod).sort(), [
    'INBOX_PART_SUFFIX',
    'POOL_CAPABILITIES_SETTING',
    'TRANSCRIPT_CONFLICT_REASON',
    'listSyncInboxPartialFiles',
    'resolvePeerCwd',
    'retireTranscriptCopyConflicts',
    'transcriptTargetPath',
  ], 'no code ships a transcript file, chunk or manifest: the module may not regain a producer/planner/transport export');
  assert.equal(typeof mod.transcriptTargetPath, 'function', 'the kept path helper');
  assert.equal(typeof mod.resolvePeerCwd, 'function', 'the kept path helper (live caller: lib/api/programs/parts/02-handle-post.js)');
});

test('transcriptTargetPath still names the ONE deterministic path a provider transcript occupies on THIS host', () => {
  const homeDir = '/home/tester';
  const claude = transcriptTargetPath(
    { agentSessionId: 'agent-1', provider: 'claude', originCwd: '/Users/example-a/origin', peerCwd: '/Users/example-b/peer' },
    { homeDir },
  );
  assert.equal(path.basename(claude), 'agent-1.jsonl');
  assert.equal(path.dirname(claude), claudeProjectDirForCwd('/Users/example-b/peer', { homeDir }),
    'the path resolves for THIS host\'s workspace binding, not the origin host\'s');
  assert.notEqual(path.dirname(claude), claudeProjectDirForCwd('/Users/example-a/origin', { homeDir }));

  // No peer binding -> the origin path itself (resume-by-id still works from a foreign path).
  const fallback = transcriptTargetPath({ agentSessionId: 'agent-1', provider: 'claude', originCwd: '/Users/example-a/origin' }, { homeDir });
  assert.equal(path.dirname(fallback), claudeProjectDirForCwd('/Users/example-a/origin', { homeDir }));

  const codex = transcriptTargetPath(
    { agentSessionId: 'roll-1', provider: 'codex', originCwd: '/x', codexStamp: '2026-10-18T07:08:09.123Z' },
    { codexSessionsDir: '/codexhome/sessions' },
  );
  assert.equal(codex, '/codexhome/sessions/2026/10/18/rollout-2026-10-18T07-08-09-roll-1.jsonl',
    'the codex dir and file-name stamp both come from the stamp, not from assembly time');

  assert.equal(transcriptTargetPath({ agentSessionId: 'x', provider: 'gemini' }, { homeDir }), null);
});

// ------------------------------------------------------------------------------------------------
// The process-wide encoded-byte bulk budget and its cost/scheduling contract.
//
// These cases pin the SCHEDULER's own contract only: admission, the shared byte budget, per-recipient
// exclusion, the bounded FIFO queue, accurate release on success/throw/reject/abort, and the
// indivisible oversized operation. They do NOT claim that every producer is wired to it yet — that
// integration is by site, and the one producer wired today (the join chunk leg) is pinned in
// tests-integration/memory-join.test.js.
//
// No sleeps: work is held open by an explicit deferred and released causally, and cancellation is
// driven by a fake AbortController, so every verdict reads the same on an idle host and a busy one.

const {
  createBulkBudget, runBulk: sharedRunBulk, snapshot: sharedSnapshot,
  BULK_DOMAINS, DEFAULT_MAX_QUEUED, MAX_PEER_ID_LENGTH,
} = require('../lib/population-bulk-budget');

/** One microtask turn — lets every already-queued continuation run, with no wall-clock delay. */
const turn = () => Promise.resolve();

/** A deferred whose settlement the test controls (never a timer). */
function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

/** A duck-typed AbortController: the two listener methods the budget actually uses, nothing more. */
function fakeAbortController() {
  const listeners = new Set();
  const signal = {
    aborted: false,
    addEventListener: (type, fn) => { if (type === 'abort') listeners.add(fn); },
    removeEventListener: (type, fn) => { if (type === 'abort') listeners.delete(fn); },
    listenerCount: () => listeners.size,
  };
  return {
    signal,
    abort() {
      if (signal.aborted) return;
      signal.aborted = true;
      for (const fn of [...listeners]) fn();
    },
  };
}

test('runBulk refuses an invalid request with a NAMED error and changes no state at all', async () => {
  const budget = createBulkBudget({ maxBytes: 1024, maxQueued: 2 });
  const before = budget.snapshot();
  const cases = [
    [{ domain: 'brain', bytes: 1 }, 'bulk_peer_invalid'],
    [{ peerId: '', domain: 'brain', bytes: 1 }, 'bulk_peer_invalid'],
    [{ peerId: '   ', domain: 'brain', bytes: 1 }, 'bulk_peer_invalid'],
    [{ peerId: ' padded', domain: 'brain', bytes: 1 }, 'bulk_peer_invalid'],
    [{ peerId: 'padded ', domain: 'brain', bytes: 1 }, 'bulk_peer_invalid'],
    [{ peerId: 'in ner', domain: 'brain', bytes: 1 }, 'bulk_peer_invalid'],
    [{ peerId: 'x'.repeat(MAX_PEER_ID_LENGTH + 1), domain: 'brain', bytes: 1 }, 'bulk_peer_invalid'],
    [{ peerId: 'peer-a', domain: 'terminal', bytes: 1 }, 'bulk_domain_invalid'],
    [{ peerId: 'peer-a', domain: 'join', bytes: 1 }, 'bulk_domain_invalid'],
    [{ peerId: 'peer-a', domain: 'brain', bytes: -1 }, 'bulk_bytes_invalid'],
    [{ peerId: 'peer-a', domain: 'brain', bytes: 1.5 }, 'bulk_bytes_invalid'],
    [{ peerId: 'peer-a', domain: 'brain' }, 'bulk_bytes_invalid'],
    [{ peerId: 'peer-a', domain: 'brain', bytes: Number.MAX_SAFE_INTEGER + 1 }, 'bulk_bytes_invalid'],
    [{ peerId: 'peer-a', domain: 'brain', bytes: 1, signal: {} }, 'bulk_signal_invalid'],
    [{ peerId: 'peer-a', domain: 'brain', bytes: 1, signal: 'nope' }, 'bulk_signal_invalid'],
  ];
  for (const [request, code] of cases) {
    const err = await budget.runBulk(request, () => undefined).then(() => null, (e) => e);
    assert.ok(err instanceof TypeError, `${JSON.stringify(request)} refuses with a TypeError`);
    assert.equal(err.code, code, `${JSON.stringify(request)} -> ${code}`);
  }
  const noCallback = await budget.runBulk({ peerId: 'peer-a', domain: 'brain', bytes: 1 }).then(() => null, (e) => e);
  assert.equal(noCallback.code, 'bulk_callback_invalid');

  assert.deepEqual(budget.snapshot(), before, 'a refused request reserved nothing, queued nothing, counted nothing');
});

test('createBulkBudget validates its own options and defaults to the existing 1 MiB MAX_BATCH_BYTES', () => {
  assert.throws(() => createBulkBudget({ maxBytes: -1 }), /maxBytes/);
  assert.throws(() => createBulkBudget({ maxBytes: 1.5 }), /maxBytes/);
  assert.throws(() => createBulkBudget({ maxQueued: 0 }), /maxQueued/);
  const budget = createBulkBudget();
  assert.equal(budget.snapshot().maxBytes, MAX_BATCH_BYTES, 'the default bound IS lib/sync-push.js MAX_BATCH_BYTES');
  assert.equal(MAX_BATCH_BYTES, 1024 * 1024);
  assert.equal(budget.snapshot().maxQueued, DEFAULT_MAX_QUEUED);
  assert.equal(DEFAULT_MAX_QUEUED, 64);
  assert.deepEqual([...BULK_DOMAINS], ['brain', 'conversation', 'history', 'snapshot'], 'the closed domain vocabulary');
});

test('ordinary operations share maxBytes, and a release admits the next FIFO waiter', async () => {
  const budget = createBulkBudget({ maxBytes: 1000 });
  const gate = deferred();
  const started = [];
  const first = budget.runBulk({ peerId: 'peer-a', domain: 'brain', bytes: 600 }, () => {
    started.push('peer-a');
    return gate.promise;
  });
  const second = budget.runBulk({ peerId: 'peer-b', domain: 'history', bytes: 600 }, () => {
    started.push('peer-b');
    return 'b-done';
  });
  await turn();

  assert.deepEqual(started, ['peer-a'], '600 + 600 > 1000: the second waits, it is never refused or clamped');
  assert.deepEqual(budget.snapshot().active, { operations: 1, bytes: 600, oversized: 0 });
  assert.deepEqual(budget.snapshot().queued, { operations: 1, bytes: 600 });

  gate.resolve('a-done');
  assert.equal(await first, 'a-done', 'the callback return value travels through untouched');
  assert.deepEqual(started, ['peer-a', 'peer-b'], 'the release admitted the waiter in FIFO order');
  assert.equal(await second, 'b-done');
  assert.deepEqual(budget.snapshot().active, { operations: 0, bytes: 0, oversized: 0 });
  assert.deepEqual(budget.snapshot().recipients, [], 'a released recipient holds no slot');
});

test('at most ONE active operation per recipient across domains', async () => {
  const budget = createBulkBudget({ maxBytes: 1_000_000 });
  const firstGate = deferred();
  const secondGate = deferred();
  const started = [];
  const byBrain = budget.runBulk({ peerId: 'peer-a', domain: 'brain', bytes: 10 }, () => {
    started.push('peer-a/brain');
    return firstGate.promise;
  });
  const byHistory = budget.runBulk({ peerId: 'peer-a', domain: 'history', bytes: 10 }, () => {
    started.push('peer-a/history');
    return secondGate.promise;
  });
  await turn();

  assert.deepEqual(started, ['peer-a/brain'], 'the same recipient never runs two bulk operations at once');
  assert.deepEqual(budget.snapshot().recipients, [{ peerId: 'peer-a', operations: 1, bytes: 10 }]);
  assert.equal(budget.snapshot().queued.operations, 1, 'the excluded second operation waits its turn');

  firstGate.resolve('one');
  assert.equal(await byBrain, 'one');
  assert.deepEqual(started, ['peer-a/brain', 'peer-a/history']);
  secondGate.resolve('two');
  assert.equal(await byHistory, 'two');
});

test('the queue is bounded — the overflow is refused by name, never dropped silently', async () => {
  const budget = createBulkBudget({ maxBytes: 1, maxQueued: 2 });
  const gate = deferred();
  const started = [];
  const hold = budget.runBulk({ peerId: 'peer-hold', domain: 'snapshot', bytes: 10 }, () => {
    started.push('peer-hold');
    return gate.promise;
  });
  const wait1 = budget.runBulk({ peerId: 'peer-1', domain: 'snapshot', bytes: 10 }, () => { started.push('peer-1'); });
  const wait2 = budget.runBulk({ peerId: 'peer-2', domain: 'snapshot', bytes: 10 }, () => { started.push('peer-2'); });
  await turn();

  assert.deepEqual(budget.snapshot().queued, { operations: 2, bytes: 20 });
  const overflow = await budget.runBulk({ peerId: 'peer-3', domain: 'snapshot', bytes: 10 }, () => undefined)
    .then(() => null, (e) => e);
  assert.equal(overflow.code, 'bulk_queue_full');
  assert.deepEqual(budget.snapshot().queued, { operations: 2, bytes: 20 }, 'the refused request did not displace a waiter');

  gate.resolve();
  await hold;
  await wait1;
  await wait2;
  assert.deepEqual(started, ['peer-hold', 'peer-1', 'peer-2'], 'the two waiters ran in FIFO order');
});

test('an indivisible oversized operation runs ALONE at its ACTUAL charge and the next waiter resumes', async () => {
  const budget = createBulkBudget({ maxBytes: MAX_BATCH_BYTES });
  // The real charge of one 4 MiB join chunk on the wire: base64 inside a JSON body.
  const chunkBody = {
    joinId: 'join-1',
    index: 0,
    total: 3,
    chunkBytes: CHUNK_BYTES,
    dataBase64: Buffer.alloc(CHUNK_BYTES, 7).toString('base64'),
  };
  const bytes = Buffer.byteLength(JSON.stringify(chunkBody), 'utf8');
  assert.ok(bytes > MAX_BATCH_BYTES, `the encoded 4 MiB chunk (${bytes} bytes) exceeds the 1 MiB budget`);

  const gate = deferred();
  const started = [];
  const big = budget.runBulk({ peerId: 'member-1', domain: 'snapshot', bytes }, () => {
    started.push('member-1');
    return gate.promise;
  });
  const next = budget.runBulk({ peerId: 'member-2', domain: 'snapshot', bytes: 256 }, () => {
    started.push('member-2');
    return 'member-2-done';
  });
  await turn();

  assert.deepEqual(started, ['member-1'], 'nothing else is admitted while the oversized operation runs');
  assert.deepEqual(budget.snapshot().active, { operations: 1, bytes, oversized: 1 });
  assert.equal(budget.snapshot().counters.oversizedAdmitted, 1);

  gate.resolve('big-done');
  assert.equal(await big, 'big-done');
  assert.equal(await next, 'member-2-done', 'the waiter resumed: forward progress is preserved');
  assert.deepEqual(started, ['member-1', 'member-2']);
  assert.deepEqual(budget.snapshot().active, { operations: 0, bytes: 0, oversized: 0 });
  assert.equal(budget.snapshot().counters.oversizedCompleted, 1);
});

test('a synchronous throw and a rejection release the reservation and keep the caller\'s own error', async () => {
  const budget = createBulkBudget({ maxBytes: 100 });
  const syncBoom = new Error('sync boom');
  const asyncBoom = new Error('async boom');

  await assert.rejects(
    budget.runBulk({ peerId: 'peer-a', domain: 'brain', bytes: 50 }, () => { throw syncBoom; }),
    (err) => err === syncBoom,
  );
  await assert.rejects(
    budget.runBulk({ peerId: 'peer-a', domain: 'brain', bytes: 50 }, async () => { throw asyncBoom; }),
    (err) => err === asyncBoom,
  );
  assert.deepEqual(await budget.runBulk({ peerId: 'peer-a', domain: 'brain', bytes: 50 }, async () => ({ ok: 1 })), { ok: 1 });

  assert.deepEqual(budget.snapshot().active, { operations: 0, bytes: 0, oversized: 0 });
  assert.deepEqual(budget.snapshot().recipients, []);
  assert.deepEqual(budget.snapshot().counters, {
    admitted: 3, completed: 1, failed: 2, aborted: 0, oversizedAdmitted: 0, oversizedCompleted: 0,
  });
});

test('aborting a QUEUED operation drops its queue item, rejects aborted, and drains the next', async () => {
  const budget = createBulkBudget({ maxBytes: 10 });
  const gate = deferred();
  const controller = fakeAbortController();
  const started = [];
  const hold = budget.runBulk({ peerId: 'peer-hold', domain: 'brain', bytes: 10 }, () => {
    started.push('peer-hold');
    return gate.promise;
  });
  const blocked = budget.runBulk({ peerId: 'peer-blocked', domain: 'brain', bytes: 10, signal: controller.signal }, () => {
    started.push('peer-blocked');
  });
  const behind = budget.runBulk({ peerId: 'peer-behind', domain: 'brain', bytes: 0 }, () => {
    started.push('peer-behind');
  });
  await turn();
  assert.deepEqual(budget.snapshot().queued, { operations: 2, bytes: 10 });

  controller.abort();
  await assert.rejects(blocked, (err) => err.code === 'aborted' && err.name === 'AbortError');

  assert.equal(controller.signal.listenerCount(), 0, 'the queued abort detached its listener');
  await behind;
  assert.deepEqual(started, ['peer-hold', 'peer-behind'], 'the aborted operation never ran; the next waiter did');
  assert.equal(budget.snapshot().counters.aborted, 1);
  assert.equal(budget.snapshot().counters.admitted, 2, 'the aborted operation was never admitted');
  gate.resolve();
  await hold;
});

test('aborting an ACTIVE operation does NOT release before the callback settles', async () => {
  const budget = createBulkBudget({ maxBytes: 10 });
  const controller = fakeAbortController();
  const gate = deferred();
  const seen = [];
  const running = budget.runBulk({ peerId: 'peer-a', domain: 'brain', bytes: 10, signal: controller.signal }, async () => {
    seen.push('started');
    await gate.promise;
    seen.push(`aborted=${controller.signal.aborted}`);
    return 'late-result';
  });
  const waiter = budget.runBulk({ peerId: 'peer-b', domain: 'brain', bytes: 10 }, () => 'waiter-result');
  await turn();

  controller.abort();
  await turn();
  assert.equal(budget.snapshot().active.operations, 1, 'the reservation survives the abort: the transport may still be writing');
  assert.equal(controller.signal.listenerCount(), 1, 'the listener stays attached while the operation is active');
  assert.deepEqual(seen, ['started'], 'the callback runs to its own settlement, not to the abort');

  gate.resolve();
  assert.equal(await running, 'late-result', 'the callback\'s own result is preserved');
  assert.equal(await waiter, 'waiter-result', 'the release admitted the next operation');
  assert.deepEqual(seen, ['started', 'aborted=true']);
  assert.equal(budget.snapshot().active.operations, 0);
  assert.equal(controller.signal.listenerCount(), 0, 'the listener is detached on release');
});

test('a signal already aborted before enqueue reserves nothing and runs nothing', async () => {
  const budget = createBulkBudget({ maxBytes: 100 });
  const controller = fakeAbortController();
  controller.abort();
  const ran = [];
  await assert.rejects(
    budget.runBulk({ peerId: 'peer-a', domain: 'brain', bytes: 10, signal: controller.signal }, () => { ran.push('nope'); }),
    (err) => err.code === 'aborted' && err.name === 'AbortError',
  );
  assert.deepEqual(ran, []);
  assert.deepEqual(budget.snapshot(), {
    maxBytes: 100,
    maxQueued: 64,
    active: { operations: 0, bytes: 0, oversized: 0 },
    queued: { operations: 0, bytes: 0 },
    recipients: [],
    counters: { admitted: 0, completed: 0, failed: 0, aborted: 0, oversizedAdmitted: 0, oversizedCompleted: 0 },
  });
});

test('snapshot is a copy of counts only — no caller payload is echoed, and the budget cannot be mutated', async () => {
  const budget = createBulkBudget({ maxBytes: 100 });
  const gate = deferred();
  let lease = null;
  const held = budget.runBulk({ peerId: 'peer-a', domain: 'brain', bytes: 10, secret: 'do-not-echo' }, (granted) => {
    lease = granted;
    return gate.promise;
  });
  await turn();

  assert.deepEqual(Object.keys(lease), ['peerId', 'domain', 'bytes', 'oversized', 'signal'], 'the lease carries identity, charge and the caller signal — nothing else');
  assert.equal(Object.isFrozen(lease), true);
  const snapshot = budget.snapshot();
  assert.equal(JSON.stringify(snapshot).includes('do-not-echo'), false, 'no caller payload/body is stored or echoed');
  snapshot.active.operations = 999;
  snapshot.recipients.push({ peerId: 'injected', operations: 9, bytes: 9 });
  snapshot.counters.admitted = 999;
  const fresh = budget.snapshot();
  assert.equal(fresh.active.operations, 1);
  assert.deepEqual(fresh.recipients, [{ peerId: 'peer-a', operations: 1, bytes: 10 }]);
  assert.equal(fresh.counters.admitted, 1);

  gate.resolve();
  await held;
});

test('the module exports ONE stable production singleton, and a DI instance stays its own', async () => {
  assert.equal(typeof sharedRunBulk, 'function');
  assert.equal(typeof sharedSnapshot, 'function');
  const before = sharedSnapshot();
  await sharedRunBulk({ peerId: 'singleton-peer', domain: 'snapshot', bytes: 5 }, () => 'ok');
  const after = sharedSnapshot();
  assert.equal(after.counters.admitted, before.counters.admitted + 1, 'every producer shares this one instance');
  assert.equal(after.maxBytes, MAX_BATCH_BYTES);

  const di = createBulkBudget({ maxBytes: 7 });
  assert.equal(di.snapshot().counters.admitted, 0, 'an injected budget owns its own state');
  assert.equal(di.snapshot().maxBytes, 7);
  assert.notEqual(di.runBulk, sharedRunBulk);
});
