'use strict';
// The RED-VERIFY
// POLICY — what the post-merge verifier does once it has a reproduced culprit.
//
//	Revert ONLY a reproduced, ordinary, already-landed queue job, at most once per run;
//	The revert is a commit whose parent is the verified tip T and whose tree is
//	     `merge-tree --merge-base C T C^1` (C = the culprit's landed commit), put on its own branch and
//	     handed to the queue as an ordinary `kind: 'revert'` job — no worktree, no second writer;
//	Every held verifier FAIL writes the main-red ledger once per NEW identity.
//
// Every switch is read per call (`land-first.autoRevertEnabled()`), never at load, so a long-lived
// runner and a test both see the environment the run started with. Nothing here throws at the CALLER:
// `settleCulprit` catches what it must, and `recordVerifierMainRed` REPORTS rather than throws (the
// ledger is an audit record, never a verdict about main).

const git = require('./git');
const queue = require('./queue');
const landFirst = require('./land-first');
// The ONE ledger-path predicate, so a ledger-only culprit is refused
// here exactly as it is in `never-block.js#decide`'s step 2.
const { isLedgerPath } = require('./never-block');

const { commonDir, openMergeTreeScratch, runGitRaw, revParse, revParseOrNull, commitTree, casUpdateRef, gitFailed } = git;

// The record contract `bin/land.js`/`submit.js` write. Spelled here rather than required from
// `submit.js`, which pulls the CLI in with it.
const CONTRACT = 1;

// `git merge-tree --write-tree` prints the tree oid on a line of its own — located by shape, because a
// merge driver is free to print to stdout (the same rule `git.mergeTree` reads).
const OID_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

// The branch a revert job lands from. Namespaced so it can never collide with a submitter's branch, and
// keyed by the culprit job so a reader can walk the two records to each other.
function revertBranch(jobId) {
  return `land-revert/${jobId}`;
}

function revertRef(jobId) {
  return `refs/heads/${revertBranch(jobId)}`;
}

// A commit that changes NOTHING but
// isolated-ledger files (`never-block.js#isLedgerPath` — any `quarantine.json`, the ratchets, the
// checked-in goldens) is never a revert culprit: reverting it would remove a reviewed ledger write and
// fix no test. `never-block.js#decide` refuses one from git's path map; this is the SAME rule read from
// the commit itself, so every other caller (`culprit.js`'s scan, `merge-first.js`'s legacy path, and the
// `buildRevert` choke point every revert passes through) refuses it too.
//
// A git commit's own change is `<commit>^1..<commit>` (`diff-tree` on a MERGE commit prints nothing
// without the explicit two-tree form; a landed tip is a merge), exactly the first-parent delta
// `never-block-settle.js#pathTouchersFromLog` reads. NEVER throws: a commit git cannot diff is not
// evidence of a ledger-only change, so the caller keeps its ordinary behaviour (returns `[]`).
function commitTouchedPaths(workdir, commit) {
  if (!commit) return [];
  let res;
  try {
    res = runGitRaw(workdir, ['diff-tree', '--no-commit-id', '--name-only', '-r', `${commit}^1`, commit]);
  } catch (error) {
    /* expected: an unreadable commit is not evidence of a ledger-only change — the caller keeps its
       ordinary revert behaviour rather than being handed a fabricated path set */
    return [];
  }
  if (!res || res.status !== 0) return [];
  return String(res.stdout || '').split('\n').map((line) => line.trim()).filter(Boolean);
}

// True ONLY on positive evidence: the commit has at least one changed path and EVERY one is a ledger
// file. An empty/undiffable path set is never read as ledger-only (see `commitTouchedPaths`).
function isLedgerOnlyCommit(workdir, commit) {
  const paths = commitTouchedPaths(workdir, commit);
  return paths.length > 0 && paths.every((file) => isLedgerPath(file));
}

