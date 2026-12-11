'use strict';
// @test-inputs: ../lib/auth-rules.js ../lib/auth-context.js ../lib/remote-machine-link.js ../lib/remote-session-forward.js ../lib/review-owner-route.js ../../shared/request-provenance.js ../lib/auth-rules/ ../lib/api/hub-role.js ../lib/owner-machine-channel.js ../lib/remote-machine-link/

// The two enforcement tests for the Remote Machine Hub's peer-control capability.
//
//   (1) peer-control scope allowlist — the set of rules a peer-control identity satisfies is EXACTLY
//       peer-control allowlist plus the relay additions (see PEER_CONTROL_WS_TYPES) plus the
//       `peerOwner` owner-channel rows (PEER_OWNER_HTTP_ROUTES); the failure names the extra/missing
//       rule.
//   (2) forwarded-marker refusal matrix — the relay shape (loopback socket + a proxy-forwarding
//       marker) authenticates as the peer it presents or not at all; it is never trusted as loopback.
//
// Everything here runs through the REAL pipeline pieces: packages/shared/request-provenance.js's
// isLoopbackRequest() (never re-implemented) feeds lib/auth-context.js's resolveAuthContext(), whose
// result is checked against lib/auth-rules.js's real rule tables. No server, no port, no db — this
// stays a unit-tier file. The env peer secret is passed as the explicit `env` argument
// resolveAuthContext already accepts. The phone-ingress cases live in
// peer-control-auth-phone-ingress.test.js (they need lib/machine-pool.js's process singleton).

