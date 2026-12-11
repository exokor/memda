const S = require('../state');
const wsOutbound = require('../parts/01-ws-outbound');
const pdbOwner = require('../parts/05-db-owner');
const runCtm = require('../parts/06-run-ctm');
const getHeadless = require('../parts/08-get-headless');
const checkpointWal = require('../parts/10-checkpoint-wal');
const scheduleRecent = require('../parts/17-schedule-recent');
const broadcastAnalysis = require('../parts/25-broadcast-analysis');
const recordLifecycle = require('../parts/26-record-lifecycle');
const stateSync = require('../parts/27-state-sync');
const waitState = require('../parts/30-wait-state');
const cachedSnapshot = require('../parts/35-cached-snapshot');
const imageDelivery = require('../parts/36-image-delivery');
const executeGeometry = require('../parts/37-execute-geometry');
const handleClient = require('../parts/38-handle-client');
const smartRouting2 = require('../parts/40-smart-routing-2');
const pactiveSession = require('../parts/42-active-session');
const restoreIdentity = require('../parts/45-restore-identity');
const heartbeatToken = require('../parts/46-heartbeat-token');
const refreshSession = require('../parts/47-refresh-session');
const startDeferred = require('../parts/54-start-deferred');
const path = require('path');
const GEOMETRY_REVOKE_GRACE_MS = 15000;


// reuse the same byte-budget primitive the live-terminal snapshot cache uses
// (~:28657) instead of a hand-rolled clamp/evict/cap trio -- clamped byte decrement,
// delete-before-set insertion ordering, oldest-first eviction skipping the just-admitted
// entry, and an explicit per-entry cap all come from the module. `maxEntryBytes` is set
// equal to `maxBytes`: one exited snapshot may fill the whole pool, but can never exceed
// it and silently leave the pool permanently over budget.
S._exitedSnapshotBudget = S.createTerminalSnapshotBudget({
  maxBytes: S.EXITED_TERMINAL_SNAPSHOT_MAX_BYTES,
  maxEntryBytes: S.EXITED_TERMINAL_SNAPSHOT_MAX_BYTES,
  onEvict: (sessionId) => S.exitedTerminalSnapshots.delete(sessionId),
});

S._codexHistoryCursorRepairAt = new Map();

// The worker starts with the newest messages and adaptively grows only until the line cap is full.
// This preserves the byte-identical tail optimization without running SQLite or render work on main.
S.CODEX_ROLLOUT_HISTORY_TAIL_SEED_MSGS = Math.max(
  16,
  Number(process.env.CTM_CODEX_ROLLOUT_HISTORY_TAIL_SEED_MSGS) || 256,
);
S.CODEX_ROLLOUT_HISTORY_TAIL_MAX_MSGS = Math.min(S.CODEX_ROLLOUT_HISTORY_MSG_CAP, 1000);



// Extracted to lib/restore-prepare-retry.js (createScheduleDeferredRestoreStart); semantics unchanged.
// onSkip is the wakeSkips sink -- reason plumbing only, no return value changes.
S._scheduleDeferredRestoreStart = S.createScheduleDeferredRestoreStart({ getSession: S.getSession, startDeferredRestoreSession: (session, opts) => startDeferred._startDeferredRestoreSession(session, opts), onSkip: recordLifecycle._restoreWakeSkipSink });

S._scheduleDeferredRestoreRetry = S.createScheduleDeferredRestoreRetry({ getSession: S.getSession, recordSessionDiagnostic: wsOutbound.recordSessionDiagnostic, scheduleStart: S._scheduleDeferredRestoreStart, onSkip: recordLifecycle._restoreWakeSkipSink });






S._durableInputDispatchTails = new Map();
S._durableInputDispatchCoordinator =
  S.CTM_CLASSIFY_TAIL_BOUND
    ? S.runtimeInputPhaseCache.createDurableInputDispatchCoordinator()
    : null;

// the closed list of
// reasons a 'refused' outcome may carry. 'terminal_input_<admission reason>' is a template --
// any reason starting with that prefix is accepted (the admission reason itself is an open,
// admission-layer-owned string). Enforced statically (tests/session-input-server-wiring.
// test.js), not at runtime -- a per-keystroke check in the input hot path is noise, and a missed
// reason must never take down real input handling.
S.REFUSAL_REASONS = [
  'read_only', 'session_resume_blocked', 'session_resume_not_ready', 'pty-missing',
  'restore_replay_suppression', 'resume_mouse_report', 'resume_control_sequence',
  'prompt-navigation', 'readiness', 'parked', 'park_abort_pty_missing', 'park_generation_mismatch',
  // (adopted-host-death input loss): the success-path write in lib/terminal-input-prepared.js
  // refuses to be silent when the selected transport answers `posted === false` -- the host's
  // control connection is gone (lib/session-host-manager.js's per-instance `_post` override).
  'pty_write_refused',
];

// Core of a single delivery attempt: delivery-begin (revision-guarded) then the actual PTY
// paste (or deferred-restore queueing). Factored out of handleAttachImage so BOTH the
// client-triggered WS path (kept as-is when CTM_IMAGE_SERVER_DELIVERY=0) and the
// image-delivery-reconciler share one delivery implementation —
// two callers writing the same bytes the same way is how (idempotent, safe to retry)
// actually holds in practice. Throws on failure with `.code` set; callers own the
// delivery-complete('failed', ...) + diagnostics on catch (they differ: the WS handler also
// has to reply to a specific client).
// the raw-input settle gap lives in lib/raw-input-settle.js (pure, clock-injectable).
{ const __split_t = require('../../lib/raw-input-settle'); S._awaitRawInputSettle = __split_t.awaitRawInputSettle; }

// One publication owner for every draft-state message this server sends. It builds
// the complete canonical DraftSnapshot from the committed receipt (or the current owned store read
// the caller is already holding), stamps/validates identity + lifecycle version, sequences the
// nested hint, and merges explicit post-write evidence — so no caller can hand-assemble a patch,
// invent a version, or announce a mutation that did not commit. Recipient selection is unchanged:
// broadcastToAll (owner or not, hidden or not) — a hidden tab that wakes shows the truth instead
// of its stale local FIFO state.
S._draftPublication = S.createTerminalDraftPublisher({
  transport: ({ message }) => waitState.broadcastToAll(message),
  // Authoritative current-ownership fence, re-checked on every publication (see below).
  isAdmitted: imageDelivery._draftPublicationAdmitted,
  log: (event, details) => {
    if (S._perfDebug) console.warn(`[terminal-draft-publication] ${event}`, details || {});
  },
});
S._imageWriteProofs = S.createTerminalDraftWriteProofTracker({
  log: (event, details) => {
    if (S._perfDebug) console.warn(`[terminal-draft-write-proof] ${event}`, details || {});
  },
});

