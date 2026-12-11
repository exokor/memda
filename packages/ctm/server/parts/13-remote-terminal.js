const S = require('../state');
const wsOutbound = require('./01-ws-outbound');
const completeRestore = require('./03-complete-restore');
const runCtm = require('./06-run-ctm');
const getHeadless = require('./08-get-headless');
const recordRuntime = require('./14-record-runtime');
const markServer = require('./19-mark-server');
const recordLifecycle = require('./26-record-lifecycle');
const terminalTail = require('./28-terminal-tail');
// The provider composer / blocking-prompt readers. Loaded here (never through
// server/parts/30-wait-state.js — that is the cycle the sibling comment in 14-record-runtime.js names)
// and only read by the queued-resend guard below.
const providerWaiting = require('./29-provider-waiting');
const waitState = require('./30-wait-state');
const resumeLifecycle = require('./32-resume-lifecycle');
const cachedSnapshot = require('./35-cached-snapshot');
const imageDelivery = require('./36-image-delivery');
const flags = require('../../lib/env-flags');
const os = require('node:os');
const claudeTrustDialog = require('../../lib/claude-trust-dialog');
// The pure "what mode for this session" decision, kept in a lib module so it is unit
// tested without booting server.js; and the lane predicate the unattended test needs.
const resumeSummaryMode = require('../../lib/resume-summary-mode');
const { isProgramLaneSessionFor } = require('../../lib/program/lane-pin');
const queuedFollowup = require('../../lib/remote-submission-queued-followup');
const GOLIVE_MANIFEST_CACHE_TTL_MS = 30000;
const SELECT_CHOICE_FRAME_GAP_MS = 45;
const CTM_QUEUE_AUTOSEND_MAX_ATTEMPTS = 5;
const CTM_QUEUE_AUTOSEND_USER_YIELD_MS = 3000;
// After the one checked Enter the folder-trust dialog must be gone within this
// bound, re-read in TRUST_ANSWER_VERIFY_POLL_MS steps (bounded by TRUST_ANSWER_VERIFY_MAX_READS so a
// stuck reader can never spin the reconcile).
const TRUST_ANSWER_VERIFY_MS = 3000;
const TRUST_ANSWER_VERIFY_POLL_MS = 250;
const TRUST_ANSWER_VERIFY_MAX_READS = 20;
// Both bounds are about the same vendor behaviour — the widget is a fresh Ink app:
// it ignores keystrokes for a moment after it opens, and its caret repaint after a Down can land
// well after the write. A viewport read is a bounded SNAPSHOT, not a settle wait
// (`_getHeadlessViewportRead` returns the frame the mirror already holds), so the repaint must be
// POLLED, never assumed.
const TRUST_INPUT_REFUSAL_MS = 600;    // no write before this long since first sight of the dialog
const TRUST_CARET_SETTLE_MS = 3000;    // deadline for the caret to move after the one Down
const TRUST_CARET_POLL_MS = 100;
const TRUST_CARET_MAX_READS = 30;      // TRUST_CARET_SETTLE_MS / TRUST_CARET_POLL_MS
// A Down the widget swallowed is worth exactly one more tick (the caret may still be repainting);
// two is the budget because a third would mean the dialog is not answering CTM at all.
const TRUST_ANSWER_MAX_SEQUENCES = 2;
// The auto-mode-notice switch, read through lib/env-flags' boolFlag — the one
// truthiness parser — never process.env directly. The name is a LITERAL at the read site on purpose:
// tools/stabilization-flag-accessors.js only inventories a literal flag name, so a named constant would
// hide this reader from the ownership inventory's feature-flag census. The flag is declared once,
// with its default and description, in lib/env-flags.js, and its surface is registered in
// the release flag registry like every other CTM feature flag.



function _startGoliveManifestCacheTimer() {
  if (S._goliveManifestCacheTimer) return;
  const tick = () => S._goliveManifestRefreshLease.tick();
  tick();
  S._goliveManifestCacheTimer = S._perfTracker.namedInterval('timer:golive-manifest-cache', tick, GOLIVE_MANIFEST_CACHE_TTL_MS);
  if (typeof S._goliveManifestCacheTimer.unref === 'function') S._goliveManifestCacheTimer.unref();
}

function _sendRemoteJson(res, status, payload, headers = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
  res.end(JSON.stringify(payload));
}

function _isWebPromptSubmission(row) {
  return String(row?.message_type || '') === 'web.submit_prompt';
}

function _promptSubmissionStatusPayload(sessionId, messageId, remoteStatus, details = {}, row = null) {
  const publicStatus = S.promptSubmissionContract.publicSubmissionStatus(remoteStatus, details);
  if (publicStatus.reason === 'unknown_status') {
    wsOutbound.recordSessionDiagnostic(sessionId, 'prompt-submission-unknown-status', {
      messageId, remoteStatus: String(remoteStatus || ''),
    });
  }
  return {
    type: 'submit-prompt-status',
    id: sessionId,
    clientMessageId: messageId,
    ...publicStatus,
    submission: _remoteSubmissionPublic(row),
  };
}

function _broadcastPromptSubmissionStatus(sessionId, messageId, remoteStatus, details = {}, row = null) {
  const payload = _promptSubmissionStatusPayload(sessionId, messageId, remoteStatus, details, row);
  const submitter = S.promptSubmissionSubmitters.get(messageId);
  if (submitter?.readyState === 1) terminalTail._sendWsJsonBounded(submitter, payload);
  const redacted = S.submissionAck.redactSubmissionPreview(payload);
  const encoded = JSON.stringify(redacted);
  if (typeof S.wss !== 'undefined') {
    for (const client of S.wss.clients) {
      if (client === submitter || client.readyState !== 1) continue;
      wsOutbound._wsSend(client, encoded);
    }
  }
  if (remoteStatus === 'received' || payload.status !== 'accepted') {
    S.promptSubmissionCounters.increment(details.source || 'unknown', payload.status);
  }
  if (payload.status !== 'accepted' && payload.status !== 'unconfirmed') {
    S.promptSubmissionSubmitters.delete(messageId);
    wsOutbound.recordSessionDiagnostic(sessionId, 'prompt_submission_terminal', {
      lane: 'terminal', status: payload.status, signal: payload.signal || '', reason: payload.reason || '',
    });
  }
  return payload;
}

// The row read is a PRIMARY-KEY lookup, so it must not be scoped to one
// message type.
// The `readPromptSubmissionDiagnostics` op pins
// `message_type = 'web.submit_prompt'`; every other source writes `session.send_message` — a
// program-lane brief (lib/program/park-wiring.js calls submitPrompt with no messageType, so
// resolveSubmission defaults it), a program event, a phone reply — so those rows read back as
// null and `_observeRemoteSubmission` returns silently at its first `await`, leaving the
// submission at `observing` with accepted_at NULL and no `remote-submission-observe-state`
// diagnostic.
// `listRemoteSubmissions` is the domain-routed keyed reader — the op the root-prompt
// created-record proof already uses (lib/root-prompt-flow.js:404) — and it keeps the read off the
// main thread (the request zone forbids a synchronous main-DB read). lib/api/session-asks.js:608
// documents the same filter gap for owner evidence.
async function _readPromptSubmissionByMessageId(messageId) {
  const id = String(messageId || '').trim();
  if (!id) return null;
  const rows = await runCtm._runReadPoolOp('listRemoteSubmissions', {
    dbPath: S.dbModule.getDbPath(),
    options: { messageIds: [id], limit: 1 },
  }, { timeoutMs: 1000 });
  if (!Array.isArray(rows)) return null;
  return rows.find(row => row && row.message_id === id) || null;
}

function _remoteTerminalSubmissionText(text) {
  const normalized = String(text || '').replace(/\r\n?/g, '\n');
  return normalized;
}

// Build the bytes CTM actually writes into the PTY for a phone reply. Terminal
// line editors (Claude/Codex/Gemini/opencode) enable bracketed-paste mode; a
// real terminal wraps pasted multi-line text in ESC[200~ … ESC[201~ so embedded
// newlines stay literal text instead of being interpreted as submit/newline
// keypresses that fragment the message. Phone sends went in raw, so a multi-line
// reply could splatter across the composer and never submit cleanly. Wrap
// multi-line bodies for those agents; plain shells and single-line replies are
// written verbatim (the proven path).
function _remoteTerminalSubmissionUsesBracketedPaste(session) {
  return recordRuntime._remoteTerminalRequiresReadyPrompt(session);
}

function _remoteTerminalSubmissionWritePayload(session, text) {
  return S.remoteSubmissionObserver.remoteSubmissionWritePayload(text, {
    bracketedPasteCapable: _remoteTerminalSubmissionUsesBracketedPaste(session),
  });
}

// Wait for the pasted reply to render before pressing Enter, instead of a blind
// fixed delay. A TUI that has not yet committed the paste will swallow a
// premature Enter and leave the reply stuck in the composer. Wait at least
// minMs, then until the terminal output marker has been quiet for quietMs, up to
// a maxMs ceiling.
async function _waitForTerminalRenderSettle(session, options = {}) {
  const minMs = Math.max(0, Number(options.minMs || 0));
  const maxMs = Math.max(minMs, Number(options.maxMs || minMs));
  const quietMs = Math.max(16, Number(options.quietMs || 80));
  const start = Date.now();
  if (minMs > 0) await new Promise((resolve) => setTimeout(resolve, minMs));
  if (!_isLiveTerminalSession(session)) return;
  let lastMarker = cachedSnapshot._snapshotOutputMarker(session);
  let lastChangeAt = Date.now();
  while (Date.now() - start < maxMs) {
    await new Promise((resolve) => setTimeout(resolve, 20));
    const marker = cachedSnapshot._snapshotOutputMarker(session);
    if (marker !== lastMarker) {
      lastMarker = marker;
      lastChangeAt = Date.now();
      continue;
    }
    if (Date.now() - lastChangeAt >= quietMs) return;
  }
}

function _normalizeRemoteApprovalDecision(decision) {
  const text = String(decision || '').trim().toLowerCase();
  if (['approve', 'approved', 'allow', 'accept', 'yes', 'confirm'].includes(text)) return 'approve';
  if (['deny', 'denied', 'reject', 'rejected', 'cancel', 'escape', 'esc', 'no'].includes(text)) return 'deny';
  return '';
}

