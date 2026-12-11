'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const tc = require('../lib/terminal-choice');
const { composerState } = require('../lib/terminal-composer');
const { buildTailExtras } = require('../lib/terminal-tail-payload');

function menuScreen(selectedValue) {
  return [
    'Which agent should handle this? Layout bugs',
    '',
    ...['1. Claude Code', '2. Codex', '3. Both', '4. Type something', '5. Chat about this'].map((line) => {
      const value = line.slice(0, 1);
      return `${value === String(selectedValue) ? '❯ ' : '  '}${line}`;
    }),
    '',
    // A synthetic menu carries the footer hint a
    // real dialog always draws. The old trailing "esc to interrupt" is the working-TURN footer, not a
    // dialog hint, so under the new liveness rule this screen would no longer parse at all.
    'Enter to select · ↑/↓ to navigate · Esc to cancel',
  ].join('\n');
}

function claudeFormScreen({ selectedValue = '1', checkedValue = '' } = {}) {
  return [
    '← Symptom ✓ Submit →',
    '',
    'What happened after you tried the suggested fix?',
    '',
    ...[
      ['1', 'No response'],
      ['2', 'Had to resend'],
      ['3', 'Answered but wrong'],
      ['4', 'Chat about this'],
    ].map(([value, label]) => {
      const marker = value === checkedValue ? '[✓]' : '[ ]';
      const prefix = value === selectedValue ? '❯ ' : '  ';
      return `${prefix}${value}. ${marker} ${label}`;
    }),
    '',
    'Press enter to select · use arrow keys · Esc to cancel',
  ].join('\n');
}

// An invented AskUserQuestion-shaped screen: the widget text below is synthetic.
// Each option carries a DESCRIPTION line under it and a divider before the trailing
// "Chat about this" meta-option — the shape that broke phone choice selection (the
// phone parses the divider-stripped tail, the server the raw grid, so a tight
// option-scan window produced different option SETS → fingerprint mismatch → every
// tap rejected as choice_stale).
const SYNTHETIC_ASKUSERQUESTION_LINES = [
  'Planning: /Users/example/.claude/plans/example-widget.md',
  '─'.repeat(100),
  ' ☐ Colour scheme',
  '',
  'Which colour scheme should the example widget use?',
  '',
  '❯ 1. Teal accents',
  '     Use the teal palette across the headers, the tabs and the sidebar, and leave the rest',
  '     grey.',
  '  2. Warm sunset',
  '     Blend soft oranges with pale pinks across every panel of the example widget.',
  '  3. High contrast',
  '     Keep the plain greys but raise the contrast between each label and its panel.',
  '  4. Type something.',
  '─'.repeat(100),
  '  5. Chat about this',
  '',
  'Enter to select · ↑/↓ to navigate · Esc to cancel',
];

test('extractTerminalChoice parses a real Claude AskUserQuestion widget (descriptions + divider)', () => {
  const menu = tc.extractTerminalChoice(SYNTHETIC_ASKUSERQUESTION_LINES.join('\n'));
  assert.ok(menu, 'the real widget should be detected as a choice menu');
  assert.equal(menu.kind, 'numbered');
  assert.equal(menu.requiresSubmit, false);
  // The description lines under each option must NOT be parsed as options, and the
  // trailing "Chat about this" beyond the divider must still be detected.
  assert.deepEqual(menu.options.map((o) => o.value), ['1', '2', '3', '4', '5']);
  assert.equal(menu.options[0].label, 'Teal accents');
  assert.equal(menu.options[2].label, 'High contrast');
  assert.equal(menu.selectedValue, '1');
  assert.equal(menu.selectedIndex, 0);
});

test('phone (divider-stripped tail) and server (raw grid) agree on the same live menu fingerprint', () => {
  // The phone parses the cleaned tail, which drops divider rows; the server parses
  // the raw headless grid. Both must yield the SAME option set + fingerprint or the
  // server rejects valid taps as choice_stale.
  const isDivider = (line) => /^[─━═┄-┉⎯—_=~*-]{3,}$/.test(String(line).trim());
  const serverMenu = tc.extractTerminalChoice(SYNTHETIC_ASKUSERQUESTION_LINES.join('\n'));
  const phoneMenu = tc.extractTerminalChoice(SYNTHETIC_ASKUSERQUESTION_LINES.filter((l) => !isDivider(l)).join('\n'));
  assert.ok(serverMenu && phoneMenu);
  assert.deepEqual(serverMenu.options.map((o) => o.value), phoneMenu.options.map((o) => o.value));
  assert.equal(serverMenu.fingerprint, phoneMenu.fingerprint, 'option-set fingerprint must match across the two parse paths');
});

test('tappedOptionStillPresent reconciles a tap against the live menu by value+label', () => {
  const menu = tc.extractTerminalChoice(SYNTHETIC_ASKUSERQUESTION_LINES.join('\n'));
  // Same option still present (value + label agree) -> accept even if the full-set
  // fingerprint drifted (extra/missing trailing meta-option).
  assert.equal(tc.tappedOptionStillPresent(menu, '3', 'High contrast'), true);
  assert.equal(tc.tappedOptionStillPresent(menu, '1', 'Teal accents'), true);
  // Whitespace/case-insensitive label match.
  assert.equal(tc.tappedOptionStillPresent(menu, '2', '  warm   SUNSET '), true);
  // Value present but label changed => menu was replaced => reject.
  assert.equal(tc.tappedOptionStillPresent(menu, '1', 'A completely different question'), false);
  // Value absent from the server's live menu => accept only a unique label match.
  assert.equal(tc.tappedOptionStillPresent(menu, '9', 'High contrast'), true);
  assert.equal(tc.tappedOptionStillPresent(menu, '9', 'Nonexistent label'), false);
  // No menu / empty target => reject.
  assert.equal(tc.tappedOptionStillPresent({ options: [] }, '1', 'x'), false);
  assert.equal(tc.tappedOptionStillPresent(menu, '', ''), false);
});