S.imageDeliveryReconciler = S.createImageDeliveryReconciler({
  listDrafts: (sessionId) => S.terminalDraftOperation._runTerminalDraftOperation('list', { sessionId }),
  beginDelivery: ({ sessionId, attachmentId, attemptId, expectedRevision, supersedeAttemptId }) => imageDelivery._deliverImageDraftAttempt(
    sessionId, attachmentId, attemptId, { expectedRevision, supersedeAttemptId, clientKind: 'server-reconciler' },
  ),
  completeDelivery: (payload) => S.terminalDraftOperation._runTerminalDraftOperation('delivery-complete', payload),
  composerProbe: (sessionId, agentType) => getHeadless._getHeadlessComposerProbe(sessionId, agentType),
  readinessSignals: imageDelivery._terminalReconcilerReadinessSignals,
  agentType: (sessionId) => imageDelivery._terminalReconcilerAgentType(S.sessions.get(sessionId)),
  publish: imageDelivery._imageDeliveryPublish,
  enabled: imageDelivery._imageServerDeliveryEnabled,
  reconcileMs: Math.max(200, Number(process.env.CTM_IMAGE_RECONCILE_MS) || 1000),
  ackWindowMs: imageDelivery._imageDeliveryAckWindowMs(),
  log: (event, details) => {
    if (S._perfDebug) console.warn(`[image-delivery-reconciler] ${event}`, details || {});
  },
  // stage-timeline wait-reason attribution + age alarms. Both are
  // diagnostics-only (never gate delivery correctness) — see lib/image-attachment-timeline.js
  // and the age-alarm bookkeeping in lib/image-delivery-reconciler.js's tickRound.
  onWaitSample: (sessionId, attachmentId, waitReason, elapsedMs) => {
    S._attachmentTimeline.onWaitSample(attachmentId, waitReason, elapsedMs);
  },
  onProbeShape: (sessionId, attachmentId, shape) => {
    S._attachmentTimeline.onProbe(attachmentId, shape);
  },
  onAgeAlarm: (sessionId, attachmentId, details) => {
    console.warn(`[image-delivery-reconciler] AGE ALARM session=${String(sessionId).slice(0, 8)} attachment=${String(attachmentId).slice(0, 8)} ageMs=${details.ageMs} state=${details.state} waitReason=${details.waitReason} composerKnown=${details.signals?.composerKnown} composerActive=${details.signals?.composerActive} providerWorking=${details.signals?.providerWorking} ledgerStatus=${details.signals?.ledgerStatus} legacyActiveTurnOpen=${details.signals?.legacyActiveTurnOpen} probe.timedOut=${details.probe?.timedOut} probe.missing=${details.probe?.missing} probe.feedAgeMs=${details.probe?.feedAgeMs}`);
    wsOutbound.recordSessionDiagnostic(sessionId, 'image-draft-age-alarm', { attachmentId, ...details });
  },
  ageAlarmMs: Math.max(1000, Number(process.env.CTM_IMAGE_AGE_ALARM_MS) || 10000),
});

// Canary v3 uses the production pool, router, media store implementation, and reconciler.
// It never inserts a synthetic row into the live sessions map; its reserved session id is
// owned directly by SessionHostManager and removed after every cycle.
S._imageDeliveryCanary = S.createImageDeliveryCanary({
  getMediaStore: () => wsOutbound._prepareImageCanaryStore(),
  deliveryProbe: ({ now }) => S.runPoolDeliveryCanary({
    getMediaStore: () => wsOutbound._prepareImageCanaryStore(),
    sessionHostManager: S.sessionHostManager,
    composerProbe: (sessionId, agentType) => getHeadless._getHeadlessComposerProbe(sessionId, agentType),
    nodePath: S.resolveRealNode(),
    fault: process.env.CTM_CANARY_FAULT || '',
    now,
  }),
  intervalMs: Math.max(30_000, Number(S.serverConfig.CTM_IMAGE_CANARY_INTERVAL_MS) || 10 * 60 * 1000),
  log: (event, details) => { if (S._perfDebug) console.warn(`[image-delivery-canary] ${event}`, details || {}); },
  onResult: (result) => {
    const failing = (result.storeCanary && !result.storeCanary.pass)
      || (result.deliveryCanary && !result.deliveryCanary.pass);
    if (failing) {
      console.warn(`[image-delivery-canary] DEGRADED store=${result.storeCanary.pass ? 'pass' : `fail(${result.storeCanary.stage})`} delivery=${result.deliveryCanary.pass ? 'pass' : `fail(${result.deliveryCanary.stage})`}`);
    }
    S.routeImageCanaryResult({
      failing,
      sessionIds: S.sessions.keys(),
      quietEnabled: S._canaryQuietEnabled,
      recordDiagnostic: wsOutbound.recordSessionDiagnostic,
      rollup: S._imageCanaryRollup,
      details: {
        source: 'canary-v3',
        storeCanary: result.storeCanary,
        deliveryCanary: result.deliveryCanary,
      },
    });
  },
});
if (S._mediaWriteBehindEnabled && S.serverConfig.CTM_IMAGE_CANARY_ENABLED !== '0') S._imageDeliveryCanary.start();

// --- Multi-viewer width arbitration (server-authoritative per-viewer rendering) ---
//
// A shared PTY has one grid. The primary drives that grid and receives raw output;
// different-grid secondaries receive reflowed snapshots so absolute-positioned bytes
// cannot corrupt their scrollback. The adapter owns viewer facts and role election.
//
// A "viewer" of a session is a websocket client with the session in its
// attachment authority (subscribe-on-activate / unsubscribe-on-tab-away), so
// phone + desktop both looking at the same session are two viewers.
S._geometryLease = S.sessionGeometry.lease;
S._geometryOwnerClient = S.sessionGeometry.ownerClient;
S._geometryFocusClient = S.sessionGeometry.focusClient;
S._viewerDimensions = S.sessionGeometry.dimensions;
S._viewerInteractionAt = S.sessionGeometry.interactionAt;
S._geometryFocusClaimedAt = S.sessionGeometry.focusClaimedAt;
S._geometryDepartGraceUntil = S.sessionGeometry.departGraceUntil;
S._commitGeometryLease = S.sessionGeometry.commitLease;
S._revokeGeometryLease = S.sessionGeometry.revokeLease;
S._markViewerInteract = S.sessionGeometry.noteInteraction;
// The websocket clients currently viewing (subscribed to) this session, each
// paired with its last-known terminal dims and interaction recency.
S._sessionViewers = S.sessionGeometry.viewers;
// Elect the primary viewer: sticky to the current primary while it is still a
// viewer, otherwise the most-recently-interacted viewer. The primary drives the
// PTY width; everyone else is secondary (rendered via reflowed snapshots).
S._geometryElectionPolicy = Object.freeze({
  focusOwnerEnabled: true,
  hysteresisEnabled: true,
  gridProvenance: S.CTM_GRID_PROVENANCE,
  mayHoldFocus: S.mayHoldGeometryFocus,
  staleOwnerDecision: S.staleOwnerArbitration,
});
S._electPrimaryViewer = (session, sessionId) => (
  S.sessionGeometry.electPrimary(session, sessionId, S._geometryElectionPolicy)
);
// Full arbitration: primary + its grid + the distinct secondary grids.
S._viewerArbitration = (session, sessionId) => (
  S.sessionGeometry.arbitrate(session, sessionId, S._geometryElectionPolicy)
);

// Push a snapshot to secondary viewers, then restore the headless to the
// authoritative PTY width so its heartbeat fingerprint cannot drift. Legacy
// mode groups by viewer width; PTY-grid mode groups every viewer at one PTY
// grid and lets the client crop without changing server composition authority.
// Output-quiet debounce before pushing a reflowed snapshot to secondaries. During
// continuous output the in-flight guard re-arms this back-to-back, so it doubles
// as a steady cadence cap (~10/s) — low enough to feel live on a co-viewing
// device without flooding the headless serialize path.

// ("push budget"): per-recipient-socket admission on top of the debounce
// above -- the debounce coalesces a BURST of pushes into one, but a fenced-primary storm
// still drives dozens of one-off pushes/sec at steady state. `admitSecondaryPush` caps
// each recipient socket to at most one push per second, and at most one unacknowledged
// push outstanding (lib/state-sync/secondary-push-budget.js).



