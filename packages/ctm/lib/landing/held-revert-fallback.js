'use strict';
// The queue's own automatic revert (`auto-revert.js#buildRevert` + `enqueueRevert`, or the never-block
// revert arm) can be held `hold.reason: 'conflict'` with `hold.escalate.why: 'submitter_absent'` when a
// merge conflict stops it and no submitter session is present to answer the hold. Left alone, the revert
// sits queued and main stays red.
//
// THE RULE (stated here in implementation terms): a conflict-held automatic revert with NO submitter
// session must never be the reason main stays red. Once the hold is older than
// `LAND_REVERT_CONFLICT_FALLBACK_MS` this sweep falls back to the OTHER never-block remedy — quarantine
// the culprit's red tests, open a fix-forward request for the culprit, and retire the revert — all
// through the queue's own writers, and NEVER by hand.
//
// This module is ADVISORY and idempotent: it runs on the runner's per-run reconcile pass, never throws,
// and — the safety rule — NEVER cancels the revert unless the quarantine actually went out. If there is
// nothing to quarantine, or the quarantine could not be built, the revert is left exactly where it is and
// the reason is reported in `skipped`.

const queue = require('./queue');
// The queue's OWN quarantine machinery: the ledger writer, the isolated quarantine commit and the
// in-flight/target-ledger dedupe all live in `execute`/`buildQuarantineCommit`. This module writes the
// ledger NO second time — it only hands `execute` a synthetic decision built from the revert's identities.
const autoQuarantine = require('./auto-quarantine');
// The fix-request writer and the identity-key spelling the fixer reads — the same writers the never-block
// responder uses, so a fallback request is byte-for-byte an ordinary one.
const fixRequest = require('./fix-request');
const failureIdentity = require('./failure-identity');
// The ONE classifier of `execute`'s per-ledger refusals: `already_quarantined`/covered is a
// SUCCESS (the red is held), so this sweep reuses the classifier instead of re-reading `skipped` strings.
const quarantineOutcome = require('./quarantine-outcome');
// `queue-holds.js` is the ONE writer/reader of a conflict hold; `conflict-resolve.js` already requires it
// the same way (that module requires nothing from here — no cycle).
const { heldConflictOf } = require('./queue-holds');

// The stable identifiers a reader (and a metrics consumer) matches on.
const DEFAULT_ACTOR = 'held-revert-fallback';
const METRIC_EVENT = 'held_revert_fallback';
// The retirement reason, recorded in `retiredBy.kind`.
const RETIRED_KIND = 'revert_conflict_fallback';

// The bound on ONE sweep's scanned candidates (advisory pass — a requirement, not an optimisation).
const DEFAULT_LIMIT = 50;

// The default bound (10 min) and the `LAND_*` knob name. `0` turns the fallback OFF (today's behaviour by
// an operator's choice), exactly as `LAND_CONFLICT_PARK_MS=0` / `LAND_PARKED_REDRIVE_MAX=0` do for their
// families. Read PER CALL through `readKnob`, the pattern `conflict-escalate.js#conflictParkMs` and
// `parked-redrive.js` established — `LAND_*`, not `CTM_*`/`MEMDA_*`, so `tools/flag-lint.js` does not own it.
const FALLBACK_ENV = 'LAND_REVERT_CONFLICT_FALLBACK_MS';
const DEFAULT_FALLBACK_MS = 600000;

const REVERT_KIND = 'revert';
const HOLD_REASON = 'conflict';
// The whole-file sentinel the runner matches for a file-level red — the same spelling
// `never-block.js#quarantineEntriesOf` falls back to for a case-less test unit.
const FILE_SENTINEL = '(file)';

