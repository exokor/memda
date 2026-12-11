'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  CompactionService,
  selectSummaryChunks,
  DEFAULT_PRUNE_THRESHOLD,
  DEFAULT_THRESHOLD,
} = require('../coding/compaction-service');

function bigToolTurn(id, toolName, chars) {
  return [
    { role: 'assistant', content: [{ type: 'tool_use', id, name: toolName, input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'x'.repeat(chars) }] },
  ];
}

test('prune evicts old re-derivable tool outputs but protects the recent tail', () => {
  const service = new CompactionService({ contextWindow: 200000, pruneProtectTokens: 2000 });
  const messages = [
    { role: 'user', content: 'do the task' },
    ...bigToolTurn('t1', 'read_file', 20000),
    ...bigToolTurn('t2', 'grep_files', 20000),
    ...bigToolTurn('t3', 'read_file', 5000), // recent — inside protect budget
  ];
  const result = service.prune(messages);

  assert.equal(result.pruned, true);
  assert.equal(result.prunedBlocks, 2);
  assert.ok(result.tokensAfter < result.tokensBefore);
  // old re-derivable outputs are EVICTED to a re-read pointer (not truncated)
  assert.match(result.messages[2].content[0].content, /\[evicted \d+ chars of old read_file output/);
  assert.match(result.messages[2].content[0].content, /re-read the file if you need it/);
  assert.match(result.messages[4].content[0].content, /\[evicted \d+ chars/);
  // recent tail untouched
  assert.equal(result.messages[6].content[0].content.length, 5000);
});

test('prune eviction pointer names the file / command to re-read', () => {
  const service = new CompactionService({ contextWindow: 200000, pruneProtectTokens: 100 });
  const messages = [
    { role: 'user', content: 'task' },
    { role: 'assistant', content: [{ type: 'tool_use', id: 'r1', name: 'read_file', input: { file_path: '/repo/src/app.js' } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'r1', content: 'x'.repeat(20000) }] },
    { role: 'assistant', content: [{ type: 'tool_use', id: 's1', name: 'run_shell', input: { command: 'npm test' } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 's1', content: 'y'.repeat(20000) }] },
    { role: 'user', content: [{ type: 'text', text: 'recent' }] },
  ];
  const result = service.prune(messages);
  assert.match(result.messages[2].content[0].content, /re-read `\/repo\/src\/app\.js`/);
  assert.match(result.messages[4].content[0].content, /re-run `npm test`/);
  // tool_use ↔ tool_result pairing is preserved (only the result content shrank)
  assert.equal(result.messages[2].content[0].tool_use_id, 'r1');
});

test('prune is idempotent and pure', () => {
  const service = new CompactionService({ contextWindow: 200000, pruneProtectTokens: 100 });
  const messages = [
    { role: 'user', content: 'task' },
    ...bigToolTurn('t1', 'read_file', 20000),
    { role: 'user', content: [{ type: 'text', text: 'recent' }] },
  ];
  const original = JSON.stringify(messages);
  const first = service.prune(messages);
  assert.equal(first.pruned, true);
  assert.equal(JSON.stringify(messages), original, 'input messages must not be mutated');

  const second = service.prune(first.messages);
  assert.equal(second.pruned, false, 're-pruning already-pruned history is a no-op');
});

test('prune skips protected tools', () => {
  const service = new CompactionService({ contextWindow: 200000, pruneProtectTokens: 100, pruneProtectedTools: ['skill'] });
  const messages = [
    { role: 'user', content: 'task' },
    ...bigToolTurn('t1', 'skill', 20000),
    ...bigToolTurn('t2', 'read_file', 20000),
    { role: 'user', content: [{ type: 'text', text: 'recent' }] },
  ];
  const result = service.prune(messages);
  assert.equal(result.prunedBlocks, 1);
  assert.equal(result.messages[2].content[0].content.length, 20000, 'skill output preserved');
  assert.match(result.messages[4].content[0].content, /\[evicted/);
});

test('prune handles array-form tool_result content', () => {
  const service = new CompactionService({ contextWindow: 200000, pruneProtectTokens: 100 });
  const messages = [
    { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'grep_files', input: {} }] },
    {
      role: 'user',
      content: [{
        type: 'tool_result',
        tool_use_id: 't1',
        content: [{ type: 'text', text: 'y'.repeat(30000) }],
      }],
    },
    { role: 'user', content: [{ type: 'text', text: 'recent' }] },
  ];
  const result = service.prune(messages);
  assert.equal(result.pruned, true);
  assert.equal(typeof result.messages[1].content[0].content, 'string');
  assert.match(result.messages[1].content[0].content, /\[evicted/);
});

test('shouldPrune fires earlier than shouldCompact', () => {
  const service = new CompactionService({ contextWindow: 100000 });
  assert.ok(DEFAULT_PRUNE_THRESHOLD < DEFAULT_THRESHOLD);
  const sized = (tokens) => ({ messages: [], systemTokens: tokens });
  assert.equal(service.shouldPrune(sized(65000)), true);
  assert.equal(service.shouldCompact(sized(65000)), false);
  assert.equal(service.shouldCompact(sized(80000)), true);
  // actual usage wins over estimates
  assert.equal(service.shouldPrune({ messages: [], systemTokens: 0, usage: { input: 61000 } }), true);
});

test('selectSummaryChunks keeps oldest chunks plus the newest and reports the gap', () => {
  assert.deepEqual(selectSummaryChunks('short', 100, 4), { chunks: ['short'], omittedChars: 0 });

  const text = 'a'.repeat(250) + 'Z'.repeat(50);
  const exact = selectSummaryChunks(text, 100, 4);
  assert.equal(exact.chunks.length, 3);
  assert.equal(exact.omittedChars, 0);

  const big = 'A'.repeat(100) + 'B'.repeat(100) + 'C'.repeat(100) + 'D'.repeat(100) + 'E'.repeat(100) + 'F'.repeat(60);
  const over = selectSummaryChunks(big, 100, 4);
  assert.equal(over.chunks.length, 4);
  assert.equal(over.chunks[0][0], 'A');
  assert.equal(over.chunks[2][0], 'C');
  assert.equal(over.chunks[3][0], 'F', 'newest chunk must survive');
  assert.equal(over.omittedChars, big.length - 360);
});

test('summarization chains chunk summaries so late facts survive', async () => {
  const calls = [];
  const provider = {
    async chat({ messages }) {
      calls.push(messages[0].content);
      return { content: [
        '<compaction-summary>',
        `  <session-intent>SUMMARY(${calls.length})</session-intent>`,
        `  <action-sequence>SUMMARY(${calls.length})</action-sequence>`,
        '  <artifact-trail>No artifacts.</artifact-trail>',
        '  <breadcrumbs>Retain the chained summary.</breadcrumbs>',
        '  <open-questions>None.</open-questions>',
        '</compaction-summary>',
      ].join('\n') };
    },
  };
  const service = new CompactionService({ contextWindow: 200000, provider, model: 'fake' });
  // Multiple chunks of head history (formatMessageForSummary caps each
  // message at 12k chars): the planted fact lives past the old 60k cap.
  const head = [
    ...Array.from({ length: 6 }, () => ({ role: 'user', content: 'k'.repeat(12000) })),
    { role: 'user', content: 'PLANTED_FACT_42 lives here' },
  ];
  const summary = await service._summarize(head, { head, tailStartId: 'msg_2' });

  assert.equal(calls.length, 2, 'one summarize call per chunk');
  assert.match(calls[1], /SUMMARY\(1\)/, 'second call carries the first summary');
  assert.match(calls[1], /PLANTED_FACT_42/, 'late head content reaches the summarizer');
  assert.match(summary, /SUMMARY\(2\)/);
});

test('compact sheds pinned user turns when the compacted result remains over budget', async () => {
  const provider = { async chat() { return { content: [
    '<compaction-summary>',
    '  <session-intent>compact summary</session-intent>',
    '  <action-sequence>compact summary</action-sequence>',
    '  <artifact-trail>No artifacts.</artifact-trail>',
    '  <breadcrumbs>Use retained tail.</breadcrumbs>',
    '  <open-questions>None.</open-questions>',
    '</compaction-summary>',
  ].join('\n') }; } };
  const service = new CompactionService({
    provider,
    model: 'fake',
    contextWindow: 500,
    threshold: 0.2,
    tailTokenBudget: 1,
    keepRecentUserTurns: 0,
    // This test exercises the ordinary pinned-user-turn shedding loop, not
    // the near-full minimal shape (which would otherwise legitimately
    // preempt it given this test's tiny contextWindow). Disable the
    // near-full carve-out here; it has its own dedicated tests.
    nearFullFraction: 10,
  });
  const pinnedText = 'IMPORTANT_USER_CORRECTION '.repeat(100);
  const messages = [
    { role: 'user', content: pinnedText },
    { role: 'assistant', content: 'ack' },
    { role: 'user', content: pinnedText },
    { role: 'assistant', content: 'ack' },
    { role: 'user', content: 'recent tail survives' },
  ];

  const result = await service.compact(messages, { reason: 'token_pressure' });
  assert.equal(result.compacted, true);
  assert.equal(result.metadata.pinned_user_turn_count, 0);
  assert.ok(!JSON.stringify(result.messages).includes('IMPORTANT_USER_CORRECTION'));
  assert.ok(JSON.stringify(result.messages).includes('recent tail survives'));
});

test('selectTail never splits an assistant tool_use from its user tool_result', () => {
  const service = new CompactionService({ contextWindow: 200000, tailTokenBudget: 1,
    keepRecentUserTurns: 4,
  });
  const messages = [
    { role: 'user', content: 'perform the task' },
    ...bigToolTurn('t1', 'run_shell', 20),
    ...bigToolTurn('t2', 'run_shell', 20),
    ...bigToolTurn('t3', 'run_shell', 20),
    ...bigToolTurn('t4', 'run_shell', 20),
    ...bigToolTurn('t5', 'run_shell', 20),
  ];

  const { tail } = service.selectTail(messages);
  const firstBlock = Array.isArray(tail[0]?.content) ? tail[0].content[0] : null;
  assert.notEqual(firstBlock?.type, 'tool_result', 'tail must not begin with an orphaned tool_result');

  const uses = new Set();
  const results = new Set();
  for (const message of tail) {
    for (const block of Array.isArray(message.content) ? message.content : []) {
      if (block.type === 'tool_use') uses.add(block.id);
      if (block.type === 'tool_result') results.add(block.tool_use_id);
    }
  }
  assert.deepEqual(results, uses, 'retained tool uses and results remain an atomic exchange');
});

// --- token measurement keys off the provider's real occupancy ---------------
// Regression: a coding history exceeded its context window because the
// pre-turn shouldCompact/shouldPrune check used only the chars/4 text estimate
// (image-blind, undercounts code/diff history) and never the real provider
// occupancy the UI already showed. Now _measuredTokens uses max(actual, est).

test('shouldCompact fires on real occupancy even when the text estimate is low', () => {
  const service = new CompactionService({ contextWindow: 200000, threshold: 0.75 });
  // A tiny message history — the chars/4 estimate is well under 150k...
  const messages = [
    { role: 'user', content: 'where is the latest html file?' },
    { role: 'assistant', content: 'It is at /repo/index.html' },
  ];
  // ...but the provider reported a 234.8k prompt last turn (images + cached
  // history the estimate can't see). Compaction MUST fire.
  assert.equal(service.shouldCompact({ messages, systemTokens: 500 }), false,
    'estimate alone is under threshold');
  assert.equal(
    service.shouldCompact({ messages, systemTokens: 500, usage: { input: 234800 } }),
    true,
    'real occupancy over 150k triggers compaction');
  assert.equal(
    service.shouldPrune({ messages, systemTokens: 500, usage: { input: 130000 } }),
    true,
    'real occupancy over the 120k prune line triggers pruning');
});

test('shouldCompact still fires on the estimate when the real occupancy is stale-low', () => {
  const service = new CompactionService({ contextWindow: 200000, threshold: 0.75 });
  // Huge freshly-appended history the estimate sees, but a stale tiny usage
  // number from an earlier turn. max() must not let the stale number win.
  const messages = [
    { role: 'user', content: 'x'.repeat(900000) }, // ~270k est tokens
  ];
  assert.equal(
    service.shouldCompact({ messages, systemTokens: 0, usage: { input: 1000 } }),
    true,
    'estimate over threshold fires even though real occupancy is stale-low');
});

test('_measuredTokens returns the larger of actual occupancy and text estimate', () => {
  const service = new CompactionService({ contextWindow: 200000 });
  const messages = [{ role: 'user', content: 'x'.repeat(4000) }]; // ~1200 est
  const estOnly = service._measuredTokens({ messages });
  assert.ok(estOnly > 0 && estOnly < 5000);
  assert.equal(service._measuredTokens({ messages, usage: { input: 50000 } }), 50000,
    'actual wins when larger');
  assert.equal(service._measuredTokens({ messages, usage: { input: 10 } }), estOnly,
    'estimate wins when larger');
});

// --- image-aware token estimation (restart blind-spot) ----------------------
// Regression: on the first turn after a Memda restart, lastTurnRawUsage was
// null, so there was no real provider occupancy and the pre-turn check fell
// back to the text estimate. The chars/4 estimate was image-BLIND: referenced
// screenshots ({type:'image',url:'…'}) counted as ~0, dropping the estimate
// under the gate so compaction was skipped. Images are now billed at a flat rate.

const {
  estimateMessagesTokens,
  estimateBlockTokens,
  calibrationRatio,
  IMAGE_TOKEN_COST,
} = require('../context/token-counter');

test('estimateBlockTokens bills image blocks at a flat rate, not their payload size', () => {
  const ref = { type: 'image', name: 'a.png', mediaType: 'image/png', url: '/api/images/file/a.png' };
  assert.equal(estimateBlockTokens(ref), IMAGE_TOKEN_COST);
  // a referenced image's JSON is tiny — image-blind counting would bill ~0
  const refJsonTokens = Math.ceil((JSON.stringify(ref).length / 4) * 1.2);
  assert.ok(IMAGE_TOKEN_COST > refJsonTokens * 5, 'image billed far above its reference JSON');
  // an inline base64 image must NOT be billed by its data URL (massive overcount)
  const inline = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'A'.repeat(500000) } };
  assert.equal(estimateBlockTokens(inline), IMAGE_TOKEN_COST);
  // images nested in a tool_result (e.g. a screenshot result) are counted too
  const shot = { type: 'tool_result', tool_use_id: 't', content: [{ type: 'text', text: 'shot' }, ref] };
  assert.ok(estimateBlockTokens(shot) >= IMAGE_TOKEN_COST);
});