test('extractTerminalChoice parses numbered options and the highlighted ordinal', () => {
  const menu = tc.extractTerminalChoice(menuScreen(2));
  assert.ok(menu, 'a menu should be detected');
  assert.equal(menu.options.length, 5);
  assert.deepEqual(menu.options.map((o) => o.value), ['1', '2', '3', '4', '5']);
  assert.equal(menu.options[1].label, 'Codex');
  assert.equal(menu.selectedValue, '2');
  assert.equal(menu.selectedIndex, 1, 'selectedIndex is the ordinal within options');
});

test('extractTerminalChoice parses Claude question cards with submit toolbar text', () => {
  const menu = tc.extractTerminalChoice([
    'Planning: /Users/example-testuser/.claude/plans/1-take-a-look-synthetic-rain.md',
    '',
    '□ Fit timing  □ Apply to  ✓ Submit →',
    '',
    'When you toggle/resize the queue panel, how aggressive should the immediate re-fit be vs. the streaming-protection hold?',
    '',
    '❯ 1. Force always (simplest)',
    '  2. Force only when safe',
    '  3. Type something.',
    '  4. Chat about this',
    '',
    'Enter to select · Tab/Arrow keys to navigate · Esc to cancel',
  ].join('\n'));
  assert.ok(menu, 'Claude question card should be detected as a choice menu');
  assert.equal(menu.kind, 'numbered');
  assert.deepEqual(menu.options.map((o) => o.value), ['1', '2', '3', '4']);
  assert.equal(menu.selectedValue, '1');
  assert.equal(menu.options[1].label, 'Force only when safe');
});

test('extractTerminalChoice parses Claude checkbox forms as a two-step submit flow', () => {
  const menu = tc.extractTerminalChoice(claudeFormScreen({ selectedValue: '3' }));
  assert.ok(menu, 'Claude checkbox form should be detected');
  assert.equal(menu.kind, 'form');
  assert.equal(menu.requiresSubmit, true);
  assert.equal(menu.submitAvailable, true);
  assert.deepEqual(menu.options.map((o) => o.value), ['1', '2', '3', '4']);
  assert.equal(menu.options[2].label, 'Answered but wrong');
  assert.equal(menu.options[2].rawLabel, '[ ] Answered but wrong');
  assert.equal(menu.options[2].checkbox, true);
  assert.equal(menu.options[2].checked, false);
  assert.equal(menu.selectedValue, '3');

  const checked = tc.extractTerminalChoice(claudeFormScreen({ selectedValue: '3', checkedValue: '3' }));
  assert.equal(checked.kind, 'form');
  assert.equal(checked.options[2].checked, true);
  assert.equal(checked.fingerprint, menu.fingerprint, 'checkbox state does not make the phone tap stale');

  // claudeFormScreen has a tab strip ("← Symptom ✓ Submit →"), so it is a tabbed flow: Right alone advances
  // even with nothing checked (the TUI lets you skip and the review warns about the gap; the old
  // "nothing checked → null" refusal blocked a path the TUI allows). The no-strip case below keeps it.
  assert.deepEqual(tc.planFormSubmitKeystrokes(menu), { strategy: 'form-advance', frames: [tc.ARROW_RIGHT] });
  const submitPlan = tc.planFormSubmitKeystrokes(checked);
  assert.equal(submitPlan.strategy, 'form-advance');
  assert.deepEqual(submitPlan.frames, [tc.ARROW_RIGHT]);
});

test('planFormSubmitKeystrokes keeps Right, Enter for a checkbox form without a tab strip', () => {
  const screen = claudeFormScreen({ selectedValue: '2', checkedValue: '2' }).split('\n').slice(1).join('\n')
    .replace('Press enter to select', 'Submit → when done · Press enter to select');
  const menu = tc.extractTerminalChoice(screen);
  assert.equal(menu.kind, 'form');
  assert.equal(menu.flow, null);
  const plan = tc.planFormSubmitKeystrokes(menu);
  assert.equal(plan.strategy, 'form-submit');
  assert.deepEqual(plan.frames, [tc.ARROW_RIGHT, tc.ENTER]);
});

test('extractTerminalChoice returns null for prose and single-option fragments', () => {
  assert.equal(tc.extractTerminalChoice('Just some assistant prose with no menu.'), null);
  assert.equal(tc.extractTerminalChoice('❯ 1. Only one option here'), null);
});

test('choiceFingerprint is stable across ANSI color and whitespace but changes with options', () => {
  const base = tc.extractTerminalChoice(menuScreen(2));
  // Same options, different highlight + ANSI coloring + padded label -> same fp.
  const recolored = tc.extractTerminalChoice(
    menuScreen(4).replace('4. Type something', '\x1b[36m4.  Type something\x1b[0m'),
  );
  assert.equal(recolored.fingerprint, base.fingerprint);

  // A different option set must produce a different fingerprint.
  const changed = tc.extractTerminalChoice(menuScreen(2).replace('3. Both', '3. Neither'));
  assert.notEqual(changed.fingerprint, base.fingerprint);
});

test('planChoiceKeystrokes navigates down with arrows from the live highlight, then Enter', () => {
  const menu = tc.extractTerminalChoice(menuScreen(2)); // highlight on ordinal 1
  const plan = tc.planChoiceKeystrokes({
    options: menu.options,
    selectedIndex: menu.selectedIndex,
    targetValue: '4', // ordinal 3 -> delta +2
  });
  assert.equal(plan.strategy, 'arrows');
  assert.equal(plan.delta, 2);
  assert.deepEqual(plan.navFrames, [tc.ARROW_DOWN, tc.ARROW_DOWN]);
  assert.equal(plan.commitFrame, tc.ENTER);
});

test('planChoiceKeystrokes navigates up when the target is above the highlight', () => {
  const menu = tc.extractTerminalChoice(menuScreen(4)); // highlight on ordinal 3
  const plan = tc.planChoiceKeystrokes({
    options: menu.options,
    selectedIndex: menu.selectedIndex,
    targetValue: '2', // ordinal 1 -> delta -2
  });
  assert.equal(plan.strategy, 'arrows');
  assert.equal(plan.delta, -2);
  assert.deepEqual(plan.navFrames, [tc.ARROW_UP, tc.ARROW_UP]);
});

