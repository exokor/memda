'use strict';

// A macOS "Automation" (AppleEvents) denial makes `osascript` fail with a
// stderr like `execution error: Not authorized to send Apple events to Messages. (-1743)`.
// This module turns that failure into a stable code, so callers can name the one owner
// action instead of passing back an opaque `err.message`.
//
// (channels/imessage-channel.js): osascript stderr echoes the script fragment, which
// carries message text and buddy handles. This is deliberately PURE — it returns only the
// numeric AppleScript error code and a classifier, never any other part of the message, and
// it never logs. Only the parenthesised form osascript emits, `(-1743)`, is matched: a bare
// number inside echoed message text cannot false-match.

const AUTOMATION_CODES = Object.freeze([
  Object.freeze({ code: 'automation_denied', aeCode: -1743, re: /\(-1743\)/ }),
  Object.freeze({ code: 'automation_consent_needed', aeCode: -1744, re: /\(-1744\)/ }),
  Object.freeze({ code: 'app_not_running', aeCode: -600, re: /\(-600\)/ }),
]);

function _asText(value) {
  if (value === null || value === undefined) return '';
  return Buffer.isBuffer(value) ? value.toString('utf8') : String(value);
}

// classifyAutomationError(err) -> null, or { code, aeCode }.
// Accepts an Error (or anything with .stderr/.message) and looks for the AppleScript error
// number in stderr, message and String(err).
function classifyAutomationError(err) {
  if (!err) return null;
  const sources = [_asText(err.stderr), _asText(err.message), _asText(err)];
  for (const entry of AUTOMATION_CODES) {
    for (const source of sources) {
      if (source && entry.re.test(source)) return { code: entry.code, aeCode: entry.aeCode };
    }
  }
  return null;
}

module.exports = { classifyAutomationError, AUTOMATION_CODES };
