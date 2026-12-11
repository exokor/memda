// CTM OTLP/HTTP JSON log receiver + agent-hook fan-in.
//
// This is the authoritative state-signal source for Claude Code, Codex, and
// Gemini CLI sessions. The contract with CTM:
//   - init(broadcast, getSessions) once at server start
//   - handleLogs(req, res) on POST /v1/logs  (req.body pre-parsed to JSON)
//   - hookClaude / hookGemini / hookOpencode / hookCursor / hookCodexStop from the /hook/* route handlers
//   - watchSession(id, bin) when a session is spawned so we can fire
//     session.needsSetup if no telemetry arrives within 10s
//   - clear(id) when a session exits
//   - hasAuthoritativeSource(id) → true once hooks or OTEL have fired for this
//     session. Used by server.js to gate the regex-fallback idle detector.
//
// Ported from an earlier telemetry receiver with these changes:
//   - the legacy "clideck_id" / "clideck.session_id" attributes are read as
//     aliases for "ctm_id" / "ctm.session_id" (the canonical env-setter names),
//     for forward compat with anything still emitting the legacy attrs.
//   - broadcast payload uses CTM's existing WS envelope
//     { type: 'session.status', id, working, source, timestamp }.
//   - authoritative-source tracking added so the regex detector in server.js
//     can be suppressed once a real signal has landed.
//
// Credits: hook-first for Claude/Gemini + OTEL-driven state machine for Codex
// comes from that earlier design. Timing nuance
// (300ms idle settle, pending-tool tracking, menu polling) preserved verbatim.

const authoritative = new Map(); // sessionId -> 'hook' | 'telemetry'
const activity = new Map();       // sessionId -> has received events
const lastEvent = new Map();      // sessionId -> last OTEL event name (+ kind)
const pendingSetup = new Map();   // sessionId -> { timer, bin }
const codexMenuPoll = new Map();
const codexPendingStop = new Map();
const codexOutputDone = new Map();
const codexPendingIdle = new Map();
const codexToolPhasePending = new Set();
const codexPendingTools = new Map(); // sessionId -> Set(callId)
const { EVIDENCE, BG_END_STATUSES } = require('./session-status-ledger');
const { parseTaskNotification } = require('./claude-task-notification');
const { decodeUsageTelemetry, createUsageTelemetryCollector, resolveAccountingOwner } = require('./usage-telemetry');
const { detectAgentType } = require('./agent-capabilities');
// A delegated worker's memory scope
// is the worker, so the native first-turn capture refuses one outright rather than promoting it.
const { isWorkerSession } = require('./session-class');
const {
  HOOK_POST_MODEL_SWITCH,
  stampModelSwitchReceipt,
  captureNativeHookPayload,
  capturedHasIssueInScope,
  capturedRootIdentifiers,
} = require('./model-switch-event');

// Receipt evidence: what OTLP actually delivered, in memory, reset on restart.
// service name -> { lastAt (ms), hours: Map(hourIndex -> count) }.
const receipts = new Map();
let countersWritten = 0;
const HOUR_MS = 3600 * 1000;
function noteReceipt(serviceName, at = Date.now()) {
  let r = receipts.get(serviceName);
  if (!r) { r = { lastAt: 0, hours: new Map() }; receipts.set(serviceName, r); }
  r.lastAt = Math.max(r.lastAt, at);
  const h = Math.floor(at / HOUR_MS);
  r.hours.set(h, (r.hours.get(h) || 0) + 1);
  for (const k of r.hours.keys()) if (k < h - 24) r.hours.delete(k);
}
/** { services: { <service.name>: { last_record_at: iso, records_24h } }, usage_counters_written } */
function getReceiptStats(now = Date.now()) {
  const services = {};
  const h = Math.floor(now / HOUR_MS);
  for (const [name, r] of receipts) {
    let n = 0;
    for (const [k, c] of r.hours) if (k > h - 24) n += c;
    services[name] = { last_record_at: new Date(r.lastAt).toISOString(), records_24h: n };
  }
  return { services, usage_counters_written: countersWritten };
}
function _resetReceipts() { receipts.clear(); countersWritten = 0; }

let broadcastFn = null;
let sessionsFn = null;
let sessionTokenFn = null;
let onHookActivityFn = null;
let onModelObservationFn = null;
let onHookObservedFn = null;
let onNativeModelHookFn = null;
let usageCollector = null;

// Field from the wrapper body, falling back to the raw hook JSON the wrapper embeds in `payload`
// (an older installed wrapper does not forward the typed fields).
function hookField(payload, name) {
  const direct = payload && payload[name];
  if (direct != null && direct !== '') return String(direct);
  const raw = payload && payload.payload;
  if (!raw) return '';
  try {
    const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
    const v = parsed && parsed[name];
    return v == null ? '' : String(v);
  } catch (err) { /* expected: embedded hook payload is best-effort JSON; absent typed field means no typed routing */
    return '';
  }
}

// Typed field of any type (arrays, objects), else the embedded raw hook JSON's field, else undefined.
function hookJson(payload, name) {
  const direct = payload && payload[name];
  if (direct != null && direct !== '') return direct;
  const raw = payload && payload.payload;
  if (!raw) return undefined;
  try {
    const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
    const v = parsed && parsed[name];
    return v == null ? undefined : v;
  } catch (err) { /* expected: embedded hook payload is best-effort JSON */
    return undefined;
  }
}

function init(broadcast, getSessions, onSessionToken, onHookActivity, onModelObservation, accountingHandler, onHookObserved, onNativeModelHook) {
  broadcastFn = broadcast;
  sessionsFn = getSessions;
  sessionTokenFn = typeof onSessionToken === 'function' ? onSessionToken : null;
  onHookActivityFn = typeof onHookActivity === 'function' ? onHookActivity : null;
  onModelObservationFn = typeof onModelObservation === 'function' ? onModelObservation : null;
  onHookObservedFn = typeof onHookObserved === 'function' ? onHookObserved : null;
  onNativeModelHookFn = typeof onNativeModelHook === 'function' ? onNativeModelHook : null;
  // The default collector resolves the DB-owner mutation lazily only when an
  // accounting event arrives, so server.js does not need another startup seam.
  usageCollector = createUsageTelemetryCollector({
    recordObservations: typeof accountingHandler === 'function' ? accountingHandler : undefined,
  });
}

