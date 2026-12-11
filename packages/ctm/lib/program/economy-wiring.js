'use strict';

// The economy wiring for `lib/program/lane-model.js`:
// PRODUCTION wiring for the three deps it declared but never injected, so the
// economy rule and the escalation stop being inert in a real boot.
//
// It adds no rule, no store and no second reader. Each function is a thin adapter over ONE existing
// CTM reader, chosen by grepping the name the rule already calls:
//
//   delegateDefault({harness}) -> {model, route}|null
//     `lib/storage/delegate-pref-mirror-store.js#fold` — the local mirror of Memda's stored delegate
//     ladder (`delegate_pref_mirror`, migration v48; the ONLY CTM reader today is
//     `lib/session-create/subagent-pick.js:148`). Called with NO session id, `fold` answers the
//     per-agent DEFAULT rung (`scope_key = 'default:<agent>'`, written from Memda's `default` rung by
//     `upsertFromLadder`), never a session pick — which is exactly "the stored WORKER delegate
//     default for that harness". `claude-code` -> `claude`, `codex-cli` -> `codex` (the two harnesses
//     `lib/program/lane-create.js#SUPPORTED_HARNESSES` admits).
//
//     The row's `lane` decides the shape: `routed` (a provider row) -> `{model, route:row.route_id}`;
//     `native` -> `{model, route:null}` so `economyEligibility`'s `economy_route_native` refusal
//     (The row's own `lane` token rides along, so the refusal message can name the row read)
//     fires; `inherit`/unknown or an empty model -> `null` (no economy model of its own).
//
//     The call sites pass a BARE harness string (`lib/program/lane-create.js:260`,
//     `lib/program/program-ops.js:338`), while the docs say `({harness})`; both are accepted.
//
//     The `storedDelegateDefault`
//     helper this file used to expose is GONE — it was a third reader of the same ladder. The dep
//     below reads `fold` itself, once per call, and adds only the `{model, route, lane}` shape the
//     rule consumes. There is no second fold of the ladder anywhere in CTM.
//
//   routeHealth(routeId) -> boolean
//     `lib/worker-admission.js#admit` — THE route-health source CTM already refuses a delegation
//     launch on (`lib/session-create/delegate-worker.js:394` -> the `route_throttled` 503;
//     `lib/session-create/worker-continuation.js:548` for a resume), and the same snapshot
//     `GET /api/sessions/delegate/admission` publishes (`lib/api/sessions.js:462`). `admit` is pure,
//     synchronous and in-memory: it answers the provider-sourced holds (a trusted quota reset, a
//     429 `Retry-After` horizon, or >=2 transient 429s inside the window). `{ok:true}` is healthy;
//     every refusal reason is not. Nothing here is a concurrency cap — there is none to consult.
//
//   switchLeadModel({sessionId, model, route, effort, reason}) -> Promise<result>
//     `lib/lead-model-switch.js#request(sessionId, body)` — the request entry the UI's lead-model
//     picker reaches (POST /api/sessions/:id/lead-model -> `lib/api/sessions.js:1121`): the existing
//     park + relaunch switch that never changes a busy lead mid-turn (it queues the request and fires
//     on the next idle edge).
//
//     `request` is the durable-journal boundary, so its body carries the three preconditions
//     `lib/session-model-action-preconditions.js#normalizeSessionModelAction` DEMANDS
//     (`PRECONDITION_KEYS`): `client_request_id`, `expected_owner`, `expected_intent_revision`. The
//     picker's client builds them from the GET options envelope, so this adapter reads the SAME
//     envelope once per switch (`service.options(sessionId)` -> `{status, body}` with
//     `body.expected_owner` / `body.intent_revision`) and refuses before `request` when the session
//     has no ready canonical owner. That is the only public reader of those two values: the runtime's
//     own `captureActionContext`/`readModelIntent` are private DI, not reachable from here.
//
//     `reason` is NOT forwardable: the entry's accepted key set is the seven `ACTION_KEYS`, and an
//     unknown key is refused outright as `model_preconditions_invalid`. The reason is not lost — the
//     caller (lib/program/escalation.js) records it on the lane's `model_choice` row.
//
// FAIL SAFE is the whole contract: a read that throws or cannot answer means `delegateDefault -> null`
// (no economy model), `routeHealth -> false` (economy unavailable, never silently downgraded onto a
// route nobody could confirm) and `switchLeadModel -> {ok:false, error}` (never a throw into the
// report path, which has already committed the report).
//
//   fetchRoutingRules({session_id, laneClass, needs, ticketId}) -> Promise<Array>
//     The ROUTING RULES for one lane — the local Memda's
//     `memda_memory_recall {type:'routing'}` read over the SAME transport the per-prompt memory hook
//     uses (`lib/memda-client.js#requestJson`, decoded by `lib/agent-memory-broker.js`), bounded by its
//     OWN `ROUTING_RECALL_DEADLINE_MS` (the lane-create/report caller is not the per-prompt hook,
//     so it is not held to that hook's 1500 ms budget). See the block below for the whole contract.
//
//     Its failure polarity is the OPPOSITE of the three above, on purpose: it THROWS, because the
//     caller (`lane-model-rules.js#fetchLaneRoutingRules` -> `lane-model.js#rulesChoice`) distinguishes
//     "no rules" from "could not read the rules" and marks the latter `rules_unavailable`. An
//     outage must never be flattened into an empty rule list here.
//
// No fs, no git, no child process: every reader above is in-memory, an injected seam, or the loopback
// Memda read above (no second client, no second timeout).

