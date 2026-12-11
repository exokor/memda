'use strict';
// REGENERATE A DERIVED FILE ON MAIN'S TIP.
//
// This is the cheapest action the queue owns: a unit whose every path a `landing.regenerate[]` entry owns
// is not reverted and opens no session — the entry's own command is run against the tip, and the result
// lands as an urgent `kind: 'regenerate'` job. It explains why it matters: most held FAILs were
// `doc-lint`, and every one of them is a pure function of the tree.
//
// The command runner is `lib/landing/train.js#runEntriesInWorktree`'s: the entry runs through
// `train.js#runShell` (`/bin/sh -c`, the scrubbed `GIT_*` env of `git.js#childEnv`, plus the `LAND_*`
// contract), in a SCRATCH worktree at the tip — `train.js#addTrainWorktree` / `#removeTrainWorktree`,
// the same pair `regenerateTrain` (:680-700) materializes its train with (cited, never re-implemented).
// Nothing is merged: unlike `regenerateTrain` this runs on the tip itself, so the commit's only parent
// is the tip.
//
// What keeps it honest is the OWNERSHIP CHECK: after the entries run, `git status --porcelain` must name
// only paths the entries' own `paths` globs own (`train.js#globMatch`). Anything else is
// `{ skipped: 'unowned_change' }` — a generator that touched a file nobody declared never lands, because
// a queue that commits undeclared paths is a queue that can hide a real change. No change at all is
// `{ skipped: 'no_change' }`. The commit itself is PLUMBING (`git add -- <owned paths>` in the scratch
// worktree's own index, `write-tree`, `commit-tree -p <tip>`), and the ref is create-only
// (`refs/heads/land-regenerate/<id>`), exactly like `auto-revert.js#buildRevert`/`auto-quarantine.js`.

const queue = require('./queue');
const git = require('./git');
const train = require('./train');

const {
  commonDir, runGitRaw, git: gitOrThrow, gitFailed, revParseOrNull, commitTree, casUpdateRef,
} = git;

// The record contract `bin/land.js`/`submit.js` write — the same constant `auto-revert.js` carries.
const CONTRACT = 1;

// The branch/ref namespace a regenerate job lands from, alongside `land-revert/<jobId>` and
// `land-quarantine/<fixRequestId>`.
const BRANCH_PREFIX = 'land-regenerate';
const REF_PREFIX = 'refs/heads/land-regenerate';

// The generator's own exit text travels on the refusal, bounded so a runaway command's output
// cannot bloat a job record.
const TEXT_MAX = 200;

// One failed run, as the short text the refusal carries.
function failureText(entry, res) {
  const run = String((entry && entry.run) || '');
  let why;
  if (res.timedOut) why = 'timed out';
  else if (res.aborted) why = 'was stopped';
  else if (res.error) why = `could not start (${res.error.message})`;
  else why = `exited ${res.status}${res.signal ? ` (signal ${res.signal})` : ''}`;
  return `${run}: ${why}`.slice(0, TEXT_MAX);
}

// `git status --porcelain` in the scratch worktree, as repo-relative paths — the same parse
// `train.js#runEntriesInWorktree` (:646-656) stages its own owned paths from, including the
// rename/quote handling (`R  old -> new`, a quoted path with special characters).
function statusPaths(dir) {
  const args = ['status', '--porcelain'];
  const res = runGitRaw(dir, args);
  if (res.status !== 0) throw gitFailed(dir, args, res);
  return String(res.stdout || '')
    .split('\n')
    .map((line) => line.trimEnd())
    .filter((line) => line.length > 3)
    .map((line) => {
      const body = line.slice(3);
      const renamed = body.includes(' -> ') ? body.split(' -> ').pop() : body;
      return renamed.startsWith('"') && renamed.endsWith('"') ? renamed.slice(1, -1) : renamed;
    });
}

// The entry that owns `file` (`path` vs the entry's `paths` globs, `train.js#globMatch` — the same
// matcher `config.js` normalizes the entries for).
function ownedBy(entries, file) {
  return entries.some((entry) => (Array.isArray(entry && entry.paths) ? entry.paths : [])
    .some((pattern) => train.globMatch(pattern, file)));
}

function regenerateMessage({ tip, paths }) {
  const tip12 = String(tip || '').slice(0, 12);
  return `land: regenerate ${paths.length} derived path(s) on ${tip12} (auto)\n\n`
    + 'Regenerate-By: land-verifier\n';
}

/**
 * Run every entry's command in a scratch worktree at `tip` and commit exactly the paths the
 * entries own.
 *
 * Returns `{ commit, ref, branch, tree, paths }` on success and `{ skipped: why }` otherwise:
 * `generator_failed: <text>`, `unowned_change` (the run touched a path no entry owns),
 * `no_change` (every entry was a no-op on this tree), `exists` (the CAS ref is already there).
 *
 * @param {string} workdir the runner's checkout
 * @param {{tip: string, entries?: object[], jobId?: string}} input
 */
