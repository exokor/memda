'use strict';

// buildInitialCodingMessages is the consumer that was missing: it seeds an
// interactive coding turn from opts.contextMessages (the prior conversation +
// tool trail) instead of starting blind with only the current prompt. These
// tests pin the provider invariants (user-first, paired tool_use/tool_result,
// no consecutive same-role) and the bounding behavior.

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { buildInitialCodingMessages, pairToolTrail } = require('../coding/initial-messages');
const { CompactionService } = require('../coding/compaction-service');
const { estimateMessagesTokens } = require('../context/token-counter');

const TINY_IMAGE_BLOCK = {
  type: 'image',
  source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' },
};

// A reusable invariant checker — what a provider would reject if violated.
function assertProviderSafe(messages) {
  assert.ok(Array.isArray(messages) && messages.length > 0, 'non-empty array');
  assert.equal(messages[0].role, 'user', 'first message must be user');
  for (let i = 1; i < messages.length; i++) {
    assert.notEqual(messages[i].role, messages[i - 1].role, `no consecutive ${messages[i].role} at ${i}`);
  }
  // Every tool_use is answered by a tool_result and vice-versa.
  const useIds = new Set();
  const resultIds = new Set();
  for (const m of messages) {
    if (!Array.isArray(m.content)) continue;
    for (const b of m.content) {
      if (b.type === 'tool_use') useIds.add(b.id);
      if (b.type === 'tool_result') resultIds.add(b.tool_use_id);
    }
  }
  for (const id of useIds) assert.ok(resultIds.has(id), `tool_use ${id} has a tool_result`);
  for (const id of resultIds) assert.ok(useIds.has(id), `tool_result ${id} has a tool_use`);
  // Stronger than global presence: Anthropic (and providers with the same
  // contract) require the tool_result to be in the message IMMEDIATELY
  // following the tool_use's assistant message — anywhere else is rejected.
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (!Array.isArray(m.content)) continue;
    const useIdsHere = m.content.filter((b) => b.type === 'tool_use').map((b) => b.id);
    if (!useIdsHere.length) continue;
    const next = messages[i + 1];
    const answered = new Set((next && Array.isArray(next.content) ? next.content : [])
      .filter((b) => b.type === 'tool_result').map((b) => b.tool_use_id));
    for (const id of useIdsHere) {
      assert.ok(next && next.role === 'user' && answered.has(id), `tool_use ${id} at message[${i}] answered in the immediately following message`);
    }
  }
}

function assistantWithTool(text, id, name, input) {
  return { role: 'assistant', content: [
    ...(text ? [{ type: 'text', text }] : []),
    { type: 'tool_use', id, name, input: input || {} },
  ] };
}
function toolResult(id, content) {
  return { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content }] };
}

test('(a) Tier-1 string turns pass through and the trailing prompt is de-duped', () => {
  const ctx = [
    { role: 'user', content: 'fix the bug; here is a 4-step plan' },
    { role: 'assistant', content: 'Here is the 4-step plan: ...' },
    { role: 'user', content: 'go ahead.' }, // browser already set the last user turn to the prompt
  ];
  const out = buildInitialCodingMessages({ prompt: 'go ahead.', contextMessages: ctx });
  assertProviderSafe(out);
  assert.equal(out.length, 3, 'no duplicated prompt turn');
  assert.equal(out[out.length - 1].content, 'go ahead.');
});

test('(a2) appends the prompt when the context does not already end with it', () => {
  const ctx = [
    { role: 'user', content: 'earlier question' },
    { role: 'assistant', content: 'earlier answer' },
  ];
  const out = buildInitialCodingMessages({ prompt: 'now do X', contextMessages: ctx });
  assertProviderSafe(out);
  assert.equal(out.length, 3);
  assert.deepEqual(out[2], { role: 'user', content: 'now do X' });
});

test('(a3) attaches current-turn image blocks to the appended prompt', () => {
  const ctx = [
    { role: 'user', content: 'earlier question' },
    { role: 'assistant', content: 'earlier answer' },
  ];
  const out = buildInitialCodingMessages({
    prompt: '[Image #1] fix the alignment',
    contextMessages: ctx,
    attachmentBlocks: [TINY_IMAGE_BLOCK],
  });
  assertProviderSafe(out);
  const last = out[out.length - 1];
  assert.equal(last.role, 'user');
  assert.deepEqual(last.content, [
    { type: 'text', text: '[Image #1] fix the alignment' },
    TINY_IMAGE_BLOCK,
  ]);
});

test('(a4) upgrades a trailing text-only current prompt with image blocks', () => {
  const ctx = [
    { role: 'user', content: 'earlier question' },
    { role: 'assistant', content: 'earlier answer' },
    { role: 'user', content: '[Image #1] fix the alignment' },
  ];
  const out = buildInitialCodingMessages({
    prompt: '[Image #1] fix the alignment',
    contextMessages: ctx,
    attachmentBlocks: [TINY_IMAGE_BLOCK],
  });
  assertProviderSafe(out);
  assert.equal(out.length, 3, 'current prompt is upgraded, not duplicated');
  assert.deepEqual(out[2].content, [
    { type: 'text', text: '[Image #1] fix the alignment' },
    TINY_IMAGE_BLOCK,
  ]);
});

