'use strict';
// Durable integration transaction.
//
// ONE transaction moves an ALREADY BUILT train onto the control's integration ref and records the
// durable projection of that move. It never selects jobs, builds a train, runs a gate or publishes:
// the caller hands it the exact `newOid` and the exact job pins it selected, and this module's whole
// job is to make the ref move and its durable record agree — or to refuse.
//
// Order, all under ONE short root mutex with the caller's own writer lease already held:
//
//   fsync journal intent -> persist control integration intent -> guarded ref move (train.landTrain)
//   -> read the ACTUAL ref and journal the observation -> project progress + jobs -> clear the
//   control intent LAST.
//
// A failure is never read as a rollback: whatever the ref says afterwards is what gets journaled, and
// an unreadable ref stays UNKNOWN (no outcome appended, no projection, the intent left in place for
// recovery). `recoverIntegration` reads the ONE intent the control names and finishes idempotently,
// so a crash between the move and its projections is a completion, not a second move.
//
// Dependencies are the production modules by default and may be injected for deterministic tests. An
// injected dependency that returns a thenable or a shape this module does not understand is REFUSED,
// never treated as an allow: there is no "assume fine" default and no module-level mutable config.

const path = require('path');

const { landingError } = require('./git');
const state = require('./state');
const publicationStore = require('./publication-store');
const progressStore = require('./eventual-state');
const journal = require('./journal');
const runtimePin = require('./runtime-pin');
const lease = require('./lease');
const git = require('./git');
const train = require('./train');
const queue = require('./queue');

const BRANCH_PREFIX = 'refs/heads/';
const OID_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const ZERO_OID_RE = /^0+$/;
const ID_MAX = 200;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
// The integration debt cap. There is no repair bypass yet (that arrives with the proof), so at
// the cap the transaction REFUSES with a typed `integration_debt_limit` rather than quietly forgiving
// or dropping recorded debt.
const DEBT_LIMIT = 2;

const REQUEST_KEYS = ['intentId', 'batchId', 'generation', 'expectedRevision', 'oldOid', 'newOid', 'jobPins'];
// Exactly ONE optional key, additive and backwards-compatible. `expectedJobs` carries the
// caller's exact JSON snapshot of each selected job at the moment it selected them; a job that moved
// under that snapshot refuses BEFORE the intent is appended (see assertJobSnapshots).
const REQUEST_OPTIONAL_KEYS = ['expectedJobs'];
const PIN_KEYS = ['jobId', 'tip'];
// The exact dependency surface this module calls, so an injected substitute is checked BEFORE it is
// used and a partial one is a refusal rather than a later TypeError.
const DEPENDENCIES = {
  state: ['withMutex', 'landingDir'],
  publicationStore: ['readControl', 'replaceControlLocked'],
  progressStore: ['readProgress', 'replaceProgressLocked', 'progressFile'],
  journal: ['appendIntentLocked', 'readIntent', 'recoverIntentLocked'],
  runtimePin: ['resolveRuntimePin', 'readRuntimePin'],
  lease: ['read', 'isDead'],
  git: ['revParseOrNull', 'isAncestor'],
  train: ['landTrain'],
  queue: ['readJob', 'jobFile'],
  store: ['writeDurableJson'],
};

// --- small validators --------------------------------------------------------------------------

function failure(code, message, extra) {
  return landingError(code, message, extra);
}

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isThenable(value) {
  return Boolean(value) && (typeof value === 'object' || typeof value === 'function')
    && typeof value.then === 'function';
}

function hasExactKeys(value, keys) {
  if (!isRecord(value)) return false;
  if (Object.keys(value).length !== keys.length) return false;
  return keys.every((key) => Object.prototype.hasOwnProperty.call(value, key));
}

function isPositiveSafeInteger(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function isSafeId(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > ID_MAX) return false;
  if (CONTROL_CHARS.test(value)) return false;
  return !value.includes('/') && !value.includes('\\') && !value.includes('..');
}

function isOid(value) {
  return typeof value === 'string' && OID_RE.test(value) && !ZERO_OID_RE.test(value);
}

// Canonical JSON (recursively sorted keys), used for the field-for-field pin comparison: an oid-only
// comparison would call two records equal while the proof, the revision or the CLI path had moved.
function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
}

// --- dependencies ------------------------------------------------------------------------------

function productionDeps() {
  return {
    state,
    publicationStore,
    progressStore,
    journal,
    runtimePin,
    lease,
    git,
    train,
    queue,
    store: { writeDurableJson: publicationStore.writeDurableJson },
  };
}

function resolveDeps(deps) {
  const resolved = productionDeps();
  if (deps === undefined || deps === null) return resolved;
  if (!isRecord(deps)) throw failure('integration_request_invalid', 'deps must be a record of injected dependencies');
  for (const key of Object.keys(deps)) {
    const fns = DEPENDENCIES[key];
    if (fns === undefined) throw failure('integration_request_invalid', `unknown dependency ${key}`, { key });
    const value = deps[key];
    if (!isRecord(value)) {
      throw failure('integration_dependency_invalid', `dependency ${key} must be a module-like record`, { key });
    }
    for (const fn of fns) {
      if (typeof value[fn] !== 'function') {
        throw failure('integration_dependency_invalid', `dependency ${key} must provide ${fn}()`, { key, fn });
      }
    }
    resolved[key] = value;
  }
  return resolved;
}

