'use strict';

// two REAL instances, two REAL servers (tests/helpers/server-fixture
// `startServer`), converging over the peer HTTP surface — no in-process shortcuts.
//
// Topology
//   nodeA (A)  CTM_SYNC_PEERS=<nodeB http://127.0.0.1:{nodeBPort}>  -> runs the worker
//   nodeB  (B)  CTM_SYNC_PEERS=<black hole http://127.0.0.1:9>       -> producers ON, worker
//                                                                    never reaches the nodeA
// The black hole is what makes the two directions ATTRIBUTABLE: every row that reaches the
// nodeA got there by the NODE_A's own pull, and every row that reaches node B got there by
// the NODE_A's own push.
//
// A deliberate, measured deviation from a peerless B: here the producers
// are gated by the SAME predicate the worker is — `_syncFeatureEnabled(kind)` →
// `parseSyncPeers(env).length > 0` (db.js:2007-2017, `_maybeEnqueueDomainOutbox`) — so a
// genuinely peerless B enqueues nothing at all and the "a prompt created on B appears on A via
// pull" half is unreachable. B therefore names an UNREACHABLE peer: its producers run,
// its own worker can never dial A, and pull/push stay separately observable. (Measured with a
// booted fixture: peerless -> 0 outbox rows; black-hole peer -> 1 at boot, more per write.)
//
// Per-kind flags: both hosts run with the settings and sessions producers OFF, so the batches the
// convergence cases assert on are exactly the rows this file wrote (a boot-time `ctm_last_boot_at`
// setting row would otherwise ride along in every batch).
// Those two kinds USED to be un-appliable here as well: before follow-up #12 (Part A) a
// `setting` entry answered 400 `no such table: settings` and a `ctm_session` entry 400 `no such
// table: conversation_content_generations` on the default topology, because the apply runs as a
// DB_OWNER_MUTATION_ACTION inside a per-domain owner worker whose `getDb()` is core.db, while
// `dbFor()`'s base-resident exemption returned that same `getDb()`. db.js now resolves every
// base-resident table (and the never-extracted `firehose` domain) through one cached WRITABLE
// base-file handle, so the case below runs on the DEFAULT topology and asserts the
// `setting` apply directly.
//
// Snapshot re-send on a seq gap and the per-peer cursor are exercised here end to end; the
// unit-level proofs live in tests/hosted-sync-worker.test.js and
// tests-integration/hosted-sync-db.test.js.
//
// The status mapping matters for the push path: a receiver that rejects a batch must answer
// 409 with `conflict.reason`, or the pusher would treat the rejection as an ack.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { waitFor, hangGuardMsFor } = require('../../../tools/wait-for');
const { startServer } = require('../tests/helpers/server-fixture');
const { testFetch } = require('../../../tools/test-http');

const NODE_A = 'ctm-node-a';
const NODE_B = 'ctm-node-b';
const PEER_TOKENS = `${NODE_A}=node-a-token,${NODE_B}=node-b-token`;
// A port nothing listens on: node B's worker can never dial the nodeA.
const BLACK_HOLE = 'http://127.0.0.1:9';
// Both hosts opt out of the two chatty kinds the convergence cases do not need (see the header).
const KIND_OPTOUT = {
  CTM_SYNC_SETTINGS_ENABLED: '0',
  CTM_SYNC_SESSIONS_ENABLED: '0',
};

let tmpRoot = '';
let dirA = '';
let dirB = '';
let dirR = '';
let nodeBPort = 0;
let nodeA = null;   // A — the only instance running a reachable sync worker
let nodeB = null;    // B — receiver for the convergence + restart cases
let receiver = null; // R — third, default-topology receiver for the setting + ctm_session mirror case

function nodeAEnv() {
  return {
    CTM_INSTANCE_ID: NODE_A,
    CTM_SYNC_PEER_TOKENS: PEER_TOKENS,
    CTM_SYNC_PEERS: `${NODE_B}=http://127.0.0.1:${nodeBPort}`,
    CTM_SYNC_POLL_INTERVAL_MS: '1000',
    // Bound the failure backoff so the restart case (where the peer is down for a few seconds)
    // resumes promptly instead of waiting out the 60 s ceiling.
    CTM_SYNC_FAILURE_BACKOFF_MS: '1000',
    CTM_SYNC_FAILURE_BACKOFF_MAX_MS: '3000',
    // GET /api/instance/sync-status is served from a built-context cache (server.js:52194, 20 s by
    // default). Every wait in this file reads live worker state, and the outage window below is
    // only a few seconds, so the cache would otherwise hide the very tick under test.
    CTM_HOSTED_CONTEXT_TTL_MS: '1000',
    ...KIND_OPTOUT,
  };
}

function nodeBEnv() {
  return {
    CTM_INSTANCE_ID: NODE_B,
    CTM_SYNC_PEER_TOKENS: PEER_TOKENS,
    CTM_SYNC_PEERS: `${NODE_A}=${BLACK_HOLE}`,
    CTM_SYNC_POLL_INTERVAL_MS: '60000',
    // Same reason as the nodeA: GET /api/instance/sync-status is a cached context (20 s default),
    // and the receiver's outbox cursor is asserted against a push the nodeA just completed.
    CTM_HOSTED_CONTEXT_TTL_MS: '1000',
    ...KIND_OPTOUT,
  };
}

