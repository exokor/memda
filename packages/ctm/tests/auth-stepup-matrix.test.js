'use strict';

// Step-up was removed. The first half of this file pins the ABSENCE across the whole rule surface — a
// non-loopback device token that holds the row's scope and has stepUpFresh:false must NEVER be
// answered `step_up_required` for any HTTP or WS rule, while a caller that does NOT hold the scope is
// still refused with `insufficient_scope`, proving the scope gate still bites. The ONE exemption is
// passkey ENROLMENT (sign-in setup, not an owner action) — see PASSPKEY_ENROLLMENT_ROUTE below.
//
// The second half is the authorization review that is NOT about the step-up ceremony and therefore
// still earns its place: the read-scope mutation review list, and the direct
// `owner-policy.authorizeOwner()` / `isVerifiedOwner()` pins (scope, loopback, internal-authority,
// relay and WebSocket policy). Every step-up-CEREMONY test the old file held (the
// REVIEWED_MUTATION_WITHOUT_STEPUP gate, the peer-control "no passkey step-up" gate, the Go-Live and
// WebSocket "skips step-up" gates, and the pending-grant read test) was removed with the
// ceremony it pinned — those gates only ever asserted "this mutation does NOT need a passkey", which
// nothing enforces any more.

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  authorize, getHttpAuthRule, getWsAuthRule, listHttpAuthRules, listWsAuthRules,
} = require('../lib/auth-rules');

