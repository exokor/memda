'use strict';

// The per-(CTM session, prompt) edit counter the self-edit budget reads.
//
// In-memory by design. `session_edit_paths` is the durable, census-facing copy;
// this map only has to survive between the PreToolUse hook (which asks the question) and
// the PostToolUse hook (which counts the edit), so a process-local Map is the right
// weight — a DB write per tool call would buy nothing the budget can use.
//
// Two facts per session, both scoped to the CURRENT prompt:
//   edits      — how many Edit/Write/MultiEdit/NotebookEdit calls the session has made
//   delegated  — whether this prompt has launched a worker (PostToolUse, or the DB)
//   denies     — how many times each self-edit target (`denyKey`) was already refused
// `notePrompt` resets all of them; a stale session that never sees a reset simply ages out of
// the bounded map.

// Bounded so a long-lived CTM process cannot leak one entry per session it has ever seen.
const MAX_SESSIONS = 512;

// Bounded so one session's denial map cannot grow without limit either: the OLDEST key is dropped
// first (a denial key is `rule:target`, so the oldest is the least likely to repeat).
const MAX_DENY_KEYS = 64;

// The PreToolUse
// path asks `_delegationFromDb` for every tool call of every session in the fleet, and each ask
// was a FULL `worker_sessions` scan — one of the longest blocks on the hub's profile. The scan's
// answer is reused while it is younger than this, so a burst of hook calls
// shares one read. A lead's next tool call is normally far past 500 ms, so a worker launched
// this turn is still discovered within the turn.
const WORKER_LIST_TTL_MS = 500;

let _deps = {};
const promptCounters = new Map(); // sessionId -> { edits, delegated, promptAt, denies: Map }
let _liveWorkerRowsMemo = null; // { rows, at } — one fleet-wide scan, shared by every session

function configure(deps = {}) {
  _deps = deps || {};
}

// The module's clock. `now` is injectable (a test drives TTL expiry with it); production has no
// injected clock and reads Date.now().
function _nowMs() {
  const injected = _deps && _deps.now;
  const value = typeof injected === 'function' ? Number(injected()) : Date.now();
  return Number.isFinite(value) ? value : Date.now();
}

function _key(sessionId) {
  return typeof sessionId === 'string' ? sessionId : String(sessionId || '');
}

// Insert/re-insert so Map iteration order is least-recently-used first, then evict the
// oldest entries until the map is back inside its bound.
function _touch(id, entry) {
  promptCounters.delete(id);
  promptCounters.set(id, entry);
  while (promptCounters.size > MAX_SESSIONS) {
    const oldest = promptCounters.keys().next().value;
    if (oldest === undefined) break;
    promptCounters.delete(oldest);
  }
  return entry;
}

// A prompt boundary (or the first edit of a prompt, for a harness whose PostToolUse stream
// does not carry a prompt event). `promptAt` is epoch ms; the DB fallback compares it to
// worker_sessions.created_at (ISO 8601).
function notePrompt(sessionId) {
  const id = _key(sessionId);
  if (!id) return;
  _touch(id, {
    edits: 0, delegated: false, promptAt: _nowMs(), denies: new Map(),
  });
}

function _ensure(id) {
  let entry = promptCounters.get(id);
  if (!entry) {
    entry = {
      edits: 0, delegated: false, promptAt: _nowMs(), denies: new Map(),
    };
  }
  if (!(entry.denies instanceof Map)) entry.denies = new Map();
  return entry;
}

function noteEdit(sessionId) {
  const id = _key(sessionId);
  if (!id) return;
  const entry = _ensure(id);
  entry.edits += 1;
  _touch(id, entry);
}

function noteDelegation(sessionId) {
  const id = _key(sessionId);
  if (!id) return;
  const entry = _ensure(id);
  entry.delegated = true;
  _touch(id, entry);
}

// Record one refusal of `denyKey` for this session's prompt and return the new
// count (1 for the first). An empty id or key is a no-op that returns 0 — a seam with nothing to
// name must never invent a denial. The map is bounded: the oldest key goes first.
function noteDeny(sessionId, denyKey) {
  const id = _key(sessionId);
  const key = typeof denyKey === 'string' ? denyKey : String(denyKey == null ? '' : denyKey);
  if (!id || !key) return 0;
  const entry = _ensure(id);
  const next = (entry.denies.get(key) || 0) + 1;
  entry.denies.set(key, next);
  while (entry.denies.size > MAX_DENY_KEYS) {
    const oldest = entry.denies.keys().next().value;
    if (oldest === undefined) break;
    entry.denies.delete(oldest);
  }
  _touch(id, entry);
  return next;
}

// The fleet-wide `worker_sessions` list, reused from `_liveWorkerRowsMemo` while it is younger
// than WORKER_LIST_TTL_MS. Returns null (never a memoized answer) when there is no reader or the
// read throws, so a transient failure is retried on the next call instead of being cached.
function _liveWorkerRows() {
  const db = _deps && _deps.dbModule;
  if (!db || typeof db.listLiveWorkerSessions !== 'function') return null;
  const at = _nowMs();
  if (_liveWorkerRowsMemo && (at - _liveWorkerRowsMemo.at) < WORKER_LIST_TTL_MS) return _liveWorkerRowsMemo.rows;
  let rows;
  try { rows = db.listLiveWorkerSessions() || []; }
  catch { return null; /* REPORT: the ledger read failed — "unknown this call", never a cached answer */ }
  _liveWorkerRowsMemo = { rows, at };
  return rows;
}

// The Codex lead path has no PostToolUse tool name to observe, so a worker launched THIS
// prompt is discovered by reading worker_sessions directly: a row whose parent is the lead
// and whose created_at is at/after the prompt's start.
function _delegationFromDb(sessionId, promptAt) {
  const rows = _liveWorkerRows();
  if (!rows) return false;
  const since = Number(promptAt) || 0;
  for (const row of rows) {
    if (!row) continue;
    if (String(row.parent_ctm_session_id || '') !== String(sessionId)) continue;
    const createdAt = Date.parse(row.created_at);
    if (!Number.isFinite(createdAt)) continue;
    if (createdAt >= since) return true;
  }
  return false;
}

function snapshot(sessionId) {
  const id = _key(sessionId);
  const entry = id ? promptCounters.get(id) : null;
  if (!entry) return { editsThisPrompt: 0, promptHasDelegation: false, deniesThisPrompt: {} };
  return {
    editsThisPrompt: entry.edits,
    promptHasDelegation: entry.delegated || _delegationFromDb(id, entry.promptAt),
    // The policy takes this as a plain object so nothing in the tracker leaks into it.
    deniesThisPrompt: Object.fromEntries(entry.denies || []),
  };
}

// Test-only: drop every entry AND the injected deps so one test file cannot leak state into
// the next (`configure` re-injects the dbModule a test needs).
function _resetForTest() {
  promptCounters.clear();
  _liveWorkerRowsMemo = null;
  _deps = {};
}

module.exports = {
  MAX_SESSIONS,
  MAX_DENY_KEYS,
  WORKER_LIST_TTL_MS,
  configure,
  notePrompt,
  noteEdit,
  noteDelegation,
  noteDeny,
  snapshot,
  _resetForTest,
};
