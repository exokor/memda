'use strict';

// A move-only shard ("Shard module
// seam"): the idle-notify cluster (checkIdleNotify + its four private helpers) moves out of
// server.js VERBATIM into this module behind the same configure(deps) seam as
// lib/api/session-attach.js and lib/terminal-attach-geometry.js, lib/memda-history-serve.js,
// lib/codex-rollout-history.js and lib/terminal-input-prepared.js. It registers
// NO route and NO socket handler: server.js keeps the five pass-through call sites (the
// _statusBindings probeIdle arrow, the _suppressionReplay factory, the session-create service
// bindings object, the sessionAttachApi bindings object and the adopted-pty flush) as
// idleNotify.checkIdleNotify(...), plus this configure() seam.
// Bodies are identical to server.js declarations except for the `_deps.` prefix on every
// identifier that used to resolve to a server.js top-level binding (rule 1), proven by
// `node tools/move-only-check.js`. No moved body contains an inline `require(...)`, so there is no
// require rebase here.
//
// The module deliberately lives at lib/idle-notify.js and NOT under lib/ws/: checkIdleNotify is
// the output-quiet idle/waiting detector, not a ws-router handler.
//
// Injected deps, per function:
//   _idlePromptDetections: IDLE_PROMPT_PATTERNS, _providerGenerationGateState, _providerIdFromCmd, _providerTurnFinishedDetection, _providerWaitingInputDetection, approvalAgent, recordSessionDiagnostic, terminalChoice
//   _unconfirmedPatternWait: (none)
//   _prioritizeIdlePromptDetections: (none)
//   _runningEvidenceHoldUntil: IDLE_NOTIFY_DELAY_MS, _providerRunningHoldMsForSession, _serverObservedTimeMs, _sessionCapture, idleNotifyState
//   checkIdleNotify: IDLE_NOTIFY_DELAY_MS, STATUS_EVIDENCE, _clearServerWaitingForInput, _composerMayClose, _deriveApprovalBannerLabel, _getHeadlessViewportRead, _isActivePtyChunk, _isStatusOnlyPtyChunk, _markBackgroundAgentsEvidence, _markServerSessionTurnClosed, _markServerSessionTurnEvidence, _markTerminalLifecycleChanged, _providerActivelyGenerating, _providerIdFromCmd, _recheckHeadlessApprovalPrompt, _recordWaitCleared, _selectionCardFpForSession, _statusBindings, _suppressCtmUiRefreshActivity, _suppressionReplay, _wordsMayUnstickWait, autoApprovalBuffers, broadcastToAll, dispatchMobileNotification, idleNotifyState, isSessionAtLivePrompt, mobileNotifications, reconcileSessionWaitState, recordSessionDiagnostic, restoreRuntime, sessionPolicy, statusRuntime, stripAnsi, telemetryReceiver
//
// Mutable module state (rule 2 / lesson 7): _sessionCapture is a server.js `let`
// reassigned once during boot (in the boot sequence), so it is injected as a GETTER -- never a
// copy. Every other dep is a by-value reference, and no moved body writes a server.js binding
// (checked with an acorn walk), so there is no get/set pair here. Calls between the five moved
// functions stay direct (no _deps.).

let _deps = null;

// The provider's own state detector.
// The idle prober is the ONE viewport reader with no approval-ownership gate, so on a hook-owned
// session it is the only path that can still see a blocking vendor dialog (a Claude
// auto-mode billing notice); the detection below is routed to reconcile, which owns the checked
// single Enter (checkIdleNotify sends a `notice` detection to reconcile like approval/choice).
// Same registry the server reads through `S.getStateDetector`.
const { getStateDetector } = require('../workers/state-detectors');
// The flag reader (lib/env-flags.js is the ONE truthiness parser) and the generic detector.
const flags = require('./env-flags');
const { detectBlockingDialog } = require('./blocking-dialog');
// The mobile
// dispatcher's deferred-push re-check RIDES this module's own check loop (no new timer), and the
// "still unseen" sentinel below lives HERE, next to the code that raises and clears the wait it names.
const mobileDispatcher = require('./mobile-notification-dispatcher');
const ownerRoute = require('./owner-route');
// the ONE owner-waiting rule (public/js/core/owner-waiting-rule.js) — the same module
// the desktop pill/sidebar, the phone tile/pill and the card renderer read, so the server's push and
// the client's counts cannot disagree about WHOSE wait this is or WHAT the owner must do. The
// lib-requires-public/js/core pattern is the established one (lib/session-list-delta.js and friends).
const ownerWaitingRule = require('../public/js/core/owner-waiting-rule.js');
// checkIdleNotify's
// output-quiet trigger routes a detection to the canonical reconcile (the ONE owner of the card,
// idempotent with the warm tick + restart) instead of the old edge-emit below. `outside_read` —
// Claude Code's named "read outside the working directories" permission menu — is a blocking widget
// whose card reconcile owns exactly like approval/choice/notice/dialog, so it is on that list too and
// is never edge-emitted here. (The list lives inline in the timer callback; the explanation is here so
// that callback stays inside its frozen own-line budget.)

function configure(deps = {}) {
  _deps = deps;
}

/**
 * the row `ownerWaitingVerdict` reads, built from the session's OWN program
 * annotation. lib/program/payload-program.js#programFieldFor is the ONE membership reader (a cached
 * 30 s map, one read per TTL window, and it never throws — `null` when there is no program db), so a
 * lane's role, its pending approval tier and its escalated question are read here exactly as the
 * sidebar reads them. A delegated worker is marked by the session's `agentRole` (the field the
 * desktop row map and worker-tree.js read). Pure after that cached read; never throws.
 */
function ownerWaitingRowFor(session, sessionId, reason, label) {
  let program = null;
  try {
    program = require('./program/payload-program').programFieldFor(sessionId, {});
  } catch {
    // HANDLE: no program db (or a closed handle) → no annotation, so the rule counts the row as the
    // owner's own work rather than losing the push.
    program = null;
  }
  return {
    id: sessionId,
    program: program && typeof program === 'object' ? program : null,
    wait: { kind: reason, label: label },
    waitingReason: reason,
    worker: String((session && session.agentRole) || '').trim() === 'worker',
  };
}

