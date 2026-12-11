'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const pi = require('../lib/prompt-intent');
const server = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');

const P = 'claude-code';

// A SYNTHETIC Claude AskUserQuestion frame (non-yes/no options) — borderline shape that a
// looser parser could read as an approval. The backstop should see it as ambiguous.
const ASKUSERQUESTION = [
  ' ☐ Example scope option', '',
  'How broadly should the example agent proceed?', '',
  '❯ 1. Example option one (recommended)',
  '  2. Example option two',
  '  3. Example option three',
  '  4. Example option four', '',
  'Enter to select · ↑/↓ to navigate · Esc to cancel',
].join('\n');

// A genuine yes/no approval — NOT ambiguous (both detectors agree it's an approval).
const YESNO_APPROVAL = [
  'Bash command', "rm -rf ./dist", '',
  'Do you want to proceed?',
  '❯ 1. Yes',
  '  2. No, and tell Claude what to do differently',
  'Press enter to confirm',
].join('\n');

// Prose that merely discusses an approval — no live widget. NOT ambiguous.
const PROSE = [
  'I considered whether to run the migration but decided to ask first.',
  'The command would be: psql -f migrate.sql',
].join('\n');

// Regression: a Bash approval whose command carries QUOTED prose and is followed by
// Claude's dimmed description line. The glued description + a quoted fragment made the
// title read as prose -> low-confidence-parse -> AI backstop -> misclassified 'choice'
// -> never auto-approved, and the flickering frame re-classified forever. This frame
// must be CONFIDENT (not ambiguous).
const BASH_QUOTED_WITH_DESCRIPTION = [
  'Bash command', '',
  '  grep -n "fix the alignment" ~/logs/crash.log | tail -30',
  '  Find the prompt in Memda crash.log', '',
  'Do you want to proceed?',
  '❯ 1. Yes',
  '  2. Yes, allow reading from logs/ from this project',
  '  3. No', '',
  'Esc to cancel · Tab to amend · ctrl+e to explain',
].join('\n');

// Regression: a Codex shell approval whose command is env-prefixed AND abs-path
// (`NODE_PATH=… /opt/.../bin/node --test …`). The head `NODE_PATH=…` (the `=`) and
// the abs path (`/opt/...`) both failed _COMMAND_HEAD_RE → false low-confidence-parse
// → AI backstop → deferred/missed instead of deterministically auto-approving via the
// Bash(node:*) rule. This frame must be CONFIDENT (not ambiguous).
const CODEX_ENVPREFIX_NODE = [
  'Would you like to run the following command?', '',
  'Reason: Allow the Memda HTTP server test to bind a localhost test port for verification.', '',
  '$ NODE_PATH=packages/ctm/node_modules /usr/local/bin/node --test packages/agent/tests/server.test.js', '',
  '1. Yes, proceed (y)',
  "2. Yes, and don't ask again (p)",
  '3. No, and tell Codex what to do differently (esc)', '',
  'Press enter to confirm or esc to cancel',
].join('\n');

describe('assessAmbiguity', () => {
  test('a non-yes/no AskUserQuestion is flagged ambiguous (approval<->choice tie)', () => {
    const r = pi.assessAmbiguity({ providerId: P, viewportText: ASKUSERQUESTION });
    assert.equal(r.ambiguous, true);
    assert.ok(r.reasons.length >= 1, 'has at least one reason');
  });

  test('a clean yes/no approval is NOT ambiguous', () => {
    const r = pi.assessAmbiguity({ providerId: P, viewportText: YESNO_APPROVAL });
    assert.equal(r.ambiguous, false, 'reasons: ' + r.reasons.join(','));
  });

  test('plain prose is NOT ambiguous', () => {
    const r = pi.assessAmbiguity({ providerId: P, viewportText: PROSE });
    assert.equal(r.ambiguous, false);
  });

  test('empty input is NOT ambiguous', () => {
    assert.equal(pi.assessAmbiguity({ providerId: P, viewportText: '' }).ambiguous, false);
  });

  test('a Bash approval with quoted prose + description line is NOT ambiguous (regression)', () => {
    const r = pi.assessAmbiguity({ providerId: P, viewportText: BASH_QUOTED_WITH_DESCRIPTION });
    assert.equal(r.ambiguous, false, 'reasons: ' + r.reasons.join(','));
  });

  test('a Codex env-prefixed abs-path node approval is NOT ambiguous (regression)', () => {
    const r = pi.assessAmbiguity({ providerId: 'codex', viewportText: CODEX_ENVPREFIX_NODE });
    assert.equal(r.ambiguous, false, 'reasons: ' + r.reasons.join(','));
  });
});