// Focus-based primary handoff. The PRIMARY drives the PTY width + gets
// the smooth raw stream, so it should follow the device the user is ACTIVELY
// using. When a non-primary viewer interacts (types) and the current primary has
// gone idle past a hysteresis window, hand the primary role to the interactor:
// drive the PTY to its width and re-broadcast roles (old primary → secondary).
// Hysteresis prevents width thrash when both devices are used in quick alternation.


// (Deliverable 1): a
// hide->show round-trip within the fixed revoke grace keeps the SAME geometry owner
// instead of revoking-then-reclaiming. Reclaiming drives a PTY resize (SIGWINCH), which
// invalidates the mirror fingerprint and forces a full activation reseed for content that never
// actually changed -- the switch was invalidating its own fingerprint. The bookkeeping (timer
// scheduling, cancel/execute-now, per-session sweep) lives in lib/geometry-revoke-grace.js so it
// can be unit-tested with fake timers; this wrapper wires it to the real revoke + diagnostics.
S._geometryRevokeGraceTracker = new S.GeometryRevokeGraceTracker({ graceMs: GEOMETRY_REVOKE_GRACE_MS });

S._TERMINAL_PROTOCOL_MESSAGES = new Set([
  'create', 'attach', 'input', 'resume-prompt-select',
  'revalidate-recovered-prompt',
  'client-theme-report',
  'ack', 'nack', 'frame-receipt', 'keyframe-req', 'restore-applied',
  'terminal-geometry-claim-v2',
  'secondary-snapshot-retry',
  'resize', 'reflow', 'reconcile', 'flow',
  'session-inventory',
  'terminal-bootstrap', 'terminal-bootstrap-ack',
]);

// Session-local attachment retirement for the reconciler's terminal rung. It clears only the
// affected route and tells that browser generation to re-establish the session; the shared
// WebSocket and every other session remain live.
S._executeAttachmentTeardown = require('../../lib/attachment-teardown').createAttachmentTeardown({
  handoffGeometryFocusAfterDeparture: (session, sessionId, ws, reason) => (
    executeGeometry._handoffGeometryFocusAfterDeparture(session, sessionId, ws, reason)
  ),
  ledger: S._stateSyncClientLedger,
  recordDiagnostic: wsOutbound.recordSessionDiagnostic, holdDownRegistry: S._teardownGate.holdDownRegistry,
  retireRoute: (ws, sessionId, details = {}) => {
    wsOutbound._notifyStateSyncClientDetached(sessionId, ws, { fenced: true, source: 'retire' });
    S._stateSyncClientLedger.noteSubscription({
      clientId: String(ws?.clientId || ''),
      socketGeneration: Number(ws?.socketGeneration || 0),
      sessionId,
      fenced: true,
    });
    wsOutbound._wsSend(ws, {
      type: 'state-sync-client-rejected',
      id: sessionId,
      reason: String(details.reason || 'attachment-retired'),
      retryable: true,
    }, { class: 'interactive', channel: 'state-sync-client-rejected', sessionId });
  },
}).execute;

// one-time construction of the authority-report call site's reconciler dispatcher (lib/
// attachment-reconciler-wiring.js) -- every real effector is injected here so server.js stays a
// single call site inside `_recordTerminalAuthorityReport` below.
S._authorityReportReconcilerDispatch = require('../../lib/attachment-reconciler-wiring').createAuthorityReportReconcilerDispatch({
  registry: S._attachmentReconcilers,
  // `latestForSession` throws on an empty clientId -- a report with no established client
  // identity has no row to look up either way, so treat it as "no row" rather than throw.
  getLedgerRow: (sessionId, clientId) => (
    clientId ? S._stateSyncClientLedger.latestForSession(sessionId, clientId) : null
  ),
  resolveWedgeConvergenceInput: S.resolveWedgeConvergenceInput,
  tryForceGeometryConvergence: (session, sessionId, input) => handleClient._tryForceGeometryConvergence(session, sessionId, input),
  geometryReconvergeEnabled: () => true,
  wedgeReconcileEnabled: () => S.CTM_WEDGE_RECONCILE_ENABLED,
  postAckStallHealKeyframe: S.postAckStallHealKeyframe,
  postMessageFn: (msg) => S.headlessWorker.postMessage(msg),
  reportErrorFn: (label, error, sid) => wsOutbound._reportWorkerIpc(label, error, sid),
  recordDiagnostic: wsOutbound.recordSessionDiagnostic,
  executeAttachmentTeardown: S._executeAttachmentTeardown,
  rebootstrapRoute: imageDelivery._rebootstrapRoute,
});

S._clientDiagHandler = S.createClientDiagHandler({
  getSession: (sessionId) => S.sessions.get(sessionId),
  isSubscribed: pdbOwner.isSubscribed,
  recordDiagnostic: wsOutbound.recordSessionDiagnostic,
  recordAuthority: handleClient._recordTerminalAuthorityReport,
  routeLoafBurst: (rawEntries) => S.routeLoafBurstToMainloopDiag(S._mainloopDiagLogger, rawEntries),
  routeWakeFirstTick: (raw, opts) => S.routeWakeFirstTickToMainloopDiag(S._mainloopDiagLogger, raw, opts),
  // a box-owned mirror
  // session has no local `sessions` entry, so client-diag frames from a hub viewer on one were
  // dropped. This is the same ownership lookup the relay uses. No `remoteMachineCreate` binding
  // exists in this file, so the module is required lazily inside the arrow (lib/remote-machine-create.js
  // is already loaded lazily elsewhere here); a catalog fault degrades to "not a mirror" rather than
  // breaking diag handling.
  getMirrorSession: (id) => {
    try {
      return require('../../lib/remote-machine-create').getMirrorSessionMachine(id) || null;
    } catch { /* expected: a mirror-lookup fault must not break client-diag handling */ return null; }
  },
});

// ---- Mid-stream PTY resize guard --------------------------------------------------
// SIGWINCHing a streaming TUI (Claude Code / ink, codex / ratatui) makes it re-emit
// its in-flight block at the new size; the previous copy can't be erased once it
// scrolls, so every mid-stream resize bakes a PERMANENT duplicate block into
// scrollback for all viewers (observed live: status-driven chrome flapped a client's
// row count through a long turn — one baked duplicate per SIGWINCH). The
// client holds its own resizes (public/js/stream-resize-policy.js), but stale tabs
// and foreign clients bypass that, so the server is the authority: while output is
// in flight, primary PTY resizes are deferred, coalesced to the latest dims, and
// applied per the SAME shared policy (rows-only flap waits for deep output-quiet and
// cancels when the dims bounce back; a real cols change applies at a short lull or a
// bounded max-hold). The headless mirror always follows the REAL PTY dims (a deferred
// resize defers both) so the live byte stream never replays at a foreign width;
// snapshot serializations at the client's dims are unaffected (they resize the
// headless transiently around the serialize, not the PTY).


S._TERMINAL_GEOMETRY_FENCE_ACK_REASONS = new Set([
  'resize-shape-invalid', 'resize-type-invalid', 'resize-version-unsupported',
  'socket-generation-invalid', 'expected-socket-generation-invalid', 'socket-generation-stale',
  'emit-site-invalid', 'session-id-invalid', 'owner-generation-invalid',
  'measurement-id-invalid', 'layout-epoch-invalid', 'cols-invalid', 'rows-invalid',
  'owner-missing', 'owner-client-stale', 'owner-generation-stale', 'measurement-stale',
  'layout-epoch-stale', 'grid-mismatch', 'geometry-claim-required', 'activation-owns-grid',
]);


