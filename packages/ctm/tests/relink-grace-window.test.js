// Regression test for the session-relink grace window.
// Verifies relink is skipped during restore + for 5 min after server start.

'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');
const { registerSessionJobs } = require('../lib/session-jobs');
const { Scheduler } = require('../lib/scheduler');

// persist-agent-session-id's fsExists/fsStat resolution is
// two-pass off-thread now (lib/persist-agent-session-offthread-resolve.js) -- pass 2 answers
// every fsExists/fsStat call from a batched deps.statFilesOffThread() result, and the whole
// tick returns `{ skipped: 'stat_offthread_unavailable' }` (never runs) when that dep is
// missing/fails. This fixture's `persist-agent-session-id` tests point jsonl_path at real
// files (this test file itself), so this default stats them for real, off the "main thread"
// only in the sense of this test's own single-threaded run -- same contract shape production
// uses via the real read-pool op.
async function statFilesOffThreadFixture(paths) {
  const map = new Map();
  for (const p of paths) {
    try {
      const st = fs.statSync(p);
      map.set(p, { exists: true, size: st.size, mtimeMs: st.mtimeMs, isDirectory: st.isDirectory() });
    } catch {
      map.set(p, { exists: false, size: 0, mtimeMs: 0, isDirectory: false });
    }
  }
  return map;
}

function makeFakeDeps(overrides = {}) {
  const scheduler = new Scheduler();
  const sessions = new Map();
  const deps = {
    dbModule: { getDb: () => ({ prepare: () => ({ get: () => null, run: () => {}, all: () => [] }) }) },
    parseSessionFile: () => ({}),
    getAllSessionFilesAsync: async () => [],
    encodeProjectEntry: () => '',
    decodeProjectEntry: () => '',
    sessions,
    broadcastSessionList: () => {},
    runAutoTitleGeneration: async () => {},
    healStartupTaskSessionIds: () => {},
    telemetry: { track: () => {} },
    syncCodingSessionModels: () => {},
    runIncrementalConversationImport: () => {},
    backfillSessionMessages: () => {},
    statFilesOffThread: statFilesOffThreadFixture,
    ...overrides,
  };
  // The production jobs route core-table reads through dbModule.getDomainDb('core'); when the
  // split flag is off (as in these tests) that is byte-identical to getDb(). Mocks only stub
  // getDb, so alias getDomainDb → getDb here rather than making every mock repeat it.
  if (deps.dbModule && typeof deps.dbModule.getDomainDb !== 'function' && typeof deps.dbModule.getDb === 'function') {
    deps.dbModule.getDomainDb = () => deps.dbModule.getDb();
  }
  return { scheduler, deps };
}

function findJob(scheduler, name) {
  return scheduler._jobs.get(name);
}

test('session-relink skips when isRestoreInProgress returns true', () => {
  const { scheduler, deps } = makeFakeDeps({
    isRestoreInProgress: () => true,
    getServerStartedAt: () => Date.now() - 10 * 60 * 1000, // 10 min ago (past grace)
  });
  registerSessionJobs(scheduler, deps);
  const job = findJob(scheduler, 'session-relink');
  assert.ok(job, 'session-relink job should be registered');
  const result = job.descriptor.run();
  assert.deepStrictEqual(result, { relinked: 0, skipped: 'grace_window' });
});

test('session-relink skips within 5min of server start', () => {
  const { scheduler, deps } = makeFakeDeps({
    isRestoreInProgress: () => false,
    getServerStartedAt: () => Date.now() - 60_000, // 1 min ago
  });
  registerSessionJobs(scheduler, deps);
  const job = findJob(scheduler, 'session-relink');
  const result = job.descriptor.run();
  assert.deepStrictEqual(result, { relinked: 0, skipped: 'grace_window' });
});

test('session-relink runs normally after 5min grace window', () => {
  const { scheduler, deps } = makeFakeDeps({
    isRestoreInProgress: () => false,
    getServerStartedAt: () => Date.now() - 10 * 60 * 1000, // 10 min ago
  });
  registerSessionJobs(scheduler, deps);
  const job = findJob(scheduler, 'session-relink');
  const result = job.descriptor.run();
  // Normal run with empty sessions map returns { relinked: 0 } (no skipped key)
  assert.strictEqual(result.relinked, 0);
  assert.strictEqual(result.skipped, undefined);
});

test('session-relink runs when grace helpers are not provided (backwards compat)', () => {
  const { scheduler, deps } = makeFakeDeps({}); // no isRestoreInProgress / getServerStartedAt
  registerSessionJobs(scheduler, deps);
  const job = findJob(scheduler, 'session-relink');
  const result = job.descriptor.run();
  // Without the helpers, the job runs (no grace window to check)
  assert.strictEqual(result.relinked, 0);
  assert.strictEqual(result.skipped, undefined);
});

