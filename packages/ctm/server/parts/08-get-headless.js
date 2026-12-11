const S = require('../state');
const wsOutbound = require('./01-ws-outbound');
const runCtm = require('./06-run-ctm');
const checkpointWal = require('./10-checkpoint-wal');
const scheduleRecent = require('./17-schedule-recent');
const loadCursor = require('./22-load-cursor');
const broadcastAnalysis = require('./25-broadcast-analysis');
const stateSync = require('./27-state-sync');
const resolveMemda = require('./31-resolve-memda');
const cachedSnapshot = require('./35-cached-snapshot');
const executeGeometry = require('./37-execute-geometry');
const heartbeatToken = require('./46-heartbeat-token');
const { win32PtyCommandLine } = require('@memda/shared/platform/shell.js'); // The pty-side seam (see _spawnSessionPty)
const CODEX_TERMINAL_TEXT_TIMEOUT_MS = 1200;
const HEADLESS_FP_MEMO_CAP = 4;


// Object identity is the ONLY proof that a session id still belongs to the
// run whose exit scheduled a teardown. Every path that recreates a session under the same id (worker
// resume, auto-restart, restore/adopt) installs a NEW object; a deferred or late teardown that
// captured the PREDECESSOR must then act on nothing -- the successor own the id and its state. Read
// the map the same way this module's own `_destroySession` body already does (`S.sessions`), never a
// captured-at-configure copy, so a test that swaps `S.sessions` is honoured.
function _sessionStillNamedBy(sessionId, session) {
  return !!session && S.sessions.get(sessionId) === session;
}

async function _destroySession(
  sessionId,
  reason = 'session-deleted',
  { deleteSession = true, retireRuntime = deleteSession, expectSession = null } = {},
) {
  // The four exit-path teardowns capture the session object they were scheduled
  // for and hand it in as `expectSession`. When the id no longer names that object, a same-id
  // successor owns the id now: this call is a NO-OP that records a `destroy-superseded` diagnostic
  // and touches NOTHING -- no prepare-retry timer, no in-flight image-write proofs, no agent-silence
  // episode, no host/worker destroy, no per-id map. Callers that pass no `expectSession` (in
  // particular the resume's own destroy) keep today's behaviour exactly.
  if (expectSession && S.sessions.get(sessionId) !== expectSession) {
    wsOutbound.recordSessionDiagnostic(sessionId, 'destroy-superseded', { reason });
    return false;
  }
  // Every close goes through here -- clear any armed prepare-retry timer.
  { const p = S.sessions.get(sessionId); if (p?._prepareRetryTimer) { clearTimeout(p._prepareRetryTimer); p._prepareRetryTimer = null; } }
  // A destroyed session can never prove a write again — drop its in-flight image
  // write correlations (a same-id session recreated later must not inherit them).
  if (S._imageWriteProofs) S._imageWriteProofs.releaseSession(sessionId); if (typeof wsOutbound._agentSilence === 'function') wsOutbound._agentSilence().dispose(sessionId); // A closed session's silence episode ends with it
  try {
    if (_sessionHostOwnsLivePty(sessionId)) {
      // A pooled destroy is asynchronous. Starting the same logical ID before host-closed lets
      // the pool observe the old entry and discard the replacement start. Await route ownership
      // release so teardown + recreate is one ordered transaction, never a timing delay.
      await S.sessionHostManager.destroySession(sessionId, { timeoutMs: 5_000 });
    } else {
      S.headlessWorker.postMessage({ type: 'destroy', sessionId });
    }
  } catch (error) {
    wsOutbound._reportWorkerIpc('destroy', error, String(sessionId || ''));
    throw error;
  }
  // The worker's viewer set for this id is gone with its mirror.
  stateSync._forgetViewingKey(sessionId);
  // The mirror this cache memoizes against is gone -- drop the stale bucket rather
  // than let a same-id session recreated later (deferred-restore placeholder, id reuse) inherit
  // stale fp entries under a version number that no longer means anything for the new mirror.
  S._headlessFpMemo.delete(sessionId);
  // Clear per-session tail state so a same-id session
  // recreated later cannot inherit output from the process that no longer exists.
  S._terminalTailState.delete(sessionId);
  S._terminalTailSubscribers.delete(sessionId);
  // The styled-viewport
  // opt-in (server/parts/28-terminal-tail.js#_terminalTailScreenOptIns) is the THIRD per-session tail
  // map and had no teardown path — a closed session's socket set stayed retained. It is created lazily,
  // so clear it only once it exists.
  if (S._terminalTailScreenSockets) S._terminalTailScreenSockets.delete(sessionId);
  // Same unbounded-retainer pattern — the approval
  // breaker keeps a row per (sessionId, promptId) and had no teardown path.
  S.approvalAgent.clearSessionDedup(sessionId);
  S.approvalAgent.forgetApprovalBreakerSession(sessionId);
  // The mirror this session's mouse-mode belief was read from is gone, so a same-id session
  // recreated later must be a FIRST observation again (that is the adopted/late-join signal).
  S._mouseModeFlips.forget(sessionId);
  // A session that ended leaves its usage-limit episode — a dead session's
  // membership must not keep filtering lane placement. Guarded: the service is absent in some tests and
  // this must never throw out of teardown.
  try {
    S.usageLimitService?.onSessionEnd?.(sessionId);
  } catch (error) {
    // REPORT: a teardown hook must never fail the teardown it rides.
    S.errorSink?.report?.('usage-limit:session-end', error, { sessionId });
  }
  if (deleteSession && retireRuntime) {
    try {
      await S.sessionRuntime.retireSession(sessionId);
    } catch (error) {
      wsOutbound.recordSessionDiagnostic(sessionId, 'terminal-attachment-authority-rejected', {
        violation: 'retire-failed',
        kind: 'session-retire',
      });
    }
  }
  // A deleted session's catch-up episode (if any) must not outlive it.
  if (deleteSession) resolveMemda._resetMemdaHistoryCatchUpEpisode(sessionId);
  // The PTY onExit handler
  // already executes an armed geometry-revoke grace so it never outlives the
  // process it guarded -- but a session can be destroyed without ever reaching onExit (e.g. a
  // pooled/hosted destroy, or a session with no live PTY at all), leaving the grace timer to fire
  // later against an id that `sessions` no longer has. Execute it here too, before the delete;
  // idempotent (a no-op if nothing is armed for this id, and the onExit call becomes a no-op
  // once this one has already run).
  if (deleteSession) executeGeometry._executeGeometryRevokeGraceForSession(sessionId);
  // A worker session torn down by any path OTHER
  // than the retirement timer itself (user close, restart teardown, a forced destroy
  // elsewhere) must not leave that timer armed for up to 4h -- it would later stamp
  // hidden_at (and call this SAME function again) on a row whose session was never
  // actually retired. Guarded on `reason !== 'worker-retired'` so the retirement path's
  // own call into here (from _hideWorker) never cancels the very timer that is firing it.
  if (deleteSession && reason !== 'worker-retired') {
    const worker = S.sessions.get(sessionId);
    if (worker && worker.agentRole === 'worker') S.delegateWorker.cancelRetirement(sessionId);
  }
  if (deleteSession) S._statusBindings.cancelWaitEvaluations(S.sessions.get(sessionId)); // no evaluation of a deleted session outlives it
  return deleteSession ? S.sessions.delete(sessionId) : false;
}

