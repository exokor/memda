const S = require('../state');
const pmakeHarness = require('../parts/01-make-harness');
const assert = require('node:assert');

// Unit tests for lib/telemetry-receiver.js — state-machine correctness for
// Codex/Claude/Gemini, hook routing, and authoritative-source gating.

{ const __split_t = require('node:test'); S.test = __split_t.test; S.beforeEach = __split_t.beforeEach; }


S.receiver = require('../../../lib/telemetry-receiver');
{ const __split_t = require('../../../lib/usage-telemetry'); S.decodeUsageTelemetry = __split_t.decodeUsageTelemetry; S.createUsageTelemetryCollector = __split_t.createUsageTelemetryCollector; }

S.beforeEach(() => {
  // Reset every test — node's built-in runner doesn't have per-test modules.
  // The receiver is module-scoped singleton, so we just clear known sessions.
  for (const id of ['s-claude', 's-codex', 's-gemini', 's-x', 's-y', 's-stale', 's-active', 's-no-hooks']) {
    S.receiver.clear(id);
  }
});

// --- Claude --------------------------------------------------------------

S.test('claude hook /start → session.status working=true source=hook', () => {
  const h = pmakeHarness.makeHarness();
  h.add('s-claude');
  const r = S.receiver.hookClaude('start', { ctm_id: 's-claude' });
  assert.strictEqual(r.matched, true);
  assert.strictEqual(h.frames.length, 1);
  assert.strictEqual(h.frames[0].type, 'session.status');
  assert.strictEqual(h.frames[0].id, 's-claude');
  assert.strictEqual(h.frames[0].working, true);
  assert.strictEqual(h.frames[0].source, 'hook');
});

S.test('claude SessionStart links the resumed runtime without opening a work turn', () => {
  const h = pmakeHarness.makeHarness();
  h.add('s-claude');
  const r = S.receiver.hookClaude('start', {
    ctm_id: 's-claude',
    payload: JSON.stringify({ hook_event_name: 'SessionStart' }),
  });
  assert.strictEqual(r.matched, true);
  assert.strictEqual(h.frames.length, 0, 'SessionStart is lifecycle linkage, not user work');
});

S.test('claude UserPromptSubmit still opens a work turn', () => {
  const h = pmakeHarness.makeHarness();
  h.add('s-claude');
  S.receiver.hookClaude('start', {
    ctm_id: 's-claude',
    payload: JSON.stringify({ hook_event_name: 'UserPromptSubmit' }),
  });
  assert.strictEqual(h.frames.length, 1);
  assert.strictEqual(h.frames[0].working, true);
});

S.test('claude hook /stop → session.status working=false (+ deferred terminal.capture)', (t) => {
  // lib/telemetry-receiver.js:662 defers terminal.capture by 500 ms on a global setTimeout, so drive it
  // on the mock clock instead of sleeping past it.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = pmakeHarness.makeHarness();
  h.add('s-claude');
  S.receiver.hookClaude('stop', { ctm_id: 's-claude' });
  assert.strictEqual(h.frames.some((f) => f.type === 'session.status' && !f.working), true);
  t.mock.timers.tick(500);
  assert.strictEqual(h.frames.some((f) => f.type === 'terminal.capture' && f.id === 's-claude'), true);
});

S.test('claude hook with unknown ctm_id falls back to sessionToken match', () => {
  const h = pmakeHarness.makeHarness();
  h.add('s-claude', { sessionToken: 'jsonl-uuid-xxx' });
  S.receiver.hookClaude('start', { ctm_id: 'wrong-id', session_id: 'jsonl-uuid-xxx' });
  assert.strictEqual(h.frames.length, 1);
  assert.strictEqual(h.frames[0].id, 's-claude');
});

S.test('claude hook with no resolution → { matched: false }, no broadcast', () => {
  const h = pmakeHarness.makeHarness();
  const r = S.receiver.hookClaude('start', { ctm_id: 'nonexistent', session_id: 'also-nonexistent' });
  assert.strictEqual(r.matched, false);
  assert.strictEqual(h.frames.length, 0);
});

// --- PostModelSwitch / SessionStart model observations, transcript_path hoist ---

S.test('PostModelSwitch with to_model + requested_model produces two observations, no broadcastStatus', () => {
  const h = pmakeHarness.makeHarness();
  h.add('s-claude');
  const r = S.receiver.hookClaude('model', {
    ctm_id: 's-claude', to_model: 'claude-opus-4-1', requested_model: 'opus',
  });
  assert.strictEqual(r.matched, true);
  assert.strictEqual(h.modelObservations.length, 2);
  const resolved = h.modelObservations.find((o) => o.obs.kind === 'resolved');
  const selected = h.modelObservations.find((o) => o.obs.kind === 'selected');
  assert.strictEqual(resolved.id, 's-claude');
  assert.strictEqual(resolved.obs.value, 'claude-opus-4-1');
  assert.strictEqual(resolved.obs.source, 'hook:PostModelSwitch');
  assert.strictEqual(selected.obs.value, 'opus');
  assert.strictEqual(selected.obs.source, 'hook:PostModelSwitch');
  assert.strictEqual(h.frames.some((f) => f.type === 'session.status'), false, 'route "model" is not a turn start');
});

S.test('SessionStart with model → one resolved observation; without model → none', () => {
  const h = pmakeHarness.makeHarness();
  h.add('s-claude');
  S.receiver.hookClaude('start', {
    ctm_id: 's-claude',
    model: 'claude-sonnet-4-5',
    payload: JSON.stringify({ hook_event_name: 'SessionStart' }),
  });
  assert.strictEqual(h.modelObservations.length, 1);
  assert.strictEqual(h.modelObservations[0].obs.kind, 'resolved');
  assert.strictEqual(h.modelObservations[0].obs.value, 'claude-sonnet-4-5');
  assert.strictEqual(h.modelObservations[0].obs.source, 'hook:SessionStart');

  const h2 = pmakeHarness.makeHarness();
  h2.add('s-claude');
  S.receiver.hookClaude('start', {
    ctm_id: 's-claude',
    payload: JSON.stringify({ hook_event_name: 'SessionStart' }),
  });
  assert.strictEqual(h2.modelObservations.length, 0, 'no model field → no observation');
});

S.test('transcript_path adopted only when jsonlPath is empty', () => {
  const h = pmakeHarness.makeHarness();
  h.add('s-claude');
  S.receiver.hookClaude('start', { ctm_id: 's-claude', session_id: 'root-claude', transcript_path: '/tmp/a.jsonl' });
  assert.strictEqual(h.sessions.get('s-claude').jsonlPath, '/tmp/a.jsonl');

  S.receiver.hookClaude('start', { ctm_id: 's-claude', session_id: 'root-claude', transcript_path: '/tmp/b.jsonl' });
  assert.strictEqual(h.sessions.get('s-claude').jsonlPath, '/tmp/a.jsonl', 'never overwrite a non-empty jsonlPath');
});

