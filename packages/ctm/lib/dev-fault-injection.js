'use strict';

// Hidden-wedge live replay (previously deferred).
// The readiness sweep (which covers hidden input-locked sessions) and
// the server duration ladder were proven only by vm-slice unit replay -- the live incident
// they target (sessions input-locked for many minutes while hidden, healing
// only at switch-in) had never been reproduced on demand. This module lets a DEV instance arm a
// real fault at one of the two send choke points that genuinely gate terminal input readiness
// (see lib/api/dev-fault.js's callers in server.js), so the fix can be proven end-to-end: real
// client wedge -> real probe -> real server ladder -> real heal, tab hidden the whole time.
//
// SAFETY (the important property of this module): arm()/clear() MUST be impossible to reach on
// a primary instance. This is a safety GATE, not a feature flag -- there is no env var that
// turns it back on, and an absent/unrecognized instance tag refuses exactly like 'primary'
// does. Every caller must pass the live INSTANCE_TAG value (server.js's canonical dev-vs-primary
// signal, defaulting to 'primary' when CTM_INSTANCE_TAG is unset -- see server.js's own
// INSTANCE_TAG declaration and its precedent gates at the static-live-reload and hotkey-daemon
// sites). Nothing in this module ever reads a flag to re-enable itself.

const { LaunchPlanUnavailableError, LAUNCH_PLAN_DEFAULT_REQUEST_TIMEOUT_MS } = require('./launch-plan-errors');

const MAX_TTL_MS = 120_000;
const MIN_TTL_MS = 1_000;
const DEFAULT_TTL_MS = 30_000;
const MAX_SESSION_ID_LEN = 128;
// 'withhold-input-ready' withholds the session's ENTIRE outbound activation handshake (every
// _sendTerminalActivationMessage call, not only the 'terminal-activation-ready' message type).
// Narrower framing was tried first and empirically failed to sustain a wedge: this codebase's
// rework made raw input independent
// of the READY message specifically -- input unlocks once ANY live frame has rendered on the
// current socket generation, which several OTHER activation messages (frame admission/fanout)
// can satisfy even with READY withheld. Blocking the whole handshake is the real choke point
// that still gates input today.
// 'lease-belief-desync': a
// ONE-SHOT fault -- on the NEXT terminal-authority report this session's target client sends,
// the server treats the geometry lease as revoked (bumps ownerGeneration, clears the owning
// clientId) WITHOUT notifying that client, exactly like every other silent-revoke site
// (lib/terminal-geometry-claim.js's revokeGeometryLease + the lease-revoke-notify decision that
// sometimes declines to notify). This deterministically reproduces the believes-owner divergence
// that seeds the flap loop: the client keeps believing it owns the lease the server just took
// away, re-asserts on the next report, gets fenced, and the teardown/redial cycle begins.
// Consumed and cleared on that first report (see server.js _recordTerminalAuthorityReport) --
// it is not a sustained fault like the other two modes, by design: the desync only needs to
// happen ONCE to seed the loop; a live verifier arms it, then watches the loop run on its own.
// 'measurement-skew-persist'. `lib/attachment-reconciler.js`'s
// own `_computeDiff` (the function that actually drives fence/geometry/fastForward/teardown
// escalation) only reads epoch/phase/rows/cols/measurementId/seq-lag -- it never reads
// ownerGeneration or lease ownership at all, so a bare `lease-belief-desync` gets absorbed by a
// single geometry-converge rung and never escalates. This mode is SUSTAINED (unlike lease-belief-desync's one-shot), re-applied on EVERY
// terminal-authority report for the duration of its TTL: each report, the server's
// the aggregate-owned geometry lease measurementId is bumped past the client's report,
// so the reconciler's `actual.leaseMeasurementId` is always one step ahead of
// `observed.measurementId` -- a moving target `_hasGeometryDivergence` keeps flagging even
// through repeated `converge-geometry` rungs, aging the episode past `teardownAtMs` and firing
// the terminal `teardown` rung (the real 4011 close the verifier watches for).
// 'swallow-recovery-keyframe': SUSTAINED
// for its TTL, keyed by sessionId like the other sustained modes -- lib/ws/state-sync.js's
// handleKeyframeReq checks activeMode(sessionId) === 'swallow-recovery-keyframe' directly (no
// consume-on-read helper needed here; it is a plain sustained predicate, same shape as
// shouldDropClaimAck/shouldWithholdInputReady below) and drops any keyframe-req whose
// requestToken starts with 'projection-generation-recovery:' before any other side effect.
const VALID_MODES = new Set([
  'drop-claim-ack', 'withhold-input-ready', 'lease-belief-desync', 'measurement-skew-persist',
  'swallow-recovery-keyframe',
]);