test('image blocks push a near-threshold history over the compaction gate', () => {
  const service = new CompactionService({ contextWindow: 200000, threshold: 0.75 });
  const textChars = 480000; // ~144k est tokens — just under the 150k gate
  const base = [{ role: 'user', content: 'x'.repeat(textChars) }];
  assert.equal(service.shouldCompact({ messages: base }), false, 'text alone is under the gate');
  assert.ok(estimateMessagesTokens(base) < 150000);
  const withImages = [
    { role: 'user', content: 'x'.repeat(textChars) },
    { role: 'user', content: Array.from({ length: 6 }, () => ({ type: 'image', url: '/img.png' })) },
  ];
  assert.equal(service.shouldCompact({ messages: withImages }), true,
    'image blocks counted at the flat rate push the estimate over the gate');
});

test('coding compaction records actual usage and applies calibration only to the matching model', () => {
  const messages = [{ role: 'user', content: 'x'.repeat(1000) }];
  const provider = { type: 'r5-coding-test' };
  const alpha = new CompactionService({ contextWindow: 200000, provider, model: 'alpha' });
  const beta = new CompactionService({ contextWindow: 200000, provider, model: 'beta' });
  const rawEstimate = estimateMessagesTokens(messages);

  alpha.observeUsage({ messages, usage: { input: rawEstimate * 2 } });
  assert.equal(calibrationRatio({ provider: provider.type, model: 'alpha' }), 2);
  assert.equal(calibrationRatio({ provider: provider.type, model: 'beta' }), 1);
  assert.equal(alpha._measuredTokens({ messages }), rawEstimate * 2);
  assert.equal(beta._measuredTokens({ messages }), rawEstimate);

  alpha.observeUsage({ messages, usage: { input: rawEstimate } });
  assert.ok(Math.abs(calibrationRatio({ provider: provider.type, model: 'alpha' }) - 1.71) < 1e-9,
    'a second observation updates the per-model EMA rather than replacing it');
});

