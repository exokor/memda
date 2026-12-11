'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Terminal } = require('@xterm/headless');
const { classifyResumeViewport } = require('../lib/resume-viewport-classifier');

const RESUME_MENU = [
  'This session is 6d old and 113.2k tokens.',
  'Resuming the full session will consume a substantial portion of your usage limits.',
  '\u276f 1. Resume from summary (recommended)',
  '  2. Resume full session as-is',
  "  3. Don't ask me again",
  'Enter to confirm \u00b7 Esc to cancel',
].join('\n');

const CODEX_NETWORK_APPROVAL = [
  'Do you want to approve network access to "blocked-egress.example.invalid"?',
  '',
  'Thread: Agent (0123abcd)',
  'Environment: local',
  'Reason: host is not in the allowed_domains',
  '',
  '1. Yes, just this once (y)',
  '2. Yes, and allow this host for this conversation (a)',
  '3. Yes, and allow this host in the future (p)',
  '4. No, and tell Codex what to do differently (esc)',
  'Press enter to confirm or esc to cancel or o to open thread',
].join('\n');

test('line-oriented Claude resume menu is a structured waiting viewport', () => {
  const result = classifyResumeViewport({
    providerId: 'claude-code',
    viewportText: RESUME_MENU,
  });

  assert.equal(result.kind, 'waiting');
  assert.equal(result.reason, 'choice');
  assert.equal(result.prompt.kind, 'choice');
  assert.equal(result.prompt.canSelectStructurally, true);
  assert.ok(result.prompt.fingerprint);
  assert.deepEqual(result.prompt.options, [
    { value: '1', label: 'Resume from summary (recommended)', selected: true },
    { value: '2', label: 'Resume full session as-is', selected: false },
    { value: '3', label: "Don't ask me again", selected: false },
  ]);
  assert.equal(result.prompt.title, 'Resume this session');
  assert.equal(result.evidence.hasRenderedFrameHint, false);
});

test('Claude idle composer is ready even without a raw redraw signature', () => {
  const result = classifyResumeViewport({
    providerId: 'claude-code',
    viewportText: '> \n? for shortcuts',
  });
  assert.equal(result.kind, 'ready');
  assert.equal(result.prompt, null);
  assert.ok(result.evidence.fingerprint);
});

test('seed-only codex viewport never classifies ready until live bytes exist', () => {
  const viewport = [
    '> ',
    'gpt-5.6-sol xhigh - ~/ws/project',
  ].join('\n');
  const seeded = classifyResumeViewport({
    providerId: 'codex',
    viewportText: viewport,
    seedProvenance: 'seed-only',
  });
  assert.notEqual(seeded.kind, 'ready');

  const live = classifyResumeViewport({
    providerId: 'codex',
    viewportText: viewport,
    seedProvenance: 'live',
  });
  assert.equal(live.kind, 'ready');
});

test('Claude active generation remains loading', () => {
  const result = classifyResumeViewport({
    providerId: 'claude-code',
    viewportText: [
      '* Restoring context... (12s)',
      '> ',
      'auto mode on - esc to interrupt',
    ].join('\n'),
  });
  assert.equal(result.kind, 'busy');
  assert.equal(result.prompt, null);
});

test('unrecognized startup output remains loading with bounded evidence', () => {
  const result = classifyResumeViewport({
    providerId: 'claude-code',
    viewportText: 'Checking managed policy settings before launch',
  });
  assert.equal(result.kind, 'unknown');
  assert.equal(result.prompt, null);
  assert.equal(result.evidence.sample, 'Checking managed policy settings before launch');
});

test('a detected but unparseable prompt is exposed as safe terminal fallback', () => {
  const detector = {
    detectWaitingInput: () => ({ reason: 'input' }),
    detectReadyComposer: () => false,
    detectActivelyGenerating: () => false,
    isRenderedFrameChunk: () => false,
  };
  const result = classifyResumeViewport({
    providerId: 'custom-agent',
    viewportText: 'Please type a recovery code:',
    detector,
  });
  assert.equal(result.kind, 'waiting');
  assert.equal(result.prompt.kind, 'input');
  assert.equal(result.prompt.canSelectStructurally, false);
  assert.deepEqual(result.prompt.options, []);
  assert.ok(result.prompt.fingerprint);
});

