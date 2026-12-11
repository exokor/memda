'use strict';

// One escaper for every value interpolated into an AppleScript string literal.
// Backslashes are escaped first, then double quotes: escaping only `"` lets an
// input such as `x\" & (do shell script "…") & \"` end the literal early, so the
// rest would run as AppleScript.
function escapeAppleScriptString(value) {
  return String(value == null ? '' : value).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

module.exports = { escapeAppleScriptString };
