const S = require('../state');
// The ONE exit verdict.
const { isAbnormalExit } = require('../../lib/exit-verdict');
// The Claude startup-dialog name (`_claudeStartupDialogOf` below) and the one
// human phrase per kind. Codex has its own detector and its own codex-gated call sites.
const { detectClaudeStartupDialog, claudeStartupDialogPhrase } = require('../../lib/input-readiness');
const wsOutbound = require('./01-ws-outbound');
const completeRestore = require('./03-complete-restore');
const runCtm = require('./06-run-ctm');
const recordRuntime = require('./14-record-runtime');
const recordLifecycle = require('./26-record-lifecycle');
const terminalTail = require('./28-terminal-tail');
const resumeLifecycle = require('./32-resume-lifecycle');
const restoreIdentity = require('./45-restore-identity');
const heartbeatToken = require('./46-heartbeat-token');



function _recordResumeRawSurfaceDecision(session, source, decision) {
  if (!session) return false;
  const generation = Number(session._launchPlanGeneration || 0);
  const detail = {
    source: String(source || ''),
    generation,
    inputReady: decision?.inputReady === true,
    reason: String(decision?.reason || decision?.phase || 'no-decision'),
    holdInput: decision?.holdInput === true,
  };
  const signature = `${generation}:${detail.inputReady}:${detail.reason}:${detail.holdInput}`;
  const prior = session._resumeRawSurfaceDecisionSignatures || {};
  if (prior[detail.source] === signature) return false;
  session._resumeRawSurfaceDecisionSignatures = { ...prior, [detail.source]: signature };
  wsOutbound.recordSessionDiagnostic(session.id, 'resume-raw-surface-decision', detail);
  return true;
}

function _resumeLoadingServerCore(opts) {
  opts = opts || {};
  if (opts.enabled === false || opts.isResume !== true) return false;
  return S.getAgentCapabilities(opts.agentType).resume === true;
}

function _providerResumeRequiresRenderedFrame(session) {
  const providerId = session?._providerId || completeRestore._providerIdFromCmd(session?.cmd || '');
  return typeof S.getStateDetector(providerId).isRenderedFrameChunk === 'function';
}

function _isResumeLaunch(agentType, args, resumeInfo) {
  if (resumeInfo) return true;
  const type = S.normalizeAgentType(agentType) || 'shell';
  const list = Array.isArray(args) ? args.map(String) : [];
  if (type === 'opencode') return list.includes('--continue') || list.includes('--session');
  if (type === 'cursor') return list.includes('--resume');
  return false;
}

// The launch KIND of a
// restore, by the SAME predicate the resume-readiness arming site applies (lib/create/
// resolve-launch-params.js -> `_isResumeLaunch` above, over the resolved argv). The deferred/wake
// path replays the stored `task.args` verbatim, so a claude session whose argv is
// `--session-id <uuid>` (never healed to `--resume`, e.g. no transcript yet) is respawned as a FRESH
// launch and therefore emits NO `[resume]` line; naming the kind lets the `[lifecycle] activate` line
// state it, so a missing `[resume]` line stops reading exactly like a lost/stalled resume.
// 'resume' | 'fresh' | '-' (an absent argv -- the kind cannot be determined). Observation only:
// reads args, never a dispatch decision.
function _restoreLaunchKind(agentType, args) {
  if (!Array.isArray(args)) return '-';
  return _isResumeLaunch(agentType, args, S.extractResumeTarget(agentType, args)) ? 'resume' : 'fresh';
}

// `signal` is a new optional input; a signal-only death ({exitCode: 0, signal: N} from
// node-pty) is a crash like any other. `failedResume` is tested first because it is the cheaper,
// sandbox-visible fact and `||` is commutative here -- a resume that never became ready retries
// exactly as before, with no reference to the predicate.
// `updatedAgent` is a new
// optional input (default false) — a Codex process that exited 0 after replacing its own binary
// counts as a resumable failure, so the thread is resumed once. The retry recipe, the 3-restart
// budget and `resumeBlocked` are all unchanged.
function _shouldAutoRestartExitedSession(options) {
  const opts = options || {};
  const failedResume = opts.exitedBeforeResumeReady === true;
  const resumableFailure = opts.isResumable === true
    && (failedResume || opts.updatedAgent === true || isAbnormalExit({ exitCode: opts.exitCode, signal: opts.signal }));
  const hasRetryRecipe = !!opts.hasResumeIdentity || failedResume;
  return !opts.intentionalKill && resumableFailure && hasRetryRecipe
    && Number(opts.restartCount || 0) < Number(opts.maxAutoRestarts || 0)
    && !opts.resumeBlocked;
}

function _resumeRestartArgs(agentType, session, exitedBeforeResumeReady) {
  const retryTarget = agentType === 'codex'
    ? (session._providerResumeId || session._claudeSessionId)
    : session._claudeSessionId;
  const retrySpec = S.getResumeSpec(agentType, retryTarget);
  if (retrySpec) return retrySpec.args.slice();
  return exitedBeforeResumeReady && Array.isArray(session.args) ? session.args.slice() : [];
}

// A terminal outcome that fires before the attempt tracker ever
// recorded a startedAt for this generation (e.g. cancelled / degraded / stale-epoch-dropped) used
// to fall back to `startedAt = end`, silently reporting durMs=0 for what is really an unknown-but-
// nonzero span. Callers now merge in a fallback startedAt (see _logResumeOutcome below) before
// calling here when the tracked state has none, so `state.startedAt` already carries the right
// value when one is knowable — this function only needs to stop pretending a missing startedAt
// is "0 elapsed": durationMs is -1 (an honest "unknown", never a fabricated zero) whenever
// startedAt is still unset after that merge.
function _resumeAttemptTimings(state, endedAt) {
  const end = Number(endedAt) || Date.now();
  const startedAt = Number(state && state.startedAt) || 0;
  const firstByteAt = Number(state && state.firstByteAt) || 0;
  const frameAt = Number(state && state.frameAt) || 0;
  return {
    // Guard startedAt the same way durationMs
    // already does — a state that carries firstByteAt/frameAt but no startedAt (no tracked
    // attempt-start AND no wake-phase anchor) must report -1, not `firstByteAt - 0` (a
    // fabricated ~epoch-sized value), for the same reason durationMs never reports `end - 0`.
    firstByteMs: (startedAt && firstByteAt) ? Math.max(0, firstByteAt - startedAt) : -1,
    frameMs: (startedAt && frameAt) ? Math.max(0, frameAt - startedAt) : -1,
    durationMs: startedAt ? Math.max(0, end - startedAt) : -1,
  };
}