function _useSessionHostProcessForPty() {
  return S.serverConfig.CTM_SESSION_HOST_PROCESS !== '0';
}

function _sessionHostOwnsLiveHeadless(sessionId) {
  return _useSessionHostProcessForPty() && S.sessionHostManager.hasLiveHeadless(sessionId); // PTY + mirror liveness, not route ownership
}
function _sessionHostOwnsLivePty(sessionId) {
  return _useSessionHostProcessForPty() && S.sessionHostManager.hasLiveHost(sessionId);
}

function _spawnSessionPty({ sessionId, cmd, args, cols, rows, cwd, env, launchEnvironment, initialHeadlessData, initialHeadlessSeedAligned, initialHeadlessForwardDriftSeamRow, outputEpoch, suppressPtyHeadlessUntilInput }) {
  S._ownerRecovery.assertAdmission(sessionId, { args }); S.assertTestAgentLaunchAllowed({ cmd, args, env: process.env });
  if (_useSessionHostProcessForPty()) {
    return S.sessionHostManager.createPty({
      sessionId,
      cmd,
      args,
      cols,
      rows,
      cwd,
      env, launchEnvironment,
      initialHeadlessData,
      initialHeadlessSeedAligned,
      initialHeadlessForwardDriftSeamRow,
      outputEpoch,
      suppressPtyHeadlessUntilInput,
    });
  }
  // A win32 `.cmd`/`.bat` agent shim arrives here as a `%ComSpec% /d /s /c "…"`
  // wrapper resolved by `packages/shared/platform/shell.js`. node-pty has no verbatim flag -- its `argsToCommandLine`
  // re-escapes every `"` inside an ARGUMENT ARRAY as `\"`, so a batch wrapper must be joined into ONE command
  // line first, exactly as the session-host spawn sites do. POSIX and a normal win32 argv pass through as-is.
  args = win32PtyCommandLine(cmd, args, { platform: process.platform });
  return S.pty.spawn(cmd, args, {
    name: 'xterm-256color',
    cols,
    rows,
    cwd,
    env,
  });
}

// Prepend ~/.memda/bin to a spawned session's PATH so Memda's generic `gws` account
// router (installed there) precedes the real gws CLI. Connected Google accounts then
// work in coding-agent sessions without the "auth_method: none" / re-login loop. No-op
// if the dir doesn't exist (non-Memda users unaffected).
function _prependMemdaBinToSessionPath(env) {
  try {
    const memdaBin = require('path').join(require('os').homedir(), '.memda', 'bin');
    if (!require('fs').existsSync(memdaBin)) return;
    const cur = env.PATH || '';
    if (cur.split(':')[0] !== memdaBin) env.PATH = memdaBin + (cur ? ':' + cur : '');
  } catch {}
}

function _executionLocalityEnv() {
  const kind = String(process.env.CTM_EXECUTION_HOST_KIND || process.env.CTM_EXECUTION_KIND || '').trim().toLowerCase();
  const mode = String(process.env.CTM_DEPLOYMENT_MODE || process.env.CTM_HOSTING_MODE || '').trim().toLowerCase();
  const remote = process.env.CTM_REMOTE === '1' || kind === 'hosted' || kind === 'tunnel' || mode === 'hosted' || mode === 'tunnel';
  const hostKind = kind || (remote ? 'hosted' : 'local');
  const out = {
    CTM_REMOTE: remote ? '1' : '0',
    CTM_EXECUTION_HOST_KIND: hostKind,
    CTM_EXECUTION_HOST_MODE: mode || (remote ? 'hosted' : 'local'),
  };
  const instanceId = String(S.serverConfig.CTM_INSTANCE_ID || S.serverConfig.CTM_INSTANCE_TAG || '').trim();
  if (instanceId) {
    out.CTM_PRIMARY_INSTANCE_ID = instanceId;
    out.CTM_EXECUTION_HOST = instanceId;
  }
  const hostLabel = String(process.env.CTM_EXECUTION_HOST_DISPLAY_NAME || process.env.CTM_SERVER_HOST_LABEL || process.env.CTM_HOST_LABEL || S.HOSTNAME || '').trim();
  if (hostLabel) out.CTM_EXECUTION_HOST_LABEL = hostLabel;
  return out;
}

// Now SUPERSEDED (the null
// contract below is unchanged, only the panel that used to be the caller is gone): timeout and the
// postMessage-failure path resolve `null`, not `''` — an unread terminal is not the same
// measurement as a terminal we genuinely read as empty. `null` here means WE COULD NOT SEE;
// a real (possibly empty) worker response still resolves `String(resp.text || '')`. Callers
// that only care whether there is text can keep using falsy checks (`null` is falsy too);
// callers that must distinguish "unmeasured" from "measured and absent" must check `=== null`.
function _getHeadlessText(sessionId, timeoutMs = CODEX_TERMINAL_TEXT_TIMEOUT_MS) {
  return new Promise((resolve) => {
    const requestId = `codex-final-text-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const timer = setTimeout(() => {
      S.headlessWorker.off('message', onText);
      resolve(null);
    }, timeoutMs);
    const onText = (resp) => {
      if (resp.type !== 'text' || resp.requestId !== requestId) return;
      clearTimeout(timer);
      S.headlessWorker.off('message', onText);
      resolve(String(resp.text || ''));
    };
    S.headlessWorker.on('message', onText);
    try {
      S.headlessWorker.postMessage({ type: 'getText', sessionId, requestId });
    } catch {
      clearTimeout(timer);
      S.headlessWorker.off('message', onText);
      resolve(null);
    }
  });
}

// Same read as _getHeadlessText — posts the SAME `getText` worker message, so the scan
// window (viewport + 80 scrollback rows, per lib/headless-term-service.js) is unchanged — but
// reports WHETHER THE READ SUCCEEDED separately from the text, the way _getHeadlessViewportRead
// already does for its own (narrower, viewport-only) surface. _getHeadlessText's own ok:false
// collapsed to '' is what let a 700ms worker hiccup at the choice-select site read as "there is no
// menu" (choice_prompt_not_found) instead of "we could not see" (choice_read_unavailable). Do NOT
// switch callers to _getHeadlessViewportRead — swapping the surface would NARROW the window a menu
// is searched in and make the false-negative worse, not better. Returns { ok, text, reason }.
function _getHeadlessTextRead(sessionId, timeoutMs = CODEX_TERMINAL_TEXT_TIMEOUT_MS) {
  return new Promise((resolve) => {
    const requestId = `codex-final-text-read-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const timer = setTimeout(() => {
      S.headlessWorker.off('message', onText);
      resolve({ ok: false, text: '', reason: 'timeout' });
    }, timeoutMs);
    const onText = (resp) => {
      if (resp.type !== 'text' || resp.requestId !== requestId) return;
      clearTimeout(timer);
      S.headlessWorker.off('message', onText);
      resolve({ ok: true, text: String(resp.text || ''), reason: '' });
    };
    S.headlessWorker.on('message', onText);
    try {
      S.headlessWorker.postMessage({ type: 'getText', sessionId, requestId });
    } catch {
      clearTimeout(timer);
      S.headlessWorker.off('message', onText);
      resolve({ ok: false, text: '', reason: 'post-failed' });
    }
  });
}

