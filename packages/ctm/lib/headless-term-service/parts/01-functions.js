const S = require('../state');
const CURSOR_STABLE_MS = 200;
const OUTPUT_QUIESCENT_MS = 100;
const RECENTLY_DESTROYED_SESSION_TTL_MS = 30000;
const RECENTLY_DESTROYED_SESSION_CAP = 512;
const PAINTED_NUDGE_MAX_MS = 500;
const STATE_SYNC_INFLIGHT_RECOVERED_THROTTLE_MS = 30000;
const STATE_SYNC_SYNC_HOLD_RETRY_MS = 16;
const APPROVAL_SCROLLBACK_ROWS = 80;
const SCROLLBACK_FP_TAIL_ROWS = 256;
const WRITE_TIMEOUT_MS = 5000;
const QUEUE_WAIT_TIMEOUT_MS = 2000;
const MAX_QUEUE_WAIT_TIMEOUT_MS = 15000;
// How many OSC 8 targets one mirror remembers, newest last, oldest dropped first.
const OSC_LINK_RING_CAPACITY = 32;



function setOpStampBuffer(shared, opTable) {
  S._opStampBuffer = shared ? new BigInt64Array(shared) : null;
  S._opTable = S._opStampBuffer ? (opTable || null) : null;
}

function _opCode(opType) {
  if (!S._opTable || !opType) return 0;
  const i = S._opTable.indexOf(opType);
  return i > 0 ? i : 0;
}

function _sid32(sessionId) {
  if (!sessionId) return 0n;
  const hex = String(sessionId).slice(0, 8);
  const n = parseInt(hex, 16);
  return Number.isFinite(n) ? BigInt(n >>> 0) : 0n;
}

// Returns the packed (sid32<<32)|opCode this call wrote (or null with no buffer)
// so the op's own finisher can compare-and-clear exactly its own stamp.
// asIntN(64, ...) is NOT cosmetic: a BigInt64Array wraps on store, so the value
// read back (and hence what compareExchange must be given) is the signed 64-bit
// one -- the unwrapped positive BigInt would never match and the clear would
// silently become a no-op.
function _stampOp(sessionId, opType) {
  if (!S._opStampBuffer) return null;
  const sid32 = _sid32(sessionId);
  const opCode = BigInt(_opCode(opType));
  const packed = BigInt.asIntN(64, (sid32 << 32n) | opCode);
  Atomics.store(S._opStampBuffer, 2, BigInt(Date.now()));
  Atomics.store(S._opStampBuffer, 3, packed);
  return packed;
}

// Compare-and-clear. Slots [2]/[3] are ONE shared pair per
// process, so an unconditional zero would erase a DIFFERENT session's op that
// stamped after this one. Clear [2] only when slot [3] still holds this op's
// own packed value.
function _clearOp(packed) {
  if (!S._opStampBuffer || packed == null) return;
  if (Atomics.compareExchange(S._opStampBuffer, 3, packed, 0n) === packed) {
    Atomics.store(S._opStampBuffer, 2, 0n);
  }
}

function postTransport(message) {
  try {
    S.postMessage(message);
    return true;
  } catch (error) {
    S.errorSink.report(`transport:${String(message?.type || 'unknown')}`, error);
    return false;
  }
}

function _pruneRecentlyDestroyedSessions(at = Date.now()) {
  for (const [sessionId, destroyedAt] of S._recentlyDestroyedSessions) {
    if (at - destroyedAt <= RECENTLY_DESTROYED_SESSION_TTL_MS) continue;
    S._recentlyDestroyedSessions.delete(sessionId);
  }
}

function _noteRecentlyDestroyedSession(sessionIdValue) {
  const sessionId = String(sessionIdValue || '');
  if (!sessionId) return;
  const at = Date.now();
  _pruneRecentlyDestroyedSessions(at);
  S._recentlyDestroyedSessions.delete(sessionId);
  S._recentlyDestroyedSessions.set(sessionId, at);
  while (S._recentlyDestroyedSessions.size > RECENTLY_DESTROYED_SESSION_CAP) {
    S._recentlyDestroyedSessions.delete(S._recentlyDestroyedSessions.keys().next().value);
  }
}

// ONE branch --
// hand the request straight to the emitter. There is no deferral left to react to: a session
// with no viewers still has a live delivery (an unknown mirror is the caller's problem, see
// case 'keyframe-req' below), and the nudge window is short-lived enough that serving a
// keyframe request during it is harmless (the nudge exit already force-keyframes; serving
// twice just costs one coalesced extra frame).
function _deliverKeyframeRequest(msg) {
  if (!S._stateSyncEmitter || !S.terminals.has(msg.sessionId)) return false;
  const serverHealAttempt = Math.max(0, Number(msg.serverHealAttempt || 0));
  const reqCtx = {
    deferIfBlank: msg.deferIfBlank === true,
    clientId: String(msg.clientId || ''),
    socketGeneration: Number(msg.socketGeneration || 0),
    requestToken: String(msg.requestToken || '').slice(0, 128),
    contentRecoveryEpoch: Math.max(0, Number(msg.contentRecoveryEpoch || 0)),
    ...(serverHealAttempt >= 1 ? { serverHealAttempt } : {}),
    // Thread the client's committed baseline seq to the emitter when the relay
    // carried a valid one; an absent haveSeq stays absent (the emitter then serves every request,
    // exactly as before).
    ...(Number.isSafeInteger(msg.haveSeq) && msg.haveSeq >= 0 ? { haveSeq: msg.haveSeq } : {}),
  };
  const delivered = S._stateSyncEmitter.onKeyframeReq(msg.sessionId, reqCtx);
  // onKeyframeReq never refuses and
  // never mutates reqCtx any more (the client-fault mark it used to clear is deleted) -- the
  // status reason is just the generic accepted/declined pair.
  const reason = delivered ? 'frame-emitter-accepted' : 'frame-emitter-declined';
  postTransport({
    type: 'keyframe-request-status',
    ...S._keyframeRequestStatusIdentity(msg),
    emitted: delivered,
    disposition: delivered ? 'emitted' : 'declined',
    reason,
    requestReason: String(msg.reason || '').slice(0, 48), // report-only
  });
  return delivered;
}
function _getScrollbackArchive() {
  if (!S._scrollbackArchive) S._scrollbackArchive = S.createScrollbackArchive();
  return S._scrollbackArchive;
}
function _setScrollbackArchiveForTests(archive) {
  S._scrollbackArchive = archive;
}
function _captureEnabled() {
  return process.env.CTM_SCROLLBACK_ARCHIVE !== '0';
}

function _rememberPendingStateSyncClient(sessionId, clientId, socketGeneration) {
  const id = String(sessionId || '');
  const client = String(clientId || '');
  if (!id || !client) return false;
  const generation = Number(socketGeneration || 0);
  const result = S.pendingStateSyncClients.remember({
    sessionId: id,
    clientId: client,
    socketGeneration: generation,
  });
  if (!result.accepted) {
    postTransport({
      type: 'state-sync-client-rejected',
      sessionId: id,
      clientId: client,
      socketGeneration: generation,
      reason: result.reason,
    });
    return false;
  }
  return true;
}

