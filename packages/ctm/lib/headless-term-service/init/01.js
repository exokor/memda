const S = require('../state');
const functions1 = require('../parts/01-functions');
const functions2 = require('../parts/02-functions');
const functions4 = require('../parts/04-functions');
{ const __split_t = require('../../state-sync/drop-throttle'); S.createFirstOccurrenceTracker = __split_t.createFirstOccurrenceTracker; }
const HEADLESS_VIEWPORT_CONTRACT_VERSION = 2;
const STATE_SYNC_INFLIGHT_SWEEP_MS = 100;
const STATE_SYNC_STALL_LIST_MS = 1000;
const STATE_SYNC_STALL_WARN_THROTTLE_MS = 60000;
// a delivery must have been silent at least this long before the 1 s tick reports it --
// long enough that a normal between-frames gap on an idle session is not mistaken for a stall.
const STATE_SYNC_SILENT_MIN_MS = 1000;
const STATE_SYNC_SYNC_HOLD_RETRY_MS = 16;

// --- Headless Terminal Worker Thread ---
// Maintains a @xterm/headless Terminal instance per session (no renderer cost).
// Replaces vterm-worker.js: full xterm.js parser is more accurate for ANSI
// parsing than the custom VTermScreen, and the serialize addon enables instant
// terminal state snapshots for tab-switch restore.
//
// Message protocol:
//   Main → Worker:
//     { type: 'create', sessionId, cols, rows }
//     { type: 'feed', sessionId, data, requestId? }
//     { type: 'resize', sessionId, cols, rows }
//     { type: 'serialize', sessionId, requestId, scrollback? }
//     { type: 'fingerprint', sessionId, requestId, cols, rows }
//     { type: 'destroy', sessionId }
// { type: 'flush-tail', sessionId, requestId } -- archive the mirror's
//       resident scrollback (normal-buffer rows [1, baseY], through the viewport top)
//       immediately before mirror death, so the viewport-only snapshot serialized right
//       after it starts exactly at the archive's newest row (THE SEAM CONTRACT,
//       lib/terminal-archive-topup.js). Legal ONLY on a death path, and only paired
//       with that snapshot (park / shutdown quiesce in server.js); see
//       lib/scrollback-archive-capture.js's flushTail() for the latch that disables
//       further capture on this entry if anything writes/trims after this runs.
//     { type: 'reset', sessionId }
//     { type: 'recheck', sessionId, requestId }
//     { type: 'getText', sessionId, requestId }
//     { type: 'getTextFull', sessionId, requestId }
//     { type: 'getViewportText', sessionId, requestId }
//     { type: 'getRows', sessionId, requestId }
//     { type: 'getScreen', sessionId, requestId }
//     { type: 'composer-probe', sessionId, requestId, agentType }
//
//   Worker → Main:
//     { type: 'feed-result', sessionId, requestId, hasApproval, text?, rawDetected?, rawText?, debugLines }
//     { type: 'serialized', sessionId, requestId, data, cols, rows, fp }
//     { type: 'fingerprinted', sessionId, requestId, fp, cols, rows, scrollbackLen }
//     { type: 'text', sessionId, requestId, text }
//     { type: 'textFull', sessionId, requestId, text }
//     { type: 'rows', sessionId, requestId, rows: [{ text, wrapped }] }
//     { type: 'screen', sessionId, requestId, screen: null | viewport snapshot }
//     { type: 'composer-probe-result', sessionId, requestId, known, composerActive, composerTokens, bufferTokens }

{ const __split_t = require('@xterm/headless'); S.Terminal = __split_t.Terminal; } require('../../../public/js/xterm-ctm-patches').installResizeInvariantPatch(S.Terminal);
{ const __split_t = require('@xterm/addon-serialize'); S.SerializeAddon = __split_t.SerializeAddon; }
{ const __split_t = require('../../terminal-fingerprint'); S.fingerprintRows = __split_t.fingerprintRows; S.EMPTY_FINGERPRINT = __split_t.EMPTY_FINGERPRINT; }
{ const __split_t = require('../../headless-visible-rows'); S.getVisibleRows = __split_t.getVisibleRows; }
{ const __split_t = require('../parts/screen-read'); S.readScreen = __split_t.readScreen; } // the styled viewport read behind the 'getScreen' op

