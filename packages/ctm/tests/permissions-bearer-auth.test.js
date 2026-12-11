'use strict';

// @test-inputs: ../lib/api/permissions.js ../server/init/14.js
//
// CTM accepts the Memda caller's CTM token as `Authorization: Bearer` on
// POST /api/permissions/check.
//
// packages/agent/tools/permission-checker.js used to build `...?token=<CTM token>`; it now sends the header
// instead (packages/agent/tests/permission-checker-auth-header.test.js pins that side). This file pins the
// CTM side: the token reader (`getAuthToken`, server/parts/11-authorize-ws.js:85-91 — the REAL
// function the server dispatches with), the resolver (`resolveAuthContext`, lib/auth-context.js), and
// the route's authorization (`lib/auth-rules.js`) on a request that carries ONLY the header.

const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
const acorn = require('acorn');

const { getAuthToken } = require('../server/parts/11-authorize-ws');
const { resolveAuthContext } = require('../lib/auth-context');
const { authorize, getHttpAuthRule } = require('../lib/auth-rules');

const TOKEN = 'ctm-device-token-ac-s4b';
const CHECK_URL = 'http://127.0.0.1:3456/api/permissions/check';

/** A request exactly as packages/agent/tools/permission-checker.js now sends it: header, no query token. */
function bearerOnlyRequest(remoteAddress = '127.0.0.1') {
  return {
    method: 'POST',
    headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
    socket: { remoteAddress },
  };
}

test('getAuthToken reads the CTM token from the Authorization: Bearer header with no ?token=', () => {
  const url = new URL(CHECK_URL);
  assert.equal(getAuthToken(bearerOnlyRequest(), url), TOKEN);
  assert.equal(url.searchParams.get('token'), null, 'the caller URL carries no token query param');

  // The legacy query form still reads first (unchanged), and neither credential means no token.
  assert.equal(getAuthToken({ headers: {} }, new URL(`${CHECK_URL}?token=legacy`)), 'legacy');
  assert.equal(getAuthToken({ headers: {} }, url), null);

  // A malformed header never throws and never yields a broken token.
  assert.equal(getAuthToken({ headers: { authorization: 'bearer ' } }, url), null);
  assert.equal(getAuthToken({ headers: {} }, url), null);
});

test('the Bearer header is what resolves the caller identity (device-token store gets the header token)', async () => {
  const url = new URL(CHECK_URL);
  const req = bearerOnlyRequest('203.0.113.9'); // a NON-loopback caller: only a credential can identify it
  const presented = [];
  const auth = await resolveAuthContext(req, url, {
    config: { token: 'legacy-shared-token' },
    getAuthToken,
    isLocalhost: () => false,
    // The device-token store, as production wires it: it is handed whatever getAuthToken extracted.
    resolveDeviceToken: (token) => {
      presented.push(token);
      return {
        authenticated: true,
        deviceId: 'memda-device',
        scopes: new Set(['admin', 'read', 'respond']),
        stepUpFresh: true,
        source: 'device-token',
        tokenLabel: 'Memda',
      };
    },
  });

  assert.deepEqual(presented, [TOKEN], 'the store is handed exactly the token the HEADER carried');
  assert.equal(auth.authenticated, true);
  assert.equal(auth.source, 'device-token');
  assert.equal(auth.isLoopback, false);
});

