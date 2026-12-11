'use strict';
// Split out of `queue.js` (pure move, no behavior change): the sync
// claim identity rules, the reuse decision and `claimSyncJob` itself.
//
// A FACTORY, never `require('./queue')`: the facade hands over the functions it owns and the
// constants it declares, and this file requires only leaf modules (no path back to `queue.js`), so
// there is no cycle and no mutable configure seam.

const fs = require('fs');
const path = require('path');

const state = require('./state');
const lease = require('./lease');
const { landingError } = require('./git');

function createSyncClaims({ readJob, readQueue, jobFile, enqueueLocked, retireSupersededLocked }) {
  const SYNC_IDENTITY_FIELDS = ['common', 'target', 'remote', 'remoteBranch', 'tip', 'syncAttempt', 'policyDigest'];

  function syncIdentityError() {
    return landingError('sync_identity_invalid', 'sync claim identity does not match its repository, job or policy');
  }

  function canonicalDir(dir) {
    try {
      return fs.realpathSync(dir);
    } catch (error) {
      // An unreadable or missing repository cannot establish an equivalent claim.
      return null;
    }
  }

  function isSafeSyncToken(value) {
    return typeof value === 'string' && value.trim().length > 0 && !/[\u0000-\u001f\u007f]/.test(value);
  }

  function normalizeSyncIdentity(root, identity) {
    if (!identity || typeof identity !== 'object' || Array.isArray(identity)) return null;
    if (typeof identity.common !== 'string' || !identity.common) return null;
    if (identity.common !== canonicalDir(path.dirname(root))) return null;
    if (![identity.target, identity.remote, identity.remoteBranch].every(isSafeSyncToken)) return null;
    if (typeof identity.tip !== 'string' || !/^[0-9a-f]{40}$/.test(identity.tip)) return null;
    if (!Number.isSafeInteger(identity.syncAttempt) || identity.syncAttempt <= 0) return null;
    if (typeof identity.policyDigest !== 'string' || !/^[0-9a-f]{64}$/.test(identity.policyDigest)) return null;
    return Object.fromEntries(SYNC_IDENTITY_FIELDS.map((field) => [field, identity[field]]));
  }

  function candidateMatchesIdentity(job, identity) {
    return job && job.kind === 'sync' && typeof job.id === 'string' && /^[a-zA-Z0-9_-]+$/.test(job.id)
      && job.state === 'queued' && job.tip === identity.tip && job.syncAttempt === identity.syncAttempt
      && canonicalDir(job.repo) === identity.common;
  }

  function storedIdentityMatches(stored, identity) {
    return stored && SYNC_IDENTITY_FIELDS.every((field) => stored[field] === identity[field]);
  }

  function leaseHeldJobIds(holder) {
    return holder ? [holder.jobId, ...(Array.isArray(holder.jobIds) ? holder.jobIds : [])].filter(Boolean) : [];
  }

  // An UNLANDED `kind:"resolve"` job is the work that will land and
  // publish the origin tip its `resolves` sync job carries, so a later `land sync` for that same tip
  // is a duplicate, not a new train. Observed: a `land sync` enqueued a third raw sync for
  // an origin tip (conflicting on many files) while a resolve job for that tip was
  // already gating — the claim rule only ever looked at `job.kind === 'sync'`.
  //
  // The rule is the `resolves` LINK alone: the job it names lives in this same store, and its `tip`
  // (the origin tip the resolve was opened for) plus its canonical repo are the whole identity. No git
  // runs here — an ancestry probe would spawn one under the queue mutex — so this is one bounded extra
  // job read per resolve candidate.
  function unlandedResolveCovers(root, job, identity) {
    if (!job || job.kind !== 'resolve') return false;
    if (job.state !== 'queued' && job.state !== 'in_progress') return false;
    if (typeof job.id !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(job.id)) return false;
    if (typeof job.resolves !== 'string' || !job.resolves) return false;
    const source = readJob(root, job.resolves);
    if (!source || source.kind !== 'sync') return false;
    return source.tip === identity.tip && canonicalDir(source.repo) === identity.common;
  }

  function findReusableSyncJob(root, order, live, identity) {
    const heldIds = leaseHeldJobIds(live);
    for (const id of new Set([...order, ...heldIds])) {
      const job = readJob(root, id);
      if (!job) continue;
      // A resolve job carries no `sync` verdict of its own (`afterTrainLanded` publishes a landed
      // resolve through the ordinary auto-publish path, never `finishSyncJob`), so the sync rules
      // below never apply to it — the `resolves` link above is its whole identity.
      if (job.kind === 'resolve') {
        if (unlandedResolveCovers(root, job, identity)) return job;
        continue;
      }
      if (job.kind !== 'sync' || job.sync) continue;
      // The job's own `syncAttempt` is the counter `finishSyncJob` budgets its retries from, so a
      // legacy or self-disagreeing value is never a reuse target.
      const attempt = job.syncAttempt;
      const unlanded = job.state === 'queued' || job.state === 'in_progress';
      if (!Number.isSafeInteger(attempt) || attempt <= 0 || !job.syncIdentity) continue;
      if (job.syncIdentity.syncAttempt !== attempt) continue;
      if (job.tip !== identity.tip || canonicalDir(job.repo) !== identity.common) continue;
      if (!unlanded && !(job.state === 'landed' && heldIds.includes(job.id))) continue;
      // Unlanded work already covers the same request at the SAME or a HIGHER attempt (a fresh
      // attempt1 joins a running attempt2; the running job keeps the budget). A landed job held by the
      // live lease is reusable only at the exact attempt: `finishSyncJob` claims its next retry train
      // BEFORE stamping `sync` on the old job, so ignoring the attempt there would stall the retry.
      if (attempt < identity.syncAttempt || (!unlanded && attempt !== identity.syncAttempt)) continue;
      const requested = unlanded ? { ...identity, syncAttempt: attempt } : identity;
      if (storedIdentityMatches(job.syncIdentity, requested)) return job;
    }
    return null;
  }

  // The identity check and insertion share the queue mutex: concurrent producers cannot duplicate work.
  function claimSyncJob(root, candidate, identity) {
    const claimed = normalizeSyncIdentity(root, identity);
    if (!claimed || !candidateMatchesIdentity(candidate, claimed)) throw syncIdentityError();
    const job = { ...candidate, syncIdentity: claimed };
    return state.withMutex(root, () => {
      state.ensureDirs(root);
      const order = readQueue(root).order;
      const holder = lease.read(root);
      const live = holder && !lease.isDead(holder) ? holder : null;
      const reusable = findReusableSyncJob(root, order, live, claimed);
      if (reusable) {
        const index = order.indexOf(reusable.id);
        return {
          jobId: reusable.id,
          created: false,
          position: index === -1 ? null : index + 1,
          // Only a resolve cover carries this: `sync-cli.runSyncTrain` must not wait for a `job.sync`
          // verdict a resolve job never writes. Kept off the sync result so its shape is unchanged.
          ...(reusable.kind === 'resolve' ? { coveredBy: 'resolve' } : {}),
        };
      }
      if (fs.existsSync(jobFile(root, job.id))) throw syncIdentityError();
      const { position } = enqueueLocked(root, job);
      // The new job supersedes every prior BLOCKED job of the same branch —
      // otherwise the retry that created it leaves the older blocked record behind (the observed
      // `landing/origin-main` pile-up: reuse only ever finds a `queued` job, so each retry of a
      // blocked publish leaves another blocked record). Under THIS hold, via the mutex-free body
      // (`withMutex` is not re-entrant). The retire never writes a verdict and never deletes a file.
      if (typeof retireSupersededLocked === 'function') {
        retireSupersededLocked(root, job.branch, { jobId: job.id });
      }
      return { jobId: job.id, created: true, position };
    });
  }
  return { claimSyncJob };
}

module.exports = { createSyncClaims };
