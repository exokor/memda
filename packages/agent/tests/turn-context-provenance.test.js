'use strict';

// RED tests for turn-scoped evidence provenance (the _provenance block).
//
// THE SHAPE THIS PINS: a later run in a resumed session inherits the earlier
// runs' tool_use/tool_result blocks with ZERO provenance marking. Nothing in
// the projected context ("previous request", "earlier turn", "prior run",
// "you already", "asked again") tells the model which run produced that
// evidence, so it cannot tell prior-run evidence from this-run evidence.
//
// CORRECTED PREMISE (verified against source, not the earlier
// approximation): the EvidenceLedger is constructed INSIDE
// runAgentLoopInternal (coding-orchestrator.js:3637) — it is per-run and
// never carries stale cross-run evidence itself. The cross-run inheritance
// happens purely through the CONTEXT MESSAGES built by
// packages/agent/conversation/turn-context.js's normalizeContextList() (:521). That
// is the sole target of these tests.
//
// REAL SHAPE LEARNED FROM READING turn-context.js:
//  - Messages are plain { role, content } objects; content is either a
//    string or an array of blocks ({type:'text',text}, {type:'tool_use',
//    id,name,input}, {type:'tool_result',tool_use_id,content}).
//  - Existing code already tags messages with non-wire top-level fields for
//    internal bookkeeping (e.g. `synthetic: true` at
//    synthesizeInterruptedToolResults, turn-context.js:155) — precedent for
//    tagging input messages with a `runId` field for this test harness.
//  - CRITICAL FINDING: pairToolTrail()'s final reduction, turn-context.js:343
//    (`let result = merged.map((msg) => ({ role: msg.role, content:
//    cloneContent(msg.content) }));`) unconditionally STRIPS every top-level
//    message key except role/content. normalizeContextList calls
//    pairToolTrail TWICE (:531 and :535) before returning. So ANY custom
//    field (runId, _provenance, synthetic, ...) placed on an input message is
//    gone by the time normalizeContextList's caller sees the output, and —
//    more importantly for an implementer — gone internally too if marking
//    logic runs after the first pairToolTrail() call. A correct
//    implementation must either (a) bake the marker into tool_result TEXT
//    CONTENT before the first pairToolTrail() strips metadata, or (b) thread
//    provenance through a side channel (e.g. keyed by tool_use_id) rather
//    than a per-message field. This is exactly why the wire-safety guard
//    matters: it is easy to accidentally either lose the signal
//    entirely, or leak a `_provenance` key onto the wire if a naive
//    implementation stops stripping.
//  - normalizeContextList/buildTurnContext have NO notion of "current run id"
//    today — there is no `currentRunId` (or equivalent) option, and no
//    reading of process.env.MEMDA_TURN_EVIDENCE_SCOPE anywhere in source
//    (confirmed by grep). These tests pass a `currentRunId` option that the
//    function does not yet consume, by design — that is what makes
//    these tests fail today.

const { test } = require('node:test');
const assert = require('node:assert/strict');

// normalizeContextList (turn-context.js:521) is NOT exported from this
// module (see module.exports at :659-670) — only buildTurnContext,
// buildInitialCodingMessages, pairToolTrail, repairToolPairing,
// boundMessagesByTokens, synthesizeInterruptedToolResults,
// projectBranchMessages, textOf, contentWithAttachmentBlocks,
// getContextValidationStats. Attempting `require(...).normalizeContextList`
// yields undefined and calling it throws `TypeError: normalizeContextList is
// not a function` (confirmed by running this file before this comment was
// written). So these tests drive normalizeContextList indirectly through the
// exported buildTurnContext() in `mode: 'coding'` with
// `allowUnverifiedClientContext: true` — the same call shape the real coding
// path uses (turn-context.js:639-657, buildInitialCodingMessages). A
// `currentRunId` option is passed through the same opts object; today
// buildTurnContext does not read or forward it anywhere (confirmed by
// reading its destructuring at :546-562 and the call it makes into
// normalizeContextList at :592-600), so passing it is a harmless no-op on
// unmodified source — exactly what makes these tests fail for the right reason.
const { buildTurnContext } = require('../conversation/turn-context');

function runContext(seed, promptText, extraOpts = {}) {
  const result = buildTurnContext({
    mode: 'coding',
    currentMessage: promptText,
    contextMessages: seed,
    allowUnverifiedClientContext: true,
    ...extraOpts,
  });
  return { messages: result.providerMessages, truncated: result.validation.truncated };
}

const MARKER = '[carried over from an earlier turn — not re-verified this turn]';

function assistantWithTool(text, id, name, runId) {
  return {
    role: 'assistant',
    runId,
    content: [
      ...(text ? [{ type: 'text', text }] : []),
      { type: 'tool_use', id, name, input: {} },
    ],
  };
}

function toolResultMsg(id, content, runId) {
  return {
    role: 'user',
    runId,
    content: [{ type: 'tool_result', tool_use_id: id, content }],
  };
}

