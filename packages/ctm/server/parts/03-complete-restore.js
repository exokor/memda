const S = require('../state');
const wsOutbound = require('./01-ws-outbound');
const pdbOwner = require('./05-db-owner');
const getHeadless = require('./08-get-headless');
const recordRuntime = require('./14-record-runtime');
const markServer = require('./19-mark-server');
const resumeLifecycle = require('./32-resume-lifecycle');
const cachedSnapshot = require('./35-cached-snapshot');
const handleClient = require('./38-handle-client');
const heartbeatToken = require('./46-heartbeat-token');
const path = require('path');
const PTY_DETECTION_MAX_CHARS = 32768;
const BUSY_STATUS_EVIDENCE_SPLICE_MS = 2000;
const CODEX_BACKGROUND_TERMINAL_HOLD_MS = 10000;
const CODEX_SPINNER_TICK_HOLD_MS = 30000;
const CTM_UI_REFRESH_ACTIVITY_SUPPRESS_MS = 7000;
const TURN_SETTLE_SNAPSHOT_OUTPUT_QUIET_FLOOR_MS = 1500;
const FINGERPRINT_QUIET_FLOOR_MS = 1000;
const TERMINAL_INPUT_ECHO_ACTIVITY_SUPPRESS_MS = 1500;
const TERMINAL_INPUT_ECHO_MAX_CHARS = 2048;



async function generateSessionSummaryWithMemdaProvider({ turnsText, sysPrompt, maxTokens = 60, task = 'session-summary' }) {
  try {
    const result = await S.callBackgroundLlm(turnsText, {
      brain: null,
      env: process.env,
      system: sysPrompt,
      maxTokens,
      temperature: 0.2,
      thinking: 'disabled',
      reasoningEffort: 'low',
      timeoutMs: 15000,
      task,
    });
    return result.text ? { text: result.text, model: result.model } : null;
  } catch (e) {
    console.warn('[session-stream] configured summary provider failed:', e.message);
    return null;
  }
}

// Win32 has no `~/.zprofile`/`~/.bashrc` to source and no `-lc` login shell to source
// them in, so the capture below is skipped entirely there -- the supervisor already runs with the
// user's logon environment. POSIX is untouched.
function getShellRcSource(shell, { platform = process.platform } = {}) {
  if (platform === 'win32') return '';
  const name = path.basename(shell || '');
  if (name.includes('zsh')) {
    return 'source ~/.zprofile 2>/dev/null; source ~/.zshrc 2>/dev/null;';
  }
  if (name.includes('bash')) {
    return 'source ~/.bash_profile 2>/dev/null; source ~/.bashrc 2>/dev/null;';
  }
  return '';
}

function readUserShellEnv(name, minLength = 1, { platform = process.platform } = {}) {
  if (platform === 'win32') return '';
  if (!/^[A-Z_][A-Z0-9_]*$/.test(name)) return '';
  if (!S.hostIdentityAccessAllowed({ configDir: S.CONFIG_DIR })) return '';
  try {
    const shell = S.serverConfig.SHELL || '/bin/zsh';
    const out = S.execFileSync(shell, ['-lc', `${getShellRcSource(shell)} printf %s "$${name}"`], {
      encoding: 'utf8',
      timeout: 5000,
    }).trim();
    return out && out.length >= minLength ? out : '';
  } catch {
    return '';
  }
}
function _providerIdFromCmd(cmd) {
  if (!cmd) return '';
  const s = String(cmd).toLowerCase();
  const t = S.detectAgentType(s);
  if (t === 'dsh') return 'dsh';
  if (S.PROVIDER_ID_BY_AGENT[t]) return S.PROVIDER_ID_BY_AGENT[t];
  if (s.includes('cline')) return 'cline';
  return 'shell';
}
function _samplePtyDetectionData(data) {
  const text = String(data || '');
  if (text.length <= PTY_DETECTION_MAX_CHARS) return text;
  const half = Math.floor(PTY_DETECTION_MAX_CHARS / 2);
  return text.slice(0, half) + text.slice(-half);
}

function _isActivePtyChunk(session, data) {
  const providerId = session?._providerId || _providerIdFromCmd(session?.cmd || '');
  const detector = S.getStateDetector(providerId);
  const filtered = detector.filterOutput ? detector.filterOutput(data) : data;
  return !!detector.isActiveChunk(filtered);
}

function _isStatusOnlyPtyChunk(session, data) {
  const providerId = session?._providerId || _providerIdFromCmd(session?.cmd || '');
  const detector = S.getStateDetector(providerId);
  if (typeof detector.isStatusOnlyChunk !== 'function') return false;
  const filtered = detector.filterOutput ? detector.filterOutput(data) : data;
  return !!detector.isStatusOnlyChunk(filtered);
}

// Did this chunk render a full TUI frame (cursor-addressed screen paint, idle or busy)? Provider
// detectors use this as the authoritative "resume finished loading" signal. The runtime-activity
// path cannot provide it because an idle resume's load-done paint is a non-active idle redraw, while
// printable line-oriented startup diagnostics can be active before the interactive TUI is ready.
function _isRenderedFramePtyChunk(session, data) {
  const providerId = session?._providerId || _providerIdFromCmd(session?.cmd || '');
  const detector = S.getStateDetector(providerId);
  if (typeof detector.isRenderedFrameChunk !== 'function') return false;
  const filtered = detector.filterOutput ? detector.filterOutput(data) : data;
  const restorePending = !!(session
    && (session._resumeLoading || session._restoreStarting || session._restoredFromStartup));
  if (!restorePending) {
    if (session) session._renderedFrameProbeCarry = '';
    return !!detector.isRenderedFrameChunk(filtered);
  }
  const probe = S.advanceRenderedFrameProbe({
    carry: session._renderedFrameProbeCarry || '',
    chunk: filtered,
    isRenderedFrame: value => detector.isRenderedFrameChunk(value),
  });
  session._renderedFrameProbeCarry = probe.carry;
  return probe.rendered;
}