{ const __split_t = require('../../../workers/approval-patterns'); S.detectApproval = __split_t.detectApproval; S.detectApprovalWithProvider = __split_t.detectApprovalWithProvider; }
{ const __split_t = require('../../wait-state'); S.evaluateWaitState = __split_t.evaluateWaitState; }
{ const __split_t = require('../../../workers/approval-widget-validator'); S.validateWidget = __split_t.validateWidget; }
{ const __split_t = require('../../terminal-snapshot-options'); S.MAX_SNAPSHOT_SCROLLBACK_ROWS = __split_t.MAX_SNAPSHOT_SCROLLBACK_ROWS; S.MIRROR_FOREGROUND_ROWS = __split_t.MIRROR_FOREGROUND_ROWS; S.MIRROR_BACKGROUND_ROWS = __split_t.MIRROR_BACKGROUND_ROWS; S.MIRROR_TRIM_STEP_ROWS = __split_t.MIRROR_TRIM_STEP_ROWS; S.MIRROR_TRIM_MAX_ROWS_PER_SWEEP = __split_t.MIRROR_TRIM_MAX_ROWS_PER_SWEEP; S.MIRROR_RIGHTSIZE_ENABLED = __split_t.MIRROR_RIGHTSIZE_ENABLED; S.normalizeSnapshotScrollbackRows = __split_t.normalizeSnapshotScrollbackRows; }
{ const __split_t = require('../../state-sync/frame-emitter'); S.createFrameEmitter = __split_t.createFrameEmitter; } // EMPTY_GRID/computeAnsiPatch moved into terminal-bootstrap.js's keyframeBootstrapAnsi (one diff core, one empty grid)
 // getViewportText wire-contract version
{ const __split_t = require('../../state-sync/frame-rate'); S._stateSyncNoteOutput = __split_t.noteOutput; S._stateSyncIsFlooding = __split_t.isFlooding; S._stateSyncSettleDelay = __split_t.settleDelay; }
{ const __split_t = require('../../state-sync/row-serializer'); S.serializeRow = __split_t.serializeRow; S.serializeRowState = __split_t.serializeRowState; S.wrapRowAnsi = __split_t.wrapRowAnsi; S.ROW_DIGEST_ALGORITHM = __split_t.ROW_DIGEST_ALGORITHM; }
{ const __split_t = require('../../painted-row-recorder'); S.createPaintedRowRecorder = __split_t.createPaintedRowRecorder; S._observePaintedRows = __split_t.observeMirror; S._paintedStatus = __split_t.paintedStatus; }
S.paintedStore = require('../../painted-row-store'); S.PAINTED_TRACE_MAX = Math.max(0, Math.floor(Number(require('../../env-flags').intFlag('CTM_PAINTED_TRACE_MAX', 0)))); // how many painted-row samples keep a trace for GET .../painted-rows?trace=1; 0 = off (the default)
{ const __split_t = require('../../scrollback-archive-store'); S.createScrollbackArchive = __split_t.createScrollbackArchive; }
{ const __split_t = require('../../scrollback-archive-capture'); S.attachCapture = __split_t.attachCapture; S.assertTrimHookReachable = __split_t.assertTrimHookReachable; } { const __split_t = require('../../mirror-seam-proof'); S._mirrorStatusSeamProof = __split_t.mirrorSeamProof; } { const __split_t = require('../../mirror-alt-enter-observer'); S.attachAltEnterObserver = __split_t.attachAltEnterObserver; } { const __split_t = require('../../mirror-mode-probe'); S.mirrorModesOfTerm = __split_t.mirrorModesOfTerm; S.attachMirrorModeProbe = __split_t.attachMirrorModeProbe; } { const __split_t = require('../../seed-push-out'); S.applySeedPushOut = __split_t.applySeedPushOut; }
S._mirrorRawTrim = require('../../state-sync/mirror-raw-trim-tracker');
// the mirror's own parsed
// mouse mode is read at grid-extraction time, in the same try/catch shape as
// _stateSyncSynchronizedOutputOpen below. The rule lives in one module so the emitter, the
// validator and the flip diagnostic all speak one vocabulary.
{ const __split_t = require('../../state-sync/surface-mouse'); S.mouseTrackingOfTerm = __split_t.mouseTrackingOfTerm; S.mouseEncodingOfTerm = __split_t.mouseEncodingOfTerm; }
{ const __split_t = require('../../coalesce-sync-frames'); S.coalesceSyncFrames = __split_t.coalesceSyncFrames; S._stateSyncDataHasSynchronizedOutput = __split_t.hasSynchronizedOutput; S._stateSyncDataClearsScrollback = __split_t.clearsScrollback; }
{ const __split_t = require('../../terminal-image-transport'); S.providerPromptMarker = __split_t.providerPromptMarker; }
S._typingWorkerStages = require('../../typing-worker-stages');
{ const __split_t = require('../../image-composer-scan'); S.composerSnapshotFromTerm = __split_t.composerSnapshotFromTerm; S.boundedBufferTokens = __split_t.boundedBufferTokens; }
{ const __split_t = require('../../error-sink'); S.createErrorSink = __split_t.createErrorSink; }
{ const __split_t = require('../../state-sync/pending-client-registry'); S.createPendingClientRegistry = __split_t.createPendingClientRegistry; }
{ const __split_t = require('../../approval-trailing-recheck'); S.createApprovalTrailingRecheck = __split_t.createApprovalTrailingRecheck; }
{ const __split_t = require('../../terminal-bootstrap'); S.composeTerminalBootstrapResult = __split_t.composeTerminalBootstrapResult; S.truncateBootstrapAnsi = __split_t.truncateBootstrapAnsi; S.keyframeBootstrapAnsi = __split_t.keyframeBootstrapAnsi; }
{ const __split_t = require('../../headless-inflight-ops'); S.createInFlightOps = __split_t.createInFlightOps; } // per-session in-flight op table

S.postMessage = () => {};
S.errorSink = S.createErrorSink({ name: 'worker:headless-terminal' });