/*
 * The physical lifetime a native model hook was observed against — the session object,
 * its PTY adapter, the model process generation and the spawn command. Captured BEFORE the
 * session-token link wait and rechecked synchronously before dispatch, so a replacement process
 * landing during that wait can never receive the delayed call.
 *
 * The resume token is deliberately NOT part of the proof: the link's whole job is to learn the
 * exact payload.session_id, so asserting it unchanged would reject the expected mapping
 * completion. Nothing here re-derives an owner after the wait — the runtime still enforces the
 * exact owner against the payload's frozen provider id.
 */
function captureModelLifetime(session, agentType, id) {
  if (!session || typeof session !== 'object') return null;
  return {
    id: String(id == null ? session.id || '' : id),
    session,
    adapter: session.ptyProcess || null,
    generation: sessionProcessGeneration(session),
    cmd: String(session.cmd || ''),
    agentType,
  };
}

function modelLifetimeIsCurrent(lifetime) {
  if (!lifetime) return false;
  const session = lifetime.session;
  if (!session || typeof session !== 'object') return false;
  /*
   * The SESSION MAP must still resolve this id to the very same object. A
   * replacement that swaps the map entry while leaving the old object (and its PTY adapter, and
   * its generation) untouched is exactly the case a properties-only check misses — a legacy
   * session with no generation, no adapter swap and the same provider id would otherwise receive
   * the delayed native callback, the token capture and the model attribution.
   */
  if ((sessionsFn?.()?.get(lifetime.id) || null) !== session) return false;
  if ((session.ptyProcess || null) !== lifetime.adapter) return false;
  if (sessionProcessGeneration(session) !== lifetime.generation) return false;
  if (String(session.cmd || '') !== lifetime.cmd) return false;
  return true;
}

function forwardNativeModelHook(id, agentType, route, payload, session) {
  if (!onNativeModelHookFn) return null;
  // A model/PostModelSwitch body is stamped with its SERVER-OWNED receipt HERE — before the
  // session-token link wait — so the delayed dispatch carries the time the server received the
  // hook, never a client-supplied field. The receipt rides the payload identity.
  if (String(payload?.hook_event_name || '').trim() === HOOK_POST_MODEL_SWITCH) stampModelSwitchReceipt(payload);
  const lifetime = captureModelLifetime(session, agentType, id);
  const dispatch = () => {
    if (lifetime && !modelLifetimeIsCurrent(lifetime)) {
      console.warn(`[telemetry] native model hook dispatch fenced: session lifetime changed (${String(id).slice(0, 8)})`);
      return undefined;
    }
    return onNativeModelHookFn(id, agentType, route, payload);
  };
  let result;
  try {
    result = session?._sessionTokenLinkPromise
      ? Promise.resolve(session._sessionTokenLinkPromise).then(dispatch)
      : dispatch();
  } catch (error) {
    console.error(`[telemetry] native model hook callback error: ${error?.message || error}`);
    return null;
  }
  if (result && typeof result.then === 'function') result.catch((error) => console.error(`[telemetry] native model hook callback error: ${error?.message || error}`));
  return result;
}

// ── Helpers ──────────────────────────────────────────────────────────────

function parseAttrs(attrs) {
  const out = {};
  if (!attrs) return out;
  for (const a of attrs) {
    const v = a.value || {};
    out[a.key] = v.stringValue ?? v.intValue ?? v.doubleValue ?? v.boolValue ?? '';
  }
  return out;
}

function markAuthoritative(id, source) {
  if (!id) return;
  authoritative.set(id, source);
}

// A duration in the owner's own units -- "<h> h <m> m" from an hour up, "<m> m" below it.
// Floored to whole minutes and never negative, so the line reads the same at 30 m as at 29.9 m.
function bgNudgeDuration(ms) {
  const minutes = Math.max(0, Math.floor((Number(ms) || 0) / 60000));
  return minutes >= 60 ? `${Math.floor(minutes / 60)} h ${minutes % 60} m` : `${minutes} m`;
}

/*
 * One line of evidence per quiet declared task, delivered as a Stop notice. Pure: it reads the
 * entry a ledger reader produced and names the owner's own remedy (TaskStop) -- CTM itself never signals.
 * The entry's label is already capped at BG_LABEL_MAX; its newlines are folded so the notice stays one line.
 */
function renderBackgroundNudge(d, now = Date.now()) {
  const label = String(d.label || '').replace(/\s*[\r\n]+\s*/g, ' ').trim();
  const deadlineMs = Number(d.deadlineMs) > 0 ? Number(d.deadlineMs) : 0;
  const firstSeenAt = Number(d.firstSeenAt) || 0;
  const written = Number(d.outMtimeMs) > 0 ? `${bgNudgeDuration(now - Number(d.outMtimeMs))} ago` : 'never';
  const deadlinePart = deadlineMs && firstSeenAt + deadlineMs > now
    ? `Its own deadline ends it in ${bgNudgeDuration(firstSeenAt + deadlineMs - now)}.`
    : 'It has no declared deadline.';
  return `Background task ${d.id} has been quiet for ${bgNudgeDuration(d.quietForMs)} (started ${bgNudgeDuration(now - firstSeenAt)} ago; output ${Number(d.outSize) || 0} bytes, last written ${written}; no CPU activity seen since): ${label}. ${deadlinePart} If it is no longer needed, run TaskStop ${d.id}. If it must keep running, say why in one line.`;
}

// `ledger` = { kind, meta } is the typed status-ledger evidence for this broadcast.
// It rides the in-process message as a NON-enumerable property so the WS wire shape is unchanged.
function broadcastStatus(id, working, source, ledger) {
  if (!broadcastFn) return;
  const msg = { type: 'session.status', id, working: !!working, source, timestamp: Date.now() };
  if (ledger) Object.defineProperty(msg, 'ledger', { value: ledger, enumerable: false });
  broadcastFn(msg);
}

// Typed evidence that is not a turn edge (background set). The server records it on the ledger and runs no turn
// adapter; the message is not forwarded to browsers.
function broadcastEvidence(id, source, ledger) {
  if (!broadcastFn) return;
  const msg = { type: 'session.status-evidence', id, source, timestamp: Date.now() };
  Object.defineProperty(msg, 'ledger', { value: ledger, enumerable: false });
  broadcastFn(msg);
}

const ledgerStart = (source, meta) => ({ kind: EVIDENCE.AGENT_TURN_START, source, meta: meta || {} });
const ledgerEnd = (source, meta) => ({ kind: EVIDENCE.AGENT_TURN_END, source, meta: meta || {} });

function reportSessionTokenConflict(ctmSessionId, agentSessionId, existingToken, serviceName, attrs, eventName, sess) {
  try {
    sessionTokenFn?.({
      ctmSessionId,
      agentSessionId,
      existingAgentSessionId: existingToken,
      serviceName,
      attrs: attrs || {},
      eventName,
      session: sess,
      conflict: true,
    });
  } catch (e) {
    console.error('[telemetry] session token conflict callback error:', e.message);
  }
}

