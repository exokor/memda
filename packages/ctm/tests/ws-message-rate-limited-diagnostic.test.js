'use strict';

// A refused WS message names the session it named.
//
// server.js cannot be `require`d by a test (it boots the server on load, and exports nothing), so —
// like tests/broadcast-serialize.test.js / tests/chunked-activation-writes.test.js — this file
// extracts the production source text by name and runs it in a `vm` context with the module's
// collaborators injected. Nothing is re-implemented here: the two tracker consts and
// `_noteWsMessageRateLimited` are the real strings from server.js, and the
// `createDropThrottle`/`createFirstOccurrenceTracker`/`rateKindForRule`/`AuthRateLimiter` they use
// are the real modules, so this drives today's limits (default bucket 600/min, burst 300).
//
// The clock is pinned (tools/test-timing-lint): `_rateLimitDecision` calls
// `authRateLimiter.check(kind, key)`, whose default `atMs = Date.now()`; the wrapper below fixes
// `atMs`, so the token count is exactly burst - calls no matter how long the loop takes.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { extractFunctionSource } = require('./helpers/source-slice');
const { AuthRateLimiter, RATE_EXEMPT_OWNER_PRINCIPAL, RATE_KIND_CREDIT, RATE_KIND_TERMINAL_INPUT, isOwnerPrincipal, rateKeyFor, rateKindForRule } = require('../lib/auth-rate-limit');
const { getWsAuthRule } = require('../lib/auth-rules');
const { createDropThrottle, createFirstOccurrenceTracker } = require('../lib/state-sync/drop-throttle');

const SERVER_PATH = path.resolve(__dirname, '..', 'server.js');
const SERVER_SOURCE = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
const T0 = 1_700_000_000_000;

/** The first-occurrence block (both tracker consts + `_noteWsMessageRateLimited`) exactly as server.js defines it. */
function notifierBlockSource() {
  const fn = extractFunctionSource(SERVER_SOURCE, '_noteWsMessageRateLimited', { kind: 'function', sourcePath: SERVER_PATH });
  const start = SERVER_SOURCE.indexOf('const _wsMessageRateLimitFirstSeen');
  assert.ok(start > 0, 'server.js must declare the first-occurrence tracker');
  assert.ok(start < fn.start, 'the tracker consts must be declared above _noteWsMessageRateLimited');
  return SERVER_SOURCE.slice(start, fn.end);
}

/** Instantiate the extracted notifier with a capturing diagnostic sink and console. */
function buildNotifier() {
  const rows = [];
  const warns = [];
  const context = {
    createFirstOccurrenceTracker,
    createDropThrottle,
    // `details` is minted inside the vm realm; re-home it so a strict deepEqual compares values.
    recordSessionDiagnostic: (sessionId, event, details) => rows.push({ sessionId, event, details: { ...details } }),
    console: { warn: (line) => warns.push(line) },
  };
  vm.runInNewContext(`${notifierBlockSource()}\nthis.note = _noteWsMessageRateLimited;`, context);
  return { rows, warns, note: context.note };
}

/** `_rateLimitDecision` from server.js, with the real bucket selector and a clock-pinned limiter. */
function buildRateLimitDecision(limiter, atMs = T0) {
  const fn = extractFunctionSource(SERVER_SOURCE, '_rateLimitDecision', { kind: 'function', sourcePath: SERVER_PATH });
  const context = {
    RATE_KIND_CREDIT,
    // The per-session `terminal-input` bucket the function now keys through rateKeyFor.
    RATE_KIND_TERMINAL_INPUT,
    // Owner-principal exemption (owner-principal-rate-limit-removal): the
    // extracted function now short-circuits on `isOwnerPrincipal(auth)`, so the real predicate and its
    // kind constant ride the vm context. `PEER_AUTH` below carries no `source`, so it is a NON-owner
    // principal and every bucket assertion in this file is unchanged.
    RATE_EXEMPT_OWNER_PRINCIPAL,
    isOwnerPrincipal,
    rateKeyFor,
    rateKindForRule,
    authRateLimiter: { check: (kind, key) => limiter.check(kind, key, atMs) },
  };
  vm.runInNewContext(`${fn.text}\nthis.decide = _rateLimitDecision;`, context);
  return context.decide;
}

