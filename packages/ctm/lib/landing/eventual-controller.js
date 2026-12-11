'use strict';
// Eventual controller (`integrateReady`): select a batch from the REAL queue snapshot, prepare the REAL train
// (including generated-file regeneration and the refresh pass), and land it through the durable
// integration transaction.
//
// What it never does: run a gate, publish, touch the target branch outside the transaction's guarded
// move, write a job's verification state, or start a verifier. The `pendingThroughOid` the
// transaction persists IS the durable verification wake; nothing here claims one was scheduled. This
// module is a landing-process API and must never be imported by an HTTP handler.
//
// Ordering, and why each step sits where it does:
//   * RECOVERY FIRST — an outstanding intent is completed or surfaced before a new batch is prepared.
//   * enrollment/identity/pin checks, then the DEBT LIMIT, both before any merge work.
//   * a SNAPSHOT under the short root mutex: control, progress, the full queue order and the exact
//     queued job records. `takeNextBatch` is deliberately not used — it rewrites unrelated
//     `in_progress` jobs — and no Git subprocess runs under the mutex.
//   * everything Git-shaped (dependency ancestry, previews, trains, the refresh pass) outside it, asynchronously.
//   * the commit through integration-transaction with the caller's exact job snapshots, so a job that
//     moved while the train was being prepared refuses with ZERO ref movement.
//   * queue cleanup and bypass accounting only after the commit, where a telemetry failure can never
//     be read as a rollback of a ref move that already happened.

const { landingError } = require('./git');
const state = require('./state');
const queue = require('./queue');
// The held-job predicate (lib/landing/queue-holds.js) — one implementation, read here so
// the integration transaction's candidate snapshot agrees with the runner's runnable filter.
const { isHeld } = require('./queue-holds');
// The moot-preempt predicate (lib/landing/stop.js) — a `preempt` on a
// job that is not `in_progress` names nothing to stop and must not hide the job from selection.
const { isMootPreempt } = require('./stop');
const progressStore = require('./eventual-state');
const publicationStore = require('./publication-store');
const runtimePin = require('./runtime-pin');
const lease = require('./lease');
const train = require('./train');
const git = require('./git');
const config = require('./config');
const selector = require('./batch-selector');
const transaction = require('./integration-transaction');

const DEFAULT_CAPACITY = 8;
const DEFAULT_MAX_DEBT_BATCHES = 2;
// The integration debt cap is 2. A caller may NARROW it to 1, never widen it.
const WIDEST_MAX_DEBT_BATCHES = 2;
// queue.js's EVENT_CONTRACT: an event row carries metrics schema 2, a transition row state contract 1.
const METRIC_EVENT_CONTRACT = 2;
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const OID_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const ZERO_OID_RE = /^0+$/;

// The exact dependency surface this module calls, so an injected substitute is checked before use.
const DEPENDENCIES = {
  state: ['withMutex'],
  queue: ['readQueue', 'readJob', 'writeQueue', 'sortOrder', 'jobFile', 'appendMetric', 'nowIso',
    'newBatchId', 'heldByTargetMove', 'heldByNotBefore', 'isTerminal'],
  progressStore: ['readProgress'],
  publicationStore: ['readControl', 'writeDurableJson'],
  runtimePin: ['resolveRuntimePin'],
  lease: ['read', 'isDead'],
  train: ['buildBatchTrain', 'regenerateTrain', 'refreshTrain', 'matchingRegenerateEntries',
    'matchingRefreshEntries', 'linkCachePaths', 'trainsRoot', 'trainDirFor', 'removeTrainWorktree'],
  git: ['isAncestor', 'revParseOrNull'],
  config: ['loadTargetLandingConfig'],
  selector: ['selectBatchAsync'],
  transaction: ['recoverIntegration', 'commitIntegration', 'retryIntegration'],
};

// --- inputs and dependencies ---------------------------------------------------------------------

function failure(code, message, extra) {
  return landingError(code, message, extra);
}

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isSafeId(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 200 && SAFE_ID.test(value);
}

function isOid(value) {
  return typeof value === 'string' && OID_RE.test(value) && !ZERO_OID_RE.test(value);
}

