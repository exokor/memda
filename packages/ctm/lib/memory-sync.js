'use strict';

// The hub side
// of the v2 brain replica in the existing star.
//
//   syncMemberBrainOnce(member, deps) -> { ok, member, state, pulled, pushed, error? }
//   runBrainMemberRound(deps)          -> { ok, members: [...], pruned }
//   memorySyncStatus()                 -> { lastRoundAt, members: [...] }
//
// Membership is PAIRING, not `CTM_SYNC_PEERS`. The members are this host's machine-registry
// rows with `enabled = 1` and `health === 'reachable'` (the hub owns liveness, machine-registry)
// — the same credential the probe uses reaches them (`peerHeadersFor`, the pool secret for a
// member). Only the hub dials; each round exchanges both directions with every reachable
// member and there is no box↔box link. The member's CTM fronts its own loopback Memda at
// `/api/sync/brain/v2/*`; the local leg talks to THIS host's Memda with the local CTM token.
//
// The per-member state Map (failure backoff, last verdict) is MODULE state by design, exactly like
// machine-registry's probe bookkeeping: it describes the last round this process ran, dies with the
// process, and a stale copy must never look like durable truth.

const { boolFlag, createEnvFlags } = require('./env-flags');
// The shared ambient-selector resolution (pure). See `_runRound`.
const { resolveAmbientTargetIds, isAmbientTargetAllowed } = require('./population-runtime');
const machineRegistry = require('./machine-registry');
// The bounded
// outcome recorder. A legacy round's per-member verdict was previously visible only in memory; now
// every decision point below records it (path `legacy-round`), so a stall leaves a dated trace and
// `/api/population/status` can read why rounds stopped. Module state, no I/O, never throws.
const replication = require('./replication-outcomes');
const { advanceMemberJoin } = require('./memory-join');
const conversationStore = require('./conversation-store-v2');
const conversationSync = require('./conversation-sync');
// The one closed custody kind, so the outbound dial and the route spell it once.
const { PAIRED_SERVICE_KIND } = require('./conversation-replica-custody');
const {
  STORAGE_BRAND_HEADER, resolveStorageBrand, readStorageBrandHeader, storageBrandHeaders, replyStorageBrandMismatch,
  // The conversation leg's window exclusion — the code the receiving gate answers with, and the
  // predicate that recognises it. Both live in packages/shared/storage-brand.js so this dial and the gate that
  // produces the 409 cannot drift apart.
  isWindowExclusion, normalizeStorageBrand, CONVERSATION_LEG_EXCLUDED_FROM_WINDOW,
} = require('@memda/shared/storage-brand');
// `_memberRequestRaw`'s `url` is a machine ROW url — an SSH-forward row
// (`http://<name>.localhost:<port>`) listens on this host's 127.0.0.1 but its name does not resolve
// on macOS (measured ENOTFOUND). Same rewrite as the three choke points; a pure leaf.
const { loopbackDialUrl } = require('./loopback-dial');

const DEFAULT_PAGE_LIMIT = 500; // One page is at most 500 clock rows
const DEFAULT_MAX_PAGES = 20; // At most 20 pages per member per round
const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
const DEFAULT_FAILURE_BACKOFF_MS = 15_000;
const DEFAULT_FAILURE_BACKOFF_MAX_MS = 60_000;
// A peer on another storage brand is not retried on the failure ladder — it will not
// heal until an owner migrates one side, so it is logged once and re-asked every 15 minutes.
const BRAND_MISMATCH_BACKOFF_MS = 15 * 60 * 1000;

// The conversation leg's window-exclusion state. A peer the OPEN brand window names is refused
// `conversation_leg_excluded_from_window` by lib/api/conversation-sync-routes.js — a refusal this
// dialler EXPECTS, so it is a named state and never a fault: the CONVERSATION leg records it (no brand
// backoff, no failure-ladder attempt) while the MEMORY leg of the same member is untouched, so memory
// sync to that peer keeps running in the SAME round and every round after. See `_brandGuarded` and the
// round's own bookkeeping.
const EXCLUDED_WINDOW_STATE = 'excluded_window';

// The non-error join states a member can report while it is taking the hub's
// snapshot. 'join_failed' is deliberately absent — a broken join is a fault, not progress.
const JOIN_PROGRESS_STATES = new Set(['join_snapshot', 'join_transfer', 'join_import', 'join_done']);

// The round's own ok whitelist: a member state OUTSIDE it makes the whole round `ok: false`, which
// surfaces as a failure in `/api/instance/sync-status` (`transport.brainSync.ok`) and
// `/api/population/status`. 'excluded_window' is the conversation leg's KNOWN window
// exclusion, not a fault, so it belongs here beside the join-progress states. NOTE: a member whose
// brain leg synced and whose conversation leg is excluded reports state 'synced' (the exclusion rides
// in its `conversation` sub-object — see the round's bookkeeping), so this entry is the honest
// statement of the whitelist's intent rather than a live branch today; it is what keeps 'excluded'
// from ever reading as 'failed' if the state is promoted to a member state.
const ROUND_OK_STATES = new Set(['synced', 'seed_pending', EXCLUDED_WINDOW_STATE]);

// The box CTM's front routes. Each forwards verbatim to the box's own Memda.
const MEMBER_PATHS = Object.freeze({
  vector: '/api/sync/brain/v2/vector',
  changes: '/api/sync/brain/v2/changes',
  apply: '/api/sync/brain/v2/apply',
});

// The hub's LOCAL Memda v2 routes (already loopback + CTM token).
const LOCAL_PATHS = Object.freeze({
  vector: '/api/memda/sync/v2/vector',
  changes: '/api/memda/sync/v2/changes',
  apply: '/api/memda/sync/v2/apply',
  memberVector: '/api/memda/sync/v2/member-vector',
  pruneTombstones: '/api/memda/sync/v2/prune-tombstones',
});

// The conversation-history front routes a member's CTM serves itself — no
// Memda hop, because transcription history lives in task-manager.db.
const CONVERSATION_PATHS = Object.freeze({
  vector: '/api/sync/conversation/v2/vector',
  changes: '/api/sync/conversation/v2/changes',
  apply: '/api/sync/conversation/v2/apply',
});

