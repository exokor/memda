'use strict';
// Detection must not call a Claude Desktop row deleted just because the read-pool
// worker never loaded the Desktop inventory.
//
// A loaded snapshot makes the Desktop row resolve to its cache file → no issue at all
//        for that row.
// An unreadable snapshot → 'unavailable'; the Desktop row is not called missing, but a
//        non-Desktop row with no file on disk still is.
// A disabled Desktop provider → 'unavailable' even with a valid snapshot path, and the
//        snapshot is not installed.
// No opts (every other caller, including runIntegrityCheck) behaves exactly as today.
//
// The user's real HOME is never walked: HOME is a fresh temp dir for the duration of this file
// (so check 6's Codex resolver opens nothing under ~/.codex), and getAllSessionFiles is a stub
// over the published snapshot — never ~/.claude.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');

const claudeDesktopSessions = require('../lib/claude-desktop-sessions');
const { prepareDesktopInventory } = require('../lib/session-integrity-desktop-inventory');
const { detectMismatches } = require('../session-integrity');

const DESKTOP_UUID = '5e550a14-5e55-436e-8f3b-2f4df2677808';
const DESKTOP_PROJECT_PATH = claudeDesktopSessions.DESKTOP_PROJECT_PATH;

let savedHome = null;
let homeDir = '';

before(() => {
  savedHome = process.env.HOME;
  homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-integrity-desktop-home-'));
  process.env.HOME = homeDir;
});

after(() => {
  if (savedHome === undefined) delete process.env.HOME;
  else process.env.HOME = savedHome;
  fs.rmSync(homeDir, { recursive: true, force: true });
});

function makeDb(dbPath) {
  const db = new Database(dbPath);
  db.exec(`
    CREATE TABLE ctm_sessions (
      id TEXT PRIMARY KEY, provider TEXT DEFAULT 'claude',
      project_path TEXT DEFAULT '', cwd TEXT DEFAULT '', title TEXT DEFAULT '',
      user_renamed INTEGER DEFAULT 0, starred INTEGER DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now')), updated_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE agent_sessions (
      agent_session_id TEXT PRIMARY KEY, ctm_session_id TEXT,
      provider TEXT DEFAULT 'claude', project_path TEXT DEFAULT '',
      provider_resume_id TEXT DEFAULT '',
      jsonl_path TEXT DEFAULT '', first_message TEXT DEFAULT '',
      file_size INTEGER DEFAULT 0, modified_at TEXT DEFAULT '',
      hostname TEXT DEFAULT '', model TEXT DEFAULT '', git_branch TEXT DEFAULT '',
      user_msg_count INTEGER DEFAULT 0, slug TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now')), updated_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE startup_tasks (
      ctm_session_id TEXT PRIMARY KEY, agent_session_id TEXT
    );
  `);
  return db;
}

