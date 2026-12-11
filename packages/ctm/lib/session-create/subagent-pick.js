'use strict';

// The launch-side half of "the lead's native subagents follow the Memda delegate pick".
//
// resolveSubagentPick reads the per-session/per-agent pick from Memda and folds it into one of
// five kinds (none / native / inherit / routed / unservable). planSubagentLaunch is the PURE
// projection of that pick into the spawn env vars, the Codex `-c` role args and the role file the
// launcher writes. Nothing calls either yet (wired into the launch path later).
//
// The no-pick default is the load-bearing rule: with NO pick stored the launch must be byte-identical to today.
// The Memda ladder always answers (its bottom `vendor` rung carries sonnet / gpt-5.6-terra --
// packages/agent/llm/delegate-vendor-default.js), so source:'vendor' means "the user set nothing" and
// resolves to kind 'none' -- zero env keys, zero argv items. A failed read is the same safe state:
// never throw, never block a launch on Memda.
//
// A routed pick is served through CTM's model proxy, so it only works when the LEAD
// itself reaches the proxy (leadRoute). A Codex lead on a ChatGPT login cannot be routed at all
// (a role cannot change the provider), which is codex_lead_not_on_proxy.

const crypto = require('crypto');
const path = require('path');
const url = require('node:url');

const { WORKER_MODEL_ALIAS } = require('../model-proxy/lead-worker-picks');
const { orNoop } = require('./lead-chain-clock');
const { compareSemver } = require('../semver-compare');
const { CODEX_NATIVE_SUBAGENT_DENY_MIN_VERSION } = require('../codex-harness-qualification');
// The ONE literal effort grammar CTM accepts for a launch effort (same validator the lead-launch
// override and the launch-truth store use), so a malformed value can never be projected as known.
const { isValidEffort } = require('../launch-model-override');

// Budget: a launch must never wait long on Memda. The read is best-effort; a timeout is the
// same "no pick" state as a 404.
// The budget STAYS 1500 ms -- a Memda loop stall can run far longer than any budget a launch can
// afford, so a longer wait would still miss it and would hold every launch that long when Memda is
// down. A failed read folds the local mirror.
const SUBAGENT_PICK_READ_TIMEOUT_MS = 1500;

// The MEASURED rung's own budget. Memda
// resolves the rule against a CTM route listing (http/model-delegate-pref-admin.js
// _LISTING_TIMEOUT_MS = 2500), so its answer takes longer than an ordinary ladder read -- 1500 ms
// would abort a rule Memda was about to return. This constant is used ONLY by `readMeasuredRulePick`
// (a launch that carries `routing_job`); every other read keeps SUBAGENT_PICK_READ_TIMEOUT_MS. It must
// stay ABOVE ROUTE_LISTING_TIMEOUT_MS so the Memda side always finishes before CTM gives up.
const MEASURED_RULE_READ_TIMEOUT_MS = 4000;

const LANES = new Set(['native', 'routed', 'inherit']);
const AGENTS = new Set(['claude', 'codex', 'opencode']);
// A route resolution failure with one of these codes is a first-class 'unservable' pick
// (surfaced in the picker), never a silent fall-back to another route or model.
const UNSERVABLE_ROUTE_CODES = new Set([
  'route_unknown', 'route_disabled', 'route_not_routable', 'route_not_servable',
]);
// A route that resolves fine here can
// still be dialed from THIS machine only if its upstream origin answers. These are the two probe
// verdicts that mean "no request from this host can succeed", so the pick is refused up front
// instead of handing every native subagent an HTTP 502 at its first request.
const ORIGIN_UNREACHABLE_REACH = new Set(['unreachable', 'no_server']);

// Codex's built-in subagent role texts, copied VERBATIM from
// codex-rs/core/src/agent/role.rs:349-381 @ 322bbf4d848; re-copy on Codex bumps.
// (These drift when Codex changes its built-in roles -- tests/fixtures/codex-builtin-roles/
// role-descriptions-322bbf4d848.json pins them, and tests/subagent-pick.test.js asserts equality.)
const CODEX_BUILTIN_ROLE_DESCRIPTIONS = Object.freeze({
  default: 'Default agent.',
  explorer: 'Use `explorer` for specific codebase questions.\nExplorers are fast and authoritative.\nThey must be used to ask specific, well-scoped questions on the codebase.\nRules:\n- In order to avoid redundant work, you should avoid exploring the same problem that explorers have already covered. Typically, you should trust the explorer results without additional verification. You are still allowed to inspect the code yourself to gain the needed context!\n- You are encouraged to spawn up multiple explorers in parallel when you have multiple distinct questions to ask about the codebase that can be answered independently. This allows you to get more information faster without waiting for one question to finish before asking the next. While waiting for the explorer results, you can continue working on other local tasks that do not depend on those results. This parallelism is a key advantage of delegation, so use it whenever you have multiple questions to ask.\n- Reuse existing explorers for related questions.',
  worker: 'Use for execution and production work.\nTypical tasks:\n- Implement part of a feature\n- Fix tests or bugs\n- Split large refactors into independent chunks\nRules:\n- Explicitly assign **ownership** of the task (files / responsibility). When the subtask involves code changes, you should clearly specify which files or modules the worker is responsible for. This helps avoid merge conflicts and ensures accountability. For example, you can say "Worker 1 is responsible for updating the authentication module, while Worker 2 will handle the database layer." By defining clear ownership, you can delegate more effectively and reduce coordination overhead.\n- Always tell workers they are **not alone in the codebase**, and they should not revert the edits made by others, and they should adjust their implementation to accommodate the changes made by others. This is important because there may be multiple workers making changes in parallel, and they need to be aware of each other\'s work to avoid conflicts and ensure a cohesive final product.',
});

// The three roles Codex exposes to a lead's spawn_agent tool, in the exact order the `-c`
// args are emitted. `default` is the catch-all; `explorer`/`worker` are the named ones.
const CODEX_ROLES = ['default', 'explorer', 'worker'];

function _detail(err) {
  const message = err && err.message ? err.message : String(err);
  return message.slice(0, 200);
}

// Resolved lazily: the oauth-proxy readiness singleton is configured once a lead launch is in
// flight, and tests inject a fake instead (so nothing here touches the real proxy).
function _resolveReadiness(deps) {
  if (deps && deps.readiness) return deps.readiness;
  return require('./proxy-route-readiness').getLeadRouteReadiness();
}

