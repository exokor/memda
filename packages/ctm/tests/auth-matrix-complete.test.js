'use strict';

// @test-inputs: ../lib/api/*.js ../lib/api-router.js ../lib/ws/*.js ../lib/ws-router.js ../lib/auth-rules.js ../lib/auth-rules/init/*.js ../lib/auth-rules/parts/*.js ../lib/auth-context.js ../lib/transport-security.js ../lib/security/route-surface.js ../lib/security/manual-dispatch-surface.js ../lib/security/auth-matrix.json ../lib/mobile-auth-api.js ../lib/model-proxy/legacy-relay.js ../oauth-proxy.js ../api-prompts.js ../server/api-prompts/part-*.js ../api-reviews.js ../lib/feedback-api.js ../lib/ctm-session-context-api.js ../lib/browser-host-api.js ../lib/runtime-goal-api.js ../lib/external-connector-host-api.js ../lib/review-owner-route.js ../lib/review-sources-api.js ../lib/review-tree-api.js ../lib/review-documents-api.js ../lib/review-file-write-api.js ../server/parts/15-runtime-dev.js ../../../tools/generate-route-golden.js ../../../tools/generate-ws-golden.js
//
// The declaration above is load-bearing: lib/security/route-surface.js reads the route and WS
// registries through tools/generate-route-golden.js#buildTable() and
// tools/generate-ws-golden.js#buildRegistryList(), which load lib/api/*.js and lib/ws/*.js through
// dynamic specifiers the static require graph cannot see, and
// lib/security/manual-dispatch-surface.js reads the POST-AUTH hand-written dispatchers as SOURCE TEXT
// (an acorn parse, never a require), so no require edge names them.

// Part A ("Product coverage census"):
// `packages/ctm/lib/security/auth-matrix.json` is the census of
// every CTM request surface, and THIS test is the census's teeth. It re-derives the live registry
// (never a grep), and fails by name when
//   * a live API route or WS message type has no matrix entry,
//   * a matrix entry names a route/type that is no longer live,
//   * an entry's `auth`/`csrf` no longer matches the real rule tables,
//   * a public/pre-auth entry has no justification (the refusal criterion),
//   * a `session` / `admin` entry is NOT refused for a revoked device token, or a
//     state-changing entry is NOT refused for a browser-like cross-site / missing-Origin request,
//   * the expected result sets are not in the matrix.
//
// Everything below uses synthetic req objects and the REAL authorization functions
// (lib/auth-rules `authorize`, lib/auth-context `resolveAuthContext`, lib/transport-security
// `authorizeRequestOrigin` / `rejectInvalidOriginUpgrade`). No listener, no port, no DB.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const CTM_ROOT = path.resolve(__dirname, '..');
const surface = require('../lib/security/route-surface.js');
const { ALL_SCOPES, authorize, getHttpAuthRule, listHttpAuthRules, listWsAuthRules } = require('../lib/auth-rules');
const { resolveAuthContext } = require('../lib/auth-context');
const { authorizeRequestOrigin, rejectInvalidOriginUpgrade } = require('../lib/transport-security');

const MATRIX = JSON.parse(fs.readFileSync(path.join(CTM_ROOT, 'lib', 'security', 'auth-matrix.json'), 'utf8'));
const ENTRIES = MATRIX.entries;
const VALID_SURFACES = new Set(['http-api', 'http-manual', 'ws', 'proxy']);
const VALID_AUTH = new Set([
  'public', 'session', 'bearer', 'admin', 'pairing', 'loopback-only',
  'loopback-or-peer-owner',
  'proxy-client-secret', 'proxy-admin-secret', 'ctmw-token', 'mtls',
]);
const VALID_CSRF = new Set(['origin-check', 'token', 'n/a']);
// A pre-auth entry (public or pairing — `public` is the vocabulary's word for it) must
// carry a one-line justification, long enough to be a sentence rather than a placeholder.
const MIN_JUSTIFICATION = 24;

function isPreAuthEntry(entry) {
  return entry.auth === 'public' || entry.auth === 'pairing' || surface.isPreAuthPhase(entry.phase);
}

function httpApiKey(entry) {
  return `${entry.phase} ${entry.method} ${entry.kind} ${entry.path}`;
}

function liveHttpEntries() {
  return ENTRIES.filter((entry) => entry.surface === 'http-api');
}

// The POST-AUTH hand-written dispatchers: every branch lib/security/manual-dispatch-surface.js
// walks out of api-prompts.js / api-reviews.js / lib/feedback-api.js / server/parts/15-runtime-dev.js
// and the handlers it dispatches.
const MANUAL_DISPATCHER_HANDLERS = new Set(surface.MANUAL_DISPATCHERS.map((dispatcher) => dispatcher.handler));
const PRE_WALL_HANDLERS = new Set(Object.values(surface.MANUAL_PRE_AUTH_HANDLERS));
const FILE_BY_HANDLER = new Map(surface.MANUAL_DISPATCHERS.map((dispatcher) => [dispatcher.handler, dispatcher.file]));

function manualEntries() {
  return ENTRIES.filter((entry) => entry.surface === 'http-manual');
}

// Branches the walk refuses to classify, each with the reason it is not a route. AIM: zero. A row
// added here is a row the completeness check stops naming, so it has to earn its place in review.
const MANUAL_WALK_ALLOWLIST = new Map([
  // (empty)
]);

function resolveManualEntry(entry) {
  if (entry.surface === 'http-manual' && MANUAL_DISPATCHER_HANDLERS.has(entry.handler)) {
    return surface.resolveRouteAuth({ method: entry.method, kind: entry.kind, spec: entry.path });
  }
  return null;
}

// lib/security/manual-dispatch-surface.js reads no files (lib/** may not add a main-thread sync read —
// bin/main-thread-lint.js's ratchet), so the source text it walks is read HERE and handed to it. An A4
// split dispatcher (api-prompts.js) keeps none of its branch text — a4LinkedPartFiles() names the part
// files the entry links, and the walk reads the branch from whichever candidate holds it.
function manualDispatcherSources() {
  const sources = new Map();
  const read = (rel) => {
    const text = fs.readFileSync(path.join(CTM_ROOT, rel), 'utf8');
    sources.set(rel, text);
    return text;
  };
  for (const dispatcher of surface.MANUAL_DISPATCHERS) {
    const entry = read(dispatcher.file);
    for (const part of surface.a4LinkedPartFiles(dispatcher.file, entry)) {
      if (!sources.has(part)) read(part);
    }
  }
  return sources;
}

function entryRule(entry) {
  if (entry.surface === 'http-api') {
    return surface.resolveRouteAuth({
      phase: entry.phase, method: entry.method, kind: entry.kind, spec: entry.path, group: entry.group,
    }).rule;
  }
  if (entry.surface === 'http-manual') {
    const resolved = resolveManualEntry(entry);
    if (resolved) return resolved.rule;
  }
  if (entry.surface === 'ws' && !entry.anchor) return surface.wsAuthRuleForType(entry.type);
  return null; // pinned pre-wall / proxy / pre-auth WS paths have no rule table row
}

// The row a state-changing caller is evaluated against: for a hand-written branch that answers more
// than one method, the census row may name the read rule while the write rides a different one.
function entryMutatingRule(entry) {
  if (entry.surface === 'http-manual') {
    const resolved = resolveManualEntry(entry);
    if (resolved) return resolved.mutatingRule || resolved.rule;
  }
  return entryRule(entry);
}

