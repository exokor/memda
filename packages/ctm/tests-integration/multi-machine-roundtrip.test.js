'use strict';

// The round-trip meta-test.
//
// Two REAL CTM instances (tests/helpers/server-fixture `startServer`) converge over the peer HTTP
// surface driven by the REAL worker tick (lib/hosted-sync-worker.js `startHostedSyncWorker`).
// Nothing here calls an internal apply function directly: every byte that moves, moves because the
// tick moved it.
//
// (migration 104) retired the v1 Memda brain outbox transport, so this file no longer stands
// up a Memda stub per host: CTM-driven brain replication is now the v2 version-vector round
// (lib/memory-sync.js `runBrainMemberRound`), which rides the machine-registry sweep and dials a
// member's CTM front route (`/api/sync/brain/v2/*`) rather than a bare `packages/agent/http/sync-api.js`,
// so it is exercised by tests/hosted-sync-worker.test.js and
// tests-integration/memory-join.test.js — not here.
//
// Topology
//   laptop (A)  CTM. CTM_SYNC_PEERS names box B (JSON form), so A's tick runs both CTM legs:
//                 CTM pull  B -> A        CTM push  A -> B
//   box B  (B)  CTM. Its worker names the black hole (127.0.0.1:9) so nothing ever dials back:
//               every row that reaches B got there by A's OWN push, and every row that reaches A
//               got there by A's OWN pull. (B still needs a peer configured —
//               `_syncFeatureEnabled` gates the producers on exactly that predicate, db.js.)
//
// Instance identity: never `CTM_INSTANCE_ID` (each dataDir mints its own identity file); the two
// hosts are named with `CTM_INSTANCE_TAG`, which `_defaultHostedInstanceId` (db.js) feeds into the
// minted id and which `_authHeaders` (lib/hosted-sync-worker.js) uses as the `X-CTM-Sync-Peer`
// peer id — so the id the receiver authorises the batch against and the id the sender signs with
// are the same string, and `apiSyncApply`'s peer-mismatch 403 is not tripped.

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const Database = require('better-sqlite3');

const { hangGuardMsFor, waitFor } = require('../../../tools/wait-for');
const { startServer } = require('../tests/helpers/server-fixture');
const { createPopulationNetwork } = require('../tests/helpers/population-network-world');
const { claudeProjectDirForCwd } = require('../lib/resume-cwd');
const { deriveTranscriptState } = require('../lib/resume-blocked-wire');
const { transcriptSyncFacts } = require('../lib/resume-origin-facts');
const syncTranscriptFile = require('../lib/sync-transcript-file');
const { claudeJsonlOfBytes } = require('../tests/helpers/transcript-fixture');

const LAPTOP = 'ctm-laptop';
const BOX_B = 'ctm-box-b';
const PEER_TOKENS = `${LAPTOP}=lap-token,${BOX_B}=box-b-token`;
// A port nothing listens on: box B's worker can never dial the laptop.
const BLACK_HOLE = 'http://127.0.0.1:9';
// Both hosts opt out of the two chatty kinds this file does not exercise.
const KIND_OPTOUT = {
  CTM_SYNC_SETTINGS_ENABLED: '0',
  CTM_SYNC_SESSIONS_ENABLED: '0',
};
// The burst / paging regime the crash case times its kill against: one 100-row batch per tick, so
// the receiver's inbound cursor is observable at every multiple of 100 and a mid-stream kill is
// deterministic instead of a race against a single 200-row POST.
const BATCH_LIMIT = 100;
const MAX_BATCHES = 1;
const CTM_BURST = 600;

let tmpRoot = '';
let homeA = '';
let homeB = '';
let dirA = '';
let dirB = '';
let bPort = 0;
let ctmA = null;
let ctmB = null;

describe('legacy two-machine roundtrip', () => {

function laptopEnv() {
  return {
    // Explicitly BLANK, never authored (see the header): the identity comes from dirA's own
    // identity file, minted from CTM_INSTANCE_TAG below.
    CTM_INSTANCE_ID: '',
    CTM_INSTANCE_TAG: LAPTOP,
    CTM_SYNC_PEER_TOKENS: PEER_TOKENS,
    CTM_SYNC_PEERS: JSON.stringify([{ instanceId: BOX_B, url: `http://127.0.0.1:${bPort}` }]),
    CTM_SYNC_POLL_INTERVAL_MS: '1000',
    // Bound the failure backoff: the crash case takes the peer down for a few seconds and the
    // tick has to resume promptly instead of waiting out the 60 s ceiling.
    CTM_SYNC_FAILURE_BACKOFF_MS: '1000',
    CTM_SYNC_FAILURE_BACKOFF_MAX_MS: '3000',
    // GET /api/instance/sync-status is served from a built-context cache (20 s by default); every
    // wait in this file reads live worker state.
    CTM_HOSTED_CONTEXT_TTL_MS: '1000',
    CTM_SYNC_BATCH_LIMIT: String(BATCH_LIMIT),
    CTM_SYNC_MAX_BATCHES: String(MAX_BATCHES),
    HOME: homeA,
    ...KIND_OPTOUT,
  };
}

function boxBEnv() {
  return {
    CTM_INSTANCE_ID: '',
    CTM_INSTANCE_TAG: BOX_B,
    CTM_SYNC_PEER_TOKENS: PEER_TOKENS,
    CTM_SYNC_PEERS: `${LAPTOP}=${BLACK_HOLE}`,
    CTM_SYNC_POLL_INTERVAL_MS: '60000',
    CTM_HOSTED_CONTEXT_TTL_MS: '1000',
    HOME: homeB,
    ...KIND_OPTOUT,
  };
}

before(async () => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-multi-machine-roundtrip-'));
  homeA = path.join(tmpRoot, 'home-a');
  homeB = path.join(tmpRoot, 'home-b');
  dirA = path.join(tmpRoot, 'ctm-a');
  dirB = path.join(tmpRoot, 'ctm-b');
  for (const dir of [homeA, homeB, dirA, dirB]) fs.mkdirSync(dir, { recursive: true });

  // B is started on a port the FIXTURE picks, never on a number this file picked first and
  // handed in. `pickPortNumber()` returns a probe-released OS ephemeral port whenever the
  // file's leased-port list is exhausted, and a concurrent test file can bind that number in
  // the gap (H-8 TOCTOU). A caller-pinned port is started exactly once and its readiness
  // probe accepts whichever process answers it, so the gap surfaced as a foreign
  // `READINESS_IDENTITY_MISMATCH` in this file's legacy two-machine `before()`: no A was ever
  // booted and steps 2/3/4 were cancelled. Letting the
  // fixture pick keeps the same lease-first order, gives the pinned-port contract up, and
  // brings back the identity-based readiness (and its single bind-race retry) that only the
  // auto-picked path has.
  ctmB = await startServer({ dataDir: dirB, env: boxBEnv(), readyTimeoutMs: hangGuardMsFor() });
  bPort = ctmB.port;
  ctmA = await startServer({ dataDir: dirA, env: laptopEnv(), readyTimeoutMs: hangGuardMsFor() });
});

after(async () => {
  for (const srv of [ctmA, ctmB]) {
    if (srv) await srv.stop();
  }
  ctmA = null;
  ctmB = null;
  if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------------------------
// Local helpers (copied from tests-integration/sync-two-instance.test.js — import across test
// files is not allowed).
// ---------------------------------------------------------------------------------------------

// One fresh connection per request (agent: false, so `Connection: close`). The global fetch pools
// keep-alive sockets, and CTM's server closes an idle one on its own keepAliveTimeout (Node's 5 s
// default). Under load the client can reuse a socket at the moment the server closes it, so the
// POST gets ECONNRESET with the server alive and silent (observed after a large write gap).
// With no pooled socket, no idle
// timer on either side can race the request.
function api(server, method, pathname, body) {
  const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
  return new Promise((resolve, reject) => {
    const req = http.request(`${server.url}${pathname}`, {
      method,
      agent: false,
      headers: payload ? { 'Content-Type': 'application/json', 'Content-Length': payload.length } : {},
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* expected: non-JSON error body -- callers assert on status and text */ }
        resolve({ status: res.statusCode, body: json, text });
      });
    });
    req.on('error', (error) => {
      // REPORT: name the socket error, the server process's exit state, and the server's own last words.
      const exited = server.proc ? { exitCode: server.proc.exitCode, signalCode: server.proc.signalCode } : null;
      const log = typeof server.getLog === 'function' ? server.getLog().slice(-3000) : '';
      reject(new Error(`${method} ${pathname} on ${server.url}: ${error.code || '?'}: ${error.message}; `
        + `server process ${JSON.stringify(exited)}\nserver log tail:\n${log}`, { cause: error }));
    });
    req.end(payload || undefined);
  });
}