test('a provider without semantic readiness retains its accepted-frame fallback', () => {
  const result = classifyResumeViewport({
    providerId: 'legacy-provider',
    viewportText: 'provider frame',
    detector: {
      detectWaitingInput: () => null,
      detectActivelyGenerating: () => false,
      isRenderedFrameChunk: () => true,
    },
  });
  assert.equal(result.kind, 'ready');
  assert.equal(result.reason, 'rendered-frame-fallback');
});

function terminalViewport(term) {
  const buffer = term.buffer.active;
  const lines = [];
  for (let row = 0; row < buffer.length; row += 1) {
    lines.push(buffer.getLine(row)?.translateToString(true) || '');
  }
  return lines.join('\n');
}

function writeTerminal(term, data) {
  return new Promise((resolve) => term.write(data, resolve));
}

test('splitting the resume menu ANSI stream at every byte boundary preserves classification', async () => {
  const stream = Buffer.from([
    '\x1b[?2026h\x1b[1;1H\x1b[2J',
    'This session is 6d old and 113.2k tokens.\r\n',
    '\r\n',
    '\u276f 1. Resume from summary (recommended)\r\n',
    '  2. Resume full session as-is\r\n',
    "  3. Don't ask me again\r\n",
    '\r\nEnter to confirm \u00b7 Esc to cancel',
    '\x1b[?2026l',
  ].join(''), 'utf8');
  let expected = null;

  for (let split = 0; split <= stream.length; split += 1) {
    const term = new Terminal({ cols: 120, rows: 30, scrollback: 0, allowProposedApi: true });
    await writeTerminal(term, stream.subarray(0, split));
    await writeTerminal(term, stream.subarray(split));
    const result = classifyResumeViewport({
      providerId: 'claude-code',
      viewportText: terminalViewport(term),
    });
    const projection = {
      kind: result.kind,
      reason: result.reason,
      title: result.prompt?.title,
      options: result.prompt?.options,
      fingerprint: result.prompt?.fingerprint,
    };
    if (!expected) expected = projection;
    assert.deepEqual(projection, expected, `classification changed at byte split ${split}`);
    term.dispose();
  }

  assert.equal(expected.kind, 'waiting');
  assert.equal(expected.options.length, 3);
});

// Regression for the title bug: neither scrollback nor adjacent provider prose may
// become product UI. The recognized menu owns one canonical title.
test('prompt title ignores scrollback and adjacent prose', () => {
  const withScrollback = [
    "12 -test('session surface state machine renders the example capabilities', () => {",
    'Ran 4 shell commands',
    'Done — committed as 0123abcd.',
    '✳ Cooked for 2m 29s',
    '',
    'This session is 20h 0m old and 100.0k tokens.',
    '',
    'Resuming the full session will consume a substantial portion of your usage limits.',
    '',
    '❯ 1. Resume from summary (recommended)',
    '  2. Resume full session as-is',
    "  3. Don't ask me again",
    '',
    'Enter to confirm · Esc to cancel',
  ].join('\n');

  const result = classifyResumeViewport({
    providerId: 'claude-code',
    viewportText: withScrollback,
  });

  assert.equal(result.kind, 'waiting');
  assert.equal(result.prompt.canSelectStructurally, true);
  assert.equal(result.prompt.title, 'Resume this session');

  // A missing blank boundary must not let the walk wander unboundedly into scrollback: the
  // block is capped near the menu, so the title still comes from lines adjacent to the options.
  const noBoundary = [
    'line A of old output', 'line B of old output', 'line C of old output',
    'line D of old output', 'line E of old output',
    'This session is 2d old and 90k tokens.',
    'Resuming the full session will consume a substantial portion of your usage limits.',
    '❯ 1. Resume from summary (recommended)',
    '  2. Resume full session as-is',
    '',
    'Enter to confirm · Esc to cancel',
  ].join('\n');
  const capped = classifyResumeViewport({ providerId: 'claude-code', viewportText: noBoundary });
  assert.equal(capped.kind, 'waiting');
  assert.equal(capped.prompt.title, 'Resume this session');
});

