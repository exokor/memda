'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  CompactionService,
  DEFAULT_TAIL_TOKEN_BUDGET,
  COMPACTION_CONTINUATION_NUDGE,
  getCompactionStats,
  selectPinnedUserTurns,
} = require('../coding/compaction-service');
const { assertToolPairing } = require('../llm/message-guard');
const { repairToolPairing } = require('../conversation/turn-context');
const { inputItemToMessage } = require('../coding/input-queue');

const SHORT_SUMMARY = [
  '<compaction-summary>',
  '  <session-intent>Continue the active coding task.</session-intent>',
  '  <action-sequence>Older work was summarized.</action-sequence>',
  '  <artifact-trail>No artifacts were lost.</artifact-trail>',
  '  <breadcrumbs>Use the verbatim tail.</breadcrumbs>',
  '  <open-questions>Continue the current plan.</open-questions>',
  '</compaction-summary>',
].join('\n');

function summaryProvider(handler = () => SHORT_SUMMARY) {
  const calls = [];
  return {
    calls,
    async chat(options) {
      calls.push(options);
      return { content: handler(calls.length, options) };
    },
  };
}

function toolExchange(seed, pairCount = 2) {
  const uses = [];
  const results = [];
  for (let pair = 0; pair < pairCount; pair += 1) {
    const id = `tool-${seed}-${pair}`;
    uses.push({ type: 'tool_use', id, name: 'run_shell', input: { command: `echo ${seed}-${pair}` } });
    results.unshift({ type: 'tool_result', tool_use_id: id, content: `${seed}-${pair}:` + 'x'.repeat(600) });
  }
  return [
    { role: 'assistant', content: uses },
    { role: 'user', content: results },
  ];
}

function randomizedHistory(seed) {
  let state = (seed + 1) >>> 0;
  const next = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state;
  };
  const messages = [{ role: 'user', content: `Implement randomized task ${seed}.` }];
  const turns = 8 + (next() % 8);
  for (let turn = 0; turn < turns; turn += 1) {
    if (next() % 3 === 0) {
      messages.push({ role: 'assistant', content: `Progress ${seed}-${turn}: ` + 'p'.repeat(200 + (next() % 300)) });
      messages.push({ role: 'user', content: `Continue ${seed}-${turn}.` });
      continue;
    }
    messages.push(...toolExchange(`${seed}-${turn}`, 1 + (next() % 3)));
  }
  messages.push({ role: 'assistant', content: 'Still working.' });
  messages.push({ role: 'user', content: `Finish randomized task ${seed} without asking again.` });
  const firstUseIndex = messages.findIndex((message) => (
    message.role === 'assistant'
      && Array.isArray(message.content)
      && message.content.some((block) => block.type === 'tool_use')
  ));
  const shape = ['adjacent', 'interleaved', 'missing_result', 'orphan_result'][seed % 4];
  if (firstUseIndex < 0) return { messages, shape: 'adjacent' };
  const resultMessage = messages[firstUseIndex + 1];
  const firstUse = messages[firstUseIndex].content.find((block) => block.type === 'tool_use');
  const resultIndex = resultMessage.content.findIndex((block) => block.tool_use_id === firstUse.id);
  const [selectedResult] = resultMessage.content.splice(resultIndex, 1);

  if (shape === 'adjacent') {
    resultMessage.content.splice(resultIndex, 0, selectedResult);
  } else if (shape === 'interleaved') {
    if (resultMessage.content.length === 0) resultMessage.content.push({ type: 'text', text: 'Result arrives after later work.' });
    messages.splice(firstUseIndex + 3, 0, { role: 'user', content: [selectedResult] });
  } else if (shape === 'orphan_result') {
    resultMessage.content.splice(resultIndex, 0, selectedResult, {
      type: 'tool_result',
      tool_use_id: `orphan-${seed}`,
      content: 'no matching tool call',
    });
  }
  // missing_result intentionally leaves the selected call unanswered so the next step
  // must synthesize the interrupted result before the cut is chosen.
  return { messages, shape };
}