function createStallWarningRegistry(options = {}) {
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const ttlMs = Math.max(1, Number(options.ttlMs) || 300000);
  const maxEntries = Math.max(1, Number(options.maxEntries) || 1024);
  const entries = new Map();
  const counters = { removedRecovered: 0, removedDetached: 0, removedDestroyed: 0, expired: 0, overflow: 0 };
  const key = (event = {}) => `${String(event.sessionId || '')}\0${String(event.clientId || '')}\0${Number(event.socketGeneration || 0)}`;
  function prune(at = now()) {
    let removed = 0;
    for (const [identity, entry] of entries) {
      if (at - entry.lastWarnAt <= ttlMs) continue;
      entries.delete(identity);
      counters.expired += 1;
      removed += 1;
    }
    return removed;
  }
  function note(event = {}, at = now()) {
    prune(at);
    const identity = key(event);
    if (!String(event.sessionId || '') || entries.has(identity)) {
      if (entries.has(identity)) entries.get(identity).lastWarnAt = at;
      return { accepted: entries.has(identity), key: identity };
    }
    if (entries.size >= maxEntries) {
      counters.overflow += 1;
      return { accepted: false, key: identity, reason: 'warning-capacity' };
    }
    entries.set(identity, { ...event, lastWarnAt: at });
    return { accepted: true, key: identity };
  }
  function get(event = {}) { return entries.get(key(event)); }
  function detach(event = {}) {
    const removed = entries.delete(key(event));
    if (removed) counters.removedDetached += 1;
    return removed;
  }
  function deleteSession(sessionIdValue) {
    const prefix = `${String(sessionIdValue || '')}\0`;
    let removed = 0;
    for (const identity of entries.keys()) {
      if (!identity.startsWith(prefix)) continue;
      entries.delete(identity);
      removed += 1;
    }
    counters.removedDestroyed += removed;
    return removed;
  }
  function reconcile(activeKeys) {
    const active = activeKeys instanceof Set ? activeKeys : new Set();
    let removed = 0;
    for (const identity of entries.keys()) {
      if (active.has(identity)) continue;
      entries.delete(identity);
      removed += 1;
    }
    counters.removedRecovered += removed;
    return removed;
  }
  function clear() {
    entries.clear();
    for (const name of Object.keys(counters)) counters[name] = 0;
  }
  function snapshot() {
    prune();
    return { identities: entries.size, counters: { ...counters } };
  }
  return { key, get, note, detach, deleteSession, reconcile, prune, clear, snapshot };
}
// Once input is pending, unrelated provider-only revisions are still retained in the
// mirror but do not compete with the authoritative composer repaint. The next input
// revision includes their latest state; after typing stops, one bounded catch-up frame
// resumes the ordinary output cadence. This is scheduling, not output loss.
function _boundedStateSyncEnvMs(name, fallback, max) {
  const raw = String(process.env[name] ?? '').trim();
  const parsed = raw === '' ? fallback : Number(raw);
  const value = Number.isFinite(parsed) ? parsed : fallback;
  return Math.max(0, Math.min(max, value));
} // sessionId -> Set<viewerKey>
function _stateSyncViewerKey(clientId, socketGeneration) {
  return `${String(clientId || '')}:${Number(socketGeneration || 0)}`;
}
function boundedActivationResponseText(value) {
  return String(value == null ? '' : value).slice(0, 256);
} // sessionId -> { count, hiddenCount, inFlightKind, lastInFlightAgeMs, stallMs, lastReportMs }
function _noteInflightRecovered(sessionId, info) {
  if (!sessionId) return;
  const now = Date.now();
  let entry = S._inflightRecovered.get(sessionId);
  if (!entry) {
    entry = { count: 0, hiddenCount: 0, inFlightKind: '', lastInFlightAgeMs: 0, stallMs: 0, lastReportMs: null };
    S._inflightRecovered.set(sessionId, entry);
  }
  entry.count += 1;
  entry.hiddenCount += info && info.hidden ? 1 : 0;
  entry.inFlightKind = String((info && info.inFlightKind) || '');
  entry.lastInFlightAgeMs = Number((info && info.inFlightAgeMs) || 0);
  entry.stallMs = Number((info && info.stallMs) || 0);
  if (entry.lastReportMs != null && now - entry.lastReportMs < STATE_SYNC_INFLIGHT_RECOVERED_THROTTLE_MS) return;
  S.postMessage({
    type: 'state-sync-inflight-recovered',
    sessionId,
    count: entry.count,
    inFlightKind: entry.inFlightKind,
    lastInFlightAgeMs: entry.lastInFlightAgeMs,
    stallMs: entry.stallMs,
    hiddenCount: entry.hiddenCount,
  });
  entry.count = 0;
  entry.hiddenCount = 0;
  entry.lastReportMs = now;
}
function _stateSyncNudgeEnter(sessionId) {
  if (!sessionId) return;
  S._stateSyncNudgeSuppressed.add(sessionId);
  // Cancel any settle-emit already pending: it would fire mid-nudge and read the transient cols-1 mirror.
  S._stateSyncClock.clearTimer(S._stateSyncFlushTimers.get(sessionId));
  S._stateSyncFlushTimers.delete(sessionId);
  clearTimeout(S._stateSyncNudgeTimers.get(sessionId));
  const t = setTimeout(() => _stateSyncNudgeExit(sessionId), 500); // restore is ~80-200ms out; 500ms is slack
  if (typeof t.unref === 'function') t.unref();
  S._stateSyncNudgeTimers.set(sessionId, t);
}
function _stateSyncNudgeExit(sessionId) {
  if (!sessionId) return;
  clearTimeout(S._stateSyncNudgeTimers.get(sessionId));
  S._stateSyncNudgeTimers.delete(sessionId);
  S._stateSyncNudgeSuppressed.delete(sessionId);
}

function _stateSyncFramesSuppressed(sessionId) {
  if (S._stateSyncNudgeSuppressed.has(sessionId)) return true; // mid repaint-nudge (transient cols-1 mirror)
  return (S._stateSyncViewers.get(sessionId)?.size ?? 0) === 0;
}
function _stateSyncSynchronizedOutputOpen(sessionId) {
  const entry = S.terminals.get(sessionId);
  try { return !!(entry && entry.term && entry.term.modes && entry.term.modes.synchronizedOutputMode === true); } catch {}
  return false;
}
function _stateSyncMidSyncHold(sessionId) {
  if (S.STATE_SYNC_SYNC_HOLD_MAX_MS <= 0) return false; // kill switch
  const entry = S.terminals.get(sessionId);
  const inSync = _stateSyncSynchronizedOutputOpen(sessionId);
  if (!inSync) {
    if (entry) entry._syncHoldSince = 0;
    return false;
  }
  const now = S._stateSyncClock.now();
  if (!entry._syncHoldSince) entry._syncHoldSince = now;
  if ((now - entry._syncHoldSince) <= S.STATE_SYNC_SYNC_HOLD_MAX_MS) return true;
  // The cap is a recovery deadline, not permission to publish a torn buffer. Close an abandoned
  // synchronized-output envelope in the mirror first, then let the normal settled emit sample the
  // accumulated final state. A provider's eventual late ?2026l is idempotent.
  if (!entry._syncForceClosePending) {
    entry._syncForceClosePending = true;
    try {
      entry.term.write('\x1b[?2026l', () => {
        entry._syncForceClosePending = false;
        entry._syncHoldSince = 0;
        _stateSyncScheduleHeldEmit(sessionId);
      });
    } catch (error) {
      entry._syncForceClosePending = false;
      S.errorSink.report('state-sync:force-close', error, { sessionId });
    }
  }
  return true;
}

