'use strict';
// @test-inputs: ../../../bin/memda-mcp-stdio.js ../../../mcp-server.js ../../../bin/memda-mcp-stdio/ ../../../mcp-server/
const S = require('../state');
const pidentityRow = require('../parts/01-identity-row');
const test = require('node:test');
const assert = require('node:assert/strict');



// First test file for llm/worker-delegate-args.js (the identity tier). Prior
// coverage of resolveDelegateArgs lived only inside mcp-server.js's own
// integration tests; this file is the module's own unit coverage, plus the
// new identity-tier pass-through (identity_id, chosen.reason, offers) and
// the route_unavailable error shape delegateArgsError renders.




{ const __split_t = require('../../../llm/worker-delegate-args'); S.resolveDelegateArgs = __split_t.resolveDelegateArgs; S.isExactModelOnRoute = __split_t.isExactModelOnRoute; S.delegateArgsError = __split_t.delegateArgsError; S.routeThrottledError = __split_t.routeThrottledError; S.originReachabilityRefusal = __split_t.originReachabilityRefusal; }
{ const __split_t = require('../../../llm/worker-mcp-routing'); S.normalizeWorkerExecutionOptions = __split_t.normalizeWorkerExecutionOptions; S.attachDelegateCallerContext = __split_t.attachDelegateCallerContext; S.resolveDelegateParentAgentSessionId = __split_t.resolveDelegateParentAgentSessionId; }
{ const __split_t = require('../../helpers/delegate-decision'); S.withDecision = __split_t.withDecision; S.vendorChampion = __split_t.vendorChampion; S.tableListing = __split_t.tableListing; S.DEFAULT_PICKS = __split_t.DEFAULT_PICKS; }

// ─────────────────────────────────────────────────────────────────────────────
// Tool deadline and wait rules. The breaker's readiness probe is its OWN request, so
// no proxied tool is capped to the probe window any more -- the test below is the
// rewrite that used to pin the 1 s cap that killed a healthy retry. The two
// LAUNCH tools keep their 35 000 ms deadline, and RESUMABLE_WAIT_TOOLS names the two
// read-only long-polls that may be re-issued.
// The launch-tool `_meta` correlation keys still live below.
// ─────────────────────────────────────────────────────────────────────────────

test('no tool is capped as the breaker probe; every tool keeps its own deadline', () => {
  const { admittedToolTimeoutMs, LAUNCH_TOOLS, LAUNCH_TOOL_PROXY_TIMEOUT_MS, RESUMABLE_WAIT_TOOLS } = require('../../../llm/worker-mcp-routing');
  assert.deepEqual([...LAUNCH_TOOLS].sort(), ['memda_delegate_implementation', 'memda_resume_worker']);
  assert.equal(LAUNCH_TOOL_PROXY_TIMEOUT_MS, 35000, 'the daemon CTM deadline (30000) + 5000 of headroom');
  for (const launch of [...LAUNCH_TOOLS]) {
    assert.equal(admittedToolTimeoutMs(launch, 35000, 'probe', 1000), 35000, `${launch} keeps its full deadline as the probe`);
    assert.equal(admittedToolTimeoutMs(launch, 35000, 'normal', 1000), 35000, `${launch} is unchanged off the probe`);
  }
  // The breaker's readiness probe is its OWN request, so admission never shortens the
  // caller's message -- a probe-capped long-poll could never answer by construction.
  assert.equal(admittedToolTimeoutMs('ask_memda', 240000, 'probe', 1000), 240000, 'a non-launch tool is never capped to the probe window');
  assert.equal(admittedToolTimeoutMs('memda_worker_wait', 545000, 'probe', 1000), 545000, 'the worker wait keeps its full long-poll deadline');
  assert.equal(admittedToolTimeoutMs('memda_landing_wait', 545000, 'probe', 1000), 545000, 'the landing wait keeps its full long-poll deadline');
  for (const admission of ['normal', 'probe', 'admitted', undefined, null, '']) {
    assert.equal(admittedToolTimeoutMs('ask_memda', 240000, admission, 1000), 240000, `admission=${JSON.stringify(admission)}`);
  }
  // RESUMABLE_WAIT_TOOLS (defined here, re-issued by the proxy): the two read-only waits and their budget args.
  assert.deepEqual({ ...RESUMABLE_WAIT_TOOLS }, { memda_landing_wait: 'timeout_ms', memda_worker_wait: 'wait_ms' });
});

test('the stdio proxy table gives both launch tools the launch deadline (35000)', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const { LAUNCH_TOOL_PROXY_TIMEOUT_MS } = require('../../../llm/worker-mcp-routing');
  assert.equal(LAUNCH_TOOL_PROXY_TIMEOUT_MS, 35000);
  // The table is a frozen-file constant inside the stdio executable (it cannot be required
  // without starting the proxy), so the wiring is pinned at the source: each launch tool's
  // entry must be the shared constant, not a hand-copied literal.
  const source = require('../../helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(S.__dirname, '..', 'bin', 'memda-mcp-stdio.js')));
  for (const tool of ['memda_delegate_implementation', 'memda_resume_worker']) {
    assert.ok(source.includes(`${tool}: LAUNCH_TOOL_PROXY_TIMEOUT_MS`), `${tool} is in TOOL_PROXY_TIMEOUTS_MS at the launch deadline`);
  }
});

S.callerCall = (name, args = {}, meta) => ({
  jsonrpc: '2.0', id: 1, method: 'tools/call',
  params: { name, arguments: args, ...(meta === undefined ? {} : { _meta: meta }) },
});

test('callerToolUseIdFromMeta reads the Claude key first, then callId, and drops anything else', () => {
  const { callerToolUseIdFromMeta } = require('../../../llm/worker-mcp-routing');
  assert.equal(callerToolUseIdFromMeta({ 'claudecode/toolUseId': 'toolu_cc', callId: 'call-1' }), 'toolu_cc', 'the Claude key wins');
  assert.equal(callerToolUseIdFromMeta({ callId: 'call-1' }), 'call-1', 'Codex sends callId');
  assert.equal(callerToolUseIdFromMeta({ 'claudecode/toolUseId': 'toolu_only' }), 'toolu_only');
  assert.equal(callerToolUseIdFromMeta({ callId: 'y'.repeat(200) }).length, 200, '200 characters is still accepted');
  // Ignored values -- never truncated, never coerced, never a >200 value. The filter is
  // "a non-empty string of at most 200 characters"; the proxy does not trim (CTM's
  // validCallerToolUseId is the trimmer, so a whitespace-only id persists as null).
  for (const meta of [
    undefined, null, 'toolu', 7, [], {},
    { 'claudecode/toolUseId': '' }, { 'claudecode/toolUseId': 7 }, { 'claudecode/toolUseId': 'x'.repeat(201) },
    { callId: '' }, { callId: null }, { callId: 'x'.repeat(201) },
  ]) {
    assert.equal(callerToolUseIdFromMeta(meta), null, JSON.stringify(meta));
  }
  assert.equal(callerToolUseIdFromMeta({ 'claudecode/toolUseId': '   ' }), '   ', 'non-empty is not trimmed here -- CTM nulls it');
  // A 201-character Claude key is IGNORED (not truncated) and the next key still answers.
  assert.equal(callerToolUseIdFromMeta({ 'claudecode/toolUseId': 'x'.repeat(201), callId: 'call-2' }), 'call-2');
  assert.equal(callerToolUseIdFromMeta({ 'claudecode/toolUseId': 7, callId: 'call-2' }), 'call-2');
});

test('a launch gets the _meta call id (overriding a supplied one); non-launch tools never do', () => {
  const { attachDelegateCallerContext, LAUNCH_TOOLS } = require('../../../llm/worker-mcp-routing');
  assert.deepEqual([...LAUNCH_TOOLS].sort(), ['memda_delegate_implementation', 'memda_resume_worker']);

  for (const name of ['memda_delegate_implementation', 'memda_resume_worker']) {
    const injected = attachDelegateCallerContext(S.callerCall(name, {}, { 'claudecode/toolUseId': 'toolu_1' }), 'lead-thread');
    assert.equal(injected.params.arguments.caller_tool_use_id, 'toolu_1', name);
    assert.equal(injected.params.arguments.parent_agent_session_id, 'lead-thread', name);
    // The proxy's value always wins over a supplied one, exactly as parent_agent_session_id does.
    const forged = attachDelegateCallerContext(S.callerCall(name, { caller_tool_use_id: 'forged' }, { callId: 'call-9' }), 'lead-thread');
    assert.equal(forged.params.arguments.caller_tool_use_id, 'call-9', `${name}: the _meta value overrides`);
    // No usable _meta: arguments are left exactly as they are -- a supplied value survives.
    const supplied = attachDelegateCallerContext(S.callerCall(name, { caller_tool_use_id: 'supplied' }), 'lead-thread');
    assert.equal(supplied.params.arguments.caller_tool_use_id, 'supplied', `${name}: nothing from _meta leaves the supplied value`);
    const noMetaNoArg = attachDelegateCallerContext(S.callerCall(name, {}), 'lead-thread');
    assert.equal('caller_tool_use_id' in noMetaNoArg.params.arguments, false, `${name}: no _meta writes no key`);
  }

  // The other caller-context tools carry the lead identity and nothing else.
  for (const name of ['memda_worker_wait', 'memda_stop_worker']) {
    const other = attachDelegateCallerContext(S.callerCall(name, {}, { 'claudecode/toolUseId': 'toolu_2', callId: 'call-2' }), 'lead-thread');
    assert.equal(other.params.arguments.parent_agent_session_id, 'lead-thread', name);
    assert.equal('caller_tool_use_id' in other.params.arguments, false, `${name} is not a launch tool`);
  }

  // A batch injects per item (a launch item only) and never mutates the source.
  const batch = [
    S.callerCall('memda_delegate_implementation', {}, { callId: 'batch-1' }),
    S.callerCall('ask_memda', {}, { callId: 'batch-2' }),
  ];
  const attached = attachDelegateCallerContext(batch, 'lead-thread');
  assert.notEqual(attached, batch);
  assert.equal(attached[0].params.arguments.caller_tool_use_id, 'batch-1');
  assert.equal(attached[1], batch[1], 'a non-caller-context item is returned unchanged');
  assert.equal(batch[0].params.arguments.caller_tool_use_id, undefined, 'the source batch is untouched');
});

