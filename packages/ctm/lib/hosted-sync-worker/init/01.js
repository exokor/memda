'use strict';
const S = require('../state');
const resolvePopulation = require('../parts/02-resolve-population');
const makeCatalog = require('../parts/03-make-catalog');
const RESUME_SWEEP_DELAY_MS = 3000;
const POPULATION_NOT_ADMITTED = 'population_not_admitted';
const POPULATION_PROTOCOL_SUPERSEDED = 'population_protocol_superseded';




{ const __split_t = require('../../owner-mutation-disposition'); S.dispatchOwnerMutation = __split_t.dispatchOwnerMutation; }
{ const __split_t = require('../../sync-push'); S.MAX_BATCH_BYTES = __split_t.MAX_BATCH_BYTES; S.jsonByteLength = __split_t.jsonByteLength; S.batchEntriesByBytes = __split_t.batchEntriesByBytes; }
// The machine registry's liveness probe
// rides THIS tick rather than owning a timer, so the hub keeps exactly one outbound cadence.
S.machineRegistry = require('../../machine-registry');
// The sweep-verdict log's rate
// limiter. A leaf (host-suspend-watch only), so this edge adds no lib/** cycle.
S.machineHealthGrace = require('../../machine-health-grace');
// The v2 brain replica rides
// the SAME tick for the SAME members — membership is pairing (the registry), so `CTM_SYNC_PEERS`
// plays no part in the memory domains. The round is a leaf here (machine-registry only), so this
// edge adds no lib/** cycle.
S.memorySync = require('../../memory-sync');
// The
// bounded population runtime. This worker is the ONLY production timer that rides the ambient
// engines (probe sweep, catalog refresh, fleet reconcile, brain round), so it is the one place that
// must hand every one of them an EXPLICIT admitted-target scope — never the whole registry.
S.populationRuntime = require('../../population-runtime');
// The host resume
// detector. Both sweep loops below subscribe to it, so a wake gets one immediate tick instead of
// waiting for the 15 s cadence; a leaf (error-sink only), so this edge adds no lib/** cycle.
S.hostSuspendWatch = require('../../host-suspend-watch');
// Fix: a sync peer row is a `<name>.localhost:<port>` SSH/tailnet forward. Its listener is
// this host's loopback, but the name does not resolve here (measured ENOTFOUND), so `_jsonFetch` —
// the one dial of a peer URL in this file — rewrites the dial target. A leaf (no IO, no DNS).
{ const __split_t = require('../../loopback-dial'); S.loopbackDialUrl = __split_t.loopbackDialUrl; }
// Both peer sync legs (poll/push) default their transport to `meshFetch` — the global
// `fetch` with no active env proxy (today's behaviour), `directFetch` once one is, so a peer dial is
// never hairpinned through a user's proxy. An injected `options.fetch` is untouched.
{ const __split_t = require('@memda/shared/network/egress-proxy'); S.meshFetch = __split_t.meshFetch; }


// How long after a host resume a sweep loop waits before its extra tick. The forward
// recycle is what this waits for: it polls the LAN for up to 10 s, and a tick fired AT the
// wake would probe — and cache — exactly the addresses that recycle is about to replace. Same value
// as bin/box-forward.js's own post-resume settle.

S.DEFAULT_GAP_BACKOFF_MS = 5 * 60 * 1000;

// The named result a legacy env peer gets when its pinned id is not a current bulk-replica
// recipient. A skip is safe (nothing is dialled, nothing is marked delivered) and it is REPORTED.

// The named result a legacy env peer gets while a CONFIGURED population is served by the
// native data producer. The old bidirectional env poll/push loop is superseded — it is never run
// beside the native feed (that would duplicate the same data and pull a standby's native feed back).


/** The empty, fail-closed population: every selector answers "nothing is admitted". */
S.EMPTY_POPULATION = Object.freeze({
  admittedPeerIds: () => [],
  isAdmittedPeer: () => false,
  bulkReplicaPeerIds: () => [],
  isBulkReplicaPeer: () => false,
});