S.test('native hook transcript paths require the matching root owner and generation', () => {
  const h = pmakeHarness.makeHarness();
  h.add('s-claude', { cmd: 'claude', _modelProcessGeneration: 0, createdAt: 99 });
  S.receiver.init((msg) => h.frames.push(msg), () => h.sessions, (capture) => h.tokenCaptures.push(capture), () => {}, undefined, undefined, undefined, () => {});
  const root = { ctm_id: 's-claude', session_id: 'root-claude', process_generation: 0, transcript_path: '/safe/root.jsonl' };
  S.receiver.hookClaude('start', root);
  S.receiver.hookClaude('start', { ...root, session_id: 'child-claude', agent_id: 'child-claude', transcript_path: '/bad/child.jsonl' });
  S.receiver.hookClaude('start', { ...root, process_generation: 1, transcript_path: '/bad/stale.jsonl' });
  S.receiver.hookClaude('start', { ...root, session_id: 'other-root', transcript_path: '/bad/conflict.jsonl' });
  assert.equal(h.sessions.get('s-claude')._claudeHookTranscriptPath, '/safe/root.jsonl');
  assert.equal(h.sessions.get('s-claude').jsonlPath, undefined, 'native hook input stays private until the collector validates it');

  h.add('s-codex', { cmd: 'codex', _modelProcessGeneration: 9 });
  S.receiver.hookClaude('start', { ...root, ctm_id: 's-codex', session_id: 'wrong-provider-root', transcript_path: '/bad/codex.jsonl' });
  S.receiver.hookGemini('start', { ctm_id: 's-codex', session_id: 'wrong-gemini-root', transcript_path: '/bad/gemini.jsonl' });
  assert.equal(h.sessions.get('s-codex').sessionToken, null);
  assert.equal(h.sessions.get('s-codex')._claudeHookTranscriptPath, undefined);
  assert.equal(h.sessions.get('s-codex')._geminiTranscriptPath, undefined);
  h.add('s-empty-generation', { cmd: 'claude', _modelProcessGeneration: '' });
  S.receiver.hookClaude('start', { ctm_id: 's-empty-generation', session_id: 'empty-generation-root', process_generation: 0, transcript_path: '/bad/empty-generation.jsonl' });
  assert.equal(h.sessions.get('s-empty-generation').sessionToken, null);
  assert.equal(h.sessions.get('s-empty-generation')._claudeHookTranscriptPath, undefined);
});

S.test('unknown session on route "model" → { matched: false }, no observation', () => {
  const h = pmakeHarness.makeHarness();
  const r = S.receiver.hookClaude('model', { ctm_id: 'nonexistent', to_model: 'claude-opus-4-1' });
  assert.strictEqual(r.matched, false);
  assert.strictEqual(h.modelObservations.length, 0);
});

S.test('native model hook callback receives exact root Claude payload and suppresses legacy model writes', () => {
  const h = pmakeHarness.makeHarness();
  h.add('s-claude');
  h.sessions.get('s-claude')._modelProcessGeneration = 9;
  const native = [];
  const legacy = [];
  S.receiver.init(
    (msg) => h.frames.push(msg), () => h.sessions,
    (capture) => h.tokenCaptures.push(capture), () => {},
    (id, observation) => legacy.push({ id, observation }),
    undefined, undefined,
    (...args) => native.push(args),
  );
  const rootPayload = {
    ctm_id: 's-claude', session_id: 'root-claude', process_generation: 9,
    hook_event_name: 'PostModelSwitch', requested_model: 'opusplan', to_model: 'claude-opus-4-8',
  };
  S.receiver.hookClaude('model', rootPayload);
  S.receiver.hookClaude('model', { ...rootPayload, agent_id: 'child-agent', requested_model: 'haiku' });
  // The callback receives the FROZEN bounded capture, not the caller's payload
  // object — same typed fields, but the provider id can no longer be mutated while the
  // session-token link wait is in flight.
  assert.equal(native.length, 1);
  assert.deepStrictEqual(native[0].slice(0, 3), ['s-claude', 'claude', 'model']);
  assert.equal(native[0][3].session_id, 'root-claude');
  assert.equal(native[0][3].process_generation, 9);
  assert.equal(native[0][3].requested_model, 'opusplan');
  assert.equal(native[0][3].to_model, 'claude-opus-4-8');
  assert.ok(Object.isFrozen(native[0][3]), 'the forwarded payload is frozen');
  assert.notStrictEqual(native[0][3], rootPayload, 'the caller object is not forwarded by reference');
  assert.deepStrictEqual(legacy, []);
  assert.equal(h.sessions.get('s-claude').sessionToken, 'root-claude');
  assert.equal(h.tokenCaptures.length, 1);
});

S.test('claude menu hook stamps progress for the resolved session', () => {
  const h = pmakeHarness.makeHarness();
  h.add('s-claude');
  const before = Date.now();
  const result = S.receiver.hookClaude('menu', { ctm_id: 's-claude' });
  assert.strictEqual(result.matched, true);
  assert.strictEqual(h.hookActivities.length, 1);
  assert.strictEqual(h.hookActivities[0].session, h.sessions.get('s-claude'));
  assert.ok(h.hookActivities[0].timestamp >= before);
});

// --- Codex OTEL ---------------------------------------------------------

S.test('codex OTLP: user_prompt → working=true', () => {
  const h = pmakeHarness.makeHarness();
  h.add('s-codex');
  h.post(
    { 'service.name': 'codex_cli_rs', 'ctm.session_id': 's-codex' },
    [{ 'event.name': 'codex.user_prompt' }],
  );
  const working = h.frames.filter((f) => f.type === 'session.status' && f.working);
  assert.strictEqual(working.length, 1);
  assert.strictEqual(working[0].source, 'telemetry');
});

S.test('codex: response.completed without pending-stop does NOT broadcast idle', () => {
  const h = pmakeHarness.makeHarness();
  h.add('s-codex');
  h.post(
    { 'service.name': 'codex_cli_rs', 'ctm.session_id': 's-codex' },
    [{ 'event.name': 'codex.sse_event', 'event.kind': 'response.completed' }],
  );
  const idle = h.frames.filter((f) => f.type === 'session.status' && !f.working);
  assert.strictEqual(idle.length, 0);
});

