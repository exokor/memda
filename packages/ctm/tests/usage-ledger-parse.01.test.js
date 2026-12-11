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
const { providerMessageDigestFor } = require('../lib/conversation-provider-message-identity');
const FIXTURE_DIR = path.join(__dirname, 'fixtures', 'usage-ledger');
function readFixture(name) {
  return fs.readFileSync(path.join(FIXTURE_DIR, name), 'utf8')
    .split('\n')
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line));
}
// Feeds the already-parsed records through a parser and returns the drained batch.
function runClaude(name, options) {
  const parser = createClaudeFileParser(options);
  for (const record of readFixture(name)) parser.line(record, 0);
  return parser.drain();
}
function runCodex(name) {
  const parser = createCodexFileParser({});
  let offset = 0;
  for (const record of readFixture(name)) { parser.line(record, offset); offset += 1; }
  return parser.drain();
}
// A Codex forked rollout copies the parent's session_meta and history ahead of
// its own turns. The file owner is the FIRST session_meta; each turn resolves to its
// thread by UUIDv7 ordering; a copied token_count keys on its cumulative total, so the
// same block keys identically in every fork and is stored once.
//
// The ledger stores the SESSION ROOT's calls under agent_id '' (the main
// agent), matching the Claude parser / read model / page. A fork's session_id is its
// TREE root (here the parent), so the copied parent block maps to '' and to '' as an
// agent row; the child keeps its own id and nests directly under ''.
const FORK_PARENT = '019f0001-0000-7000-8000-000000000000';
const FORK_CHILD = '019f0002-0000-7000-8000-000000000000';
const FORK_CHILD2 = '019f0003-0000-7000-8000-000000000000';
// --- Response identity + prompt provenance ---