// Every dependency call goes through here: a thenable result is a refused substitute, never awaited
// (this module is synchronous and holds the root mutex, so awaiting is exactly what must not happen).
function callDependency(label, fn) {
  const value = fn();
  if (isThenable(value)) {
    throw failure('integration_dependency_invalid', `${label} returned a thenable: this transaction is synchronous`, { label });
  }
  return value;
}

function recordOrNull(label, fn) {
  const value = callDependency(label, fn);
  if (value === null || value === undefined) return null;
  if (!isRecord(value)) throw failure('integration_dependency_invalid', `${label} must return a record or null`, { label });
  return value;
}

function recordOf(label, fn) {
  const value = recordOrNull(label, fn);
  if (value === null) throw failure('integration_dependency_invalid', `${label} returned no record`, { label });
  return value;
}

function stringOrNull(label, fn) {
  const value = callDependency(label, fn);
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') throw failure('integration_dependency_invalid', `${label} must return a string or null`, { label });
  return value;
}

function booleanOf(label, fn) {
  const value = callDependency(label, fn);
  if (typeof value !== 'boolean') throw failure('integration_dependency_invalid', `${label} must return a boolean`, { label });
  return value;
}

// --- inputs ------------------------------------------------------------------------------------

function resolveCtx(ctx, d) {
  if (!isRecord(ctx)) throw failure('integration_request_invalid', 'ctx must be a record');
  if (typeof ctx.cwd !== 'string' || ctx.cwd === '') {
    throw failure('integration_request_invalid', 'ctx.cwd must be a non-empty path');
  }
  const root = ctx.root === undefined ? d.state.landingDir(ctx.cwd) : ctx.root;
  if (typeof root !== 'string' || root === '') {
    throw failure('integration_request_invalid', 'ctx.root must be a non-empty path');
  }
  if (!isSafeId(ctx.token)) {
    throw failure('integration_request_invalid', 'ctx.token must be a non-empty printable writer lease token');
  }
  return { cwd: ctx.cwd, root, token: ctx.token };
}

// The required keys plus at most the one optional key, and no other shape.
function hasRequestKeys(request) {
  if (!isRecord(request)) return false;
  const keys = Object.keys(request);
  if (keys.length < REQUEST_KEYS.length || keys.length > REQUEST_KEYS.length + REQUEST_OPTIONAL_KEYS.length) return false;
  if (!REQUEST_KEYS.every((key) => Object.prototype.hasOwnProperty.call(request, key))) return false;
  return keys.every((key) => REQUEST_KEYS.includes(key) || REQUEST_OPTIONAL_KEYS.includes(key));
}

// A caller snapshot must name a job this request actually pins, at the pin's exact tip: a snapshot
// that matches no pin (or a different tip) is a caller error, never a second opinion on the job. When
// the key is present it must cover EVERY pin — a subset (or an empty list) would silently reduce the
// drift protection to the jobs the caller happened to list.
function resolveExpectedJobs(raw, pins, width) {
  if (raw === undefined) return null;
  if (!Array.isArray(raw)) throw failure('integration_request_invalid', 'expectedJobs must be an array of job snapshots');
  const byId = new Map();
  for (const snapshot of raw) {
    if (!isRecord(snapshot)) throw failure('integration_request_invalid', 'each expectedJobs entry must be a job object');
    if (!isSafeId(snapshot.id)) throw failure('integration_request_invalid', 'an expectedJobs entry needs a safe job id');
    if (!isOid(snapshot.tip) || snapshot.tip.length !== width) {
      throw failure('integration_request_invalid', 'an expectedJobs entry tip must be a non-zero Git OID of the intent width');
    }
    if (byId.has(snapshot.id)) throw failure('integration_request_invalid', `expectedJobs carries ${snapshot.id} twice`);
    const pin = pins.find((entry) => entry.jobId === snapshot.id);
    if (!pin || pin.tip !== snapshot.tip) {
      throw failure('integration_request_invalid', `expectedJobs entry ${snapshot.id} matches no job pin at that exact tip`);
    }
    byId.set(snapshot.id, snapshot);
  }
  if (byId.size !== pins.length) {
    throw failure('integration_request_invalid',
      `expectedJobs must carry all ${pins.length} pinned job(s), not ${byId.size}`,
      { pins: pins.map((pin) => pin.jobId) });
  }
  return byId;
}

// Rejects empty/duplicate pins and invalid ids/OIDs BEFORE anything is written.
function resolveRequest(request) {
  if (!hasRequestKeys(request)) {
    throw failure('integration_request_invalid',
      `request must be exactly {${REQUEST_KEYS.join(', ')}} plus the optional ${REQUEST_OPTIONAL_KEYS.join(', ')}`);
  }
  if (!isSafeId(request.intentId)) throw failure('integration_request_invalid', 'intentId must be a safe non-empty id');
  if (!isSafeId(request.batchId)) throw failure('integration_request_invalid', 'batchId must be a safe non-empty id');
  if (!isPositiveSafeInteger(request.generation)) throw failure('integration_request_invalid', 'generation must be a positive safe integer');
  if (!isPositiveSafeInteger(request.expectedRevision)) {
    throw failure('integration_request_invalid', 'expectedRevision must be a positive safe integer');
  }
  if (!isOid(request.oldOid) || !isOid(request.newOid)) {
    throw failure('integration_request_invalid', 'oldOid and newOid must be non-zero Git OIDs');
  }
  if (request.oldOid.length !== request.newOid.length) {
    throw failure('integration_request_invalid', 'oldOid and newOid must have the same width');
  }
  const pins = request.jobPins;
  if (!Array.isArray(pins) || pins.length === 0) {
    throw failure('integration_request_invalid', 'jobPins must be a non-empty array of {jobId, tip}');
  }
  const seen = new Set();
  for (const pin of pins) {
    if (!hasExactKeys(pin, PIN_KEYS)) throw failure('integration_request_invalid', 'each job pin is exactly {jobId, tip}');
    if (!isSafeId(pin.jobId)) throw failure('integration_request_invalid', 'a job pin jobId must be a safe non-empty id');
    if (!isOid(pin.tip) || pin.tip.length !== request.oldOid.length) {
      throw failure('integration_request_invalid', 'a job pin tip must be a non-zero Git OID of the intent width');
    }
    if (seen.has(pin.jobId)) throw failure('integration_request_invalid', 'job pins must carry distinct jobIds');
    seen.add(pin.jobId);
  }
  const jobPins = pins.map((pin) => ({ jobId: pin.jobId, tip: pin.tip }));
  return {
    intentId: request.intentId,
    batchId: request.batchId,
    generation: request.generation,
    expectedRevision: request.expectedRevision,
    oldOid: request.oldOid,
    newOid: request.newOid,
    jobPins,
    expectedJobs: resolveExpectedJobs(request.expectedJobs, jobPins, request.oldOid.length),
  };
}