// Reconcile: client detected its rendered fingerprint diverged from the server's
// heartbeat fingerprint and is asking for a fresh, authoritative snapshot. Serialize
// the headless terminal FRESH at the client's dims (no cached-snapshot shortcut) and
// return a `snapshot` frame tagged restoreReason:'reconcile'.
// Render-churn observability. The server already receives every client reconcile/reflow
// request, so we can count them per session in a rolling window with no new plumbing and
// expose it via GET /api/diagnostics/render-churn. A high reconcile rate is the
// server-side signature of the client "flashing" loop (see the client flash detector in
// _maybeReconcile); this is an independent cross-check of that detector.



// On session close, if the session ran inside a worktree with dirty files or
// commits not on main, broadcast a finish gate so work is not forgotten.
// Coalescing TTL cache for the expensive listRichWorktrees(_projectRoot) git fan-out
// (~4 git spawns per worktree: rev-list, status, log, unmerged-count). Three paths call
// it independently — the worktree-finish gate (per session kill), the session worktree
// status refresh, and the branch endpoint — and without sharing each re-spawns git for
// every worktree. A CPU profile showed these git fork/exec calls dominating main-thread
// time (the bulk of the unattributed "(unknown)" event-loop blocks). Share one result
// for a short TTL and dedupe concurrent callers. `force` (after a worktree mutation) and
// `autoRecover` (side-effecting) always run fresh.
S._RICH_WORKTREES_CACHE_TTL_MS = Number(process.env.CTM_RICH_WORKTREES_CACHE_TTL_MS || 30000);
// Per-ROOT cache (was a single slot, which thrashed when callers passed different roots/cwds).
S._richWorktreesCache = new Map();    // root -> { at, value }
S._richWorktreesInFlight = new Map();
// TTL-gate the sha probe so a `_cachedRichWorktrees` CACHE HIT doesn't still spawn a
// fresh `git rev-parse` every call (evidence: `spawn` 0.5-3.0s per 15s window on main — every
// _refreshSessionWorktreeStatusCache sweep and branch-endpoint poll paid for one even though the
// worktree list itself was served from cache). A stale-by-a-few-seconds "has main moved" signal
// is harmless: worst case a merge-to-main badge refresh waits one extra probe interval, well
// inside the existing 30s worktree-list TTL anyway.
S._MAIN_SHA_PROBE_TTL_MS = Number(process.env.CTM_MAIN_SHA_PROBE_TTL_MS) || 5000;
S._mainShaProbeCache = new Map();
S._richWorktreesLastMainSha = '';

// Worktree status (ahead/behind/dirty/state) is recomputed by listRichWorktrees, which
// fans out ~4 git spawns PER worktree. With many worktrees a 4s refresh dominated the
// main thread's git fork/exec time (CPU-profiled). This status feeds non-latency-critical
// badges + the finish gate, so 30s freshness is plenty. Env-tunable.
S.SESSION_WORKTREE_STATUS_TTL_MS = Number(process.env.CTM_SESSION_WORKTREE_STATUS_TTL_MS || 30000);
S._sessionWorktreeStatusCache = new Map();
S._sessionWorkspaceBindingCache = new Map();
S._sessionWorktreeStatusLastRefreshAt = 0;
S._sessionWorktreeStatusRefreshInFlight = false;

S._SMART_ROUTING_MANAGER_SKILL_HANDLERS = {
  'smart-routing.query': smartRouting2._handleSmartRoutingQuerySkill,
};

// seam 1: `_handleMemdaMessageWithTranscriptLease` moved to
// lib/memda/turn.js. Called through `memdaTurnApi` at its single call site in
// handleMemdaMessage above; configured at boot next to wsMiscApi.configure().
// Turn watchdog
// A Memda turn that dies silently (e.g. mid-retry)
// leaves session.abortController set forever — the sidebar shows green "Running"
// indefinitely (V4). This makes that falsifiable: a global unref'd ~30s tick checks
// ONLY in-memory timestamps (no DB/fs — main-loop
// freezes come from exactly that kind of tick) and force-closes
// any memda session that's been busy with no new part for MEMDA_TURN_QUIET_MS.
// Default 7min: must strictly dominate the orchestrator's 300s per-step timeout
// (runtime/turn-engine.js perTurnTimeoutMs), which appends parts when it fires —
// otherwise a healthy-but-silent step racing that timeout could be watchdogged.
S.MEMDA_TURN_QUIET_MS = Math.max(5000, Number(process.env.MEMDA_TURN_QUIET_MS) || S.MEMDA_TURN_QUIET_MS_DEFAULT);
S.MEMDA_TURN_WATCHDOG_TICK_MS = Math.max(1000, Number(process.env.MEMDA_TURN_WATCHDOG_TICK_MS) || 30000);
// (b) — MEMDA_PERMISSION_PROJECTION_REFRESH_MS (the interval this tick reads for
// snapshot-staleness) is declared down in the "Live-status heartbeat" section beside
// its true owner, _heartbeatDirtyQueue's fullReconcileMs — NOT here — because
// tests/main-loop-attribution.test.js evals that section as an isolated source slice
// and a const declared outside it would be undefined in that sandbox. Referencing it
// here (inside a function body that only runs once the interval fires, long after the
// whole module — including that later declaration — has finished loading) is safe: no
// TDZ issue, since nothing here executes synchronously at require time.
S._memdaTurnWatchdogTimer = null;
pactiveSession._startMemdaTurnWatchdog();

// Boot sweep for CTM's non-PTY ("structured") sessions — the body lives in
// lib/structured-session-boot-sweep.js (offset (3),; server.js has zero line headroom).
// The two limit values stay HERE because ../../tools/flag-lint.js forbids new raw process.env reads in a
// new file; every other input is injected.
S.MEMDA_BOOT_SWEEP_MAX_SESSIONS = Math.max(1, Number(process.env.MEMDA_BOOT_SWEEP_LIMIT) || 200);
S.MEMDA_BOOT_SWEEP_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
S.structuredSessionBootSweep = S.createStructuredSessionBootSweep({
  sessions: S.sessions, getDataDir: () => require('../../lib/data-dir').getDataDir(),
  offthreadRead: scheduleRecent._offthreadRead,
  restoreInterruptionBreaker: S._restoreInterruptionBreaker,
  findLastMemdaTurnTerminal: S.findLastMemdaTurnTerminal,
  detectOpenMemdaTurn: S.detectOpenMemdaTurn,
  appendMemdaTurnTerminal: waitState._appendMemdaTurnTerminal,
  runtimeWorkRegistry: S.runtimeWorkRegistry,
  statFilesOffThread: scheduleRecent._statFilesOffThread,
  maxSessions: S.MEMDA_BOOT_SWEEP_MAX_SESSIONS,
  maxAgeMs: S.MEMDA_BOOT_SWEEP_MAX_AGE_MS,
  log: (...args) => console.log(...args),
  warn: (...args) => console.warn(...args),
  error: (...args) => console.error(...args),
});

if (process.env.MEMDA_BOOT_SWEEP !== '0') {
  checkpointWal._scheduleAfterStartupMaintenanceQuiet(() => {
    S.structuredSessionBootSweep.runStructuredBootTurnSweep().catch((e) => console.error('[structured-boot-sweep] top-level failure:', e && e.message));
  }, 5000);
}