// ---------------------------------------------------------------------------------------------
// A post-wall request surface must carry an EXPLICIT rule row
// ---------------------------------------------------------------------------------------------
//
// lib/auth-rules/parts/01-rule.js `authorize` answers 403 `auth_rule_missing` when
// `getHttpAuthRule(method, path)` returns null, but server/parts/11-authorize-ws.js admits a LOOPBACK
// caller before the rule is consulted — so an unruled POST-WALL route is "loopback-only by fallback":
// fail-closed off the box, invisible on it. This pins the whole unruled set BY NAME so a route added
// later with no row fails here (naming its METHOD, path, surface and owning file) instead of silently
// joining that class. It also fails on a STALE allow-list row -- a route that has since been given a
// rule OR no longer exists -- so the list is SHRINK-ONLY and cannot rot: removing a row is free,
// adding one is a reviewed change.
//
// Why unruled is tolerated at all: a null rule means loopback callers only; a remote caller gets 403
// `auth_rule_missing` (lib/auth-rules/parts/01-rule.js). It is NOT a full defence on the box:
// server/parts/11-authorize-ws.js returns for an unruled loopback request BEFORE the Origin /
// Sec-Fetch-Site gate, so a page served by another local origin reaches an unruled state-changing
// handler (measured on a dev instance). A follow-up change would rule
// the LEGACY_LOOPBACK_ONLY registry routes by
// family (writes = admin + remote step-up, dev/fault injection = explicit loopbackOnly, reads = read).
//
// The allow-list is two explicitly-reasoned sets:
//   * SELF_AUTHENTICATING_INTERNAL_HOST_APIS — the /api/internal/... host APIs. No lib/auth-rules row
//     describes them because each handler authenticates its OWN per-spawn bearer token (`equalToken`)
//     before any handler body runs; each reason names the file:line of that check.
//   * LEGACY_LOOPBACK_ONLY — routes that were ALREADY unruled before this change and are NOT
//     part of it: the API registry's local diagnostics/usage/ops surface, plus the two
//     lib/ctm-session-context-api.js prefix probes whose real children ARE ruled. Pinned, not
//     blessed: a NEW unruled route fails the test, and so does a fix that is not reflected here.
//
// FOUR rows below (DELETE + GET /api/restart/intent, POST /api/machine-self/uplink, POST
// /api/programs/mine/lane-denial) were added when auth-matrix.json was regenerated after the
// split-entry fix (api-prompts.js is a split entry). The generator had been broken since the split, so the census
// had drifted: the live registry carried these four unruled routes all along, and the stale matrix is
// why this test never named them. They are pre-existing code (restart-intent, uplink
// lane-denial) with NO lib/auth-rules row, i.e. loopback-only via the wall's null-rule fallback — the
// same class as their ruled siblings above. Each handler also re-checks the caller itself
// (machine-uplink-control.js:75 `_requireOwner` → 403 owner_only; restart-intent.js guardApiRestart /
// ownerRestartPrincipal), and the two most recent module headers ask for a rule row + matrix entry
// "pair" instead. Adding a real rule row (lib/auth-rules/init/*.js) is the durable fix and is out of
// this change's file scope; because the stale check is shrink-only, giving any of them a rule will
// fail here until its pin is deleted.
const LEGACY_LOOPBACK_ONLY_REASON =
  "already unruled before this change: loopback-only via the auth wall's null-rule fallback";

const LEGACY_LOOPBACK_ONLY = Object.freeze([
  'http-api api * exact /api/usage/reporting',
  'http-api api * exact /mcp',
  'http-api api * prefix /api/',
  'http-api api DELETE exact /api/dev/fault/force-launch-plan-timeout',
  'http-api api DELETE exact /api/dev/fault/terminal',
  'http-api api DELETE exact /api/diagnostics/test/session-stream-progress',
  'http-api api DELETE exact /api/restart/intent',
  'http-api api DELETE regex ^\\/api\\/coordinator-switch\\/([^/]+)$',
  'http-api api DELETE regex ^\\/api\\/setup\\/provider\\/([a-z]+)$',
  'http-api api GET exact /api/agent-memory/scope',
  'http-api api GET exact /api/approval-ai-refinement/rules',
  'http-api api GET exact /api/approval-ai-refinement/warnings',
  'http-api api GET exact /api/capabilities',
  'http-api api GET exact /api/codex/session-store',
  'http-api api GET exact /api/context-budget',
  'http-api api GET exact /api/coordinator-switch',
  'http-api api GET exact /api/ctm/coop-jobs-status',
  'http-api api GET exact /api/ctm/session-rows-status',
  'http-api api GET exact /api/diagnostics/conversation-freshness',
  'http-api api GET exact /api/diagnostics/conversation-import',
  'http-api api GET exact /api/diagnostics/db-census',
  'http-api api GET exact /api/diagnostics/db-owner',
  'http-api api GET exact /api/diagnostics/event-loop',
  'http-api api GET exact /api/diagnostics/fs-census',
  'http-api api GET exact /api/diagnostics/main-db-budget',
  'http-api api GET exact /api/diagnostics/main-db-top',
  'http-api api GET exact /api/diagnostics/main-watchdog',
  'http-api api GET exact /api/diagnostics/render-churn',
  'http-api api GET exact /api/diagnostics/restart-outcomes',
  'http-api api GET exact /api/diagnostics/restarts',
  'http-api api GET exact /api/diagnostics/restore-admission',
  'http-api api GET exact /api/diagnostics/resume-metrics',
  'http-api api GET exact /api/diagnostics/self-restart',
  'http-api api GET exact /api/diagnostics/session-diagnostics',
  'http-api api GET exact /api/diagnostics/session-viewers',
  'http-api api GET exact /api/diagnostics/test/session-stream-progress',
  'http-api api GET exact /api/diagnostics/version',
  'http-api api GET exact /api/diagnostics/watcher',
  'http-api api GET exact /api/diagnostics/write-lock',
  'http-api api GET exact /api/instance/source-ledger',
  'http-api api GET exact /api/restart/ctm/preflight',
  'http-api api GET exact /api/restart/intent',
  'http-api api GET exact /api/session/prompt-version',
  'http-api api GET exact /api/session/resume-rung',
  'http-api api GET exact /api/sessions/delegate/admission',
  'http-api api GET exact /api/sessions/delegate/parent',
  'http-api api GET exact /api/sessions/standup/search',
  'http-api api GET exact /api/sessions/workers/wait',
  'http-api api GET exact /api/skills/ctm-plugin/status',
  'http-api api GET exact /api/skills/install-cli/status',
  'http-api api GET exact /api/smart-routing/sessions',
  'http-api api GET exact /api/usage/analytics',
  'http-api api GET exact /api/usage/attempts',
  'http-api api GET exact /api/usage/billing-comparison',
  'http-api api GET exact /api/usage/budget-report',
  'http-api api GET exact /api/usage/health',
  'http-api api GET exact /api/usage/task-grouping/status',
  'http-api api GET exact /api/worktrees/inventory',
  'http-api api GET prefix /api/sessions/',
  'http-api api GET regex ^\\/api\\/best-of\\/([^/]+)(?:\\/(refresh|pick))?$',
  'http-api api GET regex ^\\/api\\/instance\\/sessions\\/([^/]+)\\/export-pack$',
  'http-api api GET regex ^\\/api\\/sessions\\/(?<id>[^/]+)\\/usage\\/prompt$',
  'http-api api GET regex ^\\/api\\/sessions\\/([^/]+)\\/outcome-facts$',
  'http-api api GET regex ^\\/api\\/sessions\\/([^/]+)\\/worker-status$',
  'http-api api GET regex ^\\/api\\/sessions\\/[^/]+\\/usage\\/export$',
  'http-api api GET regex ^\\/api\\/setup\\/models\\/([a-z]+)$',
  'http-api api GET regex ^\\/api\\/usage\\/export\\/[^/]+\\/download$',
  'http-api api GET regex ^\\/api\\/workers\\/([^/]+)\\/outcome-facts$',
  'http-api api POST exact /api/agent-memory/context',
  'http-api api POST exact /api/approval/hook',
  'http-api api POST exact /api/capabilities/open-fda',
  'http-api api POST exact /api/codex/session-store/prune',
  'http-api api POST exact /api/conversation/debt/redrive',
  'http-api api POST exact /api/coordinator-switch',
  'http-api api POST exact /api/coordinator-switch/preflight',
  'http-api api POST exact /api/ctm/retire-legacy-stores',
  'http-api api POST exact /api/ctm/vacuum',
  'http-api api POST exact /api/dev/fault/force-launch-plan-timeout',
  'http-api api POST exact /api/dev/fault/terminal',
  'http-api api POST exact /api/diagnostics/client-freeze',
  'http-api api POST exact /api/diagnostics/test/codex-burst',
  'http-api api POST exact /api/diagnostics/test/session-stream-progress',
  'http-api api POST exact /api/instance/sessions/import-pack',
  'http-api api POST exact /api/machine-self/uplink',
  'http-api api POST exact /api/programs/mine/end',
  'http-api api POST exact /api/programs/mine/lane-denial',
  'http-api api POST exact /api/skills/install-cli',
  'http-api api POST exact /api/smart-routing/route',
  'http-api api POST regex ^\\/api\\/approvals\\/([^/]+)\\/action$',
  'http-api api-authorized-early * prefix /api/auth/',
  'http-api api-authorized-early * prefix /api/push/',
  'http-api api-authorized-early * prefix /api/remote/',
  'http-api api-authorized-early DELETE exact /api/setup/microsoft-owner/binding',
  'http-api api-authorized-early GET exact /api/auth/owner/session',
  'http-api api-authorized-early GET exact /api/diagnostics/domain-split',
  'http-api api-authorized-early GET exact /api/setup/microsoft-owner/candidates',
  'http-api api-authorized-early GET exact /api/storage/shadow-stats',
  'http-api api-authorized-early POST exact /api/auth/microsoft/logout',
  'http-api api-authorized-early POST exact /api/auth/owner/activity',
  'http-manual lib/ctm-session-context-api.js#handleCtmSessionContextApi * prefix /api/ctm/conversation/',
  'http-manual lib/ctm-session-context-api.js#handleCtmSessionContextApi * prefix /api/ctm/session-memory',
]);