const crypto = require('crypto');

// The rule
// read reuses the ONE client CTM already owns for agent memory — `lib/agent-memory-broker.js`. Its
// `decodeToolResponse` is how the per-prompt hook decodes a `memda_memory_recall` tools/call answer.
// The read carries its OWN `ROUTING_RECALL_DEADLINE_MS` budget below (it is not the per-prompt
// hook's `DEFAULT_DEADLINE_MS`). NO second network path is added: the transport is still
// `lib/memda-client.js#requestJson` over 127.0.0.1 (below).
const { decodeToolResponse } = require('../agent-memory-broker');

// The routing-rule read's OWN whole-call budget. The lane-create/report
// caller is NOT the per-prompt memory hook, so it does not have to fit `DEFAULT_DEADLINE_MS` (1500 ms).
// `memda_memory_recall` fans out to pool members whose member deadline alone is 1350 ms — which two
// scope resolutions then push past — so a 1500 ms cap aborts a perfectly good read as `code:'transport'`.
// 5 s fits one member deadline plus the two scope resolves with room to spare. `seam.routingTimeoutMs`
// still overrides this.
const ROUTING_RECALL_DEADLINE_MS = 5000;

// The two harness labels `lib/program/staffing.js#HARNESSES` / `lane-create.js#SUPPORTED_HARNESSES`
// use, mapped to the agent ids the delegate mirror's `AGENTS` CHECK admits.
const HARNESS_AGENT = Object.freeze({ 'claude-code': 'claude', 'codex-cli': 'codex' });

// ── The routing-rule read ────────────────────────────────────────────────────────────────────
//
// The routing RULES live in Memda's agent memory and are read through the LOCAL Memda's
// `memda_memory_recall` tool with the closed `type:'routing'` filter already landed
// (`packages/agent/lib/agent-memory-tools.js#RECALL_TYPES` — an unknown type is REFUSED, never dropped). The
// response is a flat note view (`{id, key, origin, verdict, prefer, model, route, job, need, …}`),
// which is exactly the payload `lib/program/lane-model-rules.js` matches, so this file only has to
// hand it on: it renames nothing, re-ranks nothing and reads no store of its own.
const ROUTING_RECALL_TOOL = 'memda_memory_recall';
// The recall tool's own declared maximum (`packages/agent/lib/agent-memory-tools.js`: limit default 5, max 10),
// so one lane create can never ask for an unbounded page of rules.
const ROUTING_RECALL_LIMIT = 10;
// The broker's own response cap (lib/agent-memory-broker.js#MAX_RESPONSE_BYTES, module-private there),
// repeated here so a runaway rules payload is refused as it arrives rather than buffered whole.
const ROUTING_RECALL_MAX_BYTES = 65536;
// The rule payload's CLOSED field set. Only these ride a rule out of this file, whether the note
// carried them flat or nested under `agent_memory`.
const RULE_FIELDS = Object.freeze([
  'key', 'origin', 'verdict', 'prefer', 'model', 'route', 'job', 'need', 'tool', 'role', 'scope',
  'counts', 'status', 'reason', 'text', 'said',
]);
let _routingRpcSeq = 0;

