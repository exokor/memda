'use strict';
// The CLI half of the resolver — `land resolve <jobId> --worktree <dir> [--wait] [--json]`.
//
// The other half: `land resolve <jobId> --claim [--session <id>] [--json]` marks the
// job's resolver key as owned by the session that is about to resolve it, so the follower's `decide()`
// skips it instead of opening a second resolver (see `cmdClaim` below).
//
// The verb does not resolve anything itself. An agent resolves the merge in its OWN worktree, on the
// branch `sync/origin-<origin12>` (only the queue lands, so a hand commit on main in that
// worktree is never the answer), and this verb VALIDATES that commit and submits it as an ordinary
// landing job with `kind:"resolve"`. Validation is four refusals, each a typed `landingError` with no
// job file written:
//
//   job_not_resolvable  the id is unknown, or the job is not `kind:"sync"`, or it is not in
//                       `blocked`/`failed` — the two states a resolver session is opened for
//   dirty_worktree      tracked changes or unmerged paths in `--worktree` (the resolution is
//                       committed first; a resolution that exists only as a working-tree edit is not
//                       a resolution).
//   head_not_merge      nothing in `job.base..HEAD` is a merge of EXACTLY the two sides this job
//                       conflicted (`{job.base, job.tip}`, order-insensitive) — a hand-built commit,
//                       or a rebase that flattened the merge.
//   conflict_markers    a path this job conflicted on still carries `<<<<<<<` / `=======` / `>>>>>>>`
//                       in HEAD (the marker refusal: `git add` of a half-resolved file must not
//                       land).
//
// Submission reuses the queue primitives `land submit` itself uses — `queue.enqueue` and
// `syncCli.ensureRunner` — rather than a second copy of the submit path (bin/land.js is under a
// frozen size ceiling, so the shared internals stay where they already are).
//
// The only new state the job carries is `kind:"resolve"`, `resolves:<jobId>` and `gateLane`, which
// the runner turns into a gate choice: a resolved CONFLICT (`blocked`) is re-gated by the FAST gate
// and a resolved GATE FAILURE (`failed`) by the ordinary `landing.gates`.
// Publishing is not this module's business: a landed resolve job goes through the existing
// `afterTrainLanded` auto-publish path like any other landing.

const path = require('path');

const { landingError, runGitRaw, revParseOrNull } = require('./git');
const train = require('./train');
// The derived-pin check for the resolver tip. The hint builder is imported beside it
// because the two read the SAME `.ctm.json#landing.refresh[]` list — there is one derived-file list.
const { checkMergePins, refreshHints } = require('./merge-pin-check');
const { strFlag } = require('../env-flags');
const queue = require('./queue');
const syncCli = require('./sync-cli');
// The integrator guard a mirror is refused by. forward.js requires nothing that reaches
// this module (its only landing edges are transport/queue/train), so the edge is acyclic — verified
// with `node ../../tools/dependency-lint.js --config lint/dependency-rules.json`.
const forward = require('./forward');
const { loadLandingConfig, loadTargetLandingConfig } = require('./config');
// The claim path writes the
// SAME resolver record `lib/fleet-resolver.js` reads, keyed the same way, through that module's own
// atomic writer — never a second copy of the state file's shape.
const resolver = require('../fleet-resolver');
// A held lane cannot RESOLVE either. Called only in `cmdResolve`'s own enqueue
// (NOT `submitResolve`, which the runner reaches internally), so the queue's job count is unchanged.
const { assertNotPublicationHeld } = require('./publication-hold-cli');

// Injected by bin/land.js once, at load (the same handshake sync-cli.js takes). Held as bare
// bindings so the emitters are the process's own, never a second formatting of the same payload.
let progress = () => {};
let emitJsonOrLine = () => {};
let context = null;
let branchRef = null;
let CONTRACT = 1;
let WAIT_TIMEOUT_MS = 4 * 60 * 60 * 1000;

