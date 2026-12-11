'use strict';
const S = require('../state');
const MAX_PROVIDER_SESSIONS = 200;
const MAX_DELEGATION_DEPTH = 4;
const MAX_NATIVE_SOURCES = 200;
const SOURCE_CATALOG_DEFAULT_LIMIT = 200;
const SOURCE_CATALOG_MAX_LIMIT = 200;
const AGENT_PATH_COLUMN = 'jsonl_path';



// Column-presence guard, copied from the retired legacy ingester so a core db
// predating a column reads as columnless instead of throwing.
function tableColumns(db, table) {
  try {
    return new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((row) => row.name));
  } catch {
    // expected: a database without the table reads as columnless; discovery then yields nothing.
    return new Set();
  }
}

function jsonIds(ids) {
  return JSON.stringify(Array.isArray(ids) ? ids.filter((id) => id != null) : []);
}

function hasAll(columns, names) {
  return names.every((name) => columns.has(name));
}

function numberOrNull(value) {
  if (value == null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function textOrNull(value) {
  if (value == null) return null;
  const text = String(value);
  return text === '' ? null : text;
}

// A timestamp as epoch ms, or null when it is UNKNOWN. `agent_sessions.modified_at` is written
// as an ISO string or SQLite's `datetime('now')` (UTC, no zone marker), so the naive form is
// normalized to UTC before parsing rather than read as local time. An unparseable value is
// unknown -- never 0, which would read as "the epoch".
function parseTimestampMs(value) {
  const raw = textOrNull(value);
  if (raw == null) return null;
  if (/^\d{13}$/.test(raw)) return Number(raw); // an epoch-ms string written by an older writer
  const normalized = /^\d{4}-\d\d-\d\d[ T]\d\d:\d\d:\d\d(?:\.\d{1,6})?$/.test(raw)
    ? `${raw.replace(' ', 'T')}Z`
    : raw;
  const ms = Date.parse(normalized);
  return Number.isFinite(ms) ? ms : null;
}

// One consistent snapshot for revision + totals + rows. A deferred read transaction is legal
// on a read-only connection and is what keeps the page from mixing a revision with rows from a
// different commit. A handle without `transaction` (a stub in a unit test) reads directly.
function readTransaction(db, fn) {
  if (!db || typeof db.transaction !== 'function') return fn();
  return db.transaction(fn)();
}

// A provider/native source row's internal source identity. `source_path` is INTERNAL IPC ONLY:
// the public API strips absolute paths before a response leaves the process.
//
// `hasPathColumn` is the ONE required column; the metric columns arrive as NULL when the core db
// does not carry them (see the granular selects in resolveScope), so the path is still reported and
// only the metric is unknown. The size/mtime metrics describe a PATH: a row with no known transcript
// path has no expected source metrics at all, and reporting a column default of 0 would read as
// "an empty file" rather than "unknown".
function agentSourceFields(row, hasPathColumn) {
  const path = hasPathColumn && row && row.jsonl_path != null && row.jsonl_path !== ''
    ? String(row.jsonl_path)
    : null;
  if (path == null) {
    return {
      source_path: null,
      expected_size: null,
      expected_modified_at: null,
      expected_compact_bak_size: null,
    };
  }
  const modified = row.modified_at == null || row.modified_at === '' ? null : String(row.modified_at);
  return {
    source_path: path,
    expected_size: numberOrNull(row.file_size),
    expected_modified_at: modified,
    // A Claude compact pair's `file_size` is live .jsonl + .jsonl.bak, while usage_files
    // records the LIVE file's own size. Keeping the bak component lets the coverage comparison
    // subtract it instead of calling every compacted session stale.
    expected_compact_bak_size: numberOrNull(row.compact_bak_size),
  };
}

/**
 * The generation BOUNDARIES of a delegated worker, from its own runtime record, as
 * millisecond epoch ends indexed by generation (`ends[g-1]` is the end of generation g).
 *
 * A worker on its first generation has no earlier generation to bound: `[]` is an EXACT window, not
 * a missing one. Anything else is usable only when the runtime lists generations contiguous from 1,
 * each with a parseable `terminalAt`, and the list covers exactly the generations before the running
 * one (or includes it). `null` means the boundaries are unusable -- the caller then reports a named
 * gap instead of guessing which generation a call belongs to.
 *
 * @param {*} generation the worker's own (integer >= 1) generation counter
 * @param {*} runtimeJson the worker_sessions.runtime_json TEXT column
 * @returns {number[]|null}
 */
function generationEndsMs(generation, runtimeJson) {
  if (!Number.isInteger(generation) || generation < 1) return null;
  if (generation === 1) return [];
  let parsed = null;
  try {
    parsed = JSON.parse(runtimeJson);
  } catch {
    /* expected: legacy or empty runtime_json */
  }
  const listed = parsed && Array.isArray(parsed.generations) ? parsed.generations : null;
  const count = listed ? listed.length : 0;
  if (count !== generation - 1 && count !== generation) return null;
  const generations = [...listed].sort((a, b) => Number(a?.generation) - Number(b?.generation));
  const ends = [];
  for (const [index, entry] of generations.entries()) {
    if (Number(entry?.generation) !== index + 1) return null;
    const terminal = Date.parse(entry?.terminalAt);
    if (!Number.isFinite(terminal)) return null;
    ends.push(terminal);
  }
  return ends;
}

/**
 * The LAUNCH facts of one delegated worker:
 * every generation of it a lead transcript launched, as
 * `{generation, at_ms, caller_tool_use_id, arg_key}`.
 *
 * The worker row itself is the durable record of the launch -- `created_at` is when generation 1
 * was created, and each continuation receipt is when that later generation was resumed -- while the
 * lead's own tool-call id (`callerToolUseId`, written beside the launch) is the EXACT key
 * back to the call. Neither is a transcript read: this is core-db state, and it is what lets the
 * read side resolve a worker whose launch the lead's transcript never recorded as accepted.
 *
 *   * generation 1: from `runtime_json.delegationInvocations[]` entries that name generation 1 (or
 *     name none at all -- a row written before the field existed is still generation 1, the same
 *     reading `parseDelegationResult` applies to a legacy result), with the brief file the launch
 *     was made with (`launch_json.originalBriefPath`). A worker with NO invocation entries still
 *     gets its generation-1 launch: `created_at` plus the brief path is the evidence the launch
 *     happened, and its call id is the only part that is unknown.
 *   * generation >= 2: from `runtime_json.continuations[]`, each naming the generation it started
 *     (`receivedAt`), with the ARGUMENT being the worker's own CTM id -- the id a resume call is
 *     made with.
 *
 * `arg_key` is only ever a NONEMPTY STRING: a launch whose recorded value is absent or another
 * type carries no argument evidence, and a value that is not a string can never equal a parsed
 * argument. Malformed JSON yields `[]` rather than throwing: this is a read model, and a worker
 * whose runtime record is unreadable is one whose launches are UNKNOWN, never one that fails a page.
 *
 * @param {object} row the worker_sessions row (runtime_json / launch_json / created_at selected)
 * @param {string} workerId the worker's own CTM session id
 * @returns {Array<{generation: number, at_ms: number|null, caller_tool_use_id: string|null, arg_key: string|null}>}
 */
function workerLaunches(row, workerId) {
  const launches = [];
  let runtime = null;
  try {
    runtime = JSON.parse(row && row.runtime_json);
  } catch {
    /* expected: legacy or empty runtime_json; the launch facts then carry no call id */
  }
  let launch = null;
  try {
    launch = JSON.parse(row && row.launch_json);
  } catch {
    /* expected: legacy or empty launch_json; the launch facts then carry no argument key */
  }
  const briefPath = launch && typeof launch === 'object' && typeof launch.originalBriefPath === 'string'
    && launch.originalBriefPath !== ''
    ? launch.originalBriefPath
    : null;
  const atMs = parseTimestampMs(row && row.created_at);
  // A call id is only ever a NONEMPTY STRING: a value of another type is absence, and can never be
  // matched against a transcript's own call id by accident.
  const callIdOf = (value) => (typeof value === 'string' && value !== '' ? value : null);
  const invocations = runtime && typeof runtime === 'object' && Array.isArray(runtime.delegationInvocations)
    ? runtime.delegationInvocations
    : null;
  // `workerGeneration === 1` or ABSENT is generation 1 -- the same default the delegation result
  // carries, applied to the launch record itself.
  const firstGeneration = (invocations || []).filter((entry) => entry && typeof entry === 'object'
    && (entry.workerGeneration === undefined || entry.workerGeneration === null || entry.workerGeneration === 1));
  if (firstGeneration.length === 0) {
    launches.push({ generation: 1, at_ms: atMs, caller_tool_use_id: null, arg_key: briefPath });
  } else {
    for (const entry of firstGeneration) {
      launches.push({
        generation: 1,
        at_ms: atMs,
        caller_tool_use_id: callIdOf(entry.callerToolUseId),
        arg_key: briefPath,
      });
    }
  }
  const continuations = runtime && typeof runtime === 'object' && Array.isArray(runtime.continuations)
    ? runtime.continuations
    : [];
  for (const entry of continuations) {
    if (!entry || typeof entry !== 'object') continue;
    if (!Number.isInteger(entry.generation) || entry.generation < 2) continue;
    launches.push({
      generation: entry.generation,
      at_ms: parseTimestampMs(entry.receivedAt),
      caller_tool_use_id: callIdOf(entry.callerToolUseId),
      // A resume names the worker it resumes: the id IS the argument.
      arg_key: typeof workerId === 'string' && workerId !== '' ? workerId.toLowerCase() : null,
    });
  }
  return launches;
}

// The scope owner predicate, expressed so SQLite resolves it through INDEXES. The legacy form
// `a.ctm_session_id = @ctm OR c.id = @ctm` cannot use an index for an OR across the LEFT JOIN and
// degrades to a full scan of `agent_sessions` — a per-call cost that grows with the table and is
// paid once per visited session. The IN-subquery form SEEKS instead: the first arm
// uses `idx_agent_ctm` on `agent_sessions(ctm_session_id)`, the second the `ctm_sessions` primary
// key. Each arm appears only when its column/table is present, and the second arm is exactly what
// `c.id = @ctm` meant under the LEFT JOIN: an agent row whose own id is @ctm AND a `ctm_sessions`
// row with that id exists (the LEFT JOIN's own null row can never equal @ctm). Results are
// identical, row for row, including ordering and LIMIT.
function ownerPredicateSql(hasCtmColumn, hasCtmSessions) {
  const arms = [
    hasCtmColumn ? 'SELECT agent_session_id FROM agent_sessions WHERE ctm_session_id = @ctm' : null,
    hasCtmSessions ? 'SELECT c2.id FROM ctm_sessions c2 WHERE c2.id = @ctm' : null,
  ].filter(Boolean);
  return arms.length === 0 ? null : `a.agent_session_id IN (${arms.join(' UNION ')})`;
}

// Test seam: the owner predicate resolveScope builds for a core db's schema, so the index test can
// assert the exact SQL text and rebuild the legacy OR form for a parity check.
function scopeOwnerSql(coreDb) {
  const cols = tableColumns(coreDb, 'agent_sessions');
  return ownerPredicateSql(cols.has('ctm_session_id'), tableColumns(coreDb, 'ctm_sessions').has('id'));
}

/**
 * The provider sessions whose ledger rows belong to one CTM session, plus
 * the durable coverage of that mapping: which sources are expected, and which mappings or
 * paths are unknown.
 *
 * @param {object} coreDb an open READONLY core handle (the read pool's flip-aware routed handle)
 * @param {string} ctmSessionId
 * @returns {{provider_sessions: Array<object>, native_sources: Array<object>,
 *            delegated_ctm_sessions: string[],
 *            workers: Array<{ctm_session_id: string, generation: number|null, generation_ends_ms: number[]|null,
 *                             launches: Array<{generation: number, at_ms: number|null,
 *                                              caller_tool_use_id: string|null, arg_key: string|null}>}>,
 *            missing_mappings: Array<object>,
 *            scope_truncated: boolean, truncation_reasons: string[],
 *            last_context: object|null}}
 */
function resolveScope(coreDb, ctmSessionId) {
  const rootId = String(ctmSessionId || '').trim();
  const providerSessions = [];
  const nativeSources = [];
  const delegatedCtmSessions = [];
  const workers = [];
  const missingMappings = [];
  const truncationReasons = [];
  let lastContext = null;

  const result = () => ({
    provider_sessions: providerSessions,
    native_sources: nativeSources,
    delegated_ctm_sessions: delegatedCtmSessions,
    workers,
    missing_mappings: missingMappings,
    scope_truncated: truncationReasons.length > 0,
    truncation_reasons: truncationReasons,
    last_context: lastContext,
  });
  const truncate = (reason) => {
    if (!truncationReasons.includes(reason)) truncationReasons.push(reason);
  };
  if (!rootId) return result();

  const cols = tableColumns(coreDb, 'agent_sessions');
  if (!['agent_session_id', 'provider'].every((name) => cols.has(name))) return result();
  const hasCtmColumn = cols.has('ctm_session_id');
  const hasParent = cols.has('parent_agent_session_id');
  const hasCtmSessions = tableColumns(coreDb, 'ctm_sessions').has('id');
  // A CTM id can name a provider session through either the column or the legacy
  // ctm_sessions.id join; with neither present nothing can be attributed.
  if (!hasCtmColumn && !hasCtmSessions) return result();

  // Per-column presence, never one all-or-nothing set: a core db that carries `jsonl_path` but not
  // (say) `compact_bak_size` still knows a real source, and the missing metric is selected as NULL.
  const hasPathColumn = cols.has(AGENT_PATH_COLUMN);
  const hasTokenColumns = cols.has('tokens_ctx') && cols.has('tokens_updated_at');
  const metricSelect = (name) => (cols.has(name) ? `a.${name}` : 'NULL');
  const owner = hasCtmColumn ? "NULLIF(a.ctm_session_id, '')" : 'NULL';
  const ownerMatch = ownerPredicateSql(hasCtmColumn, hasCtmSessions);
  const join = hasCtmSessions ? 'LEFT JOIN ctm_sessions c ON c.id = a.agent_session_id' : '';
  const sourceSelect = hasPathColumn
    ? `, a.${AGENT_PATH_COLUMN} AS jsonl_path, ${S.AGENT_METRIC_COLUMNS.map((name) => `${metricSelect(name)} AS ${name}`).join(', ')}`
    : '';
  const tokenSelect = hasTokenColumns
    ? `, a.tokens_ctx AS tokens_ctx, ${S.AGENT_TOKEN_COLUMNS.filter((name) => name !== 'tokens_ctx').map((name) => `${metricSelect(name)} AS ${name}`).join(', ')}`
    : '';
  const rootSelect = `
    SELECT a.agent_session_id AS session_id,
           lower(COALESCE(a.provider, '')) AS provider,
           COALESCE(${owner}${hasCtmSessions ? ', c.id' : ''}) AS ctm_session_id${sourceSelect}${tokenSelect}
      FROM agent_sessions a
      ${join}
     WHERE lower(COALESCE(a.provider, '')) IN ('claude', 'codex', 'dsh')`;

  // One probe row past the cap: the walk stops at exactly MAX_PROVIDER_SESSIONS and says so.
  const providersFor = coreDb.prepare(`${rootSelect}
       ${hasParent ? "AND COALESCE(a.parent_agent_session_id, '') = ''" : ''}
       AND (${ownerMatch})
     ORDER BY a.agent_session_id
     LIMIT ${MAX_PROVIDER_SESSIONS + 1}`);

  const workerCols = tableColumns(coreDb, 'worker_sessions');
  const canWalkWorkers = workerCols.has('ctm_session_id') && workerCols.has('parent_ctm_session_id');
  // The generation a worker is RUNNING and the boundaries its own runtime recorded.
  // Neither column exists on a pre-v35 core db: the SELECT then says NULL, and `generationEndsMs`
  // reads that as an unusable window rather than guessing one.
  const hasWorkerGeneration = workerCols.has('generation');
  const hasWorkerRuntime = workerCols.has('runtime_json');
  // The LAUNCH facts of each worker (when each generation was created, and the lead's own
  // tool-call id when one was recorded). Same per-column guard as runtime_json: a core db that
  // predates either column reads NULL, which is "unknown", never a fabricated instant or id.
  const hasWorkerCreatedAt = workerCols.has('created_at');
  const hasWorkerLaunch = workerCols.has('launch_json');
  // NO hidden_at filter. A hidden/completed worker keeps its costs; UI retirement is not an
  // accounting event, and a resumed worker keeps every mapping it ever had. ORDER BY makes the
  // child order deterministic (the BFS visits them in this order).
  const workersFor = canWalkWorkers
    ? coreDb.prepare(`SELECT DISTINCT ctm_session_id,
                         ${hasWorkerGeneration ? 'generation' : 'NULL'} AS generation,
                         ${hasWorkerRuntime ? 'runtime_json' : 'NULL'} AS runtime_json,
                         ${hasWorkerCreatedAt ? 'created_at' : 'NULL'} AS created_at,
                         ${hasWorkerLaunch ? 'launch_json' : 'NULL'} AS launch_json
                       FROM worker_sessions
                       WHERE parent_ctm_session_id = @parent
                         AND COALESCE(ctm_session_id, '') != ''
                         AND ctm_session_id NOT IN (SELECT value FROM json_each(@visited))
                       ORDER BY ctm_session_id LIMIT @limit`)
    : null;

  const entryFor = (row, role, ctmId) => (row.provider === 'dsh' ? S.dshScopeEntry(row, role, ctmId) : {
    session_id: String(row.session_id),
    provider: row.provider,
    ctm_session_id: row.ctm_session_id == null ? ctmId : row.ctm_session_id,
    role,
    ...agentSourceFields(row, hasPathColumn),
  });

  // The token snapshot of each admitted row, kept PRIVATE: the raw columns are selected for this
  // closure only, so `last_context` is read from the core db's own observation (never re-derived
  // from a processed model) and never leaks into a provider-session projection.
  const tokenCandidates = [];

  // BFS over the delegation tree. `visitedCtm` both dedupes and terminates a cycle
  // (A -> B -> A is walked once).
  const seenProviders = new Set();
  const visitedCtm = new Set([rootId]);
  const queue = [{ ctmId: rootId, role: 'self', depth: 0 }];
  let stopped = false;
  while (queue.length > 0 && !stopped) {
    const current = queue.shift();
    const rows = providersFor.all({ ctm: current.ctmId });
    let hasMapping = false;
    for (const row of rows) {
      const sessionId = row.session_id == null ? '' : String(row.session_id);
      if (!sessionId) continue;
      hasMapping = true;
      if (seenProviders.has(sessionId)) continue;
      if (providerSessions.length >= MAX_PROVIDER_SESSIONS) {
        // The probe row proved there is at least one more mapping than the cap allows.
        truncate('provider_limit');
        stopped = true;
        break;
      }
      seenProviders.add(sessionId);
      providerSessions.push(entryFor(row, current.role, current.ctmId));
      if (hasTokenColumns) {
        tokenCandidates.push({
          provider_session_id: sessionId,
          provider: row.provider,
          role: current.role,
          tokens_ctx: row.tokens_ctx,
          tokens_window: row.tokens_window,
          tokens_exact: row.tokens_exact,
          tokens_updated_at: row.tokens_updated_at,
        });
      }
    }
    if (stopped) break;
    // A CTM session (root or worker) with no provider row at all is MISSING COVERAGE, not zero
    // usage: its cost is unknown, and saying "0" would be a claim the ledger cannot support.
    if (!hasMapping) {
      missingMappings.push({
        ctm_session_id: current.ctmId,
        role: current.role,
        provider_session_id: null,
        reason: 'no_provider_mapping',
      });
    }
    if (!workersFor) continue;
    for (const child of workersFor.all({ parent: current.ctmId, visited: jsonIds([...visitedCtm]), limit: MAX_PROVIDER_SESSIONS - visitedCtm.size + 1 })) {
      const childId = String(child.ctm_session_id || '').trim();
      if (!childId || visitedCtm.has(childId)) continue;
      if (current.depth >= MAX_DELEGATION_DEPTH) {
        // Deeper delegation exists but is not walked: the coverage says so rather than
        // silently presenting a partial tree as the whole session.
        truncate('depth_limit');
        continue;
      }
      if (visitedCtm.size >= MAX_PROVIDER_SESSIONS) {
        truncate('worker_limit');
        break;
      }
      visitedCtm.add(childId);
      delegatedCtmSessions.push(childId);
      workers.push({
        ctm_session_id: childId,
        // The CTM session whose OWN turn launched this worker -- the BFS node whose children are
        // being read. The launch-time fallback (task-read.js) may only charge a worker to the scope
        // ROOT's canonical turns, so a worker launched by another worker (a nested delegation) is
        // excluded by comparing this field against the scope's own CTM session id.
        parent_ctm_session_id: String(current.ctmId),
        generation: Number.isInteger(child.generation) && child.generation >= 1 ? child.generation : null,
        generation_ends_ms: generationEndsMs(child.generation, child.runtime_json),
        launches: workerLaunches(child, childId),
      });
      queue.push({ ctmId: childId, role: 'delegated', depth: current.depth + 1 });
    }
  }

  for (const row of providerSessions) {
    // A dsh source path is derived (lib/usage-ledger/dsh-read.js), never read from a path column.
    if (!hasPathColumn && row.provider !== 'dsh') {
      missingMappings.push({
        ctm_session_id: row.ctm_session_id,
        role: row.role,
        provider_session_id: row.session_id,
        reason: 'source_columns_missing',
      });
    } else if (!row.source_path) {
      missingMappings.push({
        ctm_session_id: row.ctm_session_id,
        role: row.role,
        provider_session_id: row.session_id,
        reason: 'no_source_path',
      });
    }
  }

  // Native agent trees stay under their provider root for ACCOUNTING (their calls are stored
  // under the root session id), but their transcripts are sources in their own right, so a
  // native file that never reached the ledger has to be visible as expected-but-undiscovered.
  if (hasParent && hasPathColumn && providerSessions.length > 0) {
    // Parent links prove native membership even when modern child rows have no CTM owner.
    // Walk only from admitted roots; native identities never become accounting roots.
    const nativeFor = coreDb.prepare(`${rootSelect}
       AND a.parent_agent_session_id = @parent
     ORDER BY a.agent_session_id LIMIT @limit`);
    const visitedNative = new Set(seenProviders);
    const nativeQueue = providerSessions.map((row) => ({ id: row.session_id, ctm: row.ctm_session_id, depth: 0 }));
    while (nativeQueue.length > 0) {
      const current = nativeQueue.shift();
      const rows = nativeFor.all({ parent: current.id, limit: MAX_NATIVE_SOURCES - nativeSources.length + 1 });
      for (const row of rows) {
        if (!row.session_id || visitedNative.has(row.session_id)) continue;
        if (current.depth >= MAX_DELEGATION_DEPTH) {
          truncate('native_depth_limit');
          break;
        }
        if (nativeSources.length >= MAX_NATIVE_SOURCES) {
          truncate('native_source_limit');
          break;
        }
        visitedNative.add(row.session_id);
        const native = entryFor(row, 'native', current.ctm);
        nativeSources.push(native);
        if (!native.source_path) missingMappings.push({ ctm_session_id: native.ctm_session_id, role: 'native', provider_session_id: native.session_id, reason: 'no_source_path' });
        nativeQueue.push({ id: row.session_id, ctm: current.ctm, depth: current.depth + 1 });
      }
      if (truncationReasons.includes('native_source_limit')) break;
    }
    nativeSources.sort((a, b) => a.session_id.localeCompare(b.session_id));
  }

  // "Last observed context": the newest TIMESTAMPED self provider root's token snapshot. It is
  // an observation the core db already carried (never a sum of processed usage, never inferred
  // from the selected model), it keeps its provider-session identity, and it is null when no
  // root ever reported one.
  {
    for (const row of tokenCandidates) {
      if (row.role !== 'self') continue;
      const observedAt = textOrNull(row.tokens_updated_at);
      const observedMs = parseTimestampMs(observedAt);
      const contextTokens = numberOrNull(row.tokens_ctx);
      if (observedMs == null || contextTokens == null || contextTokens < 0) continue;
      const candidate = {
        provider_session_id: row.provider_session_id,
        provider: row.provider,
        tokens_ctx: numberOrNull(row.tokens_ctx),
        tokens_window: numberOrNull(row.tokens_window),
        tokens_exact: Number(row.tokens_exact) === 1,
        observed_at: observedAt,
      };
      if (lastContext == null
        || observedMs > parseTimestampMs(lastContext.observed_at)
        || (observedMs === parseTimestampMs(lastContext.observed_at)
          && candidate.provider_session_id < lastContext.provider_session_id)) {
        lastContext = candidate;
      }
    }
  }

  return result();
}

/**
 * The internal source work hints of a resolved scope: the absolute paths the runtime worker hands
 * to the writer, one per distinct path (a path is a file, whatever mapped to it), ordered
 * deterministically. INTERNAL IPC ONLY -- never part of a public projection.
 *
 * @param {{provider_sessions?: Array<object>, native_sources?: Array<object>}} scope
 */
function sourceHints(scope) {
  const rows = [...(scope?.provider_sessions || []), ...(scope?.native_sources || [])];
  const byPath = new Map();
  for (const row of rows) {
    const hintPath = row && row.source_path ? String(row.source_path) : '';
    if (!hintPath || byPath.has(hintPath)) continue;
    byPath.set(hintPath, {
      provider: row.provider == null ? null : String(row.provider),
      session_id: row.session_id == null ? null : String(row.session_id),
      ctm_session_id: row.ctm_session_id == null ? null : String(row.ctm_session_id),
      role: row.role == null ? null : String(row.role),
      path: hintPath,
      expected_size: row.expected_size ?? null,
      expected_modified_at: row.expected_modified_at ?? null,
    });
  }
  return [...byPath.values()].sort((a, b) => {
    if (a.session_id !== b.session_id) return a.session_id < b.session_id ? -1 : 1;
    return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
  });
}

/**
 * One keyset page of every supported (Claude/Codex/dsh) source the core db knows about, ordered by
 * agent_session_id. Discovery is INDEPENDENT of terminal state: hidden workers and
 * native subagents are sources like any other. No prompt text, no transcript bytes -- metadata
 * only. `next` is the agent_session_id to resume AFTER, or null at the end of the catalog.
 *
 * A dsh row's `path` is its USAGE file, not its transcript (lib/usage-ledger/dsh-read.js).
 *
 * @param {object} coreDb an open READONLY core handle (the read pool's flip-aware routed handle)
 * @param {{after?: string, limit?: number}} [options]
 * @returns {{sources: Array<{provider: string, session_id: string, path: string, size: number|null,
 *            modified_at: string|null}>, next: string|null}}
 */
function readSourceCatalog(coreDb, { after = '', limit = SOURCE_CATALOG_DEFAULT_LIMIT } = {}) {
  const requested = Math.trunc(Number(limit));
  const effective = Number.isFinite(requested) && requested > 0
    ? Math.max(1, Math.min(SOURCE_CATALOG_MAX_LIMIT, requested))
    : SOURCE_CATALOG_DEFAULT_LIMIT;
  const key = after == null ? '' : String(after);
  const cols = tableColumns(coreDb, 'agent_sessions');
  // Without a path column there is no source catalog to page: an empty page, not a throw.
  if (!hasAll(cols, ['agent_session_id', 'provider', 'jsonl_path'])) return { sources: [], next: null };

  const rows = coreDb.prepare(`
    SELECT a.agent_session_id AS session_id,
           lower(COALESCE(a.provider, '')) AS provider,
           a.jsonl_path AS path,
           ${cols.has('ctm_session_id') ? 'a.ctm_session_id' : 'NULL'} AS ctm_session_id,
           ${cols.has('file_size') ? 'a.file_size' : 'NULL'} AS size,
           ${cols.has('modified_at') ? 'a.modified_at' : 'NULL'} AS modified_at
      FROM agent_sessions a
     WHERE lower(COALESCE(a.provider, '')) IN ('claude', 'codex', 'dsh')
       AND COALESCE(a.jsonl_path, '') != ''
       AND a.agent_session_id > @after
     ORDER BY a.agent_session_id
     LIMIT ${effective + 1}`).all({ after: key });

  const hasMore = rows.length > effective;
  const kept = hasMore ? rows.slice(0, effective) : rows;
  const last = kept[kept.length - 1];
  const sources = kept.map((row) => (row.provider === 'dsh' ? S.dshCatalogSource(row) : {
    provider: row.provider,
    session_id: row.session_id == null ? '' : String(row.session_id),
    path: row.path == null ? '' : String(row.path),
    size: numberOrNull(row.size),
    modified_at: textOrNull(row.modified_at),
  })).filter(Boolean);
  return { sources, next: hasMore && last ? String(last.session_id) : null };
}
exports.tableColumns = tableColumns;
exports.jsonIds = jsonIds;
exports.hasAll = hasAll;
exports.numberOrNull = numberOrNull;
exports.textOrNull = textOrNull;
exports.parseTimestampMs = parseTimestampMs;
exports.readTransaction = readTransaction;
exports.agentSourceFields = agentSourceFields;
exports.generationEndsMs = generationEndsMs;
exports.workerLaunches = workerLaunches;
exports.resolveScope = resolveScope;
exports._scopeOwnerSql = scopeOwnerSql;
exports.sourceHints = sourceHints;
exports.readSourceCatalog = readSourceCatalog;
