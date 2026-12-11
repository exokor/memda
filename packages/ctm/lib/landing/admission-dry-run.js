'use strict';
// A train that CHANGES THE LANDING
// CODE is probed before it lands, so a landing that cannot serve the queue is refused BEFORE the CAS
// instead of being discovered by every runner that fails to start afterwards.
//
// The gap. A train that touches `bin/land.js` + `lib/landing/config.js` + `lib/trusted-repos.js` can
// make every `land` start throw `repo_not_trusted`, with no admission question about that: the
// members' proofs are real, the merged tree lints clean, and the train lands. After the CAS every
// submit was refused and every runner died shortly after spawn. The successor
// probe only REPORTS that (`successor-health.js`: it keeps the queue served by the current code); it
// cannot stop the bad code from landing in the first place. This module is that missing question.
//
// The rule. When the train's own diff (`base..builtTrain.train`) touches
//   * `<ctm>/lib/landing/**`       — the admission, the queue, the runner;
//   * `<ctm>/bin/land.js`          — the CLI every runner start and every `land submit` executes;
//   * `<ctm>/lib/trusted-repos.js` — the trust store that gates policy loading;
// ...then the train's OWN CLI is run, read-only, from a worktree checked out at the train commit, with
// cwd = MAIN's worktree: code from the train, repository and queue the real ones — exactly the successor
// a hand-off would start. The verdict comes from `successor-health.js#probeSuccessor` (the probe,
// `status --json --read-only`, healthy only when the successor's policy loads and `config.ok !== false`),
// so this module owns no timer and no spawn of its own: it reuses the one launch seam and the one
// classification that already exist, and adds ONE call line to `merge-first.js`.
//
//   healthy   -> null: the admission continues, byte for byte as it did before.
//   unhealthy -> the members whose OWN commits touch those paths are FAILED `landing_dry_run_failed`,
//                carrying the probe's own error code and message on the record; every other member of
//                the train is requeued UNHARMED (its take START GIVEN BACK: the dry run judged nothing
//                about it) and is re-admitted on its own — its own diff does not carry the refusal, so
//                it is not probed for it again.
//
// A train that touches none of those paths is never probed, never checked out and never spawned for: the
// answer would be a statement about code the train did not change, bought with a worktree and a child
// process on every admission. `LAND_ADMISSION_DRY_RUN=0` switches the whole thing off (no diff read, no
// checkout, no spawn); it is ON in source (`!== '0'`, read through lib/env-flags).
//
// An INFRASTRUCTURE fault of the dry run ITSELF — the worktree could not be made, the probe could not be
// spawned, the probe did not answer inside its bound, the train's diff could not be read, or no member
// can be named — is NOT a member's verdict. The draw is requeued under the counted reason
// `dry_run_inconclusive` (the counter `dryRunInconclusive` rides on the job, bounded by
// `merge-first-tests.js#INCONCLUSIVE_LIMIT` exactly as `lint_inconclusive` is), and at that bound the
// train is admitted anyway: land-first's rule (`land-first.js` header — the verifier covers the tip
// after it lands) is the honest end of a bound that no member's code can satisfy, and the alternative
// (failing a member for a fault of this module) is the one thing the landing design forbids. Every path that
// chooses between the two says so on the progress line.

const path = require('path');
const { boolFlag } = require('../env-flags');
const queue = require('./queue');
const train = require('./train');
const { runGitRaw, mainWorktreeOf } = require('./git');
// The ONE place that knows what "this landing code cannot serve the queue" looks like (a
// `config.ok: false` status with exit 0, a `land: error: <code>: <message>` line, or silence). Reused
// rather than re-implemented, so the two questions can never disagree about a verdict.
const health = require('./successor-health');
// The `lint_inconclusive` retry bound, reused name for name: this module's infra bound is that same rule
// (`lintInconclusiveCount`/`inconclusiveExhausted` live beside it).
const { INCONCLUSIVE_LIMIT } = require('./merge-first-tests');

