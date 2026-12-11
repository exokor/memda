'use strict';

// Every private-scope identity read carries a deadline that cancels, and
// the queue loader's flag clear no longer waits on a verify.
//   *    readJSON passes signal: AbortSignal.timeout(readTimeoutMs) to the fetcher.
//   *    an aborted body read is a transport failure: { code, status: 0 }.
//   *    loadQpDraftForSession's finally clears the flag synchronously, first.
// See the clock-free tests follow-up.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { webcrypto } = require('node:crypto');

const {
  createPrivateStateScope,
  PRIVATE_SCOPE_READ_TIMEOUT_MS,
} = require('../public/js/private-state-scope');
const { createMobilePrivateApi } = require('../public/m/private-api');
const { extractFunctionSource } = require('./helpers/source-slice');

const APP_PATH = path.join(__dirname, '..', 'public', 'm', 'app.js');
const APP_SOURCE = fs.readFileSync(APP_PATH, 'utf8');
const INDEX_HTML_PATH = path.join(__dirname, '..', 'public', 'index.html');
const LOAD_FN_SIGNATURE = 'async function loadQpDraftForSession(';
const SYNCHRONOUS_CLEAR = 'if (isQpDraftLoadCurrent(sessionId, seq, owner) && qpDraftLoading) {';
const TEST_READ_TIMEOUT_MS = 30;

const OWNER_AUTH = Object.freeze({
  authenticated: true,
  source: 'microsoft-owner-session',
  principal: { kind: 'owner' },
  ownerSessionId: 'private-scope-read-timeout-owner',
  ownerGeneration: 3,
  isLoopback: false,
});

function testLocation() {
  return { origin: 'https://private-scope-read-timeout.test' };
}

function testStorage() {
  const backing = new Map();
  return {
    getItem: key => (backing.has(key) ? backing.get(key) : null),
    setItem: (key, value) => backing.set(key, String(value)),
    removeItem: key => backing.delete(key),
  };
}

function okResponse(payload) {
  return { ok: true, status: 200, json: async () => payload };
}

function authPayload() {
  return { ...OWNER_AUTH };
}

function manifestPayload() {
  const instanceId = 'private-scope-read-timeout-instance';
  return { ok: true, instanceId, identity: { instanceId } };
}

// The private scope reads ONE atomic identity payload from
// /api/auth/identity ({ ok, auth, manifest }) instead of the auth/manifest/auth
// fan-out.
function identityPayload() {
  return { ok: true, auth: authPayload(), manifest: manifestPayload() };
}

// A request that only ever leaves pending state by honouring the read signal,
// exactly as a real fetch with AbortSignal.timeout would.
function pendingUntilAborted(init) {
  return new Promise((_, reject) => {
    const signal = init && init.signal;
    if (!signal) return; // no signal: never settles (this is the regression the test catches)
    signal.addEventListener('abort', () => {
      const reason = signal.reason;
      const error = new Error('private-scope read aborted');
      error.name = reason && typeof reason.name === 'string' ? reason.name : 'AbortError';
      reject(error);
    }, { once: true });
  });
}