function _injectSessionInterrupt(session, source = 'ui') {
  const recoveryBlock = S._ownerRecovery.admissionResult(session?.id); if (recoveryBlock) return recoveryBlock; if (!session || session.type === 'memda') return { ok: false, reason: 'memda_session' };
  if (!_isLiveTerminalSession(session)) return S.dshPromptLane.interruptOr(session, { ok: false, reason: 'no_pty' });
  imageDelivery.handleInput({ auth: {} }, { id: session.id, data: '\x1b' }, { trustedInternal: true });
  wsOutbound.recordSessionDiagnostic(session.id, 'stall-interrupt', {
    source: String(source || 'ui'),
    key: 'escape',
  });
  return { ok: true };
}

function _finishRemoteApprovalResponse(sessionId, session, source) {
  completeRestore._clearServerWaitingForInput(sessionId, session);
  const buf = S.autoApprovalBuffers.get(sessionId);
  if (buf) {
    buf.reviewing = false;
    buf._workerPending = false;
    buf.pending = '';
    buf.manualReview = null;
    buf.runtimeApproval = null;
    buf.cooldown = Date.now() + S.APPROVER_POST_COOLDOWN_MS;
    S._broadcastApproverState(sessionId, S._approverState(buf));
  }
  cachedSnapshot._markTerminalLifecycleChanged(session, source);
}

function _recoveredPromptCurrentTuple(session) {
  return {
    sessionId: String(session?.id || ''), providerId: markServer._providerIdForSession(session) || '',
    resumeGeneration: Math.max(0, Number(session?._launchPlanGeneration || 0)), processGeneration: waitState._terminalProcessGeneration(session),
    outputGeneration: Math.max(0, Number(session?._outputBytesCounter || 0)),
    recoveredFrameSeq: Math.max(0, Number(session?._stateSyncLatestSeq || 0)),
    humanInputGeneration: S.approvalAgent.humanInputGeneration(session?.id),
  };
}

async function _respondToRemoteApproval(req, sessionId, decision, body = {}, message = {}) {
  const cleanDecision = _normalizeRemoteApprovalDecision(decision);
  const session = S.sessions.get(sessionId);
  if (!session) return { ok: false, error: 'session_not_found' };
  if (!_isLiveTerminalSession(session)) {
    return {
      ok: false,
      error: 'session_not_live',
      message: 'This session is not accepting terminal approval input.',
    };
  }
  if (!cleanDecision) {
    return { ok: false, error: 'invalid_approval_decision', message: 'Use approve or deny.' };
  }

  const approvalId = String(body.approval_id || body.approvalId || message.approvalId
    || message.approval_id || message.body?.approvalId || message.body?.approval_id || '').trim();
  if (!approvalId) {
    return {
      ok: false,
      error: 'approval_id_required',
      message: 'Refresh the approval card before responding.',
    };
  }
  const result = await S._humanApprovalResolver.resolveHumanApproval({
    sessionId, approvalId, decision: cleanDecision === 'deny' ? 'deny' : 'allow', source: 'mobile',
  });
  if (!result.ok) {
    wsOutbound.recordSessionDiagnostic(sessionId, 'remote-approval-respond-blocked', {
      reason: result.error || 'approval_transition_unverified',
      kind: result.lane,
      messageId: message.id || '',
    });
    return {
      ...result,
      message: 'The approval changed or could not be verified. Refresh and inspect the session.',
    };
  }
  wsOutbound.recordSessionDiagnostic(sessionId, 'remote-approval-respond', {
    decision: cleanDecision,
    source: result.viaHook ? 'remote-api-hook' : 'remote-api',
    kind: result.lane,
    messageId: message.id || '',
  });
  return result;
}

// Drive a phone's tap OR the browser's own WS `resume-prompt-select` (lib/ws/input.js:88,
// `ctx.ws` -- no `.ctmAuth`, unlike remote HTTP's `req.ctmAuth`, server.js:12519 -- forcing
// both through authenticatedRemote:true left the WS caller "transport_unavailable" forever)
// into the live agent: read the authoritative headless buffer, confirm the menu still
// matches what was tapped (fingerprint), move the highlight with arrow keys, verify it
// landed, and only then press Enter. Claude form cards toggle-then-Submit; modeled
// explicitly rather than sending extra keys for every provider.
async function _selectRemoteTerminalChoice(...args) { try { return await S.remoteSessionsApi._selectRemoteTerminalChoiceBody(...args); } finally { terminalTail._scheduleTerminalTailFlush(args[1], 0); } } // every outcome can change what the phone shows: push the tail now

// A click that provably cannot be answered must not leave the wait card up. This only
// runs when a click-time read PROVES there is no menu (read.ok===true, extractTerminalChoice found
// nothing) while the attempt is still latched AWAITING_USER — the server insisting a prompt is open
// while the live screen has none is proof of divergence. Reuses the SAME evidence check
// built (shouldVacatePrompt in lib/resume-attempt-state.js) rather than a second policy. Never
// throws into the caller's response — a read-repair failure here must not turn a clean
// choice_prompt_not_found response into a 500.
function _resumeChoiceClickRepair(sessionId, session, screen) {
  if (!S.RESUME_CLICK_REPAIR_ENABLED) return;
  try {
    const live = S.sessions.get(sessionId) || session;
    const attempt = live && live._resumeAttemptState;
    if (!attempt || attempt.phase !== S.RESUME_PHASE.AWAITING_USER) return;
    const decision = S.shouldVacatePrompt({
      readOk: true,
      activelyGenerating: waitState._providerActivelyGenerating(live, terminalTail.stripAnsi(String(screen || ''))),
      menuPresent: false, // we just proved this at the caller
    });
    if (decision.vacate) {
      S._resumeLifecycleCoordinator.dispatch(live, {
        type: S.RESUME_EVENT.PROMPT_VACATED,
        generation: live._launchPlanGeneration,
        at: Date.now(),
        reason: 'click-repair',
      });
      wsOutbound.recordSessionDiagnostic(sessionId, 'resume-choice-click-repair', {
        outcome: 'vacated',
        reason: decision.reason,
      });
      return;
    }
    // Not enough evidence to vacate outright — mark the published prompt stale so the client can
    // offer an exit (the client renders it) instead of leaving a card up that can never be answered.
    if (attempt.prompt && attempt.prompt.stale !== true) {
      attempt.prompt.stale = true;
      resumeLifecycle._publishResumeLifecycle(live, S.serializeResumeAttempt(attempt), {
        type: 'PROMPT_STALE_MARKED',
        reason: 'click-repair',
        at: Date.now(),
      });
    }
    wsOutbound.recordSessionDiagnostic(sessionId, 'resume-choice-click-repair', {
      outcome: 'marked-stale',
      reason: decision.reason,
    });
  } catch (error) {
    S.errorSink.report('resume-choice-click-repair', error, { sessionId });
  }
}

function _resumePromptRejected(sessionId, error, channel) {
  const reason = String(error || 'unknown');
  // A rejection used to be telemetry-only, so a session whose keys were refused showed nothing
  // in its own diagnostics (a past session).
  if (sessionId) wsOutbound.recordSessionDiagnostic(sessionId, 'resume-prompt-rejected', { reason, channel });
  try {
    for (const event of S.resumeTelemetryEvents('resume-prompt-rejected', { reason, channel })) {
      S.telemetry.track(event.name, event.properties);
    }
  } catch {}
  return { ok: false, error: reason };
}

function _selectResumePromptChoice(req, sessionId, body, message) {
  body = body || {};
  message = message || {};
  const session = S.sessions.get(sessionId);
  if (!session) return _resumePromptRejected(sessionId, 'session_not_found', 'choice');
  const generation = Number(body.generation || 0);
  if (!Number.isInteger(generation) || generation !== Number(session._launchPlanGeneration || 0)) {
    return _resumePromptRejected(sessionId, 'stale_resume_generation', 'choice');
  }
  const attempt = session._resumeAttemptState;
  if (!attempt || attempt.phase !== S.RESUME_PHASE.AWAITING_USER || !attempt.prompt) {
    return _resumePromptRejected(sessionId, 'resume_prompt_not_active', 'choice');
  }
  const fingerprint = String(body.fingerprint || '');
  if (!fingerprint || fingerprint !== String(attempt.prompt.fingerprint || '')) {
    return _resumePromptRejected(sessionId, 'stale_prompt', 'choice');
  }
  const validateBeforeInput = () => {
    const live = S.sessions.get(sessionId);
    if (live !== session || generation !== Number(live?._launchPlanGeneration || 0)) {
      return { ok: false, error: 'stale_resume_generation' };
    }
    const liveAttempt = live._resumeAttemptState;
    if (!liveAttempt || liveAttempt.phase !== S.RESUME_PHASE.AWAITING_USER || !liveAttempt.prompt) {
      return { ok: false, error: 'resume_prompt_not_active' };
    }
    if (String(liveAttempt.prompt.fingerprint || '') !== fingerprint) {
      return { ok: false, error: 'stale_prompt' };
    }
    return { ok: true };
  };
  return Promise.resolve(_selectRemoteTerminalChoice(req, sessionId, body, message, {
    validateBeforeInput,
  })).then((result) => {
    if (!result?.ok) {
      _resumePromptRejected(sessionId, result?.error || 'unknown', 'choice');
      return result;
    }
    const answered = S._resumeLifecycleCoordinator.promptAnswered(session, { generation, fingerprint });
    if (!answered?.ok) {
      _resumePromptRejected(sessionId, answered?.error || 'unknown', 'choice');
      return answered;
    }
    return { ...result, resume: S._resumeLifecycleCoordinator.serialize(session) };
  });
}

// The user's default answer for Claude Code's "Resume from summary" startup menu,
// set in Setup → Advanced ("Session resume"). 'ask' (default) surfaces the menu as a
// normal choice card; 'summary'/'full' auto-answer it so a resume just continues.
function _resumeSummaryDefaultMode() {
  let raw = 'ask';
  try { raw = String(S.dbModule.getSetting('ui_resume_summary_default', 'ask') || 'ask').toLowerCase().trim(); } catch {}
  return (raw === 'summary' || raw === 'full') ? raw : 'ask';
}

