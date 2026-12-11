'use strict';

// Regression: a `catchingUp` v2 history page must render even when the
// producer's window carries no `lag` object.
//
// The `rows_behind` branch of _sendMemdaSessionHistory read `rowHistory.lag.bytes`
// unguarded. A catch-up verdict without a lag object is legal — `catchingUp` is a verdict
// about the window, not a promise that every producer stamps `lag` — and every other
// reader already tolerates it (`lag?.bytes` in _noteMemdaHistoryCatchUp, and
// projectionLag/LagBytes elsewhere). The unguarded read threw
// "Cannot read properties of undefined (reading 'bytes')"; handleMemdaHistoryRequest's
// trailing .catch turned that rejection into a DEGRADED empty page
// (messages: [], error: '<TypeError>'), destroying the very `historyRowUuid` markers the
// client's outbox reconcile depends on. The fixed path reports 0/0 instead of failing the read.
//
// This drives the real _sendMemdaSessionHistory through the module's own configure(deps)
// seam (lib/memda-history-serve.js) with stubs only at the I/O boundary.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const serve = require('../lib/memda-history-serve');

const SOURCE = { ctmSessionId: 'ctm-sess-1', agentSessionId: 'memda-agent-1', jsonlPath: '/private/memda.jsonl' };

function makeDeps(rowHistory, sent) {
  return {
    ADMISSION_RESULTS: { SENT: 'sent', DROPPED_BACKPRESSURE: 'dropped_backpressure' },
    CTM_WS_SOLICITED_REPLY_INTERACTIVE_ENABLED: false,
    _WS_ADMISSION_COUNTER_KEY: {},
    _wsSend: (ws, payload) => { sent.push(payload); return 'sent'; },
    _wsSolicitedReplyCounters: {},
    errorSink: { report() {} },
    recordSessionDiagnostic() {},
    createHistoryLaneBudget: () => ({ reason: () => null }),
    _resolveMemdaHistorySourceOffThread: async () => SOURCE,
    _resolveMemdaHistorySource: () => SOURCE,
    _memdaRowHistoryForCtmId: async () => rowHistory,
    _memdaHistoryForReview: (rows) => rows,
    _memdaSessionRowsFreshness: () => ({ lagBytes: 0, lagSeconds: 0 }),
    _memdaOpenTurnActivityForNewestPage: () => null,
    _perfTracker: { runSyncProbed: (name, fn) => fn() },
    _memdaPromptEntriesForSessionUi: () => [],
    _memdaHistoryCorrelationFields: (options) => ({ historyMode: (options && options.mode) || 'replace' }),
    _publicTimelineIdentity: () => ({ timeline: 'x' }),
    _resolveSessionTimelineIdentity: () => ({ timeline: 'x' }),
    publicHistoryMessage: (message) => message,
    normalizeMemdaDisplayContent: (content) => content,
    _capToolCallsForDisplay: (toolCalls) => toolCalls,
    _memdaHistoryCatchUpEpisodes: new Map(),
    _memdaHistoryCursorExpiredDiagnosticAt: new Map(),
    _resetMemdaHistoryCatchUpEpisode() {},
    _scheduleMemdaSessionRowsCatchUp() {},
    _scheduleMemdaProjectionRepair() {},
    sessions: new Map(),
    MEMDA_HISTORY_SERIALIZE_MAX_MESSAGES: 500,
  };
}

test('a catchingUp page with no lag object renders its rows non-degraded with lag 0/0', async () => {
  const rowHistory = {
    catchingUp: true,
    messages: [{ role: 'user', uuid: 'umsg-live-1', historyRowUuid: 'hru-live-1', content: 'hello', timestamp: 1 }],
    total: 1,
    hasMore: false,
    offset: 0,
    windowStart: 0,
    promptEntries: [],
    promptCount: 0,
    olderCursor: '',
    newerCursor: '',
    hasMoreNewer: false,
    windowEnd: 1,
    firstMessageIndex: 0,
    lastMessageIndex: 0,
    // Deliberately NO `lag` — the lag-less case.
  };
  const sent = [];
  serve.configure(makeDeps(rowHistory, sent));
  const ws = { readyState: 1 };

  await assert.doesNotReject(
    () => serve._sendMemdaSessionHistory(ws, { id: 'ctm-sess-1' }, { mode: 'replace', limit: 60, source: 'lag-guard-test' }),
    'a lag-less catching-up page must not throw'
  );

  assert.equal(sent.length, 1, 'exactly one history frame is sent');
  const frame = JSON.parse(sent[0]);
  assert.equal(frame.type, 'memda-history');
  assert.ok(!frame.error, `the reply must not be the degraded error frame (got ${frame.error})`);
  assert.notEqual(frame.degradedReason, 'internal_error', 'the reply is not the internal_error page');
  assert.equal(frame.coverage.catchingUp, true, 'it is still flagged as catching up');
  assert.deepEqual(frame.coverage.lag, { bytes: 0, seconds: 0 }, 'lag is reported as 0/0, not omitted or fatal');
  assert.equal(frame.timeline.freshness, 'catching_up', 'the catch-up lifecycle still renders');
  assert.equal(frame.result.reason, 'rows_behind', 'the readiness reason survives');
  assert.equal(frame.messages.length, 1, 'the row is served, not dropped');
  assert.equal(frame.messages[0].historyRowUuid, 'hru-live-1', 'the durable marker survives into the frame');
});