// A hub relay's peer-control principal: the wide `peer` bucket selector sees the scope, and
// records the principal kind as 'peer'.
const PEER_AUTH = Object.freeze({
  isLoopback: false,
  deviceId: 'hub-peer-device-1',
  ts: 1234,
  scopes: new Set(['read', 'peer-control']),
  principal: { kind: 'peer' },
});

function firstRows(rows) {
  return rows.filter((r) => r.event === 'ws-message-rate-limited-first');
}

function throttledRows(rows) {
  return rows.filter((r) => r.event === 'ws-message-rate-limited');
}

// `ack` is flow-control credit (never bucketed), so these scenarios drive `list`, a WS type
// deliberately left in the `default` bucket.
test('380 `list` authorizations (80 refused) for one peer-control session record exactly one first-seen row and one throttled row naming that session', () => {
  const limiter = new AuthRateLimiter();
  const decide = buildRateLimitDecision(limiter);
  const { rows, warns, note } = buildNotifier();
  const rule = getWsAuthRule('list');
  assert.ok(rule, '`list` has a WS auth rule');

  let allowed = 0;
  let refused = 0;
  for (let i = 0; i < 380; i += 1) {
    const decision = decide(PEER_AUTH, rule, 'list');
    if (decision.ok) {
      allowed += 1;
      assert.equal(decision.kind, 'default', 'an allowed decision still names its bucket');
      continue;
    }
    refused += 1;
    assert.equal(decision.status, 429, 'a refusal keeps the 429 status the transport reads');
    assert.equal(decision.code, 'rate_limited');
    assert.equal(decision.kind, 'default', 'the refusal names the bucket it was charged to');
    note('S1', 'list', decision.kind, 'peer');
  }

  assert.equal(allowed, 300, 'today\'s default bucket allows its burst of 300 list authorizations');
  assert.equal(refused, 80, 'the remaining 80 are refused — the silent loss these diagnostics make visible');

  const first = firstRows(rows);
  assert.equal(first.length, 1, 'exactly one first-seen row per (session, wsType)');
  assert.deepEqual(first[0], {
    sessionId: 'S1',
    event: 'ws-message-rate-limited-first',
    details: { wsType: 'list', rateKind: 'default', principalKind: 'peer' },
  });

  const throttled = throttledRows(rows);
  assert.ok(throttled.length >= 1, 'at least one throttled row for the session');
  assert.equal(throttled.length, 1, 'the 30 s throttle collapses the whole burst into one row');
  assert.deepEqual(throttled[0], {
    sessionId: 'S1',
    event: 'ws-message-rate-limited',
    details: { wsType: 'list', rateKind: 'default', principalKind: 'peer', count: 2 },
  }, 'the throttled row carries the bucket, the principal and the window count');

  assert.equal(warns.length, 1, 'the console line is written only when the throttled row is');
  assert.equal(warns[0], '[ws-rate-limit] session=S1 type=list kind=default principal=peer count=2');
});

test('a second session gets its own first-seen row, and an empty session id records nothing', () => {
  const limiter = new AuthRateLimiter();
  const decide = buildRateLimitDecision(limiter);
  const { rows, warns, note } = buildNotifier();
  const rule = getWsAuthRule('list');
  const refusalFor = () => {
    for (let i = 0; i < 380; i += 1) {
      const decision = decide(PEER_AUTH, rule, 'list');
      if (!decision.ok) return decision;
    }
    throw new Error('expected the 380 lists to exhaust the bucket');
  };

  const first = refusalFor();
  note('S1', 'list', first.kind, 'peer');
  note('S1', 'list', first.kind, 'peer');

  // A DIFFERENT session's refusal is its own first-seen row (the tracker is keyed by session+type).
  note('S2', 'list', first.kind, 'peer');

  // A message that named no session records nothing at all — not even a throttled row.
  const rowsBefore = rows.length;
  const warnsBefore = warns.length;
  note('', 'list', first.kind, 'peer');
  note('', 'list', first.kind, 'peer');
  assert.equal(rows.length, rowsBefore, 'an empty session id is a no-op');
  assert.equal(warns.length, warnsBefore, 'and it never writes a console line');

  assert.deepEqual(firstRows(rows).map((r) => r.sessionId), ['S1', 'S2'],
    'each session gets exactly one first-seen row');
  assert.deepEqual(throttledRows(rows).map((r) => [r.sessionId, r.details.count]),
    [['S1', 2]], 'only S1 reached the throttle\'s second refusal in its window');
});

