const S = require('../state');
const wsOutbound = require('./01-ws-outbound');
const completeRestore = require('./03-complete-restore');
const getHeadless = require('./08-get-headless');
const remoteTerminal = require('./13-remote-terminal');
const scheduleRecent = require('./17-schedule-recent');
const markServer = require('./19-mark-server');
const broadcastAnalysis = require('./25-broadcast-analysis');
const terminalTail = require('./28-terminal-tail');
const resolveMemda = require('./31-resolve-memda');
const resumeLifecycle = require('./32-resume-lifecycle');
const cachedSnapshot = require('./35-cached-snapshot');
// The lane approval tier table + EM route (lib/program/lane-approvals.js).
const laneApprovals = require('../../lib/program/lane-approvals');
// The one definition
// of "this parsed menu is answerable from an inbox row" (lib/owner-asks.js `ownerAskChoiceFromMenu`).
const ownerAsks = require('../../lib/owner-asks');
// The generic blocking-dialog wait
// (lib/blocking-dialog.js) and its flag reader (lib/env-flags.js is the ONE truthiness parser).
const blockingDialog = require('../../lib/blocking-dialog');
const flags = require('../../lib/env-flags');
// Usage-limit adapters:
// the adapter registry, so the wait path can ask `adapterFor(provider)` BEFORE the generic dialog /
// lane-menu paths. A provider with no adapter resolves to null and keeps today's path; the
// service itself is reached through `S.usageLimitService` (server/init/03.js), so this file has no
// provider branch — it only asks the registry whether a provider is "ours" at all.
const usageLimitAdapters = require('../../lib/usage-limit/adapters');
// The ONE blocking-screen
// policy table + classifier. The wait the raise builds carries the screen's KIND, so the board stage
// (lib/program/stage.js) and fair-compare can type which screen stalled the lane without re-reading
// the viewport. Gated on the flag: off keeps today's wait byte for byte.
// TWO modules since the test-reach fix: the leaf holds the table and the flag reader;
// the classifier — which needs the vendor detectors — lives in its own module so the watchdog's leaf
// require stays light. This file is the classifier's ONLY production caller.
const blockingScreenPolicy = require('../../lib/blocking-screen-policy');
const { classifyBlockingScreen } = require('../../lib/blocking-screen-classify');
const _BANNER_LABEL_JUNK_RE = /^(?:[\s─━═│┃┌┐└┘├┤┬┴┼╭╮╰╯•·*\-_=.]+|[❯▸›▶→\s]*\d+[.)]\s*(?:yes|no)\b.*|(?:esc to|press enter|enter to|tab to|ctrl\+|shift\+|↑|↓).*)$/i;
const RECONCILE_QUIET_MS = 1200;
const RECONCILE_STALE_IDLE_MS = 60000;
// The bound on the headless-mirror rows read the usage-limit screen claim makes. The claim is
// only asked for a provider WITH an adapter (four ids today), and only on an already-quiet frame, so
// this ~900 ms read rides the same reconcile the row mirror is already feeding.
const USAGE_LIMIT_ROWS_TIMEOUT_MS = 900;
const PROMPT_INTENT_HOLD_MS = 6000;
const RESUME_PROJECTION_RECONCILE_MS = 5000;
const MEMDA_TRANSPORT_LOST_SUMMARY =
  'Lost connection to Memda mid-turn. The turn may still be running — check back before retrying.';



// Positive "the agent is actively generating right now" signal from the provider's
// state detector (e.g. Claude's "esc to interrupt" working footer). The agent is
// running, not blocked on the user — used to suppress the idle-notify blocker
// reasons during a long, output-quiet tool turn. Returns false for providers whose
// detector doesn't implement the hook (so they are unaffected).
function _providerActivelyGenerating(session, lastLines) {
  const providerId = session?._providerId || completeRestore._providerIdFromCmd(session?.cmd || '');
  let detector = null;
  try {
    detector = S.getStateDetector(providerId);
  } catch {
    detector = null;
  }
  if (!detector || typeof detector.detectActivelyGenerating !== 'function') return false;
  try {
    const generating = !!detector.detectActivelyGenerating(lastLines);
    // Stamp a cheap, continuously-maintained "actively generating" marker — the provider-generic sibling of the
    // codex-only _lastBusyStatusAt (see _markProviderBusyStatusEvidence). Read by the generation gate
    // (_providerGenerationGateState / the slash-command deferral) and the idle-notify hold, never by a status verdict
    // (the ledger owns that). Under the Claude V2 rule generation is the busy status-line shape or the background-agent
    // panel, not the "esc to interrupt" footer (V2 ignores it). This is the single chokepoint, so every
    // _providerActivelyGenerating caller (the idle-detect gate, the settle-clear, reconcile) keeps the marker fresh.
    // Only stamped on a positive; never cleared here — it simply ages out via _providerRunningHoldMsForSession.
    if (generating && session) session._lastActivelyGeneratingAt = Date.now();
    return generating;
  } catch (e) {
    wsOutbound.recordSessionDiagnostic(session?.id || '', 'provider-generating-detection-error', {
      providerId,
      error: e && e.message || String(e),
    });
    return false;
  }
}

function _providerGenerationGateState(session, lastLines, now = Date.now()) {
  const activelyGenerating = _providerActivelyGenerating(session, lastLines);
  const busyAt = Math.max(
    Number(session?._lastActivelyGeneratingAt || 0),
    Number(session?._lastBusyStatusAt || 0),
  );
  const heldByRecentEvidence = !activelyGenerating && busyAt > 0 &&
    (now - busyAt) >= 0 && (now - busyAt) < markServer._providerRunningHoldMsForSession(session);
  return { activelyGenerating, heldByRecentEvidence };
}

// The session's
// inline-answerable menu — `{fingerprint, title, options:[{value,label}]}`, or null.
//
// WHERE THIS IS SET, AND WHY HERE. The reconcile path below is the one place that already holds
// the CLEANED viewport at the moment it decides a session is waiting on a `choice`, so the parse costs
// no extra terminal read: `snapshot()` is synchronous and cannot await `_getHeadlessTextRead`, and the
// terminal-tail record only caches a `choice` while a phone happens to be tailing the session
// (server/parts/28-terminal-tail.js). A menu captured here is STALE-SAFE: the owning machine's
// `_selectRemoteTerminalChoice` re-reads the live screen, re-checks the fingerprint and refuses a
// moved menu as `choice_stale` (lib/api/remote-sessions/parts/02-functions.js), so a row can never
// answer the wrong option.
function _captureChoiceMenu(session, reason, text) {
  if (!session) return null;
  if (reason !== 'choice') return null; // every non-choice wait (approval/interrupted/plan) clears it
  try {
    return ownerAsks.ownerAskChoiceFromMenu(S.terminalChoice.extractTerminalChoice(String(text || '')));
  } catch (error) {
    // REPORT: a parser fault on an odd frame must never break wait-state — the ask stays Open-only. The
    // reporting call carries its OWN guard: this whole function exists so that nothing here can throw
    // into the reconcile pass, and a diagnostic sink that is not up (or is itself broken) is not exempt.
    try {
      wsOutbound.recordSessionDiagnostic(session.id || '', 'waiting-input-choice-parse-error', {
        error: (error && error.message) || String(error),
      });
    } catch {
      /* expected: neither a parser fault nor a failed diagnostic report may break wait-state */
    }
    return null;
  }
}

/**
 * The reconcile path's wait label plus the inbox menu that rides it. That path is the ONE
 * place a `choice` wait is raised while holding the cleaned viewport, so the menu comes from here with no
 * extra terminal read; it is `null` for every other reason, so a wait that stops being a choice never
 * keeps a stale menu.
 */
function _setReconciledWaitLabel(session, label, cleanViewport) {
  session._waitingForInputMessage = label || '';
  session._waitingForInputChoice = _captureChoiceMenu(session, session._waitingForInputReason, cleanViewport);
}

/** Drop the captured menu — the wait is over, or it is no longer a choice. */
function _clearChoiceMenu(session) {
  if (session) session._waitingForInputChoice = null;
}

function _markServerSessionResumedFromPty(sessionId, session, source) {
  if (S._statusBindings.keepBlockingWait(session)) return; // the screen, not a busy chunk, clears a blocking wait
  if (session && session._waitingForInput && S.statusRuntime.viewerProvoked(session)) return; // a CTM-provoked repaint never clears a wait
  const now = Date.now();
  const st = S.idleNotifyState.get(sessionId);
  if (st) {
    if (st.timer) { clearTimeout(st.timer); st.timer = null; }
    st.notified = false;
    st.reason = '';
    st.notifiedAt = 0;
    st.buf = '';
    st.freshBuf = '';
    st.lastOutput = now;
    st._lastCheck = now;
  }
  if (session) {
    S._recordWaitCleared(session, source || 'pty-resumed');
    session._waitingForInput = false;
    session._waitingForInputReason = '';
    session._waitingForInputMessage = '';
    session._waitingForInputAt = 0;
    _clearChoiceMenu(session); // A resumed session has no menu to answer
    session._blockingDialog = null; // A resumed session is not blocked on a dialog
    delete session._blockedScreenSince; // and no longer on a screen CTM did not answer
    session._lastNonResolvingWaitingInputAt = 0;
    session._lastWaitingResolveInputAt = now;
    // A genuine resume means any plan card is gone — cancel its convergence.
    if (typeof session._clearPlanDecisionPending === 'function') session._clearPlanDecisionPending(source || 'pty-resumed');
    S.restoreRuntime.clearRestoreState(session);
    completeRestore._clearRestoreInterruption(session, now, source || 'pty-resumed');
    markServer._markServerSessionTurnEvidence(session, now, source || 'pty-resumed');
  }
  broadcastToAll({ type: 'session-resumed', id: sessionId, source, timestamp: now });
  wsOutbound.recordSessionDiagnostic(sessionId, 'status-resumed', { source, working: true });
  if (S.telemetryReceiver.hasAuthoritativeSource(sessionId)) {
    broadcastToAll({ type: 'session.status', id: sessionId, working: true, source, timestamp: now });
  }
}
function _deriveApprovalBannerLabel(providerId, cleanViewport, lines, reason, labelBuffer) {
  if (reason === 'approval' || reason === 'choice') {
    // Try the current viewport first (freshest), then the wider rolling buffer.
    // The fixed-size headless grid can CLIP a tall command box, leaving only the
    // menu/footer in `cleanViewport` — parsing the buffer recovers the actual
    // command (parseApprovalContext scans from the end, so it picks the CURRENT
    // approval, not a stale one). Without this the label fell through to a blank/
    // divider snippet.
    for (const src of [cleanViewport, labelBuffer]) {
      if (!src || !String(src).trim()) continue;
      try {
        const ctx = S.approvalAgent.parseApprovalContext(String(src), providerId);
        if (ctx) {
          const title = S.approvalAgent.escalationCommandParts(ctx).title;
          if (title) return title.replace(/\s+/g, ' ').slice(0, 120);
        }
      } catch {}
    }
    // A `choice` menu (e.g. Claude AskUserQuestion) has no parseable command — its
    // label is the QUESTION above the options. parseApprovalContext can't see it, so
    // derive it directly (viewport first, then the wider buffer if the box is clipped).
    if (reason === 'choice') {
      for (const src of [cleanViewport, labelBuffer]) {
        if (!src || !String(src).trim()) continue;
        try {
          const q = S.deriveChoiceLabel(String(src));
          if (q) return q;
        } catch {}
      }
    }
  }
  // Fallback when no command parsed: use ONLY an explicit question/permission line
  // from the prompt tail — never an arbitrary first line, which would surface the
  // agent's analysis PROSE as the label (e.g. a plain sentence about the cause).
  // If there's no question line, return '' and let the caller fall back to the
  // session title / the client's generic 'A command'.
  const tail = (Array.isArray(lines) ? lines.slice(-12) : [])
    .map((t) => String(t || '').trim())
    .filter((t) => t && !_BANNER_LABEL_JUNK_RE.test(t));
  const pick = tail.find((t) => /\?\s*$/.test(t)
    || /^(?:do you want|would you like|allow\b|permission|approve\b|run this command)/i.test(t)) || '';
  return pick.replace(/\s+/g, ' ').slice(0, 120);
}