function productionDeps() {
  return {
    state,
    queue,
    progressStore,
    publicationStore,
    runtimePin,
    lease,
    train,
    git,
    config,
    selector,
    transaction,
  };
}

function resolveDeps(deps) {
  const resolved = productionDeps();
  if (deps === undefined || deps === null) return resolved;
  if (!isRecord(deps)) throw failure('controller_request_invalid', 'deps must be a record of injected dependencies');
  for (const key of Object.keys(deps)) {
    const fns = DEPENDENCIES[key];
    if (fns === undefined) throw failure('controller_request_invalid', `unknown dependency ${key}`, { key });
    const value = deps[key];
    if (!isRecord(value)) throw failure('controller_dependency_invalid', `dependency ${key} must be a module-like record`, { key });
    for (const fn of fns) {
      if (typeof value[fn] !== 'function') {
        throw failure('controller_dependency_invalid', `dependency ${key} must provide ${fn}()`, { key, fn });
      }
    }
    resolved[key] = value;
  }
  return resolved;
}

// ctx.cwd/root/common are the caller's repository, landing root and git common dir; ctx.token is the
// WRITER LEASE the caller already holds. This function never claims, releases or reaps a lease.
function resolveCtx(ctx) {
  if (!isRecord(ctx)) throw failure('controller_request_invalid', 'ctx must be a record');
  for (const key of ['cwd', 'root', 'common']) {
    if (typeof ctx[key] !== 'string' || ctx[key] === '') throw failure('controller_request_invalid', `ctx.${key} must be a non-empty path`);
  }
  if (!isSafeId(ctx.token)) throw failure('controller_request_invalid', 'ctx.token must be a non-empty printable writer lease token');
  return { cwd: ctx.cwd, root: ctx.root, common: ctx.common, token: ctx.token };
}

function resolveOptions(options, d) {
  if (options === undefined || options === null) options = {};
  if (!isRecord(options)) throw failure('controller_request_invalid', 'options must be an object');
  const capacity = options.capacity === undefined ? DEFAULT_CAPACITY : options.capacity;
  if (!Number.isSafeInteger(capacity) || capacity < 1) {
    throw failure('controller_request_invalid', 'capacity must be a positive safe integer');
  }
  const maxDebtBatches = options.maxDebtBatches === undefined ? DEFAULT_MAX_DEBT_BATCHES : options.maxDebtBatches;
  if (!Number.isSafeInteger(maxDebtBatches) || maxDebtBatches < 1 || maxDebtBatches > WIDEST_MAX_DEBT_BATCHES) {
    throw failure('controller_request_invalid', `maxDebtBatches may only narrow to 1 (the cap is ${WIDEST_MAX_DEBT_BATCHES})`);
  }
  const batchId = options.batchId === undefined ? d.queue.newBatchId() : options.batchId;
  if (!isSafeId(batchId)) throw failure('controller_request_invalid', 'batchId must be a safe non-empty id');
  const intentId = options.intentId === undefined ? `ev-${batchId}` : options.intentId;
  if (!isSafeId(intentId)) throw failure('controller_request_invalid', 'intentId must be a safe non-empty id');
  return { capacity, maxDebtBatches, batchId, intentId };
}

// --- enrollment ---------------------------------------------------------------------------------

function readEnrolled(d, scope) {
  const control = d.publicationStore.readControl(scope.root);
  if (control === null || control.controlVersion !== 2) {
    throw failure('mode_unenrolled', `${scope.root} has no v2 publication control`, { root: scope.root });
  }
  const progress = d.progressStore.readProgress(scope.root);
  if (progress === null) throw failure('mode_unenrolled', `${scope.root} has no v2 progress record`, { root: scope.root });
  return { control, progress };
}