// --- shared reads/checks -----------------------------------------------------------------------

function readControlOrNull(d, root) {
  return recordOrNull('publicationStore.readControl', () => d.publicationStore.readControl(root));
}

function readProgress(d, root) {
  const progress = recordOrNull('progressStore.readProgress', () => d.progressStore.readProgress(root));
  if (progress === null) {
    throw failure('integration_not_enrolled', `${root} has no v2 progress record`, { root });
  }
  return progress;
}

// The live writer lease, by TOKEN: a record that is not ours, or one that is dead, refuses.
function assertLiveLease(d, scope) {
  const held = recordOrNull('lease.read', () => d.lease.read(scope.root));
  if (held === null || held.token !== scope.token) {
    throw failure('integration_lease_not_held', `the writer lease in ${scope.root} is not held by this token`, { root: scope.root });
  }
  if (booleanOf('lease.isDead', () => d.lease.isDead(held)) !== false) {
    throw failure('integration_lease_not_held', `the writer lease in ${scope.root} is dead`, { root: scope.root });
  }
}

function assertControlAndProgress(control, progress, req, pinnedEngine) {
  if (control.integration.intentId !== null) {
    throw failure('integration_intent_pending', `integration intent ${control.integration.intentId} is still open; recover it before another`, {
      intentId: control.integration.intentId,
    });
  }
  if (control.installationId !== control.publisherId) {
    throw failure('integration_control_mismatch', 'this installation is not the publisher: local integration is publisher-only', {
      installationId: control.installationId, publisherId: control.publisherId,
    });
  }
  if (control.publication !== 'held' && control.publication !== 'holding') {
    throw failure('integration_control_mismatch', `publication is ${control.publication}; integration needs a held or holding control`, {
      publication: control.publication,
    });
  }
  const integration = control.integration;
  const drift = [];
  if (integration.mode !== progress.mode) drift.push('mode');
  if (integration.ref !== progress.integrationRef) drift.push('ref');
  if (integration.validatedRef !== progress.validatedRef) drift.push('validatedRef');
  if (integration.generation !== progress.generation) drift.push('generation');
  if (control.installationId !== progress.installationId) drift.push('installationId');
  if (control.publisherId !== progress.publisherId) drift.push('publisherId');
  if (progress.engineRevision !== pinnedEngine.engineRevision) drift.push('engineRevision');
  if (integration.generation !== req.generation) drift.push('request.generation');
  if (drift.length) {
    throw failure('integration_control_mismatch', `control and progress disagree on ${drift.join(', ')}`, { drift });
  }
  if (progress.revision !== req.expectedRevision) {
    throw failure('integration_revision_conflict', `expected progress revision ${req.expectedRevision}, found ${progress.revision}`, {
      expected: req.expectedRevision, found: progress.revision,
    });
  }
  if (progress.debtBatchIds.includes(req.batchId)) {
    throw failure('integration_duplicate_batch', `batch ${req.batchId} is already recorded as integration debt`, { batchId: req.batchId });
  }
  if (progress.debtBatchIds.length >= DEBT_LIMIT) {
    throw failure('integration_debt_limit', `integration debt is at its cap of ${DEBT_LIMIT}; no repair bypass exists yet`, {
      disposition: 'debt_limit', debtBatchIds: progress.debtBatchIds.slice(),
    });
  }
  if (progress.integratedOid !== req.oldOid) {
    throw failure('integration_base_mismatch', `progress has integrated ${progress.integratedOid}, the request starts from ${req.oldOid}`, {
      integratedOid: progress.integratedOid, expected: req.oldOid,
    });
  }
}

// oldOid == progress.integratedOid == the ACTUAL integration ref: no move is ever authorized against a
// ref this transaction has not just read.
function assertActualBase(d, scope, progress, req) {
  const actual = stringOrNull('git.revParseOrNull', () => d.git.revParseOrNull(scope.cwd, progress.integrationRef));
  if (actual !== req.oldOid) {
    throw failure('integration_base_mismatch', `${progress.integrationRef} is at ${actual === null ? '(absent)' : actual}, the request starts from ${req.oldOid}`, {
      ref: progress.integrationRef, actual, expected: req.oldOid,
    });
  }
}

