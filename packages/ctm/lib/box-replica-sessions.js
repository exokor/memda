'use strict';

// The coordinator's
// SESSION READ over the box-DB replicas.
//
// WHAT IT ANSWERS. "Which sessions does box X have, and what did they say?" — read straight out of
// that box's replica (`<dataDir>/box-replicas/<box_uuid>/core.db` and `task-manager.db`, written by
// the receiver, opened read-only by lib/box-replica-read.js), so a box that is OFFLINE is still
// findable and readable. Every answer is labelled with the box name and the replica's `as_of`.
//
// THE TWO HALVES.
//   * `searchReplicaSessions({ replicas, openReplica, query, limit, nowMs })` — the pure search over a
//     list of replicas: a title match against the replica `core.db` `ctm_sessions` (falling back to
//     `session_titles`), PLUS the conversations in the replica `task-manager.db` that have NO
//     `ctm_sessions` row. Rows are in the fleet-search row shape (lib/fleet-session-lists.js
//     `searchFleet`/`dedupeFleetRows`), plus `box_uuid`, `box_name`, `as_of_ms`, an ISO `as_of` and
//     `source: 'replica'`.
//   * `readReplicaSessionPage({ boxUuid, sessionId, openReplica, offset, limit })` — the conversation
//     items of ONE session from the replica `task-manager.db`, in the page shape `memda_get_session`
//     uses (`sessions`/`messages`), plus `as_of`.
//
// NO SYNC I/O ON THE MAIN THREAD. The replica DBs can be multi-GB, so every SQLite read runs on a
// dedicated worker thread (`workers/box-replica-sessions-worker.js`) and the main-thread client here
// (`createReplicaSessionsClient`) only forwards calls. The `openReplica` handle is INJECTED into the
// pure functions, so the lib module never opens a replica itself and never requires better-sqlite3.
//
// BOUNDS. At most MAX_ROWS_PER_BOX (200) rows per box per search, and at most MAX_PAGE_LIMIT (200)
// items per page; the candidate scans are bounded too. The page OFFSET is clamped to MAX_PAGE_OFFSET
// (100000): it is forwarded straight from the route's `?offset=`, and SQLite walks every skipped row,
// so an unclamped offset would burn the single shared worker thread on one request.

const path = require('node:path');
const { Worker } = require('node:worker_threads');
const { workerOptions } = require('@memda/shared/worker-heap-options');

const MAX_ROWS_PER_BOX = 200;
const MAX_PAGE_LIMIT = 200;
// The page OFFSET ceiling. `ORDER BY … LIMIT ? OFFSET ?` makes SQLite walk every skipped row, and
// the offset arrives raw from the route's `?offset=`, so an unbounded value is a cheap denial of the
// single shared worker thread. Clamped, never rejected (a past-the-end page is a clean empty page).
const MAX_PAGE_OFFSET = 100_000;
const MAX_CANDIDATE_SESSIONS = 2_000;
const TITLE_MAX_CHARS = 120;
const DEFAULT_CALL_TIMEOUT_MS = 30_000;
// The two replica DBs a session read touches. `core.db` holds `ctm_sessions`/`session_titles`;
// `task-manager.db` (the firehose base file) holds the conversation items.
const CORE_DB = 'core.db';
const TASK_DB = 'task-manager.db';
// The fleet search's title tier (public/js/session-search-utils.js SEARCH_TIER.TITLE), so a replica
// row sorts beside a live title hit of the same class.
const REPLICA_TITLE_TIER = 90;

function _text(value) {
  return String(value == null ? '' : value);
}

function _intOr(value, fallback) {
  // A missing stamp (null/undefined/'') is the FALLBACK, not 0: `Number(null)` and `Number('')` are
  // both 0, so the "unknown as_of means now" callers would otherwise read a 1970 label.
  if (value === null || value === undefined || value === '') return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? Math.trunc(n) : fallback;
}

function _nowMs(nowMs) {
  try {
    const value = Number(typeof nowMs === 'function' ? nowMs() : nowMs);
    return Number.isFinite(value) && value > 0 ? Math.trunc(value) : Date.now();
  } catch {
    return Date.now(); // expected: a throwing injected clock degrades to the wall clock
  }
}

function _asOf(asOfMs) {
  const n = _intOr(asOfMs, null);
  return n === null ? '' : new Date(n).toISOString();
}