test('default and environment-configured compaction tails are preserved verbatim', () => {
  const original = process.env.MEMDA_COMPACT_TAIL_TOKENS;
  try {
    delete process.env.MEMDA_COMPACT_TAIL_TOKENS;
    const defaults = new CompactionService({ contextWindow: 200000, keepRecentUserTurns: 0 });
    assert.equal(defaults.tailTokenBudget, 8000);
    assert.equal(DEFAULT_TAIL_TOKEN_BUDGET, 8000);

    process.env.MEMDA_COMPACT_TAIL_TOKENS = '1200';
    const configured = new CompactionService({ contextWindow: 200000, keepRecentUserTurns: 0 });
    assert.equal(configured.tailTokenBudget, 1200);

    const messages = Array.from({ length: 40 }, (_, index) => ({
      role: index % 2 ? 'assistant' : 'user',
      content: `${index}:` + String.fromCharCode(65 + (index % 20)).repeat(900),
    }));
    const selection = configured.selectTail(messages);
    assert.ok(selection.tailTokens >= 1200);
    assert.deepEqual(selection.tail, messages.slice(selection.tailStartIndex));
    assert.notEqual(selection.tail[0], messages[selection.tailStartIndex], 'tail is a clone, not a mutation alias');
  } finally {
    if (original === undefined) delete process.env.MEMDA_COMPACT_TAIL_TOKENS;
    else process.env.MEMDA_COMPACT_TAIL_TOKENS = original;
  }
});

test('prune and compact widen a cut rather than splitting a tool pair', async () => {
  const service = new CompactionService({
    provider: summaryProvider(),
    contextWindow: 4000,
    threshold: 0.75,
    tailTokenBudget: 1,
    keepRecentUserTurns: 0,
  });
  const messages = [
    { role: 'user', content: 'old framing ' + 'f'.repeat(4000) },
    ...toolExchange('boundary', 2),
    { role: 'assistant', content: 'recent response' },
    { role: 'user', content: 'recent request' },
  ];

  const protectTokens = service._estimateMessages(messages.slice(2));
  const pruned = service.prune(messages, { protectTokens });
  assert.ok(pruned.protectStartIndex <= 1, 'protection widens to include the assistant tool_use');

  const result = await service.compact(messages, { reason: 'token_pressure' });
  assert.equal(result.compacted, true);
  assert.doesNotThrow(() => assertToolPairing(result.messages, { strict: true }));
  for (const id of ['tool-boundary-0', 'tool-boundary-1']) {
    const uses = result.messages.flatMap((message) => Array.isArray(message.content) ? message.content : [])
      .filter((block) => block.type === 'tool_use' && block.id === id).length;
    const results = result.messages.flatMap((message) => Array.isArray(message.content) ? message.content : [])
      .filter((block) => block.type === 'tool_result' && block.tool_use_id === id).length;
    assert.equal(uses, results, `${id} must be retained or removed atomically`);
  }
});

