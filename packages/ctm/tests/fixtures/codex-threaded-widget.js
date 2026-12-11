'use strict';

// SYNTHETIC fixture — every value below is invented for this test; nothing here
// is a capture. It reproduces a Codex sub-agent-thread approval widget of the
// observed shape, including the `... or o to open thread` footer variant that
// the old footer-anchored fingerprint could not scope.
//
// The three values that would otherwise carry session provenance are declared
// once here so the widget and its option line can never drift apart:
//   - THREAD_ID: the sub-agent thread id, same shape as the real footer
//     (`Agent (<8 lowercase hex>)`) — all zeros with a trailing 1, so it is
//     obviously synthetic rather than a captured id.
//   - LOG_PATH: a temp log path in the real macOS shape
//     (`/var/folders/<2>/<28>/T/<dir>/output/<file>.log`) with example names.
//   - REASON: the prompt line, invented (same sentence shape as a real
//     "Reason: May I ... ?" line).
const THREAD_ID = '00000001';
const LOG_PATH = '/var/folders/zz/example000000000000000000000gn/T/example-bundle-0001/output/example-fixture-0001.log';
const COMMAND_BODY = `LOG=${LOG_PATH}; rg -n -C 18 "not ok" "$LOG"`;
const REASON = 'Reason: May I read the build log beside the failing case to determine why the job failed?';

const lines = [
  'Would you like to run the following command?',
  `Thread: Agent (${THREAD_ID})`,
  'Environment: local',
  REASON,
  `$ ${COMMAND_BODY}`,
  '› 1. Yes, proceed (y)',
  "2. Yes, and don't ask again for commands that start with `" + COMMAND_BODY + '` (p)',
  '3. No, and tell Codex what to do differently (esc)',
  'Press enter to confirm or esc to cancel or o to open thread',
];

const text = lines.join('\n');

// Same widget, but the earlier shape: no Thread:/Environment: lines and the
// plain (non-threaded) footer. Must remain scopeable — old widgets keep
// working.
const legacyFooterLines = [
  'Would you like to run the following command?',
  REASON,
  `$ ${COMMAND_BODY}`,
  '› 1. Yes, proceed (y)',
  "2. Yes, and don't ask again for commands that start with `" + COMMAND_BODY + '` (p)',
  '3. No, and tell Codex what to do differently (esc)',
  'Press enter to confirm or esc to cancel',
];

module.exports = {
  lines,
  text,
  // The same widget preceded/followed by unrelated churn (spinner frames,
  // "Working (Ns)" lines, etc.) — the scoped fingerprint must be invariant
  // to this.
  withChurn(prefixLine, suffixLine) { return `${prefixLine}\n${text}\n${suffixLine}`; },
  legacyFooterText: legacyFooterLines.join('\n'),
};
