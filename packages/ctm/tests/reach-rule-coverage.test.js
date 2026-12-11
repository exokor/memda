'use strict';

// @test-inputs: ../lib/auth-rules.js ../lib/remote-machine-proxy.js ../lib/remote-session-forward.js ../lib/remote-machine-link.js ../lib/api/plugin-parity.js ../lib/auth-rules/ ../lib/remote-machine-link/

// Rule-table completeness — the meta-test that keeps
// the reach allow-list from drifting.
//
//   * every entry of PROXIED_ROUTES, FORWARDED_SESSION_ROUTES and RELAY_TYPES (plus `list` and
//     `create`, the two WS types the relay keys by session) resolves through getHttpAuthRule /
//     getWsAuthRule to a rule row carrying `reach: 'read' | 'drive'`, or is listed in REACH_NEVER
//     with a reason;
//   * REACH_NEVER rows are never tagged (`never` is a refusal, not a grant)
//   * the only tagged rules NOT reachable from those tables are the ones listed below, explicitly:
//     the lifecycle/fleet rows and the one new reach-facing route.
//
// Two failure modes this is written to catch: someone adds a forwarded
// route without classifying it (first assertion → red), and someone tags an unrelated route, e.g.
// /api/settings (last assertion → red).
//
// All three tables ARE exported (no module source is read as text here), so this file stays a real
// test of the live tables rather than a snapshot of their spelling.

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { getHttpAuthRule, getWsAuthRule, REACH_NEVER, HTTP_AUTH_RULES, WS_AUTH_RULES } = require('../lib/auth-rules');
const { PROXIED_ROUTES } = require('../lib/remote-machine-proxy');
const { FORWARDED_SESSION_ROUTES } = require('../lib/remote-session-forward');
const { RELAY_TYPES } = require('../lib/remote-machine-link');
// The never-rows the plugin-parity routes own. Read
// from the module that registers them, so the coverage list cannot drift from the rows it checks.
const { PLUGIN_PARITY_NEVER_ROWS } = require('../lib/api/plugin-parity');

// The Memda HTTP protocol root: a stable route prefix, not a repository path. Composed from here so
// no test literal spells it as a directory (the oss export re-spells this tree's layout).
const MEMDA_API = '/api/memda';

const TAG_VALUES = new Set(['read', 'drive']);
const isTagged = (rule) => !!rule && TAG_VALUES.has(rule.reach);
const describeHttp = (rule) => `${rule.method} ${rule.path instanceof RegExp ? rule.path.source : rule.path}`;

/** The concrete path a PROXIED_ROUTES key names (the `:id` / `:scope` spellings the box forwards). */
function concretePath(rawPath) {
  return String(rawPath).replace(/:id/g, 'abc').replace(/:scope/g, 'scope1');
}

/**
 * A concrete pathname for a FORWARDED_SESSION_ROUTES pattern. The result is checked against the
 * pattern itself before it is used, so a sampler that stopped working fails loudly here instead of
 * silently resolving to some other rule row.
 */
function samplePath(pattern) {
  const sample = pattern.source
    .replace(/\\\//g, '/')
    .replace(/^\^/, '')
    .replace(/\$$/, '')
    .replace(/\[\^\/\]\+/g, 'abc')
    .replace(/\[[^\]]*\]\+/g, 'abc');
  assert.equal(pattern.test(sample), true, `sampler produced a matching path: ${sample}`);
  return sample;
}

/**
 * The tagged rows that NO forwarded/proxied table entry resolves to.
 * Every one of them is a route a reach link legitimately needs — the six lifecycle/fleet forwarders
 * in lib/remote-machine-catalog.js plus the new reach probe.
 */
