const S = require('../state');
const fs = require('node:fs');
const leadPolicy = require('../../lib/lead-session-policy'); // the pure applied-policy parser
const wsOutbound = require('./01-ws-outbound');
const getHeadless = require('./08-get-headless');
const checkpointWal = require('./10-checkpoint-wal');
const authorizeWs = require('./11-authorize-ws');
const recordRuntime = require('./14-record-runtime');
const recordLifecycle = require('./26-record-lifecycle');
const pactiveSession = require('./42-active-session');
const startDeferred = require('./54-start-deferred');
const leadRouteDeadRelaunch = require('../../lib/lead-route-dead-relaunch'); // the dead-lead relaunch pass
const leadPolicyDrift = require('../../lib/lead-policy-drift-relaunch'); // the policy-drift relaunch pass
const laneClose = require('../../lib/program/lane-close');
// The timer caller of the one stop-compact decision, and its production reader set.
const stopCompact = require('../../lib/stop-compact');
const stopCompactWiring = require('../../lib/program/park-wiring');
// The hourly orphan-draft sweep. Pure module — no server globals.
const queueDraftStore = require('../../lib/queue-draft-store');
const { peerLinkOf, capsOf } = require('../../lib/tunnel-ws-compression');



function _lifecycleResourceRoots() {
  const pooledHosts = S.sessionHostManager.isPooled?.() === true;
  return recordLifecycle._liveLifecycleSessions().map(session => {
    const ptyProcess = session.ptyProcess;
    if (ptyProcess && Object.prototype.hasOwnProperty.call(ptyProcess, 'started') && ptyProcess.started !== true) return null;
    const pid = Number(ptyProcess?.pid || session.pid || 0);
    const hostPid = Number(ptyProcess?.hostPid || session._hostPid || 0);
    const pids = [pid];
    if (!pooledHosts && hostPid > 0 && hostPid !== pid) pids.push(hostPid);
    return { id: session.id, pid, pids, cpuPids: [pid] };
  }).filter(item => item && item.pid > 0);
}

async function _sampleLifecycleResources(options = {}) {
  if (options.force !== true && !S._sessionResourceSampler.due()) return S._sessionResourceSampler.snapshot;
  const roots = _lifecycleResourceRoots();
  // The same {role, pid} roles the independent
  // 300s server-memory sampler already enumerates (lib/server-memory-sampler-runtime.js
  // serverProcessList()) -- reused here, not reinvented, so the 60s sweep's `platform`
  // footprint entries key off the identical role names (main/session-host-pool/
  // desktop-index).
  const platformRoots = S.serverProcessList({ sessionHostManager: S.sessionHostManager, desktopIndex: S._desktopIndex, errorSink: S.errorSink });
  try {
    const snapshot = await S._sessionResourceSampler.sample(roots, platformRoots);
    if (snapshot.pressureParseFailed && !S._sessionResourceSampler.warnedPressureFailure) {
      S._sessionResourceSampler.warnedPressureFailure = true;
      console.warn('[lifecycle] memory-pressure probe was unparseable; treating pressure as normal');
    }
    // One host sample per
    // RESOURCE SAMPLE, hooked here rather than in _runLifecycleSweep on purpose. This function's own
    // due() gate (CTM_RESOURCE_SAMPLE_MS, default 60 s) is what makes host_samples hold "one row per
    // minute, ≤1440 rows/machine" -- the same number db.js's listHostSamples caps at, so a 24 h read
    // always fits. Hooking the sweep instead would record on the 30 s maintenance tick and halve the
    // readable window (the read takes the OLDEST `limit` rows in the window). No new timer either
    // way. Fire-and-forget: record() is defined never to throw and a failed sub-read degrades to null
    // fields, but a rejection here would still be a bug, so it is reported rather than swallowed.
    void S._hostStats.record(snapshot).catch((error) => {
      S.errorSink.report('host-stats:record', error, { at: Number(snapshot && snapshot.sampledAt) || 0 });
    });
    let sampledRows = 0;
    for (const resource of snapshot.sessions || []) {
      const session = S.sessions.get(resource.id);
      if (!session || session._restoreDeferred) continue;
      sampledRows += 1;
      session.rssMB = resource.rssMB;
      session.cpuPct = resource.cpuPct;
      session.procCount = resource.procCount;
      session.resourceSampledAt = resource.sampledAt;
      session._resourcePid = resource.pid;
      session.agentProcCount = resource.agentProcCount;
      session.agentRssMB = resource.agentRssMB;
      session.descendantProcCount = resource.descendantProcCount;
      session.descendantRssMB = resource.descendantRssMB;
      // present-but-null until the first footprint sample resolves, never omitted --
      // matches every other footprint field's "sampled vs not yet" contract in this file.
      session.footprintMB = resource.footprintMB == null ? null : resource.footprintMB;
      S._statusBindings.applyCpuSample(session, resource);
      if (resource.agentProcCount > 0) { session.descendantGroupLeaderCount = resource.descendantGroupLeaderCount; S._statusBindings.applyProcessShape(session, resource); void S._statusBindings.observeTaskOutputs(session, resource.sampledAt); } // Unknown agent pid is not zero
    }
    // A resource sample IS a
    // session-list row change (rssMB/cpuPct/procCount/resourceSampledAt/agent*/descendant*/footprintMB)
    // and nothing broadcast it -- the same hole that was closed for the ownership projection. A reader that only
    // follows this box's stream (the hub catalog) kept the pre-sample row until an unrelated change
    // flushed (the hub catalog showed procCount 0 != 1). One debounced broadcast per sample;
    // an unchanged payload still elides. Inline require: 27 -> 46 at load would close a cycle.
    if (sampledRows > 0) require('./46-heartbeat-token').broadcastSessionList(false, { reason: 'resource-sample' });
    const previousPressure = S._lifecyclePressure.level;
    const pressureResult = S._lifecyclePressure.observe(snapshot.signals || snapshot.pressure, {
      swapWarn: S._lifecycleConfig.pressureSwapWarn,
      swapCrit: S._lifecycleConfig.pressureSwapCrit,
      pageoutWarn: S._lifecycleConfig.pressurePageoutWarn,
      pageoutCrit: S._lifecycleConfig.pressurePageoutCrit,
    });
    if (S._lifecyclePressure.level !== previousPressure) {
      const observed = typeof pressureResult === 'string' ? snapshot.pressure : pressureResult.observed;
      S._lifecycleDiagnostics.recordPressure({
        previous: previousPressure,
        effective: S._lifecyclePressure.level,
        observed,
        signals: snapshot.signals || {},
      });
      console.log(`[lifecycle] pressure-transition ${previousPressure}->${S._lifecyclePressure.level} observed=${observed} signals=${JSON.stringify(snapshot.signals || {})}`);
    }
    return snapshot;
  } catch (error) {
    if (!S._sessionResourceSampler.warnedPressureFailure) {
      S._sessionResourceSampler.warnedPressureFailure = true;
      console.warn(`[lifecycle] resource sampler unavailable: ${error.message}`);
    }
    return S._sessionResourceSampler.snapshot;
  }
} // single-flight: concurrent triggers coalesce onto the running pass

/** Stamp the tree THIS spawn applied (hex, or null = no tree) onto the session the runtime
 *  publishes; a spawn resolves the current pointer, so applied IS expected until the next pointer move.
 *  Returns the state so handleCreate's destructuring line is the only line it costs (a frozen function). */
function _stampSpawnAgentBundle(state) {
  state.session.agentBundleTreeHash = state.agentBundleTreeHash ?? null;
  state.session._agentBundleExpected = state.session.agentBundleTreeHash;
  return state;
}

/** The tree a session's process carries — the spawn stamp, or 'unknown' when never stamped. */
function _appliedTreeForSession(session) {
  const stamp = session?.agentBundleTreeHash;
  return stamp === undefined ? 'unknown' : stamp;
}

/** Every tree hex a LIVE session's process may still be watching. A tree the
 *  hub pointer has moved off is otherwise alias-free, so the store GC's 7-day ceiling alone decides
 *  its fate — and a process that outlived the pointer would lose its skills directory (Claude Code
 *  watches the dir and drops the removed skills from the picker). Read through the same normaliser as
 *  every other reference, so a null stamp and the 'unknown' sentinel contribute nothing. */
function _liveAgentBundleTreeHexes() {
  const hexes = new Set();
  for (const session of pactiveSession._listableSessions()) {
    const hex = S.treeHex(session?.agentBundleTreeHash);
    if (hex) hexes.add(hex);
  }
  return hexes;
}