// The /api/internal/... host APIs: each authenticates its own per-spawn bearer token before any
// handler body, which is why no lib/auth-rules row describes it. Keyed exactly like the walk's rows
// (`<handler> <method> <kind> <path>`); the reason cites the file:line of its own credential check.
const SELF_AUTHENTICATING_INTERNAL_HOST_APIS = new Map([
  ['http-manual lib/browser-host-api.js#createBrowserHostApi.handle * exact /api/internal/browser/contexts',
    'lib/browser-host-api.js:105 — equalToken(bearer, token) else 401 BROWSER_UNAUTHORIZED'],
  ['http-manual lib/browser-host-api.js#createBrowserHostApi.handle * exact /api/internal/browser/external/attach',
    'lib/browser-host-api.js:105 — same per-spawn bearer check (BROWSER_UNAUTHORIZED)'],
  ['http-manual lib/browser-host-api.js#createBrowserHostApi.handle * prefix /api/internal/browser',
    'lib/browser-host-api.js:105 — same per-spawn bearer check (BROWSER_UNAUTHORIZED)'],
  ['http-manual lib/browser-host-api.js#createBrowserHostApi.handle * regex ^\\/api\\/internal\\/browser\\/contexts\\/([^/]+)\\/(navigate|observe|grant-origin|request-capability|action|detect-auth|take-control|hand-back|revoke)$',
    'lib/browser-host-api.js:105 — same per-spawn bearer check (BROWSER_UNAUTHORIZED)'],
  ['http-manual lib/external-connector-host-api.js#createExternalConnectorHostApi.handle * exact /api/internal/external-connectors/read',
    'lib/external-connector-host-api.js:41 — equalToken(bearer, token) else 401 CONNECTOR_UNAUTHORIZED'],
  ['http-manual lib/runtime-goal-api.js#createRuntimeGoalApi.handle * prefix /api/internal/runtime-goals',
    'lib/runtime-goal-api.js:137 — equalToken(bearer, token) else 401 GOAL_UNAUTHORIZED'],
  ['http-manual lib/runtime-goal-api.js#createRuntimeGoalApi.handle * prefix /api/internal/runtime-interactions/',
    'lib/runtime-goal-api.js:137 — same per-spawn bearer check (GOAL_UNAUTHORIZED)'],
  ['http-manual lib/runtime-goal-api.js#createRuntimeGoalApi.handle * regex ^\\/api\\/internal\\/runtime-interactions\\/([^/]+)(?:\\/(action|resolve|cancel))?$',
    'lib/runtime-goal-api.js:137 — same per-spawn bearer check (GOAL_UNAUTHORIZED)'],
  ['http-manual lib/runtime-goal-api.js#createRuntimeGoalApi.handle GET exact /api/internal/runtime-goals/open',
    'lib/runtime-goal-api.js:137 — same per-spawn bearer check (GOAL_UNAUTHORIZED)'],
  ['http-manual lib/runtime-goal-api.js#createRuntimeGoalApi.handle POST exact /api/internal/runtime-goals/admit',
    'lib/runtime-goal-api.js:137 — same per-spawn bearer check (GOAL_UNAUTHORIZED)'],
  ['http-manual lib/runtime-goal-api.js#createRuntimeGoalApi.handle POST exact /api/internal/runtime-goals/recover',
    'lib/runtime-goal-api.js:137 — same per-spawn bearer check (GOAL_UNAUTHORIZED)'],
]);

const UNRULED_ALLOWLIST = new Map([
  ...LEGACY_LOOPBACK_ONLY.map((key) => [key, LEGACY_LOOPBACK_ONLY_REASON]),
  ...SELF_AUTHENTICATING_INTERNAL_HOST_APIS,
  // The scope route's twin: the handler's own runtime-bearer proof (lib/api/agent-memory.js
  // requireRuntimeBearer, 401 caller_unauthenticated) and, like the scope route, no auth-rules row by design.
  ['http-api api GET exact /api/agent-memory/repositories',
    "the agent-memory scope route's twin: the handler's own runtime-bearer proof, no auth-rules row by design"],
  // Memda's routing fold posts the
  // day's cell moves here through the runtime bearer (lib/api/lead-policy-cell-moves.js
  // requireRuntimeBearer, 401 caller_unauthenticated). Same class as the outcome-facts / agent-memory
  // scope routes: the handler proves the bearer itself, so it carries no lib/auth-rules row by design.
  ['http-api api POST exact /api/programs/lead-policy/cell-moves',
    "the handler's own runtime-bearer proof (Memda's loopback client), no auth-rules row by design"],
]);

// The identity of an allow-list row: a registry route by phase, a hand-written branch by dispatcher.
function unruledEntryKey(entry) {
  if (entry.surface === 'http-api') return `http-api ${entry.phase} ${entry.method} ${entry.kind} ${entry.path}`;
  return `http-manual ${entry.handler} ${entry.method} ${entry.kind} ${entry.path}`;
}

function unruledEntryLabel(entry) {
  const where = entry.surface === 'http-manual' ? entry.handler : entry.phase;
  return `${entry.method} ${entry.path} (${entry.surface}, ${where})`;
}

// A post-wall surface the census must be able to rule on: an http-api registry route outside a
// pre-auth phase, or an http-manual branch owned by one of the post-auth hand-written dispatchers.
function isPostWallSurface(entry) {
  if (entry.surface === 'http-api') return !surface.isPreAuthPhase(entry.phase);
  if (entry.surface === 'http-manual') return MANUAL_DISPATCHER_HANDLERS.has(entry.handler);
  return false;
}

// ---------------------------------------------------------------------------------------------
// Shape
// ---------------------------------------------------------------------------------------------

test('the matrix is a real census: every entry well-formed and the vocabulary is closed', () => {
  assert.ok(Array.isArray(ENTRIES) && ENTRIES.length > 400,
    `expected the census to hold the whole registry, got ${ENTRIES.length} entries`);
  for (const entry of ENTRIES) {
    assert.ok(VALID_SURFACES.has(entry.surface), `bad surface on ${JSON.stringify(entry)}`);
    assert.ok(VALID_AUTH.has(entry.auth), `bad auth "${entry.auth}" on ${entry.surface} ${entry.path || entry.type}`);
    assert.ok(VALID_CSRF.has(entry.csrf), `bad csrf "${entry.csrf}" on ${entry.surface} ${entry.path || entry.type}`);
    assert.ok(entry.surface === 'ws' ? typeof entry.type === 'string' && entry.type : typeof entry.path === 'string',
      `entry needs a path (or a WS type): ${JSON.stringify(entry)}`);
    if (entry.surface !== 'ws') assert.ok(typeof entry.method === 'string' && entry.method, `entry needs a method: ${JSON.stringify(entry)}`);
    // The credential contract: an authenticated surface refuses a revoked credential; a pre-auth
    // surface has nothing to revoke.
    assert.equal(entry.revokedCredential, isPreAuthEntry(entry) ? 'n/a' : 'refuse',
      `${entry.surface} ${entry.path || entry.type}: revokedCredential must be "refuse" for every authenticated entry`);
  }
  assert.ok(ENTRIES.every((entry) => !('justification' in entry) || typeof entry.justification === 'string'));
});

