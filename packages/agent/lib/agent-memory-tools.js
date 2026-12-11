'use strict';

// The three SIMPLE memory tools —
// the normal agent surface for scoped memory.
//
// WHY THEY LIVE HERE. mcp-server.js and mcp-contract.js are frozen files (packages/agent/lint/file-size-freeze.json),
// so their dispatch/contract keeps ONE thin row per family and every line of behaviour lives in this
// module — the same seam lib/program-tools.js gives the program doors.
//
// DEPENDENCIES ARE INJECTED, DELIBERATELY. This file is under packages/agent/lib, whose dependency-ladder
// layer may not reach into the rest of memda (lint/dependency-rules.json), so it requires NOTHING
// from memda: mcp-server.js (the memda layer) hands it the collaborators it needs —
// `{ ctmContextClient, recall, brainWrite, briefing, writingPack }`.
//
// IDENTITY IS THE PROXY'S, NEVER AN ARGUMENT. The stdio proxy injects the caller's own
// CODEX_THREAD_ID || CTM_SESSION_ID as `parent_agent_session_id` (llm/worker-mcp-routing.js
// CALLER_CONTEXT_TOOLS) and OVERWRITES any value the model supplied. These tools additionally never
// read `args.session` / `args.cwd` / `args.repository`: with no resolved caller identity they REFUSE
// rather than trust an alternate session the caller named. The identity is then re-resolved against
// CTM's live session map (`GET /api/agent-memory/scope`) on EVERY call — CTM owns the root-only
// policy (a delegated worker is refused there, never mapped onto its lead), and nothing is cached
// here. A scope that is missing, malformed, mismatched, unavailable or CHANGED between the first and
// the second resolution yields a content-free `degraded`/`refused` envelope: no private read and no
// write happens at all.
//
// The public schemas expose no `session`, `repository` or `allow_global`: a mutation can never grant
// itself global scope (explicit global promotion is separate, trusted capture work), and a read of a
// verified global owner note is granted by this module from the trusted context alone.

const path = require('node:path');

// The ONE pure definition of the repository IDs a trusted scope
// may reach. Used only for the NEW-note default scope below — never as a permission: storage still
// re-checks the written scope against the same exact set.
const { canonicalRepositoryId, canonicalRepositoryScopeId } = require('@memda/shared/agent-memory-scoped-repositories');
// Follow-up: the content-free note identity moved OUT of this file
// (which sits exactly on its file-size ratchet) into its own pure leaf, unchanged — see that module.
const { contentFreeNote: _contentFreeNote } = require('./agent-memory-content-free-note');
// The planner-fallback runtime-event writer — a pure leaf, moved out of THIS
// file because it sits on its file-size ratchet (see that module's own header). Required LAZILY at its
// one call site below (import purity: see tests-integration/mcp-contract.test.js) — no top-level read here.

const TOOL_NAMES = Object.freeze(['memda_memory_recall', 'memda_memory_read', 'memda_memory_record']);

// The CLOSED knowledge-type vocabulary of the rule store —
// the ONE type a `{type}` recall may ask for. Declared as a literal here, NOT required from
// `brain/agent-memory-writing.js#TYPES`, because this module deliberately holds no memda module edge of
// its own (see the header: `lint/dependency-rules.json`'s `packages/agent/lib` ladder is a COUNT ratchet, and a
// new lib -> memda require would break it). The pin is a test rather than this comment:
// a test asserts this list IS the store's own `TYPES`.
const RECALL_TYPES = Object.freeze(['writing', 'routing']);

// The closed recall-reason vocabulary, exported as the source CTM's own copy is pinned to a test.
const EMPTY_REASONS = Object.freeze(['planner_declined', 'verifier_withheld', 'no_candidates', 'no_signal_terms', 'budget_omitted', 'candidates_withheld']);

// The recall-recipe flag, read
// per call so a test can toggle process.env between cases. The flag module is required LAZILY
// (inside the reader, the pattern lib/plugin-remote.js already uses in this same module graph):
// tests-integration/mcp-contract.test.js pins this file as import-pure — the contract's module graph
// may contain no fs read but its own allowlist — and requiring lib/env-flags.js at the top would be
// exactly one such read. Deferring costs nothing: the flag cannot matter before the first recall.
//
// The spec is registered with the IDENTICAL literal the CTM broker registers
// (`packages/ctm/lib/agent-memory-broker.js`) — `registerFlag` is idempotent for an identical
// spec and throws on a conflicting one, so the two projects can never silently disagree about what
// the flag means. Default ON; `=0` keeps every turn on the earlier path (no voice block, no
// exemplar ids, the caller's own budget untouched).
let envFlags = null;
function _envFlags() {
  if (envFlags === null) {
    envFlags = require('./env-flags');
    envFlags.registerFlag('MEMDA_JOB_AWARE_CONTEXT', {
      kind: 'bool',
      default: true,
      desc: 'Classify each turn\'s job kind in the recall broker and pass it to memda_memory_recall so '
        + 'owner prose gets the writing pack and a larger budget. Default ON; 0 reverts every family to the '
        + 'earlier recall path.',
    });
  }
  return envFlags;
}
const jobAwareContextOn = () => _envFlags().boolFlag('MEMDA_JOB_AWARE_CONTEXT', true);

// The memory retrieval planner is required LAZILY, for the same import-purity
// reason the two leaves above are — tests-integration/mcp-contract.test.js pins this file's module
// graph, and the contract never calls executeRecall, so nothing here is read at import.
let plannerModule = null;
function _plannerModule() {
  if (plannerModule === null) plannerModule = require('../memory/memory-planner');
  return plannerModule;
}

// The planner's completion seam, taken from the dependency bundle the wiring layer hands in —
// exactly the pattern `deps.routeTask` / `deps.readthrough` already use. It is passed THROUGH to
// `planMemory({ complete })`; tests inject a fake (`deps.planComplete`), production injects the real
// `completeForRole`. The model layer is deliberately NOT required from this module or from
// `memory-planner.js`: `lib/agent-memory-tools.js` already reaches the model layer's strongly connected
// component through `memory/writing-pack.js`, so a direct import edge would close a cycle and push the
// test-reach `largestCycle` ratchet over its checked-in ceiling (tools/test-reach-lint.js). Wiring the
// real seam in the server entry keeps that ratchet at its checked-in 58. Absent a seam, `planMemory`
// answers `planner_unavailable` and the lexical result stands (never a throw).
function _plannerSeam(deps) {
  return typeof deps.planComplete === 'function' ? deps.planComplete : null;
}
// The per-note verifier — module and seam, required/injected exactly as the
// planner's above and LAZILY for the same import-purity reason; `executeRecall` calls it ONCE (its own-size budget) and the step's other lines live in memory-verifier.js#applyVerifier.
let verifierModule = null;
const _verifierModule = () => (verifierModule || (verifierModule = require('../memory/memory-verifier')));
const _verifierSeam = (deps) => (typeof deps.verifyComplete === 'function' ? deps.verifyComplete : null);
// Owner-profile candidates, required lazily like the verifier.
let ownerProfileModule = null;
const _ownerProfileCandidates = (o) => (ownerProfileModule || (ownerProfileModule = require('./agent-memory-owner-profile'))).ownerProfileCandidates(o);

// The owner-voice recipe's own constants. k=5 is the cap; the voice block may
// take at most 75% of the recipe budget, always leaving 400 chars for the scoped notes and the
// two-character separator between the parts.
const VOICE_EXEMPLAR_K = 5;
const VOICE_BUDGET_RESERVE = 400;
const VOICE_BUDGET_SHARE = 0.75;
const CONTEXT_SEPARATOR = '\n\n';

// The voice-correction recorder. The job-kind leaf is required LAZILY for
// the same import-purity reason the flag module above is (tests-integration/mcp-contract.test.js
// pins this file's module graph: the contract may contain no fs read but its own allowlist).
let jobKindModule = null;
function _jobKindModule() {
  if (jobKindModule === null) jobKindModule = require('@memda/shared/job-kind');
  return jobKindModule;
}

// One bounded line per reason, per PROCESS (the turn-route-ledger.js:103-107 pattern), so a
// wrong-path/wrong-arg bug in a silent `catch` leaves a trace instead of a quietly different bound.
// Only the error CLASS rides it — never the message (a message can carry a path or prompt text).
const _loggedCatchReasons = new Set();
function _logCatchOnce(reason, error) {
  if (_loggedCatchReasons.has(reason)) return;
  _loggedCatchReasons.add(reason);
  const cls = error && (error.code || error.name) ? String(error.code || error.name).slice(0, 40) : 'Error';
  console.error(`[agent-memory] catch (reason=${reason} class=${cls})`);
}

// The transport surface this recall arrived on, as the daemon already labels it: the HTTP door
// stamps `context.memoryTelemetry.surface` from `X-Memda-Memory-Surface` (lib/mcp-usage-dispatch.js
// — bounded, honoured only over a bearer-authenticated loopback request, never a tools/call
// argument). CTM's automatic hook sends `automatic`; a direct/stdio call is `explicit`; anything
// unseen (or the stdio-embedded transport, which stamps nothing) is `unknown`.
function _memorySurface(context) {
  const telemetry = context && typeof context === 'object' ? context.memoryTelemetry : null;
  return telemetry && typeof telemetry.surface === 'string' ? telemetry.surface : 'unknown';
}

// Finally: an owner's "that's not me, rewrite it" arrives as an ordinary automatic recall. When the
// turn is owner prose AND the words match a voice-correction cue, the prompt itself is stored as one
// `writing_rule` CANDIDATE. This happens ONLY on the automatic surface, but that
// surface proves who spoke on the socket, NOT that the bytes are the owner's own words — so the
// capture is pending and `memory/writing-pack.js#selectRules` withholds it until a RETAINED source
// proves the owner wrote it. Neither surface can mint a verified rule on its own say-so.
//
// A recording failure is REPORTED out of band (a fixed reason in the log) and adds NOTHING to the
// result's `diagnostics` array: that array carries the closed shared reason vocabulary, and minting a
// new code for a non-fatal capture failure would widen it. The caller-visible outcome is the same as
// "no cue matched": no `recorded_rule_id`.
async function _recordVoiceCorrection(deps, args, context, sessionId) {
  const jobKind = args && args.job_kind;
  if (!jobKind || typeof jobKind !== 'object' || Array.isArray(jobKind)) return null;
  if (jobKind.family !== 'prose' || jobKind.author !== 'owner') return null;
  if (!jobAwareContextOn()) return null;
  // With the writing-note store on, a rule is stated through `memda_writing_rule` or learned by the
  // feedback job, and the pack no longer reads the old rule rows — a candidate written here would be
  // a row nothing serves. The cue capture therefore writes only on the flag-off rollback path.
  if (writingRulesOn()) return null;
  if (_memorySurface(context) !== 'automatic') return null;
  const writingPack = deps && deps.writingPack;
  if (!writingPack || typeof writingPack.recordCorrectionCandidate !== 'function') return null;
  const query = typeof args.query === 'string' ? args.query : '';
  const cue = _jobKindModule().matchVoiceCorrection(query);
  if (!cue) return null;
  try {
    const written = await writingPack.recordCorrectionCandidate({ text: query, cue, session_id: sessionId });
    if (!written || !written.ok) {
      console.error('[agent-memory] voice correction capture failed (reason=correction_record_failed)');
      return null;
    }
    // A repeat of the same correction is the same deterministic row: the brain dedups it, and the
    // caller is told nothing was written rather than handed an id that already existed.
    return written.duplicate ? null : { id: written.id };
  } catch {
    // REPORT: a capture failure never throws on an otherwise successful recall; only a reason code is
    // logged (the error text may carry private prompt content).
    console.error('[agent-memory] voice correction capture failed (reason=correction_record_failed)');
    return null;
  }
}

