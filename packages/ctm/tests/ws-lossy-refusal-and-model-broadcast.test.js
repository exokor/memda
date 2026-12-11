'use strict';
// @test-inputs: ../server.js ../server/

// The lossy-refusal path and the debounced model broadcast.
//
// The box refuses `frame-receipt` messages from the hub once the rate limit trips
// (`ctm_auth_audit`: `ws_rate_limit · frame-receipt · rate_limited`), and every refusal was answered
// with an `auth-error` frame — which the hub routes back down to the page and the page ignores. The
// `receipt` bucket is lossy telemetry by construction, so the refusal is dropped silently on the WS
// path; the audit row and the first-seen rate-limit diagnostic are KEPT, and a process-lifetime counter keyed by rate
// kind records the drop. Every other kind (auth failures included) is byte-identical to before.
//
// The model runtime's `broadcast` callback was wired `broadcastSessionList(true…)`
// — immediate + fresh — so every completed assistant turn rebuilt the whole session list, skipping the
// 200 ms debounce. It is now the debounced path; that
// is CORRECT because the payload memo key already includes `model_state.revision`
// (lib/broadcast-payload-memo.js:116), which is what advances on a completed turn.
//
// The behavioural half drives the SHIPPED module (server/parts/11-authorize-ws.js), not a copy: the
// refusal branch, the audit writer, the rate-limit diagnostic notifier and the bucket selector are the production ones.
// Its two outbound collaborators are replaced (wsOutbound._wsSend / recordSessionDiagnostic) because
// the real ones need a booted server — the seam the refusal path reaches them through is the module
// object, so the captured bytes are exactly what a refusal would put on the socket. The clock is
// pinned: `authRateLimiter.check` is called with an injected `atMs`, so a token count is exactly
// burst - calls no matter how long the loop takes.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const S = require('../server/state');
const wsOutbound = require('../server/parts/01-ws-outbound');
const authorizeWs = require('../server/parts/11-authorize-ws');
const { AuthRateLimiter, DEFAULT_LIMITS, RATE_KIND_RECEIPT, RATE_KIND_TERMINAL_INPUT, rateKindForRule } = require('../lib/auth-rate-limit');
const { authorize, getWsAuthRule } = require('../lib/auth-rules');
const { createDropThrottle, createFirstOccurrenceTracker } = require('../lib/state-sync/drop-throttle');
const { readLogicalSource } = require('./helpers/source-slice');
const { projectDirs } = require('../../../tools/lib-repo-layout');

const ROOT = path.join(__dirname, '..');
const REPO_ROOT = path.join(__dirname, '..', '..', '..');
// The layout, never a spelling of it (tools/layout-literal-lint.js): this project's directory is the
// ctm directory of the one layout table — the tools checkout's spelling there, `packages/ctm` in the export.
const CTM_DIR = projectDirs(REPO_ROOT).ctm;
const T0 = 1_700_000_000_000;
const RECEIPT_BURST = DEFAULT_LIMITS.receipt.burst;
// A relayed `input` is charged per SESSION to `terminal-input`, not the hub-wide `peer`
// bucket — so the `input` burst loop below fills the terminal-input bucket.
const TERMINAL_INPUT_BURST = DEFAULT_LIMITS['terminal-input'].burst;

// A hub relay's peer-control principal: non-loopback, so the limiter applies, and `peer`-scoped, so
// `input` is charged to the wide peer bucket (lib/auth-rate-limit.js).
const PEER_AUTH = Object.freeze({
  authenticated: true,
  isLoopback: false,
  deviceId: 'hub-peer-device-1',
  ts: 1234,
  scopes: new Set(['read', 'respond', 'peer-control']),
  principal: { kind: 'peer' },
});

// The transport + diagnostic seam, captured instead of sent (see the header). The patch is applied in
// `before()`, NOT at module load: a bundle requires every member's top level before any member's tests
// run, so a load-time patch would capture a co-bundled sibling's stub and stay live through its tests.
// Inside a member's own `describe()` a top-level `before()` runs after every member has loaded and just
// before this member's tests, and `after()` just after them (tools/test-bundle-entry.js:130-134).
const sent = [];
const diagnostics = [];
const auditRows = [];
let realSend;
let realRecordDiagnostic;
before(() => {
  realSend = wsOutbound._wsSend;
  realRecordDiagnostic = wsOutbound.recordSessionDiagnostic;
  wsOutbound._wsSend = (ws, raw) => { sent.push(raw); };
  wsOutbound.recordSessionDiagnostic = (sessionId, event, details = {}) => {
    diagnostics.push({ sessionId, event, details });
    return null;
  };
});
after(() => {
  wsOutbound._wsSend = realSend;
  wsOutbound.recordSessionDiagnostic = realRecordDiagnostic;
});