// Re-arm a short retry while a sync-block hold is active, so a held frame always ships even if no
// further writes arrive (e.g. the catch-up after an ack was held). Reuses the settle flush timer slot.
function _stateSyncScheduleHeldEmit(sessionId) {
  S._stateSyncClock.clearTimer(S._stateSyncFlushTimers.get(sessionId));
  const fire = () => {
    S._stateSyncFlushTimers.delete(sessionId);
    if (!S.terminals.has(sessionId)) return;
    if (_stateSyncFramesSuppressed(sessionId)) return;
    if (_stateSyncMidSyncHold(sessionId)) {
      S._stateSyncFlushTimers.set(sessionId, S._stateSyncClock.setTimer(fire, STATE_SYNC_SYNC_HOLD_RETRY_MS));
      return;
    }
    const flood = S._stateSyncFlood.get(sessionId);
    if (flood) flood.firstPendingAt = 0;
    S._stateSyncEmitter.setFlooding(sessionId, S._stateSyncIsFlooding(flood || {}, S._stateSyncClock.now(), {}));
    const entry = S.terminals.get(sessionId);
    const sent = S._stateSyncEmitter.onMirrorUpdated(sessionId, {
      bypassRate: true,
      echoedThroughSeq: Number(entry?.state?.echoedThroughInputSeq || 0),
      synchronizedOutputOpen: _stateSyncSynchronizedOutputOpen(sessionId),
    });
    if (sent && entry?.state) {
      entry.state.lastStateSyncEmittedInputSeq = Number(entry.state.echoedThroughInputSeq || 0);
    }
  };
  S._stateSyncFlushTimers.set(sessionId, S._stateSyncClock.setTimer(fire, STATE_SYNC_SYNC_HOLD_RETRY_MS));
}

// Called after output has been applied to the mirror. We emit on the TRAILING edge of a write burst:
// a single keystroke makes a TUI repaint that arrives as several PTY reads, so emitting on the FIRST read
// captures a half-painted screen and the rate floor then delays the read that carries the new char (the
// measured ~70ms typing lag). Instead we (re)schedule a settle-emit a few ms after writes go quiet —
// capped by settleDelay's max-wait so continuous output still streams at the ceiling rather than starving.
// `bypassRate` lets the settled frame through the emitter's floor (this debounce IS the rate limiter).
// the worker-side typing-stage stamps -- see lib/typing-worker-stages.js for why the accumulator
// lives in its own module (this file is at its file-size ratchet ceiling).
function _noteWorkerTypingStage(sessionId, interactionIds, stage, extra) {
  S._typingWorkerStages.noteWorkerTypingStage(postTransport, sessionId, interactionIds, stage, extra);
}
// The pending-ids read+check, alone, with NO allocation on the
// empty path (no object, no closure) -- callers build `extra` (if any) only after this returns
// non-null, so the overwhelming majority of calls (every refusal on a session with no in-flight
// typing interaction) pay for exactly one optional-chain field read + one length check.
function _pendingTypingInteractionIds(entry) {
  const ids = entry?.state?.pendingTypingInteractionIds;
  return ids && ids.length ? ids : null;
}
function _noteWorkerTypingStagePending(sessionId, entry, stage, extra) {
  const ids = _pendingTypingInteractionIds(entry);
  if (!ids) return;
  _noteWorkerTypingStage(sessionId, ids, stage, extra);
}
// Called from _stateSyncOnMirrorWrite/emitSettled's own early returns -- the four named gates a
// refusal can be attributed to BEFORE frame-emitter.js's emit() is ever reached (that module's
// five gates are wired via the emitter's onRefused dep below).
function _noteEmitRefusedGate(sessionId, gate) {
  const ids = _pendingTypingInteractionIds(S.terminals.get(sessionId));
  if (!ids) return;
  _noteWorkerTypingStage(sessionId, ids, 'emit-refused', { gate });
}
function _stateSyncOnMirrorWrite(sessionId, bytes, opts) {
  // A bounded destroy may finish before a delayed xterm write callback. Do not
  // let that callback recreate flood/emitter state for a retired terminal.
  if (!S._stateSyncEmitter || !S.terminals.has(sessionId)) return;
  opts = opts || {};
  if (opts.clearScrollback) S._stateSyncPendingClearScrollback.add(sessionId);
  let flood = S._stateSyncFlood.get(sessionId);
  if (!flood) { flood = {}; S._stateSyncFlood.set(sessionId, flood); }
  const now = S._stateSyncClock.now();
  S._stateSyncNoteOutput(flood, bytes, now);
  const flooding = S._stateSyncIsFlooding(flood, now, {});
  S._stateSyncEmitter.setFlooding(sessionId, flooding);
  if (!flood.firstPendingAt) flood.firstPendingAt = now; // first un-emitted write (max-wait anchor)
  const entry = S.terminals.get(sessionId);
  const interactiveEcho = Number(entry?.state?.echoedThroughInputSeq || 0)
    > Number(entry?.state?.lastStateSyncEmittedInputSeq || 0);
  const inputPriorityRemainingMs = S.STATE_SYNC_INPUT_PRIORITY_HOLD_MS > 0 && !interactiveEcho
    ? Math.max(0, S.STATE_SYNC_INPUT_PRIORITY_HOLD_MS - (now - Number(entry?.state?.lastUserInputAt || 0)))
    : 0;
  // No viewers ⇒ no frames, so a hidden busy session can't starve a viewed tab's typing --
  // and nothing is scheduled or remembered for it; gaining a viewer forces a fresh keyframe.
  if (_stateSyncFramesSuppressed(sessionId)) {
    _noteEmitRefusedGate(sessionId, S._stateSyncNudgeSuppressed.has(sessionId) ? 'nudge' : 'hidden');
    S._stateSyncClock.clearTimer(S._stateSyncFlushTimers.get(sessionId));
    S._stateSyncFlushTimers.delete(sessionId);
    flood.firstPendingAt = 0;
    return;
  }
  let delay = S._stateSyncSettleDelay(flood, now, {
    settleMs: S.STATE_SYNC_SETTLE_MS,
    minIntervalMs: S.STATE_SYNC_FRAME_MIN_MS,
    maxIntervalMs: S.STATE_SYNC_FRAME_MAX_MS,
    flooding,
    interactive: interactiveEcho,
    interactiveSettleMs: S.STATE_SYNC_INPUT_SETTLE_MS,
    interactiveMaxWaitMs: S.STATE_SYNC_INPUT_MAX_WAIT_MS,
  });
  if (opts.synchronizedOutput && !opts.completedSynchronizedOutput
      && S.STATE_SYNC_SYNC_SETTLE_MS > 0) {
    delay = Math.min(S.STATE_SYNC_FRAME_MAX_MS, Math.max(delay, S.STATE_SYNC_SYNC_SETTLE_MS));
  }
  if (inputPriorityRemainingMs > 0) {
    delay = Math.max(delay, inputPriorityRemainingMs);
  }
  const emitSettled = () => {
    S._stateSyncFlushTimers.delete(sessionId);
    // Re-check suppression at FIRE time: a settle-emit scheduled just before a repaint-nudge (or before
    // the session lost its last viewer) must not emit a frame at the now-transient mirror dims.
    if (_stateSyncFramesSuppressed(sessionId)) {
      _noteEmitRefusedGate(sessionId, S._stateSyncNudgeSuppressed.has(sessionId) ? 'nudge' : 'hidden');
      return;
    }
    // Mid ?2026 sync block: the TUI marked this buffer state as not-for-display — don't ship it.
    // Keep the pending window open and retry shortly (the ?2026l chunk also re-schedules).
    if (_stateSyncMidSyncHold(sessionId)) {
      _noteEmitRefusedGate(sessionId, 'sync-hold');
      _stateSyncScheduleHeldEmit(sessionId);
      return;
    }
    flood.firstPendingAt = 0; // this emit clears the pending window
    if (S.terminals.has(sessionId)) {
      S._stateSyncEmitter.setFlooding(sessionId, S._stateSyncIsFlooding(flood, S._stateSyncClock.now(), {}));
      const clearScrollback = S._stateSyncPendingClearScrollback.delete(sessionId);
      const currentEntry = S.terminals.get(sessionId);
      const offeredEchoSeq = Number(currentEntry?.state?.echoedThroughInputSeq || 0);
      _noteWorkerTypingStagePending(sessionId, currentEntry, 'emit-offered', { offeredEchoSeq });
      const sent = S._stateSyncEmitter.onMirrorUpdated(sessionId, {
        bypassRate: true,
        clearScrollback,
        echoedThroughSeq: offeredEchoSeq,
        synchronizedOutputOpen: _stateSyncSynchronizedOutputOpen(sessionId),
      });
      if (sent && currentEntry?.state) {
        currentEntry.state.lastStateSyncEmittedInputSeq = Number(
          currentEntry.state.echoedThroughInputSeq || 0
        );
        // A frame actually shipped for these interactions -- clear only the ids whose echo it
        // covers; a LATER refusal (a different write's gate) never double-attributes.
        currentEntry.state.pendingTypingInteractionIds = S._typingWorkerStages.noteFramePostedForEchoed(postTransport, sessionId, currentEntry, offeredEchoSeq);
      }
    }
  };
  S._stateSyncClock.clearTimer(S._stateSyncFlushTimers.get(sessionId));
  if (delay <= 0) {
    emitSettled();
    return;
  }
  S._stateSyncFlushTimers.set(sessionId, S._stateSyncClock.setTimer(emitSettled, delay));
}
function _stateSyncReset(sessionId) {
  if (!S._stateSyncEmitter) return;
  S._stateSyncClock.clearTimer(S._stateSyncFlushTimers.get(sessionId));
  S._stateSyncFlushTimers.delete(sessionId);
  S._stateSyncFlood.delete(sessionId);
  S._stateSyncPendingClearScrollback.delete(sessionId);
  _stateSyncNudgeExit(sessionId); // clear any pending repaint-nudge suppression + timer
  S._stateSyncEmitter.reset(sessionId);
}

