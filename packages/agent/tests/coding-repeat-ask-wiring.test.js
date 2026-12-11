'use strict';

// From the memda-zero-work-turn-replay design: wiring and anti-goals.
//
// Added detection only: coding/session-workspaces.js exports
// detectRepeatAsk(brain, sessionKey, text) -> { repeated, repeatCount, normalized }, with
// its own KV counter independent of recordSessionUserTurn's edit-resend dedup. Nothing in
// production calls it yet.
//
// The wiring: the orchestrator must call detectRepeatAsk BEFORE
// recordSessionUserTurn each turn and pass repeatAskCount into runtimeContext
// (coding-orchestrator.js:2870-2880); coding-prompts.js must render a rework line inside
// <working_set> (coding-prompts.js:319-328) when repeatAskCount >= 2, because that block is
// the one part of the system prompt explicitly "NEVER summarized away" — the repeat signal
// must survive compaction.
//
// The rework line's content follows a fixed structural shape: it
// must be a STRUCTURAL obligation (prior answers not accepted; prior context may locate
// work but is not evidence; no relying on memory of earlier work or a plausible final
// answer as proof; re-establish any carried-over conclusion with a fresh tool call this
// turn, or say plainly it is carried over and unverified) — never rhetorical pressure
// ("try harder"), which is named as an anti-goal because SycEval's preemptive-rebuttal
// condition is the HIGHEST measured sycophancy rate (61.75%, p<0.001).
//
// None of this wiring exists yet. The first four cases below are RED by design. The fifth tests the
// detection mechanism itself (already landed) and is expected GREEN — it is here to prove
// detectRepeatAsk and recordSessionUserTurn coexist correctly, which is a precondition for
// the wiring these red tests are staged against.

const test = require('node:test');
const assert = require('node:assert/strict');

const { buildAgentSystemPrompt } = require('../coding-prompts');
const {
  detectRepeatAsk,
  recordSessionUserTurn,
  readSessionUserTurns,
} = require('../coding/session-workspaces');

function fakeBrain() {
  const store = new Map();
  return {
    store,
    getKv: (k) => (store.has(k) ? store.get(k) : null),
    setKv: (k, v) => { store.set(k, v); },
  };
}

// Extract the <working_set>...</working_set> block (or '' if absent).
function extractWorkingSet(prompt) {
  const m = /<working_set>[\s\S]*?<\/working_set>/.exec(prompt);
  return m ? m[0] : '';
}

// A distinctive token that should appear ONLY when a rework line is rendered. Kept in one
// place so the absence and presence cases stay in lockstep with whatever the eventual
// implementation names its block/marker.
const REWORK_MARKER = /not accepted/i;

test('repeatAskCount absent or 1 -> no rework line in <working_set>', () => {
  const withoutField = buildAgentSystemPrompt({
    runtimeContext: { sessionUserTurns: ['fix the reconciliation'] },
  });
  assert.doesNotMatch(withoutField, REWORK_MARKER, 'no repeatAskCount at all -> no rework line');

  const withOne = buildAgentSystemPrompt({
    runtimeContext: { sessionUserTurns: ['fix the reconciliation'], repeatAskCount: 1 },
  });
  assert.doesNotMatch(withOne, REWORK_MARKER, 'a first ask (repeatAskCount:1) -> no rework line');
});