function assertTrainOid(d, scope, req) {
  const resolved = stringOrNull('git.revParseOrNull', () => d.git.revParseOrNull(scope.cwd, `${req.newOid}^{commit}`));
  if (resolved !== req.newOid) {
    throw failure('integration_oid_invalid', `${req.newOid} does not resolve to exactly that commit`, { newOid: req.newOid, resolved });
  }
  if (booleanOf('git.isAncestor', () => d.git.isAncestor(scope.cwd, req.oldOid, req.newOid)) !== true) {
    throw failure('integration_oid_invalid', `${req.newOid} does not descend from ${req.oldOid}`, { oldOid: req.oldOid, newOid: req.newOid });
  }
  for (const pin of req.jobPins) {
    if (booleanOf('git.isAncestor', () => d.git.isAncestor(scope.cwd, pin.tip, req.newOid)) !== true) {
      throw failure('integration_oid_invalid', `${req.newOid} does not contain the submitted tip of ${pin.jobId}`, { jobId: pin.jobId, tip: pin.tip });
    }
  }
}

function assertJobPins(d, root, req) {
  for (const pin of req.jobPins) {
    const job = recordOrNull('queue.readJob', () => d.queue.readJob(root, pin.jobId));
    if (job === null) throw failure('integration_job_invalid', `job ${pin.jobId} is not in the queue`, { jobId: pin.jobId });
    if (job.state !== 'queued') {
      throw failure('integration_job_invalid', `job ${pin.jobId} is ${job.state}, not queued`, { jobId: pin.jobId, state: job.state });
    }
    if (job.stopRequest) {
      throw failure('integration_job_invalid', `job ${pin.jobId} carries a stop request`, { jobId: pin.jobId });
    }
    if (job.tip !== pin.tip) {
      throw failure('integration_job_invalid', `job ${pin.jobId} is at ${job.tip}, the pin is ${pin.tip}`, { jobId: pin.jobId, tip: pin.tip });
    }
  }
}

// Every field either record carries must be identical — a retip, a cancellation, or a
// dependsOn/manifest/priority/revision change between selection and commit is drift, not a detail. The
// comparison walks the UNION of both key sets, so a field the caller added (or that a concurrent
// writer introduced) can never escape by being absent from one side.
function snapshotDrift(current, snapshot) {
  const drifted = [];
  const keys = [...new Set([...Object.keys(snapshot), ...Object.keys(current)])];
  for (const key of keys) {
    if (canonicalJson(current[key]) !== canonicalJson(snapshot[key])) drifted.push(key);
  }
  return drifted;
}

// Under this mutex, BEFORE the intent is appended, every selected job must still be the
// exact record the caller snapshotted. Refusing here means ZERO ref movement and no PASS for a plan
// whose inputs changed while it was being prepared.
function assertJobSnapshots(d, root, req) {
  if (req.expectedJobs === null) return;
  for (const [id, snapshot] of req.expectedJobs) {
    const job = recordOrNull('queue.readJob', () => d.queue.readJob(root, id));
    if (job === null) throw failure('integration_job_snapshot_changed', `job ${id} disappeared after the snapshot`, { jobId: id });
    const drifted = snapshotDrift(job, snapshot);
    if (drifted.length) {
      throw failure('integration_job_snapshot_changed', `job ${id} changed after the snapshot (${drifted.join(', ')})`, {
        jobId: id, fields: drifted,
      });
    }
  }
}

// --- projections -------------------------------------------------------------------------------

function writeDurableJob(d, root, pin, next) {
  callDependency('store.writeDurableJson', () => d.store.writeDurableJson(d.queue.jobFile(root, pin.jobId), next));
  return next;
}

// Re-establish DURABILITY of a record that is already visible. writeDurableJson can throw AFTER its
// rename, so "a reader can see it" is not "it survived the crash": the bytes are re-written unchanged
// (same revision, same content) and each of those writes is a barrier — never a second projection, and
// never an excuse to bump the revision.
function reaffirmProgress(d, root, progress) {
  callDependency('store.writeDurableJson', () => d.store.writeDurableJson(d.progressStore.progressFile(root), progress));
  return progress;
}

// The committed projection of ONE job: `landed`, no verdict invented, and the additive progress keys
// this projection names. Unrelated job fields are carried through untouched. Written through
// writeDurableJson so it is fsynced BEFORE the control intent is cleared.
function projectJobCommitted(d, root, pin, newOid) {
  const job = recordOrNull('queue.readJob', () => d.queue.readJob(root, pin.jobId));
  if (job === null) throw failure('integration_job_conflict', `job ${pin.jobId} disappeared before its projection`, { jobId: pin.jobId });
  if (job.tip !== pin.tip) {
    throw failure('integration_job_conflict', `job ${pin.jobId} was retipped to ${job.tip}; the control intent stays`, { jobId: pin.jobId, tip: pin.tip });
  }
  const current = isRecord(job.progress) ? job.progress : {};
  return writeDurableJob(d, root, pin, {
    ...job,
    state: 'landed',
    verdict: null,
    progress: {
      ...current,
      integration: 'integrated',
      integrationOid: newOid,
      verification: 'pending',
      candidateIds: [],
      publication: 'pending',
      includedBy: null,
    },
  });
}

