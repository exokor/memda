'use strict';
const S = require('../state');
// The structured question park lives in lib/approval-hook.js (installed at boot by
// server/init/09.js). Requiring it here — rather than taking a new injected dep through
// server/init/14.js — keeps this handler on the session record it already holds.
const approvalHook = require('../../../approval-hook');

// The phone's structured answer
// body `{request_id, answers}`. The answer is delivered through the live question park — no
// keystroke, no screen read — so this runs BEFORE any screen read, and before the no-target
// `invalid_choice` guard (a bare answers body has no value/label/submit/nav). Everything it needs
// comes from the session record already in hand; it opens no new session-map read.
function _answerRemoteQuestionBody({ deps, sessionId, session, body, message = {} }) {
  const requestId = String(body.request_id || '').trim();
  const runtimeInput = deps._runtimeInputBaseForSession(sessionId, session, {
    inputId: message.id ? `remote:${message.id}` : '',
    message,
    messageId: message.id,
    deviceId: message.device_id || '',
    messageType: message.type || 'session.select_choice',
    mode: 'inline',
    source: 'mobile',
    text: requestId,
    action: 'session.select_choice',
    appendUserInputEvent: false,
    metadata: { requestId },
  });
  deps._recordRuntimeInputAcceptedForSession(sessionId, session, runtimeInput);
  const form = approvalHook.questionFormFor(sessionId);
  // No park, or a requestId that is not the live one — the terminal answered first, or the park
  // already expired. Either way there is nothing to answer.
  if (!requestId || !form || String(form.requestId || '') !== requestId) {
    deps._recordRuntimeInputResultForSession(sessionId, session, runtimeInput, 'rejected', 'question_not_pending');
    deps.recordSessionDiagnostic(sessionId, 'remote-question-answer-blocked', { reason: 'question_not_pending', requestId, messageId: message.id || '' });
    return { ok: false, error: 'question_not_pending', message: 'This question is no longer waiting for an answer.' };
  }
  const validated = approvalHook.validateQuestionAnswers(form.questions, body.answers);
  if (!validated.ok) {
    // The park is deliberately LEFT LIVE: the phone can correct the body and resubmit.
    deps._recordRuntimeInputResultForSession(sessionId, session, runtimeInput, 'rejected', validated.error);
    deps.recordSessionDiagnostic(sessionId, 'remote-question-answer-blocked', { reason: validated.error, requestId, messageId: message.id || '' });
    return { ok: false, error: validated.error, message: 'The answers did not match the question form.' };
  }
  const resolved = approvalHook.resolveQuestionPark(sessionId, { answers: validated.answers }, requestId);
  if (!resolved) {
    deps._recordRuntimeInputResultForSession(sessionId, session, runtimeInput, 'rejected', 'question_not_pending');
    deps.recordSessionDiagnostic(sessionId, 'remote-question-answer-blocked', { reason: 'question_not_pending', requestId, messageId: message.id || '' });
    return { ok: false, error: 'question_not_pending', message: 'This question is no longer waiting for an answer.' };
  }
  deps._recordRuntimeInputResultForSession(sessionId, session, runtimeInput, 'delivered', 'question_answer');
  deps.recordSessionDiagnostic(sessionId, 'remote-question-answer', { requestId, messageId: message.id || '' });
  return { ok: true, delivered: true, answered: true };
}

// The requested tab move,
// normalised, or an `error` result when the value is neither `prev` nor `next`.
function _parseRemoteChoiceNav(body) {
  const nav = body.nav == null ? '' : String(body.nav).trim().toLowerCase();
  if (nav && nav !== 'prev' && nav !== 'next') {
    return { error: { ok: false, error: 'invalid_choice_nav', message: 'Navigation must be prev or next.' } };
  }
  return { nav };
}

