'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { createReadPoolClient } = require('../lib/read-pool-client');

const NOW = Date.parse('2026-08-11T12:00:00.000Z');

function createFixture(t, { cachedInBase = false, cachedInSibling = false, flipped = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-analysis-real-worker-'));
  const homeDir = path.join(dir, 'home');
  const dataDir = path.join(dir, 'data');
  const inventoryDir = path.join(dataDir, 'analysis-inventory');
  const sourcePath = path.join(dir, 'desktop-cache.data');
  const snapshotPath = path.join(dataDir, 'claude-desktop-index.json');
  const dbPath = path.join(dataDir, 'task-manager.db');
  const telemetryPath = path.join(dataDir, 'telemetry.db');
  const brainDbPath = path.join(dataDir, 'memda-brain.db');
  const sessionId = `desktop-real-worker-${path.basename(dir)}`;
  const modifiedAt = new Date(NOW - 3 * 60_000).toISOString();
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(sourcePath, '{}');
  fs.utimesSync(sourcePath, new Date(modifiedAt), new Date(modifiedAt));
  fs.writeFileSync(snapshotPath, JSON.stringify({
    generation: 3,
    publishedAt: NOW - 1_000,
    sessions: [{
      uuid: sessionId,
      sourcePath,
      updatedAt: modifiedAt,
      fileModifiedAt: modifiedAt,
      fileSize: 2,
      title: 'Persisted Desktop title',
      firstUserText: 'Persisted Desktop prompt',
      userMsgCount: 1,
    }],
  }));

  const base = new Database(dbPath);
  base.exec(`
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE session_analyses (ctm_session_id TEXT PRIMARY KEY, session_modified_at TEXT);
  `);
  if (cachedInBase) base.prepare('INSERT INTO session_analyses VALUES (?, ?)').run(sessionId, modifiedAt);
  if (flipped) base.prepare('INSERT INTO settings VALUES (?, ?)')
    .run('domain_routing_flip:telemetry', JSON.stringify('flipped'));
  base.close();

  const telemetry = new Database(telemetryPath);
  telemetry.exec('CREATE TABLE session_analyses (ctm_session_id TEXT PRIMARY KEY, session_modified_at TEXT)');
  if (cachedInSibling) telemetry.prepare('INSERT INTO session_analyses VALUES (?, ?)').run(sessionId, modifiedAt);
  telemetry.close();

  const brain = new Database(brainDbPath);
  brain.exec(`
    CREATE TABLE memories (
      id TEXT, source_id TEXT, subject TEXT, metadata TEXT, content TEXT, timestamp TEXT,
      archived_at TEXT, consolidated_at TEXT, extraction_status TEXT, source TEXT, memory_type TEXT
    );
    CREATE INDEX idx_memories_session_summary ON memories(subject);
  `);
  brain.close();

  const previous = {
    HOME: process.env.HOME,
    CTM_DATA_DIR: process.env.CTM_DATA_DIR,
    MEMDA_DATA_DIR: process.env.MEMDA_DATA_DIR,
    CTM_DB_DOMAIN_SPLIT: process.env.CTM_DB_DOMAIN_SPLIT,
  };
  process.env.HOME = homeDir;
  process.env.CTM_DATA_DIR = dataDir;
  process.env.MEMDA_DATA_DIR = dataDir;
  process.env.CTM_DB_DOMAIN_SPLIT = '1';
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return {
    dir, dbPath, brainDbPath, snapshotPath, inventoryDir, sessionId, modifiedAt,
  };
}

async function requestCandidates(fixture, payloadOverrides = {}) {
  const pool = createReadPoolClient({ size: 1, requestTimeoutMs: 20_000 });
  try {
    await pool.start();
    return await pool.request('buildSessionAnalysisCandidates', {
      dbPath: fixture.dbPath,
      brainDbPath: fixture.brainDbPath,
      desktopSnapshotPath: fixture.snapshotPath,
      inventoryArtifactDir: fixture.inventoryDir,
      generation: 9,
      now: NOW,
      idleAfterMs: 2 * 60_000,
      maxAgeMs: 7 * 24 * 60 * 60_000,
      maxCandidates: 25,
      activeSessionIds: [],
      ...payloadOverrides,
    }, { requestClass: 'batch', timeoutMs: 20_000 });
  } finally {
    await pool.close();
  }
}

test('real read-pool worker loads persisted Desktop snapshot and publishes opaque complete inventory', async (t) => {
  const fixture = createFixture(t);
  const result = await requestCandidates(fixture, { shadow: true });

  assert.deepEqual(result.candidates.map((candidate) => candidate.sessionId), [fixture.sessionId]);
  assert.equal(result.candidates[0].firstMessage, 'Persisted Desktop prompt');
  assert.equal(result.currentSessionIds, undefined, 'full corpus IDs must not cross onto main');
  assert.equal(result.sessionInventoryArtifact.count, 1);
  assert.equal(result.shadowComparison.status, 'agreement');
  const persisted = JSON.parse(fs.readFileSync(result.sessionInventoryArtifact.path, 'utf8'));
  assert.ok(persisted.currentSessionIds.includes(fixture.sessionId));
});

test('candidate cache snapshot reads base before telemetry flip and sibling after flip', async (t) => {
  const preFlip = createFixture(t, { cachedInBase: true, cachedInSibling: false, flipped: false });
  const before = await requestCandidates(preFlip);
  assert.equal(before.cachedCount, 1);
  assert.equal(before.candidates.length, 0);

  const postFlip = createFixture(t, { cachedInBase: false, cachedInSibling: true, flipped: true });
  const after = await requestCandidates(postFlip);
  assert.equal(after.cachedCount, 1);
  assert.equal(after.candidates.length, 0);
});