// ── the layout, from THIS file's own `__dirname` walk ──────────────────────────────────────────────
// The project directory is `packages/ctm`, from the repo-root candidates. The PROJECT name comes
// from the walk, never from a literal (the same walk, and the same reason, as
// lib/landing/{runner-code,module-load-smoke}.js).
//
// The project's SCRIPT directory is a different question, and the one place the walk above is not the
// whole answer. The export RENAMES the REPO ROOT's `bin/` to `tools/`, but its path map
// is a first-match PREFIX rewrite, so `['bin/', 'tools/']` matches only a
// path whose FIRST segment is `bin/` — a repo-root path. The CTM project's OWN `<ctm>/bin/` keeps its
// name: the export carries this CLI at `packages/ctm/bin/land.js` and never at
// `packages/ctm/tools/land.js`. So the segment must come from a resolver scoped to the PROJECT
// (`projectBinDirName`), not from the ROOT's bin resolver — `binDirName(__dirname, { root: LAYOUT_ROOT })`
// answers the ROOT's script dir (`tools` in the export) and names a file that tree does not have.
const LAYOUT_ROOT = path.resolve(__dirname, '..', '..', '..', '..');
const layoutRel = (abs) => path.relative(LAYOUT_ROOT, abs).split(path.sep).join('/');
const CTM_DIR = layoutRel(path.resolve(__dirname, '..', '..'));
const CTM_PROJECT_DIR = path.resolve(__dirname, '..', '..');
const { projectBinDirName } = require('@memda/shared/repo-root');
const BIN_SEGMENT = projectBinDirName(CTM_PROJECT_DIR);

// The paths a train must touch before any of this runs.
const LANDING_LIB = `${CTM_DIR}/lib/landing/`;
const LAND_CLI = `${CTM_DIR}/${BIN_SEGMENT}/land.js`;
const TRUST_MODULE = `${CTM_DIR}/lib/trusted-repos.js`;

// The two reasons this module writes. The first is a verdict about a member; the second never is.
const FAILED_REASON = 'landing_dry_run_failed';
const INCONCLUSIVE_REASON = 'dry_run_inconclusive';
// The probe verdicts that are facts about THIS RUN rather than about the train's code: the child could
// not be started at all, or it did not answer inside its bound. Neither is evidence about a member.
const PROBE_INFRA_CODES = Object.freeze(['probe_timeout', 'probe_spawn_failed']);

// The switch, read per call (`LAND_ADMISSION_DRY_RUN=0` is today's admission byte for byte).
function dryRunEnabled() {
  return boolFlag('LAND_ADMISSION_DRY_RUN', true);
}

/** Does this repository-relative path carry landing code? (`<ctm>/lib/landing/**`, `<ctm>/bin/land.js`, `<ctm>/lib/trusted-repos.js`) */
function isLandingCodePath(rel) {
  const clean = String(rel || '').replace(/\\/g, '/');
  if (!clean) return false;
  return clean === LAND_CLI || clean === TRUST_MODULE || clean.startsWith(LANDING_LIB);
}

// The paths one diff names, or `null` when git cannot answer. "Cannot tell" is never a member's verdict:
// the caller routes an unreadable diff down the inconclusive path.
function diffPaths(workdir, spec) {
  try {
    const res = runGitRaw(workdir, ['diff', '--name-only', '-z', spec]);
    if (res.status !== 0) return null;
    return res.stdout.split('\0').filter(Boolean);
  } catch (error) {
    /* expected: no git on PATH, or the repository is gone — the caller keeps "cannot tell" */
    return null;
  }
}

/** The train worktree's OWN `land` CLI: the script a runner started from this train would execute. */
function trainLandScript(dir) {
  return path.join(dir, CTM_DIR, BIN_SEGMENT, 'land.js');
}

// The `lint_inconclusive` bound, mirrored (`merge-first-tests.js#lintInconclusiveCount`).
function dryRunInconclusiveCount(job) {
  const value = job && job.dryRunInconclusive;
  return Number.isInteger(value) && value > 0 ? value : 0;
}

function dryRunExhausted(job) {
  return dryRunInconclusiveCount(job) >= INCONCLUSIVE_LIMIT;
}

function clip(text, limit = 160) {
  const flat = String(text === undefined || text === null ? '' : text).replace(/\s+/g, ' ').trim();
  return flat.length > limit ? `${flat.slice(0, limit)}...` : flat;
}

function progressOf(deps) {
  return deps && typeof deps.progress === 'function' ? deps.progress : () => {};
}

// ── the two outcomes ───────────────────────────────────────────────────────────────────────────────

