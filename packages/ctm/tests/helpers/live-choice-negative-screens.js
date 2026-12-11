'use strict';

// Invented screens standing in for the captured `tests/fixtures/live-choice/negative/*` corpus the
// privacy scrub removed (no captured fixture may stay in the tree). Each is a hand-written terminal
// tail in one of the shapes the live-cli-choice rule calls out as NOT a live choice: the owner's own
// echoed prompt, a numbered draft typed into the composer, a plain reply list, and a menu that was
// already answered. They are deliberately small — just enough structure for the two consumers
// (`tests/terminal-choice.test.js` and `tests/mobile-session-message-card.test.js`).
//
// The text is invented, not a transform of any capture. Keep it that way: never paste a captured
// screen's words back in.

const SCREENS = {
  'echoed-prompt-reply.txt': [
    '  Waiting on the build, then in order:',
    '  1. The restart.',
    '  2. The test run.',
    '  3. The review.',
    '',
    '✻ Cooked for 39s · done 3:35 PM',
    '',
    '❯ 1. Should the widget ship enabled by default? 2. Can we review the plan on Friday?',
    '  Keep the flag off until the tests pass.',
    '',
    '● 1. Yes — on this sample the two options look equally good. They gave the same verdict.',
    '  - The only gap is a small one.',
    '',
    '────────────────────────────────────────────────────────────────',
    '❯',
    '────────────────────────────────────────────────────────────────',
    '',
    '  ⏵⏵ auto mode on (shift+tab to cycle)',
  ].join('\n'),

  'typed-numbered-draft.txt': [
    '● Done — here is what changed.',
    '  ⎿  Edit(lib/sample-choice.js)',
    '  ⎿  Read(tests/sample-choice.test.js)',
    '✻ Worked for 8s · done 1:20 PM',
    '',
    '────────────────────────────────────────────────────────────────',
    '❯ 1. first sample step',
    '  2. second sample step',
    '  3. third sample step',
    '────────────────────────────────────────────────────────────────',
    '  ⏵⏵ accept edits on (shift+tab to cycle)',
  ].join('\n'),

  'reply-list.txt': [
    '● Here is the order I would use:',
    '',
    '  1. Land the parser change and run the focused tests.',
    '  2. Re-run the sample fixture table and confirm the negatives stay null.',
    '  3. Only then wire the call sites.',
    '  4. Report back with the evidence.',
    '',
    '  Tell me if you want a different order.',
    '',
    '✻ Cooked for 11s · done 2:10 PM',
    '',
    '────────────────────────────────────────────────────────────────',
    '❯',
    '────────────────────────────────────────────────────────────────',
  ].join('\n'),

  'answered-menu-history.txt': [
    ' Read outside the working directories',
    '',
    ' Read(lib/sample-choice.js)',
    '',
    ' Auto mode and the sandbox read outside the working directories without asking. Yes or No answers for this read; the',
    ' rest is for later reads. ...',
    '',
    ' Allow this read outside the working directories?',
    ' ❯ 1. Yes, and keep allowing any reads outside the working directories',
    '   2. No, and block reads outside the working directories from now on',
    '   3. No, and ask again next time',
    '   4. Yes, but ask again next time',
    '',
    ' Esc to cancel · Tab to amend',
    '',
    '● Read allowed. Continuing.',
    '  ⎿  Read(lib/sample-choice.js)',
    '✻ Cooked for 8s · done 1:31 PM',
    '',
    '────────────────────────────────────────────────────────────────',
    '❯',
    '────────────────────────────────────────────────────────────────',
    '',
    '  ⏵⏵ auto mode on (shift+tab to cycle)',
  ].join('\n'),
};

module.exports = { SCREENS };