/** `applied` for an ADOPTED process (not spawned by this box): ONE pid, one line, 2 s — never the
 *  whole process table (a full ps snapshot is too heavy here). 'unknown' when ps fails or the
 *  line carries no bundle (not drifted); the caller records `agent-bundle-applied-unknown`. */
function _readAppliedTreeFromProcess(pid) {
  const numericPid = Number(pid);
  if (!Number.isInteger(numericPid) || numericPid <= 0) return Promise.resolve('unknown');
  return new Promise((resolve) => {
    S.execFileCb('ps', ['-o', 'args=', '-p', String(numericPid)], { timeout: 2000, maxBuffer: 256 * 1024, killSignal: 'SIGKILL' }, (error, stdout) => {
      if (error) {
        S.errorSink.report('agent-bundle-applied-ps', error, { pid: numericPid }); // REPORT: an unreadable process is data, not a silent pass
        resolve('unknown');
        return;
      }
      resolve(S.treeHashFromArgv(String(stdout || '')) ?? 'unknown');
    });
  });
}

/** The compaction policy ONE adopted Claude process
 *  actually carries, read from the process itself — its `/proc/<pid>/environ` on Linux, `ps eww` on
 *  darwin. This text is the process's WHOLE environment, so it never leaves `parseLeadPolicyEnvText`
 *  except as the two policy numbers: nothing here logs, records or returns another key's value, and a
 *  missing key reads as null (a pre-policy process — NOT the same fact as 'unknown', which means the
 *  read failed: ENOENT/EACCES/ps failure, or a platform this box does not know how to ask).
 *  @param {number|string} pid @returns {Promise<{window: number|null, mcpBackgroundMs: number|null}|'unknown'>} */
function _readAppliedLeadPolicyFromProcess(pid) {
  const numericPid = Number(pid);
  if (!Number.isInteger(numericPid) || numericPid <= 0) return Promise.resolve('unknown');
  if (process.platform === 'linux') {
    return fs.promises.readFile(`/proc/${numericPid}/environ`, 'latin1').then(
      (text) => leadPolicy.parseLeadPolicyEnvText(text, '\0'),
      (error) => {
        S.errorSink.report('lead-policy-applied-read', error, { pid: numericPid }); // REPORT: an unreadable process is data, not a silent pass
        return 'unknown';
      },
    );
  }
  if (process.platform === 'darwin') {
    return new Promise((resolve) => {
      S.execFileCb('ps', ['eww', '-o', 'command=', '-p', String(numericPid)], { timeout: 2000, maxBuffer: 1024 * 1024, killSignal: 'SIGKILL' }, (error, stdout) => {
        if (error) {
          S.errorSink.report('lead-policy-applied-read', error, { pid: numericPid }); // REPORT: an unreadable process is data, not a silent pass
          resolve('unknown');
          return;
        }
        resolve(leadPolicy.parseLeadPolicyEnvText(String(stdout || ''), /\s+/));
      });
    });
  }
  S.errorSink.report('lead-policy-applied-read', new Error(`no environment read for platform ${process.platform}`), { pid: numericPid });
  return Promise.resolve('unknown');
}

/** The per-view refusal JOURNAL ROW, written through
 *  the shared refusal log instead of on every sweep. Returns null when the key is unchanged and inside
 *  the log's repeat window — the caller writes nothing at all then. A heartbeat row (the window just
 *  elapsed) adds `repeats = <suppressed count>`. With the flag off, or with no log wired, the row is
 *  field-for-field today's row (`repeats` is absent, never 0). */
function _refusalJournalRow(refusalLog, view, refusal, { reason, gate, host, victimRssMB }) {
  const verdict = refusalLog?.shouldWrite?.(view.id, { reason, code: 'session_protected', protections: refusal.protections });
  if (verdict && verdict.write === false) return null;
  const repeats = Number(verdict?.repeats) > 0 ? Number(verdict.repeats) : 0;
  return {
    event: 'park-refused',
    id: view.id,
    reason,
    code: 'session_protected',
    gate,
    host,
    victimRssMB,
    ...(repeats > 0 ? { repeats } : {}),
  };
}

/** The ONE gate both relaunch passes ask — the bundled-agent
 *  drift pass below and the dead-lead pass. Extracted verbatim from `_runAgentBundleDriftPass` so the two
 *  can never drift apart: same composer read, same view, same host facts, same config.
 *  Read the composer right BEFORE the decision, as parkSession does (`_parkComposerDraft` is 'unread'
 *  until a park, which would make the draft/composer-unknown refusals vacuous); the view carries no raw
 *  in-flight flags, so the drift-only refusals read them from the session.
 *  `_sessionLifecycleView` is the RAW view — it is what tells the gate whether the user is
 *  looking at this tab (`isActiveTab`) or looked away moments ago (`lastFocusedAt`, the same 5 min
 *  capMruFloorMs window `mru` uses). The gate reads both before evaluateManualPark's own view transform
 *  zeroes them, so a foreground tab defers the relaunch instead of being parked.
 *  @returns {Promise<{ok:boolean, protections:string[]}>} */
async function _relaunchGateFor(session, now) {
  session._parkComposerDraft = await S.readComposerDraft(session, { getRows: getHeadless._getHeadlessRows });
  return S.evaluateDriftRelaunch(
    {
      ...recordLifecycle._sessionLifecycleView(session, { now }),
      _remoteTerminalSubmissionInFlight: !!session._remoteTerminalSubmissionInFlight || !!session._lifecycleInputInFlight,
      _restoreDeferred: session._restoreDeferred,
      _activationStartPromise: session._activationStartPromise,
    },
    { now, connectedClients: recordLifecycle._connectedLifecycleClientCount(), createInFlight: require('../../lib/session-create/prepared').inflightCreateCount() > 0 }, // A create still in flight on this box defers the relaunch
    S._lifecycleConfig,
    { evaluateManualPark: S.evaluateManualPark },
  );
}

/** Is `id` an ended
 *  LOCAL program lane (`keep_session !== true`) that must stay closed? The core handle is read lazily —
 *  `getDomainDb('core')`, the accessor this part's neighbours use for core tables (09-notify-conversation.js),
 *  with `getDb()` as the pair lib/token-reconciliation.js already writes; `program_lanes` is core-classified.
 *  A missing module, a throwing accessor or an unreadable handle REPORTS and answers false, so the caller
 *  falls through to today's relaunch path — never a guess, never a throw into the sweep.
 *  @param {string} id
 *  @returns {boolean} */
function _isClosedLaneForDrift(id) {
  let db = null;
  try {
    const dbModule = S.dbModule;
    if (dbModule) {
      db = typeof dbModule.getDomainDb === 'function' ? dbModule.getDomainDb('core') : (typeof dbModule.getDb === 'function' ? dbModule.getDb() : null);
    }
  } catch (error) {
    S.errorSink.report('agent-bundle-drift-closed-lane', error, { sessionId: id, stage: 'handle' }); // REPORT: no handle -> today's relaunch path
    return false;
  }
  try {
    return laneClose.isClosedProgramLane(db, id) === true;
  } catch (error) {
    S.errorSink.report('agent-bundle-drift-closed-lane', error, { sessionId: id, stage: 'read' }); // REPORT: an unreadable lane table cannot vouch for the lane
    return false;
  }
}

/** The one reconciler behind T1 (manifest PUT moved the pointer), T2 (boot, after adoption) and T3
 *  (sweep while something is deferred). Single-flight: a call during a pass returns that pass.
 *  @returns {Promise<{checked:number, drifted:number, relaunched:number, deferred:number, skipped:number, gaveUp:number, closedLane:number}>} */
function _reconcileAgentBundleDrift(options = {}) {
  if (S._driftReconcilePromise) return S._driftReconcilePromise;
  S._driftReconcilePromise = _runAgentBundleDriftPass(options).finally(() => { S._driftReconcilePromise = null; });
  return S._driftReconcilePromise;
}

