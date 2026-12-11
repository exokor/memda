'use strict';
const S = require('../state');
const subscribeResume = require('./01-subscribe-resume');
const resolvePopulation = require('./02-resolve-population');
const DEFAULT_INTERVAL_MS = 15000;
const POPULATION_NOT_ADMITTED = 'population_not_admitted';
const POPULATION_PROTOCOL_SUPERSEDED = 'population_protocol_superseded';



// The sweep's CATALOG LEG
// alone, callable outside a tick. `reason` names the readiness fact that asked for it; the trigger
// handed to the catalog is always `'ready'` (a fixed vocabulary member — see
// lib/remote-machine-catalog-watch.js).
//
// SINGLE-FLIGHT with ONE coalesced follow-up: while a run is in flight, further calls join it
// and leave a single pending reason; when the run (and then the follow-up) settles, the pending
// reason is consumed by exactly one more run. So a kick storm costs at most two passes, and a kick
// arriving DURING the follow-up is coalesced into that same loop — never lost, never a queue.
//
// Nothing else from the sweep runs here: no probe, no population data/history tick, no fleet, no
// brain round. Never rejects: a `refreshAll` fault resolves `{ok:false}`.
function _makeCatalogLeg({ db, population, selfInstanceId, liveControlLinkIds, isAccessHub, allowLegacySync, isStopped }) {
  const stopped = typeof isStopped === 'function' ? isStopped : () => false;
  let inFlight = null;
  let pendingReason = null;

  function run(label) {
    if (stopped()) return Promise.resolve({ ok: false, ran: false, error: 'stopped', reason: label });
    const scope = resolvePopulation._resolveSessionScope({ db, population, selfInstanceId, liveControlLinkIds, isAccessHub, allowLegacySync });
    // a KNOWN-legacy node passes `{ db }` alone — the pre-population contract (all enabled
    // rows); a configured/unknown node hands the catalogue the SAME session scope the sweep hands its
    // probe leg. `scope` in the result is the resolved session-scope size (acceptance shape).
    const scopeSize = scope.legacyScope ? null : scope.sessionTargetIds().length;
    const deps = scope.legacyScope
      ? { db, trigger: 'ready' }
      : { db, ambientTargetIds: scope.sessionTargetIds, isAdmittedTarget: scope.isSessionTarget, trigger: 'ready' };
    return Promise.resolve()
      .then(() => (stopped() ? null : require('../../remote-machine-catalog').refreshAll(deps)))
      .then((result) => {
        if (!result) return { ok: false, ran: false, error: 'stopped', reason: label };
        return {
          ok: result.ok !== false,
          ran: true,
          refreshed: Number(result.refreshed) || 0,
          skipped: Number(result.skipped) || 0,
          ...(scopeSize === null ? {} : { scope: scopeSize }),
          reason: label,
        };
      })
      .catch((error) => ({ ok: false, ran: true, reason: label, error: (error && error.message) || String(error) }));
  }

  function start(label) {
    const chain = (async () => {
      let result = await run(label);
      while (pendingReason) {
        const next = pendingReason;
        pendingReason = null;
        result = await run(next);
      }
      // Cleared in the SAME synchronous step as the last `pendingReason` check (we are past the
      // first await, so `inFlight === chain` here): a call can never join a chain that has already
      // decided to stop, so no coalesced reason is ever left behind unserved.
      inFlight = null;
      return result;
    })();
    inFlight = chain;
    return chain;
  }

  return function refreshCatalogsNow(reason) {
    const label = resolvePopulation._string(reason, 80) || 'ready';
    if (stopped()) return Promise.resolve({ ok: false, ran: false, error: 'stopped', reason: label });
    if (inFlight) {
      // join the run in flight and leave ONE coalesced follow-up behind.
      pendingReason = label;
      return inFlight.then(() => ({ ok: true, ran: false, coalesced: true, reason: label }));
    }
    return start(label);
  };
}