// Read: GET the delegate-prefs rung for this session+agent, bounded by
// SUBAGENT_PICK_READ_TIMEOUT_MS (or `args.timeoutMs` when the caller names one). Returns
// { ok:true, effective, ladder } or { ok:false, detail }. Never throws -- a read failure is the safe
// "no pick" baseline.
//
// When `args.routingJob` is present it
// rides the SAME read as a JSON `routing_job` query param, so Memda's measured rung can answer
// `source:'rule'`. Memda ignores a malformed job, so this read never has to validate it.
async function _readEffective(args) {
  const deps = args.deps || {};
  const client = deps.memdaClient || require('../memda-client');
  // Injected so tests never sleep: the timeout path is driven by the test firing the timer.
  const setTimer = deps.setTimeout || setTimeout;
  const clearTimer = deps.clearTimeout || clearTimeout;
  const sessionId = args.ctmSessionId == null ? '' : String(args.ctmSessionId);
  let pathname = '/api/models/delegate-prefs?ctm_session_id=' + encodeURIComponent(sessionId)
    + '&agent=' + encodeURIComponent(args.agent);
  if (args.routingJob !== undefined && args.routingJob !== null) {
    pathname += '&routing_job=' + encodeURIComponent(JSON.stringify(args.routingJob));
  }

  const controller = new AbortController();
  // The caller may name its own budget (the measured rung does); every ordinary read keeps the
  // 1500 ms launch budget.
  const timeoutMs = Number.isFinite(args.timeoutMs) && args.timeoutMs > 0 ? args.timeoutMs : SUBAGENT_PICK_READ_TIMEOUT_MS;
  const timer = setTimer(() => controller.abort(), timeoutMs);
  let onAbort = null;
  try {
    const aborted = new Promise((resolve) => {
      if (controller.signal.aborted) {
        resolve({ aborted: true });
        return;
      }
      onAbort = () => resolve({ aborted: true });
      controller.signal.addEventListener('abort', onAbort, { once: true });
    });
    // Race the request against the abort: a client (or a wedged socket) that never settles must
    // not outlive the budget.
    const settled = await Promise.race([
      Promise.resolve()
        .then(() => client.requestJson(pathname, { signal: controller.signal }))
        .then((response) => ({ response }), (error) => ({ error })),
      aborted,
    ]);
    if (settled.aborted) return { ok: false, detail: 'timeout' };
    if (settled.error) return { ok: false, detail: _detail(settled.error) };

    const response = settled.response || {};
    const status = Number(response.status);
    if (!(status >= 200 && status < 300)) return { ok: false, detail: 'status ' + status };

    const json = response.json;
    if (!json || typeof json !== 'object') return { ok: false, detail: 'malformed' };
    const effective = json.effective;
    if (!effective || typeof effective !== 'object') return { ok: false, detail: 'malformed' };
    if (!LANES.has(effective.lane)) return { ok: false, detail: 'malformed' };
    if (effective.lane === 'native' || effective.lane === 'routed') {
      if (typeof effective.model !== 'string' || !effective.model) return { ok: false, detail: 'malformed' };
    }
    if (effective.lane === 'routed') {
      if (typeof effective.route_id !== 'string' || !effective.route_id) return { ok: false, detail: 'malformed' };
    }
    // The body already carries the whole ladder with both stored rung values; hand it
    // back so the caller can mirror it. A missing/non-array ladder is an empty ladder, never a
    // malformed read (older Memda builds answered without it).
    return { ok: true, effective, ladder: Array.isArray(json.ladder) ? json.ladder : [] };
  } catch (err) {
    /* HANDLE: a throw here is a failed read -> the launch proceeds with no pick. */
    return { ok: false, detail: _detail(err) };
  } finally {
    clearTimer(timer);
    if (onAbort) controller.signal.removeEventListener('abort', onAbort);
  }
}

/**
 * The MEASURED rule pick for a delegate launch, read from Memda's existing
 * `GET /api/models/delegate-prefs` with `routing_job` riding along on the SAME bounded read
 * (`_readEffective`). Returns the effective pick ONLY when Memda answered `source:'rule'`; every
 * other outcome -- a failed read, a non-rule source, an unservable/inactive rule whose body still
 * folds to the ladder -- answers `null`, so the caller launches exactly as it does today.
 *
 * NEVER throws: a launch must not be blockable by this read (the same stance applied to the rung). The
 * caller passes its own `agent` (the lead the ladder is keyed on) and `ctmSessionId` (the lead's CTM
 * session id).
 * @param {{ ctmSessionId?: string, agent?: string, routingJob?: object|null, deps?: object }} input
 * @returns {Promise<object|null>}  the `effective` object on a rule win, else null
 */
async function readMeasuredRulePick(input) {
  const args = input || {};
  try {
    const read = await _readEffective({
      ctmSessionId: args.ctmSessionId, agent: args.agent, routingJob: args.routingJob, deps: args.deps,
      // The measured rung's own, longer budget (the Memda side resolves a route listing).
      timeoutMs: MEASURED_RULE_READ_TIMEOUT_MS,
    });
    return read.ok && read.effective && read.effective.source === 'rule' ? read.effective : null;
  } catch {
    /* expected: a launch-time rule read is best-effort -- a throw here is "no rule", never a launch. */
    return null;
  }
}

/**
 * The WHOLE measured-rung decision for a delegate launch, as one call.
 * A launch that carries a `routing_job` AND names no route/model asks Memda for the effective pick
 * for exactly that job (`readMeasuredRulePick`, the measured budget above) and launches on it ONLY on
 * a `source:'rule'` answer: a routed rule yields `{route, model}`, a native rule pins the model alone
 * (the launch keeps its built-in route). Every other outcome -- no job, an explicit route/model, a
 * failed read, or a non-rule source -- is `{route: opts.route, model: requestModel}` verbatim.
 *
 * It lives here, not in the frozen launch function, so the create call site stays one
 * statement. NEVER throws: a launch must not be blockable by this read.
 * @param {{ opts?: object, requestModel?: string, agent?: string, ctmSessionId?: string, deps?: object }} input
 * @returns {Promise<{route: (string|undefined), model: (string|undefined)}>}
 */
async function applyMeasuredRulePick({ opts = {}, requestModel, agent, ctmSessionId, deps } = {}) {
  let route = opts.route;
  let model = requestModel;
  if (opts.routing_job && !opts.route && !requestModel) {
    const rulePick = await readMeasuredRulePick({ ctmSessionId, agent, routingJob: opts.routing_job, deps });
    if (rulePick && rulePick.lane === 'routed' && rulePick.route_id && rulePick.model) {
      route = rulePick.route_id;
      model = rulePick.model;
    } else if (rulePick && rulePick.lane === 'native' && rulePick.model) {
      model = rulePick.model;
    }
  }
  return { route, model };
}

// Fold the local mirror when the Memda read failed. A broken/failing mirror is reported and
// treated as "no row" -- it must never turn a failed read into a throwing launch.
function _safeFold(mirror, ctmSessionId, agent) {
  if (!mirror || typeof mirror.fold !== 'function') return null;
  try {
    return mirror.fold({ ctmSessionId: ctmSessionId == null ? '' : String(ctmSessionId), agent });
  } catch (err) {
    /* REPORT: a mirror fold failure is a failed read -> no pick, never a blocked launch. */
    process.stderr.write('[subagent-pick] mirror fold failed: ' + _detail(err) + '\n');
    return null;
  }
}

// Backfill the mirror from a successful read. Same stance -- report, never throw, never
// change what this launch does.
async function _safeUpsertFromLadder(mirror, agent, ctmSessionId, ladder) {
  if (!mirror || typeof mirror.upsertFromLadder !== 'function') return false;
  try {
    await mirror.upsertFromLadder(agent, ctmSessionId == null ? '' : String(ctmSessionId), ladder);
    return true;
  } catch (err) {
    /* REPORT: mirror backfill is best-effort; the read's answer is unaffected. */
    process.stderr.write('[subagent-pick] mirror upsert failed: ' + _detail(err) + '\n');
    return false;
  }
}