const TAGGED_OUTSIDE_TABLES = [
  { method: 'POST', path: '/api/owner-asks/decide', why: 'lib/owner-asks-decide.js dials the owning machine; no session-scoped forwarded/proxied table entry carries it' },
  { method: 'GET', path: '/api/reach/hello', why: 'the one reach-facing probe' },
  { method: 'POST', path: '/api/sessions/abc/park', why: 'forwardLifecycleRequest (park|wake|revive|pin, one row)' },
  { method: 'POST', path: '/api/sessions/abc/wake', why: 'forwardLifecycleRequest' },
  { method: 'POST', path: '/api/sessions/abc/revive', why: 'forwardLifecycleRequest' },
  { method: 'POST', path: '/api/sessions/abc/pin', why: 'forwardLifecycleRequest' },
  { method: 'POST', path: '/api/sessions/workers/retire', why: 'forwardWorkersRetireRequest' },
  { method: 'POST', path: '/api/sessions/rename', why: 'forwardSessionTitleWrite' },
  { method: 'POST', path: '/api/session/star', why: 'forwardSessionTitleWrite' },
  { method: 'GET', path: '/api/conversations', why: 'fleet leg (the list; :id is in PROXIED_ROUTES)' },
  // The fleet leg. Today this resolves to NO rule row at all (recorded in the coverage report): a
  // request with no row is refused for a non-loopback caller (403 auth_rule_missing), so it is
  // CLOSED rather than open. It is listed here so that the row the fleet leg adds does not come back red.
  { method: 'GET', path: '/api/sessions/standup/search', why: 'fleet leg (no rule row exists yet)' },
  { method: 'POST', path: '/api/remote/messages', why: 'lib/phone-owner-route.js forwards the phone envelope to its owner' },
  { method: 'GET', path: '/api/remote/submissions', why: 'lib/phone-owner-route.js forwards the status read to its owner' },
  // Session groups: same class as /api/sessions/rename.
  // The group API is served from THIS process (lib/api/session-groups.js) and never forwarded over
  // peer-control HTTP — a request naming another machine is not forwarded — but it keeps the
  // `reach` tag so a phone/remote browser may manage groups exactly as it may rename. The rows are
  // therefore tagged while no forwarded/proxied table entry resolves to them.
  { method: 'GET', path: '/api/session-groups', why: 'the read the client re-fetches on the group broadcast; reach-tagged, not forwarded' },
  { method: 'POST', path: '/api/session-groups', why: 'create; reach-tagged, not forwarded' },
  { method: 'POST', path: '/api/session-groups/leave', why: 'leave; reach-tagged, not forwarded' },
  { method: 'PUT', path: '/api/session-groups/abc', why: 'rename/update; reach-tagged, not forwarded' },
  { method: 'DELETE', path: '/api/session-groups/abc', why: 'delete; reach-tagged, not forwarded' },
  { method: 'POST', path: '/api/session-groups/abc/members', why: 'add/remove members; reach-tagged, not forwarded' },
  { method: 'POST', path: '/api/session-groups/abc/close', why: 'close kills members; admin+step-up, reach-tagged (same class as POST /api/sessions/cleanup/close), not forwarded' },
  // The TWO
  // hub-LOCAL grant-queue rows (lib/api/programs/grant-queue-routes.js over lib/grant-decision-queue.js;
  // registered in lib/api/programs/init/01.js). They are DELIBERATELY not forwarded — a machine that is
  // down cannot answer, so the queue lives on the hub — but they keep the reach tag so the paired phone
  // may queue a decision and poll the queued list exactly as it polls GET /api/programs/grants/pending.
  // No `peerControl`: no box is ever dialled for these two.
  { method: 'POST', path: '/api/programs/grants/g_1/queue', why: 'the owner queues an approve/deny while the owning machine is restarting; reach-tagged `drive` (the phone grant surface), never forwarded' },
  { method: 'GET', path: '/api/programs/grants/queued', why: 'the queued-decision read the hub browser/phone polls; reach-tagged `read`, never forwarded' },
];

/**
 * The WS types that are legitimately reach-tagged outside RELAY_TYPES.
 *   `ping`        — a read-only viewer's keepalive must not be refused while its render traffic is
 *                   admitted (see the note in the last test).
 * `client-info` — B's hub-link handshake reply: lib/remote-machine-link.js `_onHello` answers H's
 * `hello` with this frame on a reach leg, and H's protocol gate drops a terminal
 * frame that arrives before a compatible client-info.
 */
const TAGGED_WS_OUTSIDE_TABLES = ['ping', 'client-info', 'owner-presence', 'relay-recycle', 'relay-prewarm', 'relay-held-discard']; // owner-presence: a trusted box's presence frame on its peer-control socket, read class like ping; // relay-recycle: hub-local re-dial of the asking page's own viewer link, read class like ping; // relay-held-discard: hub-local discard of ONE session's held keys, never forwarded to a box, read class like ping

