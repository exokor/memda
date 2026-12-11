'use strict';

//
// A LEAD'S NATIVE SUBAGENT CONFIGURATION IS PINNED AT ITS OWN LAUNCH, NOT AT DELEGATION TIME.
// CTM's planSubagentLaunch writes the lead's launch-time pick into the running lead process --
// Codex role files (`agents.<role>.config_file`, which Codex applies AFTER an explicit spawn
// model/effort) and Claude's CLAUDE_CODE_SUBAGENT_MODEL[_FORCE] env. Changing the SAVED pick
// therefore cannot change what the already-running process forces: Memda could answer "spawn
// model B" while the process still pins A, and the lead would silently run A.
//
// This leaf is the ONE decider for that conflict. It is pure (no I/O, no CTM call, no store
// read) and it is only ever consulted for a NATIVE answer (resolved.lane === 'native'):
//   - an ordinary routed worker is an independent process with its own model/harness, so a
//     lead-side native pin can never affect it -- routed selection bypasses this module;
//   - a known pin that conflicts is a TYPED refusal with zero worker POST and no fallback,
//     never a silent substitution and never an automatic relaunch;
//   - "same as the lead" is a model CHOICE, not the absence of one: a native answer that
//     explicitly inherited the lead's model (Codex resolves it to model:null) still conflicts
//     with a pin that installs a model, because Codex applies its role file AFTER the spawn
//     model and a routed launch forces the alias -- omitting the per-call model does not remove
//     the pin. A MISSING/undefined model is not that choice and is never upgraded into one;
//   - UNKNOWN pin metadata (no projection, an unreadable lookup, a value this
//     module cannot classify) refuses nothing and claims nothing: it passes as unknown, which
//     is not a promise that any particular model/effort was applied.
//
// The launch descriptor this module accepts is the sanitized `native_subagent_launch` CTM
// projects from the resolved LIVE lead session's applied public pick (lib/api/sessions.js's
// handleDelegateParent) and packages/agent/llm/delegate-lead-prefs.js retains from that same lookup.
// Everything is re-whitelisted here, because the value crosses a process boundary: the ONLY
// keys that can ever leave this module are state/agent/kind/model/effort -- plus, for a dsh lead
// only, route_id/model_id (the lead's own live routed pair) -- never env, argv, a token, a
// route token, a private path or any other session property. A dsh session's route object also
// holds its proxy TOKEN (session._dshRoute, dsh-session.js); only the alias and the model id are
// ever projected, and this module would drop a token-sized or malformed value rather than echo it.
//
// TWO SEPARATE FACTS. The LEAD'S HARNESS is known whenever the resolved live lead reported one,
// even when no pin applies ({state:'unknown', agent}) -- it is what a native helper would run on.
// The PIN (model/effort) is only ever known for a launch class that installs one. A
// `kind:'routed'` model is the launch-time CONFIGURED TARGET snapshot: that launch's native role
// forces the reserved worker alias and the live target may have moved since, so it describes what
// was configured at launch, never the model a subagent actually consumed.
//
// ONE LEAD HARNESS HAS NO NATIVE LANE AT ALL: a DeepSeek Harness lead. CTM cannot pin the
// model of dsh's own sub-agent tool, so its native answer is refused by the lead's own harness
// before any pin is compared -- see DSH_LEAD_AGENT below.

// Reason codes (the `error` field of a typed refusal; the MCP layer renders them as text).
const NATIVE_SELECTION_REQUIRES_RELAUNCH = 'native_selection_requires_relaunch';
const NATIVE_DELEGATE_HARNESS_MISMATCH = 'native_delegate_harness_mismatch';

const RELAUNCH_NEXT_STEP = 'Relaunch the lead to apply its native pick, or explicitly choose a routed worker.';

