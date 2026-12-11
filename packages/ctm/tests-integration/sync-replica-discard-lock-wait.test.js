'use strict';

// The base-resident (firehose) handle the db-owner worker writes the stale
// session-replica discard through must WAIT for the cooperative write lock, exactly like
// the worker's own connection does.
//
// The sync-push flake ("snapshot should be accepted") was reproduced deterministically
// by another process holding `<dataDir>/task-manager.db.write-lock` in a 700-1200ms window:
//
//   /api/sync/apply (snapshot) -> applySyncSnapshot (CORE owner-worker, tagged `domain: 'core'`
//   in packages/shared/storage/contract.js) -> _discardStaleSessionReplicaOnHandle
//   (packages/ctm/db.js) -> dbFor('conversation_projection_outbox_v2')
//   -> getDomainDb('firehose') -> _baseResidentDb() -> _openDomainHandle('base', <base path>).
//
// `_openDomainHandle` installed the cooperative lock with NO timeoutMs, i.e. the module
// default (packages/shared/sqlite-write-lock.js DEFAULT_TIMEOUT_MS = 0) — FAIL FAST. The worker's own
// connection (`_openDbConnection`) passes `timeoutMs: CTM_SQLITE_WRITE_LOCK_TIMEOUT_MS`
// (5000 in the worker, via lib/db-owner-worker-client.js DEFAULT_WORKER_WRITE_LOCK_TIMEOUT_MS)
// and `pollMs: CTM_DB_OWNER_WORKER_WRITE_LOCK_POLL_MS` (3). So a hold by any other process —
// including the receiver's own main thread during the v18 domain-split boot migration — made
// the base handle report SQLITE_WRITE_LOCK_BUSY for a lock that was about to be free, the
// discard recorded "N failed delete(s)", and the route answered 400 instead of 200.
//
// This file pins the WAIT. The child below is a REAL foreign process holding the kernel lock
// for a FIXED 1200ms (that fixed hold IS the condition under test — it is not a sleep in the
// assertion path): it reports `HELD` over stdout first, so the posting order is causal.
// Before the fix the POST lands inside the hold and is refused (400, "replica cleanup will
// retry"); after it the base handle waits the hold out and the snapshot applies (200).

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const { startServer } = require('../tests/helpers/server-fixture');
const { hangGuardMsFor } = require('../../../tools/wait-for');
const { testFetch } = require('../../../tools/test-http');
const { extractReplicaDeleteDiagnostics } = require('../tests/helpers/replica-delete-diagnostic');

const WRITE_LOCK_MODULE_PATH = path.resolve(__dirname, '../../shared/sqlite-write-lock.js');
const DATABASE_MODULE_PATH = require.resolve('better-sqlite3');

const PEER_ID = 'peer-laptop';
const PEER_TOKEN = 'lock-wait-test-token';
const RECEIVER_INSTANCE_ID = 'ctm-box-a';
// The fixed foreign-process hold. Discrimination: a short hold still
// answered 200; a long hold exhausted the worker's fail-fast retry budget and was refused.
const HOLD_MS = 1200;
const SESSION_ID = 'sess-lock-wait-1';

let server = null;
let dataDir = '';
let basePath = '';
let helperDb = null;

// A real child process that takes the KERNEL lock (BEGIN EXCLUSIVE on `<lockPath>.mutex`)
// and holds it for HOLD_MS. Same recipe as tests-integration/sqlite-write-lock.test.js's
// startChildHolder, with the fixed hold length and a RELEASED receipt.
function startLockHolder(lockPath, holdMs) {
  const script = `
    const { createSqliteWriteLock } = require(${JSON.stringify(WRITE_LOCK_MODULE_PATH)});
    const Database = require(${JSON.stringify(DATABASE_MODULE_PATH)});
    const lock = createSqliteWriteLock(${JSON.stringify(lockPath)}, {
      Database,
      label: 'lock-wait-test-holder',
      role: 'lock-wait-test',
      purpose: 'sync-replica-discard-lock-wait',
      // The receiver's own db worker may still hold this lock for a moment after the warm-up
      // apply (observed: the writer can still report SQLITE_WRITE_LOCK_BUSY under load).
      // The default timeoutMs is 0, so the holder failed instead of waiting. Wait for that hold
      // to end; HELD is still reported before the POST, so the causal order is unchanged.
      timeoutMs: 10000, // inside the 15 s HELD timer below
    });
    lock(() => {
      process.stdout.write('HELD\\n');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${Number(holdMs)});
    }, 'lock-wait-test-holder');
    process.stdout.write('RELEASED\\n');
  `;
  const child = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  let heldResolve;
  let heldReject;
  const held = new Promise((resolve, reject) => { heldResolve = resolve; heldReject = reject; });
  const timer = setTimeout(() => {
    heldReject(new Error(`lock holder never reported HELD: ${output}`));
  }, 15000);
  child.stdout.on('data', (chunk) => {
    output += String(chunk);
    if (output.includes('HELD')) {
      clearTimeout(timer);
      heldResolve();
    }
  });
  child.stderr.on('data', (chunk) => { output += String(chunk); });
  child.once('error', (error) => { clearTimeout(timer); heldReject(error); });
  child.once('exit', (code) => {
    clearTimeout(timer);
    heldReject(new Error(`lock holder exited before HELD (code ${code}): ${output}`));
  });
  return {
    child,
    held,
    getOutput: () => output,
    stop: () => {
      // SIGKILL, not SIGTERM: the child is parked inside Atomics.wait and will not run a
      // signal handler until its fixed hold elapses. Kill it so a failed test cannot leave
      // a 1200ms holder behind; the kernel lock is released by the OS on exit either way.
      try { child.kill('SIGKILL'); } catch { /* expected: the child may already have exited on its own after RELEASED — the kill is a no-op then, and that is the intent */ }
    },
  };
}