/** A trimmed non-empty string, or ''. */
function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/** The recall query for ONE lane: the routing-rule words plus whatever facts the caller named. */
function routingRuleQuery(input = {}) {
  const parts = ['routing rule'];
  const laneClass = text(input.laneClass || input.lane_class);
  if (laneClass) parts.push(`class ${laneClass}`);
  for (const need of Array.isArray(input.needs) ? input.needs : []) {
    const word = text(need).replace(/_/g, ' ');
    if (word) parts.push(word);
  }
  return parts.join(' ');
}

/**
 * ONE rule payload from ONE recall note: the note's own fields, with an `agent_memory` payload
 * folded underneath when the row carried one. Only `RULE_FIELDS` cross over, so a note's unrelated
 * prose can never become rule evidence. A note with no id/key at all cannot be cited and is dropped.
 * @param {object} note one entry of the recall answer's `notes[]`
 * @returns {object|null}
 */
function ruleFromNote(note) {
  if (!note || typeof note !== 'object' || Array.isArray(note)) return null;
  const payload = note.agent_memory && typeof note.agent_memory === 'object' && !Array.isArray(note.agent_memory)
    ? note.agent_memory : null;
  const source = payload ? { ...note, ...payload } : note;
  const id = text(source.id) || text(source.key);
  if (!id) return null;
  const rule = { id };
  for (const field of RULE_FIELDS) {
    if (source[field] !== undefined) rule[field] = source[field];
  }
  // A rule with no verdict carries an explicit `null` (a stated rule has none), so the matcher
  // reads one value instead of `undefined`/`null` both meaning the same thing.
  if (rule.verdict === undefined) rule.verdict = null;
  return rule;
}

/**
 * The DEFAULT memory client: the local Memda's `memda_memory_recall`, over the EXISTING
 * `lib/memda-client.js#requestJson` transport, decoded by the broker's own `decodeToolResponse`.
 *
 * The recall SCOPE is the caller's own session: `parent_agent_session_id` is the argument
 * `packages/agent/lib/agent-memory-tools.js#callerSessionId` reads first, and it is the same key the
 * per-prompt hook already sends — passing it is what makes the read resolve the EM's own scope
 * instead of an unqualified one.
 *
 * @param {{requestJson?:Function, port?:number, token?:string, timeoutMs?:number}} [options]
 *   `timeoutMs` defaults to `ROUTING_RECALL_DEADLINE_MS` (the lane-create/report caller is not
 *   the per-prompt hook, whose 1500 ms `DEFAULT_DEADLINE_MS` aborts a pool fan-out).
 * @returns {(input:object) => Promise<{ok:true, notes:Array}|{ok:false, code:string}>}
 */
function createRoutingMemoryClient({ requestJson = null, port, token, timeoutMs = ROUTING_RECALL_DEADLINE_MS } = {}) {
  const budgetMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : ROUTING_RECALL_DEADLINE_MS;
  return async function recallRoutingRules({ type = 'routing', session_id: sessionId, needs = null, laneClass = null, limit = ROUTING_RECALL_LIMIT } = {}) {
    // Resolved per call, exactly as the broker resolves its own transport: no module is loaded until a
    // rules read actually happens, and a test seam can drive the transport with fakes.
    const transport = requestJson || require('../memda-client').requestJson;
    _routingRpcSeq += 1;
    let response = null;
    try {
      response = await transport('/mcp', {
        method: 'POST',
        port,
        token,
        signal: AbortSignal.timeout(budgetMs),
        maxResponseBytes: ROUTING_RECALL_MAX_BYTES,
        body: {
          jsonrpc: '2.0',
          id: _routingRpcSeq,
          method: 'tools/call',
          params: {
            name: ROUTING_RECALL_TOOL,
            arguments: {
              query: routingRuleQuery({ laneClass, needs }),
              type: text(type) || 'routing',
              limit: Number.isSafeInteger(limit) ? limit : ROUTING_RECALL_LIMIT,
              // Sent ONLY when the caller has one, so a caller with no session keeps the earlier bytes.
              ...(text(sessionId) ? { parent_agent_session_id: text(sessionId) } : {}),
            },
          },
        },
      });
    } catch (error) {
      // The broker's own transport polarity: a dead socket, an abort (the budget above) or an
      // over-cap response is a TYPED degradation, not a raw rejection. Nothing is swallowed — the
      // caller (`fetchRoutingRulesFromHome`) turns this into the throw its contract promises.
      return { ok: false, code: error && error.code === 'MEMDA_RESPONSE_TOO_LARGE' ? 'oversize' : 'transport' };
    }
    const payload = decodeToolResponse(response);
    const status = text(payload && payload.status);
    // `empty` is an ANSWER ("no routing rule applies"), not a failure: it is the same empty rule list.
    if (status === 'ok' || status === 'empty') {
      return { ok: true, notes: Array.isArray(payload.notes) ? payload.notes : [] };
    }
    return { ok: false, code: text(payload && payload.reason) || 'rules_unavailable' };
  };
}