// The applied launch CLASSES that install an override in the running lead process. `none` (no
// pick / vendor rung) and `unservable` (a pick CTM refused to install) are deliberately absent:
// they pin nothing, so a requested model is not overridden by them.
const PINNING_KINDS = new Set(['native', 'routed', 'inherit']);
// An OpenCode lead is
// a live lead too, and its native helper runs on OpenCode, so its harness and its pin are reported
// through exactly this sanitizer. The tool does NOT accept `opencode` as a worker harness (that
// anti-goal is unchanged) -- see the harness comparison below for what that means. dsh joins the
// same way: its harness is reported here so the refusal below can key on it.
const KNOWN_AGENTS = new Set(['codex', 'claude', 'opencode', 'dsh']);
// The harnesses a caller can actually REQUEST through memda_delegate_implementation
// (normalizeWorkerExecutionOptions). A lead harness outside this set (OpenCode) can never be equal
// to a request, so comparing against it would report every native answer as a cross-harness
// mismatch and hide the model/effort pin conflict this module exists to surface.
const REQUESTABLE_HARNESSES = new Set(['codex', 'claude']);
// A DeepSeek Harness lead delegates
// through ROUTED WORKERS ONLY. CTM cannot pin the model of dsh's own sub-agent tool, so no native
// answer describes anything a dsh lead could spawn: every native answer for it is the typed mismatch
// refusal below -- never a Claude model, never a silent substitution, and never a fallback to
// another lane. Unlike the OpenCode case there is no "same harness" native answer to preserve.
const DSH_LEAD_AGENT = 'dsh';
const DSH_ROUTED_ONLY_NEXT_STEP = 'A DeepSeek Harness lead delegates through routed workers only: name route/model (or route alone) to run an explicitly routed claude/codex worker.';
// 'inherit' is the Claude native lane's own literal for "same model as the lead" (CTM's
// resolveFromEffectivePref); a request for it matches an already-inheriting launch, so it is
// never treated as a specific model a routed alias/FORCE would override.
const INHERIT_MODEL = 'inherit';
const MAX_TOKEN_LENGTH = 200;

// A bounded, control-character-free token, or '' when the value cannot be shown as one. A
// malformed value is never echoed back as a known fact.
function _token(value, max = MAX_TOKEN_LENGTH) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > max) return '';
  return /[\u0000-\u001f\u007f]/.test(trimmed) ? '' : trimmed;
}

/**
 * The two additive fields: the LEAD's own live routed target, carried by the projection for a
 * dsh lead ONLY. Returns {} for every other harness, and {} for a value this module cannot show as
 * a bounded token -- an unreadable pair is exactly the absence the inherit rung refuses on
 * (`lead_route_unknown`), never a blank string the caller could mistake for a real model. PURE.
 */
function _dshLeadRoute(knownAgent, launch) {
  if (knownAgent !== DSH_LEAD_AGENT) return {};
  const routeId = _token(launch.route_id);
  const modelId = _token(launch.model_id);
  const fields = {};
  if (routeId) fields.route_id = routeId;
  if (modelId) fields.model_id = modelId;
  return fields;
}

/**
 * The sanitized descriptor of a lead's applied native launch constraints. PURE.
 * @param {unknown} launch whatever arrived as native_subagent_launch (or nothing at all)
 * @returns {{state:'known',agent:'codex'|'claude'|'opencode'|'dsh',kind:string,model:string,effort:string|null,route_id?:string,model_id?:string}
 *   | {state:'unknown',agent?:'codex'|'claude'|'opencode'|'dsh',route_id?:string,model_id?:string}}
 *   exactly these keys, nothing else: an unknown pin keeps the lead's own harness (`agent`) when it
 *   is known, and only `state` when it is not. `route_id`/`model_id` appear only for a dsh lead
 *   (the inherit-lead rung's own input), and only when both are bounded tokens.
 */
function nativeLaunchConstraints(launch) {
  if (!launch || typeof launch !== 'object' || Array.isArray(launch)) return { state: 'unknown' };
  const agent = _token(launch.agent, 32);
  const knownAgent = KNOWN_AGENTS.has(agent) ? agent : '';
  // A dsh lead's own routed pair rides the same descriptor: it is what an empty ladder
  // inherits, and it is NOT a native pin -- it is reported even when no pin applies.
  const leadRoute = knownAgent ? _dshLeadRoute(knownAgent, launch) : {};
  // An unknown pin still carries the lead's own harness when it is known; an unrecognized agent
  // (or none at all) is dropped rather than echoed.
  if (launch.state !== 'known') return { state: 'unknown', ...(knownAgent ? { agent: knownAgent } : {}), ...leadRoute };
  if (!knownAgent) return { state: 'unknown' };
  const kind = _token(launch.kind, 32);
  if (!PINNING_KINDS.has(kind)) return { state: 'unknown', agent: knownAgent, ...leadRoute };
  const model = _token(launch.model);
  if (launch.model && !model) return { state: 'unknown', agent: knownAgent, ...leadRoute };
  // null = unknown/not applicable; '' = a KNOWN "no role effort override"; a bounded token =
  // the effort the launch actually installed. Anything else is not a claim this module can make.
  let effort = null;
  if (typeof launch.effort === 'string') {
    effort = _token(launch.effort, 32);
    if (launch.effort && !effort) return { state: 'unknown', agent: knownAgent, ...leadRoute };
  } else if (launch.effort !== null && launch.effort !== undefined) {
    return { state: 'unknown', agent: knownAgent, ...leadRoute };
  }
  return { state: 'known', agent, kind, model, effort, ...leadRoute };
}

