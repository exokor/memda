'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const codex = require('../workers/state-detectors/codex');

// ---------------------------------------------------------------------------------------
// gate predicate reconciled with the rule that a busy agent is not a refusal
// ("busy is NOT a refusal").
//
// The provider-ready SUBMISSION gate needs "the TUI has drawn its input chrome", which is NOT
// "the turn ended": real Codex paints its composer with the live "… • esc to interrupt" status
// line on screen. `detectComposerDrawn` is that predicate; `detectTurnFinished`'s busy veto is
// load-bearing for the turn-close callers and must not move.
// ---------------------------------------------------------------------------------------

// The EXACT bytes the render runner paints for
// tests/rendering/scenarios/mobile-devtunnel-origin.spec.js:583 ("busy is not a refusal"):
// a cursor-addressed repaint of the TUI's live status line, with no prompt row and no model
// footer -- i.e. the whole live frame is the busy status itself.
const BUSY_STATUS_BYTES = '\x1b[23;2H\x1b[0m\x1b[49m\x1b[K• Working (12s • esc to interrupt)';
// The composer as Codex draws it when idle: the prompt row plus the model/cwd footer.
const COMPOSER_FRAME = ['› ', 'gpt-5.6-sol xhigh · ~/ws/project'].join('\n');

test('a live busy status line is composer-drawn while the turn-end verdict stays false', () => {
  // The two predicates disagree on purpose: the busy line proves the TUI is up and painting
  // (so a typed submission can be accepted), while the turn is plainly still running.
  assert.equal(codex.detectComposerDrawn(BUSY_STATUS_BYTES, { seedProvenance: 'live' }), true);
  assert.equal(codex.detectTurnFinished(BUSY_STATUS_BYTES), false);
  assert.equal(codex.detectActivelyGenerating(BUSY_STATUS_BYTES), true);

  // …and the same bytes on a SEEDED viewport are CTM's own restore paint, not the agent drawing:
  // the gate must not open on them.
  assert.equal(codex.detectComposerDrawn(BUSY_STATUS_BYTES, { seedProvenance: 'seed-only' }), false);
  // The predicate itself only rejects the POSITIVE seed verdict (`seed-only`, same convention as
  // `detectReadyComposer`); "no provenance" is not evidence either way, so the stamp site — not
  // the predicate — is what requires `live` (asserted in tests/provider-ready-gate.test.js).
  assert.equal(codex.detectComposerDrawn(BUSY_STATUS_BYTES), true);

  // A composer WITH the busy line on screen (real Codex's mid-turn screen) is composer-drawn and
  // still not a finished turn — the frame `detectTurnFinished` alone can never accept.
  const composerUnderBusy = [COMPOSER_FRAME, BUSY_STATUS_BYTES].join('\n');
  assert.equal(codex.detectComposerDrawn(composerUnderBusy, { seedProvenance: 'live' }), true);
  assert.equal(codex.detectTurnFinished(composerUnderBusy), false);

  // The idle composer is both: drawn AND finished (unchanged behaviour).
  assert.equal(codex.detectComposerDrawn(COMPOSER_FRAME, { seedProvenance: 'live' }), true);
  assert.equal(codex.detectTurnFinished(COMPOSER_FRAME), true);
});

test('a frame with no input chrome drawn never opens the gate', () => {
  // Ordinary prose output: the TUI has painted words, not a composer.
  assert.equal(codex.detectComposerDrawn('Running the tests now, one moment please.'), false);
  // A live blocking widget REPLACES the composer — approval question, numbered choice menu, and
  // the hook-consent menu all stay closed even though each paints a model footer.
  assert.equal(codex.detectComposerDrawn(
    'Would you like to run the following command?\n› 1. Yes\n  2. No',
    { seedProvenance: 'live' },
  ), false);
  assert.equal(codex.detectComposerDrawn(
    ['1. Yes', '2. No', ...COMPOSER_FRAME.split('\n')].join('\n'),
    { seedProvenance: 'live' },
  ), false);
  assert.equal(codex.detectComposerDrawn(
    'Hooks need review\n› 1. Review\n  2. Skip\nenter confirm · esc skip',
    { seedProvenance: 'live' },
  ), false);
  // The model footer alone is not a composer: the prompt row is required.
  assert.equal(codex.detectComposerDrawn('gpt-5.6-sol xhigh · ~/ws/project', { seedProvenance: 'live' }), false);
  assert.equal(codex.detectComposerDrawn('', { seedProvenance: 'live' }), false);
  assert.equal(codex.detectComposerDrawn('   \n\n', { seedProvenance: 'live' }), false);
});