// Is THIS session one nobody is watching — a delegated worker or a program lane
// lead? Interactive sessions are false. Never throws: the lane lookup degrades to false, so a failed
// read can only leave today's `ask` behaviour in place.
function _isUnattendedResumeSession(session) {
  return resumeSummaryMode.unattendedResumeSession(session, {
    isWorker: (s) => typeof S.isWorkerSessionObj === 'function' && S.isWorkerSessionObj(s) === true,
    isLane: (id) => isProgramLaneSessionFor(id, { dbModule: S.dbModule }),
  });
}

// The effective mode for Claude Code's resume menu for THIS session. The owner
// setting wins when it names a real choice; otherwise an unattended session answers `summary` on its
// own, and every interactive session keeps today's `ask` (a card, no keystroke).
function _resumeSummaryModeFor(session) {
  return resumeSummaryMode.resumeSummaryModeFor(session, {
    configuredMode: _resumeSummaryDefaultMode,
    isUnattended: _isUnattendedResumeSession,
  });
}

// Server-initiated answer to the recognized resume-from-summary menu. Drives the same
// keystroke plan a phone tap would (arrow to the target option, closed-loop verify,
// then Enter), writing directly to the PTY like the auto-approver does. Returns true
// only when the option was committed; false (never throws) so the caller can fall back
// to surfacing the card for a manual answer.
async function _resumeAutoAnswerPromptSnapshot(sessionId, guard) {
  guard = guard || {};
  const generation = guard.generation;
  const fingerprint = guard.fingerprint;
  const promptKind = guard.promptKind;
  const live = S.sessions.get(sessionId);
  if (!_isLiveTerminalSession(live)
      || Number(live._launchPlanGeneration || 0) !== Number(generation || 0)
      || live._resumeAttemptState?.phase !== S.RESUME_PHASE.AWAITING_USER
      || String(live._resumeAttemptState?.prompt?.fingerprint || '') !== String(fingerprint || '')) {
    return null;
  }
  const viewportRead = await getHeadless._getHeadlessViewportRead(sessionId, 700);
  if (!viewportRead.ok) return null;
  const current = S.classifyResumeViewport({
    providerId: live._providerId || live._resumeAgentType || '',
    viewportText: viewportRead.text,
    seedProvenance: viewportRead.seedProvenance,
  });
  if (current.kind !== 'waiting'
      || String(current.prompt?.fingerprint || '') !== String(fingerprint || '')
      || (promptKind && String(current.prompt?.kind || '') !== String(promptKind))) {
    return null;
  }
  return {
    live,
    current,
    menu: S.terminalChoice.extractTerminalChoice(viewportRead.text),
  };
}

async function _autoAnswerResumeChoice(sessionId, session, menu, target, mode, guard = null) {
  try {
    const plan = S.terminalChoice.planChoiceKeystrokes({
      options: menu.options, selectedIndex: menu.selectedIndex,
      targetValue: target.value, targetLabel: target.label,
    });
    if (!plan || !session || !session.ptyProcess) return false;
    for (const frame of plan.navFrames) {
      const snapshot = guard
        ? await _resumeAutoAnswerPromptSnapshot(sessionId, guard)
        : { live: S.sessions.get(sessionId) };
      if (!snapshot || snapshot.live !== session || !snapshot.live.ptyProcess) return false;
      if (!recordLifecycle._writeLifecyclePty(snapshot.live, frame, 'resume-auto-answer-nav').posted) return false;
      if (plan.navFrames.length > 1 || frame.startsWith('\x1b')) {
        await new Promise((resolve) => setTimeout(resolve, SELECT_CHOICE_FRAME_GAP_MS));
      }
    }
    // Confirm the target landed highlighted before committing, so a miscount never
    // confirms the wrong option (matches _selectRemoteTerminalChoice's closed loop).
    if (plan.strategy === 'arrows' && plan.navFrames.length) {
      await _waitForTerminalRenderSettle(S.sessions.get(sessionId), { minMs: 80, maxMs: 600, quietMs: 120 });
      const after = S.terminalChoice.extractTerminalChoice(await getHeadless._getHeadlessText(sessionId, 700));
      const landed = after && after.options[plan.targetOrdinal] && after.options[plan.targetOrdinal].selected;
      if (!landed) return false;
    }
    const commitSnapshot = guard
      ? await _resumeAutoAnswerPromptSnapshot(sessionId, guard)
      : { live: S.sessions.get(sessionId) };
    const live = commitSnapshot?.live;
    if (!_isLiveTerminalSession(live) || live !== session || !live.ptyProcess) return false;
    if (!recordLifecycle._writeLifecyclePty(live, plan.commitFrame, 'resume-auto-answer-commit').posted) return false;
    const liveResume = live._resumeAttemptState;
    if (liveResume?.phase === S.RESUME_PHASE.AWAITING_USER && liveResume.prompt?.fingerprint) {
      S._resumeLifecycleCoordinator.promptAnswered(live, {
        generation: live._launchPlanGeneration,
        fingerprint: liveResume.prompt.fingerprint,
      });
    }
    wsOutbound.recordSessionDiagnostic(sessionId, mode === 'session-directory'
      ? 'codex-resume-cwd-auto-answer'
      : 'resume-summary-auto-answer', {
      mode, value: target.value, label: String(target.label || '').slice(0, 80), strategy: plan.strategy,
    });
    return true;
  } catch { return false; }
}

function _maybeAutoAnswerResumePrompt(session, resume) {
  if (!S.RESUME_PROMPT_FIRST_ENABLED || !session || resume?.phase !== S.RESUME_PHASE.AWAITING_USER) {
    return null;
  }
  // The hook-consent menu is NEVER eligible for an automatic answer — not as a CWD
  // chooser, not as a resume-summary choice — whatever `ui_resume_summary_default` says and
  // whatever older widget is still on screen above it. The snapshot re-validation classifies the
  // frame correctly, but the menu it hands to matchResumeSummaryChoice comes from the WHOLE
  // viewport, so an old COMPLETED summary chooser painted above the live consent menu matched and
  // committed a bare \r for the user (option 2 "Trust all and continue" durably trusts every
  // pending hook). This is a KIND exclusion, placed before any settings read, attempt
  // key/generation mutation or viewport snapshot, so the refusal costs nothing and leaves no
  // attempt metadata behind; the CWD and summary paths below keep their existing behavior and
  // generation/fingerprint fences.
  if (String(resume?.prompt?.kind || '') === 'hook-trust') return null;
  const fingerprint = String(resume.prompt?.fingerprint || '');
  const generation = Number(resume.generation || session._launchPlanGeneration || 0);
  if (!fingerprint || !generation) return null;
  const cwdAutoAnswer = S.CODEX_RESUME_CWD_GUARD_ENABLED
    && resume.prompt?.kind === 'cwd'
    && resume.prompt?.safeAutoAnswer === 'session-directory'
    && String(session._codexResumeIntendedCwd || '') !== ''
    && String(session._codexResumeIntendedCwd || '') === String(session.cwd || '');
  const mode = cwdAutoAnswer ? 'session-directory' : _resumeSummaryModeFor(session);
  if (!cwdAutoAnswer && mode !== 'summary' && mode !== 'full') return null;
  const key = `${generation}:${fingerprint}`;
  if (session._resumeAutoAnswerKey === key) return session._resumeAutoAnswerPromise || null;
  if (Number(session._resumeAutoAnswerGeneration || 0) === generation) return null;
  session._resumeAutoAnswerKey = key;
  session._resumeAutoAnswerGeneration = generation;
  const pending = (async () => {
    const promptKind = String(resume.prompt?.kind || '');
    const snapshot = await _resumeAutoAnswerPromptSnapshot(session.id, {
      generation,
      fingerprint,
      promptKind,
    });
    if (!snapshot || snapshot.live !== session) return false;
    let menu = null;
    let target = null;
    try {
      menu = snapshot.menu;
      target = cwdAutoAnswer
        ? menu?.options?.find(option => /^\s*Use session directory\b/i.test(option.label || ''))
        : S.terminalChoice.matchResumeSummaryChoice(menu, mode);
    } catch {}
    if (!menu || !target) return false;
    wsOutbound.recordSessionDiagnostic(session.id, cwdAutoAnswer
      ? 'codex-resume-cwd-auto-answer-start'
      : 'resume-summary-auto-answer-start', {
      mode,
      value: target.value,
      source: 'resume-lifecycle', unattended: _isUnattendedResumeSession(session) === true,
    });
    return _autoAnswerResumeChoice(session.id, session, menu, target, mode, {
      generation,
      fingerprint,
      promptKind,
    });
  })();
  session._resumeAutoAnswerPromise = pending;
  pending.then(
    (applied) => S.releaseResumeAutoAnswerAttempt(session, { key, generation, pending, applied }),
    () => S.releaseResumeAutoAnswerAttempt(session, { key, generation, pending, applied: false }),
  );
  return pending;
}