// Identity, engine and generation must agree across the control, the progress record and the
// proof-backed engine pin. The writer lease is validated by the transaction (one implementation).
function assertIdentity(d, scope, control, progress) {
  if (control.installationId !== control.publisherId) {
    throw failure('publisher_mismatch', 'this installation is not the publisher', {
      installationId: control.installationId, publisherId: control.publisherId,
    });
  }
  const integration = control.integration;
  const drift = [];
  if (integration.mode !== progress.mode) drift.push('mode');
  if (integration.ref !== progress.integrationRef) drift.push('integrationRef');
  if (integration.validatedRef !== progress.validatedRef) drift.push('validatedRef');
  if (integration.generation !== progress.generation) drift.push('generation');
  if (control.installationId !== progress.installationId) drift.push('installationId');
  if (integration.mode === 'optimistic-main' && integration.ref !== `refs/heads/${control.target}`) {
    drift.push('target');
  }
  if (drift.length) {
    throw failure('integration_ref_mismatch', `control and progress disagree on ${drift.join(', ')}`, { drift });
  }
  const resolved = d.runtimePin.resolveRuntimePin({ cwd: scope.cwd, root: scope.root });
  const pin = isRecord(resolved) ? resolved.pin : null;
  if (!isRecord(pin) || typeof pin.engineRevision !== 'string' || pin.engineRevision === '') {
    throw failure('runtime_pin_unproven', 'no proof-backed engine pin is recorded', { root: scope.root });
  }
  if (pin.engineRevision !== progress.engineRevision) {
    throw failure('engine_revision_mismatch', 'the pinned engine revision is not the progress record\'s', {
      pin: pin.engineRevision, progress: progress.engineRevision,
    });
  }
  return pin;
}

// --- snapshot (under the root mutex, no Git, no await) -------------------------------------------

// The caller's writer lease, checked BEFORE any selection or merge work: a dead or foreign token must
// never spend minutes building a train. (The transaction re-checks it under its own mutex.)
function assertWriterLease(d, scope) {
  const held = d.lease.read(scope.root);
  if (!isRecord(held) || held.token !== scope.token) {
    throw failure('integration_lease_not_held', `the writer lease in ${scope.root} is not held by this token`, { root: scope.root });
  }
  const dead = d.lease.isDead(held);
  if (typeof dead !== 'boolean') throw failure('controller_dependency_invalid', 'lease.isDead must return a boolean');
  if (dead) throw failure('integration_lease_not_held', `the writer lease in ${scope.root} is dead`, { root: scope.root });
}

function isCandidate(q, job, integratedOid) {
  if (!isRecord(job) || job.state !== 'queued') return false;
  // A `preempt` on a job that is already back in the queue (or was
  // never taken) is MOOT — it named a running job — and must NOT hide the job from selection forever
  // (`stop.js#isMootPreempt`; the preempt stranded <job-id> exactly here). A `cancel` or a
  // `requeue` is a standing intent and still blocks, exactly as before.
  if (job.stopRequest && !isMootPreempt(job.stopRequest, job.state)) return false;
  // A job HELD for its submitter is not
  // runnable, so the integration transaction must not pick it up either — same predicate the runner's
  // runnable filter uses (`lib/landing/queue-batches.js`), reused rather than re-implemented.
  if (isHeld(job)) return false;
  // This is the target-move hold and the INCONCLUSIVE wall-clock hold the runner honours, reused
  // rather than re-implemented.
  if (q.heldByTargetMove(job, integratedOid)) return false;
  if (q.heldByNotBefore(job)) return false;
  return typeof job.tip === 'string' && job.tip.length > 0;
}

// The identity the snapshot must still agree with, captured BEFORE any expensive Git work.
function snapshotExpectation(control, progress, opts) {
  return {
    installationId: control.installationId,
    publisherId: control.publisherId,
    generation: progress.generation,
    integrationRef: progress.integrationRef,
    validatedRef: progress.validatedRef,
    mode: progress.mode,
    engineRevision: progress.engineRevision,
    revision: progress.revision,
    integratedOid: progress.integratedOid,
    debtCount: progress.debtBatchIds.length,
    maxDebtBatches: opts.maxDebtBatches,
  };
}