function captureSessionToken(ctmSessionId, agentSessionId, serviceName, attrs, eventName, sess) {
  if (!ctmSessionId || !agentSessionId || !sess) return false;
  const expectedAgent = ({ claude_code: 'claude', 'claude-code': 'claude', codex_cli_rs: 'codex', gemini_cli: 'gemini', opencode: 'opencode', cursor_agent: 'cursor', cursor: 'cursor' })[serviceName];
  if (expectedAgent && sess.cmd && detectAgentType(sess.cmd) !== expectedAgent) return false;
  const existingToken = sess.sessionToken || '';
  if (existingToken === agentSessionId) return false;

  // First token normally wins. A later different token is an identity
  // invariant violation unless the provider marks it as an interactive
  // dominance event (Gemini can do this during init). Report the conflict to
  // CTM diagnostics instead of silently retargeting the tab.
  const canReplaceExisting = serviceName === 'gemini_cli' && attrs?.interactive === true;
  if (existingToken && !canReplaceExisting) {
    reportSessionTokenConflict(ctmSessionId, agentSessionId, existingToken, serviceName, attrs, eventName, sess);
    return false;
  }

  sess.sessionToken = agentSessionId;
  const agent = serviceName || sess.label || ctmSessionId.slice(0, 8);
  console.log(`[telemetry] captured token ${String(agentSessionId).slice(0, 12)}… for ${agent} (${ctmSessionId.slice(0, 8)})`);
  broadcastFn?.({ type: 'session.sessionToken', id: ctmSessionId, token: agentSessionId });
  try {
    const pending = sessionTokenFn?.({
      ctmSessionId,
      agentSessionId,
      serviceName,
      attrs: attrs || {},
      eventName,
      session: sess,
    });
    if (pending && typeof pending.then === 'function') {
      sess._sessionTokenLinkPromise = pending;
      pending.catch((error) => console.error(`[telemetry] session token callback error: ${error?.message || error}`));
    }
  } catch (e) {
    console.error('[telemetry] session token callback error:', e.message);
  }
  return true;
}

// The ONE generation parser every caller in this file shares. The contract is deliberately narrow and
// lossless: a nonnegative safe integer NUMBER, or a strict DECIMAL string (`0` or `[1-9][0-9]*`). No
// coercion, no trim, no exponent — `'1e0'`, `' 1'`, `'+1'`, `'1.5'`, `true`, `{}` and
// `Number.MAX_SAFE_INTEGER + 1` are all `null` ("unknown"), never a generation the session never had.
function safeModelGeneration(value) {
  if (Number.isSafeInteger(value) && value >= 0) return value;
  if (typeof value !== 'string' || !/^(0|[1-9][0-9]*)$/.test(value)) return null;
  const generation = Number(value);
  return Number.isSafeInteger(generation) ? generation : null;
}
function sessionProcessGeneration(sess) { return safeModelGeneration(sess?._modelProcessGeneration ?? sess?._ptySpawnedAt ?? sess?.createdAt); }

// ── Native first-turn identity capture ─────────────────────────────
//
// The provider bridges (Codex `agent-memory-hook`, Gemini `BeforeAgent`, Cursor `beforeSubmitPrompt`)
// POST /api/agent-memory/context with `origin: 'native-hook'` BEFORE any telemetry has arrived for the
// session, so the broker — which resolves identity from `sessionToken`/`_claudeSessionId` — would
// refuse the very first turn. This is the ONE write that closes that gap, and it is deliberately the
// narrowest one available:
//
//   * it is reachable ONLY from an authenticated native-hook request (the API calls it after its own
//     runtime-bearer check and only for `origin === 'native-hook'`), so it can never be driven by an
//     arbitrary model turn;
//   * the CTM session must be the CURRENT map entry — the caller's id is a claim, and the map is what
//     makes it a session;
//   * the client must be the agent the session actually runs (`detectAgentType(sess.cmd)`), one of the
//     four native providers, so a hook cannot relabel a session it does not speak for;
//   * the provider id must be strict (nonempty, ≤256 chars, control-free) and the supplied generation
//     must equal the session's OWN generation, so a stale/resumed process cannot capture;
//   * a child/subagent/delegated-worker caller is refused, never resolved to its lead;
//   * an existing token is never REPLACED: a conflicting `sessionToken`/`_claudeSessionId` is a refusal;
//   * it borrows exactly one existing path — `captureSessionToken` — and arms nothing: no
//     `armCodexStop`, no status start/end, no `markAuthoritative`. A first-turn capture is evidence
//     about identity, not a statement about the turn.
const MEMORY_HOOK_CLIENTS = Object.freeze(['codex', 'gemini', 'cursor', 'opencode']);
const MEMORY_HOOK_SERVICE = Object.freeze({ codex: 'codex_cli_rs', gemini: 'gemini_cli', cursor: 'cursor_agent', opencode: 'opencode' });
const MEMORY_HOOK_MAX_PROVIDER_CHARS = 256;

function strictMemoryIdentityField(value, max) {
  if (typeof value !== 'string' || !value || value.length > max) return null;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(value)) return null;
  return value;
}

// Both spellings the receiver ever writes (see captureSessionToken): `sessionToken` is canonical,
// `_claudeSessionId` is the older alias. They are the same identity, so EITHER naming a different
// provider is a contradiction this one write may not resolve.
function memoryIdentitySpellings(sess) {
  return {
    token: typeof sess.sessionToken === 'string' ? sess.sessionToken : '',
    claude: typeof sess._claudeSessionId === 'string' ? sess._claudeSessionId : '',
  };
}

