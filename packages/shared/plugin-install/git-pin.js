'use strict';

// A git spec must be PINNED. A git URL with no `#ref`, or with a ref that
// is a branch or any other movable name, installs whatever the remote happens to point at TODAY — and
// keeps installing something else tomorrow. `add` refuses it with `git_spec_unpinned` BEFORE npm is
// run, so nothing is packed, installed or recorded.
//
// A ref is pinned when it is a commit hash (7+ hex, up to the full 40) or a name `git ls-remote
// --tags <url>` lists as a tag. The remote is asked with the caller's `deps.run`, so a test injects a
// local bare repo (`file://`) or a canned listing and never touches the network.

// 7+ hex is what npm and git both accept as an abbreviated object name; 40 is the full SHA-1.
const SHA_RE = /^[0-9a-f]{7,40}$/i;

/**
 * True when `spec` names a git repository (npm's `git+<protocol>` form, `git://`, `git@host:path`, or
 * npm's `github:owner/repo` shorthand). A registry name, a local path or a tarball is not one.
 */
function isGitSpec(spec) {
  const s = String(spec == null ? '' : spec).trim();
  if (!s) return false;
  return s.startsWith('git+') || s.startsWith('git://') || s.startsWith('github:') || s.startsWith('git@');
}

/** The `#<ref>` fragment of a git spec, or '' when it has none. */
function specRef(spec) {
  const s = String(spec == null ? '' : spec);
  const hash = s.indexOf('#');
  return hash >= 0 ? s.slice(hash + 1) : '';
}

/**
 * The URL `git ls-remote` should be asked about: npm's `git+` prefix and the `#ref` fragment are not
 * part of it, and `github:owner/repo` is npm's shorthand for the https clone URL.
 */
function remoteUrl(spec) {
  let s = String(spec == null ? '' : spec).trim();
  const hash = s.indexOf('#');
  if (hash >= 0) s = s.slice(0, hash);
  if (s.startsWith('git+')) s = s.slice('git+'.length);
  if (s.startsWith('github:')) {
    const rest = s.slice('github:'.length).replace(/\.git$/, '');
    return `https://github.com/${rest}.git`;
  }
  return s;
}

/** True when a ref is a commit hash, which is pinned by construction (no remote needed). */
function isPinnedRef(ref) {
  return SHA_RE.test(String(ref == null ? '' : ref));
}

/**
 * What `git ls-remote --tags` lists, as the set of spellings a `#ref` may use. Each line is
 * `<sha>\trefs/tags/<name>`; an annotated tag also gets a `<name>^{}` dereference line for the same
 * tag. Both the bare tag name (`v1.0.0`) and the full ref (`refs/tags/v1.0.0`) are git's own names for
 * it, so both are recorded — a spec pinned with either is a tag, never a branch.
 */
function listedTags(stdout) {
  const tags = new Set();
  for (const line of String(stdout == null ? '' : stdout).split('\n')) {
    const tab = line.indexOf('\t');
    if (tab < 0) continue;
    const ref = line.slice(tab + 1).trim();
    if (!ref.startsWith('refs/tags/')) continue;
    const bare = ref.replace(/\^\{\}$/, '');
    const name = bare.slice('refs/tags/'.length);
    if (name) tags.add(name);
    if (bare) tags.add(bare);
  }
  return tags;
}

/**
 * Decide whether `spec` is pinned. Returns `{ ok: true, ref, kind: 'sha' | 'tag' }`, or
 * `{ ok: false, code: 'git_spec_unpinned', message }` — the engine turns the latter into an
 * `InstallError` carrying the code. The remote is only asked when the ref is not already a hash, and
 * a remote that cannot be listed is a refusal (we cannot confirm the ref is a tag, so nothing lands).
 */
function checkGitPin(deps, spec) {
  const s = String(spec == null ? '' : spec).trim();
  const ref = specRef(s);
  const url = remoteUrl(s);
  if (!ref) {
    return {
      ok: false,
      code: 'git_spec_unpinned',
      message: `git spec ${s} names no ref; pin a release tag or a commit sha (e.g. ${url}#v1.2.3 or ${url}#<40-hex sha>)`,
    };
  }
  if (isPinnedRef(ref)) return { ok: true, ref, kind: 'sha' };
  const r = deps.run('git', ['ls-remote', '--tags', url], { cwd: deps.cwd });
  if (!r || r.status !== 0) {
    const detail = r && typeof r.stderr === 'string' && r.stderr.trim() ? `: ${r.stderr.trim().split('\n').filter(Boolean).pop()}` : '';
    return {
      ok: false,
      code: 'git_spec_unpinned',
      message: `git spec ${s} could not be checked against ${url}${detail}; pin a release tag or a commit sha`,
    };
  }
  if (listedTags(r.stdout).has(ref)) return { ok: true, ref, kind: 'tag' };
  return {
    ok: false,
    code: 'git_spec_unpinned',
    message: `git spec ${s}: "${ref}" is not a tag of ${url} (it may be a branch or a moved ref); pin a release tag or a commit sha`,
  };
}

module.exports = { SHA_RE, isGitSpec, specRef, remoteUrl, isPinnedRef, listedTags, checkGitPin };
