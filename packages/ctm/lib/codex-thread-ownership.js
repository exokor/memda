'use strict';

// Pure ownership classification for a Codex thread's agent_sessions row.
// Must run on the main thread AND inside workers/read-pool-worker.js: no
// require('../server'), no `sessions` map, no process globals. Every
// dependency is DI'd through the `coreDb` handle and the `q` query object.

function _hasTable(db, table) {
  try {
    return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);
  } catch (error) {
    // Schema-probe failure (e.g. a locked/closed handle): treat as absent so
    // callers fall back to the "no such table" path instead of throwing.
    return false;
  }
}

function _hasColumn(db, table, column) {
  try {
    const rows = db.prepare(`PRAGMA table_info(${table})`).all();
    return rows.some((row) => row.name === column);
  } catch (error) {
    // Same rationale as _hasTable: an unreadable schema means "assume the
    // column is missing" rather than surfacing a pragma error to the caller.
    return false;
  }
}

// (perf): classifyCodexThreadOwner() re-runs the same three schema
// probes (agent_sessions table, agent_sessions.provider_resume_id column, startup_tasks table)
// on every call, even though a given db handle's schema never changes for the lifetime of that
// handle. Memoize per-handle so each probe only ever executes once per db. Lazy per-field: a
// call path that never needs a given probe (e.g. the early no-row return when agent_sessions is
// missing) still never runs it, matching pre-memoization behavior exactly -- only REPEATED work
// on an already-probed handle is what's eliminated.
const _schemaProbeCache = new WeakMap();

function _getSchemaProbe(db) {
  let probe = _schemaProbeCache.get(db);
  if (!probe) {
    probe = {};
    _schemaProbeCache.set(db, probe);
  }
  return probe;
}

function _hasTableCached(db, table, cacheKey) {
  const probe = _getSchemaProbe(db);
  if (!(cacheKey in probe)) probe[cacheKey] = _hasTable(db, table);
  return probe[cacheKey];
}

function _hasColumnCached(db, table, column, cacheKey) {
  const probe = _getSchemaProbe(db);
  if (!(cacheKey in probe)) probe[cacheKey] = _hasColumn(db, table, column);
  return probe[cacheKey];
}

function _id(value) {
  return String(value == null ? '' : value).trim();
}

function _unowned(reason) {
  return { state: 'unowned', ownerCtmSessionId: '', reclaimable: true, reason };
}

/**
 * @param {import('better-sqlite3').Database} coreDb   handle with agent_sessions (+ startup_tasks if present)
 * @param {object} q
 * @param {string} q.agentSessionId        canonical agent id (rollout session_meta.id)
 * @param {string} [q.providerResumeId]    codex thread id when it differs from agentSessionId
 * @param {string} q.requestingCtmSessionId
 * @param {Iterable<string>} [q.liveCtmSessionIds=[]]   ids of sessions live in the calling process
 * @param {(err: Error) => void} [q.onError]  optional error reporter for a thrown owner-lookup query
 * @returns {{
 *   state: 'unowned' | 'owned_by_requester' | 'self_linked' | 'owned_by_other',
 *   ownerCtmSessionId: string,   // '' when unowned
 *   reclaimable: boolean,        // true for unowned | owned_by_requester | self_linked
 *   reason: string               // 'no-row' | 'same-tab' | 'self-link-no-tab' | 'self-link-is-live-tab' | 'self-link-has-startup-task' | 'foreign-owner'
 * }}
 */
function classifyCodexThreadOwner(coreDb, q = {}) {
  const agentSessionId = _id(q.agentSessionId);
  if (!agentSessionId) return _unowned('no-row');

  const requestingCtmSessionId = _id(q.requestingCtmSessionId);
  const providerResumeId = _id(q.providerResumeId);
  const liveCtmSessionIds = new Set();
  for (const value of (q.liveCtmSessionIds || [])) {
    const id = _id(value);
    if (id) liveCtmSessionIds.add(id);
  }
  const onError = typeof q.onError === 'function' ? q.onError : null;

  if (!coreDb || !_hasTableCached(coreDb, 'agent_sessions', 'agentSessions')) return _unowned('no-row');

  let owner = '';
  try {
    if (_hasColumnCached(coreDb, 'agent_sessions', 'provider_resume_id', 'providerResumeId')) {
      const secondParam = providerResumeId || agentSessionId;
      owner = _id(coreDb.prepare(`
        SELECT ctm_session_id
          FROM agent_sessions
         WHERE agent_session_id = ?
        UNION ALL
        SELECT ctm_session_id
          FROM agent_sessions
         WHERE provider_resume_id = ? AND agent_session_id <> ?
        LIMIT 1
      `).get(agentSessionId, secondParam, agentSessionId)?.ctm_session_id);
    } else {
      owner = _id(coreDb.prepare(`
        SELECT ctm_session_id FROM agent_sessions WHERE agent_session_id = ? LIMIT 1
      `).get(agentSessionId)?.ctm_session_id);
    }
  } catch (error) {
    // A thrown owner-lookup query must never block a real tab's restore.
    // Report it (if the caller wired a sink) and fail open to "unowned" —
    // the resolver will simply proceed as if there is no claimed owner.
    if (onError) onError(error);
    return _unowned('no-row');
  }

  if (!owner) return _unowned('no-row');
  if (owner === requestingCtmSessionId) {
    return { state: 'owned_by_requester', ownerCtmSessionId: owner, reclaimable: true, reason: 'same-tab' };
  }

  const isSelfLink = owner === agentSessionId || (providerResumeId && owner === providerResumeId);
  if (!isSelfLink) {
    return { state: 'owned_by_other', ownerCtmSessionId: owner, reclaimable: false, reason: 'foreign-owner' };
  }

  if (liveCtmSessionIds.has(owner)) {
    return { state: 'owned_by_other', ownerCtmSessionId: owner, reclaimable: false, reason: 'self-link-is-live-tab' };
  }

  let hasStartupTask = false;
  if (_hasTableCached(coreDb, 'startup_tasks', 'startupTasks')) {
    try {
      hasStartupTask = !!coreDb.prepare('SELECT 1 FROM startup_tasks WHERE ctm_session_id = ?').get(owner);
    } catch (error) {
      // Same fail-open rationale as the owner lookup above: an unreadable
      // startup_tasks table must not turn a reclaimable self-link into a
      // false-positive foreign block.
      if (onError) onError(error);
      hasStartupTask = false;
    }
  }
  if (hasStartupTask) {
    return { state: 'owned_by_other', ownerCtmSessionId: owner, reclaimable: false, reason: 'self-link-has-startup-task' };
  }

  return { state: 'self_linked', ownerCtmSessionId: owner, reclaimable: true, reason: 'self-link-no-tab' };
}

function reclaimOptionsFor(classification) {
  return classification.reclaimable && classification.state === 'self_linked' ? { allowReclaim: true } : undefined;
}

module.exports = {
  classifyCodexThreadOwner,
  reclaimOptionsFor,
  OWNER_STATES: Object.freeze(['unowned', 'owned_by_requester', 'self_linked', 'owned_by_other']),
};