test('planChoiceKeystrokes targeting the current highlight sends only Enter', () => {
  const menu = tc.extractTerminalChoice(menuScreen(3)); // highlight on ordinal 2
  const plan = tc.planChoiceKeystrokes({
    options: menu.options,
    selectedIndex: menu.selectedIndex,
    targetValue: '3',
  });
  assert.equal(plan.delta, 0);
  assert.deepEqual(plan.navFrames, []);
  assert.equal(plan.commitFrame, tc.ENTER);
});

test('planChoiceKeystrokes falls back to typing the number when no highlight is known', () => {
  const menu = tc.extractTerminalChoice(menuScreen(2));
  const plan = tc.planChoiceKeystrokes({
    options: menu.options,
    selectedIndex: -1,
    targetValue: '5',
  });
  assert.equal(plan.strategy, 'number');
  assert.deepEqual(plan.navFrames, ['5']);
  assert.equal(plan.commitFrame, tc.ENTER);
});

test('extractTerminalChoice detects inline (y/n/always) prompts as un-numbered options', () => {
  const menu = tc.extractTerminalChoice('Running write_file\n\nApprove? (y/n/always)');
  assert.ok(menu);
  assert.equal(menu.kind, 'inline');
  assert.equal(menu.inline, true);
  assert.deepEqual(menu.options.map((o) => `${o.value}=${o.label}`), ['y=Yes', 'n=No', 'always=Always allow']);
  assert.equal(menu.selectedIndex, -1, 'inline prompts have no highlight');
});

test('extractTerminalChoice handles bracketed [y/N] inline prompts and lowercases single-letter tokens', () => {
  const menu = tc.extractTerminalChoice('Overwrite existing file foo.txt? [y/N]');
  assert.ok(menu);
  assert.equal(menu.kind, 'inline');
  assert.deepEqual(menu.options.map((o) => o.value), ['y', 'n']);
});

test('inline prompts are driven by typing the shortcut token + Enter (no navigation)', () => {
  const menu = tc.extractTerminalChoice('Approve? (y/n/always)');
  const plan = tc.planChoiceKeystrokes({
    options: menu.options,
    selectedIndex: menu.selectedIndex,
    targetValue: 'always',
  });
  assert.equal(plan.strategy, 'number');
  assert.deepEqual(plan.navFrames, ['always']);
  assert.equal(plan.commitFrame, tc.ENTER);
});

test('approval prompt mapping preserves verified provider option ordering', () => {
  const numbered = tc.extractTerminalChoice([
    'Approve this command?',
    '❯ 1. Yes, run it',
    '  2. No, cancel',
    'Enter to select · ↑/↓ to navigate',
  ].join('\n'));
  const mapped = tc.approvalPromptMapping(numbered, { requiresEnter: true });
  assert.equal(mapped.verified, true);
  assert.equal(mapped.fingerprint, numbered.fingerprint);
  assert.deepEqual(mapped.decisions.allow_once.frames, [tc.ENTER]);
  assert.deepEqual(mapped.decisions.deny.frames, [tc.ARROW_DOWN, tc.ENTER]);

  const inline = tc.extractTerminalChoice('Approve? (y/n)');
  const codex = tc.approvalPromptMapping(inline, { requiresEnter: false });
  assert.deepEqual(codex.decisions.allow_once.frames, ['y']);
  assert.deepEqual(codex.decisions.deny.frames, ['n']);
});

test('approval prompt mapping fails closed for non-approval menus', () => {
  assert.equal(tc.approvalPromptMapping(tc.extractTerminalChoice(menuScreen(1))), null);
  assert.equal(tc.approvalPromptMapping(null), null);
});

test('extractTerminalChoice does not treat ordinary prose questions as inline prompts', () => {
  assert.equal(tc.extractTerminalChoice('Did you approve? yes I did. (also/maybe later)'), null);
  assert.equal(tc.extractTerminalChoice('The build finished. All good.'), null);
});

test('planChoiceKeystrokes matches by label when value is absent, and rejects unknown options', () => {
  const menu = tc.extractTerminalChoice(menuScreen(1));
  const byLabel = tc.planChoiceKeystrokes({
    options: menu.options,
    selectedIndex: menu.selectedIndex,
    targetLabel: 'Both',
  });
  assert.equal(byLabel.targetOrdinal, 2);

  const unknown = tc.planChoiceKeystrokes({
    options: menu.options,
    selectedIndex: menu.selectedIndex,
    targetValue: '9',
  });
  assert.equal(unknown, null);
});

// Regression: an AskUserQuestion rendered INSIDE a box
// frame — each option row prefixed (and suffixed) by a vertical border "│ ❯ 1. … │".
// The border must not defeat option parsing, else the whole widget classifies as
// `none` and a stale approval banner is stranded over it.
const BOXED_ASKUSERQUESTION_LINES = [
  '╭─────────────────────────────────────────────╮',
  '│ ☐ Example menu scope                         │',
  '│                                              │',
  '│ How broadly should the agent auto-approve?   │',
  '│ ❯ 1. Standard (recommended)                  │',
  '│   2. Broad                                   │',
  '│   3. Basic                                   │',
  '│   4. Point elsewhere now                     │',
  '╰─────────────────────────────────────────────╯',
  'Enter to select · ↑/↓ to navigate · Esc to cancel',
];
test('extractTerminalChoice parses a box-bordered AskUserQuestion (option rows prefixed by │)', () => {
  const menu = tc.extractTerminalChoice(BOXED_ASKUSERQUESTION_LINES.join('\n'));
  assert.ok(menu, 'a box-bordered menu must still be detected as a choice');
  assert.equal(menu.kind, 'numbered');
  assert.deepEqual(menu.options.map((o) => o.value), ['1', '2', '3', '4']);
  assert.equal(menu.options[0].label, 'Standard (recommended)', 'leading AND trailing border stripped from label');
  assert.equal(menu.selectedValue, '1');
});

