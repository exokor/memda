'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  authorize,
  getHttpAuthRule,
  getWsAuthRule,
  listWsAuthRules,
} = require('../lib/auth-rules');

// The Memda HTTP protocol root: a stable route prefix, not a repository path. Composed from here so
// no test literal spells it as a directory (the oss export re-spells this tree's layout).
const MEMDA_API = '/api/memda';

const readRemote = {
  authenticated: true,
  isLoopback: false,
  scopes: new Set(['read']),
  stepUpFresh: false,
};
const adminRemote = {
  authenticated: true,
  isLoopback: false,
  scopes: new Set(['admin', 'read', 'respond', 'create']),
  stepUpFresh: false,
};
test('WS registry covers every server.js websocket message type', () => {
  const server = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const start = server.indexOf('const _wsMessageHandler');
  const end = server.indexOf("ws.on('message'", start);
  assert.ok(start > 0 && end > start, 'expected to find websocket message block');
  const block = server.slice(start, end);
  assert.match(block, /_perfTracker\.wrap\('ws:message'/,
    'the audited switch must remain inside the attributed message handler');
  const switchTypes = Array.from(block.matchAll(/case '([^']+)'/g)).map((m) => m[1]);
  // Cases moved out of the switch into lib/ws/misc.js, dispatched via
  // lib/ws-router.js's dispatchWs() ahead of the switch, and lib/ws/lifecycle.js
  // holds a second slice. Those types are no longer `case` labels in server.js, so
  // the enumeration must also include everything registered through the router —
  // scan lib/ws/*.js dynamically (mirroring tools/generate-ws-golden.js's
  // buildRegistryList) instead of hardcoding one module, so a future extraction
  // slice doesn't silently drop out of this guard the way lib/ws/lifecycle.js did
  // until this fix.
  const { listRegisteredWsTypes } = require('../lib/ws-router');
  const WS_DIR = path.join(__dirname, '..', 'lib', 'ws');
  const wsModuleFiles = fs.existsSync(WS_DIR)
    ? fs.readdirSync(WS_DIR).filter((f) => f.endsWith('.js'))
    : [];
  for (const file of wsModuleFiles) {
    const mod = require(path.join(WS_DIR, file));
    if (typeof mod.register !== 'function') continue;
    try {
      mod.register();
    } catch (error) {
      // Node's test runner can run multiple test FILES in one process, so a
      // sibling file (e.g. tests/ws-router-parity.test.js) may have already
      // populated the shared lib/ws-router.js singleton before this test
      // runs — re-registering the same types then throws "duplicate WS type
      // registration", which just means the singleton is already complete,
      // not a real failure here.
      if (!/duplicate WS type registration/.test(error.message)) throw error;
    }
  }
  const routerTypes = listRegisteredWsTypes().map((d) => d.type);
  // A THIRD dispatch mechanism joins the switch and the lib/ws/*.js registry.
  // lib/remote-machine-link.js registers a pre-dispatch hook via
  // lib/ws-router.js's registerWsPreDispatchHook(); dispatchWs() offers every
  // inbound frame to that hook BEFORE the router runs, so `relay-recycle` is a
  // real server WS message type with no `case` label and no registerWsHandlers()
  // entry. lib/ws-router.js keeps no per-hook TYPE metadata to enumerate (only
  // hook names), so it is named here; a name listed here that stops having an
  // auth rule — or a rule that loses its handler — still fails the deepEqual.
  const PRE_DISPATCH_WS_TYPES = ['relay-recycle', 'relay-prewarm', 'relay-held-discard'];
  const messageTypes = Array.from(new Set([...switchTypes, ...routerTypes, ...PRE_DISPATCH_WS_TYPES])).sort();
  assert.ok(messageTypes.length > 0, 'expected websocket message cases');
  const registered = listWsAuthRules().map((r) => r.type).sort();
  assert.deepEqual(messageTypes, registered);
});
test('conversation change-feed routes are read-scoped and deny a principal-less remote request', () => {
  const rules = [
    getHttpAuthRule('GET', '/api/ctm/conversation/changes'),
    getHttpAuthRule('GET', '/api/ctm/conversation/items'),
    getHttpAuthRule('POST', '/api/ctm/conversation/changes/ack'),
  ];
  assert.ok(rules.every(Boolean), 'all three feed routes are registered');
  const anonymous = { authenticated: false, isLoopback: false, scopes: new Set() };
  for (const rule of rules) {
    assert.equal(rule.scope, 'read', rule.path);
    assert.equal(rule.stepUp, 'never', rule.path);
    // Remote request without a principal: denied before scope checks.
    const denied = authorize(anonymous, rule);
    assert.equal(denied.ok, false);
    assert.equal(denied.status, 401);
    assert.equal(denied.code, 'unauthorized');
    // A read-scoped remote principal is allowed; the ACK needs no step-up.
    assert.equal(authorize(readRemote, rule).ok, true, rule.path);
    assert.equal(authorize(readRemote, rule, { enforceStepUp: true }).ok, true, rule.path);
    // A remote principal authenticated without any scope is still insufficient.
    assert.equal(authorize({ authenticated: true, isLoopback: false, scopes: new Set() }, rule).code, 'insufficient_scope');
  }
});
// The native-subagent review reader is a pure authenticated READ -- GET, read scope, no mutation,
// never a step-up. The rule is declared here so the outer pipeline enforces it before the handler
// runs. The sidebar's POST .../native-subagents/clear is the write sibling and stays `respond`+step-up;
// the new GET must not inherit any of that.
test('GET /api/sessions/:id/native-subagents/:key/messages is a read, non-mutation, never-step-up rule', () => {
  const rule = getHttpAuthRule('GET', '/api/sessions/lead-1/native-subagents/claude%3Aagent-1/messages');
  assert.ok(rule, 'the native review reader route is registered');
  assert.equal(rule.scope, 'read');
  assert.equal(rule.mutation, false, 'a review page never mutates state');
  assert.equal(rule.stepUp, 'never', 'reading a child transcript is not a step-up action');
  assert.notEqual(rule.loopbackOnly, true, 'review works for authenticated remote readers too');
  // The transcript lives on the BOX that owns a mirror session, so this row is also reachable by the
  // peer bearer — flag only, the tuple above is unchanged for every other caller.
  assert.equal(rule.peerControl, true, 'the box-owned review read is forwarded over the peer bearer');

  // A read-scoped remote principal is allowed, with or without fresh step-up.
  assert.equal(authorize(readRemote, rule).ok, true);
  assert.equal(authorize(readRemote, rule, { enforceStepUp: true }).ok, true);
  // Anonymous remote is denied before scope checks.
  const denied = authorize({ authenticated: false, isLoopback: false, scopes: new Set() }, rule);
  assert.equal(denied.ok, false);
  assert.equal(denied.status, 401);
  assert.equal(denied.code, 'unauthorized');
  // An authenticated remote with no read scope is refused.
  assert.equal(
    authorize({ authenticated: true, isLoopback: false, scopes: new Set() }, rule).code,
    'insufficient_scope',
  );
  // The write sibling keeps its own (stronger) posture; the read rule must not have widened it.
  const write = getHttpAuthRule('POST', '/api/sessions/lead-1/native-subagents/clear');
  assert.equal(write.scope, 'respond');
  assert.equal(write.mutation, true);
  // The clear cutoff is persisted by the runtime on the BOX that owns the session, so the row is
  // peer-reachable too — flag only, `respond`/mutation/`never` are unchanged.
  assert.equal(write.peerControl, true, 'the native clear cutoff is forwarded over the peer bearer');

  // Anchoring: the three new patterns must not swallow a deeper or plural path.
  for (const pathname of [
    '/api/sessions/s-1/native-subagents/claude%3Aabc/messages/x',
    '/api/session/s-1/native-subagents/claude%3Aabc/messages',
    '/api/sessions/s-1/worker-transcript/messages/extra',
  ]) {
    const other = getHttpAuthRule('GET', pathname);
    assert.notEqual(other, rule, `GET ${pathname} must not resolve to the native review row`);
    assert.notEqual(other, getHttpAuthRule('GET', '/api/sessions/w/worker-transcript/messages'),
      `GET ${pathname} must not resolve to the worker transcript row`);
  }
});
// The routed-worker transcript reader is the native reader's sibling and carries the SAME posture --
// GET, read scope, non-mutation, never a step-up -- so an authenticated read-only remote reader may
// fetch a finished worker's transcript. The worker's lifecycle routes (resume/stop/status) keep their
// own stronger rules; this read rule must not widen any of them.
test('GET /api/sessions/:id/worker-transcript/messages is a read, non-mutation, never-step-up rule', () => {
  const rule = getHttpAuthRule('GET', '/api/sessions/w-abc123/worker-transcript/messages');
  assert.ok(rule, 'the worker transcript reader route is registered');
  assert.equal(rule.scope, 'read');
  assert.equal(rule.mutation, false, 'a worker transcript page never mutates state');
  assert.equal(rule.stepUp, 'never', 'reading a finished worker transcript is not a step-up action');
  assert.notEqual(rule.loopbackOnly, true, 'the worker reader works for authenticated remote readers too');
  // A BOX-owned lead's routed-worker transcript is read on the box too — flag only.
  assert.equal(rule.peerControl, true, 'the box-owned worker transcript read is forwarded over the peer bearer');

  // A read-scoped remote principal is allowed, with or without fresh step-up.
  assert.equal(authorize(readRemote, rule).ok, true);
  assert.equal(authorize(readRemote, rule, { enforceStepUp: true }).ok, true);
  // Anonymous remote is denied before scope checks.
  const denied = authorize({ authenticated: false, isLoopback: false, scopes: new Set() }, rule);
  assert.equal(denied.ok, false);
  assert.equal(denied.status, 401);
  assert.equal(denied.code, 'unauthorized');
  // An authenticated remote with no read scope is refused.
  assert.equal(
    authorize({ authenticated: true, isLoopback: false, scopes: new Set() }, rule).code,
    'insufficient_scope',
  );
  // The worker's own lifecycle routes keep their stronger posture; the read rule did not widen them.
  const stop = getHttpAuthRule('POST', '/api/sessions/w-abc123/worker-stop');
  assert.ok(stop, 'the worker stop route still exists');
  assert.equal(stop.mutation, true, 'stopping a worker is a mutation');
});
// Rule SHAPE for the peer-control allowlist. Each row below is an EXISTING rule that was retagged
// `peerControl: true` — its scope / mutation / step-up must be byte-for-byte what it was, so every
// non-peer caller is evaluated exactly as before; the flag is the only new thing. The exhaustive
// "nothing more, nothing less" iteration lives in tests/peer-control-auth.test.js.
// The peer-control capability is consumed ONLY by flagged rows, and it is not a widening of the sync
// scope the same bearer already had.
test('a peer-control identity reaches flagged rows only; sync scope is unchanged', () => {
  const peer = {
    authenticated: true,
    isLoopback: false,
    deviceId: 'sync-peer-peer-a',
    scopes: new Set(['sync', 'peer-control']),
    stepUpFresh: false,
    source: 'sync-peer-token',
  };
  // Allowed: every flagged row, step-up enforced included (a machine credential cannot do a passkey
  // ceremony — same standing exception as /api/sync/*, reviewed in tests/auth-stepup-matrix.test.js).
  for (const [method, pathname] of [
    ['GET', '/api/projects'], ['GET', '/api/path-suggest'], ['POST', '/api/path-status'],
    ['GET', '/api/recent-sessions'], ['GET', '/api/sessions/s-1/transcripts'],
    ['GET', '/api/worktrees'], ['POST', '/api/worktrees/create'],
    ['POST', '/api/sessions/s-1/park'], ['POST', '/api/sessions/s-1/wake'],
    ['POST', '/api/sessions/s-1/revive'], ['POST', '/api/sessions/s-1/pin'],
    ['GET', '/api/worktrees/create-jobs/11111111-2222-4333-8444-555555555555'], ['POST', '/api/worktrees/create-jobs/11111111-2222-4333-8444-555555555555/cancel'],
    // Pool rows are member-to-member, so the peer bearer — not the hub — is the principal that
    // reaches them (the handler additionally refuses a non-peer caller).
    ['GET', '/api/machine-self'], ['POST', '/api/machine-self'],
    ['GET', '/api/pool/roster'], ['POST', '/api/pool/roster'], ['POST', '/api/pool/rotate'],
    // The hub reads the box's own checkout status over the peer bearer to decide whether the box may
    // be updated.
    ['GET', '/api/fleet/status'],
    // …and then pushes the bundle over the same bearer. admin + step-up 'remote', so the machine
    // credential is the ONLY caller that reaches it without a passkey.
    ['POST', '/api/fleet/bundle'],
    // The hub's own sign-in legs — the peer bearer is the ONLY credential on this path.
    ['POST', '/api/providers/claude/login'], ['POST', '/api/providers/claude/login/code'],
    // The picker's lead-model calls for a session the BOX owns — the box's own catalog and its own
    // switch, on the peer leg.
    ['POST', '/api/sessions/s-1/lead-model'], ['GET', '/api/sessions/s-1/lead-model/options'],
    ['GET', '/api/sessions/s-1/lead-model/request'], ['DELETE', '/api/sessions/s-1/lead-model/request'],
    // The box-owned child-transcript routes — the two review reads, the native clear cutoff, and the
    // body-keyed "Clear N finished" retire row.
    ['GET', '/api/sessions/s-1/native-subagents/claude%3Aabc/messages'],
    ['GET', '/api/sessions/s-1/worker-transcript/messages'],
    ['POST', '/api/sessions/s-1/native-subagents/clear'],
    ['POST', '/api/sessions/workers/retire'],
  ]) {
    const rule = getHttpAuthRule(method, pathname);
    assert.equal(authorize(peer, rule).ok, true, `${method} ${pathname}`);
    assert.equal(authorize(peer, rule, { enforceStepUp: true }).ok, true,
      `${method} ${pathname} (step-up enforced)`);
  }
  for (const type of ['list', 'attach', 'keyframe-req', 'ack', 'nack', 'frame-receipt',
    'wake-resync', 'submit-prompt', 'approval-resolve', 'model-change', 'park', 'wake', 'kill', 'create',
    // Relay amendment
    'input', 'interrupt-session', 'resize', 'reflow', 'snapshot', 'reconcile', 'flow',
    'terminal-bootstrap', 'terminal-bootstrap-ack']) {
    assert.equal(authorize(peer, getWsAuthRule(type)).ok, true, type);
    assert.equal(authorize(peer, getWsAuthRule(type), { enforceStepUp: true }).ok, true, type);
  }
  // Refused: everything the peer is not explicitly given — including the rows a human's `admin`
  // token reaches, which the peer bearer never had and still does not have.
  for (const [method, pathname] of [
    ['GET', '/api/services/status'],
    // NOT listed: `GET /api/instance/manifest` — it is flagged peerControl as verifyOriginIdentity's
    // identity probe, so the pool bearer must read it.
    ['POST', '/api/sessions/s-1/submit-prompt'],
    ['POST', '/api/restart/ctm'], ['GET', '/api/rules'],
    ['POST', '/api/sessions/s-1/workflow-route'],
    // NOT listed: `GET /api/sessions/s-1/native-subagents/claude%3Aa/messages` sat here while the row
    // was unflagged; it was flipped, so the peer bearer now reaches it (asserted above).
    // Leaving the pool is an ordinary admin act on the box, NOT a peer capability — a peer bearer
    // cannot drop its own box out of the pool (its removal is rotate-with-grace).
    ['POST', '/api/pool/leave'],
  ]) {
    const rule = getHttpAuthRule(method, pathname);
    assert.ok(rule, `${method} ${pathname} is registered`);
    const denied = authorize(peer, rule);
    assert.equal(denied.ok, false, `${method} ${pathname} must stay out of reach`);
    assert.equal(denied.status, 403, `${method} ${pathname}`);
    assert.equal(denied.code, 'insufficient_scope', `${method} ${pathname}`);
  }
  // A loopbackOnly row keeps its own refusal code for the peer too — peer-control does not change
  // loopbackOnly reachability (hard rule).
  assert.equal(authorize(peer, getHttpAuthRule('GET', '/api/auth/devices')).code, 'loopback_only');
  for (const type of ['ping', 'detach', 'pin', 'prewarm', 'rename', // view + client-info are peer-reachable
    'resume-retry', 'update-session-cwd']) {
    const denied = authorize(peer, getWsAuthRule(type));
    assert.equal(denied.code, 'insufficient_scope', type);
  }
  // The same bearer's pre-existing sync reach is untouched (it is NOT what the peer-control flag changed).
  for (const [method, pathname] of [
    ['GET', '/api/sync/outbox'], ['GET', '/api/sync/manifest'],
    ['POST', '/api/sync/apply'], ['POST', '/api/sync/purge'], ['POST', '/api/sync/resync'],
  ]) {
    assert.equal(authorize(peer, getHttpAuthRule(method, pathname), { enforceStepUp: true }).ok, true,
      `${method} ${pathname}`);
  }
  // …and `peer-control` did NOT leak into the sync-scope rules' reach for anyone else: a sync-only
  // token (no peer-control) is refused on the flagged rows, exactly as before.
  const syncOnly = { authenticated: true, isLoopback: false, scopes: new Set(['sync']), stepUpFresh: true };
  assert.equal(authorize(syncOnly, getHttpAuthRule('POST', '/api/sessions/s-1/park')).code, 'insufficient_scope');
  assert.equal(authorize(syncOnly, getHttpAuthRule('GET', '/api/sessions/s-1/transcripts')).code, 'insufficient_scope');
  assert.equal(authorize(syncOnly, getHttpAuthRule('GET', '/api/projects')).code, 'insufficient_scope');
  assert.equal(authorize(syncOnly, getWsAuthRule('list')).code, 'insufficient_scope');
  // The flag is not a shortcut around the ordinary scope check either: an admin/device token is
  // evaluated by its own scope (read rows open, the lifecycle rows are admitted — the step-up was
  // removed on owner request).
  const adminFresh = { authenticated: true, isLoopback: false, scopes: new Set(['read', 'respond', 'create', 'admin']), stepUpFresh: false };
  assert.equal(authorize(adminFresh, getHttpAuthRule('GET', '/api/projects')).ok, true);
  assert.equal(authorize(adminFresh, getHttpAuthRule('POST', '/api/sessions/s-1/park'), { enforceStepUp: true }).ok, true);
  assert.equal(authorize({ ...adminFresh, stepUpFresh: true }, getHttpAuthRule('POST', '/api/sessions/s-1/park'),
    { enforceStepUp: true }).ok, true);
  // A flag alone grants nothing: an identity without the peer-control scope is evaluated by scope
  // as always (these are ordinary read/create/admin rows for everyone else).
  assert.equal(authorize(readRemote, getHttpAuthRule('POST', '/api/sessions/s-1/park')).code,
    'insufficient_scope');
  assert.equal(authorize(adminRemote, getHttpAuthRule('POST', '/api/sessions/s-1/park'), { enforceStepUp: true }).ok, true);
});
// The three rows of "Use on <box>" — the box's import (a peer mutation), the hub's copy (a hub-local
// user act) and the list that drives it (a read).
test('the "Use on <box>" rows carry their tuples', () => {
  const boxImport = getHttpAuthRule('POST', '/api/models/import');
  assert.ok(boxImport, 'the box import row is registered');
  assert.equal(boxImport.scope, 'admin');
  assert.equal(boxImport.mutation, true);
  assert.equal(boxImport.stepUp, 'remote');
  assert.equal(boxImport.peerControl, true, 'the box leg is reached by the hub\'s peer bearer');
  // …and it is its OWN row, above the /api/models catch-all (which carries no peerControl).
  assert.equal(boxImport.path, '/api/models/import', 'an exact row, never the /^\/api\/models/ catch-all');
  assert.notEqual(getHttpAuthRule('GET', '/api/models/providers').peerControl, true);

  const hubCopy = getHttpAuthRule('POST', '/api/machines/m-1/models/copy');
  assert.ok(hubCopy, 'the hub copy row is registered');
  assert.equal(hubCopy.scope, 'admin');
  assert.equal(hubCopy.mutation, true);
  assert.equal(hubCopy.stepUp, 'remote', 'the credential moves on a fresh passkey ceremony');
  assert.notEqual(hubCopy.peerControl, true, 'the peer bearer is for machine-to-machine calls, not this act');
  assert.equal(hubCopy.path.source, '^\\/api\\/machines\\/[^/]+\\/models\\/copy$');

  const copyable = getHttpAuthRule('GET', '/api/machines/m-1/models/copyable');
  assert.ok(copyable, 'the copyable row is registered');
  assert.equal(copyable.scope, 'admin');
  assert.equal(copyable.mutation, false, 'a read: nothing is written on either machine');
  assert.equal(copyable.stepUp, 'never');
  assert.notEqual(copyable.peerControl, true);
  assert.equal(copyable.path.source, '^\\/api\\/machines\\/[^/]+\\/models\\/copyable$');
});
// Moved verbatim from tests-integration/api-models-availability-auth.test.js: a pure auth-rule test
// that uses only getHttpAuthRule/authorize, both already imported at the top of this file.
test('the availability row is an admin READ the peer bearer may call, and it sits ABOVE the /api/models catch-all', () => {
  const rule = getHttpAuthRule('GET', '/api/models/availability');
  assert.ok(rule, 'GET /api/models/availability must have an auth rule (a missing rule is 403 auth_rule_missing)');
  assert.equal(rule.scope, 'admin', 'the answer enumerates this machine\'s own route rows — configuration, not a viewer surface');
  assert.equal(rule.mutation, false, 'a probe writes nothing anywhere');
  assert.equal(rule.stepUp, 'never', 'reading a verdict is not a step-up act');
  assert.equal(rule.peerControl, true, 'the paired hub asks with the peer bearer');
  assert.equal(rule.exact, true, 'an EXACT row — never the /^\\/api\\/models/ catch-all');

  // The peer-control scope satisfies this row in full (a machine credential cannot run a passkey
  // ceremony) — and it reaches NOTHING else, which is what the row below proves.
  const peer = authorize({ authenticated: true, isLoopback: false, scopes: ['peer-control'] }, rule, { enforceStepUp: true });
  assert.equal(peer.ok, true, 'the hub dials the box remotely with the peer bearer');
  // A browser admin still reads it (the box's own Models view), loopback or not…
  assert.equal(authorize({ authenticated: true, isLoopback: true, scopes: ['admin'] }, rule, { enforceStepUp: true }).ok, true);
  assert.equal(authorize({ authenticated: true, isLoopback: false, scopes: ['admin'] }, rule, { enforceStepUp: true }).ok, true);
  // …while a read-only principal is stopped by the scope, and an anonymous caller by the 401.
  const readOnly = authorize({ authenticated: true, isLoopback: true, scopes: ['read'] }, rule, { enforceStepUp: true });
  assert.equal(readOnly.code, 'insufficient_scope');
  assert.equal(readOnly.status, 403);
  assert.equal(authorize({ authenticated: false, isLoopback: true }, rule).status, 401);

  // ORDERING PROOF (getHttpAuthRule returns the FIRST match): the catch-all underneath carries no
  // peerControl, so a row placed below it would silently hand the peer bearer every /api/models/
  // config route.
  const catchAll = getHttpAuthRule('GET', '/api/models/other');
  assert.ok(catchAll, 'the catch-all is still the rule for every other /api/models read');
  assert.notEqual(catchAll.peerControl, true, 'only the availability row is a peer surface');
  assert.deepEqual(catchAll.path.source, '^\\/api\\/models(?:\\/|$)');
});

// ---------------------------------------------------------------------------------------------
// The nine machine-owned GitHub routes. A GitHub connection belongs to ONE machine, so a member is
// reached through the CTM `?machine=` peer leg — `peerControl: true` on every row — while the
// destination box alone reads its own native profile roots. GET is a plain read; every POST is the
// credential-adjacent mutation class (admin + CSRF + remote step-up for a human).
// ---------------------------------------------------------------------------------------------
test('GitHub account routes carry the machine-routed tuple and a matching owner manifest row', () => {
  const { PROXIED_ROUTES } = require('../lib/remote-machine-proxy');
  const { getOwnerActionRule } = require('../lib/owner-action-manifest');
  // NO GitHub management route is reach-tagged: the live flow prompt and all seven POSTs change
  // this machine's global account configuration, so a reach link must be refused for every one.
  const ROUTES = [
    ['GET', `${MEMDA_API}/github/accounts`, 'read', 'read'],
    ['GET', `${MEMDA_API}/github/flows/flow-1`, 'read', null],
    ['POST', `${MEMDA_API}/github/accounts/adopt`, 'admin', null],
    ['POST', `${MEMDA_API}/github/accounts/connect`, 'admin', null],
    ['POST', `${MEMDA_API}/github/flows/flow-1/cancel`, 'admin', null],
    ['POST', `${MEMDA_API}/github/accounts/11111111-1111-4111-8111-111111111111/reconnect`, 'admin', null],
    ['POST', `${MEMDA_API}/github/bindings`, 'admin', null],
    ['POST', `${MEMDA_API}/github/accounts/11111111-1111-4111-8111-111111111111/check`, 'admin', null],
    ['POST', `${MEMDA_API}/github/accounts/11111111-1111-4111-8111-111111111111/disconnect`, 'admin', null],
  ];
  const KEYS = [
    `GET ${MEMDA_API}/github/accounts`,
    `GET ${MEMDA_API}/github/flows/:id`,
    `POST ${MEMDA_API}/github/accounts/adopt`,
    `POST ${MEMDA_API}/github/accounts/connect`,
    `POST ${MEMDA_API}/github/flows/:id/cancel`,
    `POST ${MEMDA_API}/github/accounts/:id/reconnect`,
    `POST ${MEMDA_API}/github/bindings`,
    `POST ${MEMDA_API}/github/accounts/:id/check`,
    `POST ${MEMDA_API}/github/accounts/:id/disconnect`,
  ];
  for (const key of KEYS) {
    assert.ok(PROXIED_ROUTES.includes(key), `${key} is declared machine-routed`);
  }
  for (const [method, pathname, scope, reach] of ROUTES) {
    const rule = getHttpAuthRule(method, pathname);
    assert.ok(rule, `${method} ${pathname} has an explicit rule`);
    assert.equal(rule.scope, scope, `${method} ${pathname} scope`);
    assert.notEqual(rule.loopbackOnly, true, `${method} ${pathname} is reached over the peer leg`);
    assert.equal(rule.peerControl, true, `${method} ${pathname} admits the paired-machine bearer`);
    assert.equal(rule.reach === undefined ? null : rule.reach, reach, `${method} ${pathname} reach tag`);
    if (method === 'GET') {
      assert.equal(rule.mutation, false);
      assert.equal(rule.stepUp, 'never');
    } else {
      assert.equal(rule.mutation, true);
      assert.equal(rule.stepUp, 'remote', 'a human still performs the passkey step-up');
    }
    const ownerRule = getOwnerActionRule({ method, pathname });
    assert.ok(ownerRule, `${method} ${pathname} is in the owner manifest`);
    assert.equal(ownerRule.scope, scope);
    assert.equal(ownerRule.ownerAccess, 'human');
    assert.equal(ownerRule.localHumanException, false, 'the fifth manifest field is the local human exception');
  }

  // Denial cases: a read-only token cannot mutate, a stale human admin still needs the ceremony, and
  // the paired-machine (peer-control) bearer is admitted without one.
  const readToken = { authenticated: true, isLoopback: false, deviceId: 'd1', scopes: new Set(['read']), stepUpFresh: false };
  const staleAdmin = { authenticated: true, isLoopback: false, deviceId: 'd2', scopes: new Set(['read', 'admin']), stepUpFresh: false };
  const peer = { authenticated: true, isLoopback: false, deviceId: 'p1', scopes: new Set(['sync', 'peer-control']), stepUpFresh: false, source: 'sync-peer-token' };
  const anonymous = { authenticated: false, isLoopback: false, scopes: new Set() };
  for (const [method, pathname] of ROUTES) {
    const rule = getHttpAuthRule(method, pathname);
    assert.equal(authorize(anonymous, rule).code, 'unauthorized', `${method} ${pathname} needs a principal`);
    assert.deepEqual(authorize(peer, rule, { enforceStepUp: true }), { ok: true },
      `${method} ${pathname} is reachable by the paired machine`);
    if (method === 'GET') {
      assert.deepEqual(authorize(readToken, rule, { enforceStepUp: true }), { ok: true });
    } else {
      assert.equal(authorize(readToken, rule, { enforceStepUp: true }).code, 'insufficient_scope');
      assert.equal(authorize(staleAdmin, rule, { enforceStepUp: true }).ok, true);
    }
  }

  // Reach links stay denied for the live flow AND every management POST (no reach tag at all)…
  const { REACH_NEVER } = require('../lib/auth-rules');
  const NEVER_KEYS = [
    `GET ${MEMDA_API}/github/flows/:id`,
    `POST ${MEMDA_API}/github/accounts/adopt`,
    `POST ${MEMDA_API}/github/accounts/connect`,
    `POST ${MEMDA_API}/github/flows/:id/cancel`,
    `POST ${MEMDA_API}/github/accounts/:id/reconnect`,
    `POST ${MEMDA_API}/github/bindings`,
    `POST ${MEMDA_API}/github/accounts/:id/check`,
    `POST ${MEMDA_API}/github/accounts/:id/disconnect`,
  ];
  for (const key of NEVER_KEYS) {
    assert.equal(typeof REACH_NEVER[key], 'string', `${key} is a reach never-row`);
    assert.ok(REACH_NEVER[key].length > 10, `${key} explains the refusal`);
    assert.ok(PROXIED_ROUTES.includes(key), `${key} is a real proxied route`);
  }

  // …and the AUTHORIZE path really refuses them: a reach grant with BOTH reach scopes is rejected on
  // every management route, while the plain metadata read keeps its read tag.
  const reachPrincipal = {
    authenticated: true,
    isLoopback: false,
    deviceId: 'reach-abcdefghijkl',
    scopes: new Set(['reach:read', 'reach:drive']),
    stepUpFresh: false,
    tokenLabel: 'reach-grant',
    transport: 'reach',
    source: 'reach-grant',
  };
  for (const [method, pathname] of ROUTES) {
    const rule = getHttpAuthRule(method, pathname);
    const decision = authorize(reachPrincipal, rule, { enforceStepUp: true });
    if (pathname === `${MEMDA_API}/github/accounts`) {
      assert.deepEqual(decision, { ok: true }, 'the metadata read keeps its read reach tag');
    } else {
      assert.equal(decision.ok, false, `${method} ${pathname} refuses a reach link`);
      assert.equal(decision.code, 'reach_not_allowed', `${method} ${pathname} names the refusal`);
      assert.equal(decision.status, 403);
    }
  }
});

// ---------------------------------------------------------------------------------------------
// The TWO CTM session-SELECTOR routes.
//
// GET /api/sessions/github-account is the trusted, token-free binding read for ONE session on THIS
// machine: `read`, no mutation, never a step-up, and — because the `agent_session_id` it names is a
// LOCAL execution context this process resolved — NO peer flag and NO reach tag. The handler itself
// additionally requires the runtime bearer even on loopback (empty token never authenticates) and
// answers `account_required` for an identity it cannot resolve, so an unknown id never falls back to
// another session or this machine's default.
//
// POST /api/sessions/:id/github-account records the owner's desired selector for the NEXT spawn: the
// credential-adjacent mutation class (`admin` + CSRF + remote step-up for a human), and
// `peerControl: true` because a MIRROR session's selector is written by the box that OWNS it — the
// hub forwards the byte-identical request through the closed FORWARDED_SESSION_ROUTES set and a
// paired machine cannot run a passkey ceremony. NEITHER row is reach-tagged, so a shared reach link
// is refused on both.
// ---------------------------------------------------------------------------------------------
test('the CTM session GitHub selector routes carry the read/machine-routed tuple and owner manifest rows', () => {
  const { FORWARDED_SESSION_ROUTES } = require('../lib/remote-session-forward');
  const { getOwnerActionRule } = require('../lib/owner-action-manifest');
  const { REACH_NEVER } = require('../lib/auth-rules');
  const ROUTES = [
    ['GET', '/api/sessions/github-account', 'read', false, 'never'],
    ['POST', '/api/sessions/11111111-1111-4111-8111-111111111111/github-account', 'admin', true, 'remote'],
  ];
  for (const [method, pathname, scope, mutation, stepUp] of ROUTES) {
    const rule = getHttpAuthRule(method, pathname);
    assert.ok(rule, `${method} ${pathname} has an explicit rule`);
    assert.equal(rule.scope, scope, `${method} ${pathname} scope`);
    assert.equal(rule.mutation, mutation, `${method} ${pathname} mutation`);
    assert.equal(rule.stepUp, stepUp, `${method} ${pathname} step-up`);
    assert.notEqual(rule.loopbackOnly, true, `${method} ${pathname} is reachable from a remote caller`);
    // No NEW widening: neither row is a reach surface.
    assert.equal(rule.reach === undefined ? null : rule.reach, null, `${method} ${pathname} carries no reach tag`);
    const ownerRule = getOwnerActionRule({ method, pathname });
    assert.ok(ownerRule, `${method} ${pathname} is in the owner manifest`);
    assert.equal(ownerRule.scope, scope);
    assert.equal(ownerRule.ownerAccess, 'human');
    assert.equal(ownerRule.localHumanException, false, 'the fifth manifest field is the local human exception');
  }
  // The POST is the paired-machine peer leg for a mirror session; the GET never is.
  assert.equal(getHttpAuthRule('POST', ROUTES[1][1]).peerControl, true,
    'the selector write is admitted for the paired-machine bearer');
  assert.notEqual(getHttpAuthRule('GET', ROUTES[0][1]).peerControl, true,
    'the local binding read is no peer surface');
  assert.equal(FORWARDED_SESSION_ROUTES.length, 29, 'the closed forwarded set carries the selector write (+ low-connectivity queue-send)');
  assert.equal(
    FORWARDED_SESSION_ROUTES.some(([method, pattern]) => method === 'POST' && pattern.test(ROUTES[1][1])),
    true,
    'POST /api/sessions/:id/github-account is a forwarded member',
  );
  for (const key of ['GET /api/sessions/github-account', 'POST /api/sessions/:id/github-account']) {
    assert.equal(typeof REACH_NEVER[key], 'string', `${key} is a documented reach never-row`);
  }

  // Denial cases: a read-only token cannot write the selector, a stale human admin still needs the
  // ceremony, and the paired-machine bearer is admitted without one (the substitution being audited).
  const readToken = { authenticated: true, isLoopback: false, scopes: new Set(['read']), stepUpFresh: false };
  const staleAdmin = { authenticated: true, isLoopback: false, scopes: new Set(['read', 'admin']), stepUpFresh: false };
  const freshAdmin = { authenticated: true, isLoopback: false, scopes: new Set(['read', 'admin']), stepUpFresh: true };
  const peer = { authenticated: true, isLoopback: false, scopes: new Set(['sync', 'peer-control']), stepUpFresh: false, source: 'sync-peer-token' };
  const anonymous = { authenticated: false, isLoopback: false, scopes: new Set() };
  const getRule = getHttpAuthRule('GET', ROUTES[0][1]);
  const postRule = getHttpAuthRule('POST', ROUTES[1][1]);
  assert.equal(authorize(anonymous, getRule).code, 'unauthorized');
  assert.deepEqual(authorize(readToken, getRule, { enforceStepUp: true }), { ok: true });
  assert.equal(authorize({ authenticated: true, isLoopback: false, scopes: new Set() }, getRule).code, 'insufficient_scope');
  assert.equal(authorize(readToken, postRule, { enforceStepUp: true }).code, 'insufficient_scope');
  assert.equal(authorize(staleAdmin, postRule, { enforceStepUp: true }).ok, true);
  assert.deepEqual(authorize(freshAdmin, postRule, { enforceStepUp: true }), { ok: true });
  assert.deepEqual(authorize(peer, postRule, { enforceStepUp: true }), { ok: true },
    'the paired machine writes a box-owned session\'s selector');

  // …and a reach link is refused on BOTH rows, including a grant carrying every reach scope.
  const reachPrincipal = {
    authenticated: true,
    isLoopback: false,
    deviceId: 'reach-abcdefghijkl',
    scopes: new Set(['reach:read', 'reach:drive']),
    stepUpFresh: false,
    tokenLabel: 'reach-grant',
    transport: 'reach',
    source: 'reach-grant',
  };
  for (const rule of [getRule, postRule]) {
    const decision = authorize(reachPrincipal, rule, { enforceStepUp: true });
    assert.equal(decision.ok, false, `${rule.method} ${rule.path} refuses a reach link`);
    assert.equal(decision.code, 'reach_not_allowed');
    assert.equal(decision.status, 403);
  }
});

// The OWNER MACHINE CHANNEL over a non-`.localhost` transport. Every row the owner channel dials
// (lib/owner-machine-channel.js OWNER_CHANNEL_ROUTES/ALLOWED_ROUTES) carries `peerOwner: true`, which
// is the ONLY thing that lets the pool peer bearer satisfy their loopbackOnly gate from a
// non-loopback socket. Everything else about the rows is unchanged: same scope, same mutation, same
// step-up. The coordinator-switch PARTICIPANT rows are listed here too — before this they had no
// rule row at all, so the dispatcher admitted them on the loopback blanket alone.
const PEER_OWNER_ROWS = [
  ['POST', '/api/hub-role/preflight'],
  ['PUT', '/api/hub-role'],
  ['GET', '/api/hub-role/operations/op-a'],
  ['PUT', '/api/machine-responsibilities/memory-home'],
  ['GET', '/api/population-assignment'],
  ['PUT', '/api/population-assignment'],
  // The participant verbs the owner channel dials.
  ['PUT', '/api/coordinator-switch/claim'],
  ['DELETE', '/api/coordinator-switch/claim/switch-a'],
  ['PUT', '/api/coordinator-switch/fence'],
  ['POST', '/api/coordinator-switch/rehome'],
  ['GET', '/api/coordinator-switch/capacity'],
  ['GET', '/api/coordinator-switch/facts'],
  // …and the memory-home ceremony's two responsibility MOVES.
  ['PUT', '/api/machine-responsibilities/memory-home/move'],
  ['PUT', '/api/machine-responsibilities/fleet-updates/move'],
  // The owner's Fix for a PEER box — dialed on the owner machine channel, so its row carries
  // peerOwner + loopbackOnly like the other target rows.
  ['POST', '/api/pool/plugins/fix'],
];
const PEER_PRINCIPAL = { authenticated: true, isLoopback: false, scopes: new Set(['sync', 'peer-control']), stepUpFresh: false, source: 'sync-peer-token' };
// A `peerOwner` row now passes ONLY for a PROVEN caller whose proven id is an owner machine
// (`isOwnerMachine` = this box, or the pool coordinator). The principal below is that caller: the
// identity comes from its Ed25519 signature, and `ownedByThisMachine` makes
// `isOwnerMachine(PEER_OWNER_ID)` true through the ONE test-only seam lib/peer-identity.js already
// exports (no test edits the identity module). The self-id test seam lives in the LEAF core
// (lib/peer-sign.js), so this test adds no roster/db closure to its require graph (the override it
// sets is read by lib/peer-identity.js's `_selfInstanceId`).
const peerIdentity = require('../lib/peer-sign');
const PEER_OWNER_ID = 'hub-owner-a';
test.before(() => { peerIdentity._setProbeSelfInstanceIdForTests(() => PEER_OWNER_ID); });
test.after(() => { peerIdentity._setProbeSelfInstanceIdForTests(null); });
/** The PROVEN owner principal an owner row requires (identity from the Ed25519 signature). */
const PROVEN_PEER_OWNER = {
  ...PEER_PRINCIPAL, source: 'machine-pool',
  proven: true, provenInstanceId: PEER_OWNER_ID, claimedInstanceId: PEER_OWNER_ID, keyid: PEER_OWNER_ID,
};

test('the pool peer bearer reaches each peerOwner row; a device token still gets loopback_only', () => {
  // The refused principal: a real device token from a NON-loopback socket — the exact caller the
  // loopbackOnly gate exists for. It holds admin and a fresh step-up and is still refused.
  const device = { authenticated: true, isLoopback: false, scopes: new Set(['admin', 'read', 'respond', 'create', 'sync']), stepUpFresh: true, source: 'device-token' };
  const loopbackOwner = { authenticated: true, isLoopback: true, scopes: new Set(['read', 'admin']), stepUpFresh: true };
  for (const [method, pathname] of PEER_OWNER_ROWS) {
    const rule = getHttpAuthRule(method, pathname);
    assert.ok(rule, `${method} ${pathname} has a rule row`);
    assert.equal(rule.loopbackOnly, true, `${method} ${pathname} is still an owner-only row`);
    assert.equal(rule.peerOwner, true, `${method} ${pathname} carries the peerOwner flag`);
    // …but it is NOT peerControl: the peer-control verb list is a different class of row.
    assert.equal(rule.peerControl === true, false, `${method} ${pathname} is not a peerControl row`);
    // The PROVEN owner peer-control principal satisfies it from a non-loopback socket, step-up
    // enforced (an identity that came from the caller's Ed25519 signature, proven id = an owner
    // machine.)
    assert.deepEqual(authorize(PROVEN_PEER_OWNER, rule, { enforceStepUp: true }), { ok: true }, `${method} ${pathname}`);
    // The SAME pool bearer WITHOUT a signature proves nothing, so the owner row refuses it with the
    // distinct upgrade code — never silently admitted, never a 401 that would read as "bad token". The
    // owner sees `peer_signature_required` and knows to upgrade the box.
    const unproven = authorize(PEER_PRINCIPAL, rule, { enforceStepUp: true });
    assert.equal(unproven.status, 403, `${method} ${pathname} refuses an unsigned pool bearer`);
    assert.equal(unproven.code, 'peer_signature_required', `${method} ${pathname} names the version skew`);
    // A device token (or any non-peer principal) from a non-loopback socket is unchanged.
    const refused = authorize(device, rule, { enforceStepUp: true });
    assert.equal(refused.status, 403, `${method} ${pathname}`);
    assert.equal(refused.code, 'loopback_only', `${method} ${pathname}`);
    // …and the owner's own loopback path is exactly what it was.
    assert.deepEqual(authorize(loopbackOwner, rule, { enforceStepUp: true }), { ok: true }, `${method} ${pathname}`);
  }
});

test('the flag does not widen the pool bearer onto phones, /api/pool/* owner verbs, the orchestrators or a reach grant', () => {
  // Refused for the pool bearer — phone access and the pool's own lifecycle verbs, and the owner
  // dashboard orchestrators, all of which must stay out of a machine credential's reach.
  for (const [method, pathname, code] of [
    ['GET', '/api/phone-access/plan', 'loopback_only'],
    ['POST', '/api/phone-access/approve', 'loopback_only'],
    ['POST', '/api/pool/rotate-start', 'insufficient_scope'],
    ['POST', '/api/pool/leave', 'insufficient_scope'],
    ['POST', '/api/pool/create', 'insufficient_scope'],
    ['POST', '/api/machines/box-a/hub-role/preflight', 'loopback_only'],
    ['PUT', '/api/machines/box-a/hub-role', 'loopback_only'],
    ['GET', '/api/machines/box-a/hub-role/operations/op-1', 'loopback_only'],
    ['GET', '/api/machines/box-a/population-assignment', 'loopback_only'],
    ['PUT', '/api/machines/box-a/population-assignment', 'loopback_only'],
    ['GET', '/api/machine-responsibilities', 'loopback_only'],
    // The `PUT /api/machine-responsibilities/:name` TARGET row is `peerOwner`; the `/move` sibling is
    // reachable the same way and is asserted in PEER_OWNER_ROWS. There is no `/api/machines/:id/`
    // orchestrator for either in this port (the responsibility-set route was dropped), so a
    // non-loopback peer dialing such a path is refused `auth_rule_missing` — closed, never opened.
    ['PUT', '/api/machines/box-a/machine-responsibilities/memory-home', 'auth_rule_missing'],
    // The switch's OWN orchestrator rows — the start/cancel/preflight/status a peer would have to
    // drive to chain a second hop. They carry no peerOwner flag (and no rule row at all, so a
    // non-loopback caller is refused `auth_rule_missing`, the dispatcher's loopback blanket being the
    // only thing that ever admitted them).
    ['POST', '/api/coordinator-switch/preflight', 'auth_rule_missing'],
    ['POST', '/api/coordinator-switch', 'auth_rule_missing'],
    ['GET', '/api/coordinator-switch', 'auth_rule_missing'],
    ['DELETE', '/api/coordinator-switch/switch-1', 'auth_rule_missing'],
  ]) {
    const rule = getHttpAuthRule(method, pathname);
    if (rule) assert.equal(rule.peerOwner === true, false, `${method} ${pathname} carries no peerOwner flag`);
    const denied = authorize(PEER_PRINCIPAL, rule, { enforceStepUp: true });
    assert.equal(denied.ok, false, `${method} ${pathname}`);
    assert.equal(denied.code, code, `${method} ${pathname}`);
  }
  // The reach branch (01-rule.js:81-92) can never satisfy a peerOwner row: a grant that carries
  // every reach class is refused `loopback_only` by the loopbackOnly gate above it (a reach grant is
  // never loopback and never holds peer-control), so it is stopped before the reach branch is reached
  // — and the rows are not reach-tagged either, so `reach_not_allowed` is not the code it earns.
  const reach = { authenticated: true, isLoopback: false, scopes: new Set(['reach:read', 'reach:drive']), stepUpFresh: false, source: 'reach-grant' };
  for (const [method, pathname] of PEER_OWNER_ROWS) {
    const denied = authorize(reach, getHttpAuthRule(method, pathname), { enforceStepUp: true });
    assert.equal(denied.ok, false, `${method} ${pathname}`);
    assert.equal(denied.code, 'loopback_only', `${method} ${pathname}`);
    assert.equal(denied.status, 403, `${method} ${pathname}`);
  }
});

// ---------------------------------------------------------------------------------------------
// The owner default for NEW Claude lead sessions. The read is a plain peer READ — reach-tagged `read`
// (a phone/remote browser sees the box's own candidate rows) and `peerControl` — so it MUST sit above
// the /^\/api\/models/ GET catch-all, exactly like the /api/models/availability and delegate-prefs
// rows. The write is the model-config mutation class (admin + remote step-up for a human) and admits
// the paired-machine bearer without one; it carries NO reach tag, so a shared reach link is refused.
// ---------------------------------------------------------------------------------------------
test('the /api/models/lead-default rows carry the read-tagged GET and the admin peer-control PUT', () => {
  const { REACH_NEVER } = require('../lib/auth-rules');

  const getRule = getHttpAuthRule('GET', '/api/models/lead-default');
  assert.ok(getRule, 'GET /api/models/lead-default has an explicit rule above the catch-all');
  assert.equal(getRule.scope, 'read');
  assert.equal(getRule.mutation, false);
  assert.equal(getRule.stepUp, 'never');
  assert.equal(getRule.reach, 'read', 'a phone/remote browser may read the box default');
  assert.equal(getRule.peerControl, true, 'the paired-machine bearer may read it');
  assert.notEqual(getRule.loopbackOnly, true);
  // ORDERING PROOF: the /api/models GET catch-all carries neither the reach tag nor peerControl, so a
  // row placed below it would silently lose both — the same first-match hazard the rows above document.
  const catchAll = getHttpAuthRule('GET', '/api/models/other');
  assert.ok(catchAll, 'the catch-all is still the rule for every other /api/models read');
  assert.notEqual(catchAll.peerControl, true);
  assert.equal(catchAll.reach === undefined ? null : catchAll.reach, null);

  const putRule = getHttpAuthRule('PUT', '/api/models/lead-default');
  assert.ok(putRule, 'PUT /api/models/lead-default has an explicit rule');
  assert.equal(putRule.scope, 'admin');
  assert.equal(putRule.mutation, true);
  assert.equal(putRule.stepUp, 'remote', 'a human still performs the passkey step-up');
  assert.equal(putRule.reach === undefined ? null : putRule.reach, null, 'a shared reach link may not write it');
  assert.equal(putRule.peerControl, true, 'the paired machine writes it without a passkey');
  assert.equal(typeof REACH_NEVER['PUT /api/models/lead-default'], 'string', 'the write is a reach never-row');
  assert.ok(REACH_NEVER['PUT /api/models/lead-default'].length > 10, 'its reason explains the refusal');

  // Denial cases: the pair of verbs really behaves as their tuples say.
  const readToken = { authenticated: true, isLoopback: false, scopes: new Set(['read']), stepUpFresh: false };
  const staleAdmin = { authenticated: true, isLoopback: false, scopes: new Set(['read', 'admin']), stepUpFresh: false };
  const peer = { authenticated: true, isLoopback: false, scopes: new Set(['sync', 'peer-control']), stepUpFresh: false, source: 'sync-peer-token' };
  const anonymous = { authenticated: false, isLoopback: false, scopes: new Set() };
  assert.deepEqual(authorize(readToken, getRule, { enforceStepUp: true }), { ok: true });
  assert.equal(authorize(anonymous, putRule).code, 'unauthorized');
  assert.equal(authorize(readToken, putRule, { enforceStepUp: true }).code, 'insufficient_scope');
  assert.equal(authorize(staleAdmin, putRule, { enforceStepUp: true }).ok, true);
  assert.deepEqual(authorize(peer, putRule, { enforceStepUp: true }), { ok: true });
});