async function postSync(pathname, body) {
  const res = await testFetch(`${server.url}${pathname}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${PEER_TOKEN}`,
      'X-CTM-Sync-Peer': PEER_ID,
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* non-JSON error body */ }
  return { status: res.status, body: json, text };
}

function snapshotBody(contentGeneration, resetHwmTo) {
  return {
    sourceInstanceId: PEER_ID,
    snapshot: true,
    resetHwmTo,
    entries: [{
      entityType: 'ctm_session',
      entityId: SESSION_ID,
      op: 'upsert',
      contentGeneration,
      payload: { sessionId: SESSION_ID, task: { label: 'lock-wait-session', status: 'exited' } },
    }],
  };
}

// The discard witness: one base-resident (firehose) row that the stale-replica discard
// deletes and the snapshot itself never re-creates. `conversation_turn_index_v2` is one of
// _discardStaleSessionReplicaOnHandle's targets (db.js) and carries no foreign key, so the
// seed cannot be tripped by a parent row that only a live conversation write would create.
// (`conversation_projection_outbox_v2` is the flake's first failing target and lives in the
// same file; this one keeps the witness independent of the text-items FK.)
const WITNESS_TABLE = 'conversation_turn_index_v2';

function seedStaleReplicaRow() {
  helperDb.prepare(`
    INSERT INTO ${WITNESS_TABLE}
      (session_id, turn_id, kind, first_position_key, last_position_key)
    VALUES (?, 'turn-lock-wait-1', 'human', 'lockwait:1', 'lockwait:1')
  `).run(SESSION_ID);
}

function countReplicaRows() {
  return helperDb.prepare(
    `SELECT COUNT(*) AS n FROM ${WITNESS_TABLE} WHERE session_id = ?`,
  ).get(SESSION_ID).n;
}

before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-sync-replica-lock-wait-'));
  server = await startServer({
    dataDir,
    readyTimeoutMs: hangGuardMsFor(),
    env: {
      CTM_INSTANCE_ID: RECEIVER_INSTANCE_ID,
      CTM_SYNC_PEER_TOKENS: `${PEER_ID}=${PEER_TOKEN}`,
    },
  });
  basePath = path.join(dataDir, 'task-manager.db');
  // A plain reader/writer on the receiver's BASE file, used only to seed and to count the
  // discard witness row. No write lock installed: the seeding happens while no holder is
  // live, and the count is a read. The server's own cooperative lock is what the child
  // process below contends with.
  helperDb = new (require('better-sqlite3'))(basePath, { timeout: 5000 });
});

after(async () => {
  if (helperDb) {
    try { helperDb.close(); } catch { /* expected: the receiver's teardown may have already removed the file; the connection is going away with this process either way */ }
    helperDb = null;
  }
  if (server) await server.stop();
  server = null;
  if (dataDir) fs.rmSync(dataDir, { recursive: true, force: true });
  dataDir = '';
  basePath = '';
});

test('a 1200ms foreign hold on <dataDir>/task-manager.db.write-lock does not refuse the replica-discard snapshot', async () => {
  // Warm-up: the first sync apply arms the db-owner worker. Doing it OUTSIDE the hold keeps
  // the hold window about the lock wait, not about worker startup. Generation 1 == the
  // fresh-receiver default, so this seeds the replica WITHOUT running the discard.
  const warmup = await postSync('/api/sync/apply', snapshotBody(1, 10));
  assert.equal(warmup.status, 200, `warm-up snapshot must be accepted: ${warmup.text}`);

  const seeded = countReplicaRows();
  assert.equal(seeded, 0, 'the seeded stale-replica row must not already exist');
  seedStaleReplicaRow();
  assert.equal(countReplicaRows(), 1);

  // The stale-generation state: generation 5 > the replica's generation 1, so
  // applySyncSnapshot calls _discardStaleSessionReplicaOnHandle for this session.
  const holder = startLockHolder(`${basePath}.write-lock`, HOLD_MS);
  let snapshot = null;
  try {
    await holder.held; // causal ordering: the lock is held BEFORE the POST
    snapshot = await postSync('/api/sync/apply', snapshotBody(5, 50));
  } finally {
    holder.stop();
  }

  let diagnostics = '';
  if (snapshot.status !== 200) {
    diagnostics = `; holder output: ${JSON.stringify(holder.getOutput())}`;
    try {
      const healthResponse = await testFetch(`${server.url}/api/health`);
      const health = await healthResponse.json();
      diagnostics += `; receiver errors: ${JSON.stringify(health.errors)}`;
    } catch (error) {
      diagnostics += `; receiver error diagnostics unavailable: ${error.message}`;
    }
    diagnostics += `; replica delete witness: ${JSON.stringify(extractReplicaDeleteDiagnostics(server.getLog()))}`;
  }
  assert.equal(
    snapshot.status, 200,
    `snapshot must be accepted while a foreign process holds the write lock: ${snapshot.text}${diagnostics}`,
  );
  assert.equal(snapshot.body.ok, true);
  assert.equal(snapshot.body.applied, 1);

  // The replica was DISCARDED, not merely left alone: the seeded base-resident row for this
  // session is gone (and the snapshot's own payload does not re-create an outbox row).
  assert.equal(countReplicaRows(), 0, 'the stale session replica must have been discarded');
});