function _dispatchResumePromptBeforeRenderedFrame(session, data, at) {
  if (!resumeLifecycle._resumeLifecycleActive(session)) return false;
  let classification = null;
  try {
    const attemptTail = String(session._resumeAttemptOutput || '') + String(data || '');
    const viewportText = attemptTail.slice(-8192);
    const providerId = session._providerId || session._resumeAgentType || '';
    const startupDialog = S.normalizeAgentType(providerId) === 'codex'
      ? S.detectCodexStartupDialog(viewportText)
      : { kind: null };
    // The hook-consent menu is EXCLUDED from this preemption for the same reason as
    // lib/resume-session-coordinator.js classifyNow — this branch synthesizes `options: []`, while
    // S.classifyResumeViewport below keeps the menu's parsed options/fingerprint/provenance.
    classification = startupDialog.kind && startupDialog.kind !== 'hooks'
      ? {
        kind: 'waiting',
        prompt: {
          kind: `startup-${startupDialog.kind}`,
          fingerprint: `startup-${startupDialog.kind}-${S.viewportFingerprint(viewportText)}`,
          title: startupDialog.kind === 'trust'
            ? 'Codex is waiting for workspace trust'
            : 'Codex is waiting at its update dialog',
          options: [],
          canSelectStructurally: false,
        },
        evidence: { viewport: viewportText },
      }
      : S.classifyResumeViewport({
        providerId,
        viewportText,
        seedProvenance: 'live',
      });
  } catch {}
  if (classification?.kind !== 'waiting' || !classification.prompt) return false;
  const current = session._resumeAttemptState;
  if (current?.phase === S.RESUME_PHASE.AWAITING_USER
      && String(current.prompt?.fingerprint || '') === String(classification.prompt.fingerprint || '')) {
    return true;
  }
  S._resumeLifecycleCoordinator.dispatch(session, {
    type: S.RESUME_EVENT.BLOCKING_PROMPT,
    generation: session._launchPlanGeneration,
    at,
    prompt: classification.prompt,
    evidence: classification.evidence,
  });
  return true;
}

function _providerRestoreRequiresRenderedFrame(session) {
  const providerId = session?._providerId || _providerIdFromCmd(session?.cmd || '');
  return S.getStateDetector(providerId).restoreReadyRequiresRenderedFrame === true;
}

function _completeRestoreFromRuntimeActivity(session, now, requiresRenderedFrame) {
  if (!session) return false;
  const restorePending = !!(session._restoredFromStartup || session._restoreStarting);
  if (restorePending && requiresRenderedFrame) return false;
  const lifecycleEpoch = session._agentWebLifecycleEpoch || S._serverStartedAt;
  S.restoreRuntime.clearRestoreState(session);
  _clearRestoreInterruption(session, now, 'pty-activity');
  if (restorePending) {
    recordRuntime._recordRuntimeSessionLifecycle(session, 'ready', {
      epoch: lifecycleEpoch,
      timestamp: now,
      reason: 'pty_activity',
    });
  }
  return true;
}

function _completeRestoreFromProviderFrame(session, renderedFrameChunk, now = Date.now()) {
  if (!session || !renderedFrameChunk) return false;
  const lifecycleEpoch = session._agentWebLifecycleEpoch || S._serverStartedAt;
  if (!S.restoreRuntime.markProviderReady(session, now, 'provider-ready-frame')) return false;
  _clearRestoreInterruption(session, now, 'provider-ready-frame');
  recordRuntime._recordRuntimeSessionLifecycle(session, 'ready', {
    epoch: lifecycleEpoch,
    timestamp: now,
    reason: 'provider_ready_frame',
  });
  if (S._restoreInProgress) {
    heartbeatToken._broadcastRestoreSessionList(S._restoreSessionListProgress || {});
  } else {
    heartbeatToken.broadcastSessionList(false, { reason: 'provider-ready-frame' });
  }
  return true;
}

function _isBusyStatusPtyChunk(session, data) {
  const providerId = session?._providerId || _providerIdFromCmd(session?.cmd || '');
  const detector = S.getStateDetector(providerId);
  if (typeof detector.isBusyStatusChunk !== 'function') return false;
  const filtered = detector.filterOutput ? detector.filterOutput(data) : data;
  return !!detector.isBusyStatusChunk(filtered);
}

function _hasBufferedBusyStatusPtyEvidence(session, data, now = Date.now()) {
  const providerId = session?._providerId || _providerIdFromCmd(session?.cmd || '');
  const detector = S.getStateDetector(providerId);
  if (typeof detector.textHasCodexBusyStatus !== 'function') return false;
  const chunk = String(data || '');
  const bufferedAt = Number(session?._busyStatusEvidenceBufferAt || 0) || 0;
  const spliceFresh = bufferedAt && (now - bufferedAt) < BUSY_STATUS_EVIDENCE_SPLICE_MS;
  const previous = spliceFresh ? String(session?._busyStatusEvidenceBuffer || '') : '';
  if (session) {
    session._busyStatusEvidenceBuffer = (previous + chunk).slice(-512);
    session._busyStatusEvidenceBufferAt = now;
  }
  if (!chunk) return false;
  if (detector.textHasCodexBusyStatus(chunk)) return true;   // rule 1: live bytes
  if (!previous || detector.textHasCodexBusyStatus(previous)) return false; // stale tail alone
  return !!detector.textHasCodexBusyStatus(previous + chunk); // genuine split line
}