async function syncStatus(server) {
  const res = await api(server, 'GET', '/api/instance/sync-status');
  assert.equal(res.status, 200, `GET /api/instance/sync-status failed: ${res.status} ${res.text}`);
  return res.body;
}

function _openReadOnly(dataDir, name) {
  return new Database(path.join(dataDir, name), { readonly: true, fileMustExist: true, timeout: 5000 });
}

function countCore(dataDir, sql, params = []) {
  const db = _openReadOnly(dataDir, 'core.db');
  try {
    const row = db.prepare(sql).get(...params) || {};
    return Number(Object.values(row)[0] || 0) || 0;
  } finally {
    db.close();
  }
}

function rowsCore(dataDir, sql, params = []) {
  const db = _openReadOnly(dataDir, 'core.db');
  try {
    return db.prepare(sql).all(...params);
  } finally {
    db.close();
  }
}

// A poll predicate must never throw (waitFor propagates a rejection immediately): an unreadable
// database is "not yet", i.e. -1.
function safeCountCore(dataDir, sql, params = []) {
  try { return countCore(dataDir, sql, params); } catch { return -1; }
}

function outboxTailSeq(dataDir) {
  return countCore(dataDir, 'SELECT COALESCE(MAX(seq), 0) AS n FROM sync_outbox');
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
    `).run(ctmSessionId, provider, cwd, LAPTOP, LAPTOP);
    core.prepare(`
      INSERT INTO startup_tasks (ctm_session_id, label, cmd, args, cwd, status, origin_instance_id, current_owner_instance_id, ctm_instance_id)
      VALUES (?, ?, 'claude', '[]', ?, 'running', ?, ?, ?)
      ON CONFLICT(ctm_session_id) DO UPDATE SET status = 'running', cwd = excluded.cwd
    `).run(ctmSessionId, `wp6 origin ${provider}`, cwd, LAPTOP, LAPTOP, LAPTOP);
    core.prepare(`
      INSERT INTO agent_sessions (agent_session_id, ctm_session_id, origin_instance_id, provider, provider_resume_id, jsonl_path, hostname, file_size)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(agent_session_id) DO UPDATE SET jsonl_path = excluded.jsonl_path, file_size = excluded.file_size
    `).run(agentSessionId, ctmSessionId, LAPTOP, provider, `wp6-resume-${agentSessionId}`, jsonlPath, 'laptop-host', bytes);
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

// B's own on-disk answer to "does this session's transcript still need to arrive?" — the same pure
// functions the resume-blocked card runs, fed the peer's real core.db and data dir. Read-only.
function syncFactsOnB(dataDir, ctmSessionId, thisInstanceId = BOX_B) {
  const core = _openReadOnly(dataDir, 'core.db');
  try {
    const sync = transcriptSyncFacts(ctmSessionId, {
      db: core,
      dbModule: { getDbPath: () => path.join(dataDir, 'task-manager.db') },
      instanceIdentity: { instanceId: thisInstanceId },
    });
    return { ...sync, transcriptState: deriveTranscriptState({ origin: 'other_instance', localHistory: '', ...sync }) };
  } finally {
    core.close();
  }
}

function _hasExited(proc) {
  return !proc || proc.exitCode !== null || proc.signalCode !== null;
}

// ---------------------------------------------------------------------------------------------
// Step 2 — topology
// ---------------------------------------------------------------------------------------------

test('step 2: both instances boot with the real worker and A reaches B on every CTM leg', async () => {
  const started = Date.now();
  const statusA = await syncStatus(ctmA);
  assert.equal(statusA.transport.started, true, 'A runs the hosted sync worker');
  assert.equal(statusA.transport.peerCount, 1, `A has exactly one peer: ${JSON.stringify(statusA.transport)}`);
  // Phase 4 is the completed-session/transcript kind; it is on because peers are configured.
  const phase4 = (statusA.phases || []).find((p) => p.phase === 4);
  assert.equal(phase4?.status, 'enabled', `the completed-session phase is enabled: ${JSON.stringify(statusA.phases)}`);

  const statusB = await syncStatus(ctmB);
  assert.equal(statusB.transport.started, true, 'B runs a worker too (with an unreachable peer)');

  // The peer identity A signs with and files its per-peer state under is the id B's own dataDir
  // mints from CTM_INSTANCE_TAG — the same string `apiSyncApply` authorises the batch against.
  await waitFor(async () => {
    const s = await syncStatus(ctmA);
    return (s.transport.pull || []).some((r) => r.ok === true) ? true : false;
  }, { label: "A completes a CTM pull round against B" });
  const pull = ((await syncStatus(ctmA)).transport.pull || []).find((r) => r.peer === BOX_B);
  assert.ok(pull, `A's pull round names B by its minted instance id: ${JSON.stringify((await syncStatus(ctmA)).transport.pull)}`);
  assert.equal(pull.ok, true, `A's pull leg is healthy: ${JSON.stringify(pull)}`);
  console.log(`[wp6] step 2 topology ready in ${Date.now() - started} ms`);
});

// ---------------------------------------------------------------------------------------------
// Step 3
// the transcript copy is RETIRED. The parked transition through the REAL tick ships nothing.
// ---------------------------------------------------------------------------------------------

const CLAUDE_AGENT = 'wp6claude0001';
const CLAUDE_SESSION = 'wp6-ctm-claude';