async function _runAgentBundleDriftPass({ trigger = 'sweep', peerInstanceId = null } = {}) {
  const summary = { checked: 0, drifted: 0, relaunched: 0, deferred: 0, skipped: 0, gaveUp: 0, closedLane: 0 };
  const dataDir = require('../../lib/data-dir').getDataDir();
  const now = Date.now();
  // A closed session is never enumerated again: forget its deferred state and attempt budget here.
  for (const id of S._driftPending.keys()) if (!S.sessions.has(id)) S._driftPending.delete(id);
  for (const id of S._driftAttempts.keys()) if (!S.sessions.has(id)) S._driftAttempts.delete(id);
  for (const session of pactiveSession._listableSessions()) {
    const id = String(session?.id || '');
    if (!id) continue;
    summary.checked += 1;
    try {
      // Claude leads only. Codex has no session-scoped bundle (a box-wide install instead) and
      // a delegated worker is continued by `memda_resume_worker`, never revived by CTM.
      const agent = recordRuntime._remoteTerminalAgentType(session);
      if (S.isWorkerSessionObj(session)) {
        summary.skipped += 1; S._driftPending.delete(id);
        wsOutbound.recordSessionDiagnostic(id, 'agent-bundle-drift-skipped', { reason: 'worker' });
        continue;
      }
      if (agent !== 'claude') {
        summary.skipped += 1; S._driftPending.delete(id);
        wsOutbound.recordSessionDiagnostic(id, 'agent-bundle-drift-skipped', { reason: agent || 'agent' });
        continue;
      }
      if (!session.ptyProcess || !session.pid) { summary.skipped += 1; S._driftPending.delete(id); continue; }
      const applied = _appliedTreeForSession(session);
      // The same resolver a spawn uses (store.resolveSpawnBundle, Claude-only rule included), so "expected"
      // can never disagree with what the next spawn would carry.
      const expected = S.treeHex((await S.agentBundleStore.resolveSpawnBundle(dataDir, id))?.treeHash);
      session._agentBundleExpected = expected; // What `_sessionPayload.agentBundle.expected` reports
      const drift = S.computeDrift({ applied, expected });
      if (!drift.drift) { S._driftPending.delete(id); continue; }
      summary.drifted += 1;
      wsOutbound.recordSessionDiagnostic(id, 'agent-bundle-drift', { applied, expected, trigger, ...(peerInstanceId ? { peerInstanceId: String(peerInstanceId) } : {}) });
      // A session that IS an
      // ended local program lane is SKIPPED — no park, no relaunch, no restore. The relaunch exists to
      // carry a LIVE session onto the bundle the box now owes it; it must never revive a lane the SA
      // ended, and the drift pass must not be a SECOND closer either (an earlier version parked every such lane here
      // every 30 s — a box journal of refusals — while the lane-close follow-through already owns the
      // close and its retry discipline). One closer, one retry policy: this pass only gets out of the way
      // and counts what it left alone.
      if (_isClosedLaneForDrift(id)) {
        summary.closedLane += 1; S._driftPending.delete(id);
        wsOutbound.recordSessionDiagnostic(id, 'agent-bundle-drift-closed-lane', { skipped: true });
        continue;
      }
      // At most two relaunch attempts per (session, expected tree). A third observation for the
      // SAME pair gives up — the tree may be permanently unusable for this session — and reports it.
      const prior = S._driftAttempts.get(id);
      const attempts = prior && prior.expected === expected ? prior.count : 0;
      if (attempts >= S.DRIFT_MAX_ATTEMPTS) {
        summary.gaveUp += 1; S._driftPending.delete(id);
        wsOutbound.recordSessionDiagnostic(id, 'agent-bundle-drift-gave-up', { applied, expected, attempts });
        continue;
      }
      const gate = await _relaunchGateFor(session, now); // The shared gate — see its own doc
      if (!gate.ok) {
        // A deferral is NOT a relaunch attempt. The two-attempt budget is consumed only below, by a
        // park that was actually attempted — so a foreground deferral (active-tab / recent-focus),
        // however many sweeps the user keeps looking at the tab, never retires its relaunch budget.
        summary.deferred += 1; S._driftPending.set(id, gate.protections);
        wsOutbound.recordSessionDiagnostic(id, 'agent-bundle-relaunch-deferred', { protections: gate.protections, composer: session._parkComposerDraft?.reason || null, attempts });
        continue;
      }
      const parked = await S.sessionPark.parkSession(id, { manual: true, relaunch: true, reason: 'agent-bundle-drift' });
      if (!parked || parked.ok !== true) {
        const protection = `park-refused:${parked?.code || 'unknown'}`;
        summary.deferred += 1; S._driftPending.set(id, [protection]);
        wsOutbound.recordSessionDiagnostic(id, 'agent-bundle-relaunch-deferred', { protections: [protection] });
        continue;
      }
      // The same placeholder preconditions lib/lead-model-switch-runtime.js:570 checks: a wake
      // already in flight (or a session that already woke) started WITHOUT this relaunch, so
      // starting again would dedupe onto it.
      const placeholder = S.getSession(id);
      const started = placeholder && placeholder._restoreDeferred === true && !placeholder._activationStartPromise
        ? await startDeferred._startDeferredRestoreSession(placeholder, { source: 'remote-activate', clientKind: 'api' })
        : false;
      // A false `started` is an attempt too and leaves the session pending for the next sweep.
      S._driftAttempts.set(id, { expected, count: attempts + 1 });
      wsOutbound.recordSessionDiagnostic(id, 'agent-bundle-relaunch', { applied, expected, attempt: attempts + 1, started: started === true });
      if (started === true) { summary.relaunched += 1; S._driftPending.delete(id); }
      else { summary.deferred += 1; S._driftPending.set(id, ['restore-not-started']); }
    } catch (error) {
      S.errorSink.report('agent-bundle-drift', error, { sessionId: id, trigger }); // REPORT: one bad session never stops the pass
    }
  }
  return summary;
}

/** The dead-lead relaunch reconciler — the drift
 *  reconciler's twin. A lead flagged at restore (`_leadRouteAdoptFailed`) keeps a live process whose
 *  proxy owner is tombstoned, so every request is 401 `native_owner_unknown`; only a NEW process mints a
 *  fresh owner, and the relaunch park is the existing, gated way to get one. Single-flight: a sweep, a
 *  boot and a resume that all fire in the same tick share one pass. The pass is a no-op when nothing is
 *  flagged, so the cost on a healthy box is one filter over ~30 sessions.
 *  @returns {Promise<{checked:number, relaunched:number, deferred:number, gaveUp:number}>} */
function _reconcileLeadRouteDeadRelaunch(options = {}) {
  if (S._leadDeadRelaunchPromise) return S._leadDeadRelaunchPromise;
  S._leadDeadRelaunchPromise = _runLeadRouteDeadRelaunchPass(options)
    .catch((error) => {
      S.errorSink.report('lead-route-dead-relaunch', error, { trigger: options.trigger || 'sweep' }); // REPORT: a relaunch failure is never a boot failure
      return null;
    })
    .finally(() => { S._leadDeadRelaunchPromise = null; });
  return S._leadDeadRelaunchPromise;
}

/** The server-side seams of `runLeadRouteDeadRelaunchPass` (lib/lead-route-dead-relaunch.js). Every input
 *  is the SAME one the drift pass uses, `_relaunchGateFor` included, so the two relaunches can only ever
 *  agree on what "safe to park" means. `S._leadDeadAttempts` is the two-attempt budget
 *  (id -> {count, gaveUp}); it is created lazily here rather than in server/init/08.js so this pass owns
 *  its own state. */
async function _runLeadRouteDeadRelaunchPass({ trigger = 'sweep' } = {}) {
  if (!(S._leadDeadAttempts instanceof Map)) S._leadDeadAttempts = new Map();
  return leadRouteDeadRelaunch.runLeadRouteDeadRelaunchPass({
    sessions: pactiveSession._listableSessions(),
    gate: (session) => _relaunchGateFor(session, Date.now()),
    park: (id, parked) => S.sessionPark.parkSession(id, parked),
    getSession: (id) => S.getSession(id),
    start: (placeholder) => startDeferred._startDeferredRestoreSession(placeholder, { source: 'remote-activate', clientKind: 'api' }),
    recordDiagnostic: (id, kind, fields) => wsOutbound.recordSessionDiagnostic(id, kind, fields),
    attempts: S._leadDeadAttempts,
    maxAttempts: S.DRIFT_MAX_ATTEMPTS,
    reportError: (id, error) => S.errorSink.report('lead-route-dead-relaunch', error, { sessionId: id, trigger }), // REPORT: one bad session never stops the pass
  });
}