// The classifier already refuses a false READY verdict built from content CTM itself
// seeded into the mirror (see the 'seed-only codex viewport' test above). The WAITING branch used
// to run first and be completely seed-blind, so CTM's own recomputed history could raise a real
// BLOCKING_PROMPT off content the live agent never actually painted. The tests below cover that.
test('a seed-only menu must never raise a waiting/blocking prompt', () => {
  const result = classifyResumeViewport({
    providerId: 'claude-code',
    viewportText: RESUME_MENU,
    seedProvenance: 'seed-only',
  });
  assert.notEqual(result.kind, 'waiting');
});

test('seed-only provider approval is exposed only as a revalidation candidate', () => {
  const result = classifyResumeViewport({
    providerId: 'codex',
    viewportText: CODEX_NETWORK_APPROVAL,
    seedProvenance: 'seed-only',
  });

  assert.equal(result.kind, 'unknown');
  assert.equal(result.reason, 'seed-only-prompt-candidate');
  assert.equal(result.prompt, null);
  assert.equal(result.candidate.authority, 'candidate_only');
  assert.equal(result.candidate.kind, 'approval');
  assert.ok(result.candidate.fingerprint);
  assert.ok(Array.isArray(result.candidate.options));
});

test('the SAME menu with live provenance still raises the prompt (guard is not over-broad)', () => {
  const result = classifyResumeViewport({
    providerId: 'claude-code',
    viewportText: RESUME_MENU,
    seedProvenance: 'live',
  });
  assert.equal(result.kind, 'waiting');
  assert.ok(result.prompt);
  assert.equal(result.prompt.canSelectStructurally, true);
});

test('unknown provenance (the default, for callers that cannot report it) still detects waiting', () => {
  const result = classifyResumeViewport({
    providerId: 'claude-code',
    viewportText: RESUME_MENU,
    seedProvenance: 'unknown',
  });
  assert.equal(result.kind, 'waiting');
  assert.ok(result.prompt);

  // Confirms the default parameter value (no seedProvenance passed at all) behaves identically.
  const withoutParam = classifyResumeViewport({ providerId: 'claude-code', viewportText: RESUME_MENU });
  assert.equal(withoutParam.kind, 'waiting');
});

// The production stuck card was captioned with a line of the agent's own output because
// promptTitle's blank-line skip was unbounded. The tests below (one is the existing "prompt
// title ignores scrollback" test above, which must remain unchanged and passing).
test('agent prose + >=2 blank lines + resume menu yields the canonical title, not the prose', () => {
  const incidentShape = [
    "What the example notes say (read-only):",
    '',
    '',
    '❯ 1. Resume from summary (recommended)',
    '  2. Resume full session as-is',
    "  3. Don't ask me again",
    'Enter to confirm · Esc to cancel',
  ].join('\n');
  const result = classifyResumeViewport({ providerId: 'claude-code', viewportText: incidentShape });
  assert.equal(result.kind, 'waiting');
  assert.equal(result.prompt.title, 'Resume this session');
  assert.notEqual(result.prompt.title, "What the example notes say (read-only):");
});

test('the resume-summary menu titles identically regardless of preceding content', () => {
  // Each screen carries the live dialog footer (the live-choice rule).
  const fixtures = [
    [
      'Ran 4 shell commands',
      'Done — committed as 0123abcd.',
      '',
      '',
      '❯ 1. Resume from summary (recommended)',
      '  2. Resume full session as-is',
      "  3. Don't ask me again",
      '',
      'Enter to confirm · Esc to cancel',
    ].join('\n'),
    [
      'Unrelated diagnostic output from a prior turn.',
      'More unrelated prose that is not a question at all.',
      '',
      '',
      '❯ 1. Resume from summary (recommended)',
      '  2. Resume full session as-is',
      "  3. Don't ask me again",
      '',
      'Enter to confirm · Esc to cancel',
    ].join('\n'),
    [
      'What the example notes say (read-only):',
      '- one thing',
      '- another thing',
      '',
      '',
      '',
      '❯ 1. Resume from summary (recommended)',
      '  2. Resume full session as-is',
      "  3. Don't ask me again",
      '',
      'Enter to confirm · Esc to cancel',
    ].join('\n'),
  ];
  const titles = fixtures.map((text) => classifyResumeViewport({
    providerId: 'claude-code',
    viewportText: text,
  }).prompt.title);
  assert.deepEqual(titles, ['Resume this session', 'Resume this session', 'Resume this session']);
});