function captureMemoryHookIdentity(input = {}) {
  const ctmSessionId = strictMemoryIdentityField(input.ctm_id, 128);
  const client = typeof input.client === 'string' ? input.client : '';
  if (!ctmSessionId) return { matched: false, reason: 'ctm_session_unknown' };
  if (!MEMORY_HOOK_CLIENTS.includes(client)) return { matched: false, reason: 'client_unknown' };
  // Root turns only. The bridge already refuses these before it posts; this is the server's own copy of
  // that rule, so a hand-crafted body cannot promote a child turn into its parent's scope.
  if (input.agent_id || input.parent_session_id || input.child_session_id) return { matched: false, reason: 'child_turn' };
  const providerSessionId = strictMemoryIdentityField(input.session_id, MEMORY_HOOK_MAX_PROVIDER_CHARS);
  if (!providerSessionId) return { matched: false, reason: 'provider_unknown' };
  const generation = safeModelGeneration(input.process_generation);
  if (generation === null) return { matched: false, reason: 'generation_unknown' };
  // The session source is the module's injected accessor (`sessionsFn`), read through the same
  // optional-chain form the rest of this file uses — never a raw server-state Map handle.
  const readSession = () => {
    const byId = sessionsFn ? sessionsFn() : null;
    return byId && typeof byId.get === 'function' ? (byId.get(ctmSessionId) || null) : null;
  };
  let sess = null;
  try {
    sess = readSession();
  } catch {
    // REPORT: reason code only — the session map is internal state, and the failure text may carry
    // private paths, so it is never part of the log line.
    console.error('[telemetry] memory identity session map read failed (reason=session_map_read_failed)');
    return { matched: false, reason: 'session_map_unavailable' };
  }
  if (!sess) return { matched: false, reason: 'unknown_session' };
  if (isWorkerSession(sess)) return { matched: false, reason: 'delegated_worker' };
  if (detectAgentType(sess.cmd) !== client) return { matched: false, reason: 'client_mismatch' };
  if (sessionProcessGeneration(sess) !== generation) return { matched: false, reason: 'generation_mismatch' };
  const before = memoryIdentitySpellings(sess);
  // EITHER spelling already naming a DIFFERENT provider is refused BEFORE the write: borrowing the
  // shared capture path can only ever add the SAME id, and a session whose identity already
  // contradicts itself must not be mutated into one that merely looks consistent.
  if (before.token && before.token !== providerSessionId) return { matched: false, reason: 'provider_conflict' };
  if (before.claude && before.claude !== providerSessionId) return { matched: false, reason: 'provider_conflict' };
  if (before.token !== providerSessionId && before.claude !== providerSessionId) {
    // First token (or the provider id arrives under the other spelling): the shared capture path owns
    // the write, the conflict report and the session-token broadcast. It never replaces a token.
    captureSessionToken(ctmSessionId, providerSessionId, MEMORY_HOOK_SERVICE[client], { origin: 'native-hook' }, `memory.${client}`, sess);
  }
  // Re-read through the map and re-check the WHOLE identity: the capture path runs a callback that may
  // replace or end the session, so `matched` is only ever reported for the entry that is current NOW.
  let current = null;
  try {
    current = readSession();
  } catch {
    console.error('[telemetry] memory identity session map re-read failed (reason=session_map_read_failed)');
    return { matched: false, reason: 'session_map_unavailable' };
  }
  if (!current) return { matched: false, reason: 'unknown_session' };
  if (isWorkerSession(current) || detectAgentType(current.cmd) !== client || sessionProcessGeneration(current) !== generation) {
    return { matched: false, reason: 'identity_changed' };
  }
  const now = memoryIdentitySpellings(current);
  // The SAME rule as before the write, applied to the entry that is current now: EITHER spelling
  // naming a different provider is a contradiction this call may not report as a match. The capture
  // callback may have replaced or aliased the identity (a restart under the same CTM id), and a
  // half-agreeing entry is exactly what must never be blessed by handing it the parent's context.
  if (now.token && now.token !== providerSessionId) return { matched: false, reason: 'provider_conflict' };
  if (now.claude && now.claude !== providerSessionId) return { matched: false, reason: 'provider_conflict' };
  // `matched` means "this provider id is now the session's identity" — verified, not assumed.
  if (now.token !== providerSessionId && now.claude !== providerSessionId) return { matched: false, reason: 'provider_conflict' };
  return { matched: true };
}

// ── Codex state-machine helpers (verbatim port) ──────────────────────────

function getPendingToolSet(id) {
  let set = codexPendingTools.get(id);
  if (!set) { set = new Set(); codexPendingTools.set(id, set); }
  return set;
}
function clearPendingTools(id) { codexPendingTools.delete(id); }
function addPendingTool(id, callId) { if (callId) getPendingToolSet(id).add(callId); }
function resolvePendingTool(id, callId) {
  if (!callId) return;
  const set = codexPendingTools.get(id);
  if (!set) return;
  set.delete(callId);
  if (!set.size) codexPendingTools.delete(id);
}
function hasPendingTools(id) { return !!codexPendingTools.get(id)?.size; }
function hasPendingToolState(id) { return codexToolPhasePending.has(id) || hasPendingTools(id); }

function startCodexMenuPoll(id) {
  cancelCodexMenuPoll(id);
  const started = Date.now();
  const poll = setInterval(() => {
    if (Date.now() - started > 3000) { cancelCodexMenuPoll(id); return; }
    broadcastFn?.({ type: 'terminal.capture', id });
  }, 500);
  codexMenuPoll.set(id, poll);
}
function cancelCodexMenuPoll(id) {
  const timer = codexMenuPoll.get(id);
  if (timer) { clearInterval(timer); codexMenuPoll.delete(id); }
}

function scheduleCodexIdle(id, source) {
  cancelCodexPendingIdle(id);
  const timer = setTimeout(() => {
    codexPendingIdle.delete(id);
    broadcastStatus(id, false, source, ledgerEnd(source));
  }, 300);
  codexPendingIdle.set(id, timer);
}
function cancelCodexPendingIdle(id) {
  const timer = codexPendingIdle.get(id);
  if (timer) { clearTimeout(timer); codexPendingIdle.delete(id); }
}

// Codex notify-hook handler — arms a pending-stop that the next response.completed will commit.
function armCodexStop(id) {
  codexPendingStop.set(id, Date.now());
  codexOutputDone.delete(id);
  markAuthoritative(id, 'hook');
}

// ── OTLP logs ingest ─────────────────────────────────────────────────────

/**
 * Resolve a session id for a log-record. Prefers ctm.session_id (set by our
 * OTEL_RESOURCE_ATTRIBUTES wiring); falls back to the legacy clideck.session_id;
 * lastly, for agents that drop resource attributes (Gemini) tries to match any
 * pending-setup session whose spawn command matches service.name.
 */
function resolveSessionId(resAttrs, serviceName) {
  const ctmId = resAttrs['ctm.session_id'] || resAttrs['clideck.session_id'];
  if (ctmId) return ctmId;
  for (const [id, pending] of pendingSetup) {
    const sess = sessionsFn?.()?.get(id);
    if (!sess) continue;
    if (!activity.has(id) && pending.bin && serviceName.includes(pending.bin)) return id;
  }
  return null;
}

function resolveSessionIdFromAgentToken(agentSessionId) {
  const token = String(agentSessionId || '').trim();
  if (!token) return null;
  const all = sessionsFn?.() || new Map();
  for (const [id, sess] of all) {
    if (!sess) continue;
    if (sess.sessionToken === token) return id;
    if (sess._claudeSessionId === token) return id;
    if (sess._providerResumeId === token) return id;
  }
  return null;
}

