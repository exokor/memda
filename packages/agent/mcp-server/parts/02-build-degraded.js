'use strict';
const S = require('../state');
const envFlag = require('./01-env-flag');
const routeWall = require('./03-route-wall');
const evidenceFrom = require('./04-evidence-from');
const formatSource = require('./05-format-source');
const DEFAULT_MCP_SEARCH_TIMEOUT_MS = 30000;
const DEFAULT_MCP_PROFILE_TIMEOUT_MS = 30000;
const DEFAULT_MCP_ASK_TIMEOUT_MS = 180000;
const MAX_MCP_ASK_TIMEOUT_MS = 600000;



function mcpPerfLogsEnabled() {
  return /^(1|true|yes|on)$/i.test(String(
    process.env.MEMDA_PERF_LOGS
    || process.env.MEMDA_MCP_PERF_LOGS
    || ''
  ).trim());
}

function ensureMcpBrainReadDb() {
  try {
    S.brain.getDb();
    return { initialized: false };
  } catch (err) {
    if (!/Database not initialized/i.test(String(err?.message || err))) throw err;
    S.brain.ensureDb();
    return { initialized: true };
  }
}

async function maybeRunMcpToolInWorker(name, args = {}, options = {}) {
  if (!envFlag.canOffloadMcpLookupToWorker()) return null;
  try {
    return await require('../../lib/runtime-worker-pool').requestRuntimeWorker(
      'mcp.executeTool',
      { name, args },
      {
        heavy: true,
        criticality: options.criticality || 'interactive',
        poolName: options.poolName || 'foreground',
        timeoutMs: options.timeoutMs || DEFAULT_MCP_SEARCH_TIMEOUT_MS,
        fallbackLocal: options.fallbackLocal,
      }
    );
  } catch (err) {
    if (options.fallbackLocal === false) throw err;
    console.warn(`[mcp] ${name} worker failed; falling back local: ${err.message}`);
    return null;
  }
}

function normalizeMcpWorkerFailure(err) {
  const code = String(err?.code || '').trim() || 'MEMDA_MCP_WORKER_FAILED';
  const message = evidenceFrom.compactSnippet(err?.message || err || 'MCP worker failed', 420);
  let reason = 'memda_mcp_worker_failed';
  if (/timeout|timed out|deadline/i.test(`${code} ${message}`)) reason = 'memda_mcp_worker_timeout';
  else if (/sqlite|write lock|busy|locked/i.test(`${code} ${message}`)) reason = 'memda_mcp_worker_db_busy';
  else if (/unavailable|refused|closed|terminated|exited/i.test(`${code} ${message}`)) reason = 'memda_mcp_worker_unavailable';
  else if (/string longer|oversized|rangeerror/i.test(`${code} ${message}`)) reason = 'memda_mcp_worker_payload_too_large';
  return { code, message, reason };
}

function buildDegradedLookupContext(args = {}, err, opts = {}) {
  const query = String(args.query || '').trim();
  const route = opts.route || routeWall.routeMemdaQuery(query, { context: args.context });
  const failure = normalizeMcpWorkerFailure(err);
  const source = opts.source || 'mcp_worker';
  const unavailable = {
    searched: false,
    ok: false,
    reason: failure.reason,
    error: failure.message,
    count: 0,
    source,
  };
  return {
    ok: false,
    degraded: true,
    code: 'memda_context_degraded',
    reason: failure.reason,
    error: failure.message,
    route,
    query,
    memory_results: [],
    session_results: [],
    entity_results: [],
    context_pack: null,
    ctm_operational_context: null,
    recommendation: 'Memda context was required but the foreground MCP worker or brain database was temporarily unavailable. Retry Memda lookup before answering instead of treating this as an empty memory result.',
    sources: {
      memories: { ...unavailable },
      ctm_sessions: { ...unavailable },
      ctm_operational: { ...unavailable },
      entities: { ...unavailable },
    },
  };
}

function buildDegradedContextHint(args = {}, err, opts = {}) {
  const query = String(args.query || '').trim();
  const route = opts.route || routeWall.routeMemdaQuery(query, { context: args.context });
  const lookup = buildDegradedLookupContext(args, err, { route, source: 'memda_context_hint_worker' });
  const mode = String(args.mode || 'preflight').toLowerCase();
  const budget = evidenceFrom.clampLimit(args.budget || 1800, 1800, 8000);
  const recommendedTools = [
    ...new Set([...(route.primary_tools || []), ...(route.secondary_tools || [])]
      .filter(tool => typeof tool === 'string' && !tool.includes('again'))),
  ];
  const promptContext = S.renderPromptContext({ route, profile: null, lookup, budget });
  return {
    ok: false,
    degraded: true,
    route,
    confidence: evidenceFrom.routeConfidence(route),
    must_use_memda_before_answer: Boolean(route.should_use_memda || args.force_memory),
    should_inject_context: Boolean(promptContext),
    recommended_tools: recommendedTools,
    skipped_reason: '',
    compact_profile: null,
    lookup,
    prompt_context: promptContext,
    sources: {
      profile: { included: false, evidence_count: 0 },
      lookup: lookup.sources,
      mode,
    },
  };
}

// The memda_list_worker_routes handler's own
// route/model pairs matched against the identity map's own (provider_id,
// model_id) pairs -- when a match exists, `identity_id` and a REAL
// health ('closed'|'open' from the circuit-breaker state) replace the old
// hard-coded 'unknown'; no match (e.g. the anthropic-oauth built-in has no
// registry row) leaves health as 'unknown', unchanged. Best-effort: any
// failure here (brain unavailable, DB error) must never break the
// otherwise-working route listing.
// Builds resolveWorkerModel()'s identity-tier ctx
// (identityRows/policyByMaker/prefs/circuitFor/admissionFor) once per call,
// for both memda_list_worker_routes' `query` preview and
// memda_delegate_implementation's own resolution.
// Everything except the CTM admission snapshot
// now lives in ./llm/identity-rank-inputs.js, MOVED verbatim, so the decisions
// resolver ranks against exactly the same inputs.
// Returns null on any failure -- callers pass the ctx through as-is, and an
// undefined identityRows simply leaves resolveWorkerModel's identity tier
// inert (backward compatible).
async function buildIdentityResolutionCtx(brainApi, { admissionTimeoutMs = 5000 } = {}) {
  const base = S.buildIdentityRankInputs(brainApi);
  if (!base) return null;
  let admissionSnapshot = null;
  try {
    admissionSnapshot = await S.ctmContextClient.delegateAdmission({ timeoutMs: admissionTimeoutMs });
  } catch { /* expected: admission is advisory */ }
  return {
    ...base,
    admissionFor: (providerId) => {
      const state = admissionSnapshot && admissionSnapshot[providerId];
      if (!state) return null;
      if (state.throttled_until) {
        const retryMs = Date.parse(state.throttled_until) - Date.now();
        if (retryMs > 0) return { throttled: true, retry_after_ms: retryMs, reason: state.reason || (state.quota_held ? 'quota_held' : 'recent_429s') };
      }
      return state.quota_held === true ? { throttled: true, retry_after_ms: null, reason: state.reason || 'quota_held' } : null;
    },
  };
}

function annotateWorkerRoutesWithIdentity(routes, brainApi) {
  const empty = { routes, identities: [] };
  if (!Array.isArray(routes) || !brainApi) return empty;
  try {
    const store = require('../../brain/model-identity-store');
    const { buildProviderModelCircuitLookup } = require('../../llm/provider-health-state');
    const db = brainApi.getDb();
    const identityRows = store.listIdentityMapProjectionRows(db);
    const lookupCircuit = buildProviderModelCircuitLookup({ brain: brainApi });
    const byProviderModel = new Map();
    for (const row of identityRows) byProviderModel.set(`${row.provider_id}\u0000${row.model_id}`, row);
    for (const route of routes) {
      if (!route) continue;
      const row = byProviderModel.get(`${route.route}\u0000${route.model}`);
      if (!row) continue;
      route.identity_id = row.identity_id;
      const circuitEntry = lookupCircuit([row.provider_id, row.provider_type].filter(Boolean), row.model_id);
      route.health = circuitEntry ? 'open' : 'closed';
    }
    const { identityGroupedProjection } = require('../../http/model-identity-routes');
    const projection = identityGroupedProjection(brainApi, {});
    return { routes, identities: Array.isArray(projection.identities) ? projection.identities : [] };
  } catch {
    /* expected: identity annotation is advisory -- a brain/DB error leaves routes exactly
       as buildWorkerRoutesResult already produced them, with no `identities` list. */
    return empty;
  }
}
function _setDelegateVerifyLlmCallerForTests(fn) { S._delegateVerifyLlmCallerOverride = fn; }