// Answer codex's startup update modal with "Skip", never "Update now" (its default
// highlight) and never a bare Enter (which commits whatever is highlighted). Per codex's own key
// handling — verified against codex-rs/tui/src/update_prompt.rs:130-140,
// `KeyCode::Char('2') => self.select(UpdateSelection::NotNow)` — pressing "2" alone both selects
// AND commits "Skip": select() (update_prompt.rs:149-153) sets `self.selection` immediately, and
// the prompt loop (update_prompt.rs:56-71) exits as soon as `is_done()` (selection.is_some()) is
// true. No Enter frame is needed or sent.
//
// This is deliberately NOT routed through _maybeAutoAnswerResumePrompt's generic menu navigator:
// the modal renders all three options on ONE line ("1. Update now …  2. Skip  3. Skip until next
// version"), which lib/terminal-choice.js's per-line NUMBERED_RE cannot split into distinct
// options (resume-viewport-classifier.js marks this prompt canSelectStructurally:false for
// exactly that reason) — so `classifyResumeViewport` never re-derives a matching menu either,
// meaning _resumeAutoAnswerPromptSnapshot's revalidation cannot be reused. Revalidate with the
// same detector that raised the prompt (detectCodexStartupDialog) instead.
async function _maybeAutoAnswerCodexUpdateDialog(session, resume) {
  if (!S.CTM_CODEX_UPDATE_DIALOG_SKIP_ENABLED || !session || resume?.phase !== S.RESUME_PHASE.AWAITING_USER) {
    return null;
  }
  if (String(resume.prompt?.kind || '') !== 'startup-update') return null;
  const fingerprint = String(resume.prompt?.fingerprint || '');
  const generation = Number(resume.generation || session._launchPlanGeneration || 0);
  if (!fingerprint || !generation) return null;
  const key = `${generation}:${fingerprint}`;
  if (session._resumeUpdateDialogAnswerKey === key) return session._resumeUpdateDialogAnswerPromise || null;
  session._resumeUpdateDialogAnswerKey = key;
  const pending = (async () => {
    try {
      const live = S.sessions.get(session.id);
      if (!_isLiveTerminalSession(live)
          || live !== session
          || Number(live._launchPlanGeneration || 0) !== generation
          || live._resumeAttemptState?.phase !== S.RESUME_PHASE.AWAITING_USER
          || String(live._resumeAttemptState?.prompt?.fingerprint || '') !== fingerprint) {
        return false;
      }
      const viewportRead = await getHeadless._getHeadlessViewportRead(session.id, 700);
      if (!viewportRead.ok || S.detectCodexStartupDialog(viewportRead.text).kind !== 'update') return false;
      if (!recordLifecycle._writeLifecyclePty(live, '2', 'codex-update-dialog-skip').posted) return false;
      const liveResume = live._resumeAttemptState;
      if (liveResume?.phase === S.RESUME_PHASE.AWAITING_USER
          && String(liveResume.prompt?.fingerprint || '') === fingerprint) {
        S._resumeLifecycleCoordinator.promptAnswered(live, { generation, fingerprint });
      }
      wsOutbound.recordSessionDiagnostic(session.id, 'codex-update-dialog-auto-skip', { generation, fingerprint });
      return true;
    } catch { return false; }
  })();
  session._resumeUpdateDialogAnswerPromise = pending;
  const clearIfCurrent = () => {
    if (session._resumeUpdateDialogAnswerPromise === pending) session._resumeUpdateDialogAnswerPromise = null;
  };
  pending.then(clearIfCurrent, clearIfCurrent);
  return pending;
}

// The Claude
// Code auto-mode billing notice blocks the session until a key is pressed; Enter means "continue —
// auto mode keeps working". `Esc` is NEVER sent (it cancels the action the notice is gating). Same
// discipline as _maybeAutoAnswerCodexUpdateDialog above: match the EXACT screen, revalidate the same
// fingerprint on a fresh read immediately before writing, answer at most once per process
// generation. Only lane, variant and generation are logged; never the screen text.
function _autoModeNoticeLane(session) {
  const ownership = session?._leadRouteTokenOwnership || null;
  if (ownership && ownership.purpose === 'native-claude-passthrough') return 'native';
  if (session?.lead_route?.route_id || ownership?.routeId) return 'routed';
  return 'plain';
}

function _autoModeNoticeHit(session, text) {
  try {
    const detector = S.getStateDetector(session?._providerId || 'claude-code');
    return typeof detector?.detectAutoModeBillingNotice === 'function'
      ? detector.detectAutoModeBillingNotice(String(text || ''))
      : null;
  } catch { return null; } // expected: an unknown/partial provider detector is "no hit", never a throw
}

async function _maybeAutoContinueAutoModeNotice(session, screenText) {
  if (!flags.boolFlag('CTM_AUTO_MODE_NOTICE_CONTINUE', true)) return null;
  if (!session || !_isLiveTerminalSession(session)) return null;
  if (recordRuntime._remoteTerminalAgentType(session) !== 'claude') return null;
  const generation = waitState._terminalProcessGeneration(session);
  if (session._autoModeNoticeAnsweredGen === generation) return null;
  const hit = _autoModeNoticeHit(session, screenText);
  if (!hit) return null;
  const live = S.sessions.get(session.id);
  if (live !== session
      || !_isLiveTerminalSession(live)
      || waitState._terminalProcessGeneration(live) !== generation) return null;
  const read = await getHeadless._getHeadlessViewportRead(session.id, 700);
  if (!read || !read.ok) return null;
  const recheck = _autoModeNoticeHit(live, read.text);
  if (!recheck || recheck.fingerprint !== hit.fingerprint) return null;
  session._autoModeNoticeAnsweredGen = generation;
  if (!recordLifecycle._writeLifecyclePty(live, '\r', 'auto-mode-notice-continue').posted) {
    session._autoModeNoticeAnsweredGen = undefined;
    return null;
  }
  console.log(`[ctm] auto_mode_notice_continued session=${session.id} gen=${generation} variant=${recheck.variant} lane=${_autoModeNoticeLane(session)}`);
  return true;
}

// CTM answers its OWN
// folder-trust decision. When a Claude session CTM launched shows "Accessing workspace:" and the
// bold path is one CTM already tried to trust (lib/claude-folder-trust.js), CTM moves the caret off
// CANCEL and confirms — the same answer the failed pre-write encoded, so a lost CAS never strands
// the session. The vendor focuses CANCEL first (`focus:"cancel", cancelFirst:!0`), so a blind Enter
// EXITS Claude Code and printable keys are disabled — hence: Down only when the caret is on cancel,
// `\r` only when a FRESH read proves the caret is on the confirm row, never Esc, never a digit.
//
// The two timing rules this rests on were taught by two real failures — both were a
// lost race, never a wrong keystroke: (i) the widget refuses input for ~500 ms after it opens, so no
// write happens before TRUST_INPUT_REFUSAL_MS since this dialog was first seen; (ii) a viewport read
// is a bounded SNAPSHOT, not a settle wait, so the caret repaint after Down is POLLED in
// TRUST_CARET_POLL_MS steps up to TRUST_CARET_SETTLE_MS (an early cut read the pre-Down frame,
// called the caret unknown, and stranded sessions).
//
// Per (generation, fingerprint): `_trustDialogSeen` holds the first sight, the Down-sequence budget
// and nothing else; `_trustDialogAnsweredKey` is the fence, spent only on a VERDICT (answered,
// answered_elsewhere, unverified, a refusal, a write failure). A SWALLOWED Down spends no fence, so
// the next tick may try once more (bounded by TRUST_ANSWER_MAX_SEQUENCES) — never twice inside one
// sequence, because Down moves the caret off a 2-row menu and a second one lands back on CANCEL.
// `_trustDialogAnswerInFlight` is the synchronous in-flight guard (set before the first await), so
// reconcile re-entering mid-sequence can never interleave a second sequence. Refused/unverified marks
// `_blockingScreenPolicyFailed` (which turns it into an owner question); the log names the session
// prefix, generation, variant and outcome and NEVER the path.
async function _maybeAnswerClaudeFolderTrust(session, screenText) {
  if (!flags.boolFlag('CTM_CLAUDE_TRUST_DIALOG_ANSWER', true)) return null;
  if (!session || !_isLiveTerminalSession(session)) return null;
  if (recordRuntime._remoteTerminalAgentType(session) !== 'claude') return null;
  const generation = waitState._terminalProcessGeneration(session);
  const hit = claudeTrustDialog.detectClaudeFolderTrustDialog(screenText);
  if (!hit) return null;
  const key = `${generation}:${hit.fingerprint}`;
  if (session._trustDialogAnsweredKey === key) return null;
  // CONCURRENCY. The fence is committed only after awaits, so reconcile re-entering while an
  // earlier call is mid-sequence could interleave two sequences (A verifies the caret on confirm, B
  // moves it back off with a second Down, then A's Enter picks CANCEL and EXITS Claude). This
  // synchronous in-flight guard is set BEFORE the first await and cleared in `finally`.
  if (session._trustDialogAnswerInFlight) return null;
  session._trustDialogAnswerInFlight = key;
  try {
    const live = S.sessions.get(session.id);
    if (live !== session
        || !_isLiveTerminalSession(live)
        || waitState._terminalProcessGeneration(live) !== generation) return null;
    // First sight of THIS dialog: the input-refusal clock and the Down-sequence budget hang off it.
    let seen = session._trustDialogSeen;
    if (!seen || seen.key !== key) {
      seen = { key, at: Date.now(), sequences: 0 };
      session._trustDialogSeen = seen;
    }
    // A verdict ends this (generation, fingerprint): the fence keeps every later tick out.
    const spend = () => {
      session._trustDialogAnsweredKey = key;
      if (session._trustDialogSeen === seen) session._trustDialogSeen = undefined;
    };
    const settle = (outcome, reason) => {
      console.log(`[claude-trust-dialog] session=${String(session.id).slice(0, 8)} gen=${generation} variant=${hit.variant} outcome=${outcome} ms=${Date.now() - seen.at}`);
      // The field is CURRENT state, not history: a refusal/unverified marks it (which turns it into an
      // owner question), and a dialog that ends well clears it so a stale marker cannot raise an owner
      // question for a dialog this answerer already resolved. `at` keeps the FIRST failure's
      // timestamp, so the marker's age is the age of the failure, not of the last tick.
      if (outcome === 'answered' || outcome === 'answered_elsewhere') {
        session._blockingScreenPolicyFailed = undefined;
      } else {
        const prev = session._blockingScreenPolicyFailed;
        session._blockingScreenPolicyFailed = {
          kind: 'folder_trust',
          reason: reason || outcome,
          at: prev && typeof prev.at === 'number' ? prev.at : Date.now(),
        };
      }
      return outcome;
    };
    // Only a PAINTED frame may decide the caret: `ok:false` means WE COULD NOT SEE, and a
    // `writesPending` frame is mid-ingest. The first cut let a failed read stand in for the caret
    // (It read the pre-Down frame and refused while the Down was still in flight).
    const evidence = (read) => (read && read.ok === true && read.writesPending !== true ? read : null);
    const trustedDirs = await claudeTrustDialog.trustedDirsForSession(session);
    const homeDir = os.homedir();
    const first = claudeTrustDialog.trustDialogNextStep({ hit, trustedDirs, homeDir });
    if (first.action === 'refuse') {
      // A refusal SETTLES this (generation, fingerprint): no fresh `git rev-parse`, no second log
      // line, no re-stamped `at` on every reconcile tick. Writes nothing, so it is decided before the
      // input-refusal wait below.
      spend();
      return settle(`refused:${first.reason}`, first.reason);
    }
    // (1) FRESH read: proves the screen did not move on between detection and this answer. A failed or
    // mid-ingest read, or a moved fingerprint, spends NO fence — the next tick tries again.
    const read1 = evidence(await getHeadless._getHeadlessViewportRead(session.id, 700));
    const recheck = read1 ? claudeTrustDialog.detectClaudeFolderTrustDialog(read1.text) : null;
    if (!recheck || recheck.fingerprint !== hit.fingerprint) return null;
    const step = claudeTrustDialog.trustDialogNextStep({ hit: recheck, trustedDirs, homeDir });
    if (step.action === 'refuse') {
      spend();
      return settle(`refused:${step.reason}`, step.reason);
    }
    // (2) INPUT-REFUSAL WINDOW: wait out the remainder of the ~500 ms the widget ignores
    // keystrokes for before the first write. A later sequence on the same dialog waits only what is
    // left, so the budget is spent once per dialog, not once per tick.
    const waitMs = TRUST_INPUT_REFUSAL_MS - (Date.now() - seen.at);
    if (waitMs > 0) await new Promise((resolve) => setTimeout(resolve, waitMs));
    let caret = step.action; // 'confirm' (the caret is already on the confirm row) or 'down'
    if (caret === 'down') {
      // (3) One Down per sequence, at most TRUST_ANSWER_MAX_SEQUENCES sequences per dialog. With the
      // budget gone the dialog is not answering CTM, so spend the fence and let the owner be asked.
      if (seen.sequences >= TRUST_ANSWER_MAX_SEQUENCES) {
        spend();
        return settle('refused:caret_unknown', 'caret_unknown');
      }
      seen.sequences += 1;
      if (!recordLifecycle._writeLifecyclePty(live, '\x1b[B', 'claude-trust-dialog-down').posted) {
        spend();
        return settle('refused:write_failed', 'write_failed');
      }
      // (4) CARET SETTLE: poll FRESH reads until one of the three exits below. A read of the
      // frame the mirror already held is exactly what failed the proof, so only an evidence read may
      // leave this loop early; `writesPending`/failed reads keep it polling.
      caret = null;
      const caretDeadline = Date.now() + TRUST_CARET_SETTLE_MS;
      for (let attempt = 0; attempt < TRUST_CARET_MAX_READS; attempt += 1) {
        const read = evidence(await getHeadless._getHeadlessViewportRead(session.id, 700));
        if (read) {
          const detected = claudeTrustDialog.detectClaudeFolderTrustDialog(read.text);
          // (4b) Somebody else answered it: no Enter, and the marker clears.
          if (!detected) {
            spend();
            return settle('answered_elsewhere', 'dialog_gone');
          }
          caret = claudeTrustDialog.trustDialogNextStep({ hit: detected, trustedDirs, homeDir }).action;
          // (4a) The caret reached the confirm row: this sequence ends with the one Enter.
          if (caret === 'confirm') break;
        }
        if (Date.now() >= caretDeadline) break;
        await new Promise((resolve) => setTimeout(resolve, TRUST_CARET_POLL_MS));
      }
      if (caret !== 'confirm') {
        // (4c) The latest ok read still shows the caret on CANCEL, so the Down was swallowed: this
        // sequence is refunded (no fence) and the next tick may send one more. Any other state — no ok
        // read at all, or a caret on neither row — is not retryable, so the fence is spent.
        if (caret !== 'down') spend();
        return settle('refused:caret_unknown', 'caret_unknown');
      }
    }
    // (5) Caret verified on the confirm row: exactly one Enter, then the fence is spent whatever the
    // verify loop finds (a second Enter could answer some later, unrelated dialog).
    if (!recordLifecycle._writeLifecyclePty(live, '\r', 'claude-trust-dialog-confirm').posted) {
      spend();
      return settle('refused:write_failed', 'write_failed');
    }
    spend();
    // (6) Verify the dialog is gone within TRUST_ANSWER_VERIFY_MS (bounded by a deadline AND a read
    // cap). ONLY an ok, settled read whose detect returns null counts as gone: anything else keeps
    // polling and ends as `unverified` rather than a false `answered`.
    const verifyDeadline = Date.now() + TRUST_ANSWER_VERIFY_MS;
    let gone = false;
    for (let attempt = 0; attempt < TRUST_ANSWER_VERIFY_MAX_READS; attempt += 1) {
      const read = evidence(await getHeadless._getHeadlessViewportRead(session.id, 700));
      if (read && !claudeTrustDialog.detectClaudeFolderTrustDialog(read.text)) {
        gone = true;
        break;
      }
      if (Date.now() >= verifyDeadline) break;
      await new Promise((resolve) => setTimeout(resolve, TRUST_ANSWER_VERIFY_POLL_MS));
    }
    if (!gone) return settle('unverified', 'dialog_still_shown');
    return settle('answered');
  } finally {
    if (session._trustDialogAnswerInFlight === key) session._trustDialogAnswerInFlight = undefined;
  }
}

