'use strict';

// Inbox store.
//
// The Inbox is ONE record — `inbox_items` (migration 90) — that answers "what
// needs me?". This module is its only writer; the surfaces that PRODUCE items
// (jobs, approvals, connections, Slack) call addInboxItem from later work
// packages. Raw `FROM inbox_items` SQL stays in this storage layer, exactly
// like brain/knowledge-stats.js and brain/delegate-model-prefs-store.js.
//
// Factory shape mirrors brain/knowledge-stats.js: module.exports = ({ getDb }) => ({ ... })

const crypto = require('node:crypto');

const KINDS = Object.freeze(['job_result', 'job_paused', 'slack_message', 'approval', 'connection']);
const STATES = Object.freeze(['unread', 'read', 'done', 'dismissed']);
const DEFAULT_LIST_STATES = Object.freeze(['unread', 'read']);

const TITLE_MAX = 200;
const BODY_MAX = 8000;
const LIMIT_MIN = 1;
const LIMIT_MAX = 200;

function invalid(message) {
  const error = new Error(message);
  error.code = 'invalid_inbox_item';
  return error;
}

// Pagination cursor: "<created_at_ms>:<id>". `created_at_ms` alone is NOT
// unique (many items can share a millisecond), so the id is the tie-break and
// the cursor has to carry both — a bare timestamp re-serves or skips rows that
// share it. Malformed input is a caller error, not an empty page.
const CURSOR_PATTERN = /^(\d+):(.+)$/;

function invalidCursor(value) {
  const error = new Error(
    `before must be a "<created_at_ms>:<id>" cursor (got ${JSON.stringify(value == null ? value : String(value))})`
  );
  error.code = 'invalid_inbox_cursor';
  return error;
}

function parseCursor(before) {
  const match = CURSOR_PATTERN.exec(String(before));
  if (!match) throw invalidCursor(before);
  return { ms: Number(match[1]), id: match[2] };
}

function cursorOf(item) {
  return `${item.created_at_ms}:${item.id}`;
}

function assertKind(kind) {
  if (!KINDS.includes(kind)) {
    throw invalid(`kind must be one of ${KINDS.join(', ')} (got ${JSON.stringify(kind)})`);
  }
}

function assertState(state) {
  if (!STATES.includes(state)) {
    throw invalid(`state must be one of ${STATES.join(', ')} (got ${JSON.stringify(state)})`);
  }
}

// Truncate to `max` characters, replacing the last character with an ellipsis so
// the result stays AT the limit rather than one over it.
function truncate(value, max) {
  const text = String(value == null ? '' : value);
  if (text.length <= max) return text;
  return text.slice(0, max - 1) + '…';
}