/**
 * The owner-waiting verdict for the server's waiting-input push, or null when the rule is not loaded.
 * The owner push runs ONLY for a wait the rule marks as the OWNER's work: a program TL lane's wait
 * belongs to its EM and a delegated worker's to its lead, so those never reach the owner's phone (the
 * rule's own safety net still counts an owner-tier lane approval or an escalated lane question). The
 * push body is the rule's `action`, so it says what to do instead of a bare "an agent is waiting". The
 * WS `waiting-for-input` broadcast is unchanged; only the owner push is gated.
 *
 * checkIdleNotify calls this through a `typeof` guard: tests/session-status-wait-screen.test.js slices
 * checkIdleNotify out and evals it alone, in a realm with no module-scope bindings, where the push then
 * runs exactly as it did before the rule.
 */
function ownerWaitingPushVerdict(session, sessionId, reason, label) {
  if (!ownerWaitingRule || typeof ownerWaitingRule.ownerWaitingVerdict !== 'function') return null;
  return ownerWaitingRule.ownerWaitingVerdict(ownerWaitingRowFor(session, sessionId, reason, label));
}

// The CURRENT waiting fingerprint per session: the "still unseen" sentinel the
// mobile dispatcher's deferred push re-check reads. `checkIdleNotify` stamps it when it raises a
// waiting-for-input push and clears it when that wait resolves (significant word output, or the
// active-generation clear), so an item the owner has already seen is never re-buzzed 2 min later.
// Module scope, not `_deps`: the prober raises and clears the wait, so the sentinel must exist even
// before `configure()` has run (a unit test drives the prober directly).
const currentWaiting = new Map(); // sessionId -> { fingerprint, at }

function noteWaitingFingerprint(sessionId, fingerprint, at = Date.now()) {
  if (!sessionId) return;
  currentWaiting.set(String(sessionId), { fingerprint: String(fingerprint == null ? '' : fingerprint), at });
}

function resolveWaitingFingerprint(sessionId) {
  if (sessionId) currentWaiting.delete(String(sessionId));
}

/** The fingerprint of the wait `sessionId` is currently on, or null when it holds no wait. */
function currentWaitingFingerprint(sessionId) {
  const wait = sessionId && currentWaiting.get(String(sessionId));
  return wait ? wait.fingerprint : null;
}

/** True when `sessionId` still holds a wait and (when given) it is the SAME fingerprint. */
function isWaitingFingerprintCurrent(sessionId, fingerprint) {
  const wait = sessionId && currentWaiting.get(String(sessionId));
  if (!wait) return false;
  if (fingerprint == null || fingerprint === '') return true;
  return wait.fingerprint === String(fingerprint);
}

/**
 * "still unseen" — the sentinel `mobileDispatcher.flushDeferredPushes` consults.
 *
 * The WAIT-FINGERPRINT rule applies ONLY to a push that announces a wait
 * (`category === 'waiting'`, or one that carries a waiting fingerprint). A waiting push is severity
 * `high` (mobile-notification-dispatcher.js:13-21) and is never deferred, so in practice the
 * deferred pushes are `finished`/`memda`/`test` — none of which holds a wait. Applying the wait
 * rule to them returned false and SILENTLY DROPPED the push, the exact violation this fixes.
 *
 * For every other category the honest answer is UNSEEN. There is no per-session "the owner looked at
 * this" signal at this layer: CTM keeps DELIVERED, not SEEN — `lib/session-create/worker-notices.js:37`
 * states it ("'seen' is the one it never did"), and its lead-worker seen ledger
 * (`lib/session-create/worker-notices.js:35-49`) is keyed to a lead's `memda_worker_status`/`_wait`
 * tool responses, not readable from the dispatcher/idle-notify layer. The push store has only a
 * subscription `last_seen_at` (device liveness, `lib/mobile-push-store.js:39`), not a notification
 * read/ack. So a non-waiting entry is delivered — presence may reorder or defer, never drop.
 *
 * @returns {true|'waiting-resolved'} `true` = unseen (deliver); the string = seen (skip, with reason).
 */
function _deferredPushStillUnseen(entry) {
  const notification = (entry && entry.notification) || {};
  const announcesWait = notification.category === 'waiting' || !!notification.fingerprint;
  if (!announcesWait) return true; // No seen signal exists for these — deliver
  const sessionId = notification.sessionId;
  if (!sessionId) return true;
  return isWaitingFingerprintCurrent(sessionId, notification.fingerprint) ? true : 'waiting-resolved';
}

/**
 * Ride an EXISTING tick: send every deferred push whose 2 min window has elapsed. Called both by
 * `checkIdleNotify` (the idle prober) and by the 30 s `timer:memda-work-heartbeat`
 * (server/init/08.js), so a quiet machine cannot hold a deferred push indefinitely. Never awaited
 * into a tick and never throwing.
 */
function flushDeferredPushes() {
  try {
    const pending = mobileDispatcher.flushDeferredPushes({ isUnseen: _deferredPushStillUnseen });
    if (pending && typeof pending.catch === 'function') {
      pending.catch(() => { /* expected: the dispatcher records its own flush failure; the tick must never fail on it */ });
    }
  } catch {
    /* expected: advisory-only — a presence-driven deferral never blocks or fails the idle prober */
  }
}
const _flushDeferredPushes = flushDeferredPushes; // the original name, kept for checkIdleNotify's typeof guard

/** The presence view for routing, or null when the runtime is off/unwired (then nothing reorders). */
function _presenceViewForRouting() {
  try {
    const runtime = require('./owner-presence-runtime');
    return runtime.enabled() ? runtime.view() : null;
  } catch {
    // HANDLE: presence is advisory — a runtime that is not wired yet routes nothing, never throws.
    return null;
  }
}

/**
 * The ORDER of this prober's two deliveries — the local `card` (the
 * `waiting-for-input` broadcast every attached client renders) and the owner's `push` (the phone).
 * Both ALWAYS run exactly once (presence reorders, never drops); presence only decides which is
 * first, so a phone-active owner hears the push before the desktop repaint.
 */
function _waitDeliveryOrder() {
  const presenceView = _presenceViewForRouting();
  const selfId = presenceView && presenceView.self ? presenceView.self.instanceId : '';
  const routed = ownerRoute.ownerRouteTargets({
    kind: 'notification',
    severity: 'high',
    presenceView,
    currentTargets: [
      { machine: selfId, surfaceId: null, channel: 'card' },
      { machine: selfId, surfaceId: null, channel: 'push' },
    ],
  });
  const order = [];
  for (const target of routed) {
    if ((target.channel === 'card' || target.channel === 'push') && !order.includes(target.channel)) {
      order.push(target.channel);
    }
  }
  if (!order.includes('card')) order.push('card');
  if (!order.includes('push')) order.push('push');
  return order;
}

