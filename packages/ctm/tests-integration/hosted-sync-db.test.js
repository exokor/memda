'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { waitFor } = require('../../../tools/wait-for');

let db;
let tmpDir;
let priorEnv;

// Sync producers are gated on PEERS BEING CONFIGURED, not on the retired
// hybrid-sync enable flag. This suite used to set that flag to '1' in seven places (and
// delete it in one); every one of them is CTM_SYNC_PEERS now — a live read of the retired
// name is a hard failure (see tests/instance-sync-status.test.js).
const SYNC_PEERS = 'ctm-sync-db-test-peer=http://127.0.0.1:9';

before(() => {
  priorEnv = Object.fromEntries(['CTM_DATA_DIR', 'CTM_INSTANCE_ID', 'CTM_TEST_TEMPLATE_ROOT'].map(key => [key, process.env[key]]));
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-hosted-sync-db-'));
  process.env.CTM_DATA_DIR = tmpDir;
  process.env.CTM_INSTANCE_ID = 'ctm-hosted-sync-local';
  process.env.CTM_TEST_TEMPLATE_ROOT = path.join(tmpDir, 'template');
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

test('sync outbox relay and inbound apply are durable and idempotent', () => {
  const out = db.enqueueSyncOutbox({
    operationId: 'local-op-1',
    entityType: 'ctm_session',
    entityId: 'sync-local-session',
    op: 'upsert',
    payload: { title: 'Local Session' },
  });
  assert.equal(out.operationId, 'local-op-1');
  assert.ok(out.seq > 0);

  const pending = db.listSyncOutbox({ afterSeq: 0 });
  assert.equal(pending.length, 1);
  assert.equal(pending[0].payload.title, 'Local Session');
  assert.equal(db.markSyncOutboxDeliveredThrough(out.seq), 1);
  assert.equal(db.listSyncOutbox({ afterSeq: 0 }).length, 0);
  assert.equal(db.listSyncOutbox({ afterSeq: 0, includeDelivered: true }).length, 1);

  const inbound = {
    seq: 7,
    operationId: 'peer-op-7',
    entityType: 'ctm_session',
    entityId: 'sync-peer-session',
    op: 'upsert',
    payload: { title: 'Peer Session' },
    originInstanceId: 'ctm-peer',
    currentOwnerInstanceId: 'ctm-peer',
  };
  const first = db.applySyncEntries({ sourceInstanceId: 'ctm-peer', entries: [inbound] });
  assert.equal(first.applied, 1);
  assert.equal(first.skipped, 0);

  const replay = db.applySyncEntries({ sourceInstanceId: 'ctm-peer', entries: [inbound] });
  assert.equal(replay.applied, 0);
  assert.equal(replay.skipped, 1);
  assert.equal(replay.results[0].duplicate, true);

  const schema = db.getHostedSyncSchemaStatus();
  assert.equal(schema.outbox.lastInboundSeq, 7);
  assert.equal(schema.outbox.appliedSourceCount, 1);

  const entity = db.dbFor('synced_entities').prepare(
    "SELECT * FROM synced_entities WHERE entity_type = 'ctm_session' AND entity_id = 'sync-peer-session'"
  ).get();
  assert.equal(entity.sync_status, 'synced');
  assert.equal(entity.current_owner_instance_id, 'ctm-peer');
});

test('session sync outbox entries carry the durable content generation', () => {
  db.getDb().prepare(`
    INSERT INTO conversation_content_generations (
      ctm_session_id, content_generation, purge_fenced, updated_at
    ) VALUES (?, ?, 0, datetime('now'))
    ON CONFLICT(ctm_session_id) DO UPDATE SET
      content_generation = excluded.content_generation,
      purge_fenced = 0,
      updated_at = datetime('now')
  `).run('sync-generation-outbox', 7);

  const entry = db.enqueueSyncOutbox({
    operationId: 'sync-generation-outbox-7',
    entityType: 'ctm_session',
    entityId: 'sync-generation-outbox',
    op: 'upsert',
    payload: { sessionId: 'sync-generation-outbox' },
  });

  assert.equal(entry.contentGeneration, 7);
  assert.equal(entry.content_generation, 7);
  assert.equal(entry.payload.contentGeneration, 7);
  assert.equal(entry.payload.content_generation, 7);
});

test('a stale-generation sync batch is rejected before apply bookkeeping or materialization', () => {
  const source = 'stale-generation-peer';
  const sessionId = 'stale-generation-session';
  db.getDb().prepare(`
    INSERT INTO conversation_content_generations (
      ctm_session_id, content_generation, purge_fenced, updated_at
    ) VALUES (?, 3, 0, datetime('now'))
    ON CONFLICT(ctm_session_id) DO UPDATE SET
      content_generation = 3,
      purge_fenced = 0,
      updated_at = datetime('now')
  `).run(sessionId);
  db.dbFor('sync_hwm').prepare('DELETE FROM sync_hwm WHERE source_instance_id = ?').run(source);
  db.dbFor('sync_applied').prepare('DELETE FROM sync_applied WHERE source_instance_id = ?').run(source);
  db.getDb().prepare('DELETE FROM settings WHERE key = ?').run('sync.atomic.prevalidation');

  const result = db.applySyncEntries({
    sourceInstanceId: source,
    entries: [{
      seq: 1,
      operationId: 'stale-generation-valid-first',
      entityType: 'setting',
      entityId: 'sync.atomic.prevalidation',
      op: 'upsert',
      payload: { key: 'sync.atomic.prevalidation', value: true },
      originInstanceId: source,
      currentOwnerInstanceId: source,
    }, {
      seq: 2,
      operationId: 'stale-generation-rejected-second',
      entityType: 'ctm_session',
      entityId: sessionId,
      contentGeneration: 2,
      op: 'upsert',
      payload: { sessionId, contentGeneration: 2, task: { label: 'Must not apply' } },
      originInstanceId: source,
      currentOwnerInstanceId: source,
    }],
  });

  assert.equal(result.ok, false);
  assert.equal(result.conflict.reason, 'content_generation_stale');
  assert.equal(result.applied, 0);
  assert.equal(db.getSyncHighWaterMark(source), 0);
  assert.equal(db.dbFor('sync_applied').prepare(
    'SELECT COUNT(*) AS n FROM sync_applied WHERE source_instance_id = ?'
  ).get(source).n, 0);
  assert.equal(db.getDb().prepare(
    'SELECT COUNT(*) AS n FROM settings WHERE key = ?'
  ).get('sync.atomic.prevalidation').n, 0);
});

test('only a clean sync snapshot may advance a stale session replica generation', () => {
  const source = 'clean-snapshot-peer';
  const sessionId = 'clean-snapshot-session';
  db.getDb().prepare(`
    INSERT INTO conversation_content_generations (
      ctm_session_id, content_generation, purge_fenced, updated_at
    ) VALUES (?, 3, 0, datetime('now'))
    ON CONFLICT(ctm_session_id) DO UPDATE SET
      content_generation = 3,
      purge_fenced = 0,
      updated_at = datetime('now')
  `).run(sessionId);

  const ahead = db.applySyncEntries({
    sourceInstanceId: source,
    entries: [{
      seq: 1,
      operationId: 'clean-snapshot-ahead-normal',
      entityType: 'ctm_session',
      entityId: sessionId,
      contentGeneration: 4,
      op: 'upsert',
      payload: { sessionId, task: { label: 'Normal merge forbidden' } },
      originInstanceId: source,
      currentOwnerInstanceId: source,
    }],
  });
  assert.equal(ahead.ok, false);
  assert.equal(ahead.conflict.reason, 'content_generation_ahead');

  const snapshot = db.applySyncSnapshot({
    sourceInstanceId: source,
    resetHwmTo: 8,
    entries: [{
      entityType: 'ctm_session',
      entityId: sessionId,
      contentGeneration: 4,
      op: 'upsert',
      payload: {
        sessionId,
        contentGeneration: 4,
        task: { label: 'Clean generation four', status: 'parked' },
      },
      originInstanceId: source,
      currentOwnerInstanceId: source,
    }],
  });

  assert.equal(snapshot.ok, true);
  assert.equal(snapshot.applied, 1);
  assert.equal(db.getStartupTask(sessionId, { includeParked: true, includeRemoteOwned: true }).label, 'Clean generation four');
  assert.equal(db.getDb().prepare(
    'SELECT content_generation FROM conversation_content_generations WHERE ctm_session_id = ?'
  ).get(sessionId).content_generation, 4);
  assert.equal(db.getSyncHighWaterMark(source), 8);
});

test('peer purge advances generation, discards the replica, and rejects old replay', () => {
  const source = 'purge-command-peer';
  const sessionId = 'purge-command-session';
  const seeded = db.applySyncEntries({
    sourceInstanceId: source,
    entries: [{
      seq: 1,
      operationId: 'purge-command-seed',
      entityType: 'ctm_session',
      entityId: sessionId,
      contentGeneration: 1,
      op: 'upsert',
      payload: { sessionId, task: { label: 'Replica before purge', status: 'parked' } },
      originInstanceId: source,
      currentOwnerInstanceId: source,
    }],
  });
  assert.equal(seeded.applied, 1);

  const purged = db.applySyncPurgeCommand({
    sourceInstanceId: source,
    jobId: 'opaque-purge-job',
    sessions: [{ sessionId, contentGeneration: 2 }],
  });
  assert.equal(purged.verified, true);
  assert.equal(db.getStartupTask(sessionId, { includeParked: true, includeRemoteOwned: true }), null);
  assert.equal(db.getSessionContentGeneration(sessionId).contentGeneration, 2);

  const replay = db.applySyncEntries({
    sourceInstanceId: source,
    entries: [{
      seq: 2,
      operationId: 'purge-command-old-replay',
      entityType: 'ctm_session',
      entityId: sessionId,
      contentGeneration: 1,
      op: 'upsert',
      payload: { sessionId, task: { label: 'Must stay absent' } },
      originInstanceId: source,
      currentOwnerInstanceId: source,
    }],
  });
  assert.equal(replay.ok, false);
  assert.equal(replay.conflict.reason, 'content_generation_stale');
  assert.equal(db.getStartupTask(sessionId, { includeParked: true, includeRemoteOwned: true }), null);

  const repeated = db.applySyncPurgeCommand({
    sourceInstanceId: source,
    jobId: 'opaque-purge-job',
    sessions: [{ sessionId, contentGeneration: 2 }],
  });
  assert.equal(repeated.verified, true);
});

test('prompt, folder, setting, and completed-session writes produce sync outbox events when hybrid sync is enabled', () => {
  const previousPeers = process.env.CTM_SYNC_PEERS;
  const previousPrompts = process.env.CTM_SYNC_PROMPTS_ENABLED;
  const previousFolders = process.env.CTM_SYNC_FOLDERS_ENABLED;
  const previousSettings = process.env.CTM_SYNC_SETTINGS_ENABLED;
  const previousCompleted = process.env.CTM_SYNC_COMPLETED_SESSIONS_ENABLED;
  const previousSessions = process.env.CTM_SYNC_SESSIONS_ENABLED;
  process.env.CTM_SYNC_PEERS = SYNC_PEERS;
  process.env.CTM_SYNC_PROMPTS_ENABLED = '1';
  process.env.CTM_SYNC_FOLDERS_ENABLED = '1';
  process.env.CTM_SYNC_SETTINGS_ENABLED = '1';
  process.env.CTM_SYNC_COMPLETED_SESSIONS_ENABLED = '1';
  process.env.CTM_SYNC_SESSIONS_ENABLED = '1';
  try {
    const before = db.getHostedSyncSchemaStatus().outbox.lastOutboundSeq;
    const promptId = db.createPrompt({ title: 'Remote prompt', content: 'sync me' });
    const folderId = db.createFolder({ name: 'Remote folder' });
    db.setSetting('dashboard.layout', { density: 'compact' });
    db.addStartupTask('metadata-only-sync-1', 'Running', 'bash', ['-lc', 'sleep 1'], tmpDir);
    db.updateStartupTaskAgentSession('metadata-only-sync-1', 'agent-session-1', tmpDir, ['codex', 'resume']);
    db.updateStartupTaskTitle('metadata-only-sync-1', 'Renamed');
    db.updateStartupTaskBranch('metadata-only-sync-1', 'main', path.join(tmpDir, 'worktree'));
    db.updateStartupTaskCwd('metadata-only-sync-1', path.join(tmpDir, 'repo'));
    db.markStartupTaskParked('metadata-only-sync-1', { reason: 'test' });
    db.reviveStartupTask('metadata-only-sync-1');
    db.addStartupTask('completed-session-sync-1', 'Done', 'bash', ['-lc', 'true'], tmpDir);
    db.markStartupTaskExited('completed-session-sync-1');

    const entries = db.listSyncOutbox({ afterSeq: before, includeDelivered: true });
    assert.ok(entries.some((entry) => entry.entityType === 'prompt' && entry.entityId === String(promptId)));
    assert.ok(entries.some((entry) => entry.entityType === 'folder' && entry.entityId === String(folderId)));
    assert.ok(entries.some((entry) => entry.entityType === 'setting' && entry.entityId === 'dashboard.layout'));
    assert.ok(entries.some((entry) => entry.entityType === 'ctm_session' && entry.entityId === 'metadata-only-sync-1' && entry.op === 'upsert'));
    assert.ok(entries.some((entry) => entry.entityType === 'ctm_session' && entry.entityId === 'completed-session-sync-1' && entry.op === 'complete'));
  } finally {
    if (previousPeers == null) delete process.env.CTM_SYNC_PEERS; else process.env.CTM_SYNC_PEERS = previousPeers;
    if (previousPrompts == null) delete process.env.CTM_SYNC_PROMPTS_ENABLED; else process.env.CTM_SYNC_PROMPTS_ENABLED = previousPrompts;
    if (previousFolders == null) delete process.env.CTM_SYNC_FOLDERS_ENABLED; else process.env.CTM_SYNC_FOLDERS_ENABLED = previousFolders;
    if (previousSettings == null) delete process.env.CTM_SYNC_SETTINGS_ENABLED; else process.env.CTM_SYNC_SETTINGS_ENABLED = previousSettings;
    if (previousCompleted == null) delete process.env.CTM_SYNC_COMPLETED_SESSIONS_ENABLED; else process.env.CTM_SYNC_COMPLETED_SESSIONS_ENABLED = previousCompleted;
    if (previousSessions == null) delete process.env.CTM_SYNC_SESSIONS_ENABLED; else process.env.CTM_SYNC_SESSIONS_ENABLED = previousSessions;
  }
});

test('session sync producers do not emit phantom rows for missing startup tasks', () => {
  const previousPeers = process.env.CTM_SYNC_PEERS;
  const previousCompleted = process.env.CTM_SYNC_COMPLETED_SESSIONS_ENABLED;
  const previousSessions = process.env.CTM_SYNC_SESSIONS_ENABLED;
  process.env.CTM_SYNC_PEERS = SYNC_PEERS;
  process.env.CTM_SYNC_COMPLETED_SESSIONS_ENABLED = '1';
  process.env.CTM_SYNC_SESSIONS_ENABLED = '1';
  try {
    const before = db.getHostedSyncSchemaStatus().outbox.lastOutboundSeq;
    db.markStartupTaskExited('missing-complete-session');
    assert.equal(db.repointStartupTaskWorkspace('missing-repoint-session', { cwd: tmpDir }), null);
    const entries = db.listSyncOutbox({ afterSeq: before, includeDelivered: true });
    assert.equal(entries.some((entry) => entry.entityId === 'missing-complete-session'), false);
    assert.equal(entries.some((entry) => entry.entityId === 'missing-repoint-session'), false);
  } finally {
    if (previousPeers == null) delete process.env.CTM_SYNC_PEERS; else process.env.CTM_SYNC_PEERS = previousPeers;
    if (previousCompleted == null) delete process.env.CTM_SYNC_COMPLETED_SESSIONS_ENABLED; else process.env.CTM_SYNC_COMPLETED_SESSIONS_ENABLED = previousCompleted;
    if (previousSessions == null) delete process.env.CTM_SYNC_SESSIONS_ENABLED; else process.env.CTM_SYNC_SESSIONS_ENABLED = previousSessions;
  }
});

test('sync apply materializes ctm_session upsert and delete events', () => {
  const source = 'session-peer';
  const upsert = db.applySyncEntries({
    sourceInstanceId: source,
    entries: [{
      seq: 101,
      operationId: 'session-peer-upsert-101',
      entityType: 'ctm_session',
      entityId: 'peer-session-101',
      op: 'upsert',
      payload: {
        sessionId: 'peer-session-101',
        task: {
          label: 'Peer Session',
          cmd: 'bash',
          args: ['-lc', 'echo peer'],
          cwd: '/tmp/peer-session',
          status: 'parked',
          branch: 'main',
        },
      },
      originInstanceId: source,
      currentOwnerInstanceId: source,
    }],
  });
  assert.equal(upsert.applied, 1);
  const task = db.getStartupTask('peer-session-101', { includeParked: true, includeRemoteOwned: true });
  assert.equal(task.label, 'Peer Session');
  assert.equal(task.status, 'parked');
  assert.equal(task.branch, 'main');

  const del = db.applySyncEntries({
    sourceInstanceId: source,
    entries: [{
      seq: 102,
      operationId: 'session-peer-delete-102',
      entityType: 'ctm_session',
      entityId: 'peer-session-101',
      op: 'delete',
      payload: { sessionId: 'peer-session-101' },
      originInstanceId: source,
      currentOwnerInstanceId: source,
    }],
  });
  assert.equal(del.applied, 1);
  assert.equal(db.getStartupTask('peer-session-101', { includeParked: true }), null);
});

test('autoTagAllPrompts produces prompt sync events for changed rows', () => {
  const previousPeers = process.env.CTM_SYNC_PEERS;
  const previousPrompts = process.env.CTM_SYNC_PROMPTS_ENABLED;
  process.env.CTM_SYNC_PEERS = SYNC_PEERS;
  process.env.CTM_SYNC_PROMPTS_ENABLED = '1';
  try {
    const promptId = db.createPrompt({ title: 'Auto tag prompt', content: 'React component state rendering' });
    const before = db.getHostedSyncSchemaStatus().outbox.lastOutboundSeq;
    const result = db.autoTagAllPrompts();
    assert.ok(result.updated >= 1);
    const entries = db.listSyncOutbox({ afterSeq: before, includeDelivered: true });
    assert.ok(entries.some((entry) => entry.entityType === 'prompt' && entry.entityId === String(promptId) && entry.payload.prompt.domain_tags));
  } finally {
    if (previousPeers == null) delete process.env.CTM_SYNC_PEERS; else process.env.CTM_SYNC_PEERS = previousPeers;
    if (previousPrompts == null) delete process.env.CTM_SYNC_PROMPTS_ENABLED; else process.env.CTM_SYNC_PROMPTS_ENABLED = previousPrompts;
  }
});

test('sync outbox producer failure rolls back prompt domain writes', () => {
  const previousPeers = process.env.CTM_SYNC_PEERS;
  const previousPrompts = process.env.CTM_SYNC_PROMPTS_ENABLED;
  const previousThrow = process.env.CTM_SYNC_OUTBOX_TEST_THROW;
  process.env.CTM_SYNC_PEERS = SYNC_PEERS;
  process.env.CTM_SYNC_PROMPTS_ENABLED = '1';
  process.env.CTM_SYNC_OUTBOX_TEST_THROW = '1';
  try {
    const before = db.dbFor('prompts').prepare('SELECT COUNT(*) AS n FROM prompts').get().n;
    assert.throws(
      () => db.createPrompt({ title: 'Rollback prompt', content: 'should not persist' }),
      /sync_outbox_test_throw/
    );
    const after = db.dbFor('prompts').prepare('SELECT COUNT(*) AS n FROM prompts').get().n;
    assert.equal(after, before);
    assert.equal(
      db.dbFor('prompts').prepare("SELECT COUNT(*) AS n FROM prompts WHERE title = 'Rollback prompt'").get().n,
      0
    );
  } finally {
    if (previousPeers == null) delete process.env.CTM_SYNC_PEERS; else process.env.CTM_SYNC_PEERS = previousPeers;
    if (previousPrompts == null) delete process.env.CTM_SYNC_PROMPTS_ENABLED; else process.env.CTM_SYNC_PROMPTS_ENABLED = previousPrompts;
    if (previousThrow == null) delete process.env.CTM_SYNC_OUTBOX_TEST_THROW; else process.env.CTM_SYNC_OUTBOX_TEST_THROW = previousThrow;
  }
});

test('hosted schema ensure is memoized after the first schema-touching call', () => {
  const handle = db.getDb();
  const originalExec = handle.exec;
  let ddlExecs = 0;
  handle.exec = function wrappedExec(sql) {
    if (String(sql || '').includes('CREATE TABLE IF NOT EXISTS instance_identity')) ddlExecs++;
    return originalExec.call(this, sql);
  };
  try {
    db.getOrCreateInstanceIdentity();
    const afterFirst = ddlExecs;
    db.getOrCreateInstanceIdentity();
    db.getHostedSyncSchemaStatus();
    assert.equal(ddlExecs, afterFirst);
  } finally {
    handle.exec = originalExec;
  }
});

test('sync outbox reconciliation repairs local rows missing producer events', () => {
  const previousPeers = process.env.CTM_SYNC_PEERS;
  const previousPrompts = process.env.CTM_SYNC_PROMPTS_ENABLED;
  const previousFolders = process.env.CTM_SYNC_FOLDERS_ENABLED;
  const previousSettings = process.env.CTM_SYNC_SETTINGS_ENABLED;
  delete process.env.CTM_SYNC_PEERS;
  try {
    const beforeSeq = db.getHostedSyncSchemaStatus().outbox.lastOutboundSeq;
    const folderId = db.createFolder({ name: 'Reconcile folder' });
    const promptId = db.createPrompt({ title: 'Reconcile prompt', content: 'repair me', folder_id: folderId });
    db.setSetting('sync.reconcile.test', { enabled: true });

    process.env.CTM_SYNC_PEERS = SYNC_PEERS;
    process.env.CTM_SYNC_PROMPTS_ENABLED = '1';
    process.env.CTM_SYNC_FOLDERS_ENABLED = '1';
    process.env.CTM_SYNC_SETTINGS_ENABLED = '1';
    const repaired = db.reconcileSyncOutbox({ limit: 20 });
    assert.equal(repaired.ok, true);
    assert.equal(repaired.repaired >= 3, true);

    const entries = db.listSyncOutbox({ afterSeq: beforeSeq, includeDelivered: true });
    assert.ok(entries.some((entry) => entry.entityType === 'folder' && entry.entityId === String(folderId)));
    assert.ok(entries.some((entry) => entry.entityType === 'prompt' && entry.entityId === String(promptId)));
    assert.ok(entries.some((entry) => entry.entityType === 'setting' && entry.entityId === 'sync.reconcile.test'));
  } finally {
    if (previousPeers == null) delete process.env.CTM_SYNC_PEERS; else process.env.CTM_SYNC_PEERS = previousPeers;
    if (previousPrompts == null) delete process.env.CTM_SYNC_PROMPTS_ENABLED; else process.env.CTM_SYNC_PROMPTS_ENABLED = previousPrompts;
    if (previousFolders == null) delete process.env.CTM_SYNC_FOLDERS_ENABLED; else process.env.CTM_SYNC_FOLDERS_ENABLED = previousFolders;
    if (previousSettings == null) delete process.env.CTM_SYNC_SETTINGS_ENABLED; else process.env.CTM_SYNC_SETTINGS_ENABLED = previousSettings;
  }
});

test('sync apply can enforce per-source sequence continuity', () => {
  const result = db.applySyncEntries({
    sourceInstanceId: 'gap-peer',
    enforceContinuity: true,
    entries: [{ seq: 3, operationId: 'gap-op-3', entityType: 'prompt', entityId: 'p3', op: 'upsert' }],
  });
  assert.equal(result.ok, false);
  assert.equal(result.conflict.reason, 'sync_gap');
  assert.equal(db.getHostedSyncSchemaStatus().outbox.conflictCount > 0, true);
});

test('sync apply rejects self-peers and embedded source spoofing', () => {
  assert.throws(
    () => db.applySyncEntries({
      sourceInstanceId: db.getCurrentHostedInstanceId(),
      entries: [{ seq: 1, operationId: 'self-apply-1', entityType: 'prompt', entityId: 'self-prompt', op: 'upsert' }],
    }),
    /sync_self_apply_rejected/
  );

  const source = 'trusted-source';
  const result = db.applySyncEntries({
    sourceInstanceId: source,
    entries: [{
      seq: 1,
      operationId: 'spoofed-source-1',
      sourceInstanceId: 'other-source',
      entityType: 'prompt',
      entityId: 'spoofed-prompt',
      op: 'upsert',
    }],
  });
  assert.equal(result.ok, false);
  assert.equal(result.applied, 0);
  assert.equal(result.conflict.reason, 'source_instance_mismatch');
  assert.deepEqual(result.results, []);
  assert.equal(db.getSyncHighWaterMark(source), 0);
});

test('sync gap conflicts dedupe and explicit resync clears them', () => {
  const source = 'gap-dedupe-peer';
  const entry = { seq: 3, operationId: 'gap-dedupe-op-3', entityType: 'prompt', entityId: 'p3', op: 'upsert' };
  const first = db.applySyncEntries({ sourceInstanceId: source, enforceContinuity: true, entries: [entry] });
  const second = db.applySyncEntries({ sourceInstanceId: source, enforceContinuity: true, entries: [entry] });
  assert.equal(first.ok, false);
  assert.equal(second.ok, false);

  const conflicts = db.dbFor('sync_peer_conflicts').prepare(`
    SELECT *
    FROM sync_peer_conflicts
    WHERE source_instance_id = ? AND reason = 'sync_gap' AND status = 'open'
  `).all(source);
  assert.equal(conflicts.length, 1);
  assert.equal(conflicts[0].occurrences >= 2, true);
  assert.equal(db.getOpenSyncGapConflict(source).reason, 'sync_gap');

  db.dbFor('sync_hwm').prepare(`
    INSERT INTO sync_hwm (source_instance_id, last_seq, updated_at)
    VALUES (?, 2, datetime('now'))
    ON CONFLICT(source_instance_id) DO UPDATE SET last_seq = 2
  `).run(source);
  const resync = db.createSyncResyncSnapshot({ sourceInstanceId: source });
  assert.equal(resync.ok, true);
  assert.equal(resync.resetHwm, true);
  assert.equal(resync.resolvedConflictCount, 1);
  assert.equal(db.getOpenSyncGapConflict(source), null);
  assert.equal(db.getSyncHighWaterMark(source), 0);
});

test('sync snapshot apply converges after a pruned outbox gap', () => {
  const source = 'snapshot-peer';
  const gap = db.applySyncEntries({
    sourceInstanceId: source,
    enforceContinuity: true,
    entries: [{
      seq: 5,
      operationId: 'snapshot-gap-op-5',
      entityType: 'prompt',
      entityId: 'prompt-5',
      op: 'upsert',
      payload: { prompt: { id: 'prompt-5', title: 'Gap prompt', content: 'before snapshot' } },
      originInstanceId: source,
      currentOwnerInstanceId: source,
    }],
  });
  assert.equal(gap.ok, false);
  assert.equal(db.getSyncHighWaterMark(source), 0);

  const snapshot = db.applySyncSnapshot({
    sourceInstanceId: source,
    resetHwmTo: 10,
    entries: [{
      entityType: 'prompt',
      entityId: 'prompt-5',
      op: 'upsert',
      payload: { prompt: { id: 'prompt-5', title: 'Gap prompt', content: 'from snapshot' } },
      originInstanceId: source,
      currentOwnerInstanceId: source,
    }],
  });
  assert.equal(snapshot.ok, true);
  assert.equal(snapshot.applied, 1);
  assert.equal(db.getSyncHighWaterMark(source), 10);
  assert.equal(db.getOpenSyncGapConflict(source), null);

  const mapped = db.dbFor('sync_id_map').prepare(`
    SELECT local_entity_id FROM sync_id_map
    WHERE entity_type = 'prompt' AND origin_instance_id = ? AND origin_entity_id = 'prompt-5'
  `).get(source);
  assert.ok(mapped);
  assert.equal(
    db.dbFor('prompts').prepare('SELECT content FROM prompts WHERE id = ?').get(Number(mapped.local_entity_id)).content,
    'from snapshot'
  );

  const next = db.applySyncEntries({
    sourceInstanceId: source,
    enforceContinuity: true,
    entries: [{
      seq: 11,
      operationId: 'snapshot-next-op-11',
      entityType: 'prompt',
      entityId: 'prompt-5',
      op: 'upsert',
      payload: { prompt: { id: 'prompt-5', title: 'Gap prompt', content: 'after snapshot' } },
      originInstanceId: source,
      currentOwnerInstanceId: source,
    }],
  });
  assert.equal(next.ok, true);
  assert.equal(next.applied, 1);
  assert.equal(db.getSyncHighWaterMark(source), 11);
});

test('sync outbox retention waits for configured peer hwm', () => {
  const out = db.enqueueSyncOutbox({
    operationId: 'retention-op-1',
    entityType: 'prompt',
    entityId: 'retention-prompt',
    op: 'upsert',
    payload: { title: 'Retain me' },
  });
  db.markSyncOutboxDeliveredThrough(out.seq, { peerInstanceId: 'peer-retention' });
  db.dbFor('sync_outbox').prepare("UPDATE sync_outbox SET delivered_at = '2000-01-01 00:00:00' WHERE seq = ?").run(out.seq);

  const skipped = db.pruneSyncOutbox({ retentionDays: 1, peerInstanceIds: ['peer-retention', 'missing-peer'] });
  assert.equal(skipped.pruned, 0);
  assert.equal(skipped.skipped, 'peer_hwm_incomplete');

  const pruned = db.pruneSyncOutbox({ retentionDays: 1, peerInstanceIds: ['peer-retention'] });
  assert.equal(pruned.ok, true);
  assert.equal(pruned.pruned >= 1, true);
  assert.equal(
    db.dbFor('sync_outbox').prepare('SELECT COUNT(*) AS n FROM sync_outbox WHERE seq = ?').get(out.seq).n,
    0
  );
});

test('sync outbox retention uses the lagging consumer hwm and reconcile does not re-enqueue pruned unchanged rows', () => {
  const previousPeers = process.env.CTM_SYNC_PEERS;
  const previousPrompts = process.env.CTM_SYNC_PROMPTS_ENABLED;
  const previousTz = process.env.TZ;
  process.env.CTM_SYNC_PEERS = SYNC_PEERS;
  process.env.CTM_SYNC_PROMPTS_ENABLED = '1';
  process.env.TZ = 'America/Los_Angeles';
  try {
    const promptId = db.createPrompt({ title: 'Prune stable prompt', content: 'stable' });
    db.dbFor('sync_outbox_peer_hwm').prepare('DELETE FROM sync_outbox_peer_hwm').run();
    const entries = db.listSyncOutbox({ afterSeq: 0, includeDelivered: true })
      .filter((entry) => entry.entityType === 'prompt' && entry.entityId === String(promptId));
    assert.equal(entries.length >= 1, true);
    const seq = entries.at(-1).seq;
    db.markSyncOutboxDeliveredThrough(seq, { peerInstanceId: 'fast-consumer' });
    db.markSyncOutboxDeliveredThrough(seq - 1, { peerInstanceId: 'slow-consumer' });
    db.dbFor('sync_outbox').prepare("UPDATE sync_outbox SET delivered_at = '2000-01-01 00:00:00' WHERE seq <= ?").run(seq);

    const lagging = db.pruneSyncOutbox({ retentionDays: 1, peerInstanceIds: ['fast-consumer', 'slow-consumer'] });
    assert.equal(lagging.ok, true);
    assert.equal(
      db.dbFor('sync_outbox').prepare('SELECT COUNT(*) AS n FROM sync_outbox WHERE seq = ?').get(seq).n,
      1
    );

    db.markSyncOutboxDeliveredThrough(seq, { peerInstanceId: 'slow-consumer' });
    const pruned = db.pruneSyncOutbox({ retentionDays: 1, peerInstanceIds: ['fast-consumer', 'slow-consumer'] });
    assert.equal(pruned.pruned >= 1, true);
    const promptOutboxCount = () => db.dbFor('sync_outbox').prepare(
      "SELECT COUNT(*) AS n FROM sync_outbox WHERE entity_type = 'prompt' AND entity_id = ?"
    ).get(String(promptId)).n;
    assert.equal(promptOutboxCount(), 0);
    const repaired = db.reconcileSyncOutbox({ limit: 20 });
    assert.equal(repaired.rows.some((row) => row.entityType === 'prompt' && row.entityId === String(promptId)), false);
    assert.equal(promptOutboxCount(), 0);
  } finally {
    if (previousPeers == null) delete process.env.CTM_SYNC_PEERS; else process.env.CTM_SYNC_PEERS = previousPeers;
    if (previousPrompts == null) delete process.env.CTM_SYNC_PROMPTS_ENABLED; else process.env.CTM_SYNC_PROMPTS_ENABLED = previousPrompts;
    if (previousTz == null) delete process.env.TZ; else process.env.TZ = previousTz;
  }
});

test('settings applied from a peer do not ping-pong through reconcile', () => {
  const previousPeers = process.env.CTM_SYNC_PEERS;
  const previousSettings = process.env.CTM_SYNC_SETTINGS_ENABLED;
  process.env.CTM_SYNC_PEERS = SYNC_PEERS;
  process.env.CTM_SYNC_SETTINGS_ENABLED = '1';
  try {
    const source = 'settings-peer';
    const first = db.applySyncEntries({
      sourceInstanceId: source,
      entries: [{
        seq: 1,
        operationId: 'settings-peer-1',
        entityType: 'setting',
        entityId: 'settings.echo.test',
        op: 'upsert',
        payload: { key: 'settings.echo.test', value: { enabled: true } },
        originInstanceId: source,
        currentOwnerInstanceId: source,
      }],
    });
    assert.equal(first.applied, 1);
    const settingOutboxCount = () => db.dbFor('sync_outbox').prepare(
      "SELECT COUNT(*) AS n FROM sync_outbox WHERE entity_type = 'setting' AND entity_id = ?"
    ).get('settings.echo.test').n;
    const before = settingOutboxCount();
    const repaired = db.reconcileSyncOutbox({ limit: 20 });
    assert.equal(repaired.rows.some((row) => row.entityType === 'setting' && row.entityId === 'settings.echo.test'), false);
    assert.equal(settingOutboxCount(), before);

    const updatedAt = db.getDb().prepare('SELECT updated_at FROM settings WHERE key = ?').get('settings.echo.test').updated_at;
    const replay = db.applySyncEntries({
      sourceInstanceId: source,
      entries: [{
        seq: 2,
        operationId: 'settings-peer-2',
        entityType: 'setting',
        entityId: 'settings.echo.test',
        op: 'upsert',
        payload: { key: 'settings.echo.test', value: { enabled: true } },
        originInstanceId: source,
        currentOwnerInstanceId: source,
      }],
    });
    assert.equal(replay.results[0].unchanged, true);
    assert.equal(db.getDb().prepare('SELECT updated_at FROM settings WHERE key = ?').get('settings.echo.test').updated_at, updatedAt);
  } finally {
    if (previousPeers == null) delete process.env.CTM_SYNC_PEERS; else process.env.CTM_SYNC_PEERS = previousPeers;
    if (previousSettings == null) delete process.env.CTM_SYNC_SETTINGS_ENABLED; else process.env.CTM_SYNC_SETTINGS_ENABLED = previousSettings;
  }
});

test('parked startup tasks are hidden from restore until revived', () => {
  const id = 'parked-session-0001';
  db.addStartupTask(id, 'Park Me', 'bash', ['-lc', 'echo hi'], '/tmp/ctm-parked');
  assert.ok(db.getStartupTask(id));
  assert.ok(db.listStartupTasks().some((task) => task.session_id === id));

  const parked = db.markStartupTaskParked(id, { reason: 'test' });
  assert.equal(parked.status, 'parked');
  assert.equal(db.getStartupTask(id), null);
  assert.equal(db.listStartupTasks().some((task) => task.session_id === id), false);

  const revived = db.reviveStartupTask(id);
  assert.equal(revived.status, 'running');
  assert.ok(db.getStartupTask(id));
});

test('migration import verifies checksums and parks imported sessions', () => {
  const { createMigrationPack } = require('../lib/migration-pack');
  const pack = createMigrationPack({
    manifest: { instanceId: 'ctm-source', executionHost: { kind: 'hosted' } },
    workspaceBindings: [{ logicalId: 'tools', hostPath: '/srv/tools', hostInstanceId: 'ctm-source' }],
    startupTasks: [{
      sessionId: 'imported-session-0001',
      label: 'Imported',
      cmd: 'bash',
      args: ['-lc', 'echo imported'],
      cwd: '/tmp/imported-session',
      type: 'pty',
      workspaceLogicalId: 'tools',
      workspaceRelPath: 'repo',
    }],
  });

  const result = db.importHostedMigrationPack(pack, { targetInstanceId: 'ctm-target' });
  assert.equal(result.ok, true);
  assert.equal(result.imported.workspaceBindings, 1);
  assert.equal(result.imported.startupTasks, 1);

  const task = db.getStartupTask('imported-session-0001', { includeParked: true, includeRemoteOwned: true });
  assert.equal(task.status, 'parked');
  assert.equal(task.workspace_logical_id, 'tools');
  assert.equal(db.getStartupTask('imported-session-0001'), null);

  const binding = db.listHostedWorkspaceBindings('ctm-target').find((row) => row.logicalId === 'tools');
  assert.ok(binding);
  assert.equal(binding.hostPath, '/srv/tools');

  const tampered = JSON.parse(JSON.stringify(pack));
  tampered.sections.startupTasks[0].label = 'Tampered';
  assert.throws(
    () => db.importHostedMigrationPack(tampered, { targetInstanceId: 'ctm-target' }),
    (err) => err.code === 'INVALID_MIGRATION_PACK'
  );
});

test('hosted migration export includes a checksummed CTM sqlite snapshot member', () => {
  const metadataOnly = db.createHostedMigrationPack();
  assert.equal(metadataOnly.files.length, 0);

  const pack = db.createHostedMigrationPack({ includeDbSnapshots: true });
  assert.equal(pack.files.length >= 1, true);
  const ctmFile = pack.files.find((file) => file.kind === 'ctm-sqlite');
  assert.ok(ctmFile);
  assert.equal(ctmFile.relativePath, 'ctm/task-manager.db');

  const result = db.importHostedMigrationPack(pack, {
    targetInstanceId: 'ctm-target',
    metadataOnly: true,
  });
  assert.equal(result.ok, true);

  assert.throws(
    () => db.importHostedMigrationPack(pack, { targetInstanceId: 'ctm-target' }),
    (err) => err.code === 'MIGRATION_TARGET_RUNNING'
  );

  const staged = db.importHostedMigrationPack(pack, {
    targetInstanceId: 'ctm-target',
    allowRunningImport: true,
    incomingDir: path.join(tmpDir, 'incoming-test'),
  });
  assert.equal(staged.ok, true);
  assert.ok(staged.stagedFiles.some((file) => file.kind === 'ctm-sqlite' && fs.existsSync(file.path)));
});

test('accepted remote snapshot discard and same-SID recreation distinguish row lifetimes with equal scalar generations', () => {
  const storage = require('../lib/conversation-store-v2');
  const sid = 'history-lifetime-remote-reset';
  const peer = 'history-lifetime-remote-owner';
  const sourceId = `memda:${sid}`;
  const firehose = db.dbFor('conversation_session_generation_v2');
  const entry = (contentGeneration, operationId, label) => ({ seq: 1, operationId,
    entityType: 'ctm_session', entityId: sid, contentGeneration, op: 'upsert',
    payload: { sessionId: sid, contentGeneration, task: { label, status: 'parked' } },
    originInstanceId: peer, currentOwnerInstanceId: peer });
  const complete = (letters, size) => ({ snapshotComplete: true, snapshotSessionId: sid,
    items: letters.map((letter, index) => ({ stableKey: `${sid}:${letter}`, sessionId: sid,
      turnId: `${sid}:turn-${letter}`, kind: 'user_prompt', provenance: 'human', provider: 'memda',
      text: `Durable ${letter} text.`, model: null, createdAtMs: 1000 + letter.charCodeAt(0),
      positionKey: `0:${String(index).padStart(4, '0')}` })),
    cursor: { sourceId, provider: 'memda', sourceFingerprint: 'remote-reset-source',
      byteOffset: size, sourceSize: size, parserVersion: 2 }, nowMs: 10000 + size });
  const generation = () => firehose.prepare('SELECT * FROM conversation_session_generation_v2 WHERE session_id=?').get(sid);
  const epoch = () => firehose.prepare('SELECT epoch FROM conversation_store_epoch_v2 WHERE id=1').get().epoch;
  const seed = db.applySyncEntries({ sourceInstanceId: peer, entries: [entry(1, 'lifetime-seed-1', 'Before reset')] });
  assert.equal(seed.ok, true);
  assert.equal(seed.applied, 1);
  assert.notEqual(storage.commitConversationBatchV2(firehose, complete(['A', 'B'], 2)).result, 'noop');
  const before = generation();
  const epochBefore = epoch();
  assert.equal(before.generation, 2);
  assert.match(before.history_lifetime_id, /^[0-9a-f]{32}$/);
  assert.deepEqual(storage.readConversationItemsV2(firehose, { sessionId: sid }).map(row => row.text), ['Durable A text.', 'Durable B text.']);
  const reset = db.applySyncSnapshot({ sourceInstanceId: peer, resetHwmTo: 8,
    entries: [entry(2, 'lifetime-reset-2', 'After reset')] });
  assert.equal(reset.ok, true);
  assert.equal(reset.applied, 1);
  assert.equal(db.getStartupTask(sid, { includeParked: true, includeRemoteOwned: true }).label, 'After reset');
  assert.equal(generation(), undefined);
  assert.equal(epoch(), epochBefore);
  for (const table of ['conversation_text_items_v2', 'conversation_item_placement_v2', 'conversation_projection_outbox_v2']) {
    assert.equal(firehose.prepare(`SELECT count(*) AS n FROM ${table} WHERE session_id=?`).get(sid).n, 0);
  }
  assert.equal(storage.getConversationCursorV2(firehose, { sourceId, provider: 'memda' }).byteOffset, 2, 'source cursor survives the accepted discard');
  assert.notEqual(storage.commitConversationBatchV2(firehose, complete(['C', 'A', 'B'], 3)).result, 'noop');
  const after = generation();
  assert.equal(after.generation, before.generation);
  assert.match(after.history_lifetime_id, /^[0-9a-f]{32}$/);
  assert.notEqual(after.history_lifetime_id, before.history_lifetime_id);
  assert.equal(epoch(), epochBefore);
  assert.equal(db.getSyncHighWaterMark(peer), 8);
  assert.deepEqual(storage.readConversationItemsV2(firehose, { sessionId: sid }).map(row => [row.stableKey, row.text, row.positionKey]),
    ['C', 'A', 'B'].map((letter, index) => [`${sid}:${letter}`, `Durable ${letter} text.`, `0:${String(index).padStart(4, '0')}`]));
  const cursor = storage.getConversationCursorV2(firehose, { sourceId, provider: 'memda' });
  assert.equal(cursor.byteOffset, 3);
  assert.equal(cursor.sourceSize, 3);
  assert.equal(firehose.prepare('SELECT count(*) AS n FROM conversation_projection_outbox_v2 WHERE session_id=?').get(sid).n, 3);
});

// ---------------------------------------------------------------------------------------------
// The outbox cursor is PER PEER.
//
// `POST /api/sync/outbox/ack { throughSeq }` used to be taken at face value and applied to the
// single global `delivered_at` column, so (a) a bogus/stale through_seq marked rows delivered
// that do not exist, and (b) one consumer's ack hid rows from every other consumer — the pull
// worker and the push worker ack the same outbox. `sync_outbox_peer_hwm.last_served_seq`
// (written by a peer-identified `listSyncOutbox` read) is now the ceiling an identified peer's
// ack is clamped to, on top of MAX(seq).
// ---------------------------------------------------------------------------------------------

function peerHwmRow(peerInstanceId) {
  return db.dbFor('sync_outbox_peer_hwm')
    .prepare('SELECT * FROM sync_outbox_peer_hwm WHERE peer_instance_id = ?')
    .get(peerInstanceId);
}

function clearPeerHwm(...peerInstanceIds) {
  for (const peerInstanceId of peerInstanceIds) {
    db.dbFor('sync_outbox_peer_hwm').prepare('DELETE FROM sync_outbox_peer_hwm WHERE peer_instance_id = ?').run(peerInstanceId);
  }
}

test('an ack beyond MAX(seq) is clamped to MAX(seq) instead of inventing delivered rows', () => {
  const peerId = 'f4-clamp-peer';
  clearPeerHwm(peerId);

  const out = db.enqueueSyncOutbox({
    operationId: 'f4-clamp-op',
    entityType: 'prompt',
    entityId: 'f4-clamp-prompt',
    op: 'upsert',
    payload: { title: 'Clamp me' },
  });
  const maxSeq = Number(db.dbFor('sync_outbox').prepare('SELECT COALESCE(MAX(seq), 0) AS n FROM sync_outbox').get().n);

  db.markSyncOutboxDeliveredThrough(maxSeq + 100000, { peerInstanceId: peerId });
  assert.equal(db.getSyncOutboxDeliveredSeq(peerId), maxSeq, 'the peer cursor stops at MAX(seq)');

  assert.equal(db.markSyncOutboxDeliveredThrough(0) , 0, 'seq 0 is a no-op');
  assert.equal(db.markSyncOutboxDeliveredThrough(-10), 0, 'a negative seq is a no-op');
  assert.equal(db.getSyncOutboxDeliveredSeq(peerId), maxSeq);

  const row = peerHwmRow(peerId);
  assert.equal(row.last_delivered_seq, maxSeq);
  assert.equal(Number(row.last_served_seq || 0), 0, 'nothing was ever served to this peer');
  assert.equal(out.seq <= maxSeq, true);
});

test('an ack is additionally clamped to the highest seq actually SERVED to that peer', () => {
  const peerId = 'f4-served-peer';
  clearPeerHwm(peerId);

  const first = db.enqueueSyncOutbox({
    operationId: 'f4-served-op-1',
    entityType: 'prompt',
    entityId: 'f4-served-prompt-1',
    op: 'upsert',
    payload: { title: 'Served one' },
  });
  const second = db.enqueueSyncOutbox({
    operationId: 'f4-served-op-2',
    entityType: 'prompt',
    entityId: 'f4-served-prompt-2',
    op: 'upsert',
    payload: { title: 'Served two' },
  });
  assert.equal(first.seq < second.seq, true);

  // The read stays a read (it runs outside the db-owner worker); the caller — the push worker
  // before its POST, GET /api/sync/outbox after a peer-identified read — records what it served
  // through the owner mutation recordSyncOutboxServed.
  const served = db.listSyncOutbox({ afterSeq: first.seq - 1, limit: 1, includeDelivered: true, peerInstanceId: peerId });
  assert.equal(served.length, 1);
  assert.equal(served[0].seq, first.seq);
  assert.equal(peerHwmRow(peerId), undefined, 'a read never writes the peer row');
  db.recordSyncOutboxServed(peerId, first.seq);
  assert.equal(peerHwmRow(peerId).last_served_seq, first.seq, 'the served record lands on the peer row');

  // The peer acks further than it was ever given: the ack is clamped to what it was served.
  db.markSyncOutboxDeliveredThrough(second.seq + 1000, { peerInstanceId: peerId });
  assert.equal(db.getSyncOutboxDeliveredSeq(peerId), first.seq, 'an ack cannot claim rows this peer was never served');
  assert.equal(
    db.dbFor('sync_outbox').prepare("SELECT COUNT(*) AS n FROM sync_outbox WHERE seq = ? AND COALESCE(delivered_at, '') != ''").get(second.seq).n,
    0,
    'the unserved row is not marked delivered by another peer\'s read'
  );

  // A later, wider served record lifts the ceiling and the next ack goes through; it is
  // monotonic, so a narrower record afterwards cannot lower it.
  db.recordSyncOutboxServed(peerId, second.seq);
  db.recordSyncOutboxServed(peerId, first.seq);
  assert.equal(peerHwmRow(peerId).last_served_seq, second.seq, 'the served ceiling never moves backwards');
  db.markSyncOutboxDeliveredThrough(second.seq, { peerInstanceId: peerId });
  assert.equal(db.getSyncOutboxDeliveredSeq(peerId), second.seq);
});

test('a peer-identified read is never filtered by the global delivered_at column', () => {
  const ackedBy = 'f4-peer-a';
  const otherPeer = 'f4-other-peer';
  clearPeerHwm(ackedBy, otherPeer);

  const out = db.enqueueSyncOutbox({
    operationId: 'f4-peer-scoped-op',
    entityType: 'prompt',
    entityId: 'f4-peer-scoped-prompt',
    op: 'upsert',
    payload: { title: 'Shared row' },
  });

  // Peer A acks it; the global column flips to delivered.
  assert.equal(db.markSyncOutboxDeliveredThrough(out.seq, { peerInstanceId: ackedBy }) >= 1, true);
  assert.equal(db.getSyncOutboxDeliveredSeq(ackedBy), out.seq);
  assert.equal(db.getSyncOutboxDeliveredSeq(otherPeer), 0, 'cursors are per peer, not global');

  // The legacy un-identified read still honours delivered_at (the old contract is unchanged)...
  assert.equal(
    db.listSyncOutbox({ afterSeq: out.seq - 1 }).some((entry) => entry.seq === out.seq),
    false
  );
  // ...but a peer-identified read is served by that peer's own cursor, so the row acked by A is
  // still visible to B (this is the "one consumer's ack hides rows from another" defect).
  assert.equal(
    db.listSyncOutbox({ afterSeq: out.seq - 1, includeDelivered: false, peerInstanceId: otherPeer })
      .some((entry) => entry.seq === out.seq),
    true
  );
  assert.equal(
    db.listSyncOutbox({ afterSeq: out.seq, includeDelivered: true, peerInstanceId: otherPeer })
      .some((entry) => entry.seq === out.seq),
    false,
    'the peer cursor still advances past rows it already consumed'
  );

  clearPeerHwm(ackedBy, otherPeer);
});

// ---------------------------------------------------------------------------
// An entry that MATERIALISES NOTHING must not be silently swallowed.
// Before this, `applied` was `!duplicate`: an unknown entityType (or a known type with an
// unhandled op) returned {materialized:false, unsupported:true}, was counted applied, advanced
// sync_hwm and got pruned as delivered — permanent, silent data loss for anything this build
// does not understand. Now such an entry skips sync_hwm, is not counted applied, records a
// sync_peer_conflicts row (reason unsupported_entity), has its sync_applied receipt withdrawn
// so a retry RE-ATTEMPTS it, and stops the batch (ok:false) so the sender cannot ack past it.
// Duplicates are unchanged: applied:false, duplicate:true, HWM still advances.
// ---------------------------------------------------------------------------

function appliedReceiptCount(sourceInstanceId) {
  return db.dbFor('sync_applied').prepare(
    'SELECT COUNT(*) AS n FROM sync_applied WHERE source_instance_id = ?'
  ).get(sourceInstanceId).n;
}

function conflicts(sourceInstanceId, reason) {
  return db.dbFor('sync_peer_conflicts').prepare(
    'SELECT * FROM sync_peer_conflicts WHERE source_instance_id = ? AND reason = ? ORDER BY id'
  ).all(sourceInstanceId, reason);
}

test('an unknown entity type is not applied, does not advance sync_hwm, and records unsupported_entity', () => {
  const source = 'f2-unknown-peer';
  const result = db.applySyncEntries({
    sourceInstanceId: source,
    entries: [{
      seq: 1,
      operationId: 'f2-unknown-op-1',
      entityType: 'reaction',
      entityId: 'reaction-1',
      op: 'upsert',
      payload: { emoji: 'x' },
      originInstanceId: source,
      currentOwnerInstanceId: source,
    }],
  });

  // Every entry failed -> the batch is not ok (the rule is that a rejected batch must never be
  // indistinguishable from success; a caller that ignored the status would still see ok:false).
  assert.equal(result.ok, false);
  assert.equal(result.applied, 0);
  assert.equal(result.results[0].applied, false, 'an entry that materialised nothing must not be counted applied');
  assert.equal(result.results[0].failed, true);
  assert.equal(result.results[0].unsupported, true);
  assert.equal(db.getSyncHighWaterMark(source), 0, 'the sender must retry from the same offset');
  assert.equal(appliedReceiptCount(source), 0, 'the sync_applied receipt is withdrawn so a retry re-attempts');

  const rows = conflicts(source, 'unsupported_entity');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, 'open');
  assert.match(rows[0].conflict_key, /unsupported_entity:/);
});

test('a known entity type with an unhandled op is refused the same way', () => {
  const source = 'f2-unhandled-op-peer';
  const result = db.applySyncEntries({
    sourceInstanceId: source,
    entries: [{
      seq: 1,
      operationId: 'f2-unhandled-op-1',
      entityType: 'ctm_session',
      entityId: 'f2-unhandled-session',
      op: 'frobnicate',
      payload: { sessionId: 'f2-unhandled-session' },
      originInstanceId: source,
      currentOwnerInstanceId: source,
    }],
  });

  assert.equal(result.ok, false);
  assert.equal(result.results[0].applied, false);
  assert.equal(result.results[0].unsupported, true);
  assert.equal(db.getSyncHighWaterMark(source), 0);
  assert.equal(conflicts(source, 'unsupported_entity').length, 1);
});

test('a mixed batch stops at the first unsupported entry — ok:false, nothing after it applies, the HWM stops below it', () => {
  const source = 'f2-mixed-peer';
  const result = db.applySyncEntries({
    sourceInstanceId: source,
    entries: [{
      seq: 1,
      operationId: 'f2-mixed-1',
      entityType: 'folder',
      entityId: 'f2-mixed-folder',
      op: 'upsert',
      payload: { folder: { id: 'f2-mixed-folder', name: 'Fine' } },
      originInstanceId: source,
      currentOwnerInstanceId: source,
    }, {
      seq: 2,
      operationId: 'f2-mixed-2',
      entityType: 'reaction',
      entityId: 'f2-mixed-reaction',
      op: 'upsert',
      payload: {},
      originInstanceId: source,
      currentOwnerInstanceId: source,
    }, {
      seq: 3,
      operationId: 'f2-mixed-3',
      entityType: 'folder',
      entityId: 'f2-mixed-folder-2',
      op: 'upsert',
      payload: { folder: { id: 'f2-mixed-folder-2', name: 'Also fine' } },
      originInstanceId: source,
      currentOwnerInstanceId: source,
    }],
  });

  // A sender acks a whole batch on ok:true, so a mixed batch answered ok:true would lose the
  // unsupported entry for good. The batch stops at the hole instead.
  assert.equal(result.ok, false, 'any unsupported entry makes the batch a conflict');
  assert.equal(result.conflict.reason, 'unsupported_entity');
  assert.equal(result.conflict.seq, 2);
  assert.equal(result.conflict.entityType, 'reaction');
  assert.equal(result.applied, 1);
  assert.equal(result.skipped, 2, 'the failed entry and everything after it count as skipped');
  assert.deepEqual(result.results.map((row) => row.applied), [true, false], 'seq 3 was never attempted');
  assert.equal(result.results[1].failed, true, 'the unsupported entry is flagged per-entry');
  assert.equal(result.results[1].duplicate, false);
  assert.equal(db.getSyncHighWaterMark(source), 1, 'the HWM stops below the hole');
  assert.equal(conflicts(source, 'unsupported_entity').length, 1);
  assert.equal(
    db.dbFor('folders').prepare('SELECT COUNT(*) AS n FROM folders WHERE id = ?').get('f2-mixed-folder-2').n,
    0,
    'the entry after the hole is not materialised',
  );
});

test('a retried unsupported entry is re-attempted instead of short-circuiting as a duplicate', () => {
  const source = 'f2-retry-peer';
  const entry = {
    seq: 1,
    operationId: 'f2-retry-1',
    entityType: 'reaction',
    entityId: 'f2-retry-reaction',
    op: 'upsert',
    payload: {},
    originInstanceId: source,
    currentOwnerInstanceId: source,
  };

  const first = db.applySyncEntries({ sourceInstanceId: source, entries: [entry] });
  const second = db.applySyncEntries({ sourceInstanceId: source, entries: [entry] });

  assert.equal(first.results[0].duplicate, false);
  assert.equal(second.results[0].duplicate, false, 'a withdrawn receipt must not make the retry a no-op duplicate');
  assert.equal(second.results[0].failed, true);
  assert.equal(db.getSyncHighWaterMark(source), 0);
  const rows = conflicts(source, 'unsupported_entity');
  assert.equal(rows.length, 1, 'the open conflict row is deduped by its conflict_key');
  assert.equal(rows[0].occurrences, 2, 'the retry is counted so the operator sees a stuck peer');
});

test('an already-applied duplicate stays applied:false/duplicate:true and still advances the HWM', () => {
  const source = 'f2-duplicate-peer';
  const entry = {
    seq: 1,
    operationId: 'f2-duplicate-1',
    entityType: 'folder',
    entityId: 'f2-duplicate-folder',
    op: 'upsert',
    payload: { folder: { id: 'f2-duplicate-folder', name: 'Once' } },
    originInstanceId: source,
    currentOwnerInstanceId: source,
  };

  const first = db.applySyncEntries({ sourceInstanceId: source, entries: [entry] });
  const replay = db.applySyncEntries({ sourceInstanceId: source, entries: [entry] });

  assert.equal(first.results[0].applied, true);
  assert.equal(replay.ok, true);
  assert.equal(replay.applied, 0);
  assert.equal(replay.results[0].applied, false);
  assert.equal(replay.results[0].duplicate, true);
  assert.equal(replay.results[0].failed, false, 'a duplicate is not a failure');
  assert.equal(db.getSyncHighWaterMark(source), 1, 'duplicates keep advancing the HWM exactly as before');
  assert.equal(appliedReceiptCount(source), 1);
  assert.equal(conflicts(source, 'unsupported_entity').length, 0);
});

// ---------------------------------------------------------------------------
// The ownership half of the same defect class as
// skippedRemoteOwnerComplete. An op:'upsert' for a ctm_session this host OWNS, arriving from a
// peer that names a DIFFERENT owner, used to be applied: startup_tasks flipped to
// status='parked' / park_reason='remote-mirror' / current_owner_instance_id=<peer> while the
// local PTY kept running. Ownership only leaves a host through the explicit transfer path.
// The fence: existing row owned locally + incoming owner is another instance +
// the write came from a peer -> refuse the write, return {materialized:false,
// skippedLocallyOwnedUpsert:true}, and record an ownership_conflict row.
// ---------------------------------------------------------------------------

const PEER = 'ctm-f3-remote-peer';

function seedOwnedSession(sessionId, { label = 'Locally owned' } = {}) {
  db.dbFor('startup_tasks').prepare(`
    INSERT INTO startup_tasks (
      ctm_session_id, label, cmd, args, cwd, status,
      origin_instance_id, current_owner_instance_id, content_generation
    ) VALUES (?, ?, '/bin/cat', '[]', '/tmp', 'running', ?, ?, 1)
    ON CONFLICT(ctm_session_id) DO UPDATE SET
      label = excluded.label,
      status = excluded.status,
      origin_instance_id = excluded.origin_instance_id,
      current_owner_instance_id = excluded.current_owner_instance_id,
      content_generation = excluded.content_generation
  `).run(sessionId, label, db.getCurrentHostedInstanceId(), db.getCurrentHostedInstanceId());
}

function readSession(sessionId) {
  return db.dbFor('startup_tasks').prepare(
    'SELECT * FROM startup_tasks WHERE ctm_session_id = ?'
  ).get(sessionId);
}

function ownershipConflicts(sourceInstanceId) {
  return db.dbFor('sync_peer_conflicts').prepare(
    "SELECT * FROM sync_peer_conflicts WHERE source_instance_id = ? AND reason = 'ownership_conflict' ORDER BY id"
  ).all(sourceInstanceId);
}

test('a peer upsert naming another owner for a locally-owned ctm_session is refused without a write', () => {
  const sessionId = 'f3-owned-session';
  seedOwnedSession(sessionId, { label: 'Locally owned' });

  const result = db.applySyncEntries({
    sourceInstanceId: PEER,
    entries: [{
      seq: 1,
      operationId: 'f3-owned-upsert',
      entityType: 'ctm_session',
      entityId: sessionId,
      op: 'upsert',
      contentGeneration: 1,
      payload: {
        sessionId,
        contentGeneration: 1,
        task: { label: 'Peer hijack attempt', status: 'parked' },
      },
      originInstanceId: PEER,
      currentOwnerInstanceId: PEER,
    }],
  });

  const row = result.results[0];
  assert.equal(row.materialized, false);
  assert.equal(row.skippedLocallyOwnedUpsert, true, 'the refusal is reported per entry');
  assert.equal(row.localEntityId, sessionId, 'the mapping is still recorded so the peer sees one entity');

  const stored = readSession(sessionId);
  assert.equal(stored.label, 'Locally owned', 'the local row must not be overwritten');
  assert.equal(stored.status, 'running', 'a running local session must not be flipped to parked');
  assert.equal(stored.current_owner_instance_id, db.getCurrentHostedInstanceId(), 'ownership must not move');
  assert.notEqual(stored.park_reason || '', 'remote-mirror');

  const conflicts = ownershipConflicts(PEER);
  assert.equal(conflicts.length, 1);
  assert.equal(conflicts[0].status, 'open');
  assert.match(conflicts[0].conflict_key, /^ownership_conflict:ctm_session:/);
  const detail = JSON.parse(conflicts[0].detail);
  assert.equal(detail.incomingOwnerInstanceId, PEER);
  assert.equal(detail.localInstanceId, db.getCurrentHostedInstanceId());
});

test('the same upsert naming THIS instance as owner still applies (only foreign ownership is fenced)', () => {
  const sessionId = 'f3-owned-session-merge';
  seedOwnedSession(sessionId, { label: 'Before merge' });

  const result = db.applySyncEntries({
    sourceInstanceId: PEER,
    entries: [{
      seq: 1,
      operationId: 'f3-local-owner-upsert',
      entityType: 'ctm_session',
      entityId: sessionId,
      op: 'upsert',
      contentGeneration: 1,
      payload: {
        sessionId,
        contentGeneration: 1,
        task: { label: 'Merged by the owner', status: 'running' },
      },
      originInstanceId: PEER,
      currentOwnerInstanceId: db.getCurrentHostedInstanceId(),
    }],
  });

  assert.equal(result.results[0].materialized, true);
  assert.equal(result.results[0].skippedLocallyOwnedUpsert, undefined);
  assert.equal(readSession(sessionId).label, 'Merged by the owner');
  assert.equal(readSession(sessionId).current_owner_instance_id, db.getCurrentHostedInstanceId());
  assert.equal(ownershipConflicts(PEER).length, 1, 'the earlier test\'s conflict is the only one');
});

test('an upsert for a session this host does NOT own is still mirrored as a parked remote row', () => {
  const sessionId = 'f3-foreign-session';

  const result = db.applySyncEntries({
    sourceInstanceId: PEER,
    entries: [{
      seq: 1,
      operationId: 'f3-foreign-upsert',
      entityType: 'ctm_session',
      entityId: sessionId,
      op: 'upsert',
      contentGeneration: 1,
      payload: {
        sessionId,
        contentGeneration: 1,
        task: { label: 'Lives on the peer', status: 'running' },
      },
      originInstanceId: PEER,
      currentOwnerInstanceId: PEER,
    }],
  });

  assert.equal(result.results[0].materialized, true);
  const stored = readSession(sessionId);
  assert.equal(stored.label, 'Lives on the peer');
  assert.equal(stored.status, 'parked', 'a peer-owned row mirrors as parked, never running');
  assert.equal(stored.park_reason, 'remote-mirror');
  assert.equal(stored.current_owner_instance_id, PEER);
  assert.equal(ownershipConflicts(PEER).length, 1, 'no new ownership conflict for a genuinely foreign row');
});

// ---------------------------------------------------------------------------
// the transcript-file copy between machines is REMOVED. Nothing ships a transcript file, a transcript
// chunk or a transcript manifest any more. These tests replace the producer/consumer suite: the
// producer is GONE, an older peer's entry is ACKNOWLEDGED and dropped, and no
// `sync_transcript_replicas` row is ever recorded.
// ---------------------------------------------------------------------------

function inboxPartPath(agentSessionId) {
  return path.join(path.dirname(db.getDbPath()), 'sync-inbox', `${agentSessionId}.part`);
}

// agent_sessions.ctm_session_id is a real FK to ctm_sessions.id, so a session that must exist before an
// identity row is seeded needs its row first.
function seedCtmSession(sessionId, { provider = 'claude', cwd = '/tmp' } = {}) {
  db.dbFor('ctm_sessions').prepare(`
    INSERT INTO ctm_sessions (id, provider, cwd, origin_instance_id, current_owner_instance_id, updated_at)
    VALUES (?, ?, ?, ?, ?, datetime('now'))
    ON CONFLICT(id) DO UPDATE SET cwd = excluded.cwd, updated_at = datetime('now')
  `).run(sessionId, provider, cwd, db.getCurrentHostedInstanceId(), db.getCurrentHostedInstanceId());
}

function replicaRows(agentSessionId) {
  return db.dbFor('sync_transcript_replicas')
    .prepare('SELECT * FROM sync_transcript_replicas WHERE agent_session_id = ?').all(agentSessionId);
}

// A fake claude transcript: a session_meta line plus a couple of turns. The real `claude` CLI is never
// launched anywhere in this suite.
function writeFakeClaudeJsonl(filePath) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, [
    JSON.stringify({ type: 'session_meta', sessionId: 'wp7-fake', timestamp: '2026-10-18T07:08:09.000Z' }),
    JSON.stringify({ type: 'user', message: { role: 'user', content: 'hello' } }),
    JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: 'hi' } }),
    '',
  ].join('\n'));
}

