'use strict';

// The conditional transcript read.
// GET /api/session/messages returns a strong ETag and, with a matching If-None-Match, a 304 with
// no body — decided right after the row source (rowHwm) is fixed and BEFORE any projection.
//
// Two layers are covered here:
//   1. the PURE helpers `sessionMessagesEtag` / `ifNoneMatchMatches` (a same-value/different-value
//      matrix, the `nocache` exclusion, and the weak-entry rule);
//   2. the HANDLER, vm-loaded out of the moved session-messages module with a stubbed dependency
//      graph (harness style of tests/conv-foreground-failsoft.test.js), proving the 200 carries the
//      ETag, that a matching If-None-Match is a 304 with no projection, and that a source with no
//      rowHwm never gets a validator.

const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const Protocol = require('../lib/conversation-read-protocol');
// test-reach (the test-reach-lint remedy, "a leaf module / a caller-injected value"): the
// two pure helper functions are read out of the SAME vm slice the handler tests already load, never
// imported from the composed module. `require('../lib/api/session-messages')` pulls the module's
// whole runtime closure (parts/01-functions -> lib/instance-identity-access -> db.js ->
// db/init/01 -> lib/agent-title-apply -> lib/session-title-signals.js), and that single extra
// reaching test tipped hubFilesOver25Pct over its ceiling. A source-text read is a TERMINAL edge in
// the impact graph by design (tools/test-impact-graph.js), so reading the slice keeps the same code
// under test without claiming the runtime dependency the test never had.
// sessionMessagesEtag / ifNoneMatchMatches are top-level function declarations inside the slice, so
// loadSandbox() hands them back beside the handler (see HELPERS below).

const RESPONSE_CONTRACT_STATUS = Symbol('testResponseContractStatus');
const RESPONSE_CONTRACT_REASON = Symbol('testResponseContractReason');
const RESPONSE_CONTRACT_RANGE_METRICS = Symbol('testResponseContractRangeMetrics');
const RESPONSE_HISTORY_TIMING = Symbol('testResponseHistoryTiming');

const ROW_HWM = {
  projectionEpoch: 4,
  maxRowId: 30,
  maxMessageIndex: 9,
  rowCount: 10,
  rowMaxTimestamp: '2026-08-09T18:31:19.000Z',
  sourceAuthority: 'v2',
};

// ---------------------------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------------------------

test('same row identity + same query give the SAME ETag (key order and extras irrelevant)', () => {
  const a = sessionMessagesEtag('canonical-a', ROW_HWM, new URLSearchParams('id=session-a&limit=200'));
  const b = sessionMessagesEtag('canonical-a', { ...ROW_HWM }, new URLSearchParams('limit=200&id=session-a'));
  assert.equal(a, b);
  assert.match(a, /^"sm1-[0-9a-f]{20}"$/, 'strong, quoted "sm1-<20 hex>"');
  assert.ok(!a.startsWith('W/'), 'a strong validator is never W/-prefixed');
  // `nocache` is a client cache-buster hint and must NOT change the validator.
  const withNoCache = sessionMessagesEtag('canonical-a', ROW_HWM, new URLSearchParams('id=session-a&limit=200&nocache=1'));
  assert.equal(withNoCache, a, 'nocache is excluded from the validator');
});

test('an appended row, a changed projectionEpoch, or a changed limit/mode/before each differ', () => {
  const base = sessionMessagesEtag('canonical-a', ROW_HWM, new URLSearchParams('id=session-a&limit=200'));
  const appended = sessionMessagesEtag('canonical-a', { ...ROW_HWM, rowCount: 11, maxRowId: 31 }, new URLSearchParams('id=session-a&limit=200'));
  const epoch = sessionMessagesEtag('canonical-a', { ...ROW_HWM, projectionEpoch: 5 }, new URLSearchParams('id=session-a&limit=200'));
  const limit = sessionMessagesEtag('canonical-a', ROW_HWM, new URLSearchParams('id=session-a&limit=100'));
  const mode = sessionMessagesEtag('canonical-a', ROW_HWM, new URLSearchParams('id=session-a&limit=200&mode=turns'));
  const before = sessionMessagesEtag('canonical-a', ROW_HWM, new URLSearchParams('id=session-a&limit=200&before=cursor-x'));
  for (const [label, value] of [['appended row', appended], ['projectionEpoch', epoch], ['limit', limit], ['mode', mode], ['before', before]]) {
    assert.notEqual(value, base, `${label} must change the ETag`);
  }
  // A different row source id is likewise a different validator.
  assert.notEqual(sessionMessagesEtag('canonical-b', ROW_HWM, new URLSearchParams('id=session-a&limit=200')), base);
});

