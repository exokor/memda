const S = require('../state');
const wsOutbound = require('../parts/01-ws-outbound');
const getMemda = require('../parts/02-get-memda');
const completeRestore = require('../parts/03-complete-restore');
const pdbOwner = require('../parts/05-db-owner');
const runCtm = require('../parts/06-run-ctm');
const checkpointWal = require('../parts/10-checkpoint-wal');
const remoteTerminal = require('../parts/13-remote-terminal');
const scheduleRecent = require('../parts/17-schedule-recent');
const resolveMemda = require('../parts/31-resolve-memda');
// `clearNonDeterministicResumeBlocks` below clears through the one owner of the block
// store. Read-only use of a file (no edit here).
const fireResume = require('../parts/33-fire-resume');
const sessionPayload = require('../parts/44-session-payload');
const heartbeatToken = require('../parts/46-heartbeat-token');
const path = require('path');
const crypto = require('crypto');


// the old
// 3-consecutive-wedged-reports tracker (lib/wedge-consecutive-tracker.js,
// is SUPERSEDED by the attachment
// reconciler's own episode-open persistence gate (the reconciler is the single
// driver at the authority-report entry) -- resolveWedgeRemediation is still the real
// convergence-first precondition, now called from the reconciler's 'converge-geometry' rung and
// the 'fast-forward'/'input-locked' rung (see lib/attachment-reconciler-wiring.js's dispatcher,
// constructed near `_recordTerminalAuthorityReport`).
// CTM_WEDGE_RECONCILE_ENABLED is an operator kill switch that shipped default-ON -- restored
// (it was dropped along with the old inline block) and now gates ONLY the wedge-remediation
// effect (forced convergence + reseed), the same scope it gated at HEAD; fencing and the
// ordinary fast-forward keyframe are ungated, as before.
S.CTM_WEDGE_RECONCILE_ENABLED = require('../../lib/env-flags').boolFlag('CTM_WEDGE_RECONCILE', true);
S._wedgeConsecutiveTracker = require('../../lib/wedge-consecutive-tracker').createWedgeConsecutiveTracker();
{ const __split_t = require('../../lib/wedge-remediation-precondition'); S.computeWedgeActionable = __split_t.computeWedgeActionable; S.activationRemediationDeferred = __split_t.activationRemediationDeferred; }
// the client's
// `reconnect-overlay-stuck` beacon (>10s held 'connecting' over an OPEN socket) used to be
// record-only. Shares the SAME budgeted actor instance as above -- still applies.
// an activation payload serial is consumed iff the frame it was minted for reached _wsSend ->
// SENT for at least one subscribed client. Every other disposition after mint (quarantine,
// awaiting-keyframe, fence, live-flow coalesce, byte-cap cancel, projection-failure, a non-SENT
// _wsSend result, or a zero-client fanout) must roll the serial back via
// (search 'activation-serial-rolled-back'). Flag default ON in source per repo convention; OFF
// restores the burn-on-drop behavior.
S.CTM_SOCKET_LIVENESS_PONG_ENABLED = require('../../lib/env-flags').boolFlag('CTM_SOCKET_LIVENESS_PONG', true); // two-miss reaper
S.SESSION_DIAGNOSTIC_DEBUG = process.env.CTM_DEBUG_SESSION_DIAGNOSTICS === '1'
  || process.env.CTM_DEBUG_DIAGNOSTICS === '1';
// ── Batched session-diagnostics persistence ──────────────────────────────
// The live UI reads the in-memory ring buffer (sessionDiagnostics.get); the DB
// `session_diagnostics` table is durable history (durableDiagnostics). Coalesce
// the DB writes into one transaction every CTM_SESSION_DIAGNOSTIC_FLUSH_MS so the
// per-event approval/terminal write storm can't saturate the single-writer SQLite
// — that saturation starved the WAL checkpoint and forced offthread
// reads onto the main thread, blocking the event loop for seconds (terminal freeze).
S.SESSION_DIAGNOSTIC_SYNC = process.env.CTM_SESSION_DIAGNOSTIC_SYNC === '1';
S.SESSION_DIAGNOSTIC_FLUSH_MS = Math.max(100, Number(process.env.CTM_SESSION_DIAGNOSTIC_FLUSH_MS) || 1500);
S.SESSION_DIAGNOSTIC_BATCH_MAX = Math.max(1, Number(process.env.CTM_SESSION_DIAGNOSTIC_BATCH_MAX) || 500);
S.SESSION_DIAGNOSTIC_MAX_BUFFER = Math.max(
  S.SESSION_DIAGNOSTIC_BATCH_MAX,
  Number(process.env.CTM_SESSION_DIAGNOSTIC_MAX_BUFFER) || 2000,
);
S._diagDropLogAt = 0;
// the freeze/wake evidence events (lib/session-diagnostic-evidence.js) get their own
// ring + flush so they cannot share the base writer's fate. See the batcher's option docs.
{ const __split_t = require('../../lib/session-diagnostic-evidence'); S.isEvidenceEvent = __split_t.isEvidenceEvent; S.EVIDENCE_CAP = __split_t.EVIDENCE_CAP; S.createEvidenceLaneStats = __split_t.createEvidenceLaneStats; S.createEvidenceLaneWarner = __split_t.createEvidenceLaneWarner; }
// (report-only): monotonic outcome counters for the evidence lane, so the next "beacon reached
// ctm.log but no row landed" names its loss point —
// overflow drop vs rejected flush vs store-level inserted shortfall — instead of being unknowable.
// Nothing here changes what is written, retried, dropped, or when.
S._evidenceLaneStats = S.createEvidenceLaneStats();
// ONE warn per class per minute, each carrying the current counters. Kept separate from the
// ordinary `_diagDropLogAt` (10 s) path so a regular-churn flood can never suppress the evidence warning.
S._evidenceLaneWarn = S.createEvidenceLaneWarner({ counters: () => S._evidenceLaneStats.snapshot() });
S._diagBatcher = S.createSessionDiagnosticBatcher({
  isEvidence: S.isEvidenceEvent,
  laneStats: S._evidenceLaneStats,
  // The evidence lane. Two properties are load-bearing, and BOTH hold here:
  //   1. NOT bestEffort — the db-owner worker client's degraded refusal
  //      (`options.bestEffort && ... && this.isDegraded()`, lib/db-owner-worker-client.js:793) is
  //      opt-in, and the observed loss was a best-effort flush swallowed by
  //      `.catch(() => {})` while that writer was held. We return the promise instead, so a
  //      timeout/recycle reaches the batcher and the batch is re-queued rather than vanishing.
  //   2. A 60 s timeout, so a multi-second base-writer hold delays evidence instead of dropping it.
  // NOTE: this also asks for `priority: 'urgent'`. The
  // db-owner op registry REFUSES that lane for this op — assertDbOwnerOpDispatch
  // (lib/db-owner-op-registry.js:426) throws "background DB owner operations cannot use the urgent
  // lane" because 'flushSessionDiagnostics' is declared opClass 'background' (BACKGROUND_OPS).
  // Registering it onto the urgent lane would be a lib/db-owner-op-registry.js change, so the flush
  // rides the default (high/interactive) lane — which is
  // still strictly ahead of the regular diagnostics batch's 'background' lane.
  flushEvidence: (batch) => runCtm._runCtmDbWorkerOp('flushSessionDiagnostics', { entries: batch }, {
    timeoutMs: 60_000,
  }),
  evidenceCap: S.EVIDENCE_CAP,
  onEvidenceRetained: (n, e) => {
    S._evidenceLaneWarn.warn('flushFailed', `[session-diagnostic] evidence flush failed; retained ${n} row(s): ${(e && e.message) || e}`);
  },
  // The evidence RING's own overflow (its own cap, not SESSION_DIAGNOSTIC_MAX_BUFFER): kept a
  // distinct class so it is never conflated with — or silenced by — ordinary-buffer churn.
  onEvidenceDrop: (n) => {
    S._evidenceLaneWarn.warn('droppedOverflow', `[session-diagnostic] evidence ring over ${S.EVIDENCE_CAP}; dropped ${n} oldest evidence row(s) (live view unaffected)`);
  },
  flush: (batch) => {
    // Off-thread: route the durable batch write through the db-owner worker (the designated
    // serial writer) so the cross-process SQLite write lock (and any wait for it) never blocks
    // the main event loop — the old link-claim lock was a main-thread block under
    // multi-session contention. Best-effort: the in-memory ring still serves the UI.
    runCtm._runCtmDbWorkerOp('flushSessionDiagnostics', { entries: batch }, { bestEffort: true })
      .catch(() => {});
  },
  // Shutdown: last-chance SYNCHRONOUS write on the main handle (the worker is draining at exit,
  // so a fire-and-forget op could be lost before the process dies).
  flushExit: (batch) => { try { S.dbModule.flushSessionDiagnostics?.(batch); } catch {} },
  // Skip the durable write while the db-owner worker is saturated; the in-memory
  // ring buffer still serves the live UI. _isDbWorkerDegraded is hoisted below.
  isDegraded: () => (typeof checkpointWal._isDbWorkerDegraded === 'function' ? checkpointWal._isDbWorkerDegraded() : false),
  writeSync: (sid, ev, det) => { try { S.dbModule.addSessionDiagnostic?.(sid, ev, det); } catch {} },
  setTimer: (cb, ms) => { const h = setTimeout(cb, ms); h.unref?.(); return h; },
  clearTimer: (h) => clearTimeout(h),
  flushMs: S.SESSION_DIAGNOSTIC_FLUSH_MS,
  batchMax: S.SESSION_DIAGNOSTIC_BATCH_MAX,
  maxBuffer: S.SESSION_DIAGNOSTIC_MAX_BUFFER,
  sync: S.SESSION_DIAGNOSTIC_SYNC,
  onDrop: (n) => {
    const now = Date.now();
    if (now - S._diagDropLogAt >= 10000) {
      S._diagDropLogAt = now;
      console.warn(`[session-diagnostic] buffer over ${S.SESSION_DIAGNOSTIC_MAX_BUFFER}; dropped ${n}+ oldest durable diagnostic(s) (live view unaffected)`);
    }
  },
  onError: (e, n) => {
    const now = Date.now();
    if (now - S._diagDropLogAt >= 10000) {
      S._diagDropLogAt = now;
      console.warn('[session-diagnostic] batch flush failed; dropped', n, 'durable diagnostic(s):', (e && e.message) || e);
    }
  },
});