// Every non-none pick carries where its answer came from: 'memda' for a live read,
// 'mirror' for a folded CTM-local row (which also carries the row's mirrored_at).
function _originFields(origin, mirroredAt) {
  return mirroredAt ? { origin, mirroredAt } : { origin };
}

/**
 * @param {{ ctmSessionId?: string, agent?: 'claude'|'codex'|'opencode', leadRoute?: object|null }} input
 * @param {{ memdaClient?: object, readiness?: object, mirror?: object, setTimeout?: Function, clearTimeout?: Function, originVerdict?: Function }} deps
 *   `originVerdict` is OPTIONAL: the credential-less upstream-origin probe
 *   (lib/model-availability.js `originVerdict`) consulted for a ROUTED pick, so a route whose origin
 *   cannot be reached from this machine is refused as `origin_unreachable` rather than launched
 *   into a 502.
 *   `mirror` is OPTIONAL (lib/storage/delegate-pref-mirror-store.js). When present, a successful read
 *   backfills it from the read's ladder[] and a FAILED read folds it instead of giving up.
 * @returns {Promise<{kind:'none', reason:'vendor'|'read_failed'|'not_lead', detail?: string}
 *   | {kind:'native', agent, model: string, effort: string, source, origin:'memda'|'mirror', mirroredAt?: string}
 *   | {kind:'inherit', agent, source, origin:'memda'|'mirror', mirroredAt?: string}
 *   | {kind:'routed', agent, model: string, routeId: string, alias: string, effort: string, source, origin:'memda'|'mirror', mirroredAt?: string}
 *   | {kind:'unservable', agent, reason: string, source, origin:'memda'|'mirror', mirroredAt?: string}>}
 */
function resolveSubagentPick(input, deps) {
  // The lead-chain clock the create carried (lib/session-create/lead-chain-clock.js),
  // or the no-op when it carried none — so every exit records its pick kind without a branch.
  const clock = orNoop((input || {}).clock);
  // A TAP, never a wrapper: the caller receives the resolution promise ITSELF, so this module adds
  // no microtask to a launch (tests/subagent-pick.test.js counts them). The tap's reaction is
  // registered first, so the kind is recorded before any caller's own `then` runs.
  const pending = _resolvePickResult(input, deps, clock);
  // HANDLE: the tap's own derived promise is discarded and its rejection ignored -- `pending` is
  // returned UNCHANGED, so the caller still observes the same rejection exactly once.
  pending.then((pick) => { clock.setPick(pick && pick.kind); }, () => {});
  return pending;
}

// The resolution itself, unchanged except that its three awaits are SPANNED on the caller's clock.
async function _resolvePickResult(input, deps, clock) {
  const args = input || {};
  const d = deps || {};
  const agent = args.agent;
  // The gate is "this is a LEAD launch". Anything else is not our business.
  if (!AGENTS.has(agent)) return { kind: 'none', reason: 'not_lead' };

  // pickReadMs = the delegate-prefs read (or, on a failed read, the mirror fold).
  const read = await clock.span('pickReadMs', _readEffective({ ctmSessionId: args.ctmSessionId, agent, deps: d }));
  let effective;
  let origin;
  let mirroredAt;
  if (read.ok) {
    // Preserve the live answer without adding DB-owner IPC latency to an ordinary
    // launch. The helper observes/reports its own eventual write rejection. Ready/default
    // reconciliation below does await these writes before triggering a refresh.
    void _safeUpsertFromLadder(d.mirror, agent, args.ctmSessionId, read.ladder);
    effective = read.effective;
    origin = 'memda';
  } else {
    // The read failed (stall / ECONNREFUSED / non-2xx). A stored rung survives the stall;
    // the vendor rung is never mirrored, so "no rows" is still today's no-pick result.
    const mirrored = _safeFold(d.mirror, args.ctmSessionId, agent);
    if (!mirrored) return { kind: 'none', reason: 'read_failed', detail: read.detail };
    effective = mirrored.effective;
    origin = 'mirror';
    mirroredAt = mirrored.mirrored_at;
  }

  const source = effective.source;
  // The vendor rung always answers, so anything that is not a stored row is "no pick".
  if (source !== 'session' && source !== 'default') return { kind: 'none', reason: 'vendor' };

  const effort = String(effective.effort || '');

  if (effective.lane === 'inherit') {
    // FORCE with no model makes every subagent inherit the lead's own model. A Codex
    // role file cannot express "the parent's live model" (the lead can /model mid-session).
    if (agent === 'codex') return { kind: 'unservable', agent, reason: 'codex_inherit_unenforceable', source, ..._originFields(origin, mirroredAt) };
    return { kind: 'inherit', agent, source, ..._originFields(origin, mirroredAt) };
  }

  if (effective.lane === 'native') {
    return { kind: 'native', agent, model: effective.model, effort, source, ..._originFields(origin, mirroredAt) };
  }

  // The lane gate above already dropped everything else, so this is 'routed'.
  if (agent === 'opencode') {
    // An OpenCode lead
    // reaches a routed worker through the Memda MCP server, not through CTM's lead proxy -- the
    // routed lane is not yet supported. Until it lands this is a typed, non-fallback refusal, so a saved routed
    // pick is visibly unserved rather than silently projected as something the lead cannot carry.
    return { kind: 'unservable', agent, reason: 'opencode_routed_requires_mcp', source, ..._originFields(origin, mirroredAt) };
  }
  if (agent === 'codex' && !args.leadRoute) {
    // Checked BEFORE readiness -- the lead's transport is what makes this unservable, and
    // there is no point resolving a route we can never reach.
    return { kind: 'unservable', agent, reason: 'codex_lead_not_on_proxy', source, ..._originFields(origin, mirroredAt) };
  }
  if (Object.hasOwn(args, 'processGeneration')) {
    const processGeneration = Number(args.processGeneration);
    const providerThreadId = args.providerThreadId == null ? null : String(args.providerThreadId);
    const expectedHarness = agent === 'codex' ? 'codex-cli' : 'claude-code';
    if (!Number.isSafeInteger(processGeneration) || processGeneration < 1 || args.harness !== expectedHarness
        || !providerThreadId || providerThreadId.length > 256 || /[\u0000-\u001f\u007f]/.test(providerThreadId)) {
      return { kind: 'unservable', agent, reason: 'launch_owner_unavailable', source, ..._originFields(origin, mirroredAt) };
    }
  }
  let readiness;
  try {
    readiness = _resolveReadiness(d);
  } catch (err) {
    /* HANDLE: readiness is a launch-time singleton; a load failure is just a failed read. */
    return { kind: 'none', reason: 'read_failed', detail: _detail(err) };
  }
  if (!readiness || typeof readiness.resolveRoute !== 'function') {
    return { kind: 'none', reason: 'read_failed', detail: 'readiness_unavailable' };
  }
  try {
    // routeMs = the route resolve (metadata/profile facts for this pick).
    const resolved = await clock.span('routeMs', readiness.resolveRoute({
      route: effective.route_id, model: effective.model, agent,
    }));
    const metadataRevision = resolved?.deployment?.factsRevision;
    if (!resolved?.alias || typeof metadataRevision !== 'string' || !metadataRevision
        || metadataRevision.length > 256 || /[\u0000-\u001f\u007f]/.test(metadataRevision)) {
      return { kind: 'unservable', agent, reason: 'model_metadata_unavailable', source, ..._originFields(origin, mirroredAt) };
    }
    // The route exists, but it is only servable if THIS machine can dial the
    // upstream origin. Same cached, single-flighted probe buildAvailability uses -- no second
    // probe path, and never a header off the route row.
    const upstreamOrigin = require('../model-availability').originOf(resolved.baseUrl);
    if (upstreamOrigin) {
      const verdictFn = typeof d.originVerdict === 'function'
        ? d.originVerdict
        // The LAUNCH read -- a cached verdict of any age is served at once (a stale one
        // revalidates in the background), so only an origin this process never probed awaits a probe.
        // An injected `d.originVerdict` still wins, because tests drive the gate directly.
        : require('../model-availability').originVerdictForLaunch;
      let verdict = null;
      try {
        // originMs = the credential-less upstream-origin verdict.
        verdict = await clock.span('originMs', verdictFn(upstreamOrigin));
      } catch (err) {
        /* REPORT: a probe failure is "no gate", never a refusal. */
        process.stderr.write('[subagent-pick] origin verdict failed: ' + _detail(err) + '\n');
      }
      // Which cache state the launch read answered from (a miss is the only
      // state that waited). Absent/unmeasured reads '' and prints as '-'.
      clock.setOriginCache(verdict && verdict.cache);
      if (verdict && ORIGIN_UNREACHABLE_REACH.has(verdict.reach)) {
        return { kind: 'unservable', agent, reason: 'origin_unreachable', source, ..._originFields(origin, mirroredAt) };
      }
    }
    return {
      kind: 'routed',
      agent,
      model: effective.model,
      routeId: effective.route_id,
      alias: resolved && resolved.alias,
      metadataRevision,
      effort,
      source,
      ..._originFields(origin, mirroredAt),
    };
  } catch (err) {
    if (err && UNSERVABLE_ROUTE_CODES.has(err.code)) {
      // No fallback to another route or model.
      return { kind: 'unservable', agent, reason: err.code, source, ..._originFields(origin, mirroredAt) };
    }
    /* HANDLE: any other resolution throw is a failed read -> no pick. */
    return { kind: 'none', reason: 'read_failed', detail: _detail(err) };
  }
}

