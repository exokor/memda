const S = require('../state');
const wsOutbound = require('./01-ws-outbound');
const getMemda = require('./02-get-memda');
const completeRestore = require('./03-complete-restore');
const pdbOwner = require('./05-db-owner');
const getHeadless = require('./08-get-headless');
const recordRuntime = require('./14-record-runtime');
const broadcastAnalysis = require('./25-broadcast-analysis');
const recordLifecycle = require('./26-record-lifecycle');
const resolveMemda = require('./31-resolve-memda');
const readStored = require('./41-read-stored');
const apiInstance = require('./48-api-instance');
const startDeferred = require('./54-start-deferred');
const codexProviderOverlay = require('../../lib/codex-provider-overlay');
const screenWire = require('../../lib/terminal-screen-wire');
const promptImagePathRefs = require('../../lib/prompt-image-path-refs');
const fsp = require('fs/promises');
const path = require('path');
const TERMINAL_TAIL_THROTTLE_MS = 350;
const TERMINAL_TAIL_TEXT_TIMEOUT_MS = 1000;
const TERMINAL_TAIL_SCREEN_TIMEOUT_MS = 1000;
const TERMINAL_TAIL_MAX_LINES = 120;
const _STRIP_ANSI_MEMO_MAX = 8;



function _terminalTailRecord(sessionId) {
  let record = S._terminalTailState.get(sessionId);
  if (!record) {
    record = { seq: 0, text: '', rows: [], rowsKey: '', screenKey: '', interactive: null, timer: null, inFlight: false, dirty: false };
    S._terminalTailState.set(sessionId, record);
  }
  return record;
}

function _normalizeTerminalTailText(value) {
  const raw = stripAnsi(String(value || '')).replace(/\u00a0/g, ' ');
  const lines = raw.split('\n').map((line) => line.replace(/\s+$/g, ''));
  while (lines.length && !lines[0].trim()) lines.shift();
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  const tailLines = lines.slice(-TERMINAL_TAIL_MAX_LINES);
  let text = tailLines.join('\n');
  if (text.length > S.TERMINAL_TAIL_MAX_CHARS) {
    text = '...' + text.slice(-(S.TERMINAL_TAIL_MAX_CHARS - 3));
  }
  return text;
}

function _normalizeTerminalTailRows(value) {
  const rows = Array.isArray(value) ? value.map((row) => ({
    text: stripAnsi(String(row?.text || '')).replace(/\u00a0/g, ' ').replace(/\s+$/g, ''),
    wrapped: !!(row?.wrapped || row?.isWrapped), dim: !!row?.dim,
  })) : [];
  while (rows.length && !rows[0].text.trim()) rows.shift();
  while (rows.length && !rows[rows.length - 1].text.trim()) rows.pop();
  const tailRows = rows.slice(-TERMINAL_TAIL_MAX_LINES);
  let text = tailRows.map((row) => row.text).join('\n');
  if (text.length > S.TERMINAL_TAIL_MAX_CHARS) {
    text = '...' + text.slice(-(S.TERMINAL_TAIL_MAX_CHARS - 3));
    return { text, rows: [] };
  }
  return { text, rows: tailRows };
}

function _terminalTailSubscribersFor(sessionId) {
  return S._terminalTailSubscribers.get(sessionId) || new Set();
}

function _wsBackpressured(ws) {
  return !!(ws && Number(ws.bufferedAmount || 0) > S.WS_SEND_BUFFER_HIGH_WATER_BYTES);
}

// Recovery NUDGES must not ride the 'stream' class. Stream traffic is legitimately
// dropped for a hidden or backpressured client — precisely the client that needs the nudge — so a
// nudge on that class would be dropped exactly when it matters. Callers that are asking the client
// to repair itself pass admissionClass 'interactive'; everything else keeps today's 'stream'.
function _sendWsJsonBounded(ws, payload, admissionClass = 'stream') {
  if (!ws || ws.readyState !== 1) return false;
  return wsOutbound._wsSend(ws, payload, { class: admissionClass }) === S.ADMISSION_RESULTS.SENT;
}

function _markStreamBehind(ws, ctmSessionId, lastSeq = 0) {
  if (!ws || !ctmSessionId) return;
  if (!ws._streamBehind) ws._streamBehind = new Map();
  const key = String(ctmSessionId);
  ws._streamBehind.set(key, Math.max(Number(ws._streamBehind.get(key) || 0), Number(lastSeq || 0)));
  if (ws._streamBehindTimer) return;
  ws._streamBehindTimer = setTimeout(() => {
    ws._streamBehindTimer = null;
    if (!ws._streamBehind || ws.readyState !== 1 || _wsBackpressured(ws)) {
      if (ws.readyState === 1 && ws._streamBehind?.size) _markStreamBehind(ws, key, lastSeq);
      return;
    }
    for (const [sessionId, seq] of ws._streamBehind.entries()) {
      _sendWsJsonBounded(ws, {
        type: 'stream-resync',
        ctmSessionId: sessionId,
        sinceSeq: seq,
        reason: 'backpressure',
        timestamp: Date.now(),
      });
    }
    ws._streamBehind.clear();
  }, 500);
  if (typeof ws._streamBehindTimer.unref === 'function') ws._streamBehindTimer.unref();
}

function _sendTerminalTailPayload(ws, payload) {
  _sendWsJsonBounded(ws, payload);
}

function _broadcastTerminalTail(sessionId, payload) {
  const subscribers = _terminalTailSubscribersFor(sessionId);
  if (!subscribers.size) return;
  for (const ws of subscribers) _sendTerminalTailPayload(ws, payload);
}

// ---------------------------------------------------------------------------------------------
// The styled-viewport opt-in. `S._terminalTailSubscribers` above stays exactly what it was -- it is what
// decides whether a flush is worth doing -- and this SECOND map only records which of those sockets
// asked for the `screen` field. A socket that never opted in receives today's payload byte for byte,
// and nothing here matches a command name, a provider name or a screen phrase: the field is the
// terminal's own viewport, read from the same mirror the tail text comes from.
// ---------------------------------------------------------------------------------------------

// Created lazily (rather than in server/init/08.js beside `_terminalTailSubscribers`) so this change
// stays inside the files this change owns.
function _terminalTailScreenOptIns() {
  if (!S._terminalTailScreenSockets) S._terminalTailScreenSockets = new Map();
  return S._terminalTailScreenSockets;
}

function _wsWantsTerminalTailScreen(ws, sessionId) {
  const set = _terminalTailScreenOptIns().get(sessionId);
  return !!(set && set.has(ws));
}

// Re-subscribing with `screen:false` clears the opt-in, as does unsubscribing or disconnecting;
// a session's entry disappears with its last screen socket so nothing accumulates.
function _setTerminalTailScreenOptIn(ws, sessionId, on) {
  const optIns = _terminalTailScreenOptIns();
  let set = optIns.get(sessionId);
  if (on) {
    if (!set) { set = new Set(); optIns.set(sessionId, set); }
    set.add(ws);
    return;
  }
  if (!set) return;
  set.delete(ws);
  if (!set.size) optIns.delete(sessionId);
}

function _screenChangeKey(screen) {
  // Fingerprint catches anything the mirror TEXT changed; the caret is carried separately; and the
  // screen's own `validator` is folded in so a move the SERVER judges "the screen changed" always
  // produces a frame. Without it an attribute-only highlight move (a menu row marked purely by
  // inverse video) changes neither the text nor the caret, so the phone's `seen_validator` -- set
  // from its last frame's `screen.validator`, the exact value folded here -- would go stale with no
  // frame to refresh it, and its next input would be refused `screen_changed`. The validator is a
  // pure function of the screen content (`lib/terminal-screen-wire.js` `screenValidator`: the screen
  // class, plus the prompt rows and highlighted row for a menu), so an unchanged screen yields an
  // unchanged key and no extra frame.
  return `${String(screen && screen.fingerprint || '')}\u0000${JSON.stringify((screen && screen.cursor) || null)}\u0000${String(screen && screen.validator || '')}`;
}

