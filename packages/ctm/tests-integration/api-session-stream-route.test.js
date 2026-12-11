'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const sessionStreamApi = require('../lib/api/session-stream');
const { listRegisteredRoutes, ROUTE_DECLINED } = require('../lib/api-router');

function responseRecorder() {
  return {
    status: 0,
    headers: null,
    body: '',
    writeHead(status, headers) { this.status = status; this.headers = headers; },
    end(body) { this.body = String(body || ''); },
  };
}

function baseDeps(overrides = {}) {
  const stream = {
    getAllStatuses: () => [{ id: 'stream-status' }],
    getRecentEvents: () => [],
    getSummary: () => null,
    _cleanUserText: (value) => String(value || '').trim(),
  };
  return {
    serverConfig: { CTM_TEST_DIAGNOSTICS: '0', DEV_CTM_PORT: '4567', CTM_DATA_DIR: '/tmp/ctm-data' },
    getSession: () => null,
    getSessionStream: () => stream,
    getSessionCapture: () => null,
    sendJsonResponse: (res, status, payload) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(payload));
    },
    readJsonRequestBody: async () => ({}),
    realpath: async (value) => value,
    runReadPoolOp: async () => ({ diagnostics: [] }),
    dbModule: { getDbPath: () => '/tmp/task-manager.db' },
    sessionDiagnostics: { get: () => [] },
    sessionGeometryDiagnosticSnapshot: () => ({ pty: null }),
    resolveSessionTimelineIdentity: (sessionId) => ({ sessionId, conversationSourceIds: [sessionId] }),
    hotSummaryForSession: () => null,
    fetchSessionConversationMetaOffThread: async () => null,
    fetchSessionSummaryPageOffThread: async () => ({ messages: [] }),
    publicTimelineIdentity: (identity) => identity,
    warn: () => {},
    ...overrides,
  };
}

test('session-stream route registration preserves every legacy method/path contract', () => {
  sessionStreamApi.configure(baseDeps());
  sessionStreamApi.register();
  const rows = listRegisteredRoutes()
    .filter((route) => route.group === 'session-stream')
    .map(({ method, kind, spec }) => ({ method, kind, spec }));
  assert.deepEqual(rows, [
    { method: 'GET', kind: 'exact', spec: '/api/diagnostics/test/session-stream-progress' },
    { method: 'POST', kind: 'exact', spec: '/api/diagnostics/test/session-stream-progress' },
    { method: 'DELETE', kind: 'exact', spec: '/api/diagnostics/test/session-stream-progress' },
    { method: 'GET', kind: 'exact', spec: '/api/stream/status' },
    { method: 'GET', kind: 'prefix', spec: '/api/sessions/' },
  ]);
});

test('diagnostic progress route stays unavailable on primary or without the explicit test gate', async () => {
  sessionStreamApi.configure(baseDeps());
  const res = responseRecorder();
  await sessionStreamApi.handleDiagnosticProgress({ method: 'GET' }, res, new URL('http://localhost/api/diagnostics/test/session-stream-progress'));
  assert.equal(res.status, 404);
  assert.deepEqual(JSON.parse(res.body), { ok: false, error: 'not found' });
});

test('diagnostic progress route links only sessions and files inside the isolated data root', async () => {
  const links = [];
  const stream = {
    linkSession: (...args) => links.push(args),
  };
  sessionStreamApi.configure(baseDeps({
    serverConfig: { CTM_TEST_DIAGNOSTICS: '1', DEV_CTM_PORT: '4567', CTM_DATA_DIR: '/tmp/ctm-data' },
    getSession: (sessionId) => (sessionId === 'ctm-1' ? {} : null),
    getSessionStream: () => stream,
    readJsonRequestBody: async () => ({
      sessionId: 'ctm-1',
      agentSessionId: 'agent-1',
      filePath: '/tmp/ctm-data/sessions/agent-1.jsonl',
    }),
  }));
  const res = responseRecorder();
  await sessionStreamApi.handleDiagnosticProgress(
    { method: 'POST' },
    res,
    new URL('http://localhost/api/diagnostics/test/session-stream-progress'),
  );
  assert.equal(res.status, 200);
  assert.deepEqual(JSON.parse(res.body), { ok: true, linked: true });
  assert.deepEqual(links, [['ctm-1', 'agent-1', '/tmp/ctm-data/sessions/agent-1.jsonl']]);
});

test('stream status prefers capture publication and falls back to the stream owner', () => {
  sessionStreamApi.configure(baseDeps({
    getSessionCapture: () => ({ getAllStatuses: () => [{ id: 'capture-status' }] }),
  }));
  const res = responseRecorder();
  sessionStreamApi.handleStreamStatus({}, res);
  assert.equal(res.status, 200);
  assert.deepEqual(JSON.parse(res.body), { sessions: [{ id: 'capture-status' }] });
});

