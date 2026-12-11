'use strict';
const S = require('../state');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const LOGICAL_DIAGNOSTIC_MARKER = '; logical diagnostic ';
const LOGICAL_DIAGNOSTIC_UNAVAILABLE = 'unavailable';
const LOGICAL_DIAGNOSTIC_VERSION = 1;
const LOGICAL_DIAGNOSTIC_MAX_SLOTS = 32;
// The start-time-identity descendant reader the orphan reap
// targets, and the SIGTERM->SIGKILL grace. test-process-registry.js is already
// in the broker's require graph (init/01.js reads descendantState from it), so
// this adds no new module.
//
// The grace is a LOCAL constant, deliberately: importing
// tools/test-process-launcher.js's DEFAULT_CANCEL_GRACE_MS (:105) would add a
// require CYCLE (that file requires './test-slot-broker' at :30) and the
// constant is not in its export list (:4012-4040), so neither route is open.
// The value matches the launcher's; keep the two in step by hand.
const processRegistry = require('../../test-process-registry');
// The broker's two cpu ceilings + the interactive reserve, in one module (parts/02-ceilings.js).
// Required HERE rather than from the entry loader, which is generated and never hand-edited; init/02.js
// already loads this part as `projectObserved`, so the new helpers ride the existing require edge.
const ceilings = require('./02-ceilings');
// The local PROGRESS-WAIT classifier, in its own module for the same reason as
// parts/02-ceilings.js (init/02.js is under a file-size freeze; the split entry loader is generated
// and never hand-edited). init/02.js already loads this part, so the helpers ride the existing edge.
const progressWait = require('./03-progress-wait');
const ORPHAN_CANCEL_GRACE_MS = 2000;
// Single-flight guard for the automatic trigger, keyed by
// the slot dir. Module-level on purpose -- every broker instance in this process
// shares it, so two concurrent admission waiters (or a waiter and a repeat poll)
// can never double-signal the same orphan group.
const ORPHAN_REAP_IN_FLIGHT = new Set();


function sleepSync(ms) { Atomics.wait(S.sleepSyncCell, 0, 0, Math.max(1, ms)); }

// The one cancellation shape every broker path rejects with (pre-aborted,
// privately queued, or actively waiting) -- name 'AbortError', message
// 'aborted', exactly as callers already catch it.
function makeAbortError() {
  const error = new Error('aborted');
  error.name = 'AbortError';
  return error;
}

// Missing owner.json does not prove its containing claim is gone. This is
// only a point-in-time absence observation, not authority to remove a path.
function claimDirectoryIsAbsent(fsImpl, dirPath) {
  try {
    fsImpl.lstatSync(dirPath);
    return false;
  } catch (error) {
    try {
      return error?.code === 'ENOENT';
    } catch {
      /* expected: an unreadable error code proves nothing; retain the claim */
      return false;
    }
  }
}

// The exclusive-token grammar (fixed names + per-worktree browser@<hash>) has ONE
// authority, tools/test-admission-queue.js, so a queue row and a token claim can never
// disagree about which names exist ('host-load' was once rejected by a stale copy).