/**
 * The two
 * CTM session GitHub SELECTOR rows. Both are REFUSALS for a reach link (neither carries a `reach`
 * tag), which is why they are listed here rather than tagged.
 *
 *   * the POST is a FORWARDED_SESSION_ROUTES member — the hub forwards a MIRROR session's selector
 *     to the box that OWNS that session (a paired machine credential, `peerControl`, not a link);
 *     its REACH_NEVER spelling is tied to the live regex below, never restated as free text;
 *   * the GET is a plain hub-local read of a LOCAL execution context (a CTM/provider id this
 *     process resolved itself) with no peer leg at all.
 */
const SESSION_SELECTOR_NEVER_ROWS = Object.freeze([
  {
    key: 'GET /api/session/prompts',
    method: 'GET',
    pathname: '/api/session/prompts',
    pattern: /^\/api\/session\/prompts$/,
    why: "the phone's prompt history for a MIRROR session is forwarded over the peer bearer; a shared reach link may not read it",
  },
  {
    key: 'GET /api/sessions/github-account',
    method: 'GET',
    pathname: '/api/sessions/github-account',
    pattern: null,
    why: 'the binding read names a LOCAL execution context; a shared link may not read it',
  },
  {
    key: 'POST /api/sessions/:id/github-account',
    method: 'POST',
    pathname: '/api/sessions/abc/github-account',
    pattern: /^\/api\/sessions\/[^/]+\/github-account$/,
    why: "records a session's account selection for its next spawn; a shared link may not write it",
  },
]);

/** The session-selector never-row a FORWARDED_SESSION_ROUTES member belongs to, by regex identity. */
function sessionSelectorNeverFor(method, pattern) {
  return SESSION_SELECTOR_NEVER_ROWS.find(
    (row) => row.pattern && row.method === method && row.pattern.source === pattern.source,
  ) || null;
}

// ---------------------------------------------------------------------------------------------

test('every PROXIED_ROUTES entry is reach-tagged or a documented never-row', () => {
  assert.ok(PROXIED_ROUTES.length >= 20, `fixture: the proxied table is present (${PROXIED_ROUTES.length})`);
  for (const key of PROXIED_ROUTES) {
    const [method, rawPath] = key.split(' ');
    const rule = getHttpAuthRule(method, concretePath(rawPath));
    const never = REACH_NEVER[key];
    assert.ok(isTagged(rule) || !!never,
      `${key} must resolve to a reach-tagged row${rule ? ` (got reach=${rule.reach})` : ' — no rule row at all'}`);
    if (never) {
      assert.equal(isTagged(rule), false, `${key} is a never-row, so it must NOT be tagged`);
      assert.equal(typeof never, 'string', `${key}'s REACH_NEVER reason is a string`);
      assert.ok(never.length > 10, `${key}'s reason explains the refusal: ${never}`);
    }
  }
});