test('ifNoneMatchMatches: exact strong match and `*` match; weak entries and blanks never match', () => {
  const etag = sessionMessagesEtag('canonical-a', ROW_HWM, new URLSearchParams('id=session-a'));
  assert.equal(ifNoneMatchMatches(etag, etag), true);
  assert.equal(ifNoneMatchMatches(`"other", ${etag}`, etag), true, 'comma-separated list');
  assert.equal(ifNoneMatchMatches(`  ${etag}  `, etag), true, 'trimmed');
  assert.equal(ifNoneMatchMatches('*', etag), true);
  assert.equal(ifNoneMatchMatches(`W/${etag}`, etag), false, 'a weak entry never strong-matches');
  assert.equal(ifNoneMatchMatches('"nope"', etag), false);
  assert.equal(ifNoneMatchMatches('', etag), false);
  assert.equal(ifNoneMatchMatches(null, etag), false);
});

// ---------------------------------------------------------------------------------------------
// Handler (vm-loaded with a stubbed dependency graph)
// ---------------------------------------------------------------------------------------------

// Literal dispatch (no computed `require(<variable>)`, which the dynamic-require lint refuses):
// every relative specifier the composed handler can reach is named here.
const SANDBOX_MODULES = Object.freeze({
  './lib/conversation-read-protocol': Protocol,
  './lib/conversation-page-cursor': require('../lib/conversation-page-cursor'),
  './lib/conversation-turn-index': require('../lib/conversation-turn-index'),
  './lib/conversation-range-metrics': require('../lib/conversation-range-metrics'),
  './lib/agent-capabilities': require('../lib/agent-capabilities'),
  // A caller-injected value, never the real module: the composed handler only reaches this specifier
  // from `_localOwnerInstanceIds`, which no test here calls, and importing it would drag the module's
  // db.js closure into this test's reach (see the note at the top of this file).
  './lib/instance-identity-access': { getInstanceIdentity: () => ({ lineage: null }) },
  'node:crypto': require('node:crypto'),
});

function sandboxRequire(request) {
  if (Object.prototype.hasOwnProperty.call(SANDBOX_MODULES, request)) return SANDBOX_MODULES[request];
  throw new Error(`unexpected require in the composed session-messages source: ${request}`);
}

