'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { classifyResumeViewport } = require('../lib/resume-viewport-classifier');
const { getStateDetector } = require('../workers/state-detectors');
const { isCodexHookReview, isStaleCodexHookReview } = require('../workers/state-detectors/codex');

const claude = getStateDetector('claude-code');
const codex = getStateDetector('codex');

const CLAUDE_HORIZONTAL_IDLE = [
  'Worked for 1m 12s',
  '────────────── ❯ ──────────────',
  '⏵⏵ auto mode on (shift+tab to cycle) · esc to interrupt',
].join('\n');

const CLAUDE_ROUNDED_IDLE = [
  '╭──────────────────────────────╮',
  '│ ❯                            │',
  '╰──────────────────────────────╯',
  '? for shortcuts',
].join('\n');

const CLAUDE_BUSY = [
  '╭──────────────────────────────╮',
  '│ ❯                            │',
  '╰──────────────────────────────╯',
  '✻ Thinking… (18s · ↓ 1.2k tokens)',
  '⏵⏵ auto mode on (shift+tab to cycle) · esc to interrupt',
].join('\n');

const CLAUDE_CHOICE = [
  'Choose how to continue',
  '❯ 1. Resume from summary',
  '  2. Resume full session',
  'Enter to confirm · Esc to cancel',
].join('\n');

const CODEX_MCP_STARTING = [
  'Starting MCP servers (4/5): memda (7s · esc to interrupt)',
  '› Implement {feature}',
  'gpt-5.6-sol xhigh · ~/ws/project',
].join('\n');

const CODEX_MCP_INCOMPLETE = [
  '⚠ MCP startup incomplete (failed: slack)',
  '› Implement {feature}',
  'gpt-5.6-sol xhigh · ~/ws/project',
].join('\n');

const CODEX_CWD_PICKER = [
  'Choose working directory to resume this session',
  '› 1. Use session directory (~/ws/project/.claude/worktrees/providers)',
  '  2. Use current directory (~/ws/project)',
  'Press enter to continue',
].join('\n');

test('claude v2 recognizes both real idle composer shapes', () => {
  for (const fixture of [CLAUDE_HORIZONTAL_IDLE, CLAUDE_ROUNDED_IDLE]) {
    assert.equal(claude.detectReadyComposer(fixture), true);
    assert.equal(claude.detectActivelyGenerating(fixture), false);
    assert.equal(classifyResumeViewport({
      providerId: 'claude-code',
      viewportText: fixture,
    }).kind, 'ready');
  }
});

test('claude v2 busy and ready predicates are disjoint', () => {
  assert.equal(claude.detectActivelyGenerating(CLAUDE_BUSY), true);
  assert.equal(claude.detectReadyComposer(CLAUDE_BUSY), false);
  assert.equal(classifyResumeViewport({
    providerId: 'claude-code',
    viewportText: CLAUDE_BUSY,
  }).kind, 'busy');
});

test('claude choice remains a prompt, not ready or busy', () => {
  assert.deepEqual(claude.detectWaitingInput(CLAUDE_CHOICE), { reason: 'choice' });
  assert.equal(claude.detectActivelyGenerating(CLAUDE_CHOICE), false);
  assert.equal(claude.detectReadyComposer(CLAUDE_CHOICE), false);
  assert.equal(classifyResumeViewport({
    providerId: 'claude-code',
    viewportText: CLAUDE_CHOICE,
  }).kind, 'waiting');
});

test('codex is ready while MCP is starting or incomplete', () => {
  for (const fixture of [CODEX_MCP_STARTING, CODEX_MCP_INCOMPLETE]) {
    assert.equal(codex.detectReadyComposer(fixture), true);
    assert.equal(classifyResumeViewport({
      providerId: 'codex',
      viewportText: fixture,
    }).kind, 'ready');
  }
});

