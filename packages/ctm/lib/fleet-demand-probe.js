'use strict';

// The ONE on-demand machine probe a fleet session list runs before it fans out.
//
// THE OBSERVED FAULT. On a hub that is not the coordinator — an "access hub" — the ambient
// probe scope is empty by design, so
// nothing ever refreshes a member row's health: a box learned with `health: 'unknown'` is
// skipped by `isDialable` forever, and a stale copied `reachable` (box-a, whose stored url is the
// HUB's `.localhost` ssh forward) is dialled at a dead address on every fan-out. The hub's own
// `/api/hub-bridge/status` was the only live channel, and it carried no roster.
//
// THE RULE. When someone actually OPENS a fleet list, the node probes — once, coalesced,
// bounded — exactly the rows it has no ambient reason to trust: enabled, non-self registry rows that
// are NOT in this node's own ambient session scope and whose `lastAttemptAt` is older than
// `MACHINE_STATS_STALE_MS` (0 = never probed = stale). The probe is the SAME `probeMachinesOnce` the
// ambient sweep runs, so it writes health, `last_attempt_at` and the LAN pin through one contract
// (lib/machine-registry/parts/01-probe-agent.js:889-968). `isDialable` is deliberately UNCHANGED.
// The demand probe is what writes the health, and only then does the fan-out dial.
//
// HARD RULES. Probes happen only while someone is looking (no new timer, no hub.enabled gate); at
// most ONE demand probe is in flight per process and concurrent callers SHARE that promise; none is
// started within `FLEET_DEMAND_PROBE_MIN_GAP_MS` of the last start; a throw or a timeout is REPORTED
// and the fan-out proceeds on the stored rows (a probe fault is never a failed list); the ambient
// session scope is read, never widened. One row shape is fenced out of the candidate set entirely —
// the relay-only peer row the signed peer lane already resolves by itself (`isPeerRelayOnlyRow`, and
// its note for the measured 4/4 regression that put the fence inside the rule).
//
// MODULE GRAPH. This module is a LEAF: it requires only the leaf lib/link-quality-wiring.js (low-connectivity
// budgets), so lib/fleet-session-lists.js can require
// it (and lib/hosted-sync-worker.js can be required by it through the server wiring) without closing a
// lib/** cycle (dependency-lint ceiling 0). The production `{probe, sessionScopeIds}` pair is
// REGISTERED here by server/parts/47-refresh-session.js — the one place that already holds the db, the
// per-target credential, the population runtime and the live control-link ids the ambient sweep is
// built from — and read lazily by `resolveFleetDeps`, so boot order is irrelevant.

/** The demand probe's own budget, in the units of the sweep's `timeoutMs`. */
const FLEET_DEMAND_PROBE_MS = 2_500;
/**
 * The per-machine dial timeout handed to the probe — strictly UNDER the budget above. Live: with
 * the per-machine timeout EQUAL to the budget, one powered-off box made every demand probe lose its own
 * race (`demand_probe_timeout`), so the list fanned out on the stored rows and a box that had just come
 * back read `skipped` until the NEXT list. Dials that settle before the budget let the list read the
 * health the probe just wrote; the 500 ms margin covers the sweep's own write-back.
 */
const FLEET_DEMAND_PROBE_DIAL_MS = 2_000;
// Low-connectivity: both budgets
// follow the probed boxes' measured RTO (4 RTO, ceiling 15 s); the two constants above stay the floors,
// and the dial stays strictly under the budget by the same 500 ms margin. lib/link-quality-wiring.js is
// itself a dependency leaf (env-flags, link-quality, relay-link-state), so this module adds no cycle.
const FLEET_DEMAND_PROBE_BUDGET = Object.freeze({ rtts: 4, ceilingMs: 15_000 });
const lqWiring = require('./link-quality-wiring');

/** `{dialMs, budgetMs}` for one probe over `ids` — the slowest measured box sets both. */
function demandProbeBudgets(ids) {
  const list = Array.isArray(ids) ? ids : [];
  const dialMs = list.reduce((max, id) => Math.max(max, lqWiring.linkBudgetMs(id, FLEET_DEMAND_PROBE_DIAL_MS, FLEET_DEMAND_PROBE_BUDGET)), FLEET_DEMAND_PROBE_DIAL_MS);
  const probeMs = list.reduce((max, id) => Math.max(max, lqWiring.linkBudgetMs(id, FLEET_DEMAND_PROBE_MS, FLEET_DEMAND_PROBE_BUDGET)), FLEET_DEMAND_PROBE_MS);
  return { dialMs, budgetMs: Math.max(probeMs, dialMs + (FLEET_DEMAND_PROBE_MS - FLEET_DEMAND_PROBE_DIAL_MS)) };
}
/** At most one demand probe STARTED per node per this window. */
const FLEET_DEMAND_PROBE_MIN_GAP_MS = 60_000;
/**
 * The ONE staleness window — `public/js/machine-pool-shared.js` `MACHINE_STATS_STALE_MS`
 * (3 × 60 000), the value the Machines page already labels a sample with. Deliberately the same
 * number, never a second constant: a row the UI calls stale is exactly a row a fleet list re-probes.
 */