// The route decision for this turn, or null. The router itself lives in
// packages/agent/memory/task-router.js — which lib/ may not require — so it arrives as an injected seam
// (`deps.routeTask`), exactly like the recall store and the writing pack. A missing seam, a rejected
// call or a malformed answer is "no learned route" (REPORTed out of band), which leaves today's
// job_kind-driven behaviour untouched.
function _routeForTurn(deps, args, query) {
  const routeTask = deps && typeof deps.routeTask === 'function' ? deps.routeTask : null;
  if (!routeTask) return Promise.resolve(null);
  const v1 = args && args.job_kind && typeof args.job_kind === 'object' && !Array.isArray(args.job_kind)
    ? args.job_kind : null;
  const priorRoute = args && args.prior_route && typeof args.prior_route === 'object' && !Array.isArray(args.prior_route)
    ? args.prior_route : null;
  return Promise.resolve(routeTask({ text: typeof query === 'string' ? query : '', v1, priorRoute }))
    .then((decision) => _boundedRoute(decision))
    .catch(() => {
      // REPORT: a routing failure never fails the recall — the turn keeps its job_kind recipe.
      console.error('[agent-memory] task routing failed (reason=task_route_failed)');
      return null;
    });
}

// The route as the response may carry it: a closed shape, bounded, or null. `v1` is deliberately
// dropped here — a v1 decision is "no learned route", so the response (and the broker's ledger) look
// exactly as they did before.
function _boundedRoute(decision) {
  if (!decision || typeof decision !== 'object' || Array.isArray(decision)) return null;
  if (decision.source !== 'knn' && decision.source !== 'sticky') return null;
  if (typeof decision.label !== 'string' || !decision.label) return null;
  return {
    label: decision.label.slice(0, 64),
    source: decision.source,
    probability: typeof decision.probability === 'number' && Number.isFinite(decision.probability)
      ? decision.probability : null,
    router_version: typeof decision.router_version === 'string' ? decision.router_version.slice(0, 64) : null,
  };
}

/**
 * The budget for this turn: the recipe's own notice budget, bounded by the caller's per-label
 * `budgets` map (both in prompt-context characters — the broker reserves the notice wrapper out of
 * what it asks for). Without a route the caller's own `budget` is used, exactly as before.
 */
function _routeBudget(deps, args, route, fallbackBudget) {
  if (!route) return fallbackBudget;
  const budgets = args && args.budgets && typeof args.budgets === 'object' && !Array.isArray(args.budgets)
    ? args.budgets : null;
  const asked = budgets
    ? (Number.isFinite(Number(budgets[route.label])) ? Number(budgets[route.label]) : Number(budgets.default))
    : Number.NaN;
  let recipeBudget = null;
  try {
    recipeBudget = deps && typeof deps.routeRecipe === 'function' ? deps.routeRecipe(route.label) : null;
  } catch (error) {
    // REPORT: a missing recipe table leaves the caller's own budget as the bound — logged once per
    // process, because a wrong-path/wrong-arg `routeRecipe` would otherwise silently widen every turn.
    _logCatchOnce('route_recipe_failed', error);
    recipeBudget = null;
  }
  const recipeCap = recipeBudget && Number.isFinite(Number(recipeBudget.budget)) ? Number(recipeBudget.budget) : Infinity;
  const bounded = Math.min(Number.isFinite(asked) ? asked : fallbackBudget, recipeCap);
  return Math.max(0, Number.isFinite(bounded) ? bounded : fallbackBudget);
}

// The recipe that widens ONE family. Returns null for every other turn — a missing or
// malformed job_kind, a non-owner-prose family, the flag being off, or a caller that supplied no
// writing pack — so those turns run the earlier code path untouched (buildVoicePack is never even
// called).
//
// `forceOwnerProse` is the ROUTER's verdict. When the kNN/sticky route says owner_prose the
// voice pack is rendered even though v1 (the fallback input) read the turn as something else — the
// route, not the classifier, is what decides the recipe.
//
// `routeSurface` is the surface the ROUTE named — the rule surface (`chat | email |
// document`) that CTM put on `prior_route.surface` (packages/ctm/lib/agent-memory-broker.js:845,
// derived from lib/api/ingress.js:378 `RULE_SURFACE_OF_SINK[sink.surface]`). It is read straight off
// the request (`_priorRouteSurface` below); the route DECISION the response carries is not widened.
function _ownerProseVoice(deps, jobKind, budget, forceOwnerProse = false, routeSurface = null) {
  const kind = jobKind && typeof jobKind === 'object' && !Array.isArray(jobKind) ? jobKind : null;
  const ownerByV1 = Boolean(kind && kind.family === 'prose' && kind.author === 'owner');
  if (!ownerByV1 && !forceOwnerProse) return null;
  const jobKindForPack = kind || { genre: null, surface: null, venue: null };
  return _renderOwnerProseVoice(deps, jobKindForPack, budget, routeSurface);
}

// The surface the route named for this turn, or null. Read from `args.prior_route` — the field CTM
// writes (see `_routeForTurn`, which already forwards the same object to the router) — never from the
// response's own `route`, which is a closed shape (label/source/probability/version) and stays so.
function _priorRouteSurface(args) {
  const priorRoute = args && args.prior_route && typeof args.prior_route === 'object' && !Array.isArray(args.prior_route)
    ? args.prior_route : null;
  const surface = priorRoute && typeof priorRoute.surface === 'string' ? priorRoute.surface.trim() : '';
  return surface || null;
}

// The writing-note store's flag, read through the shared parser (`lib/env-flags.js`)
// like every other flag here. Its ONE owner is `brain/agent-memory-writing.js`; this module cannot
// require it (a `lib/` module may not reach into the rest of memda), so the default is repeated.
const writingRulesOn = () => _envFlags().boolFlag('MEMDA_WRITING_RULES', true);

// The ONE inverse vocabulary map (`packages/shared/owner-sinks.js#sinkOfRuleSurface`).
// Required LAZILY, exactly like `packages/shared/job-kind.js` above — the contract's module graph may add no
// fs read of its own, and deferring costs nothing (it cannot matter before the first recall).
let ownerSinksModule = null;
function _sinkOfRuleSurface(value) {
  if (ownerSinksModule === null) ownerSinksModule = require('@memda/shared/owner-sinks');
  return ownerSinksModule.sinkOfRuleSurface(value);
}

/**
 * The surface the PUSHED voice block is built for. The ROUTE's surface wins, then the
 * classifier's; with the note store ON there is deliberately NO fallback, so a turn that named
 * neither gets the `all` rules and no surface's exemplars — it never silently assumes Slack.
 * With the flag `0` the earlier `'slack'` fallback is kept verbatim, so the flag-off block is
 * byte-for-byte today's.
 *
 * The route names a RULE surface (`chat | email | document`), which is NOT the pack's own
 * vocabulary, so it is translated through the one inverse map before it reaches the pack — otherwise
 * `document` would read as the MESSAGE register (writing-pack.js#registerOfSurface). A route that
 * named nothing falls through to the classifier's own (already sink-vocabulary) surface.
 */
function _voiceSurface(jobSurface, routeSurface) {
  if (!writingRulesOn()) return jobSurface || 'slack';
  return _sinkOfRuleSurface(routeSurface) || jobSurface || null;
}

function _renderOwnerProseVoice(deps, jobKind, budget, routeSurface = null) {
  if (!jobAwareContextOn()) return null;
  const writingPack = deps && deps.writingPack;
  if (!writingPack || typeof writingPack.buildVoicePack !== 'function' || typeof writingPack.renderVoiceRecallBlock !== 'function') return null;
  const pack = writingPack.buildVoicePack({
    genre: jobKind.genre || 'other',
    surface: _voiceSurface(jobKind.surface, routeSurface),
    venue: jobKind.venue || undefined,
    k: VOICE_EXEMPLAR_K,
    buildIndex: false, // never pay the AI-paste index build on the per-prompt path (see writing-pack.js)
  });
  // The block is bounded by the recipe's own slice, so the notes part below can never be squeezed
  // out by a large pack — and the whole prompt_context still fits the caller's budget.
  const voiceBudget = Math.max(0, Math.min(budget - VOICE_BUDGET_RESERVE, Math.floor(budget * VOICE_BUDGET_SHARE)));
  return {
    block: writingPack.renderVoiceRecallBlock(pack, { budget: voiceBudget }),
    exemplarIds: (Array.isArray(pack && pack.exemplars) ? pack.exemplars : []).map((exemplar) => exemplar.id),
  };
}

// The trusted native-memory binding, ALWAYS copied from CTM's authenticated
// scope answer — never from MCP arguments. These bounds mirror the CTM builder's own (a caller who
// supplied an over-long or malformed binding is refused outright rather than truncated to a valid
// prefix, because a shortened locator would name a different file).
const MAX_NATIVE_BINDINGS = 16;
const MAX_NATIVE_ROOTS = 8;
const MAX_NATIVE_PATHS = 64;
const MAX_NATIVE_FIELD = 512;
const MAX_NATIVE_PATH = 4096;
const NATIVE_SOURCES = Object.freeze(['claude-memory', 'codex-memory']);
// The CLOSED vocabulary of CTM builder reason codes that may ride the scope answer. They
// are fixed strings only — a raw error, a path or a source name can never travel as a reason — and
// they are re-allow-listed here so a future CTM that emitted something else could not reach a caller.
const NATIVE_REASON_CODES = Object.freeze([
  'native_binding_unavailable',
  'native_main_root_unproven',
  'native_namespace_ambiguous',
  'native_namespace_unencodable',
  'native_repository_unbound',
  'native_repository_unresolved',
  'native_scope_empty',
  'native_scope_unavailable',
]);
const MAX_NATIVE_REASONS = 8;
// eslint-disable-next-line no-control-regex
const NATIVE_CONTROL_RE = /[\u0000-\u001f\u007f]/;

function _nativeReasons(raw) {
  const list = Array.isArray(raw) ? raw : [];
  const out = [];
  for (const reason of list) {
    if (typeof reason === 'string' && NATIVE_REASON_CODES.includes(reason) && !out.includes(reason)) out.push(reason);
    if (out.length >= MAX_NATIVE_REASONS) break;
  }
  return out;
}