// The REPLAY projection: idempotent, and it never downgrades. A job that already carries this exact
// integration is verified and left byte-identical (a stronger verification/publication state survives
// the replay); a job the crash never reached gets the missing keys. A missing or retipped job is a
// TYPED CONFLICT that leaves the control intent in place for a human.
function projectJobIdempotent(d, root, pin, newOid) {
  const job = recordOrNull('queue.readJob', () => d.queue.readJob(root, pin.jobId));
  if (job === null) throw failure('integration_job_conflict', `job ${pin.jobId} is missing; the control intent stays`, { jobId: pin.jobId });
  if (job.tip !== pin.tip) {
    throw failure('integration_job_conflict', `job ${pin.jobId} was retipped to ${job.tip}; the control intent stays`, { jobId: pin.jobId, tip: pin.tip });
  }
  const current = isRecord(job.progress) ? job.progress : {};
  if (current.integration === 'integrated' && current.integrationOid === newOid) {
    // Verified, never downgraded — and its durability is RE-ESTABLISHED, because the write that put
    // these bytes here may have renamed and then failed its directory fsync.
    return writeDurableJob(d, root, pin, job);
  }
  return writeDurableJob(d, root, pin, {
    ...job,
    state: 'landed',
    verdict: null,
    progress: {
      ...current,
      integration: 'integrated',
      integrationOid: newOid,
      verification: current.verification === undefined ? 'pending' : current.verification,
      candidateIds: Array.isArray(current.candidateIds) ? current.candidateIds : [],
      publication: current.publication === undefined ? 'pending' : current.publication,
      includedBy: current.includedBy === undefined ? null : current.includedBy,
    },
  });
}

function progressProjection(progress, event) {
  return {
    ...progress,
    revision: progress.revision + 1,
    integratedOid: event.newOid,
    pendingThroughOid: event.newOid,
    debtBatchIds: event.debtBatchIds.slice(),
    publication: 'held',
  };
}

// The control intent is cleared LAST, and always through a CAS on the revision read here.
function clearControlIntent(d, root) {
  const current = recordOf('publicationStore.readControl', () => d.publicationStore.readControl(root));
  const next = {
    ...current,
    revision: current.revision + 1,
    integration: { ...current.integration, intentId: null, expectedFrom: null, expectedTo: null },
  };
  return recordOf('publicationStore.replaceControlLocked', () => d.publicationStore.replaceControlLocked(root, current.revision, next));
}

// --- commit ------------------------------------------------------------------------------------

// The proof-backed engine pin, resolved OUTSIDE the mutex (it walks a checkout and the verdict cache).
function resolvePinnedEngine(d, scope) {
  const resolved = callDependency('runtimePin.resolveRuntimePin', () => d.runtimePin.resolveRuntimePin({ cwd: scope.cwd, root: scope.root }));
  const pin = isRecord(resolved) ? resolved.pin : null;
  if (!isRecord(pin) || typeof pin.engineRevision !== 'string' || pin.engineRevision === '') {
    throw failure('integration_dependency_invalid', 'runtimePin.resolveRuntimePin did not return a proof-backed pin record');
  }
  return pin;
}

// Annotate a primary failure with what the ref turned out to be. A frozen error object simply keeps
// its original shape; the observation is never used to claim success.
function annotate(error, extra) {
  try {
    Object.assign(error, extra);
  } catch (ignored) {
    /* expected: a frozen or sealed failure cannot accept the observation; it is still the error thrown */
  }
  return error;
}

function moveTrain(d, cwd, branch, req, env) {
  const result = d.train.landTrain(cwd, branch, req.newOid, req.oldOid, { env });
  if (isThenable(result)) {
    throw failure('integration_dependency_invalid', 'train.landTrain returned a thenable: the ref move is not synchronous');
  }
}

function commitLocked(d, scope, req, pinnedEngine) {
  const { cwd, root } = scope;
  // 1. The pin record itself must not have moved while its proof was being verified.
  const pinNow = recordOrNull('runtimePin.readRuntimePin', () => d.runtimePin.readRuntimePin(root));
  if (pinNow === null || canonicalJson(pinNow) !== canonicalJson(pinnedEngine)) {
    throw failure('integration_pin_drift', 'the runtime pin changed between the proof check and this transaction', { root });
  }
  // 2. The live writer lease, by token.
  assertLiveLease(d, scope);
  // 3. The enrolled v2 control, its progress record, and the request's identity.
  const control = readControlOrNull(d, root);
  if (control === null || control.controlVersion !== 2) {
    throw failure('integration_not_enrolled', `${root} has no v2 publication control`, { root });
  }
  const progress = readProgress(d, root);
  assertControlAndProgress(control, progress, req, pinnedEngine);
  assertActualBase(d, scope, progress, req);
  // 4. Every job pin, then the train itself.
  assertJobPins(d, root, req);
  assertJobSnapshots(d, root, req);
  assertTrainOid(d, scope, req);

  // 5. fsync the journal intent FIRST — the artifact that survives a crash between here and the move.
  const event = {
    intentId: req.intentId,
    installationId: control.installationId,
    engineRevision: pinnedEngine.engineRevision,
    generation: control.integration.generation,
    revision: progress.revision,
    ref: progress.integrationRef,
    oldOid: req.oldOid,
    newOid: req.newOid,
    jobPins: req.jobPins.map((pin) => ({ jobId: pin.jobId, tip: pin.tip })),
    debtBatchIds: [...progress.debtBatchIds, req.batchId],
  };
  const intent = recordOf('journal.appendIntentLocked', () => d.journal.appendIntentLocked(root, event));
  // No default allow: an injected journal that did not return the recorded intent is a refusal, never
  // something to project from.
  if (!isRecord(intent.event) || !Array.isArray(intent.event.jobPins) || !Array.isArray(intent.event.debtBatchIds)) {
    throw failure('integration_dependency_invalid', 'journal.appendIntentLocked did not return the recorded intent');
  }
  const storedEvent = intent.event;

  // 6. Bind the control to that intent, same generation, revision + 1.
  const withIntent = {
    ...control,
    revision: control.revision + 1,
    integration: { ...control.integration, intentId: req.intentId, expectedFrom: req.oldOid, expectedTo: req.newOid },
  };
  recordOf('publicationStore.replaceControlLocked', () => d.publicationStore.replaceControlLocked(root, control.revision, withIntent));

  return performMove(d, scope, req, { control, progress, event: storedEvent });
}