function _markProviderBusyStatusEvidence(sessionId, session, now, source) {
  if (!sessionId || !session) return;
  const evidenceAt = now || Date.now();
  if (!S.shouldRecordProviderBusyStatusEvidence(source)) {
    session._lastSuppressedBusyStatusAt = evidenceAt;
    session._lastSuppressedBusyStatusSource = source || 'pty-busy-status';
    return;
  }
  session._lastBusyStatusAt = evidenceAt;
  session._lastBusyStatusSource = source || 'pty-busy-status';
  const evidenceSource = source || 'pty-busy-status';
  const previousDiagnosticAt = Number(session._lastBusyEvidenceDiagnosticAt || 0);
  if (evidenceSource !== session._lastBusyEvidenceDiagnosticSource ||
      !previousDiagnosticAt || evidenceAt - previousDiagnosticAt >= 5000) {
    session._lastBusyEvidenceDiagnosticAt = evidenceAt;
    session._lastBusyEvidenceDiagnosticSource = evidenceSource;
    wsOutbound.recordSessionDiagnostic(sessionId, 'provider-busy-evidence', {
      providerId: session._providerId || _providerIdFromCmd(session.cmd || '') || 'unknown',
      source: evidenceSource,
    });
  }
  markServer._markServerSessionTurnEvidence(session, session._lastBusyStatusAt, source || 'pty-busy-status', { kind: S.STATUS_EVIDENCE.AGENT_BUSY_LINE });
}

function _detectCodexBackgroundTerminalCount(session, data) {
  const providerId = session?._providerId || _providerIdFromCmd(session?.cmd || '');
  let detector = null;
  try { detector = S.getStateDetector(providerId); } catch { detector = null; }
  if (!detector || typeof detector.codexBackgroundTerminalCount !== 'function') return 0;
  try { return detector.codexBackgroundTerminalCount(data) || 0; } catch { return 0; }
}

function _markCodexBackgroundTerminalEvidence(session, data, now) {
  if (!session) return;
  const count = _detectCodexBackgroundTerminalCount(session, data);
  if (count > 0) {
    // One leased ledger entry, renewed on every sighting; its silent expiry is the "footer went away" signal.
    S._recordStatusEvidence(session, S.STATUS_EVIDENCE.AGENT_BACKGROUND_TASK, now || Date.now(), 'codex-background-terminal', {
      op: 'add', id: 'codex-terminals', type: 'terminal', label: '', count, leaseMs: CODEX_BACKGROUND_TERMINAL_HOLD_MS, source: 'screen',
    });
  }
}

function _markCodexSpinnerEvidence(sessionId, session, data, now) {
  if (!S.CTM_CODEX_SPINNER_TICK_RUNNING || !sessionId || !session) return;
  let detector = null;
  try { detector = S.getStateDetector(session._providerId || _providerIdFromCmd(session.cmd || '')); } catch { detector = null; }
  if (!detector) return;
  const at = now || Date.now();
  try {
    // Turn finished / idle composer repainted: drop the window now so idle is immediate.
    if ((typeof detector.detectTurnFinished === 'function' && detector.detectTurnFinished(data)) ||
        (typeof detector.isCodexIdlePromptRedraw === 'function' && detector.isCodexIdlePromptRedraw(data))) {
      session._codexSpinnerAliveAt = 0;
      return;
    }
    // Seed: a LIVE status-region paint carrying "Working … esc to interrupt".
    // SHAPE, not just text. A resume/attach repaint redraws the whole viewport,
    // so the previous turn's Working line comes back as ordinary transcript
    // history — in the same frame as the idle composer. detectActivelyGenerating
    // matches a busy line ANYWHERE in the frame, so seeding on it read that
    // history as a live spinner; every following digit tick then renewed the
    // window and re-stamped _lastBusyStatusAt, pinning an idle session 'busy' on
    // the status bus. _remoteTerminalSubmissionBlocker then refused the user's
    // next prompt with status_bus_busy on a terminal sitting at its composer
    // (live: a session blocked after resume said ready).
    // isBusyStatusChunk is the same gate the direct busy path already uses — a
    // small, cursor-addressed status redraw — so genuine live seeds are
    // unchanged, and a session that really starts working seeds on its next
    // status paint. Providers without that gate keep the text-only fallback.
    const liveBusyStatusPaint = typeof detector.isBusyStatusChunk === 'function'
      ? !!detector.isBusyStatusChunk(data)
      : (typeof detector.detectActivelyGenerating === 'function' && !!detector.detectActivelyGenerating(data));
    if (liveBusyStatusPaint) {
      session._codexSpinnerAliveAt = at;
      return;
    }
    // Renew: a digit-only spinner tick, but only while a recent genuine line seeded the window.
    const seededAt = Number(session._codexSpinnerAliveAt || 0) || 0;
    if (seededAt && (at - seededAt) < CODEX_SPINNER_TICK_HOLD_MS &&
        typeof detector.isCodexSpinnerTickChunk === 'function' && detector.isCodexSpinnerTickChunk(data)) {
      session._codexSpinnerAliveAt = at;
      _markProviderBusyStatusEvidence(sessionId, session, at, 'pty-codex-spinner-tick');
    }
  } catch { /* non-fatal */ }
}