// Read the headless mirror's viewport, reporting WHETHER THE READ SUCCEEDED separately from the
// text it returned. `_getHeadlessViewportText` collapses every failure — worker timeout, post
// failure, missing mirror, 0x0 mirror — into '', which is indistinguishable from a genuinely blank
// screen. The resume lifecycle used to treat that '' as positive evidence that the provider never
// painted a composer and killed the resume with "stopped before reaching an interactive composer",
// even while the provider was alive and streaming (a production incident: mirrorRows=0 for
// a stretch under host overload while inFlightSeq climbed). Anything that turns absence-of-evidence
// into a failure verdict must use this and branch on `ok`.
// Returns { ok, text, reason } — ok:false means WE COULD NOT SEE, not "nothing was there".
function _getHeadlessViewportRead(sessionId, timeoutMs = 500) {
  return new Promise((resolve) => {
    const requestId = `viewport-text-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const timer = setTimeout(() => {
      S.headlessWorker.off('message', onText);
      resolve({ ok: false, text: '', reason: 'timeout' });
    }, timeoutMs);
    const onText = (resp) => {
      if (resp.type !== 'viewport-text' || resp.requestId !== requestId) return;
      clearTimeout(timer);
      S.headlessWorker.off('message', onText);
      if (resp.missing) return resolve({ ok: false, text: '', reason: 'no-mirror' });
      // A 0-row/0-col mirror cannot render a composer, so reading it is not evidence.
      if (!(Number(resp.rows) > 0) || !(Number(resp.cols) > 0)) {
        return resolve({ ok: false, text: '', reason: 'zero-dim-mirror' });
      }
      resolve({
        ok: true,
        writesPending: resp.writesPending === true,
        text: String(resp.text || ''),
        readinessText: Object.prototype.hasOwnProperty.call(resp, 'readinessText')
          ? String(resp.readinessText || '')
          : String(resp.text || ''),
        reason: '',
        seedProvenance: String(resp.seedProvenance || 'unknown'),
        liveBytesSinceSeed: Math.max(0, Number(resp.liveBytesSinceSeed) || 0),
        echoedThroughInputSeq: Math.max(0, Number(resp.echoedThroughInputSeq) || 0),
        fp: String(resp.fp || ''),
        gridLines: Array.isArray(resp.gridLines)
          ? resp.gridLines.map((line) => String(line || ''))
          : String(resp.text || '').split('\n'),
        rows: Number(resp.rows) || 0,
        cols: Number(resp.cols) || 0,
      });
    };
    S.headlessWorker.on('message', onText);
    try {
      S.headlessWorker.postMessage({ type: 'getViewportText', sessionId, requestId, queueWaitTimeoutMs: S.deriveInnerBudget(timeoutMs) }); // canonical inner-budget derivation (was hand-derived), strictly inside timeoutMs
    } catch {
      clearTimeout(timer);
      S.headlessWorker.off('message', onText);
      resolve({ ok: false, text: '', reason: 'post-failed' });
    }
  });
}

function _mirrorGridLinesForCompose(session, resp) {
  const gridLines = Array.isArray(resp?.gridLines)
    ? resp.gridLines.map((line) => String(line || ''))
    : null;
  if (!session || !gridLines?.length) return { gridLines: null, stable: false, fp: '' };
  const fp = String(resp?.fp || '');
  // serialize samples before and after building the payload. Stability belongs to this compose,
  // not to whether a previous, unrelated compose happened to observe the same fingerprint.
  const stable = !!fp && resp?.gridStable === true;
  session._lastHistoryComposeGridFp = fp;
  return { gridLines, stable, fp };
}

// Back-compat string form for callers that only render/scan the viewport and have no verdict to
// make. Do NOT use this to decide that a provider failed — use _getHeadlessViewportRead.
function _getHeadlessViewportText(sessionId, timeoutMs = 500) {
  return _getHeadlessViewportRead(sessionId, timeoutMs).then((r) => r.text);
}

// A PTY/mirror resize changes the
// grid key every fingerprint is memoized under, but the memo's own version scheme
// (`_lastRawPtyOutputAt`) never changes on a resize, so a cached fp for the OLD grid key
// would otherwise still look fresh if anything ever re-read it under that key. Drop the whole
// per-session bucket -- same as `_destroySession`'s cleanup -- so nothing downstream can hand
// back dims the mirror no longer has.
function _invalidateHeadlessFingerprintMemo(sessionId) {
  S._headlessFpMemo.delete(sessionId);
}

function _getHeadlessFingerprint(sessionId, cols, rows, timeoutMs = 2500) {
  if (!S.CTM_FP_MEMO_ENABLED) return _getHeadlessFingerprintUncached(sessionId, cols, rows, timeoutMs);
  const version = Number(S.sessions.get(sessionId)?._lastRawPtyOutputAt || 0);
  const gridKey = `${Number(cols) || 0}x${Number(rows) || 0}`;
  const perSession = S._headlessFpMemo.get(sessionId);
  const cached = perSession?.get(gridKey);
  if (cached && cached.version === version) return Promise.resolve(cached.result);
  return _getHeadlessFingerprintUncached(sessionId, cols, rows, timeoutMs).then((result) => {
    if (!result) return result; // don't memoize a failed/timed-out sample
    let bucket = S._headlessFpMemo.get(sessionId);
    if (!bucket) {
      bucket = new Map();
      S._headlessFpMemo.set(sessionId, bucket);
    }
    bucket.delete(gridKey); // re-insert at the end so the LRU-ish cap evicts the true oldest
    bucket.set(gridKey, { version, result });
    if (bucket.size > HEADLESS_FP_MEMO_CAP) {
      const oldestKey = bucket.keys().next().value;
      bucket.delete(oldestKey);
    }
    return result;
  });
}

function _getHeadlessFingerprintUncached(sessionId, cols, rows, timeoutMs = 2500) {
  return new Promise((resolve) => {
    const requestId = `fingerprint-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const timer = setTimeout(() => {
      S.headlessWorker.off('message', onFp);
      resolve(null);
    }, timeoutMs);
    const onFp = (resp) => {
      if (resp.type !== 'fingerprinted' || resp.requestId !== requestId) return;
      clearTimeout(timer);
      S.headlessWorker.off('message', onFp);
      if (resp.missing) { resolve(null); return; }
      resolve({ fp: String(resp.fp || ''), cols: resp.cols, rows: resp.rows, scrollbackLen: resp.scrollbackLen });
    };
    S.headlessWorker.on('message', onFp);
    try {
      S.headlessWorker.postMessage({ type: 'fingerprint', sessionId, requestId, cols, rows });
    } catch {
      clearTimeout(timer);
      S.headlessWorker.off('message', onFp);
      resolve(null);
    }
  });
}

