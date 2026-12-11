'use strict';
const S = require('../state');
const tmpDb = require('../parts/01-tmp-db');
const assert = require('node:assert');
const Database = require('better-sqlite3');


{ const __split_t = require('node:test'); S.describe = __split_t.describe; S.it = __split_t.it; S.before = __split_t.before; S.after = __split_t.after; }





{ const __split_t = require('../../../tests/helpers/conversation-row-fixture'); S.importConversationFixture = __split_t.importConversationFixture; S.replaceConversationFixture = __split_t.replaceConversationFixture; }

// Each test gets its own temp DB path. Under the domain split, core.db/telemetry.db resolve as
// SIBLINGS in the SAME directory as the base path (lib/domain-db-paths.js resolveDomainDbPath) —
// a unique FILENAME sharing one directory (the old `/tmp/ctm-migration-test-<ts>-<n>.db` scheme)
// still collides every it() block's core/telemetry data into the same /tmp/core.db and
// /tmp/telemetry.db, cross-contaminating every test in this file that runs after the first. Give
// each call its own directory (mkdtempSync) so the siblings never collide, same pattern as
// tests/r4-10-table-exists-memo.test.js and tests/schema-indexes.test.js.
S.testDbCounter = 0;

S.describe('Schema migration v0 -> v1', () => {
  let dbPath;

  S.after(() => { if (dbPath) tmpDb.cleanup(dbPath); });

  S.it('migrates CTM tab rows (id != agent_session_id)', () => {
    dbPath = tmpDb.tmpDbPath();
    tmpDb.createV0Db(dbPath, {
      sessions: [
        ['ctm-001', 'agent-001', 'My Session', 1, 1, '/proj', '/proj', '/path/agent-001.jsonl', 5000, 'Fix bug', 'claude-sonnet-4-20250514'],
      ],
    });

    const db = require('../../../db');
    db.initDb(dbPath);
    const d = db.getDb();

    const ctm = db.dbFor('ctm_sessions').prepare('SELECT * FROM ctm_sessions WHERE id = ?').get('ctm-001');
    assert.ok(ctm, 'ctm_sessions row exists');
    assert.strictEqual(ctm.title, 'My Session');
    assert.strictEqual(ctm.user_renamed, 1);
    assert.strictEqual(ctm.starred, 1);

    const agent = db.dbFor('agent_sessions').prepare('SELECT * FROM agent_sessions WHERE agent_session_id = ?').get('agent-001');
    assert.ok(agent, 'agent_sessions row exists');
    assert.strictEqual(agent.ctm_session_id, 'ctm-001');
    assert.strictEqual(agent.file_size, 5000);
    assert.strictEqual(agent.first_message, 'Fix bug');

    db.closeDb();
  });

  S.it('migrates standalone rows (empty agent_session_id)', () => {
    dbPath = tmpDb.tmpDbPath();
    tmpDb.createV0Db(dbPath, {
      sessions: [
        ['standalone-001', '', 'External', 0, 0, '/proj', '/proj', '/path/standalone-001.jsonl', 3000, 'Hello', ''],
      ],
    });

    const db = require('../../../db');
    db.initDb(dbPath);
    const d = db.getDb();

    const ctm = db.dbFor('ctm_sessions').prepare('SELECT * FROM ctm_sessions WHERE id = ?').get('standalone-001');
    assert.ok(ctm, 'auto-created ctm_sessions entry');
    assert.strictEqual(ctm.title, 'External');

    const agent = db.dbFor('agent_sessions').prepare('SELECT * FROM agent_sessions WHERE agent_session_id = ?').get('standalone-001');
    assert.ok(agent, 'agent_sessions entry with self-link');
    assert.strictEqual(agent.ctm_session_id, 'standalone-001');

    db.closeDb();
  });

  S.it('migrates self-referencing rows (id = agent_session_id)', () => {
    dbPath = tmpDb.tmpDbPath();
    tmpDb.createV0Db(dbPath, {
      sessions: [
        ['self-001', 'self-001', 'Self Ref', 0, 0, '/proj', '/proj', '/path/self-001.jsonl', 1000, 'Test', ''],
      ],
    });

    const db = require('../../../db');
    db.initDb(dbPath);
    const d = db.getDb();

    const ctm = db.dbFor('ctm_sessions').prepare('SELECT * FROM ctm_sessions WHERE id = ?').get('self-001');
    assert.ok(ctm);
    const agent = db.dbFor('agent_sessions').prepare('SELECT * FROM agent_sessions WHERE agent_session_id = ?').get('self-001');
    assert.ok(agent);
    assert.strictEqual(agent.ctm_session_id, 'self-001');

    db.closeDb();
  });

  S.it('creates stub ctm_session for rows without file data', () => {
    dbPath = tmpDb.tmpDbPath();
    tmpDb.createV0Db(dbPath, {
      sessions: [
        ['stub-001', '', 'Stub', 0, 1, '', '', '', 0, '', ''],
      ],
    });

    const db = require('../../../db');
    db.initDb(dbPath);
    const d = db.getDb();

    const ctm = db.dbFor('ctm_sessions').prepare('SELECT * FROM ctm_sessions WHERE id = ?').get('stub-001');
    assert.ok(ctm);
    assert.strictEqual(ctm.starred, 1);

    const agent = db.dbFor('agent_sessions').prepare('SELECT * FROM agent_sessions WHERE ctm_session_id = ?').get('stub-001');
    assert.strictEqual(agent, undefined, 'no agent_session for stub');

    db.closeDb();
  });

  S.it('drops session_index, session_titles, and sessions tables', () => {
    dbPath = tmpDb.tmpDbPath();
    tmpDb.createV0Db(dbPath, {
      sessions: [['a', '', 'X', 0, 0, '', '', '', 0, '', '']],
      sessionIndex: [['a', 'a']],
      sessionTitles: [['a', 'X', 0]],
    });

    const db = require('../../../db');
    db.initDb(dbPath);
    const d = db.getDb();
    const tables = d.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r => r.name);

    assert.ok(!tables.includes('sessions'), 'sessions table dropped');
    assert.ok(!tables.includes('session_index'), 'session_index table dropped');
    assert.ok(!tables.includes('session_titles'), 'session_titles table dropped');
    assert.ok(tables.includes('ctm_sessions'), 'ctm_sessions exists');
    assert.ok(tables.includes('agent_sessions'), 'agent_sessions exists');

    db.closeDb();
  });

  S.it('renames columns in startup_tasks', () => {
    dbPath = tmpDb.tmpDbPath();
    tmpDb.createV0Db(dbPath, {
      sessions: [['ctm-001', 'agent-001', '', 0, 0, '', '', '', 0, '', '']],
      startupTasks: [['ctm-001', 'Claude', 'claude', '/proj', 'agent-001', '/path/to/dir']],
    });

    const db = require('../../../db');
    db.initDb(dbPath);
    const d = db.getDb();

    const cols = d.prepare('PRAGMA table_info(startup_tasks)').all().map(c => c.name);
    assert.ok(cols.includes('ctm_session_id'), 'has ctm_session_id');
    assert.ok(cols.includes('agent_session_id'), 'has agent_session_id');
    assert.ok(cols.includes('agent_project_dir'), 'has agent_project_dir');
    assert.ok(!cols.includes('session_id'), 'no old session_id');
    assert.ok(!cols.includes('claude_session_id'), 'no old claude_session_id');
    assert.ok(!cols.includes('claude_project_dir'), 'no old claude_project_dir');

    const task = db.dbFor('startup_tasks').prepare('SELECT * FROM startup_tasks').get();
    assert.strictEqual(task.ctm_session_id, 'ctm-001');
    assert.strictEqual(task.agent_session_id, 'agent-001');

    db.closeDb();
  });

  S.it('does not synthesize Claude-style JSONL paths for Codex startup mappings', () => {
    dbPath = tmpDb.tmpDbPath();
    tmpDb.createV0Db(dbPath, {
      startupTasks: [[
        'ctm-codex',
        'Codex',
        'codex resume 5e552871-5e55-7877-82fc-b213cfb9f517',
        '/repo',
        '5e552871-5e55-7877-82fc-b213cfb9f517',
        '/Users/example-test/.codex/sessions/2026/04/27',
      ]],
    });

    const db = require('../../../db');
    db.initDb(dbPath);
    const d = db.getDb();

    const agent = db.dbFor('agent_sessions').prepare('SELECT * FROM agent_sessions WHERE agent_session_id = ?')
      .get('5e552871-5e55-7877-82fc-b213cfb9f517');
    assert.ok(agent);
    assert.strictEqual(agent.ctm_session_id, 'ctm-codex');
    assert.strictEqual(agent.jsonl_path || '', '', 'Codex rollout path must not be guessed as <thread>.jsonl');

    db.closeDb();
  });

  S.it('maps detached Codex child transcripts back to their owner session', () => {
    dbPath = tmpDb.tmpDbPath();
    tmpDb.createV0Db(dbPath);

    const db = require('../../../db');
    db.initDb(dbPath);

    db.upsertSession('parent-ctm', {
      provider: 'codex',
      title: 'Parent Codex task',
      projectPath: '/repo',
      cwd: '/repo',
      agentSessionId: 'parent-agent',
    });
    db.upsertAgentSessionIdentity('parent-agent', {
      provider: 'codex',
      ctmSessionId: 'parent-ctm',
      projectPath: '/repo',
      cwd: '/repo',
    });
    db.upsertAgentSessionIdentity('child-agent', {
      provider: 'codex',
      projectPath: '/repo',
      cwd: '/repo',
      threadSource: 'subagent',
      parentAgentSessionId: 'parent-agent',
    });

    const mappings = db.listProviderChildAgentOwnerMappings();
    assert.deepStrictEqual(mappings, [{
      agent_session_id: 'child-agent',
      parent_agent_session_id: 'parent-agent',
      owner_ctm_session_id: 'parent-ctm',
    }]);

    db.closeDb();
  });

  S.it('renames session_id in dependent tables', () => {
    dbPath = tmpDb.tmpDbPath();
    tmpDb.createV0Db(dbPath, {
      sessions: [['a', '', 'X', 0, 0, '', '', '', 0, '', '']],
    });

    const db = require('../../../db');
    db.initDb(dbPath);
    const d = db.getDb();

    // scrollback_log is intentionally DROPPED in the v10 migration (scrollback now
    // persists to per-session files), so it is not in this rename-survivor list.
    for (const table of ['session_messages', 'session_analyses', 'prompt_queues']) {
      const exists = d.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);
      if (!exists) continue;
      const cols = d.prepare(`PRAGMA table_info(${table})`).all().map(c => c.name);
      assert.ok(cols.includes('ctm_session_id'), `${table} has ctm_session_id`);
      assert.ok(!cols.includes('session_id'), `${table} no old session_id`);
    }
    const legacyConversation = d.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='session_conversations'").get();
    if (legacyConversation) {
      const cols = d.prepare('PRAGMA table_info(session_conversations)').all().map(c => c.name);
      assert.ok(
        cols.includes('ctm_session_id') || cols.includes('session_id'),
        'session_conversations keeps a usable legacy id column until retirement',
      );
    }
    const liveTables = d.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r => r.name);
    assert.ok(!liveTables.includes('scrollback_log'), 'scrollback_log dropped by the v10 migration');

    db.closeDb();
  });

  S.it('keeps session_id in prompt_executions (not renamed)', () => {
    dbPath = tmpDb.tmpDbPath();
    tmpDb.createV0Db(dbPath, {
      sessions: [['a', '', 'X', 0, 0, '', '', '', 0, '', '']],
    });

    const db = require('../../../db');
    db.initDb(dbPath);

    // prompt_executions is classified 'telemetry' — once split, it lives in telemetry.db, not
    // the base handle.
    const cols = db.dbFor('prompt_executions').prepare('PRAGMA table_info(prompt_executions)').all().map(c => c.name);
    assert.ok(cols.includes('session_id'), 'prompt_executions still has session_id');

    db.closeDb();
  });

  S.it('sets schema_version to the current target (>= v10)', () => {
    dbPath = tmpDb.tmpDbPath();
    tmpDb.createV0Db(dbPath, {
      sessions: [['a', '', 'X', 0, 0, '', '', '', 0, '', '']],
    });

    const db = require('../../../db');
    db.initDb(dbPath);
    // db.js has no exported target constant (migrations are sequential `< N` blocks);
    // a floor check asserts "migrated to the latest" without rotting on the next bump.
    assert.ok(db.getSchemaVersion() >= 10, `expected >= v10, got ${db.getSchemaVersion()}`);
    db.closeDb();
  });

  S.it('is idempotent (running twice is safe)', () => {
    dbPath = tmpDb.tmpDbPath();
    tmpDb.createV0Db(dbPath, {
      sessions: [['a', 'b', 'Title', 1, 0, '/p', '/p', '/path.jsonl', 100, 'msg', '']],
    });

    const db = require('../../../db');
    db.initDb(dbPath);
    assert.ok(db.getSchemaVersion() >= 10, `expected >= v10, got ${db.getSchemaVersion()}`);
    db.closeDb();

    // Re-init (simulates restart)
    db.initDb(dbPath);
    assert.ok(db.getSchemaVersion() >= 10, `expected >= v10, got ${db.getSchemaVersion()}`);
    const d = db.getDb();
    const ctmCount = db.dbFor('ctm_sessions').prepare('SELECT COUNT(*) as c FROM ctm_sessions').get().c;
    assert.strictEqual(ctmCount, 1, 'no duplicate rows');
    db.closeDb();
  });

  S.it('creates new tables directly for fresh install (no old sessions table)', () => {
    dbPath = tmpDb.tmpDbPath();
    const d = new Database(dbPath);
    d.exec(`CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT, updated_at TEXT DEFAULT (datetime('now')))`);
    d.close();

    const db = require('../../../db');
    db.initDb(dbPath);

    // ctm_sessions/agent_sessions/session_model_preferences are classified 'core' — once split,
    // they live in core.db, not the base handle. 'sessions' is the legacy v0 table; it is only
    // ever created (and dropped) in the base file, so that absence check stays on the base handle.
    const baseTables = db.getDb().prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r => r.name);
    assert.ok(!baseTables.includes('sessions'));
    const coreTables = db.dbFor('ctm_sessions').prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r => r.name);
    assert.ok(coreTables.includes('ctm_sessions'));
    assert.ok(coreTables.includes('agent_sessions'));
    assert.ok(db.getSchemaVersion() >= 10, `expected >= v10, got ${db.getSchemaVersion()}`);
    const agentCols = db.dbFor('agent_sessions').prepare('PRAGMA table_info(agent_sessions)').all().map(c => c.name);
    assert.ok(agentCols.includes('slug'), 'agent_sessions.slug must exist on fresh install');
    assert.ok(agentCols.includes('provider_resume_id'), 'agent_sessions.provider_resume_id must exist on fresh install');
    assert.ok(agentCols.includes('thread_source'), 'agent_sessions.thread_source must exist on fresh install');
    assert.ok(agentCols.includes('parent_agent_session_id'), 'agent_sessions.parent_agent_session_id must exist on fresh install');
    const ctmCols = db.dbFor('ctm_sessions').prepare('PRAGMA table_info(ctm_sessions)').all().map(c => c.name);
    assert.ok(ctmCols.includes('title_source'), 'ctm_sessions.title_source must exist on fresh install');
    assert.ok(ctmCols.includes('title_status'), 'ctm_sessions.title_status must exist on fresh install');
    assert.ok(ctmCols.includes('title_status_reason'), 'ctm_sessions.title_status_reason must exist on fresh install');
    assert.ok(ctmCols.includes('title_updated_at'), 'ctm_sessions.title_updated_at must exist on fresh install');
    const prefCols = db.dbFor('session_model_preferences').prepare('PRAGMA table_info(session_model_preferences)').all().map(c => c.name);
    assert.ok(prefCols.includes('provider_type'), 'session_model_preferences.provider_type must exist on fresh install');
    assert.ok(prefCols.includes('model_id'), 'session_model_preferences.model_id must exist on fresh install');

    db.closeDb();
  });

  S.it('preserves zero orphan agent_sessions after migration', () => {
    dbPath = tmpDb.tmpDbPath();
    tmpDb.createV0Db(dbPath, {
      sessions: [
        ['ctm-1', 'agent-1', 'Tab', 0, 0, '', '', '/p.jsonl', 100, '', ''],
        ['ext-1', '', 'External', 0, 0, '', '', '/q.jsonl', 200, '', ''],
        ['ext-2', 'ext-2', 'SelfRef', 0, 0, '', '', '/r.jsonl', 300, '', ''],
      ],
    });

    const db = require('../../../db');
    db.initDb(dbPath);
    const d = db.getDb();

    const orphans = db.dbFor('agent_sessions').prepare(
      'SELECT COUNT(*) as c FROM agent_sessions WHERE ctm_session_id NOT IN (SELECT id FROM ctm_sessions)'
    ).get().c;
    assert.strictEqual(orphans, 0, 'zero orphan agent_sessions');

    db.closeDb();
  });
});