/** A title trimmed to TITLE_MAX_CHARS, whitespace-collapsed; '' when there is nothing to show. */
function _cleanTitle(value) {
  const text = _text(value).replace(/\s+/g, ' ').trim();
  return text.length > TITLE_MAX_CHARS ? text.slice(0, TITLE_MAX_CHARS) : text;
}

/** Case-insensitive substring match of `query` against `title`; an empty query matches everything. */
function _matches(title, query) {
  const q = _text(query).trim().toLowerCase();
  if (!q) return true;
  return _text(title).toLowerCase().includes(q);
}

/** One replica row in the fleet-search shape (lib/fleet-session-lists.js `listRowId`/`dedupeFleetRows`). */
function _replicaRow({ boxUuid, boxName, asOfMs, sessionId, title, titleSource, updatedAtMs }) {
  const asOf = _asOf(asOfMs);
  const ts = Number.isFinite(Number(updatedAtMs)) && Number(updatedAtMs) > 0
    ? new Date(Number(updatedAtMs)).toISOString()
    : '';
  return {
    id: sessionId,
    sessionId,
    source: 'replica',
    title,
    displayTitle: title,
    aiTitle: '',
    analysisTitle: '',
    firstMessage: '',
    userRenamed: false,
    isEmpty: false,
    userMsgCount: 0,
    modifiedAt: ts,
    timestamp: ts,
    updatedAtMs: Number.isFinite(Number(updatedAtMs)) ? Number(updatedAtMs) : 0,
    _tier: REPLICA_TITLE_TIER,
    _live: false,
    title_source: titleSource,
    machine_id: boxUuid,
    machine_name: boxName,
    box_uuid: boxUuid,
    box_name: boxName,
    as_of_ms: _intOr(asOfMs, null),
    as_of: asOf,
  };
}

// --- replica reads -------------------------------------------------------------------------------

function _safeAll(db, sql, params = []) {
  try {
    return db.prepare(sql).all(...params);
  } catch {
    // expected: a minimal/legacy replica lacks one of these tables — the read is an empty one
    return [];
  }
}

/** `ctm_sessions` rows (id + title) from the replica core.db; [] when the table is absent. */
function _coreSessions(core) {
  return _safeAll(core, 'SELECT id, title FROM ctm_sessions').map((row) => ({
    sessionId: _text(row && row.id),
    title: _cleanTitle(row && row.title),
  })).filter((row) => row.sessionId);
}

/** `session_titles` rows (session_id + title) from the replica core.db; [] when the table is absent. */
function _coreTitles(core) {
  const map = new Map();
  for (const row of _safeAll(core, 'SELECT session_id, title FROM session_titles')) {
    const id = _text(row && row.session_id);
    const title = _cleanTitle(row && row.title);
    if (id && title && !map.has(id)) map.set(id, title);
  }
  return map;
}

/** Distinct conversation session ids in the replica task-manager.db, bounded. */
function _taskSessionIds(task) {
  const rows = _safeAll(task, 'SELECT DISTINCT session_id FROM conversation_text_items_v2 LIMIT ?', [MAX_CANDIDATE_SESSIONS]);
  const ids = [];
  for (const row of rows) {
    const id = _text(row && row.session_id);
    if (id) ids.push(id);
  }
  return ids;
}

/** First visible `user_prompt` text per session in the replica task-manager.db, bounded. */
function _firstPrompts(task) {
  const rows = _safeAll(
    task,
    'SELECT t.session_id AS session_id, t.text AS text, p.position_key AS position_key, t.item_id AS item_id'
    + ' FROM conversation_text_items_v2 t'
    + ' JOIN conversation_item_placement_v2 p ON p.session_id = t.session_id AND p.stable_key = t.stable_key'
    + " WHERE t.kind = 'user_prompt' AND p.visible = 1"
    + ' ORDER BY t.session_id ASC, p.position_key ASC, t.item_id ASC'
    + ' LIMIT 20000',
  );
  const first = new Map();
  for (const row of rows) {
    const id = _text(row && row.session_id);
    if (id && !first.has(id)) first.set(id, _cleanTitle(row && row.text));
  }
  return first;
}

/**
 * Every candidate session of ONE box's replica as `{ sessionId, title, titleSource }`, deduped,
 * bounded to MAX_CANDIDATE_SESSIONS. The title precedence is:
 * a replica `session_titles.title`, else the `ctm_sessions.title`, else the first visible user_prompt
 * (marked `title_source: 'first_prompt'`).
 */
