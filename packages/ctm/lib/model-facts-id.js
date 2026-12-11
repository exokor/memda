'use strict';

// CTM's own copy of Memda's model-facts canonicalization rules
// (packages/agent/lib/model-facts-core.js `canonicalModelFactsId`). CTM must not
// `require` memda code (separate process, separate deploy), so this is a
// small, dependency-free port — the two must be kept in lockstep by hand;
//
// Rules (in order): lower-case + trim; strip a bracketed tag ([1m]); strip
// an @default/@latest/@<anything> suffix; then repeatedly strip ONE leading
// provider segment (a dotted region-anthropic prefix, or a bare `word/`
// segment) until neither pattern matches. Does NOT strip a trailing
// -YYYYMMDD dated suffix — that is the caller's own retry, not
// canonicalization (mirrors Memda's lookupFactRowCore split).

function _stripOnePrefix(id) {
  let m = /^(?:us-gov|us|eu|global)\.anthropic\.(.+)$/.exec(id);
  if (m) return m[1];
  m = /^anthropic\.(.+)$/.exec(id);
  if (m) return m[1];
  m = /^[a-z0-9][a-z0-9_-]*\/(.+)$/.exec(id);
  if (m) return m[1];
  return null;
}

function canonicalModelFactsId(modelId) {
  let id = String(modelId || '').trim().toLowerCase();
  if (!id) return '';
  id = id.replace(/\[[^\]]*\]/g, '');
  id = id.replace(/@[^/]*$/, '');
  id = id.trim();
  for (let guard = 0; guard < 8; guard += 1) {
    const next = _stripOnePrefix(id);
    if (next == null) break;
    id = next;
  }
  return id.trim();
}

module.exports = {
  canonicalModelFactsId,
  _stripOnePrefix,
};