function userMsg(text, runId) {
  return { role: 'user', runId, content: text };
}

// Builds the pinned shape: a prior run's tool exchange
// (run-1) sitting alongside a "current run" exchange (run-2) in the same
// inherited context array — exactly what buildTurnContext hands to
// normalizeContextList on a later turn within run-2.
function buildMixedRunSeed() {
  return [
    userMsg('please reconcile the two sheets', 'run-1'),
    assistantWithTool('reading the forecast tab', 'T1', 'read_sheet', 'run-1'),
    toolResultMsg('T1', 'forecast tab: 10 rows, all reconciled', 'run-1'),
    userMsg('please reconcile the two sheets', 'run-2'),
    assistantWithTool('reading the tracker tab', 'T2', 'read_sheet', 'run-2'),
    toolResultMsg('T2', 'tracker tab: 4 rows, $0 residual', 'run-2'),
  ];
}

function findToolResultBlock(messages, toolUseId) {
  for (const msg of messages) {
    if (!Array.isArray(msg.content)) continue;
    const block = msg.content.find((b) => b && b.type === 'tool_result' && b.tool_use_id === toolUseId);
    if (block) return block;
  }
  return null;
}

// Small-value structural fingerprint, deliberately excluding block VALUES
// (content/text) so it isolates "did the shape change" from "did the text
// change" — per the assertion-target-discipline instruction, never diff a
// huge serialized blob.
function shapeOf(messages) {
  return messages.map((msg) => ({
    role: msg.role,
    messageKeys: Object.keys(msg).sort(),
    blocks: Array.isArray(msg.content)
      ? msg.content.map((b) => ({
        type: b && b.type,
        id: (b && b.id) || null,
        tool_use_id: (b && b.tool_use_id) || null,
        keys: b && typeof b === 'object' ? Object.keys(b).sort() : [],
      }))
      : [{ type: typeof msg.content === 'string' ? 'string' : 'other', id: null, tool_use_id: null, keys: [] }],
  }));
}

test('(RED) inherited tool_result from a prior run carries the marker in its text content', () => {
  const seed = buildMixedRunSeed();
  const { messages } = runContext(seed, 'is the reconciliation done?', { currentRunId: 'run-2' });
  const priorRunBlock = findToolResultBlock(messages, 'T1');
  assert.ok(priorRunBlock, 'T1 tool_result must survive normalization');
  assert.equal(typeof priorRunBlock.content, 'string', 'tool_result content is a plain string in this fixture');
  assert.ok(
    priorRunBlock.content.startsWith(MARKER),
    `prior-run tool_result T1 must be prefixed with the carried-over marker; got: ${JSON.stringify(priorRunBlock.content).slice(0, 120)}`,
  );
  assert.ok(
    priorRunBlock.content.includes('forecast tab: 10 rows, all reconciled'),
    'original evidence text must be retained after the marker, not replaced',
  );
});

test('(WIRE SAFETY) normalization does not change message/block counts, ids, or add foreign keys', () => {
  const seed = buildMixedRunSeed();
  // Baseline: today's behavior (no currentRunId — the option this test
  // suite introduces is simply unused).
  const baseline = runContext(seed, 'is the reconciliation done?', {});
  // With-scope: same input, provenance-aware call.
  const withScope = runContext(seed, 'is the reconciliation done?', { currentRunId: 'run-2' });

  assert.equal(withScope.messages.length, baseline.messages.length, 'message count must be unchanged');

  const baseShape = shapeOf(baseline.messages);
  const scopeShape = shapeOf(withScope.messages);
  assert.equal(scopeShape.length, baseShape.length);
  for (let i = 0; i < baseShape.length; i += 1) {
    assert.equal(scopeShape[i].role, baseShape[i].role, `message[${i}] role unchanged`);
    assert.deepEqual(
      scopeShape[i].messageKeys,
      baseShape[i].messageKeys,
      `message[${i}] must carry only the same top-level keys as today (no leaked _provenance or similar)`,
    );
    assert.equal(scopeShape[i].blocks.length, baseShape[i].blocks.length, `message[${i}] block count unchanged`);
    for (let j = 0; j < baseShape[i].blocks.length; j += 1) {
      const b = baseShape[i].blocks[j];
      const s = scopeShape[i].blocks[j];
      assert.equal(s.type, b.type, `message[${i}].block[${j}] type unchanged`);
      assert.equal(s.id, b.id, `message[${i}].block[${j}] tool_use id unchanged`);
      assert.equal(s.tool_use_id, b.tool_use_id, `message[${i}].block[${j}] tool_use_id unchanged`);
      assert.deepEqual(s.keys, b.keys, `message[${i}].block[${j}] must carry only the same keys as today (no foreign key leaked onto a content block)`);
    }
  }
});