function resolveSessionIdForRecord(baseId, serviceName, attrs) {
  if (serviceName === 'codex_cli_rs') {
    const ownerId = resolveSessionIdFromAgentToken(attrs?.['conversation.id']);
    if (ownerId) return ownerId;
  }
  return baseId || null;
}

function handleLogs(req, res) {
  const body = req.body;
  if (!body || !body.resourceLogs) { res.writeHead(200).end('{}'); return; }

  const accounting = [];
  for (const rl of body.resourceLogs) {
    const resAttrs = parseAttrs(rl.resource?.attributes);
    const serviceName = resAttrs['service.name'] || 'unknown';
    const baseResolvedId = resolveSessionId(resAttrs, serviceName);

    for (const sl of rl.scopeLogs || []) {
      for (const lr of sl.logRecords || []) {
        const attrs = parseAttrs(lr.attributes);
        noteReceipt(serviceName);
        const resolvedId = resolveSessionIdForRecord(baseResolvedId, serviceName, attrs);
        if (!resolvedId) continue;

        const accountingOwner = resolveAccountingOwner({ resourceAttrs: resAttrs, attrs, sessions: sessionsFn?.() });
        if (usageCollector && accountingOwner) {
          accounting.push(...decodeUsageTelemetry({
            serviceName, resourceAttrs: resAttrs, attrs, logRecord: lr,
            ctmSessionId: accountingOwner,
            diagnostic: (detail) => console.warn(`[telemetry] ${detail.code}`),
          }));
        }

        const firstEvent = !activity.has(resolvedId);
        cancelPendingSetup(resolvedId);
        activity.set(resolvedId, true);
        // Claude's OTEL is mainly for session-id capture; real state comes from hooks.
        // Codex's OTEL drives state. Mark 'telemetry' as the source for Codex only.
        if (serviceName === 'codex_cli_rs') markAuthoritative(resolvedId, 'telemetry');

        const sess = sessionsFn?.()?.get(resolvedId);
        const agent = serviceName || sess?.label || resolvedId.slice(0, 8);
        if (firstEvent) console.log(`[telemetry] first event from ${agent} (${resolvedId.slice(0, 8)})`);

        const eventName = attrs['event.name'];
        if (eventName) lastEvent.set(resolvedId, eventName + (attrs['event.kind'] ? ':' + attrs['event.kind'] : ''));

        // Codex: cancel pending-idle on any activity other than a response.completed
        if (serviceName === 'codex_cli_rs' && eventName) {
          const isTrustedCompletion = eventName === 'codex.sse_event' && attrs['event.kind'] === 'response.completed';
          if (!isTrustedCompletion) cancelCodexPendingIdle(resolvedId);
        }

        // Codex: user_prompt → working
        if (eventName === 'codex.user_prompt') {
          codexPendingStop.delete(resolvedId);
          codexOutputDone.delete(resolvedId);
          codexToolPhasePending.delete(resolvedId);
          clearPendingTools(resolvedId);
          broadcastStatus(resolvedId, true, 'telemetry', ledgerStart('otlp-user-prompt'));
        }

        // Our own agent (if anyone ever builds one)
        if (serviceName === 'ctm-agent' && eventName === 'ctm.turn_start') broadcastStatus(resolvedId, true, 'telemetry', ledgerStart('ctm-agent-turn-start'));
        if (serviceName === 'ctm-agent' && eventName === 'ctm.agent_idle') broadcastStatus(resolvedId, false, 'telemetry', ledgerEnd('ctm-agent-idle'));

        // Codex: function-call phase announced — block idle until phase resolves
        if (eventName === 'codex.websocket_event' && attrs['event.kind'] === 'response.function_call_arguments.done') {
          codexToolPhasePending.add(resolvedId);
        }
        if (eventName === 'codex.websocket_event' && attrs['event.kind'] === 'response.output_item.done') {
          codexOutputDone.set(resolvedId, Date.now());
        }

        // Codex: response.completed — commit idle iff pending-stop armed + no tool phase live
        if (eventName === 'codex.sse_event' && attrs['event.kind'] === 'response.completed') {
          const pendingStopAt = codexPendingStop.get(resolvedId);
          if (hasPendingToolState(resolvedId)) {
            // tool phase still active — don't commit idle yet
          } else if (pendingStopAt && Date.now() - pendingStopAt <= 5000) {
            codexPendingStop.delete(resolvedId);
            codexOutputDone.delete(resolvedId);
            scheduleCodexIdle(resolvedId, 'telemetry-stop');
          } else {
            const outputDoneAt = codexOutputDone.get(resolvedId);
            if (outputDoneAt && Date.now() - outputDoneAt <= 5000) {
              codexOutputDone.delete(resolvedId);
              scheduleCodexIdle(resolvedId, 'telemetry-fallback');
            }
          }
          startCodexMenuPoll(resolvedId);
        }

        // Codex: tool_decision → user approved (or denied) a tool call
        if (eventName === 'codex.tool_decision') {
          codexPendingStop.delete(resolvedId);
          codexOutputDone.delete(resolvedId);
          if ((attrs.decision || '').toLowerCase() !== 'denied') {
            addPendingTool(resolvedId, attrs.call_id || attrs['call.id']);
          } else {
            codexToolPhasePending.delete(resolvedId);
          }
          cancelCodexMenuPoll(resolvedId);
          broadcastStatus(resolvedId, true, 'telemetry', { kind: EVIDENCE.AGENT_TOOL_ACTIVITY, source: 'otlp-tool-decision', meta: {} });
        }
        if (eventName === 'codex.tool_result') {
          codexToolPhasePending.delete(resolvedId);
          resolvePendingTool(resolvedId, attrs.call_id || attrs['call.id']);
        }
        if (eventName === 'codex.user_prompt' || (eventName === 'codex.sse_event' && attrs['event.kind'] !== 'response.completed')) {
          codexOutputDone.delete(resolvedId);
          cancelCodexMenuPoll(resolvedId);
        }

        // Capture agent's own session token for resume. Codex keys on conversation.id;
        // Claude/Gemini send session.id. Gemini also has an "interactive" flag that
        // distinguishes the real session from early non-interactive init events.
        const agentSessionId = serviceName === 'codex_cli_rs'
          ? attrs['conversation.id']
          : (attrs['session.id'] || attrs['conversation.id']);
        // A provider child/agent ID is accounting lineage, never authority to
        // replace this tab's root resume token.
        const isChildUsage = !!(attrs.agent_id || attrs['agent.id'] || attrs.parent_agent_id || attrs['parent_agent_id']);
        if (agentSessionId && sess && !isChildUsage) {
          captureSessionToken(resolvedId, agentSessionId, serviceName, attrs, eventName, sess);
        }
      }
    }
  }

  // Preserve the historical synchronous response for status-only telemetry and
  // for callers that did not configure persistence. Accounting requests are
  // acknowledged only after the owner has committed their observation batch.
  if (!usageCollector || !accounting.length) {
    res.writeHead(200, { 'Content-Type': 'application/json' }).end('{}');
    return undefined;
  }
  return usageCollector.record(accounting).then(() => {
    countersWritten += accounting.length;
    res.writeHead(200, { 'Content-Type': 'application/json' }).end('{}');
  }).catch(() => {
    res.writeHead(503, { 'Content-Type': 'application/json' }).end('{"error":"usage accounting unavailable"}');
  });
}

