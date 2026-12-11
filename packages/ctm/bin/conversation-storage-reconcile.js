'use strict';

// Journal-side plumbing for a
// diverged-projection reconcile — the case a completed marker is unclean for
// reconcile-class reasons only (see bin/conversation-storage-auto-migration-lib.js's
// RERUN_CLASS partition). Never sets `previous = null` and never touches
// `irreversibleAt`; that path is exclusively the marker-invalid re-run branch.
//
// Requires ./conversation-storage-auto-migration-lib lazily (inside each function,
// not at module top) because that module requires THIS one to call
// requestProjectionReconcile — a top-level require here would race the other
// module's still-loading module.exports and capture undefined helpers.
const { nextBootRepairsRetryDelayMs } = require('../lib/server-listeners');

const VALID_REASONS = new Set([
  'canonical_projection_mismatch',
  'canonical_projection_inspection_failed',
]);

function _lib() { return require('./conversation-storage-auto-migration-lib'); }

function _nowIso() { return new Date().toISOString(); }

// The running build's identity, as CTM already reports it (lib/build-info.js readBuildInfo:
// build-info.json, else env, else the git sha; the same resolution the update checker and the
// status surface use). Returns null when it cannot be resolved -- an unknown build is never
// treated as "the same build" by nextProjectionReconcileAction, so a resume on an unknown build
// keeps the pre-build-cap behaviour instead of silently restarting the cap forever.
function _currentBuildId() {
  try {
    const info = require('../lib/build-info').readBuildInfo();
    const buildId = [info.version, info.sha].map((part) => String(part || '')).filter(Boolean).join('+');
    return buildId || null;
  } catch {
    return null;
  }
}

// `unplacedCtmCount` is additive and only recorded when the caller knows it:
// the journal schema keeps its three original keys for a caller that does not pass one.
function _mismatchRecord(mismatch) {
  if (!mismatch || typeof mismatch !== 'object') return null;
  const record = {
    missing: Number(mismatch.missing) || 0,
    changed: Number(mismatch.changed) || 0,
    staleCtmOrigin: Number(mismatch.staleCtmOrigin) || 0,
  };
  if (mismatch.unplacedCtmCount != null) record.unplacedCtmCount = Number(mismatch.unplacedCtmCount) || 0;
  return record;
}

function requestProjectionReconcile(journalPath, { reason, mismatch = null } = {}) {
  if (!VALID_REASONS.has(reason)) {
    throw new TypeError(`requestProjectionReconcile: invalid reason ${String(reason)}`);
  }
  const { _readJson, _atomicWriteJson } = _lib();
  const journal = _readJson(journalPath) || {};
  const record = {
    requestedAt: _nowIso(), reason, mismatch: _mismatchRecord(mismatch),
    attempts: 0, lastAttemptAt: null, lastError: null, lastAttemptBuild: null,
    // The resume point of a partially-completed rebuild pass, null until the first slice
    // stops mid-pass. Carried here so a process death mid-attempt resumes instead of restarting at
    // row zero (the hub crash loop).
    cursor: null,
  };
  _atomicWriteJson(journalPath, { ...journal, pendingReconcile: record, updatedAt: _nowIso() });
  return record;
}

function clearProjectionReconcile(journalPath) {
  const { _readJson, _atomicWriteJson } = _lib();
  const journal = _readJson(journalPath) || {};
  if (!journal.pendingReconcile) return journal;
  const next = { ...journal, pendingReconcile: null, updatedAt: _nowIso() };
  _atomicWriteJson(journalPath, next);
  return next;
}

// The per-build counting rule shared by every writer of `pendingReconcile.attempts`.
// `lastAttemptBuild` is what makes the 3-step cap PER BUILD instead of forever: the
// counter is restarted at 1 whenever the build differs from the one the count was accumulated on, so
// `attempts` always means "attempts on `lastAttemptBuild`" and nextProjectionReconcileAction reads it
// the same way. Without this the persisted count would keep climbing (4, 5, ...) across a build
// change and the first failure on the new build would stop the redrive immediately.
function _nextAttemptCount(previous, lastAttemptBuild) {
  const sameBuild = previous.lastAttemptBuild != null && String(previous.lastAttemptBuild) === lastAttemptBuild;
  return (sameBuild ? Number(previous.attempts || 0) : 0) + 1;
}

function _resolveAttemptBuild(build) {
  return build === undefined ? _currentBuildId() : (build == null ? null : String(build));
}

function _pendingOrDefault(pending) {
  return pending || {
    requestedAt: _nowIso(), reason: 'canonical_projection_mismatch',
    mismatch: null, attempts: 0, lastAttemptAt: null, lastError: null,
  };
}