// sessionId -> { mode, armedAt, expiresAt, ttlMs }
const _active = new Map();

// A global
// countdown, NOT keyed by sessionId like the modes above -- the restore path's
// `_launchPlanCoordinator.prepare()` call site (server.js's deferred-restore attempt) is the
// injection point, and it is reached identically for every session, so there is
// nothing session-specific to key this on. Each armed count is consumed by exactly one
// `consumeLaunchPlanTimeoutFault()` call before any real launch-plan-pool worker is touched --
// the pool itself is never started, paused, or otherwise mutated by this fault.
// The coordinator's own `prepare(sessionId, generation, spec)`
// (lib/launch-plan-pool.js's createLaunchPlanCoordinator) checks the warm-plan cache BEFORE
// ever calling the injected `prepare` function this fault's check is wrapped around (server.js
// ~:6425) -- a warm-plan-cache HIT for a re-activation of the same session within the warm
// window (see lib/launch-plan-warm-cache.js) therefore returns `{status:'ready', plan, warm:
// true}` WITHOUT ever reaching `consumeLaunchPlanTimeoutFault()`, and does NOT consume any of
// the armed count. Callers that need every attempt to actually hit the fault (e.g. a live
// verifier) must either omit `spec.warmPlanInputs` or ensure the target session has no
// still-warm cached plan (a freshly `_createDeferredRestoreSession`-restored session after an
// unclean restart has none yet, so this is a non-issue for the live verifier's fixture).
let _launchPlanTimeoutRemaining = 0;

// armLaunchPlanTimeout({ instanceTag, count }) -> { count }. Same primary-refusal gate as
// arm()/clear() above -- checked FIRST via assertArmable.
function armLaunchPlanTimeout({ instanceTag, count } = {}) {
  assertArmable(instanceTag);
  const n = Math.trunc(Number(count));
  if (!Number.isFinite(n) || n <= 0) {
    throw new Error('dev-fault-injection: count must be a positive integer');
  }
  _launchPlanTimeoutRemaining = n;
  return { count: n };
}

// clearLaunchPlanTimeout({ instanceTag }) -> boolean (whether anything was actually armed).
function clearLaunchPlanTimeout({ instanceTag } = {}) {
  assertArmable(instanceTag);
  const had = _launchPlanTimeoutRemaining > 0;
  _launchPlanTimeoutRemaining = 0;
  return had;
}

// consumeLaunchPlanTimeoutFault() -> LaunchPlanUnavailableError | null. Read-side, NOT
// instance-gated -- same reasoning as activeMode() above: this can only ever return non-null
// after armLaunchPlanTimeout() (which IS gated) has run, so a primary instance (which never
// calls arm) always sees a remaining count of 0 here. Decrements exactly once per call so the
// Nth+1 call after arming with count=N sees a real (non-faulted) attempt.
function consumeLaunchPlanTimeoutFault() {
  if (_launchPlanTimeoutRemaining <= 0) return null;
  _launchPlanTimeoutRemaining -= 1;
  // Read the pool's OWN default deadline instead of restating 15000 twice --
  // a forced fault must describe the same timeout a real one would report, forever.
  const timeoutMs = LAUNCH_PLAN_DEFAULT_REQUEST_TIMEOUT_MS;
  return new LaunchPlanUnavailableError(
    `Launch planning timed out after ${timeoutMs}ms (phase=running, queuedMs=0, runningMs=${timeoutMs})`,
    { detail: { phase: 'running', queuedMs: 0, runningMs: timeoutMs, forced: true } },
  );
}

function launchPlanTimeoutRemaining() {
  return _launchPlanTimeoutRemaining;
}

