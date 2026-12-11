'use strict';
// Cross-process VERIFIER CLAIM (a handoff
// fix).
//
// The verifier — the ONE full landing gate a runner runs on the target's newest tip — was coordinated
// only by the `verifier` object inside `lib/landing/merge-first.js`, which is per PROCESS. That was
// sound while exactly one runner ever existed: the runner holds the repository lease, and its own
// empty verifier state is what stops it re-running the same tip.
//
// A HANDOFF breaks that assumption. When main's landing code moves under a running runner, that runner
// spawns a SUCCESSOR on the new code and stops (see `bin/land.js#drain`): the successor shares neither
// the in-process `verifier` nor the lease, so nothing on disk said "a run is already in flight".
// Before this fix the handoff simply waited: the old runner awaited its in-flight verifier (a full
// landing gate, ~1 h) BEFORE spawning the successor, so the queue took no train for that hour
// (observed live). Spawning the successor first is
// only safe with an on-disk claim: without one a second runner re-runs the gate the first is still
// running (the overlapping-runs incident recorded at `verifierInFlight` in merge-first.js).
//
// That claim was NOT enough on its own, and the incident it was written to prevent happened
// again — two runs of ONE job id (`verify-main-0000`) overlapped on
// and the second run's `materialize` deleted files out from under the first run's gate
// (`tools/lib/lint-mask.js` "missing", `[worktree] … Directory not empty`, main marked red by a run that
// measured nothing; the two `executions/<id>-*.json` records and their shared
// log `logs/verify-main-0000.log` carry it). Three things were wrong with `acquire`:
//   * It was a CHECK-THEN-ACT with no atomicity — `foreignLive` then `writeJsonAtomic` — so two
//     processes could both observe "free" and both write, and the loser never learned it lost. The
//     check and the write now run under ONE named cross-process mutex (`state.withMutex`, the shape
//     `train-claim.js` already uses), and the acquisition carries a UNIQUE token
//     that is re-read after the write: `acquire` returns non-null only when the record on disk is
//     still that token, so a process that returns a claim really holds it.
//   * "unreadable" read as "free". `readJsonSafe` turns EVERY throw into `null`, so a claim file
//     that exists and cannot be parsed was treated as absent — an invitation to overwrite somebody
//     else's live run. This module now distinguishes ABSENT (ENOENT — genuinely free) from UNREADABLE
//     (bad JSON, EACCES, a non-object document — OCCUPIED, and `acquire` refuses).
//   * The guard has to fire BEFORE any worktree is touched. It does: both call sites
//     (`merge-first.js#verifierTick`, `#verifyOnce`) acquire here before `chainNarrow`/`runVerifier`,
//     so a refused attempt never reaches a probe or train worktree. The incident's damage came from a
//     second `materialize`, so a guard that only fired inside the gate would be too late.
//
// DEAD-PID RULE — DELIBERATELY UNCHANGED. A claim whose pid is DEAD is stale (treated as absent and
// overwritten) rather than a deadlock, so a runner SIGKILLed mid-gate can never wedge every later
// runner off the repository. This is why `acquire` refuses on an UNREADABLE claim but not on a
// dead-pid one: We cannot tell a dead owner from one we merely failed to read, and the codebase's
// own posture (`state.reapMutexIfDead`: "An unreadable stamp is never reaped") is to refuse rather
// than to guess. An unreadable claim is resolved deliberately, by an operator removing
// `<git-common-dir>/landing/verifier-claim.json`, never by silently overwriting it.
//
// The write and the read go through `lib/landing/state.js` (`writeJsonAtomic`/`readJson`), and the
// REMOVAL is asynchronous on purpose: `lib/main-thread-lint.js` ledgers every raw synchronous fs call
// site in this tree (`state.js`'s included), and a new one is an owner-reviewed ledger entry this
// change has no business adding. Nothing here blocks a thread beyond the mutex's own bounded
// `sleepSync` backoff, and the runner awaits `release` before it reports its run settled.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const state = require('./state');

const FILENAME = 'verifier-claim.json';
// The named cross-process mutex that makes `acquire`'s check-then-write atomic. A SEPARATE name from
// the queue mutex (and from `train-claim`'s), so an acquire made while another mutex of this root is
// held cannot deadlock on it.
const MUTEX_NAME = 'verifier-claim';
// The record shape's contract, kept next to the readers that must agree on it.
const CONTRACT = 1;

function claimPath(root) {
  return path.join(root, FILENAME);
}

// The claim file's OWN three states, kept apart. `state.readJson` returns `null` for ENOENT and
// THROWS (`state_unreadable`) for bad JSON or an unreadable file, which is exactly the distinction
// every caller here needs:
//   * 'absent'     — no file: free;
//   * 'unreadable' — a file exists but its content cannot be used: OCCUPIED, never free;
//   * 'ok'         — a parsed record.
// (One imprecision, stated rather than hidden: a file whose content parses to JSON `null` is
// indistinguishable from ENOENT through `readJson` and reads as 'absent'. Every writer here is
// `writeJsonAtomic`, which only ever writes an object, so that can only come from hand-editing.)
function statusOf(root) {
  let record;
  try {
    record = state.readJson(claimPath(root));
  } catch (error) {
    /* expected: bad JSON / unreadable file — deliberately reported as 'unreadable', not swallowed */
    return { status: 'unreadable' };
  }
  if (record === null) return { status: 'absent' };
  if (typeof record !== 'object' || Array.isArray(record)) return { status: 'unreadable' };
  return { status: 'ok', record };
}