test('REACH_NEVER names exactly the never-rows, every one a real route', () => {
  // The five never-rows, then the eight GitHub rows: the live device-login flow read plus every
  // management POST (adopt, connect, bindings, cancel, reconnect, check, disconnect). They alter
  // THIS machine's global GitHub account configuration — or carry a credential-bearing login — so a
  // shared reach link may not touch them; the only GitHub row it may read is the account LIST below.
  // The list also names the two CTM session SELECTOR rows: the POST forwards to the box that
  // OWNS a mirror session over the peer bearer, the GET is a hub-local read of an execution context
  // this process resolved — neither is a link's to make, so both are refusals.
  //
  // The list also names the three plugin-parity WRITES (the expected
  // set, its adopt seed, and fix) — owner configuration, never a link's. They are DECLARED in
  // lib/api/plugin-parity.js (`PLUGIN_PARITY_NEVER_ROWS`) and spread in below, so this list and the
  // rows the module registers cannot drift apart.
  assert.deepEqual(Object.keys(REACH_NEVER).sort(), [
    'DELETE /api/models/delegate-prefs/:scope',
    'GET /api/session/prompts',
    'GET /api/sessions/github-account',
    `GET ${MEMDA_API}/github/flows/:id`,
    // The four
    // access-methods WRITES cross the peer leg (all four are PROXIED_ROUTES rows) but a shared reach
    // link must never flip a box's outbound-only switch, relays or ssh forwards, so they carry no
    // `reach` tag and are listed here like the machine-self write beside them.
    'POST /api/access-methods/apply',
    'POST /api/access-methods/confirm',
    'POST /api/access-methods/preview',
    'POST /api/access-methods/rollback',
    'POST /api/machine-self',
    'POST /api/providers/:id/login',
    'POST /api/providers/:id/login/code',
    'POST /api/sessions/:id/github-account',
    `POST ${MEMDA_API}/github/accounts/:id/check`,
    `POST ${MEMDA_API}/github/accounts/:id/disconnect`,
    `POST ${MEMDA_API}/github/accounts/:id/reconnect`,
    `POST ${MEMDA_API}/github/accounts/adopt`,
    `POST ${MEMDA_API}/github/accounts/connect`,
    `POST ${MEMDA_API}/github/bindings`,
    `POST ${MEMDA_API}/github/flows/:id/cancel`,
    'PUT /api/models/delegate-prefs',
    'PUT /api/models/lead-default',
    'PUT /api/pool/config/:key/override',
    'DELETE /api/pool/config/:key/override',
    // The plugin-parity writes (the declared source, never restated here).
    ...PLUGIN_PARITY_NEVER_ROWS.map((row) => row.key),
  ].sort(), 'the five base never-rows, the eight GitHub never-rows, the two session selector never-rows, the two pool-config override never-rows, the lead-default write and the three plugin-parity writes');
  // Every never-row names a REAL route: one of the proxied set, one of the two session-selector rows
  // below, or one of the plugin-parity rows lib/api/plugin-parity.js declares. A row that
  // resolves to nothing would be a permanent exemption, not a refusal.
  const declared = new Set([
    ...PROXIED_ROUTES,
    ...SESSION_SELECTOR_NEVER_ROWS.map((row) => row.key),
    ...PLUGIN_PARITY_NEVER_ROWS.map((row) => row.key),
  ]);
  for (const key of Object.keys(REACH_NEVER)) {
    assert.ok(declared.has(key), `${key} is a real proxied, session-selector or plugin-parity route`);
  }
  // ...and the other direction: every declared plugin-parity row really IS a REACH_NEVER key, so the
  // declared source cannot be used to wave a future reach tag through.
  for (const row of PLUGIN_PARITY_NEVER_ROWS) {
    assert.equal(typeof REACH_NEVER[row.key], 'string', `${row.key} is a REACH_NEVER row`);
    assert.ok(REACH_NEVER[row.key].length > 10, `${row.key}'s reason explains the refusal`);
    const rule = getHttpAuthRule(row.method, row.path);
    assert.ok(rule, `${row.method} ${row.path} must have a rule row`);
    assert.equal(isTagged(rule), false, `${row.key} is a never-row, so it must NOT be tagged`);
  }
  // The one GitHub row a reach link legitimately reads is the plain account metadata list; every
  // management row above is a refusal, proved untagged by the loop in the previous test.
  assert.equal(getHttpAuthRule('GET', `${MEMDA_API}/github/accounts`).reach, 'read');
  // The two rows really are refusals: untagged, reachable by the paired-machine peer bearer
  // for the POST (a machine credential), and each FORWARDED member's spelling tied to its live row.
  for (const row of SESSION_SELECTOR_NEVER_ROWS) {
    const rule = getHttpAuthRule(row.method, row.pathname);
    assert.ok(rule, `${row.method} ${row.pathname} must have a rule row`);
    assert.equal(isTagged(rule), false, `${row.key} is a never-row, so it must NOT be tagged`);
    assert.equal(typeof REACH_NEVER[row.key], 'string', `${row.key}'s REACH_NEVER reason is a string`);
    assert.ok(REACH_NEVER[row.key].length > 10, `${row.key}'s reason explains the refusal`);
    if (row.pattern) {
      assert.equal(row.pattern.test(row.pathname), true, `${row.key}'s sample path matches its live pattern`);
      assert.equal(rule.peerControl, true, `${row.key} admits the paired-machine bearer`);
    }
  }
});