// Bounds a test-side await so a dropped signal fails loudly and fast instead of
// parking until the file timeout. The timer is always cleared.
async function settleWithin(promise, ms, label) {
  let timer = null;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} did not settle within ${ms} ms`)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

test('the read-timeout constant is exported for the client runtime', () => {
  assert.equal(typeof PRIVATE_SCOPE_READ_TIMEOUT_MS, 'number');
  assert.ok(Number.isFinite(PRIVATE_SCOPE_READ_TIMEOUT_MS) && PRIVATE_SCOPE_READ_TIMEOUT_MS > 0);
  // ≥ 2 × PS_SNAPSHOT_TIMEOUT_MS (5000 ms, lib/memda-supervisor.js:183), and far
  // below the browser test timeout, so a legitimately slow ps snapshot still fits.
  assert.ok(PRIVATE_SCOPE_READ_TIMEOUT_MS >= 2 * 5000);
});

test('(a) a fetcher that never settles is aborted and reported as transport (status 0)', async () => {
  const seen = [];
  const scope = createPrivateStateScope({
    fetch(url, init) {
      seen.push({ url, signal: init && init.signal });
      return pendingUntilAborted(init);
    },
    location: testLocation(),
    crypto: webcrypto,
    storage: testStorage(),
    readTimeoutMs: TEST_READ_TIMEOUT_MS,
  });

  const startedAt = Date.now();
  const lease = await settleWithin(scope.prepare(), TEST_READ_TIMEOUT_MS + 200, 'prepare');
  const elapsed = Date.now() - startedAt;

  assert.equal(lease, null, 'prepare must not hand back a lease when the identity read never answers');
  assert.ok(seen.length >= 1, 'prepare must have issued at least one identity read');
  assert.ok(elapsed >= TEST_READ_TIMEOUT_MS - 5,
    `prepare settled after ${elapsed} ms; the deadline must actually wait`);
  const snapshot = scope.snapshot();
  assert.equal(snapshot.status, 'blocked');
  assert.equal(snapshot.code, 'private_scope_auth_unavailable');
  assert.equal(snapshot.httpStatus, 0, 'a deadline abort is a transport failure (no response)');
});

test('(a) a verify whose reads never settle resolves false and leaves the scope ready', async () => {
  let calls = 0;
  let verificationCalls = 0;
  const scope = createPrivateStateScope({
    fetch(url, init) {
      calls += 1;
      if (calls === 1) { // prepare's single well-formed identity read
        if (url !== '/api/auth/identity') throw new Error(`unexpected private-scope request: ${url}`);
        return Promise.resolve(okResponse(identityPayload()));
      }
      verificationCalls += 1;
      return pendingUntilAborted(init); // both verification reads hang to their deadline
    },
    location: testLocation(),
    crypto: webcrypto,
    storage: testStorage(),
    readTimeoutMs: TEST_READ_TIMEOUT_MS,
  });

  const lease = await scope.prepare();
  assert.ok(lease, 'prepare should succeed on the single well-formed identity read');

  const verified = await settleWithin(scope.verifyCurrent(lease), 2 * TEST_READ_TIMEOUT_MS + 200, 'verifyCurrent');

  assert.equal(verified, false, 'a bounded verification failure resolves false, never hangs');
  // A
  // verification whose read ends with NO response is retried once with a fresh deadline, and a
  // second no-response fails the OPERATION only — the scope stays ready, the lease stays current
  // and no transport status is published. A deadline abort is a transport miss, not a verdict.
  // The retry is proven structurally (never by wall-clock time): the fixture's read settles ONLY by
  // honouring its deadline signal, so a second verification read can begin only after the first was
  // aborted — and settleWithin above bounds the whole exchange so a dropped signal cannot hang.
  assert.equal(verificationCalls, 2, 'exactly one verification read plus one retry');
  assert.equal(calls, 3, 'prepare read + verification read + its one retry');
  const snapshot = scope.snapshot();
  assert.equal(snapshot.status, 'ready', 'a no-response verification must not retire the scope');
  assert.equal(scope.isCurrent(lease), true, 'the lease stays current through a starved verification');
  assert.equal(snapshot.httpStatus, undefined, 'no transport status is stamped on the ready scope');
});

test('(b) a body read that never settles is aborted and reported as transport (status 0)', async () => {
  const scope = createPrivateStateScope({
    fetch(_url, init) {
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => pendingUntilAborted(init), // headers resolve; the body never does
      });
    },
    location: testLocation(),
    crypto: webcrypto,
    storage: testStorage(),
    readTimeoutMs: TEST_READ_TIMEOUT_MS,
  });

  const startedAt = Date.now();
  const lease = await settleWithin(scope.prepare(), TEST_READ_TIMEOUT_MS + 200, 'prepare');
  const elapsed = Date.now() - startedAt;

  assert.equal(lease, null);
  assert.ok(elapsed >= TEST_READ_TIMEOUT_MS - 5,
    `prepare settled after ${elapsed} ms; the deadline must cover the body read`);
  const snapshot = scope.snapshot();
  assert.equal(snapshot.status, 'blocked');
  assert.equal(snapshot.code, 'private_scope_auth_unavailable');
  assert.equal(snapshot.httpStatus, 0, 'an aborted body read is a transport failure (no response)');
});

test('(b) a body read that rejects with a TimeoutError is reported as transport (status 0)', async () => {
  const scope = createPrivateStateScope({
    fetch(_url) {
      return Promise.resolve({
        ok: true,
        status: 200,
        json: async () => {
          const error = new Error('body timed out');
          error.name = 'TimeoutError';
          throw error;
        },
      });
    },
    location: testLocation(),
    crypto: webcrypto,
    storage: testStorage(),
    readTimeoutMs: TEST_READ_TIMEOUT_MS,
  });

  const lease = await scope.prepare();
  assert.equal(lease, null);
  const snapshot = scope.snapshot();
  assert.equal(snapshot.code, 'private_scope_auth_unavailable');
  assert.equal(snapshot.httpStatus, 0);
});

test('(c) every identity read carries an AbortSignal', async () => {
  const signals = [];
  const scope = createPrivateStateScope({
    fetch(url, init) {
      signals.push(init && init.signal);
      if (url === '/api/auth/identity') return Promise.resolve(okResponse(identityPayload()));
      throw new Error(`unexpected private-scope request: ${url}`);
    },
    location: testLocation(),
    crypto: webcrypto,
    storage: testStorage(),
  });

  const lease = await scope.prepare();
  assert.ok(lease, 'prepare should succeed against well-formed responses');
  assert.equal(signals.length, 1);
  for (const signal of signals) {
    assert.ok(signal instanceof AbortSignal, 'prepare reads must carry an AbortSignal');
  }

  assert.equal(await scope.verifyCurrent(lease), true);
  assert.equal(signals.length, 2);
  for (const signal of signals) {
    assert.ok(signal instanceof AbortSignal, 'verify reads must carry an AbortSignal');
  }
});

// The atomic identity read means both prepare and verify issue exactly
// ONE request each — the old auth/manifest/auth fan-out is gone.
test('(c2) prepare and verify each issue exactly one identity request', async () => {
  const calls = [];
  const scope = createPrivateStateScope({
    fetch(url) {
      calls.push(url);
      if (url === '/api/auth/identity') return Promise.resolve(okResponse(identityPayload()));
      throw new Error(`unexpected private-scope request: ${url}`);
    },
    location: testLocation(),
    crypto: webcrypto,
    storage: testStorage(),
  });

  const lease = await scope.prepare();
  assert.ok(lease, 'prepare should succeed against a well-formed identity response');
  assert.deepEqual(calls, ['/api/auth/identity'], 'prepare must issue exactly one request');

  calls.length = 0;
  assert.equal(await scope.verifyCurrent(lease), true);
  assert.deepEqual(calls, ['/api/auth/identity'], 'verify must issue exactly one request');
});

// ---------------------------------------------------------------------------
// The phone transport's DEFAULT read
// deadline. A GET/HEAD whose options name no `timeoutMs` key gets
// clamp(3·rto + 10000, 30000, 60000) from the injected `getLinkRtoMs`
// (the phone's WS liveness estimator); a null/absent/throwing reader is 30000.
// An explicit `timeoutMs: 0` (the long-poll opt-out) and every non-GET/HEAD
// request keep today's no-deadline behaviour.
//
// The clock is faked (node:test mock timers) and the fetch settles ONLY by
// honouring the abort signal, so the deadline is the one and only thing that
// can end a stalled read — a missing deadline would hang, never pass.
// ---------------------------------------------------------------------------

const flushMicrotasks = () => new Promise((resolve) => setImmediate(resolve));

// A fetch that only ever settles by honouring the abort signal, exactly as a
// real fetch stalled on a dead relay path would.
function stalledFetch(_url, init) {
  return new Promise((_resolve, reject) => {
    const signal = init && init.signal;
    if (!signal) return; // no signal: never settles (this is the regression this pins)
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
}

function readTimeoutApi(getLinkRtoMs, fetchImpl = stalledFetch) {
  const lease = { id: 'lease-1' };
  return createMobilePrivateApi({
    window: { location: { origin: 'https://private-scope-read-timeout.test' } },
    getLease: () => lease,
    isReady: () => true,
    privateLeaseCurrent: (candidate) => candidate === lease,
    getRuntime: () => ({ verifyCurrent: async () => true, matchesAuth: () => true, matchesInstance: () => true }),
    invalidate: () => {},
    privateRequestControllers: new Set(),
    getRawPrincipalFetch: () => null,
    getFetch: () => fetchImpl,
    getLinkRtoMs,
    responseErrorMessage: (_json, fallback) => fallback,
    parseRetryAfterMs: () => 0,
    handleMobileAuthError: () => {},
    privateScopeChangedError: () => Object.assign(new Error('stale'), { code: 'private_scope_changed' }),
  });
}

function trackSettlement(promise) {
  const state = { settled: false, error: null };
  promise.then(() => { state.settled = true; state.error = null; }, (error) => { state.settled = true; state.error = error; });
  return state;
}

test('a GET with no timeoutMs aborts at 3·rto + 10000 ms from getLinkRtoMs', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const api = readTimeoutApi(() => 7_000);
  const pending = trackSettlement(api.request('/api/private/slow'));
  await flushMicrotasks(); // the pre-fetch verify settles, arming the deadline
  t.mock.timers.tick(30_999);
  await flushMicrotasks();
  assert.equal(pending.settled, false, 'still open one millisecond before 3·7000 + 10000 = 31000');
  t.mock.timers.tick(1);
  await flushMicrotasks();
  assert.equal(pending.settled, true, 'aborts at exactly 31000 ms');
  assert.equal(pending.error && pending.error.name, 'TimeoutError', 'rejects through the TimeoutError DOMException path');
});

test('a null or throwing getLinkRtoMs falls back to a 30000 ms deadline', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const readers = [() => null, () => { throw new Error('no estimator'); }, undefined];
  for (const getLinkRtoMs of readers) {
    const api = readTimeoutApi(getLinkRtoMs);
    const pending = trackSettlement(api.request('/api/private/slow'));
    await flushMicrotasks();
    t.mock.timers.tick(29_999);
    await flushMicrotasks();
    assert.equal(pending.settled, false, 'still open one millisecond before the 30000 ms default');
    t.mock.timers.tick(1);
    await flushMicrotasks();
    assert.equal(pending.settled, true, 'aborts at exactly 30000 ms');
    assert.equal(pending.error && pending.error.name, 'TimeoutError');
  }
});

test('a large rto is capped at the 60000 ms ceiling; a small one is floored at 30000 ms', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const api = readTimeoutApi(() => 20_000); // raw 3·20000 + 10000 = 70000, capped
  const pending = trackSettlement(api.request('/api/private/slow'));
  await flushMicrotasks();
  t.mock.timers.tick(59_999);
  await flushMicrotasks();
  assert.equal(pending.settled, false, 'still open one millisecond before the ceiling');
  t.mock.timers.tick(1);
  await flushMicrotasks();
  assert.equal(pending.settled, true, 'aborts at the 60000 ms ceiling, not at 70000');
  const small = trackSettlement(readTimeoutApi(() => 2_200).request('/api/private/slow'));
  await flushMicrotasks();
  t.mock.timers.tick(29_999);
  await flushMicrotasks();
  assert.equal(small.settled, false, 'raw 3·2200 + 10000 = 16600 is floored: still open before 30000');
  t.mock.timers.tick(1);
  await flushMicrotasks();
  assert.equal(small.settled, true, 'aborts at the 30000 ms floor');
});

test('an explicit timeoutMs: 0 and a POST with no timeoutMs never abort', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const optOut = trackSettlement(readTimeoutApi(() => 2_200).request('/api/private/longpoll', { timeoutMs: 0 }));
  const post = trackSettlement(readTimeoutApi(() => 2_200).request('/api/private/write', { method: 'POST', body: {} }));
  await flushMicrotasks();
  t.mock.timers.tick(120_000);
  await flushMicrotasks();
  assert.equal(optOut.settled, false, 'timeoutMs: 0 keeps the no-deadline opt-out');
  assert.equal(post.settled, false, 'a non-GET request is unchanged (no default deadline)');
});

test('a HEAD read also gets the default deadline', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const api = readTimeoutApi(() => 2_200);
  const pending = trackSettlement(api.request('/api/private/head', { method: 'HEAD' }));
  await flushMicrotasks();
  t.mock.timers.tick(30_000);
  await flushMicrotasks();
  assert.equal(pending.settled, true, 'HEAD is treated like GET');
  assert.equal(pending.error && pending.error.name, 'TimeoutError');
});

// ---------------------------------------------------------------------------
// (d) source pin: the clear in loadQpDraftForSession's finally is synchronous
// and first, so no slow/failed verify can strand the panel on "Loading draft…".
// ---------------------------------------------------------------------------

// Index of the closing quote for the string/template literal starting at `start`.
function scanStringLiteral(source, start) {
  const quote = source[start];
  if (quote === '`') return scanTemplateLiteral(source, start);
  let index = start + 1;
  while (index < source.length) {
    const char = source[index];
    if (char === '\\') { index += 2; continue; }
    if (char === quote) return index;
    index += 1;
  }
  throw new Error('unterminated string literal in pinned source');
}

