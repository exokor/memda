'use strict';
// @test-inputs: ../../../server.js ../../../server/
const S = require('../state');
const presponseRecorder = require('../parts/01-response-recorder');
const assert = require('node:assert/strict');
const test = require('node:test');




{ const __split_t = require('node:events'); S.EventEmitter = __split_t.EventEmitter; S.getEventListeners = __split_t.getEventListeners; }






S.ingressApi = require('../../../lib/api/ingress');
S.agentMemoryApi = require('../../../lib/api/agent-memory');
S.brokerModule = require('../../../lib/agent-memory-broker');
// The SHARED closed vocabularies, required from their single owners.
const { TOOL_RECALL_REASONS, SOURCE_INTEGRITY_OMISSION_REASONS } = require('@memda/shared/agent-memory-contract');
const { DELIVERY_CARRIER_STAGES } = require('@memda/shared/agent-memory-delivery-contract');
// The CTM workspace directory, off the layout table: readLogicalSource takes a repository-relative
// path, so it is derived, never spelled.
const ctmDir = require('../../../../../tools/lib-repo-layout').projectDirs().ctm;
{ const __split_t = require('../../../lib/memda-client'); S.requestJson = __split_t.requestJson; }
{ const __split_t = require('../../../lib/workspace-activity-adapter'); S.normalizeWorkspaceActivity = __split_t.normalizeWorkspaceActivity; }
{ const __split_t = require('../../../lib/api-router'); S.listRegisteredRoutes = __split_t.listRegisteredRoutes; }
{ const __split_t = require('../../../tests/helpers/server-fixture'); S.pickPortNumber = __split_t.pickPortNumber; }

test('ingress registration preserves liveness and every legacy ingest inventory spec by phase', () => {
  S.ingressApi.configure(presponseRecorder.baseDeps());
  S.ingressApi.register();
  const rows = S.listRegisteredRoutes()
    .filter((route) => route.group === 'liveness' || route.group === 'agent-ingest')
    .map(({ group, phase, method, kind, spec }) => ({ group, phase, method, kind, spec }));
  assert.deepEqual(rows, [
    { group: 'liveness', phase: 'liveness', method: 'GET', kind: 'exact', spec: '/livez' },
    { group: 'liveness', phase: 'liveness', method: 'GET', kind: 'exact', spec: '/readyz' },
    { group: 'agent-ingest', phase: 'ingest', method: 'POST', kind: 'exact', spec: '/v1/logs' },
    { group: 'agent-ingest', phase: 'ingest', method: 'POST', kind: 'exact', spec: '/api/otlp/v1/logs' },
    { group: 'agent-ingest', phase: 'ingest', method: 'POST', kind: 'prefix', spec: '/hook/' },
    { group: 'agent-ingest', phase: 'ingest', method: 'POST', kind: 'prefix', spec: '/hook/claude/' },
    { group: 'agent-ingest', phase: 'ingest', method: 'POST', kind: 'exact', spec: '/hook/codex/stop' },
    { group: 'agent-ingest', phase: 'ingest', method: 'POST', kind: 'exact', spec: '/hook/codex/pre-tool-use' },
    { group: 'agent-ingest', phase: 'ingest', method: 'POST', kind: 'prefix', spec: '/hook/gemini/' },
    { group: 'agent-ingest', phase: 'ingest', method: 'POST', kind: 'prefix', spec: '/hook/opencode/' },
    { group: 'agent-ingest', phase: 'ingest', method: 'POST', kind: 'prefix', spec: '/hook/cursor/' },
  ]);
});

test('liveness handlers preserve their existing response owners', () => {
  S.ingressApi.configure(presponseRecorder.baseDeps());
  const live = presponseRecorder.responseRecorder();
  const ready = presponseRecorder.responseRecorder();
  S.ingressApi.handleLivez({}, live);
  S.ingressApi.handleReadyz({}, ready);
  assert.equal(live.status, 200);
  assert.equal(live.body, 'live');
  assert.equal(ready.status, 200);
  assert.equal(ready.body, 'ready');
});

test('agent ingest remains localhost-only before reading a request body', () => {
  S.ingressApi.configure(presponseRecorder.baseDeps({ isLocalhost: () => false }));
  const req = presponseRecorder.request();
  const res = presponseRecorder.responseRecorder();
  S.ingressApi.handleLogs(req, res);
  assert.equal(res.status, 403);
  assert.deepEqual(JSON.parse(res.body), { error: 'localhost only' });
  assert.equal(req.listenerCount('data'), 0);
});

test('OTLP logs retain the bounded parser and telemetry receiver handoff', async () => {
  const seen = [];
  S.ingressApi.configure(presponseRecorder.baseDeps({
    telemetryReceiver: {
      ...presponseRecorder.baseDeps().telemetryReceiver,
      handleLogs: (req, res) => {
        seen.push(req.body);
        res.writeHead(202).end('{}');
      },
    },
  }));
  const req = presponseRecorder.request();
  const res = presponseRecorder.responseRecorder();
  S.ingressApi.handleLogs(req, res);
  req.emit('data', Buffer.from('{"resourceLogs":[]}'));
  req.emit('end');
  await res.ended;
  assert.equal(res.status, 202);
  assert.deepEqual(seen, [{ resourceLogs: [] }]);
});

test('provider hooks preserve route names, payloads, cwd observation, and responses', async () => {
  const events = [];
  S.ingressApi.configure(presponseRecorder.baseDeps({
    telemetryReceiver: {
      ...presponseRecorder.baseDeps().telemetryReceiver,
      hookClaude: (route, payload) => events.push(['claude', route, payload]),
      hookCodexStop: (payload) => events.push(['codex', 'stop', payload]),
      hookGemini: (route, payload) => events.push(['gemini', route, payload]),
      hookOpencode: (route, payload) => events.push(['opencode', route, payload]),
      hookCursor: (route, payload) => events.push(['cursor', route, payload]),
    },
    observeHookCwd: (payload, kind) => events.push(['cwd', kind, payload]),
  }));
  const cases = [
    [S.ingressApi.handleClaudeHook, '/hook/claude/idle'],
    [S.ingressApi.handleCodexHook, '/hook/codex/stop'],
    [S.ingressApi.handleGeminiHook, '/hook/gemini/menu'],
    [S.ingressApi.handleOpencodeHook, '/hook/opencode/menu'],
    [S.ingressApi.handleCursorHook, '/hook/cursor/menu'],
  ];
  for (const [handler, pathname] of cases) {
    const req = presponseRecorder.request();
    const res = presponseRecorder.responseRecorder();
    handler(req, res, new URL(`http://localhost${pathname}`));
    req.emit('data', Buffer.from('{"cwd":"/tmp/project"}'));
    req.emit('end');
    await res.ended;
    assert.equal(res.status, 200);
    assert.equal(res.body, '{}');
  }
  assert.deepEqual(events.map((event) => event.slice(0, 2)), [
    ['claude', 'idle'], ['cwd', 'claude.idle'],
    ['codex', 'stop'], ['cwd', 'codex.stop'],
    ['gemini', 'menu'], ['cwd', 'gemini.menu'],
    ['opencode', 'menu'], ['cwd', 'opencode.menu'],
    ['cursor', 'menu'], // the Cursor bridge body carries no cwd, so no cwd observation
  ]);
});

test('unknown hook routes keep the explicit JSON 404', () => {
  S.ingressApi.configure(presponseRecorder.baseDeps());
  const res = presponseRecorder.responseRecorder();
  S.ingressApi.handleUnknownHook(presponseRecorder.request(), res, new URL('http://localhost/hook/other'));
  assert.equal(res.status, 404);
  assert.deepEqual(JSON.parse(res.body), { error: 'unknown hook route' });
});

test('workspace activity normalization accepts only post-execution metadata and omits command content', () => {
  assert.equal(S.normalizeWorkspaceActivity('claude', 'PreToolUse', { cwd: '/a', tool_use_id: 't', session_id: 's' }), null);
  assert.equal(S.normalizeWorkspaceActivity('claude', 'PostToolUse', { cwd: '/a', tool_use_id: 't', session_id: 's' }), null, 'generic hook cwd cannot replace a prior explicit tool destination');
  assert.deepEqual(S.normalizeWorkspaceActivity('claude', 'PostToolUse', {
    cwd: '/a', tool_use_id: 't', session_id: 's', tool_input: { cwd: '/a' }, command: 'secret command', prompt: 'secret prompt',
  }), {
    eventId: 'claude:s:t:execution-completed', actorId: 'claude:s', actorRole: 'foreground', sourceId: 's', sourceEpoch: 'default', sourceSeq: null,
    path: '/a', evidenceKind: 'executor-cwd', orderingKind: 'completion-observed', phase: 'execution-completed',
  });
});