// A verdict about the members whose own commits touch the landing code: terminal `failed`, carrying the
// probe's own code and message so a reader of the record never has to open a log. `queue.finishJob` is
// the queue's own terminal writer (the one `triage.finishUnprovenBatch` uses for a FAIL that names its
// members), never a second way to settle a job — and a member someone else already settled (a stop
// request handled at the train boundary, a previous round) is left alone, exactly as
// `queue.ejectMembers` leaves it.
function failMembers(root, jobs, code, message, nowIso) {
  const settled = [];
  for (const job of jobs) {
    const fresh = queue.readJob(root, job.id);
    if (!fresh || queue.isTerminal(fresh)) continue;
    settled.push(queue.finishJob(root, job.id, {
      state: 'failed',
      reason: FAILED_REASON,
      verdict: 'FAIL',
      error: { code, message },
      timestamps: { ...(fresh.timestamps || {}), gated: nowIso() },
    }));
  }
  return settled;
}

// The members the dry run did not blame, handed back exactly as `admitTrain`'s inconclusive path hands
// them back (`queue.requeueHalf`, the queue's own writer, same batch id) — plus `refund`, because the
// take this requeue ends judged nothing about them (`refundedStarts`).
function requeueUnharmed(root, jobs, { batchId, reason, refund = false }) {
  const records = queue.requeueHalf(root, jobs, { batchId, reason, refund });
  return records.map((job) => job.id);
}

// The counted reason of the inconclusive path: one more `dryRunInconclusive` on every member requeued,
// so the next draw of that member knows how many times this module failed to measure it.
function countInconclusive(root, ids) {
  for (const id of ids) {
    const job = queue.readJob(root, id);
    if (job) queue.updateJob(root, id, { dryRunInconclusive: dryRunInconclusiveCount(job) + 1 });
  }
}

// ── the gate ───────────────────────────────────────────────────────────────────────────────────────

/**
 * The admission dry run for one built train.
 *
 * @param {{ctx: {root: string}, deps: object, config: object, workdir: string, base: string,
 *          builtTrain: {train: string}, inTrain: object[], rest: object[], trainsRoot: string,
 *          jobId: string, signal: object}} args `builtTrain.train` is the commit that WOULD land (the
 *          refreshed train — the caller has already run its refresh pass), `base` its base.
 * @returns {Promise<null|{settled: object[], rest: object[], requeued: string[]}>} `null` means
 *          "proceed exactly as before"; an admitTrain-shaped early return means the draw was settled.
 */