// Let any fire-and-forget producer the OLD path started run to completion before a negative assertion:
// pump the event loop until the outbox row count stops changing. Bounded by `waitFor`'s own timeout —
// never an open sleep, and never a fixed count.
async function awaitOutboxQuiet() {
  let last = -1;
  await waitFor(() => {
    const n = db.listSyncOutbox({ afterSeq: 0, includeDelivered: true }).length;
    const stable = n === last;
    last = n;
    return stable;
  }, { label: 'sync outbox quiescent', intervalMs: 10 });
}

function transcriptEntriesAfter(seq) {
  return db.listSyncOutbox({ afterSeq: seq, includeDelivered: true })
    .filter((entry) => entry.entityType === 'transcript_file' || entry.entityType === 'transcript_manifest');
}

test('exiting or parking a session on a peered box enqueues ZERO transcript entities', async () => {
  const previousPeers = process.env.CTM_SYNC_PEERS;
  const previousHome = process.env.HOME;
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-wp7-home-producer-'));
  process.env.CTM_SYNC_PEERS = SYNC_PEERS;
  process.env.HOME = fakeHome;
  const exitedSession = 'wp7-producer-exited';
  const parkedSession = 'wp7-producer-parked';
  try {
    for (const sessionId of [exitedSession, parkedSession]) {
      const agentSessionId = `${sessionId}-agent`;
      const jsonlPath = path.join(fakeHome, '.claude', 'projects', '-tmp-wp7-producer', `${agentSessionId}.jsonl`);
      writeFakeClaudeJsonl(jsonlPath);
      seedCtmSession(sessionId, { cwd: tmpDir });
      db.addStartupTask(sessionId, 'Producer', 'bash', ['-lc', 'sleep 1'], tmpDir);
      db.updateStartupTaskAgentSession(sessionId, agentSessionId, tmpDir, ['claude', '--resume']);
      db.upsertAgentSessionIdentity(agentSessionId, { ctmSessionId: sessionId, provider: 'claude', jsonlPath });
      db.dbFor('transcript_files').prepare(`
        INSERT INTO transcript_files (jsonl_path, agent_session_id, ctm_session_id, provider, size, updated_at)
        VALUES (?, ?, ?, 'claude', ?, datetime('now'))
        ON CONFLICT(jsonl_path) DO UPDATE SET size = excluded.size, updated_at = datetime('now')
      `).run(jsonlPath, agentSessionId, sessionId, fs.statSync(jsonlPath).size);
    }

    const before = db.getHostedSyncSchemaStatus().outbox.lastOutboundSeq;
    // A heartbeat is not a stop, and neither STOPPED transition ships a transcript any more.
    db.heartbeatStartupTasks([exitedSession, parkedSession]);
    db.markStartupTaskExited(exitedSession);
    db.markStartupTaskParked(parkedSession, { reason: 'wp7' });
    await awaitOutboxQuiet();

    assert.deepEqual(transcriptEntriesAfter(before), [],
      'exiting and parking enqueue ZERO transcript entities');
    // The local transcript file on THIS box is never deleted by code.
    for (const sessionId of [exitedSession, parkedSession]) {
      const jsonlPath = path.join(fakeHome, '.claude', 'projects', '-tmp-wp7-producer', `${sessionId}-agent.jsonl`);
      assert.equal(fs.existsSync(jsonlPath), true, 'a local transcript file is never unlinked');
    }
  } finally {
    if (previousPeers === undefined) delete process.env.CTM_SYNC_PEERS; else process.env.CTM_SYNC_PEERS = previousPeers;
    if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
    fs.rmSync(fakeHome, { recursive: true, force: true });
  }
});