// Truth-telling: a thrown provider call during summarization must not be
// silently swallowed. Compaction still degrades to the mechanical fallback
// summary (never hard-fails a turn over this), but the caller must be able
// to tell that happened and why. See coding/compaction-service.js
// `_summarize`'s catch and `describeSummarizationFailure`.
test('_summarize reports degradation with the provider failure reason when the model call throws', async () => {
  const err = new Error('model blocked for this configuration');
  err.providerError = { type: 'route_forbidden', status: 403, message: 'model blocked for this configuration' };
  const provider = { async chat() { throw err; } };
  const service = new CompactionService({ contextWindow: 200000, provider, model: 'claude-opus-5' });
  const diagnostics = { degraded: false, reason: null };
  const messages = [{ role: 'user', content: 'do the task' }];

  const summary = await service._summarize(messages, { head: messages, tailStartId: 'msg_0' }, { diagnostics });

  assert.equal(typeof summary, 'string');
  assert.ok(summary.length > 0, 'still returns a usable mechanical fallback summary');
  assert.equal(diagnostics.degraded, true);
  assert.match(diagnostics.reason, /403|route_forbidden/, 'names the provider failure, not just a generic message');
});

test('_summarize reports no degradation when the model call succeeds with a structured summary', async () => {
  const provider = {
    async chat() {
      return { content: [
        '<compaction-summary>',
        '  <session-intent>intent</session-intent>',
        '  <action-sequence>did stuff</action-sequence>',
        '  <artifact-trail>none</artifact-trail>',
        '  <breadcrumbs>none</breadcrumbs>',
        '  <open-questions>none</open-questions>',
        '</compaction-summary>',
      ].join('\n') };
    },
  };
  const service = new CompactionService({ contextWindow: 200000, provider, model: 'claude-opus-5' });
  const diagnostics = { degraded: false, reason: null };
  const messages = [{ role: 'user', content: 'do the task' }];

  const summary = await service._summarize(messages, { head: messages, tailStartId: 'msg_0' }, { diagnostics });

  assert.match(summary, /<compaction-summary>/);
  assert.equal(diagnostics.degraded, false);
  assert.equal(diagnostics.reason, null);
});