// op-stamp buffer --
// a shared BigInt64Array a watchdog worker reads to see which op the main thread
// is running, stamped immediately before the op and cleared right after. null
// (the default -- every caller except the session-host pool process) means this
// is a complete no-op, so behaviour is unchanged everywhere else.
S._opStampBuffer = null;
S._opTable = null;
// the per-session truth the single SAB slot pair above can never hold.
S._inFlightOps = S.createInFlightOps();

// Temporal thresholds. Tuned empirically: Claude Code stops
// streaming output ~50ms before showing the prompt; cursor settles within
// a few ms of the final widget draw. We require a margin.



 // at most one wait-hint per session per 150 ms

// Post-keystroke verification cooldown: if that verification fails, we disable
// auto-approval for this session for this window. Prevents a chain of
// false keystrokes from a persistent false positive.
S.VERIFY_FAIL_COOLDOWN_MS = 30 * 1000;

// Per-session headless terminal instances + state
S.terminals = new Map(); // sessionId -> { term, serialize, state }
S._cursorNormalizationDiagnosticAt = new Map();

S.pendingStateSyncClients = S.createPendingClientRegistry({
  ttlMs: 30000,
  maxSessions: 512,
  maxClientsPerSession: 32,
});
S._recentlyDestroyedSessions = new Map();



S._keyframeRequestStatusIdentity = (msg) => ({
  sessionId: String(msg.sessionId || ''),
  clientId: String(msg.clientId || ''),
  socketGeneration: Number(msg.socketGeneration || 0),
  requestToken: String(msg.requestToken || '').slice(0, 128),
});

// lossless capture of rows leaving the mirror into archive store. Lazy
// singleton (rather than instantiated at module load) so `createScrollbackArchive()`
// reads `CTM_DATA_DIR`/archive-tuning env vars at first-use time, not at require time
// -- the same convention lib/scrollback-snapshot-store.js's `_defaultDir()` already
// uses, and what lets tests point it at a temp dir via `before()` (per this repo's
// "never set process.env at module top level" rule) before the first session is
// created. `_setScrollbackArchiveForTests` lets tests inject a fully custom instance
// (e.g. one built with `now`/`flushMs` overrides) instead of the on-disk default.
S._scrollbackArchive = null;

// the durable log of painted rows (lib/painted-row-store.js), one store per host process; the hourly sweep keeps the directories of sessions this host has a terminal for.
S._getPaintedRowStore = () => S.paintedStore.sharedPaintedRowStore({ hasSession: (safeId) => [...S.terminals.keys()].some((id) => String(id).replace(/[^A-Za-z0-9._-]/g, '_') === safeId), report: (where, error, context) => S.errorSink.report(where, error, context) });
{ const __split_t = S.paintedStore; S._setPaintedRowStoreForTests = __split_t._setSharedPaintedRowStoreForTests; S.paintedRowStoreEnabled = __split_t.paintedRowStoreEnabled; }

// startup assertion: fail LOUDLY, at module load, if xterm.js's private trim
// hook has moved -- rather than silently attaching nothing to every session's mirror
// and capturing nothing forever. Skipped entirely when capture is disabled
// (CTM_SCROLLBACK_ARCHIVE=0), per "no perf cost when off".
if (functions1._captureEnabled()) {
  const _trimProbeTerm = new S.Terminal({ cols: 2, rows: 2, scrollback: 1, allowProposedApi: true });
  try {
    S.assertTrimHookReachable(_trimProbeTerm);
  } finally {
    try { _trimProbeTerm.dispose(); } catch { /* expected: this is a disposable throwaway probe terminal; a dispose failure has no observable effect */ }
  }
}

// --- Terminal state-sync: the worker computes cell-diff 'frame' messages from its headless mirror and is
// the ONLY render path. The legacy byte-stream opt-out (CTM_STATE_SYNC=0) has been removed. ---
// VIEWPORT-ONLY (mosh model: sync the visible screen, NOT scrollback). The cell-diff positions every
// row by absolute CUP (\x1b[r;1H), and the client xterm is only viewport-height — so any synced row past
// the viewport height clamps to the bottom row, smashing scrollback + viewport into garble and misplacing
// the composer cursor. The grid MUST equal the viewport.
// Live client scrollback accumulation is a separate concern (handled by snapshot/restore + the byte path);
// re-enabling a positive value here re-introduces the clamp garble, so default 0 and treat >0 as experimental.
S.STATE_SYNC_SCROLLBACK_ROWS = Math.max(0, Number(process.env.CTM_STATE_SYNC_SCROLLBACK_ROWS) || 0);
S.STATE_SYNC_FRAME_MIN_MS = Math.max(8, Number(process.env.CTM_STATE_SYNC_FRAME_INTERVAL_MS) || 16);
S.STATE_SYNC_FRAME_MAX_MS = Math.max(S.STATE_SYNC_FRAME_MIN_MS, Number(process.env.CTM_STATE_SYNC_FRAME_MAX_MS) || 50);
S.STATE_SYNC_SCROLL_OUT_MAX = Math.max(1, Number(process.env.CTM_STATE_SYNC_SCROLL_OUT_MAX) || 400);
// Trailing-debounce settle: emit the SETTLED frame this long after the last write goes quiet (interactive
// path). Small ⇒ a keystroke's multi-read repaint coalesces into ONE frame in ~10-16ms instead of being
// emitted half-painted then delayed to the slow ceiling. Capped by the min/max interval (see settleDelay).
S.STATE_SYNC_SETTLE_MS = Math.max(0, Number(process.env.CTM_STATE_SYNC_SETTLE_MS) || 8);
// the repaint nudge opens a bracket the painted-row
// recorder must not observe. The bracket is deterministic -- it closes at the app's own repaint -- but it
// is BOUNDED so a lost `exit` or a silent app can never stop recording: past this window the next observation
// clears the gate and proceeds. Same 500 ms the state-sync nudge safety timer uses for the same window.