test('the daemon copies args.caller_tool_use_id into both launch calls (source pin)', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  // The daemon's tool handler needs an initialized brain DB (readLeadDelegatePrefs reads
  // delegate prefs) and a live CTM, so it is driven in the integration tier only
  // (tests-integration/mcp-server.test.js). The two forwarding sites are pinned here so a
  // refactor cannot silently drop the field between the proxy and CTM.
  const source = require('../../helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(S.__dirname, '..', 'mcp-server.js')));
  assert.ok(source.includes('{ caller_tool_use_id: args.caller_tool_use_id }'),
    'the delegate CTM body carries caller_tool_use_id when the proxy supplied a string');
  assert.ok(source.includes('callerToolUseId: args.caller_tool_use_id'),
    'the resume call carries args.caller_tool_use_id through to ctmContextClient.resumeWorker');
});

test('the daemon CTM client posts caller_tool_use_id for a resume and forwards a delegate body verbatim', async () => {
  const ctmContextClient = require('../../../memory/ctm-context-client');
  const savedFetch = global.fetch;
  const savedBase = process.env.CTM_API_BASE_URL;
  const savedToken = process.env.CTM_TOKEN;
  const requests = [];
  try {
    process.env.CTM_API_BASE_URL = 'http://memda-proxy.invalid';
    delete process.env.CTM_TOKEN;
    global.fetch = async (url, init) => {
      requests.push({ url, method: init && init.method, body: init && init.body ? JSON.parse(init.body) : undefined });
      return { ok: true, status: 202, statusText: 'Accepted', async text() { return JSON.stringify({ ok: true }); } };
    };
    ctmContextClient.resetApiState();

    await ctmContextClient.delegateWorker({ brief_path: '/tmp/b.md', caller_tool_use_id: 'toolu_delegate' }, { timeoutMs: 30000 });
    assert.equal(requests.length, 1);
    assert.match(requests[0].url, /\/api\/sessions\/delegate$/);
    assert.deepEqual(requests[0].body, { brief_path: '/tmp/b.md', caller_tool_use_id: 'toolu_delegate' });
    assert.equal(requests[0].body.caller_tool_use_id, 'toolu_delegate', 'delegateWorker passes the caller-built body through verbatim');

    await ctmContextClient.resumeWorker('w-1', 'keep going', { clientMessageId: 'cmid-1', parentAgentSessionId: 'lead', callerToolUseId: 'toolu_resume' });
    assert.deepEqual(requests[1].body, { text: 'keep going', clientMessageId: 'cmid-1', parent_agent_session_id: 'lead', caller_tool_use_id: 'toolu_resume' });
    // An absent value leaves the key out entirely (the daemon passes args.caller_tool_use_id straight through).
    await ctmContextClient.resumeWorker('w-1', 'keep going', { clientMessageId: 'cmid-2', parentAgentSessionId: 'lead' });
    assert.equal('caller_tool_use_id' in requests[2].body, false);
  } finally {
    global.fetch = savedFetch;
    ctmContextClient.resetApiState();
    for (const [key, value] of [['CTM_API_BASE_URL', savedBase], ['CTM_TOKEN', savedToken]]) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test('delegate caller context injects the stdio caller identity and OVERRIDES a supplied value', () => {
  const oldCodex = process.env.CODEX_THREAD_ID;
  const oldCtm = process.env.CTM_SESSION_ID;
  try {
    // The proxy-resolved id is what attachDelegateCallerContext consumes; the daemon-side
    // resolver itself never reads these (asserted in the dedicated test below).
    process.env.CODEX_THREAD_ID = 'codex-thread';
    process.env.CTM_SESSION_ID = 'ctm-session';
    const source = { jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'memda_delegate_implementation', arguments: { prompt: 'do work' } } };
    const injected = S.attachDelegateCallerContext(source, 'codex-thread');
    assert.notEqual(injected, source);
    assert.notEqual(injected.params, source.params);
    assert.notEqual(injected.params.arguments, source.params.arguments);
    assert.deepEqual(injected, { ...source, params: { ...source.params, arguments: { ...source.params.arguments, parent_agent_session_id: 'codex-thread' } } });
    assert.deepEqual(source.params.arguments, { prompt: 'do work' });
    // The proxy's env-resolved identity ALWAYS wins over a supplied value —
    // a worker can no longer claim a sibling lead's identity.
    const forged = { ...source, params: { ...source.params, arguments: { ...source.params.arguments, parent_agent_session_id: 'forged-lead' } } };
    assert.equal(S.attachDelegateCallerContext(forged, 'codex-thread').params.arguments.parent_agent_session_id, 'codex-thread');
    const blank = { ...source, params: { ...source.params, arguments: { ...source.params.arguments, parent_agent_session_id: '  ' } } };
    assert.equal(S.attachDelegateCallerContext(blank, 'codex-thread').params.arguments.parent_agent_session_id, 'codex-thread');
    const invalidExplicit = { ...source, params: { ...source.params, arguments: { parent_agent_session_id: 42 } } };
    assert.equal(S.attachDelegateCallerContext(invalidExplicit, 'codex-thread'), invalidExplicit);
  } finally {
    if (oldCodex === undefined) delete process.env.CODEX_THREAD_ID; else process.env.CODEX_THREAD_ID = oldCodex;
    if (oldCtm === undefined) delete process.env.CTM_SESSION_ID; else process.env.CTM_SESSION_ID = oldCtm;
  }
});

test('delegate caller context supports batches, unrelated tools, and marks an unresolved worker call as unidentified', () => {
  const oldCodex = process.env.CODEX_THREAD_ID;
  const oldCtm = process.env.CTM_SESSION_ID;
  const oldClaude = process.env.CLAUDECODE;
  const oldClaudeSession = process.env.CLAUDE_CODE_SESSION_ID;
  try {
    // No resolved proxied caller AND no external identity: clear every source the proxy reads.
    delete process.env.CODEX_THREAD_ID;
    delete process.env.CTM_SESSION_ID;
    delete process.env.CLAUDECODE;
    delete process.env.CLAUDE_CODE_SESSION_ID;
    // A supplied value survives ONLY when the proxy's env resolved nothing
    // (then CTM's caller_unresolved refusal answers downstream).
    assert.equal(S.resolveDelegateParentAgentSessionId(), '');
    // With no resolved caller and no external identity the four worker verbs are
    // COPIED with the explicit `external_lead_state: 'unidentified'` marker, so CTM reports
    // `external_identity_missing` instead of the generic blank-caller refusal. The source
    // message is never mutated.
    const call = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'memda_delegate_implementation', arguments: {} } };
    const marked = S.attachDelegateCallerContext(call, '');
    assert.notEqual(marked, call, 'the unresolved worker call comes back as a copy');
    assert.equal(marked.params.arguments.external_lead_state, 'unidentified');
    assert.equal(call.params.arguments.external_lead_state, undefined, 'the source arguments are untouched');
    // A supplied non-empty id keeps today's byte-identical pass-through (reference-equal).
    const supplied = { ...call, params: { ...call.params, arguments: { parent_agent_session_id: 'explicit' } } };
    assert.equal(S.attachDelegateCallerContext(supplied, ''), supplied);
    const other = { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'ask_memda', arguments: {} } };
    const batch = [call, other];
    const attached = S.attachDelegateCallerContext(batch, 'claude-session');
    assert.notEqual(attached, batch);
    assert.equal(attached[0].params.arguments.parent_agent_session_id, 'claude-session');
    assert.equal(attached[1], other);
    assert.equal(batch[0].params.arguments.parent_agent_session_id, undefined);
    // An unrelated (non-worker) tool is never marked: reference-equal, resolved caller or not.
    assert.equal(S.attachDelegateCallerContext(other, 'claude-session'), other);
    assert.equal(S.attachDelegateCallerContext(other, ''), other);
  } finally {
    if (oldCodex === undefined) delete process.env.CODEX_THREAD_ID; else process.env.CODEX_THREAD_ID = oldCodex;
    if (oldCtm === undefined) delete process.env.CTM_SESSION_ID; else process.env.CTM_SESSION_ID = oldCtm;
    if (oldClaude === undefined) delete process.env.CLAUDECODE; else process.env.CLAUDECODE = oldClaude;
    if (oldClaudeSession === undefined) delete process.env.CLAUDE_CODE_SESSION_ID; else process.env.CLAUDE_CODE_SESSION_ID = oldClaudeSession;
  }
});