function _nativeAbsolute(value, max) {
  if (typeof value !== 'string' || !value || value.length > max) return null;
  if (NATIVE_CONTROL_RE.test(value)) return null;
  if (!path.isAbsolute(value)) return null;
  // Traversal is rejected on the RAW segments, before normalize() can collapse `/a/../b` into `/b`
  // and hide it from the check below.
  if (value.split(/[\\/]/).includes('..')) return null;
  const normalized = path.normalize(value);
  if (normalized.split(path.sep).includes('..')) return null;
  return normalized.length > 1 && normalized.endsWith(path.sep) ? normalized.slice(0, -1) : normalized;
}

function _nativeNamespace(value) {
  if (typeof value !== 'string' || !value || value.length > MAX_NATIVE_FIELD) return null;
  if (NATIVE_CONTROL_RE.test(value)) return null;
  if (value.includes('/') || value.includes('\\') || value === '.' || value === '..') return null;
  return value;
}

// Validate + normalize ONE provider's native binding array, for THIS enclosing scope.
//
// The set is REJECTED WHOLE when it exceeds the declared binding cap — never silently truncated to
// the first 16, which would hide the fact that the authenticated answer was out of contract. An
// individual binding that is malformed, names an unknown source, or claims a DIFFERENT repository
// than the enclosing scope is DROPPED: a locator is never guessed at, and a binding can never widen
// the caller's reach beyond the repository CTM resolved for it.
function _nativeMemory(raw, scopeRepositoryId) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (raw.version !== 1) return null;
  if (!Array.isArray(raw.bindings)) return null;
  if (raw.bindings.length > MAX_NATIVE_BINDINGS) return null;
  const bindings = [];
  for (const binding of raw.bindings) {
    if (!binding || typeof binding !== 'object' || Array.isArray(binding)) continue;
    if (!NATIVE_SOURCES.includes(binding.source)) continue;
    const repositoryId = _str(binding.repository_id);
    if (!repositoryId || repositoryId.length > MAX_NATIVE_FIELD || NATIVE_CONTROL_RE.test(repositoryId)) continue;
    if (repositoryId !== scopeRepositoryId) continue; // exactly the enclosing scope repository
    if (!Array.isArray(binding.roots) || !Array.isArray(binding.project_paths)) continue;
    if (binding.roots.length > MAX_NATIVE_ROOTS || binding.project_paths.length > MAX_NATIVE_PATHS) continue;
    const roots = binding.roots.map((root) => _nativeAbsolute(root, MAX_NATIVE_PATH));
    const projectPaths = binding.project_paths.map((p) => _nativeAbsolute(p, MAX_NATIVE_PATH));
    if (roots.some((root) => root === null) || projectPaths.some((p) => p === null)) continue;
    if (!roots.length || !projectPaths.length) continue;
    const out = {
      source: binding.source,
      repository_id: repositoryId,
      project_paths: [...new Set(projectPaths)].sort(),
      roots: [...new Set(roots)].sort(),
    };
    if (binding.source === 'claude-memory') {
      const project = _nativeNamespace(binding.project);
      if (!project) continue;
      if (Array.isArray(binding.namespaces) && binding.namespaces.length > MAX_NATIVE_PATHS) continue;
      const namespaces = Array.isArray(binding.namespaces)
        ? binding.namespaces.map((ns) => _nativeNamespace(ns))
        : [project];
      if (namespaces.some((ns) => ns === null)) continue;
      out.project = project;
      out.namespaces = [...new Set(namespaces.length ? namespaces : [project])].sort();
      if (!out.namespaces.includes(project)) out.namespaces.push(project);
      out.namespaces.sort();
    }
    bindings.push(out);
  }
  // The builder's closed reason codes are preserved through normalization (never dropped, never
  // widened): they are the typed omission a recall reports for the native arm.
  return { version: 1, bindings, reasons: _nativeReasons(raw.reasons) };
}

// Canonical, order-independent form of a validated binding set, used ONLY for equality across the two
// scope resolutions. Returns a stable string (never an object) so a comparison can never be fooled by
// object identity.
function _nativeKey(native) {
  if (!native || !Array.isArray(native.bindings) || !native.bindings.length) return '';
  const rows = native.bindings.map((binding) => JSON.stringify([
    binding.source, binding.repository_id, binding.project || '',
    binding.project_paths || [], binding.namespaces || [], binding.roots || [],
  ]));
  rows.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return JSON.stringify(rows);
}

const NOTE_TYPES = ['preference', 'decision', 'procedure', 'project', 'reference'];

const TOOLS = Object.freeze([
  {
    name: 'memda_memory_recall',
    description: 'Recall the scoped memory notes that apply to THIS session and repository: preferences, decisions, procedures and project/reference notes the caller is allowed to see. Use it for ordinary "continue" / "what did we decide" work without naming Memda. Read-only: it never marks a note used and never confirms it. Each canonical note is rendered as its WHOLE stored assertion (the owner\'s own complete paragraph, verbatim) — never a summary and never a clipped quotation. A note that does not fit the budget is omitted whole, never truncated; `included_ids` is exactly what was rendered, and a selected-but-omitted canonical note is reported with its id/revision/kind/scope/sources only (no readable content) — read it in full with memda_memory_read. status degraded/refused means the caller identity, the store or a note\'s source proof could not be resolved and NO private content was read.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'What to recall, in the caller\'s own words (max 8,000 characters)' },
        budget: { type: 'number', description: 'Prompt-context character budget (default 1800, max 8000). 0 renders no context (the notes are still reported as omitted); a negative or non-numeric value refuses with invalid_budget.' },
        limit: { type: 'number', description: 'Maximum notes to consider (default 5, max 10)' },
        job_kind: { type: 'object', description: 'Optional job-kind/v1 classification of the turn (from packages/shared/job-kind.js). Only family "prose" + author "owner" changes anything: the owner-voice pack is rendered into prompt_context and voice_exemplar_ids is added. Omit it for every other turn.' },
        exclude_ids: { type: 'array', items: { type: 'string' }, description: 'Optional: note ids the caller has ALREADY been given since its last compaction (at most 64, each at most 200 characters). They are left out of every leg, including standing guidance, and never spend the caller\'s result budget — another eligible note may be returned in their place. Omit it, or pass an empty list, for the ordinary request.' },
        branch: { type: 'string', description: 'Optional: the Git branch THIS session is checked out on (max 256 characters), so the brief can carry a running fact about it even when the prompt names nothing. Omit for an ordinary turn.' },
        program_ids: { type: 'array', items: { type: 'string' }, description: 'Optional: the program ids THIS session belongs to (at most 32, each at most 128 characters), so the brief can carry a running fact about them. Omit, or pass an empty list, for an ordinary turn.' },
        model_route: { type: 'string', description: 'Optional: the model route THIS session runs (max 256 characters), so the brief can carry a running fact about it. Omit for an ordinary turn.' },
        deadline_ms: { type: 'number', description: 'Internal: the caller\'s remaining deadline in ms (CTM hook only). Omit.' },
        // The last few turns of THIS conversation, as plain text,
        // so the memory planner can resolve a follow-up ("and the second one?") against what was just
        // said. Honoured on the AUTOMATIC per-prompt surface only, never stored, never echoed, and
        // bounded to 4,000 characters — the planner's isolation rule is that it sees the prompt and
        // this tail and nothing else (no note, no id, no scope).
        context_tail: { type: 'string', maxLength: 4000, description: 'Optional: the last few turns of THIS conversation as plain text (max 4,000 characters), so the memory planner can resolve follow-up questions. Honoured only on the automatic per-prompt surface; never stored. Omit for an ordinary request.' },
        // The provider turn key. Ids only (never the prompt text);
        // honoured on the automatic per-prompt surface, never stored, never echoed. The 10% shadow
        // holdout it once keyed is retired (PLANNER_HOLDOUT_RATE = 0), so it changes nothing today.
        prompt_id: { type: 'string', maxLength: 128, description: 'Optional: the provider turn id for THIS turn (max 128 characters). Held for the retired shadow-holdout path and unused today; omit for an ordinary request.' },
      },
      required: ['query'],
    },
  },
  {
    name: 'memda_memory_read',
    description: 'Read ONE scoped memory note by id, including its full stored body and its evidence references. This is the explicit read behind memda_memory_recall: that recall\'s automatic brief shows a short record and, when the note is longer, a `full note: memda_memory_read id=…` line naming this read. Read-only; the note must belong to the caller\'s own session/repository scope.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'The note id returned by memda_memory_recall or memda_memory_record' },
      },
      required: ['id'],
    },
  },
  {
    name: 'memda_memory_record',
    description: 'Record a scoped memory note: action remember (new note), correct (a new revision of an existing note; requires id + expected_revision), or forget (retract a note; requires id + expected_revision + reason). Evidence is REQUIRED for remember/correct: cite the source id, the content revision and the verbatim quote — read the source first, this tool never invents a quote, a source or a revision and never fetches a URL. Notes are written in the caller\'s own session/repository scope; global scope is not reachable from here.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['remember', 'correct', 'forget'], description: 'remember a new note, correct an existing one, or forget it' },
        id: { type: 'string', description: 'The note id (required for correct/forget)' },
        expected_revision: { type: 'number', description: 'The revision the caller last read (required for correct/forget; a stale value refuses)' },
        note: {
          type: 'object',
          // The note is EXTRACTIVE. `body` is the whole owner assertion — one or more
          // COMPLETE contiguous paragraphs of the cited source (max 2,000 characters), never a
          // paraphrase and never a clipped condition. `summary`, `why` and `how_to_apply` must be
          // exact literal subspans of that body (or null when the owner stated no such condition);
          // an unstated condition is null, never invented.
          description: 'The note content, taken verbatim from the cited source. `type` (preference|decision|procedure|project|reference) and its alias `kind` are both accepted.',
          properties: {
            key: { type: 'string', description: 'Stable key for this note within its scope (max 200 characters)' },
            type: { type: 'string', enum: NOTE_TYPES, description: 'Note kind' },
            kind: { type: 'string', enum: NOTE_TYPES, description: 'Alias of type' },
            summary: { type: 'string', description: 'Short statement (max 200 characters) that must be an EXACT subspan of `body` — never a paraphrase' },
            body: { type: 'string', description: 'The owner\'s WHOLE assertion: one or more complete contiguous paragraphs of the cited source (max 2,000 characters), verbatim. A clipped condition is refused.' },
            why: { type: 'string', description: 'Optional rationale; must be an exact subspan of `body`, or null when the owner stated none (never invented)' },
            how_to_apply: { type: 'string', description: 'Optional application condition; must be an exact subspan of `body`, or null when the owner stated none (never invented)' },
            scope: {
              type: 'object',
              description: 'Optional; defaults to the caller\'s repository (or session). A supplied scope must match the caller\'s own trusted identity.',
              properties: {
                kind: { type: 'string', enum: ['session', 'repository', 'global'] },
                id: { type: 'string' },
              },
              required: ['kind', 'id'],
            },
          },
          required: ['key', 'summary', 'body'],
        },
        evidence: {
          type: 'array',
          description: 'Owner-attributed source references backing the note (required for remember/correct; at most 20). At least one reference must carry a `quote` that IS the note\'s whole `body` — that reference authorizes the assertion; a clipped or unrelated quote can never authorize a larger body.',
          items: {
            type: 'object',
            properties: {
              source_id: { type: 'string', description: 'A stored memory id or conversation-v2:<stable_key>' },
              revision: { type: 'string', description: 'The content hash of that source (sha256 hex)' },
              role: { type: 'string', description: 'Must be "user"' },
              quote: { type: 'string', description: 'Verbatim text contained in the source (max 2,000 characters). For the authorizing reference it must equal the note\'s whole `body`.' },
            },
            required: ['source_id', 'revision', 'role', 'quote'],
          },
        },
        reason: { type: 'string', description: 'Why (required for forget; recorded verbatim on the retraction)' },
      },
      required: ['action'],
    },
  },
]);

