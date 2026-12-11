'use strict';

const SYNC_ON = '\x1b[?2026h';
const SYNC_OFF = '\x1b[?2026l';

function frame(body) {
  return SYNC_ON + body + SYNC_OFF;
}

const initial = frame(
  Array.from({ length: 36 }, (_, i) => `history row ${String(i + 1).padStart(2, '0')}`)
    .join('\r\n')
);

// Sanitized from a Codex 0.144.0 `/status` PTY capture. The original account,
// workspace, model, and usage values are deliberately not retained. What matters
// here is the terminal protocol shape: queued-command repaint, an 11-row normal-
// buffer scroll, a restricted scrolling-region/reverse-index pass, the status
// card repaint, and subsequent footer-only synchronized frames.
const statusFrames = [
  frame('\x1b[36;1H\r\n'.repeat(11) + '\x1b[26;1H/status'),
  frame('\x1b[20;36r\x1b[20;1H' + '\x1bM'.repeat(3) + '\x1b[r'),
  frame(
    '\x1b[17;1H\x1b[J' +
    'OpenAI Codex (test fixture)\r\n' +
    'Model: test-model\r\n' +
    'Directory: /workspace/example\r\n' +
    'Account: test-user@example.com\r\n' +
    'Session: 00000000-0000-0000-0000-000000000000\r\n' +
    'Usage: synthetic\r\n' +
    '\r\n' +
    '> '
  ),
  frame('\x1b[35;1H\x1b[2KWorking (1s)\x1b[36;1H> '),
  frame('\x1b[35;1H\x1b[2KWorking (2s)\x1b[36;1H> '),
];

// Sanitized `/model` shape from the same Codex release: command echo expands
// the inline region, the provider paints a model selector, navigation repaints
// the selected row, and confirmation returns to the composer. The clear is
// intentional provider state and must not trigger CTM's automatic history seed.
const modelFrames = [
  frame('\x1b[36;1H\r\n'.repeat(9) + '\x1b[28;1H/model'),
  frame(
    '\x1b[1;1H\x1b[2J\x1b[3J' +
    'Select Model\r\n\r\n' +
    '> 1. test-model-a\r\n' +
    '  2. test-model-b\r\n\r\n' +
    'Press enter to confirm or esc to go back'
  ),
  frame('\x1b[3;1H\x1b[2K  1. test-model-a\x1b[4;1H\x1b[2K> 2. test-model-b'),
  frame('\x1b[1;1H\x1b[2JModel changed to test-model-b\x1b[35;1H> \x1b[36;1Htest-model-b high · /workspace/example'),
];

module.exports = {
  initial,
  statusFrames,
  status: statusFrames.join(''),
  modelFrames,
  model: modelFrames.join(''),
  expectedScrollDelta: 11,
};