/**
 * Wire the production module's collaborators onto the server state and hand back the pinned limiter.
 * Nothing is re-implemented: the rule table, the bucket selector and the rule evaluator are the real
 * modules, so this drives today's limits (receipt 1800/min burst 300, peer 600/min burst 120).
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

/** A socket whose only relevant field is the auth the dispatcher attached (`_ctmRequest` is optional). */
function peerSocket() {
  return { auth: PEER_AUTH, readyState: 1 };
}

function rateLimitAuditRows() {
  return auditRows.filter((row) => row.action === 'ws_rate_limit');
}

test('a rate-limited `frame-receipt` puts NO frame on the socket, keeps its audit row and counts one drop', () => {
  buildHarness();
  const rule = getWsAuthRule('frame-receipt');
  assert.ok(rule, '`frame-receipt` has a WS auth rule');
  assert.equal(RATE_KIND_RECEIPT, 'receipt', 'the constant the drop branch keys on');
  assert.equal(rule.rateKind, RATE_KIND_RECEIPT, 'the row declares the receipt kind');
  assert.equal(rateKindForRule(rule, 'frame-receipt', PEER_AUTH), RATE_KIND_RECEIPT);
  const ws = peerSocket();

  // The bucket's whole burst is admitted (300 receipts), then the 301st inside the same instant is
  // refused — the shape one hub principal produces once it exceeds the receipt bucket.
  for (let i = 0; i < RECEIPT_BURST; i += 1) {
    assert.equal(authorizeWs._authorizeWsMessageValidated(ws, 'frame-receipt', 'S1'), true,
      `receipt ${i + 1} is inside the burst of ${RECEIPT_BURST}`);
  }
  const before = authorizeWs.getWsSilentRateLimitDrops().receipt || 0;

  assert.equal(authorizeWs._authorizeWsMessageValidated(ws, 'frame-receipt', 'S1'), false,
    'the 301st receipt is refused');
  assert.equal(authorizeWs._authorizeWsMessageValidated(ws, 'frame-receipt', 'S1'), false,
    'and so is the one after it');
  assert.deepEqual(sent, [], 'not one byte went on the socket for those refusals');
  assert.equal(authorizeWs.getWsSilentRateLimitDrops().receipt, before + 2,
    'the drops are counted by kind (process lifetime)');

  // The refusal is still recorded: the audit row keeps the bucket, the decision and the ws type.
  const rows = rateLimitAuditRows();
  assert.equal(rows.length, 2, 'the audit row is KEPT for a silently-dropped refusal');
  for (const row of rows) {
    assert.equal(row.decision, 'rate_limited');
    assert.equal(row.code, 'rate_limited');
    assert.equal(row.wsType, 'frame-receipt');
    assert.equal(row.scope, 'read');
    assert.equal(row.deviceTokenId, 'hub-peer-device-1');
  }

  // …and so is the first-seen diagnostic (`_noteWsMessageRateLimited` is untouched).
  const first = diagnostics.filter((d) => d.event === 'ws-message-rate-limited-first');
  assert.equal(first.length, 1, 'one first-seen row per (session, wsType)');
  assert.deepEqual(first[0], {
    sessionId: 'S1',
    event: 'ws-message-rate-limited-first',
    details: { wsType: 'frame-receipt', rateKind: 'receipt', principalKind: 'peer' },
  });
});

