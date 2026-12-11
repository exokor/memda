'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const vm = require('node:vm');

const { extractFunctionSource, readLogicalSource } = require('./helpers/source-slice');
const {
  AuthRateLimiter,
  DEFAULT_LIMITS,
  RATE_EXEMPT_OWNER_PRINCIPAL,
  RATE_KIND_CREDIT,
  RATE_KIND_TERMINAL_INPUT,
  isOwnerPrincipal,
  normalizeAuthFailureCode,
  normalizeIpLockKey,
  rateKeyFor,
  rateKindForRule,
  shouldRecordIpAuthFailure,
} = require('../lib/auth-rate-limit');
const { getHttpAuthRule, getWsAuthRule } = require('../lib/auth-rules');

test('AuthRateLimiter enforces token buckets per key and refills over time', () => {
  const limiter = new AuthRateLimiter({
    limits: { mutation: { refillPerMinute: 60, burst: 2 } },
  });

  assert.equal(limiter.check('mutation', 'device-1', 1000).ok, true);
  assert.equal(limiter.check('mutation', 'device-1', 1000).ok, true);
  const denied = limiter.check('mutation', 'device-1', 1000);
  assert.equal(denied.ok, false);
  assert.equal(denied.code, 'rate_limited');
  assert.ok(denied.retryAfterMs > 0);

  assert.equal(limiter.check('mutation', 'device-2', 1000).ok, true);
  assert.equal(limiter.check('mutation', 'device-1', 2000).ok, true);
});

test('AuthRateLimiter default read bucket tolerates mobile bootstrap fanout', () => {
  const limiter = new AuthRateLimiter();
  for (let i = 0; i < 80; i += 1) {
    assert.equal(limiter.check('default', 'device-phone', 1000).ok, true);
  }
});

test('AuthRateLimiter locks an IP after repeated failed auth attempts', () => {
  const limiter = new AuthRateLimiter({
    failedAuth: { maxFailures: 3, windowMs: 60_000, cooldownMs: 10_000 },
  });

  assert.equal(limiter.isIpLocked('192.0.2.10', 1000).ok, true);
  assert.deepEqual(limiter.recordAuthFailure('192.0.2.10', 1000), {
    locked: false,
    count: 1,
    lockedUntil: null,
  });
  limiter.recordAuthFailure('192.0.2.10', 2000);
  const locked = limiter.recordAuthFailure('192.0.2.10', 3000);
  assert.equal(locked.locked, true);
  assert.equal(limiter.isIpLocked('192.0.2.10', 4000).code, 'ip_locked');
  assert.equal(limiter.isIpLocked('192.0.2.10', 14_000).ok, true);
});

test('shouldRecordIpAuthFailure ignores normal mobile recovery states', () => {
  const remoteBase = { isLoopback: false, authenticated: false };
  assert.equal(shouldRecordIpAuthFailure({ ...remoteBase, source: 'missing-token' }, { code: 'unauthorized' }), false);
  assert.equal(shouldRecordIpAuthFailure({ ...remoteBase, source: 'token_revoked' }, { code: 'unauthorized' }), false);
  assert.equal(shouldRecordIpAuthFailure({ ...remoteBase, source: 'token_expired' }, { code: 'unauthorized' }), false);
  assert.equal(shouldRecordIpAuthFailure({ ...remoteBase, source: 'device_token_lookup_failed' }, { code: 'unauthorized' }), false);
  assert.equal(shouldRecordIpAuthFailure({ ...remoteBase, source: 'invalid-token' }, { code: 'unauthorized' }), true);
  assert.equal(shouldRecordIpAuthFailure({ ...remoteBase, source: 'invalid_token' }, { code: 'unauthorized' }), true);
  assert.equal(shouldRecordIpAuthFailure({ isLoopback: true, authenticated: false, source: 'invalid-token' }, { code: 'unauthorized' }), false);
  assert.equal(shouldRecordIpAuthFailure({ isLoopback: false, authenticated: true, source: 'device-token' }, { code: 'insufficient_scope' }), false);
});

test('normalizeAuthFailureCode accepts legacy hyphen and store underscore codes', () => {
  assert.equal(normalizeAuthFailureCode('invalid-token'), 'invalid-token');
  assert.equal(normalizeAuthFailureCode('invalid_token'), 'invalid-token');
  assert.equal(normalizeAuthFailureCode(' missing_token '), 'missing-token');
});