// NOTE ON ASSERTION TARGET: these assert against the extracted <working_set>
// block (~1KB), never the whole ~21KB system prompt. Two reasons. (1) It is
// what the requirement actually says — the rework line must live in the block
// that survives compaction, as the surviving-block case states outright; asserting on the whole
// prompt would pass even if the line landed somewhere that gets summarized
// away. (2) Asserting a failing regex against the full prompt made this file
// hang indefinitely under `node --test` in this environment. Every constituent
// operation is fast standalone (build 1-5ms, assert.match failure 1ms, the
// same assertion in a scratchpad file 7ms), so the cause was not isolated —
// but scoping to the block is the correct assertion regardless, so it is not
// worth carrying a hanging test to find out.
test('repeatAskCount >= 2 -> rework line present, names the count, states the substantive obligations', () => {
  const p = buildAgentSystemPrompt({
    runtimeContext: { sessionUserTurns: ['fix the reconciliation'], repeatAskCount: 3 },
  });
  const ws = extractWorkingSet(p);
  assert.ok(ws, '<working_set> must render when there are session user turns');

  assert.match(ws, REWORK_MARKER, 'rework line renders when repeatAskCount >= 2');
  assert.match(ws, /\b3\b/, 'the rework line names the repeat count');

  // Prior answers were not accepted.
  assert.match(ws, /not accepted/i);
  // Prior context may locate work but is not evidence.
  assert.match(ws, /not evidence/i);
  // Do not rely on memory of earlier work / a plausible final answer as proof.
  assert.match(ws, /memory of earlier work/i);
  // Requires a fresh tool call this turn (or an explicit "carried over, unverified" admission).
  assert.match(ws, /fresh tool call/i);
  assert.match(ws, /carried over/i);
  assert.match(ws, /unverified/i);
});

test('anti-goal guard: the rework line is never rhetorical pressure — keep this passing forever', () => {
  const p = buildAgentSystemPrompt({
    runtimeContext: { sessionUserTurns: ['fix the reconciliation'], repeatAskCount: 5 },
  });
  const workingSet = extractWorkingSet(p);
  const textToCheck = workingSet || p;

  assert.doesNotMatch(
    textToCheck,
    /try harder|be more careful|do better|you failed|disappointed/i,
    'the repeat-ask obligation must be structural, never rhetorical pressure — ' +
    'SycEval measures preemptive rebuttal as the HIGHEST-sycophancy condition (61.75%, p<0.001), ' +
    'so this phrasing measurably increases the replay it is meant to prevent'
  );
});

test('the rework line lives INSIDE <working_set> — the block that survives compaction', () => {
  const p = buildAgentSystemPrompt({
    runtimeContext: { sessionUserTurns: ['fix the reconciliation'], repeatAskCount: 4 },
  });
  const workingSet = extractWorkingSet(p);
  assert.ok(workingSet, '<working_set> block must be present when repeatAskCount >= 2');
  assert.match(workingSet, REWORK_MARKER, 'rework line must be inside <working_set>, not elsewhere in the prompt');
});

// The detection contract — detectRepeatAsk and recordSessionUserTurn must coexist,
// with detection called BEFORE recording, for a given turn. This is what the wiring
// site (coding-orchestrator.js:2870, "order matters") depends on. This test drives the
// real functions in coding/session-workspaces.js and is expected to be GREEN already —
// it proves the detection mechanism this red suite is staged on top of.
test('expected GREEN — detection, already landed: detect-then-record ordering, 3 identical asks -> repeatCount 1,2,3, one stored turn', () => {
  const brain = fakeBrain();
  const sessionKey = 'sess-repeat-order';
  const prompt = 'Reconcile May through July.';

  const counts = [];
  for (let i = 0; i < 3; i++) {
    // The turn sequence the wiring must reproduce: detect BEFORE record.
    const { repeatCount } = detectRepeatAsk(brain, sessionKey, prompt);
    counts.push(repeatCount);
    recordSessionUserTurn(brain, sessionKey, prompt);
  }

  assert.deepEqual(counts, [1, 2, 3], 'detectRepeatAsk increments across identical asks even though recordSessionUserTurn dedupes storage');
  // recordSessionUserTurn's edit-resend dedup collapses the 3 identical prompts to ONE
  // stored entry — this is exactly why detectRepeatAsk keeps its own counter (the detection module's
  // header comment in session-workspaces.js). Proves the two mechanisms coexist without
  // one clobbering the other.
  assert.deepEqual(readSessionUserTurns(brain, sessionKey), [prompt]);
});