// The broker's `browser`
// token is host-wide by name, but two worktrees' render lanes must be able to
// hold it concurrently (a worktree still serialises its OWN render phases via
// Playwright `workers: 1` + this same token). `--exclusive browser` therefore
// resolves to a token namespaced by the requesting process's cwd --
// `browser@<8-char sha1 hex of cwd>`. Any other exclusive name
// (platform-service, package-network) passes through unchanged: those ARE meant
// to stay host-wide.
//
// This used to live in
// tools/with-test-slots.js alone, so tools/test-resource-scheduler.js's
// `resources: ['browser']` leases asked for the bare `browser` token and never
// excluded a render phase in the same worktree. It lives HERE now -- beside the
// token grammar it has to satisfy, and importable by both callers without a
// require cycle (with-test-slots -> test-process-launcher -> scheduler).
//
// Controller review: the namespace is the WORKTREE, not the cwd -- the gate
// runs with-test-slots from the repo root while a project runner's scheduler
// runs from packages/ctm/ or packages/agent/, and hashing each caller's own cwd
// would give the same worktree two different `browser@` tokens (no exclusion at
// all). So the hash is of the nearest ancestor of `cwd` that contains a `.git`
// entry (a directory in the main checkout, a file in a linked worktree),
// realpath'd; a cwd outside any checkout hashes as itself.
function worktreeRootOf(cwd) {
  let dir;
  try { dir = fs.realpathSync(cwd); } catch { /* expected: a synthetic cwd in a test -- hash it as given */ return cwd; }
  for (;;) {
    if (fs.existsSync(path.join(dir, '.git'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return cwd;
    dir = parent;
  }
}

function resolveExclusiveToken(token, cwd = process.cwd()) {
  if (token !== 'browser') return token;
  const hash = crypto.createHash('sha1').update(worktreeRootOf(cwd)).digest('hex').slice(0, 8);
  return `browser@${hash}`;
}

function isValidPid(pid) {
  return Number.isInteger(pid) && pid > 0;
}

// pid 0 / negative pids address process GROUPS, not a single process --
// kill(0|neg, 0) can read as "alive" forever regardless of what actually died.
// isValidPid() below rejects those before any kill() call ever happens.
function isAliveWith(kill, pid) {
  if (!isValidPid(pid)) return false;
  try {
    kill(pid, 0);
    return true;
  } catch (error) {
    // ESRCH: no such process -- dead. Anything else (e.g. EPERM: exists, no
    // permission to signal it) means it IS alive; never reap on ambiguity.
    return !(error && error.code === 'ESRCH');
  }
}
function isAdmissionError(error) {
  // Brand FIRST: a guard-branded failure is an admission failure no matter what code it
  // carries. The prefix test below stays exactly as it was for every coded admission error.
  if (S.isLogicalAdmissionError(error)) return true;
  return Boolean(error) && String(error.code || '').startsWith('TEST_RESOURCE_ADMISSION_');
}

function isObservedCounter(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

// The 17 allowed keys, in the contract's declared order, read from the source EXACTLY ONCE each
// into this plain capture. Validation and rendering both use the CAPTURED values, so a source
// object with stateful getters can never show the validator one value and the operator line
// another, and an unlisted key is still never read at all.
function captureLogicalAdmissionDetails(source) {
  return {
    version: source.version,
    waitedMs: source.waitedMs,
    polls: source.polls,
    busyPolls: source.busyPolls,
    exhaustedPolls: source.exhaustedPolls,
    lastCode: source.lastCode,
    requestedCpu: source.requestedCpu,
    requestedMemoryBytes: source.requestedMemoryBytes,
    ancestorCpu: source.ancestorCpu,
    ancestorMemoryBytes: source.ancestorMemoryBytes,
    heldLoans: source.heldLoans,
    failedBorrows: source.failedBorrows,
    retainedClaims: source.retainedClaims,
    guardPending: source.guardPending,
    observationsAtomic: source.observationsAtomic,
    omittedSlots: source.omittedSlots,
    slots: source.slots,
  };
}

// A row is `{slot,state,pid,ppid,version}` and nothing else: a present row carries validated
// positive/nonnegative integers, every other state carries nulls. Reading only these five keys
// is what keeps an unlisted row field (a nonce, a path, a secret) out of the line.
function projectObservedSlotRow(row) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return null;
  const { slot, state, pid, ppid, version } = row;
  if (!isObservedCounter(slot)) return null;
  if (typeof state !== 'string' || !S.LOGICAL_DIAGNOSTIC_SLOT_STATES.includes(state)) return null;
  if (state === 'present') {
    if (!isObservedCounter(pid) || pid <= 0) return null;
    if (!isObservedCounter(ppid)) return null;
    if (!isObservedCounter(version)) return null;
  } else if (pid !== null || ppid !== null || version !== null) {
    return null;
  }
  return { slot, state, pid, ppid, version };
}

// Bounded NUMERIC INDEX access only: the array's length is captured ONCE, validated as a safe
// integer within the cap, and every later read is an integer index below that captured bound --
// so a proxy whose `length` grows between reads cannot widen the validated bound. Indexed getters
// are read (that is all this projection is: bounded reads, each value validated before use);
// only an ITERATOR (Symbol.iterator, a generator) is never invoked, and no row beyond the cap is
// ever looked at.
function projectObservedSlotRows(slots) {
  if (!Array.isArray(slots)) return null;
  const length = slots.length;
  if (!Number.isSafeInteger(length) || length < 0 || length > LOGICAL_DIAGNOSTIC_MAX_SLOTS) return null;
  const rows = [];
  for (let index = 0; index < length; index += 1) {
    const projected = projectObservedSlotRow(slots[index]);
    if (!projected) return null;
    rows.push(projected);
  }
  return rows;
}

// The one allowlisted version-1 projection, in the contract's declared order. Every numeric
// value must ALREADY be a validated nonnegative safe integer and every flag a literal boolean:
// nothing is coerced, and an invalid value refuses the whole projection rather than being
// repaired or dropped. The source is read ONCE (see captureLogicalAdmissionDetails) and never
// consulted again -- neither by the validation below nor by the rendered object.
function projectLogicalAdmissionDetails(source) {
  if (!source || typeof source !== 'object' || Array.isArray(source)) return null;
  const captured = captureLogicalAdmissionDetails(source);
  if (captured.version !== LOGICAL_DIAGNOSTIC_VERSION) return null;
  if (typeof captured.lastCode !== 'string' || !S.LOGICAL_DIAGNOSTIC_LAST_CODES.includes(captured.lastCode)) return null;
  if (typeof captured.guardPending !== 'boolean') return null;
  if (captured.observationsAtomic !== false) return null;
  for (const key of S.LOGICAL_DIAGNOSTIC_COUNTERS) {
    if (!isObservedCounter(captured[key])) return null;
  }
  const rows = projectObservedSlotRows(captured.slots);
  if (!rows) return null;
  return {
    version: captured.version,
    waitedMs: captured.waitedMs,
    polls: captured.polls,
    busyPolls: captured.busyPolls,
    exhaustedPolls: captured.exhaustedPolls,
    lastCode: captured.lastCode,
    requestedCpu: captured.requestedCpu,
    requestedMemoryBytes: captured.requestedMemoryBytes,
    ancestorCpu: captured.ancestorCpu,
    ancestorMemoryBytes: captured.ancestorMemoryBytes,
    heldLoans: captured.heldLoans,
    failedBorrows: captured.failedBorrows,
    retainedClaims: captured.retainedClaims,
    guardPending: captured.guardPending,
    observationsAtomic: false,
    omittedSlots: captured.omittedSlots,
    slots: rows,
  };
}

// Presence, not truthiness: a `null` (or hostile) diagnostic is still an attached diagnostic and
// reports the fixed `unavailable` token. Access is fully contained -- a throwing accessor, a
// hostile `in` trap or any other fault yields the same fixed token, never a second exception.
function formatLogicalDiagnosticSuffix(error) {
  try {
    if (!error || (typeof error !== 'object' && typeof error !== 'function')) return '';
    if (!('logicalAdmissionDetails' in error)) return '';
    const projected = projectLogicalAdmissionDetails(error.logicalAdmissionDetails);
    return `${LOGICAL_DIAGNOSTIC_MARKER}${projected ? JSON.stringify(projected) : LOGICAL_DIAGNOSTIC_UNAVAILABLE}`;
  } catch {
    return `${LOGICAL_DIAGNOSTIC_MARKER}${LOGICAL_DIAGNOSTIC_UNAVAILABLE}`;
  }
}

// A cooperative yield is NOT an admission timeout. `backgroundYieldError`
// (tools/test-broker-context.js) carries `TEST_RESOURCE_ADMISSION_YIELDED` with its OWN details
// `{tenantId, phase, requestId, ageMs, capMs, reason}` -- none of the host-timeout fields the line
// below interpolates -- so the timeout branch rendered `NaN` (a missing `waitedMs`) and `undefined`
// for every field, describing the wrong thing entirely. This branch names the yield and reports only
// the fields the yield error actually carries, so no field the yield does not carry is ever printed.
const COOPERATIVE_YIELD_CODE = 'TEST_RESOURCE_ADMISSION_YIELDED';
function formatYieldFields(details) {
  const fields = [];
  if (Number.isFinite(details.ageMs)) fields.push(`ageMs ${details.ageMs}`);
  if (Number.isFinite(details.capMs)) fields.push(`capMs ${details.capMs}`);
  if (typeof details.reason === 'string' && details.reason) fields.push(`reason ${details.reason}`);
  if (typeof details.phase === 'string' && details.phase) fields.push(`phase ${details.phase}`);
  if (typeof details.tenantId === 'string' && details.tenantId) fields.push(`tenant ${details.tenantId}`);
  return fields.length ? ` (${fields.join(', ')})` : '';
}
function formatAdmissionFailure(label, error) {
  const details = error && error.details;
  if (error && error.code === COOPERATIVE_YIELD_CODE) {
    return `[${label}] cooperative yield: the host was released for a waiting verifier${formatYieldFields(details && typeof details === 'object' ? details : {})}${formatLogicalDiagnosticSuffix(error)}`;
  }
  if (!details) {
    return `[${label}] admission aborted: ${error && error.message}${formatLogicalDiagnosticSuffix(error)}`;
  }
  const waitedS = Math.round(details.waitedMs / 1000);
  const usedCpu = details.usedCpu ?? '?';
  const rows = details.rows ?? '?';
  const tenantRows = details.tenantRows ?? '?';
  // Report the TRUE ceiling. A port-less admission may legitimately exceed the port-slot
  // capacity, so `usedCpu 18/15` named a ceiling the row had already passed. The throw sites stamp
  // `cpuCeiling`/`portCeiling` on the error (init/02.js -> parts/02-ceilings.js#stampCeilings); an
  // error without them (a synthetic one, or a path that never stamped) keeps the older
  // `usedCpu N/<capacity>` form byte-for-byte.
  const cpuCeiling = Number.isSafeInteger(error.cpuCeiling) ? error.cpuCeiling : details.capacity;
  const portCeiling = Number.isSafeInteger(error.portCeiling) ? error.portCeiling : null;
  // Name the interactive reserve beside the ceilings on the SAME clause, in the wait
  // line's form (`cpu 18/20 (ports 15, reserve 4)`). Only a STAMPED error (parts/02-ceilings.js
  // #stampCeilings) carries it, so an unstamped synthetic error keeps the older line byte-for-byte.
  const reserve = Number.isSafeInteger(error.interactiveReserve) ? error.interactiveReserve : null;
  const inner = [portCeiling !== null && portCeiling !== cpuCeiling ? `ports ${portCeiling}` : null, reserve !== null ? `reserve ${reserve}` : null].filter(Boolean).join(', ');
  const ceilingText = inner ? `${cpuCeiling} (${inner})` : `${cpuCeiling}`;
  // The refusal NAMES its reason (`campaign_deadline` for a campaign past its deadline,
  // `host-saturated-ceiling`/`admission-budget` otherwise) -- error.details.reason already
  // carried it, but the line a human reads did not.
  return `[${label}] admission expired after ${waitedS}s: usedCpu ${usedCpu}/${ceilingText}, rows ${rows} (${tenantRows} of this worktree), lock misses ${details.lockMisses}, tenant-cap deferrals ${details.tenantCapDeferrals}, last: ${details.lastWhy}${details.reason ? `, reason ${details.reason}` : ''}`;
}

// ─── Broker bodies extracted from init/02.js ───
// The four bodies below were EXTRACTED from tools/test-slot-broker/init/02.js, which sat at
// its freeze ceiling (file-size-freeze.json entry 1754 = lineCount; 1753 by `wc -l`, the
// file has no final newline). Each extraction kept the prior body and its conditions intact;
// the PID-domain guards were then added in place. HostSlotBroker's methods are thin
// delegates that call these with .call(this, ...) where instance state is needed, and the
// static read-only view calls inspect() directly. No new dependency, no loader edit.

// This observer's own PID domain, read through an injectable reader. A
// reader that throws, or returns a non-string/empty value, is UNKNOWN (null) -- never an
// implicit match, never a guessed scope. Reading it is never destructive; only a fresh
// claim/admission refuses on it (see HostSlotBroker._claimDir / _withAdmissionLock).
function observePidScope(reader) {
  let value;
  try { value = typeof reader === 'function' ? reader() : reader; } catch { return null; }
  return typeof value === 'string' && value.length > 0 ? value : null;
}

// The ONE refusal for "this process cannot prove which PID namespace its
// own numeric PIDs belong to". It carries a TEST_RESOURCE_ADMISSION_* code, so every
// runner's existing isAdmissionError()/formatAdmissionFailure() catch path reports it
// instead of collapsing it into an anonymous crash.
function pidScopeUnknownError() {
  const error = new Error('HostSlotBroker: this process cannot observe its own PID namespace, so no reservation could ever be proven dead; refusing fresh admission');
  error.code = 'TEST_RESOURCE_ADMISSION_PID_SCOPE_UNKNOWN';
  return error;
}

// Two owner records identify the SAME claim iff pid+since match (since is
// stamped fresh on every claim, so this is effectively a claim instant id).
// null === null (both "missing/corrupt") counts as equal.
function ownerRecordsEqual(a, b) {
  // UNREADABLE is never equal to anything (not even itself) -- an
  // unreadable stamp can never satisfy a removal's "still the record we
  // decided on" guard.
  if (a === S.UNREADABLE || b === S.UNREADABLE) return false;
  if (!a && !b) return true;
  if (!a || !b) return false;
  // The PID DOMAIN is part of the identity -- a record from another
  // namespace that happens to name the same numeric PID is never the same claim, so a
  // removal's "still the record we decided on" guard can never be satisfied by it.
  // Compared exactly (so two unscoped legacy rows still compare equal to each other,
  // which is what keeps the non-Linux legacy path unchanged); never a probe of any kind.
  return a.pidScope === b.pidScope
    && a.pid === b.pid && a.since === b.since && a.delegationNonce === b.delegationNonce && a.requestId === b.requestId;
}

// Every refusal branch of _verifiedRemove/releasePortBlocks names itself on fd 2,
// so a refused release that used to collapse into the launcher's bare
// `{ok:false,retryable:true}` receipt is attributable from the gate log. ONE line per
// (reason, path) per process -- the same dedupe discipline _warnUnreadableOnce uses -- so a
// refusal retried on every admission poll cannot flood the log, and the FIRST occurrence is
// still what a reader sees.
const RELEASE_REFUSAL_LOGGED = new Set();
// The identity fields ownerRecordsEqual compares, in a fixed order. NAMES ONLY are ever
// printed: a mismatch line must say WHICH identity differs without writing a record (or a
// pid) into the shared log.
const OWNER_IDENTITY_FIELDS = Object.freeze(['pidScope', 'pid', 'since', 'delegationNonce', 'requestId']);
function ownerRecordsDifferingFields(a, b) {
  const left = a && typeof a === 'object' ? a : null;
  const right = b && typeof b === 'object' ? b : null;
  return OWNER_IDENTITY_FIELDS.filter((field) => (left ? left[field] : undefined) !== (right ? right[field] : undefined));
}
// Write the ONE `[slot-broker] release refused reason=<branch>` line for a refusal, then
// return false so a branch reads `return releaseRefused(...)`. The diagnostic is wrapped: a
// log write must never turn a refusal into a throw.
function releaseRefused(reason, dirPath, current, expected) {
  try {
    const key = `${reason}\u0000${dirPath}`;
    if (!RELEASE_REFUSAL_LOGGED.has(key)) {
      RELEASE_REFUSAL_LOGGED.add(key);
      let detail = '';
      if (reason === 'record-mismatch') {
        if (current === S.UNREADABLE || expected === S.UNREADABLE) detail = ' fields=unreadable';
        else {
          const fields = ownerRecordsDifferingFields(current, expected);
          detail = ` fields=${fields.length ? fields.join(',') : 'none'}${current ? '' : ' observed=absent'}`;
        }
      }
      process.stderr.write(`[slot-broker] release refused reason=${reason}${detail} path=${dirPath}\n`);
    }
  } catch {
    /* REPORT: the refusal line is diagnostic -- it must never change the refusal it reports */
  }
  return false;
}
// Test seam: the refusal log is process-lifetime by design, so a test that provokes the same
// (reason, path) twice resets it between cases instead of depending on case order.
function __resetReleaseRefusalLog() { RELEASE_REFUSAL_LOGGED.clear(); }

// A slot/token dir whose owner is dead, stale, or whose owner.json is missing/corrupt is
// reapable. Verified-remove (above) is what
// actually protects against removing a dir that changed between this decision and the rmSync.
// Three outcomes, not two.
//  - UNREADABLE  -> never reaped (we cannot tell a dead owner from a live one whose stamp we
//                   merely failed to read); logged once.
//  - null/absent -> nothing to remove and no record to verify against, so the reap path does
//                   NOT call _verifiedRemove (which requires a non-null expected record). An
//                   empty slot dir stays claimable anyway: _claimDir's renameSync succeeds
//                   onto an EMPTY directory.
//  - a record    -> reapable iff its owner is dead or the stamp is stale.
//
// This is the ONE classifier -- the read-only `reapable`
// view and the mutating `reap` both go through it, so they can never
// disagree. It returns a verdict instead of removing:
//   { state: 'REAPABLE' | 'LIVE' | 'UNKNOWN' | 'FREE' | 'UNREADABLE', reason,
//     data? }  -- `data` is the owner record the verdict was reached from
//                 (absent only for UNREADABLE/FREE, which have no record);
//                 _reapIfDead/reap hand it to _verifiedRemove, and the
//                 read-only view reports its pid/since.
function reapability(dirPath) {
  const data = this._readOwner(path.join(dirPath, 'owner.json'));
  if (data === S.UNREADABLE) return { state: 'UNREADABLE', reason: 'stamp-unreadable' };
  if (!data) return { state: 'FREE', reason: 'no-owner' };
  // The recorded DOMAIN is decided BEFORE any PID, registry or age
  // observation. A row whose scope is not provably this observer's own (foreign, Linux
  // legacy, malformed, or an unknown observer scope) is UNKNOWN and is never probed or
  // removed -- ESRCH read in another namespace is not evidence that the record is dead.
  // Non-Linux legacy rows stay comparable: the platform string IS the whole domain there,
  // so a pre-scope stamp keeps its old meaning on macOS/Windows.
  if (!S.samePidScope(this.currentPidScope, data.pidScope)) return { state: 'UNKNOWN', reason: 'pid-scope-unknown', data };
  const isAdmission = path.basename(dirPath) === '.admission';
  let ownerDead = !this._isAlive(data.pid);
  if (!ownerDead) {
    // A live registered owner may itself be using the reservation. Age alone
    // cannot authorize stealing its physical slot or exclusive token.
    if (!this._isStale(data)) return { state: 'LIVE', reason: isAdmission ? 'admission-lock' : 'owner-alive', data };
    if (!isAdmission && data.processRegistry != null
      && S.registryOwnerState(data.processRegistry, { fsImpl: this.fs, startOf: this.startOf, ownerPid: data.pid }) !== 'DEAD') {
      return { state: 'LIVE', reason: 'owner-alive-unproven', data };
    }
    // The pid is alive but its start time does NOT match the recorded
    // owner -- this is a reused pid, so the recorded owner is gone.
    ownerDead = !isAdmission && data.processRegistry != null;
  }
  // The admission mutex is a short transaction lock, never a child lease: it
  // is classified from its own owner stamp alone, never by a descendant walk
  // (and never by registryOwnerState, which a lock's owner may not have).
  if (isAdmission) return { state: 'REAPABLE', reason: ownerDead ? 'owner-dead' : 'admission-stale', data };
  const descendants = S.descendantState(data.processRegistry,
    { fsImpl: this.fs, kill: this.kill, ownerPid: data.pid, ownerDead, startOf: this.startOf });
  // A holder whose owner launcher is PROVEN dead
  // (ownerDead above) and whose stamp is past maxLeaseAgeMs has outlived its own
  // tier budget with no supervisor -- every tier file timeout is <= 900 s
  // (tools/wait-for.js:47) while maxLeaseAgeMs is 2 h, and the child's own
  // parent-death watchdog is an event-loop timer that cannot fire while the loop
  // is blocked. By the repo's rules that is a FAILURE, not a running test. The
  // Invariant: "a dead owner can still have surviving detached
  // descendants running a real test" still holds INSIDE the deadline and ends at
  // it. Classification only: reap terminates the recorded groups before removal.
  if (descendants === 'LIVE' && ownerDead && this._isStale(data)) {
    return { state: 'REAPABLE', reason: 'orphan-past-deadline', data };
  }
  if (descendants === 'LIVE') return { state: 'LIVE', reason: 'live-descendant', data };
  if (descendants === 'UNKNOWN') return { state: 'UNKNOWN', reason: 'descendant-unknown', data };
  // 'DEAD' | 'LEGACY': no live descendant is attributable to the gone owner.
  return { state: 'REAPABLE', reason: 'owner-dead', data };
}

// One recorded descendant group probed by start-time identity. The
// group id is the recorded pgid when there is one (a detached leader's own
// group), else the bare pid -- never a value we did not read off the row.
function signalOrphanTarget(target, signal) {
  const pid = Number.isInteger(target.pgid) && target.pgid > 1 ? -target.pgid : target.pid;
  try { this.kill(pid, signal); } catch { /* expected: the group is already gone */ }
}

function liveOrphanTargets(broker, data) {
  return processRegistry.liveDescendants(data.processRegistry,
    { fsImpl: broker.fs, kill: broker.kill, ownerPid: data.pid, startOf: broker.startOf });
}

// The ONLY removal path that signals. For an
// orphan-past-deadline holder it SIGTERMs every identity-checked recorded group,
// waits the broker's cancelGraceMs on the existing timer seam (`_sleep`), SIGKILLs
// the survivors that are still identity-LIVE, then verified-removes the slot dir
// ONLY once every group is gone. A holder that re-classified away from
// orphan-past-deadline (or a group that survived SIGKILL) is left untouched.
async function reapOrphanPastDeadline(dirPath) {
  // Single-flight: a dir already being reaped is never signalled
  // a second time. The second caller returns immediately rather than racing the
  // first -- that is what makes concurrent waiters safe.
  if (ORPHAN_REAP_IN_FLIGHT.has(dirPath)) return false;
  ORPHAN_REAP_IN_FLIGHT.add(dirPath);
  try {
    const verdict = this._reapability(dirPath);
    if (verdict.state !== 'REAPABLE' || verdict.reason !== 'orphan-past-deadline') return false;
    const data = verdict.data;
    const groups = liveOrphanTargets(this, data).map((target) => (target.pgid ?? target.pid));
    for (const target of liveOrphanTargets(this, data)) signalOrphanTarget.call(this, target, 'SIGTERM');
    await this._sleep(ORPHAN_CANCEL_GRACE_MS);
    for (const target of liveOrphanTargets(this, data)) signalOrphanTarget.call(this, target, 'SIGKILL');
    if (liveOrphanTargets(this, data).length > 0) return false; // a group outlived SIGKILL: leave the dir for a later attempt
    if (!this._verifiedRemove(dirPath, data)) return false;
    // One line per reaped orphan, on stderr like every other broker
    // diagnostic. The CLI's own summary line is unchanged.
    process.stderr.write(`[test-slot-broker] reaped orphan-past-deadline slot=${path.basename(dirPath)} owner=${data.pid} groups=${groups.join(',')}\n`);
    return true;
  } finally {
    ORPHAN_REAP_IN_FLIGHT.delete(dirPath);
  }
}

// The AUTOMATIC trigger, called from the admission wait
// loop at its existing warn cadence (init/02.js:1668-1690) -- the one point on
// the admission path that already pays for holder classification, at WAIT_WARN_MS
// (5 s) then every WAIT_REPEAT_MS (30 s), far inside the 2 h orphan deadline.
// Only a holder that classifies REAPABLE/orphan-past-deadline is touched;
// reapability() requires a PROVEN-dead owner before that classification exists,
// so a live owner is never a candidate. Awaited by the caller (this loop is
// already async) so the next poll sees the freed slot and the reap order is
// deterministic; single-flight makes a second concurrent waiter a no-op.
async function reapOrphansOnWaitPath() {
  const reaped = [];
  for (const record of this._reapable()) {
    if (record.reapability !== 'REAPABLE' || record.reason !== 'orphan-past-deadline') continue;
    if (await reapOrphanPastDeadline.call(this, path.join(this.dir, String(record.slot)))) reaped.push(record.slot);
  }
  return reaped;
}

// The one reap loop the static/CLI surface uses. Every non-orphan
// holder keeps the synchronous dead-owner path (_reapIfDead); an
// orphan-past-deadline holder goes through the SIGTERM->grace->SIGKILL step
// above, so the whole loop is async.
async function reap(dir) {
  const reaped = [];
  const skipped = [];
  for (const record of this._reapable()) {
    if (record.reapability !== 'REAPABLE') {
      skipped.push({ slot: record.slot, reapability: record.reapability, reason: record.reason });
      continue;
    }
    const dirPath = path.join(dir, String(record.slot));
    const removed = record.reason === 'orphan-past-deadline'
      ? await reapOrphanPastDeadline.call(this, dirPath)
      : this._reapIfDead(dirPath);
    if (removed) reaped.push({ slot: record.slot, pid: record.pid });
    else skipped.push({ slot: record.slot, reapability: record.reapability, reason: 'not-removed' });
  }
  return { reaped, skipped };
}

// The wait line's holder list. It REPLACES the old
// pid-only `_listHolders()`: a holder whose recorded pid is not alive is
// annotated `pid=N(dead)`, and the count of them is returned so the caller
// can point at `reap`. Cheaply -- ONE kill(pid, 0) probe per holder, no
// registry walk and no per-child start-time spawn -- so the throttled wait
// line (WAIT_WARN_MS, then WAIT_REPEAT_MS) can afford it.
// Returns { holders: '<list>', dead: <n> }.
function listHoldersDetailed() {
  let entries = [];
  try {
    entries = this.fs.readdirSync(this.dir);
  } catch {
    return { holders: '', dead: 0 };
  }
  const holders = [];
  let dead = 0;
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue; // skip tokens/ and any stray .claim-* staging dir
    const data = this._readOwner(path.join(this.dir, entry, 'owner.json'));
    if (data === S.UNREADABLE) { holders.push('pid=?'); continue; }
    if (!data) continue;
    // An uncomparable row says UNKNOWN -- never "(dead)", and it is never
    // probed. A namespace-local ESRCH must not push an operator toward reaping a live
    // reservation that belongs to another domain.
    if (!S.samePidScope(this.currentPidScope, data.pidScope)) { holders.push(`pid=${data.pid}(unknown)`); continue; }
    const alive = this._isAlive(data.pid);
    if (!alive) dead += 1;
    holders.push(alive ? `pid=${data.pid}` : `pid=${data.pid}(dead)`);
  }
  return { holders: holders.join(', '), dead };
}

// Read-only: every NUMBERED slot dir under `dir` (never tokens/ or a stray
// .claim-* staging dir), with liveness determined by signalling the
// recorded owner pid. Uses the real fs/process (not an instance's injected
// doubles) -- a static, out-of-process view.
//
// The row reports the recorded pidScope, and `alive` is only a claim for a
// row this observer can compare against: an uncomparable row is alive: null ("unknown"),
// never false ("dead"). No probe is issued for one, and no /proc is read off Linux (the
// default reader is the context module's, which returns `platform:<platform>` there).
function inspect(dir, { pidScope: scopeReader = S.pidScope } = {}) {
  const currentScope = observePidScope(scopeReader);
  const results = [];
  let entries = [];
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return results;
  }
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    const slotDir = path.join(dir, entry);
    let stat;
    try {
      stat = fs.statSync(slotDir);
    } catch {
      continue;
    }
    if (!stat.isDirectory()) continue;
    let data = null;
    try {
      // The read-only view reads the same physical wire as the classifier, so it
      // decodes the 'owner' kind here too; a flat legacy record still reads as itself, while
      // an unsupported/malformed envelope stays "no record" (unknown holder), never a live
      // owner manufactured from an unreadable stamp.
      data = S.decodeBrokerRecord(JSON.parse(fs.readFileSync(path.join(slotDir, 'owner.json'), 'utf8')), 'owner');
    } catch {
      data = null;
    }
    if (data && !isValidPid(data.pid)) data = null;
    const comparable = !!data && S.samePidScope(currentScope, data.pidScope);
    results.push({
      slot: Number(entry),
      pid: data ? data.pid : null,
      ppid: data ? data.ppid ?? null : null,
      worktree: data ? data.worktree ?? null : null,
      phase: data ? data.phase ?? null : null,
      since: data ? data.since ?? null : null,
      tenantId: data ? data.tenantId ?? null : null,
      runId: data ? data.runId ?? null : null,
      requestId: data ? data.requestId ?? null : null,
      resource: data?.resource || null,
      pidScope: data ? data.pidScope ?? null : null,
      alive: data ? (comparable ? isAliveWith(process.kill, data.pid) : null) : false,
    });
  }
  return results;
}

