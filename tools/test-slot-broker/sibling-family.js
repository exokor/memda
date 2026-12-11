'use strict';

// The SIBLING-FAMILY admission rule. Extracted from tools/test-slot-broker/init/02.js --
// which is under a file-size freeze -- so the rule keeps its full explanation without growing that
// file. init/02.js requires this module and owns only the call sites.
//
// WHY THE RULE EXISTS. With CTM_GATE_OVERLAP_GROUPS default ON (tools/test-gate.sh), a later
// group's phases are launched while earlier groups still hold the gate's slot reservation. Every slot
// request a single gate RUN makes carries that run's FAMILY id (tools/test-gate.sh exports
// CTM_TEST_SLOT_FAMILY once; tools/test-broker-context.js#familyOf persists it on the registered
// context; tools/test-slot-broker/init/02.js stamps it on every queue row and every physical claim). So
// a phase that waits behind a SIBLING phase of its OWN run -- another TENANT, SAME family -- is a
// LOCAL wait, exactly like the same-tenant cap refusal the broker already treats that way: the admission
// clock restarts and the poll is counted as `siblingDeferrals`, instead of consuming the 120 s
// admission budget. A deferral to a FOREIGN- or no-family tenant is UNCHANGED and still consumes the
// budget, and the hard host-saturation ceiling still bounds an unbroken idle-gated run. A
// sibling's lease remains bounded by DEFAULT_MAX_LEASE_AGE_MS, so the wait ends when the sibling
// releases and never times out.
//
// WHY HERE AND NOT in tools/test-admission-policy.js. The rule has TWO halves, and it needs both: the
// selected QUEUED head's family (a sibling that has registered its request but not yet been granted)
// AND the PHYSICAL holders' families (a sibling that already holds the capacity this waiter cannot
// fit). The pure policy module sees only the request rows -- never the claim directories -- so half
// the rule could not live there, and splitting one rule across two modules would let the halves
// disagree. The policy module is therefore left byte-identical to base.
const { familyOfRegisteredContext } = require('../test-broker-context');
// The ONE writer of an EXPIRY row. Required HERE, at the single throw site below,
// so the run record learns a phase expired without init/02.js -- frozen and owned elsewhere -- naming
// the module. The require is inert outside a gate (admission-log is a no-op unless its env var is set).
const admissionLog = require('./admission-log');

// The FAMILY of the gate RUN this broker serves ('gate-<pid>-<ms>', tools/test-gate.sh), or null for an
// ordinary session/nightly. The owner's non-empty STRING wins; otherwise the family recorded on the
// context registered under this runId is the single source of identity -- the same owner-then-context
// fallback `role` already uses, never a weaker or guessed one.
function resolveFamily(owner, dir, runId, fsImpl) {
  const owned = owner && owner.family;
  return typeof owned === 'string' && owned ? owned : familyOfRegisteredContext(dir, runId, fsImpl);
}

// True when a holder RECORD was stamped by this run: it names this run's non-empty family. `family`
// is already known non-empty, so a record with no family (an ordinary session holder, or the
// UNREADABLE sentinel, which carries no fields) can never match. This is the TENANT-AGNOSTIC core:
// the host broker's PHYSICAL claim carries a tenantId as well, but a nested reservation's LOGICAL
// claim (tools/test-slot-delegation/parts/02-release-loan.js) does not -- its whole pool is one
// issuer's, so the family alone decides. Both halves of the rule share this predicate.
function familyHolderIsSibling(record, family) {
  return !!family && !!record && record.family === family;
}

// True when a PHYSICAL holder record is a SIBLING phase: another tenant of this run's non-empty
// family (its claim names a DIFFERENT tenant than the waiter's).
function holderIsSibling(record, family, tenantId) {
  return familyHolderIsSibling(record, family) && record.tenantId !== tenantId;
}

// True when THIS poll was deferred to a sibling: either the selected QUEUED head is one, or a sibling
// physically holds the capacity this waiter cannot fit. `siblingHolds` is the scan's result over the
// claim directories; the `selected` term is the queued-head half.
function isSiblingDeferral({ selected, family, tenantId, siblingHolds }) {
  return siblingHolds === true
    || (!!selected && !!family && selected.tenantId !== tenantId && selected.family === family);
}