S.STATE_SYNC_SYNC_SETTLE_MS = String(process.env.CTM_STATE_SYNC_SYNC_SETTLE_MS || '') === '0'
  ? 0
  : Math.max(
    S.STATE_SYNC_SETTLE_MS,
    Number(process.env.CTM_STATE_SYNC_SYNC_SETTLE_MS) || 40
  );
S.STATE_SYNC_INPUT_PRIORITY_HOLD_MS = functions1._boundedStateSyncEnvMs(
  'CTM_STATE_SYNC_INPUT_PRIORITY_HOLD_MS',
  100,
  250
);
S.STATE_SYNC_INPUT_SETTLE_MS = Math.max(
  1,
  Math.min(32, Number(process.env.CTM_STATE_SYNC_INPUT_SETTLE_MS) || 4)
);
S.STATE_SYNC_INPUT_MAX_WAIT_MS = Math.max(
  S.STATE_SYNC_INPUT_SETTLE_MS,
  Math.min(32, Number(process.env.CTM_STATE_SYNC_INPUT_MAX_WAIT_MS) || 32)
);
S.STATE_SYNC_RECENT_SCROLLBACK_CLEAR_SNAPSHOT_MS = Math.max(
  0,
  Number(process.env.CTM_STATE_SYNC_CLEAR_SNAPSHOT_MS) || 3000
);
// the server pushes the per-session viewer set (case 'set-viewing' below), keyed by
// `${clientId}:${socketGeneration}` -- the ONLY visibility input now.
S._stateSyncViewers = new Map();
S._stateSyncEmitter = S.createFrameEmitter({
  send: (id, msg) => { functions1.postTransport({ ...msg, sessionId: id }); }, // sessionId for server routing; id for the client
  // the active-client-capacity cap no longer refuses an attach -- it is a
  // diagnostic-only count on the emitter's session state now, so there is nothing left to
  // reject here. refuseKeyframe/onAckSuppressed are gone too: the emitter never refuses a
  // keyframe request and there is no suppression latch left to report.
  // attribute a refused emit to its exact gate, for whichever interactions
  // are currently pending on this session's mirror -- see lib/typing-worker-stages.js.
  // reduces the gate enum the emitter can report to in-flight-delta | in-flight-keyframe | rate.
  onRefused: (id, gate, fields) => {
    const ids = functions1._pendingTypingInteractionIds(S.terminals.get(id));
    if (!ids) return;
    functions1._noteWorkerTypingStage(id, ids, 'emit-refused', require('../../typing-refusal-fields').refusalStageFields(gate, fields)); // map the emitter's oldest* names onto the trace's inFlight* contract
  },
  // report ONE matched ack's in-flight round trip -- the host leg measured in the emitter,
  // the main leg passed through from the server's ledger lookup -- against whichever interactions
  // are still pending on this session's mirror. `inflight-acked` is an OPTIONAL trace stage, so it
  // can never move an interaction's completed boundary (lib/typing-interaction-trace.js).
  onAcked: (id, info) => {
    const ids = functions1._pendingTypingInteractionIds(S.terminals.get(id));
    if (!ids) return;
    functions1._noteWorkerTypingStage(id, ids, 'inflight-acked', {
      inFlightSeq: info.seq, hostRttMs: info.hostRttMs, mainRttMs: info.mainRttMs,
      windowFrames: info.windowFrames,
    });
  },
  // surface the no-audience stand-down latch in ctm.log the same way the W5c
  // ack-stall warning below does (console.warn from this worker is captured like any other log line).
  log: (event, data) => {
    try {
      console.warn(`[state-sync] ${event} session=${String(data && data.sessionId || '').slice(0, 8)} lastAckAgeMs=${Number(data && data.lastAckAgeMs || 0)}`);
    } catch { /* expected: this is a diagnostic-only console line; a formatting/write failure here must never affect the stand-down latch it is reporting on */ }
  },
  // the production sink for the
  // per-minute `window-full` refusal rollup (lib/state-sync/frame-rate.js) -- ONE line per closed
  // minute row, relayed vs local, so has its own go/stop evidence. `isRelayedDelivery` is
  // deliberately NOT passed: this worker keeps no per-viewer relay truth, so the rollup classifies
  // each delivery from its own measured srtt (`_deliveryIsRelayed`).
  onWindowRefusalRollup: (row) => {
    try {
      console.warn(`[state-sync] window-full minute=${new Date(Number(row.minuteStart)).toISOString()} relayed=${row.relayed ? 1 : 0} refusals=${Number(row.windowFullRefusals) || 0}`);
    } catch { /* expected: a report-only diagnostic line must never affect the emitter that produced it */ }
  },
  extractGrid: (id) => functions2.extractGrid(id, { scrollbackRows: S.STATE_SYNC_SCROLLBACK_ROWS }),
  getOutputProvenance: (id) => {
    const state = S.terminals.get(id)?.state;
    return {
      liveOutputSeq: Math.max(0, Number(state?.liveOutputSeq || 0) || 0),
      outputEpoch: String(state?.outputEpoch || ''),
    };
  },
  // the emitter's
  // per-DELIVERY viewing test. `_stateSyncViewers` is the ONE viewer set the server pushes (case
  // 'set-viewing'), keyed by functions1._stateSyncViewerKey -- `${clientId}:${socketGeneration}` --
  // which is NOT the emitter's own deliveryKey (JSON.stringify([clientId, gen])), so this hands over
  // the two raw fields and lets the key helper own the shape. A delivery attached by a socket that
  // never declared `view` is therefore not viewing, which is the intended reading of (the server
  // populates this set from lib/ws/lifecycle.js's per-socket `viewing` truth, ws.clientId /
  // ws.socketGeneration -- the same pair _notifyStateSyncClientAttached stamps on the delivery).
  isDeliveryViewing: (id, clientId, socketGeneration) =>
    !!S._stateSyncViewers.get(id)?.has(functions1._stateSyncViewerKey(clientId, socketGeneration)),
  // Scroll-out reconciliation, in mirror-lifetime-ABSOLUTE rows (fix6): see
  // lib/state-sync/mirror-raw-trim-tracker.js's extractScrolledOutRowsAbs.
  extractScrolledOutRows: (id, startAbs, count) =>
    S._mirrorRawTrim.extractScrolledOutRowsAbs(S.terminals.get(id), startAbs, count, S.serializeRow),
  // the rows of the painted-row recorder a viewer's acknowledged grid lacks (lib/state-sync/painted-frame-field.js).
  readPainted: (id, epoch, from, count) => S.terminals.get(id)?.painted?.read(epoch, from, count) || { rows: [] },
  // the lowest index revised since revision `seq` (null: none), for a delta whose acked grid is one revision behind.
  paintedRevisedSince: (id, seq) => S.terminals.get(id)?.painted?.revisedSince(seq) ?? null,
  now: Date.now,
  clientLedgerV2Enabled: true,
  frameOpts: {
    minIntervalMs: S.STATE_SYNC_FRAME_MIN_MS,
    maxIntervalMs: S.STATE_SYNC_FRAME_MAX_MS,
    scrollOutMax: S.STATE_SYNC_SCROLL_OUT_MAX,
  },
});
S._stateSyncFlushTimers = new Map(); // sessionId -> trailing-flush timer
S._stateSyncClock = { now: () => Date.now(), setTimer: setTimeout, clearTimer: clearTimeout }; // seam: sync-gate clock + flush timers; bindHeadlessTerminalService({ now, setTimer, clearTimer }) swaps them
S._stateSyncFlood = new Map();       // sessionId -> output-rate flood state
S._stateSyncPendingClearScrollback = new Set(); // sessionIds whose next frame must include ESC[3J

