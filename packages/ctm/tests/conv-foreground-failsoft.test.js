'use strict';

// The foreground
// apiSessionMessages route must fail SOFT on exclusions/HWM read failures -- serve the
// page (with last-known-good auxiliaries / a healthy source) rather than trading a real
// page for a fabricated pending envelope. Only when EVERY row source's HWM fails, or the
// kill switch CTM_CONV_FAILSOFT=0 is set, does it fall back to today's pending envelope.
//
// Harness style follows tests/conversation-read-contract.test.js: vm-load apiSessionMessages
// out of server.js with a stubbed dependency graph so no real DB/read-pool is touched.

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

function loadRoute(overrides = {}) {
  const source = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js') + '\n' + require('./helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(__dirname, '..', 'lib', 'api', 'session-messages.js'))).replace(/\b_deps\./g, '').replace(/\nmodule\.exports = [\s\S]*$/, '').replace(/require\('\.\.\//g, "require('./lib/") /* moved session-messages API */;
  const start = source.indexOf('async function apiSessionMessages(');
  const end = source.indexOf('\nfunction _promptVersionHash(', start);
  const sandbox = {
    require(request) {
      if (request === './lib/conversation-read-protocol') return Protocol;
      if (request === './lib/conversation-page-cursor') return require('../lib/conversation-page-cursor');
      if (request === './lib/conversation-range-metrics') return require('../lib/conversation-range-metrics');
      return require(request);
    },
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
      sources: [{ id: 'canonical-a', reason: 'registered', rank: 1, isCanonical: true }],
    }),
    _loadSessionMessageExclusionsOffThread: async () => [],
    _peekSessionMessageExclusionsMemo: () => null,
    // Mirrors the real boolFlag('CTM_CONV_FAILSOFT', true) contract: default ON, '0' opts out.
    _convFailSoftEnabled: () => process.env.CTM_CONV_FAILSOFT !== '0',
    _sessionMessageRowsHwmOffThread: async () => ROW_HWM,
    _sessionMessagesForegroundBreaker: null,
    _sessionRowsFreshnessForSource: () => ({ fresh: true, expectedSize: 10, lagBytes: 0 }),
    _queueConversationCatchUpIfNeeded: () => false,
    _buildSessionMessagesPageResponseFromRowsOffThread: async () => Buffer.from(JSON.stringify(
      Protocol.authoritativeConversationPage({ sessionId: 'session-a', rowHwm: ROW_HWM, page: { messages: [] } }),
    )),
    _seedScopedRowCursorRegistryOffMain: async () => ({}),
    requestTargetedConversationImport: async () => ({}),
    _sessionHasCodexMessageSource: () => false,
    _memdaHistoryHttpCorrelationFromUrl: () => null,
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
  vm.runInNewContext(`${source.slice(start, end)}\nthis.route = apiSessionMessages;`, sandbox);
  return sandbox.route;
}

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

// Spy on Protocol.logConversationServeRefusal (real module, shared singleton) -- capture
// reasons without the 5-minute rate-limit hiding a same-session repeat call within one test.
function spyOnRefusalLogger() {
  const calls = [];
  const original = Protocol.logConversationServeRefusal;
  Protocol.logConversationServeRefusal = (sessionId, reason) => {
    calls.push({ sessionId, reason });
    return true;
  };
  return { calls, restore: () => { Protocol.logConversationServeRefusal = original; } };
}

test('exclusions op throws -> page still serves (200, not pending), envelope carries exclusionsDegraded', async () => {
  const spy = spyOnRefusalLogger();
  let capturedPayload = null;
  const route = loadRoute({
    _loadSessionMessageExclusionsOffThread: async () => { throw new Error('exclusions read failed'); },
    _peekSessionMessageExclusionsMemo: () => ['stale-exclusion-row'],
    _buildSessionMessagesPageResponseFromRowsOffThread: async (payload) => {
      capturedPayload = payload;
      return Buffer.from(JSON.stringify({ contractVersion: 2, messages: ['m1'] }));
    },
  });
  try {
    const response = await callRoute(route);
    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.body.messages, ['m1']);
    assert.ok(capturedPayload, 'row-page builder must have been called (page served, not pending)');
    assert.equal(capturedPayload.exclusionRows[0], 'stale-exclusion-row');
    assert.equal(capturedPayload.extra.exclusionsDegraded, true);
    assert.ok(spy.calls.some((c) => c.reason === 'exclusions_degraded'), 'must log exclusions_degraded');
  } finally {
    spy.restore();
  }
});