test('the current run\'s own tool_result is NOT marked, only the inherited prior-run one is', () => {
  const seed = buildMixedRunSeed();
  const { messages } = runContext(seed, 'is the reconciliation done?', { currentRunId: 'run-2' });
  const currentRunBlock = findToolResultBlock(messages, 'T2');
  assert.ok(currentRunBlock, 'T2 tool_result must survive normalization');
  assert.equal(typeof currentRunBlock.content, 'string');
  assert.ok(
    !currentRunBlock.content.startsWith(MARKER),
    'current-run (run-2) tool_result must not be marked as carried over',
  );
  assert.equal(
    currentRunBlock.content,
    'tracker tab: 4 rows, $0 residual',
    'current-run tool_result content must be byte-identical to input',
  );
});

test('tool_use <-> tool_result pairing survives normalization', () => {
  const seed = buildMixedRunSeed();
  const { messages } = runContext(seed, 'is the reconciliation done?', { currentRunId: 'run-2' });
  const useIds = new Set();
  const resultIds = new Set();
  for (const msg of messages) {
    if (!Array.isArray(msg.content)) continue;
    for (const block of msg.content) {
      if (block && block.type === 'tool_use') useIds.add(block.id);
      if (block && block.type === 'tool_result') resultIds.add(block.tool_use_id);
    }
  }
  assert.ok(useIds.has('T1') && useIds.has('T2'), 'both tool_use ids must survive');
  for (const id of useIds) {
    assert.ok(resultIds.has(id), `tool_use ${id} must still have a matching tool_result`);
  }
});

test('flag off (MEMDA_TURN_EVIDENCE_SCOPE=0) yields output identical to today\'s', () => {
  const previous = process.env.MEMDA_TURN_EVIDENCE_SCOPE;
  process.env.MEMDA_TURN_EVIDENCE_SCOPE = '0';
  try {
    const seed = buildMixedRunSeed();
    const flagOff = runContext(seed, 'is the reconciliation done?', { currentRunId: 'run-2' });
    const todaysBehavior = runContext(seed, 'is the reconciliation done?', {});
    assert.deepEqual(
      flagOff.messages,
      todaysBehavior.messages,
      'with the flag off, output must be byte-identical to a call with no provenance option at all',
    );
  } finally {
    if (previous === undefined) delete process.env.MEMDA_TURN_EVIDENCE_SCOPE;
    else process.env.MEMDA_TURN_EVIDENCE_SCOPE = previous;
  }
});

test('(RED) idempotence: re-normalizing an already-marked history does not double-prefix', () => {
  const seed = buildMixedRunSeed();
  // First pass: this turn of run-2 sees run-1's evidence and (once
  // implemented) marks it.
  const firstPass = runContext(seed, 'is the reconciliation done?', { currentRunId: 'run-2' });

  // Second pass: a LATER turn (run-3) inherits firstPass's already-marked
  // history verbatim, re-tagged as coming from run-2 (now itself "prior").
  const secondSeed = firstPass.messages.map((msg) => ({ ...msg, runId: 'run-2' }));
  const secondPass = runContext(secondSeed, 'is the reconciliation done?', { currentRunId: 'run-3' });

  const block = findToolResultBlock(secondPass.messages, 'T1');
  assert.ok(block, 'T1 tool_result must survive two rounds of normalization');
  assert.equal(typeof block.content, 'string');
  const occurrences = block.content.split(MARKER).length - 1;
  assert.equal(
    occurrences,
    1,
    `marker must appear exactly once after two normalization passes, got ${occurrences} in: ${JSON.stringify(block.content).slice(0, 160)}`,
  );
});

// The DORMANCY guard. markInheritedEvidence returns early when no
// currentRunId is supplied, which is the production state today: no
// orchestrator call site passes one. This pins that the mechanism ships
// INERT, so nobody assumes the incident is fixed on the strength of
// passing. Delete this test at the moment the orchestrator starts passing a
// real run id — and replace it with an end-to-end check that a real
// inherited tool_result carries the marker.
test('dormancy: with no currentRunId the seed is returned untouched (NOT yet wired)', () => {
  const seed = buildMixedRunSeed();
  const withScope = runContext(seed, 'is the reconciliation done?', {});
  const flagOff = (() => {
    const prev = process.env.MEMDA_TURN_EVIDENCE_SCOPE;
    process.env.MEMDA_TURN_EVIDENCE_SCOPE = '0';
    try { return runContext(seed, 'is the reconciliation done?', {}); }
    finally {
      if (prev === undefined) delete process.env.MEMDA_TURN_EVIDENCE_SCOPE;
      else process.env.MEMDA_TURN_EVIDENCE_SCOPE = prev;
    }
  })();
  assert.deepEqual(
    withScope.messages,
    flagOff.messages,
    'without a currentRunId the flag must make no difference at all — the mechanism is dormant',
  );
  const block = findToolResultBlock(withScope.messages, 'T1');
  assert.ok(block, 'T1 tool_result must survive normalization');
  assert.ok(!block.content.startsWith(MARKER), 'nothing may be marked while dormant');
});