function cleanIdleNotify(sessionId) {
  const st = S.idleNotifyState.get(sessionId);
  if (st?.timer) clearTimeout(st.timer);
  if (st?.suppressReplayTimer) clearTimeout(st.suppressReplayTimer);
  S.idleNotifyState.delete(sessionId);
  S._promptIntentCache.deleteSession(sessionId);
  S._promptIntentPending.delete(sessionId);
  for (const k of S._promptIntentInflight) { if (k.startsWith(sessionId + '|')) S._promptIntentInflight.delete(k); }
} // long-idle + no card => nothing could have changed

function _sessionLaunchGeneration(sessionId, session = S.sessions.get(sessionId)) {
  if (S.serverConfig.CTM_RESUME_LIFECYCLE_V2 === '0') return 1;
  return Math.max(1, Number(session?._launchPlanGeneration || 1));
}

// The STUCK-SCREEN detection stamp. Set where a blocking wait is RAISED, kept while the same
// screen on the same launch holds, replaced when either changes, and dropped where the wait clears.
// lib/program/lane-resume-blocked.js turns a stamp older than its 2-min window on a program lane into ONE
// `lane.resume_blocked` row to the lane's EM. The excerpt and title are captured HERE (the raise holds the
// viewport) because the watchdog never re-reads a terminal.
const BLOCKED_SCREEN_KINDS = Object.freeze(['choice', 'dialog', 'ceiling_unverified']);
function _stampBlockedScreen(session, next) {
  if (!session) return;
  const screenKind = String((next && next.screen_kind) || '');
  if (!BLOCKED_SCREEN_KINDS.includes(screenKind)) { delete session._blockedScreenSince; return; }
  const generation = Number(next.generation) || 1;
  const fingerprint = String(next.fingerprint || '');
  const prev = session._blockedScreenSince;
  // Same launch generation AND same screen fingerprint => the SAME episode: keep its own start instant,
  // so the notice's age is measured from the frame the screen was first seen, not the latest repaint.
  if (prev && Number(prev.generation) === generation && String(prev.fingerprint || '') === fingerprint) return;
  session._blockedScreenSince = {
    generation,
    fingerprint,
    at: Number(next.at) || Date.now(),
    screen_kind: screenKind,
    excerpt: typeof next.excerpt === 'string' ? next.excerpt : '',
    title: next.title === null || next.title === undefined || String(next.title).trim() === '' ? null : String(next.title),
  };
}

/** The parsed menu's own title for the captured frame, or null — from the ONE terminal-choice reader. */
function _blockedScreenTitle(viewportText) {
  try {
    const reader = S.terminalChoice;
    if (!reader || typeof reader.extractTerminalChoice !== 'function') return null;
    const choice = reader.extractTerminalChoice(String(viewportText || ''));
    const title = choice && choice.title ? String(choice.title).trim() : '';
    return title || null;
  } catch {
    return null; // expected: a frame the parser cannot read names no title
  }
}

// Stamp the blocking SCREEN a reconcile raise just made (its kind, the launch generation and the card
// fingerprint), with the excerpt/title captured from THIS frame. A lane stuck here past the notice window is
// reported to its EM by lib/program/lane-resume-blocked.js; an approval/notice wait is not a resume-blocked
// screen, so the stamp is dropped for it. The stamp is an ANNOTATION on the raise, so it can never suppress
// the wait card itself: a failure in it is swallowed and the raise still runs.
function _stampRaisedScreen(sessionId, session, cardFp, viewportText, now) {
  try {
    const reason = session._waitingForInputReason;
    _stampBlockedScreen(session, {
      generation: _sessionLaunchGeneration(sessionId, session),
      fingerprint: cardFp,
      at: now,
      screen_kind: reason === 'dialog' || reason === 'choice' ? reason : '',
      excerpt: blockingDialog.excerptOf(viewportText),
      title: _blockedScreenTitle(viewportText),
    });
  } catch { /* expected: the stuck-screen stamp is bookkeeping on the raise; it must never be able to suppress the wait card */ }
}

// A terminal process generation identifies one committed PTY instance. Launch-plan generations
// are reserved once per spawn/replacement and remain stable for that process's lifetime. Do not
// use _terminalLifecycleCounter here: it intentionally changes on ordinary turn/status boundaries
// so snapshot fingerprints can observe terminal-state transitions without replacing the PTY.
function _terminalProcessGeneration(session) {
  const generation = Number(session?._launchPlanGeneration || 0);
  return Number.isInteger(generation) && generation > 0 ? generation : 0;
}

function _waitStateGet(sessionId, session) {
  return S._waitStateFp.get(sessionId, _sessionLaunchGeneration(sessionId, session));
}

function _waitStateSet(sessionId, session, value) {
  // A wait transition is an owner
  // ask (`choice`) — mark the outbox dirty. Debounced and content-compared there, so a wait that
  // does not change the set sends nothing. Null on a machine with CTM_OWNER_ASKS=0.
  if (S.ownerAskOutbox) S.ownerAskOutbox.markDirty('wait');
  return S._waitStateFp.set(sessionId, _sessionLaunchGeneration(sessionId, session), value);
}

function _waitStateDelete(sessionId, session) {
  return S._waitStateFp.deleteGeneration(
    sessionId,
    _sessionLaunchGeneration(sessionId, session),
  );
}

function _retireResumeGenerationLocalState(session, options = {}) {
  if (!session?.id) return;
  // A committed PTY
  // owns a NEW process generation of this id, so the image-draft retirement fence raised for the
  // run that ended must come down here. `options.all` is the per-committed-generation hook
  // (lib/session-create/provider-process.js:1444); the other caller
  // (server/parts/32-resume-lifecycle.js:706) passes no options and must not reopen. Deliberately
  // placed BEFORE the CTM_RESUME_LIFECYCLE_V2 early return: the fence is not part of that flag's
  // contract, and gating a revival on an unrelated lifecycle rollout is how a session stays stuck
  // refusing image uploads until CTM restarts. Fire-and-forget: session-create must never wait on
  // the media store's journal.
  if (options.all) {
    const sessionId = session.id;
    void S._mediaStore?.reopenSessionDrafts?.(sessionId)
      .then((result) => {
        if (!result || !(result.reopened || result.waitedForRetirement)) return;
        wsOutbound.recordSessionDiagnostic(sessionId, 'image-draft-fence-reopened', {
          waitedForRetirement: !!result.waitedForRetirement,
          retirementFailed: !!result.retirementFailed,
        });
      }, (error) => {
        // REPORT: the store fell over while lowering the fence. The revival itself already
        // succeeded, so this is surfaced and never rethrown into the session-create path.
        console.warn(`[image-drafts] fence reopen failed session=${String(sessionId).slice(0, 8)} code=${error && error.code || 'unknown'}`);
      });
  }
  // `options.all` is the
  // per-committed-generation hook, and its ONLY caller is the session-create commit path
  // (lib/session-create/provider-process/parts/02-create-provider.js, immediately after
  // `_spawnSessionPty` returned and this session object was registered). Reaching here therefore
  // PROVES this CTM process launched the PTY that now owns `session.id`, and the provider-ready
  // submission gate (server/parts/14-record-runtime.js) may hold typed input for THAT launch until
  // its composer is drawn. The adopt/reattach path (server/parts/53-restore-task.js) never calls
  // this hook: a PTY that survived a CTM restart carries no stamp from this process and is never
  // gated. `_terminalProcessGeneration` is the same launch-plan generation the ready-composer fact
  // is keyed on, so a respawn stamps its own new generation and re-arms the gate.
  // Deliberately BEFORE the CTM_RESUME_LIFECYCLE_V2 early return below: the gate is not part of
  // that flag's contract, and gating it on an unrelated lifecycle rollout would leave fresh
  // spawns ungated under CTM_RESUME_LIFECYCLE_V2=0.
  if (options.all) {
    const launchGeneration = _terminalProcessGeneration(session);
    if (launchGeneration) session._providerLaunchPendingGeneration = launchGeneration;
  }
  if (S.serverConfig.CTM_RESUME_LIFECYCLE_V2 === '0') return;
  if (options.all) S._waitStateFp.deleteSession(session.id);
  else _waitStateDelete(session.id, session);
  if (Number(session._resumeAutoAnswerGeneration || 0) === _sessionLaunchGeneration(session.id, session)) {
    session._resumeAutoAnswerGeneration = 0;
  }
}

// Clear the approval/choice card: drop the ownership entry, reset the session's
// waiting flags, and tell clients (the client clears its banner on session-resumed).
// The single clearer is reconcile — extracted so the settled-frame path and the
// active-generation path below clear identically.
function _clearWaitCard(sessionId, session, clearReason, prevOwner) {
  // The wait is ending, so the menu captured with it ends here too — an ask must never
  // outlive the card that raised it. (Placed first, not beside the flag resets below, so this function's
  // pinned order — terminalize the approval episode, then broadcast the clear — stays byte-identical.)
  _clearChoiceMenu(session);
  delete session._blockedScreenSince; // the wait is over — so is any stuck-screen episode
  // The card is going away — the wait (and any `choice` ask riding it) may be gone.
  if (S.ownerAskOutbox) S.ownerAskOutbox.markDirty('wait');
  S._settleShadowRuntimeApproval(sessionId, {
    status: 'expired',
    decision: clearReason || 'cleared',
    decidedBy: 'wait-clear',
    source: `wait-clear:${clearReason || 'unknown'}`,
  });
  S.publishApprovalAttention(sessionId, null, `wait-clear:${clearReason || 'unknown'}`);
  _waitStateDelete(sessionId, session);
  if (['approval', 'choice', 'dialog'].includes(session._waitingForInputReason)) {
    S._recordWaitCleared(session, `reconcile-clear:${clearReason || 'unknown'}`);
    session._waitingForInput = false;
    session._waitingForInputReason = '';
    session._waitingForInputAt = 0;
    session._blockingDialog = null;
  }
  wsOutbound.recordSessionDiagnostic(sessionId, 'status-running', { source: 'reconcile-clear', reason: clearReason, prevOwner });
  broadcastToAll({ type: 'session-resumed', id: sessionId });
}