test('parking a session on a peered box ships ZERO transcript entities — B never receives a transcript file', async () => {
  const started = Date.now();
  const claudeCwd = path.join(homeA, 'proj');
  fs.mkdirSync(claudeCwd, { recursive: true });
  const claudeProjectDir = claudeProjectDirForCwd(claudeCwd, { homeDir: homeA });
  fs.mkdirSync(claudeProjectDir, { recursive: true });
  const claudeJsonl = path.join(claudeProjectDir, `${CLAUDE_AGENT}.jsonl`);
  const claudeBody = claudeJsonlOfBytes(CLAUDE_AGENT);
  fs.writeFileSync(claudeJsonl, claudeBody);

  seedOriginSession({
    dataDir: dirA, ctmSessionId: CLAUDE_SESSION, agentSessionId: CLAUDE_AGENT,
    provider: 'claude', cwd: claudeCwd, jsonlPath: claudeJsonl, bytes: Buffer.byteLength(claudeBody),
  });

  // Before anything happens, B can only say "the conversation is over there".
  assert.deepEqual(
    syncFactsOnB(dirB, CLAUDE_SESSION),
    { replicaRowForThisInstance: false, fileExists: false, inboxPartExists: false, transcriptState: 'on_other_machine' },
    'B knows only that the session lives elsewhere',
  );

  // The STOPPED transition is the REAL one: POST /api/sessions/:id/park -> db.js
  // markStartupTaskParked.
  // That transition no longer enqueues a transcript file — the copy between machines is removed.
  const parked = await api(ctmA, 'POST', `/api/sessions/${CLAUDE_SESSION}/park`, { reason: 'wp7' });
  assert.equal(parked.status, 200, `park failed: ${parked.status} ${parked.text}`);
  assert.equal(parked.body.ok, true);

  // A barrier that proves A's tick really ran AFTER the park: create a prompt and wait for it on B.
  // Only then is "zero transcript entities" a statement about a live tick, not an idle one.
  const barrier = await api(ctmA, 'POST', '/api/prompts', { title: 'wp7 barrier', content: 'wp7 barrier' });
  assert.ok(barrier.status === 200 || barrier.status === 201, `barrier prompt failed: ${barrier.status} ${barrier.text}`);
  await waitFor(() => safeCountCore(dirB, "SELECT COUNT(*) AS n FROM prompts WHERE title = 'wp7 barrier'") === 1,
    { label: "A's tick delivered a prompt to B after the park" });

  // Neither STOPPED transition enqueued a transcript entity on A.
  assert.equal(
    safeCountCore(dirA, "SELECT COUNT(*) AS n FROM sync_outbox WHERE entity_type IN ('transcript_file','transcript_manifest')"),
    0,
    'parking enqueued ZERO transcript entities',
  );
  // And the peer recorded no replica row.
  assert.equal(safeCountCore(dirB, 'SELECT COUNT(*) AS n FROM sync_transcript_replicas'), 0,
    'no sync_transcript_replicas row was recorded on B');

  // No transcript file was written on B, and no partial transfer was left behind.
  const claudeTarget = syncTranscriptFile.transcriptTargetPath(
    { provider: 'claude', agentSessionId: CLAUDE_AGENT, originCwd: claudeCwd },
    { homeDir: homeB },
  );
  assert.equal(fs.existsSync(claudeTarget), false, 'no transcript file was shipped to B');
  const inbox = path.join(dirB, 'sync-inbox');
  const parts = fs.existsSync(inbox) ? fs.readdirSync(inbox).filter((name) => name.endsWith('.part')) : [];
  assert.deepEqual(parts, [], 'no sync-inbox .part file was left behind');
  // The local transcript on A is never deleted by code.
  assert.equal(fs.existsSync(claudeJsonl), true, 'the origin transcript on A is never unlinked');

  // B still reports the session as living elsewhere — the retired copy never materializes.
  assert.deepEqual(
    syncFactsOnB(dirB, CLAUDE_SESSION),
    { replicaRowForThisInstance: false, fileExists: false, inboxPartExists: false, transcriptState: 'on_other_machine' },
    'the retired copy never materializes on B',
  );
  console.log(`[wp7] parked-transition retirement verified in ${Date.now() - started} ms`);
});

// ---------------------------------------------------------------------------------------------
// Step 4 — crash mid-batch, restart on the same port/dataDir, exactly once
// ---------------------------------------------------------------------------------------------

test('step 4: SIGKILL B mid-burst, restart it, and every row is still exactly once', async () => {
  const started = Date.now();
  // Counted over the BURST rows only: the step above deliberately left one barrier prompt on the
  // peer (that is how it proves the origin's worker really ticked after the park), so "the peer starts
  // empty" is a statement about this test's own rows, not about the whole table.
  assert.equal(safeCountCore(dirB, "SELECT COUNT(*) AS n FROM prompts WHERE title LIKE 'wp6 burst %'"), 0,
    'the burst starts from an empty peer');

  // The receiver is watched WHILE the burst is still being created: until the last POST, B cannot
  // hold all CTM_BURST rows, so a partial prefix is observable at any host load. (Waiting only after
  // the loop let a slow, loaded loop be outpaced by delivery: B already had every row, and the
  // partial-prefix wait below never came true.)
  const creating = (async () => {
    for (let i = 0; i < CTM_BURST; i += 1) {
      const created = await api(ctmA, 'POST', '/api/prompts', { title: `wp6 burst ${i}`, content: `wp6 burst payload ${i}` });
      assert.ok(created.status === 200 || created.status === 201, `prompt ${i} failed: ${created.status} ${created.text}`);
    }
  })();
  creating.catch(() => {}); /* expected: the rejection is rethrown by `await creating` below */

  // Wait until the receiver has a strict, partial prefix of the burst, then kill it mid-stream.
  await waitFor(() => {
    const n = safeCountCore(dirB, "SELECT COUNT(*) AS n FROM prompts WHERE title LIKE 'wp6 burst %'");
    return n > 0 && n < CTM_BURST ? n : false;
  }, { label: 'B received a partial prefix of the burst' });

  const bProc = ctmB.proc;
  assert.equal(_hasExited(bProc), false, 'B is still running when the kill lands');
  try {
    process.kill(-bProc.pid, 'SIGKILL');
  } catch {
    bProc.kill('SIGKILL');
  }
  await waitFor(() => _hasExited(bProc), { label: "B's CTM child is dead" });
  await creating;
  const delivered = outboxTailSeq(dirA);

  // Same port, same dataDir: a real restart on the same identity.
  ctmB = await startServer({ dataDir: dirB, port: bPort, env: boxBEnv(), readyTimeoutMs: hangGuardMsFor() });

  await waitFor(() => {
    const n = safeCountCore(dirB, "SELECT COUNT(*) AS n FROM prompts WHERE title LIKE 'wp6 burst %'");
    return n === CTM_BURST ? n : false;
  }, { label: 'A re-delivered the whole burst to the restarted peer' });

  // Exactly once, counted by id.
  const distinct = countCore(dirB, "SELECT COUNT(DISTINCT id) AS n FROM prompts WHERE title LIKE 'wp6 burst %'");
  assert.equal(countCore(dirB, "SELECT COUNT(*) AS n FROM prompts WHERE title LIKE 'wp6 burst %'"), CTM_BURST,
    'every bursted prompt is present');
  assert.equal(distinct, CTM_BURST, 'and no prompt is duplicated (count by id)');

  // Nothing transcript-shaped ever arrived on B (the copy is retired), so the crash had no
  // transcript transfer to interrupt, and no replica row was recorded.
  assert.equal(safeCountCore(dirB, 'SELECT COUNT(*) AS n FROM sync_transcript_replicas'), 0,
    'no transcript replica row was recorded across the crash');

  // No conflict was manufactured by the interruption.
  assert.equal(countCore(dirB, 'SELECT COUNT(*) AS n FROM sync_peer_conflicts'), 0,
    `the receiver recorded no sync conflict: ${JSON.stringify(rowsCore(dirB, 'SELECT * FROM sync_peer_conflicts'))}`);

  // A's push cursor reached at least the batch tail.
  await waitFor(async () => {
    const s = await syncStatus(ctmA);
    const push = (s.transport.push || []).find((p) => p.peer === BOX_B);
    return push && push.lastDeliveredSeq >= delivered ? push : false;
  }, { label: "A's push cursor reached the batch tail" });
  const statusA = await syncStatus(ctmA);
  const push = (statusA.transport.push || []).find((p) => p.peer === BOX_B);
  assert.ok(push.lastDeliveredSeq >= delivered, `push cursor ${push.lastDeliveredSeq} >= tail ${delivered}`);
  console.log(`[wp6] step 4 crash+restart converged (${CTM_BURST} prompts) in ${Date.now() - started} ms`);
});
});