// The durable wake-phase channel
// (_persistResumeWakePhases above) persists ONE diagnostic row per resume, keyed by nothing the
// [resume] line itself carries — those rows are far rarer than [resume] lines, and
// the two channels share no join key. This puts the SAME phase deltas directly on every [resume]
// line instead, so every resume outcome (including exit-before-ready, the case most needed)
// carries them for free. Observation only — reads `session._wakePhases`/`_wakeStartedAt`, never
// touches a detector or a dispatch decision. postPaintMs is the headline metric:
// most of the wait lives here, after the agent's TUI has already painted,
// while CTM cannot classify a ready composer.
function _resumePhaseFields(session) {
  const p = session?._wakePhases || {};
  const anchor = Number(p.activationRequestedAt || session?._wakeStartedAt) || 0;
  const d = (k) => (anchor && p[k] ? Math.round(p[k] - anchor) : -1);
  const paint = d('tuiPaintedAt');
  const ready = d('promptReadyAt');
  return {
    admitMs: d('gateAdmittedAt'),
    spawnMs: d('spawnStartedAt'),
    ptyMs: d('ptyStartedAt'),
    firstOutMs: d('firstOutputAt'),
    paintMs: paint,
    // The headline metric: the window holding most of the wait.
    postPaintMs: (paint >= 0 && ready >= 0) ? ready - paint : -1,
  };
}

// The three codex-only pre-spawn
// suspects — rollout-index lookup, config.toml parse, SKILL.md tree
// walk — timed at their real call sites in lib/launch-plan-worker.js/lib/codex-launch-health.js
// and carried onto the session as _preSpawnTimings (read-only here, never recomputed). -1 means
// a step did not run this launch (not codex, cwd guard off, skill repair skipped during a
// restore storm), distinct from "ran in 0ms".
function _resumePreSpawnFields(session) {
  const t = session?._preSpawnTimings || {};
  const n = (k) => (Number.isFinite(Number(t[k])) ? Math.round(Number(t[k])) : -1);
  return {
    rolloutIdxMs: n('rolloutIdxMs'),
    codexCfgMs: n('codexCfgMs'),
    skillWalkMs: n('skillWalkMs'),
  };
}

// lib/resume-session-coordinator.js's classifyNow() now counts every classify pass that
// did NOT reach ready (session._classifyMisses, see recordClassifyMiss there). Surface the totals
// on the [resume] line so a stuck resume's classify history is visible without a separate query —
// a FROZEN lastClassifyReason across a long classifyFails count is evidence for (A) still loading;
// a count that keeps climbing while promptReadyMs never lands with a stable reason is evidence
// for (B) the classifier missing a ready composer.
function _resumeClassifyFields(session) {
  const m = session?._classifyMisses;
  return {
    classifyFails: m ? Number(m.total || 0) : 0,
    lastClassifyReason: m && m.lastReason ? String(m.lastReason) : '-',
  };
}

// Ready/log readers consume identity-qualified worker publication only. A missing observation
// is unknown, distinct from present legacy metadata. Turn counting stays deliberately unknown.
function _resumeHistoryFields(session) {
  if (session?._resumeAgentType !== 'codex') return { historyMode: 'unknown', rolloutTurns: -1 };
  const rolloutPath = String(session?._resumeTranscriptPath || '');
  if (!rolloutPath) return { historyMode: 'unknown', rolloutTurns: -1 };
  const meta = S.codexRolloutHistory._matchingPublishedCodexRollout(session);
  if (!meta || meta.path !== rolloutPath || meta.metadataPresent !== true) return { historyMode: 'unknown', rolloutTurns: -1 };
  const historyMode = meta.historyMode === 'paginated' ? 'paginated' : 'legacy';
  return { historyMode, rolloutTurns: -1 };
}

