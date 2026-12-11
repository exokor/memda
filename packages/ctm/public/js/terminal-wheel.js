'use strict';

// The pure wheel-routing decision extracted out of createTerminal's wheel listener
// (public/index.html, the `screenEl.addEventListener('wheel', ...)` block).
// decideWheel takes plain facts the listener already gathers (term/DOM state
// read into primitives) plus the injected StateSyncClient pure helpers, and
// returns the SAME route/flags the listener used to compute inline. It does
// no DOM work, sends nothing, and calls no xterm/PTY API — every effect
// (preventDefault, send, _requestDeadZoneSnapshot, altScreenWheelReport +
// _sendTerminalInputThroughResumeGate, handleLiveWheel, delegateScrollFromMouseWheelEvent,
// client-diag on error) stays in the listener, unchanged, driven by this
// return value instead of by locally recomputed variables.

(function initTerminalWheel(root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.TerminalWheel = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function buildTerminalWheel() {
  // Alt-screen / mouse-mode TUI (Codex always; Claude in "fullscreen rendering"): the app draws on the
  // alternate buffer and owns its viewport — there is no terminal scrollback, and xterm.js does NOT
  // encode the wheel as a mouse report here (verified live: a wheel emitted zero onData / zero PTY
  // input). Forward the wheel to the PTY so the APP scrolls its own content; the frame stream then
  // repaints the scrolled view. Normal-buffer sessions fall through to the local scrollback path below.
  //
  // And the reason the client xterm can never encode it itself is upstream — the
  // mouse-enable DECSETs are STRIPPED from the browser fan-out and always will be (
  // un-stripping them would let this xterm encode clicks and drags as reports, destroying text
  // selection). That is exactly why the mode now travels out-of-band on the frame surface.
  // ONE belief about the app's mouse mode,
  // in first-DEFINED precedence — `frame.surface.mouse` from the last applied frame (server
  // ground truth, correct even for an adopted PTY), then `tui-mode`, then xterm's own protocol.
  // Nothing defined is 'unknown', which fails CLOSED below, never "the app said no".
  //
  // Codex with CTM-reconstructed `> prompt` history in LOCAL scrollback: navigate it with xterm's
  // own scrollback (fall through to the local path below) instead of forwarding the wheel to the
  // PTY. Codex is always alt-screen (mouseActive/isAlt true), so without this the wheel-up is
  // forwarded and the composed history — sitting right there in the main-buffer scrollback — stays
  // hidden, frozen behind the alt-screen (verified live: baseY>0, wheel-up forwarded, viewport
  // never moved). A genuine Codex alt view (the /status transcript pager) is the ALTERNATE buffer
  // with no scrollback (baseY===0) → hasScrollback is false there → the wheel still forwards, so
  // pager scrolling is unaffected.
  //
  // Claude fullscreen (alt-screen + app mouse mode) has its transcript COMPOSED into
  // LOCAL normal-buffer scrollback — the same model as codex's `> prompt` history above
  // (server composes claude's `❯ prompt` history the same way). Scroll the LOCAL
  // scrollback instead of forwarding: instant, no websocket → PTY → repaint → state-sync
  // frame round-trip (16-50ms/frame, whole-row jumps) that reads as laggy, janky
  // scrolling. Mirrors codexLocalHistory exactly (no isAlt exclusion): a genuine
  // client-side alternate-buffer view (e.g. a pager) is the ALTERNATE buffer with no
  // scrollback (baseY===0) → hasScrollback is false there → the wheel still forwards, so
  // pagers/alt views are unaffected.
  //
  // Parked inside the normal buffer's LOCAL scrollback (e.g. a scrollbar drag up on a
  // state-sync session — frames render to the normal buffer, so baseY>0 while the server
  // still reports _tuiAltScreen). Handle the wheel locally so the user can climb back
  // DOWN and re-enter follow at the bottom; forwarding here hands the wheel to the app
  // while the local viewport stays stranded (the "Jump to bottom says I can but the wheel
  // won't take me" bug). A genuine alt-screen pager is the ALTERNATE buffer (baseY===0,
  // hasScrollback false) → never "parked" → still forwards, so pagers are unaffected.
  //
  // An alternate-screen surface whose mouse mode is not proven forwards
  // NOTHING and says so. Before the fix this synthesized ESC[A/ESC[B, which leaked keystrokes
  // into whatever the app had focused (in Claude: composer history navigation); after 09-14 it
  // detoured into a source-history overlay. Both are gone. preventDefault is deliberate —
  // there is no local scrollback behind an alternate buffer to scroll instead, and the PAGE
  // must not scroll behind the terminal. Accepted regression: a
  // no-mouse pager no longer scrolls by wheel; it never did correctly, it leaked keys.
  // and xterm's own alternate-scroll fallback is vetoed on the live terminal.
  //
  // Native-first: in the normal buffer with scrollback, xterm's own
  // ScrollableElement (pixel-smooth, momentum-aware) owns the wheel — no
  // preventDefault, no term.scrollLines. The only local hand-off is at the very
  // top of scrollback (viewportY 0): older-than-scrollback history lives in the
  // durable archive, not in xterm's buffer, so hand off to the history viewport
  // there. Follow-mode bookkeeping (unlocking when the viewport returns to the
  // bottom) happens in term.onScroll below (still in the listener), driven by
  // xterm's own scroll events.
  //
  // Handoff: the viewport is already parked at the very top of this xterm's
  // scrollback and the user is still scrolling up (or there is no scrollback at all).
  // xterm.js cannot prepend older rows, so hand off to the history viewport (a
  // separate read-only Terminal over the durable scrollback archive) instead of
  // eating the gesture — the listener still makes that call, decideWheel only names
  // when it is eligible ('history-handoff').

  /**
   * Gather the plain facts decideWheel needs from term/DOM/session state the
   * listener already has in scope. Optional convenience — the listener may
   * also build the facts object itself.
   */
  function wheelFacts({
    deltaY, wheelStartViewportY,
    bufferType, baseY, viewportY,
    tuiAltScreen, frameMouse, tuiAppMouse, tuiMouseEnc,
    xtermProtocol, xtermEncoding,
    exited, agentKind, hasScrollback,
    // The history reader is mounted
    // for this pane -- decideWheel checks this FIRST, before every other fact below.
    readerOpen,
    // Does this session's
    // provider have a reader history source at all? 'transcript' (claude/codex) -> true; every other
    // provider has none, so its wheel-up must forward to the app rather than open a reader that exits.
    historyReader,
  }) {
    return {
      deltaY, wheelStartViewportY,
      bufferType, baseY, viewportY,
      tuiAltScreen: !!tuiAltScreen,
      frameMouse, tuiAppMouse, tuiMouseEnc,
      xtermProtocol, xtermEncoding,
      exited: !!exited, agentKind, hasScrollback: !!hasScrollback,
      readerOpen: !!readerOpen,
      historyReader: historyReader === true,
    };
  }

  // Pure: no DOM, no send, no term access. `deps` are the injected
  // StateSyncClient pure helpers (terminalMouseState, terminalWheelRoute) so
  // this stays testable without window/StateSyncClient.
  //
  // `readerOpen`
  // is checked FIRST, before any other fact — a wheel while the history
  // reader is mounted is always the 'reader' action (native route,
  // preventDefault, no send; the reader's own overlay handles the wheel).
  // decideWheel stays the ONE wheel decision; no other action can win
  // once the reader is open. Actions this function can return: 'reader',
  // 'native-delegate', 'mouse-unknown', 'reader-enter',
  // 'forward', 'history-handoff', 'native-fallthrough', 'dead-zone-snapshot',
  // 'noop'.
  function decideWheel(facts, deps = {}) {
    if (facts && facts.readerOpen === true) {
      return {
        route: 'native',
        action: 'reader',
        isAlt: null,
        mouseState: null,
        mouseActive: null,
        codexLocalHistory: null,
        claudeLocalScrollback: null,
        parkedInLocalScrollback: null,
        providerOwnsWheel: null,
        codexOwnedDown: null,
        isNativeRoute: true,
        nativeDelegate: false,
        preventNoScrollbackNativeOrSnapshot: true,
        mouseUnknown: false,
        shouldForward: false,
        readerEnterEligible: false,
        historyHandoffEligible: false,
        deadZoneEligible: false,
      };
    }
    const {
      deltaY, wheelStartViewportY, bufferType, baseY, viewportY,
      tuiAltScreen, frameMouse, tuiAppMouse, tuiMouseEnc,
      xtermProtocol, xtermEncoding, exited, agentKind, hasScrollback, historyReader,
    } = facts;
    const terminalMouseState = deps.terminalMouseState;
    const terminalWheelRoute = deps.terminalWheelRoute;

    const isAlt = bufferType === 'alternate' || !!tuiAltScreen;
    const mouseState = (terminalMouseState && terminalMouseState({
      frameMouse,
      tuiAppMouse,
      tuiMouseEnc,
      xtermProtocol,
      xtermEncoding,
    })) || { active: false, mouse: null, source: 'unknown' };
    const mouseActive = mouseState.active;
    const codexLocalHistory = hasScrollback && agentKind === 'codex';
    const claudeLocalScrollback = hasScrollback && agentKind === 'claude';
    const parkedInLocalScrollback = bufferType !== 'alternate' && hasScrollback && viewportY < baseY;
    const wheelRoute = (terminalWheelRoute && terminalWheelRoute({
      deltaY,
      bufferType,
      baseY,
      viewportY,
      agentKind,
      isAlt,
      mouse: mouseState.mouse,
      // The PROVEN
      // mouse claim, not `mouse` (the encoding), decides the route itself for an alt-screen session.
      // `scrollbarParked` is the same parkedInLocalScrollback belief computed above -- the one
      // exception that keeps scrolling locally instead of forwarding to the app.
      appMouse: mouseActive,
      scrollbarParked: parkedInLocalScrollback,
      providerOwnsViewport: !!(mouseActive || isAlt),
      exited: !!exited,
    })) ?? null;

    const nativeDelegate = wheelRoute === 'native' && !!xtermProtocol && xtermProtocol !== 'NONE';
    const preventNoScrollbackNativeOrSnapshot = !hasScrollback
      && (wheelRoute === 'native' || wheelRoute === 'snapshot-request');
    const providerOwnsWheel = wheelRoute == null
      ? (!codexLocalHistory && !claudeLocalScrollback && !parkedInLocalScrollback)
      : wheelRoute === 'forward';
    // A Codex tab owns
    // its transcript in-app and has no local scrollback on the alt screen, so an unproven mouse must
    // not strand it -- a wheel-UP opens the reader, which sends no mouse report and needs no proof.
    // Both reader arms require the
    // capability -- a provider with no reader source must never reach 'reader-enter' (it would exit at
    // once and lose the wheel). codex is always historyReader:true, so its cells stay byte-identical;
    // gating it here is only observable for a hypothetical no-source codex (none).
    const codexAltReaderUp = historyReader && agentKind === 'codex' && bufferType === 'alternate' && deltaY < 0
      && !exited && !parkedInLocalScrollback;
    const mouseUnknown = isAlt && !mouseActive && providerOwnsWheel && !parkedInLocalScrollback
      && !codexAltReaderUp;
    // A Codex app view's wheel
    // has one owner -- CTM. Wheel-down with the reader closed is swallowed (never forwarded: Codex
    // would scroll its own transcript).
    const codexOwnedDown = agentKind === 'codex' && isAlt && mouseActive && deltaY > 0 && !exited
      && !parkedInLocalScrollback;
    const shouldForward = mouseActive && providerOwnsWheel && !parkedInLocalScrollback
      && !codexOwnedDown;
    const isNativeRoute = wheelRoute === 'native' || (wheelRoute == null && !providerOwnsWheel);
    // The hand-off exclusion is `appMouse && isAlt` (a mouse-claiming alt-screen session),
    // NOT `parkedInLocalScrollback` -- that raw flag (viewportY < baseY) is ALSO true for a plain
    // shell or classic Claude (no alt screen, no proven app mouse) scrolled to the top of its OWN
    // local scrollback, which is exactly the native-first row-0 hand-off shape
    // (terminal-scroll-native-first) and must stay byte-identical to HEAD. Only a
    // mouse-claiming alt-screen session never hands off, parked or not (the only exception keeps
    // it scrolling locally to its edges instead).
    const historyHandoffEligible = isNativeRoute && hasScrollback
      && deltaY < 0 && wheelStartViewportY <= 0 && !(mouseActive && isAlt);
    // A mouse-claiming alt-screen session has no composed seed to request -- the app owns its
    // whole history in-app, so there is never a dead zone to break out of.
    const deadZoneEligible = deltaY < 0 && !hasScrollback && !(mouseActive && isAlt);
    // A wheel-UP tick over a session with an appView (proven mouse +
    // alt screen) and the reader closed opens the CONTINUOUS reader on this same tick instead
    // of forwarding a mouse report -- superseding the older forward-then-hand-off path (its
    // ack-observer/appTop machinery is deleted). Wheel-down is unchanged
    // (stays 'forward', `shouldForward` above): Claude may have its own downward state.
    // `!exited` keeps a dead session's wheel forwarding exactly as before -- there is no live
    // screen left to snapshot into a continuous reader for a PTY that has already exited.
    // A Codex alt-screen
    // wheel-UP also opens the reader without a proven mouse (`codexAltReaderUp`).
    // Reader entry requires a
    // reader source. With historyReader false nothing else changes -- the chain falls through to
    // shouldForward -> 'forward' (the app owns its own wheel), or to mouseUnknown (already outranks it).
    const readerEnterEligible = historyReader
      && ((shouldForward && isAlt && deltaY < 0 && !exited) || codexAltReaderUp);

    let action = 'noop';
    if (nativeDelegate) action = 'native-delegate';
    else if (mouseUnknown) action = 'mouse-unknown';
    else if (readerEnterEligible) action = 'reader-enter';
    else if (codexOwnedDown) action = 'swallow';
    else if (shouldForward) action = 'forward';
    else if (historyHandoffEligible) action = 'history-handoff';
    else if (isNativeRoute && hasScrollback) action = 'native-fallthrough';
    else if (deadZoneEligible) action = 'dead-zone-snapshot';

    return {
      route: wheelRoute,
      action,
      isAlt,
      mouseState,
      // Probe: the raw frame tracking string (null = no frame mouse), next to mouseState.source.
      frameTracking: frameMouse && typeof frameMouse.tracking === 'string' ? frameMouse.tracking : null,
      mouseActive,
      codexLocalHistory,
      claudeLocalScrollback,
      parkedInLocalScrollback,
      providerOwnsWheel,
      codexOwnedDown,
      isNativeRoute,
      nativeDelegate,
      preventNoScrollbackNativeOrSnapshot,
      mouseUnknown,
      // The declared capability, echoed so the gesture recorder / tests can prove
      // which provider branch ran (the readerOpen early return above carries no historyReader).
      historyReader: historyReader === true,
      codexAltReaderUp,
      shouldForward,
      readerEnterEligible,
      historyHandoffEligible,
      deadZoneEligible,
    };
  }

  // Flood guard,
  // module constant, not a flag.
  const MAX_STEPS_PER_FRAME = 16;
  // Matches terminal-history-viewport.js computeWindow's own fallback cell height.
  const DEFAULT_ROW_HEIGHT_PX = 17;
  const DOM_DELTA_PIXEL = 0, DOM_DELTA_LINE = 1, DOM_DELTA_PAGE = 2;

  /**
   * One DOM wheel event's deltaY -> signed report steps, in the pane's own rows. PIXEL
   * (deltaMode 0) divides by rowHeightPx (<= 0 or non-finite falls back to DEFAULT_ROW_HEIGHT_PX);
   * LINE (1) takes deltaY as whole lines already; PAGE (2) multiplies by `rows` (default 24). The
   * fractional remainder of lines + the incoming carry is returned as the new carry (always in
   * [-0.5, 0.5)) for the caller to pass into the next event of the same gesture, resetting it to 0
   * on the gesture recorder's 300 ms idle boundary. A floor of 1 step applies only when THIS
   * event's own lines != 0 -- a carried fraction alone (lines === 0) never emits. When the floor
   * fires, the floored step already over-consumed the event's travel, so carry resets to 0 instead
   * of the (otherwise large) rounding remainder. A non-finite deltaY refuses cleanly, passing the
   * input carry through untouched.
   * @param {{deltaY:number, deltaMode?:number, rowHeightPx?:number, rows?:number, carry?:number}} o
   * @returns {{steps:number, carry:number, lines:number}}
   */
  function wheelStepsForEvent(o) {
    o = o || {};
    const carryIn = Number(o.carry) || 0;
    const deltaY = Number(o.deltaY);
    if (!Number.isFinite(deltaY)) return { steps: 0, carry: carryIn, lines: 0 };
    const mode = (o.deltaMode === DOM_DELTA_LINE || o.deltaMode === DOM_DELTA_PAGE)
      ? o.deltaMode : DOM_DELTA_PIXEL;
    let lines;
    if (mode === DOM_DELTA_LINE) {
      lines = deltaY;
    } else if (mode === DOM_DELTA_PAGE) {
      const rows = Number.isFinite(o.rows) && o.rows > 0 ? o.rows : 24;
      lines = deltaY * rows;
    } else {
      const rowHeightPx = Number.isFinite(o.rowHeightPx) && o.rowHeightPx > 0
        ? o.rowHeightPx : DEFAULT_ROW_HEIGHT_PX;
      lines = deltaY / rowHeightPx;
    }
    const total = lines + carryIn;
    const rawSteps = Math.sign(total) * Math.round(Math.abs(total));
    const floored = lines !== 0 && rawSteps === 0;
    const steps = floored ? Math.sign(lines) : rawSteps;
    const carry = floored ? 0 : total - rawSteps;
    return { steps, carry, lines };
  }

  // One DOM
  // wheel event is round(|deltaY| in rows) reports (floor 1) in the sign's direction; a frame SUMS
  // steps, encodes once, sends data.repeat(|net|), capped at MAX_STEPS_PER_FRAME with the excess
  // dropped and counted -- never queued across frames. Replaces createWheelForwarder/
  // forwardAnswerDecision/FORWARD_ANSWER_TIMEOUT_MS (the answer gate): that gate paced
  // input by the OUTPUT channel's ack, which is exactly what made a fling queue up to 15s deep.
  // No timers, no appliedSeq, no accumulator across frames.
  function createWheelSender({ send, requestFrame, encode }) {
    let sum = 0;
    let pendingOpts = null;
    let rafScheduled = false;
    let disposed = false;
    let dropped = 0;

    function flush() {
      rafScheduled = false;
      if (disposed) return;
      const total = sum;
      const opts = pendingOpts;
      sum = 0;
      pendingOpts = null;
      if (!total || !opts) return;
      const net = Math.sign(total) * Math.min(Math.abs(total), MAX_STEPS_PER_FRAME);
      dropped += Math.max(0, Math.abs(total) - MAX_STEPS_PER_FRAME);
      if (net !== 0) {
        const encoded = encode({ ...opts, direction: Math.sign(net) });
        if (encoded.data) send(encoded.data.repeat(Math.abs(net)));
      }
    }

    function onWheel(steps, opts) {
      if (disposed) return;
      const n = Number.isFinite(steps) ? Math.trunc(steps) : 0;
      sum += n;
      pendingOpts = opts;
      if (rafScheduled) return;
      rafScheduled = true;
      requestFrame(flush);
    }

    function dispose() {
      disposed = true;
    }

    // Drop a report already
    // merged for the NEXT frame -- the caller (index.html's reader-enter path) is switching the
    // wheel's owner to CTM's reader this tick, so bytes queued for the app must not arrive after it.
    // Not a drop: the pending flush simply finds no total and returns.
    function cancel() {
      sum = 0;
      pendingOpts = null;
    }

    function stats() {
      return { dropped };
    }

    return { onWheel, dispose, stats, cancel };
  }

  // Pure click
  // classifier, no DOM. A plain click (primary button, no modifier, single click, no movement
  // between press and release) forwards; everything else (drag, Shift/Alt/Cmd/Ctrl-click, double or
  // triple click, a non-primary button) stays local exactly as today and gets a named reason instead
  // of a silent drop, mirroring decideWheel's own named actions.
  //   press: { button, shiftKey, altKey, ctrlKey, metaKey, detail, col, row }
  //   release: { col, row, moved }   // moved = the release cell differs from the press cell
  //   -> { forward: boolean, reason: 'ok' | 'not-primary-button' | 'modifier' | 'multi-click' | 'moved' }
  function classifyClick(press, release) {
    press = press || {};
    release = release || {};
    if (press.button !== 0) return { forward: false, reason: 'not-primary-button' };
    if (press.shiftKey || press.altKey || press.ctrlKey || press.metaKey) {
      return { forward: false, reason: 'modifier' };
    }
    if (Number(press.detail) > 1) return { forward: false, reason: 'multi-click' };
    if (release.moved) return { forward: false, reason: 'moved' };
    return { forward: true, reason: 'ok' };
  }

  // Registers capture-phase, passive mousedown/mouseup listeners on screenEl and forwards a
  // qualifying plain click as ONE input message carrying both the press and release reports (so
  // isPureMouseReportInput sees one pure chunk, mirroring the wheel sender's one-report-per-gesture
  // shape). `addListener` is injected so this is testable with no DOM (`getFacts`/`send`/`encode`/
  // `cellOf` are the same injection style as createWheelSender). Never calls preventDefault: xterm
  // keeps its own local selection/click behaviour (contextmenu, WebLinks) untouched.
  //   deps: { getFacts: () => { appMouse, isAlt, mouse, source }, send: (data) => boolean,
  //           encode: (o) => { press, release, refusalReason },
  //           cellOf: (event) => { col, row, cols, rows },  // cols/rows: the grid this cell is in
  //           addListener: (el, type, handler, opts) => void,  // default: el.addEventListener
  //           noteRefused: (reason, facts) => void }  // reason: 'no-press' | 'classify:<reason>'
  //             | 'facts-inactive' | 'encode:<refusalReason>' | 'encode:empty' | 'send-refused'
  //   -> { dispose() }
  function attachClickForwarder(screenEl, deps = {}) {
    const { getFacts, send, encode, cellOf, noteRefused } = deps;
    const addListener = deps.addListener
      || ((el, type, handler, opts) => el.addEventListener(type, handler, opts));
    let pressState = null;
    let disposed = false;

    // Review (root-cause instrumentation, no heal): every early return below now NAMES why the
    // click did not forward, via the injected `noteRefused(reason, facts)` -- report-only,
    // never changes what forwards. `facts` is included only for the one reason a stale/absent
    // mouse belief can actually explain a drop (`facts-inactive`); the others are refused before
    // facts are even read, or don't need the snapshot to be diagnosable.
    function refuse(reason, facts) {
      if (noteRefused) noteRefused(reason, facts || null);
    }

    function onMouseDown(event) {
      if (disposed) return;
      const cell = cellOf(event);
      pressState = {
        button: event.button, shiftKey: !!event.shiftKey, altKey: !!event.altKey,
        ctrlKey: !!event.ctrlKey, metaKey: !!event.metaKey, detail: event.detail,
        col: cell.col, row: cell.row,
      };
    }

    function onMouseUp(event) {
      const press = pressState;
      pressState = null;
      if (disposed) return;
      if (!press) { refuse('no-press'); return; }
      const cell = cellOf(event);
      const release = { col: cell.col, row: cell.row, moved: cell.col !== press.col || cell.row !== press.row };
      const decision = classifyClick(press, release);
      if (!decision.forward) { refuse('classify:' + decision.reason); return; }
      const facts = (getFacts && getFacts()) || {};
      if (!facts.appMouse || !facts.isAlt) { refuse('facts-inactive', facts); return; }
      const reports = encode({ col: press.col, row: press.row, cols: cell.cols, rows: cell.rows, mouse: facts.mouse });
      if (reports.refusalReason) { refuse('encode:' + reports.refusalReason, facts); return; }
      if (!reports.press || !reports.release) { refuse('encode:empty', facts); return; }
      const sent = send(reports.press + reports.release);
      if (!sent) refuse('send-refused', facts);
    }

    addListener(screenEl, 'mousedown', onMouseDown, { capture: true, passive: true });
    addListener(screenEl, 'mouseup', onMouseUp, { capture: true, passive: true });

    return {
      dispose() {
        disposed = true;
        pressState = null;
        if (screenEl && typeof screenEl.removeEventListener === 'function') {
          screenEl.removeEventListener('mousedown', onMouseDown, { capture: true });
          screenEl.removeEventListener('mouseup', onMouseUp, { capture: true });
        }
      },
    };
  }

  // Report-only diagnostics (Part B): aggregate wheel events into a single
  // per-gesture client-diag instead of one message per event. A gesture ends
  // 300ms (idleMs) after the last event with no new event; `now` is an
  // injected clock so tests use a fake timer instead of real time.
  function createWheelGestureRecorder({
    now, emit, idleMs = 300,
    setTimeoutFn = (typeof setTimeout === 'function' ? setTimeout : null),
    clearTimeoutFn = (typeof clearTimeout === 'function' ? clearTimeout : null),
  }) {
    let gesture = null;
    let idleTimer = null;

    function newGesture() {
      return {
        id: `${now()}-${Math.random().toString(36).slice(2, 8)}`,
        events: 0,
        routes: {},
        reportsSent: 0,
        clicksForwarded: 0,
        clickRefusalsTotal: 0,
        lastClickRefusal: null,
        bufferType: null,
        baseY: null,
        appMouse: null,
        isAlt: null,
        // Prove which provider branch ran (reader-capable vs not) in the summary.
        historyReader: null,
        mouseSource: null,
        frameTracking: null,
        sendTimestamps: [],
        rtts: [],
        pendingSendAt: null,
        deltaPxSamples: [],
        stepsSamples: [],
        readerEvents: 0,
        deltaModes: {},
        droppedAtStart: null,
        droppedLatest: null,
        // The gesture's own
        // direction/action split -- telemetry could not tell an up-fling from a down-fling, nor a
        // reader-enter from a swallow, without these.
        upEvents: 0,
        downEvents: 0,
        readerEnterEvents: 0,
        swallowedEvents: 0,
      };
    }

    function percentile(sorted, p) {
      if (!sorted.length) return 0;
      const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
      return sorted[index];
    }

    function finish() {
      if (!gesture) return;
      const g = gesture;
      gesture = null;
      if (idleTimer) { clearTimeoutFn(idleTimer); idleTimer = null; }
      const sorted = g.rtts.slice().sort((a, b) => a - b);
      // The
      // rollup of the raw wheel measurements noted per event via noteEvent -- how big each DOM
      // event's travel was (deltaPx), how many report steps it converted to (steps), and which
      // deltaMode dominated the gesture (the most frequent mode, -1 when the gesture had no events).
      const deltaPxSorted = g.deltaPxSamples.slice().sort((a, b) => a - b);
      const stepsSorted = g.stepsSamples.slice().sort((a, b) => a - b);
      let dominantMode = -1, dominantModeCount = -1;
      for (const key of Object.keys(g.deltaModes)) {
        if (g.deltaModes[key] > dominantModeCount) { dominantModeCount = g.deltaModes[key]; dominantMode = Number(key); }
      }
      const droppedSteps = g.droppedAtStart == null ? 0 : Math.max(0, g.droppedLatest - g.droppedAtStart);
      emit({
        type: 'client-diag',
        id: g.sessionId || '',
        event: 'wheel-gesture-summary',
        details: {
          gestureId: g.id,
          events: g.events,
          routes: g.routes,
          reportsSent: g.reportsSent,
          reportsPerEvent: g.events > 0 ? Math.round((g.reportsSent / g.events) * 100) / 100 : 0,
          clicksForwarded: g.clicksForwarded,
          clickRefusalsTotal: g.clickRefusalsTotal,
          lastClickRefusal: g.lastClickRefusal || null,
          bufferType: g.bufferType,
          baseY: g.baseY,
          appMouse: g.appMouse,
          isAlt: g.isAlt,
          historyReader: g.historyReader, // Does this session's provider have a reader source? (null = no event carried it)
          mouseSource: g.mouseSource || 'unknown', // probe: which evidence path (frame|tui-mode|xterm|unknown) answered
          frameTracking: g.frameTracking == null ? null : g.frameTracking, // probe: raw frame.surface.mouse.tracking
          rttP50: percentile(sorted, 50),
          rttP95: percentile(sorted, 95), // the tail latency
          rttP99: percentile(sorted, 99),
          deltaPxP50: percentile(deltaPxSorted, 50),
          deltaPxP95: percentile(deltaPxSorted, 95),
          stepsPerEventP95: percentile(stepsSorted, 95),
          deltaMode: dominantMode,
          readerEvents: g.readerEvents, // Events consumed by the open reader's native scroller (route 'reader')
          upEvents: g.upEvents, // Wheel events with deltaY < 0
          downEvents: g.downEvents, // Wheel events with deltaY > 0
          readerEnterEvents: g.readerEnterEvents, // Events that opened the continuous reader
          swallowedEvents: g.swallowedEvents, // Codex app-view wheel-downs CTM swallowed
          droppedSteps,
        },
      });
    }

    function scheduleIdleEnd() {
      if (idleTimer) clearTimeoutFn(idleTimer);
      idleTimer = setTimeoutFn(finish, idleMs);
    }

    function record(route, details = {}) {
      if (!gesture) gesture = newGesture();
      gesture.events += 1;
      gesture.routes[route] = (gesture.routes[route] || 0) + 1;
      // reportsSent is counted ONLY via noteReportsSent (the forwarder's send callback,
      // one call per actual batched send) -- ONE way reportsSent is counted, not per-event here.
      if (details.bufferType !== undefined) gesture.bufferType = details.bufferType;
      if (details.baseY !== undefined) gesture.baseY = details.baseY;
      if (details.appMouse !== undefined) gesture.appMouse = details.appMouse;
      if (details.isAlt !== undefined) gesture.isAlt = details.isAlt;
      if (details.historyReader !== undefined) gesture.historyReader = details.historyReader;
      if (details.mouseSource !== undefined) gesture.mouseSource = details.mouseSource;
      if (details.frameTracking !== undefined) gesture.frameTracking = details.frameTracking;
      if (details.sessionId !== undefined) gesture.sessionId = details.sessionId;
      // Direction + decided action per event, tallied as numbers (the client-diag detail
      // filter keeps numbers; an object of counters would be stripped before the durable row).
      if (typeof details.deltaY === 'number') {
        if (details.deltaY < 0) gesture.upEvents += 1;
        else if (details.deltaY > 0) gesture.downEvents += 1;
      }
      if (details.action === 'reader-enter') gesture.readerEnterEvents += 1;
      else if (details.action === 'swallow') gesture.swallowedEvents += 1;
      scheduleIdleEnd();
    }

    function noteSendAt(ts) {
      if (!gesture) return;
      gesture.pendingSendAt = ts;
    }

    function noteApplied(ts) {
      if (!gesture || gesture.pendingSendAt == null) return;
      gesture.rtts.push(Math.max(0, ts - gesture.pendingSendAt));
      gesture.pendingSendAt = null;
    }

    // reportsSent used to be computed synchronously inside record()'s per-event details
    // (one send per wheel event). createWheelSender's per-frame merge decouples the actual send
    // from any single wheel event, so the sender's own send callback reports the count here
    // instead -- reportsSent stays accurate; events/routes (still per-event, from record()) are
    // untouched.
    // Click extension: a forwarded click has no wheel event of its own, so it counts
    // through this sibling of noteReportsSent (same auto-start-a-gesture shape) rather than through
    // record(), and re-arms the idle timer so a click-only gesture still flushes and emits.
    function noteClickForwarded() {
      if (!gesture) gesture = newGesture();
      gesture.clicksForwarded += 1;
      scheduleIdleEnd();
    }

    // Review (root-cause instrumentation, no heal): tallies attachClickForwarder's NAMED refusal
    // reasons (one per early return) next to clicksForwarded, so a click that never sent shows up
    // as counted-and-explained instead of invisible. Two SCALARS, not an object map: the server's
    // client-diag detail filter (lib/client-diag-handler.js, out of this WP's file scope) only
    // forwards number/boolean/string/short-string-array fields into the durable diagnostics row
    // -- an object here would be silently stripped before it ever reached the table. `total` is
    // the count this gesture refused; `lastClickRefusal` is the most recent reason as a short
    // string, with `:<source>` appended for 'facts-inactive' (the getFacts() `source` that
    // answered -- frame/tui-mode/xterm/unknown) so the one reason worth debugging still carries
    // its evidence path. A full per-reason breakdown is the dev-rig probe's job, not this summary.
    function noteClickRefused(reason, facts) {
      if (!gesture) gesture = newGesture();
      const key = String(reason || 'unknown');
      gesture.clickRefusalsTotal += 1;
      gesture.lastClickRefusal = (key === 'facts-inactive' && facts && facts.source)
        ? `${key}:${facts.source}` : key;
      scheduleIdleEnd();
    }

    function noteReportsSent(n) {
      if (!gesture) gesture = newGesture();
      gesture.reportsSent += Math.max(0, Number(n) || 0);
    }

    // One call per DOM wheel event,
    // auto-starting a gesture like noteClickForwarded does.
    // Samples the event's own measurements (deltaPx, steps) for finish()'s percentile rollup and
    // tallies which deltaMode fired; re-arms the idle timer so the gesture stays open.
    function noteEvent({ deltaPx, deltaMode, steps, route } = {}) {
      if (!gesture) gesture = newGesture();
      if (route === 'reader') gesture.readerEvents += 1; // The reader's own events carry deltaPx and steps 0
      gesture.deltaPxSamples.push(Number(deltaPx) || 0);
      gesture.stepsSamples.push(Number(steps) || 0);
      const key = String(Number.isFinite(deltaMode) ? deltaMode : -1);
      gesture.deltaModes[key] = (gesture.deltaModes[key] || 0) + 1;
      scheduleIdleEnd();
    }

    // The sender's
    // `dropped` counter is cumulative for the sender's whole lifetime, not per gesture -- this
    // stamps the value seen at the FIRST call within a gesture as the baseline (g.droppedAtStart)
    // and keeps the latest value seen (g.droppedLatest); finish() reports their difference so a
    // gesture with no new drops reports 0 even if a prior gesture dropped steps.
    function noteDroppedSteps(totalDropped) {
      if (!gesture) gesture = newGesture();
      const n = Number(totalDropped) || 0;
      if (gesture.droppedAtStart == null) gesture.droppedAtStart = n;
      gesture.droppedLatest = n;
    }

    return {
      record, noteSendAt, noteApplied, noteReportsSent, noteClickForwarded, noteClickRefused,
      noteEvent, noteDroppedSteps,
    };
  }

  return Object.freeze({
    wheelFacts,
    decideWheel,
    wheelStepsForEvent,
    MAX_STEPS_PER_FRAME,
    DEFAULT_ROW_HEIGHT_PX,
    createWheelSender,
    classifyClick,
    attachClickForwarder,
    createWheelGestureRecorder,
  });
});
