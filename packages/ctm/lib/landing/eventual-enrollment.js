'use strict';
// Enrollment controller (`enroll`): the ONE composed entry that turns a repository into an ENROLLED one.
//
// It composes existing primitives: the durable v2 control (publication-store behind
// publication-admission's enrollment wrapper — the only path that may create or migrate one), the
// publication hold, the certified engine pin (runtime-pin), the installed v2 hooks
// (eventual-hooks-install) and the progress projection (eventual-state). A LANDING-PROCESS API: no
// HTTP/service/network/gate/test, no lock of its own (each store call takes the existing mutex
// itself, no Git child runs under one), no ref movement outside the two dedicated refs it CASes.
//
// ORDER: (1) inputs and the INTENDED control/progress shapes are validated through the existing
// policy validators before the first write; (2) the caller's live writer lease, repository identity
// and a clean target checkout are checked before any effect, and lease + target OID are re-checked
// before every irreversible stage; (3) publication is HELD first — an unenrolled root goes straight
// to v2 held, a v1 control is held then migrated, with no transient v1/open record; (4) the engine is
// pinned with the real gates hash; (5) the dedicated refs are created by Git CAS BEFORE the v2 hooks
// are installed, because an installed v2 guard denies unjournaled integration-ref creation; (6) both
// hooks are installed and byte-verified from the pinned runtime; (7) progress is initialized LAST, so
// a crash earlier leaves a HELD installation with no progress record, never an "enrolled" claim.
//
// What enrollment is NOT: the pin's PASS verdict is LEGACY-ENGINE validation of the pinned tree, not
// a candidate certificate — the first verifier still owes the full baseline (`certifiedOid` null).

const path = require('path');

const { landingError } = require('./git');
const state = require('./state');
const publicationStore = require('./publication-store');
const admission = require('./publication-admission');
const policy = require('./publication-policy');
const progressStore = require('./eventual-state');
const runtimePin = require('./runtime-pin');
const hooksInstall = require('./eventual-hooks-install');
const lease = require('./lease');
const git = require('./git');
const config = require('./config');

const OID_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const ZERO_OID_RE = /^0+$/;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const BRANCH_PREFIX = 'refs/heads/';
// The default is a dedicated integration branch; optimistic local main waits for the primary
// runtime apply fence and is refused here rather than half-installed.
const DEFAULT_MODE = 'integration-ref';
const FENCED_MODE = 'optimistic-main';
// The exact dependency surface this module calls: an injected substitute is checked BEFORE use.
const DEPENDENCIES = {
  state: ['landingDir'],
  publicationStore: ['readControl'],
  admission: ['enrollEventualControl', 'beginHold', 'finishHold'],
  policy: ['validateControl'],
  progressStore: ['readProgress', 'initializeProgress', 'validateProgress'],
  runtimePin: ['readRuntimePin', 'prepareRuntimePin', 'resolveRuntimePin'],
  hooks: ['installEventualHooks', 'verifyEventualHooks'],
  lease: ['read', 'isDead'],
  git: ['runGitRaw', 'revParseOrNull', 'commonDir'],
  config: ['gatesHash'],
};

function failure(code, message, extra) {
  return landingError(code, message, extra);
}

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isText(value) {
  return typeof value === 'string' && value.length > 0 && !CONTROL_CHARS.test(value);
}

function isOid(value) {
  return typeof value === 'string' && OID_RE.test(value) && !ZERO_OID_RE.test(value);
}

function targetRefOf(scope) {
  return `${BRANCH_PREFIX}${scope.config.target}`;
}

// --- dependencies --------------------------------------------------------------------------------

function productionDeps() {
  return {
    state, publicationStore, admission, policy, progressStore, runtimePin, hooks: hooksInstall,
    lease, git, config,
  };
}