S.test('codex: notify hook (stop) + response.completed → idle after 300ms', (t) => {
  // scheduleCodexIdle (lib/telemetry-receiver.js:337) arms a 300 ms global setTimeout; tick it.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = pmakeHarness.makeHarness();
  h.add('s-codex');
  // 1. notify hook arms pending stop
  S.receiver.hookCodexStop({ ctm_id: 's-codex' });
  // 2. next response.completed triggers schedule
  h.post(
    { 'service.name': 'codex_cli_rs', 'ctm.session_id': 's-codex' },
    [{ 'event.name': 'codex.sse_event', 'event.kind': 'response.completed' }],
  );
  // 3. the 300 ms settle timer elapses; the idle frame is emitted by the timer callback itself
  t.mock.timers.tick(300);
  const idle = h.frames.filter((f) => f.type === 'session.status' && !f.working);
  assert.strictEqual(idle.length, 1);
  assert.strictEqual(idle[0].source, 'telemetry-stop');
});

S.test('codex: tool_decision → working, cancels pending menu poll', () => {
  const h = pmakeHarness.makeHarness();
  h.add('s-codex');
  h.post(
    { 'service.name': 'codex_cli_rs', 'ctm.session_id': 's-codex' },
    [{ 'event.name': 'codex.tool_decision', 'decision': 'approved', 'call_id': 'c1' }],
  );
  const working = h.frames.filter((f) => f.type === 'session.status' && f.working);
  assert.strictEqual(working.length, 1);
});

S.test('codex: tool phase blocks idle even with pending-stop', (t) => {
  // Causal barrier for the negative: the settle timer (300 ms, lib/telemetry-receiver.js:337) is faked, so
  // ticking past its threshold would fire it if it had been armed at all.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = pmakeHarness.makeHarness();
  h.add('s-codex');
  // Tool phase announced
  h.post(
    { 'service.name': 'codex_cli_rs', 'ctm.session_id': 's-codex' },
    [{ 'event.name': 'codex.websocket_event', 'event.kind': 'response.function_call_arguments.done' }],
  );
  // Arm pending stop
  S.receiver.hookCodexStop({ ctm_id: 's-codex' });
  // Response.completed arrives — should NOT schedule idle (tool phase still live)
  h.post(
    { 'service.name': 'codex_cli_rs', 'ctm.session_id': 's-codex' },
    [{ 'event.name': 'codex.sse_event', 'event.kind': 'response.completed' }],
  );
  t.mock.timers.tick(400);
  const idle = h.frames.filter((f) => f.type === 'session.status' && !f.working);
  assert.strictEqual(idle.length, 0);
});

// --- Session ID capture -------------------------------------------------

S.test('OTLP session.id attribute captured to session.sessionToken', () => {
  const h = pmakeHarness.makeHarness();
  h.add('s-claude');
  h.post(
    { 'service.name': 'claude-code', 'ctm.session_id': 's-claude' },
    [{ 'event.name': 'claude_code.session_started', 'session.id': 'claude-jsonl-abc' }],
  );
  assert.strictEqual(h.sessions.get('s-claude').sessionToken, 'claude-jsonl-abc');
  const tokenFrames = h.frames.filter((f) => f.type === 'session.sessionToken');
  assert.strictEqual(tokenFrames.length, 1);
  assert.strictEqual(tokenFrames[0].token, 'claude-jsonl-abc');
});

S.test('Codex conversation.id captured to session.sessionToken', () => {
  const h = pmakeHarness.makeHarness();
  h.add('s-codex');
  h.post(
    { 'service.name': 'codex_cli_rs', 'ctm.session_id': 's-codex' },
    [{ 'event.name': 'codex.user_prompt', 'conversation.id': 'codex-thread-xyz' }],
  );
  assert.strictEqual(h.sessions.get('s-codex').sessionToken, 'codex-thread-xyz');
});

S.test('Codex conversation.id conflict is reported without retargeting the CTM tab', () => {
  const h = pmakeHarness.makeHarness();
  h.add('s-codex', { sessionToken: 'stale-codex-thread' });
  h.post(
    { 'service.name': 'codex_cli_rs', 'ctm.session_id': 's-codex' },
    [{ 'event.name': 'codex.user_prompt', 'conversation.id': 'active-codex-thread' }],
  );
  assert.strictEqual(h.sessions.get('s-codex').sessionToken, 'stale-codex-thread');
  assert.strictEqual(h.tokenCaptures.length, 1);
  assert.strictEqual(h.tokenCaptures[0].conflict, true);
  assert.strictEqual(h.tokenCaptures[0].existingAgentSessionId, 'stale-codex-thread');
  assert.strictEqual(h.tokenCaptures[0].agentSessionId, 'active-codex-thread');
  const tokenFrames = h.frames.filter((f) => f.type === 'session.sessionToken');
  assert.strictEqual(tokenFrames.length, 0);
});

S.test('Codex OTLP routes stale ctm.session_id to the known conversation owner', () => {
  const h = pmakeHarness.makeHarness();
  h.add('s-stale', { sessionToken: 'stale-codex-thread', _claudeSessionId: 'stale-codex-thread' });
  h.add('s-active', { sessionToken: 'active-codex-thread', _claudeSessionId: 'active-codex-thread' });

  h.post(
    { 'service.name': 'codex_cli_rs', 'ctm.session_id': 's-stale' },
    [{ 'event.name': 'codex.user_prompt', 'conversation.id': 'active-codex-thread' }],
  );

  const working = h.frames.filter((f) => f.type === 'session.status' && f.working);
  assert.strictEqual(working.length, 1);
  assert.strictEqual(working[0].id, 's-active');
  assert.strictEqual(S.receiver.hasAuthoritativeSource('s-active'), true);
  assert.strictEqual(S.receiver.hasAuthoritativeSource('s-stale'), false);
  assert.strictEqual(h.tokenCaptures.length, 0);
});

S.test('Codex notify hook routes stale ctm_id to the known conversation owner', () => {
  const h = pmakeHarness.makeHarness();
  h.add('s-stale', { sessionToken: 'stale-codex-thread', _claudeSessionId: 'stale-codex-thread' });
  h.add('s-active', { sessionToken: 'active-codex-thread', _claudeSessionId: 'active-codex-thread' });

  const r = S.receiver.hookCodexStop({
    ctm_id: 's-stale',
    'thread-id': 'active-codex-thread',
  });

  assert.strictEqual(r.matched, true);
  assert.strictEqual(S.receiver.getAuthoritativeSource('s-active'), 'hook');
  assert.strictEqual(S.receiver.getAuthoritativeSource('s-stale'), null);
  assert.strictEqual(h.tokenCaptures.length, 0);
});