const MACHINE_STATS_STALE_MS = 3 * 60_000;

/**
 * This row's last ATTEMPT stamp (hub clock, 0 = never probed). A row with no stamp, a zero
 * stamp or a non-numeric stamp counts as stale; `lastSeenAt` is deliberately NOT read — the
 * difference between "the hub tried" and "the box answered" is the whole point.
 */
function lastAttemptAtOf(row) {
  if (!row || typeof row !== 'object') return 0;
  return Number(row.lastAttemptAt === undefined || row.lastAttemptAt === null
    ? row.last_attempt_at
    : row.lastAttemptAt) || 0;
}

/** Older than the shared window — 0 (never probed) counts as stale. */
function isStaleAttempt(row, now) {
  const at = lastAttemptAtOf(row);
  if (!at) return true;
  return Number(now) - at > MACHINE_STATS_STALE_MS;
}

/** The module's ONE text read: a non-blank string, or ''. Never coerces a shape surprise into a word. */
function _text(value) {
  return value === undefined || value === null ? '' : String(value).trim();
}

/** A url list as the row carries it (an array, or `urls_json` still unparsed); never a non-list. */
function _addressList(value) {
  if (Array.isArray(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return []; // expected: a malformed urls_json names no dial address — it cannot exempt a row
    }
  }
  return [];
}

/** Does this row carry an address of its OWN to dial? `lib/member-dial-candidates.js` (a)/(b). */
function hasOwnDialAddress(row) {
  if (_text(row.url)) return true;
  if (_addressList(row.urls).some((url) => _text(url))) return true;
  const lanTls = row.lanTls && typeof row.lanTls === 'object' ? row.lanTls : null;
  return !!(lanTls && _text(lanTls.fingerprint));
}

/**
 * Is this row one the SIGNED PEER LANE already serves on its own — a pinned `peer.memberKey`, at
 * least one `peer.relayOrigins`, and NO dial address of its own?
 *
 * This is the ONE row a demand probe must not touch, and the reason is a measured regression
 * (tests-integration/fleet-relay-only-member.test.js, control 2/control 3/control 4 — red
 * with the first cut, green on main). `lib/hub-bridge-peer.js#peerCall` resolves such a
 * row's relay origins ITSELF (`peerCandidates` → `lib/member-dial-candidates.js` (c)) and never reads
 * the stored `url`, so a demand probe cannot make the row any more dialable — but it CAN make it
 * undialable. `probeMachinesOnce`'s dial-order rule persists the address the probe answered ON
 * (`lib/machine-registry/parts/01-probe-agent.js:937-965`: `urlMoved` → `upsertMachineRow`), and for a
 * relay-only row the address that answers is the member's RELAY ORIGIN, written together with the LAN
 * pin the member's own manifest advertises (`pinDue` → `lanTls`). The row is then re-pointed at the
 * relay origin and pinned to a private LAN url this hub cannot reach; `memberDialCandidates` orders
 * that pinned `lan` candidate AHEAD of every `relay` candidate. `lib/hub-bridge-peer.js` classifies a
 * PIN MISMATCH as PRE-WIRE (`PRE_WIRE_CODES` in `lib/dial-outcome.js`), so `peerCall` does NOT end on it — it
 * falls through to the next candidate. The terminal case is different: a first candidate that
 * BLACK-HOLES spends the whole call `budget` and settles as a `peer_deadline` (:605), which is NOT in
 * that pre-wire set, so `_outcomeUnknown` makes it FINAL — the working relay origin behind it is never
 * tried and the member's sessions vanish from the fleet list. It also breaks the hub proxy's own
 * missing-address path: `lib/remote-machine-proxy.js` only reports
 * `machine_unreachable`/`machine_url_missing` while the row has NO `url`
 * (:835), so re-pointing it turns that honest code into `peer_credential_missing`.
 *
 * A row WITH an address of its own is deliberately NOT excluded: that is the shape this exclusion exists for —
 * the peer-box rows carry a stale copied `.localhost` forward or a dead `url`, are dialled
 * directly, and the probe is exactly what re-points them at the address that actually answers.
 */
function isPeerRelayOnlyRow(row) {
  if (!row || typeof row !== 'object') return false;
  const peer = row.peer && typeof row.peer === 'object' ? row.peer : null;
  if (!peer || !_text(peer.memberKey)) return false;
  if (!_addressList(peer.relayOrigins).some((origin) => _text(origin))) return false;
  return !hasOwnDialAddress(row);
}