test('codex cwd picker is a structured resume prompt with a safe intended-cwd option', () => {
  assert.deepEqual(codex.detectWaitingInput(CODEX_CWD_PICKER), {
    reason: 'choice',
    kind: 'cwd',
    safeAutoAnswer: 'session-directory',
  });
  const result = classifyResumeViewport({
    providerId: 'codex',
    viewportText: CODEX_CWD_PICKER,
  });
  assert.equal(result.kind, 'waiting');
  assert.equal(result.prompt.kind, 'cwd');
  assert.equal(result.prompt.canSelectStructurally, true);
  assert.equal(result.prompt.safeAutoAnswer, 'session-directory');
  assert.match(result.prompt.options[0].label, /Use session directory/i);
});

test('actual codex composer paint counts as a rendered frame', () => {
  const raw = '\x1b[?2026h\x1b[43;1H› Implement {feature}\x1b[45;1H'
    + 'gpt-5.6-sol xhigh · ~/ws/project';
  assert.equal(codex.isRenderedFrameChunk(raw), true);
});

// Codex
// 0.16x re-titled its resume-directory chooser ("Working directory · resume", cwd_prompt.rs:294)
// while the historical sentence title stayed in older builds. The predicate must accept BOTH
// titles at LINE level, and it must still require the TRANSIENT option row — the durable
// "Always use session directory" label merely CONTAINS the transient phrase.
const CODEX_CWD_PICKER_MODERN = [
  'Working directory · resume',
  '',
  'Session: latest CWD (~/ws/project/.claude/worktrees/providers)',
  'Current: ~/ws/project',
  '',
  '❯ 1. Use session directory (~/ws/project/.claude/worktrees/providers)',
  '  2. Use current directory (~/ws/project)',
  '  3. Always use session directory',
  '  4. Always use current directory',
  '',
  'enter continue · esc use session directory · ^C quit',
].join('\n');

// Every durable-only variant: the transient row is absent, so nothing here may be auto-answered.
const CODEX_CWD_PICKER_DURABLE_ONLY = [
  'Working directory · resume',
  'Current: ~/ws/project',
  '❯ 1. Always use session directory',
  '  2. Always use current directory',
  'enter continue · esc use session directory · ^C quit',
].join('\n');

// Neither title sits on a line of its own: this is prose (a fork log line) that merely mentions
// both phrases, and a numbered-looking fragment inside a sentence.
const CODEX_CWD_PROSE_ONLY = [
  'startup: "Working directory · resume" was skipped for this forked session',
  'see 1. Use session directory in the docs for the historical behavior',
].join('\n');

test('codex modern resume-directory chooser is a structured cwd prompt with a safe option', () => {
  assert.deepEqual(codex.detectWaitingInput(CODEX_CWD_PICKER_MODERN), {
    reason: 'choice',
    kind: 'cwd',
    safeAutoAnswer: 'session-directory',
  });
  const result = classifyResumeViewport({
    providerId: 'codex',
    viewportText: CODEX_CWD_PICKER_MODERN,
  });
  assert.equal(result.kind, 'waiting');
  assert.equal(result.prompt.kind, 'cwd');
  assert.equal(result.prompt.canSelectStructurally, true);
  assert.equal(result.prompt.safeAutoAnswer, 'session-directory');
  assert.match(result.prompt.options[0].label, /^Use session directory\b/i);
  assert.equal(result.prompt.options.length, 4);
});

test('codex resume-directory predicate refuses prose-only, fork and durable-only frames', () => {
  for (const fixture of [CODEX_CWD_PROSE_ONLY, CODEX_CWD_PICKER_DURABLE_ONLY,
    CODEX_CWD_PICKER_MODERN.replace('Working directory · resume', 'Working directory · fork')]) {
    assert.equal(codex.detectWaitingInput(fixture), null);
    assert.notEqual(classifyResumeViewport({
      providerId: 'codex',
      viewportText: fixture,
    }).prompt?.kind, 'cwd');
  }
  assert.deepEqual(codex.detectWaitingInput(CODEX_CWD_PICKER_MODERN), {
    reason: 'choice',
    kind: 'cwd',
    safeAutoAnswer: 'session-directory',
  });
});

