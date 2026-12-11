// Tests for packages/agent/tools/session-sharing.js
// Inspired by OpenCode's SessionShare service
// (https://github.com/anomalyco/opencode, packages/opencode/src/share/session.ts)
const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const Database = require('better-sqlite3');
const { exportSession, importSession, verifyShareToken, EXPORT_VERSION } = require('../tools/session-sharing');
const { EventLog } = require('../tools/event-log');

// Session-sharing's plan/subtask metadata
// used to live on a `tasks` row (id = sessionId, plan inside `skill_config`). The
// table is gone, so it round-trips through kv_store instead and the fixture below
// is just kv_store — there is no task row to create or read any more.
function makeBrain() {
  const db = new Database(':memory:');
  db.pragma('journal_mode = DELETE');

  // Create kv_store
  db.exec(`
    CREATE TABLE IF NOT EXISTS kv_store (
      key TEXT PRIMARY KEY,
      value TEXT,
      updated_at TEXT
    )
  `);

  const brain = {
    getDb: () => db,
    setKv: (key, value) => {
      db.prepare("INSERT OR REPLACE INTO kv_store (key, value, updated_at) VALUES (?, ?, datetime('now'))").run(key, value);
    },
    getKv: (key) => {
      const row = db.prepare('SELECT value FROM kv_store WHERE key = ?').get(key);
      return row ? row.value : null;
    },
  };
  return { db, brain };
}

describe('SessionSharing', () => {
  let db, brain;

  beforeEach(() => {
    ({ db, brain } = makeBrain());
  });

  describe('exportSession', () => {
    it('should export a session with basic fields', () => {
      const sessionId = 'test-session-123';
      const result = exportSession(sessionId, brain);

      assert.strictEqual(result.version, EXPORT_VERSION);
      assert.strictEqual(result.sessionId, sessionId);
      assert.ok(result.shareToken, 'should have a share token');
      assert.ok(result.exportedAt, 'should have exportedAt');
      assert.ok(Array.isArray(result.events));
      assert.ok(Array.isArray(result.diffs));
      assert.ok(Array.isArray(result.subtasks));
    });

    it('should include the plan imported for the session (kv_store round-trip)', () => {
      const sessionId = crypto.randomUUID();
      importSession({
        version: 1,
        sessionId,
        shareToken: 'tok-plan',
        plan: 'Fix the login bug in auth.js',
        subtasks: [{ id: 'st-1', title: 'Read auth.js', status: 'pending' }],
        events: [],
        diffs: [],
        createdAt: '2026-01-01T00:00:00Z',
        exportedAt: '2026-01-01T00:05:00Z',
      }, brain);

      const result = exportSession(sessionId, brain);
      assert.strictEqual(result.plan, 'Fix the login bug in auth.js');
      assert.deepStrictEqual(result.subtasks, [{ id: 'st-1', title: 'Read auth.js', status: 'pending' }]);
      assert.strictEqual(result.createdAt, '2026-01-01T00:00:00Z');
    });

    it('should report an empty plan for a session that was never imported', () => {
      const result = exportSession('never-imported-session', brain);
      assert.strictEqual(result.plan, '');
      assert.deepStrictEqual(result.subtasks, []);
    });

    it('should include bounded process-memory events without creating coding_events', () => {
      const sessionId = 'evt-session';
      const eventLog = new EventLog(db);
      eventLog.append(sessionId, 'task.start', { prompt: 'hello' });
      eventLog.append(sessionId, 'tool.call', { tool: 'read_file' });

      const result = exportSession(sessionId, brain);
      assert.strictEqual(result.events.length, 2);
      assert.strictEqual(result.events[0].eventType, 'task.start');
      assert.strictEqual(result.events[1].eventType, 'tool.call');
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name='coding_events'").get().n, 0);
    });

    it('should extract diffs from file.edited events', () => {
      const sessionId = 'diff-session';
      const eventLog = new EventLog(db);
      eventLog.append(sessionId, 'file.edited', { filePath: '/a.js', patch: '@@ -1,2 +1,3 @@' });

      const result = exportSession(sessionId, brain);
      assert.strictEqual(result.diffs.length, 1);
      assert.strictEqual(result.diffs[0].file, '/a.js');
      assert.strictEqual(result.diffs[0].patch, '@@ -1,2 +1,3 @@');
    });

    it('should store share token in kv_store', () => {
      const sessionId = 'token-session';
      const result = exportSession(sessionId, brain);

      const stored = JSON.parse(brain.getKv(`share:${sessionId}`));
      assert.strictEqual(stored.token, result.shareToken);
    });

    it('should throw if sessionId is missing', () => {
      assert.throws(() => exportSession(null, brain), /sessionId is required/);
    });

    it('should throw if brain is missing', () => {
      assert.throws(() => exportSession('x', null), /brain module/);
    });
  });

  describe('importSession', () => {
    it('should import events from exported session', () => {
      const sessionId = 'import-test';
      const data = {
        version: 1,
        sessionId,
        shareToken: 'abc-123',
        plan: 'Refactor utils',
        subtasks: [],
        events: [
          { eventType: 'task.start', payload: { prompt: 'refactor' }, timestamp: '2026-01-01T00:00:00Z' },
          { eventType: 'task.complete', payload: {}, timestamp: '2026-01-01T00:01:00Z' },
        ],
        diffs: [],
        createdAt: '2026-01-01T00:00:00Z',
        exportedAt: '2026-01-01T00:05:00Z',
      };

      const result = importSession(data, brain);
      assert.strictEqual(result.sessionId, sessionId);
      assert.strictEqual(result.eventsImported, 2);

      // Imported trajectory is active process state, not durable DB state.
      const eventLog = new EventLog(db);
      const events = eventLog.replay(sessionId);
      assert.strictEqual(events.length, 2);
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name='coding_events'").get().n, 0);
    });

    it('should record the imported plan in kv_store', () => {
      const data = {
        version: 1,
        sessionId: 'task-import',
        plan: 'Add tests',
        events: [],
        diffs: [],
        createdAt: '2026-01-01T00:00:00Z',
        exportedAt: '2026-01-01T00:05:00Z',
      };

      const result = importSession(data, brain);
      assert.strictEqual(result.sessionId, 'task-import');
      const stored = JSON.parse(brain.getKv('import:task-import'));
      assert.strictEqual(stored.plan, 'Add tests');
      assert.deepStrictEqual(stored.subtasks, []);
      assert.strictEqual(stored.eventsImported, 0);
      assert.strictEqual(stored.originalExportedAt, '2026-01-01T00:05:00Z');
      // No `tasks` table exists any more; the kv record is the only home for it.
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name='tasks'").get().n, 0);
    });

    it('should reject unsupported version', () => {
      assert.throws(() => importSession({ version: 99, sessionId: 'x' }, brain), /Unsupported session format/);
    });

    it('should reject missing sessionId', () => {
      assert.throws(() => importSession({ version: 1 }, brain), /sessionId is required/);
    });

    it('should reject null data', () => {
      assert.throws(() => importSession(null, brain), /Session data object is required/);
    });
  });

  describe('verifyShareToken', () => {
    it('should verify a valid token', () => {
      const sessionId = 'verify-test';
      const result = exportSession(sessionId, brain);
      assert.strictEqual(verifyShareToken(sessionId, result.shareToken, brain), true);
    });

    it('should reject an invalid token', () => {
      const sessionId = 'verify-test-2';
      exportSession(sessionId, brain);
      assert.strictEqual(verifyShareToken(sessionId, 'wrong-token', brain), false);
    });

    it('should return false for non-existent session', () => {
      assert.strictEqual(verifyShareToken('no-such', 'abc', brain), false);
    });

    it('should return false for missing args', () => {
      assert.strictEqual(verifyShareToken(null, null, null), false);
    });
  });

  describe('roundtrip', () => {
    it('should export and re-import a session', () => {
      const sessionId = 'roundtrip';
      const eventLog = new EventLog(db);
      eventLog.append(sessionId, 'task.start', { prompt: 'hello' });
      eventLog.append(sessionId, 'file.edited', { filePath: '/b.js', patch: '+line' });
      eventLog.append(sessionId, 'task.complete', {});

      const exported = exportSession(sessionId, brain);
      assert.strictEqual(exported.events.length, 3);

      // Import into a fresh DB
      const { brain: brain2, db: db2 } = makeBrain();
      const result = importSession(exported, brain2);
      assert.strictEqual(result.eventsImported, 3);

      const reimported = new EventLog(db2).replay(sessionId);
      assert.strictEqual(reimported.length, 3);
      assert.strictEqual(reimported[0].eventType, 'task.start');
    });
  });
});

