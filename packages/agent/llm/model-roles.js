'use strict';

// Model management. The ONE place
// that lists the roles, maps every task name to a role, resolves which model a
// call uses, and runs an unattended completion with its ledger row.

// A fourth
// role, `judge`. The voice-eval judge used to map to `background`, so the same model graded its own
// writing; the judge role lets the owner point the grading tasks at a different model without
// a per-task row. It follows `background` by default — brain/model-defaults-follow.js FOLLOWABLE.
const ROLES = Object.freeze(['chat', 'coding', 'background', 'judge']);

// Every task name used anywhere. taskType === feature on the CTM endpoint.
const TASK_ROLE = Object.freeze({
  // Memda unattended work
  'knowledge-extraction': 'background',
  'contradiction-detection': 'background',
  'initiative': 'background',
  'boot-check': 'background',
  'daily-summary': 'background',
  'skill': 'background',
  'journal-polish': 'background',
  // The memory retrieval planner
  // — one bounded background-role call that decides "need memory? + <=3 queries" before an automatic
  // recall. `background`, not `judge`: it is unattended producer work, not a grader. No model is named
  // here; the owner's `background` row is the one truth. A blank row refuses with ROLE_UNSET and
  // the recall falls back to today's lexical search (memory/memory-planner.js).
  'memory-planner': 'background',
  // The per-note verifier — one bounded background-role call that decides which candidate notes the agent
  // would actually use, before the automatic recall renders them. `background`, not `judge`: the judge
  // role GRADES the same injections, so the producer must not be the grader, and the
  // probe ran on the `background` role. No model is named here; the owner may pin
  // `memory-verifier` with its own `model_defaults` row later.
  'memory-verifier': 'background',
  // The prior-work decider — one bounded background-role call that decides whether a bug/feature turn's
  // lookup hits show an earlier attempt at the SAME defect/capability. `background`, like the verifier:
  // unattended producer work, not the judge that grades it. The task names no model; the owner's
  // `background` row is the one truth (memory/prior-work.js).
  'memory-prior-work': 'background',
  // The three
  // GRADING tasks map to the `judge` role, not `background`, so a grader is a different model from
  // the writer/rewriter it scores (the judge gets its own role). A blank judge row still refuses
  // with ROLE_UNSET like any role — there is no read-time fallback.
  'eval-judge': 'judge', // the offline eval grader
  'memory-judge': 'judge', // The sampled offline memory judge (memory/memory-judge.js) — reads a sampled prompt + notes + reply
  // The CROSS-FAMILY
  // memory judge. It scores the same evidence as `memory-judge` but must run on a DIFFERENT model, so
  // the same-family judge cannot flatter the planner. Today `judge` follows `background` (both
  // DeepSeek), so this task is only meaningful once the owner sets its OWN `model_defaults` row
  // (task_type='memory-judge-cross'); the call site SKIPS it — no provider request — while that row is
  // unset or still following another task (memory/memory-judge.js#resolveCrossJudgeModel). Mapping it
  // to `judge` is deliberate; the role is the fallback LABEL only, never an implicit cross model.
  'memory-judge-cross': 'judge',
  'writing-eval': 'background', // REWRITE neutral sentences with the user's own pairs (eval harness) — the rewriter stays on `background`
  'writing-eval-judge': 'judge', // the blind pairwise voice judge — reference messages + two candidates, no rule text, no profile (memory/writing-eval-judge.js)
  'writing-pairs-build': 'background', // neutralize the user's own sentences into neutral→original pairs
  'voice-feedback': 'background', // read the owner's reply to a draft and list the preferences it states
  'writing-profile': 'background', // propose style statements from the user's own pairs and verify them on the other pairs
  // CTM features
  'session-summary': 'background',
  'session-title': 'background',
  'session-analysis': 'background',
  'session-insights': 'background',
  'standup-attention': 'background',
  'permission-wait-detect': 'background',
  'prompt-intent': 'background',
  'prompt-search': 'background',
  'prompt-group': 'background',
  'prompt-copilot': 'background',
  'permission-rule-gen': 'background',
  'approval-verify': 'background',
  'approval-rescue': 'background',
  'approval-review': 'background',
  'approval-ai-refinement': 'background',
  'approval-scenario-classify': 'background',
  'lead-wait-watch': 'background', // worker-wait watcher tick (pinned to the worker's own route:model; the role is never consulted)
  'explore-handoff-grade': 'background', // spot-check grader (pinned to helper_rules.grader_model; the role is never consulted)
  'delegate-outcome-grade': 'background', // Delegate grader (pinned to helper_rules.grader_model; the role is never consulted)
  // user-triggered, single completion
  'meeting-notes': 'chat',
  'dictation-refine': 'chat',
});