function _logResumeOutcome(session, outcome, extra) {
  if (!session) return;
  const opts = extra || {};
  // 'cold' = the pre-existing PTY-spawn / restore path (_clearResumeLoading et al).
  const path = opts.path === 'warm' ? 'warm' : 'cold';
  let timings;
  let agentType;
  let attempt;
  if (path === 'warm') {
    agentType = S.normalizeAgentType(session._resumeAgentType || S.detectAgentType(session.cmd)) || 'shell';
    attempt = Number(opts.attempt || 1);
    timings = { firstByteMs: -1, frameMs: -1, durationMs: Math.max(0, Number(opts.readyMs) || 0) };
  } else {
    const attemptState = S._resumeAttemptTracker.get(
      session.id,
      session._launchPlanGeneration,
    ) || {};
    // Same activation-requested anchor _resumePhaseFields reads below, so a terminal
    // outcome with no tracked attempt-start still gets a real durMs instead of a fabricated 0.
    const fallbackStartedAt = Number(session._wakePhases?.activationRequestedAt) || Number(session._wakeStartedAt) || 0;
    const timingState = attemptState.startedAt ? attemptState : { ...attemptState, startedAt: fallbackStartedAt };
    timings = _resumeAttemptTimings(timingState, opts.endedAt);
    agentType = S.normalizeAgentType(session._resumeAgentType || S.detectAgentType(session.cmd)) || 'shell';
    attempt = Number(attemptState.attempt || attemptState.failures || session._resumeAttempt || 1);
  }
  const fields = {
    agentType,
    attempt,
    outcome,
    ...timings,
    fileSize: Number(session._resumeLoadingFileSize || 0),
    predictedEtaMs: Number(session._resumeReadyEstimate?.etaMs || 0),
    etaSource: String(session._resumeReadyEstimate?.etaSource || ''),
    ...opts,
  };
  // readyMs: the server-observed edge where THIS activation reaches its terminal READY phase —
  // the point after which the server accepts and forwards input for the session. This is a
  // server-side PROXY for the client's true "keystroke accepted" moment (that edge is client-
  // side and out of scope here), not a re-derivation of it. Callers on the warm path pass
  // opts.readyMs explicitly (computed from the activation record's own startedAt/readyAt
  // timestamps — never from a timer's expiry). On the cold path, no caller passes it yet, so it
  // falls back to the existing durationMs on a 'ready' outcome (same edge _clearResumeLoading
  // already treats as ready: first-frame/first-output) and -1 otherwise.
  //
  // NOTE: this arithmetic is deliberately inlined rather than delegated to a required helper
  // (lib/resume-span.js holds the same formulas for direct unit testing). codex-resume-loading-
  // server.test.js extracts this function's body verbatim via brace-matching into a bare vm
  // sandbox that stubs only the free variables the ORIGINAL implementation referenced (console,
  // process, _resumeAttemptTracker, _resumeAttemptTimings, normalizeAgentType, detectAgentType,
  // recordSessionDiagnostic) — introducing a new outer const/require reference here would
  // ReferenceError in that sandbox. Same reasoning for reading the flag via process.env directly
  // below instead of the RESUME_SPAN_TELEMETRY module const.
  let readyMs;
  if (opts.readyMs != null) {
    const v = Number(opts.readyMs);
    readyMs = Number.isFinite(v) && v >= 0 ? Math.round(v) : -1;
  } else {
    readyMs = outcome === 'ready' ? Math.max(0, Math.round(Number(fields.durationMs) || 0)) : -1;
  }
  const firstByteMsNum = Number(fields.firstByteMs);
  const gapMs = (readyMs >= 0 && Number.isFinite(firstByteMsNum) && firstByteMsNum >= 0)
    ? readyMs - firstByteMsNum
    : -1;
  const rtCountNum = Number(opts.rtCount);
  const rtCount = Number.isFinite(rtCountNum) && rtCountNum >= 0 ? Math.round(rtCountNum) : 0;
  // A single activation can produce
  // two lines that read as independent events — a cold PTY-spawn/restore span, then a SEPARATE
  // warm-activation span for the SAME activation, both labelled path=warm. `path` alone cannot
  // distinguish "landed on an already-running session" from "rode a cold spawn to get there", so
  // append coldStart as its own field rather than overload path with a third value (keeps the
  // existing path==='warm' check at every call site and in the historical corpus meaningful
  // unchanged). On the cold path this is always true by construction (the row IS a PTY-spawn/
  // restore span); on the warm path it is whatever the caller captured from real session state
  // (session._resumeLoading at record-creation time) — never a timer or elapsed-time guess.
  const coldStart = path === 'cold' ? true : !!opts.coldStart;
  // For a non-ready outcome, `reason` (already threaded through opts and persisted
  // to the diagnostics ring by every degrade/cancel/stale-epoch call site) is the single most
  // useful field for reading ctm.log without opening sqlite — but the console line never printed
  // it. Emitted unconditionally (fixed field count, same '-' placeholder convention as exitCode/
  // code above) rather than only for non-ready outcomes, so the line's field count never varies.
  const reasonField = opts.reason ? String(opts.reason) : '-';
  // Phase + classify-miss attribution, appended after every preceding field — never
  // inserted mid-line (same append-only rule as coldStart/reason above). Emitted for EVERY
  // outcome, including exit-before-ready (the case most needed): _resumePhaseFields/
  // _resumeClassifyFields read only in-memory session state and never throw on a bare session.
  const phaseFields = _resumePhaseFields(session);
  const classifyFields = _resumeClassifyFields(session);
  // Appended after classifyFields/lastClassifyReason — never inserted mid-line, same
  // append-only rule as every field above it.
  const preSpawnFields = _resumePreSpawnFields(session);
  const probes = Math.max(0, Number(session._resumeEvidenceProbes) || 0);
  const probeApplied = Math.max(0, Number(session._resumeProbeAppliedCount) || 0);
  const probeResp = Math.max(0, Number(session._resumeProbeResponseCount) || 0);
  const probeRespMs = Number(session._resumeProbeFirstResponseMs) >= 0
    ? Number(session._resumeProbeFirstResponseMs)
    : -1;
  const probeWinMs = Number(session._resumeProbeResponseAt) > 0 && Number(session._resumeLastProbeAt) > 0
    ? Math.max(0, Number(session._resumeProbeResponseAt) - Number(session._resumeLastProbeAt))
    : -1;
  const evidenceSrc = String(session._resumeEvidenceSource || '-');
  // _resumeReadyPath has
  // no writer anywhere in the repo (bin/probe-metric-lint.js's dead-field scan confirms it) — the
  // previous 'revive' fallback read like a real diagnosis. 'unset' is the smaller, honest fix:
  // it says plainly that nothing ever assigned this field, rather than adding a writer at every
  // "genuine ready path" (a much larger, riskier change out of scope for this change). Retained
  // verbatim (never removed) so historical line parsers keep working; nothing may cite it
  // as evidence either way.
  const readyPath = String(session._resumeReadyPath || 'unset');
  // probeUndeliv/historyMode/
  // rolloutTurns/childSilentMs/coldPostPaintMs — appended last, never inserted, per the same
  // rule as every field above (verified in resume-span-coverage.test.js's golden-file test).
  const probeUndeliv = Math.max(0, Number(session._resumeProbeUndelivCount) || 0);
  const historyFields = _resumeHistoryFields(session);
  // childSilentMs: ms since the last byte actually observed from the child, at emission time.
  // session._resumeLoadingLastOutputAt is updated on every raw PTY data chunk (see the pty
  // onData handler) — the same edge _resumeLoadingLastOutputAt/quietMs already use for the
  // no-output/stalled watchdogs, never a fresh timer.
  const lastOutputAt = Number(session._resumeLoadingLastOutputAt) || 0;
  const childSilentMs = lastOutputAt > 0 ? Math.max(0, Date.now() - lastOutputAt) : -1;
  // coldPostPaintMs: postPaintMs is a STICKY SESSION field, not per-attempt — a warm row
  // repeats the preceding cold row's value verbatim. Filtering to path==='cold' here (without
  // touching postPaintMs itself, kept for historical compatibility) is the fix.
  const coldPostPaintMs = path === 'cold' ? phaseFields.postPaintMs : -1;
  if (process.env.CTM_RESUME_SPAN_TELEMETRY !== '0') {
    // Existing field names/order (agent, id, attempt, outcome, firstByteMs, frameMs, exitCode,
    // durMs, sizeMB, blocked, code) are UNCHANGED — historical cold-path rows are parsed by
    // them. path/readyMs/gapMs/rtCount/coldStart/reason/admitMs/spawnMs/ptyMs/firstOutMs/paintMs/
    // postPaintMs/classifyFails/lastClassifyReason/rolloutIdxMs/codexCfgMs/skillWalkMs are
    // appended, never inserted, so the cold-path corpus stays byte-compatible (verified in
    // resume-span-coverage.test.js).
    console.log(`[resume] agent=${agentType} id=${String(session.id || '').slice(0, 8)} attempt=${attempt} outcome=${outcome} firstByteMs=${fields.firstByteMs} frameMs=${fields.frameMs} exitCode=${fields.exitCode ?? '-'} durMs=${fields.durationMs} sizeMB=${Math.round(fields.fileSize / 1048576)} blocked=${fields.blocked ? 1 : 0} code=${fields.code || '-'} path=${path} readyMs=${readyMs} gapMs=${gapMs} rtCount=${rtCount} coldStart=${coldStart ? 1 : 0} reason=${reasonField} admitMs=${phaseFields.admitMs} spawnMs=${phaseFields.spawnMs} ptyMs=${phaseFields.ptyMs} firstOutMs=${phaseFields.firstOutMs} paintMs=${phaseFields.paintMs} postPaintMs=${phaseFields.postPaintMs} classifyFails=${classifyFields.classifyFails} lastClassifyReason=${classifyFields.lastClassifyReason} rolloutIdxMs=${preSpawnFields.rolloutIdxMs} codexCfgMs=${preSpawnFields.codexCfgMs} skillWalkMs=${preSpawnFields.skillWalkMs} probes=${probes} probeWinMs=${probeWinMs} evidenceSrc=${evidenceSrc} readyPath=${readyPath} probeApplied=${probeApplied} probeResp=${probeResp} probeRespMs=${probeRespMs} probeUndeliv=${probeUndeliv} historyMode=${historyFields.historyMode} rolloutTurns=${historyFields.rolloutTurns} childSilentMs=${childSilentMs} coldPostPaintMs=${coldPostPaintMs}`);
  }
  wsOutbound.recordSessionDiagnostic(session.id, outcome === 'ready' ? 'resume-ready' : 'resume-attempt', {
    ...fields, path, readyMs, gapMs, rtCount, coldStart, ...phaseFields, ...classifyFields,
    ...preSpawnFields, probes, probeWinMs, evidenceSrc, readyPath,
    probeApplied, probeResp, probeRespMs,
    probeUndeliv, ...historyFields, childSilentMs, coldPostPaintMs,
  });
  // The restore holder's fast path —
  // the stopped task notification can land shortly before INPUT_READY and sends no request behind it.
  // The `typeof` read is required: the logical-source vm sandboxes that eval this window
  // (tests/resume-phase-telemetry.test.js) stub the context and have no state object.
  if (outcome === 'ready') {
    session._lastResumeReadyAt = Date.now();
    const lostTaskHolder = typeof S._lostTaskAttention === 'undefined' ? null : S._lostTaskAttention;
    if (lostTaskHolder) lostTaskHolder.checkSession(session.id).catch((e) => console.error('[lost-task-attention] check failed:', e && e.message));
  }
}