// Caller door: the DAEMON never substitutes its own env identity. Even with
// CODEX_THREAD_ID/CTM_SESSION_ID set in the daemon's env, no supplied value resolves to ''.
test('the daemon-side resolver never falls back to CODEX_THREAD_ID/CTM_SESSION_ID', () => {
  const oldCodex = process.env.CODEX_THREAD_ID;
  const oldCtm = process.env.CTM_SESSION_ID;
  try {
    process.env.CODEX_THREAD_ID = 'daemon-owned-thread';
    process.env.CTM_SESSION_ID = 'daemon-ctm-session';
    assert.equal(S.resolveDelegateParentAgentSessionId(), '', 'no supplied value resolves to empty, not the daemon env');
    assert.equal(S.resolveDelegateParentAgentSessionId(undefined, false), '');
    assert.equal(S.resolveDelegateParentAgentSessionId('   ', true), '', 'a blank explicit value is not the daemon env either');
    assert.equal(S.resolveDelegateParentAgentSessionId('  caller-thread-42  ', true), 'caller-thread-42', 'an explicit value is trimmed and honoured (bearer-gated at the HTTP door)');
    assert.throws(() => S.resolveDelegateParentAgentSessionId(42, true), /parent_agent_session_id must be a string/);
    assert.throws(() => S.resolveDelegateParentAgentSessionId('x'.repeat(161), true), /at most 160 characters/);
  } finally {
    if (oldCodex === undefined) delete process.env.CODEX_THREAD_ID; else process.env.CODEX_THREAD_ID = oldCodex;
    if (oldCtm === undefined) delete process.env.CTM_SESSION_ID; else process.env.CTM_SESSION_ID = oldCtm;
  }
});

// Lead-aware wait + caller door: the stdio proxy injects the caller into
// memda_worker_wait and memda_resume_worker too, and its identity always wins.
test('caller context also injects into memda_worker_wait and memda_resume_worker, overriding a supplied value', () => {
  const wait = { jsonrpc: '2.0', id: 21, method: 'tools/call', params: { name: 'memda_worker_wait', arguments: { wait_ms: 60000 } } };
  const resume = { jsonrpc: '2.0', id: 22, method: 'tools/call', params: { name: 'memda_resume_worker', arguments: { ctm_session_id: 'w-1', message: 'continue' } } };
  const injectedWait = S.attachDelegateCallerContext(wait, 'codex-thread');
  assert.equal(injectedWait.params.arguments.parent_agent_session_id, 'codex-thread');
  assert.deepEqual(wait.params.arguments, { wait_ms: 60000 }, 'the source is untouched');
  assert.equal(S.attachDelegateCallerContext(resume, 'codex-thread').params.arguments.parent_agent_session_id, 'codex-thread');

  // A supplied value is overridden, never preserved; invalid type passes through
  const explicit = { ...wait, params: { ...wait.params, arguments: { ...wait.params.arguments, parent_agent_session_id: 'explicit-lead' } } };
  assert.equal(S.attachDelegateCallerContext(explicit, 'codex-thread').params.arguments.parent_agent_session_id, 'codex-thread');
  const invalid = { ...wait, params: { ...wait.params, arguments: { ...wait.params.arguments, parent_agent_session_id: 42 } } };
  assert.equal(S.attachDelegateCallerContext(invalid, 'codex-thread'), invalid);
  // a missing arguments object on a wait call still injects (required: [] makes it legal)
  const noArgs = { jsonrpc: '2.0', id: 23, method: 'tools/call', params: { name: 'memda_worker_wait' } };
  assert.equal(S.attachDelegateCallerContext(noArgs, 'codex-thread').params.arguments.parent_agent_session_id, 'codex-thread');
});

// Caller door (bearer over HTTP): worker-mcp-routing.js owns the decision — the three
// caller-context tools need the bearer on the HTTP transport only; every other tool and
// every other transport pass.
test('callerContextAuthError: only the caller-context tools over HTTP without the bearer refuse', () => {
  const { callerContextAuthError, CALLER_CONTEXT_TOOLS } = require('../../../llm/worker-mcp-routing');
  // The three simple memory tools are bearer-gated over HTTP too —
  // their identity decides whose private notes are read and written.
  assert.deepEqual([...CALLER_CONTEXT_TOOLS].sort(), ['memda_delegate_implementation', 'memda_github_accounts', 'memda_github_read', 'memda_github_search', 'memda_memory_read', 'memda_memory_recall', 'memda_memory_record', 'memda_resume_worker', 'memda_stop_worker', 'memda_worker_wait']);
  const NEXT_STEP = 'This route needs the CTM runtime bearer; call it through the Memda MCP tools, not directly.';
  for (const name of [...CALLER_CONTEXT_TOOLS]) {
    const refused = callerContextAuthError(name, { transport: 'http', bearerOk: false });
    assert.deepEqual(refused, { code: -32001, message: 'caller_unauthenticated', data: { next_step: NEXT_STEP } }, name);
    assert.equal(callerContextAuthError(name, { transport: 'http', bearerOk: true }), null, `${name} passes with the bearer`);
    assert.equal(callerContextAuthError(name, { transport: 'stdio-embedded', bearerOk: false }), null, `${name} is not gated off the HTTP transport`);
  }
  for (const other of ['memda_memory_status', 'ask_memda', 'memda_list_worker_routes']) {
    assert.equal(callerContextAuthError(other, { transport: 'http', bearerOk: false }), null, `${other} needs no bearer`);
  }
  assert.equal(callerContextAuthError('memda_delegate_implementation', {}), null, 'no transport context means no gate');
});

// Credential exposure: the stdio proxy sends MEMDA_API_TOKEN as a bearer ONLY to a
// loopback daemon target. MEMDA_HOST can name a LAN host, and the token must never
// leave this machine in plaintext, so callerBearerHeader(hostname) gates on the exact request
// hostname — '127.0.0.1', '::1', '[::1]', 'localhost' (case-insensitive) — and on the token
// being set. An empty hostname is the proxy's own loopback default (MEMDA_HOST unset → 127.0.0.1).
test('callerBearerHeader sends the bearer only to a loopback hostname', () => {
  const { callerBearerHeader } = require('../../../llm/worker-mcp-routing');
  const savedToken = process.env.MEMDA_API_TOKEN;
  try {
    process.env.MEMDA_API_TOKEN = 'unit-bearer-token';
    for (const host of ['127.0.0.1', 'localhost', 'LocalHost', '::1', '[::1]']) {
      assert.deepEqual(callerBearerHeader(host), { Authorization: 'Bearer unit-bearer-token' }, `loopback host ${host} gets the bearer`);
    }
    // MEMDA_HOST unset → the proxy defaults to 127.0.0.1 before calling, and an empty
    // hostname means the same loopback default.
    assert.deepEqual(callerBearerHeader(''), { Authorization: 'Bearer unit-bearer-token' }, 'empty hostname is the loopback default');
    for (const host of ['10.0.0.5', 'box-a.test', '127.0.0.2', 'localhost.evil.com', 'my-127.0.0.1', '[0:0:0:0:0:0:0:1]']) {
      assert.deepEqual(callerBearerHeader(host), {}, `non-loopback host ${host} gets NO bearer — the token must not leave this machine`);
    }
    process.env.MEMDA_API_TOKEN = '';
    assert.deepEqual(callerBearerHeader('127.0.0.1'), {}, 'no token means no header, even for loopback');
  } finally {
    if (savedToken === undefined) delete process.env.MEMDA_API_TOKEN;
    else process.env.MEMDA_API_TOKEN = savedToken;
  }
});