const MAX_COMPLETION_TOKENS = 4096;
const _warnedTasks = new Set();

// Exactly the brain methods the resolver reads through `_read`. A `brain` that is present
// but implements NONE of them (a raw better-sqlite3 handle, for example) is a programming error: it
// must fail loudly at the entry points instead of silently resolving as "unset" — the six-day silent
// `refused|ROLE_UNSET` fault this module exists to remove.
const BRAIN_READERS = Object.freeze(['getModelDefault', 'getModelProvider', 'getModelRegistryEntry', 'listModelsByProvider']);

// An unattended completion whose role has no usable model row is an explicit,
// recorded refusal — never a silent `memda_provider` + tier-model default nobody chose.
// `code` is one of 'ROLE_UNSET' (no role/task row at all) or
// 'ROLE_DECIDE_ONLY' (the resolved row names a model that only speaks decide(), e.g.
// typesafe/jev-1.13). Carries `role`, `task`, and (for decide-only) `model`.
class RoleModelError extends Error {
  constructor(code, { role = null, task = null, model = null, got = null } = {}) {
    // ROLE_BRAIN_INVALID names the wrong ARGUMENT, not a missing role row, so it gets
    // its own message instead of the "role has no usable model" template (which would print
    // `role "null"` for a caller that passed a raw sqlite handle).
    super(code === 'ROLE_BRAIN_INVALID'
      ? `${code}: brain must implement one of ${BRAIN_READERS.join(', ')} (got ${got})`
      : `${code}: role "${role}" has no usable model${task ? ` for task "${task}"` : ''}`);
    this.name = 'RoleModelError';
    this.code = code;
    this.role = role;
    this.task = task;
    if (model != null) this.model = model;
    if (got != null) this.got = got;
  }
}

// Absent brain (null/undefined) keeps today's meaning ("no stored row" -> unset). A present object
// that exposes at least one reader is accepted. One that exposes NONE of them is a wrong argument —
// the raw better-sqlite3 handle this check exists to catch. Probing is not always possible: the lazy
// brain proxy (lib/brain-events.brainProxy) throws on EVERY read until brain.js calls
// setBrainCapabilities(), which never happens in a process that did not load brain.js. That object
// is a valid brain, so an unprobeable one is left alone — "cannot be probed" is not "implements
// none", and the reads below then fail exactly as they always did.
function assertBrainModule(brain) {
  if (brain == null) return;
  let exposesReader = false;
  try {
    exposesReader = BRAIN_READERS.some((method) => typeof brain[method] === 'function');
  } catch {
    return; /* expected: a lazy brain proxy throws on read before brain.js inits it; unprobeable is not "implements none of the readers" */
  }
  if (exposesReader) return;
  throw new RoleModelError('ROLE_BRAIN_INVALID', { got: brain.constructor?.name || typeof brain });
}

// A role name given as the task is that role. Unknown task: 'background', plus
// one console.warn per task name per process.
function roleForTask(task) {
  if (typeof task === 'string' && ROLES.includes(task)) return task;
  if (typeof task === 'string' && Object.prototype.hasOwnProperty.call(TASK_ROLE, task)) return TASK_ROLE[task];
  const key = String(task);
  if (!_warnedTasks.has(key)) {
    _warnedTasks.add(key);
    console.warn(`[model-roles] unknown task "${key}" resolves as background; add it to TASK_ROLE`);
  }
  return 'background';
}

