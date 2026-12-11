'use strict';

// tools/privacy/commit-base.js — the ONE target-side base for a
// commit, resolved the same way by the pre-commit PRIVACY scan and by the later gate selection.
//
// Why it exists: an author's merge-of-main stages main's own files into the index, so a staged scan
// that compares the index against the OLD branch tip (`HEAD`, the branch) judges every incoming
// main path as if the branch had just introduced it, even when the bytes are BYTE-IDENTICAL to
// main. This module carries the SAME SELECTION RULE the hook's `--plan-base` block applied in
// shell, re-expressed in JS and now the single implementation -- the hook calls it once and
// both consumers use the same value. The rule is unchanged; the language is not, so this is not a
// byte-for-byte copy of the shell it replaced.
//
// The semantics, in one place:
//   * the landing TARGET is `refs/heads/main:.ctm.json`'s `landing.target` when that is a nonempty
//     string, else `main`. No readable/nonempty config, or no config at all, means no target is
//     provable and the answer is the empty string -- today's safe full-staged default;
//   * the CANDIDATES are `HEAD` first, then every `MERGE_HEAD` oid in file order -- the same list
//     that builds the hook's snapshot parents (an author's merge-of-main has the branch at HEAD and
//     main at MERGE_HEAD);
//   * a candidate qualifies when it is an ANCESTOR of `refs/heads/<target>` (the queue's own
//     LAND_BASE), and the NEWEST qualifying candidate wins: a later candidate supersedes the
//     running choice only when the running choice is an ancestor of it. Newest, not first: after a
//     branch has landed and is then merged up-to-date, HEAD and MERGE_HEAD both qualify and only
//     MERGE_HEAD (the target's tip) measures the merge's own delta;
//   * no clock, no guessing, no environment override, no caller-supplied target: the ONLY input is
//     the repository, read through the engine's own sanitized git plumbing (so an inherited
//     GIT_DIR/GIT_WORK_TREE can never redirect which repository or which HEAD is read).
//
// MERGE_HEAD is validated exactly as the hook's snapshot-parent block validates it (and as that
// block keeps doing): a PRESENT but unreadable, empty, malformed or unknown-commit file is an
// ERROR, never an empty answer -- "I could not read the merge state" must never look like "there is
// no merge base". Only ENOENT means "no merge in progress". A failure here is fail-closed at the
// caller (the CLI exits 2, the hook refuses the commit); no base is ever invented.

const fs = require('node:fs');
const { git } = require('./git-plumbing');

/** The tools/destination repo whose landing config names the target branch. */
const TARGET_CONFIG_REF = 'refs/heads/main:.ctm.json';
/** The branch name used when the config carries no usable `landing.target`. */
const DEFAULT_TARGET_BRANCH = 'main';

/**
 * The failure of a MERGE_HEAD read or of the repository's own metadata. It is its OWN class so the
 * CLI can turn it into the fixed, value-free "the commit base could not be resolved" report and
 * exit 2; the messages are fixed strings, never a path, an oid or a git message.
 */
class CommitBaseError extends Error {
  constructor(message) {
    super(message);
    this.name = 'CommitBaseError';
    this.code = 'commit-base';
  }
}

/** `git` with a failing exit status reported as a status instead of a thrown error. */
function gitAllowFail(repo, args) {
  return git(repo, args, { allowFail: true });
}

/** The landing target branch, or null when this repo can prove no target config at all. */
function landingTarget(repo) {
  const shown = gitAllowFail(repo, ['show', TARGET_CONFIG_REF]);
  if (shown.status !== 0) return null;
  // Trailing newlines are stripped exactly as the hook's `$(git show ...)` did: an empty result is
  // "no config to read", never "an empty config object".
  const text = shown.stdout.toString().replace(/\n+$/, '');
  if (text === '') return null;
  let target;
  try {
    target = JSON.parse(text)?.landing?.target;
  } catch {
    // An unparseable config is not a reason to guess a DIFFERENT branch: the hook has always
    // fallen back to the default target here, and the target still has to prove the candidate
    // through Git ancestry below.
    target = undefined;
  }
  return typeof target === 'string' && target !== '' ? target : DEFAULT_TARGET_BRANCH;
}

