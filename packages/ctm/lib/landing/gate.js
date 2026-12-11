'use strict';
// The train gate and its tree-keyed verdict cache.
//
// The gate runs ONCE, on the train commit, in a locked detached worktree that the queue owns
// (`<repo>/.worktrees/land-<jobId>` when that lives inside the repository and is ignored, else
// `<common-dir>/landing/trains/<jobId>`), with `landing.cachePaths` symlinked in and the GIT_*
// list scrubbed from the child env. A gate that leaves the worktree changed is a FAIL
// (`gate_dirtied_tree`) — a gate is a read-only observer of the tree it is given.
//
// The verdict is cached by (train tree oid, sha256 of the gates array) at
// `landing/verdicts/<tree>.json`, so re-landing the same tree after a `target_dirty` block costs no
// gate run at all. The queue never reruns a failed gate by itself.

const fs = require('fs');
const path = require('path');

const state = require('./state');
const { runGitRaw } = require('./git');
const { gatesHash } = require('./config');
const { boolFlag } = require('../env-flags');
// The ONE quarantine-ledger schema, shared with both projects' runners. The gate adds no
// second schema — it reads the train worktree's `tests/quarantine.json` ledgers through this lib, so
// an expired entry stops quarantining and an evidence-less entry is rejected by the same code the
// runners already use.
// Loaded lazily: the landing runtime pin (lib/landing/runtime-pin.js) snapshots packages/ctm/
// only, so a module-load require of the repo-root bin/ would make gate.js unloadable there and refuse
// every integration through the publication hook. Absent, the quarantine RECORD is skipped (reported).
function loadQuarantineLib() {
  try {
    return require('../../../../tools/quarantine-lib');
  } catch (error) {
    /* HANDLE: MODULE_NOT_FOUND in a runtime snapshot without the repo-root bin/ — the record says so */
    if (error && error.code === 'MODULE_NOT_FOUND') return null;
    throw error;
  }
}
// The QUARANTINE RELEASE FENCE (tools/quarantine-release-guard.js): a train
// may not land a commit that RELEASES a quarantine-ledger entry whose add commit the fence
// (`refs/landing/validated/main`, V) has not yet proved. A commit-msg hook enforces the same rule
// on a staged diff; this half re-runs it over the landed RANGE, so a commit made with `--no-verify`
// cannot slip a release through the queue. ONE implementation: `releaseFenceReason` calls the shared
// module and owns no second copy. Lazy, exactly like `loadQuarantineLib` above (the landing runtime pin
// snapshots packages/ctm/ only, so a load-time require of the repo-root bin/ would make gate.js
// unloadable there and refuse every integration through the publication hook).
function loadReleaseGuard() {
  try {
    return require('../../../../tools/quarantine-release-guard');
  } catch (error) {
    /* HANDLE: MODULE_NOT_FOUND in a runtime snapshot without the repo-root bin/ — the hook half still enforces */
    if (error && error.code === 'MODULE_NOT_FOUND') return null;
    throw error;
  }
}

// The refusal for the range -- `{ reason, ledgers, entries, validated }` -- or null. `base` is the fence V
// the range was built on (`base` stays the fence); `train` is the range tip. A runtime
// without the repo-root bin/ cannot run the check, and a check that cannot run is never a pass — but it is
// also not a repository defect, so the absence is left to the hook half (which every session commit runs)
// rather than failing every landing. `ledgers` are the ledger paths the refusal named, for the caller that
// must HOLD a member on them (the admission half, `lib/landing/quarantine-release-admission.js`); ONE walk
// answers both. The HOLD's own sentence must name two facts -- `entries` (the
// `{ledger}: {file} :: {test}` rows the refusal is about) and `validated` (V, the sha the fence stood on)
// -- so the refuser writes the hold from these fields instead of re-deriving them from the prose text.
// Whether this checkout can run the fence at all (the runtime pin has no repo-root bin/). The queue's
// release-fence sweep asks this through its seam before it trusts a "clean" re-measure.
function releaseGuardAvailable() {
  return loadReleaseGuard() !== null;
}

function releaseFenceRefusal(cwd, { base, train: trainTip, target = 'main' } = {}) {
  const guard = loadReleaseGuard();
  if (!guard || !base || !trainTip) return null;
  const result = guard.checkQuarantineReleaseRange({ cwd, from: base, to: trainTip, target });
  if (result.ok) return null;
  // EVERY arm of a refusal names rows, not just `releases`: the guard's export-layout,
  // whole-file-receipt and fix-revert arms all return `releases: []` and carry their rows in their
  // own field. Reading only `releases` is how a job reached `hold.quarantineRelease.entries: []` with a
  // hold sentence that named nothing (jobs <job-id> and <job-id>) — and how
  // `releaseFenceRefusal`'s callers could not tell "this refusal is about a row you must prove" from
  // "this refusal could not say what it was about". Fold every arm in, in the order the guard reports
  // them; a row that names no entry (`fixReverts`) contributes a sentence but no ledger.
  const rows = [...(result.releases || []), ...(result.exportProofs || []), ...(result.receipts || [])];
  const entries = rows
    .filter((row) => row && row.entry)
    .map((row) => `${row.ledger}: ${row.entry.file} :: ${row.entry.test}`)
    .concat((result.fixReverts || []).map((row) => `fix ${row.sha}${row.subject ? ` (${row.subject})` : ''}: ${row.reason}`));
  return {
    reason: result.reason,
    ledgers: [...new Set(rows.map((row) => row && row.ledger).filter(Boolean))],
    entries,
    validated: result.validated || null,
  };
}

// The refusal reason for the range, or null (the gate's own call site).
function releaseFenceReason(cwd, range) {
  const refusal = releaseFenceRefusal(cwd, range);
  return refusal ? refusal.reason : null;
}

// Does THIS run run the release fence at all? The POST-MERGE
// VERIFIER passes `releaseFence: false` and must: it re-proves a range that ALREADY landed (the fence
// has already been asked before the landing, in `admitMembers`), so a refusal here could not undo the
// landing — it would only mark the verify FAIL with a non-test reason, leave the fence (`validated`) on
// the commit it was already on, and DEADLOCK every later legitimate release behind it. The verifier
// judges tests, and nothing else.
function wantsReleaseFence(ctx) {
  return !(ctx && ctx.releaseFence === false);
}

const train = require('./train');
// (verify-main-0000): the reusable deps tree a mismatched borrow is repaired from
// (`deps-tree.js`). Required here rather than re-exported through `train.js` so that file — already at
// its size ceiling — does not grow for it.
const depsTree = require('./deps-tree');
// The per-invocation
// execution record, and `queue` for the EARLY active metadata it publishes onto EXISTING job records.
// `queue.js` does not require this module, so the edge cannot become a cycle.
const queue = require('./queue');
const executionProgress = require('./execution-progress');
// The ONE module for
// "this run never executed a test". The run is then returned as `{verdict: null, reason:
// UNMEASURED_REASON}` — INCONCLUSIVE, never FAIL — and `merge-first.js`'s non-FAIL hold plus its
// retry bound do the rest. A second clause extends that same classification (a phase that
// exited non-zero having run ZERO tests); both clauses share the one reason word and the one bound.
const verifierUnmeasured = require('./verifier-unmeasured');

function verdictFile(root, tree) {
  return path.join(root, 'verdicts', `${tree}.json`);
}