test('every FORWARDED_SESSION_ROUTES entry resolves to a reach-tagged row or a documented never-row', () => {
  assert.equal(FORWARDED_SESSION_ROUTES.length, 29, 'fixture: the forwarded table is present (+ low-connectivity queue-send)');
  for (const [method, pattern] of FORWARDED_SESSION_ROUTES) {
    const pathname = samplePath(pattern);
    const rule = getHttpAuthRule(method, pathname);
    assert.ok(rule, `${method} ${pathname} must resolve to a rule row`);
    if (isTagged(rule)) continue;
    // An UNTAGGED forwarded member is legal only when it is a documented REACH_NEVER row — the
    // route is still forwarded over the peer bearer, but a shared reach link may never touch it.
    const never = sessionSelectorNeverFor(method, pattern);
    assert.ok(never, `${method} ${pathname} must be reach-tagged or listed in REACH_NEVER via a session-selector row`);
    assert.equal(never.pathname, pathname, `${never.key}'s sample path is the one checked here`);
    assert.equal(rule.peerControl, true, `${method} ${pathname} admits the paired-machine bearer`);
  }
});

test('every RELAY_TYPES entry (plus list and create) resolves to a reach-tagged WS row', () => {
  assert.ok(RELAY_TYPES.size >= 20, `fixture: the relay table is present (${RELAY_TYPES.size})`);
  for (const type of [...RELAY_TYPES, 'list', 'create']) {
    const rule = getWsAuthRule(type);
    assert.ok(isTagged(rule),
      `WS ${type} must resolve to a reach-tagged row${rule ? ` (got reach=${rule.reach})` : ' — no rule row at all'}`);
  }
});

test('the only tagged rules outside those tables are the ones listed here, one by one', () => {
  // Every rule row the three tables can reach, by identity.
  const reachable = new Set();
  for (const key of PROXIED_ROUTES) {
    const [method, rawPath] = key.split(' ');
    const rule = getHttpAuthRule(method, concretePath(rawPath));
    if (rule) reachable.add(rule);
  }
  for (const [method, pattern] of FORWARDED_SESSION_ROUTES) {
    const rule = getHttpAuthRule(method, samplePath(pattern));
    if (rule) reachable.add(rule);
  }

  // The exception list must not rot: each entry resolves to a TAGGED row today (or to no row at
  // all, which is the fleet-leg gap recorded above).
  const exceptionRows = new Set();
  for (const entry of TAGGED_OUTSIDE_TABLES) {
    const rule = getHttpAuthRule(entry.method, entry.path);
    if (!rule) continue;
    assert.equal(isTagged(rule), true, `exception ${entry.method} ${entry.path} is really tagged (${entry.why})`);
    exceptionRows.add(rule);
  }

  const outside = HTTP_AUTH_RULES.filter((rule) => isTagged(rule) && !reachable.has(rule) && !exceptionRows.has(rule));
  assert.deepEqual(outside.map(describeHttp), [],
    'a tagged row that no table entry reaches must be listed in TAGGED_OUTSIDE_TABLES');

  // ...and the other direction: an unrelated tag is red.
  const taggedCount = HTTP_AUTH_RULES.filter(isTagged).length;
  const expectedCount = new Set([...reachable, ...exceptionRows].filter(isTagged)).size;
  assert.equal(taggedCount, expectedCount, 'no tagged row is unreachable from the tables + the exception list');
});

test('the only tagged WS rows outside RELAY_TYPES + list/create are the documented ones', () => {
  const tableTypes = new Set([...RELAY_TYPES, 'list', 'create']);
  const outside = Object.keys(WS_AUTH_RULES).filter((type) => isTagged(WS_AUTH_RULES[type]) && !tableTypes.has(type));
  assert.deepEqual(outside.sort(), [...TAGGED_WS_OUTSIDE_TABLES].sort());
  // The `ping` tag is a deliberate deviation from "the only tagged rule outside those
  // tables is GET /api/reach/hello": the WS `ping` row is tagged read so a read-only viewer's
  // keepalive is not refused while the rest of its render traffic is admitted.
  for (const type of TAGGED_WS_OUTSIDE_TABLES) assert.equal(WS_AUTH_RULES[type].reach, 'read');
});
