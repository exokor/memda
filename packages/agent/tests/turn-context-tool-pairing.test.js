'use strict';

// Regression coverage for the "tool_use ids were found without tool_result
// blocks immediately after" Anthropic 400. The existing assertProviderSafe
// helper elsewhere in this suite only checks GLOBAL presence of matching
// ids — that is exactly why this bug shipped. These tests assert the
// stronger, provider-accurate invariant: for every assistant message with
// tool_use block(s), the message IMMEDIATELY FOLLOWING it must contain a
// tool_result for every one of those ids.

const { test } = require('node:test');
const assert = require('node:assert/strict');

const {
  pairToolTrail, getContextValidationStats, buildTurnContext, buildInitialCodingMessages, textOf,
} = require('../conversation/turn-context');

function assertAdjacentToolPairing(messages, label = '') {
  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i];
    if (!Array.isArray(msg.content)) continue;
    const useIds = msg.content.filter((b) => b && b.type === 'tool_use').map((b) => b.id);
    if (!useIds.length) continue;
    const next = messages[i + 1];
    const answered = new Set(
      (next && Array.isArray(next.content) ? next.content : [])
        .filter((b) => b && b.type === 'tool_result')
        .map((b) => b.tool_use_id),
    );
    for (const id of useIds) {
      assert.ok(
        next && next.role === 'user' && answered.has(id),
        `${label}tool_use ${id} at message[${i}] must be answered by a tool_result in the immediately following message`,
      );
    }
  }
}

function assistantWithTool(text, id, name) {
  return {
    role: 'assistant',
    content: [
      ...(text ? [{ type: 'text', text }] : []),
      { type: 'tool_use', id, name, input: {} },
    ],
  };
}

function toolResult(id, content) {
  return { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content }] };
}

test('(1) trailing orphan tool_use is repaired with adjacency intact', () => {
  const messages = [
    { role: 'user', content: 'start' },
    assistantWithTool('running it', 'T1', 'run_shell'),
    // no tool_result for T1 — interrupted before it landed
  ];
  const out = pairToolTrail(messages);
  assertAdjacentToolPairing(out, '(1) ');
  assert.equal(out[out.length - 2].role, 'assistant');
  assert.equal(out[out.length - 1].role, 'user');
  const hasSynthetic = out[out.length - 1].content.some((b) => b.type === 'tool_result' && b.tool_use_id === 'T1' && b.is_error);
  assert.ok(hasSynthetic, 'synthetic error tool_result injected for T1');
});

test('(2) mid-array orphan + a later well-formed turn is repaired (the incident shape)', () => {
  // The shape seen in the wild: run-1's FIRST tool exchange (X1) lost its result, but
  // a second tool call in the SAME assistant turn (X2) is answered, and a
  // later plain turn follows. Before the fix, X1's synthetic result got
  // dragged to the tail by the trailing-merge, landing several messages away
  // from its tool_use — which Anthropic rejects.
  const messages = [
    { role: 'user', content: 'do the thing' },
    { role: 'assistant', content: [{ type: 'tool_use', id: 'X1', name: 'run_shell', input: {} }] },
    { role: 'assistant', content: [{ type: 'text', text: 'let me also' }, { type: 'tool_use', id: 'X2', name: 'run_shell', input: {} }] },
    toolResult('X2', 'ok'),
    { role: 'assistant', content: 'done' },
    { role: 'user', content: 'go ahead' },
  ];
  const out = pairToolTrail(messages);
  assertAdjacentToolPairing(out, '(2) ');

  // Both ids still present somewhere, X1 now answered adjacently (not at the
  // tail next to unrelated "go ahead" text).
  const flat = JSON.stringify(out);
  assert.match(flat, /X1/);
  assert.match(flat, /X2/);
  const goAheadMsg = out.find((m) => JSON.stringify(m.content).includes('go ahead'));
  assert.ok(goAheadMsg, 'the "go ahead" turn survives');
  const goAheadHasX1Result = Array.isArray(goAheadMsg.content)
    && goAheadMsg.content.some((b) => b && b.type === 'tool_result' && b.tool_use_id === 'X1');
  assert.equal(goAheadHasX1Result, false, 'X1 result must not be stranded next to the unrelated later turn');
});