// Raise the standard escalation "Needs You" card for a parked hook approval, reusing
// the same waiting-state + broadcast the scrape path uses so the existing reconcile
// clearer and client banner work unchanged. hookGoverned:true tells the client to
// answer via 'approval-resolve' (structured) rather than injecting a keystroke.
function _raiseHookApprovalCard(session, context, decision, label, requestId = '', groupKey = '', opts = {}) {
  const sessionId = session.id;
  try {
    const buf = S._getAutoApprovalBuffer(sessionId);
    buf.manualReview = { fingerprint: 'hook:' + label, ts: Date.now(), label, decidedBy: decision.decidedBy || 'hook', lastSkipLogAt: 0 };
  } catch { /* card still shows; only the manual-review hold is affected */ }
  _waitStateSet(sessionId, session, {
    fp: 'esc:' + label,
    owner: 'escalation',
    raisedAt: Date.now(),
  });
  session._waitingForInput = true;
  session._waitingForInputReason = 'approval';
  session._waitingForInputAt = Date.now();
  session._waitingForInputMessage = label || '';
  _clearChoiceMenu(session); // The reason left 'choice' — the menu cannot ride an approval hook
  delete session._blockedScreenSince; // an approval-hook park is not a "screen CTM did not answer"
  S._recordStatusEvidence(session, S.STATUS_EVIDENCE.AGENT_WAITING, session._waitingForInputAt, 'approval-hook', { kind: 'approval', blocking: true });
  try { cachedSnapshot._markTerminalLifecycleChanged(session, 'waiting-for-input:approval'); } catch {}
  S.publishApprovalAttention(sessionId, {
    kind: 'hook_park',
    state: 'waiting',
    actionSurface: 'pending',
    label,
    requestId: requestId ? `hook:${requestId}` : '',
    // The Pending tab's card for this SAME escalation row (escalationGroupKeyForRow,
    // computed at park time from escalationRecordFromPark's fields) — lets the chip's
    // "Review" deep-link land on the exact card instead of just opening Permissions.
    groupKey,
    reasonCode: decision.reasonCode || '',
    actionable: false,
    // The facts a human needs on the card — what
    // the tool call does, the full command, why it was parked, which sub-agent
    // asked, and when the park deadline lapses. `label` is the Pending row's
    // title (the parts.title computed in _parkHookApproval), not the raw command.
    description: String((context && context.description) || ''),
    command: String((context && context.command) || ''),
    reason: String((decision && decision.reason) || ''),
    requester: String((context && context.agentType) || ''),
    expiresAt: Number.isFinite(opts.expiresAt) ? opts.expiresAt : null, decisionRowId: opts.decisionRowId != null ? Number(opts.decisionRowId) : null,
  }, 'hook-park');
  terminalTail.broadcastToSession(sessionId, session, {
    type: 'approval-decision',
    sessionId,
    decision: 'escalated',
    decidedBy: decision.decidedBy || 'hook',
    label,
    reasoning: decision.reason || 'Needs your approval',
    riskLevel: decision.riskLevel || 'medium',
    command: context.command || '',
    warning: context.warning || '',
    hookGoverned: true,
    liveConfirmed: true,
    fingerprint: 'esc:' + label,
    actionHash: decision.actionHash || '',
    trace: decision.trace || [],
    degraded: Boolean(decision.degraded),
    scope: decision.scope || 'once',
  });
} // sessionId -> approval_decisions row id

// Park the hook request: raise the card and return a promise that resolves to
// 'allow' | 'deny' (human answered) or 'ask' (deadline → native widget fallback).
async function _parkHookApproval(session, context, decision, label) {
  const sessionId = session.id;
  const requestId = 'hookapproval-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8);
  const promise = S._hookApprovalPark.park(sessionId, requestId);
  let rowId = null;
  let groupKey = '';
  // Declared in function scope (NOT inside the try) so the raise, the
  // diagnostic and the PARKED log below can read it even when the escalation
  // record write above threw — `parts` stays undefined and the title falls
  // back to the resolver's label.
  let title = label;
  try {
    const parts = S.approvalAgent.escalationCommandParts(context);
    // The card label is the Pending row's title (framing `cd`/`echo`
    // prefixes stripped), not the raw command the resolver sliced at 120 chars.
    title = (parts && parts.title) || label;
    const escalationRecord = S.approvalHook.escalationRecordFromPark(sessionId, context, decision, label, parts);
    // Same key escalationGroupKeyForRow would compute once this row comes back through
    // getPendingEscalations (it reads camelCase addApprovalDecision input via the
    // in-memory active-context overlay, snake_case on the way out) — computed here, up
    // front, from that same camelCase shape so the chip's deep link matches immediately.
    groupKey = S.escalationGroupKeyForRow({
      command_summary: escalationRecord.commandSummary,
      command_signature: escalationRecord.commandSignature,
      full_context: escalationRecord.fullContext,
      tool_name: escalationRecord.toolName,
    });
    rowId = await S.dbModule.addApprovalDecision(escalationRecord);
    if (rowId != null) S._hookParkDecisionRow.set(sessionId, rowId);
  } catch (e) { console.error('[approval-hook] escalation record failed (park continues):', e.message); }
  try {
    S.runtimeApprovals.recordRuntimeApprovalRequested(S.dbModule, {
      approvalId: `hook:${requestId}`,
      ctmSessionId: sessionId,
      adapter: 'claude',
      source: 'approval-hook',
      requestId,
      toolName: context.toolName || context.tool_name || context.tool || 'approval',
      prompt: context.command || label || '',
      warning: context.warning || '',
      riskLevel: decision.riskLevel || 'medium',
      // The
      // parked row must record WHY it was parked and WHO decided, straight from
      // the verdict `decideApproval` returned — a parked approval then explains
      // itself in the ledger instead of only in the card's transient banner.
      reasonCode: decision.reasonCode || '',
      decidedBy: decision.decidedBy || '',
      actionHash: decision.actionHash || '',
      trace: decision.trace || [],
      degraded: Boolean(decision.degraded),
      scope: decision.scope || 'once',
      metadata: {
        approvalDecisionRowId: rowId,
        decidedBy: decision.decidedBy || '',
        label,
      },
    });
  } catch (e) {
    console.error('[runtime-approval] hook request record failed:', e.message);
  }
  // Ask the tier BEFORE raising the owner card. An EM-tier park produces the
  // `lane.approval` event and waits for the EM; the owner card is raised only by the timeout fallback
  // (PARK_DEADLINE_MS stays the outer bound). Owner-tier and auto keep today's card exactly.
  const raiseCard = () => _raiseHookApprovalCard(session, context, decision, title, requestId, groupKey, { expiresAt: Date.now() + S.HOOK_PARK_DEADLINE_MS, decisionRowId: rowId });
  const laneApprovalId = `hook:${requestId}`;
  const laneVerdict = { ...decision, command: context.command || '', reason: decision.reason || '' };
  const laneRouted = laneApprovals.routeLaneApproval({
    session,
    approvalId: laneApprovalId,
    verdict: laneVerdict,
    command: context.command || title,
    provider: 'claude',
    // The EM's answer is delivered through the SAME function the owner's click uses.
    deliver: (laneDecision) => _resolveHookApproval(sessionId, laneDecision, 'em', laneApprovalId),
    deps: {
      db: S.dbModule,
      // The ONE store-backed router the boot installed on the shared state (server/init/08.js
      // via lib/program/lane-approvals.js#installLaneEventRouter) — the same object the Codex
      // escalation uses. `S._deps` is the API-programs module's own table and is never defined in
      // server scope, so reading it here enqueued nothing in production.
      router: S._laneEventRouter || null,
      // `S.dbModule` is a db MODULE (db-owner-client), not a raw handle: lane-approvals#asDb resolves
      // it to the core handle (dbFor('programs') → getDomainDb('core')) exactly like the program
      // doors' coreHandle, so this lane read is the production one, not a silent null.
      lane: laneApprovals.laneOfSession(sessionId, { db: S.dbModule }),
      onTimeout: raiseCard,
    },
  });
  if (laneRouted.tier !== 'em') raiseCard();
  wsOutbound.recordSessionDiagnostic(sessionId, 'approval-hook-parked', { requestId, label: title, decidedBy: decision.decidedBy });
  console.log(`[approval-hook] PARKED ${JSON.stringify(String(title).slice(0, 80))} for human (session=${String(sessionId).slice(0, 8)} reason=${decision.reasonCode || ''})`);
  return promise;
}

// Resolve a parked hook approval with the human's decision ('allow'|'deny'); clears
// the card and returns true if one was waiting (no-op false otherwise).
function _resolveHookApproval(sessionId, decision, source, exactApprovalId = '', options = {}) {
  const cleanApprovalId = String(exactApprovalId || '').trim();
  const expectedRequestId = cleanApprovalId.startsWith('hook:') ? cleanApprovalId.slice(5) : cleanApprovalId;
  // A resolved lane approval is no longer pending — drop the board chip.
  if (cleanApprovalId) laneApprovals.clearLaneApproval(cleanApprovalId);
  const pending = S._hookApprovalPark.resolve(sessionId, decision, expectedRequestId);
  if (!pending) return false;
  const rowId = S._hookParkDecisionRow.get(sessionId);
  S._hookParkDecisionRow.delete(sessionId);
  if (rowId != null) {
    Promise.resolve(S.dbModule.resolveApprovalDecision(rowId, decision === 'deny' ? 'denied' : 'approved'))
      .catch((e) => console.error('[approval-hook] escalation row resolve failed:', e.message));
  }
  if (options.recordRuntime !== false) try {
    S.runtimeApprovals.recordRuntimeApprovalResolved(S.dbModule, `hook:${pending.requestId}`, {
      ctmSessionId: sessionId,
      adapter: 'claude',
      source: 'approval-hook-resolve',
      requestId: pending.requestId,
      status: S.runtimeApprovals.approvalStatusFromDecision(decision, 'approved'),
      decision,
      decidedBy: source || 'user',
      metadata: { approvalDecisionRowId: rowId },
    });
  } catch (e) {
    console.error('[runtime-approval] hook resolve record failed:', e.message);
  }
  const session = S.sessions.get(sessionId);
  if (session) {
    broadcastAnalysis._markMeaningfulActivity(session, 'approval', Date.now());
    try { const buf = S.autoApprovalBuffers.get(sessionId); if (buf) buf.manualReview = null; } catch {}
    _clearWaitCard(sessionId, session, 'hook-approval-' + decision, 'escalation');
  }
  wsOutbound.recordSessionDiagnostic(sessionId, 'approval-hook-resolved', { decision, source, requestId: pending.requestId });
  console.log(`[approval-hook] RESOLVED ${decision} via ${source} (session=${String(sessionId).slice(0, 8)})`);
  return true;
} // sessionId|fp keys currently classifying