function _screenWireOptions(sessionId, session) {
  let detector = null;
  try {
    const providerId = session?._providerId || completeRestore._providerIdFromCmd(session?.cmd || '');
    detector = S.getStateDetector(providerId);
  } catch {
    detector = null; /* expected: an unknown provider has no detector, so the verdict is `unknown` */
  }
  let agentRequiresReadyPrompt = false;
  try {
    // Reuses the submission gate's own membership rule (server/parts/14-record-runtime.js) rather
    // than copying its set; `shell` and friends are simply not in it.
    agentRequiresReadyPrompt = recordRuntime._remoteTerminalRequiresReadyPrompt(session) === true;
  } catch {
    agentRequiresReadyPrompt = false; /* expected: an unreadable session is not a ready-prompt agent */
  }
  return {
    detector,
    agentRequiresReadyPrompt,
    sessionId,
    reportDiagnostic: (id, event, data) => wsOutbound.recordSessionDiagnostic(id, event, data),
  };
}

async function _readTerminalTailScreen(sessionId, session) {
  const snapshot = await getHeadless._getHeadlessScreen(sessionId, TERMINAL_TAIL_SCREEN_TIMEOUT_MS);
  if (!snapshot) return null;
  try {
    return screenWire.buildScreenWire(snapshot, _screenWireOptions(sessionId, session));
  } catch (error) {
    wsOutbound.recordSessionDiagnostic(sessionId, 'terminal-tail-screen-wire-error', {
      error: (error && error.message) || String(error),
    });
    return null;
  }
}

// The phone banner's
// cheap bit, read from the tail text the flush ALREADY holds -- no headless screen read, and nothing
// here matches a command, a provider or a screen phrase. It calls the SAME `buildInteractive` with the
// SAME options the styled-screen path uses (`_screenWireOptions`), so the one bit and
// `screen.interactive` can never disagree; only `active === true` is ever shipped (see
// buildTailExtras), so a ready-composer frame stays byte-identical and a plain shell stays `unknown`.
function _tailInteractive(sessionId, session, text) {
  return screenWire.buildInteractive(String(text || ''), _screenWireOptions(sessionId, session));
}

// The tail frame, unchanged; on top of it, each screen-opted socket gets the styled viewport (or a
// `screenError` marker when the read failed), and every other socket gets the frame alone.
//
// Two directions of the same split:
//   * `plainOnly` — this call reaches ONLY the sockets that did not opt in. `_flushTerminalTail`
//     uses it to serve a content-bearing frame IMMEDIATELY, before the (up to 1 s) screen read, so a
//     socket with no interest in the viewport is never made to wait behind one.
//   * `screenOnly` — this call reaches ONLY the opted-in sockets, for a frame the SCREEN alone caused
//     (the caret/highlight moved, the text did not). A socket that never opted in would receive a
//     byte-identical duplicate of the frame it already has, so it is not sent one at all.
function _broadcastTerminalTailFrame(sessionId, frame, screen, screenError, { screenOnly = false, plainOnly = false } = {}) {
  const subscribers = _terminalTailSubscribersFor(sessionId);
  if (!subscribers.size) return;
  const screenSockets = _terminalTailScreenOptIns().get(sessionId) || null;
  for (const ws of subscribers) {
    if (screenSockets && screenSockets.has(ws)) {
      if (plainOnly) continue;
      _sendTerminalTailPayload(ws, screen
        ? { ...frame, screen }
        : { ...frame, screenError: screenError || 'screen_unavailable' });
    } else if (!screenOnly) {
      _sendTerminalTailPayload(ws, frame);
    }
  }
}

async function _sendTerminalTailState(ws, sessionId, reason = 'init') {
  const record = _terminalTailRecord(sessionId);
  const frame = {
    type: 'terminal-tail',
    id: sessionId,
    seq: record.seq,
    text: record.text || '',
    rows: record.rows || [], choice: record.choice || null, composer: record.composer || null,
    // The same cheap bit the flushes carry, so a socket that just arrived learns the
    // banner verdict with its first frame. Absent (never null) when the screen is not interactive.
    ...(record.interactive ? { interactive: record.interactive } : {}),
    timestamp: Date.now(),
    reason,
  };
  // The init frame is the one frame a fresh socket is guaranteed to see, so a screen socket gets the
  // viewport on it too rather than waiting for the next output-driven flush.
  if (!_wsWantsTerminalTailScreen(ws, sessionId)) {
    _sendTerminalTailPayload(ws, frame);
    return;
  }
  let screen = null;
  try {
    screen = await _readTerminalTailScreen(sessionId, S.sessions.get(sessionId));
  } catch {
    screen = null; /* expected: the frame still goes out, marked with `screenError` below */
  }
  _sendTerminalTailPayload(ws, screen ? { ...frame, screen } : { ...frame, screenError: 'screen_unavailable' });
}

function _scheduleTerminalTailFlush(sessionId, delayMs = TERMINAL_TAIL_THROTTLE_MS) {
  if (!_terminalTailSubscribersFor(sessionId).size) return;
  const record = _terminalTailRecord(sessionId);
  if (record.timer) return;
  record.timer = setTimeout(() => {
    record.timer = null;
    _flushTerminalTail(sessionId, 'output').catch((e) => {
      _broadcastTerminalTail(sessionId, {
        type: 'terminal-tail-error',
        id: sessionId,
        message: e?.message || 'terminal tail unavailable',
        timestamp: Date.now(),
      });
    });
  }, Math.max(0, delayMs));
  if (typeof record.timer.unref === 'function') record.timer.unref();
}