// The Memda HTTP protocol root: a stable route prefix, not a repository path. Composed from here so
// no test literal spells it as a directory (the oss export re-spells this tree's layout). `..._RE` is
// the same root escaped the way this file's route regex sources spell it: ONE escaped slash per slash,
// the exact runtime form these keys are compared against — `rule.path.source` (`publicRule` in
// lib/auth-rules.js) as recorded in lint/route-golden.json — never two.
const MEMDA_API = '/api/memda';
const MEMDA_API_RE = MEMDA_API.replace(/\//g, '\\/');

/** A non-loopback device token holding exactly `scopes`, with no fresh step-up. */
function deviceAuth(scopes) {
  return {
    authenticated: true,
    isLoopback: false,
    source: 'device-token',
    deviceId: 'device-fixture',
    scopes: new Set(scopes),
    stepUpFresh: false,
  };
}

/** The live (un-public) rule for a public row, so authorize() sees the real object. */
function liveHttpRule(row) {
  return getHttpAuthRule(row.method, row.path) || row;
}

function ruleKey(rule) {
  return `${rule.method} ${rule.path}`;
}

// The ONE route whose HANDLER may still answer `step_up_required`: passkey ENROLMENT. The
// step-up was removed from OWNER ACTIONS (grants, approvals, owner asks, cards,
// admin actions); signing in and adding a passkey for this CTM URL were declared out of scope, so
// lib/mobile-auth-api.js `requirePasskeyEnrollmentAuth` still demands `auth.stepUpFresh` before
// registering a key (and maps a stale one to 403 `step_up_required`). It is exempt from the absence
// loop below precisely because it is sign-in setup, never an owner action — the assertion after the
// loop proves the exempt route resolves to no owner action at all.
const PASSPKEY_ENROLLMENT_ROUTE = 'POST /api/auth/register-passkey';

test('no HTTP rule returns step_up_required for a scoped device token with a stale step-up', () => {
  const rules = listHttpAuthRules();
  assert.ok(rules.length > 100, `expected a large rule table, got ${rules.length}`);
  for (const row of rules) {
    if (ruleKey(row) === PASSPKEY_ENROLLMENT_ROUTE) continue; // sign-in setup, not an owner action — see above
    const live = liveHttpRule(row);
    const auth = deviceAuth(live.scope ? [live.scope] : []);
    const decision = authorize(auth, live, { req: null });
    assert.notEqual(decision.code, 'step_up_required', `${row.method} ${row.path} must not demand a step-up`);
  }
});

test('no WS rule returns step_up_required for a scoped device token with a stale step-up', () => {
  const rows = listWsAuthRules();
  assert.ok(rows.length > 10, `expected a WS rule table, got ${rows.length}`);
  for (const row of rows) {
    const live = getWsAuthRule(row.type) || row;
    const auth = deviceAuth(live.scope ? [live.scope] : []);
    const decision = authorize(auth, live);
    assert.notEqual(decision.code, 'step_up_required', `${row.type} must not demand a step-up`);
  }
});

test('the one step-up exemption is passkey enrolment, and it is never an owner action', () => {
  const { getOwnerActionRule } = require('../lib/owner-action-manifest');
  const [method, ...rest] = PASSPKEY_ENROLLMENT_ROUTE.split(' ');
  const pathname = rest.join(' ');
  const rule = getHttpAuthRule(method, pathname);
  assert.ok(rule, 'passkey enrolment is a real rule row');
  assert.equal(rule.stepUp, 'remote', 'the row keeps its (now inert) stepUp flag positionally');
  assert.equal(getOwnerActionRule({ method, pathname }), null,
    'passkey enrolment is sign-in setup, never an owner action — that is the whole reason it is exempt');
});

test('a caller missing the row scope is still refused with insufficient_scope (scopes still bite)', () => {
  const rules = listHttpAuthRules();
  let checked = 0;
  for (const row of rules) {
    if (!row.scope) continue;
    if (row.loopbackOnly) continue; // refused `loopback_only` before the scope gate — still a refusal, never a pass
    const live = liveHttpRule(row);
    if (!live.scope) continue;
    const decision = authorize(deviceAuth([]), live, { req: null });
    assert.equal(decision.code, 'insufficient_scope',
      `${row.method} ${row.path} (scope ${live.scope}) must still require its scope`);
    assert.equal(decision.ok, false);
    checked += 1;
  }
  assert.ok(checked > 100, `expected many scope-gated rows, got ${checked}`);
});

test('a loopbackOnly row still refuses a non-loopback caller (loopback gate unchanged)', () => {
  const row = listHttpAuthRules().find((r) => r.loopbackOnly);
  assert.ok(row, 'expected at least one loopbackOnly rule');
  const live = liveHttpRule(row);
  const decision = authorize(deviceAuth([live.scope, 'admin']), live, { req: null });
  assert.equal(decision.code, 'loopback_only');
});

test('the retired stepUp options are ignored: enforceStepUp/ingressStepUp change nothing', () => {
  const row = listHttpAuthRules().find((r) => r.scope === 'admin' && !r.loopbackOnly && r.mutation);
  assert.ok(row, 'expected an admin mutation row');
  const live = liveHttpRule(row);
  const auth = deviceAuth(['admin']);
  assert.deepEqual(authorize(auth, live, { enforceStepUp: true, ingressStepUp: true }), { ok: true });
  assert.deepEqual(authorize(auth, live, { enforceStepUp: true, ingressStepUp: false }), { ok: true });
  assert.deepEqual(authorize(auth, live, {}), { ok: true });
});

test('a paired device token with stepUpFresh:false reaches an owner mutation row', () => {
  // The exact act the owner could not complete on the phone: approving a grant-style owner action
  // with a signed-in device token and no passkey ceremony.
  const row = listHttpAuthRules().find((r) => r.scope === 'admin' && r.mutation && !r.loopbackOnly && !r.bootstrapLocal);
  assert.ok(row, 'expected an admin mutation row');
  const live = liveHttpRule(row);
  const decision = authorize(deviceAuth(['admin']), live, { req: null });
  assert.equal(decision.ok, true);
});

// ---------------------------------------------------------------------------------------------
// Authorization review that is NOT about the step-up ceremony (restored from the pre-removal
// file: the rewrite to an absence test had dropped them). Adjustments from the step-up removal are
// noted inline where the expected answer changed.
// ---------------------------------------------------------------------------------------------

// Mutating remote routes that intentionally use the read scope. Each is either the step-up bootstrap
// itself or a self-service auth action a device must be able to perform with only its own token.
// No data/agent mutation may rely on read scope.
const REVIEWED_MUTATION_READ_SCOPE = new Set([
  'POST /api/auth/begin-step-up',
  'POST /api/auth/finish-step-up',
  'POST /api/auth/revoke-self',
  // Read-scope rows that change state, now mutation:true only for the browser-origin gate.
  'POST /api/auth/ws-ticket',
  'POST /api/population/interest',
  'POST /api/models/agent-versions/check',
  'POST /api/path-status',
  'POST /api/diagnostics/client-health',
  'POST /api/sessions/analyze',
  'POST ^\\/api\\/best-of\\/[^/]+\\/refresh$',
  'POST /api/ctm/conversation/changes/ack',
  // The phone's bounded
  // return receipt — self-service telemetry a paired device must post with only its own token
  // (lib/mobile-auth-store.js:174 gives a paired device the read+respond scopes). It keeps the
  // `read` scope of the phone-health read beside it and is mutation:true only for the browser-origin
  // gate; the handler (lib/api/access.js:211) bounds the body at 8 KiB and rebuilds every field
  // through the allow-list, so no session title, email or account name can ride along.
  'POST /api/phone/return-receipt',
  // The Dismiss on a sharp-rise / pre-cap traffic card. It keeps the `read`
  // scope of the connection-health read beside it and is mutation:true only for the browser-origin
  // gate; the handler (lib/api/relay-traffic-alert.js) bounds the body at 4 KiB and stores one
  // opaque fingerprint (<= 400 chars) — no traffic content, no session data.
  'POST /api/traffic/alert-dismiss',
]);

test('only reviewed self-service auth routes mutate with read scope', () => {
  const offenders = listHttpAuthRules()
    .filter((rule) => rule.mutation && !rule.loopbackOnly && rule.scope === 'read')
    .map(ruleKey)
    .filter((key) => !REVIEWED_MUTATION_READ_SCOPE.has(key));
  assert.deepEqual(offenders, []);
});

test('owner authentication requires the bound server-side Microsoft owner context', () => {
  const { isVerifiedOwner } = require('../lib/owner-policy');
  const valid = {
    authenticated: true,
    isLoopback: false,
    source: 'microsoft-owner-session',
    principal: { kind: 'owner' },
    ownerSessionId: 'owner-session-1',
    ownerGeneration: 0,
    scopes: new Set(['read', 'respond', 'create', 'admin']),
  };
  assert.equal(isVerifiedOwner(valid), true);
  for (const invalid of [
    { ...valid, authenticated: false },
    { ...valid, isLoopback: true },
    { ...valid, source: 'bearer-token' },
    { ...valid, principal: { kind: 'admin' } },
    { ...valid, ownerSessionId: '' },
    { ...valid, ownerSessionId: ' owner-session-1' },
    { ...valid, ownerSessionId: 'owner-session-1 ' },
    { ...valid, ownerGeneration: -1 },
    { ...valid, ownerGeneration: 1.5 },
    { ...valid, ownerGeneration: Number.MAX_SAFE_INTEGER + 1 },
    { ...valid, ownerGeneration: '0' },
  ]) {
    assert.equal(isVerifiedOwner(invalid), false);
  }
});

test('owner policy rejects unverified callers, missing rules, and mismatched actions', () => {
  const { authorizeOwner } = require('../lib/owner-policy');
  const { getOwnerActionRule } = require('../lib/owner-action-manifest');
  const action = { method: 'GET', pathname: '/api/services/status' };
  const rule = getOwnerActionRule(action);
  const verifiedOwner = {
    authenticated: true,
    isLoopback: false,
    source: 'microsoft-owner-session',
    principal: { kind: 'owner' },
    ownerSessionId: 'owner-session-1',
    ownerGeneration: 0,
    scopes: new Set(['read', 'respond', 'create', 'admin']),
    stepUpFresh: false,
  };

  assert.deepEqual(authorizeOwner({ ...verifiedOwner, source: 'client-payload' }, rule, action), {
    ok: false,
    status: 401,
    code: 'owner_auth_required',
  });
  assert.deepEqual(authorizeOwner(verifiedOwner, null, action), {
    ok: false,
    status: 403,
    code: 'owner_action_denied',
  });
  assert.deepEqual(authorizeOwner(verifiedOwner, rule, { method: 'POST', pathname: action.pathname }), {
    ok: false,
    status: 403,
    code: 'owner_action_denied',
  });
  assert.deepEqual(authorizeOwner(verifiedOwner, rule, { method: 'GET', pathname: '/api/services/status/extra' }), {
    ok: false,
    status: 403,
    code: 'owner_action_denied',
  });
  assert.deepEqual(authorizeOwner({ ...verifiedOwner, scopes: new Set(['admin']) }, rule, action), {
    ok: false,
    status: 403,
    code: 'owner_scope_required',
  });
});

test('owner policy admits the owner-asks decide row and refuses unruled paths, unproven callers, and scope-less sessions', () => {
  const { authorizeOwner } = require('../lib/owner-policy');
  const { getOwnerActionRule } = require('../lib/owner-action-manifest');
  const action = { method: 'POST', pathname: '/api/owner-asks/decide' };
  const rule = getOwnerActionRule(action);
  const verifiedOwner = {
    authenticated: true,
    isLoopback: false,
    source: 'microsoft-owner-session',
    principal: { kind: 'owner' },
    ownerSessionId: 'owner-session-1',
    ownerGeneration: 0,
    scopes: new Set(['read', 'respond', 'create', 'admin']),
    stepUpFresh: false,
  };

  // The owner-asks decision row (one row covers the decide/dismiss/select verbs).
  assert.ok(rule, 'POST /api/owner-asks/decide is an owner action');
  assert.equal(rule.kind, 'http');
  assert.equal(rule.method, 'POST');
  assert.equal(rule.path, '/api/owner-asks/decide');
  assert.equal(rule.scope, 'respond');
  assert.equal(rule.ownerAccess, 'human');
  assert.equal(rule.mutation, true);
  assert.equal(rule.stepUp, 'never');
  assert.equal(rule.loopbackOnly, false);
  assert.equal(rule.localHumanException, false);

  // A verified owner session passes the decision gate.
  assert.deepEqual(authorizeOwner(verifiedOwner, rule, action), { ok: true });

  // A caller with no owner proof is refused at this layer with the code the owner policy returns.
  assert.deepEqual(authorizeOwner({ ...verifiedOwner, source: 'client-payload' }, rule, action), {
    ok: false,
    status: 401,
    code: 'owner_auth_required',
  });

  // A path with no manifest row is refused outright.
  const extra = { method: 'POST', pathname: '/api/owner-asks/decide/extra' };
  assert.equal(getOwnerActionRule(extra), null);
  assert.deepEqual(authorizeOwner(verifiedOwner, getOwnerActionRule(extra), extra), {
    ok: false,
    status: 403,
    code: 'owner_action_denied',
  });

  // A session without the respond scope is refused even for the ruled decision path.
  assert.deepEqual(authorizeOwner({ ...verifiedOwner, scopes: new Set(['read', 'create', 'admin']) }, rule, action), {
    ok: false,
    status: 403,
    code: 'owner_scope_required',
  });
});

test('owner policy permits human exceptions without mutating loopback or step-up facts', () => {
  const { authorizeOwner } = require('../lib/owner-policy');
  const { getOwnerActionRule } = require('../lib/owner-action-manifest');
  const auth = Object.freeze({
    authenticated: true,
    isLoopback: false,
    source: 'microsoft-owner-session',
    principal: Object.freeze({ kind: 'owner' }),
    ownerSessionId: 'owner-session-1',
    ownerGeneration: 4,
    scopes: new Set(['read', 'respond', 'create', 'admin']),
    stepUpFresh: false,
  });
  const action = { method: 'GET', pathname: '/api/auth/devices' };
  const before = { ...auth, principal: { ...auth.principal } };
  const result = authorizeOwner(auth, getOwnerActionRule(action), action);
  assert.deepEqual(result, { ok: true });
  assert.deepEqual({ ...auth, principal: { ...auth.principal } }, before);
  assert.equal(auth.isLoopback, false);
  assert.equal(auth.stepUpFresh, false);
});

test('native child review admits a verified read-only owner without granting its write sibling', () => {
  const { authorizeOwner } = require('../lib/owner-policy');
  const { getOwnerActionRule } = require('../lib/owner-action-manifest');
  const auth = {
    authenticated: true, isLoopback: false, source: 'microsoft-owner-session',
    principal: { kind: 'owner' }, ownerSessionId: 'owner-review-session', ownerGeneration: 0,
    scopes: new Set(['read']), stepUpFresh: false,
  };
  const action = { method: 'GET', pathname: '/api/sessions/lead-1/native-subagents/claude%3Achild-1/messages' };
  const rule = getOwnerActionRule(action);
  assert.ok(rule, 'the selected child reader is an owner action');
  assert.equal(rule.scope, 'read');
  assert.equal(rule.mutation, false);
  assert.deepEqual(authorizeOwner(auth, rule, action), { ok: true });
  assert.equal(authorizeOwner({ ...auth, scopes: new Set() }, rule, action).code, 'owner_scope_required');
  assert.equal(authorizeOwner({ ...auth, source: 'client-payload' }, rule, action).code, 'owner_auth_required');
  const clear = { method: 'POST', pathname: '/api/sessions/lead-1/native-subagents/clear' };
  assert.equal(authorizeOwner(auth, getOwnerActionRule(clear), clear).code, 'owner_scope_required');
  const extra = { ...action, pathname: action.pathname + '/extra' };
  assert.equal(authorizeOwner(auth, getOwnerActionRule(extra), extra).code, 'owner_action_denied');
});

test('owner policy denies internal and sync authorities even for an admin-like owner', () => {
  const { authorizeOwner } = require('../lib/owner-policy');
  const { resolveOwnerAction, getOwnerActionRule } = require('../lib/owner-action-manifest');
  const auth = {
    authenticated: true,
    isLoopback: false,
    source: 'microsoft-owner-session',
    principal: { kind: 'owner', role: 'admin' },
    ownerSessionId: 'owner-session-1',
    ownerGeneration: 0,
    scopes: new Set(['admin', 'sync']),
  };
  for (const action of [
    { method: 'POST', pathname: '/api/permissions/memda-record' },
    { method: 'GET', pathname: '/api/sync/outbox' },
    // Multi-hub: the three machine-only multi-hub rows are `internal`, so an
    // admin-like owner — even one holding the `sync` scope — gets no rule and no owner authority,
    // and no human grant is inferred from a peer body or a loopback ingress. The hub-bridge demand
    // row is `admin`-scoped yet still not an owner action: its outer scope is not a human grant.
    { method: 'POST', pathname: '/api/population/history' },
    { method: 'POST', pathname: '/api/pool/directory/member' },
    { method: 'POST', pathname: '/api/hub-bridge/demand' },
    // The signed direct peer route is `internal` for
    // exactly the demand row's reason — its `admin` scope is reach, not a human owner grant.
    { method: 'POST', pathname: '/api/hub-bridge/peer' },
  ]) {
    assert.equal(resolveOwnerAction(action).ownerAccess, 'internal');
    assert.equal(getOwnerActionRule(action), null);
    assert.deepEqual(authorizeOwner(auth, getOwnerActionRule(action), action), {
      ok: false,
      status: 403,
      code: 'owner_action_denied',
    });
  }
});

test('owner policy enforces the explicit scope for respond, create, and admin actions', () => {
  const { authorizeOwner } = require('../lib/owner-policy');
  const { getOwnerActionRule } = require('../lib/owner-action-manifest');
  const base = {
    authenticated: true,
    isLoopback: false,
    source: 'microsoft-owner-session',
    principal: { kind: 'owner' },
    ownerSessionId: 'owner-session-1',
    ownerGeneration: 0,
  };
  const cases = [
    [{ method: 'POST', pathname: '/api/sessions/rename' }, 'respond'],
    [{ method: 'POST', pathname: '/api/sessions/resume' }, 'create'],
    [{ method: 'POST', pathname: '/api/instance/update/apply' }, 'admin'],
  ];
  for (const [action, scope] of cases) {
    assert.equal(authorizeOwner({ ...base, scopes: new Set([scope]) }, getOwnerActionRule(action), action).ok, true);
    assert.equal(authorizeOwner({ ...base, scopes: new Set(['read']) }, getOwnerActionRule(action), action).code, 'owner_scope_required');
  }
});

test('owner policy gates model, GWS, and usage desktop actions by their manifest scope', () => {
  const { authorizeOwner } = require('../lib/owner-policy');
  const { getOwnerActionRule } = require('../lib/owner-action-manifest');
  const base = {
    authenticated: true,
    isLoopback: false,
    source: 'microsoft-owner-session',
    principal: { kind: 'owner' },
    ownerSessionId: 'owner-session-1',
    ownerGeneration: 0,
  };
  const cases = [
    [{ method: 'GET', pathname: '/api/models/roles' }, 'read'],
    [{ method: 'GET', pathname: '/api/models/coding-catalog' }, 'read'],
    [{ method: 'PUT', pathname: '/api/models/defaults' }, 'admin'],
    [{ method: 'POST', pathname: '/api/models/registry' }, 'admin'],
    [{ method: 'GET', pathname: '/api/models/detect-keys' }, 'admin'],
    [{ method: 'POST', pathname: '/api/models/gateways/portkey/gateway-1/probe' }, 'admin'],
    [{ method: 'GET', pathname: '/api/models/workflows' }, 'read'],
    [{ method: 'GET', pathname: '/api/models/scorecard' }, 'read'],
    [{ method: 'PUT', pathname: '/api/models/shadow-config' }, 'admin'],
    [{ method: 'GET', pathname: '/api/models/delegate-prefs' }, 'read'],
    [{ method: 'DELETE', pathname: '/api/models/delegate-prefs/default%3Acodex' }, 'admin'],
    [{ method: 'GET', pathname: `${MEMDA_API}/gws/accounts` }, 'read'],
    [{ method: 'POST', pathname: `${MEMDA_API}/gws/accounts/reauth` }, 'admin'],
    [{ method: 'GET', pathname: '/api/usage/reporting' }, 'read'],
    [{ method: 'POST', pathname: '/api/usage/reporting' }, 'admin'],
    [{ method: 'POST', pathname: '/api/mobile/attachments/upload' }, 'respond'],
    [{ method: 'GET', pathname: `${MEMDA_API}/chat/history` }, 'read'],
    [{ method: 'GET', pathname: `${MEMDA_API}/chat/branches` }, 'read'],
    [{ method: 'POST', pathname: `${MEMDA_API}/chat/branch-state` }, 'respond'],
    [{ method: 'GET', pathname: `${MEMDA_API}/coding/commands` }, 'read'],
    [{ method: 'POST', pathname: `${MEMDA_API}/coding/steer` }, 'respond'],
    [{ method: 'POST', pathname: `${MEMDA_API}/slack/auth` }, 'admin'],
    [{ method: 'GET', pathname: '/api/remote/status' }, 'read'],
    [{ method: 'GET', pathname: `${MEMDA_API}/system` }, 'read'],
    [{ method: 'POST', pathname: `${MEMDA_API}/system/maintenance/rebuild-source-index` }, 'admin'],
    [{ method: 'GET', pathname: `${MEMDA_API}/mcp/usage` }, 'read'],
    [{ method: 'POST', pathname: `${MEMDA_API}/training/start` }, 'admin'],
    [{ method: 'POST', pathname: `${MEMDA_API}/slack/repair-owner` }, 'admin'],
    [{ method: 'GET', pathname: `${MEMDA_API}/export` }, 'read'],
    [{ method: 'GET', pathname: `${MEMDA_API}/shadow/stats` }, 'read'],
  ];

  for (const [action, scope] of cases) {
    const rule = getOwnerActionRule(action);
    assert.ok(rule, action.method + ' ' + action.pathname);
    assert.equal(rule.scope, scope, action.method + ' ' + action.pathname);
    assert.deepEqual(
      authorizeOwner({ ...base, scopes: new Set([scope]) }, rule, action),
      { ok: true },
      action.method + ' ' + action.pathname,
    );
    const otherScope = scope === 'read' ? 'admin' : 'read';
    assert.equal(
      authorizeOwner({ ...base, scopes: new Set([otherScope]) }, rule, action).code,
      'owner_scope_required',
      action.method + ' ' + action.pathname,
    );
  }
});

test('owner remote relay policy requires the exact finite scope (the phone step-up is retired)', () => {
  const { authorizeOwner } = require('../lib/owner-policy');
  const { getOwnerActionRule } = require('../lib/owner-action-manifest');
  const base = {
    authenticated: true,
    isLoopback: false,
    source: 'microsoft-owner-session',
    principal: { kind: 'owner' },
    ownerSessionId: 'owner-session-1',
    ownerGeneration: 0,
    stepUpFresh: false,
  };
  const cases = [
    ['instance.status', 'read'], ['sessions.list', 'read'], ['sessions.get', 'read'],
    ['memda.status', 'read'], ['session.send_message', 'respond'], ['session.activate', 'respond'],
    ['session.submit_input', 'respond'], ['session.cancel_stream', 'respond'],
    ['session.prompt_history', 'respond'], ['session.select_choice', 'respond'],
    ['memda.send_message', 'respond'], ['memda.set_model', 'respond'], ['approval.respond', 'respond'],
  ];
  for (const [remoteType, scope] of cases) {
    const input = { remoteType };
    const rule = getOwnerActionRule(input);
    assert.equal(rule.loopbackOnly, false, remoteType);
    assert.deepEqual(authorizeOwner({ ...base, scopes: new Set([scope]) }, rule, input), { ok: true }, remoteType);
    assert.equal(authorizeOwner({ ...base, scopes: new Set(['admin']) }, rule, input).code,
      'owner_scope_required', `${remoteType}: admin does not imply its explicit scope`);
  }
  const approval = { remoteType: 'approval.respond' };
  const approvalRule = getOwnerActionRule(approval);
  assert.equal(authorizeOwner({ ...base, scopes: new Set(['read']) }, approvalRule, approval).code,
    'owner_scope_required');
  assert.equal(authorizeOwner({ ...base, scopes: new Set(['respond']) }, approvalRule, approval).ok, true,
    'the phone needs no step-up to answer an approval');
});

test('owner WebSocket policy matches the static type and action rule ID', () => {
  const { authorizeOwner } = require('../lib/owner-policy');
  const { getOwnerActionRule } = require('../lib/owner-action-manifest');
  const owner = {
    authenticated: true,
    isLoopback: false,
    source: 'microsoft-owner-session',
    principal: { kind: 'owner' },
    ownerSessionId: 'owner-session-1',
    ownerGeneration: 0,
    scopes: new Set(['read', 'respond', 'create', 'admin']),
  };
  const action = { wsType: 'input' };
  const rule = getOwnerActionRule(action);
  assert.equal(rule.kind, 'ws');
  assert.equal(rule.type, 'input');
  assert.equal(rule.id, rule.actionId);
  assert.deepEqual(authorizeOwner(owner, rule, action), { ok: true });
  assert.deepEqual(authorizeOwner(owner, rule, { wsType: 'kill' }), {
    ok: false,
    status: 403,
    code: 'owner_action_denied',
  });
});

test('owner policy and manifest never infer authority from the legacy live rule table', () => {
  const { getHttpAuthRule } = require('../lib/auth-rules');
  const { resolveOwnerAction, getOwnerActionRule } = require('../lib/owner-action-manifest');
  const futureSetupMutation = { method: 'POST', pathname: '/api/setup/network/future-owner-operation' };
  assert.ok(getHttpAuthRule(futureSetupMutation.method, futureSetupMutation.pathname));
  assert.equal(resolveOwnerAction(futureSetupMutation), null);
  assert.equal(getOwnerActionRule(futureSetupMutation), null);
});

test('the routed worker transcript reader admits a verified read-only owner without granting any worker lifecycle route', () => {
  const { authorizeOwner } = require('../lib/owner-policy');
  const { getOwnerActionRule } = require('../lib/owner-action-manifest');
  const auth = {
    authenticated: true, isLoopback: false, source: 'microsoft-owner-session',
    principal: { kind: 'owner' }, ownerSessionId: 'owner-worker-review-session', ownerGeneration: 0,
    scopes: new Set(['read']), stepUpFresh: false,
  };
  const action = { method: 'GET', pathname: '/api/sessions/w-abc123/worker-transcript/messages' };
  const rule = getOwnerActionRule(action);
  assert.ok(rule, 'the worker transcript reader is an owner action');
  assert.equal(rule.scope, 'read');
  assert.equal(rule.mutation, false);
  assert.deepEqual(authorizeOwner(auth, rule, action), { ok: true });
  assert.equal(authorizeOwner({ ...auth, scopes: new Set() }, rule, action).code, 'owner_scope_required');
  assert.equal(authorizeOwner({ ...auth, source: 'client-payload' }, rule, action).code, 'owner_auth_required');
  // A read-only owner still cannot retire workers through the mutation route beside this read rule.
  const retire = { method: 'POST', pathname: '/api/sessions/workers/retire' };
  assert.ok(getOwnerActionRule(retire), 'the worker retire route is its own owner action');
  assert.equal(authorizeOwner(auth, getOwnerActionRule(retire), retire).code, 'owner_scope_required');
  const extra = { ...action, pathname: action.pathname + '/extra' };
  assert.equal(authorizeOwner(auth, getOwnerActionRule(extra), extra).code, 'owner_action_denied');
});