function _modelRefusal(constraints, requestedModel) {
  return {
    error: NATIVE_SELECTION_REQUIRES_RELAUNCH,
    requested_model: requestedModel,
    configured_model: constraints.model,
    reason: 'model_pinned',
    next_step: RELAUNCH_NEXT_STEP,
  };
}

/**
 * The native-selection guard. PURE. Called ONLY for a native answer, immediately before it is
 * returned; a routed answer never reaches this module.
 * @param {{launch?:unknown, resolved?:{model?:string|null,effort?:string},
 *   agent?:'claude'|'codex', effort?:string}} input
 *   launch   -- the lead's applied native launch metadata (native_subagent_launch)
 *   resolved -- resolveDelegateArgs()' native answer ({model, source, effort?})
 *   agent    -- the requested worker CLI (normalizeWorkerExecutionOptions().agent)
 *   effort   -- the caller's explicit `effort` (undefined/'' when the call named none)
 * @returns {{ok:true,constraints:object} | {ok:false,constraints:object,refusal:object}}
 */
function checkNativeDelegateSelection({ launch, resolved, agent, effort } = {}) {
  const constraints = nativeLaunchConstraints(launch);
  const requestedAgent = agent === 'codex' || agent === 'claude' ? agent : '';

  // FIRST, for EVERY native answer whose lead harness is dsh -- a known pin, an unknown one, or
  // bare launch metadata alike (this module is only ever consulted for a native answer). There is no
  // native configuration a DeepSeek Harness lead could run, so no pin comparison could ever make the
  // answer acceptable: the refusal is the lead's own harness, not a conflict with what was asked
  // for. Nothing is substituted -- the remedy is an explicitly routed worker.
  if (constraints.agent === DSH_LEAD_AGENT) {
    return {
      ok: false,
      constraints,
      refusal: {
        error: NATIVE_DELEGATE_HARNESS_MISMATCH,
        // Only reported when the call actually named a worker harness: the refusal does not depend
        // on one (a bare call is refused the same way), and an empty string would name nothing.
        ...(requestedAgent ? { requested_agent: requestedAgent } : {}),
        configured_agent: DSH_LEAD_AGENT,
        reason: 'lead_routed_only',
        next_step: DSH_ROUTED_ONLY_NEXT_STEP,
      },
    };
  }

  // HARNESS FIRST, whenever the ACTUAL lead harness is known -- including an unknown pin, where
  // the harness is still a known fact. A native helper runs on the lead's own harness, so a
  // cross-harness request is the one refusal a relaunch cannot fix: the remedy is an explicitly
  // routed worker. Nothing about the pin is claimed by this refusal.
  //
  // Only compared when the lead's harness is one the caller could have requested at all
  // (REQUESTABLE_HARNESSES): an OpenCode lead's harness can never equal a request, and refusing
  // there would mask the pin conflict with an unfixable-by-relaunch harness error.
  if (requestedAgent && REQUESTABLE_HARNESSES.has(constraints.agent) && requestedAgent !== constraints.agent) {
    return {
      ok: false,
      constraints,
      refusal: {
        error: NATIVE_DELEGATE_HARNESS_MISMATCH,
        requested_agent: requestedAgent,
        configured_agent: constraints.agent,
        reason: 'harness_pinned',
        next_step: 'A native helper runs on the lead\'s own harness (' + constraints.agent
          + '); relaunching the lead cannot change that -- name route/model (or route alone) to use an explicitly routed worker on another harness.',
      },
    };
  }

  // Everything below is about the PIN, so it only applies to a known pin.
  if (constraints.state !== 'known') return { ok: true, constraints };

  const requestedModel = _token(resolved && resolved.model);
  // An EXPLICIT inheritance request: Claude's `inherit` literal, or Codex's native `model:null`
  // (resolveFromEffectivePref's inherit lane spawns with no per-call model). `null` is a decision
  // the rung made; `undefined`/absent claims nothing about the model and is NOT an inheritance
  // request, so it is never inferred into one here.
  const inheritRequested = requestedModel === INHERIT_MODEL || (resolved && resolved.model === null);
  // The effort the native answer tells the lead to spawn with: the caller's explicit value wins,
  // else the resolving rung's stored effort, else '' -- the call named no per-call effort, so the
  // lead CLI's own inheritance/default decides it (not automatically the model's default).
  const requestedEffort = String(effort || (resolved && resolved.effort) || '');

  if (inheritRequested) {
    // A launch that installs a model override -- a routed alias/FORCE, or a native role file
    // naming a model -- forces it whatever the spawn asks for, so "same as the lead" is not the
    // running configuration until the lead relaunches. An already-inheriting launch or a native
    // launch with no recorded model supplies no evidence of a conflicting model pin.
    // Nothing here infers equality with the lead's OWN current model -- there is no such evidence.
    if (constraints.kind === 'routed' || (constraints.kind === 'native' && constraints.model)) {
      return { ok: false, constraints, refusal: _modelRefusal(constraints, INHERIT_MODEL) };
    }
  } else if (requestedModel) {
    // A routed/inherit launch installed the reserved worker alias / FORCE, which overrides any
    // per-call model, so no specific native model can take effect until the lead relaunches.
    if (constraints.kind !== 'native') {
      return { ok: false, constraints, refusal: _modelRefusal(constraints, requestedModel) };
    }
    if (constraints.model && constraints.model !== requestedModel) {
      // A null/empty configured model gives no recorded native model pin; that
      // is NOT proof the requested model is the one the lead will run, so it refuses nothing.
      return { ok: false, constraints, refusal: _modelRefusal(constraints, requestedModel) };
    }
  }

  // Codex native children get a role-file effort; a known NON-EMPTY effort the caller does not
  // ask for cannot be changed without a relaunch. An EMPTY configured effort is a known "no role
  // override", and an EMPTY requested effort means the call named none -- the CLI's own
  // inheritance/default decides it, so neither is a claim about the other. Only Codex installs a
  // native role effort (Claude does not, and an OpenCode or DeepSeek Harness lead was answered
  // above), so no other harness is refused on effort; a NULL configured effort is unknown and never
  // claimed equal to the requested one.
  if (constraints.agent === 'codex' && (constraints.kind === 'native' || constraints.kind === 'routed')
      && constraints.effort && constraints.effort !== requestedEffort) {
    return {
      ok: false,
      constraints,
      refusal: {
        error: NATIVE_SELECTION_REQUIRES_RELAUNCH,
        requested_effort: requestedEffort,
        configured_effort: constraints.effort,
        reason: 'effort_pinned',
        next_step: RELAUNCH_NEXT_STEP,
      },
    };
  }

  return { ok: true, constraints };
}