function scanTemplateLiteral(source, start) {
  let index = start + 1;
  while (index < source.length) {
    const char = source[index];
    if (char === '\\') { index += 2; continue; }
    if (char === '`') return index;
    if (char === '$' && source[index + 1] === '{') {
      index = matchOpeningBrace(source, index + 1) + 1;
      continue;
    }
    index += 1;
  }
  throw new Error('unterminated template literal in pinned source');
}

function skipLineComment(source, start) {
  const end = source.indexOf('\n', start);
  return end === -1 ? source.length : end;
}

function skipBlockComment(source, start) {
  const end = source.indexOf('*/', start + 2);
  return end === -1 ? source.length : end + 2;
}

// Index of the '}' matching the '{' at openIndex, skipping braces inside
// strings, template literals and comments.
function matchOpeningBrace(source, openIndex) {
  let depth = 0;
  let index = openIndex;
  while (index < source.length) {
    const char = source[index];
    if (char === '/' && source[index + 1] === '/') { index = skipLineComment(source, index); continue; }
    if (char === '/' && source[index + 1] === '*') { index = skipBlockComment(source, index); continue; }
    if (char === '"' || char === '\'' || char === '`') {
      index = scanStringLiteral(source, index) + 1;
      continue;
    }
    if (char === '{') depth += 1;
    else if (char === '}') {
      depth -= 1;
      if (depth === 0) return index;
    }
    index += 1;
  }
  throw new Error('unbalanced braces in pinned source');
}