function _candidates(core, task) {
  const out = new Map();
  const coreRows = core ? _coreSessions(core) : [];
  const coreIds = new Set();
  const coreTitle = new Map();
  for (const row of coreRows) {
    coreIds.add(row.sessionId);
    if (row.title) coreTitle.set(row.sessionId, row.title);
  }
  const titled = core ? _coreTitles(core) : new Map();
  const first = task ? _firstPrompts(task) : new Map();
  // A replica that was not copied (or is not open) contributes no session ids of its own.
  const taskIds = task ? _taskSessionIds(task) : [];

  const put = (sessionId) => {
    if (!sessionId || out.size >= MAX_CANDIDATE_SESSIONS) return;
    if (out.has(sessionId)) return;
    let title = '';
    let titleSource = 'title';
    if (titled.has(sessionId)) title = titled.get(sessionId);
    else if (coreTitle.has(sessionId)) title = coreTitle.get(sessionId);
    else if (first.has(sessionId)) { title = first.get(sessionId); titleSource = 'first_prompt'; }
    out.set(sessionId, { sessionId, title, titleSource });
  };
  for (const row of coreRows) put(row.sessionId);
  // A task-manager conversation with NO `ctm_sessions` row is a session in its own right.
  for (const id of taskIds) {
    if (coreIds.has(id)) continue;
    put(id);
  }
  return [...out.values()];
}

/**
 * Search every replica's titles. `replicas` is `[{ box_uuid, box_name,
 * as_of_ms }]`; `openReplica(boxUuid, dbName, {dataDir})` returns a read-only better-sqlite3 handle
 * (or throws when the replica is missing). Returns `[{ box_uuid, box_name, as_of_ms, as_of, rows }]`,
 * one entry per box that has a replica with rows (or, when the query is empty, every session).
 *
 * Never throws: an unopenable replica is an empty box, not a failed fleet search.
 */
function searchReplicaSessions({ replicas, openReplica, query, limit, nowMs } = {}) {
  const now = _nowMs(nowMs);
  const cap = Math.min(MAX_ROWS_PER_BOX, Math.max(1, _intOr(limit, MAX_ROWS_PER_BOX) || MAX_ROWS_PER_BOX));
  const list = Array.isArray(replicas) ? replicas : [];
  const boxes = [];
  for (const replica of list) {
    if (!replica || typeof replica !== 'object') continue;
    const boxUuid = _text(replica.box_uuid).trim();
    const boxName = _text(replica.box_name);
    const asOfMs = _intOr(replica.as_of_ms, null);
    if (!boxUuid) continue;
    let core = null;
    let task = null;
    try { core = openReplica(boxUuid, CORE_DB); } catch { core = null; /* expected: no core.db replica */ }
    try { task = openReplica(boxUuid, TASK_DB); } catch { task = null; /* expected: no task-manager.db replica */ }
    if (core || task) {
      const rows = [];
      for (const candidate of _candidates(core, task)) {
        if (!_matches(candidate.title, query)) continue;
        rows.push(_replicaRow({
          boxUuid,
          boxName,
          asOfMs: asOfMs === null ? now : asOfMs,
          sessionId: candidate.sessionId,
          title: candidate.title,
          titleSource: candidate.titleSource,
          updatedAtMs: asOfMs,
        }));
        if (rows.length >= cap) break;
      }
      if (rows.length) boxes.push({ box_uuid: boxUuid, box_name: boxName, as_of_ms: asOfMs === null ? now : asOfMs, as_of: _asOf(asOfMs === null ? now : asOfMs), rows });
    }
  }
  return boxes;
}

/** Does this box's replica know the session — in `ctm_sessions`, or as conversation items? */
function _replicaHasSession(core, task, sessionId) {
  if (_safeAll(core, 'SELECT id FROM ctm_sessions WHERE id = ? LIMIT 1', [sessionId]).length > 0) return true;
  return _safeAll(task, 'SELECT session_id FROM conversation_text_items_v2 WHERE session_id = ? LIMIT 1', [sessionId]).length > 0;
}