test('a rate-limited `input` still gets its `auth-error` frame, byte-identical to the untouched helper', () => {
  buildHarness();
  const rule = getWsAuthRule('input');
  assert.equal(rateKindForRule(rule, 'input', PEER_AUTH), RATE_KIND_TERMINAL_INPUT,
    'a relayed keystroke is charged per session, not the wide peer bucket');
  const ws = peerSocket();

  for (let i = 0; i < TERMINAL_INPUT_BURST; i += 1) {
    assert.equal(authorizeWs._authorizeWsMessageValidated(ws, 'input', 'S1'), true,
      `input ${i + 1} is inside the terminal-input burst of ${TERMINAL_INPUT_BURST}`);
  }
  const before = authorizeWs.getWsSilentRateLimitDrops();

  assert.equal(authorizeWs._authorizeWsMessageValidated(ws, 'input', 'S1'), false,
    `the ${TERMINAL_INPUT_BURST + 1}st input is refused`);
  assert.equal(sent.length, 1, 'a non-receipt refusal still answers the sender');
  assert.deepEqual(JSON.parse(sent[0]), {
    type: 'auth-error', messageType: 'input', code: 'rate_limited', id: 'S1',
  });
  assert.deepEqual(authorizeWs.getWsSilentRateLimitDrops(), before,
    'no silent-drop counter moves for a non-receipt kind');

  // Byte-identical to today's reply: the same helper, called directly with the same decision, emits
  // the same bytes — the refusal path is a call site, not a second payload spelling.
  authorizeWs._sendWsAuthFailure({}, { code: 'rate_limited' }, 'input', 'S1');
  assert.equal(sent[1], sent[0], 'the refusal frame is the unchanged `_sendWsAuthFailure` payload');
  assert.equal(sent[0], '{"type":"auth-error","messageType":"input","code":"rate_limited","id":"S1"}');
});

test('an authorization-denied message is untouched — it still gets its frame and no drop is counted', () => {
  buildHarness();
  const anonymous = { authenticated: false, isLoopback: false, scopes: new Set() };
  const before = authorizeWs.getWsSilentRateLimitDrops();

  assert.equal(authorizeWs._authorizeWsMessageValidated({ auth: anonymous, readyState: 1 }, 'submit-prompt', 'S2'), false);
  assert.equal(sent.length, 1, 'the auth-failure branch still answers');
  assert.deepEqual(JSON.parse(sent[0]), {
    type: 'auth-error', messageType: 'submit-prompt', code: 'unauthorized', id: 'S2',
  });
  assert.deepEqual(authorizeWs.getWsSilentRateLimitDrops(), before, 'the counter is about rate-limit drops only');
  const authRows = auditRows.filter((row) => row.action === 'ws_auth');
  assert.equal(authRows.length, 1, 'the auth-failure audit path is unchanged');
  assert.equal(authRows[0].decision, 'deny');
  assert.equal(authRows[0].code, 'unauthorized');
});

test('the silent-drop counter is exported and reads as a plain per-kind object', () => {
  buildHarness();
  const drops = authorizeWs.getWsSilentRateLimitDrops();
  assert.equal(Array.isArray(drops), false);
  assert.equal(typeof authorizeWs.getWsSilentRateLimitDrops, 'function',
    'a module-level counter with an exported getter (no diagnostics surface reads this file\'s counters)');
  assert.deepEqual(Object.keys(drops).filter((kind) => typeof drops[kind] !== 'number'), [],
    'every key maps to a numeric count');
});

test('the model runtime broadcast callback takes the DEBOUNCED path (server/init/04.js:551)', () => {
  const init04 = fs.readFileSync(path.join(ROOT, 'server', 'init', '04.js'), 'utf8');
  assert.match(init04,
    /broadcast: \(\) => heartbeatToken\.broadcastSessionList\(false, \{ reason: 'model-runtime-broadcast' \}\)/,
    'the model runtime\'s broadcast callback is the debounced one');
  assert.doesNotMatch(init04, /broadcastSessionList\(true, \{ reason: 'model-runtime-broadcast' \}\)/,
    'the immediate+fresh wiring that bypassed the 200 ms debounce is gone');
  // The sibling model-sync wiring (already debounced) is untouched, and the two reasons stay distinct.
  assert.match(init04, /broadcastSessionList\(false, \{ reason: 'model-sync-broadcast' \}\)/);

  // The assembled program a reader/test sees (`readLogicalSource` reassembles the split entry) carries
  // the same wiring — the change is not hidden behind the split reader's load-order view.
  const logical = readLogicalSource(`${CTM_DIR}/server.js`);
  assert.ok(logical.includes("broadcastSessionList(false, { reason: 'model-runtime-broadcast' })"),
    'the logical server.js carries the debounced wiring');
  assert.ok(!logical.includes("broadcastSessionList(true, { reason: 'model-runtime-broadcast' })"),
    'and no immediate model-runtime broadcast survives anywhere in it');
});

test('the payload memo key already carries model_state.revision — the debounced rebuild cannot serve the stale row', () => {
  const memo = fs.readFileSync(path.join(ROOT, 'lib', 'broadcast-payload-memo.js'), 'utf8');
  assert.match(memo, /s\.model_state\?\.revision \|\| 0/,
    'lib/broadcast-payload-memo.js:~116 folds the model revision into the memo key (cited, not changed)');
});