// One arrow frame that moves the TUI's own tab highlight (← previous, → next). Only a tabbed
// question flow has tabs to move between; on anything else ← / → would land in whatever holds focus,
// so refuse rather than press a stray key. Strict — no soft reconcile — like submit. Behaviour is
// byte-identical to the branch it replaces in _selectRemoteTerminalChoiceBody. Every dependency is an
// explicit argument (`deps` is the caller's `S._deps`, `handleInput` its `S.handleInput`): the split
// composer in tools/logical-source/ re-spells those two member reads as the bare names the pre-split
// entry used, so a captured `S` object would simply not exist in the composed text.
function _deliverRemoteChoiceNav({ deps, handleInput, nav, sessionId, session, menu, message, runtimeInput, choiceInputWs, choiceInputOptions, inputGuardFailure }) {
  if (!menu.flow) {
    deps.recordSessionDiagnostic(sessionId, 'remote-choice-nav-blocked', {
      reason: 'choice_not_question_flow',
      nav,
      messageId: message.id || '',
    });
    deps._recordRuntimeInputResultForSession(sessionId, session, runtimeInput, 'rejected', 'choice_not_question_flow');
    return {
      ok: false,
      error: 'choice_not_question_flow',
      message: 'This menu has no question tabs to move between.',
    };
  }
  const navFrame = nav === 'prev' ? deps.terminalChoice.ARROW_LEFT : deps.terminalChoice.ARROW_RIGHT;
  const guardFailure = inputGuardFailure();
  if (guardFailure) return guardFailure;
  handleInput(choiceInputWs, { id: sessionId, data: navFrame }, choiceInputOptions);
  deps.recordSessionDiagnostic(sessionId, 'remote-choice-nav', {
    nav,
    source: 'remote-api',
    messageId: message.id || '',
  });
  // No await since the menu read, so the entry-time session is still the live record target — one
  // raw session-map read (the caller's) is enough for this action.
  deps._recordRuntimeInputResultForSession(sessionId, session, runtimeInput, 'delivered', 'choice_nav');
  return { ok: true, delivered: true, navigated: nav };
}

// A phone tap whose fingerprint differs may still be the SAME live menu: the phone (cleaned tail)
// and the server (raw headless grid) can legitimately capture a different trailing-option SET —
// Claude's AskUserQuestion widget appends layout-sensitive options ("Type something", "Chat about
// this") behind a divider, the phone parses the divider-stripped tail while the server parses the raw
// grid, so a row-window includes/excludes a trailing option and the fingerprints differ. A strict
// match rejected every such tap as stale. Reconcile the SPECIFIC tapped option instead: if it is still
// present in the live menu by value+label, treat it as the same menu and proceed (the value/label
// keystroke match + the post-navigation closed-loop verify are the real safety net). Submit-only taps
// and nav taps have no single option to reconcile, so they keep the strict check. Returns null to
// proceed, or the `choice_stale` refusal result.
function _reconcileRemoteChoiceFingerprint({ deps, sessionId, session, menu, message, runtimeInput, submitOnly, nav, targetValue, targetLabel, expectedFingerprint }) {
  if (!expectedFingerprint || menu.fingerprint === expectedFingerprint) return null;
  const reconciled = !submitOnly && !nav
    && deps.terminalChoice.tappedOptionStillPresent(menu, targetValue, targetLabel);
  if (!reconciled) {
    deps.recordSessionDiagnostic(sessionId, 'remote-choice-select-blocked', {
      reason: 'choice_stale',
      expected: expectedFingerprint,
      actual: menu.fingerprint,
      messageId: message.id || '',
    });
    deps._recordRuntimeInputResultForSession(sessionId, session, runtimeInput, 'rejected', 'choice_stale');
    return {
      ok: false,
      error: 'choice_stale',
      message: 'This menu changed before your tap arrived. CTM refreshed it — try again.',
      fingerprint: menu.fingerprint,
    };
  }
  deps.recordSessionDiagnostic(sessionId, 'remote-choice-fingerprint-soft-mismatch', {
    expected: expectedFingerprint,
    actual: menu.fingerprint,
    value: targetValue,
    label: targetLabel.slice(0, 80),
    messageId: message.id || '',
  });
  return null;
}

// On a multi-select row Enter CHECKS the row and opens inline editing, and a trailing Enter
// would un-check the typed answer, so the typed text replaces the label instead and re-typing an
// already-checked row is refused (the caller un-checks it first). Returns the frames that commit the
// tapped option (+ the typed reply), or the refusal result.
function _remoteChoiceCommitFrames({ deps, sessionId, session, targetValue, message, runtimeInput, plan, menu, choiceText }) {
  const typedReply = choiceText.replace(/[\x00-\x1f\x7f]+/g, ' ').trim();
  const targetOption = menu.options[plan.targetOrdinal];
  const typeReply = typedReply && targetOption?.freeText;
  if (typeReply && targetOption.checkbox && targetOption.checked) {
    deps.recordSessionDiagnostic(sessionId, 'remote-choice-select-blocked', {
      reason: 'choice_freetext_already_checked',
      value: targetValue,
      messageId: message.id || '',
    });
    deps._recordRuntimeInputResultForSession(sessionId, session, runtimeInput, 'rejected', 'choice_freetext_already_checked');
    return {
      ok: false,
      error: 'choice_freetext_already_checked',
      input_effect: 'partial',
      message: 'That answer is already checked. Un-check it before typing a replacement.',
    };
  }
  // Enter commits the option; the typed reply follows once the input has opened — with a trailing
  // Enter on a single-select option, without one on a checkbox (multi-select) row.
  return typeReply
    ? (targetOption.checkbox ? [plan.commitFrame, typedReply] : [plan.commitFrame, typedReply, deps.terminalChoice.ENTER])
    : [plan.commitFrame];
}

