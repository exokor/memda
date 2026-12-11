'use strict';
const os = require('node:os');
const path = require('node:path');
// The pure policy owns the reserve arithmetic and the interactive test; this module is the ONE
// place the broker reads them through, so no admission rule is duplicated here.
const P = require('../../test-admission-policy');

// The broker's TWO cpu ceilings, in ONE module so every reporter -- the
// wait line (sibling-family.js#waitLine), the timeout refusal (parts/01-project-observed.js
// #formatAdmissionFailure / #admissionExpiredMessage) and `status --json` (init/02.js) -- names the
// same pair.
//
// `HostSlotBroker.capacity` (init/02.js) is the PORT-BEARING ceiling: the constructor clamps it to
// MAX_PORT_SLOTS = 15, because every slot it hands out is pinned to a unique 64-port block. A
// port-LESS lease (pure/filesystem/sqlite-writer) carries no port block, so `capacityFor({ ports:
// false })` lets it grow to the host's physical core count. Reporting ONLY the port ceiling made a
// port-less wait read `usedCpu 18/15` -- a number past a ceiling the row was never bounded by -- so
// every line now names BOTH ceilings and the interactive reserve.
//
// WIRING: this module is required by parts/01-project-observed.js (which init/02.js already loads as
// `projectObserved`) and re-exported there. The split entry loader (tools/test-slot-broker.js) is
// NEVER hand-edited; the plan that would declare a new part cannot be re-applied here (its
// sourceSha256 is the pre-split monolith, which the entry no longer is), so the part is wired through
// its sibling instead.

// The interactive reserve R for a port-less cpu ceiling C. The pure
// policy (tools/test-admission-policy.js#interactiveReserveSlots) owns the arithmetic and the
// CTM_TEST_INTERACTIVE_RESERVE switch; this thin wrapper is the ONE source every reporter calls, so
// the reserve is computed once and never re-derived per format string. Default ON: unset/'' means
// max(2, floor(C/5)); the literal '0' disables; another integer overrides.
function interactiveReserveSlots(cpuCeiling, env = process.env) {
  return P.interactiveReserveSlots(cpuCeiling, env);
}

// The PORT-LESS cpu ceiling. A broker-like object answers through its own `capacityFor({ports:false})`
// -- the very method `fits`/`eligible` consult (init/02.js) -- so the reported ceiling can never
// disagree with the admission arithmetic. Anything else falls back to the host's available
// parallelism, floored at 1. Pure and non-throwing.
function cpuCeilingFor(broker, { availableParallelism = os.availableParallelism } = {}) {
  try {
    if (broker && typeof broker.capacityFor === 'function') {
      const value = broker.capacityFor({ ports: false });
      if (Number.isSafeInteger(value) && value >= 1) return value;
    }
    const value = typeof availableParallelism === 'function' ? availableParallelism() : availableParallelism;
    return Number.isSafeInteger(value) && value >= 1 ? value : 1;
  } catch {
    /* expected: a broker whose capacityFor throws cannot lower a refusal -- report the bare floor */
    return 1;
  }
}

// The per-row cpu ceiling `fits`/`eligible` compare a row's vector against. An
// INTERACTIVE row (no landing role, not background) competes against the full port-less ceiling C;
// every other row (verifier/train/landing/admission-lint, or a background tenant) is capped at C - R,
// so the R reserve slots stay free for interactive work at all times. The port-bearing term in `fits`
// is unchanged for every row.
function admissionCeiling(broker, item) {
  const C = cpuCeilingFor(broker);
  return P.isInteractive(item) ? C : C - interactiveReserveSlots(C);
}

// The cpu slots currently held by INTERACTIVE leases. One numbered claim dir is one cpu
// slot -- the same unit `_queueAllocations` sums into usedCpu -- and each claim's owner.json carries
// the role/background stamp (init/02.js#_claimDir). Reads through the broker's own `_readOwner` when
// present, so an absent stamp (null) or an unreadable/foreign one (the UNREADABLE sentinel, which
// carries no integer pid) is never counted as an interactive holder -- never an implicit "held" or
// "free" guess. Pure given the broker's fs.
function interactiveHeldCpu(broker) {
  if (!broker || typeof broker.dir !== 'string' || typeof broker._readOwner !== 'function') return 0;
  const fsImpl = broker.fs || require('node:fs');
  let entries = [];
  try { entries = fsImpl.readdirSync(broker.dir); } catch { /* expected: a broker dir removed between polls holds no interactive lease -- report zero, never a throw */ return 0; }
  let held = 0;
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    const owner = broker._readOwner(path.join(broker.dir, entry, 'owner.json'));
    if (!owner || !Number.isSafeInteger(owner.pid)) continue; // absent (null) or UNREADABLE (no pid)
    if (P.isInteractive({ role: owner.role === undefined ? null : owner.role, background: owner.background })) held += 1;
  }
  return held;
}

// The reserve a broker ARMS for one admission attempt. The reserve is defined
// as the band `usedCpu >= C - R`, and the verifier's strict precedence is kept OUTSIDE it, so this
// is 0 until the host actually reaches the non-interactive cap and R once it does. `fits`/`eligible`
// (admissionCeiling above) cap a non-interactive row at C - R whether or not the reserve is armed --
// they simply never bind below the cap. Reporting keeps naming the configured R.
function armedReserve(broker, usedCpu) {
  const C = cpuCeilingFor(broker);
  const R = interactiveReserveSlots(C);
  return Number.isFinite(usedCpu) && usedCpu >= C - R ? R : 0;
}

// A broker whose OWN row is interactive is willing WITHOUT an idle sample while the last
// selection reported a free reserve slot. The reserve exists because the host is busy, so gating it
// on a fresh idle sample would defeat it. Uses the broker's RESOLVED role (never owner.role -- a
// runner that resolved a context registers as that role) and its background stamp.
function interactiveSelfWilling(broker) {
  if (!broker || broker.role || (broker.owner && broker.owner.background === true)) return false;
  const sel = broker._lastSelection;
  return !!sel && sel.interactiveHeld < sel.reserve;
}

// Stamp the two ceilings onto an admission error so its ONE shared formatter
// (parts/01-project-observed.js#formatAdmissionFailure) can render `usedCpu N/cpuCeiling (ports M)`
// without the timeout builder (sibling-family.js#admissionTimeoutError) growing a field. Returns the
// SAME error, so a throw site reads `throw stampCeilings(admissionTimeoutError({...}), this)`. Never
// throws: a frozen or non-extensible error keeps its own message and the formatter falls back.
function stampCeilings(error, broker) {
  try {
    if (error && typeof error === 'object') {
      const cpuCeiling = cpuCeilingFor(broker);
      error.cpuCeiling = cpuCeiling;
      error.portCeiling = broker && Number.isSafeInteger(broker.capacity) ? broker.capacity : cpuCeiling;
      error.interactiveReserve = interactiveReserveSlots(cpuCeiling);
    }
  } catch {
    /* expected: a frozen/non-extensible error keeps its own message; the formatter falls back */
  }
  return error;
}

module.exports = { interactiveReserveSlots, isInteractive: P.isInteractive, admissionCeiling, armedReserve, interactiveHeldCpu, interactiveSelfWilling, cpuCeilingFor, stampCeilings };