/**
 * The generic blocking-dialog read for
 * the idle prober. The two independent signals come from the provider's own state detector (a ready
 * composer REPLACES a blocking widget, so its presence means "not a dialog") and from the reasons this
 * same pass already found (a recognised approval/choice/plan/notice is never the generic dialog); the
 * quiet window is the session's own last agent output — the same `st.lastSignificantOutput` /
 * `session.lastPtyActivity` pair `_runningEvidenceHoldUntil` reads — so the verdict and the reconcile
 * path can never disagree about the screen. Module-scope so the prober and its test share one truth.
 */
function _blockingDialogDetection(session, text, detections) {
  if (!flags.boolFlag('CTM_BLOCKING_DIALOG_WAIT', true)) return null;
  const providerId = session?._providerId || _deps._providerIdFromCmd(session?.cmd || '');
  let composerVisible = false;
  try {
    composerVisible = !!getStateDetector(providerId)?.detectReadyComposer?.(text);
  } catch (e) {
    composerVisible = false; // REPORT: a detector that throws must never break the idle path
  }
  const recognisedKind = (detections || [])
    .map((d) => d && d.reason)
    .find((r) => r === 'approval' || r === 'choice' || r === 'plan' || r === 'notice') || null;
  const st = _deps.idleNotifyState && _deps.idleNotifyState.get(session?.id);
  const now = Date.now();
  const lastOutputMs = Math.max(
    Number(st && st.lastSignificantOutput) || 0,
    _deps._serverObservedTimeMs(session && session.lastPtyActivity, now, session, 'lastPtyActivity', 'blocking-dialog') || 0,
  );
  const quietMs = lastOutputMs > 0 ? Math.max(0, now - lastOutputMs) : Infinity;
  return detectBlockingDialog(text, { composerVisible, recognisedKind, quietMs });
}

function _idlePromptDetections(session, lastLines, rawTail, viewportMeta = {}) {
  const detections = [];
  const providerId = session?._providerId || _deps._providerIdFromCmd(session?.cmd || '');
  for (const { pattern, test, reason, provider } of _deps.IDLE_PROMPT_PATTERNS) {
    if (provider && provider !== providerId) continue;
    if ((test && test(lastLines)) || (pattern && pattern.test(lastLines))) {
      detections.push({ reason, source: 'pattern' });
    }
  }
  try {
    const choice = _deps.terminalChoice.extractTerminalChoice(rawTail || lastLines);
    if (choice && (choice.kind === 'numbered' || choice.kind === 'form')) {
      detections.push({ reason: 'choice', source: 'terminal-choice', fingerprint: choice.fingerprint });
    }
  } catch (e) {
    _deps.recordSessionDiagnostic(session?.id || '', 'terminal-choice-detection-error', {
      error: e && e.message || String(e),
    });
  }
  const providerDetection = _deps._providerWaitingInputDetection(session, rawTail || lastLines);
  if (providerDetection) detections.push({ ...providerDetection, source: providerDetection.source || 'provider' });
  // The agent's own blocking NOTICE — Claude Code's auto-mode classifier billing
  // dialog. It has no approval/choice shape, so neither IDLE_PROMPT_PATTERNS nor the waiting-input
  // detectors classify it, and on a hook-owned session nothing else ever reads the screen. Reused
  // through the provider detector (the same seam `_maybeAutoContinueAutoModeNotice` re-checks with),
  // so the prober classifies exactly the screen the checked single Enter will answer. Judged on the
  // full viewport tail, never the 8-line window: the notice's title is several rows above its footer.
  const noticeDetector = getStateDetector(providerId);
  if (typeof noticeDetector?.detectAutoModeBillingNotice === 'function') {
    const notice = noticeDetector.detectAutoModeBillingNotice(rawTail || lastLines);
    if (notice) detections.push({ reason: 'notice', source: 'auto-mode-notice', variant: notice.variant, fingerprint: notice.fingerprint });
  }
  // The ready-composer
  // observation is also what stamps `session._providerComposerReadyAt` (the provider-ready
  // submission gate's one fact), so the detector seam gets the PROVENANCE of the viewport it
  // just judged -- a ready composer is evidence only on a live, non-seed read.
  if (_deps._providerTurnFinishedDetection(session, rawTail || lastLines, viewportMeta)) {
    detections.push({ reason: 'finished', source: 'provider-ready-composer' });
  }
  // "Agent is actively generating" gate (provider-aware). Under the Claude V2 rule (the default) generation is the
  // busy status-line shape or live background-agent evidence, NOT the "esc to interrupt" footer (that phrase is
  // ignored: it lingers in scrollback). When the provider reports it is
  // generating, the agent is NOT blocked on the user, so drop EVERY blocker reason —
  // including 'input', which the composer-footer gate below deliberately keeps. This
  // is what stops a long, output-quiet tool turn (the bare `❯` composer is still
  // painted, so the `❯` idle-notify pattern fires) from being mislabeled "Needs You".
  // A genuinely idle composer lacks this footer, so real idle-notify is unaffected.
  // Claude's per-chunk busy channel also gives this gate bounded memory: a single
  // footer-less repaint cannot leak a false input wait between live status paints.
  // The memory arm applies only to the non-blocking input reason; approval and
  // choice remain positive blocking assertions and are never hidden by stale work.
  const generation = _deps._providerGenerationGateState(session, rawTail || lastLines);
  if (generation.activelyGenerating || generation.heldByRecentEvidence) {
    const isBlocker = generation.activelyGenerating
      ? (d) => d.reason === 'input' || d.reason === 'approval' || d.reason === 'choice'
      : (d) => d.reason === 'input';
    const blockers = detections.filter(isBlocker);
    if (blockers.length) {
      _deps.recordSessionDiagnostic(session?.id || '', 'waiting-input-generating-gated', {
        suppressed: blockers.map((d) => `${d.reason}:${d.source}`).join(','),
      });
      return detections.filter((d) => !isBlocker(d));
    }
  }
  // Negative "not at a live prompt" gate. A live approval/choice widget REPLACES
  // the composer, so positive evidence that the agent is idle/generating at its
  // ready prompt is decisive proof it is NOT blocked at a permission prompt or a
  // selection menu. Two independent, provider-spanning signals:
  //   (1) `hasComposerStatusFooter` — the agent's own composer/working footer is on
  //       screen. This vocabulary is Claude-specific (esc to interrupt, shift+tab to
  //       cycle, ? for shortcuts), so on its own it does NOT cover Codex/Cursor.
  //   (2) a `finished` detection from the provider's own state detector
  //       (`_providerTurnFinishedDetection` → e.g. Claude/Codex
  //       `detectTurnFinished`, which
  //       returns false when a REAL pending widget like CODEX_PENDING_PROMPT_RE is on
  //       screen). This makes the gate provider-aware for free: a Codex/any-provider
  //       session that has repainted its ready composer suppresses the bogus banner.
  // Without this, a session merely DISPLAYING approval-shaped prose (a coding agent's
  // numbered to-do list, this very tool discussing approvals) raised a false
  // "Approval needed" banner. Only the blocker reasons are gated: 'input' is the
  // normal ready-composer idle-notify state and 'finished' is itself a positive idle
  // signal, so both pass through.
  const composerFooter = _deps.approvalAgent.hasComposerStatusFooter(rawTail || lastLines);
  const turnFinished = detections.some((d) => d.reason === 'finished');
  if (detections.some((d) => d.reason === 'approval' || d.reason === 'choice') &&
      (composerFooter || turnFinished)) {
    const filtered = detections.filter((d) => d.reason !== 'approval' && d.reason !== 'choice');
    _deps.recordSessionDiagnostic(session?.id || '', 'waiting-input-composer-gated', {
      via: composerFooter ? (turnFinished ? 'composer+finished' : 'composer') : 'finished',
      suppressed: detections
        .filter((d) => d.reason === 'approval' || d.reason === 'choice')
        .map((d) => `${d.reason}:${d.source}`)
        .join(','),
    });
    return filtered;
  }
  // The GENERIC blocking dialog — a widget footer that is NOT an approval,
  // choice, plan or notice, on a screen with no ready composer, after >= 30 s without agent output.
  // Judged LAST, on the settled viewport (never the 8-line window), so the recognised-prompt gates
  // above and the composer/`finished` vetoes all get their say first. checkIdleNotify routes a
  // `dialog` detection to reconcile exactly like approval/choice/notice; nothing here answers one.
  const dialog = _blockingDialogDetection(session, rawTail || lastLines, detections);
  if (dialog) detections.push({ reason: 'dialog', source: 'blocking-dialog', dialog });
  return detections;
}