// Why a conflict-held revert was NOT fallen back on this pass. Every one is "read it and left it alone":
// none is a settlement, and — critically — none cancels the revert.
const SKIP_REASON = Object.freeze({
  OFF: 'fallback-off',                 // LAND_REVERT_CONFLICT_FALLBACK_MS=0
  WITHIN_BOUND: 'within-bound',        // the hold is younger than the bound
  SESSION: 'submitter_session',        // a submitter session exists — their job to answer
  UNREADABLE: 'unreadable-hold',       // the hold's age cannot be read — never evidence
  NO_TARGET: 'no_target_tip',          // the target tip did not resolve — nothing to build on
  NO_TESTS: 'no_test_identities',      // the revert names no test identity — nothing to quarantine
  QUARANTINE: 'quarantine_failed',     // the quarantine could not be built — leave the revert held
  FIX_REQUEST: 'fix_request_failed',   // the fix request could not be written — leave the revert held
  RETIRE: 'retire_failed',             // the retirement write threw — leave the revert held
});

/** A finite non-negative integer wins; anything else (blank, unparseable, negative) falls back. */
function readKnob(raw, fallback) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) return fallback;
  return value;
}

/** How long a conflict hold on a queue-owned revert may stand before the fallback fires (default 10 min). */
function revertConflictFallbackMs() {
  return readKnob(process.env[FALLBACK_ENV], DEFAULT_FALLBACK_MS);
}

// The submitter session of a job: `submittedBy.session`, else `forwarded.session`, else null — the same
// reader the queue's holder uses (`superseded-held.js#sessionOf`, `queue-holds.js#sessionOf`), spelled
// here because neither is exported from a leaf this module may require without pulling in the queue boot.
function sessionOf(job) {
  if (!job || typeof job !== 'object') return null;
  const submitted = job.submittedBy && job.submittedBy.session;
  if (typeof submitted === 'string' && submitted) return submitted;
  const forwarded = job.forwarded && job.forwarded.session;
  if (typeof forwarded === 'string' && forwarded) return forwarded;
  return null;
}

// The records this sweep considers at all: the queue's OWN automatic revert, still unfinished, held on a
// merge conflict. The terminal filter is `queue.js`'s own list; the kind and reason are the revert and the
// conflict hold — never re-spelled.
function isConflictHeldRevert(job) {
  return Boolean(job) && typeof job === 'object'
    && job.kind === REVERT_KIND
    && !queue.TERMINAL_STATES.includes(job.state)
    && Boolean(job.hold) && job.hold.reason === HOLD_REASON;
}

// The test identities a revert names, and the non-test ones (reported, never quarantined).
function identitiesOf(job) {
  const identities = job && job.revertOf && Array.isArray(job.revertOf.identities) ? job.revertOf.identities : [];
  const tests = [];
  const nonTests = [];
  for (const identity of identities) {
    if (!identity || typeof identity !== 'object') continue;
    if (identity.kind === 'test' && typeof identity.key === 'string' && identity.key) tests.push(identity);
    else nonTests.push(identity);
  }
  return { tests, nonTests };
}

// The ledger ROWS the revert's test identities produce, in the shape `auto-quarantine.js#entriesFor`
// reads (`{file, test, evidenceHint, phase}`). The verifier's test identities carry no case titles
// (`failure-identity.js#identitiesFromLog` sets `detail: []`), so the row is the whole-file sentinel —
// the exact fallback `never-block.js#quarantineEntriesOf` writes for a case-less test unit.
function quarantineEntries(testIdentities) {
  return testIdentities.map((identity) => ({
    file: identity.key,
    test: FILE_SENTINEL,
    evidenceHint: identity.reason || null,
    phase: identity.phase || '',
  }));
}

// The fix-request / decision UNITS for the same identities: `failure-identity.js#identityKey` is the ONE
// spelling of a unit identity (`kind\0phase\0key`), so a fallback request and an ordinary one are keyed
// identically.
function requestUnits(testIdentities) {
  return testIdentities.map((identity) => ({
    kind: 'test',
    identityKey: failureIdentity.identityKey(identity),
    phase: identity.phase || '',
    file: identity.key,
    cases: Array.isArray(identity.detail) ? identity.detail : [],
    paths: [],
  }));
}