// ── Batched approval-observation persistence ─────────────────────────────
// The approver records a high-volume observation stream (the `feed-result` recheck stream is the firehose).
// Each was a separate db-owner-worker op = one write-lock acquire + commit per event, which (with
// multiple streaming sessions) was the #2 source of worker saturation ("last op: addApprovalObservation"
// timeouts). Coalesce into ONE transaction per flush window. Observations are diagnostic, deduped
// (5s) before enqueue, and best-effort: no reader needs the latest write durable immediately (only
// GET /api/approver/debug/<id> reads them back). Mirrors the session-diagnostics batcher.
S.APPROVAL_OBS_SYNC = process.env.CTM_APPROVAL_OBS_SYNC === '1';
S.APPROVAL_OBS_FLUSH_MS = Math.max(100, Number(process.env.CTM_APPROVAL_OBS_FLUSH_MS) || 1500);
S.APPROVAL_OBS_BATCH_MAX = Math.max(1, Number(process.env.CTM_APPROVAL_OBS_BATCH_MAX) || 500);
S.APPROVAL_OBS_MAX_BUFFER = Math.max(S.APPROVAL_OBS_BATCH_MAX, Number(process.env.CTM_APPROVAL_OBS_MAX_BUFFER) || 2000);
S._approvalObsDropLogAt = 0;
S._approvalObsBatcher = S.createWriteCoalescer({
  // Off-thread: route the durable batch through the db-owner worker (the serial writer). Best-effort
  // — the worker SKIPS it while degraded, so a saturated worker stops piling timeouts on these
  // droppable writes. Only fall back to a direct write if the worker is DISABLED (not merely busy).
  flush: (batch) => {
    runCtm._runCtmDbWorkerOp('addApprovalObservationsBatch', { entries: batch }, { bestEffort: true })
      .catch((err) => {
        // Observations are diagnostic and deduped. Never let a disabled/degraded
        // worker turn this best-effort flush into a primary-thread write.
        wsOutbound._logApprovalObsDrop(`[approval-observation] worker flush deferred: ${(err && err.message) || err}`);
      });
  },
  // Shutdown drains the DB-owner worker before checkpointing; do not claim the
  // primary write lock for diagnostic-only observations.
  flushExit: () => {},
  // Hold off while the writer is saturated; deduped diagnostic rows are safe to keep buffering.
  isDegraded: () => (typeof checkpointWal._isDbWorkerDegraded === 'function' ? checkpointWal._isDbWorkerDegraded() : false),
  writeSync: () => {},
  setTimer: (cb, ms) => { const h = setTimeout(cb, ms); h.unref?.(); return h; },
  clearTimer: (h) => clearTimeout(h),
  flushMs: S.APPROVAL_OBS_FLUSH_MS,
  batchMax: S.APPROVAL_OBS_BATCH_MAX,
  maxBuffer: S.APPROVAL_OBS_MAX_BUFFER,
  sync: S.APPROVAL_OBS_SYNC,
  onDrop: (n) => wsOutbound._logApprovalObsDrop(`[approval-observation] buffer over ${S.APPROVAL_OBS_MAX_BUFFER}; dropped ${n}+ oldest observation(s) (diagnostic only)`),
  onError: (e, n) => wsOutbound._logApprovalObsDrop(`[approval-observation] batch flush failed; dropped ${n} observation(s): ${(e && e.message) || e}`),
});

// coalesce a fixed
// set of known-chatty render-telemetry event NAMES into one row per (session,event) per 1s
// window, carrying an `occurrences` count — see lib/session-diagnostic-coalescer.js. This runs
// upstream of BOTH the in-memory ring (sessionDiagnostics.record) and the durable batcher
// (_diagBatcher.enqueue) inside recordSessionDiagnostic below, so a storm never reaches either.
S._sessionDiagnosticCoalescer = S.createSessionDiagnosticCoalescer({
  emit: (sessionId, event, details, occurrences) => {
    wsOutbound._recordSessionDiagnosticUncoalesced(sessionId, event, { ...details, occurrences });
  },
  setTimer: (cb, ms) => { const h = setTimeout(cb, ms); h.unref?.(); return h; },
  clearTimer: (h) => clearTimeout(h),
});
S._wsCloseBeacon = S._createWsCloseBeacon(wsOutbound.recordSessionDiagnostic); S._setDefaultWsCloseBeacon(S._wsCloseBeacon);

S.setupProviderAnswers = require('../../lib/setup-provider-answers');

S._modelOverviewRefreshPromise = null;

// Last default read from Memda, for sync broadcast code that cannot await the owner.
S._lastMemdaDefaultModelSelection = { model_id: '', model_provider: '' };

S.statusHooks.configure({
  dbModule: S.dbModule,
  getSessionMeta: (sessionId) => {
    const s = S.sessions.get(sessionId);
    if (!s) return null;
    return { cwd: s.cwd || '', branch: s.branch || '', tabTitle: s.title || s.label || '', providerId: s._providerId || completeRestore._providerIdFromCmd(s.cmd) };
  },
});

// Map a command string to a best-effort providerId. Keeps state-bus aware of
// which CLI is running so per-provider debounce + hooks can differ.
// decide through the ONE detector; 'memda' stays 'shell' (no branch matched it before).
S.PROVIDER_ID_BY_AGENT = { claude: 'claude-code', codex: 'codex', gemini: 'gemini', cursor: 'cursor', opencode: 'opencode' };


S.CTM_PTY_DRAIN_SLICING = process.env.CTM_PTY_DRAIN_SLICING !== '0';
S.PTY_OUTPUT_DRAIN_SLICE_CHARS = Math.max(
  1024,
  Number(process.env.CTM_PTY_DRAIN_SLICE_CHARS) || (S.CTM_PTY_DRAIN_SLICING ? 16 * 1024 : 128 * 1024),
);
// the per-session PTY queue bound. `CTM_PTY_DRAIN_SLICING=0` used to substitute
// Number.MAX_SAFE_INTEGER here, so an operator flag whose stated job is to disable output
// SLICING silently removed the 4 MB/session memory bound as a side effect. Slicing may be
// disabled; the bound may not. The cap is now floored at 4 MB no matter how the flag or
// CTM_PTY_QUEUE_MAX_CHARS is set -- the only thing that can still raise it above 4 MB is
// PTY_OUTPUT_DRAIN_SLICE_CHARS, since a queue smaller than one drain slice cannot function.
S.PTY_DATA_QUEUE_HARD_MAX_CHARS = 4 * 1024 * 1024;
S.PTY_DATA_QUEUE_MAX_CHARS = Math.max(
  S.PTY_OUTPUT_DRAIN_SLICE_CHARS,
  Math.min(
    S.PTY_DATA_QUEUE_HARD_MAX_CHARS,
    Number(process.env.CTM_PTY_QUEUE_MAX_CHARS) || S.PTY_DATA_QUEUE_HARD_MAX_CHARS,
  ),
);