// Hook status/default cwd is retained for launch context only.  Latest-work
// tracking is fed solely by normalized post-execution/context-change metadata.
{ const __split_t = require('../../lib/workspace-activity-adapter'); S.normalizeWorkspaceActivity = __split_t.normalizeWorkspaceActivity; }
{ const __split_t = require('../../lib/session-workspace-tracking-runtime'); S.createSessionWorkspaceTrackingRuntime = __split_t.createSessionWorkspaceTrackingRuntime; }
{ const __split_t = require('../../lib/session-workspace-projection'); S.projectSessionWorkspaceTracking = __split_t.projectSessionWorkspaceTracking; S.workspaceTrackingMemoSignature = __split_t.workspaceTrackingMemoSignature; S.workspaceTrackingCompatibility = __split_t.workspaceTrackingCompatibility; }
{ const __split_t = require('../../lib/native-workspace-activity-ingress'); S.createNativeWorkspaceActivityIngress = __split_t.createNativeWorkspaceActivityIngress; }
// the narrow native workspace-activity ingress, extracted as a
// dependency-injected module. It is constructed BEFORE `_workspaceTrackingRuntime` so the runtime
// can be handed the ingress's own `isCurrentNativeActivity` guard. Every dependency here is lazy
// (a getter or a forwarder callback), so construction invokes no getter and no runtime callback —
// ordinary dependency injection, no TDZ; the runtime is not touched until the first delivery.
S.ingress = S.createNativeWorkspaceActivityIngress({
  getSession: (sessionId) => S.getSession(sessionId),
  findLiveSessionByAnyId: (id) => broadcastAnalysis.findLiveSessionByAnyId(id),
  getSessionStream: () => S._sessionStream,
  recordSessionDiagnostic: (sessionId, event, details) => wsOutbound.recordSessionDiagnostic(sessionId, event, details),
  scheduleBranchRecheck: (sessionId, delayMs) => refreshSession._scheduleBranchRecheck(sessionId, delayMs),
  observeNativeActivity: (session, input) => S._workspaceTrackingRuntime.observeNativeActivity(session, input),
});
S._workspaceTrackingRuntime = S.createSessionWorkspaceTrackingRuntime({
  beginSessionWorkspaceEpoch: (sessionId) => S.dbModule.beginSessionWorkspaceEpoch(sessionId),
  applySessionWorkspaceActivity: (event) => S.dbModule.applySessionWorkspaceActivity(event),
  // legacy workspace identity is revalidated through the owner CAS before any Git
  // snapshot is installed, and provider source generations are bound by the owner (never by
  // the stream/model). Both are real owner actions, not compatibility defaults.
  revalidateSessionWorkspaceSelection: (input) => S.dbModule.revalidateSessionWorkspaceSelection(input),
  bindSessionWorkspaceActivitySource: (input, options) => S.dbModule.bindSessionWorkspaceActivitySource(input, options),
  isCurrentSession: session => S.getSession(session.id) === session,
  // the async-boundary provider/source fence lives in the native-workspace-activity
  // ingress module (`ingress` above), so the stream side channel, the restore-choice wrapper and
  // this runtime all share ONE implementation of the guard.
  isCurrentNativeActivity: S.ingress.isCurrentNativeActivity,
  onChange: () => heartbeatToken.broadcastSessionList(true, { reason: 'workspace-activity' }),
  onError: (session, error) => wsOutbound.recordSessionDiagnostic(session.id, 'workspace-tracking-unavailable', { code: error?.code || 'observation_failed' }),
  statKey: require('../../lib/worktree-stat-key').workspaceStatKey, // stat-only gate key; without it the 30 s sweep observes unconditionally
  observeWorkspace: async ({ path: cwd, integrationBaseRef }) => {
    // Ask the off-main observation for the actual origin remote
    // when the CURRENT environment registers at least one explicit logical binding, OR when the
    // owner-only `trusted_repo_roots` setting lists at least one root — the two things a portable
    // repository identity can be built from. No registration of either kind keeps the child
    // count and output shape exactly; the decision is a pure function of the environment and that
    // setting (lib/agent-memory-repository-bootstrap.js#shouldCollectMemoryRemote, which reads the
    // setting through lib/trusted-repos.js's own snapshot reader — no git subprocess, no extra walk)
    // and is made per call, so a registration change is visible on the next observation.
    const collectMemoryRemote = require('../../lib/agent-memory-repository-bootstrap').shouldCollectMemoryRemote({
      env: process.env,
      listTrusted: require('../../lib/trusted-repos').listTrusted,
    });
    const result = await runCtm._runWorktreeWorkerOp('observeWorktree', { cwd, integrationBaseRef, collectMemoryRemote }, { timeoutMs: 5000 });
    return result?.observation || result;
  },
  // Landing probe = async bin/land.js child, not the worktree worker (a radar sweep would starve it).
  runLandingProbe: S.landingApi.landingProbeEnabled({ isPrimary: S._isPrimaryInstance }) ? ({ repo, branches }) => S.landingApi.probeRepoWithCli({ repo, branches }) : null, // only the primary owns <repo>/.git/landing; a dev/sandbox instance must not sweep (and write the radar cache of) the real repo unless CTM_LANDING_PROBE=1
  onLandingChanged: () => heartbeatToken.broadcastSessionList(false, { reason: 'landing-changed' }),
});

// The lightweight broadcast payload (every ~200ms, per session) used to run a DB
// SELECT here AND in _activeAgentSessionsForPayload on EVERY call — ~2 indexed reads × N sessions
// per broadcast, the broadcast:buildPayloads cost (multi-second on cold network-synced pages). These DB
// rows change slowly (file metadata, agent-session mappings), so memoize them per session with a
// short TTL. The volatile attention/wait/live-status fields are NOT cached (they're recomputed
// fresh in _sessionPayload every call) — so an approval card is never delayed by this cache.
S._BROADCAST_PAYLOAD_CACHE = process.env.CTM_BROADCAST_PAYLOAD_CACHE !== '0';
S._BROADCAST_PAYLOAD_CACHE_TTL_MS = Math.max(250, Number(process.env.CTM_BROADCAST_PAYLOAD_CACHE_TTL_MS) || 2000);

