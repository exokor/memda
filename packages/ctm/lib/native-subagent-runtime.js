'use strict';

// The event-driven runtime that keeps every live Claude/Codex lead session's
// `s._nativeSubagents` ({ items, truncated }) current.
//
// Properties this module must keep:
//   * event-driven, coalesced per lead -- one build in flight plus one pending. No polling.
//   * no synchronous filesystem call; the only IO is the ASYNC clear-store read/write, the ASYNC
//     per-pid process-start read (lib/host-registry.js's bounded `ps -o lstart=`), and the
//     read-pool op (which runs off the main thread). This module owns no fs.*Sync and launches no
//     process of its own.
//   * no DB statement on the main thread: the Codex descendant query goes through runReadPoolOp.
//   * a failed build is REPORTED (recordDiagnostic) and the previous list is kept -- never cleared.
//   * Source authority: the build result's private `sources`
//     map (key -> transcript path) is retained per lead ONLY for the current provider root and its
//     currently listed items; resolveReviewTarget is the single reader and fails closed.

const path = require('path');
const nativeSubagentTree = require('./native-subagent-tree');
// The process-start read is lib/host-registry.js's own ledgered helper (one bounded ASYNC
// `ps -o lstart=` under LC_ALL=C), reused so the codebase has a single "when did this pid start" reader.
const { readProcessStartTime: defaultReadProcessStartTime } = require('./host-registry');
const { parseTaskNotification } = require('./claude-task-notification');
const { runOutsideRequestZone } = require('./main-db-census');
const clampedTimer = require('./session-create/clamped-timer');

const NATIVE_AGENTS = new Set(['claude', 'codex']);

// Same normalisation as lib/native-subagent-tree.js: lowercase, spaces/_/- removed, so
// "Agent", "agent", "Task" and "task" all compare equal.
function _normaliseToolName(name) {
  return String(name || '').toLowerCase().replace(/[\s_-]+/g, '');
}

function _isAgentOrTask(toolName) {
  const normalised = _normaliseToolName(toolName);
  return normalised === 'agent' || normalised === 'task';
}

// A lead's provider session/thread id: the server-owned id first, the hook-captured token as fallback
// (sessionToken is only set once a hook has arrived, so it is empty after a CTM restart).
function _leadAgentSessionId(session) {
  return String((session && (session._claudeSessionId || session.sessionToken)) || '');
}

// The lead's Claude transcript: the hook-reported path when present, else the server-owned project dir +
// session id (same rule as server.js _activeSessionStreamPath), else the stored jsonlPath.
function _leadTranscriptPath(session) {
  if (!session) return '';
  if (session._claudeHookTranscriptPath) return String(session._claudeHookTranscriptPath);
  const sid = _leadAgentSessionId(session);
  if (session._claudeProjectDir && sid) return path.join(String(session._claudeProjectDir), sid + '.jsonl');
  return String(session.jsonlPath || '');
}