function _destroySessionState(sessionId) {
  _stateSyncReset(sessionId);
  S._stateSyncViewers.delete(sessionId);
  S._stalledSessionWarnings.deleteSession(sessionId);
  S._gateMissLog.delete(sessionId);
  S._writeStallCounts.delete(sessionId);
  const prefix = `${String(sessionId || '')}\0`;
  for (const key of S._cursorNormalizationDiagnosticAt.keys()) {
    if (key.startsWith(prefix)) S._cursorNormalizationDiagnosticAt.delete(key);
  }
}

function getOrCreate(sessionId, cols = 120, rows = 30, outputEpoch = '') {
  let entry = S.terminals.get(sessionId);
  if (!entry) {
    const term = new S.Terminal({
      cols,
      rows,
      // MIRROR_FOREGROUND_ROWS (2000 today), not
      // MAX_SNAPSHOT_SCROLLBACK_ROWS -- rows beyond the mirror are served by the
      // on-disk archive top-up at activation, which is what made this flip safe.
      scrollback: S.MIRROR_FOREGROUND_ROWS,
      allowProposedApi: true,
    });
    // Ignore OSC 8 hyperlinks for RENDERING: xterm gives a link cell an implied underline that
    // serialize() and the cell codec flatten into a plain SGR 4 (Codex wraps every URL character in
    // its own link, so every URL became a permanent underline). URLs stay clickable through the
    // browser's WebLinksAddon text detection. The browser terminal registers the same handler.
    //
    // The handler still returns true
    // (cell rendering and row digests are byte-for-byte unchanged), but it now ALSO records the
    // target of each non-empty OSC 8 open into a per-terminal ring (capacity OSC_LINK_RING_CAPACITY,
    // oldest dropped) so the viewport read can report the hyperlinks inside the visible grid. The
    // entry object is created just below; the closure only reads it once parsing has begun.
    term.parser.registerOscHandler(8, (data) => {
      try {
        const payload = String(data == null ? '' : data);
        const separator = payload.indexOf(';');
        const uri = separator >= 0 ? payload.slice(separator + 1) : '';
        if (uri && entry && Array.isArray(entry.oscLinks)) {
          const active = term.buffer.active;
          entry.oscLinks.push({
            uri,
            absRow: active.baseY + active.cursorY,
            // Tag the ring entry with the buffer it was recorded in, so a
            // `?1049l` round trip does not discard still-valid normal-buffer links and the viewport read
            // can return only the entries belonging to the buffer it is reading.
            buffer: active.type === 'alternate' ? 'alternate' : 'normal',
          });
          if (entry.oscLinks.length > OSC_LINK_RING_CAPACITY) entry.oscLinks.shift();
        }
      } catch { /* expected: link recording is best-effort and must never disturb parsing/digests */ }
      return true;
    });
    const serialize = new S.SerializeAddon();
    term.loadAddon(serialize);
    // The painted rows of this session survive a host restart: the recorder loads the session's durable log at creation.
    const { paintedLog, painted } = _createPaintedRecorder(sessionId);
    entry = {
      term,
      serialize,
      // The OSC 8 target ring (see the handler above). Read-only for rendering.
      oscLinks: [],
      captureHandle: null, // set below, once `entry` exists for attachCapture's isSuppressed closure to read
      // Painted-row recorder (lib/painted-row-recorder.js): rows that leave the top of a fullscreen app's screen.
      painted, paintedLog, paintedRowCache: null, paintedErrors: 0,
      // The repaint-nudge bracket the
      // painted-row recorder must not observe. `paintedNudge` is null | { phase: 'open' | 'exit', at, writes }
      // -- set by `case 'resize'` when the nudge carries a `nudge` field, and cleared by _paintedNudgeAllows when
      // the app's own post-exit repaint arrives (phase 'exit', writes > 0, src 'settled') or the 500 ms bound
      // expires. `paintedNudgeSkipped` counts the observations the gate refused; mirror-status reports it.
      paintedNudge: null, paintedNudgeSkipped: 0,
      // Stamped alongside captureHandle below, the exact
      // negation of the `enabled` value passed to attachCapture -- never re-derive it per
      // step by re-reading CTM_SCROLLBACK_ARCHIVE, this is the one place that reads it.
      captureDisabled: false,
      // True while a SEEDED feed (msg.seed === true, restore replaying a
      // session's own already-archived scrollback back into a fresh mirror) is in flight.
      // Set/cleared around the write in enqueueWrite(), never before the write starts and
      // never before its completion callback -- onTrim fires synchronously mid-write, and
      // one seeded write can span several trims. See lib/scrollback-archive-capture.js's
      // isSuppressed doc for why this exists (restore-storm perf regression + archive
      // duplication, both from re-capturing replayed rows under new absolute indices).
      captureSuppressed: false,
      // True only while deliberate shrink trims rows already archived in bulk.
      captureBenignSuppression: false,
      // Seeded history is useful for display but is not provider readiness evidence. This second,
      // scrollback-free terminal receives only post-seed PTY bytes so a composer restored by CTM
      // cannot become "live" merely because an unrelated status byte arrived later.
      liveEvidenceTerm: null,
      state: {
        cursorY: -1, cursorX: -1,
        lastCursorMoveAt: 0,
        lastOutputAt: 0,
        nextDirectApprovalScanAt: 0,
        // Phase 3 verification: set by main thread after it fires a keystroke;
        // worker skips emitting approval-alert while this is in the future.
        verifyUntil: 0,
        // Phase 3 cooldown: set when verification fails; skip all detection
        cooldownUntil: 0,
        seedBytes: 0,
        liveBytesSinceSeed: 0,
        pendingInputSeq: 0,
        pendingInputBlockedBySyncSeq: 0,
        echoedThroughInputSeq: 0,
        lastStateSyncEmittedInputSeq: 0,
        lastUserInputAt: 0,
        mutationSeq: 0,
        lastFeedAt: 0,
        liveOutputSeq: 0,
        outputEpoch: String(outputEpoch || ''),
        // The mirror's pending typing-interaction ids -- see lib/typing-worker-stages.js.
        pendingTypingInteractionIds: [],
        // Set by 'note-input', cleared by the next non-seed 'feed' --
        // arms the ONE worker-received stamp for whatever accumulated since the last feed.
        typingIdsAwaitingFeed: false,
      },
    };
    S.terminals.set(sessionId, entry);
    // Capture rows as they leave this mirror into the archive, losslessly.
    // Hooks xterm.js's buffer directly -- never lib/state-sync/frame-emitter.js, which
    // deliberately elides rows past scrollOutMax for the client frame only. Attached
    // after `entry` is set so `isSuppressed` can read `entry.captureSuppressed` live.
    const captureIsEnabled = _captureEnabled();
    entry.captureHandle = S.attachCapture(term, sessionId, _getScrollbackArchive(), {
      enabled: captureIsEnabled,
      isSuppressed: () => entry.captureSuppressed,
      isBenignSuppression: () => entry.captureBenignSuppression,
      // This module runs in the PTY pool process, which cannot `require('../db')` --
      // forward over the existing postTransport -> pool 'headless-message' -> server.js
      // headlessWorker 'message' IPC path (same one 'write-stall' already uses) instead of
      // reaching for a DB handle directly.
      recordDiagnostic: (event, details) => postTransport({ type: event, ...details }),
    });
    entry.captureDisabled = !captureIsEnabled;
    // Permanent diagnostic, never a heal -- see lib/mirror-alt-enter-observer.js.
    entry.altEnterObserver = S.attachAltEnterObserver(term, {
      sessionId,
      isSeeded: () => entry.seeded === true,
      recordDiagnostic: (event, details) => postTransport({ type: event, ...details }),
    });
    entry.modeProbe = S.attachMirrorModeProbe(term, { sessionId, entry, post: postTransport });
    // An alternate-buffer switch (?1049h / ?1049l) replaces the whole
    // drawn screen, so an OSC 8 target recorded on the buffer being LEFT may describe rows that are no
    // longer shown. xterm surfaces the switch as `buffer.onBufferChange`. Ring entries are tagged with
    // the buffer they were recorded in (see the handler above), so on ENTERING the alternate buffer we
    // drop only the stale alternate-tagged entries and keep the normal-buffer ones -- they are still
    // drawn on the normal screen, which a later `?1049l` reveals. The viewport read returns only the
    // entries tagged with the buffer it is reading. This reads the ring only -- it never writes a cell,
    // so row digests and the frame emitter are unaffected.
    try {
      const bufferChange = term.buffer.onBufferChange(() => {
        const active = term.buffer.active;
        if (active && active.type === 'alternate' && Array.isArray(entry.oscLinks)) {
          for (let i = entry.oscLinks.length - 1; i >= 0; i -= 1) {
            if (entry.oscLinks[i].buffer === 'alternate') entry.oscLinks.splice(i, 1);
          }
        }
      });
      entry.bufferChangeObserver = bufferChange && typeof bufferChange.dispose === 'function' ? bufferChange : null;
    } catch { /* expected: a private-layout change must never fail mirror creation */ }
    entry.rawTrimTotal = 0; // see lib/state-sync/mirror-raw-trim-tracker.js
    S._mirrorRawTrim.attachRawTrimFallback(entry, S.assertTrimHookReachable);
    const pendingClients = S.pendingStateSyncClients.take(sessionId);
    for (const client of pendingClients) {
      S._stateSyncEmitter.noteClientAttached(sessionId, client.clientId, {
        socketGeneration: client.socketGeneration,
      });
    }
  }
  return entry;
}