// Brain reads are best-effort: a missing method or a throw is "unset".
function _read(brain, method, ...args) {
  if (!brain || typeof brain[method] !== 'function') return undefined;
  try { return brain[method](...args); } catch { return undefined; /* expected: a brain read failure (worker timeout, closed handle) means unset; the resolver never throws */ }
}

function _off(value) { return value === 0 || value === false; }

// One model_defaults row -> { hit, stale }. A row naming a missing or disabled
// registry row, or a missing or disabled provider row, is stale. A row whose
// route_mode is 'auto' has no fixed registry id to check — the choice is resolved by the ONE
// engine (llm/model-choice.js) under the purpose its task name implies, and an auto row that
// cannot resolve is stale (never a silently different route).
function _rowTarget(brain, key) {
  const row = _read(brain, 'getModelDefault', key);
  if (row && row.route_mode === 'auto') return _autoRowTarget(brain, key, row);
  const registryId = row && row.model_registry_id;
  if (!registryId) return { hit: null, stale: false };
  const entry = _read(brain, 'getModelRegistryEntry', registryId);
  const provider = entry && entry.provider_id ? _read(brain, 'getModelProvider', entry.provider_id) : null;
  if (!entry || !entry.model_id || _off(entry.enabled) || !provider || _off(provider.enabled)) return { hit: null, stale: true };
  return {
    hit: { model: entry.model_id, registryId: entry.id || registryId, providerId: entry.provider_id, providerType: provider.type || null },
    stale: false,
  };
}

// The 'auto' half of _rowTarget: rank this row's identity through the same function the catalog
// and the HTTP resolve use. An auto row with no identity, or one the engine cannot serve, is stale
// — the caller then falls through to the next tier exactly as it does for a missing registry row.
function _autoRowTarget(brain, key, row) {
  const identityId = typeof row.identity_id === 'string' ? row.identity_id.trim() : '';
  if (!identityId) return { hit: null, stale: true };
  const { resolveModelChoice, purposeForDefaultTask } = require('./model-choice');
  let ctx = null;
  try {
    ctx = require('./identity-rank-inputs').buildIdentityRankInputs(brain) || { identityRows: [] };
  } catch (e) {
    console.error('[model-roles] identity rank inputs unavailable:', e.message);
    ctx = { identityRows: [] };
  }
  const resolved = resolveModelChoice({ identity_id: identityId, route: 'auto' }, purposeForDefaultTask(key), ctx);
  if (!resolved || !resolved.ok) return { hit: null, stale: true };
  const rankRow = (ctx.identityRows || []).find((r) => r && r.registry_id === resolved.registry_id) || null;
  return {
    hit: {
      model: resolved.model,
      registryId: resolved.registry_id,
      providerId: resolved.route,
      providerType: rankRow ? rankRow.provider_type || null : null,
    },
    stale: false,
  };
}

// Pure read of `brain`. Never throws for a stale row. Order:
// explicit, the task's own row, the role's row, the role default.
// Every role (chat included) reads its own row, and a row whose route_mode is
// 'auto' resolves through llm/model-choice.js instead of naming a registry id.
// returns { model, registryId, providerId, providerType, role,
// source: 'explicit' | 'task' | 'role' | 'unset', stale: boolean }
function resolveRoleModel(brain, { role = null, task = null, model = null, tier = 'fast' } = {}) {
  assertBrainModule(brain); // a wrong `brain` fails here, never as a silent "unset"
  const resolvedRole = ROLES.includes(role) ? role : (task ? roleForTask(task) : 'background');
  const out = (source, hit, stale) => ({
    model: hit.model,
    registryId: hit.registryId || null,
    providerId: hit.providerId || null,
    providerType: hit.providerType || null,
    role: resolvedRole,
    source,
    stale,
  });
  if (model) {
    const hit = { model };
    if (String(model).includes(':')) {
      const entry = _read(brain, 'getModelRegistryEntry', model);
      if (entry) {
        const provider = entry.provider_id ? _read(brain, 'getModelProvider', entry.provider_id) : null;
        Object.assign(hit, { registryId: entry.id || model, providerId: entry.provider_id, providerType: provider?.type || null });
      }
    }
    return out('explicit', hit, false);
  }
  let stale = false;
  if (task && !ROLES.includes(task)) {
    const t = _rowTarget(brain, task);
    if (t.hit) return out('task', t.hit, false);
    stale = stale || t.stale;
  }
  if (ROLES.includes(resolvedRole)) { // Chat reads its own model_defaults row before the KV fallback (it was coding/background only)
    const r = _rowTarget(brain, resolvedRole);
    if (r.hit) return out('role', r.hit, stale);
    stale = stale || r.stale;
  }
  // No usable role/task row is an explicit refusal ("source: 'unset'"), never a
  // silent `memda_provider` + tier-model default nobody chose. There is
  // no resolver default left in this file; every model now comes from a stored row or
  // an explicit caller pin.
  return out('unset', { model: null }, stale);
}