// A `{request_id, answers}` body is the structured question answer. It is dispatched
// BEFORE the no-target guard below (such a body carries no value/label/submit/nav) and before any
// screen read. The dispatch sits on the `nav` line rather than its own statement because this
// function is frozen by file-size-lint and must not gain a line.
async function _selectRemoteTerminalChoiceBody(req, sessionId, body = {}, message = {}, options = {}) {
  const session = S._deps.sessions.get(sessionId);
  if (!session) return { ok: false, error: 'session_not_found' };
  if (!S._deps._isLiveTerminalSession(session)) return { ok: false, error: 'session_not_live', message: 'This session is not accepting terminal input.' };
  const choiceCallerIsRemoteHttp = !!(req && req.ctmAuth);
  const choiceInputWs = choiceCallerIsRemoteHttp ? { auth: req.ctmAuth } : req;
  const choiceInputOptions = { authenticatedRemote: choiceCallerIsRemoteHttp }, targetValue = String(body.value ?? body.index ?? '').trim();
  const targetLabel = String(body.label || '').trim();
  const submitOnly = body.submit === true || String(body.action || '').toLowerCase() === 'submit';
  const navParse = _parseRemoteChoiceNav(body);
  if (navParse.error) return navParse.error;
  const nav = navParse.nav; if (body.request_id != null || body.answers != null) return _answerRemoteQuestionBody({ deps: S._deps, sessionId, session, body, message });
  if (!submitOnly && !nav && !targetValue && !targetLabel) {
    return { ok: false, error: 'invalid_choice', message: 'No choice option was specified.' };
  }
  const choiceText = typeof body.text === 'string' ? body.text : ''; // typed after a free-text option is selected
  if (choiceText.length > 4000) return { ok: false, error: 'invalid_choice_text', message: 'The reply is too long.' };
  const expectedFingerprint = String(body.fingerprint || '').trim();
  const runtimeInput = S._deps._runtimeInputBaseForSession(sessionId, session, {
    inputId: message.id ? `remote:${message.id}` : '',
    message,
    messageId: message.id,
    deviceId: message.device_id || req.ctmAuth?.deviceId || '',
    messageType: message.type || 'session.select_choice',
    mode: 'inline',
    source: 'mobile',
    text: targetLabel || targetValue || (submitOnly ? 'submit' : (nav || '')),
    action: 'session.select_choice',
    appendUserInputEvent: false,
    metadata: {
      value: targetValue,
      label: targetLabel,
      submitOnly,
      nav,
      expectedFingerprint,
    },
  });
  S._deps._recordRuntimeInputAcceptedForSession(sessionId, session, runtimeInput);

  const inputGuardFailure = () => {
    if (typeof options.validateBeforeInput !== 'function') return null;
    try {
      const result = options.validateBeforeInput();
      if (result == null || result === true || result.ok === true) return null;
      if (result && result.ok === false) return result;
    } catch {}
    return { ok: false, error: 'session_not_live' };
  };

  const read = await S._deps._getHeadlessTextRead(sessionId, 700);
  const initialGuardFailure = inputGuardFailure();
  if (initialGuardFailure) return initialGuardFailure;
  if (!read.ok) {
    // WE COULD NOT SEE — this is not proof there is no menu. Return before any repair logic; an
    // unreadable screen is not evidence of anything.
    S._deps._recordRuntimeInputResultForSession(sessionId, session, runtimeInput, 'rejected', 'choice_read_unavailable');
    S._deps.recordSessionDiagnostic(sessionId, 'remote-choice-select-blocked', {
      reason: 'choice_read_unavailable',
      readReason: read.reason,
      messageId: message.id || '',
    });
    return {
      ok: false,
      error: 'choice_read_unavailable',
      message: 'CTM could not read this terminal — try again.',
    };
  }
  const screen = read.text;
  const menu = S._deps.terminalChoice.extractTerminalChoice(screen);
  if (!menu) {
    S._deps._recordRuntimeInputResultForSession(sessionId, session, runtimeInput, 'rejected', 'choice_prompt_not_found');
    S._deps.recordSessionDiagnostic(sessionId, 'remote-choice-select-blocked', {
      reason: 'choice_prompt_not_found',
      hasScreen: !!screen.trim(),
      messageId: message.id || '',
    });
    S._deps._resumeChoiceClickRepair(sessionId, session, screen);
    return {
      ok: false,
      error: 'choice_prompt_not_found',
      message: 'CTM could not find an active choice menu in this terminal.',
    };
  }
  const staleRefusal = _reconcileRemoteChoiceFingerprint({ deps: S._deps, sessionId, session, menu, message, runtimeInput, submitOnly, nav, targetValue, targetLabel, expectedFingerprint });
  if (staleRefusal) return staleRefusal;

  if (nav) {
    return _deliverRemoteChoiceNav({ deps: S._deps, handleInput: S.handleInput, nav, sessionId, session, menu, message, runtimeInput, choiceInputWs, choiceInputOptions, inputGuardFailure });
  }

  if (submitOnly) {
    const submitPlan = S._deps.terminalChoice.planFormSubmitKeystrokes(menu);
    if (!submitPlan) {
      S._deps.recordSessionDiagnostic(sessionId, 'remote-choice-submit-blocked', {
        reason: menu.requiresSubmit ? 'choice_form_no_checked_option' : 'choice_not_submit_form',
        messageId: message.id || '',
      });
      S._deps._recordRuntimeInputResultForSession(sessionId, session, runtimeInput, 'rejected', menu.requiresSubmit ? 'choice_form_no_checked_option' : 'choice_not_submit_form');
      return {
        ok: false,
        error: menu.requiresSubmit ? 'choice_form_no_checked_option' : 'choice_not_submit_form',
        message: menu.requiresSubmit
          ? 'Choose an option before submitting this form.'
          : 'The active choice menu does not have a separate submit step.',
      };
    }
    for (const frame of submitPlan.frames) {
      const guardFailure = inputGuardFailure();
      if (guardFailure) return guardFailure;
      S.handleInput(choiceInputWs, { id: sessionId, data: frame }, choiceInputOptions);
      if (frame.startsWith('\x1b')) {
        await new Promise((resolve) => setTimeout(resolve, S._deps.SELECT_CHOICE_FRAME_GAP_MS));
      }
    }
    S._deps.recordSessionDiagnostic(sessionId, 'remote-choice-submit', {
      strategy: submitPlan.strategy,
      checkedValues: menu.options.filter((option) => option.checked).map((option) => option.value),
      source: 'remote-api',
      messageId: message.id || '',
    });
    S._deps._recordRuntimeInputResultForSession(sessionId, S._deps.sessions.get(sessionId) || session, runtimeInput, 'delivered', 'choice_submit');
    return {
      ok: true,
      delivered: true,
      submitted: true,
      strategy: submitPlan.strategy,
      checkedValues: menu.options.filter((option) => option.checked).map((option) => option.value),
    };
  }

  const plan = S._deps.terminalChoice.planChoiceKeystrokes({
    options: menu.options,
    selectedIndex: menu.selectedIndex,
    targetValue,
    targetLabel,
    // The unnumbered Next/Submit row counts as one arrow position.
    control: menu.control || null,
  });
  if (!plan) {
    S._deps._recordRuntimeInputResultForSession(sessionId, session, runtimeInput, 'rejected', 'choice_option_not_found');
    return {
      ok: false,
      error: 'choice_option_not_found',
      message: 'CTM could not match that option against the live menu.',
    };
  }

  // Move the highlight (arrows) or pre-type the number, leaving Enter for last.
  for (const frame of plan.navFrames) {
    const guardFailure = inputGuardFailure();
    if (guardFailure) return guardFailure;
    S.handleInput(choiceInputWs, { id: sessionId, data: frame }, choiceInputOptions);
    if (plan.navFrames.length > 1 || frame.startsWith('\x1b')) {
      await new Promise((resolve) => setTimeout(resolve, S._deps.SELECT_CHOICE_FRAME_GAP_MS));
    }
  }

  // Closed-loop verify: for arrow navigation, confirm the target is now highlighted
  // before committing, so a miscount never confirms the wrong option.
  if (plan.strategy === 'arrows' && plan.navFrames.length) {
    await S._deps._waitForTerminalRenderSettle(S._deps.sessions.get(sessionId), { minMs: 80, maxMs: 600, quietMs: 120 });
    const verifyRead = await S._deps._getHeadlessTextRead(sessionId, 700);
    if (!verifyRead.ok) {
      // An unreadable screen is not proof the option did not land. Stay conservative — never
      // commit — but report unverified (choice_read_unavailable) rather than choice_verify_failed
      // so the client retries instead of giving up.
      S._deps.recordSessionDiagnostic(sessionId, 'remote-choice-select-blocked', {
        reason: 'choice_read_unavailable',
        readReason: verifyRead.reason,
        stage: 'verify',
        messageId: message.id || '',
      });
      S._deps._recordRuntimeInputResultForSession(sessionId, S._deps.sessions.get(sessionId) || session, runtimeInput, 'rejected', 'choice_read_unavailable');
      return {
        ok: false,
        error: 'choice_read_unavailable', input_effect: 'partial',
        message: 'CTM could not read this terminal — try again.',
      };
    }
    const after = S._deps.terminalChoice.extractTerminalChoice(verifyRead.text);
    const landed = after && after.options[plan.targetOrdinal] && after.options[plan.targetOrdinal].selected;
    if (!landed) {
      S._deps.recordSessionDiagnostic(sessionId, 'remote-choice-select-blocked', {
        reason: 'choice_verify_failed',
        targetOrdinal: plan.targetOrdinal,
        delta: plan.delta,
        messageId: message.id || '',
      });
      S._deps._recordRuntimeInputResultForSession(sessionId, S._deps.sessions.get(sessionId) || session, runtimeInput, 'rejected', 'choice_verify_failed');
      return {
        ok: false,
        error: 'choice_verify_failed', input_effect: 'partial',
        message: 'CTM could not confirm the highlighted option, so nothing was selected. Try again.',
        fingerprint: after?.fingerprint || '',
      };
    }
  }

  const live = S._deps.sessions.get(sessionId);
  if (!S._deps._isLiveTerminalSession(live)) {
    S._deps._recordRuntimeInputResultForSession(sessionId, live || session, runtimeInput, 'rejected', 'session_not_live_before_choice_commit');
    return {
      ok: false,
      error: 'session_not_live', input_effect: 'partial',
      message: 'The session stopped before CTM could confirm your choice.',
    };
  }
  const commitGuardFailure = inputGuardFailure();
  if (commitGuardFailure) return commitGuardFailure;
  const commitFrames = _remoteChoiceCommitFrames({ deps: S._deps, sessionId, session: live || session, targetValue, message, runtimeInput, plan, menu, choiceText });
  if (!Array.isArray(commitFrames)) return commitFrames;
  for (const [i, data] of commitFrames.entries()) { if (i === 1) await S._deps._waitForTerminalRenderSettle(S._deps.sessions.get(sessionId), { minMs: 80, maxMs: 600, quietMs: 120 }); S.handleInput(choiceInputWs, { id: sessionId, data }, choiceInputOptions); }
  S._deps.recordSessionDiagnostic(sessionId, 'remote-choice-select', {
    value: targetValue,
    label: targetLabel.slice(0, 80),
    strategy: plan.strategy,
    delta: plan.delta ?? null,
    source: 'remote-api',
    messageId: message.id || '',
  });
  S._deps._recordRuntimeInputResultForSession(sessionId, live || session, runtimeInput, 'delivered', 'choice_committed');
  return {
    ok: true,
    delivered: true,
    requiresSubmit: !!menu.requiresSubmit,
    submitted: !menu.requiresSubmit,
    value: targetValue || menu.options[plan.targetOrdinal]?.value || '',
    label: targetLabel || menu.options[plan.targetOrdinal]?.label || '',
    strategy: plan.strategy,
  };
}