/**
 * The rules for ONE lane, read through the LOCAL Memda (the injected memory client, or the
 * default above). Returns the rule payloads `lib/program/lane-model-rules.js#selectLaneModel` matches.
 *
 * THROWS on any failure / timeout / unreachable store — `lib/program/lane-model-rules.js`
 * #fetchLaneRoutingRules turns the throw into `{ok:false, code:'rules_unavailable'}` and the caller
 * keeps today's class-gate answer with that marker. That is the whole contract: this dep
 * never invents an empty rule list out of an outage.
 *
 * @param {Function} memoryClient the recall client (`{type, session_id, needs, …}` -> `{ok, notes}`)
 * @param {{session_id?:string, callerSessionId?:string, ticketId?:string, laneClass?:string,
 *   needs?:string[], type?:string}} [input] the EM's own identity and the lane's declared facts
 * @returns {Promise<Array>} the rule payloads
 */
async function fetchRoutingRulesFromHome(memoryClient, input = {}) {
  const args = input && typeof input === 'object' ? input : {};
  const sessionId = text(args.session_id || args.callerSessionId || args.sessionId);
  const needs = Array.isArray(args.needs)
    ? args.needs.filter((need) => typeof need === 'string' && need.trim()) : [];
  const answer = await memoryClient({
    type: text(args.type) || 'routing',
    session_id: sessionId || null,
    laneClass: text(args.laneClass || args.lane_class) || null,
    needs,
    limit: ROUTING_RECALL_LIMIT,
  });
  if (!answer || answer.ok !== true) {
    // The client's own failure code rides the throw (`error.code`) so the
    // caller (`lane-model-rules.js#fetchLaneRoutingRules`) can keep the REAL cause beside its typed
    // marker instead of flattening every outage into `rules_unavailable`.
    const code = text(answer && answer.code) || 'read_failed';
    throw Object.assign(new Error(`routing rules unavailable: ${code}`), { code });
  }
  return (Array.isArray(answer.notes) ? answer.notes : []).map(ruleFromNote).filter(Boolean);
}

// The two entry shapes this dep is called with: a bare harness string (both production call sites) or
// the documented `{harness}` object.
function harnessOf(arg) {
  if (typeof arg === 'string') return arg;
  if (arg && typeof arg === 'object') return arg.harness;
  return '';
}

function agentForHarness(harness) {
  const key = String(harness == null ? '' : harness).trim();
  return Object.prototype.hasOwnProperty.call(HARNESS_AGENT, key) ? HARNESS_AGENT[key] : null;
}

/**
 * Is a route servable right now? The delegation admission verdict, verbatim.
 *
 * @param {{admit:Function}} admission lib/worker-admission.js
 * @param {string} routeId the route alias (a model_providers row id, or the built-in alias)
 * @returns {boolean}
 */
function routeIsServable(admission, routeId) {
  try {
    const id = String(routeId == null ? '' : routeId).trim();
    if (!id) return false;
    if (!admission || typeof admission.admit !== 'function') return false;
    const verdict = admission.admit(id);
    return !!verdict && verdict.ok === true;
  } catch {
    // expected: admission is pure in-memory bookkeeping; a throw here still means "no evidence of
    // health", which fails CLOSED (economy unavailable) rather than launching onto an unproven route.
    return false;
  }
}

function errorText(error) {
  const message = (error && error.message) || error;
  return String(message == null ? 'unknown_error' : message).slice(0, 200);
}

/** The UI picker's own `client_request_id` grammar (lib/session-model-action-preconditions.js). */
function newClientRequestId() {
  return 'pgm-' + crypto.randomUUID();
}

/**
 * The two preconditions, read from the ONE public envelope that carries them.
 *
 * @returns {Promise<{ok:true, expectedOwner:object, intentRevision:number}|{ok:false, error:string}>}
 */