function resolveDeps(deps) {
  const resolved = productionDeps();
  if (deps === undefined || deps === null) return resolved;
  if (!isRecord(deps)) throw failure('enrollment_request_invalid', 'deps must be a record of injected dependencies');
  for (const key of Object.keys(deps)) {
    const fns = DEPENDENCIES[key];
    if (fns === undefined) throw failure('enrollment_request_invalid', `unknown dependency ${key}`, { key });
    const value = deps[key];
    if (!isRecord(value)) throw failure('enrollment_dependency_invalid', `dependency ${key} must be a module-like record`, { key });
    for (const fn of fns) {
      if (typeof value[fn] !== 'function') {
        throw failure('enrollment_dependency_invalid', `dependency ${key} must provide ${fn}()`, { key, fn });
      }
    }
    resolved[key] = value;
  }
  return resolved;
}

// --- inputs --------------------------------------------------------------------------------------

// ctx.cwd/root/common are the caller's checkout, landing root and git common dir; ctx.token is the
// WRITER LEASE the caller already holds — never claimed, released or reaped here.
function resolveCtx(ctx) {
  if (!isRecord(ctx)) throw failure('enrollment_request_invalid', 'ctx must be a record');
  for (const key of ['cwd', 'root', 'common']) {
    if (!isText(ctx[key])) throw failure('enrollment_request_invalid', `ctx.${key} must be a non-empty path`);
  }
  if (!isText(ctx.token)) throw failure('enrollment_request_invalid', 'ctx.token must be a non-empty writer lease token');
  if (!isRecord(ctx.config) || !isText(ctx.config.target) || !Array.isArray(ctx.config.gates)) {
    throw failure('enrollment_request_invalid', 'ctx.config must carry the landing target and gates');
  }
  return { cwd: ctx.cwd, root: ctx.root, common: ctx.common, config: ctx.config, token: ctx.token };
}

const IDENTITY_KEYS = ['installationId', 'publisherId', 'remote', 'remoteUrl', 'remoteBranch'];

function resolveRequest(request, scope, d) {
  if (!isRecord(request)) throw failure('enrollment_request_invalid', 'request must be a record');
  for (const key of IDENTITY_KEYS.concat(['expectedMain', 'engineOid', 'epochId', 'owner', 'reason'])) {
    if (!isText(request[key])) throw failure('enrollment_request_invalid', `request.${key} must be a non-empty string`);
  }
  if (!isOid(request.expectedMain)) throw failure('enrollment_request_invalid', 'expectedMain must be a non-zero Git OID');
  if (!isOid(request.engineOid)) throw failure('enrollment_request_invalid', 'engineOid must be a non-zero Git OID');
  const mode = request.mode === undefined || request.mode === null ? DEFAULT_MODE : request.mode;
  if (mode === FENCED_MODE) {
    throw failure(
      'runtime_apply_fence_missing',
      'optimistic local main needs the primary runtime apply fence, which this build does not implement',
      { mode },
    );
  }
  if (mode !== DEFAULT_MODE) throw failure('enrollment_request_invalid', `unknown integration mode ${JSON.stringify(mode)}`, { mode });
  // The defaults incorporate the target: a non-main target gets its own dedicated refs.
  const target = scope.config.target;
  const integrationRef = request.integrationRef === undefined ? `${BRANCH_PREFIX}integration/${target}` : request.integrationRef;
  const validatedRef = request.validatedRef === undefined ? `${BRANCH_PREFIX}validated/${target}` : request.validatedRef;
  const req = {
    installationId: request.installationId,
    publisherId: request.publisherId,
    remote: request.remote,
    remoteUrl: request.remoteUrl,
    remoteBranch: request.remoteBranch,
    expectedMain: request.expectedMain,
    engineOid: request.engineOid,
    epochId: request.epochId,
    owner: request.owner,
    reason: request.reason,
    mode,
    integrationRef,
    validatedRef,
  };
  // The intended control validates every ref and the mode/target relationship before the first write.
  d.policy.validateControl(controlRecord(scope, req, { revision: 1 }));
  return req;
}

// --- repository identity and target state ---------------------------------------------------------

function gitOut(scope, d, args, cwd) {
  return d.git.runGitRaw(cwd || scope.cwd, args);
}