// The guarded move and everything that observes and projects it. ONE implementation, shared by a
// fresh commit and by `retryIntegration`, so an old-ref retry can never observe, journal or project
// differently from the commit it is retrying. It never selects, builds, gates or publishes anything.
function performMove(d, scope, req, context) {
  const { cwd, root } = scope;
  const { control, progress, event } = context;
  const branch = progress.integrationRef.slice(BRANCH_PREFIX.length);
  const env = {
    LAND_TOKEN: scope.token,
    LAND_INTEGRATION_AUTH: JSON.stringify({ intentId: req.intentId, generation: event.generation }),
  };
  let moverError = null;
  try {
    moveTrain(d, cwd, branch, req, env);
  } catch (error) {
    moverError = error;
  }

  // 8. Whatever the ref says NOW is the observation. It is never assumed to be a rollback, and a
  //    failure to READ it is its own outcome: the ref is UNKNOWN, so nothing is journaled, nothing is
  //    projected, and a mover failure that got us here keeps its identity instead of being masked.
  let actual = null;
  let observationError = null;
  try {
    actual = stringOrNull('git.revParseOrNull', () => d.git.revParseOrNull(cwd, progress.integrationRef));
  } catch (error) {
    observationError = error;
  }
  let disposition = 'unknown';
  let journalError = null;
  if (actual !== null) {
    try {
      const recovered = recordOf('journal.recoverIntentLocked', () => d.journal.recoverIntentLocked(root, req.intentId, actual));
      disposition = recovered.disposition;
    } catch (error) {
      journalError = error;
    }
  }
  if (moverError !== null) {
    throw annotate(moverError, {
      disposition,
      actualOid: actual,
      observationError: observationError || undefined,
      journalError: journalError || undefined,
    });
  }
  if (observationError !== null) throw observationError;
  if (journalError !== null) throw journalError;
  if (disposition !== 'committed') {
    // The intent and the ref are left exactly as observed; recovery finishes later.
    return { intentId: req.intentId, oid: actual, jobIds: [], disposition };
  }

  // 9. Only an ACTUAL newOid permits projections.
  recordOf('progressStore.replaceProgressLocked', () => d.progressStore.replaceProgressLocked(root, progress.revision, progressProjection(progress, event)));
  const jobIds = [];
  for (const pin of event.jobPins) {
    projectJobCommitted(d, root, pin, req.newOid);
    jobIds.push(pin.jobId);
  }
  // 10. …and the intent is cleared last.
  clearControlIntent(d, root);
  return { intentId: req.intentId, oid: req.newOid, jobIds, disposition: 'integrated' };
}

function commitIntegration(ctx, request, deps = {}) {
  const d = resolveDeps(deps);
  const scope = resolveCtx(ctx, d);
  const req = resolveRequest(request);
  const pinnedEngine = resolvePinnedEngine(d, scope);
  return d.state.withMutex(scope.root, () => commitLocked(d, scope, req, pinnedEngine));
}

// --- recovery ----------------------------------------------------------------------------------

function emptyRecovery() {
  return { completedIntentIds: [], blockedIntentIds: [], dispositions: {} };
}

// Does the recorded intent still agree with the control, the progress record and the engine pin? The
// pin is REQUIRED (a missing record is not "no opinion": it is an unproven engine), and the identities
// and the engine revision must agree across control, progress, the intent and the pin. A disagreement
// is never repaired here: the intent is reported blocked and stays for a human.
function intentProblems(control, progress, event, pin) {
  const integration = control.integration;
  const problems = [];
  if (event.installationId !== control.installationId) problems.push('installationId');
  if (event.installationId !== progress.installationId) problems.push('progress.installationId');
  if (control.installationId !== progress.installationId) problems.push('progress.control.installationId');
  if (control.publisherId !== progress.publisherId) problems.push('progress.publisherId');
  if (event.generation !== integration.generation) problems.push('generation');
  if (event.generation !== progress.generation) problems.push('progress.generation');
  if (event.ref !== integration.ref) problems.push('ref');
  if (event.ref !== progress.integrationRef) problems.push('progress.integrationRef');
  if (integration.ref !== progress.integrationRef) problems.push('ref-drift');
  if (integration.mode !== progress.mode) problems.push('mode');
  if (integration.validatedRef !== progress.validatedRef) problems.push('validatedRef');
  if (event.oldOid !== integration.expectedFrom || event.newOid !== integration.expectedTo) problems.push('expected');
  if (control.installationId !== control.publisherId) problems.push('publisher');
  if (control.publication !== 'held' && control.publication !== 'holding') problems.push('publication');
  if (pin === null || pin.engineRevision !== event.engineRevision) problems.push('engineRevision');
  if (pin === null || pin.engineRevision !== progress.engineRevision) problems.push('progress.engineRevision');
  return [...new Set(problems)];
}

function sameList(left, right) {
  return Array.isArray(left) && left.length === right.length && left.every((value, index) => value === right[index]);
}