// Clear the authoritative flag. Only readiness reasons reset consecutive failure accounting;
// exit/timeout paths own their failure decision before calling this helper.
function _clearResumeLoading(session, reason) {
  if (!session || !session._resumeLoading) return;
  session._resumeLoading = false;
  // This resume's loading phase just concluded (ready/blocked/exit) — release its
  // storm-budget slot, if it held one (small-transcript / ungated resumes never do).
  resumeLifecycle._releaseResumeStormBudgetIfHeld(session);
  if (session._resumeLoadingTimer) clearTimeout(session._resumeLoadingTimer);
  if (session._resumeFirstFrameWatchdogTimer) clearTimeout(session._resumeFirstFrameWatchdogTimer);
  session._resumeLoadingTimer = null;
  session._resumeFirstFrameWatchdogTimer = null;
  if (reason === 'first-frame' || reason === 'first-output') {
    const attemptState = S._resumeAttemptTracker.get(session.id, session._launchPlanGeneration);
    if (reason === 'first-frame') {
      S._resumeAttemptTracker.noteFrame(session.id, Date.now(), session._launchPlanGeneration);
    }
    _logResumeOutcome(session, 'ready', { reason });
    S._resumeAttemptTracker.ready(session.id, {
      generation: session._launchPlanGeneration,
      reason,
      attempt: attemptState?.attempt || 1,
    });
    S.clearResumeFailureExit(session);
    session._renderedFrameProbeCarry = '';
  }
  if (S.serverConfig.CTM_RESUME_LOADING_TRACE === '1' || S.serverConfig.CTM_CODEX_RESUME_LOADING_TRACE === '1') {
    console.log(`[resume-loading] agent=${session._resumeAgentType || S.detectAgentType(session.cmd) || 'shell'} id=${String(session.id || '').slice(0, 8)} cleared=${reason || 'unknown'}`);
  }
  try { heartbeatToken.broadcastSessionList(true, { reason: 'resume-loading-cleared' }); }
  catch (error) { S.errorSink.report('broadcast:session-list', error, { sessionId: session.id }); }
}

// Pure decision (test seam): is a resume-preflight failure DETERMINISTIC (quarantine) or
// TRANSIENT (keep today's backoff/retry)? The preflight lib (lib/resume-preflight.js) is owned by
// a parallel workstream and may either (a) set `deterministic:true/false` explicitly per the
// newer contract, or (b) only return one of the known deterministic `code` values (older
// contract, still in place for the pre-existing Claude gate). Treat either shape uniformly so a
// contract drift can only ever fail OPEN into "transient" (safe: keeps the pre-existing retry
// behavior) rather than silently quarantining something it shouldn't.
function _isDeterministicPreflightFailure(result) {
  if (!result || result.ok !== false) return false;
  if (result.deterministic === true) return true;
  if (result.deterministic === false) return false;
  return S._DETERMINISTIC_PREFLIGHT_CODES.has(String(result.code || ''));
}

// Pure decision (test seam), a launch_rollout_index_pending block is
// the ONLY code that ever schedules the expensive _refreshLaunchReadiness() (a full
// ~/.codex/sessions tree walk) -- and only while it's still TRANSIENT (deterministic !== true).
// A resume target locateCodexRollout has already classified as deterministically unknown/is-tab/
// missing-rollout must never trigger that walk on every client retry click.
function _shouldRefreshLaunchReadinessForBlock(code, blockDeterministic) {
  return code === 'launch_rollout_index_pending' && blockDeterministic !== true;
}

