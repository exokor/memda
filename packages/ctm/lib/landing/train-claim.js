'use strict';
// Cross-process TRAIN CLAIM (the other
// half of the handoff fix whose verifier half is `verifier-claim.js`).
//
// A gate-first train is coordinated only by the `inFlight` object inside `lib/landing/train-async.js`,
// which is per PROCESS. That was sound while exactly one runner ever existed: the runner holds the
// repository lease, and its own `inFlight` record is what stops a second gate starting.
//
// A HANDOFF breaks that. When main's landing code moves under a running runner, that runner spawns a
// SUCCESSOR on the new code and stops (see `bin/land.js#drain`): the successor shares neither
// `inFlight` nor (any more) the lease — the old runner releases the lease before its train settles —
// so nothing on disk said "a train is already gating". Before this fix the handoff simply
// waited: the old runner released its lease only AFTER `trainSettled()` (a full landing gate, which can
// take many minutes), so the queue took no train for that whole time. Spawning the successor first is only safe
// with an on-disk claim: without one the successor draws the same members the old train still holds
// (reaping them out from under it) and starts a second gate for them.
//
// So the claim moves to DISK, as one small JSON document under the landing dir
// (`<landing>/train-claim.json`) — the same directory, and the same atomic write, every other piece of
// landing state already uses. It is deliberately not a lock: `acquire` is last-writer-wins, and a
// claim whose pid is DEAD is stale (treated as absent and overwritten) rather than a deadlock, so a
// runner SIGKILLed mid-gate can never wedge every later runner off the repository.
//
// What the claim is read by:
//   * `queue-batches.js#takeNextBatch` — a foreign live claim's members are not reaped out of
//     `in_progress` and not drawn, exactly like this process's own in-flight train;
//   * `train-async.gateBusy` / `merge-first.js#verifierDue` — while a foreign live claim exists no
//     gate-first train and no verifier gate starts here (one gate per machine);
//   * `tools/landing-ref-guard.sh` rule (a′) — the old train's CAS carries the OLD token, which the
//     lease no longer matches, so the guard accepts it from this claim while its pid is alive.
//
// The read goes through `lib/landing/state.js` (`readJsonSafe`, the same UNREADABLE disposition every
// other reader of landing state uses), and the REMOVAL is asynchronous on purpose: `release` is awaited
// by the train that owns the claim, so it must not block a thread.
//
// The WRITE is a check-then-write done UNDER the named cross-process mutex
// `state.withMutex(root, fn, { name: 'train-claim' })`, so two acquirers can never both "win": the second
// one waits for the first to finish writing and then sees a live foreign holder. The write itself is the
// already-ledgered `state.writeJsonAtomic`; the mutex is a separate name from the queue mutex, so an
// acquire made while the queue mutex is held cannot deadlock on it.

const fs = require('fs');
const path = require('path');

const state = require('./state');

const FILENAME = 'train-claim.json';
// The record shape. Kept here (not in the writer) so a reader of a claim can name the contract it
// was written under.
const CONTRACT = 1;

function claimPath(root) {
  return path.join(root, FILENAME);
}

// The claim record, or `null`. Never throws: a torn or unreadable file is "unknown", and every caller
// here treats unknown as "not ours" (`state.readJsonSafe` is the same UNREADABLE disposition the
// broker uses) — an unreadable claim must never be reported as a live foreign train, nor as free.
function read(root) {
  const record = state.readJsonSafe(claimPath(root));
  return record && typeof record === 'object' ? record : null;
}

// The claim held by ANOTHER live process, or `null`. A claim naming a DEAD pid is stale — absent, not
// foreign — so a runner killed mid-gate does not hold every later runner off the repository.
//
// `state.pidIsAlive(pid, kill)` takes the probe explicitly (its `reapMutexIfDead` caller injects one);
// `process.kill` is the real one, and its signature is `(pid, signal)`, so the two arguments line up.
function foreignLive(root, pid = process.pid) {
  const record = read(root);
  if (!record || typeof record.pid !== 'number' || record.pid === pid) return null;
  return state.pidIsAlive(record.pid, process.kill) ? record : null;
}

// The record one `acquire` call writes — in one place so the writer and the readers above
// cannot drift apart.
function recordFor({ pid, token, trainId, jobIds, base }) {
  return {
    contract: CONTRACT,
    pid,
    token,
    trainId,
    jobIds: Array.isArray(jobIds) ? jobIds.slice() : [],
    base: base ?? null,
    since: new Date().toISOString(),
  };
}

// Take the claim for this train — unless another LIVE process already holds one, in which case nothing
// is written and `false` is returned. A stale claim (its pid is dead, or the record cannot be read) is
// simply overwritten, so a runner SIGKILLed mid-gate never wedges its successors.
//
// `token` is the runner's LIVE lease token, and it is the whole point of the claim — at a handoff
// the process is no longer the lease holder, so this token is the only thing that lets its in-flight
// train's CAS through the reference-transaction guard (rule (a′)).
//
// The check and the write run under one named mutex, so the check-then-write window this
// module used to have — both acquirers read "no live holder", both wrote, both returned true: two trains
// gating at once on one machine — is gone.
function acquire(root, { token = null, trainId = null, jobIds = [], base = null, pid = process.pid } = {}) {
  return state.withMutex(root, () => {
    if (foreignLive(root, pid)) return false;
    state.writeJsonAtomic(claimPath(root), recordFor({ pid, token, trainId, jobIds, base }));
    return true;
  }, { name: 'train-claim' });
}

// Remove the claim, but only while it is still OURS: a successor that already overwrote it (having
// reaped this pid as dead) keeps its own record. Resolves to whether this call removed the file.
// Asynchronous by design — see the header — and it never rejects: a removal that fails leaves a claim
// naming a pid that is this live process, so the successor keeps waiting, and the moment this process
// exits that claim is stale and the next `acquire` overwrites it. Nothing is wedged, only delayed.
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
  claimPath,
  read,
  foreignLive,
  acquire,
  release,
};
