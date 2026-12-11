'use strict';

// A frame `ack` is flow-control CREDIT and is never rate-limited; `frame-receipt`
// gets its own bucket.
//
// Root cause: `rateKindForRule`'s `if (!rule?.mutation) return 'default';` sent every
// non-mutation message a hub relayed to the box's ONE `default` bucket, keyed by the single hub
// principal — 190 acks refused in 33 min on the box, and every refused ack waited out the
// fixed 3 s lost-ack sweep. A rule row can declare its own `rateKind`
// and short-circuits `credit` before any bucket is consulted.
//
// server.js cannot be `require`d by a test (it boots the server on load and exports nothing), so —
// like tests/ws-message-rate-limited-diagnostic.test.js — this file extracts the production
// `_rateLimitDecision` source by name and runs it in a `vm` context with its collaborators
// injected. Nothing is re-implemented: `rateKindForRule`, `AuthRateLimiter`, `RATE_KIND_CREDIT`,
// `getWsAuthRule` and `authorize` are the real modules.
//
// The clock is injected (tools/test-timing-lint): `_rateLimitDecision` calls
// `authRateLimiter.check(kind, key)`, whose default `atMs = Date.now()`; the wrapper below fixes
// `atMs` to an injected instant, so the token count is exactly burst - calls no matter how long the
// loop takes.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { extractFunctionSource } = require('./helpers/source-slice');
const {
  AuthRateLimiter,
  DEFAULT_LIMITS,
  RATE_EXEMPT_OWNER_PRINCIPAL,
  RATE_KIND_CREDIT,
  RATE_KIND_DEFAULT,
  RATE_KIND_TERMINAL_INPUT,
  isOwnerPrincipal,
  rateKeyFor,
  rateKindForRule,
} = require('../lib/auth-rate-limit');
const { HTTP_AUTH_RULES, authorize, getHttpAuthRule, getWsAuthRule } = require('../lib/auth-rules');

const SERVER_PATH = path.resolve(__dirname, '..', 'server.js');
const SERVER_SOURCE = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
const T0 = 1_700_000_000_000;

// A hub relay's peer-control principal: a non-loopback machine credential that relaying traffic is
// keyed by, so the box sees ONE key for the whole hub.
const PEER_AUTH = Object.freeze({
  authenticated: true,
  isLoopback: false,
  deviceId: 'hub-peer-device-1',
  ts: 1234,
  scopes: new Set(['read', 'respond', 'peer-control']),
  principal: { kind: 'peer' },
});

/**
 * `_rateLimitDecision` exactly as server.js defines it, with the REAL bucket selector and a
 * clock-pinned limiter. `clock.t` is the injected instant — this function never reads the wall
 * clock. `calls` records every `check(kind, …)` the production code made, so a test can prove the
 * `credit` kind never reaches a bucket.
 */
function buildRateLimitDecision(limiter, clock = { t: T0 }) {
  const fn = extractFunctionSource(SERVER_SOURCE, '_rateLimitDecision', { kind: 'function', sourcePath: SERVER_PATH });
  const calls = [];
  const context = {
    RATE_KIND_CREDIT,
    // `_rateLimitDecision` now also reads this constant (the per-session `terminal-input`
    // kind), so the vm context must inject it exactly as it injects `RATE_KIND_CREDIT`.
    RATE_KIND_TERMINAL_INPUT,
    // Owner-principal exemption (owner-principal-rate-limit-removal): the
    // extracted function now short-circuits on `isOwnerPrincipal(auth)`. `PEER_AUTH` carries no
    // `source`, so it is a NON-owner principal; every bucket assertion here is unchanged.
    RATE_EXEMPT_OWNER_PRINCIPAL,
    isOwnerPrincipal,
    // The per-session kinds (`session-sync`, `terminal-input`) are keyed through
    // `rateKeyFor`, which the extracted source now reaches on the `input` path below.
    rateKeyFor,
    rateKindForRule,
    authRateLimiter: {
      check: (kind, key) => {
        calls.push(kind);
        return limiter.check(kind, key, clock.t);
      },
    },
  };
  vm.runInNewContext(`${fn.text}\nthis.decide = _rateLimitDecision;`, context);
  return { decide: context.decide, calls, clock };
}