S.test('non-Codex OTLP session.id conflict is reported without replacing unless interactive', () => {
  const h = pmakeHarness.makeHarness();
  h.add('s-claude', { sessionToken: 'existing-claude-session' });
  h.post(
    { 'service.name': 'claude-code', 'ctm.session_id': 's-claude' },
    [{ 'event.name': 'claude_code.session_started', 'session.id': 'new-claude-session' }],
  );
  assert.strictEqual(h.sessions.get('s-claude').sessionToken, 'existing-claude-session');
  assert.strictEqual(h.tokenCaptures.length, 1);
  assert.strictEqual(h.tokenCaptures[0].conflict, true);
  assert.strictEqual(h.tokenCaptures[0].existingAgentSessionId, 'existing-claude-session');
  assert.strictEqual(h.tokenCaptures[0].agentSessionId, 'new-claude-session');
  const tokenFrames = h.frames.filter((f) => f.type === 'session.sessionToken');
  assert.strictEqual(tokenFrames.length, 0);
});

S.test('session token callback receives Codex conversation id capture', () => {
  const h = pmakeHarness.makeHarness();
  h.add('s-codex');
  h.post(
    { 'service.name': 'codex_cli_rs', 'ctm.session_id': 's-codex' },
    [{ 'event.name': 'codex.user_prompt', 'conversation.id': 'codex-thread-xyz' }],
  );

  assert.strictEqual(h.tokenCaptures.length, 1);
  assert.deepStrictEqual(
    {
      ctmSessionId: h.tokenCaptures[0].ctmSessionId,
      agentSessionId: h.tokenCaptures[0].agentSessionId,
      serviceName: h.tokenCaptures[0].serviceName,
      eventName: h.tokenCaptures[0].eventName,
    },
    {
      ctmSessionId: 's-codex',
      agentSessionId: 'codex-thread-xyz',
      serviceName: 'codex_cli_rs',
      eventName: 'codex.user_prompt',
    },
  );
});

S.test('codex notify hook captures thread id when OTLP conversation id is absent', () => {
  const h = pmakeHarness.makeHarness();
  h.add('s-codex');

  const r = S.receiver.hookCodexStop({
    ctm_id: 's-codex',
    'thread-id': 'codex-thread-from-notify',
  });

  assert.strictEqual(r.matched, true);
  assert.strictEqual(h.sessions.get('s-codex').sessionToken, 'codex-thread-from-notify');
  assert.strictEqual(h.tokenCaptures.length, 1);
  assert.deepStrictEqual(
    {
      ctmSessionId: h.tokenCaptures[0].ctmSessionId,
      agentSessionId: h.tokenCaptures[0].agentSessionId,
      serviceName: h.tokenCaptures[0].serviceName,
      eventName: h.tokenCaptures[0].eventName,
    },
    {
      ctmSessionId: 's-codex',
      agentSessionId: 'codex-thread-from-notify',
      serviceName: 'codex_cli_rs',
      eventName: 'codex.notify',
    },
  );
});

// --- Authoritative-source gate -----------------------------------------

S.test('hasAuthoritativeSource — false before any signal', () => {
  const h = pmakeHarness.makeHarness();
  h.add('s-x');
  assert.strictEqual(S.receiver.hasAuthoritativeSource('s-x'), false);
});

S.test('hasAuthoritativeSource — true after a hook fires', () => {
  const h = pmakeHarness.makeHarness();
  h.add('s-x');
  S.receiver.hookClaude('start', { ctm_id: 's-x' });
  assert.strictEqual(S.receiver.hasAuthoritativeSource('s-x'), true);
  assert.strictEqual(S.receiver.getAuthoritativeSource('s-x'), 'hook');
});

S.test('hasAuthoritativeSource — true after OTLP from codex', () => {
  const h = pmakeHarness.makeHarness();
  h.add('s-x');
  h.post({ 'service.name': 'codex_cli_rs', 'ctm.session_id': 's-x' }, [{ 'event.name': 'codex.user_prompt' }]);
  assert.strictEqual(S.receiver.hasAuthoritativeSource('s-x'), true);
  assert.strictEqual(S.receiver.getAuthoritativeSource('s-x'), 'telemetry');
});

S.test('clear() resets authoritative state', () => {
  const h = pmakeHarness.makeHarness();
  h.add('s-x');
  S.receiver.hookClaude('start', { ctm_id: 's-x' });
  S.receiver.clear('s-x');
  assert.strictEqual(S.receiver.hasAuthoritativeSource('s-x'), false);
});

S.test('missing coding-agent hooks prompt setup without becoming a runtime dependency', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
  const h = pmakeHarness.makeHarness();
  h.add('s-no-hooks');

  S.receiver.watchSession('s-no-hooks', 'codex');
  t.mock.timers.tick(10001);

  const setup = h.frames.filter((f) => f.type === 'session.needsSetup' && f.id === 's-no-hooks');
  assert.strictEqual(setup.length, 1);
  assert.strictEqual(setup[0].bin, 'codex');
  assert.strictEqual(S.receiver.hasAuthoritativeSource('s-no-hooks'), false);
  assert.strictEqual(
    h.frames.some((f) => f.type === 'session.status'),
    false,
    'onboarding prompt must not fabricate hook/OTLP status',
  );

  S.receiver.clear('s-no-hooks');
});

// --- Gemini hooks -------------------------------------------------------

S.test('gemini hook /start → working=true source=hook', () => {
  const h = pmakeHarness.makeHarness();
  h.add('s-gemini');
  S.receiver.hookGemini('start', { ctm_id: 's-gemini' });
  const working = h.frames.filter((f) => f.type === 'session.status' && f.working);
  assert.strictEqual(working.length, 1);
  assert.strictEqual(working[0].source, 'hook');
});

S.test('gemini hook /stop → working=false', () => {
  const h = pmakeHarness.makeHarness();
  h.add('s-gemini');
  S.receiver.hookGemini('stop', { ctm_id: 's-gemini' });
  const idle = h.frames.filter((f) => f.type === 'session.status' && !f.working);
  assert.strictEqual(idle.length, 1);
});

S.test('gemini hook captures session id for resume linking', () => {
  const h = pmakeHarness.makeHarness();
  h.add('s-gemini');
  const r = S.receiver.hookGemini('start', { ctm_id: 's-gemini', session_id: 'gemini-session-xyz' });

  assert.strictEqual(r.matched, true);
  assert.strictEqual(h.sessions.get('s-gemini').sessionToken, 'gemini-session-xyz');
  assert.strictEqual(h.tokenCaptures.length, 1);
  assert.deepStrictEqual(
    {
      ctmSessionId: h.tokenCaptures[0].ctmSessionId,
      agentSessionId: h.tokenCaptures[0].agentSessionId,
      serviceName: h.tokenCaptures[0].serviceName,
      eventName: h.tokenCaptures[0].eventName,
    },
    {
      ctmSessionId: 's-gemini',
      agentSessionId: 'gemini-session-xyz',
      serviceName: 'gemini_cli',
      eventName: 'gemini.start',
    },
  );
});