/**
 * Which box owns this session? The caller of `memda_get_session` on the COORDINATOR does not know the
 * box (`box_uuid` is optional), so walk the given replicas in order and return the first whose
 * `core.db` `ctm_sessions` holds the id, or whose `task-manager.db` carries items for it:
 * `{ box_uuid, box_name, as_of_ms, as_of }`. `null` when no replica has it — never a guess.
 * Pure over the injected `openReplica`, like the readers above.
 */
function findReplicaSession({ replicas, openReplica, sessionId, nowMs } = {}) {
  const sid = _text(sessionId).trim();
  if (!sid) return null;
  const now = _nowMs(nowMs);
  for (const replica of Array.isArray(replicas) ? replicas : []) {
    if (!replica || typeof replica !== 'object') continue;
    const boxUuid = _text(replica.box_uuid).trim();
    if (!boxUuid) continue;
    let core = null;
    let task = null;
    try { core = openReplica(boxUuid, CORE_DB); } catch { core = null; /* expected: no core.db replica */ }
    try { task = openReplica(boxUuid, TASK_DB); } catch { task = null; /* expected: no task-manager.db replica */ }
    if (!_replicaHasSession(core, task, sid)) continue;
    const stamp = _intOr(replica.as_of_ms, null);
    const asOfMs = stamp === null ? now : stamp;
    return { box_uuid: boxUuid, box_name: _text(replica.box_name), as_of_ms: asOfMs, as_of: _asOf(asOfMs) };
  }
  return null;
}

function _closeQuietly(db) {
  if (db && typeof db.close === 'function') {
    try { db.close(); } catch { /* expected: an already-closed handle needs no close */ }
  }
}

function _roleOf(kind) {
  const k = _text(kind);
  if (k === 'user_prompt') return 'user';
  if (k.startsWith('assistant_')) return 'assistant';
  return 'system';
}

/** The conversation items of one session, in the page shape memda_get_session uses. */
function _pageItems(task, sessionId, offset, limit) {
  const rows = _safeAll(
    task,
    'SELECT t.item_id AS item_id, t.stable_key AS stable_key, t.session_id AS session_id, t.turn_id AS turn_id,'
    + ' t.kind AS kind, t.text AS text, t.provenance AS provenance, t.provider AS provider, t.model AS model,'
    + ' t.created_at_ms AS created_at_ms, t.updated_at_ms AS updated_at_ms, p.position_key AS position_key'
    + ' FROM conversation_text_items_v2 t'
    + ' JOIN conversation_item_placement_v2 p ON p.session_id = t.session_id AND p.stable_key = t.stable_key'
    + ' WHERE t.session_id = ? AND p.visible = 1'
    + ' ORDER BY p.position_key ASC, t.item_id ASC'
    + ' LIMIT ? OFFSET ?',
    [sessionId, limit, offset],
  );
  if (rows.length) {
    return rows.map((row) => ({
      session_id: _text(row.session_id),
      item_id: _intOr(row.item_id, 0),
      stable_key: _text(row.stable_key),
      position_key: _text(row.position_key),
      turn_id: _text(row.turn_id),
      kind: _text(row.kind),
      role: _roleOf(row.kind),
      text: _text(row.text),
      snippet: _text(row.text),
      provenance: _text(row.provenance),
      provider: _text(row.provider),
      model: _text(row.model),
      content_hash: '',
      created_at_ms: _intOr(row.created_at_ms, 0),
      updated_at_ms: _intOr(row.updated_at_ms, null),
    }));
  }
  // A legacy session with no v2 items: fall back to the flat `session_messages` table, same page shape.
  const legacy = _safeAll(
    task,
    'SELECT id, message_index, role, content, created_at FROM session_messages WHERE ctm_session_id = ? ORDER BY message_index ASC LIMIT ? OFFSET ?',
    [sessionId, limit, offset],
  );
  return legacy.map((row) => ({
    session_id: sessionId,
    item_id: _intOr(row.message_index, 0),
    stable_key: `msg-${_intOr(row.message_index, 0)}`,
    position_key: String(_intOr(row.message_index, 0)),
    turn_id: '',
    kind: _text(row.role) === 'user' ? 'user_prompt' : 'assistant_final',
    role: _text(row.role) || 'system',
    text: _text(row.content),
    snippet: _text(row.content),
    provenance: '',
    provider: '',
    model: '',
    content_hash: '',
    created_at_ms: 0,
    updated_at_ms: null,
  }));
}

