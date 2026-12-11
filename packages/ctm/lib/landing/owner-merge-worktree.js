'use strict';

// Bind a NAMED owner-merge
// branch to the one existing checkout that has it checked out.
//
// The defect this closes: `readOwnerMergeFacts` resolved an explicitly named ref (`--branch`) but read
// status/policy from the SESSION's cwd, and the handler spawned `land merge --receipt` there.
// `lib/landing/owner-merge.js#receiptRefusal` compares the EXECUTING checkout's current branch against
// the attested branch, so an attested receipt for a branch checked out elsewhere came back
// `cli_refused` without consuming the receipt — while the very same receipt ran fine through the
// canonical CLI in that branch's own checkout.
//
// This module is INTERNAL, not an authority. It decides nothing about who may merge; it answers one
// mechanical question — "which directory has this branch checked out?" — and refuses rather than
// guessing. Owner authority, the receipt format, the CAS ref move and `receiptRefusal` are untouched.
//
// Transport: `git worktree list --porcelain -z` (Git's stable machine format). Fields are NUL
// terminated and a BLANK NUL record ends one worktree, so a path containing spaces or newlines
// survives verbatim — no whitespace splitting, no shell interpolation, no basename/remote inference.
// The runner is the caller's async `git(cwd, argv)` (lib/program/main-divergence.js#createGitRunner);
// this module never imports the synchronous landing git helpers, because it runs on the API path.

const path = require('node:path');

// The three fixed binding codes the route maps to 409 (no receipt, no merge). A genuine git fault is
// NOT one of these: it propagates as its own error and stays the route's 502 `repo_facts_failed`.
const BINDING_CODES = Object.freeze([
  'branch_worktree_unavailable',
  'branch_worktree_ambiguous',
  'branch_worktree_changed',
]);

// `-z` = NUL-terminated records. `worktree list` is read-only and describes every checkout of the
// repository, including linked worktrees, prunable ones and a bare main.
const LIST_ARGS = Object.freeze(['worktree', 'list', '--porcelain', '-z']);

function bindingError(code, message, extra) {
  const error = new Error(message);
  error.code = code;
  if (extra) Object.assign(error, extra);
  return error;
}

// A record with no `worktree` label (the one required field) or with a duplicated label cannot be
// trusted to name a checkout, so it is malformed and the binding is refused.
function emptyRecord() {
  return { path: null, head: null, branch: null, detached: false, bare: false, prunable: false, locked: false, malformed: false };
}

/**
 * Parse `git worktree list --porcelain -z` output into one record per worktree.
 *
 * Framing (Git's own, verified on 2.43): `key value\0…\0` ends a FIELD and one ADDITIONAL blank NUL
 * ends a RECORD, so a record is `worktree /p\0HEAD <sha>\0branch refs/heads/x\0\0`. The value is
 * everything after the FIRST space and is NEVER trimmed — a worktree path may contain spaces and
 * newlines, and the only terminator removed is the NUL Git put there. A label this module does not
 * know is an unknown optional Git field and is kept as "present", never fatal; a duplicated required
 * label (`worktree`, `HEAD`, `branch`) or a record that is not closed by its own blank NUL is
 * malformed.
 *
 * @param {string} output stdout of `git worktree list --porcelain -z`
 * @returns {Array<{path:string|null, head:string|null, branch:string|null, detached:boolean,
 *   bare:boolean, prunable:boolean, locked:boolean, malformed:boolean}>}
 */
function parseWorktreePorcelain(output) {
  const text = typeof output === 'string' ? output : (output === undefined || output === null ? '' : String(output));
  if (!text) return [];
  const records = [];
  let record = null;
  const finish = () => {
    if (!record) return;
    // `worktree <path>` is the one label every record must carry; without it the record names no
    // checkout and nothing may be bound to it.
    if (!record.path) record.malformed = true;
    records.push(record);
    record = null;
  };

  // Git writes each FIELD NUL-terminated and closes a RECORD with an ADDITIONAL blank NUL, so the
  // split's one trailing '' is that closing NUL's artifact and is dropped. Dropping exactly one is
  // what makes the artifact distinguishable from Git's own blank record terminator: a record whose
  // closing field never arrived (a single trailing NUL) is left PENDING below and marked malformed,
  // while only a real blank NUL field finishes a record.
  const fields = text.split('\0');
  if (fields[fields.length - 1] === '') fields.pop();
  for (const field of fields) {
    // An empty field between two NULs is Git's record separator.
    if (!field) {
      finish();
      continue;
    }
    if (!record) record = emptyRecord();
    const space = field.indexOf(' ');
    const label = space === -1 ? field : field.slice(0, space);
    const value = space === -1 ? '' : field.slice(space + 1);
    if (label === 'worktree') {
      if (record.path !== null) record.malformed = true;
      record.path = value;
    } else if (label === 'HEAD') {
      if (record.head !== null) record.malformed = true;
      record.head = value;
    } else if (label === 'branch') {
      if (record.branch !== null) record.malformed = true;
      record.branch = value;
    } else if (label === 'detached') {
      record.detached = true;
    } else if (label === 'bare') {
      record.bare = true;
    } else if (label === 'prunable') {
      record.prunable = true;
    } else if (label === 'locked') {
      record.locked = true;
    }
    // Any other label is an unknown optional Git field: presence is recorded by the record's own
    // fields, and it never makes the record malformed.
  }
  // A trailing record Git never closed with its blank NUL is incomplete framing: fail closed rather
  // than read a partial listing as authoritative.
  if (record) {
    record.malformed = true;
    finish();
  }
  return records;
}