/**
 * The candidate rule, pure and exported for the unit tests: the enabled, non-self registry rows
 * that are NOT in this node's ambient session scope and whose last attempt is stale, in row order.
 *
 * The session scope is read live through `sessionScopeIds()` — the SAME union the ambient sweep is
 * scoped to (`lib/hosted-sync-worker.js` `resolveSessionScope`: population ∪ live reach links ∪ live
 * control links ∪ coordinator roster). A row inside it is already refreshed on the node's own cadence,
 * so demand-probing it would be duplicated work; an unreadable/absent scope excludes nothing (it can
 * only ADD demand work, never silence a row a reader is waiting on).
 *
 * Rows the peer lane already serves (`isPeerRelayOnlyRow`) are excluded — see its own note for the
 * measured regression that made that exclusion part of the rule rather than an optimisation.
 */
function demandCandidateIds(rows, { sessionScopeIds, selfInstanceId, now } = {}) {
  const scope = new Set();
  if (typeof sessionScopeIds === 'function') {
    try {
      const ids = sessionScopeIds();
      if (Array.isArray(ids)) for (const id of ids) if (typeof id === 'string' && id) scope.add(id);
    } catch {
      /* expected: an unreadable ambient scope excludes nothing — the rows are still demand candidates */
    }
  }
  const self = String(selfInstanceId === undefined || selfInstanceId === null ? '' : selfInstanceId);
  const out = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || typeof row !== 'object') continue;
    if (row.enabled === false || row.enabled === 0) continue; // the fan-out's own `isDialable` fence
    if (isPeerRelayOnlyRow(row)) continue; // The signed peer lane already serves it — see above
    const id = String(row.instanceId === undefined || row.instanceId === null ? '' : row.instanceId);
    if (!id || id === self) continue;
    if (scope.has(id)) continue;
    if (!isStaleAttempt(row, now)) continue;
    out.push(id);
  }
  return out;
}

/**
 * Race one probe promise against the demand budget. Resolves `{value}`/`{error}`/`{timedOut}`
 * — it NEVER rejects and never leaves a rejection unattached (a probe that rejects AFTER its timeout
 * already has a handler on it here).
 */
function raceDemandBudget(promise, ms, setTimeoutFn, clearTimeoutFn) {
  return new Promise((resolve) => {
    let timer = null;
    let settled = false;
    const settle = (outcome) => {
      if (settled) return;
      settled = true;
      if (timer) {
        try { clearTimeoutFn(timer); } catch { /* expected: a timer already gone is not a probe fault */ }
      }
      resolve(outcome);
    };
    timer = setTimeoutFn(() => settle({ timedOut: true }), ms);
    Promise.resolve(promise).then((value) => settle({ value }), (error) => settle({ error }));
  });
}

/** REPORT the one-line fault through the caller's sink (lib/fleet-session-lists.js's own warn). */
function reportFault(d, what, error) {
  if (typeof d.report !== 'function') return;
  try {
    d.report(what, error);
  } catch {
    /* expected: a reporting fault must never fail the fan-out the probe was decorating */
  }
}

/**
 * Run ONE demand probe over `ids`, inside the budget. Never rejects: a throw, a rejection and a
 * timeout are all REPORTED, and the caller's fan-out proceeds on the stored rows.
 *
 * The budget timer comes from the CALLER (`d.setTimeoutFn`/`d.clearTimeoutFn` — always resolved by
 * `lib/fleet-session-lists.js#resolveFleetDeps`, whose single `setTimeout` site is the registered
 * `packages/ctm/lib/fleet-session-lists.js:setTimeout#1` recovery-timer surface; the deadline
 * is injectable so the unit tests drive it). This module deliberately owns NO timer literal of
 * its own, so the fleet list's timer surfaces stay exactly the ones already registered. A caller that
 * resolved neither is REPORTED and skipped rather than awaited unbounded — a request is never held
 * open by a probe nothing can bound.
 */
async function runDemandProbe(ids, d) {
  if (typeof d.setTimeoutFn !== 'function' || typeof d.clearTimeoutFn !== 'function') {
    reportFault(d, 'skipped (no timer deps)', new Error('demand_probe_timer_unavailable'));
    return;
  }
  let outcome = null;
  const { dialMs, budgetMs } = demandProbeBudgets(ids);
  try {
    outcome = await raceDemandBudget(d.probe(ids, dialMs), budgetMs, d.setTimeoutFn, d.clearTimeoutFn);
  } catch (error) {
    // REPORT: a probe that throws SYNCHRONOUSLY is one fault, never a failed list.
    reportFault(d, 'threw', error);
    return;
  }
  if (outcome.timedOut) reportFault(d, `exceeded ${budgetMs}ms`, new Error('demand_probe_timeout'));
  else if (outcome.error) reportFault(d, 'failed', outcome.error);
}