// THIS run's own bytes — everything written to the log after it was opened for it. A tip
// re-verified in a later process appends to the same file, so the offset is what keeps a stale planner
// failure out of a fresh run's classification. Awaited, never synchronous: this is the main thread and
// `lib/main-thread-lint.js` ledgers every raw sync fs call here. It still never throws — an unreadable
// log resolves to `null` (and only `null`), which can never prove a run unmeasured, so the caller keeps
// today's `gate_failed`; an empty string is not proof either.
async function readRunLog(logFile, fromByte = 0) {
  try {
    const bytes = await fs.promises.readFile(logFile);
    return bytes.slice(Math.max(0, fromByte)).toString('utf8');
  } catch (error) {
    /* REPORT: an unreadable run log loses the unmeasured classification, never the run's verdict */
    return null;
  }
}

// The reason a NON-ZERO exit is recorded with — `gate_unmeasured` when this
// run's own bytes show it measured NOTHING, else today's `gate_failed` byte for byte. Two shapes, both
// read from the run's own window: a test planner that never built a plan, and a phase that
// exited non-zero having run ZERO tests. `plannerCouldNotPlan` stays FIRST, unchanged.
async function exitReason(logFile, logStart, dir) {
  const text = await readRunLog(logFile, logStart);
  if (verifierUnmeasured.plannerCouldNotPlan(text, dir)) return verifierUnmeasured.UNMEASURED_REASON;
  if (verifierUnmeasured.phaseMeasuredNothing(text)) return verifierUnmeasured.UNMEASURED_REASON;
  return 'gate_failed';
}

// The execution record's terminal outcome — `stopped` for a stop, `error` for a throw,
// else `finished` with the gate's own reason as `errorCode` (`gate_unmeasured` included).
function gateOutcome(failure, reason) {
  if (failure) return { state: 'error', errorCode: errorCodeOf(failure) };
  if (reason === 'gate_stopped') return { state: 'stopped', errorCode: 'gate_stopped' };
  return { state: 'finished', errorCode: reason || null };
}

// A recorded PASS is DURABLE. `verdicts/<tree>.json` is REWRITTEN by every gate run
// (`recordVerdict`), so a later load-shaped FAIL on the same tree — the verifier's own FAIL overwriting
// `verdicts/f24bd28….json` is the observed case — used to delete the fence's only non-ref escape
// (`gatedTree`). The PASS therefore also lives in its own sidecar, beside the verdict and the FAIL memo,
// written by the same atomic writer with the same `contract` stamp; nothing ever deletes it.
//
// The sidecar is the same shape as the verdict record (`{contract, tree, verdict, gatesHash, …}`), so
// every reader that validates the record's embedded fields (`runtime-pin.js`'s `proofFor`,
// `proof.js`'s `treeHasProof`) reads it exactly as it read the verdict — both must still match the hash.
function passFile(root, tree) {
  return path.join(root, 'verdicts', `${tree}.pass.json`);
}

// A cached verdict is reusable only when the gates array is byte-identical in meaning (same hash)
// AND the recorded verdict is a PASS. A cached FAIL is evidence, never a decision: replaying it
// would make a tree permanently unlandable after one flake, with no way to retry it short of
// editing the verdict store by hand. FAIL records are still written (see `runGate`).
//
// Was WITHDRAWN by the lead's review, and the reason is worth keeping here: the key is
// `verdicts/<merged tree>.json` — the merged train tree's CONTENT ADDRESS — so a hit is already exact
// and a tip whose merge produced a different tree has no candidate record to compare at all. A
// commit-distance/age window on this store can therefore only EXPIRE a hit; it can never turn the
// misses it was aimed at into reuse, i.e. it cannot make the queue faster, only slower. The window
// (and `lib/landing/gate-cache-window.js`) is gone; `readCachedVerdict` is the exact-key read it has
// always been.
// The durable PASS sidecar is consulted FIRST, so a FAIL that later rewrote the verdict record
// cannot take the tree's cache hit away. The contract ("replays only a PASS") stays literally true —
// both files are read the same way, `gatesHash` included, so a changed gate list invalidates either.
function readCachedVerdict(root, tree, hash) {
  if (!tree || !hash) return null;
  const sidecar = state.readJsonSafe(passFile(root, tree));
  if (sidecar && sidecar.gatesHash === hash && sidecar.verdict === 'PASS') return sidecar;
  const raw = state.readJsonSafe(verdictFile(root, tree));
  if (!raw) return null;
  if (raw.gatesHash !== hash) return null;
  if (raw.verdict !== 'PASS') return null;
  return raw;
}

// The verdict record is rewritten on EVERY run (that is the FAIL memo's whole reason to be a file of its
// own). A PASS additionally writes the durable sidecar; a FAIL/INCONCLUSIVE writes only the verdict
// record and leaves any earlier PASS sidecar in place (a later FAIL never deletes a PASS).
function recordVerdict(root, entry) {
  state.writeJsonAtomic(verdictFile(root, entry.tree), { contract: state.CONTRACT, ...entry });
  if (entry.verdict === 'PASS') {
    state.writeJsonAtomic(passFile(root, entry.tree), { contract: state.CONTRACT, ...entry });
  }
  return verdictFile(root, entry.tree);
}

// WHICH KIND of run a verdict
// row records. The confusion was two pre-land job-gate PASSes (`jobId <job-id>`)
// read as post-merge verifier passes, because both kinds share `verdicts/<tree>.json` and named no
// role. A post-merge verifier run is minted `verify-<target>-<tip12>` (`merge-first.js#verifierJobId`);
// every other row is a pre-land JOB gate (its id is the queue's own ULID). Additive labelling only: a
// reader treats a MISSING role as legacy and never fails on it, and no decision reads this field.
const VERIFY_JOB_ID_RE = /^verify-.+-\w+$/;

/** `'post_merge_verify'` for a `verify-<target>-<tip12>` run id, `'job_gate'` for everything else. */
function verdictRole(jobId) {
  return typeof jobId === 'string' && VERIFY_JOB_ID_RE.test(jobId) ? 'post_merge_verify' : 'job_gate';
}

// The verdict store's row for one finished run — what `runGate` hands `recordVerdict`. Kept OUT of
// `runGate` because the function-size ratchet budgets that function (200 own-lines against a base of
// 189) and this is the shape of a record, not gate logic: with the literal inlined, `runGate` measures
// 201 own-lines and fails the lint, which is exactly the case the extraction exists for.
//
// `target` is the train base the verdict was taken on and `tip` the job's own tip. Both are ADDITIVE
// and are harmless attribution on a verdict row; a
// record written by an older binary simply carries neither. `role` is its own additive label
// (`verdictRole`); a row written by an older binary carries none.
function verdictRow({ built, job, verdict, hash, seconds, logFile, reason }) {
  return {
    tree: built.tree,
    verdict,
    gatesHash: hash,
    at: new Date().toISOString(),
    seconds,
    jobId: job.id,
    role: verdictRole(job.id),
    logPath: logFile,
    reason,
    target: built.base,
    tip: job.tip,
  };
}

// The FAIL memo. A cached PASS is a decision and is replayed
// for free; a cached FAIL is not, because replaying the FIRST fail would make a tree permanently
// unlandable after one flake. But "never replay a FAIL" is the other extreme, and it is what the
// damage came from: one batch was re-gated many times on the same failing lint line, because a
// train whose remainder was requeued unchanged (withdrawn, preempted, stopped, base_broken,
// gate_inconclusive) rebuilds the SAME tree and pays for the SAME verdict again.
//
// So the FAIL is replayed — ONCE — and the record is the counter:
//   * run 1  : the gate runs, FAILs, `regates` = 1 (`bumpFailMemo` inside `runGate`);
//   * run 2  : `regates` = 1 < FAIL_MEMO_MAX_RUNS, so the gate runs again (a flake gets its retry) and
//              `regates` = 2;
//   * run 3+ : `regates` >= FAIL_MEMO_MAX_RUNS — the caller replays the recorded FAIL, no gate spawns.
// A tree that PASSes never reaches here (`readCachedVerdict` claims it first, and `readFailMemo`
// refuses anything that is not `verdict === 'FAIL'`).
//
// The memo lives BESIDE the verdict record — the same `verdicts/` directory, the same atomic writer,
// the same `contract` stamp — but in a file of its own, because `recordVerdict` REWRITES the verdict
// record on every gate run and a counter stored on it would be reset by the very run it is counting.
// `identities` is the failure summary this base has today (`{ reason, dirtyPaths }`); soon it carries
// real failure identities. `LAND_FAIL_MEMO=0` disables the whole thing (the caller stops
// consulting it; the counter is still recorded, so turning the flag back on is enough).
const FAIL_MEMO_MAX_RUNS = 2;