// The stdio proxy refuses a caller-context call it cannot authenticate LOCALLY,
// with the true cause — a token-less loopback proxy says proxy_token_missing
// (the daemon's generic "call it through the MCP tools" text was false for a
// lead that WAS), a non-loopback daemon says non_loopback_daemon (it
// withholds the bearer by design).
test('proxyCallerDoorResponse refuses locally with the true cause and the exact next step', () => {
  const { proxyCallerDoorResponse, PROXY_NEXT_STEPS, proxyNextStep } = require('../../../llm/worker-mcp-routing');
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const delegateCall = { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'memda_delegate_implementation', arguments: {} } };
  const noHeaders = {};
  // A loopback refusal now names why the FILE path did not answer. Pin the data dir
  // (CTM_DATA_DIR first -- it wins in getDataDir -- then MEMDA_DATA_DIR) at a fresh empty temp dir
  // so no config.json exists and the cause is deterministically token_file_missing (set and restored
  // inside the test, never at module top level).
  const savedDataDir = process.env.MEMDA_DATA_DIR;
  const savedCtmDataDir = process.env.CTM_DATA_DIR;
  const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-proxy-door-'));
  process.env.MEMDA_DATA_DIR = tmpDataDir;
  delete process.env.CTM_DATA_DIR;
  try {
    // Proceed cases: a header present, or a non-caller-context tool without one.
    assert.equal(proxyCallerDoorResponse(delegateCall, { Authorization: 'Bearer t' }, '127.0.0.1'), null,
      'an Authorization header means the daemon door decides, not the proxy');
    assert.equal(proxyCallerDoorResponse(
      { jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'memda_memory_status', arguments: {} } },
      noHeaders, '127.0.0.1'), null,
    'a non-caller-context tool passes without a header');

    // token_file_missing: a loopback target (all spellings incl. the empty default) with no
    // MEMDA_API_TOKEN in env and no config.json on disk.
    for (const host of ['127.0.0.1', '', 'localhost']) {
      const refused = proxyCallerDoorResponse(delegateCall, noHeaders, host);
      assert.ok(refused, `loopback host ${JSON.stringify(host)} must refuse`);
      assert.equal(refused.status, 200);
      assert.equal(refused.response.jsonrpc, '2.0');
      assert.equal(refused.response.id, 7, 'a single message keeps its own id');
      assert.deepEqual(Object.keys(refused.response), ['jsonrpc', 'id', 'error']);
      assert.equal(refused.response.error.code, -32001);
      assert.equal(refused.response.error.message, 'caller_unauthenticated');
      assert.equal(refused.response.error.data.cause, 'token_file_missing');
      assert.equal(refused.response.error.data.next_step, proxyNextStep('token_file_missing'));
      assert.ok(refused.response.error.data.next_step.includes(tmpDataDir),
        'the next step names the real data dir it looked in');
    }

    // non_loopback_daemon: a LAN target withholds the bearer by design.
    const lan = proxyCallerDoorResponse(delegateCall, noHeaders, '192.168.1.20');
    assert.equal(lan.response.error.data.cause, 'non_loopback_daemon');
    assert.equal(lan.response.error.data.next_step, PROXY_NEXT_STEPS.non_loopback_daemon);

    // A single message with no id at all answers id:null (mirrors callerDoorResponse).
    const noId = proxyCallerDoorResponse(
      { jsonrpc: '2.0', method: 'tools/call', params: { name: 'memda_worker_wait', arguments: {} } },
      noHeaders, '127.0.0.1');
    assert.equal(noId.response.id, null, 'an absent id stays null');

    // A batch with one caller-context item answers ONE response with id:null.
    const batch = proxyCallerDoorResponse([
      { jsonrpc: '2.0', id: 31, method: 'tools/call', params: { name: 'memda_memory_status', arguments: {} } },
      { jsonrpc: '2.0', id: 32, method: 'tools/call', params: { name: 'memda_resume_worker', arguments: {} } },
    ], noHeaders, '127.0.0.1');
    assert.ok(batch, 'a batch with one caller-context item refuses');
    assert.equal(batch.response.id, null, 'a batch answers id:null (refused before per-item dispatch)');
    assert.equal(batch.response.error.data.cause, 'token_file_missing');

    // A batch with no caller-context item passes.
    assert.equal(proxyCallerDoorResponse([
      { jsonrpc: '2.0', id: 41, method: 'tools/call', params: { name: 'memda_memory_status', arguments: {} } },
      { jsonrpc: '2.0', id: 42, method: 'tools/list', params: {} },
    ], noHeaders, '127.0.0.1'), null);
  } finally {
    if (savedDataDir === undefined) delete process.env.MEMDA_DATA_DIR; else process.env.MEMDA_DATA_DIR = savedDataDir;
    if (savedCtmDataDir === undefined) delete process.env.CTM_DATA_DIR; else process.env.CTM_DATA_DIR = savedCtmDataDir;
    fs.rmSync(tmpDataDir, { recursive: true, force: true });
  }
});

test('callerBearerStatus reports presence/source, never any value', () => {
  const { callerBearerStatus } = require('../../../llm/worker-mcp-routing');
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const savedToken = process.env.MEMDA_API_TOKEN;
  const savedCodex = process.env.CODEX_THREAD_ID;
  const savedCtm = process.env.CTM_SESSION_ID;
  // Pin the data dir (CTM_DATA_DIR wins in getDataDir, then MEMDA_DATA_DIR) at a fresh
  // empty temp dir so the file source is deterministically 'none' (no config.json) -- otherwise
  // caller_bearer_source would depend on ambient disk state.
  const savedDataDir = process.env.MEMDA_DATA_DIR;
  const savedCtmDataDir = process.env.CTM_DATA_DIR;
  const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-bearer-status-'));
  process.env.MEMDA_DATA_DIR = tmpDataDir;
  delete process.env.CTM_DATA_DIR;
  try {
    delete process.env.CODEX_THREAD_ID;
    delete process.env.CTM_SESSION_ID;

    // Token present → 'present'/source 'env'; absent → 'absent'/source 'none'; neither id env → 'none'.
    process.env.MEMDA_API_TOKEN = 'ac1a-secret-token';
    process.env.CTM_SESSION_ID = 'ctm-lead-1';
    assert.deepEqual(callerBearerStatus('127.0.0.1'),
      { caller_bearer: 'present', caller_bearer_source: 'env', caller_id_source: 'CTM_SESSION_ID' });
    assert.ok(!JSON.stringify(callerBearerStatus('127.0.0.1')).includes('ac1a-secret-token'),
      'the status must never serialize the token value');
    delete process.env.MEMDA_API_TOKEN;
    assert.deepEqual(callerBearerStatus('127.0.0.1'),
      { caller_bearer: 'absent', caller_bearer_source: 'none', caller_id_source: 'CTM_SESSION_ID' });
    delete process.env.CTM_SESSION_ID;
    assert.deepEqual(callerBearerStatus('127.0.0.1'),
      { caller_bearer: 'absent', caller_bearer_source: 'none', caller_id_source: 'none' });

    // CODEX_THREAD_ID wins over CTM_SESSION_ID (the stale-in-resume order).
    process.env.CODEX_THREAD_ID = 'codex-thread-9';
    process.env.CTM_SESSION_ID = 'ctm-stale';
    assert.equal(callerBearerStatus('127.0.0.1').caller_id_source, 'CODEX_THREAD_ID');
    assert.ok(!JSON.stringify(callerBearerStatus('127.0.0.1')).includes('codex-thread-9'),
      'the status must never serialize the caller id value');

    // A non-loopback host withholds the bearer even when the token is set.
    process.env.MEMDA_API_TOKEN = 'ac1a-secret-token';
    assert.deepEqual(callerBearerStatus('192.168.1.20'),
      { caller_bearer: 'absent', caller_bearer_source: 'none', caller_id_source: 'CODEX_THREAD_ID' });
  } finally {
    for (const [key, saved] of [['MEMDA_API_TOKEN', savedToken], ['CODEX_THREAD_ID', savedCodex], ['CTM_SESSION_ID', savedCtm]]) {
      if (saved === undefined) delete process.env[key];
      else process.env[key] = saved;
    }
    if (savedDataDir === undefined) delete process.env.MEMDA_DATA_DIR; else process.env.MEMDA_DATA_DIR = savedDataDir;
    if (savedCtmDataDir === undefined) delete process.env.CTM_DATA_DIR; else process.env.CTM_DATA_DIR = savedCtmDataDir;
    fs.rmSync(tmpDataDir, { recursive: true, force: true });
  }
});

test('withCallerBearerStatus merges the transport fields into a memory_status response only', () => {
  const { withCallerBearerStatus } = require('../../../llm/worker-mcp-routing');
  const savedToken = process.env.MEMDA_API_TOKEN;
  const savedCodex = process.env.CODEX_THREAD_ID;
  const savedCtm = process.env.CTM_SESSION_ID;
  try {
    delete process.env.MEMDA_API_TOKEN;
    // This case is about the CTM_SESSION_ID fallback: a CODEX_THREAD_ID inherited from the phase
    // parent would win in production (the stale-in-resume order), so it is removed for the block.
    delete process.env.CODEX_THREAD_ID;
    process.env.CTM_SESSION_ID = 'status-lead';

    const statusMessage = { jsonrpc: '2.0', id: 51, method: 'tools/call', params: { name: 'memda_memory_status', arguments: {} } };
    const response = {
      jsonrpc: '2.0', id: 51,
      result: {
        structuredContent: { ok: true, transport: { stdio: true, daemon_port: 3457 } },
        content: [{ type: 'text', text: '{"ok":true,"transport":{"stdio":true}}' }],
      },
    };
    const merged = withCallerBearerStatus(statusMessage, response, '127.0.0.1');
    assert.notEqual(merged, response, 'the status response is rebuilt, never mutated in place');
    assert.equal(merged.result.structuredContent.transport.caller_bearer, 'absent');
    assert.equal(merged.result.structuredContent.transport.caller_id_source, 'CTM_SESSION_ID');
    assert.equal(merged.result.structuredContent.transport.daemon_port, 3457, 'the existing transport fields survive');
    const textParsed = JSON.parse(merged.result.content[0].text);
    assert.equal(textParsed.transport.caller_bearer, 'absent', 'the JSON text part carries the same merge');
    assert.equal(textParsed.transport.caller_id_source, 'CTM_SESSION_ID');
    assert.equal(textParsed.transport.stdio, true, 'the text part keeps its own transport fields');
    assert.equal(response.result.structuredContent.transport.caller_bearer, undefined, 'the source response is untouched');

    // Non-JSON text keeps its text; the structuredContent merge still happens.
    const proseResponse = {
      jsonrpc: '2.0', id: 52,
      result: { structuredContent: { ok: true }, content: [{ type: 'text', text: 'plain prose, not JSON' }] },
    };
    const proseMerged = withCallerBearerStatus(statusMessage, proseResponse, '127.0.0.1');
    assert.equal(proseMerged.result.content[0].text, 'plain prose, not JSON');
    assert.equal(proseMerged.result.structuredContent.transport.caller_bearer, 'absent');

    // Any other tool, a batch message, or a non-object structuredContent: same reference back.
    const otherMessage = { jsonrpc: '2.0', id: 53, method: 'tools/call', params: { name: 'ask_memda', arguments: {} } };
    assert.equal(withCallerBearerStatus(otherMessage, response, '127.0.0.1'), response,
      'a non-memory_status tool returns the response unchanged');
    const batchResponse = { jsonrpc: '2.0', id: 54, result: { structuredContent: {} } };
    assert.equal(withCallerBearerStatus([statusMessage], batchResponse, '127.0.0.1'), batchResponse,
      'a batch message is not rewritten (the proxy writes one response per batch)');
    const noStructured = { jsonrpc: '2.0', id: 55, result: { content: [] } };
    assert.equal(withCallerBearerStatus(statusMessage, noStructured, '127.0.0.1'), noStructured,
      'a response without a plain structuredContent object is returned unchanged');
    assert.equal(withCallerBearerStatus(statusMessage, null, '127.0.0.1'), null, 'a null response passes through');
  } finally {
    if (savedToken === undefined) delete process.env.MEMDA_API_TOKEN;
    else process.env.MEMDA_API_TOKEN = savedToken;
    if (savedCodex === undefined) delete process.env.CODEX_THREAD_ID;
    else process.env.CODEX_THREAD_ID = savedCodex;
    if (savedCtm === undefined) delete process.env.CTM_SESSION_ID;
    else process.env.CTM_SESSION_ID = savedCtm;
  }
});