function _remoteSubmissionPublic(row) {
  return S._remoteCommandRuntime.publicSubmission(row);
}
async function _storeRemoteSubmissionStatus(sessionId, messageId, detailsStatus, details = {}, rootJobLifetime) {
  if (!S._remoteSubmissionStatusWriter) {
    S._remoteSubmissionStatusWriter = S.createRemoteSubmissionStatusWriter({
      getDb: () => S.dbModule.getDb(), getDbPath: () => S.dbModule.getDbPath(),
      getInstanceId: () => S._instanceIdentityAccess.getCachedInstanceId(), getSession: id => S.sessions.get(id),
      updateRemoteSubmission: (...args) => S.remoteRelayStore.updateRemoteSubmission(...args), publicSubmission: row => _remoteSubmissionPublic(row),
      remoteSubmissionIdentity: (...args) => S._remoteCommandRuntime.remoteSubmissionIdentity(...args),
      broadcastSubmissionStatus: args => S._remoteCommandRuntime.broadcastSubmissionStatus(args),
      broadcastLegacyLoopbackStatus: (...args) => S._remoteCommandRuntime.broadcastLegacyLoopbackStatus(...args),
      isWebPromptSubmission: row => _isWebPromptSubmission(row), submitterMap: S.promptSubmissionSubmitters,
      redact: payload => S.submissionAck.redactSubmissionPreview(payload), buildPromptStatus: (...args) => _promptSubmissionStatusPayload(...args),
      broadcastPromptStatus: (...args) => _broadcastPromptSubmissionStatus(...args), counters: S.promptSubmissionCounters,
      runtimeResultForStatus: status => S.promptSubmissionContract.runtimeResultForSubmissionStatus(status),
      recordRuntimeInputResult: (...args) => recordRuntime._recordRuntimeInputResultForSession(...args),
      recordSessionDiagnostic: (...args) => wsOutbound.recordSessionDiagnostic(...args), send: (client, encoded) => wsOutbound._wsSend(client, encoded),
      clients: () => S.wss.clients, broadcastAll: payload => waitState.broadcastToAll(payload), errorSink: S.errorSink,
      isRootDeliveryJobLifetimeCurrent: (...args) => S.rootDeliveryRuntime.isRootDeliveryJobLifetimeCurrent(...args),
    });
  }
  const releaseObserverLifetime = rootJobLifetime !== undefined
    && /^remote-v2:[a-f0-9]{64}$/u.test(String(messageId || ''))
    && typeof S.REMOTE_SUBMISSION_FINAL_STATUSES !== 'undefined'
    && S.REMOTE_SUBMISSION_FINAL_STATUSES.has(detailsStatus)
    && typeof S.rootPromptFlow !== 'undefined';
  try {
    const stored = await S._remoteSubmissionStatusWriter(sessionId, messageId, detailsStatus, details, rootJobLifetime);
    if (detailsStatus === 'queued_by_agent') {
      // A queued_by_agent row is an
      // acknowledgement, not an end state — the transcript writes the identical text a few seconds
      // later. EVERY writer of that status (the mid-turn observer, the read-path heal) starts the
      // durable-only follow-up here, so no caller can forget it and the frozen _observeRemoteSubmission
      // stays untouched. Deliberately NOT awaited: the follow-up reads its own row and reports its own
      // read errors, so the status write never waits on it. It never types into the terminal, calls
      // handleInput, or retries Enter.
      _scheduleQueuedFollowup({ sessionId, messageId });
    }
    return stored;
  } finally {
    if (releaseObserverLifetime) S.rootPromptFlow.releaseReadOnlyLifetime(messageId, rootJobLifetime);
  }
}

async function _remoteSubmissionDurablePromptMatch(sessionId, text, options = {}) {
  return S._remoteSubmissionDurability.match(sessionId, text, options);
}