// ctx.root/ctx.common must BE this repository's own landing root and common dir, never trusted.
function assertRepositoryIdentity(scope, d) {
  const actualCommon = d.git.commonDir(scope.cwd);
  if (path.resolve(actualCommon) !== path.resolve(scope.common)) {
    throw failure('enrollment_root_mismatch', `ctx.common ${scope.common} is not this checkout's git common dir ${actualCommon}`, {
      common: scope.common, actual: actualCommon,
    });
  }
  const actualRoot = d.state.landingDir(scope.cwd);
  if (path.resolve(actualRoot) !== path.resolve(scope.root)) {
    throw failure('enrollment_root_mismatch', `ctx.root ${scope.root} is not the landing root ${actualRoot}`, {
      root: scope.root, actual: actualRoot,
    });
  }
}

// The supplied target identity must agree with Git: one push url for the remote, target branch named.
function assertRemoteIdentity(scope, req, d) {
  const res = gitOut(scope, d, ['remote', 'get-url', '--push', '--all', req.remote]);
  if (res.status !== 0) {
    throw failure('enrollment_target_mismatch', `the remote ${req.remote} is not configured in this repository`, { remote: req.remote });
  }
  const urls = res.stdout.split('\n').map((line) => line.trim()).filter((line) => line.length > 0);
  if (urls.length !== 1) {
    throw failure('enrollment_target_mismatch', `the remote ${req.remote} must expose exactly one push url`, { remote: req.remote });
  }
  if (urls[0] !== req.remoteUrl) {
    throw failure('enrollment_target_mismatch', `the push url for ${req.remote} is ${urls[0]}, the request names ${req.remoteUrl}`, {
      remote: req.remote, remoteUrl: req.remoteUrl, actual: urls[0],
    });
  }
  const branch = req.remoteBranch.startsWith(BRANCH_PREFIX) ? req.remoteBranch.slice(BRANCH_PREFIX.length) : req.remoteBranch;
  if (branch !== scope.config.target) {
    throw failure('enrollment_target_mismatch', `the remote branch ${req.remoteBranch} is not the target branch ${scope.config.target}`, {
      remoteBranch: req.remoteBranch, target: scope.config.target,
    });
  }
}

// `git worktree list --porcelain`, one entry per worktree; this module's require edge stays git-only.
function worktrees(scope, d) {
  const res = gitOut(scope, d, ['worktree', 'list', '--porcelain']);
  if (res.status !== 0) throw failure('enrollment_git_failed', `cannot list the worktrees of ${scope.cwd}`, { cwd: scope.cwd });
  const entries = [];
  let current = null;
  for (const line of res.stdout.split('\n')) {
    if (line === '') {
      if (current) entries.push(current);
      current = null;
      continue;
    }
    const space = line.indexOf(' ');
    const key = space === -1 ? line : line.slice(0, space);
    const value = space === -1 ? '' : line.slice(space + 1);
    if (key === 'worktree') {
      if (current) entries.push(current);
      current = { path: value, head: null, branch: null, detached: false, bare: false, prunable: false };
    } else if (current) {
      if (key === 'HEAD') current.head = value;
      else if (key === 'branch') current.branch = value;
      else if (key === 'detached') current.detached = true;
      else if (key === 'bare') current.bare = true;
      else if (key === 'prunable') current.prunable = true;
    }
  }
  if (current) entries.push(current);
  return entries;
}

// The target ref must be exactly the expected commit and the worktree it is checked out in — found
// through Git, never assumed to be the caller's checkout — must have no TRACKED changes. Nothing is
// cleaned, reset or stashed: a dirty target is a refusal.
function assertTargetState(scope, req, d) {
  const ref = targetRefOf(scope);
  const tip = d.git.revParseOrNull(scope.cwd, ref);
  if (tip !== req.expectedMain) {
    throw failure('enrollment_target_mismatch', `${ref} is at ${tip === null ? '(absent)' : tip}, the request expects ${req.expectedMain}`, {
      ref, expected: req.expectedMain, actual: tip,
    });
  }
  const entries = worktrees(scope, d);
  const checkedOut = entries.find((entry) => entry.branch === ref && !entry.bare && !entry.prunable);
  if (checkedOut) {
    const dirt = d.git.runGitRaw(checkedOut.path, ['status', '--porcelain', '--untracked-files=no']);
    if (dirt.status !== 0) {
      throw failure('enrollment_target_dirty', `cannot read the status of the target worktree ${checkedOut.path}`, { worktree: checkedOut.path });
    }
    if (dirt.stdout.trim() !== '') {
      throw failure('enrollment_target_dirty', `the target worktree ${checkedOut.path} has tracked changes`, {
        worktree: checkedOut.path, paths: dirt.stdout.split('\n').map((line) => line.slice(3)),
      });
    }
  }
  return entries;
}