/** routed-lead-token-replay (stranded-credential leads): the EM's explicit `memda_program_lane_resume` of ONE flagged lead —
 *  `deps.relaunchDeadLead` on the programs API (server/init/14.js), reached from
 *  lib/program/program-ops.js#laneResume when the lane's liveness verdict carries `credential_lost`.
 *
 *  It runs the SAME pass the automatic sweep runs (`_runLeadRouteDeadRelaunchPass` deltas below), limited
 *  to one session, but with two differences an EXPLICIT request earns:
 *    · the automatic budget is BYPASSED — this session's entry (count and `gaveUp` marker) is cleared
 *      first, so an EM that keeps asking after the sweep gave up still gets a real park+start attempt;
 *    · it is SINGLE-FLIGHT per session — a second call while a relaunch is in flight shares the first
 *      promise rather than parking and starting the same id twice.
 *  @returns {Promise<{ok:true, summary:object} | {ok:false, code:'resume_relaunch_deferred', protections:string[], summary:object}>} */
async function relaunchDeadLeadSession(sessionId, options = {}) {
  const id = String(sessionId || '');
  if (!id) return { ok: false, code: 'resume_relaunch_deferred', protections: ['no-session'], summary: null };
  if (!(S._leadDeadRelaunchSessions instanceof Map)) S._leadDeadRelaunchSessions = new Map();
  const inFlight = S._leadDeadRelaunchSessions.get(id);
  if (inFlight) return inFlight;
  const promise = _runLeadDeadRelaunchForSession(id, options);
  S._leadDeadRelaunchSessions.set(id, promise);
  try {
    return await promise;
  } finally {
    if (S._leadDeadRelaunchSessions.get(id) === promise) S._leadDeadRelaunchSessions.delete(id);
  }
}

/** The single-session body of `relaunchDeadLeadSession`. The session LIST is the caller's full one (the
 *  pass reconciles the budget map against it), so `only` is what restricts the work — never a one-element
 *  list, which would make the pass forget every other session's budget entry. */
async function _runLeadDeadRelaunchForSession(id, { trigger = 'lane-resume' } = {}) {
  if (!(S._leadDeadAttempts instanceof Map)) S._leadDeadAttempts = new Map();
  // An explicit EM resume is never refused by an exhausted automatic budget: clear this session's entry
  // (count AND the gaveUp marker) so the pass below reads a fresh zero for it.
  S._leadDeadAttempts.delete(id);
  let outcome = null;
  const summary = await leadRouteDeadRelaunch.runLeadRouteDeadRelaunchPass({
    sessions: pactiveSession._listableSessions(),
    only: id,
    gate: (session) => _relaunchGateFor(session, Date.now()),
    park: (sessionId, parked) => S.sessionPark.parkSession(sessionId, parked),
    getSession: (sessionId) => S.getSession(sessionId),
    start: (placeholder) => startDeferred._startDeferredRestoreSession(placeholder, { source: 'remote-activate', clientKind: 'api' }),
    recordDiagnostic: (sessionId, kind, fields) => wsOutbound.recordSessionDiagnostic(sessionId, kind, fields),
    attempts: S._leadDeadAttempts,
    maxAttempts: S.DRIFT_MAX_ATTEMPTS,
    onOutcome: (sessionId, verdict) => { if (sessionId === id) outcome = verdict; },
    reportError: (sessionId, error) => S.errorSink.report('lead-route-dead-relaunch', error, { sessionId, trigger }), // REPORT: one bad session never stops the pass
  });
  // `relaunched` is the ONE success signal: a fresh process was started for this id. Every other
  // terminal (an unstarted placeholder, a gate/park deferral) is the transient refusal the EM retries.
  if (outcome && outcome.outcome === 'relaunched') return { ok: true, summary };
  return { ok: false, code: 'resume_relaunch_deferred', protections: (outcome && outcome.protections) || [], summary };
}

/** The policy-drift relaunch reconciler — the dead-lead reconciler's twin. A
 *  Claude lead running without the compaction policy the box owes it now (its window fixed at spawn)
 *  cannot be fixed in place, so this pass relaunches it on the same id through the same gate. Single-
 *  flight: a sweep and a boot that fire in the same tick share one pass.
 *  @returns {Promise<{checked:number, drifted:number, relaunched:number, deferred:number, skipped:number, gaveUp:number}|null>} */
function _reconcileLeadPolicyDrift(options = {}) {
  if (S._leadPolicyDriftPromise) return S._leadPolicyDriftPromise;
  S._leadPolicyDriftPromise = _runLeadPolicyDriftPass(options)
    .catch((error) => {
      S.errorSink.report('lead-policy-drift', error, { trigger: options.trigger || 'sweep' }); // REPORT: a relaunch failure is never a boot failure
      return null;
    })
    .finally(() => { S._leadPolicyDriftPromise = null; });
  return S._leadPolicyDriftPromise;
}

/** The server-side seams of `runLeadPolicyDriftPass` (lib/lead-policy-drift-relaunch.js). Every input is
 *  the SAME one the bundle/dead-lead passes use — `_relaunchGateFor` above all — so the three relaunches
 *  can only ever agree on what "safe to park" means. `S._leadPolicyDriftAttempts` is the two-attempt
 *  budget keyed by (id, expected window); it is created lazily here rather than in server/init/08.js so
 *  this pass owns its own state. */
async function _runLeadPolicyDriftPass({ trigger = 'sweep' } = {}) {
  if (!(S._leadPolicyDriftAttempts instanceof Map)) S._leadPolicyDriftAttempts = new Map();
  return leadPolicyDrift.runLeadPolicyDriftPass({
    sessions: pactiveSession._listableSessions(),
    isWorker: (session) => S.isWorkerSessionObj(session),
    agentOf: (session) => recordRuntime._remoteTerminalAgentType(session),
    hasLiveProcess: (session) => !!(session.ptyProcess && session.pid),
    applied: (id) => leadPolicy.appliedPolicyFor(id),
    expected: (id) => leadPolicy.expectedLeadPolicy(id),
    isClosedLane: (id) => _isClosedLaneForDrift(id),
    bundleDriftPending: (id) => S._driftPending.has(id),
    gate: (session) => _relaunchGateFor(session, Date.now()),
    park: (id, parked) => S.sessionPark.parkSession(id, parked),
    getSession: (id) => S.getSession(id),
    // Rule: a session with no model call for 5 minutes. The REAL fields, each verified in the
    // tree — `session.lastPtyActivity` (lib/session-stream.js:497, lib/api/session-attach.js:436,
    // lib/session-create/response.js:631), `session._lastRawPtyOutputAt` (lib/api/session-attach.js:380,
    // lib/session-create/response.js:743), `session.lastMeaningfulActivityAt`
    // (server/parts/25-broadcast-analysis.js:685), and the status LEDGER's model evidence
    // `lastAgentEvidenceAt` / `lastAgentOutputAt` (lib/session-status-ledger.js:134-135, set at :677-678)
    // plus the OPEN provider turn's `startedAt` (lib/session-status-ledger.js:689) — the closest thing to
    // "the last model call". `session.lastPtyOutputAt` / `lastProviderCallAt` do not exist on a runtime
    // session (the first is derived by the lifecycle view, 26-record-lifecycle.js:95), so they are not read.
    lastActivityAt: (session) => {
      const ledger = S._statusLedgerFor(session);
      const turn = typeof ledger?.providerTurnView === 'function' ? ledger.providerTurnView(Date.now()) : null;
      const at = Math.max(
        Number(session.lastPtyActivity) || 0,
        Number(session._lastRawPtyOutputAt) || 0,
        Number(session.lastMeaningfulActivityAt) || 0,
        Number(ledger?.lastAgentEvidenceAt) || 0,
        Number(ledger?.lastAgentOutputAt) || 0,
        Number(turn?.startedAt) || 0,
      );
      return at > 0 ? at : null;
    },
    start: (placeholder) => startDeferred._startDeferredRestoreSession(placeholder, { source: 'remote-activate', clientKind: 'api' }),
    recordDiagnostic: (id, kind, fields) => wsOutbound.recordSessionDiagnostic(id, kind, fields),
    attempts: S._leadPolicyDriftAttempts,
    relaunchEnabled: leadPolicy.policyDriftRelaunchEnabled(),
    maxAttempts: S.DRIFT_MAX_ATTEMPTS,
    reportError: (id, error) => S.errorSink.report('lead-policy-drift', error, { sessionId: id, trigger }), // REPORT: one bad session never stops the pass
  });
}

/** The TIMER caller of the
 *  stop-compact rule — a session that went quiet WITHOUT a Stop (a background task, a parked wait)
 *  never gets a hook, so the sweep is what fires it. Throttled at 60 s rather than the drift pass's
 *  5 min, because the window it serves is only 20 min wide ([30, 50) min of idle). The whole cost when
 *  there is nothing to do is the reader set's own cheap filter (lib/stop-compact.js#runStopCompactSweep
 *  → deps.listSessions). `S._stopCompactLastAt` is the throttle and owns nothing else; the deps are
 *  built once and cached on `S._stopCompactDeps` (the drift-pass throttle pattern, 27-state-sync.js:487). */