// ─── hook-consent menu ─
// The Codex hook-consent menu in its production shape: title, the count line, the sandbox warning, the three
// numbered options with the cursor on row 1, and the modern footer. Option 2 ("Trust all and
// continue") durably trusts EVERY pending hook and option 3 neither trusts nor runs them, so this
// menu is a human decision — CTM classifies it and never answers it.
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

// The same menu as a RAW ANSI tail, the way a PTY chunk arrives: cursor-addressed rows inside a
// synchronized-output frame. Every row-scoped test must still see the rows.
const CODEX_HOOK_REVIEW_ANSI = '\x1b[?2026h\x1b[1;1H\x1b[2JHooks need review\x1b[3;1H1 hook is new or changed.'
  + '\x1b[5;1H\u276f 1. Review hooks\x1b[6;1H  2. Trust all and continue'
  + "\x1b[7;1H  3. Continue without trusting (hooks won't run)"
  + '\x1b[9;1Henter confirm \u00b7 esc skip\x1b[?2026l';

// Codex paints its model/cwd footer underneath the dialog. Model chrome is NOT a composer: the
// menu stays live (the footer below a menu can never turn the menu into a ready composer).
const CODEX_HOOK_REVIEW_WITH_MODEL_CHROME = `${CODEX_HOOK_REVIEW}\ngpt-5.6-sol xhigh \u00b7 ~/ws/project`;

// Scrollback: the same complete menu, followed by a GENUINE newer idle composer. The composer is
// the newer truth, so the stale menu above it must not raise a blocking prompt.
const CODEX_HOOK_REVIEW_STALE = `${CODEX_HOOK_REVIEW}\n\n\u203a \ngpt-5.6-sol xhigh \u00b7 ~/ws/project`;

// Historical footer (the pre-0.16x wording) with a PLURAL count and the cursor on a different row.
const CODEX_HOOK_REVIEW_HISTORICAL = [
  'Hooks need review',
  '2 hooks are new or changed.',
  '  1. Review hooks',
  '\u276f 2. Trust all and continue',
  "  3. Continue without trusting (hooks won't run)",
  'Press enter to confirm or esc to go back',
].join('\n');

test('codex hook-consent menu is a hook-trust choice that carries no automatic answer', () => {
  for (const fixture of [CODEX_HOOK_REVIEW, CODEX_HOOK_REVIEW_ANSI, CODEX_HOOK_REVIEW_WITH_MODEL_CHROME]) {
    const waiting = codex.detectWaitingInput(fixture);
    assert.deepEqual(waiting, { reason: 'choice', kind: 'hook-trust' });
    assert.deepEqual(Object.keys(waiting), ['reason', 'kind'],
      'no safeAutoAnswer: option 2 durably trusts every pending hook, option 3 runs nothing');
  }
});

test('codex hook-consent menu keeps its options, fingerprint and canonical title live', () => {
  const result = classifyResumeViewport({
    providerId: 'codex',
    viewportText: CODEX_HOOK_REVIEW,
    seedProvenance: 'live',
  });
  assert.equal(result.kind, 'waiting');
  assert.equal(result.reason, 'choice');
  assert.equal(result.prompt.kind, 'hook-trust');
  assert.equal(result.prompt.title, 'Codex hooks need review');
  assert.equal(result.prompt.safeAutoAnswer, '');
  assert.equal(result.prompt.canSelectStructurally, true);
  assert.deepEqual(result.prompt.options.map((option) => option.label), [
    'Review hooks',
    'Trust all and continue',
    "Continue without trusting (hooks won't run)",
  ]);
  assert.equal(result.prompt.options[0].selected, true,
    'the highlighted row is preserved so a human can navigate the real menu');
  assert.ok(result.prompt.fingerprint);
});