function _markCtmUiRefreshActivitySuppression(session, source) {
  if (!session) return;
  const now = Date.now();
  if (S.CTM_UI_REFRESH_SUPPRESS_CAP_ENABLED) {
    const cooldownUntil = Number(session._ctmUiRefreshSuppressCooldownUntil || 0);
    const capped = session._ctmUiRefreshSuppressCapped === true;
    const previousUntil = Number(session._ctmUiRefreshActivitySuppressUntil || 0);
    const hasStreakStart = Number.isFinite(session._ctmUiRefreshSuppressStreakStartedAt);
    if ((capped && now >= cooldownUntil) ||
        (!capped && (!hasStreakStart || (previousUntil && now - previousUntil >= S.CTM_UI_REFRESH_SUPPRESS_COOLDOWN_MS)))) {
      session._ctmUiRefreshSuppressStreakStartedAt = now;
      session._ctmUiRefreshSuppressCapped = false;
      session._ctmUiRefreshSuppressCooldownUntil = 0;
      session._ctmUiRefreshSuppressStreakCount = 0; // Fresh streak, fresh sender/reason tally
    }
  }
  session._ctmUiRefreshActivitySuppressUntil = now + CTM_UI_REFRESH_ACTIVITY_SUPPRESS_MS;
  session._ctmUiRefreshActivitySuppressSource = source || 'ui-refresh';
  session._ctmUiRefreshSuppressStreakCount = (Number(session._ctmUiRefreshSuppressStreakCount) || 0) + 1;
}

function _suppressCtmUiRefreshActivity(session, statusOnlyChunk) {
  // Suppress activity bookkeeping (lastActivity, lastPtyActivity, SessionStream
  // feedPtyActivity) for ANY PTY output during the UI-refresh window, not just
  // status-only chunks. Tab activation / resize causes TUIs to emit a full
  // redraw frame; counting that as fresh activity briefly flips idle/waiting
  // sessions to "running" via the recent-output precedence path.
  // statusOnlyChunk param kept for call-site compatibility.
  void statusOnlyChunk;
  if (!session) return false;
  const until = session._ctmUiRefreshActivitySuppressUntil || 0;
  if (S.CTM_UI_REFRESH_SUPPRESS_CAP_ENABLED) {
    if (session._ctmUiRefreshSuppressCapped === true) return false;
    const startedAt = session._ctmUiRefreshSuppressStreakStartedAt;
    if (Number.isFinite(startedAt) &&
        Date.now() - startedAt >= S.CTM_UI_REFRESH_SUPPRESS_STREAK_CAP_MS) {
      const now = Date.now();
      session._ctmUiRefreshSuppressCapped = true;
      session._ctmUiRefreshSuppressCooldownUntil = now + S.CTM_UI_REFRESH_SUPPRESS_COOLDOWN_MS;
      wsOutbound.recordSessionDiagnostic(session.id || '', 'ui-refresh-suppress-capped', {
        streakMs: now - startedAt,
        source: session._ctmUiRefreshActivitySuppressSource || 'ui-refresh',
        lastReason: session._ctmUiRefreshActivitySuppressSource || 'ui-refresh',
        count: Number(session._ctmUiRefreshSuppressStreakCount) || 0,
      });
      return false;
    }
  }
  return !!(until && Date.now() < until);
}
// History preparation remains bounded by an explicit caller deadline; the retired
// activation controller no longer owns an environment-configured deadline.
// NOTE: the proactive turn-settle snapshot PUSH (formerly _scheduleTurnSettleCleanSnapshot,
// gated by TURN_SETTLE_PROACTIVE_SNAPSHOT) was removed — fully replaced by fingerprint
// reconcile-on-divergence (see _scheduleFingerprintRefreshAfterOutputQuiet and the client
// reconciler). _sendCleanSnapshot is retained: it is still used for event-driven snapshots
// (approval transitions, etc.).

function _turnSettleSnapshotScheduleEligible(session) {
  if (!session?.id) return false;
  if (S.sessions.get(session.id) !== session) return false;
  if (session._intentionalKill || session._exited) return false;
  if (typeof session._sendCleanSnapshot !== 'function') return false;
  const agentType = S.detectAgentType(session.cmd || '');
  if (!S.TURN_SETTLE_SNAPSHOT_AGENT_TYPES.has(agentType)) return false;
  return Number(session._outputBytesCounter || 0) > 0;
}

function _turnSettleOutputQuietDelayMs(session) {
  const providerId = session?._providerId || _providerIdFromCmd(session?.cmd || '');
  let debounceMs = TURN_SETTLE_SNAPSHOT_OUTPUT_QUIET_FLOOR_MS;
  try {
    debounceMs = Number(S.getStateDetector(providerId)?.idleDebounceMs) || debounceMs;
  } catch (e) { /* expected: unknown provider falls back to the floor */ }
  return Math.max(TURN_SETTLE_SNAPSHOT_OUTPUT_QUIET_FLOOR_MS, Number(debounceMs) || 0);
}