// Whole-lightweight-payload memo (lib/broadcast-payload-memo). Sits ABOVE the two sub-read caches
// above with a SHORTER TTL: idle sessions reuse their entire built payload object across debounced
// broadcasts instead of recomputing ~15 volatile projections each time. Only the frequent debounced
// path consults it; immediate broadcasts (broadcastSessionList(true)) rebuild fresh. See the module
// header for the correctness contract.
S._LIGHT_PAYLOAD_MEMO = process.env.CTM_LIGHT_PAYLOAD_MEMO !== '0';
S._LIGHT_PAYLOAD_MEMO_TTL_MS = Math.max(200, Number(process.env.CTM_LIGHT_PAYLOAD_MEMO_TTL_MS) || 3000); // A 1 s rebuild rebuilt every session each second (repeated main-thread cost); clock-only labels converge through the 3 s live-status heartbeat (lib/broadcast-payload-memo.js), the same bound restore already uses
// During restore, clock-only projections already converge through the independent 3s heartbeat.
// Avoid expiring every session-list memo in the same 1s bucket while dozens of PTYs are starting:
// that synchronized rebuild creates enough short-lived payloads to induce main-loop GC pauses.
S._RESTORE_LIGHT_PAYLOAD_MEMO_TTL_MS = Math.max(
  S._LIGHT_PAYLOAD_MEMO_TTL_MS,
  Number(process.env.CTM_RESTORE_LIGHT_PAYLOAD_MEMO_TTL_MS) || 3000
);
// Elide the debounced broadcast entirely when no session's memo key changed (and the session set is
// unchanged): skips JSON.stringify + send of the whole list. New clients still get a full list from
// handleList on subscribe; immediate broadcasts and the 3s heartbeat are never elided.
S._BROADCAST_ELIDE_NOOP = process.env.CTM_BROADCAST_ELIDE_NOOP !== '0';
// Immediate (fresh) broadcasts historically rebuilt EVERY session's payload from scratch, bypassing
// the memo — a full N-session build on every rename/turn-finish/worktree-change, and the single
// biggest main-loop block in the cold window right after a restart (many cold builds in a row). With the
// worktree-status/binding signature now folded into the memo key, the key is a complete superset, so
// the immediate path can safely reuse memoized payloads for unchanged sessions and rebuild only the
// one(s) that actually moved. Set CTM_IMMEDIATE_BROADCAST_MEMO=0 to restore the rebuild-all behaviour.
S._IMMEDIATE_BROADCAST_MEMO = process.env.CTM_IMMEDIATE_BROADCAST_MEMO !== '0';
// Even with the memo, a broadcast that fires while many sessions are missing the memo at once (a
// multi-session output storm, or the immediate rebuild-only-moved path when several moved) still built
// all N payloads in one synchronous `arr.map` — the recurring `broadcast:buildPayloads` [perf-lag]
// drip (multi-hundred-ms to multi-second with many sessions). Build in time-sliced chunks that yield
// the loop between slices so no single block exceeds ~CTM_BROADCAST_BUILD_SLICE_MS. Memo hits are
// ~free, so the common case still completes in one slice. Set CTM_CHUNKED_BROADCAST=0 to restore the
// single synchronous build.
S._CHUNKED_BROADCAST = process.env.CTM_CHUNKED_BROADCAST !== '0';
S._BROADCAST_BUILD_SLICE_MS = Math.max(4, Number(process.env.CTM_BROADCAST_BUILD_SLICE_MS) || 24);

// Warm broadcast cache inputs on a read-pool worker. A broadcast is latency-sensitive and may run
// while the writer owns SQLite, so it must proceed from existing/runtime values instead of waiting
// for these rows. One in-flight read is coalesced; a follow-up pass catches sessions created while
// it ran. The worker uses the same ordered queries as the former synchronous implementation.
S._BROADCAST_PREWARM_MIN_MISSES = Math.max(1, Number(process.env.CTM_BROADCAST_PREWARM_MIN_MISSES) || 5);
S._BROADCAST_PREWARM_RETRY_MS = Math.max(1000, Number(process.env.CTM_BROADCAST_PREWARM_RETRY_MS) || 30000);
S._broadcastPayloadPrewarmInFlight = false;
S._broadcastPayloadPrewarmQueued = false;
S._broadcastPayloadPrewarmRetryAt = 0;

// Short-TTL cache window for the per-session title payload. _sessionPayload calls this
// for EVERY in-memory session on EVERY broadcast, and the deferred-restore storm fires
// hundreds of immediate broadcasts within seconds — each getSessionDisplayTitleInfo →
// rowForCtmId is a windowed SQLite .get(), which added up to tens of seconds of
// synchronous boot CPU (the #1 boot freeze, profiled). Titles tolerate ≤1s of lag, so
// caching collapses the storm to ~1 query/session/second. Bust explicitly via
// _invalidateTitleInfoCache(session) on rename/title changes for instant updates.


S.MODEL_FACTS_CACHE_TTL_MS = 5 * 60 * 1000;
S.MODEL_FACTS_CACHE_RETRY_MS = 30 * 1000;
S.MODEL_PRICING_CACHE_TTL_MS = 5 * 60 * 1000;
S.MODEL_PRICING_CACHE_RETRY_MS = 30 * 1000;
S.MEMDA_TOKEN_SUMMARY_TTL_MS = Math.max(1000, Number(process.env.CTM_MEMDA_TOKEN_SUMMARY_TTL_MS) || 5000);
S.MEMDA_TOKEN_SUMMARY_TIMEOUT_MS = Math.max(250, Number(process.env.CTM_MEMDA_TOKEN_SUMMARY_TIMEOUT_MS) || 1500);

S._modelFactsCache = {
  loadedAt: 0,
  nextRefreshAt: 0,
  refreshing: null,
  byModelId: new Map(),
};
S._modelPricingCache = {
  source: null,
  loadedAt: 0,
  nextRefreshAt: 0,
  refreshing: null,
  rows: [],
};
S._memdaTokenSummaryCache = new Map();
S._codexFullScanRecoveries = new Map();

// never compute a cold/unseeded token-usage read (fs.openSync+readSync of the WHOLE
// transcript) on the main loop. CTM_TOKEN_SEED_OFFLOAD=0 restores the legacy on-main cold seed.
S.CTM_TOKEN_SEED_OFFLOAD = process.env.CTM_TOKEN_SEED_OFFLOAD !== '0';
// Bound for the ALREADY-seeded incremental append-scan that still runs on main (cheap for a
// normal turn-by-turn append). An append larger than this since the cached offset (e.g. a giant
// paste, or catching up after being unwatched for a while) routes through the same off-thread
// op instead of a multi-hundred-KB read+regex scan on main.
S.CTM_TOKEN_SCAN_MAIN_MAX = Math.max(4096, Number(process.env.CTM_TOKEN_SCAN_MAIN_MAX) || 256 * 1024);
S._tokenSeedBreaker = S.createReadPoolBreaker({
  degradeAfter: Math.max(1, Number(process.env.CTM_TOKEN_SEED_DEGRADE_AFTER) || 3),
  cooldownMs: Math.max(1000, Number(process.env.CTM_TOKEN_SEED_COOLDOWN_MS) || 30000),
});
// jsonlPath -> in-flight Promise. Concurrent lightweight builds for the same session (several
// broadcasts before the first seed resolves) must enqueue exactly ONE off-thread compute.
S._tokenSeedInFlight = new Map();

// the lead-owned native subagent
// runtime. Declared here (above _sessionPayload, a hoisted function that reads it) so the lazy
// first-build guard below never hits a TDZ; assigned once at the api-configure block further down.
S._nativeSubagentRuntime = null;

// Startup restore is logically active from process boot, including its launch-readiness
// preflight. This keeps early session-list projections honest and prevents a client from
// creating work that the delayed startup-task snapshot could mistake for boot-time state.
S._restoreInProgress = true;
// the restore-window verdict + liveness-announce + visibility-at-join bookkeeping. Pure module,
// wired here with this file's own `_wsSend`/`_sendStateSyncVisibility`/
// `_recordClientAttachDiagnostic`/`_sendTerminalBootstrapFailed` (all function declarations,
// already hoisted above this point).
S._restoreWindowVerdict = S.createRestoreWindowVerdict({
  wsSend: wsOutbound._wsSend,
  sendStateSyncVisibility: stateSync._sendStateSyncVisibility,
  recordClientAttachDiagnostic: handleClient._recordClientAttachDiagnostic,
  sendTerminalBootstrapFailed: imageDelivery._sendTerminalBootstrapFailed,
  // the SAME start path a live wake runs, so a wake held through the restore window is
  // answered with the identical final started/failed result when its session is announced restored.
  wakeLifecycleSession: recordLifecycle._wakeLifecycleSession,
});
S._restoreWindowPending = (id) => S._restoreWindowVerdict.restoreWindowPending(id, S._restoreInProgress);
S._retainRestoreAwaitingSocket = (id, ws) => S._restoreWindowVerdict.retainRestoreAwaitingSocket(id, ws);
S._announceRestoredSessionLive = (session, source) =>
  S._restoreWindowVerdict.announceRestoredSessionLive(session, session?.id, source);