// ---------------------------------------------------------------------------------------------
// Completeness against the LIVE registries (not a grep)
// ---------------------------------------------------------------------------------------------

test('every live API registry route has a matrix entry, and every entry has a live route', () => {
  const live = surface.listLiveHttpRoutes();
  assert.ok(live.length > 100, `expected the live registry to be enumerated, got ${live.length}`);
  const liveKeys = new Set(live.map(surface.liveHttpRouteKey));
  const matrixKeys = new Set(liveHttpEntries().map(httpApiKey));

  const missing = [...liveKeys].filter((key) => !matrixKeys.has(key)).sort();
  assert.deepEqual(missing, [], `live API routes missing from auth-matrix.json: ${missing.join(' | ')}`);
  const stale = [...matrixKeys].filter((key) => !liveKeys.has(key)).sort();
  assert.deepEqual(stale, [], `auth-matrix.json entries with no live route: ${stale.join(' | ')}`);

  // Every phase the registry can dispatch in must be classified, exactly like
  // tests/route-auth-coverage.test.js: a new phase is a new security boundary until proven otherwise.
  const phases = [...new Set(live.map((route) => route.phase))].sort();
  const known = [...surface.PRE_AUTH_PHASES, ...surface.POST_AUTH_PHASES].sort();
  assert.deepEqual(phases, known, `unclassified route phase(s): ${phases.filter((p) => !known.includes(p)).join(', ')}`);
});

test('every live WS message type has a matrix entry, and every entry has a live type', () => {
  const liveTypes = surface.listLiveWsTypes();
  assert.ok(liveTypes.length > 30, `expected the WS registry to be enumerated, got ${liveTypes.length}`);
  const matrixTypes = new Set(
    ENTRIES.filter((entry) => entry.surface === 'ws' && !entry.anchor).map((entry) => entry.type),
  );
  const missing = liveTypes.filter((type) => !matrixTypes.has(type));
  assert.deepEqual(missing, [], `WS types dispatched with no auth-matrix entry: ${missing.join(', ')}`);
  const stale = [...matrixTypes].filter((type) => !liveTypes.includes(type));
  assert.deepEqual(stale, [], `auth-matrix.json WS entries with no live type: ${stale.join(', ')}`);

  // Every live type must also still have a rule row (an unruled type is authorized outright on a
  // loopback socket — server/parts/11-authorize-ws.js `if (!rule && auth.isLoopback) return true;`).
  const rules = new Set(listWsAuthRules().map((rule) => rule.type));
  const unruled = liveTypes.filter((type) => !rules.has(type));
  assert.deepEqual(unruled, [], `WS types with no auth rule: ${unruled.join(', ')}`);
});

test('every hand-written post-auth dispatch branch is in the matrix, and every row is a live branch', () => {
  // The walk reads api-prompts.js, api-reviews.js (+ the lib/review-*.js entries it calls),
  // lib/feedback-api.js and server/parts/15-runtime-dev.js (+ the lib/*-host-api.js and
  // lib/ctm-session-context-api.js handlers it dispatches) as SOURCE TEXT and re-derives their `if`
  // chains now, so a branch added to any of them with no matrix row fails here by name — and a row
  // whose branch was deleted fails here too.
  const live = surface.listLiveManualRoutes(manualDispatcherSources());
  assert.ok(live.length > 150, `expected the hand-written dispatchers to be enumerated, got ${live.length}`);
  const liveKeys = new Set(live.map(surface.manualRouteKey));
  const matrixKeys = new Set(
    manualEntries().filter((entry) => MANUAL_DISPATCHER_HANDLERS.has(entry.handler)).map(surface.manualEntryKey),
  );

  const missing = [...liveKeys].filter((key) => !matrixKeys.has(key)).sort()
    .filter((key) => !MANUAL_WALK_ALLOWLIST.has(key));
  assert.deepEqual(missing, [], `hand-written dispatch branches missing from auth-matrix.json: ${missing.join(' | ')}`);
  const stale = [...matrixKeys].filter((key) => !liveKeys.has(key)).sort();
  assert.deepEqual(stale, [], `auth-matrix.json http-manual rows with no live branch: ${stale.join(' | ')}`);

  // The PRE-wall rows are pinned (there is no `if` chain before the wall), so they are compared against
  // their own pin — and a row naming a handler neither the walk nor the pin produces cannot hide in the
  // surface either way.
  const pinned = new Set(surface.MANUAL_PRE_AUTH.map(
    (manual) => `${surface.MANUAL_PRE_AUTH_HANDLERS[manual.key]} ${manual.method} ${manual.path}`,
  ));
  const matrixPinned = new Set(manualEntries()
    .filter((entry) => PRE_WALL_HANDLERS.has(entry.handler))
    .map((entry) => `${entry.handler} ${entry.method} ${entry.path}`));
  assert.deepEqual([...pinned].filter((key) => !matrixPinned.has(key)).sort(), [],
    'pinned pre-wall http-manual rows missing from the matrix');
  assert.deepEqual([...matrixPinned].filter((key) => !pinned.has(key)).sort(), [],
    'http-manual rows with no pin and no live branch');

  const unknown = manualEntries()
    .filter((entry) => !MANUAL_DISPATCHER_HANDLERS.has(entry.handler) && !PRE_WALL_HANDLERS.has(entry.handler))
    .map((entry) => `${entry.handler} ${entry.method} ${entry.path}`);
  assert.deepEqual(unknown, [], `http-manual rows naming no known dispatcher: ${unknown.join(' | ')}`);

  // Every derived row must be re-readable at the anchor it was read from, so a renumbered or rewritten
  // branch fails naming the row rather than silently keeping a stale line number. An A4 split dispatcher
  // (api-prompts.js) reads its branch from a linked part; the row names that part in `sourceFile`.
  const lineCache = new Map();
  for (const entry of manualEntries().filter((entry) => FILE_BY_HANDLER.has(entry.handler))) {
    const file = entry.sourceFile || FILE_BY_HANDLER.get(entry.handler);
    if (!lineCache.has(file)) {
      lineCache.set(file, fs.readFileSync(path.join(CTM_ROOT, file), 'utf8').split('\n').map((line) => line.trim()));
    }
    assert.ok(lineCache.get(file).includes(entry.anchor),
      `stale anchor for ${surface.manualEntryKey(entry)}: ${file} no longer contains "${entry.anchor}"`);
  }
});