function snapshotDriftFields(control, progress, expected) {
  const integration = control.integration;
  const drift = [];
  // The CONTROL side of the same expectation: a control-only move (generation, refs, mode, a
  // publication that is no longer held, or an intent that appeared) must waste no preview work.
  if (control.installationId !== expected.installationId) drift.push('control.installationId');
  if (control.publisherId !== expected.publisherId) drift.push('control.publisherId');
  if (integration.generation !== expected.generation) drift.push('control.integration.generation');
  if (integration.ref !== expected.integrationRef) drift.push('control.integration.ref');
  if (integration.validatedRef !== expected.validatedRef) drift.push('control.integration.validatedRef');
  if (integration.mode !== expected.mode) drift.push('control.integration.mode');
  if (integration.intentId !== null) drift.push('control.integration.intentId');
  if (control.publication !== 'held' && control.publication !== 'holding') drift.push('control.publication');
  // ...and the progress side, including both identities.
  if (progress.installationId !== expected.installationId) drift.push('progress.installationId');
  if (progress.publisherId !== expected.publisherId) drift.push('progress.publisherId');
  if (progress.generation !== expected.generation) drift.push('progress.generation');
  if (progress.integrationRef !== expected.integrationRef) drift.push('progress.integrationRef');
  if (progress.validatedRef !== expected.validatedRef) drift.push('progress.validatedRef');
  if (progress.mode !== expected.mode) drift.push('progress.mode');
  if (progress.engineRevision !== expected.engineRevision) drift.push('progress.engineRevision');
  if (progress.revision !== expected.revision) drift.push('progress.revision');
  if (progress.integratedOid !== expected.integratedOid) drift.push('progress.integratedOid');
  if (progress.debtBatchIds.length !== expected.debtCount) drift.push('progress.debtBatchIds');
  return drift;
}

// The exact queued records and the queue's own order semantics, read once, inside one mutex hold, and
// re-checked against the pre-merge expectation: the identity, the revision/base and the debt cap must
// still hold before a single Git process runs. Unrelated `in_progress` rows are read, never rewritten.
function takeSnapshot(d, scope, expected) {
  const control = d.publicationStore.readControl(scope.root);
  const progress = d.progressStore.readProgress(scope.root);
  if (control === null || control.controlVersion !== 2 || progress === null) {
    throw failure('mode_unenrolled', `${scope.root} is not enrolled`, { root: scope.root });
  }
  const drift = snapshotDriftFields(control, progress, expected);
  if (drift.length) {
    throw failure('integration_snapshot_drift', `the installation moved before any merge work (${drift.join(', ')})`, { drift });
  }
  if (progress.debtBatchIds.length >= expected.maxDebtBatches) {
    throw failure('integration_debt_limit', 'integration debt reached its cap while the batch was prepared', {
      disposition: 'debt_limit',
    });
  }
  const order = d.queue.readQueue(scope.root).order;
  const jobs = new Map();
  for (const id of order) {
    const job = d.queue.readJob(scope.root, id);
    if (job) jobs.set(id, job);
  }
  const candidates = [];
  for (const id of order) {
    const job = jobs.get(id);
    // The SNAPSHOT's own integrated OID decides the target-move hold, never an older read.
    if (isCandidate(d.queue, job, progress.integratedOid)) candidates.push(job);
  }
  return { control, progress, order, jobs, candidates };
}

// --- selection inputs ---------------------------------------------------------------------------

function selectorRow(job) {
  return {
    id: job.id,
    tip: job.tip,
    revision: job.revision === undefined ? 0 : job.revision,
    priority: job.priority === undefined ? 'normal' : job.priority,
    bypasses: job.bypasses === undefined ? 0 : job.bypasses,
    dependsOn: Array.isArray(job.dependsOn) ? job.dependsOn : [],
    // A missing manifest is uncertainty and stays missing: no cost is ever invented for it.
    manifest: job.manifest === undefined ? null : job.manifest,
  };
}