test('500 randomized compactions preserve strict tool pairing and the selected tail (ladder off — legacy dead-end pinned)', async () => {
  const priorLadder = process.env.MEMDA_CODING_COMPACT_LADDER;
  process.env.MEMDA_CODING_COMPACT_LADDER = '0';
  try {
  const provider = summaryProvider();
  const service = new CompactionService({
    provider,
    contextWindow: 6000,
    threshold: 0.75,
    tailTokenBudget: 900,
    keepRecentUserTurns: 1,
    // This property test fuzzes tool-pairing/selected-tail preservation
    // through the ordinary preserve/full_summarize escalation path across
    // 500 randomized shapes. The near-full minimal shape intentionally
    // replaces the tail for near-full occupancy (its own dedicated tests
    // cover that); disable it here so it can't preempt what this test
    // fuzzes. The compaction ladder is also disabled (env, above) so this test
    // keeps pinning the pre-ladder "clean insufficient-shrink abort"
    // contract as a rollback-safety regression; see the ladder-ON sibling
    // test below for the new default (never dead-ends) behavior.
    nearFullFraction: 10,
  });

  let compactedCount = 0;
  let cleanAbortCount = 0;
  let widenedBoundaryCount = 0;
  const exercisedShapes = new Set();
  for (let seed = 0; seed < 500; seed += 1) {
    const generated = randomizedHistory(seed);
    exercisedShapes.add(generated.shape);
    const source = repairToolPairing(generated.messages, { recordTelemetry: false });
    const useIndexes = source.map((message, index) => (
      message.role === 'assistant'
        && Array.isArray(message.content)
        && message.content.some((block) => block.type === 'tool_use')
        ? index
        : -1
    )).filter((index) => index >= 0);
    const boundaryUseIndex = useIndexes[Math.floor(useIndexes.length / 2)];
    assert.ok(boundaryUseIndex > 0, `seed ${seed} has a compactable prefix before its boundary pair`);
    const boundaryResultIndex = boundaryUseIndex + 1;
    const boundaryTailBudget = service._estimateMessages(source.slice(boundaryResultIndex + 1)) + 1;
    const selected = service.selectTail(source, { tailTokenBudget: boundaryTailBudget, keepRecentUserTurns: 0 });
    if (selected.tailStartIndex === boundaryUseIndex) widenedBoundaryCount += 1;
    const expectedTail = structuredClone(selected.tail);
    const result = await service.compact(source, {
      reason: 'context_overflow',
      enforceShrinkGuard: true,
      tailTokenBudget: boundaryTailBudget,
      keepRecentUserTurns: 0,
    });
    if (!result.compacted) {
      cleanAbortCount += 1;
      assert.equal(result.reason, 'insufficient_shrink', `seed ${seed} aborts only through the shrink guard`);
      assert.deepEqual(result.messages, source, `seed ${seed} clean abort keeps the original history`);
      assert.doesNotThrow(() => assertToolPairing(result.messages, { strict: true }));
      continue;
    }
    compactedCount += 1;
    assert.doesNotThrow(() => assertToolPairing(result.messages, { strict: true }), `seed ${seed} remains provider-valid`);
    const actualTail = result.messages
      .filter((message) => !message?._memdaSynthetic)
      .slice(-expectedTail.length);
    assert.deepEqual(actualTail, expectedTail, `seed ${seed} keeps the selected tail verbatim`);
    assert.ok(
      result.tokensBeforeCompaction - result.tokensAfterCompaction >= service.contextWindow * 0.15,
      `seed ${seed} frees at least 15% of the window`,
    );
  }
  assert.ok(compactedCount > 0, 'property set exercises successful compaction');
  assert.ok(cleanAbortCount > 0, 'property set exercises the clean insufficient-shrink stop');
  assert.deepEqual([...exercisedShapes].sort(), ['adjacent', 'interleaved', 'missing_result', 'orphan_result']);
  assert.equal(widenedBoundaryCount, 500, 'every randomized history forces the naive cut through a repaired tool pair');
  } finally {
    if (priorLadder === undefined) delete process.env.MEMDA_CODING_COMPACT_LADDER;
    else process.env.MEMDA_CODING_COMPACT_LADDER = priorLadder;
  }
});

test('500 randomized compactions never dead-end with the ladder on (default) — pairing holds every rung', async () => {
  assert.equal(process.env.MEMDA_CODING_COMPACT_LADDER, undefined, 'ladder must be default-on (unset) for this test');
  const provider = summaryProvider();
  const service = new CompactionService({
    provider,
    contextWindow: 6000,
    threshold: 0.75,
    tailTokenBudget: 900,
    keepRecentUserTurns: 1,
    nearFullFraction: 10,
  });

  let cleanAbortCount = 0;
  const ladderRungCounts = {};
  for (let seed = 0; seed < 500; seed += 1) {
    const generated = randomizedHistory(seed);
    const source = repairToolPairing(generated.messages, { recordTelemetry: false });
    const useIndexes = source.map((message, index) => (
      message.role === 'assistant'
        && Array.isArray(message.content)
        && message.content.some((block) => block.type === 'tool_use')
        ? index
        : -1
    )).filter((index) => index >= 0);
    const boundaryUseIndex = useIndexes[Math.floor(useIndexes.length / 2)];
    const boundaryResultIndex = boundaryUseIndex + 1;
    const boundaryTailBudget = service._estimateMessages(source.slice(boundaryResultIndex + 1)) + 1;
    const result = await service.compact(source, {
      reason: 'context_overflow',
      enforceShrinkGuard: true,
      tailTokenBudget: boundaryTailBudget,
      keepRecentUserTurns: 0,
    });
    if (!result.compacted) {
      // The ladder's terminal rung (rollover) is structurally guaranteed to
      // shrink enough, so this should never happen with the ladder on.
      cleanAbortCount += 1;
      continue;
    }
    assert.doesNotThrow(() => assertToolPairing(result.messages, { strict: true }), `seed ${seed} remains provider-valid through the ladder`);
    const rung = result.metadata?.ladder_rung || 'none';
    ladderRungCounts[rung] = (ladderRungCounts[rung] || 0) + 1;
  }
  assert.equal(cleanAbortCount, 0, 'north star: a context overflow never surfaces as a dead-end with the ladder on');
  // Sanity: this fixture is specifically designed to defeat plain
  // summarization (500 randomized shapes over a tight window), so the
  // ladder should have actually engaged for at least some seeds — this
  // isn't a no-op default.
  const laddered = Object.entries(ladderRungCounts).filter(([rung]) => rung !== 'none').reduce((sum, [, count]) => sum + count, 0);
  assert.ok(laddered > 0, `ladder engaged for at least one seed (rungs seen: ${JSON.stringify(ladderRungCounts)})`);
});

