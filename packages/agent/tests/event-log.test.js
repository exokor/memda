// Tests for packages/agent/tools/event-log.js
// Inspired by OpenCode's SyncEvent system
// (https://github.com/anomalyco/opencode, packages/opencode/src/sync/index.ts)
const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert');
const Database = require('better-sqlite3');
const { EventLog, EventTypes } = require('../tools/event-log');

describe('EventLog', () => {
  let db, log;

  beforeEach(() => {
    db = new Database(':memory:');
    db.pragma('journal_mode = DELETE');
    log = new EventLog(db);
  });

  describe('constructor', () => {
    it('should throw if no db provided', () => {
      assert.throws(() => new EventLog(null), /requires a database/);
    });
  });

  describe('durability boundary', () => {
    it('keeps coding events in process memory instead of creating a DB table', () => {
      log.ensureTable();
      const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='coding_events'").all();
      assert.strictEqual(tables.length, 0);
    });

    it('should be idempotent', () => {
      log.ensureTable();
      log.ensureTable();
      const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='coding_events'").all();
      assert.strictEqual(tables.length, 0);
    });
  });

  describe('append', () => {
    it('should append an event and return metadata', () => {
      const result = log.append('sess-1', 'task.start', { prompt: 'hello' });
      assert.ok(result.id, 'should have an id');
      assert.strictEqual(result.sessionId, 'sess-1');
      assert.strictEqual(result.eventType, 'task.start');
      assert.ok(result.timestamp);
    });

    it('should use provided timestamp', () => {
      const ts = '2026-01-01T00:00:00Z';
      const result = log.append('sess-1', 'task.start', {}, ts);
      assert.strictEqual(result.timestamp, ts);
    });

    it('does not write tool payload canaries anywhere in SQLite', () => {
      log.append('sess-1', 'tool.call', { name: 'TOOL_NAME_CANARY', args: { path: 'TOOL_ARG_CANARY' } });
      const serializedDb = db.serialize().toString('utf8');
      assert.doesNotMatch(serializedDb, /TOOL_NAME_CANARY|TOOL_ARG_CANARY/);
    });

    it('should throw if sessionId is missing', () => {
      assert.throws(() => log.append(null, 'task.start'), /sessionId is required/);
    });

    it('should throw if eventType is missing', () => {
      assert.throws(() => log.append('sess-1', null), /eventType is required/);
    });

    it('should handle string payload', () => {
      log.append('sess-1', 'raw', '{"raw": true}');
      const events = log.replay('sess-1');
      assert.deepStrictEqual(events[0].payload, { raw: true });
    });
  });

  describe('replay', () => {
    it('should return events in chronological order', () => {
      log.append('sess-1', 'task.start', {}, '2026-01-01T00:00:00Z');
      log.append('sess-1', 'tool.call', { tool: 'a' }, '2026-01-01T00:01:00Z');
      log.append('sess-1', 'task.complete', {}, '2026-01-01T00:02:00Z');

      const events = log.replay('sess-1');
      assert.strictEqual(events.length, 3);
      assert.strictEqual(events[0].eventType, 'task.start');
      assert.strictEqual(events[1].eventType, 'tool.call');
      assert.strictEqual(events[2].eventType, 'task.complete');
    });

    it('should not include events from other sessions', () => {
      log.append('sess-1', 'task.start', {});
      log.append('sess-2', 'task.start', {});

      assert.strictEqual(log.replay('sess-1').length, 1);
      assert.strictEqual(log.replay('sess-2').length, 1);
    });

    it('should deserialize payload', () => {
      log.append('sess-1', 'tool.call', { tool: 'grep', pattern: 'foo' });
      const events = log.replay('sess-1');
      assert.strictEqual(events[0].payload.tool, 'grep');
      assert.strictEqual(events[0].payload.pattern, 'foo');
    });

    it('should handle malformed string payloads gracefully', () => {
      log.append('sess-1', 'broken', 'not-json{{{');
      const events = log.replay('sess-1');
      assert.strictEqual(events.length, 1);
      assert.strictEqual(events[0].payload._raw, 'not-json{{{');
    });

    it('should throw if sessionId is missing', () => {
      assert.throws(() => log.replay(null), /sessionId is required/);
    });
  });

  describe('replaySince', () => {
    it('should return only events after the given timestamp', () => {
      log.append('sess-1', 'task.start', {}, '2026-01-01T00:00:00Z');
      log.append('sess-1', 'tool.call', {}, '2026-01-01T00:01:00Z');
      log.append('sess-1', 'task.complete', {}, '2026-01-01T00:02:00Z');

      const events = log.replaySince('sess-1', '2026-01-01T00:00:30Z');
      assert.strictEqual(events.length, 2);
      assert.strictEqual(events[0].eventType, 'tool.call');
      assert.strictEqual(events[1].eventType, 'task.complete');
    });

    it('should return empty if no events after timestamp', () => {
      log.append('sess-1', 'task.start', {}, '2026-01-01T00:00:00Z');
      const events = log.replaySince('sess-1', '2026-12-31T23:59:59Z');
      assert.strictEqual(events.length, 0);
    });

    it('should throw if afterTimestamp is missing', () => {
      assert.throws(() => log.replaySince('sess-1', null), /afterTimestamp is required/);
    });
  });

  describe('count', () => {
    it('should count events for a session', () => {
      log.append('sess-1', 'a', {});
      log.append('sess-1', 'b', {});
      log.append('sess-2', 'c', {});

      assert.strictEqual(log.count('sess-1'), 2);
      assert.strictEqual(log.count('sess-2'), 1);
    });

    it('should count all events when no sessionId given', () => {
      log.append('sess-1', 'a', {});
      log.append('sess-2', 'b', {});
      assert.strictEqual(log.count(), 2);
    });
  });

  describe('listSessions', () => {
    it('should list distinct session IDs', () => {
      log.append('sess-a', 'task.start', {});
      log.append('sess-b', 'task.start', {});
      log.append('sess-a', 'task.complete', {});

      const sessions = log.listSessions();
      assert.strictEqual(sessions.length, 2);
      assert.ok(sessions.includes('sess-a'));
      assert.ok(sessions.includes('sess-b'));
    });
  });

  describe('deleteSession', () => {
    it('should delete all events for a session', () => {
      log.append('sess-1', 'a', {});
      log.append('sess-1', 'b', {});
      log.append('sess-2', 'c', {});

      const deleted = log.deleteSession('sess-1');
      assert.strictEqual(deleted, 2);
      assert.strictEqual(log.count('sess-1'), 0);
      assert.strictEqual(log.count('sess-2'), 1);
    });

    it('should throw if sessionId is missing', () => {
      assert.throws(() => log.deleteSession(null), /sessionId is required/);
    });
  });

  describe('EventTypes', () => {
    it('should define standard event types', () => {
      assert.strictEqual(EventTypes.TASK_START, 'task.start');
      assert.strictEqual(EventTypes.TASK_COMPLETE, 'task.complete');
      assert.strictEqual(EventTypes.TOOL_CALL, 'tool.call');
      assert.strictEqual(EventTypes.FILE_EDITED, 'file.edited');
      assert.strictEqual(EventTypes.ERROR, 'error');
    });
  });
});