test('AuthRateLimiter never locks configured primary-host IP exemptions', () => {
  const limiter = new AuthRateLimiter({
    failedAuth: { maxFailures: 2, windowMs: 60_000, cooldownMs: 10_000 },
    ipLockoutExemptions: ['192.0.2.10', '::1'],
  });

  assert.equal(normalizeIpLockKey('::ffff:192.0.2.10'), '192.0.2.10');
  assert.equal(limiter.recordAuthFailure('192.0.2.10', 1000).exempt, true);
  assert.equal(limiter.recordAuthFailure('::ffff:192.0.2.10', 2000).exempt, true);
  assert.equal(limiter.isIpLocked('192.0.2.10', 3000).ok, true);
  assert.equal(limiter.isIpLocked('192.0.2.10', 3000).exempt, true);

  limiter.recordAuthFailure('192.0.2.11', 1000);
  limiter.recordAuthFailure('192.0.2.11', 2000);
  assert.equal(limiter.isIpLocked('192.0.2.11', 3000).code, 'ip_locked');
});

test('rateKindForRule applies stricter buckets to step-up and admin mutations', () => {
  assert.equal(rateKindForRule({ mutation: false, scope: 'read' }, '/api/sessions/standup'), 'default');
  assert.equal(rateKindForRule({ mutation: true, scope: 'respond' }, '/api/session/input'), 'mutation');
  assert.equal(rateKindForRule({ mutation: true, scope: 'create' }, '/api/worktrees/create'), 'admin');
  assert.equal(rateKindForRule({ mutation: true, scope: 'admin' }, '/api/restart/ctm'), 'admin');
  assert.equal(rateKindForRule({ mutation: true, scope: 'read' }, '/api/auth/begin-step-up'), 'step_up');
});

test('rateKindForRule: a peer-control relay owns the wide `peer` bucket, and no other caller is moved', () => {
  // The hub relays a
  // whole machine's keystrokes/prompts through ONE peer-control bearer, so that principal cannot be
  // charged the admin bucket (10/min, burst 2) a `create`-scoped rule maps to. The scope is a Set on
  // the live auth (lib/auth-context.js resolveSyncPeerToken) and an array in the rule-evaluation
  // fixtures, so both shapes are accepted.
  const peer = (scopes) => ({ authenticated: true, isLoopback: false, scopes });
  assert.equal(rateKindForRule({ mutation: true, scope: 'create' }, '/api/worktrees/create', peer(new Set(['sync', 'peer-control']))), 'peer');
  assert.equal(rateKindForRule({ mutation: true, scope: 'admin' }, '/api/restart/ctm', peer(['sync', 'peer-control'])), 'peer');
  assert.equal(rateKindForRule({ mutation: true, scope: 'respond' }, '/api/sessions/x/submit-prompt', peer(new Set(['sync', 'peer-control']))), 'peer');

  // Unchanged for everyone else, including a peer credential WITHOUT the capability (the pre-change
  // `sync` scope) and a missing/odd auth object.
  assert.equal(rateKindForRule({ mutation: true, scope: 'create' }, '/api/worktrees/create', peer(new Set(['sync']))), 'admin');
  assert.equal(rateKindForRule({ mutation: true, scope: 'admin' }, '/api/restart/ctm', null), 'admin');
  assert.equal(rateKindForRule({ mutation: true, scope: 'admin' }, '/api/restart/ctm', { scopes: 'peer-control' }), 'admin');
  assert.equal(rateKindForRule({ mutation: false, scope: 'read' }, '/api/sessions/standup', peer(new Set(['sync', 'peer-control']))), 'default');

  // The bucket itself is the wide one (600/min, burst 120), so a burst of relayed mutations passes.
  const limiter = new AuthRateLimiter();
  for (let i = 0; i < 120; i += 1) {
    assert.equal(limiter.check('peer', 'sync-peer-ctm-hub', 1000).ok, true, `peer burst allowance exhausted at ${i + 1}`);
  }
  assert.equal(limiter.check('peer', 'sync-peer-ctm-hub', 1000).ok, false, 'the peer bucket is still a bucket');
});

// The relayed `input` row declares its
// OWN kind, keyed per (principal, session), instead of the hub-wide `peer` bucket (600/min, burst 120,
// a bucket that otherwise caps relayed keystrokes). These are the unit half of the fix —
// the real-row shape, the selector, the keying and the limits.