function _ensureLiveEvidenceTerm(entry) {
  if (!entry || entry.liveEvidenceTerm) return entry?.liveEvidenceTerm || null;
  entry.liveEvidenceTerm = new S.Terminal({
    cols: Math.max(1, Number(entry.term?.cols) || 120),
    rows: Math.max(1, Number(entry.term?.rows) || 30),
    scrollback: 0,
    allowProposedApi: true,
  });
  return entry.liveEvidenceTerm;
}

async function _writeLiveEvidence(entry, data) {
  const term = _ensureLiveEvidenceTerm(entry);
  if (!term) return;
  if (_writeHeadlessSync({ term }, data)) return;
  await new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve();
    }, WRITE_TIMEOUT_MS);
    term.write(data, () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    });
  });
}

/**
 * Snapshot the current cursor position; update stability timestamps.
 * Called after each feed. Returns the state object.
 */
function _trackCursor(entry) {
  const now = Date.now();
  const buf = entry.term.buffer.active;
  const y = buf.cursorY;
  const x = buf.cursorX;
  const s = entry.state;
  if (s.cursorY !== y || s.cursorX !== x) {
    s.cursorY = y;
    s.cursorX = x;
    s.lastCursorMoveAt = now;
  }
  s.lastOutputAt = now;
  return s;
}

/**
 * Phase 1 temporal gate: cursor stable, output quiescent.
 */