// --- Fallback session resolution ----------------------------------------

S.test('OTLP without ctm.session_id matches a pending-setup session by service.name', () => {
  const h = pmakeHarness.makeHarness();
  h.add('s-y');
  S.receiver.watchSession('s-y', 'codex');
  // No ctm.session_id in resource — fallback should pick up 's-y'
  h.post(
    { 'service.name': 'codex_cli_rs' },
    [{ 'event.name': 'codex.user_prompt' }],
  );
  const working = h.frames.filter((f) => f.type === 'session.status' && f.working && f.id === 's-y');
  assert.strictEqual(working.length, 1);
});

S.test('usage decoder emits a bounded Claude counter (never an attempt) without payload content', () => {
  const rows = S.decodeUsageTelemetry({
    serviceName: 'claude-code', ctmSessionId: 's-claude',
    resourceAttrs: { 'process.pid': '12', 'app.version': '1' },
    attrs: { 'event.name': 'api_request', 'session.id': 'sess-1', request_id: 'r-1', 'prompt.id': 'p-1', input_tokens: '100', output_tokens: '20', cache_read_input_tokens: '90', model: 'claude-test', secret: 'do-not-store' },
    logRecord: { timeUnixNano: '12', traceId: 'trace', spanId: 'span' },
  });
  assert.strictEqual(rows.length, 1);
  assert.strictEqual(rows[0].observation_type, 'counter');
  assert.strictEqual(rows[0].attempt_id, null);
  assert.deepStrictEqual(rows[0].accounting_metadata, { aggregate: true, source_event: 'api_request' });
  assert.strictEqual(rows[0].source_stream_id, 'otlp:claude-code:sess-1');
  assert.strictEqual(rows[0].session_id, 's-claude');
  assert.strictEqual(rows[0].raw_usage.input_tokens, 100);
  assert.strictEqual(rows[0].raw_usage.output_tokens, 20);
  assert.match(rows[0].occurred_at, /^1970-01-01T00:00:00\.000Z$/);
  assert.strictEqual(rows[0].revision, 1);
  assert.strictEqual(JSON.stringify(rows[0]).includes('do-not-store'), false);
});

// Attribute names from codex-rs/otel/src/events/session_telemetry.rs (tool_token_count = response total).
S.CODEX_REAL = { 'event.name': 'codex.sse_event', 'event.kind': 'response.completed', 'event.timestamp': '2026-10-02T10:00:00.000Z', 'conversation.id': 't-1', input_token_count: '1000', output_token_count: '50', cached_token_count: '800', cache_write_token_count: '10', reasoning_token_count: '20', tool_token_count: '1050' };

S.test('a Codex record with its real attribute names decodes to one counter with the token fields', () => {
  const rows = S.decodeUsageTelemetry({ serviceName: 'codex_cli_rs', ctmSessionId: 's-codex', attrs: S.CODEX_REAL });
  assert.strictEqual(rows.length, 1);
  assert.strictEqual(rows[0].observation_type, 'counter');
  assert.strictEqual(rows[0].attempt_id, null);
  assert.deepStrictEqual(rows[0].raw_usage, {
    input_tokens: 1000, output_tokens: 50,
    input_tokens_details: { cached_tokens: 800, cache_write_tokens: 10 },
    output_tokens_details: { reasoning_tokens: 20 }, total_tokens: 1050,
  });
  assert.strictEqual(rows[0].source_record_id, '29acbe83e5dbf9f32ed217426804168b71487d59bfc91a99');
  assert.strictEqual(rows[0].source_stream_id, 'otlp:codex_cli_rs:t-1');
});

S.test('Claude-style token names on a Codex service decode no Codex counter (the measured bug)', () => {
  const attrs = { 'event.name': 'codex.sse_event', 'event.kind': 'response.completed', 'event.timestamp': '2026-10-02T10:00:00.000Z', 'conversation.id': 't-1', input_tokens: '4', output_tokens: '2' };
  assert.deepStrictEqual(S.decodeUsageTelemetry({ serviceName: 'codex_cli_rs', ctmSessionId: 's-codex', attrs }), []);
});

S.test('no input produces an attempt, and the removed Codex branches decode nothing', () => {
  const inputs = [
    { serviceName: 'codex_cli_rs', attrs: S.CODEX_REAL },
    { serviceName: 'codex_cli_rs', attrs: { ...S.CODEX_REAL, 'event.name': 'codex.websocket_event' } },
    { serviceName: 'codex_cli_rs', attrs: { ...S.CODEX_REAL, 'event.name': 'codex.token_count', 'event.kind': '' } },
    { serviceName: 'claude-code', attrs: { 'event.name': 'api_request', 'event.timestamp': '2026-10-02T10:00:00.000Z', request_id: 'r', input_tokens: 1, output_tokens: 1 } },
    { serviceName: 'claude-code', attrs: { 'event.name': 'api_error', 'event.timestamp': '2026-10-02T10:00:00.000Z', request_id: 'r' } },
  ];
  const rows = inputs.flatMap((i) => S.decodeUsageTelemetry({ ctmSessionId: 's', ...i }));
  assert.ok(rows.length >= 2);
  assert.ok(rows.every((r) => r.observation_type === 'counter' && r.attempt_id === null));
  assert.strictEqual(S.decodeUsageTelemetry({ ctmSessionId: 's', ...inputs[1] }).length, 0);
  assert.strictEqual(S.decodeUsageTelemetry({ ctmSessionId: 's', ...inputs[2] }).length, 0);
});

S.test('the dead decoder branches have no remaining references', () => {
  const src = require('node:fs').readFileSync(S.__require.resolve('../lib/usage-telemetry'), 'utf8');
  assert.strictEqual(/websocket_event|total_token_usage|tokenUsage\/updated|cumulative|codexResponse/.test(src), false);
});

S.test('usage collector waits for commit and maps owner failure to 503', async () => {
  let resolveCommit;
  const collector = S.createUsageTelemetryCollector({ recordObservations: () => new Promise((resolve) => { resolveCommit = resolve; }) });
  const pending = collector.record([{ id: 'a', revision: 1, occurred_at: '2026-01-01T00:00:00.000Z' }]);
  let settled = false;
  pending.then(() => { settled = true; });
  await Promise.resolve();
  assert.strictEqual(settled, false);
  resolveCommit({ inserted: 1 });
  await pending;
  await assert.rejects(
    S.createUsageTelemetryCollector({ recordObservations: async () => { throw new Error('owner unavailable'); } }).record([]),
    (error) => error.statusCode === 503,
  );
  await assert.rejects(
    S.createUsageTelemetryCollector({ recordObservations: async () => { throw new Error('must not write'); } }).record([{ id: 'bad', revision: 0 }]),
    (error) => error.statusCode === 503,
  );
});