function _maybeRunStopCompactSweep() {
  if (Date.now() - Number(S._stopCompactLastAt || 0) < stopCompact.STOP_COMPACT.SWEEP_THROTTLE_MS) return;
  S._stopCompactLastAt = Date.now();
  if (!S._stopCompactDeps) {
    S._stopCompactDeps = stopCompactWiring.buildStopCompactDeps(S, {
      // Reach the pool through the
      // module that OWNS it, like every sibling caller (server/init/14.js:154/188/395/455/538).
      // `S` (server/state.js) never carries the read-pool op — server/init/14.js:842 assigns it into
      // the sessions API config object, not onto S — so reaching it directly through S would resolve
      // to `undefined` and every sweep ledger read would fall back to the badge, never a real read.
      // Required lazily, NOT at module top level: 06-run-ctm -> 01-ws-outbound -> 27-state-sync is a
      // require cycle, so the 27 -> 06 edge stays out of load order (a cached require per read is free).
      runReadPoolOp: (op, payload, options) => require('./06-run-ctm')._runReadPoolOp(op, payload, options),
      recordDiagnostic: (id, kind, fields) => wsOutbound.recordSessionDiagnostic(id, kind, fields),
    });
  }
  void stopCompact.runStopCompactSweep({ trigger: 'sweep', ...S._stopCompactDeps })
    .catch((error) => S.errorSink.report('stop-compact-sweep', error)); // REPORT: one bad sweep never stops the tick
}

// Empty drafts and the drafts of sessions CTM no longer knows are swept at most
// once an hour — `S._draftSweepLastAt` is the throttle and owns nothing else (the `_maybeRunStopCompactSweep`
// idiom above, kept out of `_runLifecycleSweep`'s own-line budget). `S.dbModule` is the db MODULE
// (db-owner-client), never a raw handle (server/parts/30-wait-state.js:495); a session is known when the
// live map has it OR `getSessionRowMetadata` finds its canonical row (db/parts/23-get-session.js:220 —
// undefined for an unknown id).
function _maybeRunDraftSweep() {
  if (!queueDraftStore.draftSweepDue(S._draftSweepLastAt, Date.now())) return;
  S._draftSweepLastAt = Date.now();
  void queueDraftStore.sweepDrafts({
    db: S.dbModule,
    listByPrefix: (prefix) => S._controlSnapshot.getSettingsByPrefix(prefix),
    isSessionKnown: (id) => S.sessions.has(id) || !!S.dbModule.getSessionRowMetadata(id),
    now: Date.now(),
  }).catch((error) => S.errorSink.report('queue-draft-sweep', error)); // REPORT: one bad sweep never stops the tick
}

async function _runLifecycleSweep() {
  if (S._lifecycleSweepRunning) return;
  S._lifecycleSweepRunning = true;
  try {
    // The retry path a deferred relaunch needs. Nothing pending => no enumeration at all.
    if (S._driftPending.size > 0) void _reconcileAgentBundleDrift({ trigger: 'sweep' });
    // The same retry path for a dead lead. The flag is the whole gate — nothing flagged
    // means nothing to do, so a healthy box never even builds the pass's ctx.
    if (pactiveSession._listableSessions().some((session) => !!session._leadRouteAdoptFailed)) void _reconcileLeadRouteDeadRelaunch({ trigger: 'sweep' });
    // The same retry path for a policy-stale lead, but at most once every 5 minutes —
    // the pass compares an in-memory index per session, and a relaunch is a heavy, cache-paying action,
    // so the 30 s sweep is far too eager. `S._leadPolicyDriftLastAt` is the throttle and owns nothing else.
    if (Date.now() - Number(S._leadPolicyDriftLastAt || 0) >= 300000) { S._leadPolicyDriftLastAt = Date.now(); void _reconcileLeadPolicyDrift({ trigger: 'sweep' }); }
    _maybeRunDraftSweep(); // The hourly orphan-draft sweep's TIMER caller
    _maybeRunStopCompactSweep(); // The stop-compact rule's TIMER caller
    // A session that ENDED can never refuse again, so its refusal-log state goes with
    // it — the same reconciliation the two drift maps get at :159-160. The ~30 live sessions are the
    // whole live set, so this forgives a session's suppression window one sweep (≤30 s) after it closes.
    S._parkRefusalLog?.prune?.(S.sessions.keys());
    const snapshot = await _sampleLifecycleResources();
    recordLifecycle._broadcastLifecyclePressureStatus();
    const now = Date.now();
    const pressure = S._lifecycleConfig.pressurePark
      ? S._lifecyclePressure.level
      : 'normal';
    const connectedClients = recordLifecycle._connectedLifecycleClientCount();
    // The raw RSS/footprint rollup of the live set now lives inside the seam
    // (MemoryBudgetController.observe({ sessions })), so the sweep hands over the sessions
    // rather than summing them itself. The "null the moment any session lacks a
    // footprint" rule moved with it (lib/session-lifecycle.js MemoryBudgetController.observe).
    const budget = S._lifecycleMemoryBudget.observe({ now, sessions: recordLifecycle._liveLifecycleSessions(), pressure });
    S._lastLifecycleBudget = budget;
    // The warn episode's own clock -- starts on the first
    // sweep whose pressure is 'warn' after a non-warn sweep, clears the instant pressure
    // leaves warn. automaticParkSweepPolicy's warnPark gate reads warnPersistedMs below so
    // warn only starts parking once it has genuinely persisted, not on its very first sample.
    if (pressure === 'warn') {
      if (!S._lifecycleWarnEpisodeStartedAt) S._lifecycleWarnEpisodeStartedAt = now;
    } else {
      S._lifecycleWarnEpisodeStartedAt = 0;
    }
    const warnPersistedMs = S._lifecycleWarnEpisodeStartedAt
      ? Math.max(0, now - S._lifecycleWarnEpisodeStartedAt)
      : 0;
    const idleEnabled = S._lifecycleConfig.idlePark === true;
    // Trim still runs first at warn -- it's free and sometimes sufficient -- but
    // a warn-tier trim that frees nothing must not by itself zero every park lane
    // below (`trimOnly` must not force park). Its freedMB instead feeds
    // automaticParkSweepPolicy's warnPark gate.
    const shouldTrim = pressure === 'warn' && S._lifecycleConfig.pressureTrimFirst;
    let trimFreedMB = 0;
    let lastTrim = null;
    if (shouldTrim) {
      // Awaited so `trim.mirrorRowsTrimmed` is real by the time it is journaled --
      // the mirror shrink is an IPC round-trip into the pooled host process.
      // shouldTrim is only true when pressure === 'warn' (see above), so this is
      // always non-critical in practice today -- passed explicitly anyway so the call site
      // documents the intent rather than relying on that being true forever.
      const trim = await checkpointWal._trimMemoryPressureCaches('lifecycle-warn', { critical: pressure === 'critical' });
      trimFreedMB = Number(trim.freedMB) || 0;
      lastTrim = trim;
      if (S._lifecycleConfig.parkJournal) {
        S.appendParkRecord({
          event: 'pressure-trim',
          id: '',
          reason: 'pressure',
          host: recordLifecycle._lifecycleJournalHost(),
          trim,
        });
      }
    }
    const policy = S.automaticParkSweepPolicy(S._lifecycleConfig, {
      pressure,
      liveCount: recordLifecycle._liveLifecycleSessions().length,
      warnPersistedMs,
      trimFreedMB,
    });
    const { config, pressureMode } = policy;
    // The live-session COUNT limit is gone from CTM entirely (an earlier change): no lifecycle
    // config key bounds it any more, so this target cannot be derived from one. Critical MEMORY
    // pressure keeps the relief it had with the old default cap of 50 ("park down to 25 live
    // sessions"), as this fixed number. A target of 0 would make computeParkSweepMaxParks read
    // `liveCount - 0`, i.e. every live session parkable in one critical sweep. This is
    // memory-pressure relief only; nothing parks or refuses for count outside critical pressure.
    const CRITICAL_PRESSURE_LIVE_TARGET = 25;
    const pressureTarget = pressure === 'critical' ? CRITICAL_PRESSURE_LIVE_TARGET : 0;
    // Idle and rss-budget lanes are computed exactly as they would be under
    // normal pressure -- warn no longer zeroes them (computeParkSweepMaxParks combines the
    // pressure lane and the idle/rss-budget lane by MAX, never a sum: 1 park per sweep stays
    // the ceiling outside critical).
    const maxParks = S.computeParkSweepMaxParks({
      pressure,
      liveCount: recordLifecycle._liveLifecycleSessions().length,
      pressureTarget,
      warnPark: policy.warnPark,
      parkMaxPerSweep: S._lifecycleConfig.parkMaxPerSweep,
      idleEnabled,
      budgetActionable: budget.actionable,
    }).maxParks;
    // The stripped pressure-relief predicate (no idle wait) is now reserved for
    // critical alone -- warn-tier parks (and the idle/rss-budget lanes) use the plain idle
    // predicate (config): trueIdle >= parkIdleFloorMs, busy-truth, hidden, past visibility
    // grace, not pinned/MRU.
    const selectionConfig = pressure === 'critical'
      ? recordLifecycle._lifecyclePressureReliefConfig()
      : config;
    const attempted = new Set();
    for (let parked = 0; parked < maxParks; parked += 1) {
      const views = recordLifecycle._liveLifecycleSessions()
        .filter(session => !attempted.has(session.id))
        .map(session => recordLifecycle._sessionLifecycleView(session, { now }));
      const victim = S.selectParkVictim(
        views,
        { now, connectedClients },
        selectionConfig,
        { pressure: pressureMode || budget.actionable },
      );
      if (!victim) {
        if (S._lifecycleConfig.parkJournal && (pressureMode || budget.actionable)) {
          for (const view of views) {
            const refusal = S.evaluatePark(view, { now, connectedClients }, selectionConfig);
            // One row per session per STATE CHANGE, not one per sweep — the shared
            // refusal log suppresses the unchanged ones and the row carries `repeats` on a heartbeat.
            const row = _refusalJournalRow(S._parkRefusalLog, view, refusal, {
              reason: pressureMode ? 'pressure' : 'rss-budget',
              gate: recordLifecycle._lifecycleJournalGate(S.sessions.get(view.id), refusal, pressureMode ? 'pressure' : 'cap'),
              host: recordLifecycle._lifecycleJournalHost(),
              victimRssMB: Number(view.rssMB) || 0,
            });
            if (row) S.appendParkRecord(row);
          }
        }
        break;
      }
      // Warn gets its own reason label -- distinct from critical's
      // 'pressure' -- so the journal shows which tier actually drove the park.
      // A park during warn is a WARN-TIER park only when the warn lane armed it
      // (trim freed < warnTrimMinMB after warnParkGraceMs). The idle / rss-budget lanes keep
      // firing under warn by design and keep their own reason -- labelling them 'warn'
      // would make the journal claim the warn tier reclaimed bytes the idle lane did.
      const parkReason = pressure === 'critical'
        ? 'pressure'
        : (pressure === 'warn' && policy.warnPark === true
          ? 'warn'
          : (budget.actionable ? 'rss-budget' : 'idle'));
      if (S._lifecycleConfig.idleParkShadow) {
        const shadowSession = S.sessions.get(victim.id);
        if (shadowSession && !shadowSession._lifecycleShadowCandidateAt) {
          shadowSession._lifecycleShadowCandidateAt = now;
          shadowSession._lifecycleShadowReclaimMB = Number(victim.rssMB || 0);
          shadowSession._lifecycleShadowObservedActivity = false;
          S._lifecycleDiagnostics.recordShadow({
            id: victim.id,
            action: 'candidate',
            rssMB: victim.rssMB,
            reason: parkReason,
            signals: snapshot?.signals || {},
          });
        }
        console.log(`[lifecycle-shadow] would-park id=${String(victim.id).slice(0, 8)} reason=${parkReason} rssMB=${Number(victim.rssMB || 0).toFixed(1)} signals=${JSON.stringify(snapshot?.signals || {})}`);
        if (S._lifecycleConfig.parkJournal) {
          const decision = S.evaluatePark(victim, { now, connectedClients }, selectionConfig);
          S.appendParkRecord({
            event: 'would-park',
            id: victim.id,
            reason: parkReason,
            gate: recordLifecycle._lifecycleJournalGate(shadowSession, decision, pressureMode ? 'pressure' : (budget.actionable ? 'pressure' : 'idle')),
            host: recordLifecycle._lifecycleJournalHost(),
            victimRssMB: Number(victim.rssMB) || 0,
          });
        }
        attempted.add(victim.id);
        continue;
      }
      const result = await S.sessionPark.parkSession(victim.id, {
        reason: parkReason,
        policyConfig: selectionConfig,
        // Only warn parks carry the preceding trim's freedMB.
        trim: parkReason === 'warn' ? lastTrim : undefined,
      });
      if (!result.ok) {
        attempted.add(victim.id);
        continue;
      }
      if (pressureMode && parked + 1 < maxParks) await new Promise(resolve => setTimeout(resolve, 1_000));
    }
    if (snapshot?.pressure && snapshot.pressure !== pressure) {
      console.log(`[lifecycle] pressure hysteresis observed=${snapshot.pressure} effective=${pressure}`);
    }
  } finally {
    S._lifecycleSweepRunning = false;
  }
}

