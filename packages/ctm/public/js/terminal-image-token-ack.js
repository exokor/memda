(function (root, factory) {
  if (typeof module !== 'undefined' && module.exports) module.exports = factory();
  else root.TerminalImageTokenAck = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var TOKEN_RE = /\[Image #(\d+)\]/gi;

  function extractTokens(value) {
    var tokens = [];
    var match;
    TOKEN_RE.lastIndex = 0;
    while ((match = TOKEN_RE.exec(String(value || '')))) {
      tokens.push('[Image #' + Number(match[1]) + ']');
    }
    return tokens;
  }

  function _count(tokens) {
    var counts = new Map();
    for (var token of (tokens || [])) {
      var label = String(token && token.label || token || '');
      if (!/^\[Image #\d+\]$/.test(label)) continue;
      counts.set(label, (counts.get(label) || 0) + 1);
    }
    return counts;
  }

  function detectAddedToken(beforeTokens, afterTokens) {
    var before = _count(beforeTokens);
    var after = _count(afterTokens);
    var additions = [];
    for (var entry of after.entries()) {
      var label = entry[0];
      var delta = entry[1] - (before.get(label) || 0);
      if (delta > 0) additions.push(label);
    }
    if (!additions.length) return null;
    var parsed = additions.map(function (label) {
      return { label: label, ordinal: Number(/^\[Image #(\d+)\]$/.exec(label)[1]) };
    }).sort(function (a, b) { return a.ordinal - b.ordinal; });
    var pick = parsed[0];
    return additions.length === 1
      ? { label: pick.label, ordinal: pick.ordinal }
      : { label: pick.label, ordinal: pick.ordinal, ambiguous: true };
  }

  return {
    extractTokens: extractTokens,
    detectAddedToken: detectAddedToken,
  };
});