S.test('usage decoder rejects an unsupported identity (no timestamp) with a diagnostic', () => {
  const diagnostics = [];
  const attrs = { ...S.CODEX_REAL }; delete attrs['event.timestamp'];
  assert.strictEqual(S.decodeUsageTelemetry({ serviceName: 'codex_cli_rs', ctmSessionId: 's-codex', attrs, diagnostic: (item) => diagnostics.push(item) }).length, 0);
  assert.strictEqual(diagnostics[0].code, 'usage_telemetry_unsupported_identity');
});

S.test('counter identity is conversation + timestamp + event name: replays collapse, another timestamp differs', () => {
  const input = { serviceName: 'claude-code', ctmSessionId: 's', attrs: { 'event.name': 'api_request', 'session.id': 'c1', 'event.timestamp': '2026-09-27T00:00:00.000Z', input_tokens: 1, output_tokens: 1 } };
  const first = S.decodeUsageTelemetry(input)[0];
  const replay = S.decodeUsageTelemetry(input)[0];
  const later = S.decodeUsageTelemetry({ ...input, attrs: { ...input.attrs, 'event.timestamp': '2026-09-27T00:00:01.000Z' } })[0];
  assert.equal(first.id, replay.id);
  assert.equal(first.source_record_id, replay.source_record_id);
  assert.notEqual(first.source_record_id, later.source_record_id);
});

S.test('receipts record per-service last_record_at and a 24 h count; nothing received reports none', () => {
  S.receiver._test._resetReceipts();
  assert.deepStrictEqual(S.receiver.getReceiptStats().services, {});
  const h = pmakeHarness.makeHarness();
  h.add('s-codex');
  h.post({ 'service.name': 'codex_cli_rs', 'ctm.session_id': 's-codex' }, [{ 'event.name': 'codex.user_prompt' }, { 'event.name': 'codex.tool_result' }]);
  const stats = S.receiver.getReceiptStats();
  assert.strictEqual(stats.services.codex_cli_rs.records_24h, 2);
  assert.match(stats.services.codex_cli_rs.last_record_at, /^\d{4}-\d\d-\d\dT/);
  assert.strictEqual(S.receiver.getReceiptStats(Date.now() + 25 * 3600 * 1000).services.codex_cli_rs.records_24h, 0);
});

S.test('a real-attribute Codex log record reaches the writer as one counter and is counted as written', async () => {
  S.receiver._test._resetReceipts();
  const written = [];
  const sessions = new Map([['s-codex', { id: 's-codex' }]]);
  S.receiver.init(() => {}, () => sessions, () => {}, () => {}, () => {}, async (rows) => { written.push(...rows); return { accepted: rows.length }; });
  const body = { resourceLogs: [{ resource: { attributes: [{ key: 'service.name', value: { stringValue: 'codex_cli_rs' } }, { key: 'ctm.session_id', value: { stringValue: 's-codex' } }] },
    scopeLogs: [{ logRecords: [{ attributes: Object.entries(S.CODEX_REAL).map(([k, v]) => ({ key: k, value: { stringValue: v } })) }] }] }] };
  let status = 0;
  await S.receiver.handleLogs({ body }, { writeHead(c) { status = c; return this; }, end() { return this; } });
  assert.strictEqual(status, 200);
  assert.strictEqual(written.length, 1);
  assert.ok(written.every((r) => r.observation_type === 'counter' && r.attempt_id === null));
  assert.strictEqual(S.receiver.getReceiptStats().usage_counters_written, 1);
});

S.test('otel status carries last_record_at null when the config is present and nothing arrived', () => {
  const { buildOtelAgentStatus } = require('../../../lib/otel-status');
  const none = buildOtelAgentStatus({ agent: 'codex', hookState: 'installed', port: 3456, receiptStats: { services: {} } });
  assert.deepStrictEqual(none, { configured: true, endpoint: 'http://localhost:3456/v1/logs', last_record_at: null, records_24h: 0 });
  const some = buildOtelAgentStatus({ agent: 'codex', hookState: 'installed', port: 3456, receiptStats: { services: { codex_cli_rs: { last_record_at: '2026-10-02T10:00:00.000Z', records_24h: 7 } } } });
  assert.strictEqual(some.last_record_at, '2026-10-02T10:00:00.000Z');
  assert.strictEqual(some.records_24h, 7);
  assert.strictEqual(buildOtelAgentStatus({ agent: 'codex', hookState: 'missing', port: 3456, receiptStats: { services: {} } }).configured, false);
});

// --- notification_type routing and Stop-by-prompt_id set ---

S.test('route waiting honours notification_type (idle_prompt = turn end; permission_prompt/elicitation_dialog = blocking wait; other = no evidence)', () => {
  const { EVIDENCE } = require('../../../lib/session-status-ledger');
  const h = pmakeHarness.makeHarness();
  h.add('s-claude');
  const kindOf = (type) => {
    const before = h.frames.length;
    S.receiver.hookClaude('waiting', { ctm_id: 's-claude', notification_type: type });
    const f = h.frames.slice(before).find((m) => m.ledger);
    return f ? f.ledger : null;
  };
  const idle = kindOf('idle_prompt');
  assert.equal(idle.kind, EVIDENCE.AGENT_TURN_END);
  assert.equal(idle.source, 'hook-idle');
  for (const type of ['permission_prompt', 'elicitation_dialog']) {
    const w = kindOf(type);
    assert.equal(w.kind, EVIDENCE.AGENT_WAITING, type);
    assert.equal(w.meta.blocking, true, type);
  }
  assert.equal(kindOf('auth_success'), null, 'any other type is no evidence');
  assert.equal(kindOf('some_future_type'), null);
  // A wrapper that forwards no type at all keeps the route's meaning (blocked on the user).
  assert.equal(kindOf(undefined).kind, EVIDENCE.AGENT_WAITING);
});

S.test('a Stop carrying an EARLIER prompt id still closes when a queued prompt overwrote the latest id', () => {
  const { EVIDENCE } = require('../../../lib/session-status-ledger');
  const h = pmakeHarness.makeHarness();
  h.add('s-claude');
  const stopLedger = (promptId) => {
    const before = h.frames.length;
    const r = S.receiver.hookClaude('stop', { ctm_id: 's-claude', prompt_id: promptId });
    const f = h.frames.slice(before).find((m) => m.ledger);
    return { r, ledger: f ? f.ledger : null };
  };
  S.receiver.hookClaude('start', { ctm_id: 's-claude', prompt_id: 'p1' });
  S.receiver.hookClaude('start', { ctm_id: 's-claude', prompt_id: 'p2' }); // queued prompt overwrote the id
  const first = stopLedger('p1');
  assert.equal(first.ledger.kind, EVIDENCE.AGENT_TURN_END, 'p1 is one of the ids opened since the last close');
  // After that close the set is empty: the next prompt's Stop closes as before, and an id older than every
  // id opened since the last close is dropped.
  S.receiver.hookClaude('start', { ctm_id: 's-claude', prompt_id: 'p3' });
  const stale = stopLedger('p1');
  assert.equal(stale.r.stale, true);
  assert.equal(stale.ledger, null);
  assert.equal(stopLedger('p3').ledger.kind, EVIDENCE.AGENT_TURN_END);
});

