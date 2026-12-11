'use strict';

// The real `db.js` over a real (cloned, migrated) database: the STOPPED transitions enqueue zero
// transcript entities, a legacy `transcript_file` / `transcript_manifest` entry from an older
// peer is ACKNOWLEDGED and dropped, no `sync_transcript_replicas` row is recorded, and
// the boot reconciliation closes the open `transcript_target_conflict` rows the retired copy raised
// — all through the production module wiring, no stub of the db layer.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { waitFor } = require('../../../tools/wait-for');

let db;
let tmpDir;
let priorEnv;

// Peers are what gates the producers (`_syncFeatureEnabled`); no live peer is ever dialled here.
const SYNC_PEERS = 'ctm-wp7-retired-peer=http://127.0.0.1:9';

before(() => {
  priorEnv = Object.fromEntries(
    ['CTM_DATA_DIR', 'CTM_INSTANCE_ID', 'CTM_TEST_TEMPLATE_ROOT', 'CTM_SYNC_PEERS'].map((key) => [key, process.env[key]]),
  );
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-wp7-retired-'));
  process.env.CTM_DATA_DIR = tmpDir;
  process.env.CTM_INSTANCE_ID = 'ctm-wp7-retired-local';
  process.env.CTM_TEST_TEMPLATE_ROOT = path.join(tmpDir, 'template');
  process.env.CTM_SYNC_PEERS = SYNC_PEERS;
  delete require.cache[require.resolve('../db.js')];
  db = require('../db.js');
  const cloneDir = path.join(tmpDir, 'clone');
  fs.mkdirSync(cloneDir);
  process.env.CTM_DATA_DIR = cloneDir;
  require('../tests/helpers/temp-db').cloneDb(cloneDir, { dbModule: db });
});