function markSessionResumeBlocked(sessionId, info = {}, site = 'unspecified') {
  const id = String(sessionId || '');
  if (!id) return null;
  const record = {
    code: info.code || 'resume_blocked',
    message: info.message || 'This session cannot resume on this host.',
    reason: info.reason || info.code || 'resume_blocked',
    agentType: info.agentType || '',
    // WHICH Claude startup dialog the screen was stopped on (or null). Plain data
    // here — the site that read the screen classified it (_claudeStartupDialogOf / the lifecycle
    // terminate below) — so this record builder stays a pure reducer of `info`.
    dialog: info.dialog || null,
    detail: String(info.detail || '').slice(-2048),
    attempts: Math.max(0, Number(info.attempts) || 0),
    blockedAt: Date.now(),
    // `deterministic` on the wire comes from the record (a watchdog block is not).
    deterministic: info.deterministic === true || S._DETERMINISTIC_PREFLIGHT_CODES.has(info.code),
    // origin + the host the session was created on + whether that host is a
    // configured sync peer + the transcript-state word. `info` wins where it already knows a fact (a
    // preflight result is never re-queried); the database fills the rest. Never throws.
    ...S.resumeOriginRecordFields(id, info),
    storeTurns: S.normalizeStoreTurns(info.storeTurns),
    checkedAt: info.checkedAt || '',
    // 'removed'|'never_seen'; only set on the two missing-transcript codes.
    localHistory: info.localHistory || (['missing_claude_transcript', 'missing_codex_rollout'].includes(info.code) ? 'unknown' : ''), lastSeenBytes: Number(info.lastSeenBytes) || 0,
    lastSeenAt: info.lastSeenAt || '', trashPath: info.trashPath || '', originalPath: info.originalPath || '', trashReason: info.trashReason || '', trashedAt: info.trashedAt || '',
    // The resume ladder's answer, only on the two missing-transcript codes.
    resumeRung: info.resumeRung || '', coverage: info.coverage || null, offerStoreFirst: info.offerStoreFirst === true, restoreError: info.restoreError || '',
  };
  S._resumeBlockedSessions.set(id, record);
  // One diagnostic names the site that set this block, so a card the user saw is always
  // attributable to a code path -- including the sites that used to log nothing at all.
  wsOutbound.recordSessionDiagnostic(id, 'resume-blocked-set', S.resumeBlockSetDetails(site, record));
  // Callers that built an info object inline get the enriched record back instead of re-reading the map.
  return record;
}

// Origin of a session whose launch metadata was just read (_cacheSessionOwnershipProjection runs before every launch plan).
function _resumeOriginForSession(sessionId) {
  try {
    return S._resumeOriginFor(S._sessionOwnershipProjectionCache.get(String(sessionId || '').trim())?.value, S._instanceIdentityAccess.getInstanceIdentity({ required: false }));
  } catch { return 'unknown'; /* expected: no cache or identity yet -> the card says it does not know */ }
}

function clearSessionResumeBlocked(sessionId) {
  const id = String(sessionId || '');
  S._resumeBlockedSessions.delete(id);
  if (typeof S._resumeAttemptTracker !== 'undefined') S._resumeAttemptTracker.reset(id);
}

function getSessionResumeBlocked(sessionId) {
  return S._resumeBlockedSessions.get(String(sessionId || '')) || null;
}

function isSessionResumeBlocked(sessionId) {
  return S._resumeBlockedSessions.has(String(sessionId || ''));
}

// Pure decision (test seam): should a deferred-restore placeholder be a candidate for the
// PROACTIVE auto-resume drain (boot / post-restore background sweep)? `isBlockedFn(id)` is
// injected so this stays testable without the live `sessions` Map / `_resumeBlockedSessions`
// module state — production passes `isSessionResumeBlocked`. A resume_blocked session is
// deliberately excluded here (don't storm on blocked sessions) but stays reachable via
// explicit user action (attach, click, "Start fresh here") — those paths consult the block
// directly (see `_startDeferredRestoreSession`), not this drain-eligibility predicate.
function _sessionEligibleForAutoResumeDrain(session, isBlockedFn) {
  // Only the two NON-normal-state arms below are skips (a session merely not being a
  // drain candidate is not). Zero return-value change; sliced into bare vm contexts by unit tests.
  if (!session || !session._restoreDeferred || session._restoreStarting || session._exited) return false;
  if (!S.sessionPolicy(session).relaunchFromRestore) {
    recordLifecycle._noteWakeSkip(session, 'DrainIneligible');
    return false;
  }
  if (typeof isBlockedFn === 'function' && isBlockedFn(session.id)) {
    recordLifecycle._noteWakeSkip(session, 'ResumeBlocked');
    return false;
  }
  return true;
}

function _resumeDrainTranscriptBytes(session) {
  const task = session?._restoreTask || {};
  const hints = [];
  const addHint = (value) => {
    const parsed = Number(value);
    if (Number.isFinite(parsed) && parsed >= 0) hints.push(parsed);
  };
  if (Object.prototype.hasOwnProperty.call(task, 'file_size')) addHint(task.file_size);
  if (Object.prototype.hasOwnProperty.call(task, 'fileSize')) addHint(task.fileSize);
  if (session && Object.prototype.hasOwnProperty.call(session, '_resumeLoadingFileSize')) {
    addHint(session._resumeLoadingFileSize);
  }
  const cachedIdentity = restoreIdentity._restoreIdentityCacheGet(session?.id, true);
  if (cachedIdentity?.resolved && Object.prototype.hasOwnProperty.call(cachedIdentity.resolved, 'file_size')) {
    addHint(cachedIdentity.resolved.file_size);
  }
  try {
    for (const entry of S.rowCursorRegistry.forCtmSession(session?.id) || []) {
      if (entry && Object.prototype.hasOwnProperty.call(entry, 'jsonlSize')) addHint(entry.jsonlSize);
    }
    for (const sourceId of [task.agent_session_id, task.claude_session_id]) {
      if (!sourceId) continue;
      const entry = S.rowCursorRegistry.get(sourceId);
      if (entry && Object.prototype.hasOwnProperty.call(entry, 'jsonlSize')) addHint(entry.jsonlSize);
    }
  } catch {}
  return {
    bytes: hints.length ? Math.max(...hints) : 0,
    known: hints.length > 0,
  };
}