const OUTPUT_SCHEMAS = Object.freeze({
  memda_memory_recall: { type: 'object', additionalProperties: true },
  memda_memory_read: { type: 'object', additionalProperties: true },
  memda_memory_record: { type: 'object', additionalProperties: true },
});

const ANNOTATIONS = Object.freeze({
  memda_memory_recall: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  memda_memory_read: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  memda_memory_record: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
});

const SCOPE_TIMEOUT_MS = 1000;
const MAX_QUERY = 8000;
const MAX_BUDGET = 8000;
const DEFAULT_BUDGET = 1800;
const MAX_LIMIT = 10;
const DEFAULT_LIMIT = 5;

// The caller's own no-repeat window. CTM's broker names the note ids it
// already handed this session since the session's last compaction (`exclude_ids`); at most 64 ids of
// at most 200 characters each are honoured, and anything else is DROPPED rather than refused — a bad
// hint must never break a recall that works today. An absent or empty list is exactly the earlier
// request: nothing is excluded and no leg behaves differently.
const MAX_EXCLUDE_IDS = 64;
const MAX_EXCLUDE_ID_CHARS = 200;

// The caller's REMAINING DEADLINE (`deadline_ms`, sent by CTM's automatic hook only) bounds the nested
// legs of ONE recall so they cannot add up past the window CTM itself races.
//   * RECALL_BUDGET_MS — MIRRORS lib/population-readthrough.js#RECALL_BUDGET_MS (1500 ms), the
//     read-through's whole-call budget and the outer cap on the fan-out leg. Re-declared rather than
//     imported because this module's dependency ladder is deliberately EMPTY of packages/agent/lib edges (the
//     read-through client is INJECTED as `deps.readthrough`).
//   * LOCAL_RESERVE_MS — the local recall that answers after the fan-out. PROVENANCE: 2× the
//     observed pre-fan-out local recall latency.
//   * MIN_FANOUT_MS — below this there is nothing worth starting: this box answers locally instead.
//   * MAX_DEADLINE_MS — the largest caller deadline this layer will act on. A malformed, non-integer,
//     non-positive or absurd value is IGNORED (never refused): a bad hint must never break a recall
//     that works today.
// The second `_resolveScope` re-check is the SAME CTM call as the first, so the fan-out budget reserves
// exactly the MEASURED duration of this call's own first `_resolveScope` — there is no fixed constant.
const RECALL_BUDGET_MS = 1500;
const LOCAL_RESERVE_MS = 500;
const MIN_FANOUT_MS = 200;
const MAX_DEADLINE_MS = 60000;

// The elapsed-time seam for one call. `deps.now` is injectable (tests); production supplies none, so
// Date.now — the same shape already used elsewhere in this codebase.
function _clock(deps) {
  return deps && typeof deps.now === 'function' ? deps.now : Date.now;
}

// A recall slower than
// this prints ONE content-free line naming its phases, so a 7.5 s `scope_unavailable` can be
// attributed to a phase without an ad-hoc probe. The line is rate-limited to one a minute by
// module-level state, and "now" is the SAME injectable clock the phase timers use, so a test drives the
// window deterministically instead of sleeping.
const SLOW_RECALL_MS = 3000;
const SLOW_RECALL_LOG_INTERVAL_MS = 60000;
let _lastSlowRecallLogAt = null;

/**
 * Print the slow-recall line at most once a minute. Only FIXED codes and counts travel: no query, no
 * note body, no source id, no path and no caller identity can reach the line.
 */
function _emitSlowRecall({ timers, status, reason, at }) {
  if (!(timers.total_ms > SLOW_RECALL_MS)) return;
  if (_lastSlowRecallLogAt !== null && at - _lastSlowRecallLogAt < SLOW_RECALL_LOG_INTERVAL_MS) return;
  _lastSlowRecallLogAt = at;
  console.log('[agent-memory] slow recall'
    + ` scope_ms=${timers.scope_ms} remote_ms=${timers.remote_ms} local_ms=${timers.local_ms}`
    + ` rescope_ms=${timers.rescope_ms} total_ms=${timers.total_ms}`
    + ` status=${status} reason=${reason || 'none'}`);
}

// The once-a-minute window is module state, so a test resets it rather than depending on the order its
// own cases happened to run in. Never called in production.
function _resetSlowRecallLogForTests() {
  _lastSlowRecallLogAt = null;
}
// One line per degraded/refused recall, ≤1 per 10 s; FIXED fields only.
const RECALL_NOT_OK_LOG_INTERVAL_MS = 10000;
let _lastRecallNotOkLogAt = null, _reasonVocab = null;
function _resetRecallNotOkLogForTests() { _lastRecallNotOkLogAt = null; }
function _emitRecallNotOk({ result, surface, planOutcome, remote, recalled, deadlineMs, timers, at }) {
  if ((result.status !== 'degraded' && result.status !== 'refused') || (_lastRecallNotOkLogAt !== null && at - _lastRecallNotOkLogAt < RECALL_NOT_OK_LOG_INTERVAL_MS)) return;
  _lastRecallNotOkLogAt = at; if (_reasonVocab === null) _reasonVocab = require('./mcp-usage-observation');
  const codes = []; for (const d of (Array.isArray(recalled && recalled.diagnostics) ? recalled.diagnostics : [])) { if (codes.length < 4 && d && typeof d.code === 'string' && d.code) codes.push(_reasonVocab.normalizeReason(d.code) || 'other'); }
  const leg = remote ? 'readthrough' : (recalled ? 'local' : 'none'), observation = recalled && recalled.observation && typeof recalled.observation === 'object' ? 1 : 0;
  console.log('[agent-memory] recall not ok'
    + ` status=${result.status} reason=${result.reason || 'none'} surface=${surface || 'unknown'} plan=${planOutcome || 'none'} leg=${leg} recalled=${(recalled && recalled.status) || 'none'} observation=${observation} codes=${codes.join(',') || 'none'}`
    + ` deadline_ms=${deadlineMs === null ? 'none' : deadlineMs} scope_ms=${timers.scope_ms} remote_ms=${timers.remote_ms} local_ms=${timers.local_ms} rescope_ms=${timers.rescope_ms} total_ms=${timers.total_ms}`);
}

// The caller's remaining deadline, read ONLY when it is a positive safe integer no larger than
// MAX_DEADLINE_MS. Anything else is "no deadline" — the explicit-caller path, byte-for-byte as today.
function _resolveDeadlineMs(raw) {
  return Number.isSafeInteger(raw) && raw > 0 && raw <= MAX_DEADLINE_MS ? raw : null;
}

function _str(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : '';
}