S.listing = {
  default: { route: 'anthropic-oauth', model: 'claude-sonnet-5', agents: ['claude'] },
  routes: [
    { route: 'anthropic-oauth', model: 'claude-sonnet-5', models: ['claude-sonnet-5'], agents: ['claude'] },
    { route: 'zai-default', model: 'glm-5.2', models: ['glm-4.7', 'glm-5', 'glm-5.2'], agents: ['claude', 'codex'], type: 'zai' },
  ],
};

test('isExactModelOnRoute: true only when route is named and its models[] contains the exact id', () => {
  assert.equal(S.isExactModelOnRoute('glm-5.2', S.listing.routes, 'zai-default'), true);
  assert.equal(S.isExactModelOnRoute('glm-5.2', S.listing.routes, ''), false);
  assert.equal(S.isExactModelOnRoute('glm-5.2', S.listing.routes, undefined), false);
  assert.equal(S.isExactModelOnRoute('nope', S.listing.routes, 'zai-default'), false);
});

test('worker execution options normalize harness-only Codex without inferring the model', () => {
  assert.deepEqual(S.normalizeWorkerExecutionOptions({ harness: 'codex-cli' }), {
    agent: 'codex', harness: 'codex-cli', workerProfile: 'implementation',
  });
  assert.deepEqual(S.normalizeWorkerExecutionOptions({ agent: 'claude' }), {
    agent: 'claude', harness: 'claude-code', workerProfile: 'implementation',
  });
  assert.deepEqual(S.normalizeWorkerExecutionOptions({ agent: 'claude', worker_profile: 'legacy' }), {
    agent: 'claude', harness: 'claude-code', workerProfile: 'legacy',
  });
  assert.deepEqual(S.normalizeWorkerExecutionOptions({ agent: 'claude', harness: 'claude-code', worker_profile: 'implementation' }), {
    agent: 'claude', harness: 'claude-code', workerProfile: 'implementation',
  });
  // The read-only `review` profile is accepted and passes through unchanged.
  assert.deepEqual(S.normalizeWorkerExecutionOptions({ harness: 'codex-cli', worker_profile: 'review' }), {
    agent: 'codex', harness: 'codex-cli', workerProfile: 'review',
  });
});

test('worker execution options fail closed on conflicting or unsupported identity/profile', () => {
  assert.throws(
    () => S.normalizeWorkerExecutionOptions({ agent: 'claude', harness: 'codex-cli' }),
    (error) => JSON.parse(error.message).error === 'harness_conflict',
  );
  assert.throws(
    () => S.normalizeWorkerExecutionOptions({ harness: 'claude-code', worker_profile: 'research' }),
    (error) => JSON.parse(error.message).error === 'worker_profile_invalid',
  );
});

// A stored routed default that names the built-in route -- the "nothing named" tests below need a
// routed default to exercise the servability check (with nothing stored the vendor rung answers).
S.BUILT_IN_DEFAULT_PREF = { lane: 'routed', model: 'claude-sonnet-5', route_id: 'anthropic-oauth' };
S.nothingNamed = (args, lst) => S.resolveDelegateArgs(args, lst, undefined, undefined, { default: S.BUILT_IN_DEFAULT_PREF });

test('neither route nor model given and nothing stored -- the vendor default answers natively, no resolver call', () => {
  assert.deepEqual(S.resolveDelegateArgs({}, S.listing), S.withDecision({ ok: true, lane: 'native', model: 'sonnet', source: 'vendor' }));
  assert.deepEqual(S.resolveDelegateArgs({ agent: 'codex' }, S.listing), S.withDecision({ ok: true, lane: 'native', model: 'gpt-5.6-terra', source: 'vendor' }));
});

test('route + exact model on that route -- passes through unchanged (the ladder is still the champion)', () => {
  assert.deepEqual(S.resolveDelegateArgs({ route: 'zai-default', model: 'glm-5.2' }, S.listing), S.withDecision({ ok: true, route: 'zai-default', model: 'glm-5.2', lane: 'routed', source: 'explicit' }, { champion: S.vendorChampion('claude') }));
});

test('route given alone -- uses that route\'s own default model', () => {
  assert.deepEqual(S.resolveDelegateArgs({ route: 'zai-default' }, S.listing), S.withDecision({ ok: true, route: 'zai-default', model: 'glm-5.2', lane: 'routed', source: 'explicit' }, { champion: S.vendorChampion('claude') }));
});

test('model as an exact id, no route -- resolves through resolveWorkerModel', () => {
  const result = S.resolveDelegateArgs({ model: 'glm-5.2', agent: 'claude' }, S.listing);
  assert.deepEqual(result, S.withDecision({ ok: true, route: 'zai-default', model: 'glm-5.2', lane: 'routed', source: 'explicit' }, { champion: S.vendorChampion('claude') }));
});

test('unresolvable model phrase -- returns the resolver failure unchanged', () => {
  const result = S.resolveDelegateArgs({ model: 'totally-unknown-model-xyz' }, S.listing);
  assert.equal(result.ok, false);
  assert.equal(result.code, 'model_unknown');
});

S.identityRows = [
  pidentityRow.identityRow({
    registry_id: 'id-zai-default', identity_id: 'zai/glm-5.2', maker: 'zai', family: 'glm', version: '5.2', tier: '',
    display_name: 'GLM 5.2', provider_id: 'zai-default', provider_type: 'zai', model_id: 'glm-5.2',
    base_url: 'https://api.z.ai/v1', provider_name: 'Z.AI',
  }),
  pidentityRow.identityRow({
    registry_id: 'id-modal-1', identity_id: 'zai/glm-5.2', maker: 'zai', family: 'glm', version: '5.2', tier: '',
    display_name: 'GLM 5.2', provider_id: 'portkey-int-example-modal', provider_type: 'modal', model_id: 'glm5p2-fp8-eval',
    base_url: 'https://modal.com/x', provider_name: 'Modal tenant 1', variant: 'fp8',
  }),
];

S.identityCtx = {
  identityRows: S.identityRows,
  circuitFor: () => null,
  admissionFor: () => null,
  policyByMaker: {},
  prefs: {},
};

S.emptyListing = { default: { route: 'anthropic-oauth', model: 'claude-sonnet-5' }, routes: [] };

test('identity: model phrase resolved through the identity tier carries identity_id/chosen/offers', () => {
  const result = S.resolveDelegateArgs({ model: 'glm 5.2', agent: 'codex' }, S.emptyListing, [], S.identityCtx);
  assert.equal(result.ok, true);
  assert.equal(result.route, 'zai-default');
  assert.equal(result.model, 'glm-5.2');
  assert.equal(result.identity_id, 'zai/glm-5.2');
  assert.equal(result.chosen.registry_id, 'id-zai-default');
  assert.deepEqual(result.offers.map((o) => o.route), ['portkey-int-example-modal']);
});

test('identity: an exact model/family/display_name match carries no identity fields', () => {
  const result = S.resolveDelegateArgs({ model: 'glm-5.2', agent: 'claude' }, S.listing, [], S.identityCtx);
  assert.equal(result.ok, true);
  assert.equal('identity_id' in result, false);
  // Every ok result now names its decision, so `chosen` exists -- but with no
  // identity-tier reason (no registry_id either): the decision sentence is the whole of it.
  assert.deepEqual(result.chosen, { reason: 'override: zai-default:glm-5.2' });
  assert.equal('offers' in result, false);
});