function _resumeDrainDietForSession(session, mruIds, now = Date.now()) {
  const activityHint = session?.lastMeaningfulActivityAt
    ?? session?._restoreTask?.last_meaningful_activity_at
    ?? session?.createdAt;
  const parsedActivity = Number(activityHint);
  const activityKnown = Number.isFinite(parsedActivity) && parsedActivity > 0;
  const lastActiveAt = activityKnown ? parsedActivity : now;
  const transcript = _resumeDrainTranscriptBytes(session);
  return S.resumeDrainDietDecision({
    enabled: S.RESUME_DRAIN_DIET_ENABLED,
    isMru: mruIds instanceof Set && mruIds.has(String(session?.id || '')),
    idleKnown: activityKnown,
    idleMs: Math.max(0, now - lastActiveAt),
    bytesKnown: transcript.known,
    bytes: transcript.bytes,
    maxIdleMs: S.RESUME_DRAIN_MAX_IDLE_MS,
    maxBytes: S.RESUME_DRAIN_MAX_BYTES,
  });
}

// Shared failure path for BOTH the Claude and Codex resume preflight gates in handleCreate.
// Classifies the failure, quarantines it when deterministic, and notifies the given ws (present
// for an interactive create/attach; null during boot restore, where the caller —
// `_startDeferredRestoreSession` — surfaces the mark to whichever clients attach later). Returns
// whether the failure was deterministic (the caller always aborts the spawn either way).
function _notifyResumePreflightFailure(id, ws, agentType, result) {
  const message = result?.message || `Cannot resume ${agentType} session ${String(id).slice(0, 8)}.`;
  const deterministic = _isDeterministicPreflightFailure(result);
  console.warn(`[resume-preflight] session=${String(id).slice(0, 8)} agent=${agentType || '?'} code=${result?.code || 'resume_preflight_failed'} resumeId=${String(result?.resumeId || '').slice(0, 8) || '-'} deterministic=${deterministic} — ${message}`);
  wsOutbound.recordSessionDiagnostic(id, 'resume-preflight-blocked', { code: result?.code || '', resumeId: String(result?.resumeId || '').slice(0, 8), agentType: agentType || '', deterministic, hasWs: !!ws });
  recordRuntime._recordRuntimeSessionLifecycle(S.sessions.get(id) || { id }, 'degraded', {
    adapter: agentType,
    reason: result?.code || 'resume_preflight_failed',
    detail: message,
    retryable: !deterministic,
  });
  let blockedInfo = null;
  if (deterministic) {
    blockedInfo = {
      ...S.resumeBlockedRungWire(result), code: result.code || 'resume_blocked', message, agentType, detail: result.detail || '', attempts: Number(result.attempts || 0), deterministic: true,
      origin: result.origin || _resumeOriginForSession(id), storeTurns: result.storeTurns, checkedAt: result.checkedAt || new Date().toISOString(),
      localHistory: result.localHistory, lastSeenBytes: result.lastSeenBytes, lastSeenAt: result.lastSeenAt, trashPath: result.trashPath, originalPath: result.originalPath, trashReason: result.trashReason, trashedAt: result.trashedAt,
    };
    blockedInfo = markSessionResumeBlocked(id, blockedInfo, 'preflight') || blockedInfo; // The wire carries the enriched record (host + peer + transcript state)
  }
  if (!ws) return deterministic;
  if (deterministic) {
    try {
      wsOutbound._wsSend(ws, JSON.stringify(S.resumeBlockedWire(id, blockedInfo, { agentType, rungWire: S.resumeBlockedRungWire(blockedInfo) })));
    } catch {}
  } else {
    try {
      wsOutbound._wsSend(ws, JSON.stringify({ type: 'toast', level: 'error', message }));
      wsOutbound._wsSend(ws, JSON.stringify({ type: 'error', id, code: result?.code || 'resume_preflight_failed', message }));
    } catch {}
  }
  return deterministic;
}
function _transcriptGuard() {
  if (!S._transcriptGuardHandle) {
    S._transcriptGuardHandle = require('../../lib/transcript-guard-job').createGuard({
      runOwnerOp: runCtm._runCtmDbWorkerOp, isPrimary: () => S.isPrimaryInstance({ configDir: S.CONFIG_DIR }), report: S.errorSink.report,
    });
  }
  return S._transcriptGuardHandle;
}

// restore: brings every member of the transcript's unit back as a plain file (primary instance only) and
// restamps the import cursors. Resolves restoreUnit's { restored, plain, failed, skipped }.
function _restoreTranscriptFromArchive(input) {
  const guard = _transcriptGuard();
  return guard.run('restore', { ...input, isPrimary: guard.isPrimary() === true, trashRoot: S.SESSION_TRANSCRIPT_TRASH_ROOT }, { timeoutMs: 60 * 60 * 1000 });
} // A Memda log is restored before it is opened or appended to

// When the launch plan reports a missing transcript,
// ask the resume ladder where a resume can come from, try to restore an archived or trashed copy,
// and fold the rung and coverage into the plan's preflight so the card can show them. Resolves true
// `{ restored, preflight }`: restored means the plain file is back and the caller should prepare the
// launch again; otherwise preflight is the enriched object (the plan is frozen, so it is returned, not assigned).
async function _resolveMissingTranscriptRung(id, plan, agentType) {
  const preflight = plan?.resume?.preflight;
  if (!plan?.blockReason || preflight?.ok !== false) return { restored: false, preflight };
  const { resolveResumeRungOffThread } = require('../../lib/resume-from-store-client');
  const { enrichMissingTranscriptFailure } = require('../../lib/resume-rung-enrich');
  const agent = S.dbModule.getSessionIdentity(id)?.primaryAgent || {};
  const enriched = await enrichMissingTranscriptFailure(preflight, {
    ctmSessionId: id,
    jsonlPath: String(agent.jsonl_path || ''),
    agentSessionId: String(agent.agent_session_id || ''),
    timeoutMs: 15000, // a create keeps the read pool busy; the GET route's 2 s default expires here
    agentType: plan.agentType || agentType,
    resolveRung: (input) => resolveResumeRungOffThread({ ...input, dbPath: S.dbModule.getDbPath(), trashRoot: S.SESSION_TRANSCRIPT_TRASH_ROOT }),
    restore: _restoreTranscriptFromArchive,
    report: S.errorSink.report,
  });
  return { restored: enriched.restored === true, preflight: enriched.preflight || preflight }; // the launch plan is deep-frozen: hand the enriched preflight back, never assign it
}

function _notifyPreparedResumePreflightFailure(id, ws, agentType, resumePreflight) {
  const existingSession = S.sessions.get(id);
  if (!resumePreflight || resumePreflight.ok !== false) { if (existingSession) existingSession._resumeRung = null; return false; }
  if (S.MISSING_TRANSCRIPT_CODES.has(resumePreflight.code) && existingSession) {
    existingSession._resumeRung = {
      code: resumePreflight.code, message: resumePreflight.message || '', resumeId: resumePreflight.resumeId || '',
      ...S.resumeBlockedRungWire(resumePreflight), origin: resumePreflight.origin || _resumeOriginForSession(id),
    };
  }
  _notifyResumePreflightFailure(id, ws, agentType, resumePreflight);
  return true;
}

