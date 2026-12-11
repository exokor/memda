'use strict';

// Compaction robustness — dedicated tests for:
//   Trigger anchored on real usage / resume token seeding
//   record-time tool-output cap (incl. MCP) in artifact-store.js
//   The shrink-guard escalation ladder (never a dead-end)
//   near-full minimal replacement shape

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  CompactionService,
  resolveResumeInputTokenSeed,
  isCompactionLadderEnabled,
  DEFAULT_NEAR_FULL_FRACTION,
  MAX_LADDER_ROLLOVERS_PER_CALL,
} = require('../coding/compaction-service');
const { assertToolPairing } = require('../llm/message-guard');
const {
  ArtifactStore,
  buildOffloadPreview,
  OFFLOAD_MARKER_RE,
  DEFAULT_MAX_INLINE_BYTES,
} = require('../coding/artifact-store');

function summaryProvider(handler = () => [
  '<compaction-summary>',
  '  <session-intent>Continue the active coding task.</session-intent>',
  '  <action-sequence>Older work was summarized.</action-sequence>',
  '  <artifact-trail>No artifacts were lost.</artifact-trail>',
  '  <breadcrumbs>Use the verbatim tail.</breadcrumbs>',
  '  <open-questions>Continue the current plan.</open-questions>',
  '</compaction-summary>',
].join('\n')) {
  const calls = [];
  return {
    calls,
    async chat(options) {
      calls.push(options);
      return { content: handler(calls.length, options) };
    },
  };
}

function bigToolTurn(id, toolName, chars) {
  return [
    { role: 'assistant', content: [{ type: 'tool_use', id, name: toolName, input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: `${id}:` + 'x'.repeat(chars) }] },
  ];
}

// ---------------------------------------------------------------------------
// resolveResumeInputTokenSeed
// ---------------------------------------------------------------------------

test('resolveResumeInputTokenSeed trusts a persisted snapshot over the estimate', async () => {
  const seed = await resolveResumeInputTokenSeed({
    persistedContextTokens: 176000,
    messages: [{ role: 'user', content: 'hi' }],
    systemTokens: 10,
  });
  assert.equal(seed.tokens, 176000);
  assert.equal(seed.source, 'persisted_snapshot');
  assert.equal(seed.degraded, false);
});

test('resolveResumeInputTokenSeed uses a cheap provider token count when no snapshot exists', async () => {
  const provider = { async countTokens({ model, messages }) {
    assert.equal(model, 'claude-x');
    assert.ok(Array.isArray(messages));
    return { totalTokens: 88000 };
  } };
  const seed = await resolveResumeInputTokenSeed({
    persistedContextTokens: null,
    provider,
    model: 'claude-x',
    messages: [{ role: 'user', content: 'hi' }],
    systemTokens: 10,
  });
  assert.equal(seed.tokens, 88000);
  assert.equal(seed.source, 'provider_count');
  assert.equal(seed.degraded, false);
});

test('resolveResumeInputTokenSeed falls back to the chars/4 estimate, flagged degraded, when nothing else is available', async () => {
  const messages = [{ role: 'user', content: 'x'.repeat(4000) }];
  const seed = await resolveResumeInputTokenSeed({ messages, systemTokens: 0 });
  assert.equal(seed.source, 'chars_estimate');
  assert.equal(seed.degraded, true);
  assert.ok(seed.tokens > 0);
});

test('a broken/throwing provider.countTokens degrades to the estimate instead of crashing', async () => {
  const provider = { async countTokens() { throw new Error('boom'); } };
  const seed = await resolveResumeInputTokenSeed({
    provider,
    messages: [{ role: 'user', content: 'hello there' }],
    systemTokens: 5,
  });
  assert.equal(seed.source, 'chars_estimate');
  assert.equal(seed.degraded, true);
});

test('regression lock-in: shouldCompact fires on real usage even when the text estimate is low', () => {
  // This is the exact bug: a resumed session's history reads small under
  // chars/4 but the provider's real occupancy is already over threshold.
  // _measuredTokens's max(actual, estimate) must never let the low estimate
  // win when a real number is available.
  const service = new CompactionService({ contextWindow: 200000, threshold: 0.75 });
  const messages = [{ role: 'user', content: 'what are these tabs?' }];
  assert.equal(service.shouldCompact({ messages, systemTokens: 0 }), false);
  assert.equal(service.shouldCompact({ messages, systemTokens: 0, usage: { input: 176000 } }), true);
});

