'use strict';

// @test-inputs: ../lib/fleet-session-lists.js ../lib/fleet-conversation-route.js ../lib/auth-rules.js ../lib/api-router.js ../lib/api/sessions.js ../api-prompts.js ../lib/api/sessions/ ../lib/auth-rules/

// A census gate over the session-list surfaces, extended to cover the one route dispatched by a
// legacy if/else chain.
// A new session-list surface that bypasses the primitive — a route registered without
// `fleetRouted`, or a box path that never admits the peer bearer — is meant to FAIL here, by name.
//
// Each loop carries its own meta-check that the resolver can actually fail; without them a broken
// loop would read as a green gate.

const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');

const { FLEET_LIST_ROUTES, FLEET_ROUTED, fleetRouted } = require('../lib/fleet-session-lists');
// requiring this file is what fills FLEET_LIST_ROUTES['GET /api/conversations'] — a module-load
// side effect, exactly as api-prompts.js's own lazy require of it does at request time.
require('../lib/fleet-conversation-route');
const apiRouter = require('../lib/api-router');
const authRules = require('../lib/auth-rules');
const remoteMachineProxy = require('../lib/remote-machine-proxy');

// The legacy dispatch chain itself. `/api/conversations` is answered by api-prompts.js's if/else
// chain, which no `ApiRouter.prototype.register` capture can see (below) — so that one class of
// route is censused by reading the source for the `fleetRouted('<key>'` call that wires it.
const API_PROMPTS_SOURCE = fs.readFileSync(path.join(__dirname, '..', 'api-prompts.js'), 'utf8');

/**
 * fallback, SOURCE check by design: does api-prompts.js build a handler for `routeKey` through
 * `fleetRouted('<routeKey>'` at module scope? A route wired any other way (or not at all) fails.
 */
function legacyFleetDispatch(routeKey) {
  const escaped = String(routeKey).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`fleetRouted\\(\\s*'${escaped}'`).test(API_PROMPTS_SOURCE);
}

function splitKey(routeKey) {
  const index = String(routeKey).indexOf(' ');
  return [String(routeKey).slice(0, index).toUpperCase(), String(routeKey).slice(index + 1)];
}

// -------------------------------------------------------------------------------------------
// every FLEET_LIST_ROUTES key resolves to a handler built by fleetRouted
// -------------------------------------------------------------------------------------------

/**
 * The real route table, read the way the running server builds it: `ApiRouter.prototype.register`
 * is wrapped to capture the descriptors registered under it, and `machineRouted` is wrapped to
 * remember the `local` it was handed (nests `fleetRouted(...)` inside `machineRouted(...)`,
 * so the symbol is one level in for the two session-list rows).
 *
 * Both session-list rows (`GET /api/recent-sessions`, `GET /api/sessions/search`) are registered by
 * `lib/api/sessions.js`, so that is the module this capture drives. A later change that fills
 * FLEET_LIST_ROUTES from a DIFFERENT registering module must add it here too (a route registered
 * off the router table — api-prompts.js's legacy if/else chain — is not reachable from this seam at
 * all); until then the loop fails loudly, naming the key that has no row.
 */
let capturedTable = null;

function capturedRouteTable() {
  // The api-router singleton refuses a duplicate exact registration, so this runs ONCE per process.
  if (capturedTable) return capturedTable;
  const routes = [];
  const wrappers = new Map();
  const originalRegister = apiRouter.ApiRouter.prototype.register;
  const originalMachineRouted = remoteMachineProxy.machineRouted;
  apiRouter.ApiRouter.prototype.register = function register(group, list) {
    for (const route of list) routes.push(route);
    return originalRegister.call(this, group, list);
  };
  remoteMachineProxy.machineRouted = function captureMachineRouted(route, local) {
    wrappers.set(route, local);
    return originalMachineRouted(route, local);
  };
  try {
    require('../lib/api/sessions').register();
  } finally {
    apiRouter.ApiRouter.prototype.register = originalRegister;
    remoteMachineProxy.machineRouted = originalMachineRouted;
  }
  capturedTable = { routes, wrappers };
  return capturedTable;
}

/** `{found, tag}` for one route key — `tag === null` means "registered, but not by fleetRouted". */
function fleetTagOf(routeKey, table) {
  const [method, path] = splitKey(routeKey);
  const registered = (table.routes || []).find((route) => route.method === method && route.path === path);
  if (!registered) return { found: false, tag: null };
  if (registered.handler && registered.handler[FLEET_ROUTED]) {
    return { found: true, tag: registered.handler[FLEET_ROUTED] };
  }
  const inner = (table.wrappers || new Map()).get(routeKey);
  if (inner && inner[FLEET_ROUTED]) return { found: true, tag: inner[FLEET_ROUTED] };
  return { found: true, tag: null };
}