S.test('a late Stop for an open earlier prompt id closes the newer turn (accepted: false idle self-heals)', () => {
  const { EVIDENCE } = require('../../../lib/session-status-ledger');
  const h = pmakeHarness.makeHarness();
  h.add('s-claude');
  S.receiver.hookClaude('start', { ctm_id: 's-claude', prompt_id: 'p1' });
  S.receiver.hookClaude('start', { ctm_id: 's-claude', prompt_id: 'p2' });
  const before = h.frames.length;
  const r = S.receiver.hookClaude('stop', { ctm_id: 's-claude', prompt_id: 'p1' });
  assert.notEqual(r.stale, true);
  const f = h.frames.slice(before).find((m) => m.ledger);
  assert.equal(f.ledger.kind, EVIDENCE.AGENT_TURN_END, 'the p1 Stop closes even though p2 is the newer open turn');
});

S.test('on route idle only idle_prompt or an absent type is a turn end; any other non-blocking type is no evidence', () => {
  const { EVIDENCE } = require('../../../lib/session-status-ledger');
  const h = pmakeHarness.makeHarness();
  h.add('s-claude');
  const ledgerFor = (payload) => {
    const before = h.frames.length;
    S.receiver.hookClaude('idle', { ctm_id: 's-claude', ...payload });
    const f = h.frames.slice(before).find((m) => m.ledger);
    return f ? f.ledger : null;
  };
  assert.equal(ledgerFor({ notification_type: 'idle_prompt' }).kind, EVIDENCE.AGENT_TURN_END);
  assert.equal(ledgerFor({}).kind, EVIDENCE.AGENT_TURN_END, 'an entry installed before typed routing (no type) keeps ending the turn');
  assert.equal(ledgerFor({ notification_type: 'auth_success' }), null);
  assert.equal(ledgerFor({ notification_type: 'permission_prompt' }).kind, EVIDENCE.AGENT_WAITING);
  assert.equal(ledgerFor({ notification_type: 'elicitation_dialog' }).kind, EVIDENCE.AGENT_WAITING);
});

// --- OpenCode child sessions --------------------------------------

S.test('opencode /child busy and retry add a plugin subagent entry (6 h expiry); idle removes it; no turn edge', () => {
  const h = pmakeHarness.makeHarness();
  h.add('s-oc');
  S.receiver.hookOpencode('child', { ctm_id: 's-oc', child_session_id: 'kid1', state: 'busy' });
  S.receiver.hookOpencode('child', { ctm_id: 's-oc', child_session_id: 'kid2', state: 'retry' });
  S.receiver.hookOpencode('child', { ctm_id: 's-oc', child_session_id: 'kid1', state: 'idle' });
  const ev = h.frames.filter((f) => f.type === 'session.status-evidence');
  assert.strictEqual(ev.length, 3);
  assert.ok(!h.frames.some((f) => f.type === 'session.status'), 'a child is not a turn edge');
  const [a, b, c] = ev.map((f) => f.ledger);
  assert.deepStrictEqual(a.meta, { op: 'add', id: 'kid1', type: 'subagent', label: '', source: 'plugin', expiresInMs: 6 * 3600_000 });
  assert.strictEqual(a.kind, require('../../../lib/session-status-ledger').EVIDENCE.AGENT_BACKGROUND_TASK);
  assert.strictEqual(b.meta.id, 'kid2');
  assert.strictEqual(c.meta.op, 'remove');
  assert.strictEqual(c.meta.id, 'kid1');
});

S.test('opencode /child without a child id or with an unknown state records nothing', () => {
  const h = pmakeHarness.makeHarness();
  h.add('s-oc');
  assert.deepStrictEqual(S.receiver.hookOpencode('child', { ctm_id: 's-oc', state: 'busy' }), { matched: true });
  S.receiver.hookOpencode('child', { ctm_id: 's-oc', child_session_id: 'k', state: 'weird' });
  assert.strictEqual(h.frames.length, 0);
});

S.test('OpenCode root start captures exact identity without session.created; child routes cannot bind', () => {
  const hooks = [];
  const h = pmakeHarness.makeHarness({ onNativeModelHook: (...args) => hooks.push(args) });
  h.add('s-oc', { cmd: 'opencode', createdAt: 4, _modelProcessGeneration: 4 });
  S.receiver.hookOpencode('start', { ctm_id: 's-oc', session_id: 'root-oc', process_generation: 4 });
  assert.equal(h.sessions.get('s-oc').sessionToken, 'root-oc');
  assert.equal(hooks.length, 1);
  S.receiver.hookOpencode('child', { ctm_id: 's-oc', session_id: 'child-oc', child_session_id: 'child-oc', state: 'busy' });
  assert.equal(h.sessions.get('s-oc').sessionToken, 'root-oc');
  assert.equal(hooks.length, 1);
});

// The hook boundary preserves the native switch CAUSE cheaply and durably: no null collapsing,
// an embedded-fallback rule that cannot erase an explicit null, a server-owned receipt minted
// before any wait, and a dispatch fenced to the physical lifetime it was observed against.

S.modelSwitchEvent = require('../../../lib/model-switch-event');

S.test('an explicit null requested_model survives the capture even when the embedded payload carries a value', () => {
  const h = pmakeHarness.addNativeHarness({ id: 's-claude', sessionToken: null });
  S.receiver.hookClaude('model', {
    ctm_id: 's-claude', session_id: 'root-null', hook_event_name: 'PostModelSwitch',
    requested_model: null, to_model: 'claude-opus-5', source: 'auto',
    payload: JSON.stringify({ requested_model: 'opus', to_model: 'claude-opus-5', source: 'command' }),
  });
  assert.equal(h.native.length, 1);
  const forwarded = h.native[0][3];
  // An OWN direct property wins even when explicitly null — the embedded value must NOT resurrect it.
  assert.strictEqual(forwarded.requested_model, null);
  assert.strictEqual(forwarded.source, 'auto');
  assert.strictEqual(forwarded.to_model, 'claude-opus-5');
});

