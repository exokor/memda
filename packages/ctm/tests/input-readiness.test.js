'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  INPUT_HOLD_PROMPT_BACKSTOP_MS,
  classifyTerminalInput,
  detectCodexStartupDialog,
  evaluateResumeGateInput,
  inputHoldBackstopMs,
  inputReadinessDecision,
  promptNavigationAllowed,
  resumeEtaMs,
  sanitizeForDraft,
  stripMouseAndControl,
  terminalFirstPromptInputMatches,
} = require('../lib/input-readiness');

test('terminal input classifier recognizes navigation, digits, mouse, paste, and text', () => {
  const x10 = '\x1b[Ma\x80\xff';
  const sgrPress = '\x1b[<65;42;10M';
  const sgrRelease = '\x1b[<65;42;10m';
  const paste = '\x1b[200~hello\nworld\x1b[201~';
  const result = classifyTerminalInput(`2\r${x10}${sgrPress}${sgrRelease}${paste}ok`);

  assert.deepEqual(result, {
    tokens: [
      { kind: 'digit', seq: '2' },
      { kind: 'nav', seq: '\r' },
      { kind: 'mouse', seq: x10 },
      { kind: 'mouse', seq: sgrPress },
      { kind: 'mouse', seq: sgrRelease },
      { kind: 'paste', seq: paste },
      { kind: 'text', seq: 'ok' },
    ],
    pending: '',
  });
});

test('terminal input classifier preserves torn escape sequences as pending', () => {
  assert.deepEqual(classifyTerminalInput('\x1b['), { tokens: [], pending: '\x1b[' });
  assert.deepEqual(classifyTerminalInput('\x1b[Mab'), { tokens: [], pending: '\x1b[Mab' });
  assert.deepEqual(classifyTerminalInput('\x1b[<65;42;'), { tokens: [], pending: '\x1b[<65;42;' });
  assert.deepEqual(classifyTerminalInput('\x1b[200~partial'), { tokens: [], pending: '\x1b[200~partial' });
});

test('prompt navigation accepts complete nav batches and advertised digits only', () => {
  assert.equal(INPUT_HOLD_PROMPT_BACKSTOP_MS, 2000);
  assert.equal(promptNavigationAllowed('2\r'), true);
  assert.equal(promptNavigationAllowed('\x1b[A\x1b[A\r'), true);
  assert.equal(promptNavigationAllowed('2\r', { digits: new Set(['1', '2', '3']) }), true);
  assert.equal(promptNavigationAllowed('4\r', { digits: new Set(['1', '2', '3']) }), false);
  assert.equal(promptNavigationAllowed('answer'), false);
  assert.equal(promptNavigationAllowed('\x1b['), false);
});

test('mouse and control stripping preserves draft-safe payload tokens', () => {
  const x10 = '\x1b[Ma!!';
  assert.deepEqual(stripMouseAndControl(`a${x10}\x03\x1b[A2\t`), {
    kept: 'a\x1b[A2\t',
    droppedMouse: 1,
    droppedControl: 1,
  });
});

test('incident replay decisions drop mouse, deliver menu answers, and hold text', () => {
  const mouse = '\x1b[Ma!!';
  for (let i = 0; i < 25; i += 1) {
    assert.deepEqual(evaluateResumeGateInput(mouse, { channel: 'prompt-navigation' }), {
      action: 'drop',
      data: '',
      droppedMouse: 1,
      droppedControl: 0,
    });
  }
  assert.equal(evaluateResumeGateInput('2', {
    channel: 'prompt-navigation', digits: new Set(['1', '2', '3']),
  }).action, 'deliver');
  assert.equal(evaluateResumeGateInput('2\r', {
    channel: 'prompt-navigation', digits: new Set(['1', '2', '3']),
  }).action, 'deliver');
  assert.deepEqual(evaluateResumeGateInput('twenty printable chars', {
    channel: 'prompt-navigation', digits: new Set(['1', '2', '3']),
  }), {
    action: 'hold',
    data: 'twenty printable chars',
    droppedMouse: 0,
    droppedControl: 0,
  });
  assert.deepEqual(evaluateResumeGateInput('twenty printable chars', {
    channel: 'prompt-terminal', digits: new Set(['1', '2', '3']),
  }), {
    action: 'deliver',
    data: 'twenty printable chars',
    droppedMouse: 0,
    droppedControl: 0,
  });
  assert.equal(evaluateResumeGateInput('loading text', { channel: 'blocked' }).action, 'hold');
});

