'use strict';

// Shared by the grammar's order tests: does a
// raw model id carry the identity's orderedTokens in the same relative order?
// The raw id is lower-cased and p-normalised (`5p2` -> `5.2`) like the grammar's
// own first step, then reduced to its letters and digits; each token, reduced the
// same way (`3.5` -> `35`, so a version the grammar joined from `3` and `5` still
// matches), must be found at or after the end of the previous one. A greedy
// earliest match finds an embedding whenever one exists, so a token that only
// occurs BEFORE its predecessor (the old family-version-tier scramble) fails.
const { pToDot } = require('../../llm/model-id-grammar');

function alnum(text) {
  return String(text).toLowerCase().replace(/[^a-z0-9]/g, '');
}

// Returns null when the tokens embed in order, else the first token that does not.
// For a maker with the line_word_before_version trait, exactly one adjacent swap
// (the version and the line word after it, positions 1 and 2) also counts as in
// order: `claude-3-5-haiku` -> anthropic/claude-haiku-3.5.
function firstTokenOutOfOrder(rawId, orderedTokens, { lineWordSwap = false } = {}) {
  const straight = embedFailure(rawId, orderedTokens);
  if (straight === null || !lineWordSwap || orderedTokens.length < 3) return straight;
  const swapped = [...orderedTokens];
  [swapped[1], swapped[2]] = [swapped[2], swapped[1]];
  return embedFailure(rawId, swapped) === null ? null : straight;
}

function embedFailure(rawId, orderedTokens) {
  const haystack = alnum(pToDot(String(rawId).toLowerCase()));
  let cursor = 0;
  for (const token of orderedTokens) {
    const needle = alnum(token);
    const at = haystack.indexOf(needle, cursor);
    if (at < 0) return token;
    cursor = at + needle.length;
  }
  return null;
}

module.exports = { firstTokenOutOfOrder };