/**
 * Render a refusal as the thrown Error the MCP tools/call catch turns into `isError: true` text
 * (same JSON-body-in-message idiom as llm/worker-delegate-args.js's delegateArgsError). PURE.
 * @param {object} refusal the `refusal` of a {ok:false} guard result
 * @returns {Error} with `code` and `body` set for a caller that reads them directly
 */
function nativeSelectionRefusalError(refusal) {
  const safe = refusal && typeof refusal === 'object' ? refusal : {};
  const body = {};
  for (const key of ['error', 'requested_model', 'configured_model', 'requested_effort', 'configured_effort',
    'requested_agent', 'configured_agent', 'reason', 'next_step']) {
    // An empty requested/configured value is still a fact worth reporting ('' = the call named no
    // per-call effort -- the lead CLI's inheritance/default decides -- or the launch installed no
    // role override; 'inherit' is the semantic label for an explicit same-as-lead request), so it
    // is kept, not dropped.
    if (typeof safe[key] === 'string') body[key] = safe[key];
  }
  if (!body.error) body.error = NATIVE_SELECTION_REQUIRES_RELAUNCH;
  if (!body.next_step) body.next_step = RELAUNCH_NEXT_STEP;
  const error = new Error(JSON.stringify(body));
  error.code = body.error;
  error.body = body;
  return error;
}

module.exports = {
  nativeLaunchConstraints,
  checkNativeDelegateSelection,
  nativeSelectionRefusalError,
  NATIVE_SELECTION_REQUIRES_RELAUNCH,
  NATIVE_DELEGATE_HARNESS_MISMATCH,
  RELAUNCH_NEXT_STEP,
  // The dsh lead's own harness and its one refusal sentence, shared with the inherit-lead
  // rung (delegate-lead-prefs.js resolveInheritLead) so both refusals read identically.
  DSH_LEAD_AGENT,
  DSH_ROUTED_ONLY_NEXT_STEP,
};
