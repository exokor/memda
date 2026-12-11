'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const Protocol = require('../lib/conversation-read-protocol');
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
};

function assertV2(body) {
  assert.equal(body.contractVersion, 2);
  assert.ok(Array.isArray(body.messages));
  assert.equal(typeof body.timeline, 'object');
  assert.equal(typeof body.result, 'object');
  assert.equal(typeof body.coverage, 'object');
  for (const field of [
    'kind', 'level', 'complete', 'authoritative', 'generation',
    'lowerBound', 'upperBound', 'rangeCursor', 'olderCursor', 'newerCursor', 'gaps',
  ]) assert.ok(Object.hasOwn(body.coverage, field), `coverage.${field}`);
  assert.ok(Object.hasOwn(body, 'rowHwm'));
}

function loadRoute(overrides = {}) {
  const source = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js') + '\n' + require('./helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(__dirname, '..', 'lib', 'api', 'session-messages.js'))).replace(/\b_deps\./g, '').replace(/\nmodule\.exports = [\s\S]*$/, '').replace(/require\('\.\.\//g, "require('./lib/") /* moved session-messages API */;
  const start = source.indexOf('async function apiSessionMessages(');
  const end = source.indexOf('\nfunction _promptVersionHash(', start);
  // _kickUiRowMissImport used to sit between apiSessionMessages and _promptVersionHash in
  // server.js, so the slice above used to carry it. apiSessionMessages now lives in the appended
  // module; splice the still-server-side helper definition in ahead of it so its real body runs.
  const kickStart = source.indexOf('function _kickUiRowMissImport(');
  const kickEnd = source.indexOf('\nfunction _promptVersionHash(', kickStart);
  const sandbox = {
    require(request) {
      if (request === './lib/conversation-read-protocol') return Protocol;
      if (request === './lib/conversation-page-cursor') return require('../lib/conversation-page-cursor');
      if (request === './lib/conversation-range-metrics') return require('../lib/conversation-range-metrics');
      // The conversation-less-provider early return reads the capability record inline.
      if (request === './lib/agent-capabilities') return require('../lib/agent-capabilities');
      return require(request);
    },
    // The early return's off-thread catalog-provider read. The default names NO provider,
    // which is not a verdict, so every pre-existing contract-4 case keeps today's path unchanged;
    // the cases below override it.
    _readSessionCatalogProviderOffThread: async () => ({ provider: '', agentSessionCount: 0 }),
    SESSION_ID_RE: /^[a-z0-9-]+$/i,
    _focusConversationRecovery() {},
    // The image-url owner accessor is
    // defined ABOVE apiSessionMessages (first declaration of the moved session-messages module), so the
    // slice below cannot carry its definition -- stubbed here like the file's other module-scope reads.
    // '' is the real accessor's own answer for a not-yet-minted identity, i.e. today's machine-blind url;
    // the named-owner case is the integration suite's (it hands imageOwnerInstanceId to the page op).
    _imageOwnerInstanceId: () => '',
    _resolveCanonicalRowSources: () => ({
      canonicalSessionId: 'canonical-a',
      sources: [{ id: 'canonical-a', reason: 'registered', rank: 1 }],
    }),
    _loadSessionMessageExclusionsOffThread: async () => [],
    _peekSessionMessageExclusionsMemo: () => null,
    // Mirrors boolFlag('CTM_CONV_FAILSOFT', true) -- default ON, '0' opts out.
    // These pre-existing contract tests never fail exclusions/HWM, so the flag value is
    // inert for them either way; stubbed so the route body doesn't ReferenceError.
    _convFailSoftEnabled: () => process.env.CTM_CONV_FAILSOFT !== '0',
    _sessionMessagesForegroundBreaker: null,
    _sessionMessageRowsHwmOffThread: async () => ROW_HWM,
    _sessionRowsFreshnessForSource: () => ({ fresh: true, expectedSize: 10, lagBytes: 0 }),
    _queueConversationCatchUpIfNeeded: () => false,
    _buildSessionMessagesPageResponseFromRowsOffThread: async () => Buffer.from(JSON.stringify(
      Protocol.authoritativeConversationPage({ sessionId: 'session-a', rowHwm: ROW_HWM, page: { messages: [] } }),
    )),
    _seedScopedRowCursorRegistryOffMain: async () => ({}),
    requestTargetedConversationImport: async () => ({}),
    _sessionHasCodexMessageSource: () => false,
    _memdaHistoryHttpCorrelationFromUrl: () => null,
    // The remaining injected reads the moved route body can reach; tests that exercise a
    // v4 path override them via `overrides`.
    getSession: () => null,
    _standupStatusText: () => '',
    _buildConversationPageV4OffThread: async () => { throw new Error('v4 worker op is not stubbed by this test'); },
    dbModule: { getDbPath: () => '/tmp/test.db', SESSION_IMAGES_DIR: '/tmp/images' },
    errorSink: { report() {} },
    _RESPONSE_CONTRACT_STATUS: RESPONSE_CONTRACT_STATUS,
    _RESPONSE_CONTRACT_REASON: RESPONSE_CONTRACT_REASON,
    _RESPONSE_CONTRACT_RANGE_METRICS: RESPONSE_CONTRACT_RANGE_METRICS,
    _RESPONSE_HISTORY_TIMING: RESPONSE_HISTORY_TIMING,
    Buffer,
    process,
    URL,
    ...overrides,
  };
  vm.runInNewContext(`${source.slice(kickStart, kickEnd)}\n${source.slice(start, end)}\nthis.route = apiSessionMessages;`, sandbox);
  return sandbox.route;
}

test('v3 route delegates cursor, epochs, HWM, and proof authority to the worker snapshot', async () => {
  let payload = null;
  const body = {
    contractVersion: 3,
    timeline: { id: 'session:session-a:rows-v3', contentEpoch: 4, rangeEpoch: 2 },
    rowHwm: { contentEpoch: 4, rangeEpoch: 2, durableRowCount: 1,
      maxMessageIndex: 0, maxRowUuid: 'u0' },
    records: [{ recordKey: 'row:u0', historyRowUuid: 'u0', historyIndex: 0,
      orderKey: '0:0', role: 'assistant', text: 'durable' }],
    page: { direction: 'range', rangeCursor: 'self', olderCursor: null, newerCursor: null,
      hasOlder: false, hasNewer: false, sourceRowCount: 1, visibleRecordCount: 1,
      coveredSourceRowCount: 1, excludedSourceRowCount: 0, residualSourceRowCount: 0,
      lowerBound: { rowUuid: 'u0', orderKey: '0:0', messageIndex: 0 },
      upperBound: { rowUuid: 'u0', orderKey: '0:0', messageIndex: 0 }, proofVersion: 1 },
    result: { status: 'ready' },
  };
  const route = loadRoute({
    _buildSessionMessagesPageResponseFromRowsOffThread: async (value) => {
      payload = value;
      const buffer = Buffer.from(JSON.stringify(body));
      buffer[RESPONSE_CONTRACT_STATUS] = 'ready';
      return buffer;
    },
  });
  const response = await callRoute(route, 'id=session-a&conversationContract=3');
  assert.equal(response.statusCode, 200);
  assert.equal(response.body.contractVersion, 3);
  assert.equal(payload.contractVersion, 3);
  assert.equal(payload.direction, 'range');
  assert.equal(payload.cursor, null);
  assert.equal(Object.hasOwn(payload, 'cursorContext'), false);
  assert.equal(Object.hasOwn(payload, 'extra'), false);
  assert.equal(Object.hasOwn(payload, 'rowHwm'), false);
});

test('v3 route exposes correlated queue/query/render timing without parsing the response body', async () => {
  const Metrics = require('../lib/conversation-range-metrics');
  Metrics.resetForTests();
  const route = loadRoute({
    _memdaHistoryHttpCorrelationFromUrl: () => ({
      fields: {
        historyRequestId: 17,
        historyContractVersion: 3,
        historyCycleId: 5,
        historyMode: 'prepend',
        requestedCursor: 'older-cursor',
        requestedGeneration: 4,
        requestedOrderingGeneration: 2,
      },
      error: '',
    }),
    _buildSessionMessagesPageResponseFromRowsOffThread: async () => {
      const buffer = Buffer.from(JSON.stringify({
        contractVersion: 3,
        timeline: { id: 'session:canonical-a:rows-v3', contentEpoch: 4, rangeEpoch: 2 },
        rowHwm: { durableRowCount: 1, maxMessageIndex: 0 },
        records: [],
        page: { sourceRowCount: 1, visibleRecordCount: 0 },
        result: { status: 'ready' },
      }));
      buffer[RESPONSE_CONTRACT_STATUS] = 'ready';
      buffer[RESPONSE_CONTRACT_RANGE_METRICS] = {
        sessionId: 'canonical-a', status: 'ready', latencyMs: 14,
        queryMs: 6, renderMs: 8,
      };
      buffer[RESPONSE_HISTORY_TIMING] = {
        totalMs: 19, queueMs: 5, queryMs: 6, renderMs: 8, workerMs: 14,
      };
      return buffer;
    },
  });

  const response = await callRoute(route, 'id=session-a&conversationContract=3');
  assert.equal(response.statusCode, 200);
  assert.match(response.headers['Server-Timing'], /ctm_history;dur=19/);
  assert.match(response.headers['Server-Timing'], /ctm_queue;dur=5/);
  assert.match(response.headers['Server-Timing'], /ctm_query;dur=6/);
  assert.match(response.headers['Server-Timing'], /ctm_render;dur=8/);
  assert.equal(response.headers['X-CTM-History-Total-Ms'], '19');
  const snapshot = Metrics.snapshot('canonical-a');
  assert.equal(snapshot.lastProvidedPage.requestId, 17);
  assert.equal(snapshot.lastProvidedPage.queueMs, 5);
});

test('v3 route queues targeted recovery before serving stale canonical rows', async () => {
  const queued = [];
  const route = loadRoute({
    _sessionRowsFreshnessForSource: () => ({
      fresh: false,
      state: 'catching_up',
      expectedSize: 145 * 1024 * 1024,
      importedSize: 94 * 1024 * 1024,
      lagBytes: 51 * 1024 * 1024,
    }),
    _queueConversationCatchUpIfNeeded: (...args) => {
      queued.push(args);
      return true;
    },
    _buildSessionMessagesPageResponseFromRowsOffThread: async () => {
      const buffer = Buffer.from(JSON.stringify({
        contractVersion: 3,
        records: [],
        result: { status: 'syncing' },
      }));
      buffer[RESPONSE_CONTRACT_STATUS] = 'syncing';
      return buffer;
    },
  });

  const response = await callRoute(route, 'id=session-a&conversationContract=3');

  assert.equal(response.statusCode, 200);
  assert.equal(queued.length, 1);
  assert.equal(queued[0][0], 'session-a');
  assert.equal(queued[0][1].state, 'catching_up');
  assert.equal(queued[0][2], 'canonical-row-page-stale');
  assert.deepEqual(Array.from(queued[0][3].sourceIds), ['canonical-a']);
});

test('v3 route maps worker range invalidation metadata to HTTP 409 without parsing the body', async () => {
  const route = loadRoute({
    _buildSessionMessagesPageResponseFromRowsOffThread: async () => {
      const buffer = Buffer.from(JSON.stringify({
        contractVersion: 3, records: [], result: { status: 'range-invalidated', reason: 'rangeEpoch' },
      }));
      buffer[RESPONSE_CONTRACT_STATUS] = 'range-invalidated';
      buffer[RESPONSE_CONTRACT_REASON] = 'rangeEpoch';
      return buffer;
    },
  });
  const response = await callRoute(route,
    'id=session-a&conversationContract=3&before=opaque-v3-cursor');
  assert.equal(response.statusCode, 409);
  assert.equal(response.body.result.status, 'range-invalidated');
  assert.equal(response.body.result.reason, 'rangeEpoch');
});

async function callRoute(route, query = 'id=session-a') {
  let statusCode = 0;
  let headers = {};
  let raw = Buffer.alloc(0);
  const res = {
    setHeader(name, value) { headers[name] = value; },
    writeHead(status, nextHeaders) { statusCode = status; headers = { ...headers, ...(nextHeaders || {}) }; },
    end(value) { raw = Buffer.isBuffer(value) ? value : Buffer.from(String(value || '')); },
  };
  await route({}, res, new URL(`http://localhost/api/session/messages?${query}`));
  return { statusCode, headers, body: JSON.parse(raw.toString('utf8')) };
}

test('correlated Memda HTTP history preserves v2 serving and response headers', async () => {
  const fields = {
    historyRequestId: 17,
    historyContractVersion: 3,
    historyCycleId: 5,
    historyMode: 'replace',
    requestedCursor: 'cursor-a',
    requestedGeneration: 4,
    requestedOrderingGeneration: 9,
  };
  const route = loadRoute({
    _memdaHistoryHttpCorrelationFromUrl: () => ({ fields, error: '' }),
  });
  const response = await callRoute(route);
  assert.equal(response.statusCode, 200);
  assertV2(response.body);
  assert.equal(response.headers['X-CTM-History-Request-Id'], '17');
  assert.equal(response.headers['X-CTM-History-Contract-Version'], '3');
  assert.equal(response.headers['X-CTM-History-Requested-Ordering-Generation'], '9');
});

test('invalid Memda HTTP history correlation returns the complete v2 error envelope', async () => {
  const route = loadRoute({
    _memdaHistoryHttpCorrelationFromUrl: () => ({
      fields: {
        historyRequestId: 0, historyContractVersion: 3, historyCycleId: 0,
        historyMode: 'replace', requestedCursor: '', requestedGeneration: 0,
        requestedOrderingGeneration: 0,
      },
      error: 'invalid_history_contract',
    }),
  });
  const response = await callRoute(route);
  assert.equal(response.statusCode, 400);
  assertV2(response.body);
  assert.equal(response.body.result.reason, 'invalid_history_contract');
  assert.equal(response.body.error, 'invalid_history_contract');
});

test('all non-authoritative serving states use the complete v2 envelope', () => {
  for (const state of [
    ['file-only-upgrade', 'row_import_pending', 'canonical_rows_not_ready'],
    ['rows-catching-up', 'row_import_pending', 'canonical_rows_not_ready'],
    ['source-missing', 'row_import_pending', 'canonical_source_unavailable'],
    ['read-pool-disabled', 'row_import_pending', 'canonical_reader_unavailable'],
  ]) {
    const body = Protocol.pendingConversationEnvelope({
      source: state[1], reason: state[2], observedAt: '2026-08-09T18:31:22.000Z',
    });
    assertV2(body);
    assert.equal(body.result.status, 'degraded', state[0]);
    assert.equal(body.result.source, state[1], state[0]);
    assert.equal(body.result.reason, state[2], state[0]);
    assert.equal(body.coverage.authoritative, false, state[0]);
    assert.equal(body.coverage.rangeCursor, null, state[0]);
    assert.equal(body.rowHwm, null, state[0]);
    assert.equal(body.retryAfterMs, 750, state[0]);
  }
});

test('real route returns v2 canonical_reader_unavailable when read pool preflight rejects (CTM_CONV_FAILSOFT=0)', async () => {
  // With fail-soft ON (the default) this same rejection now serves the page from last-known-good
  // exclusions instead — see tests/conv-foreground-failsoft.test.js. This test re-pins to the
  // kill switch to keep asserting the ORIGINAL fail-hard-to-pending law still exists and is
  // reachable, which is exactly what CTM_CONV_FAILSOFT=0 exists to preserve byte-for-byte.
  const previous = process.env.CTM_CONV_FAILSOFT;
  process.env.CTM_CONV_FAILSOFT = '0';
  try {
    const route = loadRoute({
      _loadSessionMessageExclusionsOffThread: async () => {
        const error = new Error('disabled');
        error.code = 'CTM_READ_POOL_DISABLED';
        throw error;
      },
    });
    const response = await callRoute(route);
    assert.equal(response.statusCode, 200);
    assertV2(response.body);
    assert.equal(response.body.result.reason, 'canonical_reader_unavailable');
  } finally {
    if (previous === undefined) delete process.env.CTM_CONV_FAILSOFT;
    else process.env.CTM_CONV_FAILSOFT = previous;
  }
});

test('real route keeps committed rows visible while import freshness is catching up', async () => {
  let payload = null;
  const catchingUp = Protocol.ensureV2ConversationEnvelope({
    messages: [{ id: 'm0', text: 'committed' }],
    timeline: { identity: 'canonical-a:projection-4', generation: 4, freshness: 'catching_up', observedAt: 'now' },
    result: { status: 'degraded', source: 'session_message_rows', reason: 'catching_up' },
    // A catching-up page carries no synthesized gap — it is a tail with
    // `catchingUp:true`, not a `gapped` page.
    coverage: { kind: 'latest-turns', level: 'tail', complete: false, authoritative: false, generation: 4,
      lowerBound: null, upperBound: null, rangeCursor: null, olderCursor: null, newerCursor: null, gaps: [],
      catchingUp: true, lag: null },
    rowHwm: ROW_HWM,
  });
  const route = loadRoute({
    _sessionRowsFreshnessForSource: () => ({ fresh: false, expectedSize: 20, lagBytes: 10 }),
    _buildSessionMessagesPageResponseFromRowsOffThread: async (value) => {
      payload = value;
      return Buffer.from(JSON.stringify(catchingUp));
    },
  });
  const response = await callRoute(route);
  assert.equal(response.statusCode, 200);
  assert.equal(response.body.messages[0].text, 'committed');
  assert.equal(payload.extra.settled, false);
  assert.equal(payload.extra.catchingUp, true);
  assert.equal(payload.extra.readiness.reason, 'catching_up');
  assert.equal(response.body.coverage.level, 'tail');
  assert.equal(response.body.coverage.catchingUp, true);
});

test('real route distinguishes authoritative empty from a missing canonical source', async () => {
  let emptyPayload = null;
  const emptyRoute = loadRoute({
    _sessionMessageRowsHwmOffThread: async () => ({ ...ROW_HWM, rowCount: 0, maxMessageIndex: -1 }),
    _sessionRowsFreshnessForSource: () => ({ fresh: true, expectedSize: 0, lagBytes: 0 }),
    _buildSessionMessagesPageResponseFromRowsOffThread: async (value) => {
      emptyPayload = value;
      return Buffer.from(JSON.stringify(Protocol.authoritativeConversationPage({
        sessionId: 'session-a', rowHwm: value.extra.rowHwm,
        page: { messages: [], total: 0, has_more: false },
      })));
    },
  });
  const empty = await callRoute(emptyRoute);
  assert.equal(empty.statusCode, 200);
  assert.equal(empty.body.coverage.authoritative, true);
  assert.equal(emptyPayload.allowAuthoritativeEmpty, true);

  const missingRoute = loadRoute({
    _resolveCanonicalRowSources: () => ({ canonicalSessionId: 'session-a', sources: [
      { id: 'session-a', reason: 'fallback', rank: 1 },
    ] }),
    _sessionMessageRowsHwmOffThread: async () => ({ ...ROW_HWM, rowCount: 0, maxMessageIndex: -1 }),
    _sessionRowsFreshnessForSource: () => ({ fresh: false, expectedSize: 0, lagBytes: 0 }),
  });
  const missing = await callRoute(missingRoute);
  assert.equal(missing.body.result.reason, 'canonical_source_unavailable');
});

test('real route never promotes a linked agent fragment to canonical history', async () => {
  let pageReads = 0;
  const route = loadRoute({
    _resolveCanonicalRowSources: () => ({
      canonicalSessionId: 'canonical-a',
      sources: [
        { id: 'agent-a', reason: 'requested_agent', isCanonical: false, rank: 1 },
        { id: 'canonical-a', reason: 'canonical_ctm', isCanonical: true, rank: 2 },
      ],
    }),
    _sessionMessageRowsHwmOffThread: async (sourceId) => sourceId === 'agent-a'
      ? { ...ROW_HWM, rowCount: 8 }
      : { ...ROW_HWM, rowCount: 0, maxMessageIndex: -1 },
    _sessionRowsFreshnessForSource: (_sessionId, sourceId) => sourceId === 'agent-a'
      ? { fresh: true, expectedSize: 8, lagBytes: 0 }
      : { fresh: false, expectedSize: 8, lagBytes: 8 },
    _buildSessionMessagesPageResponseFromRowsOffThread: async () => {
      pageReads += 1;
      return Buffer.from('{}');
    },
  });
  const response = await callRoute(route);
  assert.equal(response.statusCode, 200);
  assertV2(response.body);
  assert.equal(response.body.result.source, 'row_import_pending');
  assert.equal(response.body.result.reason, 'canonical_rows_not_ready');
  assert.equal(response.body.coverage.authoritative, false);
  assert.equal(pageReads, 0, 'a linked source is import evidence, never a serving coordinate space');
});

test('stale cursor is a typed 409-compatible v2 envelope', () => {
  const body = Protocol.staleCursorEnvelope({
    identity: 'session-a:projection-4', generation: 4, reason: 'generation',
  });
  assertV2(body);
  assert.equal(body.result.status, 'stale_cursor');
  assert.equal(body.result.source, 'session_message_rows');
  assert.equal(body.result.reason, 'generation');
  assert.equal(body.retryAfterMs, 0);
  assert.equal(body.timeline.identity, 'session-a:projection-4');
  assert.equal(body.timeline.generation, 4);
});

test('the HTTP route maps stale cursor validation to status 409 and the v2 envelope', () => {
  const source = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js') + '\n' + require('./helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(__dirname, '..', 'lib', 'api', 'session-messages.js'))).replace(/\b_deps\./g, '').replace(/\nmodule\.exports = [\s\S]*$/, '').replace(/require\('\.\.\//g, "require('./lib/") /* moved session-messages API */;
  const start = source.indexOf('async function apiSessionMessages(');
  const end = source.indexOf('\nfunction _promptVersionHash(', start);
  const handler = source.slice(start, end);
  assert.match(handler, /validation\.error === 'stale_cursor'/);
  assert.match(handler, /sendJson\(409, Protocol\.staleCursorEnvelope\(/);
  assert.match(handler, /result\?\.staleCursor === true/);
  assert.doesNotMatch(handler, /res\.end\(JSON\.stringify\(\{\s*error:\s*['"]stale_cursor/);
});

test('v3 negotiation has a row-only rollback switch and records worker-owned page metrics', () => {
  const source = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js') + '\n' + require('./helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(__dirname, '..', 'lib', 'api', 'session-messages.js'))).replace(/\b_deps\./g, '').replace(/\nmodule\.exports = [\s\S]*$/, '').replace(/require\('\.\.\//g, "require('./lib/") /* moved session-messages API */;
  const start = source.indexOf('async function apiSessionMessages(');
  const end = source.indexOf('\nfunction _promptVersionHash(', start);
  const handler = source.slice(start, end);
  assert.match(handler, /process\.env\.CTM_CONVERSATION_V3 !== '0'/);
  assert.match(handler, /conversationContract === 3/);
  assert.match(handler, /recordAuthoritativePage/);
  assert.doesNotMatch(handler, /session_conversations/);
});

test('invalid requests also retain the v2 response contract', () => {
  const body = Protocol.conversationErrorEnvelope({
    status: 'invalid_request', reason: 'missing_session_id',
  });
  assertV2(body);
  assert.equal(body.result.status, 'invalid_request');
  assert.equal(body.result.reason, 'missing_session_id');
  assert.equal(body.coverage.authoritative, false);
});

test('authoritative row page has exact cursor coverage and canonical timeline identity', () => {
  const body = Protocol.authoritativeConversationPage({
    sessionId: 'session-a',
    canonicalSessionId: 'canonical-a',
    mode: 'turns',
    offset: 0,
    limit: 10,
    rowHwm: ROW_HWM,
    page: {
      messages: [{ id: 'm0', historyIndex: 0 }, { id: 'm1', historyIndex: 1 }],
      total: 10,
      turn_count: 2,
      next_offset: 2,
      has_more: true,
    },
  });
  assertV2(body);
  assert.equal(body.result.status, 'ok');
  assert.equal(body.result.source, 'session_message_rows');
  assert.equal(body.timeline.identity, 'canonical-a:projection-4');
  assert.equal(body.timeline.generation, 4);
  assert.equal(body.coverage.authoritative, true);
  assert.ok(body.coverage.rangeCursor);
  assert.deepEqual(body.rowHwm, ROW_HWM);
});

test('protocol diagnostics count missing fields by serving source', () => {
  Protocol.resetConversationProtocolDiagnostics();
  const body = Protocol.ensureV2ConversationEnvelope({ messages: [] }, {
    source: 'test-incomplete-source',
  });
  assertV2(body);
  const diagnostics = Protocol.conversationProtocolDiagnostics();
  assert.equal(diagnostics.fieldDropsBySource['test-incomplete-source'].timeline, 1);
  assert.equal(diagnostics.fieldDropsBySource['test-incomplete-source'].coverage, 1);
  assert.equal(diagnostics.fieldDropsBySource['test-incomplete-source']['coverage.rangeCursor'], 1);
  assert.equal(diagnostics.fieldDropsBySource['test-incomplete-source']['result.status'], 1);
  assert.equal(diagnostics.fieldDropsBySource['test-incomplete-source'].rowHwm, 1);
});

test('v4 route dispatches to the v4 worker op and maps status and worker errors', async () => {
  let payload = null;
  const okBody = (status) => {
    const buffer = Buffer.from(JSON.stringify({ contractVersion: 4, status, turns: [] }));
    buffer[RESPONSE_CONTRACT_STATUS] = status;
    return buffer;
  };
  const route = loadRoute({
    _buildConversationPageV4OffThread: async (value) => { payload = value; return okBody('ready'); },
    _buildSessionMessagesPageResponseFromRowsOffThread: async () => { throw new Error('v3 op must not run'); },
    getSession: () => ({ status: 'busy' }),
    _standupStatusText: (s) => s.status,
  });
  const ok = await callRoute(route, 'id=session-a&conversationContract=4&before=k%7Ct%7C2&limitTurns=5&outline=1');
  assert.equal(ok.statusCode, 200);
  assert.equal(ok.body.contractVersion, 4);
  assert.equal(payload.sessionId, 'canonical-a');
  assert.equal(payload.before, 'k|t|2');
  assert.equal(payload.limitTurns, 5);
  assert.equal(payload.outline, true);
  assert.equal(payload.sessionGenerating, true);
  assert.equal(payload.freshness.fresh, true);

  const stale = loadRoute({ _buildConversationPageV4OffThread: async () => okBody('range-invalidated') });
  assert.equal((await callRoute(stale, 'id=session-a&conversationContract=4')).statusCode, 409);
  const bad = loadRoute({ _buildConversationPageV4OffThread: async () => okBody('invalid_request') });
  assert.equal((await callRoute(bad, 'id=session-a&conversationContract=4')).statusCode, 400);

  const failing = loadRoute({
    _buildConversationPageV4OffThread: async () => ({ error: { code: 'SQLITE_READONLY', message: 'x' } }),
  });
  const err = await callRoute(failing, 'id=session-a&conversationContract=4');
  assert.equal(err.statusCode, 503);
  assert.deepEqual(err.body, {
    contractVersion: 4, status: 'error', transient: true, retryAfterMs: 750, reason: 'SQLITE_READONLY',
  });
});

test('v4 route heals a missing turn index on the writer DB and retries the worker once', async () => {
  const calls = [];
  let healed = 0;
  const okBuffer = () => {
    const buffer = Buffer.from(JSON.stringify({ contractVersion: 4, status: 'ready', turns: new Array(40).fill({}) }));
    buffer[RESPONSE_CONTRACT_STATUS] = 'ready';
    return buffer;
  };
  const route = loadRoute({
    require(request) {
      if (request === './lib/conversation-turn-index') {
        return { ensureTurnIndex: (db, id) => { healed += 1; assert.equal(db, 'writer-db'); assert.equal(id, 'canonical-a'); } };
      }
      return require(request === './lib/conversation-read-protocol' ? '../lib/conversation-read-protocol'
        : request === './lib/conversation-page-cursor' ? '../lib/conversation-page-cursor'
          : request === './lib/conversation-range-metrics' ? '../lib/conversation-range-metrics' : request);
    },
    dbModule: { getDbPath: () => '/tmp/test.db', SESSION_IMAGES_DIR: '/tmp/images', getDb: () => 'writer-db' },
    _buildConversationPageV4OffThread: async () => {
      calls.push(healed);
      return healed ? okBuffer() : { error: { code: 'turn_index_missing', message: 'x' } };
    },
  });
  const ok = await callRoute(route, 'id=session-a&conversationContract=4');
  assert.equal(ok.statusCode, 200);
  assert.equal(ok.body.turns.length, 40);
  assert.deepEqual(calls, [0, 1]);

  // still failing after the heal: exactly one retry, then the typed 503
  let attempts = 0;
  const stuck = loadRoute({
    require: (request) => (request === './lib/conversation-turn-index'
      ? { ensureTurnIndex() {} }
      : require(request === './lib/conversation-read-protocol' ? '../lib/conversation-read-protocol'
        : request === './lib/conversation-page-cursor' ? '../lib/conversation-page-cursor'
          : request === './lib/conversation-range-metrics' ? '../lib/conversation-range-metrics' : request)),
    dbModule: { getDbPath: () => '/tmp/test.db', SESSION_IMAGES_DIR: '/tmp/images', getDb: () => 'writer-db' },
    _buildConversationPageV4OffThread: async () => { attempts += 1; return { error: { code: 'turn_index_missing' } }; },
  });
  const failed = await callRoute(stuck, 'id=session-a&conversationContract=4');
  assert.equal(failed.statusCode, 503);
  assert.equal(failed.body.reason, 'turn_index_missing');
  assert.equal(attempts, 2);
});

test('a v4 read with no canonical row source is a typed 503 AND triggers the same targeted import as v2/v3', async () => {
  const imports = [];
  const route = loadRoute({
    _resolveCanonicalRowSources: () => ({
      canonicalSessionId: 'canonical-a',
      sources: [{ id: 'sibling-b', reason: 'registered', rank: 1 }], // rows live only under a non-canonical sibling
    }),
    requestTargetedConversationImport: async (ids, reason, opts) => { imports.push({ ids, reason, opts }); return {}; },
    _buildConversationPageV4OffThread: async () => { throw new Error('the v4 worker must not run without a canonical source'); },
  });
  const response = await callRoute(route, 'id=session-a&conversationContract=4');
  assert.equal(response.statusCode, 503);
  assert.deepEqual(response.body, {
    contractVersion: 4, status: 'error', transient: true, retryAfterMs: 750, reason: 'no_canonical_source',
  });
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(imports.length, 1, 'the targeted import is requested');
  assert.deepEqual([...imports[0].ids], ['sibling-b']);
  assert.equal(imports[0].reason, 'ui-row-miss');
});

// A session whose catalog provider's history surface IS the terminal is a PERMANENT, settled answer -- 200 with zero
// turns -- never the transient 503 and never an import kick. The provider arrives through
// the `_readSessionCatalogProviderOffThread` read-pool dep (never a main-thread catalog read).
test('a shell-provider v4 read is the settled empty page, with no import kick, no focus and no worker run', async () => {
  const imports = [];
  const focused = [];
  let depCalls = 0;
  const route = loadRoute({
    // ctm_sessions.provider = 'shell' with no agent_sessions row: the no-provider shape.
    _readSessionCatalogProviderOffThread: async (id) => {
      depCalls += 1;
      assert.equal(id, 'session-a');
      return { provider: 'shell', agentSessionCount: 0 };
    },
    requestTargetedConversationImport: async (ids, reason, opts) => { imports.push({ ids, reason, opts }); return {}; },
    _focusConversationRecovery: (id) => { focused.push(id); },
    // The early return must land BEFORE source resolution and the v4 worker: both throw if reached.
    _resolveCanonicalRowSources: () => { throw new Error('a conversation-less provider has no row source to resolve'); },
    _buildConversationPageV4OffThread: async () => { throw new Error('the v4 worker must not run for a conversation-less provider'); },
  });
  const response = await callRoute(route, 'id=session-a&conversationContract=4');
  assert.equal(depCalls, 1);
  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.body, {
    contractVersion: 4,
    status: 'ready',
    turns: [],
    reason: 'no_structured_transcript',
    historySurface: 'terminal',
  });
  assert.equal(response.headers['Cache-Control'], 'no-store');
  assert.deepEqual(focused, [], 'no conversation recovery focus for a provider that cannot have rows');
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(imports.length, 0, 'no targeted import is kicked for a provider that cannot have rows');
});

test('a legacy unknown-provider row with no agent session is the same settled empty page', async () => {
  const route = loadRoute({
    _readSessionCatalogProviderOffThread: async () => ({ provider: 'unknown', agentSessionCount: 0 }),
    _buildConversationPageV4OffThread: async () => { throw new Error('the v4 worker must not run without a canonical source'); },
  });
  const response = await callRoute(route, 'id=session-a&conversationContract=4');
  assert.equal(response.statusCode, 200);
  assert.equal(response.body.reason, 'no_structured_transcript');
  assert.equal(response.body.historySurface, 'terminal');
});

test('a legacy unknown-provider row WITH an agent session keeps the v4 no_canonical_source 503 + kick', async () => {
  const imports = [];
  const route = loadRoute({
    _readSessionCatalogProviderOffThread: async () => ({ provider: 'unknown', agentSessionCount: 1 }),
    _resolveCanonicalRowSources: () => ({
      canonicalSessionId: 'canonical-a',
      sources: [{ id: 'sibling-b', reason: 'registered', rank: 1 }],
    }),
    requestTargetedConversationImport: async (ids, reason, opts) => { imports.push({ ids, reason, opts }); return {}; },
    _buildConversationPageV4OffThread: async () => { throw new Error('the v4 worker must not run without a canonical source'); },
  });
  const response = await callRoute(route, 'id=session-a&conversationContract=4');
  assert.equal(response.statusCode, 503);
  assert.equal(response.body.reason, 'no_canonical_source');
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(imports.length, 1, 'an unreadable-provider row with a real agent session keeps the import kick');
});

test('an agent-provider (claude) v4 read with no canonical source keeps the typed 503 + import kick', async () => {
  const imports = [];
  const route = loadRoute({
    _readSessionCatalogProviderOffThread: async () => ({ provider: 'claude', agentSessionCount: 1 }),
    _resolveCanonicalRowSources: () => ({
      canonicalSessionId: 'canonical-a',
      sources: [{ id: 'sibling-b', reason: 'registered', rank: 1 }],
    }),
    requestTargetedConversationImport: async (ids, reason, opts) => { imports.push({ ids, reason, opts }); return {}; },
    _buildConversationPageV4OffThread: async () => { throw new Error('the v4 worker must not run without a canonical source'); },
  });
  const response = await callRoute(route, 'id=session-a&conversationContract=4');
  assert.equal(response.statusCode, 503);
  assert.deepEqual(response.body, {
    contractVersion: 4, status: 'error', transient: true, retryAfterMs: 750, reason: 'no_canonical_source',
  });
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(imports.length, 1);
  assert.equal(imports[0].reason, 'ui-row-miss');
});

// The verdict must be `historySurface === 'terminal'`, NOT `structuredTranscript === false`.
// Cursor (and Gemini) share that flag but their import path can still fill session_message_rows, so
// they keep today's 503 + kick.
test('a cursor-provider v4 read keeps the 503 + import kick (structuredTranscript is not the verdict)', async () => {
  const imports = [];
  const route = loadRoute({
    _readSessionCatalogProviderOffThread: async () => ({ provider: 'cursor', agentSessionCount: 0 }),
    _resolveCanonicalRowSources: () => ({
      canonicalSessionId: 'canonical-a',
      sources: [{ id: 'sibling-b', reason: 'registered', rank: 1 }],
    }),
    requestTargetedConversationImport: async (ids, reason, opts) => { imports.push({ ids, reason, opts }); return {}; },
    _buildConversationPageV4OffThread: async () => { throw new Error('the v4 worker must not run without a canonical source'); },
  });
  const response = await callRoute(route, 'id=session-a&conversationContract=4');
  assert.equal(response.statusCode, 503);
  assert.equal(response.body.reason, 'no_canonical_source');
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(imports.length, 1, 'cursor keeps the kick: its import can still fill rows');
});

test('a failing catalog-provider read falls through to today\'s path, and warns exactly once per session id', async () => {
  const imports = [];
  const warns = [];
  const route = loadRoute({
    console: { warn: (...args) => { warns.push(args.join(' ')); } },
    _readSessionCatalogProviderOffThread: async () => { throw new Error('read pool down'); },
    _resolveCanonicalRowSources: () => ({
      canonicalSessionId: 'canonical-a',
      sources: [{ id: 'sibling-b', reason: 'registered', rank: 1 }],
    }),
    requestTargetedConversationImport: async (ids, reason, opts) => { imports.push({ ids, reason, opts }); return {}; },
    _buildConversationPageV4OffThread: async () => { throw new Error('the v4 worker must not run without a canonical source'); },
  });
  const first = await callRoute(route, 'id=session-a&conversationContract=4');
  assert.equal(first.statusCode, 503);
  assert.equal(first.body.reason, 'no_canonical_source');
  const second = await callRoute(route, 'id=session-a&conversationContract=4');
  assert.equal(second.statusCode, 503);
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(imports.length, 2, 'a read failure is not a verdict: today\'s path (503 + kick) still runs');
  assert.equal(warns.length, 1, 'the REPORT warn is bounded to one per session id per process');
  assert.match(warns[0], /^\[session-messages\] catalog provider read failed/);
});

test('a timed-out catalog-provider read is also just a fallthrough, with one warn', async () => {
  const warns = [];
  const route = loadRoute({
    console: { warn: (...args) => { warns.push(args.join(' ')); } },
    _readSessionCatalogProviderOffThread: async () => {
      const error = new Error('read pool op timed out');
      error.code = 'CTM_READ_POOL_TIMEOUT';
      throw error;
    },
    _resolveCanonicalRowSources: () => ({
      canonicalSessionId: 'canonical-a',
      sources: [{ id: 'sibling-b', reason: 'registered', rank: 1 }],
    }),
    _buildConversationPageV4OffThread: async () => { throw new Error('the v4 worker must not run without a canonical source'); },
  });
  const response = await callRoute(route, 'id=session-a&conversationContract=4');
  assert.equal(response.statusCode, 503);
  assert.equal(response.body.reason, 'no_canonical_source');
  assert.equal(warns.length, 1);
});

test('an empty catalog provider is not a verdict, and contract 2 never reads the catalog at all', async () => {
  let depCalls = 0;
  const route = loadRoute({
    _readSessionCatalogProviderOffThread: async () => {
      depCalls += 1;
      return { provider: '', agentSessionCount: 0 };
    },
    _resolveCanonicalRowSources: () => ({
      canonicalSessionId: 'canonical-a',
      sources: [{ id: 'sibling-b', reason: 'registered', rank: 1 }],
    }),
    _buildConversationPageV4OffThread: async () => { throw new Error('the v4 worker must not run without a canonical source'); },
  });
  // contract 2: the v2 path is untouched and the dep is never consulted.
  const v2 = await callRoute(route, 'id=session-a');
  assert.equal(v2.statusCode, 200);
  assert.equal(v2.body.contractVersion, 2);
  assert.equal(depCalls, 0, 'a contract-2 request must not pay for the catalog-provider read');
  // contract 4 with no provider is likewise today's path: 503 + kick, never a settled page.
  const v4 = await callRoute(route, 'id=session-a&conversationContract=4');
  assert.equal(v4.statusCode, 503);
  assert.equal(v4.body.reason, 'no_canonical_source', 'no provider means no verdict');
  assert.equal(depCalls, 1);
});

test('when every row-HWM read fails a v4 client gets the v4 503 shape, never the contract-2 pending envelope', async () => {
  const failing = { _sessionMessageRowsHwmOffThread: async () => { throw new Error('read pool down'); } };
  const v4 = await callRoute(loadRoute(failing), 'id=session-a&conversationContract=4');
  assert.equal(v4.statusCode, 503);
  assert.deepEqual(v4.body, {
    contractVersion: 4, status: 'error', transient: true, retryAfterMs: 750, reason: 'canonical_reader_unavailable',
  });
  // the fail-hard kill switch path answers a v4 client the same way
  const previous = process.env.CTM_CONV_FAILSOFT;
  process.env.CTM_CONV_FAILSOFT = '0';
  try {
    const hard = await callRoute(loadRoute(failing), 'id=session-a&conversationContract=4');
    assert.equal(hard.statusCode, 503);
    assert.equal(hard.body.contractVersion, 4);
  } finally {
    if (previous === undefined) delete process.env.CTM_CONV_FAILSOFT;
    else process.env.CTM_CONV_FAILSOFT = previous;
  }
  // contract 2 is unchanged
  const v2 = await callRoute(loadRoute(failing), 'id=session-a');
  assert.equal(v2.statusCode, 200);
  assert.equal(v2.body.result.reason, 'canonical_reader_unavailable');
});

test('the main-thread turn-index heal is logged with the session id and duration', async () => {
  const warnings = [];
  const route = loadRoute({
    console: { warn: (line) => warnings.push(String(line)), log() {}, error() {} },
    require: (request) => (request === './lib/conversation-turn-index'
      ? { ensureTurnIndex() {} }
      : require(request === './lib/conversation-read-protocol' ? '../lib/conversation-read-protocol'
        : request === './lib/conversation-page-cursor' ? '../lib/conversation-page-cursor'
          : request === './lib/conversation-range-metrics' ? '../lib/conversation-range-metrics' : request)),
    dbModule: { getDbPath: () => '/tmp/test.db', SESSION_IMAGES_DIR: '/tmp/images', getDb: () => 'writer-db' },
    _buildConversationPageV4OffThread: async () => ({ error: { code: 'turn_index_missing' } }),
  });
  await callRoute(route, 'id=session-a&conversationContract=4');
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /main-thread turn-index heal session=canonical-a ms=\d+/);
});

// ===========================================================================
// V2 resume/observation target bridge.
//
// The typed DTO below is PURE CODEC INPUT for the extractor's own-descriptor whitelist -- it is
// not claimed as SQL proof. Native HTTP success, native IPC targets and this unit/VM route bridge
// are three DISTINCT pieces of evidence; none of them is a held-response, native-HTTP-409 or
// browser qualification.
// ===========================================================================

const V2_OBSERVATION_FIELDS_FOR_TEST = [
  'historyViewProof', 'historyViewProofError', 'resumeHistoryViewProof', 'resumeHistoryViewProofError',
];

function v2TypedResumeProofForTest(overrides = {}) {
  return {
    version: 1,
    serverBootId: '11111111-1111-4111-8111-111111111111',
    storeEpoch: 'a'.repeat(32),
    canonicalSessionId: 'canonical-a',
    view: 'conversation-v2',
    population: 'materialized',
    historyLifetimeId: 'b'.repeat(32),
    orderingRevision: '2',
    ...overrides,
  };
}

test('V2 resume observation extractor: the legacy stale envelope is unchanged and the new whitelist is own-data-descriptor only', () => {
  // (1) Legacy control FIRST: the existing envelope keeps its exact old shape and gains nothing.
  const legacy = Protocol.staleCursorEnvelope({
    identity: 'canonical-a:projection-4', generation: 4, reason: 'generation',
  });
  assertV2(legacy);
  assert.deepEqual(legacy.timeline, {
    identity: 'canonical-a:projection-4', generation: 4, freshness: 'durable',
    observedAt: legacy.timeline.observedAt,
  });
  assert.deepEqual(legacy.result, {
    status: 'stale_cursor', source: 'session_message_rows', reason: 'generation', transient: true,
  });
  assert.equal(legacy.retryAfterMs, 0);
  assert.equal(legacy.rowHwm, null);
  for (const field of V2_OBSERVATION_FIELDS_FOR_TEST) {
    assert.equal(Object.hasOwn(legacy, field), false, `a legacy stale envelope carries no own ${field}`);
  }
  const defaults = Protocol.staleCursorEnvelope();
  assert.equal(defaults.timeline.identity, null, 'the old identity default is preserved');
  // The EXISTING default is 0, not null: `staleCursorEnvelope` does
  // `Number.isSafeInteger(Number(generation)) ? Number(generation) : null` and Number(null) === 0.
  // It is preserved as-is -- production is never changed to satisfy a mistaken expectation here.
  assert.equal(defaults.timeline.generation, 0, 'the old generation default (0) is preserved');
  assert.equal(Number.isSafeInteger(defaults.timeline.generation), true);
  assert.equal(defaults.result.reason, 'timeline', 'the old reason default is preserved');
  for (const field of V2_OBSERVATION_FIELDS_FOR_TEST) {
    assert.equal(Object.hasOwn(defaults, field), false, `a default stale envelope carries no own ${field}`);
  }

  // (2) THEN the new own-descriptor extractor.
  assert.equal(typeof Protocol.resumeHistoryObservationFields, 'function',
    'the protocol exposes the target-field extractor');
  const extract = Protocol.resumeHistoryObservationFields;
  const dto = v2TypedResumeProofForTest();

  // Own null / own valid value.
  const ownNull = extract({ resumeHistoryViewProof: null });
  assert.deepEqual(Object.keys(ownNull), ['resumeHistoryViewProof']);
  assert.strictEqual(ownNull.resumeHistoryViewProof, null);
  const ownValid = extract({ resumeHistoryViewProof: dto });
  assert.deepEqual(Object.keys(ownValid), ['resumeHistoryViewProof']);
  assert.deepEqual(Object.keys(ownValid.resumeHistoryViewProof).sort(), Object.keys(dto).sort(),
    'the eight scalars are preserved');
  assert.deepEqual({ ...ownValid.resumeHistoryViewProof }, dto);
  assert.equal(Object.isFrozen(ownValid.resumeHistoryViewProof), true,
    'the value is the existing codec DTO');

  // Malformed / wrong-view proofs become an own null and are never relabelled.
  const malformed = { ...dto };
  delete malformed.historyLifetimeId;
  assert.strictEqual(extract({ resumeHistoryViewProof: malformed }).resumeHistoryViewProof, null);
  assert.strictEqual(extract({ resumeHistoryViewProof: v2TypedResumeProofForTest({ view: 'conversation-v4' }) })
    .resumeHistoryViewProof, null, 'a non-v2 view is never relabelled');
  assert.strictEqual(extract({ resumeHistoryViewProof: v2TypedResumeProofForTest({ view: 'memda-messages-v2' }) })
    .resumeHistoryViewProof, null);
  // A display-population negative is only meaningful when the codec would otherwise ACCEPT it, so
  // build the genuinely valid 'absent' DTO (null lifetime/revision) and prove the existing codec
  // accepts it FIRST; only then does the V2 extractor's materialized-only view guard reduce it to an
  // own null. A codec-invalid absent lookalike proves nothing about that guard and stays rejected.
  const { normalizeHistoryViewProof } = require('../public/js/history-view-proof');
  const absentDto = {
    ...dto, population: 'absent', historyLifetimeId: null, orderingRevision: null,
  };
  const codecAcceptedAbsent = normalizeHistoryViewProof(absentDto);
  assert.ok(codecAcceptedAbsent, 'the existing codec accepts a well-formed absent-population DTO');
  assert.strictEqual(codecAcceptedAbsent.population, 'absent');
  assert.strictEqual(codecAcceptedAbsent.historyLifetimeId, null);
  assert.strictEqual(codecAcceptedAbsent.orderingRevision, null);
  assert.strictEqual(Object.isFrozen(codecAcceptedAbsent), true);
  assert.strictEqual(extract({ resumeHistoryViewProof: absentDto }).resumeHistoryViewProof, null,
    'the V2 target is a MATERIALIZED observation, so a codec-valid absent population is an own null');
  assert.strictEqual(extract({ resumeHistoryViewProof: v2TypedResumeProofForTest({ population: 'absent' }) })
    .resumeHistoryViewProof, null, 'and a half-formed absent lookalike is rejected too');
  assert.strictEqual(extract({ resumeHistoryViewProof: v2TypedResumeProofForTest({ orderingRevision: '0' }) })
    .resumeHistoryViewProof, null, 'the existing codec decimal rule still applies');

  // The fixed marker travels only WITH an own null, and never with a valid proof.
  const marked = extract({ resumeHistoryViewProof: null, resumeHistoryViewProofError: 'namespace_read_failed' });
  assert.deepEqual(Object.keys(marked).sort(), ['resumeHistoryViewProof', 'resumeHistoryViewProofError']);
  assert.strictEqual(marked.resumeHistoryViewProof, null);
  assert.strictEqual(marked.resumeHistoryViewProofError, 'namespace_read_failed');
  const validWithMarker = extract({ resumeHistoryViewProof: dto, resumeHistoryViewProofError: 'namespace_read_failed' });
  assert.deepEqual(Object.keys(validWithMarker), ['resumeHistoryViewProof'],
    'the fixed marker is omitted when a real proof is present');
  const malformedMarked = extract({ resumeHistoryViewProof: malformed, resumeHistoryViewProofError: 'namespace_read_failed' });
  assert.strictEqual(malformedMarked.resumeHistoryViewProof, null);
  assert.strictEqual(malformedMarked.resumeHistoryViewProofError, 'namespace_read_failed');

  // A NON-fixed marker is OMITTED -- never forwarded verbatim and never mapped onto an invented
  // failure name. The one fixed literal is the only value the extractor may publish.
  const raw = 'SQLITE_READONLY: /private/var/secret.db token=supersecretvalue';
  const rawMarked = extract({ resumeHistoryViewProof: null, resumeHistoryViewProofError: raw });
  assert.strictEqual(Object.hasOwn(rawMarked, 'resumeHistoryViewProofError'), false,
    'an unrecognized marker key is omitted entirely, not relabelled');
  assert.strictEqual(rawMarked.resumeHistoryViewProofError, undefined);
  assert.strictEqual(Object.hasOwn(rawMarked, 'resumeHistoryViewProof'), true,
    'the own null it arrived with is still published');
  assert.strictEqual(rawMarked.resumeHistoryViewProof, null);
  assert.strictEqual(JSON.stringify(rawMarked).includes('supersecretvalue'), false);
  for (const other of ['namespace_read_failed ', 'NAMESPACE_READ_FAILED', 'read_failed', '']) {
    assert.strictEqual(Object.hasOwn(extract({
      resumeHistoryViewProof: null, resumeHistoryViewProofError: other,
    }), 'resumeHistoryViewProofError'), false,
    `a near-miss marker ${JSON.stringify(other)} is omitted, not normalized to the fixed name`);
  }

  // Missing / inherited / accessor / revoked-proxy containers yield an EMPTY object and never
  // invoke a getter.
  assert.deepEqual(extract(undefined), {});
  assert.deepEqual(extract(null), {});
  assert.deepEqual(extract('resumeHistoryViewProof'), {});
  assert.deepEqual(extract([]), {});
  assert.deepEqual(extract(Object.create({ resumeHistoryViewProof: dto })), {},
    'an inherited field is not an own data descriptor');
  const accessorProbe = { gets: 0 };
  const accessor = {};
  Object.defineProperty(accessor, 'resumeHistoryViewProof', {
    enumerable: true,
    configurable: true,
    get() { accessorProbe.gets += 1; return dto; },
  });
  assert.deepEqual(extract(accessor), {}, 'an accessor field yields an empty object');
  assert.equal(accessorProbe.gets, 0, 'and its getter is never invoked');
  const revocable = Proxy.revocable({ resumeHistoryViewProof: dto }, {});
  revocable.revoke();
  assert.deepEqual(extract(revocable.proxy), {}, 'an unreadable proxy yields an empty object');

  // No OTHER result field is ever forwarded.
  assert.deepEqual(extract({
    contractVersion: 3,
    staleCursor: true,
    field: 'generation',
    historyViewProof: dto,
    extra: 'nope',
  }), {}, 'only the two resume names can leave the extractor');

  // (3) The envelope appends exactly the extractor result and keeps every old field/counter.
  const bridged = Protocol.staleCursorEnvelope({
    identity: 'canonical-a:projection-4', generation: 4, reason: 'generation',
    ...extract({ resumeHistoryViewProof: dto }),
  });
  assertV2(bridged);
  assert.equal(bridged.result.status, 'stale_cursor');
  assert.equal(bridged.result.reason, 'generation');
  assert.equal(bridged.timeline.identity, 'canonical-a:projection-4');
  assert.equal(bridged.timeline.generation, 4);
  assert.deepEqual(bridged.resumeHistoryViewProof, dto, 'the target is appended, never replacing old fields');
  assert.equal(Object.hasOwn(bridged, 'historyViewProof'), false);
});

test('the actual apiSessionMessages route forwards ONLY the extractor result into the complete stale envelope', async () => {
  const dto = v2TypedResumeProofForTest();
  const route = loadRoute({
    // The adapter's real post-whitelist shape: the old staleCursor/field pair plus the target.
    _buildSessionMessagesPageResponseFromRowsOffThread: async () => ({
      staleCursor: true,
      field: 'generation',
      resumeHistoryViewProof: dto,
      historyViewProof: { version: 1, view: 'forged' },
      junkField: 'nope',
    }),
  });
  const response = await callRoute(route, 'id=session-a');
  assert.equal(response.statusCode, 409, 'a worker invalidation is still an HTTP 409');
  assertV2(response.body);
  assert.equal(response.body.result.status, 'stale_cursor');
  assert.equal(response.body.result.reason, 'generation');
  assert.deepEqual(response.body.resumeHistoryViewProof, dto, 'ONLY the target is forwarded');
  assert.equal(Object.hasOwn(response.body, 'historyViewProof'), false,
    'a stale envelope never carries a served proof');
  assert.equal(Object.hasOwn(response.body, 'junkField'), false, 'arbitrary result keys are not spread');
  assert.equal(Object.hasOwn(response.body, 'staleCursor'), false);

  // The EARLIER main-thread cursor validation has no worker snapshot at all, so it must keep the
  // exact old envelope and fabricate no observation.
  const Cursor = require('../lib/conversation-page-cursor');
  const staleToken = Cursor.encodeConversationPageCursor({
    sessionId: 'session-a',
    identity: Protocol.canonicalTimelineIdentity('canonical-a', ROW_HWM.projectionEpoch),
    generation: 999,
    mode: 'messages',
    offset: 0,
    size: 5,
    direction: 'older',
  });
  assert.ok(staleToken, 'the test minted a real opaque cursor');
  const early = await callRoute(loadRoute({}), `id=session-a&before=${encodeURIComponent(staleToken)}`);
  assert.equal(early.statusCode, 409);
  assertV2(early.body);
  assert.equal(early.body.result.status, 'stale_cursor');
  assert.equal(early.body.result.reason, 'generation');
  assert.equal(Object.hasOwn(early.body, 'resumeHistoryViewProof'), false,
    'a main-thread validation never fabricates a target');
  assert.equal(Object.hasOwn(early.body, 'resumeHistoryViewProofError'), false);
});

// The REAL server off-thread stale adapter, extracted through the cached source slice (trusted
// repo source, never rewritten) into a small VM. Its `_offthreadRead` is replaced with a stub
// that simply delivers the controlled worker result; everything else the function closes over is
// a harmless stub of an existing server global, and the protocol is the REAL module.
function loadOffThreadStaleAdapterForTest(controlledResult) {
  const { extractFunctionSource } = require('./helpers/source-slice');
  const serverPath = path.join(__dirname, '..', 'server.js');
  const source = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const slice = extractFunctionSource(source, '_buildSessionMessagesPageResponseFromRowsOffThread',
    { sourcePath: serverPath }).text;
  const sandbox = {
    require(request) {
      if (request === './lib/conversation-read-protocol') return Protocol;
      if (request === './lib/session-messages-page-response') return require('../lib/session-messages-page-response');
      return require(request);
    },
    Protocol,
    Buffer,
    performance,
    _RESPONSE_HISTORY_TIMING: RESPONSE_HISTORY_TIMING,
    _sessionMessagesForegroundBreaker: null,
    _SESSION_MESSAGES_READPOOL_TIMEOUT_MS: 5_000,
    _getReadPoolClient: () => ({ running: true }),
    // The real helper receives the WORKER RESULT and returns its byte body unchanged.
    _responseBufferWithMetadata: (value) => (Buffer.isBuffer(value) ? value : value?.__resultBuffer),
    _offthreadRead: async (options) => options.onSuccess(controlledResult),
  };
  vm.runInNewContext(
    `${slice}\nthis.buildOffThread = _buildSessionMessagesPageResponseFromRowsOffThread;`,
    sandbox,
  );
  return sandbox.buildOffThread;
}

// The extracted function runs in its OWN vm realm, so its result objects carry that realm's
// prototypes and are not deepStrictEqual-comparable with main-realm literals (the established
// sliceFn+vm caveat in this suite). Normalizing through JSON is exact here: the adapter's whole
// job is to produce a plain, serializable stale result.
function plainRealmValueForTest(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

test('the real off-thread stale adapter forwards only the extractor result and leaves the actual Buffer path unchanged', async () => {
  const dto = v2TypedResumeProofForTest();
  // (a) A plain stale result with an OWN target: only the old pair plus the target survive.
  const forwarded = plainRealmValueForTest(await loadOffThreadStaleAdapterForTest({
    staleCursor: true,
    staleField: 'generation',
    resumeHistoryViewProof: dto,
    historyViewProof: { version: 1, view: 'forged' },
    junkField: 'nope',
  })({}));
  assert.deepEqual(Object.keys(forwarded).sort(), ['field', 'resumeHistoryViewProof', 'staleCursor'],
    'extraneous result keys are never copied');
  assert.strictEqual(forwarded.staleCursor, true);
  assert.strictEqual(forwarded.field, 'generation');
  assert.deepEqual(forwarded.resumeHistoryViewProof, dto);

  // (b) Inherited/accessor namespace fields are ignored, with no getter invocation.
  const inherited = Object.create({ resumeHistoryViewProof: dto });
  inherited.staleCursor = true;
  const inheritedResult = plainRealmValueForTest(await loadOffThreadStaleAdapterForTest(inherited)({}));
  assert.deepEqual(Object.keys(inheritedResult).sort(), ['field', 'staleCursor'],
    'an inherited field is not an own data descriptor');
  const probe = { gets: 0 };
  const accessor = { staleCursor: true };
  Object.defineProperty(accessor, 'resumeHistoryViewProof', {
    enumerable: true,
    configurable: true,
    get() { probe.gets += 1; return dto; },
  });
  const accessorResult = plainRealmValueForTest(await loadOffThreadStaleAdapterForTest(accessor)({}));
  assert.deepEqual(Object.keys(accessorResult).sort(), ['field', 'staleCursor'],
    'an accessor field is never read into the adapter result');
  assert.strictEqual(probe.gets, 0);

  // (c) The fixed null/marker pair survives the adapter whitelist.
  const marked = plainRealmValueForTest(await loadOffThreadStaleAdapterForTest({
    staleCursor: true,
    resumeHistoryViewProof: null,
    resumeHistoryViewProofError: 'namespace_read_failed',
  })({}));
  assert.deepEqual(Object.keys(marked).sort(),
    ['field', 'resumeHistoryViewProof', 'resumeHistoryViewProofError', 'staleCursor']);
  assert.strictEqual(marked.resumeHistoryViewProof, null);
  assert.strictEqual(marked.resumeHistoryViewProofError, 'namespace_read_failed');

  // (d) A legacy result with no observation keeps the exact old two keys.
  const legacy = plainRealmValueForTest(await loadOffThreadStaleAdapterForTest({ staleCursor: true })({}));
  assert.deepEqual(legacy, { staleCursor: true, field: 'offset' });

  // (e) The actual Buffer path is UNCHANGED: the transferred byte body is returned as-is with
  // its existing timing symbol.
  const buffer = Buffer.from(JSON.stringify({ contractVersion: 2 }), 'utf8');
  const returned = await loadOffThreadStaleAdapterForTest({
    __resultBuffer: buffer,
    __resultMetadata: { settled: true, protocolFieldDrops: [] },
  })({});
  assert.strictEqual(returned, buffer, 'the real byte body still travels through unchanged');
  assert.ok(buffer[RESPONSE_HISTORY_TIMING] && Number.isFinite(buffer[RESPONSE_HISTORY_TIMING].totalMs),
    'the existing timing symbol is still attached');

  // (f) The old empty/null outcomes are unchanged too. The real worker sends the OBJECT sentinel
  // `{empty:true}`, which the existing adapter maps to the string 'empty'; a bare string never had a
  // branch of its own and keeps returning null. Both legacy branches are pinned as they are today.
  assert.strictEqual(await loadOffThreadStaleAdapterForTest({ empty: true })({}), 'empty',
    'the real object sentinel maps to the old empty string');
  assert.strictEqual(await loadOffThreadStaleAdapterForTest('empty')({}), null,
    'a bare string sentinel has no branch and stays null');
  assert.strictEqual(await loadOffThreadStaleAdapterForTest(null)({}), null);
  assert.strictEqual(await loadOffThreadStaleAdapterForTest(undefined)({}), null);
});