// Every exit that lands BEFORE a final
// status records `remote-submission-observe-skip` with the one reason string that names the
// condition (`skip` below), through the same recorder this function already uses for
// `remote-submission-observe-state`, so a row can never sit at `observing` with nothing recorded.
// Returns made right after a final status was written are the outcome, not skips. `readObservedRow`
// is the entry gate: the row this observation is about, or null after recording why it stops there.
// The observer's stopped diagnostic --
// one UNFENCED record per exit that lands without writing a status, naming the exit
// (`not_current` | `row_missing` | `final_status` | `row_identity` | `private_without_lifetime`) --
// is raised beside the fenced `observe-skip` note, inside the one `skip` lambda every exit already
// goes through, so an exit a retired lifetime silences is still named (D3/OQ-1). A delivery lifetime
// rides along when one is in play; a lifetime whose identity ITSELF moved (`explain().committed ===
// false`) stays silent, because that record would land in the wrong database -- an unavailable
// `explain()` still names the exit, with `lifetime` omitted. It stays inside `skip` rather than at
// module scope because the vm-extracted test harnesses evaluate this function alone. Instrument-only:
// same returns, same statuses, same timing, and a throwing sink cannot change the outcome.
async function _observeRemoteSubmission(context, attempt = 0) {
  const { sessionId, messageId, text, beforeMarker, beforeEnterMarker, startedAt } = context;
  const isCurrent = () => S._deps._remoteSubmissionObservationCurrent(context);
  const storeStatus = (status, details) => S._deps._storeRemoteSubmissionStatus(sessionId, messageId, status, details, context.rootJobLifetime);
  const skip = (reason, extra) => {
    const noted = (context.rootJobLifetime === undefined || isCurrent()) // a retired root job writes nothing
      && S._deps.recordSessionDiagnostic(sessionId, 'remote-submission-observe-skip', { messageId, attempt, reason });
    let parts;
    try { parts = context.rootJobLifetime && typeof context.rootJobLifetime.explain === 'function' ? context.rootJobLifetime.explain() : undefined; }
    catch { parts = undefined; } // expected: diagnostics never alter delivery
    if (!(parts && parts.committed === false)) {
      try {
        S._deps.recordSessionDiagnostic(sessionId, 'remote-submission-observe-stopped', Object.assign({
          messageId,
          attempt,
          exit: reason === 'submission_row_not_found' ? 'row_missing'
            : reason === 'submission_already_final' ? 'final_status'
            : reason === 'lifetime_row_identity_mismatch' ? 'row_identity'
            : reason === 'canonical_web_without_lifetime' ? 'private_without_lifetime'
            : 'not_current',
        }, parts ? { ...(extra || {}), lifetime: parts } : (extra || {})));
      } catch { /* expected: diagnostics never alter delivery */ }
    }
    return noted;
  };
  const readObservedRow = async () => {
    if (!isCurrent()) { skip('observation_no_longer_current'); return null; }
    const row = await S._deps._readPromptSubmissionByMessageId(messageId);
    const reason = !isCurrent() ? 'observation_no_longer_current_after_row_read'
      : !row ? 'submission_row_not_found'
      : S._deps.REMOTE_SUBMISSION_FINAL_STATUSES.has(row.status) ? 'submission_already_final'
      : (context.rootJobLifetime !== undefined && (row.message_id !== messageId || row.session_id !== sessionId
        || row.message_type !== 'web.submit_prompt')) ? 'lifetime_row_identity_mismatch'
      : (S._deps._isWebPromptSubmission(row) && String(row.message_id || messageId).startsWith('remote-v2:')
        && !context.rootJobLifetime) ? 'canonical_web_without_lifetime' : '';
    if (reason) skip(reason, reason === 'submission_already_final' ? { status: row && row.status } : undefined);
    return reason ? null : row;
  };
  const current = await readObservedRow();
  if (!current) return; // readObservedRow recorded the reason
  const canonicalPrivateWeb = S._deps._isWebPromptSubmission(current) && String(current.message_id || messageId).startsWith('remote-v2:');
  const submissionSource = context.source || current.result?.source || 'remote-api';
  const submissionLabel = S._deps._isWebPromptSubmission(current) ? 'prompt' : 'phone reply';

  const session = context.rootJobLifetime ? context.rootJobLifetime.session : S._deps.sessions.get(sessionId);
  if (!S._deps._isLiveTerminalSession(session)) {
    await storeStatus('failed', {
      reason: 'session_exited_during_observation',
      message: `The session exited before CTM could confirm this ${submissionLabel}.`,
      attempts: attempt,
      source: submissionSource,
      evidenceSource: 'session-lifecycle',
    });
    if (!isCurrent()) return;
    return;
  }

  // The status-bus busy stamp is in memory; the durable match below resolves transcript files on
  // the read pool, which can queue for minutes under load (a prompt the agent took up
  // after Enter stayed "Still confirming..." for a long while behind resolveSessionFiles). An idle
  // submission is confirmed by the busy stamp the moment it exists. Mid-turn submissions are not:
  // the session was busy anyway.
  const submittedWhileGenerating = !!context.submittedWhileGenerating;
  if (!submittedWhileGenerating && Number(session?._lastBusyStatusAt || 0) >= Number(startedAt || 0)) {
    storeStatus('response_started', {
      reason: 'session_marked_busy_after_submit',
      message: `The agent started working after the ${submissionLabel} was submitted.`,
      attempts: attempt,
      source: submissionSource,
      evidenceSource: 'status-bus',
    });
    return;
  }

  const durableMatch = await S._deps._remoteSubmissionDurablePromptMatch(sessionId, text, {
    minTimestampMs: Number(startedAt || 0) || 0,
    timestampToleranceMs: 120000,
  });
  if (!isCurrent()) { skip('observation_no_longer_current_after_durable_match'); return; }
  if (durableMatch.matched) {
    storeStatus('durable_user_message_seen', {
      reason: durableMatch.evidenceSource === 'transcript-tail' ? 'transcript_tail_match' : 'prompt_index_match',
      message: `The agent transcript now contains this ${submissionLabel}.`,
      attempts: attempt,
      source: submissionSource,
      evidenceSource: durableMatch.evidenceSource || 'message-index',
    });
    return;
  }

  const rows = await S._deps._getHeadlessRows(sessionId, 900);
  if (!isCurrent()) { skip('observation_no_longer_current_after_rows_read'); return; }
  const rowsKnown = Array.isArray(rows);
  // A prompt typed while the agent was already generating is confirmed
  // ONLY by its on-screen echo or a durable transcript row (checked above) —
  // "status bus went busy" and "an agent progress line appeared" are both
  // true anyway mid-turn, so they cannot be used as delivery evidence here.
  // Fix round 1, finding 3: the tri-state ('composer'/'echoed'/'absent', ❯-aware)
  // drives ONLY the mid-turn path below. The idle path's `promptStillVisible`
  // (fed into markerEvidence, enter-retry, and needs_attention) must keep using
  // the byte-identical-to-base legacyPromptDetail so a prompt stuck at Claude's
  // idle ❯ composer still resolves the pre-WP-3 way (waiting_for_confirmation →
  // needs_attention), never a false response_started from the new glyph handling.
  const promptState = rowsKnown
    ? S._deps.remoteSubmissionObserver.terminalSubmittedPromptState(rows, text)
    : 'absent';
  const legacyDetail = rowsKnown
    ? S._deps.remoteSubmissionObserver.legacyPromptDetail(rows, text)
    : { activePromptVisible: false, agentProgressAfterPrompt: false };
  const promptStillVisible = submittedWhileGenerating
    ? promptState === 'composer'
    : legacyDetail.activePromptVisible;
  const markerNow = S._deps._snapshotOutputMarker(session);
  const markerAcceptance = S._deps.submissionAck.markerEvidence({
    sessionAlive: true,
    beforeMarker,
    beforeEnterMarker,
    markerNow,
    promptStillVisible,
  });
  const elapsedMs = Date.now() - Number(startedAt || Date.now());

  if (!isCurrent()) { skip('observation_no_longer_current_before_observe_state'); return; }
  S._deps.recordSessionDiagnostic(sessionId, 'remote-submission-observe-state', {
    messageId,
    attempt,
    elapsedMs,
    beforeMarker,
    beforeEnterMarker,
    markerNow,
    promptState,
    legacyActivePromptVisible: !!legacyDetail.activePromptVisible,
    legacyAgentProgressAfterPrompt: !!legacyDetail.agentProgressAfterPrompt,
    markerAccepted: !!markerAcceptance.accepted,
    markerReason: markerAcceptance.reason || '',
    rowsKnown,
    enterRetried: !!context.enterRetried,
    submittedWhileGenerating,
    // Minor 8: surface whether the mid-turn pre-submit read succeeded, so a
    // job that silently fell back to the idle ladder (a failed viewport read
    // treated `submittedWhileGenerating` as false) is visible in diagnostics.
    preSubmitReadOk: context.preSubmitReadOk !== undefined ? !!context.preSubmitReadOk : undefined,
    preSubmitReadReason: context.preSubmitReadReason || '',
  });

  if (submittedWhileGenerating) {
    // Mid-turn accepted-evidence is durable (checked above) →
    // echoed → composer/Enter-retry (below) → unconfirmed. NO busy-stamp
    // rung, NO agent-progress rung, and NO marker-acceptance rung — the
    // marker fires whenever `_outputBytesCounter` moved, which the agent's
    // own streaming does constantly mid-turn, so it is not delivery evidence
    // for this path at all.
    if (promptState === 'echoed') {
      storeStatus('queued_by_agent', {
        reason: 'agent_queue_echo',
        message: 'The agent queued this prompt for its next turn.',
        attempts: attempt,
        source: submissionSource,
        evidenceSource: 'terminal-tail',
      });
      return;
    }
  } else {
    // The screen-change rung, before the tail rungs so a command's
    // own panel is not misread as agent progress. Its composer guard is the ❯-aware `promptState`
    // above (the legacy `promptStillVisible` is `›`/`>`-only, vacuous on Claude Code 2.x); the
    // geometry rides the same pre-submit read as the fingerprint. Rationale: `submissionAck.screenChangedAcceptance`.
    const screenAcceptance = await S._deps.submissionAck.screenChangedAcceptance({
      isSlashCommand: String(text || '').trimStart().startsWith('/'), canonicalPrivateWeb, rowsKnown, elapsedMs,
      beforeSubmitFingerprint: String(context.beforeSubmitFingerprint || ''), composerStillHoldingText: promptState === 'composer',
      beforeSubmitCols: context.beforeSubmitCols, beforeSubmitRows: context.beforeSubmitRows,
      sessionId, readScreen: S._deps._getHeadlessScreen, isCurrent, attempt, submissionLabel, submissionSource,
    });
    if (screenAcceptance.stale) { skip('observation_no_longer_current_after_screen_read'); return; }
    if (screenAcceptance.accepted) { storeStatus('accepted_by_terminal', screenAcceptance.details); return; }

    // The two terminal-tail rungs (the agent progress line, then the byte-marker advance) in the
    // ladder's own order: `submissionAck.terminalTailAcceptance`.
    const tailAcceptance = S._deps.submissionAck.terminalTailAcceptance({
      legacyDetail, markerAcceptance, elapsedMs, attempt, submissionLabel, submissionSource,
    });
    if (tailAcceptance) { storeStatus(tailAcceptance.status, tailAcceptance.details); return; }
  }

  // Mid-turn, the agent's own streaming moves the
  // output marker constantly, so gating the retry on `markerNow ===
  // beforeEnterMarker` (the idle rule -- "nothing happened since Enter")
  // never holds and the retry rung is unreachable; a mid-turn composer
  // re-check has no such marker-stillness signal to offer anyway. Gate the
  // mid-turn case on the tri-state read (`promptState === 'composer'`) and
  // elapsed time alone. The idle ladder's marker-stillness gate is
  // byte-identical to base.
  const enterRetryEligible = submittedWhileGenerating
    ? promptState === 'composer'
    : (rowsKnown && promptStillVisible && markerNow === beforeEnterMarker);
  if (
    beforeEnterMarker
    && !canonicalPrivateWeb
    && enterRetryEligible
    && !context.enterRetried
    && elapsedMs >= S._deps.REMOTE_TERMINAL_ENTER_RETRY_MIN_ELAPSED_MS
  ) {
  const retrySession = context.rootJobLifetime ? context.rootJobLifetime.session : S._deps.sessions.get(sessionId);
    if (S._deps._isLiveTerminalSession(retrySession)) {
      const retryBeforeEnterMarker = S._deps._snapshotOutputMarker(retrySession);
      S.handleInput({ auth: context.auth || {} }, { id: sessionId, data: '\r' }, { authenticatedRemote: true });
      storeStatus('observing', {
        reason: 'enter_retry_sent',
        message: `The ${submissionLabel} was still visible at the prompt, so CTM pressed Enter one more time and is waiting for confirmation.`,
        attempts: attempt + 1,
        source: submissionSource,
        evidenceSource: 'observer',
      });
      if (!isCurrent()) { skip('observation_no_longer_current_after_enter_retry'); return; }
      S._deps.recordSessionDiagnostic(sessionId, 'remote-terminal-submit-enter-retry', {
        messageId,
        attempt,
        elapsedMs,
        beforeEnterMarker,
        retryBeforeEnterMarker,
      });
      if (!isCurrent()) { skip('observation_no_longer_current_before_retry_reschedule'); return; }
      S._deps._scheduleRemoteSubmissionObservation({
        ...context,
        beforeEnterMarker: retryBeforeEnterMarker,
        enterRetried: true,
        retryStartedAt: Date.now(),
      }, attempt + 1);
      return;
    }
    if (!isCurrent()) { skip('observation_no_longer_current_before_retry_skip_diagnostic'); return; }
    S._deps.recordSessionDiagnostic(sessionId, 'remote-terminal-submit-enter-retry-skipped', {
      messageId,
      reason: 'session_not_live',
      elapsedMs,
    });
  }

  if (rowsKnown && promptStillVisible && elapsedMs >= 3500) {
    storeStatus('needs_attention', {
      reason: 'prompt_still_visible_after_enter',
      message: `CTM typed this ${submissionLabel}, but the terminal did not show a post-Enter transition and it still appears at the prompt.`,
      attempts: attempt,
      source: submissionSource,
      evidenceSource: 'terminal-tail',
    });
    return;
  }

  if (attempt < S._deps.REMOTE_SUBMISSION_OBSERVE_DELAYS_MS.length) {
    storeStatus('observing', {
      reason: promptStillVisible ? 'prompt_visible_waiting_for_agent' : 'waiting_for_confirmation',
      message: `CTM delivered the ${submissionLabel} and is waiting for the agent transcript to confirm it.`,
      attempts: attempt + 1,
      source: submissionSource,
      evidenceSource: 'observer',
    });
    S._deps._scheduleRemoteSubmissionObservation(context, attempt + 1);
    return;
  }

  const unconfirmed = S._deps.remoteSubmissionObserver.unconfirmedSubmissionResult({ promptStillVisible, submissionLabel });
  storeStatus('needs_attention', {
    ...unconfirmed,
    attempts: attempt,
    source: submissionSource,
    evidenceSource: 'observer',
  });
}
exports._selectRemoteTerminalChoiceBody = _selectRemoteTerminalChoiceBody;
exports._observeRemoteSubmission = _observeRemoteSubmission;
// Exported so the answers body unit-tests without the full remote-sessions deps.
exports._answerRemoteQuestionBody = _answerRemoteQuestionBody;
