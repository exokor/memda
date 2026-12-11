'use strict';

// Integration (shared agent-memory integrity):
// the ONE pure definition of "which repository IDs may a trusted identity reach".
//
// WHY IT EXISTS. A trusted scope answer now carries TWO independent repository axes:
//
//   * `repository_id`       — the caller's LOCAL Git identity (the Git common dir on this box), and
//   * `memory_repository_id` — the PORTABLE identity derived from an explicit host registration plus
//                              the checkout's actual origin remote (lib/agent-memory-repository-scope.js).
//
// They are different strings and neither is an alias of the other, so every eligibility predicate
// (the writer's `_validateNote`, the explicit-read/forget `_scopeEligible`, the recall SQL prefilter
// and its JS twin) has to admit the SAME exact set. Re-stating that set anywhere else is how one leg
// silently drifts from another, so it is defined exactly once, here, as a pure function of the scope
// object.
//
// WHAT IT MUST NEVER DO:
//   * no normalization of any kind — no path resolve/case-fold/trailing-slash/scheme rewrite: an ID is
//     admitted only as the exact string the trusted answer carried, so two spellings are two IDs;
//   * no alias, no fallback and no substitution — a missing portable axis does NOT inherit the local
//     one and vice versa;
//   * no union with other workspace bindings, remotes, directory prefixes or decoded slugs;
//   * never more than TWO ids, in a FIXED order (portable first), so SQL parameter order is stable;
//   * no I/O, no timer, no cache and no `process.env`: every input is injected.

// The bound one repository identity string may have. It is the SAME bound the CTM broker applies to
// the identity it reads off the trusted answer (packages/ctm/lib/agent-memory-broker.js), so a
// value that legitimately crossed that seam is never re-bounded differently here.
const MAX_REPOSITORY_ID_CHARS = 1024;
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u001f\u007f]/;

/**
 * The canonical form of ONE repository identity, or null when the value is not one. Strict: a
 * non-string, an empty/blank string, a value with surrounding whitespace, a control character or an
 * over-long value is refused outright — never trimmed, never coerced and never truncated.
 *
 * @param {unknown} value
 * @returns {string|null}
 */
function canonicalRepositoryId(value) {
  if (typeof value !== 'string') return null;
  if (!value || value.length > MAX_REPOSITORY_ID_CHARS) return null;
  if (CONTROL_RE.test(value)) return null;
  if (value.trim() !== value) return null;
  return value;
}

/**
 * The eligible repository IDs of ONE trusted scope/context: at most two DISTINCT canonical strings,
 * port, then local. A missing or malformed axis contributes nothing (it is never replaced by the
 * other one).
 *
 * @param {object} source a trusted context/scope (`{ memory_repository_id?, repository_id? }`)
 * @returns {string[]}
 */
function scopedRepositoryIds(source) {
  const scope = source && typeof source === 'object' ? source : {};
  const ids = [];
  for (const candidate of [scope.memory_repository_id, scope.repository_id]) {
    const id = canonicalRepositoryId(candidate);
    if (id && !ids.includes(id)) ids.push(id);
  }
  return ids;
}

/**
 * May this trusted scope reach a note whose stored scope id is `id`? Exactly `scopedRepositoryIds`
 * membership: no prefix/`contains`/basename test and no third candidate.
 *
 * @param {unknown} id
 * @param {object} scope
 * @returns {boolean}
 */
function repositoryIdEligible(id, scope) {
  const canonical = canonicalRepositoryId(id);
  if (!canonical) return false;
  return scopedRepositoryIds(scope).includes(canonical);
}

/**
 * The repository scope ID a NEW canonical note defaults to: the portable identity when the trusted
 * scope proved one, else the local identity. Null when neither axis is usable — the caller then
 * defaults to its session scope rather than inventing a repository.
 *
 * This is the ONE place the "portable first" preference is expressed; it is a default for a note the
 * owner is creating, never a permission (a note still has to pass `repositoryIdEligible`).
 *
 * @param {object} scope
 * @returns {string|null}
 */
function canonicalRepositoryScopeId(scope) {
  const ids = scopedRepositoryIds(scope);
  return ids.length ? ids[0] : null;
}

module.exports = {
  MAX_REPOSITORY_ID_CHARS,
  canonicalRepositoryId,
  scopedRepositoryIds,
  repositoryIdEligible,
  canonicalRepositoryScopeId,
};