function _scheduleTurnSettleCleanSnapshotAfterOutputQuiet(session, reason = 'output-quiet') {
  if (!_turnSettleSnapshotScheduleEligible(session)) return false;
  if (session._turnSettleOutputQuietTimer) clearTimeout(session._turnSettleOutputQuietTimer);
  const delayMs = _turnSettleOutputQuietDelayMs(session);
  session._turnSettleOutputQuietReason = reason || 'output-quiet';
  session._turnSettleOutputQuietTimer = setTimeout(() => {
    session._turnSettleOutputQuietTimer = null;
    wsOutbound.recordSessionDiagnostic(session.id, 'turn-settle-output-quiet-fired', {
      reason: session._turnSettleOutputQuietReason || 'output-quiet',
      marker: cachedSnapshot._snapshotOutputMarker(session),
      agentType: S.detectAgentType(session.cmd || '') || '',
      hasReadyClient: (session.clients || []).some(client => client && client.readyState === 1),
      exited: !!session._exited,
    });
    // A pending deferred PTY/mirror resize (see _deferPrimaryPtyResizeIfStreaming) can be held
    // for the entire streaming turn even though quiet windows like this one fire repeatedly in it —
    // hook it into the same output-quiet signal instead of requiring deep raw-PTY silence.
    handleClient._maybeApplyDeferredResizeOnOutputQuiet(session);
    // Proactive turn-settle snapshot PUSH removed — replaced by fingerprint
    // reconcile-on-divergence (see _scheduleFingerprintRefreshAfterOutputQuiet).
    // This timer is retained only for the output-quiet diagnostic above, which
    // aids debugging of turn-boundary timing.
  }, delayMs);
  if (session._turnSettleOutputQuietTimer && typeof session._turnSettleOutputQuietTimer.unref === 'function') {
    session._turnSettleOutputQuietTimer.unref();
  }
  return true;
}

function _fingerprintRefreshEligible(session) {
  if (!session || !session.id) return false;
  if (S.sessions.get(session.id) !== session) return false;
  if (session._exited || session._intentionalKill) return false;
  if (!Number(session._outputBytesCounter || 0)) return false;
  return (session.clients || []).some(
    (client) => client && client.readyState === 1 && pdbOwner.isSubscribed(client, session.id)
  );
}

function _scheduleFingerprintRefreshAfterOutputQuiet(session) {
  if (!_fingerprintRefreshEligible(session)) return;
  if (session._fingerprintQuietTimer) clearTimeout(session._fingerprintQuietTimer);
  // New output begins a fresh quiet episode: re-enable the one-shot confirming re-probe
  // (see _refreshSessionFingerprint) and drop any pending re-probe armed by the prior
  // episode — the upcoming quiet heartbeat is the authoritative first sighting now.
  session._fingerprintReprobed = false;
  if (session._fingerprintReprobeTimer) {
    clearTimeout(session._fingerprintReprobeTimer);
    session._fingerprintReprobeTimer = null;
  }
  session._fingerprintQuietTimer = setTimeout(() => {
    session._fingerprintQuietTimer = null;
    if (!_fingerprintRefreshEligible(session)) return;
    _refreshSessionFingerprint(session).catch(() => {});
  }, FINGERPRINT_QUIET_FLOOR_MS);
  if (session._fingerprintQuietTimer && typeof session._fingerprintQuietTimer.unref === 'function') {
    session._fingerprintQuietTimer.unref();
  }
}

async function _refreshSessionFingerprint(session) {
  if (!session || !session.id || session._exited || session._intentionalKill) return;
  if (S.sessions.get(session.id) !== session) return;
  const cols = Number(session._ptyCols) || 0;
  const rows = Number(session._ptyRows) || 0;
  if (cols < 1 || rows < 1) return;
  const res = await getHeadless._getHeadlessFingerprint(session.id, cols, rows);
  if (!res || !res.fp) return;
  if (S.sessions.get(session.id) !== session) return; // session may have gone away during await
  // Capture seq AFTER the await + re-check so the stored marker matches the fp's
  // actual state (any bytes that landed during the round-trip are reflected in fp).
  const seq = cachedSnapshot._snapshotOutputMarker(session);
  session._lastFingerprint = { fp: res.fp, seq, at: Date.now() };
  for (const client of (session.clients || [])) {
    if (client.readyState === 1 && pdbOwner.isSubscribed(client, session.id)) {
      // This is deliberately per-client: a global worker/session sequence can be
      // ahead of a slow, fenced, or targeted viewer. The UI may call itself caught
      // up only to the newest frame that this exact socket was admitted to receive.
      const frameSeq = Math.max(
        0,
        Number(client._stateSyncSourceSeqBySession?.get(session.id)) || 0,
      );
      wsOutbound._wsSend(client, JSON.stringify({
        type: 'heartbeat',
        id: session.id,
        fp: res.fp,
        seq,
        cols: res.cols,
        rows: res.rows,
        frameSeq,
      }));
    }
  }
  // One confirming re-probe per quiet episode. ~FINGERPRINT_QUIET_FLOOR_MS after this
  // first settled heartbeat, re-send the fingerprint IFF the session is still idle (the
  // output marker is unchanged). This hands the client a guaranteed authoritative SECOND
  // sighting so its divergence/garble confirm gate (RECONCILE_DIVERGENCE_CONFIRM_MS /
  // CLAUDE_GARBLE_CONFIRM_MS, both 1s) can fire WITHOUT waiting on the client's 3s
  // self-check — collapsing bad-frame detection from ~10s to ~2-3s. Bounded to exactly
  // one re-probe via _fingerprintReprobed (reset only when new output re-arms the quiet
  // timer in _scheduleFingerprintRefreshAfterOutputQuiet), so an idle session never loops.
  if (!session._fingerprintReprobed) {
    session._fingerprintReprobed = true;
    if (session._fingerprintReprobeTimer) clearTimeout(session._fingerprintReprobeTimer);
    session._fingerprintReprobeTimer = setTimeout(() => {
      session._fingerprintReprobeTimer = null;
      if (S.sessions.get(session.id) !== session) return;
      if (!_fingerprintRefreshEligible(session)) return;
      // Still idle? Only re-probe when no new output/lifecycle change landed since the
      // first heartbeat — otherwise the normal quiet-timer path emits a fresh one.
      if (cachedSnapshot._snapshotOutputMarker(session) !== seq) return;
      _refreshSessionFingerprint(session).catch(() => {});
    }, FINGERPRINT_QUIET_FLOOR_MS);
    if (session._fingerprintReprobeTimer && typeof session._fingerprintReprobeTimer.unref === 'function') {
      session._fingerprintReprobeTimer.unref();
    }
  }
}