// MEASURED ROOT CAUSE: six historical GLM Claude-format transcripts carry 2,123
// assistant usage records (1,578 distinct message ids) and NO requestId at all, so the old
// admission rule (`record.requestId` + a `msg_` prefix) discarded every one of them. What is
// measured is the MISSING requestId -- not how the provider spells its ids -- so the fixture
// below pins that, and the id is deliberately not `msg_`-prefixed to pin the no-prefix rule
// at the same time.
function glmAssistant({ id, ts, output, stopReason = 'end_turn', model = 'glm-5-3' }) {
  return {
    type: 'assistant',
    timestamp: ts,
    message: {
      id,
      model,
      stop_reason: stopReason,
      content: [{ type: 'text', text: 'ok' }],
      usage: { input_tokens: 1200, output_tokens: output, cache_read_input_tokens: 900, cache_creation_input_tokens: 0 },
    },
  };
}
// A prompt the user sent while a turn was running is written as an attachment row
// (`attachment.type === 'queued_command'`), not as a `type:"user"` record.
function queuedCommand({ uuid, prompt, ts, sourceUuid, extra = {} }) {
  return {
    type: 'attachment',
    uuid,
    timestamp: ts,
    sessionId: 's1',
    attachment: {
      type: 'queued_command',
      commandMode: 'prompt',
      prompt,
      timestamp: ts,
      source_uuid: sourceUuid,
      origin: { kind: 'human' },
      ...extra,
    },
  };
}
// ---------------------------------------------------------------------------------------------
// A current rollout writes its human turns as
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
test('one message id on three lines collapses to one call with the max output', () => {
  const { calls } = runClaude('claude-main.jsonl', { sessionId: 's1', agentId: '' });
  const aaa = calls.filter((c) => c.call_key === 'claude:s1::msg_aaa');
  assert.equal(aaa.length, 1);
  assert.equal(aaa[0].output, 812);
  assert.equal(aaa[0].output_final, 1);
  assert.equal(aaa[0].provider, 'claude');
  assert.equal(aaa[0].session_id, 's1');
  assert.equal(aaa[0].basis, 'record');
});
test('a subagent call with null stop_reason has output_final 0 and null prompt_id', () => {
  const { calls } = runClaude('claude-subagent.jsonl', { sessionId: 's1', agentId: 'agentA' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].output_final, 0);
  assert.equal(calls[0].prompt_id, null);
  assert.equal(calls[0].agent_id, 'agentA');
  assert.equal(calls[0].input, 2000);
  assert.equal(calls[0].cache_read, 1500);
});
test('a task-notification line does not move the human prompt; tool_result lines change nothing', () => {
  const parser = createClaudeFileParser({ sessionId: 's1', agentId: '' });
  for (const record of readFixture('claude-main.jsonl')) parser.line(record, 0);
  const batch = parser.drain();

  const calls = batch.calls.filter((c) => c.provider === 'claude');
  const byKey = new Map(calls.map((c) => [c.call_key, c]));
  assert.equal(byKey.get('claude:s1::msg_aaa').prompt_id, 'pA');
  assert.equal(byKey.get('claude:s1::msg_bbb').prompt_id, 'pA');
  assert.equal(batch.state.current_prompt_id, 'pA');

  // The human line u_a is the only prompt; pN never becomes the current prompt.
  assert.equal(batch.prompts.length, 1);
  assert.equal(batch.prompts[0].prompt_id, 'pA');
});
test('a Codex record uses non-cached input and the latest turn_context model', () => {
  const { calls, prompts } = runCodex('codex-record.jsonl');
  assert.equal(calls.length, 1);
  const call = calls[0];
  assert.equal(call.call_key, 'codex:resp_1');
  assert.equal(call.input, 200);
  assert.equal(call.cache_read, 800);
  assert.equal(call.cache_write_5m, 100);
  assert.equal(call.output, 50);
  assert.equal(call.reasoning, 12);
  assert.equal(call.model, 'gpt-5.6-terra');
  // This fixture's explicit root turn DIFFERS from its local turn (task_started
  // `turn_attribution.turn_id = turn-1` vs `root_turn_id = root-turn-1`) and its record repeats
  // that root, so the call keeps the explicit NATIVE root correlation -- it is the
  // parent-turn evidence, not the local turn's event identity. The event mapping for an
  // own-root turn (root === local) is asserted below.
  assert.equal(prompts.length, 1);
  assert.equal(call.prompt_id, 'root-turn-1');
  // The admitted fact still carries BOTH identities, each in its own column.
  assert.match(prompts[0].prompt_id, /^codex-prompt:[0-9a-f]{64}$/);
  assert.equal(prompts[0].native_turn_id, 'turn-1');
  assert.equal(call.basis, 'record');
  assert.equal(call.output_final, 1);
});
test('a token_count-only file yields basis token_count, skipping the repeat and info:null', () => {
  const { calls } = runCodex('codex-token-count.jsonl');
  assert.equal(calls.length, 2);
  for (const call of calls) assert.equal(call.basis, 'token_count');
  // The second event repeats the first total: only the first and the third are kept.
  assert.equal(calls[0].input, 80);
  assert.equal(calls[1].input, 180);
  // This fixture admits no human event, so the legacy path is UNRESOLVED -- never the
  // native turn id, and never a stale prompt from another turn.
  assert.equal(calls[0].prompt_id, null);
  assert.equal(calls[0].session_id, 'sess-tc');
  assert.equal(calls[0].agent_id, 'thread-tc');
});
test('once a token_usage_record arrives, later token_count events are ignored', () => {
  const parser = createCodexFileParser({});
  const meta = { type: 'session_meta', payload: { session_id: 'sess-x', id: 'thread-x' } };
  const turn = { type: 'turn_context', payload: { turn_id: 't', root_turn_id: 'rt', model: 'gpt-5.6-terra' } };
  const count = { type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 5 }, last_token_usage: { input_tokens: 5, output_tokens: 1 } } } };
  const record = { type: 'token_usage_record', payload: { thread_id: 'thread-x', response_id: 'resp-x', usage: { input_tokens: 100, cached_input_tokens: 0, output_tokens: 9 } } };

  parser.line(meta, 0);
  parser.line(turn, 1);
  parser.line(count, 2);
  parser.line(record, 3);
  parser.line(count, 4);
  const { calls } = parser.drain();

  assert.equal(calls.length, 2);
  assert.equal(calls[0].basis, 'token_count');
  assert.equal(calls[1].basis, 'record');
});
test('claudeFileIdentity classifies main, .bak, subagent, workflow subagent and non-matching paths', () => {
  assert.deepEqual(
    claudeFileIdentity('/home/u/.claude/projects/-proj/abcd-1234.jsonl'),
    { provider: 'claude', sessionId: 'abcd-1234', agentId: '' },
  );
  assert.deepEqual(
    claudeFileIdentity('/home/u/.claude/projects/-proj/abcd-1234.jsonl.bak'),
    { provider: 'claude', sessionId: 'abcd-1234', agentId: '' },
  );
  assert.deepEqual(
    claudeFileIdentity('/home/u/.claude/projects/-proj/abcd-1234/subagents/agent-xyz.jsonl'),
    { provider: 'claude', sessionId: 'abcd-1234', agentId: 'xyz' },
  );
  assert.deepEqual(
    claudeFileIdentity('/home/u/.claude/projects/-proj/abcd-1234/subagents/workflows/wf-1/agent-deep.jsonl'),
    { provider: 'claude', sessionId: 'abcd-1234', agentId: 'deep' },
  );
  assert.equal(claudeFileIdentity('/home/u/notes.txt'), null);
  assert.equal(claudeFileIdentity('/home/u/.claude/projects/-proj/nested/agent-x.jsonl'), null);
});
test('cost-state latest wins and only for main files', () => {
  const batch = runClaude('claude-main.jsonl', { sessionId: 's1', agentId: '' });
  assert.equal(batch.reported.total_cost_usd, 2.5);
  assert.equal(batch.reported.session_id, 's1');
  assert.equal(JSON.parse(batch.reported.model_usage_json)['claude-opus-4-6'].inputTokens, 20);

  const sub = createClaudeFileParser({ sessionId: 's1', agentId: 'agentA' });
  sub.line({ type: 'cost-state', totalCostUSD: 9 }, 0);
  assert.equal(sub.drain().reported, null);
});
test('an Agent tool_use spawn is captured with the current human prompt', () => {
  const batch = runClaude('claude-main.jsonl', { sessionId: 's1', agentId: '' });
  assert.equal(batch.spawns.length, 1);
  assert.deepEqual(batch.spawns[0], { session_id: 's1', tool_use_id: 'toolu_spawn', prompt_id: 'pA' });
});
test('state carried across two parser instances (two passes) keeps the prompt', () => {
  const state = {};
  const first = createClaudeFileParser({ sessionId: 's1', agentId: '', state });
  first.line({ type: 'user', uuid: 'u1', promptId: 'p1', message: { role: 'user', content: 'hi' } }, 0);
  first.drain();
  assert.equal(state.current_prompt_id, 'p1');

  const second = createClaudeFileParser({ sessionId: 's1', agentId: '', state });
  second.line({
    type: 'assistant',
    requestId: 'req_p2',
    message: { id: 'msg_p2', model: 'claude-opus-4-6', stop_reason: 'end_turn', content: [], usage: { input_tokens: 1, output_tokens: 1 } },
  }, 10);
  const batch = second.drain();
  assert.equal(batch.calls.length, 1);
  assert.equal(batch.calls[0].prompt_id, 'p1');
  assert.equal(batch.state, state);
});
test('drain clears the accumulated arrays but keeps state identity', () => {
  const parser = createClaudeFileParser({ sessionId: 's1', agentId: '' });
  parser.line({ type: 'assistant', requestId: 'r', message: { id: 'msg_z', model: 'm', stop_reason: 'end_turn', content: [], usage: { input_tokens: 1, output_tokens: 1 } } }, 0);
  const first = parser.drain();
  assert.equal(first.calls.length, 1);
  const second = parser.drain();
  assert.equal(second.calls.length, 0);
  assert.equal(second.state, first.state);
});
test('parseClaudeAgentMeta returns the Agent row shape', () => {
  const row = parseClaudeAgentMeta(
    { agentType: 'Explore', description: 'find the thing', toolUseId: 'toolu_123', spawnDepth: 1 },
    { sessionId: 's1', agentId: 'agentA' },
  );
  assert.deepEqual(row, {
    session_id: 's1',
    agent_id: 'agentA',
    parent_agent_id: null,
    parent_tool_use_id: 'toolu_123',
    agent_type: 'Explore',
    description: 'find the thing',
  });
  const empty = parseClaudeAgentMeta({}, { sessionId: 's1', agentId: 'a' });
  assert.equal(empty.parent_tool_use_id, null);
  assert.equal(empty.agent_type, null);
  assert.equal(empty.description, null);
});
test('the exported marker sets match the scanner prefilter contract', () => {
  assert.deepEqual(CLAUDE_MARKERS, ['"usage"', '"type":"user"', '"cost-state"', '"tool_use"', '"queued_command"']);
  // `response_item` is the ACTUAL human-message representation of a current rollout, so
  // the prefilter must admit it -- the parser is what decides which of those lines is a prompt.
  assert.deepEqual(CODEX_MARKERS, ['"session_meta"', '"turn_context"', '"token_usage_record"', '"token_count"', '"task_started"', '"user_message"', '"response_item"', '"McpToolCall"']);
});
// The response ID (not the requestId, and not a `msg_` prefix) is what admits a call.
test('admits any nonempty response id, excludes a synthetic model and an empty id', () => {
  const parser = createClaudeFileParser({ sessionId: 's1', agentId: '' });
  parser.line({ type: 'assistant', requestId: 'r1', message: { id: 'msg_syn', model: '<synthetic>', stop_reason: 'end_turn', content: [], usage: { input_tokens: 1, output_tokens: 1 } } }, 0);
  parser.line({ type: 'assistant', requestId: 'r2', message: { id: '', model: 'm', stop_reason: 'end_turn', content: [], usage: { input_tokens: 1, output_tokens: 1 } } }, 1);
  parser.line({ type: 'assistant', requestId: 'r3', message: { id: '   ', model: 'm', stop_reason: 'end_turn', content: [], usage: { input_tokens: 1, output_tokens: 1 } } }, 2);
  parser.line({ type: 'assistant', requestId: 'r4', message: { id: 'msg_usage_less', model: 'm', stop_reason: 'end_turn', content: [] } }, 3);
  assert.equal(parser.drain().calls.length, 0);

  // A non-`msg_` id with no requestId IS a call.
  const bare = createClaudeFileParser({ sessionId: 's1', agentId: '' });
  bare.line({ type: 'assistant', message: { id: 'notmsg', model: 'm', stop_reason: 'end_turn', content: [], usage: { input_tokens: 1, output_tokens: 1 } } }, 4);
  const { calls } = bare.drain();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].call_key, 'claude:s1::notmsg');
});
test('codex emits one agent row with the parent thread from session_meta', () => {
  const { agents } = runCodex('codex-record.jsonl');
  assert.equal(agents.length, 1);
  assert.deepEqual(agents[0], {
    session_id: 'sess-root',
    agent_id: 'thread-root',
    parent_agent_id: 'thread-parent',
    parent_tool_use_id: null,
    agent_type: 'Example Agent the 2nd',
    description: '/root/x',
  });
});
test('codex user_message emits an event-identified prompt with the native turn id beside it', () => {
  const { prompts } = runCodex('codex-record.jsonl');
  assert.equal(prompts.length, 1);
  // Identity is the source EVENT (`codex-prompt:<event digest>`); the native turn
  // id is stored BESIDE it, because one native turn can carry several human messages.
  assert.match(prompts[0].prompt_id, /^codex-prompt:[0-9a-f]{64}$/);
  assert.equal(prompts[0].prompt_id, `codex-prompt:${prompts[0].source_event_digest}`);
  assert.equal(prompts[0].native_turn_id, 'turn-1');
  // The fact is scoped to the THREAD THAT OWNS the turn, never the file's declared
  // (billing) session_id. For a ROOT session those are the same value, so canonical matching is
  // unchanged; this synthetic file declares a different one, and the owning thread is the truth.
  assert.equal(prompts[0].session_id, 'thread-root');
  assert.equal(prompts[0].preview, 'please do the thing');
  assert.equal(prompts[0].kind, 'human');
});
// Prompt previews are bounded at 400 Unicode code points (a surrogate pair counts once).
test('codex prompt preview is truncated to 400 code points', () => {
  const parser = createCodexFileParser({});
  parser.line({ type: 'session_meta', payload: { session_id: 's', id: 't' } }, 0);
  parser.line({ type: 'event_msg', payload: { type: 'task_started', turn_attribution: { root_turn_id: 'rt' } } }, 1);
  const long = 'a'.repeat(500) + '\u{1F600}\u{1F600}';
  parser.line({ type: 'event_msg', payload: { type: 'user_message', message: long } }, 2);
  const { prompts } = parser.drain();
  assert.equal(prompts.length, 1);
  assert.equal(Array.from(prompts[0].preview).length, 400);
});
test('a forked rollout attributes copied parent turns to the main agent and own turns to the child', () => {
  const { calls, agents } = runCodex('codex-forked.jsonl');
  assert.equal(calls.length, 4);

  // The copied parent block belongs to the SESSION ROOT -> agent_id '' (the main agent).
  const parentCalls = calls.filter((c) => c.agent_id === '');
  const childCalls = calls.filter((c) => c.agent_id === FORK_CHILD);
  assert.equal(parentCalls.length, 2, 'the copied parent block is two main-agent calls');
  assert.equal(childCalls.length, 2, "the child's own turns are two calls");
  for (const call of calls) {
    assert.equal(call.basis, 'token_count');
    // session_id stays the file-tree root (the parent), never the child's own id.
    assert.equal(call.session_id, FORK_PARENT);
  }

  // The agent row describes the FILE OWNER (the child); the parent IS the session root,
  // so parent_agent_id collapses to '' and the child nests directly under the main agent.
  assert.equal(agents.length, 1);
  assert.equal(agents[0].agent_id, FORK_CHILD);
  assert.equal(agents[0].parent_agent_id, '');
  assert.equal(agents[0].parent_tool_use_id, null);
  assert.equal(agents[0].agent_type, 'Example Agent');
});
test('the copied parent calls key identically across two forks of the same parent', () => {
  const first = runCodex('codex-forked.jsonl');
  const second = runCodex('codex-forked-2.jsonl');

  // The copied block is stored under the main agent ('') in both forks.
  const parentKeys = (batch) => batch.calls.filter((c) => c.agent_id === '').map((c) => c.call_key).sort();
  assert.equal(parentKeys(first).length, 2);
  assert.deepEqual(parentKeys(second), parentKeys(first), 'the copied block is content-keyed, so it collides across forks');

  // Each child's own calls are distinct (different thread and totals).
  const childKeysFirst = first.calls.filter((c) => c.agent_id === FORK_CHILD).map((c) => c.call_key);
  const childKeysSecond = second.calls.filter((c) => c.agent_id === FORK_CHILD2).map((c) => c.call_key);
  assert.equal(childKeysFirst.length, 2);
  assert.equal(childKeysSecond.length, 1);
  for (const key of childKeysSecond) assert.ok(!childKeysFirst.includes(key), 'child calls never collide with another child');

  // The call_key still carries the REAL turn owner (the parent thread), not ''.
  for (const key of parentKeys(first)) assert.ok(key.includes(`:${FORK_PARENT}:`), 'keys keep the real thread id');

  // The second fork's agent row is ITS child, not the first fork's.
  assert.equal(second.agents[0].agent_id, FORK_CHILD2);
});
test('a root (non-fork) rollout stores its calls under the main agent and emits no agent row', () => {
  // A root rollout has session_id === its own thread id: the main agent.
  const parser = createCodexFileParser({});
  const sessionId = '019f0010-0000-7000-8000-000000000000';
  parser.line({ type: 'session_meta', payload: { session_id: sessionId, id: sessionId } }, 0);
  parser.line({ type: 'turn_context', payload: { model: 'gpt-5.6-sol' } }, 1);
  parser.line({ type: 'event_msg', payload: { type: 'task_started', turn_id: '019f0010-1000-7000-8000-000000000000', turn_attribution: { turn_id: '019f0010-1000-7000-8000-000000000000', root_turn_id: '019f0010-1000-7000-8000-000000000000' } } }, 2);
  parser.line({ type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 }, last_token_usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 } } } }, 3);
  // A token_usage_record path on the SAME root thread also maps to ''.
  parser.line({ type: 'token_usage_record', payload: { thread_id: sessionId, session_id: sessionId, response_id: 'resp-root', usage: { input_tokens: 5, cached_input_tokens: 0, output_tokens: 1 } } }, 4);
  const { calls, agents } = parser.drain();

  assert.equal(calls.length, 2);
  for (const call of calls) assert.equal(call.agent_id, '', 'root-thread calls belong to the main agent');
  assert.equal(calls[0].call_key.startsWith(`codex-tc:${sessionId}:`), true, 'token_count key keeps the real thread id');
  // The main agent has no usage_agents row (same as Claude's root).
  assert.equal(agents.length, 0);
});
test('a copied block never suppresses the child first call (last_total is per turn owner)', () => {
  // The parent's last copied total and the child's first total differ, and the child's
  // own turn has a distinct owner: both must be emitted. Build a file whose copied
  // block and child block share the SAME cumulative total to prove the per-owner rule.
  const total = { input_tokens: 5, cached_input_tokens: 0, output_tokens: 1, reasoning_output_tokens: 0, total_tokens: 6 };
  const count = { type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: total, last_token_usage: total } } };
  const parser = createCodexFileParser({});
  parser.line({ type: 'session_meta', payload: { session_id: FORK_PARENT, id: FORK_CHILD } }, 0);
  parser.line({ type: 'session_meta', payload: { session_id: FORK_PARENT, id: FORK_PARENT } }, 1);
  parser.line({ type: 'event_msg', payload: { type: 'task_started', turn_id: FORK_PARENT.slice(0, -1) + '1' } }, 2);
  parser.line(count, 3);
  parser.line({ type: 'event_msg', payload: { type: 'task_started', turn_id: FORK_CHILD.slice(0, -1) + '1' } }, 4);
  parser.line(count, 5);
  const { calls } = parser.drain();
  // Same total, same last_token_usage, but two different turn owners -> two calls.
  assert.equal(calls.length, 2);
  assert.equal(calls[0].agent_id, '', 'the copied parent turn is the session root (main agent)');
  assert.equal(calls[1].agent_id, FORK_CHILD);
  // The cumulative total is identical, yet the owner differs, so the keys differ.
  assert.notEqual(calls[0].call_key, calls[1].call_key);
});
test('regression: a requestId-less glm-5-3 response is a billed call', () => {
  const parser = createClaudeFileParser({ sessionId: 'glm-session', agentId: '' });
  parser.line(glmAssistant({ id: 'glm_abc123', ts: '2026-10-14T10:00:00.000Z', output: 34 }), 7);
  const { calls } = parser.drain();

  assert.equal(calls.length, 1, 'a Claude response with no requestId is still a call');
  assert.equal(calls[0].call_key, 'claude:glm-session::glm_abc123');
  assert.equal(calls[0].request_id, null, 'no requestId is recorded as NULL, never invented');
  assert.equal(calls[0].model, 'glm-5-3');
  assert.equal(calls[0].input, 1200);
  assert.equal(calls[0].output, 34);
  assert.equal(calls[0].cache_read, 900);
});
// The response key is session-scoped and requestId-free for EVERY Claude response, whether
// a requestId is present or not: one identity for both transcript shapes.
test('the response key is claude:<session>:<agent>:<message.id> with and without a requestId', () => {
  const withReq = createClaudeFileParser({ sessionId: 'sid', agentId: '' });
  withReq.line({ type: 'assistant', requestId: 'req_1', message: { id: 'msg_a', model: 'm', stop_reason: 'end_turn', content: [], usage: { input_tokens: 1, output_tokens: 1 } } }, 0);
  const noReq = createClaudeFileParser({ sessionId: 'sid', agentId: 'agentA' });
  noReq.line(glmAssistant({ id: 'glm_b', ts: '2026-10-14T10:00:01.000Z', output: 9 }), 1);

  assert.equal(withReq.drain().calls[0].call_key, 'claude:sid::msg_a');
  assert.equal(withReq.drain().calls.length, 0, 'the key is stable across drains');
  const sub = noReq.drain().calls;
  assert.equal(sub[0].call_key, 'claude:sid:agentA:glm_b');
  assert.equal(sub[0].request_id, null);
});
// Two DISTINCT sessions can legitimately use the same provider message id. Session-scoping
// the key is what keeps them two calls instead of one.
test('two sessions using the same response id are two calls', () => {
  const first = createClaudeFileParser({ sessionId: 'session-one', agentId: '' });
  const second = createClaudeFileParser({ sessionId: 'session-two', agentId: '' });
  first.line(glmAssistant({ id: 'glm_shared', ts: '2026-10-14T10:00:00.000Z', output: 3 }), 0);
  second.line(glmAssistant({ id: 'glm_shared', ts: '2026-10-14T10:00:00.000Z', output: 3 }), 0);

  const a = first.drain().calls[0];
  const b = second.drain().calls[0];
  assert.equal(a.call_key, 'claude:session-one::glm_shared');
  assert.equal(b.call_key, 'claude:session-two::glm_shared');
  assert.notEqual(a.call_key, b.call_key);
});
// Repeated snapshots of the SAME response (streaming lines, then a replay) stay one call,
// keeping the max counts and max finality; later nonempty evidence fills what was missing.
test('repeated snapshots stay one call, keep max counts/finality and fill missing evidence', () => {
  const parser = createClaudeFileParser({ sessionId: 's1', agentId: '' });
  // Snapshot 1: no model on the message, output 10, no stop_reason yet.
  parser.line({ type: 'assistant', requestId: 'req_1', timestamp: '2026-10-14T10:00:00.000Z', message: { id: 'glm_snap', model: '', stop_reason: null, content: [], usage: { input_tokens: 100, output_tokens: 10 } } }, 0);
  // Snapshot 2: the model arrives, output grows, still streaming.
  parser.line(glmAssistant({ id: 'glm_snap', ts: '2026-10-14T10:00:00.100Z', output: 40 }), 1);
  // Snapshot 3: a LATER, SMALLER snapshot (an out-of-order rewrite) must not regress output.
  parser.line(glmAssistant({ id: 'glm_snap', ts: '2026-10-14T10:00:00.200Z', output: 7, stopReason: 'end_turn' }), 2);
  // Snapshot 4: the same response replayed verbatim.
  parser.line(glmAssistant({ id: 'glm_snap', ts: '2026-10-14T10:00:00.100Z', output: 40 }), 3);
  const { calls } = parser.drain();

  assert.equal(calls.length, 1, 'one snapshot set is one call');
  assert.equal(calls[0].output, 40, 'the max output wins');
  assert.equal(calls[0].output_final, 1, 'finality is a max, never lost');
  assert.equal(calls[0].model, 'glm-5-3', 'the later nonempty model filled the empty one');
  assert.equal(calls[0].request_id, 'req_1', 'the first nonempty requestId is kept');
  assert.equal(calls[0].identity_conflict, 0);
});
// Same response identity, two different nonempty requestIds (and models): the row is not
// re-labelled and not admitted as a second call -- it records the disagreement.
test('differing nonempty request_id/model on one identity flags identity_conflict', () => {
  const parser = createClaudeFileParser({ sessionId: 's1', agentId: '' });
  parser.line({ type: 'assistant', requestId: 'req_first', timestamp: '2026-10-14T10:00:00.000Z', message: { id: 'glm_dup', model: 'glm-5-3', stop_reason: 'end_turn', content: [], usage: { input_tokens: 5, output_tokens: 5 } } }, 0);
  parser.line({ type: 'assistant', requestId: 'req_second', timestamp: '2026-10-14T10:00:01.000Z', message: { id: 'glm_dup', model: 'glm-5-2', stop_reason: 'end_turn', content: [], usage: { input_tokens: 6, output_tokens: 6 } } }, 1);
  const { calls } = parser.drain();

  assert.equal(calls.length, 1, 'the second evidence is not a new response');
  assert.equal(calls[0].request_id, 'req_first', 'the first nonempty requestId is not re-labelled');
  assert.equal(calls[0].model, 'glm-5-3', 'the first nonempty model is not re-labelled');
  assert.equal(calls[0].identity_conflict, 1, 'the disagreement is recorded');
});
test('a queued_command attachment is the human prompt it carries', () => {
  const parser = createClaudeFileParser({ sessionId: 's1', agentId: '' });
  parser.line(queuedCommand({ uuid: 'att-1', prompt: 'sent while you were working', ts: '2026-10-14T10:00:00.000Z', sourceUuid: 'user-row-1' }), 3);
  parser.line(glmAssistant({ id: 'glm_after', ts: '2026-10-14T10:00:01.000Z', output: 2 }), 4);
  const batch = parser.drain();

  assert.equal(batch.prompts.length, 1, 'the queued prompt is persisted');
  assert.equal(batch.prompts[0].kind, 'human');
  assert.equal(batch.prompts[0].text, 'sent while you were working');
  assert.equal(batch.prompts[0].preview, 'sent while you were working');
  assert.equal(batch.prompts[0].line_offset, 3);
  // The compatibility alias is the preferred promptId (the source row uuid); the row's own
  // uuid is preserved beside it as a digest -- neither collapses into the other.
  assert.equal(batch.prompts[0].prompt_id, 'user-row-1');
  assert.equal(batch.prompts[0].provider_message_digest, providerMessageDigestFor('att-1'));
  assert.notEqual(batch.prompts[0].provider_message_digest, providerMessageDigestFor('user-row-1'));
  // ... and the queued prompt becomes the attribution pointer for the calls after it.
  assert.equal(batch.state.current_prompt_id, 'user-row-1');
  assert.equal(batch.calls[0].prompt_id, 'user-row-1');
});
test('a non-human queued attachment is not a prompt', () => {
  const parser = createClaudeFileParser({ sessionId: 's1', agentId: '' });
  parser.line(queuedCommand({
    uuid: 'att-2',
    prompt: '<task-notification>\n<summary>done</summary>\n</task-notification>',
    ts: '2026-10-14T10:00:00.000Z',
    sourceUuid: 'user-row-2',
    extra: { origin: { kind: 'task-notification' } },
  }), 0);
  // commandMode 'task-notification' is not a prompt at all.
  parser.line(queuedCommand({
    uuid: 'att-3',
    prompt: 'notify',
    ts: '2026-10-14T10:00:01.000Z',
    sourceUuid: 'user-row-3',
    extra: { commandMode: 'task-notification' },
  }), 1);
  // an empty prompt carries nothing to classify
  parser.line(queuedCommand({ uuid: 'att-4', prompt: '   ', ts: '2026-10-14T10:00:02.000Z', sourceUuid: 'user-row-4' }), 2);
  const batch = parser.drain();
  assert.equal(batch.prompts.length, 0);
  assert.equal(batch.state.current_prompt_id, null, 'a notification never becomes the attribution pointer');
});
// /clear and /compact are turn BOUNDARIES the user typed, not tasks. They are persisted as
// such and they BREAK attribution: the calls that follow belong to the boundary, never to the
// human task from before it.
test('/clear is a command boundary and /compact a compaction boundary', () => {
  const parser = createClaudeFileParser({ sessionId: 's1', agentId: '' });
  parser.line({ type: 'user', uuid: 'u_human', promptId: 'p_human', timestamp: '2026-10-14T10:00:00.000Z', message: { role: 'user', content: 'do the thing' } }, 0);
  parser.line({ type: 'user', uuid: 'u_clear', timestamp: '2026-10-14T10:00:01.000Z', message: { role: 'user', content: '<command-name>/clear</command-name>\n<command-message>clear</command-message>\n<command-args></command-args>' } }, 1);
  parser.line({ type: 'user', uuid: 'u_compact', timestamp: '2026-10-14T10:00:02.000Z', message: { role: 'user', content: '<command-name>/compact</command-name>\n<command-message>compact</command-message>\n<command-args></command-args>' } }, 2);
  // The compaction summary row is the compaction boundary's own record shape.
  parser.line({ type: 'user', uuid: 'u_summary', isCompactSummary: true, timestamp: '2026-10-14T10:00:03.000Z', message: { role: 'user', content: 'This session is being continued from a previous conversation that ran out of context.' } }, 3);
  const batch = parser.drain();

  const byId = new Map(batch.prompts.map((p) => [p.prompt_id, p]));
  assert.equal(batch.prompts.length, 4, 'every boundary is persisted as a row of its own');
  assert.equal(byId.get('p_human').kind, 'human');
  assert.equal(byId.get('u_clear').kind, 'command');
  assert.equal(byId.get('u_compact').kind, 'compaction');
  assert.equal(byId.get('u_summary').kind, 'compaction');
  assert.equal(
    batch.state.current_prompt_id,
    'u_summary',
    'each boundary is where attribution goes next -- the compaction summary last',
  );
  // The command rows carry their full text; the preview is the bounded display copy.
  assert.match(byId.get('u_clear').text, /<command-name>\/clear<\/command-name>/);
  assert.equal(byId.get('u_clear').text_truncated, 0);
});
// Only those two commands are boundaries. Every other built-in command row (/model, /status,
// /config, ...) is chatter inside the current turn and is not persisted at all, and a
// non-builtin slash command is a prompt the user typed -- the shared classifier already types
// it `human`. There is no "any slash prefix is a boundary" rule.
test('other command rows are not boundaries, and a custom slash command stays a human prompt', () => {
  const parser = createClaudeFileParser({ sessionId: 's1', agentId: '' });
  parser.line({ type: 'user', uuid: 'u_task', promptId: 'p_task', timestamp: '2026-10-14T10:00:00.000Z', message: { role: 'user', content: 'the real task' } }, 0);
  parser.line({ type: 'user', uuid: 'u_model', timestamp: '2026-10-14T10:00:01.000Z', message: { role: 'user', content: '<command-name>/model</command-name>\n<command-message>model</command-message>\n<command-args>opus</command-args>' } }, 1);
  parser.line({ type: 'user', uuid: 'u_stdout', timestamp: '2026-10-14T10:00:02.000Z', message: { role: 'user', content: '<local-command-stdout>Set model to opus</local-command-stdout>' } }, 2);
  parser.line({ type: 'user', uuid: 'u_skill', timestamp: '2026-10-14T10:00:03.000Z', message: { role: 'user', content: '<command-message>design-doc</command-message>\n<command-name>/design-doc</command-name>\n<command-args>deep dive</command-args>' } }, 3);
  // A command whose NAME collides with a prototype member must resolve to "not a boundary",
  // never to `Object.prototype.constructor` or a similar object member.
  parser.line({ type: 'user', uuid: 'u_proto', timestamp: '2026-10-14T10:00:04.000Z', message: { role: 'user', content: '<command-name>/constructor</command-name>' } }, 4);
  const batch = parser.drain();

  const byId = new Map(batch.prompts.map((p) => [p.prompt_id, p]));
  assert.deepEqual(
    batch.prompts.map((p) => p.prompt_id),
    ['p_task', 'u_skill', 'u_proto'],
    '/model and its stdout are not prompts',
  );
  assert.equal(byId.has('u_model'), false, 'a built-in command row is not a turn');
  assert.equal(byId.has('u_stdout'), false, 'local-command output is not a turn');
  assert.equal(byId.get('p_task').kind, 'human');
  assert.equal(byId.get('u_skill').kind, 'human', 'a custom slash command is a prompt the user typed');
  assert.equal(byId.get('u_proto').kind, 'human', 'a command name that collides with an object member is not a boundary');
  assert.equal(batch.state.current_prompt_id, 'u_proto');

  // A call after /model is attributed to the turn it is still part of (the previous human
  // task), because /model does not start a new turn.
  const attributed = createClaudeFileParser({ sessionId: 's1', agentId: '' });
  attributed.line({ type: 'user', uuid: 'u_task', promptId: 'p_task', timestamp: '2026-10-14T10:00:00.000Z', message: { role: 'user', content: 'the real task' } }, 0);
  attributed.line({ type: 'user', uuid: 'u_model', timestamp: '2026-10-14T10:00:01.000Z', message: { role: 'user', content: '<command-name>/model</command-name>\n<command-message>model</command-message>' } }, 1);
  attributed.line(glmAssistant({ id: 'glm_after_model', ts: '2026-10-14T10:00:02.000Z', output: 3 }), 2);
  assert.equal(attributed.drain().calls[0].prompt_id, 'p_task');
});
// A call after a boundary is NOT charged to the human task from before it: it rolls up under
// the boundary's own prompt row (a separate bucket).
test('a call after /clear is attributed to the /clear boundary, not to the previous human', () => {
  const parser = createClaudeFileParser({ sessionId: 's1', agentId: '' });
  parser.line({ type: 'user', uuid: 'u_human', promptId: 'p_human', timestamp: '2026-10-14T10:00:00.000Z', message: { role: 'user', content: 'first task' } }, 0);
  parser.line(glmAssistant({ id: 'glm_before', ts: '2026-10-14T10:00:01.000Z', output: 5 }), 1);
  parser.line({ type: 'user', uuid: 'u_clear', timestamp: '2026-10-14T10:00:02.000Z', message: { role: 'user', content: '<command-name>/clear</command-name>\n<command-message>clear</command-message>' } }, 2);
  parser.line(glmAssistant({ id: 'glm_after', ts: '2026-10-14T10:00:03.000Z', output: 6 }), 3);
  const batch = parser.drain();

  const byKey = new Map(batch.calls.map((c) => [c.call_key, c]));
  assert.equal(byKey.get('claude:s1::glm_before').prompt_id, 'p_human');
  assert.equal(byKey.get('claude:s1::glm_after').prompt_id, 'u_clear');
  // ... and the boundary row exists to be that bucket.
  assert.equal(batch.prompts.find((p) => p.prompt_id === 'u_clear').kind, 'command');
});
// Counts merge PER COLUMN inside one drain window: a later snapshot with a bigger output but
// a missing or lower input/cache/reasoning total must not regress the counts already known.
test('snapshot counts merge per column and never regress', () => {
  const parser = createClaudeFileParser({ sessionId: 's1', agentId: '' });
  const snap = (over) => ({
    type: 'assistant',
    timestamp: '2026-10-14T10:00:00.000Z',
    message: {
      id: 'glm_counts',
      model: 'glm-5-3',
      stop_reason: 'end_turn',
      content: [],
      usage: { input_tokens: 10, output_tokens: 10, cache_read_input_tokens: 10, cache_creation_input_tokens: 10, ...over },
    },
  });
  parser.line(snap({}), 0);
  // Bigger output, but every other count is missing/lower in this snapshot.
  parser.line(snap({ input_tokens: 1, output_tokens: 50, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }), 1);
  // A count-only correction with the SAME output: input/cache grow, output does not.
  parser.line(snap({ input_tokens: 99, output_tokens: 50, cache_read_input_tokens: 40, cache_creation_input_tokens: 10 }), 2);
  const { calls } = parser.drain();

  assert.equal(calls.length, 1);
  assert.equal(calls[0].output, 50);
  assert.equal(calls[0].input, 99, 'the largest input seen is kept');
  assert.equal(calls[0].cache_read, 40);
  assert.equal(calls[0].cache_write_5m, 10);
  assert.equal(calls[0].line_offset, 2, 'provenance follows the largest-output snapshot');
});
test('prompt text is bounded at 64 KiB of UTF-8 on a code-point boundary', () => {
  const parser = createClaudeFileParser({ sessionId: 's1', agentId: '' });
  // 70,000 astral code points = 280,000 UTF-8 bytes, and every code point is 2 UTF-16
  // units: a byte-wise cut would leave half a character.
  const huge = '\u{1F600}'.repeat(70000);
  parser.line({ type: 'user', uuid: 'u_big', timestamp: '2026-10-14T10:00:00.000Z', message: { role: 'user', content: huge } }, 0);
  const row = parser.drain().prompts[0];

  assert.equal(row.text_truncated, 1);
  assert.equal(Buffer.byteLength(row.text, 'utf8'), PROMPT_TEXT_LIMIT_BYTES);
  assert.equal(row.text, '\u{1F600}'.repeat(PROMPT_TEXT_LIMIT_BYTES / 4), 'the cut is on a code-point boundary');
  assert.equal(Array.from(row.preview).length, 400, 'the preview stays a 400-code-point display copy');
});
// =============================================================================================
// Plain command boundaries, admission-first, aliases.
// =============================================================================================