async function actionPreconditions(service, sessionId) {
  if (typeof service.options !== 'function') return { ok: false, error: 'lead_model_options_unavailable' };
  const snapshot = await service.options(sessionId);
  const body = snapshot && snapshot.body;
  if (!snapshot || snapshot.status !== 200 || !body || typeof body !== 'object') {
    return { ok: false, error: String((body && body.code) || 'lead_model_options_unavailable') };
  }
  // `action_state: 'owner_not_ready'` is published with a null owner; a lane whose lead has no
  // canonical model owner cannot be switched at all (the journal would refuse it as owner_not_ready).
  if (!body.expected_owner || typeof body.expected_owner !== 'object') {
    return { ok: false, error: 'model_owner_not_ready' };
  }
  if (!Number.isSafeInteger(body.intent_revision) || body.intent_revision < 0) {
    return { ok: false, error: 'model_intent_unavailable' };
  }
  return { ok: true, expectedOwner: body.expected_owner, intentRevision: body.intent_revision };
}

/**
 * Switch one lead session's model through the existing park + relaunch entry, never mid-turn.
 * NEVER throws: the caller is the report path, whose report is already committed.
 *
 * @param {object|null} service `S.leadModelSwitch` (lib/lead-model-switch-runtime.js)
 * @param {{sessionId?:string, model?:string, route?:string|null, effort?:string|null, reason?:string}} input
 *   escalation's argument shape (lib/program/escalation.js:125/:316). `reason` is recorded by the
 *   caller; the switch entry has no such key.
 * @returns {Promise<object>} the entry's own result, or `{ok:false, error}`
 */
async function switchLeadSessionModel(service, input) {
  try {
    const args = input && typeof input === 'object' ? input : {};
    const sessionId = String(args.sessionId == null ? '' : args.sessionId).trim();
    const model = typeof args.model === 'string' ? args.model.trim() : '';
    if (!sessionId) return { ok: false, error: 'session_id_required' };
    if (!model) return { ok: false, error: 'model_required' };
    if (!service || typeof service.request !== 'function') return { ok: false, error: 'lead_model_switch_unavailable' };
    const pre = await actionPreconditions(service, sessionId);
    if (!pre.ok) return pre;
    const route = typeof args.route === 'string' ? args.route.trim() : '';
    const effort = typeof args.effort === 'string' ? args.effort.trim() : '';
    // EXACTLY the entry's `ACTION_KEYS` and nothing else: an extra key (a `reason`, an unknown field)
    // is refused by the strict normalizer as `model_preconditions_invalid`.
    const body = {
      scope: 'session',
      client_request_id: newClientRequestId(),
      model_id: model,
      expected_owner: pre.expectedOwner,
      expected_intent_revision: pre.intentRevision,
    };
    if (route) body.route_id = route;
    // '' / null / absent all mean "do not touch the effort": escalation resolves the TL default's
    // effort as `resolved.effort || null`, so this is the same meaning it already carries.
    if (effort) body.effort = effort;
    const result = await service.request(sessionId, body);
    if (!result || typeof result !== 'object') return { ok: false, error: 'lead_model_switch_no_result' };
    // An ACCEPTED request that is still IN FLIGHT settles asynchronously inside
    // the switch service; hand the caller the one non-blocking observation of that terminal state. The
    // live incident: the request was accepted here, failed later inside the service
    // (`relaunch_failed`), and the program never learned — the lane row kept the target, the next
    // boundary refused `escalation_target_same_model`, and the lane stayed on the old model. A
    // synchronous refusal or an already-terminal request has no future settle and carries nothing.
    const state = result.request && result.request.state;
    const observable = typeof service.awaitSettled === 'function' || typeof service.settled === 'function';
    if (result.ok === true && state && !SETTLED_STATES.has(String(state)) && observable) {
      return { ...result, settled: observeSwitchSettle(service, sessionId, result.request.id) };
    }
    return result;
  } catch (error) {
    // REPORT: the switch is best-effort I/O at a report boundary; the caller records the truth of
    // what the lane should run, and the next report retries.
    return { ok: false, error: errorText(error) };
  }
}

/**
 * The switch service's TERMINAL states: a request in one of these has no future settle to await.
 * (`lib/lead-model-request.js` moves a request preparing -> queued -> relaunching -> awaiting_turn ->
 * applied/failed/cancelled.)
 */
const SETTLED_STATES = new Set(['applied', 'failed', 'cancelled']);

