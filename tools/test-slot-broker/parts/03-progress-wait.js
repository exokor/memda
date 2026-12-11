'use strict';
const path = require('node:path');
// The ONE read of the CTM_TEST_GROWTH_WAIT_LOCAL switch lives in the pure policy both the pure
// policy and the broker already require, exactly like brokerPriorityEnabled
// (tools/test-admission-policy.js).
const P = require('../../test-admission-policy');

// The PROGRESS-WAIT classifier.
//
// WHY. A test-slot request has a 120 s admission budget (`admissionTimeoutMs`) that a FEW local waits
// restart, because they are not a sign the host is stuck: a same-tenant cap refusal
// (init/02.js#_acquireGlobal, `registered === false`), an idle-gated poll (`!willing`) and a deferral
// to a SIBLING phase of the same gate run (sibling-family.js#isSiblingDeferral) all reset the clock.
// One local wait was still missing: a gate whose FAMILY is already running -- it holds a lease and
// asks for more -- was charged the full 120 s whenever a verifier or another gate held the head, so
// the gate expired and reported INCONCLUSIVE even though its own run was making progress. Rule
// names the missing class: after a registered, willing poll that got NO lease and whose selection was
// not this request, the poll is a PROGRESS WAIT when EITHER
//
//   (a) the requester's FAMILY already holds >= 1 granted lease (`familyHoldsLease` below), or
//   (b) the requester is interactive and it was deferred to an interactive reserve row while the
//       interactive reserve is ARMED (`_lastSelection.reserve > 0`).
//
// WHY (b) NARROWS THE RULE. The rule states (b) as "the requester is interactive and the selected
// head is an interactive row", pointing at `_lastSelection.selectedInteractive`. A
// literal reading ALSO covers a queued, protected INTERACTIVE head on a host whose reserve is 0 --
// which is exactly the fixture of the existing test ("a foreign-family queued head
// still consumes the budget"): there the waiter is interactive, `selectedInteractive` is true, but
// `reserve` is 0 (capacity 1 clamps R to 0), and the test asserts the budget is still consumed.
// Requiring the reserve to be ARMED keeps that existing test green (an existing test outranks a
// contrary note) and is what "the selected head is an interactive row HOLDING THE LAST RESERVE SLOT"
// means: inside the interactive reserve band, the interactive holders are the progressing work that will
// release. Outside the band (reserve 0) an interactive-vs-interactive wait is ordinary host
// contention and is still charged the budget, exactly as before.
//
// WIRING. Required by parts/01-project-observed.js (which init/02.js already loads as
// `projectObserved`) and re-exported there, the same route parts/02-ceilings.js is wired. The split
// entry loader (tools/test-slot-broker.js) is NEVER hand-edited.

// The cpu slots currently held by leases of THIS broker's own FAMILY. One numbered claim dir is one
// cpu slot -- the same unit `_queueAllocations` sums into usedCpu -- and each claim's owner.json
// carries the family stamp (init/02.js#_claimDir). Read through the broker's own `_readOwner`, exactly
// like parts/02-ceilings.js#interactiveHeldCpu, so an absent (null) or unreadable (the UNREADABLE
// sentinel, which carries no integer pid and no family) stamp is never counted as a holder -- never an
// implicit "held" guess. A family is required: an ordinary session/nightly has none, so it is never a
// progress wait by (a). Pure given the broker's fs; never throws.
//
// WHY A FRESH SCAN and not `siblingHolds`/`allocations`. `siblingHolds`
// (init/02.js#_fairAttempt) is the closest per-poll signal, but it is TENANT-DIFFERENTIATED: a
// same-tenant lease of the requester's own family does NOT set it (sibling-family.js#holderIsSibling
// requires `record.tenantId !== tenantId`), and the family lease in question IS held by the requester's own
// tenant, so `siblingHolds` cannot stand in. `allocations` is keyed by tenantId and carries no family
// at all. So (a) needs its own family-keyed read of the claim dirs.
function familyHoldsLease(broker) {
  if (!broker || typeof broker.dir !== 'string' || typeof broker._readOwner !== 'function') return false;
  const family = broker.family;
  if (typeof family !== 'string' || family.length === 0) return false;
  const fsImpl = broker.fs || require('node:fs');
  let entries = [];
  try { entries = fsImpl.readdirSync(broker.dir); } catch { /* expected: a broker dir removed between polls holds no family lease -- report false, never a throw */ return false; }
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    const owner = broker._readOwner(path.join(broker.dir, entry, 'owner.json'));
    if (!owner || typeof owner !== 'object') continue; // absent (null) or the UNREADABLE sentinel (a non-object, no `family`)
    if (owner.family === family) return true;
  }
  return false;
}

// True when a registered, willing poll that got no lease is a LOCAL progress wait. `selection`
// is `_lastSelection`; the caller has already matched its requestId. Pure and non-throwing: an
// unreadable/absent selection is never a progress wait, and the switch off (`'0'`) is exactly
// today's behaviour -- no wait classified here, so every wait consumes the admission budget.
function isProgressWait({ selection, familyHoldsLease: familyLease, requesterInteractive, env = process.env } = {}) {
  if (!P.growthWaitLocalEnabled(env)) return false;
  if (!selection || typeof selection !== 'object') return false;
  if (selection.mine === true) return false; // The selection was NOT this request
  if (selection.siblingDeferral === true) return false; // already a sibling deferral, never double-classified
  if (familyLease === true) return true; // (a) this run's family already holds a granted lease
  return requesterInteractive === true && selection.selectedInteractive === true && selection.reserve > 0; // (b) interactive vs the armed reserve
}

module.exports = { familyHoldsLease, isProgressWait };