test('each entry\'s auth/csrf still matches the live rule tables (the matrix is not prose)', () => {
  let checked = 0;
  for (const entry of liveHttpEntries()) {
    if (surface.isPreAuthPhase(entry.phase)) {
      assert.ok(isPreAuthEntry(entry), `pre-auth phase ${entry.phase} must be public/pairing: ${httpApiKey(entry)}`);
      continue;
    }
    const resolved = surface.resolveRouteAuth({
      phase: entry.phase, method: entry.method, kind: entry.kind, spec: entry.path, group: entry.group,
    });
    assert.equal(entry.auth, resolved.auth, `${httpApiKey(entry)}: auth drifted (rule says ${resolved.auth})`);
    assert.equal(entry.csrf, resolved.mutation ? 'origin-check' : 'n/a', `${httpApiKey(entry)}: csrf drifted`);
    checked += 1;
  }
  assert.ok(checked > 100, `expected to re-derive most entries, checked ${checked}`);

  // The hand-written POST-AUTH branches are classified by the SAME call the registry rows use, so they
  // can drift in exactly the same way and are re-derived in exactly the same way.
  let manualChecked = 0;
  for (const entry of manualEntries().filter((e) => MANUAL_DISPATCHER_HANDLERS.has(e.handler))) {
    const resolved = resolveManualEntry(entry);
    const label = surface.manualEntryKey(entry);
    assert.equal(entry.auth, resolved.auth, `${label}: auth drifted (rule says ${resolved.auth})`);
    assert.equal(entry.csrf, resolved.mutation ? 'origin-check' : 'n/a', `${label}: csrf drifted`);
    // A branch that is not an exact path has more than one pathname a client can send; the matrix has to
    // say WHICH one it looked the rule up with, or the row is unreviewable.
    if (entry.kind !== 'exact') assert.equal(entry.samplePath, surface.manualSamplePath(entry), `${label}: samplePath drifted`);
    manualChecked += 1;
  }
  assert.ok(manualChecked > 150, `expected to re-derive the hand-written dispatch surface, checked ${manualChecked}`);

  // These dispatchers run AFTER the wall, so a branch of theirs can never be a pre-auth surface: an
  // entry that read as public/pairing would mean the walk had classified a gate as a route.
  const manualPublic = manualEntries()
    .filter((entry) => MANUAL_DISPATCHER_HANDLERS.has(entry.handler) && (entry.auth === 'public' || entry.auth === 'pairing'))
    .map((entry) => surface.manualEntryKey(entry));
  assert.deepEqual(manualPublic, [], `post-auth dispatch rows that read as pre-auth: ${manualPublic.join(' | ')}`);

  for (const entry of ENTRIES.filter((e) => e.surface === 'ws' && !e.anchor)) {
    const rule = surface.wsAuthRuleForType(entry.type);
    assert.equal(entry.auth, surface.classifyRule(rule), `ws type ${entry.type}: auth drifted`);
    assert.equal(entry.csrf, rule && rule.mutation ? 'origin-check' : 'n/a', `ws type ${entry.type}: csrf drifted`);
  }
});

// The identity of a live rule row: method + exact/regex + path. `listHttpAuthRules()` hands back the
// public projection (a regex row's `path` is its SOURCE string), and a matrix row resolves through the
// same table, so the two spellings line up exactly.
function authRuleKey(rule) {
  const path = rule.path instanceof RegExp ? rule.path.source : rule.path;
  return `${rule.method} ${rule.exact ? 'exact' : 'regex'} ${path}`;
}

test('a loopbackOnly rule that also admits the pool peer reads as loopback-or-peer-owner', () => {
  // `authorize()` (lib/auth-rules/parts/01-rule.js) lets a peer-control principal through a
  // `loopbackOnly` row that ALSO carries `peerOwner` from ANY socket, so a row reported as plain
  // `loopback-only` would under-describe who gets in. The value is derived from the LIVE rule table
  // (never a hand-written list of the rows), so a rule that gains or loses `peerOwner` moves the row
  // with it: the two sets must be exactly equal, and no peerOwner rule may read as plain `loopback-only`.
  const livePeerOwner = new Set(
    listHttpAuthRules().filter((rule) => rule.loopbackOnly && rule.peerOwner === true).map(authRuleKey),
  );
  assert.ok(livePeerOwner.size > 0, 'expected the live rule table to carry loopbackOnly + peerOwner rows');

  const rowsWithValue = new Set();
  let checked = 0;
  for (const entry of ENTRIES.filter(isPostWallSurface)) {
    const rule = entryRule(entry);
    if (!rule) continue;
    checked += 1;
    const label = `${entry.surface} ${entry.method} ${entry.path || entry.type}`;
    if (rule.loopbackOnly && rule.peerOwner === true) {
      assert.equal(entry.auth, 'loopback-or-peer-owner',
        `${label}: a peerOwner row must not read as "${entry.auth}" (the pool peer reaches it from any socket)`);
      rowsWithValue.add(authRuleKey(rule));
    } else {
      assert.notEqual(entry.auth, 'loopback-or-peer-owner',
        `${label}: only a loopbackOnly + peerOwner rule may read as loopback-or-peer-owner`);
    }
  }
  assert.ok(checked > 300, `expected to re-derive the post-wall surface, checked ${checked}`);
  // Neither direction may drift: every peerOwner rule has a row that says so, and no row says so
  // without such a rule. A peerOwner rule still reported as plain `loopback-only` shows up here as a
  // key missing from the left-hand set.
  assert.deepEqual([...rowsWithValue].sort(), [...livePeerOwner].sort(),
    'the rows reading loopback-or-peer-owner must be exactly the rules with loopbackOnly && peerOwner');
});

test('every post-wall request surface resolves to an explicit rule row (or the pinned allow-list)', () => {
  const unruled = [];
  const unruledKeys = new Set();
  let checked = 0;
  for (const entry of ENTRIES) {
    if (!isPostWallSurface(entry)) continue; // pre-wall / pinned / proxy / ws: no rule row by design
    checked += 1;
    if (entryRule(entry)) continue;
    unruledKeys.add(unruledEntryKey(entry));
    if (UNRULED_ALLOWLIST.has(unruledEntryKey(entry))) continue;
    unruled.push(unruledEntryLabel(entry));
  }
  assert.ok(checked > 300, `expected to re-derive the post-wall surface, checked ${checked}`);
  assert.deepEqual(unruled, [],
    `post-wall request surfaces with NO auth rule row (the wall's null-rule fallback leaves them loopback-only): ${unruled.join(' | ')}`);

  // The other direction: an allow-list row whose route NOW has a rule, or no longer exists at all, is
  // stale (it is absent from the live unruled set either way), and stale pins are how a "temporary"
  // exemption silently becomes permanent.
  const stale = [...UNRULED_ALLOWLIST.keys()].filter((key) => !unruledKeys.has(key)).sort();
  assert.deepEqual(stale, [],
    `allow-list rows whose route now HAS an auth rule or no longer exists (delete them from UNRULED_ALLOWLIST): ${stale.join(' | ')}`);
});

test('the fifteen previously-unruled api-prompts.js routes carry the explicit rule this change adds', () => {
  // follow-up: api-prompts.js#handlePromptApi served these with NO rule row (null -> loopback
  // only). The sample path mirrors the shape api-prompts.js itself matches (`\d+` ids, `[^/]+` for
  // the memda-draft key), and the expected tuple is the scope/mutation/stepUp this change decided.
  const rows = [
    { method: 'GET', path: '/api/claude-desktop/forks', scope: 'read', mutation: false, stepUp: 'never' },
    { method: 'POST', path: '/api/claude-desktop/convert', scope: 'admin', mutation: true, stepUp: 'remote' },
    { method: 'DELETE', path: '/api/permissions/rules/7', scope: 'admin', mutation: true, stepUp: 'remote' },
    { method: 'DELETE', path: '/api/templates/7', scope: 'admin', mutation: true, stepUp: 'remote' },
    { method: 'GET', path: '/api/resource-links', scope: 'read', mutation: false, stepUp: 'never' },
    { method: 'GET', path: '/api/resource-views', scope: 'read', mutation: false, stepUp: 'never' },
    { method: 'GET', path: '/api/storage/locations', scope: 'read', mutation: false, stepUp: 'never' },
    { method: 'PUT', path: '/api/storage/backup-dirs', scope: 'admin', mutation: true, stepUp: 'remote' },
    { method: 'POST', path: '/api/storage/migration/preview', scope: 'admin', mutation: true, stepUp: 'remote' },
    { method: 'POST', path: '/api/storage/migration/apply', scope: 'admin', mutation: true, stepUp: 'remote' },
    { method: 'DELETE', path: '/api/queue-linked-prompts/7', scope: 'admin', mutation: true, stepUp: 'remote' },
    { method: 'GET', path: '/api/memda-draft/d1', scope: 'read', mutation: false, stepUp: 'never' },
    { method: 'PUT', path: '/api/memda-draft/d1', scope: 'admin', mutation: true, stepUp: 'remote' },
    { method: 'POST', path: '/api/memda-draft/d1', scope: 'admin', mutation: true, stepUp: 'remote' },
    { method: 'DELETE', path: '/api/memda-draft/d1', scope: 'admin', mutation: true, stepUp: 'remote' },
  ];
  assert.equal(rows.length, 15, 'the table names fifteen routes');
  for (const row of rows) {
    const rule = getHttpAuthRule(row.method, row.path);
    const label = `${row.method} ${row.path}`;
    assert.ok(rule, `${label}: no rule row (still loopback-only by fallback)`);
    assert.equal(rule.scope, row.scope, `${label}: scope`);
    assert.equal(rule.mutation, row.mutation, `${label}: mutation`);
    assert.equal(rule.stepUp, row.stepUp, `${label}: stepUp`);
    // Today's policy made explicit, not widened: loopback admitted, every remote caller refused.
    assert.equal(rule.loopbackOnly, true, `${label}: loopbackOnly (a remote caller must stay refused)`);
    assert.deepEqual(
      authorize({ authenticated: true, isLoopback: false, scope: 'admin' }, rule),
      { ok: false, status: 403, code: 'loopback_only' },
      `${label}: an authenticated remote admin is refused`,
    );
  }
});

