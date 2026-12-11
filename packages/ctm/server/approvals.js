'use strict';

const { createShadowApprovalEpisodeRegistry } = require('../lib/shadow-approval-episode-registry');
const { createShadowRuntimeApprovalSettlement, deferCloseDuringReview } = require('../lib/shadow-runtime-approval-lifecycle');
const { buildDeliveryBlockedAttention } = require('../lib/approval-attention-state');
const { isApprovalReason, reasonSurface } = require('../lib/approval-reason-codes');
const { createApprovalBufferStore, createReviewEvaluationRuntime, manualReviewHold, requestChangedPolicyRecheck, requestManualReviewReevaluation, reviewEvaluationChanged, reviewEvaluationInput, reviewEvidenceDetail, supersedePriorManualReview } = require('../lib/manual-review-reevaluation');
const { sessionPolicy } = require('../lib/session-class');
const { runMemdaPermissionForwardingAndPtySweep } = require('../lib/memda-permission-reconcile-read');
const laneApprovals = require('../lib/program/lane-approvals'); // shared with the Claude park (30-wait-state.js)
const { createApprovalObservation } = require('./approvals-observation'); // Observation ledger/drift/debug-ring
const { createApprovalReconcile } = require('./approvals-reconcile'); // Memda permission recovery paths 1-2 + doctor
const path = require('path');
const { tmpRoot } = require('@memda/shared/platform/fs-path.js');
const { getDataDir } = require('../lib/data-dir');

// strangler-fig
// extraction of the Shadow Approver Engine + Headless-terminal approval detection +
// the approval-recovery quintet (this is a PURE move, no mechanism consolidation)
// from server.js. Behavior unchanged.
//
// Scope note: the census region (drifted) is "shadow approver engine + headless approval
// detection". Two adjacent things that LOOK like part of that region are deliberately left in
// server.js because they are generic utilities used far beyond approvals (not approval domain,
// just physically colocated): broadcastToSession / _sendResumeInputReceipt / the runtime-work-state
// broadcast quartet and _recordCaptureSignal / stripAnsi (many non-approval call sites), and the
// "Input-Waiting Detection & Notification" section (its own subsystem, not this slice's scope).
// The five approval-recovery paths ARE all here:
//   1. reconcileOrphanedMemdaPermissions   (was _reconcileOrphanedMemdaPermissions)
//   2. reconcileTerminalMemdaRuntimeApprovalMirrors (local wrapper)
//   3. handleApprovalRescueMiss
//   4. aiRescueStuckPermissionWaits (LLM-driven)
//   5. runApproverWatchdogSweep
//
// TDZ hazard (server.js:62848-class comment): every deps.* value below is either a hoisted
// `function` declaration in server.js (safe at any call time) or an already-initialized
// `const`/object reference by the time createApprovals(deps) is invoked at server.js's original call
// site — EXCEPT three genuinely late-bound `const`s (_promptIntentCache, _BROADCAST_BUILD_SLICE_MS,
// _serverStartedAt), which server.js passes as getters (getPromptIntentCache, getBroadcastBuildSliceMs,
// getServerStartedAt) rather than plain values.