test('codex hook-consent menu accepts the historical footer, a plural count and any highlighted row', () => {
  assert.deepEqual(codex.detectWaitingInput(CODEX_HOOK_REVIEW_HISTORICAL), {
    reason: 'choice',
    kind: 'hook-trust',
  });
  const result = classifyResumeViewport({
    providerId: 'codex',
    viewportText: CODEX_HOOK_REVIEW_HISTORICAL,
    seedProvenance: 'live',
  });
  assert.equal(result.prompt.kind, 'hook-trust');
  assert.equal(result.prompt.options[1].selected, true);
});

test('codex hook-consent menu with model footer chrome is not a finished turn', () => {
  // The highlighted option row (\u276f 1. Review hooks) matches CODEX_PROMPT_LINE_RE and the
  // model footer below it matches CODEX_FOOTER_LINE_RE — the two shapes a ready composer is made
  // of. The menu veto must run first, or a consent decision is silently reported as idle.
  assert.equal(codex.detectTurnFinished(CODEX_HOOK_REVIEW_WITH_MODEL_CHROME), false);
  assert.equal(codex.detectReadyComposer(CODEX_HOOK_REVIEW_WITH_MODEL_CHROME), false);
  assert.equal(codex.detectTurnFinished(CODEX_HOOK_REVIEW + '\ngpt-5.6-sol xhigh \u00b7 ~/ws/project'), false);
  assert.equal(classifyResumeViewport({
    providerId: 'codex',
    viewportText: CODEX_HOOK_REVIEW_WITH_MODEL_CHROME,
    seedProvenance: 'live',
  }).kind, 'waiting');
});

test('a composer holding a NUMBERED draft is still the ready composer (no global numbered-row rule)', () => {
  // Regression: a global "a numbered option row is never a composer prompt" rule made Codex's own
  // idle composer unreadable whenever the user's draft was numbered — the turn never closed.
  for (const draft of ['\u203a 1. item', '\u203a 12) item', '\u276f 3. third thing']) {
    const frame = `${draft}\ngpt-5.6-sol xhigh \u00b7 ~/ws/project`;
    assert.equal(codex.detectTurnFinished(frame), true, draft);
    assert.equal(codex.detectReadyComposer(frame), true, draft);
    assert.equal(classifyResumeViewport({
      providerId: 'codex',
      viewportText: frame,
      seedProvenance: 'live',
    }).kind, 'ready', draft);
  }
});

test('codex hook-review predicate refuses prose, partial menus and unrelated dialogs', () => {
  const prose = [
    'startup: "Hooks need review" was skipped for this session',
    'see 1. Review hooks in the docs for the historical behavior',
  ].join('\n');
  const partial = CODEX_HOOK_REVIEW.replace("  3. Continue without trusting (hooks won't run)\n", '');
  const updateDialog = [
    'Update now with brew upgrade codex',
    '1. Update now',
    '2. Skip',
    'Press enter to confirm or esc to cancel',
  ].join('\n');
  const otherMenu = [
    'Hooks need review is what the CLI says when a plugin hook changes',
    '\u276f 1. Review hooks',
    '  2. Trust all and continue',
    'enter confirm \u00b7 esc skip',
  ].join('\n');
  for (const fixture of [prose, partial, updateDialog, otherMenu, '']) {
    assert.notDeepEqual(codex.detectWaitingInput(fixture), { reason: 'choice', kind: 'hook-trust' });
    assert.notEqual(classifyResumeViewport({
      providerId: 'codex',
      viewportText: fixture,
      seedProvenance: 'live',
    }).prompt?.kind, 'hook-trust');
  }
});