// First index at or after `start` that is neither whitespace nor a comment.
function skipTrivia(source, start) {
  let index = start;
  while (index < source.length) {
    const char = source[index];
    if (/\s/.test(char)) { index += 1; continue; }
    if (char === '/' && source[index + 1] === '/') { index = skipLineComment(source, index); continue; }
    if (char === '/' && source[index + 1] === '*') { index = skipBlockComment(source, index); continue; }
    break;
  }
  return index;
}

function withoutComments(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
}

function extractFinallyBlock(source, functionSignature) {
  const functionStart = source.indexOf(functionSignature);
  assert.notEqual(functionStart, -1, `missing ${functionSignature}`);
  const paramsClose = source.indexOf(')', functionStart);
  assert.notEqual(paramsClose, -1, 'unterminated parameter list');
  const bodyOpen = source.indexOf('{', paramsClose);
  const bodyEnd = matchOpeningBrace(source, bodyOpen);

  const finallyStart = source.indexOf('finally {', functionStart);
  assert.notEqual(finallyStart, -1, 'missing finally block');
  assert.ok(finallyStart < bodyEnd, 'finally block must live inside loadQpDraftForSession');
  const blockOpen = source.indexOf('{', finallyStart);
  const blockEnd = matchOpeningBrace(source, blockOpen);
  assert.ok(blockEnd < bodyEnd, 'finally block must close inside loadQpDraftForSession');
  return { text: source.slice(blockOpen, blockEnd + 1), blockOpen, blockEnd, bodyEnd };
}

test('(d) loadQpDraftForSession clears the loading flag synchronously, before any await', () => {
  const source = fs.readFileSync(INDEX_HTML_PATH, 'utf8');
  const block = extractFinallyBlock(source, LOAD_FN_SIGNATURE);
  assert.ok(block.text.includes('\n'), 'extracted finally block looks implausible');

  const statementStart = skipTrivia(source, block.blockOpen + 1);
  assert.ok(statementStart < block.blockEnd, 'the finally block must contain statements');

  const leadingCode = withoutComments(source.slice(block.blockOpen + 1, statementStart));
  assert.equal(leadingCode.trim(), '',
    `nothing may precede the synchronous clear inside the finally block; found: ${JSON.stringify(leadingCode.trim())}`);
  assert.ok(!/\bawait\b/.test(leadingCode),
    'no await may appear before the synchronous clear inside the finally block');

  const ifBlockOpen = source.indexOf('{', statementStart);
  const ifBlockEnd = matchOpeningBrace(source, ifBlockOpen);
  const firstStatement = source.slice(statementStart, ifBlockEnd + 1).replace(/\s+/g, ' ');
  assert.ok(firstStatement.startsWith(SYNCHRONOUS_CLEAR),
    `the first statement of the finally block must be the synchronous clear; found: ${firstStatement.slice(0, 160)}`);
});