// The attempt is counted the moment it STARTS, not when it
// finishes. The rebuild occupies the base writer for 70s+ and the process can die before the
// dispatch promise settles, so counting only in the `.then`/`.catch` left `attempts` frozen at 0
// and nextProjectionReconcileAction said `dispatch` again on every boot -- an unbounded boot
// crash-loop. `inFlight: true` is what lets the completion note (noteProjectionReconcileAttempt)
// replace the placeholder `lastError: 'started'` WITHOUT counting a second time.
function noteProjectionReconcileStarted(journalPath, { build } = {}) {
  const { _readJson, _atomicWriteJson } = _lib();
  const journal = _readJson(journalPath) || {};
  const previous = _pendingOrDefault(journal.pendingReconcile);
  const lastAttemptBuild = _resolveAttemptBuild(build);
  const record = {
    ...previous,
    attempts: _nextAttemptCount(previous, lastAttemptBuild),
    lastAttemptAt: _nowIso(),
    lastError: 'started',
    lastAttemptBuild,
    inFlight: true,
    // Normalised so every record this module writes carries the key (null = no partial pass in
    // flight), whether the journal it replaced predates this field or not.
    cursor: _sliceCursor(previous.cursor),
  };
  _atomicWriteJson(journalPath, { ...journal, pendingReconcile: record, updatedAt: _nowIso() });
  return record;
}

// Records one redrive attempt and the build it ran on. When `inFlight === true` the matching
// noteProjectionReconcileStarted already counted THIS attempt, so this is the completion of that
// same attempt: it only replaces the placeholder error text and clears the flag, and `attempts`
// stays put. A record written without the flag (a journal predating this field, or a caller that never
// noted the start) counts as before.
//
// A COMPLETED attempt has no slice cursor left to resume — the pass it belonged to is over, so
// the next one starts from the top (a mid-attempt death never reaches this note, which is exactly
// what keeps its cursor resumable).
function noteProjectionReconcileAttempt(journalPath, { error = null, build } = {}) {
  const { _readJson, _atomicWriteJson } = _lib();
  const journal = _readJson(journalPath) || {};
  const previous = _pendingOrDefault(journal.pendingReconcile);
  const lastAttemptBuild = _resolveAttemptBuild(build);
  const alreadyCounted = previous.inFlight === true;
  const record = {
    ...previous,
    attempts: alreadyCounted ? Number(previous.attempts || 0) : _nextAttemptCount(previous, lastAttemptBuild),
    lastAttemptAt: _nowIso(),
    lastError: error == null ? null : String(error?.message || error),
    lastAttemptBuild,
    inFlight: false,
    cursor: null,
  };
  _atomicWriteJson(journalPath, { ...journal, pendingReconcile: record, updatedAt: _nowIso() });
  return record;
}

// The resume point of ONE rebuild SLICE.
//
// `rebuildMemdaProjection` no longer runs the whole rebuild in one dispatch — it walks
// project -> digest -> prune -> verify in pages and returns `{ ok: true, done: false, cursor }` at
// the first page boundary it is over its slice budget (or is asked to yield). A slice is PROGRESS,
// not an attempt: this is the only writer of `pendingReconcile.cursor`, it never touches `attempts`,
// and it leaves `inFlight` alone (the attempt stays open until noteProjectionReconcileAttempt closes
// it, or until the process dies, which is the case the cursor exists for).
//
// The phases are fixed by tools/conversation-storage-v2-migration.js's REBUILD_PHASES; anything
// else is not a cursor this caller could ever have written, and is stored as null so a corrupt or
// hand-edited journal restarts the pass from the top instead of resuming into an unknown phase.
const SLICE_PHASES = new Set(['project', 'digest', 'prune', 'verify']);

function _sliceCursor(cursor) {
  if (!cursor || typeof cursor !== 'object') return null;
  const phase = String(cursor.phase || '');
  if (!SLICE_PHASES.has(phase)) return null;
  return { phase, afterKey: typeof cursor.afterKey === 'string' ? cursor.afterKey : '' };
}

function noteProjectionReconcileSlice(journalPath, { cursor } = {}) {
  const { _readJson, _atomicWriteJson } = _lib();
  const journal = _readJson(journalPath) || {};
  const previous = _pendingOrDefault(journal.pendingReconcile);
  const record = { ...previous, cursor: _sliceCursor(cursor) };
  _atomicWriteJson(journalPath, { ...journal, pendingReconcile: record, updatedAt: _nowIso() });
  return record;
}