// A provider can split its busy status line across two PTY chunks, so the match
// runs against the previous chunk's tail spliced onto the new one. The tail is
// STALE EVIDENCE, not live evidence, and it carried no age: the 512-char window is
// never cleared on turn-finished, idle, restore, or user input, so a
// "Working … esc to interrupt" line that entered it stayed spliceable forever —
// an unrelated chunk arriving minutes later could complete a phantom busy line and
// re-stamp _lastBusyStatusAt, holding an idle session 'busy' on the status bus.
//
// Two rules keep the splice honest:
//   1. NEW BYTES MUST PARTICIPATE. The chunk either carries the line itself, or
//      it completes a line the tail started. A match lying entirely inside the
//      tail is by definition something we already accounted for. (Defense in
//      depth for codex today: its stripAnsi flattens a frame to a single line, so
//      appending anything to a buffered busy line already breaks the anchored
//      match. The rule matters for any detector that keeps line breaks.)
//   2. THE TAIL EXPIRES. The halves of a genuinely split line arrive back to
//      back, so a tail older than the splice window cannot be part of one, and
//      keeping it only risks splicing unrelated text into a phantom match.


// Codex "background terminal" tracking. A detached `/ps` background terminal is live work even
// when the agent's composer is idle, so CTM surfaces it as running (with a distinct client badge).
// The footer that reports it ticks ~1/s while a terminal runs; we re-stamp the timestamp on every
// sighting and treat the signal as fresh for CODEX_BACKGROUND_TERMINAL_HOLD_MS. When the terminal
// finishes, codex drops the footer text, no new sighting lands, and the signal goes stale → idle.
// No cross-chunk buffering on purpose: codex repaints the whole footer each tick, so stale buffered
// text can never keep refreshing the timestamp after the terminal is gone.


// Codex spinner-tick busy renewal. Codex's TUI (ratatui) repaints the live
// "Working (Ns • esc to interrupt)" spinner with CELL-LEVEL DIFFING: once the line is on
// screen, each per-second tick re-emits only the changed DIGIT cells (e.g. "9"), wrapped in
// synchronized-update markers — never the busy LETTERS. The codex detector matches busy by
// TEXT, so a digit-only tick is classified status-only/non-busy: it neither resets the
// output-quiet timer nor renews _lastBusyStatusAt, and a genuinely-working session idles after
// the 15s hold even though the spinner keeps ticking. Fix: SEED a live-spinner window from a real "Working"
// line (which the normal busy path already records too), then RENEW busy evidence on subsequent
// digit-only status-region ticks while that window is fresh. Renewal flows through
// _markProviderBusyStatusEvidence, which refreshes _lastBusyStatusAt AND
// records AGENT_BUSY_LINE into the ledger, which renews the lease — one idle vector, one owner.
// A truly idle codex paints no ticking timer, so it emits no ticks → the window lapses and the
// session settles; a turn-finished / idle-composer repaint clears the window at once (snappy idle).
S.CTM_CODEX_SPINNER_TICK_RUNNING = process.env.CTM_CODEX_SPINNER_TICK_RUNNING !== '0';


// Tab activation/resize can trigger delayed TUI repaint frames. Those frames
// should redraw the terminal, but they must not manufacture fresh activity.

S.CTM_UI_REFRESH_SUPPRESS_STREAK_CAP_MS =
  parseInt(process.env.CTM_UI_REFRESH_SUPPRESS_STREAK_CAP_MS, 10) || 15000;
S.CTM_UI_REFRESH_SUPPRESS_COOLDOWN_MS =
  parseInt(process.env.CTM_UI_REFRESH_SUPPRESS_COOLDOWN_MS, 10) || 5000;
S.CTM_UI_REFRESH_SUPPRESS_CAP_ENABLED =
  process.env.CTM_UI_REFRESH_SUPPRESS_CAP !== '0';

S.NON_BLOCKING_WAITING_INPUT_STALE_MS = 30 * 60 * 1000;
// An interrupted-turn "Needs You" (a session that was mid-turn at a CTM restart / interruption)
// is a genuine triage signal at first, but it must not latch forever: an interruption the user
// hasn't acted on for this long ages out to idle, so weeks-old interrupted sessions stop sitting
// in "Needs You" (and outranking actively-worked sessions). The interruption record is preserved;
// only its forced waiting_input projection is dropped. Acting on the session clears it immediately.
S.RESTORE_INTERRUPTION_STALE_MS = 2 * 60 * 60 * 1000; // 2h
S._prevBootShutdownMarker = null; // previous process's clean-shutdown marker (carries inFlight), read by the restore loop
// Plan-card convergence: when an ExitPlanMode card is detected but the
// authoritative serialized buffer doesn't yet carry it (late paint), re-probe a
// bounded number of times so a snapshot carrying the card always reaches clients.


S.TURN_SETTLE_SNAPSHOT_AGENT_TYPES = new Set(['codex', 'claude', 'gemini']);

// Fingerprint heartbeat fires on its OWN short, provider-independent quiet timer
// (read-only probe; far cheaper than a snapshot). Decoupled from the turn-settle
// snapshot debounce (which is 15s for claude/codex) so render-divergence is caught
// within ~1s for every session type, not just gemini.

// Terminal state-sync (server-authoritative cell-diff frames computed in the headless worker) is the
// ONLY render path: the worker emits 'frame' messages (routed to clients) and raw 'output' byte sends are
// suppressed. The legacy byte-stream opt-out (CTM_STATE_SYNC=0) has been removed.
// Predictive echo is retired; authoritative StateSync frames own terminal content.
// V3 remains explicit opt-in until the browser half advertises its capability. Shadow mode
// records selection only; it never calls the worker gate and therefore cannot change ownership.
S.SWITCH_PAINT_BUDGET_ENABLED = process.env.CTM_SWITCH_PAINT_BUDGET !== '0';
// one activation
// epoch per user switch. Client-side: re-entrant begin() triggers (visibility, subscription
// callback, geometry settle, render checks) coalesce into the in-flight epoch instead of
// minting a new one. Server-side: a superseded epoch/registry entry short-circuits BEFORE
// _projectTerminalActivationHistory is composed, not just after.
// hiding a
// tab revokes the viewer's geometry lease immediately (reason 'view-hidden'); returning
// within seconds re-claims it, which drives a PTY resize that invalidates the mirror fingerprint
// and forces a full activation reseed even though nothing actually changed. Deferring the revoke
// by a short grace window lets a quick hide/show round-trip keep the same owner -- no re-claim,
// no resize, no reseed.

// every full-viewport repaint and every clearTextureAtlas carries a cause from the
// closed taxonomy {renderer-swap, context-loss, buffer-rewrite, grid-change}. "We just
// switched" is not a cause -- the hot path performs at most one repaint, and only when a cause
// exists. When this flag is OFF, all sites behave exactly as before (rollback path).
S.CTM_REPAINT_CAUSE_TAXONOMY_ENABLED = process.env.CTM_REPAINT_CAUSE_TAXONOMY !== '0';
// the identity a skip predicate compares against (mutationSeq, viewportFp, grid)
// must be captured at CLICK TIME, before the switch path itself mutates anything -- today the
// switch path bumps _terminalMutationSeq and applies a pre-emptive grid resize BEFORE the
// identity fast-path ever runs its compare, which defeats the fast-path by construction.
// Client-only flag (no server behavior gated by it directly; broadcast via hello like ..3
// so index.html can read it live, no caching, flag flips take effect on next hello).
S.CTM_SWITCH_IDENTITY_SNAPSHOT_ENABLED = process.env.CTM_SWITCH_IDENTITY_SNAPSHOT !== '0';
// the post-activation settle-fit resize/repaint is a no-op when the target dims
// already match the terminal's current/fit-derived dims -- switching back onto an unchanged
// grid must not re-fit or re-paint just because the settle timer fired.
S.CTM_SETTLE_FIT_NOOP_ENABLED = process.env.CTM_SETTLE_FIT_NOOP !== '0';
// (Deliverable 3): an idle session whose ONLY known/identity delta is grid (client's
// retained cols vs the session's current PTY cols) must not be forced into a full seed/reseed
// purely because of a cols mismatch -- if the mirror content sampled at the CLIENT's own
// retained grid still matches what the client claims, the activation plan is 'unchanged' and
// any actual resize flows later as an ordinary deferred settle resize (Deliverable 2), not as
// an activation reseed.
S.CTM_RETAINED_GRID_PLAN_ENABLED = process.env.CTM_RETAINED_GRID_PLAN !== '0';
// gates the client's
// evicted-hot-cache-buffer rehydrate (local content replay + delta catch-up) on re-promotion.
// Client-only flag (no server behavior gated by it directly) -- broadcast via hello like
// 4 so index.html can read it live, no caching, flag flips take effect on next hello.
S.CTM_EVICTED_BUFFER_REHYDRATE_ENABLED = process.env.CTM_EVICTED_BUFFER_REHYDRATE !== '0';
// how far (in rows) the client's retained/behind knowledge may lag the
// server's real row high-water-mark before a delta catch-up is refused in favor of a full
// seed. Numeric, default 500.
S.CTM_REHYDRATE_DELTA_MAX_ROWS = Number(process.env.CTM_REHYDRATE_DELTA_MAX_ROWS) || 500;
// a genuinely
// STOPPED session (`_restoreDeferred`) serves its activation plan against the frozen
// park-time snapshot fingerprint BEFORE/WITHOUT waiting for the PTY respawn -- the respawn
// (`_startDeferredRestoreSession`) is kicked off async, decoupled from the paint path. Purely
// server-side: it only reads `request.known.viewportFp`, which already guarantees the
// client sends. No hello/client-capability negotiation needed -- the response message types
// (terminal-activation-accepted/-unchanged/-ready) are already understood by every client on
// this protocol.
S.CTM_STOPPED_FAST_PATH_ENABLED = process.env.CTM_STOPPED_FAST_PATH !== '0';
// memoizes `_getHeadlessFingerprint` per (sessionId, mirror content version, cols,
// rows) so repeated activations against an unchanged mirror don't pay a fresh worker
// round-trip. Server-only; OFF = always sample (today's behavior).
S.CTM_FP_MEMO_ENABLED = process.env.CTM_FP_MEMO !== '0';
S._testHistoryRenderNullsRemaining = S.serverConfig.CTM_TEST_DIAGNOSTICS === '1'
  ? Math.max(0, Number(process.env.CTM_TEST_HISTORY_RENDER_NULLS) || 0)
  : 0;