// The live admission counters acquire() publishes (test observability, and error.details at a
// timeout), in ONE place so the sibling counter can never be missing from one of them. `progressWaits`
// is appended as the LAST parameter so an existing caller that omits it keeps producing
// the same object it did before (the field reads `undefined`, exactly like the sibling counter did
// when IT was added).
function acquireStats(requestId, polls, lockMisses, tenantCapDeferrals, siblingDeferrals, idleGated, progressWaits) {
  return { requestId, polls, lockMisses, tenantCapDeferrals, siblingDeferrals, idleGated, progressWaits };
}

// The `code`-carrying admission-timeout error, with the details payload both timeout paths share (the
// idle-gated hard ceiling and the admission-budget expiry), so "last attempt" can never disagree
// between them. `now` is the caller's single clock read for this throw.
function admissionTimeoutError({ message, now, acquireStartedAt, started, polls, lockMisses, tenantCapDeferrals, siblingDeferrals, idleGated, capacity, lastWhyInfo, reason }) {
  // This is the ONE place a phase gives up, so it is where the run record's `expired` fact is
  // written. The phase is not a broker argument -- the gate exports CTM_GATE_ADMISSION_PHASE for the
  // wrapper (tools/test-gate.sh#run_phase_member) and admission-log resolves it from the environment.
  // recordAdmissionExpiry NEVER throws and is inert when CTM_GATE_ADMISSION_LOG is unset, so this can
  // never change what the timeout does; it only records that it happened.
  admissionLog.recordAdmissionExpiry({ waitedMs: now - acquireStartedAt, reason });
  const error = new Error(message);
  error.code = 'TEST_RESOURCE_ADMISSION_TIMEOUT';
  Object.defineProperty(error, 'details', {
    value: {
      waitedMs: now - acquireStartedAt,
      admissionMs: now - started,
      polls, lockMisses, tenantCapDeferrals, siblingDeferrals, idleGated,
      capacity,
      usedCpu: lastWhyInfo.usedCpu,
      rows: lastWhyInfo.rows,
      tenantRows: lastWhyInfo.tenantRows,
      stalePids: lastWhyInfo.stalePids,
      lastWhy: lastWhyInfo.why,
      reason,
    },
  });
  return error;
}

// The periodic `[slot-broker] waiting …` line. The ONE formatting helper, so the sibling counter is
// always printed beside the tenant-cap counter and the frozen broker file keeps only the call.
//
// The line names the TRUE ceilings, not the port-slot capacity alone. `capacity 15` read as
// `usedCpu 18/15` for a port-LESS waiter, which looked over a limit it was never under. `cpu` is the
// port-less ceiling (parts/02-ceilings.js), `ports` the port-bearing one (MAX_PORT_SLOTS) and
// `reserve` the interactive reserve R (parts/02-ceilings.js#interactiveReserveSlots). The
// counter tail is unchanged. The `progress waits` counter is appended to the same tail, AFTER
// `idle-gated polls`: the natural place is "beside sibling deferrals", but the existing ceiling test
// (tests/test-slot-broker-ceilings.test.js) pins the tail `sibling deferrals N, idle-gated
// polls N` as a contiguous match, so the new counter goes at the tail's end rather than between them
// (an existing test outranks the request). It defaults to 0 when a caller omits it.
function waitLine({ role, cpuCeiling, portCeiling, interactiveReserve, usedCpu, memoryBudgetBytes, holders, waitedS, admissionClockS, lockMisses, tenantCapDeferrals, siblingDeferrals, idleGated, progressWaits, why, clockState, landingNote, deadHint }) {
  return `[slot-broker] waiting for a host slot (role ${role || 'session'}; cpu ${usedCpu ?? '?'}/${cpuCeiling ?? '?'} (ports ${portCeiling ?? '?'}, reserve ${interactiveReserve ?? 0}); memory budget ${memoryBudgetBytes}; holders: ${holders}; waited ${waitedS}s (admission clock ${admissionClockS}s); lock misses ${lockMisses}, tenant-cap deferrals ${tenantCapDeferrals}, sibling deferrals ${siblingDeferrals}, idle-gated polls ${idleGated}, progress waits ${progressWaits ?? 0}; ${why}; ${clockState}${landingNote}${deadHint})\n`;
}

module.exports = { resolveFamily, familyHolderIsSibling, holderIsSibling, isSiblingDeferral, acquireStats, admissionTimeoutError, waitLine };
