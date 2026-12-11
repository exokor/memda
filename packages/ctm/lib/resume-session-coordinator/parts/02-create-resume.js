'use strict';
const S = require('../state');
const recordClassify = require('./01-record-classify');
const stripAnsi = require('strip-ansi');
const CLASSIFY_RETRY_MAX_ATTEMPTS = 8;
const UNREADABLE_VIEWPORT_MAX_MS = 45_000;



function createResumeSessionCoordinator(options = {}) {
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const setTimer = typeof options.setTimeout === 'function' ? options.setTimeout : setTimeout;
  const clearTimer = typeof options.clearTimeout === 'function' ? options.clearTimeout : clearTimeout;
  const getCurrentSession = typeof options.getCurrentSession === 'function'
    ? options.getCurrentSession
    : () => null;
  const getViewportText = typeof options.getViewportText === 'function'
    ? options.getViewportText
    : async () => '';
  const publish = typeof options.publish === 'function' ? options.publish : () => {};
  const recordDiagnostic = typeof options.recordDiagnostic === 'function'
    ? options.recordDiagnostic
    : () => {};
  const terminate = typeof options.terminate === 'function' ? options.terminate : () => {};
  const clearResumeLoading = typeof options.clearResumeLoading === 'function'
    ? options.clearResumeLoading
    : () => {};
  const hasRuntimeProgress = typeof options.hasRuntimeProgress === 'function'
    ? options.hasRuntimeProgress
    : () => false;
  const probeForEvidence = typeof options.probeForEvidence === 'function'
    ? options.probeForEvidence
    : () => false;
  const noByteMs = Math.max(1, Number(options.noByteMs) || 15_000);
  const noByteScaler = typeof options.noByteScaler === 'function' ? options.noByteScaler : null;
  const unreadableViewportMaxMs = Math.max(
    100,
    Number(options.unreadableViewportMaxMs) || UNREADABLE_VIEWPORT_MAX_MS,
  );
  const quietMs = Math.max(1, Number(options.quietMs) || 120_000);
  const safetyMs = Math.max(1, Number(options.safetyMs) || 10 * 60_000);
  const settleMs = Math.max(0, Number(options.settleMs) || 80);
  // Backoff for the classify-retry effect — an unknown/unreadable classification
  // re-arms the shared 'classify' timer slot instead of leaving the attempt with no armed
  // deadline. Doubles each retry, capped at classifyRetryMaxMs, and stops after
  // CLASSIFY_RETRY_MAX_ATTEMPTS retries (the quiet/safety watchdogs remain the backstop).
  const classifyRetryMs = Math.max(1, Number(options.classifyRetryMs) || 250);
  const classifyRetryMaxMs = Math.max(classifyRetryMs, Number(options.classifyRetryMaxMs) || 2000);
  const terminalClearMs = Math.max(0, Number(options.terminalClearMs) || 0);
  const viewportReadiness = options.viewportReadiness !== false;
  const inputReadinessEnabled = options.inputReadinessEnabled !== false;
  const watchdogsEnabled = options.watchdogsEnabled !== false;
  const viewportReadGuard = options.viewportReadGuard !== false;
  const evidenceProbeEnabled = options.evidenceProbeEnabled !== false
    && S.resumeEvidenceProbeEnabled(options.env || process.env);
  const probeTelemetryEnabled = options.probeTelemetryEnabled !== false
    && S.resumeProbeTelemetryEnabled(options.env || process.env);
  const probeEscalationEnabled = options.probeEscalationEnabled !== false
    && S.resumeProbeEscalationEnabled(options.env || process.env);
  const probeResponseWindowMs = Math.max(
    1,
    Number(options.probeResponseWindowMs) || S.PROBE_RESPONSE_WINDOW_MS,
  );
  // Default false (CTM_RESUME_WATCHDOG_KILL unset/'0') = mark-only. true ('=1') restores the
  // old unconditional kill-on-deadline behavior; threaded into QUIET/SAFETY deadline events as
  // `forceKill` for the pure reducer in resume-attempt-state.js to act on.
  const watchdogKillEnabled = options.watchdogKillEnabled === true;
  // PROMPT_VACATED evaluation. Both probes must be present for the feature to evaluate at
  // all — a coordinator wired without them (e.g. an older caller, or a test that doesn't care about
  // it) behaves byte-identically to before.
  const activelyGeneratingProbe = typeof options.activelyGenerating === 'function'
    ? options.activelyGenerating
    : null;
  const menuPresentProbe = typeof options.menuPresent === 'function'
    ? options.menuPresent
    : null;
  const clearWaitCard = typeof options.clearWaitCard === 'function' ? options.clearWaitCard : null;
  const onRecoveredPromptCandidate = typeof options.onRecoveredPromptCandidate === 'function'
    ? options.onRecoveredPromptCandidate
    : null;
  const promptVacateEnabled = options.promptVacateEnabled !== false
    && !!(activelyGeneratingProbe && menuPresentProbe);
  const activeById = new Map();

  function scaledDeadlineMs(_session, baseMs) {
    return baseMs;
  }

  // A flat no-byte budget would declare a still-loading transcript as
  // "produced no terminal output". The
  // scaler is INJECTED (server.js supplies lib/resume-firstbyte-budget.js) so this module stays
  // pure and the quiet/safety deadlines are deliberately NOT scaled — only first-byte is about
  // how much history the agent has to read. A scaler may only ever RAISE the budget.
  function noByteDeadlineMs(session) {
    const baseMs = scaledDeadlineMs(session, noByteMs, 1.25);
    if (!noByteScaler) return baseMs;
    const scaled = Number(noByteScaler(session, baseMs));
    return Number.isFinite(scaled) && scaled > baseMs ? scaled : baseMs;
  }

  // getViewportText may return a plain string (legacy/tests) or { ok, text, reason }. Only the
  // richer form can report "the read failed"; a bare string is trusted as a real observation.
  async function readViewport(session) {
    let raw = null;
    let read = null;
    try {
      raw = await getViewportText(session.id, session);
    } catch {
      read = { ok: false, text: '', reason: 'threw' };
    }
    if (!read) {
      read = (raw && typeof raw === 'object')
        ? {
          ok: raw.ok !== false,
          text: String(raw.text || ''),
          reason: String(raw.reason || ''),
          seedProvenance: String(raw.seedProvenance || 'unknown'),
          writesPending: raw.writesPending === true,
          liveBytesSinceSeed: Math.max(0, Number(raw.liveBytesSinceSeed) || 0),
          echoedThroughInputSeq: Math.max(0, Number(raw.echoedThroughInputSeq) || 0),
          readinessText: Object.prototype.hasOwnProperty.call(raw, 'readinessText')
            ? String(raw.readinessText || '')
            : String(raw.text || ''),
        }
        : { ok: true, text: String(raw || ''), readinessText: String(raw || ''), reason: '' };
    }
    // Remembered so a terminal verdict can name the unreadable mirror instead of blaming the agent.
    session._resumeViewportUnreadableReason = read.ok ? '' : read.reason;
    // Stamped here, not in one deadline handler, so the clock covers EVERY reader — the classifier
    // path exhausts its own 5 retries first and then arms nothing, so counting only quiet-deadline
    // reads would never see how long the mirror had already been unreadable.
    if (!read.ok || read.writesPending === true) {
      session._resumeViewportUnsettledSince = Number(session._resumeViewportUnsettledSince) || now();
    } else {
      session._resumeViewportUnsettledSince = 0;
    }
    return read;
  }

  function semanticViewport(read) {
    if (!read || typeof read !== 'object') return '';
    return Object.prototype.hasOwnProperty.call(read, 'readinessText')
      ? String(read.readinessText || '')
      : String(read.text || '');
  }

  function timerState(session) {
    if (!session._resumeLifecycleTimers) {
      session._resumeLifecycleTimers = {
        noByte: null,
        quiet: null,
        safety: null,
        terminalClear: null,
        classify: null,
        inputReady: null,
        probe: null,
        probeResponse: null,
      };
    }
    return session._resumeLifecycleTimers;
  }

  function clearNamedTimer(session, name) {
    const timers = timerState(session);
    if (timers[name] == null) return;
    try { clearTimer(timers[name]); } catch {}
    timers[name] = null;
  }

  function clearKillTimers(session) {
    clearNamedTimer(session, 'noByte');
    clearNamedTimer(session, 'quiet');
    clearNamedTimer(session, 'safety');
    clearNamedTimer(session, 'terminalClear');
  }

  function clearAllTimers(session) {
    if (session._resumeProbePending) {
      publishProbeObservation(session, session._resumeProbePending);
    }
    clearKillTimers(session);
    clearNamedTimer(session, 'classify');
    clearNamedTimer(session, 'inputReady');
    clearNamedTimer(session, 'probe');
    clearNamedTimer(session, 'probeResponse');
  }

  function isCurrent(session, generation) {
    if (!session || S.normalizeGeneration(generation) !== S.normalizeGeneration(session._launchPlanGeneration)) {
      return false;
    }
    return getCurrentSession(session.id) === session;
  }

  function recordStale(session, source, generation, epochDetail = null) {
    const detail = {
      source: String(source || 'unknown'),
      generation: S.normalizeGeneration(generation),
      activeGeneration: S.normalizeGeneration(getCurrentSession(session?.id)?._launchPlanGeneration),
    };
    if (epochDetail && typeof epochDetail === 'object') {
      if (epochDetail.expectedEpoch != null) detail.expectedEpoch = Number(epochDetail.expectedEpoch) || 0;
      if (epochDetail.activeEpoch != null) detail.activeEpoch = Number(epochDetail.activeEpoch) || 0;
    }
    recordDiagnostic(session, 'resume-stale-event', detail);
  }

  function armTimer(session, name, delayMs, callback) {
    clearNamedTimer(session, name);
    const generation = S.normalizeGeneration(session._launchPlanGeneration);
    const handle = setTimer(() => {
      const timers = timerState(session);
      timers[name] = null;
      if (!isCurrent(session, generation)) {
        recordStale(session, `${name}-timer`, generation);
        return undefined;
      }
      return callback(generation);
    }, Math.max(0, Number(delayMs) || 0));
    timerState(session)[name] = handle;
    if (handle && typeof handle.unref === 'function') handle.unref();
  }

  function activeElapsedMs(attempt, at = now()) {
    const currentWait = attempt.awaitingUserStartedAt
      ? Math.max(0, at - attempt.awaitingUserStartedAt)
      : 0;
    return Math.max(0, at - attempt.startedAt - attempt.awaitingUserMs - currentWait);
  }

  async function captureDeadline(session, generation, type, guard = {}) {
    if (!isCurrent(session, generation)) {
      recordStale(session, type, generation);
      return;
    }
    const outputRevisionChanged = () => guard.outputBytes != null
      && Number(session._resumeAttemptState?.outputBytes || 0) !== Number(guard.outputBytes);
    if (outputRevisionChanged()) {
      recordStale(session, type, generation);
      return;
    }
    let runtimeProgress = false;
    try {
      runtimeProgress = hasRuntimeProgress(session, now(), type) === true;
    } catch (error) {
      recordDiagnostic(session, 'resume-watchdog-runtime-progress-error', {
        generation: S.normalizeGeneration(generation),
        source: type,
        error: String(error?.message || error).slice(0, 240),
      });
    }
    // HasRuntimeProgress used to postpone the QUIET/SAFETY deadline by another full
    // window every single time it fired — unbounded postponement, since a busy-looping or spinning
    // process can keep CPU >=1% forever. Cap it at one postponement per attempt; on the second (and
    // every later) firing, fall through to the normal deadline-resolution path below even though
    // runtime progress is still detected.
    const runtimeProgressPostponements = Math.max(0, Number(session._resumeRuntimeProgressPostponements) || 0);
    if (runtimeProgress && runtimeProgressPostponements < 1) {
      session._resumeRuntimeProgressPostponements = runtimeProgressPostponements + 1;
      recordDiagnostic(session, 'resume-watchdog-runtime-progress', {
        generation: S.normalizeGeneration(generation),
        source: type,
        cpuPct: Math.max(0, Number(session.cpuPct) || 0),
        resourceSampledAt: Math.max(0, Number(session.resourceSampledAt) || 0),
      });
      if (type === S.RESUME_EVENT.NO_BYTE_DEADLINE) {
        armTimer(session, 'noByte', noByteDeadlineMs(session), (activeGeneration) => (
          captureDeadline(session, activeGeneration, S.RESUME_EVENT.NO_BYTE_DEADLINE)
        ));
      } else if (type === S.RESUME_EVENT.QUIET_DEADLINE) {
        rearmQuietDeadline(session);
      } else if (type === S.RESUME_EVENT.SAFETY_DEADLINE) {
        const retryMs = Math.max(
          1000,
          Math.min(60_000, scaledDeadlineMs(session, quietMs, 1.25)),
        );
        armTimer(session, 'safety', retryMs, (activeGeneration) => (
          captureDeadline(session, activeGeneration, S.RESUME_EVENT.SAFETY_DEADLINE)
        ));
      }
      return;
    }
    const read = await readViewport(session);
    if (!isCurrent(session, generation)) {
      recordStale(session, `${type}-capture`, generation);
      return;
    }
    if (outputRevisionChanged()) {
      recordStale(session, type, generation);
      return;
    }
    if (viewportReadGuard && type === S.RESUME_EVENT.QUIET_DEADLINE) {
      if (resolveQuietDeadline(session, generation, read) !== 'block') return;
    }
    dispatch(session, {
      type,
      generation,
      at: now(),
      evidence: { viewport: read.text },
      // Only meaningful to QUIET_DEADLINE/SAFETY_DEADLINE; the reducer ignores it elsewhere.
      forceKill: watchdogKillEnabled,
    });
  }

  function rearmQuietDeadline(session) {
    if (!watchdogsEnabled) return;
    const attempt = session._resumeAttemptState;
    // STREAMING arms the same quiet deadline as LOADING (see armLoadingDeadlines), so a
    // deferred unreadable-mirror read must re-arm in both phases or the watchdog silently stops.
    if (!attempt || ![S.RESUME_PHASE.LOADING, S.RESUME_PHASE.STREAMING].includes(attempt.phase)) return;
    const outputBytes = attempt.outputBytes;
    armTimer(session, 'quiet', scaledDeadlineMs(session, quietMs, 1.25), (generation) => (
      captureDeadline(session, generation, S.RESUME_EVENT.QUIET_DEADLINE, { outputBytes })
    ));
  }

  // The quiet deadline is the only kill path that infers "never became interactive" from the
  // screen, so it must not fire on evidence we do not actually have. Two ways it used to lie:
  //   - the mirror was unreadable, so an empty read looked like a blank composer-less screen;
  //   - the screen HAD become ready/waiting since the last classification, but the deadline
  //     blocked on phase alone without ever re-reading what it had just captured.
  // Returns 'block' only when we genuinely saw a live, readable, composer-less screen.
  function resolveQuietDeadline(session, generation, read) {
    // A screen read while writes were still queued is REAL but NOT SETTLED — the seed or an
    // output burst has not finished painting. Classifying it would risk reading a half-drawn
    // screen as "the composer never appeared" (the false-failure family this function already
    // guards against), so it defers on the SAME bounded counter as an unreadable mirror: never
    // forever, never a kill.
    if (!read.ok || read.writesPending === true) {
      recordDiagnostic(session, read.ok ? 'resume-viewport-unsettled' : 'resume-viewport-unreadable', {
        generation: S.normalizeGeneration(generation),
        reason: read.ok ? 'writes-pending' : read.reason,
        source: S.RESUME_EVENT.QUIET_DEADLINE,
      });
      // This re-armed with NO CAP. When the mirror could not be read at all
      // (the pool dropped the request, see
      // lib/headless-missing-reply.js) the loop never classified anything and every resume waited
      // out the 600s hard ceiling while the agent had already painted. An unreadable mirror is not
      // evidence AGAINST the agent, so this must never kill; but it must not mean "wait ten
      // minutes" either. After a bounded number of consecutive unreadable reads, admit through the
      // existing ceiling event, which marks the attempt degraded 'readiness_unverified' — honest
      // about what was never verified, and usable in seconds instead of minutes.
      const unsettledSince = Number(session._resumeViewportUnsettledSince) || now();
      const unsettledMs = Math.max(0, now() - unsettledSince);
      if (unsettledMs >= unreadableViewportMaxMs) {
        session._resumeViewportUnsettledSince = 0;
        recordDiagnostic(session, 'resume-viewport-unreadable-exhausted', {
          generation: S.normalizeGeneration(generation),
          reason: read.ok ? 'writes-pending' : read.reason,
          unsettledMs,
        });
        dispatch(session, {
          type: S.RESUME_EVENT.HARD_CEILING,
          generation,
          at: now(),
          evidence: { viewport: '' },
        });
        return 'deferred';
      }
      rearmQuietDeadline(session);
      return 'deferred';
    }
    let classification = null;
    try {
      classification = S.classifyResumeViewport({
        providerId: session._providerId || session._resumeAgentType || '',
        viewportText: semanticViewport(read),
        seedProvenance: read.seedProvenance,
      });
    } catch {}
    if (!classification) return 'block';
    if (classification.kind === 'ready') {
      const at = now();
      // Headless reads assign live provenance exactly when liveBytesSinceSeed is positive.
      if (read.seedProvenance === 'live') {
        session._resumeLiveComposerSeenAt = session._resumeLiveComposerSeenAt || at;
      }
      const evidenceSource = session._resumeLiveComposerSeenAt
        ? (session._resumeEvidenceProbes > 0 ? 'probed' : 'natural')
        : 'optimistic';
      session._resumeEvidenceSource = evidenceSource;
      const decision = inputReadinessEnabled
        ? S.inputReadinessDecision({
          phase: 'streaming',
          liveComposerSeenAt: session._resumeLiveComposerSeenAt || null,
          dialogKind: null,
        })
        : { inputReady: true };
      if (!decision.inputReady) {
        rearmQuietDeadline(session);
        return 'deferred';
      }
      dispatch(session, {
        type: S.RESUME_EVENT.INPUT_READY,
        generation,
        at,
        evidence: classification.evidence,
      });
      return 'dispatched';
    }
    if (classification.kind === 'waiting' && classification.prompt) {
      dispatch(session, {
        type: S.RESUME_EVENT.BLOCKING_PROMPT,
        generation,
        at: now(),
        prompt: classification.prompt,
        evidence: classification.evidence,
      });
      return 'dispatched';
    }
    if (classification.kind === 'busy') {
      // Actively generating is the opposite of quiet — give it another window.
      recordDiagnostic(session, 'resume-quiet-deadline-busy', {
        generation: S.normalizeGeneration(generation),
      });
      rearmQuietDeadline(session);
      return 'deferred';
    }
    return 'block';
  }

  function armLoadingDeadlines(session) {
    if (!watchdogsEnabled) return;
    const attempt = session._resumeAttemptState;
    if (!attempt || ![S.RESUME_PHASE.LOADING, S.RESUME_PHASE.STREAMING].includes(attempt.phase)) return;
    const outputBytes = attempt.outputBytes;
    armTimer(session, 'quiet', scaledDeadlineMs(session, quietMs, 1.25), (generation) => (
      captureDeadline(session, generation, S.RESUME_EVENT.QUIET_DEADLINE, { outputBytes })
    ));
    const safetyRemaining = scaledDeadlineMs(session, safetyMs, 2) - activeElapsedMs(attempt);
    // A stalled-mark re-arms loading deadlines (so a still-silent attempt keeps getting
    // checked) — but once the absolute safety budget has ALREADY elapsed, recomputing "remaining"
    // is permanently ~0 from here on. Re-arming at 0ms would busy-loop this exact deadline forever
    // (it fires, downgrades again, re-arms at 0ms, fires again, ...). That one-shot ceiling has
    // already done its job; only the quiet deadline (a real forward-looking delay) keeps polling a
    // stalled attempt from here.
    if (safetyRemaining > 0) {
      armTimer(session, 'safety', safetyRemaining, (generation) => (
        captureDeadline(session, generation, S.RESUME_EVENT.SAFETY_DEADLINE)
      ));
    } else {
      clearNamedTimer(session, 'safety');
    }
  }

  async function classifyNow(session, generation, classifierEpoch) {
    if (!isCurrent(session, generation)) {
      recordStale(session, 'viewport-classifier-start', generation);
      return null;
    }
    const expectedEpoch = Number(classifierEpoch || session._resumeLifecycleClassifierEpoch || 0);
    if (expectedEpoch !== Number(session._resumeLifecycleClassifierEpoch || 0)) {
      recordStale(session, 'viewport-classifier-epoch-superseded', generation, {
        expectedEpoch,
        activeEpoch: Number(session._resumeLifecycleClassifierEpoch || 0),
      });
      return null;
    }
    const read = await readViewport(session);
    const viewport = read.text;
    const readinessViewport = semanticViewport(read);
    // Staleness first: a superseded generation is why we're dropping this read, so it must be
    // reported as stale rather than as an unreadable mirror.
    if (!isCurrent(session, generation)) {
      recordStale(session, 'viewport-classifier-finish', generation);
      return null;
    }
    if (expectedEpoch !== Number(session._resumeLifecycleClassifierEpoch || 0)) {
      recordStale(session, 'viewport-classifier-epoch-superseded', generation, {
        expectedEpoch,
        activeEpoch: Number(session._resumeLifecycleClassifierEpoch || 0),
      });
      return null;
    }
    if (viewportReadGuard && !read.ok) {
      // Do not publish a blank viewport we never actually read — it would overwrite good evidence
      // and, on the next quiet deadline, read as "the composer never appeared".: later
      // output already re-schedules classification, but a viewport that stays unreadable across
      // several polls in a row would otherwise sit with no armed classify and no timer but the
      // safety deadline — so re-arm the same classify-retry backoff as the reducer's
      // 'arm_classify_retry' effect. armClassifyRetry() itself caps at CLASSIFY_RETRY_MAX_ATTEMPTS,
      // so a permanently unreadable mirror still cannot hot-loop forever.
      recordDiagnostic(session, 'resume-viewport-unreadable', {
        generation: S.normalizeGeneration(generation),
        reason: read.reason,
        source: 'viewport-classifier',
      });
      armClassifyRetry(session);
      return null;
    }
    const providerId = session._providerId || session._resumeAgentType || '';
    const startupDialog = providerId === 'codex'
      ? S.detectCodexStartupDialog(readinessViewport)
      : { kind: null };
    if (startupDialog.kind && startupDialog.kind !== 'hooks') {
      // A real classification outcome landed — reset the classify-retry backoff.
      session._resumeClassifyRetries = 0;
      return dispatch(session, {
        type: S.RESUME_EVENT.BLOCKING_PROMPT,
        generation,
        at: now(),
        prompt: {
          kind: `startup-${startupDialog.kind}`,
          fingerprint: `startup-${startupDialog.kind}-${S.viewportFingerprint(readinessViewport)}`,
          title: startupDialog.kind === 'trust'
            ? 'Codex is waiting for workspace trust'
            : 'Codex is waiting at its update dialog',
          options: [],
          canSelectStructurally: false,
        },
        evidence: { viewport: readinessViewport },
      });
    }
    const classification = S.classifyResumeViewport({
      providerId,
      viewportText: readinessViewport,
      seedProvenance: read.seedProvenance,
    });
    let recoveredPromptClassification = classification;
    if (
      read.seedProvenance === 'seed-only'
      && viewport !== readinessViewport
    ) {
      recoveredPromptClassification = S.classifyResumeViewport({
        providerId,
        viewportText: viewport,
        seedProvenance: 'seed-only',
      });
    }
    if (onRecoveredPromptCandidate && recoveredPromptClassification?.candidate) {
      const candidateKey = [
        S.normalizeGeneration(generation),
        recoveredPromptClassification.candidate.fingerprint,
      ].join(':');
      if (session._resumeRecoveredPromptCandidateKey !== candidateKey) {
        session._resumeRecoveredPromptCandidateKey = candidateKey;
        try {
          await onRecoveredPromptCandidate({
            session,
            generation: S.normalizeGeneration(generation),
            providerId,
            viewportText: viewport,
            candidate: recoveredPromptClassification.candidate,
            read: {
              ok: read.ok !== false,
              seedProvenance: read.seedProvenance,
              liveBytesSinceSeed: read.liveBytesSinceSeed,
              echoedThroughInputSeq: read.echoedThroughInputSeq,
            },
          });
        } catch (error) {
          recordDiagnostic(session, 'resume-recovered-prompt-candidate-error', {
            generation: S.normalizeGeneration(generation),
            error: String(error?.message || error).slice(0, 160),
          });
        }
        if (!isCurrent(session, generation)) {
          recordStale(session, 'recovered-prompt-candidate-finish', generation);
          return null;
        }
        if (expectedEpoch !== Number(session._resumeLifecycleClassifierEpoch || 0)) {
          recordStale(session, 'recovered-prompt-candidate-epoch-superseded', generation, {
            expectedEpoch,
            activeEpoch: Number(session._resumeLifecycleClassifierEpoch || 0),
          });
          return null;
        }
      }
    }
    // Only evaluated while a real prompt is latched (AWAITING_USER) and only when the
    // classifier itself no longer says the menu is waiting — if it still says waiting, the prompt
    // is still there and this must never vacate.
    //
    // The two probes deliberately read DIFFERENT surfaces, each chosen so that being wrong fails
    // toward keeping the prompt:
    //   menuPresent       -> `viewport` (read.text, the seeded mirror: viewport + recomposed
    //                        history). The BROADER surface, so a menu we might otherwise miss is
    //                        still seen and still blocks the vacate.
    //   activelyGenerating -> `readinessViewport` (liveEvidenceTerm: post-seed PTY bytes only).
    //                        The NARROWER, live-only surface. Reading this from the seeded mirror
    //                        would let CTM's own recomposed history supply an "esc to interrupt"
    //                        and manufacture the positive evidence that dismisses a real prompt —
    //                        which is precisely the fake-ready failure
    // cited in the
    //                        note above PROMPT_VACATED_SUSPECT_BYTES.
    if (
      promptVacateEnabled
      && session._resumeAttemptState?.phase === S.RESUME_PHASE.AWAITING_USER
      && classification.kind !== 'waiting'
    ) {
      const vacateDecision = S.shouldVacatePrompt({
        readOk: read.ok !== false,
        activelyGenerating: activelyGeneratingProbe(session, readinessViewport),
        menuPresent: menuPresentProbe(viewport),
      });
      if (vacateDecision.vacate) {
        return dispatch(session, {
          type: S.RESUME_EVENT.PROMPT_VACATED,
          generation,
          at: now(),
          reason: vacateDecision.reason,
        });
      }
    }
    if (classification.kind === 'waiting') {
      // A real classification outcome landed — reset the classify-retry backoff.
      session._resumeClassifyRetries = 0;
      recordClassify.recordClassifyMiss(session, { reason: 'waiting-prompt' }, readinessViewport);
      return dispatch(session, {
        type: S.RESUME_EVENT.BLOCKING_PROMPT,
        generation,
        at: now(),
        prompt: classification.prompt,
        evidence: classification.evidence,
      });
    }
    if (classification.kind === 'ready') {
      // A real classification outcome landed — reset the classify-retry backoff.
      session._resumeClassifyRetries = 0;
      const at = now();
      // Headless reads assign live provenance exactly when liveBytesSinceSeed is positive.
      if (read.seedProvenance === 'live') {
        session._resumeLiveComposerSeenAt = session._resumeLiveComposerSeenAt || at;
      }
      const evidenceSource = session._resumeLiveComposerSeenAt
        ? (session._resumeEvidenceProbes > 0 ? 'probed' : 'natural')
        : 'optimistic';
      session._resumeEvidenceSource = evidenceSource;
      const fileSizeBytes = Number(session._resumeLoadingFileSize || 0);
      const sinceSpawnMs = Math.max(
        0,
        at - Number(session._resumeAttemptState?.spawnedAt || at),
      );
      const decision = inputReadinessEnabled
        ? S.inputReadinessDecision({
          phase: 'streaming',
          liveComposerSeenAt: session._resumeLiveComposerSeenAt || null,
          dialogKind: null,
        })
        : { inputReady: true, reason: 'disabled', holdInput: false };
      let surfaceResult = null;
      if (session._resumeAttemptState?.phase !== S.RESUME_PHASE.STREAMING) {
        surfaceResult = dispatch(session, {
          type: S.RESUME_EVENT.RENDERED_FRAME,
          generation,
          at,
          evidence: classification.evidence,
          evidenceSource,
        });
      }
      if (decision.inputReady) {
        return dispatch(session, {
          type: S.RESUME_EVENT.INPUT_READY,
          generation,
          at,
          evidence: classification.evidence,
          evidenceSource,
        });
      }
      recordClassify.recordClassifyMiss(session, { reason: decision.reason }, readinessViewport);
      recordDiagnostic(session, 'resume-input-not-ready', {
        generation,
        reason: decision.reason,
        fileSizeBytes,
        sinceSpawnMs,
        seedProvenance: read.seedProvenance || 'unknown',
        liveBytesSinceSeed: read.liveBytesSinceSeed || 0,
      });
      return surfaceResult;
    }
    recordClassify.recordClassifyMiss(session, { reason: classification.kind || 'no-prompt-match' }, readinessViewport);
    return dispatch(session, {
      type: S.RESUME_EVENT.VIEWPORT_SETTLED,
      generation,
      at: now(),
      classification: classification.kind,
      evidence: classification.evidence,
    });
  }

  // Re-arm the settle timer WITHOUT invalidating an in-flight classify. Output is status churn,
  // not a desired-state change; a classify already reading the viewport must be allowed to finish.
  // The epoch is read inside the timer callback (at fire time), not captured here, so it is never
  // stale by construction — mirrors the inputReady re-poll above.
  function rearmClassification(session) {
    if (!viewportReadiness) return;
    const generation = S.normalizeGeneration(session._launchPlanGeneration);
    armTimer(session, 'classify', settleMs, () => (
      classifyNow(session, generation, session._resumeLifecycleClassifierEpoch)
    ));
  }

  function publishProbeObservation(session, observation) {
    if (!observation || observation.published) return false;
    observation.published = true;
    if (session._resumeProbePending === observation) session._resumeProbePending = null;
    clearNamedTimer(session, 'probeResponse');
    const responded = observation.firstResponseAt > 0;
    const respondedMs = responded
      ? Math.max(0, observation.firstResponseAt - observation.at)
      : -1;
    if (responded) {
      session._resumeProbeResponseCount = Math.max(
        0,
        Number(session._resumeProbeResponseCount) || 0,
      ) + 1;
      if (!(Number(session._resumeProbeFirstResponseMs) >= 0)) {
        session._resumeProbeFirstResponseMs = respondedMs;
      }
    }
    if (probeTelemetryEnabled) {
      recordDiagnostic(session, 'resume-evidence-probe', {
        generation: observation.generation,
        source: observation.source,
        applied: observation.applied,
        responded,
        respondedMs,
        bytes: observation.bytes,
        tier: observation.tier,
        probes: Math.max(0, Number(session._resumeEvidenceProbes) || 0),
      });
    }
    return responded;
  }

  function beginProbeObservation(session, result, { generation, source, tier }) {
    const observation = {
      generation,
      source,
      tier,
      applied: result.applied === true,
      at: Number(result.at) || now(),
      firstResponseAt: 0,
      bytes: 0,
      published: false,
    };
    if (!observation.applied) {
      publishProbeObservation(session, observation);
      return observation;
    }
    session._resumeProbeAppliedCount = Math.max(
      0,
      Number(session._resumeProbeAppliedCount) || 0,
    ) + 1;
    session._resumeProbePending = observation;
    if (
      Number(session._resumeProbeUnboundResponseAt) >= observation.at
      && Number(session._resumeProbeUnboundResponseAt) <= observation.at + probeResponseWindowMs
    ) {
      observation.firstResponseAt = Number(session._resumeProbeUnboundResponseAt);
      observation.bytes = Math.max(0, Number(session._resumeProbeUnboundResponseBytes) || 0);
    }
    session._resumeProbeUnboundResponseAt = 0;
    session._resumeProbeUnboundResponseBytes = 0;
    armTimer(session, 'probeResponse', probeResponseWindowMs, () => {
      publishProbeObservation(session, observation);
    });
    return observation;
  }

  function observeProbeOutput(session, outputAt, byteCount) {
    const observation = session?._resumeProbePending;
    if (!observation || observation.published) {
      if (
        Number(session?._resumeLastProbeAt) > 0
        && outputAt >= Number(session._resumeLastProbeAt)
        && outputAt <= Number(session._resumeLastProbeAt) + probeResponseWindowMs
      ) {
        session._resumeProbeUnboundResponseAt = Number(session._resumeProbeUnboundResponseAt)
          || outputAt;
        session._resumeProbeUnboundResponseBytes = Math.max(
          0,
          Number(session._resumeProbeUnboundResponseBytes) || 0,
        ) + Math.max(0, Number(byteCount) || 0);
      }
      return false;
    }
    if (outputAt < observation.at || outputAt > observation.at + probeResponseWindowMs) return false;
    observation.bytes += Math.max(0, Number(byteCount) || 0);
    observation.firstResponseAt = observation.firstResponseAt || outputAt;
    return true;
  }

  // a suppressed decision whose
  // reason is 'child-not-listening' means evidenceProbeDecision refused to arm BEFORE any pty write
  // was attempted (paintedAt == null — the child's event loop is not running yet, so a probe would
  // be discarded by the kernel). That is the gate adds; this is the counter side of it, shared
  // by both call sites below (the immediate check and the timer-driven `run`) so probeUndeliv is
  // accurate regardless of which path first observes the gated state.
  function countGatedProbe(session, decision) {
    if (decision.reason === 'child-not-listening' && session) {
      session._resumeProbeUndelivCount = Math.max(0, Number(session._resumeProbeUndelivCount) || 0) + 1;
    }
  }

  function scheduleEvidenceProbe(session, source = 'painted-surface') {
    if (!evidenceProbeEnabled || !session?._resumeAttemptState) return false;
    const generation = S.normalizeGeneration(session._launchPlanGeneration);
    const run = () => {
      if (!isCurrent(session, generation)) return false;
      const attempt = session._resumeAttemptState;
      const decision = S.evidenceProbeDecision({
        phase: attempt?.phase,
        paintedAt: attempt?.renderedFrameAt || attempt?.firstByteAt || null,
        liveComposerSeenAt: session._resumeLiveComposerSeenAt || null,
        now: now(),
        probesSoFar: session._resumeEvidenceProbes || 0,
        lastProbeAt: session._resumeLastProbeAt || 0,
        dialogOpen: attempt?.phase === S.RESUME_PHASE.AWAITING_USER || !!attempt?.prompt,
        escalationEnabled: probeEscalationEnabled,
      });
      if (!decision.probe) {
        countGatedProbe(session, decision);
        // No live path may return nextCheckMs:null — evidenceProbeDecision now guarantees
        // this for every suppression reason an attempt can be stuck in indefinitely, so this armTimer
        // is reachable for 'child-not-listening', 'too-early', 'debounced', and the tier-2 exhaustion
        // reasons alike. Only the genuinely terminal reasons ('dialog-open', 'have-evidence') still
        // return null, and those are re-triggered by their own RESUME_EVENT transitions instead.
        if (decision.nextCheckMs != null) armTimer(session, 'probe', decision.nextCheckMs, run);
        return false;
      }
      let result = { applied: false, at: now(), cols: 0, rows: 0, reason: 'resize-failed' };
      try {
        const raw = probeForEvidence(session, source);
        result = raw === true
          ? { applied: true, at: Number(session._resumeLastProbeAt) || now(), cols: 0, rows: 0, reason: 'ok' }
          : (raw && typeof raw === 'object' ? raw : result);
      }
      catch (error) {
        recordDiagnostic(session, 'resume-evidence-probe-error', {
          generation,
          error: String(error?.message || error).slice(0, 240),
        });
      }
      const applied = result.applied === true;
      // The PRIMARY gate (decision.probe
      // false, reason 'child-not-listening', handled above via countGatedProbe — never even calls
      // probeForEvidence) is what makes probeUndeliv non-zero in practice. This second check stays
      // as a defensive fallback for a probeForEvidence implementation that determines
      // child-not-listening by its own means
      // even after the decision gate said probe:true — still counted, never double-counted with the
      // gate above since decision.probe can only be true here.
      if (!applied && result.reason === 'child-not-listening' && session) {
        session._resumeProbeUndelivCount = Math.max(0, Number(session._resumeProbeUndelivCount) || 0) + 1;
      }
      beginProbeObservation(session, result, {
        generation,
        source,
        tier: decision.tier || 1,
      });
      // previously only re-armed when `applied` was true, so a probeForEvidence call that
      // returned applied:false (for ANY reason, including 'child-not-listening' from the fallback
      // above) silently ended the probe loop for this run — the exact non-rearming gap
      // tests/resume-evidence-probe-truth.test.js documented as " scope". Re-arm on
      // decision.nextCheckMs alone; budget itself is untouched by this (only a truly applied probe
      // increments session._resumeEvidenceProbes, in probeForEvidence/server.js), so this cannot
      // consume probe budget it did not spend.
      if (decision.nextCheckMs != null) {
        armTimer(session, 'probe', decision.nextCheckMs, run);
      }
      return applied;
    };
    const decision = S.evidenceProbeDecision({
      phase: session._resumeAttemptState.phase,
      paintedAt: session._resumeAttemptState.renderedFrameAt
        || session._resumeAttemptState.firstByteAt
        || null,
      liveComposerSeenAt: session._resumeLiveComposerSeenAt || null,
      now: now(),
      probesSoFar: session._resumeEvidenceProbes || 0,
      lastProbeAt: session._resumeLastProbeAt || 0,
      dialogOpen: session._resumeAttemptState.phase === S.RESUME_PHASE.AWAITING_USER
        || !!session._resumeAttemptState.prompt,
      escalationEnabled: probeEscalationEnabled,
    });
    if (decision.probe) return run();
    countGatedProbe(session, decision);
    if (decision.nextCheckMs != null) {
      armTimer(session, 'probe', decision.nextCheckMs, run);
      return true;
    }
    return false;
  }

  // Shared classify-retry backoff. Reuses the SAME 'classify' timer slot as
  // rearmClassification/classify_after_settle (not a second competing timer) so PTY-bytes
  // clearing/re-arming of that slot stays coherent. Called from the reducer's 'arm_classify_retry'
  // effect and directly from the read-guard bail
  // both dead-ends that used to leave the attempt with no armed classify. Capped at
  // CLASSIFY_RETRY_MAX_ATTEMPTS so an unreadable/unresolvable viewport cannot hot-loop forever; the
  // quiet/safety watchdogs remain the backstop past that point.
  function armClassifyRetry(session) {
    if (!viewportReadiness) return;
    const priorRetries = Math.max(0, Number(session._resumeClassifyRetries) || 0);
    if (priorRetries >= CLASSIFY_RETRY_MAX_ATTEMPTS) {
      scheduleEvidenceProbe(session, 'classify-retries-exhausted');
      return;
    }
    const attemptNumber = priorRetries + 1;
    session._resumeClassifyRetries = attemptNumber;
    const delay = Math.min(classifyRetryMaxMs, classifyRetryMs * Math.pow(2, attemptNumber - 1));
    const generation = S.normalizeGeneration(session._launchPlanGeneration);
    armTimer(session, 'classify', delay, () => (
      classifyNow(session, generation, session._resumeLifecycleClassifierEpoch)
    ));
  }

  // There is deliberately no `invalidateClassification()` helper. The only two sites that may
  // invalidate in-flight work are begin() and dispose(), and both bump the epoch inline: dispose()
  // must NOT re-arm a classify timer on a session being torn down, so it cannot share a helper that
  // re-arms. Adding one would only invite a third bump site, and a third bump site is how the
  // starvation this change removes got introduced in the first place.

  function applyEffect(session, effect) {
    switch (effect.type) {
      case 'arm_no_byte_deadline':
        if (!watchdogsEnabled) break;
        armTimer(session, 'noByte', noByteDeadlineMs(session), (generation) => (
          captureDeadline(session, generation, S.RESUME_EVENT.NO_BYTE_DEADLINE)
        ));
        break;
      case 'cancel_no_byte_deadline':
        clearNamedTimer(session, 'noByte');
        break;
      case 'arm_terminal_clear_deadline':
        if (terminalClearMs <= 0) break;
        armTimer(session, 'terminalClear', terminalClearMs, (generation) => (
          captureDeadline(session, generation, S.RESUME_EVENT.TERMINAL_CLEAR_DEADLINE)
        ));
        break;
      case 'cancel_terminal_clear_deadline':
        clearNamedTimer(session, 'terminalClear');
        break;
      case 'arm_loading_deadlines':
        armLoadingDeadlines(session);
        break;
      case 'cancel_kill_deadlines':
        clearKillTimers(session);
        break;
      case 'cancel_all_timers':
        clearAllTimers(session);
        break;
      case 'classify_after_settle':
        rearmClassification(session);
        break;
      case 'arm_classify_retry':
        armClassifyRetry(session);
        break;
      case 'arm_evidence_probe':
        scheduleEvidenceProbe(session, effect.reason || 'painted-surface');
        break;
      case 'probe_for_evidence':
        scheduleEvidenceProbe(session, effect.reason || 'classify-retries-exhausted');
        break;
      case 'publish_resume_state': {
        // This is the per-dispatch edge-publish path (the effect a reducer case attaches
        // to a `changed` result). Damp it to semantic edges only: skip when neither phase nor
        // revision moved since the last publish this coordinator sent for this attempt. This must
        // NOT touch _publishResumeLifecycle itself or the site that calls it directly for the 5s
        // reconcile republish (server.js `_reconcileResumeProjectionRepublish`) — that path
        // deliberately re-sends an unchanged projection so a client that missed the edge broadcast
        // is not stuck stale; damping only the edge path here leaves it untouched.
        const attempt = session._resumeAttemptState;
        const samePhase = session._resumeLastPublishedPhase === attempt.phase;
        const sameRevision = session._resumeLastPublishedRevision === attempt.revision;
        if (samePhase && sameRevision) break;
        session._resumeLastPublishedPhase = attempt.phase;
        session._resumeLastPublishedRevision = attempt.revision;
        publish(session, S.serializeResumeAttempt(attempt), session._resumeLastTransition);
        break;
      }
      case 'clear_resume_loading':
        clearResumeLoading(session, effect.source || 'terminal-timeout');
        break;
      case 'terminate_pty':
        if (session._resumeLifecycleTerminateIssuedGeneration !== session._launchPlanGeneration) {
          session._resumeLifecycleTerminateIssuedGeneration = session._launchPlanGeneration;
          terminate(session, session._resumeAttemptState?.failure || null);
        }
        break;
      case 'capture_final_viewport':
      case 'record_suspended_deadline':
      case 'record_invalid_prompt':
      case 'record_stale_prompt':
        recordDiagnostic(session, `resume-${effect.type.replaceAll('_', '-')}`, {
          generation: session._launchPlanGeneration,
          source: effect.source || '',
        });
        break;
      case 'record_stale_event':
        recordStale(session, effect.source, session._launchPlanGeneration);
        break;
      case 'record_resume_detector_miss': {
        const clean = stripAnsi(String(effect.evidence?.viewport || ''));
        recordDiagnostic(session, 'resume-detector-miss', {
          generation: session._launchPlanGeneration,
          provider: session._resumeAttemptState?.provider || '',
          tail: Buffer.from(clean).subarray(-2048).toString(),
        });
        break;
      }
      // Watchdog downgrade (mark, don't kill) diagnostic. `effect.source` carries the old
      // failure-reason code (quiet_before_composer / resume_active_budget_exceeded) so telemetry
      // keeps the same reason taxonomy it used when these were kill events.
      case 'record_resume_stalled': {
        const attempt = session._resumeAttemptState;
        recordDiagnostic(session, 'resume-stalled', {
          generation: session._launchPlanGeneration,
          provider: attempt?.provider || '',
          code: effect.source || '',
          quietMs: attempt?.stalled?.quietMs || 0,
          outputBytes: attempt?.outputBytes || 0,
          killed: false,
        });
        break;
      }
      // (rescoped): record-only diagnostic for sustained PTY output while a blocking prompt
      // is still unanswered. Deliberately does NOT auto-exit awaiting_user — see resume-attempt-
      // state.js PROMPT_VACATED_SUSPECT_* comment.
      case 'record_awaiting_user_suspect':
        recordDiagnostic(session, 'resume-awaiting-user-suspect', {
          generation: session._launchPlanGeneration,
          bytes: Math.max(0, Number(effect.bytes) || 0),
          elapsedMs: Math.max(0, Number(effect.elapsedMs) || 0),
        });
        break;
      // A BLOCKING_PROMPT occurrence whose promptKey is already in answeredPromptKeys was
      // suppressed by the reducer (no phase change). Record it so the deadlock is observable.
      case 'record_prompt_reraise_suppressed':
        recordDiagnostic(session, 'resume-prompt-reraise-suppressed', {
          generation: session._launchPlanGeneration,
          promptKey: String(effect.promptKey || ''),
          contentFp: String(effect.contentFp || ''),
        });
        break;
      // The prompt was dismissed on positive evidence, not by the user answering it.
      case 'record_prompt_vacated':
        recordDiagnostic(session, 'resume-prompt-vacated', {
          generation: session._launchPlanGeneration,
          promptKey: String(effect.promptKey || ''),
          reason: String(effect.reason || ''),
        });
        break;
      // The BLOCKING_PROMPT path may have raised a wait card; PROMPT_VACATED must clear it
      // just like an answered prompt would. A no-op when the coordinator wasn't wired with one.
      case 'clear_resume_wait_card':
        if (clearWaitCard) clearWaitCard(session);
        break;
      default:
        recordDiagnostic(session, 'resume-unknown-effect', { effect: String(effect.type || '') });
    }
  }

  function dispatch(session, event) {
    if (!session || !session._resumeAttemptState) return null;
    if (!isCurrent(session, event && event.generation)) {
      recordStale(session, event?.type, event?.generation);
      return null;
    }
    const before = session._resumeAttemptState;
    const result = S.reduceResumeAttempt(before, event);
    if (result.stale) {
      recordStale(session, event.type, event.generation);
      return result;
    }
    if (result.changed) {
      // Revision is a SEMANTIC counter — it must bump only for state a client renders
      // differently (phase, prompt identity, inputReady, failure/stalled presence). PTY_BYTES-class
      // dispatches mark the attempt `changed` at the output rate (lastOutputAt/outputBytes/evidence
      // bookkeeping) but must not mint a new revision, or every byte becomes a candidate broadcast
      // during the post-restart resume storm.
      const semantic = (before.phase !== result.attempt.phase)
        || (String(before.prompt?.promptKey || '') !== String(result.attempt.prompt?.promptKey || ''))
        || (!!before.inputReadyAt !== !!result.attempt.inputReadyAt)
        || (String(before.terminalInput?.state || '') !== String(result.attempt.terminalInput?.state || ''))
        || (Number(before.terminalInput?.resumeGeneration || 0)
          !== Number(result.attempt.terminalInput?.resumeGeneration || 0))
        || (Number(before.terminalInput?.processGeneration || 0)
          !== Number(result.attempt.terminalInput?.processGeneration || 0))
        || (!!before.failure !== !!result.attempt.failure)
        || (!!before.stalled !== !!result.attempt.stalled);
      result.attempt = {
        ...result.attempt,
        revision: semantic
          ? Math.max(0, Number(before.revision || 0)) + 1
          : Math.max(0, Number(before.revision || 0)),
      };
    }
    session._resumeAttemptState = result.attempt;
    const transitionAt = finiteEventTime(event.at, now());
    const transitionPrompt = result.attempt.prompt || before.prompt || null;
    session._resumeLastTransition = result.changed ? {
      from: before.phase,
      to: result.attempt.phase,
      reason: String(event.type || ''),
      at: transitionAt,
    } : session._resumeLastTransition || null;
    if (result.changed && before.phase !== result.attempt.phase) {
      recordDiagnostic(session, 'resume-transition', {
        generation: result.attempt.generation,
        provider: result.attempt.provider,
        from: before.phase,
        to: result.attempt.phase,
        reason: String(event.type || ''),
        elapsedMs: Math.max(0, transitionAt - result.attempt.startedAt),
        firstByteMs: result.attempt.firstByteAt
          ? Math.max(0, result.attempt.firstByteAt - result.attempt.startedAt)
          : 0,
        awaitingUserMs: Math.max(0, Number(result.attempt.awaitingUserMs || 0)),
        promptKind: String(transitionPrompt?.kind || 'unknown'),
        promptFingerprint: String(transitionPrompt?.fingerprint || ''),
        promptKey: String(transitionPrompt?.promptKey || ''),
        failureReason: String(result.attempt.failure?.reason || ''),
        lastOutputAgoMs: result.attempt.lastOutputAt
          ? Math.max(0, transitionAt - result.attempt.lastOutputAt)
          : 0,
        viewportSample: String(result.attempt.evidence?.sample || result.attempt.failure?.evidence?.viewport || '').slice(-1200),
      });
    }
    for (const effect of result.effects) applyEffect(session, effect);
    return result;
  }

  function finiteEventTime(value, fallback) {
    const numeric = Number(value);
    return Number.isFinite(numeric) && numeric >= 0 ? numeric : fallback;
  }

  function begin(session, info = {}) {
    if (!session?.id) return null;
    const generation = S.normalizeGeneration(info.generation || session._launchPlanGeneration);
    if (!generation) return null;
    const previous = activeById.get(session.id);
    if (previous && previous !== session) clearAllTimers(previous);
    activeById.set(session.id, session);
    session._launchPlanGeneration = generation;
    clearAllTimers(session);
    session._resumeLifecycleClassifierEpoch = 0;
    session._resumeLifecycleTerminateIssuedGeneration = 0;
    session._resumeLiveComposerSeenAt = 0;
    session._resumeEvidenceProbes = 0;
    session._resumeLastProbeAt = 0;
    session._resumeProbeResponseAt = 0;
    session._resumeProbeAppliedCount = 0;
    session._resumeProbeResponseCount = 0;
    session._resumeProbeFirstResponseMs = -1;
    session._resumeProbePending = null;
    session._resumeProbeUnboundResponseAt = 0;
    session._resumeProbeUnboundResponseBytes = 0;
    session._resumeEvidenceSource = '';
    // Fresh attempt starts with a clean classify-retry backoff and runtime-progress
    // postponement budget — neither counter must leak across attempts (restarts, reconnects).
    session._resumeClassifyRetries = 0;
    session._resumeRuntimeProgressPostponements = 0;
    // Reset the last-published watermark so a fresh attempt's first edge publish is never
    // skipped by coincidentally matching a stale phase/revision pair left over from a prior attempt
    // on this session (revision restarts at 0, phase at 'preparing', for every new attempt).
    session._resumeLastPublishedPhase = null;
    session._resumeLastPublishedRevision = -1;
    const attemptProvider = info.provider || session._providerId || session._resumeAgentType || '';
    // predicted once, here, at attempt creation — never re-evaluated mid-attempt (a revision
    // bump on this field would be non-semantic; see dispatch()'s semantic-change comparison).
    const interstitial = S.predictResumeInterstitial({
      provider: attemptProvider,
      fileSize: session._resumeLoadingFileSize,
      fileMtimeMs: info.fileMtimeMs,
      sessionCreatedAtMs: info.sessionCreatedAtMs,
      nowMs: now(),
    });
    session._resumeAttemptState = S.createResumeAttempt({
      sessionId: session.id,
      generation,
      provider: attemptProvider,
      startedAt: info.startedAt == null ? now() : info.startedAt,
      etaMs: info.etaMs,
      etaP90Ms: info.etaP90Ms,
      etaSource: info.etaSource,
      // The launch generation is the stable identity of this PTY. The terminal lifecycle
      // counter changes at normal turn/status boundaries and must not revoke an input lease.
      processGeneration: info.processGeneration || session._launchPlanGeneration,
      interstitialLikely: interstitial.likely,
    });
    return dispatch(session, {
      type: S.RESUME_EVENT.SPAWNED,
      generation,
      at: info.startedAt == null ? now() : info.startedAt,
    });
  }

  function noteOutput(session, data, at = now()) {
    if (!session?._resumeAttemptState) return null;
    const outputAt = Number(at) || now();
    if (
      session._resumeLastProbeAt > 0
      && !session._resumeProbeResponseAt
      && outputAt >= session._resumeLastProbeAt
    ) {
      session._resumeProbeResponseAt = outputAt;
    }
    observeProbeOutput(session, outputAt, Buffer.byteLength(String(data || '')));
    return dispatch(session, {
      type: S.RESUME_EVENT.PTY_BYTES,
      generation: session._launchPlanGeneration,
      at: outputAt,
      byteCount: Buffer.byteLength(String(data || '')),
    });
  }

  function promptAnswered(session, { generation, fingerprint, at } = {}) {
    if (!session?._resumeAttemptState) return { ok: false, error: 'resume_not_active' };
    if (!isCurrent(session, generation)) return { ok: false, error: 'stale_resume_generation' };
    const prompt = session._resumeAttemptState.prompt;
    if (session._resumeAttemptState.phase !== S.RESUME_PHASE.AWAITING_USER || !prompt) {
      return { ok: false, error: 'resume_prompt_not_active' };
    }
    if (String(fingerprint || '') !== String(prompt.fingerprint || '')) {
      return { ok: false, error: 'stale_prompt' };
    }
    dispatch(session, {
      type: S.RESUME_EVENT.PROMPT_ANSWERED,
      generation,
      fingerprint,
      at: at == null ? now() : at,
    });
    return { ok: true };
  }

  async function revalidateRecoveredPrompt(session) {
    if (!session?._resumeAttemptState) return { ok: false, error: 'resume_not_active' };
    const generation = S.normalizeGeneration(session._launchPlanGeneration);
    if (!isCurrent(session, generation)) return { ok: false, error: 'stale_resume_generation' };
    session._resumeRecoveredPromptCandidateKey = '';
    await classifyNow(session, generation, session._resumeLifecycleClassifierEpoch);
    return { ok: true };
  }

  function onExit(session, { generation, at, exitCode, signal, evidence } = {}) {
    if (!session?._resumeAttemptState) return null;
    return dispatch(session, {
      type: S.RESUME_EVENT.PTY_EXIT,
      generation: generation || session._launchPlanGeneration,
      at: at == null ? now() : at,
      exitCode,
      signal,
      evidence,
    });
  }

  function dispose(session, generation) {
    if (!session) return false;
    if (generation && S.normalizeGeneration(generation) !== S.normalizeGeneration(session._launchPlanGeneration)) {
      return false;
    }
    clearAllTimers(session);
    session._resumeLifecycleClassifierEpoch = Number(session._resumeLifecycleClassifierEpoch || 0) + 1;
    if (activeById.get(session.id) === session) activeById.delete(session.id);
    return true;
  }

  function serialize(session) {
    return S.serializeResumeAttempt(session?._resumeAttemptState || null);
  }

  return {
    begin,
    classifyNow,
    dispatch,
    dispose,
    noteOutput,
    onExit,
    promptAnswered,
    revalidateRecoveredPrompt,
    serialize,
  };
}
exports.createResumeSessionCoordinator = createResumeSessionCoordinator;