test('`ack` is `credit`, and 10 000 ack decisions for one hub principal at one instant are all ok', () => {
  assert.equal(RATE_KIND_CREDIT, 'credit', 'the kind the short-circuit keys on');
  const rule = getWsAuthRule('ack');
  assert.ok(rule, '`ack` has a WS auth rule');
  assert.equal(rule.rateKind, 'credit', 'the row declares the credit kind');
  assert.equal(rateKindForRule(rule, '', PEER_AUTH), 'credit',
    'the selector honours rule.rateKind before the `!rule.mutation → default` cascade');
  // The selector reads the flag regardless of the auth it is handed (no hub principal needed).
  assert.equal(rateKindForRule(rule, 'ack', null), 'credit');
  assert.equal(rateKindForRule(rule, 'ack', { scopes: new Set(['read']) }), 'credit');

  const limiter = new AuthRateLimiter();
  const clock = { t: T0 };
  const { decide, calls } = buildRateLimitDecision(limiter, clock);

  let refused = 0;
  let wrongKind = 0;
  for (let i = 0; i < 10_000; i += 1) {
    const decision = decide(PEER_AUTH, rule, 'ack');
    if (!decision.ok) refused += 1;
    if (decision.kind !== 'credit') wrongKind += 1;
  }
  assert.equal(refused, 0, 'credit is never refused — an ack is the box\'s permission to keep sending');
  assert.equal(wrongKind, 0, 'every allowed decision still names the credit kind (the shape is preserved)');
  assert.deepEqual(calls, [], 'the credit kind never reaches a bucket — there is no `credit` bucket to reach');
  assert.equal(limiter.buckets.size, 0, 'and no bucket was created for the hub principal');
});

test('the `ack` row keeps its tuple, and authorization still runs BEFORE the credit short-circuit', () => {
  const rule = getWsAuthRule('ack');
  assert.equal(rule.scope, 'read', 'scope unchanged');
  assert.equal(rule.mutation, false, 'mutation unchanged');
  assert.equal(rule.peerControl, true, 'peerControl unchanged');
  assert.equal(rule.stepUp, 'never', 'step-up unchanged');
  assert.deepEqual(Object.keys(rule).sort(), ['mutation', 'peerControl', 'rateKind', 'reach', 'scope', 'stepUp'],
    '`rateKind` and `reach` (reverse reach) are the only fields added — the tuple itself is byte-for-byte what it was');

  // The order, through the same rule evaluator the WS path uses (`authorizeByRule` in
  // lib/remote-command-runtime.js / server.js is lib/auth-rules.js `authorize`): credit never
  // widens WHO may send an ack — an unauthenticated socket is still refused.
  assert.deepEqual(authorize({ authenticated: false, isLoopback: false, scopes: new Set() }, rule),
    { ok: false, status: 401, code: 'unauthorized' },
    'an unauthenticated socket is refused for `ack` — credit is not a bypass');
  assert.deepEqual(authorize({ authenticated: true, isLoopback: false, scopes: new Set() }, rule),
    { ok: false, status: 403, code: 'insufficient_scope' },
    'an authenticated principal with no scope at all is refused too');
  assert.deepEqual(authorize(PEER_AUTH, rule), { ok: true }, 'the peer-control credential is allowed');

  // …and the live refusal path really does authorize first: the credit short-circuit lives inside
  // `_rateLimitDecision`, which `_authorizeWsMessageValidated` only reaches after `authorizeByRule`
  // has returned ok.
  const validated = extractFunctionSource(SERVER_SOURCE, '_authorizeWsMessageValidated',
    { kind: 'function', sourcePath: SERVER_PATH }).text;
  const authorizeAt = validated.indexOf('authorizeByRule(auth, rule');
  const rateAt = validated.indexOf('_rateLimitDecision(auth, rule');
  assert.ok(authorizeAt > -1, 'the authorization decision is in the validated path');
  assert.ok(rateAt > -1, 'the rate decision is in the validated path');
  assert.ok(authorizeAt < rateAt, 'authorization runs BEFORE the rate decision (the order is unchanged)');
});