/**
 * Non-blocking observation of an ACCEPTED switch's terminal state. The
 * service's own `awaitSettled(sessionId, requestId)` is a REAL terminal subscription — it resolves
 * inside the service's state transition, so a queued request that later fails is observed. An earlier attempt
 * used `settled()`, which awaits only the promises in flight AT CALL TIME: for an accepted-but-queued
 * request they were already drained, so it resolved at once, `get()` reported `queued`, escalation saw
 * no failure, and the later terminal `failed` had no observer left.
 *
 * A service that predates the subscription (only `settled`/`get`) still works through the same
 * fallback. NEVER rejects — a torn/unreadable registry resolves `{state:'unknown'}`, which the caller
 * treats as "no news" (the level-triggered boundary and idle tick re-derive the truth next time).
 *
 * @param {object} service the lead-model switch service
 * @param {string} sessionId
 * @param {string} [requestId] the exact request to observe (ignored by the `settled` fallback)
 * @returns {Promise<{state:string, reason?:string|null}>}
 */
async function observeSwitchSettle(service, sessionId, requestId = null) {
  try {
    if (typeof service.awaitSettled === 'function') {
      const terminal = await service.awaitSettled(sessionId, requestId);
      if (terminal && typeof terminal === 'object' && terminal.state) {
        return { state: String(terminal.state), reason: terminal.reason == null ? null : String(terminal.reason) };
      }
    }
    if (typeof service.settled === 'function') await service.settled(sessionId);
    const entry = typeof service.get === 'function' ? service.get(sessionId) : null;
    if (!entry || typeof entry !== 'object') return { state: 'unknown' };
    return { state: String(entry.state || 'unknown'), reason: entry.reason == null ? null : String(entry.reason) };
  } catch (error) {
    // REPORT: a torn registry is not proof of failure; report unknown rather than a false write-back.
    console.error('[program-economy] switch settle observation failed:', (error && error.message) || error);
    return { state: 'unknown' };
  }
}

/**
 * The model/route the lead process for `sessionId` was actually LAUNCHED
 * with, read from the durable launch records — `null` when neither is readable (never a guess). This is
 * the "running" half of `reconcileLaneModel`'s running-vs-choice comparison.
 *
 * WHY THE ROWS AND NOT THE LIVE SESSION. `session_lead_route` is what the launcher wrote for a ROUTED
 * lead (its wire `model` + `route_id`), and `session_lead_model` is the pin a native/fresh lead launch
 * writes (db.js's insert-if-absent pin writer, source `ctm-default`, server/init/10.js). They are the
 * records a restore REPLAYS, so they are what the process is really on; the live session's `model_id`
 * is only the last fallback (a process whose launch record is unreadable).
 *
 * A route row wins: a `session_lead_route` row means the lead runs on that route, and the routed
 * target's own model is the one on the wire. Only a session with NO route row reads its native pin.
 *
 * @param {Function} getDbModule a THUNK answering the db module (`() => S.dbModule`): the boot scope's
 *   `dbModule` getter may itself throw, so it is never read at wiring time.
 * @param {Function} [getSession] a thunk answering the live-session reader (`() => S.getSession`)
 * @returns {(sessionId:string) => ({model:string, route:string|null}|null)}
 */
function createLeadRunningModelReader(getDbModule, getSession) {
  const readRouteRow = (id) => {
    try {
      const dbModule = typeof getDbModule === 'function' ? getDbModule() : null;
      return typeof dbModule?.getSessionLeadRoute === 'function' ? dbModule.getSessionLeadRoute(id) : null;
    } catch {
      // expected: an unreadable route store reads as "no route row" — the pin/session fallback still runs
      return null;
    }
  };
  const readPin = (id) => {
    try {
      const dbModule = typeof getDbModule === 'function' ? getDbModule() : null;
      return typeof dbModule?.getSessionLeadModel === 'function' ? dbModule.getSessionLeadModel(id) : null;
    } catch {
      // expected: an unreadable pin store reads as "no pin" — an unknown running model is `null` below
      return null;
    }
  };
  return (sessionId) => {
    const id = String(sessionId == null ? '' : sessionId).trim();
    if (!id) return null;
    const routeRow = readRouteRow(id);
    const routeId = routeRow && routeRow.route_id ? String(routeRow.route_id) : '';
    const routeModel = routeRow && typeof routeRow.model === 'string' ? routeRow.model.trim() : '';
    if (routeId || routeModel) return { model: routeModel, route: routeId || null };
    const pin = readPin(id);
    const pinModel = pin && typeof pin.model === 'string' ? pin.model.trim() : '';
    if (pinModel) return { model: pinModel, route: null };
    const live = readLiveSession(getSession, id);
    const liveModel = live && typeof live.model_id === 'string' ? live.model_id.trim() : '';
    return liveModel ? { model: liveModel, route: null } : null;
  };
}