// The ONLY two progress shapes a committed intent may be finished from, and no others:
//   'preprojection'  — the intent's own revision, still at its old OID with exactly the debts the
//                      intent started from (the event's list minus the batch it appended);
//   'postprojection' — one revision later, at the intent's new OID with exactly the intent's debts.
// Anything else (a revision that drifted, a new OID at the old revision, debts that lost or gained an
// entry) is external movement of the projection: it is reported, never overwritten.
function replayState(event, progress) {
  const preDebts = event.debtBatchIds.slice(0, -1);
  if (progress.revision === event.revision && progress.integratedOid === event.oldOid
    && sameList(progress.debtBatchIds, preDebts)) return 'preprojection';
  if (progress.revision === event.revision + 1 && progress.integratedOid === event.newOid
    && sameList(progress.debtBatchIds, event.debtBatchIds)) return 'postprojection';
  return null;
}

// Returns 'committed' or 'progress_drift'; a drift verdict mutates nothing at all.
function finishCommitted(d, root, event, progress) {
  const state = replayState(event, progress);
  if (state === null) return 'progress_drift';
  if (state === 'preprojection') {
    recordOf('progressStore.replaceProgressLocked', () => d.progressStore.replaceProgressLocked(root, progress.revision, progressProjection(progress, event)));
  } else {
    // Already projected: never bump the revision a second time — re-establish the record's DURABILITY.
    reaffirmProgress(d, root, progress);
  }
  for (const pin of event.jobPins) projectJobIdempotent(d, root, pin, event.newOid);
  clearControlIntent(d, root);
  return 'committed';
}

// `pin`/`pinError` are the OUTSIDE-the-mutex proof resolution (see recoverIntegration): the pin is
// re-checked here, under the mutex, before anything is validated or written.
function recoverLocked(d, scope, pin, pinError) {
  const { cwd, root } = scope;
  const control = readControlOrNull(d, root);
  if (control === null || control.controlVersion !== 2) return emptyRecovery();
  const intentId = control.integration.intentId;
  // No intent in flight is the normal case: nothing to complete, nothing to block.
  if (intentId === null) return emptyRecovery();
  if (!isSafeId(intentId)) {
    throw failure('integration_intent_invalid', `the control names an unusable integration intent ${JSON.stringify(intentId)}`, { intentId });
  }
  const result = emptyRecovery();
  const block = (disposition) => {
    result.blockedIntentIds.push(intentId);
    result.dispositions[intentId] = disposition;
    return result;
  };
  assertLiveLease(d, scope);
  const progress = readProgress(d, root);
  const view = recordOrNull('journal.readIntent', () => d.journal.readIntent(root, intentId));
  if (view === null || !isRecord(view.intent) || !isRecord(view.intent.event)) return block('intent_missing');
  const event = view.intent.event;
  // An engine that cannot be proven blocks: an unproven (or moved) pin is never a "no opinion".
  if (pin === null || pinError !== null) return block('pin_unproven');
  let pinNow = null;
  try {
    pinNow = recordOrNull('runtimePin.readRuntimePin', () => d.runtimePin.readRuntimePin(root));
  } catch (error) {
    // A damaged or unreadable record is as unproven as an absent one — the intent stays for a human.
    return block('pin_unproven');
  }
  if (pinNow === null) return block('pin_unproven');
  if (canonicalJson(pinNow) !== canonicalJson(pin)) return block('pin_drift');
  const problems = intentProblems(control, progress, event, pinNow);
  if (problems.length) return block(`mismatch:${problems.join('+')}`);
  const actual = stringOrNull('git.revParseOrNull', () => d.git.revParseOrNull(cwd, event.ref));
  // An unreadable ref is UNKNOWN: no outcome, no projection, the intent stays.
  if (actual === null) return block('unknown');
  let disposition;
  try {
    disposition = recordOf('journal.recoverIntentLocked', () => d.journal.recoverIntentLocked(root, intentId, actual)).disposition;
  } catch (error) {
    // A recorded committed outcome plus a ref that has since moved elsewhere is corruption or an
    // external move — never a successful recovery.
    if (error && error.code === 'journal_terminal_conflict') return block('terminal_conflict');
    throw error;
  }
  if (disposition !== 'committed') return block(disposition);
  const finished = finishCommitted(d, root, event, progress);
  if (finished !== 'committed') return block(finished);
  result.completedIntentIds.push(intentId);
  result.dispositions[intentId] = 'committed';
  return result;
}

// Consumes ONLY the one intent the current control names. An absent intent is an empty result, never
// an error; a blocked intent keeps its control record, so the next call retries from the same place.
//
// The proof-backed engine pin is resolved OUTSIDE the mutex, exactly as commitIntegration resolves it,
// and only when an intent actually exists: an installation with nothing in flight does not need a pin
// to answer "nothing to recover".
function recoverIntegration(ctx, deps = {}) {
  const d = resolveDeps(deps);
  const scope = resolveCtx(ctx, d);
  const control = readControlOrNull(d, scope.root);
  const intentId = control !== null && control.controlVersion === 2 ? control.integration.intentId : null;
  if (intentId === null) return emptyRecovery();
  let pin = null;
  let pinError = null;
  try {
    pin = resolvePinnedEngine(d, scope);
  } catch (error) {
    pinError = error;
  }
  return d.state.withMutex(scope.root, () => recoverLocked(d, scope, pin, pinError));
}

// --- retry --------------------------------------------------------------------------------------