S._replayRestoreWakeVerdict = (session, id, ws) => S._restoreWindowVerdict.replayRestoreWakeVerdict(session, id, ws);
// the startup-task count boot restore is about to iterate, cached once so the standup
// snapshot can report honest "N of M registered" progress without re-querying the DB per
// rebuild (see _restoreSessionsAsync, where this is set before the restore loop starts).
S._standupExpectedSessionCount = 0;
S._serverStartedAt = Date.now();
S._restoreCompletedAt = 0;
S._restoreAdmission = S.createRestoreAdmissionController({ env: process.env });
S._runtimeVersion = S.createRuntimeVersionSnapshot({
  cwd: path.resolve(S.__dirname, '../..'),
  bootedAt: S._serverStartedAt,
});

// Precomputed restore metadata cache. better-sqlite3 is
// synchronous, so handleCreate's per-session restore reads (resolveSession /
// getLatestAgentSessionForCtm / getSessionTitleNew / getNextScrollbackSeq) each
// block the event loop; multiplied across sessions during auto-resume = repeated freezes. We
// run ONE batched read off the main thread (db-owner worker) at the start of the
// auto-resume pass and consult this in-memory cache (read-through) from
// handleCreate. A cache miss always falls back to the live synchronous call so
// behavior outside the restore pass is unchanged.
//
// Shape: { builtAt, entries: Map<id, {
//   identity, resolved, latestCodexAgentSession, title, scrollbackSeqSeed }> }
S._restoreIdentityCache = null;


S._getMeasuredMirrorScrollbackRows = S._createMirrorStatusReader({ headlessWorker: S.headlessWorker }); // mirror-status reader + prefetch/applier pair (activation-topup.js)
S._readPaintedRows = S.createPaintedRowsReader({ headlessWorker: S.headlessWorker });
S._readPaintedAfter = S.createPaintedRowsReader({ headlessWorker: S.headlessWorker, timeoutMs: 500 }); // the history page waits at most this long for the proof's date
S._askPaintedAfter = (sessionId, afterMs, fenceMs) => S._readPaintedAfter(sessionId, { epoch: -1, from: 0, count: 1, afterMs, fenceMs }); // epoch -1: the state and paintedAfter (plus the fence, no slack), no rows
{ const __split_t = S._createActivationTopupApplier({
  flushArchive: restoreIdentity._flushSessionArchiveForTopup,
  readArchive: (sid, fromRow, count, opts) => runCtm._runReadPoolOp('readScrollbackArchive', { sessionId: sid, fromRow, count, metadataOnly: !!opts?.metadataOnly }, { requestClass: 'interactive', timeoutMs: 5000, telemetryReason: 'activation-archive-topup' }),
  recordDiagnostic: wsOutbound.recordSessionDiagnostic, composeTopupData: S._composeArchiveTopupData, pageRows: S.ARCHIVE_READ_MAX_ROWS,
}); S._prefetchActivationArchiveTopup = __split_t.prefetchActivationArchiveTopup; S._applyActivationArchiveTopup = __split_t.applyActivationArchiveTopup; }