const RESUME_SUMMARY_MENU = [
  'This session is 6d old and 113.2k tokens.',
  '❯ 1. Resume from summary (recommended)',
  '  2. Resume full session as-is',
  "  3. Don't ask me again",
  'Enter to confirm · Esc to cancel',
].join('\n');

test('matchResumeSummaryChoice picks the summary/full option, ignores ask + unrelated menus', () => {
  const menu = tc.extractTerminalChoice(RESUME_SUMMARY_MENU);
  assert.ok(menu, 'resume menu is a numbered choice');
  assert.equal(tc.matchResumeSummaryChoice(menu, 'summary').value, '1');
  assert.equal(tc.matchResumeSummaryChoice(menu, 'full').value, '2');
  assert.equal(tc.matchResumeSummaryChoice(menu, 'ask'), null);
  // An unrelated numbered menu must never be auto-driven (both summary+full required).
  const other = tc.extractTerminalChoice(menuScreen(2));
  assert.equal(tc.matchResumeSummaryChoice(other, 'summary'), null);
});

// matchResumeSummaryChoice returns null for any mode other than 'summary'/'full', so it
// cannot be called with no mode to just ask "is this the resume menu?". isResumeSummaryMenu is
// the pure recognizer for that, used by promptTitle's canonical-title fallback.
test('isResumeSummaryMenu recognizes the resume menu without a mode, and rejects unrelated menus', () => {
  const menu = tc.extractTerminalChoice(RESUME_SUMMARY_MENU);
  assert.equal(tc.isResumeSummaryMenu(menu), true);
  const other = tc.extractTerminalChoice(menuScreen(2));
  assert.equal(tc.isResumeSummaryMenu(other), false);
  assert.equal(tc.isResumeSummaryMenu(null), false);
  assert.equal(tc.isResumeSummaryMenu({ options: [] }), false);
  // matchResumeSummaryChoice's existing mode-based behavior is untouched by adding this.
  assert.equal(tc.matchResumeSummaryChoice(menu, 'summary').value, '1');
});

test('planChoiceKeystrokes drives the resume options from the highlighted option 1', () => {
  const menu = tc.extractTerminalChoice(RESUME_SUMMARY_MENU);
  // 'summary' is option 1, already highlighted -> no navigation, just Enter.
  const toSummary = tc.planChoiceKeystrokes({ options: menu.options, selectedIndex: menu.selectedIndex, targetValue: '1' });
  assert.deepEqual(toSummary.navFrames, []);
  assert.equal(toSummary.commitFrame, tc.ENTER);
  // 'full' is option 2 -> one arrow-down then Enter.
  const toFull = tc.planChoiceKeystrokes({ options: menu.options, selectedIndex: menu.selectedIndex, targetValue: '2' });
  assert.deepEqual(toFull.navFrames, [tc.ARROW_DOWN]);
  assert.equal(toFull.commitFrame, tc.ENTER);
});

// An agent's own answer often contains a NUMBERED PROSE LIST right above the menu
// ("Two things you should know: 1. … 2. …"). A plain row-radius scan swallows those
// lines as menu options: the resume menu reports 5 options with a duplicate value
// "1", findTargetOrdinal matches the PROSE "1.", and the tap arrows the live
// highlight the wrong way. The closed-loop verify then fails, nothing is committed,
// and the card re-renders unanswered — the user clicks "Resume from summary"
// forever. A regression fixture for that shape.
const PROSE_LIST_ABOVE_RESUME_MENU = [
  '⏺ Two things you should know:',
  '',
  '  1. The units build is red on a cold checkout — a recent change to the split',
  '     migration script imports a helper the exemptions ledger does not list,',
  '     so the gate stops before the tests run',
  '  2. Two layout fixes and the deep-search rebuild are staged but not active —',
  '     they appear on the next restart of the service.',
  '',
  '❯ 1. Resume from summary (recommended)',
  '  2. Resume full session as-is',
  "  3. Don't ask me again",
  '',
  'Enter to confirm · Esc to cancel',
].join('\n');

test('a numbered prose list above the menu is not absorbed as menu options', () => {
  const menu = tc.extractTerminalChoice(PROSE_LIST_ABOVE_RESUME_MENU);
  assert.ok(menu, 'the resume menu is still detected');
  assert.deepEqual(
    menu.options.map((o) => o.label),
    ['Resume from summary (recommended)', 'Resume full session as-is', "Don't ask me again"],
    'only the contiguous 1..3 run around the highlight is the menu',
  );
  assert.equal(menu.selectedIndex, 0, 'the highlighted option is the first menu option');
});

test('tapping "Resume from summary" under a prose list commits without navigating', () => {
  const menu = tc.extractTerminalChoice(PROSE_LIST_ABOVE_RESUME_MENU);
  const plan = tc.planChoiceKeystrokes({
    options: menu.options,
    selectedIndex: menu.selectedIndex,
    targetValue: '1',
    targetLabel: 'Resume from summary (recommended)',
  });
  assert.equal(plan.targetOrdinal, 0, 'targets the real menu option, not the prose "1."');
  assert.deepEqual(plan.navFrames, [], 'already highlighted -> no arrows');
  assert.equal(plan.commitFrame, tc.ENTER);
});

test('findTargetOrdinal prefers the exact value+label pair over a bare value match', () => {
  // Defense in depth: even if a stray numbered line survives extraction, the tapped
  // label disambiguates which "1." the user meant.
  const options = [
    { value: '1', label: 'Clean main currently fails its own npm run lint gate' },
    { value: '1', label: 'Resume from summary (recommended)', selected: true },
    { value: '2', label: 'Resume full session as-is' },
  ];
  const plan = tc.planChoiceKeystrokes({
    options, selectedIndex: 1, targetValue: '1', targetLabel: 'Resume from summary (recommended)',
  });
  assert.equal(plan.targetOrdinal, 1);
  assert.deepEqual(plan.navFrames, []);
});