// a canary PASS for a NEW
// Claude version clears every NON-deterministic `resume_no_frame` block — a launch that reached its
// composer is exactly the evidence that the startup dialog which quarantined those sessions is gone.
// A deterministic block (missing transcript, unresolvable CLI) is never cleared, however old
// ("no clearing of deterministic blocks"). The block store is the process-local Map
// server/parts/33-fire-resume.js owns; that file belongs to another group, so the enumeration lives here.
// Never throws: the runtime reports a refusal and the blocks simply survive to the next pass.
function clearNonDeterministicResumeBlocks({ version } = {}) {
  const store = S._resumeBlockedSessions;
  if (!store || typeof store.keys !== 'function') return 0;
  let cleared = 0;
  for (const id of [...store.keys()]) {
    const record = store.get(id);
    if (!record || record.code !== 'resume_no_frame' || record.deterministic !== false) continue;
    fireResume.clearSessionResumeBlocked(id);
    const session = S.getSession(id);
    if (session) session._resumeBlocked = false;
    wsOutbound.recordSessionDiagnostic(id, 'resume-blocked-cleared', {
      code: String(record.code || ''), reason: 'canary_pass', version: String(version || ''),
    });
    cleared += 1;
  }
  return cleared;
}

// the launch canary's owner alert. A `fail` verdict writes ONE `system-alert`
// session_diagnostics row -- the SAME owner alert path the image-upload canary uses
// (server/init/05.js:891, `wsOutbound.recordSessionDiagnostic(id, 'system-alert', ...)`), so the
// alarm is durable and readable on the ordinary diagnostics surfaces. That sentinel id is
// image-specific (lib/upload-diagnostics.js filters the `__ctm_image_canary__:` prefix out of the
// operator counts), so this is a SIBLING sentinel id, defined the same way: the scoped name plus the
// boot id, so a restart's alerts never accumulate under the previous process's id.
S._claudeLaunchCanarySessionId = `__ctm_claude_launch_canary__:${S._serverBootId}`;

// Scheduled agent version check, opt-in auto-upgrade and hook refresh live in lib/agent-auto-update-runtime.js (primary only).
S._agentAutoUpdate = require('../../lib/agent-auto-update-runtime').createAgentAutoUpdateRuntime({
  configDir: S.CONFIG_DIR, port: S.PORT, isPrimary: () => S.isPrimaryInstance({ configDir: S.CONFIG_DIR }), agentVersionService: S.agentVersionService,
  versionOptions: () => ({ cacheFile: S.AGENT_VERSION_CACHE_FILE, cliCacheFile: S.AGENT_CLI_CACHE_FILE }),
  broadcastDataChanged: (...args) => sessionPayload.broadcastDataChanged(...args), sessions: S.sessions, isLive: remoteTerminal._isLiveTerminalSession, report: S.errorSink.report,
  // the launch canary, re-checked on the same 6 h tick and once after boot. The
  // runtime calls this only on a `fail` verdict, once per newly installed version: the row carries
  // {subsystem:'claude-launch', code:'claude_launch_canary_failed', reason, version, screen<=500},
  // and the full 1 200-character screen stays in <dataDir>/agent-canary.json.
  runClaudeCanary: (opts) => require('../../lib/claude-launch-canary').runClaudeLaunchCanary(opts),
  canaryAlert: require('../../lib/claude-launch-canary').createClaudeLaunchCanaryAlert({
    recordDiagnostic: wsOutbound.recordSessionDiagnostic,
    sessionId: S._claudeLaunchCanarySessionId,
  }),
  clearNonDeterministicResumeBlocks,
});

{ const __split_t = require('../../lib/agent-auto-update'); S.liveAgentIds = __split_t.liveAgentIds; S.liveSessionsFor = __split_t.liveSessionsFor; }
S.agentVersionService.configureLiveSessions({ liveSessionAgents: () => S.liveAgentIds(S.sessions, remoteTerminal._isLiveTerminalSession), liveSessionsFor: (agentId) => S.liveSessionsFor(S.sessions, remoteTerminal._isLiveTerminalSession, agentId) });


S._storageRowDriftCache = { ts: 0, rows: null };

S._promptPurgeRuntime = null;
S._promptPurgeRecoveryTimer = null;

S._memdaCanonicalPrewarmer = S.createIdleConversationPrewarmer({
  listSources: pdbOwner._idleMemdaConversationSources,
  batchSize: Math.max(1, Math.min(20, Number(process.env.CTM_MEMDA_CANONICAL_PREWARM_BATCH || 2))),
  intervalMs: Math.max(5_000, Number(process.env.CTM_MEMDA_CANONICAL_PREWARM_INTERVAL_MS || 30_000)),
  isEnabled: () => S.canonicalPrewarmEnabled(process.env),
  materialize: (source) => S.materializeConversationSource({
    source,
    conversationSessionId: String(source.chatSessionId || source.agentSessionId || ''),
    loadHistory: resolveMemda._loadMemdaHistoryOffThread,
    requestJson: (requestPath, options) => S.memdaClient.requestJson(requestPath, options),
  }),
  onError: (error) => {
    S.canonicalMaterializationMetrics.recordConflict(error.code || 'canonical_prewarm_failed');
  },
});
if (S.canonicalPrewarmEnabled(process.env)) S._memdaCanonicalPrewarmer.start();
if (['1', 'true', 'yes'].includes(String(process.env.CTM_MEMDA_CANONICAL_AUDIT || '').toLowerCase())) {
  const auditTimer = S._perfTracker.namedInterval('timer:memda-canonical-audit', () => { void pdbOwner._auditMemdaCanonicalCoverage(10); },
    Math.max(30_000, Number(process.env.CTM_MEMDA_CANONICAL_AUDIT_INTERVAL_MS || 300_000)));
  auditTimer.unref?.();
}

// Module-level refs for scheduler/watcher (created in server.on('listening'), used in shutdown)
S._ctmScheduler = null;
S._coopScheduler = null; // non-null when the coop scheduler is enabled (default ON; CTM_COOP_SCHEDULER=0 disables)
S._conversationImportCooperativeCapability = Symbol('conversation-import-cooperative-scheduler');
S._runtimeEventBuffer = S.createRuntimeEventBuffer({
  flushBatch: async (events) => {
    const result = await runCtm._runCtmDbWorkerOp('appendRuntimeEventsBatch', { events }, {
      priority: 'high',
      requestClass: 'interactive',
      timeoutMs: 30_000,
    });
    return result?.rows || [];
  },
});
S._errorSinkRuntimeRollup = S.createErrorSinkRuntimeRollup({
  flushBatch: async (entries) => {
    const events = entries.map((entry) => S.createErrorSinkRuntimeEvent(entry, { source: 'server' }));
    await runCtm._runCtmDbWorkerOp('appendRuntimeEventsBatch', { events }, {
      priority: 'low',
      requestClass: 'background',
      bestEffort: true,
      timeoutMs: 5_000,
    });
  },
});
S._jsonlWatcher = null;
S._transcriptRoots = [];
S._memdaHistoryMigrationRuntime = null;
S._sessionStream = null;
S._sessionCapture = null;
S._isShuttingDown = false;

// startup_tasks reconciliation sweep. Principle: "a session that exists must be restorable." A
// startup_tasks row can go missing for reasons beyond the domain-routing bug fixed —
// a transient write that exhausted its retries, manual DB surgery, a future regression this
// sweep doesn't anticipate — and in every case the symptom is identical: the tab silently
// disappears on the NEXT restart, because restore's sole input is listStartupTasks(). This sweep
// makes that recoverable without a restart: any live session (one with an actual PTY) missing its
// startup_tasks row gets it recreated from the session's own in-memory fields.
//
// Kill switch: CTM_STARTUP_TASK_REPAIR=0 disables the sweep entirely (periodic + the post-create
// and pre-shutdown call sites below all check the same flag via this one function).
S.CTM_STARTUP_TASK_REPAIR_ENABLED = process.env.CTM_STARTUP_TASK_REPAIR !== '0';
// Rollout risk table: "interval >= 30s" — a tab mid-creation or mid-close should not race a
// sweep tick that runs faster than the create/close flow itself can finish persisting/tearing down.
S.CTM_STARTUP_TASK_REPAIR_INTERVAL_MS = Math.max(30_000, Number(process.env.CTM_STARTUP_TASK_REPAIR_INTERVAL_MS) || 60_000);
// Ceiling on how many `restore-missing-startup-task` rows the restore-side backstop writes in one
// boot. The notice is an observability aid; it must never become a boot-time write storm itself.