async function _maybeVerifyChosenIdentity(brainApi, resolved, identityCtx, args, listing, registryModels, prefs) {
  if (!resolved || !resolved.chosen || !resolved.chosen.registry_id) return { resolved, identityVerified: undefined };
  const identityRows = (identityCtx && Array.isArray(identityCtx.identityRows)) ? identityCtx.identityRows : [];
  const chosenRow = identityRows.find((row) => row.registry_id === resolved.chosen.registry_id);
  const { VERIFY_CONFIDENCE_BELOW, verifyPending } = require('../../llm/model-identity');
  if (!chosenRow || chosenRow.status !== 'grammar' || typeof chosenRow.confidence !== 'number' || chosenRow.confidence >= VERIFY_CONFIDENCE_BELOW) {
    return { resolved, identityVerified: undefined };
  }
  let verifyResult;
  try {
    verifyResult = await verifyPending(brainApi, {
      limit: 1,
      registryId: chosenRow.registry_id,
      ...(S._delegateVerifyLlmCallerOverride ? { llmCaller: S._delegateVerifyLlmCallerOverride } : {}),
    });
  } catch {
    /* HANDLE: a verify failure at delegation time must never block delegation
       -- proceed with the original grammar-derived route/model unchanged. */
    return { resolved, identityVerified: false };
  }
  const identityVerified = Boolean(verifyResult && verifyResult.proposed > 0);
  // This second resolution must read the SAME origin verdicts as the first (the
  // ctx the handler already carries) -- never a second fetch, and never a silent regress to
  // the earlier path if re-resolution happens after an identity verify correction.
  const availability = identityCtx && identityCtx.availability;
  const builtFreshCtx = await buildIdentityResolutionCtx(brainApi, { admissionTimeoutMs: args.timeout_ms || 5000 });
  const freshCtx = builtFreshCtx ? { ...builtFreshCtx, availability } : (availability ? { availability } : null);
  const reresolved = S.resolveDelegateArgs(args, listing, registryModels, freshCtx, prefs, _measuredRungDeps());
  return { resolved: reresolved.ok ? reresolved : resolved, identityVerified };
}

// The thin
// family-delegation rows, lifted out of executeTool so its own-line count fits the function-size
// budget (executeTool was already over the 200 own-line budget before this row was added, and the
// ratchet fails on ANY growth). Returns `undefined` for a name this table does not own, so the
// caller's switch keeps handling every other tool; each row here is a pure one-line delegation and
// always returns or throws, and executeTool is async, so returning the (possibly promise) result
// keeps the awaiting semantics identical.
function dispatchFamilyTool(name, args, context) {
  switch (name) {
    // The owner-grant family shares ONE thin row — the behaviour lives in lib/program-grant-tools.js.
    case 'memda_program_grant_request': case 'memda_program_grant_check': case 'memda_program_grant_consume': case 'memda_program_grant_revoke': case 'memda_program_publication_hold': case 'memda_program_start': case 'memda_program_board': case 'memda_program_lane_create': case 'memda_program_staffing_set': case 'memda_program_report': case 'memda_program_lane_message': case 'memda_program_lane_answer': case 'memda_program_lane_approval': case 'memda_program_lane_denial': case 'memda_program_lane_hub_access': case 'memda_program_lane_key': case 'memda_program_followup': case 'memda_program_lane_end': case 'memda_program_lane_resume': case 'memda_program_lane_suggestion': case 'memda_program_end': case 'memda_program_lane_model': case 'memda_program_trial': case 'memda_checkpoint_review': case 'memda_program_ruling_add': case 'memda_program_ruling_revoke': case 'memda_program_adopt': case 'memda_program_handin': case 'memda_program_batch_close': case 'memda_program_batch_status': case 'memda_program_watch': case 'memda_program_unwatch': case 'memda_program_usage_limit': return (name.startsWith('memda_program_grant_') || name === 'memda_program_publication_hold') ? require('../../lib/program-grant-tools').runProgramGrantTool(name, args, context, S.ctmContextClient) : require('../../lib/program-tools').runProgramTool(name, args, context, S.ctmContextClient); // One row for the whole program family
    // The session ask/reply family shares ONE
    // thin row too — the behaviour lives in lib/session-ask-tools.js.
    case 'memda_session_ask': case 'memda_session_reply': case 'memda_session_asks': case 'memda_session_ask_wait':
      return require('../../lib/session-ask-tools').runSessionAskTool(name, args, context, S.ctmContextClient);
    // The
    // owner-question family shares ONE thin row too — the behaviour lives in lib/owner-question-tools.js.
    // Rides the same row: the
    // ask-status read is declared in that family's tables (lib/owner-ask-status-tool.js), so its
    // executor is resolved by the same runOwnerQuestionTool lookup.
    case 'memda_owner_question_open': case 'memda_owner_question_close': case 'memda_owner_questions': case 'memda_owner_ask_status':
      return require('../../lib/owner-question-tools').runOwnerQuestionTool(name, args, context, S.ctmContextClient);
    // One thin row; local CTM read + `presence.read` relay leg live in lib/owner-presence-mcp-tools.js
    case 'memda_owner_presence': return S.ownerPresenceTools.execute(name, args, context, S.OWNER_PRESENCE_DEPS);
    // One thin row; the local CTM `GET /api/pool/replicas` read lives in lib/pool-replicas-mcp-tools.js
    case 'memda_pool_replicas': return S.poolReplicasTools.execute(name, args, context, S.POOL_REPLICAS_DEPS);
    default:
      return undefined;
  }
}

// The proxy builds `caller_lead`, but the DAEMON is the process that faces CTM, so it validates
// rather than trusting the transport. A well-formed evidence object -- a plain object; harness
// claude|codex; an integer pid > 1; an absolute string cwd of at most 4096 characters -- is
// forwarded verbatim; anything else is DROPPED (never forwarded, never repaired into a claim).
function validateCallerLead(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return false;
  if (value.harness !== 'claude' && value.harness !== 'codex') return false;
  if (!Number.isInteger(value.pid) || value.pid <= 1) return false;
  if (typeof value.cwd !== 'string' || value.cwd.length === 0 || value.cwd.length > 4096) return false;
  return require('node:path').isAbsolute(value.cwd);
}

// The exact fields a worker launch adds to its CTM body for an external lead. `caller_lead`
// only when it validates; `external_lead_state` only for the one value CTM recognises
// (`'unidentified'`). The caller spreads this into the delegateWorker body and reads the two
// validated values back out for the resume path.
function callerLeadForwardFields(args = {}) {
  return {
    ...(validateCallerLead(args.caller_lead) ? { caller_lead: args.caller_lead } : {}),
    ...(args.external_lead_state === 'unidentified' ? { external_lead_state: 'unidentified' } : {}),
  };
}

// The same two values under the ctm-context-client's camelCase OPTION names, emitted only
// when defined (the client's spread skips an undefined key). One spread keeps executeTool's frozen
// line ceiling untouched.
function callerLeadForwardOptions(args = {}) {
  const fields = callerLeadForwardFields(args);
  return {
    ...(fields.caller_lead === undefined ? {} : { callerLead: fields.caller_lead }),
    ...(fields.external_lead_state === undefined ? {} : { externalLeadState: fields.external_lead_state }),
  };
}