test('extractQuestionFlow handles glyph-less and square-glyph strips and reports the last strip row', () => {
  assert.deepEqual(tc.extractQuestionFlow(['x', '← Symptom ✓ Submit →']), {
    row: 1, steps: [{ label: 'Symptom', answered: false }], answered: 0, total: 1,
  });
  const flow = tc.extractQuestionFlow(['□ Fit timing  □ Apply to  ✓ Submit →', 'old', '← ☒ A  ☐ B  ✔ Submit  →']);
  assert.equal(flow.row, 2);
  assert.equal(flow.total, 2);
  assert.equal(tc.extractQuestionFlow(['□ Fit timing  □ Apply to  ✓ Submit →']).steps[0].label, 'Fit timing');
  assert.equal(tc.extractQuestionFlow(['no strip here']), null);
});

test('options above the tab strip (the user prompt) are never menu options', () => {
  const lines = [
    '❯ 2. Implement here',
    '1. Do the first thing',
    '2. Do the second thing',
    '3. Do the third thing',
    '────────────────────',
    '← ☐ Pick  ✔ Submit →',
    '',
    'Which one?',
    '',
    '❯ 1. Alpha',
    '  2. Beta',
    '  3. Type something.',
    // The dialog footer hint the real dialog draws below the options.
    'Enter to select · Tab/Arrow keys to navigate · Esc to cancel',
  ];
  const menu = tc.extractTerminalChoice(lines.join('\n'));
  assert.deepEqual(menu.options.map((o) => o.label), ['Alpha', 'Beta', 'Type something.']);
  assert.equal(menu.title, 'Which one?');
  // Only a highlighted echo above the strip: still no menu from it.
  const echoOnly = ['❯ 2. Implement here', '  3. Other thing', '← ☐ Pick  ✔ Submit →', '', 'Which one?', 'no options yet'];
  assert.equal(tc.extractTerminalChoice(echoOnly.join('\n')), null);
});

test('title is never a divider or a prompt-glyph row, and bridges at most one blank line', () => {
  // Each synthetic menu ends in the real dialog footer hint — without it the screen is
  // not a live choice at all under the new rule, and every `.title` read below would throw on null.
  const FOOTER = 'Enter to select · ↑/↓ to navigate · Esc to cancel';
  assert.equal(tc.extractTerminalChoice(['❯ 1. A', '  2. B', FOOTER].join('\n')).title, '');
  assert.equal(tc.extractTerminalChoice(['────────', '❯ 1. A', '  2. B', FOOTER].join('\n')).title, '');
  assert.equal(tc.extractTerminalChoice(['> what now', '', '❯ 1. A', '  2. B', FOOTER].join('\n')).title, '');
  assert.equal(tc.extractTerminalChoice(['Pick one', '', '❯ 1. A', '  2. B', FOOTER].join('\n')).title, 'Pick one');
  assert.equal(tc.extractTerminalChoice(['Pick one', '', '', '❯ 1. A', '  2. B', FOOTER].join('\n')).title, '');
});

test('composerState: no prompt row, numbered option rows, dim rows, and wrapped continuation', () => {
  assert.deepEqual(composerState([{ text: 'plain output', wrapped: false, dim: false }], 'x'), { empty: true, text: '', row: -1 });
  assert.deepEqual(composerState([], 'x'), { empty: true, text: '', row: -1 });
  assert.equal(composerState([{ text: '❯ 1. Yes', wrapped: false, dim: false }, { text: '  2. No', wrapped: false, dim: false }], 'x').row, -1);
  assert.equal(composerState([{ text: '› hint', wrapped: false, dim: true }], 'x').empty, true);
  const wrapped = composerState([
    { text: '› first part', wrapped: false, dim: false },
    { text: 'second part', wrapped: true, dim: false },
  ], 'x');
  assert.equal(wrapped.text, 'first part second part');
});

test('headless visible-row projection preserves text, wrap state, and dim placeholder evidence', async () => {
  const { Terminal } = require('@xterm/headless');
  const { getVisibleRows } = require('../lib/headless-visible-rows');
  const term = new Terminal({ cols: 24, rows: 4, allowProposedApi: true });
  try {
    await new Promise(resolve => term.write('› \x1b[2mhint\x1b[0m\r\n› typed', resolve));
    const rows = getVisibleRows(term, 0);
    assert.equal(rows[0].text, '› hint');
    assert.equal(rows[0].wrapped, false);
    assert.equal(rows[0].dim, true);
    assert.equal(rows[1].text, '› typed');
    assert.equal(rows[1].dim, false);
  } finally {
    term.dispose();
  }
});

test('buildTailExtras fills defaults for an inline (un-numbered) prompt', () => {
  const { choice } = buildTailExtras({ text: 'Overwrite file? (y/n)', rows: [], providerId: 'gemini' });
  assert.equal(choice.kind, 'inline');
  assert.equal(choice.title, '');
  assert.equal(choice.flow, null);
  assert.deepEqual(choice.options[0], { value: 'y', label: 'Yes', description: '', checkbox: false, checked: false, selected: false, freeText: false, submit: false });
});

test('the resume-summary menu is titled canonically whatever precedes it; other menus keep their question title', () => {
  // The resume menu (RESUME_SUMMARY_MENU above) ends in "Enter to confirm · Esc to cancel"; the
  // footer is what makes the block live, so this synthetic menu carries it too.
  const resume = ['❯ 1. Resume from summary (recommended)', '  2. Resume full session as-is', "  3. Don't ask me again", 'Enter to confirm · Esc to cancel'];
  assert.equal(tc.extractTerminalChoice(['Some prior output', '', ...resume].join('\n')).title, tc.RESUME_SUMMARY_TITLE);
  assert.equal(tc.RESUME_SUMMARY_TITLE, 'Resume this session');
  assert.equal(tc.extractTerminalChoice(menuScreen(1)).title, 'Which agent should handle this? Layout bugs');
});