/** The visible item count of one session (bounded probe; the page only needs the first page's total). */
function _pageTotal(task, sessionId) {
  const row = _safeAll(
    task,
    'SELECT COUNT(*) AS n FROM conversation_text_items_v2 t'
    + ' JOIN conversation_item_placement_v2 p ON p.session_id = t.session_id AND p.stable_key = t.stable_key'
    + ' WHERE t.session_id = ? AND p.visible = 1',
    [sessionId],
  )[0];
  return row ? _intOr(row.n, 0) : 0;
}

/**
 * The conversation items of ONE session from the replica task-manager.db. `openReplica`
 * is injected (see searchReplicaSessions). Returns `{ ok, found, session_id, box_uuid, box_name,
 * as_of_ms, as_of, offset, limit, total, count, items, messages, searched }` — `sessions`/`messages`
 * are the envelope keys memda_get_session reads, `items` an explicit alias.
 *
 * Never throws: an unopenable replica is a clean `found:false` page.
 */
function readReplicaSessionPage({ boxUuid, boxName, asOfMs, sessionId, openReplica, offset, limit, nowMs } = {}) {
  const now = _nowMs(nowMs);
  const uuid = _text(boxUuid).trim();
  const sid = _text(sessionId).trim();
  // Clamp the offset at BOTH ends. `_intOr` may yield a non-integer-safe or negative value from a
  // raw query string; `Math.max(0, …)` fixes the low end, `Math.min(MAX_PAGE_OFFSET, …)` the high one.
  const off = Math.min(MAX_PAGE_OFFSET, Math.max(0, _intOr(offset, 0) || 0));
  const lim = Math.min(MAX_PAGE_LIMIT, Math.max(1, _intOr(limit, MAX_PAGE_LIMIT) || MAX_PAGE_LIMIT));
  const asOf = asOfMs === null || asOfMs === undefined ? now : _intOr(asOfMs, now);
  const base = {
    ok: true,
    found: false,
    session_id: sid,
    box_uuid: uuid,
    box_name: _text(boxName),
    as_of_ms: asOf,
    as_of: _asOf(asOf),
    offset: off,
    limit: lim,
    total: 0,
    count: 0,
    sessions: [],
    items: [],
    messages: [],
    searched: [{ machine_id: uuid, machine_name: _text(boxName), status: 'replica', as_of: _asOf(asOf) }],
  };
  if (!uuid || !sid) return base;
  let task = null;
  try { task = openReplica(uuid, TASK_DB); } catch { task = null; /* expected: no task-manager.db replica */ }
  if (!task) return base;
  try {
    const total = _pageTotal(task, sid);
    const items = _pageItems(task, sid, off, lim);
    const sessions = total > 0 ? [{ session_id: sid, box_uuid: uuid, box_name: _text(boxName), as_of_ms: asOf, as_of: _asOf(asOf) }] : [];
    return { ...base, found: items.length > 0 || total > 0, total, count: items.length, sessions, items, messages: items };
  } catch {
    return base; // expected: a malformed replica is a clean empty page, never a thrown tool call
  }
}

// --- worker core ---------------------------------------------------------------------------------

/**
 * The worker-side core: the two operations the worker thread runs, with the real read-only replica
 * opener injected (lib/box-replica-read.js). Kept here so the worker file is a thin dispatcher.
 */
function createReplicaSessionsCore({ dataDir } = {}) {
  const dir = _text(dataDir);
  const realOpen = (boxUuid, dbName) => require('./box-replica-read').openReplica(boxUuid, dbName, { dataDir: dir });
  // The core OWNS the read-only handles it opens: `withHandles` records every handle the operation
  // opens and closes them all when it returns, so a multi-GB replica never leaks a file descriptor.
  // The pure functions never close — their `openReplica` is injected and owned by the caller.
  const withHandles = (fn) => {
    const handles = new Set();
    const opener = (boxUuid, dbName) => {
      const handle = realOpen(boxUuid, dbName);
      handles.add(handle);
      return handle;
    };
    try {
      return fn(opener);
    } finally {
      for (const handle of handles) _closeQuietly(handle);
    }
  };
  return {
    search(body = {}) {
      const replicas = Array.isArray(body.boxes)
        ? body.boxes.map((box) => ({
          box_uuid: _text(box && box.box_uuid),
          box_name: _text(box && box.box_name),
          as_of_ms: _intOr(box && box.as_of_ms, null),
        }))
        : [];
      return withHandles((openReplica) => ({
        boxes: searchReplicaSessions({ replicas, openReplica, query: body.query, limit: body.limit }),
      }));
    },
    page(body = {}) {
      return withHandles((openReplica) => readReplicaSessionPage({
        boxUuid: body.box_uuid,
        boxName: body.box_name,
        asOfMs: _intOr(body.as_of_ms, null),
        sessionId: body.session_id,
        openReplica,
        offset: body.offset,
        limit: body.limit,
      }));
    },
    find(body = {}) {
      const replicas = Array.isArray(body.boxes)
        ? body.boxes.map((box) => ({
          box_uuid: _text(box && box.box_uuid),
          box_name: _text(box && box.box_name),
          as_of_ms: _intOr(box && box.as_of_ms, null),
        }))
        : [];
      return withHandles((openReplica) => ({
        box: findReplicaSession({ replicas, openReplica, sessionId: body.session_id }),
      }));
    },
  };
}