before(async () => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-sync-two-instance-'));
  dirA = path.join(tmpRoot, 'a');
  dirB = path.join(tmpRoot, 'b');
  dirR = path.join(tmpRoot, 'r');
  for (const dir of [dirA, dirB, dirR]) fs.mkdirSync(dir);
  // Boot node B FIRST, on the fixture's own auto-picked port, and hand the nodeA its real
  // number. Only the NODE_A depends on node B's port (`nodeBEnv()`'s peer is the black hole), so
  // pinning node B up front was never needed to break a cycle — and a caller-pinned port is
  // started exactly once, with NO retry and NO identity polling (tests/helpers/server-fixture.js
  // startServer: `maxAttempts = pinned ? 1 : 2`). That is the shape both recorded failures have
  // (`waitFor: server-fixture ready on http://… aborted server-fixture child exited before ready
  // (code=N …)` and `server-fixture readiness identity mismatch`, every row of the file, before()
  // failing the whole run). The auto-picked path instead retries a child that died before serving
  // and treats a foreign responder as "not ready yet", so the first boot no longer hangs on a single
  // answer. The RESTART case still comes back on the same port (nodeBPort) by design.
  nodeB = await startServer({ dataDir: dirB, env: nodeBEnv(), readyTimeoutMs: hangGuardMsFor() });
  nodeBPort = nodeB.port;
  nodeA = await startServer({ dataDir: dirA, env: nodeAEnv(), readyTimeoutMs: hangGuardMsFor() });
});

after(async () => {
  for (const srv of [nodeA, nodeB, receiver]) {
    if (srv) await srv.stop();
  }
  nodeA = null;
  nodeB = null;
  receiver = null;
  if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true });
});