// ─── Host-wide port-block registry (port-bearing slot exclusivity) ───
//
// Slot n's port block [30000+64n, 30000+64n+63] used to be exclusive only
// INSIDE the broker dir -- and the broker dir follows the environment
// (CTM_TEST_BROKER_DIR -> CTM_TEST_HOST_TMPDIR -> os.tmpdir()). Two gates with
// different broker dirs therefore both granted slot n, and two concurrent test
// files were handed the same ports; the second CTM server then answered the
// first run's readiness probe ("server-fixture readiness identity mismatch").
//
// A port-bearing claim now ALSO claims block n in ONE host-wide registry dir
// derived from the OS alone, through the broker's same atomic claim /
// verified-remove / reap protocol. `--slot-dir` worlds keep the co-located
// default (their dirs are already private and hermetic).
function hostPortBlockDir() {
  if (process.platform === 'win32') return path.join(os.tmpdir(), `ctm-memda-test-port-blocks-${os.userInfo().username}`);
  return path.join('/tmp', `ctm-memda-test-port-blocks-${process.getuid()}`);
}

// The registry must be a private directory this user owns -- a symlink, or a
// dir owned by someone else, planted at that path would make every block it
// "holds" meaningless. Created 0700 and verified before EVERY port-bearing scan
// (one mkdir + one lstat), not once per broker: a temp cleaner may remove the
// empty registry while a long-lived broker runs, and _claimDir would otherwise
// recreate it with a default mode and no ownership check. Only a real fs exposes
// lstatSync; an injected double without it is left to the co-located default.
function ensurePortBlockRegistry(broker) {
  const dir = broker.portBlockDir;
  broker.fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = broker.fs.lstatSync(dir);
  const uid = typeof process.getuid === 'function' ? process.getuid() : null;
  const isDirectory = typeof stat?.isDirectory === 'function' ? stat.isDirectory() : false;
  const isSymlink = typeof stat?.isSymbolicLink === 'function' ? stat.isSymbolicLink() : false;
  const ownedByUs = uid === null || typeof stat?.uid !== 'number' || stat.uid === uid;
  if (!isDirectory || isSymlink || !ownedByUs) {
    throw new Error(`HostSlotBroker: port-block registry ${dir} is not a private directory owned by this user`);
  }
}