function loadSandbox(overrides = {}) {
  const source = require('./helpers/source-slice')
    .readLogicalSource(path.resolve(__dirname, '..', 'lib', 'api', 'session-messages.js'))
    .replace(/\b_deps\./g, '')
    .replace(/\nmodule\.exports = [\s\S]*$/, '')
    .replace(/require\('\.\.\//g, "require('./lib/");
  const start = source.indexOf('async function apiSessionMessages(');
  assert.ok(start >= 0, 'handler found in the composed module source');
  const sandbox = {
    require: sandboxRequire,
    SESSION_ID_RE: /^[a-z0-9-]+$/i,
    _imageOwnerInstanceId: () => '',
    _focusConversationRecovery() {},
    _resolveCanonicalRowSources: () => ({
      canonicalSessionId: 'canonical-a',
      sources: [{ id: 'canonical-a', reason: 'registered', rank: 1, isCanonical: true }],
    }),
    _loadSessionMessageExclusionsOffThread: async () => [],
    _peekSessionMessageExclusionsMemo: () => null,
    _convFailSoftEnabled: () => true,
    _sessionMessageRowsHwmOffThread: async () => ROW_HWM,
    _sessionMessagesForegroundBreaker: null,
    _sessionRowsFreshnessForSource: () => ({ fresh: true, expectedSize: 10, lagBytes: 0 }),
    _queueConversationCatchUpIfNeeded: () => false,
    _buildSessionMessagesPageResponseFromRowsOffThread: async () => Buffer.from(JSON.stringify(
      Protocol.authoritativeConversationPage({ sessionId: 'session-a', rowHwm: ROW_HWM, page: { messages: [] } }),
    )),
    _sessionHasCodexMessageSource: () => false,
    _memdaHistoryHttpCorrelationFromUrl: () => null,
    _kickUiRowMissImport: () => [],
    dbModule: { getDbPath: () => '/tmp/test.db', SESSION_IMAGES_DIR: '/tmp/images' },
    _RESPONSE_CONTRACT_STATUS: RESPONSE_CONTRACT_STATUS,
    _RESPONSE_CONTRACT_REASON: RESPONSE_CONTRACT_REASON,
    _RESPONSE_CONTRACT_RANGE_METRICS: RESPONSE_CONTRACT_RANGE_METRICS,
    _RESPONSE_HISTORY_TIMING: RESPONSE_HISTORY_TIMING,
    Buffer,
    process,
    URL,
    ...overrides,
  };
  vm.runInNewContext(`${source.slice(start)}\nthis.route = apiSessionMessages;\nthis.sessionMessagesEtag = sessionMessagesEtag;\nthis.ifNoneMatchMatches = ifNoneMatchMatches;`, sandbox);
  return sandbox;
}

function loadRoute(overrides = {}) {
  return loadSandbox(overrides).route;
}

// The two pure helpers, taken from the same slice (never a `require` of the composed module — see the
// note at the top of this file).
const HELPERS = loadSandbox();
const sessionMessagesEtag = HELPERS.sessionMessagesEtag;
const ifNoneMatchMatches = HELPERS.ifNoneMatchMatches;

async function callRoute(route, { query = 'id=session-a', headers = {} } = {}) {
  let statusCode = 0;
  let responseHeaders = {};
  let raw = Buffer.alloc(0);
  const res = {
    headersSent: false,
    setHeader(name, value) { responseHeaders[name] = value; },
    writeHead(status, nextHeaders) { statusCode = status; responseHeaders = { ...responseHeaders, ...(nextHeaders || {}) }; this.headersSent = true; },
    end(value) { raw = Buffer.isBuffer(value) ? value : Buffer.from(String(value == null ? '' : value)); },
  };
  await route({ headers }, res, new URL(`http://localhost/api/session/messages?${query}`));
  return { statusCode, headers: responseHeaders, raw };
}

test('(handler): a 200 page carries a strong ETag; the same rows + same query give the same ETag', async () => {
  const route = loadRoute();
  const first = await callRoute(route);
  const second = await callRoute(route);
  assert.equal(first.statusCode, 200);
  assert.match(first.headers.ETag, /^"sm1-[0-9a-f]{20}"$/);
  assert.equal(first.headers['Cache-Control'], 'private, no-cache');
  assert.equal(second.headers.ETag, first.headers.ETag);
  assert.ok(first.raw.length > 0, 'a 200 page has a body');
});

test('(handler): an appended row or a changed query gives a different ETag', async () => {
  const route = loadRoute();
  const base = (await callRoute(route)).headers.ETag;
  const appended = loadRoute({ _sessionMessageRowsHwmOffThread: async () => ({ ...ROW_HWM, rowCount: 11, maxRowId: 31 }) });
  const changedLimit = await callRoute(route, { query: 'id=session-a&limit=50' });
  const changedBefore = await callRoute(route, { query: 'id=session-a&before=cursor-x' });
  assert.notEqual((await callRoute(appended)).headers.ETag, base);
  assert.notEqual(changedLimit.headers.ETag, base);
  assert.notEqual(changedBefore.headers.ETag, base);
});

test('(handler): a matching If-None-Match is a 304 with no body, and the projection never runs', async () => {
  let builderCalls = 0;
  const route = loadRoute({
    _buildSessionMessagesPageResponseFromRowsOffThread: async () => {
      builderCalls += 1;
      return Buffer.from(JSON.stringify({ contractVersion: 2, messages: [] }));
    },
  });
  const page = await callRoute(route);
  assert.equal(builderCalls, 1, 'the first (unconditional) request projects once');
  const etag = page.headers.ETag;

  const revalidated = await callRoute(route, { headers: { 'if-none-match': etag } });
  assert.equal(revalidated.statusCode, 304);
  assert.equal(revalidated.headers.ETag, etag);
  assert.equal(revalidated.headers['Cache-Control'], 'private, no-cache');
  assert.equal(revalidated.raw.length, 0, '304 carries no body');
  assert.equal(builderCalls, 1, 'the projection is NOT invoked on a 304');

  // `*` matches too; a non-matching validator builds a fresh 200.
  assert.equal((await callRoute(route, { headers: { 'if-none-match': '*' } })).statusCode, 304);
  const stale = await callRoute(route, { headers: { 'if-none-match': '"sm1-00000000000000000000"' } });
  assert.equal(stale.statusCode, 200);
  assert.equal(builderCalls, 2);
});

test('the gzip-coded validator a browser stores ("x-gzip") also hits, and the 304 echoes it', async () => {
  let builderCalls = 0;
  const route = loadRoute({
    _buildSessionMessagesPageResponseFromRowsOffThread: async () => {
      builderCalls += 1;
      return Buffer.from(JSON.stringify({ contractVersion: 2, messages: [] }));
    },
  });
  const etag = (await callRoute(route)).headers.ETag;
  const coded = `${etag.slice(0, -1)}-gzip"`;
  assert.equal(ifNoneMatchMatches(coded, etag), true);
  assert.equal(ifNoneMatchMatches(`W/${coded}`, etag), false, 'a weak coded entry still never strong-matches');
  const revalidated = await callRoute(route, { headers: { 'if-none-match': coded } });
  assert.equal(revalidated.statusCode, 304, 'the coded echo is answered 304, not a full 200');
  assert.equal(revalidated.headers.ETag, coded, 'the 304 names the validator the client holds');
  assert.equal(builderCalls, 1, 'the projection is NOT invoked');
});

test('an empty page reached through a freshness fallback gets NO ETag and is never answered 304', async () => {
  const emptyHwm = { projectionEpoch: 0, maxRowId: 0, maxMessageIndex: -1, rowCount: 0, rowMaxTimestamp: '', sourceAuthority: 'v2' };
  const route = loadRoute({
    _sessionMessageRowsHwmOffThread: async () => emptyHwm,
    _sessionRowsFreshnessForSource: () => ({ fresh: true, expectedSize: 0, lagBytes: 0 }),
  });
  // rowCount 0 is "no row identity" → no validator, no 304 even with a matching-looking header.
  const response = await callRoute(route, { headers: { 'if-none-match': '*' } });
  assert.equal(response.statusCode, 200);
  assert.equal(response.headers.ETag, undefined);
  assert.notEqual(response.headers['Cache-Control'], 'private, no-cache');
});

test('a non-page status on the page path (contract-3 error → 503) keeps no-store and carries no ETag', async () => {
  const errorBuffer = Buffer.from(JSON.stringify({ contractVersion: 3, status: 'error' }));
  errorBuffer[RESPONSE_CONTRACT_STATUS] = 'error';
  const route = loadRoute({
    _buildSessionMessagesPageResponseFromRowsOffThread: async () => errorBuffer,
  });
  // No If-None-Match: the conditional short-circuit never fires, so the projection's own status shows.
  const response = await callRoute(route, { query: 'id=session-a&conversationContract=3' });
  assert.equal(response.statusCode, 503);
  assert.equal(response.headers.ETag, undefined);
  assert.equal(response.headers['Cache-Control'], 'no-store');
});

// ---------------------------------------------------------------------------------------------
// Lead-review corrections: the exclusion set is part of the body; only a FINAL page is cacheable
// ---------------------------------------------------------------------------------------------

const EXCLUSION_ROW_A = { ctm_session_id: 'session-a', role: 'user', text_hash: 'aaaa1111', timestamp: '2026-08-09T18:31:19.000Z' };

test('(2): a changed exclusion set at the SAME rowHwm gives a different ETag and is never answered 304', async () => {
  const rowB = { ...EXCLUSION_ROW_A, text_hash: 'bbbb2222' };
  const withA = loadRoute({ _loadSessionMessageExclusionsOffThread: async () => [EXCLUSION_ROW_A] });
  const withNone = loadRoute({ _loadSessionMessageExclusionsOffThread: async () => [] });
  const withB = loadRoute({ _loadSessionMessageExclusionsOffThread: async () => [rowB] });

  const a = await callRoute(withA);
  const none = await callRoute(withNone);
  const b = await callRoute(withB);
  assert.equal(a.statusCode, 200);
  assert.match(a.headers.ETag, /^"sm1-[0-9a-f]{20}"$/);
  assert.notEqual(a.headers.ETag, none.headers.ETag, 'an added exclusion changes the ETag');
  assert.notEqual(a.headers.ETag, b.headers.ETag, 'a changed exclusion changes the ETag');

  // A client holding A's page revalidates against the CHANGED set → the real page, never 304.
  const changed = await callRoute(withB, { headers: { 'if-none-match': a.headers.ETag } });
  assert.equal(changed.statusCode, 200, 'a changed exclusion set must not 304');
  assert.ok(changed.raw.length > 0);
  // …and the SAME set still gets the cheap 304.
  const same = await callRoute(withA, { headers: { 'if-none-match': a.headers.ETag } });
  assert.equal(same.statusCode, 304);

  // The pure helper agrees: the exclusion signature is an ETag input.
  const q = new URLSearchParams('id=session-a');
  assert.notEqual(sessionMessagesEtag('canonical-a', ROW_HWM, q, { exclusionSig: 'aaa' }), sessionMessagesEtag('canonical-a', ROW_HWM, q, { exclusionSig: 'bbb' }));
  assert.notEqual(sessionMessagesEtag('canonical-a', ROW_HWM, q, { exclusionSig: 'aaa' }), sessionMessagesEtag('canonical-a', ROW_HWM, q));
});

test('the exclusion signature is order-insensitive and covers every identifying key', async () => {
  const rowB = { ctm_session_id: 'session-a', role: 'assistant', text_hash: 'cccc3333', timestamp: '2026-08-09T18:31:20.000Z' };
  const routeA = loadRoute({ _loadSessionMessageExclusionsOffThread: async () => [EXCLUSION_ROW_A] });
  const routeReordered = loadRoute({ _loadSessionMessageExclusionsOffThread: async () => [rowB, EXCLUSION_ROW_A] });
  const routeReorderedOther = loadRoute({ _loadSessionMessageExclusionsOffThread: async () => [EXCLUSION_ROW_A, rowB] });
  const routeTimestampOnly = loadRoute({
    _loadSessionMessageExclusionsOffThread: async () => [EXCLUSION_ROW_A, { ...rowB, timestamp: '2026-08-09T18:31:21.000Z' }],
  });

  assert.equal(
    (await callRoute(routeReordered)).headers.ETag,
    (await callRoute(routeReorderedOther)).headers.ETag,
    'row order never matters (sorted keys)',
  );
  assert.notEqual(
    (await callRoute(routeReordered)).headers.ETag,
    (await callRoute(routeTimestampOnly)).headers.ETag,
    'a changed timestamp alone changes the signature',
  );
  assert.notEqual((await callRoute(routeA)).headers.ETag, (await callRoute(routeReordered)).headers.ETag);
});

test('an exclusion row with no text_hash is inert for the body, so it does not invalidate the validator', async () => {
  // `applyExclusions` (lib/session-messages-projection.js:97) skips a hashless row: it hides nothing.
  const routeNone = loadRoute({ _loadSessionMessageExclusionsOffThread: async () => [] });
  const routeHashless = loadRoute({
    _loadSessionMessageExclusionsOffThread: async () => [{ ctm_session_id: 'session-a', role: 'user', text_hash: '', timestamp: '2026-08-09T18:31:19.000Z' }],
  });
  const none = await callRoute(routeNone);
  const hashless = await callRoute(routeHashless);
  assert.equal(hashless.headers.ETag, none.headers.ETag, 'a hashless exclusion changes no row → same validator');
  assert.equal((await callRoute(routeHashless, { headers: { 'if-none-match': none.headers.ETag } })).statusCode, 304);
});

test('exclusionsDegraded (memo fallback): no ETag and never 304', async () => {
  const route = loadRoute({
    _loadSessionMessageExclusionsOffThread: async () => { throw new Error('exclusions read failed'); },
    _peekSessionMessageExclusionsMemo: () => [],
    _convFailSoftEnabled: () => true,
  });
  // `*` would 304 a healthy fresh source; the degraded exclusion set must suppress BOTH the ETag and the 304.
  const response = await callRoute(route, { headers: { 'if-none-match': '*' } });
  assert.equal(response.statusCode, 200);
  assert.equal(response.headers.ETag, undefined);
  assert.equal(response.headers['Cache-Control'], 'no-store');
});

test('only a FINAL page is cacheable: a contract-3 `upgrading` page and a `syncing` page carry no ETag', async () => {
  for (const status of ['upgrading', 'syncing']) {
    const buffer = Buffer.from(JSON.stringify({ contractVersion: 3, status }));
    buffer[RESPONSE_CONTRACT_STATUS] = status;
    const route = loadRoute({ _buildSessionMessagesPageResponseFromRowsOffThread: async () => buffer });
    const response = await callRoute(route, { query: 'id=session-a&conversationContract=3' });
    assert.equal(response.statusCode, 200, `${status} is a 200`);
    assert.equal(response.headers.ETag, undefined, `${status} carries no ETag`);
    assert.equal(response.headers['Cache-Control'], 'no-store', `${status} is not cacheable`);
  }
  // A `ready` contract-3 page in the same shape DOES carry the validator (the rule, not a blanket).
  const readyBuffer = Buffer.from(JSON.stringify({ contractVersion: 3, status: 'ready' }));
  readyBuffer[RESPONSE_CONTRACT_STATUS] = 'ready';
  const readyRoute = loadRoute({ _buildSessionMessagesPageResponseFromRowsOffThread: async () => readyBuffer });
  const ready = await callRoute(readyRoute, { query: 'id=session-a&conversationContract=3' });
  assert.equal(ready.statusCode, 200);
  assert.match(ready.headers.ETag, /^"sm1-[0-9a-f]{20}"$/);
  assert.equal(ready.headers['Cache-Control'], 'private, no-cache');
});

test('a stale source always projects: a matching If-None-Match is not answered 304', async () => {
  let builderCalls = 0;
  const route = loadRoute({
    _sessionRowsFreshnessForSource: () => ({ fresh: false, expectedSize: 10, lagBytes: 99 }),
    _buildSessionMessagesPageResponseFromRowsOffThread: async () => {
      builderCalls += 1;
      return Buffer.from(JSON.stringify(Protocol.authoritativeConversationPage({ sessionId: 'session-a', rowHwm: ROW_HWM, page: { messages: [] } })));
    },
  });
  const first = await callRoute(route);
  assert.equal(first.statusCode, 200);
  assert.equal(first.headers.ETag, undefined, 'a stale page is not cacheable');
  assert.equal(builderCalls, 1);
  // The validator a fresh response WOULD have produced must not short-circuit a stale source.
  const second = await callRoute(route, { headers: { 'if-none-match': '*' } });
  assert.equal(second.statusCode, 200, 'a stale source projects instead of 304');
  assert.equal(second.headers.ETag, undefined);
  assert.equal(builderCalls, 2, 'the projection runs on every stale request');
});
