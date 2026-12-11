(function (root, factory) {
  const api = factory(root);
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.RelayRecycle = api;
})(typeof window !== 'undefined' ? window : globalThis, function (root) {
  'use strict';

  // The page half of the recycle.
  //
  // The page already computes `terminal_ack_gap` (public/js/client-health-core.js:425,
  // `classifyTerminalBoundary`). When that gap holds for 5 s on a session that lives on a BOX, the
  // page asks the hub to replace that viewer link — a reload without the reload and with NO
  // replay: the cue says the keys may not have arrived, and it never claims they did.
  //
  // Everything in `createRelayRecycleWatcher` is PURE (injected clock, injected transport, injected
  // cue sink), so the whole state machine is unit-testable with no DOM and no socket. The DOM/socket
  // wiring below is the only impure part and is deliberately thin.

  const RELAY_RECYCLE_TYPE = 'relay-recycle';
  const RELAY_RECYCLE_RESULT_TYPE = 'relay-recycle-result';
  const REASON_TERMINAL_ACK_GAP = 'terminal_ack_gap';
  // The page decides after 5 s of a CONTINUOUS gap, and sends at most one per session per 30 s.
  const DEFAULT_AFTER_MS = 5000;
  const DEFAULT_PER_SESSION_GAP_MS = 30000;
  // The cue clears on the first frame after the send, or after 15 s; if the gap still holds 5 s
  // after the recycle, the pane stops saying "reconnecting" and says the keys may be lost.
  const CUE_MAX_MS = 15000;
  const CUE_VERIFY_MS = 5000;
  const CUE_RECONNECTING = 'reconnecting';
  const CUE_UNDELIVERED = 'undelivered';

  function numberOr(value, fallback) {
    const number = Number(value);
    return Number.isFinite(number) ? number : fallback;
  }

  function nonNegative(value, fallback) {
    return Math.max(0, numberOr(value, fallback));
  }

  function sequenceOf(value) {
    return Math.max(0, Math.floor(numberOr(value, 0)));
  }

  /**
   * The pure watcher. The host feeds it the ack ledger (`observe`), each
   * frame it applies (`noteFrame`) and each hub reply (`noteResult`); the host also calls `tick()`
   * between events so the cue's 5 s / 15 s edges land without traffic.
   */
  function createRelayRecycleWatcher(options) {
    const config = options && typeof options === 'object' ? options : {};
    const now = typeof config.now === 'function' ? config.now : Date.now;
    const send = typeof config.send === 'function' ? config.send : function () {};
    const isRemoteSession = typeof config.isRemoteSession === 'function'
      ? config.isRemoteSession : function () { return false; };
    const onCue = typeof config.onCue === 'function' ? config.onCue : function () {};
    const afterMs = nonNegative(config.afterMs, DEFAULT_AFTER_MS);
    const perSessionGapMs = nonNegative(config.perSessionGapMs, DEFAULT_PER_SESSION_GAP_MS);

    // sessionId -> { gapped, gapSince, lastSendAt, cue, episode }
    const sessions = new Map();
    let recycleSeq = 0;

    function recordFor(sessionId) {
      let record = sessions.get(sessionId);
      if (!record) {
        record = { gapped: false, gapSince: null, lastSendAt: null, cue: null, episode: null };
        sessions.set(sessionId, record);
      }
      return record;
    }

    function isRemote(sessionId) {
      try {
        return isRemoteSession(sessionId) === true;
      } catch {
        // REPORT-by-default: a predicate that throws means we cannot prove this is a box session, and
        // recycling a LOCAL session's hub link would be a false positive with a real cost.
        return false;
      }
    }

    function emitCue(sessionId, record, cue) {
      if (record.cue === cue) return;
      record.cue = cue;
      try {
        onCue(sessionId, cue);
      } catch {
        // expected: the cue renders into the page; a DOM fault must never disturb the recycle path
      }
    }

    /**
     * The cue's own clock: the 15 s cap, and the "gap still holds 5 s later" escalation. Called
     * from every entry point and from the host's own tick, so no browser timer is required inside.
     */
    function sweep(at) {
      for (const [sessionId, record] of sessions) {
        const episode = record.episode;
        if (!episode) continue;
        if (at >= episode.expiresAt) {
          record.episode = null;
          emitCue(sessionId, record, null);
          continue;
        }
        if (episode.phase === CUE_RECONNECTING && record.gapped && (at - episode.at) >= CUE_VERIFY_MS) {
          episode.phase = CUE_UNDELIVERED;
          emitCue(sessionId, record, CUE_UNDELIVERED);
        }
      }
    }

    /** A REMOTE session whose ack gap holds continuously for `afterMs` sends exactly one. */
    function observe(sessionId, snapshot) {
      const id = String(sessionId || '');
      if (!id) return;
      const at = nonNegative(now(), 0);
      sweep(at);
      const record = recordFor(id);
      const received = sequenceOf(snapshot && snapshot.ackReceivedSeq);
      record.gapped = sequenceOf(snapshot && snapshot.ackSentSeq) > received;
      // The rule is "the box confirmed NOTHING for 5 s", not "an ack was in flight at every sample": during
      // steady output an ack is almost always outstanding while confirmations keep arriving, so any
      // advance of ackReceivedSeq restarts the clock — only a stalled confirmation stream recycles.
      const progressed = record.lastReceived !== undefined && received > record.lastReceived;
      record.lastReceived = received;
      if (!record.gapped || !isRemote(id)) {
        record.gapSince = null; // the gap (or the session's remoteness) is over: the next one starts fresh
        return;
      }
      if (record.gapSince === null || progressed) record.gapSince = at;
      if ((at - record.gapSince) < afterMs) return;
      if (record.lastSendAt !== null && (at - record.lastSendAt) < perSessionGapMs) return;
      record.lastSendAt = at;
      const gapMs = Math.max(0, at - record.gapSince);
      recycleSeq += 1;
      const frame = {
        type: RELAY_RECYCLE_TYPE,
        id,
        reason: REASON_TERMINAL_ACK_GAP,
        gapMs,
      };
      // The cue goes up the moment we ask, not when the hub answers.
      record.episode = { at, expiresAt: at + CUE_MAX_MS, phase: CUE_RECONNECTING };
      emitCue(id, record, CUE_RECONNECTING);
      try {
        send(frame);
      } catch {
        // expected: a dead page socket must not break the ack ledger; the cue's 15 s cap clears it
      }
    }

    /** The first frame applied for the session after the send clears the cue. */
    function noteFrame(sessionId) {
      const record = sessions.get(String(sessionId || ''));
      if (!record || !record.episode) return;
      record.episode = null;
      emitCue(String(sessionId), record, null);
    }

    /**
     * The hub's `relay-recycle-result`. `not-mirrored`/`disabled` mean NOTHING is happening, so the
     * cue is taken down rather than left claiming a reconnect; `recycled`/`throttled` leave it to the
     * frame and 15 s rules above.
     */
    function noteResult(msg) {
      const id = String((msg && (msg.id || msg.sessionId)) || '');
      const record = sessions.get(id);
      if (!record || !record.episode) return;
      if (msg && msg.ok === false && (msg.code === 'not-mirrored' || msg.code === 'disabled')) {
        record.episode = null;
        emitCue(id, record, null);
      }
    }

    /** The host's own clock nudge, so the 5 s/15 s cue edges do not depend on traffic. */
    function tick() {
      sweep(nonNegative(now(), 0));
    }

    return Object.freeze({
      observe,
      noteFrame,
      noteResult,
      tick,
      // Test seam: the observable cue of one session (never used by the page's render path).
      cueOf: (sessionId) => (sessions.get(String(sessionId || '')) || {}).cue || null,
    });
  }

  // -------------------------------------------------------------------------------------------
  // Page wiring (the only impure part)
  // -------------------------------------------------------------------------------------------

  /** The page's live socket: index.html keeps `window._ws`; `state.ws` is the fallback spelling. */
  function pageSocket(host) {
    const ws = host._ws || (host.state && host.state.ws) || null;
    return ws && ws.readyState === 1 && typeof ws.send === 'function' ? ws : null;
  }

  /**
   * "Does this session live on a box?" The page already tags such a row — `sessionMachineFacts`
   * (public/js/core/session-commands.js:157) reads `meta.machine`/`meta.machineName`, and
   * `machineSelf` marks a session that runs on THIS hub (a local session, never recycled).
   */
  function machineFactsFor(host, sessionId) {
    const facts = typeof host.sessionMachineFacts === 'function' ? host.sessionMachineFacts : null;
    if (!facts) return null;
    const state = host._ctmState || host.state || null;
    const session = state && state.sessions && typeof state.sessions.get === 'function'
      ? state.sessions.get(sessionId) : null;
    const row = session || null;
    const resolved = facts(row || {}) || {};
    return { machine: String(resolved.machine || ''), name: String(resolved.name || ''), self: resolved.self === true };
  }

  function isRemoteSessionOnPage(host, sessionId) {
    const facts = machineFactsFor(host, sessionId);
    return !!facts && !!facts.machine && facts.self !== true;
  }

  function machineNameOf(host, sessionId) {
    const facts = machineFactsFor(host, sessionId);
    const lib = typeof CTMMachineLabel !== 'undefined' ? CTMMachineLabel : null;
    const name = facts && (facts.name || (lib ? lib.nameOf({ instanceId: facts.machine }, lib.ANOTHER) : ''));
    if (name) return name;
    const transport = host.CtmSessionTransportState;
    return transport && typeof transport.hostMachineName === 'function' ? transport.hostMachineName() : 'CTM';
  }

  /** The cue's words: the shared presenter when it is loaded, and the same two sentences otherwise. */
  function cueTextFor(host, cue, machineName) {
    const transport = host.CtmSessionTransportState;
    if (transport && typeof transport.relayRecycleCueText === 'function') {
      return transport.relayRecycleCueText(cue, machineName);
    }
    if (cue === CUE_RECONNECTING) return `Reconnecting to ${machineName}…`;
    if (cue === CUE_UNDELIVERED) return `Keys may not have reached ${machineName}`;
    return '';
  }

  /**
   * The session pane's cue element. The page snapshot (public/index.html) is size-frozen, so this
   * module owns its one element and mirrors the existing overlay's look (public/css/app.css:762,
   * `#reconnect-overlay`) with inline styles rather than a new stylesheet line.
   */
  function createRelayRecycleCuePresenter(host) {
    let element = null;
    let shownFor = '';

    function paneFor(sessionId) {
      const doc = host.document;
      if (!doc || typeof doc.getElementById !== 'function') return null;
      const terminal = sessionId ? doc.getElementById(`term-${sessionId}`) : null;
      return (terminal && terminal.parentElement) || doc.getElementById('terminal-area') || doc.body || null;
    }

    function ensure(sessionId) {
      const doc = host.document;
      if (!doc || typeof doc.createElement !== 'function') return null;
      if (element && !element.isConnected) element = null;
      if (!element) {
        element = doc.getElementById ? doc.getElementById('relay-recycle-cue') : null;
      }
      if (!element) {
        element = doc.createElement('div');
        element.id = 'relay-recycle-cue';
        element.setAttribute('role', 'status');
        element.setAttribute('aria-live', 'polite');
        element.style.cssText = 'display:none;position:absolute;left:50%;top:12px;transform:translateX(-50%);'
          + 'z-index:60;padding:8px 14px;border-radius:6px;font-size:13px;pointer-events:none;'
          + 'background:var(--overlay-bg,rgba(0,0,0,0.55));color:var(--fg,#eaeaea);';
      }
      if (shownFor !== sessionId) {
        const pane = paneFor(sessionId);
        if (pane && pane.appendChild && element.parentElement !== pane) pane.appendChild(element);
        shownFor = sessionId;
      }
      return element;
    }

    function show(sessionId, cue) {
      const id = String(sessionId || '');
      const text = cueTextFor(host, cue, machineNameOf(host, id));
      if (!text) {
        if (element) element.style.display = 'none';
        shownFor = '';
        return;
      }
      const node = ensure(id);
      if (!node) return;
      node.textContent = text;
      node.dataset.recycleCue = String(cue);
      node.style.display = '';
    }

    return Object.freeze({ show });
  }

  /**
   * Publish the page's watcher as `window.RelayRecycle` and keep it ticking. Idempotent: a second
   * load (a dev live-reload, a repeated dynamic insert) reuses the first one.
   */
  function installRelayRecycle(host) {
    const page = host || (typeof window !== 'undefined' ? window : null);
    if (!page) return null;
    if (page.RelayRecycle && typeof page.RelayRecycle.observe === 'function') return page.RelayRecycle;
    // Same flag on both sides, default ON. The page reads the global the hub's boot config
    // publishes; an absent global is ON.
    if (String(page.CTM_RELAY_PAGE_RECYCLE) === '0') return null;
    const presenter = createRelayRecycleCuePresenter(page);
    const watcher = createRelayRecycleWatcher({
      now: () => Date.now(),
      send: (frame) => {
        const ws = pageSocket(page);
        if (ws) ws.send(JSON.stringify(frame));
      },
      isRemoteSession: (sessionId) => isRemoteSessionOnPage(page, sessionId),
      onCue: (sessionId, cue) => presenter.show(sessionId, cue),
    });
    page.RelayRecycle = watcher;
    // The 5 s/15 s cue edges must land even when the stalled session sends nothing.
    if (typeof page.setInterval === 'function') page.setInterval(() => watcher.tick(), 1000);
    return watcher;
  }

  const api = {
    RELAY_RECYCLE_TYPE,
    RELAY_RECYCLE_RESULT_TYPE,
    CUE_RECONNECTING,
    CUE_UNDELIVERED,
    CUE_MAX_MS,
    CUE_VERIFY_MS,
    DEFAULT_AFTER_MS,
    DEFAULT_PER_SESSION_GAP_MS,
    createRelayRecycleWatcher,
    createRelayRecycleCuePresenter,
    isRemoteSessionOnPage,
    machineNameOf,
    cueTextFor,
    installRelayRecycle,
  };

  // Auto-install in a browser: the module is loaded by its own <script> (dynamic, from
  // public/js/session-transport-state.js) so public/index.html never grows.
  if (root && root.document && typeof root.document.createElement === 'function') {
    try {
      installRelayRecycle(root);
    } catch {
      // expected: wiring the cue must never break page boot; the hub-side recycle is unaffected
    }
  }

  return api;
});