function _temporalGateOk(state) {
  const now = Date.now();
  const cursorAge = now - state.lastCursorMoveAt;
  const outputAge = now - state.lastOutputAt;
  return cursorAge >= CURSOR_STABLE_MS && outputAge >= OUTPUT_QUIESCENT_MS;
}

/**
 * Full gate check — combines Phase 1 temporal + Phase 2 structural +
 * Phase 3 cooldown. Returns { ok, reason }.
 *
 * The order matters for debugging: cheap checks first.
 */
function _gateApproval(entry, _text) {
  const { state, term } = entry;
  const now = Date.now();

  // Phase 3: cooldown after verification failure
  if (state.cooldownUntil > now) {
    return { ok: false, reason: 'cooldown' };
  }

  // Phase 3: in the verification window from a previous keystroke — skip
  if (state.verifyUntil > now) {
    return { ok: false, reason: 'verify-window' };
  }

  // Phase 1: temporal gate (note: temporal is a SOFT signal — we still
  // require structural widget detection below, so temporal failure alone
  // doesn't reject; we log it as a signal)
  // TEMPORAL IS DISABLED IN RECHECK PATH because the recheck fires on a
  // timer with no fresh output — both ages would always pass. Keep the
  // temporal check advisory only; structural is the primary gate.
  // const temporalOk = _temporalGateOk(state);

  // Phase 1+2: structural widget validation. Requires alt-screen active,
  // "1. Yes" in bottom rows, widget-like formatting (color or ❯).
  const widget = S.validateWidget(term);
  if (!widget.valid) {
    return { ok: false, reason: `widget:${widget.reason}` };
  }

  return { ok: true, reason: 'ok' };
} // sessionId -> { reason -> lastLoggedAt }
function _debugLinesFromText(text) {
  return String(text || '')
    .split('\n')
    .filter(l => l.trim())
    .slice(-3)
    .map(l => l.trim().slice(0, 80));
}

function _logGateMiss(sessionId, reason, details = {}) {
  const now = Date.now();
  let bySession = S._gateMissLog.get(sessionId);
  if (!bySession) { bySession = new Map(); S._gateMissLog.set(sessionId, bySession); }
  const last = bySession.get(reason) || 0;
  if (now - last < 10000) return;
  bySession.set(reason, now);
  // Emit a diagnostic to the main thread — main thread logs with session tag
  S.postMessage({
    type: 'gate-miss',
    sessionId,
    reason,
    source: details.source || 'realtime',
    providerId: details.providerId || null,
    rawDetected: !!details.rawDetected,
    rawText: details.rawText || null,
    debugLines: details.debugLines || _debugLinesFromText(details.rawText || ''),
  });
}

function _approvalOutputHasHint(text) {
  if (!text) return false;
  return /do you want|proceed|approve|approval|permission|allow|\byes\b|\bno\b|run this command|bash|edit|tool use|❯|1\.\s*yes|2\.\s*no/i.test(String(text));
}
function getVisibleText(term) {
  const buf = term.buffer.active;
  const lines = [];
  const start = Math.max(0, buf.viewportY - APPROVAL_SCROLLBACK_ROWS);
  const end = buf.viewportY + term.rows;
  for (let i = start; i < end; i++) {
    const line = buf.getLine(i);
    if (line) lines.push(line.translateToString(true));
  }
  return lines.join('\n');
}

// Full-buffer read (scrollback + viewport) for measurement-window-honesty callers that must
// prove ABSENCE, not just absence-from-a-window. `getVisibleText`'s 80-row scrollback cap is
// sized for approval-prompt scanning (a bounded, cheap, "is there a menu near the bottom"
// check); it is the wrong tool for "does this terminal contain X anywhere" — a long answer
// (or an answer followed by more output) can scroll past 80 rows on a perfectly healthy
// terminal, and a window-bounded scan reading that as "absent" fabricates a false verdict.
// Do NOT change APPROVAL_SCROLLBACK_ROWS or getVisibleText for this — they stay exactly as
// sized for their existing callers; this is a parallel, wider reader for a different question.
function getFullText(term) {
  const buf = term.buffer.active;
  const lines = [];
  for (let i = 0; i < buf.length; i++) {
    const line = buf.getLine(i);
    if (line) lines.push(line.translateToString(true));
  }
  return lines.join('\n');
}

function getViewportText(term) {
  const buf = term.buffer.active;
  const lines = [];
  const start = buf.viewportY;
  const end = buf.viewportY + term.rows;
  for (let i = start; i < end; i++) {
    const line = buf.getLine(i);
    if (line) lines.push(line.translateToString(true));
  }
  return lines.join('\n');
}

// Fingerprint of the visible grid at the terminal's CURRENT dims. Shared by the
// `serialize` and `fingerprint` ops so a snapshot can carry its own content fp and
// the client can skip a destructive re-render when its buffer already matches.
function viewportFingerprint(term) {
  const buf = term.buffer.active;
  const rows = term.rows;
  const start = buf.viewportY;
  const rowStrings = [];
  for (let i = 0; i < rows; i++) {
    const line = buf.getLine(start + i);
    rowStrings.push(line ? line.translateToString(true) : '');
  }
  const scrollbackLen = Math.max(0, buf.length - rows);
  // Bounded recent-scrollback CONTENT tail (the rows just above the viewport) so an in-place
  // stranded fragment baked into history is detected even when the viewport + row count match.
  // Bounded to keep the cost low; MUST match the client's window (terminal-reconciler.js).
  const tail = [];
  const tailStart = Math.max(0, start - SCROLLBACK_FP_TAIL_ROWS);
  for (let i = tailStart; i < start; i++) {
    const line = buf.getLine(i);
    tail.push(line ? line.translateToString(true) : '');
  }
  return S.fingerprintRows(rowStrings, { cols: term.cols, rows, scrollbackLen, scrollbackTail: tail });
} // sessionId -> count

function _writeHeadlessSync(entry, data) {
  const core = Buffer.byteLength(String(data || '')) <= 64 * 1024 && entry && entry.term && entry.term._core;
  if (!core || typeof core.writeSync !== 'function') return false;
  try {
    // @xterm/headless exposes this only on the internal core object. Option B needs the mirror updated
    // before the next 16ms frame deadline; the public async write callback can lag far behind that.
    core.writeSync(data);
    return true;
  } catch {
    return false;
  }
}

function _stateSyncDataCompletesSynchronizedOutput(sessionId, data) {
  return String(data || '').includes('\x1b[?2026l')
    && !_stateSyncSynchronizedOutputOpen(sessionId);
}