function _recheckHeadlessApprovalPrompt(sessionId, timeoutMs = 700) {
  return new Promise((resolve) => {
    const requestId = `idle-approval-recheck-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const timer = setTimeout(() => {
      S.headlessWorker.off('message', onResult);
      resolve({ hasApproval: false, timedOut: true, rawDetected: false, gateReason: 'timeout' });
    }, timeoutMs);
    const onResult = (resp) => {
      if (resp.type !== 'feed-result' || resp.sessionId !== sessionId || resp.requestId !== requestId) return;
      clearTimeout(timer);
      S.headlessWorker.off('message', onResult);
      resolve({
        hasApproval: !!resp.hasApproval,
        rawDetected: !!resp.rawDetected,
        gateReason: resp.gateReason || null,
        providerId: resp.providerId || null,
      });
    };
    S.headlessWorker.on('message', onResult);
    try {
      S.headlessWorker.postMessage({ type: 'recheck', sessionId, requestId });
    } catch {
      clearTimeout(timer);
      S.headlessWorker.off('message', onResult);
      resolve({ hasApproval: false, error: 'postMessage failed' });
    }
  });
}

// The styled VIEWPORT read behind the 'getScreen' worker op,
// modelled on `_getHeadlessRows` above -- same requestId round-trip and same `null` on timeout or a
// failed postMessage, so a caller can tell "no screen" from "a screen that happens to be empty".
function _getHeadlessScreen(sessionId, timeoutMs = 1000) {
  return new Promise((resolve) => {
    const requestId = `headless-screen-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const timer = setTimeout(() => {
      S.headlessWorker.off('message', onScreen);
      resolve(null);
    }, timeoutMs);
    const onScreen = (resp) => {
      if (resp.type !== 'screen' || resp.requestId !== requestId) return;
      clearTimeout(timer);
      S.headlessWorker.off('message', onScreen);
      resolve(resp.screen && typeof resp.screen === 'object' ? resp.screen : null);
    };
    S.headlessWorker.on('message', onScreen);
    try {
      S.headlessWorker.postMessage({ type: 'getScreen', sessionId, requestId });
    } catch {
      clearTimeout(timer);
      S.headlessWorker.off('message', onScreen);
      resolve(null);
    }
  });
}

function _getHeadlessRows(sessionId, timeoutMs = CODEX_TERMINAL_TEXT_TIMEOUT_MS) {
  return new Promise((resolve) => {
    const requestId = `codex-visible-rows-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const timer = setTimeout(() => {
      S.headlessWorker.off('message', onRows);
      resolve(null);
    }, timeoutMs);
    const onRows = (resp) => {
      if (resp.type !== 'rows' || resp.requestId !== requestId) return;
      clearTimeout(timer);
      S.headlessWorker.off('message', onRows);
      resolve(Array.isArray(resp.rows) ? resp.rows : []);
    };
    S.headlessWorker.on('message', onRows);
    try {
      S.headlessWorker.postMessage({ type: 'getRows', sessionId, requestId });
    } catch {
      clearTimeout(timer);
      S.headlessWorker.off('message', onRows);
      resolve(null);
    }
  });
}

// Mirror-authoritative composer/ack probe. `known`
// mirrors the client's composerReadyForImage `composerKnown` signal but computed against the
// server's own headless mirror; `composerTokens`/`bufferTokens` are bounded
// [Image #N] scans the image-delivery-reconciler diffs against a delivery's baseline to decide
// ack — see lib/image-delivery-reconciler.js `composerTokenProbe`.
// Timeout MUST exceed the worker's own internal bounded write-queue wait
// (QUEUE_WAIT_TIMEOUT_MS = 2000ms in lib/headless-term-service.js `_awaitQueueBounded`) --
// the `composer-probe` op awaits that queue before reading the mirror, and right after a
// delivery write is exactly when the queue is busiest (the paste's own PTY echo is still
// draining into the mirror). A shorter client-side timeout here would spuriously report
// known:false/empty tokens for every probe taken in that window, which looks identical to
// "nothing happened yet" and stalls ack confirmation.
function _getHeadlessComposerProbe(sessionId, agentType, timeoutMs = 2500) {
  return new Promise((resolve) => {
    const requestId = `composer-probe-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const timer = setTimeout(() => {
      S.headlessWorker.off('message', onProbe);
      resolve({
        known: false, composerActive: false, composerTokens: [], bufferTokens: [],
        missing: false, timedOut: true, mutationSeq: 0, feedAgeMs: -1,
        dialog: { active: false, kind: '' },
      });
    }, timeoutMs);
    const onProbe = (resp) => {
      if (resp.type !== 'composer-probe-result' || resp.requestId !== requestId) return;
      clearTimeout(timer);
      S.headlessWorker.off('message', onProbe);
      resolve({
        known: !!resp.known,
        composerActive: !!resp.composerActive,
        composerTokens: Array.isArray(resp.composerTokens) ? resp.composerTokens : [],
        bufferTokens: Array.isArray(resp.bufferTokens) ? resp.bufferTokens : [],
        missing: resp.missing === true,
        timedOut: resp.timedOut === true,
        mutationSeq: Math.max(0, Number(resp.mutationSeq) || 0),
        feedAgeMs: Number.isFinite(Number(resp.feedAgeMs))
          ? Math.max(-1, Number(resp.feedAgeMs))
          : -1,
        dialog: resp.dialog && typeof resp.dialog === 'object'
          ? { active: resp.dialog.active === true, kind: String(resp.dialog.kind || '') }
          : { active: false, kind: '' },
        mirrorSeeding: resp.mirrorSeeding === true,
      });
    };
    S.headlessWorker.on('message', onProbe);
    try {
      S.headlessWorker.postMessage({ type: 'composer-probe', sessionId, requestId, agentType });
    } catch {
      clearTimeout(timer);
      S.headlessWorker.off('message', onProbe);
      resolve({
        known: false, composerActive: false, composerTokens: [], bufferTokens: [],
        missing: false, timedOut: true, mutationSeq: 0, feedAgeMs: -1,
        dialog: { active: false, kind: '' },
      });
    }
  });
}
function _focusConversationRecovery(sessionId) {
  const id = String(sessionId || '').trim();
  if (!id) return;
  const now = Date.now();
  S._conversationRecoveryFocus = { sessionId: id, expiresAt: now + 2 * 60_000 };
  // A failed/oversized boot seed can leave a canonical v2 row entry published
  // without its linked transcript cursor. In that state the O(1) oracle sees
  // rows but no file and incorrectly calls the page db_only/fresh. Repair the
  // one user-visible session off-thread, then immediately queue every source the
  // scoped seed discovered. This also covers old npx databases whose only
  // durable CTM↔agent link is transcript_files.ctm_session_id.
  const lastCursorSeedAt = Number(S._rowCursorFocusSeedAt.get(id) || 0);
  if (now - lastCursorSeedAt >= 30_000) {
    S._rowCursorFocusSeedAt.set(id, now);
    const knownRowCount = Math.max(0, Number(S.rowCursorRegistry.get(id)?.rowCount || 0));
    runCtm._seedScopedRowCursorRegistryOffMain([id], {
      timeoutMs: 5_000,
      priority: 'high',
      coalesceKey: `conversation-focus-row-cursor:${id}`,
    }).then(() => {
      const resolution = loadCursor._resolveCanonicalRowSources(id);
      const resolvedSources = Array.isArray(resolution?.sources) ? resolution.sources : [];
      const linkedSources = resolvedSources.filter((source) => (
        source?.isCanonical !== true && String(source?.id || '').trim() !== id
      ));
      const importSources = linkedSources.length > 0 ? linkedSources : resolvedSources;
      const sourceIds = [...new Set(importSources
        .map((source) => String(source?.id || '').trim())
        .filter(Boolean))].slice(0, 16);
      const freshness = loadCursor._sessionRowsFreshnessForSource(id, id, { knownRowCount });
      loadCursor._queueConversationCatchUpIfNeeded(
        id,
        freshness,
        'conversation-focus-source-seed',
        { sourceIds, priority: 'high' },
      );
    }).catch((error) => {
      S.errorSink.report('conversation:focus-row-cursor-seed', error, { sessionId: id });
    });
    if (S._rowCursorFocusSeedAt.size > 4096) {
      S._rowCursorFocusSeedAt.delete(S._rowCursorFocusSeedAt.keys().next().value);
    }
  }

}
function _currentConversationRecoveryFocusSessionId() {
  if (Date.now() >= Number(S._conversationRecoveryFocus.expiresAt || 0)) return '';
  return String(S._conversationRecoveryFocus.sessionId || '');
}