// The live Desktop shape: project_path='Claude Desktop', provider='claude', jsonl_path='',
// file_size > 0. The CTM tab id and the agent session id are the same id here so a raised
// `missing_file` carries that id as its sessionId.
function addDesktopRow(db, { ctmId, agentId, fileSize }) {
  db.prepare('INSERT INTO ctm_sessions (id, provider, project_path, created_at) VALUES (?, ?, ?, ?)')
    .run(ctmId, 'claude', DESKTOP_PROJECT_PATH, '2026-04-01 12:00:00');
  db.prepare(`INSERT INTO agent_sessions
      (agent_session_id, ctm_session_id, provider, project_path, jsonl_path, file_size, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .run(agentId, ctmId, 'claude', DESKTOP_PROJECT_PATH, '', fileSize, '2026-04-01 12:00:00');
}

function addNonDesktopRow(db, { ctmId, agentId, fileSize }) {
  db.prepare('INSERT INTO ctm_sessions (id, provider, project_path, created_at) VALUES (?, ?, ?, ?)')
    .run(ctmId, 'claude', '/tmp/x', '2026-04-01 12:00:00');
  db.prepare(`INSERT INTO agent_sessions
      (agent_session_id, ctm_session_id, provider, project_path, jsonl_path, file_size, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .run(agentId, ctmId, 'claude', '/tmp/x', '', fileSize, '2026-04-01 12:00:00');
}

// The exact persisted shape lib/claude-desktop-sessions' loadPublishedSnapshotFile validates.
function writeSnapshot(snapshotPath, uuid, sourcePath) {
  fs.writeFileSync(snapshotPath, JSON.stringify({
    generation: 1,
    publishedAt: Date.now(),
    sessions: [{ uuid, sourcePath, fileSize: 100, updatedAt: '2026-04-01T12:00:00.000Z' }],
  }));
}

// A stub: only the published snapshot's Desktop entries, never a real ~/.claude walk.
const listPublishedDesktopEntries = () => claudeDesktopSessions.listSessionFileEntries();

test('a loaded inventory resolves the Desktop row to its cache file — no issue at all', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-integrity-desktop-a-'));
  const db = makeDb(path.join(tmpDir, 'a.db'));
  try {
    // A real temp file holding NON-JSON bytes: a Chromium cache entry is not a JSONL, so the
    // header reader finds no timestamp and no user message.
    const sourcePath = path.join(tmpDir, 'cache-entry');
    fs.writeFileSync(sourcePath, Buffer.from([0x00, 0x01, 0x02, 0xff, 0xfe, 0x7b, 0x9c, 0x80]));
    const snapshotPath = path.join(tmpDir, 'claude-desktop-index.json');
    writeSnapshot(snapshotPath, DESKTOP_UUID, sourcePath);
    addDesktopRow(db, { ctmId: DESKTOP_UUID, agentId: DESKTOP_UUID, fileSize: 100 });

    claudeDesktopSessions.clearPublishedSnapshot();
    const inventory = await prepareDesktopInventory({ desktopSnapshotPath: snapshotPath });
    assert.equal(inventory.desktopInventory, 'loaded');

    const issues = detectMismatches(db, listPublishedDesktopEntries, inventory);
    assert.deepEqual(issues.filter((i) => i.sessionId === DESKTOP_UUID), []);
    assert.equal(issues.some((i) => i.type === 'missing_file'), false);
    assert.equal(issues.some((i) => i.type === 'timestamp_drift'), false);
    assert.equal(issues.some((i) => i.type === 'wrong_mapping'), false);
  } finally {
    claudeDesktopSessions.clearPublishedSnapshot();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('an unreadable inventory never calls the Desktop row missing; other rows still are', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-integrity-desktop-b-'));
  const db = makeDb(path.join(tmpDir, 'b.db'));
  try {
    addDesktopRow(db, { ctmId: DESKTOP_UUID, agentId: DESKTOP_UUID, fileSize: 100 });
    addNonDesktopRow(db, { ctmId: 'ctm-other', agentId: 'agent-other', fileSize: 4096 });

    claudeDesktopSessions.clearPublishedSnapshot();
    const inventory = await prepareDesktopInventory({
      desktopSnapshotPath: path.join(tmpDir, 'does-not-exist.json'),
    });
    assert.equal(inventory.desktopInventory, 'unavailable');

    const issues = detectMismatches(db, listPublishedDesktopEntries, inventory);
    assert.equal(issues.some((i) => i.sessionId === DESKTOP_UUID), false);
    assert.equal(
      issues.some((i) => i.sessionId === 'ctm-other' && i.type === 'missing_file'),
      true,
      'a non-Desktop row with no file on disk must still be flagged',
    );
  } finally {
    claudeDesktopSessions.clearPublishedSnapshot();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('a disabled provider reports unavailable and does not install the snapshot', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-integrity-desktop-c-'));
  try {
    const sourcePath = path.join(tmpDir, 'cache-entry');
    fs.writeFileSync(sourcePath, Buffer.from([0x00, 0x01, 0x02]));
    const snapshotPath = path.join(tmpDir, 'claude-desktop-index.json');
    writeSnapshot(snapshotPath, DESKTOP_UUID, sourcePath);

    claudeDesktopSessions.clearPublishedSnapshot();
    const inventory = await prepareDesktopInventory({
      desktopProviderDisabled: true,
      desktopSnapshotPath: snapshotPath,
    });
    assert.equal(inventory.desktopInventory, 'unavailable');
    assert.equal(claudeDesktopSessions.getPublishedGeneration(), 0);
  } finally {
    claudeDesktopSessions.clearPublishedSnapshot();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('with no opts and an empty inventory the Desktop row is still missing (today\'s behaviour)', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-integrity-desktop-d-'));
  const db = makeDb(path.join(tmpDir, 'd.db'));
  try {
    addDesktopRow(db, { ctmId: DESKTOP_UUID, agentId: DESKTOP_UUID, fileSize: 100 });

    claudeDesktopSessions.clearPublishedSnapshot();
    const issues = detectMismatches(db, listPublishedDesktopEntries);
    assert.equal(
      issues.some((i) => i.sessionId === DESKTOP_UUID && i.type === 'missing_file'),
      true,
    );
  } finally {
    claudeDesktopSessions.clearPublishedSnapshot();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