async function _healRemoteSubmissionRows(rows, capturedScope = null) {
  const originalScope = capturedScope || S._remoteCommandRuntime.captureRootPromptCoordinator();
  if (!originalScope || !originalScope.isCurrent()) return Array.isArray(rows) ? rows : [];
  const inputRows = Array.isArray(rows) ? rows : [];
  const originalSessions = capturedScope?.sessionSnapshots instanceof Map
    ? capturedScope.sessionSnapshots
    : new Map(inputRows.map(row => [row.session_id, S.sessions.get(row.session_id)]));
  const currentForRow = row => originalScope.isCurrent()
    && S.sessions.get(row.session_id) === originalSessions.get(row.session_id);
  const rootRows = inputRows.filter(row => _isWebPromptSubmission(row));
  let rootUpdates = [];
  try {
    rootUpdates = await S.rootPromptFlow.reconcileRows(rootRows, originalScope);
  } catch { rootUpdates = []; }
  if (!originalScope.isCurrent()) return inputRows;
  const rootUpdateById = new Map(rootUpdates.map(row => [row.message_id, row]));
  const healed = [];
  const evidenceSourcesBySession = new Map();
  const unmatchedBySession = new Map();
  for (const inputRow of inputRows) {
    const row = rootUpdateById.get(inputRow.message_id) || inputRow;
    if (!currentForRow(inputRow)) {
      healed.push(inputRow);
      continue;
    }
    // The follow-up timer is
    // process-local, so a queued_by_agent row whose timer died with the process is promoted here on the
    // read path (the phone GETs this list on every session open). queued_by_agent is written for web
    // prompts AND for non-web sends (phone reply, session.send_message), so this runs for ANY row still
    // in a promotable status inside the horizon — and it runs BEFORE the web/non-web branching, so every
    // other status keeps today's behaviour exactly.
    const queuedAcceptedAtMs = Number(row.accepted_at || row.created_at || 0) || 0;
    if (queuedFollowup.QUEUED_PROMOTABLE_STATUSES.has(String(row.status || ''))
        && queuedAcceptedAtMs > 0
        && (Date.now() - queuedAcceptedAtMs) <= queuedFollowup.QUEUED_FOLLOWUP_HORIZON_MS) {
      let updated = null;
      try {
        await _runQueuedFollowupStep({ sessionId: row.session_id, messageId: row.message_id }, {
          store: async (...args) => {
            const stored = await _storeRemoteSubmissionStatus(...args);
            updated = stored || null;
            return stored;
          },
        });
      } catch {
        updated = null; // a heal fault leaves the row exactly as it was; the next read retries
      }
      healed.push(currentForRow(row) ? (updated || row) : row);
      continue;
    }
    if (_isWebPromptSubmission(row)) {
      healed.push(row);
      continue;
    }
    if (!S._remoteSubmissionDurability.canHealRow(row)) {
      healed.push(row);
      continue;
    }
    let evidenceSourcesPromise = evidenceSourcesBySession.get(row.session_id);
    if (!evidenceSourcesPromise) {
      evidenceSourcesPromise = S._remoteSubmissionDurability.loadEvidenceSources(row.session_id);
      evidenceSourcesBySession.set(row.session_id, evidenceSourcesPromise);
    }
    let evidenceSources;
    try { evidenceSources = await evidenceSourcesPromise; } catch { evidenceSources = null; }
    if (!currentForRow(row)) {
      healed.push(row);
      continue;
    }
    const match = await _remoteSubmissionDurablePromptMatch(row.session_id, row.text_preview, {
      minTimestampMs: Number(row.created_at || 0) || 0,
      timestampToleranceMs: 120000,
      evidenceSources,
    });
    if (!currentForRow(row)) {
      healed.push(row);
      continue;
    }
    if (!match.matched) {
      healed.push(row);
      const ids = unmatchedBySession.get(row.session_id) || [];
      ids.push(row.message_id);
      unmatchedBySession.set(row.session_id, ids);
      continue;
    }
    const submissionLabel = _isWebPromptSubmission(row) ? 'prompt' : 'phone reply';
    const updated = await _storeRemoteSubmissionStatus(row.session_id, row.message_id, 'durable_user_message_seen', {
      reason: match.evidenceSource === 'transcript-tail'
        ? 'transcript_tail_preview_match'
        : 'prompt_preview_index_match',
      message: `The agent transcript now contains this ${submissionLabel}.`,
      attempts: row.attempts,
      source: row.result?.source || 'remote-api',
      evidenceSource: match.evidenceSource || 'message-index',
    });
    healed.push(currentForRow(row) ? (updated || row) : row);
  }
  for (const [sessionId, ids] of unmatchedBySession) {
    let sources = null; // already settled in the loop above; a rejected load was handled there as no evidence
    try { sources = await evidenceSourcesBySession.get(sessionId); } catch { sources = null; }
    wsOutbound.recordSessionDiagnostic(sessionId, 'remote-submission-heal-unmatched', {
      count: ids.length,
      messageIds: ids.slice(0, 10),
      indexedMessages: sources?.indexedMessages?.length || 0,
      sourceTailMessages: sources?.sourceTailMessages?.length || 0,
    });
  }
  return healed;
}

function _remoteSubmissionObservationCurrent(context) {
  const sessionId = String(context?.sessionId || '');
  const messageId = String(context?.messageId || '');
  const lifetime = context?.rootJobLifetime;
  if (lifetime === undefined) {
    // ROOT CAUSE. A
    // `remote-v2:<sha256>` id is the BOX-LOCAL receipt id the HTTP runtime pins on EVERY
    // `/api/remote/messages` send (`lib/remote-command-coordinator.js#runLeader`:
    // `dispatch({ ...message, id: receiptId })`), NOT a marker of a canonical root delivery: a
    // phone reply that never carried a `rootDeliveryPermit` resolves non-canonical
    // (`lib/root-terminal-input-gateway.js#resolveSubmission`) and still writes its row under
    // that id. The id-prefix fence below mistook the two for each other, so for every phone send
    // `_scheduleRemoteSubmissionObservation` returned at `scheduler_not_current` and the ladder
    // never wrote a rung — the receipt sat at `observing`/`attempts:0` until a transcript healer
    // (which a `/`-prefixed command never earns, because it makes no transcript turn) happened to
    // settle it. Only a submission the sender itself declared CANONICAL is fenced by a missing
    // lifetime; a non-canonical one is observed instead on the identity the status writer re-checks
    // at write time (`lib/remote-submission-status.js#isCurrentLifetime`). What that writer checks is
    // an IDENTITY check — the current db handle, db path, instance id and session OBJECT, never the
    // row's own identity — and its refusal is silent, so the ROW check stays the observer's own
    // (`_readPromptSubmissionByMessageId`'s `submission_row_not_found`/`submission_already_final`,
    // lib/api/remote-sessions/parts/02-functions.js).
    if (context?.canonicalRoot === false) return true;
    return !messageId.startsWith('remote-v2:');
  }
  if (!lifetime || typeof lifetime !== 'object') return false;
  try {
    return S.rootDeliveryRuntime.isRootDeliveryJobLifetimeCurrent(lifetime, sessionId, messageId)
      && lifetime.databaseHandle === S.dbModule.getDb()
      && lifetime.instanceId === S._instanceIdentityAccess.getCachedInstanceId()
      && lifetime.session === S.sessions.get(sessionId);
  } catch { return false; }
}

// Every observer exit is visible. A row
// can no longer stay `observing` silently — every path that drops the observation (before or after
// the timer fires) records one `remote-submission-observe-skip` with a reason string naming the
// exact condition, through the same diagnostics recorder `remote-submission-observe-state` uses.
// A process whose recorder is not wired (a unit fixture) still observes: it just has nowhere to put
// the note, so the guard is checked rather than assumed.
function _scheduleRemoteSubmissionObservation(context, attempt = 0) {
  const skipped = reason => {
    const sessionId = String(context?.sessionId || '').trim();
    if (!sessionId || typeof wsOutbound.recordSessionDiagnostic !== 'function') return undefined;
    // A retired root-delivery lifetime is fenced: its continuation writes nothing (remote-relay-store.test init/06).
    if (context?.rootJobLifetime !== undefined && !_remoteSubmissionObservationCurrent(context)) return undefined;
    return wsOutbound.recordSessionDiagnostic(sessionId, 'remote-submission-observe-skip', {
      messageId: String(context?.messageId || ''),
      attempt: Number(attempt) || 0,
      reason,
    });
  };
  // Unlike `skipped`, this fires even
  // when the lifetime fence above silences the skip -- a scheduler whose observation died on a
  // retired/replaced root job is exactly the silence this change wants gone. Same return/timing;
  // a throwing sink cannot alter scheduling.
  const stopped = exit => {
    try {
      const sessionId = String(context?.sessionId || '').trim();
      if (!sessionId || typeof wsOutbound.recordSessionDiagnostic !== 'function') return undefined;
      const payload = { messageId: String(context?.messageId || ''), attempt: Number(attempt) || 0, exit };
      if (context?.rootJobLifetime && typeof context.rootJobLifetime.explain === 'function') {
        let parts;
        try { parts = context.rootJobLifetime.explain(); }
        catch { parts = undefined; } // expected: diagnostics never alter delivery
        // A lifetime whose identity itself moved is silent: the record would land in the wrong database.
        if (parts && parts.committed === false) return undefined;
        if (parts) payload.lifetime = parts;
      }
      return wsOutbound.recordSessionDiagnostic(sessionId, 'remote-submission-observe-stopped', payload);
    } catch { /* expected: diagnostics never alter delivery */ return undefined; }
  };
  if (!context?.messageId) { skipped('scheduler_no_message_id'); return; }
  if (!_remoteSubmissionObservationCurrent(context)) { skipped('scheduler_not_current'); stopped('schedule_not_current'); return; }
  if (S.remoteSubmissionObservers.has(context.messageId)) {
    clearTimeout(S.remoteSubmissionObservers.get(context.messageId));
    S.remoteSubmissionObservers.delete(context.messageId);
  }
  const delay = attempt === 0 ? 0 : S.REMOTE_SUBMISSION_OBSERVE_DELAYS_MS[Math.min(attempt - 1, S.REMOTE_SUBMISSION_OBSERVE_DELAYS_MS.length - 1)];
  const timer = setTimeout(() => {
    S.remoteSubmissionObservers.delete(context.messageId);
    if (!_remoteSubmissionObservationCurrent(context)) { skipped('scheduler_timer_not_current'); stopped('schedule_not_current'); return; }
    S.remoteSessionsApi._observeRemoteSubmission(context, attempt).catch((err) => {
      if (!_remoteSubmissionObservationCurrent(context)) { skipped('scheduler_error_not_current'); return; }
      _storeRemoteSubmissionStatus(context.sessionId, context.messageId, 'needs_attention', {
        reason: 'observer_error',
        message: err && err.message ? err.message : 'Could not confirm the submission reached the agent.',
        attempts: attempt,
        source: context.source || 'remote-api',
        evidenceSource: 'observer',
      }, context.rootJobLifetime);
    });
  }, Math.max(0, Number(delay) || 0));
  if (typeof timer.unref === 'function') timer.unref();
  S.remoteSubmissionObservers.set(context.messageId, timer);
}