// A captured shape: the echoed `❯ 2. Implement here: …` plus a
// transcript 1./2./3. list latched a false choice as soon as the composer held text (or the
// dim placeholder hint), because only a BARE composer marked the anchor stale.
function incidentScreen(composerRow) {
  return [
    '  1. Stop here — hand to the example agent',
    '  2. Implement here: one focused agent per example unit, the lead reviews each diff',
    '  3. Implement a subset (name the example units)',
    '',
    '✻ Churned for 12m 30s · done 12:10 PM',
    '',
    '❯ 2. Implement here: one focused agent per example unit, the lead reviews each diff. please continue',
    '',
    '  Ran 1 shell command',
    '  ⎿  Interrupted · What should Claude do instead?',
    '',
    composerRow,
    '',
    '⏵⏵ auto mode on (shift+tab to cycle)',
  ].join('\n');
}

test('a Claude composer row with text or a placeholder hint is still the composer (not a live choice)', () => {
  for (const providerId of ['claude', 'claude-code']) {
    for (const composerRow of ['❯ continue', '❯ ', '❯ Try "fix the failing test"']) {
      const result = classifyResumeViewport({
        providerId,
        viewportText: incidentScreen(composerRow),
        seedProvenance: 'live',
      });
      assert.equal(result.kind, 'ready', `${providerId} / ${JSON.stringify(composerRow)}`);
    }
  }
});

test('a real highlighted menu with no composer below stays waiting after the composer-row widening', () => {
  const result = classifyResumeViewport({
    providerId: 'claude-code',
    viewportText: RESUME_MENU,
    seedProvenance: 'live',
  });
  assert.equal(result.kind, 'waiting');
});

// ─── hook-consent menu ─
// The menu is a first-class waiting prompt with its own title, options and
// fingerprint; its model footer chrome cannot unlock input; seed-only content can never raise it.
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

const CODEX_HOOK_REVIEW_WITH_MODEL_CHROME = `${CODEX_HOOK_REVIEW}\ngpt-5.6-sol xhigh \u00b7 ~/ws/project`;

test('a live codex hook menu is a waiting prompt that keeps its options', () => {
  const result = classifyResumeViewport({
    providerId: 'codex',
    viewportText: CODEX_HOOK_REVIEW,
    seedProvenance: 'live',
  });
  assert.equal(result.kind, 'waiting');
  assert.equal(result.reason, 'choice');
  assert.equal(result.prompt.kind, 'hook-trust');
  assert.equal(result.prompt.title, 'Codex hooks need review');
  assert.equal(result.prompt.safeAutoAnswer, '', 'no automatic answer is attached');
  assert.equal(result.prompt.canSelectStructurally, true);
  assert.deepEqual(result.prompt.options, [
    { value: '1', label: 'Review hooks', selected: true },
    { value: '2', label: 'Trust all and continue', selected: false },
    { value: '3', label: "Continue without trusting (hooks won't run)", selected: false },
  ]);
  // The fingerprint is the MENU's (stable option-set hash), not a startup-preemption hash: the
  // phone/web card has to keep addressing the same menu while the user navigates it.
  const again = classifyResumeViewport({
    providerId: 'codex',
    viewportText: CODEX_HOOK_REVIEW,
    seedProvenance: 'live',
  });
  assert.equal(again.prompt.fingerprint, result.prompt.fingerprint);
  assert.match(result.prompt.fingerprint, /^[0-9a-f]{8}$/);
  assert.equal(/^startup-/.test(result.prompt.fingerprint), false,
    'not a startup-preemption fingerprint: the menu keeps its own identity');
});

test('the canonical title survives unrelated prose above the menu', () => {
  const withScrollback = [
    'Ran 4 shell commands',
    'Done \u2014 committed as 0123abcd.',
    '',
    '',
    CODEX_HOOK_REVIEW,
  ].join('\n');
  const result = classifyResumeViewport({
    providerId: 'codex',
    viewportText: withScrollback,
    seedProvenance: 'live',
  });
  assert.equal(result.kind, 'waiting');
  assert.equal(result.prompt.title, 'Codex hooks need review');
  assert.notEqual(result.prompt.title, 'Ran 4 shell commands');
});