if (S.CTM_STARTUP_TASK_REPAIR_ENABLED) {
  const _startupTaskRepairTimer = S._perfTracker.namedInterval('timer:startup-task-repair',
    () => { pdbOwner.reconcileMissingStartupTasks('periodic').catch((e) => console.error('[startup-task-repair] periodic sweep error:', e.message)); },
    S.CTM_STARTUP_TASK_REPAIR_INTERVAL_MS,
  );
  if (typeof _startupTaskRepairTimer.unref === 'function') _startupTaskRepairTimer.unref();
}

// Post-create trigger: a fresh session is the highest-value moment to check, since it's the
// one that JUST went through the create path (success or terminal-failure) above — no need to
// wait up to CTM_STARTUP_TASK_REPAIR_INTERVAL_MS for the periodic timer to notice. Debounced
// (not one sweep per create) so a burst of tab creates coalesces into a single sweep shortly
// after the burst settles, rather than one full sessions-map scan per tab.
S._startupTaskReconcilePostCreateTimer = null;

// MEMDA API is owned by the Memda process (default: CTM_PORT + 1). CTM only
// talks to it over localhost HTTP, either via JSON requests or a thin proxy.

// CTM telemetry forwards to the Memda
// telemetry pipeline behind the repair bridge (init/05.js `S.memdaRepairTelemetry`), resolved at call
// time — the bridge is created after this line. Until it exists, or when Memda telemetry is off or
// unavailable, every call stays a no-op and never throws (lib/ctm-telemetry-forward.js).
S.telemetry = require('../../lib/ctm-telemetry-forward').createCtmTelemetryForward({
  getTelemetry: () => (S.memdaRepairTelemetry ? require('../parts/07-dispatch-mobile')._getMemdaTelemetry() : null),
});
S.loggedSetupProviderDuplicateSignatures = new Set();

// --- Memda Session JSONL helpers ---
S.MEMDA_SESSIONS_DIR = S.memdaTranscript.defaultSessionsDir(process.env);

S.config = S.loadConfig();
S.authRateLimiter = new S.AuthRateLimiter({
  ipLockoutExemptions: S.primaryProcessIpLockoutExemptions(S.HOST),
});
S.AGENT_CLI_CACHE_FILE = path.join(S.CONFIG_DIR, 'agent-cli-cache.json');
S.AGENT_VERSION_CACHE_FILE = path.join(S.CONFIG_DIR, 'agent-version-cache.json');
// preflight/warm-plan caching + a 2-worker launch-plan pool
// with an interactive-vs-maintenance dispatch lane. Default ON — kill switch matches the
// CTM_RESUME_FASTREADY '!== 0' idiom used across the resume lifecycle. Also read directly
// inside lib/resume-preflight.js and lib/launch-plan-worker.js (worker-thread side of the
// same flag; see those files for the preflight-stat-cache / DB-first transcript wiring).
S.LAUNCH_PLAN_CACHE_ENABLED = process.env.CTM_LAUNCH_PLAN_CACHE !== '0';
// (a,b,c): interactive priority lane for resume/activation requests — the wake-slot
// reservation queue, the activation-gate queue, and read-pool class selection all key off
// this. Own constant name (not shared with the other in-flight (d) drain-pause addition,
// which reads the SAME env var under its own name to avoid a duplicate-declaration collision).
S.RESUME_PRIORITY_LANE_ENABLED = S.serverConfig.CTM_RESUME_PRIORITY_LANE !== '0';
S._launchPlanPool = S.createLaunchPlanPool({ poolSize: S.LAUNCH_PLAN_CACHE_ENABLED ? 2 : 1 });
// the dev-only
// 'force-launch-plan-timeout' fault is checked HERE, in front of the pool, rather than inside
// launch-plan-pool.js itself -- this is the coordinator's own `prepare` option (see
// createLaunchPlanCoordinator's `prepare = options.prepare || options.pool?.prepare...`), so it
// only affects the restore path's `_launchPlanCoordinator.prepare()` call (server.js's deferred
// restore attempt), never `_refreshLaunchReadiness()`'s separate direct `_launchPlanPool.
// prepare()` call below -- exactly the "next N restore attempts" scope the fault promises,
// with zero risk of a background readiness refresh silently eating an armed count. Read-side
// (devFaultApi.consumeLaunchPlanTimeoutFault) is gated only by armLaunchPlanTimeout's own
// primary-refusal check (lib/dev-fault-injection.js) -- a primary instance never arms it, so
// this is always a no-op there.
S._codingSessionGenerationRuntime = S.createCodingSessionGenerationRuntime({ requestOwner: (op, payload) => runCtm._runCtmDbWorkerOp(op, payload), dbPath: () => S.dbModule.getDbPath(), getSession: (id) => S.sessions.get(id), sessionCreateProvider: S.sessionCreateProvider, reportDiagnostic: ({ reason, sessionId, detail }) => wsOutbound.recordSessionDiagnostic(sessionId, `generation-${reason}`, { detail }), reserve: (sessionId, minimumGeneration) => S._launchPlanCoordinator.reserveGeneration(sessionId, minimumGeneration) });
S._launchPlanCoordinator = S.createLaunchPlanCoordinator({
  prepare: (spec, opts) => {
    const fault = S.devFaultApi.consumeLaunchPlanTimeoutFault();
    if (fault) return Promise.reject(fault);
    return S._launchPlanPool.prepare(spec, opts);
  },
  allocateGeneration: (request) => S._codingSessionGenerationRuntime.allocateGeneration(request),
  warmPlanCacheEnabled: S.LAUNCH_PLAN_CACHE_ENABLED,
});
S._nativeLeadServerResources = require('../../lib/session-create/native-lead-server-wiring').installNativeLeadServerResources({ pool: S._launchPlanPool, proxyPort: S.oauthProxySupervisor.DEFAULT_PORT, inspectorPath: path.join(S.__dirname, 'lib', 'native-lead-settings-inspector.js') });
// bounded MCP wait off the worker thread — lib/codex-mcp-launch-wait.js.
S._awaitCodexMcpReadinessForPlan = S.createAwaitCodexMcpReadinessForPlan({ recordSessionDiagnostic: wsOutbound.recordSessionDiagnostic, memdaPort: S.MEMDA_PORT });
// Bumped from every worker-produced launch plan's readinessGeneration (never from a warm-cache
// hit, which just echoes the generation it was stored under) — a monotonic, zero-fs proxy for
// "has the launch worker republished its CLI/codex-config readiness index since last time",
// used as the warm-plan cache's cliVersionStamp input (see _launchPlanWarmInputs below).
S._lastKnownLaunchReadinessGeneration = 0;
S._trustedLaunchPlans = new WeakSet();
S._launchReadinessRefreshPromise = null;
S._getLiveModelSession = undefined; S._codingSessionModelRuntime = S.createCodingSessionModelRuntime({ requestOwner: (op, payload) => runCtm._runCtmDbWorkerOp(op, payload), getSession: (id) => S._getLiveModelSession?.(id), dbModule: S.dbModule, broadcast: () => heartbeatToken.broadcastSessionList(false, { reason: 'model-runtime-broadcast' }), reportDiagnostic: ({ reason, sessionId, detail }) => wsOutbound.recordSessionDiagnostic(sessionId, `model-${reason}`, { detail }), onNativeSelection: (id, observation) => S.leadModelObserver.observeSelection(id, observation), persistSwitchEvent: (event) => runCtm._runCtmDbWorkerOp('runDbMutation', { action: 'addSessionDiagnostic', args: [event.owner.ctmSessionId, 'model-switch', event] }), persistLaunchModelPin: (request) => runCtm._runCtmDbWorkerOp('runDbMutation', request.op === 'clear' ? { action: 'deleteSessionLeadModel', args: [request.ctmSessionId, { processGeneration: request.processGeneration }] } : { action: 'setSessionLeadModel', args: [request.ctmSessionId, 'claude', request.model, { source: request.source, evidenceId: request.evidenceId, processGeneration: request.processGeneration }] }), readLaunchModelPin: (id) => (typeof S.dbModule.getSessionLeadModel === 'function' ? S.dbModule.getSessionLeadModel(id) : null),
  // the durable launch record follows the live process. Reads through the db module; writes through the same DB-owner `runDbMutation` actions `persistLaunchModelPin` uses (db.js's mutation registry); `hasPendingSwitch` is LAZY because S.leadModelSwitch is created later (init/13.js).
  leadLaunchRecord: require('../../lib/lead-launch-record-reconcile').createLeadLaunchRecordReconciler({
    getSessionLeadRoute: (id) => S.dbModule.getSessionLeadRoute(id),
    getSessionLeadEffort: (id) => S.dbModule.getSessionLeadEffort(id),
    deleteLeadRoute: (id) => runCtm._runCtmDbWorkerOp('runDbMutation', { action: 'deleteSessionLeadRoute', args: [id] }).then(() => runCtm._runCtmDbWorkerOp('runDbMutation', { action: 'deleteSessionLeadToken', args: [id] })),
    setSessionLeadEffort: (id, agent, effort) => runCtm._runCtmDbWorkerOp('runDbMutation', { action: 'setSessionLeadEffort', args: [id, agent, effort] }),
    hasPendingSwitch: (id) => S.leadModelSwitch?.hasPendingSwitch?.(id) === true,
    diagnostic: (id, code, detail) => wsOutbound.recordSessionDiagnostic(id, code, detail),
  }) });