// A dependency pin is satisfied ONLY by real Git ancestry of its exact submitted tip at the
// integrated OID — `state: landed` alone is not proof, and this runs outside the mutex.
function satisfiedPinsFor(d, scope, candidates, integratedOid) {
  const pins = new Map();
  for (const job of candidates) {
    const deps = Array.isArray(job.dependsOn) ? job.dependsOn : [];
    for (const dep of deps) {
      if (!isRecord(dep) || typeof dep.tip !== 'string') continue;
      const key = `${dep.jobId}\u0000${dep.tip}`;
      if (pins.has(key)) continue;
      if (d.git.isAncestor(scope.cwd, dep.tip, integratedOid)) pins.set(key, { jobId: dep.jobId, tip: dep.tip });
    }
  }
  return [...pins.values()];
}

function selectionEvidence(plan, extra = {}) {
  return {
    strategy: plan.strategy,
    previewCount: plan.previewCount,
    previewBound: plan.previewBound,
    optimizationLimited: plan.optimizationLimited,
    cost: plan.cost,
    oversized: plan.oversized,
    selected: plan.selected.slice(),
    deferred: plan.deferred.map((row) => ({ ...row })),
    bypassed: Array.isArray(plan.bypassed) ? plan.bypassed.slice() : [],
    ...extra,
  };
}

// --- train preparation (async, outside the mutex, real Git only) ---------------------------------

function previewKey(head, tip) {
  return `${head === null ? 'null' : head}\u0000${tip}`;
}

// Cleanup must never mask the primary outcome: a failed removal is recorded as evidence and the
// original error (or the successful result) is what the caller sees.
function removeTaskWorktree(d, scope, dir, cleanupFailures) {
  try {
    d.train.removeTrainWorktree(scope.cwd, dir);
  } catch (error) {
    cleanupFailures.push({ dir, message: error && error.message ? error.message : String(error) });
  }
}

// A conflict whose paths are ALL owned by `landing.regenerate` entries is resolved by the existing
// generator in its own task worktree; a handwritten conflict stays DEFERRED (head unchanged, the
// paths reported) so the selector backfills with independent jobs instead of blocking them.
async function resolveConflict(d, scope, loaded, job, base, conflicts, cachePaths, rootDir, seq, cleanupFailures) {
  const entries = d.train.matchingRegenerateEntries(loaded, conflicts);
  if (entries === null) return { head: base, conflicts };
  const dir = d.train.trainDirFor(rootDir, `${job.id}-${seq}`);
  try {
    const built = await d.train.regenerateTrain({
      cwd: scope.cwd,
      dir,
      job: { id: job.id, tip: job.tip, branch: job.branch || `job(${job.id})` },
      base,
      conflicts,
      entries,
      log: null,
      signal: null,
      // The generators run AFTER this: a command that needs a cache-backed dependency finds it linked.
      prepareWorktree: cachePaths.length
        ? ({ dir: worktreeDir }) => d.train.linkCachePaths(worktreeDir, scope.cwd, cachePaths)
        : undefined,
    });
    // No fallback: a regenerated train that is not a commit id is a refusal, never a silent base.
    if (!isOid(built.train)) {
      throw failure('integration_regenerated_invalid', `${job.id}: regenerateTrain did not produce a commit id`, {
        jobId: job.id, train: built.train,
      });
    }
    return { head: built.train, conflicts: [] };
  } finally {
    removeTaskWorktree(d, scope, dir, cleanupFailures);
  }
}

// A clean merge's head must be a real commit id, and its conflict list must be EMPTY — anything else
// is a refusal rather than a plan built from an object this module does not understand.
function cleanPreview(built, job) {
  if (!isOid(built.train)) {
    throw failure('integration_train_invalid', `${job.id}: the prepared train head is not a commit id`, { jobId: job.id, head: built.train });
  }
  if (Array.isArray(built.skipped) && built.skipped.length) {
    throw failure('integration_train_invalid', `${job.id}: the train reported skipped members for a clean preview`, { jobId: job.id });
  }
  return { head: built.train, conflicts: [] };
}