/** The live session object for `id`, through a thunk answering `S.getSession` (a function) or a Map. */
function readLiveSession(getSession, id) {
  try {
    const reader = typeof getSession === 'function' ? getSession() : null;
    if (typeof reader === 'function') return reader(id) || null;
    if (reader && typeof reader.get === 'function') return reader.get(id) || null;
    return null;
  } catch {
    // expected: a torn session map reads as no session, which is the honest "unknown" the caller answers
    return null;
  }
}

/**
 * The `hasPendingSwitch` reader `reconcileLaneModel` compares against —
 * "does the switch service already have a request outstanding for this session?" The service is resolved
 * through a THUNK every call (`() => scope.leadModelSwitch`): a late-bound boot scope, or a caller that
 * owns the service in another API's deps bag, is never read at wiring time. `false` on any missing
 * service / unreadable registry — the caller then requests, which is the safe direction.
 *
 * Extracted so the report door (lib/api/programs/init/01.js) wires the SAME
 * reader the watchdog bundle spreads, instead of a second copy with its own bug surface.
 *
 * @param {Function} getService thunk answering the switch service (may itself throw → `false`)
 * @returns {(sessionId:string) => boolean}
 */
function createLeadSwitchPendingReader(getService) {
  return function leadSwitchPending(sessionId) {
    const id = String(sessionId == null ? '' : sessionId).trim();
    if (!id) return false;
    let service = null;
    try { service = typeof getService === 'function' ? getService() : null; }
    catch {
      // expected: an unreachable deps bag is "no service" — the caller then requests (safe direction)
      service = null;
    }
    if (!service || typeof service.hasPendingSwitch !== 'function') return false;
    try { return service.hasPendingSwitch(id) === true; }
    catch {
      // expected: an unreadable registry is "not pending"; the caller then requests (the safe direction)
      return false;
    }
  };
}

/**
 * The production program deps the economy rule declared, built from the boot scope `S`.
 *
 * SPREAD-ONLY: `{ ...require('./economy-wiring').buildEconomyDeps(S) }` inside the
 * existing `programsApi.configure({...})` call is the whole wiring — no second call, no ordering, no
 * argument added to that line.
 *
 * @param {object} S the server boot scope (`server/init/14.js`); only `S.dbModule.delegatePrefMirror`
 *   and `S.leadModelSwitch` are read.
 * @param {{admission?:object, memoryClient?:Function, requestJson?:Function, routingTimeoutMs?:number}}
 *   [overrides] test seams: the admission module (production passes none and gets
 *   `lib/worker-admission.js`, the same singleton a delegation launch consults) and the routing-rule
 *   memory client (production passes none and gets `createRoutingMemoryClient()` above).
 * @returns {{delegateDefault:Function, routeHealth:Function, switchLeadModel:Function,
 *   readLandingJob:Function, fetchRoutingRules:Function}}
 */
