'use strict';

(function initSessionTransportState(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.CtmSessionTransportState = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function buildSessionTransportState() {
  'use strict';

  const TransportState = Object.freeze({
    DISCONNECTED: 'DISCONNECTED',
    CONNECTING: 'CONNECTING',
    READY: 'READY',
  });

  const DEFAULT_BASE_DELAY_MS = 250;
  const DEFAULT_MAX_DELAY_MS = 10_000;
  const MIN_JITTER = 0.7;
  const MAX_JITTER = 1.3;

  // Why the transport is not READY. The page knows the cause and, until this
  // change, did not use it; the overlay now names it instead of saying "reconnecting" for both.
  const TransportReason = Object.freeze({
    NONE: 'none',
    PLANNED_RESTART: 'planned-restart',
    CONNECTION_LOST: 'connection-lost',
  });

  // A plain socket close is silent for one second while the page reconnects -- a blip under
  // that costs the reader nothing. A planned restart has no grace (its graceUntil === since).
  const DEFAULT_GRACE_MS = 1_000;
  // After this long the restart is no longer "a few seconds" and the overlay says so.
  const SLOW_RESTART_AFTER_MS = 30_000;
  // Once the overlay has been shown for an unannounced drop it stays up at least this long, so a
  // reconnect that lands just after the grace does not flash it.
  const OVERLAY_FLOOR_MS = 600;
  // RFC 6455: 1001 "going away", 1012 "service restart" -- both mean a planned restart, not a fault.
  const PLANNED_RESTART_CLOSE_CODES = Object.freeze([1001, 1012]);

  function finiteNumber(value, fallback) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : fallback;
  }

  function nonNegativeInteger(value, fallback) {
    return Math.max(0, Math.trunc(finiteNumber(value, fallback)));
  }

  /**
   * Pure, capped exponential retry delay. The injected random source is deliberately the only
   * nondeterministic input; the caller owns scheduling and clocks.
   */
  function transportBackoffDelayMs(attempt, options) {
    const config = options && typeof options === 'object' ? options : {};
    const baseDelayMs = Math.max(0, finiteNumber(config.baseDelayMs, DEFAULT_BASE_DELAY_MS));
    const maxDelayMs = Math.max(0, finiteNumber(config.maxDelayMs, DEFAULT_MAX_DELAY_MS));
    const retry = nonNegativeInteger(attempt, 0);
    const uncapped = baseDelayMs * (2 ** retry);
    const capped = Math.min(maxDelayMs, uncapped);
    const random = typeof config.random === 'function' ? config.random : Math.random;
    const unit = Math.min(1, Math.max(0, finiteNumber(random(), 0.5)));
    // Cap after jitter too: the jitter is permitted to shorten an interval, never to turn the
    // configured maximum into a larger delay.
    return Math.min(maxDelayMs,
      Math.round(capped * (MIN_JITTER + ((MAX_JITTER - MIN_JITTER) * unit))));
  }

  /**
   * This is the only transport inventory shape. It deliberately excludes render, provider, and
   * DOM state: recovery needs only the session identity and the last applied stream sequence.
   */
  function serializeSessionInventory(sessions) {
    if (!Array.isArray(sessions)) return [];
    return sessions.reduce(function addInventoryEntry(inventory, session) {
      if (!session || session.id === undefined || session.id === null) return inventory;
      inventory.push({
        id: String(session.id),
        lastAppliedSeq: nonNegativeInteger(session.lastAppliedSeq, 0),
      });
      return inventory;
    }, []);
  }

  /**
   * Small transport-only reducer. It has no socket, timer, DOM, render, bootstrap, or projection
   * dependencies; the integration layer translates real events into these few event names.
   */
  function createSessionTransportState(options) {
    const config = options && typeof options === 'object' ? options : {};
    const now = typeof config.now === 'function' ? config.now : Date.now;
    let state = TransportState.DISCONNECTED;
    let retryAttempt = 0;
    let retryDelayMs = 0;
    let reason = TransportReason.NONE;
    let since = 0;
    let graceUntil = 0;

    function snapshot() {
      const value = { state, retryAttempt, retryDelayMs };
      // The snapshot gains the cause and its grace window. They are exposed as
      // non-enumerable accessors so the `{state, retryAttempt, retryDelayMs}` shape the rest of
      // the transport contract deep-compares against is untouched -- the fields are readable,
      // they simply do not join the legacy enumerable shape.
      Object.defineProperties(value, {
        reason: { value: reason, enumerable: false },
        since: { value: since, enumerable: false },
        graceUntil: { value: graceUntil, enumerable: false },
      });
      return Object.freeze(value);
    }

    // One episode is the run of not-READY instants between two READY edges. Its reason is decided
    // once, by the first cause the page hears; `since` is that instant and never moves for the
    // rest of the episode (a close after a restart notice inherits the notice's instant).
    function openEpisode(nextReason, at) {
      reason = nextReason;
      since = at;
      graceUntil = nextReason === TransportReason.CONNECTION_LOST ? at + DEFAULT_GRACE_MS : at;
    }

    function endEpisode() {
      reason = TransportReason.NONE;
      since = 0;
      graceUntil = 0;
    }

    function disconnectForRetry() {
      state = TransportState.DISCONNECTED;
      retryAttempt += 1;
      // retryAttempt is a human-readable failure count (first failure = 1), while the delay
      // exponent is zero-based so the first reconnect waits the configured base interval.
      retryDelayMs = transportBackoffDelayMs(retryAttempt - 1, config);
    }

    function transition(event) {
      const type = event && typeof event === 'object' ? event.type : null;
      const at = finiteNumber(event && event.at, now());
      const inEpisode = state !== TransportState.READY;
      const startEpisode = (nextReason) => { if (!inEpisode || reason === TransportReason.NONE) openEpisode(nextReason, at); };
      if (type === 'connect' && state === TransportState.DISCONNECTED) {
        state = TransportState.CONNECTING;
        startEpisode(TransportReason.NONE);
      } else if (type === 'server-restarting'
        && (state === TransportState.READY || state === TransportState.CONNECTING)) {
        // Intent is visible immediately but is not a failed retry until the socket actually closes.
        state = TransportState.CONNECTING;
        startEpisode(TransportReason.PLANNED_RESTART);
      } else if (type === 'hello-accepted' && state === TransportState.CONNECTING) {
        // The sole READY edge. Nothing about rendering or a single session may claim transport
        // readiness because the server's accepted hello is the shared transport contract.
        state = TransportState.READY;
        retryAttempt = 0;
        retryDelayMs = 0;
        endEpisode();
      } else if (type === 'socket-closed'
        && (state === TransportState.CONNECTING || state === TransportState.READY)) {
        // A 1012/1001 close is the in-band half of the planned-restart notice; anything else is an
        // unannounced drop and gets its silent grace.
        startEpisode(PLANNED_RESTART_CLOSE_CODES.includes(finiteNumber(event && event.code, 0))
          ? TransportReason.PLANNED_RESTART
          : TransportReason.CONNECTION_LOST);
        disconnectForRetry();
      } else if (type === 'deadline' && state === TransportState.CONNECTING) {
        disconnectForRetry();
      }
      return snapshot();
    }

    return Object.freeze({ transition, snapshot });
  }

  // After 30 s the wait is no longer "a few seconds" and the text says how long it has been.
  function appendSlowRestartNote(text, snapshot, options) {
    const elapsedMs = Math.max(0, finiteNumber(options.now, 0) - finiteNumber(snapshot && snapshot.since, 0));
    if (elapsedMs < SLOW_RESTART_AFTER_MS) return text;
    return `${text} Taking longer than usual (${Math.floor(elapsedMs / 1000)} s).`;
  }

  /**
   * The one place the transport overlay's words live. Pure: the caller supplies the
   * clock and the count of characters the grace discarded, so every branch is unit-testable.
   * - planned-restart: the machine is named and the reader is told nothing typed now is sent.
   * - connection-lost: a silent short drop that outlived its grace; names the lost characters.
   * - none: the page is simply connecting; the wording the overlay has always used.
   */
  function transportOverlayText(snapshot, options) {
    const config = options && typeof options === 'object' ? options : {};
    if (!snapshot) return '';
    if (snapshot.reason === TransportReason.PLANNED_RESTART) {
      const machine = machineLabelOf(config.machineName, 'CTM');
      return appendSlowRestartNote(
        `${machine} is restarting — back in a few seconds. Typing is paused; nothing typed now is sent.`,
        snapshot, config);
    }
    if (snapshot.reason === TransportReason.CONNECTION_LOST) {
      const held = nonNegativeInteger(config.heldChars, 0);
      const lost = held > 0 ? `your last ${held} characters were not sent.` : 'nothing was sent.';
      return appendSlowRestartNote(`Connection lost — reconnecting… Typing is paused; ${lost}`,
        snapshot, config);
    }
    return snapshot.state === TransportState.CONNECTING ? 'Connecting…' : 'Reconnecting…';
  }

  /**
   * The overlay's whole decision, DOM-free. Pure: the caller supplies the
   * clock and the latch of the current episode -- when the overlay went up (`shownAt`) and why
   * (`shownCause`) -- and gets the next latch back, so every branch is unit-testable and the renderer
   * only applies the result. `blocked` is the page's device-repair fact: it hides the transport
   * presentation entirely ('auth-required').
   *  - hidden: the answer for the transport alone -- stay down inside its silent grace, or once the
   *    drop is settled and the 600 ms floor has released.
   *  - floor: a connection-lost presentation is still inside its 600 ms floor. The renderer folds
   *    this into its READY edge, so a reconnect inside the floor does not hide the overlay mid-read.
   *  - text: the words to show ('' while hidden); repaintAt: the next instant this decision changes.
   */
  function transportOverlayPresentation(snapshot, options) {
    const config = options && typeof options === 'object' ? options : {};
    const at = finiteNumber(config.now, 0);
    const shownAt = nonNegativeInteger(config.shownAt, 0);
    const shownCause = config.shownCause === undefined ? null : config.shownCause;
    const blocked = config.blocked === true;
    const state = snapshot && snapshot.state ? snapshot.state : TransportState.DISCONNECTED;
    const cause = snapshot && snapshot.reason ? snapshot.reason : TransportReason.NONE;
    const graceUntil = finiteNumber(snapshot && snapshot.graceUntil, 0);
    // The floor is keyed to a connection-lost presentation only: a planned restart is immediate
    // and is never held back, and a floor only exists once something was actually shown.
    const floor = shownCause === TransportReason.CONNECTION_LOST && shownAt > 0
      && (at - shownAt) < OVERLAY_FLOOR_MS;
    const settled = state === TransportState.READY && !floor;
    const grace = !settled && cause === TransportReason.CONNECTION_LOST && at < graceUntil;
    const hidden = blocked || settled || grace;
    // The latch tracks the overlay, not the transport: it opens when the overlay first goes up and is
    // released only once the overlay is down for good (a floor release keeps the same instant).
    const nextShownAt = hidden ? (floor ? shownAt : 0) : (shownAt > 0 ? shownAt : at);
    const nextShownCause = hidden ? (floor ? shownCause : null) : (floor ? shownCause : cause);
    // While the floor holds, the overlay keeps the words the reader is already looking at instead of
    // swapping them for the connecting line the moment the transport comes back. The latched instant
    // travels with them: `snapshot`'s transport fields are NON-enumerable accessors (see
    // `createSessionTransportState.snapshot`), so a plain spread drops them and `appendSlowRestartNote`
    // would read `since` as 0 -- the epoch -- and print a ~1.8-billion-second "Taking longer than
    // usual" for the whole floor. The note measures from the episode start, which is what the latch
    // holds, so it is the correct value here and never a zeroed `since`.
    const words = floor && shownCause ? { ...snapshot, reason: shownCause, since: shownAt } : snapshot;
    return Object.freeze({
      hidden,
      floor,
      text: hidden ? '' : transportOverlayText(words, {
        machineName: config.machineName,
        now: at,
        heldChars: config.heldChars,
      }),
      presentation: settled ? 'hidden' : blocked ? 'auth-required' : 'transport',
      shownAt: nextShownAt,
      shownCause: nextShownCause,
      repaintAt: at < graceUntil ? graceUntil
        : (nextShownAt > 0 ? nextShownAt + OVERLAY_FLOOR_MS : 0),
    });
  }

  /**
   * The host's machine name, read at call time: the page publishes it after this module loads.
   */
  function hostMachineName() {
    const host = typeof globalThis === 'undefined' ? null : globalThis;
    return machineLabelOf(host && host.CTM_MACHINE_NAME, 'CTM');
  }

  /** A machine name from whatever the caller holds — a meta/row object (a peer
   *  reference: its label, else ANOTHER) or a string that may already be a label or still a raw id.
   *  Never returns an id. */
  function machineLabelOf(value, fallback) {
    const lib = typeof CTMMachineLabel !== 'undefined' ? CTMMachineLabel : null;
    if (value && typeof value === 'object') return lib ? lib.nameOf(value, lib.ANOTHER) : fallback;
    const text = String(value == null ? '' : value).trim();
    if (!lib) return text || fallback;
    if (!text) return fallback;
    return lib.looksLikeMachineId(text) ? lib.nameOf({ instanceId: text }, fallback) : text;
  }

  // The states of the page-initiated recycle cue (js/relay-recycle.js). The rule is that the cue
  // never claims the keys arrived — "may not have reached" is the strongest thing it may say.
  const RELAY_RECYCLE_CUE = Object.freeze({
    RECONNECTING: 'reconnecting',
    UNDELIVERED: 'undelivered',
  });

  /**
   * The recycle cue's words — the ONE place they live, pure, so js/relay-recycle.js's
   * DOM presenter stays thin and the sentences are testable without a browser.
   */
  function relayRecycleCueText(cue, machineName) {
    const machine = machineLabelOf(machineName, 'CTM');
    if (cue === RELAY_RECYCLE_CUE.RECONNECTING) return `Reconnecting to ${machine}…`;
    if (cue === RELAY_RECYCLE_CUE.UNDELIVERED) return `Keys may not have reached ${machine}`;
    return '';
  }

  // -------------------------------------------------------------------------------------------
  // The loader for js/relay-recycle.js. public/index.html is size-frozen (39,451
  // lines, lint/file-size-freeze.json), so the new module cannot get its own <script> tag there
  // and this file is already loaded by index.html:2749. The insert reuses THIS tag's own `?v=`
  // query, so a boot snapshot and its assets can never disagree about the epoch.
  // -------------------------------------------------------------------------------------------
  const RELAY_RECYCLE_SRC = 'js/relay-recycle.js';

  function ownAssetQuery(doc) {
    const scripts = doc && doc.getElementsByTagName ? doc.getElementsByTagName('script') : null;
    if (!scripts) return '';
    for (let i = 0; i < scripts.length; i += 1) {
      const src = scripts[i] && scripts[i].getAttribute ? scripts[i].getAttribute('src') : null;
      if (typeof src !== 'string') continue;
      // ONLY this page's own tag is read, and only its query: no host, path or value from any other
      // tag (same rule as js/setup-private-services-github-card.js:32) — so nothing a foreign script
      // tag carries can reach this URL.
      if (src.indexOf('/js/session-transport-state.js') !== 0 && src.indexOf(RELAY_RECYCLE_SRC) !== 0) continue;
      const at = src.indexOf('?');
      return at === -1 ? '' : src.slice(at);
    }
    return '';
  }

  /** Insert js/relay-recycle.js once. Never throws: a load failure just leaves the cue unavailable. */
  function loadRelayRecycleScript(doc) {
    if (!doc || typeof doc.createElement !== 'function') return null;
    const parent = doc.head || doc.body || null;
    if (!parent || typeof parent.appendChild !== 'function') return null;
    if (doc.getElementById && doc.getElementById('relay-recycle-module')) return null;
    const script = doc.createElement('script');
    script.id = 'relay-recycle-module';
    script.src = `/${RELAY_RECYCLE_SRC}${ownAssetQuery(doc)}`;
    parent.appendChild(script);
    return script;
  }

  /**
   * The page's single overlay latch: the stateful twin of `transportOverlayPresentation`, so
   * the renderer carries no grace/floor bookkeeping of its own. This is deliberately the only impure
   * export -- it reads the host clock and machine name; the pure function above takes both as input.
   */
  function createTransportOverlayPresenter(options) {
    const config = options && typeof options === 'object' ? options : {};
    const clock = typeof config.now === 'function' ? config.now : Date.now;
    const machineName = typeof config.machineName === 'function' ? config.machineName : null;
    let shownAt = 0;
    let shownCause = null;
    function present(snapshot, overrides) {
      const extra = overrides && typeof overrides === 'object' ? overrides : {};
      const view = transportOverlayPresentation(snapshot, {
        now: finiteNumber(clock(), 0),
        shownAt,
        shownCause,
        blocked: extra.blocked === true,
        heldChars: extra.heldChars,
        machineName: machineName ? machineName() : hostMachineName(),
      });
      shownAt = view.shownAt;
      shownCause = view.shownCause;
      return view;
    }
    return Object.freeze({ present, latch: () => Object.freeze({ shownAt, shownCause }) });
  }

  // The page renders one overlay; its latch must outlive every call to the renderer, and the frozen
  // page has no line to spare for holding it.
  const overlayPresenter = createTransportOverlayPresenter();

  // Kick the recycle module's load as this module initializes. Guarded so a node require (the
  // unit suite) never touches a DOM, and swallowing nothing: a failure here is reported by the
  // browser's own script error path and leaves the cue unavailable, never page boot broken.
  if (typeof document !== 'undefined' && document && typeof document.createElement === 'function') {
    try {
      loadRelayRecycleScript(document);
    } catch {
      // expected: the loader is best-effort; the hub side is unaffected by a page-side load fault
    }
  }

  return Object.freeze({
    TransportState,
    TransportReason,
    RELAY_RECYCLE_CUE,
    createSessionTransportState,
    transportBackoffDelayMs,
    serializeSessionInventory,
    transportOverlayText,
    transportOverlayPresentation,
    createTransportOverlayPresenter,
    relayRecycleCueText,
    loadRelayRecycleScript,
    overlayPresenter,
  });
});