// The client
// declares the full set of sessions it views with ONE message ('view'); ws.viewing is the
// only per-socket truth (lib/ws/lifecycle.js's handleView; ws.focused/ws.viewing are the only
// two per-socket view-state fields left -- there is no separate mirror field any more).
// This section pushes that truth to each session's worker host as a per-viewer list -- gaining
// a viewer forces an immediate keyframe there (worker: case 'set-viewing'); losing one is
// silent (no background tier). Replaces the old visible/background union
// (lib/state-sync/effective-visibility.js, deleted) and its 'set-visibility' post.
function _viewersForSession(id) {
  const viewers = [];
  for (const ws of S.wss.clients) {
    if (ws.readyState === 1 && ws.viewing instanceof Set && ws.viewing.has(id)) {
      viewers.push({ clientId: String(ws.clientId || ''), socketGeneration: Number(ws.socketGeneration || 0) });
    }
  }
  return viewers;
}
// The old _stateSyncSessionIsVisible/_stateSyncSessionVisibility duplication
// collapses to one "has ≥1 viewer" shim -- every hidden/background-tier caller is gone, so a
// boolean is all any remaining reader needs.
function _sessionHasViewer(id) {
  for (const ws of S.wss.clients) {
    if (ws.readyState === 1 && ws.viewing instanceof Set && ws.viewing.has(id)) return true;
  }
  return false;
}
// True iff some OPEN socket
// has this worker open in a read-only review tab -- the `reviewIds` set lib/ws/lifecycle.js#handleView
// writes to ws.reviewing. Same loop as _sessionHasViewer above, a DIFFERENT per-socket set: a finished
// worker opens in the reader, never in ws.viewing, so this is the only server-visible
// "the owner is looking at it" fact -- and only a client-declared set ends when the socket closes
// (never the global ui_active_session pref, which is last-writer-wins across browsers).
function isOpenByOwner(id) {
  for (const ws of S.wss.clients) {
    if (ws.readyState === 1 && ws.reviewing instanceof Set && ws.reviewing.has(id)) return true;
  }
  return false;
}
// The shown set a socket declared (ids [] while its
// window is hidden, shownIds = what the user has open) -- see lib/ws/lifecycle.js.
function _sessionIsDeclaredShown(id) { return S.wsLifecycleApi.sessionIsDeclaredShown(S.wss.clients, id); }
function _sendStateSyncVisibility(id) {
  if (!id) return;
  try {
    S.headlessWorker.postMessage({ type: 'set-viewing', sessionId: id, viewers: _viewersForSession(id) });
  } catch {}
} // sessionId -> last-pushed viewer key, to skip unchanged sets
function _pushViewingToWorker() {
  for (const id of S.sessions.keys()) {
    const viewers = _viewersForSession(id);
    const key = viewers.map(v => `${v.clientId}:${v.socketGeneration}`).sort().join(',');
    if (S._stateSyncViewingKeys.get(id) === key) continue; // this session's viewer set is unchanged
    S._stateSyncViewingKeys.set(id, key);
    _sendStateSyncVisibility(id);
  }
}
// The dedupe key above mirrors what the WORKER last received. Whenever the worker's
// viewer state for a session is wiped -- destroy (_destroySessionState), a same-id recreate, a
// session host that exits, or a host replaced by a handoff successor -- the key must go with it,
// or an unchanged viewer set is never re-posted and the recreated session suppresses every frame.
// Forget = delete the key; a recreate also pushes right away (the create no longer carries viewers).
function _forgetViewingKey(id) {
  if (id) S._stateSyncViewingKeys.delete(id);
}
function _resyncViewingForSession(id) {
  _forgetViewingKey(id);
  _pushViewingToWorker();
}

