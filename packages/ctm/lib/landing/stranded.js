'use strict';
// The STRANDED SET — the commits on the
// local target branch that are not reachable from `refs/remotes/<remote>/<target>`.
//
// WHY THIS EXISTS: a gated, tested fix can sit on a machine's local target branch and nothing there
// says so — `land status` shows a queue, not the divergence. Every existing helper in this directory walks history
// FIRST-PARENT, which drops a commit that arrived through the second parent of a side merge; the set
// here is a PLAIN `git rev-list <remote>/<target>..<target>` precisely so those show up.
//
// What this module is NOT: it never fetches (no network, `land status` stays a read verb — the
// tracking ref is whatever the last sync left behind), never merges, and never pushes. It spawns git
// through `./git`'s `runGitRaw`, so the GIT_* env scrubbing and `--no-optional-locks` apply.
//
// State: `<root>/stranded-seen.json`, a flat `{ <sha>: firstSeenMs }` map (the queue's own atomic
// writer stamps `contract`, which the reader ignores) following the first-seen ledger pattern of
// `queue.recordMainRed`/`listMainRed`: the FIRST sighting keeps its timestamp, later ones are no-ops,
// and a sha that is no longer stranded is pruned. The file is only rewritten when the set changed, so
// an unchanged repository writes nothing.

const path = require('path');

const state = require('./state');
const { revParseOrNull, runGitRaw } = require('./git');

const SEEN_FILE = 'stranded-seen.json';
const DEFAULT_LIMIT = 50;
const OID_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

function seenPath(root) {
  return path.join(root, SEEN_FILE);
}

function lines(stdout) {
  return String(stdout || '')
    .split('\n')
    .map((line) => line.replace(/\r$/, '').trim())
    .filter(Boolean);
}

// `git <args>` in `workdir`, never throwing on a non-zero exit: a revision the repository does not
// have is "nothing here", not a failed caller. (`runGitRaw` still throws `git_failed` when git itself
// cannot be spawned — `strandedSummary` turns that into a null summary.)
function gitOut(workdir, args) {
  const res = runGitRaw(workdir, args);
  return res.status === 0 ? res.stdout : '';
}

// The first-seen ledger. Anything that is not a `{ <oid>: <finite ms> }` entry (the `contract` stamp
// `state.writeJsonAtomic` adds, a torn file) is ignored: an unreadable ledger is "never seen before",
// which is the safe direction (it can only re-stamp a first-seen time, never lose a set).
function readSeen(root) {
  const data = state.readJsonSafe(seenPath(root));
  const seen = {};
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    for (const [sha, ms] of Object.entries(data)) {
      if (typeof ms === 'number' && Number.isFinite(ms) && OID_RE.test(sha)) seen[sha] = ms;
    }
  }
  return seen;
}

// The read-modify-write goes under the queue's own mutex (`state.withMutex`), exactly as
// `queue.recordMainRed` does, so two `land status` calls can never interleave the ledger.
function writeSeen(root, seen) {
  return state.withMutex(root, () => {
    state.writeJsonAtomic(seenPath(root), seen);
    return seen;
  });
}

/**
 * The stranded set of `workdir`: commits on `refs/heads/<target>` not reachable from
 * `refs/remotes/<remote>/<target>`.
 *
 * @param {object} opts
 * @param {string} opts.workdir  any directory inside the repository (cwd for the git children)
 * @param {string} opts.root     the landing state directory (`<git-common-dir>/landing`)
 * @param {string} [opts.remote] remote-tracking ref to measure against (default `origin`)
 * @param {string} [opts.target] branch to measure (default `main`)
 * @param {Function} [opts.now]  clock, injectable for tests (default `Date.now`)
 * @param {number} [opts.limit]  max items returned, newest first (default 50)
 * @returns {{count:number, oldestAgeMs:number|null, items:Array<{sha:string, subject:string,
 *   firstSeenAt:number, reason:string}>}|null} null when either ref is missing (nothing to measure —
 *   never a throw)
 */
function strandedSet({ workdir, root, remote = 'origin', target = 'main', now = Date.now, limit = DEFAULT_LIMIT } = {}) {
  const remoteRef = `refs/remotes/${remote}/${target}`;
  const localRef = `refs/heads/${target}`;
  // Both ends must exist: with no local target there is nothing that could be stranded, and with no
  // remote-tracking ref there is no baseline to measure against. Either one missing is a null summary
  // ("no stranded set"), never an error — an unconfigured or never-synced repository stays valid.
  if (!revParseOrNull(workdir, remoteRef) || !revParseOrNull(workdir, localRef)) return null;
  // Newest first is git's own default order for both calls below: one `rev-list` for the set (the
  // order the reader sees) and one `log` over the same range as a sha -> subject lookup.
  const shas = lines(gitOut(workdir, ['rev-list', `${remoteRef}..${localRef}`]));
  const subjects = new Map();
  for (const line of gitOut(workdir, ['log', '--format=%H%x00%s', `${remoteRef}..${localRef}`]).split('\n')) {
    const sep = line.indexOf('\u0000');
    if (sep > 0) subjects.set(line.slice(0, sep), line.slice(sep + 1));
  }
  const at = now();
  const previous = readSeen(root);
  const seen = {};
  let changed = false;
  for (const sha of shas) {
    const first = Object.prototype.hasOwnProperty.call(previous, sha) ? previous[sha] : null;
    if (first === null) {
      seen[sha] = at;
      changed = true;
    } else {
      seen[sha] = first;
    }
  }
  // Prune: a sha that left the set is simply not copied into the next ledger. The length comparison
  // catches the pruning-only case (every remaining sha already known) — write only when it changed.
  if (!changed) changed = Object.keys(seen).length !== Object.keys(previous).length;
  if (changed) writeSeen(root, seen);
  // `past_validated`: the sha is not an ancestor of the last validated tip, so no `land sync` can
  // publish it — it has to be validated first. `not_synced`: it IS validated, this box just has not
  // pushed it. ONE `rev-list` over the validated ref answers every sha; a missing ref means nothing
  // was ever validated here, which is the same verdict as "not an ancestor".
  const validatedRef = `refs/landing/validated/${target}`;
  const validated = revParseOrNull(workdir, validatedRef)
    ? new Set(lines(gitOut(workdir, ['rev-list', validatedRef])))
    : null;
  const items = shas.slice(0, limit).map((sha) => ({
    sha,
    subject: subjects.get(sha) || '',
    firstSeenAt: seen[sha],
    reason: validated && validated.has(sha) ? 'not_synced' : 'past_validated',
  }));
  let oldest = null;
  for (const ms of Object.values(seen)) {
    if (oldest === null || ms < oldest) oldest = ms;
  }
  return { count: shas.length, oldestAgeMs: oldest === null ? null : at - oldest, items };
}

/**
 * The `land status` shape: the stranded set, or `null` when there is nothing to measure (see
 * `strandedSet`). This is the never-throwing entry point for a reader — a status payload must not fail
 * because one ref is absent, the state directory is unwritable, or git cannot be spawned at all.
 */
function strandedSummary(opts = {}) {
  try {
    return strandedSet(opts);
  } catch (error) {
    /* expected: not a repository, no git, or unreadable landing state — the status payload reports
       "no stranded set" rather than failing the whole read */
    return null;
  }
}

module.exports = {
  SEEN_FILE,
  DEFAULT_LIMIT,
  strandedSet,
  strandedSummary,
};