// Run a BEST-EFFORT owner op on the worker; if the worker is slow/wedged/degraded
// or otherwise fails, do NOT run the write synchronously on the main thread — a slow
// worker must never dump heavy DB work onto the event loop (that turned worker
// slowness into multi-second loop freezes and a fallback cascade). The ONE exception
// is a DISABLED worker (feature off by config): then the in-process owner queue IS
// the intended path and there is no worker to contend with, so we fall back normally.
// On a degraded/failed worker the disposition is the caller's choice via onDrop:
//   - onDrop provided  → caller handles it (e.g. buffer for retry on recovery)
//   - onDrop omitted    → rate-limited "dropped" log (true fire-and-forget)
function _runBestEffortWorkerOpOrDrop(op, payload, options, label, onDrop) {
  return runCtm._runCtmDbWorkerOp(op, payload, { ...(options || {}), bestEffort: true })
    .catch((err) => {
      if (typeof onDrop === 'function') { onDrop(err); return undefined; }
      S._logDroppedBestEffortOp(label, err);
      return undefined;
    });
}
function _getScrollbackStore() {
  if (!S._scrollbackStore) {
    // Files live under $CTM_DATA_DIR/scrollback (the store derives this). The data
    // dir is per-instance, so primary and /ctm-dev never share a scrollback dir.
    S._scrollbackStore = require('../../lib/scrollback-snapshot-store').createScrollbackSnapshotStore({
      // Resume-path readAsync's JSON.parse of a multi-MB snapshot, off-main
      // for files >=256KiB (the store's own default threshold). Falls back to the store's
      // in-process readFile+JSON.parse internally on pool-down/error/timeout.
      readRunner: (sessionId, filePath) => runCtm._runReadPoolOp('readScrollbackSnapshotRecord', { sessionId, filePath }, {
          requestClass: 'interactive',
          timeoutMs: 3000,
          telemetryReason: 'scrollback-snapshot-resume-read',
        }).then((result) => (result && result.record) || null),
    });
  }
  return S._scrollbackStore;
}

async function _drainCtmDbOwnerQueue(reason, timeoutMs = 5000) {
  const result = await S.dbModule.drainOwnerWrites({ timeoutMs });
  if (result?.timedOut) {
    console.warn(
      `[ctm-db-owner] ${reason || 'drain'} timed out; ` +
      `active=${result.active || 'none'} pending=${result.pending || 0}`
    );
  }
  return result;
}

async function _drainCtmDbWorkers(reason, timeoutMs = 5000) {
  const results = [];
  results.push(await _drainCtmDbOwnerQueue(reason, timeoutMs));
  if (S._ctmDbWorker) {
    try {
      results.push(await S._ctmDbWorker.drain({ timeoutMs }));
    } catch (err) {
      console.warn(`[ctm-db-worker] ${reason || 'drain'} failed: ${err.message}`);
      results.push({ ok: false, error: err.message });
    }
  }
  if (S._ctmDbMaintenanceWorker) {
    try {
      results.push(await S._ctmDbMaintenanceWorker.drain({ timeoutMs }));
    } catch (err) {
      console.warn(`[ctm-db-maintenance-worker] ${reason || 'drain'} failed: ${err.message}`);
      results.push({ ok: false, error: err.message });
    }
  }
  return results;
}

// Formerly streamed scrollback chunks to SQLite (the bottleneck). Now it only
// maintains a small in-memory plain-text tail per session — the live data the
// synchronous standup "needs attention" reader (_loadScrollbackTail) consumes. The
// full terminal buffer lives in the headless xterm and is persisted via snapshot
// files, not here. No DB, no worker, no lock — just a bounded string append.
function _appendScrollbackOnDbOwner(sessionId, chunks) {
  if (!sessionId) return;
  const session = S.sessions.get(sessionId);
  if (!session) return;
  const items = Array.isArray(chunks) ? chunks : [];
  if (items.length === 0) return;
  let tail = session._textTail || '';
  for (const c of items) tail += (c && c.data) || '';
  if (tail.length > S.TEXT_TAIL_MAX_BYTES) tail = tail.slice(-S.TEXT_TAIL_MAX_BYTES);
  session._textTail = tail;
}

function _clearScrollbackOnDbOwner(sessionId) {
  if (!sessionId) return Promise.resolve({ cleared: false });
  // Scrollback is no longer in the DB (scrollback_log dropped in schema v10) — only
  // the small in-memory text tail needs clearing here. We deliberately do NOT delete
  // the snapshot FILE: it is kept as long as the session exists (removed only on
  // session delete / orphan sweep) so a session that merely closed can repaint on
  // resume; a stale/wrong-identity snapshot self-heals (periodic overwrite while live,
  // restore-path identity guard otherwise).
  const session = S.sessions.get(sessionId);
  if (session) session._textTail = '';
  return Promise.resolve({ cleared: true });
}

// Promise-based serialize round-trip to the headless worker. Resolves with the
// `serialized` reply ({data,cols,rows,fp,scrollback}) or null on timeout/absent.
function _serializeSessionSnapshot(sessionId, scrollbackRows, timeoutMs = 5000) {
  return new Promise((resolve) => {
    const session = S.sessions.get(sessionId);
    if (!session) { resolve(null); return; }
    try { if (typeof session._flushHeadlessFeed === 'function') session._flushHeadlessFeed(); } catch {}
    // Codex rollout-backed history: persist composed history so a cold restore
    // serves clean settled history from the cache instead of the lossy blob.
    const useRolloutHistory = S.codexRolloutHistory._codexRolloutHistoryActive(session, sessionId);
    const reqId = `sbsnap-${String(sessionId).slice(0, 8)}-${++S._scrollbackSnapshotReqSeq}`;
    let done = false;
    let timer = null;
    const onMsg = (resp) => {
      if (!resp || resp.type !== 'serialized' || resp.requestId !== reqId) return;
      let out = resp && resp.data ? resp : null;
      // durable: true — this serialize feeds _snapshotSessionScrollbackToFile (the
      // cold-resume seed). Drop the interactive transcript pager from the persisted
      // frame so a cold restore never restores into a dead pager.
      if (out && useRolloutHistory) out = S.codexRolloutHistory._composeCodexRolloutResp(session, sessionId, out, { durable: true });
      finish(out);
    };
    const finish = (v) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      try { S.headlessWorker.off('message', onMsg); } catch {}
      resolve(v);
    };
    timer = setTimeout(() => finish(null), timeoutMs);
    if (timer && typeof timer.unref === 'function') timer.unref();
    S.headlessWorker.on('message', onMsg);
    try {
      S.headlessWorker.postMessage({ type: 'serialize', sessionId, requestId: reqId, scrollback: useRolloutHistory ? 0 : scrollbackRows });
    } catch { finish(null); }
  });
}

