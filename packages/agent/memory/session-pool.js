'use strict';

// The two
// POOL legs a Memda tool takes when the caller session runs on a BOX driven by a hub:
//
//   sessionContextViaHub   a `memda_get_session` miss asks the hub over the bridge; the
//                          hub's answer (with its own `location`/`searched`) becomes the result.
//   searchSessionsAcrossPool `memda_search_sessions` runs the LOCAL CTM search (`scope=pool`,
//                          so CTM itself fans out across its own pool) and, when the caller is a box
//                          session, the hub's `session.search` op IN PARALLEL; the two lists are
//                          merged by the ONE RRF implementation (`fusePoolResults`) and the answer
//                          names every machine it heard from.
//
// Both legs share the same box test (`fetchStatus` -> `isBoxSession`) and the same bridge transport
// (`hubBridgeClient.callHubBridge`, looked up on the module object at call time so a test can stub
// it). This module lives beside packages/agent/mcp-server.js rather than inside it: that file is under a
// file-size ratchet and keeps only the call sites.

const ctmContextClient = require('./ctm-context-client');
const hubBridgeClient = require('./hub-bridge-client');
const { callerLandingSessionId } = require('../lib/landing-mcp-tools');
// The ONE reciprocal-rank-fusion implementation, shared with CTM's locator (the precedent
// for a Memda -> CTM lib require is packages/agent/session-files.js requiring lib/transcript-source).
const { fusePoolResults } = require('@memda/ctm/lib/session-context-locator');
// The fixed word for
// a peer this machine holds no row for — a hub CTM does not name reads as "another machine", never as
// the literal 'hub' or its id. `machine_id` keeps the raw id.
const { ANOTHER } = require('@memda/shared/machine-owner-label');

// The same bounded bridge deadline the context leg uses (lib/hub-bridge-client MAX_DEADLINE_MS).
const HUB_DEADLINE_MS = 20000;
// The coordinator's replica page read is a local HTTP call — a shorter budget than the hub
// bridge's 20 s, because a miss must fall back fast.
const REPLICA_PAGE_TIMEOUT_MS = 8000;

/** The hub that drives this session, by display name — the `searched`/`machines` label. */
function hubDisplayName(status) {
  return String((((status || {}).session || ((status || {}).hubs || [])[0] || {}).hubDisplayName) || ANOTHER);
}

/** THIS box, as CTM reports it in the bridge status (`status.self`); `ownerLabel` first. */
function selfMachine(status) {
  const self = (status && status.self) || {};
  return {
    machine_id: String(self.instanceId || ''), /* machine-id-ok: the join key, never the label */
    machine_name: String(self.ownerLabel || self.displayName || ''),
  };
}

/**
 * The LOCAL CTM search, run with `scope=pool` so CTM fans its own pool out and merges by RRF.
 * Never throws — a search that could not run is a named `ok:false` result, exactly like the other
 * `safeCtm*` readers beside the tool dispatch.
 *
 * `callerSessionId` is the caller's own CTM session id (`callerLandingSessionId`), forwarded so CTM's
 * route can answer that session's artifact ledger beside the message hits. It is CTM-LOCAL state: the
 * route folds it into its own search worker and never fans it out, so passing it here cannot widen the
 * pool query. Omitted when empty, which keeps the request byte-identical for a caller that named none.
 */
async function safeSearchLocal({ query, limit, callerSessionId = '' }) {
  const args = { query, limit, scope: 'pool' };
  if (callerSessionId) args.caller_session_id = callerSessionId;
  try {
    return await ctmContextClient.searchSessions(args);
  } catch (err) {
    return { ok: false, source: 'ctm-db', results: [], reason: err.message };
  }
}

/**
 * The "CTM API is off" check, copied from ctm-context-client's own `apiDisabled`
 * (memory/ctm-context-client/parts/01-get-conversation.js:16-20). The client module does not
 * re-export it, so this module keeps its own copy rather than reaching into the parts or calling a
 * function the entry never exports — a call that threw `apiDisabled is not a function` on every
 * replica read whose base URL resolved.
 */
function apiDisabled(env = process.env) {
  return env.MEMDA_CTM_API_DISABLED === '1' || env.CTM_SESSION_MEMORY_API === '0';
}