// ── Hook handlers (routed from server.js) ────────────────────────────────

function resolveIdFromHook(payload) {
  const all = sessionsFn?.() || new Map();
  const direct = payload?.ctm_id || payload?.clideck_id;
  if (direct && all.has(direct)) return direct;
  const tok = payload?.session_id;
  if (tok) {
    for (const [id, s] of all) if (s?.sessionToken === tok) return id;
  }
  return null;
}

function claudeHookEventName(payload) {
  const direct = String(payload?.hook_event_name || payload?.hookEventName || '').trim();
  if (direct) return direct;
  const raw = payload?.payload;
  if (!raw) return '';
  try {
    const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
    return String(parsed?.hook_event_name || parsed?.hookEventName || '').trim();
  } catch {
    return '';
  }
}

function hookClaude(route, payload) {
  const id = resolveIdFromHook(payload);
  if (!id) return { matched: false };
  markAuthoritative(id, 'hook');

  // Hoist transcript_path from any hook payload onto the live session,
  // but never overwrite one already linked (e.g. by the file watcher).
  const sessForTranscript = sessionsFn?.()?.get(id);
  /*
   * Capture the bounded switch fields and the root identifiers ONCE, before any
   * wait. hookField/hookJson are wrong here — they collapse an explicit null (which is evidence)
   * and would stringify an object — so this capture has its own rule: an OWN direct property
   * wins even when explicitly null, and only an ABSENT one falls back to the embedded raw hook
   * JSON an older installed wrapper sends. The capture is frozen, so caller mutation during the
   * session-token link wait cannot retarget the provider id the runtime will validate.
   */
  const captured = captureNativeHookPayload(payload);
  const { agentId: capturedAgentId, parentSessionId: capturedParentId, childSessionId: capturedChildId } = capturedRootIdentifiers(captured);
  /*
   * A malformed identifier is REJECTED, never coerced. `String(session_id)`
   * used to turn `{}` into the literal "[object Object]" and then capture it as this tab's resume
   * token; the capture now records the malformed field under the `identifier` scope and the hook
   * is refused before any token capture or forward. The provider session id is used verbatim
   * (bounded, already type-checked), not re-stringified.
   */
  const identifierMalformed = capturedHasIssueInScope(captured, 'identifier');
  const switchMalformed = capturedHasIssueInScope(captured, 'switch');
  const rootSessionId = typeof captured.session_id === 'string' ? captured.session_id : '';
  const generationMatches = (sess) => {
    if (captured.process_generation == null) return true;
    const supplied = safeModelGeneration(captured.process_generation);
    return supplied !== null && supplied === sessionProcessGeneration(sess);
  };
  const rootHook = !identifierMalformed && !!sessForTranscript && !!rootSessionId && !capturedAgentId && !capturedParentId && !capturedChildId && (!sessForTranscript.cmd || detectAgentType(sessForTranscript.cmd) === 'claude') && generationMatches(sessForTranscript);
  const tokenAccepted = rootHook && (captureSessionToken(id, rootSessionId, 'claude_code', payload || {}, `claude.${route}`, sessForTranscript) || sessForTranscript.sessionToken === rootSessionId);
  const nativeModelHook = (route === 'model' || route === 'start') && onNativeModelHookFn;
  // A malformed switch field invalidates only the SWITCH evidence: the hook is still a legitimate
  // lifecycle event for its session, so the token/transcript linkage above is unaffected.
  if (nativeModelHook && tokenAccepted && !switchMalformed) {
    forwardNativeModelHook(id, 'claude', route, captured, sessForTranscript);
  }
  if (tokenAccepted && captured.transcript_path) {
    if (onNativeModelHookFn) sessForTranscript._claudeHookTranscriptPath ||= String(captured.transcript_path).slice(0, 4096);
    else if (!sessForTranscript.jsonlPath) sessForTranscript.jsonlPath = captured.transcript_path;
  }

  if (route === 'model' && !nativeModelHook) {
    const now = Date.now();
    if (payload?.to_model) {
      onModelObservationFn?.(id, { kind: 'resolved', value: payload.to_model, source: 'hook:PostModelSwitch', observedAtMs: now });
    }
    if (payload?.requested_model) {
      onModelObservationFn?.(id, { kind: 'selected', value: payload.requested_model, source: 'hook:PostModelSwitch', observedAtMs: now });
    }
    return { matched: true };
  }

  if (route === 'start') {
    // SessionStart fires on new launches and resumed sessions before user work exists.
    // It links the provider runtime to CTM, but only UserPromptSubmit is a turn start.
    if (claudeHookEventName(payload).toLowerCase() !== 'sessionstart') {
      const promptId = hookField(payload, 'prompt_id');
      // A task-notification prompt ends one background task. Older bridges forward only the raw payload.
      const note = parseTaskNotification(hookField(payload, 'prompt_head') || hookField(payload, 'prompt'));
      if (sessForTranscript) {
        sessForTranscript._hookPromptId = promptId;
        // Every prompt id opened since the last close (a queued prompt overwrites the latest id).
        if (!sessForTranscript._hookPromptIds) sessForTranscript._hookPromptIds = new Set();
        if (promptId) sessForTranscript._hookPromptIds.add(promptId);
      }
      broadcastStatus(id, true, 'hook', ledgerStart('hook-start', { promptId }));
      // The remove is applied AFTER the turn start, so the session never reads idle for a tick between them.
      if (note && BG_END_STATUSES.has(note.status)) {
        broadcastEvidence(id, 'hook', { kind: EVIDENCE.AGENT_BACKGROUND_TASK, source: 'hook-task-notification', meta: { op: 'remove', id: note.id } });
      }
    } else {
      // A startup or resume is a new process, so its background tasks are gone; clear/compact keep the set.
      const startSource = hookField(payload, 'source');
      if (startSource === 'startup' || startSource === 'resume') {
        broadcastEvidence(id, 'hook', { kind: EVIDENCE.AGENT_BACKGROUND_SNAPSHOT, source: 'hook-session-start', meta: { tasks: [] } });
      }
      if (payload?.model && !nativeModelHook) {
        onModelObservationFn?.(id, { kind: 'resolved', value: payload.model, source: 'hook:SessionStart', observedAtMs: Date.now() });
      }
    }
    return { matched: true };
  }
  if (route === 'stop') {
    // A Stop that carries the prompt_id of an EARLIER prompt arrived after a newer UserPromptSubmit
    // so it must not close the new turn. Absent ids close as before.
    // Drop a Stop only when its id is older than EVERY id opened since the last close.
    const promptId = hookField(payload, 'prompt_id');
    const openIds = sessForTranscript && sessForTranscript._hookPromptIds;
    if (promptId && openIds && openIds.size > 0 && !openIds.has(promptId)) return { matched: true, stale: true };
    if (openIds) openIds.clear();
    // The Stop's declared background set (Array) replaces the ledger's; absent is null, not empty.
    const bg = hookJson(payload, 'background_tasks');
    broadcastStatus(id, false, 'hook', ledgerEnd('hook-stop', {
      stopReason: hookField(payload, 'stop_reason'),
      backgroundTasks: Array.isArray(bg) ? bg : null,
    }));
    // After approval menu, Claude can already be idle before Stop hook arrives.
    // Force a terminal.capture so the UI gets a fresh snapshot of post-menu state.
    setTimeout(() => broadcastFn?.({ type: 'terminal.capture', id }), 500);
    /*
     * The owner is asked, never killed. Once the Stop's declared set is on the ledger, list the
     * entries backgroundQuiet already calls quiet and hand one evidence line per task back as a notice --
     * except while the CLI itself says this Stop is already inside a continuation (stop_hook_active), where
     * a nudge would feed the platform's own loop. No timer, no signal, no process inspection: it is a read.
     */
    const nudgedAt = Date.now();
    const ledger = sessForTranscript?._statusLedger;
    if (ledger && hookJson(payload, 'stop_hook_active') !== true) {
      const due = ledger.backgroundNudges(nudgedAt);
      if (due.length) {
        ledger.noteBackgroundNudged(due.map((d) => d.id), nudgedAt);
        return { matched: true, backgroundNudges: due.map((d) => ({ id: d.id, text: renderBackgroundNudge(d, nudgedAt) })) };
      }
    }
    return { matched: true };
  }
  if (route === 'idle' || route === 'waiting') {
    // Notification hook. Route 'waiting' (installer matcher permission_prompt|agent_needs_input) is
    // the CLI blocked on the user; route 'idle' (matcher idle_prompt) is the turn being over. The
    // payload's notification_type is still honoured on 'idle' so entries installed before route
    // 'waiting' existed (one unmatched Notification entry) keep classifying correctly.
    const notificationType = hookField(payload, 'notification_type');
    const blockingType = notificationType === 'permission_prompt' || notificationType === 'agent_needs_input'
      || notificationType === 'elicitation_dialog';
    if (notificationType && !blockingType && notificationType !== 'idle_prompt') {
      return { matched: true }; // On either route, a type that is neither a wait nor an idle is no evidence
    }
    if (blockingType || (route === 'waiting' && notificationType !== 'idle_prompt')) {
      broadcastStatus(id, false, 'hook', {
        kind: EVIDENCE.AGENT_WAITING, source: 'hook-notification',
        meta: { kind: 'approval', blocking: true, notificationType, message: hookField(payload, 'message') },
      });
    } else {
      broadcastStatus(id, false, 'hook', ledgerEnd('hook-idle', { notificationType }));
    }
    return { matched: true };
  }
  if (route === 'menu') {
    const sess = sessionsFn?.()?.get(id);
    onHookActivityFn?.(sess, Date.now());
    const version = sess ? ((sess._menuVersion || 0) + 1) : 1;
    if (sess) sess._menuVersion = version;
    setTimeout(() => broadcastFn?.({ type: 'terminal.capture', id, menuVersion: version }), 500);
    return { matched: true };
  }
  return { matched: true };
}