// the SAME off-thread batch transcript resolver the model-sync gather loop uses, exposed on the
// ingress object so lib/agent-memory-bootstrap.js#configureForServer can hand it to the injection turn
// read for a session that is no longer LOADED (the judge samples old rows). Its body reads the identity
// DB on the READ POOL — never on the serving thread — via
// server/parts/05-db-owner.js#_resolveClaudeJsonlPathsBatchOffThread. Items: [{ id }]. Returns
// Map<id, path> ('' = unresolved) or null on a pool failure. One definition: the model-sync deps below
// reuse this same accessor.
S.resolveClaudeJsonlPathsBatch = (items) => pdbOwner._resolveClaudeJsonlPathsBatchOffThread(items);
{ const __split_t = S.createCodingAgentModelSync({
  sessions: S.sessions,
  dbModule: S.dbModule, modelStateRuntime: S._codingSessionModelRuntime,
  broadcastSessionList: () => heartbeatToken.broadcastSessionList(false, { reason: 'model-sync-broadcast' }),
  // Off-thread model/title resolution (read-pool `resolveAgentModels` op). Hoisted function
  // declaration defined below; referenced here at module-load via hoisting.
  resolveAgentModelsOffThread: S.leadModelObserver.wrapResolver((items) => scheduleRecent._resolveAgentModelsOffThread(items)), // lead-model switch hears the turn observations here
  mustResolve: S.leadModelObserver.wants, // a session awaiting a lead-model turn is never skipped on an unchanged signature
  // Synchronous compatibility reads only already-published live paths. Unlinked paths are prepared
  // by the existing batch worker, including sessions whose live agentId/cwd are already complete.
  resolveClaudeJsonlPath: (session) => session?._claudeHookTranscriptPath || session?.jsonlPath || '',
  // batch variant — the identity DB reads run in ONE read-pool op instead of a
  // synchronous getSessionIdentity per session inside the gather loop (the scheduler:model-sync
  // cpu-bound main blocks). Items: [{ id, agentId, cwd }] (live fields resolved by
  // the caller). Returns Map<id, path> ('' = unresolved). Pool failure → null (caller serves ''
  // this tick and converges next tick — NEVER the sync DB fallback).
  resolveClaudeJsonlPathsBatch: (items) => S.resolveClaudeJsonlPathsBatch(items),
}); S.detectAgentType = __split_t.detectAgentType; S.getSessionAgentModel = __split_t.getSessionAgentModel; S.syncCodingSessionModels = __split_t.syncCodingSessionModels; S.syncCodingSessionModelsOffThread = __split_t.syncCodingSessionModelsOffThread; S.observeClaudeModel = __split_t.observeClaudeModel; S.seedClaudeModel = __split_t.seedClaudeModel; S.getLiveModelSession = __split_t.getLiveModelSession; } S._getLiveModelSession = S.getLiveModelSession;

// --- Process tagging (discoverable via pgrep -f) ---
// fall back to isPrimaryInstance() (see lib/instance-tag.js), not an
// unconditional 'primary' default — see that module for the full rationale.
S.INSTANCE_TAG = S.resolveInstanceTag({ configDir: S.CONFIG_DIR, port: S.PORT });
// default ON. Governs whether
// a NON-primary instance (INSTANCE_TAG !== 'primary', the same canonical
// role signal used elsewhere in this file — DEV_CTM_PORT is not reliably
// exported into the node env) may serve on-disk static bytes newer than the
// boot snapshot instead of the frozen boot map. The primary role NEVER
// consults this flag (see resolveStaticBytesSource in lib/static-live-reload.js).
S.CTM_STATIC_LIVE_RELOAD_ENABLED = require('../../lib/env-flags').boolFlag('CTM_STATIC_LIVE_RELOAD', true);
process.title = S.formatProcessTitle('ctm', S.INSTANCE_TAG);

// Orphan self-termination guard (opt-in; for test/dev-spawned instances only).
// A server spawned by a parent process (a test runner, dev.sh, etc.) should not
// outlive that parent. A dead parent reparents the child (to PID 1 on macOS, to the subreaper on Linux,
// so the test is "ppid changed since boot"); this poll exits, so an interrupted run can't leave a lingering
// instance behind to spin. Gated behind CTM_EXIT_IF_ORPHANED so the PRIMARY — which
// runs under launchd and has PPID 1 from birth — is never affected (it never sets
// the flag). unref'd so it never holds the loop open on its own.
if (process.env.CTM_EXIT_IF_ORPHANED === '1' && process.ppid !== 1) {
  const _orphanGuard = S._perfTracker.namedInterval('timer:orphan-guard', ((bootPpid) => () => {
    if (process.ppid !== bootPpid) {
      try { console.error('[FATAL] Parent process died (orphaned); exiting.'); } catch {}
      process.exit(0);
    }
  })(process.ppid), 2000);
  if (typeof _orphanGuard.unref === 'function') _orphanGuard.unref();
}
// capture the ONE effective Memda service token before any participant
// exists — an explicit MEMDA_API_TOKEN is authoritative over a different
// persisted config.memdaToken, and a generated one is exported through the
// existing override so `memda-client` proxies with the EXACT value handed here.
S.MEMDA_API_TOKEN = S.serverConfig.MEMDA_API_TOKEN || S.ensureMemdaToken();
// an explicit env MEMDA_API_TOKEN wins here over a
// different persisted config.memdaToken, so keep the FILE equal to the token this boot
// actually hands out — a consumer CTM did not start (the Memda stdio proxy for an
// out-of-CTM session) reads the runtime bearer from config.json. No-op when the token is
// absent (nothing to persist) or already equal; a write failure only logs.
if (S.serverConfig.MEMDA_API_TOKEN) S.serverConfig.persistEffectiveMemdaToken(S.MEMDA_API_TOKEN);
if (!S.serverConfig.MEMDA_API_TOKEN) S.serverConfig.override("MEMDA_API_TOKEN", S.MEMDA_API_TOKEN, 'ctm-config-seam: migrated write site');
// Memda is the only non-CTM process allowed to mutate CTM-owned durable goals.
// Reuse the existing supervisor-secret lifecycle so the child inherits one
// ephemeral bearer token without introducing a second token file.
S.RUNTIME_GOAL_API_TOKEN = S.resolveRuntimeGoalToken(process.env, S.MEMDA_API_TOKEN);
process.env.MEMDA_CTM_TOKEN = S.RUNTIME_GOAL_API_TOKEN;
S.memdaSupervisor = S.createMemdaSupervisor({
  ctmDir: S.__dirname,
  configDir: S.CONFIG_DIR,
  ctmPort: S.PORT,
  memdaPort: S.MEMDA_PORT,
  instanceTag: S.INSTANCE_TAG,
  bootPairProtocol: S._bootPairProtocol, // spawnMemda journals a pair_protocol_skew
  memdaToken: S.MEMDA_API_TOKEN,
  telemetry: S.telemetry,
  isDisabled: pdbOwner.isMemdaSupervisorDisabled,
  errorSink: S.errorSink,
});

S.LEGACY_ROW_STORE_AUTO_UPGRADE = process.env.CTM_LEGACY_ROW_STORE_AUTO_UPGRADE !== '0';
S._legacyRowStoreUpgradeTimer = null;
S._legacyRowStoreUpgradeRunning = false;
S._legacyRowStoreUpgradeDone = false;