/**
 * Resolve a TASK-SPECIFIC `model_defaults` row and NOTHING ELSE — no role
 * fallback, no explicit pin, no resolver default. `resolveRoleModel` already prefers a task's own row,
 * but it then falls through to the task's ROLE row, which is exactly wrong for a caller that must SKIP
 * while the task row is unset: the cross-family memory judge must never silently run on the
 * same-family `judge` model. This reader answers that question directly and also reports the row's own
 * `follows_task`, so a call site can skip a row that merely COPIES another task's choice (not a
 * cross-family pick). Never throws.
 *
 * @returns {{model:string|null, registryId:string|null, providerId:string|null, providerType:string|null,
 *   source:'task'|'unset', followsTask:string|null, stale:boolean}}
 */
function resolveTaskRowModel(brain, task) {
  const key = typeof task === 'string' ? task : '';
  const empty = {
    model: null, registryId: null, providerId: null, providerType: null,
    source: 'unset', followsTask: null, stale: false,
  };
  if (!key) return empty;
  const row = _read(brain, 'getModelDefault', key);
  const followsTask = row && typeof row.follows_task === 'string' && row.follows_task ? row.follows_task : null;
  const t = _rowTarget(brain, key);
  if (!t.hit) return { ...empty, followsTask, stale: t.stale };
  return {
    model: t.hit.model, registryId: t.hit.registryId || null, providerId: t.hit.providerId || null,
    providerType: t.hit.providerType || null, source: 'task', followsTask, stale: false,
  };
}

// Detect whether THIS call's response was served by a fallback candidate (not
// the primary). getDefaultClient()'s resilient chain records this on the shared
// health bus: onFallback() sets a routing notice, onPrimaryOk() clears it, so a
// fresh notice timestamped after our call started is that exact event.
function _detectFallbackFrom(startedAt) {
  try {
    const health = require('./health').default;
    const notice = health?.getRoutingNotice?.();
    if (!notice || notice.kind !== 'fallback' || !notice.at) return null;
    const noticeAt = Date.parse(notice.at);
    if (!Number.isFinite(noticeAt) || noticeAt < startedAt) return null;
    return notice.from?.type || notice.from?.id || null;
  } catch {
    return null; // expected: health bus unavailable means no fallback was observed
  }
}

// An explicit registry-id model pin (the exact `model_registry.id`, or a
// `<provider_row_id>:<model_id>` compound) routes directly to that row's
// provider: it serves or fails, with no chain.
function _resolveExplicitRegistryRow(brain, model) {
  if (!brain || !model) return null;
  let entry = _read(brain, 'getModelRegistryEntry', model) || null;
  if (!entry && model.includes(':') && typeof brain.listModelsByProvider === 'function') {
    const idx = model.lastIndexOf(':');
    const rows = _read(brain, 'listModelsByProvider', model.slice(0, idx)) || [];
    entry = rows.find((row) => row.model_id === model.slice(idx + 1)) || null;
  }
  if (!entry) return null;
  const providerRow = _providerRow(brain, entry.provider_id);
  return providerRow ? { entry, providerRow } : null;
}