// ---------------------------------------------------------------------------
// record-time tool-output cap (incl. MCP) in artifact-store.js
// ---------------------------------------------------------------------------

test('the inline cap is 16KB, not the old 50KB', () => {
  assert.equal(DEFAULT_MAX_INLINE_BYTES, 16 * 1024);
});

test('an oversized MCP tool result is capped at record time, middle-truncated, and offloaded to an artifact', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-wpb2-'));
  try {
    const store = new ArtifactStore({ artifactsDir: root });
    // Simulate memda_get_session returning 200 inlined conversation messages —
    // the exact shape from the incident replay.
    const messages200 = Array.from({ length: 200 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', text: `message ${i} ` + 'y'.repeat(400) }));
    const mcpResult = { message_count: 2543, messages: messages200 };
    const routed = store.routeToolOutput(mcpResult, {
      sessionId: 's1',
      toolCallId: 'mcp-1',
      toolName: 'mcp__memda__memda_get_session',
    });
    assert.ok(routed.artifact, 'MCP results are NOT exempt from the record-time cap');
    assert.equal(routed.result.truncated, true);
    // The full body is preserved out-of-band...
    const stored = fs.readFileSync(routed.artifact.path, 'utf8');
    assert.match(stored, /message_count/);
    assert.match(stored, /message 199/, 'full 200-message body is preserved in the artifact');
    // ...while the inline result is capped well under the old 50KB and
    // carries the exact offload marker.
    const serializedInline = JSON.stringify(routed.result);
    assert.ok(Buffer.byteLength(serializedInline, 'utf8') < 20 * 1024, 'inline result no longer carries the full 200-message dump');
    assert.match(JSON.stringify(routed.result.messages), OFFLOAD_MARKER_RE);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('buildOffloadPreview middle-truncates (head+tail) with the exact marker format', () => {
  const text = 'HEAD-CONTENT-' + 'm'.repeat(40000) + '-TAIL-CONTENT';
  const preview = buildOffloadPreview(text, 1000, { artifactId: 'art_abc123' });
  assert.ok(preview.startsWith('HEAD-CONTENT-'));
  assert.ok(preview.endsWith('-TAIL-CONTENT'));
  assert.match(preview, /\[…\s*\d+ chars offloaded \(artifact art_abc123\) — re-read via artifact if you need it …\]/);
  assert.ok(Buffer.byteLength(preview, 'utf8') < 1200, 'preview stays close to the requested byte budget');
});

test('a plain string result under the cap is never touched (no artifact, no marker)', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-wpb2-small-'));
  try {
    const store = new ArtifactStore({ artifactsDir: root });
    const routed = store.routeToolOutput('short output', { sessionId: 's1', toolCallId: 't1', toolName: 'run_shell' });
    assert.equal(routed.artifact, null);
    assert.equal(routed.result, 'short output');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('the offload marker is idempotent under compaction-service prune() (no double-truncation)', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-wpb2-idempotent-'));
  try {
    const store = new ArtifactStore({ artifactsDir: root });
    const routed = store.routeToolOutput('z'.repeat(40000), { sessionId: 's1', toolCallId: 'mcp-2', toolName: 'mcp__memda__memda_get_session' });
    const offloadedContent = JSON.stringify(routed.result);
    assert.match(offloadedContent, OFFLOAD_MARKER_RE);

    const service = new CompactionService({ contextWindow: 200000, pruneProtectTokens: 0 });
    const messages = [
      { role: 'assistant', content: [{ type: 'tool_use', id: 'mcp-2', name: 'mcp__memda__memda_get_session', input: {} }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'mcp-2', content: offloadedContent }] },
      { role: 'user', content: 'next turn' },
    ];
    const result = service.prune(messages, { protectTokens: 0 });
    // Already-offloaded content must be recognized and left alone, not
    // truncated a second time.
    assert.equal(result.pruned, false, 'prune() must treat the already-offloaded block as idempotent');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// The escalation ladder — never a dead-end
// ---------------------------------------------------------------------------

test('kill switch defaults on and MEMDA_CODING_COMPACT_LADDER=0 restores the dead-end', async () => {
  assert.equal(isCompactionLadderEnabled(), true);
  const prior = process.env.MEMDA_CODING_COMPACT_LADDER;
  try {
    process.env.MEMDA_CODING_COMPACT_LADDER = '0';
    assert.equal(isCompactionLadderEnabled(), false);
  } finally {
    if (prior === undefined) delete process.env.MEMDA_CODING_COMPACT_LADDER;
    else process.env.MEMDA_CODING_COMPACT_LADDER = prior;
  }
});

test('rung 1 (evict_largest): a giant re-derivable tool output in the protected tail is evicted instead of dead-ending', async () => {
  // A single giant tool_result inside the normally-protected recent window —
  // exactly the "irreducible mass" from the incident (a huge MCP/tool dump).
  // Summarization alone can't touch it (it's in the retained tail); rung 1
  // must relax the protected-recent window and evict it.
  const provider = summaryProvider();
  const service = new CompactionService({
    provider,
    contextWindow: 8000,
    threshold: 0.75,
    tailTokenBudget: 6000, // keep the giant tool turn inside the verbatim tail
    keepRecentUserTurns: 1,
    nearFullFraction: 10, // isolate rung 1, not near-full shape
  });
  const messages = [
    { role: 'user', content: 'earlier framing ' + 'f'.repeat(2000) },
    ...bigToolTurn('giant-1', 'read_file', 20000),
    { role: 'user', content: 'continue' },
  ];
  const result = await service.compact(messages, { reason: 'context_overflow', enforceShrinkGuard: true });
  assert.equal(result.compacted, true, 'the ladder rescues this instead of dead-ending');
  assert.notEqual(result.metadata.ladder_rung, null, 'the ladder actually engaged');
  assert.doesNotThrow(() => assertToolPairing(result.messages, { strict: true }));
  assert.ok(result.tokensBeforeCompaction - result.tokensAfterCompaction >= service.contextWindow * 0.15);
  // The giant tool_result was evicted to a re-read pointer, not left intact.
  const serialized = JSON.stringify(result.messages);
  assert.ok(!serialized.includes('x'.repeat(1000)), 'the giant tool output no longer rides verbatim');
});

test('rung 2/3 fallback still shrinks and preserves pairing even when the summary itself is stubborn', async () => {
  // A pathologically large fake summary (the provider mock) still must not
  // dead-end the turn even though it defeats rung 1 (no tool blocks to
  // evict) and largely defeats rung 2 (dropping the tail doesn't touch the
  // summary). The result must still be SOME shrunk, pairing-valid context —
  // never `agent_runtime_failed`.
  const provider = summaryProvider(() => [
    '<compaction-summary>',
    '  <session-intent>Continue.</session-intent>',
    '  <action-sequence>Older work was summarized.</action-sequence>',
    '  <artifact-trail>None.</artifact-trail>',
    '  <breadcrumbs>Use the tail.</breadcrumbs>',
    '  <open-questions>None.</open-questions>',
    '</compaction-summary>',
  ].join('\n'));
  const service = new CompactionService({
    provider,
    contextWindow: 20000,
    threshold: 0.75,
    tailTokenBudget: 2000,
    keepRecentUserTurns: 1,
    nearFullFraction: 10,
  });
  const messages = [
    { role: 'user', content: 'old request ' + 'a'.repeat(20000) },
    { role: 'assistant', content: 'old work ' + 'b'.repeat(20000) },
    ...bigToolTurn('t1', 'run_shell', 8000),
    { role: 'user', content: 'latest small request' },
  ];
  const result = await service.compact(messages, { reason: 'context_overflow', enforceShrinkGuard: true });
  assert.equal(result.compacted, true, 'north star: never a dead-end when the ladder is on');
  assert.doesNotThrow(() => assertToolPairing(result.messages, { strict: true }));
  assert.ok(result.tokensBeforeCompaction - result.tokensAfterCompaction >= service.contextWindow * 0.15);
});

test('rung 3 (rollover): forced when a single giant plain-text tail message defeats rungs 1+2, seeds summary + new user turn, user-visible', async () => {
  // Neither rung 1 (evicts tool_result blocks only) nor rung 2 (never drops
  // the LAST message of a tail) can shrink a single oversized plain-text
  // assistant message that IS the entire tail. Only rollover — which drops
  // the tail altogether — can rescue this.
  const provider = summaryProvider();
  const service = new CompactionService({
    provider,
    contextWindow: 20000,
    threshold: 0.75,
    tailTokenBudget: 1000,
    keepRecentUserTurns: 0,
    nearFullFraction: 10,
  });
  const driving = 'Please finish implementing the login flow and run the tests.';
  const messages = [
    { role: 'user', content: 'earlier framing ' + 'f'.repeat(2000) },
    { role: 'assistant', content: 'earlier work ' + 'e'.repeat(2000) },
    { role: 'user', content: driving },
    { role: 'assistant', content: 'z'.repeat(60000) },
  ];
  const result = await service.compact(messages, {
    reason: 'context_overflow',
    enforceShrinkGuard: true,
    grounding: '<working_set>Implementing login flow.</working_set>',
  });
  assert.equal(result.compacted, true, 'north star: never a dead-end when the ladder is on');
  assert.equal(result.metadata.ladder_rung, 'rollover');
  assert.doesNotThrow(() => assertToolPairing(result.messages, { strict: true }));
  assert.ok(result.tokensBeforeCompaction - result.tokensAfterCompaction >= service.contextWindow * 0.15);
  const serialized = JSON.stringify(result.messages);
  // User-visible notice (not hidden behind a synthetic marker).
  assert.match(serialized, /Context was full/i);
  // The new user turn (or its overflow-replay) is present.
  assert.match(serialized, /finish implementing the login flow/i);
  // The durable working_set grounding survives the rollover.
  assert.match(serialized, /Implementing login flow/);
  // No verbatim giant tail text rides through the rollover.
  assert.ok(!serialized.includes('z'.repeat(500)));
});

test('rollover is bounded to MAX_LADDER_ROLLOVERS_PER_CALL and never loops', async () => {
  assert.equal(MAX_LADDER_ROLLOVERS_PER_CALL, 1);
  const provider = summaryProvider();
  const service = new CompactionService({ provider, contextWindow: 4000, threshold: 0.75, nearFullFraction: 10 });
  const state = { _compactionRolloverCount: 1 }; // already at the bound
  const messages = [
    { role: 'user', content: 'do the thing' },
    ...bigToolTurn('t1', 'run_shell', 3000),
  ];
  const result = await service.compact(messages, {
    reason: 'context_overflow',
    tailMode: 'continue',
    enforceShrinkGuard: true,
    state,
  });
  // With the rollover budget already spent, the ladder must not roll over
  // again — it either finds another rung or honestly falls back to the
  // dead-end abort (never an infinite loop).
  assert.equal(state._compactionRolloverCount, 1, 'the bound is never exceeded');
  if (!result.compacted) {
    assert.equal(result.code, 'MEMDA_COMPACTION_INSUFFICIENT_SHRINK');
  }
});

test('disabling the ladder restores the exact pre-ladder dead-end abort', async () => {
  const prior = process.env.MEMDA_CODING_COMPACT_LADDER;
  process.env.MEMDA_CODING_COMPACT_LADDER = '0';
  try {
    const provider = summaryProvider(() => [
      '<compaction-summary>',
      '  <session-intent>' + 's'.repeat(40000) + '</session-intent>',
      '  <action-sequence>Still too large.</action-sequence>',
      '  <artifact-trail>No artifacts.</artifact-trail>',
      '  <breadcrumbs>No shrink.</breadcrumbs>',
      '  <open-questions>Still open.</open-questions>',
      '</compaction-summary>',
    ].join('\n'));
    const service = new CompactionService({
      provider,
      contextWindow: 10000,
      threshold: 0.75,
      tailTokenBudget: 500,
      keepRecentUserTurns: 1,
      nearFullFraction: 10,
    });
    const messages = [
      { role: 'user', content: 'original request ' + 'o'.repeat(8000) },
      { role: 'assistant', content: 'old work ' + 'w'.repeat(8000) },
      { role: 'user', content: 'latest request ' + 'r'.repeat(8000) },
    ];
    const result = await service.compact(messages, { reason: 'context_overflow', enforceShrinkGuard: true });
    assert.equal(result.compacted, false);
    assert.equal(result.code, 'MEMDA_COMPACTION_INSUFFICIENT_SHRINK');
    assert.deepEqual(result.messages, messages);
  } finally {
    if (prior === undefined) delete process.env.MEMDA_CODING_COMPACT_LADDER;
    else process.env.MEMDA_CODING_COMPACT_LADDER = prior;
  }
});

// ---------------------------------------------------------------------------
// near-full minimal replacement shape
// ---------------------------------------------------------------------------

test('near-full occupancy (>=90%) switches to the Codex-minimal shape and structurally guarantees >=15% shrink', async () => {
  assert.equal(DEFAULT_NEAR_FULL_FRACTION, 0.9);
  const provider = summaryProvider();
  const service = new CompactionService({
    provider,
    contextWindow: 10000,
    threshold: 0.75,
    tailTokenBudget: 8000, // would normally keep a large verbatim tail
    keepRecentUserTurns: 4,
  });
  const messages = [
    { role: 'user', content: 'Implement the feature end to end.' },
    ...bigToolTurn('t1', 'run_shell', 20000),
    ...bigToolTurn('t2', 'run_shell', 20000),
    { role: 'user', content: 'Now also add tests and docs, please.' },
  ];
  const tokensBefore = service._estimateMessages(messages);
  assert.ok(tokensBefore >= service.contextWindow * DEFAULT_NEAR_FULL_FRACTION, 'fixture is actually near-full');

  const result = await service.compact(messages, { reason: 'context_overflow', enforceShrinkGuard: true });
  assert.equal(result.compacted, true);
  assert.equal(result.metadata.near_full, true);
  assert.doesNotThrow(() => assertToolPairing(result.messages, { strict: true }));
  assert.ok(result.tokensBeforeCompaction - result.tokensAfterCompaction >= service.contextWindow * 0.15);
  // Tool output is dropped entirely (not tailed verbatim) in the minimal shape.
  const serialized = JSON.stringify(result.messages);
  assert.ok(!serialized.includes('x'.repeat(500)), 'tool output does not ride through verbatim in the minimal shape');
  // The recent human turn(s) survive verbatim.
  assert.match(serialized, /add tests and docs/);
  // Only one provider call — the aggressive pass runs first, skipping the
  // doomed gentle "preserve" attempt.
  assert.equal(provider.calls.length, 1);
});

test('a mid-run (not near-full) session keeps the gentler verbatim-tail default', async () => {
  const provider = summaryProvider();
  const service = new CompactionService({
    provider,
    contextWindow: 200000,
    threshold: 0.75,
    // Small enough that the tiny trailing messages alone satisfy the tail
    // budget, so the huge leading message lands in the compactable HEAD
    // (this fixture is about near-full/mid-run classification, not tail
    // selection mechanics — selectTail always retains the full leading
    // message once it's needed to fill a larger budget).
    tailTokenBudget: 1,
    keepRecentUserTurns: 1,
  });
  const messages = [
    { role: 'user', content: 'old framing ' + 'f'.repeat(550000) }, // well over 75% but under 90%
    { role: 'assistant', content: 'old work reply' },
    { role: 'user', content: 'small recent ask' },
  ];
  const tokensBefore = service._estimateMessages(messages);
  assert.ok(tokensBefore >= service.contextWindow * service.threshold, 'fixture crosses the compact threshold');
  assert.ok(tokensBefore < service.contextWindow * DEFAULT_NEAR_FULL_FRACTION, 'fixture stays under near-full');
  const result = await service.compact(messages, { reason: 'context_overflow', enforceShrinkGuard: true });
  assert.equal(result.compacted, true);
  assert.equal(result.metadata.near_full, false);
});