test('persist-agent-session-id canonicalizes Codex startup args from agent_sessions only', async () => {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE startup_tasks (
      ctm_session_id TEXT PRIMARY KEY,
      cmd TEXT,
      args TEXT DEFAULT '[]',
      agent_session_id TEXT,
      agent_project_dir TEXT,
      claude_session_id TEXT,
      claude_project_dir TEXT,
      type TEXT DEFAULT 'pty'
    );
    CREATE TABLE agent_sessions (
      agent_session_id TEXT PRIMARY KEY,
      ctm_session_id TEXT,
      provider TEXT DEFAULT 'codex',
      provider_resume_id TEXT DEFAULT '',
      jsonl_path TEXT DEFAULT '',
      file_size INTEGER DEFAULT 0,
      modified_at TEXT DEFAULT '',
      updated_at TEXT DEFAULT '',
      created_at TEXT DEFAULT ''
    );
  `);
  db.prepare(`
    INSERT INTO startup_tasks (ctm_session_id, cmd, args)
    VALUES ('ctm-codex', 'codex', '["ctm-codex"]')
  `).run();
  db.prepare(`
    INSERT INTO agent_sessions (agent_session_id, ctm_session_id, provider, provider_resume_id, jsonl_path, file_size, modified_at)
    VALUES ('codex-thread-1', 'ctm-codex', 'codex', 'codex-thread-1', ?, 1024, '2026-05-18T10:00:00Z')
  `).run(__filename);

  const sessions = new Map([
    ['ctm-codex', { _claudeSessionId: 'wrong-live-id', _claudeProjectDir: '/tmp/wrong' }],
  ]);
  const { scheduler, deps } = makeFakeDeps({
    sessions,
    dbModule: {
      getDb: () => db,
      updateStartupTaskAgentSession: (ctmSessionId, agentSessionId, agentProjectDir, resumeArgs) => {
        db.prepare(`
          UPDATE startup_tasks
          SET agent_project_dir = ?,
              claude_project_dir = ?,
              args = ?
          WHERE ctm_session_id = ?
        `).run(agentProjectDir, agentProjectDir, JSON.stringify(resumeArgs || []), ctmSessionId);
      },
    },
  });
  registerSessionJobs(scheduler, deps);
  const job = findJob(scheduler, 'persist-agent-session-id');
  assert.ok(job, 'persist-agent-session-id job should be registered');

  const result = await job.descriptor.run();

  const row = db.prepare('SELECT agent_session_id, args, agent_project_dir FROM startup_tasks WHERE ctm_session_id = ?').get('ctm-codex');
  assert.deepStrictEqual(row, {
    agent_session_id: null,
    args: '["resume","codex-thread-1"]',
    agent_project_dir: path.dirname(__filename),
  });
  assert.deepStrictEqual(result, { synced: 1, skippedNoMapping: 0 });
});

test('persist-agent-session-id works on fresh startup_tasks schemas without legacy identity columns', async () => {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE startup_tasks (
      ctm_session_id TEXT PRIMARY KEY,
      cmd TEXT,
      args TEXT DEFAULT '[]',
      type TEXT DEFAULT 'pty'
    );
    CREATE TABLE agent_sessions (
      agent_session_id TEXT PRIMARY KEY,
      ctm_session_id TEXT,
      provider TEXT DEFAULT 'codex',
      provider_resume_id TEXT DEFAULT '',
      jsonl_path TEXT DEFAULT '',
      file_size INTEGER DEFAULT 0,
      modified_at TEXT DEFAULT '',
      updated_at TEXT DEFAULT '',
      created_at TEXT DEFAULT ''
    );
  `);
  db.prepare(`
    INSERT INTO startup_tasks (ctm_session_id, cmd, args)
    VALUES ('ctm-codex', 'codex', '["ctm-codex"]')
  `).run();
  db.prepare(`
    INSERT INTO agent_sessions (agent_session_id, ctm_session_id, provider, provider_resume_id, jsonl_path, file_size, modified_at)
    VALUES ('codex-thread-2', 'ctm-codex', 'codex', 'codex-thread-2', ?, 1024, '2026-05-18T10:00:00Z')
  `).run(__filename);

  const { scheduler, deps } = makeFakeDeps({
    dbModule: {
      getDb: () => db,
      updateStartupTaskAgentSession: (ctmSessionId, agentSessionId, agentProjectDir, resumeArgs) => {
        db.prepare('UPDATE startup_tasks SET args = ? WHERE ctm_session_id = ?')
          .run(JSON.stringify(resumeArgs || []), ctmSessionId);
      },
    },
  });
  registerSessionJobs(scheduler, deps);
  const job = findJob(scheduler, 'persist-agent-session-id');

  const result = await job.descriptor.run();

  const row = db.prepare('SELECT args FROM startup_tasks WHERE ctm_session_id = ?').get('ctm-codex');
  assert.equal(row.args, '["resume","codex-thread-2"]');
  assert.deepStrictEqual(result, { synced: 1, skippedNoMapping: 0 });
});

test('persist-agent-session-id does not invent mappings from live session state', async () => {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE startup_tasks (
      ctm_session_id TEXT PRIMARY KEY,
      cmd TEXT,
      args TEXT DEFAULT '[]',
      agent_session_id TEXT,
      type TEXT DEFAULT 'pty'
    );
    CREATE TABLE agent_sessions (
      agent_session_id TEXT PRIMARY KEY,
      ctm_session_id TEXT,
      provider TEXT DEFAULT 'codex',
      provider_resume_id TEXT DEFAULT '',
      jsonl_path TEXT DEFAULT '',
      file_size INTEGER DEFAULT 0,
      modified_at TEXT DEFAULT '',
      updated_at TEXT DEFAULT '',
      created_at TEXT DEFAULT ''
    );
  `);
  db.prepare(`
    INSERT INTO startup_tasks (ctm_session_id, cmd, args)
    VALUES ('ctm-codex', 'codex', '["ctm-codex"]')
  `).run();

  let wrote = false;
  const { scheduler, deps } = makeFakeDeps({
    sessions: new Map([
      ['ctm-codex', { _claudeSessionId: 'live-only-thread', _claudeProjectDir: '/tmp/codex' }],
    ]),
    dbModule: {
      getDb: () => db,
      updateStartupTaskAgentSession: () => { wrote = true; },
    },
  });
  registerSessionJobs(scheduler, deps);
  const job = findJob(scheduler, 'persist-agent-session-id');

  const result = await job.descriptor.run();

  assert.equal(wrote, false);
  assert.deepStrictEqual(result, { synced: 0, skippedNoMapping: 1 });
});