test('(3) multiple orphans at different positions are all repaired', () => {
  const messages = [
    { role: 'user', content: 'go' },
    assistantWithTool(null, 'A1', 'tool_a'), // orphan #1, mid-array
    { role: 'assistant', content: [{ type: 'text', text: 'next' }, { type: 'tool_use', id: 'A2', name: 'tool_b', input: {} }] },
    toolResult('A2', 'ok'),
    assistantWithTool(null, 'A3', 'tool_c'), // orphan #2, later mid-array
    { role: 'assistant', content: [{ type: 'text', text: 'more' }, { type: 'tool_use', id: 'A4', name: 'tool_d', input: {} }] },
    toolResult('A4', 'ok'),
    assistantWithTool('final', 'A5', 'tool_e'), // orphan #3, trailing
  ];
  const out = pairToolTrail(messages);
  assertAdjacentToolPairing(out, '(3) ');
  for (const id of ['A1', 'A2', 'A3', 'A4', 'A5']) {
    assert.match(JSON.stringify(out), new RegExp(id), `${id} preserved somewhere`);
  }
});

test('(4) already-well-formed input is structurally unchanged (idempotent)', () => {
  const messages = [
    { role: 'user', content: 'start' },
    assistantWithTool('working', 'W1', 'run_shell'),
    toolResult('W1', 'ok'),
    { role: 'assistant', content: 'here is the plan' },
    { role: 'user', content: 'go ahead' },
  ];
  const out = pairToolTrail(messages);
  assertAdjacentToolPairing(out, '(4) ');
  assert.deepEqual(out, messages.map((m) => ({ role: m.role, content: m.content })));
});

test('(5) an orphan tool_result with no matching tool_use anywhere is dropped', () => {
  const messages = [
    { role: 'user', content: 'start' },
    { role: 'assistant', content: 'thinking' },
    toolResult('ghost', 'this tool_use never existed'),
    { role: 'user', content: 'continue' },
  ];
  const out = pairToolTrail(messages);
  assertAdjacentToolPairing(out, '(5) ');
  const flat = JSON.stringify(out);
  assert.doesNotMatch(flat, /ghost/, 'orphan tool_result dropped');
});

test('(6) pairing repairs are counted by shape and retain misplaced result evidence', () => {
  const before = getContextValidationStats().memda_pair_repairs;
  const telemetry = require('../telemetry');
  const originalTrack = telemetry.track;
  const repairEvents = [];
  telemetry.track = (event, meta) => repairEvents.push({ event, meta });
  const messages = [
    { role: 'user', content: 'start' },
    assistantWithTool(null, 'missing', 'run_shell'),
    { role: 'assistant', content: [{ type: 'tool_use', id: 'moved', name: 'read_file', input: {} }] },
    { role: 'assistant', content: 'continued before recording the result' },
    { role: 'user', content: [
      { type: 'tool_result', tool_use_id: 'moved', content: 'real result' },
      { type: 'tool_result', tool_use_id: 'ghost', content: 'orphan result' },
    ] },
  ];

  try {
    const out = pairToolTrail(messages);
    assertAdjacentToolPairing(out, '(6) ');
    assert.match(JSON.stringify(out), /real result/, 'misplaced result audit evidence survives repair');
    assert.doesNotMatch(JSON.stringify(out), /orphan result/);
    const after = getContextValidationStats().memda_pair_repairs;
    assert.ok(after.missing_result >= before.missing_result + 1);
    assert.ok(after.orphan_result >= before.orphan_result + 1);
    assert.ok(after.interleaved >= before.interleaved + 1);
    assert.ok(repairEvents.some(({ event, meta }) => event === 'memda_pair_repairs' && meta.shape === 'missing_result'));
    assert.ok(repairEvents.some(({ event, meta }) => event === 'memda_pair_repairs' && meta.shape === 'orphan_result'));
    assert.ok(repairEvents.some(({ event, meta }) => event === 'memda_pair_repairs' && meta.shape === 'interleaved'));
  } finally {
    telemetry.track = originalTrack;
  }
});