function assertWriterLease(scope, d) {
  const held = d.lease.read(scope.root);
  if (!isRecord(held) || held.token !== scope.token) {
    throw failure('enrollment_lease_not_held', `the writer lease in ${scope.root} is not held by this token`, { root: scope.root });
  }
  if (!Number.isSafeInteger(held.pid) || held.pid <= 0) {
    throw failure('enrollment_lease_not_held', 'the writer lease names no owner process', { root: scope.root });
  }
  const dead = d.lease.isDead(held);
  if (typeof dead !== 'boolean') throw failure('enrollment_dependency_invalid', 'lease.isDead must return a boolean');
  if (dead) throw failure('enrollment_lease_not_held', `the writer lease in ${scope.root} is dead`, { root: scope.root });
}

// Before EVERY irreversible stage: live lease + target still at the commit enrollment started from.
function assertStageStillValid(scope, req, d) {
  assertWriterLease(scope, d);
  const ref = targetRefOf(scope);
  const tip = d.git.revParseOrNull(scope.cwd, ref);
  if (tip !== req.expectedMain) {
    throw failure('enrollment_target_moved', `${ref} moved to ${tip === null ? '(absent)' : tip} while enrollment was running`, {
      ref, expected: req.expectedMain, actual: tip,
    });
  }
}

// --- the v2 control ------------------------------------------------------------------------------

function controlRecord(scope, req, overrides) {
  return {
    contract: 1,
    controlVersion: 2,
    revision: overrides.revision,
    installationId: req.installationId,
    publisherId: req.publisherId,
    target: scope.config.target,
    remote: req.remote,
    remoteUrl: req.remoteUrl,
    remoteBranch: req.remoteBranch,
    activeEpochId: overrides.epochId === undefined ? req.epochId : overrides.epochId,
    publication: 'held',
    owner: overrides.owner === undefined ? req.owner : overrides.owner,
    reason: overrides.reason === undefined ? req.reason : overrides.reason,
    promotion: null,
    integration: {
      mode: req.mode,
      ref: req.integrationRef,
      validatedRef: req.validatedRef,
      generation: 1,
      intentId: null,
      expectedFrom: null,
      expectedTo: null,
    },
  };
}

function assertControlIdentity(control, scope, req) {
  const expected = {
    installationId: req.installationId,
    publisherId: req.publisherId,
    target: scope.config.target,
    remote: req.remote,
    remoteUrl: req.remoteUrl,
    remoteBranch: req.remoteBranch,
  };
  for (const key of Object.keys(expected)) {
    if (control[key] !== expected[key]) {
      throw failure('enrollment_identity_mismatch', `the enrolled installation's ${key} is ${JSON.stringify(control[key])}, this request names ${JSON.stringify(expected[key])}`, {
        field: key, enrolled: control[key], request: expected[key],
      });
    }
  }
}

function assertControlLayout(control, req) {
  const integration = control.integration;
  const expected = { mode: req.mode, ref: req.integrationRef, validatedRef: req.validatedRef };
  for (const key of Object.keys(expected)) {
    if (integration[key] !== expected[key]) {
      throw failure('enrollment_layout_mismatch', `the enrolled installation integrates ${JSON.stringify(integration[key])}, this request names ${JSON.stringify(expected[key])}`, {
        field: `integration.${key}`, enrolled: integration[key], request: expected[key],
      });
    }
  }
}