class PrimaryRefusalError extends Error {
  constructor(instanceTag) {
    super(`dev-fault-injection: refused -- instance tag "${String(instanceTag || '')}" is not a dev instance`);
    this.name = 'PrimaryRefusalError';
    this.code = 'primary_refused';
  }
}

// The ONLY predicate this module trusts for "safe to arm". Mirrors the exact canonical check
// used elsewhere in server.js (INSTANCE_TAG === 'primary'): anything that isn't an explicit,
// non-empty, non-'primary' tag is treated as primary. tools/dev.sh always exports
// CTM_INSTANCE_TAG=dev-<port>; an unset/blank env var (the primary launchd job never sets it)
// resolves to the literal string 'primary' at the call site, so this refuses both "explicitly
// primary" and "didn't say" the same way.
function isDevInstanceTag(instanceTag) {
  const tag = String(instanceTag == null ? '' : instanceTag).trim();
  return tag !== '' && tag !== 'primary';
}

function assertArmable(instanceTag) {
  if (!isDevInstanceTag(instanceTag)) throw new PrimaryRefusalError(instanceTag);
}

function _validateSessionId(sessionId) {
  const id = String(sessionId == null ? '' : sessionId).trim();
  if (!id || id.length > MAX_SESSION_ID_LEN) {
    throw new Error('dev-fault-injection: sessionId must be a non-empty string <= 128 chars');
  }
  return id;
}

function _sweepExpired(now) {
  for (const [sessionId, entry] of _active) {
    if (entry.expiresAt <= now) _active.delete(sessionId);
  }
}

// arm({ instanceTag, sessionId, mode, ttlMs }) -> { sessionId, mode, armedAt, expiresAt, ttlMs }
// Throws PrimaryRefusalError when instanceTag is not a dev tag -- checked FIRST, before any
// other validation, so a primary-instance call never gets far enough to learn whether its
// sessionId/mode were even well-formed.
function arm({ instanceTag, sessionId, mode, ttlMs } = {}) {
  assertArmable(instanceTag);
  const id = _validateSessionId(sessionId);
  if (!VALID_MODES.has(mode)) {
    throw new Error(`dev-fault-injection: unknown mode "${String(mode)}" (expected one of ${[...VALID_MODES].join(', ')})`);
  }
  const ttl = Math.max(MIN_TTL_MS, Math.min(MAX_TTL_MS, Number(ttlMs) || DEFAULT_TTL_MS));
  const now = Date.now();
  _sweepExpired(now);
  const entry = { mode, armedAt: now, expiresAt: now + ttl, ttlMs: ttl };
  _active.set(id, entry);
  return { sessionId: id, mode, armedAt: entry.armedAt, expiresAt: entry.expiresAt, ttlMs: ttl };
}

// clear({ instanceTag, sessionId }) -> boolean (whether something was actually armed)
function clear({ instanceTag, sessionId } = {}) {
  assertArmable(instanceTag);
  const id = _validateSessionId(sessionId);
  const had = _active.has(id);
  _active.delete(id);
  return had;
}

// Read-side checks are deliberately NOT instance-gated -- they are pure lookups against
// `_active`, which can only ever be populated by arm() (which IS gated). A primary instance
// that never calls arm() will always see an empty map here, so gating the read path again would
// be redundant, not additional safety.
function activeMode(sessionId) {
  const id = String(sessionId == null ? '' : sessionId).trim();
  if (!id) return null;
  const entry = _active.get(id);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    _active.delete(id);
    return null;
  }
  return entry.mode;
}

function shouldDropClaimAck(sessionId) {
  return activeMode(sessionId) === 'drop-claim-ack';
}

function shouldWithholdInputReady(sessionId) {
  return activeMode(sessionId) === 'withhold-input-ready';
}

function shouldSkewMeasurement(sessionId) {
  return activeMode(sessionId) === 'measurement-skew-persist';
}

