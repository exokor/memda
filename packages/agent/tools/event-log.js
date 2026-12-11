// packages/agent/tools/event-log.js
// Inspired by OpenCode's SyncEvent system and event sourcing pattern
// (https://github.com/anomalyco/opencode, packages/opencode/src/sync/index.ts,
//  packages/opencode/src/sync/event.sql.ts)
// Bounded process-memory event log for active coding sessions.
'use strict';

const crypto = require('node:crypto');

/**
 * EventLog — bounded, non-durable event state for active coding sessions.
 *
 * OpenCode uses an event sourcing pattern with projectors and sequence IDs.
 * Memda simplifies this to a straightforward append + replay model:
 * - Events are appended with auto-incrementing IDs
 * - Replay returns events in order
 * - No projectors needed — consumers read events directly
 *
 * Tool and reasoning trajectory data must not be persisted in SQLite. The DB
 * handle is used only as a process-local identity so independent EventLog
 * wrappers around the same open handle share active state. State disappears
 * when the process/handle is gone; opt-in durable capture belongs in the
 * filesystem trajectory artifact writer.
 */
const storesByDb = new WeakMap();
const MAX_SESSIONS = 256;
const MAX_EVENTS_PER_SESSION = 10_000;

class EventLog {
  /**
   * @param {import('better-sqlite3').Database} db - SQLite database connection
   */
  constructor(db) {
    if (!db) throw new Error('EventLog requires a database connection');
    this._db = db;
    if (!storesByDb.has(db)) storesByDb.set(db, new Map());
    this._sessions = storesByDb.get(db);
  }

  /**
   * Compatibility no-op. Deliberately does not create a SQLite table.
   */
  ensureTable() {
    return undefined;
  }

  /**
   * Append an event to the log.
   *
   * @param {string} sessionId - Coding session identifier
   * @param {string} eventType - Event type (e.g., 'task.start', 'subtask.end', 'tool.call')
   * @param {object} [payload={}] - Event payload (serialized as JSON)
   * @param {string} [timestamp] - ISO timestamp (defaults to now)
   * @returns {{ id: string, sessionId: string, eventType: string, timestamp: string }}
   */
  append(sessionId, eventType, payload = {}, timestamp) {
    if (!sessionId) throw new Error('sessionId is required');
    if (!eventType) throw new Error('eventType is required');
    this.ensureTable();

    const id = crypto.randomUUID();
    const ts = timestamp || new Date().toISOString();
    let payloadStr;
    try { payloadStr = typeof payload === 'string' ? payload : JSON.stringify(payload); }
    catch { payloadStr = '{}'; }
    let events = this._sessions.get(sessionId);
    if (!events) {
      if (this._sessions.size >= MAX_SESSIONS) this._sessions.delete(this._sessions.keys().next().value);
      events = [];
      this._sessions.set(sessionId, events);
    } else {
      this._sessions.delete(sessionId);
      this._sessions.set(sessionId, events);
    }
    events.push({ id, session_id: sessionId, event_type: eventType, payload: payloadStr, timestamp: ts });
    if (events.length > MAX_EVENTS_PER_SESSION) events.splice(0, events.length - MAX_EVENTS_PER_SESSION);

    return { id, sessionId, eventType, timestamp: ts };
  }

  /**
   * Replay all events for a session, in chronological order.
   *
   * @param {string} sessionId
   * @returns {Array<{ id, sessionId, eventType, payload, timestamp }>}
   */
  replay(sessionId) {
    if (!sessionId) throw new Error('sessionId is required');
    this.ensureTable();

    return [...(this._sessions.get(sessionId) || [])]
      .sort((left, right) => left.timestamp.localeCompare(right.timestamp))
      .map(_deserializeRow);
  }

  /**
   * Replay events for a session after a given timestamp (incremental replay).
   * Useful for catching up on events since a known checkpoint.
   *
   * @param {string} sessionId
   * @param {string} afterTimestamp - ISO timestamp; only events strictly after this are returned
   * @returns {Array<{ id, sessionId, eventType, payload, timestamp }>}
   */
  replaySince(sessionId, afterTimestamp) {
    if (!sessionId) throw new Error('sessionId is required');
    if (!afterTimestamp) throw new Error('afterTimestamp is required');
    this.ensureTable();

    return this.replay(sessionId).filter((event) => event.timestamp > afterTimestamp);
  }

  /**
   * Get the count of events for a session.
   * @param {string} sessionId
   * @returns {number}
   */
  count(sessionId) {
    this.ensureTable();
    if (sessionId) {
      return (this._sessions.get(sessionId) || []).length;
    }
    let total = 0;
    for (const events of this._sessions.values()) total += events.length;
    return total;
  }

  /**
   * List distinct session IDs that have events.
   * @returns {string[]}
   */
  listSessions() {
    this.ensureTable();
    return [...this._sessions.keys()];
  }

  /**
   * Delete all events for a session.
   * @param {string} sessionId
   * @returns {number} Number of deleted events
   */
  deleteSession(sessionId) {
    if (!sessionId) throw new Error('sessionId is required');
    this.ensureTable();
    const deleted = (this._sessions.get(sessionId) || []).length;
    this._sessions.delete(sessionId);
    return deleted;
  }
}

// ── Standard event types for coding sessions ──
// Modeled after OpenCode's sync event types
const EventTypes = {
  TASK_START: 'task.start',
  TASK_COMPLETE: 'task.complete',
  TASK_ERROR: 'task.error',
  SUBTASK_START: 'subtask.start',
  SUBTASK_END: 'subtask.end',
  TOOL_CALL: 'tool.call',
  TOOL_RESULT: 'tool.result',
  LLM_REQUEST: 'llm.request',
  LLM_RESPONSE: 'llm.response',
  FILE_EDITED: 'file.edited',
  FILE_CREATED: 'file.created',
  ERROR: 'error',
};

// ── Helper ──

function _deserializeRow(row) {
  let payload = {};
  try {
    payload = row.payload ? JSON.parse(row.payload) : {};
  } catch {
    payload = { _raw: row.payload };
  }
  return {
    id: row.id,
    sessionId: row.session_id,
    eventType: row.event_type,
    payload,
    timestamp: row.timestamp,
  };
}

module.exports = { EventLog, EventTypes, MAX_EVENTS_PER_SESSION, MAX_SESSIONS };