test('(b) Tier-2 tool_use/tool_result trail is preserved, paired, ends with the prompt', () => {
  const ctx = [
    { role: 'user', content: 'investigate the project' },
    assistantWithTool('let me look', 'tu_1', 'find', { path: '.' }),
    toolResult('tu_1', 'found 3 files'),
    { role: 'assistant', content: 'I propose a 4-step plan' },
  ];
  const out = buildInitialCodingMessages({ prompt: 'go ahead.', contextMessages: ctx });
  assertProviderSafe(out);
  // The tool trail survived.
  const hasUse = out.some((m) => Array.isArray(m.content) && m.content.some((b) => b.type === 'tool_use' && b.id === 'tu_1'));
  const hasRes = out.some((m) => Array.isArray(m.content) && m.content.some((b) => b.type === 'tool_result' && b.tool_use_id === 'tu_1'));
  assert.ok(hasUse && hasRes, 'tool_use and tool_result both present');
  assert.equal(out[out.length - 1].content, 'go ahead.');
});

test('(c) an orphan tool_use gets a synthetic interrupted result', () => {
  const ctx = [
    { role: 'user', content: 'start' },
    assistantWithTool('partial', 'tu_orphan', 'run_shell', { command: 'ls' }),
    // no tool_result for tu_orphan
    { role: 'assistant', content: 'done thinking' },
  ];
  const out = pairToolTrail(ctx);
  const anyOrphan = out.some((m) => Array.isArray(m.content) && m.content.some((b) => b.type === 'tool_use' && b.id === 'tu_orphan'));
  const hasSyntheticResult = out.some((m) => Array.isArray(m.content) && m.content.some((b) => b.type === 'tool_result' && b.tool_use_id === 'tu_orphan' && b.is_error));
  assert.equal(anyOrphan, true, 'orphan tool_use retained for interrupted-turn repair');
  assert.equal(hasSyntheticResult, true, 'synthetic interrupted tool_result added');
  assertProviderSafe(out);
});

test('(d) a trailing unanswered tool_use is preserved with an interrupted result', () => {
  const ctx = [
    { role: 'user', content: 'start' },
    assistantWithTool('thinking out loud', 'tu_2', 'grep_files', { q: 'foo' }),
  ];
  const out = buildInitialCodingMessages({ prompt: 'continue', contextMessages: ctx });
  assertProviderSafe(out);
  const anyTu2 = out.some((m) => Array.isArray(m.content) && m.content.some((b) => b.type === 'tool_use' && b.id === 'tu_2'));
  const anyResult2 = out.some((m) => Array.isArray(m.content) && m.content.some((b) => b.type === 'tool_result' && b.tool_use_id === 'tu_2' && b.is_error));
  assert.equal(anyTu2, true);
  assert.equal(anyResult2, true);
  // the assistant text is retained
  const hasText = out.some((m) => m.role === 'assistant' && /thinking out loud/.test(JSON.stringify(m.content)));
  assert.ok(hasText, 'assistant text kept after dropping its orphan tool_use');
});

test('(e) leading assistant/tool messages are dropped so msg[0] is user', () => {
  const ctx = [
    { role: 'assistant', content: 'I am mid-thought from a prior projection' },
    toolResult('tu_lead', 'orphan result with no use'),
    { role: 'user', content: 'real start' },
    { role: 'assistant', content: 'ok' },
  ];
  const out = buildInitialCodingMessages({ prompt: 'go', contextMessages: ctx });
  assertProviderSafe(out);
  assert.equal(out[0].role, 'user');
});

test('(f) a long trail is bounded but never splits a pair nor drops the prompt', () => {
  // 60 turns of find/result with large outputs → must exceed a tiny window.
  const ctx = [{ role: 'user', content: 'big task' }];
  for (let i = 0; i < 60; i++) {
    ctx.push(assistantWithTool(`step ${i}`, `tu_${i}`, 'run_shell', { command: `cmd ${i}` }));
    ctx.push(toolResult(`tu_${i}`, 'X'.repeat(4000)));
  }
  ctx.push({ role: 'assistant', content: 'I propose a plan' });
  const svc = new CompactionService({ contextWindow: 4000, pruneMaxToolOutputChars: 200 });
  const out = buildInitialCodingMessages({ prompt: 'go ahead.', contextMessages: ctx, compactionService: svc });
  assertProviderSafe(out);
  assert.ok(estimateMessagesTokens(out) <= 4000 * 0.6 + 2000, 'bounded near budget');
  assert.equal(out[out.length - 1].content, 'go ahead.', 'current prompt retained');
});

test('(g) checkpoint resumeMessages are returned unchanged', () => {
  const resume = [{ role: 'user', content: 'restored' }, { role: 'assistant', content: 'restored reply' }];
  const out = buildInitialCodingMessages({ prompt: 'ignored', resumeMessages: resume, contextMessages: [{ role: 'user', content: 'x' }] });
  assert.strictEqual(out, resume);
});

test('(h) empty / missing context falls back to the prompt-only seed', () => {
  assert.deepEqual(buildInitialCodingMessages({ prompt: 'hello' }), [{ role: 'user', content: 'hello' }]);
  assert.deepEqual(buildInitialCodingMessages({ prompt: 'hello', contextMessages: [] }), [{ role: 'user', content: 'hello' }]);
  assert.deepEqual(buildInitialCodingMessages({ prompt: 'hello', contextMessages: [{ role: 'system', content: 'x' }] }), [{ role: 'user', content: 'hello' }]);
});
