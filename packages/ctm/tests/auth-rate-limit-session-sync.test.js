'use strict';

// The `session-sync` rate kind
// — the four RELAYED PER-SESSION sync control messages a hub sends on behalf of the sessions it views
// (`attach`, `keyframe-req`, `terminal-bootstrap`, `terminal-bootstrap-ack`) get their own rate kind
// `session-sync`, keyed `<principal key>\0<sessionId>` with limits { refillPerMinute: 120, burst: 30 }
// instead of the hub-wide `default` bucket (600/min, burst 300) keyed by the single hub principal.
//
// Live root cause: 213 `ws-message-rate-limited` rows for exactly these four types during
// hub RECONNECT bursts of ~66 sessions, all charged to one `default` bucket shared by the whole hub (and
// by every other non-mutating message). A refused `terminal-bootstrap` leaves the browser in a state
// that never acks, so the session has to re-bootstrap — the typing freeze this change removes.
//
// Two halves:
//  * the limiter/selector half drives the REAL lib/auth-rate-limit.js with an injected clock
//    (`check(kind, key, atMs)`), so a token count is exactly burst - draws;
//  * the integration half drives the SHIPPED dispatch path (server/parts/11-authorize-ws.js) with the
//    real rule table, the real bucket selector and the real limiter — only its outbound collaborators
//    are replaced, because the real ones need a booted server (the seam the refusal path reaches them
//    through is the module object). That is what proves the `sessionId` the dispatch site already has
//    really reaches the bucket, and that the credit/receipt short-circuits are untouched.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');

const S = require('../server/state');
const wsOutbound = require('../server/parts/01-ws-outbound');
const authorizeWs = require('../server/parts/11-authorize-ws');
const {
  AuthRateLimiter,
  DEFAULT_LIMITS,
  RATE_KIND_CREDIT,
  RATE_KIND_DEFAULT,
  RATE_KIND_RECEIPT,
  RATE_KIND_SESSION_SYNC,
  RATE_KIND_TERMINAL_INPUT,
  rateKeyFor,
  rateKindForRule,
} = require('../lib/auth-rate-limit');
const { HTTP_AUTH_RULES, authorize, getWsAuthRule } = require('../lib/auth-rules');
const { createDropThrottle, createFirstOccurrenceTracker } = require('../lib/state-sync/drop-throttle');

// The four rows under test. Made-up ids only (H-* test hygiene): sessions `s-0`..`s-65`.
const SESSION_SYNC_TYPES = ['attach', 'keyframe-req', 'terminal-bootstrap', 'terminal-bootstrap-ack'];
const HUB_SESSIONS = 66;
const PRINCIPAL_KEY = 'hub-peer-device-1';
const T0 = 1_700_000_000_000;
// One hub bearer relaying many sessions: non-loopback (so the limiter applies at all) and peer-control
// (the credential the relay actually holds — server/parts/11-authorize-ws.js never charges a loopback
// caller, so a loopback fixture would prove nothing).
const PEER_AUTH = Object.freeze({
  authenticated: true,
  isLoopback: false,
  deviceId: PRINCIPAL_KEY,
  ts: 1234,
  scopes: new Set(['read', 'respond', 'peer-control']),
  principal: { kind: 'peer' },
});

const sessionId = (index) => `s-${index}`;
const sessionSyncKey = (index) => `${PRINCIPAL_KEY}\0${sessionId(index)}`;

// The transport + audit/diagnostic seam, captured instead of sent (see the header). The patch is
// applied in `before()`, NOT at module load: a bundle requires every member's top level before any
// member's tests run, so a load-time patch would capture a co-bundled sibling's stub and stay live
// through its tests. Inside a member's own `describe()` a top-level `before()` runs after every member
// has loaded and just before this member's tests, and `after()` just after them
// (tools/test-bundle-entry.js:130-134).
const sent = [];
const diagnostics = [];
const auditRows = [];
let realSend;
let realRecordDiagnostic;
before(() => {
  realSend = wsOutbound._wsSend;
  realRecordDiagnostic = wsOutbound.recordSessionDiagnostic;
  wsOutbound._wsSend = (ws, raw) => { sent.push(raw); };
  wsOutbound.recordSessionDiagnostic = (id, event, details = {}) => {
    diagnostics.push({ sessionId: id, event, details });
    return null;
  };
});