// --- main-thread client --------------------------------------------------------------------------

/**
 * The main-thread client (the lib/box-replica-receiver-client.js model): ONE worker per process,
 * per-call timeout, `unref`'d so an idle client never holds the loop open. `search`/`page` forward
 * to the worker; a worker fault rejects, and every caller here catches it into an empty answer.
 */
function createReplicaSessionsClient({
  dataDir,
  WorkerClass = Worker,
  workerPath = path.join(__dirname, '..', 'workers', 'box-replica-sessions-worker.js'),
  callTimeoutMs = DEFAULT_CALL_TIMEOUT_MS,
  log = console.warn,
  // The timer functions are injectable so a test can observe a pending call's timer. Defaults are
  // the globals, so production behaviour is unchanged.
  setTimeoutFn = setTimeout,
  clearTimeoutFn = clearTimeout,
} = {}) {
  let worker = null;
  let stopping = false;
  let nextRequestId = 0;
  const pending = new Map();
  const timeoutMs = Number.isFinite(Number(callTimeoutMs)) ? Math.max(0, Number(callTimeoutMs)) : DEFAULT_CALL_TIMEOUT_MS;

  function _log(message) {
    try { log(message); } catch { /* expected: a log sink fault costs only the console line */ }
  }

  /** Drop one pending entry's timer; a missing/already-fired timer is fine. */
  function _clearTimer(entry) {
    if (!entry || !entry.timer) return;
    try { clearTimeoutFn(entry.timer); } catch { /* expected: an already-cleared timer needs no second clear */ }
  }

  // Reject every pending call AND disarm its timer. The old version cleared only the map, so a
  // worker `error`/`exit`/`stop()` left one armed timeout per in-flight call behind.
  function _rejectAll(error) {
    for (const [, entry] of pending) {
      _clearTimer(entry);
      entry.reject(error);
    }
    pending.clear();
  }

  function _ensureWorker() {
    if (worker) return worker;
    worker = new WorkerClass(workerPath, workerOptions('boxReplicaSessions', {
      workerData: { dataDir: String(dataDir || '') },
      env: { ...process.env },
    }));
    if (typeof worker.unref === 'function') {
      try { worker.unref(); } catch { /* expected: an unref fault costs nothing — stop() still terminates */ }
    }
    worker.on('message', (message) => {
      if (!message || typeof message !== 'object') return;
      const entry = pending.get(message.requestId);
      if (!entry) return;
      pending.delete(message.requestId);
      _clearTimer(entry);
      if (message.ok) entry.resolve(message.result);
      else {
        const error = new Error(String((message.error && message.error.message) || 'replica sessions worker failed'));
        if (message.error && message.error.code) error.code = message.error.code;
        entry.reject(error);
      }
    });
    worker.on('error', (error) => {
      _log(`[box-replica-sessions] worker fault: ${(error && error.message) || error}`);
      _rejectAll(error instanceof Error ? error : new Error(String(error)));
    });
    worker.on('exit', (code) => {
      if (!stopping && code !== 0) _log(`[box-replica-sessions] worker exited with code ${code}`);
      worker = null;
      _rejectAll(new Error(`replica sessions worker exited with code ${code}`));
    });
    return worker;
  }

  function _call(op, body) {
    const w = _ensureWorker();
    const requestId = `${process.pid}-${nextRequestId += 1}`;
    return new Promise((resolve, reject) => {
      const timer = timeoutMs > 0 ? setTimeoutFn(() => {
        pending.delete(requestId);
        const error = new Error(`replica sessions ${op} timed out after ${timeoutMs}ms`);
        error.code = 'replica_sessions_timeout';
        reject(error);
      }, timeoutMs) : null;
      if (timer && typeof timer.unref === 'function') timer.unref();
      pending.set(requestId, { resolve, reject, timer });
      w.postMessage({ requestId, op, body: body || {} });
    });
  }

  return {
    search: (body) => _call('search', body),
    page: (body) => _call('page', body),
    find: (body) => _call('find', body),
    stop() {
      stopping = true;
      const w = worker;
      worker = null;
      _rejectAll(new Error('replica sessions client stopped'));
      if (w) { try { w.terminate(); } catch { /* expected: a worker already gone needs no stop */ } }
    },
    status() { return { started: !!worker, pending: pending.size }; },
  };
}