// The durable-only follow-up for a
// `queued_by_agent` row: it retries the transcript match on the delays in
// lib/remote-submission-queued-followup.js until the row settles to durable_user_message_seen or the
// 30-minute horizon passes. Generic, and it NEVER types into the terminal, calls handleInput, or
// retries Enter — the ONE write it can make is the final status, through _storeRemoteSubmissionStatus.
function _queuedFollowupDeps(overrides = {}) {
  return Object.assign({
    readRow: messageId => _readPromptSubmissionByMessageId(messageId),
    // The full stored text; a missing/pruned text row falls back to text_preview inside the step.
    readFullText: (messageId) => {
      const db = S.dbModule.getDb();
      return db ? S.remoteRelayStore.getSubmissionText(db, messageId) : null;
    },
    match: (sessionId, text, options) => _remoteSubmissionDurablePromptMatch(sessionId, text, options),
    store: (sessionId, messageId, status, details) => _storeRemoteSubmissionStatus(sessionId, messageId, status, details),
    recordDiagnostic: (sessionId, kind, payload) => wsOutbound.recordSessionDiagnostic(sessionId, kind, payload),
    now: () => Date.now(),
  }, overrides);
}

async function _runQueuedFollowupStep(target, overrides = {}) {
  return queuedFollowup.runQueuedFollowupStep({
    sessionId: String(target && target.sessionId || ''),
    messageId: String(target && target.messageId || ''),
  }, _queuedFollowupDeps(overrides));
}

// The scheduler. It reuses the observer timer registry (S.remoteSubmissionObservers) with the SAME
// key (messageId), so a new queued_by_agent write — or the read-path heal — replaces a pending timer
// rather than stacking one. Attempt n reschedules attempt n+1 with nextFollowupDelayMs; the delay is
// derived from the row's accepted_at, so a follow-up started after a restart expires on the same
// horizon as one started live.
async function _scheduleQueuedFollowup(target, attempt = 0) {
  const sessionId = String(target && target.sessionId || '');
  const messageId = String(target && target.messageId || '');
  if (!messageId) return;
  if (S.remoteSubmissionObservers.has(messageId)) {
    clearTimeout(S.remoteSubmissionObservers.get(messageId));
    S.remoteSubmissionObservers.delete(messageId);
  }
  let row;
  try {
    row = await _readPromptSubmissionByMessageId(messageId);
  } catch (error) {
    // REPORT: the delay read is diagnostic-only — the read-path heal covers a follow-up lost to it.
    wsOutbound.recordSessionDiagnostic(sessionId, 'remote-submission-queued-followup-read-error', {
      messageId, attempt, error: error && error.message ? error.message : String(error || ''),
    });
    return;
  }
  if (!row || !queuedFollowup.QUEUED_PROMOTABLE_STATUSES.has(String(row.status || ''))) return;
  const acceptedAtMs = Number(row.accepted_at || row.created_at || 0) || 0;
  const delay = queuedFollowup.nextFollowupDelayMs(attempt, acceptedAtMs, Date.now());
  if (delay == null) {
    // Giving up between attempts must be observable, not a silent return. Exactly one
    // diagnostic per give-up: this branch sets no timer, so the step that emits the same kind when it
    // runs past the horizon can never also run for it.
    wsOutbound.recordSessionDiagnostic(sessionId, 'remote-submission-queued-followup-expired', {
      messageId,
      acceptedAtMs,
      nowMs: Date.now(),
      attempts: row.attempts,
      source: 'schedule',
    });
    return;
  }
  const timer = setTimeout(() => {
    S.remoteSubmissionObservers.delete(messageId);
    _runQueuedFollowupStep({ sessionId, messageId }).then((outcome) => {
      if (outcome === 'not_yet') return _scheduleQueuedFollowup({ sessionId, messageId }, attempt + 1);
      return undefined;
    }).catch((error) => {
      // REPORT: a follow-up fault is diagnostic-only. Delivery truth is unchanged and the heal (or
      // the next rung) owns the row; this never becomes a needs_attention write.
      wsOutbound.recordSessionDiagnostic(sessionId, 'remote-submission-queued-followup-error', {
        messageId, attempt, error: error && error.message ? error.message : String(error || ''),
      });
    });
  }, Math.max(0, Number(delay) || 0));
  if (typeof timer.unref === 'function') timer.unref();
  S.remoteSubmissionObservers.set(messageId, timer);
}

async function _createRemoteSubmissionRecord(sessionId, text, options = {}) {
  const messageId = String(options.messageId || options.message_id || options.message?.id || '').trim();
  if (!messageId) return null;
  try {
    const messageType = options.messageType || options.message_type || options.message?.type || 'session.send_message';
    const submissionLabel = messageType === 'web.submit_prompt' ? 'prompt' : 'phone reply';
    return await S.remoteRelayStore.upsertRemoteSubmission(S.dbModule.getDb(), {
      messageId,
      sessionId,
      deviceId: options.deviceId || options.device_id || options.message?.device_id || '',
      messageType,
      text,
      status: options.status || 'received',
      attempts: 0,
      result: {
        reason: options.reason || 'received',
        message: options.messageText || `CTM received this ${submissionLabel}.`,
        source: options.source || 'remote-api',
      },
      expiresAt: Date.now() + (24 * 60 * 60 * 1000),
    });
  } catch (err) {
    wsOutbound.recordSessionDiagnostic(sessionId, 'remote-submission-create-error', {
      messageId,
      error: err && err.message ? err.message : String(err || ''),
    });
    // The diagnostic row is the durable evidence; this line is the same fact in the log, so a
    // ledger write that fails is visible without a DB read.
    console.warn(`[remote-terminal] remote-submission-create-error for ${sessionId} (messageId length ${messageId.length}):`, (err && err.message) || err);
    return null;
  }
}

// Called ONLY by the queue-autosend drain (_autoDriveBlockedSubmissions, near
// _isLiveTerminalSession) -- never by submitPromptToSession, the desktop/WS
// first-send path, which runs its own single preflight and is deliberately
// untouched: re-run the EXISTING preflight
// (_remoteTerminalSubmissionBlocker) against the CURRENT session state and,
// only if it still says go, invoke the caller's `deliver`. Never bypasses the
// preflight — a blocked submission has not written any PTY bytes, so redoing
// it with the same key is always safe. Returns { ok:false, blocker } unchanged
// so callers keep their own fallthrough (needs_attention handling, stop-the-
// drain, etc.).
//
// A queued/blocked row is re-driven LATER than the send that created it, so the screen it
// was refused against may have been replaced since. Before typing, this
// re-drive asks the two questions the ownership preflight above cannot answer — is the session showing a
// blocking prompt, and is the provider's OWN composer the thing on its live tail — and parks the row when
// either says no. Only this re-drive path is guarded: the owner's first, direct HTTP/WS send is
// deliberately untouched ("busy is never a refusal", server/parts/14-record-runtime.js:461), and a
// provider with no composer reader keeps today's behaviour (the reader answers `null`).
function _queueResendScreenRefusal(session) {
  if (!session) return null;
  let blocking = null;
  try {
    blocking = typeof providerWaiting._providerBlockingPromptNow === 'function'
      ? providerWaiting._providerBlockingPromptNow(session) : null;
  } catch { blocking = null; } // REPORT: a reader fault must not become a delivery refusal here
  if (blocking) {
    return {
      ok: false,
      error: 'session_waiting_for_approval',
      reason: blocking.reason || 'approval',
      retryable: false,
      message: blocking.message || 'This session is showing a prompt. Respond to it, then send again.',
    };
  }
  let drawn = null;
  try {
    drawn = typeof providerWaiting._providerComposerOnTailNow === 'function'
      ? providerWaiting._providerComposerOnTailNow(session) : null;
  } catch { drawn = null; } // REPORT: same — no reader answer means no guard
  if (drawn === false) {
    return {
      ok: false,
      error: 'provider_not_ready',
      reason: 'provider_not_ready',
      retryable: true,
      message: 'The session is not showing its prompt, so CTM has not typed this saved message yet.',
    };
  }
  return null;
}

async function _retryBlockedSubmissionDelivery(sessionId, deliver, text) {
  const session = S.sessions.get(sessionId);
  const blocker = recordRuntime._remoteTerminalSubmissionBlocker(sessionId, session, Date.now(), { text });
  if (blocker) return { ok: false, blocker };
  const screenRefusal = _queueResendScreenRefusal(session);
  if (screenRefusal) {
    // NOT named "…-refused": `refused`/`blocked`/`dropped`/`stalled` are freeze-family segments
    // (bin/freeze-detector-reader-lint.js FAMILY_RE), and that instrument's registry is for
    // stalls/latency/drops — a deliberate, self-healing delivery hold is not one. "parked" says what
    // happened (the row stayed put and re-arms on the next autosend tick); `reason`/`error` say why.
    wsOutbound.recordSessionDiagnostic(sessionId, 'remote-terminal-resend-parked', {
      reason: screenRefusal.reason, error: screenRefusal.error,
    });
    return { ok: false, blocker: screenRefusal };
  }
  await deliver();
  return { ok: true };
}

function submitPromptToSession(ws, sessionId, text, options = {}) {
  // Surviving-owner recovery (main): refuse before root admission so no receipt is committed
  // while recovery is pending, and answer the composer with the status frame it waits on.
  const recoveryBlock = S._ownerRecovery.admissionResult(sessionId);
  if (recoveryBlock) {
    if (ws?.readyState === 1) {
      terminalTail._sendWsJsonBounded(ws, {
        type: 'submit-prompt-status', id: sessionId,
        clientMessageId: S.agentSessionKernel.normalizeClientMessageId(options.clientMessageId) || '',
        status: recoveryBlock.status, code: recoveryBlock.code, reason: recoveryBlock.reason,
        retryable: recoveryBlock.retryable === true, message: recoveryBlock.message,
      });
    }
    return Promise.resolve(recoveryBlock);
  }
  return S.rootPromptFlow.submitWs(ws, sessionId, text, options);
}

function _isLiveTerminalSession(session) {
  return !!(session && session.ptyProcess && session.status !== 'exited' && session.status !== 'closed');
}
function _queueAutosendReasonAllowed(reason) {
  return S.CTM_QUEUE_AUTOSEND_ALLOWED_REASONS.has(String(reason || ''));
}