test('terminal-first input requires the current awaiting-user prompt identity', () => {
  const attempt = {
    phase: 'awaiting_user',
    prompt: { promptKey: 'prompt-12', fingerprint: 'fingerprint-12' },
  };
  const message = {
    resumeTerminalFirst: true,
    resumeGeneration: 12,
    resumePromptKey: 'prompt-12',
    resumeFingerprint: 'fingerprint-12',
  };
  assert.equal(terminalFirstPromptInputMatches(attempt, 12, message), true);
  assert.equal(terminalFirstPromptInputMatches(attempt, 13, message), false);
  assert.equal(terminalFirstPromptInputMatches(attempt, 12, { ...message, resumeGeneration: 11 }), false);
  assert.equal(terminalFirstPromptInputMatches(attempt, 12, { ...message, resumePromptKey: 'old' }), false);
  assert.equal(terminalFirstPromptInputMatches(attempt, 12, { ...message, resumeFingerprint: 'old' }), false);
  assert.equal(terminalFirstPromptInputMatches(attempt, 12, { ...message, resumeTerminalFirst: false }), false);
  assert.equal(terminalFirstPromptInputMatches({ ...attempt, phase: 'loading' }, 12, message), false);
});

test('draft sanitizer removes terminal controls without cutting printable text', () => {
  assert.equal(
    sanitizeForDraft('before\x1b[31mred\x1b[0m\x1b]52;c;secret\x07\x1bPpayload\x1b\\after\x03\tend'),
    'beforeredafter\tend',
  );
  assert.equal(sanitizeForDraft('\x1b[Ma!!\x1b[<65;42;10M'), '');

  let seed = 0x9e3779b9;
  for (let sample = 0; sample < 500; sample += 1) {
    let input = '';
    for (let i = 0; i < 64; i += 1) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      input += String.fromCharCode(seed & 0xff);
    }
    const output = sanitizeForDraft(input);
    assert.equal(output.includes('\x1b'), false);
    assert.equal(/[\x00-\x08\x0a-\x1f]/.test(output), false);
  }
});

test('resume ETA is size-scaled, integer, and bounded', () => {
  assert.equal(resumeEtaMs(0), 1500);
  assert.equal(resumeEtaMs(1024 ** 3), 22000);
  assert.equal(resumeEtaMs(10 * 1024 ** 3), 180000);
  assert.equal(resumeEtaMs(0.5 * 1024 ** 3), 11000);
});

test('input hold backstop is at least 30 seconds and otherwise twice ETA', () => {
  assert.equal(inputHoldBackstopMs(1500), 30000);
  assert.equal(inputHoldBackstopMs(22000), 44000);
});

test('codex startup dialogs recognize captured trust and update screen signatures', () => {
  assert.deepEqual(
    detectCodexStartupDialog('Do you trust the contents of this directory?'),
    { kind: 'trust' },
  );
  assert.deepEqual(
    detectCodexStartupDialog('Update now with brew upgrade codex\nSkip until next version'),
    { kind: 'update' },
  );
  assert.deepEqual(detectCodexStartupDialog('> ready\n  gpt-5.6 - ~/repo'), { kind: null });
});

test('startup dialog always blocks input, even after live composer evidence', () => {
  assert.deepEqual(inputReadinessDecision({
    phase: 'streaming',
    liveComposerSeenAt: 8000,
    dialogKind: 'trust',
  }), {
    inputReady: false,
    reason: 'dialog-blocked',
    holdInput: true,
  });
});

test('surface-ready input admission is optimistic when live composer evidence is absent', () => {
  assert.deepEqual(inputReadinessDecision({
    phase: 'streaming',
    liveComposerSeenAt: null,
    dialogKind: null,
  }), {
    inputReady: true,
    reason: 'optimistic-surface-ready',
    holdInput: false,
  });
});

