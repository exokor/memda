'use strict';

const { isDestLedgerPath } = require('./fix-request');

/**
 * Consumer-side guard: DEFER — never close — an open `quarantine_fix`
 * request whose quarantine row is NOT live at the landing target.
 *
 * THE GAP. An OLD checkout's CTM server (code written before the at-target read) can still mint a
 * FRESH open `quarantine_fix` request — reason `quarantine_ledger`, no `verifierTip`, `createdAt` = now —
 * into the shared `<git common dir>/landing/fix-requests/` for a test file whose quarantine row was
 * released from every ledger on the landing target days ago. The CURRENT primary's red-fixer tick then:
 *
 *   - does NOT close it: the release close (`closeReleasedQuarantineRequests`) only retires a request
 *     once V's committer time is LATER than the request's `createdAt` — false for a request minted after V;
 *   - DOES plan and spawn it: nothing in `planFixer`/the claim/spawn path reads the ledgers.
 *
 * So one wasted fixer session runs per stale re-mint until a newer V lets the close retire it (never, if the
 * fence stalls). This module cuts that off at the consumer: the tick hands the planner a list WITHOUT the
 * stale re-mints.
 *
 * WHY DEFER AND NOT CLOSE. A close is permanent — the reconciler refuses to reopen a closed id — so a
 * mistaken close could LOSE a legitimate request. Deferring writes nothing; the release close still
 * retires a genuinely stale record once V passes its `createdAt`.
 *
 * WHAT IS DEFERRED. Only a request that is ALL of (also: `overdue` alarms from a landing-target ledger too — see `deferrableReason`):
 *   - `kind === 'quarantine_fix'` AND `reason === 'quarantine_ledger'` (the re-minted shape);
 *   - OPEN (`!request.closed`);
 *   - carrying NO live fixer attempt (`!request.fixer` — the field `planFixer`'s dispatchable filter
 *     reads; a request the planner must still see to END/ESCALATE an in-flight attempt is never filtered);
 *   - whose units name no file that has an active row in the at-target read (`known: true`).
 *
 * A read that is UNKNOWN (`known !== true`) or THROWS defers nothing — the pre-existing behaviour, so a
 * build that cannot read the target is never a reason to withhold a request. Nothing here mutates a record.
 */

/** A request this module may DEFER: the re-minted shape, open, and with no live fixer attempt on it. */
function isDeferCandidate(request) {
  return Boolean(request && request.id && !request.closed
    && request.kind === 'quarantine_fix'
    && deferrableReason(request)
    && !request.fixer);
}

// The ledger-row shapes the at-target read can judge: the reconcile's dispatch (`quarantine_ledger`) and its
// overdue alarm (`overdue`, written by the SAME reconcile pass from the SAME ledger rows — the shape the
//  re-mint actually carried). A DESTINATION-ledger overdue row
// (the destination quarantine ledger) is judged against the destination ledger, not the landing target,
// so it is never deferred here.
function deferrableReason(request) {
  if (request.reason === 'quarantine_ledger') return true;
  if (request.reason !== 'overdue') return false;
  const ledger = String((request.evidence && request.evidence.ledger) || '');
  return !isDestLedgerPath(ledger);
}

/** The files a request's units name (the identity the reconcile matches rows by). Empty when it names none. */
function unitFiles(request) {
  const units = Array.isArray(request && request.units) ? request.units : [];
  return units.map((unit) => unit && unit.file).filter(Boolean).map(String);
}

function warn(logger, line) {
  if (logger && typeof logger.warn === 'function') logger.warn(line);
}

/**
 * Split the pass's requests into the list the planner may see and the stale re-mints this pass parks.
 *
 * @param {object[]} requests every request this pass read (already reconciled)
 * @param {{readAtTarget?: Function, logger?: object}} [deps]
 *   `readAtTarget` is the SAME at-target ledger reader the reconcile uses (`fix-landed.js#quarantineReaderAtTarget`
 *   bound to the landing target branch) — one read per pass, only when a candidate exists; `logger` the
 *   REPORT sink (one line when anything is deferred, or when the read could not be verified)
 * @returns {Promise<{kept: object[], deferred: string[], known: boolean}>} `kept` is the list to hand the
 *   planner (identical object references); `deferred` the ids parked this pass (empty when nothing was);
 *   `known` the reader's answer (`false` when no read was needed or the read proved nothing)
 */
async function deferUnliveQuarantineRequests(requests, { readAtTarget = null, logger = console } = {}) {
  const list = Array.isArray(requests) ? requests : [];
  const parked = { kept: list, deferred: [], known: false };
  const candidates = list.filter(isDeferCandidate);
  if (!candidates.length || typeof readAtTarget !== 'function') return parked;

  let read = null;
  try {
    read = await readAtTarget();
  } catch (error) {
    // REPORT: an at-target read that throws proves nothing — defer nothing this pass (the pre-existing
    // behaviour), so a target this build cannot read never withholds a request from the planner.
    warn(logger, `[quarantine-target-defer] the landing target could not be read; deferring nothing this pass (${error && error.message ? error.message : error})`);
    return parked;
  }
  if (!read || read.known !== true) {
    // REPORT: an unverified read (`known` false or absent) proves nothing — defer nothing this pass.
    warn(logger, '[quarantine-target-defer] the landing target ledger is unverified; deferring nothing this pass');
    return parked;
  }

  const active = new Set((Array.isArray(read.active) ? read.active : [])
    .map((row) => row && row.repoFile).filter(Boolean).map(String));
  const deferred = new Set();
  for (const request of candidates) {
    const files = unitFiles(request);
    if (!files.length) continue; // a request naming nothing is never called released
    if (files.some((file) => active.has(file))) continue; // a live row keeps it dispatchable
    deferred.add(String(request.id));
  }
  parked.known = true;
  parked.deferred = [...deferred];
  if (parked.deferred.length) {
    parked.kept = list.filter((request) => !request || !deferred.has(String(request.id)));
    logger.log(`[quarantine-target-defer] deferred ${parked.deferred.length} stale quarantine_fix request(s) not live at the landing target: ${parked.deferred.join(',')}`);
  }
  return parked;
}

exports.deferUnliveQuarantineRequests = deferUnliveQuarantineRequests;
exports.isDeferCandidate = isDeferCandidate;
exports.unitFiles = unitFiles;