function bigConversation(turns = 20) {
  const messages = [];
  for (let i = 0; i < turns; i += 1) {
    messages.push({ role: 'user', content: `turn ${i} `.repeat(200) });
    messages.push({ role: 'assistant', content: `answer ${i} `.repeat(200) });
  }
  return messages;
}

test('compact() surfaces summaryDegraded/summaryDegradedReason on the result and metadata when the provider throws', async () => {
  const err = new Error('model blocked for this configuration');
  err.providerError = { type: 'route_forbidden', status: 403, message: 'model blocked for this configuration' };
  const provider = { async chat() { throw err; } };
  const service = new CompactionService({ provider, model: 'claude-opus-5', contextWindow: 200000, threshold: 0.75 });

  const result = await service.compact(bigConversation(), { reason: 'manual', sessionId: 's1', cwd: '/tmp' });

  assert.equal(result.compacted, true, 'still compacts mechanically despite the provider failure');
  assert.equal(result.summaryDegraded, true);
  assert.match(result.summaryDegradedReason, /403|route_forbidden/);
  assert.equal(result.metadata.summary_degraded, true);
  assert.match(result.metadata.summary_degraded_reason, /403|route_forbidden/);
});

test('compact() reports no degradation on the result or metadata when the provider call succeeds', async () => {
  const provider = {
    async chat() {
      return { content: [
        '<compaction-summary>',
        '  <session-intent>intent</session-intent>',
        '  <action-sequence>did stuff</action-sequence>',
        '  <artifact-trail>none</artifact-trail>',
        '  <breadcrumbs>none</breadcrumbs>',
        '  <open-questions>none</open-questions>',
        '</compaction-summary>',
      ].join('\n') };
    },
  };
  const service = new CompactionService({ provider, model: 'claude-opus-5', contextWindow: 200000, threshold: 0.75 });

  const result = await service.compact(bigConversation(), { reason: 'manual', sessionId: 's1', cwd: '/tmp' });

  assert.equal(result.compacted, true);
  assert.equal(result.summaryDegraded, false);
  assert.equal(result.summaryDegradedReason, null);
  assert.equal(result.metadata.summary_degraded, false);
  assert.equal(result.metadata.summary_degraded_reason, null);
});