// The port-aware slot scan. Same candidate order as _scanForSlot, but a
// port-bearing candidate is granted only when its port block is ALSO claimed in
// the host registry; a refused block rolls the slot claim back and the scan
// moves on to the next candidate (_claimDir already reaped a DEAD block owner
// on the way, which is what makes the next poll succeed). A port-less request
// ({ ports: false }) claims no block at all. Returns null when nothing fits.
function scanForPortSlot(ownerSnapshot, startIdx, capacity, ports) {
  if (ports && typeof this.fs.lstatSync === 'function') ensurePortBlockRegistry(this);
  for (let i = 0; i < capacity; i += 1) {
    const n = (startIdx + i) % capacity;
    const record = this._claimDir(this._slotPath(n), ownerSnapshot);
    if (!record) continue;
    if (!ports) return { slot: n, record };
    const blockPath = path.join(this.portBlockDir, String(n));
    const portBlock = this._claimDir(blockPath, ownerSnapshot);
    if (portBlock) return { slot: n, record, portBlock };
    // _claimDir reaps a DEAD block owner on its own failed rename, but a
    // STALE-but-ALIVE one never reaches that path (its occupancy read refuses
    // first), and the periodic reap sweep only walks this.dir's numbered entries
    // -- so a stale block would be unreclaimable forever without this one
    // bounded reap per refused candidate. A later poll then finds it free.
    this._reapIfDead(blockPath);
    this._verifiedRemove(this._slotPath(n), record);
  }
  return null;
}