// `/clear` and `/compact` are typed by the user, so they arrive BOTH as the XML echo Claude
// writes and as a plain literal row. Only those two names are boundaries, and only for rows the
// classifier already admitted as a prompt.
test('fix 4: plain /clear and /compact rows are boundaries; other plain slash text is not', () => {
  const parser = createClaudeFileParser({ sessionId: 's1', agentId: '' });
  const user = (uuid, content, ts) => ({ type: 'user', uuid, timestamp: ts, message: { role: 'user', content } });

  parser.line(user('u-task', 'the real task', '2026-10-14T10:00:00.000Z'), 0);
  parser.line(user('u-clear', '/clear', '2026-10-14T10:00:01.000Z'), 1);
  parser.line(user('u-compact', '/compact keep the plan\nand the tests', '2026-10-14T10:00:02.000Z'), 2);
  // Not a command: the token is not one of the two names.
  parser.line(user('u-clearer', '/clearer please', '2026-10-14T10:00:03.000Z'), 3);
  parser.line(user('u-other', '/model opus', '2026-10-14T10:00:04.000Z'), 4);
  const batch = parser.drain();

  const byId = new Map(batch.prompts.map((p) => [p.prompt_id, p]));
  assert.deepEqual(
    batch.prompts.map((p) => [p.prompt_id, p.kind]),
    [
      ['u-task', 'human'],
      ['u-clear', 'command'],
      ['u-compact', 'compaction'],
      ['u-clearer', 'human'],
      // Not one of the two boundary names, and the classifier admits it as a human row: only
      // /clear and /compact are boundaries, and nothing here invents a broader slash rule.
      ['u-other', 'human'],
    ],
  );
  assert.equal(byId.get('u-clear').kind, 'command');
  // Attribution follows the LAST persisted row, so the /clear and /compact boundaries are
  // where the calls after them go -- never the human task from before them.
  assert.equal(batch.state.current_prompt_id, 'u-other');
});
test('fix 4: a non-prompt row containing a clear command never persists or moves attribution', () => {
  const parser = createClaudeFileParser({ sessionId: 's1', agentId: '' });
  const user = (uuid, content, ts, over = {}) => ({ type: 'user', uuid, timestamp: ts, message: { role: 'user', content }, ...over });

  parser.line(user('u-task', 'the real task', '2026-10-14T10:00:00.000Z'), 0);
  // A task notification whose BODY contains the command XML, in both envelope and origin form.
  parser.line(user('u-notify', '<task-notification>\n<command-name>/clear</command-name>\n</task-notification>', '2026-10-14T10:00:01.000Z'), 1);
  parser.line(user('u-notify-origin', '<command-name>/clear</command-name>', '2026-10-14T10:00:02.000Z', { origin: { kind: 'task-notification' } }), 2);
  // Harness chatter (the classifier's field-authoritative bucket) is not a command either.
  parser.line(user('u-auto', '/clear', '2026-10-14T10:00:03.000Z', { origin: { kind: 'auto-continuation' } }), 3);
  const batch = parser.drain();

  assert.deepEqual(batch.prompts.map((p) => p.prompt_id), ['u-task'], 'only the real task is a prompt');
  assert.equal(batch.state.current_prompt_id, 'u-task', 'no notification moved attribution');
  assert.equal(batch.aliases.length, 1, 'a non-prompt record contributes no alias');

  // The call after them is still attributed to the human task, because none of those rows is a
  // command.
  parser.line(glmAssistant({ id: 'glm_after_notify', ts: '2026-10-14T10:00:04.000Z', output: 2 }), 4);
  assert.equal(parser.drain().calls[0].prompt_id, 'u-task');
});
// One preferred prompt id, several source uuids: every alias is kept, independently of the
// per-drain prompt-row dedup.
test('fix 7: one preferred prompt id keeps every source uuid as an alias', () => {
  const state = {};
  const first = createClaudeFileParser({ sessionId: 's1', agentId: '', state });
  const user = (uuid, content, promptId, ts) => ({ type: 'user', uuid, promptId, timestamp: ts, message: { role: 'user', content } });

  first.line(user('u-1', 'first copy', 'p-dup', '2026-10-14T10:00:00.000Z'), 0);
  first.line(user('u-2', 'second copy', 'p-dup', '2026-10-14T10:00:01.000Z'), 1);
  const drained = first.drain();

  assert.equal(drained.prompts.length, 1, 'the prompt ROW is still deduped by its preferred id');
  assert.equal(drained.prompts[0].provider_message_digest, providerMessageDigestFor('u-1'), 'the singular field keeps the first digest');
  assert.deepEqual(
    drained.aliases.map((a) => [a.prompt_id, a.provider_message_digest, a.line_offset]),
    [['p-dup', providerMessageDigestFor('u-1'), 0], ['p-dup', providerMessageDigestFor('u-2'), 1]],
    'the second source uuid is preserved as an alias',
  );

  // ACROSS DRAINS: prompt rows are emitted PER DRAIN (the parser keeps no unbounded seen-set
  // across drains -- `seenPrompts` belongs to one instance), so a resumed parser re-emits the row
  // for the record it saw, and keeps accumulating aliases for the same preferred id. Collapsing
  // the durable row is the STORE's job, and its primary key does exactly that.
  const second = createClaudeFileParser({ sessionId: 's1', agentId: '', state });
  second.line(user('u-3', 'third copy', 'p-dup', '2026-10-14T10:00:02.000Z'), 2);
  const later = second.drain();
  assert.deepEqual(later.prompts.map((p) => p.prompt_id), ['p-dup'], 'the row is re-emitted for this drain');
  assert.equal(later.prompts[0].provider_message_digest, providerMessageDigestFor('u-3'), 'carrying what THIS drain saw');
  assert.deepEqual(later.aliases.map((a) => a.provider_message_digest), [providerMessageDigestFor('u-3')]);

  // A record with no uuid has no source identity to alias.
  const bare = createClaudeFileParser({ sessionId: 's1', agentId: '' });
  bare.line({ type: 'user', promptId: 'p-nouuid', timestamp: '2026-10-14T10:00:03.000Z', message: { role: 'user', content: 'no uuid here' } }, 0);
  const bareBatch = bare.drain();
  assert.equal(bareBatch.prompts.length, 1);
  assert.equal(bareBatch.prompts[0].provider_message_digest, null);
  assert.deepEqual(bareBatch.aliases, [], 'no uuid means no alias to invent');
});
test('Codex source digest reuses canonical normalization before display clipping', () => {
  const crypto = require('node:crypto');
  const { codexMessageFromEntry } = require('../lib/session-history');
  const { normalizeTranscriptMessage, boundParsedMessage } = require('../lib/transcript-message-normalization');
  const { messageIdentity, humanTurnIdForMessage } = require('../lib/conversation-provider-adapters');
  const { resolveMaxInlineBytes } = require('../lib/inline-row-bounds');
  const sourcePath = '/synthetic/rollout.jsonl';
  const inlineLimit = resolveMaxInlineBytes();
  const texts = [' hello 🌎\r\nsecond line ', '界😀'.repeat(18000),
    'z'.repeat(Math.max(inlineLimit + 100, 300000))];
  for (const [index, text] of texts.entries()) {
    const nativeId = `native-root-${index}`;
    const record = { type: 'event_msg', timestamp: '2026-10-01T10:00:00Z',
      payload: { type: 'user_message', message: text, metadata: { ignored: true } } };
    const start = 93;
    const end = start + Buffer.byteLength(JSON.stringify(record) + '\r\n');
    const parser = createCodexFileParser({ sourcePath });
    parser.line({ type: 'event_msg', payload: { type: 'task_started',
      turn_attribution: { root_turn_id: nativeId } } }, 0, start);
    parser.line(record, start, end);
    const [prompt] = parser.drain().prompts;
    const canonical = boundParsedMessage(normalizeTranscriptMessage(codexMessageFromEntry(record)),
      sourcePath, { byteStart: start, byteEnd: end });
    assert.equal(prompt.source_event_digest, crypto.createHash('sha256')
      .update(messageIdentity(canonical, 0).semanticMessageKey).digest('hex'));
    assert.equal(canonical.metadata.provenance, 'human');
    assert.equal(prompt.provider_message_digest, null);
    // The row's identity is the EVENT digest, and the native turn id it was read under
    // rides beside it as its own column.
    assert.equal(prompt.prompt_id, `codex-prompt:${prompt.source_event_digest}`);
    assert.equal(prompt.native_turn_id, nativeId);
    assert.notEqual(humanTurnIdForMessage('codex', 'synthetic', canonical), nativeId);
    if (Buffer.byteLength(text) > PROMPT_TEXT_LIMIT_BYTES) assert.equal(prompt.text_truncated, 1);
    if (inlineLimit > 0 && canonical.metadata.ctmOverflow) {
      assert.deepEqual(canonical.metadata.ctmOverflow, {
        locator: sourcePath, byteStart: start, byteEnd: end,
        originalBytes: Buffer.byteLength(text.trim()),
      });
    }
  }
});
test('Codex oversized source identity is unavailable without exact recovery coordinates', () => {
  const { resolveMaxInlineBytes } = require('../lib/inline-row-bounds');
  const limit = resolveMaxInlineBytes();
  if (limit <= 0) return;
  const record = { type: 'event_msg', payload: { type: 'user_message', message: 'x'.repeat(limit + 10) } };
  for (const options of [{}, { sourcePath: '/synthetic/rollout.jsonl' }]) {
    const parser = createCodexFileParser(options);
    parser.line({ type: 'event_msg', payload: { type: 'task_started', turn_attribution: { root_turn_id: 'native' } } }, 0);
    parser.line(record, 17);
    const batch = parser.drain();
    // No exact coordinates means no canonical event digest, and an event with no identity is
    // NOT admitted: the ledger stores no row rather than one under a guessed identity (the
    // same rule the Claude parser applies to a prompt record with no id).
    assert.deepEqual(batch.prompts, []);
    assert.equal(batch.state.current_prompt_id, null, 'an unidentified human cannot own calls');
  }
});
test('Codex empty user messages are rejected before normalization identity', () => {
  const parser = createCodexFileParser({});
  parser.line({ type: 'event_msg', payload: { type: 'task_started',
    turn_attribution: { root_turn_id: 'native' } } }, 0);
  for (const message of ['', '   \r\n', null, undefined]) {
    parser.line({ type: 'event_msg', payload: { type: 'user_message', message } }, 1);
  }
  assert.deepEqual(parser.drain().prompts, []);
});
test('full admitted prompt content fingerprints precede display clipping in both parsers', () => {
  const crypto = require('node:crypto');
  const text = 'a'.repeat(PROMPT_TEXT_LIMIT_BYTES + 100) + 'unique-tail';
  const expected = crypto.createHash('sha256').update(text).digest('hex');
  const claude = createClaudeFileParser({ sessionId: 'content-session', agentId: '' });
  claude.line({ type: 'user', uuid: 'content-uuid', message: { role: 'user', content: text } }, 0);
  const cp = claude.drain().prompts[0];
  assert.equal(cp.content_fingerprint, expected);
  assert.equal(cp.text_truncated, 1);
  const codex = createCodexFileParser({});
  codex.line({ type: 'session_meta', payload: { session_id: 'content-session', id: 'thread' } }, 0);
  codex.line({ type: 'event_msg', payload: { type: 'task_started', turn_attribution: { root_turn_id: 'content-turn' } } }, 1);
  codex.line({ type: 'event_msg', payload: { type: 'user_message', message: text } }, 2);
  const xp = codex.drain().prompts[0];
  assert.equal(xp.content_fingerprint, expected);
  assert.equal(xp.text_truncated, 1);
  assert.notEqual(expected, crypto.createHash('sha256').update(xp.text).digest('hex'));
});
test('a response_item-only rollout admits every human and excludes injected context', () => {
  const parser = createCodexFileParser({ sourcePath: '/synthetic/rollout.jsonl' });
  parser.line({ type: 'session_meta', payload: { session_id: 'sess-ri', id: 'thread-ri' } }, 0);
  parser.line({ type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-ri' } }, 1);
  runCodexRecords(parser, [
    codexResponseItem('<environment_context>\n  <cwd>/synthetic</cwd>\n</environment_context>', { turnId: 'turn-ri', ts: '2026-10-12T13:00:00.000Z' }),
    codexResponseItem('repair the parser please', { turnId: 'turn-ri', ts: '2026-10-12T13:00:01.000Z' }),
    codexResponseItem('Base directory for this skill: /synthetic/skill', { turnId: 'turn-ri', ts: '2026-10-12T13:00:02.000Z' }),
    codexResponseItem('a second human message', { turnId: 'turn-ri', ts: '2026-10-12T13:00:03.000Z' }),
  ]);
  const { prompts } = parser.drain();
  // The two injected rows are classified non-human by the ONE classifier in session-history;
  // the two human rows are both admitted, on the SAME native turn.
  assert.deepEqual(prompts.map((p) => p.preview), ['repair the parser please', 'a second human message']);
  assert.equal(new Set(prompts.map((p) => p.prompt_id)).size, 2, 'two humans on one native turn stay distinct');
  for (const prompt of prompts) {
    assert.equal(prompt.kind, 'human');
    assert.equal(prompt.prompt_id, `codex-prompt:${prompt.source_event_digest}`);
    assert.equal(prompt.native_turn_id, 'turn-ri');
    // The fact is scoped to the turn's owning THREAD, not the declared billing session.
    assert.equal(prompt.session_id, 'thread-ri');
  }
});
test('an own-root turn (explicit root === local turn) attributes its call to the admitted event', () => {
  // The event-mapping case needs its OWN fixture -- the checked-in codex-record fixture
  // has an explicit root that differs from its local turn, so it proves the native-root path, not
  // this one.
  const parser = createCodexFileParser({});
  parser.line({ type: 'session_meta', payload: { session_id: 'sess-own', id: 'thread-own' } }, 0);
  parser.line({ type: 'event_msg', payload: { type: 'task_started', turn_attribution: { turn_id: 'turn-own', root_turn_id: 'turn-own' } } }, 1);
  runCodexRecords(parser, [
    codexResponseItem('the human of this turn', { turnId: 'turn-own', ts: '2026-10-12T12:30:00.000Z' }),
    codexTokenRecord('resp-own-1', { threadId: 'thread-own', sessionId: 'sess-own', turnId: 'turn-own', rootTurnId: 'turn-own' }),
  ]);
  const batch = parser.drain();
  assert.equal(batch.prompts.length, 1);
  assert.equal(batch.calls.length, 1);
  // Root === local turn and the call is on this source's own thread: it binds to the admitted
  // human EVENT identity, not to the native turn id.
  assert.equal(batch.calls[0].prompt_id, batch.prompts[0].prompt_id);
  assert.match(batch.calls[0].prompt_id, /^codex-prompt:[0-9a-f]{64}$/);
  assert.equal(batch.prompts[0].native_turn_id, 'turn-own');
});
test('a plain task_started turn_id seeds the source turn and clears the previous human', () => {
  const parser = createCodexFileParser({});
  parser.line({ type: 'session_meta', payload: { session_id: 'sess-b', id: 'thread-b' } }, 0);
  // No turn_attribution at all: the plain payload.turn_id is the turn identity.
  parser.line({ type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-b1' } }, 1);
  runCodexRecords(parser, [
    codexResponseItem('first turn prompt', { turnId: 'turn-b1', ts: '2026-10-12T14:00:00.000Z' }),
    codexTokenRecord('resp-b1', { threadId: 'thread-b', sessionId: 'sess-b', turnId: 'turn-b1' }),
  ]);
  const first = parser.drain();
  assert.equal(first.prompts.length, 1);
  assert.equal(first.calls[0].prompt_id, first.prompts[0].prompt_id, "the turn's own call binds to its human");

  // A NEW turn starts with NO current human: its first call is UNRESOLVED, never the
  // previous turn's prompt, and nothing is carried over from the turn before.
  parser.line({ type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-b2' } }, 2);
  runCodexRecords(parser, [codexTokenRecord('resp-b2', { threadId: 'thread-b', sessionId: 'sess-b', turnId: 'turn-b2' })]);
  const second = parser.drain();
  assert.equal(second.calls.length, 1);
  assert.equal(second.calls[0].prompt_id, null);
  assert.equal(second.state.local_turn_id, 'turn-b2');
  assert.equal(second.state.root_turn_id, 'turn-b2');
});
test('a call on another local turn with no root keeps its OWN native id', () => {
  const parser = createCodexFileParser({});
  parser.line({ type: 'session_meta', payload: { session_id: 'sess-other', id: 'thread-other' } }, 0);
  parser.line({ type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-current' } }, 1);
  runCodexRecords(parser, [
    codexResponseItem('the current human', { turnId: 'turn-current', ts: '2026-10-12T13:30:00.000Z' }),
    // A record for a DIFFERENT local turn that names NO root: its own turn id is the only native
    // evidence it carries. It must never be charged to the turn this source happens to be on.
    { type: 'token_usage_record', timestamp: '2026-10-12T13:30:05.000Z',
      payload: { thread_id: 'thread-other', session_id: 'sess-other', response_id: 'resp-other-1', turn_id: 'turn-other',
        usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 2 } } },
  ]);
  const batch = parser.drain();
  assert.equal(batch.prompts.length, 1);
  assert.equal(batch.calls.length, 1);
  assert.equal(batch.calls[0].prompt_id, 'turn-other', 'the call keeps its own raw native turn id');
  assert.notEqual(batch.calls[0].prompt_id, batch.prompts[0].prompt_id, 'never the current human of another turn');
  assert.notEqual(batch.calls[0].prompt_id, batch.state.root_turn_id, 'never the current source root');
  // The current human still owns ITS OWN turn (the state was not disturbed by the other call).
  assert.equal(batch.state.current_prompt_id, batch.prompts[0].prompt_id);

  // A record with NO local turn and no root has no native evidence at all: unresolved.
  parser.line({ type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-current' } }, 2);
  runCodexRecords(parser, [
    { type: 'token_usage_record', timestamp: '2026-10-12T13:31:00.000Z',
      payload: { thread_id: 'thread-other', session_id: 'sess-other', response_id: 'resp-other-2',
        usage: { input_tokens: 5, cached_input_tokens: 0, output_tokens: 1 } } },
  ]);
  const second = parser.drain();
  assert.equal(second.calls[0].prompt_id, null);
});
test('calls in one native turn bind to the most recent admitted human, in source order', () => {
  const parser = createCodexFileParser({});
  parser.line({ type: 'session_meta', payload: { session_id: 'sess-c', id: 'thread-c' } }, 0);
  parser.line({ type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-c' } }, 1);
  runCodexRecords(parser, [
    codexResponseItem('first human of the turn', { turnId: 'turn-c', ts: '2026-10-12T15:00:00.000Z' }),
    codexTokenRecord('resp-c1', { threadId: 'thread-c', sessionId: 'sess-c', turnId: 'turn-c' }),
    codexResponseItem('second human of the same turn', { turnId: 'turn-c', ts: '2026-10-12T15:00:10.000Z' }),
    codexTokenRecord('resp-c2', { threadId: 'thread-c', sessionId: 'sess-c', turnId: 'turn-c' }),
  ]);
  const batch = parser.drain();
  assert.equal(batch.prompts.length, 2);
  assert.equal(batch.calls.length, 2);
  const [firstCall, secondCall] = batch.calls;
  assert.equal(firstCall.prompt_id, batch.prompts[0].prompt_id);
  assert.equal(secondCall.prompt_id, batch.prompts[1].prompt_id, 'a later call binds to the later human');
  assert.notEqual(firstCall.prompt_id, secondCall.prompt_id);
  // Both calls keep their own identity and token totals (only attribution moved).
  assert.equal(firstCall.call_key, 'codex:resp-c1');
  assert.equal(secondCall.call_key, 'codex:resp-c2');
  assert.equal(firstCall.input + secondCall.input, 20);
});
