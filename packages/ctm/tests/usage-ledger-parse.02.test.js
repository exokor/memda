'use strict';
// Usage-ledger parser tests: the Claude call dedup / prompt rule and
// the Codex record + token_count bases, driven by the synthetic fixtures under
// tests/fixtures/usage-ledger/ (no real transcript content, ids, emails or paths).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  claudeFileIdentity,
  createClaudeFileParser,
  parseClaudeAgentMeta,
  PROMPT_TEXT_LIMIT_BYTES,
  CLAUDE_MARKERS,
} = require('../lib/usage-ledger/claude-parse');
const { createCodexFileParser, CODEX_MARKERS } = require('../lib/usage-ledger/codex-parse');
const { DELEGATION_TOOLS, CLAUDE_PREFIX, MAX_RESULT_TEXT, parseDelegationResult } = require('../lib/usage-ledger/delegation-edge');
const FIXTURE_DIR = path.join(__dirname, 'fixtures', 'usage-ledger');
function readFixture(name) {
  return fs.readFileSync(path.join(FIXTURE_DIR, name), 'utf8')
    .split('\n')
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line));
}
// ---------------------------------------------------------------------------------------------
// (Codex prompt attribution): a current rollout writes its human turns as
// `response_item/message` (the composer `event_msg/user_message` form is not present at all),
// each with an explicit local turn in
// `payload.internal_chat_message_metadata_passthrough.turn_id`. One native turn can carry
// several human messages, so the prompt identity is the source EVENT digest and the native turn
// id is a separate fact.

// Synthetic rollout records only: no real ids, paths or prompt text.
function codexResponseItem(text, { role = 'user', turnId = null, ts = '2026-10-12T13:00:00.000Z', id = null } = {}) {
  return {
    type: 'response_item',
    timestamp: ts,
    payload: {
      type: 'message',
      id: id || `msg_synthetic_${text.length}_${ts}`,
      role,
      content: [{ type: 'input_text', text }],
      ...(turnId
        ? { internal_chat_message_metadata_passthrough: { turn_id: turnId, create_time: ts, content_item_kinds: ['input_text'] } }
        : {}),
    },
  };
}
function codexTokenRecord(responseId, { threadId, sessionId, turnId, rootTurnId = turnId }) {
  return {
    type: 'token_usage_record',
    payload: {
      thread_id: threadId, session_id: sessionId, response_id: responseId,
      turn_id: turnId, root_turn_id: rootTurnId,
      usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 2 },
    },
  };
}
// Feeds records through a parser with REAL source coordinates (what the scanner delivers), so
// the event digest is computed exactly as the canonical importer computes it.
function runCodexRecords(parser, records, start = 100) {
  let offset = start;
  for (const record of records) {
    const end = offset + Buffer.byteLength(JSON.stringify(record)) + 1;
    parser.line(record, offset, end);
    offset = end;
  }
  return offset;
}
// ---------------------------------------------------------------------------------------------
// (delegated-worker prompt attribution): DELEGATION EDGES. An ACCEPTED
// `memda_delegate_implementation` / `memda_resume_worker` call is the ONLY fact that names the
// worker CTM session (and the generation of it) a lead launched, so both parsers record it.
// Synthetic ids and paths only.