// ================================================================================================
// FOUR-PROCESS MULTI-HUB HISTORY QUALIFICATION
//
// Four REAL processes, each with its own tmpdir/dataDir/$HOME, its own cloned CTM database and its
// own HTTP origin. Nothing here is a scripted peer and nothing is a stub of the protocol:
//
//   two COORDINATORS (primary, standby)  +  two ordinary boxes (leaf-1, leaf-2)
//
// move REAL history through the ACTUAL runtime, the ACTUAL interest/history transports, the two REAL
// API handlers, the REAL receiver (decision + its private pin) and the REAL owner journal, across real
// sockets, into persistent databases — and the roots then write the native file for real.
//
// This is a THIN fixture, not a full CTM boot: full-server pairing and the browser surfaces are
// covered by their own suites. What it does prove is the protocol end to end at the byte boundary.
// ================================================================================================

const MH_POOL = 'pool-mh-qualification';
const MH_PRIMARY = 'ctm-mh-primary';
const MH_STANDBY = 'ctm-mh-standby';
const MH_LEAF_1 = 'ctm-mh-leaf-1';
const MH_LEAF_2 = 'ctm-mh-leaf-2';
// The static, test-only pool bearer this thin fixture's authentication gate accepts. The contract
// between the two helpers: the parent's raw probes send it, the children verify it.
const MH_BEARER = 'mh-pool-bearer-test-only';
const MH_STORAGE_BRAND = 'memda';
const MH_ASSIGNMENT = Object.freeze({
  poolId: MH_POOL, authorityId: 'owner-pinned-multi-hub', revision: 1, coordinatorIds: [MH_PRIMARY, MH_STANDBY],
});