// A zero-byte watchdog catches a hung CLI; frame-capable providers then get a separate, longer
// bytes-but-no-screen watchdog. Generic env names win; the Codex name is kept for rollout compat.
function _resumeFirstByteWatchdogMs(envRaw) {
  const FLOOR_MS = 10000;
  const DEFAULT_MS = 25000;
  const n = Number(envRaw);
  return Math.max(FLOOR_MS, Number.isFinite(n) && n > 0 ? n : DEFAULT_MS);
}

// The Claude startup dialog a screen is stopped on, or null. Claude-only — the
// matcher is Claude's own screens (lib/input-readiness.js `detectClaudeStartupDialog`); a Codex
// session keeps its own detector at its own codex-gated call sites. This is a NAME, never an answer:
// nothing here types at, trusts, or dismisses the dialog.
function _claudeStartupDialogOf(agentType, text) {
  if (S.normalizeAgentType(agentType) !== 'claude') return null;
  return detectClaudeStartupDialog(text).kind || null;
}

// The human sentence for a named dialog, or '' when there is none (so callers keep their own copy).
function _claudeStartupDialogMessage(dialog, label) {
  const phrase = claudeStartupDialogPhrase(dialog);
  if (!phrase) return '';
  return `${label || 'The agent'} is waiting at ${phrase}.`;
}

function _blockResumeAttempt(session, code, message, detail) {
  if (!session) return;
  let attemptState = S._resumeAttemptTracker.get(session.id) || {};
  if (attemptState.active) {
    attemptState = S._resumeAttemptTracker.fail(session.id, {
      detail,
      endedAt: Date.now(),
    }) || attemptState;
  }
  const agentType = session._resumeAgentType || S.detectAgentType(session.cmd) || '';
  // The two legacy watchdogs (`_fireResumeLoadingSafetyTimeout` ~:715,
  // `_fireResumeFirstFrameWatchdog` ~:780) are the "bytes but no screen" blocks, so the session's
  // current attempt tail (`_resumeAttemptOutput`, the same 8 KiB tail `resumeFailureDetail` reads) is
  // where a Claude startup dialog would be — name it here, where the session is in hand, and let
  // markSessionResumeBlocked carry it onto the record.
  const dialog = _claudeStartupDialogOf(agentType, session._resumeAttemptOutput);
  const info = {
    code,
    message: dialog ? _claudeStartupDialogMessage(dialog, S.getAgentCapabilities(agentType).label) : message,
    dialog,
    detail: String(detail || ''),
    attempts: Number(attemptState.failures || attemptState.attempt || 1),
    agentType,
  };
  markSessionResumeBlocked(session.id, info, 'attempt-block');
  S.markResumeFailureExit(session, { code, source: code });
  _clearResumeLoading(session, code);
  wsOutbound.recordSessionDiagnostic(session.id, 'resume-blocked', info);
  try {
    terminalTail.broadcastToSession(session.id, session, { type: 'resume-blocked', id: session.id, ...info, deterministic: false });
  } catch (error) {
    S.errorSink.report('broadcast:resume-blocked', error, { sessionId: session.id });
  }
}

// (legacy/V2-disabled path): watchdogs mark, never kill, once the PTY has produced at least
// one byte — same contract as the coordinator's stalledMark() in lib/resume-attempt-state.js, just
// without a schema-v2 attempt object to carry it on. Broadcasts the same wire shape the client
// already reads off the schema-v2 channel (`resume.phase='slow'`, `detail.stalled`) so one client
// handler covers both. Restored to the old kill behavior when CTM_RESUME_WATCHDOG_KILL=1.
function _downgradeResumeAttempt(session, code, quietMs) {
  if (!session) return;
  wsOutbound.recordSessionDiagnostic(session.id, 'resume-stalled', {
    code,
    quietMs: Math.max(0, Math.round(Number(quietMs) || 0)),
    killed: false,
    agentType: session._resumeAgentType || S.detectAgentType(session.cmd) || '',
  });
  try {
    for (const event of S.resumeTelemetryEvents('resume-stalled', {
      provider: session._resumeAgentType || '',
      code,
    })) {
      S.telemetry.track(event.name, event.properties);
    }
  } catch {}
  try {
    terminalTail.broadcastToSession(session.id, session, {
      type: 'resume-state',
      id: session.id,
      resume: {
        schemaVersion: 2,
        generation: session._launchPlanGeneration || 0,
        revision: 0,
        phase: 'slow',
        detail: { stalled: true, code, quietMs: Math.max(0, Math.round(Number(quietMs) || 0)) },
      },
      transition: null,
    });
  } catch {}
}

function _fireResumeLoadingSafetyTimeout(session) {
  if (!session || !session._resumeLoading) return;
  const hasByte = Number(session._resumeFirstByteLoggedAt || 0) > 0;
  if (!S.RESUME_WATCHDOG_KILL_ENABLED && hasByte) {
    const quietMs = Date.now() - (Number(session._resumeLoadingLastOutputAt) || Date.now());
    _logResumeOutcome(session, 'stalled', { endedAt: Date.now(), blocked: false, code: 'resume_active_budget_exceeded', quietMs });
    _downgradeResumeAttempt(session, 'resume_active_budget_exceeded', quietMs);
    // The absolute safety cap already elapsed once; keep watching at the same cadence rather than
    // abandoning monitoring for a resume that is still alive but stuck.
    clearTimeout(session._resumeLoadingTimer);
    session._resumeLoadingTimer = setTimeout(
      () => _fireResumeLoadingSafetyTimeout(session), resumeLifecycle._resumeLoadingMaxMs(session._resumeAgentType),
    );
    return;
  }
  const label = S.getAgentCapabilities(session._resumeAgentType).label || 'The agent';
  const detail = S.resumeFailureDetail(session._resumeAgentType, session._resumeAttemptOutput || '');
  const code = _providerResumeRequiresRenderedFrame(session) ? 'resume_no_frame' : 'resume_no_output';
  _logResumeOutcome(session, 'timeout', { endedAt: Date.now(), blocked: true, code });
  _blockResumeAttempt(
    session,
    code,
    `${label} did not become ready before the resume safety deadline.`,
    detail,
  );
  try { S._killSessionProcess(session, 'resume_loading_timeout'); } catch {}
}