// Publication must be HELD before anything else is enrolled: a v1 control is held under the caller's
// identity when it was open, under its OWN recorded identity when it was already holding/held. A live
// admitted push, someone else's promotion or an in-flight intent is never overwritten: it refuses.
//
// `beginHold`/`finishHold` RETURN the post-transition state (`stateOf` -> {state, revision,
// activePublishers}) instead of throwing, so a hold that still has LIVE admissions reports
// activePublishers > 0 and leaves the control holding. That is exactly the live-push refusal: the
// push is never killed, the control is never migrated over it and no progress is ever written.
function assertHoldDrained(result, root) {
  if (!isRecord(result) || typeof result.activePublishers !== 'number') {
    throw failure('enrollment_dependency_invalid', 'admission.beginHold/finishHold must return the post-transition state', { root });
  }
  if (result.activePublishers > 0) {
    throw failure('publication_busy', `a live admitted push is in ${root}; enrollment will not kill it, migrate over it or reap it`, {
      root, state: result.state, activePublishers: result.activePublishers,
    });
  }
}

function holdPublication(scope, req, d, existing) {
  if (existing === null) {
    const next = controlRecord(scope, req, { revision: 1 });
    d.policy.validateControl(next);
    return d.admission.enrollEventualControl(scope.root, next).control;
  }
  if (existing.controlVersion === 2) {
    // An already-enrolled v2 control is resumed, never re-initialized: it must be holding(-> held),
    // and an `open` v2 control is a state enrollment never wrote, so it is damage rather than
    // something to invent a hold for.
    if (existing.publication === 'open') {
      throw failure('enrollment_layout_incomplete', 'the v2 control is open; enrollment will not invent a hold for it', { root: scope.root });
    }
    // A control that already reads `held` is still checked through finishHold: held plus a live
    // admission fails closed there instead of being taken as already drained.
    assertHoldDrained(d.admission.finishHold(scope.root, {
      epochId: existing.activeEpochId, owner: existing.owner, expectedRevision: existing.revision,
    }), scope.root);
    const held = d.publicationStore.readControl(scope.root);
    if (held === null || held.controlVersion !== 2 || held.publication !== 'held') {
      throw failure('enrollment_hold_failed', `the v2 control in ${scope.root} did not reach a held state`, { root: scope.root });
    }
    return held;
  }
  if (existing.promotion !== null) {
    throw failure('enrollment_promotion_present', 'the installation already holds a promotion; enrollment will not overwrite it', {
      promotion: existing.promotion,
    });
  }
  if (existing.publication === 'open') {
    assertHoldDrained(d.admission.beginHold(scope.root, {
      epochId: req.epochId, owner: req.owner, reason: req.reason, expectedRevision: existing.revision,
    }), scope.root);
  } else {
    // An existing hold keeps its own epoch, owner and reason: enrollment adopts the identity it
    // found rather than silently ending someone else's hold.
    assertHoldDrained(d.admission.finishHold(scope.root, {
      epochId: existing.activeEpochId, owner: existing.owner, expectedRevision: existing.revision,
    }), scope.root);
  }
  const held = d.publicationStore.readControl(scope.root);
  if (held === null || held.controlVersion !== 1 || held.publication !== 'held') {
    throw failure('enrollment_hold_failed', `the v1 control in ${scope.root} did not reach a held state`, { root: scope.root });
  }
  const next = controlRecord(scope, req, {
    revision: held.revision + 1, epochId: held.activeEpochId, owner: held.owner, reason: held.reason,
  });
  d.policy.validateControl(next);
  return d.admission.enrollEventualControl(scope.root, next, { expectedRevision: held.revision }).control;
}

// --- engine pin -----------------------------------------------------------------------------------

function readPin(scope, d) {
  return d.runtimePin.readRuntimePin(scope.root);
}

// Pin the caller's engine through the production pin API: the gates hash is this policy's own, the
// prior pin is the CAS precondition, and only a stored PASS verdict for the exact tree (with its log
// present) can satisfy it. A matching pin is reused and re-fsynced; no proof is invented here.
function pinEngine(scope, req, d) {
  const prior = readPin(scope, d);
  const result = d.runtimePin.prepareRuntimePin(
    { cwd: scope.cwd, root: scope.root, config: scope.config },
    { oid: req.engineOid, gatesHash: d.config.gatesHash(scope.config.gates) },
    { expectedPrior: prior },
  );
  if (!isRecord(result) || !isRecord(result.pin) || result.pin.oid !== req.engineOid) {
    throw failure('enrollment_engine_mismatch', 'the runtime pin preparation did not record the requested engine', { engineOid: req.engineOid });
  }
  return result.pin;
}