// How an owner-directed merge marks the job records it settles. `owner-merge.js` writes
// `landedBy = { kind: 'owner_merge', receiptId }`; the other two spellings are accepted so a record
// written by an older/other path is still recognised as the owner's own merge.
function isOwnerMerge(job) {
  if (!job) return false;
  const landedBy = job.landedBy;
  if (landedBy && typeof landedBy === 'object' && landedBy.kind === 'owner_merge') return true;
  return job.reason === 'owner_merge' || job.admission === 'owner_merge';
}

// The whole policy, as a pure function of two inputs: the scan's verdict and the job record the
// blamed commit belongs to. Order matters — the flag is the kill switch, and each later reason is
// more specific than the one before it.
//
//   flag_off     LAND_FIRST=0 or LAND_FIRST_REVERT=0 — today's fix-forward path
//   not_found    the scan did not blame a commit (`not_reproduced`/`budget`/`unrunnable`)
//   no_job       the blamed commit has no queue record (another runner landed it, or a hand push)
//   kind_<kind>  a `sync` publish or another `revert` job is never reverted
//   owner_merge  an owner-directed merge is not the queue's to undo
//   not_landed   the record is not `landed` — nothing on main to revert
//   ledger_only  the blamed commit changes NOTHING but ledger files (`culpritFiles`); reverting it
//                would delete a reviewed ledger write and fix no test
function revertDecision({ found, culpritJob, culpritFiles } = {}) {
  if (!landFirst.autoRevertEnabled()) return { revert: false, reason: 'flag_off' };
  if (!found) return { revert: false, reason: 'not_found' };
  if (!culpritJob) return { revert: false, reason: 'no_job' };
  const kind = culpritJob.kind;
  if (kind === 'sync' || kind === 'revert') return { revert: false, reason: `kind_${kind}` };
  if (isOwnerMerge(culpritJob)) return { revert: false, reason: 'owner_merge' };
  if (culpritJob.state !== 'landed') return { revert: false, reason: 'not_landed' };
  if (Array.isArray(culpritFiles) && culpritFiles.length && culpritFiles.every((file) => isLedgerPath(file))) {
    return { revert: false, reason: 'ledger_only' };
  }
  return { revert: true };
}

// The identities a revert commit message names — `kind key`, the same spelling the wake text uses, so a
// `git log` reader and a wake reader are looking at the same words. Strings pass through.
function identityText(identities) {
  const list = (Array.isArray(identities) ? identities : [])
    .map((identity) => {
      if (typeof identity === 'string') return identity;
      if (!identity || typeof identity !== 'object') return '';
      return `${identity.kind || 'check'} ${identity.key || ''}`.trim();
    })
    .filter(Boolean);
  return list.join(', ') || 'a verifier identity';
}

function commitSubject(workdir, rev) {
  const res = runGitRaw(workdir, ['log', '-1', '--format=%s', rev]);
  const subject = res.status === 0 ? String(res.stdout || '').trim() : '';
  return subject || String(rev).slice(0, 12);
}