// consumeLeaseBeliefDesync(sessionId) -> boolean. ONE-SHOT: if 'lease-belief-desync' is armed for
// this session, clears it and returns true (the caller should now silently revoke the lease); a
// second call for the same session (without a fresh arm()) returns false. This asymmetry from the
// other two (sustained, TTL-only) modes is deliberate -- see the VALID_MODES comment above.
function consumeLeaseBeliefDesync(sessionId) {
  const id = String(sessionId == null ? '' : sessionId).trim();
  if (!id) return false;
  const entry = _active.get(id);
  if (!entry || entry.expiresAt <= Date.now() || entry.mode !== 'lease-belief-desync') return false;
  _active.delete(id);
  return true;
}

function status(sessionId) {
  const id = String(sessionId == null ? '' : sessionId).trim();
  const entry = id ? _active.get(id) : null;
  if (!entry || entry.expiresAt <= Date.now()) return null;
  return { sessionId: id, mode: entry.mode, armedAt: entry.armedAt, expiresAt: entry.expiresAt };
}

function listActive() {
  const now = Date.now();
  _sweepExpired(now);
  return Array.from(_active.entries()).map(([sessionId, e]) => (
    { sessionId, mode: e.mode, armedAt: e.armedAt, expiresAt: e.expiresAt }
  ));
}

// The caller supplies the current aggregate lease and its authority commit capability. Fault
// injection never owns or mirrors geometry state.
function applyLeaseBeliefDesyncIfArmed({ sessionId, lease, revokeLease, recordDiagnostic, clientId } = {}) {
  if (!lease?.clientId || typeof revokeLease !== 'function' || !consumeLeaseBeliefDesync(sessionId)) return false;
  const result = revokeLease(lease);
  if (!result?.lease || result.receipt?.status === 'rejected') return false;
  if (recordDiagnostic) {
    recordDiagnostic(sessionId, 'dev-fault-lease-belief-desync-applied', {
      clientId: String(clientId || '').slice(0, 12), ownerGeneration: result.lease.ownerGeneration,
    });
  }
  return true;
}

// applyMeasurementSkewIfArmed({ sessionId, session, recordDiagnostic, clientId }) -> boolean.
// SUSTAINED (re-applied on every call while armed, unlike applyLeaseBeliefDesyncIfArmed's
// one-shot consume) -- see the 'measurement-skew-persist' VALID_MODES comment above for why. Each
// call bumps the lease's measurementId to a value strictly ahead of whatever the client last
// reported, forever re-opening the reconciler's geometry-divergence check until the fault expires
// (TTL) or is cleared.
function applyMeasurementSkewIfArmed({ sessionId, lease, commitLease, recordDiagnostic, clientId } = {}) {
  if (!lease?.clientId || typeof commitLease !== 'function' || !shouldSkewMeasurement(sessionId)) return false;
  const nextMeasurementId = Math.max(0, Number(lease.measurementId) || 0) + 1;
  const receipt = commitLease(Object.freeze({ ...lease, measurementId: nextMeasurementId }));
  if (receipt?.status === 'rejected') return false;
  if (recordDiagnostic) {
    recordDiagnostic(sessionId, 'dev-fault-measurement-skew-applied', {
      clientId: String(clientId || '').slice(0, 12), measurementId: nextMeasurementId,
    });
  }
  return true;
}

// (runForceClientFence, 'force-client-fence' dev fault, was deleted by the delivery-path
// reset along with the client fence it drove.)

// Test-only escape hatch (mirrors the module-scope-Map pattern used by other lib/*.js
// singletons in this codebase) -- never called from production code paths.
function _resetForTests() {
  _active.clear();
  _launchPlanTimeoutRemaining = 0;
}

module.exports = {
  isDevInstanceTag,
  assertArmable,
  PrimaryRefusalError,
  arm,
  clear,
  activeMode,
  shouldDropClaimAck,
  shouldWithholdInputReady,
  shouldSkewMeasurement,
  consumeLeaseBeliefDesync,
  applyLeaseBeliefDesyncIfArmed,
  applyMeasurementSkewIfArmed,
  armLaunchPlanTimeout,
  clearLaunchPlanTimeout,
  consumeLaunchPlanTimeoutFault,
  launchPlanTimeoutRemaining,
  status,
  listActive,
  MAX_TTL_MS,
  MIN_TTL_MS,
  VALID_MODES,
  _resetForTests,
};