// A 429 on an identity read is read-bucket backpressure, not an identity verdict.
function throttledResponse(retryAfter) {
  return {
    ok: false,
    status: 429,
    headers: { get: name => (String(name).toLowerCase() === 'retry-after' ? retryAfter : null) },
    json: async () => ({ error: 'rate_limited' }),
  };
}

function instantTimers(delays) {
  return {
    setTimeout(fn, ms) { delays.push(ms); return setImmediate(fn); },
    clearTimeout(timer) { clearImmediate(timer); },
  };
}

test('a 429-then-200 identity read waits Retry-After, re-reads and verifies without a rejection', async () => {
  const delays = [];
  let identityReads = 0;
  const notifications = [];
  const scope = createPrivateStateScope({
    fetch(url) {
      if (url === '/api/auth/identity') {
        identityReads += 1;
        return Promise.resolve(identityReads === 1 ? throttledResponse('2') : okResponse(identityPayload()));
      }
      throw new Error(`unexpected private-scope request: ${url}`);
    },
    location: testLocation(),
    crypto: webcrypto,
    storage: testStorage(),
    readTimeoutMs: 5000,
    timers: instantTimers(delays),
    onStateChange: snap => notifications.push(snap),
  });

  const lease = await settleWithin(scope.prepare(), 2000, 'prepare');
  assert.ok(lease, 'the throttled read is retried, so prepare hands back a lease');
  assert.deepEqual(delays, [2000], 'the wait honours Retry-After (seconds), once');
  assert.ok(identityReads >= 2, 'the same identity route is re-read after the wait');
  assert.equal(scope.snapshot().status, 'ready');
  assert.ok(notifications.length >= 1, 'the observer saw the scope become ready');
  // The preparing snapshot is `blocked` with no code; a rejection would carry a code / the 429.
  assert.equal(notifications.some(snap => snap && (snap.code || snap.httpStatus === 429)), false, 'no rejection was ever published');
  assert.equal(notifications[notifications.length - 1].status, 'ready');
});

test('an identity read that stays throttled is rejected with 429 after three retries', async () => {
  const delays = [];
  let identityReads = 0;
  const scope = createPrivateStateScope({
    fetch(url) {
      if (url === '/api/auth/identity') { identityReads += 1; return Promise.resolve(throttledResponse(null)); }
      throw new Error(`unexpected private-scope request: ${url}`);
    },
    location: testLocation(),
    crypto: webcrypto,
    storage: testStorage(),
    readTimeoutMs: 5000,
    timers: instantTimers(delays),
  });

  const lease = await settleWithin(scope.prepare(), 2000, 'prepare');
  assert.equal(lease, null);
  assert.equal(identityReads, 4, 'one read plus three retries, no more');
  assert.deepEqual(delays, [1000, 1000, 1000], 'a missing Retry-After waits the 1 s default');
  assert.equal(scope.snapshot().httpStatus, 429);
});

// ---------------------------------------------------------------------------
// The verify-reuse window.
// A verifyCurrent that SETTLED OK for the same candidate and epoch is reusable for
// VERIFY_REUSE_MS (1000 ms); a failed verify never is; invalidateVerifyReuse() clears the window.
// The phone transport calls invalidateVerifyReuse() at every 401/403 and identity/instance mismatch.
// ---------------------------------------------------------------------------

test('reuse: a settled-ok verify is reused inside VERIFY_REUSE_MS, then re-reads', async () => {
  let clock = 1000;
  let reads = 0;
  const scope = createPrivateStateScope({
    fetch(url) {
      if (url !== '/api/auth/identity') throw new Error(`unexpected private-scope request: ${url}`);
      reads += 1;
      return Promise.resolve(okResponse(identityPayload()));
    },
    location: testLocation(),
    crypto: webcrypto,
    storage: testStorage(),
    verifyReuseWindow: true, // the phone page opts in (public/m/app.js scopeFactory)
    now: () => clock, // injected clock: the reuse window is driven by simulated time, not the host clock
  });

  const lease = await scope.prepare();
  assert.ok(lease, 'prepare should succeed against a well-formed identity response');
  reads = 0;

  assert.equal(await scope.verifyCurrent(lease), true);
  assert.equal(reads, 1, 'the first verify reads the identity');
  assert.equal(await scope.verifyCurrent(lease), true);
  assert.equal(reads, 1, 'a second verify inside the window reuses the settled OK (no request)');

  clock += 1001;
  assert.equal(await scope.verifyCurrent(lease), true);
  assert.equal(reads, 2, 'past VERIFY_REUSE_MS the next verify reads again');

  scope.invalidateVerifyReuse('auth_401');
  assert.equal(await scope.verifyCurrent(lease), true);
  assert.equal(reads, 3, 'invalidateVerifyReuse() clears the window, so the next verify reads');
});