function failMemoEnabled() {
  return boolFlag('LAND_FAIL_MEMO', true);
}

function failMemoFile(root, tree) {
  return path.join(root, 'verdicts', `${tree}.fail-memo.json`);
}

// `{ verdict:'FAIL', regates, identities, reason, logPath, seconds, at }` for this exact (tree, hash),
// or null when the store holds no FAIL for it. A record with no readable counter reads as 1 — the
// first FAIL — so an older binary's record is one run, never a replayed failure.
function readFailMemo(root, tree, hash) {
  if (!tree || !hash) return null;
  const raw = state.readJsonSafe(failMemoFile(root, tree));
  if (!raw || raw.gatesHash !== hash || raw.verdict !== 'FAIL') return null;
  return {
    verdict: 'FAIL',
    regates: Number.isInteger(raw.regates) && raw.regates > 0 ? raw.regates : 1,
    identities: raw.identities === undefined ? null : raw.identities,
    reason: raw.reason === undefined ? null : raw.reason,
    logPath: raw.logPath === undefined ? null : raw.logPath,
    seconds: typeof raw.seconds === 'number' ? raw.seconds : null,
    at: raw.at === undefined ? null : raw.at,
  };
}

// One more recorded FAIL for this (tree, hash): the counter the caller compares against
// FAIL_MEMO_MAX_RUNS. `identities` is the deciding run's failure record — `{ reason, dirtyPaths }` from
// `runGate` today, and later the real failure identities — and it is what `readFailMemo` gives back, so a
// replayed FAIL carries the same reason, log and seconds as the run it replaces. Everything the record
// already carries for the SAME (tree, hash) is preserved (a later run that names none does not erase
// the run that decided), and a record for a DIFFERENT hash starts over at 1: a changed gate list is a
// different question and gets its own two runs.
function bumpFailMemo(root, tree, hash, identities = null) {
  if (!tree || !hash) return null;
  return state.withMutex(root, () => {
    const file = failMemoFile(root, tree);
    const raw = state.readJsonSafe(file);
    const same = Boolean(raw) && raw.gatesHash === hash && raw.verdict === 'FAIL';
    const carried = same ? raw : {};
    const regates = same && Number.isInteger(raw.regates) && raw.regates > 0 ? raw.regates + 1 : 1;
    const named = identities && typeof identities === 'object' ? identities : {};
    const decision = (key) => (named[key] !== undefined ? named[key] : (carried[key] !== undefined ? carried[key] : null));
    const next = {
      contract: state.CONTRACT,
      ...carried,
      tree,
      verdict: 'FAIL',
      gatesHash: hash,
      regates,
      identities: identities === null || identities === undefined ? (carried.identities === undefined ? null : carried.identities) : identities,
      reason: decision('reason'),
      logPath: decision('logPath'),
      seconds: decision('seconds'),
      at: decision('at'),
    };
    state.writeJsonAtomic(file, next);
    return next;
  });
}

// `landing.cachePaths` are validated to be git-ignored in the config directory, but a train tree is
// the target's content, not the config directory's, so the exclusion is written into the train
// worktree's own `info/exclude` as well — and, as the authority, applied as a path filter on the
// post-gate status (see `cacheDirt`).
function excludeCachePaths(dir, cachePaths) {
  if (!cachePaths.length) return null;
  const res = runGitRaw(dir, ['rev-parse', '--path-format=absolute', '--git-path', 'info/exclude']);
  if (res.status !== 0) return null;
  const file = res.stdout.trim();
  const lines = cachePaths.flatMap((rel) => [`/${rel}`, `/${rel.replace(/\/+$/, '')}/`]);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let existing = '';
  try {
    existing = fs.readFileSync(file, 'utf8');
  } catch (error) {
    /* expected: the worktree's info/exclude has never been written — start from empty */
    existing = '';
  }
  const have = new Set(existing.split('\n'));
  const missing = lines.filter((line) => !have.has(line));
  if (missing.length) fs.appendFileSync(file, `${existing && !existing.endsWith('\n') ? '\n' : ''}${missing.join('\n')}\n`);
  return file;
}

function isUnderCachePath(file, cachePaths) {
  return cachePaths.some((rel) => {
    const clean = rel.replace(/\/+$/, '');
    return clean !== '' && (file === clean || file.startsWith(`${clean}/`));
  });
}

// Everything `git status --porcelain` reports about the train worktree EXCEPT the cache paths we
// linked in ourselves. Non-empty means the gate dirtied the tree.
function cacheDirt(dir, cachePaths) {
  const res = runGitRaw(dir, ['status', '--porcelain']);
  if (res.status !== 0) return [`status_failed: ${String(res.stderr || '').trim()}`];
  return res.stdout
    .split('\n')
    .map((line) => line.trimEnd())
    .filter((line) => line.length > 3)
    .map((line) => {
      const body = line.slice(3);
      const renamed = body.includes(' -> ') ? body.split(' -> ').pop() : body;
      return renamed.startsWith('"') && renamed.endsWith('"') ? renamed.slice(1, -1) : renamed;
    })
    .filter((file) => !isUnderCachePath(file, cachePaths));
}

// A dirt
// verdict is an OBSERVATION, so the log has to say what was actually left behind. Observed once in 41
// landing logs: git 2.52 killed by a signal while an external merge driver ran left its three
// `.merge_file_XXXXXX` (%O/%A/%B) temps in the train worktree top — created with `xmkstemp` relative to
// git's working directory and unlinked only on a normal return (merge-ll.c) — and the log kept only the
// names. Those files name the ledger being merged and their mtime places the merge inside or outside the
// gate's own run; this is the instrumentation that makes the next occurrence diagnosable.
//
// Nothing here changes the outcome: the dirt is still a FAIL (`gate_dirtied_tree`), the files are still
// neither deleted nor filtered out of `cacheDirt` (a sweep would hide the evidence, an anti-goal).
const DIRT_EVIDENCE_MAX_PATHS = 20;
const DIRT_HEAD_BYTES = 160;
// git's own spelling of the merge-driver temporaries (`xmkstemp(".merge_file_XXXXXX")`, merge-ll.c):
// six alphanumerics, in the worktree top. Only a basename matching this gets any content recorded.
const MERGE_FILE_RE = /^\.merge_file_[A-Za-z0-9]{6}$/;

function statKind(stat) {
  if (stat.isFile()) return 'file';
  if (stat.isDirectory()) return 'dir';
  if (stat.isSymbolicLink()) return 'symlink';
  return 'other';
}

// The content HEAD of a merge-driver temporary, and only its head: the file is a %O/%A/%B blob whose
// first bytes name the ledger being merged. Opened/read/closed rather than `readFileSync` so a 1 GB
// stray costs DIRT_HEAD_BYTES, and decoded as UTF-8 so `JSON.stringify` escapes whatever control bytes
// the blob contains. `undefined` means "no content to report" — never a throw.
function readDirtHead(full) {
  let fd = null;
  try {
    fd = fs.openSync(full, 'r');
    const buf = Buffer.alloc(DIRT_HEAD_BYTES);
    const read = fs.readSync(fd, buf, 0, DIRT_HEAD_BYTES, 0);
    return buf.subarray(0, read).toString('utf8');
  } catch (error) {
    /* expected: the path went away (or is unreadable) between the status and this open — no head is a complete answer (HANDLE: report nothing rather than throw) */
    return undefined;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch (error) {
        /* expected: EBADF — the fd is already closed and nothing is left to release (HANDLE: ignore) */
      }
    }
  }
}