// Serialize one active session's headless xterm and write it to its snapshot file.
// Re-checks the session still exists AFTER the async serialize so a session that
// closed mid-serialize doesn't get an orphan file written back. Best-effort.
async function _snapshotSessionScrollbackToFile(sessionId, timeoutMs = 5000) {
  const session = S.sessions.get(sessionId);
  if (!session) return false;
  // A resume attempt's mirror contains provisional startup output layered on the durable seed.
  // Keep the seed file untouched until readiness; a failed attempt is discarded with its session
  // object, while a successful first frame clears these gates and resumes normal crash insurance.
  if (session._resumeLoading || session._resumeAttemptFailed
      || !S._resumeAttemptTracker.shouldPersistSnapshot(sessionId)) return false;
  // Don't persist a mirror that's still being re-hydrated from its saved scrollback. On restore the
  // mirror is re-fed in chunks (status 'queued' → 'hydrating' → 'ready'); a periodic/shutdown snapshot
  // firing mid-hydration serializes a PARTIAL frame and overwrites the good file — which then re-serves
  // torn on every later restore (the never-self-heals bug). The hydration's OWN completion serialize is
  // separate and flips status to 'ready'. A never-restored live session has no status and is always OK.
  if (!S.snapshotHydrationReady(session._restoreHydrationStatus)) return false;
  const scrollbackRows = S.normalizeSnapshotScrollbackRows(session._snapshotScrollbackRows);
  const resp = await _serializeSessionSnapshot(sessionId, scrollbackRows, timeoutMs);
  if (!resp || !resp.data) return false;
  if (!S.sessions.has(sessionId)) return false; // closed during serialize → don't resurrect
  // A rollout-history session's live serialize is always requested at
  // scrollback:0 (see useRolloutHistory above _serializeSessionSnapshot's postMessage) --
  // the FULL depth comes from _composeCodexRolloutResp's async render, which can bail
  // (schedule + return the native viewport-only resp unchanged, `codexRolloutComposed`
  // absent) when nothing is cached yet. Writing that shallow bail over an existing deep
  // file would silently regress a cold-resume seed. Skip the overwrite in that case and
  // keep the old (deeper) file -- the already-scheduled render re-persists on its own
  // completion (see _requestCodexHistoryRender's durable-render completion path). This
  // is a KEPT-VALID-FILE case, not a failure, so callers that gate on this function's
  // return value (e.g. the pre-park snapshot block) still see success.
  if (S.CTM_SNAPSHOT_SHALLOW_GUARD_ENABLED && S.codexRolloutHistory._codexRolloutHistoryActive(session, sessionId)) {
    try {
      const existing = await _getScrollbackStore().readAsync(sessionId);
      const existingBytes = existing && typeof existing.data === 'string' ? existing.data.length : 0;
      const newBytes = typeof resp.data === 'string' ? resp.data.length : 0;
      if (S._shouldSkipShallowSnapshotOverwrite({
        existingBytes,
        newBytes,
        rolloutComposed: resp.codexRolloutComposed === true,
        ratio: S.SNAPSHOT_SHALLOW_OVERWRITE_RATIO,
      })) {
        console.log(`[scrollback] snapshot shallow-skip session=${String(sessionId).slice(0, 8)} keptBytes=${existingBytes} newBytes=${newBytes}`);
        try { const _live = S.sessions.get(sessionId); if (_live) _live._lastScrollbackSnapshotAt = Date.now(); } catch {}
        return true;
      }
    } catch { /* expected: best-effort honesty check -- a failed existing-record read must not block a normal snapshot write */ }
  }
  // Stamp the successful-snapshot time so the background sweep can skip this session next
  // tick if no new terminal output arrives (shouldSnapshotSession dirty-skip).
  try { const _live = S.sessions.get(sessionId); if (_live) _live._lastScrollbackSnapshotAt = Date.now(); } catch {}
  // writeAsync: the file I/O runs off the main loop. On the primary the snapshot dir
  // is under CTM_DATA_DIR (a sync folder), so a sync write here stalled the loop on sync-folder
  // latency — and this runs for every active session every 30s.
  return _getScrollbackStore().writeAsync(sessionId, {
    data: cachedSnapshot._coalesceSnapshotSynchronizedFrames(resp.data),
    cols: resp.cols,
    rows: resp.rows,
    fp: resp.fp,
    agentSessionId: session._claudeSessionId || session._providerResumeId || '',
    ts: Date.now(),
    rendererVersion: resp.rendererVersion || '',
    composedAt: Number(resp.composedAt) || Date.now(),
    viewportData: typeof resp._durableViewportData === 'string' ? resp._durableViewportData : '',
    // `resp` is this run's own live 'serialized'
    // response (or its rollout-composed derivative, which spreads the original fields
    // through -- see _composeCodexRolloutResp), so `resp.archiveNextAbsRow` is the
    // seam this exact snapshot's row 0 sits at -- one less than the next row the
    // archive would assign. null/clear-suppressed cases (archiveNextAbsRow absent or
    // null) persist null; the restore-time probe falls back to text comparison then.
    archiveSeamRow: Number.isFinite(resp.archiveNextAbsRow) ? resp.archiveNextAbsRow - 1 : null,
  });
}

// A durable full-mirror snapshot at every turn end, so even a hard kill (no
// quiesce, no shutdown snapshot) loses at most the final partial turn instead of
// whatever was last snapshotted by the 30s periodic sweep. Called from
// _forceCleanFinalRenderOnIdle's own settle callbacks, right after it sends the clean
// snapshot to clients -- reuses that function's OWN one-shot-per-turn `turnToken`
// (session._activeTurnStartedAt at the moment the render was requested) so this fires
// at most once per successfully snapshotted turn, same discipline, but tracked in its own field
// (`_turnCompleteSnapshotToken`) rather than `_forceCleanFinalRenderOnIdle`'s
// `_idleFinalRenderTurnToken` -- that field gets deliberately reset to null on a
// false-positive-idle abort so the SAME turn can retry the render; reusing it here
// would let a retried render suppress this snapshot on its first (aborted) attempt.
// No new timer: this rides the setTimeout _forceCleanFinalRenderOnIdle already scheduled.
function _noteTurnCompleteSnapshot(session, sessionId, turnToken) {
  if (!S.CTM_TURN_COMPLETE_SNAPSHOT_ENABLED || !session) return;
  S._runTurnCompleteSnapshot(
    session,
    turnToken,
    () => _snapshotSessionScrollbackToFile(sessionId, 5000),
  ).catch(() => { /* expected: best-effort durable snapshot -- a failure here is no worse than the earlier periodic-sweep gap it exists to shrink, and must never break the idle-render path calling it */ });
}