/**
 * Wire the production module's collaborators onto the server state and hand back the pinned limiter.
 * Nothing is re-implemented: the rule table, the bucket selector and the rule evaluator are the real
 * modules; only the clock is pinned (`check(kind, key, T0)`), so a token count is exactly burst - draws.
 */
function buildHarness() {
  sent.length = 0;
  diagnostics.length = 0;
  auditRows.length = 0;
  const limiter = new AuthRateLimiter();
  S.getWsAuthRule = getWsAuthRule;
  S.authorizeByRule = authorize;
  S.rateKindForRule = rateKindForRule;
  S.authRateLimiter = { check: (kind, key) => limiter.check(kind, key, T0) };
  S._wsMessageRateLimitFirstSeen = createFirstOccurrenceTracker({ cap: 1024 });
  S._wsMessageRateLimitThrottle = createDropThrottle({ threshold: 1, throttleMs: 30_000 });
  S.mobileAuthStore = { insertAudit: (db, row) => { auditRows.push(row); return row; } };
  S.dbModule = { getDb: () => ({}) };
  return limiter;
}

const peerSocket = () => ({ auth: PEER_AUTH, readyState: 1 });
const rateLimitAuditRows = () => auditRows.filter((row) => row.action === 'ws_rate_limit');
const bucketKeys = (limiter) => [...limiter.buckets.keys()];

after(() => {
  wsOutbound._wsSend = realSend;
  wsOutbound.recordSessionDiagnostic = realRecordDiagnostic;
});

test('the four relayed rows declare `session-sync`, and its bucket is {120/min, burst 30}', () => {
  assert.equal(RATE_KIND_SESSION_SYNC, 'session-sync', 'the kind the selector and rateKeyFor key on');
  assert.deepEqual(DEFAULT_LIMITS[RATE_KIND_SESSION_SYNC], { refillPerMinute: 120, burst: 30 },
    'the per-session bucket — ~2/s of sync traffic per session, burst 30 = a reconnect fan-in');
  // The pre-existing buckets are untouched (the `default` bucket keeps its current size).
  assert.deepEqual(DEFAULT_LIMITS.default, { refillPerMinute: 600, burst: 300 });
  assert.deepEqual(DEFAULT_LIMITS.peer, { refillPerMinute: 600, burst: 120 });
  assert.deepEqual(DEFAULT_LIMITS.receipt, { refillPerMinute: 1800, burst: 300 });

  for (const type of SESSION_SYNC_TYPES) {
    const rule = getWsAuthRule(type);
    assert.ok(rule, `${type} has a WS auth rule`);
    assert.equal(rule.rateKind, RATE_KIND_SESSION_SYNC, `${type} declares the session-sync kind`);
    // Additive only: the tuple every other caller is evaluated against is byte-for-byte what it was.
    assert.equal(rule.scope, 'read', `${type} scope unchanged`);
    assert.equal(rule.mutation, false, `${type} mutation unchanged`);
    assert.equal(rule.stepUp, 'never', `${type} step-up unchanged`);
    assert.equal(rule.peerControl, true, `${type} peerControl unchanged`);
    // The selector reads the declaration regardless of the caller it is handed (no hub needed).
    assert.equal(rateKindForRule(rule, type, PEER_AUTH), RATE_KIND_SESSION_SYNC, `${type} (hub bearer)`);
    assert.equal(rateKindForRule(rule, type, null), RATE_KIND_SESSION_SYNC, `${type} (no auth)`);
    assert.equal(rateKindForRule(rule, type, { scopes: new Set(['read']) }), RATE_KIND_SESSION_SYNC,
      `${type} (plain device)`);
  }

  // The rows that must NOT move keep today's bucket for the same hub bearer.
  assert.equal(rateKindForRule(getWsAuthRule('list'), 'list', PEER_AUTH), RATE_KIND_DEFAULT);
  assert.equal(rateKindForRule(getWsAuthRule('view'), 'view', PEER_AUTH), RATE_KIND_DEFAULT);
  // `input` moved off the shared `peer` bucket to its own per-session `terminal-input` kind
  // (asserted in detail by tests/auth-rate-limit.test.js); every other mutating relay row keeps `peer`.
  assert.equal(rateKindForRule(getWsAuthRule('input'), 'input', PEER_AUTH), RATE_KIND_TERMINAL_INPUT);
  assert.equal(rateKindForRule(getWsAuthRule('interrupt-session'), 'interrupt-session', PEER_AUTH), 'peer',
    '`interrupt-session` keeps the wide peer bucket');
  assert.equal(rateKindForRule(getWsAuthRule('ack'), 'ack', PEER_AUTH), RATE_KIND_CREDIT);
  assert.equal(rateKindForRule(getWsAuthRule('frame-receipt'), 'frame-receipt', PEER_AUTH), RATE_KIND_RECEIPT);
});

