'use strict';

// The ONE canonical git-remote key shared by both ends of the hub/box pair.
//
// Why a key at all: the hub must decide "is this laptop project the SAME repo as
// that box checkout?" without asking either machine. Paths never match (different homes, different
// clone roots) but the origin remote does, once every spelling of one repo collapses to one
// string. The picker and the workspace_bindings.git_remote column both key on it.
//
// The normal form is `<host>/<path>` — lowercase host, path case PRESERVED (GitHub is
// case-insensitive on host but a self-hosted Gitea/GHE install is not guaranteed to be on path):
//
//   https://example.com/Owner/Repo.git        -> example.com/Owner/Repo
//   git@example.com:Owner/Repo.git            -> example.com/Owner/Repo      (scp form)
//   ssh://git@example.com:22/Owner/Repo.git   -> example.com/Owner/Repo      (scheme + port)
//   https://token@example.com:443/Owner/Repo/ -> example.com/Owner/Repo      (userinfo + slash)
//   git@example.org:team/sub/Repo.git         -> example.org/team/sub/Repo   (deeper path kept)
//
// Anything that is not clearly a remote (empty, a local path, prose, a bare host with no path)
// normalizes to '' — callers treat '' as "no key", never as a key that might accidentally match
// another keyless row.

/**
 * Normalize one git remote URL to the canonical `host/path` key.
 * Pure, dependency-free, and total: never throws, returns '' for anything unusable.
 *
 * @param {unknown} url
 * @returns {string} '' when the input is not a recognisable remote
 */
function normalizeGitRemote(url) {
  if (url == null) return '';
  let raw;
  try {
    raw = String(url).trim();
  } catch {
    return ''; // a null-prototype object / a hostile toString — not a remote, not our problem
  }
  if (!raw || /\s/.test(raw)) return '';

  let host = '';
  let pathPart = '';

  const scheme = raw.match(/^([a-zA-Z][a-zA-Z0-9+.-]*):\/\/(.*)$/);
  if (scheme) {
    // [user[:pass]@]host[:port]/path — userinfo may itself contain '@', so split on the LAST one.
    let rest = scheme[2];
    const at = rest.lastIndexOf('@');
    if (at >= 0) rest = rest.slice(at + 1);
    const slash = rest.indexOf('/');
    if (slash <= 0) return '';
    const authority = rest.slice(0, slash);
    pathPart = rest.slice(slash + 1);
    // Bracketed IPv6 keeps its colons; a bare host:port loses only the port.
    host = authority.startsWith('[')
      ? authority.slice(0, authority.indexOf(']') + 1)
      : authority.replace(/:\d+$/, '');
  } else {
    // scp-like `[user@]host:path` — the only other remote shape git accepts. A local path
    // (`/x/y`), a bare word, a Windows drive (`C:\x\y`, the only reason paths skip backslashes)
    // or prose has no matching host:path pair.
    const scp = raw.match(/^(?:[^/@\\\s]+@)?([^/:\s@\\]+):([^\s\\]+)$/);
    if (!scp) return '';
    host = scp[1];
    pathPart = scp[2];
  }

  host = host.trim().toLowerCase();
  if (!host) return '';

  // Trailing slashes are stripped TWICE because `.git/` is a spelling of `.git`: strip the
  // separator, then the suffix it was hiding.
  const cleaned = pathPart
    .replace(/^\/+/, '')
    .replace(/\/+$/, '')
    .replace(/\.git$/i, '')
    .replace(/\/+$/, '');
  if (!cleaned) return '';

  return `${host}/${cleaned}`;
}

module.exports = { normalizeGitRemote };