function _markQueueAutosendDirty(sessionId, reason) {
  if (!S.CTM_QUEUE_AUTOSEND_ENABLED) return;
  if (!sessionId || !_queueAutosendReasonAllowed(reason)) return;
  S._queueAutosendDirtySessions.add(sessionId);
  const session = S.sessions.get(sessionId);
  if (session?._turnStalledAt) markServer._maybeAutoNudgeStalledTurn(session, Date.now());
}

// Drive as many undelivered retryable blocked submissions as the current
// preflight allows, oldest first, for one session. Called on every trigger
// that plausibly means "this session just became able to accept input":
// the SessionStateBus statechange subscriber (idle/waiting_input),
// _markServerSessionTurnClosed, the 60s dirty-set sweep, and (as an
// escalation, not a delivery) the boot sweep. Never throws to its callers —
// every trigger site fires this with `void` inside its own try/catch as a
// second line of defense, but the guarantee lives here.
async function _autoDriveBlockedSubmissions(sessionId, trigger) {
  if (!S.CTM_QUEUE_AUTOSEND_ENABLED) return;
  const id = String(sessionId || '').trim();
  if (!id) return;
  const session = S.sessions.get(id);
  if (!session || !_isLiveTerminalSession(session)) return;
  if (session._autoDriveInFlight) return; // single-flight fence — set before the first await
  session._autoDriveInFlight = true;
  let driven = 0;
  let delivered = 0;
  let stoppedReason = 'complete';
  try {
    // Triggers fire from hot paths (statechange, turn-close). Yield one tick so
    // the DB reads below never run in the caller's synchronous context.
    await new Promise((resolve) => setImmediate(resolve));
    // User-yield: if the user typed into this session within the last
    // 3s, back off entirely rather than race their keystrokes into the PTY.
    // Reuses the SAME last-manual-keystroke signal the auto-approver's
    // _userIsDriving reads (approval-agent.js:242), just with a wider window.
    const lastUserActiveAt = S.approvalAgent.lastUserActiveAt(id);
    if (lastUserActiveAt && (Date.now() - lastUserActiveAt) < CTM_QUEUE_AUTOSEND_USER_YIELD_MS) {
      stoppedReason = 'user_driving';
      return;
    }
    await S.rootPromptFlow.drivePendingForSession(id, trigger);
    const db = S.dbModule.getDb();
    const rows = S.remoteRelayStore.listUndeliveredRetryableSubmissions(db, id, {
      reasons: Array.from(S.CTM_QUEUE_AUTOSEND_ALLOWED_REASONS),
      excludeWebSubmitPrompt: true,
    });
    if (!rows.length) {
      if (!S.rootPromptFlow.hasPendingForSession(id)) S._queueAutosendDirtySessions.delete(id);
      stoppedReason = 'no_rows';
      return;
    }
    for (const row of rows) {
      driven++;
      const attempts = Number(row.attempts || 0) || 0;
      const ageMs = Date.now() - (Number(row.created_at || 0) || 0);
      if (attempts >= CTM_QUEUE_AUTOSEND_MAX_ATTEMPTS || ageMs > S.CTM_QUEUE_AUTOSEND_MAX_AGE_MS) {
        await _storeRemoteSubmissionStatus(id, row.message_id, 'needs_attention', {
          reason: attempts >= CTM_QUEUE_AUTOSEND_MAX_ATTEMPTS ? 'autosend_attempts_exhausted' : 'autosend_age_exceeded',
          message: 'CTM could not deliver this queued prompt automatically. Please resend it.',
          source: row.result?.source || 'queue-autosend',
          evidenceSource: 'queue-autosend',
        });
        continue;
      }
      // Rows created after this feature landed carry the full stored text
      // (text_full, from the ctm_remote_submission_text sibling table) —
      // redeliver that byte-identical. A legacy row from before full-text
      // storage existed falls back to text_preview (whitespace-collapsed,
      // capped at 240 chars); auto-typing ALTERED text into the terminal is
      // worse than not delivering, so that fallback only redelivers when the
      // preview is provably byte-identical to what the user submitted
      // (sha256(text_preview) === text_hash). Otherwise escalate visibly and
      // let the user resend the real text.
      const deliverText = row.text_full != null ? row.text_full : (row.text_preview || '');
      if (!deliverText
        || S.remoteRelayStore.submissionTextHash(deliverText) !== String(row.text_hash || '')) {
        await _storeRemoteSubmissionStatus(id, row.message_id, 'needs_attention', {
          reason: 'autosend_text_unrecoverable',
          message: 'CTM cannot resend this prompt automatically — its full text was not stored (submitted before full-text storage). Please resend it.',
          source: row.result?.source || 'queue-autosend',
          evidenceSource: 'queue-autosend',
        });
        continue;
      }
      await S.remoteRelayStore.bumpSubmissionAttempt(db, row.message_id);
      const deliverSource = row.result?.source || 'queue-autosend';
      const retry = await _retryBlockedSubmissionDelivery(id, () => {
        const delivery = S.remoteSessionsApi._sendRemoteTerminalSubmission({ ctmAuth: {} }, id, deliverText, {
          messageId: row.message_id,
          deviceId: row.device_id,
          messageType: row.message_type || 'session.send_message',
          source: deliverSource,
          action: 'submit-prompt',
          runtimeInputPreRecorded: true,
          remoteSubmissionPreRecorded: true,
          confirmDelivery: true,
          // This delivery is a
          // QUEUED prompt's automatic re-drive, so its provenance row is `queue(<inner label>)` — and the
          // enqueuer's own stamp, stored on the record when it was created, rides back so the row can name
          // the surface the owner typed on (`row.result.originStamp` is null for a local enqueue).
          originStamp: row.result?.originStamp || null,
          queued: true,
          deliveryPath: 'queue',
        });
        return delivery.catch((error) => {
          _storeRemoteSubmissionStatus(id, row.message_id, 'failed', {
            reason: 'delivery_error',
            message: error?.message || 'Prompt delivery failed.',
            source: deliverSource,
          });
        });
      }, deliverText);
      if (!retry.ok) {
        stoppedReason = 'reblocked';
        break;
      }
      delivered++;
    }
  } catch (err) {
    stoppedReason = 'error';
    wsOutbound.recordSessionDiagnostic(id, 'queue-autosend-error', {
      trigger,
      error: err && err.message ? err.message : String(err || ''),
    });
  } finally {
    session._autoDriveInFlight = false;
    wsOutbound.recordSessionDiagnostic(id, 'queue-autosend', { trigger, driven, delivered, stoppedReason });
  }
}
exports._startGoliveManifestCacheTimer = _startGoliveManifestCacheTimer;
exports._sendRemoteJson = _sendRemoteJson;
exports._isWebPromptSubmission = _isWebPromptSubmission;
exports._promptSubmissionStatusPayload = _promptSubmissionStatusPayload;
exports._broadcastPromptSubmissionStatus = _broadcastPromptSubmissionStatus;
exports._readPromptSubmissionByMessageId = _readPromptSubmissionByMessageId;
exports._remoteTerminalSubmissionText = _remoteTerminalSubmissionText;
exports._remoteTerminalSubmissionUsesBracketedPaste = _remoteTerminalSubmissionUsesBracketedPaste;
exports._remoteTerminalSubmissionWritePayload = _remoteTerminalSubmissionWritePayload;
exports._waitForTerminalRenderSettle = _waitForTerminalRenderSettle;
exports._normalizeRemoteApprovalDecision = _normalizeRemoteApprovalDecision;
exports._injectSessionInterrupt = _injectSessionInterrupt;
exports._finishRemoteApprovalResponse = _finishRemoteApprovalResponse;
exports._recoveredPromptCurrentTuple = _recoveredPromptCurrentTuple;
exports._respondToRemoteApproval = _respondToRemoteApproval;
exports._selectRemoteTerminalChoice = _selectRemoteTerminalChoice;
exports._resumeChoiceClickRepair = _resumeChoiceClickRepair;
exports._resumePromptRejected = _resumePromptRejected;
exports._selectResumePromptChoice = _selectResumePromptChoice;
exports._resumeSummaryDefaultMode = _resumeSummaryDefaultMode;
exports._isUnattendedResumeSession = _isUnattendedResumeSession;
exports._resumeSummaryModeFor = _resumeSummaryModeFor;
exports._resumeAutoAnswerPromptSnapshot = _resumeAutoAnswerPromptSnapshot;
exports._autoAnswerResumeChoice = _autoAnswerResumeChoice;
exports._maybeAutoAnswerResumePrompt = _maybeAutoAnswerResumePrompt;
exports._maybeAutoAnswerCodexUpdateDialog = _maybeAutoAnswerCodexUpdateDialog;
exports._maybeAutoContinueAutoModeNotice = _maybeAutoContinueAutoModeNotice;
exports._maybeAnswerClaudeFolderTrust = _maybeAnswerClaudeFolderTrust;
exports._autoModeNoticeLane = _autoModeNoticeLane;
exports._autoModeNoticeHit = _autoModeNoticeHit;
exports._remoteSubmissionPublic = _remoteSubmissionPublic;
exports._storeRemoteSubmissionStatus = _storeRemoteSubmissionStatus;
exports._remoteSubmissionDurablePromptMatch = _remoteSubmissionDurablePromptMatch;
exports._healRemoteSubmissionRows = _healRemoteSubmissionRows;
exports._remoteSubmissionObservationCurrent = _remoteSubmissionObservationCurrent;
exports._scheduleRemoteSubmissionObservation = _scheduleRemoteSubmissionObservation;
exports._queuedFollowupDeps = _queuedFollowupDeps;
exports._runQueuedFollowupStep = _runQueuedFollowupStep;
exports._scheduleQueuedFollowup = _scheduleQueuedFollowup;
exports._createRemoteSubmissionRecord = _createRemoteSubmissionRecord;
exports._retryBlockedSubmissionDelivery = _retryBlockedSubmissionDelivery;
exports.submitPromptToSession = submitPromptToSession;
exports._isLiveTerminalSession = _isLiveTerminalSession;
exports._queueAutosendReasonAllowed = _queueAutosendReasonAllowed;
exports._markQueueAutosendDirty = _markQueueAutosendDirty;
exports._autoDriveBlockedSubmissions = _autoDriveBlockedSubmissions;