// the machine-registry sweep, plus the
// live-catalog refresh riding it. Shared by the sync tick and the machines-only loop below; a
// probe failure is reported, never thrown, and never folded into a sync verdict.
async function _sweepMachines({ sweepTickMs = DEFAULT_INTERVAL_MS, db, fetchImpl, env, peerHeadersFor, selfInstanceId, memdaClient, storageBrand, population, hubRoleReconciler, switchReconciler, populationData, populationHistory, allowLegacySync = () => false, liveControlLinkIds, isAccessHub, recordDiagnostic, onScope }) {
  // the sweep's own start stamp, so the
  // `error` verdict can say how long it ran before it threw.
  const sweepStartedAt = Date.now();
  // the session scope is
  // resolved by the ONE shared helper `_resolveSessionScope`, which the worker's readiness kick
  // (`refreshCatalogsNow`) calls too — so the event path and the tick can never disagree about which
  // boxes may be dialled.
  const scope = resolvePopulation._resolveSessionScope({ db, population, selfInstanceId, liveControlLinkIds, isAccessHub, allowLegacySync });
  const legacyScope = scope.legacyScope;
  const legacyIds = scope.legacyIds;
  const sessionTargetIds = scope.sessionTargetIds;
  const isSessionTarget = scope.isSessionTarget;
  // the timeline's `sweep-scope-nonempty` witness — the sweep reports its resolved
  // session-scope size once per tick (the FIRST non-empty one is the milestone). Best-effort: a
  // throwing observer is the caller's own bookkeeping fault and never fails a sweep.
  if (typeof onScope === 'function') {
    try { onScope(sessionTargetIds().length); } catch { /* expected: the observer never fails a sweep */ }
  }
  // on a configured/unknown node the scope is ALWAYS present — a live getter, even when it
  // answers `[]` (unconfigured). `[]` never means "all": the engines below treat the selector's
  // PRESENCE as the scope, so an unconfigured fleet does zero ambient work. The per-target predicate is
  // passed beside it so an engine can re-check a live revocation immediately before its own dispatch.
  // A KNOWN-legacy node instead OMITS these keys (see the spreads at each engine), which is the
  // the pre-population call shape: an omitted selector is the caller's explicit demand for all enabled rows.
  const p = population || S.EMPTY_POPULATION;
  const ambientTargetIds = () => p.admittedPeerIds();
  const isAdmittedTarget = (id) => p.isAdmittedPeer(id);
  const bulkTargetIds = () => p.bulkReplicaPeerIds();
  const isBulkTarget = (id) => p.isBulkReplicaPeer(id);
  // The hub-role lifecycle reconcile rides THIS tick — exactly ONCE per
  // tick, in BOTH loops, and even when the scope is empty or the role is unconfigured (a restart must
  // resume a durable operation without a second timer). It is invoked BEFORE the probe so a probe
  // failure cannot swallow it, its own failure is REPORTED as `hubRole`, and it never decides the
  // probe/sync verdict.
  const hubRole = await resolvePopulation._reconcileHubRoleOnce(hubRoleReconciler || S.NOOP_HUB_ROLE_RECONCILER);
  // the coordinator-switch reconciler rides the SAME tick — exactly ONCE per sweep, in BOTH
  // loop variants, and BEFORE the probe for the same reason. It is single-flight and flag-gated
  // internally, its failure is REPORTED as `coordinatorSwitch`, and it never decides the verdict.
  const coordinatorSwitch = await resolvePopulation._reconcileCoordinatorSwitchOnce(switchReconciler || S.NOOP_SWITCH_RECONCILER);
  // The NATIVE population data producer rides THIS tick — exactly ONCE per
  // sweep, in BOTH hosted loop variants (the peers loop and the machines-only loop), BEFORE the probe
  // try so an empty or faulted probe cannot swallow a leaf's own-origin upload. It runs ONLY while the
  // ACTUAL runtime reports a CONFIGURED population: a legacy explicit-DI fake whose runtime has no
  // `snapshot()` keeps the old scoped diagnostic round below, and an unconfigured production runtime
  // (already zero admitted targets) runs neither.
  const configuredPopulation = resolvePopulation._populationConfigured(p);
  let populationDataResult = null;
  if (configuredPopulation && populationData && typeof populationData.tick === 'function') {
    try {
      populationDataResult = await populationData.tick({
        db, fetchImpl, env, peerHeadersFor, selfInstanceId,
        ...(memdaClient ? { memda: memdaClient } : {}),
        storageBrand,
        population: p,
      });
    } catch (dataErr) {
      // REPORT: the producer's own failure is surfaced as `brainSync`, never folded into the probe.
      populationDataResult = { ok: false, error: dataErr.message || String(dataErr) };
    }
  }
  // The linear HISTORY driver rides the SAME existing cadence — exactly ONCE per
  // sweep, in BOTH hosted loop variants, BEFORE the probe `try` so a probe failure cannot swallow it. It
  // receives the SAME production context (db/fetch/env/credentials/identity/brand/runtime) the native
  // producer gets, and it runs ONLY while the ACTUAL runtime reports a CONFIGURED population: an
  // unconfigured box performs ZERO new history work, and a caller that never injected a history
  // producer gets no field at all (no default, no fake factory).
  let populationHistoryResult = null;
  if (configuredPopulation && populationHistory && typeof populationHistory.tick === 'function') {
    try {
      populationHistoryResult = await populationHistory.tick({
        db, fetchImpl, env, peerHeadersFor, selfInstanceId,
        storageBrand,
        runtime: p,
      });
    } catch (historyErr) {
      // REPORT: the driver's own failure is surfaced as `historySync`, never folded into the probe and
      // never allowed to swallow the native result or the role pass.
      populationHistoryResult = { ok: false, error: historyErr.message || String(historyErr) };
    }
  }
  // Only a RESOLVED history producer contributes the field, so a diagnostic caller's status shape is
  // byte-for-byte what it was before this change.
  const historyLeg = populationHistory
    ? {
      historySync: configuredPopulation
        ? (populationHistoryResult || { ok: false, error: 'population_history_unavailable' })
        : { ok: false, declined: 'not_configured' }, // no population: the driver was deliberately not ticked
    }
    : {};
  try {
    // Low-connectivity the TICK sweep names its
    // period, so the registry may skip a 'link-inbound' box's HTTP manifest probe and stretch a slow box's cadence.
    // A demand probe or a diagnostic call passes no period and always probes.
    const machineProbe = await S.machineRegistry.probeMachinesOnce({ fetchImpl, sweepTickMs }, resolvePopulation._probeDeps({
      db, env, peerHeadersFor, selfInstanceId, recordDiagnostic, legacyScope, sessionTargetIds, isSessionTarget,
    }));
    // deliberately NOT awaited — the catalog talks to the boxes' WS links (a dial
    // plus a reply), and the tick's cadence must not be held hostage by a slow box. A machine the
    // sweep judged unreachable keeps its previous catalog, which degrades its rows to the
    // sync-mirror look.
    try {
      // the other session-plane leg, so the same SESSION scope. Scope this to the population
      // alone and an unconfigured runtime suppresses a reach-linked machine's catalog outright.
      // a KNOWN-legacy node passes `{ db }` alone — the pre-population contract (all enabled rows).
      require('../../remote-machine-catalog').refreshAll(legacyScope ? { db } : { db, ambientTargetIds: sessionTargetIds, isAdmittedTarget: isSessionTarget }).catch(() => { /* expected: refreshAll resolves its own per-machine failures */ });
    } catch { /* expected: a catalog fault must never fail a machine probe sweep */ }
    // the fleet
    // reconciler rides the same sweep — deliberately NOT awaited, because its bundle POST may take up
    // to FLEET_SEND_TIMEOUT_MS and the tick's cadence must not be held hostage by one box. Only when
    // the server injected a real per-target credential: the fixed env-token fallback cannot update a
    // box (a pool member authenticates with the pool secret), so firing it would only produce refusals.
    if (typeof peerHeadersFor === 'function') {
      try {
        // the fleet reconciler is a DATA role and keeps the POPULATION scope — a reach link is
        // the session plane and never widens this leg (same for the bulk feed below).
        // a KNOWN-legacy node OMITS both keys — the pre-population contract (all enabled rows).
        require('../../fleet-hub').reconcileFleetOnce({ db, fetchImpl, peerHeadersFor, dataDir: require('../../data-dir').getDataDir(), ...(legacyScope ? {} : { ambientTargetIds, isAdmittedTarget }) })
          .catch((err) => console.warn(`[fleet] reconcile failed: ${err.message || err}`)); // REPORT: the next sweep retries
      } catch (err) {
        console.warn(`[fleet] reconcile not started: ${err.message || err}`); // REPORT: a wiring fault must never fail a probe sweep
      }
      // the hub-side fseventsd watch
      // reads each box's health on the SAME sweep and pages the HUB on a transition to degraded —
      // deliberately NOT awaited (its per-box GET is bounded by its own timeout, and the tick's
      // cadence must not hang on a slow box), on the SAME per-target credential.
      //
      // The watch is AMBIENT population work, so it is handed the POPULATION scope — the
      // admitted set and its live per-target predicate — plus this box's own id. The local
      // `fleet-updates` role is per-machine (k hubs can each name themselves), so leadership alone
      // is NOT a population bound: the admitted scope is what keeps total monitoring GETs at
      // 2*(N-1) instead of k*N. A reach link is session-plane and never widens this leg.
      //
      // Unlike the four engines above, this module reads an OMITTED selector — and an
      // ABSENT predicate — as NOBODY, so a legacy sweep hands it the EXPLICIT enabled-registry scope
      // instead of omitting the keys (otherwise the fseventsd pager would go dark on a legacy node).
      try {
        require('../../fleet-fsevents-watch').sweepAll({ db, fetchImpl, peerHeadersFor, dataDir: require('../../data-dir').getDataDir(), env, selfInstanceId, ...(legacyScope ? { ambientTargetIds: () => legacyIds(), isAdmittedTarget: (id) => legacyIds().includes(id) } : { ambientTargetIds, isAdmittedTarget }) })
          .catch((err) => console.warn(`[fleet-fsevents] sweep failed: ${err.message || err}`)); // REPORT: the next sweep retries
      } catch (err) {
        console.warn(`[fleet-fsevents] sweep not started: ${err.message || err}`); // REPORT: a wiring fault must never fail a probe sweep
      }
    }
    // the v2 brain replica rides the SAME sweep, for the SAME registry members
    // and on the SAME per-target credential — `CTM_SYNC_PEERS` is irrelevant to the memory domains,
    // so this runs in BOTH the peers loop and the machines-only loop. AWAITED (the probe read is
    // already done by now, and the tick owns the cadence) but its failure is REPORTED into the sweep
    // result as `brainSync`, never folded into the probe verdict.
    let brainSync = null;
    if (configuredPopulation) {
      // a CONFIGURED population is served by the native producer ONLY. Its honest result IS
      // the `brainSync` leg (so a producer failure is reported separately from the probe verdict),
      // and the old bidirectional `runBrainMemberRound` is NOT called — the native feed already
      // carries this box's own origin to its primary, and a full standby feed is the primary's job.
      // the SKIP itself is the decision could not read — one line per state
      // change, counted once per tick (see lib/replication-outcomes.js).
      require('../../replication-outcomes').record({ path: 'legacy-skip', peer: '', domain: '', ok: true, code: 'population_configured' });
      brainSync = populationDataResult || { ok: false, error: 'population_data_unavailable' };
    } else {
      try {
        brainSync = await S.memorySync.runBrainMemberRound({
          db, fetchImpl, env, peerHeadersFor, selfInstanceId, storageBrand,
          // the bulk feed is narrower than the probe scope — at most the ONE standby, never
          // every admitted leaf, and never a fanout to the whole roster.
          // a KNOWN-legacy node OMITS both keys — the pre-population contract (all enabled rows).
          ...(legacyScope ? {} : { bulkTargetIds, isBulkTarget }),
          // Tests inject a stub; production omits it and lib/memory-sync.js takes the co-located
          // lib/memda-client (the hub's own loopback Memda).
          ...(memdaClient ? { memda: memdaClient } : {}),
        });
      } catch (brainErr) {
        // REPORT: surfaced as status().machines.brainSync; the next tick retries with backoff.
        brainSync = { ok: false, error: brainErr.message || String(brainErr) };
      }
    }
    // the sweep reports which scope it used, on BOTH outcomes, so the Machines surface can
    // tell "legacy node, all paired boxes" from "configured population, admitted set".
    return { ...machineProbe, brainSync, hubRole, coordinatorSwitch, ...historyLeg, scope: legacyScope ? 'legacy' : 'population' };
  } catch (probeErr) {
    // REPORT: surfaced as status().machines / lastResult.machineProbe; the next tick retries. A probe
    // failure never swallows the role pass or the history driver's own independent result.
    return { ok: false, error: probeErr.message || String(probeErr), sweep: resolvePopulation._errorSweepVerdict(sweepStartedAt, probeErr), hubRole, coordinatorSwitch, ...historyLeg, scope: legacyScope ? 'legacy' : 'population' };
  }
}