test('`frame-receipt` draws from its own `receipt` bucket — 300 pass, the 301st within the instant is refused', () => {
  const rule = getWsAuthRule('frame-receipt');
  assert.equal(rule.rateKind, 'receipt', 'the row declares the receipt kind');
  assert.equal(rule.scope, 'read');
  assert.equal(rule.mutation, false);
  assert.equal(rule.peerControl, true);
  assert.equal(rateKindForRule(rule, '', PEER_AUTH), 'receipt', 'receipts are their own bucket, not `default`');
  assert.deepEqual(DEFAULT_LIMITS.receipt, { refillPerMinute: 1800, burst: 300 },
    'provenance: 3x the `default` refill, sized for up to 2 receipts per frame');

  const limiter = new AuthRateLimiter();
  const clock = { t: T0 };
  const { decide, calls } = buildRateLimitDecision(limiter, clock);

  for (let i = 0; i < 300; i += 1) {
    const decision = decide(PEER_AUTH, rule, 'frame-receipt');
    assert.equal(decision.ok, true, `receipt ${i + 1} is inside the burst of ${DEFAULT_LIMITS.receipt.burst}`);
    assert.equal(decision.kind, 'receipt', 'an allowed decision names its bucket');
  }
  const refused = decide(PEER_AUTH, rule, 'frame-receipt');
  assert.equal(refused.ok, false, 'the 301st receipt at the same instant is refused');
  assert.equal(refused.code, 'rate_limited');
  assert.equal(refused.status, 429, 'the transport-facing status is unchanged');
  assert.equal(refused.kind, 'receipt', 'and the refusal names the bucket it was charged to');

  // Receipt overflow is CONTAINED: the same principal's `input` (its own per-session `terminal-input`
  // bucket) and `ack` (credit) both still pass — the promise that receipts can never starve
  // keystrokes or acks.
  const input = decide(PEER_AUTH, getWsAuthRule('input'), 'input', 'input-session-1');
  assert.equal(input.ok, true, 'a keystroke is unaffected by the exhausted receipt bucket');
  assert.equal(input.kind, 'terminal-input', '`input` is charged per session, not the hub-wide peer bucket');
  const ack = decide(PEER_AUTH, getWsAuthRule('ack'), 'ack');
  assert.equal(ack.ok, true, 'and so is an ack');
  assert.equal(ack.kind, 'credit');
  assert.deepEqual([...new Set(calls)], ['receipt', 'terminal-input'],
    'only the receipt bucket and the per-session terminal-input bucket were ever consulted — `credit` never reaches one');
  assert.equal(calls.filter((k) => k === 'receipt').length, 301, '301 receipt decisions = 301 token draws');
  assert.equal(calls.includes(RATE_KIND_CREDIT), false, 'no `credit` bucket lookup happened');
});