/** True when `ancestor` is an ancestor of `descendant` (a missing ref is simply not an ancestor). */
function isAncestor(repo, ancestor, descendant) {
  return gitAllowFail(repo, ['merge-base', '--is-ancestor', ancestor, descendant]).status === 0;
}

/** `HEAD` as a commit, or null in an unborn branch (no candidate, not an error). */
function headCommit(repo) {
  const resolved = gitAllowFail(repo, ['rev-parse', '--verify', 'HEAD^{commit}']);
  if (resolved.status !== 0) return null;
  const oid = resolved.stdout.toString().trim();
  return oid === '' ? null : oid;
}

/**
 * Every oid in MERGE_HEAD, in file order. Absent (ENOENT) is `[]`; a present file that cannot be
 * read, is empty, has an empty line or names a commit this repository does not have is a
 * CommitBaseError -- the same rule the hook's snapshot-parent block applies, so a malformed merge
 * state can never be reported as "no base".
 */
function mergeHeadCommits(repo) {
  const located = gitAllowFail(repo, ['rev-parse', '--git-path', 'MERGE_HEAD']);
  if (located.status !== 0) throw new CommitBaseError('could not locate MERGE_HEAD');
  const rawPath = located.stdout.toString().trim();
  if (rawPath === '') throw new CommitBaseError('could not locate MERGE_HEAD');
  // git resolves a RELATIVE --git-path value against the repository's own root, which is exactly
  // what this module's every `git -C <repo>` call does too.
  const mergeHeadPath = rawPath.startsWith('/') ? rawPath : `${repo}/${rawPath}`;
  let content;
  try {
    content = fs.readFileSync(mergeHeadPath, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw new CommitBaseError('MERGE_HEAD is not readable');
  }
  const lines = content.replace(/\n+$/, '').split('\n');
  if (lines.length === 1 && lines[0] === '') throw new CommitBaseError('MERGE_HEAD is empty');
  const oids = [];
  for (const line of lines) {
    if (line === '') throw new CommitBaseError('MERGE_HEAD contains an empty commit id');
    if (!/^[0-9a-fA-F]+$/.test(line)) throw new CommitBaseError('MERGE_HEAD contains an invalid commit id');
    if (gitAllowFail(repo, ['cat-file', '-e', `${line}^{commit}`]).status !== 0) {
      throw new CommitBaseError('MERGE_HEAD names an unknown commit');
    }
    oids.push(line);
  }
  return oids;
}

/**
 * The newest candidate -- HEAD, then each MERGE_HEAD oid -- that is an ancestor of this repo's
 * landing target branch, or '' when no target, no candidate or no read can prove one. Read-only:
 * it runs `git show`, `git rev-parse`, `git cat-file -e` and `git merge-base --is-ancestor` and
 * writes nothing, refs included.
 *
 * MERGE_HEAD is validated FIRST, before the target is even read: a malformed merge state is an
 * error in its own right, not a reason to fall back to a full staged scan.
 */
function resolveCommitBase(repo) {
  const mergeHeads = mergeHeadCommits(repo); // throws CommitBaseError on present-but-broken state
  const target = landingTarget(repo);
  if (target === null) return '';
  const candidates = [];
  const head = headCommit(repo);
  if (head !== null) candidates.push(head);
  candidates.push(...mergeHeads);
  const targetRef = `refs/heads/${target}`;
  let chosen = '';
  for (const candidate of candidates) {
    if (!isAncestor(repo, candidate, targetRef)) continue;
    // Keep the newest: a later candidate the running choice is an ancestor of supersedes it, so the
    // pair never survives as the older of two qualifying bases.
    if (chosen !== '' && !isAncestor(repo, chosen, candidate)) continue;
    chosen = candidate;
  }
  return chosen;
}

module.exports = { resolveCommitBase, landingTarget, CommitBaseError };