function _unconfirmedPatternWait(source, liveConfirmed) {
  return source === 'pattern' && !liveConfirmed;
}

function _prioritizeIdlePromptDetections(detections) {
  const rank = (d) => {
    if (d?.reason === 'approval') return 0;
    if (d?.reason === 'choice') return 1;
    if (d?.reason === 'input') return 2;
    if (d?.reason === 'finished') return 4;
    return 3;
  };
  return [...detections].sort((a, b) => rank(a) - rank(b));
}

function _runningEvidenceHoldUntil(sessionId, session, now = Date.now()) {
  const holdMs = Math.max(_deps.IDLE_NOTIFY_DELAY_MS, _deps._providerRunningHoldMsForSession(session));
  const candidates = [];
  const st = _deps.idleNotifyState.get(sessionId);
  if (st && st.lastSignificantOutput) candidates.push(st.lastSignificantOutput);
  if (session && session.lastPtyActivity) candidates.push(_deps._serverObservedTimeMs(session.lastPtyActivity, now, session, 'lastPtyActivity', 'idle-notify'));
  if (_deps._sessionCapture && typeof _deps._sessionCapture.getStatus === 'function') {
    for (const id of [sessionId, session?._claudeSessionId].filter(Boolean)) {
      try {
        const projected = _deps._sessionCapture.getStatus(id);
        if (projected && projected.status === 'running' && projected.lastActivity) {
          candidates.push(_deps._serverObservedTimeMs(projected.lastActivity, now, session, 'captureLastActivity', 'idle-notify'));
        }
      } catch {}
    }
  }
  const newest = Math.max(0, ...candidates.filter((ms) => Number.isFinite(ms) && ms > 0));
  if (!newest) return 0;
  return newest + holdMs;
}

// A blocking provider prompt that paints
// AFTER the one settled evaluation is never re-asked for. The idle prober is the only trigger a
// painted prompt has (`checkIdleNotify`'s settle → `reconcileSessionWaitState`), and that call
// carries NO reason — which the reconciler refuses for a fresh card on a moving frame (>1.2 s of
// output) or on a session quiet > 60 s (`server/parts/30-wait-state.js:736`, `:738`, both take
// `!opts?.reason`). Codex repaints its TUI continuously, so the settle's look at the incident's
// "Hooks need review" menu was always a moving frame, the card never raised, `_waitingForInput`
// stayed unset, the status stayed "Unknown" and the send gate never cleared. (Measured: the same
// screen latches with `{reason}` and is dropped without it.)
//
// This is the missing edge FROM the chunk path: when the live tail newly shows a provider blocking
// prompt, ASK the wait scheduler — which carries a reason — for one evaluation. Narrow by design:
//   * one request per blocking reason + process generation, and the memo clears as soon as the tail
//     holds no blocking prompt, so answering one menu and being shown another asks again. The identity
//     is deliberately NOT a byte fingerprint of the widget: a codex TUI repaints the lines under its
//     widget (status / model footer) on every tick, and a byte fingerprint would re-ask on churn.
//   * the request rides the EXISTING scheduler (`_statusBindings.scheduleWaitEvaluation`, debounced
//     in lib/session-status-runtime.js), and this module never writes `_waitingForInput`
//     (single-writer invariant).
//
// The read itself is EXPENSIVE — a codex `detectWaitingInput` is ~100 µs on a
// 4 KB tail, i.e. ~10 ms/s per streaming session at 100 chunks/s — so it must not run per chunk ahead
// of the module's 500 ms throttle. The chunk path therefore does only cheap work:
//   * `_trackBlockingPromptTail` (per chunk, before the throttle): compare/snapshot the 1 KB tail and
//     set a dirty flag — a few hundred ns of string work;
//   * `_runBlockingPromptCheck` (inside the throttled block, ≤ once per 500 ms per session, AND in the
//     idle-settle callback below): the only two places the provider detector is asked;
//   * the idle-settle callback (`st.timer`, already registered for this module) runs the check when the
//     tail is still dirty, so a menu painted in the LAST chunk before quiet — the one the throttle
//     swallows — is still evaluated, ~`IDLE_NOTIFY_DELAY_MS` later instead of 0.5 s (fine for a menu a
//     human sits on). The fix removed the private ≤ 500 ms trailing timer: it was a second
//     stabilization surface (recovery-timer) for the same job, and a silent session owns no timer.
function _blockingPromptFingerprint(reason, session) {
  return `${reason}:${Number(session?._launchPlanGeneration || 0) || 0}`;
}