test('`default`, `mutation`, `admin`, `step_up` and `peer` limits and selection are unchanged', () => {
  // Bucket SIZES: every pre-existing bucket is untouched (a `receipt` row was the addition here, a
  // `terminal-input` row the other), except `default`'s burst, 120 -> 300 so one remote page boot
  // fits (lib/auth-rate-limit.js).
  assert.deepEqual(Object.keys(DEFAULT_LIMITS).sort(), ['admin', 'default', 'machine_pair', 'mutation', 'peer', 'receipt', 'session-sync', 'step_up', 'terminal-input']);
  assert.deepEqual(DEFAULT_LIMITS['session-sync'], { refillPerMinute: 120, burst: 30 }); // per-session key
  // The one later addition — the per-session keystroke bucket, sized at 100 keystrokes/s.
  assert.deepEqual(DEFAULT_LIMITS['terminal-input'], { refillPerMinute: 6000, burst: 600 });
  assert.deepEqual(DEFAULT_LIMITS.default, { refillPerMinute: 600, burst: 300 });
  assert.deepEqual(DEFAULT_LIMITS.mutation, { refillPerMinute: 30, burst: 5 });
  assert.deepEqual(DEFAULT_LIMITS.admin, { refillPerMinute: 10, burst: 2 });
  assert.deepEqual(DEFAULT_LIMITS.step_up, { refillPerMinute: 10, burst: 3 });
  assert.deepEqual(DEFAULT_LIMITS.peer, { refillPerMinute: 600, burst: 120 });
  // `credit` is deliberately NOT a bucket — the caller short-circuits, so a limiter must never need one.
  assert.equal(Object.prototype.hasOwnProperty.call(new AuthRateLimiter().limits, RATE_KIND_CREDIT), false,
    'no `credit` bucket exists to be consulted');

  // Bucket SELECTION for every other row is the same cascade as before.
  const peer = PEER_AUTH;
  assert.equal(rateKindForRule({ mutation: false, scope: 'read' }, '/api/sessions/standup'), 'default');
  assert.equal(rateKindForRule({ mutation: false, scope: 'read' }, '/api/sessions/standup', peer), 'default');
  assert.equal(rateKindForRule({ mutation: true, scope: 'respond' }, '/api/session/input'), 'mutation');
  assert.equal(rateKindForRule({ mutation: true, scope: 'create' }, '/api/worktrees/create'), 'admin');
  assert.equal(rateKindForRule({ mutation: true, scope: 'admin' }, '/api/restart/ctm'), 'admin');
  assert.equal(rateKindForRule({ mutation: true, scope: 'respond' }, '/api/auth/begin-step-up'), 'step_up');
  assert.equal(rateKindForRule({ mutation: true, scope: 'respond' }, '/api/sessions/x/submit-prompt', peer), 'peer');
  assert.equal(rateKindForRule({ mutation: true, scope: 'create' }, '/api/worktrees/create', peer), 'peer');
  // The other WS rows that must not move.
  // The per-session change deliberately moves keyframe-req (with attach and both bootstrap rows) to the per-session bucket.
  assert.equal(rateKindForRule(getWsAuthRule('keyframe-req'), 'keyframe-req', peer), 'session-sync');
  assert.equal(rateKindForRule(getWsAuthRule('list'), 'list', peer), 'default');
  assert.equal(rateKindForRule(getWsAuthRule('view'), 'view', peer), 'default');
  assert.equal(rateKindForRule(getWsAuthRule('input'), 'input', peer), 'terminal-input');
});

test('no HTTP rule carries a credit/receipt rate kind, so every HTTP rate decision is byte-identical', () => {
  // `credit` / `receipt` are declared only by the two WS rows above; an HTTP rule never has one, so
  // that branch in `rateKindForRule` cannot fire for any HTTP caller — server.js's
  // `_authorizeHttpRequest` and lib/microsoft-owner-server.js's owner manifest included.
  // The ONLY rate kind an HTTP rule may declare is `default`, which a row marked
  // `mutation: true` purely for the browser-origin gate uses to keep the bucket it had as a
  // non-mutation — so its rate decision is still byte-identical (asserted below).
  const flagged = HTTP_AUTH_RULES
    .filter((r) => r.rateKind !== undefined && r.rateKind !== RATE_KIND_DEFAULT)
    .map((r) => `${r.method} ${r.path}`);
  assert.deepEqual(flagged, [], 'no HTTP rule declares a credit/receipt rate kind');
  for (const r of HTTP_AUTH_RULES.filter((row) => row.rateKind === RATE_KIND_DEFAULT)) {
    assert.equal(r.mutation, true, `${r.method} ${r.path}: rateKind default only exists to undo the mutation bucket`);
    assert.equal(rateKindForRule(r, '/x'), 'default', `${r.method} ${r.path} keeps the default bucket`);
  }

  // Both HTTP call sites hand `_rateLimitDecision` an HTTP rule and `url.pathname`; the WS site is
  // the only caller that can pass a row carrying `rateKind`.
  const httpCallSites = SERVER_SOURCE.match(/_rateLimitDecision\(auth, rule, url\.pathname\)/g) || [];
  assert.equal(httpCallSites.length, 1, 'server.js\'s HTTP path: _rateLimitDecision(auth, rule, url.pathname)');
  const ownerSource = fs.readFileSync(path.resolve(__dirname, '..', 'lib', 'microsoft-owner-server.js'), 'utf8');
  assert.match(ownerSource, /rateLimitDecision\?\.\(auth, rule, url\.pathname\)/,
    'the owner-manifest HTTP path passes url.pathname too');
  assert.equal((SERVER_SOURCE.match(/_rateLimitDecision\(auth, rule, msgType, sessionId\)/g) || []).length, 1,
    'and the one WS call site is the only one that can see a rate-kind row');

  // Spot-check the HTTP kinds that DO vary, through the real table — unchanged values.
  assert.equal(rateKindForRule(getHttpAuthRule('GET', '/api/services/status'), '/api/services/status'), 'default');
  assert.equal(rateKindForRule(getHttpAuthRule('POST', '/api/restart/ctm'), '/api/restart/ctm'), 'admin');
  assert.equal(rateKindForRule(getHttpAuthRule('POST', '/api/auth/begin-step-up'), '/api/auth/begin-step-up'), 'step_up');
  assert.equal(rateKindForRule(getHttpAuthRule('POST', '/api/sessions/s-1/submit-prompt'), '/api/sessions/s-1/submit-prompt'), 'mutation');
  // …and a peer-control bearer still takes the `peer` bucket for its HTTP mutations, exactly as
  // (lib/auth-rate-limit.js) had it — that is not moved either.
  assert.equal(rateKindForRule(getHttpAuthRule('POST', '/api/worktrees/create'), '/api/worktrees/create', PEER_AUTH), 'peer');
});