function _promptIntentEnabled() {
  try { return S.dbModule.getSetting('prompt_intent_classifier_enabled', true) !== false; }
  catch { return true; }
}

// Kick off (once) an async classification for a frame; on settle (AI or fallback),
// re-enter reconcileSessionWaitState immediately (independent of the load-gated warm-tick
// sweep) — an 'approval' verdict also re-triggers the approver on the same frame.
function _startPromptIntentClassification(sessionId, fp, providerId, viewportText, reasons) {
  const key = sessionId + '|' + fp;
  if (S._promptIntentInflight.has(key)) return;
  S._promptIntentInflight.add(key);
  const session = S.sessions.get(sessionId);
  const goal = String((session && (session.title || session.label)) || '').replace(/\s+/g, ' ').slice(0, 200);
  const cwd = String((session && session.cwd) || '').slice(0, 200);
  const started = Date.now(); const deadlineTimer = setTimeout(() => { S._statusBindings.scheduleWaitEvaluation(S.sessions.get(sessionId), 'intent-deadline'); }, PROMPT_INTENT_HOLD_MS + 50); if (typeof deadlineTimer.unref === 'function') deadlineTimer.unref(); // the hold's own deadline re-enters the wait-evaluation scheduler, so a model call that never answers cannot strand the card
  Promise.resolve()
    .then(() => S.promptIntent.classifyPromptIntent(viewportText, { reasons, goal, cwd }, {}))
    .then((res) => {
      const intent = (res && ['approval', 'choice', 'none'].includes(res.intent)) ? res.intent : null;
      S._promptIntentCache.set(sessionId, fp, { fp, intent, source: intent ? 'ai' : 'fallback', at: Date.now() });
      if (S._promptIntentPending.get(sessionId)?.fp === fp) S._promptIntentPending.delete(sessionId);
      const structural = (() => { try { return S.evaluateWaitState({ providerId, viewportText }).kind; } catch { return ''; } })();
      console.log(`[prompt-intent] session=${sessionId.slice(0, 8)} fp=${fp} structural=${structural} ai=${intent || 'unknown'} source=${intent ? 'ai' : 'fallback'} agreed=${intent === structural} ms=${Date.now() - started} reasons=${(reasons || []).join('+')}`);
      // Re-trigger the approver when this frame resolves to an approval: either the
      // AI classifier says so, OR it was unavailable/timed out (intent=null →
      // fallback) AND the structural detectors confidently say 'approval'. Without
      // the fallback arm, an AI-down backstop computed structural=approval but never
      // re-entered the approver — it silently waited for the NEXT recheck pass,
      // which a blocked/output-quiet agent never emits, so the prompt parked on
      // "Needs You" until the user acted (the env-wrapped node case). The
      // intent-resolved re-entry still runs the full decision cascade (blocklist +
      // perm rules + verifier), so this never bypasses a safety gate.
      if (intent === 'approval' || (intent === null && structural === 'approval')) {
        try { S._handleApprovalDetection(sessionId, viewportText, providerId, 'intent-resolved'); } catch {}
      }
      reconcileSessionWaitState(sessionId, { reason: 'intent-settled' }).catch((error) => S.errorSink.report('wait-reconcile:intent', error, { sessionId }));
    })
    .catch(() => {
      S._promptIntentCache.set(sessionId, fp, { fp, intent: null, source: 'fallback', at: Date.now() });
      if (S._promptIntentPending.get(sessionId)?.fp === fp) S._promptIntentPending.delete(sessionId);
      reconcileSessionWaitState(sessionId, { reason: 'intent-settled' }).catch((error) => S.errorSink.report('wait-reconcile:intent', error, { sessionId }));
    })
    .finally(() => { S._promptIntentInflight.delete(key); });
}

// Resolve the intent for an ambiguous frame this tick. Returns one of:
//   { action:'use', intent } — apply the AI verdict
//   { action:'hold' }        — pending within the hold window; caller must NOT raise
//   { action:'fallback' }    — timed out / AI unavailable; use the structural verdict
// Side effect: on first sight ('start') it registers pending + kicks off the call.
function _resolvePromptIntent(sessionId, fp, providerId, viewportText, reasons, now) {
  const cached = S._promptIntentCache.get(sessionId, fp);
  const pending = S._promptIntentPending.get(sessionId);
  const decision = S.promptIntent.resolveIntentDecision({
    cachedFp: cached && cached.fp, cachedIntent: cached && cached.intent,
    pendingFp: pending && pending.fp, pendingDeadline: pending && pending.deadline,
    fp, now, holdMs: PROMPT_INTENT_HOLD_MS,
  });
  if (decision.action === 'start') {
    S._promptIntentPending.set(sessionId, { fp, deadline: decision.deadline });
    _startPromptIntentClassification(sessionId, fp, providerId, viewportText, reasons);
    return { action: 'hold' };
  }
  return decision;
}

// The reconcile-side read of the generic blocking dialog. `evaluateWaitState`
// has no `dialog` kind, so a frame the classifier calls 'none' (or 'input'/'finished' — where the
// ready composer is the panel's own veto) is given to the SAME detector the idle prober runs, with the
// same two signals and the same quiet window, so the verdict and the prober agree by construction.
// Module-scope (not nested in reconcile) so the flag, the composer read and the detector stub are all
// testable without a live server. '0' → the whole path is inert.
// In reconcileSessionWaitState: it is asked only for the kinds the classifier leaves unowned
// ('none'/'input'/'finished'; 'plan' belongs to the selection-card convergence); a dialog skips the AI
// prompt-intent backstop (which decides BETWEEN structural kinds), so the LLM cannot reclassify it away;
// its card fingerprint is `dialog:<dialog_id>`, so a CHANGED dialog re-raises while a repaint of the
// same one holds; and `session._blockingDialog` (nulled on every non-dialog raise) carries the
// excerpt/id that lane liveness and the ledger read as ONE fact. _clearWaitCard clears a 'dialog' wait
// like approval/choice: the next read without the footer drops the excerpt/id with the wait.
function _detectDialogWait(providerId, viewportText, quietMs) {
  if (!flags.boolFlag('CTM_BLOCKING_DIALOG_WAIT', true)) return null;
  let composerVisible = false;
  try {
    composerVisible = !!S.getStateDetector(providerId)?.detectReadyComposer?.(viewportText);
  } catch (error) {
    composerVisible = false; // REPORT: a detector that throws reads as "no composer", never as a dialog
  }
  return blockingDialog.detectBlockingDialog(viewportText, { composerVisible, recognisedKind: null, quietMs });
}

// The LANE MENU. A
// blocking NUMBERED MENU on a program lane is the EM's to answer — a lane's own "Allow this read
// outside the working directories?" dialog is one, and a CTM that only raised the user's card for it left
// the lane blocked with nothing on the EM's board. `evaluateWaitState` has no `outside_read` kind, so the
// effective kind is read from the provider detector too: a `choice` (or the Claude detector's named
// `outside_read`) becomes the SAME `dialog` wait the generic safety net raises, so lane liveness, the
// `lane_blocked_dialog` ledger row, the 15-min owner fallback and `memda_program_lane_key` all keep
// working unchanged; `describeMenuDialog` adds the kind the rendered line recommends a key from.
// NO FLAG: the path is always on (a new flag would need a stabilization registry row for
// one always-on behaviour). A tool approval ("Do you want to …") never reaches here — it is `approval`,
// and keeps its `routeLaneApproval` path. Off a lane nothing changes: the screen keeps today's
// own card.
function _laneDialogKind(providerId, viewportText, ws) {
  let reason = '';
  try {
    reason = String(S.getStateDetector(providerId)?.detectWaitingInput?.(viewportText)?.reason || '');
  } catch (error) {
    reason = ''; // REPORT: a detector that throws names no dialog — never a lane menu
  }
  if (reason === 'outside_read') return 'outside_read';
  if (ws.kind === 'choice' || reason === 'choice') return 'choice';
  return '';
}

// The program-lane lookup `routeLaneApproval` already uses (lib/program/lane-approvals.js#laneOfSession,
// resolved from the SAME `S.dbModule` module handle). Independent of it: an unreadable program store, or
// a session that is not a lane, answers "not a lane" and never turns a stranger's screen into a dialog.
function _isProgramLane(session) {
  try {
    return !!laneApprovals.laneOfSession(session?.id, { db: S.dbModule });
  } catch (error) {
    return false; // REPORT: a lane lookup that throws reads "not a lane"
  }
}

function _detectLaneMenuWait(session, providerId, viewportText, ws, quietMs) {
  const kind = _laneDialogKind(providerId, viewportText, ws);
  if (!kind) return null;
  if (!(Number(quietMs) >= blockingDialog.DIALOG_QUIET_MS)) return null;
  try {
    if (S.getStateDetector(providerId)?.detectReadyComposer?.(viewportText)) return null;
  } catch (error) {
    // REPORT: a detector that throws reads as "no composer", the same convention _detectDialogWait keeps
  }
  if (!_isProgramLane(session)) return null;
  return blockingDialog.describeMenuDialog(viewportText, { kind });
}