// Bounded automatic repair for rows historically partitioned by provider rollout ID
// instead of their owning CTM session. It runs as low-priority owner-worker slices,
// checkpoints after each source, yields to urgent work, and never deletes unmatched history.
// Auto-driver stop flag: set once every extractable domain has flipped (advanceDomainSplitMigration
// returns done:true), so the coop-scheduler job stops dispatching. Reset only on process restart —
// a re-enrolled/rolled-back domain re-arms on the next boot. ALSO reset by
// _armDomainSplitReclaimWakeTimer below once a flipped domain's phase-5 reclaim grace window
// elapses, so the driver re-runs and performs the (now due) reclaim without waiting for a restart.
S._domainSplitAutoMigrationFinished = false;
// Single unref'd wake-up timer for phase-5 (reclaim) grace expiry — see
// _armDomainSplitReclaimWakeTimer. A restart also re-runs the driver from scratch (this module
// reloads with _domainSplitAutoMigrationFinished back at false), so this timer only matters for a
// long-running primary that never restarts across the (default 72h) grace window.
S._domainSplitReclaimWakeTimer = null;

// --- single-instance lock, BEFORE the SQLite handle opens ---
// This module loads
// BEFORE init/05.js and init/06.js, and both read the DB at module scope, so `S.dbModule.initDb()`
// below cannot be deferred behind an async gate: the refusal must be here, ahead of the open. The
// flag is read through lib/env-flags.js (tools/flag-lint.js); CTM_INSTANCE_LOCK=0 disarms the whole
// guard and restores the boot path.
const __instanceLock = require('../../lib/instance-lock');
S._instanceLockEnabled = require('../../lib/env-flags').boolFlag('CTM_INSTANCE_LOCK', true);

// The SYNCHRONOUS pre-check is what makes a real single-instance guard. The socket bind is
// asynchronous, so on its own it settles only AFTER this module's synchronous require chain has
// already run `S.dbModule.initDb()`: a second CTM can open core.db, run migrations, create indexes
// and even mint a new host identity before an async refusal lands. lib/instance-lock.js writes
// `<sock>.owner` at bind time,
// and this reads it: a LIVE holder's record exits EX_TEMPFAIL (75) here, before the DB file is
// touched. Every doubtful record (missing, corrupt, dead/reused pid, replaced socket) reads as "not
// held", so the async arm below stays the authority and a stale sidecar can never wedge a boot.
if (S._instanceLockEnabled) {
  const __syncHeld = __instanceLock.syncInstanceLockedHolder(S.CONFIG_DIR);
  if (__syncHeld.locked) __instanceLock.exitOnInstanceLocked(__syncHeld);
}

// The async socket arm: the authority for every case the sidecar cannot decide (a holder from an
// older build with no sidecar, an undecided probe, a race). Memoized — this is the ONLY arm site, and
// lib/server-listeners.js awaits the SAME promise before it binds any TCP port.
S._instanceLockArmed = __instanceLock.armInstanceLock({
  enabled: S._instanceLockEnabled,
  dataDir: S.CONFIG_DIR,
  holder: { build: S._bootBuildSha },
});
if (S._instanceLockArmed) {
  S._instanceLockArmed.then((result) => {
    if (result && result.ok === false && result.code === 'instance_locked') {
      __instanceLock.exitOnInstanceLocked(result);
    }
  }, (error) => {
    // REPORT: an UNEXPECTED lock failure is logged, never hidden; the listener coordinator treats
    // "no lock" as the path and binds normally, so this can never wedge a boot.
    try { console.warn('[instance-lock] acquire failed:', (error && error.message) || 'unknown error'); } catch { /* expected: boot logging never throws */ }
  });
}

// --- Initialize SQLite Database ---
// Gen-6: deliberately NOT wrapped. A `SQLITE_WRITE_LOCK_BUSY` here is a transient contention between
// two live CTMs (the holder's own db-owner worker slices, a repair job) and is NOT proof of a second
// instance; translating it into exit 75 made a healthy boot flap whenever the holder happened to be
// mid-write. The sidecar pre-check above, not the DB's own refusal, is what decides "second CTM".
S.dbModule.initDb();
// the identity boot seam must fail loudly by default. Off (`=== '0'`), the seam
// assertion below only warns instead of throwing — the accessor's own behavior (lazy, memoized,
// throws IdentityNotReadyError when read too early) never changes either way. Never gated via
// plist/.env — this is a source-level default-ON flag.
S.CTM_IDENTITY_READY_GATE = process.env.CTM_IDENTITY_READY_GATE !== '0';
try {
  // (quarantined host-death-drain): prime + seam assertion + restamp are ONE
  // ownership decision, so they run under ONE bounded hold of the core write lock
  // (db/parts/06-current-hosted.js `withBoundedIdentityLock`). The predecessor boot on this dataDir
  // can be inside that lock for an instant (its own boot writes, WAL checkpoints, db-owner repairs),
  // and losing this step costs this boot EVERY session the predecessor owns: a busy failure is
  // swallowed by _currentHostedInstanceId(), which answers with a port-derived id no instance_lineage
  // edge connects to the predecessor's. Absent the helper (an older/hand-assembled dbModule), fall
  // through to the previous, unheld behavior rather than skipping the prime entirely.
  const withIdentityLock = typeof S.dbModule.withBoundedIdentityLock === 'function'
    ? S.dbModule.withBoundedIdentityLock
    : (fn) => fn();
  withIdentityLock(() => {
    // Hosted identity is referenced by restore-time workspace binding and
    // ownership projections. Prime it before the HTTP listener accepts probes so
    // the one-time schema/backfill work cannot land in the restore storm.
    const _bootIdentity = S.dbModule.getOrCreateInstanceIdentity?.({
      fallbackInstanceId: S.serverConfig.CTM_INSTANCE_ID || '',
      hostname: S.HOSTNAME,
      port: S.PORT,
    });
    // (boot-seam assertion): the first thing any caller of
    // _instanceIdentityAccess.getInstanceIdentity() will derive must agree with the id this boot
    // mint just wrote — check it right here, once, so a future regression that reintroduces a
    // pre-init identity read (or a second, disagreeing mint) is reported at boot instead of
    // silently misclassifying every session for the rest of the process's life.
    //
    // DELIBERATE DEVIATION from "fail loudly = throw": this is the user's live workbench and
    // it is supervised by launchd with KeepAlive. A throw here would not surface an assertion to
    // anyone — it would crash-loop the primary repeatedly, which is strictly worse than the bug the
    // assertion guards against. So a violation is REPORTED at error level and boot continues; the
    // seam is still checked, and the restamp below still runs (an early throw here would have
    // skipped it). CTM_IDENTITY_READY_GATE downgrades the report to a warning for diagnosis.
    try {
      S._instanceIdentityAccess.assertIdentitySeam({
        authoritativeId: _bootIdentity?.instance_id || '',
      });
    } catch (seamError) {
      if (S.CTM_IDENTITY_READY_GATE) {
        // Routed through errorSink.report (not a bare console.error) so this stays under the
        // db-owner-log-discipline count-ceiling gate — same pattern as the neighboring
        // boot:repairs-failed site below. bypassRateLimit:true because this is a one-shot boot
        // check: it must never be silently rolled up or rate-limited away, since the message
        // text and error level are the only signal that the identity seam was violated.
        S.errorSink.report('hosted-identity:seam-violation', seamError, { severity: 'error', bypassRateLimit: true });
      } else {
        S.errorSink.report('hosted-identity:seam-violation-gate-off', seamError, { bypassRateLimit: true });
      }
    }
    // one-shot, idempotent
    // re-stamp of any ctm_sessions/startup_tasks row whose owner id is lineage-linked to the
    // identity just primed above. Belt-and-suspenders alongside isSameOwnerLineage's read-time
    // acceptance (which already protects these rows regardless) — collapses the historical
    // ping-pong onto one canonical id so a future direct read of current_owner_instance_id sees
    // the truth. Kill switch: CTM_OWNER_LINEAGE_RESTAMP=0.
    S.dbModule.restampOwnerLineage?.();
  });
} catch (e) {
  // Kept (console count in this file is unchanged) and now PAIRED with a structured report:
  // a prime that fails here leaves a minted id in the identity file that no instance_lineage edge
  // connects to the predecessor's, so this boot's sessions become unrestorable. That is a loss, not
  // a log line — it must never be silent.
  console.error('[hosted-identity] startup prime error:', e.message);
  S.errorSink.report('hosted-identity:prime-failed', e, { severity: 'error', bypassRateLimit: true });
}
// Domain-split stand-up, default-ON (kill switch CTM_DB_DOMAIN_SPLIT=0). Best-effort, never fatal:
// stand-up of the two NEW sibling domain files/workers (core.db, telemetry.db) — see
// lib/domain-split-boot.js for exactly what runs and why it is safe (schema stand-up only; no
// production data migration here; firehose/task-manager.db untouched).
// the stand-up above used to be pure fire-and-forget while db-worker creation
// (_getCtmDbWorkerClient below) could race it. The gate makes worker creation
// wait for this promise to settle (success or failure — see
// lib/domain-split-boot-gate.js); it does NOT change the non-fatal
// log→continue failure posture of the stand-up itself.
S._domainSplitBootGate = require('../../lib/domain-split-boot-gate').createDomainSplitBootGate({
  enabled: S._domainSplitEnabled(),
  bootDomainSplitInfra: () => require('../../lib/domain-split-boot').bootDomainSplitInfra(S.dbModule.getDbPath(), { logger: console }),
  logger: console,
});
pdbOwner.scheduleLegacyRowStoreUpgrade();
S.runtimeWorkRegistry = S.createRuntimeWorkRegistry({
  db: S.dbModule,
  logger: console,
  // off-main sibling of db.listRuntimeTasks, used by hydrateSessionAsync
  // (called from the WS-message prewarm site below) so the sync .all() never has to run
  // inside the WS request zone. Falls back to the sync path internally on any rejection.
  readRuntimeTasks: (sessionId, opts) => runCtm._runReadPoolOp('readRuntimeTasks', {
      dbPath: S.dbModule.getDbPath(),
      sessionId,
      includeCompletedSince: opts?.includeCompletedSince || 0,
      limit: opts?.limit || 80,
    }, {
      requestClass: 'interactive',
      timeoutMs: 1500,
      telemetryReason: 'runtime-work-hydrate',
    }).then((result) => (Array.isArray(result?.rows) ? result.rows : [])),
});
S.sessionRuntime = S.createSessionRuntimeComposition({
  getSession: sessionId => S.sessions.get(sessionId),
  recordDiagnostic: wsOutbound.recordSessionDiagnostic,
});
S.sessionAttachmentAuthority = S.sessionRuntime.attachment;
S.sessionGeometryAuthority = S.sessionRuntime.geometry;
S.sessionGeometry = S.createSessionGeometryAuthorityAdapter({
  authority: S.sessionGeometryAuthority,
});
S.sessionBaselineAuthority = S.sessionRuntime.baseline;
S.sessionPaint = S.sessionRuntime.paintAdapter;
S.sessionInputAuthority = S.sessionRuntime.input;
S.runtimeGoalInputKeyring = require('../../lib/runtime-goal-input-keyring').runtimeGoalInputKeyringFromEnv(process.env);
S.runtimeGoalStore = S.createServerRuntimeGoalStore({
  dbModule: S.dbModule,
  inputKeyring: S.runtimeGoalInputKeyring,
});
S.managedBrowserDataDir = path.dirname(S.dbModule.getDbPath());
S.managedBrowserRegistry = new S.BrowserSessionRegistry({
  filePath: path.join(S.managedBrowserDataDir, 'managed-browser', 'registry.v1.json'),
  dataDir: S.managedBrowserDataDir,
  keyring: S.runtimeGoalInputKeyring,
});
S.managedBrowserProfileMigration = new S.ManagedBrowserProfileMigration({
  dataDir: S.managedBrowserDataDir,
  registry: S.managedBrowserRegistry,
  logger: console,
});
S.managedBrowserLifecycleTelemetry = S.createPrivacySafeLifecycleTelemetry({
  onEvent: (event) => console.log(`[managed-browser-lifecycle] ${JSON.stringify(event)}`),
  onMetric: (metric) => console.log(`[managed-browser-metric] ${JSON.stringify(metric)}`),
});
S.runtimeExternalCapabilities = S.loadConfiguredRuntimeExternalCapabilities({ env: process.env });
S.managedBrowserBroker = new S.BrowserSessionBroker({
  registry: S.managedBrowserRegistry,
  adapter: new S.BrowserUseAdapter({
    // Production is visible by default. Headless is an explicit dev/test injection.
    headless: process.env.CTM_MANAGED_BROWSER_HEADLESS === '1',
    externalAttachmentResolver: S.runtimeExternalCapabilities.externalAttachmentResolver,
  }),
  dataDir: S.managedBrowserDataDir,
  uploadRoots: [path.join(S.managedBrowserDataDir, 'uploads')],
  approvalValidator: S.createConsequentialApprovalValidator({ store: S.runtimeGoalStore }),
  profileMigration: S.managedBrowserProfileMigration,
  telemetry: S.managedBrowserLifecycleTelemetry,
  interactionStore: S.runtimeGoalStore,
});
S.browserHostApi = S.createBrowserHostApi({ broker: S.managedBrowserBroker, interactionStore: S.runtimeGoalStore,
  token: S.RUNTIME_GOAL_API_TOKEN });