test('one of two row sources HWM throws -> page served from the healthy source', async () => {
  const spy = spyOnRefusalLogger();
  let capturedPayload = null;
  const route = loadRoute({
    _resolveCanonicalRowSources: () => ({
      canonicalSessionId: 'canonical-a',
      sources: [
        { id: 'sick-source', reason: 'registered', rank: 1, isCanonical: true },
        { id: 'canonical-a', reason: 'registered', rank: 2, isCanonical: true },
      ],
    }),
    _sessionMessageRowsHwmOffThread: async (rowSourceId) => {
      if (rowSourceId === 'sick-source') throw new Error('hwm read failed');
      return ROW_HWM;
    },
    _buildSessionMessagesPageResponseFromRowsOffThread: async (payload) => {
      capturedPayload = payload;
      return Buffer.from(JSON.stringify({ contractVersion: 2, messages: ['healthy'] }));
    },
  });
  try {
    const response = await callRoute(route);
    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.body.messages, ['healthy']);
    assert.equal(capturedPayload.rowSourceId, 'canonical-a');
    assert.ok(spy.calls.some((c) => c.reason === 'row_hwm_degraded'), 'must log row_hwm_degraded for the failed source');
  } finally {
    spy.restore();
  }
});

test('all row sources HWM throw -> pending envelope (unchanged law)', async () => {
  const spy = spyOnRefusalLogger();
  let builderCalled = false;
  const route = loadRoute({
    _resolveCanonicalRowSources: () => ({
      canonicalSessionId: 'canonical-a',
      sources: [
        { id: 'sick-source-1', reason: 'registered', rank: 1, isCanonical: true },
        { id: 'sick-source-2', reason: 'registered', rank: 2, isCanonical: true },
      ],
    }),
    _sessionMessageRowsHwmOffThread: async () => { throw new Error('hwm read failed'); },
    _buildSessionMessagesPageResponseFromRowsOffThread: async () => { builderCalled = true; return null; },
  });
  try {
    const response = await callRoute(route);
    assert.equal(response.statusCode, 200);
    assert.equal(response.body.result.status, 'degraded');
    assert.equal(response.body.result.reason, 'canonical_reader_unavailable');
    assert.deepEqual(response.body.messages, []);
    assert.equal(builderCalled, false, 'must never reach the row-page builder when every source failed');
  } finally {
    spy.restore();
  }
});

test('CTM_CONV_FAILSOFT=0 restores todays fail-hard pending behavior on exclusions failure', async () => {
  const previous = process.env.CTM_CONV_FAILSOFT;
  process.env.CTM_CONV_FAILSOFT = '0';
  let builderCalled = false;
  let memoCalled = false;
  const route = loadRoute({
    _loadSessionMessageExclusionsOffThread: async () => { throw new Error('exclusions read failed'); },
    _peekSessionMessageExclusionsMemo: () => { memoCalled = true; return ['stale-exclusion-row']; },
    _buildSessionMessagesPageResponseFromRowsOffThread: async () => { builderCalled = true; return null; },
  });
  try {
    const response = await callRoute(route);
    assert.equal(response.statusCode, 200);
    assert.equal(response.body.result.status, 'degraded');
    assert.equal(response.body.result.reason, 'canonical_reader_unavailable');
    assert.deepEqual(response.body.messages, []);
    assert.equal(builderCalled, false, 'kill switch off must never reach the row-page builder');
    assert.equal(memoCalled, false, 'kill switch off must never consult the stale-exclusions memo');
  } finally {
    if (previous === undefined) delete process.env.CTM_CONV_FAILSOFT;
    else process.env.CTM_CONV_FAILSOFT = previous;
  }
});