function _providerRow(brain, providerId) {
  if (!providerId) return null;
  const method = typeof brain?.getModelProviderWithKey === 'function' ? 'getModelProviderWithKey' : 'getModelProvider';
  return _read(brain, method, providerId) || null;
}

function _clientFromRow(providerRow) {
  const { createClient } = require('./client');
  const { _providerRuntimeType, _providerRuntimeConfig } = require('./provider-runtime-config');
  // Build the client from the row's RUNTIME type, exactly as _resolveProviderRowCandidate
  // and routing-policy.providerRuntimeType do — building from the raw row.type gave an
  // `anthropic`/auth_method=claude_cli row an Anthropic SDK client with no key, so the pinned row
  // failed and the fallback chain answered instead (observed: provider:"codex-cli",
  // fallbackFrom:"anthropic-default"). _providerRuntimeConfig then hands a CLI runtime its own config.
  return createClient(_providerRuntimeType(providerRow), _providerRuntimeConfig(providerRow));
}

// The pinned `model_defaults` row's OWN failure, kept for the caller and the ledger. Today the
// pinned-row attempt discards its error: if the fallback ALSO throws, the caller only ever sees the
// fallback's error (e.g. "anthropic-default 401 Could not resolve authentication") and the pinned
// route's real cause (e.g. "claude CLI not found") is lost — so a downstream classifier (the go/no-go
// cross judge) labels the row under the wrong reason. This keeps ONLY the identifying fields, never
// headers/keys/request body, and caps the message so a stray multi-KB provider envelope cannot bloat
// the ledger or a thrown error.
const ROW_ERROR_MESSAGE_MAX = 500;
function _rowErrorFrom(err) {
  if (!err || typeof err !== 'object') {
    const text = err === undefined || err === null ? 'error' : String(err);
    return { message: text.slice(0, ROW_ERROR_MESSAGE_MAX) };
  }
  const out = {};
  if (typeof err.message === 'string' && err.message) out.message = err.message.slice(0, ROW_ERROR_MESSAGE_MAX);
  if (typeof err.name === 'string' && err.name) out.name = err.name;
  if (typeof err.code === 'string' || typeof err.code === 'number') out.code = err.code;
  if (typeof err.status === 'string' || typeof err.status === 'number') out.status = err.status;
  return out;
}

// Ledger write path: the shared brain-owner client (daemon main thread), else
// loops/brain-write (direct call when RW, parent owner bridge when read-only).
// A ledger failure is reported and never fails the caller.
async function _writeLedger(brain, row) {
  try {
    const owner = require('../lib/brain-owner-worker-client').getSharedBrainOwnerClient();
    if (owner) {
      // The owner call itself (not brain-service's embedded-test short circuit):
      // the ledger row is committed by the DB owner, exactly once.
      if (typeof owner.isDegraded === 'function' && owner.isDegraded()) throw new Error('brain owner degraded');
      await owner.brainCall('recordModelUsage', [row]);
      return;
    }
    await require('../loops/brain-write').brainWrite('recordModelUsage', row);
  } catch (err) {
    console.error('[model-roles] failed to record model usage ledger:', err.message);
  }
}

// "was this provider call ABORTED?" — the caller's own `signal`, this call's
// internal `AbortSignal.timeout(timeoutMs)` (surfaced through `activeAbort`), or the provider chain
// rethrowing its cancellation as an `AbortError` / `ABORT_ERR`. Pure and side-effect-free; it never
// widens what a NON-abort failure is classified as.
function _isAbortError(err, signal, activeAbort) {
  if (signal && signal.aborted) return true;
  if (activeAbort && activeAbort.aborted) return true;
  return Boolean(err) && typeof err === 'object'
    && (err.name === 'AbortError' || err.code === 'ABORT_ERR');
}