// ---------------------------------------------------------------------------
// Unnumbered Claude selector menus (claude 2.1.326 --add-dir
// trust dialog). Claude can draw a selector with NO ordinals at all: a
// highlighted ❯ row, sibling rows at the same label column, and an
// "Enter to confirm" footer. Before this, the widget parsed as `none` and the
// resume was killed instead of raising a card.
// ---------------------------------------------------------------------------
const ADD_DIR_TRUST_FIXTURE = path.join(__dirname, 'fixtures/claude-dialogs/adddir-trust-2.1.326.txt');

test('the claude 2.1.326 --add-dir trust dialog parses as an unnumbered selector', () => {
  const menu = tc.extractTerminalChoice(fs.readFileSync(ADD_DIR_TRUST_FIXTURE, 'utf8'));
  assert.ok(menu, 'the unnumbered selector must be detected as a choice menu');
  assert.equal(menu.kind, 'selector');
  assert.equal(menu.inline, false);
  assert.equal(menu.requiresSubmit, false);
  assert.equal(menu.submitAvailable, false);
  assert.equal(menu.selectedIndex, 0);
  assert.equal(menu.selectedValue, '1');
  assert.equal(menu.flow, null);
  assert.deepEqual(
    menu.options.map((o) => [o.value, o.label, o.selected]),
    [['1', 'No, exit', true], ['2', 'Yes, add it', false]],
  );
  assert.ok(menu.options.every((o) => o.navOnly === true), 'every option is nav-only — arrows, never a typed digit');
  assert.ok(menu.options.every((o) => o.checkbox === false && o.checked === false
    && o.freeText === false && o.description === '' && o.rawLabel === o.label));
  // The phone renders choice.title verbatim as the card caption, so it must be the QUESTION the
  // dialog asks — not the nearest chrome row above the options ("Security guide").
  assert.equal(
    menu.title,
    "This session hasn't worked here before. Is this a directory you created or one you trust?",
  );
});

test('an echoed ❯ prompt row above the live selector is not mistaken for the menu', () => {
  const fixture = fs.readFileSync(ADD_DIR_TRUST_FIXTURE, 'utf8');
  const plain = tc.extractTerminalChoice(fixture);
  // A resume screen usually still shows the user's own ❯ prompt line above the dialog.
  const withEcho = tc.extractTerminalChoice(['❯ fix the freeze', '', ...fixture.split('\n')].join('\n'));
  assert.ok(withEcho, 'the single real menu must still be found under an echoed prompt row');
  assert.equal(withEcho.kind, 'selector');
  assert.deepEqual(withEcho.options, plain.options, 'the echoed row adds no option');
  assert.equal(withEcho.fingerprint, plain.fingerprint, 'and cannot move the fingerprint');
  assert.equal(withEcho.title, plain.title);
});

test('two complete unnumbered menus on one screen are refused as ambiguous', () => {
  const one = ['❯ No, exit', '  Yes, add it', 'Enter to confirm · Esc to cancel'].join('\n');
  assert.ok(tc.extractTerminalChoice(one), 'the single-menu baseline must parse');
  // Both blocks are individually valid menus; which one is live is unknowable, so refuse.
  assert.equal(tc.extractTerminalChoice(`${one}\n\n${one}`), null);
});

test('siblings above the highlight are kept in row order, and a box border does not defeat the selector', () => {
  const middle = ['  Alpha', '❯ Beta', '  Gamma', 'Enter to confirm · Esc to cancel'].join('\n');
  const menu = tc.extractTerminalChoice(middle);
  assert.equal(menu.kind, 'selector');
  assert.deepEqual(menu.options.map((o) => o.label), ['Alpha', 'Beta', 'Gamma']);
  assert.equal(menu.selectedIndex, 1, 'the highlighted row is not assumed to be first');
  assert.equal(menu.selectedValue, '2');

  const boxed = [
    '╭──────────────────────────────────╮',
    '│ ❯ No, exit                       │',
    '│   Yes, add it                    │',
    '│ Enter to confirm · Esc to cancel │',
    '╰──────────────────────────────────╯',
  ].join('\n');
  const boxedMenu = tc.extractTerminalChoice(boxed);
  assert.ok(boxedMenu, 'a box-framed unnumbered selector must still parse');
  assert.equal(boxedMenu.kind, 'selector');
  assert.deepEqual(boxedMenu.options.map((o) => o.label), ['No, exit', 'Yes, add it']);
});

test('the planner navigates a nav-only menu with arrows, and refuses a typed digit with no highlight', () => {
  const { options } = tc.extractTerminalChoice(fs.readFileSync(ADD_DIR_TRUST_FIXTURE, 'utf8'));
  assert.deepEqual(
    tc.planChoiceKeystrokes({ options, selectedIndex: 0, targetValue: '2', targetLabel: 'Yes, add it' }),
    { strategy: 'arrows', targetOrdinal: 1, delta: 1, navFrames: [tc.ARROW_DOWN], commitFrame: tc.ENTER },
  );
  // No highlight known -> a typed digit is not a hotkey in these menus, so there is no safe plan.
  assert.equal(tc.planChoiceKeystrokes({ options, selectedIndex: -1, targetValue: '2', targetLabel: 'Yes, add it' }), null);
  // Non-nav-only menus keep the number fallback untouched.
  const numbered = tc.extractTerminalChoice(menuScreen(1));
  assert.deepEqual(
    tc.planChoiceKeystrokes({ options: numbered.options, selectedIndex: -1, targetValue: '2', targetLabel: 'Codex' }),
    { strategy: 'number', targetOrdinal: 1, navFrames: ['2'], commitFrame: tc.ENTER },
  );
});

test('near-miss screens are not claimed as unnumbered selectors', () => {
  const cases = {
    'composer screen (❯ prompt row + footer hint, no menu)': ['❯ refactor the parser', '? for shortcuts'].join('\n'),
    'aligned options but no "Enter to confirm" footer': ['❯ No, exit', '  Yes, add it'].join('\n'),
    'sibling misaligned by one column': ['❯ No, exit', '   Yes, add it', 'Enter to confirm · Esc to cancel'].join('\n'),
    '10-option run (too many for a dialog)': [
      '❯ opt 1',
      ...Array.from({ length: 9 }, (_, i) => `  opt ${i + 2}`),
      'Enter to confirm · Esc to cancel',
    ].join('\n'),
    // Two ❯ rows, each on its own with no aligned sibling: neither forms a menu.
    'two ❯ rows, neither with an aligned sibling': ['❯ No, exit', '❯ Yes, add it', 'Enter to confirm · Esc to cancel'].join('\n'),
  };
  for (const [name, screen] of Object.entries(cases)) {
    assert.equal(tc.extractTerminalChoice(screen), null, `${name} must not parse as a choice`);
  }
});