// The WHOLE
// memda_delegate_implementation body, moved out of executeTool's switch (the same was done
// for the family rows in dispatchFamilyTool) so the frozen function keeps shrinking instead of
// being padded to fit. `name` is the switch tool name, kept for the recordLeadToolCall row;
// `args` is the caller tool input; `S` is this part file's module-level state.
/**
 * The three simple memory tools' ONE dispatch entry. A process serving a recall may
 * never have run the memory job that registers the v1 subject kinds/adapters (memory/memory-jobs.js),
 * so `situationFor` would union no kinds and the briefing would carry nothing. Ensure them once
 * (idempotent) through memory/fact-tool#factStore() at THIS dispatch site — deliberately NOT inside
 * `executeRecall` (lib/agent-memory-tools.js), because that module is required BY memory/fact-tool.js
 * and a require back into memory/ would close a require cycle (test-reach largestCycle). The
 * `MEMDA_RUNNING_FACTS !== '0'` gate lives inside `factStore()` (disabled => no registration, no
 * subject resolves, empty situation). Kept as its own function so the giant `executeTool` switch does
 * not grow (file-size function ratchet).
 */
function _runAgentMemoryTool(name, args, context) {
  require('../../memory/fact-tool').factStore();
  return S.agentMemoryTools.execute(name, args, context, S.AGENT_MEMORY_DEPS);
}

/**
 * Record `routeId` as a subject this session touched, so a later prompt is
 * briefed that the route it runs is throttled/down even when the prompt never names it. The store is
 * reached through memory/fact-tool's `factStore()` (loaded lazily HERE, so the hub/delegate seams
 * carry no import edge of their own). `routeId` is the resolver's already-canonical route id, so it
 * is recorded as-is through `touchFocus`: resolving it again would fetch the route listing a second
 * time on every delegation. A fault is REPORTED, never thrown.
 */
async function _noteRouteTouch(routeId, callerSessionId) {
  const id = typeof routeId === 'string' ? routeId.trim() : '';
  if (!id || !callerSessionId) return;
  try {
    require('../../memory/fact-tool').factStore().touchFocus(callerSessionId, { kind: 'route', id }, Date.now());
  } catch (error) {
    // REPORT: a focus-record fault is never a tool failure — the launch is unaffected.
    require('../../lib/error-sink').report('mcp-server', 'touch-route-focus', error);
  }
}

// The measured rung's ONE store read, bound to this process's brain handle
// HERE (the resolver stays brain-free, so a call with no `routing_job` never touches the store).
// `listRoutingNotes` is the cheapest existing routing read -- one indexed query. Both resolutions of a
// single call (the first, and the identity-verify re-resolution) must share it, or they would fold
// different champions.
function _measuredRungDeps() {
  return {
    listActiveNotes: (opts) => require('../../memory/routing-rules-store')
      .createRoutingNotes({ brain: require('../../brain') }).listRoutingNotes(opts),
  };
}