test('the four owner-question routes carry an explicit loopback-only rule (policy written down, not widened)', () => {
  // These landed with no rule row (null -> loopback
  // only). The writes take the grant doors' class (respond / mutation / step-up remote), the reads a
  // plain read; every row stays loopbackOnly, so a local runtime-bearer caller is admitted and every
  // remote caller is refused exactly as before.
  const rows = [
    { method: 'GET', path: '/api/owner-questions/mine', scope: 'read', mutation: false, stepUp: 'never' },
    { method: 'GET', path: '/api/owner-questions', scope: 'read', mutation: false, stepUp: 'never' },
    { method: 'POST', path: '/api/owner-questions', scope: 'respond', mutation: true, stepUp: 'remote' },
    { method: 'POST', path: '/api/owner-questions/oq_1a2b3c4d5e6f7a8b/close', scope: 'respond', mutation: true, stepUp: 'remote' },
  ];
  for (const row of rows) {
    const rule = getHttpAuthRule(row.method, row.path);
    const label = `${row.method} ${row.path}`;
    assert.ok(rule, `${label}: no rule row (still loopback-only by fallback)`);
    assert.equal(rule.scope, row.scope, `${label}: scope`);
    assert.equal(rule.mutation, row.mutation, `${label}: mutation`);
    assert.equal(rule.stepUp, row.stepUp, `${label}: stepUp`);
    assert.equal(rule.loopbackOnly, true, `${label}: loopbackOnly (a remote caller must stay refused)`);
    // The loopback principal lib/auth-context.js builds for a local caller (every scope, step-up fresh).
    assert.deepEqual(
      authorize({ authenticated: true, isLoopback: true, scopes: new Set(ALL_SCOPES), stepUpFresh: true, source: 'loopback' }, rule),
      { ok: true },
      `${label}: a local caller is still admitted`,
    );
    assert.deepEqual(
      authorize({ authenticated: true, isLoopback: false, scope: 'admin' }, rule),
      { ok: false, status: 403, code: 'loopback_only' },
      `${label}: an authenticated remote admin is refused`,
    );
  }
});

// ---------------------------------------------------------------------------------------------
// The refusal criterion
// ---------------------------------------------------------------------------------------------

test('every public/pre-auth entry carries a one-line justification', () => {
  const unproven = ENTRIES.filter(isPreAuthEntry)
    .filter((entry) => !(typeof entry.justification === 'string' && entry.justification.trim().length >= MIN_JUSTIFICATION))
    .map((entry) => `${entry.surface} ${entry.path || entry.type}`);
  assert.deepEqual(unproven, [], `public/pre-auth entries with no justification: ${unproven.join(' | ')}`);
  const publicCount = ENTRIES.filter(isPreAuthEntry).length;
  assert.ok(publicCount > 20, `expected the pre-auth census to be populated, got ${publicCount}`);
});

// ---------------------------------------------------------------------------------------------
// The behavioral half: a revoked credential is refused, a missing Origin is refused
// ---------------------------------------------------------------------------------------------

// A device token the store no longer holds (`resolveDeviceToken` returns nothing) — the shape
// lib/auth-context.js produces for a revoked/expired token: unauthenticated, non-loopback, no scopes.
function revokedDeviceTokenAuth() {
  const req = { socket: { remoteAddress: '198.51.100.9' }, headers: {} };
  return resolveAuthContext(req, new URL('http://ctm.test/api/auth/me'), {
    config: { token: 'legacy-token' },
    getAuthToken: () => 'revoked-device-token',
    isLocalhost: () => false,
    resolveDeviceToken: () => null,
  });
}

// A non-loopback, browser-like request: it names a foreign Origin and advertises itself as a
// cross-site fetch, which is what a page on another host looks like to `originAllowed`.
function browserLikeRequest({ origin, fetchSite }) {
  const headers = { host: 'ctm.example:3456' };
  if (origin !== undefined) headers.origin = origin;
  if (fetchSite !== undefined) headers['sec-fetch-site'] = fetchSite;
  return { method: 'POST', socket: { remoteAddress: '198.51.100.9' }, headers };
}

test('a revoked device token is refused for every session / admin entry', () => {
  const auth = revokedDeviceTokenAuth();
  assert.equal(auth.authenticated, false, 'the revoked-token context must not be authenticated');
  let checked = 0;
  for (const entry of ENTRIES.filter((e) => e.auth === 'session' || e.auth === 'admin')) {
    const rule = entryRule(entry) || undefined;
    const decision = authorize(auth, rule, { enforceStepUp: true });
    assert.equal(decision.ok, false,
      `${entry.surface} ${entry.path || entry.type}: a revoked device token was NOT refused (${JSON.stringify(decision)})`);
    checked += 1;
  }
  assert.ok(checked > 100, `expected to exercise most authenticated entries, checked ${checked}`);
});

test('a browser-like cross-site / missing-Origin request is refused on every state-changing entry', () => {
  let checked = 0;
  for (const entry of ENTRIES.filter((e) => e.csrf === 'origin-check')) {
    const rule = entryMutatingRule(entry);
    if (!rule || !rule.mutation) continue;
    const label = `${entry.surface} ${entry.path || entry.type}`;

    // (1) a foreign Origin on a same-origin-advertised fetch: refused by the allowlist.
    const foreign = authorizeRequestOrigin(
      browserLikeRequest({ origin: 'https://evil.example', fetchSite: 'same-origin' }), rule, {},
    );
    assert.equal(foreign.ok, false, `${label}: a foreign Origin was not refused (${JSON.stringify(foreign)})`);

    // (2) no Origin at all, but the request says it is a cross-site fetch: refused before the
    //     allowlist is even consulted. (Origin is bound to the connection, so a browser-like caller
    //     that omits it still identifies itself through Sec-Fetch-Site; an Origin-less NON-browser
    //     client — a CLI — is deliberately admitted: lib/transport-security.js originAllowed()
    //     returns ok for the 'absent' state.)
    const noOrigin = authorizeRequestOrigin(browserLikeRequest({ fetchSite: 'cross-site' }), rule, {});
    assert.equal(noOrigin.ok, false, `${label}: a cross-site fetch with no Origin was not refused`);
    checked += 1;
  }
  assert.ok(checked > 50, `expected to exercise most state-changing entries, checked ${checked}`);

  // The WS upgrade boundary runs the same decision one connection earlier.
  const refused = rejectInvalidOriginUpgrade(
    { headers: { host: 'ctm.example:3456', origin: 'null' } },
    { end() {}, destroy() {} },
  );
  assert.equal(refused, true, 'an invalid Origin must be refused at the WS upgrade boundary');
});

// ---------------------------------------------------------------------------------------------
// The results this census must pin
// ---------------------------------------------------------------------------------------------

