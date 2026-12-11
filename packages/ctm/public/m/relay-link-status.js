'use strict';

// The phone's one-line relay link status. The hub pushes `relay-link-state` to every page socket
// viewing a mirrored session (lib/relay-link-state.js `deliver` over `link.viewers`); the desktop
// renders it with the full strip (public/js/terminal/relay-link-state.js). The phone does NOT load
// that module — it is a desktop pane overlay with a Discard button and a held-key classifier the
// phone has no business carrying — so the two sentences the phone needs are written here, in the
// phone's own words and its own `#composer-status` line.
//
// What the phone shows (count-free — the phone sends whole prompts, not held keystrokes):
//   silent  -> `<machine> not responding — reconnecting · Ns`   (N ticks locally once a second)
//   closed  -> `Link to <machine> closed — reconnecting · Ns`   (same tick)
//   open    -> `Reconnected to <machine>` for 4 s (a deadline checked on the SAME 1 s tick, no new
//              setTimeout), then the status line is restored to whatever it showed before
//   delay: a LIVE link the hub calls
//              `slow` whose UNANSWERED owner wait is ≥ 1.0 s shows the shared sentence from
//              public/js/core/link-delay-view.js, e.g. `No reply from <machine> for 10 s · 2 keystrokes waiting to send`.
//              The wait is anchored at the overdue probe, then dropped the moment terminal output is heard
//              from the box (`noteHeard`, or an `open` frame) with no later keystroke (`noteTyped`) — there
//              is NO peak hold and NO dwell, `srttMs`/`rtoMs` are never read, and the line ticks on the
//              SAME 1 s interval while the view can still change.
//
// Privacy: nothing from the frame's `held` / `refused` blocks — no characters, no counts of
// keys, no refusal reason — ever reaches the DOM. The module reads only `machine`, `state`, `silentForMs`
// and the quality field `tier` (the frame's `srttMs`/`cause` are carried through to the shared view,
// which never reads them; `rtoMs` is never read at all), and writes with `textContent` (never
// `innerHTML`, never a template string of server bytes).
//
// Classic script, like public/m/wake-status.js: public/m/index.html loads it (after
// /js/core/link-delay-view.js) before /m/app.js, and app.js hands it the phone's own deps (the open
// session's machine, the app's machine-label helper, the status element) with ONE install call. Nothing
// here reads app state or the DOM directly, so the whole module is measurable without a browser.
(function (root, factory) {
  const api = factory(root);
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.CTMRelayLinkStatus = api;
})(typeof window !== 'undefined' ? window : globalThis, function createRelayLinkStatusModule(globalRoot) {
  'use strict';

  // The tick that drives both the live seconds count and the 4 s "Reconnected" deadline. One interval
  // for the whole module, started only while something is on the line and cleared the moment it is
  // restored — so an idle phone holds no timer.
  const TICK_MS = 1000;
  // How long `Reconnected to <machine>` stays up before the prior status line is restored.
  const RECONNECTED_MS = 4000;

  const STATE_SILENT = 'silent';
  const STATE_CLOSED = 'closed';
  const STATE_OPEN = 'open';
  // The fourth state — the link is alive but a probe is overdue (no reconnect). The phone's
  // sentence for it comes from the shared delay view below, never from the frame's `rtoMs`.
  const STATE_SLOW = 'slow';
  // The two states that mean "the link is down and the phone is waiting for it".
  const WAITING_STATES = Object.freeze([STATE_SILENT, STATE_CLOSED]);
  const ALIVE_STATES = Object.freeze([STATE_OPEN, STATE_SLOW]);
  // The shared delay-view module, resolved lazily so load order never matters (deps > global).
  function delayLibOf(deps) {
    if (deps && deps.linkDelayView) return deps.linkDelayView;
    return (globalRoot && globalRoot.CtmLinkDelayView) || null;
  }

  /** The normalised entry `linkDelayView` reads, built from the raw hub frame (count-free). */
  function delayEntryOf(msg, machine, receivedAt) {
    const n = (v) => { const x = Number(v); return Number.isFinite(x) && x > 0 ? Math.floor(x) : 0; };
    return {
      machine: machine,
      state: String(msg.state || ''),
      silentForMs: n(msg.silentForMs),
      srttMs: n(msg.srttMs),
      cause: String(msg.cause || ''),
      tier: String(msg.tier || ''),
      heldKeys: 0, // the phone sends whole prompts; it never names held keys
      receivedAt: receivedAt,
    };
  }

  /** `silentForMs` (hub mono clock) as whole seconds, never negative. */
  function secondsOf(silentForMs) {
    const ms = Number(silentForMs);
    return Number.isFinite(ms) && ms > 0 ? Math.floor(ms / 1000) : 0;
  }

  /** The silent sentence: `<machine> not responding — reconnecting · Ns`. */
  function silentText(label, seconds) {
    return `${label} not responding — reconnecting · ${seconds}s`;
  }

  /** The closed sentence: `Link to <machine> closed — reconnecting · Ns`. */
  function closedText(label, seconds) {
    return `Link to ${label} closed — reconnecting · ${seconds}s`;
  }

  /** The reconnected sentence: `Reconnected to <machine>`. */
  function reconnectedText(label) {
    return `Reconnected to ${label}`;
  }

  /**
   * The controller. `deps` (all lazy — the install call runs at script load, before the DOM exists):
   *   element?      the status node, or a function returning it (re-resolved on every write)
   *   machineOf?    () => the machine instanceId of the session open in the detail view, or ''
   *   labelFor?     (machineId) => the human label (the phone's own machine-name helper); when it is
   *                 missing or empty the label ladder names the machine (host from its id, else a
   *                 generic word) — the raw id is never shown
   *   now?          () => epoch ms (injectable clock for tests)
   *   setInterval? / clearInterval?   injectable timers (tests use a fake clock)
   *   linkDelayView?  the shared public/js/core/link-delay-view.js module (defaults to the global)
   */
  function createRelayLinkStatus(deps = {}) {
    const readElement = typeof deps.element === 'function' ? deps.element : () => deps.element;
    const machineOf = typeof deps.machineOf === 'function' ? deps.machineOf : () => '';
    const labelFor = typeof deps.labelFor === 'function' ? deps.labelFor : () => ''; // never a raw id by default
    const now = typeof deps.now === 'function' ? deps.now : () => Date.now();
    const setIntervalFn = typeof deps.setInterval === 'function' ? deps.setInterval : (fn, ms) => globalThis.setInterval(fn, ms);
    const clearIntervalFn = typeof deps.clearInterval === 'function' ? deps.clearInterval : (id) => globalThis.clearInterval(id);
    const delayLib = delayLibOf(deps);

    // `mode` is the display state the module owns: null = the status line is not ours.
    let mode = null;          // null | 'waiting' | 'reconnected' | 'delay'
    let waitingKind = '';     // 'silent' | 'closed' — which waiting sentence a line spells
    let baseSeconds = 0;      // silentForMs/1000 as the hub last stated it
    let baseAt = 0;           // the local clock reading that went with baseSeconds
    let reconUntil = 0;       // the deadline the Reconnected line expires at
    let delayEntry = null;    // the normalised entry the delay view is computed from
    let delayView = null;     // the last linkDelayView result (the wait anchor + visibility)
    let delayMachine = '';    // which machine delayView's memory belongs to
    let priorText = '';       // what the status line showed before this episode took it over
    let currentMachine = '';  // the machine this episode is about
    let timer = null;
    // The phone's per-machine heard facts,
    // stamped by the app's own output/input handlers (`noteHeard` / `noteTyped`) and by an `open` frame.
    const heardAt = new Map();   // machine -> page clock ms of the last terminal output (or open) frame
    const typedAt = new Map();   // machine -> page clock ms of the last owner input frame this page sent

    /** The `heard` object the shared delay view reads for one machine. */
    function heardFor(machine) {
      return { heardAt: heardAt.get(machine) || 0, typedAt: typedAt.get(machine) || 0 };
    }

    function element() { return readElement() || null; }

    function statusText() {
      const node = element();
      return node ? String(node.textContent == null ? '' : node.textContent) : '';
    }

    function write(text) {
      const node = element();
      if (!node) return false;
      node.textContent = text;
      return true;
    }

    /** The machine's label — the app's own helper, else the label ladder over its id. */
    function labelForCurrentMachine() {
      const label = String(labelFor(currentMachine) || '').trim();
      if (label) return label;
      const lib = globalThis.CTMMachineLabel;
      return lib ? lib.nameOf({ instanceId: currentMachine }, lib.ANOTHER) : 'another machine';
    }

    /** The line for the current mode, or '' when the module owns nothing. */
    function currentText() {
      if (mode === 'waiting') {
        const seconds = baseSeconds + Math.max(0, Math.floor((now() - baseAt) / TICK_MS));
        return waitingKind === STATE_CLOSED ? closedText(labelForCurrentMachine(), seconds) : silentText(labelForCurrentMachine(), seconds);
      }
      if (mode === 'reconnected') return reconnectedText(labelForCurrentMachine());
      if (mode === 'delay' && delayLib && delayView) return delayLib.linkDelayText(delayView, labelForCurrentMachine(), 0);
      return '';
    }

    function render() {
      if (mode === null) return;
      write(currentText());
    }

    function startTick() {
      if (timer === null) timer = setIntervalFn(tick, TICK_MS);
    }

    function stopTick() {
      if (timer !== null) { clearIntervalFn(timer); timer = null; }
    }

    /** Whether the 1 s tick still has a reason to run for the current delay view. */
    function needsDelayTick() {
      return !!(delayLib && typeof delayLib.linkDelayNeedsTick === 'function' && delayLib.linkDelayNeedsTick(delayView));
    }

    /** Hand the status line back to whatever it showed before this episode, without touching the timer. */
    function releaseLine() {
      mode = null;
      waitingKind = '';
      currentMachine = '';
      write(priorText);
      priorText = '';
    }

    /** Give the status line back and stop owning it. */
    function restore() {
      releaseLine();
      stopTick();
    }

    /**
     * Advance the delay view against the retained entry and the current clock. The view is
     * what carries the hysteresis, so a retired episode (visible false again) leaves it silent without
     * ever reaching for `rtoMs`; while the hub is still calling the link `slow` the tick keeps running
     * so a probe that ages past 1.0 s raises the line on its own.
     */
    function refreshDelay() {
      if (!delayLib || typeof delayLib.linkDelayView !== 'function' || !delayEntry) { stopTick(); return; }
      delayView = delayLib.linkDelayView(delayView, delayEntry, now(), heardFor(currentMachine));
      if (delayView.visible) {
        if (mode === null) priorText = statusText();
        mode = 'delay';
        render();
        startTick();
        return;
      }
      if (mode === 'delay') releaseLine();          // the dwell ran out: put the covered line back
      if (needsDelayTick()) startTick();
      else stopTick();
    }

    /** The ONE 1 s tick: re-spell the seconds count, retire the Reconnected line, age the delay view. */
    function tick() {
      if (mode === 'waiting') { render(); return; }
      if (mode === 'reconnected') {
        if (now() >= reconUntil) restore();
        return;
      }
      refreshDelay();
    }

    /**
     * The dispatch entry point. Returns true only when this frame was about the session open in the
     * detail view AND moved the line; every other frame is ignored (a silent no-op).
     */
    function handleRelayLinkState(msg) {
      if (!msg || typeof msg !== 'object') return false;
      const openMachine = String(machineOf() || '');
      if (!openMachine) return false;                                  // no session open: nothing to name
      if (String(msg.machine || '') !== openMachine) return false;      // another machine's session
      const state = String(msg.state || '');

      if (WAITING_STATES.includes(state)) {
        // A NEW episode (the line was not ours) captures what it is about to cover, so the open that
        // closes it can put it back. Within one episode the captured text is kept as it was.
        if (mode === null) priorText = statusText();
        currentMachine = openMachine;
        waitingKind = state;
        baseSeconds = secondsOf(msg.silentForMs);
        baseAt = now();
        mode = 'waiting';
        delayEntry = null;   // a down link has no delay sentence
        delayView = null;
        delayMachine = '';
        render();
        startTick();
        return true;
      }

      // A LIVE link (open, or the hub's own `slow` state) shows the shared wait
      // sentence when the owner's wait is still unanswered past 1.0 s — never `rtoMs`/`srttMs`. The
      // anchor the view keeps per machine is the desktop strip's own store entry, kept across re-emits.
      if (ALIVE_STATES.includes(state)) {
        const wasWaiting = mode === 'waiting';
        // An `open` frame is news FROM the box (the pong landed), so it is a `heardAt` stamp —
        // a probe the hub then calls overdue did not go unanswered past this moment.
        if (state === STATE_OPEN) heardAt.set(openMachine, now());
        if (delayMachine !== openMachine) { delayView = null; delayMachine = openMachine; }
        delayEntry = delayEntryOf(msg, openMachine, now());
        currentMachine = openMachine;
        if (delayLib && typeof delayLib.linkDelayView === 'function') delayView = delayLib.linkDelayView(delayView, delayEntry, now(), heardFor(openMachine));
        if (delayView && delayView.visible) {
          if (mode === null) priorText = statusText();
          mode = 'delay';
          render();
          if (needsDelayTick()) startTick();
          return true;
        }
        if (mode === 'delay') {
          releaseLine();   // the wait is answered (or the link is alive again): put the covered line back
          if (needsDelayTick()) startTick();
          else stopTick();
          return true;
        }
        if (wasWaiting) {
          // The reconnected line shows only after a waiting line this module actually drew — an `open` for a link it never flagged
          // is not a reconnection the owner watched happen.
          mode = 'reconnected';
          reconUntil = now() + RECONNECTED_MS;
          render();
          startTick();
          return true;
        }
        // Nothing on the line, but an overdue probe may still cross 1.0 s — keep the tick honest.
        if (mode === null) { if (needsDelayTick()) startTick(); else stopTick(); }
        return false;
      }

      return false; // an unknown state is not news
    }

    /**
     * The phone's own terminal output (or an `open` frame) was heard for `machine`. Stamps the
     * fact and re-renders, so a wait the app is currently showing is cancelled on the frame that answers it.
     */
    function noteHeard(machine) {
      const m = String(machine || machineOf() || '').trim();
      if (!m) return false;
      heardAt.set(m, now());
      if (mode === 'delay' || needsDelayTick()) refreshDelay();
      return true;
    }

    /** The phone sent owner input to a session on `machine` — the wait re-anchors here. */
    function noteTyped(machine) {
      const m = String(machine || machineOf() || '').trim();
      if (!m) return false;
      typedAt.set(m, now());
      return true;
    }

    /** Drop the line and the timer (a page unload, or a test wanting a clean singleton). */
    function destroy() {
      stopTick();
      mode = null;
      waitingKind = '';
      currentMachine = '';
      priorText = '';
      delayEntry = null;
      delayView = null;
      delayMachine = '';
      heardAt.clear();
      typedAt.clear();
    }

    return Object.freeze({
      handleRelayLinkState,
      noteHeard,
      noteTyped,
      destroy,
      // The read-only view a test (or a future caller) uses to see what the module thinks it owns.
      state: () => ({ mode, waitingKind, machine: currentMachine, text: mode === null ? '' : currentText() }),
    });
  }

  // The singleton the app installs once and dispatches into. Kept module-level so app.js's dispatch
  // case stays one expression (`window.CTMRelayLinkStatus?.handleRelayLinkState?.(msg)`).
  let singleton = null;

  /** Hand the singleton its deps (idempotent — a second install replaces the first). */
  function install(deps) {
    if (singleton) singleton.destroy();
    singleton = createRelayLinkStatus(deps || {});
    return singleton;
  }

  /** The installed singleton's dispatch entry point; false when nothing is installed. */
  function handleRelayLinkState(msg) {
    return singleton ? singleton.handleRelayLinkState(msg) : false;
  }

  /** The singleton's stamp for terminal output heard from `machine`; false when not installed. */
  function noteHeard(machine) {
    return singleton ? singleton.noteHeard(machine) : false;
  }

  /** The singleton's stamp for owner input sent to `machine`; false when not installed. */
  function noteTyped(machine) {
    return singleton ? singleton.noteTyped(machine) : false;
  }

  return Object.freeze({
    TICK_MS,
    RECONNECTED_MS,
    STATE_SILENT,
    STATE_CLOSED,
    STATE_OPEN,
    STATE_SLOW,
    create: createRelayLinkStatus,
    install,
    handleRelayLinkState,
    noteHeard,
    noteTyped,
    secondsOf,
    silentText,
    closedText,
    reconnectedText,
  });
});