test('a POST /api/permissions/check carrying only the Bearer header is authorized on the local transport', async () => {
  // The four permission-bridge endpoints are loopbackOnly rows (lib/auth-rules/init/02.js:110-113),
  // and memda runs beside CTM on the same box — so the caller that must be admitted is a LOOPBACK
  // one, and it is admitted with the header credential present (getAuthToken above proves the header
  // is read; this proves the composed rule admits the caller).
  const rule = getHttpAuthRule('POST', '/api/permissions/check');
  assert.ok(rule, 'POST /api/permissions/check must have an auth rule');
  assert.equal(rule.scope, 'admin');
  assert.equal(rule.mutation, true);
  assert.equal(rule.loopbackOnly, true, 'the permission bridge is a loopback-only surface');

  const url = new URL(CHECK_URL);
  const loopbackAuth = await resolveAuthContext(bearerOnlyRequest('127.0.0.1'), url, {
    config: { token: 'legacy-shared-token' },
    getAuthToken,
    isLocalhost: (r) => r.socket.remoteAddress === '127.0.0.1',
    resolveDeviceToken: () => { throw new Error('a loopback caller resolves before the device store is consulted'); },
  });
  assert.equal(loopbackAuth.authenticated, true);
  assert.equal(loopbackAuth.isLoopback, true);
  assert.equal(authorize(loopbackAuth, rule, { enforceStepUp: true }).ok, true);

  // And the surface is genuinely local-only: the same valid bearer from OFF the box is refused by
  // the rule itself (403 loopback_only), so the header form never widens who may call it.
  const remoteAuth = await resolveAuthContext(bearerOnlyRequest('203.0.113.9'), url, {
    config: { token: 'legacy-shared-token' },
    getAuthToken,
    isLocalhost: () => false,
    resolveDeviceToken: () => ({ authenticated: true, deviceId: 'memda-device', scopes: new Set(['admin']), stepUpFresh: true, source: 'device-token' }),
  });
  const remoteDecision = authorize(remoteAuth, rule, { enforceStepUp: true });
  assert.equal(remoteDecision.ok, false);
  assert.equal(remoteDecision.status, 403);
  assert.equal(remoteDecision.code, 'loopback_only');
});

test('the same route refuses a request with neither header nor query token', async () => {
  const url = new URL(CHECK_URL);
  const req = { method: 'POST', headers: { 'content-type': 'application/json' }, socket: { remoteAddress: '203.0.113.9' } };
  const auth = await resolveAuthContext(req, url, {
    config: { token: 'legacy-shared-token' },
    getAuthToken,
    isLocalhost: () => false,
    resolveDeviceToken: () => { throw new Error('the store must not be consulted without a token'); },
  });
  assert.equal(auth.authenticated, false);
  const decision = authorize(auth, getHttpAuthRule('POST', '/api/permissions/check'), { enforceStepUp: true });
  assert.equal(decision.ok, false);
  assert.equal(decision.status, 401);
  assert.equal(decision.code, 'unauthorized');
});

// ---------------------------------------------------------------------------
// Wiring guard:
// `lib/api/permissions.js` reads its collaborators off the module-private `_deps` object. The ONLY
// production `configure()` call is in `server/init/14.js`; every other caller is a test. A read with
// no matching key is therefore invisible to the unit tests (they configure the module themselves) and
// only surfaces on a real boot — exactly how `POST /api/permissions/decline` answered
// `{ok:false,error:'owner_asks_unavailable'}` because `_deps.permissionsService` was never wired.
// This guard reads both files as SOURCE (never a require) and compares the reads against the keys.
// ---------------------------------------------------------------------------

const CTM_ROOT = path.resolve(__dirname, '..');
const PERMISSIONS_API_FILE = path.join(CTM_ROOT, 'lib', 'api', 'permissions.js');
const PERMISSIONS_WIRING_FILE = path.join(CTM_ROOT, 'server', 'init', '14.js');

// A `_deps.<name>` read a handler guards for itself (e.g. `_deps && typeof _deps.x === 'function'`)
// degrades gracefully when the key is omitted, so it does not have to be wired. Every entry needs a
// one-line reason.
const OPTIONAL_DEPS = new Map([
  // (empty — every current read is a hard dependency the production server must pass)
]);

/** Depth-first walk over every AST node; `visit` is called once per node carrying a `type`. */
function walkAst(node, visit) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const child of node) walkAst(child, visit);
    return;
  }
  if (typeof node.type === 'string') visit(node);
  for (const key of Object.keys(node)) {
    if (key === 'type' || key === 'start' || key === 'end' || key === 'loc' || key === 'range') continue;
    walkAst(node[key], visit);
  }
}