test('every fleet list route is registered with a handler built by fleetRouted', () => {
  const table = capturedRouteTable();
  const keys = Object.keys(FLEET_LIST_ROUTES);
  assert.ok(keys.length > 0, 'FLEET_LIST_ROUTES is empty — the loops below would be vacuous');
  for (const key of keys) {
    const resolved = fleetTagOf(key, table);
    if (!resolved.found) {
      // a route dispatched by api-prompts.js's legacy if/else chain is invisible to the router
      // seam above; the source check is its census (documented in legacyFleetDispatch).
      assert.equal(legacyFleetDispatch(key), true,
        `${key}: no API router row registers it AND api-prompts.js never dispatches it through fleetRouted(...)`);
      continue;
    }
    assert.equal(resolved.tag, key,
      `${key}: the registered handler was not built by fleetRouted — it would bypass the fan-out primitive`);
  }
});

test('meta: the legacy-chain source check can fail, so an unwired route is caught', () => {
  assert.equal(legacyFleetDispatch('GET /api/conversations'), true,
    'the conversations key IS wired through fleetRouted in api-prompts.js');
  // A key nothing wires, and a key wired by the router table instead of the legacy chain.
  assert.equal(legacyFleetDispatch('GET /api/__never_wired'), false);
  assert.equal(legacyFleetDispatch('GET /api/recent-sessions'), false);
});

test('meta: the router-table resolver is blind to the legacy chain (the reason for the fallback)', () => {
  const resolved = fleetTagOf('GET /api/conversations', capturedRouteTable());
  assert.deepEqual(resolved, { found: false, tag: null },
    'api-prompts.js is not reachable from the ApiRouter capture — hence the source check above');
});

test('meta: the census resolver reads the tag and can fail (bare handler and machineRouted-wrapped)', () => {
  const local = () => undefined;
  const spec = {
    rowsKey: 'sessions',
    rowId: (row) => String(row.id || ''),
    select: (rows) => rows,
    lastGood: false,
    unfiltered: () => false,
    limitOf: () => 10,
  };
  const routeKey = 'GET /api/__fleet_self_check';
  const bare = fleetRouted(routeKey, local, spec);
  assert.equal(bare[FLEET_ROUTED], routeKey, 'fleetRouted tags its handler with its route key');

  const wrapped = remoteMachineProxy.machineRouted(routeKey, bare);
  const taggedTable = {
    routes: [{ method: 'GET', path: '/api/__fleet_self_check', handler: wrapped }],
    wrappers: new Map([[routeKey, bare]]),
  };
  assert.deepEqual(fleetTagOf(routeKey, taggedTable), { found: true, tag: routeKey },
    'the wrapper hop uses is resolved');

  // ...and the resolver really can fail: an untagged handler, and an unregistered path.
  const untaggedTable = {
    routes: [{ method: 'GET', path: '/api/__fleet_self_check', handler: () => undefined }],
    wrappers: new Map(),
  };
  assert.deepEqual(fleetTagOf(routeKey, untaggedTable), { found: true, tag: null });
  assert.deepEqual(fleetTagOf(routeKey, { routes: [], wrappers: new Map() }), { found: false, tag: null });

  // The real registration machinery is exercised too (the sessions module registers its rows).
  const real = capturedRouteTable();
  assert.ok(real.routes.some((route) => route.path === '/api/recent-sessions'),
    'the capture really sees the session-list rows (so the loop above is not blind)');
});

// -------------------------------------------------------------------------------------------
// the box admits the peer bearer on every fleet path
// -------------------------------------------------------------------------------------------

/** The sync peer bearer: authenticated, not loopback, and carrying only `peer-control`. */
const PEER_CONTROL_AUTH = {
  authenticated: true,
  isLoopback: false,
  scopes: new Set([authRules.PEER_CONTROL_SCOPE]),
};

test('every fleet list path is admitted for the peer bearer by lib/auth-rules.js', () => {
  for (const key of Object.keys(FLEET_LIST_ROUTES)) {
    const [method, path] = splitKey(key);
    const rule = authRules.getHttpAuthRule(method, path);
    assert.ok(rule, `${key}: no auth rule — the box would answer auth_rule_missing`);
    assert.equal(rule.peerControl, true, `${key}: the box would 401/403 the peer leg`);
    assert.deepEqual(authRules.authorize(PEER_CONTROL_AUTH, rule), { ok: true }, `${key}: the peer bearer is refused`);
  }
});

test('meta: the same evaluation REFUSES a path with no peerControl row, so the check can fail', () => {
  const rule = authRules.getHttpAuthRule('GET', '/api/sessions/standup');
  assert.ok(rule, 'the standup path HAS a rule — so the refusal below is about peerControl, not absence');
  assert.notEqual(rule.peerControl, true);
  const verdict = authRules.authorize(PEER_CONTROL_AUTH, rule);
  assert.equal(verdict.ok, false, 'a plain read row is out of reach for the peer bearer');
  assert.equal(verdict.code, 'insufficient_scope');

  // A known fleet path (once add the row) is the contrast: /api/recent-sessions already
  // carries the flag, so the meta-check is exercising a real asymmetry, not a broken matcher.
  const recent = authRules.getHttpAuthRule('GET', '/api/recent-sessions');
  assert.equal(recent.peerControl, true);
  assert.deepEqual(authRules.authorize(PEER_CONTROL_AUTH, recent), { ok: true });
});