// Snapshot every active session to its file, with bounded concurrency so we don't
// flood the headless worker with listeners/messages. Each op is bounded by perOpMs;
// the TOTAL time across all sessions is bounded by the caller's own race (see the
// shutdown-quiesce call site, which races this against CTM_SCROLLBACK_SHUTDOWN_
// SNAPSHOT_BUDGET_MS). This used to be a strictly serial for-loop, so with
// many live sessions only the first handful got a fresh snapshot before the outer
// budget expired -- the rest silently restored from stale periodic snapshots on the
// next boot. Bounded concurrency (default 4, reusing the existing generic pool from
// lib/concurrency-pool.js -- see its other caller in _buildStandupSnapshot) lets the
// whole list drain inside the same total budget instead of racing session #5 onward
// against the clock. This primitive never itself skips a session -- draining early is
// the caller's race to lose, not this function's.
async function _snapshotAllActiveSessionsToFiles(perOpMs = 5000, concurrency = 4) {
  const ids = [...S.sessions.keys()];
  let written = 0;
  await S.runWithConcurrency(ids, concurrency, async (id) => {
    try { if (await _snapshotSessionScrollbackToFile(id, perOpMs)) written += 1; } catch {}
  });
  return written;
}

// The retirement fence
// belongs to the run being retired, so a retirement that arrives for an EXITING run must never touch
// a newer live run of the same id. Object identity is the only proof that the id still belongs to the
// run whose exit asked for the retirement: an equal-id session object is a different run (resume, hub
// re-create, deferred restore, crash auto-restart) and owns the id — and its drafts — from then on.
// Read through the server-state accessor, never the raw session map (bin/session-access-lint.js).
function _retirementRunIsSuperseded(sessionId, options) {
  const exitingSession = options && options.exitingSession;
  if (!exitingSession) return false;
  const live = typeof S.getSession === 'function' ? S.getSession(sessionId) : null;
  return !!live && live !== exitingSession;
}

async function _retireStartupTaskOnDbOwner(sessionId, label = 'startup-task-retire', options = {}) {
  if (!sessionId) return Promise.resolve({ retired: false });
  if (S._ctmDbClosingForProcessExit) return Promise.resolve({ retired: false, skipped: 'closing' });
  const workerOptions = (options && typeof options === 'object') ? options : {};
  // First check, before ANY await: a caller that knows which run's exit triggered this (the only
  // two that do pass `exitingSession`) is disowned here the moment its run is no longer the live one.
  if (_retirementRunIsSuperseded(sessionId, workerOptions)) return { retired: false, skipped: 'superseded-run' };
  // Retirement ordering. Fence new deliveries/mutations for the session and serialize
  // every nonsubmitted draft to 'orphaned' THROUGH the media store, awaiting each committed
  // projection, before the startup row is removed. The worker op is told drafts were already
  // serialized so the legacy SQL lane does not orphan them a second time. On failure the fence and
  // committed evidence are retained and retirement reports failure — never completed orphaning.
  //
  // When write-behind is on, this MUST join an in-flight store preparation
  // (`_mediaStorePromise`) instead of falling through to the legacy SQL lane just because the store
  // is not assigned yet. Falling through would let the legacy lane orphan drafts that the store —
  // the sole version allocator — is about to adopt, i.e. two concurrent lifecycle writers.
  let draftsSerializedByMediaStore = false;
  if (S._mediaWriteBehindEnabled) {
    let store = S._mediaStore;
    if (!store) {
      try {
        store = await checkpointWal._prepareMediaStore();
      } catch (error) {
        console.error(`[ctm] ${label} media store preparation failed for ${sessionId}: ${error.message}`);
        return { retired: false, deferred: true, error: error.message, code: String(error.code || '') };
      }
      // Re-check, after the store-preparation await: preparing the store can take long enough for
      // a new run of the id to commit (that is exactly the ordering this guard exists for), and fencing /
      // orphaning then would retire the drafts of the run that now owns the id.
      if (_retirementRunIsSuperseded(sessionId, workerOptions)) return { retired: false, skipped: 'superseded-run' };
    }
    if (store && typeof store.orphanSessionDrafts === 'function') {
      try {
        await store.orphanSessionDrafts(sessionId);
        draftsSerializedByMediaStore = true;
        // A retired owner stops owning publications. Every hint counter, write
        // stamp and pending watermark for this session's attachments is released here — the
        // reconciler's own queue might still hold a callback for one of them, and that callback
        // must not decorate a future state. On failure the fence (and this evidence) is retained.
        // Both registries are also fenced AUTHORITATIVELY at publish time (_draftPublicationAdmitted),
        // so this release cleans up live bookkeeping rather than being the only fence.
        if (S._draftPublication) S._draftPublication.releaseSession(sessionId);
        if (S._imageWriteProofs) S._imageWriteProofs.releaseSession(sessionId);
      } catch (error) {
        console.error(`[ctm] ${label} draft orphaning failed for ${sessionId}: ${error.message}`);
        return { retired: false, deferred: true, error: error.message, code: String(error.code || '') };
      }
    }
  }
  // With write-behind off the legacy SQL lane owns the drafts and increments the lifecycle version
  // atomically itself (db.removeStartupTask), so draftsSerializedByMediaStore stays false.
  return runCtm._runCtmDbWorkerOp('retireStartupTask', { sessionId, draftsSerializedByMediaStore }, workerOptions)
    .catch((e) => {
      console.error(`[ctm] retireStartupTask error for ${sessionId}: ${e.message}`);
      return { retired: false, deferred: true, error: e.message };
    });
}

async function _retireStartupTaskForUserClose(sessionId, label = 'kill') {
  const result = await _retireStartupTaskOnDbOwner(sessionId, label, {
    timeoutMs: S.USER_CLOSE_RETIRE_STARTUP_TASK_TIMEOUT_MS,
  });
  if (!result || !result.retired) {
    const reason = result && (result.error || result.skipped || (result.timeout ? 'timeout' : 'unknown'));
    console.warn(`[ctm] user close did not confirm startup task retirement for ${sessionId}: ${reason || 'unknown'}`);
  }
  return result;
}

function _retireStartupTaskBeforeExitAck(sessionId, label = 'startup-task-retire', timeoutMs = 2000) {
  if (!sessionId) return Promise.resolve({ retired: false });
  const retirePromise = _retireStartupTaskOnDbOwner(sessionId, label);
  let timer = null;
  const timeoutPromise = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ retired: false, timeout: true }), timeoutMs);
  });
  return Promise.race([retirePromise, timeoutPromise])
    .finally(() => {
      if (timer) clearTimeout(timer);
    });
}