function hookGemini(route, payload) {
  const id = resolveIdFromHook(payload);
  if (!id) return { matched: false };
  markAuthoritative(id, 'hook');
  const sess = sessionsFn?.()?.get(id);
  // Gemini keeps its HEAD guard behavior. The bounded capture and the strict
  // identifier rejection are Claude PostModelSwitch evidence concerns; this slice adds no new
  // Gemini semantics. The generic captured-lifetime fence in forwardNativeModelHook still applies.
  const providerSessionId = hookField(payload, 'session_id');
  const generationMatches = !sess || payload?.process_generation == null
    || (safeModelGeneration(payload.process_generation) !== null && safeModelGeneration(payload.process_generation) === sessionProcessGeneration(sess));
  const rootHook = !!sess && !!providerSessionId && !payload?.agent_id && !payload?.parent_session_id && !payload?.child_session_id && (!sess.cmd || detectAgentType(sess.cmd) === 'gemini') && generationMatches;
  if (rootHook) {
    captureSessionToken(id, providerSessionId, 'gemini_cli', payload || {}, `gemini.${route}`, sess);
    forwardNativeModelHook(id, 'gemini', route, payload, sess);
  }
  if (route === 'menu') {
    // Gemini menu polling — mirrors startGeminiMenuPoll
    const started = Date.now();
    const poll = setInterval(() => {
      if (Date.now() - started > 3000) { clearInterval(poll); return; }
      broadcastFn?.({ type: 'terminal.capture', id });
    }, 500);
    return { matched: true };
  }
  broadcastStatus(id, route === 'start', 'hook',
    route === 'start' ? ledgerStart('gemini-hook-start') : ledgerEnd(`gemini-hook-${route}`));
  return { matched: true };
}

