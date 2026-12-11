(function (C) {
'use strict';
const S = C.S, P = C.parts;

  // Option B resume scrollback-seed dims guard. The resume seed must be serialized at THIS client's
  // width: Claude/Codex render history with cursor-forward (CSI C) positioning, so a seed serialized at
  // a DIFFERENT width (e.g. a stale post-restart mirror still at its pre-restart cols) scatters every
  // wrapped word when the client renders it. Decide whether to APPLY a seed snapshot, RETRY (re-request
  // until the mirror reflows to our width), or GIVE-UP (persistent mismatch — skip rather than scatter;
  // the visible-health retry can re-arm later after restore/snapshot preparation settles).
  function resumeSeedApplyDecision(o) {
    o = o || {};
    const sc = Number(o.serializedCols) || 0;
    const sr = Number(o.serializedRows) || 0;
    const cc = Number(o.clientCols) || 0;
    const cr = Number(o.clientRows) || 0;
    const attempts = Number(o.attempts) || 0;
    const maxAttempts = Number(o.maxAttempts) || 0;
    // Apply ONLY on a POSITIVE width match. Unknown dims on either side (a width-0 cached snapshot
    // racing into the seed window, or a serialize that lost its dims) must NOT be applied — seeding
    // at an unvalidated width is exactly what scatters wrapped history. The seed is optional scrollback
    // hydration (frames own the viewport), so retry until a width-stamped snapshot lands, then give up
    // (skip — never scatter). The visible-health retry can re-arm after restore/snapshot work settles.
    const colsMatch = !!sc && !!cc && sc === cc;
    const rowsMatch = !sr || !cr || sr === cr; // rows-tolerant when either side is unknown
    if (colsMatch && rowsMatch) return 'apply';
    return attempts < maxAttempts ? 'retry' : 'give-up';
  }

  // Decide whether a visible state-sync terminal that is otherwise "ready" still needs its
  // byte-path scrollback seed re-armed. State-sync frames render only the live viewport; if
  // the early resume seed loses a race to restore/snapshot preparation, the terminal can look
  // ready with baseY≈0 forever. This predicate keeps the recovery generic and throttled.
  function visibleScrollbackSeedDecision(o) {
    o = o || {};
    if (o.stateSyncEnabled !== true) return 'skip';
    if (o.visible !== true || o.hasTerm !== true) return 'skip';
    if (o.bufferType === 'alternate') return 'skip';
    if (o.restoreDeferred || o.largeResumeLoading) return 'skip';
    if (o.providerScrollbackCleared && !o.resumeRecovery && !o.force) return 'skip';
    if (o.pending || o.timerActive) return 'skip';
    const healthAttempts = Number(o.healthAttempts) || 0;
    const maxHealthAttempts = Number(o.maxHealthAttempts) || 0;
    if (!o.force && maxHealthAttempts > 0 && healthAttempts >= maxHealthAttempts) return 'skip';
    const baseY = Number(o.baseY) || 0;
    const threshold = Number(o.emptyBaseYThreshold) || 0;
    if (baseY >= threshold) return 'skip';
    const now = Number(o.now) || 0;
    const last = Number(o.lastSeedRequestAt) || 0;
    const minInterval = Number(o.minIntervalMs) || 0;
    if (!o.force && now > 0 && last > 0 && minInterval > 0 && now - last < minInterval) {
      return 'wait';
    }
    return 'seed';
  }
  function isInPlaceRestoreReason(reason) {
    const r = String(reason || '');
    if (S._INPLACE_RESTORE_REASONS.has(r)) return true;
    for (let i = 0; i < S._INPLACE_RESTORE_PREFIXES.length; i++) {
      if (r.indexOf(S._INPLACE_RESTORE_PREFIXES[i]) === 0) return true;
    }
    return false;
    // EXCLUDED on purpose: codex-final-exit / exited-final-cache — the frame stream STOPS at exit, so the
    // final clean-snapshot IS the authoritative last paint and must apply, not skip.
  }

  function renderDisplayModeRank(mode) {
    const m = String(mode || '').toLowerCase();
    if (!m) return 0;
    if (m === 'terminal-raw' || m === 'raw-terminal' || m === 'serialized-terminal') return 1;
    if (m === 'terminal-markdown' || m === 'structured-terminal') return 2;
    if (m === 'terminal-ansi-live' || m === 'live-terminal' || m === 'html-markdown' || m === 'activity-card') return 3;
    return 0;
  }

  function snapshotWouldDowngradeDisplay(o) {
    const current = renderDisplayModeRank(o && o.currentDisplayMode);
    const incoming = renderDisplayModeRank(o && o.incomingDisplayMode);
    return current > 0 && incoming > 0 && incoming < current;
  }

  // Does a snapshot payload NET into the alternate screen buffer? Same semantics as
  // lib/codex-rollout-snapshot.js's viewportEntersAltScreen (kept in sync deliberately —
  // this file runs client-side and cannot require() the server lib): a full-screen TUI
  // frame begins with the alt-screen ENTER (\x1b[?1049h, or legacy \x1b[?47h / \x1b[?1047h)
  // and, unless it later leaves, stays there. Return true when the LAST toggle in the text
  // is an enter, so the caller treats the payload as one that would flip the browser xterm
  // to the alt buffer.
  function payloadEntersAltScreen(text) {
    const s = String(text == null ? '' : text);
    const re = /\x1b\[\?(?:1049|1047|47)([hl])/g;
    let m; let inAlt = false;
    while ((m = re.exec(s))) inAlt = m[1] === 'h';
    return inAlt;
  }

  // Restore guard: how a snapshot payload lands in the live terminal. Returns
  //   apply    — RIS+replay (byte path; planCard; authoritative repair/final-exit; poisoned-alt rescue).
  //   cold     — empty viewport, nothing to protect → apply.
  //   history  — composed Codex rollout payload: hydrate prompt/history metadata only, write nothing.
  //   keyframe — a provider-owned alt-screen overlay; repair through a state-sync keyframe.
  //   skip     — in-place refresh over good content; the frame stream owns the viewport.
  // A composed payload never replays into the live terminal: the history reader owns transcript rows.
  // The state-sync keyframe paints the viewport; history is
  // read in the reader.
  // A secondary-push reaching a non-secondary client is refused in onSnapshot before this runs.
  function snapshotRestoreMode(o) {
    o = o || {};
    if (!o.stateSync) return 'apply';            // byte path owns its own restores
    const genuineOverlay = o.serverAltScreen === true || o.composedViewportAlt === true || o.composedEntersAlt === true;
    if (o.composed) {
      if (o.planCard) return 'apply';
      if (o.typing) return 'history';         // provider frames exclusively own active input
      if (o.frameOwnedViewport && genuineOverlay) return 'keyframe'; // outranks authoritative repair
      if (o.authoritative) return 'apply';
      if (o.clientAltBuffer === true && !genuineOverlay) return 'apply'; // poisoned-alt rescue
      return 'history';
    }
    if (!o.hasContent) return 'cold';            // empty/blank viewport → no live frame to protect
    if (o.planCard) return 'apply';              // a proven agent-authored card must remain visible
    if (o.typing) return 'skip';                 // provider frames exclusively own active input
    if (o.provisionalInterim && o.authoritative) return 'apply'; // repair legacy interim only with a fresh authority
    if (o.frameOwnedViewport) return genuineOverlay ? 'keyframe' : 'apply'; // alt overlay repairs via keyframe
    if (o.authoritative) return 'apply';         // explicit non-frame-owned repair/final-exit snapshots are allowed
    if (snapshotWouldDowngradeDisplay(o)) return 'skip'; // never replace a richer live/projection view with raw bytes
    if (o.frameAfterRestoreRequest) return 'skip'; // newer accepted frame wins over late restore payloads
    // A SETTLED Codex session defers to its tuned routine-clean / render-health / durable-final guards;
    // a RUNNING Codex viewport is owned by the live frame stream exactly like Claude.
    if (o.codexSession && !o.codexRunning) return 'apply';
    if (isInPlaceRestoreReason(o.restoreReason)) return 'skip'; // Claude OR running Codex → frames win
    return 'apply';                              // cold-over-content / unknown reason → unchanged
  }

  // A `frame.surface.mouse` from an applied keyframe/delta, or null when the frame carries no
  // mouse signal at all. "No signal" and "a shape this protocol does not define" are the SAME
  // answer on purpose: a half-understood object must never masquerade as evidence. Note what
  // null means to the CALLER — it is not a refusal, it is "this source said nothing", so
  // terminalMouseState falls through to tui-mode and then to xterm before concluding 'unknown'.
  // The shape rule is exactly lib/state-sync/surface-mouse.js's isValidSurfaceMouse — two named
  // keys, both from the vocabulary above — and the parity test sweeps both against each other.
  function surfaceMouseOfFrame(frame) {
    const mouse = frame && frame.surface && frame.surface.mouse;
    if (!mouse || typeof mouse !== 'object' || Array.isArray(mouse)) return null;
    if (Object.keys(mouse).length !== 2) return null;
    if (!S.MOUSE_TRACKING_VALUES.includes(mouse.tracking)) return null;
    if (!S.MOUSE_ENCODING_VALUES.includes(mouse.encoding)) return null;
    return Object.freeze({ tracking: mouse.tracking, encoding: mouse.encoding });
  }

  // The client's ONE belief about whether the app wants the mouse, in precedence order, with
  // first-DEFINED (not first-truthy) semantics:
  //   1. `frame.surface.mouse` from the most recently applied frame — server ground truth, minted
  //      from the headless mirror's own parsed modes, correct even for an ADOPTED pty.
  //   2. `tui-mode` (session._tuiAppMouse / _tuiMouseEnc) — the low-latency fast path that beats the
  //      first frame. `false` here is a DEFINITE no; only `undefined` (no tui-mode ever arrived)
  //      falls through.
  //   3. xterm's own `coreMouseService.activeProtocol` — last, and never expected to fire today: the
  //      mouse-enable DECSETs are stripped from the browser fan-out, so the browser xterm
  //      cannot activate a protocol on a live stream.
  // Nothing defined at all is 'unknown', NOT "the app does not want the mouse".
  //   o: { frameMouse, tuiAppMouse, tuiMouseEnc, xtermProtocol, xtermEncoding }
  //   -> { active, mouse: { tracking, encoding } | null, source: 'frame'|'tui-mode'|'xterm'|'unknown' }
  function terminalMouseState(o) {
    o = o || {};
    const frameMouse = surfaceMouseOfFrame({ surface: { mouse: o.frameMouse } });
    if (frameMouse) return { active: frameMouse.tracking !== 'none', mouse: frameMouse, source: 'frame' };
    // xterm's encoding is the app's own negotiated choice observed live ONLY when xterm is actually
    // TRACKING (activeProtocol !== 'NONE'). The mouse-enable DECSETs are stripped from the browser
    // fan-out, so with no active protocol xterm's activeEncoding is just its untouched
    // default ('DEFAULT') -- never evidence of what the app asked for -- and letting it win here
    // silently overrode tui-mode's own DECSET-scan hint with that default (SGR reports came out
    // as X10). So it refines tui-mode's hint only while tracking; otherwise
    // tui-mode's hint decides, then 'x10' (honour verbatim -- refine, never override, with
    // untracked noise).
    const xtermTracking = o.xtermProtocol !== undefined && o.xtermProtocol !== null && o.xtermProtocol !== 'NONE';
    const encoding = (xtermTracking && S.XTERM_ENCODING_TO_WIRE[String(o.xtermEncoding)])
      || S.XTERM_ENCODING_TO_WIRE[String(o.tuiMouseEnc)] || 'x10';
    if (o.tuiAppMouse !== undefined && o.tuiAppMouse !== null) {
      const tracking = o.tuiAppMouse ? 'any' : 'none';
      return { active: !!o.tuiAppMouse, mouse: { tracking, encoding: o.tuiAppMouse ? encoding : 'x10' }, source: 'tui-mode' };
    }
    if (o.xtermProtocol && o.xtermProtocol !== 'NONE') {
      return { active: true, mouse: { tracking: 'any', encoding }, source: 'xterm' };
    }
    return { active: false, mouse: null, source: 'unknown' };
  }

  // A wheel over an alternate-buffer TUI is a MOUSE REPORT in the app's own negotiated encoding, or
  // NOTHING. It is never a cursor-arrow key: the pre-09-14 `else { seq = up ? '\x1b[A' :
  // '\x1b[B' }` arm — which leaked keystrokes into whatever the app had focused, and into Claude's
  // composer history — is DELETED, not gated. Absent proof of mouse tracking for this session the
  // encoder forwards zero bytes and NAMES the refusal, so the caller can tell the user rather than
  // swallowing the gesture (the alternate buffer has no local scrollback to scroll instead).
  // This encoder
  // turns ONE direction into ONE report in the app's proven encoding; how many reports a frame
  // carries is decided by the sender in terminal-wheel.js (round(|deltaY| in rows) per event,
  // summed per frame, capped) — the encoder has no distance or multiplier logic by design.
  // Shared x10/utf8 coordinate byte: +32 bias, floored at 1, capped at 223 (the format's hard
  // ceiling -- 1005/utf8 only differs from x10 above that, and CTM never produces a larger cell).
  // Shared by altScreenWheelReport and altScreenClickReports so the two encoders' x10 arms
  // stay byte-identical by construction, not by copy.
  function _x10MouseCoordCap(n) {
    return String.fromCharCode(32 + Math.min(Math.max(n, 1), 223));
  }

  //   o: { direction: -1 | 1, col, row, cols, rows, mouse: { tracking, encoding } | null }
  //   -> { data, refusalReason: 'mouse-mode-unknown' | 'mouse-encoding-unsupported' | null }
  function altScreenWheelReport(o) {
    o = o || {};
    const mouse = o.mouse && S.MOUSE_TRACKING_VALUES.includes(o.mouse.tracking)
      && S.MOUSE_ENCODING_VALUES.includes(o.mouse.encoding) ? o.mouse : null;
    // A proven `tracking: 'none'` and no signal at all are different EVIDENCE but the same output:
    // there is nothing this app accepts, so nothing is sent. One refusal reason covers both.
    if (!mouse || mouse.tracking === 'none') return { data: '', refusalReason: 'mouse-mode-unknown' };
    // SGR-pixels (DECSET 1016) reports the pointer in PIXELS, not cells. This encoder is handed
    // cell coordinates and has no pixel geometry, and inventing one by multiplying by a cell size
    // would send the app a coordinate CTM made up. Refuse instead (fail closed): a named
    // refusal the handler surfaces beats a plausible lie. Decided before direction for the same
    // reason the mouse-mode refusal is: the answer does not depend on which way the wheel moved.
    if (mouse.encoding === 'sgr-pixels') return { data: '', refusalReason: 'mouse-encoding-unsupported' };
    const direction = Math.sign(Number(o.direction) || 0);
    if (!direction) return { data: '', refusalReason: null };
    const up = direction < 0;
    const col = Math.max(1, Math.min(Number(o.col) || 1, Number(o.cols) || 1));
    const row = Math.max(1, Math.min(Number(o.row) || 1, Number(o.rows) || 1));
    const btn = up ? 64 : 65; // SD/SU wheel buttons: 64 + (0 up | 1 down)
    let seq;
    if (mouse.encoding === 'sgr') { // DECSET 1006: CSI < Cb ; Cx ; Cy M, decimal, unbiased button
      seq = '\x1b[<' + btn + ';' + col + ';' + row + 'M';
    } else if (mouse.encoding === 'urxvt') { // DECSET 1015: CSI Cb ; Cx ; Cy M, decimal but with the
      // SAME 32 bias as X10 on the button (and only on the button); coordinates are plain 1-based
      // decimals, which is the whole point of 1015 — it escapes X10's 223-cell ceiling.
      seq = '\x1b[' + (32 + btn) + ';' + col + ';' + row + 'M';
    } else { // x10 (DECSET 1000 default) and utf8 (1005) share this byte form for every coordinate
      // <= 223, i.e. every real CTM geometry: \x1b[M <32+btn> <32+col> <32+row>, capped at 223.
      seq = '\x1b[M' + String.fromCharCode(32 + btn) + _x10MouseCoordCap(col) + _x10MouseCoordCap(row);
    }
    return { data: seq, refusalReason: null };
  }

  // A plain click over
  // a mouse-claiming alt-screen TUI is a PRESS then RELEASE mouse report pair of button 0 at the
  // pointer's cell, in the app's proven encoding, or nothing at all -- the SAME refusal rules as
  // altScreenWheelReport: a proven `tracking: 'none'` and no signal at all both refuse with
  // 'mouse-mode-unknown'; SGR-pixels (DECSET 1016) refuses with 'mouse-encoding-unsupported' (pixel
  // geometry this encoder does not have). classifyClick (terminal-wheel.js) is what keeps drags,
  // modifier-clicks, multi-clicks and non-primary buttons from ever reaching this encoder.
  //   o: { col, row, cols, rows, mouse: { tracking, encoding } | null }
  //   -> { press: string, release: string, refusalReason: 'mouse-mode-unknown' | 'mouse-encoding-unsupported' | null }
  function altScreenClickReports(o) {
    o = o || {};
    const mouse = o.mouse && S.MOUSE_TRACKING_VALUES.includes(o.mouse.tracking)
      && S.MOUSE_ENCODING_VALUES.includes(o.mouse.encoding) ? o.mouse : null;
    if (!mouse || mouse.tracking === 'none') {
      return { press: '', release: '', refusalReason: 'mouse-mode-unknown' };
    }
    if (mouse.encoding === 'sgr-pixels') {
      return { press: '', release: '', refusalReason: 'mouse-encoding-unsupported' };
    }
    const col = Math.max(1, Math.min(Number(o.col) || 1, Number(o.cols) || 1));
    const row = Math.max(1, Math.min(Number(o.row) || 1, Number(o.rows) || 1));
    let press, release;
    if (mouse.encoding === 'sgr') { // DECSET 1006: press CSI < Cb ; Cx ; Cy M, release the SAME with m
      press = '\x1b[<0;' + col + ';' + row + 'M';
      release = '\x1b[<0;' + col + ';' + row + 'm';
    } else if (mouse.encoding === 'urxvt') { // DECSET 1015: decimal CSI Cb ; Cx ; Cy M, the SAME 32
      // bias as X10 on the button; release is button code 3 (32 + 3 = 35), same as X10 below.
      press = '\x1b[' + 32 + ';' + col + ';' + row + 'M';
      release = '\x1b[' + 35 + ';' + col + ';' + row + 'M';
    } else { // x10 (DECSET 1000 default) and utf8 (1005) share this byte form; release is button 3.
      press = '\x1b[M' + String.fromCharCode(32 + 0) + _x10MouseCoordCap(col) + _x10MouseCoordCap(row);
      release = '\x1b[M' + String.fromCharCode(32 + 3) + _x10MouseCoordCap(col) + _x10MouseCoordCap(row);
    }
    return { press, release, refusalReason: null };
  }

  // Empty-scrollback wheel-up dead zone. A codex pane can end up with content in the
  // viewport but EMPTY xterm scrollback (buffer.active.baseY === 0) — proven live. In that state
  // wheel-up is a total no-op: altScreenWheelReport forwards only with PROVEN mouse tracking,
  // xterm's native scroll requires hasScrollback (baseY > 0), there is no scrollbar (the
  // DOM viewport never grows), and nothing re-requests the server's composed history snapshot —
  // which ALWAYS exists for codex sessions (the composed seed for claude is retired; normal
  // Claude composer wheels are instead kept native by terminalWheelRoute). This decides when to break the
  // dead zone by requesting a fresh snapshot; it does not perform the request itself
  // (pure + total — the caller owns the actual send + throttle bookkeeping).
  //   o: { deltaY, baseY, bufferType, isAlt, agentKind ('codex'|'claude'|''),
  //        exited, lastRequestAtMs, nowMs, throttleMs (default 4000) }
  function wheelDeadZoneSnapshotRequest(o) {
    o = o || {};
    // A mouse-claiming
    // fullscreen app owns its whole history -- there is no composed seed to lazily request for it.
    if (o.appMouse === true && o.isAlt === true) return false;
    if (!(Number(o.deltaY) < 0)) return false;    // only wheel-UP is starved by empty scrollback
    if (Number(o.baseY) !== 0) return false;      // scrollback exists -> local-scroll path owns this
    if (o.bufferType === 'alternate') return false; // a real alt-screen surface has its own path
    if (o.agentKind !== 'codex') return false; // only codex has a composed seed to request
    if (o.exited) return false;
    const throttleMs = Number(o.throttleMs) > 0 ? Number(o.throttleMs) : 4000;
    const last = Number(o.lastRequestAtMs) || 0;
    const now = Number(o.nowMs) || 0;
    return now - last >= throttleMs;
  }

  // Alternate-buffer TUIs own their own wheel input; returns 'forward' | 'native' | 'snapshot-request'.
  // The result set is CLOSED at those three:
  // there is no 'history' route — a wheel never mounts an overlay.
  //   o: { deltaY, bufferType, baseY, viewportY, agentKind, isAlt, providerOwnsViewport, exited,
  //        appMouse = false, scrollbarParked = false, mouse: { tracking, encoding } | null }
  // `mouse` is the session's proven mouse state. It is deliberately NOT a routing input for
  // rule 2 (alternate buffer forwards regardless) -- what an unproven mouse changes there is the BYTES
  // (a mouse report, or nothing at all), which altScreenWheelReport owns. `appMouse` IS a
  // routing input: it is `terminalMouseState(...).active`, the same proven-mouse belief, and it
  // decides the route itself for an alt-screen session, ahead of every other rule. It is accepted here
  // so the caller passes one fact set to both this and altScreenWheelReport, and so the closed-set
  // matrix test enumerates the same input space the handler actually produces.
  function terminalWheelRoute(o) {
    o = o || {}; const direction = Math.sign(Number(o.deltaY) || 0);
    if (!direction || o.exited) return 'forward';
    // The wheel follows
    // the proven mouse claim, not client buffer/agentKind/baseY -- a mouse-claiming alt-screen app
    // owns BOTH directions. The one exception is a viewport parked mid-scrollback by a scrollbar drag
    // (not the wheel): that keeps scrolling locally to its edges and never hands off (see decideWheel).
    if (o.appMouse === true && o.isAlt === true) return o.scrollbarParked === true ? 'native' : 'forward';
    if (o.bufferType === 'alternate') return 'forward';
    // Claude's composed seed is retired, but a normal composer remains isolated from PTY wheel
    // input. A genuine server-reported alternate viewport keeps the established app-owned route.
    if (o.bufferType === 'normal' && o.agentKind === 'claude' && o.isAlt !== true) return 'native';
    const baseY = Math.max(0, Number(o.baseY) || 0);
    const viewportY = Math.max(0, Number(o.viewportY) || 0);
    if (baseY > 0) {
      // xterm's own ScrollableElement owns the wheel while there is scrollback to
      // move through. At the bottom, wheel-down cannot move xterm any further; hand
      // that direction back to a provider-owned TUI viewport instead of swallowing
      // it forever.
      if (direction > 0 && viewportY >= baseY && o.providerOwnsViewport === true) return 'forward';
      return 'native';
    }
    if (direction < 0 && o.agentKind === 'codex') {
      return 'snapshot-request';
    }
    return 'forward';
  } // A rendered repaint is not a cold seed -- coldSeedSatisfied below requires THIS socket generation's own terminal-bootstrap to have actually finalized.
  function coldSeedSatisfied(o) { o = o || {}; const g = Number(o.socketGeneration) || 0; if (o.projectionIsCurrent !== true || g <= 0) return false; if (!(Number(o.contentAppliedSeq) > 0 || Number(o.renderedSeq) > 0)) return false; return Number(o.seedSocketGeneration) === g; }
  function hotTerminalReuseDecision(facts) {
    const f = facts || {};
    if (f.needsAuthoritativeSnapshot || f.serverDroppedOutput) {
      return { reusable: false, reason: 'authoritative-snapshot-required' };
    }
    if (f.needsDeltaCatchup) return { reusable: false, reason: 'delta-catchup-required' };
    if (f.queueTruncated) return { reusable: false, reason: 'queue-truncated' };
    const terminalCols = Math.floor(Number(f.terminalGrid && f.terminalGrid.cols) || 0);
    const terminalRows = Math.floor(Number(f.terminalGrid && f.terminalGrid.rows) || 0);
    const authoritativeCols = Math.floor(Number(f.authoritativeGrid && f.authoritativeGrid.cols) || 0);
    const authoritativeRows = Math.floor(Number(f.authoritativeGrid && f.authoritativeGrid.rows) || 0);
    const gridsKnown = terminalCols > 0 && terminalRows > 0
      && authoritativeCols > 0 && authoritativeRows > 0;
    if (gridsKnown && (terminalCols !== authoritativeCols || terminalRows !== authoritativeRows)) {
      return { reusable: false, reason: 'authoritative-grid-mismatch' };
    }
    return { reusable: true, reason: 'freshness-clear' };
  }

  // Absolute frame-liveness watchdog trigger. State-sync frames own the live
  // viewport end-to-end; if they stop applying for ANY reason (a bad reassert-dims skip
  // loop, a stalled in-flight frame the worker's own lost-ack sweep hasn't caught yet, a
  // dropped keyframe-req), the viewport freezes with no other recovery path — the
  // reconciler's decide() only ever sees the fp/localSeq it's fed, and a frame-owned
  // session starves those too (see shouldAdoptServerLifecycle's frameOwned note in
  // terminal-reconciler.js). This is a deliberately dumb, ABSOLUTE backstop: it doesn't
  // care WHY frames stopped, only that _stateSyncLastRenderedAt has gone stale while the
  // session is demonstrably still live (generating, or its heartbeat fingerprint moved
  // since we last checked). Pure + node-testable; the caller supplies wall-clock facts.
  //   facts: { frameOwned, hidden, generating, fpChanged, lastRenderedAt, now, lastWatchdogFiredAt,
  //            unproductiveCount }
  //   opts:  { staleMs (default 10000), throttleMs (default 30000) }
  // Returns 'trigger' | 'skip'.
  //
  // F1 — hidden-tab gate: a backgrounded tab has rAF paused and setInterval/setTimeout clamped to
  // ~1/min, so a rendered frame can never land inside the stale window while hidden — this watchdog
  // would otherwise fire once a minute forever, each firing sending subscribe+keyframe-req for a
  // frame the tab structurally cannot apply (session_diagnostics saturates at a steady rate
  // for hours). `hidden` is caller-supplied (index.html passes document.hidden) so the tab-visibility
  // fact stays out of this pure function and the skip stays unit-testable.
  //
  // F2 — escalating backoff: a firing that never produces a rendered frame before the next check
  // (caller tracks this via unproductiveCount, reset to 0 the moment ANY frame renders) means the
  // rescue keyframe isn't fixing anything — re-firing every `throttleMs` at a session that can't be
  // helped just adds more server-side serialize + fan-out load. Double the effective throttle per
  // consecutive unproductive firing, capped at 5 minutes.
  function frameLivenessWatchdogDecision(facts, opts) {
    const f = facts || {};
    const o = opts || {};
    if (!f.frameOwned) return 'skip';
    if (f.hidden) return 'skip';
    if (!f.generating && !f.fpChanged) return 'skip'; // nothing live to protect right now
    const lastRenderedAt = Number(f.lastRenderedAt) || 0;
    if (!lastRenderedAt) return 'skip'; // never rendered yet — the cold-mismatched-keyframe path owns this
    const now = Number(f.now) || 0;
    const staleMs = Number(o.staleMs) > 0 ? Number(o.staleMs) : 10000;
    if (now - lastRenderedAt < staleMs) return 'skip';
    const baseThrottleMs = Number(o.throttleMs) > 0 ? Number(o.throttleMs) : 30000;
    const unproductiveCount = Math.max(0, Number(f.unproductiveCount) || 0);
    const throttleMs = Math.min(baseThrottleMs * Math.pow(2, unproductiveCount), 300000);
    const lastFired = Number(f.lastWatchdogFiredAt) || 0;
    if (lastFired && now - lastFired < throttleMs) return 'skip';
    return 'trigger';
  }

  function frameReceiptDisposition(facts) {
    const f = facts || {};
    if (f.applied) return 'applied';
    if (f.activation === 'buffer') return 'buffered';
    if (f.activation === 'reject-stale-seed') return 'rejected-stale-seed';
    if (f.activation === 'reject-stale-generation') return 'rejected-stale-generation';
    if (String(f.activation || '').includes('epoch')) return 'rejected-stale-epoch';
    if (f.grid === 'reject') return 'rejected-grid';
    if (f.localRestore) return 'rejected-local-restore';
    if (f.dims === 'reassert') return 'rejected-dims';
    return 'buffered';
  }

  function createReceiptLimiter(opts) {
    const maxPerSecond = Math.max(1, Number(opts && opts.maxPerSecond) || 4);
    let windowStartedAt = 0;
    let sent = 0;
    const pending = new Map();
    const reset = (now) => {
      if (!windowStartedAt || now - windowStartedAt >= 1000) {
        windowStartedAt = now;
        sent = 0;
        return true;
      }
      return false;
    };
    return {
      offer(receipt, nowValue) {
        const now = Number(nowValue) || Date.now();
        reset(now);
        const normalized = {
          id: String(receipt && receipt.id || ''),
          seq: Math.max(0, Number(receipt && receipt.seq) || 0),
          disposition: S.FRAME_RECEIPT_DISPOSITIONS.has(receipt && receipt.disposition)
            ? receipt.disposition : 'buffered',
        };
        if (Number(receipt && receipt.socketGeneration) > 0) normalized.socketGeneration = Number(receipt.socketGeneration);
        if (Number(receipt && receipt.activationEpoch) > 0) normalized.activationEpoch = Number(receipt.activationEpoch);
        if (receipt && receipt.activationKeyframe === true) normalized.activationKeyframe = true;
        if (Object.hasOwn(receipt || {}, 'baseSeq')) normalized.baseSeq = Math.max(0, Number(receipt.baseSeq) || 0);
        if (Number(receipt && receipt.gridRevision) > 0) normalized.gridRevision = Number(receipt.gridRevision);
        if (Object.hasOwn(receipt || {}, 'baseGridRevision')) {
          normalized.baseGridRevision = Math.max(0, Number(receipt.baseGridRevision) || 0);
        }
        if (Number(receipt && receipt.frameCols) > 0) normalized.frameCols = Number(receipt.frameCols);
        if (Number(receipt && receipt.frameRows) > 0) normalized.frameRows = Number(receipt.frameRows);
        if (sent < maxPerSecond) {
          sent += 1;
          return [normalized];
        }
        pending.set(normalized.id, normalized);
        return [];
      },
      flush(nowValue) {
        const now = Number(nowValue) || Date.now();
        reset(now);
        const out = [];
        for (const [id, receipt] of pending) {
          if (sent >= maxPerSecond) break;
          pending.delete(id);
          sent += 1;
          out.push(receipt);
        }
        return out;
      },
      pendingCount() { return pending.size; },
    };
  }

  function frameGateV2Decision(facts) {
    const f = facts || {};
    if (f.rescue) return { action: 'accept', reason: 'rescue' };
    if (f.activation === 'buffer') return { action: 'buffer', reason: 'activation' };
    if (f.activation && f.activation !== 'accept') return { action: 'reject', reason: f.activation };
    if (f.localRestore) return { action: 'reject', reason: 'local-restore' };
    if (f.dims === 'reassert') return { action: 'reject', reason: 'dims' };
    return { action: 'accept', reason: 'normal' };
  }

  function dimsReassertV2Decision(facts) {
    const f = facts || {};
    const streak = Math.max(0, Number(f.streak) || 0);
    if (f.decision !== 'reassert') return { action: 'accept', streak: 0 };
    if (streak >= 3) {
      return {
        action: 'capitulate',
        streak: 0,
        diagnostic: 'dims-reassert-capitulated',
      };
    }
    return { action: 'skip', streak: streak + 1 };
  }

  function authoritativeRecoveryGridDecision(facts) {
    const f = facts || {};
    if (!f.visible || f.hidden) return { action: 'reschedule' };
    const proposed = f.proposed || {};
    const cols = Math.floor(Number(proposed.cols));
    const rows = Math.floor(Number(proposed.rows));
    if (!Number.isFinite(cols) || !Number.isFinite(rows) || cols <= 0 || rows <= 0) {
      return { action: 'reschedule' };
    }
    return { action: 'send', cols, rows };
  }

  function terminalGridOverflowDecision(facts) {
    const f = facts || {};
    const mirrorRows = Math.floor(Number(f.mirrorRows));
    const cellHeight = Number(f.cellHeight);
    const containerHeight = Number(f.containerHeight);
    return mirrorRows > 0 && cellHeight > 0 && containerHeight > 0
      && mirrorRows * cellHeight > containerHeight;
  }

  function reconcileDampingDecision(previous, facts) {
    const f = facts || {};
    const state = { ...(previous || {}) };
    if (!f.enabled) return { action: f.divergent ? 'fire' : 'ok', state };
    if (f.restoring) {
      state.postRestoreBeats = 1;
      state.divergentIdleBeats = 0;
      return { action: 'suppress', state };
    }
    if (state.postRestoreBeats > 0) {
      state.postRestoreBeats -= 1;
      state.divergentIdleBeats = 0;
      return { action: 'suppress', state };
    }
    if (!f.divergent || !f.idle) {
      state.divergentIdleBeats = 0;
      return { action: f.divergent ? 'wait' : 'ok', state };
    }
    state.divergentIdleBeats = Math.max(0, Number(state.divergentIdleBeats) || 0) + 1;
    return {
      action: state.divergentIdleBeats >= 2 ? 'fire' : 'arm',
      state,
    };
  }

  function reconcileCompletionDecision(inFlightUntilValue, nowValue) {
    const deadline = Math.max(0, Number(inFlightUntilValue) || 0);
    const parsedNow = Number(nowValue);
    const now = Number.isFinite(parsedNow) ? parsedNow : Date.now();
    if (deadline > now) return { action: 'hold', inFlightUntil: deadline };
    return { action: 'release', inFlightUntil: 0 };
  }

  function wakeStageDecision(facts) {
    const f = facts || {};
    if ((Number(f.visibleForMs) || 0) < 2000) return { action: 'wait' };
    const activeId = String(f.activeId || '');
    const sessionIds = Array.isArray(f.sessionIds) ? f.sessionIds.map(String) : [];
    return {
      action: 'wake',
      active: activeId && sessionIds.includes(activeId) ? [activeId] : [],
      lazy: sessionIds.filter((id) => id !== activeId),
    };
  }

  function noteDestructiveRestore(previous, nowValue, sourceValue) {
    const now = Number(nowValue) || Date.now();
    const events = Array.isArray(previous && previous.events)
      ? previous.events
        .map((event) => (event && typeof event === 'object'
          ? { at: Number(event.at) || 0, source: String(event.source || 'snapshot').slice(0, 64) }
          : { at: Number(event) || 0, source: 'snapshot' }))
        .filter((event) => now - event.at <= 30000)
      : [];
    events.push({
      at: now,
      source: String(sourceValue || 'snapshot').slice(0, 64),
    });
    const stabilizing = events.length >= 3;
    return {
      events,
      count: events.length,
      stabilizing,
      diagnostic: stabilizing ? 'resume-render-storm' : '',
    };
  }
C.parts.altScreen = { resumeSeedApplyDecision, visibleScrollbackSeedDecision, isInPlaceRestoreReason, renderDisplayModeRank, snapshotWouldDowngradeDisplay, payloadEntersAltScreen, snapshotRestoreMode, surfaceMouseOfFrame, terminalMouseState, _x10MouseCoordCap, altScreenWheelReport, altScreenClickReports, wheelDeadZoneSnapshotRequest, terminalWheelRoute, coldSeedSatisfied, hotTerminalReuseDecision, frameLivenessWatchdogDecision, frameReceiptDisposition, createReceiptLimiter, frameGateV2Decision, dimsReassertV2Decision, authoritativeRecoveryGridDecision, terminalGridOverflowDecision, reconcileDampingDecision, reconcileCompletionDecision, wakeStageDecision, noteDestructiveRestore };
})(globalThis.__StateSyncClientCore);