test('continue mode preserves the caller prompt and appends the exact continuation nudge once', async () => {
  const service = new CompactionService({ contextWindow: 200000, provider: summaryProvider(),
    tailTokenBudget: 1,
    keepRecentUserTurns: 0,
  });
  const customPrompt = 'Resume from the approved implementation checkpoint.';
  const result = await service.compact([
    { role: 'user', content: 'Implement the feature.' },
    { role: 'assistant', content: 'Work in progress.' },
    { role: 'user', content: 'Continue.' },
  ], {
    reason: 'manual',
    tailMode: 'continue',
    continuePrompt: customPrompt,
  });

  assert.equal(result.compacted, true);
  const continuation = result.messages.at(-1);
  assert.equal(continuation.role, 'user');
  assert.match(continuation.content, new RegExp(customPrompt.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.match(continuation.content, new RegExp(COMPACTION_CONTINUATION_NUDGE.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.equal(JSON.stringify(result.messages).split(COMPACTION_CONTINUATION_NUDGE).length - 1, 1);
});

test('compaction replaces prior grounding/replay synthetics while preserving the real tail', async () => {
  const service = new CompactionService({
    provider: summaryProvider(),
    contextWindow: 5000,
    threshold: 0.75,
    tailTokenBudget: 1200,
    keepRecentUserTurns: 1,
  });
  const canonicalRequest = 'Finish the canonical user request.';
  const messages = [
    { role: 'user', content: 'old request ' + 'x'.repeat(9000) },
    { role: 'assistant', content: 'old work ' + 'y'.repeat(6000) },
    { role: 'user', content: canonicalRequest },
    { role: 'user', content: '<session_plan>STALE PLAN</session_plan>', _memdaSynthetic: 'post-compaction-grounding' },
    { role: 'user', content: 'WRONG SYNTHETIC REQUEST', _memdaSynthetic: 'overflow-replay' },
  ];

  const first = await service.compact(messages, {
    reason: 'context_overflow',
    planSnapshot: [{ content: 'Current durable plan', status: 'in_progress' }],
  });
  assert.equal(first.compacted, true);
  const firstJson = JSON.stringify(first.messages);
  assert.doesNotMatch(firstJson, /STALE PLAN|WRONG SYNTHETIC REQUEST/);
  assert.equal(first.messages.filter((message) => message?._memdaSynthetic === 'post-compaction-grounding').length, 1);
  assert.equal(first.messages.filter((message) => message?._memdaSynthetic === 'overflow-replay').length, 1);
  assert.equal(first.messages.find((message) => message?._memdaSynthetic === 'overflow-replay').content, canonicalRequest);

  const secondInput = [
    ...first.messages,
    { role: 'assistant', content: 'new work after first overflow ' + 'z'.repeat(12000) },
    { role: 'user', content: canonicalRequest },
  ];
  const second = await service.compact(secondInput, {
    reason: 'context_overflow',
    planSnapshot: [{ content: 'Newest durable plan', status: 'in_progress' }],
  });
  assert.equal(second.compacted, true);
  const secondJson = JSON.stringify(second.messages);
  assert.doesNotMatch(secondJson, /Current durable plan|WRONG SYNTHETIC REQUEST/);
  assert.match(secondJson, /Newest durable plan/);
  assert.equal(second.messages.filter((message) => message?._memdaSynthetic === 'post-compaction-grounding').length, 1);
  assert.equal(second.messages.filter((message) => message?._memdaSynthetic === 'overflow-replay').length, 1);
  assert.equal(second.messages.find((message) => message?._memdaSynthetic === 'overflow-replay').content, canonicalRequest);
});

test('required plan and continuation grounding survive the legacy compact-v2 kill switch', async () => {
  const prior = process.env.MEMDA_CODING_COMPACT_V2;
  process.env.MEMDA_CODING_COMPACT_V2 = '0';
  try {
    const service = new CompactionService({ contextWindow: 200000, provider: summaryProvider(), tailTokenBudget: 1, keepRecentUserTurns: 0 });
    const result = await service.compact([
      { role: 'user', content: 'old request ' + 'x'.repeat(5000) },
      { role: 'assistant', content: 'old work' },
      { role: 'user', content: 'continue' },
    ], {
      reason: 'manual',
      grounding: '<env>optional legacy grounding</env>',
      planSnapshot: [{ content: 'Required current plan', status: 'in_progress' }],
    });
    const serialized = JSON.stringify(result.messages);
    assert.match(serialized, /Required current plan/);
    assert.match(serialized, new RegExp(COMPACTION_CONTINUATION_NUDGE.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.doesNotMatch(serialized, /optional legacy grounding/);
  } finally {
    if (prior === undefined) delete process.env.MEMDA_CODING_COMPACT_V2;
    else process.env.MEMDA_CODING_COMPACT_V2 = prior;
  }
});

test('continue-mode insufficient shrink gets one stronger whole-history pass', async () => {
  const provider = summaryProvider((call) => call === 1
    ? SHORT_SUMMARY.replace('Older work was summarized.', 'x'.repeat(40000))
    : SHORT_SUMMARY);
  const service = new CompactionService({ provider, contextWindow: 10000, threshold: 0.75 });
  const state = {};
  const result = await service.compact([
    { role: 'user', content: 'root request ' + 'a'.repeat(15000) },
    { role: 'assistant', content: 'work ' + 'b'.repeat(15000) },
    { role: 'user', content: 'continue' },
  ], {
    reason: 'context_overflow',
    tailMode: 'continue',
    enforceShrinkGuard: true,
    state,
  });

  assert.equal(result.compacted, true);
  assert.equal(provider.calls.length, 2);
  assert.equal(provider.calls[1].maxTokens, 600);
  assert.equal(result.metadata.tail_mode, 'continue');
  assert.equal(result.metadata.compaction_mode, 'full_summarize');
  assert.equal(result.metadata.pinned_user_turn_count, 0);
  assert.equal(state._lastCompactionSummary, undefined, 'preparation cannot commit summary state');
});

test('continue-mode abort is transactional after exactly two weak passes', async () => {
  const huge = SHORT_SUMMARY.replace('Older work was summarized.', 'x'.repeat(40000));
  const provider = summaryProvider(() => huge);
  const service = new CompactionService({ provider, contextWindow: 10000, threshold: 0.75 });
  const state = { _lastCompactionSummary: 'prior stable summary' };
  const trace = { context: { marker: 'stable' } };
  const transcript = [];
  const result = await service.compact([
    { role: 'user', content: 'root request ' + 'a'.repeat(12000) },
    { role: 'assistant', content: 'work ' + 'b'.repeat(12000) },
  ], {
    reason: 'context_overflow',
    tailMode: 'continue',
    enforceShrinkGuard: true,
    state,
    trace,
    transcript: { async appendPart(part) { transcript.push(part); } },
  });

  assert.equal(result.compacted, false);
  assert.equal(result.code, 'MEMDA_COMPACTION_INSUFFICIENT_SHRINK');
  assert.equal(provider.calls.length, 2);
  assert.equal(state._lastCompactionSummary, 'prior stable summary');
  assert.deepEqual(trace, { context: { marker: 'stable' } });
  assert.deepEqual(transcript, []);
});

test('consecutive continue-mode hard overflows replay the canonical request without a fresh user turn', async () => {
  const provider = summaryProvider();
  const service = new CompactionService({
    provider,
    contextWindow: 3000,
    threshold: 0.75,
  });
  const canonicalRequest = 'Implement the canonical request and finish all verification.' + ' Preserve this detail.'.repeat(300);
  const first = await service.compact([
    { role: 'user', content: canonicalRequest },
    { role: 'assistant', content: 'first pass work ' + 'a'.repeat(22000) },
  ], {
    reason: 'context_overflow',
    tailMode: 'continue',
    enforceShrinkGuard: true,
  });
  assert.equal(first.compacted, true);
  assert.equal(first.metadata.pinned_user_turn_count, 0, 'the first pass sheds its pinned human turn');
  assert.equal(first.messages.filter((message) => message?._memdaSynthetic === 'overflow-replay').length, 1);
  assert.equal(first.messages.find((message) => message?._memdaSynthetic === 'overflow-replay').content, canonicalRequest);

  // More assistant work can overflow the next request before a fresh human
  // turn arrives. The prior continuation nudge must not become "the user".
  const second = await service.compact([
    ...first.messages,
    { role: 'assistant', content: 'second pass work ' + 'b'.repeat(22000) },
  ], {
    reason: 'context_overflow',
    tailMode: 'continue',
    enforceShrinkGuard: true,
  });
  assert.equal(second.compacted, true);
  const replays = second.messages.filter((message) => message?._memdaSynthetic === 'overflow-replay');
  assert.equal(replays.length, 1);
  assert.equal(replays[0].content, canonicalRequest);
  assert.equal(second.messages.filter((message) => message?._memdaSynthetic === 'compaction-continuation').length, 1);
});

test('insufficient shrink escalates once, aborts cleanly, and does not commit state or transcript', async () => {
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
  });
  const messages = [
    { role: 'user', content: 'original request ' + 'o'.repeat(8000) },
    { role: 'assistant', content: 'old work ' + 'w'.repeat(8000) },
    { role: 'user', content: 'latest request ' + 'r'.repeat(8000) },
  ];
  const state = { _lastCompactionSummary: 'stable prior summary' };
  const trace = { context: { marker: 'stable' } };
  const traceBefore = structuredClone(trace);
  const transcriptWrites = [];
  const before = getCompactionStats().memda_compaction_shrink_aborts;

  const result = await service.compact(messages, {
    reason: 'context_overflow',
    enforceShrinkGuard: true,
    state,
    trace,
    transcript: { async appendPart(part) { transcriptWrites.push(part); } },
  });

  assert.equal(result.compacted, false);
  assert.equal(result.reason, 'insufficient_shrink');
  assert.equal(result.code, 'MEMDA_COMPACTION_INSUFFICIENT_SHRINK');
  assert.match(result.message, /could not free at least 15%/i);
  assert.equal(provider.calls.length, 2, 'one normal pass and one stronger pass; never loops');
  assert.deepEqual(result.messages, messages, 'abort returns the unmodified source history');
  assert.deepEqual(transcriptWrites, [], 'failed attempts are not persisted');
  assert.equal(state._lastCompactionSummary, 'stable prior summary', 'failed attempts do not poison future summary state');
  assert.deepEqual(trace, traceBefore, 'clean shrink abort does not commit execution-trace state');
  assert.equal(getCompactionStats().memda_compaction_shrink_aborts, before,
    'preparation diagnostics do not mutate global telemetry before a transaction commits or fails');
  assert.deepEqual(result.preparationDiagnostics, [{
    type: 'shrink_abort',
    reason: 'context_overflow',
    tokensBefore: result.tokensBeforeCompaction,
    tokensAfter: result.tokensAfterCompaction,
  }]);
});

test('a weak first pass escalates once and commits only the successful stronger pass', async () => {
  const provider = summaryProvider((call) => call === 1
    ? SHORT_SUMMARY.replace('Older work was summarized.', 'x'.repeat(40000))
    : SHORT_SUMMARY);
  const service = new CompactionService({
    provider,
    contextWindow: 10000,
    threshold: 0.75,
    tailTokenBudget: 1000,
    keepRecentUserTurns: 0,
    // This test's fixture happens to sit above the near-full fraction
    // (0.9) of a 10k window; it exists to test the ordinary weak-pass ->
    // full_summarize escalation, not the near-full minimal shape (which has
    // its own dedicated tests) — disable the carve-out here.
    nearFullFraction: 10,
  });
  const state = {};
  const messages = [
    { role: 'user', content: 'old request ' + 'a'.repeat(15000) },
    { role: 'assistant', content: 'old answer ' + 'b'.repeat(15000) },
    { role: 'user', content: 'current request ' + 'c'.repeat(1500) },
  ];
  const result = await service.compact(messages, { state, reason: 'context_overflow', enforceShrinkGuard: true });

  assert.equal(result.compacted, true);
  assert.equal(provider.calls.length, 2);
  assert.equal(provider.calls[0].maxTokens, 1200);
  assert.equal(provider.calls[1].maxTokens, 600, 'the one escalation uses the stronger summary budget');
  assert.match(provider.calls[1].messages[0].content, /final shrink-recovery pass/i);
  assert.equal(result.metadata.compaction_mode, 'full_summarize');
  assert.equal(state._lastCompactionSummary, undefined, 'preparation cannot commit summary state');
  assert.ok(result.tokensBeforeCompaction - result.tokensAfterCompaction >= service.contextWindow * 0.15);
});

test('compaction re-grounds from the explicit durable plan snapshot and exact continuation nudge', async () => {
  const service = new CompactionService({
    provider: summaryProvider(),
    contextWindow: 4000,
    threshold: 0.75,
    tailTokenBudget: 200,
    keepRecentUserTurns: 0,
  });
  const messages = [
    { role: 'user', content: 'implement the task ' + 'x'.repeat(8000) },
    { role: 'assistant', content: 'working ' + 'y'.repeat(4000) },
    { role: 'user', content: 'continue now' },
  ];
  const result = await service.compact(messages, {
    reason: 'token_pressure',
    grounding: '<env>cwd=/repo</env>\n<session_plan>STALE PLAN</session_plan>',
    planSnapshot: [
      { content: 'Inspect code', status: 'completed' },
      { content: 'Run focused tests', status: 'in_progress' },
    ],
  });
  assert.equal(result.compacted, true);
  const serialized = JSON.stringify(result.messages);
  assert.match(serialized, /<session_plan>/);
  assert.match(serialized, /Run focused tests/);
  assert.doesNotMatch(serialized, /STALE PLAN/);
  assert.match(serialized, new RegExp(COMPACTION_CONTINUATION_NUDGE.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.equal(COMPACTION_CONTINUATION_NUDGE, 'Context was compacted. Continue the current task from the state above; do not ask the user to re-confirm.');
});

test('hard-overflow compaction explicitly replays the last real user request', async () => {
  const service = new CompactionService({
    provider: summaryProvider(),
    contextWindow: 4000,
    threshold: 0.75,
    tailTokenBudget: 200,
    keepRecentUserTurns: 0,
  });
  const lastRequest = 'Finish the exact requested implementation and test it.';
  const messages = [
    { role: 'user', content: 'old request ' + 'x'.repeat(9000) },
    { role: 'assistant', content: 'old work ' + 'y'.repeat(5000) },
    { role: 'user', content: lastRequest },
  ];
  const result = await service.compact(messages, { reason: 'context_overflow' });
  assert.equal(result.compacted, true);
  const replay = result.messages.find((message) => message?._memdaSynthetic === 'overflow-replay');
  assert.ok(replay, 'overflow replay is explicit and independently testable');
  assert.equal(replay.role, 'user');
  assert.equal(replay.content, lastRequest);
  assert.equal(result.metadata.overflow_replayed, true);
});

test('queued steering remains a human correction for pinning and hard-overflow replay', async () => {
  const steering = inputItemToMessage({
    source: 'interject',
    text: 'NEW CORRECTION: preserve the mobile layout.',
    queuedAt: 123,
  });
  const oldRequest = { role: 'user', content: 'Old request before the correction.' };
  const pinned = selectPinnedUserTurns([oldRequest, steering]);
  assert.equal(pinned.at(-1).content, steering.content, 'steering input is pinned as genuine user intent');

  const service = new CompactionService({
    provider: summaryProvider(),
    contextWindow: 4000,
    threshold: 0.75,
  });
  const result = await service.compact([
    oldRequest,
    { role: 'assistant', content: 'work before correction ' + 'x'.repeat(14000) },
    steering,
  ], {
    reason: 'context_overflow',
    tailMode: 'continue',
    enforceShrinkGuard: true,
  });
  assert.equal(result.compacted, true);
  const replay = result.messages.find((message) => message?._memdaSynthetic === 'overflow-replay');
  assert.equal(replay.content, steering.content);
  assert.match(replay.content, /NEW CORRECTION/);
});