// A keystroke,
// keyframe-req, or terminal-bootstrap for a session this socket has never declared 'view' for
// is a client bug -- the server makes it a viewer (so frames start flowing) and records the bug,
// but never refuses the request on this account. It goes through the SAME gained-view path a
// `view` declaration runs (lib/ws/lifecycle.js impliedView -> handleView: attach + session.clients,
// paint aggregate, worker set-viewing push) -- a bare ws.viewing write would leave the worker's
// viewer set and the fan-out's session.clients behind, freezing the session after one keyframe. Only a live
// socket (one with a dispatch ctx) can view anything; a non-socket caller (HTTP remote input's
// pseudo-socket) implies nothing.
function _impliedView(ws, id, type, options = {}) {
  // A socket that closed meanwhile (e.g. during handleInput's awaited
  // envelope lookup) must never be re-attached as a viewer.
  if (!ws || !id || !ws._ctmWsCtx || ws.readyState !== 1) return;
  if (ws.viewing instanceof Set && ws.viewing.has(id)) return;
  S.wsLifecycleApi.impliedView(ws._ctmWsCtx, id, options);
  wsOutbound.recordSessionDiagnostic(id, 'view-implied', { type });
}

function _stateSyncHoldRestoreFrames(sessionId, reason) {
  if (!sessionId) return;
  const session = S.sessions.get(sessionId);
  if (!session) return;
  session._stateSyncRestoreHold = session._stateSyncRestoreHold || S.createRestoreHold(reason, Date.now());
  // The settle timer is output-driven (re-armed by each post-restore PTY chunk in
  // processPtyData). A session resumed idle at its prompt emits NO output after restore, so
  // a set-time backstop is required: otherwise the hold — and the frame-drop gate it controls —
  // could never release, silently dropping every state-sync render frame until a tab
  // switch repaints via the attach/snapshot path. Arm the absolute
  // release cap now so the hold can never outlive STATE_SYNC_RESTORE_REPAINT_MAX_MS regardless
  // of whether any output follows. (Idempotent with the output-path arming.)
  _armStateSyncRestoreHoldBackstop(session);
}

function _stateSyncHoldingRestoreFrames(session) {
  return !!(session && session._stateSyncRestoreHold);
}

function _stateSyncReleaseRestoreFrameHold(sessionId, reason) {
  if (!sessionId) return;
  const session = S.sessions.get(sessionId);
  if (!session || !session._stateSyncRestoreHold) return;
  const hold = session._stateSyncRestoreHold;
  session._stateSyncRestoreHold = null;
  clearTimeout(hold._settleTimer);
  clearTimeout(hold._maxTimer);
  session._stateSyncRestoreHoldReleasedAt = Date.now();
  session._stateSyncRestoreHoldReleaseReason = reason || 'released';
  if (hold.dropped) {
    const heldMs = Math.max(0, Date.now() - Number(hold.at || Date.now()));
    wsOutbound.recordSessionDiagnostic(sessionId, 'state-sync-restore-hold-released', {
      reason: session._stateSyncRestoreHoldReleaseReason,
      holdReason: hold.reason || '',
      dropped: hold.dropped,
      heldMs,
    });
    // This fires on BOTH the output-settle release and the backstop release (see
    // _armStateSyncRestoreHoldBackstop) — a restore hold that dropped frames deserves a console
    // line, not just a DB-only diagnostic.
    console.warn(`[state-sync] restore hold released session=${String(sessionId).slice(0, 8)} reason=${session._stateSyncRestoreHoldReleaseReason} dropped=${hold.dropped} heldMs=${heldMs}`);
  }
  if (_sessionHasViewer(sessionId)) {
    _sendStateSyncVisibility(sessionId);
    // deferIfBlank: this keyframe ends a RESTORE hold. If the resume repaint hasn't landed (mirror
    // is a blank cleared screen, cursor at home), defer the keyframe so the client doesn't flash a
    // blank screen with the caret at row 1 — it keeps the correct seeded screen until content lands.
    try {
      S.headlessWorker.postMessage({ type: 'keyframe-req', sessionId, deferIfBlank: true });
    } catch (error) {
      wsOutbound._reportWorkerIpc('keyframe', error, sessionId);
    }
  }
}
function _scheduleStateSyncRestoreHoldRelease(session, reason) {
  if (!session) return;
  const hold = session._stateSyncRestoreHold;
  if (!hold) return;
  // Absolute-release cap (idempotent) — shared with the set-time backstop so a hold can never
  // outlive STATE_SYNC_RESTORE_REPAINT_MAX_MS whether release was scheduled by output or not.
  _armStateSyncRestoreHoldBackstop(session);
  clearTimeout(hold._settleTimer);
  hold._settleTimer = setTimeout(() => {
    _stateSyncReleaseRestoreFrameHold(session.id, reason || 'restore-settle');
  }, S.STATE_SYNC_RESTORE_REPAINT_SETTLE_MS);
  if (typeof hold._settleTimer.unref === 'function') hold._settleTimer.unref();
}

// Arm ONLY the absolute-release cap on a restore frame-hold, at hold-set time. Unlike
// _scheduleStateSyncRestoreHoldRelease, this deliberately does NOT arm the settle timer:
// the settle path must stay output-driven so a fresh hold isn't released before the resume
// repaint lands (the deferIfBlank keyframe guard in _stateSyncReleaseRestoreFrameHold relies
// on this). This is the backstop that guarantees release even when no PTY output ever follows
// the restore (idle resumed session). Idempotent: a no-op once _maxTimer is set.
function _armStateSyncRestoreHoldBackstop(session) {
  if (!session || !session._stateSyncRestoreHold) return;
  S.armRestoreHoldBackstop(session._stateSyncRestoreHold, {
    maxMs: S.STATE_SYNC_RESTORE_REPAINT_MAX_MS,
    setTimeoutFn: setTimeout,
    onRelease: (releaseReason) => _stateSyncReleaseRestoreFrameHold(session.id, releaseReason),
  });
}

function _handleWebSocketUpgrade(req, socket, head) {
  if (require('../../lib/reach-links').maybeHandleAttach(req, socket, head)) return;
  if (S.rejectInvalidOriginUpgrade(req, socket)) return;
  // ONE classification for this upgrade — the deflate predicate and the connection
  // handler's ledger gate both read it (never req.headers.host).
  const tc = S.classifyTunnelRequest(req);
  // A hub→box dial declares its
  // role in a request header, because an ssh-forwarded upgrade is INDISTINGUISHABLE from a local
  // one by host/socket alone. The predicate is therefore "not local, OR the dialer said it
  // is a peer link" — a peer link is cross-machine traffic even when its socket ended on loopback,
  // which is exactly the case this closes. Advisory, never an auth input.
  const peerLink = peerLinkOf(req);
  S.admitTunnelCompressionOffer(req, () => tc.kind !== 'local' || !!peerLink);
  // This upgrade's OWN reach ingress
  // mark. `reachIngressOf` reads the frozen mark `lib/reach-ingress.js serveLink` stamps on every
  // connection that arrived over a dialed uplink, so a control WebSocket that rode the box's pool
  // uplink is named here by the very connection the box dialled. Nothing here is an auth input: it is
  // a DIAGNOSTIC (the owner-ask outbox now gates on `ws.auth` — see `server/init/08.js` — and the
  // decide-token store additionally refuses a socket whose mark disagrees with its principal).
  const reachIngress = require('../../lib/reach-ingress').reachIngressOf(req);
  const reachLinkInstanceId = reachIngress && reachIngress.linkInstanceId ? String(reachIngress.linkInstanceId) : '';
  const reachSource = reachIngress
    ? (String(reachIngress.linkId) === require('../../lib/reach-ingress').POOL_LINK_ID ? 'pool-uplink' : 'reach-grant')
    : '';
  S.wss.handleUpgrade(req, socket, head, (ws) => {
    ws.tunnelClass = tc;
    // The outbound counters key on this (server/parts/01-ws-outbound.js byLink).
    ws.peerLink = peerLink;
    // The uplink-connection identity this socket arrived on, and its transport source, both
    // kept as the diagnostic the decide-token store cross-checks against `ws.auth`.
    ws.reachLinkInstanceId = reachLinkInstanceId;
    ws.reachSource = reachSource;
    // The immediate owner-ask snapshot is
    // NOT sent here, before the socket authenticated: `ws.peerLink` is an ADVISORY request
    // header, so doing so would let any client declare `x-ctm-peer-link: control` and be
    // written ask titles, session labels and bounded command details before being refused 4001.
    // `sendTo` re-checks the principal, so only an authenticated peer-control socket is ever
    // handed a frame; the snapshot is sent from `server/init/08.js` right after `ws.auth = auth`.
    // The capabilities declared at upgrade. Parsed here so every socket carries the same
    // Set type; the fan-out is the first reader.
    ws.ctmCaps = capsOf(req);
    S.wss.emit('connection', ws, req);
  });
}
// sessions Map is imported from server-state.js (shared with api-prompts.js)