// The caller's CTM session id: the proxy-injected `parent_agent_session_id`, then the transport
// context. NEVER `args.session` / `args.cwd` / `args.repository` — an explicit alternate session is
// a claim, not an identity.
function callerSessionId(args = {}, context = {}) {
  for (const value of [args.parent_agent_session_id, context && context.parentAgentSessionId, context && context.ctmSessionId]) {
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
}

// The identity primitives CTM must return, validated strictly: non-empty session/provider ids, a
// non-negative integer generation, a non-empty client, and a repository that is either absent or a
// non-empty string.
function _scopePrimitives(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const sessionId = _str(raw.session_id);
  const providerSessionId = _str(raw.provider_session_id);
  const client = _str(raw.client);
  const generation = Number.isSafeInteger(raw.process_generation) && raw.process_generation >= 0 ? raw.process_generation : null;
  if (!sessionId || !providerSessionId || !client || generation === null) return null;
  let repositoryId = null;
  if (raw.repository_id !== null && raw.repository_id !== undefined) {
    repositoryId = _str(raw.repository_id);
    if (!repositoryId) return null;
  }
  // The SEPARATE nullable PORTABLE repository axis. Validation is
  // STRICT and non-coercing: only a non-blank, untrimmed, control-free, bounded string is accepted; a
  // number, an object, a blank/whitespace-padded value or an over-long value REFUSES the whole scope
  // (exactly as a malformed local repository id does) rather than being coerced into one. It is never
  // aliased to `repositoryId`: a missing portable axis stays null.
  let memoryRepositoryId = null;
  if (raw.memory_repository_id !== null && raw.memory_repository_id !== undefined) {
    memoryRepositoryId = canonicalRepositoryId(raw.memory_repository_id);
    if (!memoryRepositoryId) return null;
  }
  // The trusted native binding is validated/copied here and ONLY here — it rides with the identity
  // CTM resolved, never with an MCP argument. A malformed binding set is dropped to `null` (no native
  // eligibility) rather than partially trusted.
  const nativeMemory = raw.native_memory === undefined || raw.native_memory === null
    ? null
    : _nativeMemory(raw.native_memory, repositoryId);
  if (raw.native_memory !== undefined && raw.native_memory !== null && !nativeMemory) return null;
  return {
    session_id: sessionId,
    provider_session_id: providerSessionId,
    repository_id: repositoryId,
    memory_repository_id: memoryRepositoryId,
    process_generation: generation,
    client,
    native_memory: nativeMemory,
  };
}

function _sameScope(left, right) {
  if (!left || !right) return false;
  return left.session_id === right.session_id
    && left.provider_session_id === right.provider_session_id
    && left.process_generation === right.process_generation
    && left.client === right.client
    && (left.repository_id || null) === (right.repository_id || null)
    // The PORTABLE axis is compared too, so a re-registration or
    // a moved/rebound checkout seen by the SECOND resolution is a `scope_changed` refusal, never a
    // result served under the pre-await identity. `null` is distinct from any string.
    && (left.memory_repository_id || null) === (right.memory_repository_id || null)
    // Identity is re-checked around every await just as provider/generation are: a native binding set
    // that changed (a workspace gained/lost a checkout) must not be used under the old identity.
    && _nativeKey(left.native_memory) === _nativeKey(right.native_memory);
}

// Re-resolve the caller through CTM's live session map (no cache, no historical/DB fallback).
//
// The caller may hand this step the time that is LEFT of its deadline
// (`options.timeoutMs`). Every caller that supplies nothing — `executeRead`, `executeRecord` and the
// second, post-await re-check `executeRecall` makes — keeps the unchanged 1 s, so only the recall's
// FIRST scope call is ever tightened.
async function _resolveScope(deps, callerSession, options = {}) {
  const timeoutMs = Number.isFinite(options && options.timeoutMs) ? Math.max(0, options.timeoutMs) : SCOPE_TIMEOUT_MS;
  let raw;
  try {
    raw = await deps.ctmContextClient.agentMemoryScope(callerSession, { timeoutMs });
  } catch (error) {
    // The scope service could not be reached: a content-free degradation, never a private read.
    return { ok: false, status: 'degraded', reason: 'scope_unavailable' };
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    // The endpoint did not answer with a scope envelope at all (a transport-shaped body): this is a
    // degradation, not CTM saying no.
    return { ok: false, status: 'degraded', reason: 'scope_unavailable' };
  }
  if (raw.ok !== true) {
    // CTM refused the identity (session_unknown / stale_identity / a delegated worker identity / ...).
    return { ok: false, status: 'refused', reason: 'caller_unresolved' };
  }
  const scope = _scopePrimitives(raw);
  if (!scope) return { ok: false, status: 'degraded', reason: 'scope_unavailable' };
  // The answer must be about the caller we asked about: a resolver that hands back some other
  // session is a mismatch, and the caller is refused rather than served that session's memory.
  if (scope.session_id !== callerSession && scope.provider_session_id !== callerSession) {
    return { ok: false, status: 'refused', reason: 'caller_unresolved' };
  }
  return { ok: true, scope };
}

// The one content-free failure envelope every tool shares.
function _failure(status, reason) {
  return {
    status,
    reason,
    notes: [],
    prompt_context: '',
    included_ids: [],
    omitted_count: 0,
    sources: { count: 0, source_ids: [], stale: 0 },
    diagnostics: [{ code: reason }],
  };
}

// The trusted writer context: `allow_global` is ALWAYS false for a mutation, so a note can never
// promote itself to global scope through this surface. Both repository axes are forwarded unchanged,
// so the owner write door sees exactly the identities CTM proved — a native binding still rides beside
// the LOCAL repository id (`_nativeContext` in the store uses only that one).
function _writerIdentity(scope) {
  return {
    session_id: scope.session_id,
    repository_id: scope.repository_id,
    memory_repository_id: scope.memory_repository_id || null,
    allow_global: false,
    native_memory: scope.native_memory || null,
  };
}

// The SURFACE a read arrived on rides BESIDE the proved
// scope, because the exposure counters that answer "which notes did recall return" are keyed on it
// (`identity.surface`, read by brain/agent-memory-recall.js#_noteExposure). It is added only when the
// caller names one: `executeRead`'s identity (and every read-through identity minted on the HOME side,
// memory/population-storage-reads.js#_agentMemoryIdentity) keeps the exact earlier shape, so an
// unlabelled read is counted nowhere rather than counted as a surface it did not arrive on.
function _readerIdentity(scope, surface, focus = null) {
  const identity = {
    session_id: scope.session_id,
    repository_id: scope.repository_id,
    memory_repository_id: scope.memory_repository_id || null,
    allow_global: true,
    native_memory: scope.native_memory || null,
  };
  if (typeof surface === 'string' && surface) identity.surface = surface;
  // This session's own focus axes ride the identity the LOCAL store reads, so the
  // store can brief the caller with its running facts (branch/programs/model route). Each is added
  // ONLY when the caller supplied a bounded value, so an ordinary recall keeps the exact earlier
  // identity object. Never forwarded to the read-through: the wire payload stays the closed projection
  // the home's validateRequest admits.
  if (focus) {
    if (focus.branch) identity.branch = focus.branch;
    if (focus.program_ids) identity.program_ids = focus.program_ids;
    if (focus.model_route) identity.model_route = focus.model_route;
  }
  return identity;
}

// BUDGET SEMANTICS. An OMITTED budget takes the default; an explicitly supplied one is validated
// and never silently swapped for that private default:
//   * 0 is a legitimate "no prompt context" request (the renderer returns '' with the omission counted);
//   * a negative, non-finite or non-number value is a typed `invalid_budget` refusal, so a malformed
//     argument can never be answered with the default budget's content.
// A finite value above the maximum is clamped down.
function _resolveBudget(raw) {
  if (raw === undefined) return { ok: true, value: DEFAULT_BUDGET };
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) return { ok: false };
  return { ok: true, value: Math.min(MAX_BUDGET, Math.floor(raw)) };
}

// `limit` stays tolerant (a nonpositive/malformed value falls back to the declared default), but it
// is always clamped to [1, MAX_LIMIT] so no argument can widen the candidate scan.
function _resolveLimit(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_LIMIT;
  return Math.min(MAX_LIMIT, Math.max(1, Math.floor(n)));
}

// The OPTIONAL `{type}` filter of a recall. Absent / null / blank -> NO filter, which
// is today's answer exactly. A SUPPLIED value must be one of the store's own closed `RECALL_TYPES`; an
// unknown one is REFUSED (`invalid_type`) rather than dropped, so a typo can never turn a typed request
// into an unfiltered recall — the store re-checks the same closed set on arrival, so the two layers
// cannot disagree about what a filter means.
function _resolveType(value) {
  if (value === undefined || value === null) return { ok: true, value: null };
  if (typeof value !== 'string') return { ok: false };
  const type = value.trim();
  if (!type) return { ok: true, value: null };
  return RECALL_TYPES.includes(type) ? { ok: true, value: type } : { ok: false };
}

