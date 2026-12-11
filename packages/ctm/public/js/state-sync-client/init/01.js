(function (C) {
'use strict';
const S = C.S, P = C.parts;


  // Render server-authored positioned ANSI. Deltas require the complete committed
  // baseline tuple; mismatches request a keyframe instead of applying a stale base.

  S.terminalProjectionWriter = (typeof globalThis !== 'undefined' && globalThis.TerminalProjectionWriter)
    || (typeof S.__require === 'function' ? S.__require('./terminal-projection-writer') : null);

  // The painted-row field { epoch, top, pinned, floor, revision, breaks, below[, revisedFrom][, from, rows] } is
  // optional and NEVER a reason to reject a frame. `below` is the count of rows the app holds
  // below its screen; like the rest it is copied onto the normalised field (an absent/negative/non-integer value becomes 0) so the
  // reader store can hand it to findJoin -- this rebuild is field-by-field, so a key not named here never reaches the reader.
  // -> { painted: frozen copy | null, invalid: boolean }; a malformed field becomes null and is reported once.










  S.switchEpisodeCounter = 0;

  // A never-settled episode defers recovery FOREVER (measured live at 584s)
  // bound it to 2x the deferred machinery's own escalation window (the former
  // rescueMs+reloadMs=25000ms). `nowMs` is optional/additive: omitted keeps prior behavior.
  S.SWITCH_EPISODE_MAX_OPEN_MS = 2 * 25000;

  // Mirrors cell-diff.js's scroll-elision marker byte-for-byte (browser can't `require` that Node-only module) -- state-sync-client-scroll-elision.test.js asserts parity.
  S.DEFAULT_SCROLL_ELISION_TEXT = '... rows elided (full transcript in Conversation) ...', S.SCROLL_ELISION_MARKER = 'rows elided (full transcript in Conversation)';
  S.scrollElisionRowText = (count, text) => `\x1b[2m${String(text || S.DEFAULT_SCROLL_ELISION_TEXT)
    .replace(/\brows\b/, `${Math.max(0, Math.floor(Number(count) || 0))} rows`)}\x1b[0m`;
  S.streamScrollElisionRow = (count, bottomRow) => `\x1b[1;1H\x1b[0m\x1b[2K${S.scrollElisionRowText(count)}`
    + `\x1b[${Math.max(1, Number(bottomRow) || 1)};1H\n`;
  S._hasScrollElisionMarker = (ansi) => String(ansi || '').includes(S.SCROLL_ELISION_MARKER);

  // Content verification is REPORT-ONLY. It runs after the ack (never gates it, never
  // blocks apply) and a mismatch only sends a rate-limited diagnostic -- no NACK, no keyframe
  // request (a systematic mismatch would turn that into one keyframe per frame), no latch.
  S._contentMismatchReportedAt = 0;

  // Hand the frame's validated painted-row field to the reader (deps.onPainted; null when absent or malformed, and a
  // malformed one is reported ONCE PER SESSION through deps.onPaintedInvalid -- the latch lives here, keyed by the session
  // object, so index.html adds no session field for it). Observation only, guarded like _stage.
  S._paintedInvalidReported = new WeakSet();

  // Option B IN-PLACE restore reasons. These are boundary REFRESHES of an already-live viewport
  // (turn-quiet, output-budget resync, reflow, approval/plan-card convergence) — NOT cold seeds
  // (attach / resume / fresh-or-cached snapshot), which legitimately populate an empty viewport.
  // Exact-match in-place reasons (no sub-qualifier suffix in practice).
  S._INPLACE_RESTORE_REASONS = new Set(['keyframe', 'reflow', 'output-budget']);
  // Prefix-match families — these carry a ":<detail>" suffix in the wild (e.g.
  // 'output-quiet:ui-refresh-suppressed', 'turn-finished-idle:idle', 'status-bus:idle').
  S._INPLACE_RESTORE_PREFIXES = [
    'output-quiet', 'turn-settle', 'turn-finished-idle', 'plan-card-converge',
    'status-bus:', 'approval-transition',
  ];

  // ── frame.surface.mouse: the browser's copy of the wire vocabulary ──────────────────────────
  // The server mints this vocabulary in
  // lib/state-sync/surface-mouse.js; the browser cannot require() anything under lib/, so this is a
  // necessary COPY. tests/surface-mouse-vocabulary-parity.test.js requires BOTH modules and asserts
  // the declarations are deep-equal — that test is the only thing keeping the two from drifting, and
  // drift is SILENT: a tracking or encoding value the client has never heard of makes
  // surfaceMouseOfFrame return null, which is "no frame signal", so terminalMouseState falls
  // through to the tui-mode fast path — and that path cannot see an adopted PTY's
  // modes at all and only distinguishes SGR from X10. So the failure is not a clean refusal: it is
  // a silent DEMOTION to a weaker source, correct on a fresh session and wrong on a resumed or
  // adopted one. Add a value here whenever you add one there.
  S.MOUSE_TRACKING_VALUES = Object.freeze(['none', 'x10', 'vt200', 'drag', 'any']);
  S.MOUSE_ENCODING_VALUES = Object.freeze(['x10', 'utf8', 'sgr', 'urxvt', 'sgr-pixels']);
  // xterm's own encoder names (`CoreMouseEncoding`), spoken by the two FALLBACK sources
  // tui-mode's `mouseEnc` hint and the browser xterm's `coreMouseService.activeEncoding`.
  S.XTERM_ENCODING_TO_WIRE = Object.freeze({
    DEFAULT: 'x10', UTF8: 'utf8', SGR: 'sgr', URXVT: 'urxvt', SGR_PIXELS: 'sgr-pixels',
  });

  // enforcement: the output-byte sweep in tests/altscreen-wheel-input.test.js enumerates the
  // encoder's option keys from HERE, so a new option added without extending the sweep fails the
  // arrow assertion loudly instead of escaping coverage in a dimension nobody tested.
  S.ALT_SCREEN_WHEEL_OPTION_KEYS = Object.freeze([
    'direction', 'col', 'row', 'cols', 'rows', 'mouse',
  ]);

  S.FRAME_RECEIPT_DISPOSITIONS = new Set([
    'applied',
    'painted',
    'apply-timeout',
    'buffered',
    'rejected-stale-seed',
    'rejected-stale-generation',
    'rejected-stale-epoch',
    'rejected-grid',
    'rejected-desync',
    'rejected-local-restore',
    'rejected-dims',
    'rejected-transform-error',
    'rejected-apply-error',
  ]);

  S.api = { stateSyncFrameAction: P.verifyFrame.stateSyncFrameAction, commitBaseline: P.verifyFrame.commitBaseline, applyFrame: P.noteEpisode.applyFrame, handleFrame: P.noteEpisode.handleFrame, validateFrameEnvelope: P.verifyFrame.validateFrameEnvelope, authoritativeFramePayload: P.verifyFrame.authoritativeFramePayload, verifyFrameContent: P.verifyFrame.verifyFrameContent, frameContentState: P.verifyFrame.frameContentState, resetFrameApplyState: P.verifyFrame.resetFrameApplyState, beginSwitchEpisode: P.noteEpisode.beginSwitchEpisode, noteDestructiveWrite: P.noteEpisode.noteDestructiveWrite, settleSwitchEpisode: P.noteEpisode.settleSwitchEpisode, isEnabled: P.noteEpisode.isEnabled, sanitizeTerminalDraft: P.noteEpisode.sanitizeTerminalDraft, reassertDimsDecision: P.noteEpisode.reassertDimsDecision, orphanRowsToClear: P.noteEpisode.orphanRowsToClear, toleratedRowsMismatchAction: P.noteEpisode.toleratedRowsMismatchAction, growExposedRowsClear: P.noteEpisode.growExposedRowsClear, skewPlacement: P.noteEpisode.skewPlacement, reanchorRowPatch: P.noteEpisode.reanchorRowPatch, stripWrapPrefix: P.noteEpisode.stripWrapPrefix, frameRenderedProductive: P.noteEpisode.frameRenderedProductive, createPaintedReceiptCoalescer: P.noteEpisode.createPaintedReceiptCoalescer, queuePaintReceiptCandidate: P.noteEpisode.queuePaintReceiptCandidate, forcedReadyTupleActive: P.noteEpisode.forcedReadyTupleActive, frameApplyTimeoutDecision: P.noteEpisode.frameApplyTimeoutDecision, resumeSeedApplyDecision: P.altScreen.resumeSeedApplyDecision, visibleScrollbackSeedDecision: P.altScreen.visibleScrollbackSeedDecision, snapshotRestoreMode: P.altScreen.snapshotRestoreMode, isInPlaceRestoreReason: P.altScreen.isInPlaceRestoreReason, renderDisplayModeRank: P.altScreen.renderDisplayModeRank, snapshotWouldDowngradeDisplay: P.altScreen.snapshotWouldDowngradeDisplay, MOUSE_TRACKING_VALUES: S.MOUSE_TRACKING_VALUES, MOUSE_ENCODING_VALUES: S.MOUSE_ENCODING_VALUES, XTERM_ENCODING_TO_WIRE: S.XTERM_ENCODING_TO_WIRE, surfaceMouseOfFrame: P.altScreen.surfaceMouseOfFrame, terminalMouseState: P.altScreen.terminalMouseState, ALT_SCREEN_WHEEL_OPTION_KEYS: S.ALT_SCREEN_WHEEL_OPTION_KEYS, altScreenWheelReport: P.altScreen.altScreenWheelReport, altScreenClickReports: P.altScreen.altScreenClickReports, wheelDeadZoneSnapshotRequest: P.altScreen.wheelDeadZoneSnapshotRequest, terminalWheelRoute: P.altScreen.terminalWheelRoute, coldSeedSatisfied: P.altScreen.coldSeedSatisfied, hotTerminalReuseDecision: P.altScreen.hotTerminalReuseDecision, payloadEntersAltScreen: P.altScreen.payloadEntersAltScreen, frameLivenessWatchdogDecision: P.altScreen.frameLivenessWatchdogDecision, frameReceiptDisposition: P.altScreen.frameReceiptDisposition, createReceiptLimiter: P.altScreen.createReceiptLimiter, frameGateV2Decision: P.altScreen.frameGateV2Decision, dimsReassertV2Decision: P.altScreen.dimsReassertV2Decision, authoritativeRecoveryGridDecision: P.altScreen.authoritativeRecoveryGridDecision, terminalGridOverflowDecision: P.altScreen.terminalGridOverflowDecision, reconcileDampingDecision: P.altScreen.reconcileDampingDecision, reconcileCompletionDecision: P.altScreen.reconcileCompletionDecision, wakeStageDecision: P.altScreen.wakeStageDecision, noteDestructiveRestore: P.altScreen.noteDestructiveRestore, scrollElisionRowText: S.scrollElisionRowText, streamScrollElisionRow: S.streamScrollElisionRow, SCROLL_ELISION_MARKER: S.SCROLL_ELISION_MARKER };
  S.api.switchEpisodeRecoveryDecision = P.noteEpisode.switchEpisodeRecoveryDecision;
  // The whole-surface convergence client surface: the digest compare, the quiet-window scheduler
  // (with its two constants, so a test pins the real values).
  S.api.verifySurfaceDigest = P.verifyFrame.verifySurfaceDigest;
  S.api.surfaceMismatchRowsText = P.verifyFrame.surfaceMismatchRowsText;
  S.api._scheduleSurfaceConverge = P.noteEpisode._scheduleSurfaceConverge;
  S.api.SURFACE_CONVERGE_QUIET_MS = P.noteEpisode.SURFACE_CONVERGE_QUIET_MS;
  S.api.SURFACE_CONVERGE_MIN_INTERVAL_MS = P.noteEpisode.SURFACE_CONVERGE_MIN_INTERVAL_MS;
  S.api.noteEpisodeEpoch = P.noteEpisode.noteEpisodeEpoch;
  S.api.noteEpisodePlan = P.noteEpisode.noteEpisodePlan;
  S.api.noteEpisodePayloadBytes = P.noteEpisode.noteEpisodePayloadBytes;
  S.api.noteEpisodeDiscardedBytes = P.noteEpisode.noteEpisodeDiscardedBytes;
  S.api.noteEpisodeRepaint = P.noteEpisode.noteEpisodeRepaint;
  S.api.noteEpisodeTtp = P.noteEpisode.noteEpisodeTtp;
  S.api.noteEpisodeHotPath = P.noteEpisode.noteEpisodeHotPath;
  S.api.buildSwitchEpisodeSummary = P.noteEpisode.buildSwitchEpisodeSummary;
  if (typeof window !== 'undefined') window.StateSyncClient = S.api;
  if (typeof S.__module !== 'undefined' && S.__module.exports) S.__module.exports = S.api;
})(globalThis.__StateSyncClientCore);