function _clearServerWaitingForInput(sessionId, session, st) {
  if (session) {
    S._recordWaitCleared(session, 'wait-cleared');
    session._waitingForInput = false;
    session._waitingForInputLiveConfirmed = null;
    session._waitingForInputReason = '';
    session._waitingForInputMessage = '';
    session._waitingForInputAt = 0;
  }
  const state = st || S.idleNotifyState.get(sessionId);
  if (state) {
    state.notified = false;
    state.reason = '';
    state.notifiedAt = 0;
  }
}

function _isRestoreInterruptedSession(session) {
  return !!(session && session._restoreInterruption && session._restoreInterruption.interrupted && !session._restoreInterruptionClearedAt);
}

function _restoreInterruptionWaitingMessage(session) {
  const info = session?._restoreInterruption || {};
  return info.label || 'Interrupted by CTM restart';
}

function _markRestoreInterruptionWaiting(session, now = Date.now(), source = 'restore') {
  if (!_isRestoreInterruptedSession(session)) return false;
  const firstMark = !session._restoreInterruptionMarkedAt;
  session._waitingForInput = true;
  session._waitingForInputReason = 'interrupted';
  session._waitingForInputMessage = _restoreInterruptionWaitingMessage(session);
  session._waitingForInputAt = Number(session._restoreInterruption.observedAt) || now;
  session._lastBusyStatusSource = 'waiting:interrupted';
  if (!firstMark) return true;
  session._restoreInterruptionMarkedAt = now;
  S._recordStatusEvidence(session, S.STATUS_EVIDENCE.AGENT_WAITING, now, 'restore-interrupted', { kind: 'interrupted', blocking: markServer._standupIsBlockingWaitingReason('interrupted') });
  wsOutbound.recordSessionDiagnostic(session.id, 'restore-interrupted-turn', {
    source,
    reason: session._restoreInterruption.reason || '',
    lastEventKind: session._restoreInterruption.lastEventKind || '',
    lastEventTimestamp: session._restoreInterruption.lastEventTimestamp || '',
    preview: session._restoreInterruption.preview || '',
  });
  try {
    S.telemetry.track('session_restore_interrupted_turn', {
      session_id: String(session.id || '').slice(0, 8),
      reason: session._restoreInterruption.reason || '',
      provider: session._providerId || _providerIdFromCmd(session.cmd || '') || '',
    });
  } catch {}
  return true;
}

function _clearRestoreInterruption(session, now = Date.now(), source = 'input') {
  if (!_isRestoreInterruptedSession(session)) return false;
  session._restoreInterruptionClearedAt = now;
  session._restoreInterruptionClearedBy = String(source || 'input');
  if (session._waitingForInputReason === 'interrupted') {
    S._recordWaitCleared(session, `restore-interrupted-cleared:${source}`);
    session._waitingForInput = false; session._waitingForInputReason = ''; session._waitingForInputMessage = ''; session._waitingForInputAt = 0;
  }
  wsOutbound.recordSessionDiagnostic(session.id, 'restore-interrupted-turn-cleared', { source });
  return true;
}

// Self-scheduled /loop: a Claude session running an autonomous loop schedules its own
// next turn via the harness ScheduleWakeup tool (captured by SessionStream). While that
// wake is pending, a finished-turn idle composer is NOT "needs you" — the agent will
// resume itself. The signal is structurally Claude-only (only Claude writes ScheduleWakeup
// to its JSONL), so no extra provider gate is needed.
function _sessionScheduledWake(session) {
  if (!session || !S._sessionStream || typeof S._sessionStream.getScheduledWake !== 'function') return null;
  for (const id of [session.id, session._claudeSessionId].filter(Boolean)) {
    const sw = S._sessionStream.getScheduledWake(id);
    if (sw) return sw;
  }
  return null;
}

function _sessionHasPendingScheduledWake(session, now = Date.now()) {
  const sw = _sessionScheduledWake(session);
  if (!sw) return false;
  const humanAt = markServer._serverObservedTimeMs(session._lastUserPromptInputAt, now, session, '_lastUserPromptInputAt', 'scheduled-wake');
  return S._hasPendingScheduledWake(sw, { now, lastUserPromptInputAt: humanAt });
}

function _isServerWaitingForInput(sessionId, session, now = Date.now()) {
  if (_isRestoreInterruptedSession(session)) {
    // Age out a stale interruption the user never acted on: after RESTORE_INTERRUPTION_STALE_MS
    // the session demotes to idle (mirrors the non-blocking staleness clear below) instead of
    // latching "Needs You" forever. `since` is the interruption's observed time (falling back to
    // when it was first marked); acting on the session clears it via _clearRestoreInterruption.
    const info = session._restoreInterruption || {};
    const since = Number(info.observedAt) || Number(session._restoreInterruptionMarkedAt) || 0;
    if (since && (now - since) > S.RESTORE_INTERRUPTION_STALE_MS) {
      _clearRestoreInterruption(session, now, 'stale');
      // fall through — no longer interrupted-waiting; evaluate the normal waiting state below.
    } else {
      _markRestoreInterruptionWaiting(session, now, 'waiting-projection');
      return true;
    }
  }
  const st = S.idleNotifyState.get(sessionId);
  const waiting = !!(session?._waitingForInput || st?.notified);
  if (!waiting) return false;

  const reason = String(session?._waitingForInputReason || st?.reason || '').toLowerCase();
  if (markServer._standupIsBlockingWaitingReason(reason)) return true;
  if (markServer._standupHasRecentNonResolvingInput(session)) return true;

  // Looping session: the only blocker here is the non-blocking finished-turn idle-notify
  // (a real approval/choice already returned true above). A pending self-scheduled wake
  // means the agent will resume itself — not waiting on the user.
  if (_sessionHasPendingScheduledWake(session, now)) return false;

  const waitingAt = markServer._serverObservedTimeMs(
    session?._waitingForInputAt || st?.notifiedAt,
    now,
    session,
    'waitingForInputAt',
    'waiting-state'
  );
  if (waitingAt && (now - waitingAt) > S.NON_BLOCKING_WAITING_INPUT_STALE_MS) {
    _clearServerWaitingForInput(sessionId, session, st);
    return false;
  }
  return true;
}