/**
 * The coalesced demand probe. `d` carries `{ probe(ids, timeoutMs), rows(), sessionScopeIds(),
 * now(), report(what, error)?, setTimeoutFn?, clearTimeoutFn? }` — every one injectable, so the unit
 * tests drive a fake probe and a fake clock and never touch the network.
 *
 * Returns a promise that resolves when the probe settled, timed out or was skipped. Concurrent
 * callers within one probe receive the SAME promise (at most one in flight per process); a caller
 * inside `FLEET_DEMAND_PROBE_MIN_GAP_MS` of the last START is a no-op. No probe is wired (a pure
 * unit caller, or a node that never registered a production context) ⇒ no demand work at all.
 */
function createDemandProbe() {
  let inflight = null;
  let lastStartAt = null;

  const demandProbe = (d = {}) => {
    if (typeof d.probe !== 'function') return Promise.resolve();
    if (inflight) return inflight; // Concurrent callers SHARE the one in-flight probe
    const now = Number(typeof d.now === 'function' ? d.now() : Date.now()) || 0;
    if (lastStartAt !== null && now - lastStartAt < FLEET_DEMAND_PROBE_MIN_GAP_MS) {
      return Promise.resolve(); // None started within the gap
    }
    let ids = [];
    try {
      ids = demandCandidateIds(
        typeof d.rows === 'function' ? d.rows() : [],
        { sessionScopeIds: d.sessionScopeIds, selfInstanceId: selfIdOf(d), now },
      );
    } catch (error) {
      // REPORT: an unreadable registry read is one fault; the fan-out still runs on what it holds.
      reportFault(d, 'candidates failed', error);
      return Promise.resolve();
    }
    if (!ids.length) return Promise.resolve();
    lastStartAt = now;
    const run = runDemandProbe(ids, d);
    inflight = run;
    const release = () => { if (inflight === run) inflight = null; };
    run.then(release, release);
    return run;
  };

  return {
    demandProbe,
    /** Test/host seam: forget the in-flight promise and the gap stamp. */
    reset() {
      inflight = null;
      lastStartAt = null;
    },
    /** Test/host seam: `{ inFlight, lastStartAt }` — read-only, for the gap assertions. */
    state() {
      return { inFlight: !!inflight, lastStartAt };
    },
  };
}

/** The node's own id, read from the resolved local identity (`resolveFleetDeps`' own source). */
function selfIdOf(d) {
  if (typeof d.selfInstanceId === 'function') {
    try { return String(d.selfInstanceId() || ''); } catch { return ''; /* expected: an unready identity never blocks a probe */ }
  }
  if (typeof d.localIdentity === 'function') {
    try { return String((d.localIdentity() || {}).instanceId || ''); } catch { return ''; /* expected: an unready identity never blocks a probe */ }
  }
  return String(d.selfInstanceId || '');
}

// The process-wide instance the fleet module runs by default: its in-flight promise and its 60 s
// gap stamp are process state on purpose ("at most one demand probe in flight per node").
const defaultDemandProbe = createDemandProbe();

// The production `{probe, sessionScopeIds}` pair, registered ONCE at boot by
// server/parts/47-refresh-session.js and read lazily per fleet request. null until wired: a node that
// never registered one does no demand work at all (never a fabricated probe).
let _production = null;

/** Boot wiring (server/parts/47-refresh-session.js): `{probe, sessionScopeIds}`, or null to clear. */
function configureProduction(context) {
  _production = context && typeof context === 'object' ? context : null;
}

/** The registered production pair, or null. Read per request, so boot order never matters. */
function productionContext() {
  return _production;
}

module.exports = {
  FLEET_DEMAND_PROBE_MS,
  FLEET_DEMAND_PROBE_DIAL_MS,
  FLEET_DEMAND_PROBE_BUDGET,
  demandProbeBudgets,
  FLEET_DEMAND_PROBE_MIN_GAP_MS,
  MACHINE_STATS_STALE_MS,
  lastAttemptAtOf,
  isStaleAttempt,
  // The candidate fence, exported so a unit test can pin the peer-lane exclusion on its own.
  isPeerRelayOnlyRow,
  hasOwnDialAddress,
  demandCandidateIds,
  raceDemandBudget,
  createDemandProbe,
  // The process-wide instance lib/fleet-session-lists.js runs when the caller injects none.
  demandProbe: defaultDemandProbe.demandProbe,
  resetDemandProbeState: defaultDemandProbe.reset,
  configureProduction,
  productionContext,
};