// A hub may register machines (Settings -> Machines) without configuring any sync peer: the box
// authorises it through the peer TOKEN map alone. Sync stays off (`started:false`, the status
// surfaces read that as "sync off"), but the registered machines are still probed on the same
// cadence — otherwise a machine's health would freeze at whatever registration recorded and a
// stopped box would read "reachable" forever. Zero registered machines => zero fetches.
function _startMachinesOnlyLoop({ db, fetchImpl, intervalMs, env, peerHeadersFor, selfInstanceId, memdaClient, storageBrand, population, hubRoleReconciler, switchReconciler, populationData, populationDataExplicit, populationHistory, populationHistoryExplicit, allowLegacySync = () => false, onResume, onSweep, onScope, liveControlLinkIds, isAccessHub, recordDiagnostic }) {
  let running = false;
  let stopped = false;
  let machineProbe = null;
  // the catalog leg, callable outside a tick (single-flight + one follow-up).
  const refreshCatalogsNow = _makeCatalogLeg({ db, population, selfInstanceId, liveControlLinkIds, isAccessHub, allowLegacySync, isStopped: () => stopped });
  const tick = async () => {
    if (running || stopped) return;
    running = true;
    try {
      machineProbe = await _sweepMachines({ sweepTickMs: intervalMs, db, fetchImpl, env, peerHeadersFor, selfInstanceId, memdaClient, storageBrand, population, hubRoleReconciler, switchReconciler, populationData, populationHistory, allowLegacySync, liveControlLinkIds, isAccessHub, recordDiagnostic, onScope });
    } finally {
      running = false;
      // The tick has RETURNED: publish it before anything else can look at the loop.
      resolvePopulation._noteSweep(onSweep, machineProbe);
    }
  };
  const timer = setInterval(tick, intervalMs);
  if (typeof timer.unref === 'function') timer.unref();
  const stopResumeSweep = subscribeResume._subscribeResumeSweep(tick, onResume); // one extra tick after a host resume
  // An explicitly injected producer is ENABLED here (the worker's own lifecycle
  // re-enables it after a stop) — never a process-wide singleton the caller did not name.
  if (populationDataExplicit && populationData && typeof populationData.start === 'function') populationData.start();
  // The SAME lifecycle rule for the history driver — only an EXPLICITLY injected
  // producer is enabled/fenced here, never a process-wide singleton the caller did not name.
  if (populationHistoryExplicit && populationHistory && typeof populationHistory.start === 'function') populationHistory.start();
  tick();
  return {
    started: false,
    reason: 'no_peers',
    peers: [],
    intervalMs,
    // run the sweep's catalog leg now, scoped exactly as the sweep scopes
    // it. Single-flight with ONE coalesced follow-up; never rejects.
    refreshCatalogsNow,
    stop() {
      stopped = true;
      clearInterval(timer);
      stopResumeSweep();
      // stopping this loop FENCES the injected producer too, so a tick already in flight can
      // neither write nor publish a late ready after the worker is gone.
      if (populationDataExplicit && populationData && typeof populationData.stop === 'function') populationData.stop();
      if (populationHistoryExplicit && populationHistory && typeof populationHistory.stop === 'function') populationHistory.stop();
    },
    status() {
      return { started: false, reason: 'no_peers', intervalMs, machines: machineProbe };
    },
  };
}