// Lost-ack watchdog: the emitter's diff base only advances on a client ACK, so a frame whose ACK never
// reaches the worker would pin the session in-flight forever and freeze its terminal. Periodically sweep
// for frames stuck in flight past STATE_SYNC_INFLIGHT_STALL_MS and force a fresh keyframe (full repaint).
// the stall
// is now PER DELIVERY — each delivery's own measured ack RTT sizes its own watchdog (`stallMsFor`,
// RFC 6298 SRTT/RTTVAR). This constant is now the CEILING (unchanged value, unchanged env
// override), and the floor is the private-low-RTT-path bound below (mosh MIN_RTO intuition).
S.STATE_SYNC_INFLIGHT_STALL_MS = Math.max(
  S.STATE_SYNC_FRAME_MAX_MS * 4,
  Number(process.env.CTM_STATE_SYNC_INFLIGHT_STALL_MS) || 3000,
);
S.STATE_SYNC_INFLIGHT_STALL_FLOOR_MS = Math.max(50, Number(require('../../env-flags').intFlag('CTM_STATE_SYNC_INFLIGHT_STALL_FLOOR_MS', 250)));
// The recovery sweep runs every 100 ms (was max(250, stall/3) = 1000 ms), so an adaptive stall at the
// 250 ms floor still recovers within 350 ms of the send instead of 3–4 s.

// W5c: a session whose client ack stream is dead gets NO benefit from sweepStalledInFlight's
// per-frame recovery (it keeps re-arming inFlightAt every sweep, forever masking the stall) — the
// browser mirror can freeze for minutes with zero console output (a production incident).
// Query listStalledSessions on its own (unchanged) 1000 ms cadence and surface a throttled warning.

S._stalledSessionWarnings = functions1.createStallWarningRegistry();


// every lost-ack recovery the sweep performs is reported to main, throttled per session per 30 s
// with the count accumulated in the window (the first recovery reports immediately, mirroring
// lib/remote-machine-link.js's _noteUndelivered). Diagnostics only — the recovery itself has
// already happened when this runs.

S._inflightRecovered = new Map();

