'use strict';

const { afterEach, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const tempDb = require('../tests/helpers/temp-db');

// Dynamic-require burn-down: these module-path variables were
// invisible to the static require graph -- literal specifiers below resolve
// to the exact same files, no behaviour change.

let cleanupFns = [];

function mkDataDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-session-agent-alias-'));
  cleanupFns.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function loadFreshDb(dataDir) {
  try { require('../db.js').closeDb({ checkpointMode: 'NONE' }); } catch {}
  delete require.cache[require.resolve('../db.js')];
  process.env.CTM_DATA_DIR = dataDir;
  const db = require('../db.js');
  tempDb.cloneDb(dataDir, { name: "task-manager.db", dbModule: db });
  assert.ok(db.getDbPath().startsWith(dataDir), `expected isolated DB, got ${db.getDbPath()}`);
  return db;
}

afterEach(() => {
  try { require('../db.js').closeDb({ checkpointMode: 'NONE' }); } catch {}
  delete require.cache[require.resolve('../db.js')];
  delete process.env.CTM_DATA_DIR;
  for (const fn of cleanupFns.splice(0)) fn();
});

test('upsertSession retires stale provider-id CTM title stubs after agent claim', () => {
  const dataDir = mkDataDir();
  const db = loadFreshDb(dataDir);
  const d = db.getDb();
  const repo = path.join(dataDir, 'repo');
  fs.mkdirSync(repo, { recursive: true });

  db.dbFor('ctm_sessions').prepare(`
    INSERT INTO ctm_sessions (id, provider, project_path, cwd, title, user_renamed, starred, created_at, updated_at)
    VALUES (?, 'codex', ?, ?, ?, 0, 0, datetime('now'), datetime('now'))
  `).run('agent-1', repo, repo, 'first prompt title');

  db.upsertSession('ctm-1', {
    agentSessionId: 'agent-1',
    provider: 'codex',
    projectPath: repo,
    cwd: repo,
    title: 'work - feedback',
    userRenamed: true,
    firstMessage: 'first prompt title',
    jsonlPath: path.join(repo, 'rollout-agent-1.jsonl'),
    fileSize: 4096,
    modifiedAt: '2026-07-03T17:01:05.439Z',
  });

  const ctmRows = db.dbFor('ctm_sessions').prepare('SELECT id, title, user_renamed FROM ctm_sessions ORDER BY id').all();
  assert.deepEqual(ctmRows, [
    { id: 'ctm-1', title: 'work - feedback', user_renamed: 1 },
  ]);
  assert.deepEqual(
    db.dbFor('agent_sessions').prepare('SELECT agent_session_id, ctm_session_id FROM agent_sessions WHERE agent_session_id = ?').get('agent-1'),
    { agent_session_id: 'agent-1', ctm_session_id: 'ctm-1' },
  );

  const rows = db.getAllSessionsData();
  assert.deepEqual(rows.map(r => r.id), ['ctm-1']);
  assert.equal(rows[0].agent_session_id, 'agent-1');
  assert.equal(rows[0].agent_session_ids, 'agent-1');
  assert.equal(rows[0].title, 'work - feedback');
});

test('upsertSession migrates user-preserved alias metadata before retiring the alias row', () => {
  const dataDir = mkDataDir();
  const db = loadFreshDb(dataDir);
  const d = db.getDb();
  const repo = path.join(dataDir, 'repo');
  fs.mkdirSync(repo, { recursive: true });

  db.dbFor('ctm_sessions').prepare(`
    INSERT INTO ctm_sessions (id, provider, project_path, cwd, title, user_renamed, starred, title_source, title_status, created_at, updated_at)
    VALUES (?, 'codex', ?, ?, ?, 1, 1, 'user', 'user_renamed', datetime('now'), datetime('now'))
  `).run('agent-2', repo, repo, 'custom alias title');

  db.upsertSession('ctm-2', {
    agentSessionId: 'agent-2',
    provider: 'codex',
    projectPath: repo,
    cwd: repo,
    title: '',
    firstMessage: 'original prompt',
    jsonlPath: path.join(repo, 'rollout-agent-2.jsonl'),
    fileSize: 4096,
    modifiedAt: '2026-07-03T17:03:05.439Z',
  });

  assert.equal(db.dbFor('ctm_sessions').prepare('SELECT COUNT(*) AS n FROM ctm_sessions WHERE id = ?').get('agent-2').n, 0);
  assert.deepEqual(
    db.dbFor('ctm_sessions').prepare('SELECT id, title, user_renamed, starred, title_source, title_status FROM ctm_sessions WHERE id = ?').get('ctm-2'),
    {
      id: 'ctm-2',
      title: 'custom alias title',
      user_renamed: 1,
      starred: 1,
      title_source: 'user',
      title_status: 'user_renamed',
    },
  );
});