// The pinned-ROW attempt above builds a
// BARE provider client (`_clientFromRow` → createClient), which records nothing on llm/health.js —
// only the resilient DEFAULT client does (default-fallback's makeResilientClient → trackCall). So on
// a member whose VPN is stopped the row route's connect failure was invisible: the first attempt
// hung, and even once it failed fast the row provider's circuit stayed closed. Count EXACTLY the
// connect-class failure here (nothing else — an auth 401 or a 400 must keep its existing treatment),
// and only for a non-abort rejection (the caller guards aborts before calling). Telemetry-only:
// a throwing/unloaded health module must never replace the real provider error.
function _recordRowConnectFailure(rowProvider, err) {
  if (!rowProvider?.id) return;
  try {
    const health = require('./health');
    if (typeof health.isConnectPhaseError !== 'function' || !health.isConnectPhaseError(err)) return;
    health.default.trackCall(rowProvider.id, false, err);
  } catch { /* expected: llm/health.js require or trackCall — absent in trimmed eval fixtures, and trackCall is bookkeeping only; the caller's real `err` is rethrown/recorded unchanged either way */ }
}

// One unattended completion. Throws only when the provider chain is exhausted
// (or, for an unresolvable colon-form pin, Error{code:'model_not_found', model}).
// returns { content, model, providerType, providerId, usage, latencyMs,
//           stopReason, pinSource, fallbackFrom, rowError, routedVia, raw }
// `rowError` is the pinned row's own failure ({message,name,code,status}) when the pinned row failed
// and the fallback served, else null; the same object rides the ledger metadata with `rowFailedFrom`.
async function completeForRole({
  brain, task, feature = task, tier = 'fast', messages, system = undefined, model = null,
  maxTokens = 512, temperature = undefined, timeoutMs = 60000, signal = undefined,
  sessionId = null, originPromptId = undefined, executionId = undefined, requestId = undefined,
  metadata = undefined,
  source = 'memda',
  usagePersistenceTracker = null, // rides the usage context so the journaled row is observable
  awaitLedger = true, // false: fire-and-forget ledger write (a held owner never blocks the caller)
  client = null, // test seam; production callers omit it
  recordAbort = false, // opt-in (default false → every other caller is byte-for-byte unchanged)
} = {}) {
  assertBrainModule(brain); // before any ledger write or client build
  if (!Array.isArray(messages) || messages.length === 0) throw new TypeError('completeForRole requires non-empty messages');
  if (!task) throw new TypeError('completeForRole requires a task');
  const { withUsageContext } = require('./usage-accounting');
  const clampedTokens = Math.min(MAX_COMPLETION_TOKENS, Math.max(1, Math.floor(Number(maxTokens)) || 512));
  const explicitRow = model ? _resolveExplicitRegistryRow(brain, model) : null;
  if (!explicitRow && model && String(model).includes(':')) {
    throw Object.assign(new Error(`model_not_found: ${model}`), { code: 'model_not_found', model });
  }
  const resolution = explicitRow
    ? { model: explicitRow.entry.model_id, source: 'explicit', role: roleForTask(task), providerId: explicitRow.providerRow.id, providerType: explicitRow.providerRow.type, registryId: explicitRow.entry.id }
    : resolveRoleModel(brain, { task, model, tier });
  // A role with no usable model row, or a row naming a decide-only model,
  // is refused BEFORE any client is built or any network call is made — and the refusal
  // is recorded as exactly ONE model_usage_ledger row (status 'refused', error_type the
  // code) so an unset role is visible in spend data instead of silently costing money.
  // An explicit pin keeps its own serve-or-fail contract, so it is not re-classified.
  if (resolution.source === 'unset') {
    await _writeLedger(brain, {
      source, feature, requestId, providerType: null, providerId: null, modelId: null, usage: null,
      latencyMs: 0, sessionId, stopReason: null, status: 'refused', errorType: 'ROLE_UNSET',
      metadata: { role: resolution.role, taskType: task, pinSource: 'unset' },
    });
    throw new RoleModelError('ROLE_UNSET', { role: resolution.role, task });
  }
  if (resolution.source !== 'explicit' && resolution.model
    && require('./decide-only').isDecideOnlyModel({ providerType: resolution.providerType, modelId: resolution.model })) {
    await _writeLedger(brain, {
      source, feature, requestId, providerType: resolution.providerType, providerId: resolution.providerId,
      modelId: resolution.model, usage: null, latencyMs: 0, sessionId, stopReason: null,
      status: 'refused', errorType: 'ROLE_DECIDE_ONLY',
      metadata: { role: resolution.role, taskType: task, pinSource: resolution.source },
    });
    throw new RoleModelError('ROLE_DECIDE_ONLY', { role: resolution.role, task, model: resolution.model });
  }
  const rowProvider = !explicitRow && !client && (resolution.source === 'task' || resolution.source === 'role') && resolution.providerId
    ? _providerRow(brain, resolution.providerId) : null;
  const makeSignal = () => (signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs));
  const request = (c, abort) => c.chat({ model: resolution.model, messages, system, maxTokens: clampedTokens, temperature, signal: abort });

  const startedAt = Date.now();
  let response;
  let servedRow = explicitRow ? explicitRow.providerRow : null;
  let routedVia = explicitRow ? { providerRowId: explicitRow.providerRow.id, registryId: explicitRow.entry.id } : null;
  let rowFailedFrom = null;
  let rowError = null;
  // The last abort signal handed to a provider, captured so the catch below can tell our
  // own deadline (or the caller's signal) from any other failure.
  let activeAbort = null;
  try {
    await withUsageContext({ session_id: sessionId, origin_prompt_id: originPromptId, execution_id: executionId, feature, role: resolution.role, channel: 'background', usagePersistenceTracker }, async () => {
      const abort = makeSignal();
      activeAbort = abort;
      if (explicitRow) {
        try { response = await request(_clientFromRow(explicitRow.providerRow), abort); } catch (err) {
          // An explicit registry pin serves or fails (no chain); the caller reports it as such.
          if (err && typeof err === 'object') err.explicitRegistryPin = true;
          throw err;
        }
        return;
      }
      if (rowProvider) {
        try {
          servedRow = rowProvider;
          response = await request(_clientFromRow(rowProvider), abort);
          return;
        } catch (err) {
          if (abort.aborted) throw err;
          _recordRowConnectFailure(rowProvider, err);
          servedRow = null;
          rowFailedFrom = rowProvider.id;
          // Keep the pinned row's own failure: it is the REAL cause if the fallback below also fails.
          rowError = _rowErrorFrom(err);
        }
      }
      try {
        response = await request(client || require('./client').getDefaultClient(), rowFailedFrom ? makeSignal() : abort);
      } catch (err) {
        // RETHROW: the fallback failed too. Attach the pinned row's real error to the SAME thrown
        // object (same message, not rewrapped) so a caller can classify the true cause while existing
        // callers keep the fallback's error shape. A non-object throw is wrapped so it can carry the
        // fields at all.
        if (rowError) {
          const e = err && typeof err === 'object' ? err : new Error(String(err));
          e.rowError = rowError;
          e.rowFailedFrom = rowFailedFrom;
          throw e;
        }
        throw err;
      }
    });
  } catch (err) {
    // Opt-in (`recordAbort`): an ABORTED call is a budgeted, real event — the verifier's
    // 1500 ms deadline fires on ~8% of live turns — but before this it left NO `model_usage_ledger`
    // row, so that rate was only visible by scraping logs. Write exactly ONE row (the same shape as the
    // `refused` rows above) and rethrow the ORIGINAL error unchanged; a NON-abort error writes nothing
    // and the ledger write can never alter what the call throws.
    if (recordAbort && _isAbortError(err, signal, activeAbort)) {
      await _writeLedger(brain, {
        source, feature, requestId,
        providerType: servedRow ? servedRow.type : resolution.providerType,
        providerId: servedRow ? servedRow.id : (resolution.providerId || null),
        modelId: resolution.model || null,
        usage: null,
        latencyMs: Math.max(0, Date.now() - startedAt),
        sessionId,
        stopReason: null,
        status: 'aborted',
        errorType: 'ABORTED',
        metadata: {
          taskType: task, role: resolution.role, tier, pinSource: resolution.source,
          fallbackFrom: rowFailedFrom, rowFailedFrom, rowError,
        },
      });
    }
    throw err;
  }

  const latencyMs = Number.isFinite(response?.latencyMs) ? response.latencyMs : Date.now() - startedAt;
  const fallbackFrom = rowFailedFrom || _detectFallbackFrom(startedAt);
  // The resilient client stamps providerId/providerType on the response
  // from the candidate that served; prefer that over the adapter's literal
  // `response.provider`.
  const providerType = servedRow ? servedRow.type : (response?.providerType || response?.provider || resolution.providerType || null);
  const providerId = servedRow ? servedRow.id : (response?.providerId || null);
  const modelId = response?.model || resolution.model || null;
  const role = resolution.role;
  // A caller may attach extra ledger metadata (the delegate grader passes
  // `{escalated: 0|1}` so the daily escalation cap can be counted from the ledger). The five fixed
  // keys are the base; a plain-object `metadata` is merged over them and nothing else changes.
  // The pinned row's own failure (rowFailedFrom/rowError, both null when it served) rides here too,
  // so a run whose fallback answered still records WHY the pinned route went unserved.
  const fixedMetadata = { taskType: task, role, tier, pinSource: resolution.source, fallbackFrom, rowFailedFrom, rowError };
  const ledgerMetadata = metadata && typeof metadata === 'object' && !Array.isArray(metadata)
    ? { ...fixedMetadata, ...metadata }
    : fixedMetadata;
  const ledgerWrite = _writeLedger(brain, {
    source, feature, requestId, providerType, providerId, modelId, usage: response?.usage, latencyMs,
    // The caller's sessionId (CTM sends the watched worker's ctm_session_id for
    // a `lead-wait-watch` tick) is stored on the row, so watcher spend is readable per cell. A
    // caller that passes nothing keeps today's NULL.
    sessionId,
    stopReason: response?.stopReason || null,
    metadata: ledgerMetadata,
  });
  if (awaitLedger) await ledgerWrite; else void ledgerWrite;
  return {
    content: response?.content || '', model: modelId, providerType, providerId, usage: response?.usage || null,
    latencyMs, stopReason: response?.stopReason || null, pinSource: resolution.source, fallbackFrom, rowError, routedVia, raw: response,
  };
}