describe('frameFingerprint', () => {
  test('is stable for the same frame and differs across frames', () => {
    assert.equal(pi.frameFingerprint(ASKUSERQUESTION), pi.frameFingerprint(ASKUSERQUESTION));
    assert.notEqual(pi.frameFingerprint(ASKUSERQUESTION), pi.frameFingerprint(YESNO_APPROVAL));
    assert.match(pi.frameFingerprint(ASKUSERQUESTION), /^intent:[0-9a-f]{8}$/);
  });
});

describe('_titleLooksLikeCommand', () => {
  test('true for a real command, false for scraped prose', () => {
    assert.equal(pi._titleLooksLikeCommand('node -e \'x\''), true);
    assert.equal(pi._titleLooksLikeCommand('git commit -m x'), true);
    assert.equal(pi._titleLooksLikeCommand('mv/touch/git etc., but the permission allow-list'), false);
    assert.equal(pi._titleLooksLikeCommand(''), false);
  });

  test('quoted prose inside a command does not read as prose', () => {
    assert.equal(pi._titleLooksLikeCommand('grep -n "fix the alignment" ~/logs/crash.log | tail -30'), true);
    assert.equal(pi._titleLooksLikeCommand("git commit -m 'update the build and docs'"), true);
  });

  test('unquoted prose still reads as prose', () => {
    assert.equal(pi._titleLooksLikeCommand('Find the prompt in Memda crash.log'), false);
  });

  test('env-prefixed / abs-path heads read as commands (head is normalized)', () => {
    // env-prefix (the `=` head) — the codex node "just missed it" bug
    assert.equal(pi._titleLooksLikeCommand('NODE_PATH=packages/ctm/node_modules /usr/local/bin/node --test packages/agent/tests/server.test.js'), true);
    // abs-path exec (leading `/`)
    assert.equal(pi._titleLooksLikeCommand('/usr/local/bin/node x.js'), true);
    // multiple env assignments
    assert.equal(pi._titleLooksLikeCommand('FOO=1 BAR=2 node y.js'), true);
    // env-prefix must NOT rescue actual prose (head after env-strip is still prose)
    assert.equal(pi._titleLooksLikeCommand('FOO=1 but the permission allow-list'), false);
  });
});

describe('createIntentVerdictCache', () => {
  test('holds multiple fingerprints per session — alternating frame variants settle', () => {
    const c = pi.createIntentVerdictCache(4);
    c.set('s1', 'fpA', { fp: 'fpA', intent: 'choice' });
    c.set('s1', 'fpB', { fp: 'fpB', intent: 'choice' });
    assert.equal(c.get('s1', 'fpA').intent, 'choice');
    assert.equal(c.get('s1', 'fpB').intent, 'choice');
    assert.equal(c.get('s1', 'fpC'), null);
  });

  test('evicts the oldest entry beyond the cap', () => {
    const c = pi.createIntentVerdictCache(2);
    c.set('s1', 'fpA', { fp: 'fpA', intent: 'approval' });
    c.set('s1', 'fpB', { fp: 'fpB', intent: 'choice' });
    c.set('s1', 'fpC', { fp: 'fpC', intent: 'none' });
    assert.equal(c.get('s1', 'fpA'), null, 'oldest evicted');
    assert.ok(c.get('s1', 'fpB') && c.get('s1', 'fpC'));
    c.set('s1', 'fpB', { fp: 'fpB', intent: 'approval' }); // re-set refreshes recency
    c.set('s1', 'fpD', { fp: 'fpD', intent: 'choice' });
    assert.equal(c.get('s1', 'fpC'), null, 'fpC was oldest after fpB refresh');
    assert.equal(c.get('s1', 'fpB').intent, 'approval');
  });

  test('deleteSession clears only that session', () => {
    const c = pi.createIntentVerdictCache(4);
    c.set('s1', 'fpA', { fp: 'fpA', intent: 'choice' });
    c.set('s2', 'fpA', { fp: 'fpA', intent: 'approval' });
    c.deleteSession('s1');
    assert.equal(c.get('s1', 'fpA'), null);
    assert.equal(c.get('s2', 'fpA').intent, 'approval');
  });
});

describe('classifyPromptIntent (stubbed callModel)', () => {
  const frame = ASKUSERQUESTION;
  test('returns the model intent when JSON is valid', async () => {
    const callModel = async () => ({ text: '{"intent":"choice","reason":"asking the user to pick"}' });
    const r = await pi.classifyPromptIntent(frame, {}, { callModel });
    assert.equal(r.intent, 'choice');
  });
  test('a bad intent value -> unknown (caller falls back to structural)', async () => {
    const callModel = async () => ({ text: '{"intent":"banana"}' });
    const r = await pi.classifyPromptIntent(frame, {}, { callModel });
    assert.equal(r.intent, 'unknown');
  });
  test('non-JSON response -> unknown', async () => {
    const callModel = async () => ({ text: 'I think this is a choice menu.' });
    const r = await pi.classifyPromptIntent(frame, {}, { callModel });
    assert.equal(r.intent, 'unknown');
  });
  test('callModel throwing -> unknown with error', async () => {
    const callModel = async () => { throw new Error('no provider'); };
    const r = await pi.classifyPromptIntent(frame, {}, { callModel });
    assert.equal(r.intent, 'unknown');
    assert.match(r.error, /no provider/);
  });

  test('the system prompt teaches the all-yes/no-variant permission menu rule', async () => {
    let sys = '';
    const callModel = async (prompt, opts) => { sys = opts.system; return { text: '{"intent":"approval","reason":"r"}' }; };
    await pi.classifyPromptIntent(BASH_QUOTED_WITH_DESCRIPTION, {}, { callModel });
    assert.match(sys, /ALL yes\/no variants/);
    assert.match(sys, /widens the grant/);
  });
});