// The caller's exclusion list, bounded. A non-array, an empty array or a list whose every entry
// is malformed is `null` — "nothing to exclude", never an error and never a partial list padded with
// junk. Non-string and over-long entries are DROPPED (never coerced), duplicates collapse, and the
// list is truncated to MAX_EXCLUDE_IDS (the caller sends most-recently-delivered first, so truncation
// keeps the newest).
function _resolveExcludeIds(raw) {
  if (!Array.isArray(raw)) return null;
  const out = [];
  const seen = new Set();
  for (const id of raw) {
    if (out.length >= MAX_EXCLUDE_IDS) break;
    if (typeof id !== 'string' || !id || id.length > MAX_EXCLUDE_ID_CHARS || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out.length ? out : null;
}

// The caller's OWN focus axes — the
// branch, program ids and model route its tool calls touched — carried on the request so the local
// store can brief it with its running facts even when the prompt names nothing. The SAME bounds CTM's
// broker applies on the way out (packages/ctm/lib/agent-memory-broker.js#optionalFocusFields): a
// string of 1..256 characters with no control character, and at most 32 program ids of at most 128
// characters each. A malformed value is DROPPED (never a refusal — a bad hint must never break a recall
// that works today), and a dropped value adds no key, so an ordinary request is the earlier one.
const MAX_FOCUS_STRING_CHARS = 256;
const MAX_PROGRAM_IDS = 32;
const MAX_PROGRAM_ID_CHARS = 128;

// A bounded, control-character-free string, or '' when the value is absent/malformed. Mirrors the
// broker's `strictField`: an over-long or control-bearing value is DROPPED, never truncated (slicing it
// would name a different subject than the caller meant).
function _focusString(value, max = MAX_FOCUS_STRING_CHARS) {
  if (typeof value !== 'string' || !value || value.length > max) return '';
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(value)) return '';
  return value;
}

// The bounded focus axes off the request, as the keys the local identity carries. Everything absent or
// malformed is simply not present in the answer.
function _focusFields(args) {
  const out = {};
  const branch = _focusString(args.branch);
  if (branch) out.branch = branch;
  const modelRoute = _focusString(args.model_route);
  if (modelRoute) out.model_route = modelRoute;
  if (Array.isArray(args.program_ids)) {
    const ids = [];
    for (const id of args.program_ids) {
      if (ids.length >= MAX_PROGRAM_IDS) break;
      const value = _focusString(id, MAX_PROGRAM_ID_CHARS);
      if (value) ids.push(value);
    }
    if (ids.length) out.program_ids = ids;
  }
  return out;
}

// The recall's OPTIONAL caller arguments and the surface it arrived on,
// resolved together and before any leg of the read. The closed knowledge-type filter is resolved
// BESIDE `limit` and so before the read-through, before the local read and before the route decision —
// an unknown type is a typed refusal of the call, never a widened (unfiltered) recall.
// (no-repeat delivery): the ids the caller already received since its last compaction are honoured by
// EVERY leg — the local store leaves them out of its selection (so an excluded note never spends the
// caller's result budget, and another eligible note takes its place) and the merged answer is filtered
// once more, so a leg this box does not own (the read-through's remote answer) can never hand back a
// note the caller has already seen. The SURFACE the recall arrived on, as
// the transport already labels it — CTM's automatic hook stamps `automatic` and a direct/stdio call
// `explicit` (lib/mcp-usage-dispatch.js stamps `context.memoryTelemetry.surface`). The read-through
// ROUTES on it: `automatic` dials ZERO or ONE machine, every other surface keeps today's member
// fan-out — so a transport that stamped nothing is deliberately NOT `automatic`.
function _recallOptions(args, context) {
  const typeSpec = _resolveType(args.type);
  if (!typeSpec.ok) return { ok: false };
  const excludeIds = _resolveExcludeIds(args.exclude_ids);
  return {
    ok: true,
    recallType: typeSpec.value,
    excludeIds,
    excluded: excludeIds ? new Set(excludeIds) : null,
    surface: _memorySurface(context) === 'automatic' ? 'automatic' : 'explicit',
    // The caller's own focus axes (branch/program_ids/model_route), bounded and dropped
    // when malformed. They ride the LOCAL identity only (see `readLocal`); the read-through wire
    // payload never carries them. An ordinary request resolves to `{}` — no key, no shape change.
    focus: _focusFields(args),
  };
}

function _sourcesOf(notes) {
  const ids = [];
  for (const note of notes) for (const id of (note && Array.isArray(note.sources) ? note.sources : [])) {
    if (_str(id)) ids.push(_str(id));
  }
  return { count: ids.length, source_ids: [...new Set(ids)], stale: 0 };
}

// Was this note rendered into the returned prompt_context? Only a canonical note can be withheld here
// (a native derived document keeps its historical shape either way).
function _delivered(note, includedIds) {
  if (!note || note.owner_assertion !== true) return true;
  return Array.isArray(includedIds) && includedIds.includes(_str(note.id));
}

// The read-through leg. The scope
// has ALREADY been resolved here (the box's own CTM proved the caller) and travels IN as explicit
// values, so the home never re-derives an identity — it runs the same store with what it was handed.
// `deps.readthrough` is optional: a caller (or an older dep bundle) without it keeps the pure local
// path, and the read-through never throws into the tool — a refused/expired home answer is the
// caller's own local read, marked partial.
async function _readThrough(deps, method, args, local, options) {
  const client = deps && deps.readthrough;
  if (!client || typeof client[method] !== 'function') return null;
  // The caller's REMAINING nested budget rides as a THIRD, optional argument
  // (`{ budgetMs }`, consumed by lib/population-readthrough.js#remoteAgentMemoryRecall). With no
  // options the call is the TWO-argument one it has always been, so every explicit caller and every
  // older dep bundle keeps today's behaviour exactly.
  return options === undefined ? client[method](args, local) : client[method](args, local, options);
}

// WHY an empty recall is empty, from facts
// this path already computed and nothing else. Four codes, in this order:
//   * `budget_omitted`      — the store SELECTED at least one note and the renderer delivered none of it
//                             (the record did not fit the budget; `omitted_count` counts the omissions);
//   * `no_signal_terms`     — the query carried no searchable term, so no lexical leg was ever built;
//   * `candidates_withheld` — every candidate was withheld (exclude_ids / judge) before validation;
//   * `no_candidates`       — both legs really ran and matched nothing.
// Read ONLY when the status IS `empty`, so `ok`/`degraded`/`refused` results are untouched.
function _emptyRecallReason({ notes, brief, recalled } = {}) {
  const selected = Array.isArray(notes) ? notes.length : 0;
  const rendered = Array.isArray(brief && brief.included_ids) && brief.included_ids.length > 0;
  const omitted = Number(brief && brief.omitted_count) || 0;
  if (selected > 0 && (!rendered || omitted > 0)) return 'budget_omitted';
  const diagnostics = Array.isArray(recalled && recalled.diagnostics) ? recalled.diagnostics : [];
  const codes = new Set(diagnostics.map((entry) => entry && entry.code)); // older callers: `empty_query`
  if (codes.has('empty_query') || codes.has('no_signal_terms')) return 'no_signal_terms';
  if (codes.has('candidates_withheld')) return 'candidates_withheld';
  return 'no_candidates';
}

// The caller's own situation (`recalled.situation`) renders as its own bounded "Current
// situation" group, ahead of the claim groups. A leg that carries no situation (an older store, or the
// read-through's remote answer) passes `null` — which renders exactly as today. A turn with ZERO notes
// but >= 1 situation fact still delivers, because a rendered fact id joins `included_ids` exactly as a
// note id does.
function _recallBrief(deps, notes, budget, recalled) {
  return deps.briefing.format({ notes, budget, situation: (recalled && recalled.situation) || null });
}

// The recall result's own
// `standing_withheld_ids` — the ids the standing rule skipped in the walk, present on the AUTOMATIC
// surface only and omitted when empty. Forwarded to the verifier so those notes keep being graded on the
// shadow arm. An explicit/unlabelled recall carries no such field, so this answers `null` and the turn is
// byte-identical to before. A small helper keeps `executeRecall` inside its own function-size budget.
function _standingWithheldIds(recalled) {
  return recalled && Array.isArray(recalled.standing_withheld_ids) ? recalled.standing_withheld_ids : null;
}

// The bound on the shadow ids a holdout turn reports lives with the
// holdout itself (memory/memory-planner.js#holdoutShadowIds). The holdout is retired (rate 0), so the
// caller's `ctx.holdoutIds` is never invoked; the path is kept only for the historical shadow arm.

// The recall LEGS as ONE module-level helper so `executeRecall`
// stays inside its function-size budget. It builds the local/read-through arguments per leg, runs the
// lexical leg, awaits the plan the caller started, and — when the plan asks for memory and the caller's
// window still has room for the R leg — runs a SECOND leg under the plan's queries. Returns the winner's
// `{ remote, remoteMs, localMs, recalled }` plus the plan's `outcome` (null when no planner ran) and the
// plan itself (for `planner_ms`).
//
// Read through FIRST, under the whole-call budget, with the resolved scope. The local
// store answers only when this machine IS the home / is unconfigured, or as the partial fallback
// (home refusal or an exhausted budget) — never silently in place of a home answer.
// The SAME surface rides on the identity this read hands its
// OWN store, because that is where the exposure counters read it (`identity.surface` —
// brain/agent-memory-recall.js#_noteExposure): a read that reaches the local recall unlabelled is counted
// nowhere, which is why EVERY path through `runLeg` carries it — the direct answer and the read-through's
// own partial fallback alike. `executeRead`'s identity is deliberately left as it was: this labels the
// recall surface only.
// The type filter rides with the scope on BOTH legs — the box's own replica and the wire — so
// a member leg and the local fallback can never answer from different candidate sets. It is added only
// when the caller actually asked for one, so an earlier caller's local call keeps its exact arg object
// (and every older dep bundle keeps today's behaviour byte for byte). The caller's own no-repeat
// window rides along on the local leg too (the store skips those ids inside its selection).
async function _recallLegs(ctx) {
  const {
    deps, now, started, scopeMs, deadlineMs, left, first, surface, focus,
    query, limit: requestedLimit, recallType, excludeIds, planP, reserveMs, holdout, holdoutIds,
  } = ctx;
  // A turn that will VERIFY reads the verifier's whole card — see memory-verifier.js#recallLegLimit.
  const limit = _verifierModule().recallLegLimit({ surface, complete: _verifierSeam(deps), requested: requestedLimit });
  // The caller's own focus axes ride the LOCAL identity so the store can brief it with
  // its running facts. Kept OFF the read-through wire payload below — that stays the closed projection
  // the home's validateRequest admits. `queries` — the planner's own searches —
  // replaces the raw prompt terms inside the SAME scoped search (each query runs through the one
  // signal-term policy, rows merge by id keeping the max score, then the existing
  // validation walk/exclude/supersede/limit apply). Absent (null) the argument object is exactly today's.
  const localArgsFor = (queries) => {
    const localArgs = { query, limit, identity: _readerIdentity(first.scope, surface, focus), excludeIds };
    if (recallType !== null) localArgs.type = recallType;
    if (queries !== null) localArgs.queries = queries;
    return localArgs;
  };
  // What is LEFT of the caller's deadline once the work already done, the second
  // scope re-check (measured above) and the local recall that answers after the fan-out are reserved —
  // and never more than the whole-call budget the read-through had before. Below MIN_FANOUT_MS a leg that
  // cannot finish is not started at all: the read-through is SKIPPED and this box answers locally. `null`
  // means "no caller deadline" — every explicit caller — and the read-through then runs exactly as it
  // always has.
  const fanoutBudget = deadlineMs === null
    ? null
    : Math.min(RECALL_BUDGET_MS, deadlineMs - (now() - started) - scopeMs - LOCAL_RESERVE_MS);
  // The read-through arguments, built per leg so both budget branches carry the identical payload. The
  // type filter is added only when the caller asked for one: with no filter the wire keeps exactly today's
  // bytes (the closed projection the home's `validateRequest` admits), and a typed recall sends it on both
  // the home leg and the member fan-out, so no leg can answer from a different candidate set.
  const wireArgsFor = (queries) => {
    const wire = {
      query, limit, sessionId: first.scope.session_id, repositoryId: first.scope.repository_id,
      // The caller's PORTABLE repository identity rides the read-through payload too,
      // so a home holding a replicated stamped note for the same repository can serve it — and a home
      // without the key keeps today's answer exactly (`memory_repository_id: null` on the wire).
      memoryRepositoryId: first.scope.memory_repository_id || null,
    };
    if (recallType !== null) wire.type = recallType;
    // The plan rides the read-through payload too, so a remote home applies the same
    // queries. A home that does not understand `queries` ignores it and its lexical notes stand.
    if (queries !== null) wire.queries = queries;
    return wire;
  };
  // `remote_ms` is this leg's own duration (0 when it was skipped — a leg that
  // cannot finish is never started), and `local_ms` is the LOCAL read's duration; when the read-through
  // ran, its own local fallback executed INSIDE `remote_ms`, so `local_ms` is then ~0 by construction.
  // One full recall leg (read-through, then the local fallback) — run once for the lexical query and,
  // when a plan arrives in time, once more under the plan's queries.
  const runLeg = async (queries, legBudget) => {
    const local = () => deps.recall.recallAgentMemory(localArgsFor(queries));
    const remoteStart = now();
    let rem = null;
    if (legBudget === null) {
      rem = await _readThrough(deps, 'remoteAgentMemoryRecall', wireArgsFor(queries), local, { surface });
    } else if (legBudget >= MIN_FANOUT_MS) {
      rem = await _readThrough(deps, 'remoteAgentMemoryRecall', wireArgsFor(queries), local, { budgetMs: legBudget, surface });
    }
    const remoteMsFor = Math.max(0, now() - remoteStart);
    const localStart = now();
    const result = rem ? rem.result : await local();
    return { remote: rem, remoteMs: remoteMsFor, localMs: Math.max(0, now() - localStart), recalled: result };
  };
  const lexical = await runLeg(null, fanoutBudget);
  let { remote, remoteMs, localMs, recalled } = lexical;
  // The plan is bounded by its own budget and awaited only AFTER the
  // lexical result exists. `planned` reruns the leg under the plan's queries when the caller's window
  // still has room for the R leg; `declined` drops every text note but keeps the situation facts and
  // (below) the owner voice pack.
  // A FALLBACK
  // outcome — `fallback_timeout`/`fallback_error`/`fallback_parse`, and a `planned` rewritten to
  // `fallback_timeout` just below when the R leg found no room — is ALSO an abstain while
  // `MEMDA_MEMORY_PLANNER_FALLBACK_ABSTAIN` is ON (default): the planner produced no positive need
  // decision, so no remembered-note text is injected. `planner_unavailable`, `planner_off` and "no plan
  // at all" are NOT abstains — the lexical result stands byte for byte (owner requirement).
  const plan = planP ? await planP : null;
  let planOutcome = plan ? plan.outcome : null;
  // NAME a planner FALLBACK ERROR — a throw it could not
  // attribute to its own deadline — with one bounded runtime event. `fallback_timeout` writes NOTHING.
  if (planOutcome === 'fallback_error') {
    require('./agent-memory-planner-events').recordPlannerFallbackEvent(deps, plan && plan.planErrorCode, plan && plan.plannerMs, first.scope.session_id);
  }
  let shadowIds = null;
  if (plan && plan.outcome === 'planned') {
    const room = left();
    // The R leg's read-through gets what is left NOW (minus the local reserve), never the fan-out
    // budget computed before the lexical leg and the plan wait spent most of the window. When the
    // lexical answer came from the home and the home can no longer be reached in time, the lexical
    // result stands: a box-local rerun would replace the home's answer with a weaker one.
    const rBudget = room === null ? null : Math.min(RECALL_BUDGET_MS, room - LOCAL_RESERVE_MS);
    if ((room !== null && room < reserveMs) || (lexical.remote && rBudget !== null && rBudget < MIN_FANOUT_MS)) {
      planOutcome = 'fallback_timeout';
    } else {
      const rLeg = await runLeg(plan.queries, rBudget);
      // A HOLDOUT turn would keep its LEXICAL result and hand the
      // plan's R ids to the caller as `shadow_ids`. The holdout is retired (rate 0), so `holdout` is
      // always false and this branch is unreachable — every planned turn delivers the ranked leg as before.
      if (holdout) {
        shadowIds = holdoutIds(rLeg.recalled);
      } else {
        remote = rLeg.remote;
        remoteMs = rLeg.remoteMs;
        localMs = rLeg.localMs;
        recalled = rLeg.recalled;
      }
    }
  }
  // `plannerAbstains` folds a DECLINE (no
  // standing-guidance fallback and no text notes) with a FALLBACK under the abstain flag. Either way
  // the situation facts and the owner voice pack are produced independently of `notes`, so they still
  // render. `abstained` is returned so `executeRecall` maps the empty reason from the SAME decision.
  const abstained = _plannerModule().plannerAbstains(planOutcome);
  if (abstained) recalled = recalled ? { ...recalled, notes: [] } : recalled;
  return { remote, remoteMs, localMs, recalled, planOutcome, plan, shadowIds, abstained };
}

async function executeRecall(deps, args, context) {
  const caller = callerSessionId(args, context);
  // The elapsed clock starts at the tool call, and the FIRST scope
  // resolution is MEASURED — its duration is what the second one (the post-await re-check, the SAME CTM
  // call) will cost, so the fan-out budget reserves exactly that, never a guessed constant.
  // The same clock also drives the five PHASE timers, and EVERY exit path goes
  // through `exit`, so a slow recall is reported wherever it stops (a 7.5 s `scope_unavailable` was
  // exactly the case the line exists for).
  const now = _clock(deps);
  const started = now();
  let scopeMs = 0;
  let remoteMs = 0;
  let localMs = 0;
  let rescopeMs = 0;
  let planOutcome = null, remote = null, recalled = null; // Hoisted so exit() never hits a TDZ
  const exit = (result) => {
    const at = now();
    const timers = { scope_ms: scopeMs, remote_ms: remoteMs, local_ms: localMs, rescope_ms: rescopeMs, total_ms: Math.max(0, at - started) };
    _emitSlowRecall({ timers, status: result.status, reason: typeof result.reason === 'string' ? result.reason : null, at });
    _emitRecallNotOk({ result, surface: _memorySurface(context), planOutcome, remote, recalled, deadlineMs: _resolveDeadlineMs(args.deadline_ms), timers, at });
    return result;
  };
  if (!caller) return exit(_failure('refused', 'caller_unresolved'));
  // The caller's deadline is read BEFORE the first step, and each step is
  // handed only the time that is LEFT — the grpc rule of "convert to a timeout from which the elapsed
  // time is already deducted". The first scope call is still MADE (the fan-out budget reserves its duration).
  const deadlineMs = _resolveDeadlineMs(args.deadline_ms);
  const left = () => (deadlineMs === null ? null : deadlineMs - (now() - started));
  const first = await _resolveScope(deps, caller, {
    timeoutMs: left() === null ? SCOPE_TIMEOUT_MS : Math.min(SCOPE_TIMEOUT_MS, Math.max(0, left())),
  });
  scopeMs = Math.max(0, now() - started);
  // No time left after the scope step: stop HERE, before the route decision, the local read and the
  // second scope call — CTM has already given up on this turn, so nothing further is worth starting.
  if (left() !== null && left() <= 0) return exit(_failure('degraded', 'caller_deadline'));
  if (!first.ok) return exit(_failure(first.status, first.reason));
  const query = typeof args.query === 'string' ? args.query : '';
  if (!query.trim() || query.length > MAX_QUERY) return exit(_failure('refused', 'invalid_query'));
  const budgetSpec = _resolveBudget(args.budget);
  if (!budgetSpec.ok) return exit(_failure('refused', 'invalid_budget'));
  const budget = budgetSpec.value;
  const limit = _resolveLimit(args.limit);
  // The type filter and the no-repeat ids are resolved with the surface, before any leg
  // (_recallOptions carries the per-argument reasoning); an unknown type is still a typed refusal.
  const options = _recallOptions(args, context);
  if (!options.ok) return exit(_failure('refused', 'invalid_type'));
  const { recallType, excludeIds, excluded, surface, focus } = options;
  // Reserve the verifier's slot before any upstream stage can spend it (0 if it cannot verify).
  const slot = deadlineMs === null ? 0 : _verifierModule().verifierSlotMs({ surface, complete: _verifierSeam(deps) });
  const upLeft = () => (left() === null ? null : left() - slot); // the upstream window: planner, legs, re-scope
  // On the AUTOMATIC surface the planner STARTS HERE — after the caller, query
  // and option checks but before the scope re-check and the lexical leg — so its latency overlaps
  // everything the recall already does (memory-planner.js#startMemoryPlan); a late planner never delays
  // the lexical fallback. `deps.planComplete` is the test seam; off-surface no planner is consulted.
  const planner = _plannerModule();
  const planSession = planner.startMemoryPlan({
    surface,
    prompt: query,
    contextTail: typeof args.context_tail === 'string' ? args.context_tail : null,
    jobKind: args.job_kind || null,
    remainingMs: upLeft(),
    sessionId: caller,
    complete: _plannerSeam(deps),
  });
  // The recall LEGS — the per-leg local/read-through argument builders,
  // the leg runner and the lexical/planner race — live in `_recallLegs` so this function stays inside
  // its function-size budget. It runs the lexical leg, awaits the plan started above, and re-runs the
  // leg under the plan's queries when the plan asks for memory and the window still has room. Every
  // other outcome leaves the lexical result standing, byte for byte.
  const retrievalStart = now(); // Wall time of the LEGS (plan wait + both legs), measured around this await
  const raced = await _recallLegs({
    deps, now, started, scopeMs, deadlineMs: deadlineMs === null ? null : deadlineMs - slot, left: upLeft, first, surface, focus, query, limit, recallType,
    excludeIds, planP: planSession.pending, reserveMs: planner.PLANNER_RESERVE_MS,
    ...planner.holdoutLegContext(args), // The deterministic 10% holdout
  });
  const retrievalMs = Math.max(0, now() - retrievalStart); // The retrieval stage's wall ms
  remote = raced.remote;
  remoteMs = raced.remoteMs;
  localMs = raced.localMs;
  recalled = raced.recalled;
  planOutcome = raced.planOutcome;
  const plannerMs = raced.plan ? Math.max(0, Math.floor(raced.plan.plannerMs) || 0) : 0;
  // Re-resolve AFTER the asynchronous read: a resumed or generation-changed session must not receive
  // context it was only eligible for before the state changed.
  const rescopeStart = now();
  const second = await _resolveScope(deps, caller, { timeoutMs: upLeft() === null ? SCOPE_TIMEOUT_MS : Math.min(SCOPE_TIMEOUT_MS, Math.max(0, upLeft())) });
  rescopeMs = Math.max(0, now() - rescopeStart);
  // A scope refusal ends the turn, so the planner's in-flight request is cancelled with
  // it — nothing further is worth starting, and the provider call must not outlive the caller's window.
  if (!second.ok) { planSession.control.abort(); return exit(_failure(second.status, second.reason)); }
  if (!_sameScope(first.scope, second.scope)) { planSession.control.abort(); return exit(_failure('refused', 'scope_changed')); }
  const recalledNotes = Array.isArray(recalled && recalled.notes) ? recalled.notes : [];
  // The local leg already left the excluded ids out of its own selection; this final filter
  // covers the read-through's remote answer, which this box does not select. With no exclusion list
  // (`excluded === null`) the array is the SAME reference as before, so every other turn is untouched.
  const notes = excluded ? recalledNotes.filter((note) => !(note && excluded.has(note.id))) : recalledNotes;
  // Profile facts are verifier candidates, never a block appended after it.
  const profileCandidates = _ownerProfileCandidates({ surface, sessionRole: args.session_role, query, abstained: raced.abstained });
  const { kept, shadowIds, withheldEmpty, verdict } = await _verifierModule().applyVerifier({ surface, notes: [...profileCandidates, ...notes], prompt: query, contextTail: args.context_tail, remainingMs: left(), signal: planSession.control.signal, complete: _verifierSeam(deps), shadowIds: raced.shadowIds, standingWithheldIds: _standingWithheldIds(recalled), now }); // The standing skips ride in beside the holdout ids; the verdict's per-note labels ride out too
  // The ROUTE decides the recipe. `route` is null on every turn the learned
  // router did not decide (no thresholds, an abstain, no injected seam, an older wiring) — those
  // turns keep the job_kind recipe and the caller's own budget, byte for byte.
  const route = await _routeForTurn(deps, args, query);
  const renderBudget = _routeBudget(deps, args, route, budget);
  // The owner-prose recipe — evaluated BEFORE the brief, because the voice block's
  // rendered length is what the notes budget is carved out of. `null` means "not this family", and
  // the code below is then the legacy path byte for byte. The ROUTE's owner_prose reading
  // renders the voice pack even when v1 read the turn as something else.
  const voice = _ownerProseVoice(
    deps, args.job_kind, renderBudget, Boolean(route && route.label === 'owner_prose'), _priorRouteSurface(args),
  );
  // An owner VOICE CORRECTION on this turn becomes a writing_rule candidate. Runs
  // after the scope re-check (the session is proved and unchanged) and only on the automatic surface.
  const correction = await _recordVoiceCorrection(deps, args, context, first.scope.session_id);
  const noteBudget = voice
    ? Math.max(0, renderBudget - voice.block.length - (voice.block ? CONTEXT_SEPARATOR.length : 0)) : renderBudget;
  const brief = _recallBrief(deps, kept, noteBudget, recalled);
  const notesRendered = Array.isArray(brief.included_ids) && brief.included_ids.length > 0;
  const notesText = notesRendered ? brief.text : '';
  // Every part joins with the SAME separator the notes budget reserved, so prompt_context never
  // exceeds the caller's budget (CTM re-renders it into the notice and refuses an over-budget reply).
  const promptContext = [notesText, voice && voice.block].filter(Boolean).join(CONTEXT_SEPARATOR);
  const delivered = promptContext.length > 0;
  const status = delivered ? 'ok' : (recalled.status === 'degraded' ? 'degraded' : 'empty');
  const out = {
    status,
    // A canonical note the renderer did NOT deliver must not hand its readable content — or a clipped
    // summary/why/how — to a caller as standalone guidance. It keeps its content-free identity
    // (id/revision/kind/scope/provenance/sources) and nothing else; a note that WAS rendered keeps the
    // whole assertion it was rendered from, so there is exactly one copy of the content on the wire.
    // A native derived document keeps the historical note shape untouched. Membership follows the
    // ACTUAL `brief.included_ids`, so a `status:'ok'` that came from the voice block alone can never
    // promote an undelivered note's content.
    notes: kept.map((note) => (_delivered(note, brief.included_ids) ? note : _contentFreeNote(note))),
    prompt_context: promptContext,
    // `included_ids` is exactly the ids the brief rendered — the NOTE ids plus any RUNNING-FACT ids from
    // the situation group, both of which the caller has now seen. Exemplar ids travel
    // separately in `voice_exemplar_ids`, so a citation id can never be mistaken for a delivered id.
    included_ids: notesRendered ? brief.included_ids : [],
    omitted_count: brief.omitted_count,
    sources: _sourcesOf(kept),
    diagnostics: (recalled && recalled.diagnostics) || [],
    // The recall path's OWN bounded observation — fixed counts, the fixed window size and
    // reason-keyed counts only, never a note body, query, path, token or exception string. It is
    // forwarded verbatim (already built by the store's `_observation`) so a diagnostic reader sees
    // what this read path examined and selected without the tool layer minting a second vocabulary.
    observation: (recalled && recalled.observation) || null,
  };
  // WHY the turn is empty (the literal `out.reason` carries, null when
  // delivered), plus stage timing and candidate count — all INSIDE the store's own `observation` (a payload
  // with none stays byte-identical), admitted at CTM's seam agent-memory-plan-fields.js#withObservationPlan.
  const emptyReason = delivered ? null : (raced.abstained ? 'planner_declined' : (withheldEmpty ? 'verifier_withheld' : _emptyRecallReason({ notes: kept, brief, recalled })));
  if (planOutcome !== null) {
    out.observation = { ...(out.observation || {}), plan_outcome: planOutcome, planner_ms: plannerMs, task_kind: (raced.plan && raced.plan.taskKind) || null, ...(out.observation && typeof out.observation === 'object' ? { retrieval_ms: retrievalMs, verifier_ms: verdict ? verdict.ms : null, candidate_count: profileCandidates.length + notes.length, empty_reason: emptyReason } : {}) };
  }
  // A holdout turn's plan ids ride TOP-LEVEL (`shadow_ids`, ids only) — CTM's one
  // admit point for them (lib/agent-memory-plan-fields.js#shadowFields), where its ledger writes the
  // sibling `arm='shadow'` row; the verifier UNIONS the withheld ids in, so nothing it dropped goes unjudged.
  Object.assign(out, _verifierModule().recallVerdictFields(shadowIds, verdict)); // shadow_ids + per-note verifier labels
  // An EMPTY recall says WHY it is empty. The field is added ONLY on the empty
  // status — the `ok`/`degraded`/`refused` shapes (and every note, id and count above) are unchanged,
  // and `reason` is a code from the observation module's closed vocabulary, never free text.
  // A planner DECLINE has its own literal — the turn was deliberately not searched.
  // An ABSTAINED turn (a decline, or a fallback with the abstain flag ON) carries no
  // planner text note by design — `planner_declined` is the vocabulary's closest literal (see `_recallLegs`); the verifier adds `verifier_withheld`.
  if (status === 'empty') out.reason = emptyReason;
  // Present ONLY on the owner-prose recipe: a code turn's result object is unchanged.
  // (The read-through provenance rides beside it, below: present only when a home was
  // actually consulted — so a legacy/primary box's result object keeps its earlier shape exactly.)
  if (voice) out.voice_exemplar_ids = voice.exemplarIds;
  // The route is an OPTIONAL response field, present only when the learned router
  // actually decided (knn/sticky). A v1 decision is "as before" and is deliberately not echoed, so an
  // earlier caller and a v1 turn stay byte-identical. `budget_used` is the recipe budget this
  // response was rendered within.
  if (route) {
    out.route = route;
    out.budget_used = renderBudget;
  }
  if (remote) {
    out.readThrough = remote.readThrough;
    // A partial answer is THIS BOX's replica (the home refused, or the whole-call budget expired) and
    // says so loudly, with the coverage gap — it is never presented as the home's answer.
    if (remote.partial) { out.partial = true; out.coverage = remote.coverage; }
  }
  // The id of the pending candidate this turn produced — absent for every other turn. A capture
  // failure is never a new diagnostic code (see `_recordVoiceCorrection`), so nothing is appended to
  // the closed-vocabulary `diagnostics` array here.
  if (correction && correction.id) out.recorded_rule_id = correction.id;
  // A call that finishes AFTER the deadline its caller gave us is NOT `ok` — CTM
  // has already given up on this turn by then, and recording `ok` here is how the ledger hid the
  // problem. The WHOLE result is kept — the local answer is real — and only the verdict
  // changes; `caller_deadline` is already in the closed observation-reason vocabulary
  // (lib/mcp-usage-observation.js).
  if (deadlineMs !== null && now() - started > deadlineMs) {
    out.status = 'degraded';
    out.reason = 'caller_deadline';
  }
  return exit(out);
}

async function executeRead(deps, args, context) {
  const caller = callerSessionId(args, context);
  if (!caller) return { ..._failure('refused', 'caller_unresolved'), found: false };
  const first = await _resolveScope(deps, caller);
  if (!first.ok) return { ..._failure(first.status, first.reason), found: false };
  const id = _str(args.id);
  if (!id) return { ..._failure('refused', 'invalid_id'), found: false };
  // The explicit read reads through first, with the SAME resolved scope and the same
  // whole-call budget; the local store answers only as the partial fallback.
  const readLocal = () => deps.recall.readAgentMemory({ id, identity: _readerIdentity(first.scope) });
  const remote = await _readThrough(deps, 'remoteAgentMemoryRead', {
    id, sessionId: first.scope.session_id, repositoryId: first.scope.repository_id,
  }, readLocal);
  const read = remote ? remote.result : await readLocal();
  const second = await _resolveScope(deps, caller);
  if (!second.ok) return { ..._failure(second.status, second.reason), found: false };
  if (!_sameScope(first.scope, second.scope)) return { ..._failure('refused', 'scope_changed'), found: false };
  if (!read || read.ok !== true) {
    return { ..._failure('refused', (read && read.reason) || 'not_found'), found: false };
  }
  if (!read.found) return { ..._failure('empty', 'not_found'), found: false };
  const sources = (Array.isArray(read.evidence) ? read.evidence : []).map((ref) => _str(ref && ref.source_id)).filter(Boolean);
  return {
    status: 'ok',
    found: true,
    id: read.id,
    revision: read.revision,
    row_status: read.status,
    scope: read.scope,
    valid_from: read.valid_from ?? null,
    valid_to: read.valid_to ?? null,
    note: read.note,
    evidence: read.evidence,
    sources: { count: sources.length, source_ids: [...new Set(sources)], stale: 0 },
    // Present only when a home was consulted; `partial:true` marks the box's replica.
    ...(remote ? { readThrough: remote.readThrough, ...(remote.partial ? { partial: true, coverage: remote.coverage } : {}) } : {}),
  };
}

// Scope default for a missing `note.scope` on a NEW note (`remember`): the caller's trusted PORTABLE
// repository when CTM proved one, else its LOCAL repository, else its session (the one shared helper
// defines that preference order). A SUPPLIED scope is passed through untouched — the storage core
// refuses any scope that does not match the trusted identity, so this can never widen the caller's
// reach.
//
// This default belongs to `remember` ONLY. A `correct` with an omitted scope must reach the
// owner UNCHANGED, because the caller's tool layer cannot know whether the target is a canonical note
// (portable scope) or an imported native document (LOCAL scope); the owner reads the actual target row
// and resolves the scope from it.
function _withTrustedScope(note, identity) {
  if (!note || typeof note !== 'object' || Array.isArray(note)) return note;
  const scope = note.scope;
  if (scope !== null && scope !== undefined) return note;
  const repositoryId = canonicalRepositoryScopeId(identity);
  return {
    ...note,
    scope: repositoryId
      ? { kind: 'repository', id: repositoryId }
      : { kind: 'session', id: identity.session_id },
  };
}

const EVIDENCE_HINT = 'Evidence is required for remember/correct: read the source first (memda_memory_read, or the conversation/memory the note cites), then retry with its verbatim quote, its sha256 content revision and role "user".';

async function executeRecord(deps, args, context) {
  const fail = (status, reason) => ({ ok: false, changed: false, row_status: null, ..._failure(status, reason) });
  const caller = callerSessionId(args, context);
  if (!caller) return fail('refused', 'caller_unresolved');
  const first = await _resolveScope(deps, caller);
  if (!first.ok) return fail(first.status, first.reason);
  const identity = _writerIdentity(first.scope);
  const options = { action: args.action, context: identity };
  if (args.id !== undefined) options.id = args.id;
  if (args.expected_revision !== undefined) options.expected_revision = args.expected_revision;
  if (args.note !== undefined) {
    // Only a NEW note gets the tool-layer default scope. A correction with an omitted scope
    // crosses to the owner EXACTLY as supplied, where the actual target row (canonical or native)
    // decides — never this layer, which cannot tell the two apart.
    options.note = args.action === 'remember' ? _withTrustedScope(args.note, identity) : args.note;
  }
  if (args.evidence !== undefined) options.evidence = args.evidence;
  if (args.reason !== undefined) options.reason = args.reason;
  // Re-resolve before committing: a session that resumed or changed generation between the first
  // resolution and this point must not have a write applied under its old identity.
  const second = await _resolveScope(deps, caller);
  if (!second.ok) return fail(second.status, second.reason);
  if (!_sameScope(first.scope, second.scope)) return fail('refused', 'scope_changed');
  // EXACTLY ONE owner write, carrying only validated public fields plus the trusted context.
  const result = (await deps.brainWrite('commitAgentMemory', options)) || { ok: false, changed: false, reason: 'write_failed' };
  // The envelope `status` is this tool's outcome; the storage row's own status ('active'/'retracted')
  // rides beside it as `row_status`, so neither is mistaken for the other.
  const out = {
    ...result,
    row_status: typeof result.status === 'string' ? result.status : null,
    status: result.ok === true ? 'ok' : 'refused',
  };
  if (out.reason === 'invalid_evidence') out.hint = EVIDENCE_HINT;
  return out;
}

const EXECUTORS = Object.freeze({
  memda_memory_recall: executeRecall,
  memda_memory_read: executeRead,
  memda_memory_record: executeRecord,
});

const REQUIRED_DEPS = ['ctmContextClient', 'recall', 'brainWrite', 'briefing'];

function _requireDeps(deps) {
  const missing = REQUIRED_DEPS.filter((key) => !deps || !deps[key]);
  if (missing.length) throw new Error(`agent-memory tools: missing dependency ${missing.join(', ')}`);
  return deps;
}

async function execute(name, args = {}, context = {}, deps = null) {
  const executor = EXECUTORS[name];
  if (!executor) throw new Error(`unknown agent-memory tool: ${name}`);
  return executor(_requireDeps(deps), args || {}, context || {});
}

module.exports = {
  TOOL_NAMES,
  TOOLS,
  OUTPUT_SCHEMAS,
  ANNOTATIONS,
  EXECUTORS,
  callerSessionId,
  // The closed knowledge-type vocabulary `{type}` is validated against. Exported so a
  // test can pin it to the store's own `TYPES` — the list is declared here as a literal for the
  // layering reason spelled out beside it, and the test is what keeps the two from drifting apart.
  RECALL_TYPES,
  EMPTY_REASONS, // The closed recall-reason vocabulary CTM's own copy is pinned to
  execute,
  executeRecall,
  executeRead,
  executeRecord,
  // The slow-recall line's once-a-minute window is module state; the test resets it
  // rather than depending on the order its own cases ran in. Production never calls this.
  _resetSlowRecallLogForTests,
  _resetRecallNotOkLogForTests, // The non-ok line's 10 s window, reset the same way
};