test('the dispatch site passes the session the message named, and the refusal path derives the principal kind', () => {
  // The two wirings the vm-extracted pieces above cannot prove (they are inside the WS dispatch
  // closure and `_authorizeWsMessageValidated`, neither of which is callable from a test).
  const fn = extractFunctionSource(SERVER_SOURCE, '_authorizeWsMessageValidated', { kind: 'function', sourcePath: SERVER_PATH });
  assert.match(fn.text, /_noteWsMessageRateLimited\(sessionId, msgType, rateDecision\.kind,/,
    'the refusal path reports the bucket from the rate decision');
  assert.match(fn.text, /scopes\.has\('peer-control'\)/,
    'a peer-control principal is reported as `peer`');
  assert.match(fn.text, /auth\.principal\?\.kind \|\| 'device'/,
    'every other principal falls back to its own kind, then `device`');

  assert.match(SERVER_SOURCE,
    /_authorizeWsMessage\(ws, msg\.type, String\(msg\.id \|\| msg\.sessionId \|\| ''\)\)/,
    'the WS dispatch names the session the refused message carried');
});

test('the box names the refused session in the `auth-error` payload it sends, and only when it has one', () => {
  // The seam is blind without this: the hub's `_frameSessionId(frame)` reads `frame.id || frame.sessionId`,
  // so a refusal that does not carry `id` is counted under sessionId '' and names no session. This
  // drives the REAL `_sendWsAuthFailure` text with an injected transport.
  const fn = extractFunctionSource(SERVER_SOURCE, '_sendWsAuthFailure', { kind: 'function', sourcePath: SERVER_PATH });
  const sent = [];
  const context = { _wsSend: (ws, raw) => sent.push(JSON.parse(raw)) };
  vm.runInNewContext(`${fn.text}\nthis.send = _sendWsAuthFailure;`, context);
  const ws = {};

  // Both refusal sites in `_authorizeWsMessageValidated` hand the session over — the rate-limit one...
  context.send(ws, { ok: false, code: 'rate_limited' }, 'ack', 'S1');
  assert.deepEqual(sent[0], { type: 'auth-error', messageType: 'ack', code: 'rate_limited', id: 'S1' },
    'the box tells the hub which session it refused');

  // ...and the authorization-denied one.
  context.send(ws, { ok: false, code: 'forbidden' }, 'submit-prompt', 'S2');
  assert.deepEqual(sent[1], { type: 'auth-error', messageType: 'submit-prompt', code: 'forbidden', id: 'S2' });

  // Every caller with no session in hand (handshake, revalidation close) keeps today's payload exactly:
  // no `id` KEY at all, not `id: ''`.
  context.send(ws, { ok: false, code: 'device_token_revoked' }, 'ack');
  assert.deepEqual(sent[2], { type: 'auth-error', messageType: 'ack', code: 'device_token_revoked' });
  assert.equal(Object.prototype.hasOwnProperty.call(sent[2], 'id'), false,
    'an empty session id adds no `id` key — the payload shape is byte-identical to before');

  const validated = extractFunctionSource(SERVER_SOURCE, '_authorizeWsMessageValidated', { kind: 'function', sourcePath: SERVER_PATH }).text;
  assert.match(validated, /_sendWsAuthFailure\(ws, decision, msgType, sessionId\)/,
    'the authorization-denied site passes the session');
  assert.match(validated, /_sendWsAuthFailure\(ws, rateDecision, msgType, sessionId\)/,
    'the rate-limit site passes the session');
  assert.equal((validated.match(/_sendWsAuthFailure\(/g) || []).length, 2,
    '`_authorizeWsMessageValidated` has exactly these two refusal sites');

  // The third caller (`_closeWsAuthRevalidationFailure`, a device-token revalidation close that has no
  // session in hand) is untouched: still three arguments, so its payload is unchanged.
  const revalidation = extractFunctionSource(SERVER_SOURCE, '_closeWsAuthRevalidationFailure', { kind: 'function', sourcePath: SERVER_PATH }).text;
  assert.match(revalidation, /_sendWsAuthFailure\(ws, decision, msgType\);/,
    'the revalidation-close caller keeps the unchanged three-argument form');
});