// A port block is bound to the claim record that wrote it: whenever a numbered
// SLOT dir is verified-removed -- release or reap, this broker's own directory --
// its block is removed with the VERY SAME record if the block is still that
// claim's. Without this, a removal of the slot dir (a direct one, or a reap the
// periodic sweep performed) would leave a live-pid block behind that nothing but
// lease age could ever reclaim. Best effort: a block left by a partial removal
// is still reachable by the refused claim's own reap (see scanForPortSlot).
//
// "the very same record" is the same CLAIM, not the same object. A claim's slot dir and
// its port-block dir are written by two separate _claimDir calls from ONE owner snapshot
// (scanForPortSlot), so they share pid/pidScope/delegationNonce/requestId but NOT `since` -- the
// two stamps land on different milliseconds under load. Comparing the BLOCK against the SLOT's
// record therefore refused on `fields=since` and left the block behind (caught by the
// instrumentation in tests-integration/test-slot-broker.test.js). Identity is compared here, and
// the removal then verifies against the block's OWN record, so `_verifiedRemove`'s guard is
// satisfied and a block owned by any OTHER claim is still never touched.
function releaseBoundPortBlock(dirPath, expectedRecord) {
  if (!expectedRecord) return;
  const slot = path.basename(dirPath);
  if (!/^\d+$/.test(slot) || dirPath !== this._slotPath(Number(slot))) return;
  const blockPath = path.join(this.portBlockDir, slot);
  if (blockPath === dirPath) return;
  const current = this._readOwner(path.join(blockPath, 'owner.json'));
  if (!sameClaimIdentity(current, expectedRecord)) return;
  this._verifiedRemove(blockPath, current);
}

