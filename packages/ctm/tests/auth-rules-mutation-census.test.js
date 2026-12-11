'use strict';

// The MUTATION CENSUS for the HTTP auth-rule table.
//
// WHY THIS EXISTS. The HTTP wall runs the browser-origin gate `authorizeRequestOrigin`
// (lib/transport-security.js:494) ONLY for a rule whose `mutation` is true; that gate is what
// refuses a foreign `Origin` (`origin_not_allowed`) and a cross-site `Sec-Fetch-Site`
// (`fetch_site_not_allowed`) — the page-served-by-another-local-origin class. A state-changing
// route ruled `mutation: false` is therefore reachable by such a page with no Origin check at all.
//
// So the invariant this file pins is: EVERY non-GET row (POST / PUT / PATCH / DELETE — the
// methods a browser can be made to send cross-origin) either declares `mutation: true`, or is
// listed in NON_MUTATING_NON_GET with a reviewed one-line reason naming the handler `file:line`
// that shows it writes nothing.
//
// The list is deliberately a REASON TABLE, not a suppression list: it fails on a STALE entry too
// (a key that no longer matches a live non-GET `mutation: false` row — because the row was
// removed, was renamed, or was fixed and now declares `mutation: true`). A stale entry means the
// review is out of date, so it is a failure, exactly like an unreviewed row.
//
// GET rows are OUT OF SCOPE for this task (GET writers are a later change); this file makes
// no claim about them and never touches their `mutation` value.

const test = require('node:test');
const assert = require('node:assert/strict');

const { listHttpAuthRules, getHttpAuthRule } = require('../lib/auth-rules');
const { rateKindForRule, RATE_KIND_DEFAULT } = require('../lib/auth-rate-limit');

// A browser can be made to send these cross-origin (a form POST cannot, but a fetch with a
// non-simple content type can, and every one of these rows is reached by `fetch`).
const NON_GET_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/**
 * Rule key: `METHOD path` for an exact row, `METHOD <regex source>` for a regex row — the same
 * spelling `listHttpAuthRules()` reports (publicRule renders `rule.path.source` for a regex), so a
 * key can never be "re-spelled" into a silent mismatch.
 */
function ruleKey(rule) {
  return `${rule.method} ${rule.path}`;
}

// Every non-GET row whose handler genuinely does NOT change state, with the handler location that
// shows it. "Changes state" = writes a DB row or a file, spawns a process, mints/consumes a
// credential, performs an outbound call whose purpose is an effect, or writes in-memory state a
// later decision reads (lib/transport-security.js:494 gates exactly this class).
const NON_MUTATING_NON_GET = new Map([
  ['POST /api/population/read',
    'Read-through of the shared memory home: a closed READ operation vocabulary, dispatched locally '
    + 'or forwarded to the primary; no DB/file write and no durable state — the only request-path '
    + 'state is the transient in-flight/coalescing counter released before the response settles '
    + '(lib/api/population-read.js:151; lib/population-readthrough.js:1093-1108,1117-1163).'],
  ['POST /api/setup/list-models',
    'Provider catalog read: lists the provider\'s models through the owner (an optional caller-supplied '
    + 'apiKey overrides the stored one); nothing on this machine is written (lib/api/setup.js:161-199).'],
  ['POST /api/sessions/cleanup/preview',
    'Pure preview: computes which sessions WOULD be closed and returns them; the closing route is the '
    + 'separate POST /api/sessions/cleanup/close row (lib/api/session-cleanup.js:90-96; '
    + 'lib/session-cleanup.js:204-330).'],
  ['POST /api/sessions/ai-search',
    'Search read — the legacy POST twin of the reviewed GET search row: builds a result list from the '
    + 'durable DB corpus and writes nothing (server/parts/25-broadcast-analysis.js:17-39; '
    + 'lib/api/session-messages/parts/02-functions.js:7-380).'],
  ['POST /api/ctm/session-memory/context-pack',
    'Context-pack assembly: reads CTM session rows and renders text; the handler owns no write and no '
    + 'mutation action (lib/ctm-session-context-api.js:288-306; '
    + 'ctm-session-context.js:555-620, the Memda session-context module).'],
  ['POST /api/prompts/ai-search',
    'LLM-ranked search over the prompt library: reads the catalog, ranks, returns; no local state is '
    + 'written (api-prompts.js:1382-1441).'],
  ['POST /api/patterns/detect',
    'Detection read: SELECTs prompt_executions and groups the rows in memory; writes nothing '
    + '(api-prompts.js:7711-7716; lib/storage/prompt-harvest.js:619-660).'],
  ['POST /api/prompt-context',
    'Entity/knowledge analysis read: forwards to the local Memda analyzer and falls back to a local '
    + 'regex pass; no CTM state is written (api-prompts.js:7729-7774).'],
]);

