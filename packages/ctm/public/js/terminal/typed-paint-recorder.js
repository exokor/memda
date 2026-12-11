'use strict';

// typed-paint-recorder.js — observes typed-text freezes
//
// OBSERVE ONLY. When a printable key was typed into a session and THIS episode's keystroke
// echo was not painted within EPISODE_MS, this module sends ONE `typed-not-painted` client-diag row
// with the counters below. It changes no delivery, no gate, no keyframe, no reload, and no timer that
// acts beyond the single observe-only episode timer below.
//
// Extension: a PAINTED receipt is not screen proof — it fires when ANY xterm onRender ran
// after apply started (runtime-16.js:176-179), including cursor blink and selection, and local echo's
// "confirmed" compares the overlay with the BUFFER. So an episode whose echo painted is read again
// at EPISODE_MS: the key read and the end read cover the SAME region (the cells the episode's
// characters land in), the cursor column at either read time is never trusted, and when the buffer's
// own text moved on a compared column while the renderer provably did not draw it — or the pane is
// paused, renderer-less, occluded, hidden, context-lost or disconnected — ONE `typed-not-visible` row
// goes out through the same sink. An unreadable model is never treated as a stale screen. That path is
// observe-only too: no refresh, no renderer re-create, no reload.
//
// "did the renderer draw it?" is answered by the renderer's OWN MODEL of the
// cells it last drew (`sampleDrawn` / `compareDrawn` in screen-truth.js) — never by a GL pixel
// readback. `preserveDrawingBuffer` is false, a no-dirty frame issues no draw,
// and `readPixels` then returns an all-zero or uniform buffer, so a pixel rule misreads healthy
// typing trials. Typing therefore never calls `readPixels`; the pixel pair is probe-only
// telemetry.
// `public/js/terminal/screen-truth.js` is what reads the screen; when that module is absent the
// recorder behaves exactly as it did before this change.
//
// The end condition is the ECHO, not the pane: the case this covers is when typed characters
// did not appear while the rest of the pane still moved, and any agent output moves the render tick, so
// "something painted" would keep the recorder silent in exactly the case it exists for. An episode
// therefore ends silently only when a PAINTED receipt names one of the interaction ids this episode
// sent (public/js/terminal/runtime-16.js `_notePaintedReceipt`, whose interaction-correlated branch
// sends the receipt with the frame's `interactionIds`; the server stamps those ids on the frame at
// packages/ctm/server/init/09.js:337 from the page's own `input.interactionId`,
// public/js/terminal/runtime-13.js:502). A moved render tick with no such receipt is the failure this guards.
//
// Episode state lives in THIS module's own Map — never on the session entry — so it introduces no
// client-session-field surface. Every `s._...` read below names a field that already exists in the
// repository (public/index.html, public/js/terminal/*), so no new stabilization surface is created:
//   _terminalRenderSerial          public/index.html:14648 (the render tick, the "pane is moving" clock)
//   _stateSyncLastReceivedSeq      public/js/terminal/runtime-01.js:319 (state-sync receive clock)
//   _contentAppliedSeq             public/js/state-sync-client/parts/01-verify-frame.js:122 (applied writes)
//   _stateSyncBaseline.seq         public/index.html:4011 (the applied baseline)
//   _terminalInputOwnership        public/js/terminal/runtime-13.js:49 ({ blockerCode, hold })
//   _terminalBootstrapPending      public/index.html:4033
//   _snapshotRestoreInProgress     public/index.html:19340
//   _serverFp                      public/js/terminal/runtime-19.js:817 (the server's grid fingerprint)
//   state._socketGeneration        public/index.html (the per-socket generation counter)
(function () {
  var EPISODE_MS = 2000;    // Well above the box's healthy keystroke latency
  var COOLDOWN_MS = 30000;  // At most one row per session per 30 s
  // The gate's own reason vocabulary (public/js/terminal-bootstrap-client.js:272-275). The `refused`
  // is a nested object, and the hub's generic client-diag passthrough drops nested objects (it keeps
  // only number/boolean/string/string[]), so the row carries FLAT scalars instead: one number per gate
  // reason plus `refusedOther` for any other reason the refusal path names.
  var GATE_REASON_KEYS = { 'gate-base': 'refusedGateBase', 'gate-ack': 'refusedGateAck', 'gate-ready': 'refusedGateReady' };

  // id -> { startedAt, renderSerialAtKey, keyReceivedSeq, keyAppliedSeq, keysTyped, keysSent, refused,
  //         interactionIds, paintedReceipts, echoPainted, truthAtKey, drawnAtKey, bufferAtKey, timer }
  var episodes = new Map();
  // id -> timestamp of the last row this module actually sent (the 30 s cap)
  var lastRowAt = new Map();
  // TEST-ONLY: with this set, an episode whose echo painted ends silently, exactly as the
  // previous rule did. The meta-test turns it on to show that the scenarios go unreported under the
  // old rule, then off to show the new rule catches them. Production never writes it.
  var legacyEndRule = false;

  function _state() {
    var w = (typeof window !== 'undefined' && window) ? window : null;
    if (w && w._ctmState) return w._ctmState;
    // `state` is index.html's global lexical binding (`const state = window._ctmState = {...}`);
    // typeof never throws for it once its script has run, and it is simply undeclared before then.
    return (typeof state !== 'undefined') ? state : null;
  }

  function _sessionById(id) {
    var st = _state();
    if (!st || !id || !st.sessions || typeof st.sessions.get !== 'function') return null;
    return st.sessions.get(id) || null;
  }

  // The in-episode refusal tally, keyed by the reason the gate named (`other` catches the rest).
  function _emptyRefusals() {
    var refused = { other: 0 };
    for (var key in GATE_REASON_KEYS) if (Object.prototype.hasOwnProperty.call(GATE_REASON_KEYS, key)) refused[key] = 0;
    return refused;
  }

  // Flatten the tally into the row's scalar keys. Nested objects do not survive the hub's generic
  // client-diag passthrough, so every refusal count is a top-level number.
  function _flattenRefusals(tally) {
    var refused = { refusedOther: Number(tally.other || 0) };
    for (var key in GATE_REASON_KEYS) if (Object.prototype.hasOwnProperty.call(GATE_REASON_KEYS, key)) refused[GATE_REASON_KEYS[key]] = Number(tally[key] || 0);
    return refused;
  }

  function _int(value, fallback) {
    var num = Number(value);
    return Number.isFinite(num) ? Math.trunc(num) : fallback;
  }

  function _delta(now, then) {
    var a = Number(now);
    var b = Number(then);
    if (!isFinite(a) || !isFinite(b)) return -1;
    return Math.max(0, a - b);
  }

  // `restoreHeld`: the count of frames the snapshot-restore hold is holding, read from the hold's
  // own WeakMap (runtime-17.js) without creating a hold. -1 when it is not exposed.
  function _restoreHeld(s) {
    if (typeof _stateSyncRestoreHolds === 'undefined' || !_stateSyncRestoreHolds || typeof _stateSyncRestoreHolds.get !== 'function') return -1;
    var hold = _stateSyncRestoreHolds.get(s);
    if (!hold || !Array.isArray(hold.frames)) return -1;
    return hold.frames.length;
  }

  function _bootstrapPhase(id) {
    var w = (typeof window !== 'undefined' && window) ? window : null;
    var client = w && w._terminalBootstrapClient;
    if (!client || typeof client.snapshot !== 'function') return '';
    var snap = client.snapshot(id);
    return (snap && typeof snap.phase === 'string') ? snap.phase : '';
  }

  // The screen-truth module is
  // optional — a page built before it (or a unit-test sandbox) simply has no screen proof for this
  // episode, in which case the recorder behaves exactly as it did before this change.
  function _truth() {
    var w = (typeof window !== 'undefined' && window) ? window : null;
    return (w && w.CTMScreenTruth) || null;
  }

  // `fpDiverged`: does the client's own grid fingerprint still equal the server's? Both sides are
  // read once, at fire time; when either is absent the row says 'unknown' rather than inventing a
  // verdict. A throwing fingerprint read is diagnostic-only and must never suppress the row.
  function _fpDiverged(s) {
    try {
      var w = (typeof window !== 'undefined' && window) ? window : null;
      var reconciler = w && w.TerminalReconciler;
      var client = (reconciler && typeof reconciler.clientFingerprint === 'function' && s && s.term)
        ? reconciler.clientFingerprint(s.term) : '';
      var server = (s && s._serverFp != null && s._serverFp !== '') ? String(s._serverFp) : '';
      if (!client || !server) return 'unknown';
      return client !== server;
    } catch (_) {
      /* expected: the fingerprint read is diagnostic-only; a throw yields 'unknown', never suppressing the row */
    }
    return 'unknown';
  }

  function _rowDetails(id, s, episode, now) {
    var ownership = s._terminalInputOwnership;
    var renderSerialNow = Number(s._terminalRenderSerial || 0);
    return {
      ageMs: Math.max(0, now - episode.startedAt),
      keysTyped: episode.keysTyped,
      keysSent: episode.keysSent,
      stdinDisabled: !!(s.term && s.term.options && s.term.options.disableStdin === true),
      inputBlocker: (ownership && ownership.blockerCode) || '',
      inputHold: !!(ownership && ownership.hold === true),
      framesReceived: _delta(s._stateSyncLastReceivedSeq, episode.keyReceivedSeq),
      ..._flattenRefusals(episode.refused),
      writesIssued: _delta(s._contentAppliedSeq, episode.keyAppliedSeq),
      writeCallbacks: -1, // no per-session write-callback counter exists in the page (index.html is frozen)
      renderSerialAtKey: episode.renderSerialAtKey,
      renderSerialNow: renderSerialNow,
      // The pane may be moving (agent output) while THIS episode's echo never painted.
      renderTicksSinceKey: _delta(renderSerialNow, episode.renderSerialAtKey),
      paintedReceiptsSinceKey: Number(episode.paintedReceipts || 0),
      fpDiverged: _fpDiverged(s),
      baselineSeq: Number((s._stateSyncBaseline && s._stateSyncBaseline.seq) || 0),
      bootstrapPhase: _bootstrapPhase(id),
      bootstrapPending: s._terminalBootstrapPending === true,
      snapshotRestoreInProgress: s._snapshotRestoreInProgress === true,
      restoreHeld: _restoreHeld(s),
      visibility: (typeof document !== 'undefined' && document && typeof document.visibilityState === 'string') ? document.visibilityState : '',
      socketGeneration: Number((_state() && _state()._socketGeneration) || 0),
    };
  }

  // The episode's own echo painted, so the legacy rule ends here — but a painted
  // receipt is NOT proof the SCREEN shows the key (the receipt fires on any onRender, including
  // cursor blink and selection, and local echo's "confirmed" compares the overlay with the BUFFER).
  //
  // The key sample and the end sample read the SAME cells. The region is the one
  // the key sample computed (the cells the episode's next characters land in) and the SAME columns are
  // compared at both times; the cursor cell (the one cell that blinks with no input) is the column the
  // cursor sits on at BOTH sample times and is the only column never trusted — the cell a key sample
  // read as its cursor cell is compared once the cursor has moved off it, which is where the typed
  // character lands (see `compareDrawn`).
  //   cmpCols        = the region's columns minus that one blink cell
  //   bufferChanged  = any cmpCol's BUFFER text differs (the buffer never moved -> nothing typed on
  //                    screen OR off it, so there is nothing to report)
  //   drawnChanged   = some cmpCol's DRAWN-MODEL cell changed — the renderer's own model of
  //                    what it last drew, not a GPU readback (with `preserveDrawingBuffer:false` a
  //                    no-dirty frame issues no draw and `readPixels` returns an undefined buffer, which
  //                    is exactly why the pixel rule raised false alarms on a healthy pane).
  //   drawnComparable= both reads answered for the same region with the same cell count, from the
  //                    renderer model or the DOM row — an unreadable model is never evidence of a stale
  //                    screen
  // ONE `typed-not-visible` row goes out when the buffer moved while the renderer provably did not draw
  // it (`drawnComparable && !drawnChanged`), or when the pane is structurally broken (paused,
  // renderer-less, occluded, hidden, context-lost, disconnected). With an uncomparable pair only the
  // structural flags can fire the row. No auto-repair: nothing here refreshes, recreates a renderer or
  // reloads, and typing never calls `readPixels`.
  function _checkNotVisible(id, s, episode) {
    try {
      var truth = _truth();
      if (!truth || typeof truth.probe !== 'function' || typeof truth.sampleDrawn !== 'function') return;
      var now = Date.now();
      if (now - episode.startedAt < EPISODE_MS) return; // defensive: never report before the window closed
      var end = truth.probe(s, id);
      var key = episode.drawnAtKey || null;
      var region = (key && key.region) ? key.region : null;
      if (typeof _recordTerminalGridClientDiagnostic !== 'function') return;
      var sample = truth.sampleDrawn(s, id, region);
      var cmp = (typeof truth.compareDrawn === 'function') ? truth.compareDrawn(key, sample) : null;
      var endCells = (typeof truth.bufferCells === 'function') ? truth.bufferCells(s, id, region) : null;
      var bufChangedCols = _bufferChangedCols(episode.bufferAtKey || null, endCells, cmp && cmp.cmpCols);
      if (!(bufChangedCols > 0)) return;
      var drawnComparable = !!(cmp && cmp.comparable === true);
      var drawnChanged = !!(cmp && cmp.drawnChanged === true);
      var structural = end.occluded === true || end.renderPaused === true
        || end.hasRenderer !== true || Number(end.glLost) > 0 || end.hidden === true
        || end.elementConnected !== true;
      if (!(drawnComparable && !drawnChanged) && !structural) return;
      lastRowAt.set(id, Date.now());
      _recordTerminalGridClientDiagnostic(s, id, 'typed-not-visible', {
        ...end,
        drawnChanged: drawnChanged,
        drawnComparable: drawnComparable,
        drawnBy: (sample && typeof sample.drawnBy === 'string') ? sample.drawnBy : '',
        bufferChanged: true,
        bufferRegionHash: (endCells && typeof endCells.hash === 'string') ? endCells.hash : '',
        cmpCells: cmp ? Number(cmp.cmpCells) || 0 : 0,
        changedBufCols: bufChangedCols,
        changedDrawnCols: cmp ? Number(cmp.changedDrawnCols) || 0 : 0,
        regionCount: Number(region && region.count) || 0,
        paintedReceiptsSinceKey: Number(episode.paintedReceipts || 0),
        keysTyped: episode.keysTyped,
      });
    } catch (_) {
      /* expected: the row is diagnostic-only -- a throw while composing it must not escape the episode timer */
    }
  }

  // How many compared columns' BUFFER text moved between the key-time and end-time reads of the same
  // region? Both reads are indexed from the region's own `startCol`, so a column is compared against
  // itself. An unreadable side (no cells at all) is not a change: it must never invent a row.
  function _bufferChangedCols(keyCells, endCells, cmpCols) {
    var a = (keyCells && Array.isArray(keyCells.cells)) ? keyCells.cells : null;
    var b = (endCells && Array.isArray(endCells.cells)) ? endCells.cells : null;
    if (!a || !b || !Array.isArray(cmpCols)) return 0;
    var startCol = _int(keyCells.region && keyCells.region.startCol, 0);
    var changed = 0;
    for (var i = 0; i < cmpCols.length; i += 1) {
      var index = _int(cmpCols[i], -1) - startCol;
      if (index < 0 || index >= a.length || index >= b.length) continue;
      if (a[index] !== b[index]) changed += 1;
    }
    return changed;
  }

  function _fireEpisode(id) {
    var episode = episodes.get(id);
    if (!episode) return;
    episodes.delete(id);
    episode.timer = null;
    var s = _sessionById(id);
    if (!s) return;
    // End condition: THIS episode's own keystroke echo was painted -> the legacy rule ends
    // silently. A moved render tick is NOT an end condition: any agent output moves it (see the header).
    if (episode.echoPainted) {
      if (!legacyEndRule) _checkNotVisible(id, s, episode);
      return;
    }
    if (typeof _recordTerminalGridClientDiagnostic !== 'function') return;
    var now = Date.now();
    if (now - episode.startedAt < EPISODE_MS) return; // defensive: never report before the window closed
    lastRowAt.set(id, now);
    _recordTerminalGridClientDiagnostic(s, id, 'typed-not-painted', _rowDetails(id, s, episode, now));
  }

  // One episode per session, started by the FIRST printable key, ended by the echo painting
  // or by the row. The timer is one setTimeout per episode, never per key.
  function noteKeyTyped(id) {
    if (!id) return;
    var episode = episodes.get(id);
    if (episode) { episode.keysTyped += 1; return; }
    var now = Date.now();
    var last = Number(lastRowAt.get(id) || 0);
    if (last && now - last < COOLDOWN_MS) return; // inside the per-session 30 s cap: no new episode
    var s = _sessionById(id);
    if (!s) return;
    episode = {
      startedAt: now,
      renderSerialAtKey: Number(s._terminalRenderSerial || 0),
      keyReceivedSeq: Number(s._stateSyncLastReceivedSeq || 0),
      keyAppliedSeq: Number(s._contentAppliedSeq || 0),
      keysTyped: 1,
      keysSent: 0,
      refused: _emptyRefusals(),
      // The interaction ids THIS episode sent (runtime-13 stamps one per input send); the echo is
      // the frame that comes back naming one of them.
      interactionIds: {},
      paintedReceipts: 0,
      echoPainted: false,
      // The drawn-model proof at key time. `truthAtKey` is the client-diag probe; `drawnAtKey` is the
      // renderer-model read (per-cell codepoints, no pixels) plus the REGION it read, and
      // `bufferAtKey` is the buffer's own per-cell text for that same region — all null when the
      // screen-truth module is absent. The end read reuses `drawnAtKey.region`, so a pair always
      // compares the same cells. Read synchronously: it is a memory read of the renderer's model.
      truthAtKey: null,
      drawnAtKey: null,
      bufferAtKey: null,
      timer: null,
    };
    var truth = _truth();
    if (truth && typeof truth.probe === 'function') episode.truthAtKey = truth.probe(s, id);
    if (truth && typeof truth.sampleDrawn === 'function') {
      try {
        episode.drawnAtKey = truth.sampleDrawn(s, id) || null;
        if (typeof truth.bufferCells === 'function') {
          episode.bufferAtKey = truth.bufferCells(s, id, (episode.drawnAtKey && episode.drawnAtKey.region) ? episode.drawnAtKey.region : null);
        }
      } catch (_) {
        /* expected: the screen-truth module is observe-only; a refusing one must not break key counting */
      }
    }
    episodes.set(id, episode);
    /* deadline-exempt: observe-only one-shot episode timer; it reads counters and may send one client-diag row, changing no delivery/gate/stream */
    episode.timer = setTimeout(function () { _fireEpisode(id); }, EPISODE_MS);
  }

  function noteKeySent(id, interactionId) {
    if (!id) return;
    var episode = episodes.get(id);
    if (!episode) return;
    episode.keysSent += 1;
    var text = String(interactionId == null ? '' : interactionId);
    if (text) episode.interactionIds[text] = true;
  }

  function noteFrameRefused(id, reason) {
    if (!id) return;
    var episode = episodes.get(id);
    if (!episode) return;
    var text = String(reason == null ? '' : reason);
    if (Object.prototype.hasOwnProperty.call(GATE_REASON_KEYS, text)) episode.refused[text] += 1;
    else episode.refused.other += 1;
  }

  // Called from runtime-16.js `_notePaintedReceipt`'s TWO painted-receipt sites, on their own lines
  // (no new line: runtime-16 sits on its 1338-line ceiling). Every painted receipt for the session is
  // counted; only one naming an id THIS episode sent sets the end condition.
  function noteInteractionPainted(id, interactionIds) {
    if (!id) return;
    var episode = episodes.get(id);
    if (!episode) return;
    episode.paintedReceipts += 1;
    var ids = Array.isArray(interactionIds) ? interactionIds : [];
    for (var i = 0; i < ids.length; i += 1) {
      var text = String(ids[i]);
      if (text && Object.prototype.hasOwnProperty.call(episode.interactionIds, text)) { episode.echoPainted = true; return; }
    }
  }

  // Keys are counted in a CAPTURE-phase listener on the document, so a key the page swallows
  // (xterm `disableStdin`) still counts. Only printable keys whose target sits inside the session's
  // own terminal element start/count an episode.
  function _onKeydownCapture(event) {
    if (!event || event.ctrlKey || event.metaKey || event.altKey) return;
    var key = event.key;
    if (typeof key !== 'string' || key.length !== 1) return;
    var target = event.target;
    if (!target || typeof target.closest !== 'function') return;
    var holder = target.closest('[data-session-id]');
    if (!holder) return;
    var dataset = holder.dataset || {};
    var id = dataset.sessionId || (typeof holder.getAttribute === 'function' ? holder.getAttribute('data-session-id') : '');
    if (!id) return;
    var s = _sessionById(id);
    if (!s || !s.term || !s.term.element || typeof s.term.element.contains !== 'function') return;
    if (!s.term.element.contains(target)) return;
    noteKeyTyped(id);
  }

  if (typeof document !== 'undefined' && document && typeof document.addEventListener === 'function') {
    document.addEventListener('keydown', _onKeydownCapture, true);
  }

  window.CTMTypedPaintRecorder = {
    noteKeyTyped: noteKeyTyped,
    noteKeySent: noteKeySent,
    noteFrameRefused: noteFrameRefused,
    noteInteractionPainted: noteInteractionPainted,
    // Test-only probes/teardown. Production callers never read them.
    _episodes: episodes,
    _rowTimes: lastRowAt,
    // Test-only: restore the previous end rule (an episode whose echo painted ends silently).
    _setLegacyEndRule: function (value) { legacyEndRule = value === true; },
    _reset: function () {
      episodes.forEach(function (episode) { if (episode && episode.timer) clearTimeout(episode.timer); });
      episodes.clear();
      lastRowAt.clear();
    },
    _onKeydownCapture: _onKeydownCapture,
  };
})();