// Select, then prepare: one cached preview per (head, tip) pair feeds the selector, and the winner's
// chain is reconstructed from THOSE previews — rebuilding it would silently discard a regenerated
// commit the selector already accounted for. The refresh pass runs on the final train with a
// synthetic job whose tip IS that train, so the refreshed commit keeps every member tip as an ancestor.
async function prepareTrain(d, scope, snapshot, opts) {
  const loaded = d.config.loadTargetLandingConfig(scope.cwd);
  const cachePaths = Array.isArray(loaded.cachePaths) ? loaded.cachePaths : [];
  const rootDir = d.train.trainsRoot(scope.cwd, scope.common).dir;
  const integratedOid = snapshot.progress.integratedOid;
  const memo = new Map();
  const effects = [];
  const cleanupFailures = [];
  let seq = 0;

  const preview = async (head, job) => {
    const base = head === null ? integratedOid : head;
    // Keyed by the RESOLVED base: the selector's first pair arrives as `head === null` and the chain
    // walk below starts from `integratedOid`, so one normalization keeps them the same entry (and
    // makes a later explicit `(integratedOid, tip)` request a cache hit instead of a second effect).
    const key = previewKey(base, job.tip);
    const cached = memo.get(key);
    if (cached) return cached;
    const built = d.train.buildBatchTrain(scope.cwd, loaded.target, [{ id: job.id, tip: job.tip }], { baseOid: base });
    // buildBatchTrain reports `train`/`unchanged` PLUS `skipped[]` — there is no `conflict` kind, and
    // the member's own skipped entry is what says this job conflicts with this head.
    const skipped = Array.isArray(built.skipped) ? built.skipped.find((entry) => entry.id === job.id) : null;
    let resolved;
    if (skipped) {
      const conflicts = Array.isArray(skipped.paths) ? skipped.paths.slice() : [];
      if (!conflicts.length) {
        throw failure('integration_conflict_invalid', `${job.id}: a conflict was reported with no paths`, { jobId: job.id });
      }
      seq += 1;
      resolved = await resolveConflict(d, scope, loaded, job, base, conflicts, cachePaths, rootDir, seq, cleanupFailures);
    } else {
      resolved = cleanPreview(built, job);
    }
    memo.set(key, resolved);
    effects.push({ jobId: job.id, base, head: resolved.head, conflicts: resolved.conflicts.slice() });
    return resolved;
  };

  const plan = await d.selector.selectBatchAsync({
    jobs: snapshot.candidates.map(selectorRow),
    capacity: opts.capacity,
    satisfiedPins: satisfiedPinsFor(d, scope, snapshot.candidates, integratedOid),
    preview,
  });

  // Walk the winner's selected ids in the EXACT order the plan returned them — the selector already
  // built them as a chain — and never search the memo for "some" preview that happens to continue.
  const chain = [];
  let head = integratedOid;
  for (const id of plan.selected) {
    const job = snapshot.jobs.get(id);
    const cached = job ? memo.get(previewKey(head, job.tip)) : undefined;
    // The cached entry has to be a CLEAN, real continuation — not merely present: a preview that
    // carried conflicts, or a head that is not a non-zero commit id, is not a chain link.
    if (!cached || !isOid(cached.head) || !Array.isArray(cached.conflicts) || cached.conflicts.length !== 0) {
      throw failure('selection_chain_unavailable', `${id} has no clean cached preview continuing from ${head}`, {
        jobId: id, head, cached: cached || null,
      });
    }
    head = cached.head;
    chain.push({ id, oid: head });
  }

  let finalOid = chain.length ? chain[chain.length - 1].oid : integratedOid;
  let refreshed = [];
  const refreshEntries = d.train.matchingRefreshEntries(loaded);
  if (chain.length && refreshEntries.length) {
    const dir = d.train.trainDirFor(rootDir, `${opts.batchId}-refresh`);
    try {
      const next = await d.train.refreshTrain({
        cwd: scope.cwd,
        dir,
        job: { id: opts.batchId, tip: finalOid, branch: `eventual(${opts.batchId})` },
        built: { base: integratedOid, train: finalOid },
        entries: refreshEntries,
        log: null,
        signal: null,
        prepareWorktree: cachePaths.length
          ? ({ dir: worktreeDir }) => d.train.linkCachePaths(worktreeDir, scope.cwd, cachePaths)
          : undefined,
      });
      // No fallback either: a refresh whose train is not a commit id is a refusal.
      if (!isOid(next.train)) {
        throw failure('integration_refresh_invalid', 'refreshTrain did not produce a commit id', { train: next.train });
      }
      finalOid = next.train;
      refreshed = Array.isArray(next.refreshed) ? next.refreshed.slice() : [];
    } finally {
      removeTaskWorktree(d, scope, dir, cleanupFailures);
    }
  }

  // EVERY selected tip must really be contained by the OID about to be landed — after the refresh,
  // which is the commit the ref will point at.
  for (const { id } of chain) {
    const job = snapshot.jobs.get(id);
    if (!d.git.isAncestor(scope.cwd, job.tip, finalOid)) {
      throw failure('integration_tip_missing', `${finalOid} does not contain the submitted tip of ${id}`, {
        jobId: id, tip: job.tip, train: finalOid,
      });
    }
  }
  return { plan, chain, finalOid, refreshed, effects, cleanupFailures };
}