// The hub-role LIFECYCLE reconciler. It rides THIS
// worker's EXISTING cadence — one call per tick, in BOTH the peers loop and the machines-only loop,
// and even when the ambient scope is empty or the role is unconfigured — so a restart resumes a
// durable `promoting`/`degraded`/`draining` operation with no second timer and no per-machine loop.
//
// Production injects the singleton (`server/parts/47-refresh-session.js`); a standalone/test caller
// gets this NOOP, so a caller that never configured a lifecycle controller can never start a role
// transition by accident.
S.NOOP_HUB_ROLE_RECONCILER = Object.freeze({
  reconcileOnce: () => Promise.resolve({ ok: true, action: 'none', reason: 'not_configured' }),
});

// The coordinator-switch RECONCILER (lib/coordinator-switch-reconciler.js) rides the same
// cadence — one `tickOnce()` per `_sweepMachines` pass, in BOTH loop variants. Unlike the lifecycle
// reconciler above, its PRODUCTION default is the real module singleton, not a NOOP: this file wires
// it here rather than through server/parts, and the switch is already gated by its own flag
// (lib/coordinator-switch-flag) INSIDE `tickOnce`, which answers `{ran:false}` before any store read
// or forward while the flag is off. This NOOP is only the fallback for a malformed injection.
S.NOOP_SWITCH_RECONCILER = Object.freeze({
  tickOnce: () => Promise.resolve({ ran: false, reason: 'not_configured' }),
});

S.__module.exports = {
  parseSyncPeers: resolvePopulation.parseSyncPeers,
  syncEnabledByConfig: resolvePopulation.syncEnabledByConfig,
  // The post-resume sweep delay — exported so the loop-resume test asserts the rule
  // rather than a number copied out of it.
  RESUME_SWEEP_DELAY_MS,
  pollSyncPeerOnce: resolvePopulation.pollSyncPeerOnce,
  pushSyncPeerOnce: resolvePopulation.pushSyncPeerOnce,
  startHostedSyncWorker: makeCatalog.startHostedSyncWorker,
  // The named superseded-protocol skip, and the producer resolver, exported so the native
  // hook is testable without booting a worker.
  POPULATION_PROTOCOL_SUPERSEDED,
  POPULATION_NOT_ADMITTED,
  resolvePopulationData: resolvePopulation._resolvePopulationData,
  // The history resolver is exported so the second producer's hook is testable
  // without booting a worker.
  resolvePopulationHistory: resolvePopulation._resolvePopulationHistory,
  // The optional known-legacy-node exception resolver, exported so the env-loop admission rule is
  // testable without booting a worker.
  resolveLegacySyncAllowance: resolvePopulation._resolveLegacySyncAllowance,
  // Exported so the lifecycle wiring is testable without booting a worker.
  resolveHubRoleReconciler: resolvePopulation._resolveHubRoleReconciler,
  // The coordinator-switch reconciler resolver, exported so the switch wiring is testable
  // without booting a worker (and without the flag module being on).
  resolveSwitchReconciler: resolvePopulation._resolveSwitchReconciler,
  // The SESSION scope resolver (population-admitted ∪ live reach-link grantors ∪ live control
  // links ∪ coordinator roster), exported so its union and fail-closed halves are unit-testable without
  // booting a worker. The worker is the only production caller; existing two-argument callers are
  // unaffected (the third source is simply absent).
  resolveSessionScope: resolvePopulation._sessionScope,
  // The demand probe context lib/fleet-session-lists.js runs before a fleet fan-out —
  // built from the SAME `_probeDeps`/`_sessionScope` this worker's ambient sweep uses, registered
  // once at boot by server/parts/47-refresh-session.js and held by lib/fleet-demand-probe.js.
  createFleetDemandProbeContext: resolvePopulation.createFleetDemandProbeContext,
  NOOP_HUB_ROLE_RECONCILER: S.NOOP_HUB_ROLE_RECONCILER,
};