// `git status --porcelain` v1 unmerged codes (`git help status`): both sides of the merge still in
// the index. Every other non-`??` code is an ordinary tracked change.
const UNMERGED_CODES = Object.freeze(['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU']);
// A marker line is seven identical characters at column 0, then a space or end of line —
// the same shape `git diff --check` reports.
const MARKER_RE = new RegExp('^(?:<{7}|={7}|>{7})(?: |$)');
const RESOLVABLE_STATES = Object.freeze(['blocked', 'failed']);

function lines(stdout) {
  return String(stdout || '').split('\n').map((line) => line.trim()).filter(Boolean);
}

// --- validation ------------------------------------------------------------------------------

// The first refusal: the resolution has to be committed in `--worktree`. Untracked files
// are not an answer either way (they cannot be part of a commit this verb is about to land), so they
// are ignored exactly as `land submit` ignores them.
function worktreeDirt(worktree) {
  const res = runGitRaw(worktree, ['status', '--porcelain']);
  if (res.status !== 0) {
    throw landingError('git_failed', `git status failed in ${worktree}`, { cwd: worktree, stderr: String(res.stderr || '') });
  }
  const dirty = [];
  const unmerged = [];
  for (const raw of String(res.stdout || '').split('\n')) {
    if (!raw.trim()) continue;
    const code = raw.slice(0, 2);
    if (code === '??') continue;
    const file = raw.slice(3).trim();
    if (UNMERGED_CODES.includes(code)) unmerged.push(file);
    else dirty.push(file);
  }
  return { dirty, unmerged };
}

// The commit that IS the resolution — a merge commit in `job.base..HEAD` whose parents are
// exactly the two sides this job conflicted. Order-insensitive, because which side git names first
// depends on which branch was checked out. `null` means the worktree holds no such commit.
function resolutionCommit(worktree, job) {
  if (!job.base || !job.tip) return null;
  const res = runGitRaw(worktree, ['rev-list', '--merges', '--parents', `${job.base}..HEAD`]);
  if (res.status !== 0) return null;
  for (const line of lines(res.stdout)) {
    const [commit, ...parents] = line.split(/\s+/);
    if (parents.length !== 2 || !commit) continue;
    const forward = parents[0] === job.base && parents[1] === job.tip;
    const reverse = parents[0] === job.tip && parents[1] === job.base;
    if (forward || reverse) return commit;
  }
  return null;
}

// The marker refusal: HEAD's version of every path this job conflicted on, scanned line by line.
// A path that does not exist in HEAD cannot hold a marker and is skipped (a resolution may legitimately
// delete a path).
function conflictMarkerHits(worktree, paths) {
  const hits = [];
  for (const rel of Array.isArray(paths) ? paths : []) {
    if (typeof rel !== 'string' || !rel) continue;
    const res = runGitRaw(worktree, ['show', `HEAD:${rel}`]);
    if (res.status !== 0) continue;
    const fileLines = String(res.stdout || '').split('\n');
    for (let index = 0; index < fileLines.length; index += 1) {
      if (MARKER_RE.test(fileLines[index])) hits.push(`${rel}:${index + 1}`);
    }
  }
  return hits;
}

// --- submission ---------------------------------------------------------------------------------

// The resolve job is an ordinary queue job with three extra fields. `gateLane` is decided
// HERE, from the state the sync job died in, and never re-derived later: `blocked` is a resolved
// conflict (fast), `failed` is a gate failure (full).
function resolveJobRecord(ctx, job, { branch, tip, worktree, config, publicationAdmission = null, program = null }) {
  const session = strFlag('CTM_SESSION_ID') || null;
  return {
    contract: CONTRACT,
    id: queue.newJobId(),
    kind: 'resolve',
    resolves: job.id,
    gateLane: job.state === 'blocked' ? 'fast' : 'full',
    repo: ctx.common,
    branch,
    tip,
    title: `resolve ${job.id} (${branch})`,
    submittedBy: { session, pid: process.pid, cwd: worktree },
    state: 'queued',
    reason: null,
    priority: 'normal',
    priorityHistory: [],
    preemptions: 0,
    base: null,
    train: null,
    tree: null,
    verdict: null,
    conflictPaths: [],
    conflictPreview: null,
    overlapWithTarget: [],
    policySource: config.policySource || null,
    runnerPid: null,
    timestamps: { queued: queue.nowIso() },
    gateLog: null,
    // The owner-grant admission the CLI guard proved — ABSENT on an ordinary resolve, so the record
    // stays byte-identical to what a pre-change resolve wrote.
    ...(publicationAdmission ? { publicationAdmission } : {}),
    // The program this resolve belongs to — ABSENT on an ordinary resolve, so its record too
    // stays byte-identical to what a pre-change resolve wrote.
    ...(program ? { program } : {}),
  };
}