test('(7) 500 deterministic abort, interrupt, and cut histories repair to the strict invariant', { concurrency: false }, () => {
  const previousTelemetry = process.env.MEMDA_TELEMETRY;
  process.env.MEMDA_TELEMETRY = '0';
  try {
    function random(seed) {
      let value = seed >>> 0;
      return () => {
        value = (value * 1664525 + 1013904223) >>> 0;
        return value / 0x100000000;
      };
    }
    const { assertToolPairing } = require('../llm/message-guard');

    for (let seed = 1; seed <= 500; seed += 1) {
      const rand = random(seed);
      const history = [{ role: 'user', content: `seed-${seed}` }];
      const turns = 2 + Math.floor(rand() * 8);
      for (let index = 0; index < turns; index += 1) {
        const id = `tool-${seed}-${index}`;
        history.push(assistantWithTool(`turn-${index}`, id, index % 2 ? 'read_file' : 'run_shell'));
        const shape = Math.floor(rand() * 4);
        if (shape === 0) {
          // abort-mid-tool: no result
        } else if (shape === 1) {
          // interrupt: another assistant block arrives before the result
          history.push({ role: 'assistant', content: `interrupted-${index}` });
          history.push(toolResult(id, `late-${id}`));
        } else {
          history.push(toolResult(id, `ok-${id}`));
        }
        if (shape === 3) history.push(toolResult(`ghost-${id}`, 'orphan after cut'));
      }
      // Simulate a compaction/truncation boundary without asserting a particular cut policy.
      const cut = Math.floor(rand() * Math.min(4, history.length));
      const compacted = history.slice(cut);
      const repaired = pairToolTrail(compacted);
      assert.doesNotThrow(
        () => assertToolPairing(repaired, { provider: 'anthropic', strict: true }),
        `seed ${seed} must satisfy strict pairing after repair`,
      );
    }
  } finally {
    if (previousTelemetry === undefined) delete process.env.MEMDA_TELEMETRY;
    else process.env.MEMDA_TELEMETRY = previousTelemetry;
  }
});

// orphan-prompt: regression coverage for a proven-live bug — a Memda coding
// session's replayed history ended with a user prompt whose run was
// cancelled (no assistant reply followed). The next, unrelated prompt then
// got APPENDED via mergeContent (turn-context.js) because
// pairToolTrail/enforceToolAdjacency merge any two consecutive same-role
// messages, with no notion of "these are two separate human prompts." The
// model then executed the stale old task instead of answering the new
// question. Rule under test: a human prompt (text/image content) must never
// be concatenated into another human prompt's message. The fix inserts a
// synthetic assistant marker between two such messages before any merging
// pass runs. All text below is synthetic (no real names/URLs).

function orphanPromptAssertAlternates(messages, label = '') {
  for (let i = 1; i < messages.length; i += 1) {
    assert.notEqual(messages[i].role, messages[i - 1].role, `${label}no consecutive ${messages[i].role} at ${i}`);
  }
}

// UNANSWERED_TURN_MARKER is exported from unanswered-turn-marker.js for test use.
function orphanPromptGetMarker() {
  // eslint-disable-next-line global-require
  const mod = require('../conversation/unanswered-turn-marker');
  return mod.UNANSWERED_TURN_MARKER;
}

test('orphan-prompt: (a) an unrelated new prompt never inherits an earlier cancelled prompt\'s text', () => {
  const NEW_PROMPT = 'what restaurants are near 123 Example Street?';
  const OLD_TASK_TEXT = 'copy the members from spreadsheet A into table B';
  const context = [
    { role: 'user', content: 'draft a reply to this slack message' },
    { role: 'user', content: 'continue' },
    { role: 'assistant', content: 'Here is the analysis…' },
    { role: 'user', content: 'share it with my teammate' },
    { role: 'assistant', content: 'I do not have verified evidence…' },
    { role: 'user', content: OLD_TASK_TEXT },
  ];

  const built = buildTurnContext({
    mode: 'coding',
    contextMessages: context,
    currentMessage: NEW_PROMPT,
    allowUnverifiedClientContext: true,
  });
  const out = built.providerMessages;

  const last = out[out.length - 1];
  assert.equal(last.role, 'user', 'last message is user');
  assert.equal(textOf(last.content), NEW_PROMPT, 'last message text is EXACTLY the new prompt');

  // The old spreadsheet text still appears, in an earlier user message.
  const oldIndex = out.findIndex((m) => m.role === 'user' && textOf(m.content) === OLD_TASK_TEXT);
  assert.ok(oldIndex >= 0, 'the old unanswered prompt survives, verbatim, as its own message');
  assert.ok(oldIndex < out.length - 1, 'the old prompt is earlier than the new one');

  // It is followed by a synthetic assistant marker, not directly by the new prompt.
  const between = out[oldIndex + 1];
  assert.equal(between.role, 'assistant', 'an assistant marker separates the old prompt from what follows');
  assert.notEqual(textOf(between.content) === NEW_PROMPT, true);

  orphanPromptAssertAlternates(out, '(a) ');

  const also = buildInitialCodingMessages({
    contextMessages: context,
    prompt: NEW_PROMPT,
  });
  const lastAlso = also[also.length - 1];
  assert.equal(lastAlso.role, 'user');
  assert.equal(textOf(lastAlso.content), NEW_PROMPT);
  orphanPromptAssertAlternates(also, '(a, buildInitialCodingMessages) ');
});