// --- dedicated refs --------------------------------------------------------------------------------

// Is a v2 wrapper installed? `eventual_hook_missing` is the installer's only "not installed" answer.
function eventualHooksPresent(scope, d) {
  try {
    d.hooks.verifyEventualHooks({ root: scope.root, target: scope.config.target }, { common: scope.common, gitCwd: scope.cwd });
    return true;
  } catch (error) {
    const missing = typeof d.hooks.HOOK_MISSING === 'string' ? d.hooks.HOOK_MISSING : hooksInstall.HOOK_MISSING;
    if (error && error.code === missing) return false;
    throw error;
  }
}

// One dedicated ref, created with `git update-ref <ref> <new> <zero-old>`: a compare-and-swap that
// only succeeds while the ref is absent. A retry accepts an interrupted ref only when it is EXACTLY
// the intended OID — never a rewind.
function createRef(scope, d, ref, oid) {
  const zero = '0'.repeat(oid.length);
  const res = gitOut(scope, d, ['update-ref', ref, oid, zero]);
  if (res.status === 0) return;
  if (d.git.revParseOrNull(scope.cwd, ref) === oid) return;
  throw failure('enrollment_ref_diverged', `cannot create ${ref} at ${oid}: ${String(res.stderr || res.stdout || '').trim()}`, {
    ref, oid, status: res.status,
  });
}

// The dedicated refs: the integration ref starts at the enrolled target commit, the validated ref at
// the pinned ENGINE commit; neither is ever main and neither carries an unverified promotion. They are
// created BEFORE the hooks are installed, because an installed v2 guard denies unjournaled
// integration-ref creation — a guarded install missing a ref is an incomplete layout (doctor/
// recovery), never a ref written through the fence.
function ensureRefs(scope, req, d, entries) {
  const targetRef = targetRefOf(scope);
  const refs = [
    { ref: req.integrationRef, oid: req.expectedMain },
    { ref: req.validatedRef, oid: req.engineOid },
  ];
  if (req.integrationRef === req.validatedRef) {
    throw failure('enrollment_ref_invalid', 'the integration and validated refs must differ', { ref: req.integrationRef });
  }
  for (const entry of refs) {
    if (entry.ref === targetRef) {
      throw failure('enrollment_ref_invalid', `${entry.ref} is the target branch, not a dedicated integration ref`, { ref: entry.ref });
    }
  }
  const guardsInstalled = eventualHooksPresent(scope, d);
  for (const entry of refs) {
    // A ref that a worktree has checked out must already name the intended commit.
    const held = entries.filter((worktree) => worktree.branch === entry.ref && !worktree.bare && !worktree.prunable);
    for (const worktree of held) {
      if (worktree.head !== entry.oid) {
        throw failure('enrollment_ref_diverged', `${worktree.path} has ${entry.ref} checked out at ${worktree.head}, not ${entry.oid}`, {
          ref: entry.ref, worktree: worktree.path, expected: entry.oid, actual: worktree.head,
        });
      }
    }
    const current = d.git.revParseOrNull(scope.cwd, entry.ref);
    if (current === entry.oid) continue;
    if (current !== null) {
      throw failure('enrollment_ref_diverged', `${entry.ref} is at ${current}, enrollment needs ${entry.oid}`, {
        ref: entry.ref, expected: entry.oid, actual: current,
      });
    }
    if (guardsInstalled) {
      throw failure('enrollment_layout_incomplete', `the v2 hooks are installed and ${entry.ref} is missing; a partial-state recovery must not be written through the fence`, {
        ref: entry.ref, oid: entry.oid,
      });
    }
    createRef(scope, d, entry.ref, entry.oid);
  }
}

// --- hooks -----------------------------------------------------------------------------------------