function _inputMayResolveWaiting(data, session) {
  const s = String(data || '');
  if (!s) return false;
  if (s.includes('\r') || s.includes('\n')) return true;
  if (s.includes('\x03') || s.includes('\x04')) return true; // Ctrl-C / Ctrl-D
  const reason = session?._waitingForInputReason || '';
  if (reason === 'plan') {
    // ExitPlanMode card: a single option key (1/2/3) or Esc resolves it; Enter
    // is already handled above.
    return /^[\s]*[123][\s]*$/.test(s);
  }
  if (reason === 'approval' || reason === 'choice') {
    return /^[\s]*[12yYnN\u001b][\s]*$/.test(s);
  }
  return false;
}

function _attentionMarkerMs(value, now = Date.now(), session = null, field = 'attention') {
  return markServer._serverObservedTimeMs(value, now, session, field, 'attention-dismissal') || 0;
}

function _sessionAttentionMarkers(session, now = Date.now()) {
  const meta = session?.meta || {};
  const dismissedAt = _attentionMarkerMs(
    session?._attentionDismissedAt ?? session?.attentionDismissedAt ?? session?.attention_dismissed_at ?? meta.attentionDismissedAt ?? meta.attention_dismissed_at,
    now,
    session,
    'attentionDismissedAt'
  );
  const dismissedInputAt = _attentionMarkerMs(
    session?._attentionDismissedInputAt ?? session?.attentionDismissedInputAt ?? session?.attention_dismissed_input_at ?? meta.attentionDismissedInputAt ?? meta.attention_dismissed_input_at,
    now,
    session,
    'attentionDismissedInputAt'
  );
  const lastInputAt = _attentionMarkerMs(
    session?._lastUserPromptInputAt ?? session?.lastUserPromptInputAt ?? session?.last_user_prompt_input_at ?? meta.lastUserPromptInputAt ?? meta.last_user_prompt_input_at,
    now,
    session,
    'lastUserPromptInputAt'
  );
  return {
    dismissedAt,
    dismissedInputAt,
    lastInputAt,
    active: dismissedAt > 0 && (!lastInputAt || lastInputAt <= dismissedInputAt),
  };
}

function _setSessionAttentionFields(session, fields = {}) {
  if (!session) return;
  if ('dismissedAt' in fields) session._attentionDismissedAt = Math.max(0, Number(fields.dismissedAt) || 0);
  if ('dismissedInputAt' in fields) session._attentionDismissedInputAt = Math.max(0, Number(fields.dismissedInputAt) || 0);
  if ('lastInputAt' in fields) session._lastUserPromptInputAt = Math.max(0, Number(fields.lastInputAt) || 0);
  const markers = _sessionAttentionMarkers(session);
  session._attentionDismissedActive = markers.active;
}

function _markSessionUserPromptInput(session, timestamp = Date.now(), source = '') {
  if (!session?.id) return 0;
  const ms = Math.max(0, Number(timestamp || Date.now()) || 0);
  if (!ms) return 0;
  session._lastUserPromptInputAt = ms;
  const markers = _sessionAttentionMarkers(session, ms);
  if (markers.dismissedAt && ms > markers.dismissedInputAt) {
    session._attentionDismissedActive = false;
  }
  try { S.dbModule.markStartupTaskUserPromptInput?.(session.id, ms); } catch (e) {
    console.error('[attention-dismiss] mark user prompt input error:', e.message);
  }
  wsOutbound.recordSessionDiagnostic(session.id, 'attention-dismiss-reset-marker', { source: source || 'input', timestamp: ms });
  return ms;
}

function _skipTerminalEscapeSequence(raw, index) {
  if (raw[index] !== '\x1b') return index;
  const seq = raw.slice(index).match(/^\x1b(?:\[[0-9;?]*[~A-Za-z]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[()][A-Z0-9]|[=>][0-9]*[A-Za-z]?|\s.)/);
  return seq ? index + seq[0].length : index + 1;
}

function _terminalInputEchoTextFromInput(data) {
  const raw = String(data || '');
  let out = '';
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === '\x1b') {
      i = _skipTerminalEscapeSequence(raw, i) - 1;
      continue;
    }
    if (ch === '\r' || ch === '\n' || ch === '\x03' || ch === '\x04') break;
    if (ch === '\x7f' || ch === '\b') {
      out = out.slice(0, -1);
      continue;
    }
    if (ch === '\x15') {
      out = '';
      continue;
    }
    if (ch === '\x17') {
      out = out.replace(/\s*\S+\s*$/, '');
      continue;
    }
    if (ch >= ' ') out += ch;
  }
  return out;
}