async function gate({ ctx, deps = {}, config, workdir, base, builtTrain, inTrain, rest = [], trainsRoot, jobId, signal }) {
  if (!dryRunEnabled()) return null;
  const members = (Array.isArray(inTrain) ? inTrain : []).map((entry) => entry && entry.job).filter(Boolean);
  const trainCommit = builtTrain && builtTrain.train;
  if (!ctx || !ctx.root || !trainsRoot || !members.length || !base || !trainCommit) return null;
  const trainPaths = diffPaths(workdir, `${base}..${trainCommit}`);
  if (!trainPaths) return null;
  const touched = trainPaths.filter(isLandingCodePath);
  if (!touched.length) return null;
  const progress = progressOf(deps);
  // A stop is the OPERATOR's, not this module's verdict (`refreshAdmission` rethrows `stopped` for the
  // same reason): proceed, and let the caller's own stop checkpoints turn it into a cancellation.
  if (signal && signal.aborted) return null;
  progress(`train ${jobId}: the train changes the landing code (${touched.slice(0, 3).join(', ')}${touched.length > 3 ? `, +${touched.length - 3} more` : ''}) — probing the train's own runner before it lands`);

  // WHICH members: the ones whose OWN commits touch those paths (`base...tip` — the diff against the
  // merge base, so the base's own landing changes are never attributed to a member). A member this
  // cannot be asked about makes the whole draw unattributable, and an unattributable draw is never
  // blamed on a member.
  const culprits = [];
  let attributable = true;
  for (const job of members) {
    const paths = diffPaths(workdir, `${base}...${job.tip}`);
    if (paths === null) { attributable = false; break; }
    if (paths.some(isLandingCodePath)) culprits.push(job);
  }

  // The probe: this train's own CLI, checked out at the train commit, run from MAIN's worktree.
  const mainDir = mainWorktreeOf(workdir);
  const dir = train.trainDirFor(trainsRoot, `dryrun-${jobId}`);
  const probe = typeof deps.probe === 'function'
    ? deps.probe
    : (options) => health.probeSuccessor({ cwd: mainDir, root: ctx.root }, options);
  const timeoutMs = Number.isFinite(deps.probeTimeoutMs) && deps.probeTimeoutMs > 0 ? deps.probeTimeoutMs : health.probeTimeoutMs();
  let verdict = null;
  let infra = null;
  try {
    train.addTrainWorktree(workdir, dir, trainCommit, `dryrun-${jobId}`);
    train.linkCachePaths(dir, workdir, config && Array.isArray(config.cachePaths) ? config.cachePaths : []);
    verdict = await probe({ script: trainLandScript(dir), mainDir, timeoutMs });
  } catch (error) {
    /* REPORT: the worktree could not be made, or the probe itself threw — this module could not measure
       the train, which is not a member's verdict (route below). */
    infra = clip((error && (error.code || error.message)) || error, 120) || 'dry_run_error';
  } finally {
    // Nothing downstream runs in the probe's worktree: the verdict is a value, and the admission's own
    // worktrees (`land-admit-<jobId>`, the gate's) are its own. A worktree left behind is the one thing
    // an admission must never do.
    train.removeTrainWorktree(workdir, dir);
  }

  // ── nothing to refuse: the train's landing code serves the queue ─────────────────────────────────
  if (!infra && verdict && verdict.ok === true) {
    progress(`train ${jobId}: the dry run is healthy — the train's own ${LAND_CLI} answers \`status --json --read-only\``);
    return null;
  }

  // ── an infrastructure fault of the DRY RUN (never a member's verdict) ─────────────────────────────
  const probeInfirm = Boolean(infra) || !verdict || PROBE_INFRA_CODES.includes(verdict.code);
  if (probeInfirm || !attributable || !culprits.length) {
    const detail = infra
      || (!verdict ? 'the probe returned no verdict' : (probeInfirm ? `${verdict.code}: ${clip(verdict.message)}` : 'no member can be named'));
    const reason = probeInfirm ? `dry_run_error (${detail})` : `dry_run_unattributable (${detail})`;
    if (members.some(dryRunExhausted)) {
      // The bound nobody's code can satisfy: admit, and let the verifier cover the tip (land-first's
      // rule — the alternative is a member failed for a fault of this module).
      progress(`train ${jobId}: the dry run could not measure this train ${reason}, ${INCONCLUSIVE_LIMIT}x — admitting; the verifier covers the tip`);
      return null;
    }
    const requeued = requeueUnharmed(ctx.root, members, { batchId: jobId, reason: INCONCLUSIVE_REASON, refund: true });
    countInconclusive(ctx.root, requeued);
    progress(`train ${jobId}: the dry run could not measure this train ${reason} — ${requeued.length} member(s) requeued ${INCONCLUSIVE_REASON}, none failed`);
    return { settled: [], rest, requeued };
  }

  // ── the refusal: this train's landing code cannot serve the queue ────────────────────────────────
  const code = typeof verdict.code === 'string' && verdict.code ? verdict.code : 'status_unhealthy';
  const message = String(verdict.message === undefined || verdict.message === null ? 'the train’s landing code refused to serve' : verdict.message);
  const blamed = new Set(culprits.map((job) => job.id));
  const innocent = members.filter((job) => !blamed.has(job.id));
  const settled = failMembers(ctx.root, culprits, code, message, queue.nowIso);
  const requeued = requeueUnharmed(ctx.root, innocent, { batchId: jobId, reason: FAILED_REASON, refund: true });
  progress(`train ${jobId}: the dry run refused the train — its own ${LAND_CLI} cannot serve the queue (${code}: ${clip(message)}); ${settled.length} member(s) failed ${FAILED_REASON}${requeued.length ? `, ${requeued.length} requeued unharmed` : ''}`);
  return { settled, rest, requeued };
}

module.exports = {
  FAILED_REASON,
  INCONCLUSIVE_REASON,
  PROBE_INFRA_CODES,
  LANDING_LIB,
  LAND_CLI,
  TRUST_MODULE,
  dryRunEnabled,
  isLandingCodePath,
  trainLandScript,
  dryRunInconclusiveCount,
  dryRunExhausted,
  gate,
};