async function _flushTerminalTail(sessionId, reason = 'output') {
  const subscribers = _terminalTailSubscribersFor(sessionId);
  if (!subscribers.size) return;
  const record = _terminalTailRecord(sessionId);
  if (record.inFlight) {
    record.dirty = true;
    return;
  }
  record.inFlight = true;
  try {
    const session = S.sessions.get(sessionId);
    if (typeof session?._flushHeadlessFeed === 'function') session._flushHeadlessFeed();
    const tailRows = _normalizeTerminalTailRows(await getHeadless._getHeadlessRows(sessionId, TERMINAL_TAIL_TEXT_TIMEOUT_MS));
    const text = tailRows.text || _normalizeTerminalTailText(await getHeadless._getHeadlessText(sessionId, TERMINAL_TAIL_TEXT_TIMEOUT_MS));
    const rows = tailRows.text ? tailRows.rows : [];
    const rowsKey = rows.length ? JSON.stringify(rows) : '';
    const extras = S.buildTailExtras({
      text,
      rows,
      providerId: session?._providerId || completeRestore._providerIdFromCmd(session?.cmd || ''),
      // While a structured question park is live, every frame carries
      // `choice.form` so the phone renders the question card from data. Null when nothing is
      // parked (the earlier frame, byte for byte).
      questionForm: S.approvalHook.questionFormFor(sessionId),
      // The banner's one bit, from the text just read. Absent
      // unless the screen is interactive, so a ready-composer frame is unchanged.
      interactive: _tailInteractive(sessionId, session, text),
    });
    const extrasKey = JSON.stringify(extras);

    // The styled viewport is read ONLY when at least one subscriber opted into it, so a socket
    // that never sent `screen: true` costs nothing and sees a byte-identical frame.
    const wantsScreen = !!(_terminalTailScreenOptIns().get(sessionId)?.size);
    const contentChanged = text !== record.text || rowsKey !== record.rowsKey || extrasKey !== record.extrasKey;
    const frameOf = () => ({
      type: 'terminal-tail',
      id: sessionId,
      seq: record.seq,
      text,
      rows, choice: extras.choice, composer: extras.composer,
      ...(extras.interactive ? { interactive: extras.interactive } : {}),
      // The PTY width the rows were painted at, so the
      // phone can hand `cleanRows` the exact wrap edge (cols - 1) instead of guessing one from the
      // widest row. `_ptyCols` is the session's PTY width (the sentinel 36-image-delivery.js:854
      // reads); a session with no known width sends no `cols` at all, so its frame stays byte-identical.
      ...(session && session._ptyCols > 0 ? { cols: session._ptyCols } : {}),
      timestamp: Date.now(),
      reason,
    });
    // The content-bearing frame goes out FIRST, before the screen read is
    // awaited, so a socket that never opted into the viewport is never held behind a read that can
    // take up to a second. The read below then serves only the opted-in sockets. `seq` is still
    // incremented once per record for the logical change, so a screen-only frame keeps it monotonic.
    let frame = null;
    if (contentChanged || reason === 'init') {
      record.text = text;
      record.rows = rows;
      record.rowsKey = rowsKey; record.extrasKey = extrasKey; record.choice = extras.choice; record.composer = extras.composer; record.interactive = extras.interactive || null;
      record.seq += 1;
      // `seq` stays monotonic per record, so a non-opted socket can observe a gap when a screen-only
      // frame is skipped for it. Nothing downstream treats `seq` as a contiguity contract: the phone
      // (public/m/app.js) stores it (line 8431) and only ever compares it for INEQUALITY, to ask "did a
      // tail arrive since?" (:12881 `!== seqAtSend`, :12909 `!== choiceStillWaitingSeq`).
      frame = frameOf();
      _broadcastTerminalTailFrame(sessionId, frame, null, null, { plainOnly: true });
    }
    // No early `return` below: the trailing `record.dirty` re-schedule must still run.
    if (wantsScreen) {
      let screen = null;
      let screenError = null;
      let screenKey = '';
      try {
        screen = await _readTerminalTailScreen(sessionId, session);
      } catch {
        // Disposition: HANDLE. The read is best-effort by construction -- `_getHeadlessScreen` resolves
        // `null` rather than rejecting (timeout, failed postMessage, no mirror) and a wire-build throw
        // already reported its own `terminal-tail-screen-wire-error` diagnostic -- so this arm only
        // covers an unexpected throw. The frame still ships, marked `screen_unavailable` below.
        screen = null;
      }
      if (screen) screenKey = _screenChangeKey(screen);
      else { screenKey = 'unavailable'; screenError = 'screen_unavailable'; }
      const screenChanged = screenKey !== (record.screenKey || '');
      record.screenKey = screenKey;
      if (!frame && screenChanged) {
        record.seq += 1;
        frame = frameOf();
      }
      if (frame) _broadcastTerminalTailFrame(sessionId, frame, screen, screenError, { screenOnly: true });
    }
  } finally {
    record.inFlight = false;
  }
  if (record.dirty) {
    record.dirty = false;
    _scheduleTerminalTailFlush(sessionId, 0);
  }
}

function _subscribeTerminalTail(ws, sessionId, options = {}) {
  if (!sessionId) return;
  let subscribers = S._terminalTailSubscribers.get(sessionId);
  if (!subscribers) {
    subscribers = new Set();
    S._terminalTailSubscribers.set(sessionId, subscribers);
  }
  subscribers.add(ws);
  if (!ws._terminalTailSubscriptions) ws._terminalTailSubscriptions = new Set();
  ws._terminalTailSubscriptions.add(sessionId);
  // `{ screen: true }` opts this socket into the styled viewport; re-subscribing without it
  // clears a previous opt-in.
  _setTerminalTailScreenOptIn(ws, sessionId, options.screen === true);
  void _sendTerminalTailState(ws, sessionId, 'init')
    .then(() => _flushTerminalTail(sessionId, 'init'))
    .catch((e) => {
      _sendTerminalTailPayload(ws, {
        type: 'terminal-tail-error',
        id: sessionId,
        message: e?.message || 'terminal tail unavailable',
        timestamp: Date.now(),
      });
    });
}

function _unsubscribeTerminalTail(ws, sessionId) {
  if (!sessionId) return;
  const subscribers = S._terminalTailSubscribers.get(sessionId);
  if (subscribers) {
    subscribers.delete(ws);
    // _terminalTailState (~14KB text per session) was never deleted, only the
    // subscriber Set was -- once nobody is subscribed there is nothing left to push the
    // buffered tail TO, so drop the buffer along with the last subscriber.
    if (!subscribers.size) { S._terminalTailSubscribers.delete(sessionId); S._terminalTailState.delete(sessionId); }
  }
  // The screen opt-in dies with the subscription, and its map entry with the last socket.
  _setTerminalTailScreenOptIn(ws, sessionId, false);
  if (!subscribers || !subscribers.size) _terminalTailScreenOptIns().delete(sessionId);
  if (ws?._terminalTailSubscriptions) ws._terminalTailSubscriptions.delete(sessionId);
}

function _cleanupTerminalTailForWs(ws) {
  if (!ws?._terminalTailSubscriptions) return;
  for (const sessionId of ws._terminalTailSubscriptions) {
    const subscribers = S._terminalTailSubscribers.get(sessionId);
    if (subscribers) {
      subscribers.delete(ws);
      // Same cleanup as _unsubscribeTerminalTail above, for the ws-disconnect path.
      if (!subscribers.size) { S._terminalTailSubscribers.delete(sessionId); S._terminalTailState.delete(sessionId); }
    }
    // Same screen opt-in cleanup as the unsubscribe path.
    _setTerminalTailScreenOptIn(ws, sessionId, false);
    if (!subscribers || !subscribers.size) _terminalTailScreenOptIns().delete(sessionId);
  }
  ws._terminalTailSubscriptions.clear();
}

function _recordQueuedSessionImageRefs(sessionId, promptText, item) {
  if (!S.QUEUE_IMAGE_REF_RECORD_ENABLED || !Array.isArray(item && item.images) || item.images.length === 0) return;
  void S._queueSessionImageRefRecorder({ sessionId, promptText, item }).catch((error) => {
    console.warn(`[queue] image-ref recording failed for ${sessionId}:`, error && error.message ? error.message : error);
  });
}

function setupQueueForSession(sessionId) {
  const session = S.sessions.get(sessionId);
  if (session && session.type === 'memda') {
    S.queueEngine.setSendFn(sessionId, (text, options) => {
      broadcastAnalysis._markMeaningfulActivity(S.sessions.get(sessionId), 'queue-dispatch', Date.now());
      return dispatchQueuedMemdaMessage(sessionId, text, options);
    });
    S.queueEngine.setCanSendFn(sessionId, ({ item } = {}) => _canDispatchQueuedMemdaMessage(sessionId, { item }));
    S.queueEngine.setCanRecoverSendingFn(sessionId, () => _canRecoverQueuedMemdaSending(sessionId));
    S.queueEngine.setOnStateChange(sessionId, (state) => {
      broadcastQueueState(sessionId, state);
    });
    return;
  }

  // Set the send function so queue engine can write to PTY
  S.queueEngine.setSendFn(sessionId, (data, options = {}) => sendQueueItemToTerminal(sessionId, data, options));
  S.queueEngine.setCanSendFn(sessionId, ({ item } = {}) => {
    const session = S.sessions.get(sessionId);
    if (!session) return { ok: false, code: 'session_missing', reason: 'Session is not active.' };
    const ownerDecision = apiInstance._sessionOwnerDecision(sessionId);
    if (!ownerDecision.ok) {
      if (apiInstance._ownerDecisionInvalidRequest(ownerDecision)) return { ok: false, code: 'SESSION_ID_REQUIRED', reason: 'Session id is required.' };
      apiInstance._emitOwnerMismatchDiagnostic(ownerDecision);
    }
    if (session._restoreDeferred) {
      startDeferred._startDeferredRestoreSession(session, { source: 'queued-input', clientKind: 'api' })
        .catch(error => console.warn(`[lifecycle] queued wake failed id=${String(sessionId).slice(0, 8)} error=${error.message}`));
      return { ok: false, code: 'session_asleep', reason: 'Session is waking for queued input.' };
    }
    const resumePolicy = S.resumePolicyForAttempt(session._resumeAttemptState);
    if (S.INPUT_READY_GATE_ENABLED && resumePolicy.inputChannel !== 'composer') {
      return {
        ok: false,
        code: 'session_resume_not_ready',
        reason: 'Session is restoring; queued input will wait for input readiness.',
      };
    }
    const blocker = recordRuntime._remoteTerminalSubmissionBlocker(sessionId, session, Date.now(), { text: item?.text || '' });
    if (blocker) {
      return {
        ok: false,
        code: blocker.code || blocker.reason || 'session_busy',
        reason: blocker.message || blocker.reason || blocker.error || 'Session is busy.',
      };
    }
    return { ok: true };
  });
  S.queueEngine.setCanRecoverSendingFn(sessionId, null);

  // Set state change callback to broadcast via WebSocket
  S.queueEngine.setOnStateChange(sessionId, (state) => {
    broadcastQueueState(sessionId, state);
  });
}