if (S._stateSyncEmitter) {
  // the recovery sweep runs on its own 100 ms cadence so a per-delivery stall at
  // the 250 ms floor is noticed within one sweep of elapsing (recovered ≤ 350 ms after send), not on
  // the old 1000 ms tick. `stallMs` is the ceiling; `floorMs` bounds a fast delivery from below.
  const _recoverySweep = setInterval(() => {
    try {
      S._stateSyncEmitter.sweepStalledInFlight(Date.now(), {
        stallMs: S.STATE_SYNC_INFLIGHT_STALL_MS,
        floorMs: S.STATE_SYNC_INFLIGHT_STALL_FLOOR_MS,
        hasViewers: (id) => functions2._mirrorVisibility(id) === 'visible',
        onRecovered: (id, info) => functions1._noteInflightRecovered(id, info),
      });
    } catch {}
  }, STATE_SYNC_INFLIGHT_SWEEP_MS);
  if (typeof _recoverySweep.unref === 'function') _recoverySweep.unref();

  // W5c: listStalledSessions keeps its own (unchanged) 1000 ms cadence and 3×-ceiling warning
  // semantics. A dead ack stream gets no benefit from the recovery sweep above (it keeps re-arming
  // inFlightAt every sweep, forever masking the stall) — this is the separate, louder signal.
  const _stalledList = setInterval(() => {
    try {
      const stalls = S._stateSyncEmitter.listStalledSessions(Date.now(), { stallMs: S.STATE_SYNC_INFLIGHT_STALL_MS });
      const now = Date.now();
      const activeWarningKeys = new Set();
      for (const stall of stalls) {
        const warningIdentity = {
          sessionId: stall.sessionId,
          clientId: stall.clientId || '',
          socketGeneration: Number(stall.socketGeneration || 0),
        };
        const warningKey = S._stalledSessionWarnings.key(warningIdentity);
        activeWarningKeys.add(warningKey);
        const lastWarnAt = S._stalledSessionWarnings.get(warningIdentity)?.lastWarnAt || 0;
        if (now - lastWarnAt < STATE_SYNC_STALL_WARN_THROTTLE_MS) continue;
        if (!S._stalledSessionWarnings.note(warningIdentity, now).accepted) continue;
        let mirrorRows = 0;
        let mirrorCols = 0;
        try {
          const grid = functions2.extractGrid(stall.sessionId, { scrollbackRows: S.STATE_SYNC_SCROLLBACK_ROWS });
          mirrorRows = Number(grid && grid.rows) || 0;
          mirrorCols = Number(grid && grid.cols) || 0;
        } catch {}
        // listStalledSessions' row is reduced -- no nack/suppression/client-fault evidence is stamped by the emitter
        // any more. Report exactly what it still provides plus the mirror dims this call site
        // adds itself.
        console.warn(`[state-sync] ack stall session=${String(stall.sessionId).slice(0, 8)} client=${String(stall.clientId || '').slice(0, 12)} socketGen=${Number(stall.socketGeneration || 0)} inFlightSeq=${stall.inFlightSeq} inFlightKind=${stall.inFlightKind || ''} ackedSeq=${stall.ackedSeq} lastAckAgeMs=${stall.lastAckAgeMs} lastAckClient=${String(stall.lastAckClientId || '').slice(0, 12)} sweepResends=${Number(stall.sweepResends || 0)} mirrorRows=${mirrorRows} mirrorCols=${mirrorCols}`);
        S.postMessage({
          type: 'state-sync-ack-stall',
          sessionId: stall.sessionId,
          clientId: stall.clientId || '',
          socketGeneration: Number(stall.socketGeneration || 0),
          inFlightSeq: stall.inFlightSeq,
          inFlightKind: stall.inFlightKind || '',
          ackedSeq: stall.ackedSeq,
          lastAckAgeMs: stall.lastAckAgeMs,
          lastAckClientId: stall.lastAckClientId || '',
          sweepResends: Number(stall.sweepResends || 0), ignoredAcks: Number(stall.ignoredAcks || 0), lastIgnoredAckSeq: Number(stall.lastIgnoredAckSeq || 0), supersededReleases: Number(stall.supersededReleases || 0), lastSupersededSeq: Number(stall.lastSupersededSeq || 0),
          mirrorRows,
          mirrorCols,
        });
      }
      S._stalledSessionWarnings.reconcile(activeWarningKeys);

      // the SAME 1 s tick also reports deliveries that stopped receiving
      // frames (latched reason: not-viewing | session-empty) and deliveries that went away entirely
      // (the drained `absent` ring: an explicit detach, or an attach that swept an older socket
      // generation). One post per (session, clientId, socketGeneration, reason, silentSince)
      // EPISODE -- silentSince is in the key deliberately: a second freeze
      // on the same hub link (stable clientId and generation) must record its own row, and only the
      // latch timestamp distinguishes it from the first. Nothing at all on the healthy path, so a
      // fan-out that keeps emitting writes no rows.
      //
      // Tracker keys are consumed exactly once per latch, so it is safe (and bounded) to keep them
      // forever; but a churning link would grow the map, so it is capped like every other tracker.
      S._silentDeliveryFirstSeen = S._silentDeliveryFirstSeen || S.createFirstOccurrenceTracker({ cap: 2048 });
      for (const row of S._stateSyncEmitter.listSilentDeliveries(now, { minSilentMs: STATE_SYNC_SILENT_MIN_MS })) {
        const transitionKey = `${row.sessionId}\0${row.clientId}\0${Number(row.socketGeneration || 0)}\0${row.reason}\0${Number(row.silentSince || 0)}`;
        if (!S._silentDeliveryFirstSeen.noteFirst(transitionKey)) continue;
        S.postMessage({
          type: 'state-sync-delivery-silent',
          sessionId: row.sessionId,
          clientId: row.clientId || '',
          socketGeneration: Number(row.socketGeneration || 0),
          reason: row.reason,
          source: '',
          silentSince: Number(row.silentSince || 0),
          silentMs: Number(row.silentMs || 0),
          lastSentSeq: Number(row.lastSentSeq || 0),
          lastSentAgeMs: Number(row.lastSentAgeMs || 0),
          viewing: !!row.viewing,
          latestEchoedThroughSeq: Number(row.latestEchoedThroughSeq || 0),
          // The mirror answer is PER DELIVERY, not per session. A session
          // can be in the worker's viewer set for one client and not another, so the session-level
          // `_mirrorVisibility` question was the wrong one.
          workerViewerHas: !!S._stateSyncViewers
            .get(row.sessionId)?.has(functions1._stateSyncViewerKey(row.clientId, row.socketGeneration)),
        });
      }
      for (const gone of S._stateSyncEmitter.drainAbsentDeliveries()) {
        // The delivery is already deleted by the time the tick drains it, so `viewing` is reported
        // false by construction -- the mirror no longer holds the ID, which is why it left.
        S.postMessage({
          type: 'state-sync-delivery-silent',
          sessionId: gone.sessionId,
          clientId: gone.clientId || '',
          socketGeneration: Number(gone.socketGeneration || 0),
          reason: gone.reason || 'absent',
          source: String(gone.source || ''),
          silentSince: Number(gone.at || 0),
          silentMs: Math.max(0, now - Number(gone.at || now)),
          lastSentSeq: 0,
          lastSentAgeMs: 0,
          viewing: false,
          latestEchoedThroughSeq: 0,
          // Per delivery, same as the silent path above: the swept generation's viewer key is gone
          // from the mirror by the time the ring is drained, which is why this reads false.
          workerViewerHas: !!S._stateSyncViewers
            .get(gone.sessionId)?.has(functions1._stateSyncViewerKey(gone.clientId, gone.socketGeneration)),
        });
      }
    } catch {}
  }, STATE_SYNC_STALL_LIST_MS);
  if (typeof _stalledList.unref === 'function') _stalledList.unref();
}