async function runDelegateImplementation(name, args, callerSessionId = '') {
  const execution = S.normalizeWorkerExecutionOptions(args);
  const parentAgentSessionId = S.resolveDelegateParentAgentSessionId(
    args.parent_agent_session_id,
    Object.prototype.hasOwnProperty.call(args, 'parent_agent_session_id'),
  );
  // The lead's stored picks (session, then agent default) decide a call that names no model.
  // Per-task-class delegate default: the call's own task class rides along, so the two
  // class-scoped rungs (session:<id>:<class> > default:<agent>:<class>) fold above the bare ones.
  // The class is read off the RAW card here only as the ladder key -- the card itself is validated
  // later by normalizeTaskCard, whose ordering (and its task_invalid refusal) is unchanged; a class
  // outside the enum is ignored by the store rather than reinterpreted as a scope key.
  const rawTaskCard = args.task && typeof args.task === 'object' && !Array.isArray(args.task) ? args.task : null;
  const prefs = await S.readLeadDelegatePrefs({
    db: require('../../brain').getDb(), agent: execution.agent, parentAgentSessionId,
    lookupParent: S.ctmContextClient.delegateParent, timeoutMs: args.timeout_ms || 5000,
    needSession: !(args.route || args.model),
    taskClass: rawTaskCard ? rawTaskCard.class : undefined,
  });
  // Only a routed answer needs the route listing and identity tier; a native answer never reaches CTM.
  // The stored LADDER is keyed by the LEAD's agent (prefs.agent -- an OpenCode
  // lead reads default:opencode), while the worker HARNESS stays execution.agent (claude|codex).
  // The dsh bottom rung `inherit-lead`
  // resolves to the LEAD's own routed pair, which the ordinary routed path then VALIDATES against
  // this listing -- so it needs the listing and identity tier exactly like a stored routed pick.
  const FOLDED_ROUTED_LANES = ['routed', 'inherit-lead'];
  const routed = Boolean(args.route || args.model) || FOLDED_ROUTED_LANES.includes(S.foldDelegateLadder(prefs, prefs.agent).effective.lane);
  const { providers, registryModels } = routed
    ? await S.ctmContextClient.listWorkerRoutes({ timeoutMs: args.timeout_ms || 5000 })
    : { providers: [], registryModels: [] };
  const listing = S.buildWorkerRoutesResult({ providers, registryModels, defaultPref: prefs.default });
  // A phrase in `model` now resolves through the
  // identity tier when the legacy tiers miss -- best-effort ctx,
  // never blocks delegation when the brain/identity read fails.
  // A call that names no route/model resolves the lead's STORED
  // pick -- so this machine's OWN origin-reachability verdicts ride the ctx, letting the
  // resolver refuse a stored pick whose gateway this box cannot reach BEFORE any launch
  // work (instead of CTM dying later as a raw 503 upstream_unready). Fetched in parallel
  // with the identity ctx, over loopback, best-effort (null on any failure = no gate).
  // Explicit route/model calls take the earlier path and never fetch availability.
  const storedPick = !(args.route || args.model);
  let identityCtx = null;
  if (routed) {
    const [builtCtx, availability] = await Promise.all([
      buildIdentityResolutionCtx(require('../../brain'), { admissionTimeoutMs: args.timeout_ms || 5000 }),
      storedPick ? S.ctmContextClient.modelAvailability({ timeoutMs: args.timeout_ms || 5000 }) : Promise.resolve(null),
    ]);
    // routeHealthRefusal guards circuitFor/admissionFor with typeof === 'function', so a
    // `{ availability }` ctx (brain unavailable) is safe -- a missing identityCtx must
    // never silently drop the origin gate.
    identityCtx = builtCtx ? { ...builtCtx, availability } : (availability ? { availability } : null);
  }
  const normalizedArgs = { ...args, agent: execution.agent };
  let resolved = S.resolveDelegateArgs(normalizedArgs, listing, registryModels, identityCtx, prefs, _measuredRungDeps());
  if (!resolved.ok) throw S.delegateArgsError(resolved.code, resolved);
  // Normalize the task card BEFORE any CTM call. An invalid
  // card throws `task_invalid` (with `detail` naming the field) and launches nothing; an
  // absent card is the profile default (review -> explore, else implement), never an error.
  const task = S.normalizeTaskCard(args.task, { workerProfile: execution.workerProfile });
  const routeReason = typeof args.route_reason === 'string' ? args.route_reason.slice(0, 200) : '';
  // A native answer launches nothing -- the lead's own vendor tool spawns the helper.
  // The selection-only shape (state fields + resolved
  // agent/harness/profile) is owned beside the schema it must satisfy.
  if (resolved.lane === 'native') {
    const selection = S.checkNativeDelegateSelection({ launch: prefs.nativeSubagentLaunch, resolved, agent: execution.agent, effort: args.effort });
    if (!selection.ok) throw S.nativeSelectionRefusalError(selection.refusal);
    return S.buildNativeDelegateResult(resolved, execution, args.effort, selection.constraints);
  }
  const { resolved: verifiedResolved, identityVerified } = await _maybeVerifyChosenIdentity(require('../../brain'), resolved, identityCtx, normalizedArgs, listing, registryModels, prefs);
  resolved = verifiedResolved;
  const { route, model } = resolved;
  // Remember the route this session runs, so a later prompt sees a route-down fact
  // without naming it. ROUTED path only (the native lane returned above); TOUCH ONLY: no blocking.
  await _noteRouteTouch(route, callerSessionId);
  // A due probe passed the gate -- this delegation is the half-open trial; reserve the probe so a
  // second lead in the same window is refused with the advanced retry time.
  if (resolved.probe_due === true) {
    try { require('../../llm/provider-health-state').reserveProviderModelCircuitProbe(route, model, { brain: require('../../brain') }); }
    catch { /* expected: the probe reservation is advisory -- a KV write failure must not block the launch */ }
  }
  // An explicit effort wins over the pick's stored effort; the routed worker CLI stops at xhigh.
  const effort = args.effort || resolved.effort || undefined;
  if (effort === 'max') {
    const err = new Error('effort: "max" is only available to native sub-agents; a routed worker accepts low, medium, high or xhigh');
    err.code = 'effort_invalid';
    throw err;
  }
  // An explicit
  // route/model that DIFFERS from the lead's champion (the folded stored pick) launches only with a basis
  // CTM can verify, so Memda hands CTM the champion and whether it is servable right now. The gate itself
  // lives in CTM (lib/session-create/delegate-override-basis.js) because the owner-evidence reader is CTM's.
  // These four fields ride the EXPLICIT path only -- a champion call sends none of them, and CTM would have
  // nothing to compare anyway. The champion is already on the decision record (delegate-router.js).
  const champion = resolved.route_decision && resolved.route_decision.champion ? resolved.route_decision.champion : null;
  const championFields = resolved.source === 'explicit' ? {
    champion_route: (champion && champion.route) || '',
    champion_model: (champion && champion.model) || '',
    // False when the champion's route is unhealthy/unreachable, or the champion is native and this
    // lead cannot go native (its own launch pin conflicts) -- then the override IS the champion's remedy.
    // `launch_cli_unavailable` (a missing worker CLI) is CTM's own launch-time refusal and is not claimed here.
    champion_servable: require('../../llm/worker-delegate-args').championServable({
      champion,
      identityCtx,
      nativeRefused: S.checkNativeDelegateSelection({
        launch: prefs.nativeSubagentLaunch, resolved: { model: (champion && champion.model) || '' }, agent: execution.agent, effort: args.effort,
      }).ok === false,
    }),
    // The owner's verbatim words, forwarded unread (CTM attests them); capped at the one MAX_QUOTE_CHARS.
    owner_words: typeof args.owner_words === 'string' ? args.owner_words.slice(0, 2000) : '',
  } : {};
  let result;
  try {
    result = await S.ctmContextClient.delegateWorker({
      brief_path: args.brief_path,
      cwd: args.cwd,
      route,
      model,
      agent: execution.agent,
      harness: execution.harness,
      worker_profile: execution.workerProfile,
      parent_agent_session_id: parentAgentSessionId,
      // The external-lead evidence (caller_lead) and the unidentified marker, only
      // when present and valid on the call -- a call without them keeps the earlier body exactly.
      ...callerLeadForwardFields(args),
      // The lead's own tool-call id, injected by the stdio proxy from _meta --
      // the exact correlation key CTM persists in delegationInvocations[0].callerToolUseId.
      ...(typeof args.caller_tool_use_id === 'string' ? { caller_tool_use_id: args.caller_tool_use_id } : {}),
      allowed_tools: args.allowed_tools,
      max_turns: args.max_turns,
      title: args.title,
      mcp_servers: args.mcp_servers,
      inherit_user_settings: args.inherit_user_settings,
      // The lead's opt-in browser passthrough; forwarded only when the lead set it,
      // so a call without it keeps the earlier delegate body byte-for-byte.
      ...(args.browser === true ? { browser: true } : {}),
      ...(Array.isArray(args.browser_origins) && args.browser_origins.length ? { browser_origins: args.browser_origins } : {}),
      effort,
      // The explicit body gains the validated card and the override reason;
      // CTM reads body.task / body.route_reason and stores launch_json.task.
      task,
      route_reason: routeReason,
      route_source: resolved.source, // CTM stores launch_json.routeDecision.source
      ...championFields, // champion_route/champion_model/champion_servable/owner_words (explicit only)
    }, { timeoutMs: args.timeout_ms || 30000 });
  } catch (err) {
    // A 503 route_throttled's hold fields (err.body) must
    // reach the lead -- the generic catch below only renders `err.message`. A refused
    // brief likewise keeps missing[]/placeholders[] so the lead can fix it.
    if (err && err.code === 'route_throttled') throw S.routeThrottledError(err.body);
    if (err && (err.code === 'proxy_unready' || err.code === 'route_registry_unavailable') && err.body && err.body.hold) throw S.proxyHoldError(err.code, err.body);
    if (err && (err.code === 'brief_references_missing_paths' || err.code === 'brief_placeholder_unknown')) throw S.briefRefusalError(err);
    // CTM's 409 override_unbased keeps its code, message and champion on the
    // tool error, the same JSON-body-in-message idiom S.briefRefusalError uses above.
    if (err && err.code === 'override_unbased') throw require('../../llm/worker-delegate-args').overrideUnbasedError(err);
    throw err;
  }
  if (result && typeof result === 'object') {
    if (typeof result.harness !== 'string' || !result.harness) result.harness = execution.harness;
    if (typeof result.worker_profile !== 'string' || !result.worker_profile) result.worker_profile = execution.workerProfile;
    result.lane = 'routed';
    result.source = resolved.source;
    // The normalized card rides the result beside lane/source, so the
    // helper-rules hook can put task_class/size/risk on the outcome row without re-reading.
    result.task = task;
    // An accepted launch is worker_started, and the worker's
    // context boundary is the self-contained brief. Process start is never task completion --
    // the lead still owns wait/review, so no completion field is ever invented here.
    result.execution_state = 'worker_started';
    result.context_transport = 'brief';
    // One decisions row per routed launch, fire-and-forget -- a brain outage never fails the launch.
    result.route_decision = S.emitRouteDecision({ brainWrite: S.brainWrite, readDb: () => require('../../brain').getDb(), decision: resolved.route_decision, workerId: result.ctm_session_id, taskClass: task.class, agent: execution.agent, harness: execution.harness });
  }
  // Pass identity_id/chosen.reason/offers
  // through onto the delegate result when the resolver's identity tier
  // produced them.
  if (resolved.identity_id) result.identity_id = resolved.identity_id;
  if (resolved.chosen && resolved.chosen.reason) result.chosen_reason = resolved.chosen.reason;
  if (Array.isArray(resolved.offers) && resolved.offers.length) result.offers = resolved.offers;
  // Only set when the chosen row was
  // actually eligible for the delegation-time verify step (grammar +
  // below VERIFY_CONFIDENCE_BELOW) -- undefined (never written) for a
  // high-confidence or non-identity match, matching the test plan's
  // "delegate with a 1.0 row never calls it" case.
  if (typeof identityVerified === 'boolean') result.identity_verified = identityVerified;
  S.recordLeadToolCall({ agentSessionId: args.parent_agent_session_id, tool: name, args, result, at: Date.now() });
  return result;
}

// The `artifacts` / `own_session_artifacts` / `own_session_results` section of a session search,
// lifted unchanged from whichever pool result carries it. The section comes FIRST (before `results`)
// so the serialized tool text opens with the documents the sessions touched, then the caller's own
// session's artifacts, then the caller's own session-message hits, then the pool-wide hits.
function sessionArtifactSection(ctmResults) {
  const ownArtifacts = Array.isArray(ctmResults && ctmResults.own_session_artifacts)
    ? ctmResults.own_session_artifacts : [];
  const ownResults = Array.isArray(ctmResults && ctmResults.own_session_results)
    ? ctmResults.own_session_results : [];
  return {
    artifacts: Array.isArray(ctmResults && ctmResults.artifacts) ? ctmResults.artifacts : [],
    ...(ownArtifacts.length ? { own_session_artifacts: ownArtifacts } : {}),
    ...(ownResults.length ? { own_session_results: ownResults } : {}),
  };
}

// The local CTM pool search both search modes read from. `prefer_db: false` keeps its meaning — no
// database read — and answers the same skipped envelope the content path has always returned.
function sessionSearchPoolResult({ query, limit, args, context }) {
  return args.prefer_db === false
    ? { ok: false, results: [], skipped: true, reason: 'prefer_db_false', machines: [] }
    : S.sessionPool.searchSessionsAcrossPool({ query, limit, args, context });
}

// The artifact leg of a query, run with the SAME caller resolution (`searchSessionsAcrossPool` ->
// `callerLandingSessionId`) and the SAME flag the content mode uses.
async function artifactLeg({ query, limit, args, context }) {
  return sessionArtifactSection(await sessionSearchPoolResult({ query, limit, args, context }));
}