describe('_findMemdaTranscriptPath (nested-aware)', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { _findMemdaTranscriptPath } = require('../tools/session-sharing');
  let root = '';
  let saved;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'share-nested-'));
    assert.ok(path.resolve(root).startsWith(path.resolve(os.tmpdir())), 'fixture root must be under tmpdir');
    saved = process.env.MEMDA_SESSIONS_DIR;
    process.env.MEMDA_SESSIONS_DIR = root;
  });
  const restore = () => {
    if (saved === undefined) delete process.env.MEMDA_SESSIONS_DIR; else process.env.MEMDA_SESSIONS_DIR = saved;
    fs.rmSync(root, { recursive: true, force: true });
  };

  it('finds a transcript nested one project level down (invented id and slug)', () => {
    const id = '55555555-6666-4777-8888-999999999999';
    const file = path.join(root, 'fixture-project-slug', `${id}.jsonl`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{}\n');
    try { assert.equal(_findMemdaTranscriptPath(id), file); } finally { restore(); }
  });

  it('a flat transcript wins over a nested copy (control)', () => {
    const id = '66666666-7777-4888-8999-aaaaaaaaaaaa';
    fs.mkdirSync(path.join(root, 'fixture-project-slug'), { recursive: true });
    fs.writeFileSync(path.join(root, `${id}.jsonl`), '{}\n');
    fs.writeFileSync(path.join(root, 'fixture-project-slug', `${id}.jsonl`), '{}\n');
    try { assert.equal(_findMemdaTranscriptPath(id), path.join(root, `${id}.jsonl`)); } finally { restore(); }
  });
});