const test = require('node:test');
const assert = require('node:assert/strict');
const { isLoopbackRequest } = require('@memda/shared/request-provenance');
const { resolveAuthContext, publicAuthContext, parseScopes } = require('../lib/auth-context');
const {
  ALL_SCOPES,
  HTTP_AUTH_RULES,
  PEER_CONTROL_SCOPE,
  WS_AUTH_RULES,
  authorize,
  getHttpAuthRule,
  getWsAuthRule,
} = require('../lib/auth-rules');
// The literal peer-control reach vocabulary asserted below — a hand-kept expectation table kept beside this
// test so the file stays under its size ceiling; it is never derived from production.
const {
  PEER_CONTROL_WS_TYPES,
  PEER_CONTROL_HTTP_ROUTES: VOCABULARY_HTTP_ROUTES,
  NON_PEER_CONTROL_WS_TYPES,
} = require('./helpers/peer-control-vocabulary');
// The TARGET-side owner rows the owner machine channel dials once the `*.localhost` forward is gone. They
// carry `peerOwner: true` (lib/auth-rules/init/02.js), which — like `peerControl` — makes the pool
// peer bearer reach them from a non-loopback socket, so they join the reach this test pins. Kept as
// literals here, never derived from lib/auth-rules.js (the file's own rule).
const PEER_OWNER_HTTP_ROUTES = [
  ['POST', '/api/hub-role/preflight'], ['PUT', '/api/hub-role'], ['GET', '/api/hub-role/operations/op-1'],
  ['PUT', '/api/machine-responsibilities/memory-home'], ['GET', '/api/population-assignment'], ['PUT', '/api/population-assignment'],
  // The coordinator switch's participant verbs the owner channel dials…
  ['PUT', '/api/coordinator-switch/claim'], ['DELETE', '/api/coordinator-switch/claim/switch-1'],
  ['PUT', '/api/coordinator-switch/fence'], ['POST', '/api/coordinator-switch/rehome'],
  ['GET', '/api/coordinator-switch/capacity'], ['GET', '/api/coordinator-switch/facts'],
  // …and the memory-home ceremony's two responsibility MOVES.
  ['PUT', '/api/machine-responsibilities/memory-home/move'],
  ['PUT', '/api/machine-responsibilities/fleet-updates/move'],
  ['GET', '/api/phone-auth/export'], // the relay follows the coordinator: owner channel only, peerOwner, not peerControl
  ['POST', '/api/phone-auth/import'],
  // The owner's "id A is now B" door.
  // The same TARGET-side posture as the responsibility MOVE above — admin + step-up + loopbackOnly with
  // `peerOwner` — because it is another row the owner machine channel dials (lib/auth-rules/init/02.js).
  ['POST', '/api/machine-identity/successor'],
  // The owner's Fix for a PEER box. The dashboard dials it on the owner machine channel, so the PEER's own handler sees a proven owner caller — the
  // TARGET-side posture (loopbackOnly + peerOwner) is what lets that forwarded request through.
  ['POST', '/api/pool/plugins/fix'],
];
// The pool peer bearer's identity is now its VERIFIED Ed25519 signature, so a `peerOwner` row passes ONLY for a PROVEN caller whose proven id is
// an owner machine (`isOwnerMachine`: this box, or the pool coordinator). A plain unproven peer still
// reaches every `peerControl` row — that is the mixed-version guarantee — but the
// `PEER_OWNER_HTTP_ROUTES` rows below are driven here with a PROVEN owner principal (`ownerPeer`).
// The list also carries the box's own access-methods descriptor: the same flag-only read class as '/api/instance/manifest' beside it — the
// paired hub reads a box's descriptor with the peer bearer, and nothing about the tuple moves.
// It also carries the four access-methods WRITES: the paired hub DRIVES a
// box's access methods with the same peer bearer, and their rows (lib/auth-rules/init/03.js) carry
// `peerControl` exactly like POST /api/machine-self.
const PEER_CONTROL_HTTP_ROUTES = [...VOCABULARY_HTTP_ROUTES, ...PEER_OWNER_HTTP_ROUTES, ['GET', '/api/instance/manifest'], ['GET', '/api/access-methods'], ['POST', '/api/access-methods/preview'], ['POST', '/api/access-methods/apply'], ['POST', '/api/access-methods/confirm'], ['POST', '/api/access-methods/rollback'],
  // The Secure-Enclave presence-approve door carries `peerControl: true` (lib/auth-rules/init/03.js) -- the owner
  // machine's channel relays a browser's presence approval to the coordinator, so the peer bearer
  // reaches it. Listed here (not in the shared vocabulary helper, which the relay-reach test also
  // reads) because it is this file's own expectation table that pins the peer-control reach.
  ['POST', '/api/auth/desktop-pairing/dpair_1/presence-approve'],
  // Box DB copy: a box sends its signed page-delta replica pass to the coordinator, so the four
  // replica routes (lib/api/box-replica.js, rule rows in lib/auth-rules/init/02.js) admit the peer bearer.
  ['POST', '/api/pool/replica/v1/begin'], ['POST', '/api/pool/replica/v1/groups'],
  ['POST', '/api/pool/replica/v1/pages'], ['POST', '/api/pool/replica/v1/commit'],
];
// A plain read-scoped remote principal, for the "the flag is not a scope bypass" checks.
const readRemote = { authenticated: true, isLoopback: false, scopes: new Set(['read']), stepUpFresh: false };
const PEER_ID = 'hub-a';
const PEER_TOKEN = 'peer-bearer-1';
// Both shapes the box accepts for a paired peer (lib/auth-context.js parseSyncPeerTokens); no new
// env var and no new secret is introduced by peer control.
const PEER_ENV = { CTM_SYNC_PEER_TOKENS: JSON.stringify({ [PEER_ID]: PEER_TOKEN }) };
// The relay leg: the box sees the SSH forward on 127.0.0.1 with the tunnel's forwarding markers,
// which is exactly the shape packages/shared/request-provenance.js refuses to call loopback.
const RELAY_MARKERS = { 'x-forwarded-for': '203.0.113.9', 'x-forwarded-proto': 'https' };
// A `peerOwner` row passes ONLY for a PROVEN caller whose proven id is an owner machine (`isOwnerMachine` = this box, or the pool
// coordinator). These tests only exercise `authorize`/`ownerContextFor`, so the proven owner is built
// directly. `ownedByThisMachine` makes `isOwnerMachine(OWNER_PEER_ID)` true through the ONE test-only
// seam lib/peer-identity.js already exports (no test edits the identity module).
// The self-id test seam lives in the LEAF core (lib/peer-sign.js), so this test adds no roster/db
// closure to its require graph (the override it sets is read by lib/peer-identity.js's `_selfInstanceId`).
const peerIdentity = require('../lib/peer-sign');
const OWNER_PEER_ID = 'hub-owner-1';
test.before(() => { peerIdentity._setProbeSelfInstanceIdForTests(() => OWNER_PEER_ID); });
test.after(() => { peerIdentity._setProbeSelfInstanceIdForTests(null); });
/** The PROVEN owner principal (identity from the Ed25519 signature) an owner row requires. */
function ownerPeer() {
  return {
    authenticated: true, isLoopback: false, scopes: new Set(['sync', 'peer-control']), stepUpFresh: false,
    source: 'machine-pool', proven: true, provenInstanceId: OWNER_PEER_ID, claimedInstanceId: OWNER_PEER_ID, keyid: OWNER_PEER_ID,
  };
}
/** Is `[method, pathname]` one of the owner-channel rows (which need `ownerPeer`, not the plain peer)? */
function isOwnerRow(method, pathname) {
  return PEER_OWNER_HTTP_ROUTES.some(([m, p]) => m === method && p === pathname);
}
// Mirrors server.js's getAuthToken for the two shapes a probe measured (bearer header, and
// the `?token=` query form on a non-sync path) — nothing else is accepted here.
function getAuthToken(req, url) {
  const header = String(req?.headers?.authorization || '');
  const bearer = /^bearer\s+(\S+)/i.exec(header);
  if (bearer) return bearer[1];
  const query = url?.searchParams?.get('token');
  return query || null;
}
function request({ headers = {}, remoteAddress = '203.0.113.9' } = {}) {
  return {
    method: 'GET',
    url: '/ws',
    headers: { host: 'box.example:3456', ...headers },
    socket: { remoteAddress },
  };
}
function authFor(req, url = new URL('http://box.example:3456/ws'), env = PEER_ENV) {
  return resolveAuthContext(req, url, {
    config: {},
    env,
    getAuthToken,
    isLocalhost: isLoopbackRequest,
  });
}
// The relay-delivered peer: loopback socket + forwarding markers + the peer bearer + the peer id.
function relayPeerRequest(extraHeaders = {}) {
  return request({
    headers: {
      ...RELAY_MARKERS,
      authorization: `Bearer ${PEER_TOKEN}`,
      'x-ctm-sync-peer': PEER_ID,
      ...extraHeaders,
    },
    remoteAddress: '127.0.0.1',
  });
}
// Rule identities exactly as listHttpAuthRules() reports them (regex rows expose their source).
function httpRuleName(rule) {
  return `${rule.method} ${rule.path instanceof RegExp ? rule.path.source : rule.path}`;
}
function allRuleEntries() {
  return [
    ...HTTP_AUTH_RULES.map((rule) => ({ kind: 'http', name: httpRuleName(rule), rule })),
    ...Object.entries(WS_AUTH_RULES).map(([type, rule]) => ({ kind: 'ws', name: type, rule })),
  ];
}
function satisfiedNames(auth) {
  return allRuleEntries()
    .filter(({ rule }) => authorize(auth, rule).ok)
    .map(({ name }) => name)
    .sort();
}
function flaggedNames() {
  // The two flags that widen a row to the pool peer bearer — `peerControl` (the
  // allowlisted verbs) and `peerOwner` (the owner-channel rows). A row with neither stays out of reach.
  return allRuleEntries()
    .filter(({ rule }) => !!(rule.peerControl || rule.peerOwner))
    .map(({ name }) => name)
    .sort();
}
function setDiff(actual, expected) {
  const a = new Set(actual);
  const e = new Set(expected);
  return {
    extra: [...a].filter((name) => !e.has(name)).sort(),
    missing: [...e].filter((name) => !a.has(name)).sort(),
  };
}
function expectedPeerControlNames() {
  return [
    ...PEER_CONTROL_HTTP_ROUTES.map(([method, pathname]) => {
      const rule = getHttpAuthRule(method, pathname);
      assert.ok(rule, `${method} ${pathname} must have a rule row`);
      return httpRuleName(rule);
    }),
    ...PEER_CONTROL_WS_TYPES.map((type) => {
      assert.ok(getWsAuthRule(type), `${type} must have a rule row`);
      return type;
    }),
  ].sort();
}
// The three box-side terminal-history reads a hub forwards for a BOX-owned (mirror) session. They previously
// matched NO rule at all (loopback-only in practice), so a forwarded read died on the box as a bare
// 403. The rows are read / no-mutation / no-step-up, the plain read class, plus peerControl.
const BOX_HISTORY_READ_PATHS = [
  '/api/session/x/history-window',
  '/api/session/x/scrollback',
  '/api/session/x/painted-rows',
];
// The hub's owner resolver forwards a session-memory read to the member that OWNS the session, so those two GETs
// admit the peer bearer; `health` deliberately does not (a split, not a widening).
const SESSION_MEMORY_PEER_PATHS = ['/api/ctm/session-memory/context', '/api/ctm/session-memory/search'];
test('peer-control scope allowlist: a peer-control identity satisfies EXACTLY the allowlisted rules', () => {
  const peer = authFor(relayPeerRequest());
  // Identity first: the SAME bearer, the SAME peer identity, one added capability.
  assert.equal(peer.authenticated, true, 'the peer bearer authenticates the upgrade');
  assert.equal(peer.isLoopback, false, 'the relay shape is never loopback');
  assert.equal(peer.source, 'sync-peer-token');
  assert.equal(peer.peerInstanceId, PEER_ID);
  assert.deepEqual([...peer.scopes].sort(), ['peer-control', 'sync']);
  assert.deepEqual(publicAuthContext(peer).scopes, ['peer-control', 'sync']);

  const expected = expectedPeerControlNames();
  const flagged = flaggedNames();
  // (a) "nothing more": no rule row declares peerControl/peerOwner outside the allowlist (plus the
  // owner-channel peerOwner rows).
  assert.deepEqual(setDiff(flagged, expected), { extra: [], missing: [] },
    'the peerControl/peerOwner rule rows drifted from the allowlist (extra = rows that were flagged but are not allowlisted; missing = allowlisted rows that lost the flag)');
  // (b) "nothing less", and "nothing more": the reach the peer-control scope ADDS on top of the same
  // bearer's sync reach is exactly the allowlist — no rule grants it implicitly through a scope, and no
  // flagged row is unreachable for it. (The peer's total reach is this delta plus its pre-existing
  // /api/sync/* rows, which peer control did not touch.)
  const syncOnly = { ...peer, scopes: new Set(['sync']) };
  const syncReach = satisfiedNames(syncOnly);
  // The reach the peer-control capability ADDS is the `peerControl` rows for the plain
  // (unproven) peer PLUS the owner-channel `peerOwner` rows, which need the PROVEN owner principal.
  const reach = new Set([...satisfiedNames(peer), ...satisfiedNames(ownerPeer())]);
  const delta = [...reach].filter((name) => !syncReach.includes(name));
  assert.deepEqual(setDiff(delta, expected), { extra: [], missing: [] },
    'the reach gained by peer-control is not exactly the allowlist');
  assert.deepEqual(setDiff(flagged, expected), { extra: [], missing: [] });
  // The sync-only baseline still reaches its own routes (proving the delta above is not an artefact of
  // an empty baseline).
  assert.ok(syncReach.some((name) => name.startsWith('GET /api/sync/')), 'the sync baseline still reaches /api/sync/*');
  // And the peer-control capability is unmintable from any other credential: it is produced only by
  // resolveSyncPeerToken, and it is deliberately not in ALL_SCOPES, so no scope parser (env-scoped
  // test tokens, device tokens, or the admin expansion) can ever produce it.
  assert.equal(ALL_SCOPES.includes(PEER_CONTROL_SCOPE), false, 'peer-control is not a mintable scope');
  for (const raw of ['peer-control', 'peer-control,admin', 'admin,peer-control']) {
    assert.equal(parseScopes(raw).has(PEER_CONTROL_SCOPE), false, `parseScopes(${JSON.stringify(raw)})`);
  }
  // The flag is not a scope bypass for anybody else: a principal that lacks the row's own scope stays
  // refused on a flagged row (the allowlisted rows are ordinary read/create/admin rows, evaluated as always).
  for (const [method, pathname] of [['POST', '/api/sessions/s-1/park'], ['POST', '/api/worktrees/create']]) {
    assert.equal(authorize(readRemote, getHttpAuthRule(method, pathname)).code, 'insufficient_scope',
      `${method} ${pathname} is not opened up by the flag`);
  }
  const peerReach = satisfiedNames(peer);
  assert.ok(peerReach.length > delta.length, 'the peer keeps its pre-existing sync reach alongside the allowlist');
  // Multi-hub: the two DURABLE writes (directory membership upsert, history journal
  // append) declare the peer's OWN `sync` scope — the /api/sync/*/v2/apply class — not `read` + flag.
  for (const [method, pathname] of [['POST', '/api/population/history'], ['POST', '/api/pool/directory/member']]) {
    const rule = getHttpAuthRule(method, pathname);
    // `getHttpAuthRule` hands back the RAW row, where a flag the row never declared is `undefined` —
    // so this asserts the flag is not TRUE (the file's own idiom) rather than a fabricated `false`.
    assert.notEqual(rule.peerControl, true, `${method} ${pathname} carries no peerControl flag`);
    assert.equal(rule.scope, 'sync', `${method} ${pathname} declares the sync write class`);
    assert.equal(rule.mutation, true, `${method} ${pathname} is a mutation`);
    assert.equal(rule.stepUp, 'never', `${method} ${pathname} cannot require a passkey ceremony`);
    assert.deepEqual(authorize(peer, rule, { enforceStepUp: true }), { ok: true },
      `${method} ${pathname} is reached on the peer's own sync scope`);
    assert.equal(authorize(readRemote, rule, { enforceStepUp: true }).code, 'insufficient_scope',
      `${method} ${pathname} refuses an ordinary read principal`);
  }
  // …and the on-demand bridge row EXECUTES an operation, so it keeps the flag and the relay's outer
  // class (admin / mutation / never); it infers no owner grant — only the handler's peer proof gates it.
  const demand = getHttpAuthRule('POST', '/api/hub-bridge/demand');
  assert.equal(demand.scope, 'admin', 'demand declares the relay outer class');
  assert.equal(demand.mutation, true, 'demand is a mutation');
  assert.equal(demand.stepUp, 'never', 'demand cannot require a passkey ceremony of the peer');
  assert.equal(demand.peerControl, true, 'demand keeps the peer-control flag');
  assert.deepEqual(authorize(peer, demand, { enforceStepUp: true }), { ok: true });
  assert.equal(authorize(readRemote, demand, { enforceStepUp: true }).code, 'insufficient_scope');
  assert.deepEqual(authorize({ authenticated: true, isLoopback: false, scopes: new Set(['admin']), stepUpFresh: false }, demand, { enforceStepUp: true }), { ok: true },
    'a human admin passes the OUTER wall; the handler peer proof is the layer that refuses it');
});
test('peer-control allowlist: each allowlisted row is allowed with step-up enforced, and its neighbours are not', () => {
  const peer = authFor(relayPeerRequest());
  // The peer is a machine credential: like the sync rows, the flagged rows must not demand a passkey
  // ceremony it cannot perform (this is the reviewed substitution in tests/auth-stepup-matrix.test.js).
  for (const [method, pathname] of PEER_CONTROL_HTTP_ROUTES) {
    const rule = getHttpAuthRule(method, pathname);
    // A `peerOwner` row is driven with the PROVEN owner principal; every `peerControl`
    // row keeps the plain peer bearer.
    const principal = isOwnerRow(method, pathname) ? ownerPeer() : peer;
    assert.equal(authorize(principal, rule, { enforceStepUp: true }).ok, true, `${method} ${pathname}`);
  }
  for (const type of PEER_CONTROL_WS_TYPES) {
    assert.equal(authorize(peer, getWsAuthRule(type), { enforceStepUp: true }).ok, true, type);
  }
  // The resume-choice row was added as a FLAG-ONLY retag — the tuple every non-peer caller is evaluated against did not move, and the flag is not a
  // scope bypass for a plain read-scoped remote principal.
  const choiceRule = getWsAuthRule('resume-prompt-select');
  assert.equal(choiceRule.scope, 'respond', 'resume-prompt-select keeps its respond scope');
  assert.equal(choiceRule.mutation, true, 'resume-prompt-select is still a mutation');
  assert.equal(choiceRule.stepUp, 'remote', 'resume-prompt-select keeps remote step-up');
  assert.equal(authorize(readRemote, choiceRule, { enforceStepUp: true }).ok, false,
    'the peerControl flag does not widen a read-scoped remote principal onto the choice row');
  // Unflagged rows are refused with the ordinary insufficient_scope — the flag is not a wildcard.
  for (const type of NON_PEER_CONTROL_WS_TYPES) {
    const denied = authorize(peer, getWsAuthRule(type));
    assert.equal(denied.ok, false, type);
    assert.equal(denied.code, 'insufficient_scope', type);
  }
  for (const [method, pathname] of [
    ['GET', '/api/services/status'],
    // NOT listed: `GET /api/instance/manifest` sat here while the row was unflagged; a later change
    // flipped it, so it is now a peerControl row asserted in the allowlist above.
    ['POST', '/api/sessions/s-1/submit-prompt'],
    ['POST', '/api/sessions/s-1/interrupt'],
    // NOT listed: `POST /api/sessions/rename` sat here while the row was unflagged; a later change
    // flipped it — the peer bearer now reaches it, asserted in the `forwarded-route pairing:` test above.
    // NOT listed: `GET /api/sessions/s-1/native-subagents/claude%3Aa/messages` used to sit here as an
    // unflagged row; a later change flipped it — it is now a peerControl row the peer bearer reaches (asserted in the
    // `forwarded-route pairing:` test above and in tests/auth-rules.test.js).
    ['POST', '/api/restart/ctm'],
    // The hub-local one-skill exchange. A peer does NOT get to write into this hub's own
    // skill root or move a box's copy aside by presenting a machine bearer — these are user acts on
    // THIS hub, and the rows are deliberately unflagged (the flag stays exactly the allowlisted set).
    ['POST', '/api/machines/box-box-a/skills/import'],
    ['POST', '/api/machines/box-box-a/skills/retire'],
    ['PUT', '/api/machines/box-box-a/skills/exclude-plugins'],
    // The split's other half — the peer bearer must NOT reach the health read, which
    // reports the answering machine's own tables.
    ['GET', '/api/ctm/session-memory/health'],
  ]) {
    const rule = getHttpAuthRule(method, pathname);
    assert.ok(rule, `${method} ${pathname} must have a rule row`);
    const denied = authorize(peer, rule);
    assert.equal(denied.ok, false, `${method} ${pathname}`);
    assert.equal(denied.code, 'insufficient_scope', `${method} ${pathname}`);
  }
  // loopbackOnly reachability is untouched by peer control (hard rule): same refusal code as any other
  // non-loopback principal.
  assert.equal(authorize(peer, getHttpAuthRule('GET', '/api/auth/devices')).code, 'loopback_only');
});
// The box admits the relayed geometry claim from the peer bearer, and NOTHING else about the
// row moves. This is the same one-row move as the relayed resize/reflow rows: flag only.
test('the box admits terminal-geometry-claim-v2 from the peer bearer (flag only)', () => {
  const peer = authFor(relayPeerRequest());
  const rule = getWsAuthRule('terminal-geometry-claim-v2');
  assert.ok(rule, 'the claim row exists');
  // The retag is exactly the flag — scope/mutation/step-up are byte-for-byte the pre-change
  // tuple every non-peer caller is evaluated against.
  assert.equal(rule.scope, 'read', 'the claim keeps its read scope');
  assert.equal(rule.mutation, false, 'the claim is not a mutation');
  assert.equal(rule.stepUp, 'never', 'the claim keeps step-up never');
  assert.equal(rule.peerControl, true, 'the only change is the peerControl flag');
  // The peer bearer satisfies the row without a passkey ceremony it cannot perform — this is
  // what stops the box answering a relayed claim with `auth-error{code:'insufficient_scope'}`.
  assert.equal(authorize(peer, rule, { enforceStepUp: true }).ok, true,
    'the box admits the relayed claim from the peer link');
  // Second half: a bearer WITHOUT peer-control is evaluated exactly as the pre-change read row
  // was. peerControl only ADDS reach for the peer identity; it never restricts anyone else, so the
  // ordinary read-scope gate still applies (a respond-only principal is refused, an anonymous one is
  // unauthorized).
  const noRead = { authenticated: true, isLoopback: false, scopes: new Set(['respond']), stepUpFresh: false };
  const denied = authorize(noRead, rule);
  assert.equal(denied.ok, false, 'the flag is not a wildcard for a non-peer principal');
  assert.equal(denied.code, 'insufficient_scope');
  assert.equal(authorize({ authenticated: false, isLoopback: false, scopes: new Set(), stepUpFresh: false }, rule).code,
    'unauthorized');
  // …and the read-scoped remote principal is unchanged: allowed before, allowed after (read is the
  // gate the row always had), which is what "the flag never restricts" means.
  assert.equal(authorize(readRemote, rule, { enforceStepUp: true }).ok, true,
    'the plain read-scoped caller is exactly as it was — the flag adds reach, it removes none');
});
test('forwarded-marker refusal matrix: the relay shape authenticates as the peer or not at all', () => {
  // The provenance rule itself, exercised directly — this is what makes the matrix real rather than
  // a restatement of the rule table.
  const onBox = { remoteAddress: '127.0.0.1', headers: { host: '127.0.0.1:3456' } };
  assert.equal(isLoopbackRequest(request(onBox)), true);
  assert.equal(isLoopbackRequest(request({ remoteAddress: '127.0.0.1', headers: { host: '127.0.0.1:3456', ...RELAY_MARKERS } })), false);
  assert.equal(isLoopbackRequest(request({ remoteAddress: '203.0.113.9', headers: { host: '127.0.0.1:3456' } })), false);

  for (const [method, pathname] of PEER_CONTROL_HTTP_ROUTES) {
    const url = new URL(`http://box.example:3456${pathname}`);
    const rule = getHttpAuthRule(method, pathname);
    assert.ok(rule, `${method} ${pathname} must have a rule row`);

    // (1) loopback socket + forwarding marker + NO bearer ⇒ refused, never the loopback blanket.
    const anonymous = authFor(request({ remoteAddress: '127.0.0.1', headers: RELAY_MARKERS }), url);
    assert.equal(anonymous.authenticated, false, `${method} ${pathname}: marker without a bearer must not be authenticated`);
    assert.equal(anonymous.isLoopback, false, `${method} ${pathname}: a forwarded request is never loopback`);
    assert.equal(anonymous.source, 'missing-token', `${method} ${pathname}`);
    const denied = authorize(anonymous, rule, { enforceStepUp: true });
    assert.equal(denied.ok, false, `${method} ${pathname}`);
    assert.equal(denied.status, 401, `${method} ${pathname}`);
    assert.equal(denied.code, 'unauthorized', `${method} ${pathname}`);

    // (2) same shape with a WRONG bearer ⇒ still refused (and identified as an invalid token).
    const wrong = authFor(request({
      remoteAddress: '127.0.0.1',
      headers: { ...RELAY_MARKERS, authorization: 'Bearer not-the-peer-token', 'x-ctm-sync-peer': PEER_ID },
    }), url);
    assert.equal(wrong.authenticated, false, `${method} ${pathname}: wrong bearer`);
    assert.equal(wrong.source, 'invalid-token', `${method} ${pathname}`);
    assert.equal(authorize(wrong, rule).code, 'unauthorized', `${method} ${pathname}`);

    // (3) same shape with the peer bearer ⇒ the peer identity, and the allowlisted row is reachable.
    const peer = authFor(request({
      remoteAddress: '127.0.0.1',
      headers: { ...RELAY_MARKERS, authorization: `Bearer ${PEER_TOKEN}`, 'x-ctm-sync-peer': PEER_ID },
    }), url);
    assert.equal(peer.authenticated, true, `${method} ${pathname}`);
    assert.equal(peer.source, 'sync-peer-token', `${method} ${pathname}`);
    if (isOwnerRow(method, pathname)) {
      // The env (UNSIGNED) peer is refused on an owner row with its own code — the calling
      // machine must present a signed identity; the PROVEN owner passes.
      assert.equal(authorize(peer, rule, { enforceStepUp: true }).code, 'peer_signature_required', `${method} ${pathname}`);
      assert.equal(authorize(ownerPeer(), rule, { enforceStepUp: true }).ok, true, `${method} ${pathname}`);
    } else {
      assert.equal(authorize(peer, rule, { enforceStepUp: true }).ok, true, `${method} ${pathname}`);
    }

    // (4) loopback WITHOUT markers and WITHOUT a bearer is unchanged: still the trusted local admin.
    const loopback = authFor(request({ remoteAddress: '127.0.0.1', headers: { host: '127.0.0.1:3456' } }), url);
    assert.equal(loopback.authenticated, true, `${method} ${pathname}: on-box callers are unaffected`);
    assert.equal(loopback.isLoopback, true, `${method} ${pathname}`);
    assert.equal(loopback.source, 'loopback', `${method} ${pathname}`);
    assert.equal(authorize(loopback, rule, { enforceStepUp: true }).ok, true, `${method} ${pathname}`);
  }

  // WS side, same matrix over every allowlisted type plus a sample of the control types it excludes.
  for (const type of [...PEER_CONTROL_WS_TYPES, ...NON_PEER_CONTROL_WS_TYPES]) {
    const rule = getWsAuthRule(type);
    assert.ok(rule, `${type} must have a rule row`);
    const anonymous = authFor(request({ remoteAddress: '127.0.0.1', headers: RELAY_MARKERS }));
    const denied = authorize(anonymous, rule, { enforceStepUp: true });
    assert.equal(denied.ok, false, `ws:${type}`);
    assert.equal(denied.code, 'unauthorized', `ws:${type}`);

    const peer = authFor(relayPeerRequest());
    const allowed = authorize(peer, rule, { enforceStepUp: true }).ok;
    assert.equal(allowed, PEER_CONTROL_WS_TYPES.includes(type), `ws:${type} reach must match the allowlist exactly`);
  }

  // The `?token=` form the probe also measured follows the identical path — a marker still vetoes the
  // loopback shortcut, and the query bearer still resolves to the peer.
  const queryUrl = new URL(`http://box.example:3456/api/projects?token=${PEER_TOKEN}`);
  const viaQuery = authFor(request({
    remoteAddress: '127.0.0.1',
    headers: { ...RELAY_MARKERS, 'x-ctm-sync-peer': PEER_ID },
  }), queryUrl);
  assert.equal(viaQuery.source, 'sync-peer-token');
  assert.equal(authorize(viaQuery, getHttpAuthRule('GET', '/api/projects')).ok, true);
  // …and the same URL WITHOUT the token is still refused: the query form is not a trust shortcut.
  const queryAnonymous = authFor(
    request({ remoteAddress: '127.0.0.1', headers: RELAY_MARKERS }),
    new URL('http://box.example:3456/api/projects'),
  );
  assert.equal(queryAnonymous.authenticated, false);
  assert.equal(queryAnonymous.source, 'missing-token');
  assert.equal(authorize(queryAnonymous, getHttpAuthRule('GET', '/api/projects')).code, 'unauthorized');
});
test('the peer bearer keeps its sync reach and its identity; only the allowlisted rows were added', () => {
  const peer = authFor(relayPeerRequest());
  // Identity unchanged by peer control (same secret, same principal fields).
  assert.equal(peer.deviceId, `sync-peer-${PEER_ID}`);
  assert.equal(peer.tokenLabel, `sync-peer:${PEER_ID}`);
  assert.deepEqual([...peer.grantedPeerIds], [PEER_ID]);
  assert.deepEqual(peer.granted_peer_ids, [PEER_ID]);
  assert.equal(peer.stepUpFresh, false);
  assert.equal(typeof peer.tokenHashPrefix, 'string');
  assert.equal(publicAuthContext(peer).peerInstanceId, PEER_ID);
  // The machine-to-machine sync reach is byte-for-byte what it was.
  for (const [method, pathname] of [
    ['GET', '/api/sync/outbox'],
    ['GET', '/api/sync/manifest'],
    ['POST', '/api/sync/apply'],
    ['POST', '/api/sync/purge'],
    ['POST', '/api/sync/outbox/ack'],
    ['POST', '/api/sync/resync'],
  ]) {
    const rule = getHttpAuthRule(method, pathname);
    assert.ok(rule, `${method} ${pathname} must have a rule row`);
    assert.equal(authorize(peer, rule, { enforceStepUp: true }).ok, true, `${method} ${pathname}`);
  }
  // A sync-only principal (the shape before peer control) is refused on the allowlisted rows — nothing widened.
  const syncOnly = { ...peer, scopes: new Set(['sync']) };
  for (const [method, pathname] of PEER_CONTROL_HTTP_ROUTES) {
    const rule = getHttpAuthRule(method, pathname);
    assert.equal(authorize(syncOnly, rule).ok, false, `${method} ${pathname}`);
  }
  for (const type of PEER_CONTROL_WS_TYPES) {
    assert.equal(authorize(syncOnly, getWsAuthRule(type)).ok, false, type);
  }
});
// The relay's RELAY_TYPES is the closed set of hub-browser frames the link forwards VERBATIM to the box,
// so every member (except the ONE the link translates into its own viewer bookkeeping and never
// sends verbatim) must resolve to a peerControl WS rule. Forwarding a type
// without flagging its box row is a guaranteed `auth-error{code:'insufficient_scope'}` (a known
// incident class). The test iterates RELAY_TYPES itself, so it holds whatever members the set gains
// (for example `image-deliver-now`).
test('relay-type pairing: every verbatim-relayed frame resolves to a peerControl WS rule', () => {
  const { RELAY_TYPES } = require('../lib/remote-machine-link');
  assert.ok(RELAY_TYPES instanceof Set, 'RELAY_TYPES must be exported as a Set');
  assert.ok(RELAY_TYPES.size > 0, 'RELAY_TYPES must not be empty');

  // `detach` is excluded BY NAME: the link translates it into viewer bookkeeping and never forwards
  // it, so it stays unflagged. `view` is NOT excluded any more — a later change flagged it: the link
  // writes the full-set `view` upstream.
  const TRANSLATED_BY_THE_LINK = new Set(['detach']);
  const unflagged = [];
  for (const type of RELAY_TYPES) {
    if (TRANSLATED_BY_THE_LINK.has(type)) continue;
    const rule = getWsAuthRule(type);
    assert.ok(rule, `relay type ${type} must have a WS auth rule row`);
    if (!rule.peerControl) unflagged.push(type);
  }
  assert.deepEqual(unflagged, [],
    'every relayed frame except view/detach must declare peerControl, or the box answers insufficient_scope');

  // The pairing is proven against the real peer identity, not just the flag bit: the peer bearer
  // reaches each of those rows with step-up enforced.
  const peer = authFor(relayPeerRequest());
  for (const type of RELAY_TYPES) {
    if (TRANSLATED_BY_THE_LINK.has(type)) continue;
    assert.equal(authorize(peer, getWsAuthRule(type), { enforceStepUp: true }).ok, true, `ws:${type}`);
  }
  // …and the exclusion is not vacuous: `detach` really is in the relay set (`view` is pinned above).
  assert.equal(RELAY_TYPES.has('view'), true);
  assert.equal(RELAY_TYPES.has('detach'), true);
});
// The HTTP sibling of the relay-type pairing test above. lib/remote-session-forward.js's
// FORWARDED_SESSION_ROUTES is the CLOSED set of per-session HTTP routes the hub forwards VERBATIM to
// the box that owns a mirror session, so every member must resolve to a peerControl HTTP rule on the
// box (lib/auth-rules.js) or the box answers 403 `insufficient_scope` — the same incident class the
// WS test guards. The test iterates FORWARDED_SESSION_ROUTES itself, never a hard-coded
// count, so a member added without a flagged row fails here NAMING its method + pattern.
test('forwarded-route pairing: every FORWARDED_SESSION_ROUTES member resolves to a peerControl HTTP rule with the same method', () => {
  const { FORWARDED_SESSION_ROUTES } = require('../lib/remote-session-forward');
  assert.ok(Array.isArray(FORWARDED_SESSION_ROUTES), 'FORWARDED_SESSION_ROUTES must be exported as an array');
  assert.ok(FORWARDED_SESSION_ROUTES.length > 0, 'FORWARDED_SESSION_ROUTES must not be empty');

  // ONE concrete sample path per CURRENT member, keyed by the member's regex source (so the lookup
  // tracks the live pattern, never a hard-coded list). A member with no entry here fails the test
  // naming `method + ' ' + regex.source` — a future member cannot be added silently.
  const SAMPLE_PATH_BY_SOURCE = new Map([
    [/^\/api\/sessions\/[^/]+\/image-drafts$/, '/api/sessions/s-1/image-drafts'],
    [/^\/api\/sessions\/[^/]+\/image-drafts\/[^/]+\/content$/, '/api/sessions/s-1/image-drafts/d-1/content'],
    [/^\/api\/sessions\/[^/]+\/image-drafts\/[^/]+$/, '/api/sessions/s-1/image-drafts/d-1'],
    [/^\/api\/sessions\/[^/]+\/image-drafts\/[^/]+\/delivery$/, '/api/sessions/s-1/image-drafts/d-1/delivery'],
    [/^\/api\/sessions\/[^/]+\/image-drafts\/[^/]+\/freeze$/, '/api/sessions/s-1/image-drafts/d-1/freeze'],
    [/^\/api\/sessions\/[^/]+\/image-drafts\/[^/]+\/submit$/, '/api/sessions/s-1/image-drafts/d-1/submit'],
    [/^\/api\/sessions\/[^/]+\/image-drafts\/[^/]+\/retry$/, '/api/sessions/s-1/image-drafts/d-1/retry'],
    [/^\/api\/sessions\/[^/]+\/image-refs$/, '/api/sessions/s-1/image-refs'],
    [/^\/api\/mobile\/attachments\/upload$/, '/api/mobile/attachments/upload'], // the phone's reply to a box session
    [/^\/api\/session\/[^/]+\/history-window$/, '/api/session/s-1/history-window'],
    [/^\/api\/session\/[^/]+\/scrollback$/, '/api/session/s-1/scrollback'],
    [/^\/api\/session\/[^/]+\/painted-rows$/, '/api/session/s-1/painted-rows'],
    // The three child-transcript members the hub forwards for a BOX-owned (mirror) session.
    [/^\/api\/sessions\/[^/]+\/native-subagents\/[^/]+\/messages$/, '/api/sessions/s-1/native-subagents/claude:abc/messages'],
    [/^\/api\/sessions\/[^/]+\/worker-transcript\/messages$/, '/api/sessions/s-1/worker-transcript/messages'],
    [/^\/api\/sessions\/[^/]+\/native-subagents\/clear$/, '/api/sessions/s-1/native-subagents/clear'],
    [/^\/api\/sessions\/[^/]+\/images$/, '/api/sessions/s-1/images'], [/^\/api\/sessions\/[^/]+\/queue-send$/, '/api/sessions/s-1/queue-send'], // queued images and low-connectivity sends reach the box
    [/^\/api\/sessions\/[^/]+\/images\/[^/]+$/, '/api/sessions/s-1/images/ab.webp'], // box-session image thumbnails
    // The session GitHub account SELECTOR write — the paired `peerControl` row is lib/auth-rules.js's
    // `^\/api\/sessions\/[^/]+\/github-account$` (admin + step-up 'remote' for a human, admitted for
    // the paired-machine bearer).
    [/^\/api\/sessions\/[^/]+\/github-account$/, '/api/sessions/s-1/github-account'],
    // The canonical Conv read; its session id is the `?id=` query value.
    [/^\/api\/session\/messages$/, '/api/session/messages'],
    [/^\/api\/session\/prompts$/, '/api/session/prompts'],
    // The three OWNER grant-card calls for a BOX-owned EM — the hub forwards them to the machine that owns the
    // session named in the `?session=` query value, and mints `x-ctm-owner-assert` for a caller its
    // own ownerAuthOf accepts. The box's own ownerAuthOf gate still decides, so the row is a
    // peer-control reach row like every other member, not a permission of its own.
    [/^\/api\/programs\/grants\/pending$/, '/api/programs/grants/pending'],
    [/^\/api\/programs\/grants\/[^/]+\/card$/, '/api/programs/grants/g_1/card'],
    // The two decisions are two members (the table spells an alternation out; see the member comment
    // in lib/remote-session-forward.js) — one sample per member, as the sampler requires.
    [/^\/api\/programs\/grants\/[^/]+\/approve$/, '/api/programs/grants/g_1/approve'],
    [/^\/api\/programs\/grants\/[^/]+\/deny$/, '/api/programs/grants/g_1/deny'],
  ].map(([pattern, samplePath]) => [pattern.source, samplePath]));

  const peer = authFor(relayPeerRequest());
  assert.equal(peer.authenticated, true, 'the peer bearer authenticates');
  assert.equal(peer.source, 'sync-peer-token');

  const unflagged = [];
  const unproven = [];
  for (const [method, pattern] of FORWARDED_SESSION_ROUTES) {
    const samplePath = SAMPLE_PATH_BY_SOURCE.get(pattern.source);
    assert.ok(samplePath,
      `${method} ${pattern.source} has no sample path in the table — add one (this member is new)`);
    assert.equal(pattern.test(samplePath), true, `${method} ${pattern.source} must match ${samplePath}`);

    const rule = getHttpAuthRule(method, samplePath);
    assert.ok(rule, `${method} ${samplePath} must resolve to an HTTP auth rule row`);
    if (rule.peerControl !== true) unflagged.push(`${method} ${samplePath}`);

    // The pairing is proven against the REAL peer identity, not just the flag bit: the peer bearer
    // reaches the row with step-up enforced.
    if (authorize(peer, rule, { enforceStepUp: true }).ok !== true) unproven.push(`${method} ${samplePath}`);
  }
  assert.deepEqual(unflagged, [],
    'every forwarded route must resolve to a peerControl row, or the box answers insufficient_scope');
  assert.deepEqual(unproven, [],
    'the peer bearer must reach every forwarded route with step-up enforced');

  // An earlier change pinned `GET /api/sessions/:id/native-subagents/:key/messages` UNFLAGGED as a
  // negative proof; a later one FLIPPED it (the row now carries peerControl) and joins the member set, so the
  // loop above pairs it — the positive shape replaces the old negative assertion. The row is asserted
  // here by identity rather than through the sample table, so the flip is visible in the diff.
  const flippedPath = '/api/sessions/s-1/native-subagents/claude:abc/messages';
  const flippedRule = getHttpAuthRule('GET', flippedPath);
  assert.ok(flippedRule, `GET ${flippedPath} must have a rule row`);
  assert.equal(flippedRule.peerControl, true,
    `GET ${flippedPath} now carries peerControl (it was once pinned unflagged, then flipped)`);
  assert.equal(authorize(peer, flippedRule, { enforceStepUp: true }).ok, true,
    `GET ${flippedPath} must be reachable for the peer bearer with step-up enforced`);

  // The retire call is a COLLECTION route, not a per-session one — its ids arrive in the BODY,
  // so it is deliberately NOT a FORWARDED_SESSION_ROUTES member (lib/remote-session-forward.js can
  // only see the pathname). lib/api/sessions.js forwards it body-keyed instead. Its box row must still
  // be flagged, and the peer bearer must reach it with step-up enforced.
  assert.equal(FORWARDED_SESSION_ROUTES.some(([, pattern]) => pattern.test('/api/sessions/workers/retire')), false,
    'POST /api/sessions/workers/retire is forwarded body-keyed, never as a pathname member');
  const retireRule = getHttpAuthRule('POST', '/api/sessions/workers/retire');
  assert.ok(retireRule, 'POST /api/sessions/workers/retire must have a rule row');
  assert.equal(retireRule.peerControl, true, 'the retire box row must carry peerControl');
  assert.equal(authorize(peer, retireRule, { enforceStepUp: true }).ok, true,
    'the peer bearer must reach the retire row with step-up enforced');
});
// The review sibling of the forwarded-route pairing test above.
// lib/review-owner-route.js's REVIEW_ROUTE_TABLE is the CLOSED set of review keys the hub forwards
// VERBATIM to the box that owns the target, so every 'forward' and 'scope-routed' row must resolve on
// the box to a peerControl HTTP rule OF THE SAME METHOD (lib/auth-rules.js) — otherwise a
// forwarded review read dies as 403 `insufficient_scope` (the same incident class). The test
// iterates the table itself and fails NAMING the method + pattern of any member added without a row.
test('review-route pairing: every forward/scope-routed review row resolves on the box to a peerControl rule of the same method', () => {
  const { REVIEW_ROUTE_TABLE } = require('../lib/review-owner-route');
  assert.ok(Array.isArray(REVIEW_ROUTE_TABLE), 'REVIEW_ROUTE_TABLE must be exported as an array');
  assert.ok(REVIEW_ROUTE_TABLE.length > 0, 'REVIEW_ROUTE_TABLE must not be empty');

  // One concrete sample path per forwarded row, keyed by the row's regex source — so the lookup
  // tracks the live pattern, never a hard-coded list, and a row with no entry here fails the
  // test naming `method + ' ' + pattern.source`.
  const SAMPLE_PATH_BY_SOURCE = new Map([
    [/^\/api\/reviews\/documents$/, '/api/reviews/documents'],
    [/^\/api\/reviews\/document$/, '/api/reviews/document'],
    [/^\/api\/reviews\/document-review$/, '/api/reviews/document-review'],
    [/^\/api\/reviews\/diff$/, '/api/reviews/diff'],
    [/^\/api\/reviews\/verify-commits$/, '/api/reviews/verify-commits'],
    [/^\/api\/reviews\/diff-stat$/, '/api/reviews/diff-stat'],
    [/^\/api\/reviews\/base-info$/, '/api/reviews/base-info'],
    [/^\/api\/reviews\/file-lines$/, '/api/reviews/file-lines'],
    [/^\/api\/reviews\/file-resolve$/, '/api/reviews/file-resolve'],
    [/^\/api\/reviews\/(?:file-raw|text)$/, '/api/reviews/file-raw'],
    [/^\/api\/reviews\/source$/, '/api/reviews/source'],
    [/^\/api\/reviews\/commits$/, '/api/reviews/commits'],
    [/^\/api\/reviews\/commit-log$/, '/api/reviews/commit-log'],
    [/^\/api\/reviews\/branch$/, '/api/reviews/branch'],
    [/^\/api\/reviews\/tracked-projects$/, '/api/reviews/tracked-projects'],
    [/^\/api\/reviews\/file$/, '/api/reviews/file'],
    [/^\/api\/reviews\/tree$/, '/api/reviews/tree'],
    [/^\/api\/reviews$/, '/api/reviews'],
    [/^\/api\/reviews\/\d+$/, '/api/reviews/7'],
    [/^\/api\/reviews\/\d+\/comments$/, '/api/reviews/7/comments'],
    [/^\/api\/review-comments\/\d+$/, '/api/review-comments/7'],
    [/^\/api\/reviews\/\d+\/compose$/, '/api/reviews/7/compose'],
    [/^\/api\/reviews\/refresh$/, '/api/reviews/refresh'],
    // The box-side plan call the hub makes before it renders a remote preview shell.
    [/^\/api\/reviews\/file-preview-scope$/, '/api/reviews/file-preview-scope'],
    // scope-routed: the per-scope resource path is forwarded byte-for-byte; only the 32-hex
    // scope id form is a route key.
    [/^\/api\/reviews\/file-preview-resource\/[a-f0-9]{32}\/.+$/, `/api/reviews/file-preview-resource/${'0'.repeat(32)}/style.css`],
  ].map(([pattern, samplePath]) => [pattern.source, samplePath]));

  const peer = authFor(relayPeerRequest());
  assert.equal(peer.authenticated, true, 'the peer bearer authenticates');
  assert.equal(peer.source, 'sync-peer-token');

  const forwardedRows = REVIEW_ROUTE_TABLE.filter(([, , cls]) => cls === 'forward' || cls === 'scope-routed');
  assert.ok(forwardedRows.length > 0, 'the review table must have forwarded rows to pair');

  const unflagged = [];
  const unproven = [];
  const wrongMethod = [];
  for (const [method, pattern] of forwardedRows) {
    const samplePath = SAMPLE_PATH_BY_SOURCE.get(pattern.source);
    assert.ok(samplePath,
      `${method} ${pattern.source} has no sample path in the table — add one (this row is new)`);
    assert.equal(pattern.test(samplePath), true, `${method} ${pattern.source} must match ${samplePath}`);

    const rule = getHttpAuthRule(method, samplePath);
    assert.ok(rule, `${method} ${samplePath} must resolve to an HTTP auth rule row`);
    if (rule.method !== method) wrongMethod.push(`${method} ${samplePath} → rule ${rule.method}`);
    if (rule.peerControl !== true) unflagged.push(`${method} ${samplePath}`);

    // Proven against the REAL peer identity, not just the flag bit: the peer bearer reaches the row
    // with step-up enforced.
    if (authorize(peer, rule, { enforceStepUp: true }).ok !== true) unproven.push(`${method} ${samplePath}`);
  }
  assert.deepEqual(unflagged, [],
    'every forwarded review row must resolve to a peerControl row, or the box answers insufficient_scope');
  assert.deepEqual(wrongMethod, [], 'the box row must carry the SAME method as the forwarded key');
  assert.deepEqual(unproven, [],
    'the peer bearer must reach every forwarded review row with step-up enforced');

  // The hub-shell split ships ONE new box route. It is not in REVIEW_ROUTE_TABLE
  // (the hub, not the box, is the shell owner) but it IS forwarded, so its rule row must already be
  // flagged — asserted by identity here so the pairing is visible rather than implied.
  const scopePath = '/api/reviews/file-preview-scope';
  const scopeRule = getHttpAuthRule('GET', scopePath);
  assert.ok(scopeRule, `GET ${scopePath} must have a rule row`);
  assert.equal(scopeRule.method, 'GET');
  assert.equal(scopeRule.peerControl, true, `GET ${scopePath} is forwarded by the hub, so its row must be flagged`);
  assert.equal(authorize(peer, scopeRule, { enforceStepUp: true }).ok, true,
    `the peer bearer must reach GET ${scopePath} with step-up enforced`);

  // …and the two keys that are deliberately NOT forwarded stay unpaired: POST reveal runs on
  // the machine the user is looking at, POST sources mutates this instance's own repo roots. They fall
  // through the review rows to the ordinary review catch-alls (lib/auth-rules.js:775-776), which carry no
  // peerControl — so a relayed peer is refused rather than silently reaching a local handler.
  for (const [method, pathname] of [['POST', '/api/reviews/reveal'], ['POST', '/api/reviews/sources']]) {
    const row = REVIEW_ROUTE_TABLE.find(([m, pattern]) => m === method && pattern.test(pathname));
    assert.ok(row, `${method} ${pathname} must still be a classified review route`);
    const rule = getHttpAuthRule(method, pathname);
    assert.ok(rule, `${method} ${pathname} must resolve to the ordinary review catch-all`);
    assert.notEqual(rule.peerControl, true, `${method} ${pathname} is not forwarded, so its row must stay unflagged`);
  }

  // The hub-shell rows are likewise NOT forwarded by the hub (it forwards file-preview-scope and
  // renders the shell locally), so they too must not claim a peerControl row.
  for (const [, pattern] of REVIEW_ROUTE_TABLE.filter(([, , cls]) => cls === 'hub-shell')) {
    const samplePath = pattern.source.includes('file-preview') && !pattern.source.includes('serve-html')
      ? '/api/reviews/file-preview' : '/api/reviews/serve-html';
    const rule = getHttpAuthRule('GET', samplePath);
    assert.ok(rule, `GET ${samplePath} must resolve to the ordinary review catch-all`);
    assert.notEqual(rule.peerControl, true, `GET ${samplePath} is hub-shell, not forwarded`);
  }
});
// Each of the three GETs resolves to a rule with the plain read tuple for a box-owned read.
test('box history reads: each resolves to a read/no-mutation/no-step-up peerControl row', () => {
  for (const pathname of BOX_HISTORY_READ_PATHS) {
    const rule = getHttpAuthRule('GET', pathname);
    assert.ok(rule, `GET ${pathname} must have a rule row (it once had none)`);
    assert.equal(rule.scope, 'read', `GET ${pathname} scope`);
    assert.equal(rule.mutation, false, `GET ${pathname} mutation`);
    assert.equal(rule.stepUp, 'never', `GET ${pathname} step-up`);
    assert.equal(!!rule.peerControl, true, `GET ${pathname} must carry peerControl`);
  }
});
// The peer-control identity reaches the three rows with step-up enforced, and the flag does not
// spill onto the two neighbouring non-peer `/api/session/*` rows the hub must NOT be able to read or
// truncate with the peer bearer.
test('box history reads: the peer bearer is authorized on the three, refused on export/truncate', () => {
  const peer = authFor(relayPeerRequest());
  assert.equal(peer.authenticated, true, 'the peer bearer authenticates');
  assert.equal(peer.source, 'sync-peer-token');
  for (const pathname of BOX_HISTORY_READ_PATHS) {
    assert.equal(authorize(peer, getHttpAuthRule('GET', pathname), { enforceStepUp: true }).ok, true,
      `GET ${pathname} must be reachable for the peer bearer`);
  }
  // Neighbours on the same prefix stay refused: `export` is an unflagged read row, and `truncate` is
  // the POST catch-all (admin + step-up) — neither declares peerControl.
  for (const [method, pathname] of [['GET', '/api/session/export'], ['POST', '/api/session/truncate']]) {
    const rule = getHttpAuthRule(method, pathname);
    assert.ok(rule, `${method} ${pathname} must have a rule row`);
    assert.equal(!!rule.peerControl, false, `${method} ${pathname} must not be flagged`);
    const denied = authorize(peer, rule, { enforceStepUp: true });
    assert.equal(denied.ok, false, `${method} ${pathname} must be refused for the peer bearer`);
    assert.equal(denied.code, 'insufficient_scope', `${method} ${pathname}`);
  }
});
// The new row is anchored — a deeper path under a session, or the PLURAL `/api/sessions/` form,
// must not be answered by it (the plural prefix belongs to the other /api/sessions/* rows).
test('box history reads: the new row does not match deeper or plural paths', () => {
  const newRow = getHttpAuthRule('GET', '/api/session/x/history-window');
  assert.ok(newRow, 'the anchor row must exist to compare against');
  for (const pathname of ['/api/session/x/history-window/extra', '/api/sessions/x/history-window']) {
    const rule = getHttpAuthRule('GET', pathname);
    assert.notEqual(rule, newRow, `GET ${pathname} must not resolve to the new box-history row`);
    assert.equal(!!(rule && rule.peerControl), false, `GET ${pathname} must not be peerControl`);
  }
});
test('the peer bearer reaches the two session-memory reads and not the health read', () => {
  const peer = authFor(relayPeerRequest());
  assert.equal(peer.authenticated, true, 'the peer bearer authenticates the forwarded read');
  for (const pathname of SESSION_MEMORY_PEER_PATHS) {
    const rule = getHttpAuthRule('GET', pathname);
    assert.equal(rule.scope, 'read', `GET ${pathname} scope`);
    assert.equal(rule.mutation, false, `GET ${pathname} mutation`);
    assert.equal(rule.stepUp, 'never', `GET ${pathname} step-up`);
    assert.equal(rule.peerControl, true, `GET ${pathname} must admit the peer bearer`);
    // A machine credential cannot run a passkey ceremony: the row must pass with step-up enforced.
    assert.equal(authorize(peer, rule, { enforceStepUp: true }).ok, true, `GET ${pathname}`);
  }
  // The split: the health row keeps its tuple and stays out of the peer's reach.
  const healthRule = getHttpAuthRule('GET', '/api/ctm/session-memory/health');
  assert.equal(healthRule.scope, 'read');
  assert.equal(healthRule.stepUp, 'never');
  assert.equal(!!healthRule.peerControl, false, 'health must NOT be peerControl');
  const denied = authorize(peer, healthRule, { enforceStepUp: true });
  assert.equal(denied.ok, false);
  assert.equal(denied.code, 'insufficient_scope');
  // No bearer ⇒ never authenticated (the route answers 401), on either row. The relay shape is the
  // real pipeline: loopback socket + forwarding markers, and no peer token.
  const anonymous = authFor(request({ remoteAddress: '127.0.0.1', headers: RELAY_MARKERS }));
  assert.equal(anonymous.authenticated, false, 'a relayed request with no bearer is not authenticated');
  for (const pathname of [...SESSION_MEMORY_PEER_PATHS, '/api/ctm/session-memory/health']) {
    assert.equal(authorize(anonymous, getHttpAuthRule('GET', pathname)).code, 'unauthorized', `GET ${pathname}`);
  }
  // The flag is not a wildcard: a plain read-scoped remote principal sees the same read rows it
  // always did (it always could read them) — peerControl adds reach, it removes none.
  for (const pathname of SESSION_MEMORY_PEER_PATHS) {
    assert.equal(authorize(readRemote, getHttpAuthRule('GET', pathname), { enforceStepUp: true }).ok, true,
      `GET ${pathname} for the ordinary read principal`);
  }
});
// And the anchored negative: a deeper or neighbouring session-memory path is not answered by the
// flagged regex (which is anchored with `$`).
test('the peerControl row is anchored — deeper session-memory paths stay unflagged', () => {
  for (const pathname of [
    '/api/ctm/session-memory/context/extra',
    '/api/ctm/session-memory/search/extra',
    '/api/ctm/session-memory/context-pack',
  ]) {
    const rule = getHttpAuthRule('GET', pathname);
    assert.equal(!!(rule && rule.peerControl), false, `GET ${pathname} must not be peerControl`);
  }
});