/**
 * The execution checkout for `branch`.
 *
 * No `branch` → the caller's own `cwd`, returned unchanged, with NO worktree listing run (the
 * original behaviour, byte for byte). A named branch → exactly one usable record whose `branch` field
 * is the exact `refs/heads/<branch>`, re-verified by re-reading that candidate's common dir and
 * symbolic HEAD before it is returned. Bare, detached, prunable and malformed records are not usable;
 * missing and multiple matches are typed refusals. A git execution FAULT is never read as "no match":
 * it propagates, so the route keeps answering its existing 502 `repo_facts_failed`.
 *
 * @param {{cwd:string, branch?:string|null, common?:string|null, git:Function}} args `git` is the
 *   async runner from lib/program/main-divergence.js#createGitRunner, called as `git(cwd, argv)`.
 * @returns {Promise<string>} the directory the merge must execute in
 */
async function resolveOwnerMergeWorktree({ cwd, branch = null, common = null, git } = {}) {
  const named = typeof branch === 'string' && branch ? branch : null;
  if (!named) return cwd;
  if (typeof git !== 'function') throw new TypeError('resolveOwnerMergeWorktree needs an async git runner');
  const raw = await git(cwd, [...LIST_ARGS]);
  const records = parseWorktreePorcelain(raw);
  if (records.some((record) => record.malformed)) {
    throw bindingError('branch_worktree_unavailable', `the worktree listing for ${JSON.stringify(named)} is malformed`, { cwd, branch: named });
  }
  const wanted = `refs/heads/${named}`;
  const candidates = records.filter((record) => (
    record.branch === wanted && record.bare !== true && record.detached !== true && record.prunable !== true
  ));
  if (candidates.length === 0) {
    throw bindingError('branch_worktree_unavailable', `no checkout of ${JSON.stringify(common)} has ${JSON.stringify(named)} checked out`, { cwd, branch: named });
  }
  if (candidates.length > 1) {
    throw bindingError('branch_worktree_ambiguous', `${candidates.length} checkouts have ${JSON.stringify(named)} checked out`, { cwd, branch: named });
  }
  const checkout = candidates[0].path;
  // The listing is a snapshot, so both facts the receipt's own guard depends on are re-read in the
  // candidate. A read that SUCCEEDS and disagrees is a binding that CHANGED; a read that FAILS
  // is a genuine git fault and propagates UNCHANGED, so the route keeps its existing 502
  // `repo_facts_failed` — an ENOMEM/EACCES/timeout/max-buffer fault is not evidence about where the
  // branch lives, and dressing it up as `branch_worktree_changed` would hide a real repository fault.
  const candidateCommon = (await git(checkout, ['rev-parse', '--path-format=absolute', '--git-common-dir'])).trim();
  if (!common || path.resolve(candidateCommon) !== path.resolve(common)) {
    throw bindingError('branch_worktree_changed', `${checkout} is not a checkout of ${common}`, { cwd, branch: named });
  }
  let head;
  try {
    head = (await git(checkout, ['symbolic-ref', '-q', '--short', 'HEAD'])).trim();
  } catch (error) {
    // HANDLE: `symbolic-ref -q` exits 1 EXACTLY when HEAD is not a symbolic ref, i.e. the candidate is
    // no longer on the branch the listing named — `branch_worktree_changed`. Anything else is RETHROWn
    // as the git fault it is (see above); a numeric exit 1 is the only code that proves detached HEAD.
    if (error && error.code === 1) {
      throw bindingError('branch_worktree_changed', `cannot re-read the current branch of ${checkout}`, { cwd, branch: named, cause: error });
    }
    throw error;
  }
  if (head !== named) {
    throw bindingError('branch_worktree_changed', `${checkout} is on ${JSON.stringify(head)}, not ${JSON.stringify(named)}`, { cwd, branch: named });
  }
  // Verbatim: no trimming, no resolution — the CLI's own `receiptRefusal` runs in exactly this path.
  return checkout;
}

module.exports = { BINDING_CODES, parseWorktreePorcelain, resolveOwnerMergeWorktree };