function buildEconomyDeps(S, overrides = {}) {
  const scope = S && typeof S === 'object' ? S : {};
  const seam = overrides && typeof overrides === 'object' ? overrides : {};
  // Built ONCE per boot: the client is a closure over the transport, and resolving the transport is
  // deferred to the first rules read (`createRoutingMemoryClient` requires `lib/memda-client.js` lazily).
  const routingMemoryClient = typeof seam.memoryClient === 'function'
    ? seam.memoryClient
    : createRoutingMemoryClient({
      requestJson: typeof seam.requestJson === 'function' ? seam.requestJson : null,
      timeoutMs: seam.routingTimeoutMs,
    });
  return {
    delegateDefault(arg) {
      try {
        const mirror = scope.dbModule && scope.dbModule.delegatePrefMirror;
        const agent = agentForHarness(harnessOf(arg));
        if (!agent || !mirror || typeof mirror.fold !== 'function') return null;
        // The rung is read
        // THROUGH the mirror store's own exported `fold` (lib/storage/delegate-pref-mirror-store.js)
        // -- the one reader of the ladder CTM mirrors -- and never re-folded into a second reader
        // here. No session id is handed over: `fold({agent})` is the per-agent DEFAULT rung.
        const effective = mirror.fold({ agent })?.effective;
        if (!effective || typeof effective !== 'object') return null;
        // The row's `lane` decides the shape: `routed` (a provider row) ->
        // `{model, route:row.route_id}`, `native` -> `{model, route:null}` so `economyEligibility`'s
        // `economy_route_native` refusal fires, and `inherit`/unknown or an empty model -> null (no
        // economy model of its own, rather than a route the stored pick never had).
        const lane = String(effective.lane == null ? '' : effective.lane).trim();
        const model = typeof effective.model === 'string' ? effective.model.trim() : '';
        if (!model) return null;
        if (lane === 'native') return { model, route: null, lane };
        if (lane !== 'routed') return null;
        const route = typeof effective.route_id === 'string' ? effective.route_id.trim() : '';
        // What a routed pick is routed THROUGH is the alias; a routed row without one is unusable.
        return route ? { model, route, lane } : null;
      } catch {
        // expected: a missing late-bound dbModule, or a mirror read that throws (a torn table, a
        // table-exists race), is the "economy model is unavailable" state -- never a
        // thrown lane creation.
        return null;
      }
    },
    routeHealth(routeId) {
      // Resolved per call: a require cached by Node either way, and a test seam can inject one.
      return routeIsServable(seam.admission || require('../worker-admission'), routeId);
    },
    switchLeadModel(input) {
      try {
        return switchLeadSessionModel(scope.leadModelSwitch, input);
      } catch (error) {
        // REPORT: never throws into the report path even if the async call above failed to build.
        return Promise.resolve({ ok: false, error: errorText(error) });
      }
    },
    // The two durable readers `reconcileLaneModel` compares — the model the lead process
    // was LAUNCHED with, and whether the switch service already has a request outstanding for it. Both are
    // synchronous, both answer "unknown" rather than guessing, so a lane whose records are unreadable
    // keeps the earlier behaviour (escalation requests) instead of being stranded by a false reading.
    leadRunningModel: createLeadRunningModelReader(() => scope.dbModule, () => scope.getSession),
    leadSwitchPending: createLeadSwitchPendingReader(() => scope.leadModelSwitch),
    // The lane's landing job, read exactly as lib/program/events-wiring.js reads it
    // (`<git common dir>/landing`). No repo root or an unreadable queue -> null (no evidence), never a throw.
    readLandingJob(jobId, lane) {
      if (!lane || !lane.repoRoot) return null;
      try {
        const path = require('node:path');
        const landingGit = seam.landingGit || require('../landing/git');
        const landingQueue = seam.landingQueue || require('../landing/queue');
        return landingQueue.readJob(path.join(landingGit.commonDir(lane.repoRoot), 'landing'), jobId);
      } catch {
        // expected: a lane repo without a landing queue simply has no job evidence.
        return null;
      }
    },
    // The routing RULES for one lane, read from
    // the local Memda's `memda_memory_recall {type:'routing'}` through the memory client above — the
    // dep `lib/program/lane-model-rules.js#fetchLaneRoutingRules` calls (surfaced to
    // `recommendLaneModel` by lane-create.js#laneModelRuleArgs and program-ops.js#laneModel).
    //
    // The EM's own session id rides in as the recall session (`session_id` / `callerSessionId`), so the
    // read resolves the caller's scope exactly as the per-prompt hook's own recall does.
    //
    // THROWS on failure / timeout / unreachable store: the caller turns the throw into
    // `rules_unavailable` and keeps today's class-gate answer. Deliberately NOT fail-safe to
    // `[]` — an outage must never look like "no rule applies".
    fetchRoutingRules(input) {
      return fetchRoutingRulesFromHome(routingMemoryClient, input);
    },
  };
}

module.exports = {
  buildEconomyDeps,
  routeIsServable,
  switchLeadSessionModel,
  // The launch-record reader, exported so its precedence is testable on its own.
  createLeadRunningModelReader,
  // The pending-switch reader, exported so the report door wires the SAME one.
  createLeadSwitchPendingReader,
  createRoutingMemoryClient,
  fetchRoutingRulesFromHome,
  ruleFromNote,
  routingRuleQuery,
  ROUTING_RECALL_TOOL,
  ROUTING_RECALL_LIMIT,
  ROUTING_RECALL_DEADLINE_MS,
  HARNESS_AGENT,
};