// The reuse window is OPT-IN: without `verifyReuseWindow: true` a scope must re-read on every
// verify (the desktop root runtime's owner-isolation guarantee — tests/gws-account-health-ui.test).
test('reuse: the window is off unless the scope opts in', async () => {
  let reads = 0;
  const scope = createPrivateStateScope({
    fetch(url) {
      if (url !== '/api/auth/identity') throw new Error(`unexpected private-scope request: ${url}`);
      reads += 1;
      return Promise.resolve(okResponse(identityPayload()));
    },
    location: testLocation(),
    crypto: webcrypto,
    storage: testStorage(),
    now: () => 0, // no clock advance: only an opt-in scope could reuse
  });

  const lease = await scope.prepare();
  assert.ok(lease);
  reads = 0;
  assert.equal(await scope.verifyCurrent(lease), true);
  assert.equal(await scope.verifyCurrent(lease), true);
  assert.equal(reads, 2, 'without the opt-in every verify reads the identity (no reuse window)');
});

test('reuse: an epoch change (invalidate) clears the window', async () => {
  let reads = 0;
  const scope = createPrivateStateScope({
    fetch(url) {
      if (url !== '/api/auth/identity') throw new Error(`unexpected private-scope request: ${url}`);
      reads += 1;
      return Promise.resolve(okResponse(identityPayload()));
    },
    location: testLocation(),
    crypto: webcrypto,
    storage: testStorage(),
    verifyReuseWindow: true,
    now: () => 0, // never advance: only an explicit clear can end the window
  });

  let lease = await scope.prepare();
  assert.ok(lease);
  reads = 0;
  assert.equal(await scope.verifyCurrent(lease), true);
  assert.equal(reads, 1);

  scope.invalidate(); // epoch += 1
  lease = await scope.prepare();
  assert.ok(lease, 'a fresh prepare hands back a new lease');
  assert.equal(await scope.verifyCurrent(lease), true);
  assert.equal(reads, 3, 'the post-prepare verify reads (prepare read + verify read), so the window did not survive the epoch change');
});

test('reuse: a failed verify is never reused', async () => {
  let calls = 0;
  const scope = createPrivateStateScope({
    fetch(url, init) {
      calls += 1;
      if (url !== '/api/auth/identity') throw new Error(`unexpected private-scope request: ${url}`);
      if (calls === 1) return Promise.resolve(okResponse(identityPayload())); // prepare's read
      return pendingUntilAborted(init); // verification reads hang to their deadline (status 0)
    },
    location: testLocation(),
    crypto: webcrypto,
    storage: testStorage(),
    readTimeoutMs: TEST_READ_TIMEOUT_MS,
    verifyReuseWindow: true,
    now: () => 0, // a failure must not be reusable even while simulated time stands still
  });

  const lease = await scope.prepare();
  assert.ok(lease, 'prepare should succeed on the single well-formed identity read');

  assert.equal(await settleWithin(scope.verifyCurrent(lease), 2 * TEST_READ_TIMEOUT_MS + 200, 'verify'), false);
  assert.equal(scope.isCurrent(lease), true, 'a no-response verify leaves the scope ready');
  const afterFirst = calls;

  // If the failure had been remembered, this would resolve from the window with no read.
  assert.equal(await settleWithin(scope.verifyCurrent(lease), 2 * TEST_READ_TIMEOUT_MS + 200, 'verify again'), false);
  assert.ok(calls > afterFirst, 'the failed verify was not reused; the next verify reads the identity again');
});

// After a data request returns 401, the next verify issues a real identity GET.
test('a data 401 clears the reuse window, so the next verify reads the identity', async () => {
  let reads = 0;
  let dataStatus = 200;
  const scope = createPrivateStateScope({
    fetch(url) {
      if (url !== '/api/auth/identity') throw new Error(`unexpected private-scope request: ${url}`);
      reads += 1;
      return Promise.resolve(okResponse(identityPayload()));
    },
    location: testLocation(),
    crypto: webcrypto,
    storage: testStorage(),
    verifyReuseWindow: true,
    now: () => 0, // never advance: only the 401 may end the reuse window
  });
  const lease = await scope.prepare();
  assert.ok(lease);
  reads = 0;

  const clears = [];
  const api = createMobilePrivateApi({
    window: { location: { origin: 'https://private-scope-read-timeout.test' } },
    getLease: () => lease,
    isReady: () => true,
    privateLeaseCurrent: (candidate) => candidate === lease,
    getRuntime: () => scope,
    invalidate: () => {},
    invalidateVerifyReuse: (reason) => { clears.push(reason); scope.invalidateVerifyReuse(reason); },
    privateRequestControllers: new Set(),
    getRawPrincipalFetch: () => null,
    getFetch: () => async () => ({ ok: dataStatus === 200, status: dataStatus, headers: { get: () => null }, json: async () => ({ ok: dataStatus === 200 }) }),
    responseErrorMessage: (_json, fallback) => fallback,
    parseRetryAfterMs: () => 0,
    handleMobileAuthError: () => {},
    privateScopeChangedError: () => Object.assign(new Error('stale'), { code: 'private_scope_changed' }),
  });

  assert.deepEqual(await api.request('/api/private/data'), { ok: true });
  assert.equal(reads, 1, 'the first request reads the identity once (its post-fetch verify reuses the pre-fetch OK)');

  assert.deepEqual(await api.request('/api/private/data'), { ok: true });
  assert.equal(reads, 1, 'a second success reuses the settled-ok window');

  dataStatus = 401;
  await assert.rejects(api.request('/api/private/data'), (error) => error.status === 401);
  assert.deepEqual(clears, ['auth_401'], 'the 401 cleared the reuse window');

  dataStatus = 200;
  assert.deepEqual(await api.request('/api/private/data'), { ok: true });
  assert.equal(reads, 2, 'the verify after the 401 issued a real identity GET');
});