// For sites that run their own multi-call loop after resolveRoleModel. Same
// ledger write path as completeForRole; never throws.
async function recordRoleUsage({ task, response, model, providerId = null, providerType = null, latencyMs = null, sessionId = null, source = 'memda', brain = null } = {}) {
  const role = roleForTask(task);
  await _writeLedger(brain, {
    source, feature: task, sessionId, providerType: providerType || response?.providerType || response?.provider || null,
    providerId: providerId || response?.providerId || null, modelId: response?.model || model || null,
    usage: response?.usage, latencyMs: Number.isFinite(latencyMs) ? latencyMs : (response?.latencyMs ?? null),
    stopReason: response?.stopReason || null, metadata: { taskType: task, role },
  });
}

module.exports = { ROLES, TASK_ROLE, MAX_COMPLETION_TOKENS, RoleModelError, roleForTask, resolveRoleModel, completeForRole, recordRoleUsage };
// Test seams (non-enumerable, so the public surface stays the eight names above; tests/model-roles.test.js
// pins that exact enumerable key set).
Object.defineProperty(module.exports, '_detectFallbackFrom', { value: _detectFallbackFrom, enumerable: false });
// The task-row-only resolver (no role fallback) the cross-family judge reads. Non-enumerable for
// the same reason — it is an internal seam, not part of the role API.
Object.defineProperty(module.exports, 'resolveTaskRowModel', { value: resolveTaskRowModel, enumerable: false });
// The narrow connect-failure recorder for the pinned-row attempt. Non-enumerable for the same
// reason — the enumerable surface stays the eight role-API names above.
Object.defineProperty(module.exports, '_recordRowConnectFailure', { value: _recordRowConnectFailure, enumerable: false });
