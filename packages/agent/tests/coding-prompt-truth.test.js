'use strict';

//
// An earlier landed change added a REWORK notice inside <working_set> that only appears when a
// request has been repeated (repeatAskCount >= 2). This rule is different: it is the
// UNCONDITIONAL evidence-provenance rule that must hold on every coding turn, repeat or
// not — the incident it targets (a turn restating an earlier turn's conclusions as if
// freshly verified) does not require a repeat to happen.
//
// This lives in the "Answering & tool discipline (every turn)" section of
// coding-prompts.js, which must stay a question/read-only carve-out — the rule
// must be about not claiming unearned verification, never about doing more tool calls to
// answer a question.

const test = require('node:test');
const assert = require('node:assert/strict');

const { buildAgentSystemPrompt } = require('../coding-prompts');

// Extract the "Answering & tool discipline (every turn)" section only — never assert a
// failing regex against the full ~21KB prompt (that has previously wedged `node --test`
// in this repo; see tests/coding-repeat-ask-wiring.test.js for the same note).
function extractDisciplineSection(prompt) {
  const start = prompt.indexOf('# Answering & tool discipline (every turn)');
  assert.notEqual(start, -1, 'discipline section marker not found in prompt');
  const end = prompt.indexOf('\n# Workflow (when the turn asks you to CHANGE something)', start);
  assert.notEqual(end, -1, 'end-of-section marker not found in prompt');
  return prompt.slice(start, end);
}

test('built prompt contains the provenance rule (regression pin)', () => {
  const prompt = buildAgentSystemPrompt({});
  const section = extractDisciplineSection(prompt);

  assert.match(section, /Prior context locates work, current state proves it/i);
  assert.match(section, /memory of an earlier attempt.*is not evidence/is);
  assert.match(section, /carried over rather than freshly verified/i);
});

test('provenance rule is unconditional — present with no repeatAskCount and with repeatAskCount:1', () => {
  const withoutField = buildAgentSystemPrompt({
    runtimeContext: { sessionUserTurns: ['fix the reconciliation'] },
  });
  const withOne = buildAgentSystemPrompt({
    runtimeContext: { sessionUserTurns: ['fix the reconciliation'], repeatAskCount: 1 },
  });

  for (const prompt of [withoutField, withOne]) {
    const section = extractDisciplineSection(prompt);
    assert.match(section, /Prior context locates work, current state proves it/i);
  }
});

test('anti-goal guard — no rhetorical pressure language', () => {
  const prompt = buildAgentSystemPrompt({});
  const section = extractDisciplineSection(prompt);

  assert.doesNotMatch(section, /try harder|be more careful|do better|you failed|disappointed/i);
});

test('tool-reachable cleanup is never delegated back to the user', () => {
  const section = extractDisciplineSection(buildAgentSystemPrompt({}));
  assert.match(section, /Do not hand a tool-reachable chore back to the user/i);
  assert.match(section, /delete_file/i);
  assert.match(section, /Never substitute.*delete it manually.*run this yourself/is);
});

// Destructive shell contract truth — the "Tool-selection discipline" section
// states what actually happens to a destructive run_shell call now that the harness routes
// it through an in-turn approval card rather than an unconditional refusal, and makes
// scratch/temp cleanup the agent's own job rather than something to hand back to the
// user.

function extractToolSelectionSection(prompt) {
  const start = prompt.indexOf('# Tool-selection discipline');
  assert.notEqual(start, -1, 'tool-selection section marker not found in prompt');
  const end = prompt.indexOf('\n# Quality compass', start);
  assert.notEqual(end, -1, 'end-of-section marker not found in prompt');
  return prompt.slice(start, end);
}

test('destructive commands raise an in-turn approval card, not a blanket refusal', () => {
  const prompt = buildAgentSystemPrompt({});
  const section = extractToolSelectionSection(prompt);

  assert.match(section, /approval card/i);
  assert.doesNotMatch(section, /rm[^\n]*blocked by policy/i);
});

test('scratch/temp cleanup is the agent\'s job — delete_file, not a manual-delete request to the user', () => {
  const prompt = buildAgentSystemPrompt({});
  const section = extractToolSelectionSection(prompt);

  assert.match(section, /Do not hand a tool-reachable chore back to the user/i);
  assert.match(section, /delete_file/i);
});