S.externalConnectorHostApi = S.createExternalConnectorHostApi({ connectors: S.runtimeExternalCapabilities.connectors,
  token: S.RUNTIME_GOAL_API_TOKEN });
{ const __split_t = require('@memda/shared/external-auth-resolver'); S.ExternalAuthResolver = __split_t.ExternalAuthResolver; }
S.runtimeExternalAuthResolver = new S.ExternalAuthResolver({
  connectors: S.runtimeExternalCapabilities.connectors,
  telemetry: S.managedBrowserLifecycleTelemetry,
  uploadReader: async (uploadId) => {
    const clean = String(uploadId || '');
    if (!/^[a-zA-Z0-9._-]{1,256}$/.test(clean)) throw Object.assign(new Error('manual upload is invalid'), { code: 'EXTERNAL_AUTH_FALLBACK_INVALID' });
    const uploadRoot = path.join(S.managedBrowserDataDir, 'uploads');
    let staged;
    try {
      staged = await S.stageUploadFiles({ paths: [path.join(uploadRoot, clean)], roots: [uploadRoot],
        stageDir: path.join(S.managedBrowserDataDir, 'manual-upload-stage'), maxFiles: 1, maxBytes: 2 * 1024 * 1024 });
      const bytes = await S.readBoundedFile(staged.paths[0], 2 * 1024 * 1024);
      return { content: bytes.toString('utf8'), revision: crypto.createHash('sha256').update(bytes).digest('hex') };
    } catch (error) {
      if (error?.code === 'EXTERNAL_AUTH_FALLBACK_INVALID') throw error;
      throw Object.assign(new Error('manual upload is invalid'), { code: 'EXTERNAL_AUTH_FALLBACK_INVALID' });
    } finally { if (staged) await staged.cleanup(); }
  },
});
S.resolveRuntimeInteractionAction = S.createRuntimeInteractionActionResolver({
  browserBroker: S.managedBrowserBroker,
  externalAuthResolver: S.runtimeExternalAuthResolver,
});
S.runtimeGoalContinuationDispatcher = S.createRuntimeGoalContinuationDispatcher({
  registry: S.runtimeWorkRegistry,
  // requestMemdaData is backed by lib/memda-client: fixed 127.0.0.1 + configured
  // Memda port, with the supervisor bearer token. It cannot be redirected by a goal.
  requestMemdaData: getMemda.requestMemdaData,
  resolveContext: (context) => S.resolveStartupTaskContext(S.dbModule, context),
});

S.runtimeGoalApi = S.createRuntimeGoalApi({
  store: S.runtimeGoalStore,
  token: S.RUNTIME_GOAL_API_TOKEN,
  telemetry: S.managedBrowserLifecycleTelemetry,
  resolveInteractionAction: S.resolveRuntimeInteractionAction,
  enqueueContinuation: S.runtimeGoalContinuationDispatcher.dispatch,
  onInteractionTerminal: (interaction, reason) => S.managedBrowserBroker.cleanupInteraction(interaction, { reason }),
  onGoalChanged: async ({ sessionId, goalId, goal, action }) => {
    await pdbOwner._refreshRuntimeGoalProjectionForSession(sessionId, {
      goalId,
      broadcast: true,
      reason: `goal-${action || 'changed'}`,
    });
    if (goal?.status === 'cancelled') {
      await S.managedBrowserBroker.cleanupOwned(sessionId, { reason: 'cancelled' });
    }
    // every goal mutation funnels here, so close a runtime turn left open by a
    // goal another request terminalized (rationale: lib/runtime-turn-completion.js).
    try {
      S.closeTerminalGoalRuntimeTurns(S.dbModule, sessionId, goal, { logger: console });
    } catch (error) {
      S.errorSink.report('runtime-goal-terminal-turn-close', error, { sessionId, goalId });
    }
  },
});
S.runtimeInteractionExpiryTimer = S._perfTracker.namedInterval('timer:runtime-interaction-expiry', () => {
  pdbOwner.expireRuntimeInteractionsAndCleanup().catch((error) => {
    S.errorSink.report('runtime-goals:interaction-expiry-cleanup', error);
  });
}, Math.max(1_000, Number(process.env.CTM_RUNTIME_INTERACTION_EXPIRY_INTERVAL_MS) || 30_000));
S.runtimeInteractionExpiryTimer.unref?.();
setImmediate(() => require('../../lib/runtime-goal-api').sequenceRuntimeGoalStartup({
  recoverStartup: () => S.runtimeGoalApi.recoverStartup(),
  reconcileTerminal: () => pdbOwner.expireRuntimeInteractionsAndCleanup(),
}).catch((error) => {
  S.errorSink.report('runtime-goals:startup-reconciliation', error);
}));
S.mobileAuthStore.ensureMobileAuthSchema(S.dbModule.getDb());
S.mobilePushStore.ensureMobilePushSchema(S.dbModule.getDb());