// publication-store writes the control beside the journal but does not export the path, and this
// module needs it in exactly one place: a retry's durability barrier, which re-writes the SAME record
// (never a new revision). Reported as an outside-owned seam; the layout is duplicated here rather than
// editing a module this task does not own.
const CONTROL_DIRNAME = 'publication-control';
const CONTROL_FILENAME = 'control.json';
const controlFile = (root) => path.join(root, CONTROL_DIRNAME, CONTROL_FILENAME);

// An intent whose ref never moved is RETRIED, never re-created: the same intent id, the same
// generation, the same expected old OID, the same guarded move. Before the move the journal intent
// and the current control are re-written durably (a replay of the identical intent re-establishes its
// durability; the control record is written back byte-for-byte), so a crash that lost an fsync cannot
// turn a retry into an unauthorized move. A job that moved or was stopped reports BLOCKED and leaves
// the intent alone — a retry never merges anything the original transaction did not pin.
function retryIntegration(ctx, deps = {}) {
  const d = resolveDeps(deps);
  const scope = resolveCtx(ctx, d);
  const pinnedEngine = resolvePinnedEngine(d, scope);
  return d.state.withMutex(scope.root, () => retryLocked(d, scope, pinnedEngine));
}

function retryLocked(d, scope, pinnedEngine) {
  const { cwd, root } = scope;
  const control = readControlOrNull(d, root);
  if (control === null || control.controlVersion !== 2) {
    throw failure('integration_not_enrolled', `${root} has no v2 publication control`, { root });
  }
  const intentId = control.integration.intentId;
  // Nothing in flight: a retry is a no-op, never a reason to invent an intent.
  if (intentId === null) return { intentId: null, oid: null, jobIds: [], disposition: 'empty' };
  if (!isSafeId(intentId)) {
    throw failure('integration_intent_invalid', `the control names an unusable integration intent ${JSON.stringify(intentId)}`, { intentId });
  }
  assertLiveLease(d, scope);
  const pinNow = recordOrNull('runtimePin.readRuntimePin', () => d.runtimePin.readRuntimePin(root));
  if (pinNow === null || canonicalJson(pinNow) !== canonicalJson(pinnedEngine)) {
    throw failure('integration_pin_drift', 'the runtime pin changed between the proof check and this retry', { root });
  }
  const progress = readProgress(d, root);
  const view = recordOrNull('journal.readIntent', () => d.journal.readIntent(root, intentId));
  if (view === null || !isRecord(view.intent) || !isRecord(view.intent.event)) {
    throw failure('integration_intent_missing', `intent ${intentId} is not in the journal`, { intentId });
  }
  const event = view.intent.event;
  const latest = view.latestOutcome;
  // Only a never-committed intent may be retried: a terminal observation is someone else's outcome.
  if (latest !== null && latest.event.status !== 'retry') {
    throw failure('integration_intent_terminal', `intent ${intentId} is already ${latest.event.status}`, {
      intentId, status: latest.event.status,
    });
  }
  // The SAME agreement checks a fresh commit makes (generation, refs, publisher, expected bounds,
  // engine) — a retry that skipped them could move a ref the recorded intent no longer describes.
  const problems = intentProblems(control, progress, event, pinnedEngine);
  if (problems.length) {
    throw failure('integration_intent_drift', `the recorded intent no longer agrees with control/progress/pin (${problems.join(', ')})`, {
      intentId, problems,
    });
  }
  if (replayState(event, progress) !== 'preprojection') {
    throw failure('integration_progress_conflict', `progress no longer matches the pre-move state of intent ${intentId}`, { intentId });
  }
  const actual = stringOrNull('git.revParseOrNull', () => d.git.revParseOrNull(cwd, event.ref));
  if (actual !== event.oldOid) {
    throw failure('integration_base_mismatch', `${event.ref} is at ${actual === null ? '(absent)' : actual}, the intent started from ${event.oldOid}`, {
      ref: event.ref, actual, expected: event.oldOid,
    });
  }
  // The train the intent names must still be exactly that commit, descend from its old OID and carry
  // every pinned tip — the same proof a fresh commit requires before it moves anything.
  assertTrainOid(d, scope, { oldOid: event.oldOid, newOid: event.newOid, jobPins: event.jobPins });
  const changed = [];
  for (const pin of event.jobPins) {
    const job = recordOrNull('queue.readJob', () => d.queue.readJob(root, pin.jobId));
    if (job === null || job.state !== 'queued' || job.tip !== pin.tip || job.stopRequest) changed.push(pin.jobId);
  }
  if (changed.length) {
    return {
      intentId, oid: null, jobIds: [], disposition: 'blocked', reason: 'job_changed', changedJobIds: changed,
    };
  }
  // Durability barrier: the identical intent (a replay re-establishes its own durability), then the
  // control record written back unchanged. Neither call advances a revision or appends a record.
  recordOf('journal.appendIntentLocked', () => d.journal.appendIntentLocked(root, { intentId, ...event }));
  callDependency('store.writeDurableJson', () => d.store.writeDurableJson(controlFile(root), control));
  const req = {
    intentId,
    generation: event.generation,
    expectedRevision: event.revision,
    oldOid: event.oldOid,
    newOid: event.newOid,
    jobPins: event.jobPins.map((pin) => ({ jobId: pin.jobId, tip: pin.tip })),
  };
  return performMove(d, scope, req, { control, progress, event });
}

module.exports = {
  DEBT_LIMIT,
  REQUEST_KEYS,
  REQUEST_OPTIONAL_KEYS,
  resolveDeps,
  commitIntegration,
  recoverIntegration,
  retryIntegration,
};