// instanceId::leg -> { attempts, nextAt, state, detail? }. Module state (see the header).
//
// The backoff/verdict map is keyed by member AND leg ('memory' | 'conversation'),
// so the two legs carry INDEPENDENT retry state and a conversation-side window exclusion can never
// park the memory leg. Byte-identity is the load-bearing part: an ORDINARY brand refusal (or a
// brain-leg fault) still parks the WHOLE member exactly as before — `_parkMember` writes the very
// same entry for BOTH legs — so when no window is named the dialler behaves as it always has. Only
// the exclusion takes the single-leg path, and only its own leg.
const MEMBER_LEGS = ['memory', 'conversation'];
const _memberState = new Map();
function _legKey(instanceId, leg) { return `${instanceId}\u0000${leg}`; }
function _legEntry(instanceId, leg) { return _memberState.get(_legKey(instanceId, leg)) || null; }
/** Park the WHOLE member (both legs): today's single-leg brand refusal / fault behaviour, unchanged. */
function _parkMember(instanceId, entry) { for (const leg of MEMBER_LEGS) _memberState.set(_legKey(instanceId, leg), entry); }
/** Forget the whole member (both legs). */
function _clearMember(instanceId) { for (const leg of MEMBER_LEGS) _memberState.delete(_legKey(instanceId, leg)); }
/** The entry of whichever leg is INSIDE its backoff window, or null. A non-parking entry never parks. */
function _parkedEntry(instanceId, nowMs) {
  for (const leg of MEMBER_LEGS) {
    const entry = _legEntry(instanceId, leg);
    if (entry && Number(entry.nextAt) > nowMs) return entry;
  }
  return null;
}
// The one in-flight round, or null. A second call joins/reports it, never starts a second round.
let _inFlight = null;
let _lastRound = null;
// instanceId -> 'mine->theirs' of the brand mismatch already logged, so a refusing peer is
// logged once (and again only if either brand changes), not every 15-minute retry.
const _brandLogged = new Map();

function _string(value, max = 160) {
  if (typeof value === 'string') return value.trim().slice(0, max);
  return value == null ? '' : String(value).trim().slice(0, max);
}

// A non-2xx Memda/CTM reply keeps the answering side's own text, cut to a
// bounded tail, so `/api/instance/sync-status` names the cause — e.g.
// `local_apply_http_500:FOREIGN KEY constraint failed` — instead of only the status. A reply with
// no JSON object at all, or no `error` string, stays bare `<prefix>_http_<status>` (never a
// dangling colon). Same shape lib/memory-join.js uses for its import reply.
function _httpError(prefix, res) {
  const base = `${prefix}_http_${Number(res && res.status) || 0}`;
  const json = res && res.json;
  if (!json || typeof json !== 'object') return base;
  const detail = _string(json.error, 160);
  return detail ? `${base}:${detail}` : base;
}

function _now(deps = {}) {
  return typeof deps.now === 'function' ? Number(deps.now()) || Date.now() : Date.now();
}

// One sync-leg result's applied-row count — the rows this round actually moved (the recorder's
// `applied`), never a byte count and never a body.
function _pulledPushed(result) {
  const value = (Number(result && result.pulled) || 0) + (Number(result && result.pushed) || 0);
  return Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0;
}

// This flag. Default ON; only '0'/'false'/'no'/'off' disables. `deps.env` is injected so a test can
// flip it without touching process.env, and so a member Memda's own kill switch is honoured
// on the local leg (503 brain_sync_disabled -> 'disabled').
function _brainSyncEnabled(env) {
  if (!env || env === process.env) return boolFlag('CTM_SYNC_BRAIN_ENABLED', true);
  return createEnvFlags({ env }).boolFlag('CTM_SYNC_BRAIN_ENABLED', true);
}

function _memberUrls(member = {}) {
  const list = (Array.isArray(member.urls) ? member.urls : []).map((u) => _string(u, 1000)).filter(Boolean);
  if (list.length) return list;
  const pinned = _string(member.url, 1000);
  return pinned ? [pinned] : [];
}

function _joinUrl(base, pathname) {
  return `${String(base).replace(/\/+$/, '')}${pathname}`;
}

// One member request, with the AbortController + unref'd timer shape machine-registry's _getJsonBox
// uses, so a hung box can never hold the tick open past the timeout. Never throws: a transport fault
// is reported as `{ status: 0 }` and mapped by the caller to 'unreachable'.
//
// The request carries this node's storage brand (the X-CTM-Storage-Brand the caller put
// in `headers`, else the resolved default). A reply that is the peer's 409 storage_brand_mismatch, or
// that does not carry the same brand, THROWS a `storageBrandMismatch` sentinel — the one exception to
// never-throws — which syncMemberBrainOnce / syncMemberConversationOnce turn into 'brand_mismatch',
// so no call site can read a foreign-brand reply as data.
//
// A reply that is instead the conversation leg's window EXCLUSION throws the sibling
// `windowExclusion` sentinel, which those two turn into 'excluded_window'. The exclusion is tested
// FIRST, and that order is load-bearing: the refusing gate always stamps its OWN brand on the 409, so
// by the time a foreign-brand peer's exclusion reaches `replyStorageBrandMismatch` it matches the
// `non-2xx | differs` row of that judge's truth table and is reported as an ordinary brand mismatch.
// The `error` code is the only fact that separates the two, so it is read before the brand judge runs.
async function _memberRequest(fetchImpl, url, pathname, options = {}) {
  const brand = readStorageBrandHeader(options.headers) || resolveStorageBrand();
  const res = await _memberRequestRaw(fetchImpl, url, pathname, { ...options, headers: { ...(options.headers || {}), [STORAGE_BRAND_HEADER]: brand } });
  if (isWindowExclusion(res.status, res.json)) {
    const theirs = normalizeStorageBrand(res.json.mine) || readStorageBrandHeader(res.headers) || null;
    throw Object.assign(new Error(CONVERSATION_LEG_EXCLUDED_FROM_WINDOW), { windowExclusion: { mine: brand, theirs } });
  }
  const brandMismatch = replyStorageBrandMismatch(brand, res);
  if (brandMismatch) throw Object.assign(new Error(brandMismatch.error), { storageBrandMismatch: brandMismatch });
  return { status: res.status, json: res.json, ...(res.error ? { error: res.error } : {}) };
}