// Sessions mid-"repaint nudge": the server resizes the PTY+mirror to cols-1 (to force a SIGWINCH so a
// full-screen TUI repaints), then ~80ms later restores to cols and sends a clean snapshot. During that
// window the mirror is genuinely at cols-1, so any state-sync frame would ADVERTISE the transient cols-1
// dim to the client and trip its dim-reassert (the source of the live-status reassert churn). Suppress
// frame/keyframe emission for the duration; the post-nudge snapshot delivers the correct restored state.
// A safety timer auto-clears in case the 'exit' resize is lost, so a session can never freeze suppressed.
S._stateSyncNudgeSuppressed = new Set();
S._stateSyncNudgeTimers = new Map();

// DEC-2026 synchronized-output hold. A TUI wraps multi-step redraws in ?2026h…?2026l precisely so
// no terminal ever DISPLAYS the intermediate states — but sync mode only defers RENDERING, not the
// buffer, and the mirror's buffer mutates chunk-by-chunk. Sampling it mid-block ships the TUI's torn
// intermediate state (e.g. Codex's post-send redraw: transcript scrolled with the old "Working…"
// status row not yet erased) to the browser as a legitimate atomic frame — the after-send garble
// (a live session). So while the mirror sits INSIDE a sync block, HOLD frame emission and
// re-check shortly; the ?2026l chunk's own settle-emit delivers the clean state. Bounded: a stuck
// block (lost ?2026l) stops holding after STATE_SYNC_SYNC_HOLD_MAX_MS so a session can never freeze
// (mirrors the client-side stuck-sync watchdog's spirit). 0 disables the hold entirely.
S.STATE_SYNC_SYNC_HOLD_MAX_MS = Math.max(0, Number(process.env.CTM_STATE_SYNC_SYNC_HOLD_MAX_MS ?? 400));


// Throttle log spam — one line per (session, reason) per 10s.
S._gateMissLog = new Map();

S.approvalTrailingRecheck = S.createApprovalTrailingRecheck({
  getEntry: (id) => S.terminals.get(id), awaitQueue: functions1._awaitQueueBounded, getText: (entry) => functions1.getVisibleText(entry.term),
  detectApproval: S.detectApprovalWithProvider, gateApproval: functions1._gateApproval, logGateMiss: functions1._logGateMiss,
  postAlert: functions1.postTransport, reportError: (scope, error) => S.errorSink.report(scope, error), });

// Extract visible text from the terminal buffer (for approval detection).
// Reads the viewport plus a window of scrollback above it so that prompts
// taller than the viewport (e.g. a Codex prompt with a long heredoc command)
// still expose their question/reason/command lines — those scroll above
// viewportY but are still in `buffer.active` for as long as scrollback holds
// them. Without the scrollback window, only the bottom 3-5 lines of the
// option list survive and parsers like codex.parse() fail.
//
// 80 rows = ~2 viewports of headroom on a typical 30-row terminal. Wider
// than any Codex prompt observed in production while bounding the scan cost.