describe('four-process multi-hub history qualification', () => {
  let netRoot = '';
  let world = null;
  let booted = [];
  let digest = '';

  function roleFor(instanceId) {
    const coordinator = instanceId === MH_PRIMARY || instanceId === MH_STANDBY;
    return { enabled: coordinator, historyMode: coordinator ? 'existing' : 'on-demand' };
  }

  /**
   * The verified fixture rows THIS box may name. A coordinator holds the full fixture set; an ordinary
   * box holds the two roots and itself (it knows its own identity locally and never enumerates the
   * fleet). Every row is explicitly `enabled` and its URL is the owning child's real origin.
   */
  function rowsFor(instanceId) {
    const all = [MH_PRIMARY, MH_STANDBY, MH_LEAF_1, MH_LEAF_2];
    const visible = instanceId === MH_PRIMARY || instanceId === MH_STANDBY
      ? all
      : [MH_PRIMARY, MH_STANDBY, instanceId];
    return visible.map((id) => ({ instanceId: id, enabled: true, url: world.originOf(id) }));
  }

  function ledgerDelta(before, after, domain) {
    const slice = after.ledger.slice(before.ledger.length);
    return domain ? slice.filter((entry) => entry.domain === domain) : slice;
  }

  /**
   * The box's ACTUAL domain-split classification health, as read from its own base database's
   * `ctm_domain_split_state` ledger (the fixture never opens a file itself). A non-null
   * `classification_error` means the box booted with a mis-classified schema and the domain is PARKED:
   * the qualification must fail on that, never pass over it.
   */
  function assertCoreNotParked(inspected, when) {
    assert.equal(inspected.splitState.present, true,
      `${inspected.instanceId}: the base split-state ledger is readable ${when}`);
    const core = inspected.splitState.rows.find((row) => row.domain === 'core');
    assert.ok(core, `${inspected.instanceId}: the split-state row for core exists ${when}`);
    assert.equal(core.classificationError, null,
      `${inspected.instanceId}: core must NOT be parked ${when}: ${JSON.stringify(core)}`);
  }

  function totalsOf(entries) {
    return entries.reduce((sum, entry) => sum + entry.bytes, 0);
  }

  /** Seed one distinct leaf-local row set and return its source JSONL digest. */
  async function seedOneLeaf(instanceId, spec) {
    const jsonlPath = path.join(netRoot, instanceId, 'origin', `${spec.agentSessionId}.jsonl`);
    const jsonl = [
      JSON.stringify({ type: 'user', message: { role: 'user', content: `${spec.sessionId} hello` } }),
      JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: `${spec.sessionId} reply` } }),
    ].join('\n') + '\n';
    const seeded = await world.call(instanceId, 'seedFixture', {
      sessionId: spec.sessionId,
      agentSessionId: spec.agentSessionId,
      folderName: spec.folderName,
      promptTitle: spec.promptTitle,
      cwd: path.join(world.homeOf(instanceId), 'origin-project'),
      jsonl,
      jsonlPath,
      mode: spec.mode || 'bootstrap',
    });
    assert.equal(seeded.ok, true, `seedFixture on ${instanceId} must succeed`);
    // The child's OWN truthful result travels with the spec (`journaled`, `bytes`, `startupStatus`, ...)
    // and the parent-derived path/digest sit on top. Rebuilding the object from `spec` alone is how
    // `late.journaled` silently read `undefined` and made the incremental assertion unfalsifiable.
    return { ...spec, ...seeded, jsonlPath, sha256: crypto.createHash('sha256').update(jsonl).digest('hex') };
  }

  /**
   * Renew this box's interest for real, and make the refresh SOUND rather than optimistic: the
   * runtime's round budget may decline a round that started less than one interval ago, but in exactly
   * that case the ACK the root already holds is, by construction, younger than one interval — so after
   * this call the box is either freshly acknowledged or still inside a live lease. Nothing here shrinks
   * a production timeout: the budget is the runtime's own.
   */
  async function ensureInterest(instanceId) {
    const { result } = await world.call(instanceId, 'tickInterest');
    if (result.ok === true) {
      assert.ok(result.results.every((entry) => entry.ok === true), `${instanceId} refresh: ${JSON.stringify(result.results)}`);
      return result;
    }
    assert.equal(result.declined, 'rate_limited', `${instanceId} interest round declined for an unexpected reason: ${JSON.stringify(result)}`);
    return result;
  }

  /** Tick a leaf until the OWNER's own seed is done AND its own origin is fully uploaded. */
  async function drainLeaf(instanceId) {
    for (let attempt = 0; attempt < 40; attempt += 1) {
      const { result } = await world.call(instanceId, 'tickHistory');
      assert.equal(result.ok, true, `${instanceId} history tick must run: ${JSON.stringify(result)}`);
      assert.equal(result.role, 'leaf', `${instanceId} is an ordinary box in this assignment`);
      assert.ok(result.own, `${instanceId} tick reports its own upload result`);
      assert.equal(result.own.ok, true, `${instanceId} own upload must be ok: ${JSON.stringify(result.own)}`);
      const snapshot = (await world.call(instanceId, 'inspect')).history;
      if (snapshot.seedDone === true && result.own.caughtUp === true) return result;
    }
    throw new Error(`${instanceId} did not reach seedDone + uploadCaughtUp within the bounded tick budget`);
  }

  /** Tick the primary until its own seed is done AND the standby's durable cursor equals its fanout. */
  async function drainPrimary() {
    let last = null;
    for (let attempt = 0; attempt < 30; attempt += 1) {
      const { result } = await world.call(MH_PRIMARY, 'tickHistory');
      assert.equal(result.ok, true, `primary history tick must run: ${JSON.stringify(result)}`);
      assert.equal(result.role, 'primary', 'the assignment primary is the fanout side');
      last = result;
      const primary = await world.call(MH_PRIMARY, 'inspect');
      const standby = await world.call(MH_STANDBY, 'inspect');
      const cursor = standby.replica.length ? standby.replica[0].lastSeq : 0;
      if (result.replicas.length
        && result.replicas.every((entry) => entry.ok === true)
        && primary.history.seedDone === true
        && cursor === primary.counts.fanout) {
        return result;
      }
    }
    throw new Error(`the primary did not converge on the standby within the bounded tick budget: ${JSON.stringify(last)}`);
  }

  /** One raw, real-socket request to a child's REAL handler (never a control route). */
  async function probeHistory(instanceId, { sender, bearer = MH_BEARER, scope = 'own-origin', assignmentDigest = '' }) {
    const response = await fetch(`${world.originOf(instanceId)}/api/population/history`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'X-CTM-Storage-Brand': MH_STORAGE_BRAND,
        authorization: `Bearer ${bearer}`,
        'X-CTM-Instance-Id': sender,
        'X-CTM-Population-Scope': scope,
        ...(assignmentDigest ? { 'X-CTM-Population-Assignment': assignmentDigest } : {}),
      },
      body: JSON.stringify({ v: 1, op: 'cursor', targetInstanceId: instanceId }),
    });
    const text = await response.text();
    let json = null;
    try { json = JSON.parse(text); } catch { json = null; }
    return { status: response.status, body: json, text };
  }

  before(async () => {
    // The children's clone lifecycle is the SHARED helper's (`recordClonedDbWitness` /
    // `reopenClonedDbFromWitness`), and that helper only ever accepts paths inside the runner's own
    // scratch root — so this fixture REQUIRES the brokered `CTM_TEST_TMP_ROOT` rather than inventing a
    // root of its own (or, worse, falling back to a real HOME).
    const tempRoot = process.env.CTM_TEST_TMP_ROOT;
    assert.ok(typeof tempRoot === 'string' && tempRoot !== '',
      'this qualification needs the brokered runner: CTM_TEST_TMP_ROOT must be set');
    fs.mkdirSync(tempRoot, { recursive: true });
    netRoot = fs.mkdtempSync(path.join(tempRoot, 'ctm-multi-hub-history-'));
    world = createPopulationNetwork({
      root: netRoot,
      instances: [
        { instanceId: MH_PRIMARY, role: 'coordinator' },
        { instanceId: MH_STANDBY, role: 'coordinator' },
        { instanceId: MH_LEAF_1, role: 'leaf' },
        { instanceId: MH_LEAF_2, role: 'leaf' },
      ],
    });
    booted = await world.start();
    for (const id of world.ids()) {
      const configured = await world.call(id, 'configureTopology', {
        poolId: MH_POOL,
        assignment: MH_ASSIGNMENT,
        role: roleFor(id),
        rows: rowsFor(id),
      });
      assert.equal(configured.ok, true, `${id} topology configuration must succeed`);
      digest = configured.digest;
    }
    assert.match(digest, /^[0-9a-f]{64}$/, 'the assignment digest is the real contract digest');
  });

  after(async () => {
    try {
      if (world) await world.stopAll();
    } finally {
      world = null;
      if (netRoot) fs.rmSync(netRoot, { recursive: true, force: true });
    }
  });

  test('topology: four processes bind four ports, clone four databases, and each renews a genuine leased interest', async () => {
    assert.equal(booted.length, 4, 'four child processes reported ready');
    assert.equal(new Set(booted.map((info) => info.port)).size, 4, 'each child bound its own OS-assigned port');
    for (const info of booted) {
      assert.ok(info.port > 0 && info.port !== 3456 && info.port !== 3457, 'never the live primary ports');
      assert.ok(fs.existsSync(path.join(info.dataDir, 'task-manager.db')), `${info.instanceId} cloned its own persistent database`);
      assert.notEqual(info.home, os.homedir(), `${info.instanceId} runs with its own HOME`);
      // The identity is the one READ BACK FROM THE OPENED DATABASE, not the config string the parent
      // handed the child: a fixture that cannot prove which machine it opened is not evidence.
      assert.equal(info.actualInstanceId, info.instanceId, `${info.instanceId} opened its OWN database identity`);
      assert.equal(info.restarted, false, 'a first boot clones and records its witness');
      assert.equal(info.rehydrated, false, 'a first boot commits its own topology instead of rehydrating one');
      // The parent retained the SAME topology for every machine, which is exactly what a restart hands
      // back to that machine's new process.
      const retained = world.topologyOf(info.instanceId);
      assert.equal(retained.poolId, MH_POOL, `${info.instanceId} retained its own topology for a restart`);
      assert.equal(retained.rows.length, rowsFor(info.instanceId).length,
        `${info.instanceId} retained the verified rows it was configured with`);
    }
    const roots = [MH_PRIMARY, MH_STANDBY];
    for (const id of world.ids()) {
      const { result, snapshot } = await world.call(id, 'tickInterest');
      assert.equal(result.ok, true, `${id} interest round must run: ${JSON.stringify(result)}`);
      const targets = roots.filter((root) => root !== id);
      assert.deepEqual(result.results.map((entry) => entry.targetId), targets, `${id} renews to roots - self only`);
      assert.ok(result.results.every((entry) => entry.ok === true), `${id} was ACKed by every root: ${JSON.stringify(result.results)}`);
      assert.deepEqual([...snapshot.acknowledgedTargets].sort(), [...targets].sort(), `${id} holds a CURRENT ACK from every root`);
      assert.equal(snapshot.admissionReady, true, `${id} is admission-ready from its own verified ACKs`);
      assert.equal(snapshot.configured, true);
    }
    // The interest bodies are the constant three-field envelope, and every interest request went to a
    // ROOT — never to a sibling leaf.
    for (const id of [MH_LEAF_1, MH_LEAF_2]) {
      const { ledger, historyStatus } = await world.call(id, 'inspect');
      // The inspect path runs the REAL `status` owner op first (it is what opens the journal DDL on a
      // box whose owner has not produced yet) — so the diagnostic it returns must be the production
      // answer for THIS box, not a fixture-shaped placeholder.
      assert.equal(historyStatus.ok, true, `${id} owner status diagnostic: ${JSON.stringify(historyStatus)}`);
      assert.equal(historyStatus.selfInstanceId, id, 'the journal status answers for this box itself');
      const interest = ledger.filter((entry) => entry.domain === 'interest');
      assert.equal(interest.length, 2, `${id} sent exactly one interest per root`);
      assert.ok(interest.every((entry) => entry.target === MH_PRIMARY || entry.target === MH_STANDBY));
      assert.ok(interest.every((entry) => entry.bytes > 0), 'interest requests carry real encoded bytes');
      assert.ok(interest.every((entry) => entry.sender === id), 'the authenticated sender is this box itself');
    }
  });

  test('history: each leaf bootstraps its metadata + raw JSONL through the owner journal and both roots apply it byte-identically', async () => {
    const leafOne = await seedOneLeaf(MH_LEAF_1, {
      sessionId: 'mh-session-1', agentSessionId: 'mh-agent-1', folderName: 'mh-folder-1', promptTitle: 'mh prompt 1',
    });
    const leafTwo = await seedOneLeaf(MH_LEAF_2, {
      sessionId: 'mh-session-2', agentSessionId: 'mh-agent-2', folderName: 'mh-folder-2', promptTitle: 'mh prompt 2',
    });
    const sources = { [MH_LEAF_1]: leafOne, [MH_LEAF_2]: leafTwo };
    for (const id of [MH_LEAF_1, MH_LEAF_2]) await ensureInterest(id);

    for (const id of [MH_LEAF_1, MH_LEAF_2]) {
      const leafBefore = await world.call(id, 'inspect');
      await drainLeaf(id);
      const leafAfter = await world.call(id, 'inspect');
      // The bootstrap went through the OWNER journal: both the metadata phases and the raw-file job.
      assert.equal(leafAfter.history.seedDone, true, `${id} reached seedDone`);
      assert.equal(leafAfter.counts.ownEntries, leafAfter.counts.entries, `${id} journals only its own origin`);
      assert.ok(leafAfter.counts.entries >= 3, `${id} journaled its folder, prompt and session`);
      const own = leafAfter.entryCounts.find((row) => row.id === id);
      assert.equal(own.lo, 1, `${id}'s source sequence is dense from 1`);
      assert.equal(own.hi, own.n, `${id}'s source sequence has no hole`);
      // The owner journal holds NO transcript entity — the raw-file copy is retired.
      const transcriptEntries = leafAfter.entryHashes
        .filter((row) => row.entityType === 'transcript_file' || row.entityType === 'transcript_manifest');
      assert.deepEqual(transcriptEntries, [], `${id} journaled no transcript entity`);
      // Upload HTTP pages went to the PRIMARY only, and they carried real payload bytes.
      const data = ledgerDelta(leafBefore, leafAfter, 'history-data');
      assert.ok(data.length >= 1, `${id} sent at least one data page`);
      assert.ok(data.every((entry) => entry.target === MH_PRIMARY), `${id} uploads to the primary and nowhere else`);
      assert.ok(data.every((entry) => entry.sender === id), `${id} is the authenticated source of its own pages`);
      assert.ok(totalsOf(data) > 0, `${id}'s data pages carried real encoded bytes`);
      const control = ledgerDelta(leafBefore, leafAfter, 'history-control');
      assert.ok(control.length >= 1, `${id} exchanged the cursor control page`);
      assert.ok(control.every((entry) => entry.target === MH_PRIMARY));
      // NO path sent this leaf another leaf's rows, and the leaf has no other-leaf entry at all.
      assert.equal(leafAfter.entryCounts.length, 1, `${id} holds only its own source: ${JSON.stringify(leafAfter.entryCounts)}`);
      assert.ok(leafAfter.transport.manifestProbes >= 1 && leafAfter.transport.manifestProbes === leafAfter.transport.exchanges,
        'one manifest pin per exchange, never a second candidate');
    }

    const primaryBefore = await world.call(MH_PRIMARY, 'inspect');
    await drainPrimary();
    const primary = await world.call(MH_PRIMARY, 'inspect');
    const standby = await world.call(MH_STANDBY, 'inspect');

    // Fanout: the primary fed the STANDBY only, and the ONE dense pool-wide order starts at 1.
    const replicaData = ledgerDelta(primaryBefore, primary, 'history-data');
    assert.ok(replicaData.length >= 1, 'the primary sent fanout data pages');
    assert.ok(replicaData.every((entry) => entry.target === MH_STANDBY), 'fanout goes to the standby and nowhere else');
    assert.deepEqual(primary.fanout.map((row) => row.fanoutSeq), primary.fanout.map((_row, index) => index + 1));
    assert.equal(primary.counts.fanout, primary.counts.entries, 'one fanout mapping per journaled entry');

    // The standby also ticks — it uploads its OWN origin only (nothing), and never re-emits foreign rows.
    const standbyBefore = await world.call(MH_STANDBY, 'inspect');
    const standbyTick = await world.call(MH_STANDBY, 'tickHistory');
    assert.equal(standbyTick.result.ok, true, `standby tick must run: ${JSON.stringify(standbyTick.result)}`);
    assert.equal(standbyTick.result.own.ok, true);
    assert.equal(standbyTick.result.own.sentPages, 0, 'a standby with no own rows uploads nothing');
    assert.equal(standbyTick.result.replicas.length, 0, 'a non-primary never fans out');
    assert.equal(standby.counts.ownEntries, 0, 'the standby never mints a source sequence of its own');
    assert.ok(standby.counts.entries >= 4, 'the standby holds the replicated journal');
    assert.equal(standby.counts.fanout, 0, 'a standby mints no pool-wide order');
    assert.equal(ledgerDelta(standbyBefore, standby, 'history-data').length, 0, 'the standby emitted no data page');

    // The roots received the METADATA (folder, prompt, session) but NO transcript — the
    // raw-file copy is retired, so no `sync_transcript_replicas` row exists and no file was written.
    for (const root of [primary, standby]) {
      assert.deepEqual(root.replicas, [], `${root.instanceId} recorded no transcript replica`);
      for (const id of [MH_LEAF_1, MH_LEAF_2]) {
        const source = sources[id];
        assert.ok(root.folders.some((row) => row.name === source.folderName), `${root.instanceId} received the folder`);
        assert.ok(root.prompts.some((row) => row.title === source.promptTitle), `${root.instanceId} received the prompt`);
        assert.ok(root.startup.some((row) => row.ctmSessionId === source.sessionId), `${root.instanceId} received the session`);
      }
    }
  });

  test('repeated tick: an unchanged journal moves zero data pages and counts only its completion checkpoints', async () => {
    await ensureInterest(MH_LEAF_1);
    const leafBefore = await world.call(MH_LEAF_1, 'inspect');
    const leafTick = await world.call(MH_LEAF_1, 'tickHistory');
    assert.equal(leafTick.result.ok, true);
    assert.equal(leafTick.result.own.ok, true);
    assert.equal(leafTick.result.own.sentPages, 0, 'nothing new on the leaf journal means no data page');
    const leafAfter = await world.call(MH_LEAF_1, 'inspect');
    assert.equal(leafAfter.counts.entries, leafBefore.counts.entries, 'an unchanged leaf writes no journal row');
    assert.equal(ledgerDelta(leafBefore, leafAfter, 'history-data').length, 0, 'zero upload data pages');
    assert.ok(ledgerDelta(leafBefore, leafAfter, 'history-control').length >= 1, 'the cursor control exchange still happens');

    const primaryBefore = await world.call(MH_PRIMARY, 'inspect');
    const primaryTick = await world.call(MH_PRIMARY, 'tickHistory');
    assert.equal(primaryTick.result.ok, true);
    assert.ok(primaryTick.result.replicas.length >= 1, 'the assigned standby is still a recipient');
    assert.ok(primaryTick.result.replicas.every((entry) => entry.ok === true), JSON.stringify(primaryTick.result.replicas));
    const primaryAfter = await world.call(MH_PRIMARY, 'inspect');
    assert.equal(primaryAfter.counts.entries, primaryBefore.counts.entries, 'an unchanged primary writes no journal row');
    assert.equal(ledgerDelta(primaryBefore, primaryAfter, 'history-data').length, 0, 'zero fanout data pages');
    assert.ok(ledgerDelta(primaryBefore, primaryAfter, 'history-checkpoint').length >= 1,
      'the empty completion checkpoint is counted separately from data');
    // The reader-facing proof is invalidated by a stop and a reconfiguration, never fabricated.
    assert.equal(typeof primaryAfter.history.observedAt, 'number');
  });

  test('a stopped standby yields a NAMED transfer fault, no progress proof, and a restart resumes from its real durable cursor', async () => {
    // The primary must currently ADMIT the standby, or it is not a recipient at all. A refresh now is
    // genuine: if the standby's own round is rate-bounded the existing lease is, by construction,
    // younger than one round interval.
    await ensureInterest(MH_STANDBY);
    const admitted = (await world.call(MH_PRIMARY, 'inspect')).runtime;
    assert.ok(admitted.admittedPeerIds.includes(MH_STANDBY), `the primary currently admits the standby: ${JSON.stringify(admitted.admittedPeerIds)}`);

    const standbyBeforeStop = await world.call(MH_STANDBY, 'inspect');
    const standbyPort = standbyBeforeStop.port;
    const standbyCursorBefore = standbyBeforeStop.replica.length ? standbyBeforeStop.replica[0].lastSeq : 0;
    const hashBefore = new Map(standbyBeforeStop.entryHashes.map((row) => [`${row.sourceInstanceId}#${row.sourceSeq}`, row.sha256]));
    // Classification health BEFORE the restart: the box must not be running a parked (mis-classified)
    // schema, and this qualification must never be able to pass over one.
    assertCoreNotParked(standbyBeforeStop, 'before the restart');
    await world.stopInstance(MH_STANDBY);

    // A NEW payload arrives while the standby is down, minted by the PRODUCTION incremental producers
    // (the legacy outbox hooks) rather than by the bootstrap walk — which has already completed.
    const primaryBeforeLate = (await world.call(MH_PRIMARY, 'inspect')).counts.entries;
    const leafBeforeLate = (await world.call(MH_LEAF_1, 'inspect')).counts.ownEntries;
    const late = await seedOneLeaf(MH_LEAF_1, {
      sessionId: 'mh-session-3', agentSessionId: 'mh-agent-3', folderName: 'mh-folder-3', promptTitle: 'mh prompt 3',
      mode: 'incremental',
    });
    assert.ok(late.journaled > leafBeforeLate, 'the incremental producers journaled the new payload through the outbox hook');
    assert.equal(late.transcriptEntries, 0, 'the stopped transition journaled ZERO transcript entities');
    assert.equal(late.startupStatus, 'exited', 'the PRODUCTION stopped transition moved the row, not a raw SQL flip');
    await drainLeaf(MH_LEAF_1);
    const primaryLate = await world.call(MH_PRIMARY, 'inspect');
    const primaryAfterLate = primaryLate.counts.entries;
    assert.ok(primaryAfterLate > primaryBeforeLate, 'the primary COMMITTED the upload it received while the standby was down');
    // The primary's OWN receive-cursor rows, captured BEFORE the failed fanout: the fault must advance
    // none of them. `population_history_replicas` is the LOCAL box's receive state, so comparing the
    // primary's own row against the STANDBY's local cursor compared two different owners (the primary
    // correctly holds no foreign row for itself) — the standby's real durable cursor is asserted exactly
    // across its same-dataDir restart below.
    const primaryReplicaBeforeFault = primaryLate.replica;

    let fault = null;
    for (let attempt = 0; attempt < 20 && !fault; attempt += 1) {
      const { result } = await world.call(MH_PRIMARY, 'tickHistory');
      for (const entry of result.replicas) {
        assert.equal(entry.recipientId, MH_STANDBY);
        if (entry.ok !== true) {
          fault = entry;
          // A round that names a failed replica is NEVER an ok round (b4 gen5): the aggregate `ok` is
          // false and the code is named in `failures`. Asserting `ok === true` here (the v10 shape)
          // contradicted the observation it was standing next to.
          assert.equal(result.ok, false, `a round with a failed replica must not report ok: ${JSON.stringify(result)}`);
          assert.ok(result.failures.includes(String(entry.code)),
            `the round names the failed code: ${JSON.stringify(result.failures)}`);
        }
      }
    }
    assert.ok(fault, 'the primary names a fault for its unreachable standby');
    assert.equal(typeof fault.code, 'string');
    assert.ok(fault.code.startsWith('population_'), `the fault is one of the protocol's NAMED codes: ${fault.code}`);
    const primaryAfterFault = await world.call(MH_PRIMARY, 'inspect');
    assert.equal(primaryAfterFault.counts.entries, primaryAfterLate, 'a failed transfer never rolls the committed upload back');
    assert.equal(primaryAfterFault.history.ready, false, 'a named transfer fault is never reported as readiness');
    assert.deepEqual(primaryAfterFault.replica, primaryReplicaBeforeFault,
      'a failed transfer advanced no receiving row on the primary itself');

    // Restart on the SAME dataDir, the SAME id and the SAME actual port, then renew genuine interest
    // (a fresh process has a fresh round budget; no production timeout is shrunk).
    const restarted = await world.restartInstance(MH_STANDBY);
    assert.equal(restarted.port, standbyPort, 'the restart re-bound the SAME actual port');
    assert.equal(restarted.dataDir, standbyBeforeStop.dataDir);
    assert.equal(restarted.instanceId, MH_STANDBY);
    assert.equal(restarted.actualInstanceId, MH_STANDBY, 'the new process opened the SAME durable identity');
    assert.equal(restarted.restarted, true, 'the restart REOPENED the existing clone instead of cloning over it');
    assert.equal(restarted.rehydrated, true,
      'the restart REBUILT its ephemeral composition from the topology the parent retained');
    const interest = await world.call(MH_STANDBY, 'tickInterest');
    assert.equal(interest.result.ok, true, 'the restarted standby renews its interest for real');
    assert.ok(interest.result.results.every((entry) => entry.ok === true), JSON.stringify(interest.result.results));

    const standbyAfterRestart = await world.call(MH_STANDBY, 'inspect');
    assert.equal(standbyAfterRestart.replica.length ? standbyAfterRestart.replica[0].lastSeq : 0, standbyCursorBefore,
      'the restart resumed from its OWN durable scalar cursor, not from zero');
    assert.equal(standbyAfterRestart.counts.entries, standbyBeforeStop.counts.entries, 'the restart replayed nothing');
    // REHYDRATION, NOT RE-CONFIGURATION: the durable role and assignment revisions are the SAME ones the
    // box held before the restart (the reopen branch LOADS them through the real facades and never calls
    // commitRole/populationSet), while the ephemeral composition really was rebuilt — the interest renewal
    // above is what proves that, and the pinned digest is the same owner-pinned assignment.
    assert.equal(standbyAfterRestart.roleRevision, standbyBeforeStop.roleRevision,
      'the restart did not re-commit the durable role');
    assert.equal(standbyAfterRestart.assignmentRevision, standbyBeforeStop.assignmentRevision,
      'the restart did not re-set the durable assignment');
    assert.equal(standbyAfterRestart.digest, standbyBeforeStop.digest,
      'the SAME pinned assignment survived the restart');
    assertCoreNotParked(standbyAfterRestart, 'after the restart');

    await drainPrimary();
    const standbyFinal = await world.call(MH_STANDBY, 'inspect');
    const primaryFinal = await world.call(MH_PRIMARY, 'inspect');
    assert.equal(standbyFinal.replica[0].lastSeq, primaryFinal.counts.fanout, 'the standby caught up to the primary fanout');
    assert.ok(standbyFinal.replica[0].lastSeq > standbyCursorBefore, 'the new entry really arrived');
    assert.equal(standbyFinal.counts.ownEntries, 0, 'the standby never emits received foreign rows upstream');
    assert.equal(standbyFinal.counts.fanout, 0, 'the standby mints no order of its own');
    // The late session's METADATA reached both roots, but NO transcript did — the stopped
    // transition no longer ships a raw file, so neither root has a replica row for it.
    for (const root of [primaryFinal, standbyFinal]) {
      assert.equal(root.replicas.some((row) => row.agentSessionId === late.agentSessionId), false,
        `${root.instanceId} recorded no late transcript replica`);
      assert.ok(root.startup.some((row) => row.ctmSessionId === late.sessionId), `${root.instanceId} received the late session`);
    }
    assert.equal(standbyFinal.entryHashes.length, standbyFinal.counts.entries, 'no duplicate journal row was written');
    for (const row of standbyFinal.entryHashes) {
      const key = `${row.sourceInstanceId}#${row.sourceSeq}`;
      if (hashBefore.has(key)) assert.equal(row.sha256, hashBefore.get(key), `${key} is unchanged`);
    }
  });

  test('an old assignment digest and a non-member source are refused by the REAL receiver before any owner write', async () => {
    const primaryBefore = await world.call(MH_PRIMARY, 'inspect');
    const stale = await probeHistory(MH_PRIMARY, { sender: MH_LEAF_1, assignmentDigest: 'a'.repeat(64) });
    assert.notEqual(stale.status, 200, `a stale assignment digest is refused: ${stale.status} ${stale.text}`);
    assert.ok(stale.status >= 400 && stale.status < 500, `a stale digest is a caller refusal, not a server fault: ${stale.status}`);
    const afterStale = await world.call(MH_PRIMARY, 'inspect');
    assert.equal(afterStale.counts.entries, primaryBefore.counts.entries, 'a refused digest writes no journal row');
    assert.equal(afterStale.counts.fanout, primaryBefore.counts.fanout, 'and mints no fanout order');

    // Disable leaf-2 in the REGISTRY: its upload and its interest renewal are both refused, and
    // nothing is stored.
    const disabled = await world.call(MH_PRIMARY, 'configureTopology', {
      poolId: MH_POOL,
      assignment: MH_ASSIGNMENT,
      role: roleFor(MH_PRIMARY),
      rows: rowsFor(MH_PRIMARY).map((row) => (row.instanceId === MH_LEAF_2 ? { ...row, enabled: false } : row)),
    });
    assert.equal(disabled.ok, true);
    const disabledUpload = await probeHistory(MH_PRIMARY, { sender: MH_LEAF_2, assignmentDigest: digest });
    assert.notEqual(disabledUpload.status, 200, `a disabled source is refused: ${disabledUpload.status} ${disabledUpload.text}`);
    const interestRefusal = await fetch(`${world.originOf(MH_PRIMARY)}/api/population/interest`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'X-CTM-Storage-Brand': MH_STORAGE_BRAND,
        authorization: `Bearer ${MH_BEARER}`,
        'X-CTM-Instance-Id': MH_LEAF_2,
      },
      body: JSON.stringify({ v: 1, assignmentDigest: digest, targetInstanceId: MH_PRIMARY }),
    });
    assert.notEqual(interestRefusal.status, 200, 'a disabled source cannot renew its interest');
    assert.deepEqual((await interestRefusal.json()).ok, false);
    const afterDisabled = await world.call(MH_PRIMARY, 'inspect');
    assert.equal(afterDisabled.counts.entries, primaryBefore.counts.entries, 'a disabled source changed nothing');
    assert.equal(afterDisabled.counts.fanout, primaryBefore.counts.fanout);

    // The receiver's OWN caller proof is a second, independent layer: a registered ENABLED row that is
    // not a member of the pool this box holds is refused by `classifyCaller`, after the fixture gate.
    const nonMember = await world.call(MH_PRIMARY, 'configureTopology', {
      poolId: MH_POOL,
      assignment: MH_ASSIGNMENT,
      role: roleFor(MH_PRIMARY),
      rows: rowsFor(MH_PRIMARY),
      poolMembers: [MH_PRIMARY, MH_STANDBY, MH_LEAF_1],
    });
    assert.equal(nonMember.ok, true);
    await ensureInterest(MH_LEAF_2);
    const rejected = await probeHistory(MH_PRIMARY, { sender: MH_LEAF_2, assignmentDigest: digest });
    assert.ok(rejected.status === 403 || rejected.status === 409,
      `the receiver refuses a non-member by name: ${rejected.status} ${rejected.text}`);
    // Two independent named refusals can answer here — the RECEIVER's own caller proof
    // (`population_history_source_unknown`, the pool-membership recheck this probe targets) or, when
    // the runtime no longer admits the sender at all, the population POLICY's `population_source_unknown`.
    // Both are refusals; neither writes anything.
    assert.ok(['population_history_source_unknown', 'population_source_unknown'].includes(rejected.body && rejected.body.code),
      `a NAMED refusal, never a silent success: ${rejected.text}`);
    const afterRejected = await world.call(MH_PRIMARY, 'inspect');
    assert.equal(afterRejected.counts.entries, primaryBefore.counts.entries, 'the refused caller wrote nothing');

    // A member still works through the SAME recovered surface — the refusals were specific, not a
    // blanket closure of the route.
    await world.call(MH_PRIMARY, 'configureTopology', {
      poolId: MH_POOL,
      assignment: MH_ASSIGNMENT,
      role: roleFor(MH_PRIMARY),
      rows: rowsFor(MH_PRIMARY),
      poolMembers: [MH_PRIMARY, MH_STANDBY, MH_LEAF_1, MH_LEAF_2],
    });
    await ensureInterest(MH_LEAF_1);
    const accepted = await probeHistory(MH_PRIMARY, { sender: MH_LEAF_1, assignmentDigest: digest });
    assert.equal(accepted.status, 200, `a member's cursor read still succeeds: ${accepted.status} ${accepted.text}`);
    assert.equal(accepted.body.assignmentDigest, digest, 'the success response stamps the PINNED digest');
  });

  // A zero-request trace is NOT a network-bound proof: every domain above is asserted to have carried
  // real encoded bytes, and every returned tick result (control AND history) is asserted, never just
  // awaited. Nothing here sleeps, polls a clock, or reads a duration as a verdict.
});