// The revert commit itself. C = `<commit>` (the culprit's landed commit), P = C^1, T = `<tip>`
// (the tip the verifier gated).
//
//   tree = git merge-tree --write-tree --merge-base=<C> T P
//
// which is T with C's change backed out — a clean three-way merge, no worktree (`git.js`'s own scratch
// recipe, with the explicit merge base `--merge-base=` supplies). The result is committed with parent T
// and put on `refs/heads/land-revert/<jobId>` with a CREATE-ONLY compare-and-swap: a ref that already
// exists is `revert_exists`, never a rewrite of somebody's branch.
//
// Returns `{ ok: true, commit, ref, branch, tree }`, `{ ok: false, reason: 'revert_conflict', paths }`
// or `{ ok: false, reason: 'revert_exists' }`; a real git failure throws (`git_failed`).
async function buildRevert(workdir, { commit, tip, jobId, identities = [] } = {}) {
  // The ONE choke point every revert passes through — a ledger-only
  // culprit is refused here even on a path that never consulted `revertDecision` (`never-block-settle.js`
  // calls this directly), so no caller can revert a reviewed ledger write.
  if (isLedgerOnlyCommit(workdir, commit)) return { ok: false, reason: 'ledger_only' };
  const parent = revParse(workdir, `${commit}^1`);
  const args = ['merge-tree', '--write-tree', '--name-only', `--merge-base=${commit}`, tip, parent];
  const scratch = openMergeTreeScratch(workdir);
  let res;
  try {
    res = runGitRaw(scratch.cwd, [...scratch.args, ...args]);
  } finally {
    scratch.close();
  }
  if (res.status !== 0 && res.status !== 1) throw gitFailed(workdir, args, res);
  const lines = String(res.stdout || '').split('\n').map((line) => line.replace(/\r$/, ''));
  let index = 0;
  while (index < lines.length && !OID_RE.test(lines[index].trim())) index += 1;
  if (index >= lines.length) {
    throw gitFailed(workdir, args, { ...res, stderr: `no tree oid in merge-tree output:\n${res.stdout}` });
  }
  const tree = lines[index].trim();
  const paths = [];
  for (let i = index + 1; i < lines.length; i += 1) {
    if (lines[i] === '') break;
    paths.push(lines[i]);
  }
  if (paths.length) return { ok: false, reason: 'revert_conflict', paths };

  const tip12 = String(tip).slice(0, 12);
  const commit12 = String(commit).slice(0, 12);
  const message = `Revert "${commitSubject(workdir, commit)}"\n\n`
    + `Auto-revert by the land-first verifier: ${identityText(identities)} failed at ${tip12}; `
    + `culprit ${commit12} (job ${jobId}).`;
  const created = commitTree(workdir, tree, [tip], message);
  const ref = revertRef(jobId);
  // Existence first (so an identical re-run still reports `revert_exists` rather than a silent no-op
  // update), then the CAS as the race-safe fence: `old = ''` means "create only".
  if (revParseOrNull(workdir, ref) !== null) return { ok: false, reason: 'revert_exists' };
  try {
    casUpdateRef(workdir, ref, created, '');
  } catch (error) {
    if (error && error.code === 'cas_lost') return { ok: false, reason: 'revert_exists' };
    throw error;
  }
  return { ok: true, commit: created, ref, branch: revertBranch(jobId), tree };
}

// The queue record a revert is enqueued as. The field set is `submit.js#buildJobRecord`'s, written
// out literally here so the queue stays the only reader of it (`submit.js` would pull the CLI in), plus
// the five fields a revert owns: `kind`, `revertOf`, `priority: 'urgent'`, its `priorityHistory` entry
// and the runaway-from fields.
function buildRevertRecord({ workdir, culpritJob, revert, identities = [], verifierTip = null, culpritCommit = null }) {
  const at = queue.nowIso();
  return {
    contract: CONTRACT,
    id: queue.newJobId(),
    repo: culpritJob.repo || null,
    branch: revert.branch,
    tip: revert.commit,
    title: `Revert "${culpritJob.title}" (auto, land-first)`,
    titleExplicit: true,
    submittedBy: { session: null, pid: process.pid, cwd: workdir },
    state: 'queued',
    reason: null,
    // `urgent`, so `sortOrder` puts the revert ahead of the ordinary backlog (the revert is what
    // unbreaks main) — and the audit trail opens with the `from: 'normal'` entry a non-normal level
    // always gets (`submit.js#buildJobRecord`).
    priority: 'urgent',
    priorityHistory: [{ from: 'normal', to: 'urgent', reason: 'auto_revert', via: 'auto_revert', at, by: 'land-first-verifier' }],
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
    kind: 'revert',
    // What this job exists to undo: the culprit job and its landed commit (scanned at the commit this
    // record's own merge base was taken from), the identities that blamed it, and the tip it was
    // reverted from.
    revertOf: { jobId: culpritJob.id, commit: culpritCommit || culpritJob.tip, identities, verifierTip },
  };
}

// Enqueue the revert through the queue's own writer. Returns the queued record (with its position
// resolved by `enqueue`), so a caller can name it on its row and on the culprit's record.
function enqueueRevert(root, workdir, { culpritJob, revert, identities = [], verifierTip = null, culpritCommit = null } = {}) {
  const record = buildRevertRecord({ workdir, culpritJob, revert, identities, verifierTip, culpritCommit });
  queue.enqueue(root, record);
  return record;
}