function enqueueWrite(sessionId, data, { onApplied, seed = false, seedAligned = false } = {}) {
  const entry = getOrCreate(sessionId);
  const prev = S.writeQueues.get(sessionId) || Promise.resolve();
  const next = prev.then(() => new Promise(resolve => {
    const synchronizedOutput = S._stateSyncDataHasSynchronizedOutput(data);
    const clearScrollback = S._stateSyncDataClearsScrollback(data);
    if (clearScrollback) entry._recentScrollbackClearAt = Date.now();
    // Suppress archive capture for the duration of a SEEDED (restore-replay)
    // write -- onTrim fires synchronously mid-write, so this must be set BEFORE the
    // write call, not before some later "looks done" point, and cleared only once the
    // write has actually completed (sync-success branch below, the async term.write
    // callback, or the stall-timeout fallback) -- never eagerly, since a single seeded
    // write can span several trims. Writes for one session are strictly serialized via
    // `writeQueues`, so at most one write (and one suppression window) is ever in
    // flight per session at a time.
    //
    // A seeded write only suppresses capture when it is NOT known-aligned.
    // server.js's _probeHydrationAlignment sets `seedAligned: true` on every 'feed'
    // message of a replay it verified is contiguous with the archive's own history
    // (scrollback-archive-capture.js's onTrim/captureBulkTrim then archive the overflow
    // under its true absolute index instead of dropping it -- see that module's "WHICH
    // ROWS" comment for why this is loss-free, not just permitted). Any other seeded
    // write -- misaligned, probe-failed, or the flag off -- keeps today's suppression;
    // `seedAligned` defaults false so every caller that does not pass it explicitly
    // (direct handleMessage callers in tests, for one) gets exactly today's behavior.
    if (seed) entry.captureSuppressed = !seedAligned;
    entry._probeSeedWrite = !!seed; if (seed) entry.seeded = true; // Sticky once true, read by the alt-enter observer's isSeeded()
    // `data` here is exactly what the mirror term is about to be written -- the
    // unstripped chunk (splitMirrorAndBrowserChunks(...).mirror for a legacy
    // in-process pty, or the raw PTY chunk for a hosted one). Feed the same bytes to the
    // capture handle's tiny CSI-final tail tracker so a later blank-burst diagnostic can
    // report what CSI sequence immediately preceded it.
    entry.captureHandle?.noteOutputTail(data);
    // Shared completion body for both the sync and async write paths below.
    // The session's first line is only reachable until the mirror's buffer overflows
    // once -- xterm evicts before it fires onTrim, so the trim hook can never see it. Poll
    // for "buffer just reached capacity" here, at write COMPLETION (the first point the
    // parser has actually applied the bytes), while the suppression flag is still set so a
    // seeded restore-replay is excluded: for a seeded write, this runs only
    // AFTER seedPushOutSequence() has scrolled the seed's own rows into scrollback -- still
    // under the seed's suppression window, still before captureSuppressed clears.
    function finishWrite() {
      entry.captureHandle?.noteWriteComplete();
      // The app's repaint at the restored width is the event that closes the nudge bracket. Count the
      // mirror writes applied after `nudge:'exit'` so the settled observe below can tell them from the pre-exit
      // screen (a seeded restore replay is never the app's repaint, hence `!seed`).
      if (!seed && entry.paintedNudge && entry.paintedNudge.phase === 'exit') entry.paintedNudge.writes += 1;
      if (!seed) _observePaintedSettled(sessionId, entry);
      if (seed) entry.captureSuppressed = false;
      if (typeof onApplied === 'function') onApplied(entry);
      _stateSyncOnMirrorWrite(sessionId, (data && data.length) || 0, {
        synchronizedOutput,
        completedSynchronizedOutput: _stateSyncDataCompletesSynchronizedOutput(sessionId, data),
        clearScrollback,
      });
      resolve();
    }
    if (_writeHeadlessSync(entry, data)) {
      if (seed) S.applySeedPushOut(entry.term, finishWrite); else finishWrite();
      return;
    }
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      if (seed) entry.captureSuppressed = false;
      const count = (S._writeStallCounts.get(sessionId) || 0) + 1;
      S._writeStallCounts.set(sessionId, count);
      postTransport({ type: 'write-stall', sessionId, count, timeoutMs: WRITE_TIMEOUT_MS });
      resolve();
    }, WRITE_TIMEOUT_MS);
    entry.term.write(data, () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (seed) S.applySeedPushOut(entry.term, finishWrite); else finishWrite();
    });
  }));
  // Periodically reset the promise chain to prevent unbounded growth.
  // After the write completes, replace the chain with a fresh resolved promise.
  const reset = next.then(() => {
    if (S.writeQueues.get(sessionId) === reset) S.writeQueues.set(sessionId, Promise.resolve());
  });
  S.writeQueues.set(sessionId, reset);
  return next;
}
function normalizeQueueWaitTimeoutMs(value) { return Number.isFinite(Number(value)) ? Math.max(0, Math.min(MAX_QUEUE_WAIT_TIMEOUT_MS, Number(value))) : QUEUE_WAIT_TIMEOUT_MS; }

async function _awaitQueueBounded(sessionId, timeoutMs = QUEUE_WAIT_TIMEOUT_MS) {
  const startedAtMs = Date.now();
  const queue = S.writeQueues.get(sessionId);
  if (!queue) return { queueWaitMs: 0, writesPending: false };
  const boundedTimeoutMs = normalizeQueueWaitTimeoutMs(timeoutMs);
  let timer;
  const timeoutPromise = boundedTimeoutMs === 0 ? new Promise(() => {}) /* 0 = no deadline: no timer */ : new Promise(resolve => {
    timer = setTimeout(() => resolve(true), boundedTimeoutMs);
  });
  const writesPending = await Promise.race([
    Promise.resolve(queue).then(() => false),
    timeoutPromise,
  ]);
  if (timer) clearTimeout(timer);
  return { queueWaitMs: Date.now() - startedAtMs, writesPending };
}

// A session's painted-row recorder over its durable log (loaded at construction). Built at create and again by
// 'painted-reopen' after an aborted handoff released it ('painted-seal').
function _createPaintedRecorder(sessionId) {
  const paintedLog = S.paintedRowStoreEnabled() ? S._getPaintedRowStore().open(sessionId) : null;
  const painted = S.createPaintedRowRecorder({ maxRows: S.MIRROR_FOREGROUND_ROWS, store: paintedLog, traceMax: S.PAINTED_TRACE_MAX, report: (where, error) => S.errorSink.report(where, error, { sessionId }) });
  return { paintedLog, painted };
}

function _stateSyncMapIdentity(value) {
  if (!value || typeof value !== 'object') return '';
  try {
    const keys = Object.keys(value).sort((left, right) => Number(left) - Number(right));
    if (!keys.length) return '';
    return JSON.stringify(keys.map((key) => {
      const item = value[key];
      if (!item || typeof item !== 'object') return [key, item];
      return [key, Object.keys(item).sort().map((name) => [name, item[name]])];
    }));
  } catch {
    return null;
  }
}

function _stateSyncLineSource(line) {
  const source = line && line._line;
  if (!source || !(source._data instanceof Uint32Array)) return null;
  const combined = _stateSyncMapIdentity(source._combined);
  const extended = _stateSyncMapIdentity(source._extendedAttrs);
  if (combined === null || extended === null) return null;
  return {
    source,
    combined,
    extended,
    wrapped: source.isWrapped === true,
  };
}

