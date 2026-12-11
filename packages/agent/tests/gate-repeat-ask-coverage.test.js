'use strict';

//
// This is a COVERAGE/PINNING gate, distinct from tests/coding-repeat-ask-wiring.test.js
// (which drives the rendered prompt behavior, already GREEN). This file exists
// so that a future refactor cannot silently remove or rename any link in the repeat-ask
// chain without a test going red — the rule being: "Passes vacuously if the function
// is renamed — this gate pins the export name too."
//
// The chain pinned here:
//   1. coding/session-workspaces.js exports detectRepeatAsk and
//      normalizeAskForRepeatCompare by name.
//   2. coding/loop/prepare-session-prompt.js calls detectRepeatAsk BEFORE recordSessionUserTurn (source
//      order, not just presence — recordSessionUserTurn's edit-resend dedup would
//      otherwise clobber detectRepeatAsk's own counter).
//   3. coding/loop/prepare-session-prompt.js threads repeatAskCount into the buildAgentSystemPrompt(...)
//      call's runtimeContext.
//   4. coding-prompts.js renders a rework line inside <working_set> when
//      repeatAskCount >= 2 — asserted on the EXTRACTED <working_set> block only, never
//      the full ~22KB prompt (a failing regex against the full prompt wedged
//      `node --test` in this repo; see coding-repeat-ask-wiring.test.js's note).
//
// This is source-text pinning for 1-3 (cheap, precise, catches a rename/reorder even if
// nobody ever exercises that code path in a unit test) and behavioral for 4 (the only way
// to prove the render actually happens).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const sessionWorkspaces = require('../coding/session-workspaces');
const { buildAgentSystemPrompt } = require('../coding-prompts');

const PREPARE_SESSION_PROMPT_FILE = path.join(__dirname, '..', 'coding', 'loop', 'prepare-session-prompt.js');

function extractWorkingSet(prompt) {
  const m = /<working_set>[\s\S]*?<\/working_set>/.exec(prompt);
  return m ? m[0] : '';
}

test('detectRepeatAsk and normalizeAskForRepeatCompare are exported from coding/session-workspaces.js', () => {
  assert.equal(typeof sessionWorkspaces.detectRepeatAsk, 'function',
    'detectRepeatAsk must be exported by that exact name — renaming it silently drops the repeat-ask signal');
  assert.equal(typeof sessionWorkspaces.normalizeAskForRepeatCompare, 'function',
    'normalizeAskForRepeatCompare must be exported by that exact name');
});

test('prepare-session-prompt calls detectRepeatAsk BEFORE recordSessionUserTurn (source order)', () => {
  const source = fs.readFileSync(PREPARE_SESSION_PROMPT_FILE, 'utf8');

  // Call SITES specifically (not the destructuring import line, which lists both names
  // with no trailing "(" — e.g. "..., detectRepeatAsk } = require(...)").
  const detectCallIndex = source.indexOf('detectRepeatAsk(workingSetBrain');
  const recordCallIndex = source.indexOf('recordSessionUserTurn(workingSetBrain');

  assert.ok(detectCallIndex >= 0,
    'prepare-session-prompt.js must call detectRepeatAsk(workingSetBrain, ...) — call site not found');
  assert.ok(recordCallIndex >= 0,
    'prepare-session-prompt.js must call recordSessionUserTurn(workingSetBrain, ...) — call site not found');
  assert.ok(detectCallIndex < recordCallIndex,
    'detectRepeatAsk must run BEFORE recordSessionUserTurn — recordSessionUserTurn\'s edit-resend dedup '
    + 'would otherwise collapse the very repeat detectRepeatAsk needs to count (order matters)');

  // Guard against a second detectRepeatAsk call site sneaking in a places where it would
  // run AFTER recordSessionUserTurn (e.g. someone adds a second call further down).
  const lastDetectCallIndex = source.lastIndexOf('detectRepeatAsk(workingSetBrain');
  assert.ok(lastDetectCallIndex < recordCallIndex,
    'no detectRepeatAsk(workingSetBrain, ...) call site may run after recordSessionUserTurn');
});

test('prepare-session-prompt threads repeatAskCount into buildAgentSystemPrompt\'s runtimeContext', () => {
  const source = fs.readFileSync(PREPARE_SESSION_PROMPT_FILE, 'utf8');

  const callIndex = source.indexOf('buildAgentSystemPrompt({');
  assert.ok(callIndex >= 0, 'prepare-session-prompt.js must call buildAgentSystemPrompt({ ... })');

  // Brace-match the call's argument object so the check is scoped to this call, not
  // wherever repeatAskCount happens to appear elsewhere in the ~3000-line file.
  const openIndex = source.indexOf('{', callIndex);
  let depth = 0;
  let closeIndex = -1;
  for (let i = openIndex; i < source.length; i += 1) {
    if (source[i] === '{') depth += 1;
    else if (source[i] === '}') {
      depth -= 1;
      if (depth === 0) { closeIndex = i; break; }
    }
  }
  assert.ok(closeIndex > openIndex, 'could not brace-match the buildAgentSystemPrompt(...) call argument');

  const callSource = source.slice(openIndex, closeIndex + 1);
  const runtimeContextIndex = callSource.indexOf('runtimeContext:');
  assert.ok(runtimeContextIndex >= 0, 'buildAgentSystemPrompt call must pass a runtimeContext field');

  assert.match(callSource.slice(runtimeContextIndex), /\brepeatAskCount\b/,
    'runtimeContext passed to buildAgentSystemPrompt must thread repeatAskCount through');
});

test('coding-prompts.js renders a rework line in <working_set> once repeatAskCount >= 2', () => {
  const below = buildAgentSystemPrompt({
    runtimeContext: { sessionUserTurns: ['do the thing'], repeatAskCount: 1 },
  });
  assert.doesNotMatch(extractWorkingSet(below) || below, /not accepted/i,
    'repeatAskCount:1 (a first ask) must NOT render a rework line');

  const atThreshold = buildAgentSystemPrompt({
    runtimeContext: { sessionUserTurns: ['do the thing'], repeatAskCount: 2 },
  });
  const ws = extractWorkingSet(atThreshold);
  assert.ok(ws, '<working_set> block must render when there are session user turns');
  assert.match(ws, /not accepted/i,
    'repeatAskCount:2 must render the rework line inside <working_set>');
  assert.match(ws, /\b2\b/, 'the rework line must name the repeat count');
});
