'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const brain = require('../brain');
const {
  computeHostFingerprint,
  ensureHostIdentity,
} = require('@memda/shared/host-identity');

let tempDirs = [];

function tempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function initBrain(dir) {
  brain.initDb(path.join(dir, 'brain.db'));
}

function memory(sourceId, content = 'hello from an external source') {
  return {
    source: 'slack',
    source_id: sourceId,
    memory_type: 'conversation',
    content,
    timestamp: new Date().toISOString(),
  };
}

describe('Memda local/remote state ownership', () => {
  beforeEach(() => {
    brain.configureResponderMode('active', { source: 'test', reason: 'reset' });
  });

  afterEach(() => {
    try { brain.closeDb(true); } catch {}
    for (const dir of tempDirs) {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
    }
    tempDirs = [];
    brain.configureResponderMode('active', { source: 'test', reason: 'reset' });
  });

  it('enforces external source identity with a DB unique index', () => {
    const dir = tempDir('memda-source-unique-');
    initBrain(dir);
    const first = brain.insertMemory(memory('message-1', 'first copy'));
    const second = brain.insertMemory(memory('message-1', 'duplicate copy'));
    assert.ok(first.id);
    assert.equal(second, null);
    assert.equal(
      brain.getDb().prepare("SELECT count(*) AS c FROM memories WHERE source = 'slack' AND source_id = 'message-1'").get().c,
      1
    );
    const idx = brain.getDb().prepare("PRAGMA index_list('memories')").all()
      .find((row) => row.name === 'idx_memories_source_unique');
    assert.ok(idx);
    assert.equal(idx.unique, 1);
  });

  it('repairs duplicate external source rows before creating the unique index', () => {
    const dir = tempDir('memda-source-repair-');
    initBrain(dir);
    const d = brain.getDb();
    d.prepare('DROP INDEX IF EXISTS idx_memories_source_unique').run();
    d.prepare(`
      INSERT INTO memories (id, source, source_id, memory_type, content, timestamp)
      VALUES (?, 'slack', 'duped-message', 'conversation', ?, ?)
    `).run('dup-a', 'first duplicate', new Date().toISOString());
    d.prepare(`
      INSERT INTO memories (id, source, source_id, memory_type, content, timestamp)
      VALUES (?, 'slack', 'duped-message', 'conversation', ?, ?)
    `).run('dup-b', 'second duplicate', new Date().toISOString());
    d.pragma('wal_checkpoint(TRUNCATE)');
    brain.closeDb(true);

    initBrain(dir);
    assert.equal(
      brain.getDb().prepare("SELECT count(*) AS c FROM memories WHERE source = 'slack' AND source_id = 'duped-message'").get().c,
      1
    );
    const idx = brain.getDb().prepare("PRAGMA index_list('memories')").all()
      .find((row) => row.name === 'idx_memories_source_unique');
    assert.ok(idx);
    assert.equal(idx.unique, 1);
  });

  it('observer mode refuses inbound and outbound side-effect claims without writing ledgers', () => {
    const dir = tempDir('memda-observer-');
    initBrain(dir);
    brain.configureResponderMode('observer', { source: 'test', reason: 'clone_detected' });

    const inbound = brain.claimChannelMessageEvent({
      channel: 'slack',
      conversationId: 'D123',
      messageId: '1720000000.000001',
    });
    assert.equal(inbound.claimed, false);
    assert.equal(inbound.code, 'RESPONDER_OBSERVER');

    const outbound = brain.claimOutboundSend({
      channel: 'slack',
      conversationId: 'D123',
      threadId: '1720000000.000001',
      contentHash: 'reply-hash',
    });
    assert.equal(outbound.claimed, false);
    assert.equal(outbound.code, 'RESPONDER_OBSERVER');
    assert.equal(brain.getDb().prepare('SELECT count(*) AS c FROM channel_message_events').get().c, 0);
    // migration 97 dropped `slack_inbound_events`
    // outright — the dedupe ledger is `channel_message_events` now — so the
    // "nothing was written" assertion is that the table no longer exists at all.
    assert.equal(
      brain.getDb().prepare("SELECT count(*) AS c FROM sqlite_master WHERE type='table' AND name='slack_inbound_events'").get().c,
      0,
    );
    assert.equal(brain.getDb().prepare('SELECT count(*) AS c FROM channel_outbound_locks').get().c, 0);
  });

  it('copied Memda brain DB boots as a new observer instance and clears host-local cursors', () => {
    const sourceDir = tempDir('memda-clone-source-');
    const cloneDir = tempDir('memda-clone-target-');
    initBrain(sourceDir);
    const sourceIdentity = brain.getBrainIdentityState();
    assert.ok(sourceIdentity.instanceId);
    assert.ok(fs.existsSync(sourceIdentity.identityFilePath));
    brain.upsertCheckpoint('slack-backfill', {
      last_memory_at: '2026-07-08T00:00:00.000Z',
      metadata: JSON.stringify({ source: 'slack', status: 'ok' }),
    });
    assert.equal(brain.getSourceSyncLedger().some((row) => row.source === 'slack'), true);
    brain.getDb().pragma('wal_checkpoint(TRUNCATE)');
    brain.closeDb(true);

    fs.copyFileSync(path.join(sourceDir, 'brain.db'), path.join(cloneDir, 'brain.db'));
    initBrain(cloneDir);
    const cloneIdentity = brain.getBrainIdentityState();
    assert.equal(cloneIdentity.cloneDetected, true);
    assert.equal(cloneIdentity.priorInstanceId, sourceIdentity.instanceId);
    assert.notEqual(cloneIdentity.instanceId, sourceIdentity.instanceId);
    assert.equal(brain.getResponderMode().mode, 'observer');
    assert.equal(brain.getDb().prepare('SELECT count(*) AS c FROM loop_checkpoints').get().c, 0);

    brain.closeDb(true);
    initBrain(cloneDir);
    const stableIdentity = brain.getBrainIdentityState();
    assert.equal(stableIdentity.instanceId, cloneIdentity.instanceId);
    assert.equal(stableIdentity.cloneDetected, false);
  });

  // REPLACES the former
  // "shares the CTM host identity when sibling services use one data directory" test,
  // which is deliberately deleted: the brain no longer shares CTM's identity file, its
  // fingerprint is no longer CTM's port/dir-based value, and a shared data directory must
  // therefore show two INDEPENDENT identities that never clobber one another. The property
  // that mattered (one stable identity for the brain across restarts, no clone verdict) is
  // kept and asserted below.
  it('keeps its OWN identity file and fingerprint in a CTM-shared data directory', () => {
    const dir = tempDir('memda-ctm-sibling-identity-');
    const previous = {
      CTM_DATA_DIR: process.env.CTM_DATA_DIR,
      CTM_INSTANCE_ID: process.env.CTM_INSTANCE_ID,
      CTM_INSTANCE_TAG: process.env.CTM_INSTANCE_TAG,
      CTM_PORT: process.env.CTM_PORT,
      MEMDA_PORT: process.env.MEMDA_PORT,
    };
    Object.assign(process.env, {
      CTM_DATA_DIR: dir,
      CTM_INSTANCE_ID: 'dev-sibling-4700',
      CTM_INSTANCE_TAG: 'dev-sibling-4700',
      CTM_PORT: '4700',
      MEMDA_PORT: '4701',
    });

    try {
      const hostname = os.hostname();
      // CTM's own identity, written into the SAME directory: CTM owns `instance-id.json`
      // and hashes its own port + task-manager.db path.
      const ctmFingerprint = computeHostFingerprint({
        hostname,
        port: '4700',
        dbPath: path.join(dir, 'task-manager.db'),
      });
      const ctmIdentity = ensureHostIdentity({
        dataDir: dir,
        dbIdentityRow: null,
        liveHostFingerprint: ctmFingerprint,
        hostname,
        port: '4700',
        fallbackInstanceId: 'dev-sibling-4700',
      });
      const ctmFile = path.join(dir, 'instance-id.json');
      const ctmBytes = fs.readFileSync(ctmFile, 'utf8');

      initBrain(dir);
      const memdaIdentity = brain.getBrainIdentityState();
      // The brain's fingerprint is the PURE formula over ITS OWN file — os.hostname,
      // NO port, the real path of brain.db — never CTM's port/data-dir value.
      const brainFingerprint = computeHostFingerprint({
        hostname,
        port: '',
        dbPath: path.join(fs.realpathSync(dir), 'brain.db'),
      });
      assert.equal(memdaIdentity.hostFingerprint, brainFingerprint);
      assert.notEqual(memdaIdentity.hostFingerprint, ctmFingerprint);
      assert.equal(memdaIdentity.cloneDetected, false);
      assert.equal(brain.getResponderMode().mode, 'active');

      // CTM's instance-id.json is byte-identical — the brain never reads or writes
      // it — and the brain keeps its OWN file beside it.
      assert.equal(fs.readFileSync(ctmFile, 'utf8'), ctmBytes);
      assert.equal(JSON.parse(ctmBytes).instanceId, ctmIdentity.identity.instanceId);
      assert.equal(path.basename(memdaIdentity.identityFilePath), 'memda-brain-identity.json');
      const brainIdentityFile = path.join(dir, 'memda-brain-identity.json');
      assert.equal(fs.existsSync(brainIdentityFile), true);
      assert.equal(
        JSON.parse(fs.readFileSync(brainIdentityFile, 'utf8')).instanceId,
        memdaIdentity.instanceId,
      );

      // The one property the old test existed for: a restart keeps the SAME brain identity
      // and never reads as a clone — even with CTM's files sitting in the same directory.
      brain.closeDb(true);
      initBrain(dir);
      const restartedIdentity = brain.getBrainIdentityState();
      assert.equal(restartedIdentity.instanceId, memdaIdentity.instanceId);
      assert.equal(restartedIdentity.hostFingerprint, brainFingerprint);
      assert.equal(restartedIdentity.cloneDetected, false);
      assert.equal(brain.getResponderMode().mode, 'active');
      // …and CTM's file is STILL untouched after the brain's second boot.
      assert.equal(fs.readFileSync(ctmFile, 'utf8'), ctmBytes);
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });
});