async function api(server, method, pathname, body) {
  const res = await testFetch(`${server.url}${pathname}`, {
    method,
    headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* non-JSON error body */ }
  return { status: res.status, body: json, text };
}

async function createPrompt(server, title, content) {
  const created = await api(server, 'POST', '/api/prompts', { title, content });
  assert.equal(created.status, 201, `createPrompt(${title}) failed: ${created.status} ${created.text}`);
  return created.body.id;
}

async function createFolder(server, name) {
  const created = await api(server, 'POST', '/api/folders', { name });
  assert.equal(created.status, 201, `createFolder(${name}) failed: ${created.status} ${created.text}`);
  return created.body.id;
}

// Both readers are handed to waitFor as predicates, and tools/wait-for.js propagates a predicate
// throw OR rejection immediately instead of retrying (`a rejection from predicate propagates
// immediately`, :80-81; a synchronous throw is `settle(reject, err)`, :138-143). A transient
// non-200 (`null`, which used to throw on `.length` inside the predicate) or a reset connection
// therefore failed the test outright under load. Answer an empty list for anything that is not a
// clean 200 body: "the row I am looking for is not there yet" is exactly what the poll retries.
async function readList(server, pathname, key) {
  try {
    const res = await api(server, 'GET', pathname);
    if (res.status !== 200) return [];
    const body = res.body;
    return Array.isArray(body) ? body : (body?.[key] || body?.items || []);
  } catch {
    // expected: the receiver was mid-restart/overloaded; the caller's waitFor retries the read
    return [];
  }
}

async function findPrompts(server, search) {
  const rows = await readList(server, `/api/prompts?search=${encodeURIComponent(search)}`, 'prompts');
  return rows.filter((row) => String(row.title || '').includes(search));
}

async function findFolders(server, search) {
  const rows = await readList(server, '/api/folders', 'folders');
  return rows.filter((row) => String(row.name || '').includes(search));
}

async function syncStatus(server) {
  const res = await api(server, 'GET', '/api/instance/sync-status');
  assert.equal(res.status, 200, `sync-status failed: ${res.status} ${res.text}`);
  return res.body;
}

// Resolves once the nodeA's worker has COMPLETED a push tick that started after this call:
// push[0].lastAttemptAt is stamped when a tick's push finishes (hosted-sync-worker.js tick), so
// it must advance twice -- the first advance may be a tick that was already in flight. An
// absence ("no duplicates") asserted after this has been given a tick that would have delivered
// the duplicate, instead of a sleep guessing how long that takes.
async function afterPushTick(label) {
  let seen = (await syncStatus(nodeA)).transport.push?.[0]?.lastAttemptAt ?? null;
  for (let advance = 1; advance <= 2; advance += 1) {
    const previous = seen;
    seen = await waitFor(async () => {
      const at = (await syncStatus(nodeA)).transport.push?.[0]?.lastAttemptAt ?? null;
      return at !== null && at !== previous ? at : null;
    }, { label: `${label}: push tick ${advance}` });
  }
}

test('sync is enabled by configured peers, and the status reports per-peer push and pull', async () => {
  const nodeAStatus = await syncStatus(nodeA);
  // Only CTM_SYNC_PEERS is set on this host — no CTM_SYNC_MODE, no enable flag — which is the
  // deployment shape this fixture pins (and what replaced the flag with).
  assert.equal(nodeAStatus.enabled, true, 'the nodeA has a peer configured');
  assert.equal(nodeAStatus.mode, 'hybrid');
  assert.equal(nodeAStatus.transport.enabled, true);
  assert.equal(nodeAStatus.transport.started, true);
  assert.equal(nodeAStatus.transport.peerCount, 1);
  // the push half reports its own per-peer record. The worker ticks on a 1 s interval from
  // boot, so by the time this reads, a push attempt has usually already run — the property under
  // test is the RECORD SHAPE, not "nothing has happened yet".
  assert.equal(Array.isArray(nodeAStatus.transport.push), true, 'transport.push is a per-peer array');
  for (const record of nodeAStatus.transport.push) {
    assert.equal(record.peer, NODE_B);
    for (const field of ['lastAttemptAt', 'lastOkAt', 'lastDeliveredSeq', 'lastError']) {
      assert.equal(Object.prototype.hasOwnProperty.call(record, field), true,
        `push record is missing ${field}: ${JSON.stringify(record)}`);
    }
  }
  assert.equal(Array.isArray(nodeAStatus.transport.pull), true);

  const nodeBStatus = await syncStatus(nodeB);
  assert.equal(nodeBStatus.enabled, true, 'node B has a (black-hole) peer configured, so its producers run');
  assert.equal(nodeBStatus.transport.started, true);
});

test('a prompt and a folder created on the nodeA reach node B over the PUSH worker', async () => {
  await createPrompt(nodeA, 'fx4-push-prompt', 'pushed by node A');
  await createFolder(nodeA, 'fx4-push-folder');

  const found = await waitFor(async () => {
    const rows = await findPrompts(nodeB, 'fx4-push-prompt');
    return rows.length ? rows : null;
  }, { label: 'the pushed prompt on node B' });
  assert.equal(found.length, 1, 'exactly one copy is materialised on the receiver');
  assert.equal(found[0].content, 'pushed by node A');

  const folders = await waitFor(async () => {
    const rows = await findFolders(nodeB, 'fx4-push-folder');
    return rows.length ? rows : null;
  }, { label: 'the pushed folder on node B' });
  assert.equal(folders.length, 1);

  // The push half reports through its own per-peer record, and only an accepted batch
  // advances this peer's cursor.
  const status = await waitFor(async () => {
    const s = await syncStatus(nodeA);
    const push = s.transport.push?.[0];
    return push && push.lastOkAt && push.lastError === null && push.lastDeliveredSeq > 0 ? push : null;
  }, { label: 'a successful push record on the nodeA' });
  assert.equal(status.peer, NODE_B);
  assert.equal(status.lastError, null);
  assert.ok(status.lastDeliveredSeq > 0, `expected a delivered cursor, got ${JSON.stringify(status)}`);
  assert.equal(status.lastAttemptAt !== null, true);

  // The node B's inbound cursor for the nodeA agrees with what the nodeA believes it delivered.
  // Polled: the status context is cached (1 s here), so the receiver can legitimately report the
  // pre-push snapshot for one tick.
  await waitFor(async () => {
    const nodeBStatus = await syncStatus(nodeB);
    return nodeBStatus.outbox.lastInboundSeq >= status.lastDeliveredSeq ? nodeBStatus : null;
  }, { label: 'node B inbound cursor to catch up with the pusher' });
});

test('a prompt created on node B reaches the nodeA over the PULL worker, which acks it', async () => {
  await createPrompt(nodeB, 'fx4-pull-prompt', 'pulled by node A');

  const found = await waitFor(async () => {
    const rows = await findPrompts(nodeA, 'fx4-pull-prompt');
    return rows.length ? rows : null;
  }, { label: 'the pulled prompt on the nodeA' });
  assert.equal(found.length, 1);
  assert.equal(found[0].content, 'pulled by node A');

  // Over HTTP: the nodeA reads node B's outbox as an IDENTIFIED peer and then ACKs through
  // /api/sync/outbox/ack, where the ack is clamped to the seq that peer was actually served. The
  // observable end-to-end consequence is node B's global pending count draining.
  await waitFor(async () => {
    const s = await syncStatus(nodeB);
    return s.outbox.pendingCount === 0 ? s : null;
  }, { label: 'node B outbox to drain after the ack' });

  const pull = (await syncStatus(nodeA)).transport.pull?.[0];
  assert.ok(pull, 'the nodeA reports a pull record per peer');
  assert.equal(pull.peer, NODE_B);
  assert.equal(pull.ok, true, `pull should have succeeded: ${JSON.stringify(pull)}`);

  // The node B's worker was never involved: its only peer is the black hole, so its own record
  // must not claim a successful pull from the nodeA.
  const nodeBPull = (await syncStatus(nodeB)).transport.pull?.[0];
  assert.ok(!nodeBPull || nodeBPull.ok === false, 'node B cannot reach the nodeA, so it cannot report a successful pull');
});

test('a batch that fails while the receiver is down is delivered exactly once after the restart', async () => {
  const countBefore = (await findPrompts(nodeB, 'fx4-push-prompt')).length;
  assert.equal(countBefore, 1);

  const deliveredBefore = (await syncStatus(nodeA)).transport.push[0].lastDeliveredSeq;
  await nodeB.stop();
  // Written while the receiver is unreachable: this is the fault window — the row exists on
  // the pusher, the receiver has never seen it, and the push attempt in between must not advance
  // the pusher's cursor past it.
  await createPrompt(nodeA, 'fx4-while-down', 'queued while node B was down');
  // Wait for the worker to record the failed pull (the event), not for time to pass.
  const during = await waitFor(async () => {
    const s = await syncStatus(nodeA);
    return s.transport.pull?.[0]?.ok === false ? s : null;
  }, { label: 'a failed pull record on the nodeA while node B is down' });
  // The tick fails at the PULL (the peer is gone), and the worker deliberately skips the push for a
  // failed pull rather than pushing into a peer it cannot read — so the outage shows up on the pull
  // record, and the cursor proves the queued row was not marked delivered.
  assert.equal(during.transport.pull[0].ok, false,
    `expected a failed pull record while node B was down, got ${JSON.stringify(during.transport.pull)}`);
  // The tick record carries the failure as either an `error` string or the backoff/skip shape the
  // worker writes when the peer is in a failure backoff window ({ok:false, skipped:true,
  // backoff:true}) — the outage is a few seconds wide here, so both spellings are legitimate.
  const failure = during.transport.pull[0];
  assert.equal(typeof failure.error === 'string' || failure.backoff === true, true,
    `expected a failed pull record to name the failure, got ${JSON.stringify(failure)}`);
  assert.equal(during.transport.push[0].lastDeliveredSeq, deliveredBefore,
    'a failed tick must not advance the peer outbox cursor');

  nodeB = await startServer({ dataDir: dirB, port: nodeBPort, env: nodeBEnv(), readyTimeoutMs: hangGuardMsFor() });

  const resumed = await waitFor(async () => {
    const rows = await findPrompts(nodeB, 'fx4-while-down');
    return rows.length ? rows : null;
  }, { label: 'post-restart delivery of the queued prompt' });
  assert.equal(resumed.length, 1, 'the row written during the outage arrives after the restart');

  // ...and nothing is re-materialised twice: the earlier rows survive the restart exactly once,
  // and the cursor resumes from where it stopped rather than from zero.
  await afterPushTick('after the receiver restart');
  assert.equal((await findPrompts(nodeB, 'fx4-push-prompt')).length, 1, 'a receiver restart must not duplicate an already-delivered row');
  assert.equal((await findPrompts(nodeB, 'fx4-while-down')).length, 1, 'the post-restart batch must not be re-applied');
  assert.equal((await findFolders(nodeB, 'fx4-push-folder')).length, 1);

  const status = await waitFor(async () => {
    const s = await syncStatus(nodeA);
    const push = s.transport.push?.[0];
    return push && push.lastError === null && push.lastOkAt ? push : null;
  }, { label: 'the push record to recover' });
  assert.ok(status.lastDeliveredSeq > deliveredBefore, 'the queued row is delivered after the restart');
  await waitFor(async () => {
    const nodeBStatus = await syncStatus(nodeB);
    return nodeBStatus.outbox.lastInboundSeq >= status.lastDeliveredSeq ? nodeBStatus : null;
  }, { label: 'the receiver cursor to catch up after the restart' });
});

test('a seq gap on the receiver makes the pusher re-send a snapshot, and the two converge', async () => {
  // Force the receiver past the pusher's sequence space: a snapshot with a high cutover seq. The
  // pusher's next incremental batch (seq << that) is then rejected with `sync_gap`, which is
  // exactly the case that used to loop forever.
  const jumped = await api(nodeB, 'POST', '/api/sync/apply', {
    sourceInstanceId: NODE_A,
    snapshot: true,
    resetHwmTo: 100000,
    entries: [],
  });
  assert.equal(jumped.status, 200, `snapshot jump failed: ${jumped.status} ${jumped.text}`);
  assert.equal(jumped.body.ok, true);

  await createPrompt(nodeA, 'fx4-gap-prompt', 'survives the seq gap');

  const found = await waitFor(async () => {
    const rows = await findPrompts(nodeB, 'fx4-gap-prompt');
    return rows.length ? rows : null;
  }, { label: 'the gap prompt to arrive after the snapshot re-send' });
  assert.equal(found.length, 1, 'the snapshot re-send healed the gap');

  const status = await waitFor(async () => {
    const s = await syncStatus(nodeA);
    const push = s.transport.push?.[0];
    return push && push.lastError === null && push.lastOkAt ? push : null;
  }, { label: 'the push record to recover' });
  assert.equal(status.lastError, null);

  // The snapshot re-send must not have produced duplicates of the rows the receiver already had.
  await afterPushTick('after the snapshot re-send');
  assert.equal((await findPrompts(nodeB, 'fx4-push-prompt')).length, 1);
  assert.equal((await findPrompts(nodeB, 'fx4-while-down')).length, 1);
  assert.equal((await findFolders(nodeB, 'fx4-push-folder')).length, 1);
});

test('follow-up #12: a setting and an exited ctm_session apply on a DEFAULT-topology receiver', async () => {
  // Both entries below are the exact two that used to fail on the default topology (400
  // `no such table: settings` / `no such table: conversation_content_generations` — see the
  // header). They run against a plain third instance with NO CTM_DB_DOMAIN_SPLIT override, so
  // this case is the regression guard for the base-resident handle fix.
  receiver = await startServer({
    dataDir: dirR,
    env: {
      CTM_INSTANCE_ID: NODE_B,
      CTM_SYNC_PEER_TOKENS: PEER_TOKENS,
    },
    readyTimeoutMs: hangGuardMsFor(),
  });

  const settingEntry = {
    seq: 1,
    entityType: 'setting',
    entityId: 'fx4-peer-setting',
    op: 'upsert',
    payload: { key: 'fx4-peer-setting', value: { from: NODE_A } },
  };
  const entry = {
    seq: 2,
    entityType: 'ctm_session',
    entityId: 'fx4-peer-session',
    op: 'upsert',
    contentGeneration: 1,
    payload: {
      sessionId: 'fx4-peer-session',
      task: { label: 'Runs on node A', status: 'exited', cwd: '/tmp', cmd: 'bash' },
    },
    originInstanceId: NODE_A,
    currentOwnerInstanceId: NODE_A,
  };
  const applied = await api(receiver, 'POST', '/api/sync/apply', {
    sourceInstanceId: NODE_A,
    entries: [settingEntry, entry],
  });
  assert.equal(applied.status, 200, `session apply failed: ${applied.status} ${applied.text}`);
  assert.equal(applied.body.ok, true);
  assert.equal(applied.body.applied, 2, `both entries must apply on the default topology: ${applied.text}`);
  assert.equal(applied.body.results[0].applied, true, 'the setting entry applies (follow-up #12)');
  assert.equal(applied.body.results[1].materialized, true);

  // Read the results where they actually land: the setting in `settings` (base-resident, so the
  // base file) and the session mirror in startup_tasks, which the domain split puts in core.db —
  // owned by the peer, status 'exited' (exited stays exited; a still-running remote row is the one
  // parked as 'remote-mirror' — see _applySyncCtmSessionOnHandle).
  const Database = require('better-sqlite3');
  const readBase = new Database(path.join(dirR, 'task-manager.db'), { readonly: true });
  const readCore = new Database(path.join(dirR, 'core.db'), { readonly: true });
  try {
    const setting = readBase.prepare('SELECT value FROM settings WHERE key = ?').get('fx4-peer-setting');
    assert.ok(setting, 'the setting row was written on the receiver');
    assert.deepEqual(JSON.parse(setting.value), { from: NODE_A });
    const row = readCore.prepare('SELECT * FROM startup_tasks WHERE ctm_session_id = ?').get('fx4-peer-session');
    assert.ok(row, 'the mirror row was written on the receiver');
    assert.equal(row.status, 'exited');
    assert.equal(row.label, 'Runs on node A');
    assert.equal(row.current_owner_instance_id, NODE_A);
    assert.equal(row.origin_instance_id, NODE_A);
  } finally {
    readBase.close();
    readCore.close();
  }

  // A replay is a no-op duplicate: the mirror is idempotent.
  const replay = await api(receiver, 'POST', '/api/sync/apply', {
    sourceInstanceId: NODE_A,
    entries: [settingEntry, entry],
  });
  assert.equal(replay.status, 200);
  assert.equal(replay.body.applied, 0);
  assert.equal(replay.body.results[0].duplicate, true);
});

// ---------------------------------------------------------------------------------------------
// The transcript FILE no longer travels.
//
// This block used to pin the `transcript_file` copy end to end. The copy is REMOVED: the
// STOPPED transition on a peered box enqueues ZERO transcript entities, and an OLDER peer
// that still pushes a legacy `transcript_file` / `transcript_manifest` entry is ACKNOWLEDGED and
// dropped, writing no file, no `.part` and no `sync_transcript_replicas` row.
//
// Topology for this block: a SECOND origin/receiver pair (A2 -> B2), same shapes as the pair above
// (A2 names B2 as its peer, B2 names the black hole so nothing dials back), but with an ISOLATED
// `HOME` per side — a consumer that still wrote a copy would resolve its write target from
// `os.homedir()`, so the isolation keeps such a write out of the operator's real transcript tree.
//
// The origin side is driven HONESTLY: the fake transcript is written into A2's temp HOME under the
// encoded project dir, the session rows are seeded into A2's own sqlite files (there is no HTTP
// route that creates a startup_tasks row), and the STOPPED transition is the real one —
// `POST /api/sessions/:id/park` -> db.js `markStartupTaskParked`. A2's own push worker then carries
// whatever there is to carry to B2.
//
// The wire + consumer half is also proven without a server in
// tests-integration/hosted-sync-db.test.js; the producer gate (a RUNNING session never enqueues)
// is proven there by spy too.

const crypto = require('node:crypto');
const Database = require('better-sqlite3');
const syncTranscriptFile = require('../lib/sync-transcript-file');
const { claudeProjectDirForCwd } = require('../lib/resume-cwd');

// Every timeout below is the gate's own hang guard, with an explicit fallback so a direct
// `node --test` run (no argv[1] match) still gets a real budget instead of a 0 ms deadline.
const HANG_MS = hangGuardMsFor() || 120_000;

function sha256OfFile(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

// A host's own outbox rows for one entity type, read straight out of its core.db. This is the
// PRODUCER side observed in place (the entry exists before any worker moved it), so a test can
// separate "the transition enqueued the file" from "the worker carried it to the peer".
function originOutboxRows(dataDir, entityType) {
  const core = new Database(path.join(dataDir, 'core.db'), { readonly: true, fileMustExist: true, timeout: 5000 });
  try {
    return core.prepare('SELECT seq, entity_type, entity_id, op, payload FROM sync_outbox WHERE entity_type = ? ORDER BY seq ASC')
      .all(entityType);
  } catch {
    return []; // expected: the schema has not been ensured yet on a just-booted host — the caller polls
  } finally {
    core.close();
  }
}

// Seed what the origin host would already have for a session it created and then stopped: the
// identity rows (core.db) and the ingest cursor (task-manager.db, FIREHOSE).
function seedOriginSession({ dataDir, ctmSessionId, agentSessionId, provider, cwd, jsonlPath, bytes }) {
  const core = new Database(path.join(dataDir, 'core.db'), { timeout: 5000 });
  const base = new Database(path.join(dataDir, 'task-manager.db'), { timeout: 5000 });
  try {
    core.prepare(`
      INSERT INTO ctm_sessions (id, provider, cwd, origin_instance_id, current_owner_instance_id, updated_at)
      VALUES (?, ?, ?, ?, ?, datetime('now'))
      ON CONFLICT(id) DO UPDATE SET cwd = excluded.cwd, updated_at = datetime('now')
    `).run(ctmSessionId, provider, cwd, NODE_A, NODE_A);
    core.prepare(`
      INSERT INTO startup_tasks (ctm_session_id, label, cmd, args, cwd, status, origin_instance_id, current_owner_instance_id, ctm_instance_id)
      VALUES (?, ?, 'claude', '[]', ?, 'running', ?, ?, ?)
      ON CONFLICT(ctm_session_id) DO UPDATE SET status = 'running', cwd = excluded.cwd
    `).run(ctmSessionId, `fx3 origin ${provider}`, cwd, NODE_A, NODE_A, NODE_A);
    core.prepare(`
      INSERT INTO agent_sessions (agent_session_id, ctm_session_id, origin_instance_id, provider, provider_resume_id, jsonl_path, hostname, file_size)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(agent_session_id) DO UPDATE SET jsonl_path = excluded.jsonl_path, file_size = excluded.file_size
    `).run(agentSessionId, ctmSessionId, NODE_A, provider, `fx3-resume-${agentSessionId}`, jsonlPath, 'node-a-host', bytes);
    base.prepare(`
      INSERT INTO transcript_files (jsonl_path, agent_session_id, ctm_session_id, provider, size, mtime_ms, offset, status)
      VALUES (?, ?, ?, ?, ?, ?, 0, 'ok')
      ON CONFLICT(jsonl_path) DO UPDATE SET size = excluded.size, mtime_ms = excluded.mtime_ms
    `).run(jsonlPath, agentSessionId, ctmSessionId, provider, bytes, Date.now());
  } finally {
    core.close();
    base.close();
  }
}

test('a stopped session ships NO transcript — parking enqueues zero entities and the peer writes nothing', async () => {
  const homeA = path.join(tmpRoot, 'fx7-home-a');
  const homeB = path.join(tmpRoot, 'fx7-home-b');
  const dataA = path.join(tmpRoot, 'fx7-a2');
  const dataB = path.join(tmpRoot, 'fx7-b2');
  for (const dir of [homeA, homeB, dataA, dataB]) fs.mkdirSync(dir, { recursive: true });

  const peer = await startServer({
    dataDir: dataB,
    env: {
      CTM_INSTANCE_ID: NODE_B,
      CTM_SYNC_PEER_TOKENS: PEER_TOKENS,
      CTM_SYNC_PEERS: `${NODE_A}=${BLACK_HOLE}`,
      CTM_SYNC_POLL_INTERVAL_MS: '60000',
      CTM_HOSTED_CONTEXT_TTL_MS: '1000',
      HOME: homeB,
      ...KIND_OPTOUT,
    },
    readyTimeoutMs: HANG_MS,
  });
  const origin = await startServer({
    dataDir: dataA,
    env: {
      CTM_INSTANCE_ID: NODE_A,
      CTM_SYNC_PEER_TOKENS: PEER_TOKENS,
      CTM_SYNC_PEERS: `${NODE_B}=http://127.0.0.1:${peer.port}`,
      CTM_SYNC_POLL_INTERVAL_MS: '1000',
      CTM_SYNC_FAILURE_BACKOFF_MS: '1000',
      CTM_SYNC_FAILURE_BACKOFF_MAX_MS: '3000',
      CTM_HOSTED_CONTEXT_TTL_MS: '1000',
      HOME: homeA,
      ...KIND_OPTOUT,
    },
    readyTimeoutMs: HANG_MS,
  });

  const countOnB = (sql) => {
    const core = new Database(path.join(dataB, 'core.db'), { readonly: true, fileMustExist: true, timeout: 5000 });
    try { return Number(Object.values(core.prepare(sql).get())[0] || 0) || 0; }
    catch { return -1; } finally { core.close(); }
  };

  try {
    // ---- The origin's own artifacts: a fake Claude jsonl written into A's temp HOME under the
    // encoded project dir (the real `claude` CLI is never launched), plus the rows a session that
    // was created and then stopped on A would already have.
    const CLAUDE_AGENT = 'fx7claude0001';
    const CLAUDE_SESSION = 'fx7-ctm-claude';
    const claudeCwd = path.join(homeA, 'proj');
    fs.mkdirSync(claudeCwd, { recursive: true });
    const claudeProjectDir = claudeProjectDirForCwd(claudeCwd, { homeDir: homeA });
    fs.mkdirSync(claudeProjectDir, { recursive: true });
    const claudeJsonl = path.join(claudeProjectDir, `${CLAUDE_AGENT}.jsonl`);
    const claudeBody = [
      JSON.stringify({ type: 'session_meta', sessionId: CLAUDE_AGENT, cwd: claudeCwd }),
      JSON.stringify({ type: 'user', message: { role: 'user', content: 'fx7 payload' } }),
      JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: 'fx7 done' } }),
      '',
    ].join('\n');
    fs.writeFileSync(claudeJsonl, claudeBody);
    const claudeSha = sha256OfFile(claudeJsonl);
    seedOriginSession({
      dataDir: dataA, ctmSessionId: CLAUDE_SESSION, agentSessionId: CLAUDE_AGENT,
      provider: 'claude', cwd: claudeCwd, jsonlPath: claudeJsonl, bytes: Buffer.byteLength(claudeBody),
    });

    const claudeTarget = syncTranscriptFile.transcriptTargetPath(
      { provider: 'claude', agentSessionId: CLAUDE_AGENT, originCwd: claudeCwd },
      { homeDir: homeB },
    );

    // ---- The STOPPED transition is the REAL one, reached over the real route:
    // POST /api/sessions/:id/park -> db.js `markStartupTaskParked`. The origin's
    // coordinator no longer enqueues a transcript file.
    const parked = await api(origin, 'POST', `/api/sessions/${CLAUDE_SESSION}/park`, { reason: 'fx7-test' });
    assert.equal(parked.status, 200, `park(${CLAUDE_SESSION}) failed: ${parked.status} ${parked.text}`);
    assert.equal(parked.body.ok, true);

    // A barrier that proves the origin's worker really ticked AFTER the park: create a prompt on the
    // origin and wait for it on the peer (prompts still replicate). Only then is "zero transcript
    // entities" a statement about a live tick, not an idle one.
    const barrier = await api(origin, 'POST', '/api/prompts', { title: 'fx7 barrier', content: 'fx7 barrier' });
    assert.ok(barrier.status === 200 || barrier.status === 201, `barrier prompt failed: ${barrier.status} ${barrier.text}`);
    await waitFor(() => countOnB("SELECT COUNT(*) AS n FROM prompts WHERE title = 'fx7 barrier'") === 1,
      { label: "the origin's tick delivered a prompt to the peer after the park" });

    // ---- the parked transition enqueued ZERO transcript entities on the origin.
    assert.deepEqual(originOutboxRows(dataA, 'transcript_file'), [], 'no transcript_file outbox row');
    assert.deepEqual(originOutboxRows(dataA, 'transcript_manifest'), [], 'no transcript_manifest outbox row');

    // ---- Nothing arrived on the peer: no file, no `.part`, no identity/replica row.
    assert.equal(fs.existsSync(claudeTarget), false, 'no transcript file was written on the peer');
    const inbox = path.join(dataB, 'sync-inbox');
    assert.deepEqual(fs.existsSync(inbox) ? fs.readdirSync(inbox) : [], [], 'no sync-inbox partial file was left behind');
    assert.equal(countOnB('SELECT COUNT(*) AS n FROM sync_transcript_replicas'), 0, 'no replica row on the peer');
    assert.equal(countOnB("SELECT COUNT(*) AS n FROM agent_sessions WHERE agent_session_id = 'fx7claude0001'"), 0,
      'no agent_sessions identity row was invented on the peer');
    // The local transcript on the origin is never deleted by code.
    assert.equal(fs.existsSync(claudeJsonl), true, 'the origin transcript is never unlinked');

    // ---- an OLDER peer that still pushes a legacy transcript_file / transcript_manifest entry
    // to THIS box is ACKNOWLEDGED (so its outbox drains) and writes nothing.
    const legacy = await api(peer, 'POST', '/api/sync/apply', {
      sourceInstanceId: NODE_A,
      entries: [
        {
          seq: 1, entityType: 'transcript_file', entityId: CLAUDE_AGENT, op: 'upsert',
          payload: { agentSessionId: CLAUDE_AGENT, ctmSessionId: CLAUDE_SESSION, provider: 'claude', originCwd: claudeCwd, jsonlPath: claudeJsonl, bytes: Buffer.byteLength(claudeBody), sha256: claudeSha },
          originInstanceId: NODE_A, currentOwnerInstanceId: NODE_A,
        },
        {
          seq: 2, entityType: 'transcript_manifest', entityId: CLAUDE_AGENT, op: 'upsert',
          payload: { agentSessionId: CLAUDE_AGENT, ctmSessionId: CLAUDE_SESSION, provider: 'claude', originCwd: claudeCwd, bytes: Buffer.byteLength(claudeBody), sha256: claudeSha, chunkBytes: 1024, chunks: [{ offset: 0, length: 1024, sha256: claudeSha }] },
          originInstanceId: NODE_A, currentOwnerInstanceId: NODE_A,
        },
      ],
    });
    assert.equal(legacy.status, 200, `legacy apply failed: ${legacy.status} ${legacy.text}`);
    assert.equal(legacy.body.ok, true, "an older peer's batch is ACKNOWLEDGED, never refused");
    assert.equal(legacy.body.applied, 2, "both entries are acknowledged so the older peer's outbox drains");
    for (const row of legacy.body.results) {
      assert.equal(row.applied, true, `${row.entityType} is acknowledged`);
      assert.equal(row.materialized, false, `${row.entityType} writes nothing`);
      assert.equal(row.retired, 'transcript_copy_removed', 'the retired answer names the removal');
    }
    assert.equal(fs.existsSync(claudeTarget), false, 'still no transcript file');
    assert.equal(fs.existsSync(path.join(dataB, 'sync-inbox', `${CLAUDE_AGENT}.part`)), false, 'no `.part` file');
    assert.equal(countOnB('SELECT COUNT(*) AS n FROM sync_transcript_replicas'), 0, 'still no replica row');
  } finally {
    await origin.stop();
    await peer.stop();
  }
});