// One `[gate] dirt:` record for one path `cacheDirt` reported. NEVER throws: this runs while the gate
// result is already a FAIL, and an exception here would replace `gate_dirtied_tree` with a crash inside
// the one log line that exists to explain it. `cacheDirt`'s own `status_failed: <stderr>` sentinel is
// passed through as its own kind rather than lstat'ed — it is not a path.
function dirtEvidence(dir, relPath) {
  if (String(relPath).startsWith('status_failed:')) return { path: relPath, kind: 'status_failed' };
  let stat;
  try {
    stat = fs.lstatSync(path.join(dir, relPath));
  } catch (error) {
    if (error && error.code === 'ENOENT') return { path: relPath, kind: 'missing' };
    /* expected: any other lstat failure (EACCES, ELOOP, a vanished parent) is reported, not fatal (HANDLE: the code is the evidence) */
    return {
      path: relPath,
      kind: 'error',
      code: error && error.code ? error.code : String((error && error.message) || error),
    };
  }
  const kind = statKind(stat);
  const evidence = {
    path: relPath,
    kind,
    size: stat.size,
    mtime: stat.mtime.toISOString(),
    birthtime: stat.birthtime.toISOString(),
  };
  if (kind === 'file' && MERGE_FILE_RE.test(path.basename(relPath))) {
    const head = readDirtHead(path.join(dir, relPath));
    if (head !== undefined) evidence.head = head;
  }
  return evidence;
}

// The window comes first (so an mtime can be placed against the gate's own run), then at most
// DIRT_EVIDENCE_MAX_PATHS records, then one line naming how many were not shown — a path count is not
// evidence, and a dirt of ten thousand paths must not fill the job log.
function writeDirtEvidence(write, dir, paths) {
  const shown = paths.slice(0, DIRT_EVIDENCE_MAX_PATHS);
  for (const relPath of shown) write(`[gate] dirt: ${JSON.stringify(dirtEvidence(dir, relPath))}`);
  if (paths.length > shown.length) write(`[gate] dirt: … ${paths.length - shown.length} more`);
}

function linkCachePaths(dir, sourceDir, cachePaths) {
  // The base rerun materializes its own worktree and needs exactly the same cache
  // symlinks, so the implementation lives in `train.js` (which `gate.js` already depends on, and
  // the reverse dependency would be a cycle) and this is the one spelling of it.
  return train.linkCachePaths(dir, sourceDir, cachePaths);
}

// (verify-main-0000): the train tree borrows the integrator checkout's install
// through `linkCachePaths`. When main's lockfile moves a package and nobody re-installs that shared
// checkout, the train tree's manifest and its borrowed install disagree and the gate's `deps` phase
// fails in ~1 s on a mismatch that tested nothing. This runs the gate's OWN deps verdict against the
// train tree and, on a mismatch, relinks its cache paths from a REUSABLE deps tree built from the
// tree's own lockfile (the whole mechanism lives in `deps-tree.js#ensureTreeDeps`; this is the one
// seam, like `linkCachePaths`). The gate still decides its own verdict: an unrepairable mismatch is
// left to the `deps` phase exactly as today (and `fence-decision.js` then names it `deps_env`).
//
// The build is bounded by this timeout (and the run's own abort signal), the same way every other
// gate step is: a hung npm never outlives its bound.
const DEP_MATERIALIZE_TIMEOUT_MS = 20 * 60 * 1000;

function ensureTreeDeps(dir, cachePaths, write, opts = {}) {
  return depsTree.ensureTreeDeps(dir, {
    cachePaths: Array.isArray(cachePaths) ? cachePaths : [],
    log: write,
    signal: opts.signal,
    timeoutMs: opts.timeoutMs,
  });
}

// The test files a FAILING gate log names, and whether the failure is a lint
// one. The runner reruns these on the base commit to separate a broken main from a broken branch.
// The parser itself lives in `train.js` beside the base rerun that consumes it (this module already
// requires `train.js`, so the dependency cannot be reversed) and is re-exported here, next to the
// gate whose log format it reads.
const { failedFilesFromLog } = train;

// What the landing gate does with quarantine TODAY: nothing
// of its own — the gate runs `config.gates[].run` in the train worktree, and those runners
// (`packages/ctm/bin/run-test-suite.js`, `packages/agent/tests/run-hermetic.js`) already honour the
// ledger through the shared `tools/quarantine-lib.js`. So the SKIP is not missing. What is missing is
// the gate's own record of it: no artifact says which identities were quarantined for this run, so a
// reader of the job cannot tell "the file passed" from "the file was waved through".
//
// This adds exactly that, and nothing else:
//   * the ledger is read through the SAME lib the runners use, so its schema, its expiry rule (an
//     entry past `expires` stops quarantining) and its evidence rule (a non-string/empty `evidence`
//     is a schema failure) are not re-implemented here;
//   * the identities are DEDUPED, so one identity is recorded at most once per run, whatever the
//     ledger's shape and however many ledgers the run read;
//   * anti-goal: nothing here auto-quarantines. A flake count never creates an entry — only a
//     `tests/quarantine.json` entry can, and it can only come from the repository's own tree.
//
// A ledger that fails the schema quarantines NOTHING (its identities are dropped and the reason is
// carried): failing the landing gate over a malformed ledger would trade a visible, logged defect for
// a wedged queue, and the runners already fail the RUN for the same file, which is where that verdict
// belongs. A failing ledger never hides its siblings either — each is read on its own.
const QUARANTINE_LEDGER_REL = path.join('tests', 'quarantine.json');
const QUARANTINE_MAX_IDENTITIES = 20;
const QUARANTINE_SKIP_DIRS = new Set(['.git', 'node_modules']);

// WHICH ledgers one run reports. The lib's convention is `<project>/tests/quarantine.json`, so a
// workspace repository keeps one per project (this repository: packages/ctm/ and packages/agent/) and a
// single-project checkout keeps one at the top. Discovery is bounded to the worktree root and ONE level
// below it — a readdir and a stat per candidate, never a walk — so it cannot turn a gate run into a
// filesystem tour, and it never leaves the train worktree the gate owns. It is ASYNC on purpose: the
// CTM main-thread lint forbids a new blocking fs call outside the exemptions ledger, and a bookkeeping
// read has no business blocking the runner's loop.
async function discoverQuarantineLedgers(dir, { stat = fs.promises.stat } = {}) {
  if (!dir) return [];
  const at = (base) => path.join(base, QUARANTINE_LEDGER_REL);
  const isLedger = async (file) => {
    try {
      return (await stat(file)).isFile();
    } catch (error) {
      /* expected: no ledger at this candidate path — the lib reads a missing file as an empty ledger */
      return false;
    }
  };
  const found = [];
  if (await isLedger(at(dir))) found.push(at(dir));
  let entries = [];
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch (error) {
    /* REPORT: an unreadable worktree is not a quarantine decision — the ledgers found so far stand and
       the caller records what it has (HANDLE: no throw from a bookkeeping read). */
    return found;
  }
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory() || QUARANTINE_SKIP_DIRS.has(entry.name) || entry.name.startsWith('.')) continue;
    if (await isLedger(at(path.join(dir, entry.name)))) found.push(at(path.join(dir, entry.name)));
  }
  return found;
}