function createApprovals(deps) {
  const {
    crypto,
    approvalAgent,
    dbModule,
    sessions,
    scheduleWaitEvaluation,
    isStartupMaintenanceQuiet,
    detachOwnerMutation,
    approvalObsBatcher,
    recordSessionDiagnostic, recordSessionDiagnosticUncoalesced,
    runtimeApprovals,
    publishApprovalAttention,
    clearDeliveryBlockedAttention,
    approvalAttentionFrame,
    broadcastToSession,
    memdaClient,
    readRequestControlOffThread,
    isMemdaPermissionTurnLive,
    closeMemdaPermissionsForClosedRun,
    resolveMemdaApprovalLifecycle,
    runtimeWorkRegistry,
    completeRuntimeTurnRecord,
    reconcileTerminalMemdaRuntimeApprovalMirrorsLib,
    buildPermissionBridgeDoctor,
    broadcastRuntimeWorkState,
    wsSend,
    markMeaningfulActivity,
    mobileNotifications,
    dispatchMobileNotification,
    approvalProviders,
    approvalAdmission,
    approvalDrift,
    approvalRescueDispatch,
    promptIntent,
    getPromptIntentCache,
    startPromptIntentClassification,
    promptIntentEnabled,
    recoveredPromptRescueEnabled,
    recoveredPromptLiveSources,
    recoveredPromptRescueService,
    recoveredPromptCurrentTuple,
    isLiveTerminalSession,
    stripAnsi,
    selectionCardFpForSession,
    evaluateWaitState,
    resolveApprovalSessionProvider,
    providerIdForSession,
    markServerSessionTurnClosed,
    markTerminalLifecycleChanged,
    deriveApprovalBannerLabel,
    clearServerWaitingForInput,
    waitStateSet,
    headlessWorker,
    underTransientLoadSurge,
    buildSlicedPayloads,
    getBroadcastBuildSliceMs,
    perfTracker,
    standupLiveStatusForSession,
    loadScrollbackTail,
    forEachAsyncSliced,
    generateSessionSummaryWithMemdaProvider,
    getServerStartedAt, humanApprovalResolver, laneEventRouter = () => null, // the Codex escalation's deciders, wired in server/init/08.js
    env = process.env,
    logger = console,
  } = deps;

  // --- Shadow Approver Engine ---
  // Monitors terminal output for "Do you want to proceed?" prompts.
  // Checks learned rules first, then uses AI to auto-approve or escalate.
  const approvalBuffers = createApprovalBufferStore(logger);
  const autoApprovalBuffers = approvalBuffers.buffers;
  const shadowApprovalEpisodes = createShadowApprovalEpisodeRegistry({
    createId: ({ sessionId, fingerprint }) => runtimeApprovals.nextShadowRuntimeApprovalId(
      sessionId, getServerStartedAt(), fingerprint,
    ),
    persistRequested: input => runtimeApprovals.recordRuntimeApprovalRequested(dbModule, input),
    persistResolved: (approvalId, patch) => runtimeApprovals.recordRuntimeApprovalResolved(
      dbModule, approvalId, patch,
    ),
    onError: (error, context) => {
      logger.error('[runtime-approval] shadow episode persistence failed:', error.message, context);
    },
  });
  // CLI version is captured once, lazily and ASYNC, so the very first drift event names
  // the culprit release without ever blocking the main loop. (execFileSync would block up
  // to its timeout; we never want that on the hot thread, even once.) The first drift logs
  // 'unknown'; subsequent ones get the resolved value.
  let _codexVersionCache; // undefined = not yet started
  function _cachedCodexVersion() {
    if (_codexVersionCache === undefined) {
      _codexVersionCache = 'unknown';
      try {
        require('child_process').execFile(require('../lib/agent-cli-cache').resolveCliCommand('codex'), ['--version'], { timeout: 2000 }, (err, stdout) => {
          if (!err && stdout) _codexVersionCache = String(stdout).trim().slice(0, 40);
        });
      } catch { /* leave as 'unknown' */ }
    }
    return _codexVersionCache;
  }

  const {
    approverDebugRings, APPROVER_DEBUG_RING_SIZE,
    pushDebugSnapshot: _pushDebugSnapshot,
    recordApprovalObservation: _recordApprovalObservation,
    recordApprovalDrift: _recordApprovalDrift,
    recordApprovalAdmissionTelemetry: _recordApprovalAdmissionTelemetry,
  } = createApprovalObservation({
    crypto, env, approvalAgent, dbModule, sessions, approvalObsBatcher,
    detachOwnerMutation, recordSessionDiagnostic, isStartupMaintenanceQuiet, logger,
    cachedCodexVersion: _cachedCodexVersion,
  });

  // Approver timing constants
  const APPROVER_CHECK_INTERVAL_MS = 300;      // was 500 — faster detection
  const APPROVER_POST_COOLDOWN_MS = 800;       // was 2000 — back-to-back prompts ~500ms apart
  const APPROVER_DEFERRED_BASE_MS = 400;       // was 600 — faster retry on throttled data
  const APPROVER_WATCHDOG_INTERVAL_MS = 3000;  // was 5000 — catch stranded data faster
  const APPROVER_CHECK_DEADLINE_MS = 60_000;   // a never-settling handleApprovalCheck wedges buf.reviewing forever without this
  // how much of the previous pending text is kept so a hint split across
  // two PTY chunks is still seen. Must exceed the longest literal alternative in the
  // hint regex ("run this command", 16) — 64 > 16.
  const HINT_TAIL_CHARS = 64;

  const _getAutoApprovalBuffer = approvalBuffers.get;
  const _clearManualApprovalReview = approvalBuffers.clearManualReview;

  function _beginShadowRuntimeApproval(sessionId, input) {
    const buf = _getAutoApprovalBuffer(sessionId);
    const begun = shadowApprovalEpisodes.begin({ sessionId, ...input });
    buf.runtimeApproval = begun.episode;
    if (begun.superseded) {
      shadowApprovalEpisodes.settleEpisode(begun.superseded, {
        status: 'superseded',
        decision: 'new_prompt',
        decidedBy: 'provider-reconcile',
        source: input.source || 'shadow-approver:new-prompt',
      }).then((outcome) => {
        if (!outcome.ok) logger.warn('[runtime-approval] superseded shadow episode did not settle:', outcome.error);
      });
    }
    return begun;
  }

  const _settleShadowRuntimeApproval = createShadowRuntimeApprovalSettlement({
    buffers: autoApprovalBuffers,
    episodes: shadowApprovalEpisodes,
    approvalAgent,
    logger,
  });

  // Derive approver state from buffer flags (single source of truth)
  function _approverState(buf) {
    if (buf.reviewing) return 'reviewing';
    if (Date.now() < buf.cooldown) return 'cooldown';
    if (buf._workerPending) return 'processing';
    return 'watching';
  }

  // The once-at-a-time guard belongs to `runMemdaPermissionReconcileTick`
  // (still below in this file), not to the reconciliation block that moved to
  // server/approvals-reconcile.js — so it stays here, exactly where the tick reads it.
  let _memdaPermissionReconcileRunning = false;

  const {
    reconcileOrphanedMemdaPermissions: _reconcileOrphanedMemdaPermissions,
    reconcileTerminalMemdaRuntimeApprovalMirrors: _reconcileTerminalMemdaRuntimeApprovalMirrors,
    buildPermissionBridgeDoctorWithRuntimeEvidence: _buildPermissionBridgeDoctorWithRuntimeEvidence,
    memdaPermissionExpiryPushEnabled: _memdaPermissionExpiryPushEnabled,
    memdaClearOnCloseEnabled: _memdaClearOnCloseEnabled,
    clearMemdaParkedPermissions: _clearMemdaParkedPermissions,
  } = createApprovalReconcile({
    env, dbModule, sessions, readRequestControlOffThread, isMemdaPermissionTurnLive,
    closeMemdaPermissionsForClosedRun, resolveMemdaApprovalLifecycle, runtimeApprovals,
    runtimeWorkRegistry, completeRuntimeTurnRecord, reconcileTerminalMemdaRuntimeApprovalMirrorsLib,
    buildPermissionBridgeDoctor, broadcastToSession, broadcastRuntimeWorkState, memdaClient, logger,
  });

  function _broadcastApproverState(sessionId, state) {
    const session = sessions.get(sessionId);
    if (!session) return;
    if (state === 'cooldown') markMeaningfulActivity(session, 'approval', Date.now());
    const payload = JSON.stringify({ type: 'approver-state', sessionId, state });
    for (const client of session.clients) {
      if (client.readyState === 1) wsSend(client, payload);
    }
  }

  // --- Headless terminal worker message handler (approval detection) ---
  function _promptFingerprint(text, providerId) {
    try {
      const ctx = approvalAgent.parseApprovalContext(text, providerId);
      if (ctx && ctx.toolName) {
        return `${ctx.toolName}:${(ctx.command || '').slice(0, 200)}`;
      }
    } catch { /* fall through */ }
    return `text:${(text || '').slice(0, 500)}`;
  }

  // Dedup window — matches approval-agent.js DEDUP_WINDOW_MS. Protects against
  // the same prompt being detected multiple times during its on-screen lifetime
  // (multi-frame render, real-time + recheck both firing) WITHOUT permanently
  // blocking the same command from being prompted again later. Previously this
  // had no expiry, so re-running an identical `sed -n ... /path/to/file` after
  // the first was approved would silently drop the second prompt forever.
  const APPROVER_DEDUP_WINDOW_MS = 3000;

  // True when the content-detected approval provider is a DIFFERENT known agent
  // CLI than the one this session is actually running — i.e. the approval-shaped
  // text is the session's OUTPUT quoting another agent's prompt, not a live
  // prompt from its own CLI. Unknown/shell sessions are never treated as a
  // mismatch (they may legitimately launch any agent).
  function _approvalProviderForSession(sessionId, detectedProviderId) {
    const session = sessions.get(sessionId);
    if (!session) return { ok: false, reasonCode: 'session_not_found' };
    return resolveApprovalSessionProvider({
      authoritativeProviderId: providerIdForSession(session),
      observedProviderId: detectedProviderId,
      isRegistered: providerId => !!approvalProviders.getProvider(providerId),
    });
  }

  // throttled (60s/session/token) debug for early returns that
  // were previously silent — routine skips, no surface, just a diagnosable trail.
  const APPROVAL_DETECTION_DEBUG_THROTTLE_MS = 60000;
  function _throttledDetectionDebug(buf, throttleKey, sessionId, reasonToken, source) {
    const now = Date.now();
    if (buf[throttleKey] && now - buf[throttleKey] < APPROVAL_DETECTION_DEBUG_THROTTLE_MS) return;
    buf[throttleKey] = now;
    logger.log(`[shadow-approver] Skipping detection in session ${sessionId.slice(0, 8)} reason=${reasonToken} (via ${source})`);
  }

  function _handleApprovalDetection(sessionId, text, providerId, source) {
    // A hint, before any stand-down: approval-shaped output reached this session, so its screen is evaluated (never a verdict here).
    // Reconcile's own calls are not hints (they would schedule the evaluation that made them).
    if (typeof scheduleWaitEvaluation === 'function' && source !== 'reconcile' && source !== 'intent-resolved') scheduleWaitEvaluation(sessions.get(sessionId), 'approval-hint');
    const buf = _getAutoApprovalBuffer(sessionId);

    // Protocol-level approver owns this session — the PreToolUse hook decides every
    // tool call structurally. Stand down: do NOT scrape/keystroke. A widget on screen
    // here means the hook returned 'ask' (route to human), so injecting a keystroke
    // would defeat the escalation. (The parked request path resolves these.)
    if (_protocolApproverOwns(sessionId)) { _throttledDetectionDebug(buf, '_lastHookDisabledLogAt', sessionId, 'protocol_approver_owner', source); return; }

    // Already reviewing a prompt for this session — skip to avoid double-action
    if (buf.reviewing) { _throttledDetectionDebug(buf, '_lastAlreadyReviewingLogAt', sessionId, 'already_reviewing', source); return; }

    // Cross-provider gate: a session can only present approval prompts from its
    // OWN CLI. Content detection alone mis-fires when a session's OUTPUT quotes
    // another agent's approval format — e.g. a Claude session pasting Cursor's
    // "→ Run (once) (y)" / "Skip (esc or n)" gets detected as Cursor and the
    // Cursor approve key ("y") is typed into the agent (the "ghost y"). When the
    // session's real CLI is a known agent and differs from the detected provider,
    // this is approval-shaped output, not a live prompt — never act on it.
    const providerResolution = _approvalProviderForSession(sessionId, providerId);
    if (!providerResolution.ok) {
      if (!buf._lastCrossProviderLogAt || Date.now() - buf._lastCrossProviderLogAt > 30000) {
        buf._lastCrossProviderLogAt = Date.now();
        logger.log(`[shadow-approver] Ignoring approval-shaped output in session ${sessionId.slice(0, 8)} — ${providerResolution.reasonCode} detected=${providerId || 'unknown'} (via ${source})`);
      }
      return;
    }
    providerId = providerResolution.providerId;

    // Plan-approval gate (defense-in-depth): an ExitPlanMode "ready to proceed?"
    // prompt is the user's deliberate plan decision, not a tool permission. The
    // choice-gate below already classifies it as a choice, but plan approvals are
    // high-stakes (auto-pressing "1" = "Yes, and use auto mode" auto-runs the whole
    // plan), so guard explicitly: never auto-approve or banner a plan approval.
    if (approvalAgent.isPlanApprovalPrompt(text)) {
      if (!buf._lastPlanSkipLogAt || Date.now() - buf._lastPlanSkipLogAt > 30000) {
        buf._lastPlanSkipLogAt = Date.now();
        logger.log(`[shadow-approver] Ignoring plan approval (ExitPlanMode) in session ${sessionId.slice(0, 8)} — the user's plan decision is hands-off (via ${source})`);
      }
      // Hands-off from the approver, but NOT from rendering: drive the plan-card
      // convergence render + first-class Needs-You state so the card always shows.
      const planSession = sessions.get(sessionId);
      if (planSession && typeof planSession._planCardOnDetect === 'function') {
        try { planSession._planCardOnDetect(approvalAgent.planCardFingerprint(stripAnsi(text))); }
        catch { /* convergence is best-effort */ }
      }
      return;
    }

    // Choice gate: an AskUserQuestion-style multi-option menu is the agent asking the
    // USER to choose, not a tool-execution permission. It can still pass the live-prompt
    // gate above (its "↑/↓ to navigate · Esc to cancel" footer matches), but there is
    // nothing to auto-approve — running the verifier on it surfaces a bogus "Approval
    // needed" banner with the question's prose as the command, and the verifier's
    // free-text reasoning leaking into the banner. The canonical evaluator owns
    // approval-vs-choice (its multiChoiceMenu rule: a non-yes/no numbered menu with a
    // menu tell is a choice), so defer to it: never run the approver on a choice.
    try {
      const wsForApprover = evaluateWaitState({ providerId, viewportText: text });
      if (wsForApprover.kind === 'choice') {
        if (!buf._lastChoiceSkipLogAt || Date.now() - buf._lastChoiceSkipLogAt > 30000) {
          buf._lastChoiceSkipLogAt = Date.now();
          logger.log(`[shadow-approver] Ignoring choice/question menu in session ${sessionId.slice(0, 8)} — agent is asking the user, not requesting permission (via ${source})`);
        }
        // Hands-off from the approver, but NOT from rendering: drive the selection-card
        // convergence render so the AskUserQuestion menu's final frame is force-delivered
        // (render-only; the existing choice banner / idle-notify still owns the Needs-You).
        const choiceSession = sessions.get(sessionId);
        const choiceCard = choiceSession && selectionCardFpForSession(choiceSession, stripAnsi(text));
        if (choiceCard && choiceCard.fp && typeof choiceSession._planCardOnDetect === 'function') {
          try { choiceSession._planCardOnDetect(choiceCard.fp, choiceCard.reason); }
          catch { /* convergence is best-effort */ }
        }
        return;
      }
    } catch { /* classifier best-effort; fall through to the approver on error */ }

    // The registered provider is the sole write-admission authority. Generic
    // cursor/footer, wait-state, learned-rule, and AI classifiers remain useful
    // diagnostics, but none can turn an unknown frame into terminal input.
    const admittedInteraction = approvalAgent.classifyProviderInteraction(text, providerId);
    if (!admittedInteraction.valid || !admittedInteraction.context) {
      if (!buf._lastNotLiveLogAt || Date.now() - buf._lastNotLiveLogAt > 30000) {
        buf._lastNotLiveLogAt = Date.now();
        logger.log(`[shadow-approver] Provider declined approval admission in session ${sessionId.slice(0, 8)} reason=${admittedInteraction.reasonCode || 'unknown'} (via ${source})`);
      }
      return;
    }
    if (recoveredPromptRescueEnabled && recoveredPromptLiveSources.has(source)) {
      const liveSession = sessions.get(sessionId);
      if (liveSession && isLiveTerminalSession(liveSession)) {
        recoveredPromptRescueService.rememberLiveProviderInteraction(liveSession, {
          ...recoveredPromptCurrentTuple(liveSession),
          interaction: admittedInteraction.interaction,
        });
      }
    }

    // AI accuracy backstop (gate): on an ambiguous frame, never auto-press until the
    // intent is settled. Honor a cached verdict; if none yet, start the classification
    // and DEFER this pass (the 'approval' completion path re-triggers us; reconcile
    // handles choice/none). Disabled/timeout -> fall through to the structural approver.
    if (promptIntentEnabled() && source !== 'intent-resolved') {
      let amb = { ambiguous: false, reasons: [] };
      try { amb = promptIntent.assessAmbiguity({ providerId, viewportText: text }); } catch {}
      if (amb.ambiguous) {
        const ivFp = promptIntent.frameFingerprint(text);
        const cached = getPromptIntentCache().get(sessionId, ivFp);
        if (cached) {
          if (cached.intent === 'choice' || cached.intent === 'none') {
            logger.log(`[shadow-approver] Intent backstop: '${cached.intent}' — not an approval, skipping (session ${sessionId.slice(0, 8)})`);
            return;
          }
          // cached.intent === 'approval' or null(fallback) -> proceed with the approver.
        } else {
          // No verdict yet: classify and defer this pass (do not act on an ambiguous frame).
          startPromptIntentClassification(sessionId, ivFp, providerId, text, amb.reasons);
          _throttledDetectionDebug(buf, '_lastIntentPendingLogAt', sessionId, 'intent_pending', source);
          return;
        }
      }
    }

    const fingerprint = admittedInteraction.interaction.promptId;
    const evaluationInput = reviewEvaluationInput({ admittedInteraction, hold: buf.manualReview, policyRevision: approvalAgent.getApprovalBlocklistPolicyRevision() });
    const now = Date.now();

    // Escalated prompts are durable waits, not transient auto-approval attempts.
    // Once the same prompt has been routed to manual review, do not re-run the
    // AI/verifier every few seconds while the CLI is still showing that prompt.
    // The hold is cleared when the user sends input, a remote approval resolves
    // it, or a different prompt fingerprint appears.
    const reevaluatingHold = buf.manualReview?.fingerprint === fingerprint
      && reviewEvaluationChanged(buf.manualReview, evaluationInput);
    if (buf.manualReview?.fingerprint === fingerprint && !reevaluatingHold) {
      _clearPending(buf);
      buf.cooldown = Date.now() + APPROVER_POST_COOLDOWN_MS;
      return;
    }
    if (buf.manualReview && buf.manualReview.fingerprint !== fingerprint) {
      _settleShadowRuntimeApproval(sessionId, {
        status: 'expired',
        decision: 'superseded',
        decidedBy: 'provider-reconcile',
        source: `shadow-approver:${source || 'new-prompt'}`,
      });
      _clearManualApprovalReview(sessionId, 'new approval prompt');
    }

    // Dedup: skip only if it's THE SAME prompt we already handled within the
    // dedup window. Keyed by parsed tool+command (unique per command, unlike
    // the tail which collides). Outside the window, re-running an identical
    // command is a legitimate new approval, not a duplicate.
    if (!reevaluatingHold && buf._lastFingerprint
        && buf._lastFingerprint.value === fingerprint
        && (now - buf._lastFingerprint.ts) < APPROVER_DEDUP_WINDOW_MS) {
      logger.log(`[shadow-approver] Skipping duplicate approval in session ${sessionId.slice(0, 8)} (same fingerprint within ${APPROVER_DEDUP_WINDOW_MS}ms, via ${source})`);
      return;
    }

    logger.log(`[shadow-approver] Detected approval prompt in session ${sessionId.slice(0, 8)} (via ${source})`);
    buf.reviewing = true;
    _broadcastApproverState(sessionId, 'reviewing');
    dispatchMobileNotification(mobileNotifications.notifyApproval({
      sessionId,
      source: `approval-agent:${source}`,
    }));
    const session = sessions.get(sessionId);
    if (!session) { buf.reviewing = false; return; }
    const detectedAt = Date.now();
    session._waitingForInput = true;
    session._waitingForInputReason = 'approval';
    session._waitingForInputAt = detectedAt;
    session._waitingForInputMessage = deriveApprovalBannerLabel(providerId, text, stripAnsi(text).split('\n'), 'approval', text) || '';
    markServerSessionTurnClosed(session, detectedAt, 'approval-detected');
    markTerminalLifecycleChanged(session, 'waiting-for-input:approval'); try { registerShadowApprovalWait(waitStateSet, sessionId, session, fingerprint, detectedAt); } catch { /* non-fatal: the banner still shows; only the auto-clear is affected */ }
    const approvalContext = admittedInteraction.context || {};
    const { episode: runtimeEpisode } = _beginShadowRuntimeApproval(sessionId, {
      fingerprint,
      providerId: providerId || 'unknown',
      source: `shadow-approver:${source || 'unknown'}`,
      request: {
        adapter: providerId || 'unknown',
        source: `shadow-approver:${source || 'unknown'}`,
        fingerprint,
        toolName: approvalContext.toolName || providerId || '',
        prompt: approvalContext.command || session._waitingForInputMessage || stripAnsi(text).slice(0, 5000),
        riskLevel: 'medium',
        metadata: {
          providerId,
          liveConfirmed: true,
          source,
          label: session._waitingForInputMessage || '',
        },
      },
    });
    const runtimeEpisodeIdentity = Object.freeze({ approvalId: runtimeEpisode.approvalId, sessionId, fingerprint, providerId: admittedInteraction.interaction.providerId });
    const evaluationHumanGeneration = approvalAgent.humanInputGeneration(sessionId);
    buf.reviewingEpisode = runtimeEpisode;
    buf.reviewingHumanGeneration = evaluationHumanGeneration;
    const sid8 = String(sessionId).slice(0, 8); let lastPhase = ''; let raced = false; const evaluation = createReviewEvaluationRuntime({
      episode: runtimeEpisode, sessionId, fingerprint, buffer: buf, evaluationInput, humanInputGeneration: evaluationHumanGeneration,
      approvalAgent, episodes: shadowApprovalEpisodes, broadcast: broadcastToSession, dbModule, report: error => logger.warn(`[shadow-approver] stale held audit expiration failed: ${error.message}`),
      onStale: ({ phase, reason, payloadType }) => logger.log(`[shadow-approver] stale-capture session=${sid8} phase=${phase} reason=${reason} type=${payloadType || ''}`) });
    const checkPromise = approvalAgent.handleApprovalCheck(sessionId, session, text, evaluation.capture, providerId, headlessWorker, {
      expectedBlocklistPolicyRevision: evaluationInput.policyRevision, policyReevaluation: reevaluatingHold, runtimeEpisodeIdentity, trace: phase => { lastPhase = phase; }, onAttempt: a => recordSessionDiagnosticUncoalesced(sessionId, 'approval-attempt', { attempt: a.attempt, evidenceCode: a.evidenceCode, ...(a.diagnostic || {}) }),
      onEscalationLabel: e => recordSessionDiagnosticUncoalesced(sessionId, 'approval-escalation-label', e),
    }); // a never-settling check wedges buf.reviewing forever — race a hard deadline below
    checkPromise.then(async lateResult => { // F1: NEVER silent — logged, never acted on, even when identity is still current
      if (!raced) return;
      const lateStale = await evaluation.rejectIfStale(lateResult); const lateHandled = (lateResult !== null && typeof lateResult === 'object') ? !!lateResult.handled : !!lateResult;
      logger.log(`[shadow-approver] late-result session=${sid8} reason=${isApprovalReason(lateResult?.reasonCode) ? lateResult.reasonCode : 'legacy_boolean'} handled=${lateHandled} stale=${lateStale}`);
    }, lateErr => { if (raced) logger.error(`[shadow-approver] Error: session=${sid8} name=${lateErr?.name || 'Error'}`); }); // never a second result line
    let deadlineTimer; const deadline = new Promise(resolve => { deadlineTimer = setTimeout(() => resolve({ handled: false, reasonCode: 'check_timeout' }), APPROVER_CHECK_DEADLINE_MS); deadlineTimer.unref?.(); });
    Promise.race([checkPromise, deadline]).then(async result => {
        raced = true; clearTimeout(deadlineTimer);
        const priorManualReview = buf.manualReview; const stale = await evaluation.rejectIfStale(result);
        if (stale) { logger.log(`[shadow-approver] stale-result session=${sid8} phase=then reason=${stale} result=${isApprovalReason(result?.reasonCode) ? result.reasonCode : 'legacy_boolean'}`); return; }
        const released = shadowApprovalEpisodes.releaseTerminal(runtimeEpisode, result?.terminalEpisode);
        if (result?.preflightDiagnostics?.length) recordSessionDiagnostic(sessionId, 'approval-preflight', { samples: result.preflightDiagnostics });
        const approvalDecision = evaluation.decision;
        // {handled, reasonCode} on every path; a bare boolean (legacy) is wrapped.
        const isReasoned = result !== null && typeof result === 'object'; const handled = isReasoned ? !!result.handled : !!result;
        const reasonCode = isReasoned && isApprovalReason(result.reasonCode) ? result.reasonCode : 'legacy_boolean';
        const phaseSuffix = reasonCode === 'check_timeout' ? ` phase=${lastPhase || 'pre-decide'}` : ''; logger.log(`[shadow-approver] handleApprovalCheck result: session=${sid8} handled=${handled} reason=${reasonCode} evidence=${result?.terminalEpisode?.delivery?.reasonCode || ''} released=${released} consulted=${result?.consulted === true} (via ${source})${phaseSuffix}`);
        _recordApprovalObservation(sessionId, {
          providerId, rawDetected: true, hasApproval: true, rawText: text,
        }, {
          source, policyDecision: handled ? 'handled' : 'not_handled', keystrokeStatus: handled ? 'sent_or_escalated' : 'not_sent',
          reasonCode, ...(reasonCode === 'check_timeout' ? { gateReason: `phase=${lastPhase || 'pre-decide'}` } : {}) }); // own field, fixed vocabulary above untouched
        // A semantic prompt fingerprint supersedes an old warning (its runtime attempt is replaceable,
        // so an ID rotation only strips capability); a missing legacy groupKey is not proof.
        const priorAttention = approvalAttentionFrame(sessionId).state;
        if (priorAttention?.kind === 'delivery_blocked') {
          if (priorAttention.groupKey && priorAttention.groupKey !== fingerprint) {
            clearDeliveryBlockedAttention(sessionId, 'superseded-by-new-prompt');
          } else if (priorAttention.requestId && (released || priorAttention.requestId !== runtimeEpisode.approvalId)) {
            publishApprovalAttention(sessionId, {
              ...priorAttention, requestId: '', interactionId: '', actionable: false, actions: [],
            }, 'delivery-blocked:attempt-released');
          }
        }
        if (handled) {
          if (approvalDecision?.decision === 'escalated') {
            if (!await evaluation.validateEscalation({
              result, providerId,
              requestSnapshot: () => approvalAgent._requestHeadlessSnapshot(headlessWorker, sessionId),
              classify: approvalAgent.classifyProviderInteraction,
            })) return;
            broadcastToSession(sessionId, session, approvalDecision);
          }
          const replacementDecisionId = Number(approvalDecision?.decisionId || result?.decisionId) || 0;
          void supersedePriorManualReview({
            dbModule, priorHold: priorManualReview, replacementDecisionId, sessionId, fingerprint, report: error => logger.warn(`[shadow-approver] held audit supersession failed: ${error.message}`),
          });
          // (resolution (b)): a human/auto approval resolved the very prompt this chip
          // was raised for — clear it.
          clearDeliveryBlockedAttention(sessionId, 'handled');
          buf._lastFingerprint = { value: fingerprint, ts: Date.now() };
          buf.cooldown = Date.now() + APPROVER_POST_COOLDOWN_MS;
          _clearPending(buf); // discard accumulated data to prevent immediate re-trigger
          if (approvalDecision?.decision === 'escalated') {
            runtimeApprovals.stampEscalationReason?.(dbModule, approvalDecision, { approvalId: runtimeEpisode.approvalId, ctmSessionId: sessionId });
            // EM tier → one `lane.approval`, no owner card until the EM's window lapses.
            const raiseCard = () => {
              publishApprovalAttention(sessionId, {
                kind: 'pending_review',
                state: 'waiting',
                actionSurface: 'pending',
                label: approvalDecision.label || 'Approval',
                requestId: runtimeEpisode.approvalId,
                groupKey: approvalDecision.groupKey || '',
                reasonCode: approvalDecision.reasonCode || '',
                detail: reviewEvidenceDetail(approvalDecision),
                actions: ['reevaluate'],
                actionable: false,
                decisionRowId: replacementDecisionId || null,
              }, 'shadow-escalated');
              buf.manualReview = manualReviewHold({
                fingerprint, approvalId: runtimeEpisode.approvalId, decision: approvalDecision,
                evaluationInput, humanInputGeneration: evaluationHumanGeneration,
              });
              // Hand the durable manual-review wait to reconcile's single ownership registry; positive
              // moved-on evidence clears both the wait state and its runtime approval episode.
              try {
                const escLabel = approvalDecision.label || '';
                const escSession = sessions.get(sessionId);
                if (escSession) {
                  waitStateSet(sessionId, escSession, { fp: 'esc:' + escLabel, owner: 'escalation', raisedAt: Date.now() });
                  escSession._waitingForInput = true;
                  escSession._waitingForInputReason = 'approval';
                  escSession._waitingForInputAt = Date.now();
                  markTerminalLifecycleChanged(escSession, 'waiting-for-input:approval');
                }
              } catch (e) { /* non-fatal: the banner still shows; only the auto-clear is affected */ }
            };
            if (laneApprovals.routeLaneApproval({
              session, approvalId: runtimeEpisode.approvalId, verdict: approvalDecision, provider: 'codex', command: approvalDecision.command || approvalDecision.label || '',
              deliver: laneApprovals.codexApprovalDelivery({ resolver: humanApprovalResolver, sessionId, approvalId: runtimeEpisode.approvalId }),
              deps: { db: dbModule, router: laneEventRouter(), onTimeout: raiseCard, probe: () => approvalAttentionFrame(sessionId).state?.requestId === runtimeEpisode.approvalId },
            }).tier !== 'em') raiseCard();
          } else if (buf.manualReview) {
            _clearManualApprovalReview(sessionId, 'approval handled');
          }
          if (approvalDecision?.decision !== 'escalated') {
            _settleShadowRuntimeApproval(sessionId, {
              source: `shadow-approver:${source || 'unknown'}`,
              status: runtimeApprovals.approvalStatusFromDecision(approvalDecision?.decision || '', 'approved'),
              decision: approvalDecision?.decision || 'handled',
              decidedBy: approvalDecision?.decidedBy || 'approval-agent',
              metadata: {
                actionHash: approvalDecision?.actionHash || '',
                trace: approvalDecision?.trace || [],
                degraded: Boolean(approvalDecision?.degraded),
                scope: approvalDecision?.scope || 'once',
                policyProfile: approvalDecision?.policyProfile || '',
              },
            }, runtimeEpisode);
            clearServerWaitingForInput(sessionId, sessions.get(sessionId) || session);
          }
        } else {
          // `not_handled` means the provider still owns a live native prompt; it is not a terminal
          // approval outcome, so the episode stays pending until moved-on/supersede/resolve/timeout/
          // exit evidence closes it. Output accumulated during review is preserved for the final
          // live-screen recheck. A not-handled outcome with a human-facing
          // surface, while the prompt is still live on screen, is a delivery failure — not silence.
          // Reason codes with surface 'none' (auto-retryable, sub-second) never page a human,
          // and neither does 'log' (lib/approval-reason-codes.js: "Logged only; never a human-facing
          // surface" — legacy_boolean, provider_parse_failed, provider_not_approved): only 'chip'/
          // 'pending' reach a person, so those are exactly the surfaces that raise the chip.
          buf.cooldown = Date.now() + APPROVER_POST_COOLDOWN_MS;
          const surface = reasonSurface(reasonCode);
          if (surface === 'chip' || surface === 'pending') {
            publishApprovalAttention(sessionId, buildDeliveryBlockedAttention({
              reasonCode,
              label: session._waitingForInputMessage || 'Approval could not be delivered',
              requestId: runtimeEpisode.approvalId,
              groupKey: fingerprint,
              released,
              // A paused pending request needs its way out of pause, not retry.
              actions: reasonCode === 'auto_paused'
                ? ['approve_now', 'resume_auto']
                : ['approve_now', 'retry', 'pause_auto'],
            }), `delivery-blocked:${reasonCode}`);
          }
        }
      })
      .catch(err => {
        raced = true; clearTimeout(deadlineTimer); logger.error(`[shadow-approver] Error: session=${sid8} name=${err?.name || 'Error'}`); // log FIRST, name only (never err.message)
        if (!evaluation.identityIsCurrent()) return;
        _recordApprovalObservation(sessionId, {
          providerId,
          rawDetected: true,
          hasApproval: true,
          rawText: text,
        }, {
          source,
          policyDecision: 'error',
          keystrokeStatus: String(err.message || err).slice(0, 120),
        });
        _settleShadowRuntimeApproval(sessionId, {
          source: `shadow-approver:${source || 'unknown'}`,
          status: 'cancelled',
          decision: 'error',
          decidedBy: 'approval-agent',
          metadata: { error: String(err.message || err).slice(0, 500) },
        });
      })
      .finally(() => {
        if (buf.reviewingEpisode !== runtimeEpisode) {
          if (buf.deferredRuntimeClear?.episode === runtimeEpisode) buf.deferredRuntimeClear = null;
          return;
        }
        buf.reviewingEpisode = null;
        buf.reviewingHumanGeneration = null;
        buf.reviewing = false; if (buf.closeAfterReview) { buf.closeAfterReview = false; cleanAutoApprovalBuffer(sessionId); return; } // deferred by deferCloseDuringReview
        const deferredClear = buf.deferredRuntimeClear;
        if (deferredClear?.episode === runtimeEpisode) {
          buf.deferredRuntimeClear = null;
          _settleShadowRuntimeApproval(sessionId, deferredClear.patch, runtimeEpisode);
        }
        _broadcastApproverState(sessionId, _approverState(buf));
        if (buf.pending) _dispatchToVtermWorker(sessionId);
      });
  }
  // recovery path 3
  const _protocolApproverOwns = sessionId => { const session = sessions.get(sessionId); return !!(session && (session._approvalHookEnabled || session._codexApprovalProxyOwnsApprovals)); };
  function _handleApprovalRescueMiss(sessionId, msg, source) {
    const text = msg.rawText || msg.text || '';
    if (!text) return;
    // a hint, before any stand-down —
    // the same rule _handleApprovalDetection follows (:270). The protocol approver owns tool-call
    // approvals, never the screen: a vendor modal like Claude Code's auto-mode billing notice is
    // raised AFTER the hook already said allow, so returning here on ownership switched the eyes off
    // and the checked one-Enter auto-continue never ran (four lanes were held for a long stretch).
    // Nothing is keystroked here; reconcile decides.
    if (typeof scheduleWaitEvaluation === 'function') scheduleWaitEvaluation(sessions.get(sessionId), 'rescue-hint');
    const buf = _getAutoApprovalBuffer(sessionId);
    if (_protocolApproverOwns(sessionId)) { _throttledDetectionDebug(buf, '_lastHookDisabledLogAt', sessionId, 'protocol_approver_owner', source); return; }
    if (buf.reviewing) return;
    if (Date.now() < (buf.cooldown || 0)) return;
    const providerResolution = _approvalProviderForSession(sessionId, msg.providerId);
    if (!providerResolution.ok) {
      _recordApprovalObservation(sessionId, { ...msg, rawText: text }, {
        source, policyDecision: providerResolution.reasonCode, keystrokeStatus: 'not_sent',
      });
      return;
    }
    const providerId = providerResolution.providerId;
    // Rescue is not a second parser. The registered provider must issue the same
    // exact approval artifact required by the fast path before policy or AI runs.
    const admittedInteraction = approvalAgent.classifyProviderInteraction(text, providerId);
    if (!admittedInteraction.valid || !admittedInteraction.context) {
      _recordApprovalObservation(sessionId, {
        ...msg,
        rawDetected: !!msg.rawDetected || !!msg.rawText,
        hasApproval: false,
        rawText: text,
      }, {
        source,
        gateReason: msg.reason || msg.gateReason || '',
        policyDecision: `rescue_provider_rejected_${admittedInteraction.reasonCode || 'unknown'}`,
        keystrokeStatus: 'not_sent',
      });
      // Drift alarm: the screen is a live approval the rescuer refused to admit. If NO provider
      // recognizes it, the rejection itself is the drift signal — surface it here, not only on
      // the later choice branch (which the very same rejection makes unreachable).
      if (admittedInteraction.reasonCode === 'provider_unknown') _recordApprovalDrift(sessionId, approvalDrift.driftIfUnrecognized({ text, detectProvider: approvalProviders.detectProvider }));
      return;
    }
    // Fully hands-off on plan approvals (ExitPlanMode). The main path skips these
    // via the choice-gate below; the rescue net historically had no such gate, so
    // it engaged plan dialogs — pressed a key (auto-running the plan) and raised a
    // banner titled with plan prose. Never rescue a plan approval.
    if (approvalAgent.isPlanApprovalPrompt(text)) {
      if (!buf._lastPlanSkipLogAt || Date.now() - buf._lastPlanSkipLogAt > 30000) {
        buf._lastPlanSkipLogAt = Date.now();
        logger.log(`[shadow-approver] Ignoring plan approval (ExitPlanMode) in rescue path for session ${sessionId.slice(0, 8)} — the user's plan decision is hands-off (via ${source})`);
      }
      const planSession = sessions.get(sessionId);
      if (planSession && typeof planSession._planCardOnDetect === 'function') {
        try { planSession._planCardOnDetect(approvalAgent.planCardFingerprint(stripAnsi(text))); }
        catch { /* convergence is best-effort */ }
      }
      return;
    }

    // Same choice-gate as the main path (server.js _handleApprovalDetection): a
    // choice/question menu is the agent asking the USER to pick, not a missed
    // permission. The rescue net must defer to it, never auto-press or banner.
    try {
      const wsRescue = evaluateWaitState({ providerId, viewportText: text });
      if (wsRescue.kind === 'choice') {
        // Drift alarm: this is a LIVE menu the auto-approver is punting on (we already
        // passed the isLiveApprovalPrompt gate above). If NO provider recognized it yet
        // its options carry approval verbs, a provider that SHOULD have matched didn't —
        // i.e. the CLI changed its prompt UI. Record it so the miss is loud, not silent.
        _recordApprovalDrift(sessionId, approvalDrift.driftIfUnrecognized({ text, detectProvider: approvalProviders.detectProvider }));
        if (!buf._lastRescueChoiceSkipLogAt || Date.now() - buf._lastRescueChoiceSkipLogAt > 30000) {
          buf._lastRescueChoiceSkipLogAt = Date.now();
          logger.log(`[shadow-approver] Ignoring choice/question menu in rescue path for session ${sessionId.slice(0, 8)} — agent is asking the user, not a missed permission (via ${source})`);
        }
        const rescueSession = sessions.get(sessionId);
        const rescueCard = rescueSession && selectionCardFpForSession(rescueSession, stripAnsi(text));
        if (rescueCard && rescueCard.fp && typeof rescueSession._planCardOnDetect === 'function') {
          try { rescueSession._planCardOnDetect(rescueCard.fp, rescueCard.reason); }
          catch { /* convergence is best-effort */ }
        }
        return;
      }
    } catch { /* classifier best-effort; fall through to the rescue path on error */ }

    const session = sessions.get(sessionId);
    if (!session) return;

    logger.log(`[shadow-approver] evaluating rescue candidate session=${sessionId.slice(0, 8)} source=${source} reason=${msg.reason || msg.gateReason || ''}`);
    buf.reviewing = true;
    _broadcastApproverState(sessionId, 'reviewing');

    approvalRescueDispatch.dispatchApprovalRescue({
      sessionId,
      session,
      rawText: text,
      providerId,
      headlessWorker,
      broadcastFn: broadcastToSession,
      meta: {
        source,
        gateReason: msg.reason || msg.gateReason || '',
        rawDetected: !!msg.rawDetected,
        hintDetected: !!msg.hintDetected,
        rawText: text,
      },
    }).then(async result => {
      const handled = !!result?.handled;
      _recordApprovalObservation(sessionId, {
        ...msg,
        rawDetected: !!msg.rawDetected || !!msg.rawText,
        hasApproval: false,
        rawText: text,
      }, {
        source,
        gateReason: msg.reason || msg.gateReason || '',
        policyDecision: handled ? `rescue_${result.reason || 'handled'}` : `rescue_${result?.reason || 'ignored'}`,
        decidedBy: result?.decidedBy || '',
        keystrokeStatus: result?.outcome || result?.reason || '',
      });
      if (handled) {
        buf._lastFingerprint = { value: admittedInteraction.interaction.promptId, ts: Date.now() };
        buf.cooldown = Date.now() + APPROVER_POST_COOLDOWN_MS;
        _clearPending(buf);
        return;
      }

      // A failed/ambiguous attempt never re-enters through AI rule generation.
      // If the provider still owns a live approval, surface human review; unknown
      // frames were rejected before this point and remain diagnostic-only.
      if (admittedInteraction.valid) {
        _escalateUnresolvedApprovalToPending(
          sessionId,
          session,
          admittedInteraction.interaction,
          'CTM could not safely verify this provider approval — review the live prompt.',
        );
      }
    }).catch(err => {
      logger.error('[shadow-approver] rescue error:', err.message);
      _recordApprovalObservation(sessionId, {
        ...msg,
        rawDetected: !!msg.rawDetected || !!msg.rawText,
        hasApproval: false,
        rawText: text,
      }, {
        source,
        gateReason: msg.reason || msg.gateReason || '',
        policyDecision: 'rescue_error',
        keystrokeStatus: String(err.message || err).slice(0, 120),
      });
    }).finally(() => {
      buf.reviewing = false;
      _broadcastApproverState(sessionId, _approverState(buf));
      if (buf.pending) _dispatchToVtermWorker(sessionId);
    });
  }

  // A stuck permission prompt that the rescue net + AI refinement could NOT
  // auto-decide (e.g. the AI reviewer is unavailable / out of credits) used to
  // leave only a silent badge warning — neither auto-approved nor in the Pending
  // tab, so it was invisible to the user. Surface it as an escalated decision so it
  // appears in Pending for one-tap Whitelist/Block. Best-effort + deduped per
  // prompt so the 30s rescue scanner can't spam duplicate cards. Skips prompts we
  // can't parse into a real tool/command (no junk cards).
  const _rescueEscalatedSeen = new Map(); // `${sessionId}::${signature}` -> ts
  const RESCUE_ESCALATE_COOLDOWN_MS = 10 * 60 * 1000;
  function _escalateUnresolvedApprovalToPending(sessionId, session, interaction, note) {
    const validation = approvalAdmission.validateProviderInteraction(interaction);
    if (!validation.valid || interaction.kind !== 'approval') return false;
    const context = approvalAdmission.getProviderInteractionContext(interaction);
    if (!context || (!context.command && (!context.toolName || context.toolName === 'Unknown'))) return false;
    const signature = approvalAgent.normalizeCommandSignature(context.toolName, context.command);
    const key = `${sessionId}::${interaction.promptId}`;
    const now = Date.now();
    const last = _rescueEscalatedSeen.get(key);
    if (last && now - last < RESCUE_ESCALATE_COOLDOWN_MS) return false;
    _rescueEscalatedSeen.set(key, now);
    let parts = {};
    try { parts = approvalAgent.escalationCommandParts(context) || {}; } catch { parts = {}; }
    const reasoning = note || 'CTM could not auto-decide this prompt — review.';
    try {
      void Promise.resolve(dbModule.addApprovalDecision({
        sessionId,
        toolName: context.toolName,
        commandSummary: parts.title || context.toolName,
        fullContext: (context.fullContext || '').slice(0, 2000),
        warning: context.warning,
        decision: 'escalated',
        reasoning,
        decidedBy: 'rescue-unresolved',
        riskLevel: 'medium',
        commandSignature: parts.signature || signature,
        permissionContextId: interaction.promptId,
        actionHash: interaction.approval.actionDigest,
      })).catch((e) => logger.error('[shadow-approver] rescue-escalate DB error:', e.message));
    } catch (e) {
      logger.error('[shadow-approver] rescue-escalate DB error:', e.message);
      return false;
    }
    try {
      broadcastToSession(sessionId, session, {
        type: 'approval-decision',
        sessionId,
        decision: 'escalated',
        decidedBy: 'rescue-unresolved',
        label: parts.title || context.toolName,
        reasoning,
        riskLevel: 'medium',
        command: (context.command || '').slice(0, 500),
        warning: context.warning,
      });
    } catch { /* broadcast best-effort */ }
    logger.log(`[shadow-approver] Escalated unresolved prompt to Pending (session ${sessionId.slice(0, 8)}, tool=${context.toolName})`);
    return true;
  }

  // ── AI-backed stuck-permission rescue ──────────────────────────────────────
  // Safety net for approval prompts the deterministic detector parsed but did not
  // resolve (a "soft miss" — e.g. an unknown prompt shape that parsed to an
  // Unknown tool, or a parser/gate bug): a session sits blocked on permission with
  // no keystroke and no escalation. The real-time worker path only fires on a hard
  // gate-miss, so these slip through. Here the session-review LLM acts as the
  // DETECTOR — it reads the terminal tail and confirms "waiting for permission" —
  // and we route the confirmed case into the existing AI-refinement rescue
  // (_handleApprovalRescueMiss → handleMiss learns the shape, then re-runs the
  // SAFE decision flow: low-risk auto-approves, high-risk escalates → banner).
  const AI_STUCK_PERMISSION_SCAN_MS = 30000;
  const AI_STUCK_PERMISSION_MIN_IDLE_MS = 45000;          // prompt has sat this long
  const AI_STUCK_PERMISSION_COOLDOWN_MS = 10 * 60 * 1000; // per-prompt re-AI/refine cooldown
  const _aiStuckPermissionSeen = new Map(); // `${sessionId}::${fingerprint}` -> ts

  function _aiStuckPermissionSystemPrompt() {
    return [
      'A CTM coding session has stopped and the text below is the bottom of its terminal.',
      'Decide if the session is BLOCKED waiting for the user to answer a permission/approval prompt',
      '— e.g. "Do you want to ...?", "Allow ...?", a numbered Yes/No/Allow choice, or "Press enter to confirm".',
      'It is true ONLY if such a prompt is the current, active, bottom-of-screen interactive prompt',
      '(a selection cursor or an "Esc to cancel"-style footer is present) — never for historical text.',
      'Return only compact JSON: {"waitingForPermission": true|false, "confidence": "low|medium|high"}.',
    ].join(' ');
  }

  async function _aiConfirmWaitingForPermission(tailText) {
    const result = await generateSessionSummaryWithMemdaProvider({
      turnsText: String(tailText || '').slice(-3000),
      sysPrompt: _aiStuckPermissionSystemPrompt(),
      maxTokens: 40,
      task: 'permission-wait-detect',
    });
    if (!result?.text) return false;
    try {
      const m = result.text.match(/\{[\s\S]*\}/);
      const parsed = m ? JSON.parse(m[0]) : null;
      return !!(parsed && parsed.waitingForPermission === true && parsed.confidence !== 'low');
    } catch { return false; }
  }

  // recovery path 4 (LLM-driven)
  async function _aiRescueStuckPermissionWaits() {
    if (underTransientLoadSurge()) return;
    const now = Date.now();
    await forEachAsyncSliced([...sessions], async ([sessionId, session]) => {
      try {
        if (!session || session.type === 'memda' || session._exited || session._intentionalKill) return;
        const status = standupLiveStatusForSession(session, now);
        if (status === 'running' || status === 'resuming') return;
        // Approver actively reviewing or just acted? leave it alone.
        const buf = autoApprovalBuffers.get(sessionId);
        if (buf && (buf.reviewing || (buf.cooldown && now < buf.cooldown))) return;
        // Prompt has to have sat quietly for a while (not mid-render).
        const lastPty = Number(session.lastPtyActivity) || 0;
        if (lastPty && (now - lastPty) < AI_STUCK_PERMISSION_MIN_IDLE_MS) return;
        const tail = loadScrollbackTail(sessionId, 16384);
        if (!tail) return;
        const clean = stripAnsi(tail);
        if (!approvalAgent.isLiveApprovalPrompt(clean)) return;
        const fp = _promptFingerprint(clean, session._providerId || '');
        // Already escalated/pinned for manual review? the approver handled it.
        if (buf?.manualReview?.fingerprint === fp) return;
        const seenKey = `${sessionId}::${fp}`;
        if (_aiStuckPermissionSeen.has(seenKey) && (now - _aiStuckPermissionSeen.get(seenKey)) < AI_STUCK_PERMISSION_COOLDOWN_MS) return;
        _aiStuckPermissionSeen.set(seenKey, now);
        // The session-review LLM is the detector.
        const confirmed = await _aiConfirmWaitingForPermission(clean);
        if (!confirmed) return;
        logger.log(`[shadow-approver] AI detected stuck permission wait session=${sessionId.slice(0, 8)} — routing to refinement`);
        _handleApprovalRescueMiss(sessionId, {
          sessionId,
          rawText: clean,
          providerId: session._providerId || '',
          reason: 'ai-stuck-permission',
          gateReason: 'ai-stuck-permission',
          rawDetected: true,
          hintDetected: true,
        }, 'ai-stuck-rescue');
      } catch (e) {
        logger.warn(`[shadow-approver] ai-stuck-rescue error session=${String(sessionId).slice(0, 8)}: ${e.message}`);
      }
    }, {
      sliceMs: getBroadcastBuildSliceMs(),
      shouldStop: underTransientLoadSurge,
    });
    if (_aiStuckPermissionSeen.size > 500) {
      await forEachAsyncSliced([..._aiStuckPermissionSeen], ([k, ts]) => {
        if ((now - ts) > AI_STUCK_PERMISSION_COOLDOWN_MS) _aiStuckPermissionSeen.delete(k);
      }, { sliceMs: getBroadcastBuildSliceMs() });
    }
  }

  // --- approval-capture debug stream (APPROVAL_DEBUG_CAPTURE only) ---
  const _captureStreams = new Map();
  function _captureRawPty(sessionId, data) {
    if (!env.APPROVAL_DEBUG_CAPTURE) return;
    let stream = _captureStreams.get(sessionId);
    if (!stream) {
      const fs = require('fs');
      const capturePath = path.join(tmpRoot({ dataDir: getDataDir() }), `approval-capture-${sessionId.slice(0, 8)}-${Date.now()}.raw`);
      stream = fs.createWriteStream(capturePath, { flags: 'a' });
      _captureStreams.set(sessionId, stream);
      logger.log(`[approval-capture] Writing PTY data to ${capturePath}`);
    }
    stream.write(data);
  }

  // a buffer's pending text is only consumed by a dispatch or dropped
  // wholesale; whenever that happens the latched hint and the boundary tail go with
  // it, so the next chunk starts a fresh scan instead of re-testing discarded text.
  function _clearPending(buf) {
    buf.pending = '';
    buf.hinted = false;
    buf.hintTail = '';
  }

  function _dispatchToVtermWorker(sessionId) {
    const buf = autoApprovalBuffers.get(sessionId);
    if (!buf || !buf.pending || buf._workerPending || buf.reviewing) return;
    const needsProviderReconcile = !!buf.runtimeApproval && !buf.manualReview;
    // read the latched hint instead of re-scanning the whole pending
    // buffer (up to 16 KB) here as well as per chunk.
    if (!buf.hinted && !needsProviderReconcile) {
      // This buffer is only for approval detection. Once a prior safety-net
      // recheck has returned no approval, do not keep chaining expensive full
      // screen scans for ordinary streaming output. An unresolved shadow
      // approval is the exception: after user input releases the manual hold,
      // the provider's normal "Working" redraw is positive moved-on evidence
      // even though it contains no approval keywords.
      _clearPending(buf);
      return;
    }
    const now = Date.now();
    if (now - buf.lastCheck < APPROVER_CHECK_INTERVAL_MS || now < buf.cooldown) {
      // Can't dispatch yet due to throttle — ensure a deferred timer is set so
      // pending data is not stranded. This fixes a race where the worker returns
      // hasApproval=false while new data (the approval prompt) has accumulated,
      // and the chain call here hits the throttle with no timer to retry.
      if (!buf.deferredTimer) {
        const delay = now < buf.cooldown
          ? buf.cooldown - now + 100
          : Math.max(50, APPROVER_CHECK_INTERVAL_MS - (now - buf.lastCheck) + 50);
        buf.deferredTimer = setTimeout(() => {
          buf.deferredTimer = null;
          _dispatchToVtermWorker(sessionId);
        }, delay);
      }
      return;
    }
    if (buf.deferredTimer) { clearTimeout(buf.deferredTimer); buf.deferredTimer = null; }
    buf.lastCheck = now;
    buf._workerPending = true;
    const data = buf.pending;
    _clearPending(buf);
    _captureRawPty(sessionId, data);
    // Use 'recheck' instead of 'feed' — the direct PTY feed (in ptyProcess.onData)
    // already keeps the headless terminal current. We just need to re-evaluate the
    // screen for approval patterns. This avoids double-feeding and ensures requestId
    // is present so the worker sends a feed-result response.
    headlessWorker.postMessage({ type: 'recheck', sessionId, requestId: `approval-${Date.now()}` });
  }

  function _approvalOutputHasHint(text) {
    if (!text) return false;
    return /do you want|proceed|approve|approval|permission|allow|\byes\b|\bno\b|run this command|bash|edit|tool use|❯|1\.\s*yes|2\.\s*no/i.test(String(text));
  }

  function checkAutoApproval(sessionId, session, data) {
    if (!sessionPolicy(session).humanAttention) return;
    // Accumulate output — the expensive VTermScreen work happens in the worker thread
    const buf = _getAutoApprovalBuffer(sessionId);
    // an empty pending buffer retains nothing from before, so a latched
    // hint or boundary tail can only belong to text that was dispatched or dropped —
    // including clears done outside this module (e.g. server/parts/13-remote-terminal.js
    // on a finished remote approval response). Start the scan clean rather than letting
    // a stale latch dispatch for text the buffer no longer holds.
    if (!buf.pending) { buf.hinted = false; buf.hintTail = ''; }
    // test the hint regex on the last HINT_TAIL_CHARS of the previous
    // pending text plus this chunk only — never the whole pending buffer, which used
    // to be re-scanned (up to 16 KB) on every PTY chunk. A hit latches buf.hinted
    // until the buffer is dispatched or cleared, so a hint seen in any chunk keeps
    // the buffer dispatch-worthy even after older text is sliced away. The 64-char
    // tail (longer than the regex's longest alternative, "run this command" = 16)
    // keeps a hint split across a chunk boundary detectable.
    buf.hinted = !!buf.hinted || _approvalOutputHasHint((buf.hintTail || '') + data);
    buf.hintTail = ((buf.hintTail || '') + data).slice(-HINT_TAIL_CHARS);
    buf.pending += data;
    if (buf.pending.length > 16384) buf.pending = buf.pending.slice(-8192);
    const needsProviderReconcile = !!buf.runtimeApproval && !buf.manualReview;
    if (!buf.hinted && !needsProviderReconcile) return;

    const now = Date.now();
    if (now - buf.lastCheck < APPROVER_CHECK_INTERVAL_MS || now < buf.cooldown || buf.reviewing || buf._workerPending) {
      if (!buf.deferredTimer && buf.pending && !buf.reviewing && !buf._workerPending) {
        const delay = now < buf.cooldown
          ? buf.cooldown - now + 100
          : Math.max(100, APPROVER_DEFERRED_BASE_MS - (now - buf.lastCheck));
        buf.deferredTimer = setTimeout(() => {
          buf.deferredTimer = null;
          _dispatchToVtermWorker(sessionId);
        }, delay);
      }
      return;
    }
    if (buf.deferredTimer) { clearTimeout(buf.deferredTimer); buf.deferredTimer = null; }
    _dispatchToVtermWorker(sessionId);
  }

  // Clean up buffers when sessions exit
  function cleanAutoApprovalBuffer(sessionId) {
    const buf = autoApprovalBuffers.get(sessionId);
    if (deferCloseDuringReview(buf, shadowApprovalEpisodes, sessionId)) return;
    _settleShadowRuntimeApproval(sessionId, {
      status: 'expired',
      decision: 'session_closed',
      decidedBy: 'session-lifecycle',
      source: 'shadow-approver:session-close',
    });
    shadowApprovalEpisodes.remove(sessionId);
    if (buf?.deferredTimer) clearTimeout(buf.deferredTimer);
    autoApprovalBuffers.delete(sessionId);
    // Note: headless terminal is NOT destroyed here — it stays alive for snapshots
    // until the session is fully removed from the sessions Map (e.g., on tab close
    // or CTM restart). The headless worker's destroy is called from handleKill/session cleanup.
    approvalAgent.clearSessionDedup(sessionId);
    // Clean up debug ring + PTY capture stream
    approverDebugRings.delete(sessionId);
    const stream = _captureStreams.get(sessionId);
    if (stream) { stream.end(); _captureStreams.delete(sessionId); }
  }

  // recovery path 5. Watchdog: periodically sweep all sessions for stranded pending
  // data. Catches edge cases where macOS App Nap throttles setTimeout callbacks
  // (idle system), or where a deferred timer was never set due to race conditions.
  async function _runApproverWatchdogSweep() {
    if (underTransientLoadSurge()) return;
    const entries = [...autoApprovalBuffers.entries()];
    await buildSlicedPayloads(entries, ([sessionId, buf]) => {
      requestChangedPolicyRecheck({
        buffer: buf, sessionId, policyRevision: buf.manualReview && approvalAgent.getApprovalBlocklistPolicyRevision(),
        postMessage: message => headlessWorker.postMessage(message), report: error => logger.warn(`[shadow-approver] policy recheck dispatch failed session=${sessionId.slice(0, 8)}: ${error.message}`),
      });
      if (buf.pending && !buf._workerPending && !buf.reviewing && !buf.deferredTimer) {
        const now = Date.now();
        if (now - buf.lastCheck >= APPROVER_CHECK_INTERVAL_MS && now >= buf.cooldown) {
          _dispatchToVtermWorker(sessionId);
        }
      }
      return null;
    }, {
      sliceMs: getBroadcastBuildSliceMs(),
      runSlice: fn => perfTracker.runSyncProbed('timer:approver-watchdog', fn),
    });
  }

  // Per-row sweep failures are reported through `report:` — same shape as
  // _reconcileTerminalMemdaRuntimeApprovalMirrors's `report` below — so a
  // validation/transition/recorder failure on one row is observable instead of
  // silently dropped into `result.errors` and never looked at again. Throttled
  // 60s per session-prefix, matching _recordApprovalDrift's dedup above: a
  // stuck row would otherwise re-report on every reconcile tick.
  const _sweepFailureWarnDedup = new Map(); // `${sessionPrefix}:${reasonCode}` -> ts
  function _reportSweepFailure(entry) {
    const sessionPrefix = String(entry?.sessionPrefix || '');
    const reasonCode = String(entry?.reasonCode || 'unknown');
    const now = Date.now();
    const key = `${sessionPrefix}:${reasonCode}`;
    if (now - (_sweepFailureWarnDedup.get(key) || 0) < 60_000) return;
    _sweepFailureWarnDedup.set(key, now);
    if (_sweepFailureWarnDedup.size > 500) {
      for (const [k, ts] of _sweepFailureWarnDedup) if (now - ts > 300_000) _sweepFailureWarnDedup.delete(k);
    }
    logger.warn(`[pty-sweep] row failed to terminalize session=${sessionPrefix} reason=${reasonCode}`);
  }

  // --- recurring wiring (armed explicitly by server.js at the original call site) ---
  let _lastMemdaPermissionReconcileFailureMessage = '';
  // readOffThread is forwarded to runMemdaPermissionForwardingAndPtySweep, which
  // defaults it to the real off-thread reader; tests inject a fake.
  async function runMemdaPermissionReconcileTick({ reconcileForwardingMemdaPermissions, track, readOffThread }) {
    if (_memdaPermissionReconcileRunning) return;
    _memdaPermissionReconcileRunning = true;
    try {
      await runMemdaPermissionForwardingAndPtySweep({ dbModule, memdaClient, sessions, runtimeApprovals, report: _reportSweepFailure, reconcileForwardingMemdaPermissions, readOffThread });
      await _reconcileOrphanedMemdaPermissions();
      await _reconcileTerminalMemdaRuntimeApprovalMirrors();
      _lastMemdaPermissionReconcileFailureMessage = '';
    } catch (error) {
      const message = String(error?.message || error);
      try { track?.('memda-permission-reconcile-failed', { error: message }); } catch { /* expected: telemetry must never mask the reconcile failure it is reporting */ }
      if (message !== _lastMemdaPermissionReconcileFailureMessage) {
        logger.error('[memda-permission] forwarding reconciliation failed:', message);
        _lastMemdaPermissionReconcileFailureMessage = message;
      }
    } finally {
      _memdaPermissionReconcileRunning = false;
    }
  }

  return {
    // shadow-approver bookkeeping
    // Exposed as the raw Map (not just accessor wrappers) because server.js still
    // has ~13 external call sites that read/mutate buffer fields directly (e.g.
    // `buf.manualReview = null`) or iterate all buffers — same shared Map identity
    // as before the move, just owned by this module now.
    autoApprovalBuffers,
    getAutoApprovalBuffer: _getAutoApprovalBuffer,
    isBufferReviewing: (sessionId) => !!autoApprovalBuffers.get(sessionId)?.reviewing,
    recordApprovalAdmissionTelemetry: _recordApprovalAdmissionTelemetry,
    recordApprovalObservation: _recordApprovalObservation,
    // entry points called from server.js's headlessWorker message dispatcher / PTY feed
    handleApprovalDetection: _handleApprovalDetection,
    handleApprovalRescueMiss: _handleApprovalRescueMiss,
    promptFingerprint: _promptFingerprint,
    approvalProviderForSession: _approvalProviderForSession,
    checkAutoApproval,
    cleanAutoApprovalBuffer,
    dispatchToVtermWorker: _dispatchToVtermWorker,
    captureRawPty: _captureRawPty,
    approvalOutputHasHint: _approvalOutputHasHint,
    broadcastApproverState: _broadcastApproverState,
    approverState: _approverState,
    settleShadowRuntimeApproval: _settleShadowRuntimeApproval,
    clearManualApprovalReview: _clearManualApprovalReview,
    requestManualReviewReevaluation: input => requestManualReviewReevaluation({
        ...input, getSession: deps.getSession, buffers: autoApprovalBuffers, approvalAgent, providerIdForSession,
        attentionFrame: approvalAttentionFrame, currentEpisode: shadowApprovalEpisodes.current, handleDetection: _handleApprovalDetection,
      }),
    recordApprovalDrift: _recordApprovalDrift,
    escalateUnresolvedApprovalToPending: _escalateUnresolvedApprovalToPending,
    // the 5 recovery paths
    reconcileOrphanedMemdaPermissions: _reconcileOrphanedMemdaPermissions,
    reconcileTerminalMemdaRuntimeApprovalMirrors: _reconcileTerminalMemdaRuntimeApprovalMirrors,
    // (handleApprovalRescueMiss above is recovery path 3)
    aiRescueStuckPermissionWaits: _aiRescueStuckPermissionWaits,
    runApproverWatchdogSweep: _runApproverWatchdogSweep,
    // recovery wiring helper + doctor
    runMemdaPermissionReconcileTick,
    buildPermissionBridgeDoctorWithRuntimeEvidence: _buildPermissionBridgeDoctorWithRuntimeEvidence,
    memdaPermissionExpiryPushEnabled: _memdaPermissionExpiryPushEnabled,
    memdaClearOnCloseEnabled: _memdaClearOnCloseEnabled,
    clearMemdaParkedPermissions: _clearMemdaParkedPermissions,
    // constants some external callers may want (kept for parity/debug endpoints)
    APPROVER_DEBUG_RING_SIZE,
    approverDebugRings, pushDebugSnapshot: _pushDebugSnapshot,
    APPROVER_WATCHDOG_INTERVAL_MS,
    AI_STUCK_PERMISSION_SCAN_MS,
    APPROVER_POST_COOLDOWN_MS,
  };
}

// (stale server-side approval wait after a released, not-stable detection). Detection PROVED an
// approval prompt on the session's screen, so the wait it sets in the session fields must be registered in
// the ONE wait-state ownership registry (server/parts/30-wait-state.js, owner 'shadow-approver'). Without
// it the flags were set with no owner record, and when the check then released `handled=false
// reason=prompt_not_stable` the "the provider still owns a live native prompt" branch left them
// set with nothing able to clear them: reconcile's clear branch needs a registry entry, and its stale-idle
// skip never looked at the session again — so a session refused every automated delivery
// with `session_waiting_for_approval` for a long stretch until a CTM restart. The escalation path's later
// waitStateSet still replaces this entry (owner 'escalation'). Module scope (not inside the frozen
// _handleApprovalDetection) so the call site costs that function no lines.
function registerShadowApprovalWait(waitStateSet, sessionId, session, fingerprint, detectedAt) {
  if (typeof waitStateSet !== 'function') return;
  waitStateSet(sessionId, session, { fp: 'shadow:' + fingerprint, owner: 'shadow-approver', raisedAt: detectedAt });
}

module.exports = { createApprovals };