// --- post-commit queue maintenance --------------------------------------------------------------

// Canonical JSON (recursively sorted keys) for the "exact unchanged snapshot" comparison.
function stableJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(',')}}`;
}

// After the commit: drop what the queue no longer owns (the jobs this transaction just landed are
// terminal, and `sortOrder` is the queue's own authority on that) while keeping everything enqueued
// while the train was being prepared, then bump `bypasses` for the selector's bypassed ids — and ONLY
// where the current record is still the exact queued snapshot the plan was built from.
function cleanQueueAfterCommit(d, scope, snapshot, bypassed) {
  return d.state.withMutex(scope.root, () => {
    const order = d.queue.readQueue(scope.root).order;
    const jobsById = {};
    const kept = [];
    for (const id of order) {
      const job = d.queue.readJob(scope.root, id);
      if (!job) continue;
      jobsById[id] = job;
      kept.push(id);
    }
    d.queue.writeQueue(scope.root, d.queue.sortOrder(kept, jobsById));
    const bumped = [];
    for (const id of bypassed) {
      const job = jobsById[id];
      const snapshotJob = snapshot.jobs.get(id);
      if (!job || !snapshotJob || job.state !== 'queued') continue;
      if (stableJson(job) !== stableJson(snapshotJob)) continue;
      const next = { ...job, bypasses: (job.bypasses === undefined ? 0 : job.bypasses) + 1 };
      d.publicationStore.writeDurableJson(d.queue.jobFile(scope.root, id), next);
      bumped.push(id);
    }
    return { order: d.queue.readQueue(scope.root).order, bumped };
  });
}

// Selection telemetry is evidence, never a verdict: a failed metric write cannot reinterpret a
// completed ref movement as a rollback.
function recordSelection(d, scope, entry) {
  try {
    d.queue.appendMetric(scope.root, { contract: METRIC_EVENT_CONTRACT, event: 'selection', at: d.queue.nowIso(), ...entry });
    return { recorded: true };
  } catch (error) {
    return { recorded: false, message: error && error.message ? error.message : String(error) };
  }
}

// --- the API ------------------------------------------------------------------------------------

async function integrateReady(ctx, options = {}, deps = {}) {
  const d = resolveDeps(deps);
  const scope = resolveCtx(ctx);
  const opts = resolveOptions(options, d);
  const tctx = { cwd: scope.cwd, root: scope.root, token: scope.token };

  // 1. Recover the current intent FIRST. A blocked retryable intent is retried once on the SAME
  //    intent and generation; every other blocked outcome is surfaced, never silently overwritten.
  const recovery = await d.transaction.recoverIntegration(tctx);
  if (recovery.blockedIntentIds.length) {
    const blocked = recovery.blockedIntentIds[0];
    if (recovery.dispositions[blocked] !== 'retry') {
      return { intentId: blocked, oid: null, jobIds: [], disposition: 'conflict', recovery };
    }
    const retried = d.transaction.retryIntegration(tctx);
    if (retried.disposition !== 'integrated') {
      return { intentId: retried.intentId, oid: retried.oid, jobIds: [], disposition: 'conflict', retry: retried };
    }
    return { intentId: retried.intentId, oid: retried.oid, jobIds: retried.jobIds.slice(), disposition: 'integrated', retried: true };
  }

  // 2. Enrollment, identity and the proof-backed engine pin — all before any merge work.
  const { control, progress } = readEnrolled(d, scope);
  assertIdentity(d, scope, control, progress);
  // ...and the caller's lease, so a foreign or dead writer never starts a train.
  assertWriterLease(d, scope);

  // 3. The DEBT LIMIT is admission policy, checked before a train is built.
  if (progress.debtBatchIds.length >= opts.maxDebtBatches) {
    return {
      intentId: null, oid: progress.integratedOid, jobIds: [], disposition: 'debt_limit',
      debtBatchIds: progress.debtBatchIds.slice(),
    };
  }

  // 4. Snapshot under the short root mutex (re-checking identity/revision/base/debt before any Git),
  //    then 5. select and prepare outside it.
  const expected = snapshotExpectation(control, progress, opts);
  const snapshot = d.state.withMutex(scope.root, () => takeSnapshot(d, scope, expected));
  const prepared = await prepareTrain(d, scope, snapshot, opts);
  const selection = selectionEvidence(prepared.plan, {
    effects: prepared.effects,
    cleanupFailures: prepared.cleanupFailures,
    base: snapshot.progress.integratedOid,
    train: prepared.plan.selected.length ? prepared.finalOid : null,
  });
  if (!prepared.plan.selected.length) {
    recordSelection(d, scope, { ...selection, intentId: null, disposition: 'empty' });
    return { intentId: null, oid: snapshot.progress.integratedOid, jobIds: [], disposition: 'empty', selection };
  }

  // 6. The guarded commit carries the exact snapshots the plan was built from: a job that moved while
  //    the train was prepared refuses with zero ref movement.
  const request = {
    intentId: opts.intentId,
    batchId: opts.batchId,
    generation: snapshot.control.integration.generation,
    expectedRevision: snapshot.progress.revision,
    oldOid: snapshot.progress.integratedOid,
    newOid: prepared.finalOid,
    jobPins: prepared.plan.selected.map((id) => ({ jobId: id, tip: snapshot.jobs.get(id).tip })),
    expectedJobs: prepared.plan.selected.map((id) => snapshot.jobs.get(id)),
  };
  const committed = d.transaction.commitIntegration(tctx, request);
  if (committed.disposition !== 'integrated') {
    recordSelection(d, scope, { ...selection, intentId: committed.intentId, disposition: committed.disposition });
    return { intentId: committed.intentId, oid: committed.oid, jobIds: [], disposition: committed.disposition, selection };
  }

  // 7. Queue maintenance and telemetry run AFTER the ref move; neither can turn it back.
  let cleanup = { bumped: [] };
  let cleanupError = null;
  try {
    cleanup = cleanQueueAfterCommit(d, scope, snapshot, selection.bypassed);
  } catch (error) {
    cleanupError = error;
  }
  const telemetry = recordSelection(d, scope, {
    ...selection,
    intentId: committed.intentId,
    disposition: 'integrated',
    bypassBumped: cleanup.bumped,
    queueCleanupFailed: cleanupError ? String(cleanupError.message || cleanupError) : null,
  });
  return {
    intentId: committed.intentId,
    oid: committed.oid,
    jobIds: committed.jobIds.slice(),
    disposition: 'integrated',
    selection,
    refreshed: prepared.refreshed,
    bypassBumped: cleanup.bumped,
    telemetry,
  };
}

module.exports = {
  DEFAULT_CAPACITY,
  DEFAULT_MAX_DEBT_BATCHES,
  WIDEST_MAX_DEBT_BATCHES,
  DEPENDENCIES,
  resolveDeps,
  resolveCtx,
  resolveOptions,
  readEnrolled,
  assertIdentity,
  assertWriterLease,
  takeSnapshot,
  snapshotExpectation,
  snapshotDriftFields,
  selectorRow,
  satisfiedPinsFor,
  prepareTrain,
  cleanQueueAfterCommit,
  recordSelection,
  integrateReady,
};