/**
 * Re-read the per-agent DEFAULT rung (ctm_session_id empty => Memda answers with the
 * default rung) and mirror it, so a write that crossed CTM's bridge -- or Memda becoming ready
 * after a boot-time stall -- refreshes the local last-known-good. One GET per agent, no session.
 * NEVER rejects: each agent's failure is its own false in the result (the caller chains .finally).
 *
 * `dsh` is reconciled here too, so
 * the user's stored `default:dsh` reaches the mirror and lib/acp/dsh-default-pick.js's first pref
 * rung is live. This loop is the ONLY place 'dsh' joins the reconcile set: it does NOT come from
 * `AGENTS` (line 41) and `resolveSubagentPick` is deliberately not widened -- a dsh lead has no
 * native subagent pick to resolve (no native lane; dsh is an ACP child), so only the mirror
 * backfill needs the third agent. Memda answers `agent=dsh` (brain/delegate-model-prefs-store.js
 * `AGENTS` includes it, and the /api/models/delegate-prefs GET gates on exactly that list), and a
 * failed read for 'dsh' is the same silent false every other agent's failure is.
 * @param {{ mirror?: object, memdaClient?: object, setTimeout?: Function, clearTimeout?: Function }} deps
 * @returns {Promise<{claude:boolean, codex:boolean, dsh:boolean}>} per-agent "the read succeeded"
 */
async function reconcileMirrorDefaults(deps) {
  const d = deps || {};
  const result = { claude: false, codex: false, dsh: false };
  for (const agent of ['claude', 'codex', 'dsh']) {
    try {
      const read = await _readEffective({
        ctmSessionId: '', agent, deps: { memdaClient: d.memdaClient, setTimeout: d.setTimeout, clearTimeout: d.clearTimeout },
      });
      if (!read.ok) continue;
      result[agent] = true;
      await _safeUpsertFromLadder(d.mirror, agent, '', read.ladder);
    } catch (err) {
      /* REPORT: an unexpected throw here is a failed reconcile for this agent only, never a rejection. */
      process.stderr.write('[subagent-pick] mirror reconcile failed agent=' + agent + ': ' + _detail(err) + '\n');
    }
  }
  return result;
}

// 'model = "m"' plus an optional effort line. JSON.stringify is a TOML basic-string quote for
// these inputs (no control characters, no lone backslashes beyond what TOML escapes the same way).
function _roleFileBody(model, effort) {
  return 'model = ' + JSON.stringify(model) + '\n'
    + (effort ? 'model_reasoning_effort = ' + JSON.stringify(effort) + '\n' : '');
}

function _codexPlan(model, effort, dataDir) {
  if (!dataDir) throw new TypeError('planSubagentLaunch: dataDir is required for a codex subagent pick');
  const hash16 = crypto.createHash('sha256').update(model + '\n' + effort).digest('hex').slice(0, 16);
  const rolePath = path.join(dataDir, 'codex-subagent-roles', hash16 + '.toml');
  const codexArgs = [];
  for (const role of CODEX_ROLES) {
    codexArgs.push(
      '-c', 'agents.' + role + '.description=' + JSON.stringify(CODEX_BUILTIN_ROLE_DESCRIPTIONS[role]),
      '-c', 'agents.' + role + '.config_file=' + JSON.stringify(rolePath),
    );
  }
  return {
    env: {},
    deleteEnv: [],
    codexArgs,
    leadProxy: null,
    roleFile: { path: rolePath, contents: _roleFileBody(model, effort) },
    nativeSubagents: '',
  };
}

// The two ROOT config
// overrides that make an injected `collaboration.spawn_agent` call answer `unsupported call` on the
// installed Codex. NOT `--disable multi_agent[_v2]`: for a model whose catalog entry declares
// `multi_agent_version: "v2"` (every GPT-6 model) the session resolves to V2 and the flag form
// is bypassed. `agents.enabled=false` alone is overridden when `features.multi_agent_v2` is on, so
// tokens ship together. The worker deny tokens (lib/session-create/worker-launch-sandbox.js
// codexWorkerDenyArgs) are a separate, unchanged mechanism.
const CODEX_NATIVE_SUBAGENT_DENY_ARGS = Object.freeze([
  '-c', 'agents.enabled=false',
  '-c', 'features.multi_agent_v2.disable_native_tools=true',
]);

// The deny prefix's own version floor lives with every other Codex version fact
// (lib/codex-harness-qualification.js, CODEX_NATIVE_SUBAGENT_DENY_MIN_VERSION).

/**
 * True when a Codex lead's native children cannot be redirected to the stored ROUTED pick, so
 * the launch must unregister the native multi-agent tools. An `inherit` pick means "same as the
 * lead", which a native child already satisfies, so nothing is denied; every Claude pick is env-only.
 * PURE.
 * @param {{kind?: string, agent?: string, reason?: string}|null} pick  resolveSubagentPick() result
 * @returns {boolean}
 */