// Pure backoff decision for redriving a pending reconcile, kept separate from the
// setTimeout wiring (server.js's _scheduleProjectionReconcile) so it is unit-testable
// without real timers. `pending.attempts` is the journal's persisted pendingReconcile.attempts
// (survives restarts), unlike runBootRepairs' per-boot retry counter — reusing
// nextBootRepairsRetryDelayMs's fixed 3-step backoff caps total redrive at 3 attempts.
//
// The cap is PER BUILD, so a journal that sat at the cap on an
// older build gets a fresh 3 attempts once a new build is running — the only thing that can fix a
// reconcile the old build kept failing. Pass the journal's pendingReconcile RECORD so the build
// identity travels with the count: the same build keeps the accumulated attempts (crash-loop
// protection), a different or missing one restarts them at 0. A bare number carries no build
// identity at all and keeps the pre-build-cap contract exactly (attempts + 1), which is also what
// the direct numeric callers in the tests pin.
function nextProjectionReconcileAction(pending, { currentBuild } = {}) {
  const isRecord = pending != null && typeof pending === 'object';
  const record = isRecord ? pending : { attempts: pending };
  const attempts = Math.max(0, Number(record.attempts) || 0);
  const current = !isRecord ? null
    : (currentBuild === undefined ? _currentBuildId() : (currentBuild == null ? null : String(currentBuild)));
  const last = record.lastAttemptBuild == null ? null : String(record.lastAttemptBuild);
  const carried = !isRecord || (last != null && last === current) ? attempts : 0;
  const attempt = carried + 1;
  const delay = nextBootRepairsRetryDelayMs(attempt);
  return delay == null ? { action: 'stop', attempt } : { action: 'dispatch', attempt, delay };
}

// The detector the reconcile needs. Keeping verification OUT of the serving path means this
// never runs at boot --
// server.js schedules it once per boot from the SAME post-listener hook as
// _scheduleProjectionReconcile, never before the listener binds. Body lives here (not in
// the worker's case) so it is unit-testable with injected fixture paths; the worker case
// is a short call passing real paths + shouldCancel.
//
// Never runs a second verification pass on top of an already-pending reconcile (the
// reconcile op re-verifies itself when it redrives) and never runs against a journal that
// isn't `state === 'complete'` (nothing to verify against yet).
function verifyProjectionAndRequest({
  ctmDbPath, memdaDbPath, journalPath, shouldCancel = null,
} = {}) {
  const { _readJson } = _lib();
  const journal = _readJson(journalPath) || {};
  if (journal.state !== 'complete' || journal.pendingReconcile) {
    return { ok: true, skipped: true };
  }
  const BetterSqlite3 = require('better-sqlite3');
  const conversationMigration = require('../../../tools/conversation-storage-v2-migration');
  let ctmDb = null;
  let memdaDb = null;
  try {
    ctmDb = new BetterSqlite3(ctmDbPath, { readonly: true, fileMustExist: true });
    memdaDb = new BetterSqlite3(memdaDbPath, { readonly: true, fileMustExist: true });
    const shadow = conversationMigration.shadowCtmToMemda(ctmDb, memdaDb, {
      allowCtmLag: true,
      shouldCancel,
    });
    if (shadow.cancelled) return { ok: false, cancelled: true };
    if (shadow.ok) return { ok: true };
    requestProjectionReconcile(journalPath, {
      reason: 'canonical_projection_mismatch',
      mismatch: {
        missing: shadow.comparison?.missing,
        changed: shadow.comparison?.changed,
        staleCtmOrigin: shadow.originComparison?.extra,
        // Projectable CTM items with no placement row. Informational only —
        // they are never counted as missing (no rebuild can project them), so the journal says so
        // explicitly instead of hiding them in a count no reconcile can ever drive to zero.
        unplacedCtmCount: shadow.unplacedCtmCount,
      },
    });
    return { ok: false, requested: true };
  } catch (error) {
    requestProjectionReconcile(journalPath, { reason: 'canonical_projection_inspection_failed' });
    throw error;
  } finally {
    try { ctmDb?.close(); } catch { /* expected: best-effort handle close; the op's result/thrown error already carries the outcome */ }
    try { memdaDb?.close(); } catch { /* expected: best-effort handle close; the op's result/thrown error already carries the outcome */ }
  }
}

module.exports = {
  requestProjectionReconcile,
  clearProjectionReconcile,
  noteProjectionReconcileStarted,
  noteProjectionReconcileAttempt,
  noteProjectionReconcileSlice,
  nextProjectionReconcileAction,
  verifyProjectionAndRequest,
};