// The ONE blocking-wait read reconcile makes, and the reason `reconcileSessionWaitState`
// itself did not grow a line for the lane menu. It asks the generic safety net first — its own kind gate lives
// here, so a footer dialog keeps its own fact and a `choice`/`approval`/`notice` frame never reaches the
// lane path — then the lane menu; either verdict is handed back in the exact `session._blockingDialog`
// payload shape, and the generic one keeps its earlier shape byte for byte (only the lane menu adds
// `dialog_kind`, which `lane-key.js#dialogFactFor` carries on to the ledger row). Module-scope, like
// `_detectDialogWait`, so the vm-sliced wait-screen harnesses can stub it beside that helper.
// The usage-limit claim, asked FIRST — before `_blockingWaitFor` — when
// `CTM_USAGE_LIMIT` is on AND the provider has an adapter (a provider with none answers null here and
// the generic path below is untouched). The mirror ROWS are read only for a provider that passed
// the adapter guard, so the ~900 ms read never happens for the providers CTM does not own. The
// verdict is shaped exactly like the generic wait (`dialog_id`/`excerpt`/`footer`) plus the two
// usage-limit keys (`dialog_kind:'usage_limit'`, `episodeKey`); the excerpt is the service's TYPED line,
// never a raw screen dump. Async only because the rows read is async; the reconcile caller
// already awaits.
async function _usageLimitWaitFor(session, providerId, viewportText, quietMs) {
  const service = S.usageLimitService;
  if (!service || typeof service.onScreenQuiet !== 'function') return null;
  if (!flags.usageLimitEnabled()) return null;
  if (!(Number(quietMs) >= blockingDialog.DIALOG_QUIET_MS)) return null;
  if (!usageLimitAdapters.adapterFor(providerId)) return null; // not ours -> today's path
  let rows = null;
  try {
    rows = await getHeadless._getHeadlessRows(session.id, USAGE_LIMIT_ROWS_TIMEOUT_MS);
  } catch (error) {
    rows = null; // REPORT: an unreadable mirror is `rows:null` — the adapter then answers on text alone
  }
  let claim = null;
  try {
    claim = service.onScreenQuiet(session, { text: viewportText, rows }, quietMs);
  } catch (error) {
    // REPORT: a service failure is not a dialog — the session keeps today's generic path.
    S.errorSink.report('wait-reconcile:usage-limit-claim', error, { sessionId: session.id });
    return null;
  }
  if (!claim) return null;
  return {
    dialog_id: `usage_limit:${claim.episodeKey}`,
    excerpt: claim.line,
    footer: '',
    dialog_kind: claim.dialogKind,
    episodeKey: claim.episodeKey,
    // The episode's display facts ride the blocking dialog as ONE object, so the lane
    // liveness can forward it verbatim and the ledger row carries provider/limit/reset without a
    // second lookup. `resetsAtMs` is a finite epoch or null — never a raw screen value.
    usageLimit: {
      episodeKey: claim.episodeKey,
      providerId: claim.providerId === undefined ? null : claim.providerId,
      limitKind: claim.limitKind === undefined ? null : claim.limitKind,
      resetsAtMs: claim.resetsAtMs === undefined ? null : claim.resetsAtMs,
    },
  };
}

async function _usageLimitClaimFor(session, providerId, viewportText, quietMs) {
  // The claim is asked FIRST -- ahead of `_blockingWaitFor` -- and a null keeps today's generic
  // dialog/lane-menu path byte for byte. `typeof` guard, not a direct call: the vm-sliced wait-screen
  // harnesses run the reconcile source in a sandbox that binds only the module-scope helpers it knew
  // about, so an unknown name must read as "not wired here" rather than throw a ReferenceError. This
  // lives outside `reconcileSessionWaitState` so that function keeps its own-line budget.
  return typeof _usageLimitWaitFor === 'function' ? _usageLimitWaitFor(session, providerId, viewportText, quietMs) : null;
}

function _blockingWaitFor(session, providerId, viewportText, ws, quietMs) {
  const dialog = (ws.kind === 'none' || ws.kind === 'input' || ws.kind === 'finished')
    ? _detectDialogWait(providerId, viewportText, quietMs)
    : null;
  const wait = dialog || _detectLaneMenuWait(session, providerId, viewportText, ws, quietMs);
  if (!wait) return null;
  // The ONE classifier's verdict for this screen, so the lane stage can expose it as
  // `dialog_kind` and fair-compare types the defect (`dialog_blocked:folder_trust_foreign`) instead
  // of a bare `dialog`. Stamped only where the wait named no kind of its own — the lane menu already
  // carries `dialog_kind` (`outside_read`/`choice`, lib/blocking-dialog.js#describeMenuDialog), and
  // re-deriving it here would change the shape of waits this path does not touch. Flag off keeps the
  // earlier wait byte for byte, and every kind then falls back to the generic 15-min owner window
  // downstream (lib/program/watchdog-lane-steps.js#dialogOwnerStep).
  const failed = session._blockingScreenPolicyFailed;
  const screenKind = (!wait.dialog_kind && blockingScreenPolicy.blockingScreenPolicyEnabled())
    ? classifyBlockingScreen({
      providerId, screenText: viewportText, policyFailed: failed,
    })
    : null;
  // The folder-trust refusal reason rides beside the kind: it is what the owner question names for a
  // folder-trust screen CTM could not answer. An enum token (`path_not_trusted`, `caret_unknown`, …),
  // never a path and never a screen excerpt.
  const screenReason = failed && typeof failed === 'object' && failed.reason ? String(failed.reason) : null;
  return {
    dialog_id: wait.dialog_id, excerpt: wait.excerpt, footer: wait.footer,
    ...(wait.dialog_kind ? { dialog_kind: wait.dialog_kind } : {}),
    ...(screenKind ? { screen_kind: screenKind } : {}),
    ...(screenKind && screenReason ? { screen_reason: screenReason } : {}),
  };
}