test('rateKeyFor gives a session-sync message its own per-session bucket, everyone else the principal key', () => {
  assert.equal(rateKeyFor(RATE_KIND_SESSION_SYNC, PRINCIPAL_KEY, 's-7'), `${PRINCIPAL_KEY}\0s-7`);
  // No session id => the bare principal key; the caller charges that case to `default` (never unbounded).
  assert.equal(rateKeyFor(RATE_KIND_SESSION_SYNC, PRINCIPAL_KEY, ''), PRINCIPAL_KEY);
  assert.equal(rateKeyFor(RATE_KIND_SESSION_SYNC, PRINCIPAL_KEY, undefined), PRINCIPAL_KEY);
  for (const kind of [RATE_KIND_DEFAULT, RATE_KIND_RECEIPT, 'peer', 'mutation', 'admin', RATE_KIND_CREDIT]) {
    assert.equal(rateKeyFor(kind, PRINCIPAL_KEY, 's-7'), PRINCIPAL_KEY, `${kind} keeps the principal key`);
  }
  // Two different sessions of the SAME principal can never share a bucket, and neither can two principals.
  assert.notEqual(rateKeyFor(RATE_KIND_SESSION_SYNC, PRINCIPAL_KEY, 's-1'),
    rateKeyFor(RATE_KIND_SESSION_SYNC, PRINCIPAL_KEY, 's-2'));
  assert.notEqual(rateKeyFor(RATE_KIND_SESSION_SYNC, 'device-a', 's-1'),
    rateKeyFor(RATE_KIND_SESSION_SYNC, 'device-b', 's-1'));
});

test('66 sessions x 4 session-sync messages from ONE principal inside 1 s are ALL admitted', () => {
  const limiter = new AuthRateLimiter();
  let admitted = 0;
  for (let index = 0; index < HUB_SESSIONS; index += 1) {
    // The whole hub reconnect burst happens inside one second: 10 ms apart, the last at T0 + 650 ms.
    const at = T0 + index * 10;
    for (const type of SESSION_SYNC_TYPES) {
      const decision = limiter.check(RATE_KIND_SESSION_SYNC, sessionSyncKey(index), at);
      assert.equal(decision.ok, true, `${type} for ${sessionId(index)} is admitted (session ${index + 1})`);
      admitted += 1;
    }
  }
  assert.equal(admitted, HUB_SESSIONS * SESSION_SYNC_TYPES.length, 'all 264 messages went through');
  const keys = bucketKeys(limiter);
  assert.equal(keys.length, HUB_SESSIONS, 'exactly one bucket per session — the hub no longer shares one');
  assert.ok(keys.every((key) => key.startsWith(`${RATE_KIND_SESSION_SYNC}:`)),
    `every bucket is a session-sync bucket (saw ${keys.slice(0, 3).join(', ')})`);
  assert.equal(keys.filter((key) => key.includes('\0')).length, HUB_SESSIONS,
    'each key is the composite <principal>\\0<sessionId>');
});