// The HIGH rows reviewed for this change: state-changing routes that were ruled
// `mutation: false`, plus (below) the extra rows the full census turned up. Every one of them must
// resolve through the LIVE table with `mutation: true` and its original scope/stepUp/loopbackOnly
// untouched — the mutation flag is the ONLY thing this change makes.
const HIGH_ROWS = [
  // [method, pathname, scope, stepUp, loopbackOnly]
  ['POST', '/api/phone-access/approve', 'admin', 'never', true],
  ['POST', '/api/phone-access/reject', 'admin', 'never', true],
  ['POST', '/api/landing/run', 'write', 'never', true],
  ['POST', '/api/landing/submit', 'write', 'never', true],
  ['POST', '/api/landing/owner-merge', 'write', 'never', true],
  ['POST', '/api/models/agent-versions/auto-update', 'admin', 'never', false],
  ['POST', '/api/best-of/group-1/refresh', 'read', 'never', false],
  ['POST', '/api/sessions/analyze', 'read', 'never', false],
  ['POST', '/api/ctm/conversation/changes/ack', 'read', 'never', false],
  ['POST', '/api/auth/ws-ticket', 'read', 'never', false],
  ['POST', '/api/path-status', 'read', 'never', false],
  ['POST', '/api/diagnostics/client-health', 'read', 'never', false],
  ['POST', '/api/diagnostics/test/pairable-origins', 'write', 'never', true],
  ['DELETE', '/api/diagnostics/test/pairable-origins', 'write', 'never', true],
  // Found by the census walk itself (same class, not in the HIGH list here):
  ['POST', '/api/population/interest', 'read', 'never', false],
  ['POST', '/api/models/agent-versions/check', 'read', 'never', false],
  ['POST', '/api/diagnostics/test/block-main', 'write', 'never', true],
  ['POST', '/api/diagnostics/test/db-owner-wedge', 'write', 'never', true],
];

test('every non-GET auth rule is a mutation or has a reviewed non-mutating reason', () => {
  const offenders = listHttpAuthRules()
    .filter((rule) => NON_GET_METHODS.has(rule.method) && rule.mutation !== true)
    .map((rule) => ruleKey(rule))
    .filter((key) => !NON_MUTATING_NON_GET.has(key))
    .sort();
  assert.deepEqual(
    offenders,
    [],
    'these non-GET rows change state (or were never reviewed) but declare mutation: false, so the '
    + 'Origin / Sec-Fetch-Site gate never runs for them. Set mutation: true in '
    + 'lib/auth-rules/init/*.js, or add a reviewed reason to NON_MUTATING_NON_GET:\n'
    + offenders.join('\n'),
  );
});

test('every non-mutating reason row is live, non-GET and still non-mutating', () => {
  const live = new Map();
  for (const rule of listHttpAuthRules()) {
    if (NON_GET_METHODS.has(rule.method)) live.set(ruleKey(rule), rule);
  }
  const stale = [];
  for (const key of NON_MUTATING_NON_GET.keys()) {
    const rule = live.get(key);
    if (!rule) stale.push(`${key} (no live non-GET row with this method/path any more)`);
    else if (rule.mutation === true) stale.push(`${key} (now declares mutation: true — delete the reason row)`);
  }
  assert.deepEqual(
    stale.sort(),
    [],
    'stale NON_MUTATING_NON_GET rows: a reviewed row was removed, renamed or fixed and now mutates.\n'
    + stale.join('\n'),
  );
});

test('every non-mutating reason names the handler file:line that shows it writes nothing', () => {
  const missing = [];
  for (const [key, reason] of NON_MUTATING_NON_GET) {
    if (typeof reason !== 'string' || !/\.js:\d+/.test(reason)) missing.push(key);
  }
  assert.deepEqual(missing.sort(), [], 'each reason must cite a handler file:line (…js:NNN)');
});