test('the census contains those results', () => {
  // (SEC-01): GET /api/storage/shadow-stats used to be answered in a pre-auth phase.
  const shadow = ENTRIES.find((entry) => entry.surface === 'http-api' && entry.path === '/api/storage/shadow-stats');
  assert.ok(shadow, 'GET /api/storage/shadow-stats is not in the matrix at all');
  assert.notEqual(shadow.auth, 'public', 'GET /api/storage/shadow-stats must NOT be public');
  assert.equal(surface.isPreAuthPhase(shadow.phase), false,
    `/api/storage/shadow-stats is in pre-auth phase ${shadow.phase}`);
  assert.equal(shadow.phase, 'api-authorized-early', 'the SEC-01 route moved phases; re-derive the row');

  // (SEC-06): the executable/trust-bearing settings keys moved to one admin write surface.
  const adminSettings = ENTRIES.filter(
    (entry) => entry.surface === 'http-api' && entry.method === 'PUT' && /\\\/api\\\/admin\\\/settings/.test(entry.path),
  );
  assert.equal(adminSettings.length, 1, `expected exactly one PUT /api/admin/settings/:key row, got ${adminSettings.length}`);
  assert.equal(adminSettings[0].auth, 'admin',
    'PUT /api/admin/settings/:key must be plain admin (primitive writes stay on the generic rows)');
  assert.equal(adminSettings[0].csrf, 'origin-check', 'the admin settings write is a mutation');

  // Keeps the generic settings write itself: PUT /api/settings is NOT a registered route — it is
  // answered by api-prompts.js#handlePromptApi after the wall, which is exactly why it was missing from
  // the census before this walk existed.
  const settings = manualEntries().filter((entry) => entry.method === 'PUT' && entry.path === '/api/settings');
  assert.equal(settings.length, 1, `expected exactly one PUT /api/settings row, got ${settings.length}`);
  assert.equal(settings[0].handler, 'api-prompts.js#handlePromptApi',
    'PUT /api/settings is dispatched by the hand-written api-prompts.js chain');
  assert.equal(settings[0].kind, 'exact', 'PUT /api/settings is an exact match');
  assert.notEqual(settings[0].auth, 'public', 'PUT /api/settings must never be public');
  assert.equal(settings[0].auth, 'admin',
    'PUT /api/settings must resolve to the admin write rule (admin scope; the passkey step-up was retired 12-01)');
  assert.equal(settings[0].csrf, 'origin-check', 'PUT /api/settings is a mutation');

  // (SEC-02): the oauth-proxy legacy relay is behind the per-spawn client secret, never the
  // loopback bind alone.
  const relay = ENTRIES.filter((entry) => entry.surface === 'proxy' && entry.auth === 'proxy-client-secret');
  assert.equal(relay.length, 1, `expected one legacy-relay proxy row, got ${relay.length}`);
  assert.equal(relay[0].csrf, 'origin-check', 'the legacy relay checks Host + Origin before reading any credential');
});

test('the pinned proxy rows still match the oauth-proxy dispatch they were read from', () => {
  const sources = new Map([
    ['oauth-proxy.js', fs.readFileSync(path.join(CTM_ROOT, 'oauth-proxy.js'), 'utf8')],
    ['lib/model-proxy/legacy-relay.js', fs.readFileSync(path.join(CTM_ROOT, 'lib', 'model-proxy', 'legacy-relay.js'), 'utf8')],
  ]);
  for (const pinned of surface.PROXY_SURFACES) {
    const source = sources.get(pinned.source);
    assert.ok(source, `unknown proxy source ${pinned.source}`);
    assert.ok(source.includes(pinned.anchor),
      `proxy row "${pinned.path}" (${pinned.auth}) is stale: ${pinned.source} no longer contains ${pinned.anchor}`);
  }
  const entries = ENTRIES.filter((entry) => entry.surface === 'proxy');
  assert.equal(entries.length, surface.PROXY_SURFACES.length,
    'every pinned proxy surface must be in the matrix');
});

// ---------------------------------------------------------------------------------------------
// A GENERATED test over the
// census — every `loopback-or-peer-owner` row must refuse an UNSIGNED pool bearer
// (`peer_signature_required`) and a SIGNED non-coordinator member (`owner_channel_required`), and
// pass a SIGNED coordinator. Generated from lib/security/auth-matrix.json, so a new peerOwner row
// cannot escape it (the matrix-parity test above fails first if the table is stale).
// ---------------------------------------------------------------------------------------------

// The self-id test seam lives in the LEAF core (lib/peer-sign.js), so this test adds no roster/db
// closure to its require graph (the override it sets is read by lib/peer-identity.js's `_selfInstanceId`).
const peerIdentity = require('../lib/peer-sign');

/** Run `fn` with the population assignment stubbed so `isOwnerMachine` names `coordinatorId`. */
function withCoordinator(coordinatorId, fn) {
  const p = require.resolve('../lib/population-configuration');
  const saved = require.cache[p];
  require.cache[p] = { id: p, filename: p, loaded: true, exports: {
    currentPopulationConfiguration: () => ({ configured: true, assignment: { coordinatorIds: coordinatorId ? [coordinatorId] : [] } }),
  } };
  try { return fn(); } finally { if (saved) require.cache[p] = saved; else delete require.cache[p]; }
}

/** A pool-bearer principal in the expected shape. */
function poolPrincipal({ proven, provenInstanceId }) {
  return {
    authenticated: true, isLoopback: false, scopes: new Set(['sync', 'peer-control']),
    stepUpFresh: false, source: 'machine-pool', proven, provenInstanceId, claimedInstanceId: provenInstanceId, keyid: provenInstanceId,
  };
}

test('every peerOwner row refuses an unsigned pool bearer and a signed non-coordinator, and passes a signed coordinator', () => {
  const rows = ENTRIES.filter((entry) => entry.auth === 'loopback-or-peer-owner');
  assert.ok(rows.length >= 15, `expected the census to carry the peerOwner rows, saw ${rows.length}`);

  withCoordinator('hub-coord', () => {
    let checked = 0;
    for (const entry of rows) {
      const rule = entryRule(entry);
      const label = `${entry.method} ${entry.path || entry.samplePath || entry.type}`;
      assert.ok(rule && rule.peerOwner === true, `${label}: the row must resolve to a peerOwner rule`);
      // UNSIGNED pool bearer ⇒ the mixed-version code (the box must be upgraded).
      assert.deepEqual(authorize(poolPrincipal({ proven: false, provenInstanceId: '' }), rule),
        { ok: false, status: 403, code: 'peer_signature_required' }, `${label}: unsigned`);
      // SIGNED, but not an owner machine ⇒ the owner_channel_required refusal.
      assert.deepEqual(authorize(poolPrincipal({ proven: true, provenInstanceId: 'box-member' }), rule),
        { ok: false, status: 403, code: 'owner_channel_required' }, `${label}: non-coordinator`);
      // SIGNED by the coordinator ⇒ passes.
      assert.equal(authorize(poolPrincipal({ proven: true, provenInstanceId: 'hub-coord' }), rule).ok, true, `${label}: coordinator`);
      checked += 1;
    }
    assert.ok(checked >= 15, `checked ${checked} peerOwner rows`);
  });
});