function nativeSubagentsDenied(pick) {
  return !!pick && pick.kind === 'unservable' && pick.agent === 'codex'
    && pick.reason !== 'codex_inherit_unenforceable';
}

// OpenCode's per-launch carrier. CTM NEVER writes OpenCode's user config or
// state -- the pick rides `OPENCODE_CONFIG_CONTENT`, the inline runtime config OpenCode merges OVER
// its file config for this process only, as an agent-config model for OpenCode's own built-in
// subagents (`general`, `explore`). PURE, apart from reading the string it is handed.
//
//   native   name the pick's model on agent.general.model and agent.explore.model
//   inherit  OpenCode's own default IS "a subagent follows the model of the primary agent that
//            invoked it", so nothing is emitted at all -- and, decisively, no existing
//            OPENCODE_CONFIG_CONTENT in the launch env is rewritten on the way past
//
// `existingConfigContent` is the launch env's current OPENCODE_CONFIG_CONTENT, if any. It is parsed
// as a JSON object and EVERY other key is carried through verbatim. A value that is not a JSON
// object (unparseable, null, an array, a bare scalar) is replaced by `{}` and reported in `applied`
// as `existing_config_unparseable`, so a caller can see that something was discarded rather than
// silently losing it.
function _asConfigObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function opencodeLaunchProjection({ pick, existingConfigContent } = {}) {
  if (!pick || pick.kind !== 'native') return { env: {}, applied: [] };
  const applied = [];
  const raw = existingConfigContent === undefined || existingConfigContent === null ? '' : String(existingConfigContent);
  let config = {};
  if (raw.trim() !== '') {
    let parsed = null;
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = null; // expected: an unparseable existing value is replaced and reported below
    }
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) config = parsed;
    else applied.push('existing_config_unparseable');
  }
  const model = String(pick.model || '');
  const currentAgent = _asConfigObject(config.agent);
  const next = {
    ...config,
    agent: {
      ...currentAgent,
      general: { ..._asConfigObject(currentAgent.general), model },
      explore: { ..._asConfigObject(currentAgent.explore), model },
    },
  };
  applied.push('agent.general.model', 'agent.explore.model');
  return { env: { OPENCODE_CONFIG_CONTENT: JSON.stringify(next) }, applied };
}

// The Memda MCP server for an OpenCode LEAD, carried inline for THIS launch only.
//
// The rule is absolute: CTM NEVER writes `~/.config/opencode/*`. OpenCode merges `OPENCODE_CONFIG_CONTENT`
// OVER its file config for this process only, so the server is injected by extending the very same
// inline document an OpenCode pick already rides (see opencodeLaunchProjection). OpenCode's `mcp`
// entries are LOCAL (stdio) servers: { type: 'local', command: [executable, ...args], enabled: true }.
//
// The entry itself (`memdaMcp`) is the canonical stdio-proxy command resolved by Memda's own
// mcp-integration (`{ command, args }`) -- never a hand-built path (see
// CTM lib/memda-mcp-auto-config.js's opencodeMemdaMcpEntry). `command` is the resolved real node
// binary and `args` is the memda-mcp-stdio.js script; CTM_SESSION_ID / MEMDA_API_TOKEN already ride
// the lead's own env, so nothing else has to be injected here.
//
// PURE: no fs, no env reads. `existingConfigContent` is parsed as a JSON object and EVERY other key
// is carried through verbatim -- including the other servers of an existing `mcp` map. A value that
// is not a JSON object (unparseable, null, an array, a bare scalar) is replaced by `{}` and REPORTED
// to stderr (the same `existing_config_unparseable` fact opencodeLaunchProjection exposes in its
// `applied` list), so a caller can see that something was discarded rather than silently losing it.
// `memdaMcp` null/absent -> null: nothing to add, and the caller keeps whatever it already had.
function opencodeMemdaMcpProjection({ existingConfigContent, memdaMcp } = {}) {
  if (!memdaMcp) return null;
  const command = [memdaMcp.command, ...(Array.isArray(memdaMcp.args) ? memdaMcp.args : [])];
  const raw = existingConfigContent === undefined || existingConfigContent === null ? '' : String(existingConfigContent);
  let config = {};
  if (raw.trim() !== '') {
    let parsed = null;
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = null; // expected: an unparseable existing value is replaced and reported below
    }
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) config = parsed;
    else {
      /* REPORT: the launch's existing inline config could not be parsed and is being discarded. */
      process.stderr.write('[subagent-pick] existing OPENCODE_CONFIG_CONTENT discarded (existing_config_unparseable)\n');
    }
  }
  const next = {
    ...config,
    mcp: {
      ..._asConfigObject(config.mcp),
      'memda': { type: 'local', command, enabled: true },
    },
  };
  return JSON.stringify(next);
}

// A routed OpenCode LEAD's `ctm-lead` provider entry rides the SAME inline
// OPENCODE_CONFIG_CONTENT document the subagent pick and the Memda MCP server ride -- ONE writer,
// one blob, never ~/.config/opencode/*. `configPatch` is prepareLeadRoute's patch
// (`{ provider: { 'ctm-lead': opencodeLeadProvider(...) }, model: 'ctm-lead/lead' }`).
//
// PURE: no fs, no env reads. Same parse/carry-through/report rules as opencodeMemdaMcpProjection
// above: every other key is carried through verbatim, `provider` is DEEP-merged so a launch that
// already holds other providers keeps them, and the top-level `model` ref is set (a stable ref --
// the route/wire model live inside the provider entry, not the ref). A value that is not a
// JSON object (unparseable, null, an array, a bare scalar) is replaced by `{}` and REPORTED to
// stderr. `configPatch` null/absent -> null: nothing to add, and the caller keeps what it had.
function opencodeLeadRouteProjection({ existingConfigContent, configPatch } = {}) {
  if (!configPatch) return null;
  const raw = existingConfigContent === undefined || existingConfigContent === null ? '' : String(existingConfigContent);
  let config = {};
  if (raw.trim() !== '') {
    let parsed = null;
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = null; // expected: an unparseable existing value is replaced and reported below
    }
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) config = parsed;
    else {
      /* REPORT: the launch's existing inline config could not be parsed and is being discarded. */
      process.stderr.write('[subagent-pick] existing OPENCODE_CONFIG_CONTENT discarded (existing_config_unparseable)\n');
    }
  }
  const next = {
    ...config,
    provider: {
      ..._asConfigObject(config.provider),
      ..._asConfigObject(configPatch.provider),
    },
    model: configPatch.model,
  };
  return JSON.stringify(next);
}

//
// The OpenCode 1.x MODEL CARRIER, added to the launch's inline `plugin` array for the ONE switch
// relaunch. 1.x plugin entries are just strings, so an entry is a `file://` URL of a repo file and the
// target rides the spawn env instead (no installer change, no `~/.config/opencode` write).
//
// The URL is derived from THIS module's location, so it points at the checkout CTM is running from.
const OPENCODE_V1_CARRIER_URL = url.pathToFileURL(
  path.join(__dirname, '..', 'opencode-v1-plugin', 'model-carrier.mjs'),
).href;