// The retirement patch for a conflict-held revert — byte-for-byte the terminal record
// `superseded-held.js#heldRetirementPatch` writes (`canceled`, no reason, the same `retiredBy` shape and
// the same `canceled` timestamp) plus this sweep's own `quarantineJobs`/`fixRequestId` audit fields.
//
// It is written through `queue.finishJob`, not `queue.retireJob`: a conflict hold leaves the job `queued`,
// which `RETIRABLE_STATES` (`['blocked']`) refuses, and this sweep's `kind` is outside `RETIRE_KINDS`.
// `finishJob` is the queue's own terminal write (it drops the id from `queue.json`'s order and appends the
// transition row in ONE write) — the same API `superseded-held.js#retireHeldJob` reaches for the same reason.
function retirementPatch(job, { at, quarantinedJobIds, fixRequestId }) {
  return {
    state: 'canceled',
    reason: null,
    retiredBy: {
      kind: RETIRED_KIND,
      actor: DEFAULT_ACTOR,
      at,
      priorState: job.state,
      quarantineJobs: quarantinedJobIds,
      fixRequestId,
    },
    timestamps: { ...(job.timestamps || {}), canceled: at },
  };
}

// The evidence a fallback fix request carries: the culprit job/commit and the identities the quarantine
// covers, so a fixer opens the request and sees exactly the red the revert was supposed to undo.
function fixRequestEvidence(job, testIdentities, target) {
  return {
    revertJobId: job.id,
    culpritJobId: (job.revertOf && job.revertOf.jobId) || null,
    culpritCommit: (job.revertOf && job.revertOf.commit) || null,
    target: target || null,
    identities: testIdentities.map((identity) => ({ kind: identity.kind, phase: identity.phase || '', key: identity.key })),
  };
}

// The injection seam: a caller may pass some, all, or none of the writers; every missing one defaults to
// the real module. `listJobs` may be passed top-level (the documented shape) or under `deps`.
function resolveDeps(deps) {
  const d = deps && typeof deps === 'object' ? deps : {};
  return {
    quarantine: typeof d.quarantine === 'function' ? d.quarantine : autoQuarantine.execute,
    writeFixRequest: typeof d.writeFixRequest === 'function' ? d.writeFixRequest : fixRequest.writeFixRequest,
    finishJob: typeof d.finishJob === 'function' ? d.finishJob : queue.finishJob,
    appendMetric: typeof d.appendMetric === 'function' ? d.appendMetric : queue.appendMetric,
    listJobs: typeof d.listJobs === 'function' ? d.listJobs : queue.listJobs,
  };
}

// The job list, or `[]` when it cannot be read — an unreadable store is "nothing to scan", never a throw
// out of the sweep (REPORT disposition).
function safeList(list, root) {
  try {
    const jobs = list(root);
    return Array.isArray(jobs) ? jobs : [];
  } catch (error) {
    /* REPORT: an unreadable job store means no fallback claim this pass — the next sweep re-reads it */
    console.error(`[held-revert-fallback] could not list jobs in ${root}: ${(error && error.message) || error}`);
    return [];
  }
}

// The hold's own age, in ms, or null when it cannot be read. `firstSince` is "the instant a conflict hold
// became true" (`queue-holds.js#conflictFirstSince` — never `hold.since`, which a target move restarts), so
// it is the ONE honest clock for "the conflict hold is older than X".
function holdAgeMs(job, nowMs) {
  const conflict = heldConflictOf(job);
  const since = conflict && conflict.firstSince ? Date.parse(conflict.firstSince) : NaN;
  if (!Number.isFinite(since)) return null;
  return nowMs - since;
}

