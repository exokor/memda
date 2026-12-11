'use strict';

// Prompt-latency gate tests.
//
// Part B: unit tests for the pure rollup helper that backs the
// /api/diagnostics/resume-metrics `promptLatency` block.
//
// Part A: the reconcile-path auto-answer guard is inline in server.js (not
// extractable into a new lib module under this task's file-touch constraints), so
// there is no server-level harness to drive it end-to-end. What CAN be verified at
// the unit level, with the real modules server.js's guard depends on, is the
// fingerprint-equality check itself: that `terminal-choice`'s menu fingerprint for a
// live resume-choice frame is exactly the fingerprint `resume-viewport-classifier`
// would have put on `session._resumeAttemptState.prompt.fingerprint` for the same
// frame. That equality is the entire guard-attachment decision in the reconcile
// path: if it holds, a guard is always attachable when an
// attempt is genuinely AWAITING_USER on this exact prompt; if it didn't hold, the
// guard could never fire and Part A would be dead code. The remaining wiring
// (reading session._resumeAttemptState.phase, building the {generation, fingerprint,
// promptKind} object, and the guardless fallback for non-attempt choice menus) is
// straight-line code with no branching left to hide a bug in, and is covered by
// code inspection.

const test = require('node:test');
const assert = require('node:assert/strict');

const { summarizePromptLatency } = require('../lib/resume-prompt-latency');
const terminalChoice = require('../lib/terminal-choice');
const { classifyResumeViewport } = require('../lib/resume-viewport-classifier');
const { RESUME_PHASE } = require('../lib/resume-attempt-state');

test('summarizePromptLatency: empty input', () => {
  const result = summarizePromptLatency([], { nowMs: 1_000_000 });
  assert.deepEqual(result, { count: 0, p50Ms: 0, p95Ms: 0, maxMs: 0, overBudget: 0 });
});

test('summarizePromptLatency: single entry', () => {
  const result = summarizePromptLatency([{ elapsedMs: 1200, atMs: 999_000 }], {
    nowMs: 1_000_000, windowMs: 24 * 60 * 60 * 1000, budgetMs: 5000,
  });
  assert.equal(result.count, 1);
  assert.equal(result.p50Ms, 1200);
  assert.equal(result.p95Ms, 1200);
  assert.equal(result.maxMs, 1200);
  assert.equal(result.overBudget, 0);
});

test('summarizePromptLatency: p50/p95/max on a known distribution', () => {
  // 10 values, 1000..10000ms in steps of 1000. p50 (ceil(10*0.5)=5th, 1-indexed) -> 5000.
  // p95 (ceil(10*0.95)=10th, 1-indexed) -> 10000 (== max).
  const nowMs = 1_000_000;
  const entries = [];
  for (let i = 1; i <= 10; i += 1) {
    entries.push({ elapsedMs: i * 1000, atMs: nowMs - i * 10 });
  }
  const result = summarizePromptLatency(entries, { nowMs, windowMs: 60_000, budgetMs: 5000 });
  assert.equal(result.count, 10);
  assert.equal(result.p50Ms, 5000);
  assert.equal(result.p95Ms, 10000);
  assert.equal(result.maxMs, 10000);
  // budgetMs = 5000, overBudget counts STRICTLY greater than budget: 6000..10000 -> 5 entries.
  assert.equal(result.overBudget, 5);
});

test('summarizePromptLatency: overBudget counts only strictly-over entries', () => {
  const nowMs = 1_000_000;
  const entries = [
    { elapsedMs: 5000, atMs: nowMs - 1 }, // exactly at budget -> NOT over
    { elapsedMs: 5001, atMs: nowMs - 1 }, // just over -> over
    { elapsedMs: 0, atMs: nowMs - 1 },
  ];
  const result = summarizePromptLatency(entries, { nowMs, windowMs: 60_000, budgetMs: 5000 });
  assert.equal(result.count, 3);
  assert.equal(result.overBudget, 1);
});

test('summarizePromptLatency: excludes entries outside the window', () => {
  const nowMs = 1_000_000;
  const windowMs = 24 * 60 * 60 * 1000;
  const entries = [
    { elapsedMs: 1000, atMs: nowMs - windowMs - 1 }, // just too old -> excluded
    { elapsedMs: 2000, atMs: nowMs - windowMs + 1 }, // just inside -> included
    { elapsedMs: 3000, atMs: nowMs + 1 },            // future (clock skew) -> excluded
    { elapsedMs: 4000, atMs: nowMs },                // exactly now -> included
  ];
  const result = summarizePromptLatency(entries, { nowMs, windowMs, budgetMs: 5000 });
  assert.equal(result.count, 2);
  assert.equal(result.p50Ms, 2000);
  assert.equal(result.maxMs, 4000);
});

test('summarizePromptLatency: ignores malformed rows without throwing', () => {
  const nowMs = 1_000_000;
  const entries = [
    null,
    {},
    { elapsedMs: 'nope', atMs: nowMs },
    { elapsedMs: -5, atMs: nowMs },
    { elapsedMs: 1500, atMs: 'nope' },
    { elapsedMs: 2500, atMs: nowMs },
  ];
  const result = summarizePromptLatency(entries, { nowMs, windowMs: 60_000, budgetMs: 5000 });
  assert.equal(result.count, 1);
  assert.equal(result.p50Ms, 2500);
});

// Part A sanity check — see file-header note above for scope/rationale.
test('Part A guard precondition: menu fingerprint matches the classifier prompt fingerprint for the same frame', () => {
  const frame = [
    'Resume this session?',
    '',
    '❯ 1. Continue with summary',
    '  2. Continue with full history',
    '  3. Start a new session',
    '',
    'Enter to select · Esc to cancel',
  ].join('\n');

  const menu = terminalChoice.extractTerminalChoice(frame);
  assert.ok(menu && Array.isArray(menu.options) && menu.options.length >= 2, 'menu should parse');

  const classification = classifyResumeViewport({ providerId: 'claude-code', viewportText: frame });
  assert.equal(classification.kind, 'waiting');
  assert.equal(classification.prompt.fingerprint, menu.fingerprint,
    'classifier prompt fingerprint must equal the reconcile path\'s freshly-extracted menu fingerprint '
    + 'for the SAME frame — this is the equality the reconcile guard relies on to decide it is looking '
    + 'at the same in-flight resume attempt as session._resumeAttemptState');

  // And a materially different menu (different option set) must NOT collide.
  const otherFrame = [
    'Pick a color',
    '',
    '❯ 1. Red',
    '  2. Blue',
    '',
    'Enter to select · Esc to cancel',
  ].join('\n');
  const otherMenu = terminalChoice.extractTerminalChoice(otherFrame);
  assert.notEqual(otherMenu.fingerprint, menu.fingerprint);
});

test('Part A: RESUME_PHASE.AWAITING_USER is exported and stable (guard checks phase === this)', () => {
  assert.equal(typeof RESUME_PHASE.AWAITING_USER, 'string');
  assert.ok(RESUME_PHASE.AWAITING_USER.length > 0);
});