test('a codex hook menu with model footer chrome is never a ready composer', () => {
  // The highlighted row (`\u276f 1. Review hooks`) matches the composer prompt shape and the model
  // footer below it matches the composer footer shape, so this frame is exactly the pair a
  // "turn finished" verdict is built from. It must stay a blocking prompt.
  const result = classifyResumeViewport({
    providerId: 'codex',
    viewportText: CODEX_HOOK_REVIEW_WITH_MODEL_CHROME,
    seedProvenance: 'live',
  });
  assert.equal(result.kind, 'waiting');
  assert.equal(result.prompt.kind, 'hook-trust');
  assert.equal(result.prompt.options.length, 3, 'options are retained, not erased');
});

test('a seed-only hook menu cannot raise an authoritative prompt', () => {
  const result = classifyResumeViewport({
    providerId: 'codex',
    viewportText: CODEX_HOOK_REVIEW,
    seedProvenance: 'seed-only',
  });
  assert.equal(result.kind, 'unknown');
  assert.equal(result.reason, 'seed-only-prompt-candidate');
  assert.equal(result.prompt, null);
  assert.equal(result.candidate.authority, 'candidate_only');
  assert.equal(result.candidate.kind, 'hook-trust');
  assert.equal(result.candidate.safeAutoAnswer, '');
  assert.equal(result.candidate.canSelectStructurally, true);
});

// The same mixed frame through the classifier: the prompt must carry the HOOK menu's own options
// and fingerprint, never the completed CWD chooser's rows (whose fingerprint is what the guarded
// CWD auto-answer keys on).
const CODEX_CWD_PICKER_ABOVE_HOOK = [
  'Choose working directory to resume this session',
  '\u203a 1. Use session directory (~/ws/project/.claude/worktrees/providers)',
  '  2. Use current directory (~/ws/project)',
  'Press enter to continue',
].join('\n');

test('an older CWD chooser above the live hook menu lends it neither options nor fingerprint', () => {
  const mixed = classifyResumeViewport({
    providerId: 'codex',
    viewportText: `${CODEX_CWD_PICKER_ABOVE_HOOK}\n\n${CODEX_HOOK_REVIEW}`,
    seedProvenance: 'live',
  });
  const hookOnly = classifyResumeViewport({
    providerId: 'codex',
    viewportText: CODEX_HOOK_REVIEW,
    seedProvenance: 'live',
  });
  assert.equal(mixed.kind, 'waiting');
  assert.equal(mixed.prompt.kind, 'hook-trust');
  assert.equal(mixed.prompt.title, 'Codex hooks need review');
  assert.equal(mixed.prompt.safeAutoAnswer, '');
  assert.deepEqual(mixed.prompt.options, hookOnly.prompt.options);
  assert.deepEqual(mixed.prompt.options.map((option) => option.value), ['1', '2', '3']);
  assert.equal(mixed.prompt.fingerprint, hookOnly.prompt.fingerprint,
    'the fingerprint covers the live hook menu only, so old chooser chrome cannot change it');
});

// Claude 2.1.326 can draw an
// UNNUMBERED selector for the --add-dir trust dialog. It has no ordinals, so the numbered extractor
// returned null, the structural fallback saw no prompt, and the resume was killed instead of raising
// a card. Captured rows, verbatim.
const ADD_DIR_TRUST_DIALOG = fs.readFileSync(
  path.join(__dirname, 'fixtures/claude-dialogs/adddir-trust-2.1.326.txt'),
  'utf8',
);

test('an unnumbered Claude selector dialog raises an actionable choice card', () => {
  const result = classifyResumeViewport({
    providerId: 'claude',
    viewportText: ADD_DIR_TRUST_DIALOG,
    seedProvenance: 'live',
  });
  assert.equal(result.kind, 'waiting');
  assert.equal(result.reason, 'choice');
  assert.equal(result.prompt.options.length, 2);
  assert.equal(result.prompt.canSelectStructurally, true);
  assert.deepEqual(result.prompt.options, [
    { value: '1', label: 'No, exit', selected: true },
    { value: '2', label: 'Yes, add it', selected: false },
  ]);
});

test('seed-only content can never raise the unnumbered selector as a live prompt', () => {
  const seeded = classifyResumeViewport({
    providerId: 'claude',
    viewportText: ADD_DIR_TRUST_DIALOG,
    seedProvenance: 'seed-only',
  });
  assert.notEqual(seeded.kind, 'waiting');
});