after(() => {
  try { db.closeDb({ checkpointMode: 'TRUNCATE' }); }
  finally {
    delete require.cache[require.resolve('../db.js')];
    for (const [key, value] of Object.entries(priorEnv)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

function localInstanceId() {
  return db.getCurrentHostedInstanceId();
}

function seedLocalSession(sessionId, agentSessionId, jsonlPath) {
  const cwd = path.join(tmpDir, 'proj');
  fs.mkdirSync(path.dirname(jsonlPath), { recursive: true });
  fs.writeFileSync(jsonlPath, `${JSON.stringify({ type: 'session_meta', sessionId: agentSessionId })}\n`);
  const d = db.dbFor('ctm_sessions');
  d.prepare(`
    INSERT INTO ctm_sessions (id, provider, cwd, origin_instance_id, current_owner_instance_id, updated_at)
    VALUES (?, 'claude', ?, ?, ?, datetime('now'))
    ON CONFLICT(id) DO UPDATE SET cwd = excluded.cwd, updated_at = datetime('now')
  `).run(sessionId, cwd, localInstanceId(), localInstanceId());
  db.addStartupTask(sessionId, 'local', 'bash', ['-lc', 'sleep 1'], cwd);
  db.updateStartupTaskAgentSession(sessionId, agentSessionId, cwd, ['claude', '--resume']);
  db.upsertAgentSessionIdentity(agentSessionId, { ctmSessionId: sessionId, provider: 'claude', jsonlPath });
  db.dbFor('transcript_files').prepare(`
    INSERT INTO transcript_files (jsonl_path, agent_session_id, ctm_session_id, provider, size, updated_at)
    VALUES (?, ?, ?, 'claude', ?, datetime('now'))
    ON CONFLICT(jsonl_path) DO UPDATE SET size = excluded.size, updated_at = datetime('now')
  `).run(jsonlPath, agentSessionId, sessionId, fs.statSync(jsonlPath).size);
}

function transcriptOutboxRows(afterSeq) {
  return db.listSyncOutbox({ afterSeq, includeDelivered: true })
    .filter((entry) => entry.entityType === 'transcript_file' || entry.entityType === 'transcript_manifest');
}

test('exiting and parking a session enqueue ZERO transcript entities', async () => {
  const exited = 'wp7-local-exited';
  const parked = 'wp7-local-parked';
  const exitedPath = path.join(tmpDir, 'home', '.claude', 'projects', '-wp7', 'wp7-agent-exited.jsonl');
  const parkedPath = path.join(tmpDir, 'home', '.claude', 'projects', '-wp7', 'wp7-agent-parked.jsonl');
  seedLocalSession(exited, 'wp7-agent-exited', exitedPath);
  seedLocalSession(parked, 'wp7-agent-parked', parkedPath);

  const before = db.getHostedSyncSchemaStatus().outbox.lastOutboundSeq;
  db.markStartupTaskExited(exited);
  db.markStartupTaskParked(parked, { reason: 'wp7' });

  // DETERMINISM, in BOTH directions. The retired producer was FIRE-AND-FORGET — `markStartupTaskExited`
  // called it and never awaited it — so a bare synchronous read of the outbox can see it still empty and
  // PASS ON THE BASE COMMIT for the wrong reason. So first WAIT, bounded, for the entity the old code
  // would have enqueued: on the base commit this resolves with the chunk the retired producer shipped
  // (and the assertion below fails — that is the point); after the retirement nothing ever appears and the wait is
  // simply the drain. The budget is a hang guard and not a verdict (tools/wait-for.js).
  const shipped = await waitFor(() => {
    const rows = transcriptOutboxRows(before);
    return rows.length > 0 ? rows : null;   // resolve with the ROWS, so the failure names what was shipped
  }, {
    timeoutMs: 5000, intervalMs: 25, label: 'a transcript entity enqueued by a STOPPED transition',
  }).catch(() => null); /* expected: the producer is retired, so nothing is enqueued -- the bounded wait timing out IS the pass */
  if (shipped) {
    assert.fail('exit and park enqueued '
      + `${shipped.length} transcript entit${shipped.length === 1 ? 'y' : 'ies'}: `
      + shipped.slice(0, 3).map((entry) => `${entry.entityType}#${entry.seq}`).join(', '));
  }
  assert.deepEqual(transcriptOutboxRows(before), [], 'exit and park enqueue NO transcript entity');
  // The local transcript files on THIS box are never deleted by code.
  assert.equal(fs.existsSync(exitedPath), true, 'the origin transcript is never unlinked');
  assert.equal(fs.existsSync(parkedPath), true);
});

test('a legacy transcript batch is acknowledged, returns retired, and writes nothing', () => {
  const peer = 'ctm-wp7-legacy-peer';
  const agentSessionId = 'wp7-legacy-agent';
  const ctmSessionId = 'wp7-legacy-session';
  const sha256 = 'cd'.repeat(32);

  const result = db.applySyncEntries({
    sourceInstanceId: peer,
    entries: [
      {
        seq: 1, entityType: 'transcript_file', entityId: agentSessionId, op: 'upsert',
        payload: { agentSessionId, ctmSessionId, provider: 'claude', originCwd: '/origin', jsonlPath: '/origin/wp7.jsonl', bytes: 12, sha256 },
        originInstanceId: peer, currentOwnerInstanceId: peer,
      },
      {
        seq: 2, entityType: 'transcript_manifest', entityId: agentSessionId, op: 'upsert',
        payload: { agentSessionId, ctmSessionId, provider: 'claude', originCwd: '/origin', bytes: 12, sha256, chunkBytes: 12, chunks: [{ offset: 0, length: 12, sha256 }] },
        originInstanceId: peer, currentOwnerInstanceId: peer,
      },
    ],
  });

  assert.equal(result.ok, true, "an older peer's batch is ACKNOWLEDGED, never refused");
  assert.equal(result.applied, 2, "both entries are acknowledged so the older peer's outbox drains");
  for (const row of result.results) {
    assert.equal(row.applied, true, `${row.entityType} is acknowledged`);
    assert.equal(row.materialized, false, `${row.entityType} writes nothing`);
    assert.equal(row.retired, 'transcript_copy_removed', 'the retired answer names the removal');
  }
  const inbox = path.join(path.dirname(db.getDbPath()), 'sync-inbox');
  const parts = fs.existsSync(inbox) ? fs.readdirSync(inbox).filter((name) => name.endsWith('.part')) : [];
  assert.deepEqual(parts, [], 'no sync-inbox .part file is left behind');
  assert.equal(
    db.dbFor('sync_transcript_replicas').prepare('SELECT COUNT(*) AS n FROM sync_transcript_replicas WHERE agent_session_id = ?').get(agentSessionId).n,
    0,
    'no sync_transcript_replicas row is recorded',
  );
  assert.equal(
    db.dbFor('agent_sessions').prepare('SELECT COUNT(*) AS n FROM agent_sessions WHERE agent_session_id = ?').get(agentSessionId).n,
    0,
    'no agent_sessions identity row is invented',
  );
});

test('the reconcile pass resolves open transcript_target_conflict rows once, and enqueues nothing', () => {
  const d = db.dbFor('sync_peer_conflicts');
  const peer = 'ctm-wp7-conflict-peer';
  d.prepare(`
    INSERT INTO sync_peer_conflicts (source_instance_id, reason, status, conflict_key, last_seen_at)
    VALUES (?, 'transcript_target_conflict', 'open', 'wp7-conflict-key', datetime('now'))
  `).run(peer);
  assert.equal(d.prepare("SELECT COUNT(*) AS n FROM sync_peer_conflicts WHERE reason = 'transcript_target_conflict' AND status = 'open'").get().n, 1);

  const before = db.getHostedSyncSchemaStatus().outbox.lastOutboundSeq;
  const first = db.reconcileSyncOutbox({});
  assert.equal(first.ok, true);
  assert.equal(first.retiredTranscriptConflicts.retired, 1, 'the open transcript conflict is closed');
  assert.deepEqual(transcriptOutboxRows(before), [], 'the cleanup enqueues nothing');
  assert.equal(d.prepare("SELECT COUNT(*) AS n FROM sync_peer_conflicts WHERE reason = 'transcript_target_conflict' AND status = 'open'").get().n, 0);
  assert.equal(d.prepare("SELECT COUNT(*) AS n FROM sync_peer_conflicts WHERE reason = 'transcript_target_conflict'").get().n, 1,
    'the row is resolved, never deleted');

  // Idempotent: a second pass finds nothing open.
  assert.equal(db.reconcileSyncOutbox({}).retiredTranscriptConflicts.retired, 0, 'the cleanup is idempotent');
});