test('a stale hook menu above a genuinely newer composer is ready, not a resurrected prompt', () => {
  const result = classifyResumeViewport({
    providerId: 'codex',
    viewportText: CODEX_HOOK_REVIEW_STALE,
    seedProvenance: 'live',
  });
  // The predicate, the stale projection and the provider detector all refuse the scrollback menu ...
  assert.equal(isCodexHookReview(CODEX_HOOK_REVIEW_STALE), false);
  assert.equal(isStaleCodexHookReview(CODEX_HOOK_REVIEW_STALE), true);
  assert.equal(codex.detectWaitingInput(CODEX_HOOK_REVIEW_STALE), null);
  assert.equal(codex.detectTurnFinished(CODEX_HOOK_REVIEW_STALE), true);
  // ... and the CLASSIFIER verdict is the actual one: the newer composer is ready. (Before this
  // fix the provider-agnostic structural menu fallback resurrected the old consent menu as a live
  // 'choice' card — an unanswerable prompt over a screen nobody is looking at.)
  assert.equal(result.kind, 'ready');
  assert.equal(result.prompt, null);
  assert.equal(isCodexHookReview(CODEX_HOOK_REVIEW_WITH_MODEL_CHROME), true,
    'model chrome alone is not a composer — the menu stays active');
});

test('an older trust/update banner above the CURRENT hook menu keeps the menu kind', () => {
  for (const banner of [
    'Do you trust the contents of this directory?',
    'Update now with brew upgrade codex\nSkip until next version',
  ]) {
    const frame = `${banner}\n\n${CODEX_HOOK_REVIEW}`;
    assert.deepEqual(codex.detectWaitingInput(frame), { reason: 'choice', kind: 'hook-trust' });
    const result = classifyResumeViewport({
      providerId: 'codex',
      viewportText: frame,
      seedProvenance: 'live',
    });
    assert.equal(result.kind, 'waiting');
    assert.equal(result.prompt.kind, 'hook-trust', 'scrollback prose never reclassifies the live menu');
    assert.equal(result.prompt.options.length, 3, 'the choices survive');
  }
});

test('an older COMPLETE menu never lends its options to a newer partial one', () => {
  const mixed = `${CODEX_HOOK_REVIEW}\n\nHooks need review\n1 hook is new or changed.\n\n`
    + '\u276f 1. Review hooks\n  2. Trust all and continue';
  assert.equal(isCodexHookReview(mixed), false,
    'the newest title has no footer and an incomplete option set — no hook authority');
  assert.equal(isStaleCodexHookReview(mixed), false, 'and it is not the stale case either');
  // A partial menu is not a hook menu for the detector or the dialog recognizer either.
  assert.notDeepEqual(codex.detectWaitingInput(mixed), { reason: 'choice', kind: 'hook-trust' });
});

// A COMPLETED CWD chooser left ABOVE the live consent menu: Codex scrolls the previous widget up
// instead of clearing it, so the tail-based cwd predicate (last 14 rows) still sees the old
// chooser's title and its transient option row. The consent menu is the live screen and must win —
// otherwise the guarded CWD auto-answer chain commits the user's consent for them.
const CODEX_HOOK_REVIEW_AFTER_OLD_CWD = `${CODEX_CWD_PICKER}\n\n${CODEX_HOOK_REVIEW}`;

test('codex hook-consent menu outranks an older completed CWD chooser on screen', () => {
  const waiting = codex.detectWaitingInput(CODEX_HOOK_REVIEW_AFTER_OLD_CWD);
  assert.deepEqual(waiting, { reason: 'choice', kind: 'hook-trust' });
  assert.deepEqual(Object.keys(waiting), ['reason', 'kind'],
    'a consent menu never carries safeAutoAnswer, whatever older widget is still on screen');
});

test('codex hook-consent menu outranks a stale busy status line', () => {
  const frame = `Working (14m 26s \u2022 esc to interrupt)\n\n${CODEX_HOOK_REVIEW}`;
  assert.deepEqual(codex.detectWaitingInput(frame), { reason: 'choice', kind: 'hook-trust' },
    'a widget keeps Codex painting its busy line; the live menu still outranks it');
});