// --- production wiring ---------------------------------------------------------------------------

let _client = null;

function _clientInstance() {
  if (!_client) {
    const dataDir = (() => { try { return require('./data-dir').getDataDir(); } catch { return ''; } })();
    _client = createReplicaSessionsClient({ dataDir });
  }
  return _client;
}

/** Test seam: drop the client singleton (and its worker). */
function _resetReplicaSessionsClientForTests() {
  if (_client && typeof _client.stop === 'function') {
    try { _client.stop(); } catch { /* expected: an already-stopped client needs no stop */ }
  }
  _client = null;
}

// The shared core-handle getter, set once at boot by the route registration
// (`setCoreDbGetter`). It lets the FLEET leg (lib/fleet-session-lists.js) see the same handle the
// route was seeded with, without this module — or that one — requiring the db module: that edge
// would pull the whole db.js forward closure into every test that loads a replica reader, which is
// what the test-reach hub ratchet counts (`tools/test-reach-lint.js`).
let _coreDbGetter = null;

/**
 * Install the coordinator's core-handle getter (called from
 * lib/api/pool-replica-sessions.js `register({ getDb })`, itself seeded by server/init/13.js). A
 * non-function clears it, so a test can restore the unset state.
 */
function setCoreDbGetter(fn) {
  _coreDbGetter = typeof fn === 'function' ? fn : null;
}

/**
 * The coordinator's core handle: the explicit `getDb` argument when it is a function, else the
 * shared getter `setCoreDbGetter` installed, else null. No getter ⇒ no handle ⇒ the ledger reads as
 * empty (the existing fault behaviour, never a throw) — in production the route always installs one.
 */
function _coreDb(getDb) {
  const getter = typeof getDb === 'function' ? getDb : _coreDbGetter;
  if (typeof getter !== 'function') return null;
  try {
    return getter();
  } catch {
    return null; // expected: a caller-supplied handle that throws is a missing ledger, not a fault
  }
}

/**
 * The coordinator's boxes with a usable replica: `[{ box_uuid, box_name, as_of_ms }]`.
 * A box counts when its `core.db` or `task-manager.db` replica file is present. Async (fs.promises)
 * and small — the heavy replica read is the worker's job.
 */
async function listReplicaBoxes({ dataDir, getDb, nowMs } = {}) {
  const dir = dataDir === undefined ? (() => { try { return require('./data-dir').getDataDir(); } catch { return ''; } })() : dataDir;
  const { listReplicas } = require('./box-replica-read');
  const rows = await listReplicas({ db: _coreDb(getDb), dataDir: dir, nowMs });
  const byBox = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    const uuid = _text(row && row.box_uuid).trim();
    const name = _text(row && row.db_name);
    if (!uuid || !row || row.file_present !== true) continue;
    if (name !== CORE_DB && name !== TASK_DB) continue;
    const entry = byBox.get(uuid) || { box_uuid: uuid, box_name: _text(row.box_name), as_of_ms: null };
    const asOf = _intOr(row.as_of_ms, null);
    if (asOf !== null && (entry.as_of_ms === null || asOf > entry.as_of_ms)) entry.as_of_ms = asOf;
    if (!entry.box_name && row.box_name) entry.box_name = _text(row.box_name);
    byBox.set(uuid, entry);
  }
  return [...byBox.values()];
}

/**
 * The fleet leg's default replica search: enumerate the boxes with a replica, then hand them to the
 * worker. Returns `{ boxes: [{ box_uuid, box_name, as_of_ms, as_of, rows }] }`; a fault is an empty
 * `{ boxes: [] }` — the fleet answer must still carry the live legs.
 */