S.RESTORE_SCROLLBACK_MAX_CHUNKS = Math.floor(restoreIdentity._boundedNumber(
  process.env.CTM_RESTORE_SCROLLBACK_MAX_CHUNKS,
  800,
  80,
  2000
));
// this constant was declared but never read anywhere -- a dead ceiling is a
// lie about what the source claims to bound. It now gates the MISALIGNED/suppressed
// hydration fallback's input size (see _hydrateRestoredScrollbackFeed's ceiling
// asymmetry comment for why an ALIGNED replay is deliberately exempt). Default raised
// from the old dead 768 KB to 8 MB now that it does real work -- see terminal-memory-
S.RESTORE_SCROLLBACK_MAX_BYTES = Math.max(1, Number(process.env.CTM_RESTORE_SCROLLBACK_MAX_BYTES) || 8*1024*1024);
// master switch for aligned (unsuppressed, loss-free) hydration
// replay. Off reverts to exactly today's behavior -- every seeded restore-replay feed
// suppresses capture (lib/headless-term-service.js's enqueueWrite treats a missing/false
// seedAligned identically to a probe that came back misaligned), so the mirror-cap
// overflow is dropped unarchived exactly as it always has been. On (the default) makes an
// aligned replay archive its own overflow under its true absolute row index -- see
// _probeHydrationAlignment and _hydrateRestoredScrollbackFeed below.
S.HYDRATION_ALIGNED_ENABLED = process.env.CTM_HYDRATION_ALIGNED !== '0';
S.RESTORE_SCROLLBACK_FEED_SLICE_CHARS = Math.floor(restoreIdentity._boundedNumber(
  process.env.CTM_RESTORE_SCROLLBACK_FEED_SLICE_CHARS,
  64 * 1024,
  16 * 1024
));
S.RESTORE_SCROLLBACK_FEED_YIELD_MS = Math.floor(restoreIdentity._boundedNumber(
  process.env.CTM_RESTORE_SCROLLBACK_FEED_YIELD_MS,
  8,
  0,
  250
));
S._restoredScrollbackHydrationRuntime = S.createRestoredScrollbackHydrationRuntime({
    worker: S.headlessWorker,
    getSession: (sessionId) => S.sessions.get(sessionId),
    flushArchive: restoreIdentity._flushSessionArchiveForTopup,
    readArchive: runCtm._runReadPoolOp,
    decideAlignment: S._hydrationDecideAlignment,
    scrollDataRows: S._hydrationScrollDataRows,
    computeSeamDrift: S._computeSeamDrift,
    recordDiagnostic: wsOutbound.recordSessionDiagnostic,
    snapshotOutputMarker: cachedSnapshot._snapshotOutputMarker,
    cacheSerializedSnapshot: cachedSnapshot._cacheSerializedSnapshot,
    normalizeSnapshotScrollbackRows: S.normalizeSnapshotScrollbackRows,
    maxBytes: S.RESTORE_SCROLLBACK_MAX_BYTES,
    feedSliceChars: S.RESTORE_SCROLLBACK_FEED_SLICE_CHARS,
    feedYieldMs: S.RESTORE_SCROLLBACK_FEED_YIELD_MS,
    alignedEnabled: S.HYDRATION_ALIGNED_ENABLED,
});
{ const __split_t = S._restoredScrollbackHydrationRuntime; S._hydrateRestoredScrollbackInBackground = __split_t.hydrateInBackground; S._prepareRestoredScrollbackSeed = __split_t.prepareSeed; }
S.RESTORE_SCROLLBACK_SESSION_GAP_MS = Math.floor(restoreIdentity._boundedNumber(
  process.env.CTM_RESTORE_SCROLLBACK_SESSION_GAP_MS,
  25,
  0,
  1000
));
S.RESTORE_FAST_SESSION_COUNT = Math.floor(restoreIdentity._boundedNumber(
  process.env.CTM_RESTORE_FAST_SESSION_COUNT,
  0,
  0,
  20
));
S.RESTORE_FOREGROUND_SPAWN_GAP_MS = Math.floor(restoreIdentity._boundedNumber(
  process.env.CTM_RESTORE_FOREGROUND_SPAWN_GAP_MS,
  150,
  0,
  5000
));
S.RESTORE_BACKGROUND_SPAWN_GAP_MS = Math.floor(restoreIdentity._boundedNumber(
  process.env.CTM_RESTORE_BACKGROUND_SPAWN_GAP_MS,
  // PTY creation is an indivisible main-loop critical section. Leave enough clean turns between
  // background starts for health, input, and state-sync work; the default policy resumes only the
  // priority tab, while explicit `all` drains trade total completion time for responsiveness.
  3000,
  150,
  10000
));
S.RESTORE_COMPRESSED_SPAWN_GAP = S.RESTORE_BACKGROUND_SPAWN_GAP_MS <= 250;
S.RESTORE_DEFERRED_PLACEHOLDER_GAP_MS = Math.floor(restoreIdentity._boundedNumber(
  process.env.CTM_RESTORE_DEFERRED_PLACEHOLDER_GAP_MS,
  S.RESTORE_COMPRESSED_SPAWN_GAP ? 10 : 0,
  0,
  250
));
// Background auto-resume drains deferred placeholders in BATCHES of this many per
// tick, emitting ONE coalesced session-list broadcast per batch instead of one per
// session. The per-session broadcast rebuilds every session's payload, so the old
// 1-at-a-time drain was O(N^2) buildPayloads work (the #1 restart-storm cost). A
// batch of K cuts broadcasts to ceil(N/K) and drains ~K x faster; the inter-batch
// gap stays RESTORE_BACKGROUND_SPAWN_GAP_MS. Set CTM_RESTORE_RESUME_BATCH_SIZE=1 for
// the legacy serial cadence (1 resume -> 1 broadcast -> gap).
S.RESTORE_RESUME_BATCH_SIZE = Math.floor(restoreIdentity._boundedNumber(
  process.env.CTM_RESTORE_RESUME_BATCH_SIZE,
  S.RESTORE_COMPRESSED_SPAWN_GAP ? 1 : 4,
  1,
  20
));
// Soft wall-clock cap for one background restore drain tick. A PTY start cannot
// be split once begun, but after any slow start we stop the batch and yield to the
// normal health/API/input loop before resuming the next session. This preserves
// coalesced broadcasts for cheap restores without clustering several slow starts
// into one user-visible latency window. Set 0 to disable and use count-only batches.
S.RESTORE_RESUME_BATCH_BUDGET_MS = Math.floor(restoreIdentity._boundedNumber(
  process.env.CTM_RESTORE_RESUME_BATCH_BUDGET_MS,
  S.RESTORE_COMPRESSED_SPAWN_GAP ? 40 : 75,
  0,
  1000
));
// If a restore-resume batch exceeds the soft budget, stretch the next inter-batch
// gap. The configured background gap remains the floor; this adaptive cushion keeps
// compressed dev/test drains from stacking PTY-spawn bursts faster than health/API
// requests can get clean turns on the loop.
S.RESTORE_RESUME_SLOW_BATCH_GAP_MAX_MS = Math.floor(restoreIdentity._boundedNumber(
  process.env.CTM_RESTORE_RESUME_SLOW_BATCH_GAP_MAX_MS,
  2000,
  0,
  10000
));
S.RESTORE_RESUME_SLOW_BATCH_GAP_MULTIPLIER = restoreIdentity._boundedNumber(
  process.env.CTM_RESTORE_RESUME_SLOW_BATCH_GAP_MULTIPLIER,
  16,
  1,
  64
);
// Coalesce restore-progress session-list broadcasts. Each broadcast builds a lightweight
// payload for every restored session, so a 50ms cadence can still create measurable
// main-loop pressure during restart storms. Progress remains live, while final
// readiness still uses broadcastSessionList(true) after restore completes.
S.RESTORE_SESSION_LIST_BROADCAST_MS = Math.floor(restoreIdentity._boundedNumber(
  process.env.CTM_RESTORE_SESSION_LIST_BROADCAST_MS,
  2000,
  250,
  10000
));
// Restore-progress broadcasts can fire repeatedly while sessions are being replayed.
// Batch cache prewarm is valuable, but redoing the DB reads on every progress paint
// creates health/API latency spikes. Run it periodically; per-session caches carry the
// intervening broadcasts. Set to 0 to restore the old "prewarm every paint" behavior.
S.RESTORE_BROADCAST_PREWARM_MS = Math.floor(restoreIdentity._boundedNumber(
  process.env.CTM_RESTORE_BROADCAST_PREWARM_MS,
  1000,
  0,
  10000
));
// After the initial restore pass creates deferred placeholders (PTY not yet
// spawned), auto-resume only the highest-priority saved tab by default. The old
// "resume every hidden tab" behavior made restarts look complete, but the logs
// showed it moved every expensive PTY spawn back onto the single Node loop and
// delayed input/API work. Explicit modes:
//   CTM_AUTO_RESUME_DEFERRED=0      -> lazy only, resume on activation/input
//   CTM_AUTO_RESUME_DEFERRED=all    -> legacy full background auto-resume
//   CTM_AUTO_RESUME_DEFERRED=N      -> resume the first N priority tabs
//   CTM_AUTO_RESUME_DEFERRED_LIMIT=N with active/priority -> bounded default
S.AUTO_RESUME_DEFERRED_POLICY = S.resolveAutoResumeDeferredPolicy(process.env);

// Bound how many heavy `loadRestoreScrollbackTail` ops are in flight on the
// db-owner worker at once. The worker is a SINGLE serial queue shared with the
// small `prepareScrollbackForSession` ops fired by handleCreate during restore.
// Restoring ~17 sessions fired 17 heavy loads (each ~768KB read + join + regex,
// up to several seconds) fire-and-forget, flooding the worker queue; the small
// prepareScrollback ops then waited behind the whole backlog, hit their 15s
// timeout, and fell back to a SYNCHRONOUS main-thread rewrite — the 7–24s boot
// freezes. Capping in-flight loads keeps the worker queue shallow so prepare
// ops interleave and never time out. This only paces restore loads; correctness
// (pre-loaded scrollback) is unchanged. Hand-off semaphore: a released slot is
// passed directly to the next waiter so `active` never exceeds the cap.
S.RESTORE_SCROLLBACK_LOAD_CONCURRENCY = Math.max(1, Math.floor(restoreIdentity._boundedNumber(
  process.env.CTM_RESTORE_SCROLLBACK_LOAD_CONCURRENCY, 2, 1, 8
)));
S._restoreScrollbackLoadGate = require('../../lib/async-semaphore').createSemaphore(S.RESTORE_SCROLLBACK_LOAD_CONCURRENCY);

S._restoreHydrationSeq = 0;
S._restoreHydrationActive = false;
S._restoreHydrationTimer = null;
S._restoreHydrationQueue = [];
S._restoreSessionListTimer = null;

S._restoreSessionListProgress = null;

// Probe, bounded fallback, and chunked replay live in restored-scrollback-hydration-runtime.
// Debounced version — coalesces rapid broadcasts into one per 200ms window
S._broadcastTimer = null;
S._restoreBroadcastPrewarmAt = 0;
S._restoreSessionListBuildInFlight = false;
S._restoreSessionListCoalesced = false;

// Re-entrancy guard for the sliced (async) build: while one build is in flight across setImmediate
// ticks, any broadcast requested in that window is coalesced into a single follow-up (fresh is sticky
// so an event-driven change is never downgraded to a debounced skip). This preserves the invariant
// that concurrent build passes never interleave their sends.
S._broadcastBuildInFlight = false;
S._broadcastCoalesced = null;