// PURE: no fs, no env reads. Same parse/carry-through/report rules as opencodeLeadRouteProjection
// above: every other key of the inline document is carried through verbatim, and a value that is not
// a JSON object (unparseable, null, an array, a bare scalar) is replaced by `{}` and REPORTED to
// stderr. `plugin` is the existing array MINUS any entry equal to the carrier URL, PLUS the carrier
// URL — so two calls leave exactly one carrier entry and any other plugin entry survives. A non-array
// `plugin` is replaced by `[]` and reported the same way. Always returns a JSON string.
function opencodeV1CarrierProjection({ existingConfigContent } = {}) {
  const raw = existingConfigContent === undefined || existingConfigContent === null ? '' : String(existingConfigContent);
  let config = {};
  if (raw.trim() !== '') {
    let parsed = null;
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = null; // expected: an unparseable existing value is replaced and reported below
    }
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) config = parsed;
    else {
      /* REPORT: the launch's existing inline config could not be parsed and is being discarded. */
      process.stderr.write('[subagent-pick] existing OPENCODE_CONFIG_CONTENT discarded (existing_config_unparseable)\n');
    }
  }
  const existingPlugins = Array.isArray(config.plugin) ? config.plugin : null;
  if (existingPlugins === null && config.plugin !== undefined) {
    /* REPORT: a non-array plugin list is discarded so the carrier entry has somewhere to live. */
    process.stderr.write('[subagent-pick] existing OpenCode plugin list discarded (plugin_not_array)\n');
  }
  const next = {
    ...config,
    plugin: [...(existingPlugins || []).filter((entry) => entry !== OPENCODE_V1_CARRIER_URL), OPENCODE_V1_CARRIER_URL],
  };
  return JSON.stringify(next);
}

// PURE: the OpenCode session id a RESTORE resumes, read from the launch argv. The value after
// `--session` / `-s`, or after `--session=`. '' when there is none (e.g. `--continue`/`-c`, or a fresh
// launch) — which is exactly the "no carrier" decision the spawn path makes.
function opencodeResumeSessionId(args) {
  const list = Array.isArray(args) ? args : [];
  for (let i = 0; i < list.length; i += 1) {
    const arg = String(list[i] == null ? '' : list[i]);
    if (arg.startsWith('--session=')) return arg.slice('--session='.length);
    if (arg === '--session' || arg === '-s') {
      const next = list[i + 1];
      return next == null ? '' : String(next);
    }
  }
  return '';
}

// The PURE decision
// for the OpenCode 1.x model carrier — a prompted v1 tab switches by park + resume relaunch, and the
// carrier rides the ONE relaunch's inline config + env. Nothing is injected for a fresh tab (its
// `--model` argv already works), a worker, a v2/unreadable binary, or a restore with no session id.
// Returns `spawnEnv` UNCHANGED (same object) unless a carrier was armed, so a caller compares identity.
function opencodeV1CarrierEnv({ agentType, isRestore, agentRole, line, nativeModel, launchLeadRoute, launchArgs, spawnEnv }) {
  if (!spawnEnv || agentType !== 'opencode' || isRestore !== true || agentRole === 'worker' || line !== 'v1') return spawnEnv;
  const target = typeof nativeModel === 'string' && nativeModel
    ? nativeModel
    : (launchLeadRoute && typeof launchLeadRoute === 'object' ? require('./opencode-lead-provider').OPENCODE_LEAD_MODEL_REF : '');
  const sid = opencodeResumeSessionId(launchArgs);
  if (!target || !sid) return spawnEnv;
  return {
    ...spawnEnv,
    OPENCODE_CONFIG_CONTENT: opencodeV1CarrierProjection({ existingConfigContent: spawnEnv.OPENCODE_CONFIG_CONTENT }),
    CTM_OPENCODE_SWITCH_MODEL: target,
    CTM_OPENCODE_SWITCH_SESSION: sid,
  };
}

// OpenCode 2.x CTM plugin, carried inline in OPENCODE_CONFIG_CONTENT. 2.x plugin entries are objects
// `{ package, options }` and the package must be an absolute DIRECTORY (a single file path is skipped),
// so the entry points at this repo directory and OpenCode loads its `server.js`. Nothing is
// written under ~/.config/opencode: there is no install step and upgrades ship with CTM.
const OPENCODE_V2_PLUGIN_DIR = path.join(__dirname, '..', 'opencode-v2-plugin');

// PURE: no fs, no env reads. Same parse/carry-through/report rules as opencodeV1CarrierProjection
// above: every other key of the inline document survives verbatim, and a value that is not a JSON
// object (unparseable, null, an array, a bare scalar) is replaced by `{}` and REPORTED to stderr.
// `plugins` is the existing array MINUS any entry whose package is this plugin dir, PLUS one
// `{ package: OPENCODE_V2_PLUGIN_DIR, options }` — so two calls leave exactly one entry and any other
// plugin entry survives. A non-array `plugins` is replaced by `[]` and reported the same way. When the
// caller passes `options.switch_model`, the inline `model` is set too. Always
// returns a JSON string.
function opencodeV2PluginProjection({ existingConfigContent, options } = {}) {
  const raw = existingConfigContent === undefined || existingConfigContent === null ? '' : String(existingConfigContent);
  let config = {};
  if (raw.trim() !== '') {
    let parsed = null;
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = null; // expected: an unparseable existing value is replaced and reported below
    }
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) config = parsed;
    else {
      /* REPORT: the launch's existing inline config could not be parsed and is being discarded. */
      process.stderr.write('[subagent-pick] existing OPENCODE_CONFIG_CONTENT discarded (existing_config_unparseable)\n');
    }
  }
  const existingPlugins = Array.isArray(config.plugins) ? config.plugins : null;
  if (existingPlugins === null && config.plugins !== undefined) {
    /* REPORT: a non-array plugin list is discarded so the CTM plugin entry has somewhere to live. */
    process.stderr.write('[subagent-pick] existing OpenCode plugins list discarded (plugins_not_array)\n');
  }
  const kept = (existingPlugins || []).filter((entry) => !(entry && typeof entry === 'object' && entry.package === OPENCODE_V2_PLUGIN_DIR));
  const next = { ...config, plugins: [...kept, { package: OPENCODE_V2_PLUGIN_DIR, options }] };
  const sw = options && typeof options === 'object' ? options.switch_model : null;
  if (sw && typeof sw === 'object') next.model = String(sw.model && sw.model.providerID) + '/' + String(sw.model && sw.model.id);
  return JSON.stringify(next);
}

// PURE: the switch target of a v2 RESTORE launch, derived EXACTLY like opencodeV1CarrierEnv's target:
// a native `provider/model` pick wins, else a routed relaunch's fixed ref ctm-lead/lead, else ''. ''
// means "no switch" -- a fresh launch, a worker, or a restore with no target at all.
function opencodeV2SwitchTarget({ isRestore, nativeModel, launchLeadRoute } = {}) {
  if (isRestore !== true) return '';
  if (typeof nativeModel === 'string' && nativeModel) return nativeModel;
  if (launchLeadRoute && typeof launchLeadRoute === 'object') return require('./opencode-lead-provider').OPENCODE_LEAD_MODEL_REF;
  return '';
}