async function _memberRequestRaw(fetchImpl, url, pathname, { method = 'GET', body = null, headers = {}, purpose = 'memory-sync' } = {}) {
  // The fallback is the row-pinned fetch — a member's LAN https row is
  // self-signed, which plain global.fetch could never dial. An injected fetchImpl still wins.
  const fetchFn = fetchImpl || require('./peer-row-fetch').peerRowFetch;
  if (typeof fetchFn !== 'function') return { status: 0, json: null, error: 'fetch_unavailable' };
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), DEFAULT_REQUEST_TIMEOUT_MS) : null;
  if (timer && typeof timer.unref === 'function') timer.unref();
  try {
    const payload = body == null ? null : JSON.stringify(body);
    // Dial a <name>.localhost forward row on loopback (lib/loopback-dial.js)
    const res = await fetchFn(loopbackDialUrl(_joinUrl(url, pathname)), {
      method,
      // The sender guard names this dial. The brain leg is the budgeted `memory-sync`; the
      // conversation leg passes `conversation-replica` (bulk, relay never) through the same helper.
      purpose,
      headers: {
        ...headers,
        ...(payload ? { 'Content-Type': 'application/json' } : {}),
        Accept: 'application/json',
      },
      ...(payload ? { body: payload } : {}),
      signal: controller ? controller.signal : undefined,
    });
    let json = null;
    try { json = await res.json(); } catch { json = null; /* expected: a non-JSON body is degraded, mapped by the caller */ }
    return { status: Number(res && res.status) || 0, json, headers: res && res.headers };
  } catch (err) {
    return { status: 0, json: null, error: err?.message || String(err) };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// The member-facing headers for one exchange — the peer credential plus this node's brand.
function _exchangeHeaders(instanceId, deps) {
  const peer = typeof deps.peerHeadersFor === 'function' ? (deps.peerHeadersFor(instanceId) || {}) : {};
  return { ...peer, ...storageBrandHeaders(resolveStorageBrand(deps.storageBrand)) };
}

/**
 * Is an ACTUAL non-empty bearer peer credential present on this dial? This is the
 * existing administrative trust — the pool secret or the env sync-peer token `peerHeadersFor` built
 * for the configured endpoint. It authenticates POOL MEMBERSHIP, not one physical host, and this
 * helper makes no claim beyond that. The credential VALUE is never read, logged or returned.
 */
function _pairedBearerPresent(headers) {
  const value = String((headers && (headers.Authorization || headers.authorization)) || '');
  return /^bearer\s+\S+$/i.test(value.trim());
}

/**
 * The outbound private custody context for one configured member, or null.
 *
 * Derived ONLY from the configured `member.instanceId` and the presence of the actual peer credential
 * this dial carried — never from the member's reply JSON, an entry's `origin`, a clock origin or the
 * `sourceInstanceId` the remote echoes back. No credential means TEXT ONLY: the page still replicates,
 * but nothing it carries is admitted as attested authority.
 */
function _outboundCustodyContext(instanceId, headers) {
  if (!instanceId || !_pairedBearerPresent(headers)) return null;
  return Object.freeze({ kind: PAIRED_SERVICE_KIND, peer_instance_id: instanceId });
}

// Run one exchange, mapping a brand refusal from any of its dials to 'brand_mismatch'.
//
// A window exclusion is checked FIRST and gets its own state — it is a refusal this build
// itself defines (`isWindowExclusion`), not a brand disagreement, and the round treats the two very
// differently: an exclusion never backs the member off, never advances the failure ladder and never
// silences the memory leg.
async function _brandGuarded(base, run) {
  try {
    return await run();
  } catch (err) {
    if (err && err.windowExclusion) {
      const { mine, theirs } = err.windowExclusion;
      return { ...base, ok: false, state: EXCLUDED_WINDOW_STATE, error: CONVERSATION_LEG_EXCLUDED_FROM_WINDOW, detail: { mine, theirs } };
    }
    if (err && err.storageBrandMismatch) {
      const { mine, theirs } = err.storageBrandMismatch;
      return { ...base, ok: false, state: 'brand_mismatch', error: 'storage_brand_mismatch', detail: { mine, theirs } };
    }
    throw err;
  }
}

// One local Memda call. memda.requestJson resolves { status, json } for any answer and rejects only
// on a transport fault — the caller maps both.
async function _memdaRequest(memda, pathname, { method = 'GET', body = null } = {}) {
  try {
    const res = await memda.requestJson(pathname, body == null ? { method } : { method, body });
    return { status: Number(res && res.status) || 0, json: (res && res.json) || null };
  } catch (err) {
    return { status: 0, json: null, error: err?.message || String(err) };
  }
}

function _isDisabled(res) {
  return res && res.status === 503 && res.json && res.json.error === 'brain_sync_disabled';
}

// The first URL that ANSWERS (any HTTP status) owns the rest of the exchange, so a member is never
// half-dialled across two origins inside one round. No answer at all -> status 0 ('unreachable').
async function _dialMember(fetchImpl, urls, pathname, options) {
  let last = { status: 0, json: null, error: 'member_has_no_url' };
  for (const url of urls) {
    const res = await _memberRequest(fetchImpl, url, pathname, options);
    if (res.status > 0) return { ...res, url };
    last = { ...res, url };
  }
  return last;
}

/**
 * One bidirectional exchange with one member. Returns a state from
 * 'synced' | 'seed_pending' | 'disabled' | 'unreachable' | 'error', or — for a member that has
 * never taken the hub's origin — one of lib/memory-join.js's join states ('seed_pending' |
 * 'join_snapshot' | 'join_transfer' | 'join_import' | 'join_done' | 'join_failed').
 *
 * @param {{instanceId: string, urls?: string[], url?: string}} member
 * @param {object} deps  { fetchImpl, peerHeadersFor, memda, env, now, pageLimit, maxPages,
 *                         chunksPerTick, readChunk }
 */
async function syncMemberBrainOnce(member = {}, deps = {}) {
  return _brandGuarded({ ok: true, member: _string(member && member.instanceId), state: 'error', pulled: 0, pushed: 0 }, () => _syncMemberBrainOnce(member, deps));
}

async function _syncMemberBrainOnce(member, deps) {
  const fetchImpl = deps.fetchImpl || require('./peer-row-fetch').peerRowFetch; // row-pinned fallback (self-signed LAN row)
  const memda = deps.memda;
  const env = deps.env || process.env;
  const pageLimit = Number(deps.pageLimit) || DEFAULT_PAGE_LIMIT;
  const maxPages = Number(deps.maxPages) || DEFAULT_MAX_PAGES;
  const instanceId = _string(member.instanceId);
  const base = { ok: true, member: instanceId, state: 'error', pulled: 0, pushed: 0 };
  if (!memda || typeof memda.requestJson !== 'function') return { ...base, ok: false, error: 'memda_client_missing' };
  if (!instanceId) return { ...base, ok: false, error: 'member_instance_required' };
  const urls = _memberUrls(member);
  if (!urls.length) return { ...base, ok: false, state: 'unreachable', error: 'member_has_no_url' };
  const headers = _exchangeHeaders(instanceId, deps);

  // 1. both ends' vectors.
  const localRes = await _memdaRequest(memda, LOCAL_PATHS.vector);
  if (_isDisabled(localRes)) return { ...base, ok: false, state: 'disabled' };
  if (localRes.status === 0 || !localRes.json) return { ...base, ok: false, state: 'unreachable', error: localRes.error || 'local_memda_unreachable' };
  // The local end's own refusal, symmetric with the member dial's check just below (:352-355).
  // A non-2xx that DID answer with a parseable body is the auth layer (401/403/500): it is not
  // unreachable, and reading its body AS a vector would only reach the clock-seed gate and report the
  // transient `seed_pending`. `unreachable` stays reserved, here as at every local dial site below,
  // for `status === 0` — no answer at all.
  if (localRes.status < 200 || localRes.status >= 300) {
    return { ...base, ok: false, state: 'error', error: _httpError('local_vector', localRes) };
  }
  const local = localRes.json;
  const memberRes = await _dialMember(fetchImpl, urls, MEMBER_PATHS.vector, { method: 'GET', headers });
  if (_isDisabled(memberRes)) return { ...base, ok: false, state: 'disabled' };
  if (memberRes.status === 0 || !memberRes.json) return { ...base, ok: false, state: 'unreachable', error: memberRes.error || 'member_unreachable' };
  if (memberRes.status < 200 || memberRes.status >= 300) {
    return { ...base, ok: false, state: 'error', error: _httpError('member_vector', memberRes) };
  }
  const memberUrl = memberRes.url;
  const mv = memberRes.json;

  // 2. a node whose clock walk has not finished cannot exchange a feed. No traffic.
  if (local.clockSeedDone !== true || mv.clockSeedDone !== true) {
    return { ...base, ok: false, state: 'seed_pending' };
  }

  const localInstanceId = _string(local.instanceId) || _string(env.CTM_INSTANCE_ID || env.CTM_INSTANCE_TAG);
  const localVector = (local.vector && typeof local.vector === 'object') ? { ...local.vector } : {};
  const memberVector = (mv.vector && typeof mv.vector === 'object') ? { ...mv.vector } : {};

  // 3. a member that has never taken the hub's origin cannot exchange a feed yet —
  // pushing its orphaned legacy rows at the hub now would flood identity conflicts.
  // The join step turns that idle 'join_required' into the join state machine: the hub ships its consistent
  // snapshot in chunks, the member imports it, and only then does the normal feed resume.
  if (Object.keys(localVector).length > 0 && localInstanceId && !Object.prototype.hasOwnProperty.call(memberVector, localInstanceId)) {
    const join = await advanceMemberJoin(member, {
      localInstanceId,
      memda,
      fetchImpl,
      headers,
      storageBrand: headers[STORAGE_BRAND_HEADER],
      memberUrl,
      now: deps.now,
      chunksPerTick: deps.chunksPerTick,
      readChunk: deps.readChunk,
    });
    if (join.state === 'brand_mismatch') {
      const { mine, theirs } = join.detail || {};
      return { ...base, ok: false, state: 'brand_mismatch', error: 'storage_brand_mismatch', detail: { mine, theirs } };
    }
    return {
      ...base,
      ok: join.state === 'join_done',
      state: join.state,
      pulled: 0,
      pushed: 0,
      ...(join.detail ? { detail: join.detail } : {}),
    };
  }

  let pulled = 0;
  let pushed = 0;
  let pullVector = localVector;
  let pushVector = memberVector;

  // 4. pull: member /changes -> local /apply, page by page.
  for (let page = 0; page < maxPages; page += 1) {
    const changes = await _memberRequest(fetchImpl, memberUrl, MEMBER_PATHS.changes, {
      method: 'POST', headers, body: { since: pullVector, limit: pageLimit },
    });
    if (_isDisabled(changes)) return { ...base, ok: false, state: 'disabled' };
    if (changes.status === 0) return { ...base, ok: false, state: 'unreachable', pulled, pushed, error: changes.error || 'member_unreachable' };
    if (changes.status === 409) return { ...base, ok: false, state: 'seed_pending', pulled, pushed };
    if (changes.status < 200 || changes.status >= 300 || !changes.json) {
      return { ...base, ok: false, state: 'error', pulled, pushed, error: _httpError('member_changes', changes) };
    }
    const entries = Array.isArray(changes.json.entries) ? changes.json.entries : [];
    if (entries.length) {
      const applied = await _memdaRequest(memda, LOCAL_PATHS.apply, { method: 'POST', body: { sourceInstanceId: instanceId, entries } });
      if (_isDisabled(applied)) return { ...base, ok: false, state: 'disabled' };
      if (applied.status === 0) return { ...base, ok: false, state: 'unreachable', pulled, pushed, error: 'local_memda_unreachable' };
      if (applied.status < 200 || applied.status >= 300 || !applied.json) {
        return { ...base, ok: false, state: 'error', pulled, pushed, error: _httpError('local_apply', applied) };
      }
      pulled += Number(applied.json.applied) || entries.length;
      pullVector = (applied.json.vector && typeof applied.json.vector === 'object') ? applied.json.vector : pullVector;
    }
    if (changes.json.more !== true) break;
  }

  // 5. push: local /changes -> member /apply, page by page.
  for (let page = 0; page < maxPages; page += 1) {
    const changes = await _memdaRequest(memda, LOCAL_PATHS.changes, { method: 'POST', body: { since: pushVector, limit: pageLimit } });
    if (_isDisabled(changes)) return { ...base, ok: false, state: 'disabled', pulled, pushed };
    if (changes.status === 0) return { ...base, ok: false, state: 'unreachable', pulled, pushed, error: 'local_memda_unreachable' };
    if (changes.status === 409) return { ...base, ok: false, state: 'seed_pending', pulled, pushed };
    if (changes.status < 200 || changes.status >= 300 || !changes.json) {
      return { ...base, ok: false, state: 'error', pulled, pushed, error: _httpError('local_changes', changes) };
    }
    const entries = Array.isArray(changes.json.entries) ? changes.json.entries : [];
    if (entries.length) {
      const applied = await _memberRequest(fetchImpl, memberUrl, MEMBER_PATHS.apply, {
        // Name this node as the member's home so the member stops running derived producers.
        method: 'POST', headers: { ...headers, 'X-CTM-Memory-Sync-Home': localInstanceId }, body: { sourceInstanceId: localInstanceId, entries },
      });
      if (_isDisabled(applied)) return { ...base, ok: false, state: 'disabled', pulled, pushed };
      if (applied.status === 0) return { ...base, ok: false, state: 'unreachable', pulled, pushed, error: applied.error || 'member_unreachable' };
      if (applied.status < 200 || applied.status >= 300 || !applied.json) {
        return { ...base, ok: false, state: 'error', pulled, pushed, error: _httpError('member_apply', applied) };
      }
      pushed += Number(applied.json.applied) || entries.length;
      pushVector = (applied.json.vector && typeof applied.json.vector === 'object') ? applied.json.vector : pushVector;
    }
    if (changes.json.more !== true) break;
  }

  // 6. tell the hub's Memda what the member last reported (feeds tombstone pruning).
  const recorded = await _memdaRequest(memda, LOCAL_PATHS.memberVector, {
    method: 'POST', body: { memberInstanceId: instanceId, vector: pushVector },
  });
  if (_isDisabled(recorded)) return { ...base, ok: false, state: 'disabled', pulled, pushed };
  if (recorded.status === 0) return { ...base, ok: false, state: 'unreachable', pulled, pushed, error: 'local_memda_unreachable' };
  if (recorded.status < 200 || recorded.status >= 300) {
    return { ...base, ok: false, state: 'error', pulled, pushed, error: _httpError('local_member_vector', recorded) };
  }

  return { ok: true, member: instanceId, state: 'synced', pulled, pushed };
}

// This flag. Its own switch: the brain leg's CTM_SYNC_BRAIN_ENABLED must not take
// transcription history down with it (and vice versa). Default ON.
function _conversationSyncEnabled(env) {
  if (!env || env === process.env) return boolFlag('CTM_SYNC_CONVERSATION_ENABLED', true);
  return createEnvFlags({ env }).boolFlag('CTM_SYNC_CONVERSATION_ENABLED', true);
}

/**
 * The raw statement interface for CTM's own store. The worker is handed the db MODULE
 * (server.js passes `db-owner-client`), whose proxies expose `getDb()` rather than
 * `prepare`/`exec`; a db object with no readable handle at all — a push-only worker stub — has no
 * conversation store to exchange, so the leg is skipped rather than reported as a member error.
 *
 * @param {object|null} db the round's injected db module
 * @returns {object|null} a better-sqlite3 handle, or null when this node cannot serve the feed
 */
function _conversationDb(db) {
  if (!db) return null;
  if (typeof db.prepare === 'function') return db;
  if (typeof db.getDb === 'function') {
    try { return db.getDb() || null; } catch { return null; /* REPORT: no readable store handle — the leg is skipped */ }
  }
  return null;
}

/**
 * One bidirectional exchange of conversation-clock changes with one member (over transcription
 * history). Runs AFTER the brain leg and independently of its verdict: the conversation feed needs
 * no join snapshot, so a member mid-join still exchanges items. Returns
 * { ok, state, pulled, pushed } with a state from 'synced' | 'seed_pending' | 'disabled' |
 * 'excluded_window' | 'unreachable' | 'error'. 'excluded_window' is the peer the open brand
 * window names: a known, expected state, never a fault — memory sync to that peer is unaffected.
 *
 * @param {{instanceId: string, urls?: string[], url?: string}} member
 * @param {object} deps { db, fetchImpl, peerHeadersFor, env, pageLimit, maxPages }
 */
async function syncMemberConversationOnce(member = {}, deps = {}) {
  return _brandGuarded({ ok: true, state: 'error', pulled: 0, pushed: 0 }, () => _syncMemberConversationOnce(member, deps));
}

async function _syncMemberConversationOnce(member, deps) {
  const db = _conversationDb(deps.db);
  const fetchImpl = deps.fetchImpl || require('./peer-row-fetch').peerRowFetch; // row-pinned fallback (self-signed LAN row)
  const env = deps.env || process.env;
  const pageLimit = Number(deps.pageLimit) || DEFAULT_PAGE_LIMIT;
  const maxPages = Number(deps.maxPages) || DEFAULT_MAX_PAGES;
  const instanceId = _string(member.instanceId);
  const base = { ok: true, state: 'error', pulled: 0, pushed: 0 };
  if (!db) return { ...base, ok: false, error: 'db_required' };
  if (!instanceId) return { ...base, ok: false, error: 'member_instance_required' };
  const urls = _memberUrls(member);
  if (!urls.length) return { ...base, ok: false, state: 'unreachable', error: 'member_has_no_url' };
  const headers = _exchangeHeaders(instanceId, deps);
  // Fixed once per dial, from the CONFIGURED member identity plus the actual credential
  // this dial carried — never from the member's reply JSON, an entry's origin or a clock origin.
  const custodyContext = _outboundCustodyContext(instanceId, headers);

  // 1. this node's own seed advances one bounded page per round (never at boot).
  try {
    conversationStore.seedConversationClockPage(db, {});
  } catch {
    return { ...base, ok: false, state: 'error', error: 'conversation_seed_failed' };
  }
  const local = conversationSync.readConversationVector(db);
  if (local.seedDone !== true) return { ...base, ok: true, state: 'seed_pending' };

  // 2. the member's vector. Its /vector call advances the member's own seed page too.
  const memberRes = await _dialMember(fetchImpl, urls, CONVERSATION_PATHS.vector, { method: 'GET', headers, purpose: 'conversation-replica' });
  if (memberRes.status === 0 || !memberRes.json) {
    return { ...base, ok: false, state: 'unreachable', error: memberRes.error || 'member_unreachable' };
  }
  if (memberRes.status < 200 || memberRes.status >= 300) {
    return { ...base, ok: false, state: 'error', error: _httpError('member_vector', memberRes) };
  }
  const memberUrl = memberRes.url;
  if (memberRes.json.seedDone !== true) return { ...base, ok: true, state: 'seed_pending' };

  const localInstanceId = _string(local.instanceId)
    || _string(env.CTM_INSTANCE_ID || env.CTM_INSTANCE_TAG);
  let pullVector = (local.vector && typeof local.vector === 'object') ? { ...local.vector } : {};
  let pushVector = (memberRes.json.vector && typeof memberRes.json.vector === 'object') ? { ...memberRes.json.vector } : {};

  // 3. pull: member /changes -> local apply.
  let pulled = 0;
  for (let page = 0; page < maxPages; page += 1) {
    const changes = await _memberRequest(fetchImpl, memberUrl, CONVERSATION_PATHS.changes, {
      method: 'POST', headers, body: { since: pullVector, limit: pageLimit }, purpose: 'conversation-replica',
    });
    if (changes.status === 0) return { ...base, ok: false, state: 'unreachable', pulled, pushed: 0, error: changes.error || 'member_unreachable' };
    if (changes.status < 200 || changes.status >= 300 || !changes.json) {
      return { ...base, ok: false, state: 'error', pulled, pushed: 0, error: _httpError('member_changes', changes) };
    }
    const entries = Array.isArray(changes.json.entries) ? changes.json.entries : [];
    if (entries.length) {
      try {
        const result = conversationSync.applyConversationChanges(db, {
          sourceInstanceId: instanceId,
          entries,
          context: custodyContext,
          // Only the literal 1 is positive; a legacy peer that sends nothing (or 0) is unknown.
          originSchema: changes.json.origin_schema,
        });
        pulled += Number(result.applied) || 0;
        pullVector = result.vector || pullVector;
      } catch {
        return { ...base, ok: false, state: 'error', pulled, pushed: 0, error: 'local_apply_failed' };
      }
    }
    if (changes.json.more !== true) break;
  }

  // 4. push: local changes -> member /apply, page by page.
  let pushed = 0;
  for (let page = 0; page < maxPages; page += 1) {
    const page2 = conversationSync.conversationChangesSince(db, { since: pushVector, limit: pageLimit });
    const entries = page2.entries;
    if (entries.length) {
      const applied = await _memberRequest(fetchImpl, memberUrl, CONVERSATION_PATHS.apply, {
        // The page's own negotiation flag travels with it; the receiver re-validates everything.
        method: 'POST', headers, body: { sourceInstanceId: localInstanceId, entries, origin_schema: page2.origin_schema }, purpose: 'conversation-replica',
      });
      if (applied.status === 0) return { ...base, ok: false, state: 'unreachable', pulled, pushed, error: applied.error || 'member_unreachable' };
      if (applied.status < 200 || applied.status >= 300 || !applied.json) {
        return { ...base, ok: false, state: 'error', pulled, pushed, error: _httpError('member_apply', applied) };
      }
      pushed += Number(applied.json.applied) || entries.length;
      pushVector = (applied.json.vector && typeof applied.json.vector === 'object') ? applied.json.vector : pushVector;
    }
    if (page2.more !== true) break;
  }

  return { ...base, ok: true, state: 'synced', pulled, pushed };
}

// Exponential backoff with jitter, mirroring hosted-sync-worker's _failureDelayMs so a member that
// just failed is not re-dialled every tick.
function _failureDelayMs(env, attempt, options = {}) {
  const base = Math.max(1000, Number(env.CTM_SYNC_FAILURE_BACKOFF_MS || options.failureBackoffMs || DEFAULT_FAILURE_BACKOFF_MS) || DEFAULT_FAILURE_BACKOFF_MS);
  const max = Math.max(base, Number(env.CTM_SYNC_FAILURE_BACKOFF_MAX_MS || options.failureBackoffMaxMs || DEFAULT_FAILURE_BACKOFF_MAX_MS) || DEFAULT_FAILURE_BACKOFF_MAX_MS);
  const exp = Math.min(max, base * Math.max(1, 2 ** Math.max(0, attempt - 1)));
  const jitter = Math.floor(exp * 0.2 * Math.random());
  return Math.min(max, exp + jitter);
}

function _resolveSelfInstanceId(deps = {}, env = process.env) {
  const source = deps.selfInstanceId;
  if (typeof source === 'function') {
    try { return _string(source()); } catch { return ''; }
  }
  if (source) return _string(source);
  return _string(env.CTM_INSTANCE_ID || env.CTM_INSTANCE_TAG || '');
}

function _candidateMembers(db, selfInstanceId) {
  const { machines } = machineRegistry.listMachines({ db });
  return (machines || []).filter((m) => m
    && m.enabled
    && m.health === 'reachable'
    // A reach link carries the session plane only — the conversation/vector routes this round
    // dials are not reach-tagged, so asking a reach member is a 403 `reach_not_allowed` on H.
    && m.transport !== 'reach'
    && m.instanceId
    && m.instanceId !== selfInstanceId);
}

/**
 * One hub round: every reachable registered member, sequentially (only the hub dials, and a
 * slow member must not fan out into concurrent dials). A member inside its failure-backoff window is
 * skipped (and its last state reported) so it never delays the others. After the round, tombstones
 * are pruned only when every member that was attempted ended 'synced'.
 *
 * @param {object} deps { db, fetchImpl, env, peerHeadersFor, memda, now, selfInstanceId }
 */
async function runBrainMemberRound(deps = {}) {
  if (_inFlight) {
    replication.record({ path: 'legacy-round', peer: '', domain: '', ok: true, code: 'in_flight' });
    return { ok: true, skipped: 'in_flight', members: [], pruned: 0 };
  }
  const env = deps.env || process.env;
  if (!_brainSyncEnabled(env)) {
    // A round that never ran is exactly the kind of stop the recorder could not read: name it.
    replication.record({ path: 'legacy-round', peer: '', domain: '', ok: false, code: 'brain_sync_disabled' });
    return { ok: true, disabled: true, members: [], pruned: 0 };
  }
  _inFlight = _runRound(deps).finally(() => { _inFlight = null; });
  return _inFlight;
}

async function _runRound(deps = {}) {
  const env = deps.env || process.env;
  const nowMs = _now(deps);
  const selfInstanceId = _resolveSelfInstanceId(deps, env);
  // The bidirectional feed is AMBIENT bulk work, so its members are the
  // ADMITTED BULK set (hosted-sync-worker passes `bulkReplicaPeerIds()` — at most the ONE standby,
  // never every admitted leaf). An omitted selector keeps the explicit-demand round contract; a
  // PRESENT selector — including `[]` — is the scope. An EMPTY scope does ZERO work: no Memda
  // client is resolved (never the real loopback default), no vector/changes/join request is made,
  // no conversation DB is opened or mutated, and no prune runs.
  const scopedIds = resolveAmbientTargetIds(deps.bulkTargetIds, deps.isBulkTarget);
  const candidates = _candidateMembers(deps.db, selfInstanceId)
    .filter((m) => scopedIds === null || scopedIds.includes(_string(m.instanceId)));
  if (!candidates.length) {
    // No reachable, in-scope member: record it (a stop with zero traffic is otherwise unreadable).
    replication.record({ path: 'legacy-round', peer: '', domain: '', ok: true, code: 'no_members' });
    _lastRound = { at: new Date(nowMs).toISOString(), members: [] };
    return { ok: true, members: [], pruned: 0 };
  }
  const memda = deps.memda || require('./memda-client');
  // Resolved once per round — the CTM store handle the conversation feed reads (see
  // _conversationDb). Null means this node has no conversation store to exchange, and the leg is
  // skipped without a per-member `conversation` verdict.
  const conversationEnabled = _conversationSyncEnabled(env);
  const conversationDb = conversationEnabled ? _conversationDb(deps.db) : null;
  // Read settings.storage_brand once per round (default: the build brand).
  const storageBrand = resolveStorageBrand(deps.storageBrand !== undefined ? deps.storageBrand : deps.db);
  const log = typeof deps.log === 'function' ? deps.log : (line) => console.warn(line);
  const members = [];
  for (const member of candidates) {
    const instanceId = _string(member.instanceId);
    // Re-check the CURRENT admission immediately before each member exchange — the round is
    // full of awaits, and a revoked member must not be dialled (nor given the old full-feed loop).
    // The skip is NAMED and reported; nothing is dialled, staged or mutated for it.
    if (scopedIds !== null && !isAmbientTargetAllowed(instanceId, deps.isBulkTarget)) {
      replication.record({ path: 'legacy-round', peer: instanceId, domain: '', ok: false, code: 'population_not_admitted' });
      members.push({ instanceId, state: 'population_not_admitted', pulled: 0, pushed: 0, skipped: true });
      continue;
    }
    // The map is per-leg; a member is skipped only when one of its legs is INSIDE its backoff
    // window. An ordinary refusal/fault parks BOTH legs (see below), so this is byte-identical to the
    // old member-only map; a conversation-side exclusion parks neither, so the member dials on.
    const prior = _parkedEntry(instanceId, nowMs);
    if (prior) {
      // Inside its failure-backoff window: the member was NOT dialled this round, and that skip is
      // its own outcome (nothing else would explain the silence).
      replication.record({ path: 'legacy-round', peer: instanceId, domain: '', ok: false, code: 'backoff' });
      // Follow-up: a brand-mismatch backoff entry keeps the refusal's { mine, theirs }, so the
      // sync-status route names the disagreeing brands for the whole 15-minute window, not only
      // in the once-per-peer log line.
      members.push({ instanceId, state: prior.state || 'unreachable', pulled: 0, pushed: 0, backoff: true, ...(prior.detail ? { detail: prior.detail } : {}) });
      continue;
    }
    let result;
    try {
      result = await syncMemberBrainOnce(member, {
        fetchImpl: deps.fetchImpl,
        peerHeadersFor: deps.peerHeadersFor,
        memda,
        env,
        now: deps.now,
        pageLimit: deps.pageLimit,
        maxPages: deps.maxPages,
        storageBrand,
        // The join state machine's own seams. Absent -> memory-join's defaults.
        chunksPerTick: deps.chunksPerTick,
        readChunk: deps.readChunk,
      });
    } catch (err) {
      result = { ok: false, member: instanceId, state: 'error', pulled: 0, pushed: 0, error: err?.message || String(err) };
    }
    // The conversation-history leg runs AFTER the brain leg and is
    // independent of its verdict — a member mid-join still exchanges items (no snapshot needed),
    // and a broken conversation leg must never turn a green brain leg red.
    let conversation = null;
    // A peer that refused our brand on the brain leg is not dialled again this round.
    if (conversationDb && result.state === 'brand_mismatch') {
      conversation = { ok: false, state: 'brand_mismatch', pulled: 0, pushed: 0 };
    } else if (conversationDb) {
      try {
        conversation = await syncMemberConversationOnce(member, {
          db: conversationDb,
          fetchImpl: deps.fetchImpl,
          peerHeadersFor: deps.peerHeadersFor,
          env,
          pageLimit: deps.pageLimit,
          maxPages: deps.maxPages,
          storageBrand,
        });
      } catch (err) {
        conversation = { ok: false, state: 'error', pulled: 0, pushed: 0, error: err?.message || String(err) };
      }
    } else if (!conversationEnabled) {
      conversation = { ok: true, state: 'disabled', pulled: 0, pushed: 0 };
    }
    members.push({
      instanceId,
      state: result.state,
      pulled: result.pulled,
      pushed: result.pushed,
      ...(result.error ? { error: result.error } : {}),
      ...(result.detail ? { detail: result.detail } : {}),
      ...(conversation ? { conversation } : {}),
    });
    // The round's per-member verdict, per DOMAIN, in one bounded recorder — the brain
    // leg and the (independent) conversation leg are separate outcomes, each with its own state/count.
    replication.record({
      path: 'legacy-round', peer: instanceId, domain: 'brain',
      ok: result.ok === true, code: result.state || result.error || '',
      applied: _pulledPushed(result),
    });
    if (conversation) {
      replication.record({
        path: 'legacy-round', peer: instanceId, domain: 'conversation',
        ok: conversation.ok === true, code: conversation.state || conversation.error || '',
        applied: _pulledPushed(conversation),
      });
    }
    const brandRefusal = result.state === 'brand_mismatch'
      ? result.detail
      : (conversation && conversation.state === 'brand_mismatch' ? conversation.detail : null);
    if (brandRefusal) {
      const key = `${brandRefusal.mine || ''}->${brandRefusal.theirs || ''}`;
      if (_brandLogged.get(instanceId) !== key) {
        _brandLogged.set(instanceId, key);
        log(`[memory-sync] member ${instanceId} storage brand mismatch (mine=${brandRefusal.mine || '-'} theirs=${brandRefusal.theirs || '-'}); not syncing, retry in 15 min`);
      }
      _parkMember(instanceId, { attempts: 0, nextAt: nowMs + BRAND_MISMATCH_BACKOFF_MS, state: 'brand_mismatch', detail: { mine: brandRefusal.mine, theirs: brandRefusal.theirs } });
      continue;
    }
    _brandLogged.delete(instanceId);
    if (result.state === 'unreachable' || result.state === 'error') {
      const attempt = ((prior && Number(prior.attempts)) || 0) + 1;
      _parkMember(instanceId, { attempts: attempt, nextAt: nowMs + _failureDelayMs(env, attempt, deps), state: result.state });
    } else {
      _clearMember(instanceId);
      // The conversation leg's window exclusion is REPORTED (the Machines row reads this map
      // through `memorySyncMemberState`) but is NOT a fault. It is written on the CONVERSATION leg
      // ONLY — the memory leg keeps no park entry — so the next round dials memory as usual, and it is
      // written after the failure-ladder bookkeeping above, so a brain-leg fault keeps its own verdict
      // and its own backoff. `nextAt: 0` is the whole statement: the entry never parks that leg.
      if (conversation && conversation.state === EXCLUDED_WINDOW_STATE) {
        _memberState.set(_legKey(instanceId, 'conversation'), { attempts: 0, nextAt: 0, state: EXCLUDED_WINDOW_STATE, detail: conversation.detail });
      }
    }
  }

  let pruned = 0;
  // The PRUNE gate is deliberately NOT the round's `ok` whitelist below: it is narrower
  // (`every member 'synced'`), and the exclusion stays in each member's `conversation` sub-object
  // precisely so it can never suppress the fleet-wide prune.
  if (members.length > 0 && members.every((m) => m.state === 'synced')) {
    try {
      const res = await _memdaRequest(memda, LOCAL_PATHS.pruneTombstones, { method: 'POST', body: {} });
      if (res.json && Number.isFinite(Number(res.json.pruned))) pruned = Number(res.json.pruned) || 0;
    } catch {
      pruned = 0; // REPORT: prune is best-effort; a failure leaves the tombstones and the next round retries
    }
  }

  _lastRound = { at: new Date(nowMs).toISOString(), members };
  // A member mid-join is not an error (it is making progress); only a broken exchange flips `ok`.
  return { ok: members.every((m) => JOIN_PROGRESS_STATES.has(m.state) || ROUND_OK_STATES.has(m.state)), members, pruned };
}

/** Observability only (no route in this change): the last round's verdict per member. */
function memorySyncStatus() {
  return {
    lastRoundAt: _lastRound ? _lastRound.at : null,
    members: _lastRound ? _lastRound.members : [],
  };
}

/**
 * The sync verdict this process HOLDS for ONE member — `{ state }`, where `state` is the
 * per-member module state above ('brand_mismatch' for a peer that refuses every memory / conversation
 * / population-history exchange across build families, 'unreachable'/'error' inside a failure-backoff
 * window, 'excluded_window' for a peer the open brand window names on the conversation leg).
 * The map is keyed per leg but this accessor reports the member's ONE verdict: the memory leg's entry
 * first, else the conversation leg's — which is where a lone exclusion lives. `null` when this process
 * has no verdict for that member (never dialled, or the entry was cleared by the last successful
 * exchange), so a caller can tell "nothing to report" from a state.
 *
 * READ-ONLY and pure: it copies the state out, never hands out the live entry, and writes nothing —
 * no DB, no network, no timer, and no change to the retry timing or the stored state. The Machines
 * row (`lib/api/machines/parts/01-self-hub.js`) is the one consumer.
 *
 * @param {string} instanceId the member's instance id
 * @returns {{state: string}|null}
 */
function memorySyncMemberState(instanceId) {
  const id = _string(instanceId);
  // The member's ONE verdict: the memory leg's entry when it has one, else the conversation leg's (the
  // exclusion lives there alone). A whole-member park writes both legs, so the memory leg is
  // read first and this is byte-identical to the old member-only map for every pre-existing state.
  const entry = _legEntry(id, 'memory') || _legEntry(id, 'conversation');
  const state = _string(entry && entry.state, 40);
  // ORDER (kept deliberately): a state this process HOLDS wins — a brand refusal or an exclusion is
  // the more specific statement about the member and must keep its own line on the row. Only when this
  // process holds no verdict does the REPLICATION alarm answer.
  if (state) return { state };
  return _stalledVerdict(id);
}

/**
 * The peer's own NATIVE
 * replication alarm. A member's upload to the primary can fail on every
 * attempt while its Machines row reads healthy the whole time, because the row only ever asked the
 * legacy round's map — which says nothing about a direction the legacy round never ran.
 *
 * `{ state: 'stalled', since }`, or `null`. `since` is the instant the stall is measured from: the
 * direction's `lastOkAt` once it has ever succeeded, else its first failure, so a direction that has
 * NEVER succeeded still says "for how long" — and `null` only if the direction has no attempt at all
 * (which cannot be stalled).
 *
 * A PURE read: module state in, a copy out. No DB, no network, no timer, no write — the same contract
 * `memorySyncMemberState` has always had. It is time-based, so only the VERDICT moves between two
 * reads; nothing is stored by reading it.
 */
function _stalledVerdict(id) {
  try {
    const read = replication && typeof replication.stalledFor === 'function' ? replication.stalledFor : null;
    if (!read) return null;
    const stalled = read.call(replication, id);
    if (!stalled || typeof stalled !== 'object') return null;
    return { state: 'stalled', since: typeof stalled.since === 'string' && stalled.since ? stalled.since : null };
  } catch {
    return null; // expected: an unreadable recorder claims nothing about a peer
  }
}

/** Test seam: forget the per-member backoff + last round (module state survives a process). */
function _resetMemorySyncStateForTests() {
  _memberState.clear();
  _brandLogged.clear();
  _lastRound = null;
  _inFlight = null;
}

module.exports = {
  syncMemberBrainOnce,
  syncMemberConversationOnce,
  runBrainMemberRound,
  memorySyncStatus,
  memorySyncMemberState,
  BRAND_MISMATCH_BACKOFF_MS,
  _resetMemorySyncStateForTests,
};