/**
 * `GET
 * /api/pool/replica-sessions/:box_uuid/:session_id` on THIS machine's CTM — the coordinator's
 * read-only replica page of an offline box's session. Same base-URL/auth resolution as every other CTM
 * call here (`resolveApiBaseUrl` + the token triple), and the same contract as `fetchPoolReplicas`:
 * resolves the parsed body verbatim, or null when CTM is unreachable (or older, hence 404). The caller
 * turns null into "keep the miss" — never a guess. Never throws: any fault (a bad base URL, a disabled
 * API, an unreachable or malformed answer) is a null miss, so `memda_get_session` keeps its envelope.
 */
async function fetchReplicaSessionPage({ boxUuid, sessionId, offset, limit, env = process.env, timeoutMs = REPLICA_PAGE_TIMEOUT_MS } = {}) {
  try {
    const baseUrl = ctmContextClient.resolveApiBaseUrl(env);
    if (!baseUrl || apiDisabled(env)) return null;
    const params = new URLSearchParams();
    if (offset !== undefined && offset !== null && offset !== '') params.set('offset', String(offset));
    if (limit !== undefined && limit !== null && limit !== '') params.set('limit', String(limit));
    const query = params.toString();
    // No box known ⇒ the ID-ONLY form (`_`), which resolves the box from the replicas by session id.
    const boxSegment = boxUuid ? encodeURIComponent(boxUuid) : '_';
    const url = `${baseUrl}/api/pool/replica-sessions/${boxSegment}/${encodeURIComponent(sessionId)}${query ? `?${query}` : ''}`;
    return await hubBridgeClient.requestJson(url, {
      timeoutMs,
      token: env.CTM_TOKEN || env.MEMDA_CTM_TOKEN || env.CTM_API_TOKEN,
    });
  } catch {
    // REPORT: an unreachable or older (404) CTM, or a resolution fault, answers null; the caller keeps
    // the miss it had — a replica read is NEVER a thrown tool call.
    return null;
  }
}

/** True when a session-context envelope carries items (the `found` flag, or a non-empty page). */
function _sessionFound(result) {
  if (!result || typeof result !== 'object') return false;
  if (result.found === true) return true;
  if (Array.isArray(result.messages) && result.messages.length > 0) return true;
  return Array.isArray(result.sessions) && result.sessions.length > 0;
}

/**
 * The bare session id of a tool call — `session_id`/`source_id`, the first of `session_ids`, or a
 * `…#session=<id>`/`?session=<id>` ref. A bare `ref` is NOT a session id: `lib/mcp-session-page.js`
 * documents it as "an identity string, not a session id", so it must not be sent to a replica read.
 */