// PURE: split a target ref at the FIRST '/' into the 2.x plugin's `switch_model` argument. null
// for a missing ref, no '/', an empty side, or an empty session id -- the cases where nothing may be
// switched (an unqualified target simply carries no `switch_model`, it is never guessed).
function opencodeV2SwitchModel(target, sessionID) {
  if (typeof target !== 'string' || !target) return null;
  const sid = String(sessionID == null ? '' : sessionID);
  if (!sid) return null;
  const at = target.indexOf('/');
  if (at <= 0 || at === target.length - 1) return null;
  const providerID = target.slice(0, at);
  const id = target.slice(at + 1);
  if (!providerID || !id) return null;
  return { sessionID: sid, model: { providerID, id } };
}

// PURE: the `switch_model` a v2 plugin env carries (or null), read from the SAME inline blob OpenCode
// receives -- so the spawn diagnostic can never disagree with what the plugin was handed.
function opencodeV2SwitchModelOf(spawnEnv) {
  if (!spawnEnv) return null;
  let config = null;
  try {
    config = JSON.parse(String(spawnEnv.OPENCODE_CONFIG_CONTENT || ''));
  } catch {
    /* expected: a blob that is not JSON is one the projection never wrote, so it carries no switch */
    return null;
  }
  const entries = config && typeof config === 'object' && Array.isArray(config.plugins) ? config.plugins : [];
  const mine = entries.find((e) => e && typeof e === 'object' && e.package === OPENCODE_V2_PLUGIN_DIR);
  const sw = mine && mine.options && typeof mine.options === 'object' ? mine.options.switch_model : null;
  return sw && typeof sw === 'object' ? sw : null;
}

// PURE: the OpenCode 2.x spawn-path decision, the v2 twin of opencodeV1CarrierEnv above. Every v2 LEAD
// launch carries the plugin, so unlike the 1.x carrier this is not gated on a restore. Returns
// `spawnEnv` UNCHANGED (same object) unless agentType==='opencode', agentRole!=='worker', line==='v2'
// and the launch argv names a session id (`--session ses_…` is on every v2 launch); then
// `{ ...spawnEnv, OPENCODE_CONFIG_CONTENT: projection }` carrying identity from the same spawn env.
// A RESTORE also carries `switch_model` (native target, else ctm-lead/lead) -- the project-
// ion then sets the inline `model` too, so a never-prompted tab is seeded and an existing one switched.
function opencodeV2PluginEnv({ agentType, isRestore, agentRole, line, nativeModel, launchLeadRoute, launchArgs, spawnEnv }) {
  if (!spawnEnv || agentType !== 'opencode' || agentRole === 'worker' || line !== 'v2') return spawnEnv;
  const sessionId = opencodeResumeSessionId(launchArgs);
  if (!sessionId) return spawnEnv;
  const options = {
    ctm_port: String(spawnEnv.CTM_PORT || ''),
    ctm_session_id: String(spawnEnv.CTM_SESSION_ID || ''),
    process_generation: String(spawnEnv.CTM_MODEL_PROCESS_GENERATION || ''),
    session_id: sessionId,
  };
  const switchModel = opencodeV2SwitchModel(opencodeV2SwitchTarget({ isRestore, nativeModel, launchLeadRoute }), sessionId);
  if (switchModel) options.switch_model = switchModel;
  return { ...spawnEnv, OPENCODE_CONFIG_CONTENT: opencodeV2PluginProjection({ existingConfigContent: spawnEnv.OPENCODE_CONFIG_CONTENT, options }) };
}

/**
 * PURE: no fs, no env reads. Same input -> same output.
 * @param {{ kind: string, agent?: 'claude'|'codex'|'opencode', model?: string, effort?: string }|null} pick
 * @param {{ agent?: 'claude'|'codex'|'opencode', leadRoute?: object|null, dataDir?: string, codexVersion?: string,
 *            existingConfigContent?: string }} options
 *   `codexVersion` is the version of the Codex binary THIS launch spawns (''/absent = unknown). The
 *   deny prefix carries a config key that older Codex builds cannot load, so it is applied only at or
 *   above CODEX_NATIVE_SUBAGENT_DENY_MIN_VERSION; an unknown version never denies.
 * @returns {{ env: Record<string,string>, deleteEnv: string[], codexArgs: string[],
 *            leadProxy: null|{alias:string}, roleFile: null|{path:string, contents:string},
 *            nativeSubagents: ''|'disabled' }}
 */
function planSubagentLaunch(pick, options) {
  const opts = options || {};
  // A Codex pick that resolves `unservable` for any reason OTHER than
  // `codex_inherit_unenforceable` is a ROUTED stored lane native children cannot reach, so this
  // launch refuses them: the deny prefix rides the SAME `codexArgs` prepend as a native role file,
  // with no env, no role file and no lead proxy. Only when this launch's own Codex is
  // new enough to know the config key. Unknown = not denied, so the compare's `null` (an unparseable
  // side) is excluded EXPLICITLY: `null >= 0` is true in JavaScript (relational comparison coerces
  // null to 0), so relying on the bare `>=` would deny every unprobed launch.
  const codexVersionRank = compareSemver(opts.codexVersion, CODEX_NATIVE_SUBAGENT_DENY_MIN_VERSION);
  if (nativeSubagentsDenied(pick) && codexVersionRank !== null && codexVersionRank >= 0) {
    return {
      env: {},
      deleteEnv: [],
      codexArgs: [...CODEX_NATIVE_SUBAGENT_DENY_ARGS],
      leadProxy: null,
      roleFile: null,
      nativeSubagents: 'disabled',
    };
  }
  // kind 'none' | `codex_inherit_unenforceable` | any Claude unservable | a missing pick is the
  // byte-identical baseline: zero env keys, zero argv items, no role file.
  if (!pick || (pick.kind !== 'native' && pick.kind !== 'inherit' && pick.kind !== 'routed')) {
    return { env: {}, deleteEnv: [], codexArgs: [], leadProxy: null, roleFile: null, nativeSubagents: '' };
  }

  const agent = pick.agent || opts.agent;
  const effort = pick.effort ? String(pick.effort) : '';

  if (agent === 'codex') {
    // A native codex pick names the model in a role file; a routed one names the worker
    // alias, which the proxy swaps. Only the routed case reads opts.leadRoute, and
    // resolveSubagentPick already refused a routed codex pick without one.
    const model = pick.kind === 'routed' ? WORKER_MODEL_ALIAS : pick.model;
    return _codexPlan(model, effort, opts.dataDir);
  }

  if (agent === 'opencode') {
    // The OpenCode lane is per-launch inline config only. A native pick names the
    // model on OpenCode's two built-in subagents; an inherit pick emits nothing (see
    // opencodeLaunchProjection). No role file, no argv, no lead proxy.
    const projection = opencodeLaunchProjection({ pick, existingConfigContent: opts.existingConfigContent });
    return { env: projection.env, deleteEnv: [], codexArgs: [], leadProxy: null, roleFile: null, nativeSubagents: '' };
  }

  // The Claude side is env-only. FORCE is what defeats per-call models, Explore and
  // frontmatter; without it a pick would be advisory only.
  if (pick.kind === 'inherit') {
    return {
      env: { CLAUDE_CODE_SUBAGENT_MODEL_FORCE: '1' },
      deleteEnv: [],
      codexArgs: [],
      leadProxy: null,
      roleFile: null,
      nativeSubagents: '',
    };
  }
  if (pick.kind === 'native') {
    return {
      env: { CLAUDE_CODE_SUBAGENT_MODEL: pick.model, CLAUDE_CODE_SUBAGENT_MODEL_FORCE: '1' },
      deleteEnv: [],
      codexArgs: [],
      leadProxy: null,
      roleFile: null,
      nativeSubagents: '',
    };
  }

  // routed, claude
  const plan = {
    env: { CLAUDE_CODE_SUBAGENT_MODEL: WORKER_MODEL_ALIAS, CLAUDE_CODE_SUBAGENT_MODEL_FORCE: '1' },
    deleteEnv: [],
    codexArgs: [],
    leadProxy: null,
    roleFile: null,
    nativeSubagents: '',
  };
  if (!opts.leadRoute) {
    // The lead is not on the proxy, so the launcher has to put it on one. It registers the
    // native carrier on the built-in `anthropic-oauth` alias and adds the lead's env itself; the
    // lead's own requests pass through byte-for-byte (no ANTHROPIC_DEFAULT_*_MODEL, no --model change).
    //
    // The launcher's carrier is now the native mTLS one, whose
    // transport values (ANTHROPIC_BASE_URL, CLAUDE_CODE_CLIENT_CERT, CLAUDE_CODE_CLIENT_KEY,
    // NODE_EXTRA_CA_CERTS) are written into the private generated `--settings` payload and applied by
    // the CLI itself — NOT injected into the spawn env as ANTHROPIC_AUTH_TOKEN. There is therefore no
    // launcher-owned credential left to protect from a caller's native API key, and the caller's own
    // auth choice stays caller-owned: deleting ANTHROPIC_API_KEY here would silently strip auth the
    // launcher no longer replaces. A NATIVE key remains native; the mTLS certificate is the identity.
    plan.leadProxy = { alias: 'anthropic-oauth' };
  }
  return plan;
}