async function searchLiveReplicaSessions({ query, limit, dataDir, getDb, nowMs, client } = {}) {
  let boxes = [];
  try { boxes = await listReplicaBoxes({ dataDir, getDb, nowMs }); } catch { return { boxes: [] }; }
  if (!boxes.length) return { boxes: [] };
  try {
    return await (client || _clientInstance()).search({ query: _text(query), limit, boxes });
  } catch {
    return { boxes: [] }; // expected: a dead worker is no replica legs, never a failed fleet search
  }
}

/**
 * Resolve WHICH box owns `sessionId`, from the replica ledger — the coordinator-side caller of
 * `memda_get_session` does not know the box. Returns `{ box_uuid, box_name, as_of_ms, as_of }` or
 * `null`; a fault is `null` (a miss), never a throw.
 */
async function findLiveReplicaSession({ sessionId, boxes, dataDir, getDb, nowMs, client } = {}) {
  const sid = _text(sessionId).trim();
  if (!sid) return null;
  let list = boxes;
  if (!Array.isArray(list)) {
    try { list = await listReplicaBoxes({ dataDir, getDb, nowMs }); } catch { return null; }
  }
  if (!list.length) return null;
  try {
    const answer = await (client || _clientInstance()).find({ session_id: sid, boxes: list });
    return (answer && answer.box) || null;
  } catch {
    return null; // expected: a dead worker is a miss, never a thrown tool call
  }
}

/**
 * The route's default page read. `boxUuid` is OPTIONAL: when it is absent (or the `_` sentinel the
 * id-only route form uses) the box is resolved from the replicas by session id via
 * `findLiveReplicaSession`. The name/`as_of` come from the ledger (main thread, small), and the
 * replica's conversation items are read on the worker. A fault is a clean `found:false` page — the
 * agent fallback must never see a thrown tool call.
 */
async function readLiveReplicaSessionPage({ boxUuid, boxName, asOfMs, sessionId, offset, limit, dataDir, getDb, nowMs, client } = {}) {
  const sid = _text(sessionId).trim();
  let uuid = _text(boxUuid).trim();
  if (uuid === '_') uuid = '';
  let name = _text(boxName);
  let stamp = _intOr(asOfMs, null);
  let ledger = [];
  try { ledger = await listReplicaBoxes({ dataDir, getDb, nowMs }); } catch { ledger = []; /* expected: no ledger ⇒ the page still answers, unlabelled */ }
  if (!Array.isArray(ledger)) ledger = [];
  if (!uuid && sid) {
    const found = await findLiveReplicaSession({ sessionId: sid, boxes: ledger, client });
    if (found) {
      uuid = _text(found.box_uuid).trim();
      if (!name) name = _text(found.box_name);
      if (stamp === null) stamp = _intOr(found.as_of_ms, null);
    }
  }
  if (uuid && (stamp === null || !name)) {
    const row = ledger.find((entry) => entry.box_uuid === uuid) || null;
    if (row) {
      if (!name) name = _text(row.box_name);
      if (stamp === null) stamp = _intOr(row.as_of_ms, null);
    }
  }
  try {
    return await (client || _clientInstance()).page({
      box_uuid: uuid, box_name: name, as_of_ms: stamp, session_id: sid, offset, limit,
    });
  } catch {
    return readReplicaSessionPage({
      boxUuid: uuid, boxName: name, asOfMs: stamp,
      sessionId: sid, openReplica: () => { throw new Error('replica_unavailable'); }, offset, limit, nowMs,
    });
  }
}

module.exports = {
  searchReplicaSessions,
  readReplicaSessionPage,
  findReplicaSession,
  createReplicaSessionsCore,
  createReplicaSessionsClient,
  listReplicaBoxes,
  searchLiveReplicaSessions,
  findLiveReplicaSession,
  readLiveReplicaSessionPage,
  setCoreDbGetter,
  _resetReplicaSessionsClientForTests,
  MAX_ROWS_PER_BOX,
  MAX_PAGE_LIMIT,
  MAX_PAGE_OFFSET,
  MAX_CANDIDATE_SESSIONS,
  TITLE_MAX_CHARS,
  DEFAULT_CALL_TIMEOUT_MS,
  CORE_DB,
  TASK_DB,
};