test('the route argument pins the identity tier; a phrase qualifier wins over the argument', () => {
  const g53 = (registry_id, provider_id) => pidentityRow.identityRow({
    registry_id, identity_id: 'zai/glm-5.3', maker: 'zai', family: 'glm', version: '5.3', tier: '',
    display_name: 'GLM 5.3', provider_id, provider_type: 'modal', model_id: 'glm-5-3',
    base_url: 'https://modal.example/v1', provider_name: 'modal', source: 'portkey',
  });
  const ctx = { ...S.identityCtx, identityRows: [g53('id-g53-a', 'portkey-int-example-owner-dev-modal'), g53('id-g53-b', 'portkey-int-example-team-test-modal')] };
  const l = {
    default: { route: 'anthropic-oauth', model: 'claude-sonnet-5' },
    routes: ['portkey-int-example-owner-dev-modal', 'portkey-int-example-team-test-modal'].map((route) => ({ route, model: 'glm-5-3', models: ['glm-5-3'], agents: ['claude'] })),
  };
  const byArg = S.resolveDelegateArgs({ model: 'glm 5.3', route: 'portkey-int-example-team-test-modal', agent: 'claude' }, l, [], ctx);
  assert.equal(byArg.ok, true);
  assert.equal(byArg.route, 'portkey-int-example-team-test-modal');
  // The identity tier's own reason is KEPT, moved into the parenthetical -- the
  // sentence starts with override/champion either way, and `pinned` is still readable.
  assert.equal(byArg.chosen.reason, 'override (pinned): portkey-int-example-team-test-modal:glm-5-3');
  const byPhrase = S.resolveDelegateArgs({ model: 'glm 5.3 on owner-dev-modal', route: 'portkey-int-example-team-test-modal', agent: 'claude' }, l, [], ctx);
  assert.equal(byPhrase.route, 'portkey-int-example-owner-dev-modal');
});

test('identity: route_unavailable -- every route for the named identity is excluded', () => {
  const openCircuitCtx = { ...S.identityCtx, circuitFor: (providerId) => (providerId === 'zai-default' ? { open: true, retry_after_ms: 3000 } : null) };
  const result = S.resolveDelegateArgs({ model: 'glm 5.2', agent: 'codex' }, S.emptyListing, [], openCircuitCtx);
  assert.equal(result.ok, false);
  assert.equal(result.code, 'route_unavailable');
  assert.equal(result.identity_id, 'zai/glm-5.2');
  assert.ok(Array.isArray(result.excluded));
  assert.ok(Array.isArray(result.offers));
});

test('delegateArgsError: route_unavailable renders identity_id/excluded/offers into the structured body', () => {
  const err = S.delegateArgsError('route_unavailable', {
    identity_id: 'zai/glm-5.2',
    excluded: [{ registry_id: 'id-zai-default', reason: 'circuit_open', retry_after_ms: 3000 }],
    offers: [{ route: 'portkey-int-example-modal', model: 'glm5p2-fp8-eval', variant: 'fp8', note: 'variant route, not chosen unless named' }],
  });
  const body = JSON.parse(err.message);
  assert.equal(body.error, 'route_unavailable');
  assert.equal(body.identity_id, 'zai/glm-5.2');
  assert.equal(body.excluded[0].reason, 'circuit_open');
  assert.equal(body.offers[0].route, 'portkey-int-example-modal');
  assert.match(body.detail, /route_unavailable|no healthy route/i);
});

test('delegateArgsError: model_ambiguous over identities uses the identity count/wording', () => {
  const err = S.delegateArgsError('model_ambiguous', {
    identities: [{ identity_id: 'alibaba/qwen-2.5', display_name: 'Qwen 2.5', route_count: 1 }, { identity_id: 'alibaba/qwen-3', display_name: 'Qwen 3', route_count: 1 }],
  });
  const body = JSON.parse(err.message);
  assert.equal(body.error, 'model_ambiguous');
  assert.equal(body.identities.length, 2);
  assert.match(body.detail, /2 identity/);
});

test('delegateArgsError: model_ambiguous over routes (legacy) keeps the route/model wording', () => {
  const err = S.delegateArgsError('model_ambiguous', { candidates: [{ route: 'a', model: 'x' }] });
  const body = JSON.parse(err.message);
  assert.match(body.detail, /1 route\/model/);
});

// mcp-server.js's
// memda_delegate_implementation catches a CTM route_throttled 503 and rethrows through
// routeThrottledError so the lead sees the hold fields (reason/retry_after_ms/until/...), not just
// the bare `<code>: <detail>` message the generic catch would otherwise render.
test('routeThrottledError: renders the seven hold fields verbatim', () => {
  const err = S.routeThrottledError({
    error: 'route_throttled', detail: 'route "anthropic-oauth" is held',
    reason: 'provider_retry_after', retry_after_ms: 12000, until: '2026-10-10T00:00:12.000Z',
    recent_throttles: 2, route: 'anthropic-oauth', inflight: 9,
  });
  const body = JSON.parse(err.message);
  assert.deepEqual(body, {
    error: 'route_throttled', detail: 'route "anthropic-oauth" is held',
    reason: 'provider_retry_after', retry_after_ms: 12000, until: '2026-10-10T00:00:12.000Z',
    recent_throttles: 2, route: 'anthropic-oauth',
  });
});

test('routeThrottledError: a quota hold keeps retry_after_ms and until as null, not coerced to 0', () => {
  const err = S.routeThrottledError({ reason: 'quota_held', retry_after_ms: null, until: null, recent_throttles: 0, route: 'r' });
  const body = JSON.parse(err.message);
  assert.equal(body.reason, 'quota_held');
  assert.equal(body.retry_after_ms, null);
  assert.equal(body.until, null);
  assert.ok(!('inflight' in body));
});

test('routeThrottledError: tolerates a missing/malformed body -- fails closed to safe defaults, never throws', () => {
  const err = S.routeThrottledError(undefined);
  const body = JSON.parse(err.message);
  assert.equal(body.error, 'route_throttled');
  assert.equal(body.retry_after_ms, null);
  assert.equal(body.recent_throttles, 0);
  assert.equal(body.reason, 'unknown');
  assert.equal(body.until, null);
  assert.equal(body.route, '');
});

test('delegateArgsError: model_unknown', () => {
  const err = S.delegateArgsError('model_unknown', { tried: ['route_id', 'model_id'] });
  const body = JSON.parse(err.message);
  assert.equal(body.error, 'model_unknown');
  assert.deepEqual(body.tried, ['route_id', 'model_id']);
});

// Identity follow-ups: the default is checked against the
// requested agent before anything launches; a default that cannot serve it fails early
// with routes that can, never a silent pick.
test('codex, nothing named, built-in default -- default_route_not_servable with eligible routes that all serve codex', () => {
  const result = S.nothingNamed({ agent: 'codex' }, S.listing);
  assert.equal(result.ok, false);
  assert.equal(result.code, 'default_route_not_servable');
  assert.equal(result.agent, 'codex');
  assert.deepEqual(result.default, { route: 'anthropic-oauth', model: 'claude-sonnet-5', agents: ['claude'] });
  assert.deepEqual(result.eligible.map((e) => [e.route, e.model, e.identity_id]), [['zai-default', '', null]]);
  assert.deepEqual(result.eligible[0].models, ['glm-4.7', 'glm-5', 'glm-5.2']);
  for (const e of result.eligible) {
    const row = S.listing.routes.find((r) => r.route === e.route);
    assert.ok(row.agents.includes('codex'), `${e.route} must serve codex`);
    assert.equal(typeof e.reason, 'string');
  }
});

test('claude, nothing named, same listing -- unchanged ok result', () => {
  assert.deepEqual(S.nothingNamed({ agent: 'claude' }, S.listing), S.withDecision({ ok: true, route: 'anthropic-oauth', model: 'claude-sonnet-5', lane: 'routed', source: 'default' }));
  assert.deepEqual(S.nothingNamed({}, S.listing), S.withDecision({ ok: true, route: 'anthropic-oauth', model: 'claude-sonnet-5', lane: 'routed', source: 'default' }));
});

test('a default route that serves both agents is used for both', () => {
  const both = {
    default: { route: 'zai-default', model: 'glm-5.2', agents: ['claude', 'codex'] },
    routes: S.listing.routes,
  };
  const zaiDefault = { default: { lane: 'routed', model: 'glm-5.2', route_id: 'zai-default' } };
  assert.deepEqual(S.resolveDelegateArgs({ agent: 'codex' }, both, undefined, undefined, zaiDefault), S.withDecision({ ok: true, route: 'zai-default', model: 'glm-5.2', lane: 'routed', source: 'default' }));
  assert.deepEqual(S.resolveDelegateArgs({ agent: 'claude' }, both, undefined, undefined, zaiDefault), S.withDecision({ ok: true, route: 'zai-default', model: 'glm-5.2', lane: 'routed', source: 'default' }));
});