function _replicaSessionId(args) {
  if (!args || typeof args !== 'object') return '';
  const direct = String(args.session_id || args.source_id || '').trim();
  if (direct) return direct;
  const first = Array.isArray(args.session_ids) ? args.session_ids.find((id) => String(id || '').trim()) : '';
  if (first) return String(first).trim();
  const ref = String(args.ref || '').trim();
  const match = /[#?&]session=([^&]+)/.exec(ref);
  if (match) { try { return decodeURIComponent(match[1]); } catch { return match[1]; } }
  return '';
}

/**
 * The coordinator-replica leg of `memda_get_session`. When the local read missed
 * and the call names a session id, the coordinator's read-only replica of the box that ran it answers —
 * labelled with `box_name` and `as_of`. The box is OPTIONAL (`args.box_uuid`, else the caller
 * context's): without one the route's ID-ONLY form resolves the box from the replicas, which is what a
 * coordinator-side caller needs, since it never learns the box. A miss (no replica, unreachable CTM)
 * keeps the caller's existing envelope byte-for-byte.
 */
async function replicaSessionFallback(result, args, context) {
  const sessionId = _replicaSessionId(args);
  if (!sessionId) return result;
  const boxUuid = String(((args && args.box_uuid) || (context && (context.boxUuid || context.box_uuid)) || '')).trim();
  const page = await fetchReplicaSessionPage({ boxUuid, sessionId, offset: args && args.cursor, limit: args && args.limit });
  if (!page || page.found !== true) return result;
  const searched = [
    ...(Array.isArray(page.searched) ? page.searched : []),
    ...(Array.isArray(result && result.searched) ? result.searched : []),
  ];
  return { ...page, searched };
}

/**
 * A session this machine cannot read may live on the hub that drives
 * this box session — ONE bridge call asks it, and its answer (with `location`/`searched`) is returned;
 * a dead hub keeps the local empty envelope and names the hub in `searched`.
 *
 * ANY local miss that names a session id ALSO consults the
 * coordinator's replica of the box that ran it — so a COORDINATOR-side caller (no hub of its own, box
 * unknown) is covered as well as a box caller after the hub misses. The hub leg runs first for a
 * caller the status probe reports as a box session; a caller that is not one goes straight to the
 * replica. A replica miss keeps the caller's envelope untouched.
 */
async function sessionContextViaHub(local, args, context) {
  if (!local || local.found !== false) return local;
  const callerSessionId = callerLandingSessionId(args, context);
  if (!callerSessionId) return replicaSessionFallback(local, args, context);
  const status = await hubBridgeClient.fetchStatus({ sessionId: callerSessionId });
  if (!hubBridgeClient.isBoxSession(status)) return replicaSessionFallback(local, args, context);
  const hubName = hubDisplayName(status);
  const hub = await hubBridgeClient.callHubBridge({
    callerSessionId, op: 'session.context', deadlineMs: HUB_DEADLINE_MS,
    args: { ref: String(args.ref || args.session_id || args.source_id || ''), turn_limit: args.turn_limit, byte_limit: args.byte_limit, cursor: args.cursor, direction: args.direction },
  });
  const miss = Array.isArray(local.searched) ? local.searched : [];
  if (!hub.ok) {
    return replicaSessionFallback(
      { ...local, searched: [...miss, { machine_name: hubName, status: String((hub.error && hub.error.code) || 'hub_unreachable') }] },
      args, context,
    );
  }
  const result = hub.result && typeof hub.result === 'object' ? hub.result : {};
  const merged = { ...result, searched: [...(Array.isArray(result.searched) ? result.searched : []), ...miss] };
  if (_sessionFound(merged)) return merged;
  return replicaSessionFallback(merged, args, context);
}

/**
 * Merge artifact lists by key, keeping the best (smallest bm25) rank. A row with no rank sorts last;
 * ties break on the key so two equal-rank rows never reorder between calls. Pure and deterministic.
 */
function mergeArtifacts(...lists) {
  const byKey = new Map();
  for (const list of lists) {
    for (const row of Array.isArray(list) ? list : []) {
      if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
      const key = String(row.key || '');
      if (!key) continue;
      const rank = Number.isFinite(Number(row.rank)) ? Number(row.rank) : Number.MAX_SAFE_INTEGER;
      const existing = byKey.get(key);
      if (!existing || rank < existing.rank) byKey.set(key, { row: { ...row, rank }, rank });
    }
  }
  return [...byKey.values()]
    .sort((a, b) => a.rank - b.rank || String(a.row.key).localeCompare(String(b.row.key)))
    .map((entry) => entry.row);
}

/** The own-session list a machine returned, or null when it returned none. */
function ownArtifactsOf(result) {
  return Array.isArray(result && result.own_session_artifacts) ? result.own_session_artifacts : null;
}

/** The caller's own-session message hits a machine returned, or null when it returned none. */
function ownResultsOf(result) {
  return Array.isArray(result && result.own_session_results) ? result.own_session_results : null;
}

/**
 * `memda_search_sessions`'s CTM leg. The local CTM search starts immediately
 * (`scope=pool`); when the caller session is a BOX session, the hub's `session.search` op runs IN
 * PARALLEL and the two ranked lists are merged by `fusePoolResults`. The local result object is the
 * base (`ok`/`source`/`reason`/… feed the tool's `sources` block); only `results`, `machines` (and,
 * on the box path, the artifact lists) are replaced. Rows keep the
 * `machine_id`/`machine_name` they were ranked with — a row that came from another box through the
 * hub is still tagged with THAT box, never with the hub.
 *
 * `artifacts` are merged by key across the local CTM answer and the hub's (best rank wins);
 * `own_session_artifacts` is taken from whichever machine returned a non-empty list — the caller
 * session lives on exactly one machine, so the other cannot have its rows.
 *
 * The resolved caller id rides the LOCAL call only (`safeSearchLocal` -> the route's
 * `caller_session_id` query parameter). The hub bridge args stay `{query, limit}`: the hub already
 * knows its own caller session from the bridge handshake, and its own leg answers for it.
 */
async function searchSessionsAcrossPool({ query, limit, args = {}, context } = {}) {
  const callerSessionId = callerLandingSessionId(args, context);
  const localPromise = safeSearchLocal({ query, limit, callerSessionId });
  // The box test is the same probe the context leg makes — no caller session, no probe.
  const status = callerSessionId ? await hubBridgeClient.fetchStatus({ sessionId: callerSessionId }) : null;
  const isBox = Boolean(callerSessionId) && hubBridgeClient.isBoxSession(status);
  const hubPromise = isBox
    ? hubBridgeClient.callHubBridge({
      callerSessionId, op: 'session.search', args: { query, limit }, deadlineMs: HUB_DEADLINE_MS,
    })
    : null;
  const local = await localPromise;
  const localRows = Array.isArray(local && local.results) ? local.results : [];
  if (!isBox) {
    // A hub caller's CTM already fanned out (its own route merged the pool and labelled every row),
    // so the answer is relayed as is — `machines` and any `artifacts` CTM sent included.
    return { ...local, machines: Array.isArray(local && local.machines) ? local.machines : [] };
  }

  const self = selfMachine(status);
  const hubName = hubDisplayName(status);
  const selfEntry = { ...self, status: 'ok', count: localRows.length };
  const lists = [{ ...self, owner: true, rows: localRows }];
  const hub = await hubPromise;
  let machines = [selfEntry];
  let hubResult = {};
  if (!hub || hub.ok !== true) {
    // Partial results: the hub's failure is a NAMED per-machine status, never a lost local answer.
    machines = [
      selfEntry,
      { machine_name: hubName, status: String((hub && hub.error && hub.error.code) || 'hub_unreachable') },
    ];
  } else {
    hubResult = hub.result && typeof hub.result === 'object' ? hub.result : {};
    const hubMachines = Array.isArray(hubResult.machines) ? hubResult.machines : [];
    // The hub's list is the hub's own view (its self entry first); rows it carries already name the
    // machine each came from, so the hub's id is only the fallback label for an unlabelled row.
    const hubSelf = hubMachines[0] || {};
    lists.push({
      machine_id: String(hubSelf.machine_id || ''), /* machine-id-ok: the join key, never the label */
      machine_name: String(hubSelf.ownerLabel || hubSelf.machine_name || hubName),
      owner: false,
      rows: Array.isArray(hubResult.results) ? hubResult.results : [],
    });
    machines = [...hubMachines, selfEntry];
  }
  const artifacts = mergeArtifacts(local && local.artifacts, hubResult.artifacts);
  const localOwn = ownArtifactsOf(local);
  const hubOwn = ownArtifactsOf(hubResult);
  const own = localOwn && localOwn.length ? localOwn : (hubOwn || null);
  // The caller's own-session hits are LOCAL state (the caller session lives on this machine), so the
  // local list wins; the hub's is the fallback only when the local leg returned none.
  const localOwnResults = ownResultsOf(local);
  const hubOwnResults = ownResultsOf(hubResult);
  const ownResults = localOwnResults && localOwnResults.length ? localOwnResults : (hubOwnResults || null);
  return {
    ...local,
    results: fusePoolResults(lists, { limit }),
    machines,
    artifacts,
    ...(own ? { own_session_artifacts: own } : {}),
    ...(ownResults ? { own_session_results: ownResults } : {}),
  };
}

module.exports = {
  HUB_DEADLINE_MS,
  REPLICA_PAGE_TIMEOUT_MS,
  sessionContextViaHub,
  searchSessionsAcrossPool,
  safeSearchLocal,
  fetchReplicaSessionPage,
  mergeArtifacts,
};