// `source` is the title's PROVENANCE: 'program' for a CTM-composed program name
// (the /sa EM naming), absent/'' for the owner's own rename. The db-owner op is the one place that
// turns it into a rank — this door only forwards it, so a `program` name can never be mistaken for
// the owner's tier-1 rename.
function _persistSessionRenameOnDbOwner(sessionId, liveSessionId, title, source) {
  const trimmed = String(title || '').trim().slice(0, 120);
  if (!sessionId || !trimmed) return Promise.resolve({ renamed: false });
  const payload = { sessionId, liveSessionId: liveSessionId || sessionId, title: trimmed, source: source || '' };
  return runCtm._runCtmDbWorkerOp('renameSession', payload, {
    timeoutMs: 30 * 1000,
    priority: 'urgent',
    requestClass: 'user-blocking',
  })
    .then((result) => {
      if (result && result.renamed) {
        scheduleRecent._patchRecentSessionTitleCaches(sessionId, payload.liveSessionId, trimmed);
        scheduleRecent._invalidateRecentSessionsCache();
        // Publish now: GET /api/recent-sessions serves only the published catalog, whose
        // generation otherwise advances after a full off-thread rebuild. The rename already
        // landed in the DB the catalog worker reads, so one catalog build publishes it.
        scheduleRecent._advanceRecentCatalogGeneration();
        // Fire-and-forget outbound push to the coding
        // agent's own naming API. Never awaited — the rename response must not wait on a
        // provider round-trip — and mirrorSessionTitle itself never throws, so this catch
        // is defensive only (a persist-failure edge inside the mirror, not an adapter throw).
        void S.mirrorSessionTitle({ db: S.dbModule, sessionId })
          .then(() => { _emitTitleMirrorUpdate(sessionId); })
          .catch((error) => {
            console.error(`[ctm] mirrorSessionTitle failed for ${String(sessionId).slice(0, 8)}: ${error.message}`);
            wsOutbound.recordSessionDiagnostic(sessionId, 'title-mirror-emit-failed', { error: error.message });
          });
      }
      return result;
    })
    .catch((e) => {
      console.error(`[ctm] rename persistence failed for ${String(sessionId).slice(0, 8)}: ${e.message}`);
      return { renamed: false, error: e.message };
    });
}

// The client-facing slice of a persisted
// title-mirror outcome row — never leak `title`/`userRenamed` to the client here,
// those are server bookkeeping (see db.getSessionTitleMirror's full shape).
function _titleMirrorForClient(sessionId) {
  const mirror = S.dbModule.getSessionTitleMirror(sessionId);
  if (!mirror) return null;
  return { state: mirror.state, error: mirror.error, value: mirror.value, at: mirror.at };
}

// A brand-new WS dispatch type
// cannot land without --no-verify (it moves the checked-in ws-client-live-golden census —
// see the commit message for the full mechanics), so the mirror follow-up rides the
// EXISTING 'sessions' list refresh instead of a new 'renamed' broadcast. _sessionPayload
// (the hot per-broadcast builder) must never take a synchronous DB read, so the one-time
// getSessionTitleMirror read happens HERE, once, and is stashed on the live session object;
// _sessionPayload only ever copies s._titleMirror off that cache.
function _emitTitleMirrorUpdate(sessionId) {
  const session = S.sessions.get(sessionId) || broadcastAnalysis.findLiveSessionByAnyId(sessionId);
  if (session) session._titleMirror = _titleMirrorForClient(sessionId);
  // immediate+fresh: this is an event-driven change (the async provider round-trip just
  // settled) — the debounced/memoized broadcast path may otherwise serve a payload built
  // before session._titleMirror was set.
  heartbeatToken.broadcastSessionList(true, { reason: 'title-mirror-update' });
}
function _heartbeatStartupTasksOnDbOwner(sessionIds) {
  const ids = Array.from(new Set((sessionIds || []).map(v => String(v || '').trim()).filter(Boolean)));
  if (!ids.length || S._ctmDbClosingForProcessExit) return;
  if (S._startupTaskHeartbeatRunning) return;
  S._startupTaskHeartbeatRunning = true;
  // Heartbeat is best-effort and re-fires on its own interval; a missed one is
  // harmless. Drop on a slow/wedged worker rather than freezing the loop.
  _runBestEffortWorkerOpOrDrop('heartbeatStartupTasks', { sessionIds: ids }, { timeoutMs: 15 * 1000 }, 'startup-task-heartbeat')
    .catch((e) => {
      console.error('[ctm] startup task heartbeat error:', e.message);
    })
    .finally(() => {
      S._startupTaskHeartbeatRunning = false;
    });
}
exports._destroySession = _destroySession;
exports._sessionStillNamedBy = _sessionStillNamedBy;
exports._useSessionHostProcessForPty = _useSessionHostProcessForPty;
exports._sessionHostOwnsLiveHeadless = _sessionHostOwnsLiveHeadless;
exports._sessionHostOwnsLivePty = _sessionHostOwnsLivePty;
exports._spawnSessionPty = _spawnSessionPty;
exports._prependMemdaBinToSessionPath = _prependMemdaBinToSessionPath;
exports._executionLocalityEnv = _executionLocalityEnv;
exports._getHeadlessText = _getHeadlessText;
exports._getHeadlessTextRead = _getHeadlessTextRead;
exports._getHeadlessViewportRead = _getHeadlessViewportRead;
exports._mirrorGridLinesForCompose = _mirrorGridLinesForCompose;
exports._getHeadlessViewportText = _getHeadlessViewportText;
exports._invalidateHeadlessFingerprintMemo = _invalidateHeadlessFingerprintMemo;
exports._getHeadlessFingerprint = _getHeadlessFingerprint;
exports._getHeadlessFingerprintUncached = _getHeadlessFingerprintUncached;
exports._recheckHeadlessApprovalPrompt = _recheckHeadlessApprovalPrompt;
exports._getHeadlessRows = _getHeadlessRows;
exports._getHeadlessScreen = _getHeadlessScreen;
exports._getHeadlessComposerProbe = _getHeadlessComposerProbe;
exports._focusConversationRecovery = _focusConversationRecovery;
exports._currentConversationRecoveryFocusSessionId = _currentConversationRecoveryFocusSessionId;
exports._runBestEffortWorkerOpOrDrop = _runBestEffortWorkerOpOrDrop;
exports._getScrollbackStore = _getScrollbackStore;
exports._drainCtmDbOwnerQueue = _drainCtmDbOwnerQueue;
exports._drainCtmDbWorkers = _drainCtmDbWorkers;
exports._appendScrollbackOnDbOwner = _appendScrollbackOnDbOwner;
exports._clearScrollbackOnDbOwner = _clearScrollbackOnDbOwner;
exports._serializeSessionSnapshot = _serializeSessionSnapshot;
exports._snapshotSessionScrollbackToFile = _snapshotSessionScrollbackToFile;
exports._noteTurnCompleteSnapshot = _noteTurnCompleteSnapshot;
exports._snapshotAllActiveSessionsToFiles = _snapshotAllActiveSessionsToFiles;
exports._retireStartupTaskOnDbOwner = _retireStartupTaskOnDbOwner;
exports._retireStartupTaskForUserClose = _retireStartupTaskForUserClose;
exports._retireStartupTaskBeforeExitAck = _retireStartupTaskBeforeExitAck;
exports._persistSessionRenameOnDbOwner = _persistSessionRenameOnDbOwner;
exports._titleMirrorForClient = _titleMirrorForClient;
exports._emitTitleMirrorUpdate = _emitTitleMirrorUpdate;
exports._heartbeatStartupTasksOnDbOwner = _heartbeatStartupTasksOnDbOwner;