// Fired when the watchdog timer elapses with `session._resumeLoading` still true (no byte, no
// exit, cancelled by neither). Clears the loading flag via the existing authoritative clear (so
// the client's session-list broadcast drops `resumeLoading` exactly as it does on real output),
// then pushes a NEW terminal state carrying an honest error — the known resume_blocked reason if
// The preflight already recorded one for this session, else a generic "codex_no_output".
function _fireResumeFirstByteWatchdog(session, id) {
  if (!session || !session._resumeLoading) return; // already cleared by real output/frame/exit/manual
  const blocked = getSessionResumeBlocked(id);
  const code = blocked?.code || 'resume_no_output';
  const message = blocked?.message
    || `${S.getAgentCapabilities(session._resumeAgentType).label || 'The agent'} did not respond while resuming.`;
  _logResumeOutcome(session, 'no-output', { endedAt: Date.now(), blocked: true, code });
  _blockResumeAttempt(session, code, message, '');
  try { S._killSessionProcess(session, 'resume_no_output'); } catch {}
}

function _fireResumeFirstFrameWatchdog(session, id) {
  if (!session) return;
  const now = Date.now();
  const decision = S.resumeFirstFrameWatchdogDecision({
    resumeLoading: !!session._resumeLoading,
    requiresFrame: _providerResumeRequiresRenderedFrame(session),
    lastOutputAt: Number(session._resumeLoadingLastOutputAt) || 0,
    now,
    quietMs: S.RESUME_FIRSTFRAME_MS,
  });
  if (decision.action === 'skip') {
    // No longer eligible (frame cleared _resumeLoading, process exited, or no frame detector).
    clearTimeout(session._resumeFirstFrameWatchdogTimer);
    session._resumeFirstFrameWatchdogTimer = null;
    return;
  }
  if (decision.action === 'rearm') {
    // Still streaming — the transcript replay is making progress. Slide the deadline forward by
    // the remaining silence budget instead of killing a healthy (if slow) resume mid-replay.
    clearTimeout(session._resumeFirstFrameWatchdogTimer);
    session._resumeFirstFrameWatchdogTimer = setTimeout(
      () => _fireResumeFirstFrameWatchdog(session, id), decision.remainingMs,
    );
    return;
  }
  // decision.action === 'fail' — no frame AND the PTY has gone quiet. This watchdog only ever
  // arms after a real byte (see the ptyProcess.onData legacy-path branch above), so "fail" here
  // always means bytes flowed then stopped — the downgrade case, not a true no-byte stall.
  const quietMs = now - (Number(session._resumeLoadingLastOutputAt) || now);
  if (!S.RESUME_WATCHDOG_KILL_ENABLED) {
    _logResumeOutcome(session, 'stalled', { endedAt: now, blocked: false, code: 'resume_no_frame', quietMs });
    _downgradeResumeAttempt(session, 'resume_no_frame', quietMs);
    session._resumeFirstFrameWatchdogTimer = setTimeout(
      () => _fireResumeFirstFrameWatchdog(session, id), S.RESUME_FIRSTFRAME_MS,
    );
    return;
  }
  const label = S.getAgentCapabilities(session._resumeAgentType).label || 'The agent';
  const detail = S.resumeFailureDetail(session._resumeAgentType, session._resumeAttemptOutput || '');
  _logResumeOutcome(session, 'no-frame', { endedAt: now, blocked: true, code: 'resume_no_frame', quietMs });
  _blockResumeAttempt(
    session,
    'resume_no_frame',
    `${label} is producing output but never painted its screen.`,
    detail,
  );
  try { S._killSessionProcess(session, 'resume_no_frame'); } catch {}
}
exports._recordResumeRawSurfaceDecision = _recordResumeRawSurfaceDecision;
exports._resumeLoadingServerCore = _resumeLoadingServerCore;
exports._providerResumeRequiresRenderedFrame = _providerResumeRequiresRenderedFrame;
exports._isResumeLaunch = _isResumeLaunch;
exports._restoreLaunchKind = _restoreLaunchKind;
exports._shouldAutoRestartExitedSession = _shouldAutoRestartExitedSession;
exports._resumeRestartArgs = _resumeRestartArgs;
exports._resumeAttemptTimings = _resumeAttemptTimings;
exports._resumePhaseFields = _resumePhaseFields;
exports._resumePreSpawnFields = _resumePreSpawnFields;
exports._resumeClassifyFields = _resumeClassifyFields;
exports._resumeHistoryFields = _resumeHistoryFields;
exports._logResumeOutcome = _logResumeOutcome;
exports._clearResumeLoading = _clearResumeLoading;
exports._isDeterministicPreflightFailure = _isDeterministicPreflightFailure;
exports._shouldRefreshLaunchReadinessForBlock = _shouldRefreshLaunchReadinessForBlock;
exports.markSessionResumeBlocked = markSessionResumeBlocked;
exports._resumeOriginForSession = _resumeOriginForSession;
exports.clearSessionResumeBlocked = clearSessionResumeBlocked;
exports.getSessionResumeBlocked = getSessionResumeBlocked;
exports.isSessionResumeBlocked = isSessionResumeBlocked;
exports._sessionEligibleForAutoResumeDrain = _sessionEligibleForAutoResumeDrain;
exports._resumeDrainTranscriptBytes = _resumeDrainTranscriptBytes;
exports._resumeDrainDietForSession = _resumeDrainDietForSession;
exports._notifyResumePreflightFailure = _notifyResumePreflightFailure;
exports._transcriptGuard = _transcriptGuard;
exports._restoreTranscriptFromArchive = _restoreTranscriptFromArchive;
exports._resolveMissingTranscriptRung = _resolveMissingTranscriptRung;
exports._notifyPreparedResumePreflightFailure = _notifyPreparedResumePreflightFailure;
exports._resumeFirstByteWatchdogMs = _resumeFirstByteWatchdogMs;
exports._blockResumeAttempt = _blockResumeAttempt;
exports._downgradeResumeAttempt = _downgradeResumeAttempt;
exports._fireResumeLoadingSafetyTimeout = _fireResumeLoadingSafetyTimeout;
exports._fireResumeFirstByteWatchdog = _fireResumeFirstByteWatchdog;
exports._fireResumeFirstFrameWatchdog = _fireResumeFirstFrameWatchdog;