test('the `input` row declares `terminal-input` at {6000/min, burst 600}, additive only', () => {
  assert.equal(RATE_KIND_TERMINAL_INPUT, 'terminal-input', 'the kind the selector and rateKeyFor key on');
  assert.deepEqual(DEFAULT_LIMITS[RATE_KIND_TERMINAL_INPUT], { refillPerMinute: 6000, burst: 600 },
    '100 keys/s sustained, burst 600 — a whole 190-keystroke prompt admits with no refill');
  // The pre-existing buckets are untouched (no other rule kind and no peer limit changes).
  assert.deepEqual(DEFAULT_LIMITS.peer, { refillPerMinute: 600, burst: 120 });
  assert.deepEqual(DEFAULT_LIMITS.default, { refillPerMinute: 600, burst: 300 });
  assert.deepEqual(DEFAULT_LIMITS['session-sync'], { refillPerMinute: 120, burst: 30 });

  const input = getWsAuthRule('input');
  assert.ok(input, '`input` has a WS auth rule');
  assert.equal(input.rateKind, RATE_KIND_TERMINAL_INPUT, '`input` declares the terminal-input kind');
  // Additive only: the tuple every other caller is evaluated against is byte-for-byte what it was.
  assert.equal(input.scope, 'respond', '`input` scope unchanged');
  assert.equal(input.mutation, true, '`input` mutation flag unchanged (the browser-origin gate still applies)');
  assert.equal(input.stepUp, 'remote', '`input` step-up unchanged');
  assert.equal(input.peerControl, true, '`input` peerControl unchanged');
  // The selector reads the declaration regardless of the caller handed to it — peer AND non-peer.
  const peer = { authenticated: true, isLoopback: false, scopes: new Set(['read', 'respond', 'peer-control']) };
  const plainRemote = { authenticated: true, isLoopback: false, scopes: new Set(['read', 'respond']) };
  assert.equal(rateKindForRule(input, 'input', peer), RATE_KIND_TERMINAL_INPUT, 'peer-control hub bearer');
  assert.equal(rateKindForRule(input, 'input', plainRemote), RATE_KIND_TERMINAL_INPUT, 'non-peer remote principal');
  assert.equal(rateKindForRule(input, 'input', null), RATE_KIND_TERMINAL_INPUT, 'no auth');
  // A non-input mutating row keeps the bucket it had: only `input` moved.
  assert.equal(rateKindForRule(getWsAuthRule('interrupt-session'), 'interrupt-session', peer), 'peer',
    '`interrupt-session` still charges the wide peer bucket');
});

test('rateKeyFor keys `terminal-input` per (principal, session); two sessions never share a bucket', () => {
  const input = getWsAuthRule('input');
  const peer = { authenticated: true, isLoopback: false, deviceId: 'hub-peer-device-1', scopes: new Set(['respond', 'peer-control']) };
  assert.equal(rateKeyFor(RATE_KIND_TERMINAL_INPUT, peer.deviceId, 's-1'), `${peer.deviceId}\0s-1`);
  // No session id => the bare principal key; the caller charges that case to `default` (never unbounded).
  assert.equal(rateKeyFor(RATE_KIND_TERMINAL_INPUT, peer.deviceId, ''), peer.deviceId);
  assert.equal(rateKeyFor(RATE_KIND_TERMINAL_INPUT, peer.deviceId, undefined), peer.deviceId);
  // Two different sessions of the SAME principal can never share a bucket, and neither can two principals.
  assert.notEqual(rateKeyFor(RATE_KIND_TERMINAL_INPUT, peer.deviceId, 's-1'),
    rateKeyFor(RATE_KIND_TERMINAL_INPUT, peer.deviceId, 's-2'));
  // A refused/exhausted bucket for one session leaves a sibling session untouched — the containment.
  const limiter = new AuthRateLimiter();
  for (let i = 0; i < DEFAULT_LIMITS[RATE_KIND_TERMINAL_INPUT].burst; i += 1) {
    assert.equal(limiter.check(RATE_KIND_TERMINAL_INPUT, rateKeyFor(RATE_KIND_TERMINAL_INPUT, peer.deviceId, 's-1'), 1000).ok, true,
      `the ${i + 1}th keystroke is inside the burst of ${DEFAULT_LIMITS[RATE_KIND_TERMINAL_INPUT].burst}`);
  }
  assert.equal(limiter.check(RATE_KIND_TERMINAL_INPUT, rateKeyFor(RATE_KIND_TERMINAL_INPUT, peer.deviceId, 's-1'), 1000).ok, false,
    'the 601st keystroke inside the same instant is refused');
  assert.equal(limiter.check(RATE_KIND_TERMINAL_INPUT, rateKeyFor(RATE_KIND_TERMINAL_INPUT, peer.deviceId, 's-2'), 1000).ok, true,
    'a sibling session is a different bucket (per-session keying)');
  // The input rule reaches that per-session bucket through the real selector, not the shared peer one.
  assert.equal(rateKindForRule(input, 'input', peer), RATE_KIND_TERMINAL_INPUT);
  assert.notEqual(rateKindForRule(input, 'input', peer), 'peer', 'the hub no longer shares one keystroke bucket');
});