test('meta: 20 fps x 30 s of receipt+ack+receipt for one hub principal — 0 ack refusals now, and the un-tagged row still refuses', () => {
  const receipt = getWsAuthRule('frame-receipt');
  const ack = getWsAuthRule('ack');
  // The pre-change `ack` row, constructed here exactly as lib/auth-rules.js declared it before this
  // change (scope/mutation/stepUp/peerControl and NO rateKind). Reproducing the defect against
  // today's `_rateLimitDecision` is what proves the assertions above would catch a regression.
  const legacyAck = Object.freeze({ scope: 'read', mutation: false, stepUp: 'never', peerControl: true });
  assert.equal(rateKindForRule(legacyAck, 'ack', PEER_AUTH), 'default',
    'without the flag the ack falls back into the hub-wide `default` bucket — the root cause');

  // One hub viewer of one session, 3 messages per frame, 20 frames/s, 30 s of injected time.
  const FRAMES = 600;
  const runFrames = (ackRule) => {
    const limiter = new AuthRateLimiter();
    const clock = { t: T0 };
    const { decide, calls } = buildRateLimitDecision(limiter, clock);
    let ackRefusals = 0;
    let firstRefusedKind = null;
    for (let frame = 0; frame < FRAMES; frame += 1) {
      clock.t = T0 + frame * 50; // 20 fps
      decide(PEER_AUTH, receipt, 'frame-receipt');
      const ackDecision = decide(PEER_AUTH, ackRule, 'ack');
      if (!ackDecision.ok) {
        ackRefusals += 1;
        if (firstRefusedKind === null) firstRefusedKind = ackDecision.kind;
      }
      decide(PEER_AUTH, receipt, 'frame-receipt');
    }
    return { ackRefusals, firstRefusedKind, calls, buckets: [...limiter.buckets.keys()] };
  };

  const fixed = runFrames(ack);
  assert.equal(fixed.ackRefusals, 0,
    'with the change in place not one ack is refused, however many receipts share the frame');
  assert.equal(fixed.calls.includes(RATE_KIND_CREDIT), false, 'no ack ever reached a bucket');
  assert.ok(fixed.buckets.length > 0, 'the receipts do draw from the receipt bucket');
  assert.ok(fixed.buckets.every((key) => key.startsWith('receipt:')),
    `the only bucket the hub principal opens is the receipt one (saw ${fixed.buckets.join(', ')})`);

  const reverted = runFrames(legacyAck);
  assert.ok(reverted.ackRefusals >= 1,
    `the un-flagged row must refuse acks at this rate, or this test proves nothing (got ${reverted.ackRefusals})`);
  assert.equal(reverted.firstRefusedKind, 'default',
    'and the refusals are charged to the hub-wide `default` bucket — the exact defect this change removes');
  assert.ok(reverted.buckets.some((key) => key.startsWith('default:')),
    'the reverted run really is keyed on the single hub principal\'s `default` bucket');
});