// `[{ identity, file, test, owner, expires }]`, one row per distinct `<file> :: <test>`. The identity
// spelling is `quarantine-lib.js`'s own (`quarantineKey` with the `\t` shown as ` :: `), so a reader
// can match a record here against a ledger entry by eye.
function quarantineIdentities(entries, quarantineLib = loadQuarantineLib()) {
  const seen = new Set();
  const out = [];
  for (const entry of Array.isArray(entries) ? entries : []) {
    if (!entry || typeof entry !== 'object') continue;
    const key = quarantineLib.quarantineKey(entry.file, entry.test);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ identity: `${entry.file} :: ${entry.test}`, file: entry.file, test: entry.test, owner: entry.owner, expires: entry.expires });
  }
  return out;
}

// One run's quarantine record: `{ ledgers, skipped, expired, errors }`. `skipped` is the ACTIVE set
// (an expired entry is in `expired`, never in `skipped`) and `errors` carries a schema failure
// verbatim, `<ledger>: <message>` per rejected file (an evidence-less entry is rejected, so
// nothing is quarantined and the reason is reported rather than swallowed). `skipped` is deduped
// ACROSS ledgers by identity — "at most once per run".
async function readGateQuarantine(dir, { now = new Date(), ledgers = null } = {}) {
  const quarantineLib = loadQuarantineLib();
  if (!quarantineLib) return { ledgers: [], skipped: [], expired: [], errors: ['tools/quarantine-lib.js is not in this runtime; no quarantine record'] };
  const paths = Array.isArray(ledgers) && ledgers.length ? ledgers : await discoverQuarantineLedgers(dir);
  const skipped = new Map();
  const expired = new Map();
  const errors = [];
  for (const ledger of paths) {
    let data;
    try {
      data = quarantineLib.loadQuarantine(ledger, { now });
    } catch (error) {
      /* REPORT: a ledger that cannot be read/validated quarantines nothing for this run — the runners
         fail the RUN for the same file, and the gate records why it waved nothing through. */
      errors.push(`${ledger}: ${error && error.message ? error.message : String(error)}`);
      continue;
    }
    for (const row of quarantineIdentities(data.entries, quarantineLib)) if (!skipped.has(row.identity)) skipped.set(row.identity, { ...row, ledger });
    for (const row of quarantineIdentities(data.expired, quarantineLib)) if (!expired.has(row.identity)) expired.set(row.identity, { ...row, ledger });
  }
  const byIdentity = (map) => [...map.values()].sort((a, b) => a.identity.localeCompare(b.identity));
  return { ledgers: [...paths], skipped: byIdentity(skipped), expired: byIdentity(expired), errors };
}

// The one job-log line per run ("the gate skips it once per run and records the skip"). Bounded
// like the dirt evidence — a ledger is repository data and must not be able to fill the job log — and
// silent when there is nothing to record, so a repository that never quarantined anything reads
// exactly as it did before this change.
function writeQuarantineRecord(write, record) {
  for (const failure of record.errors || []) write(`[gate] quarantine: ${JSON.stringify({ error: failure })}`);
  if (!record.skipped.length && !record.expired.length) return;
  const shown = record.skipped.slice(0, QUARANTINE_MAX_IDENTITIES);
  write(`[gate] quarantine: ${JSON.stringify({
    ledgers: record.ledgers,
    skipped: shown,
    ...(record.skipped.length > shown.length ? { skippedOmitted: record.skipped.length - shown.length } : {}),
    expired: record.expired,
  })}`);
}

// The run's quarantine record: read the TRAIN worktree's ledgers (the tree the gate's own commands run
// against, so they are the ledgers those commands honour — see `discoverQuarantineLedgers`) and write
// the one line. Kept out of `runGate` itself —
// the function-size ratchet budgets that function, and this is bookkeeping, not gate logic. It decides
// nothing: a read failure is reported, and no gate is skipped, reordered or failed because of it. It
// is deliberately NOT a `telemetry.phase`: the execution record's phase list is the gate's own work,
// and adding a phase would change what every existing reader sees for every run.
async function recordRunQuarantine(ctx, dir, write) {
  const record = await readGateQuarantine(dir, { now: new Date(ctx.now === undefined ? Date.now() : ctx.now) });
  writeQuarantineRecord(write, record);
  return record;
}

// Returns `{ verdict, reason, seconds, dirtyPaths, logPath, hash, selection, shadow }`;
// `verdict` is 'PASS' or 'FAIL', `reason` is null on PASS, `selection` is the `--selection-out`
// object (null when the gate wrote none or wrote something unparseable), and `shadow` is the
// merge-delta measurement (null when the runner asked for none). Async because gates are: the
// runner must stay responsive (the lease heartbeat is an interval) and gate output goes straight
// into the job log file.
//
// `ctx.signal` is the job's AbortSignal. An aborted entry stops the loop with
// `reason: 'gate_stopped'`, skips the dirt check and records NO verdict — only PASS is ever
// replayed, so a recorded FAIL would sit there as a real failure the `land inspect` reader would
// report, and a stopped gate is not a failure. The train worktree is still removed (the `finally`).
//
// `ctx.onTrainReady` is an optional `async (dir) => any` the runner
// uses to take its SHADOW merge-delta measurement. It is called ONCE, after the train worktree exists
// and its cache paths are linked, and BEFORE the gates run — so the two planner passes see the tree the
// gates will see — and its return value comes back as `result.shadow`. A throw is caught and recorded
// as `{ mode: 'fallback', reason: 'plan_error', detail }`: the measurement is an observation, and no
// gate might ever be failed, skipped or reordered because of it.
// The fail-fast cut, in the configured command. `--fail-fast` stops the gate
// at the first failing phase, so the later phases never ran and a base-red reading taken from that run
// is incomplete. `noFailFast` (below, `runGate`) asks for the SAME command with exactly this argument
// removed — the argument, matched with the space that separates it, never a substring of a path — so a
// repository whose gate has no such flag is unaffected, byte for byte.
const FAIL_FAST_ARG = ' --fail-fast';

function withoutFailFast(command) {
  return String(command).split(FAIL_FAST_ARG).join('');
}

// The OTHER direction — ADDING the cut to a clean fence's run. The flag
// is appended only to a command that actually invokes the commit gate (`tools/test-gate.sh`); a
// single-phase sentinel or a project lint would fail on an unknown flag instead of running shorter, and
// an entry that already carries `--fail-fast` is never given a second one. (Matched on the script NAME,
// so a `bash tools/test-gate.sh … --root "$LAND_TRAIN"` invocation qualifies whatever its arguments are.)
const TEST_GATE_SCRIPT_RE = /\btools\/test-gate\.sh\b/;

function withFailFast(command) {
  const text = String(command);
  if (text.includes('--fail-fast')) return text;
  return TEST_GATE_SCRIPT_RE.test(text) ? `${text}${FAIL_FAST_ARG}` : text;
}

// The ONE command a gate entry runs. `noFailFast` WINS if both are set: asking to remove a cut is the
// strictly safer request, and the two only ever meet on a re-gate that must run every phase.
function gateCommand(run, { noFailFast = false, failFast = false } = {}) {
  if (noFailFast) return withoutFailFast(run);
  return failFast ? withFailFast(run) : run;
}