// (b) Two consecutive unanswered prior user turns must not merge with each other.
test('orphan-prompt: (b) consecutive prior unanswered user turns are separated by a marker', () => {
  const context = [
    { role: 'user', content: 'user A: draft the garden summary' },
    { role: 'user', content: 'user B: actually never mind, cancel that' },
    { role: 'assistant', content: 'Sure — noted.' },
    { role: 'user', content: 'now write a haiku about the ocean' },
  ];
  const out = buildTurnContext({
    mode: 'coding',
    contextMessages: context,
    currentMessage: 'what is 2+2?',
    allowUnverifiedClientContext: true,
  }).providerMessages;

  orphanPromptAssertAlternates(out, '(b) ');
  const idxA = out.findIndex((m) => m.role === 'user' && textOf(m.content) === 'user A: draft the garden summary');
  const idxB = out.findIndex((m) => m.role === 'user' && textOf(m.content) === 'user B: actually never mind, cancel that');
  assert.ok(idxA >= 0 && idxB >= 0, 'both prior user turns survive as separate messages');
  assert.equal(idxB, idxA + 2, 'a marker message sits between them');
  assert.equal(out[idxA + 1].role, 'assistant', 'the in-between message is an assistant marker');
  assert.notEqual(textOf(out[idxA + 1].content), '', 'marker carries non-empty content');

  const last = out[out.length - 1];
  assert.equal(textOf(last.content), 'what is 2+2?');
});

// (c) Retry of the same prompt: existing dropDuplicateCurrentTurns behavior preserved.
test('orphan-prompt: (c) retrying the same prompt does not duplicate it or add a marker for it', () => {
  const PROMPT = 'summarize the last email thread';
  const context = [
    { role: 'user', content: 'earlier unrelated turn' },
    { role: 'assistant', content: 'earlier unrelated reply' },
    { role: 'user', content: PROMPT }, // the retried prompt, already the tail
  ];
  const out = buildTurnContext({
    mode: 'coding',
    contextMessages: context,
    currentMessage: PROMPT,
    allowUnverifiedClientContext: true,
  }).providerMessages;

  // No duplicate: only one occurrence of PROMPT, as the final message.
  const occurrences = out.filter((m) => m.role === 'user' && textOf(m.content) === PROMPT);
  assert.equal(occurrences.length, 1, 'no duplicated prompt turn');
  assert.equal(textOf(out[out.length - 1].content), PROMPT);

  // No marker was inserted for the dropped duplicate: the message immediately
  // before the final prompt is the earlier assistant reply, not a synthetic one.
  const marker = orphanPromptGetMarker();
  const secondToLast = out[out.length - 2];
  assert.equal(secondToLast.role, 'assistant');
  assert.equal(textOf(secondToLast.content), 'earlier unrelated reply');
  if (marker) assert.notEqual(textOf(secondToLast.content), marker);
});

// (d) Tool pairing invariants must still hold.
test('orphan-prompt: (d1) assistant tool_use immediately followed by its tool_result is untouched', () => {
  const context = [
    { role: 'user', content: 'run the tests' },
    { role: 'assistant', content: [{ type: 'tool_use', id: 'T1', name: 'run_shell', input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'T1', content: 'ok' }] },
    { role: 'assistant', content: 'All green.' },
  ];
  const out = pairToolTrail(context);
  const useIdx = out.findIndex((m) => Array.isArray(m.content) && m.content.some((b) => b.type === 'tool_use' && b.id === 'T1'));
  assert.ok(useIdx >= 0);
  const next = out[useIdx + 1];
  assert.equal(next.role, 'user');
  assert.ok(Array.isArray(next.content) && next.content.some((b) => b.type === 'tool_result' && b.tool_use_id === 'T1'));
});