// ---------------------------------------------------------------------------------------------------
// A REVERT MUST ALSO RE-QUARANTINE WHAT ITS FIX RELEASED.
//
// When a red-fixer fixes a red it lands quarantine RELEASES for the rows that fix covered. If the
// never_block responder later auto-reverts the FIX, those releases stay on main with their fix gone, so
// the released rows go red again at the next verify. The revert is right about the fix and silent about
// the release: the rows the release lifted must come back with the revert.
//
// HOW A RELEASE NAMES ITS FIX -- read by ONE implementation, `tools/quarantine-release-guard.js` (a release
// stamps the red-fixer request ids it and its fix share, or names the fix with a `Quarantine-Release-Fix:`
// trailer). `releasedRowsDependingOn(C)` walks the release commits on `rev` that name `C`, and returns the
// ledger rows each one REMOVED (the `{ledger, entry}` pairs) -- exactly what a companion re-quarantine
// commit must put back. Read-only; NEVER throws (an unreadable ledger or history is an empty answer, so a
// revert is never blocked by this reader).
let releaseGuardCache;
function releaseGuard() {
  if (releaseGuardCache === undefined) {
    try { releaseGuardCache = require('../../../../tools/quarantine-release-guard'); }
    catch (error) {
      /* HANDLE: a runtime snapshot without the repo-root bin/ has no release guard -- no rows to restore */
      if (error && error.code === 'MODULE_NOT_FOUND') releaseGuardCache = null;
      else throw error;
    }
  }
  return releaseGuardCache;
}

function entryIdentity(entry) {
  return `${entry && entry.file}\t${entry && entry.test}`;
}

// The quarantine-ledger paths a commit changed (`diff-tree` first-parent form; the landed release tip is
// an ordinary commit, and a merge's first-parent delta is the ledger change it carried in).
function quarantineLedgersTouched(workdir, commit) {
  const res = runGitRaw(workdir, ['diff-tree', '--no-commit-id', '--name-only', '-r', `${commit}^1`, commit]);
  if (!res || res.status !== 0) return [];
  return String(res.stdout || '').split('\n').map((line) => line.trim()).filter(Boolean)
    .filter((file) => file.split('/').pop() === 'quarantine.json');
}

// The `entries` array of a ledger at `rev`, or null when git cannot read it (never evidence of a removal).
function ledgerEntriesAt(workdir, rev, ledger) {
  const res = runGitRaw(workdir, ['show', `${rev}:${ledger}`]);
  if (!res || res.status !== 0) return null;
  try {
    const doc = JSON.parse(String(res.stdout || ''));
    return doc && Array.isArray(doc.entries) ? doc.entries : null;
  } catch (error) {
    /* expected: an unparsable ledger is never evidence of a removal */
    return null;
  }
}

// The `{ledger, entry}` rows one release commit REMOVED, from every quarantine ledger it changed.
function releaseRemovedRows(workdir, releaseCommit) {
  const rows = [];
  for (const ledger of quarantineLedgersTouched(workdir, releaseCommit)) {
    const before = ledgerEntriesAt(workdir, `${releaseCommit}^`, ledger);
    if (!before) continue;
    const kept = new Set((ledgerEntriesAt(workdir, releaseCommit, ledger) || []).map(entryIdentity));
    for (const entry of before) {
      if (entry && entry.file && entry.test && !kept.has(entryIdentity(entry))) rows.push({ ledger, entry });
    }
  }
  return rows;
}

// Is `shaRef` (a trailer sha, short or full) the same commit as `commit`? Resolved through git, so a
// prefix is compared as the commit it names, never as text.
function sameCommit(workdir, shaRef, commit) {
  const res = runGitRaw(workdir, ['rev-parse', '--verify', '--quiet', `${shaRef}^{commit}`]);
  return res && res.status === 0 && String(res.stdout).trim() === String(commit).trim();
}