describe('resolveIntentDecision (pure hold logic)', () => {
  const fp = 'intent:abcd1234';
  test('cached AI verdict for this frame -> use it', () => {
    const d = pi.resolveIntentDecision({ cachedFp: fp, cachedIntent: 'choice', fp, now: 100, holdMs: 6000 });
    assert.deepEqual(d, { action: 'use', intent: 'choice' });
  });
  test('cached fallback (intent null) for this frame -> fallback to structural', () => {
    const d = pi.resolveIntentDecision({ cachedFp: fp, cachedIntent: null, fp, now: 100, holdMs: 6000 });
    assert.deepEqual(d, { action: 'fallback' });
  });
  test('no cache, no pending -> start (and hold), with a deadline', () => {
    const d = pi.resolveIntentDecision({ fp, now: 100, holdMs: 6000 });
    assert.equal(d.action, 'start');
    assert.equal(d.deadline, 6100);
  });
  test('pending this frame, before deadline -> hold', () => {
    const d = pi.resolveIntentDecision({ pendingFp: fp, pendingDeadline: 6100, fp, now: 200, holdMs: 6000 });
    assert.deepEqual(d, { action: 'hold' });
  });
  test('pending this frame, past deadline -> fallback', () => {
    const d = pi.resolveIntentDecision({ pendingFp: fp, pendingDeadline: 6100, fp, now: 7000, holdMs: 6000 });
    assert.deepEqual(d, { action: 'fallback' });
  });
});

describe('assessAmbiguity: question menus are not ambiguous', () => {
  // A live menu always draws a key-hint footer; this one is not
  // the AskUserQuestion footer, so the approval<->choice tie stays ambiguous.
  test('a numbered menu with a question, non-yes/no first option, no strip and no question-flow footer is still ambiguous', () => {
    const text = ['Which approach should I take?', '', '❯ 1. Rewrite it', '  2. Patch it', '  3. Leave it', '', 'Esc to cancel'].join('\n');
    const r = pi.assessAmbiguity({ providerId: 'claude', viewportText: text });
    assert.equal(r.ambiguous, true);
    assert.ok(r.reasons.includes('nonyesno-menu-with-approval-question'));
  });
});

// ---- folded from question-wait-raise.test.js: a question menu raises waiting:choice without the model call.
// Wiring is asserted at source level (the end-to-end timing is measured live, not here).
describe('question wait raise', () => {
  test('a pending hold past its deadline resolves to fallback (the deadline path)', () => {
    const d = pi.resolveIntentDecision({ pendingFp: 'f', pendingDeadline: 1000, fp: 'f', now: 1000, holdMs: 6000 });
    assert.deepEqual(d, { action: 'fallback' });
    assert.deepEqual(pi.resolveIntentDecision({ pendingFp: 'f', pendingDeadline: 1000, fp: 'f', now: 5000, holdMs: 6000 }), { action: 'fallback' });
  });

  test('server arms an intent-deadline re-entry when classification starts', () => {
    const start = server.indexOf('function _startPromptIntentClassification');
    const body = server.slice(start, server.indexOf('function _resolvePromptIntent', start));
    assert.match(body, /scheduleWaitEvaluation\(.*'intent-deadline'/);
    const timerLine = body.split('\n').find((l) => l.includes('deadlineTimer = setTimeout'));
    assert.ok(timerLine, 'timer line present');
    assert.ok(!timerLine.includes('reconcileSessionWaitState('), 'timer goes through the scheduler');
    assert.match(body, /PROMPT_INTENT_HOLD_MS \+ 50/);
    assert.match(body, /\.unref\(\)/);
  });

  test('the quiet-session skip never applies to a pending hold or a scheduled evaluation', () => {
    const line = server.split('\n').find((l) => l.includes('sinceOutput > RECONCILE_STALE_IDLE_MS'));
    assert.ok(line, 'skip line present');
    assert.match(line, /_promptIntentPending\.has\(sessionId\)/);
    assert.match(line, /!opts\?\.reason/);
  });
});