test('40 session-sync messages for ONE session inside 1 s are refused from the 31st, and other sessions are untouched', () => {
  const limiter = new AuthRateLimiter();
  const key = sessionSyncKey(3);
  for (let i = 0; i < 30; i += 1) {
    assert.equal(limiter.check(RATE_KIND_SESSION_SYNC, key, T0).ok, true,
      `message ${i + 1} is inside the burst of ${DEFAULT_LIMITS[RATE_KIND_SESSION_SYNC].burst}`);
  }
  const refusals = [];
  for (let i = 31; i <= 40; i += 1) {
    refusals.push(limiter.check(RATE_KIND_SESSION_SYNC, key, T0));
  }
  assert.deepEqual(refusals.map((d) => d.ok), new Array(10).fill(false),
    'the 31st message at the same instant is refused, and so are the 9 after it');
  assert.ok(refusals.every((d) => d.code === 'rate_limited' && d.retryAfterMs > 0),
    'every refusal is a retryable 429 with the wait it implies');

  // The containment: another session of the same principal is a different bucket, so one session's
  // overflow can never starve a sibling — the whole point of keying per session.
  assert.equal(limiter.check(RATE_KIND_SESSION_SYNC, sessionSyncKey(4), T0).ok, true,
    'session s-4 is unaffected by s-3 exhausting its own bucket');
});

test('`ack` is still credit, `frame-receipt` still receipt, and no HTTP rule declares session-sync', () => {
  const ack = getWsAuthRule('ack');
  assert.equal(ack.rateKind, RATE_KIND_CREDIT);
  assert.equal(rateKindForRule(ack, 'ack', null), RATE_KIND_CREDIT, 'credit short-circuits before any bucket');
  const receipt = getWsAuthRule('frame-receipt');
  assert.equal(receipt.rateKind, RATE_KIND_RECEIPT);
  assert.equal(rateKindForRule(receipt, 'frame-receipt', PEER_AUTH), RATE_KIND_RECEIPT);

  // `session-sync` is a WS-only declaration: an HTTP rule never carries it, so `_rateLimitDecision`'s 4th argument
  // is never set on the HTTP path (server/parts/11-authorize-ws.js:539 passes `url.pathname` only).
  const flagged = HTTP_AUTH_RULES.filter((r) => r.rateKind === RATE_KIND_SESSION_SYNC);
  assert.deepEqual(flagged.map((r) => `${r.method} ${r.path}`), [], 'no HTTP rule declares session-sync');
  // …and the HTTP call site keeps its 3-argument shape, so an HTTP decision is byte-identical.
  assert.equal(rateKeyFor(RATE_KIND_DEFAULT, 'ip-key', undefined), 'ip-key');
});

test('(shipped path): the dispatch site charges a relayed attach/keyframe/bootstrap per SESSION', () => {
  const limiter = buildHarness();
  const ws = peerSocket();
  for (let index = 0; index < HUB_SESSIONS; index += 1) {
    for (const type of SESSION_SYNC_TYPES) {
      assert.equal(authorizeWs._authorizeWsMessageValidated(ws, type, sessionId(index)), true,
        `${type} for ${sessionId(index)} is admitted by the shipped path`);
    }
  }
  assert.deepEqual(sent, [], 'not one refusal frame went on the socket for the whole hub burst');
  const keys = bucketKeys(limiter);
  assert.equal(keys.length, HUB_SESSIONS, 'the box opened one bucket per session, not one for the hub');
  assert.ok(keys.every((key) => key.startsWith(`${RATE_KIND_SESSION_SYNC}:`) && key.includes('\0')),
    `every bucket is per session (saw ${keys.slice(0, 2).join(', ')})`);
  assert.ok(keys.includes(`${RATE_KIND_SESSION_SYNC}:${PRINCIPAL_KEY}\0${sessionId(0)}`),
    'the bucket key is exactly <principal>\\0<sessionId> — the id the message named');
});