// The QUEUE's own resolve submits through THIS builder —
// one record shape, so a queue-made resolve gates exactly like a hand-made one and "lands through
// the existing validator as kind:"resolve"" is literally true rather than a second copy of the submit
// path. The same note is honoured the other way round, too: the refusal was not loosened — the job the
// resolver creates is the one that carries `kind:"resolve"`.
//
// `gateLane` is overridable because the caller knows something `resolveJobRecord` cannot: a conflict
// hold leaves the job `queued` (the hold is the queue's state, not a state change), so the
// canonical `blocked` → fast rule would read `full` here. A resolved CONFLICT is re-gated by the FAST
// gate, so the pass passes `gateLane: 'fast'` explicitly.
function submitResolve(ctx, job, { branch, tip, worktree, config, gateLane = null }) {
  const record = resolveJobRecord(ctx, job, { branch, tip, worktree, config });
  if (gateLane) record.gateLane = gateLane;
  queue.reapDeadRunner(ctx.root);
  queue.enqueue(ctx.root, record);
  const started = syncCli.ensureRunner(ctx);
  if (started.pid !== null) queue.updateJob(ctx.root, record.id, { runnerPid: started.pid });
  return { record, runner: started.runner, started: started.pid !== null };
}

// --- `--claim` ---------------------------------------------------------------------------

// The two states that mean "something already holds this box's resolver slot" — the same
// pair `lib/fleet-resolver.js` calls LIVE_STATES (not exported there; `lib/fleet-resolver-tick.js`
// repeats it the same way rather than widening the module). Keep the copies in step.
const RESOLVER_LIVE_STATES = Object.freeze(['starting', 'resolving']);

/**
 * Who owns this claim — `--session <id>` wins, then the session this CLI runs inside, then
 * the literal `session:unknown` (the readonly `CTM_SESSION_ID` flag read, never a raw `process.env`).
 */
function claimOwner(opts) {
  const fromArg = opts && opts.values && typeof opts.values.session === 'string' ? opts.values.session : '';
  const session = fromArg || strFlag('CTM_SESSION_ID') || '';
  return `session:${session || 'unknown'}`;
}

/** `resolveMaxMinutes` from the target's committed landing policy, else the module default. */
function claimMaxMinutes(cwd) {
  let publish = null;
  try {
    publish = loadLandingConfig(cwd).publish;
  } catch (error) {
    /* HANDLE: an unreadable/invalid landing policy is not fatal to a claim — the default deadline
       is the same one lib/fleet-resolver.js would have started the resolver with. */
    void error;
  }
  const minutes = publish && Number.isFinite(publish.resolveMaxMinutes) && publish.resolveMaxMinutes > 0
    ? publish.resolveMaxMinutes
    : resolver.DEFAULT_RESOLVE_MAX_MINUTES;
  return minutes;
}

/**
 * The live record a claim writes — the `lib/fleet-resolver.js` record shape (so the
 * follower's own readers, `keep`/`claimed` rule and history all see a record they already understand)
 * plus the two fields that make it a claim: `owner` and `claimedAt`. A record already on disk for the
 * same key keeps whatever it knew (a CTM-started session's id, worktree, model) — the claim takes
 * ownership, it does not pretend that session never existed.
 */