function _stateSyncPackedEqual(current, prior) {
  const data = current && current.source && current.source._data;
  const expected = prior && prior.bytes;
  if (!(data instanceof Uint32Array) || !Buffer.isBuffer(expected)
      || data.byteLength !== expected.byteLength
      || current.combined !== prior.combined
      || current.extended !== prior.extended
      || current.wrapped !== prior.wrapped) return false;
  // Buffer.equals performs the exact byte comparison in native code. The previous
  // per-Uint32 JavaScript loop made every unchanged wide row consume the server's
  // main thread and could push the 42x156 one-row-update p95 above 2ms under load.
  const bytes = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  return bytes.equals(expected);
}

// PTY reads split one paint, so the screen after the first read is half-painted and the recorder would adopt it:
// observe on the trailing edge (the same quiet as the settled frame), and read the sync mode when it fires.
function _observePaintedSettled(sessionId, entry) {
  clearTimeout(entry.paintedTimer);
  /* deadline-exempt: trailing 8 ms observe debounce, re-armed per write, cleared on destroy */
  entry.paintedTimer = setTimeout(() => {
    entry.paintedTimer = null;
    if (S.terminals.get(sessionId) !== entry) return;
    _observePainted(sessionId, entry, _stateSyncSynchronizedOutputOpen(sessionId), 'settled');
  }, S.STATE_SYNC_SETTLE_MS);
}

// The one gate every painted-row observation passes. The recorder is never shown the mirror
// while a repaint nudge is open -- the nudge's cols-1 detour is not a real width change. Returns false to skip
// (and count) the observation; true to record it and close the gate.
function _paintedNudgeAllows(entry, src, now = Date.now()) {
  const n = entry.paintedNudge;
  if (!n) return true;
  if (now - n.at >= PAINTED_NUDGE_MAX_MS) { entry.paintedNudge = null; return true; }   // bound: a lost exit can never stop recording
  if (n.phase === 'exit' && n.writes > 0 && src === 'settled') { entry.paintedNudge = null; return true; } // close: the app repainted at the restored width
  entry.paintedNudgeSkipped = (Number(entry.paintedNudgeSkipped) || 0) + 1;
  return false;
}

function _observePainted(sessionId, entry, synchronizedOutputOpen, src) { // `src` is diagnostics only: it labels the sampling point ('frame' / 'settled') on the recorder's sample trace
  if (!_paintedNudgeAllows(entry, src)) return;   // The gate is the first statement, so no path reaches the recorder inside the bracket
  S._observePaintedRows(entry, { synchronizedOutputOpen, src, syncActual: _stateSyncSynchronizedOutputOpen(sessionId), rowOf: _stateSyncCachedRow, sameRow: _stateSyncRowUnchanged, report: (error) => S.errorSink.report('painted-rows:observe', error, { sessionId }) });
}

function _stateSyncRowUnchanged(line, prior) { // a cheap packed-cell compare against a cached row, never serializes
  const current = _stateSyncLineSource(line);
  return !!current && _stateSyncPackedEqual(current, prior);
}

function _stateSyncCachedRow(line, cols, prior) {
  const current = _stateSyncLineSource(line);
  if (current && _stateSyncPackedEqual(current, prior)) {
    return { ansi: prior.ansi, digest: prior.digest, cache: prior };
  }
  const row = S.serializeRowState(line, cols);
  if (!current) return { ...row, cache: null };
  return {
    ...row,
    cache: {
      bytes: Buffer.from(Buffer.from(
        current.source._data.buffer,
        current.source._data.byteOffset,
        current.source._data.byteLength,
      )),
      combined: current.combined,
      extended: current.extended,
      wrapped: current.wrapped,
      ansi: row.ansi,
      digest: row.digest,
    },
  };
}
exports.setOpStampBuffer = setOpStampBuffer;
exports._opCode = _opCode;
exports._sid32 = _sid32;
exports._stampOp = _stampOp;
exports._clearOp = _clearOp;
exports.postTransport = postTransport;
exports._pruneRecentlyDestroyedSessions = _pruneRecentlyDestroyedSessions;
exports._noteRecentlyDestroyedSession = _noteRecentlyDestroyedSession;
exports._deliverKeyframeRequest = _deliverKeyframeRequest;
exports._getScrollbackArchive = _getScrollbackArchive;
exports._setScrollbackArchiveForTests = _setScrollbackArchiveForTests;
exports._captureEnabled = _captureEnabled;
exports._rememberPendingStateSyncClient = _rememberPendingStateSyncClient;
exports.createStallWarningRegistry = createStallWarningRegistry;
exports._boundedStateSyncEnvMs = _boundedStateSyncEnvMs;
exports._stateSyncViewerKey = _stateSyncViewerKey;
exports.boundedActivationResponseText = boundedActivationResponseText;
exports._noteInflightRecovered = _noteInflightRecovered;
exports._stateSyncNudgeEnter = _stateSyncNudgeEnter;
exports._stateSyncNudgeExit = _stateSyncNudgeExit;
exports._stateSyncFramesSuppressed = _stateSyncFramesSuppressed;
exports._stateSyncSynchronizedOutputOpen = _stateSyncSynchronizedOutputOpen;
exports._stateSyncMidSyncHold = _stateSyncMidSyncHold;
exports._stateSyncScheduleHeldEmit = _stateSyncScheduleHeldEmit;
exports._noteWorkerTypingStage = _noteWorkerTypingStage;
exports._pendingTypingInteractionIds = _pendingTypingInteractionIds;
exports._noteWorkerTypingStagePending = _noteWorkerTypingStagePending;
exports._noteEmitRefusedGate = _noteEmitRefusedGate;
exports._stateSyncOnMirrorWrite = _stateSyncOnMirrorWrite;
exports._stateSyncReset = _stateSyncReset;
exports._destroySessionState = _destroySessionState;
exports.getOrCreate = getOrCreate;
exports._ensureLiveEvidenceTerm = _ensureLiveEvidenceTerm;
exports._writeLiveEvidence = _writeLiveEvidence;
exports._trackCursor = _trackCursor;
exports._temporalGateOk = _temporalGateOk;
exports._gateApproval = _gateApproval;
exports._debugLinesFromText = _debugLinesFromText;
exports._logGateMiss = _logGateMiss;
exports._approvalOutputHasHint = _approvalOutputHasHint;
exports.getVisibleText = getVisibleText;
exports.getFullText = getFullText;
exports.getViewportText = getViewportText;
exports.viewportFingerprint = viewportFingerprint;
exports._writeHeadlessSync = _writeHeadlessSync;
exports._stateSyncDataCompletesSynchronizedOutput = _stateSyncDataCompletesSynchronizedOutput;
exports.enqueueWrite = enqueueWrite;
exports.normalizeQueueWaitTimeoutMs = normalizeQueueWaitTimeoutMs;
exports._awaitQueueBounded = _awaitQueueBounded;
exports._createPaintedRecorder = _createPaintedRecorder;
exports._stateSyncMapIdentity = _stateSyncMapIdentity;
exports._stateSyncLineSource = _stateSyncLineSource;
exports._stateSyncPackedEqual = _stateSyncPackedEqual;
exports._observePaintedSettled = _observePaintedSettled;
exports._paintedNudgeAllows = _paintedNudgeAllows;
exports._observePainted = _observePainted;
exports._stateSyncRowUnchanged = _stateSyncRowUnchanged;
exports._stateSyncCachedRow = _stateSyncCachedRow;