const WORKER_CTM_ID = '5e55d66f-5e55-4308-8c26-78f29def8031';
// What the tool returns on an accepted delegation, as the result text carries it.
function delegationResultText(over = {}) {
  return JSON.stringify({
    ctm_session_id: WORKER_CTM_ID,
    generation: 1,
    accepted: true,
    route: 'default',
    ...over,
  });
}
// The MEASURED Codex wire shape: the whole MCP tool item on one `event_msg/item_completed` line.
// `args` is an object on a current rollout and a JSON STRING on some of them; `duration` is the
// call's own elapsed time (`{secs, nanos}`), which is how the line states when the call STARTED.
function codexMcpItem({
  id = 'exec-1', tool = 'memda_delegate_implementation', status = 'completed', server = 'memda',
  text = null, turnId = 'turn-d', threadId = 'thread-d', args = { brief_path: '/synthetic/brief.md' },
  duration = null,
} = {}) {
  return {
    type: 'event_msg',
    timestamp: '2026-10-20T17:16:41.931Z',
    payload: {
      type: 'item_completed',
      thread_id: threadId,
      turn_id: turnId,
      item: {
        type: 'McpToolCall',
        id,
        server,
        tool,
        arguments: args,
        status,
        ...(duration ? { duration } : {}),
        result: text === null ? {} : { content: [{ type: 'text', text }] },
      },
    },
  };
}
// Feeds records with REAL source coordinates, returning each record's start offset.
function feedCodex(parser, records, start = 100) {
  const offsets = [];
  let offset = start;
  for (const record of records) {
    const end = offset + Buffer.byteLength(JSON.stringify(record)) + 1;
    offsets.push(offset);
    parser.line(record, offset, end);
    offset = end;
  }
  return offsets;
}
// A Claude assistant record carrying one MCP tool_use (no usage: the call itself is not the
// subject here).
function claudeToolUse({ id = 'toolu_1', name = 'mcp__memda__memda_delegate_implementation', ts = '2026-10-20T12:00:01.000Z' } = {}) {
  return {
    type: 'assistant',
    requestId: 'req-tool',
    timestamp: ts,
    message: {
      id: `msg_${id}`,
      model: 'claude-opus-4-6',
      stop_reason: 'tool_use',
      content: [{ type: 'tool_use', id, name, input: { brief_path: '/synthetic/brief.md' } }],
    },
  };
}
// The tool_result record that settles a pending tool_use.
function claudeToolResult(toolUseId, content, ts = '2026-10-20T12:00:05.000Z') {
  return {
    type: 'user',
    uuid: `u-result-${toolUseId}`,
    timestamp: ts,
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, content }] },
  };
}
test('an event/response echo collapses to one prompt, across a drain boundary', () => {
  const parser = createCodexFileParser({});
  parser.line({ type: 'session_meta', payload: { session_id: 'sess-e', id: 'thread-e' } }, 0);
  parser.line({ type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-e' } }, 1);
  const text = 'the echoed prompt';
  parser.line({ type: 'event_msg', timestamp: '2026-10-12T16:00:00.000Z', payload: { type: 'user_message', message: text } }, 2, 3);
  const first = parser.drain();
  assert.equal(first.prompts.length, 1);

  // The model-facing copy of the SAME message arrives 2 s later, in the NEXT slice: the
  // importer's own echo policy (codexUserKey + 5 s) applies across the drain boundary.
  runCodexRecords(parser, [codexResponseItem(text, { turnId: 'turn-e', ts: '2026-10-12T16:00:02.000Z' })]);
  const second = parser.drain();
  assert.deepEqual(second.prompts, [], 'a copy of an admitted prompt is not a second prompt');
  assert.equal(second.state.current_prompt_id, first.prompts[0].prompt_id, 'the surviving copy keeps ownership');
  const evidence = JSON.stringify(second.state.prompt_echo);
  assert.equal(evidence.includes('echoed prompt'), false, 'the checkpoint carries hash + time evidence, never text');
  // The evidence key is the FULL sha256 of the importer's key (bounded by entry COUNT,
  // not by key width), so two different prompts cannot share an echo entry by truncation.
  assert.equal(second.state.prompt_echo.length, 1);
  assert.match(second.state.prompt_echo[0].k, /^[0-9a-f]{64}$/);
  assert.equal(second.state.prompt_echo[0].k.length, 64);
  assert.deepEqual(Object.keys(second.state.prompt_echo[0]).sort(), ['k', 't']);

  // Outside the importer's window the same text is a NEW event (the importer keeps both too).
  runCodexRecords(parser, [codexResponseItem(text, { turnId: 'turn-e', ts: '2026-10-12T16:00:30.000Z' })]);
  const third = parser.drain();
  assert.equal(third.prompts.length, 1);
  assert.notEqual(third.prompts[0].prompt_id, first.prompts[0].prompt_id);
});
test('a contradictory explicit identity keeps the native id UNKNOWN and never owns its calls', () => {
  const parser = createCodexFileParser({});
  parser.line({ type: 'session_meta', payload: { session_id: 'sess-x', id: 'thread-x' } }, 0);
  parser.line({ type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-here' } }, 1);
  runCodexRecords(parser, [
    codexResponseItem('a human message with a disagreeing turn', { turnId: 'turn-elsewhere', ts: '2026-10-12T17:00:00.000Z' }),
    codexTokenRecord('resp-x1', { threadId: 'thread-x', sessionId: 'sess-x', turnId: 'turn-here' }),
  ]);
  const batch = parser.drain();
  const [prompt] = batch.prompts;
  assert.equal(batch.prompts.length, 1, 'the human event is still admitted under its own event identity');
  assert.match(prompt.prompt_id, /^codex-prompt:[0-9a-f]{64}$/);
  // No timestamp proximity is used to pick a side: the native correlation is simply UNKNOWN ...
  assert.equal(prompt.native_turn_id, null);
  // ... and the event must NOT own this turn's calls: the fact stays visible, the call stays
  // unresolved rather than being charged to a message the human did not send in this turn.
  assert.equal(batch.state.current_prompt_id, null);
  assert.equal(batch.calls[0].prompt_id, null);
});
test('an explicit root that differs from the local turn wins over the local brief', () => {
  // The measured native-child shape: the file is the CHILD, it declares the parent as its
  // session, and its calls carry the child's local turn beside the PARENT's human turn.
  const childThread = '019f0002-0000-7000-8000-000000000000';
  const parentThread = '019f0001-0000-7000-8000-000000000000';
  const childTurn = '019f0002-1000-7000-8000-000000000000';
  const parentTurn = '019f0001-1000-7000-8000-000000000000';
  const parser = createCodexFileParser({});
  parser.line({ type: 'session_meta', payload: { session_id: parentThread, id: childThread, parent_thread_id: parentThread } }, 0);
  parser.line({ type: 'session_meta', payload: { session_id: parentThread, id: parentThread } }, 1);
  // The copied parent turn, then the child's own turn with its own local brief.
  parser.line({ type: 'event_msg', payload: { type: 'task_started', turn_id: parentTurn } }, 2);
  runCodexRecords(parser, [
    codexResponseItem('the parent human request', { turnId: parentTurn, ts: '2026-10-12T19:00:00.000Z' }),
  ]);
  parser.line({ type: 'event_msg', payload: { type: 'task_started', turn_id: childTurn } }, 3);
  runCodexRecords(parser, [
    codexResponseItem('the child local brief', { turnId: childTurn, ts: '2026-10-12T19:00:10.000Z' }),
    codexTokenRecord('resp-child-1', { threadId: childThread, sessionId: parentThread, turnId: childTurn, rootTurnId: parentTurn }),
  ]);
  const batch = parser.drain();
  // Both facts are retained, each scoped to its OWN owning thread: the copied parent prompt
  // to the parent (so canonical matching still works), the child's brief to the child.
  assert.deepEqual(batch.prompts.map((p) => p.session_id), [parentThread, childThread]);
  assert.deepEqual(batch.prompts.map((p) => p.native_turn_id), [parentTurn, childTurn]);
  const brief = batch.prompts[1];
  // The child's call keeps the PARENT root correlation (a native id the read side resolves), never
  // the child's own local brief, and never the brief's event identity.
  assert.equal(batch.calls[0].prompt_id, parentTurn);
  assert.notEqual(batch.calls[0].prompt_id, brief.prompt_id);
  assert.notEqual(batch.calls[0].prompt_id, brief.native_turn_id);
});
test('the legacy token_count path binds to the admitted human and to nothing without one', () => {
  const parser = createCodexFileParser({});
  const count = (input) => ({ type: 'event_msg', timestamp: '2026-10-12T18:00:01.000Z',
    payload: { type: 'token_count', info: { total_token_usage: { input_tokens: input, output_tokens: 1, total_tokens: input + 1 }, last_token_usage: { input_tokens: input, output_tokens: 1, total_tokens: input + 1 } } } });
  parser.line({ type: 'session_meta', payload: { session_id: 'sess-tc', id: 'thread-tc' } }, 0);
  parser.line({ type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-tc1' } }, 1);
  runCodexRecords(parser, [codexResponseItem('the current human', { turnId: 'turn-tc1', ts: '2026-10-12T18:00:00.000Z' })]);
  parser.line(count(100), 900, 901);
  const bound = parser.drain();
  assert.equal(bound.calls.length, 1);
  assert.equal(bound.calls[0].prompt_id, bound.prompts[0].prompt_id);

  // A new turn with no human yet: absent evidence stays UNLINKED.
  parser.line({ type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-tc2' } }, 902);
  parser.line(count(200), 903, 904);
  const unbound = parser.drain();
  assert.equal(unbound.calls.length, 1);
  assert.equal(unbound.calls[0].prompt_id, null);
});
test('the delegation contract is the two Memda MCP tools, the Claude MCP prefix and the 64 KiB result bound', () => {
  assert.deepEqual(
    [...DELEGATION_TOOLS.entries()],
    [['memda_delegate_implementation', 'delegate'], ['memda_resume_worker', 'resume']],
  );
  assert.equal(CLAUDE_PREFIX, 'mcp__memda__');
  assert.equal(MAX_RESULT_TEXT, 64 * 1024);
});
test('a Codex delegate item_completed yields one edge under its turn\'s own call prompt', () => {
  const parser = createCodexFileParser({ sourcePath: '/synthetic/rollout.jsonl' });
  parser.line({ type: 'session_meta', payload: { session_id: 'sess-d', id: 'thread-d' } }, 0);
  parser.line({ type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-d' } }, 1);
  const offsets = feedCodex(parser, [
    { type: 'event_msg', timestamp: '2026-10-20T17:16:40.000Z', payload: { type: 'user_message', message: 'launch a worker for this' } },
    codexTokenRecord('resp-d1', { threadId: 'thread-d', sessionId: 'sess-d', turnId: 'turn-d' }),
    // The id is written UPPERCASE on the wire: the edge stores the one lowercase spelling every
    // other session id in the ledger uses.
    codexMcpItem({ text: delegationResultText({ ctm_session_id: WORKER_CTM_ID.toUpperCase(), generation: 3 }) }),
  ]);

  const batch = parser.drain();
  assert.equal(batch.delegations.length, 1);
  const [edge] = batch.delegations;
  assert.equal(edge.session_id, 'sess-d');
  assert.equal(edge.call_id, 'exec-1');
  assert.equal(edge.worker_ctm_session_id, WORKER_CTM_ID);
  assert.equal(edge.generation, 3);
  assert.equal(edge.tool, 'delegate');
  assert.equal(edge.ts, Date.parse('2026-10-20T17:16:41.931Z'));
  assert.equal(edge.line_offset, offsets[2]);
  // The edge carries the SAME prompt the turn's own usage call carries.
  assert.equal(batch.calls.length, 1);
  assert.equal(typeof batch.calls[0].prompt_id, 'string');
  assert.equal(edge.prompt_id, batch.calls[0].prompt_id);
  // The drained arrays are reset with the rest of the window.
  assert.deepEqual(parser.drain().delegations, []);
});
test('a refused resume, a transport-timeout result, a failed call and a non-UUID worker yield no edge', () => {
  const parser = createCodexFileParser({ sourcePath: '/synthetic/rollout.jsonl' });
  parser.line({ type: 'session_meta', payload: { session_id: 'sess-x', id: 'thread-x' } }, 0);
  parser.line({ type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-x' } }, 1);
  feedCodex(parser, [
    { type: 'event_msg', timestamp: '2026-10-20T17:00:00.000Z', payload: { type: 'user_message', message: 'resume the worker' } },
    // A resume the worker REFUSED: the field says so explicitly.
    codexMcpItem({ id: 'exec-refused', tool: 'memda_resume_worker', text: delegationResultText({ accepted: false }) }),
    // The MEASURED timeout shape: prose, not JSON at all.
    codexMcpItem({
      id: 'exec-timeout',
      text: 'Memda MCP tool memda_delegate_implementation exceeded its transport deadline: 300000ms',
    }),
    // A failed call, whose result text is a perfectly good result: the STATUS is what refuses it.
    codexMcpItem({ id: 'exec-failed', status: 'failed', text: delegationResultText() }),
    // A resume that never says it was accepted.
    codexMcpItem({ id: 'exec-silent', tool: 'memda_resume_worker', text: delegationResultText({ accepted: undefined }) }),
    // An id that is not a CTM session at all.
    codexMcpItem({ id: 'exec-notuuid', text: delegationResultText({ ctm_session_id: 'not-a-uuid' }) }),
    codexMcpItem({ id: 'exec-gen0', text: delegationResultText({ generation: 0 }) }),
    // Someone else's MCP server: not a Memda delegation.
    codexMcpItem({ id: 'exec-other', server: 'other-server', text: delegationResultText() }),
  ]);
  assert.deepEqual(parser.drain().delegations, []);
});
test('a result text over 64 KiB yields no edge and never throws', () => {
  const text = delegationResultText({ pad: 'x'.repeat(70 * 1024) });
  assert.ok(text.length > MAX_RESULT_TEXT, 'the fixture really is over the bound');

  const parser = createCodexFileParser({});
  feedCodex(parser, [codexMcpItem({ id: 'exec-huge', text })]);
  assert.deepEqual(parser.drain().delegations, []);

  // The pure module is the one owner of every refusal, so it is asserted directly.
  assert.equal(parseDelegationResult('delegate', text), null);
  assert.equal(parseDelegationResult('delegate', 'not json at all'), null);
  assert.equal(parseDelegationResult('delegate', ''), null);
  assert.equal(parseDelegationResult('delegate', null), null);
  assert.equal(parseDelegationResult('delegate', 42), null);
  assert.equal(parseDelegationResult('delegate', 'null'), null);
  assert.deepEqual(
    parseDelegationResult('delegate', delegationResultText()),
    { worker_ctm_session_id: WORKER_CTM_ID, generation: 1 },
  );
  // `delegate` is accepted unless it says otherwise; `resume` must say so.
  assert.deepEqual(
    parseDelegationResult('delegate', JSON.stringify({ ctm_session_id: WORKER_CTM_ID, generation: 1 })),
    { worker_ctm_session_id: WORKER_CTM_ID, generation: 1 },
  );
  assert.equal(parseDelegationResult('resume', JSON.stringify({ ctm_session_id: WORKER_CTM_ID, generation: 1 })), null);
  assert.deepEqual(
    parseDelegationResult('resume', JSON.stringify({ ctm_session_id: WORKER_CTM_ID, generation: 2, accepted: true })),
    { worker_ctm_session_id: WORKER_CTM_ID, generation: 2 },
  );
});
test('a delegate result with NO generation key resolves to generation 1', () => {
  // Legacy ACCEPTED memda_delegate_implementation results written before the `generation`
  // key existed are shaped exactly like this: a ctm_session_id, an accepted flag, and no
  // `generation` key at all.
  const legacyText = JSON.stringify({ ctm_session_id: WORKER_CTM_ID, accepted: true, route: 'default' });
  assert.ok(!('generation' in JSON.parse(legacyText)), 'the legacy fixture really carries no generation key');

  assert.deepEqual(parseDelegationResult('delegate', legacyText), {
    worker_ctm_session_id: WORKER_CTM_ID,
    generation: 1,
  });
  // Even the sparsest possible delegate result (id only) is an edge at generation 1.
  assert.deepEqual(parseDelegationResult('delegate', JSON.stringify({ ctm_session_id: WORKER_CTM_ID })), {
    worker_ctm_session_id: WORKER_CTM_ID,
    generation: 1,
  });
  // The parser still stores the id LOWERCASE for such a result.
  assert.deepEqual(
    parseDelegationResult('delegate', JSON.stringify({ ctm_session_id: WORKER_CTM_ID.toUpperCase() })),
    { worker_ctm_session_id: WORKER_CTM_ID, generation: 1 },
  );
});
test('a PRESENT but invalid generation is still refused, and resume is unchanged', () => {
  // A present value is never silently repaired to 1, whatever its shape.
  for (const generation of [null, '1', 0, 1.5, -1, NaN, true, {}]) {
    assert.equal(
      parseDelegationResult('delegate', JSON.stringify({ ctm_session_id: WORKER_CTM_ID, generation })),
      null,
      `delegate generation ${JSON.stringify(generation)} is not a positive integer`,
    );
  }
  // `resume` names an EXISTING generation: it must carry an integer, so no default applies.
  assert.equal(parseDelegationResult('resume', JSON.stringify({ ctm_session_id: WORKER_CTM_ID, accepted: true })), null);
  assert.equal(parseDelegationResult('resume', JSON.stringify({ ctm_session_id: WORKER_CTM_ID, accepted: true, generation: null })), null);
  // A REFUSED delegate has no edge, generation or not.
  assert.equal(parseDelegationResult('delegate', JSON.stringify({ ctm_session_id: WORKER_CTM_ID, accepted: false })), null);
});
test('a Claude tool_use and its tool_result settle in a LATER slice, string and array content alike', () => {
  // The result arrives in a second SLICE, so the pending call has to survive the checkpoint.
  const state = {};
  const first = createClaudeFileParser({ sessionId: 's1', agentId: '', state });
  first.line({ type: 'user', uuid: 'u-brief', promptId: 'p-brief', timestamp: '2026-10-20T12:00:00.000Z', message: { role: 'user', content: 'delegate this brief' } }, 0);
  first.line(claudeToolUse(), 1);
  assert.deepEqual(first.drain().delegations, [], 'a call whose result has not arrived is not an edge');

  const second = createClaudeFileParser({ sessionId: 's1', agentId: '', state });
  second.line(claudeToolResult('toolu_1', delegationResultText({ generation: 2 })), 2);
  const batch = second.drain();
  assert.equal(batch.delegations.length, 1);
  const [edge] = batch.delegations;
  assert.equal(edge.session_id, 's1');
  assert.equal(edge.call_id, 'toolu_1');
  assert.equal(edge.prompt_id, 'p-brief', 'the prompt the CALL ran under, captured at call time');
  assert.equal(edge.tool, 'delegate');
  assert.equal(edge.generation, 2);
  assert.equal(edge.ts, Date.parse('2026-10-20T12:00:01.000Z'), 'the call line\'s own timestamp');
  assert.equal(edge.line_offset, 2, 'the line the RESULT was read from');
  // A settled call is consumed ONCE: replaying the result record is not a second edge.
  const third = createClaudeFileParser({ sessionId: 's1', agentId: '', state });
  third.line(claudeToolResult('toolu_1', delegationResultText()), 2);
  assert.deepEqual(third.drain().delegations, []);

  // The SAME result content written as an ARRAY of text blocks: the text is their join, so a
  // JSON document split across blocks still parses.
  const arrayState = {};
  const arrayFirst = createClaudeFileParser({ sessionId: 's1', agentId: '', state: arrayState });
  arrayFirst.line(claudeToolUse({ id: 'toolu_2', name: 'mcp__memda__memda_resume_worker' }), 0);
  arrayFirst.drain();
  const arraySecond = createClaudeFileParser({ sessionId: 's1', agentId: '', state: arrayState });
  arraySecond.line(claudeToolResult('toolu_2', [
    { type: 'text', text: `{"ctm_session_id":"${WORKER_CTM_ID}",` },
    { type: 'text', text: '"generation":4,"accepted":true}' },
    { type: 'image', source: { type: 'base64', data: 'ignored' } },
  ]), 1);
  const arrayBatch = arraySecond.drain();
  assert.equal(arrayBatch.delegations.length, 1);
  assert.equal(arrayBatch.delegations[0].tool, 'resume');
  assert.equal(arrayBatch.delegations[0].worker_ctm_session_id, WORKER_CTM_ID);
  assert.equal(arrayBatch.delegations[0].generation, 4);
});
test('a delegate in a Claude SUBAGENT file yields an edge with a null prompt_id', () => {
  const state = {};
  const first = createClaudeFileParser({ sessionId: 's1', agentId: 'agentA', state });
  first.line(claudeToolUse({ id: 'toolu_sub' }), 0);
  assert.equal(state.pending_delegations.toolu_sub.prompt_id, null, 'a subagent file has no human prompt to bind');

  const second = createClaudeFileParser({ sessionId: 's1', agentId: 'agentA', state });
  second.line(claudeToolResult('toolu_sub', delegationResultText()), 1);
  const batch = second.drain();
  assert.equal(batch.delegations.length, 1);
  assert.equal(batch.delegations[0].prompt_id, null);
  assert.equal(batch.delegations[0].session_id, 's1');
  assert.equal(batch.delegations[0].call_id, 'toolu_sub');
});
test('the pending delegation checkpoint is bounded at 256 entries and counts every eviction', () => {
  const state = {};
  const parser = createClaudeFileParser({ sessionId: 's1', agentId: '', state });
  for (let i = 0; i < 300; i += 1) parser.line(claudeToolUse({ id: `toolu_${i}` }), i);
  parser.drain();

  const pendingKeys = Object.keys(state.pending_delegations);
  assert.equal(pendingKeys.length, 256, 'the checkpoint never grows past the limit');
  assert.equal(state.delegations_evicted, 44, 'every eviction is counted, never silent');
  assert.equal(pendingKeys[0], 'toolu_44', 'the OLDEST insertion is the one evicted');
  assert.equal(pendingKeys[255], 'toolu_299');
});
// ---------------------------------------------------------------------------
// Both parsers also emit the LAUNCH ATTEMPT -- the call itself, recorded
// before anything is known about its result. When the MCP transport deadline eats the result (a
// Codex `exec-…` call, a Claude `memda_resume_worker`) the worker still started, so the
// attempt is the only durable record of the launch in the lead's transcript.
// ---------------------------------------------------------------------------

test('a Claude delegate call records an attempt at the CALL, even when the result is a lost deadline', () => {
  const state = {};
  const first = createClaudeFileParser({ sessionId: 's1', agentId: '', state });
  first.line({ type: 'user', uuid: 'u-brief', promptId: 'p-brief', timestamp: '2026-10-20T12:00:00.000Z', message: { role: 'user', content: 'delegate this brief' } }, 10);
  first.line(claudeToolUse({ id: 'toolu_dead', ts: '2026-10-20T12:00:01.000Z' }), 20);
  const atCall = first.drain();
  assert.equal(atCall.attempts.length, 1, 'the launch is recorded at the call, before any result');
  assert.deepEqual(atCall.attempts[0], {
    session_id: 's1',
    call_id: 'toolu_dead',
    prompt_id: 'p-brief',
    tool: 'delegate',
    // The argument that names WHAT was launched, spelled exactly as the call wrote it.
    arg_key: '/synthetic/brief.md',
    ts: Date.parse('2026-10-20T12:00:01.000Z'),
    line_offset: 20,
  });
  assert.deepEqual(atCall.delegations, [], 'a call whose result has not arrived is not an edge');

  // One shape: the proxy deadline expired, so the tool_result carries PROSE (is_error) instead of
  // the accepted JSON. No edge -- and the attempt is still on record.
  const second = createClaudeFileParser({ sessionId: 's1', agentId: '', state });
  second.line({
    type: 'user',
    uuid: 'u-result-toolu_dead',
    timestamp: '2026-10-20T12:00:31.000Z',
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_dead', is_error: true,
      content: 'Memda MCP tool memda_delegate_implementation exceeded its transport deadline: 30000ms' }] },
  }, 30);
  const settled = second.drain();
  assert.deepEqual(settled.delegations, [], 'a deadline result proves no accepted delegation');
  assert.deepEqual(settled.attempts, [], 'the attempt belongs to the slice that read the CALL, not the result');

  // A subagent file has no human prompt to bind, exactly as its edge does not.
  const sub = createClaudeFileParser({ sessionId: 's1', agentId: 'agentA' });
  sub.line(claudeToolUse({ id: 'toolu_sub' }), 0);
  assert.equal(sub.drain().attempts[0].prompt_id, null);

  // A resume names its worker, LOWERCASE -- the one spelling every session id in the ledger uses.
  const resume = createClaudeFileParser({ sessionId: 's1', agentId: '' });
  resume.line({
    type: 'assistant', requestId: 'req-r', timestamp: '2026-10-20T12:00:01.000Z',
    message: { id: 'msg_r', model: 'claude-opus-4-6', stop_reason: 'tool_use', content: [{
      type: 'tool_use', id: 'toolu_r', name: 'mcp__memda__memda_resume_worker',
      input: { ctm_session_id: WORKER_CTM_ID.toUpperCase() },
    }] },
  }, 0);
  assert.deepEqual(resume.drain().attempts[0], {
    session_id: 's1', call_id: 'toolu_r', prompt_id: null, tool: 'resume',
    arg_key: WORKER_CTM_ID, ts: Date.parse('2026-10-20T12:00:01.000Z'), line_offset: 0,
  });

  // The drained array is reset with the rest of the window (a second drain is empty, never a repeat).
  assert.deepEqual(first.drain().attempts, []);
});
test('a FAILED Codex MCP item still yields an attempt, timestamped at the CALL START', () => {
  const parser = createCodexFileParser({ sourcePath: '/synthetic/rollout.jsonl' });
  parser.line({ type: 'session_meta', payload: { session_id: 'sess-d', id: 'thread-d' } }, 0);
  parser.line({ type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-d' } }, 1);
  const offsets = feedCodex(parser, [
    { type: 'event_msg', timestamp: '2026-10-20T17:16:40.000Z', payload: { type: 'user_message', message: 'launch a worker for this' } },
    codexTokenRecord('resp-d1', { threadId: 'thread-d', sessionId: 'sess-d', turnId: 'turn-d' }),
    codexMcpItem({
      id: 'exec-timeout',
      status: 'failed',
      // The MEASURED item: the whole call on one line, its result a transport-deadline string.
      duration: { secs: 1, nanos: 3940541 },
      text: 'Memda MCP tool memda_delegate_implementation exceeded its transport deadline: 300000ms',
    }),
  ]);
  const batch = parser.drain();
  const completed = Date.parse('2026-10-20T17:16:41.931Z');
  assert.deepEqual(batch.delegations, [], 'a failed call is not an accepted edge');
  assert.equal(batch.attempts.length, 1);
  assert.deepEqual(batch.attempts[0], {
    session_id: 'sess-d',
    call_id: 'exec-timeout',
    // The attempt carries the SAME prompt the turn's own usage call carries.
    prompt_id: batch.calls[0].prompt_id,
    tool: 'delegate',
    arg_key: '/synthetic/brief.md',
    // The completion instant minus the call's own duration (1 s + 3.940541 ms = 1003.940541 ms),
    // FLOORED to whole ms: the call began at `completed - 1004`, never a millisecond later.
    ts: Math.floor(completed - (1000 + 3940541 / 1e6)),
    line_offset: offsets[2],
  });
  assert.equal(batch.attempts[0].ts, completed - 1004, 'the fractional millisecond floors, it does not round');

  // The OTHER wire shape: `arguments` stored as a JSON string (a serialized JSON-RPC params object).
  // The key is read through the one shared parser, so the attempt is identical -- and with no
  // duration on the item the completion instant is the only instant the record proves.
  const stringArgs = createCodexFileParser({ sourcePath: '/synthetic/rollout.jsonl' });
  stringArgs.line({ type: 'session_meta', payload: { session_id: 'sess-s', id: 'thread-s' } }, 0);
  feedCodex(stringArgs, [
    codexMcpItem({ id: 'exec-str', args: JSON.stringify({ brief_path: '/synthetic/brief.md' }), text: delegationResultText() }),
  ]);
  const stringBatch = stringArgs.drain();
  assert.equal(stringBatch.attempts.length, 1);
  assert.equal(stringBatch.attempts[0].arg_key, '/synthetic/brief.md');
  assert.equal(stringBatch.attempts[0].session_id, 'sess-s');
  assert.equal(stringBatch.attempts[0].ts, completed);
  assert.equal(stringBatch.delegations.length, 1, 'an accepted result on the same line still yields its edge');

  // A malformed or non-string argument carries NO key (never a coerced one), while the attempt --
  // the evidence the call happened -- is still written.
  for (const args of ['not json', 42, null, { ctm_session_id: 7 }]) {
    const odd = createCodexFileParser({ sourcePath: '/synthetic/rollout.jsonl' });
    feedCodex(odd, [codexMcpItem({ id: 'exec-odd', args, text: delegationResultText() })]);
    const oddBatch = odd.drain();
    assert.equal(oddBatch.attempts.length, 1, `arguments ${JSON.stringify(args)} still proves the call`);
    assert.equal(oddBatch.attempts[0].arg_key, null, `arguments ${JSON.stringify(args)} carries no key`);
  }

  // Another MCP server is not a Memda delegation: neither an attempt nor an edge.
  const other = createCodexFileParser({ sourcePath: '/synthetic/rollout.jsonl' });
  feedCodex(other, [codexMcpItem({ id: 'exec-other', server: 'other-server', text: delegationResultText() })]);
  assert.deepEqual(other.drain().attempts, []);

  // A non-delegation Memda tool is not an attempt either.
  const nonDelegation = createCodexFileParser({ sourcePath: '/synthetic/rollout.jsonl' });
  feedCodex(nonDelegation, [codexMcpItem({ id: 'exec-tool', tool: 'memda_lookup_context' })]);
  assert.deepEqual(nonDelegation.drain().attempts, []);
});
test('drain().observed lists the ids a slice SAW, and the next slice starts empty', () => {
  // `observed` is the decision input: the vendor ids whose rows this slice read. Responses and
  // tool_use ids are evidence of PRESENCE -- a record the reading makes nothing of (a record with no
  // usage) still proves its own row is there, which is why they are collected before the admission
  // rules run.
  const parser = createClaudeFileParser({ sessionId: 's1', agentId: '' });
  let offset = 0;
  for (const record of readFixture('claude-main.jsonl')) {
    parser.line(record, offset);
    offset += 1;
  }
  const batch = parser.drain();

  assert.deepEqual([...batch.observed.responses].sort(), ['msg_aaa', 'msg_bbb'],
    'every assistant message id, whether or not the record had usage');
  // Prompts are the exception: an id counts only when the parser ACCEPTED the row as a prompt.
  // Later rows of a turn carry the same promptId, so observing every record's id would let a
  // surviving tool_result row "observe" a prompt whose own row the vendor cut, and the EOF sweep
  // would then delete the prompt fact. Here u_a/pA is the only accepted prompt row: the
  // task-notification row u_n/pN and the tool_result-only row u_tr observe nothing.
  assert.deepEqual([...batch.observed.prompts], ['pA'],
    'only the accepted prompt row -- not pN (a notification), not u_tr (a tool_result)');
  assert.deepEqual([...batch.observed.toolUses].sort(), ['toolu_spawn'], 'every tool_use block id');

  // De-duplicated within the slice: three lines carry msg_aaa, one id.
  assert.equal(batch.observed.responses.filter((id) => id === 'msg_aaa').length, 1);

  // A slice boundary is a clean slate: ids belong to the slice that read them, never to the pass.
  parser.line({ type: 'assistant', requestId: 'req_next', timestamp: '2026-10-12T10:01:00.000Z',
    message: { id: 'msg_next', model: 'claude-opus-4-6', stop_reason: 'end_turn',
      content: [{ type: 'tool_use', id: 'toolu_next', name: 'Bash', input: {} }],
      usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } }, offset);
  const next = parser.drain();
  assert.deepEqual(next.observed.responses, ['msg_next']);
  assert.deepEqual(next.observed.toolUses, ['toolu_next']);
  assert.deepEqual(next.observed.prompts, []);

  // An empty slice observes nothing, and nothing is carried over.
  assert.deepEqual(parser.drain().observed, { responses: [], prompts: [], toolUses: [] });

  // The ids are NOT persisted in the checkpoint state: a resume must not re-decide a delete from
  // the reading of a previous slice.
  assert.equal(Object.prototype.hasOwnProperty.call(next.state, 'observed'), false);
});