// ---------------------------------------------------------------------------------------
// The composer
// footer's cwd is an ABSOLUTE path in the flavor of the machine Codex runs on. The detector must
// accept a Windows drive path (`C:\…`, `C:/…`), a UNC share (`\\server\share\x`) and a win32
// relative-up (`..\x`, `.\x`) — not only the posix `~` / `/` / `../` forms it knew. The surrounding
// screen shape is the cursor-addressed idle composer paint the existing positive fixtures use (a
// prompt row above a model/cwd footer row); only the footer row varies per case.
// ---------------------------------------------------------------------------------------

function idleComposer(footer) {
  return ['\x1b[?2026h\x1b[1;1H\x1b[K› ', '\x1b[2;1H\x1b[K' + footer].join('');
}

const WINDOWS_FOOTERS = [
  'gpt-5.1 high · C:\\work\\proj',
  'gpt-5.1 · ~\\work',
  'gpt-5.1 · \\\\server\\share\\x',
  'gpt-5.1 · ..\\x',
  'gpt-5.1 · C:/work',
];

test('every absolute footer flavor is a finished, ready composer and an idle prompt redraw', () => {
  for (const footer of WINDOWS_FOOTERS) {
    const frame = idleComposer(footer);
    assert.equal(codex.detectTurnFinished(frame), true, `${footer} is a finished turn`);
    assert.equal(codex.detectReadyComposer(frame), true, `${footer} is a ready composer`);
    assert.equal(codex.isCodexIdlePromptRedraw(frame), true, `${footer} is an idle prompt redraw`);
  }
});

// (the old forms must not regress)
test('the posix footer forms the old regex knew still match', () => {
  for (const footer of ['gpt-5.6-sol xhigh · ~/ws/project', 'gpt-5 · /tmp/x', 'gpt-5 · ../x', 'gpt-5 · ./x']) {
    const frame = idleComposer(footer);
    assert.equal(codex.detectTurnFinished(frame), true, `${footer} is a finished turn`);
    assert.equal(codex.isCodexIdlePromptRedraw(frame), true, `${footer} is an idle prompt redraw`);
  }
});

// (negative): a footer line with no path is not a composer, exactly as before.
test('a footer line with no path does not match', () => {
  const frame = idleComposer('gpt-5.1 · hello');
  assert.equal(codex.detectTurnFinished(frame), false);
  assert.equal(codex.detectReadyComposer(frame), false);
});

// The pending-approval prompt and the live busy status line keep precedence over a
// drive-path footer, so neither screen reads as a finished turn.
test('pending approval and busy status keep precedence over a drive-path footer', () => {
  const busy = [
    '\x1b[23;2H\x1b[0m\x1b[49m\x1b[K• Working (12s • esc to interrupt)',
    '› ',
    'gpt-5.1 high · C:\\work',
  ].join('\n');
  assert.equal(codex.detectTurnFinished(busy), false);
  assert.equal(codex.detectReadyComposer(busy), false);

  const pending = [
    'Would you like to run the following command?',
    '› 1. Yes',
    '  2. No',
    'gpt-5.1 high · C:\\work',
  ].join('\n');
  assert.equal(codex.detectTurnFinished(pending), false);
  assert.equal(codex.detectReadyComposer(pending), false);
});
