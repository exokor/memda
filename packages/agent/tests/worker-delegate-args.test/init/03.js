'use strict';
const S = require('../state');
const test = require('node:test');
const assert = require('node:assert/strict');



test('resolveWorkerStopResult: accepted only when CTM says accepted === true; relays the bounded fields', async () => {
  const { resolveWorkerStopResult } = require('../../../llm/worker-mcp-routing');
  const calls = [];
  const client = { stopWorker: async (id, opts) => { calls.push([id, opts]); return { accepted: true, ctm_session_id: id, generation: 2, mode: 'now', status: 'stopping', stop_record_at_ms: 5, next_step: 'n', extra: 'dropped' }; } };
  const ok = await resolveWorkerStopResult(client, { ctm_session_id: 'w1', mode: 'now', reason: 'r', grace_ms: 20000, parent_agent_session_id: 'lead' });
  assert.deepEqual(ok, { accepted: true, code: '', ctm_session_id: 'w1', generation: 2, mode: 'now', status: 'stopping', stop_record_at_ms: 5, next_step: 'n' });
  assert.deepEqual(calls[0], ['w1', { mode: 'now', reason: 'r', graceMs: 20000, timeoutMs: 30000, parentAgentSessionId: 'lead' }]);
  const refused = await resolveWorkerStopResult({ stopWorker: async () => ({ code: 'worker_not_owned', message: 'no' }) }, { ctm_session_id: 'w1' });
  assert.deepEqual(refused, { accepted: false, code: 'worker_not_owned', message: 'no' });
});

// The owner-grant tools act as the caller, so the proxy
// injects the caller's session id for them and overwrites any model-supplied value.
test('the proxy injects caller identity into the four owner-grant tools', () => {
  const { attachDelegateCallerContext, CALLER_IDENTITY_TOOLS } = require('../../../llm/worker-mcp-routing');
  for (const name of ['memda_program_grant_request', 'memda_program_grant_check', 'memda_program_grant_consume', 'memda_program_grant_revoke', 'memda_program_publication_hold']) {
    assert.ok(CALLER_IDENTITY_TOOLS.has(name), `${name} is a caller-identity tool`);
    const out = attachDelegateCallerContext({
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name, arguments: { grant_id: 'g-1', parent_agent_session_id: 'forged' } },
    }, 'lane-session-1');
    assert.equal(out.params.arguments.parent_agent_session_id, 'lane-session-1', `${name}: the proxy identity wins over a supplied one`);
  }
});

// The three simple memory tools are the ONE family that must
// refuse an unresolved caller rather than fall back to a supplied session — the id decides whose
// private notes are touched — so the proxy STRIPS a supplied value when its own env resolved none,
// and always overwrites one when it did.
test('the memory tools override a supplied caller identity and strip it when none resolved', () => {
  const { attachDelegateCallerContext, CALLER_IDENTITY_TOOLS, MEMORY_CALLER_TOOLS } = require('../../../llm/worker-mcp-routing');
  const memoryCall = (name) => ({
    jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name, arguments: { query: 'tabs or spaces', parent_agent_session_id: 'forged-session' } },
  });
  for (const name of ['memda_memory_recall', 'memda_memory_read', 'memda_memory_record']) {
    assert.ok(CALLER_IDENTITY_TOOLS.has(name), `${name} carries the caller identity`);
    assert.ok(MEMORY_CALLER_TOOLS.has(name), `${name} is a memory-caller tool`);
    const source = memoryCall(name);
    const injected = attachDelegateCallerContext(source, 'proxy-thread');
    assert.equal(injected.params.arguments.parent_agent_session_id, 'proxy-thread', `${name}: the proxy identity wins`);
    assert.equal(source.params.arguments.parent_agent_session_id, 'forged-session', `${name}: the source message is untouched`);
    // No proxy identity: the claim is removed, so the tool answers caller_unresolved instead of
    // acting as the session the model named.
    const stripped = attachDelegateCallerContext(source, '');
    assert.equal('parent_agent_session_id' in stripped.params.arguments, false, `${name}: a supplied identity is stripped`);
    assert.equal(stripped.params.arguments.query, 'tabs or spaces', `${name}: every other argument survives`);
    // A non-string claim is stripped too (never treated as "leave the message alone").
    const nonString = { ...memoryCall(name), params: { ...memoryCall(name).params, arguments: { parent_agent_session_id: 42 } } };
    assert.equal('parent_agent_session_id' in attachDelegateCallerContext(nonString, '').params.arguments, false, `${name}: a non-string claim is stripped`);
    assert.equal(attachDelegateCallerContext(nonString, 'proxy-thread').params.arguments.parent_agent_session_id, 'proxy-thread');
    // Nothing to change and nothing resolved stays byte-identical (the other tools' contract).
    const clean = { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: { query: 'q', id: 'n1' } } };
    assert.equal(attachDelegateCallerContext(clean, ''), clean);
  }
  // The other caller-identity tools keep their historical behaviour: a supplied value survives an
  // unresolved proxy identity.
  const delegate = { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'memda_delegate_implementation', arguments: { parent_agent_session_id: 'explicit' } } };
  assert.equal(attachDelegateCallerContext(delegate, ''), delegate);
});