/** Per chunk, before the throttle: the cheap half. Snapshot the tail, mark it dirty. */
function _trackBlockingPromptTail(session, st) {
  if (!session || !st || typeof st.buf !== 'string' || !st.buf) return;
  const tail = st.buf.length > 1024 ? st.buf.slice(-1024) : st.buf;
  if (st.blockingPromptTail === tail) return; // a byte-identical repaint (cursor blink) is not new
  st.blockingPromptTail = tail;
  st.blockingPromptDirty = true;
}

/**
 * The expensive half: ask the provider detector once per dirty tail, and request at most one
 * evaluation per prompt (reason + process generation). Called from the throttled block and from the
 * idle-settle callback — never per chunk.
 */
function _runBlockingPromptCheck(sessionId, session, st) {
  if (!session || !st) return;
  if (!st.blockingPromptDirty) return;
  st.blockingPromptDirty = false;
  const bindings = _deps._statusBindings;
  if (!bindings || typeof bindings.scheduleWaitEvaluation !== 'function') return;
  if (typeof st.buf !== 'string' || !st.buf) return;
  let detection = null;
  try {
    detection = _deps._providerWaitingInputDetection(session, st.buf);
  } catch {
    detection = null; // a throwing detector is not a prompt: fail closed to "nothing to schedule"
  }
  const reason = detection && String(detection.reason || '');
  if (reason !== 'approval' && reason !== 'choice') {
    // The widget is gone (or the tail is prose): forget the fingerprint so the NEXT prompt of the
    // same reason in this generation asks again.
    st.blockingPromptFp = '';
    return;
  }
  const fingerprint = _blockingPromptFingerprint(reason, session);
  if (st.blockingPromptFp === fingerprint) return;
  st.blockingPromptFp = fingerprint;
  try {
    bindings.scheduleWaitEvaluation(session, 'blocking-prompt');
  } catch {
    // REPORT: the scheduler records its own failure; a prompt that cannot be scheduled must not
    // break the PTY data path.
    st.blockingPromptFp = '';
  }
}

