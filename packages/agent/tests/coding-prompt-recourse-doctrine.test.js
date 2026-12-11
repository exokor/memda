'use strict';

/**
 * Recourse before surrender: the prompt doctrine.
 *
 * A live session ended a turn reporting `browser_screenshot` "unavailable
 * on this host" under Unsolved/Blocked. The instructions were the defect:
 * coding-prompts.js commanded screenshot verification unconditionally and
 * gave the model no doctrine for what to do when a capability is missing.
 *
 * buildHostCapabilitiesSection (coding/prompt-capabilities.js) already
 * owns the actual recourse-ladder TEXT and the `## Host capabilities`
 * section; these tests prove coding-prompts.js (a) no longer issues the old
 * unconditional imperative, and (b) surfaces the ladder text when a host
 * capability gap is supplied, without a second copy of the doctrine living
 * here.
 */

const test = require('node:test');
const assert = require('node:assert');

const {
  buildAgentSystemPrompt,
  buildPlanningPrompt,
} = require('../coding-prompts');
const { buildCapabilityContext } = require('../coding/prompt-capabilities');
const { ASK_USER_TOOL } = require('../tools/question-manager');

// A capability gap, as `defaultCapabilityGaps()` would shape one from
// host-capabilities.js's knownCapabilities() — degraded/unavailable state
// with the fields buildHostCapabilitiesSection() renders.
const BROWSER_GAP = {
  id: 'browser',
  state: 'unavailable',
  detail: 'browser_screenshot is unavailable on this host.',
  remedy: 'Use DOM/computed-style assertions instead.',
  tools: ['browser_screenshot', 'browser_smoke_test'],
};

function hostCapabilityContext() {
  return buildCapabilityContext({}, { capabilityGaps: () => [BROWSER_GAP] });
}

// ─── The old unconditional screenshot imperative is gone ────────

test('system prompt no longer contains the unconditional screenshot imperative', () => {
  const p = buildAgentSystemPrompt({
    taskFileHints: ['site/index.html'],
    runtimeContext: { userTask: 'Build a landing page' },
  });
  // Intent: never DEMAND a screenshot on a host that cannot take one. That is
  // now expressed as an override clause rather than by gating the instruction
  // on a "Host capabilities" section that does not exist on a healthy host —
  // that phrasing was a dangling reference (see the de-dangling test below).
  assert.match(
    p,
    /section appears in your context ONLY when something is degraded or unavailable; if it lists browser tooling, follow its recourse ladder/,
    'the screenshot instruction must carry an explicit capability override',
  );
});

test('system prompt no longer unconditionally instructs static-verification browser tooling', () => {
  const p = buildAgentSystemPrompt({});
  assert.match(
    p,
    /If a \\?`## Host capabilities\\?` section lists browser tooling as unavailable, follow its recourse ladder instead\./,
    'the tool-selection bullet must carry a capability override that does not dangle',
  );
});

// ─── Recourse ladder is reachable, not duplicated ───────