// The identity TWO on-disk stamps of ONE claim share. A claim's slot dir and port-block
// dir come from the same owner snapshot, so they agree on every identity field EXCEPT the claim
// instant (`since`) -- see releaseBoundPortBlock. UNREADABLE/absent is never the same claim.
function sameClaimIdentity(a, b) {
  if (a === S.UNREADABLE || b === S.UNREADABLE) return false;
  if (!a || !b) return false;
  return a.pidScope === b.pidScope && a.pid === b.pid && a.delegationNonce === b.delegationNonce && a.requestId === b.requestId;
}

// Give back every held port block whose SLOT dir is already gone -- a block is
// never released while the slot it belongs to is still claimed. A block that
// could not be removed stays in `remainingBlocks` and is retried by the next
// release(), exactly like a slot. Returns true when the registry holds nothing.
function releasePortBlocks(remainingBlocks, remainingSlots) {
  for (const [slot, record] of [...remainingBlocks]) {
    if (remainingSlots.has(slot)) continue;
    const blockPath = path.join(this.portBlockDir, String(slot));
    const current = this._readOwner(path.join(blockPath, 'owner.json'));
    const removed = current === null
      ? (claimDirectoryIsAbsent(this.fs, blockPath) || releaseRefused('block-half-written', blockPath))
      : this._verifiedRemove(blockPath, record);
    if (removed) remainingBlocks.delete(slot);
  }
  return remainingBlocks.size === 0;
}

// Best-effort sweep of leftover `.claim-*` (a staging
// dir whose owning process died between mkdtemp and rename) and `.dead-*`
// (a tombstone whose owning process died between the rename-aside and its
// own rmSync) entries older than 60s. Called from _claimDir, alongside
// ensuring the parent dir exists -- never allowed to fail a claim attempt.
// Age alone never proves an entry is an abandoned EMPTY container, so
// this attempts only a NON-recursive rmdir. A populated entry (a lease
// mid-restore), a malformed one, a symlink, or a contended/unreadable one is
// retained for owner-aware cleanup rather than having its payload unlinked.
//
// Staging containers are no longer unique per operation, so a
// `.claim-<pid>` / `.dead-<pid>` entry can now name a LIVE process. Those two
// shapes are skipped outright while their pid is alive; every other name
// -- the legacy `.claim-XXXXXX`, and the mkdtemp fallback
// `.claim-<pid>-XXXXXX`, which is byte-identical to what an older tree's
// _verifiedRemove already wrote -- keeps the age-only rule it always had.
function sweepStaleStaging(parent) {
  let entries;
  try {
    entries = this.fs.readdirSync(parent);
  } catch {
    return;
  }
  const cutoff = this.now() - 60_000;
  for (const entry of entries) {
    if (!entry.startsWith('.claim-') && !entry.startsWith('.dead-')) continue;
    const pidMatch = /^\.(?:claim|dead)-(\d+)$/.exec(entry);
    if (pidMatch && this._isAlive(Number(pidMatch[1]))) continue;
    const full = path.join(parent, entry);
    let stat;
    try {
      stat = this.fs.statSync(full);
    } catch {
      continue;
    }
    if (stat.mtimeMs > cutoff) continue;
    try {
      this.fs.rmdirSync(full);
    } catch {
      /* absence/contention/nonempty/unreadable observation never authorizes
         recursive payload cleanup */
    }
  }
}