test('the reviewed state-changing rows resolve to mutation: true with their scope/stepUp untouched', () => {
  for (const [method, pathname, scope, stepUp, loopbackOnly] of HIGH_ROWS) {
    const rule = getHttpAuthRule(method, pathname);
    assert.ok(rule, `${method} ${pathname} has an explicit rule`);
    assert.equal(rule.mutation, true, `${method} ${pathname} must gate on the browser Origin`);
    assert.equal(rule.scope, scope, `${method} ${pathname} scope is unchanged`);
    assert.equal(rule.stepUp, stepUp, `${method} ${pathname} step-up is unchanged`);
    assert.equal(!!rule.loopbackOnly, loopbackOnly, `${method} ${pathname} loopbackOnly is unchanged`);
  }
});

test('the reviewed non-mutating rows resolve with mutation: false', () => {
  for (const key of NON_MUTATING_NON_GET.keys()) {
    const [method, ...rest] = key.split(' ');
    // Regex rows are not in the table today; an exact row is looked up by its path.
    const rule = getHttpAuthRule(method, rest.join(' '));
    if (!rule) continue;
    assert.equal(rule.mutation, false, `${key} is still a reviewed non-mutating row`);
  }
});

// The flip changes the Origin decision and NOTHING else. `mutation: true` also feeds
// lib/auth-rate-limit.js:`rateKindForRule`, where a mutating non-loopback row would otherwise move
// from the wide `default` bucket (600/min, burst 300) to `mutation` (30/min, burst 5) or `admin`
// (10/min, burst 2). Every remote caller of a changed row (a WS handshake asking for a ticket,
// client-health beacons, path-status while typing, the conversation-feed ack) would then start
// seeing 429s. So the flip is paired with `rateKind: 'default'` on every changed row that is not
// loopbackOnly — loopback callers are exempt from rate limiting altogether
// (server/parts/11-authorize-ws.js `_rateLimitDecision`), so those rows need no flag.
test('every changed row keeps the rate-limit bucket it had before the flip', () => {
  // The decision site (server/parts/11-authorize-ws.js:303-304) never charges a loopback caller, so
  // a loopbackOnly row's computed kind is unreachable by construction; every other changed row must
  // resolve to `default` for every caller class.
  const { _rateLimitDecision } = require('../server/parts/11-authorize-ws');
  const peerAuth = { scopes: new Set(['peer-control']) };
  const adminAuth = { scopes: new Set(['admin']) };
  for (const [method, pathname, , , loopbackOnly] of HIGH_ROWS) {
    const rule = getHttpAuthRule(method, pathname);
    assert.ok(rule, `${method} ${pathname} has an explicit rule`);
    if (loopbackOnly) {
      assert.equal(
        _rateLimitDecision({ isLoopback: true, deviceId: 'loopback' }, rule, pathname).ok,
        true,
        `${method} ${pathname} is loopback-only, and loopback callers are never rate limited`,
      );
      continue;
    }
    // The pre-flip bucket for a `mutation: false` row (its only other special case is the
    // begin-step-up path, which none of these rows is) — so 'default' is "what it was before".
    assert.equal(rateKindForRule(rule, pathname, null), RATE_KIND_DEFAULT, `${method} ${pathname} bucket`);
    assert.equal(rateKindForRule(rule, pathname, adminAuth), RATE_KIND_DEFAULT, `${method} ${pathname} bucket (admin auth)`);
    assert.equal(rateKindForRule(rule, pathname, peerAuth), RATE_KIND_DEFAULT, `${method} ${pathname} bucket (peer auth)`);
    assert.equal(rule.rateKind, RATE_KIND_DEFAULT, `${method} ${pathname} declares the opt-in rateKind`);
  }
});

test('the rate-limit opt-in is opt-in: a mutating row without rateKind keeps mutation/admin/peer', () => {
  // POST /api/best-of/:id/pick is a mutation row that predates this change and carries no
  // rateKind — it must still read as `mutation`, and as `peer` for a peer-control principal.
  const pick = getHttpAuthRule('POST', '/api/best-of/group-1/pick');
  assert.ok(pick, 'the pick row exists');
  assert.equal(pick.mutation, true);
  assert.equal(rateKindForRule(pick, '/api/best-of/group-1/pick', null), 'mutation');
  assert.equal(rateKindForRule(pick, '/api/best-of/group-1/pick', { scopes: new Set(['peer-control']) }), 'peer');
  // ...and an admin-scoped mutation row still maps to `admin`.
  const backfill = getHttpAuthRule('POST', '/api/usage/backfill');
  assert.ok(backfill, 'the usage-backfill row exists');
  assert.equal(rateKindForRule(backfill, '/api/usage/backfill', null), 'admin');
});