test('session diagnostics use the interactive read pool and retain live geometry truth', async () => {
  const calls = [];
  sessionStreamApi.configure(baseDeps({
    runReadPoolOp: async (...args) => {
      calls.push(args);
      return { diagnostics: [{ event: 'durable' }] };
    },
    sessionDiagnostics: { get: (id) => [{ event: `live:${id}` }] },
    getSession: (sessionId) => (sessionId === 'session/1' ? { id: 'session/1' } : null),
    sessionGeometryDiagnosticSnapshot: (session) => ({ pty: session.id }),
  }));
  const res = responseRecorder();
  await sessionStreamApi.handleSessionDiagnostics(
    {},
    res,
    new URL('http://localhost/api/sessions/session%2F1/diagnostics'),
    { 1: 'session%2F1' },
  );
  assert.equal(res.status, 200);
  assert.deepEqual(calls, [[
    'readSessionDiagnostics',
    { dbPath: '/tmp/task-manager.db', sessionId: 'session/1', limit: 120 },
    /* timing-keep: expected-value literal; the assertion mirrors the production argument and no timer is armed here */
    { timeoutMs: 5000, telemetryReason: 'session-diagnostics' },
  ]]);
  assert.deepEqual(JSON.parse(res.body), {
    sessionId: 'session/1',
    diagnostics: [{ event: 'live:session/1' }],
    durableDiagnostics: [{ event: 'durable' }],
    geometry: { pty: 'session/1' },
  });
});

test('session stream resolves CTM ids to agent ids and preserves the requested limit', () => {
  const calls = [];
  sessionStreamApi.configure(baseDeps({
    getSession: (sessionId) => (sessionId === 'ctm-1' ? { _claudeSessionId: 'agent-1' } : null),
    getSessionCapture: () => ({
      getRecentEvents: (...args) => {
        calls.push(args);
        return [{ type: 'assistant' }];
      },
    }),
  }));
  const res = responseRecorder();
  sessionStreamApi.handleSessionEvents(
    {},
    res,
    new URL('http://localhost/api/sessions/ctm-1/stream?limit=7'),
    { 1: 'ctm-1' },
  );
  assert.equal(res.status, 200);
  assert.deepEqual(calls, [['agent-1', 7]]);
  assert.deepEqual(JSON.parse(res.body), [{ type: 'assistant' }]);
});

test('session read prefix declines every route outside its three owned suffixes', async () => {
  sessionStreamApi.configure(baseDeps());
  const result = await sessionStreamApi.handleSessionRead(
    { method: 'GET' },
    responseRecorder(),
    new URL('http://localhost/api/sessions/standup'),
  );
  assert.equal(result, ROUTE_DECLINED);
});

test('session summary keeps bounded page fallback and publishes timeline identity', async () => {
  const pageCalls = [];
  const longPrompt = 'x'.repeat(240);
  const identity = { sessionId: 'ctm-1', conversationSourceIds: ['agent-1'] };
  sessionStreamApi.configure(baseDeps({
    resolveSessionTimelineIdentity: () => identity,
    fetchSessionConversationMetaOffThread: async (sourceId) => ({
      ctm_session_id: sourceId,
      messages_len: 2,
      last_user_content: 'older',
    }),
    fetchSessionSummaryPageOffThread: async (...args) => {
      pageCalls.push(args);
      return { messages: [{ role: 'assistant', text: 'a' }, { role: 'user', text: longPrompt }] };
    },
    publicTimelineIdentity: () => ({ stable: true }),
  }));
  const res = responseRecorder();
  await sessionStreamApi.handleSessionSummary(
    {},
    res,
    new URL('http://localhost/api/sessions/ctm-1/summary?turns=4'),
    { 1: 'ctm-1' },
  );
  assert.equal(res.status, 200);
  assert.deepEqual(pageCalls, [['agent-1', { limit: 64 }]]);
  assert.deepEqual(JSON.parse(res.body), {
    sessionId: 'ctm-1',
    status: 'unknown',
    summary: null,
    lastPrompt: `${'x'.repeat(197)}...`,
    turnCount: 0,
    lastActivity: 0,
    timelineIdentity: { stable: true },
  });
});

test('server delegates the entire session-stream family through the route registry', () => {
  const source = require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const handleApiStart = source.indexOf('async function handleApi(req, res, url)');
  const handleApiEnd = source.indexOf('\nfunction apiGetProjects', handleApiStart);
  const handleApi = source.slice(handleApiStart, handleApiEnd);
  assert.doesNotMatch(handleApi, /url\.pathname === '\/api\/diagnostics\/test\/session-stream-progress'/);
  assert.doesNotMatch(handleApi, /url\.pathname === '\/api\/stream\/status'/);
  assert.doesNotMatch(handleApi, /url\.pathname\.endsWith\('\/(?:diagnostics|stream|summary)'\)/);
  assert.match(source, /sessionStreamApi\.configure\(\{/);
  assert.match(source, /sessionStreamApi\.register\(\);/);
});
