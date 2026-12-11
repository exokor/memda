'use strict';

// Mobile parity, re-pointed at the server-owned parser. The phone used to carry its own copy of the
// menu parser (extractNumberedLiveChoice / terminalChoiceContextLines in public/m/app.js) and this test sliced
// that copy out into a vm sandbox. The phone-home redesign moved menu parsing to lib/terminal-choice.js: the
// server ships `choice.title` on every terminal-tail frame (lib/terminal-tail-payload.js) and the phone renders
// it verbatim. So this test now (1) drives the REAL server extractor on the same preceding-prose fixtures used
// in tests/resume-viewport-classifier.test.js (the desktop path), and (2) asserts from the phone's
// source that it renders `choice.title` without parsing terminal text.
//
// public/ is a BOOT SNAPSHOT — a change there does not take effect on the running primary until a restart.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const terminalChoice = require('../lib/terminal-choice');
const { buildTailExtras } = require('../lib/terminal-tail-payload');
const { classifyResumeViewport } = require('../lib/resume-viewport-classifier');

const mobile = fs.readFileSync(path.join(__dirname, '..', 'public', 'm', 'app.js'), 'utf8');
// The markup moved into the ONE prompt component: app.js hands the payload's own `choice.title`
// to the mount pass, and the component draws it as a text node — nothing re-derives it from the text.
// The component is TWO files since the split — the inline renderer
// and the mount pass live in prompt-card-screen.js (public/m/prompt-card.js keeps the card shell), so
// read them joined. Reading only prompt-card.js made the two title assertions below look at a file the
// code had left, and made the `removed` guard blind to the very mount pass it polices. Both reads spell
// their path literally (not through a loop variable), so the impact graph resolves them and the result
// cache binds this file to both sources instead of refusing to cache it.
const mobileCard = [
  fs.readFileSync(path.join(__dirname, '..', 'public', 'm', 'prompt-card.js'), 'utf8'),
  fs.readFileSync(path.join(__dirname, '..', 'public', 'm', 'prompt-card-screen.js'), 'utf8'),
].join('\n');

const RESUME_OPTION_LINES = [
  '❯ 1. Resume from summary (recommended)',
  '  2. Resume full session as-is',
  "  3. Don't ask me again",
  'Enter to confirm · Esc to cancel',
];
const screen = (preceding) => preceding.concat(RESUME_OPTION_LINES).join('\n');
const CANONICAL = 'Resume this session';

function desktopTitle(text) {
  return classifyResumeViewport({ providerId: 'claude-code', viewportText: text }).prompt.title;
}
// What the phone is handed: the server's wire choice for the same screen.
function phoneTitle(text) {
  return buildTailExtras({ text, rows: [], providerId: 'claude-code' }).choice.title;
}

const PROSE_FIXTURES = [
  ['Ran 4 shell commands', 'Done — committed as 0123abcd.', '', ''],
  ['Unrelated diagnostic output from a prior turn.', 'More unrelated prose that is not a question at all.', '', ''],
  ['What the example run reports (all synthetic, illustrative):', '- one thing', '- another thing', '', '', ''],
];

test('server extractor recognizes the resume-summary menu on all three preceding-prose fixtures; desktop titles it canonically', () => {
  for (const preceding of PROSE_FIXTURES) {
    const text = screen(preceding);
    const choice = terminalChoice.extractTerminalChoice(text);
    assert.ok(choice, 'the numbered menu is extracted');
    assert.equal(terminalChoice.isResumeSummaryMenu(choice), true);
    assert.equal(desktopTitle(text), CANONICAL);
  }
});

test('phone title === desktop title for every preceding-prose fixture (never prose)', () => {
  for (const preceding of PROSE_FIXTURES) {
    const text = screen(preceding);
    assert.equal(phoneTitle(text), desktopTitle(text));
    assert.equal(phoneTitle(text), CANONICAL);
  }
});

test('phone title === desktop title for the incident shape (agent prose + >=2 blank lines)', () => {
  const text = screen(["What the example run reports (all synthetic, illustrative):", '', '']);
  assert.equal(phoneTitle(text), desktopTitle(text));
  assert.equal(phoneTitle(text), CANONICAL);
});

test('phone title === desktop title when a question block sits directly above the resume menu', () => {
  const text = screen([
    'This session is 6d old and 113.2k tokens.',
    'Resuming the full session will consume a substantial portion of your usage limits.',
  ]);
  // The desktop classifier titles the resume menu canonically whatever precedes it; the phone gets the same string.
  assert.equal(phoneTitle(text), desktopTitle(text));
  assert.equal(phoneTitle(text), CANONICAL);
});

test('the phone renders choice.title verbatim and carries no menu parser of its own', () => {
  // The resume row hands the server payload's own title (never prose) to the turn the mount pass reads.
  const start = mobile.indexOf('function renderActiveResumePromptRow(');
  assert.notEqual(start, -1, 'renderActiveResumePromptRow exists');
  const body = mobile.slice(start, mobile.indexOf('\n  function ', start + 1));
  assert.match(body, /title: prompt\.title \|\| 'Choose how to continue'/);
  // The ONE mount pass carries `choice.title` into the model, and the ONE renderer draws the model's
  // title as a text node — no re-derivation from terminal text anywhere on the phone.
  assert.match(mobileCard, /title: String\(current\.choice\?\.title \|\| 'Choose how to continue'\)/);
  assert.match(mobileCard, /el\('span', 'prompt-title', current \? current\.title : ''\)/);
  for (const removed of ['terminalChoiceContextLines', 'extractNumberedLiveChoice', 'isMobileResumeSummaryMenu', 'MOBILE_RESUME_SUMMARY_OPTION_RE']) {
    assert.ok(!mobile.includes(removed) && !mobileCard.includes(removed), `the phone no longer re-parses terminal text (${removed})`);
  }
});