S.test('an ABSENT direct switch field falls back to the embedded raw hook JSON of an older wrapper', () => {
  const h = pmakeHarness.addNativeHarness({ id: 's-claude', sessionToken: null });
  S.receiver.hookClaude('model', {
    ctm_id: 's-claude', session_id: 'root-old', hook_event_name: 'PostModelSwitch',
    payload: JSON.stringify({ requested_model: null, from_model: 'claude-sonnet-5', to_model: 'claude-opus-5', source: 'resume' }),
  });
  assert.equal(h.native.length, 1);
  const forwarded = h.native[0][3];
  assert.strictEqual(forwarded.requested_model, null);
  assert.strictEqual(forwarded.from_model, 'claude-sonnet-5');
  assert.strictEqual(forwarded.source, 'resume');
  assert.strictEqual(forwarded.payload, undefined, 'no raw embedded body crosses the boundary');
});

S.test('an embedded agent_id/parent_session_id/child_session_id is rejected before forward', () => {
  for (const field of ['agent_id', 'parent_session_id', 'child_session_id']) {
    const h = pmakeHarness.addNativeHarness({ id: 's-claude', sessionToken: null });
    S.receiver.hookClaude('model', {
      ctm_id: 's-claude', hook_event_name: 'PostModelSwitch', to_model: 'claude-opus-5',
      payload: JSON.stringify({ session_id: 'root-embedded', [field]: 'child-1' }),
    });
    assert.equal(h.native.length, 0, `${field} inside an older wrapper's embedded payload must not forward`);
  }
});

S.test('a PostModelSwitch receipt is minted before the link wait, is server-owned, and survives dispatch', async () => {
  const session = { id: 's-claude', sessionToken: null, ptyProcess: { pid: 11 }, _modelProcessGeneration: 3 };
  const h = pmakeHarness.addNativeHarness(session);
  let releaseLink;
  session._sessionTokenLinkPromise = new Promise((resolve) => { releaseLink = resolve; });
  const suppliedId = '5e556ca3-5e55-4355-8946-8ee42c525539';
  S.receiver.hookClaude('model', {
    ctm_id: 's-claude', session_id: 'root-wait', process_generation: 3, hook_event_name: 'PostModelSwitch',
    to_model: 'claude-opus-5', model_event_id: suppliedId,
    // A client may echo anything it likes here; none of it can become the authoritative receipt.
    receivedAtMs: 1, timestamp: 1,
  });
  assert.equal(h.native.length, 0, 'the link promise holds the dispatch');
  releaseLink();
  await session._sessionTokenLinkPromise;
  await Promise.resolve();
  assert.equal(h.native.length, 1, 'the expected token-link mapping completion still dispatches');
  const forwarded = h.native[0][3];
  const receipt = S.modelSwitchEvent.getModelSwitchReceipt(forwarded);
  assert.ok(receipt, 'the forwarded payload carries a trusted server receipt');
  assert.equal(receipt.evidenceId, suppliedId, 'a valid bounded bridge UUID is honoured');
  // The receipt is keyed by payload identity in a module-private WeakMap and only ever stamped by
  // the receiver's own clock, so a client-supplied number can never be authoritative. (The clock
  // seam itself is pinned deterministically in tests/claude-model-truth.test.js.)
  assert.notEqual(receipt.receivedAtMs, 1, 'a client-supplied receivedAtMs is never trusted');
  assert.ok(receipt.receivedAtMs > 1_500_000_000_000, 'receivedAtMs is a real epoch-ms from the server clock');
  assert.ok(Object.isFrozen(receipt));
  // …and the caller mutating its own object during the wait cannot retarget the provider id.
  assert.equal(forwarded.session_id, 'root-wait');
});

S.test('a malformed or missing bridge model_event_id is replaced by a server-minted UUID', () => {
  for (const supplied of [undefined, '', 'not-a-uuid', 'x'.repeat(40)]) {
    const h = pmakeHarness.addNativeHarness({ id: 's-claude', sessionToken: null });
    S.receiver.hookClaude('model', {
      ctm_id: 's-claude', session_id: 'root-mint', hook_event_name: 'PostModelSwitch',
      to_model: 'claude-opus-5', ...(supplied === undefined ? {} : { model_event_id: supplied }),
    });
    const receipt = S.modelSwitchEvent.getModelSwitchReceipt(h.native[0][3]);
    assert.ok(receipt, 'a receipt is always minted for a PostModelSwitch body');
    assert.match(receipt.evidenceId, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
    assert.notEqual(receipt.evidenceId, supplied);
  }
});

S.test('a delayed dispatch is fenced when the adapter was replaced during the link wait', async () => {
  const session = { id: 's-claude', sessionToken: null, ptyProcess: { pid: 21 }, _modelProcessGeneration: 7 };
  const h = pmakeHarness.addNativeHarness(session);
  let releaseLink;
  session._sessionTokenLinkPromise = new Promise((resolve) => { releaseLink = resolve; });
  S.receiver.hookClaude('model', {
    ctm_id: 's-claude', session_id: 'root-fence', process_generation: 7, hook_event_name: 'PostModelSwitch',
    to_model: 'claude-opus-5',
  });
  session.ptyProcess = { pid: 22 };
  releaseLink();
  await session._sessionTokenLinkPromise;
  await Promise.resolve();
  assert.equal(h.native.length, 0, 'the replacement PTY never receives the delayed dispatch');
});

S.test('a delayed dispatch is fenced when the model process generation moved during the link wait', async () => {
  const session = { id: 's-claude', sessionToken: null, ptyProcess: { pid: 31 }, _modelProcessGeneration: 5 };
  const h = pmakeHarness.addNativeHarness(session);
  let releaseLink;
  session._sessionTokenLinkPromise = new Promise((resolve) => { releaseLink = resolve; });
  S.receiver.hookClaude('model', {
    ctm_id: 's-claude', session_id: 'root-gen', process_generation: 5, hook_event_name: 'PostModelSwitch',
    to_model: 'claude-opus-5',
  });
  session._modelProcessGeneration = 6;
  releaseLink();
  await session._sessionTokenLinkPromise;
  await Promise.resolve();
  assert.equal(h.native.length, 0, 'a moved generation fences the delayed dispatch');
});

S.test('only a PostModelSwitch body is stamped — a SessionStart route carries no receipt', () => {
  const h = pmakeHarness.addNativeHarness({ id: 's-claude', sessionToken: null });
  S.receiver.hookClaude('start', { ctm_id: 's-claude', session_id: 'root-start', hook_event_name: 'SessionStart', model: 'claude-opus-5' });
  assert.equal(h.native.length, 1);
  assert.strictEqual(S.modelSwitchEvent.getModelSwitchReceipt(h.native[0][3]), null);
});