function installAndVerifyHooks(scope, pin, d) {
  const request = { root: scope.root, target: scope.config.target };
  const deps = { common: scope.common, gitCwd: scope.cwd };
  d.hooks.installEventualHooks(request, deps);
  const verified = d.hooks.verifyEventualHooks(request, deps);
  if (!isRecord(verified) || verified.engineRevision !== pin.engineRevision) {
    throw failure('enrollment_engine_mismatch', 'the installed hooks are not the ones the pinned runtime renders', {
      pinned: pin.engineRevision, installed: isRecord(verified) ? verified.engineRevision : null,
    });
  }
  return verified;
}

// --- progress --------------------------------------------------------------------------------------

function writeProgress(scope, req, pin, d) {
  const next = {
    contract: progressStore.CONTRACT,
    revision: 1,
    generation: 1,
    installationId: req.installationId,
    publisherId: req.publisherId,
    engineRevision: pin.engineRevision,
    mode: req.mode,
    integrationRef: req.integrationRef,
    validatedRef: req.validatedRef,
    integratedOid: req.expectedMain,
    certifiedOid: null,
    publishedOid: null,
    debtBatchIds: [],
    activeCandidateId: null,
    pendingThroughOid: req.expectedMain,
    publication: 'held',
    enrollmentVersion: progressStore.ENROLLMENT_VERSION,
  };
  d.progressStore.validateProgress(next);
  return d.progressStore.initializeProgress(scope.root, next);
}

// --- replay of a completed enrollment --------------------------------------------------------------

// A complete enrollment is returned as it is. The caller already matched the CONTROL's identity and
// layout; here the progress record, pin and installed hooks are re-checked and NOTHING is reset — no
// watermark, debt, active candidate or publication state, no ref rewound (a progressed ref stays).
function replayEnrollment(scope, req, d, control, progress) {
  // A promotion or an integration intent in flight is a transaction mid-recovery, not an enrollment:
  // the refs it names are deliberately mid-move, so re-enrollment is the wrong tool and this refuses
  // BEFORE the stable-ref comparison below (recovery, not re-enrollment, finishes it).
  if (control.promotion !== null || control.integration.intentId !== null) {
    throw failure('enrollment_layout_incomplete', 'the enrolled control carries a promotion or an integration intent in flight; recover the transaction before re-enrolling', {
      root: scope.root, promotion: control.promotion !== null, intentId: control.integration.intentId,
    });
  }
  if (control.integration.generation !== progress.generation) {
    throw failure('enrollment_layout_mismatch', 'the control and the progress record disagree on the integration generation', {
      control: control.integration.generation, progress: progress.generation,
    });
  }
  if (progress.installationId !== req.installationId || progress.publisherId !== req.publisherId) {
    throw failure('enrollment_identity_mismatch', 'the progress record belongs to another installation', {
      progress: { installationId: progress.installationId, publisherId: progress.publisherId },
    });
  }
  if (progress.mode !== req.mode || progress.integrationRef !== req.integrationRef || progress.validatedRef !== req.validatedRef) {
    throw failure('enrollment_layout_mismatch', 'the progress record integrates another layout', {
      mode: progress.mode, integrationRef: progress.integrationRef, validatedRef: progress.validatedRef,
    });
  }
  const resolved = d.runtimePin.resolveRuntimePin({ cwd: scope.cwd, root: scope.root });
  const pin = isRecord(resolved) ? resolved.pin : null;
  if (!isRecord(pin) || pin.oid !== req.engineOid) {
    throw failure('enrollment_engine_mismatch', 'the recorded engine pin is not the engine this request names', {
      pinned: isRecord(pin) ? pin.oid : null, engineOid: req.engineOid,
    });
  }
  if (progress.engineRevision !== pin.engineRevision) {
    throw failure('enrollment_engine_mismatch', "the progress record's engine revision is not the pinned one", {
      pin: pin.engineRevision, progress: progress.engineRevision,
    });
  }
  // The refs the progress record claims must be the refs that are actually there: EXACT equality with
  // the watermarks, never an ancestry approximation. A missing, rewound or advanced ref disagrees with
  // the record, so it refuses and rewrites NOTHING (no ref, no progress, no debt, no watermark).
  const integrated = d.git.revParseOrNull(scope.cwd, progress.integrationRef);
  if (integrated !== progress.integratedOid) {
    throw failure('enrollment_ref_diverged', `${progress.integrationRef} is at ${integrated === null ? '(absent)' : integrated}, the progress record integrates ${progress.integratedOid}`, {
      ref: progress.integrationRef, expected: progress.integratedOid, actual: integrated,
    });
  }
  // A certified prefix wins over the engine pin: the validated ref names the certified OID once one
  // exists, and the pinned engine OID until then.
  const certified = progress.certifiedOid === null || progress.certifiedOid === undefined ? pin.oid : progress.certifiedOid;
  const validated = d.git.revParseOrNull(scope.cwd, progress.validatedRef);
  if (validated !== certified) {
    throw failure('enrollment_ref_diverged', `${progress.validatedRef} is at ${validated === null ? '(absent)' : validated}, the progress record certifies ${certified}`, {
      ref: progress.validatedRef, expected: certified, actual: validated,
    });
  }
  const verified = d.hooks.verifyEventualHooks(
    { root: scope.root, target: scope.config.target },
    { common: scope.common, gitCwd: scope.cwd },
  );
  if (!isRecord(verified) || verified.engineRevision !== pin.engineRevision) {
    throw failure('enrollment_engine_mismatch', 'the installed hooks are not the ones the pinned runtime renders', {
      pinned: pin.engineRevision, installed: isRecord(verified) ? verified.engineRevision : null,
    });
  }
  return { enrolled: true, replayed: true, control, progress, pin, hooks: verified };
}