function parsePayload(json) {
  if (typeof json !== 'string' || json === '') return {};
  try {
    const parsed = JSON.parse(json);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch (_error) {
    // expected: a payload_json written by an older/external writer may be
    // malformed; the item is still readable, so the payload degrades to {}.
    return {};
  }
}

function rowToItem(row) {
  if (!row) return null;
  return {
    id: row.id,
    kind: row.kind,
    title: row.title,
    body: row.body,
    source_ref: row.source_ref,
    thread_id: row.thread_id,
    priority: row.priority,
    state: row.state,
    dedupe_key: row.dedupe_key,
    payload: parsePayload(row.payload_json),
    created_at_ms: row.created_at_ms,
    updated_at_ms: row.updated_at_ms,
  };
}

function clampLimit(limit) {
  const n = Number(limit);
  if (!Number.isFinite(n)) return 50;
  return Math.min(LIMIT_MAX, Math.max(LIMIT_MIN, Math.trunc(n)));
}

// Name matters: tests/brain-module-deps-closure.test.js only recognises factory
// deps when the factory matches /function create\w+Module({...})/ — the convention
// every brain/ module follows (createKnowledgeStatsModule, ...). A `createInboxStore`
// spelling made `getDb` look like an un-passed brain.js top-level name.
function createInboxStoreModule({ getDb }) {
  const selectByDedupe = () => getDb().prepare('SELECT * FROM inbox_items WHERE dedupe_key = ?');
  const selectById = () => getDb().prepare('SELECT * FROM inbox_items WHERE id = ?');

  function addInboxItem(item = {}, { now = Date.now } = {}) {
    const {
      kind, title, body = '', sourceRef = null, threadId = null, priority = 0, dedupeKey, payload = {},
    } = item;
    assertKind(kind);
    if (typeof dedupeKey !== 'string' || dedupeKey.trim() === '') {
      throw invalid('dedupeKey must be a non-empty string');
    }
    const d = getDb();
    const at = now();
    const row = {
      id: 'inb_' + crypto.randomBytes(8).toString('hex'),
      kind,
      title: truncate(title, TITLE_MAX),
      body: truncate(body, BODY_MAX),
      source_ref: sourceRef == null ? null : String(sourceRef),
      thread_id: threadId == null ? null : String(threadId),
      priority: Number.isFinite(Number(priority)) ? Math.trunc(Number(priority)) : 0,
      dedupe_key: dedupeKey,
      payload_json: JSON.stringify(payload == null ? {} : payload),
      created_at_ms: at,
      updated_at_ms: at,
    };
    const result = d.prepare(`
      INSERT INTO inbox_items
        (id, kind, title, body, source_ref, thread_id, priority, state, dedupe_key, payload_json, created_at_ms, updated_at_ms)
      VALUES
        (@id, @kind, @title, @body, @source_ref, @thread_id, @priority, 'unread', @dedupe_key, @payload_json, @created_at_ms, @updated_at_ms)
      ON CONFLICT(dedupe_key) DO NOTHING
    `).run(row);
    if (result.changes === 0) {
      return { item: rowToItem(selectByDedupe().get(dedupeKey)), created: false };
    }
    return { item: rowToItem({ ...row, state: 'unread' }), created: true };
  }

  function listInboxItems({ state = DEFAULT_LIST_STATES, kind = null, limit = 50, before = null } = {}) {
    const states = Array.isArray(state) ? state : [state];
    if (states.length === 0) throw invalid('state must name at least one state');
    for (const value of states) assertState(value);
    if (kind != null) assertKind(kind);

    const size = clampLimit(limit);
    const conditions = [`state IN (${states.map(() => '?').join(', ')})`];
    const params = [...states];
    if (kind != null) {
      conditions.push('kind = ?');
      params.push(kind);
    }
    if (before != null) {
      const cursor = parseCursor(before);
      conditions.push('(created_at_ms < ? OR (created_at_ms = ? AND id < ?))');
      params.push(cursor.ms, cursor.ms, cursor.id);
    }
    // One row past the page decides next_before: a page that exactly exhausts
    // the table must report null, not advertise a cursor to an empty page.
    // `priority` is styling, never an order key — ordering by it would let a
    // high-priority row created between two pages be skipped by the cursor.
    const rows = getDb().prepare(`
      SELECT * FROM inbox_items
       WHERE ${conditions.join(' AND ')}
       ORDER BY created_at_ms DESC, id DESC
       LIMIT ?
    `).all(...params, size + 1);
    const hasMore = rows.length > size;
    const items = (hasMore ? rows.slice(0, size) : rows).map(rowToItem);
    return {
      items,
      next_before: hasMore ? cursorOf(items[items.length - 1]) : null,
    };
  }

  /**
   * Read one item back by the key its producer deduped on. The
   * column is UNIQUE, so this is a single-row read by definition; a key that was
   * never written (or was pruned) returns null rather than throwing, because the
   * caller is reconstructing a message it may legitimately no longer have.
   */
  function getInboxItemByDedupeKey(dedupeKey) {
    if (typeof dedupeKey !== 'string' || dedupeKey === '') return null;
    return rowToItem(selectByDedupe().get(dedupeKey));
  }

  function setInboxState(id, state, { now = Date.now } = {}) {
    assertState(state);
    const d = getDb();
    const result = d.prepare('UPDATE inbox_items SET state = ?, updated_at_ms = ? WHERE id = ?')
      .run(state, now(), id);
    if (result.changes === 0) return null;
    return rowToItem(selectById().get(id));
  }

  function inboxSummary() {
    const d = getDb();
    const unread = d.prepare("SELECT COUNT(*) AS n FROM inbox_items WHERE state = 'unread'").get().n;
    const approvals = d.prepare(
      "SELECT COUNT(*) AS n FROM inbox_items WHERE kind = 'approval' AND state IN ('unread','read')"
    ).get().n;
    return { unread, approvals_pending: approvals };
  }

  return { addInboxItem, listInboxItems, getInboxItemByDedupeKey, setInboxState, inboxSummary };
}

module.exports = createInboxStoreModule;
module.exports.KINDS = KINDS;
module.exports.STATES = STATES;