// ─── The deflake RECEIPT-CAMPAIGN ticket ───
// WHY. `tools/deflake.sh <file> N` runs the same file N times to earn a whole-file receipt.
// Until now each of the N runs took a FRESH host-slot request, and a request is bounded by
// admissionTimeoutMs (120 s, init/02.js:69). On a host kept full by landing gates the request
// expired before admission, deflake.sh recorded the run INCONCLUSIVE, and a quarantine hold
// that needs the receipt starved forever (15 campaigns, 14:15Z-19:46Z 2026-12-08). A campaign
// therefore holds ONE durable ticket, shared by all N runs: ONE queue row, ONE ticket, keeping
// its position across runs.
// WHAT. The row is an ordinary REQUESTED row plus additive fields (`kind`, `campaignId`,
// `deadlineAt`, `registeredAt`); it reuses the ONE admission queue, ticket counter and pure
// selection policy -- no second queue. Its wait is bounded by the CAMPAIGN deadline, never by
// the 120 s per-request budget (only probes, gate rows and plain runs keep that budget), and
// once its ticket has waited past the aging bound it is treated as protected in TICKET order.
// BOUNDED: at most ONE campaign per host is aged-protected at a time (oldest ticket wins), so
// gates are never starved in their turn, and an aged campaign never preempts a held slot -- it
// only joins the queue at the position its ticket already had.
// WHERE. Here, not init/02.js, which is under a file-size freeze with ~2 lines of headroom; the
// broker keeps thin call sites only. Same module, same `S`, no new dependency.
const CAMPAIGN_KIND = 'receipt-campaign';
// The `role` an AGED campaign row joins. Landing rows are the existing "protected layer" the
// pure policy admits first (tools/test-admission-policy.js#admitByRole); a campaign uses the
// layer rather than re-implementing it, and a NON-aged campaign keeps role null so it never
// blocks a session or a gate.
const CAMPAIGN_ROLE = 'receipt-campaign';

// The broker's campaign descriptor, or null. Accepts only a well-formed one: a campaign with no
// id or no finite deadline would be an unbounded wait, which is the defect this fixes.
function normalizeCampaign(campaign) {
  if (!campaign || typeof campaign !== 'object' || Array.isArray(campaign)) return null;
  if (typeof campaign.id !== 'string' || campaign.id.length === 0) return null;
  if (!Number.isFinite(campaign.deadlineAt)) return null;
  const ownerPid = Number.isInteger(campaign.ownerPid) && campaign.ownerPid > 0 ? campaign.ownerPid : null;
  return { id: campaign.id, deadlineAt: campaign.deadlineAt, ownerPid };
}

// The process-env SOURCE of a deflake receipt campaign, read FIELD BY FIELD so an explicit
// caller can override ONE field and inherit the rest (tools/with-test-slots.js reads it exactly this
// way, its flags winning one at a time). The key names are the ones tools/deflake.sh exports.
const CAMPAIGN_ENV_ID = 'CTM_DEFLAKE_CAMPAIGN_ID';
const CAMPAIGN_ENV_DEADLINE_AT = 'CTM_DEFLAKE_CAMPAIGN_DEADLINE_AT';
const CAMPAIGN_ENV_PID = 'CTM_DEFLAKE_CAMPAIGN_PID';
function campaignEnvFields(env) {
  const source = env && typeof env === 'object' ? env : {};
  return {
    id: source[CAMPAIGN_ENV_ID],
    deadlineAt: Number(source[CAMPAIGN_ENV_DEADLINE_AT]),
    ownerPid: Number(source[CAMPAIGN_ENV_PID]),
  };
}

// The broker's OWN fallback for an acquire whose owner carries no explicit campaign. tools/deflake.sh
// exports the campaign identity once, before its run loop, so EVERY descendant -- including a runner
// that builds its own broker owner and never resolves a context, like the CTM suite runner
// (packages/ctm/bin/run-test-suite.js -> tools/test-runner-adapter/) -- inherits the SAME ticket and
// deadline instead of taking a fresh request that expires on the 120 s admission budget. The
// well-formedness rule is the same the explicit path uses: a non-empty id AND a finite deadline, or
// the campaign is refused WHOLE (an unbounded wait is the defect being fixed). Returns the
// normalizeCampaign() shape, or null for every non-campaign process.
function campaignFromEnv(env) {
  const { id, deadlineAt, ownerPid } = campaignEnvFields(env);
  if (typeof id !== 'string' || id.length === 0 || !Number.isFinite(deadlineAt)) return null;
  return { id, deadlineAt, ownerPid: Number.isInteger(ownerPid) && ownerPid > 0 ? ownerPid : null };
}

// The campaign ticket's STABLE row identity. Every run of one campaign resolves to the same
// `campaign:<id>`, so run 2 re-registers run 1's row instead of taking a new ticket; every
// other caller keeps the random per-acquire id it has today.
function campaignRequestId(broker) {
  return broker.campaign ? `campaign:${broker.campaign.id}` : crypto.randomUUID();
}

// The additive row fields a NEW campaign ticket carries; `{}` for every other row (so the two
// row literals in init/02.js spread it unconditionally). `registeredAt` fixes the AGING ORIGIN
// at the first run (the row survives, so later runs must not refresh it), and `pid` is the
// CAMPAIGN OWNER -- the deflake shell, alive for all N runs -- not the per-run child, so the
// row is retained between runs by the existing _requestAlive rule.
function campaignRowFields(broker, now) {
  if (!broker.campaign) return {};
  return {
    kind: CAMPAIGN_KIND,
    campaignId: broker.campaign.id,
    deadlineAt: broker.campaign.deadlineAt,
    registeredAt: now,
    ...(broker.campaign.ownerPid ? { pid: broker.campaign.ownerPid } : {}),
  };
}

// Is this a REQUESTED campaign ticket that has waited past the aging bound -- the broker's
// EXISTING admissionHardCeilingMs (30 min by default, injected small in tests) -- and is still
// inside its deadline? A ticket past its deadline is NOT aged; it is refused (see
// admissionExpired).
function campaignAged(broker, item, now) {
  if (!item || item.kind !== CAMPAIGN_KIND || item.state !== 'REQUESTED') return false;
  if (!Number.isFinite(item.registeredAt) || !Number.isFinite(item.deadlineAt)) return false;
  if (now >= item.deadlineAt) return false;
  return (now - item.registeredAt) >= broker.admissionHardCeilingMs;
}

// Keep campaign protection current, immediately before selection. At most ONE aged campaign per
// host joins the protected landing layer: the oldest TICKET among the aged ones. Every other
// campaign row is reset to an ordinary unprotected session row, so a second campaign waits its
// turn and a gate is never starved behind a fleet of campaigns. RUNNING campaign rows
// are reset too -- they are not selectable, and leaving `protected`/`role` on them would let a
// stale flag count as a landing row in the policy's `landingWaiting` scan.
function stampCampaignProtection(broker, queue, now) {
  const rows = queue.requests.filter((item) => item.kind === CAMPAIGN_KIND);
  if (rows.length === 0) return;
  const aged = rows.filter((item) => campaignAged(broker, item, now)).sort((a, b) => a.ticket - b.ticket);
  const chosenTicket = aged.length > 0 ? aged[0].ticket : null;
  for (const item of rows) {
    const isChosen = item.ticket === chosenTicket;
    item.protected = isChosen;
    item.role = isChosen ? CAMPAIGN_ROLE : null;
  }
}

// A campaign ticket granted by an EARLIER run is still RUNNING on disk, with no physical claim
// between runs; flip it back to REQUESTED so this run reuses the SAME ticket. Run before the
// retention sweep in both entry points (the sweep keeps a RUNNING row only while a claim names
// it, so reactivating first is what preserves the ticket). A row a LIVE holder still claims is
// in `liveRequestIds` and is left alone.
function reactivateCampaignRows(queue, liveRequestIds) {
  for (const item of queue.requests) {
    if (item.kind === CAMPAIGN_KIND && item.state === 'RUNNING' && !liveRequestIds.has(item.id)) item.state = 'REQUESTED';
  }
}