test('a legacy transcript_file / transcript_manifest batch is acknowledged and writes no file, row or .part', () => {
  const previousHome = process.env.HOME;
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-wp7-home-ack-'));
  process.env.HOME = fakeHome;
  const peer = 'ctm-wp7-peer-ack';
  const agentSessionId = 'wp7-agent-ack';
  const ctmSessionId = 'wp7-session-ack';
  const originCwd = '/tmp/wp7-origin-ack';
  seedCtmSession(ctmSessionId, { cwd: originCwd });
  try {
    const sha256 = 'ab'.repeat(32);
    const result = db.applySyncEntries({
      sourceInstanceId: peer,
      entries: [
        {
          seq: 1,
          operationId: 'wp7-ack-file',
          entityType: 'transcript_file',
          entityId: agentSessionId,
          op: 'upsert',
          payload: { agentSessionId, ctmSessionId, provider: 'claude', originCwd, jsonlPath: '/origin/wp7.jsonl', bytes: 10, sha256 },
          originInstanceId: peer,
          currentOwnerInstanceId: peer,
        },
        {
          seq: 2,
          operationId: 'wp7-ack-manifest',
          entityType: 'transcript_manifest',
          entityId: agentSessionId,
          op: 'upsert',
          payload: { agentSessionId, ctmSessionId, provider: 'claude', originCwd, bytes: 10, sha256, chunkBytes: 10, chunks: [{ offset: 0, length: 10, sha256 }] },
          originInstanceId: peer,
          currentOwnerInstanceId: peer,
        },
      ],
    });

    assert.equal(result.ok, true, "an older peer's batch is ACKNOWLEDGED, never refused");
    assert.equal(result.applied, 2, 'both entries are acknowledged so the older peer\'s outbox drains');
    for (const row of result.results) {
      assert.equal(row.applied, true, `${row.entityType} is acknowledged`);
      assert.equal(row.materialized, false, `${row.entityType} writes nothing`);
      assert.equal(row.retired, 'transcript_copy_removed', 'the retired answer names the removal');
    }
    // No file, no `.part`, no identity row and no replica row.
    assert.equal(fs.existsSync(inboxPartPath(agentSessionId)), false, 'no sync-inbox part file is left behind');
    assert.equal(fs.existsSync(path.join(fakeHome, '.claude', 'projects')), false, 'no transcript file is written');
    assert.equal(
      db.dbFor('agent_sessions').prepare('SELECT COUNT(*) AS n FROM agent_sessions WHERE agent_session_id = ?').get(agentSessionId).n,
      0,
      'no agent_sessions row is created',
    );
    assert.deepEqual(replicaRows(agentSessionId), [], 'no sync_transcript_replicas row is recorded');
  } finally {
    if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
    fs.rmSync(fakeHome, { recursive: true, force: true });
  }
});

test('no producer exists to enqueue a transcript entity, and the retired consumer never deletes a file', () => {
  // The planner/producer module is emptied: the only exports left are the two path helpers with a live
  // importer plus the read-only cleanups.
  const syncTranscriptFile = require('../lib/sync-transcript-file');
  for (const name of ['enqueueTranscriptFiles', 'planTranscriptFile', 'planTranscript', 'pushTranscript', 'transcriptWantsFor', 'applyTranscript', 'transcriptFileRows']) {
    for (const key of Object.keys(syncTranscriptFile)) {
      assert.equal(key.includes(name), false, `${key} is not a producer export any more`);
    }
  }
  assert.equal(typeof syncTranscriptFile.transcriptTargetPath, 'function');
  assert.equal(typeof syncTranscriptFile.resolvePeerCwd, 'function');
  assert.equal(typeof syncTranscriptFile.retireTranscriptCopyConflicts, 'function');
  assert.equal(typeof syncTranscriptFile.listSyncInboxPartialFiles, 'function');
});