// The client-visible projection of
// a launch-time pick. `null` means "there is no pick"; a `none` whose reason is `read_failed` is
// projected as an OBJECT so the picker/phone can say WHY the pick is absent instead of a bare null.
// PURE.
//
// `effort` is the effort the spawn
// ACTUALLY wrote into a Codex NATIVE CHILD role file (`_codexPlan`'s model_reasoning_effort), never
// the saved preference. null = the native-role path applies no effort at all (or the value is
// unknown); '' = a KNOWN "no role effort override" -- the role file has no effort line, which is NOT
// a promise that the child runs at its model default (Codex role config preserves any previously
// resolved effort, and an implicit child may inherit/request the CLI default); a bounded identifier
// = the effort the role file named.
//
// BOTH Codex native and Codex ROUTED install that role file (a routed child is the lead's native
// child whose request the proxy re-targets -- it is NOT an independent worker_sessions recipe), so both
// carry a native-role effort. Claude -- native, inherit or routed -- is env-only
// (CLAUDE_CODE_SUBAGENT_MODEL[_FORCE]) and applies no effort, and a none/unservable pick applies
// nothing. A malformed value (non-string, or a token outside the shared grammar) is NEVER reported
// as a known effort -- it reads as unknown rather than inventing a claim about the role file. PURE.
function _nativeRoleEffort(kind, agent, effort, unknownStaysNull) {
  if (kind !== 'native' && kind !== 'routed') return null;
  if (String(agent || '') !== 'codex') return null;
  if (effort === null || effort === undefined) return unknownStaysNull ? null : '';
  if (typeof effort !== 'string') return null;
  if (effort === '' || isValidEffort(effort)) return effort;
  return null;
}

function appliedNativeEffort(pick) {
  if (!pick || typeof pick !== 'object') return null;
  return _nativeRoleEffort(pick.kind, pick.agent, pick.effort, false);
}

function projectSubagentPick(subagentPick) {
  if (!subagentPick || typeof subagentPick !== 'object') return null;
  if (subagentPick.kind !== 'none') {
    return {
      kind: subagentPick.kind,
      model: String(subagentPick.model || ''),
      effort: appliedNativeEffort(subagentPick),
      source: String(subagentPick.source || ''),
      origin: String(subagentPick.origin || ''),
      ...(subagentPick.reason ? { reason: subagentPick.reason } : {}),
      // The fact the LAUNCH recorded, never a re-derivation from today's rule. The
      // key is additive and only present when this launch actually carried the deny ('' is the
      // separate "known not denied" state, null/absent = unknown) -- a session launched before the
      // deny existed must never be described as denied.
      ...(typeof subagentPick.nativeSubagents === 'string' ? { native_subagents: subagentPick.nativeSubagents } : {}),
    };
  }
  return subagentPick.reason && subagentPick.reason !== 'vendor'
    ? { kind: 'none', reason: String(subagentPick.reason) } : null;
}

// The SAME projection for a persisted `session_subagent_pick_launch` row, so
// an adopted lead (whose spawn env is gone) is described by what it was actually launched with.
// A NULL stored effort is UNKNOWN (pre-v50 rows) and is never coerced to ''; a malformed or
// inapplicable stored value (Claude row, none/unservable row) never claims a native-role override.
// The value is NEVER filled from today's saved preference. PURE.
function projectLaunchRow(row) {
  if (!row || typeof row !== 'object') return null;
  if (row.kind === 'none') {
    return row.reason && row.reason !== 'vendor' ? { kind: 'none', reason: String(row.reason) } : null;
  }
  return {
    kind: row.kind,
    model: String(row.model || ''),
    effort: _nativeRoleEffort(row.kind, row.agent, row.effort, true),
    source: String(row.source || ''),
    origin: String(row.origin || ''),
    ...(row.reason ? { reason: row.reason } : {}),
    // What the persisted launch DID about native sub-agents. null = a pre-v58
    // row (unknown), '' = a known "not denied", 'disabled' = this launch carried the deny prefix.
    // A malformed stored value never claims a deny -- the WRITE validates, the read does not trust.
    native_subagents: row.native_subagents === '' || row.native_subagents === 'disabled' ? row.native_subagents : null,
  };
}

module.exports = {
  resolveSubagentPick,
  reconcileMirrorDefaults,
  readMeasuredRulePick,
  applyMeasuredRulePick,
  planSubagentLaunch,
  nativeSubagentsDenied,
  CODEX_NATIVE_SUBAGENT_DENY_ARGS,
  CODEX_NATIVE_SUBAGENT_DENY_MIN_VERSION,
  opencodeLaunchProjection,
  opencodeMemdaMcpProjection,
  opencodeLeadRouteProjection,
  opencodeV1CarrierProjection,
  opencodeResumeSessionId,
  opencodeV1CarrierEnv,
  OPENCODE_V1_CARRIER_URL,
  opencodeV2PluginProjection,
  opencodeV2PluginEnv,
  opencodeV2SwitchModel,
  opencodeV2SwitchTarget,
  opencodeV2SwitchModelOf,
  OPENCODE_V2_PLUGIN_DIR,
  appliedNativeEffort,
  projectSubagentPick,
  projectLaunchRow,
  SUBAGENT_PICK_READ_TIMEOUT_MS,
  MEASURED_RULE_READ_TIMEOUT_MS,
  CODEX_BUILTIN_ROLE_DESCRIPTIONS,
};