test('orphan-prompt: (d2) a trailing interrupted tool_use still gets a synthetic tool_result adjacent', () => {
  const context = [
    { role: 'user', content: 'do the risky thing' },
    { role: 'assistant', content: [{ type: 'tool_use', id: 'T2', name: 'run_shell', input: {} }] },
    // no tool_result — the run was cut off
  ];
  const out = buildTurnContext({
    mode: 'coding',
    contextMessages: context,
    currentMessage: 'what time is it?',
    allowUnverifiedClientContext: true,
  }).providerMessages;

  const useIdx = out.findIndex((m) => Array.isArray(m.content) && m.content.some((b) => b.type === 'tool_use' && b.id === 'T2'));
  assert.ok(useIdx >= 0);
  const next = out[useIdx + 1];
  assert.equal(next.role, 'user');
  const answered = next.content.some((b) => b.type === 'tool_result' && b.tool_use_id === 'T2' && b.is_error);
  assert.ok(answered, 'synthetic error tool_result injected adjacent to the orphan tool_use');

  const last = out[out.length - 1];
  assert.equal(last.role, 'user');
  assert.equal(textOf(last.content), 'what time is it?');
});

test('orphan-prompt: (d3) a prior tail that is a tool_result-only user message is not concatenated with the new prompt text', () => {
  const NEW_PROMPT = 'what is the weather tomorrow?';
  const context = [
    { role: 'user', content: 'look up the record' },
    { role: 'assistant', content: [{ type: 'tool_use', id: 'T3', name: 'lookup', input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'T3', content: 'record: 42' }] },
  ];
  const out = buildTurnContext({
    mode: 'coding',
    contextMessages: context,
    currentMessage: NEW_PROMPT,
    allowUnverifiedClientContext: true,
  }).providerMessages;

  const last = out[out.length - 1];
  assert.equal(last.role, 'user');
  assert.equal(textOf(last.content), NEW_PROMPT, 'the new prompt text is exact, not preceded by old human prompt text');
});

// (e) Compaction paths (boundSeed → selectTail, and boundMessagesByTokens)
// keep the new prompt as the final, standalone user message.
test('orphan-prompt: (e1) boundSeed/selectTail keeps the new prompt as the final user message alone', () => {
  const { CompactionService } = require('../coding/compaction-service');
  const ctx = [{ role: 'user', content: 'big task' }];
  for (let i = 0; i < 40; i += 1) {
    ctx.push({
      role: 'assistant',
      content: [{ type: 'text', text: `step ${i}` }, { type: 'tool_use', id: `tu_${i}`, name: 'run_shell', input: {} }],
    });
    ctx.push({ role: 'user', content: [{ type: 'tool_result', tool_use_id: `tu_${i}`, content: 'X'.repeat(2000) }] });
  }
  // Final message before the new prompt: an unanswered, cancelled prior prompt.
  ctx.push({ role: 'user', content: 'please also archive the old ticket' });

  const svc = new CompactionService({ contextWindow: 4000, pruneMaxToolOutputChars: 200 });
  const out = buildInitialCodingMessages({
    prompt: 'unrelated: what is the capital of France?',
    contextMessages: ctx,
    compactionService: svc,
  });

  const last = out[out.length - 1];
  assert.equal(last.role, 'user');
  assert.equal(textOf(last.content), 'unrelated: what is the capital of France?');
  orphanPromptAssertAlternates(out, '(e1) ');
});

test('orphan-prompt: (e2) boundMessagesByTokens keeps the new prompt as the final user message alone', () => {
  const context = [
    { role: 'user', content: 'A'.repeat(500) },
    { role: 'user', content: 'B'.repeat(500) }, // consecutive unanswered prior turns
    { role: 'assistant', content: 'ok' },
  ];
  const out = buildTurnContext({
    mode: 'chat',
    contextMessages: context,
    currentMessage: 'unrelated short question',
    allowUnverifiedClientContext: true,
    contextTokenBudget: 50,
  }).providerMessages;

  const last = out[out.length - 1];
  assert.equal(last.role, 'user');
  assert.equal(textOf(last.content), 'unrelated short question');
  orphanPromptAssertAlternates(out, '(e2) ');
});