function _terminalEchoComparableText(data) {
  return String(data || '')
    .replace(/\x1b\[[0-9;?]*[~A-Za-z]/g, '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b[()][A-Z0-9]/g, '')
    .replace(/\x1b[=>][0-9]*[A-Za-z]?/g, '')
    .replace(/\x1b\s./g, '')
    .replace(/\u00a0/g, ' ')
    .replace(/[\x00-\x1f\x7f]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function _markTerminalNonResolvingInputEcho(session, data, now = Date.now()) {
  if (!session) return;
  const typed = _terminalInputEchoTextFromInput(data);
  if (typed) {
    const next = String(session._terminalPendingEchoText || '') + typed;
    session._terminalPendingEchoText = next.slice(-TERMINAL_INPUT_ECHO_MAX_CHARS);
  }
  session._terminalInputEchoSuppressUntil = now + TERMINAL_INPUT_ECHO_ACTIVITY_SUPPRESS_MS;
}

function _clearTerminalInputEchoSuppression(session) {
  if (!session) return;
  session._terminalInputEchoSuppressUntil = 0;
  session._terminalPendingEchoText = '';
}

function _isPtyUserInputEchoActivitySuppressed(session, data, opts = {}, now = Date.now()) {
  if (!session || !session._terminalInputEchoSuppressUntil || now >= session._terminalInputEchoSuppressUntil) return false;
  if (opts.busyStatusChunk) return false;
  if (opts.statusOnlyChunk) return true;

  const clean = _terminalEchoComparableText(data);
  if (!clean) return true;
  const pending = _terminalEchoComparableText(session._terminalPendingEchoText || '');
  if (!pending) return false;
  if (clean === pending || pending.endsWith(clean) || clean.endsWith(pending)) return true;
  return clean.length <= pending.length + 32 && clean.includes(pending);
}
exports.generateSessionSummaryWithMemdaProvider = generateSessionSummaryWithMemdaProvider;
exports.getShellRcSource = getShellRcSource;
exports.readUserShellEnv = readUserShellEnv;
exports._providerIdFromCmd = _providerIdFromCmd;
exports._samplePtyDetectionData = _samplePtyDetectionData;
exports._isActivePtyChunk = _isActivePtyChunk;
exports._isStatusOnlyPtyChunk = _isStatusOnlyPtyChunk;
exports._isRenderedFramePtyChunk = _isRenderedFramePtyChunk;
exports._dispatchResumePromptBeforeRenderedFrame = _dispatchResumePromptBeforeRenderedFrame;
exports._providerRestoreRequiresRenderedFrame = _providerRestoreRequiresRenderedFrame;
exports._completeRestoreFromRuntimeActivity = _completeRestoreFromRuntimeActivity;
exports._completeRestoreFromProviderFrame = _completeRestoreFromProviderFrame;
exports._isBusyStatusPtyChunk = _isBusyStatusPtyChunk;
exports._hasBufferedBusyStatusPtyEvidence = _hasBufferedBusyStatusPtyEvidence;
exports._markProviderBusyStatusEvidence = _markProviderBusyStatusEvidence;
exports._detectCodexBackgroundTerminalCount = _detectCodexBackgroundTerminalCount;
exports._markCodexBackgroundTerminalEvidence = _markCodexBackgroundTerminalEvidence;
exports._markCodexSpinnerEvidence = _markCodexSpinnerEvidence;
exports._markCtmUiRefreshActivitySuppression = _markCtmUiRefreshActivitySuppression;
exports._suppressCtmUiRefreshActivity = _suppressCtmUiRefreshActivity;
exports._turnSettleSnapshotScheduleEligible = _turnSettleSnapshotScheduleEligible;
exports._turnSettleOutputQuietDelayMs = _turnSettleOutputQuietDelayMs;
exports._scheduleTurnSettleCleanSnapshotAfterOutputQuiet = _scheduleTurnSettleCleanSnapshotAfterOutputQuiet;
exports._fingerprintRefreshEligible = _fingerprintRefreshEligible;
exports._scheduleFingerprintRefreshAfterOutputQuiet = _scheduleFingerprintRefreshAfterOutputQuiet;
exports._refreshSessionFingerprint = _refreshSessionFingerprint;
exports._clearServerWaitingForInput = _clearServerWaitingForInput;
exports._isRestoreInterruptedSession = _isRestoreInterruptedSession;
exports._restoreInterruptionWaitingMessage = _restoreInterruptionWaitingMessage;
exports._markRestoreInterruptionWaiting = _markRestoreInterruptionWaiting;
exports._clearRestoreInterruption = _clearRestoreInterruption;
exports._sessionScheduledWake = _sessionScheduledWake;
exports._sessionHasPendingScheduledWake = _sessionHasPendingScheduledWake;
exports._isServerWaitingForInput = _isServerWaitingForInput;
exports._inputMayResolveWaiting = _inputMayResolveWaiting;
exports._attentionMarkerMs = _attentionMarkerMs;
exports._sessionAttentionMarkers = _sessionAttentionMarkers;
exports._setSessionAttentionFields = _setSessionAttentionFields;
exports._markSessionUserPromptInput = _markSessionUserPromptInput;
exports._skipTerminalEscapeSequence = _skipTerminalEscapeSequence;
exports._terminalInputEchoTextFromInput = _terminalInputEchoTextFromInput;
exports._terminalEchoComparableText = _terminalEchoComparableText;
exports._markTerminalNonResolvingInputEcho = _markTerminalNonResolvingInputEcho;
exports._clearTerminalInputEchoSuppression = _clearTerminalInputEchoSuppression;
exports._isPtyUserInputEchoActivitySuppressed = _isPtyUserInputEchoActivitySuppressed;