// OpenCode plugin: routes start | stop | waiting | resumed | menu | session | child. Any event of a
// session marks it hook-observed first (authority is earned by the first hook event), then the route
// maps to evidence. An unknown route is no evidence: it must not read as a stop the way hookGemini's does.
const OPENCODE_CHILD_MAX_MS = 6 * 3600_000; // A lost child idle cannot pin Running forever
function hookOpencode(route, payload) {
  const id = resolveIdFromHook(payload);
  if (!id) return { matched: false };
  markAuthoritative(id, 'hook');
  const sess = sessionsFn?.()?.get(id);
  onHookObservedFn?.(sess);
  const rootIdentityRoute = ['session', 'start', 'stop', 'waiting', 'resumed', 'menu'].includes(route);
  // OpenCode keeps its HEAD guard behavior — no new OpenCode semantics here.
  if (rootIdentityRoute && route !== 'child' && sess && (!sess.cmd || detectAgentType(sess.cmd) === 'opencode') && payload?.session_id && !payload?.parent_session_id && !payload?.child_session_id) {
    const generationMatches = payload.process_generation == null
      || (safeModelGeneration(payload.process_generation) !== null && safeModelGeneration(payload.process_generation) === sessionProcessGeneration(sess));
    if (generationMatches) {
      captureSessionToken(id, String(payload.session_id), 'opencode', payload || {}, 'opencode.session', sess);
      forwardNativeModelHook(id, 'opencode', route, payload, sess);
    }
  }
  if (route === 'start') {
    broadcastStatus(id, true, 'hook', ledgerStart('hook-start'));
  } else if (route === 'stop') {
    broadcastStatus(id, false, 'hook', ledgerEnd('hook-stop'));
  } else if (route === 'waiting') {
    broadcastStatus(id, false, 'hook', {
      kind: EVIDENCE.AGENT_WAITING, source: 'hook-permission',
      meta: { kind: 'approval', blocking: true, message: '' },
    });
  } else if (route === 'resumed') {
    // The permission was answered: the turn goes on, so the wait clears and the turn reads as running.
    broadcastStatus(id, true, 'hook', { kind: EVIDENCE.AGENT_WAIT_CLEARED, source: 'hook-permission-replied', meta: {} });
  } else if (route === 'child') {
    // A child session is a background subagent of the parent's set; busy/retry adds, idle removes. It is not a turn edge.
    const childId = payload?.child_session_id;
    if (childId && (payload.state === 'busy' || payload.state === 'retry')) {
      broadcastEvidence(id, 'hook', { kind: EVIDENCE.AGENT_BACKGROUND_TASK, source: 'plugin-child-session', meta: { op: 'add', id: String(childId), type: 'subagent', label: '', source: 'plugin', expiresInMs: OPENCODE_CHILD_MAX_MS } });
    } else if (childId && payload.state === 'idle') {
      broadcastEvidence(id, 'hook', { kind: EVIDENCE.AGENT_BACKGROUND_TASK, source: 'plugin-child-session', meta: { op: 'remove', id: String(childId), source: 'plugin' } });
    }
  } else if (route === 'menu') {
    onHookActivityFn?.(sess, Date.now()); // tool activity; it never clears a blocking wait by itself
  } else if (route !== 'session') {
    return { matched: true, unknown: true };
  }
  return { matched: true };
}

// Cursor hook bridge: the same routes as OpenCode minus waiting/resumed (Cursor's own
// approval prompt has no hook event). The bridge sends { ctm_id, conversation_id, workspace_roots };
// the live probe showed CTM_SESSION_ID is inherited, so ctm_id resolves the session and the
// conversation id is only the fallback through the captured session token. No match is dropped.
function hookCursor(route, payload) {
  const id = resolveIdFromHook({ ctm_id: payload?.ctm_id, session_id: payload?.conversation_id });
  if (!id) return { matched: false };
  markAuthoritative(id, 'hook');
  const sess = sessionsFn?.()?.get(id);
  onHookObservedFn?.(sess);
  if (route === 'start') {
    broadcastStatus(id, true, 'hook', ledgerStart('hook-start'));
  } else if (route === 'stop') {
    broadcastStatus(id, false, 'hook', ledgerEnd('hook-stop'));
  } else if (route === 'menu') {
    onHookActivityFn?.(sess, Date.now()); // tool activity; it never clears a blocking wait by itself
  } else if (route !== 'session') {
    return { matched: true, unknown: true };
  }
  return { matched: true };
}

function hookCodexStop(payload) {
  const agentSessionId = payload?.session_id || payload?.['thread-id'] || payload?.thread_id;
  const id = resolveSessionIdFromAgentToken(agentSessionId) || resolveIdFromHook(payload);
  if (!id) return { matched: false };
  const sess = sessionsFn?.()?.get(id);
  if (agentSessionId && sess) {
    captureSessionToken(id, agentSessionId, 'codex_cli_rs', payload || {}, 'codex.notify', sess);
  }
  armCodexStop(id);
  return { matched: true };
}

// ── Setup-wizard helpers ─────────────────────────────────────────────────

function watchSession(sessionId, bin) {
  if (pendingSetup.has(sessionId)) return;
  const timer = setTimeout(() => {
    pendingSetup.delete(sessionId);
    if (!activity.has(sessionId) && !authoritative.has(sessionId)) {
      broadcastFn?.({ type: 'session.needsSetup', id: sessionId, bin });
    }
  }, 10000);
  pendingSetup.set(sessionId, { timer, bin });
}

function cancelPendingSetup(sessionId) {
  const pending = pendingSetup.get(sessionId);
  if (pending) { clearTimeout(pending.timer); pendingSetup.delete(sessionId); }
}

// ── Lifecycle ────────────────────────────────────────────────────────────

function clear(id) {
  activity.delete(id);
  authoritative.delete(id);
  lastEvent.delete(id);
  cancelCodexMenuPoll(id);
  cancelCodexPendingIdle(id);
  codexPendingStop.delete(id);
  codexOutputDone.delete(id);
  codexToolPhasePending.delete(id);
  clearPendingTools(id);
  cancelPendingSetup(id);
}

function hasEvents(id) { return activity.has(id); }
function getLastEvent(id) { return lastEvent.get(id) || ''; }
/** True if hooks or OTEL have fired for this session — gates the regex fallback. */
function hasAuthoritativeSource(id) { return authoritative.has(id); }
function getAuthoritativeSource(id) { return authoritative.get(id) || null; }

module.exports = {
  init,
  handleLogs,
  hookClaude,
  hookGemini,
  hookOpencode,
  hookCursor,
  hookCodexStop,
  watchSession,
  armCodexStop,
  captureMemoryHookIdentity,
  clear,
  hasEvents,
  getLastEvent,
  hasAuthoritativeSource,
  getAuthoritativeSource,
  getReceiptStats,
  // exposed for tests
  renderBackgroundNudge,
  _test: {
    parseAttrs, resolveSessionId, codexPendingStop, codexPendingTools,
    resolveSessionIdFromAgentToken, resolveSessionIdForRecord,
    codexToolPhasePending, codexPendingIdle, codexMenuPoll, _resetReceipts,
  },
};