// A 10 Hz poke for 30 s (simulated time) issues at most 60 identity reads. Two mechanisms
// compose: the scope's settled-ok reuse window (<= 1 identity read per window per candidate/epoch)
// and scheduleRefresh's REFRESH_MIN_INTERVAL_MS trailing floor (<= 1 refresh per 1000 ms). Both are
// the SHIPPED bytes — scheduleRefresh is sliced out of public/m/app.js and run against a deterministic
// scheduler that shares the test's clock.
test('a 10 Hz poke for 30 s issues at most 60 identity reads', async () => {
  let clockMs = 0;
  const identityReads = [];
  const scope = createPrivateStateScope({
    fetch(url) {
      if (url !== '/api/auth/identity') throw new Error(`unexpected private-scope request: ${url}`);
      identityReads.push(clockMs);
      return Promise.resolve(okResponse(identityPayload()));
    },
    location: testLocation(),
    crypto: webcrypto,
    storage: testStorage(),
    verifyReuseWindow: true,
    now: () => clockMs,
  });
  const lease = await scope.prepare();
  assert.ok(lease, 'prepare should succeed');
  identityReads.length = 0;

  const timers = [];
  const pendingRefreshes = [];
  let nextTimerId = 1;
  const context = {
    Math, Number, Promise, Date: { now: () => clockMs },
    mobilePrivateLease: lease,
    mobilePrivateReady: true,
    privateLeaseCurrent: (candidate) => candidate === lease,
    isEdgeBlockedNow: () => false,
    isForeground: () => true,
    phonePresence: { deferRefresh() {} },
    state: { refreshTimer: null, refreshFloorUntil: 0 },
    clearTimeout: (id) => { const i = timers.findIndex((timer) => timer.id === id); if (i >= 0) timers.splice(i, 1); },
    setTimeout: (fn, ms) => { const id = nextTimerId; nextTimerId += 1; timers.push({ id, at: clockMs + Math.max(0, Number(ms) || 0), fn }); return id; },
    // One refresh() is the phone's non-bootstrap private request: the pre-fetch and post-fetch verify pair.
    refresh: () => { const done = scope.verifyCurrent(lease).then(() => scope.verifyCurrent(lease)); pendingRefreshes.push(done); return done; },
  };
  vm.createContext(context);
  vm.runInContext(extractFunctionSource(APP_SOURCE, 'scheduleRefresh', { sourcePath: APP_PATH }).text, context); // The shipped bytes are executed
  assert.equal(typeof context.scheduleRefresh, 'function', 'public/m/app.js still ships scheduleRefresh');

  const runDueTimers = async () => {
    for (;;) {
      const index = timers.findIndex((timer) => timer.at <= clockMs);
      if (index < 0) break;
      const [timer] = timers.splice(index, 1);
      timer.fn();
      await Promise.all(pendingRefreshes.splice(0));
    }
  };

  for (let t = 0; t <= 30_000; t += 100) { // 10 Hz for 30 s of simulated time
    clockMs = t;
    context.scheduleRefresh(350); // the sessions-changed poke handler's delay
    await runDueTimers();
  }

  assert.ok(identityReads.length > 0, 'the poke actually drove refreshes');
  assert.ok(identityReads.length <= 60,
    `expected at most 60 identity reads under a 10 Hz poke for 30 s, saw ${identityReads.length}`);
});

// The identity
// VERIFICATION read — and only it — is sized by the caller's `verificationReadTimeoutMs` getter, so a
// phone in a return epoch reads its identity on the return-sized deadline clamp(3·rto+1000, 4000,
// 10000) instead of the fixed 10 s (the retry above re-reads once, so a dead socket costs at most
// 2 × the deadline rather than 2 × the fixed 10 s).
//
// The evidence is STRUCTURAL, never a wall-clock race: the scope's AbortSignal is injected as a
// recorder that forwards to the real AbortSignal.timeout, so every deadline the scope arms is captured
// with its exact millisecond value and in read order (prepare read, verification read, the retry).
const VERIFY_DEADLINE_MS = 45;

function recordingAbortSignal(asked) {
  const real = globalThis.AbortSignal;
  return {
    timeout(ms) { asked.push(ms); return real.timeout(Math.max(1, Number(ms) || 1)); },
  };
}