// The queue engine's PTY send, named
// so POST /api/sessions/:id/queue-send (lib/api/session-queue-send.js) runs the SAME write path. Only that
// route passes `includeEnter: true` (plan the trailing Enter) and `awaitDelivery: true` (return the
// sequenced write's promise); the engine passes neither, so its bytes, holds and return value are unchanged.
function sendQueueItemToTerminal(sessionId, data, options = {}) {
  const session = S.sessions.get(sessionId);
  if (!session) return; // session gone — silent no-op, unchanged behavior
  broadcastAnalysis._markMeaningfulActivity(session, 'queue-dispatch', Date.now());
  if (S.ctmWorkflowRouting.isWorkflowQueueItem(options.item)) {
    return S.ctmWorkflowRouting.dispatchWorkflowQueueItem({
      sessionId,
      item: options.item,
      requestMemdaData: (pathname, requestOptions) => getMemda.requestMemdaData(pathname, requestOptions, 10000),
    });
  }
  const ownerDecision = apiInstance._sessionOwnerDecision(sessionId);
  if (!ownerDecision.ok) {
    if (apiInstance._ownerDecisionInvalidRequest(ownerDecision)) throw new Error('SESSION_ID_REQUIRED');
    apiInstance._emitOwnerMismatchDiagnostic(ownerDecision);
  }

  const images = options && options.item && options.item.images;
  const runtimeInputMeta = {
    inputId: options.runtimeInputId || options.runtime_input_id || (options.runtimeInputEnvelope && (options.runtimeInputEnvelope.inputId || options.runtimeInputEnvelope.input_id)) || '',
    source: 'queue',
    mode: 'mailbox',
    action: 'terminal-queue',
    metadata: { transport: 'pty' },
  };

  // Only plan a multi-write sequence when there are images the provider will
  // accept as path pastes; otherwise fall through to the single write below —
  // byte-identical to the old _terminalQueueInputForProvider output.
  // Only the queue-send route passes includeEnter; the engine never does, so its plan is unchanged.
  const includeEnter = options.includeEnter === true;
  const plan = ((Array.isArray(images) && images.length) || includeEnter)
    ? _terminalInputPlanForSession(session, data, images, includeEnter)
    : null;

  if (!plan || (!plan.substituted && !includeEnter)) {
    if (!recordLifecycle._writeLifecyclePty(
      session,
      _terminalQueueInputForProvider(session, data, images),
      'queue-input',
    ).posted) throw new Error('PTY_WRITE_REJECTED');
    recordRuntime._recordRuntimeInputResultForSession(sessionId, session, runtimeInputMeta, 'delivered', 'pty_write');
    _recordQueuedSessionImageRefs(sessionId, data, options.item);
    return;
  }

  // Mixed text+image item: a single spliced write loses text (Codex discards
  // its pending paste-burst buffer on every bracketed Paste event) or hoists
  // images to the front (Claude) — see terminal-queue-plan.js for the root
  // cause. Deliver as a sequence of discrete bracketed-paste writes with
  // settle gaps instead. This path has never sent Enter itself
  // (includeEnter: false above) — preserve that; the queue engine never
  // relies on this transport to submit.
  //
  // Deliberately fire-and-forget: to the queue engine a Promise sendResult
  // means "resolve at TURN end" (the Memda transport) — completeAsyncSend
  // would dispatch the next auto-mode item the moment delivery finished,
  // bypassing idle detection, and a deferred item on this PTY path has no
  // wake() to re-trigger it. Returning undefined keeps the engine's original
  // synchronous semantics (item marked 'sent', idle timer arms) while the
  // per-session chain below keeps a later item's writes from interleaving
  // into a still-running sequence.
  const delivery = Promise.resolve(session._queuePtyDeliveryChain)
    .catch(() => {})
    .then(async () => {
      for (const step of plan.steps) {
        const live = S.sessions.get(sessionId);
        if (!live || !live.ptyProcess) throw new Error('SESSION_GONE');
        if (!recordLifecycle._writeLifecyclePty(live, step.data, 'queue-image-input').posted) {
          throw new Error('PTY_WRITE_REJECTED');
        }
        if (step.holdMs > 0) await new Promise(resolve => setTimeout(resolve, step.holdMs));
      }
      recordRuntime._recordRuntimeInputResultForSession(sessionId, S.sessions.get(sessionId) || session, runtimeInputMeta, 'delivered', 'pty_write');
      _recordQueuedSessionImageRefs(sessionId, data, options.item);
    });
  session._queuePtyDeliveryChain = delivery
    .catch((err) => {
      console.warn(`[queue] sequenced image-prompt delivery aborted for ${sessionId}:`, err && err.message ? err.message : err);
    });
  // The queue-send route answers only after the LAST write returned, so it asks for the promise.
  if (options.awaitDelivery === true) return delivery;
  return undefined;
}

function _terminalQueueImagePath(img) {
  const p = String(img && (img.path || img.file_path) || '').trim();
  return path.isAbsolute(p) ? p : '';
}