// Publish this invocation's ACTIVE metadata onto the job records it covers —
// `base`/`train`/`tree`/`gateLog` plus the additive `gateExecution` summary — so a reader during a
// long gate sees the work instead of `null` (the read that started this module), and again when the
// invocation is finished so the record's own state is the last word.
//
// Both writes happen inside ONE `state.withMutex` hold that re-reads each job (`queue.readJob`) and
// writes it back (`queue.writeJob`), so the state/id decision below cannot race another writer.
// `queue.updateJob` is deliberately NOT used here: it takes that same, non-reentrant mutex itself.
// Ownership is decided by invocation ID, never by a clock — a clock can run backwards, stand still
// or be injected, and none of that may decide which run owns a job record.
//
// `mode` is the rule applied to the id already on the record:
//   * `claim` — this invocation is STARTING. No summary, or a summary naming a COMPLETED invocation,
//     is claimed; that is how a re-gate replaces the id of the run before it. A summary naming
//     another invocation that is still RUNNING is refused, because overwriting it would hide live
//     work — unless the caller names that id in `expectedPrev`, which is the explicit CAS that says
//     "I know whose record this is and I am taking it".
//   * `finish` — this invocation is DONE, and is written only when the record's summary is its own
//     id, so an older invocation finishing late can never regress a newer one's completion onto it.
//     A missing or cleared summary is left untouched: a finish completes a claim, it never makes one.
//
// Only an EXISTING record that is still `in_progress` is touched: no synthetic job is created, and a
// queued, skipped or terminal member — one stopped while the train was being built, say — is never
// mutated (the terminal-state check is INSIDE the same hold).
function recordExecutionOnJobs(root, execution, { mode = 'claim', expectedPrev = null } = {}) {
  const patch = {
    base: execution.base,
    train: execution.train,
    tree: execution.tree,
    gateLog: execution.logPath,
    gateExecution: executionProgress.summaryOf(execution),
  };
  return state.withMutex(root, () => {
    for (const id of execution.memberIds) {
      const job = queue.readJob(root, id);
      if (!job || job.state !== 'in_progress') continue;
      const existing = job.gateExecution;
      if (mode === 'finish') {
        // A finish COMPLETES a claim, it never makes one: without a summary that already carries this
        // invocation's id there is nothing to complete, so the record is left exactly as it is — an
        // absent/cleared summary is never re-created, and a stale writer (older id) never regresses a
        // newer invocation's record, equal or backward clocks included. Ownership is the id, not time.
        if (!existing || existing.id !== execution.id) continue;
      } else if (existing && existing.id !== execution.id) {
        const ownedByOther = executionProgress.isActiveExecution(existing) && existing.id !== expectedPrev;
        if (ownedByOther) continue;
      }
      queue.writeJob(root, { ...job, ...patch });
    }
  });
}

function errorCodeOf(error) {
  if (error && typeof error.code === 'string' && error.code) return error.code;
  return 'internal_error';
}

// The execution-evidence plumbing for ONE gate invocation, kept out of
// `runGate` itself — the function-size ratchet budgets that function and this is bookkeeping, not
// gate logic. Every call here is failure-tolerant ON PURPOSE: a telemetry write that fails is
// recorded and reported, but can never stop the gate's own work — in particular the cleanup that
// removes the train worktree and closes the log fd. A null record (the initial persist itself
// failed) simply means "no evidence", and the error is still surfaced by the caller.
//
// `execDeps` is this invocation's injectable clock/id source; `report(text)` appends one line to the
// job log while its fd is open.
function executionTelemetry(execDeps, report) {
  let execution = null;
  let instrumentationError = null;
  const note = (error) => {
    if (!instrumentationError) instrumentationError = error;
    try {
      report(`[gate] execution record write failed: ${error && error.message ? error.message : String(error)}`);
    } catch (ignored) {
      /* expected: the log fd is already closed — the error kept below is the report that matters */
    }
  };
  return {
    begin(input) {
      try {
        execution = executionProgress.createExecution(input, execDeps);
      } catch (error) {
        note(error);
      }
    },
    // One phase of this invocation: the boundary is opened, the work runs, and the boundary is closed
    // even when the work throws (so the record always explains how far the invocation got). A
    // boundary write that fails is reported and skipped — it never prevents the phase's own work.
    async phase(name, fn) {
      if (execution) {
        try {
          executionProgress.beginPhase(execution, name, execDeps);
        } catch (error) {
          note(error);
        }
      }
      try {
        return await fn();
      } finally {
        if (execution) {
          try {
            executionProgress.endPhase(execution, name, execDeps);
          } catch (error) {
            note(error);
          }
        }
      }
    },
    // The early ACTIVE metadata, on existing job records only: `expectedPrev` is the
    // caller's explicit CAS for taking over a record another invocation still holds.
    claim(root, ctx) {
      if (!execution) return;
      try {
        recordExecutionOnJobs(root, execution, { mode: 'claim', expectedPrev: ctx.expectedPrevExecutionId || null });
      } catch (error) {
        note(error);
      }
    },
    header() {
      return execution ? `[landing-execution] ${JSON.stringify(executionProgress.headerOf(execution))}` : null;
    },
    // The terminal write, on every exit — a stop, a throw, a timeout, an INCONCLUSIVE run or a
    // dirtied tree — with the gate's own verdict reason carried as `errorCode`.
    finish(root, outcome) {
      if (!execution) return;
      try {
        executionProgress.finalizeExecution(execution, outcome, execDeps);
      } catch (error) {
        note(error);
      }
      try {
        recordExecutionOnJobs(root, execution, { mode: 'finish' });
      } catch (error) {
        note(error);
      }
    },
    get error() { return instrumentationError; },
    get id() { return execution ? execution.id : null; },
    get summary() { return execution ? executionProgress.summaryOf(execution) : null; },
  };
}

// Write the chained plan's forced
// include list -- one REPO-RELATIVE path per line -- beside the selection record, so tools/test-gate.sh
// can hand it to the planner as `--include-file`. `null` (and no file) when this run has no chain, so
// the gate env stays byte-identical to today. ASYNC (`fs.promises`), exactly like the quarantine
// ledger read above: the gate path adds no synchronous fs.
async function writePlanInclude(file, built) {
  if (!built || !built.planBase || built.planBase === built.base) return null;
  const list = Array.isArray(built.planInclude) ? built.planInclude : [];
  await fs.promises.writeFile(file, list.length ? `${list.join('\n')}\n` : '');
  return file;
}