/**
 * The quarantine rows that landed releases removed BECAUSE they relied on `commit` -- the rows a revert of
 * `commit` must re-add. A release relies on `commit` when it names it as its fix (a shared red-fixer
 * request id, or a `Quarantine-Release-Fix:` trailer resolving to it), by the ONE rule the release guard
 * reads. Returns `[{ledger, entry, release}]`, newest release first; `[]` when nothing relied on `commit`.
 *
 * Read-only and never throwing: a missing guard, an unreadable ledger or an unreadable history is an
 * empty answer, so no revert is ever blocked by this reader.
 */
function releasedRowsDependingOn(workdir, { commit, rev = 'main' } = {}) {
  try {
    return releasedRowsDependingOnUnsafe(workdir, { commit, rev });
  } catch (error) {
    /* HANDLE: a reader that could not run proves no release relied on this commit (see the doc above) --
       the revert is still enqueued, and the next red re-quarantines the row on its own evidence */
    process.stderr.write(`[auto-revert] releasedRowsDependingOn failed for ${commit}: ${(error && error.message) || error}\n`);
    return [];
  }
}

function releasedRowsDependingOnUnsafe(workdir, { commit, rev = 'main' } = {}) {
  const guard = releaseGuard();
  if (!guard || !commit) return [];
  const commitIds = new Set(guard.parseRedFixerIds(commitSubject(workdir, commit)));
  const log = runGitRaw(workdir, ['log', rev, '--format=%H%x09%s']);
  if (!log || log.status !== 0) return [];
  const out = [];
  for (const line of String(log.stdout || '').split('\n')) {
    const tab = line.indexOf('\t');
    if (tab < 0) continue;
    const sha = line.slice(0, tab);
    const subject = line.slice(tab + 1);
    if (!guard.isReleaseSubject(subject)) continue;
    const body = runGitRaw(workdir, ['log', '-1', '--format=%B', sha]);
    const message = body && body.status === 0 ? String(body.stdout) : subject;
    const names = guard.parseRedFixerIds(message).some((id) => commitIds.has(id))
      || guard.parseReleaseFixShas(message).some((shaRef) => sameCommit(workdir, shaRef, commit));
    if (!names) continue;
    for (const row of releaseRemovedRows(workdir, sha)) out.push({ ...row, release: sha });
  }
  return out;
}

// The main-red ledger, one record per NEW identity. The ledger already exists (`queue.recordMainRed`
// over `<landing>/main-red/`); this is the piece that writes it for a verifier red, which nothing did
// before. The `batchId` is the run that named the identity (`verify-<target>-<tip12>`); lane
// fleet-unstick owns closing these on a later green.
//
// NEVER throws: a ledger write is an audit record, not a verdict about main, and a verifier run must not
// lose its cause row because the ledger could not be written. One `/* REPORT: ... */` catch per record.
function recordVerifierMainRed(root, { identityKeys = [], base = null, batchId = null, jobId = null } = {}) {
  const written = [];
  const failed = [];
  for (const key of Array.isArray(identityKeys) ? identityKeys : []) {
    try {
      const record = queue.recordMainRed(root, { file: key, base, batchId, jobId });
      if (record) written.push(record);
    } catch (error) {
      // HANDLE: the ledger write for this identity is skipped and named on the result — the verifier row
      // still names the identity, and the next held FAIL records it again.
      failed.push({ key, error: (error && (error.code || error.message)) || String(error) });
    }
  }
  if (failed.length) written.failed = failed;
  return written;
}

module.exports = {
  CONTRACT,
  revertBranch,
  revertRef,
  revertDecision,
  // The ledger-only-candidate rule, read from a commit itself (never-block.js
  // reads the same rule from git's path map), and shared with `culprit.js`'s scan.
  commitTouchedPaths,
  isLedgerOnlyCommit,
  buildRevert,
  enqueueRevert,
  recordVerifierMainRed,
  // The RELEASE->FIX link read backwards: the ledger rows a landed release lifted
  // on this commit's account, so a revert can put them back (`never-block-settle.js`'s revert arm).
  releasedRowsDependingOn,
};