async function reconcileSessionWaitState(sessionId, opts = {}) { // opts.moving: requested by a scheduled hint, so the frame is not settled; opts.reason: a scheduled evaluation
  const result = (read = 'ok', kind = '', raised = false, cleared = false) => ({ read, kind, raised, cleared }); const skip = (branch, sinceOutput = -1, hasCard = false) => { if (opts?.reason) wsOutbound.recordSessionDiagnostic(sessionId, 'wait-reconcile-skip', { reason: opts.reason, branch, sinceOutput, hasCard }); }; // a scheduled evaluation that returns without acting leaves one row naming the branch
  function answerNoticeIfShown(kind) {
    // The notice is answered with exactly one checked Enter per process generation.
    // Fired from here because this reconcile already holds the settled viewport; the resume-projection
    // path that hosts the Codex update-dialog skip has no screen text and never sees a mid-session
    // dialog. Nested (not a top-level helper) because the wait-screen/standup harnesses slice THIS
    // function's source into a sandbox that binds only the names reconcile itself calls.
    if (kind !== 'notice') return;
    remoteTerminal._maybeAutoContinueAutoModeNotice(session, viewportText).catch((error) => {
      // REPORT: the notice is answered at most once per generation either way, so a failed attempt
      // must be visible rather than silently swallowed.
      S.errorSink.report('wait-reconcile:auto-mode-notice', error, { sessionId });
    });
  }
  function answerTrustIfShown() {
    // CTM's own folder-trust
    // decision: the one place a policy answerer types into the vendor's "Accessing workspace:"
    // dialog (view-then-key, with a caret check before every write — see
    // server/parts/13-remote-terminal.js `_maybeAnswerClaudeFolderTrust`). Fired from the same
    // settled viewport as the notice above. Nested (not a top-level helper) for the same reason: the
    // wait-screen/standup harnesses slice THIS function's source into a sandbox that binds only the
    // names reconcile itself calls, so an absent `remoteTerminal` (or an absent helper on it) must
    // read as "not wired here" — `typeof` on a bare identifier never throws for an undeclared name.
    if (typeof remoteTerminal === 'undefined'
        || typeof remoteTerminal._maybeAnswerClaudeFolderTrust !== 'function') return;
    remoteTerminal._maybeAnswerClaudeFolderTrust(session, viewportText).catch((error) => {
      // REPORT: the fence answers at most once per generation+fingerprint either way, so a failed
      // attempt must be visible rather than silently swallowed.
      S.errorSink.report('wait-reconcile:claude-trust-dialog', error, { sessionId });
    });
  }
  function waitingCardLabel(effectiveKind) {
    // Label = the real command, NEVER the session title. A title like "token count" renders as a bogus
    // "Approval needed: token count" — the tell of this whole bug class. ws.label comes from
    // evaluateWaitState (escalationCommandParts); when that can't parse the (possibly clipped) frame,
    // fall back to the richer banner deriver (parseApprovalContext over the viewport + rolling buffer,
    // junk-filtered question line), then to '' — the client renders a generic "A command" for an empty
    // label. When the AI reclassified the frame (effectiveKind != ws.kind), the structural ws.label was
    // derived for the WRONG kind — ignore it and re-derive with the corrected kind so an
    // approval->choice flip shows the question, not a command.
    const cleanViewport = terminalTail.stripAnsi(viewportText);
    const labelLines = cleanViewport.split('\n').filter((l) => l.trim());
    const structuralLabel = effectiveKind === ws.kind ? ws.label : '';
    const label = structuralLabel
      || _deriveApprovalBannerLabel(providerId, cleanViewport, labelLines, effectiveKind, labelBuffer)
      || '';
    _setReconciledWaitLabel(session, label, cleanViewport);
    return label;
  }
  const session = S.sessions.get(sessionId);
  if (!session || session.type === 'memda' || session._exited || session._intentionalKill) { skip('no-session'); return result(); }
  if (!remoteTerminal._isLiveTerminalSession(session)) { skip('not-live'); return result(); }
  // A parked hook approval fully owns this session's card — raised on park,
  // cleared on resolve/deadline. Don't let reconcile clear it on a moved-on/fresh-output
  // frame (the agent emits a tool-running spinner while blocked on the hook response).
  if (S._hookApprovalPark.has(sessionId)) { skip('hook-park'); return result(); }
  const now = Date.now();
  const lastPty = Number(session.lastPtyActivity) || 0;
  const sinceOutput = opts?.moving ? 0 : (lastPty ? (now - lastPty) : Infinity);
  const moving = sinceOutput < RECONCILE_QUIET_MS;
  const entry = _waitStateGet(sessionId, session) || null;
  const hasCard = !!entry?.fp;
  // A new prompt can only appear via new output (the prompt IS output), so a session
  // that has been quiet a long time and shows no card cannot have silently changed.
  if (!moving && !hasCard && sinceOutput > RECONCILE_STALE_IDLE_MS && !S._promptIntentPending.has(sessionId) && !opts?.reason && !S._statusBindings.holdsBlockingWait(session)) return result(); // A pending hold, a scheduled evaluation, or a BLOCKING wait with no card (whose stale-approval safety net the tail below must be able to reach) is never skipped as stale
  // The sweep's look at a moving frame is for a held card only; a fresh card on a moving frame is found by a scheduled evaluation.
  if (moving && !hasCard && !opts?.reason) return result(); // 'moving-no-card': never taken with a reason, so it records no row

  const { read, branch, text: viewportText } = S._statusBindings.currentWaitViewport(session, await S._statusBindings.readWaitViewport(session, getHeadless._getHeadlessViewportText, opts.expectedSession));
  if (read !== 'ok') { skip(branch, sinceOutput, hasCard); return result(read === 'failed' ? 'failed' : 'ok'); }

  const providerId = session._providerId || completeRestore._providerIdFromCmd(session.cmd || '');
  const labelBuffer = terminalTail.stripAnsi(String(S.idleNotifyState.get(sessionId)?.buf || '').slice(-8000));
  const ws = S.evaluateWaitState({ providerId, viewportText, rawTail: labelBuffer });
  answerNoticeIfShown(ws.kind);
  answerTrustIfShown();
  const blockingWait = (typeof _usageLimitClaimFor === 'function' ? await _usageLimitClaimFor(session, providerId, viewportText, sinceOutput) : null) || _blockingWaitFor(session, providerId, viewportText, ws, sinceOutput); // Asked first, so a usage-limit fact outranks the generic dialog/lane menu
  const prevEntry = _waitStateGet(sessionId, session) || null;
  const prevFp = prevEntry?.fp || '';
  const prevOwner = prevEntry?.owner || '';
  const prevRaisedAt = prevEntry?.raisedAt || 0;
  const shown = ws.kind === 'approval' || ws.kind === 'choice' || ws.kind === 'notice' || !!blockingWait;

  if (moving) {
    // A session still rendering output is not parked at a STATIC prompt. Two things are decided on a moving frame, each by two
    // agreeing reads >= 500 ms apart so one torn frame changes nothing (a confirming evaluation is scheduled by the first read).
    // CLEAR: a held card while the agent is ACTIVELY GENERATING (e.g. Claude streaming with "esc to interrupt" after the user
    // answered an AskUserQuestion) is stale — otherwise it stays frozen for the whole (minutes-long) generation, the recurring
    // "frozen Approval needed: …" banner. detectActivelyGenerating is a POSITIVE signal, so it never false-clears a live menu
    // mid-navigation. RAISE: a card that is on screen at two reads, however the spinner repaints around it.
    if (!shown) {
      S._statusBindings.cardSeenTwice(session, '', now);
      if (hasCard && _providerActivelyGenerating(session, terminalTail.stripAnsi(viewportText))) {
        if (S._statusBindings.cardGoneTwice(session, true, now)) { _clearWaitCard(sessionId, session, 'actively-generating', prevOwner); return result('ok', ws.kind, false, true); }
        S._statusBindings.scheduleWaitEvaluation(session, 'confirm');
      }
      skip('moving-not-shown', sinceOutput, hasCard); return result('ok', ws.kind);
    }
    S._statusBindings.cardGoneTwice(session, false, now);
    // A stale escalation banner must not survive onto a DIFFERENT live prompt: when the agent has moved to a choice/question menu
    // (it is now asking the USER, not awaiting the escalated command's approval), supersede it NOW — a navigated menu keeps output
    // flowing, so the settled-frame branch below may never be reached while the user is interacting with the menu.
    if (hasCard && prevOwner === 'escalation' && !_providerActivelyGenerating(session, terminalTail.stripAnsi(viewportText)) && S.shouldSupersedeEscalation({ prevOwner, wsKind: ws.kind })) {
      _clearWaitCard(sessionId, session, 'superseded-by-choice', prevOwner);
      return result('ok', ws.kind, false, true);
    }
    if (hasCard) { skip('moving-held', sinceOutput, hasCard); return result('ok', ws.kind); } // held: never re-raised on a moving frame (a repaint changes a short card's fingerprint); a different card raises on the settled frame
    if (!S._statusBindings.cardSeenTwice(session, S._statusBindings.cardKeyFor(session, ws.kind, terminalTail.stripAnsi(viewportText)), now)) { S._statusBindings.scheduleWaitEvaluation(session, 'confirm'); skip('moving-first-sight', sinceOutput, hasCard); return result('ok', ws.kind); }
  }

  if (shown) {
    // AI accuracy backstop: only on a frame the structural detectors disagree on, hold
    // the card briefly and let the LLM say what kind of prompt this is. A confident
    // frame skips this entirely. Disabled/timeout -> structural ws.kind.
    let effectiveKind = blockingWait ? 'dialog' : ws.kind;
    if (!blockingWait && _promptIntentEnabled()) {
      let amb = { ambiguous: false, reasons: [] };
      try { amb = S.promptIntent.assessAmbiguity({ providerId, viewportText }); } catch {}
      if (amb.ambiguous) {
        try {
          const ivFp = S.promptIntent.frameFingerprint(viewportText);
          const d = _resolvePromptIntent(sessionId, ivFp, providerId, viewportText, amb.reasons, now);
          if (d.action === 'hold') { skip('intent-hold', sinceOutput, hasCard); return result('ok', ws.kind); }              // suppress the card until verdict/deadline
          if (d.action === 'use') effectiveKind = d.intent; // AI verdict overrides structural
          // d.action === 'fallback' -> keep structural ws.kind
        } catch { /* any resolver error -> keep structural ws.kind */ }
      }
    }
    // The AI may say this is not a live prompt after all -> clear any card and stop.
    if (effectiveKind === 'none' || effectiveKind === 'input' || effectiveKind === 'finished') {
      const prev = _waitStateGet(sessionId, session);
      if (prev && prev.fp) _clearWaitCard(sessionId, session, 'intent-not-a-prompt', prev.owner || '');
      skip('intent-not-a-prompt', sinceOutput, hasCard); return result('ok', effectiveKind, false, !!(prev && prev.fp));
    }
    // Resume-from-summary auto-answer: when the user set a default resume mode, drive
    // Claude Code's startup "Resume from summary / full / don't ask" menu automatically
    // rather than surfacing it — so a phone (or desktop) resume of an old/large session
    // just continues. Recognized only when BOTH the summary and full options are present
    // (matchResumeSummaryChoice), so no unrelated choice menu is ever auto-driven.
    // `_resumeAutoAnswerGeneration` caps it at one attempt per live PTY generation: if injection fails we
    // fall through and surface the card for a manual answer instead of retrying forever.
    const autoAnswerGeneration = _sessionLaunchGeneration(sessionId, session);
    // The hook-consent menu is NEVER eligible for an automatic answer here either — the
    // same KIND invariant as _maybeAutoAnswerResumePrompt's exclusion, applied to the second
    // live/adopted entry point. The menu matched below is extracted from the WHOLE viewport, so an
    // old COMPLETED resume-summary chooser still on screen above the live consent menu matched and
    // drove a \r for the user (option 2 "Trust all and continue" durably trusts every pending hook).
    // The provider's own detector is the single source of truth for "this live screen IS the consent
    // menu": providers that have no such widget are untouched, every fence below is unchanged, and
    // the live card still raises for the human.
    const hookConsentLive = S.getStateDetector(providerId)?.detectWaitingInput?.(viewportText)?.kind === 'hook-trust';
    if (effectiveKind === 'choice' && !hookConsentLive && session._resumeAutoAnswerGeneration !== autoAnswerGeneration) {
      const resumeMode = remoteTerminal._resumeSummaryModeFor(session);
      if (resumeMode === 'summary' || resumeMode === 'full') {
        let menu = null, target = null;
        try {
          menu = S.terminalChoice.extractTerminalChoice(viewportText);
          target = S.terminalChoice.matchResumeSummaryChoice(menu, resumeMode);
        } catch {}
        if (menu && target) {
          session._resumeAutoAnswerGeneration = autoAnswerGeneration;
          session._resumeAutoAnswerKey = `${autoAnswerGeneration}:${String(session._resumeAttemptState?.prompt?.fingerprint || 'reconcile')}`;
          // Fail-closed guard parity with the lifecycle path's
          // _maybeAutoAnswerResumePrompt: _autoAnswerResumeChoice re-validates the
          // prompt via _resumeAutoAnswerPromptSnapshot before every PTY write when a
          // guard is supplied. That snapshot requires the session's resume-attempt
          // state to be AWAITING_USER with a matching prompt fingerprint, so a guard
          // can only be attached here when THIS reconcile detection lines up with an
          // in-flight resume attempt (fingerprints equal). Reconcile also fires on
          // choice menus that appear well after READY (no resume attempt at all —
          // e.g. a plain post-session choice prompt), where there is no attempt
          // identity to re-validate against; for that case we keep the guardless call
          // so the menu still gets auto-answered instead of silently dropped.
          const attempt = session._resumeAttemptState;
          const attemptFingerprint = attempt?.phase === S.RESUME_PHASE.AWAITING_USER
            ? String(attempt?.prompt?.fingerprint || '')
            : '';
          const menuFingerprint = String(menu.fingerprint || '');
          const guard = (attemptFingerprint && menuFingerprint && attemptFingerprint === menuFingerprint)
            ? { generation: autoAnswerGeneration, fingerprint: attemptFingerprint, promptKind: attempt.prompt?.kind }
            : null;
          wsOutbound.recordSessionDiagnostic(sessionId, 'resume-summary-auto-answer-start', {
            mode: resumeMode, value: target.value, source: 'reconcile', unattended: remoteTerminal._isUnattendedResumeSession(session) === true,
          });
          remoteTerminal._autoAnswerResumeChoice(sessionId, session, menu, target, resumeMode, guard).catch(() => {});
          skip('resume-auto-answer', sinceOutput, hasCard); return result('ok', ws.kind);   // don't surface a card — we're answering it
        }
      }
    }
    // Warm-trigger the auto-approver on the SETTLED frame. The approver is otherwise
    // edge-triggered on PTY output: if an approval's final frame lands in the same
    // output burst that fires its one throttled recheck, that recheck can evaluate a
    // TRANSITIONAL frame, gate-miss ("no live prompt at screen bottom"), clear its
    // pending buffer, and then never re-run — no more output arrives and the watchdog
    // only retries stranded pending bytes. So a BACKGROUND approval sits unapproved
    // until the user switches to the tab (whose attach/resize forces a fresh recheck).
    // Reconcile already re-evaluates the settled frame here; feed it to the approver so
    // it gets the same continuous re-evaluation the banner does. Every approver gate
    // (isLiveApprovalPrompt, provider-match, dedup, cooldown, guarded re-confirm) still
    // runs, and reconcile only fires on a quiet non-running frame, so this is strictly
    // more conservative than the edge path — it can only act on a genuine live approval.
    if (effectiveKind === 'approval') {
      try { S._handleApprovalDetection(sessionId, viewportText, providerId, 'reconcile'); } catch {}
    }
    // Already shown: the same fingerprint, or the same card key (a short card's fingerprint holds the spinner line, which repaints).
    const cardKind = blockingWait ? 'dialog' : ws.kind;
    const cardFp = blockingWait ? `dialog:${blockingWait.dialog_id}` : ws.fingerprint;
    const cardKey = S._statusBindings.cardKeyFor(session, cardKind, terminalTail.stripAnsi(viewportText));
    if ((cardFp && cardFp === prevFp) || (prevEntry?.key && prevEntry.key === cardKey)) { skip('already-shown', sinceOutput, hasCard); return result('ok', ws.kind); }
    S._statusBindings.cardSeenTwice(session, '', now); // the count is spent by this raise
    _waitStateSet(sessionId, session, { fp: cardFp, key: cardKey, owner: 'reconcile', raisedAt: now });
    session._waitingForInput = true;
    session._waitingForInputReason = blockingWait ? 'dialog'
      : (effectiveKind === 'approval' ? 'approval'
      : (effectiveKind === 'notice' ? 'notice' : 'choice')); // The notice's own blocking reason; the generic dialog's, so the queue holds (markServer._standupIsBlockingWaitingReason) and lane liveness reads blocked/block_code dialog
    session._blockingDialog = blockingWait ? { ...blockingWait, detected_at: now } : null;
    session._waitingForInputAt = now; _stampRaisedScreen(sessionId, session, cardFp, viewportText, now); // stuck-screen stamp
    session._lastBusyStatusSource = `waiting:${session._waitingForInputReason}`;
    markServer._markServerSessionTurnClosed(session, now, `reconcile:${session._waitingForInputReason}`);
    cachedSnapshot._markTerminalLifecycleChanged(session, `waiting-for-input:${session._waitingForInputReason}`);
    const label = waitingCardLabel(effectiveKind);
    const snippet = viewportText.trim().split('\n').filter((l) => l.trim()).slice(-3).join('\n').slice(0, 200);
    wsOutbound.recordSessionDiagnostic(sessionId, 'status-waiting', { source: 'reconcile', reason: session._waitingForInputReason, liveConfirmed: ws.live, snippet });
    broadcastToAll({ type: 'session.status', id: sessionId, working: false, source: 'reconcile', timestamp: now });
    broadcastToAll({ type: 'waiting-for-input', id: sessionId, reason: session._waitingForInputReason, label, snippet, fingerprint: ws.fingerprint, liveConfirmed: ws.live, timestamp: now });
    return result('ok', ws.kind, true);
  }

  // No approval/choice on the live SETTLED frame. Reconcile is the SINGLE clearer of
  // the approval/choice banner (every raiser registers in _waitStateFp — reconcile
  // above, the auto-approver escalation in _handleApprovalDetection). But clear ONLY
  // with POSITIVE evidence the agent moved on, so a GENUINE escalation whose real
  // widget the provider detector can't structurally see (Codex's detectWaitingInput
  // is narrower than the approver's isLiveApprovalPrompt) is not dismissed while it
  // is still on screen.
  if (prevFp) {
    const { clear, reason: clearReason } = S.shouldClearWaitCard({
      wsKind: ws.kind,
      prevOwner,
      lastSignificantOutput: S.idleNotifyState.get(sessionId)?.lastSignificantOutput || 0,
      raisedAt: prevRaisedAt,
    });
    if (clear) { _clearWaitCard(sessionId, session, clearReason, prevOwner); return result('ok', ws.kind, false, true); }
  }
  return S._statusBindings.clearStaleApprovalWait(session, { sessionId, now, sinceOutput, prevOwner, park: S._hookApprovalPark, buffer: S.autoApprovalBuffers.get(sessionId), attentionRequestId: typeof S._approvalAttentionFrame === 'function' ? (S._approvalAttentionFrame(sessionId)?.state?.requestId || '') : '', clear: _clearWaitCard, diagnose: wsOutbound.recordSessionDiagnostic }) ? result('ok', ws.kind, false, true) : result('ok', ws.kind); // Stale-approval safety net: a blocking approval wait with no live approval record, idle past N, clears here (the whole decision + diagnostic payload live in lib/session-status-runtime.js:clearStaleApprovalWait/approvalWaitIsStale/STALE_APPROVAL_WAIT_MS)
}