test('(shipped path): 40 messages for ONE session refuse from the 31st, with the refusal payload', () => {
  const limiter = buildHarness();
  const ws = peerSocket();
  for (let i = 0; i < 30; i += 1) {
    assert.equal(authorizeWs._authorizeWsMessageValidated(ws, 'attach', sessionId(1)), true,
      `attach ${i + 1} is inside the per-session burst`);
  }
  assert.equal(authorizeWs._authorizeWsMessageValidated(ws, 'attach', sessionId(1)), false,
    'the 31st attach for this one session is refused');
  assert.equal(authorizeWs._authorizeWsMessageValidated(ws, 'keyframe-req', sessionId(1)), false,
    'and the refusal is per SESSION, not per type — its keyframe-req shares the same bucket');
  assert.equal(authorizeWs._authorizeWsMessageValidated(ws, 'attach', sessionId(2)), true,
    'a sibling session is untouched (containment)');

  assert.deepEqual(sent.map((raw) => JSON.parse(raw)), [
    { type: 'auth-error', messageType: 'attach', code: 'rate_limited', id: sessionId(1) },
    { type: 'auth-error', messageType: 'keyframe-req', code: 'rate_limited', id: sessionId(1) },
  ], 'a non-receipt refusal still answers the sender, naming the session it carried');
  const rows = rateLimitAuditRows();
  assert.equal(rows.length, 2, 'both refusals kept their audit row');
  assert.deepEqual(rows.map((row) => row.wsType), ['attach', 'keyframe-req'],
    'the audit row names the message type that was refused');
  assert.deepEqual([...new Set(rows.map((row) => row.decision))], ['rate_limited']);
  assert.deepEqual([...new Set(rows.map((row) => row.code))], ['rate_limited']);
  const keys = bucketKeys(limiter);
  assert.equal(keys.includes(`${RATE_KIND_SESSION_SYNC}:${PRINCIPAL_KEY}\0${sessionId(2)}`), true,
    'the sibling session opened its own bucket');
  assert.equal(keys.filter((key) => key.includes('\0')).length, 2, 'exactly the two sessions that sent');
});

test('(shipped path): a session-sync message naming NO session is charged as `default`, never unbounded', () => {
  const limiter = buildHarness();
  const ws = peerSocket();
  const burst = DEFAULT_LIMITS.default.burst;
  for (let i = 0; i < burst; i += 1) {
    assert.equal(authorizeWs._authorizeWsMessageValidated(ws, 'attach', ''), true,
      `attach ${i + 1} draws from the hub-wide default bucket`);
  }
  assert.equal(authorizeWs._authorizeWsMessageValidated(ws, 'attach', ''), false,
    'and the 301st inside the same instant is refused — the bucket still bounds a session-less message');
  assert.deepEqual(bucketKeys(limiter), [`${RATE_KIND_DEFAULT}:${PRINCIPAL_KEY}`],
    'the key is the bare principal in the `default` bucket — no session-sync bucket was opened');
});