test('server dispatches liveness and ingest at their original security boundaries with no legacy branches', () => {
  const source = require('../../../tests/helpers/source-slice').readLogicalSource(`${ctmDir}/server.js`);
  const start = source.indexOf('async function _handleHttpRequest(req, res)');
  const end = source.indexOf('\nconst _listenerConfigs', start);
  const handler = source.slice(start, end);
  const livenessAt = handler.indexOf("{ phase: 'liveness' }");
  const tokenCleanupAt = handler.indexOf('_redirectLegacyToken(req, res, url)'); // The redirect moved the ?token= body out
  const ingestAt = handler.indexOf("{ phase: 'ingest' }");
  const apiAt = handler.indexOf('// API routes');
  assert.ok(livenessAt >= 0 && livenessAt < tokenCleanupAt);
  assert.ok(ingestAt > tokenCleanupAt && ingestAt < apiAt);
  assert.doesNotMatch(handler, /url\.pathname === '\/livez'|url\.pathname === '\/readyz'/);
  assert.doesNotMatch(handler, /url\.pathname === '\/v1\/logs'|url\.pathname\.startsWith\('\/hook\/'\)/);
  assert.match(source, /ingressApi\.configure\(\{/);
  assert.match(source, /ingressApi\.register\(\);/);
});

test('PostToolUse and UserPromptSubmit hooks carry a pending worker notice once; other routes and bodies stay {}', async () => {
  const workerNotices = require('../../../lib/session-create/worker-notices');
  workerNotices._resetForTest();
  S.ingressApi.configure(presponseRecorder.baseDeps({ dbModule: { listTerminalWorkerSessionsSince: () => [], getWorkerSession: () => null, updateWorkerSession: () => true } }));
  const send = async (route, payload) => {
    const req = presponseRecorder.request();
    const res = presponseRecorder.responseRecorder();
    S.ingressApi.handleClaudeHook(req, res, new URL(`http://localhost/hook/claude/${route}`));
    req.emit('data', JSON.stringify(payload));
    req.emit('end');
    await res.ended;
    return { status: res.status, body: JSON.parse(res.body) };
  };
  const enqueue = (id) => workerNotices.enqueueNotice({ kind: 'terminal', receipt_id: `r-${id}`, worker_id: `w-${id}`, parent_ctm_session_id: 'lead-9', at_ms: Date.now(), evidence: { status: 'failed' } });
  enqueue(1);
  assert.deepEqual((await send('Stop', { ctm_id: 'lead-9' })).body, {});
  const hit = await send('PostToolUse', { ctm_id: 'lead-9', hook_event_name: 'PostToolUse' });
  assert.equal(hit.status, 200);
  assert.equal(hit.body.notices.length, 1);
  assert.equal(hit.body.notices[0].receipt_id, 'r-1');
  assert.deepEqual((await send('PostToolUse', { ctm_id: 'lead-9' })).body, {});
  enqueue(2);
  assert.deepEqual((await send('start', { ctm_id: 'lead-9', hook_event_name: 'SessionStart' })).body, {});
  assert.equal((await send('start', { ctm_id: 'lead-9', hook_event_name: 'UserPromptSubmit' })).body.notices.length, 1);
  assert.deepEqual((await send('PostToolUse', {})).body, {});
  workerNotices._resetForTest();
});

test('the Stop route delivers a queued notice once; a stale Stop delivers neither notice nor nudge', async () => {
  const workerNotices = require('../../../lib/session-create/worker-notices');
  workerNotices._resetForTest();
  let verdict = { matched: true };
  S.ingressApi.configure(presponseRecorder.baseDeps({
    dbModule: { listTerminalWorkerSessionsSince: () => [], getWorkerSession: () => null, updateWorkerSession: () => true },
    telemetryReceiver: { ...presponseRecorder.baseDeps().telemetryReceiver, hookClaude: () => verdict },
  }));
  const send = async (route, payload) => {
    const req = presponseRecorder.request();
    const res = presponseRecorder.responseRecorder();
    S.ingressApi.handleClaudeHook(req, res, new URL(`http://localhost/hook/claude/${route}`));
    req.emit('data', JSON.stringify(payload));
    req.emit('end');
    await res.ended;
    return { status: res.status, body: JSON.parse(res.body) };
  };
  workerNotices.enqueueNotice({ kind: 'terminal', receipt_id: 'r-stop', worker_id: 'w-stop', parent_ctm_session_id: 'lead-stop', at_ms: Date.now(), evidence: { status: 'report_ready' } });
  const first = await send('stop', { ctm_id: 'lead-stop', hook_event_name: 'Stop', background_tasks: [] });
  assert.equal(first.status, 200);
  assert.deepEqual(first.body.notices.map((n) => n.receipt_id), ['r-stop']);
  assert.match(first.body.notices[0].text, /^Worker \(w-stop\) finished — report ready\. Read memda_worker_status or memda_worker_wait for details\.$/);
  assert.deepEqual((await send('stop', { ctm_id: 'lead-stop', hook_event_name: 'Stop', background_tasks: [] })).body, {}, 'the notice is not offered again');
  // A Stop the receiver classifies stale returns no notices and no nudge even with a
  // live worker AND a queued notice.
  workerNotices.markWorkerLive({ kind: 'started', worker_id: 'w-live', parent_ctm_session_id: 'lead-stale', generation: 1, at_ms: Date.now() });
  workerNotices.enqueueNotice({ kind: 'terminal', receipt_id: 'r-stale', worker_id: 'w-dead', parent_ctm_session_id: 'lead-stale', at_ms: Date.now(), evidence: { status: 'failed' } });
  verdict = { matched: true, stale: true };
  assert.deepEqual((await send('stop', { ctm_id: 'lead-stale', hook_event_name: 'Stop', background_tasks: [] })).body, {});
  // The stale Stop drained nothing, so the next (fresh) Stop still carries the notice.
  verdict = { matched: true };
  assert.deepEqual((await send('stop', { ctm_id: 'lead-stale', hook_event_name: 'Stop' })).body.notices.map((n) => n.receipt_id), ['r-stale']);
  workerNotices._resetForTest();
});

test('each Stop nudge records one lead-stop-nudge diagnostic row naming the live workers', async () => {
  const workerNotices = require('../../../lib/session-create/worker-notices');
  workerNotices._resetForTest();
  const rows = [];
  S.ingressApi.configure(presponseRecorder.baseDeps({
    dbModule: { listTerminalWorkerSessionsSince: () => [], getWorkerSession: () => null, updateWorkerSession: () => true },
    recordSessionDiagnostic: (sessionId, event, details) => rows.push({ sessionId, event, details }),
  }));
  const send = async (route, payload) => {
    const req = presponseRecorder.request();
    const res = presponseRecorder.responseRecorder();
    S.ingressApi.handleClaudeHook(req, res, new URL(`http://localhost/hook/claude/${route}`));
    req.emit('data', JSON.stringify(payload));
    req.emit('end');
    await res.ended;
    return JSON.parse(res.body);
  };
  workerNotices.markWorkerLive({ kind: 'started', worker_id: 'w-held', parent_ctm_session_id: 'lead-diag', generation: 1, at_ms: Date.now() });
  const nudged = await send('stop', { ctm_id: 'lead-diag', hook_event_name: 'Stop', background_tasks: [] });
  assert.equal(nudged.notices.length, 1);
  assert.equal(nudged.notices[0].receipt_id, null);
  assert.deepEqual(rows, [{ sessionId: 'lead-diag', event: 'lead-stop-nudge', details: { workers: ['w-held'], background_running: false } }]);
  // No PostToolUse since the nudge, so the next Stop neither nudges nor records a row.
  assert.deepEqual(await send('stop', { ctm_id: 'lead-diag', hook_event_name: 'Stop', background_tasks: [] }), {});
  assert.equal(rows.length, 1);
  workerNotices._resetForTest();
});

// The receiver's per-task quiet notices
// reach the model through the same notices[] path as the worker notices, and the census row names them.
test('a Stop whose verdict carries backgroundNudges answers with those notices; a stale Stop answers nothing', async () => {
  const workerNotices = require('../../../lib/session-create/worker-notices');
  workerNotices._resetForTest();
  const rows = [];
  const nudge = 'Background task b1 has been quiet for 31 m (started 31 m ago; output 0 bytes, last written never; no CPU activity seen since): sleep 3600. It has no declared deadline. If it is no longer needed, run TaskStop b1. If it must keep running, say why in one line.';
  let verdict = { matched: true, backgroundNudges: [{ id: 'b1', text: nudge }] };
  S.ingressApi.configure(presponseRecorder.baseDeps({
    dbModule: { listTerminalWorkerSessionsSince: () => [], getWorkerSession: () => null, updateWorkerSession: () => true },
    recordSessionDiagnostic: (sessionId, event, details) => rows.push({ sessionId, event, details }),
    telemetryReceiver: { ...presponseRecorder.baseDeps().telemetryReceiver, hookClaude: () => verdict },
  }));
  const send = async (route, payload) => {
    const req = presponseRecorder.request();
    const res = presponseRecorder.responseRecorder();
    S.ingressApi.handleClaudeHook(req, res, new URL(`http://localhost/hook/claude/${route}`));
    req.emit('data', JSON.stringify(payload));
    req.emit('end');
    await res.ended;
    return { status: res.status, body: JSON.parse(res.body) };
  };
  const stop = await send('stop', { ctm_id: 'lead-bg', hook_event_name: 'Stop', background_tasks: [{ id: 'b1', type: 'shell', status: 'running', command: 'sleep 3600' }] });
  assert.equal(stop.status, 200);
  assert.deepEqual(stop.body, { notices: [{ receipt_id: null, text: nudge }] });
  assert.deepEqual(rows, [{ sessionId: 'lead-bg', event: 'background-quiet-nudge', details: { ids: ['b1'], count: 1 } }]);
  // A Stop the receiver calls stale is answered with nothing at all -- no notice, no row
  verdict = { matched: true, stale: true, backgroundNudges: [{ id: 'b1', text: nudge }] };
  assert.deepEqual((await send('stop', { ctm_id: 'lead-bg', hook_event_name: 'Stop', background_tasks: [] })).body, {});
  assert.equal(rows.length, 1);
  workerNotices._resetForTest();
});

test('a hook response that closes before finish re-queues its notice; a finished one marks it delivered', async () => {
  const workerNotices = require('../../../lib/session-create/worker-notices');
  workerNotices._resetForTest();
  const updates = [];
  S.ingressApi.configure(presponseRecorder.baseDeps({ dbModule: {
    listTerminalWorkerSessionsSince: () => [],
    getWorkerSession: (id) => ({ ctm_session_id: id, runtime_json: JSON.stringify({ event_receipts: [{ kind: 'terminal', receipt_id: 'r-f5' }] }) }),
    updateWorkerSession: (id) => { updates.push(id); return true; },
  } }));
  const send = async (finish) => {
    const req = presponseRecorder.request();
    const res = Object.assign(new S.EventEmitter(), presponseRecorder.responseRecorder());
    S.ingressApi.handleClaudeHook(req, res, new URL('http://localhost/hook/claude/PostToolUse'));
    req.emit('data', JSON.stringify({ ctm_id: 'lead-f5', hook_event_name: 'PostToolUse' }));
    req.emit('end');
    await res.ended;
    if (finish) res.emit('finish');
    res.emit('close');
    await new Promise((resolve) => setImmediate(resolve));
    return JSON.parse(res.body);
  };
  workerNotices.enqueueNotice({ kind: 'terminal', receipt_id: 'r-f5', worker_id: 'w-f5', parent_ctm_session_id: 'lead-f5', at_ms: Date.now(), evidence: { status: 'failed' } });
  assert.equal((await send(false)).notices[0].receipt_id, 'r-f5');
  assert.deepEqual(updates, []);
  assert.equal((await send(true)).notices[0].receipt_id, 'r-f5', 're-offered after the unfinished response');
  assert.deepEqual(updates, ['w-f5']);
  assert.deepEqual(await send(true), {});
  workerNotices._resetForTest();
});

S.bearer = (token) => ({ authorization: `Bearer ${token}` });
S.flush = () => new Promise((resolve) => setImmediate(resolve));

test('broker: an ordinary turn recalls once through a trusted identity with the bounded request', async () => {
  const calls = [];
  const deliveries = [];
  const clock = presponseRecorder.fakeClock();
  const broker = S.brokerModule.createAgentMemoryBroker({
    clock,
    resolveSession: async () => presponseRecorder.identity(),
    recordDelivery: (record) => deliveries.push(record),
    recall: (input) => {
      calls.push(input);
      return { status: 'ok', prompt_context: 'earlier: the commit gate is `bash tools/test-gate.sh --commit`', included_ids: ['m1'], omitted_count: 4 };
    },
  });
  const result = await broker.prepare(presponseRecorder.claim());
  assert.equal(result.status, 'ok');
  assert.match(result.context, /test-gate\.sh/);
  assert.deepEqual(result.included_ids, ['m1']);
  assert.equal(typeof result.receipt_id, 'string');
  assert.equal(calls.length, 1, 'exactly one recall — no keyword needs to appear in the prompt');
  // The 1800-char budget is for the WHOLE notice, so the wrapper's own bytes are reserved out of what
  // the backend is asked for: asking for 1800 and then wrapping it would overshoot the caller's budget.
  assert.equal(S.brokerModule.RECALL_REQUEST_BUDGET + S.brokerModule.NOTICE_WRAPPER_CHARS, S.brokerModule.REQUESTED_BUDGET);
  assert.equal(calls[0].budget, S.brokerModule.RECALL_REQUEST_BUDGET);
  assert.equal(calls[0].budget, 1800 - S.brokerModule.NOTICE_WRAPPER_CHARS);
  assert.ok(calls[0].budget < 1800, 'the request budget is strictly inside the 1800 total');
  assert.equal(S.brokerModule.REQUESTED_BUDGET, 1800);
  assert.equal(calls[0].limit, 5);
  assert.equal(calls[0].parent_agent_session_id, 'prov-1');
  assert.equal(calls[0].query, presponseRecorder.claim().prompt);
  assert.ok(calls[0].signal instanceof AbortSignal);
  assert.equal(clock.pending(), 0, 'the deadline timer is cleaned up on the settle path');
  assert.deepEqual(deliveries.map((d) => d.outcome), ['selected']);
  assert.equal(deliveries[0].session_id, 'sess-1');
  assert.equal(deliveries[0].repository_id, '/repo/ctm');
  assert.equal(JSON.stringify(deliveries).includes('test-gate'), false, 'no recalled text in the ledger');
  assert.equal(broker._inflightSize(), 0, 'nothing is cached once the recall settles');
});

test('broker: a mismatched or incomplete identity refuses before any private read', async () => {
  const cases = [
    ['no session id', { ctm_session_id: undefined }, 'invalid_identity'],
    ['no provider id', { provider_session_id: '' }, 'invalid_identity'],
    ['no client', { client: undefined }, 'invalid_identity'],
    ['unparsable generation', { process_generation: 'seven' }, 'invalid_identity'],
    ['another session', { ctm_session_id: 'sess-OTHER' }, 'identity_mismatch'],
    ['another provider session', { provider_session_id: 'prov-OTHER' }, 'identity_mismatch'],
    ['another process generation', { process_generation: 8 }, 'identity_mismatch'],
    ['another client', { client: 'codex' }, 'identity_mismatch'],
    ['a repository that is not this session\'s', { repository_id: '/repo/other' }, 'identity_mismatch'],
  ];
  for (const [name, overrides, reason] of cases) {
    const calls = [];
    const broker = S.brokerModule.createAgentMemoryBroker({
      clock: presponseRecorder.fakeClock(),
      resolveSession: async () => presponseRecorder.identity(),
      recall: (input) => { calls.push(input); return { status: 'ok', prompt_context: 'PRIVATE', included_ids: [] }; },
    });
    const result = await broker.prepare(presponseRecorder.claim(overrides));
    assert.equal(result.status, 'refused', name);
    assert.equal(result.reason, reason, name);
    assert.equal(result.context, '', name);
    assert.equal(result.receipt_id, null, name);
    assert.equal(calls.length, 0, `${name}: recall was never reached`);
  }
});

test('broker: an identity that does not resolve (unknown session, child, unreadable map) refuses without recall', async () => {
  const resolvers = {
    'session unknown': () => null,
    'identity without a session id': () => ({ provider_session_id: 'prov-1', process_generation: 7, client: 'claude' }),
    'generation unknown at the source': () => presponseRecorder.identity({ process_generation: null }),
    'session map unreadable': () => { throw new Error('session map down'); },
  };
  for (const [name, resolver] of Object.entries(resolvers)) {
    const calls = [];
    const broker = S.brokerModule.createAgentMemoryBroker({
      clock: presponseRecorder.fakeClock(),
      resolveSession: resolver,
      recall: (input) => { calls.push(input); return { status: 'ok', prompt_context: 'PRIVATE', included_ids: [] }; },
    });
    const result = await broker.prepare(presponseRecorder.claim());
    assert.equal(result.status, 'refused', name);
    assert.equal(result.reason, 'identity_unresolved', name);
    assert.equal(result.context, '', name);
    assert.equal(calls.length, 0, `${name}: recall was never reached`);
  }
});

test('broker: an identity that changes while recall is in flight discards the stale result', async () => {
  const variants = {
    'the session resumed under a new provider id': () => presponseRecorder.identity({ provider_session_id: 'prov-2' }),
    'the session changed model generation': () => presponseRecorder.identity({ process_generation: 8 }),
    'the session went away': () => null,
  };
  for (const [name, second] of Object.entries(variants)) {
    let reads = 0;
    const deliveries = [];
    const broker = S.brokerModule.createAgentMemoryBroker({
      clock: presponseRecorder.fakeClock(),
      // The first read is the pre-flight identity; the second is the post-awaited re-check, which
      // the broker compares against BOTH the claim and the identity it already recalled for.
      resolveSession: () => { reads += 1; return reads <= 1 ? presponseRecorder.identity() : second(); },
      recordDelivery: (record) => deliveries.push(record),
      recall: () => ({ status: 'ok', prompt_context: 'STALE CONTEXT', included_ids: ['m1'] }),
    });
    const result = await broker.prepare(presponseRecorder.claim());
    assert.equal(result.status, 'refused', name);
    assert.equal(result.reason, 'identity_changed', name);
    assert.equal(result.context, '', name);
    assert.equal(result.receipt_id, null, name);
    assert.deepEqual(deliveries, [], `${name}: no receipt is ever selected for a stale identity`);
  }
});

test('broker: malformed, non-ok and over-cap payloads degrade to an empty briefing rather than a sliced record', async () => {
  const cases = [
    ['empty', { status: 'empty' }],
    ['degraded backend', { status: 'degraded' }],
    ['null payload', null],
    ['a bare string', 'prompt_context'],
    ['a non-array included_ids', { status: 'ok', prompt_context: 'c', included_ids: 'm1' }],
    ['a non-string context', { status: 'ok', prompt_context: 42, included_ids: [] }],
    ['context over the 8000-char cap', { status: 'ok', prompt_context: 'x'.repeat(S.brokerModule.MAX_CONTEXT_CHARS + 1), included_ids: [] }],
    ['more than 20 citations', { status: 'ok', prompt_context: 'c', included_ids: new Array(S.brokerModule.MAX_INCLUDED_IDS + 1).fill('m') }],
    ['an over-long citation id', { status: 'ok', prompt_context: 'c', included_ids: ['m', 'i'.repeat(S.brokerModule.MAX_ID_CHARS + 1)] }],
    ['an unknown status', { status: 'weird', prompt_context: 'c', included_ids: [] }],
  ];
  for (const [name, payload] of cases) {
    const result = await S.brokerModule.createAgentMemoryBroker({
      clock: presponseRecorder.fakeClock(),
      resolveSession: async () => presponseRecorder.identity(),
      recall: () => payload,
    }).prepare(presponseRecorder.claim());
    assert.equal(result.context, '', name);
    assert.deepEqual(result.included_ids, [], name);
    assert.equal(result.receipt_id, null, name);
    assert.ok(['empty', 'degraded'].includes(result.status), name);
  }
  // An ok payload with prose but no citations is still a briefing, not an error.
  const ok = await S.brokerModule.createAgentMemoryBroker({
    clock: presponseRecorder.fakeClock(),
    resolveSession: async () => presponseRecorder.identity(),
    recall: () => ({ status: 'ok', prompt_context: 'just prose', included_ids: [] }),
  }).prepare(presponseRecorder.claim());
  assert.equal(ok.status, 'ok');
  assert.deepEqual(ok.included_ids, []);
});

test('broker: the 8000-char query cap is what the backend sees, and the prompt bytes are otherwise untouched', async () => {
  const calls = [];
  const prompt = 'q'.repeat(S.brokerModule.MAX_QUERY_CHARS + 500);
  const broker = S.brokerModule.createAgentMemoryBroker({
    clock: presponseRecorder.fakeClock(),
    resolveSession: async () => presponseRecorder.identity(),
    recall: (input) => { calls.push(input); return { status: 'ok', prompt_context: 'c', included_ids: [] }; },
  });
  await broker.prepare(presponseRecorder.claim({ prompt }));
  assert.equal(calls[0].query.length, S.brokerModule.MAX_QUERY_CHARS);
  assert.equal(calls[0].query, prompt.slice(0, S.brokerModule.MAX_QUERY_CHARS));

  const short = [];
  const shortBroker = S.brokerModule.createAgentMemoryBroker({
    clock: presponseRecorder.fakeClock(),
    resolveSession: async () => presponseRecorder.identity(),
    recall: (input) => { short.push(input); return { status: 'ok', prompt_context: 'c', included_ids: [] }; },
  });
  const exact = '  keep my leading spaces  ';
  await shortBroker.prepare(presponseRecorder.claim({ prompt: exact }));
  assert.equal(short[0].query, exact, 'a prompt under the cap crosses unmodified — no trimming, no rewriting');
});

test('broker: identical concurrent turns share one recall; a different session, generation or query does not', async () => {
  const calls = [];
  const releases = [];
  const broker = S.brokerModule.createAgentMemoryBroker({
    clock: presponseRecorder.fakeClock(),
    resolveSession: async (input) => presponseRecorder.identity({ session_id: input.ctm_session_id, provider_session_id: input.provider_session_id, process_generation: Number(input.process_generation) }),
    recall: (input) => new Promise((resolve) => {
      calls.push(input.query);
      releases.push(() => resolve({ status: 'ok', prompt_context: `ctx:${input.query}`, included_ids: [] }));
    }),
  });
  const sameTurnA = broker.prepare(presponseRecorder.claim({ prompt: 'q1' }));
  const sameTurnB = broker.prepare(presponseRecorder.claim({ prompt: 'q1' }));
  const otherQuery = broker.prepare(presponseRecorder.claim({ prompt: 'q2' }));
  const otherSession = broker.prepare(presponseRecorder.claim({ ctm_session_id: 'sess-2', provider_session_id: 'prov-sess-2', prompt: 'q1' }));
  const otherGeneration = broker.prepare(presponseRecorder.claim({ process_generation: 9, prompt: 'q1' }));
  await S.flush();
  assert.deepEqual(calls, ['q1', 'q2', 'q1', 'q1'], 'only the identical session+generation+query pair is shared');
  assert.equal(broker._inflightSize(), 4);
  for (const release of releases) release();
  const [a, b] = await Promise.all([sameTurnA, sameTurnB, otherQuery, otherSession, otherGeneration]);
  assert.equal(a.status, 'ok');
  assert.deepEqual(a.context, b.context, 'the two identical turns get the same briefing');
  assert.notEqual(a.receipt_id, b.receipt_id, 'but each turn gets its own delivery receipt');
  assert.equal(broker._inflightSize(), 0, 'settled entries are removed — there is no content cache');
});

test('broker: the deadline settles even when recall ignores its AbortSignal, and cleans up after itself', async () => {
  const clock = presponseRecorder.fakeClock();
  let aborts = 0;
  const broker = S.brokerModule.createAgentMemoryBroker({
    clock,
    deadlineMs: 1500,
    resolveSession: async () => presponseRecorder.identity(),
    recall: ({ signal }) => new Promise(() => {
      // A backend that never honours the abort: the broker must still settle.
      signal.addEventListener('abort', () => { aborts += 1; });
    }),
  });
  const pending = broker.prepare(presponseRecorder.claim());
  await S.flush();
  assert.equal(clock.pending(), 1, 'one deadline timer while the recall is in flight');
  clock.advance(1499);
  await S.flush();
  assert.equal(broker._inflightSize(), 1, 'not yet due');
  clock.advance(1);
  const result = await pending;
  assert.equal(result.status, 'degraded');
  assert.equal(result.reason, 'deadline');
  assert.equal(result.context, '');
  assert.equal(result.receipt_id, null);
  assert.equal(aborts, 1, 'the abort signal was fired at the deadline');
  assert.equal(clock.pending(), 0, 'the timer is cleared');
  assert.equal(broker._inflightSize(), 0, 'the shared in-flight entry is released');
  assert.equal(S.brokerModule.DEFAULT_DEADLINE_MS, 7152);
});

test('broker: selection, delivered and failed are separate observations and there is no "used" state', async () => {
  const deliveries = [];
  const clock = presponseRecorder.fakeClock();
  const broker = S.brokerModule.createAgentMemoryBroker({
    clock,
    resolveSession: async () => presponseRecorder.identity(),
    recordDelivery: (record) => deliveries.push({ ...record, included_ids: record.included_ids.slice() }),
    recall: () => ({ status: 'ok', prompt_context: 'c', included_ids: ['m1'] }),
  });
  const first = await broker.prepare(presponseRecorder.claim());
  assert.deepEqual(deliveries.map((d) => d.outcome), ['selected']);
  assert.equal(deliveries[0].status, undefined, 'the ledger speaks outcome, not a status of its own');
  clock.advance(5);
  assert.deepEqual(broker.acknowledge({ receipt_id: first.receipt_id, outcome: 'delivered' }), { ok: true, status: 'delivered' });
  assert.deepEqual(broker.acknowledge({ receipt_id: first.receipt_id, outcome: 'failed' }), { ok: false, reason: 'already_acknowledged', status: 'delivered' });
  assert.deepEqual(deliveries.map((d) => d.outcome), ['selected', 'delivered']);
  assert.equal(deliveries.some((d) => d.outcome === 'used'), false, 'no "the model used it" state exists');
  assert.equal(deliveries[1].at - deliveries[0].at, 5, 'acknowledgement is a separate, later observation');
  assert.deepEqual(broker.acknowledge({ receipt_id: 'no-such-receipt', outcome: 'delivered' }), { ok: false, reason: 'unknown_receipt' });
  assert.deepEqual(broker.acknowledge({ receipt_id: first.receipt_id, outcome: 'used' }), { ok: false, reason: 'invalid_outcome' });
  assert.deepEqual(broker.acknowledge({}), { ok: false, reason: 'invalid_outcome' });

  const second = await broker.prepare(presponseRecorder.claim({ prompt: 'another turn' }));
  assert.deepEqual(broker.acknowledge({ receipt_id: second.receipt_id, outcome: 'failed' }), { ok: true, status: 'failed' });
  assert.deepEqual(deliveries.map((d) => d.outcome), ['selected', 'delivered', 'selected', 'failed']);
});

test('broker: a failing delivery ledger cannot fail the turn it observes', async () => {
  const broker = S.brokerModule.createAgentMemoryBroker({
    clock: presponseRecorder.fakeClock(),
    resolveSession: async () => presponseRecorder.identity(),
    recordDelivery: () => { throw new Error('ledger down'); },
    recall: () => ({ status: 'ok', prompt_context: 'c', included_ids: [] }),
  });
  const result = await broker.prepare(presponseRecorder.claim());
  assert.equal(result.status, 'ok', 'the user turn still gets its context');
  assert.equal(typeof result.receipt_id, 'string');
  assert.doesNotThrow(() => broker.acknowledge({ receipt_id: result.receipt_id, outcome: 'delivered' }));
});

test('broker: pending receipts expire and stay bounded', async () => {
  const clock = presponseRecorder.fakeClock();
  const broker = S.brokerModule.createAgentMemoryBroker({
    clock,
    resolveSession: async () => presponseRecorder.identity(),
    recall: () => ({ status: 'ok', prompt_context: 'c', included_ids: [] }),
  });
  const first = await broker.prepare(presponseRecorder.claim());
  clock.advance(S.brokerModule.RECEIPT_TTL_MS + 1);
  const second = await broker.prepare(presponseRecorder.claim({ prompt: 'later turn' }));
  assert.deepEqual(broker.acknowledge({ receipt_id: first.receipt_id, outcome: 'delivered' }), { ok: false, reason: 'unknown_receipt' }, 'an expired receipt is gone');
  assert.deepEqual(broker.acknowledge({ receipt_id: second.receipt_id, outcome: 'delivered' }), { ok: true, status: 'delivered' });

  let last = null;
  for (let i = 0; i < S.brokerModule.MAX_RECEIPTS + 8; i += 1) last = await broker.prepare(presponseRecorder.claim({ prompt: `turn ${i}` }));
  assert.equal(broker._receiptCount(), S.brokerModule.MAX_RECEIPTS, 'the receipt map is bounded');
  assert.deepEqual(broker.acknowledge({ receipt_id: last.receipt_id, outcome: 'delivered' }), { ok: true, status: 'delivered' }, 'the newest receipt survives');
});

test('broker: an over-long or control-bearing identity, repository or client is refused, never truncated', async () => {
  const calls = [];
  const broker = S.brokerModule.createAgentMemoryBroker({
    clock: presponseRecorder.fakeClock(),
    resolveSession: async () => presponseRecorder.identity(),
    recall: (input) => { calls.push(input); return { status: 'ok', prompt_context: 'PRIVATE', included_ids: [] }; },
  });
  const cases = [
    ['a CTM session id over 256 chars', { ctm_session_id: 's'.repeat(S.brokerModule.MAX_ID_CHARS + 1) }],
    ['a NUL inside the CTM session id', { ctm_session_id: 'sess\u0000-1' }],
    ['a newline inside the provider id', { provider_session_id: 'prov\n-1' }],
    ['an empty client', { client: '' }],
    ['a client over 64 chars', { client: 'c'.repeat(65) }],
    ['a control character in the client', { client: 'cla\u0001ude' }],
    ['a repository over 1024 chars', { repository_id: `/r${'x'.repeat(1024)}` }],
    ['a control character in the repository', { repository_id: '/repo\u0000evil' }],
  ];
  for (const [name, overrides] of cases) {
    const result = await broker.prepare(presponseRecorder.claim(overrides));
    assert.equal(result.status, 'refused', name);
    assert.equal(result.reason, 'invalid_identity', name);
    assert.equal(result.context, '', name);
    assert.equal(result.receipt_id, null, name);
  }
  assert.deepEqual(calls, [], 'a malformed identity is never truncated into a valid one and never recalled');

  // The same strictness applies to the TRUSTED side: a resolver that answers a control-bearing or
  // over-long field has no usable identity at all.
  const hostile = [
    ['a repository with a control character', presponseRecorder.identity({ repository_id: '/repo\u0000evil' })],
    ['an over-long session id', presponseRecorder.identity({ session_id: 's'.repeat(S.brokerModule.MAX_ID_CHARS + 1) })],
    ['an over-long client', presponseRecorder.identity({ client: 'c'.repeat(65) })],
    ['a control character in the provider id', presponseRecorder.identity({ provider_session_id: 'prov\u0007-1' })],
  ];
  for (const [name, resolved] of hostile) {
    const result = await S.brokerModule.createAgentMemoryBroker({
      clock: presponseRecorder.fakeClock(),
      resolveSession: async () => resolved,
      recall: () => ({ status: 'ok', prompt_context: 'PRIVATE', included_ids: [] }),
    }).prepare(presponseRecorder.claim({ repository_id: null }));
    assert.equal(result.status, 'refused', name);
    assert.equal(result.reason, 'identity_unresolved', name);
  }
});

test('broker: an empty or whitespace-only prompt is an empty turn — no recall, no receipt', async () => {
  const calls = [];
  const broker = S.brokerModule.createAgentMemoryBroker({
    clock: presponseRecorder.fakeClock(),
    resolveSession: async () => presponseRecorder.identity(),
    recall: (input) => { calls.push(input); return { status: 'ok', prompt_context: 'PRIVATE', included_ids: [] }; },
  });
  for (const prompt of ['', null, undefined, 42, '   ', '\n\t ', ' ']) {
    const result = await broker.prepare(presponseRecorder.claim({ prompt }));
    assert.equal(result.status, 'empty', JSON.stringify(prompt));
    assert.equal(result.context, '');
    assert.deepEqual(result.included_ids, []);
    assert.equal(result.receipt_id, null);
  }
  assert.deepEqual(calls, [], 'an empty or whitespace-only prompt never reaches retrieval');
  assert.equal(broker._inflightSize(), 0);
  assert.equal(broker._activeWorkSize(), 0);

  // A prompt with real content keeps its leading/trailing whitespace: it is evidence, not a query
  // string to be normalised.
  await broker.prepare(presponseRecorder.claim({ prompt: '  keep me  ' }));
  assert.deepEqual(calls.map((call) => call.query), ['  keep me  ']);
});

test('broker: the dedup key is a JSON tuple, so a NUL-bearing prompt cannot collide with another', async () => {
  const calls = [];
  const releases = [];
  const broker = S.brokerModule.createAgentMemoryBroker({
    clock: presponseRecorder.fakeClock(),
    resolveSession: async () => presponseRecorder.identity(),
    recall: (input) => new Promise((resolve) => {
      calls.push(input.query);
      releases.push(() => resolve({ status: 'ok', prompt_context: `ctx:${input.query}`, included_ids: [] }));
    }),
  });
  const first = broker.prepare(presponseRecorder.claim({ prompt: 'decide\u0000the\u0000gate' }));
  const second = broker.prepare(presponseRecorder.claim({ prompt: 'decide\u0000the\u0000plan' }));
  await S.flush();
  assert.deepEqual(calls, ['decide\u0000the\u0000gate', 'decide\u0000the\u0000plan'], 'two distinct NUL-bearing prompts are two recalls');
  for (const release of releases) release();
  const [a, b] = await Promise.all([first, second]);
  assert.equal(a.context, 'ctx:decide\u0000the\u0000gate');
  assert.equal(b.context, 'ctx:decide\u0000the\u0000plan');
});

test('broker: at MAX_INFLIGHT capacity a 129th distinct call degrades, never starting untracked work', async () => {
  const calls = [];
  const releases = [];
  const broker = S.brokerModule.createAgentMemoryBroker({
    clock: presponseRecorder.fakeClock(),
    resolveSession: async () => presponseRecorder.identity(),
    recall: (input) => new Promise((resolve) => {
      calls.push(input.query);
      releases.push(() => resolve({ status: 'ok', prompt_context: `ctx:${input.query}`, included_ids: [] }));
    }),
  });
  const held = [];
  for (let i = 0; i < S.brokerModule.MAX_INFLIGHT; i += 1) held.push(broker.prepare(presponseRecorder.claim({ prompt: `q${i}` })));
  await S.flush();
  assert.equal(broker._inflightSize(), S.brokerModule.MAX_INFLIGHT);
  assert.equal(broker._activeWorkSize(), S.brokerModule.MAX_INFLIGHT, 'one reservation per started backend call');
  assert.equal(calls.length, S.brokerModule.MAX_INFLIGHT, 'exactly one recall per admitted key');

  // The 129th DISTINCT key is refused as a typed capacity degradation: no recall, no receipt.
  const overflow = await broker.prepare(presponseRecorder.claim({ prompt: 'overflow' }));
  assert.equal(overflow.status, 'degraded');
  assert.equal(overflow.reason, 'capacity');
  assert.equal(overflow.context, '');
  assert.equal(overflow.receipt_id, null);
  assert.equal(calls.length, S.brokerModule.MAX_INFLIGHT, 'capacity never starts untracked recall work');
  assert.equal(broker._inflightSize(), S.brokerModule.MAX_INFLIGHT);
  assert.equal(broker._activeWorkSize(), S.brokerModule.MAX_INFLIGHT);

  // An IDENTICAL call still shares the promise it is already joined to — it is not new work.
  const shared = broker.prepare(presponseRecorder.claim({ prompt: 'q0' }));
  await S.flush();
  assert.equal(calls.length, S.brokerModule.MAX_INFLIGHT, 'the identical caller joined the existing recall');
  assert.equal(broker._inflightSize(), S.brokerModule.MAX_INFLIGHT);

  for (const release of releases) release();
  const settled = await Promise.all([...held, shared]);
  assert.equal(settled.length, S.brokerModule.MAX_INFLIGHT + 1);
  assert.ok(settled.every((result) => result.status === 'ok'));
  assert.equal(broker._inflightSize(), 0, 'every admitted recall is released');
  assert.equal(broker._activeWorkSize(), 0, 'and every backend reservation is released with it');
});

test('broker: a deadline the backend ignores keeps its reservation, so capacity cannot be bypassed', async () => {
  const clock = presponseRecorder.fakeClock();
  const calls = [];
  const pending = [];
  const broker = S.brokerModule.createAgentMemoryBroker({
    clock,
    deadlineMs: 1000,
    resolveSession: async () => presponseRecorder.identity(),
    // A backend that NEVER honours the abort and never settles: without a separate ACTUAL-work
    // reservation, every deadline would free "capacity" and admit one more untracked recall forever.
    recall: (input) => new Promise((resolve) => { calls.push(input.query); pending.push(resolve); }),
  });
  const held = [];
  for (let i = 0; i < S.brokerModule.MAX_INFLIGHT; i += 1) held.push(broker.prepare(presponseRecorder.claim({ prompt: `late${i}` })));
  await S.flush();
  assert.equal(calls.length, S.brokerModule.MAX_INFLIGHT);

  // Every caller is settled by the deadline...
  clock.advance(1000);
  const settled = await Promise.all(held);
  assert.ok(settled.every((result) => result.status === 'degraded' && result.reason === 'deadline'));
  assert.equal(broker._inflightSize(), 0, 'the caller-facing entries are released');
  // ...but the backend work is still running, so capacity does NOT come back.
  assert.equal(broker._activeWorkSize(), S.brokerModule.MAX_INFLIGHT, 'the actual work is still reserved');
  assert.equal(clock.pending(), 0, 'no timer is left behind');

  const overflow = await broker.prepare(presponseRecorder.claim({ prompt: 'after-deadline' }));
  assert.equal(overflow.status, 'degraded');
  assert.equal(overflow.reason, 'capacity', 'no 129th backend call is started');
  assert.equal(calls.length, S.brokerModule.MAX_INFLIGHT);

  // Late completions release cleanly: neither surfaces as an unhandled rejection (the broker already
  // answered those callers) and each frees exactly its own reservation.
  for (const resolve of pending) resolve({ status: 'ok', prompt_context: 'too late', included_ids: [] });
  await S.flush();
  await S.flush();
  assert.equal(broker._activeWorkSize(), 0, 'a late completion frees its reservation');

  const rejected = S.brokerModule.createAgentMemoryBroker({
    clock: presponseRecorder.fakeClock(),
    deadlineMs: 1000,
    resolveSession: async () => presponseRecorder.identity(),
    recall: () => Promise.reject(new Error('backend died')),
  });
  const failed = await rejected.prepare(presponseRecorder.claim({ prompt: 'reject' }));
  assert.equal(failed.status, 'degraded');
  assert.equal(rejected._activeWorkSize(), 0, 'a rejected backend call frees its reservation too');
});

test('broker: a partial clock is ignored in favour of the complete default seam', async () => {
  let partialCalls = 0;
  const broker = S.brokerModule.createAgentMemoryBroker({
    // Missing clearTimeout/now: using it would leak the deadline timer and crash on `now()`.
    clock: { setTimeout: (fn, ms) => { partialCalls += 1; return setTimeout(fn, ms); } },
    resolveSession: async () => presponseRecorder.identity(),
    recall: () => ({ status: 'ok', prompt_context: 'c', included_ids: [] }),
  });
  const result = await broker.prepare(presponseRecorder.claim());
  assert.equal(result.status, 'ok');
  assert.equal(typeof result.receipt_id, 'string');
  assert.equal(partialCalls, 0, 'an incomplete clock is never used');
});

test('broker: an over-long or control-bearing receipt id is rejected, and an expired receipt is never delivered', async () => {
  const deliveries = [];
  const clock = presponseRecorder.fakeClock();
  const broker = S.brokerModule.createAgentMemoryBroker({
    clock,
    resolveSession: async () => presponseRecorder.identity(),
    recordDelivery: (record) => deliveries.push(record),
    recall: () => ({ status: 'ok', prompt_context: 'c', included_ids: [] }),
  });
  const selected = await broker.prepare(presponseRecorder.claim());
  assert.deepEqual(broker.acknowledge({ receipt_id: 'x'.repeat(S.brokerModule.MAX_ID_CHARS + 1), outcome: 'delivered' }), { ok: false, reason: 'invalid_receipt' });
  assert.deepEqual(broker.acknowledge({ receipt_id: 'bad\u0000id', outcome: 'delivered' }), { ok: false, reason: 'invalid_receipt' });
  // A receipt past its TTL can no longer be acknowledged as delivered even without an intervening call.
  clock.advance(S.brokerModule.RECEIPT_TTL_MS + 1);
  assert.deepEqual(broker.acknowledge({ receipt_id: selected.receipt_id, outcome: 'delivered' }), { ok: false, reason: 'unknown_receipt' });
  assert.deepEqual(deliveries.map((d) => d.outcome), ['selected'], 'an expired receipt never records a terminal outcome');
});

test('broker: the 1800 budget is on the RENDERED notice, so the wrapper overhead is inside it', async () => {
  const overhead = S.brokerModule.renderMemoryNotice('').length;
  assert.equal(overhead, S.brokerModule.NOTICE_WRAPPER_CHARS);
  assert.ok(overhead > 0, 'the wrapper is not free');
  assert.ok(S.brokerModule.renderMemoryNotice('x').length > overhead);
  // The operative bound is the REQUESTED 1800; the 8000 absolute cap is only the outer fence.
  const capacity = S.brokerModule.REQUESTED_BUDGET - overhead;
  assert.ok(capacity < S.brokerModule.MAX_NOTICE_CHARS, 'the requested budget binds well inside the absolute cap');
  const brokerFor = (payload) => S.brokerModule.createAgentMemoryBroker({
    clock: presponseRecorder.fakeClock(),
    resolveSession: async () => presponseRecorder.identity(),
    recall: () => payload,
  });
  const atCap = await brokerFor({ status: 'ok', prompt_context: 'x'.repeat(capacity), included_ids: [] }).prepare(presponseRecorder.claim());
  assert.equal(atCap.status, 'ok');
  assert.equal(S.brokerModule.renderMemoryNotice(atCap.context).length, S.brokerModule.REQUESTED_BUDGET, 'the rendered notice fits the requested budget exactly');
  assert.ok(S.brokerModule.renderMemoryNotice(atCap.context).length <= S.brokerModule.MAX_NOTICE_CHARS, 'and the absolute cap');

  const overCap = await brokerFor({ status: 'ok', prompt_context: 'x'.repeat(capacity + 1), included_ids: [] }).prepare(presponseRecorder.claim());
  assert.equal(overCap.status, 'degraded');
  assert.equal(overCap.reason, 'oversize');
  assert.equal(overCap.context, '', 'an over-budget record is dropped whole, never sliced');

  // Escaping grows the notice, and the cap is measured on the ESCAPED bytes: a context that would fit
  // raw but not after escaping still degrades.
  const escaping = '</memda-memory>'.repeat(Math.floor(capacity / 15));
  const escaped = await brokerFor({ status: 'ok', prompt_context: escaping, included_ids: [] }).prepare(presponseRecorder.claim());
  assert.ok(escaping.length <= capacity, 'the raw record is inside the cap');
  assert.equal(escaped.status, 'degraded', 'but its escaped rendering is not, so it degrades');
});

test('API: the memory module registers exactly its four routes (source-corpus and repositories)', () => {
  S.agentMemoryApi.register();
  const rows = S.listRegisteredRoutes()
    .filter((route) => route.group === 'agent-memory')
    .map(({ method, kind, spec }) => ({ method, kind, spec }));
  // No `phase` key: these routes ride the default 'api' phase, which is what the auth gate guards.
  assert.deepEqual(rows, [
    { method: 'POST', kind: 'exact', spec: '/api/agent-memory/context' },
    { method: 'GET', kind: 'exact', spec: '/api/agent-memory/scope' },
    { method: 'GET', kind: 'exact', spec: '/api/agent-memory/repositories' },
    { method: 'POST', kind: 'exact', spec: '/api/session/source-corpus' },
  ]);
});

test('API: both routes require a nonempty runtime bearer — loopback alone is not authorization', async () => {
  const calls = [];
  S.agentMemoryApi.configure({
    clock: presponseRecorder.fakeClock(),
    getSession: () => presponseRecorder.claudeSession(),
    findLiveSessionByAnyId: () => ({ id: 'sess-1' }),
    getRepositoryIdentity: () => '/repo/ctm',
    recall: (input) => { calls.push(input); return { status: 'ok', prompt_context: 'PRIVATE', included_ids: [] }; },
  });
  const attempts = [
    ['no token configured', null, ''],
    ['a token configured but no header', 'tok', ''],
    ['the wrong token', 'tok', 'Bearer other'],
  ];
  for (const [name, envToken, header] of attempts) {
    await presponseRecorder.withRuntimeToken(envToken, async () => {
      const contextReq = presponseRecorder.jsonRequest({ ctm_session_id: 'sess-1', provider_session_id: 'prov-1', process_generation: 7, client: 'claude', prompt: 'p' }, header ? S.bearer('other') : {});
      const contextRes = presponseRecorder.responseRecorder();
      S.agentMemoryApi.handleContext(contextReq, contextRes);
      contextReq.send();
      await contextRes.ended;
      assert.equal(contextRes.status, 401, name);
      assert.deepEqual(JSON.parse(contextRes.body), { ok: false, error: 'caller_unauthenticated' }, name);
      assert.equal(contextReq.listenerCount('data'), 0, `${name}: an unauthenticated body is never read`);

      const scopeReq = presponseRecorder.request('GET');
      scopeReq.headers = header ? S.bearer('other') : {};
      const scopeRes = presponseRecorder.responseRecorder();
      S.agentMemoryApi.handleScope(scopeReq, scopeRes, new URL('http://localhost/api/agent-memory/scope?agent_session_id=sess-1'));
      assert.equal(scopeRes.status, 401, name);
      assert.deepEqual(JSON.parse(scopeRes.body), { ok: false, error: 'caller_unauthenticated' }, name);
    });
  }
  assert.deepEqual(calls, [], 'no unauthenticated attempt reached recall');

  // The configured token is accepted.
  await presponseRecorder.withRuntimeToken('tok', async () => {
    const req = presponseRecorder.jsonRequest({ ctm_session_id: 'sess-1', provider_session_id: 'prov-1', process_generation: 7, client: 'claude', prompt: 'p' }, S.bearer('tok'));
    const res = presponseRecorder.socketResponse();
    S.agentMemoryApi.handleContext(req, res);
    req.send();
    await res.ended;
    assert.equal(res.status, 200);
  });
  assert.equal(calls.length, 1);
});

test('API: the context route answers a trusted identity and records selection then delivery through recordSessionDiagnostic alone', async () => {
  const rows = [];
  // PRODUCTION SHAPE: server init supplies ONLY recordSessionDiagnostic — no recordDelivery. The
  // delivered/failed outcome must still reach a sink, and no private text may reach it.
  S.agentMemoryApi.configure({
    clock: presponseRecorder.fakeClock(),
    monotonicNow: monotonicSequence([3000, 3009]),
    getSession: (id) => (id === 'sess-1' ? presponseRecorder.claudeSession() : null),
    findLiveSessionByAnyId: () => null,
    getRepositoryIdentity: () => '/repo/ctm',
    recordSessionDiagnostic: (id, kind, details) => rows.push({ id, kind, details }),
    recall: ({ query }) => ({ status: 'ok', prompt_context: `recalled for: ${query}`, included_ids: ['m1'] }),
  });
  const prompt = 'SECRET-PROMPT-BYTES';
  const result = await presponseRecorder.withRuntimeToken('tok', async () => {
    const req = presponseRecorder.jsonRequest({ ctm_session_id: 'sess-1', provider_session_id: 'prov-1', process_generation: 7, client: 'claude', prompt }, S.bearer('tok'));
    const res = presponseRecorder.socketResponse();
    S.agentMemoryApi.handleContext(req, res);
    req.send();
    await res.ended;
    return { status: res.status, body: JSON.parse(res.body), res };
  });
  assert.equal(result.status, 200);
  assert.equal(result.body.ok, true);
  assert.equal(result.body.status, 'ok');
  assert.equal(result.body.context, `recalled for: ${prompt}`);
  assert.deepEqual(result.body.included_ids, ['m1']);
  assert.equal(typeof result.body.receipt_id, 'string');
  // The attempt lane rides the SAME sink, so a delivery assertion filters to its own kind.
  // The delivery verdicts themselves are UNCHANGED — one `selected` beside one content-free attempt.
  const deliveryRows = rows.filter((row) => row.kind === S.agentMemoryApi.DELIVERY_DIAGNOSTIC);
  assert.deepEqual(deliveryRows, [{
    id: 'sess-1',
    kind: S.agentMemoryApi.DELIVERY_DIAGNOSTIC,
    details: { outcome: 'selected', receipt_id: result.body.receipt_id, included: 1, carrier_stage: 'selected' },
  }], 'the selection is recorded before the response is handed off');
  const attemptRows = rows.filter((row) => row.kind === S.agentMemoryApi.ATTEMPT_DIAGNOSTIC);
  assert.equal(attemptRows.length, 1, 'and exactly one attempt is recorded for the same invocation');
  assert.equal(attemptRows[0].id, 'sess-1');
  assert.deepEqual(attemptRows[0].details, {
    status: 'ok', reason: null, client: 'claude', included: 1,
    receipt_id: result.body.receipt_id, elapsed_ms: 9, observation: null, backend_codes: [],
  });
  // The elapsed time comes from the INJECTED monotonic source (no real timing), and
  // the observation is carried through as null when the backend reported none.
  assert.ok(Number.isSafeInteger(attemptRows[0].details.elapsed_ms)
    && attemptRows[0].details.elapsed_ms >= 0
    && attemptRows[0].details.elapsed_ms <= 900000, 'elapsed_ms is a bounded monotonic integer');
  assert.equal(attemptRows[0].details.observation, null);
  assert.equal(JSON.stringify(rows).includes(prompt), false, 'the query is never written into a diagnostic');
  assert.equal(JSON.stringify(rows).includes('recalled for'), false, 'nor is the recalled text');

  // The response's own `finish` is the terminal observation — exactly one, and only after hand-off.
  result.res.emit('finish');
  result.res.emit('close');
  result.res.emit('error');
  const outcomes = rows.filter((row) => row.kind === S.agentMemoryApi.DELIVERY_DIAGNOSTIC).map((row) => row.details.outcome);
  assert.deepEqual(outcomes, ['selected', 'delivered'], 'one selected and one terminal event, no "used"');
  // The direct `finish` supplies `http_finish`; a later close/error adds no stage.
  assert.deepEqual(rows.filter((row) => row.kind === S.agentMemoryApi.DELIVERY_DIAGNOSTIC).map((row) => row.details.carrier_stage),
    ['selected', 'http_finish'], 'finish then close/error stays delivered/http_finish exactly once');
  assert.equal(rows.filter((row) => row.kind === S.agentMemoryApi.DELIVERY_DIAGNOSTIC)[1].details.receipt_id, result.body.receipt_id);
  assert.equal(rows.filter((row) => row.kind === S.agentMemoryApi.ATTEMPT_DIAGNOSTIC).length, 1, 'still exactly one attempt for the turn');
});
// ── the attempt lane ─────────────
// The ATTEMPT lane: ONE content-free, result-level record per identity-verified broker invocation.
// These drive the broker directly with an injected sink, so "which session was named" and "how many
// records" are asserted without any API/ingress layer in between.

// The closed envelope the sink may carry: no query, no context text, no source ids, no provider
// session/token, no repository path and no exception text — just bounded codes and counts.
// Schema 2 adds the monotonic elapsed time, the bounded backend observation and the bounded
// backend reason codes.
const ATTEMPT_KEYS = ['backend_codes', 'client', 'elapsed_ms', 'included', 'observation', 'reason', 'receipt_id', 'session_id', 'status'];

// A deterministic MONOTONIC elapsed source for a broker under test — one prepare
// reports exactly (last - first) ms, with no real timing and no wall-clock reading.
function monotonicSequence(values) {
  let index = 0;
  return () => {
    const value = index < values.length ? values[index] : values[values.length - 1];
    index += 1;
    return value;
  };
}

function assertAttemptShape(record, name) {
  assert.deepEqual(Object.keys(record).sort(), ATTEMPT_KEYS, `${name}: the record is a closed envelope`);
  assert.ok(['ok', 'empty', 'degraded', 'refused'].includes(record.status), `${name}: status is one of the four results`);
  assert.equal(typeof record.session_id, 'string', name);
  assert.equal(typeof record.client, 'string', name);
  assert.ok(Number.isSafeInteger(record.included) && record.included >= 0, name);
  assert.ok(record.receipt_id === null || typeof record.receipt_id === 'string', name);
  // Monotonic milliseconds (null when unknown), capped at 15 minutes; a bounded observation
  // object or null; and a bounded list of closed-vocabulary backend reason codes.
  assert.ok(record.elapsed_ms === null
    || (Number.isSafeInteger(record.elapsed_ms) && record.elapsed_ms >= 0 && record.elapsed_ms <= 900000),
  `${name}: elapsed_ms is null or a bounded monotonic integer`);
  assert.ok(record.observation === null || (typeof record.observation === 'object' && !Array.isArray(record.observation)), name);
  assert.ok(Array.isArray(record.backend_codes) && record.backend_codes.every((code) => typeof code === 'string'), name);
}

test('broker: exactly one content-free attempt per identity-verified invocation for ok, empty, degraded and refused', async () => {
  // OK — one attempt beside the unchanged single `selected` delivery observation.
  const okAttempts = [];
  const okDeliveries = [];
  const okBroker = S.brokerModule.createAgentMemoryBroker({
    clock: presponseRecorder.fakeClock(),
    monotonicNow: monotonicSequence([1000, 1012]),
    resolveSession: async () => presponseRecorder.identity(),
    recordDelivery: (record) => okDeliveries.push(record),
    recordAttempt: (record) => okAttempts.push(record),
    recall: () => ({ status: 'ok', prompt_context: 'PRIVATE-CONTEXT', included_ids: ['m1', 'm2'] }),
  });
  const ok = await okBroker.prepare(presponseRecorder.claim());
  assert.equal(ok.status, 'ok');
  assert.equal(okAttempts.length, 1, 'exactly one attempt for one invocation');
  assertAttemptShape(okAttempts[0], 'ok');
  assert.deepEqual(okAttempts[0], {
    session_id: 'sess-1', status: 'ok', reason: null, client: 'claude', included: 2, receipt_id: ok.receipt_id,
    elapsed_ms: 12, observation: null, backend_codes: [],
  });
  assert.deepEqual(okDeliveries.map((d) => d.outcome), ['selected'], 'the delivery ledger is unchanged');

  // EMPTY recall payload — still one attempt, and still zero delivery observations.
  const emptyAttempts = [];
  const emptyDeliveries = [];
  const empty = await S.brokerModule.createAgentMemoryBroker({
    clock: presponseRecorder.fakeClock(),
    monotonicNow: monotonicSequence([5000, 5000]),
    resolveSession: async () => presponseRecorder.identity(),
    recordDelivery: (record) => emptyDeliveries.push(record),
    recordAttempt: (record) => emptyAttempts.push(record),
    recall: () => ({ status: 'empty' }),
  }).prepare(presponseRecorder.claim());
  assert.equal(empty.status, 'empty');
  assert.deepEqual(emptyAttempts, [{
    session_id: 'sess-1', status: 'empty', reason: null, client: 'claude', included: 0, receipt_id: null,
    elapsed_ms: 0, observation: null, backend_codes: [],
  }], 'a healthy empty result is observed as empty');
  assert.deepEqual(emptyDeliveries, [], 'empty selects nothing, so nothing is delivered');

  // EMPTY TURN (no retrieval at all) — the invocation is still observed exactly once.
  const turnAttempts = [];
  const turnCalls = [];
  await S.brokerModule.createAgentMemoryBroker({
    clock: presponseRecorder.fakeClock(),
    resolveSession: async () => presponseRecorder.identity(),
    recordAttempt: (record) => turnAttempts.push(record),
    recall: (input) => { turnCalls.push(input); return { status: 'ok', prompt_context: 'c', included_ids: [] }; },
  }).prepare(presponseRecorder.claim({ prompt: '   ' }));
  assert.deepEqual(turnAttempts.map((a) => [a.status, a.reason, a.included]), [['empty', null, 0]]);
  assert.deepEqual(turnCalls, [], 'an empty turn never reaches retrieval');

  // DEGRADED (backend failures) — malformed, oversize, transport and tool errors are typed reasons.
  const degradedCases = [
    ['malformed', null, 'malformed'],
    ['oversize', { status: 'ok', prompt_context: 'x'.repeat(S.brokerModule.MAX_CONTEXT_CHARS + 1), included_ids: [] }, 'oversize'],
    ['recall_degraded', { status: 'degraded' }, 'recall_degraded'],
  ];
  for (const [name, payload, reason] of degradedCases) {
    const attempts = [];
    const result = await S.brokerModule.createAgentMemoryBroker({
      clock: presponseRecorder.fakeClock(),
      resolveSession: async () => presponseRecorder.identity(),
      recordAttempt: (record) => attempts.push(record),
      recall: () => payload,
    }).prepare(presponseRecorder.claim());
    assert.equal(result.status, 'degraded', name);
    assert.deepEqual(attempts.map((a) => [a.status, a.reason]), [['degraded', reason]], name);
    assert.equal(attempts[0].receipt_id, null, name);
  }

  // REFUSED after the await — the ORIGINAL verified identity is named, never a raw claimant field.
  const raceAttempts = [];
  let reads = 0;
  const raced = await S.brokerModule.createAgentMemoryBroker({
    clock: presponseRecorder.fakeClock(),
    monotonicNow: monotonicSequence([4000, 4000]),
    resolveSession: () => { reads += 1; return reads <= 1 ? presponseRecorder.identity() : null; },
    recordAttempt: (record) => raceAttempts.push(record),
    recall: () => ({ status: 'ok', prompt_context: 'STALE', included_ids: ['m1'] }),
  }).prepare(presponseRecorder.claim({ provider_session_id: 'prov-1' }));
  assert.equal(raced.status, 'refused');
  assert.equal(raced.reason, 'identity_changed');
  assert.deepEqual(raceAttempts, [{
    session_id: 'sess-1', status: 'refused', reason: 'identity_changed', client: 'claude', included: 0, receipt_id: null,
    elapsed_ms: 0, observation: null, backend_codes: [],
  }], 'the race is recorded against the session the resolver actually proved');
});

test('broker: a claim the resolver never proved writes NO claimant-nominated event', async () => {
  const attempts = [];
  const deliveries = [];
  const recorded = (record) => { attempts.push(record); };
  const unresolvable = async () => null;

  // A malformed claim never even reaches the resolver.
  const invalid = await S.brokerModule.createAgentMemoryBroker({
    clock: presponseRecorder.fakeClock(),
    resolveSession: async () => presponseRecorder.identity(),
    recordAttempt: recorded,
    recall: () => ({ status: 'ok', prompt_context: 'PRIVATE', included_ids: [] }),
  }).prepare(presponseRecorder.claim({ ctm_session_id: 'CLAIMED-SESSION' , client: undefined }));
  assert.equal(invalid.reason, 'invalid_identity');

  // An unresolved identity, an unprovable generation, and a claim the identity disagrees with.
  for (const [name, resolver, overrides] of [
    ['unknown session', unresolvable, {}],
    ['generation unknown at the source', async () => presponseRecorder.identity({ process_generation: null }), {}],
    ['another session claimed', async () => presponseRecorder.identity(), { ctm_session_id: 'CLAIMED-SESSION' }],
    ['another client claimed', async () => presponseRecorder.identity(), { client: 'codex' }],
  ]) {
    const result = await S.brokerModule.createAgentMemoryBroker({
      clock: presponseRecorder.fakeClock(),
      resolveSession: resolver,
      recordAttempt: recorded,
      recordDelivery: (record) => deliveries.push(record),
      recall: () => ({ status: 'ok', prompt_context: 'PRIVATE', included_ids: [] }),
    }).prepare(presponseRecorder.claim(overrides));
    assert.equal(result.status, 'refused', name);
  }
  assert.deepEqual(attempts, [], 'no unproved claim can nominate a session for a diagnostic write');
  assert.deepEqual(deliveries, [], 'and none of them selects a receipt either');
});

test('broker: one attempt per invocation even when the recall is deduplicated or the deadline fires', async () => {
  // DEDUP: two concurrent identical turns share ONE backend call, but each invocation is observed once.
  const dedupAttempts = [];
  const calls = [];
  let releaseRecall = null;
  const dedupBroker = S.brokerModule.createAgentMemoryBroker({
    clock: presponseRecorder.fakeClock(),
    resolveSession: async () => presponseRecorder.identity(),
    recordAttempt: (record) => dedupAttempts.push(record),
    recall: (input) => new Promise((resolve) => {
      calls.push(input.query);
      releaseRecall = () => resolve({ status: 'ok', prompt_context: 'c', included_ids: [] });
    }),
  });
  const first = dedupBroker.prepare(presponseRecorder.claim({ prompt: 'same' }));
  const second = dedupBroker.prepare(presponseRecorder.claim({ prompt: 'same' }));
  await S.flush();
  assert.equal(calls.length, 1, 'the identical pair shares one backend recall');
  releaseRecall();
  const [a, b] = await Promise.all([first, second]);
  assert.equal(a.status, 'ok');
  assert.equal(b.status, 'ok');
  assert.equal(dedupAttempts.length, 2, 'one attempt per PREPARE invocation, not per backend hop');

  // DEADLINE: a backend that ignores its AbortSignal still yields one typed attempt per invocation.
  const clock = presponseRecorder.fakeClock();
  const deadlineAttempts = [];
  const deadlineBroker = S.brokerModule.createAgentMemoryBroker({
    clock,
    deadlineMs: 1000,
    resolveSession: async () => presponseRecorder.identity(),
    recordAttempt: (record) => deadlineAttempts.push(record),
    recall: () => new Promise(() => {}),
  });
  const pending = deadlineBroker.prepare(presponseRecorder.claim({ prompt: 'slow' }));
  await S.flush();
  assert.deepEqual(deadlineAttempts, [], 'nothing is observed while the invocation is still in flight');
  clock.advance(1000);
  const timedOut = await pending;
  assert.equal(timedOut.reason, 'deadline');
  assert.deepEqual(deadlineAttempts.map((r) => [r.status, r.reason]), [['degraded', 'deadline']]);
  assert.equal(clock.pending(), 0, 'the deadline timer is still cleaned up');

  // CAPACITY: the 129th distinct in-flight call degrades, and that degradation is observed once.
  const capacityAttempts = [];
  const releases = [];
  const capacityBroker = S.brokerModule.createAgentMemoryBroker({
    clock: presponseRecorder.fakeClock(),
    resolveSession: async () => presponseRecorder.identity(),
    recordAttempt: (record) => capacityAttempts.push(record),
    recall: () => new Promise((resolve) => { releases.push(() => resolve({ status: 'ok', prompt_context: 'c', included_ids: [] })); }),
  });
  const held = [];
  for (let i = 0; i < S.brokerModule.MAX_INFLIGHT; i += 1) held.push(capacityBroker.prepare(presponseRecorder.claim({ prompt: `q${i}` })));
  await S.flush();
  const overflow = await capacityBroker.prepare(presponseRecorder.claim({ prompt: 'overflow' }));
  assert.equal(overflow.reason, 'capacity');
  assert.deepEqual(capacityAttempts.map((r) => [r.status, r.reason]), [['degraded', 'capacity']],
    'only the settled invocation is observed so far; the held ones are still in flight');
  for (const release of releases) release();
  await Promise.all(held);
  await S.flush();
  assert.equal(capacityAttempts.length, S.brokerModule.MAX_INFLIGHT + 1, 'every invocation settles with exactly one attempt');
});

test('broker: a throwing or rejecting attempt sink reports a fixed reason and never fails or blocks the turn', async () => {
  const errors = [];
  const originalError = console.error;
  console.error = (...args) => { errors.push(args.map(String).join(' ')); };
  try {
    const throwing = S.brokerModule.createAgentMemoryBroker({
      clock: presponseRecorder.fakeClock(),
      resolveSession: async () => presponseRecorder.identity(),
      recordAttempt: () => { throw new Error('PRIVATE-SINK-ERROR-abc'); },
      recall: () => ({ status: 'ok', prompt_context: 'c', included_ids: [] }),
    });
    const ok = await throwing.prepare(presponseRecorder.claim());
    assert.equal(ok.status, 'ok', 'a synchronous sink failure cannot fail the turn');
    assert.equal(typeof ok.receipt_id, 'string', 'and cannot suppress the briefing');

    const rejecting = S.brokerModule.createAgentMemoryBroker({
      clock: presponseRecorder.fakeClock(),
      resolveSession: async () => presponseRecorder.identity(),
      recordAttempt: () => Promise.reject(new Error('PRIVATE-SINK-REJECTION-xyz')),
      recall: () => ({ status: 'ok', prompt_context: 'c', included_ids: [] }),
    });
    const alsoOk = await rejecting.prepare(presponseRecorder.claim({ prompt: 'second' }));
    assert.equal(alsoOk.status, 'ok', 'an async sink rejection cannot fail the turn either');
    for (const sink of [
      () => ({ then(_resolve, reject) { reject(new Error('PRIVATE-SINK-THENABLE')); } }),
      () => Object.defineProperty({}, 'then', { get() { throw new Error('PRIVATE-SINK-GETTER'); } }),
    ]) {
      const unusual = S.brokerModule.createAgentMemoryBroker({
        clock: presponseRecorder.fakeClock(),
        resolveSession: async () => presponseRecorder.identity(),
        recordAttempt: sink,
        recall: () => ({ status: 'ok', prompt_context: 'c', included_ids: [] }),
      });
      assert.equal((await unusual.prepare(presponseRecorder.claim())).status, 'ok',
        'a non-Promise thenable or failing then getter cannot fail the turn');
    }
    await S.flush();
    await S.flush();
  } finally {
    console.error = originalError;
  }
  assert.ok(errors.length >= 1, 'the failure is reported');
  assert.ok(errors.every((line) => line.includes('reason=attempt_sink_failed')), 'with the FIXED reason code');
  assert.equal(errors.some((line) => line.includes('PRIVATE-SINK')), false, 'and never the sink\'s own error text');
});

test('broker: the attempt sink never recurses into delivery, and no private field or string reaches any record', async () => {
  const attempts = [];
  const deliveries = [];
  const broker = S.brokerModule.createAgentMemoryBroker({
    clock: presponseRecorder.fakeClock(),
    resolveSession: async () => presponseRecorder.identity(),
    recordDelivery: (record) => deliveries.push(record),
    // A sink that would recurse if the broker re-entered delivery from the attempt path.
    recordAttempt: (record) => { attempts.push(record); },
    recall: () => ({ status: 'ok', prompt_context: 'PRIVATE-CONTEXT-BODY', included_ids: ['source-id-abc'] }),
  });
  const prompt = 'PRIVATE-PROMPT-TEXT /abs/private/path';
  await broker.prepare(presponseRecorder.claim({ prompt }));
  await broker.prepare(presponseRecorder.claim({ prompt: '' }));
  await broker.prepare(presponseRecorder.claim({ prompt: '   ' }));
  assert.equal(deliveries.length, 1, 'the attempt lane never writes a second delivery observation');
  assert.equal(attempts.length, 3, 'three invocations, three attempts');
  const serialized = JSON.stringify(attempts);
  for (const secret of ['PRIVATE-PROMPT-TEXT', 'PRIVATE-CONTEXT-BODY', '/abs/private/path', 'source-id-abc', 'prov-1', '/repo/ctm']) {
    assert.equal(serialized.includes(secret), false, `the attempt ring never carries ${secret}`);
  }
  for (const record of attempts) assertAttemptShape(record, 'envelope');

  // The retrieval budget is untouched by the new lane: the notice contract is exactly as before.
  assert.equal(S.brokerModule.REQUESTED_BUDGET, 1800);
  assert.equal(S.brokerModule.RECALL_REQUEST_BUDGET + S.brokerModule.NOTICE_WRAPPER_CHARS, S.brokerModule.REQUESTED_BUDGET);
});

// ── Bounded attempt diagnostics and the preserved observation ──────────────────────────────
test('the attempt envelope reports schema 4 and carries the backend observation', async () => {
  // It was raised to 4: the attempt STATUS
  // vocabulary now also admits `skipped` (a harness/machine turn the CTM turn gate did not recall).
  assert.equal(S.agentMemoryApi.ATTEMPT_SCHEMA_VERSION, 4, 'the loaded writer reports its real schema');
  const attempts = [];
  const broker = S.brokerModule.createAgentMemoryBroker({
    clock: presponseRecorder.fakeClock(),
    monotonicNow: monotonicSequence([2000, 2007]),
    resolveSession: async () => presponseRecorder.identity(),
    recordAttempt: (record) => attempts.push(record),
    // A DEGRADED domain answer with the observation attached: the reason evidence must survive
    // instead of collapsing to a bare `recall_degraded` with no counts.
    recall: () => ({
      status: 'degraded',
      prompt_context: '',
      included_ids: [],
      diagnostics: [{ code: 'candidate_window_exhausted', scan_limit: 50 }],
      observation: {
        selected: 0,
        scanned: 50,
        omitted: 50,
        scan_limit: 50,
        window_exhausted: true,
        omission_counts: { legacy_capture_unverified: 3, stale_evidence: 1 },
      },
    }),
  });
  const result = await broker.prepare(presponseRecorder.claim());
  assert.equal(result.status, 'degraded');
  assert.equal(result.reason, 'recall_degraded', 'the caller-facing reason is unchanged');
  assert.equal(attempts.length, 1);
  assertAttemptShape(attempts[0], 'degraded-with-observation');
  assert.deepEqual(attempts[0].observation, {
    selected: 0, scanned: 50, omitted: 50, scan_limit: 50, window_exhausted: true,
    omission_counts: { legacy_capture_unverified: 3, stale_evidence: 1 },
  });
  assert.equal(attempts[0].elapsed_ms, 7, 'the injected monotonic source supplies the elapsed time');
  assert.deepEqual(attempts[0].backend_codes, ['candidate_window_exhausted']);
  // The caller-facing result is EXACTLY the documented envelope: the internal observation/backend
  // lanes never leak outward, on this branch or any other.
  assert.deepEqual(Object.keys(result).sort(),
    ['context', 'included_ids', 'reason', 'receipt_id', 'status'], 'no internal lane leaks outward');

  // Every LATER refusal branch (shape/size/id checks) must keep the SAME already-sanitized
  // observation and backend_codes in the internal attempt record, and still emit only that same
  // five-key caller-facing envelope.
  const boundedObservation = {
    selected: 1, scanned: 2, omitted: 1, scan_limit: 50, window_exhausted: true,
    omission_counts: { stale_evidence: 1 },
  };
  const typedDiagnostics = [{ code: 'candidate_window_exhausted' }, { code: 'search_unavailable' }];
  const laterRefusals = [
    ['a non-string prompt_context', { status: 'ok', prompt_context: 7, included_ids: [] }, 'malformed'],
    ['oversized rendered text', { status: 'ok', prompt_context: 'x'.repeat(S.brokerModule.MAX_CONTEXT_CHARS + 1), included_ids: [] }, 'oversize'],
    ['an oversized ID list', { status: 'ok', prompt_context: 'c', included_ids: new Array(S.brokerModule.MAX_INCLUDED_IDS + 1).fill('m') }, 'oversize'],
    ['a bad ID', { status: 'ok', prompt_context: 'c', included_ids: ['m', 'i'.repeat(S.brokerModule.MAX_ID_CHARS + 1)] }, 'malformed'],
  ];
  for (const [name, payload, reason] of laterRefusals) {
    const seen = [];
    const rejectingBroker = S.brokerModule.createAgentMemoryBroker({
      clock: presponseRecorder.fakeClock(),
      monotonicNow: monotonicSequence([5000, 5000]),
      resolveSession: async () => presponseRecorder.identity(),
      recordAttempt: (record) => seen.push(record),
      recall: () => ({ ...payload, observation: boundedObservation, diagnostics: typedDiagnostics }),
    });
    const rejected = await rejectingBroker.prepare(presponseRecorder.claim());
    assert.equal(rejected.status, 'degraded', name);
    assert.equal(rejected.reason, reason, name);
    assert.deepEqual(Object.keys(rejected).sort(),
      ['context', 'included_ids', 'reason', 'receipt_id', 'status'], `${name}: no internal lane leaks outward`);
    assert.equal(seen.length, 1, name);
    assertAttemptShape(seen[0], name);
    assert.deepEqual(seen[0].observation, boundedObservation, `${name}: the bounded observation is retained`);
    assert.deepEqual(seen[0].backend_codes, ['candidate_window_exhausted', 'search_unavailable'],
      `${name}: the bounded backend codes are retained`);
  }
});

test('the observation is bounded by a CLOSED code allowlist — no arbitrary key can escape', () => {
  const api = S.agentMemoryApi;
  const bounded = api.boundedAttemptObservation({
    selected: 9999,
    scanned: 10 ** 9,
    omitted: 60,
    window_exhausted: 'yes',
    omission_counts: {
      legacy_capture_unverified: 3,
      // Every one of these is a plausible snake_case token or a real private key, and NOTHING here
      // may become a metric key: only the closed producer vocabulary survives.
      source_private: 2,
      'note-id-4f9a1c': 5,
      '/abs/private/path': 2,
      'has spaces': 1,
      uppercase: 7,
      private_note_marker: 4,
      session_private_marker: 6,
      provider_token_fixture: 8,
      source_notes: 1,
      source_priv: 1,
      private: 1,
      not_really_a_code: 9,
      stale_evidence: 'not-a-number',
      source_unavailable: 10 ** 6,
    },
  });
  assert.deepEqual(bounded, {
    selected: 10,
    scanned: 50,
    omitted: 50,
    // Only codes from the producer's own closed vocabulary (its 40-literal base plus the 3 shared
    // source-integrity codes) survive; each count is clamped and a non-numeric value is dropped (not
    // coerced).
    omission_counts: { legacy_capture_unverified: 3, source_private: 2, source_unavailable: 50 },
  });
  assert.equal('window_exhausted' in bounded, false, 'an invalid boolean is omitted, never defaulted false');
  assert.equal(JSON.stringify(bounded).includes('private_note_marker'), false);
  assert.equal(JSON.stringify(bounded).includes('provider_token_fixture'), false);
  assert.equal(api.boundedAttemptObservation(null), null);
  assert.equal(api.boundedAttemptObservation([1, 2, 3]), null);
  // HONEST UNKNOWN: nothing known (including a bare `{}`) is null, never an invented zero set.
  assert.equal(api.boundedAttemptObservation({}), null);
  assert.equal(api.boundedAttemptObservation({ unknown_field: 1, other: 'x' }), null);
  // A PARTIAL observation keeps ONLY the known-and-valid fields — an absent/invalid field is omitted,
  // never defaulted to 0/false; a real 0/false is preserved as measured.
  assert.deepEqual(api.boundedAttemptObservation({ selected: 0 }), { selected: 0 });
  assert.deepEqual(api.boundedAttemptObservation({ omitted: -4 }), null, 'a negative count is not known');
  assert.deepEqual(api.boundedAttemptObservation({ window_exhausted: false }), { window_exhausted: false });
  assert.deepEqual(api.boundedAttemptObservation({ window_exhausted: 'yes' }), null);
  assert.deepEqual(api.boundedAttemptObservation({ scan_limit: 0 }), { scan_limit: 0 });
  assert.equal(api.boundedAttemptObservation({ selected: '20' }), null, 'a string is not a known count');
  // elapsed_ms: null when unknown, 0 is a REAL zero, finite non-negative values clamp to 15 minutes.
  assert.equal(api.boundedAttemptElapsed(10 ** 12), 900000, 'elapsed_ms is capped at 15 minutes');
  assert.equal(api.boundedAttemptElapsed(0), 0, 'an actual zero is a known value');
  assert.equal(api.boundedAttemptElapsed(Number.NaN), null);
  assert.equal(api.boundedAttemptElapsed(-5), null);
  assert.equal(api.boundedAttemptElapsed('nonsense'), null);
  assert.equal(api.boundedAttemptElapsed(undefined), null);
});

// The ONE normalizer owner is the broker module, and it exposes the closed backend
// reason-code vocabulary beside the observation. An unknown code is dropped even when it looks like a
// plausible code, and only `code` is ever read from a diagnostic object.
test('the broker owns the closed observation/backend-code vocabulary', () => {
  const broker = S.brokerModule;
  // The producer's own vocabulary is a FIXED base of 40 literals; the union adds the three
  // shared source-integrity omission codes in, so the closed list is `40 + SOURCE_INTEGRITY_OMISSION_REASONS.length`.
  assert.equal(broker.OMISSION_CODES.length, 40 + SOURCE_INTEGRITY_OMISSION_REASONS.length,
    'the producer omission vocabulary is the fixed 40-literal base plus the shared source-integrity codes');
  for (const code of SOURCE_INTEGRITY_OMISSION_REASONS) {
    assert.ok(broker.OMISSION_CODES.includes(code), code);
  }
  // The producer codes UNIONED with the shared tool-layer reason vocabulary
  // (TOOL_RECALL_REASONS, twelve literals: `machine_turn`, `planner_declined`, `candidates_withheld`)…
  assert.equal(broker.BACKEND_DIAGNOSTIC_CODES.length, 20);
  // …and the cap stays DERIVED from the two closed lists (43 + 12), never hand-maintained.
  assert.equal(broker.MAX_BACKEND_CODES, broker.OMISSION_CODES.length + broker.BACKEND_DIAGNOSTIC_CODES.length);
  for (const code of TOOL_RECALL_REASONS) assert.ok(broker.BACKEND_DIAGNOSTIC_CODES.includes(code), code);
  assert.equal(broker.boundedObservation({}), null);
  assert.equal(broker.boundedObservation(null), null);
  assert.deepEqual(broker.boundedObservation({ scanned: 50, window_exhausted: true }), { scanned: 50, window_exhausted: true });
  // Adversarial wire payloads: a real private key, a regex-shaped marker and a note id all vanish.
  assert.deepEqual(broker.boundedBackendCodes([
    { code: 'search_unavailable' },
    { code: 'source_private' },
    { code: 'private_note_marker', note_id: 'note-abc', message: 'PRIVATE' },
    { code: 'provider_token_fixture' },
    { code: '' },
    'not-an-object',
    { code: 'search_unavailable' },
  ]), ['search_unavailable', 'source_private'], 'only closed-vocabulary codes survive, deduplicated');
  assert.deepEqual(broker.sanitizeBackendCodes(['candidate_window_exhausted', 'nope', 7, null]), ['candidate_window_exhausted']);
  // The cap is the vocabulary size: duplicates and padding cannot grow the list past 43 + 12 = 55.
  const padded = broker.sanitizeBackendCodes([...broker.OMISSION_CODES, ...broker.BACKEND_DIAGNOSTIC_CODES, 'omitted']);
  assert.equal(padded.length, broker.MAX_BACKEND_CODES);
  // The closed receipt-stage vocabulary is fixed, not merely "whatever the API passes".
  assert.deepEqual([...DELIVERY_CARRIER_STAGES], ['selected', 'http_finish', 'http_closed', 'http_error', 'pre_handoff_teardown', 'unobservable_handoff']);
});

// ── The TOOL LAYER's own content-free failure envelope
// (packages/agent/lib/agent-memory-tools.js#_failure) is a legitimate answer, not a malformed payload. ─────
test('broker: known tool-layer wrapper reasons survive; unknown ones can mint nothing', () => {
  const { normalizeRecallPayload } = S.brokerModule;
  assert.equal(TOOL_RECALL_REASONS.length, 12, 'the shared tool-layer vocabulary is twelve literals');
  for (const reason of TOOL_RECALL_REASONS) {
    const refused = normalizeRecallPayload({ status: 'refused', reason, prompt_context: 'LEAKED', included_ids: ['LEAKED'], observation: { scanned: 9999 } });
    assert.deepEqual([refused.status, refused.reason, refused.backend_codes, refused.context, refused.included_ids, refused.receipt_id],
      ['refused', reason, [reason], '', [], null], `${reason}: nothing was selected, and the reason is the evidence`);
    assert.deepEqual(refused.observation, { scanned: 50 }, `${reason}: re-bounded, never re-invented`);
    const degradedPayload = normalizeRecallPayload({ status: 'degraded', reason, diagnostics: [{ code: reason }, { code: 'search_unavailable' }] });
    assert.deepEqual([degradedPayload.status, degradedPayload.reason, degradedPayload.backend_codes],
      ['degraded', reason, [reason, 'search_unavailable']], `${reason}: deduplicated, reason first`);
  }
  for (const evil of ['PRIVATE-NOTE-MARKER provider_token_fixture /abs/private/path', 'http_503', 'caller_unresolved ', 7, null, {}]) {
    assert.deepEqual(normalizeRecallPayload({ status: 'refused', reason: evil }),
      { status: 'degraded', context: '', included_ids: [], receipt_id: null, reason: 'malformed', observation: null, backend_codes: [] }, JSON.stringify(evil));
    assert.deepEqual(normalizeRecallPayload({ status: 'degraded', reason: evil, diagnostics: [{ code: 'provider_token_fixture' }] }).backend_codes, [], JSON.stringify(evil));
  }
  for (const shape of [null, [], 'refused', { status: 'weird', reason: 'caller_unresolved' }]) assert.equal(normalizeRecallPayload(shape).reason, 'malformed');
});

test('broker/API: a refused tool wrapper mints NO receipt and records exactly ONE attempt', async () => {
  const deliveries = [];
  const attempts = [];
  const result = await S.brokerModule.createAgentMemoryBroker({
    clock: presponseRecorder.fakeClock(), monotonicNow: monotonicSequence([8000, 8004]),
    resolveSession: async () => presponseRecorder.identity(),
    recordDelivery: (record) => deliveries.push(record), recordAttempt: (record) => attempts.push(record),
    // The REAL packages/agent/lib/agent-memory-tools.js envelope for a caller that cannot be resolved.
    recall: () => ({ status: 'refused', reason: 'caller_unresolved', notes: [], prompt_context: '', included_ids: [], omitted_count: 0, sources: { count: 0, source_ids: [], stale: 0 }, diagnostics: [{ code: 'caller_unresolved' }] }),
  }).prepare(presponseRecorder.claim());
  assert.deepEqual(result, { status: 'refused', context: '', included_ids: [], receipt_id: null, reason: 'caller_unresolved' });
  assert.deepEqual(deliveries, [], 'a refusal selected nothing, so no delivery observation exists at all');
  assert.deepEqual(attempts.map((a) => [a.status, a.reason, a.receipt_id, a.backend_codes]), [['refused', 'caller_unresolved', null, ['caller_unresolved']]]);
});