async function runGate(ctx) {
  const { cwd, dir, config, job, built, token, root, logFile, sourceDir, signal, onTrainReady } = ctx;
  // The train id is the batch id for a batch and the job id for a singleton, so every
  // member of a batch reads the SAME selection record (the gate ran once, on the batch's tree).
  const trainId = ctx.trainId || job.id;
  // The members this ONE invocation covers. The batch runner passes its
  // built member list explicitly; a singleton — and the frozen `bin/land.js` caller — defaults to
  // the job itself, so that file needs no change for the default behaviour.
  const memberIds = Array.isArray(ctx.memberIds) && ctx.memberIds.length ? ctx.memberIds.map(String) : [job.id];
  const execDeps = executionProgress.depsOf(ctx);
  const hash = gatesHash(config.gates);
  // Where the gate writes
  // its own self-description. Handed to the gate as an env var (`.ctm.json`'s gate
  // command forwards it as `--selection-out "$LAND_SELECTION_OUT"`), beside
  // LAND_TRAIN/LAND_BASE. A gate that predates the flag ignores it; a gate that
  // cannot write it leaves the file absent, which reads as `selection: null`.
  const selectionFile = path.join(root, 'logs', `${trainId}.selection.json`);
  // A retrained round (cas_lost) reuses the job id: never let it read the previous round's record.
  fs.rmSync(selectionFile, { force: true });
  // The chained include list lands beside the selection record (same train-id reuse rule).
  const planIncludeFile = path.join(root, 'logs', `${trainId}.plan-include.txt`);
  // Async, like the write below: a retrained round must not leave a stale list for tools/test-gate.sh.
  await fs.promises.rm(planIncludeFile, { force: true });
  const started = Date.now();
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  const logFd = fs.openSync(logFile, 'a');
  const logStart = fs.fstatSync(logFd).size; // this run's own byte window (see `exitReason`)
  const write = (text) => { fs.writeSync(logFd, `${text}\n`); };
  // The invocation record is persisted BEFORE the train worktree exists. A
  // record write that fails is SURFACED (reported into the log, then thrown once the owned fd and
  // worktree are released) — never silently continued past, which would let a run claim evidence it
  // does not have. It never replaces an error the gate itself threw; with one in flight it is
  // attached to that error instead (see `executionError` below).
  const telemetry = executionTelemetry(execDeps, write);
  telemetry.begin({
    root, trainId, memberIds, base: built.base, train: built.train, tree: built.tree, logPath: logFile,
  });
  let cleanupError = null;
  let failure = null;
  let reason = null;
  let dirtyPaths = [];
  let added = false;
  let shadow = null;
  let quarantine = null; // This run's quarantine record — see `recordRunQuarantine`.
  try {
    await telemetry.phase('materialize', async () => {
      write(`[gate] job=${job.id} train=${built.train} base=${built.base} tip=${job.tip} tree=${built.tree} changedBase=${built.changedBase || built.base}`);
      // The unique invocation header: two rounds that reuse the train id are told apart by `id`.
      const header = telemetry.header();
      if (header) write(header);
      telemetry.claim(root, ctx);
      train.addTrainWorktree(cwd, dir, built.train, trainId);
      added = true;
      const linked = linkCachePaths(dir, sourceDir, config.cachePaths);
      excludeCachePaths(dir, config.cachePaths);
      if (linked.length) write(`[cachePaths] ${linked.join(' ')}`);
      // (verify-main-0000): repair a borrowed install that disagrees with the train
      // tree's own manifest, BEFORE the gate command runs (see `ensureTreeDeps`). A no-op when the
      // install already satisfies the tree (the ordinary case).
      await ensureTreeDeps(dir, config.cachePaths, write, { signal, timeoutMs: DEP_MATERIALIZE_TIMEOUT_MS });
    });

    // The shadow measurement runs here — the tree is materialized and the cache paths
    // are linked, but no gate has run yet. A throw from it (a git read behind a proof lookup, a planner
    // that cannot be spawned) is a `plan_error` fallback, never a gate failure.
    if (typeof onTrainReady === 'function') {
      await telemetry.phase('shadow-plan', async () => {
        try {
          shadow = await onTrainReady(dir);
        } catch (error) {
          shadow = { mode: 'fallback', reason: 'plan_error', detail: error && error.message ? error.message : String(error) };
        }
        if (shadow) write(`[merge-delta] shadow ${shadow.mode}${shadow.reason ? ` (${shadow.reason})` : ''}`);
      });
    }

    // The run's quarantine record, taken before the gates (see
    // `recordRunQuarantine`).
    quarantine = await recordRunQuarantine(ctx, dir, write);

    // The chained include list, written before the gates so the planner can read it.
    const planInclude = await writePlanInclude(planIncludeFile, built);
    if (planInclude) write(`[chained-plan] base=${built.planBase} include=${built.planInclude.length} file=${planInclude}`);

    const fenceRefusal = wantsReleaseFence(ctx) ? releaseFenceReason(cwd, { base: built.base, train: built.train }) : null; // (the verifier opts out: `wantsReleaseFence`)
    if (fenceRefusal) { write(`[gate] quarantine release fence: ${fenceRefusal}`); reason = 'quarantine_release_unvalidated'; }
    for (const entry of (reason ? [] : config.gates)) {
      // A re-gate of the same members runs the SAME entry without the fail-fast cut, so the
      // phases the first run stopped early actually run. A run on a CLEAN V runs the same
      // entry WITH the cut added, when the entry is the commit gate and lacks it. The log records the
      // command that really ran.
      const command = gateCommand(entry.run, { noFailFast: ctx.noFailFast, failFast: ctx.failFast });
      const timeoutSeconds = gateTimeoutSeconds(entry, job);
      // Gates run in the configured order and each may depend on the previous one.
      // eslint-disable-next-line no-await-in-loop
      const res = await telemetry.phase(`gate:${entry.name}`, async () => {
        write(`$ ${command}`);
        return train.runShell(command, {
          cwd: dir,
          extra: {
            LAND_TRAIN: dir,
            LAND_BASE: built.base,
            // The STRICT changed-test base the verifier proved -- never `.ctm.json`, whose
            // gatesHash keys every proof; tools/test-gate.sh validates it like --plan-base, and a
            // caller that sets no `built.changedBase` exports LAND_BASE itself.
            LAND_CHANGED_BASE: built.changedBase || built.base,
            LAND_TIP: job.tip,
            LAND_JOB: job.id,
            // The lane the gate is running for: `verifier` for the main verifier (which re-proves a
            // RANGE of already-landed commits -- merge-first.js's runVerifier), `train` for every
            // author/batch job. tools/test-gate.sh reads it to decide whether a per-COMMIT obligation
            // that a range cannot satisfy (the ctm-render-edited spec budget) is the author's
            // FAIL or a DEFERRAL to the nightly render owner.
            LAND_JOB_KIND: job.kind === 'verifier' ? 'verifier' : 'train',
            LAND_TOKEN: token,
            LAND_SELECTION_OUT: selectionFile,
            // The PERSISTENT per-project streak store, under the landing root. The gate
            // runs in a THROWAWAY train worktree that is removed after the run, so a checkout-local
            // `tests/.quarantine-streaks.json` never accumulates past 1 and a proven-green row can never
            // reach the release threshold (`RELEASE_PASSES_DEFAULT = 3`). One shared dir; the runner splits
            // it per project (`persistentStreaksPath`). `_PATH` still wins where a caller sets it.
            CTM_TEST_QUARANTINE_STREAKS_DIR: path.join(root, 'quarantine-streaks'),
            MEMDA_TEST_QUARANTINE_STREAKS_DIR: path.join(root, 'quarantine-streaks'),
            ROOT_TEST_QUARANTINE_STREAKS_DIR: path.join(root, 'quarantine-streaks'),
            // The CHAINED plan base M (+ its include file), exported only when proved.
            ...(planInclude ? { LAND_PLAN_BASE: built.planBase, LAND_PLAN_INCLUDE_FILE: planInclude } : {}),
          },
          timeoutMs: Math.round(timeoutSeconds * 1000),
          logFd,
          signal,
        });
      });
      // A stopped gate ends the loop here, with no verdict and no dirt check.
      if (res.aborted) {
        write(`[gate] ${entry.name}: stopped`);
        reason = 'gate_stopped';
        break;
      }
      if (res.timedOut) {
        write(`[gate] ${entry.name}: timed out after ${timeoutSeconds}s; process group signalled`);
        reason = 'gate_timeout';
        break;
      }
      if (res.error) {
        write(`[gate] ${entry.name}: could not be run: ${res.error.message}`);
        reason = 'gate_spawn_failed';
        break;
      }
      // Exit 3 is the
      // gate's INCONCLUSIVE verdict — a host/infrastructure abort that judged no test (an admission
      // timeout; or a host precondition such as a degraded FSEvents). It is NOT a test
      // failure, so it gets its own reason and the runner holds and retries it instead of failing the
      // job. The verdict below is still `reason ? 'FAIL' : 'PASS'` — an INCONCLUSIVE run is never a
      // PASS, and `readCachedVerdict` only ever replays a PASS, so this never becomes cache credit.
      if (res.status === 3) {
        write(`[gate] ${entry.name}: exited 3 (INCONCLUSIVE: host/infrastructure, no test verdict)`);
        reason = 'gate_inconclusive';
        break;
      }
      if (res.status !== 0) {
        write(`[gate] ${entry.name}: exited ${res.status}${res.signal ? ` (${res.signal})` : ''}`);
        reason = await exitReason(logFile, logStart, dir); // a planner that never built a plan is UNMEASURED, never gate_failed
        break;
      }
      write(`[gate] ${entry.name}: ok`);
    }

    // A gate must leave the train worktree unchanged. A stopped gate is not a verdict, so
    // its `reason` is already set here and this block (and `recordVerdict` below) is skipped.
    if (!reason) {
      await telemetry.phase('dirty-check', async () => {
        dirtyPaths = cacheDirt(dir, config.cachePaths);
        if (dirtyPaths.length) {
          write(`[gate] dirtied the train worktree: ${dirtyPaths.join(', ')}`);
          // What was left behind, and when this gate was running while it happened.
          write(`[gate] window: ${JSON.stringify({ startedAt: new Date(started).toISOString(), finishedAt: new Date().toISOString() })}`);
          writeDirtEvidence(write, dir, dirtyPaths);
          reason = 'gate_dirtied_tree';
        }
      });
    }
  } catch (error) {
    failure = error;
  } finally {
    // Only this job's own train directory, created above and owned by this call. The cleanup phase is
    // closed and the owned fd released even when a step fails, and a cleanup failure never replaces
    // an error the gate itself threw (it is reported, or thrown when nothing else went wrong).
    try {
      await telemetry.phase('cleanup', async () => {
        try {
          if (added) write(`[worktree] ${JSON.stringify(train.removeTrainWorktree(cwd, dir))}`);
        } finally {
          fs.closeSync(logFd);
        }
      });
    } catch (error) {
      if (failure) cleanupError = error;
      else failure = error;
    }
  }

  // The record is finalized on EVERY exit, with the gate's own verdict reason as its
  // `errorCode` (`gate_unmeasured` rides here too) — see `gateOutcome`.
  telemetry.finish(root, gateOutcome(failure, reason));
  // The ORIGINAL error always wins; the telemetry/cleanup error is attached to it rather than
  // masking it (and is thrown on its own when the gate itself had nothing to report).
  const secondary = telemetry.error || cleanupError;
  if (failure) {
    if (secondary) {
      try {
        failure.executionError = secondary;
      } catch (ignored) {
        /* expected: a frozen/throwing error object cannot carry the attachment — the throw below is the report */
      }
    }
    throw failure;
  }
  if (telemetry.error) throw telemetry.error;
  if (cleanupError) throw cleanupError;

  const seconds = Number(((Date.now() - started) / 1000).toFixed(3));
  // An UNMEASURED run takes the same "no verdict" shape a stopped run does.
  if (reason === 'gate_stopped' || reason === verifierUnmeasured.UNMEASURED_REASON) {
    return {
      verdict: null,
      reason,
      seconds,
      dirtyPaths: [],
      logPath: logFile,
      hash,
      selection: state.readJsonSafe(selectionFile),
      shadow,
      quarantine,
      executionId: telemetry.id,
      execution: telemetry.summary,
    };
  }
  // UNCHANGED on purpose — the landing-JOB path reads FAIL + `gate_inconclusive` from here; the VERIFIER lane re-maps exit 3 to INCONCLUSIVE at `merge-first.js`'s call site (`verifierUnmeasured.verdictForRun`).
  const verdict = reason ? 'FAIL' : 'PASS';
  recordVerdict(root, verdictRow({ built, job, verdict, hash, seconds, logFile, reason }));
  // One more recorded FAIL for this (tree, hash). Recorded AFTER `recordVerdict`, so the counter
  // rides on the run that just decided, and it carries that run's own evidence (`reason`, the log, the
  // seconds) — a replayed FAIL is then as informative as the run it replaces. This never fails the
  // gate: the verdict is already written and the caller's outcome is already decided, so a memo write
  // that fails is REPORTED into the job log.
  if (verdict === 'FAIL') {
    try {
      bumpFailMemo(root, built.tree, hash, {
        reason, dirtyPaths, logPath: logFile, seconds, at: new Date().toISOString(),
      });
    } catch (error) {
      write(`[gate] FAIL memo not recorded: ${error && error.message ? error.message : String(error)}`);
    }
  }
  return {
    verdict,
    reason,
    seconds,
    dirtyPaths,
    logPath: logFile,
    hash,
    selection: state.readJsonSafe(selectionFile),
    shadow,
    quarantine,
    executionId: telemetry.id,
    execution: telemetry.summary,
  };
}