test('only the verification read takes verificationReadTimeoutMs; the prepare read keeps readTimeoutMs', async () => {
  const asked = [];
  let calls = 0;
  const scope = createPrivateStateScope({
    fetch(url, init) {
      calls += 1;
      if (url !== '/api/auth/identity') throw new Error(`unexpected private-scope request: ${url}`);
      if (calls === 1) return Promise.resolve(okResponse(identityPayload())); // prepare's single read answers
      return pendingUntilAborted(init); // every verification read leaves pending state ONLY by its deadline
    },
    location: testLocation(),
    crypto: webcrypto,
    storage: testStorage(),
    readTimeoutMs: TEST_READ_TIMEOUT_MS,
    verificationReadTimeoutMs: () => VERIFY_DEADLINE_MS,
    AbortSignal: recordingAbortSignal(asked),
  });

  const lease = await scope.prepare();
  assert.ok(lease, 'prepare answers on its first read');
  assert.deepEqual(asked, [TEST_READ_TIMEOUT_MS],
    'the PREPARE identity read keeps readTimeoutMs (10000 ms in production, its 2 × PS_SNAPSHOT floor)');

  const verified = await settleWithin(scope.verifyCurrent(lease), 2 * VERIFY_DEADLINE_MS + 500, 'verifyCurrent');

  assert.equal(verified, false, 'a no-response verification resolves false, never hangs');
  assert.deepEqual(asked, [TEST_READ_TIMEOUT_MS, VERIFY_DEADLINE_MS, VERIFY_DEADLINE_MS],
    'the verification read AND its one retry each take the caller-sized deadline');
  // `asked` is the proof that the caller's bound governs BOTH reads, and it is structural: an
  // implementation that ignored the getter would record the scope default (TEST_READ_TIMEOUT_MS here,
  // 10000 ms in production) for the verification reads. Deliberately no wall-clock assertion (that is
  // a measured-duration bound); `settleWithin` above is what stops a dropped signal hanging.
  const snapshot = scope.snapshot();
  assert.equal(snapshot.status, 'ready', 'a no-response verification must not retire the scope');
  assert.equal(scope.isCurrent(lease), true, 'the lease stays current through a starved verification');
});

test('the caller deadline is asked per invocation, so the retry gets a fresh bound', async () => {
  const asked = [];
  const deadlines = [111, 222];
  let calls = 0;
  const scope = createPrivateStateScope({
    fetch(url, init) {
      calls += 1;
      if (url !== '/api/auth/identity') throw new Error(`unexpected private-scope request: ${url}`);
      if (calls === 1) return Promise.resolve(okResponse(identityPayload()));
      return pendingUntilAborted(init);
    },
    location: testLocation(),
    crypto: webcrypto,
    storage: testStorage(),
    readTimeoutMs: TEST_READ_TIMEOUT_MS,
    verificationReadTimeoutMs: () => deadlines.shift(),
    AbortSignal: recordingAbortSignal(asked),
  });

  const lease = await scope.prepare();
  await settleWithin(scope.verifyCurrent(lease), 111 + 222 + 500, 'verifyCurrent');
  assert.deepEqual(asked, [TEST_READ_TIMEOUT_MS, 111, 222],
    'a getter re-read per invocation keeps the pair within 2 × the CURRENT window, even as rto moves');
});

test('a throwing or unusable getter answer falls back to the scope default (the bound is never removed)', async () => {
  const asked = [];
  const answers = [() => { throw new Error('getter blew up'); }, () => 0, () => Number.NaN, () => -5];
  let calls = 0;
  const scope = createPrivateStateScope({
    fetch(url, init) {
      calls += 1;
      if (url !== '/api/auth/identity') throw new Error(`unexpected private-scope request: ${url}`);
      if (calls === 1) return Promise.resolve(okResponse(identityPayload()));
      return pendingUntilAborted(init);
    },
    location: testLocation(),
    crypto: webcrypto,
    storage: testStorage(),
    readTimeoutMs: TEST_READ_TIMEOUT_MS,
    verificationReadTimeoutMs: () => answers.shift()(),
    AbortSignal: recordingAbortSignal(asked),
  });

  const lease = await scope.prepare();
  await settleWithin(scope.verifyCurrent(lease), 4 * TEST_READ_TIMEOUT_MS + 500, 'verifyCurrent 1');
  await settleWithin(scope.verifyCurrent(lease), 4 * TEST_READ_TIMEOUT_MS + 500, 'verifyCurrent 2');
  assert.deepEqual(asked, [TEST_READ_TIMEOUT_MS, TEST_READ_TIMEOUT_MS, TEST_READ_TIMEOUT_MS, TEST_READ_TIMEOUT_MS, TEST_READ_TIMEOUT_MS],
    'a throw, a 0, a NaN and a negative all fall back to readTimeoutMs — a caller bug cannot unbound a read');
});

test('without the getter a verification read keeps readTimeoutMs, whose default stays exactly 10000 ms', async () => {
  assert.equal(PRIVATE_SCOPE_READ_TIMEOUT_MS, 10000,
    'the default for every other caller must stay exactly 10000 ms (only the return-epoch caller is sized)');
  const asked = [];
  let calls = 0;
  const scope = createPrivateStateScope({
    fetch(url, init) {
      calls += 1;
      if (url !== '/api/auth/identity') throw new Error(`unexpected private-scope request: ${url}`);
      if (calls === 1) return Promise.resolve(okResponse(identityPayload()));
      return pendingUntilAborted(init);
    },
    location: testLocation(),
    crypto: webcrypto,
    storage: testStorage(),
    readTimeoutMs: TEST_READ_TIMEOUT_MS,
    AbortSignal: recordingAbortSignal(asked),
  });

  const lease = await scope.prepare();
  await settleWithin(scope.verifyCurrent(lease), 2 * TEST_READ_TIMEOUT_MS + 500, 'verifyCurrent');
  assert.deepEqual(asked, [TEST_READ_TIMEOUT_MS, TEST_READ_TIMEOUT_MS, TEST_READ_TIMEOUT_MS],
    'no getter: prepare read and both verification reads keep readTimeoutMs, byte-for-byte as before');
});