// The per-request wait bound. A campaign is bounded by its DEADLINE (which does NOT restart on
// an idle-gated poll); every other request keeps the 120 s admission budget exactly as before.
// `started` is the restarted admission clock and is deliberately ignored for a
// campaign -- the deadline is the wall clock the campaign was admitted under.
function admissionExpired(broker, started) {
  if (broker.campaign) return broker.now() >= broker.campaign.deadlineAt;
  return broker.now() - started >= broker.admissionTimeoutMs;
}
// The `reason` the deadline refusal is recorded with: named in the broker's failure
// line by formatAdmissionFailure, and in error.details.reason.
function admissionExpiredReason(broker) {
  return broker.campaign ? 'campaign_deadline' : 'admission-budget';
}
// The refusal message. Non-campaign text is byte-identical to the earlier literal.
function admissionExpiredMessage(broker, exclusive) {
  if (broker.campaign) return `HostSlotBroker: receipt campaign ${broker.campaign.id} exceeded its deadline before a host slot was free`;
  // Name the true ceilings beside the generic word "capacity" -- a port-less admission may sit
  // past the port-slot capacity (15) and still be admissible, so the bare word was misleading. Only
  // the non-campaign text changes; the campaign refusal above is byte-identical.
  const cpuCeiling = ceilings.cpuCeilingFor(broker);
  const portCeiling = Number.isSafeInteger(broker && broker.capacity) ? broker.capacity : cpuCeiling;
  // The interactive reserve is part of the truthful ceiling report, so the refusal names
  // it beside the two ceilings (the campaign refusal above stays byte-identical).
  const reserve = ceilings.interactiveReserveSlots(cpuCeiling);
  return `HostSlotBroker: admission exceeded ${broker.admissionTimeoutMs}ms waiting for CPU, memory, or ${exclusive || 'capacity'} (cpu ceiling ${cpuCeiling}, ports ${portCeiling}, reserve ${reserve})`;
}

// The waiting-line fragment naming a campaign: id, ticket position among the
// WAITING rows, aged yes/no, and the deadline still to run. '' for an ordinary session, so the
// existing wait line is unchanged for every non-campaign caller.
function campaignWaitNote(broker) {
  if (!broker.campaign) return '';
  let queue = null;
  try { queue = S.readQueue(broker.dir, broker.fs); } catch { queue = null; }
  const waiting = queue ? queue.requests.filter((item) => item.state === 'REQUESTED').sort((a, b) => a.ticket - b.ticket) : [];
  const mine = waiting.find((item) => item.id === `campaign:${broker.campaign.id}`);
  const position = mine ? waiting.indexOf(mine) + 1 : 0;
  const aged = mine ? campaignAged(broker, mine, broker.now()) : false;
  const remainingS = Math.max(0, Math.round((broker.campaign.deadlineAt - broker.now()) / 1000));
  return `; receipt campaign ${broker.campaign.id} (position ${position}/${waiting.length}, aged ${aged ? 'yes' : 'no'}, deadline in ${remainingS}s)`;
}

exports.CAMPAIGN_KIND = CAMPAIGN_KIND;
exports.CAMPAIGN_ROLE = CAMPAIGN_ROLE;
exports.normalizeCampaign = normalizeCampaign;
exports.campaignEnvFields = campaignEnvFields;
exports.campaignFromEnv = campaignFromEnv;
exports.campaignRequestId = campaignRequestId;
exports.campaignRowFields = campaignRowFields;
exports.campaignAged = campaignAged;
exports.stampCampaignProtection = stampCampaignProtection;
exports.reactivateCampaignRows = reactivateCampaignRows;
exports.admissionExpired = admissionExpired;
exports.admissionExpiredReason = admissionExpiredReason;
exports.admissionExpiredMessage = admissionExpiredMessage;
// The two cpu ceilings + the interactive reserve, re-exported so init/02.js reaches them
// through the `projectObserved` binding it already holds (no new require edge, no loader edit).
// The reserve's broker-side helpers ride beside them.
exports.interactiveReserveSlots = ceilings.interactiveReserveSlots;
exports.isInteractive = ceilings.isInteractive;
exports.admissionCeiling = ceilings.admissionCeiling;
exports.armedReserve = ceilings.armedReserve; // The reserve ARMED for one attempt -- 0 outside the C - R band.
exports.interactiveHeldCpu = ceilings.interactiveHeldCpu;
exports.interactiveSelfWilling = ceilings.interactiveSelfWilling;
exports.cpuCeilingFor = ceilings.cpuCeilingFor;
exports.stampCeilings = ceilings.stampCeilings;
// The progress-wait classifier and its family-lease read, re-exported through this part
// so init/02.js reaches them on the `projectObserved` object it already holds.
exports.familyHoldsLease = progressWait.familyHoldsLease;
exports.isProgressWait = progressWait.isProgressWait;
exports.campaignWaitNote = campaignWaitNote;
exports.sleepSync = sleepSync;
exports.makeAbortError = makeAbortError;
exports.claimDirectoryIsAbsent = claimDirectoryIsAbsent;
exports.worktreeRootOf = worktreeRootOf;
exports.resolveExclusiveToken = resolveExclusiveToken;
exports.isValidPid = isValidPid;
exports.isAliveWith = isAliveWith;
exports.isAdmissionError = isAdmissionError;
exports.isObservedCounter = isObservedCounter;
exports.captureLogicalAdmissionDetails = captureLogicalAdmissionDetails;
exports.projectObservedSlotRow = projectObservedSlotRow;
exports.projectObservedSlotRows = projectObservedSlotRows;
exports.projectLogicalAdmissionDetails = projectLogicalAdmissionDetails;
exports.formatLogicalDiagnosticSuffix = formatLogicalDiagnosticSuffix;
exports.formatAdmissionFailure = formatAdmissionFailure;
exports.observePidScope = observePidScope;
exports.pidScopeUnknownError = pidScopeUnknownError;
exports.ownerRecordsEqual = ownerRecordsEqual;
exports.ownerRecordsDifferingFields = ownerRecordsDifferingFields;
exports.releaseRefused = releaseRefused;
exports.__resetReleaseRefusalLog = __resetReleaseRefusalLog;
exports.reapability = reapability;
exports.reap = reap;
exports.reapOrphanPastDeadline = reapOrphanPastDeadline;
exports.reapOrphansOnWaitPath = reapOrphansOnWaitPath;
exports.ORPHAN_CANCEL_GRACE_MS = ORPHAN_CANCEL_GRACE_MS;
exports.hostPortBlockDir = hostPortBlockDir;
exports.ensurePortBlockRegistry = ensurePortBlockRegistry;
exports.scanForPortSlot = scanForPortSlot;
exports.releasePortBlocks = releasePortBlocks;
exports.releaseBoundPortBlock = releaseBoundPortBlock;
exports.sameClaimIdentity = sameClaimIdentity;
exports.listHoldersDetailed = listHoldersDetailed;
exports.inspect = inspect;
exports.sweepStaleStaging = sweepStaleStaging;