// The main VERIFIER's gate cap. A verifier re-proves a RANGE of landed commits, and a full-plan
// verify does not fit the train cap (`.ctm.json` commit-gate timeoutSeconds): verifies in the metrics
// window were cut at the cap and the fence never advanced. Measured on this box, a full plan is far
// larger than a narrow PASS verify, so the bound below covers it with margin. A train keeps its
// configured cap exactly: this only ever RAISES the verifier's bound, never lowers a configured one.
// A constant, not a `.ctm.json` key: the landing config rejects unknown keys, so a new key would
// break every reader still running older code (the live CTM server, other boxes' runners).
const VERIFIER_GATE_TIMEOUT_SECONDS = 21600;

function gateTimeoutSeconds(entry, job) {
  const configured = entry && Number.isFinite(entry.timeoutSeconds) ? entry.timeoutSeconds : 0;
  if (job && job.kind === 'verifier') return Math.max(configured, VERIFIER_GATE_TIMEOUT_SECONDS);
  return configured;
}

module.exports = {
  VERIFIER_GATE_TIMEOUT_SECONDS,
  // The reason word a run that never executed a test is recorded with (its `verdict` is
  // `null`, i.e. INCONCLUSIVE). Exported so `merge-first.js` routes it as unmeasured without a literal.
  UNMEASURED_REASON: verifierUnmeasured.UNMEASURED_REASON,
  readRunLog,
  gateTimeoutSeconds,
  loadReleaseGuard,
  releaseFenceReason,
  releaseFenceRefusal,
  releaseGuardAvailable,
  wantsReleaseFence,
  FAIL_FAST_ARG,
  withoutFailFast,
  // The pure command rewriter, exported so the "which command gets --fail-fast" rule is
  // testable without a gate.
  withFailFast,
  gateCommand,
  verdictFile,
  // The durable PASS sidecar, read before the verdict record.
  passFile,
  readCachedVerdict,
  recordVerdict,
  // The row builder and its role classifier, exported so both are unit-testable.
  verdictRow,
  verdictRole,
  // The bounded-FAIL store.
  FAIL_MEMO_MAX_RUNS,
  failMemoEnabled,
  failMemoFile,
  readFailMemo,
  bumpFailMemo,
  excludeCachePaths,
  isUnderCachePath,
  cacheDirt,
  DIRT_EVIDENCE_MAX_PATHS,
  DIRT_HEAD_BYTES,
  dirtEvidence,
  writeDirtEvidence,
  linkCachePaths,
  // (verify-main-0000): the pre-gate dependency reconciliation and its bound.
  ensureTreeDeps,
  DEP_MATERIALIZE_TIMEOUT_MS,
  failedFilesFromLog,
  // The run's quarantine record — the ledger reader (the one schema, from
  // tools/quarantine-lib.js), the per-run identity dedupe, and the one job-log line.
  QUARANTINE_LEDGER_REL,
  QUARANTINE_MAX_IDENTITIES,
  discoverQuarantineLedgers,
  quarantineIdentities,
  readGateQuarantine,
  writeQuarantineRecord,
  recordRunQuarantine,
  // The early/terminal active-metadata writer, exported so its two refusal rules (existing
  // `in_progress` record only; never regress a newer invocation's id) are testable without a gate.
  recordExecutionOnJobs,
  runGate,
};