function _reconcileResumeProjectionRepublish(nowMs) {
  if (!S.RESUME_PROJECTION_RECONCILE_ENABLED) return;
  for (const session of S.sessions.values()) {
    const attempt = session._resumeAttemptState;
    if (!attempt || S.RESUME_TERMINAL_PHASES.includes(attempt.phase)) continue;
    if (!S.shouldRepublishResumeProjection(
      session._resumeProjectionRepublishedAt || 0, nowMs, RESUME_PROJECTION_RECONCILE_MS,
    )) continue;
    session._resumeProjectionRepublishedAt = nowMs;
    try {
      resumeLifecycle._publishResumeLifecycle(session, S.serializeResumeAttempt(attempt), session._resumeLastTransition || null);
    } catch (error) {
      S.errorSink.report('resume-projection:reconcile-republish', error, { sessionId: session.id });
    }
  }
}
async function _runReconcileWaitStateSweep() {
  if (S._reconcileWaitStateSweepInFlight) return;
  // Under shedding, still sweep (<= 4) sessions with a wait at stake.
  const ids = scheduleRecent._underTransientLoadSurge() ? S.statusRuntime.shedSweepIds(S.sessions, S.autoApprovalBuffers) : [...S.sessions.keys()];
  if (ids.length === 0) return;
  S._reconcileWaitStateSweepInFlight = true;
  try {
    const pending = await S.buildSlicedPayloads(ids, (id) => (
      reconcileSessionWaitState(id).catch(() => {})
    ), {
      sliceMs: S._BROADCAST_BUILD_SLICE_MS,
      runSlice: fn => S._perfTracker.runSyncProbed('timer:wait-state-reconcile', fn),
    });
    await Promise.allSettled(pending);
  } finally {
    S._reconcileWaitStateSweepInFlight = false;
  }
}

// A standalone BEL (\x07) — not an OSC string terminator — is the agent's own
// "I need you now" signal: Claude Code rings the bell the moment it pauses for a
// tool-approval prompt (anthropics/claude-code#36850). We own the PTY byte stream,
// so we capture it as a high-precision POSITIVE trigger to re-evaluate the wait
// state immediately, instead of waiting up to the 2.5s warm tick. It is ONLY a
// trigger, never the verdict: evaluateWaitState over the settled frame stays the
// sole authority (a bell with no real widget on screen reconciles to NONE and
// shows nothing). The bell is config/provider-dependent (preferredNotifChannel,
// terminal, and Codex differs), so it accelerates first-show but never gates it.
function _noteTerminalBell(sessionId, session, rawData) {
  if (!rawData || rawData.indexOf('\x07') < 0) return;
  // Drop OSC strings (ESC ] … BEL/ST) so only a STANDALONE bell remains — an OSC
  // terminator bell (e.g. a window-title set) is not an approval signal.
  const sansOsc = String(rawData).replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '');
  if (sansOsc.indexOf('\x07') < 0) return;
  if (!session || !remoteTerminal._isLiveTerminalSession(session)) return;
  // The bell arrives WITH the approval frame's output: the scheduler's lead evaluation reads the moving frame at once (two
  // agreeing reads raise) and its trail evaluation reads the settled frame after the quiet window.
  const at = Date.now();
  if (at - (session._bellDiagAt || 0) >= 1000) { session._bellDiagAt = at; wsOutbound.recordSessionDiagnostic(sessionId, 'terminal-bell-reconcile', { source: 'bel' }); }
  S._statusBindings.scheduleWaitEvaluation(session, 'bel');
}

function broadcastToAll(data) {
  terminalTail._recordCaptureSignal(data);
  const payload = typeof data === 'string' ? data : JSON.stringify(data);
  for (const client of S.wss.clients) {
    if (client.readyState === 1) wsOutbound._wsSend(client, payload);
  }
}

function _recordMemdaTranscriptAppend(session, appendResult) {
  if (!session || !appendResult || !appendResult.record) return appendResult;
  if (appendResult.uuid) session._memdaLastTranscriptUuid = appendResult.uuid;
  const eventAt = S.memdaActivityRecency.timestampMs(appendResult.record.timestamp);
  if (appendResult.record.type !== 'session_meta' && eventAt > 0) {
    session._lastMemdaDurableEventAt = Math.max(
      Number(session._lastMemdaDurableEventAt || 0),
      eventAt,
    );
  }
  session._memdaTranscriptRevision = Math.max(0, Number(session._memdaTranscriptRevision) || 0) + 1;
  // This used to fs.statSync per append — the last surviving sync syscall
  // on the per-stream-part path, and with the async appender the stat could race the
  // write and read a size EXCLUDING the just-enqueued line. The append result already
  // carries the exact post-append size (offset + bytes == the appender's cachedSize),
  // identical on both the sync and async lanes.
  if (Number.isFinite(appendResult.offset) && Number.isFinite(appendResult.bytes)) {
    session._memdaTranscriptFileSize = appendResult.offset + appendResult.bytes;
    session._memdaTranscriptModifiedAt = new Date().toISOString();
  } else {
    void resolveMemda._refreshMemdaSessionIndex(session).catch((e) => {
      console.error('[memda-session] index update error:', e.message);
    });
  }
  broadcastToAll({
    type: 'memda-transcript-append',
    id: session.id,
    sessionId: session.id,
    chatSessionId: session.chatSessionId || '',
    jsonlPath: appendResult.filePath,
    offset: appendResult.offset,
    bytes: appendResult.bytes,
    recordType: appendResult.record.type,
    partType: appendResult.record.partType || '',
    timestamp: appendResult.record.timestamp || new Date().toISOString(),
  });
  return appendResult;
}

// Memda coding runs surface a pending approval as a `session.waiting` lane event
// (packages/agent/coding/stream-processor.js). Reflect it on the CTM session so the list
// shows "Needs You" instead of a silent "running", and clear it once the run
// resumes (`session.running`) or the turn ends.
function _setMemdaSessionWaiting(session, reason) {
  if (!session) return;
  const waitingAt = Date.now();
  const displayReason = String(reason || 'Waiting for your approval').trim();
  session._waitingForInput = true;
  session._waitingForInputReason = markServer._standupIsBlockingWaitingReason(displayReason) ? 'approval' : (displayReason || 'input');
  session._waitingForInputMessage = displayReason;
  session._waitingForInputAt = waitingAt;
  _clearChoiceMenu(session); // A lane `session.waiting` event carries no parsed menu
  delete session._blockedScreenSince; // a Memda approval wait is not a screen CTM failed to answer with a key
  session._lastBusyStatusSource = `waiting:${session._waitingForInputReason}`;
  markServer._markServerSessionTurnClosed(session, waitingAt, `memda-waiting:${session._waitingForInputReason}`);
  cachedSnapshot._markTerminalLifecycleChanged(session, `memda-waiting:${session._waitingForInputReason}`);
  broadcastToAll({ type: 'session.status', id: session.id, working: false, source: 'memda-coding-waiting', timestamp: waitingAt });
  broadcastToAll({
    type: 'waiting-for-input',
    id: session.id,
    reason: session._waitingForInputReason,
    message: displayReason,
    // A Memda coding lane `session.waiting` event is a genuine pending approval —
    // show the reason (not the title) and let the action buttons act.
    label: displayReason || session.title || session.label || '',
    fingerprint: 'memda:' + displayReason,
    liveConfirmed: true,
    timestamp: waitingAt,
  });
}