// `memda_search_sessions({ by: 'title' })`: the pool's title ranking, PLUS the pool artifact legs, in
// parallel. The title branch used to return before the artifact legs ran, so the one mode the incident
// used was the only mode that answered without them.
async function titleSearchWithArtifacts({ query, limit, args, context }) {
  const [title, artifacts] = await Promise.all([
    S.sessionTitleSearch.searchSessionsByTitle({ query, limit }),
    artifactLeg({ query, limit, args, context }),
  ]);
  return { ...title, ...artifacts };
}

async function executeTool(name, args = {}, context = {}) {
  if (!S.MCP_TOOL_NAMES.has(name)) return null;
  const homeTool = context.__populationLocal ? { handled: false } : await S.populationReadthrough.basicToolPrelude(name, args, () => executeTool(name, args, { ...context, __populationLocal: true })); // The local dispatch is the home-refusal fallback; the marker stops re-entry
  if (homeTool.handled) return homeTool.result;
  const voiceResult = await S.writingTools.execute(name, args, context); if (voiceResult !== undefined) return voiceResult;
  const familyResult = dispatchFamilyTool(name, args, context); // The program / session-ask / owner-question thin rows live in the module-level helper
  if (familyResult !== undefined) return familyResult;
  switch (name) { case 'memda_github_accounts': case 'memda_github_read': case 'memda_github_search': return S.githubMcpTools.execute(name, args, context, S.GITHUB_MCP_DEPS); // the three read-only GitHub tools — one thin row, behaviour in github/tools.js
    case 'memda_route_query': {
      return routeWall.routeMemdaQuery(args.query, { context: args.context });
    }
    case 'memda_lookup_context': {
      if (envFlag.canOffloadMcpLookupToWorker()) {
        try {
          return await require('../../lib/runtime-worker-pool').requestRuntimeWorker(
            'mcp.lookupMemdaContext',
            { args },
            {
              heavy: true,
              criticality: 'interactive',
              poolName: 'foreground',
              timeoutMs: Number(args?.timeout_ms) || 45000,
            }
          );
        } catch (err) {
          console.warn(`[mcp] memda_lookup_context worker failed; returning degraded context: ${err.message}`);
          return buildDegradedLookupContext(args, err);
        }
      }
      return evidenceFrom.lookupMemdaContext(args);
    }
    case 'memda_context_hint': {
      const query = String(args?.query || '').trim();
      const route = routeWall.routeMemdaQuery(query, { context: args?.context });
      const mustUseMemda = Boolean(route.should_use_memda || args?.force_memory);
      if (mustUseMemda && envFlag.canOffloadMcpLookupToWorker()) {
        try {
          return await require('../../lib/runtime-worker-pool').requestRuntimeWorker(
            'mcp.executeTool',
            { name, args },
            {
              heavy: true,
              criticality: 'interactive',
              poolName: 'foreground',
              timeoutMs: Number(args?.timeout_ms) || DEFAULT_MCP_SEARCH_TIMEOUT_MS,
            }
          );
        } catch (err) {
          console.warn(`[mcp] memda_context_hint worker failed; returning degraded context: ${err.message}`);
          return buildDegradedContextHint(args, err, { route });
        }
      }
      return evidenceFrom.buildContextHint(args, context);
    }
    case 'memda_user_profile': {
      const workerResult = await maybeRunMcpToolInWorker('memda_user_profile', args, {
        timeoutMs: Number(args?.timeout_ms) || DEFAULT_MCP_PROFILE_TIMEOUT_MS,
        criticality: 'interactive',
        fallbackLocal: false,
      });
      if (workerResult) return workerResult;
      return evidenceFrom.buildUserProfile(args);
    }
    case 'memda_postflight_check': {
      return evidenceFrom.buildPostflightCheck(args);
    }
    // The landing-queue tools. Thin shapers over ctm-context-client; the caller
    // identity (`session`) defaults to the stdio proxy's injected parent_agent_session_id.
    case 'memda_landing_status': {
      return S.executeLandingStatus(S.ctmContextClient, args, context);
    }
    case 'memda_landing_submit': {
      return S.executeLandingSubmit(S.ctmContextClient, args, context);
    }
    case 'memda_landing_wait': {
      return S.executeLandingWait(S.ctmContextClient, args, context);
    }
    case 'memda_landing_conflicts': {
      return S.executeLandingConflicts(S.ctmContextClient, args, context);
    }
    case 'memda_landing_owner_merge': {
      return S.executeLandingOwnerMerge(S.ctmContextClient, args, context);
    }
    // The three simple memory tools share ONE thin row — the
    // behaviour (identity -> live CTM scope -> brain) lives in lib/agent-memory-tools.js.
    case 'memda_memory_recall': case 'memda_memory_read': case 'memda_memory_record':
      return _runAgentMemoryTool(name, args, context);
    // The `hub_*` tools
    // run an op on ANOTHER machine in this pool (normally the hub Mac driving this session) over the
    // local CTM hub-bridge lane. The caller identity is the landing tools' one; CTM owns every
    // refusal code, and memory/hub-bridge-client.js owns the tool -> op mapping.
    case 'hub_session_read':
    case 'hub_read_file':
    case 'hub_list':
    case 'hub_exec':
    // The typed state read rides the same lane and HUB_TOOL_OPS table — a read-tier op with `{}` args, so no switch body of its own.
    case 'hub_machine_state':
    // The two
    // browser MCP tools ride the SAME lane and the SAME mapping table (HUB_TOOL_OPS) — no new
    // switch body, so mcp-server.js's file-size ceiling is untouched.
    case 'hub_mcp_list_tools':
    case 'hub_mcp_call':
      return S.hubBridgeClient.runHubTool(name, args, S.callerLandingSessionId(args, context), { facts: require('../../memory/fact-tool').factStore() }); // Injected store via factStore() (ensures v1 registrations; no import edge from hub-bridge-client); reuses `facts`.
    // The same lane and the
    // same caller identity, but its own client entry — CTM's box driver owns the chunk loop,
    // so this is a route, not a HUB_TOOL_OPS row.
    case 'hub_put_file':
      return S.hubBridgeClient.putHubFile(args, S.callerLandingSessionId(args, context));
    case 'search_memories': {
      const workerResult = await maybeRunMcpToolInWorker('search_memories', args, {
        timeoutMs: Number(args?.timeout_ms) || DEFAULT_MCP_SEARCH_TIMEOUT_MS,
        criticality: 'interactive',
        fallbackLocal: false,
      });
      if (workerResult) {
        if (!workerResult?.source?.readThrough) S.scheduleMemoryRecall(workerResult.results, { toolName: 'search_memories', logger: console });
        return workerResult;
      }
      const limit = args.limit || 20;
      const authoredBy = S.normalizeAuthoredBy(args.authored_by); // post-retrieval filter, over-fetch then trim
      const filters = {
        source: args.source,
        memory_type: args.memory_type,
        since: args.since,
        until: args.until,
      };
      const hasFilters = Object.values(filters).some(Boolean);
      // Person-aware recall: if the query references a person, expand the search to
      // their aliases / email / @handle so messages that reference them indirectly
      // still match (full-name-only search misses email/handle mentions).
      let personTerms;
      let resolvedPerson = '';
      try {
        const inferred = evidenceFrom.inferEntityName(args.query);
        if (inferred) {
          const ident = S.brain.resolvePersonIdentities(inferred);
          if (ident && Array.isArray(ident.terms) && ident.terms.length > 1) {
            personTerms = ident.terms;
            resolvedPerson = ident.canonical;
          }
        }
      } catch { /* expected: person-identity inference for the query — resolvePersonIdentities throws when the people/identity tables are absent or the FTS query rejects the inferred name; the search proceeds with the raw query and no personTerms expansion */ }
      const memorySearch = await evidenceFrom.searchMemdaMemories({
        query: args.query,
        limit: S.fetchLimitFor(authoredBy, limit),
        filters,
        hybrid: !hasFilters,
        terms: personTerms,
      });
      const results = S.filterByAuthor(memorySearch.results.map(evidenceFrom.formatMemoryResult), authoredBy, limit);
      const out = {
        results,
        filters_applied: Object.fromEntries(Object.entries(filters).filter(([, value]) => Boolean(value))),
        vector_search_used: memorySearch.vector_search_used,
        source: memorySearch.source,
        warnings: memorySearch.source.ok ? [] : [memorySearch.source],
      };
      if (authoredBy !== 'any') out.authored_by = authoredBy;
      // plugin-source coverage and gaps ride the same result envelope.
      if (Object.keys(memorySearch.pluginSources || {}).length) out.sources_plugins = memorySearch.pluginSources;
      for (const gap of memorySearch.pluginGaps || []) out.warnings.push(`${gap.code}:${gap.provider}`);
      if (resolvedPerson) out.resolved_person = resolvedPerson;
      if (!memorySearch.source?.readThrough) S.scheduleMemoryRecall(memorySearch.results, { toolName: 'search_memories', logger: console }); // A home-served search is accounted for at the home, not here
      // Empty stored memory is NOT a dead end — steer the caller to escalate to
      // live sources / the full chat pipeline rather than declining.
      if (memorySearch.source.ok && results.length === 0) {
        out.hint = 'No stored memory matched. The brain may not have ingested this yet — this does NOT mean no history exists.';
        out.next_steps = [
          'Call ask_memda with the original request — it can search LIVE Slack / Gmail / Calendar and compose the reply.',
          'For iMessage/text history, call memda_imessage_search (reads the local Messages mirror, not a live source).',
          ...(evidenceFrom.inferEntityName(args.query) ? ["Call list_people / entity_search to resolve the person's email or @handle, then search those."] : []),
          'If this is a write/compose request, draft it with [placeholders] for any unknowns instead of declining.',
          ...require('../../lib/plugin-search-fanout').pluginEmptyHints(memorySearch.pluginSources),
        ];
      }
      return memorySearch.coverage ? { ...out, coverage: memorySearch.coverage } : out; // Carry the partial coverage through the shaper
    }
    case 'remember': {
      const result = await S.brainWrite('insertKnowledge', {
        category: S.normalizeKnowledgeCategory(args.category || 'fact'),
        subject: args.subject,
        predicate: args.predicate,
        object: args.object,
      });
      return { stored: true, id: result.id };
    }
    case 'list_people': {
      const people = S.brain.listPeople({ relationship: args.relationship, limit: args.limit || 50 });
      return { people: people.map(p => ({ id: p.id, name: p.name, relationship: p.relationship, notes: p.notes })) };
    }
    case 'get_brief': {
      const stats = S.brain.getBrainStats();
      const recent = S.brain.listMemories({ limit: 5 });
      const questions = S.brain.listQuestions({ status: 'pending', limit: 5 });
      const summary = S.brain.getDailySummary(new Date().toISOString().split('T')[0]);
      return {
        owner: S.brain.getOwnerName(),
        stats,
        recent_memories: recent.map(m => ({ source: m.source, content: m.content.slice(0, 200), timestamp: m.timestamp })),
        pending_questions: questions.map(q => ({ id: q.id, question: q.question })),
        daily_summary: summary ? summary.summary : null,
      };
    }
    case 'ask_memda': {
      const timeoutMs = evidenceFrom.clampMilliseconds(
        args.timeout_ms || process.env.MEMDA_MCP_ASK_TIMEOUT_MS,
        DEFAULT_MCP_ASK_TIMEOUT_MS,
        MAX_MCP_ASK_TIMEOUT_MS
      );
      const workerArgs = { ...args, timeout_ms: timeoutMs };
      try {
        const workerResult = await maybeRunMcpToolInWorker('ask_memda', workerArgs, {
          poolName: 'foreground',
          timeoutMs: Math.min(MAX_MCP_ASK_TIMEOUT_MS + 15000, timeoutMs + 15000),
          criticality: 'interactive',
          fallbackLocal: false,
        });
        if (workerResult) return workerResult;
      } catch (err) {
        if (err?.code === 'MEMDA_RESOURCE_DEFERRED') {
          return {
            ok: false,
            code: 'memda_ask_deferred',
            reply: 'Memda chat is temporarily deferred by resource pressure. Retry after the suggested delay.',
            error: err.message,
            reason: String(err.reason || 'resource-deferred'),
            retry_after_ms: Math.max(1, Number(err.retryAfterMs) || 1000),
          };
        }
        return {
          ok: false,
          code: 'memda_ask_memda_timeout',
          reply: 'Memda chat did not finish within the MCP worker budget. Narrow the request or use memda_lookup_context/search_memories first, then retry.',
          error: err.message,
          timeout_ms: timeoutMs,
        };
      }
      const { chat } = require('../../chat');
      const result = await chat(args.question, {
        channel: 'mcp',
        session_id: 'mcp-session',
        timeoutMs,
        finalizationTimeoutMs: Math.min(120000, Math.max(30000, Math.ceil(timeoutMs * 0.5))),
      });
      return { reply: result.reply, model: result.model, timeout_ms: timeoutMs };
    }
    case 'entity_search': {
      const results = [];
      if (args.name) {
        const exact = S.brain.findEntity(args.name);
        if (exact) results.push(exact);
        if (results.length === 0) {
          const fuzzy = S.brain.findEntityFuzzy(args.name);
          if (fuzzy) results.push(fuzzy);
        }
      }
      if (results.length === 0) {
        const all = S.brain.listEntities({ entity_type: args.type, limit: args.limit || 20 });
        if (args.name) {
          const lower = args.name.toLowerCase();
          results.push(...all.filter(e => e.canonical_name.toLowerCase().includes(lower)));
        } else {
          results.push(...all);
        }
      }
      return { entities: results.map(e => ({ id: e.id, name: e.canonical_name, type: e.entity_type, aliases: e.aliases })) };
    }
    case 'entity_graph': {
      const entity = S.brain.findEntity(args.entity_name) || S.brain.findEntityFuzzy(args.entity_name);
      if (!entity) return { error: `Entity "${args.entity_name}" not found` };
      const depth = Math.min(args.depth || 2, 4);
      const graph = require('../../lib/entity-graph-frontier').withFrontier(S.brain, S.brain.getEntityGraph(entity.id, depth), depth); // depth/frontier_count/dangling_count, net-zero in the frozen file
      return { entity: entity.canonical_name, ...graph };
    }
    case 'knowledge_timeline': {
      const timeline = S.brain.getKnowledgeTimeline(args.subject, { since: args.since, until: args.until, limit: args.limit });
      return { subject: args.subject, timeline: timeline.map(k => ({ predicate: k.predicate, object: k.object, valid_from: k.valid_from, valid_to: k.valid_to, status: k.status, confidence: k.confidence })) };
    }
    case 'knowledge_query': {
      const limit = Math.min(100, Math.max(1, Number(args.limit) || 20));
      const status = args.status || 'active';
      const query = String(args.query || '').trim();
      const entries = query
        ? await S.brain.searchKnowledge({ query, categories: args.category ? [args.category] : null, status, asOf: args.as_of, limit })
        : S.brain.findKnowledge({ subject: args.subject, category: args.category, status, as_of: args.as_of, limit });
      return { entries: entries.map(k => ({ id: k.id, category: k.category, subject: k.subject, predicate: k.predicate, object: k.object, confidence: k.confidence, times_confirmed: k.times_confirmed, valid_from: k.valid_from, valid_to: k.valid_to, ...(k.score === undefined ? {} : { score: k.score }) })) };
    }
    case 'brain_stats': {
      const stats = { ...S.brain.getBrainStats(), knowledge: S.brain.getKnowledgeStats() }; // the knowledge figures scan the active set: served here and by the digest, never per chat turn
      let entityCount = 0, embeddingCount = 0;
      try { entityCount = S.brain.listEntities({ limit: 1 }).length > 0 ? S.brain.getDb().prepare('SELECT COUNT(*) as c FROM entities').get().c : 0; } catch { /* expected: entities COUNT for brain_stats — the entities table is absent on a brain that never ran entity extraction; the response reports entity_count:0 */ }
      try { embeddingCount = S.brain.getDb().prepare("SELECT COUNT(*) as c FROM embedding_map").get().c; } catch { /* expected: embedding_map COUNT for brain_stats — the table is absent until embeddings are first enabled; the response reports embedding_count:0 */ }
      let pairRepairs = null;
      let compactionStats = null;
      let turnEngineStats = null;
      try {
        pairRepairs = require('../../conversation/turn-context').getContextValidationStats().memda_pair_repairs;
      } catch { /* expected: turn-context validation stats — the module loads lazily and throws if its optional deps are absent in a slim install; the response reports memda_pair_repairs:null */ }
      try { compactionStats = require('../../coding/compaction-service').getCompactionStats(); } catch { /* expected: compaction-service stats — the service is not constructed until the first coding session; the compaction fields are simply absent from the response */ }
      try { turnEngineStats = require('../../runtime/turn-engine').getTurnEngineStats(); } catch { /* expected: turn-engine stats — the engine is not constructed until the first turn; the turn-engine fields are simply absent from the response */ }
      return {
        ...stats,
        entity_count: entityCount,
        embedding_count: embeddingCount,
        storage_risk: S.brain.getStorageRisk?.() || null,
        memda_pair_repairs: pairRepairs,
        ...(compactionStats || {}),
        ...(turnEngineStats || {}),
        session_context_pages: S.getSessionPageMetrics(),
      };
    }
    case 'memda_memory_status': {
      const apiSnapshot = S.getApiSnapshot();
      const brainSnapshot = apiSnapshot.value?.brain || null;
      return {
        ok: true, memory: require('../../lib/agent-memory-runtime').snapshot(), // the boot-frozen loaded-capability report — the SAME snapshot object, never configured per request
        stats: brainSnapshot?.stats || {},
        storage_risk: null,
        snapshot: {
          published_at: apiSnapshot.value?.published_at || null,
          age_ms: apiSnapshot.age_ms,
          degraded: apiSnapshot.degraded,
          last_error: apiSnapshot.last_error,
        },
        ctm_db: {
          available: null,
          schema_ok: null,
          reason: 'not_probed_by_control_plane_snapshot',
        },
        resources: {
          static: S.MCP_RESOURCES.map((resource) => resource.uri),
          templates: S.MCP_RESOURCE_TEMPLATES.map((template) => template.uriTemplate),
        },
        source_adapters: S.sourceRegistry.list().map(formatSource.formatSourceAdapter),
        diary_count: null,
        live_capabilities: {
          status: 'not_probed_by_control_plane_snapshot',
        },
        permissionAuthority: S.defaultArtifactAuthority.publicDescriptor(),
        artifactAuthority: S.defaultArtifactAuthority.readinessSnapshot(),
        permissionReplies: S.getPermissionReplyStats(),
        tools: S.MCP_TOOLS.filter((tool) => tool.name.startsWith('memda_')).map((tool) => tool.name), population: S.populationReadthrough.populationStatus(), // One status call answers "what is this box seeing?" (in-process state + local brain_vv; never dials)
      };
    }
    case 'memda_live_capabilities': return require('../../runtime/gmail-remedy').attachGmailRemedy(S.getLiveCapabilities({ lane: args.lane || 'chat', brain: S.brain })); // The module attaches gmail.remedy when live Gmail is off (bounded pool read inside); the `connections` record decides "connected"
    case 'memda_slack_read_permalink': {
      return require('../../lib/slack-context').readSlackPermalinkContext(args.url, { before: args.before, after: args.after, before_ts: args.before_ts, after_ts: args.after_ts }, context.slackReadOptions); // Anchor + thread + channel window (net-zero in this file)
    }
    case 'memda_slack_read_thread': {
      return require('../../lib/slack-context').readSlackThread(args, context.slackReadOptions);
    }
    case 'memda_slack_search': {
      return require('../../lib/slack-search').searchSlack(args, context.slackReadOptions);
    }
    case 'memda_imessage_search': {
      return require('../../lib/imessage-read').searchIMessages(args, context.imessageReadOptions);
    }
    case 'memda_imessage_read_chat': {
      return require('../../lib/imessage-read').readIMessageChat(args, context.imessageReadOptions);
    }
    case 'memda_imessage_list_chats': return require('../../lib/imessage-read').listIMessageChats(args, context.imessageReadOptions);
    case 'memda_mail_search': case 'memda_mail_read': return require('../../runtime/mcp-mail-tools').executeMailTool(name, args, context); // The two MCP Gmail read tools — behaviour (the local mail code paths + the one no-account remedy) lives in runtime/mcp-mail-tools.js, required lazily so the contract's import graph does not grow.
    case 'memda_ctm_context': {
      return S.ctmOperationalContext.lookupCtmOperationalContext(args);
    }
    case 'memda_ctm_remote_access_status': {
      const status = await S.ctmContextClient.getRemoteAccessStatus({}, {
        timeoutMs: args.timeout_ms || 6000,
        cooldownMs: args.cooldown_ms || 0,
      });
      return {
        ok: !status.reason,
        source: status.source || 'ctm-api',
        reason: status.reason || '',
        api_transport: status.api_transport || null,
        remote_access: status.reason ? null : S.ctmOperationalContext.summarizeRemoteAccess(status),
      };
    }
    case 'memda_list_worker_routes': {
      const execution = S.normalizeWorkerExecutionOptions({ agent: args.agent, harness: args.harness });
      const { providers, registryModels } = await S.ctmContextClient.listWorkerRoutes({
        timeoutMs: args.timeout_ms || 30000,
      });
      const result = S.buildWorkerRoutesResult({ providers, registryModels, defaultPref: S.delegatePrefStore.getDelegatePref(require('../../brain').getDb(), `default:${execution.agent}`) });
      // identity_id + a real circuit-based
      // health on every route, plus the grouped `identities` summary list.
      const brainApi = require('../../brain');
      const { identities } = annotateWorkerRoutesWithIdentity(result.routes, brainApi);
      result.identities = identities;
      // Merge admission state onto the routes this listing
      // already built -- a throttled/at-capacity alias shows health:'throttled' (every other
      // route keeps its existing health value). Best-effort: an admission-endpoint failure
      // (CTM down, network) must not break this otherwise-working listing -- it just means
      // no route ever shows 'throttled' this call.
      let admissionSnapshot = null;
      try {
        admissionSnapshot = await S.ctmContextClient.delegateAdmission({ timeoutMs: args.timeout_ms || 5000 });
        S.applyAdmissionHealth(result.routes, admissionSnapshot);
      } catch { /* expected: admission is an advisory overlay on top of the route listing -- a fetch failure leaves health as already computed, never blocks the response */ }
      if (typeof args.query === 'string' && args.query.trim()) {
        const identityCtx = await buildIdentityResolutionCtx(brainApi, { admissionTimeoutMs: args.timeout_ms || 5000 });
        result.resolution = S.resolveWorkerModel(args.query, {
          routes: result.routes, registryModels, default: result.default,
          agent: execution.agent,
          ...(identityCtx || {}),
        });
      }
      return result;
    }
    // resolveDelegateArgs is the ONE writer of route/model.
    case 'memda_delegate_implementation': return runDelegateImplementation(name, args, S.callerLandingSessionId(args, context)); // Caller session id for the route touch seam.
    case 'memda_worker_status': case 'memda_worker_wait': {
      // The branching (named worker vs whole-set wait vs the no-identity 400
      // result) and the report-text cap live in worker-mcp-routing.js's resolveWorkerWaitResult.
      const result = await S.resolveWorkerWaitResult(S.ctmContextClient, name, args, S.WORKER_STATUS_REPORT_TEXT_CAP_BYTES);
      S.recordLeadToolCall({ agentSessionId: args.parent_agent_session_id, tool: name, args, result, at: Date.now() });
      return S.projectWorkerWaitResult(result, args); // The hook above kept the full payload; the caller gets the lead view
    }
    case 'memda_stop_worker': {
      const result = await S.resolveWorkerStopResult(S.ctmContextClient, args);
      S.recordLeadToolCall({ agentSessionId: args.parent_agent_session_id, tool: name, args, result, at: Date.now() });
      return result;
    }
    case 'memda_resume_worker': {
      const result = await S.ctmContextClient.resumeWorker(args.ctm_session_id, args.message, {
        timeoutMs: args.timeout_ms || 30000, clientMessageId: args.client_message_id,
        workerProfile: args.worker_profile, extraLeases: args.extra_leases, // The user's explicit word, never the lead's.
        parentAgentSessionId: args.parent_agent_session_id, ...callerLeadForwardOptions(args), // The caller identity, injected by the stdio proxy; + callerLead/externalLeadState for an external lead (dropped when malformed)
        // The same proxy-injected call id, persisted on the new continuation receipt
        // (worker-continuation.js) -- undefined leaves the key out, as parentAgentSessionId does.
        callerToolUseId: args.caller_tool_use_id,
        // The same card on the resume path. Validated here, before the
        // CTM call, and forwarded in the explicit body; a resume without one keeps the profile
        // default and is never an error.
        task: S.normalizeTaskCard(args.task, { workerProfile: args.worker_profile }), ownedPaths: args.owned_paths, // owned_paths: the replacement list
        route_reason: typeof args.route_reason === 'string' ? args.route_reason.slice(0, 200) : '',
      });
      S.recordLeadToolCall({ agentSessionId: args.parent_agent_session_id, tool: name, args, result, at: Date.now() });
      return S.projectWorkerResumeResult(result, { ctmSessionId: args.ctm_session_id });
    }
    case 'memda_list_sources': {
      S.ensureBuiltinSourceAdapters();
      return {
        sources: S.sourceRegistry.list({
          privacyClass: args.privacy_class,
          incremental: args.incremental,
        }).map(formatSource.formatSourceAdapter),
      };
    }
    case 'memda_search_sessions': {
      const limit = evidenceFrom.clampLimit(args.limit, 10, 50); if (args.by === 'title') return titleSearchWithArtifacts({ query: args.query, limit, args, context }); // Titles, pool-wide + the artifact legs
      const ctmResults = await sessionSearchPoolResult({ query: args.query, limit, args, context });
      const memorySearch = args.include_memory === false
        ? {
          results: [],
          source: { searched: false, ok: true, source: 'memda-memory', count: 0, reason: '' },
          vector_search_used: false,
        }
        : await evidenceFrom.searchMemdaMemories({ query: args.query, limit: limit * 4, hybrid: false, plugins: false });
      const memoryResults = memorySearch.results
        .filter(formatSource.isSessionMemory)
        .map((memory, index) => ({ memory, index, triggerMatch: formatSource.sessionMemoryTriggerMatch(memory, args.query) }))
        .sort((a, b) => Number(b.triggerMatch) - Number(a.triggerMatch) || a.index - b.index)
        .slice(0, limit * 2)
        .map(({ memory, triggerMatch }, index) => ({
          ...formatSource.formatSessionMemory(memory),
          source_layer: 'memda-memory',
          match_field: triggerMatch ? 'trigger_hint' : 'content',
          rank: 10000 + index,
        }));
      const ctmSourceLayer = ctmResults.source === 'ctm-api' ? 'ctm-api' : 'ctm-db';
      const dbResults = (ctmResults.results || []).map((result, index) => ({
        ...result,
        source_layer: ctmSourceLayer,
        rank: Number.isFinite(result.rank) ? result.rank : index,
      }));
      const results = S.ctmSessionContext.dedupeItems([...dbResults, ...memoryResults], {
        limit,
        contentFields: ['snippet', 'content'],
        keyPrefix: (item) => `${item.session_id || item.source_id || ''}:${item.role || item.memory_type || ''}`,
      }).map(evidenceFrom.stripRank);
      S.scheduleMemoryRecall(memoryResults, { toolName: 'memda_search_sessions', logger: console });
      return {
        ...sessionArtifactSection(ctmResults),
        results,
        // Which machines this answer heard from (self first when CTM labelled the search,
        // plus the hub when the caller is a box session and the pool fan-out ran).
        machines: Array.isArray(ctmResults.machines) ? ctmResults.machines : [],
        sources: {
          ctm_db: {
            ok: Boolean(ctmResults.ok),
            unavailable: Boolean(ctmResults.unavailable),
            source: ctmResults.source || '',
            backend_source: ctmResults.backend_source || '',
            api_transport: ctmResults.api_transport || null,
            db_path: ctmResults.db_path || '',
            active_source: ctmResults.active_source || '',
            fallback_used: Boolean(ctmResults.fallback_used),
            reason: ctmResults.reason || '',
            count: (ctmResults.results || []).length,
          },
          memda_memory: {
            searched: args.include_memory !== false,
            ok: Boolean(memorySearch.source.ok),
            source: memorySearch.source.source,
            reason: memorySearch.source.reason || '',
            error: memorySearch.source.error || '',
            count: memoryResults.length,
          },
        },
        deduped: true,
      };
    }
    case 'memda_get_session': {
      return S.executeSessionPage(args, context, {
        clampLimit: evidenceFrom.clampLimit,
        ensureBuiltinSourceAdapters: S.ensureBuiltinSourceAdapters,
        assertJsonlPath: formatSource.assertJsonlPath,
        sourceRegistry: S.sourceRegistry,
        collectDirectSessionPage: formatSource.collectDirectSessionPage,
        normalizeByteLimit: S.normalizeByteLimit,
        safeCtmSessionContext: evidenceFrom.safeCtmSessionContext,
        sessionPool: S.sessionPool,
        memorySessionPage: formatSource.memorySessionPage,
        DEFAULT_SESSION_PAGE_BYTES: S.DEFAULT_SESSION_PAGE_BYTES,
      });
    }
    case 'memda_context_pack': {
      if (args.include_raw
          && (!Number.isFinite(Number(args.payload_byte_limit)) || Number(args.payload_byte_limit) <= 0)) {
        throw new Error('payload_byte_limit is required when include_raw=true');
      }
      const resolvedPack = await evidenceFrom.safeCtmContextPack({
        task: args.task || '',
        query: args.query || '',
        session_ids: args.session_ids,
        limit: args.limit || 5,
        token_budget: args.token_budget || 12000,
        mode: args.mode || 'auto',
        include_raw: Boolean(args.include_raw),
        payload_byte_limit: args.payload_byte_limit,
      });
      const memorySummaries = formatSource.contextMemorySummaries({
        session_ids: resolvedPack.selected_session_aliases || resolvedPack.selected_session_ids || args.session_ids,
        query: args.query,
        task: args.task,
        limit: Math.min(100, Number(args.limit || 5) * 8),
      });
      S.scheduleMemoryRecall(memorySummaries, { toolName: 'memda_context_pack', logger: console });
      return S.ctmSessionContext.addMemorySummariesToContextPack(resolvedPack, memorySummaries, {
        token_budget: args.token_budget || 12000,
        mode: args.mode || 'auto',
      });
    }
    case 'memda_diary_write': {
      return formatSource.writeDiaryEntry(args);
    }
    case 'memda_diary_read': {
      const diary = formatSource.readDiaryEntries(args);
      S.scheduleMemoryRecall(diary.entries, { toolName: 'memda_diary_read', logger: console });
      return diary;
    }
    case 'memda_reconnect': {
      const status = formatSource.reconnectBrain();
      return { ok: true, ...status };
    }
    default:
      // A plugin tool that opted into MCP exposure rides the local-tool dispatcher.
      if (require('@memda/shared/plugin-host').getTool(name)?.mcp?.expose) return require('../../tools/local-tools').executeLocalTool(name, args, {});
      return null;
  }
}
exports.mcpPerfLogsEnabled = mcpPerfLogsEnabled;
exports.ensureMcpBrainReadDb = ensureMcpBrainReadDb;
exports.maybeRunMcpToolInWorker = maybeRunMcpToolInWorker;
exports.normalizeMcpWorkerFailure = normalizeMcpWorkerFailure;
exports.buildDegradedLookupContext = buildDegradedLookupContext;
exports.buildDegradedContextHint = buildDegradedContextHint;
exports.buildIdentityResolutionCtx = buildIdentityResolutionCtx;
exports.annotateWorkerRoutesWithIdentity = annotateWorkerRoutesWithIdentity;
exports._setDelegateVerifyLlmCallerForTests = _setDelegateVerifyLlmCallerForTests;
exports._maybeVerifyChosenIdentity = _maybeVerifyChosenIdentity;
exports.validateCallerLead = validateCallerLead;
exports.callerLeadForwardFields = callerLeadForwardFields;
exports.callerLeadForwardOptions = callerLeadForwardOptions;
exports.executeTool = executeTool;