function claimRecord(job, { owner, claimedAt, deadlineAt, prior }) {
  const before = prior && typeof prior === 'object' ? prior : {};
  return {
    ...before,
    key: resolver.jobKey(job),
    trigger: job.state === 'blocked' ? 'conflict' : 'gate_failed',
    jobId: job.id || job.jobId || null,
    conflictPaths: Array.isArray(job.conflictPaths) ? job.conflictPaths : [],
    gateLog: job.gateLog === undefined ? null : job.gateLog,
    base: job.base,
    tip: job.tip,
    sessionId: before.sessionId === undefined ? null : before.sessionId,
    branch: resolver.branchFor(job.tip),
    worktree: before.worktree === undefined ? null : before.worktree,
    agent: before.agent === undefined ? null : before.agent,
    model: before.model || '',
    modelSource: before.modelSource || '',
    state: 'resolving',
    startedAt: claimedAt,
    deadlineAt,
    updatedAt: claimedAt,
    reason: '',
    owner,
    claimedAt,
  };
}

/**
 * `land resolve <jobId> --claim [--session <id>] [--json]`. It runs NO gate and
 * submits nothing: it marks this job's resolver key as owned by the session that is about to resolve
 * it (`/fleet-sync` in the user's own session), so the follower's `decide()` skips the key instead of
 * opening a second resolver for the same conflict.
 */