function _clearMemdaSessionWaiting(session) {
  if (!session || !session._waitingForInput) return;
  const now = Date.now();
  session._waitingForInput = false;
  session._waitingForInputReason = '';
  session._waitingForInputMessage = '';
  session._waitingForInputAt = 0;
  _clearChoiceMenu(session); // The run resumed — nothing is waiting on a menu
  delete session._blockedScreenSince; // and no stuck-screen episode is open
  markServer._markServerSessionTurnEvidence(session, now, 'memda-coding-resumed');
  cachedSnapshot._markTerminalLifecycleChanged(session, 'memda-waiting-cleared');
  broadcastToAll({ type: 'session.status', id: session.id, working: true, source: 'memda-coding-resumed', timestamp: now });
}

function _appendMemdaPart(session, partType, data, parentUuidOverride) {
  if (!session || !session.jsonlPath) return null;
  // Every appended part is live evidence the turn isn't silently dead —
  // the watchdog tick reads this in-memory timestamp only (no DB/fs), so it must be
  // bumped at this one choke point rather than at each call site.
  session._memdaLastPartAt = Date.now();
  // Most callers want the default (last durably-recorded uuid this
  // turn); a transport-notice write wants to pin to the turn's own
  // originating user message instead, since `_memdaLastTranscriptUuid` can
  // race ahead/behind of what actually landed in the jsonl when the
  // connection to Memda — not the turn itself — is what failed (see
  // _appendMemdaTransportNotice below).
  const parentUuid = parentUuidOverride !== undefined
    ? parentUuidOverride
    : (session._memdaLastTranscriptUuid || null);
  return _recordMemdaTranscriptAppend(session, S.memdaTranscript.appendPart(session.jsonlPath, {
    sessionId: session.id,
    chatSessionId: session.chatSessionId,
    parentUuid,
    cwd: session.cwd,
    partType,
    data,
  }));
}
function _isMemdaTransportFailure(err) {
  if (!err) return false;
  if (err.providerError) return false; // orchestrator-reported provider error — never transport
  const code = String(err.code || '').toUpperCase();
  if (S.MEMDA_TRANSPORT_FAILURE_CODES.has(code)) return true;
  return /socket hang up/i.test(String(err.message || ''));
}

// Per-session
// monotonic counter for provisional live-frame order keys. Held on the SESSION object
// (not the socket) so two clients attached to one session observe exactly one sequence —
// even with two clients on one session. Never resets for the life of the process;
// the durable echo (same uuid) rewrites this row's key in place once the importer runs,
// so a restarted counter never collides with anything that matters.
function _nextMemdaLiveOrderSeq(session) {
  if (!session) return 1;
  session._convLiveOrderSeq = (Number(session._convLiveOrderSeq) || 0) + 1;
  return session._convLiveOrderSeq;
}

// The stamp for a WS frame that becomes a transcript row on the client —
// turnId (the SAME identity a durable row for this turn will carry, e.g. the prompt
// message uuid, so client pairing via turnIdentityOf matches once the durable row
// lands) plus a provisional '1:' bucket orderKey that sorts lexically after every
// durable '0:...' key by construction. Callers spread the result into the
// frame object; spreading null is a no-op, so the flag-off contract — byte-shape
// unchanged frames — holds without a branch at every call site. Never invents a
// turnId: omit (turnId undefined, dropped by JSON.stringify) rather than guess.
function _memdaLiveFrameOrderStamp(session, turnId) {
  if (!S.CTM_CONV_ORDER_AUTHORITY_ENABLED || !session) return null;
  const seq = _nextMemdaLiveOrderSeq(session); if (!turnId) S.memdaRecordLiveFrameWithoutTurn(wsOutbound.recordSessionDiagnostic, session.id, seq); // a live frame without a turn is recorded
  return {
    turnId: turnId || undefined,
    orderKey: '1:' + new Date().toISOString() + ':live:' + String(seq).padStart(12, '0'),
    orderKeyProvisional: true,
  };
}

// Records the transport failure as a notice attached to the turn instead of a
// terminal verdict: reuses the existing (already-rendered) 'error' part type so
// it stays visible, but deliberately does NOT go through _appendMemdaTurnTerminal
// — no metadata.terminal write, so the orchestrator's own eventual completion (if
// any) is free to write the turn's real verdict later without colliding with a
// stale duplicate. `userParentUuid` is the turn's own immutable originating-message
// anchor (set once at turn start), not the mutable `_memdaLastTranscriptUuid` this
// exact bug showed racing ahead of what CTM durably knew — so this is the strongest
// non-empty displayParentUuid anchor CTM can hand the read-side fold.
function _appendMemdaTransportNotice(session, userParentUuid, errorMessage, effectiveError) {
  const parentUuid = userParentUuid || session._memdaLastTranscriptUuid || null;
  const explanation = MEMDA_TRANSPORT_LOST_SUMMARY;
  const detail = String(errorMessage || '').trim();
  return _appendMemdaPart(session, 'error', {
    message: detail && detail !== explanation ? `${explanation} (${detail})` : explanation,
    code: effectiveError.code,
    transportNotice: true,
  }, parentUuid);
}

// The single truthful terminal record every Memda coding turn must
// end with.
// Guarded by turnId (resolveTurnTerminalWrite, lib/memda-turn-terminal.js) so a
// turn can never accumulate more than one turn_terminal part even if multiple exit
// paths race (e.g. the watchdog fires just as the in-flight request settles).
// Also owns the post-terminal sidebar phase: statuses in the "needs you" family
// (stopped_user/stopped_early/failed/interrupted_infra) flip the session to
// waiting via the existing _setMemdaSessionWaiting mechanism instead of going idle.
function _appendMemdaTurnTerminal(session, turnId, data) {
  if (!session) return null;
  const decision = S.resolveTurnTerminalWrite({
    lastWrittenTurnId: session._memdaTurnTerminalWrittenFor || '',
    turnId,
    data,
  });
  if (!decision.write) return null;
  if (decision.turnId) session._memdaTurnTerminalWrittenFor = decision.turnId;
  // Stash the full normalized part (not just the turnId) so a
  // subsequent resumeOfTurnId'd "continue" turn can thread its reason/message
  // into the model's context without a jsonl read — see resolveMemdaResumeContext.
  session._memdaLastTurnTerminal = decision.part;
  const appended = _appendMemdaPart(session, 'turn_terminal', decision.part);
  // Stamp decision.part IN PLACE, after the durable append above has
  // already run with the pre-stamp shape — the live channel below (and the
  // session._memdaLastTurnTerminal reference stashed above) picks up the same
  // object, so a single stamp covers both without touching the anchored call below.
  Object.assign(decision.part, _memdaLiveFrameOrderStamp(session, turnId));
  // Same live channel every other memda part broadcasts on (thinking/tool_call/
  // cancelled/…) — see emitMemdaProgress below. This top-level helper is called from
  // both inside and outside the per-message closure that shadows broadcastToSession
  // with a single-arg wrapper, so use the module-level 3-arg form explicitly.
  terminalTail.broadcastToSession(session.id, session, { type: 'memda-progress', id: session.id, event: { type: 'turn_terminal', ...decision.part } });
  // broadcastToSession only reaches clients
  // currently subscribed to THIS session, with no replay-on-resubscribe — the exact
  // shape of a live incident (a completed/failed turn's terminal state never
  // reached an inactive tab). Mirror waiting-for-input's broadcastToAll (~41602-
  // 41611): every connected client gets this lightweight signal regardless of
  // subscription, and public/js/memda-session.js's handleMemdaTurnTerminal turns it
  // into a forced history refetch (visible) or a needsAttach/guard-clear (backgrounded).
  broadcastToAll({ type: 'memda-turn-terminal', id: session.id, part: decision.part });
  if (S.needsYouForTerminalStatus(decision.part.status)) {
    _setMemdaSessionWaiting(session, decision.part.message || decision.part.reason || 'Needs your input');
  } else {
    _clearMemdaSessionWaiting(session);
  }
  return appended;
}
exports._providerActivelyGenerating = _providerActivelyGenerating;
exports._providerGenerationGateState = _providerGenerationGateState;
exports._markServerSessionResumedFromPty = _markServerSessionResumedFromPty;
exports._deriveApprovalBannerLabel = _deriveApprovalBannerLabel;
exports._captureChoiceMenu = _captureChoiceMenu;
exports._clearChoiceMenu = _clearChoiceMenu;
exports.cleanIdleNotify = cleanIdleNotify;
exports._sessionLaunchGeneration = _sessionLaunchGeneration;
exports._terminalProcessGeneration = _terminalProcessGeneration;
exports._waitStateGet = _waitStateGet;
exports._waitStateSet = _waitStateSet;
exports._waitStateDelete = _waitStateDelete;
exports._retireResumeGenerationLocalState = _retireResumeGenerationLocalState;
exports._clearWaitCard = _clearWaitCard;
exports._raiseHookApprovalCard = _raiseHookApprovalCard;
exports._parkHookApproval = _parkHookApproval;
exports._resolveHookApproval = _resolveHookApproval;
exports._promptIntentEnabled = _promptIntentEnabled;
exports._startPromptIntentClassification = _startPromptIntentClassification;
exports._resolvePromptIntent = _resolvePromptIntent;
exports._detectDialogWait = _detectDialogWait;
// The ONE blocking-wait read, exported beside its own detector so a test can pin
// the wait's SHAPE (the `screen_kind`/`screen_reason` stamps) without booting the whole reconcile.
exports._blockingWaitFor = _blockingWaitFor;
// The usage-limit claim, exported beside its generic sibling `_detectDialogWait` so
// tests/wait-state.test.js drives the REAL claim (adapter gate, rows read, typed excerpt) without
// booting the whole reconcile.
exports._usageLimitWaitFor = _usageLimitWaitFor;
exports.reconcileSessionWaitState = reconcileSessionWaitState;
exports._reconcileResumeProjectionRepublish = _reconcileResumeProjectionRepublish;
exports._runReconcileWaitStateSweep = _runReconcileWaitStateSweep;
exports._noteTerminalBell = _noteTerminalBell;
exports.broadcastToAll = broadcastToAll;
exports._recordMemdaTranscriptAppend = _recordMemdaTranscriptAppend;
exports._setMemdaSessionWaiting = _setMemdaSessionWaiting;
exports._clearMemdaSessionWaiting = _clearMemdaSessionWaiting;
exports._appendMemdaPart = _appendMemdaPart;
exports._isMemdaTransportFailure = _isMemdaTransportFailure;
exports._nextMemdaLiveOrderSeq = _nextMemdaLiveOrderSeq;
exports._memdaLiveFrameOrderStamp = _memdaLiveFrameOrderStamp;
exports._appendMemdaTransportNotice = _appendMemdaTransportNotice;
exports._appendMemdaTurnTerminal = _appendMemdaTurnTerminal;