test('(shipped path): the dispatch site charges a relayed `input` per (principal, session), never the shared peer bucket', () => {
  // The incident's own pattern: one `input` frame per character. The dispatch site already has the
  // session id, so the terminal-input kind must reach the per-session bucket (proving the
  // `_rateLimitDecision` per-session gate covers it, exactly as for session-sync). 190 keystrokes
  // inside one second must all be admitted (burst 600), and a sibling session opens its own bucket.
  const limiter = buildHarness();
  const ws = peerSocket();
  for (let i = 0; i < 190; i += 1) {
    assert.equal(authorizeWs._authorizeWsMessageValidated(ws, 'input', sessionId(0)), true,
      `keystroke ${i + 1}/190 is admitted by the shipped path`);
  }
  assert.equal(authorizeWs._authorizeWsMessageValidated(ws, 'input', sessionId(1)), true,
    'a sibling session is admitted into its own bucket');
  assert.deepEqual(sent, [], 'not one keystroke refusal went on the socket');
  const keys = bucketKeys(limiter);
  assert.ok(keys.includes(`${RATE_KIND_TERMINAL_INPUT}:${PRINCIPAL_KEY}\0${sessionId(0)}`),
    `the bucket key is exactly <principal>\\0<sessionId> (saw ${keys.join(', ')})`);
  assert.ok(keys.includes(`${RATE_KIND_TERMINAL_INPUT}:${PRINCIPAL_KEY}\0${sessionId(1)}`),
    'and the sibling session opened its own terminal-input bucket');
  assert.equal(keys.some((key) => key.startsWith('peer:')), false,
    'no keystroke was charged to the shared peer bucket (the root cause)');
});

test('regression meta: without the declaration the same 40 messages share ONE hub-wide bucket and are all admitted', () => {
  // The pre-change `attach` row, constructed here exactly as lib/auth-rules/init/01.js declared it before
  // this change (scope/mutation/stepUp/peerControl and NO rateKind). Reproducing the defect against
  // today's `_rateLimitDecision` is what proves the assertions above would catch a regression.
  const legacyAttach = Object.freeze({ scope: 'read', mutation: false, stepUp: 'never', peerControl: true });
  assert.equal(rateKindForRule(legacyAttach, 'attach', PEER_AUTH), RATE_KIND_DEFAULT,
    'without the flag the row falls back into the hub-wide `default` bucket — the root cause');

  const limiter = buildHarness();
  let admitted = 0;
  for (let i = 0; i < 40; i += 1) {
    const decision = authorizeWs._rateLimitDecision(PEER_AUTH, legacyAttach, 'attach', sessionId(9));
    if (decision.ok) admitted += 1;
    assert.equal(decision.kind, RATE_KIND_DEFAULT, 'the legacy row is charged to `default`');
  }
  assert.equal(admitted, 40,
    'all 40 are admitted without the declaration — the per-session refusal above is the behaviour this change adds');
  assert.deepEqual(bucketKeys(limiter), [`${RATE_KIND_DEFAULT}:${PRINCIPAL_KEY}`],
    'one bucket for the whole hub, keyed by the single principal — the defect this change removes');
  // A `session-sync` row through the same function does open the per-session bucket (the seam is the
  // 4th argument, and this is the assertion that would fail if the dispatch site stopped passing it).
  const perSession = buildHarness();
  assert.equal(authorizeWs._rateLimitDecision(PEER_AUTH, getWsAuthRule('attach'), 'attach', sessionId(9)).ok, true);
  assert.deepEqual(bucketKeys(perSession), [`${RATE_KIND_SESSION_SYNC}:${PRINCIPAL_KEY}\0${sessionId(9)}`],
    'the same call with the real row and a session id opens the per-session bucket');
});

test('eviction: refilled per-session buckets are pruned, so per-session keys cannot grow the Map without bound', () => {
  const { AuthRateLimiter: Limiter } = require('../lib/auth-rate-limit');
  const limiter = new Limiter();
  const t0 = 1_000_000;
  for (let i = 0; i < 2000; i += 1) limiter.check('session-sync', `principal-x\0session-${i}`, t0);
  assert.ok(limiter.buckets.size > 256, 'buckets accumulate while they are not yet refilled');
  // 30 tokens refill at 120/min => a bucket one token short is full again 0.5 s later.
  const later = t0 + 60_000;
  for (let i = 0; i < 600; i += 1) limiter.check('session-sync', 'principal-x\0session-fresh', later);
  assert.ok(limiter.buckets.size < 10, `full buckets were pruned (size ${limiter.buckets.size})`);
  // A pruned bucket is recreated full: the next check for an old session is admitted.
  assert.equal(limiter.check('session-sync', 'principal-x\0session-1', later).ok, true);
});