// Bounded window of recent scrollback rows folded into the content fingerprint so an in-place
// stranded fragment baked into history is detected (the viewport + row count stay unchanged).
// MUST match the client mirror (public/js/terminal-reconciler.js SCROLLBACK_FP_TAIL_ROWS).


// Queue for pending writes — headless xterm.js write() is async (uses microtask),
// so we need to sequence operations that depend on write completion.
S.writeQueues = new Map(); // sessionId -> Promise chain

// Bound how long a single xterm.js write can block the queue. In rare cases
// (memory pressure, specific ANSI sequences that trip an internal bug)
// `entry.term.write(data, callback)` fails to invoke the callback, which would
// otherwise permanently stall the session's write chain — and with it, all
// approval detection (both direct-feed and recheck await the queue). When
// this fires we force-advance: the terminal state may be slightly stale for
// this one chunk, but new writes unblock and detection resumes.

// Telemetry: how many times each session tripped the timeout. Surfaced to
// the main thread via 'write-stall' messages so the UI can show a degraded
// badge rather than leaving the user guessing why auto-approve is silent.
S._writeStallCounts = new Map();



S.opQueues = new Map();

S._yieldToLoop = () => new Promise((resolve) => setImmediate(resolve));

// `estBytes` below is a MODEL (bufferLength * cols * 12),
// not a measurement -- it overstates a real mirror by a
// wide margin (0.67 MB @300 rows, 1.44 MB @2000 rows at 203x47, vs. the 12-bytes/cell
// model's larger figure). Rather than silently fudge `estBytes` with a correction factor,
// carry the calibration data as a fixed, honest string so a reader of a perf-summary/memory-
// census snapshot knows exactly how far off the model runs and can apply their own correction.


S.__module.exports = {
  bindHeadlessTerminalService: functions4.bindHeadlessTerminalService,
  handleMessage: functions4.dispatchHeadlessMessage,
  HEADLESS_VIEWPORT_CONTRACT_VERSION,
  viewportFingerprint: functions1.viewportFingerprint, // exported for fingerprint unit tests (scrollback-fingerprint.test.js)
  extractGrid: functions2.extractGrid,
  extractGridFromTerm: functions2.extractGridFromTerm,
  projectDrawableCursor: functions2.projectDrawableCursor,
  hasTerminal: functions4.hasTerminal,
  getMirrorsReport: functions2.getMirrorsReport, // memory-census mirror visibility, called directly and via the 'mirrors-report' op
  getFrameEmitterSessionCount: functions2.getFrameEmitterSessionCount, // ledger gauge, count-only accessor
  trimMirrors: functions2.trimMirrors, // pressure relief, called directly and via the 'trim-mirrors' op
  MIRROR_BACKGROUND_ROWS: S.MIRROR_BACKGROUND_ROWS, // re-exported so tests/callers pin the same target the op defaults to
  // exported ONLY so the acceptance test can aim the never-shrink-a-visible-
  // mirror invariant at the single function that enforces it. trimMirrors() and
  // _applyMirrorSizeForVisibility() also filter visible sessions before they get here
  // (defence in depth), which means a matrix driven purely through them still passes with
  // this guard deleted -- so the test must call this directly or it proves nothing.
  // Production code must go through trimMirrors()/set-visibility, never this.
  _shrinkMirrorStepForTests: functions2._shrinkMirrorStep,
  getOrCreate: functions1.getOrCreate, // exported for state-sync unit tests
  _stateSyncCachedRow: functions1._stateSyncCachedRow, _stateSyncRowUnchanged: functions1._stateSyncRowUnchanged, // exported so painted-row tests build screens with the production row function
  _getPaintedRowStore: S._getPaintedRowStore, _setPaintedRowStoreForTests: S._setPaintedRowStoreForTests, // the durable painted-row log of this host process
  STATE_SYNC_SCROLLBACK_ROWS: S.STATE_SYNC_SCROLLBACK_ROWS, // exported so the regression test can pin the live window to viewport-only
  createStallWarningRegistry: functions1.createStallWarningRegistry,
  _setScrollbackArchiveForTests: functions1._setScrollbackArchiveForTests, // tests inject a temp-dir/instrumented archive
  _getScrollbackArchive: functions1._getScrollbackArchive, // tests read bounds()/flush() against the live singleton
  setOpStampBuffer: functions1.setOpStampBuffer, // wired by the session-host pool process only
  enqueueSessionOp: functions2.enqueueSessionOp, // exported for the op-stamp unit test; production code should keep going through dispatchHeadlessMessage
  _internals: { STATE_SYNC_SYNC_HOLD_MAX_MS: S.STATE_SYNC_SYNC_HOLD_MAX_MS, STATE_SYNC_SYNC_HOLD_RETRY_MS, STATE_SYNC_INPUT_MAX_WAIT_MS: S.STATE_SYNC_INPUT_MAX_WAIT_MS }, // sync-gate defaults pinned by state-sync-syncgate-scrollout.test.js
};