// --- the composed entry ----------------------------------------------------------------------------

async function enroll(ctx, request, deps = {}) {
  const d = resolveDeps(deps);
  const scope = resolveCtx(ctx);
  const req = resolveRequest(request, scope, d);

  // Nothing has been written yet, and none of these four checks writes anything.
  assertRepositoryIdentity(scope, d);
  assertRemoteIdentity(scope, req, d);
  assertWriterLease(scope, d);
  const entries = assertTargetState(scope, req, d);

  const existing = d.publicationStore.readControl(scope.root);
  // Reads never heal: a corrupt or missing-sentinel record propagates its own typed failure.
  const progress = d.progressStore.readProgress(scope.root);
  // An enrolled control must be THIS installation's, with THIS layout — never someone else's identity.
  if (existing !== null) assertControlIdentity(existing, scope, req);
  if (existing !== null && existing.controlVersion === 2) assertControlLayout(existing, req);
  if (progress !== null && existing !== null && existing.controlVersion === 2) {
    return replayEnrollment(scope, req, d, existing, progress);
  }
  if (progress !== null) {
    throw failure('enrollment_layout_incomplete', `a progress record exists in ${scope.root} but its control is not an enrolled one`, {
      root: scope.root,
    });
  }
  if (existing !== null && existing.controlVersion === 2
    && (existing.promotion !== null || existing.integration.intentId !== null)) {
    throw failure('enrollment_layout_incomplete', 'the v2 control carries a promotion or an integration intent and has no progress record', {
      root: scope.root,
    });
  }

  assertStageStillValid(scope, req, d);
  const control = holdPublication(scope, req, d, existing);

  assertStageStillValid(scope, req, d);
  // An enrolled installation keeps its own pin: a resume never silently swaps in another engine.
  const pinned = readPin(scope, d);
  if (existing !== null && pinned !== null && pinned.oid !== req.engineOid) {
    throw failure('enrollment_engine_mismatch', 'the installation is already pinned to another engine', {
      pinned: pinned.oid, engineOid: req.engineOid,
    });
  }
  const pin = pinEngine(scope, req, d);

  assertStageStillValid(scope, req, d);
  ensureRefs(scope, req, d, entries);

  assertStageStillValid(scope, req, d);
  const hooks = installAndVerifyHooks(scope, pin, d);

  assertStageStillValid(scope, req, d);
  const written = writeProgress(scope, req, pin, d);

  return { enrolled: true, replayed: false, control, progress: written, pin, hooks };
}

module.exports = {
  DEPENDENCIES,
  enroll,
};