// The unnumbered branch runs LAST, so no existing fixture may change
// result or be claimed by it. Proven over the whole *.txt corpus, not just the new case.
//
// The allow-list is every fixture that genuinely reproduces the unnumbered selector the
// extractor was built for — an Ink "❯ <option> /  <option> / Enter to confirm · Esc to cancel"
// menu, matched structurally and never by wording (lib/terminal-choice.js:446-457):
//   * fixtures/claude-dialogs/adddir-trust-2.1.326.txt — the --add-dir trust dialog the
//     extractor was introduced for.
//   * fixtures/claude-trust-dialog/{before,after}-down.txt — the cwd folder-trust dialog, the
//     SAME widget: ❯ on "No, exit", an aligned "Yes, I trust this folder" sibling and the
//     "Enter to confirm · Esc to cancel" footer, and lib/input-readiness.js:334-341 classifies it as the
//     same `folder_trust` family as the add-dir prompt. Neither is pre-existing, so both
//     legitimately parse; every other fixture in the corpus must stay unclaimed.
const UNNUMBERED_SELECTOR_FIXTURES = new Set([
  ADD_DIR_TRUST_FIXTURE,
  path.join(__dirname, 'fixtures/claude-trust-dialog/before-down.txt'),
  path.join(__dirname, 'fixtures/claude-trust-dialog/after-down.txt'),
]);
function listFixtureTextFiles(dir) {
  const files = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...listFixtureTextFiles(full));
    else if (entry.isFile() && entry.name.endsWith('.txt')) files.push(full);
  }
  return files;
}