// ── Owner-principal exemption ───────
//
// The token buckets exist to bound THIRD PARTIES: the owner and the owner's own enrolled
// devices/machines (their signed-in session, a paired phone/laptop, an enrolled pool box, the
// configured env/admin bearer) are never charged one. Two halves: the pure predicate per source, and
// the REAL `_rateLimitDecision` short-circuit. server.js cannot be `require`d by a test (it boots on
// load), so — like tests/auth-rate-limit-credit.test.js — the production function is extracted by name
// and run in a `vm` with its collaborators injected; nothing is re-implemented.

const SERVER_PATH = path.resolve(__dirname, '..', 'server.js');
// The logical-source read takes the tree's OWN resolved path (no project-literal spelling): the
// layout-literal ratchet counts a bare 'packages/ctm...' string in a test as new debt.
const SERVER_SOURCE = readLogicalSource(SERVER_PATH);
const T0 = 1_700_000_000_000;

/** `_rateLimitDecision` exactly as server.js defines it, with the REAL selector and a pinned clock. */
function buildRateLimitDecision(limiter, clock = { t: T0 }) {
  const fn = extractFunctionSource(SERVER_SOURCE, '_rateLimitDecision', { kind: 'function', sourcePath: SERVER_PATH });
  const calls = [];
  const context = {
    RATE_KIND_CREDIT,
    RATE_KIND_TERMINAL_INPUT,
    RATE_EXEMPT_OWNER_PRINCIPAL,
    isOwnerPrincipal,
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
  return { decide: context.decide, calls };
}

test('isOwnerPrincipal allowlists ONLY the owner and the owner\'s own principals', () => {
  assert.equal(RATE_EXEMPT_OWNER_PRINCIPAL, 'owner-principal');
  const auth = (source, extra = {}) => ({ authenticated: true, isLoopback: false, source, ...extra });

  // ALLOWLISTED — the owner + the owner's own enrolled devices/machines.
  assert.equal(isOwnerPrincipal(auth('microsoft-owner-session', { principal: { kind: 'owner' } })), true);
  assert.equal(isOwnerPrincipal(auth('device-token')), true);
  assert.equal(isOwnerPrincipal(auth('machine-pool')), true);
  assert.equal(isOwnerPrincipal(auth('pool-uplink')), true);
  assert.equal(isOwnerPrincipal(auth('env-scoped-token')), true);

  // The owner session is exempt ONLY with `principal.kind === 'owner'` — a session reusing the source
  // string is not silently exempted.
  assert.equal(isOwnerPrincipal(auth('microsoft-owner-session', { principal: { kind: 'peer' } })), false);
  assert.equal(isOwnerPrincipal(auth('microsoft-owner-session')), false);

  // STAYS LIMITED — every other `source:` value lib/auth-context.js / lib/microsoft-owner-runtime.js resolve.
  for (const source of [
    'sync-peer-token', // legacy env-leg peer — kept limited on purpose
    'reach-grant', // DELEGATED third-party scoped access
    'loopback', // exempt earlier by the isLoopback short-circuit, never by this list
    'legacy-remote-disabled', 'peer-via-phone-ingress',
    'machine-pool-invalid', 'pool_uplink_invalid',
    'sync-peer-id-required', 'sync-peer-not-allowed',
    'machine-pool-peer-id-mismatch', 'sync-peer-peer-id-mismatch',
    'reach_no_forward', 'reach_grant_required', 'reach_grant_link_mismatch',
    'reach_grant_invalid', 'reach_grant_wrong_ingress',
    'invalid-token', 'missing-token', 'invalid_token', 'missing_token',
    'token_revoked', 'token_expired', 'device_token_lookup_failed', 'auth_store_busy',
  ]) {
    assert.equal(isOwnerPrincipal(auth(source)), false, `${source} is not an owner principal`);
  }

  // `authenticated` must be exactly `true`, even for an allowlisted source.
  for (const source of ['microsoft-owner-session', 'device-token', 'machine-pool', 'pool-uplink', 'env-scoped-token']) {
    assert.equal(isOwnerPrincipal({ authenticated: false, source }), false, `${source} unauthenticated`);
    assert.equal(isOwnerPrincipal({ authenticated: 'true', source }), false, `${source} must be boolean true`);
    assert.equal(isOwnerPrincipal({ source }), false, `${source} with no authenticated field`);
  }
  assert.equal(isOwnerPrincipal(null), false);
  assert.equal(isOwnerPrincipal(undefined), false);
  assert.equal(isOwnerPrincipal({}), false);
});

test('the real _rateLimitDecision never charges an owner/device/machine-pool principal (1000x on mutation+admin)', () => {
  const limiter = new AuthRateLimiter();
  const clock = { t: T0 };
  const { decide, calls } = buildRateLimitDecision(limiter, clock);
  const mutationRule = { mutation: true, scope: 'respond' };
  const adminRule = { mutation: true, scope: 'admin' };

  const ownerAuths = {
    'microsoft-owner-session': { authenticated: true, isLoopback: false, source: 'microsoft-owner-session', principal: { kind: 'owner' }, deviceId: 'owner-1' },
    'device-token': { authenticated: true, isLoopback: false, source: 'device-token', deviceId: 'phone-1' },
    'machine-pool': { authenticated: true, isLoopback: false, source: 'machine-pool', deviceId: 'box-1' },
    'pool-uplink': { authenticated: true, isLoopback: false, source: 'pool-uplink', deviceId: 'box-2' },
    'env-scoped-token': { authenticated: true, isLoopback: false, source: 'env-scoped-token', deviceId: 'env-1' },
  };
  for (const [name, auth] of Object.entries(ownerAuths)) {
    for (let i = 0; i < 1000; i += 1) {
      const m = decide(auth, mutationRule, '/api/programs/grants/g-1/card');
      assert.equal(m.ok, true, `${name} mutation #${i + 1} must never be limited`);
      assert.equal(m.kind, RATE_EXEMPT_OWNER_PRINCIPAL, `${name} names the exempt kind`);
      const a = decide(auth, adminRule, '/api/restart/ctm');
      assert.equal(a.ok, true, `${name} admin #${i + 1} must never be limited`);
      assert.equal(a.kind, RATE_EXEMPT_OWNER_PRINCIPAL);
    }
  }
  assert.deepEqual(calls, [], 'no bucket was ever consulted for an owner principal');
  assert.equal(limiter.buckets.size, 0, 'and no bucket was created for one');
});

test('a reach-grant and an unauthenticated caller are STILL refused after the same burst', () => {
  const limiter = new AuthRateLimiter();
  const clock = { t: T0 };
  const { decide, calls } = buildRateLimitDecision(limiter, clock);
  const mutationRule = { mutation: true, scope: 'respond' };
  const cardPath = '/api/programs/grants/g-1/card';

  // A delegated reach grant pays the `mutation` bucket like any third party (burst 5).
  const reach = { authenticated: true, isLoopback: false, source: 'reach-grant', scopes: new Set(['reach:read']), deviceId: 'reach-1' };
  for (let i = 0; i < DEFAULT_LIMITS.mutation.burst; i += 1) {
    assert.equal(decide(reach, mutationRule, cardPath).ok, true, `reach all${i + 1} is inside the burst`);
  }
  const refused = decide(reach, mutationRule, cardPath);
  assert.equal(refused.ok, false, 'the reach grant is throttled after its burst');
  assert.equal(refused.code, 'rate_limited');
  assert.equal(refused.status, 429);
  assert.equal(refused.kind, 'mutation', 'and the refusal names the bucket it was charged to');

  // An unauthenticated caller is never exempt either.
  const anon = { authenticated: false, isLoopback: false, source: 'invalid-token' };
  for (let i = 0; i < DEFAULT_LIMITS.mutation.burst; i += 1) {
    assert.equal(decide(anon, mutationRule, cardPath).ok, true, `anon ${i + 1} is inside the burst`);
  }
  assert.equal(decide(anon, mutationRule, cardPath).ok, false, 'the unauthenticated caller is throttled too');

  // The reach grant's refusal did not come for free: a bucket was opened for it, unlike the owner run.
  assert.ok(calls.includes('mutation'), 'the non-owner callers did reach a bucket');
});