function _escapeRegExp(value) {
  return String(value || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function _terminalQueueInputForProvider(session, text, images) {
  let out = String(text || '');
  const list = Array.isArray(images) ? images : [];
  if (!out || !list.length || !S.providerAcceptsImagePathPaste(S.detectAgentType(session && session.cmd || ''))) return out;
  for (let idx = 0; idx < list.length; idx++) {
    const img = list[idx] || {};
    const label = String(img.label || `[Image #${idx + 1}]`);
    const imagePath = _terminalQueueImagePath(img);
    if (!label || !imagePath) continue;
    out = out.replace(new RegExp(_escapeRegExp(label), 'g'), S.bracketedPastePayload(S.quoteProviderPath(imagePath)));
  }
  return out;
}

function _terminalInputPlanForSession(session, text, attachments, includeEnter) {
  const agentType = S.detectAgentType(session && session.cmd || '');
  const images = S.providerAcceptsImagePathPaste(agentType)
    ? (Array.isArray(attachments) ? attachments : []).filter((attachment) => {
      const kind = String(attachment && attachment.kind || '').toLowerCase();
      const mime = String(attachment && (attachment.mimeType || attachment.mediaType || attachment.type) || '').toLowerCase();
      const name = String(attachment && (attachment.filename || attachment.name || attachment.path || attachment.file_path) || '');
      return kind === 'image' || mime.startsWith('image/') || /\.(?:png|jpe?g|gif|webp|heic|heif|bmp|tiff?)$/i.test(name);
    })
    : [];
  return S.buildTerminalQueuePlan({ text: String(text || ''), images, includeEnter: includeEnter === true });
}

// The refusal sentence for one undeliverable image, naming the label(s) and the reason so the owner
// knows what was not sent and why. `Nothing was sent.` is the promise the caller keeps -- it refuses
// BEFORE any PTY write.
function _imageUndeliverableMessage(failures) {
  const reasons = {
    label_missing: 'the prompt no longer names it',
    not_on_host: 'the image file is not on this machine',
    provider: 'this session cannot receive images',
  };
  const names = (failures || []).map((failure) => String(failure && (failure.name || failure.label) || '').replace(/^\[|\]$/g, '')).filter(Boolean);
  const named = names.length === 0 ? 'An image'
    : names.length === 1 ? names[0]
      : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
  const reason = reasons[(failures && failures[0] && failures[0].reason) || ''] || 'it could not be delivered';
  return `${named} could not be sent: ${reason}. Nothing was sent.`;
}

// Plan the in-place image pastes for ONE remote submission, or refuse it. Resolving first means a
// submission that asks for an image CTM cannot place is refused WHOLE -- nothing is typed, so the
// agent never sees a bare `[Image #N]` label with the picture silently missing.
//
//   { ok: true,  plan: null }         text carried no deliverable image (write it verbatim)
//   { ok: true,  plan: {steps,...} }  paste each run / image path in order
//   { ok: false, refusal: {...} }     an image is undeliverable; write nothing
async function _submissionImagePlanForSession(session, text, attachments, options = {}) {
  const source = String(text || '');
  const imagesDir = String((S.dbModule && S.dbModule.DEFAULT_IMAGES_DIR) || '');
  const resolution = await promptImagePathRefs.resolveSubmissionImages(source, attachments, { imagesDir, lstat: options.lstat });
  if (resolution.undeliverable.length) {
    return {
      ok: false,
      refusal: {
        error: 'image_undeliverable',
        reason: 'image_undeliverable',
        label: resolution.undeliverable[0].label,
        labels: resolution.undeliverable.map((failure) => failure.label),
        message: _imageUndeliverableMessage(resolution.undeliverable),
        retryable: false,
      },
    };
  }
  if (!resolution.images.length) return { ok: true, plan: null };
  const agentType = S.detectAgentType(session && session.cmd || '');
  if (!S.providerAcceptsImagePathPaste(agentType)) {
    return {
      ok: false,
      refusal: {
        error: 'image_undeliverable',
        reason: 'image_undeliverable',
        label: resolution.images[0].label,
        labels: resolution.images.map((image) => image.label),
        message: _imageUndeliverableMessage(resolution.images.map((image) => ({ ...image, reason: 'provider' }))),
        retryable: false,
      },
    };
  }
  // Bypass the attachment KIND filter above on purpose: these are already resolved, contained host
  // files, and a path token may name a file whose extension the filter's image list does not carry.
  const plan = S.buildTerminalQueuePlan({ text: source, images: resolution.images, includeEnter: false });
  if (!plan.substituted) {
    return {
      ok: false,
      refusal: {
        error: 'image_undeliverable',
        reason: 'image_undeliverable',
        label: resolution.images[0].label,
        labels: resolution.images.map((image) => image.label),
        message: _imageUndeliverableMessage(resolution.images.map((image) => ({ ...image, reason: 'not_on_host' }))),
        retryable: false,
      },
    };
  }
  return { ok: true, plan };
}

function _queuedImageMimeType(nameOrPath) {
  const ext = path.extname(String(nameOrPath || '')).toLowerCase();
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  if (ext === '.webp') return 'image/webp';
  if (ext === '.gif') return 'image/gif';
  return 'image/png';
}

function _memdaImagesRoot() {
  return path.resolve(S.dbModule.DEFAULT_IMAGES_DIR || '');
}

function _memdaAttachmentLabel(att, idx) {
  return String(att && att.label || `[Image #${idx + 1}]`);
}

function _memdaAttachmentFilePath(att) {
  if (!att || typeof att !== 'object') return '';
  const root = _memdaImagesRoot();
  if (!root) return '';
  const rawPath = String(att.path || att.file_path || '').trim();
  if (rawPath) {
    const resolved = path.resolve(rawPath);
    if (resolved === root || resolved.startsWith(root + path.sep)) return resolved;
  }

  const rawUrl = String(att.url || '').trim();
  const match = rawUrl.match(/\/api\/images\/file\/([^?#]+)/);
  if (match) {
    const filename = path.basename(decodeURIComponent(match[1]));
    if (filename) return path.join(root, filename);
  }

  const filename = path.basename(String(att.filename || att.name || '').trim());
  if (filename) return path.join(root, filename);
  return '';
}

async function _hydrateMemdaAttachment(att, idx) {
  if (!att || typeof att !== 'object') return null;
  let data = String(att.data || '');
  const filePath = _memdaAttachmentFilePath(att);
  let mediaType = att.mediaType || att.mimeType || '';
  if (!data && filePath) {
    try {
      const root = _memdaImagesRoot();
      const resolved = path.resolve(filePath);
      if (!root || (resolved !== root && !resolved.startsWith(root + path.sep))) return null;
      const buf = await fsp.readFile(resolved);
      mediaType = att.mediaType || att.mimeType || _queuedImageMimeType(resolved);
      data = `data:${mediaType};base64,${buf.toString('base64')}`;
    } catch {
      return null;
    }
  }
  if (!data) return null;
  return {
    type: att.type || 'image',
    name: att.name || att.filename || `image-${idx + 1}.png`,
    filename: att.filename || att.name || '',
    data,
    label: _memdaAttachmentLabel(att, idx),
    url: att.url || (att.filename ? `/api/images/file/${encodeURIComponent(att.filename)}` : ''),
    path: filePath || att.path || att.file_path || '',
    mediaType: mediaType || _queuedImageMimeType(att.filename || att.name || filePath),
    imageWidth: att.imageWidth || null,
    imageHeight: att.imageHeight || null,
    originalWidth: att.originalWidth || null,
    originalHeight: att.originalHeight || null,
    resizedForProvider: !!att.resizedForProvider,
  };
}

async function _hydrateMemdaAttachments(list) {
  const hydrated = [];
  const raw = Array.isArray(list) ? list : [];
  for (let idx = 0; idx < raw.length; idx++) {
    const att = await _hydrateMemdaAttachment(raw[idx], idx);
    if (att) hydrated.push(att);
  }
  return hydrated;
}

function _referencedImageLabels(text) {
  const labels = new Set();
  String(text || '').replace(/\[Image #\d+\]/gi, (label) => {
    labels.add(label.toLowerCase());
    return label;
  });
  return labels;
}

function _latestReferencedMemdaAttachments(history, labels) {
  if (!labels || labels.size === 0 || !Array.isArray(history)) return [];
  for (let i = history.length - 1; i >= 0; i--) {
    const msg = history[i];
    if (!msg || msg.role !== 'user' || !Array.isArray(msg.attachments) || msg.attachments.length === 0) continue;
    const matched = msg.attachments.filter((att, idx) => {
      const label = _memdaAttachmentLabel(att, idx).toLowerCase();
      return labels.has(label);
    });
    if (matched.length) return matched;
  }
  return [];
}

async function _resolveMemdaTurnAttachments(rawAttachments, text, preTurnHistory) {
  const direct = await _hydrateMemdaAttachments(rawAttachments);
  if (direct.length) return direct;
  const labels = _referencedImageLabels(text);
  if (!labels.size) return [];
  return _hydrateMemdaAttachments(_latestReferencedMemdaAttachments(preTurnHistory, labels));
}

async function _queuedMemdaAttachments(images) {
  const list = Array.isArray(images) ? images : [];
  const root = _memdaImagesRoot();
  const attachments = [];
  for (let idx = 0; idx < list.length; idx++) {
    const img = list[idx] || {};
    let data = String(img.data || '');
    const filePath = String(img.path || img.file_path || '');
    if (!data && filePath) {
      const resolved = path.resolve(filePath);
      const underImageRoot = root && (resolved === root || resolved.startsWith(root + path.sep));
      if (!underImageRoot) continue;
      try {
        const buf = await fsp.readFile(resolved);
        const mime = img.mediaType || img.mimeType || img.type || _queuedImageMimeType(resolved);
        data = `data:${mime};base64,${buf.toString('base64')}`;
      } catch {
        continue;
      }
    }
    if (!data) continue;
    attachments.push({
      type: 'image',
      name: img.name || img.filename || `image-${idx + 1}.png`,
      filename: img.filename || img.name || path.basename(filePath || ''),
      data,
      label: img.label || `[Image #${idx + 1}]`,
      path: filePath || '',
      url: img.url || (img.filename ? `/api/images/file/${encodeURIComponent(img.filename)}` : ''),
      mediaType: img.mediaType || img.mimeType || img.type || _queuedImageMimeType(filePath || img.filename || img.name),
    });
  }
  return attachments;
}

async function dispatchQueuedMemdaMessage(sessionId, text, options = {}) {
  const session = S.sessions.get(sessionId);
  if (!session || session.type !== 'memda') throw new Error('Memda session is not connected');
  const readiness = _canDispatchQueuedMemdaMessage(sessionId, { item: options && options.item, text });
  console.log(`[queue-diag] dispatchQueuedMemdaMessage session=${sessionId} ready=${readiness.ok} reason=${readiness.code || ''} busy=${!!session.abortController} text="${String(text || '').slice(0, 50)}"`);
  if (!readiness.ok) throw new Error(readiness.message || 'Memda is not ready for queued input');
  const attachments = await _queuedMemdaAttachments(options && options.item && options.item.images);
  const itemMetadata = options && options.item && options.item.metadata && typeof options.item.metadata === 'object'
    ? options.item.metadata
    : {};
  const fromSmartRoutingManager = itemMetadata.origin === 'smart-routing-manager';
  const queuedClientMessageId = (options && options.item && (
    options.item.clientMessageId || options.item.client_message_id
    || itemMetadata.clientMessageId || options.item.id
  )) || '';
  const queuedRuntimeInputId = S.submissionAck.queuedMemdaRuntimeInputId(
    options && options.item,
    (options && (options.runtimeInputId || options.runtime_input_id
      || (options.runtimeInputEnvelope && (options.runtimeInputEnvelope.inputId || options.runtimeInputEnvelope.input_id)))) || '',
  );
  await readStored.handleMemdaMessage(null, {
    type: 'memda-message',
    id: sessionId,
    text: String(text || ''),
    displayText: String((options && options.item && options.item.text) || text || ''),
    attachments,
    echoUser: true,
    source: 'queue',
    // The queue item id lets the client reconcile its pending "SENDING…" bubble with
    // the echoed real bubble (one logical message, one bubble).
    queueItemId: (options && options.item && options.item.id) || '',
    clientMessageId: queuedClientMessageId,
    runtimeInputId: queuedRuntimeInputId,
    [S.RECOVERED_DEFERRED_ADMISSION]: itemMetadata.recoveredDeferredAdmission === true,
    model: session.model_id || '',
    provider: session.model_provider || '',
    modelPinned: !!session.model_pinned,
    allowProviderFallback: !session.model_pinned,
    smartRouting: fromSmartRoutingManager ? { enabled: false, mode: 'models', source: 'manager-dispatch' } : undefined,
  });
}
function _memdaHistoryRevisionKey(session) {
  return `${String(session?.jsonlPath || '')}:${Number(session?._memdaTranscriptRevision || 0)}:${Number(session?._memdaTranscriptFileSize || 0)}`;
}

function _memdaHistoryForReadiness(session) {
  const key = _memdaHistoryRevisionKey(session);
  const current = S._memdaReadinessHistory.get(session.id);
  if (current?.key === key && Array.isArray(current.history)) return current.history;
  if (current?.key === key && current.promise) return null;
  const entry = { key, history: null, promise: null };
  entry.promise = resolveMemda._loadMemdaHistoryOffThread(session.jsonlPath).then((history) => {
    if (S._memdaReadinessHistory.get(session.id) !== entry) return null;
    entry.promise = null;
    if (history === null) {
      S._memdaReadinessHistory.delete(session.id);
      return null;
    }
    entry.history = history;
    _wakeMemdaQueueSoon(session.id, 'memda-readiness-history-loaded');
    return history;
  }, () => {
    if (S._memdaReadinessHistory.get(session.id) === entry) S._memdaReadinessHistory.delete(session.id);
    return null;
  });
  S._memdaReadinessHistory.set(session.id, entry);
  return null;
}

function _canDispatchQueuedMemdaMessage(sessionId, options = {}) {
  const session = S.sessions.get(sessionId);
  if (!session || session.type !== 'memda') {
    return {
      ok: false,
      code: 'memda_not_connected',
      reason: 'memda_not_connected',
      message: 'Memda session is not connected.',
    };
  }
  const ownerDecision = apiInstance._sessionOwnerDecision(sessionId);
  if (!ownerDecision.ok) {
    if (apiInstance._ownerDecisionInvalidRequest(ownerDecision)) {
      return {
        ok: false,
        code: 'SESSION_ID_REQUIRED',
        reason: 'SESSION_ID_REQUIRED',
        message: 'Session id is required.',
      };
    }
    apiInstance._emitOwnerMismatchDiagnostic(ownerDecision);
  }
  if (session.abortController) {
    return {
      ok: false,
      code: 'memda_busy',
      reason: 'memda_busy',
      message: 'Queued until Memda finishes the current turn.',
    };
  }

  const history = _memdaHistoryForReadiness(session);
  if (history === null) {
    return {
      ok: false,
      code: 'memda_history_deferred',
      reason: 'memda_history_deferred',
      message: 'Queued until Memda history is available.',
    };
  }
  const pendingActions = S.extractLatestPendingExternalActions(history);
  if (pendingActions.length > 0) {
    const userText = String((options.item && options.item.text) || options.text || '');
    const approvals = S.buildExternalActionApprovalsForMessage({
      history,
      userText,
      ctmSessionId: session.id,
      chatSessionId: session.chatSessionId,
      pendingActions,
    });
    const currentTurnApprovals = S.buildCurrentTurnExternalActionApprovalsForMessage({
      userText,
      ctmSessionId: session.id,
      chatSessionId: session.chatSessionId,
    });
    if (approvals.length === 0 && currentTurnApprovals.length === 0) {
      return {
        ok: false,
        code: 'memda_pending_external_action',
        reason: 'memda_pending_external_action',
        message: 'Queued prompt is blocked because Memda is waiting for an external-action approval.',
      };
    }
  }

  return { ok: true };
}

function _canRecoverQueuedMemdaSending(sessionId) {
  const session = S.sessions.get(sessionId);
  if (!session || session.type !== 'memda') {
    return {
      ok: false,
      code: 'memda_not_connected',
      reason: 'memda_not_connected',
      message: 'Memda session is not connected.',
    };
  }
  if (session.abortController) {
    return {
      ok: false,
      code: 'memda_busy',
      reason: 'memda_busy',
      message: 'Memda is still running the queued turn.',
    };
  }
  return { ok: true, code: 'memda_idle' };
}

function _wakeMemdaQueueSoon(sessionId, reason) {
  const timer = setTimeout(() => {
    try { S.queueEngine.wake(sessionId, reason || 'memda-ready'); } catch (e) {
      console.warn(`[queue] failed to wake Memda queue for ${sessionId}: ${e.message}`);
    }
  }, 0);
  if (timer && typeof timer.unref === 'function') timer.unref();
}

function broadcastQueueState(sessionId, state) {
  const session = S.sessions.get(sessionId);
  const adapter = S.detectAgentType(session?.cmd || '')
    || S.normalizeAgentType(session?.agentType || session?._providerId || session?.type || '')
    || 'unknown';
  if (S.getAgentCapabilities(adapter).structuredTranscript) {
    S.runtimeQueue.recordRuntimeQueueUpdated(S.dbModule, {
      ctmSessionId: sessionId,
      agentSessionId: session?._providerResumeId || session?._claudeSessionId || session?.agentSessionId || '',
      adapter,
      state,
    });
  }
  const payload = JSON.stringify({ type: 'queue-state', sessionId, ...state });
  for (const client of S.wss.clients) {
    if (client.readyState === 1) wsOutbound._wsSend(client, payload);
  }
}

function broadcastToSession(sessionId, session, data) {
  _recordCaptureSignal(data);
  const payload = JSON.stringify(data);
  let delivered = 0;
  for (const client of session.clients) {
    if (client.readyState === 1) {
      if (wsOutbound._wsSend(client, payload) === S.ADMISSION_RESULTS.SENT) delivered += 1;
    }
  }
  return delivered;
}

function _runtimeWorkSnapshotForSession(sessionId, options = {}) {
  let queue = null;
  try { queue = S.queueEngine.getState(sessionId) || null; } catch {}
  const state = S.runtimeWorkRegistry.snapshot(sessionId, {
    queue,
    hydrate: options.hydrate !== false,
  });
  // The client's
  // Interject/steer calls key on this, not the CTM session id: Memda's
  // activeRuns/inputQueues are keyed by runtimeTurnId (server.js resolveMemdaRuntimeTurnId
  // above), so a client sending the CTM session id as codingRunId always misses.
  const session = S.sessions.get(sessionId);
  state.runtimeTurnId = String(session?._memdaRuntimeTurnId || '');
  return state;
}

function _sendRuntimeWorkStateToSocket(ws, sessionId, reason = 'update') {
  if (ws?.readyState !== 1) return false;
  wsOutbound._wsSend(ws, JSON.stringify({
    type: 'work-state',
    id: sessionId,
    sessionId,
    reason,
    state: _runtimeWorkSnapshotForSession(sessionId),
  }));
  return true;
}

function _hydrateRuntimeGoalProjectionForSocket(ws, sessionId, reason) {
  void pdbOwner._refreshRuntimeGoalProjectionForSession(sessionId)
    .then((projection) => {
      if (projection) _sendRuntimeWorkStateToSocket(ws, sessionId, reason);
    })
    .catch((error) => {
      wsOutbound.recordSessionDiagnostic(sessionId, 'runtime-goal-projection-hydrate-failed', {
        reason,
        error: error?.message || String(error || ''),
      });
    });
}

function _broadcastRuntimeWorkState(sessionId, reason = 'update', options = {}) {
  const session = S.sessions.get(sessionId);
  if (!session) return null;
  const state = _runtimeWorkSnapshotForSession(sessionId, {
    hydrate: options.hydrate !== false,
  });
  const running = Number(state?.counts?.running || 0) > 0;
  session._memdaWorkHeartbeatUntil = S.nextMemdaHeartbeatDeadline({
    running,
    current: session._memdaWorkHeartbeatUntil,
    now: Date.now(),
    graceMs: 90_000,
    heartbeat: options.preserveHeartbeatDeadline === true,
  });
  if (options.persist !== false) {
    S.runtimeWork.recordRuntimeWorkUpdated(S.dbModule, {
      ctmSessionId: sessionId,
      agentSessionId: recordRuntime._runtimeAgentSessionIdForSession(session),
      timestamp: state.updatedAt,
      state,
    });
  }
  broadcastToSession(sessionId, session, {
    type: 'work-state',
    id: sessionId,
    sessionId,
    reason,
    state,
  });
  return state;
}

function _recordCaptureSignal(data) {
  if (!S._sessionCapture || !data || typeof data !== 'object') return;
  if (data.type === 'stream-status') return;
  try { S._sessionCapture.ingestServerMessage(data); } catch (e) { /* capture must never block UI broadcasts */ }
}
function _noteStateSyncFrameDrop(sessionId, reason, clientId) {
  if (!sessionId) return;
  if (S._stateSyncFrameDropFirstSeen.noteFirst(`${sessionId}\x00${reason}\x00${clientId || ''}`)) {
    wsOutbound.recordSessionDiagnostic(sessionId, 'frame-fanout-drop-first', { reason, clientId: String(clientId || '') });
  }
  const reported = S._stateSyncFrameDropThrottle.note(sessionId, reason);
  if (reported == null) return;
  console.warn(`[state-sync] frame fan-out drops session=${String(sessionId).slice(0, 8)} reason=${reason} count=${reported} (throttled 30s)`);
  wsOutbound.recordSessionDiagnostic(sessionId, 'frame-fanout-drops', { reason, count: reported });
}
function _tuiModesProbe(session) {
  const m = session && session._tuiModes;
  return m ? { altScreen: !!m.altScreen, appMouse: !!m.appMouse, mouseEnc: m.mouseEnc } : null;
}

// The server-owned `overlay` / `backtrack` facts on `session._tuiModes`, derived from the HEADLESS
// MIRROR on output settle. The pure classifier + the debounce timings live in
// lib/codex-provider-overlay.js; this is only the wiring: the mirror read, the codex gate, the
// liveness check and the `tui-mode` re-broadcast. The read is async and debounced, so nothing here
// runs on the synchronous output path, and `schedule()` never throws into it.
const CODEX_PROVIDER_OVERLAY_READ_MS = 800;
const _codexProviderOverlayClassifier = codexProviderOverlay.createCodexProviderOverlayClassifier({
  readScreenText: (sessionId) => getHeadless._getHeadlessTextRead(sessionId, CODEX_PROVIDER_OVERLAY_READ_MS),
  agentTypeFor: (session) => (session && session.agentType)
    || (typeof S.detectAgentType === 'function' ? S.detectAgentType((session && session.cmd) || '') : '')
    || '',
  isAlive: (session) => S.sessions.get(session.id) === session,
  applyModes: (session, modes, changed) => {
    session._tuiModes = modes;
    // Carried on change and on attach ("a reload cannot lose it"). The attach re-send lives in
    // lib/terminal-attach-geometry.js and reads the same `session._tuiModes`.
    if (changed) {
      broadcastToSession(session.id, session, {
        type: 'tui-mode', id: session.id,
        altScreen: modes.altScreen, appMouse: modes.appMouse, mouseEnc: modes.mouseEnc,
        overlay: modes.overlay || '', backtrack: modes.backtrack || '',
      });
    }
  },
});

function _scheduleCodexProviderOverlayClassify(session) {
  try {
    return _codexProviderOverlayClassifier.schedule(session);
  } catch (error) { void error; return false; }
}
function _noteMouseModeFromFrame(session, msg) {
  const mouse = msg && msg.surface && msg.surface.mouse;
  if (!mouse) return; // no surface mouse state on this frame (an older worker) -- nothing measured
  const record = S._mouseModeFlips.note(msg.sessionId, {
    tracking: mouse.tracking,
    encoding: mouse.encoding,
    tuiAppMouse: !!(session && session._tuiModes && session._tuiModes.appMouse),
    tuiMouseEnc: session && session._tuiModes ? session._tuiModes.mouseEnc : 'DEFAULT',
    agentKind: S.detectAgentType((session && session.cmd) || '') || '',
    frameKind: String(msg.kind || (msg.keyframe === true ? 'keyframe' : 'delta')),
    seq: msg.seq,
  });
  if (!record) return;
  wsOutbound.recordSessionDiagnostic(msg.sessionId, 'mouse-mode', record);
  if (record.tuiChannelWouldMiss) {
    console.warn(`[mouse-mode] session=${String(msg.sessionId).slice(0, 8)} tracking=${record.previousTracking}->${record.tracking} enc=${record.encoding} tui-mode would have MISSED it (tuiAppMouse=${record.tuiAppMouse}, first=${record.firstObservation})`);
  }
}

// Report refused delivery through the worker facade so the emitter can clear its in-flight slot.
function _postFrameUndeliverable({ sessionId, clientId, socketGeneration, seq, reason, wasKeyframe }) {
  try {
    S.headlessWorker.postMessage({
      type: 'frame-undeliverable',
      sessionId,
      clientId: String(clientId || ''),
      socketGeneration: Number(socketGeneration) || 0,
      seq: Number(seq) || 0,
      reason: String(reason || 'unknown'),
      wasKeyframe: !!wasKeyframe,
    });
  } catch (error) {
    wsOutbound._reportWorkerIpc('keyframe', error, sessionId);
  }
}
function _stripAnsiUncached(str) {
  return S.stripTerminalReplies(str)
    .replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '')   // CSI sequences: ESC [ ... letter
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '') // OSC sequences: ESC ] ... BEL/ST
    .replace(/\x1b[()][A-Z0-9]/g, '')           // Character set: ESC ( B, etc.
    .replace(/\x1b>[0-9]*[a-zA-Z]/g, '')        // Private mode: ESC > ...
    .replace(/\x1b<[a-zA-Z]/g, '')              // ESC < ...
    .replace(/\x1b=[0-9]*/g, '')                // ESC = ...
    .replace(/\x1b\s/g, '')                     // ESC space
    .replace(/\r/g, '')                         // Carriage returns
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, ''); // Other control chars
}
function stripAnsi(str) {
  const input = String(str == null ? '' : str);
  const hit = S._stripAnsiMemo.get(input);
  if (hit !== undefined) {
    // refresh LRU recency
    S._stripAnsiMemo.delete(input);
    S._stripAnsiMemo.set(input, hit);
    return hit;
  }
  const out = _stripAnsiUncached(input);
  S._stripAnsiMemo.set(input, out);
  if (S._stripAnsiMemo.size > _STRIP_ANSI_MEMO_MAX) {
    const oldest = S._stripAnsiMemo.keys().next().value;
    if (oldest !== undefined) S._stripAnsiMemo.delete(oldest);
  }
  return out;
}

// A serialized snapshot whose printable content (ANSI stripped) is all whitespace — i.e. a blank
// cleared screen. During a codex silent resume-load the headless mirror has received no PTY bytes,
// so any serialize is blank; shipping it to the client tears down the loading overlay and shows a
// blank page. Used to suppress blank snapshots while session._resumeLoading is set.
function _serializedSnapshotIsBlank(data) {
  return !stripAnsi(String(data == null ? '' : data)).trim();
}
exports._terminalTailRecord = _terminalTailRecord;
exports._normalizeTerminalTailText = _normalizeTerminalTailText;
exports._normalizeTerminalTailRows = _normalizeTerminalTailRows;
exports._terminalTailSubscribersFor = _terminalTailSubscribersFor;
exports._wsBackpressured = _wsBackpressured;
exports._sendWsJsonBounded = _sendWsJsonBounded;
exports._markStreamBehind = _markStreamBehind;
exports._sendTerminalTailPayload = _sendTerminalTailPayload;
exports._broadcastTerminalTail = _broadcastTerminalTail;
exports._broadcastTerminalTailFrame = _broadcastTerminalTailFrame;
exports._terminalTailScreenOptIns = _terminalTailScreenOptIns;
exports._wsWantsTerminalTailScreen = _wsWantsTerminalTailScreen;
exports._setTerminalTailScreenOptIn = _setTerminalTailScreenOptIn;
exports._sendTerminalTailState = _sendTerminalTailState;
exports._scheduleTerminalTailFlush = _scheduleTerminalTailFlush;
exports._flushTerminalTail = _flushTerminalTail;
exports._subscribeTerminalTail = _subscribeTerminalTail;
exports._unsubscribeTerminalTail = _unsubscribeTerminalTail;
exports._cleanupTerminalTailForWs = _cleanupTerminalTailForWs;
exports._recordQueuedSessionImageRefs = _recordQueuedSessionImageRefs;
exports.setupQueueForSession = setupQueueForSession;
exports.sendQueueItemToTerminal = sendQueueItemToTerminal;
exports._terminalQueueImagePath = _terminalQueueImagePath;
exports._escapeRegExp = _escapeRegExp;
exports._terminalQueueInputForProvider = _terminalQueueInputForProvider;
exports._terminalInputPlanForSession = _terminalInputPlanForSession;
exports._queuedImageMimeType = _queuedImageMimeType;
exports._memdaImagesRoot = _memdaImagesRoot;
exports._memdaAttachmentLabel = _memdaAttachmentLabel;
exports._memdaAttachmentFilePath = _memdaAttachmentFilePath;
exports._hydrateMemdaAttachment = _hydrateMemdaAttachment;
exports._hydrateMemdaAttachments = _hydrateMemdaAttachments;
exports._referencedImageLabels = _referencedImageLabels;
exports._latestReferencedMemdaAttachments = _latestReferencedMemdaAttachments;
exports._resolveMemdaTurnAttachments = _resolveMemdaTurnAttachments;
exports._queuedMemdaAttachments = _queuedMemdaAttachments;
exports.dispatchQueuedMemdaMessage = dispatchQueuedMemdaMessage;
exports._memdaHistoryRevisionKey = _memdaHistoryRevisionKey;
exports._memdaHistoryForReadiness = _memdaHistoryForReadiness;
exports._canDispatchQueuedMemdaMessage = _canDispatchQueuedMemdaMessage;
exports._canRecoverQueuedMemdaSending = _canRecoverQueuedMemdaSending;
exports._wakeMemdaQueueSoon = _wakeMemdaQueueSoon;
exports.broadcastQueueState = broadcastQueueState;
exports.broadcastToSession = broadcastToSession;
// Force ONE terminal-tail frame. The structured question park writes nothing to the PTY,
// so no output-driven flush would carry the new `choice.form` to the phone; the park's open/close
// calls this. Best-effort: a tail that cannot be read must never break the caller (the park has
// already opened, and the phone falls back to the screen card until the next frame).
exports.requestTerminalTailFlush = (sessionId, reason = 'question-park') => {
  _flushTerminalTail(sessionId, reason).catch(() => { /* expected: a tail read failure is reported by the tail path itself; the park must not depend on it */ });
};
exports._runtimeWorkSnapshotForSession = _runtimeWorkSnapshotForSession;
exports._sendRuntimeWorkStateToSocket = _sendRuntimeWorkStateToSocket;
exports._hydrateRuntimeGoalProjectionForSocket = _hydrateRuntimeGoalProjectionForSocket;
exports._broadcastRuntimeWorkState = _broadcastRuntimeWorkState;
exports._recordCaptureSignal = _recordCaptureSignal;
exports._noteStateSyncFrameDrop = _noteStateSyncFrameDrop;
exports._tuiModesProbe = _tuiModesProbe;
exports._scheduleCodexProviderOverlayClassify = _scheduleCodexProviderOverlayClassify;
exports._noteMouseModeFromFrame = _noteMouseModeFromFrame;
exports._postFrameUndeliverable = _postFrameUndeliverable;
exports._stripAnsiUncached = _stripAnsiUncached;
exports.stripAnsi = stripAnsi;
exports._serializedSnapshotIsBlank = _serializedSnapshotIsBlank;
exports._submissionImagePlanForSession = _submissionImagePlanForSession;