function checkIdleNotify(sessionId, session, data, delayMs = _deps.IDLE_NOTIFY_DELAY_MS) {
  if (!_deps.sessionPolicy(session).humanAttention) return; // worker-session-class: no human attends a headless worker
  // This prober IS the existing tick the dispatcher's deferred pushes ride — no new
  // timer. The `typeof` guard keeps the prober callable where this body is sliced and evaluated on
  // its own (the idle-prober sandbox tests carry no module scope), exactly as `_deps.` deps are
  // injected; a headless worker never reaches here (its own session-created flag is checked first).
  if (typeof _flushDeferredPushes === 'function') _flushDeferredPushes();
  const hasAuthoritativeSource = _deps.telemetryReceiver.hasAuthoritativeSource(sessionId);
  let st = _deps.idleNotifyState.get(sessionId);
  if (!st) {
    st = { timer: null, notified: false, reason: '', notifiedAt: 0, lastOutput: Date.now(), buf: '', freshBuf: '', _lastCheck: 0, suppressedFresh: '', suppressReplayTimer: null };
    _deps.idleNotifyState.set(sessionId, st);
  }

  // Accumulate output — cheap string concat only, no regex per-chunk
  st.buf += data;
  if (st.buf.length > 4096) st.buf = st.buf.slice(-3000);
  st.freshBuf += data; // Track content since last check

  st.lastOutput = Date.now();

  // The blocking-prompt read is expensive, so the chunk path only snapshots the tail here
  // (cheap). The detector runs in the throttled block below, and the idle-settle callback (the timer
  // this module already owns) covers the chunk the throttle swallows. The `typeof` guards are the same
  // ones `_flushDeferredPushes` above uses: this body is sliced and evaluated without module scope by
  // the idle-prober sandbox tests.
  if (typeof _trackBlockingPromptTail === 'function') _trackBlockingPromptTail(session, st);

  // Throttle the expensive work: only process every 500ms instead of per-chunk
  const now = Date.now();
  if (now - st._lastCheck < 500) return;
  st._lastCheck = now;
  if (typeof _runBlockingPromptCheck === 'function') _runBlockingPromptCheck(sessionId, session, st);

  // Only reset notified flag if FRESH output (since last check) has substantial content.
  // Strip comprehensively (CSI, OSC, charset, control). Check for word characters
  // (letters/digits) to distinguish real text from TUI spinner glyphs (✢✳✶✻·⠂).
  const freshChunk = st.freshBuf;
  const freshStripped = _deps.stripAnsi(freshChunk).trim();
  st.freshBuf = ''; // Reset for next interval
  // Tab activation / resize / reflow makes the agent's TUI repaint a full frame,
  // and the deferred-restore replay does the same. That redraw is NOT fresh agent
  // activity, so it must not bump significant-output bookkeeping or (below) reset a
  // waiting session — the exact false Idle/Needs-You → Running flip seen on click.
  // Honor the same UI-refresh / restore suppression the main PTY data handler
  // already applies (genuine work is still caught via the busy-status path).
  const refreshSuppressed = _deps._suppressCtmUiRefreshActivity(session) ||
    _deps.restoreRuntime.restoreActivitySuppressed(session, now);
  const wordsPresent = _deps._isActivePtyChunk(session, freshChunk) &&
    !_deps._isStatusOnlyPtyChunk(session, freshChunk) &&
    /\w/.test(freshStripped) &&
    freshStripped.length > 5;
  const hasWords = !refreshSuppressed && wordsPresent;
  // The window swallowed real content — arm the once-only replay so this text still
  // gets a detection pass when the suppression window closes.
  if (refreshSuppressed && wordsPresent) {
    _deps._suppressionReplay.armPromptReplay(sessionId, session, st, freshChunk);
  }
  if (hasWords) {
    st.lastSignificantOutput = now;
    if (session?._activeTurnOpen && !_deps.statusRuntime.viewerProvoked(session, now)) _deps._markServerSessionTurnEvidence(session, now, 'terminal-output', { ledger: false });
  }
  // Authority inversion: when telemetry/hooks own this session, generic word
  // output may not clear a waiting state into Running — the structured source
  // (codex user_prompt/tool_decision, claude start hook) or the strict
  // busy-status line does that. Without a structured source, words remain the
  // unstick signal.
  if (hasWords && st.notified && !_deps.statusRuntime.viewerProvoked(session, now) && !_deps._statusBindings.keepBlockingWait(session) && _deps._wordsMayUnstickWait(session, now, hasAuthoritativeSource)) { // viewer-provoked words never clear a wait
    const hasUnsubmittedWaitingInput = !!(session?._waitingForInput &&
      session._lastNonResolvingWaitingInputAt &&
      (!session._lastWaitingResolveInputAt ||
        session._lastNonResolvingWaitingInputAt > session._lastWaitingResolveInputAt));
    if (!hasUnsubmittedWaitingInput) {
      st.notified = false;
      st.reason = '';
      st.notifiedAt = 0;
      // The wait is over, so its fingerprint is no longer "current" — a deferred push
      // parked against it is not re-sent.
      if (typeof resolveWaitingFingerprint === 'function') resolveWaitingFingerprint(sessionId);
      if (session) {
        _deps._recordWaitCleared(session, 'terminal-output');
        session._waitingForInput = false;
        session._waitingForInputLiveConfirmed = null;
        session._waitingForInputReason = '';
        session._waitingForInputMessage = '';
        session._waitingForInputAt = 0;
        session._waitingForInputChoice = null; // need-you-popover: the inbox menu ends with the wait
        session._blockingDialog = null; // The wait is over, so its excerpt/id go with it
      }
      // Tell clients this session is no longer idle — clears _waitingForInput
      _deps.broadcastToAll({ type: 'session-resumed', id: sessionId });
      // If a provider hook missed the next start transition, real terminal
      // output is enough to unstick the sidebar until the hook catches up.
      if (hasAuthoritativeSource) {
        _deps.broadcastToAll({ type: 'session.status', id: sessionId, working: true, source: 'terminal-output', timestamp: Date.now() });
      }
      _deps.recordSessionDiagnostic(sessionId, 'status-running', { source: 'terminal-output', reason: 'significant-output' });
    }
  }

  // Only reset the idle timer when significant output arrives.
  // Spinner noise should NOT reset — let the existing countdown continue.
  if (hasWords) {
    if (st.timer) { clearTimeout(st.timer); st.timer = null; }
  }

  // Plan-card convergence (secondary detector + clear-when-gone), lifted out of the idle-settle
  // callback — same behaviour, one named responsibility, and a NESTED declaration on
  // purpose: the sandboxes that slice `checkIdleNotify`'s body (tests/session-status-wait-screen,
  // tests/session-status-final-fix-a, tests/auto-mode-notice-hook-owned, …) carry no module scope, so
  // the block must stay inside the sliced text. The shadow approver is the primary, output-driven
  // detector; this output-quiet pass catches what it missed and, crucially, CLEARS the plan
  // Needs-You/render state once the card leaves the viewport. Judged against the AUTHORITATIVE
  // viewport (`clean`). `true` == the plan card owns this settle pass, so the caller must not run the
  // generic detection loop over it.
  function convergePlanCardOnSettle(clean) {
    if (!session || typeof session._planCardOnDetect !== 'function') return false;
    const card = _deps._selectionCardFpForSession(session, clean);
    if (!card.fp) {
      if (session._planCardPending) session._clearPlanDecisionPending('card-gone');
      return false;
    }
    // Render convergence for ANY card type (plan / AskUserQuestion / permission).
    session._planCardOnDetect(card.fp, card.reason);
    // Only the plan card's Needs-You is owned by convergence, so only it short-circuits the generic
    // loop. A choice/approval card FALLS THROUGH so the canonical reconcile keeps owning its banner
    // exactly as before (render-only generalization).
    return card.reason === 'plan';
  }

  // Set timer if none is running — after IDLE_NOTIFY_DELAY_MS of no significant output,
  // check if we're at a prompt marker.
  function armIdlePromptTimer(delayMs) {
    st.timer = setTimeout(async () => {
      st.timer = null;
      // The output is quiet, so this is the pass that must not lose the chunk the 500 ms
      // throttle swallowed. If that chunk dirtied the tail (e.g. it painted the blocking menu), ask for
      // the reason-carrying evaluation here — the settle's own `reconcileSessionWaitState` below is
      // reason-less and is refused for a fresh card on a moving frame. This is the same
      // one-request-per-prompt check, run at most once per settle; a silent session still owns no timer
      // beyond the idle timer this module has always armed.
      if (st.blockingPromptDirty && typeof _runBlockingPromptCheck === 'function') {
        _runBlockingPromptCheck(sessionId, session, st);
      }
      // Waiting-input state must be based on the current terminal viewport, not
      // on the rolling PTY text buffer. The rolling buffer can contain old
      // approval widgets that were already handled, which caused stale
      // "Do you want to proceed?" prompts to reappear as fresh user blockers.
      // No viewport, no evidence: record nothing and say so (the rolling PTY buffer is historical, never judged as the screen).
      const viewportRead = await _deps._getHeadlessViewportRead(sessionId);
      if (!viewportRead.ok) {
        // One re-arm 1 s later (the trigger of a card that just painted must not be lost to one slow read); a second failure records.
        if (!st.readRetried) { st.readRetried = true; armIdlePromptTimer(1000); return; }
        st.readRetried = false;
        _deps.recordSessionDiagnostic(sessionId, 'viewport-read-failed', { source: 'idle-settle', reason: viewportRead.reason || 'unknown' });
        return;
      }
      st.readRetried = false;
      const waitingSource = viewportRead.text;
      // Background-agent evidence: VIEWPORT only (a raw chunk can carry replayed scrollback).
      if (!_deps._suppressCtmUiRefreshActivity(session) && !_deps.restoreRuntime.restoreActivitySuppressed(session, Date.now())) {
        _deps._markBackgroundAgentsEvidence(session, waitingSource, Date.now());
      }
      const clean = _deps.stripAnsi(waitingSource);
      // Get last non-empty lines
      const lines = clean.split('\n').filter(l => l.trim().length > 0);
      const lastLines = lines.slice(-8).join('\n');

      // The plan-card convergence pass is its own responsibility (see the nested
      // `convergePlanCardOnSettle` above); `true` means the plan card owns this pass, so the generic
      // detection loop below must not clobber its 'plan' reason with a generic 'input'/'finished'.
      if (convergePlanCardOnSettle(clean)) return;

      const detections = _prioritizeIdlePromptDetections(_idlePromptDetections(session, lastLines, waitingSource, { seedProvenance: viewportRead.seedProvenance, source: 'idle-settle' }));
      // Active-generation clear for a stale non-blocking 'input' wait. The gate in
      // _idlePromptDetections suppresses NEW 'input' detections while the agent is
      // generating, but it cannot clear an 'input' _waitingForInput that an EARLIER
      // output-quiet window already set. The word-output clear path (the hasWords
      // branch above) is the only other clear, and a long status-only turn — a
      // "Wrangling… esc to interrupt" spinner, or a backgrounded sub-agent painting
      // "Waiting for N background agents…" — emits no words, so the stale flag sticks
      // for the whole turn. Because _isServerWaitingForInput then feeds the phase
      // projection a needs_you condition (strength 5) that outranks the running spine
      // (strength 3), the session reads "Needs You" for minutes while it is plainly
      // working. So once we POSITIVELY confirm generation, clear it here. This mirrors
      // reconcileSessionWaitState's _clearWaitCard('actively-generating', …) for the
      // choice/approval cards it owns. Only the non-blocking 'input' reason is cleared;
      // real approval/choice/plan blockers (a live widget REPLACES the footer, so it is
      // never "generating") are owned by reconcile and left untouched.
      if (session && session._waitingForInput &&
          String(session._waitingForInputReason || '') === 'input' &&
          _deps._providerActivelyGenerating(session, waitingSource)) {
        _deps._clearServerWaitingForInput(sessionId, session, st);
        if (typeof resolveWaitingFingerprint === 'function') resolveWaitingFingerprint(sessionId); // The wait resolved
        _deps.broadcastToAll({ type: 'session-resumed', id: sessionId });
        _deps.recordSessionDiagnostic(sessionId, 'waiting-cleared-generating', { reason: 'input', source: 'idle-settle' });
        return;
      }
      // Approval/choice cards have ONE owner: the canonical reconcile. Routing the
      // output-quiet trigger through it (instead of the old edge-emit below) keeps
      // the card idempotent and consistent with the warm tick + restart. The warm
      // tick is the safety net for prompts this idle detector misses entirely.
      if (detections.some((d) => d.reason === 'approval' || d.reason === 'choice' || d.reason === 'notice' || d.reason === 'dialog' || d.reason === 'outside_read')) {
        await _deps.reconcileSessionWaitState(sessionId);
        return;
      }
      for (const detection of detections) {
        const { reason, source } = detection;
        if (reason === 'input') {
          const deferUntil = _runningEvidenceHoldUntil(sessionId, session, Date.now());
          if (deferUntil > Date.now()) {
            armIdlePromptTimer(Math.max(250, Math.min(_deps.IDLE_NOTIFY_DELAY_MS, deferUntil - Date.now() + 50)));
            return;
          }
        }
        // Approval prompts are first-class and may be handled by the
        // auto-approver. Generic numbered choice menus are different: they
        // need user input, but are not approvals and must not be suppressed
        // just because the approval detector correctly returns "not approval".
        if (reason === 'approval') {
          const buf = _deps.autoApprovalBuffers.get(sessionId);
          if (buf && !buf.reviewing && !buf._workerPending) {
            buf._workerPending = true;
            const result = await _deps._recheckHeadlessApprovalPrompt(sessionId);
            if (!result.hasApproval) {
              if (_deps.autoApprovalBuffers.get(sessionId) === buf) buf._workerPending = false;
              _deps.recordSessionDiagnostic(sessionId, 'stale-waiting-input-suppressed', {
                source: 'terminal-prompt',
                reason,
                rawDetected: !!result.rawDetected,
                gateReason: result.gateReason || '',
                snippet: lastLines.trim().split('\n').slice(-3).join('\n').slice(0, 200),
              });
              continue;
            }
            // The recheck result is also delivered to the shared approver
            // handler, which owns waiting_input transitions for real approval
            // widgets. Do not duplicate that state change here.
            return;
          }
          continue;
        }
        if (reason === 'finished') {
          // Positive "agent returned to its ready prompt" signal (e.g. Codex's
          // idle composer with no Working… line). Close the active turn so the
          // session settles to Idle rather than riding the long open-turn hold.
          // This is NOT a user blocker — do not set _waitingForInput.
          const busyNow = _deps._providerActivelyGenerating(session, waitingSource); // gated on the LEDGER: composerMayClose
          if (_deps._composerMayClose(session, Date.now(), busyNow)) {
            _deps._markServerSessionTurnClosed(session, Date.now(), source || 'ready-composer', { kind: _deps.STATUS_EVIDENCE.AGENT_READY_COMPOSER });
            _deps._markTerminalLifecycleChanged(session, 'turn-finished');
            _deps.recordSessionDiagnostic(sessionId, 'status-idle', {
              source: source || 'ready-composer',
              snippet: lastLines.trim().split('\n').slice(-3).join('\n').slice(0, 200),
            });
            _deps.broadcastToAll({ type: 'session.status', id: sessionId, working: false, source: 'terminal-idle', timestamp: Date.now() });
            // The turn just settled to its idle prompt — force a clean final
            // render (SIGWINCH repaint + authoritative snapshot to all clients)
            // so the browser never sticks on a stale mid-repaint frame. Provider-
            // agnostic: both Claude and Codex 'finished' detections route here.
            if (typeof session._forceCleanFinalRenderOnIdle === 'function') {
              session._forceCleanFinalRenderOnIdle(sessionId, source || 'ready-composer');
            }
          } else if (_deps._statusBindings.composerRetryMs(session, Date.now(), busyNow) > 0) {
            armIdlePromptTimer(_deps._statusBindings.composerRetryMs(session, Date.now(), busyNow)); // Only the age rule said no
          }
          continue;
        }
        if (!st.notified) {
          st.notified = true;
          const waitingAt = Date.now();
          const providerId = session?._providerId || _deps._providerIdFromCmd(session?.cmd || '');
          // Compute prompt authority before mutating liveness. An unconfirmed
          // pattern wait is visible to the user, but cannot erase the open-turn
          // and busy evidence that would disprove it on the next heartbeat.
          const liveConfirmed = source === 'terminal-choice'
            || _deps.isSessionAtLivePrompt(providerId, waitingSource).live;
          const unconfirmedPattern = _unconfirmedPatternWait(source, liveConfirmed);
          st.reason = reason;
          st.notifiedAt = waitingAt;
          if (session) {
            // An idle composer of a lease-only provider is no wait: the ledger reads it as a ready composer below.
            if (!(reason === 'input' && _deps._statusBindings.inputWaitIsIdle(session))) {
              session._waitingForInput = true;
              session._waitingForInputLiveConfirmed = liveConfirmed;
              session._waitingForInputReason = reason;
              session._waitingForInputAt = waitingAt;
              session._lastNonResolvingWaitingInputAt = 0;
              session._lastWaitingResolveInputAt = 0;
            }
            if (!unconfirmedPattern) {
              session._lastBusyStatusAt = 0;
              session._lastBusyStatusSource = reason ? `waiting:${reason}` : 'waiting';
              _deps._markServerSessionTurnClosed(session, waitingAt, `waiting:${reason || 'input'}`);
            } else {
              _deps.recordSessionDiagnostic(sessionId, 'waiting-input-leak-veto', {
                source,
                reason,
                preservedOpenTurn: session._activeTurnOpen === true,
                preservedBusyEvidence: Number(session._lastBusyStatusAt || 0) > 0,
              });
            }
            _deps._markTerminalLifecycleChanged(session, `waiting-for-input:${reason}`);
          }
          // Provider hooks are useful, but a visible prompt is stronger evidence
          // than a stale "working" hook that never received its stop event.
          if (hasAuthoritativeSource) {
            _deps.broadcastToAll({ type: 'session.status', id: sessionId, working: false, source: 'terminal-prompt', timestamp: Date.now() });
          }
          const promptSnippet = lastLines.trim().split('\n').slice(-3).join('\n').slice(0, 200);
          // Banner label = the actual command/prompt, NOT the session title and NOT
          // the menu/box-drawing junk at the bottom of the widget. For approvals we
          // reuse the auto-approver's own parser (escalationCommandParts) to surface
          // the real command (e.g. the Bash command). Falls back to a junk-filtered
          // prompt line, then the title, so the label is never empty or a bare divider.
          // The fixed-size headless grid can clip a tall command box; pass the wider
          // rolling PTY buffer (ANSI-stripped) so the label can recover the command.
          const labelBuffer = _deps.stripAnsi(String(st.buf || '').slice(-8000));
          const derivedPromptLabel = _deps._deriveApprovalBannerLabel(providerId, clean, lines, reason, labelBuffer) || '';
          const promptLabel = derivedPromptLabel || session.title || session.label || '';
          // Stable per-prompt fingerprint so a user-dismissed false banner stays
          // dismissed until the on-screen prompt actually changes (client compares the
          // incoming fingerprint against the one it dismissed).
          const promptFingerprint = detection.fingerprint || ('snip:' + promptLabel);
          // Only a positive, anchored widget confirms a LIVE prompt the Approve/Deny
          // buttons may act on (they inject '1'/Esc keystrokes): a highlighted
          // terminal-choice menu, or the provider state detector's authoritative
          // isSessionAtLivePrompt. A bare global-pattern match over the whole rendered
          // tail is not trustworthy enough to inject a keystroke, so the client shows
          // it Review-only.
          _deps.recordSessionDiagnostic(sessionId, 'status-waiting', {
            source: source || 'terminal-prompt',
            reason,
            liveConfirmed,
            snippet: promptSnippet,
          });
          if (session) session._waitingForInputMessage = derivedPromptLabel;
          // Stamp the wait's fingerprint BEFORE dispatching, so a push owner-route
          // defers carries the same fingerprint this registry holds (the re-check names the wait).
          if (typeof noteWaitingFingerprint === 'function') noteWaitingFingerprint(sessionId, promptFingerprint, waitingAt);
          // Both deliveries run exactly once — presence only reorders them.
          const broadcastCard = () => _deps.broadcastToAll({
            type: 'waiting-for-input',
            id: sessionId,
            reason,
            label: promptLabel,
            snippet: promptSnippet,
            fingerprint: promptFingerprint,
            liveConfirmed,
            timestamp: waitingAt,
          });
          const pushPhone = () => { const verdict = typeof ownerWaitingPushVerdict === 'function' ? ownerWaitingPushVerdict(session, sessionId, reason, promptLabel) : null; if (verdict && verdict.owner === false) return; _deps.dispatchMobileNotification(_deps.mobileNotifications.notifyWaitingInput({
            sessionId,
            source: 'server-waiting-for-input',
            createdAt: waitingAt,
            fingerprint: promptFingerprint,
            privatePreview: lastLines.trim().split('\n').slice(-1).join(' ').slice(0, 64), action: verdict ? verdict.action : '',
          })); };
          const waitOrder = typeof _waitDeliveryOrder === 'function' ? _waitDeliveryOrder() : ['card', 'push'];
          for (const channel of waitOrder) {
            if (channel === 'push') pushPhone();
            else broadcastCard();
          }
        }
        return;
      }
    }, Math.max(0, Number(delayMs) || 0));
  }

  if (!st.timer) armIdlePromptTimer(delayMs);
}

module.exports = {
  configure,
  _idlePromptDetections,
  _blockingDialogDetection,
  _unconfirmedPatternWait,
  _prioritizeIdlePromptDetections,
  _runningEvidenceHoldUntil,
  checkIdleNotify,
  // The waiting-fingerprint sentinel (and a read of it) the dispatcher's deferred
  // push re-check consults. `currentWaitingFingerprint` is the read another lane may use.
  noteWaitingFingerprint,
  resolveWaitingFingerprint,
  currentWaitingFingerprint,
  isWaitingFingerprintCurrent,
  // The deferred-push re-check, driven by the idle prober AND the 30 s
  // `timer:memda-work-heartbeat` (server/init/08.js). `_flushDeferredPushes` is the original alias.
  flushDeferredPushes,
  _flushDeferredPushes,
  deferredPushStillUnseen: _deferredPushStillUnseen,
  _deferredPushStillUnseen,
  _waitDeliveryOrder,
};