function createNativeSubagentRuntime({
  getSession,
  listSessions,
  detectAgentType,
  runReadPoolOp,
  getDbPath,
  clearStore,
  retainMs,
  // The per-LEAD retainMs resolver,
  // so a native sub-agent's wait honours the SAME per-project `.ctm.json` `worker.retainMs` the CTM
  // worker path resolves (`_retainMsForSession`). server/init/14.js injects it; absent (or returning a
  // non-finite / non-positive value) falls back to the `retainMs` source constant.
  retainMsForLead,
  bootAtMs,
  now = Date.now,
  onChanged,
  recordDiagnostic,
  minIntervalMs = 1000,
  buildList = nativeSubagentTree.buildNativeSubagentList,
  // The clamped, unref'd one-shot the native expiry timer uses (the same primitive
  // 02-retire-worker.js arms retirement with). Injected for tests.
  armAt = clampedTimer.armAt,
  // The union of every open socket's `ws.reviewing` set, so a native item the
  // owner has open in a review reader stays listed past its expiry. Injected by server/init/14.js.
  getReviewKeys = () => new Set(),
  // The OS process-start reader for a pid ('' for a dead pid, a missing `ps`, a timeout,
  // or win32 => startedAtMs 0 => the start-time half is skipped). Injected for tests.
  readProcessStartTime = defaultReadProcessStartTime,
} = {}) {
  const lifecycles = new Map();
  const childToLead = new Map();
  // leadId -> { clearedAtMs, hiddenKeys: Map<key, atMs> }. The single in-memory authority for both
  // the group cutoff and the per-row hide set; persisted as the v2 store record.
  const clearState = new Map();
  // pid -> Promise<number>|number: read ONCE per pid, never per build. Bounded so a long-lived
  // process cannot grow it unboundedly.
  const pidStartCache = new Map();
  const PID_START_CACHE_MAX = 512;
  const requests = new Map();
  // session OBJECT -> { providerRoot, provider, claudeRootPath, sources: Map<key, transcriptPath> }.
  // PRIVATE: never serialized into _nativeSubagents ("private source authority never goes to
  // browser"). A WeakMap keyed by the captured session does not keep removed session objects alive.
  // Garbage collection owns reclamation; review access still requires the current live session,
  // with no prune pass, timer or registry to keep in sync.
  const reviewAuthority = new WeakMap();

  function lifecycleOf(leadId) {
    const id = String(leadId || '');
    let lc = lifecycles.get(id);
    if (!lc) {
      lc = nativeSubagentTree.createClaudeLifecycle({ bootAtMs });
      lifecycles.set(id, lc);
    }
    return lc;
  }

  // One process start time per pid, cached as its promise so concurrent builds share a single
  // read. The reader resolves `ps`'s locale-stable `lstart` STRING ('' when there is no reading), which
  // is parsed to epoch ms here; a non-numeric pid, an empty reading and an unparseable one are all 0 --
  // unknown -- so the start-time half is skipped rather than fired on a guess. Bounded by
  // PID_START_CACHE_MAX.
  function _pidStartMsFor(pid) {
    const numeric = Number(pid);
    if (!Number.isInteger(numeric) || numeric <= 0) return Promise.resolve(0);
    const cached = pidStartCache.get(numeric);
    if (cached !== undefined) return cached;
    const pending = Promise.resolve()
      .then(() => (typeof readProcessStartTime === 'function' ? readProcessStartTime(numeric) : ''))
      .then((text) => {
        const parsed = Date.parse(String(text || '').trim());
        return Number.isNaN(parsed) ? 0 : parsed;
      })
      .catch(() => 0); /* expected: a reader failure is "unknown start time", never a thrown build */
    pidStartCache.set(numeric, pending);
    while (pidStartCache.size > PID_START_CACHE_MAX) {
      const oldest = pidStartCache.keys().next().value;
      if (oldest === undefined) break;
      pidStartCache.delete(oldest);
    }
    return pending;
  }

  // Normalise either a v2 record ({ v: 2, clearedAtMs, hiddenKeys }) or a legacy v1 record
  // ({ v: 1, clearedAtMs }) into the in-memory shape. A v1 record simply has no hiddenKeys.
  function _normalizeClearRecord(record) {
    const rec = record && typeof record === 'object' ? record : null;
    const hiddenKeys = new Map();
    const raw = rec && rec.hiddenKeys;
    if (raw && typeof raw === 'object') {
      for (const key of Object.keys(raw)) {
        const at = Number(raw[key]);
        if (key && Number.isFinite(at)) hiddenKeys.set(key, at);
      }
    }
    return { clearedAtMs: Number(rec && rec.clearedAtMs) || 0, hiddenKeys };
  }

  // Load a lead's clear state from the store ONCE, merging any clear() that raced the read.
  async function _loadClearState(leadId) {
    let record = null;
    try {
      record = clearStore ? await clearStore.read(leadId) : null;
    } catch {
      record = null; /* expected: an unreadable clear store means "never cleared" */
    }
    const loaded = _normalizeClearRecord(record);
    const raced = clearState.get(leadId);
    if (raced) {
      loaded.clearedAtMs = Math.max(loaded.clearedAtMs, Number(raced.clearedAtMs) || 0);
      for (const [key, at] of raced.hiddenKeys) loaded.hiddenKeys.set(key, at);
    }
    clearState.set(leadId, loaded);
    return loaded;
  }

  // Persist the v2 record. Never throws: a store-write failure is REPORTED and the in-memory state
  // (already mutated by the caller) stays authoritative for this process.
  async function _persistClearState(leadId, state) {
    if (!clearStore) return;
    const hiddenKeys = {};
    for (const [key, at] of state.hiddenKeys) hiddenKeys[key] = at;
    try {
      await clearStore.write(leadId, { v: 2, clearedAtMs: state.clearedAtMs, hiddenKeys });
    } catch (err) {
      _report('native-subagents-clear-failed', {
        leadId, code: (err && err.code) || 'error', message: String((err && err.message) || '').slice(0, 200),
      });
    }
  }

  // REPORT disposition: a diagnostic-sink failure never breaks the runtime.
  function _report(kind, payload) {
    try {
      if (typeof recordDiagnostic === 'function') recordDiagnostic(payload && payload.leadId, kind, payload);
    } catch {
      /* expected: the diagnostic sink is best-effort */
    }
  }

  // -----------------------------------------------------------------------------------------
  // Lead resolution: ctm_id first, then the session whose
  // sessionToken equals the hook's session_id, else ignore.

  function _resolveClaudeLead(payload) {
    const body = payload && typeof payload === 'object' ? payload : {};
    const direct = String(body.ctm_id || '');
    if (direct && typeof getSession === 'function') {
      const byId = getSession(direct);
      if (byId) return { id: direct, session: byId };
    }
    const token = String(body.session_id || '');
    if (token && typeof listSessions === 'function') {
      for (const entry of listSessions()) {
        if (!Array.isArray(entry)) continue;
        const id = String(entry[0]);
        const session = entry[1];
        if (session && _leadAgentSessionId(session) === token) return { id, session };
      }
    }
    return null;
  }

  function _sessionAgentType(session) {
    if (!session) return null;
    try {
      return detectAgentType(session.cmd || '');
    } catch {
      /* expected: a malformed cmd simply has no agent type */
      return null;
    }
  }

  // -----------------------------------------------------------------------------------------
  // Coalesced debounce. NOT polling: a timer is armed only by an event.

  function _requestState(leadId) {
    let state = requests.get(leadId);
    if (!state) {
      state = { timer: null, inFlight: false, pending: false, lastStartAt: 0 };
      requests.set(leadId, state);
    }
    return state;
  }

  function request(leadId) {
    const id = String(leadId || '');
    if (!id) return;
    const state = _requestState(id);
    if (state.inFlight) {
      state.pending = true;
      return;
    }
    if (state.timer) return;
    const delay = Math.max(0, state.lastStartAt + Number(minIntervalMs || 0) - now());
    state.timer = setTimeout(() => {
      state.timer = null;
      _run(id);
    }, delay);
    if (state.timer && typeof state.timer.unref === 'function') state.timer.unref();
  }

  function _run(leadId) {
    const state = _requestState(leadId);
    state.timer = null;
    state.lastStartAt = now();
    state.inFlight = true;
    Promise.resolve()
      // A request only STARTS the rebuild; the build reads the main DB (statTranscript's manifest
      // probe), and inside the request zone primary throws CTM_MAIN_DB_REQUEST_FORBIDDEN. It is
      // deferred background work, so it must run outside the zone (the same pattern as
      // session-state-bus/status-hooks).
      .then(() => runOutsideRequestZone(() => build(leadId)))
      .catch((err) => {
        _report('native-subagents-build-failed', {
          leadId,
          code: (err && err.code) || 'error',
          message: String((err && err.message) || err || '').slice(0, 200),
        });
      })
      .then(() => {
        state.inFlight = false;
        if (state.pending) {
          state.pending = false;
          request(leadId);
        }
      });
  }

  // -----------------------------------------------------------------------------------------
  // The native expiry timer. ONE clamped, unref'd one-shot per lead, armed at the
  // earliest upcoming item expiry; it calls request(leadId) so the list rebuilds with no other
  // event. Every build cancels or replaces it ("at most one armed timer per lead"). A null
  // nextExpiryMs (nothing time-limited left) cancels it. Never a setInterval, never a sweep.

  const expiryTimers = new Map(); // leadId -> { timer }

  function _expiryState(leadId) {
    let state = expiryTimers.get(leadId);
    if (!state) { state = { timer: null }; expiryTimers.set(leadId, state); }
    return state;
  }

  function _armExpiry(leadId, nextExpiryMs) {
    const state = _expiryState(leadId);
    if (state.timer) { clearTimeout(state.timer); state.timer = null; }
    const nowMs = now();
    // Strictly future only: an expiry at or before `now` would fire immediately with no change.
    if (!Number.isFinite(nextExpiryMs) || nextExpiryMs <= nowMs) return;
    armAt(nextExpiryMs, { now, fire: () => request(leadId), onArm: (timer) => { state.timer = timer; } });
  }

  // The union of every open socket's `ws.reviewing`, narrowed to this lead's `native:<leadId>:<key>`
  // keys (the predicate's finite set). A getter that throws / is absent yields an empty set --
  // an item just falls back to the time rule.
  function _reviewKeysForLead(leadId) {
    const keys = new Set();
    let all = null;
    try {
      all = typeof getReviewKeys === 'function' ? getReviewKeys() : null;
    } catch {
      /* expected: an unreadable socket set only loses the "open reader holds it" exemption */
      all = null;
    }
    const prefix = 'native:' + String(leadId || '') + ':';
    if (all && typeof all[Symbol.iterator] === 'function') {
      for (const key of all) if (typeof key === 'string' && key.startsWith(prefix)) keys.add(key);
    }
    return keys;
  }

  // Every open review tab gained/lost names a lead; rebuild that lead's list
  // so an item the reader closed is dropped, or one it opened is held. Called from lib/ws/lifecycle.js.
  function _leadIdFromReviewKey(key) {
    const k = String(key || '');
    const start = 'native:'.length;
    if (!k.startsWith('native:')) return '';
    const end = k.indexOf(':', start);
    return end > start ? k.slice(start, end) : '';
  }

  function onReviewKeysChanged(gained, lost) {
    const leads = new Set();
    for (const key of [...(Array.isArray(gained) ? gained : []), ...(Array.isArray(lost) ? lost : [])]) {
      const leadId = _leadIdFromReviewKey(key);
      if (leadId) leads.add(leadId);
    }
    for (const leadId of leads) request(leadId);
  }

  // -----------------------------------------------------------------------------------------
  // Build.

  // The wait a native item is listed for, resolved PER LEAD through
  // the injected resolver (the SAME `.ctm.json` `worker.retainMs` the CTM worker path reads) and
  // falling back to the `retainMs` source constant whenever the resolver is absent, throws, or
  // yields a non-finite / non-positive value. Deliberately tolerant: retention must never throw just
  // because a caller's deps double omits the optional hook.
  function _retainMsForLead(leadId) {
    let resolved;
    try {
      resolved = typeof retainMsForLead === 'function' ? retainMsForLead(leadId) : undefined;
    } catch {
      /* expected: a throwing resolver only loses the per-project override; the source default is a safe retention window */
      resolved = undefined;
    }
    const value = Number(resolved);
    return Number.isFinite(value) && value > 0 ? Math.floor(value) : retainMs;
  }

  async function build(leadId) {
    const session = typeof getSession === 'function' ? getSession(leadId) : undefined;
    if (!session) return;
    const agentType = _sessionAgentType(session);
    if (!NATIVE_AGENTS.has(agentType)) return;

    // Capture the session object and its provider identity BEFORE the first
    // await. Every later stage is built from THESE values and revalidated against the live session,
    // so a lead that is resumed, replaced or removed mid-build can never publish stale items or
    // retain stale source authority.
    const providerRoot = _leadAgentSessionId(session);
    const claudeRootPath = agentType === 'claude' ? _leadTranscriptPath(session) : '';
    const t = now();
    const stillCurrent = () => {
      const current = typeof getSession === 'function' ? getSession(leadId) : undefined;
      if (current !== session) return false;
      if (_sessionAgentType(current) !== agentType) return false;
      if (_leadAgentSessionId(current) !== providerRoot) return false;
      if (agentType === 'claude' && _leadTranscriptPath(current) !== claudeRootPath) return false;
      return true;
    };
    const abandon = () => {
      // Never publish public items / childToLead / broadcast for a stale capture.
      reviewAuthority.delete(session);
    };

    let clear = clearState.get(leadId);
    if (clear === undefined) clear = await _loadClearState(leadId);
    if (!stillCurrent()) { abandon(); return; }
    const clearedAtMs = Number(clear.clearedAtMs) || 0;
    const hiddenKeys = new Set(clear.hiddenKeys.keys());

    // The lead's process GENERATION. `alive` is the status ledger's own exit fact (a
    // lead that exited is not vouching for any child); `startedAtMs` is the OS start time of the
    // session's agent pid, read once per pid. A resumed lead is a NEW process on the same logical
    // session, so its start time separates it from the one that hosted an old item. 0 = unknown, and
    // The start-time half is then skipped.
    const verdict = session._statusLedger?.verdict(t);
    const leadProcess = {
      alive: verdict ? verdict.status !== 'exited' : true,
      startedAtMs: await _pidStartMsFor(Number((session.ptyProcess && session.ptyProcess.pid) || session.pid)),
    };
    if (!stillCurrent()) { abandon(); return; }
    const declared = session._statusLedger?.backgroundSnapshot?.(t) || null;

    let lead;
    let codexRows;
    if (agentType === 'claude') {
      lead = {
        provider: 'claude',
        sessionToken: providerRoot,
        transcriptPath: claudeRootPath,
        leadProcess,
        clearedAtMs,
        leadId,
        lifecycle: lifecycleOf(leadId),
      };
    } else {
      // A walk from an empty root is meaningless -- and the root is the CAPTURED one, never re-read.
      if (!providerRoot) return;
      // No time cutoff in the walk (a recent row stays running, a stale one ages
      // out); the clear rule below filters per row. The pool op's cutoffIso is likewise null here.
      const result = await runReadPoolOp('nativeSubagentCodexDescendants', {
        dbPath: typeof getDbPath === 'function' ? getDbPath() : undefined,
        rootThreadId: providerRoot,
        cutoffIso: null,
      });
      // The lead may have been resumed while the pool op was queued/running.
      if (!stillCurrent()) { abandon(); return; }
      codexRows = result && result.rows;
      lead = {
        provider: 'codex', sessionToken: providerRoot, leadProcess, clearedAtMs, leadId, lifecycle: null,
      };
    }

    // The per-lead wait the window and the expiry one-shot below both use.
    const afterMs = _retainMsForLead(leadId);

    const list = await buildList(lead, {
      nowMs: t, afterMs, retainMs: afterMs, declared, codexRows,
      hiddenKeys, reviewingKeys: _reviewKeysForLead(leadId),
    });
    if (!stillCurrent()) { abandon(); return; }

    // (re)arm the single per-lead expiry one-shot from the freshly computed deadline.
    _armExpiry(leadId, Number(list && list.nextExpiryMs));

    const items = Array.isArray(list && list.items) ? list.items : [];

    // Private sources for KEPT items only. An item key that appears twice in the inventory is
    // AMBIGUOUS (two provider files, one identity): record no source at all rather than letting the
    // last path silently win while the first item is served.
    const rawSources = list && typeof list.sources === 'object' && list.sources ? list.sources : {};
    const keyCounts = new Map();
    for (const item of items) {
      if (!item || item.key == null) continue;
      const itemKey = String(item.key);
      keyCounts.set(itemKey, (keyCounts.get(itemKey) || 0) + 1);
    }
    const sources = new Map();
    if (providerRoot) {
      for (const item of items) {
        if (!item || item.key == null) continue;
        const itemKey = String(item.key);
        if (keyCounts.get(itemKey) !== 1) continue;
        const sourcePath = rawSources[itemKey];
        if (typeof sourcePath === 'string' && sourcePath) sources.set(itemKey, sourcePath);
      }
      // The session OBJECT is the key, so a replaced session can never read this entry back.
      reviewAuthority.set(session, { providerRoot, provider: agentType, claudeRootPath, sources });
    } else {
      reviewAuthority.delete(session);
    }

    if (agentType === 'codex') {
      for (const item of items) {
        if (item && item.id != null) childToLead.set(String(item.id), leadId);
      }
    }

    // The lead's
    // launch-applied DELEGATE pick, carried on the same payload as the rows so a client can mark a
    // row whose served model is not the pick. Only a `routed` pick names a model; every other kind
    // (none/unservable/absent) is null and marks nothing. Read from the session object, never
    // re-derived -- a pre-pick session has no `subagent_pick` at all.
    const pick = session.subagent_pick && session.subagent_pick.kind === 'routed' && session.subagent_pick.model
      ? { kind: 'routed', model: String(session.subagent_pick.model) }
      : null;
    const next = { items, truncated: Number((list && list.truncated) || 0), pick };
    if (JSON.stringify(next) !== JSON.stringify(session._nativeSubagents || null)) {
      session._nativeSubagents = next;
      session._nativeSubagentsRev = (session._nativeSubagentsRev || 0) + 1;
      try {
        if (typeof onChanged === 'function') onChanged(leadId);
      } catch {
        /* expected: a broadcast failure never fails the build */
      }
    }
  }

  // -----------------------------------------------------------------------------------------
  // Claude hook observation.

  // A hook body may carry the raw hook JSON under `payload` (older installed wrappers). Read the
  // typed field first, then the embedded object -- same fallback shape as telemetry-receiver.js.
  function _hookField(body, name) {
    const direct = body && body[name];
    if (direct != null && direct !== '') return String(direct);
    const raw = body && body.payload;
    if (!raw) return '';
    try {
      const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
      const value = parsed && parsed[name];
      return value == null ? '' : String(value);
    } catch {
      /* expected: an unparseable embedded payload simply has no typed field */
      return '';
    }
  }

  function observeClaudeHook(route, payload) {
    const resolved = _resolveClaudeLead(payload);
    if (!resolved) return;
    if (_sessionAgentType(resolved.session) !== 'claude') return;
    const leadId = resolved.id;
    const lc = lifecycleOf(leadId);
    const body = payload && typeof payload === 'object' ? payload : {};
    const toolName = _hookField(body, 'tool_name');
    const routeName = String(route || '');

    if (routeName === 'menu') {
      nativeSubagentTree.onClaudeToolHook(lc, {
        phase: 'pre', toolName, toolUseId: _hookField(body, 'tool_use_id'),
      });
    } else if (routeName === 'PostToolUse') {
      nativeSubagentTree.onClaudeToolHook(lc, {
        phase: 'post', toolName, toolUseId: _hookField(body, 'tool_use_id'),
      });
    } else if (routeName === 'PostToolUseFailure') {
      nativeSubagentTree.onClaudeToolHook(lc, {
        phase: 'post_failure', toolName, toolUseId: _hookField(body, 'tool_use_id'),
      });
    } else if (routeName === 'start') {
      const eventName = String(_hookField(body, 'hook_event_name') || '').toLowerCase();
      if (eventName === 'sessionstart') {
        nativeSubagentTree.onClaudeSessionStart(lc, { source: _hookField(body, 'source'), atMs: now() });
      } else {
        const note = parseTaskNotification(_hookField(body, 'prompt_head'));
        if (note) nativeSubagentTree.onClaudeTaskNotification(lc, { id: note.id, status: note.status, atMs: now() });
      }
    } else if (routeName === 'stop') {
      if (!body.agent_id) nativeSubagentTree.onClaudeStop(lc, { atMs: now() });
    }

    const triggers = routeName === 'start' || routeName === 'stop'
      || ((routeName === 'menu' || routeName === 'PostToolUse' || routeName === 'PostToolUseFailure')
        && _isAgentOrTask(toolName));
    if (triggers) request(leadId);
  }

  // -----------------------------------------------------------------------------------------
  // Codex rollout observation.

  function observeCodexRolloutEvent(threadId) {
    const token = String(threadId || '');
    if (!token) return;
    if (typeof listSessions === 'function') {
      for (const entry of listSessions()) {
        if (!Array.isArray(entry)) continue;
        const id = String(entry[0]);
        const session = entry[1];
        if (session && _leadAgentSessionId(session) === token && _sessionAgentType(session) === 'codex') {
          request(id);
          return;
        }
      }
    }
    const leadId = childToLead.get(token);
    if (leadId) request(leadId);
  }

  // -----------------------------------------------------------------------------------------
  // Clear: the group cutoff (clearedAtMs)
  // and the per-row hide set (hiddenKeys), persisted through the existing JSON store as v2.

  // options: {} -> group clear (advance the cutoff); { keys: string[] } -> hide those rows by key.
  // The in-memory state is mutated BEFORE the store write is awaited: clear() is the caller's fence
  // and must take effect immediately, not after the async persistence lands.
  async function clear(leadId, options = {}) {
    const id = String(leadId || '');
    const opts = options && typeof options === 'object' ? options : {};
    const state = clearState.get(id) || await _loadClearState(id);
    const atMs = now();
    if (Array.isArray(opts.keys)) {
      const keys = opts.keys.map((key) => String(key == null ? '' : key)).filter((key) => key);
      for (const key of keys) state.hiddenKeys.set(key, atMs);
      await _persistClearState(id, state);
      request(id);
      return { hidden: keys.length };
    }
    state.clearedAtMs = atMs;
    await _persistClearState(id, state);
    request(id);
    return { clearedAtMs: atMs };
  }

  // -----------------------------------------------------------------------------------------
  // The single reader of the private source authority. Fails closed: it returns a
  // target ONLY for the SAME captured session object, on the same provider/root/Claude root path,
  // with the key currently listed exactly once and not fenced by the lead's current clear cutoff.

  function _reviewCutoffFor(leadId) {
    const state = clearState.get(leadId);
    if (state) return Number(state.clearedAtMs) || 0;
    // Never cleared in this process -> no cutoff (the build's own clearStore load only refines this).
    return 0;
  }

  // "Ended" is the inventory's own predicate: everything except a running or quiet child is
  // ended, so `idle` (Codex task_complete), `interrupted` (turn_aborted) and Codex `unknown` are
  // ended too. Delegated to lib/native-subagent-tree.js's _isEndedItemStatus -- ONE
  // predicate, so the reader fence and the listing/expiry rules can never drift apart.
  function _isEndedStatus(status) {
    return nativeSubagentTree._isEndedItemStatus(status);
  }

  function resolveReviewTarget(leadId, key) {
    const id = String(leadId || '');
    const itemKey = String(key || '');
    if (!id || !itemKey) return null;
    // Resolve the LIVE session first: the WeakMap is keyed by the exact session object, so a
    // removed or replaced session simply has no entry to read.
    const session = typeof getSession === 'function' ? getSession(id) : undefined;
    if (!session) return null;
    const authority = reviewAuthority.get(session);
    if (!authority || !authority.providerRoot) return null;
    // A provider switch on the same root, or a repointed Claude root transcript path, is not the
    // capture this map belongs to -- drop the entry and refuse.
    if (_sessionAgentType(session) !== authority.provider
        || !NATIVE_AGENTS.has(authority.provider)
        || _leadAgentSessionId(session) !== authority.providerRoot
        || (authority.provider === 'claude' && _leadTranscriptPath(session) !== authority.claudeRootPath)) {
      reviewAuthority.delete(session);
      return null;
    }
    const list = session._nativeSubagents;
    const items = Array.isArray(list && list.items) ? list.items : [];
    const matches = items.filter((entry) => String(entry && entry.key) === itemKey);
    // 0 -> not currently listed; >1 -> the inventory is ambiguous about this identity.
    if (matches.length !== 1) return null;
    const item = matches[0];
    const transcriptPath = authority.sources.get(itemKey);
    if (typeof transcriptPath !== 'string' || !transcriptPath) return null;
    // The current clear cutoff fences immediately -- an ENDED item at/before it has no authority,
    // while a running/quiet item remains eligible (it may still be appended to). A per-row hide is
    // already reflected by the item's absence from the list above, so it needs no check here.
    const cutoffMs = _reviewCutoffFor(id);
    if (cutoffMs > 0 && _isEndedStatus(item.status) && (Number(item.lastActivityMs) || 0) <= cutoffMs) return null;
    return { leadId: id, providerRoot: authority.providerRoot, key: itemKey, item, transcriptPath, provider: authority.provider };
  }

  // A test-only seam: prove the childToLead map is populated after a Codex build.
  function _childToLeadForTests() {
    return childToLead;
  }

  // A test-only seam: prove at most one expiry timer is armed per lead.
  function _expiryTimersForTests() {
    return expiryTimers;
  }

  return {
    observeClaudeHook, observeCodexRolloutEvent, request, clear, lifecycleOf, resolveReviewTarget,
    onReviewKeysChanged,
    _childToLeadForTests, _expiryTimersForTests,
  };
}

module.exports = { createNativeSubagentRuntime };