function parseModuleSource(file) {
  return acorn.parse(fs.readFileSync(file, 'utf8'), {
    ecmaVersion: 'latest', sourceType: 'script', allowHashBang: true, locations: true,
  });
}

/** Every `_deps.<name>` / `_deps['<name>']` read in a module, as a sorted array of names. */
function collectDepsReads(ast) {
  const names = new Set();
  walkAst(ast, (node) => {
    if (node.type !== 'MemberExpression') return;
    if (node.object?.type !== 'Identifier' || node.object.name !== '_deps') return;
    if (!node.computed && node.property?.type === 'Identifier') names.add(node.property.name);
    else if (node.computed && node.property?.type === 'Literal') names.add(String(node.property.value));
  });
  return [...names].sort();
}

/** The `S.permissionsApi.configure({...})` object-literal node in the wiring file, or null. */
function findPermissionsApiConfigureObject(ast) {
  let found = null;
  walkAst(ast, (node) => {
    if (found || node.type !== 'CallExpression') return;
    const callee = node.callee;
    if (!callee || callee.type !== 'MemberExpression' || callee.computed) return;
    if (callee.property?.name !== 'configure') return;
    const target = callee.object;
    if (!target || target.type !== 'MemberExpression' || target.computed) return;
    if (target.property?.name !== 'permissionsApi') return;
    const arg = node.arguments[0];
    if (arg && arg.type === 'ObjectExpression') found = arg;
  });
  return found;
}

/** The value node of `name` in a configure object literal, or null (a spread carries no key). */
function configurePropertyValue(objectNode, name) {
  const property = (objectNode?.properties || []).find((p) => p.type === 'Property' && !p.computed
    && String(p.key?.name ?? p.key?.value) === name);
  return property ? property.value : null;
}

/** The top-level keys of a configure object literal (computed/spread members carry no static key). */
function configureKeys(objectNode) {
  return (objectNode?.properties || [])
    .filter((property) => property.type === 'Property' && !property.computed
      && (property.key.type === 'Identifier' || property.key.type === 'Literal'))
    .map((property) => String(property.key.name ?? property.key.value));
}

test('guard: every _deps read in lib/api/permissions.js is passed by server/init/14.js permissionsApi.configure({...})', () => {
  const reads = collectDepsReads(parseModuleSource(PERMISSIONS_API_FILE));
  const objectNode = findPermissionsApiConfigureObject(parseModuleSource(PERMISSIONS_WIRING_FILE));
  assert.ok(objectNode, 'server/init/14.js must call S.permissionsApi.configure({...}) with an object literal');
  const wiredSet = new Set(configureKeys(objectNode));
  const unhandled = reads.filter((name) => !wiredSet.has(name) && !OPTIONAL_DEPS.has(name));
  assert.deepEqual(
    unhandled,
    [],
    `_deps read(s) with no permissionsApi.configure key: ${unhandled.join(', ')} — the handler answers`
      + ' unavailable on a real server (see handleDecline owner_asks_unavailable) while the unit tests,'
      + ' which configure the module themselves, stay green.',
  );
});

test('guard: the decline door is wired to the live permissions service (lazy accessor)', () => {
  const objectNode = findPermissionsApiConfigureObject(parseModuleSource(PERMISSIONS_WIRING_FILE));
  assert.ok(objectNode, 'server/init/14.js must call S.permissionsApi.configure({...}) with an object literal');
  const value = configurePropertyValue(objectNode, 'permissionsService');
  assert.ok(value, 'permissionsService must be a configured key');
  // The value stays a function so the read happens at request time (the brief's "keep it lazy"):
  // handleDecline calls a function dep, and the service is published later in boot. An eager
  // `S.permissionsService` snapshot would pin `undefined` if the boot order ever changes.
  assert.equal(value.type, 'ArrowFunctionExpression', 'permissionsService must be a lazy accessor, not an eager snapshot');
});

