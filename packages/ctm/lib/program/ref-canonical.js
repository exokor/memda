'use strict';

// The ONE
// canonicalizer for the two operands the grant matcher compares — a push destination ref and a remote
// URL. Nothing else under lib/ may implement ref or remote normalization; `push-guard.js` and
// `grants.js` re-export the names they exported before, delegating here, so no caller churns.
//
// WHY A SEPARATE MODULE, AND WHY A LEAF. `push-guard.js` already requires `grants.js`, so a shared
// module that required either would close a require cycle. This file therefore requires NOTHING — it
// is a leaf, pure and synchronous, safe to load from either side.
//
// THE BUG THIS EXISTS TO KILL. The guard normalizes the push destination to `refs/heads/master`
// (`push-guard.js#decidePush`) while a grant row stored the owner's bare `"master"` verbatim, and the
// matcher compared the two with raw string equality — so a bare-name grant was refused for EVERY push
// form while `memda_program_grant_check` on the same row returned `valid:true`. Storage, not policy,
// decided. The fix is to canonicalize BOTH operands at compare time, store canonical and
// backfill the rows already written wrong — all three through the functions below.

/** The one text coercion the comparisons use: null/undefined → '', then trim. */
function str(value) {
  return String(value == null ? '' : value).trim();
}

/**
 * One ref in canonical form: the FULL refname.
 *   'master'            -> 'refs/heads/master'
 *   'heads/master'      -> 'refs/heads/master'
 *   'refs/heads/master' -> 'refs/heads/master'   (unchanged)
 *   'refs/tags/v1'      -> 'refs/tags/v1'        (unchanged)
 *   'HEAD'              -> 'HEAD'                (never canonical; callers refuse it)
 *   ''                  -> ''
 * Pure. Behaviour is IDENTICAL to the `normalizeRef` that used to live in push-guard.js:307-313
 * (moved, not rewritten — this is a move; any behaviour change would be its own work).
 */
function canonicalRef(ref) {
  const value = str(ref);
  if (!value) return '';
  if (value === 'HEAD' || value.startsWith('refs/')) return value;
  if (/^(?:heads|tags|remotes)\//.test(value)) return `refs/${value}`;
  return `refs/heads/${value}`;
}

// (RFC 3986 path is case-sensitive; GitHub REST repos: owner and repo "not case
// sensitive" — https://docs.github.com/en/rest/repos/repos). The hosts whose OWNER/REPO path may be
// folded to lower case. Every other host keeps byte-exact path case, so two distinct repositories on
// a case-sensitive host never merge. Named constant so the policy is one line to review and revert.
const CASE_INSENSITIVE_PATHS = Object.freeze(new Set(['github.com']));

/**
 * One remote URL in one shape (host case folded, `.git` and trailing `/` stripped).
 * Behaviour identical to the `normalizeRemoteUrl` that used to live in grants.js:161-179, plus
 * host-scoped path folding:
 *   'git@github.com:ExampleOrg/example-private.git' -> 'github.com/exampleorg/example-private'
 *   'https://github.com/ExampleOrg/example-private'  -> 'github.com/exampleorg/example-private'
 *   'git@Host:Owner/Repo'                        -> 'host/Owner/Repo'   (non-github: path case kept)
 * Path case is folded ONLY for hosts in CASE_INSENSITIVE_PATHS; every other host keeps RFC 3986 path
 * case.
 */
function canonicalRemoteUrl(raw) {
  const value = str(raw);
  if (!value) return '';
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
    try {
      const url = new URL(value);
      const host = url.hostname.toLowerCase();
      const path = url.pathname.replace(/\/+$/, '').replace(/\.git$/i, '');
      return `${host}${CASE_INSENSITIVE_PATHS.has(host) ? path.toLowerCase() : path}`;
    } catch {
      // expected: an unparseable URL falls through to the scp-shaped/literal handling below rather
      // than throwing out of a comparison
    }
  }
  const scp = /^(?:[^@/]+@)?([^:/]+):(.*)$/.exec(value);
  if (scp) {
    const host = scp[1].toLowerCase();
    const path = scp[2].replace(/\/+$/, '').replace(/\.git$/i, '');
    return `${host}/${CASE_INSENSITIVE_PATHS.has(host) ? path.toLowerCase() : path}`;
  }
  return value.replace(/\/+$/, '').replace(/\.git$/i, '');
}

/**
 * The first `git_push` field that does not match, or null. Compared canonically on BOTH
 * sides, so the answer is a property of the values, never of the spelling either side was written in.
 * A standing target fixes remote + ref only, so its sha is not part of the comparison.
 */
function mismatchField(granted, asked) {
  const a = granted && typeof granted === 'object' ? granted : {};
  const b = asked && typeof asked === 'object' ? asked : {};
  if (canonicalRemoteUrl(a.remote_url) !== canonicalRemoteUrl(b.remote_url)) return 'remote';
  if (canonicalRef(a.ref) !== canonicalRef(b.ref)) return 'ref';
  if (a.standing !== true && str(a.sha).toLowerCase() !== str(b.sha).toLowerCase()) return 'sha';
  return null;
}

module.exports = { canonicalRef, canonicalRemoteUrl, mismatchField, CASE_INSENSITIVE_PATHS };