// ---------------------------------------------------------------------------------------------
// A4 split support (folded in from manual-dispatch-surface-a4.test.js: the ctm tests/ file count is
// at its ceiling). Block-scoped so its helpers cannot collide with the census above.
// A4 split support in lib/security/manual-dispatch-surface.js. tools/split-section.js moves a large
// dispatcher's body into linked part files and leaves the entry with a generated `// @a4-link` block
// (see docs/contributing/split-files.md); api-prompts.js is such an entry today (its `handlePromptApi`
// lives in server/api-prompts/part-01.js). The walk must still enumerate the dispatcher:
//   * the entry names its parts (a4LinkedPartFiles — a pure text read of the entry's own link block);
//   * the caller reads each part and hands it to the walk under its own path;
//   * the row keeps the ENTRY's census identity (`api-prompts.js#handlePromptApi`) and names the file
//     it was actually read from (`sourceFile`), so a future split never renames a matrix row.
//
// The synthetic cases pin the resolution and its refusals; the last case runs the REAL api-prompts.js
// (read PHYSICALLY — see readPhysical below) so a rename/move of its parts fails here by name.
//
// The census itself does NOT depend on this resolution: bin/gen-auth-matrix.js and the census test both
// read a split entry through the a4 virtual layer (tools/lib/a4-test-fs.js), which already presents the
// pre-split text. This module stays view-agnostic so a caller that hands it raw bytes still works.
{
  const dispatch = require('../lib/security/manual-dispatch-surface.js');
  const { MANUAL_DISPATCHERS, a4LinkedPartFiles, enumerateManualRoutes } = dispatch;

  // A split entry: only the generated link block names the part that holds the function.
  const SPLIT_ENTRY = [
    '// @a4-link-begin -- generated by tools/split-section.js; never edit by hand',
    "const srv = require('./lib/module-link').create(__filename);",
    "srv.$define('server/api-prompts/part-01', require('./server/api-prompts/part-01'));",
    'srv.$link();',
    '// @a4-link-end',
    '',
    "module.exports = require('./lib/module-link').create(__filename).exports;",
    '',
  ].join('\n');

  // The linked part: the real dispatcher body, read from the part's own line numbering.
  const SPLIT_PART = [
    "'use strict';",
    '',
    'function handlePromptApi(req, res, url) {',
    '  const p = url.pathname;',
    "  if (p === '/api/prompts' && req.method === 'GET') return listPrompts(req, res);",
    "  if (p.match(/^\\/api\\/prompts\\/\\d+$/) && req.method === 'PUT') return updatePrompt(req, res);",
    '  return false;',
    '}',
    '',
    'module.exports = { handlePromptApi };',
    '',
  ].join('\n');

  // A minimal source that satisfies one MANUAL_DISPATCHERS row (one branch), so a fixture only has to
  // override the dispatcher under test (enumerateManualRoutes walks every row).
  function stubSource(spec) {
    if (spec.table) return `const ${spec.table} = [];\n`;
    const body = `  const p = url.pathname;\n  if (p === '/api/stub') return true;\n  return false;\n`;
    if (spec.container) {
      return `function ${spec.container}() {\n  function ${spec.function}(req, res, url) {\n${body}  }\n  return { handle: ${spec.function} };\n}\nmodule.exports = { ${spec.container} };\n`;
    }
    return `function ${spec.function}(req, res, url) {\n${body}}\nmodule.exports = { ${spec.function} };\n`;
  }

  function stubSources() {
    const sources = new Map();
    for (const spec of MANUAL_DISPATCHERS) sources.set(spec.file, stubSource(spec));
    return sources;
  }

  function apiPromptsSpec() {
    return MANUAL_DISPATCHERS.find((spec) => spec.id === 'api-prompts');
  }

  // The PHYSICAL bytes of a file in this checkout. tools/lib/a4-test-fs.js (preloaded into every test
  // child) rewrites a test module's utf8 read of a split entry to the entry's PRE-SPLIT text — which is
  // the right view for the census, whose callers read through the same layer, but the wrong view for
  // THIS file: it pins the walk's own resolution of an on-disk `// @a4-link` shim. The layer leaves
  // non-utf8 reads alone, so a Buffer read (no encoding) is the documented way to see physical text.
  function readPhysical(rel) {
    return fs.readFileSync(path.join(CTM_ROOT, rel)).toString('utf8');
  }

  test('A4: the walk finds a function that lives in a linked part, keeping the entry identity', () => {
    const sources = stubSources();
    sources.set('api-prompts.js', SPLIT_ENTRY);
    sources.set('server/api-prompts/part-01.js', SPLIT_PART);

    const rows = enumerateManualRoutes(sources).filter((row) => row.handler === 'api-prompts.js#handlePromptApi');
    assert.equal(rows.length, 2, 'both branches of the part are enumerated');
    for (const row of rows) {
      assert.equal(row.sourceFile, 'server/api-prompts/part-01.js', 'the row names the file it was read from');
      // The anchor is the part's own line, trimmed — never the entry's (which no longer holds it).
      assert.ok(SPLIT_PART.split('\n')[row.line - 1].trim().startsWith('if (p'), `anchor line ${row.line}`);
      assert.equal(row.anchor, SPLIT_PART.split('\n')[row.line - 1].trim());
    }
    const exact = rows.find((row) => row.kind === 'exact');
    assert.equal(exact.path, '/api/prompts');
    assert.equal(exact.method, 'GET');
  });

  test('A4: a dispatcher that is NOT split keeps its own file as sourceFile', () => {
    const sources = stubSources();
    const rows = enumerateManualRoutes(sources).filter((row) => row.handler === 'lib/feedback-api.js#handleFeedbackApi');
    assert.ok(rows.length > 0, 'the unsplit dispatcher is still enumerated');
    for (const row of rows) assert.equal(row.sourceFile, 'lib/feedback-api.js');
  });

  test('A4: a split entry whose part was not supplied is REFUSED, never read as an empty surface', () => {
    const sources = stubSources();
    sources.set('api-prompts.js', SPLIT_ENTRY); // part-01 deliberately omitted
    assert.throws(
      () => enumerateManualRoutes(sources),
      /api-prompts\.js: no function handlePromptApi\(\)/,
      'a missing part is a refusal naming the entry identity',
    );
  });

  test('A4: a dispatcher file with no source text at all is still refused', () => {
    const sources = stubSources();
    sources.delete('api-prompts.js');
    assert.throws(() => enumerateManualRoutes(sources), /no source text for api-prompts\.js/);
  });

  test('a4LinkedPartFiles reads the link block only, resolving part specifiers against the entry dir', () => {
    assert.deepEqual(a4LinkedPartFiles('api-prompts.js', SPLIT_ENTRY), ['server/api-prompts/part-01.js']);
    // A nested entry resolves against its own directory, and a bare spec gains the `.js` suffix.
    const nested = [
      '// @a4-link-begin',
      "srv.$define('lib/x/part-01', require('./x/part-01'));",
      "srv.$define('lib/x/part-02', require('./x/part-02.js'));",
      '// @a4-link-end',
    ].join('\n');
    assert.deepEqual(a4LinkedPartFiles('lib/foo.js', nested), ['lib/x/part-01.js', 'lib/x/part-02.js']);
    // A file with no link block links nothing; a malformed block links nothing either (the walk then
    // refuses on the entry, rather than inventing parts).
    assert.deepEqual(a4LinkedPartFiles('lib/bar.js', "'use strict';\nmodule.exports = {};\n"), []);
    assert.deepEqual(a4LinkedPartFiles('lib/baz.js', '// @a4-link-begin\nsrv.$link();\n'), []);
    assert.deepEqual(a4LinkedPartFiles('lib/quad.js', null), []);
  });

  test('A4: the REAL api-prompts.js entry resolves its parts and its dispatcher through them', () => {
    const spec = apiPromptsSpec();
    const entry = readPhysical(spec.file);
    const parts = a4LinkedPartFiles(spec.file, entry);
    assert.ok(parts.length >= 1, `api-prompts.js must link at least one part, got ${JSON.stringify(parts)}`);
    for (const part of parts) assert.ok(fs.existsSync(path.join(CTM_ROOT, part)), `linked part is missing: ${part}`);

    const sources = new Map([[spec.file, entry]]);
    for (const part of parts) sources.set(part, readPhysical(part));
    // Every other row is stubbed: this test is about api-prompts.js only.
    for (const other of MANUAL_DISPATCHERS) if (other.file !== spec.file) sources.set(other.file, stubSource(other));

    const rows = enumerateManualRoutes(sources).filter((row) => row.handler === spec.handler);
    assert.ok(rows.length > 100, `expected the real dispatcher's branches, got ${rows.length}`);
    for (const row of rows) {
      assert.ok(parts.includes(row.sourceFile), `${row.method} ${row.path}: sourceFile ${row.sourceFile} is not a linked part`);
      const text = sources.get(row.sourceFile).split('\n')[row.line - 1].trim();
      assert.equal(row.anchor, text, `${row.method} ${row.path}: anchor is the part's own line`);
    }
  });
}