async function buildRegenerateCommit(workdir, { tip, entries = [], jobId } = {}) {
  if (!tip) return { skipped: 'invalid_input' };
  if (!entries.length) return { skipped: 'no_entries' };
  const id = String(jobId || queue.newJobId());
  const dir = train.trainDirFor(train.trainsRoot(workdir, commonDir(workdir)).dir, id);
  train.addTrainWorktree(workdir, dir, tip, id);
  try {
    for (const entry of entries) {
      // Entries run in ORDER and the next one may depend on the previous one's output (`train.js`
      // #runEntriesInWorktree makes the same choice), so this loop is deliberately sequential.
      // eslint-disable-next-line no-await-in-loop
      const res = await train.runShell(entry.run, {
        cwd: dir,
        extra: { LAND_TRAIN: dir, LAND_BASE: tip, LAND_TIP: tip, LAND_JOB: id },
      });
      if (res.aborted || res.timedOut || res.status !== 0 || res.error) {
        return { skipped: `generator_failed: ${failureText(entry, res)}` };
      }
    }

    const changed = statusPaths(dir);
    const unowned = changed.filter((file) => !ownedBy(entries, file));
    if (unowned.length) return { skipped: 'unowned_change' };
    if (!changed.length) return { skipped: 'no_change' };

    // Stage EXACTLY the owned paths (`train.js#runEntriesInWorktree`: `add -A -- <paths>`), then take the
    // tree from the scratch worktree's own index — plumbing, so no hook and no configured identity beyond
    // the repository's own.
    gitOrThrow(dir, ['add', '-A', '--', ...changed]);
    const tree = gitOrThrow(dir, ['write-tree']).trim();
    const commit = commitTree(dir, tree, [tip], regenerateMessage({ tip, paths: changed }));

    const branch = `${BRANCH_PREFIX}/${id.slice(0, 12)}`;
    const ref = `${REF_PREFIX}/${id.slice(0, 12)}`;
    if (revParseOrNull(workdir, ref) !== null) return { skipped: 'exists' };
    try {
      casUpdateRef(workdir, ref, commit, '');
    } catch (error) {
      // HANDLE: the ref appeared between the check above and this CAS — a second build for the same job
      // id lost the race, which is exactly `exists`.
      if (error && error.code === 'cas_lost') return { skipped: 'exists' };
      throw error; // RETHROW: a real git failure is not a refusal
    }
    return { commit, ref, branch, tree, paths: changed };
  } finally {
    // The scratch worktree is never left behind, on success or on any refusal above.
    train.removeTrainWorktree(workdir, dir);
  }
}

// The queue record a regenerate is enqueued as — `auto-revert.js#buildRevertRecord`'s field
// set with `kind: 'regenerate'`, `priority: 'urgent'` and its own `priorityHistory` reason.
function buildRegenerateRecord({ workdir, commit, ref, branch, entries, verifierTip, id }) {
  const at = queue.nowIso();
  return {
    contract: CONTRACT,
    id: id || queue.newJobId(),
    repo: null,
    branch,
    tip: commit,
    title: `Regenerate ${entries.length} derived-file entr(ies) on main (auto)`,
    titleExplicit: true,
    submittedBy: { session: null, pid: process.pid, cwd: workdir },
    state: 'queued',
    reason: null,
    priority: 'urgent',
    priorityHistory: [{ from: 'normal', to: 'urgent', reason: 'auto_regenerate', via: 'auto_regenerate', at, by: 'land-verifier' }],
    preemptions: 0,
    base: null,
    train: null,
    tree: null,
    verdict: null,
    conflictPaths: [],
    conflictPreview: null,
    overlapWithTarget: [],
    policySource: null,
    runnerPid: null,
    timestamps: { queued: at },
    gateLog: null,
    kind: 'regenerate',
    // What this job exists to rebuild: the entries it ran, the ref it was built on, and the tip whose
    // derived files were stale.
    regenerateOf: { ref, entries, verifierTip: verifierTip || null },
  };
}

function enqueueRegenerate(root, workdir, { commit, ref, branch, entries = [], verifierTip = null, id } = {}) {
  const record = buildRegenerateRecord({ workdir, commit, ref, branch, entries, verifierTip, id });
  queue.enqueue(root, record);
  return record;
}

/**
 * Run the decision's `regenerate` entries on `due.tip` and enqueue ONE urgent
 * `kind: 'regenerate'` job, or `{ skipped: 'generator_failed: …' }` when a generator failed (settle then
 * writes a fix-forward request). Wired into `never-block-settle.js#settle` as its default
 * `deps.regenerate`.
 *
 * @param {{ctx: {root: string, cwd: string}, due: object, decision: object}} input
 * @returns {Promise<{jobId: string, jobs: object[]}|{skipped: string}>}
 */
async function execute({ ctx, due, decision } = {}) {
  const workdir = ctx && ctx.cwd;
  const tip = due && due.tip;
  const entries = Array.isArray(decision && decision.regenerate) ? decision.regenerate : [];
  if (!workdir || !tip) return { skipped: 'invalid_input' };
  if (!entries.length) return { skipped: 'no_entries' };
  // One id for the worktree, the ref and the job record, so the job, its branch and its ref name the
  // same thing.
  const id = queue.newJobId();
  const built = await buildRegenerateCommit(workdir, { tip, entries, jobId: id });
  if (!built || !built.commit) return { skipped: (built && built.skipped) || 'build_failed' };
  const record = enqueueRegenerate(ctx.root, workdir, {
    commit: built.commit, ref: built.ref, branch: built.branch, entries, verifierTip: tip, id,
  });
  return { jobId: record.id, jobs: [{ jobId: record.id, commit: built.commit, ref: built.ref, paths: built.paths }] };
}

module.exports = {
  buildRegenerateCommit,
  buildRegenerateRecord,
  enqueueRegenerate,
  execute,
};