/**
 * The FALLBACK SWEEP. For every conflict-held, non-terminal `kind: 'revert'` job with NO
 * submitter session and a conflict hold older than `LAND_REVERT_CONFLICT_FALLBACK_MS`, build the culprit's
 * red tests as an isolated quarantine (through `auto-quarantine.js#execute`), write a `fix_forward`
 * request for the culprit, and retire the revert through the queue's own terminal writer.
 *
 * The revert is retired ONLY when the quarantine actually went out: a build failure, a tooling absence or
 * an identity set with no test rows leaves the revert held and reports why in `skipped`. NEVER throws —
 * every failure rides a `skipped` row (or a `console.error` for a best-effort metrics write).
 *
 * Idempotent: the retirement makes the job terminal (so a second pass does not re-scan it), and both the
 * quarantine commit ref (`auto-quarantine.js`) and the fix-request id (`fix-request.js`) are content
 * addressed, so a second pass on a job whose retirement failed enqueues no duplicate.
 *
 * @param {{root: string, cwd: string, target?: string, targetTip?: string, listJobs?: Function,
 *          now?: number, deps?: object, limit?: number}} input
 * @returns {Promise<{fellBack: object[], skipped: object[], scanned: number}>}
 */
async function sweepHeldReverts({
  root, cwd, target, targetTip, listJobs, now, deps, limit = DEFAULT_LIMIT,
} = {}) {
  const d = resolveDeps(deps);
  const list = typeof listJobs === 'function' ? listJobs : d.listJobs;
  const workdir = typeof cwd === 'string' && cwd ? cwd : null;
  const tip = typeof targetTip === 'string' && targetTip ? targetTip : null;
  const nowMs = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const bound = revertConflictFallbackMs();
  const cap = Number.isSafeInteger(limit) && limit > 0 ? limit : DEFAULT_LIMIT;

  const jobs = safeList(list, root);
  const candidates = jobs.filter(isConflictHeldRevert).slice(0, cap);
  const fellBack = [];
  const skipped = [];

  for (const job of candidates) {
    const id = job.id;
    // A submitter session exists: this is exactly the held-revert a person answers for, and the fallback
    // is not ours to take.
    if (sessionOf(job)) {
      skipped.push({ id, reason: SKIP_REASON.SESSION });
      continue;
    }
    // The fallback is OFF by an operator's choice (`0`) — today's behaviour byte for byte.
    if (bound === 0) {
      skipped.push({ id, reason: SKIP_REASON.OFF });
      continue;
    }
    const ageMs = holdAgeMs(job, nowMs);
    if (ageMs === null) {
      skipped.push({ id, reason: SKIP_REASON.UNREADABLE });
      continue;
    }
    if (ageMs < bound) {
      skipped.push({ id, reason: SKIP_REASON.WITHIN_BOUND });
      continue;
    }
    if (!tip) {
      skipped.push({ id, reason: SKIP_REASON.NO_TARGET });
      continue;
    }
    const { tests, nonTests } = identitiesOf(job);
    // Nothing to quarantine means the revert is NOT ours to cancel — it stays held (the safety rule).
    if (!tests.length) {
      skipped.push({ id, reason: SKIP_REASON.NO_TESTS, revertOf: (job.revertOf && job.revertOf.jobId) || null });
      continue;
    }

    const entries = quarantineEntries(tests);
    const units = requestUnits(tests);

    // 1a. One isolated quarantine job PER LEDGER, through the queue's OWN execute (it owns the ledger
    //     writer, the isolated commit and the in-flight/target-ledger dedupe — never re-implemented here).
    let quarantine;
    try {
      // eslint-disable-next-line no-await-in-loop
      quarantine = await d.quarantine({
        ctx: { root, cwd: workdir },
        due: { tip, target },
        decision: { entries, units },
      });
    } catch (error) {
      /* REPORT: the build threw — the revert is left held and the reason is named on the sweep result */
      skipped.push({ id, reason: SKIP_REASON.QUARANTINE, detail: (error && (error.code || error.message)) || String(error) });
      continue;
    }
    const quarantineJobs = quarantine && Array.isArray(quarantine.jobs) ? quarantine.jobs : [];
    // A refusal list is not automatically a failure: `duplicate_entries` (the rows are already in the tip
    // ledger) and a covered `exists` (a job already owns the ref, in flight or landed) are PROOF the red is
    // held — read through the queue's ONE classifier. Only a genuinely-stuck group leaves the revert held.
    const classified = quarantineJobs.length ? null : quarantineOutcome.classifyQuarantineRefusals(quarantine && quarantine.refusals);
    if (!quarantineJobs.length && !(classified && classified.covered)) {
      skipped.push({
        id,
        reason: SKIP_REASON.QUARANTINE,
        detail: (classified && classified.skipped) || (quarantine && quarantine.skipped) || 'nothing_built',
      });
      continue;
    }
    const quarantinedJobIds = quarantineJobs.map((entry) => entry.jobId).filter(Boolean);

    // 1b. The fix-forward request: the culprit is fixed forward and the normal release sweep later lifts
    //     the quarantine once the fix is proven green.
    let fixRequestId = null;
    try {
      const written = d.writeFixRequest(root, {
        kind: 'fix_forward',
        units,
        evidence: fixRequestEvidence(job, tests, target),
        culpritJobId: (job.revertOf && job.revertOf.jobId) || null,
        verifierTip: (job.revertOf && job.revertOf.verifierTip) || tip,
      });
      fixRequestId = written && written.id ? written.id : null;
    } catch (error) {
      /* REPORT: the quarantine is already enqueued and idempotent — leave the revert held so a later
         pass retries the whole fallback rather than cancelling a revert with no fix request behind it */
      skipped.push({ id, reason: SKIP_REASON.FIX_REQUEST, detail: (error && (error.code || error.message)) || String(error) });
      continue;
    }

    // 1c. Retire the revert through the queue's own terminal write.
    const at = queue.nowIso();
    try {
      d.finishJob(root, id, retirementPatch(job, { at, quarantinedJobIds, fixRequestId }));
    } catch (error) {
      /* REPORT: a race that made the job terminal, or a failed write — the quarantine and request stand;
         the next pass finds the job still held and retries the retirement idempotently */
      skipped.push({ id, reason: SKIP_REASON.RETIRE, detail: (error && (error.code || error.message)) || String(error) });
      continue;
    }

    // 1c (metrics). One `held_revert_fallback` row. Best-effort (REPORT): the retirement is the record.
    try {
      d.appendMetric(root, {
        event: METRIC_EVENT,
        jobId: id,
        actor: DEFAULT_ACTOR,
        culpritJobId: (job.revertOf && job.revertOf.jobId) || null,
        culpritCommit: (job.revertOf && job.revertOf.commit) || null,
        quarantineJobs: quarantinedJobIds,
        fixRequestId,
        holdSince: (heldConflictOf(job) || {}).firstSince || null,
        identities: tests.map((identity) => identity.key),
      });
    } catch (error) {
      /* REPORT: a metrics write that could not run never un-does the fallback — main is already un-stuck */
      console.error(`[held-revert-fallback] metric write failed for job ${id}: ${(error && error.message) || error}`);
    }

    fellBack.push({
      id,
      quarantineJobs: quarantinedJobIds,
      fixRequestId,
      // Non-test identities (a `phase`, a `lint`) are named on the result and NOT quarantined — there is no
      // ledger row for a phase and no case to hold; the quarantine covers the test rows that are the red.
      nonTestIdentities: nonTests.map((identity) => ({ kind: identity.kind, key: identity.key })),
      culpritJobId: (job.revertOf && job.revertOf.jobId) || null,
    });
  }

  return { fellBack, skipped, scanned: candidates.length };
}

module.exports = {
  DEFAULT_ACTOR,
  METRIC_EVENT,
  RETIRED_KIND,
  DEFAULT_LIMIT,
  FALLBACK_ENV,
  DEFAULT_FALLBACK_MS,
  FILE_SENTINEL,
  SKIP_REASON,
  revertConflictFallbackMs,
  sweepHeldReverts,
};