function closeWsForDeviceIds(deviceIds, code = 4004, reason = 'Device revoked') {
  const ids = new Set((Array.isArray(deviceIds) ? deviceIds : [deviceIds]).map(String).filter(Boolean));
  if (!ids.size) return 0;
  const purged = authorizeWs._purgeWsAuthTicketsForDeviceIds(Array.from(ids));
  let closed = 0;
  for (const client of S.wss.clients) {
    if (ids.has(String(client.auth?.deviceId || ''))) {
      closed += 1;
      try { client.close(code, reason); } catch {}
    }
  }
  return closed + purged;
}

function connectedDeviceIdsSnapshot() {
  const ids = new Set();
  for (const client of S.wss.clients) {
    if (client.readyState !== 1) continue;
    const id = String(client.auth?.deviceId || '');
    if (id) ids.add(id);
  }
  return Array.from(ids);
}
async function _connectionHealthForPairing() {
  const now = Date.now();
  if (S._pairingHealthCache.payload && now - S._pairingHealthCache.checkedAt < 10_000) {
    return S._pairingHealthCache.payload;
  }
  if (S._pairingHealthCache.inFlight) return S._pairingHealthCache.inFlight;
  S._pairingHealthCache.inFlight = S.connectionHealth.getConnectionHealth({
    configDir: S.CONFIG_DIR,
    port: S.PORT,
    db: S.dbModule.getDb(),
    tlsConfig: S._tlsConfig,
    declaredPairableOrigins: S._declaredPairableOrigins,
  }).then((payload) => {
    // Attach the egress-ledger snapshot — vendor
    // reconciliation, Microsoft's own quota window, pace — next to tunnel_block, in the ONE payload
    // both /api/setup/connection-health and /api/phone/health consume; a ledger failure never breaks it.
    try {
      S.connectionHealth.attachTunnelEgressTruth(payload, S._tunnelEgressLedger, Date.now());
    } catch {
      S.connectionHealth.attachTunnelEgressTruth(payload, null); // expected: ledger unavailable — health still renders without the egress truth
    }
    // The tunnel is delivering Host: localhost
    // while its managed host runs in header-passthrough mode (`tunnel_header_passthrough`, put
    // on this payload by lib/connection-health.js from the detect record it already made) — which
    // is exactly the shape that defeated the old Host gates. Both surfaces render ONE advisory
    // line from this boolean; it never blocks and nothing else branches on it. Nothing is
    // re-detected here: the witness says what arrived, the payload says which mode the host is in.
    payload.tunnel_host_header_mismatch = payload.tunnel_header_passthrough === true
      && !!(payload.tunnel_egress && payload.tunnel_egress.host_header_observed === 'loopback');
    // The line itself is server-built (one wording, lib/phone-access-health.js) so the desktop
    // card renders it verbatim instead of re-wording it client-side.
    payload.tunnel_host_header_note = payload.tunnel_host_header_mismatch ? S.TUNNEL_HOST_HEADER_NOTE : '';
    S._pairingHealthCache.payload = payload;
    S._pairingHealthCache.checkedAt = Date.now();
    return payload;
  }).finally(() => { S._pairingHealthCache.inFlight = null; });
  return S._pairingHealthCache.inFlight;
}

async function _validatePairingOriginHealth(origin) {
  let candidate = '';
  let candidateUrl = null;
  try { candidateUrl = new URL(origin); candidate = candidateUrl.origin; } catch {}
  if (!candidate) {
    return { ok: false, code: 'phone_origin_invalid', error: 'Choose a valid HTTPS phone URL.' };
  }
  const cloudflare = S.cloudflareAccessVerifier.publicConfig();
  if (cloudflare.configured && (cloudflare.hosts || []).includes(candidateUrl.hostname.toLowerCase())) {
    return { ok: true };
  }
  const health = await _connectionHealthForPairing();
  const pairable = (health.pairable_origins || []).some((value) => {
    try { return new URL(value).origin === candidate; } catch { return false; }
  });
  if (pairable) return { ok: true };
  const recommended = health.recommended_origin || '';
  return {
    ok: false,
    code: 'phone_origin_unhealthy',
    error: recommended
      ? 'That phone URL is not healthy yet. Use the verified recommended URL shown on the Access page.'
      : 'No phone URL has passed reachability and certificate checks yet. CTM will keep repairing it automatically.',
  };
}

function _canonicalAgentWebEventAtIngress(ctmSessionId, evt, session = S.sessions.get(String(ctmSessionId || ''))) {
  return S._agentWebStreamIngress.canonicalize(ctmSessionId, evt, {
    adapter: recordRuntime._runtimeAdapterForSession(session),
    agentSessionId: evt?.agentSessionId || evt?.sessionId || recordRuntime._runtimeAgentSessionIdForSession(session),
  });
}

function _streamEventWsPayload(ctmSessionId, evt = {}, canonical = null) {
  return S._agentWebStreamIngress.projectWsPayload(ctmSessionId, evt, canonical);
}
exports._lifecycleResourceRoots = _lifecycleResourceRoots;
exports._sampleLifecycleResources = _sampleLifecycleResources;
exports._stampSpawnAgentBundle = _stampSpawnAgentBundle;
exports._appliedTreeForSession = _appliedTreeForSession;
exports._liveAgentBundleTreeHexes = _liveAgentBundleTreeHexes;
exports._readAppliedTreeFromProcess = _readAppliedTreeFromProcess;
exports._readAppliedLeadPolicyFromProcess = _readAppliedLeadPolicyFromProcess;
exports._refusalJournalRow = _refusalJournalRow;
exports._reconcileAgentBundleDrift = _reconcileAgentBundleDrift;
exports._runAgentBundleDriftPass = _runAgentBundleDriftPass;
exports._relaunchGateFor = _relaunchGateFor;
exports._reconcileLeadRouteDeadRelaunch = _reconcileLeadRouteDeadRelaunch;
exports._runLeadRouteDeadRelaunchPass = _runLeadRouteDeadRelaunchPass;
exports.relaunchDeadLeadSession = relaunchDeadLeadSession;
exports._reconcileLeadPolicyDrift = _reconcileLeadPolicyDrift;
exports._runLeadPolicyDriftPass = _runLeadPolicyDriftPass;
exports._runLifecycleSweep = _runLifecycleSweep;
exports._viewersForSession = _viewersForSession;
exports._sessionHasViewer = _sessionHasViewer;
exports.isOpenByOwner = isOpenByOwner; // The retention open-guard's reader
exports._sessionIsDeclaredShown = _sessionIsDeclaredShown;
exports._sendStateSyncVisibility = _sendStateSyncVisibility;
exports._pushViewingToWorker = _pushViewingToWorker;
exports._forgetViewingKey = _forgetViewingKey;
exports._resyncViewingForSession = _resyncViewingForSession;
exports._impliedView = _impliedView;
exports._stateSyncHoldRestoreFrames = _stateSyncHoldRestoreFrames;
exports._stateSyncHoldingRestoreFrames = _stateSyncHoldingRestoreFrames;
exports._stateSyncReleaseRestoreFrameHold = _stateSyncReleaseRestoreFrameHold;
exports._scheduleStateSyncRestoreHoldRelease = _scheduleStateSyncRestoreHoldRelease;
exports._armStateSyncRestoreHoldBackstop = _armStateSyncRestoreHoldBackstop;
exports._handleWebSocketUpgrade = _handleWebSocketUpgrade;
exports.closeWsForDeviceIds = closeWsForDeviceIds;
exports.connectedDeviceIdsSnapshot = connectedDeviceIdsSnapshot;
exports._connectionHealthForPairing = _connectionHealthForPairing;
exports._validatePairingOriginHealth = _validatePairingOriginHealth;
exports._canonicalAgentWebEventAtIngress = _canonicalAgentWebEventAtIngress;
exports._streamEventWsPayload = _streamEventWsPayload;