test('the unnumbered extractor never claims a pre-existing fixture', () => {
  const files = listFixtureTextFiles(path.join(__dirname, 'fixtures'))
    .filter((file) => !UNNUMBERED_SELECTOR_FIXTURES.has(file));
  assert.ok(files.length > 0, 'the fixture corpus walk must find files');
  const claimed = files
    .filter((file) => {
      const result = tc.extractTerminalChoice(fs.readFileSync(file, 'utf8'));
      return result !== null && result.kind === 'selector';
    })
    .map((file) => path.relative(__dirname, file));
  assert.deepEqual(claimed, [], 'only the new adddir-trust fixture may parse as an unnumbered selector');
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// Live CLI choice rule.
//
// A choice block's SHAPE is not evidence it is live: Claude Code re-draws every submitted user prompt
// in its transcript with a leading `❯ `, so a five-part numbered reply in the transcript reads as a
// highlighted five-option menu. The rule identifies a live dialog by what only a live dialog draws —
// a key-hint footer with nothing of the conversation between the options and it and no
// composer below it — plus (a CLI status line never titles a card).
//
// The fixture corpus is the contract: adding a fixture is how a future false positive gets fixed, with
// no new shape-specific code.
// ─────────────────────────────────────────────────────────────────────────────────────────────────

// The prior `negative/` corpus was removed by the privacy scrub; these invented screens stand in
// for it (see tests/helpers/live-choice-negative-screens.js).
const { SCREENS: NEGATIVE_SCREENS } = require('./helpers/live-choice-negative-screens');
// A crafted negative screen that satisfies the old rule and, under the new one, has the dialog hint but
// the conversation above it — the cases this rule spells out (composer/echo row, transcript row).
const FOOTER_HINT = 'Enter to select · Tab/Arrow keys to navigate · Esc to cancel';


test('every negative screen is not a choice (the owner echo, a typed draft, a reply list, answered history)', () => {
  const files = Object.keys(NEGATIVE_SCREENS);
  assert.ok(files.length >= 4, `the negative corpus must hold the four shapes, found ${files.length}`);
  for (const name of files) {
    assert.equal(tc.extractTerminalChoice(NEGATIVE_SCREENS[name]), null, `${name} must not parse as a choice`);
  }
});

test('no downstream consumer raises a card for the owner echo fixture', () => {
  const { evaluateWaitState } = require('../lib/wait-state');
  const text = NEGATIVE_SCREENS['echoed-prompt-reply.txt'];
  const rows = text.split('\n').map((line) => ({ text: line, wrapped: false, dim: false }));
  // The phone's "Terminal choice" card.
  const extras = buildTailExtras({ text, rows, providerId: 'claude' });
  assert.equal(extras.choice, null, 'buildTailExtras must ship no choice for the echo');
  // The "Choice needed" wait banner.
  const wait = evaluateWaitState({ providerId: 'claude', viewportText: text });
  assert.notEqual(wait.kind, 'choice', `evaluateWaitState must not report a choice (got ${wait.kind})`);
  assert.equal(wait.live, false);
});

test('a CLI status line never becomes the card title', () => {
  // A CLI status line ("✻ Cooked for 1m 9s · done 12:51 PM") must never title the card.
  const menu = tc.extractTerminalChoice([
    '✻ Cooked for 1m 9s · done 12:51 PM',
    '',
    '❯ 1. Alpha',
    '  2. Beta',
    FOOTER_HINT,
  ].join('\n'));
  assert.ok(menu, 'the menu itself is live');
  assert.equal(menu.title, '', 'the status line above the options is not a title');
  // A real question line above the same options is still the title.
  const titled = tc.extractTerminalChoice(['Which fruit?', '', '❯ 1. Alpha', '  2. Beta', FOOTER_HINT].join('\n'));
  assert.equal(titled.title, 'Which fruit?');
});

test('the dialog footer hint is required, and anchored to the row start or a · separator', () => {
  const menu = ['❯ 1. Alpha', '  2. Beta'];
  // No hint at all -> not a live choice, whatever its shape.
  assert.equal(tc.extractTerminalChoice(menu.join('\n')), null);
  // The working-turn footer is not a dialog hint.
  assert.equal(tc.extractTerminalChoice([...menu, 'esc to interrupt'].join('\n')), null);
  // A stored draft in the composer is not a hint either.
  assert.equal(tc.extractTerminalChoice([...menu, '⏵⏵ auto mode on (shift+tab to cycle)'].join('\n')), null);
  // Row-start anchoring: prose that MENTIONS the hint mid-sentence does not count.
  assert.equal(tc.extractTerminalChoice([...menu, 'I pressed Esc to cancel and it went away'].join('\n')), null);
  // ...but a hint after a · separator does, and so does a hint wrapped over two rows.
  assert.equal(tc.extractTerminalChoice([...menu, 'Tab/Arrow keys to navigate · Esc to cancel'].join('\n')).kind, 'numbered');
  assert.equal(tc.extractTerminalChoice([...menu, 'Enter to select ·', 'Esc to cancel'].join('\n')).kind, 'numbered');
  // Optional "press" prefix (the Codex widget reads "Press enter to confirm or esc to cancel").
  assert.equal(tc.extractTerminalChoice([...menu, 'Press enter to confirm or esc to cancel'].join('\n')).kind, 'numbered');
});

test('the conversation between the options and the footer, and a composer below it, veto the block', () => {
  const options = ['❯ 1. Alpha', '  2. Beta'];
  // An assistant transcript row between the options and the footer.
  assert.equal(tc.extractTerminalChoice([...options, '● Read allowed. Continuing.', FOOTER_HINT].join('\n')), null);
  // A status line between them.
  assert.equal(tc.extractTerminalChoice([...options, '✻ Cooked for 8s · done 1:31 PM', FOOTER_HINT].join('\n')), null);
  // An echoed ❯ row between them (a later prompt of the same turn).
  assert.equal(tc.extractTerminalChoice([...options, '❯ /compact Focus: program example-review', FOOTER_HINT].join('\n')), null);
  // A composer below the footer: the dialog closed and the block is history.
  assert.equal(tc.extractTerminalChoice([...options, FOOTER_HINT, '❯'].join('\n')), null);
  // A plain (non-composer) row below the footer is fine.
  assert.equal(tc.extractTerminalChoice([...options, FOOTER_HINT, '  ⏵⏵ auto mode on (shift+tab to cycle)'].join('\n')).kind, 'numbered');
});

test('exports: DIALOG_FOOTER_RE, STATUS_LINE_RE, TRANSCRIPT_ROW_RE, dialogFooterRow, isLiveChoiceBlock', () => {
  assert.equal(tc.DIALOG_FOOTER_RE.test('Enter to select · Tab/Arrow keys to navigate · Esc to cancel'), true);
  assert.equal(tc.DIALOG_FOOTER_RE.test('Esc to cancel'), true);
  assert.equal(tc.DIALOG_FOOTER_RE.test('esc to interrupt'), false);
  assert.equal(tc.STATUS_LINE_RE.test('✻ Cooked for 1m 9s · done 12:51 PM'), true);
  assert.equal(tc.STATUS_LINE_RE.test('✻ Churned for 1m 14s · done 1:12 PM'), true);
  assert.equal(tc.STATUS_LINE_RE.test('Which fruit do you prefer?'), false);
  assert.equal(tc.TRANSCRIPT_ROW_RE.test('● Read allowed. Continuing.'), true);
  assert.equal(tc.TRANSCRIPT_ROW_RE.test('  ⎿  Read(lib/terminal-choice.js)'), false, 'leading space: the glyph must be first');
  const rows = ['❯ 1. A', '  2. B', '', 'Enter to select · Esc to cancel'];
  assert.equal(tc.dialogFooterRow(rows, 1), 3);
  assert.equal(tc.dialogFooterRow(rows, 3), -1, 'a footer is only searched FORWARD of the given row');
  assert.equal(tc.isLiveChoiceBlock(rows, 0, 1), true);
  assert.equal(tc.isLiveChoiceBlock(rows, 2, 3), false);
  assert.equal(tc.isLiveChoiceBlock(rows, 0, 99), false);
});

// The style-diff parser (lib/screen-prompt.js) must not claim the same screens. This is
// the parity test; it runs the fixtures through buildScreenWire exactly the way
// tests/screen-wire-generic.test.js does (a `lines` run grid + the provider detector). No gate was
// needed in lib/screen-prompt.js: both screens already read `prompt === null`, both under the real
// configuration (agentRequiresReadyPrompt: true → the ready-composer gate in
// lib/terminal-screen-wire.js:258) and directly against the parser, which never saw a menu here.
test('the style parser (buildScreenWire / detectScreenPrompt) does not claim the echo or the typed draft', () => {
  const { buildScreenWire } = require('../lib/terminal-screen-wire');
  const { detectScreenPrompt } = require('../lib/screen-prompt');
  const { getStateDetector } = require('../workers/state-detectors');
  const detector = getStateDetector('claude');
  assert.ok(detector, 'the claude detector must be registered');
  for (const name of ['echoed-prompt-reply.txt', 'typed-numbered-draft.txt']) {
    const lines = NEGATIVE_SCREENS[name].split('\n');
    const cols = 107;
    const snapshot = {
      cols,
      rows: lines.length,
      buffer: 'normal',
      cursor: { x: 0, y: lines.length - 1, visible: true },
      modes: { bracketedPaste: false, appCursor: false },
      lines: lines.map((line) => [[line, 0, null, null]]),
      wrapped: lines.map(() => false),
      oscLinks: [],
      fingerprint: 'fp',
    };
    const wire = buildScreenWire(snapshot, { detector, agentRequiresReadyPrompt: true, sessionId: 'sess-1' });
    assert.equal(wire.prompt, null, `${name}: buildScreenWire must ship no prompt`);
    assert.equal(detectScreenPrompt(snapshot.lines, cols, snapshot.cursor), null, `${name}: detectScreenPrompt must see no menu`);
  }
});