test('default_route_not_servable: eligible is capped at 5, keeps listing order among equals, skips routes without a model or not routable, carries identity_id when the row has one', () => {
  const many = { default: S.listing.default, routes: [S.listing.routes[0]] };
  for (let i = 1; i <= 7; i += 1) {
    many.routes.push({ route: `r${i}`, model: `m${i}`, models: [`m${i}`], agents: ['codex'], identity_id: `maker/m${i}`, health: i === 1 ? 'open' : 'closed' });
  }
  many.routes.splice(1, 0, { route: 'no-models-key', model: 'nm', agents: ['codex'] }); // no `models` key: not eligible, must not throw
  many.routes.splice(1, 0, { route: 'no-model', model: '', models: [], agents: ['codex'] });
  many.routes.splice(1, 0, { route: 'unroutable', model: 'x', models: ['x'], agents: ['codex'], routable: false });
  const result = S.nothingNamed({ agent: 'codex' }, many);
  assert.equal(result.eligible.length, 5);
  assert.deepEqual(result.eligible.map((e) => e.route), ['r1', 'r2', 'r3', 'r4', 'r5']);
  assert.equal(result.eligible[0].identity_id, 'maker/m1');
  assert.equal(result.eligible[0].reason, 'serves codex; has a key; direct; no default model on this route');
});

test('one offer per route id (duplicate rows collapse), model is empty and models[] carries at most 3 ids', () => {
  const dup = { default: S.listing.default, routes: [S.listing.routes[0], pidentityRow.codexRow('a'), pidentityRow.codexRow('a'), pidentityRow.codexRow('b', { models: ['only'] })] };
  const { eligible } = S.nothingNamed({ agent: 'codex' }, dup);
  assert.deepEqual(eligible.map((e) => e.route), ['a', 'b']);
  assert.equal(eligible[0].model, '');
  assert.deepEqual(eligible[0].models, ['m1', 'm2', 'm3']);
  assert.deepEqual(eligible[1].models, ['only']);
  assert.match(eligible[0].reason, /no default model on this route/);
});

test('order is keyed direct, keyed gateway, keyless direct, keyless gateway, then route id; reason states why', () => {
  const rows = [
    pidentityRow.codexRow('a-keyless-gw', { has_credential: false, gateway: true }),
    pidentityRow.codexRow('b-keyless', { has_credential: false, gateway: false }),
    pidentityRow.codexRow('c-keyed-gw', { has_credential: true, gateway: true }),
    pidentityRow.codexRow('z-keyed', { has_credential: true, gateway: false }),
    pidentityRow.codexRow('d-keyed', { has_credential: true, gateway: false }),
  ];
  const { eligible } = S.nothingNamed({ agent: 'codex' }, { default: S.listing.default, routes: [S.listing.routes[0], ...rows] });
  assert.deepEqual(eligible.map((e) => e.route), ['d-keyed', 'z-keyed', 'c-keyed-gw', 'b-keyless', 'a-keyless-gw']);
  assert.equal(eligible[0].reason, 'serves codex; has a key; direct; no default model on this route');
  assert.equal(eligible[2].reason, 'serves codex; has a key; gateway; no default model on this route');
  assert.equal(eligible[3].reason, 'serves codex; no key; direct; no default model on this route');
});

test('the cap of 5 applies after ordering, so keyed routes displace keyless ones', () => {
  const rows = [];
  for (let i = 1; i <= 4; i += 1) rows.push(pidentityRow.codexRow(`k${i}`, { has_credential: false }));
  for (let i = 1; i <= 3; i += 1) rows.push(pidentityRow.codexRow(`z${i}`, { has_credential: true }));
  const { eligible } = S.nothingNamed({ agent: 'codex' }, { default: S.listing.default, routes: [S.listing.routes[0], ...rows] });
  assert.deepEqual(eligible.map((e) => e.route), ['z1', 'z2', 'z3', 'k1', 'k2']);
  for (const e of eligible) assert.ok(rows.find((r) => r.route === e.route).agents.includes('codex'));
});

test('default_route_not_servable: no route can serve the agent -- eligible is [] and the error is still returned', () => {
  const none = { default: S.listing.default, routes: [S.listing.routes[0]] };
  const result = S.nothingNamed({ agent: 'codex' }, none);
  assert.equal(result.ok, false);
  assert.equal(result.code, 'default_route_not_servable');
  assert.deepEqual(result.eligible, []);
});

test('delegateArgsError: default_route_not_servable renders agent/default/eligible', () => {
  const failed = S.nothingNamed({ agent: 'codex' }, S.listing);
  const body = JSON.parse(S.delegateArgsError(failed.code, failed).message);
  assert.equal(body.error, 'default_route_not_servable');
  assert.equal(body.agent, 'codex');
  assert.equal(body.default.route, 'anthropic-oauth');
  assert.equal(body.eligible.length, 1);
  assert.match(body.detail, /anthropic-oauth/);
});

test('briefRefusalError: relays code and missing[]/placeholders[] from the CTM body', () => {
  const { briefRefusalError } = require('../../../llm/worker-delegate-args');
  const err = briefRefusalError(Object.assign(new Error('x'), { code: 'brief_references_missing_paths', body: { detail: 'd', missing: ['a/b.js'] } }));
  assert.equal(err.code, 'brief_references_missing_paths');
  assert.deepEqual(err.missing, ['a/b.js']);
  assert.deepEqual(JSON.parse(err.message), { error: 'brief_references_missing_paths', detail: 'd', missing: ['a/b.js'] });
});

// The precedence-table fixtures (tableListing, SESSION_PICKS, DEFAULT_PICKS, VENDOR_MODEL) and the
// Truth table live in tests/helpers/delegate-decision.js and
// tests/worker-delegate-args-route-decision.test.js (the file-size freeze keeps this file from growing).

// The stored LADDER is
// keyed by the LEAD's agent (prefs.agent); the worker HARNESS stays args.agent. An OpenCode lead
// therefore reads default:opencode while still launching an ordinary claude-code/codex-cli worker,
// and a Claude/Codex lead is byte-identical to today's derivation from args.agent.
test('the ladder is keyed by the LEAD agent (prefs.agent) and the harness by the worker (args.agent)', () => {
  const opencodeRouted = { lane: 'routed', model: 'glm-5.2', route_id: 'zai-default' };
  const claudeNative = { lane: 'native', model: 'claude-default-native' };

  // The opencode row answers for an opencode lead even though the requested worker is claude...
  assert.deepEqual(
    S.resolveDelegateArgs({ agent: 'claude' }, S.tableListing, undefined, undefined, { agent: 'opencode', default: opencodeRouted }),
    S.withDecision({ ok: true, lane: 'routed', route: 'zai-default', model: 'glm-5.2', source: 'default' }));
  // ...and with nothing stored the opencode VENDOR rung is `inherit` -> a native answer for the
  // claude worker, launched nowhere.
  assert.deepEqual(
    S.resolveDelegateArgs({ agent: 'claude' }, S.tableListing, undefined, undefined, { agent: 'opencode' }),
    S.withDecision({ ok: true, lane: 'native', model: 'inherit', source: 'vendor' }, { champion: { route: '', model: '' } }));
  // It is the same fold a claude lead gets when the ladder is keyed on claude -- the agent changes
  // WHICH row is read, never how the row resolves.
  assert.deepEqual(
    S.resolveDelegateArgs({ agent: 'claude' }, S.tableListing, undefined, undefined, { agent: 'opencode', default: opencodeRouted }).model,
    S.resolveDelegateArgs({ agent: 'claude' }, S.tableListing, undefined, undefined, { agent: 'claude', default: opencodeRouted }).model);
  // A Claude/Codex lead is unchanged: prefs.agent equal to the derivation folds exactly as before.
  for (const agent of ['claude', 'codex']) {
    assert.deepEqual(
      S.resolveDelegateArgs({ agent }, S.tableListing, undefined, undefined, { agent, default: claudeNative }),
      S.resolveDelegateArgs({ agent }, S.tableListing, undefined, undefined, { default: claudeNative }), `${agent} with prefs.agent`);
  }
  // An absent or unrecognized prefs.agent keeps the historical derivation from args.agent.
  for (const bogus of [undefined, 'gemini', '', 'OPEncode']) {
    assert.deepEqual(
      S.resolveDelegateArgs({ agent: 'codex' }, S.tableListing, undefined, undefined, { agent: bogus, default: opencodeRouted }),
      S.withDecision({ ok: true, lane: 'routed', route: 'zai-default', model: 'glm-5.2', source: 'default' }, { champion: { route: 'zai-default', model: 'glm-5.2' } }), 'prefs.agent=' + JSON.stringify(bogus));
  }
});

// A DeepSeek Harness lead is a
// first-class delegating lead. Its ladder is keyed 'dsh' (so default:dsh / its session row are the
// rows it reads) while the worker HARNESS stays claude/codex, exactly as the OpenCode lead works.
test('a dsh lead folds default:dsh, and its stored routed pick launches an ordinary routed worker', () => {
  const dshRouted = { lane: 'routed', model: 'glm-5.2', route_id: 'zai-default' };
  // The dsh-keyed default row answers for a dsh lead, on the requested claude worker...
  assert.deepEqual(
    S.resolveDelegateArgs({ agent: 'claude' }, S.tableListing, undefined, undefined, { agent: 'dsh', default: dshRouted }),
    S.withDecision({ ok: true, lane: 'routed', route: 'zai-default', model: 'glm-5.2', source: 'default' }));
  // ...and on a codex worker too: the ladder's agent never changes the worker harness.
  assert.deepEqual(
    S.resolveDelegateArgs({ agent: 'codex' }, S.tableListing, undefined, undefined, { agent: 'dsh', default: dshRouted }),
    S.withDecision({ ok: true, lane: 'routed', route: 'zai-default', model: 'glm-5.2', source: 'default' }));
  // A dsh session row outranks the default, exactly as for every other lead.
  const dshSession = { lane: 'routed', model: 'glm-5.2', route_id: 'zai-default' };
  assert.equal(
    S.resolveDelegateArgs({ agent: 'claude' }, S.tableListing, undefined, undefined, { agent: 'dsh', session: dshSession, default: dshRouted }).source,
    'session');
});