async function cmdClaim(opts, cwd) {
  const jobId = opts.positionals[0];
  if (!jobId) throw usageError('land resolve <jobId> --claim [--session <id>] [--json]');
  const ctx = context(cwd);
  const job = queue.readJob(ctx.root, jobId);
  if (!job || job.kind !== 'sync' || !RESOLVABLE_STATES.includes(job.state)) {
    throw landingError(
      'job_not_resolvable',
      `job ${jobId} is not a resolvable sync job`
        + `${job ? ` (kind ${job.kind || 'none'}, state ${job.state})` : ' (no such job)'}; `
        + 'only a kind:"sync" job in blocked or failed can be claimed',
      { jobId, kind: job ? job.kind || null : null, state: job ? job.state : null },
    );
  }

  const owner = claimOwner(opts);
  const key = resolver.jobKey(job);
  if (!key) {
    throw landingError('job_not_resolvable', `job ${jobId} has no base/tip pair to key a resolver record on`, { jobId });
  }

  const prev = await resolver.readState(ctx.common);
  const onDisk = prev.current && typeof prev.current === 'object' ? prev.current : null;
  const live = onDisk && onDisk.key === key && RESOLVER_LIVE_STATES.includes(onDisk.state) ? onDisk : null;
  // A session CTM started for this very key stands down — the user's session wins. Say so,
  // then claim anyway: the follower must not start a second resolver, and the record is the only place
  // it reads that from.
  if (live && !resolver.claimedBySession(live)) {
    progress(
      `resolve: ${key} already has a CTM-started resolver session ${live.sessionId || '(unnamed)'}; `
        + `${owner} claims it — CTM will not start a second one`,
    );
  }

  const claimedAt = queue.nowIso();
  const deadlineAt = new Date(Date.parse(claimedAt) + claimMaxMinutes(cwd) * 60 * 1000).toISOString();
  await resolver.writeState(ctx.common, {
    current: claimRecord(job, { owner, claimedAt, deadlineAt, prior: live }),
    history: prev.history,
  });

  const payload = { ok: true, key, owner };
  emitJsonOrLine(
    opts,
    payload,
    `resolve: claimed ${key} for ${owner}${live && live.sessionId ? ` (CTM's ${live.sessionId} stands down)` : ''}`,
  );
  return 0;
}

function exitCodeForVerdict(verdict) {
  if (verdict === 'landed' || verdict === 'queued') return 0;
  if (verdict === 'timeout') return 75;
  return 1;
}

async function cmdResolve(opts, cwd, deps = {}) {
  // `--claim` is the same verb's second half — mark the key owned and stop, before any of
  // the validate-and-submit work below (no --worktree, no gate, no job file).
  if (opts.flags.has('claim')) return cmdClaim(opts, cwd);
  const jobId = opts.positionals[0];
  if (!jobId) throw usageError('land resolve <jobId> --worktree <dir> [--wait] [--json]');
  const worktreeArg = opts.values.worktree;
  if (!worktreeArg) throw usageError('land resolve <jobId> requires --worktree <dir>');
  const worktree = path.resolve(cwd, worktreeArg);
  // The argument is proved through the git layer this module already uses, not `fs`: a path that is
  // not a worktree at all must be an argument error here, not a `git_failed` stack out of the first
  // `git status` below.
  if (runGitRaw(worktree, ['rev-parse', '--show-toplevel']).status !== 0) {
    throw usageError(`--worktree ${worktree} is not a git worktree`);
  }
  // A resolve job is an ordinary LANDING job, so enqueuing one on a mirror would queue
  // work no runner on this box can ever drain (and the runner it starts refuses). Refused with the
  // same `not_integrator` every other mirror refusal uses, before any of the validate-and-submit work
  // below — nothing is enqueued, nothing is read. The `--claim` half above is untouched, so a mirror
  // can still be the box that OWNS a resolver key; this module's imports are argument-checked first.
  forward.requireIntegrator(cwd);

  const ctx = context(cwd);
  const job = queue.readJob(ctx.root, jobId);
  if (!job || job.kind !== 'sync' || !RESOLVABLE_STATES.includes(job.state)) {
    throw landingError(
      'job_not_resolvable',
      `job ${jobId} is not a resolvable sync job`
        + `${job ? ` (kind ${job.kind || 'none'}, state ${job.state})` : ' (no such job)'}; `
        + 'only a kind:"sync" job in blocked or failed can be resolved',
      { jobId, kind: job ? job.kind || null : null, state: job ? job.state : null },
    );
  }

  const dirt = worktreeDirt(worktree);
  if (dirt.unmerged.length || dirt.dirty.length) {
    const paths = [...dirt.unmerged, ...dirt.dirty];
    throw landingError(
      'dirty_worktree',
      `${worktree} has ${dirt.unmerged.length} unmerged path(s) and ${dirt.dirty.length} modified tracked file(s) `
        + `(${paths.join(', ')}); commit the resolution before resolving`,
      { paths, unmerged: dirt.unmerged, dirty: dirt.dirty },
    );
  }

  const merge = resolutionCommit(worktree, job);
  if (!merge) {
    throw landingError(
      'head_not_merge',
      `no commit in ${job.base}..HEAD of ${worktree} merges exactly {${job.base}, ${job.tip}}; `
        + `merge origin/${job.branch || 'main'} into ${worktree} and commit the resolution`,
      { base: job.base, tip: job.tip, worktree },
    );
  }

  const hits = conflictMarkerHits(worktree, job.conflictPaths);
  if (hits.length) {
    throw landingError(
      'conflict_markers',
      `unresolved conflict markers in ${hits.join(', ')}`,
      { hits, paths: job.conflictPaths || [] },
    );
  }

  // Gates are read from the TARGET's committed policy, exactly as `land submit` reads them.
  const config = loadTargetLandingConfig(worktree);
  const branch = currentBranch(worktree);
  const tip = revParseOrNull(worktree, branchRef(branch));
  if (!tip) {
    throw landingError('git_failed', `cannot resolve ${branch} in ${worktree}`, { branch, worktree });
  }
  queue.reapDeadRunner(ctx.root);
  // The resolver regenerates NOTHING — it validates a hand-made merge commit — so the
  // derived-pin check runs with `regenerate: false`: a probe worktree at the resolver tip runs the
  // ratchet checks alone (the `.ctm.json#landing.refresh[]` entries are the file list the HINT names,
  // never a second derived-file list). A red refuses HERE, before `queue.enqueue`, so a stale broker
  // manifest or an over-ceiling test-file count never becomes a job the runner has to discover.
  const pins = await (deps.checkMergePins || checkMergePins)({
    cwd: worktree,
    config,
    commit: tip,
    regenerate: false,
    jobId: job.id,
    trainsRoot: train.trainsRoot(worktree, ctx.common).dir,
  });
  if (!pins.ok) {
    const detail = (pins.reds || []).map((red) => `${red.check} (exit ${red.exit === null ? 'n/a' : red.exit})`).join(', ');
    const hints = pins.hint && pins.hint.length ? pins.hint : refreshHints(pins.reds, config);
    throw landingError(
      'derived_pins_red',
      `${worktree} is on a commit with ${(pins.reds || []).length} red derived-pin check(s): ${detail}`
        + '; regenerate the derived files and commit the result before resolving',
      {
        jobId: job.id,
        tip,
        reds: pins.reds,
        // `next_step` is the field bin/land.js relays into the JSON error payload (its detail allow-
        // list), so the regenerate command reaches a caller that never parsed stderr.
        next_step: hints.length ? `regenerate the derived files: ${hints.join(' && ')}` : undefined,
      },
    );
  }

  // A held lane cannot resolve either. Refused BEFORE the enqueue (nothing is
  // written, the queue's job count is unchanged) unless the server layer proved a grant for this program.
  const admitted = await assertNotPublicationHeld({ cwd: worktree, branch, config });
  const record = resolveJobRecord(ctx, job, {
    branch, tip, worktree, config, publicationAdmission: admitted ? admitted.admission : null,
    program: admitted ? admitted.program : null,
  });
  progress(`resolve: submitting ${record.id} for ${job.id} (${branch}@${tip.slice(0, 12)}, gate lane ${record.gateLane})`);
  queue.enqueue(ctx.root, record);
  const started = syncCli.ensureRunner(ctx);
  if (started.pid !== null) queue.updateJob(ctx.root, record.id, { runnerPid: started.pid });

  const payload = { verdict: null, jobId: record.id, resolves: job.id, gateLane: record.gateLane };
  if (opts.flags.has('wait')) {
    // The wait is `land sync`'s own (sync-cli.js `waitForSyncJob`) — it already knows how to
    // tell "the runner died" from "still working", which a bare poll of the terminal state does not.
    const final = await syncCli.waitForSyncJob(ctx, record.id);
    payload.verdict = final.state;
    emitJsonOrLine(
      opts,
      payload,
      `resolve: job ${record.id} ${final.state}${final.reason ? ` (${final.reason})` : ''} for ${job.id}${record.gateLane === 'fast' ? ' [fast gate]' : ''}`,
    );
    return exitCodeForVerdict(final.state);
  }
  payload.verdict = 'queued';
  emitJsonOrLine(
    opts,
    payload,
    `resolve: job ${record.id} queued for ${job.id} on ${branch} [${record.gateLane} gate] (runner: ${started.runner})`,
  );
  return 0;
}

function currentBranch(worktree) {
  const res = runGitRaw(worktree, ['rev-parse', '--abbrev-ref', 'HEAD']);
  const name = res.status === 0 ? res.stdout.trim() : '';
  if (!name || name === 'HEAD') {
    throw landingError('detached_head', `${worktree} is on a detached HEAD; check out the resolver branch first`, { worktree });
  }
  return name;
}

function usageError(message) {
  const error = new Error(message);
  error.code = 'usage';
  return error;
}

// bin/land.js calls this once, at load, with its own process-level helpers — the same handshake
// sync-cli.js takes. A caller that forgets it gets no-op emitters, not a TypeError mid-command.
function configure(injected) {
  ({
    progress,
    emitJsonOrLine,
    context,
    branchRef,
    CONTRACT,
    WAIT_TIMEOUT_MS,
  } = injected);
  return module.exports;
}

module.exports = {
  configure,
  cmdResolve,
  cmdClaim,
  worktreeDirt,
  resolutionCommit,
  conflictMarkerHits,
  // The queue's own resolve reaches the same record builder and the same submit sequence
  // as the CLI verb above — exported so the conflict pass does not grow a second copy of either.
  resolveJobRecord,
  submitResolve,
};