// (property) A small, seeded LCG (no Math.random — deterministic and
// reproducible) generates ~300 histories mixing: unanswered user prompts,
// answered turns, tool_use/tool_result trails, interrupted trailing
// tool_use, and (occasionally) a retried tail equal to the current prompt.
// Every human prompt carries a unique token so cross-message contamination
// is directly observable.
test('orphan-prompt: (property) 300 seeded histories never mix two human prompts into one message', () => {
  const TOKEN_RE = /TOK_\d+_\d+/g;

  function makeLcg(seed) {
    let state = seed >>> 0;
    return function next() {
      state = (1103515245 * state + 12345) >>> 0;
      return state / 4294967296;
    };
  }

  function buildHistory(rand, historyIndex) {
    const messages = [];
    let toolCounter = 0;
    let promptCounter = 0;
    const turnCount = 3 + Math.floor(rand() * 6); // 3..8 turns
    for (let t = 0; t < turnCount; t += 1) {
      const kind = rand();
      const token = `TOK_${historyIndex}_${promptCounter}`;
      promptCounter += 1;
      if (kind < 0.25) {
        // unanswered user prompt (cancelled run) — no assistant reply follows.
        messages.push({ role: 'user', content: `unanswered ${token}` });
      } else if (kind < 0.55) {
        // simple answered turn.
        messages.push({ role: 'user', content: `question ${token}` });
        messages.push({ role: 'assistant', content: `answer for ${token}` });
      } else if (kind < 0.8) {
        // tool_use/tool_result trail, fully paired.
        const id = `tool_${historyIndex}_${toolCounter}`;
        toolCounter += 1;
        messages.push({ role: 'user', content: `do it ${token}` });
        messages.push({
          role: 'assistant',
          content: [{ type: 'text', text: `working on ${token}` }, { type: 'tool_use', id, name: 'run_shell', input: {} }],
        });
        messages.push({ role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: `result for ${token}` }] });
        messages.push({ role: 'assistant', content: `done with ${token}` });
      } else {
        // interrupted trailing tool_use — no tool_result recorded.
        const id = `tool_${historyIndex}_${toolCounter}`;
        toolCounter += 1;
        messages.push({ role: 'user', content: `try ${token}` });
        messages.push({
          role: 'assistant',
          content: [{ type: 'text', text: `attempting ${token}` }, { type: 'tool_use', id, name: 'run_shell', input: {} }],
        });
      }
    }
    return messages;
  }

  const rand = makeLcg(0xc0ffee);
  for (let i = 0; i < 300; i += 1) {
    const history = buildHistory(rand, i);

    // ~10% of histories: retry the exact tail prompt text.
    const isRetry = rand() < 0.1;
    const tail = history[history.length - 1];
    let currentPrompt;
    if (isRetry && tail && tail.role === 'user' && typeof tail.content === 'string') {
      currentPrompt = tail.content;
    } else {
      currentPrompt = `current-prompt-${i}-${Math.floor(rand() * 1e9)}`;
    }

    const out = buildTurnContext({
      mode: 'coding',
      contextMessages: history,
      currentMessage: currentPrompt,
      allowUnverifiedClientContext: true,
    }).providerMessages;

    const last = out[out.length - 1];
    assert.equal(last.role, 'user', `history ${i}: last message must be user`);
    assert.equal(textOf(last.content), currentPrompt, `history ${i}: last message text must equal the current prompt exactly`);

    for (let k = 1; k < out.length; k += 1) {
      assert.notEqual(out[k].role, out[k - 1].role, `history ${i}: no consecutive ${out[k].role} at index ${k}`);
    }

    for (const msg of out) {
      if (msg.role !== 'user') continue;
      const text = textOf(msg.content);
      const found = new Set(text.match(TOKEN_RE) || []);
      assert.ok(
        found.size <= 1,
        `history ${i}: a single user message must not carry tokens from two different prompts (found ${[...found].join(', ')})`,
      );
    }
  }
});