// The native
// selection guard. A lead's native subagent configuration is PINNED AT ITS OWN LAUNCH (Codex role
// files, Claude SUBAGENT_MODEL[_FORCE]), so a saved pick that changed afterwards can resolve to a
// model the running process would silently override. These tests exercise the real module.
{ const __split_t = require('../../../llm/native-delegate-selection'); S.nativeLaunchConstraints = __split_t.nativeLaunchConstraints; S.checkNativeDelegateSelection = __split_t.checkNativeDelegateSelection; S.nativeSelectionRefusalError = __split_t.nativeSelectionRefusalError; S.RELAUNCH_NEXT_STEP = __split_t.RELAUNCH_NEXT_STEP; }

// The whitelisted descriptor is the ONLY thing that can leave the guard -- these sentinels stand
// for everything a session object carries (env, argv, tokens, private paths) and must never appear.
S.NATIVE_LAUNCH_SENTINELS = ['sk-live-secret-sentinel', 'ctmw_bearer_sentinel', '/Users/' + 'example' + '/.codex/auth.json', '--dangerous-argv-sentinel'];

test('nativeLaunchConstraints: whitelists state/agent/kind/model/effort and never echoes env/argv/token/path junk', () => {
  const known = { state: 'known', agent: 'codex', kind: 'native', model: 'model-a', effort: 'high' };
  assert.deepEqual(S.nativeLaunchConstraints(known), { state: 'known', agent: 'codex', kind: 'native', model: 'model-a', effort: 'high' });
  // null effort = UNKNOWN (never coerced to ''), '' = a known "no role effort override".
  assert.deepEqual(S.nativeLaunchConstraints({ ...known, effort: null }).effort, null);
  assert.deepEqual(S.nativeLaunchConstraints({ ...known, effort: '' }).effort, '');
  assert.deepEqual(S.nativeLaunchConstraints({ state: 'known', agent: 'claude', kind: 'inherit', model: '' }),
    { state: 'known', agent: 'claude', kind: 'inherit', model: '', effort: null });

  // Anything that is not a live, classifiable launch is UNKNOWN -- never a guessed constraint, and
  // never a harness claim either (nothing recognized was reported).
  for (const junk of [undefined, null, 42, 'known', [], {}, { state: 'unknown' },
    { state: 'known', agent: 'gemini', kind: 'native', model: 'm' },
    // An unrecognized or malformed agent is dropped rather than echoed: no harness claim survives.
    { state: 'unknown', agent: 'gemini' }, { state: 'unknown', agent: 'codex\u0000x' }, { state: 'unknown', agent: 7 }]) {
    assert.deepEqual(S.nativeLaunchConstraints(junk), { state: 'unknown' }, JSON.stringify(junk));
  }

  // The lead's HARNESS and its PIN are separate facts: a recognized agent is reported even when no
  // pin applies, and a malformed/absent pin value is never echoed as a known one.
  for (const unknownPin of [
    // A malformed/unknown PIN state neither erases nor invents a recognized agent: the harness is
    // its own fact (this row is the one a state-only expectation got wrong).
    { state: 'KNOWN', agent: 'codex' },
    { state: 'unknown', agent: 'codex' },
    { state: 'known', agent: 'codex', kind: 'none', model: 'm' },
    { state: 'known', agent: 'codex', kind: 'unservable', model: '', reason: 'codex_lead_not_on_proxy' },
    { state: 'known', agent: 'claude', kind: 'native', model: 'm'.repeat(201) },
    { state: 'known', agent: 'codex', kind: 'native', model: 'm\u0007' },
    { state: 'known', agent: 'codex', kind: 'native', model: 'm', effort: 7 },
    { state: 'known', agent: 'codex', kind: 'native', model: 'm', effort: 'hi\u0000gh' },
  ]) {
    const projected = S.nativeLaunchConstraints(unknownPin);
    assert.equal(projected.state, 'unknown', JSON.stringify(unknownPin));
    assert.equal(projected.agent, unknownPin.agent, JSON.stringify(unknownPin));
    assert.deepEqual(Object.keys(projected).sort(), ['agent', 'state']);
    assert.equal(JSON.stringify(projected).includes('m'.repeat(201)), false);
  }

  // A response carrying extra session properties (the real HTTP shape) projects ONLY the whitelist.
  const withExtras = S.nativeLaunchConstraints({
    state: 'known', agent: 'codex', kind: 'native', model: 'model-a', effort: 'high',
    env: { ANTHROPIC_API_KEY: S.NATIVE_LAUNCH_SENTINELS[0] }, argv: [S.NATIVE_LAUNCH_SENTINELS[3]],
    apiKey: S.NATIVE_LAUNCH_SENTINELS[1], configPath: S.NATIVE_LAUNCH_SENTINELS[2],
    _providerThreadId: 'thread-1', source: 'session', origin: 'memda', route_id: 'zai-default',
  });
  assert.deepEqual(Object.keys(withExtras), ['state', 'agent', 'kind', 'model', 'effort']);
  for (const sentinel of S.NATIVE_LAUNCH_SENTINELS) assert.equal(JSON.stringify(withExtras).includes(sentinel), false, sentinel);
});

// (built-in anthropic-oauth serves ANY Claude model). The alias is "not a model_providers
// row" (worker-routes-result.js), so it has no identity-map rows to pin against: before the fix,
// naming it with a Claude model other than the advertised sonnet fell through the phrase/identity
// lane and came back `route_unavailable` / `excluded:[{reason:'route_not_found'}]`. The resolver
// now mirrors CTM's `resolvedModel = model || DEFAULT_MODEL` for the alias. The identity rows below
// are the trap: they make the anthropic identity resolvable (so the OLD path really did run and
// refuse) while pinning provider_id 'anthropic-direct', never the alias.
S.anthropicAliasRows = [
  pidentityRow.identityRow({
    registry_id: 'id-anthropic-direct-opus', identity_id: 'anthropic/claude-opus-5.5', maker: 'anthropic',
    family: 'claude-opus', version: '5.5', display_name: 'Claude Opus 5.5',
    provider_id: 'anthropic-direct', provider_type: 'anthropic', model_id: 'claude-opus-5-5',
    base_url: 'https://api.anthropic.com/v1', provider_name: 'Anthropic',
  }),
];
S.aliasCtx = { identityRows: S.anthropicAliasRows, circuitFor: () => null, admissionFor: () => null, policyByMaker: {}, prefs: {} };

test('the built-in anthropic-oauth route serves any Claude model on its own login (no identity pin)', () => {
  assert.deepEqual(
    S.resolveDelegateArgs({ agent: 'claude', route: 'anthropic-oauth', model: 'claude-opus-5-5' }, S.listing, [], S.aliasCtx),
    S.withDecision({ ok: true, route: 'anthropic-oauth', model: 'claude-opus-5-5', lane: 'routed', source: 'explicit' },
      { champion: S.vendorChampion('claude') }),
  );
  // A spaced phrase ("claude opus 5.5") is the same Anthropic identity -- still served.
  assert.equal(
    S.resolveDelegateArgs({ agent: 'claude', route: 'anthropic-oauth', model: 'claude opus 5.5' }, S.listing, [], S.aliasCtx).model,
    'claude opus 5.5',
  );
});

test('a route-only call on the alias still gives the built-in default model', () => {
  assert.deepEqual(
    S.resolveDelegateArgs({ agent: 'claude', route: 'anthropic-oauth' }, S.listing, [], S.aliasCtx),
    S.withDecision({ ok: true, route: 'anthropic-oauth', model: 'claude-sonnet-5', lane: 'routed', source: 'explicit' },
      { champion: S.vendorChampion('claude') }),
  );
});

test('a non-Anthropic model on the alias is refused route_unavailable -- never silently substituted', () => {
  const result = S.resolveDelegateArgs({ agent: 'claude', route: 'anthropic-oauth', model: 'example-model-a' }, S.listing, [], S.aliasCtx);
  assert.equal(result.ok, false);
  assert.equal(result.code, 'route_unavailable');
  assert.equal(result.excluded[0].registry_id, 'anthropic-oauth');
  assert.match(result.excluded[0].reason, /anthropic/i);
});

test('a non-Claude harness on the alias is refused as today', () => {
  const result = S.resolveDelegateArgs({ agent: 'codex', route: 'anthropic-oauth', model: 'claude-opus-5-5' }, S.listing, [], S.aliasCtx);
  assert.equal(result.ok, false);
  assert.equal(result.code, 'route_unavailable');
  assert.equal(result.excluded[0].registry_id, 'anthropic-oauth');
});

test('an unknown route is still refused route_not_found (the alias fix is not a blanket pass-through)', () => {
  const result = S.resolveDelegateArgs({ agent: 'claude', route: 'nope', model: 'claude-opus-5-5' }, S.listing, [], S.aliasCtx);
  assert.equal(result.ok, false);
  assert.equal(result.code, 'route_unavailable');
  assert.equal(result.excluded[0].registry_id, 'nope');
  assert.equal(result.excluded[0].reason, 'route_not_found');
});