test('live composer admission is immediately ready', () => {
  assert.deepEqual(inputReadinessDecision({
    phase: 'streaming',
    liveComposerSeenAt: 900,
    dialogKind: null,
  }), {
    inputReady: true,
    reason: 'live-composer',
    holdInput: false,
  });
  assert.deepEqual(inputReadinessDecision({
    phase: 'streaming',
    liveComposerSeenAt: 4900,
    dialogKind: null,
  }), {
    inputReady: true,
    reason: 'live-composer',
    holdInput: false,
  });
});

test('surface without composer uses the optimistic rendered-frame path', () => {
  assert.deepEqual(inputReadinessDecision({
    phase: 'streaming',
    liveComposerSeenAt: null,
    dialogKind: null,
  }), {
    inputReady: true,
    reason: 'optimistic-surface-ready',
    holdInput: false,
  });
});

test('non-surface phases remain blocked', () => {
  assert.deepEqual(inputReadinessDecision({
    phase: 'loading',
    liveComposerSeenAt: null,
    dialogKind: null,
  }), {
    inputReady: false,
    reason: 'surface-not-ready',
    holdInput: true,
  });
});

// The
// hook-consent menu is a startup dialog with its OWN kind, so callers can hold input on it without
// the workspace/update preemption path erasing its parsed options.
const CODEX_HOOK_REVIEW = [
  'Hooks need review',
  '1 hook is new or changed.',
  'Hooks can run outside the sandbox after you trust them.',
  '',
  '\u276f 1. Review hooks',
  '  2. Trust all and continue',
  "  3. Continue without trusting (hooks won't run)",
  '',
  'enter confirm \u00b7 esc skip',
].join('\n');

test('codex hook-consent menu is its own startup dialog kind', () => {
  assert.deepEqual(detectCodexStartupDialog(CODEX_HOOK_REVIEW), { kind: 'hooks' });
  // A raw ANSI tail paints the same rows; the recognizer must not depend on the caller pre-stripping.
  assert.deepEqual(detectCodexStartupDialog(
    '\x1b[?2026h\x1b[1;1HHooks need review\x1b[2;1H1 hook is new or changed.'
    + '\x1b[4;1H\u276f 1. Review hooks\x1b[5;1H  2. Trust all and continue'
    + "\x1b[6;1H  3. Continue without trusting (hooks won't run)"
    + '\x1b[8;1Henter confirm \u00b7 esc skip\x1b[?2026l',
  ), { kind: 'hooks' });
  // Prose that merely mentions the title, and a partial menu, are not dialogs.
  assert.deepEqual(detectCodexStartupDialog(
    'startup: "Hooks need review" was skipped for this session',
  ), { kind: null });
  assert.deepEqual(detectCodexStartupDialog(
    CODEX_HOOK_REVIEW.replace("  3. Continue without trusting (hooks won't run)\n", ''),
  ), { kind: null });
  // A LIVE menu is recognized FIRST: older trust/update prose still on screen above it (or echoed
  // by the agent) must not reclassify the current consent screen as that dialog — the preemption
  // path for those kinds discards the menu's options.
  for (const banner of [
    'Do you trust the contents of this directory?',
    'Update now with brew upgrade codex\nSkip until next version',
  ]) {
    assert.deepEqual(detectCodexStartupDialog(`${banner}\n\n${CODEX_HOOK_REVIEW}`), { kind: 'hooks' });
  }
  // The pre-existing kinds are untouched (and still win when no live menu is present).
  assert.deepEqual(detectCodexStartupDialog('Do you trust the contents of this directory?'), { kind: 'trust' });
  assert.deepEqual(detectCodexStartupDialog('Update now with brew upgrade codex\nSkip until next version'), { kind: 'update' });
});

test('a hooks dialog holds input even after live composer evidence', () => {
  assert.deepEqual(inputReadinessDecision({
    phase: 'streaming',
    liveComposerSeenAt: 8000,
    dialogKind: 'hooks',
  }), {
    inputReady: false,
    reason: 'dialog-blocked',
    holdInput: true,
  });
});