test('the built prompt surfaces all four recourse steps plus the completion instruction when a host capability gap is supplied', () => {
  const p = buildAgentSystemPrompt({
    runtimeContext: { capabilityContext: hostCapabilityContext() },
  });

  assert.match(p, /## Host capabilities/);
  // The four recourse steps now come from the STANDING ladder in
  // coding-prompts.js, which is present whether or not a gap exists.
  assert.match(p, /use an available substitute and say which/i);
  assert.match(p, /request the narrowest one/i);
  assert.match(p, new RegExp('call `' + ASK_USER_TOOL.name + '`'));
  assert.match(p, /COMPLETE EVERY PART OF THE TASK THAT DOES NOT DEPEND ON IT/);
  assert.match(p, /Reporting a blocker while requested work you could still do sits undone is not an acceptable outcome/i);
});

test('regression guard: the recourse ladder has exactly ONE home, and it is the unconditional one', () => {
  // Ownership inverted. The ladder used to live only in the
  // gap-gated Host capabilities block, so on a healthy host the model never
  // saw it. It now lives in coding-prompts.js and ships every turn; the
  // capability block must defer to it rather than restate it, or a run WITH a
  // gap would carry the ladder twice.
  const fs = require('node:fs');
  const promptsSrc = fs.readFileSync(require.resolve('../coding-prompts.js'), 'utf8');
  const capsSrc = fs.readFileSync(require.resolve('../coding/prompt-capabilities.js'), 'utf8');
  assert.match(promptsSrc, /Order of recourse/, 'coding-prompts.js owns the ladder');
  assert.doesNotMatch(
    capsSrc,
    /Order of recourse|use an available substitute and say which/i,
    'the capability block must defer to the standing ladder, not restate it',
  );
});

test('the ask_user tool name named by the ladder matches the actual registered ASK_USER_TOOL.name', () => {
  assert.equal(ASK_USER_TOOL.name, 'ask_user');
  const p = buildAgentSystemPrompt({
    runtimeContext: { capabilityContext: hostCapabilityContext() },
  });
  assert.match(p, new RegExp('call `' + ASK_USER_TOOL.name + '`'));
});

test('with no gap the Host capabilities SECTION is absent — but the ladder still ships', () => {
  const p = buildAgentSystemPrompt({});
  assert.doesNotMatch(p, /## Host capabilities\n/, 'zero prompt cost for the gap list on a healthy host');
  assert.match(p, /Order of recourse/, 'the ladder itself is unconditional — that was the live bug');
});

// ─── Surviving nuance ────────────────────────────────────────────

test('the read-only / lookup-turn screenshot exemption survives', () => {
  const p = buildAgentSystemPrompt({
    taskFileHints: ['site/index.html'],
    runtimeContext: { userTask: 'Build a landing page' },
  });
  assert.match(p, /a read-only or lookup turn \(answering "where is X", "why does Y", "which file…"\) needs NO screenshot at all/);
});

test('the effort-matching guidance survives', () => {
  const p = buildAgentSystemPrompt({
    taskFileHints: ['site/index.html'],
    runtimeContext: { userTask: 'Build a landing page' },
  });
  assert.match(p, /Match the effort to the change: a one-line copy or color tweak doesn't need a full desktop\+mobile shoot/);
});

// ─── Planning prompt no longer unconditionally demands both browser validators ───

test('planning prompt does not unconditionally demand both browser acceptance validators', () => {
  const p = buildPlanningPrompt('Build a marketing landing page', {});
  assert.doesNotMatch(
    p,
    /include acceptance validators \["frontend\.static_contract","frontend\.screenshot_evidence","frontend\.browser_runtime"\]/,
    'the old unconditional validator list must not survive',
  );
  // static_contract stays unconditional; the browser validators are gated.
  assert.match(p, /"frontend\.static_contract"/);
  assert.match(
    p,
    /unless a \\?`## Host capabilities\\?` section lists browser tooling as unavailable/i,
    'the browser validators must stay gated, via a reference that does not dangle',
  );
});

test('planning prompt still names the browser validators for the available case', () => {
  const p = buildPlanningPrompt('Build a marketing landing page', {});
  assert.match(p, /"frontend\.screenshot_evidence"/);
  assert.match(p, /"frontend\.browser_runtime"/);
});

// ── The anti-surrender doctrine must be UNCONDITIONAL ──
//
// Regression. The recourse ladder was emitted only
// when buildCapabilityContext() had a capability gap to report (`hasGaps`).
// On a healthy host — the common case — the block is empty, so the one rule
// that says "do not stop while work you can still do is undone" never reached
// the model at all. A run could then diagnose a one-line fix of its own
// making, write it under Unsolved / Blocked, and end the turn leaving the
// suite red. It was not blocked; it was unfinished, and nothing had told it
// the difference.
test('anti-surrender doctrine ships on a HEALTHY host, with no capability gap', () => {
  const prompt = buildAgentSystemPrompt({});
  assert.match(
    prompt,
    /COMPLETE EVERY PART OF THE TASK THAT DOES NOT DEPEND ON IT/,
    'the finish-what-you-can rule must not be gated behind a capability gap existing'
  );
  assert.match(prompt, /Order of recourse/, 'the graduated recourse order must always be present');
  // Codex's own completion bar, applied to the case that produced this rule
  // live (goals/continuation.md: "Completion still requires the requested end
  // state to be true and verified"). A suite the agent turned red means that
  // end state is not true, so it is unfinished work, not a note for the user.
  assert.match(
    prompt,
    /Completion requires the requested end state to be TRUE and VERIFIED/,
    'the completion bar must be stated in codex terms, not as a free-standing norm'
  );
  assert.match(
    prompt,
    /red BECAUSE OF YOUR OWN CHANGE/,
    'a self-caused red suite must be named as this turn\'s work'
  );
  assert.match(
    prompt,
    /you were not blocked; you were unfinished/,
    'a self-diagnosed fixable defect must be named as NOT a blocker'
  );
});

test('no prompt instruction points at a Host capabilities section that may not exist', () => {
  const prompt = buildAgentSystemPrompt({});
  // The section is emitted only when something is degraded/unavailable, so an
  // unconditional "check Host capabilities" clause is a dangling reference on
  // every healthy host.
  assert.doesNotMatch(prompt, /not listed unavailable under Host capabilities/);
  assert.doesNotMatch(prompt, /follow the recourse ladder under Host capabilities/);
});