function startHostedSyncWorker(options = {}) {
  const env = options.env || process.env;
  const db = options.db;
  const fetchImpl = options.fetch || S.meshFetch;
  const intervalMs = Math.max(1000, Number(env.CTM_SYNC_POLL_INTERVAL_MS || options.intervalMs || DEFAULT_INTERVAL_MS) || DEFAULT_INTERVAL_MS);
  // the population runtime (fail-closed singleton in production; an injected runtime with
  // simulated admissions in tests). It gates BOTH loops — the machines-only sweep below and the
  // legacy peer loop — so no production timer can dispatch to a target that is not admitted now.
  const population = resolvePopulation._resolvePopulation(options.population);
  // the SESSION plane's third live source — the machines this hub holds a live, ready
  // CONTROL link to (its own outbound dials). Threaded to the session scope in BOTH loop variants; the
  // provider is injected by server/parts/47-refresh-session.js to avoid a require cycle.
  const liveControlLinkIds = options.liveControlLinkIds;
  // the owner-set access-hub bit
  // is the SESSION scope's fourth-source gate beside the coordinator flag. Threaded to the session scope
  // in BOTH loop variants, from the SAME injected field server/parts/47-refresh-session.js hands the
  // demand-probe context, so the ambient sweep and the demand probe can never disagree about the roster.
  const isAccessHub = options.isAccessHub;
  // the empty-scope alarm's diagnostic sink, threaded to the probe deps in BOTH loop
  // variants (the machines-only loop and the peers loop), which are the only two callers of the sweep.
  // A plain function (unlike the lazy getters above): it reads no live server state, it just carries the
  // caller's `recordSessionDiagnostic` binding. Omitted when absent, so an unwired caller's deps object
  // keeps its exact prior shape.
  const recordDiagnostic = options.recordDiagnostic;
  // The NATIVE population data producer, resolved ONCE per worker start. It owns
  // no timer — this worker's existing cadence ticks it — and it is fenced by this worker's lifecycle
  // only when the caller injected it explicitly (never a process-wide singleton the caller did not
  // name).
  const { producer: populationData, explicit: populationDataExplicit } = resolvePopulation._resolvePopulationData(options.populationData);
  // The linear-history driver, resolved ONCE per worker start. It rides this
  // worker's EXISTING cadence (no timer of its own) and its lifecycle is fenced ONLY when the caller
  // injected it explicitly.
  const { producer: populationHistory, explicit: populationHistoryExplicit } = resolvePopulation._resolvePopulationHistory(options.populationHistory);
  // The OPTIONAL known-legacy-node exception for the explicit env loop. Absent by default, and a
  // malformed/throwing callback admits nobody.
  const allowLegacySync = resolvePopulation._resolveLegacySyncAllowance(options.allowLegacySync);
  // the hub-role lifecycle reconciler, resolved ONCE per worker start (the production
  // shape is a factory returning the stable singleton). It rides the same cadence as the population
  // scope, so neither loop can run a tick without it.
  const hubRoleReconciler = resolvePopulation._resolveHubRoleReconciler(options.reconcileHubRole);
  // the coordinator-switch reconciler, resolved ONCE per worker start (absent ⇒ the module
  // singleton). It rides the same cadence as the population scope, so neither loop can run a tick
  // without it.
  const switchReconciler = resolvePopulation._resolveSwitchReconciler(options.reconcileCoordinatorSwitch);
  // "peers configured" is the gate (there is no separate enable flag any more).
  if (!resolvePopulation.syncEnabledByConfig(env)) return _startMachinesOnlyLoop({ db, fetchImpl, intervalMs, env, peerHeadersFor: options.peerHeadersFor, selfInstanceId: options.selfInstanceId, memdaClient: options.memdaClient, storageBrand: options.storageBrand, population, hubRoleReconciler, switchReconciler, populationData, populationDataExplicit, populationHistory, populationHistoryExplicit, allowLegacySync, onResume: options.onResume, onSweep: options.onSweep, onScope: options.onScope, liveControlLinkIds, isAccessHub, recordDiagnostic });
  // a reach peer is session-plane only. The sync loop dials /api/sync/* on every
  // peer, and those routes are not reach-tagged, so a linked machine is dropped here — before the
  // poll loop — whether it arrived from CTM_SYNC_PEERS (never a reach peer) or was injected.
  const peers = (options.peers || resolvePopulation.parseSyncPeers(env)).filter((peer) => !resolvePopulation._isReachLinkedPeer(peer));
  if (!peers.length) return _startMachinesOnlyLoop({ db, fetchImpl, intervalMs, env, peerHeadersFor: options.peerHeadersFor, selfInstanceId: options.selfInstanceId, memdaClient: options.memdaClient, storageBrand: options.storageBrand, population, hubRoleReconciler, switchReconciler, populationData, populationDataExplicit, populationHistory, populationHistoryExplicit, allowLegacySync, onResume: options.onResume, onSweep: options.onSweep, onScope: options.onScope, liveControlLinkIds, isAccessHub, recordDiagnostic });
  // The "seed-from-CTM_SYNC_PEERS" step: this worker starts exactly once per boot, which makes
  // it the hub's seeding hook. Every configured peer that is not yet in the registry becomes a
  // DISABLED machines row — env is a seed, never an authority, so nothing is auto-enabled or
  // auto-probed (no flag, no auto-enable). Idempotent: a restart re-seeds nothing.
  let machineSeed = null;
  try {
    machineSeed = S.machineRegistry.seedMachinesFromSyncPeers({ db, env, peers });
  } catch (seedErr) {
    // REPORT: surfaced as status().machineSeed; an unseeded machine is a missing card, not a
    // failed boot, and the next boot retries.
    machineSeed = { seeded: 0, skipped: 0, error: seedErr.message || String(seedErr) };
  }
  let running = false;
  let stopped = false;
  let lastResult = null;
  const failures = new Map();
  const nextPollAt = new Map();
  // + per-peer push state, reported by lib/instance-sync-status.js as
  // transport.push alongside the pull results.
  const pushState = new Map();
  const _recordPush = (peerKey, patch) => {
    const prev = pushState.get(peerKey) || { peer: peerKey, lastAttemptAt: null, lastOkAt: null, lastDeliveredSeq: 0, lastError: null };
    pushState.set(peerKey, { ...prev, ...patch });
  };
  // the last machine-registry sweep (null until one is attempted). Reported, never folded
  // into the sync verdict.
  let machineProbe = null;
  // the catalog leg, callable outside a tick (single-flight + one follow-up).
  // Added to THIS loop's returned object too, so both loop variants expose the same seam.
  const refreshCatalogsNow = _makeCatalogLeg({ db, population, selfInstanceId: options.selfInstanceId, liveControlLinkIds, isAccessHub, allowLegacySync, isStopped: () => stopped });
  const tick = async () => {
    if (running || stopped) return;
    running = true;
    try {
      const results = [];
      const now = Date.now();
      // While the ACTUAL runtime reports a CONFIGURED population, the legacy
      // bidirectional env poll/push loop is SUPERSEDED by the native producer (which rides the sweep
      // below, exactly once). Running both would duplicate this box's data and would pull a standby's
      // native full feed back through the old path — so every env peer reports the NAMED skip and
      // nothing is dialled here.
      //
      // This is the FIRST, SUPERSET deny and it is re-read LIVE per peer — the exception below
      // can never override a configured population, and a configuration that arrives mid-tick wins.
      for (const peer of peers) {
        const peerKey = resolvePopulation._peerIdentity(peer) || peer.url;
        if (resolvePopulation._populationConfigured(population)) {
          results.push({ ok: false, peer: peerKey, skipped: true, reason: POPULATION_PROTOCOL_SUPERSEDED });
          continue;
        }
        // the legacy env poll/push loop is AMBIENT work, so a peer is dialled only
        // while its PINNED id is a current bulk-replica recipient. An env URL with no pinned id is
        // SKIPPED, never identity-discovered into ambient work, and a row this machine does not admit
        // right now (a disabled env-seeded row, a lapsed interest) is skipped too. The skip is NAMED
        // and recorded in the tick results; nothing is dialled and nothing is marked delivered.
        if (!resolvePopulation._legacyPeerAdmitted(population, peerKey, allowLegacySync)) {
          results.push({ ok: false, peer: peerKey, skipped: true, reason: POPULATION_NOT_ADMITTED });
          continue;
        }
        const next = nextPollAt.get(peerKey) || 0;
        if (next > now) {
          results.push({ ok: false, peer: peerKey, skipped: true, backoff: true, backoffUntil: new Date(next).toISOString() });
          continue;
        }
        let result;
        try {
          result = { ...(await resolvePopulation.pollSyncPeerOnce({ peer, db, env, fetch: fetchImpl })) };
        } catch (err) {
          result = { ok: false, peer: peerKey, fetched: 0, applied: 0, acked: 0, error: err.message || String(err) };
        }
        if (result.ok !== false) {
          // push runs in the SAME tick, after the pull. A pull gap-backoff skips the
          // push too (the peer is unreachable/rejecting; retrying through it is noise).
          // the pull above was awaited, so a revocation inside it must stop the push — the
          // same pinned-id check is made AGAIN, immediately before the push dispatch.
          //
          // The SUPERSET check is re-read here FIRST, because a configuration that arrived while
          // the pull was awaited supersedes the old feed outright: the push is skipped with the named
          // reason and NO further peer is dialled (the loop ends).
          if (resolvePopulation._populationConfigured(population)) {
            result.push = { ok: false, peer: peerKey, skipped: true, reason: POPULATION_PROTOCOL_SUPERSEDED };
            result.pushSkipped = POPULATION_PROTOCOL_SUPERSEDED;
            results.push(result);
            break;
          }
          if (!resolvePopulation._legacyPeerAdmitted(population, peerKey, allowLegacySync)) {
            result.push = { ok: false, peer: peerKey, skipped: true, reason: POPULATION_NOT_ADMITTED };
            result.pushSkipped = POPULATION_NOT_ADMITTED;
            results.push(result);
            continue;
          }
          try {
            const pushed = await resolvePopulation.pushSyncPeerOnce({ peer, db, env, fetch: fetchImpl, ...(options.push || {}) });
            result.push = pushed;
            _recordPush(peerKey, {
              lastAttemptAt: new Date().toISOString(),
              lastOkAt: new Date().toISOString(),
              lastDeliveredSeq: Number(pushed.lastDeliveredSeq || 0) || 0,
              lastError: null,
            });
          } catch (pushErr) {
            const status = Number(pushErr.status || 0) || null;
            result.push = {
              ok: false,
              peer: peerKey,
              error: pushErr.message || String(pushErr),
              status,
              conflict: pushErr.body?.conflict || null,
            };
            result.ok = false;
            result.pushFailed = true;
            _recordPush(peerKey, {
              lastAttemptAt: new Date().toISOString(),
              lastError: pushErr.message || String(pushErr),
            });
          }
        }
        results.push(result);
        if (result.ok === false) {
          const attempt = (failures.get(peerKey) || 0) + 1;
          failures.set(peerKey, attempt);
          const backoffUntilMs = Date.parse(result.backoffUntil || result.backoff_until || '');
          nextPollAt.set(peerKey, Number.isFinite(backoffUntilMs) ? backoffUntilMs : Date.now() + resolvePopulation._failureDelayMs(env, options, intervalMs, attempt));
        } else {
          failures.delete(peerKey);
          nextPollAt.delete(peerKey);
        }
      }
      // the machine-registry sweep rides
      // this tick, AFTER the peer legs and independent of them — it shares the cadence but
      // not the verdict, so a probe failure never marks a sync leg failed. Zero registered
      // machines ⇒ zero fetches, so an instance with no machines performs no extra
      // network work per tick.
      machineProbe = await _sweepMachines({ sweepTickMs: intervalMs, db, fetchImpl, env, peerHeadersFor: options.peerHeadersFor, selfInstanceId: options.selfInstanceId, memdaClient: options.memdaClient, storageBrand: options.storageBrand, population, hubRoleReconciler, switchReconciler, populationData, populationHistory, allowLegacySync, liveControlLinkIds, isAccessHub, recordDiagnostic, onScope: options.onScope });
      lastResult = { ok: results.every((r) => r.ok !== false), checkedAt: new Date().toISOString(), results, machineProbe };
    } catch (err) {
      lastResult = { ok: false, checkedAt: new Date().toISOString(), error: err.message || String(err) };
    } finally {
      running = false;
      // The tick has RETURNED (either loop variant): publish it for a caller that awaits progress.
      resolvePopulation._noteSweep(options.onSweep, machineProbe);
    }
  };
  const timer = setInterval(tick, intervalMs);
  if (typeof timer.unref === 'function') timer.unref();
  const stopResumeSweep = subscribeResume._subscribeResumeSweep(tick, options.onResume); // one extra tick after a host resume
  // The worker's own start re-enables the explicitly injected native producer
  // (production wires it here); its stop() fences it below.
  if (populationDataExplicit && populationData && typeof populationData.start === 'function') populationData.start();
  // The history driver's own start/stop fence, identical in BOTH loop variants.
  if (populationHistoryExplicit && populationHistory && typeof populationHistory.start === 'function') populationHistory.start();
  tick();
  return {
    started: true,
    peers,
    intervalMs,
    // the same catalog-leg seam the machines-only loop exposes.
    refreshCatalogsNow,
    stop() {
      stopped = true;
      clearInterval(timer);
      stopResumeSweep();
      // fence the producer this worker resolved, so a tick already in flight can neither write
      // nor publish a late ready after the worker stopped. Only an EXPLICIT injection is touched.
      if (populationDataExplicit && populationData && typeof populationData.stop === 'function') populationData.stop();
      if (populationHistoryExplicit && populationHistory && typeof populationHistory.stop === 'function') populationHistory.stop();
    },
    status() {
      return {
        started: true,
        peers: peers.length,
        intervalMs,
        running,
        lastResult,
        push: [...pushState.values()],
        machines: machineProbe,
        machineSeed,
      };
    },
  };
}
exports._makeCatalogLeg = _makeCatalogLeg;
exports._sweepMachines = _sweepMachines;
exports._startMachinesOnlyLoop = _startMachinesOnlyLoop;
exports.startHostedSyncWorker = startHostedSyncWorker;