test('a peer cannot take ownership of a session the receiver runs — no second mechanism', async () => {
  // resuming on B enqueues a ctm_session upsert owned by B. The fence that keeps that
  // upsert from STRIPPING a local owner is db.js `_applySyncCtmSessionOnHandle`'s
  // `existingOwnedLocally && !incomingOwnedLocally` guard. The fence adds no mechanism of its own — this
  // case is here only to pin the behaviour the shipped transcript depends on, in the two-instance
  // setting, with a REAL peer id on the wire.
  const dataE = path.join(tmpRoot, 'fx3-e');
  fs.mkdirSync(dataE, { recursive: true });
  const holder = await startServer({
    dataDir: dataE,
    env: {
      CTM_INSTANCE_ID: NODE_B,
      CTM_SYNC_PEER_TOKENS: PEER_TOKENS,
      CTM_SYNC_PEERS: `${NODE_A}=${BLACK_HOLE}`,
      // Same reason as every other host in this file: GET /api/instance/sync-status is a built-context
      // cache, so with the 20 s default the boot-time snapshot (taken before these applies) would be
      // served for the whole test.
      CTM_HOSTED_CONTEXT_TTL_MS: '1000',
    },
    readyTimeoutMs: HANG_MS,
  });
  try {
    const sessionId = 'fx3-owned-here';
    // 1) The peer's snapshot says THIS instance owns the session — the state B is in once it has
    // resumed the shipped session. (A host never syncs to itself: sourceInstanceId is always the
    // PEER, even when the row it names is local.)
    const local = await api(holder, 'POST', '/api/sync/apply', {
      sourceInstanceId: NODE_A,
      entries: [{
        seq: 1,
        entityType: 'ctm_session',
        entityId: sessionId,
        op: 'upsert',
        contentGeneration: 1,
        payload: { sessionId, task: { label: 'Runs here', status: 'running', cwd: '/tmp' } },
        originInstanceId: NODE_B,
        currentOwnerInstanceId: NODE_B,
      }],
    });
    assert.equal(local.status, 200, `${local.status} ${local.text}`);
    assert.equal(local.body.results[0].materialized, true);

    // 2) The peer's snapshot of the SAME session still names the PEER as owner. It must be refused.
    const fromPeer = await api(holder, 'POST', '/api/sync/apply', {
      sourceInstanceId: NODE_A,
      entries: [{
        seq: 2,
        entityType: 'ctm_session',
        entityId: sessionId,
        op: 'upsert',
        contentGeneration: 1,
        payload: { sessionId, task: { label: 'Owned by node A', status: 'running', cwd: '/tmp' } },
        originInstanceId: NODE_A,
        currentOwnerInstanceId: NODE_A,
      }],
    });
    assert.equal(fromPeer.status, 200, `${fromPeer.status} ${fromPeer.text}`);
    assert.equal(fromPeer.body.ok, true, 'a refused ownership upsert is not a failed batch');
    assert.equal(fromPeer.body.results[0].skippedLocallyOwnedUpsert, true,
      `the peer must not strip local ownership: ${fromPeer.text}`);

    const read = new Database(path.join(dataE, 'core.db'), { readonly: true, fileMustExist: true });
    try {
      const row = read.prepare('SELECT * FROM startup_tasks WHERE ctm_session_id = ?').get(sessionId);
      assert.ok(row);
      assert.equal(row.current_owner_instance_id, NODE_B, 'ownership never leaves the instance that runs the session');
      assert.equal(row.status, 'running', 'and the local row is not flipped to a remote-mirror park');
      assert.equal(row.label, 'Runs here');
      const conflict = read.prepare(
        "SELECT * FROM sync_peer_conflicts WHERE reason = 'ownership_conflict' AND status = 'open'"
      ).get();
      assert.ok(conflict, 'the refusal is on the operator record (sync_peer_conflicts)');
      assert.equal(conflict.source_instance_id, NODE_A);
    } finally {
      read.close();
    }

    // ...and the same refusal is visible on the status surface the operator reads. Polled, because
    // that surface is a TTL'd context cache rather than a live query.
    const status = await waitFor(async () => {
      const res = await api(holder, 'GET', '/api/instance/sync-status');
      assert.equal(res.status, 200, `${res.status} ${res.text}`);
      return Number(res.body.outbox?.conflictCount || 0) >= 1 ? res.body : null;
    }, { label: 'sync-status to report the open conflict' });
    assert.ok(Number(status.outbox?.conflictCount || 0) >= 1,
      `sync-status reports the open conflict: ${JSON.stringify(status.outbox)}`);
  } finally {
    await holder.stop();
  }
});