// The claim record, or `null`. LENIENT by contract (every `read` caller treats `null` as "unknown"):
// an unreadable or non-object file reads as `null`, exactly as `state.readJsonSafe` did before this
// change. Callers whose safety property is "never treat unknown as free" use `foreignLive`/`acquire`,
// which are strict.
function read(root) {
  const { status, record } = statusOf(root);
  return status === 'ok' ? record : null;
}

// The claim held by ANOTHER live process, or `null`. A claim naming a DEAD pid is stale — absent, not
// foreign — so a runner killed mid-gate does not hold every later runner off the repository. An
// UNREADABLE claim is neither: it is OCCUPIED (a non-null marker the callers already read as
// "occupied"), because a file we cannot parse must never become an invitation to overwrite it.
//
// `state.pidIsAlive(pid, kill)` takes the probe explicitly (its `reapMutexIfDead` caller injects one);
// `process.kill` is the real one, and its signature is `(pid, signal)`, so the two arguments line up.
function foreignLive(root, pid = process.pid) {
  const { status, record } = statusOf(root);
  if (status === 'absent') return null;
  if (status === 'unreadable') return { unreadable: true, pid: null, tip: null, since: null };
  if (typeof record.pid !== 'number' || record.pid === pid) return null;
  return state.pidIsAlive(record.pid, process.kill) ? record : null;
}

// The record shape, in one place so the writer and the readers above cannot drift apart.
function recordFor({ pid, token, tip }) {
  return { contract: CONTRACT, pid, token, tip: tip ?? null, since: new Date().toISOString() };
}

// Take the claim for `tip` — unless another LIVE process already holds one, in which case nothing is
// written and `null` is returned. A stale claim (its pid is dead) is simply overwritten. Returns the
// record written, or `null`.
//
// The whole acquire is a compare-and-set, not a check-then-act. The check and the
// write run inside `state.withMutex(root, …, { name: MUTEX_NAME })`, so two acquirers can never both
// pass the check: the loser waits for the winner's critical section and then sees a live holder. The
// unique `token` is then RE-READ off disk and must still be the one this call wrote — belt and braces
// against a writer that ignored the mutex (an older build, or a hand-written file), and the reason a
// caller can trust that a non-null return means "this call holds the claim".
//
// A mutex timeout is a REFUSAL (`null`), never a throw: the mutex only ever wraps the few-millisecond
// critical section above, so a timeout means another acquirer holds it — which is exactly the answer
// "not now", and a runner that threw out of `verifierTick` would lose its whole drain loop.
function acquire(root, { tip, pid = process.pid, token = crypto.randomBytes(12).toString('hex') } = {}) {
  const record = recordFor({ pid, token, tip });
  let won;
  try {
    won = state.withMutex(root, () => {
      if (foreignLive(root, pid)) return false;
      state.writeJsonAtomic(claimPath(root), record);
      const back = statusOf(root);
      return back.status === 'ok' && back.record.token === token && back.record.pid === pid;
    }, { name: MUTEX_NAME });
  } catch (error) {
    /* HANDLE: see above — a busy/timed-out mutex is "somebody else is acquiring", so this call refuses
       rather than crashing the caller; every other error (a failed write) is the caller's to see */
    if (error && error.code === 'mutex_timeout') return null;
    throw error;
  }
  return won ? record : null;
}

// Remove the claim, but only while it is still OURS: a successor that already overwrote it (having
// reaped this pid as dead) keeps its own record. Resolves to whether this call removed the file.
// Asynchronous by design — see the header — and it never rejects: a removal that fails leaves a claim
// naming a pid that is this live process, so the successor keeps waiting, and the moment this process
// exits that claim is stale and the next `acquire` overwrites it. Nothing is wedged, only delayed.
//
// Keyed on the pid (not the token) because that is the identity every caller already has; an
// unreadable claim is left alone (`read` is `null`), which is the same OCCUPIED disposition the rest
// of this module takes.
async function release(root, pid = process.pid) {
  const record = read(root);
  if (!record || record.pid !== pid) return false;
  try {
    await fs.promises.rm(claimPath(root), { force: true });
    return true;
  } catch (error) {
    /* HANDLE: see above — our own claim survives, and the live pid it names keeps the successor
       waiting until this process exits, when the claim goes stale */
    return false;
  }
}

module.exports = {
  FILENAME,
  CONTRACT,
  MUTEX_NAME,
  claimPath,
  read,
  foreignLive,
  acquire,
  release,
};
