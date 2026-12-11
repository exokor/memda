(function () {
'use strict';
/* The composer's LINK-STATE strip for a relayed (mirror) session.
 *
 * What it renders. ONE hub frame — `relay-link-state {machine, state, silentForMs, heldKeys, refusedKeys,
 * refusedReason, held, refused, replayedKeys, heldExpiresInMs, discardedKeys}` — becomes ONE sentence about
 * the transport, inside the FOCUSED session's own pane:
 *
 *   count-free `box-a not responding — reconnecting · 12s` (a link that is still `closed` says
 *      `Link to box-a closed — reconnecting · 3s` instead — e.g. after a refusal was dismissed)
 *   keys-waiting `box-a not responding · 12s · 9 keys waiting — sent in order when it reconnects (48s left) · 8 characters ⏎` [Discard]
 *   closed-refusal `Link to box-a closed · 9 keys not sent — retype after it reconnects · 8 characters ⏎` [Dismiss]
 *   not-sent `9 keys not sent (newer input on box-a won) — retype · 8 characters` [Dismiss]
 *   reconnected `Reconnected to box-a · sent 9 waiting keys`   (9 = the last owner-key count the strip displayed)
 *   discarded `Discarded 9 waiting keys — nothing will be sent`
 *
 * Mouse and focus reports are NEVER counted and NEVER named: the N in
 * "N keys waiting / not sent" is the owner's own key count, computed from the classified `held`/`refused`
 * lists (printable characters + named keys), never from the hub's raw entry counts, which count a mouse
 * frame as an entry. The reconnected/discarded notices reuse the count the strip last DISPLAYED for the run — never a raw frame count.
 * The composition ("8 characters ⏎") is the TAIL of every sentence, so an ellipsized line cuts it first.
 *
 * The sentence itself comes from the PURE module public/js/terminal/relay-held-keys.js (`stripText`); this
 * module owns the DOM, the state machine and the discard control. Typed CHARACTERS are never
 * rendered — a printable run is its length, named keys keep their glyph. Raw frame fields absent from an
 * older hub (`replayedKeys`, `heldExpiresInMs`, `discardedKeys`) are treated as 0/unknown (never
 * inferred).
 *
 * Placement. ONE element, `div.relay-link-strip#relay-link-state-banner`,
 * re-parented on EVERY render into the focused session's OWN `.session-toolbar` — found by
 * `document.querySelector('.session-toolbar[data-session-id="<sid>"]')`, because in single-pane view
 * `_syncTabbarSessionControls` reparents that toolbar onto the tab strip (so the strip travels with it). It is
 * NEVER appended to `document.body`, and it is NEVER an in-pane band inside `.term-container`: a band would
 * change the terminal's geometry and force a FitAddon refit + SIGWINCH to the box (bin/term-container-band-lint.js
 * forbids). It is styled as a sibling of the existing
 * `.session-intervention-chip` — one line, the status text shrink-and-ellipsize, the action button fixed.
 * `title`/`aria-label` carry the FULL sentence, because the visible text may ellipsize in the toolbar.
 * A Memda coding session hoists its `.memda-session-header` instead of a `.session-toolbar`, so that is the
 * fallback host; a session with neither falls back to its pane (`#term-<id>`), never to `document.body`.
 *
 * What it is NOT. Nothing is written into the xterm buffer: the strip is its own DOM node,
 * written with textContent only, outside `.xterm-screen`, and the terminal is never touched. No
 * client-local echo of any kind. The ONE new control flow is the DISCARD: the page asks the hub to
 * drop this session's held entries; it never removes them itself.
 *
 * Focus. Neither a render nor a click moves focus out of the terminal: after Discard or Dismiss the
 * active terminal's textarea is refocused.
 *
 * One timer surface. The reconnected/discarded notices expire 4 s (TRANSIENT_MS) after they appear; that is a DEADLINE on the injected
 * clock (`d.now`), retired by the module's own 1 s ticker (TICK_MS) — the module arms no `setTimeout`.
 */

/* The same frame may also carry the hub's per-box link-quality estimate —
 * `tier` ('good'|'fair'|'poor'|'down'), `srttMs`, `rtoMs`, `cause` ('', 'network', 'box-busy') — and the
 * new state 'slow'. This module keeps each machine's last frame and is the page's ONE read seam for it
 * (`tierFor`). A frame WITHOUT `tier` (hub flag CTM_LINK_QUALITY_ADAPT=0, or an older hub) means "no
 * adaptation": every consumer then takes exactly today's path. Local sessions carry no machine and
 * therefore never have a tier.
 *
 *   unanswered owner keystroke "No reply from <box> for N s"
 *   tier down                "<box> unreachable since 16:28"
 *   below the 1.0 s threshold (or heard output) nothing
 *   tier good / no tier      nothing (today)
 *
 * The number is the owner's UNANSWERED WAIT, never `rtoMs` and never `srttMs`: the pure module
 * public/js/core/link-delay-view.js
 * owns it. It shows only while the link is `slow`, counts from the ping anchor unless terminal output was
 * HEARD at/after that anchor — in which case only a keystroke newer than that output re-arms it. No peak
 * hold, no hide dwell, whole seconds. `tier` ('fair'|'poor') produces no text by itself.
 *
 * The per-machine `heardAt`/`typedAt` facts arrive through `noteHeard(machine)` / `noteTyped(machine)`
 * and through an incoming frame with state 'open' (which stamps `heardAt`).
 *
 * The 1 s ticker runs only while something on this banner can change by itself (a silent/closed link,
 * held keys, an undismissed refusal, a delay view shown or a wait anchor still armed, or a pending reconnected/discarded
 * transient); it stops at steady state.
 */
var TIERS = ['good', 'fair', 'poor', 'down'];
var CAUSES = ['network', 'box-busy', 'tls_refused']; // tls_refused rides ONLY stream_unavailable; unknown -> ''
var STREAM_STATE = 'stream_unavailable'; // this session's stream failed, the machine itself is fine (bannerFor)
var WARM_SELECT_DEADLINE_MIN_MS = 5000;   // max(5000, 2·rtoMs)
var BOOTSTRAP_HOLD_MIN_MS = 3000;         // clamp(2·rtoMs, 3000, 15000)
var BOOTSTRAP_HOLD_MAX_MS = 15000;

var BANNER_ID = 'relay-link-state-banner';   // kept so existing selectors keep working
var STRIP_CLASS = 'relay-link-strip';
var TEXT_CLASS = 'relay-link-strip-text';
var ACTION_CLASS = 'relay-link-strip-action';
var TICK_MS = 1000;        // one local tick per second; nothing is sent to the hub from here.
var TRANSIENT_MS = 4000;   // The reconnected/discarded notices show for 4 s (or until the next state change).
var DISCARD_FRAME = 'relay-held-discard';

/** A non-negative integer, or 0 — the frame is untrusted input (never NaN, never negative). */
function _count(value) {
  var n = Number(value);
  if (!isFinite(n) || n <= 0) return 0;
  return Math.floor(n);
}

/**
 * normalise the frame's `held`/`refused` text block — `{sessionId, keys, total, truncated}` — or null.
 * Only `{seq, data}` per key is trusted; everything unbounded is clamped.
 */
function _normalizeKeys(value) {
  if (!value || typeof value !== 'object' || !Array.isArray(value.keys)) return null;
  var keys = [];
  for (var i = 0; i < value.keys.length; i += 1) {
    var k = value.keys[i];
    if (!k || typeof k !== 'object') continue;
    keys.push({ seq: _count(k.seq), data: String(k.data == null ? '' : k.data) });
  }
  return {
    sessionId: String(value.sessionId || ''),
    keys: keys,
    total: _count(value.total) || keys.length,
    truncated: value.truncated === true,
  };
}

/** Normalise one hub frame. Null for anything that is not a frame for a named machine. */
function normalizeFrame(msg, now) {
  if (!msg || typeof msg !== 'object') return null;
  var machine = String(msg.machine || '').trim();
  if (!machine) return null;
  var state = msg.state === 'silent' || msg.state === 'closed' || msg.state === 'slow' || msg.state === STREAM_STATE ? msg.state : 'open';
  // An older hub sends none of the three new facts. ABSENT is "unknown", never 0 — 0 for
  // `heldExpiresInMs` means "the oldest held key is already past the 60 s age", and a client
  // that read absence as 0 would show every older link as expiring.
  var expiresKnown = Object.prototype.hasOwnProperty.call(msg, 'heldExpiresInMs');
  return {
    machine: machine,
    state: state,
    silentForMs: _count(msg.silentForMs),
    heldKeys: _count(msg.heldKeys),
    refusedKeys: _count(msg.refusedKeys),
    refusedReason: String(msg.refusedReason || '').slice(0, 40),
    replayedKeys: _count(msg.replayedKeys),
    heldExpiresInMs: _count(msg.heldExpiresInMs),
    heldExpiresKnown: expiresKnown,
    discardedKeys: _count(msg.discardedKeys),
    // The session a discard ANSWER is for ('' on every other frame). The held
    // episode that asked at engage matches it against its own session to flip `relayDiscard`.
    discardedFor: String(msg.discardedFor || '').slice(0, 200),
    held: _normalizeKeys(msg.held),
    refused: _normalizeKeys(msg.refused),
    receivedAt: Number(now) || 0,
    // '' = the frame carried no tier (flag off / older hub) = no adaptation anywhere.
    tier: TIERS.indexOf(msg.tier) >= 0 ? msg.tier : '',
    srttMs: _count(msg.srttMs),
    rtoMs: _count(msg.rtoMs),
    cause: CAUSES.indexOf(msg.cause) >= 0 ? msg.cause : '',
  };
}

/** The local wall-clock HH:MM of `ms` ("unreachable since 16:28"). */
function clockText(ms) {
  var t = new Date(Number(ms) || 0);
  var hh = t.getHours();
  var mm = t.getMinutes();
  return (hh < 10 ? '0' : '') + hh + ':' + (mm < 10 ? '0' : '') + mm;
}

/**
 * The tier sentence for one entry — the DOWN sentence as today, or the observed-delay chip
 * built by the pure public/js/core/link-delay-view.js, or null (good, no tier, or a delay
 * below the 1.0 s threshold). `delayView` is the caller's per-machine view state; `lib` is that module.
 */
function _tierView(entry, where, delayView, lib) {
  var held = entry.heldKeys > 0 ? ' · ' + entry.heldKeys + (entry.heldKeys === 1 ? ' keystroke' : ' keystrokes') + ' waiting to send' : '';
  if ((entry.tier || '') === 'down') {
    return { machine: entry.machine, tone: 'down', text: where + ' unreachable since ' + clockText(entry.downSince || entry.receivedAt) + held };
  }
  if (!delayView || !delayView.visible || !lib || typeof lib.linkDelayText !== 'function') return null;
  var text = lib.linkDelayText(delayView, where, entry.heldKeys);
  // One wording — the CSS hook stays `slow`, whatever the cause said (tone/cause are gone).
  return text ? { machine: entry.machine, tone: 'slow', text: text } : null;
}

/** How long the link has been silent, in whole seconds: the hub's reading plus the local elapsed. */
function silentSeconds(entry, now) {
  if (!entry) return 0;
  var since = Number(now) > Number(entry.receivedAt) ? Number(now) - Number(entry.receivedAt) : 0;
  return Math.floor((_count(entry.silentForMs) + since) / 1000);
}

/**
 * The held deadline in whole seconds, ticking down locally between frames like `silentSeconds`.
 * `heldExpiresInMs` is the hub's reading at frame arrival; the local elapsed is subtracted from it.
 */
function heldExpiresSeconds(entry, now) {
  if (!entry) return 0;
  var since = Number(now) > Number(entry.receivedAt) ? Number(now) - Number(entry.receivedAt) : 0;
  var remaining = _count(entry.heldExpiresInMs) - since;
  return Math.max(0, Math.floor(remaining / 1000));
}

/**
 * The human machine label the client already shows for a remote session: the same
 * `machineChipPresentation` view the tab's machine chip renders, looked up by the machine instance id the
 * frame carries. Falls back to the id itself (never to a guess).
 */
function labelFor(machine, sessions, presentMachine) {
  var id = String(machine || '');
  if (!id) return '';
  var lib = typeof CTMMachineLabel !== 'undefined' ? CTMMachineLabel : null;
  var name = '';
  var seenMeta = null;
  if (sessions && typeof sessions.forEach === 'function') {
    sessions.forEach(function (row) {
      if (name) return;
      var meta = (row && row.meta) || row || {};
      if (String(meta.machine || '') !== id) return;
      seenMeta = meta;
      var view = typeof presentMachine === 'function' ? presentMachine(row) : null;
      var label = view && view.name ? view.name : (meta.machineName || meta.machine_name || '');
      name = String(label || '').trim();
    });
  }
  if (name) return name;
  if (lib) return seenMeta ? lib.nameOf(seenMeta, lib.ANOTHER) : lib.ANOTHER;
  return 'another machine';
}

/**
 * The sentence for a `stream_unavailable` frame. The machine is fine — the hub's CONTROL link to it is
 * READY — only THIS session's stream failed to open. The countdown is the same local one the count-free line shows
 * ("· Ns"), so the owner sees the reconnect attempts still ticking; `cause === 'tls_refused'` names the relay.
 */
function _streamText(where, cause, seconds) {
  var tail = cause === 'tls_refused' ? ' (the relay refused a new connection)' : '';
  return 'Session stream to ' + where + ' can\'t open — hub link is up' + tail + ' · ' + _count(seconds) + 's';
}

/**
 * The STATE VIEW for one machine's latest frame, or null when there is nothing true to
 * say. `dismissedAt` is the refusedKeys count the user has already dismissed for this machine; the
 * `streamDismissed` is the same fact for the `stream_unavailable` bar (true while the owner has dismissed
 * the current episode). The text is built by `stripText` (the ONE sentence builder) or, for the stream
 * bar, by `_streamText`; this returns the state, the tone and the numbers.
 */
function bannerFor(entry, now, label, dismissedAt, delayView, lib, streamDismissed) {
  if (!entry) return null;
  var where = label || (typeof CTMMachineLabel !== 'undefined' ? CTMMachineLabel.ANOTHER : 'another machine');
  if (entry.refusedKeys > 0 && entry.refusedKeys > _count(dismissedAt)) {
    // Not sent is red. "Link closed" is its own sentence; any other refusal names its reason.
    var isClosed = entry.refusedReason === 'relay_link_lost';
    return {
      machine: where,
      state: isClosed ? 'closed' : 'refused',
      tone: 'error',
      count: entry.refusedKeys,
      truncated: !!(entry.refused && entry.refused.truncated),
      reason: entry.refusedReason,
      seconds: silentSeconds(entry, now),
      action: 'dismiss',
    };
  }
  // A DOWN box says since when; it outranks the transport sentence (it is the cause).
  // Otherwise a link that is not silent/closed has no transport sentence of its own —
  // the observed-delay chip (`_tierView`) shows only while the delay view is visible (≥ 1.0 s); a
  // fair/poor tier alone no longer says anything.
  if (entry.tier === 'down') return _tierView(entry, where, delayView, lib);
  // A `stream_unavailable` link is NOT the machine going away — the hub's control link to it is still
  // READY, only this session's stream failed. The bar is a warning (never the red "not sent" line, which is
  // about keys), keeps the reconnect countdown, and is dismissable through the SAME local dismiss path a
  // refusal uses (`action:'dismiss'` -> `dismissCurrent`), so a dismissed episode stays dismissed until the
  // state changes. A genuinely `down` tier above still outranks it (that sentence names the cause).
  if (entry.state === STREAM_STATE && !streamDismissed) {
    var secs = silentSeconds(entry, now);
    return {
      machine: where,
      state: STREAM_STATE,
      tone: 'warn',
      cause: entry.cause,
      seconds: secs,
      action: 'dismiss',
      text: _streamText(where, entry.cause, secs),
    };
  }
  if (entry.state !== 'silent' && entry.state !== 'closed') return _tierView(entry, where, delayView, lib);
  // Waiting is yellow; the action is a real Discard.
  return {
    machine: where,
    state: 'waiting',
    // The count-free line: the SAME state view serves a silent link ("not responding — reconnecting") and a link
    // that is still closed ("Link to <machine> closed — reconnecting"); the renderer picks the lead.
    linkState: entry.state,
    tone: 'warn',
    count: entry.heldKeys,
    truncated: !!(entry.held && entry.held.truncated),
    seconds: silentSeconds(entry, now),
    // null = the hub never said (an older hub, or a frame with no held deadline): no countdown, and
    // never the zero-remaining "past 60s" sentence. A real 0 from the hub gives the zero-remaining form.
    expiresInSec: entry.heldExpiresKnown ? heldExpiresSeconds(entry, now) : null,
    action: 'discard',
  };
}

/** The machine of the focused session, or '' (the strip is per focused session). */
function focusedMachine(state) {
  var id = state && state.activeTab;
  var sessions = state && state.sessions;
  if (!id || !sessions || typeof sessions.get !== 'function') return '';
  var row = sessions.get(id);
  var meta = (row && row.meta) || row || {};
  return String(meta.machine || '').trim();
}

function bannerHelpers() {
  /* The controller's self-contained bookkeeping, lifted out of `createBannerController` — that function's
   * own lines sit at the function-size budget, and every piece here is stateless: it takes the state it
   * works on (`store`, `transients`, `frames`, `renderer`, `findToolbar`, ...) instead of closing over one
   * controller's, so the same code serves any instance. The single factory wrapper is deliberate: it is
   * this module's IIFE, not the controller, that pays for these declarations, and that IIFE's own-line
   * count is at its budget too — behind one wrapper these bodies cost it only the wrapper itself. */

  /** The session's own toolbar (or, for a Memda session, its header) — the strip's host. */
  function hostFor(sessionId, findToolbar, findPane) {
    var host = findToolbar(sessionId);
    if (host) return host;
    return findPane(sessionId);
  }

  /** The strip is a CHILD of the session's toolbar (or header/pane) — NEVER of `document.body`. */
  function mountInto(element, host) {
    if (!element || !host) return;
    if (element.parentNode === host) return;
    if (element.parentNode && typeof element.parentNode.removeChild === 'function') element.parentNode.removeChild(element);
    if (typeof host.appendChild === 'function') host.appendChild(element);
  }

  /** Focus returns to the active terminal's textarea — a render or a click never steals it. */
  function focusTerminal(sessionId, findPane) {
    var pane = findPane(sessionId);
    if (!pane || typeof pane.querySelector !== 'function') return;
    var ta = pane.querySelector('.xterm-helper-textarea') || pane.querySelector('textarea');
    if (ta && typeof ta.focus === 'function') ta.focus();
  }

  /** The pure renderer's `stripText`, fault-isolated (a renderer fault never blanks the transport truth). */
  function stripVia(renderer, view) {
    if (!renderer || typeof renderer.stripText !== 'function') return '';
    try { return renderer.stripText(view) || ''; } catch { return ''; /* expected: a renderer fault must never blank the strip's transport truth */ }
  }

  function joinKeyData(block) {
    if (!block || !Array.isArray(block.keys)) return '';
    var out = '';
    for (var i = 0; i < block.keys.length; i += 1) out += String((block.keys[i] && block.keys[i].data) || '');
    return out;
  }

  function describeVia(renderer, block) {
    if (!renderer || typeof renderer.describeKeys !== 'function' || !block) return null;
    try { return renderer.describeKeys(joinKeyData(block)); } catch { return null; }
  }

  /** The text filed for ONE session of ONE machine — a read never creates an entry. */
  function textFor(store, machine, sessionId) {
    var per = store.get(machine);
    if (!per || !sessionId) return null;
    return per.get(sessionId) || null;
  }

  function rememberText(store, machine, block) {
    if (!block || !block.sessionId) return;
    var per = store.get(machine);
    if (!per) { per = new Map(); store.set(machine, per); }
    per.set(block.sessionId, block);
  }

  function forgetText(store, machine, sessionId) {
    var per = store.get(machine);
    if (!per) return;
    if (sessionId) per.delete(sessionId);
    else store.delete(machine);
  }

  /** The active tab's session id, or '' — the ONLY session whose text may ever be rendered. */
  function activeSessionId(state) {
    return String((state && state.activeTab) || '');
  }

  /**
   * The reconnected/discarded notices show for 4 s, or until the next state change (`baseState`). The 4 s is a DEADLINE on the
   * injected clock — the controller's own 1 s ticker (TICK_MS) hides it once `now() >= until`, so the
   * module owns no `setTimeout` of its own (one timer surface, the ticker).
   */
  function setTransient(transients, machine, kind, count, baseState, now) {
    transients.set(machine, {
      kind: kind, count: _count(count), baseState: baseState, until: now() + TRANSIENT_MS,
    });
  }

  /**
   * The label per machine, cached — the tick no longer walks every session row. A fallback to the
   * bare id is NOT cached, so a row that arrives later still supplies the real name.
   */
  function cachedLabel(labels, machine, state, presentMachine) {
    if (!machine) return '';
    var cached = labels.get(machine);
    if (cached) return cached;
    var text = labelFor(machine, state && state.sessions, presentMachine);
    if (text && text !== machine) labels.set(machine, text);
    return text;
  }

  /**
   * Does anything on this banner still change by itself? A silent/closed link (the seconds count,
   * keys are held), an undismissed refusal, a delay view still shown or with a hide dwell pending,
   * or a pending reconnected/discarded transient (it retires on the 1 s tick, so the ticker must keep running
   * until it has). At steady state — every link open and good (or untiered), nothing held, no delay view,
   * no transient — the answer is no. The link-delay-view module is passed in so a tick stops on a fair or
   * poor tier that says nothing.
   */
  function needsTicker(frames, dismissedAt, transients, delayViews, lib) {
    var needed = false;
    frames.forEach(function (entry, machine) {
      if (needed) return;
      if (entry.state !== 'open' || entry.heldKeys > 0) needed = true;
      else if (entry.refusedKeys > _count(dismissedAt.get(machine))) needed = true;
      else if (lib && typeof lib.linkDelayNeedsTick === 'function' && lib.linkDelayNeedsTick(delayViews.get(machine))) needed = true;
      else if (transients.has(machine)) needed = true;
    });
    return needed;
  }

  /**
   * Ask the hub to DROP one NAMED session's held entries -- the held-episode
   * engage path, whose session is not necessarily the focused tab. Sends the SAME `{type:'relay-held-discard',
   * id}` frame `discardCurrent` sends (never a second sender). Returns true only when the frame actually
   * went out, so the caller records `relayDiscard: 'pending'` on its held record only then; a local
   * session (no relayed machine) or a page with no socket returns false and the release is never blocked.
   *
   * The frame carries `owned:true` (the held episode's own ask), so the hub
   * ALWAYS answers it -- even when it has nothing to discard -- with a bare `discardedFor` frame. The
   * boolean comes from the sender itself (`sendFrame` -> the page's `send`, false when the socket is not
   * open), so a page with no OPEN socket never marks `pending` and the release is never blocked.
   */
  function discardFor(root, sessionId, sendFrame) {
    var id = String(sessionId || '');
    if (!id || typeof sendFrame !== 'function') return false;
    var state = root && root._ctmState;
    var sessions = state && state.sessions;
    var row = sessions && typeof sessions.get === 'function' ? sessions.get(id) : null;
    var meta = (row && row.meta) || row || {};
    if (!String(meta.machine || '').trim()) return false; // local session: nothing is relayed to discard
    return sendFrame({ type: DISCARD_FRAME, id: id, owned: true }) === true;
  }

  /**
   * Record the ONE `held_owned_relay_discarded` metric for a held episode's own
   * discard confirmation. Prefers the injected `metric` sink (a unit test's recorder); the page's own
   * `_terminalAttachmentMetric` is closure-scoped inside index.html's createTerminal, so with no sink the
   * same `window.__ctmTerminalAttachmentMetrics` ring the page reads is written directly.
   */
  function recordOwnedDiscard(root, metricFn, sessionId, count, now) {
    var details = { count: _count(count) };
    try {
      if (typeof metricFn === 'function') { metricFn(sessionId, 'held_owned_relay_discarded', details); return; }
      if (typeof root._terminalAttachmentMetric === 'function') { root._terminalAttachmentMetric(sessionId, 'held_owned_relay_discarded', details); return; }
      var safe = Object.assign({ event: 'held_owned_relay_discarded', at: now(), sessionId: String(sessionId || '') }, details);
      if (!Array.isArray(root.__ctmTerminalAttachmentMetrics)) root.__ctmTerminalAttachmentMetrics = [];
      root.__ctmTerminalAttachmentMetrics.push(safe);
      if (root.__ctmTerminalAttachmentMetrics.length > 100) root.__ctmTerminalAttachmentMetrics.shift();
      if (typeof root.dispatchEvent === 'function' && typeof root.CustomEvent === 'function') {
        root.dispatchEvent(new root.CustomEvent('ctm:terminal-attachment-metric', { detail: safe }));
      }
    } catch (error) {
      /* expected: a metrics-sink fault must never break the frame handler */
    }
  }

  /**
   * Claim a held episode's OWN discard answer — the frame (or the bare hub ack)
   * that carries `discardedFor` + `discardedKeys` for the session that asked at engage. Flips that
   * session's held record `relayDiscard` pending->done (the release gate opens) and records the ONE
   * `held_owned_relay_discarded` metric; returns true when it claimed a PENDING record. A `discardedFor`
   * for a session with no held record is the owner's own button and is never claimed.
   */
  function claimOwnedDiscard(root, entry, metricFn, now) {
    if (!entry || !entry.discardedFor) return false;
    var state = root && root._ctmState;
    var sessions = state && state.sessions;
    var row = sessions && typeof sessions.get === 'function' ? sessions.get(String(entry.discardedFor)) : null;
    var held = row && row._terminalAttachmentDraft && row._terminalAttachmentDraft.heldSubmission;
    if (!held || held.relayDiscard !== 'pending') return false;
    held.relayDiscard = 'done';
    recordOwnedDiscard(root, metricFn, entry.discardedFor, entry.discardedKeys, now);
    return true;
  }

  /** The draft module, resolved the same lazy way `_heldRenderer` resolves the renderer. */
  function draftModule(deps) {
    var d = deps || {};
    if (d.attachmentDraft) return d.attachmentDraft;
    if (d.root && d.root.TerminalAttachmentDraft) return d.root.TerminalAttachmentDraft;
    if (typeof window !== 'undefined' && window && window.TerminalAttachmentDraft) return window.TerminalAttachmentDraft;
    return null;
  }

  /**
   * How many refused keys of the ACTIVE session a held episode
   * already OWNS, so the strip must not count them (`held_owned_drop_suppressed`: one set of bytes,
   * two owners). 0 whenever there is no such owner, so every older path
   * is byte-identical. The frame attributes refusals per session only through the ACTIVE session's
   * own `refused` block (`lib/relay-link-state.js` `frameOf`), so this is exactly the count that
   * block describes — never another session's keys. The ownership rule itself lives in the draft
   * module (`heldOwnedInputBytes`). `refusedText` is the per-controller machine->session refused map;
   * `heldRenderer` and `draftMod` are that controller's resolved lazy deps.
   */
  function heldOwnedRefusedKeys(machine, activeId, viewerState, refusedText, heldRenderer, draftMod) {
    if (!activeId) return 0;
    var sessions = viewerState && viewerState.sessions;
    var row = sessions && typeof sessions.get === 'function' ? sessions.get(activeId) : null;
    var draft = row && row._terminalAttachmentDraft;
    if (!draft || !draftMod || typeof draftMod.heldOwnedInputBytes !== 'function') return 0;
    var bytes = -1;
    try { bytes = draftMod.heldOwnedInputBytes(draft); }
    catch (_) { return 0; /* expected: a draft read fault must keep the refusal visible, never hide it */ }
    if (!(bytes >= 0)) return 0;
    var block = textFor(refusedText, machine, activeId);
    var desc = describeVia(heldRenderer, block);
    return Math.max(0, _count(desc ? desc.keys : (block ? block.total : 0)));
  }

  return {
    hostFor: hostFor,
    mountInto: mountInto,
    focusTerminal: focusTerminal,
    stripVia: stripVia,
    describeVia: describeVia,
    textFor: textFor,
    rememberText: rememberText,
    forgetText: forgetText,
    activeSessionId: activeSessionId,
    setTransient: setTransient,
    cachedLabel: cachedLabel,
    needsTicker: needsTicker,
    discardFor: discardFor,
    recordOwnedDiscard: recordOwnedDiscard,
    claimOwnedDiscard: claimOwnedDiscard,
    draftModule: draftModule,
    heldOwnedRefusedKeys: heldOwnedRefusedKeys,
  };
}

/**
 * The strip element and its ticker. Every dependency is injected so a unit test can drive it with a fake
 * document; the page adapter below passes the real ones.
 */
function createBannerController(deps) {
  var d = deps || {};
  var doc = d.document || (typeof document !== 'undefined' ? document : null);
  var root = d.root || (typeof window !== 'undefined' ? window : null);
  var now = d.now || function () { return Date.now(); };
  var setTimer = d.setInterval || (typeof setInterval === 'function' ? setInterval : null);
  var clearTimer = d.clearInterval || (typeof clearInterval === 'function' ? clearInterval : null);
  var presentMachine = d.presentMachine || (typeof machineChipPresentation === 'function' ? machineChipPresentation : null);
  // The pure delay-view primitive, resolved
  // lazily (load order never matters) exactly like the held-keys renderer below.
  var delayLib = d.linkDelayView || (typeof window !== 'undefined' && window && window.CtmLinkDelayView) || null;
  var tierListeners = []; // Pollers resume on a tier upgrade within the frame.
  var sendFrame = typeof d.send === 'function' ? d.send : null;
  var findPane = typeof d.findPane === 'function' ? d.findPane : function (id) {
    return doc && id && typeof doc.getElementById === 'function' ? doc.getElementById('term-' + id) : null;
  };
  /** The session's own toolbar (or, for a Memda coding session, its header) — the strip's host. */
  var findToolbar = typeof d.findToolbar === 'function' ? d.findToolbar : function (id) {
    if (!doc || !id || typeof doc.querySelector !== 'function') return null;
    var wrote = String(id);
    var esc = (typeof CSS !== 'undefined' && CSS && typeof CSS.escape === 'function')
      ? CSS.escape(wrote)
      : wrote.replace(/["\\]/g, '\\$&');
    return doc.querySelector('.session-toolbar[data-session-id="' + esc + '"]')
      || doc.querySelector('.memda-session-header[data-session-id="' + esc + '"]')
      || null;
  };
  // The owner-key count the strip last DISPLAYED for a machine's run, so the notices show the same number
  // the refusal/keys-waiting lines did — never the hub's raw entry count, which counts a mouse frame as one entry.
  var displayedCount = new Map(); // machine -> owner-key count shown for the current run
  var setTimeoutFn = d.setTimeout || (typeof setTimeout === 'function' ? setTimeout : null);
  var clearTimeoutFn = d.clearTimeout || (typeof clearTimeout === 'function' ? clearTimeout : null);
  var _h = bannerHelpers();      // the self-contained bookkeeping above (each helper takes its state)

  var frames = new Map();        // machine -> latest normalised frame
  // The TEXT is per SESSION, never per machine. The hub sends one frame per viewed session, so a
  // machine-keyed text slot would let session B's frame overwrite session A's keys (and vice versa).
  var heldText = new Map();      // machine -> Map<sessionId, held block>
  var refusedText = new Map();   // machine -> Map<sessionId, refused block>
  var dismissedAt = new Map();   // machine -> refusedKeys the user has dismissed
  // Machine -> true while the owner has dismissed the CURRENT `stream_unavailable` episode. Cleared
  // the moment a frame for that machine is anything else (an open above all), so the dismissal lasts
  // exactly as long as the state it dismissed — the stream bar's counterpart to `dismissedAt`.
  var streamDismissed = new Map();
  var transients = new Map();    // machine -> { kind: 'reconnected'|'discarded', count, baseState, until }
  var discarding = new Map();    // machine -> true while a Discard frame is in flight
  var labels = new Map();        // Machine -> resolved label (refreshed on that machine's next frame)
  // Machine -> the last linkDelayView(...) result (the wait anchor + visibility). Recomputed on
  // every render, so a tick advances the wait even with no new frame.
  var delayViews = new Map();
  // The page's per-machine heard facts. `heardAt` = the page clock of the last terminal output
  // frame for any session on that machine (or of an `open` link frame); `typedAt` = the last owner input
  // frame this page sent to a session on that machine. `noteHeard`/`noteTyped` write them; `_delayFor`
  // reads them and hands them to the pure view.
  var heardAt = new Map();       // machine -> page clock ms
  var typedAt = new Map();       // machine -> page clock ms
  var warmDeadlines = new WeakMap(); // Session -> its pending warm-select deadline timer
  var element = null;
  var label = null;
  var button = null;
  var action = null;             // the CURRENT view's action ('discard' | 'dismiss' | null)
  var timer = null;

  function _ensureElement() {
    if (element || !doc || typeof doc.createElement !== 'function') return element;
    element = doc.createElement('div');
    element.id = BANNER_ID;
    element.className = STRIP_CLASS;
    element.setAttribute('role', 'status');
    element.setAttribute('aria-live', 'polite');
    element.setAttribute('data-tone', 'muted');
    element.style.display = 'none';
    label = doc.createElement('span');
    label.className = TEXT_CLASS;
    button = doc.createElement('button');
    button.type = 'button';
    button.className = ACTION_CLASS;
    button.style.display = 'none';
    button.addEventListener('click', function () {
      if (action === 'discard') discardCurrent();
      else if (action === 'dismiss') dismissCurrent();
    });
    element.appendChild(label);
    element.appendChild(button);
    return element;
  }

  function _hide() {
    action = null;
    if (element) element.style.display = 'none';
  }

  /** The pure renderer, resolved lazily so load order never matters. */
  function _heldRenderer() {
    if (d.relayHeldKeys) return d.relayHeldKeys;
    if (typeof window !== 'undefined' && window && window.CTMRelayHeldKeys) return window.CTMRelayHeldKeys;
    return null;
  }

  /**
   * Recompute this machine's delay view. Called on every render — not only
   * on a frame — so the wait advances on the ticker with no new frame.
   */
  function _delayFor(machine, entry) {
    if (!entry || !delayLib || typeof delayLib.linkDelayView !== 'function') return null;
    var heard = { heardAt: _count(heardAt.get(machine)), typedAt: _count(typedAt.get(machine)) };
    var view = delayLib.linkDelayView(delayViews.get(machine) || null, entry, now(), heard);
    delayViews.set(machine, view);
    return view;
  }

  /** Terminal output (or an `open` link frame) was heard for this machine — stamp and render. */
  function noteHeard(machine) {
    var m = String(machine || '').trim();
    if (!m) return false;
    heardAt.set(m, now());
    _render();
    _syncTicker();
    return true;
  }

  /** This page sent owner input for a session on this machine — stamp the wait anchor. */
  function noteTyped(machine) {
    var m = String(machine || '').trim();
    if (!m) return false;
    typedAt.set(m, now());
    return true;
  }

  /** The view for one machine's latest frame + transient, or null when there is nothing to show. */
  function _viewFor(machine, entry, labelText, activeId, state) {
    var display = labelText || machine;
    var renderer = _heldRenderer();
    var delayView = _delayFor(machine, entry);
    var transient = transients.get(machine);
    if (transient && now() >= transient.until) {
      // Expired: the ticker (or any render) retires it, and the frame's own truth shows through again.
      transients.delete(machine);
      transient = null;
    }
    if (transient) {
      var tv = {
        machine: display, state: transient.kind,
        tone: transient.kind === 'reconnected' ? 'ok' : 'muted',
        count: transient.count, replayed: transient.count, discarded: transient.count,
        action: null,
      };
      tv.text = _h.stripVia(renderer, tv);
      return tv;
    }
    if (!entry) return null;
    // The keys a held episode already owns are not "not sent" — the hold
    // carries them and re-types them — so they leave the machine's refusal count before the sentence
    // is built. When nothing is left the refusal view is gone and the truthful transport line (closed
    // / silent / down) shows through instead; when other sessions still have refused keys, the count
    // is the remainder and the composition tail (this session's OWN refused text) is not shown.
    var owned = _h.heldOwnedRefusedKeys(machine, activeId, state, refusedText, _heldRenderer(), _h.draftModule(d));
    var counted = owned > 0
      ? Object.assign({}, entry, { refusedKeys: Math.max(0, _count(entry.refusedKeys) - owned) })
      : entry;
    var view = bannerFor(counted, now(), labelText, dismissedAt.get(machine), delayView, delayLib, streamDismissed.get(machine) === true);
    if (!view) return null;
    // A DOWN or delay CHIP (`_tierView`) arrives with its sentence already built and
    // no action — it is neither the waiting banner nor a refusal, so it renders exactly as the chip view
    // says (its own `tone` — slow/busy/down — is the CSS hook).
    if (typeof view.text === 'string') return view;
    if (view.state === 'waiting') {
      var desc = _h.describeVia(renderer, _h.textFor(heldText, machine, activeId));
      var keyCount = desc ? desc.keys : entry.heldKeys;
      if (keyCount === 0) {
        // No typed key held for this session (mouse/focus only)
        // -> the count-free sentence and NO action button. That line names no mouse/focus count either.
        displayedCount.delete(machine);
        var l1 = {
          machine: display, state: 'reconnecting', tone: 'warn', seconds: view.seconds,
          linkState: view.linkState, count: 0, held: desc, action: null,
        };
        l1.text = _h.stripVia(renderer, l1);
        return l1;
      }
      // Remember the owner-key count this run DISPLAYED, so the notices reuse it rather than the hub's
      // raw entry count (which counts a mouse frame as an entry).
      displayedCount.set(machine, keyCount);
      var wv = {
        machine: display, state: 'waiting', tone: 'warn', seconds: view.seconds,
        linkState: view.linkState, expiresInSec: view.expiresInSec, count: keyCount,
        truncated: view.truncated, held: desc, action: 'discard',
      };
      wv.text = _h.stripVia(renderer, wv);
      return wv;
    }
    // The two refusal lines: the refusal sentence, with the ACTIVE tab's own refused text. The count is
    // the CLASSIFIED owner-key count from the refused list when the hub sent one, never the raw refusedKeys
    // (which counts a mouse frame as an entry).
    var rdesc = owned > 0 ? null : _h.describeVia(renderer, _h.textFor(refusedText, machine, activeId));
    var rv = {
      machine: display, state: view.state, tone: 'error', seconds: view.seconds,
      count: rdesc ? rdesc.keys : view.count, truncated: view.truncated, reason: view.reason,
      held: rdesc, action: 'dismiss',
    };
    rv.text = _h.stripVia(renderer, rv);
    return rv;
  }

  function _stopTicker() {
    if (timer == null || !clearTimer) { timer = null; return; }
    clearTimer(timer);
    timer = null;
  }

  function _syncTicker() {
    if (_h.needsTicker(frames, dismissedAt, transients, delayViews, delayLib)) _ensureTicker();
    else _stopTicker();
  }

  function _render() {
    var state = root && root._ctmState;
    var machine = focusedMachine(state);
    // Refresh the focused machine's delay view BEFORE the composer sync, so the composer reads
    // THIS frame's view rather than the previous render's. `linkDelayView` is pure for a fixed `now`, so
    // `_viewFor`'s own call a few lines down is idempotent.
    _delayFor(machine, frames.get(machine));
    // The box-session composer follows the same focus/tier as this strip.
    if (root && root.CTMBoxComposer && typeof root.CTMBoxComposer.sync === 'function') { try { root.CTMBoxComposer.sync(root._ctmState); } catch (error) { console.warn('[relay-link-state] box-composer sync failed: ' + ((error && error.message) || error)); } }
    var activeId = _h.activeSessionId(state);
    // The label is served from the per-machine cache; `_viewFor` owns the
    // four sentences and the two notices, `bannerFor` the transport truth underneath.
    var labelText = _h.cachedLabel(labels, machine, state, presentMachine);
    var view = machine ? _viewFor(machine, frames.get(machine), labelText, activeId, state) : null;
    if (!view) { _hide(); return; }
    // No host (no active tab, or no toolbar/pane) -> nothing to anchor to; never `document.body`.
    var host = _h.hostFor(activeId, findToolbar, findPane);
    if (!host) { _hide(); return; }
    _ensureElement();
    if (!element) return;
    _h.mountInto(element, host);
    // The tone is an attribute (CSS hook): slow/busy for the delay chip, down for the box sentence.
    if (typeof element.setAttribute === 'function') element.setAttribute('data-tone', view.tone || 'muted');
    // The visible line can ellipsize in the toolbar, so `title` and `aria-label` carry the FULL
    // sentence. The role/aria-live behaviour is unchanged (role=status, aria-live=polite on the element).
    var full = view.text || '';
    element.setAttribute('title', full);
    element.setAttribute('aria-label', full);
    label.textContent = view.text || '';
    action = view.action || null;
    if (action === 'discard') {
      var pending = discarding.get(machine) === true;
      button.textContent = pending ? 'Discarding…' : 'Discard';
      button.disabled = pending;
      button.style.display = '';
    } else if (action === 'dismiss') {
      button.textContent = 'Dismiss';
      button.disabled = false;
      button.style.display = '';
    } else {
      button.style.display = 'none';
    }
    element.style.display = '';
  }

  /** One local tick: re-render (the Ns counts on, and a tab switch is picked up here) and re-sync the
   * ticker (it stops once nothing on the banner can change by itself). */
  function tick() { _render(); _syncTicker(); }

  function _ensureTicker() {
    if (timer != null || !setTimer) return;
    timer = setTimer(tick, TICK_MS);
  }

  /** The refusal dismissal — LOCAL, machine-scoped, resets when the count goes backwards. */
  function dismissCurrent() {
    var state = root && root._ctmState;
    var machine = focusedMachine(state);
    if (!machine) return false;
    var entry = frames.get(machine);
    dismissedAt.set(machine, entry ? entry.refusedKeys : 0);
    // The SAME button dismisses a `stream_unavailable` bar (there is no refusal count to compare, so
    // the fact is a per-machine flag; the next non-stream frame clears it).
    if (entry && entry.state === STREAM_STATE) streamDismissed.set(machine, true);
    else streamDismissed.delete(machine);
    _h.forgetText(refusedText, machine, '');
    _render();
    _syncTicker();
    _h.focusTerminal(_h.activeSessionId(state), findPane);
    return true;
  }

  /**
   * Ask the hub to DROP this session's held entries. Sends `{type:'relay-held-discard', id}` ONCE,
   * disables the button ("Discarding…") until the hub's `discardedKeys` frame (or the next state change)
   * arrives, then shows the discarded notice. The hub does the removal; the page never edits the ledger.
   */
  function discardCurrent() {
    var state = root && root._ctmState;
    var machine = focusedMachine(state);
    var activeId = _h.activeSessionId(state);
    if (!machine || !activeId) return false;
    if (discarding.get(machine) === true) return false; // the frame is on the wire; do not send it twice
    if (typeof sendFrame === 'function') sendFrame({ type: DISCARD_FRAME, id: activeId });
    discarding.set(machine, true);
    _render();
    _h.focusTerminal(activeId, findPane);
    return true;
  }

  /** The per-session discard -- see `bannerHelpers.discardFor`. */
  function discardFor(sessionId) { return _h.discardFor(root, sessionId, sendFrame); }

  /** The WS dispatch entry point: one `relay-link-state` frame, for ONE viewed session. */
  function handleMessage(msg) {
    // A BARE discard answer -- `discardedFor` set and NO `state` field -- is the
    // hub's minimal acknowledgement of the held episode's own engage discard when there was nothing to
    // discard (flag OFF, no mirror, no viewer link, or not a viewer). `machine` may even be ''. Settle the
    // held record (flip to 'done'; the release gate opens) and record the ONE metric, then STOP: the
    // frame carries no strip/transient/link-state/tier facts, so it must not change what the strip shows.
    if (msg && typeof msg === 'object' && msg.discardedFor && !Object.prototype.hasOwnProperty.call(msg, 'state')) {
      _h.claimOwnedDiscard(root, msg, d.metric, now);
      return true;
    }
    var entry = normalizeFrame(msg, now());
    if (!entry) return false;
    var machine = entry.machine;
    var previous = frames.get(machine);
    // A count that went BACKWARDS is a replacement link (a fresh ledger counts from 0), so the old
    // dismissal no longer applies — without this a new link's refusals could hide behind it.
    if (previous && entry.refusedKeys < previous.refusedKeys) {
      dismissedAt.delete(machine);
      _h.forgetText(refusedText, machine, '');
    }
    // A dismissed `stream_unavailable` bar stays dismissed only while THAT state is the latest word —
    // a later viewer OPEN (or any other state) retires it here, so the recovery is visible.
    if (entry.state !== STREAM_STATE) streamDismissed.delete(machine);
    // "unreachable since" is when THIS page first saw the box down (backdated by the hub's
    // silent reading), and it holds across the repeated down frames that follow.
    if (entry.tier === 'down') {
      entry.downSince = previous && previous.tier === 'down' && previous.downSince
        ? previous.downSince
        : entry.receivedAt - entry.silentForMs;
    }
    var tierChanged = (previous ? previous.tier : '') !== entry.tier;
    labels.delete(entry.machine);
    frames.set(machine, entry);
    // An OPEN link frame is itself "heard from the box" — it cancels a pending wait (only a
    // later keystroke re-arms it). Terminal output stamps the same fact through `noteHeard`.
    if (entry.state === 'open') heardAt.set(machine, entry.receivedAt);
    discarding.delete(machine); // the discardedKeys frame (or any state change) releases the button
    // The notices hide on the next state change or after 4 s; a new outage replaces them at once.
    // A refusal frame counts as a state change even when the link state field is still `open` (the
    // "not sent" line is the more actionable truth) — otherwise a refusal arriving inside the notice's 4 s would
    // stay invisible behind the "Reconnected" sentence.
    var t = transients.get(machine);
    if (t && (entry.state !== t.baseState || entry.refusedKeys > 0)) transients.delete(machine);
    // Is this a discard ANSWER for the held episode that asked at engage?
    // Only then is it "owned": flip the record to 'done' (the release gate waits on it) and record the
    // one metric; the strip/transient stays silent (the owner never pressed Discard -- no "Discarded N
    // waiting keys" line and no toast). A discard for a session with no held record is the owner's own
    // button and renders exactly as today.
    var ownedDiscard = _h.claimOwnedDiscard(root, entry, d.metric, now);
    if (ownedDiscard) {
      // The held episode's OWN discard -- the owner never pressed Discard, so neither the discarded
      // "Discarded N waiting keys" line nor the reconnected notice is shown; the release proceeds silently.
      displayedCount.delete(machine);
    } else if (entry.discardedKeys > 0) {
      // The discarded notice shows the SAME owner-key count the strip last displayed for this run (the keys-waiting line), never
      // the hub's raw discardedKeys (which counts a mouse frame as an entry). The hub's own count is the
      // fallback only for a run the strip never displayed a count for.
      var shown = _count(displayedCount.get(machine));
      _h.setTransient(transients, machine, 'discarded', shown > 0 ? shown : _count(entry.discardedKeys), entry.state, now);
      displayedCount.delete(machine);
    } else if (entry.state === 'open' && entry.refusedKeys === 0 && previous
        && (previous.state === 'silent' || previous.state === 'closed') && previous.heldKeys > 0) {
      // The count-free line: "next `open` → reconnected (or hide if nothing was ever held)". An outage that held no typed key
      // has nothing to confirm, so the recovery is silent rather than a 4 s "Reconnected to …" claim.
      // A frame that also carries a refusal (refusedKeys > 0) is NOT a recovery: the red "not sent" line
      // is the more actionable truth, so it must not hide behind the reconnected notice.
      // The reconnected notice shows the count the strip DISPLAYED for the run (0 -> the plain "Reconnected to <machine>"),
      // never the hub's raw replayedKeys.
      _h.setTransient(transients, machine, 'reconnected', _count(displayedCount.get(machine)), 'open', now);
      displayedCount.delete(machine);
    }
    // An OPEN link has nothing held, so every session's held text for this machine is cleared.
    if (entry.state === 'open') _h.forgetText(heldText, machine, '');
    // A refusal says those entries were NOT delivered, so the session's remembered held text
    // is stale — the hub's own next frame for that session carries `held: null`. Forgetting it here keeps a
    // DISMISSED refusal from falling back to "N keys waiting — sent in order when it reconnects" for keys
    // the hub has already refused (the count-free line's condition is "closed-before-refusal, nothing held for this
    // session"). The frame's own `held` block, when it has one, is remembered right after and wins.
    if (entry.refused && entry.refused.sessionId) _h.forgetText(heldText, machine, entry.refused.sessionId);
    if (entry.held) _h.rememberText(heldText, machine, entry.held);
    if (entry.refused) _h.rememberText(refusedText, machine, entry.refused);
    // RENDER first, then sync the ticker — the same order `tick()` and `dismissCurrent()` use.
    // `_render` refreshes the focused machine's delay view (`_delayFor`), and `needsTicker` reads exactly
    // that view. Syncing before the render decides on the PREVIOUS frame's view: a `down` frame zeroes it,
    // so the next frame — the one that brings the chip back visible — would leave
    // the ticker stopped, freezing the printed number and never retiring the hide dwell.
    _render();
    // THIS frame is the release mark's own last word — a refusal the hub held
    // when it destroyed the link (`closeLink` -> `refuseAll('relay_link_lost')`), re-broadcast once
    // after the release. From the NEXT frame on, the hub's word on this machine is newer than
    // that refusal, so the mark is cleared and any later `relay_link_lost` (a genuinely new
    // `closeLink`) keeps the honest warning. Rendering happens BEFORE the clear, so this frame is
    // still suppressed.
    var marked = root && root._ctmState ? root._ctmState.sessions : null;
    var DraftApi = _h.draftModule(d);
    if (marked && typeof marked.forEach === 'function' && DraftApi && typeof DraftApi.clearHeldReleased === 'function') {
      marked.forEach(function (row) {
        var meta = (row && row.meta) || row || {};
        if (String(meta.machine || '').trim() !== entry.machine) return;
        var rowDraft = row && row._terminalAttachmentDraft;
        if (!rowDraft) return;
        try { DraftApi.clearHeldReleased(rowDraft); } catch (error) { _report('clear-held-released', error); }
      });
    }
    _syncTicker();
    if (tierChanged) _onTierChange(entry.machine);
    // A relay tier edge from `down` to
    // anything else is "the machine is reachable again" — re-drive every queued prompt row now.
    if (previous && previous.tier === 'down' && entry.tier !== 'down') _drainPromptOutboxes();
    // The box's link coming back OPEN releases its rows' "Resume requested..." latches.
    if (entry.state === 'open' && previous && previous.state !== 'open') _onLinkOpen(entry.machine);
    return true;
  }

  function _onLinkOpen(machine) {
    var release = d.releaseWakeLatches
      || (typeof _releaseLifecycleWakeLatchesForMachine === 'function' ? _releaseLifecycleWakeLatchesForMachine : null);
    if (!release) return;
    try { release(machine); } catch (error) { _report('release-wake-latches', error); }
  }

  // ---- The per-machine tier read API ---------------------------------------
  // Extracted into a factory (function-size ratchet): the read API is a self-contained surface over
  // this controller's own maps/timers, so it closes over them and hands back the eight functions the
  // export object below re-publishes. Behaviour is unchanged.
  var {
    tierFor, tierForSession, delayViewFor, delayViewForSession,
    filterViewIds, warmSelectDeadlineMs, bootstrapHoldMs, armWarmSelectDeadline,
  } = createTierReadApi();

  function createTierReadApi() {
    /** `{tier, srttMs, rtoMs, cause}` from the machine's last frame, or null (no frame, or no tier). */
    function tierFor(machine) {
      var entry = frames.get(String(machine || '').trim());
      if (!entry || !entry.tier) return null;
      return { tier: entry.tier, srttMs: entry.srttMs, rtoMs: entry.rtoMs, cause: entry.cause };
    }

    /** The tier of the machine a session row runs on (`meta.machine`), or null for a local row. */
    function tierForSession(row) {
      var meta = (row && row.meta) || row || {};
      var machine = String(meta.machine || '').trim();
      return machine ? tierFor(machine) : null;
    }

    /** This machine's last linkDelayView result (the composer reads it), or null. */
    function delayViewFor(machine) {
      return delayViews.get(String(machine || '').trim()) || null;
    }

    /** The same view for the machine a session row runs on, or null for a local row. */
    function delayViewForSession(row) {
      var meta = (row && row.meta) || row || {};
      var machine = String(meta.machine || '').trim();
      return machine ? delayViewFor(machine) : null;
    }

    /**
     * The view ids minus split leaves whose box is poor/down. `activeId` always stays (it is the
     * pane the owner types in); a local or untiered leaf always stays. Same order, never a new id.
     */
    function filterViewIds(ids, activeId, sessions) {
      if (!Array.isArray(ids)) return ids;
      var get = sessions && typeof sessions.get === 'function' ? function (id) { return sessions.get(id); } : function () { return null; };
      return ids.filter(function (id) {
        if (id === activeId) return true;
        var q = tierForSession(get(id));
        return !(q && (q.tier === 'poor' || q.tier === 'down'));
      });
    }

    /** A remote session's warm-select first-frame deadline, max(5000, 2·rto); 0 = no deadline. */
    function warmSelectDeadlineMs(row) {
      var q = tierForSession(row);
      if (!q) return 0;
      return Math.max(WARM_SELECT_DEADLINE_MIN_MS, 2 * q.rtoMs);
    }

    /** A remote session's bootstrap key hold, clamp(2·rto, 3000, 15000); 0 = today's constant. */
    function bootstrapHoldMs(row) {
      var q = tierForSession(row);
      if (!q) return 0;
      return Math.min(BOOTSTRAP_HOLD_MAX_MS, Math.max(BOOTSTRAP_HOLD_MIN_MS, 2 * q.rtoMs));
    }

    /**
     * Arm the warm-select deadline for the episode `s._switchPaintEpisode` just began. On expiry —
     * only if THAT episode is still open — settle it 'timeout' and send exactly ONE keyframe-req. A local
     * or untiered session arms nothing (today's path).
     */
    function armWarmSelectDeadline(s, id) {
      var ms = warmSelectDeadlineMs(s);
      var episode = s && s._switchPaintEpisode;
      if (!ms || !episode || !setTimeoutFn) return false;
      var pending = warmDeadlines.get(s);
      if (pending != null && clearTimeoutFn) clearTimeoutFn(pending);
      warmDeadlines.set(s, setTimeoutFn(function () {
        warmDeadlines.delete(s);
        if (s._switchPaintEpisode !== episode || episode.settled) return;
        var settle = d.settleEpisode || (typeof _settleSwitchPaintEpisode === 'function' ? _settleSwitchPaintEpisode : null);
        var requestKeyframe = d.requestKeyframe || (typeof _requestStateSyncKeyframe === 'function' ? _requestStateSyncKeyframe : null);
        if (settle) settle(s, 'timeout');
        if (requestKeyframe) requestKeyframe(String(id || ''), { reason: 'warm-select-deadline' });
      }, ms));
      return true;
    }

    return {
      tierFor: tierFor, tierForSession: tierForSession,
      delayViewFor: delayViewFor, delayViewForSession: delayViewForSession,
      filterViewIds: filterViewIds, warmSelectDeadlineMs: warmSelectDeadlineMs,
      bootstrapHoldMs: bootstrapHoldMs, armWarmSelectDeadline: armWarmSelectDeadline,
    };
  }

  /**
   * A tier change re-declares the view (leaves dropped at poor come back on the upgrade; the
   * dedupe inside _declareView makes an unchanged set free) and re-projects the lifecycle of that box's
   * remote-mirror rows, so the parked card follows the tier both ways.
   */
  function _onTierChange(machine) {
    tierListeners.slice().forEach(function (fn) {
      try { fn(machine); } catch (error) { _report('tier-listener', error); }
    });
    var declare = d.declareView || (typeof _declareView === 'function' ? _declareView : null);
    if (declare) {
      try { declare('link-tier'); } catch (error) { _report('declare-view', error); }
    }
    var reconcile = d.reconcileLifecycle || (typeof _reconcileSessionLifecycleUi === 'function' ? _reconcileSessionLifecycleUi : null);
    var state = root && root._ctmState;
    var sessions = state && state.sessions;
    if (!reconcile || !sessions || typeof sessions.forEach !== 'function') return;
    sessions.forEach(function (row) {
      var meta = (row && row.meta) || {};
      if (String(meta.machine || '').trim() !== machine) return;
      if (String(meta.parkReason || meta.park_reason || '') !== 'remote-mirror') return;
      try { reconcile(row); } catch (error) { _report('reconcile-lifecycle', error); }
    });
  }

  /**
   * Ask the generic prompt-outbox drain to replay now (a relayed machine came back). Never throws —
   * a drain fault must not break the frame handler.
   */
  function _drainPromptOutboxes() {
    var drain = d.promptOutboxDrain || (root && root.CTMPromptOutboxDrain);
    if (drain && typeof drain.drainAll === 'function') {
      try { drain.drainAll({ reset: true }); } catch (error) { _report('prompt-outbox-drain', error); }
    }
  }

  /** REPORT disposition: a hook that throws is logged, never allowed to break the frame handler. */  function _report(where, error) {
    if (typeof console !== 'undefined' && console && typeof console.warn === 'function') {
      console.warn('[relay-link-state] ' + where + ' failed:', error);
    }
  }

  return {
    handleMessage: handleMessage,
    dismissCurrent: dismissCurrent,
    discardCurrent: discardCurrent,
    discardFor: discardFor,
    render: _render,
    // The page's two feed hooks — terminal output heard, and owner input sent.
    noteHeard: noteHeard,
    noteTyped: noteTyped,
    tierFor: tierFor,
    tierForSession: tierForSession,
    delayViewFor: delayViewFor,
    delayViewForSession: delayViewForSession,
    filterViewIds: filterViewIds,
    warmSelectDeadlineMs: warmSelectDeadlineMs,
    bootstrapHoldMs: bootstrapHoldMs,
    armWarmSelectDeadline: armWarmSelectDeadline,
    onTierChange: function (fn) {
      if (typeof fn !== 'function') return function () {};
      tierListeners.push(fn);
      return function () { var i = tierListeners.indexOf(fn); if (i >= 0) tierListeners.splice(i, 1); };
    },
    _isTicking: function () { return timer != null; },
    _frames: frames,
    _dismissedAt: dismissedAt,
    _heldText: heldText,
    _refusedText: refusedText,
    _transients: transients,
  };
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    BANNER_ID: BANNER_ID,
    STRIP_CLASS: STRIP_CLASS,
    TEXT_CLASS: TEXT_CLASS,
    ACTION_CLASS: ACTION_CLASS,
    TICK_MS: TICK_MS,
    TRANSIENT_MS: TRANSIENT_MS,
    DISCARD_FRAME: DISCARD_FRAME,
    STREAM_STATE: STREAM_STATE,
    normalizeFrame: normalizeFrame,
    silentSeconds: silentSeconds,
    heldExpiresSeconds: heldExpiresSeconds,
    labelFor: labelFor,
    bannerFor: bannerFor,
    focusedMachine: focusedMachine,
    clockText: clockText,
    createBannerController: createBannerController,
  };
}

function installClientApi() {
  /* Browser adapter: publishes window.CTMRelayLinkState (the WS dispatch calls handleMessage).
   * `send` is the page's ONE outbound frame seam (public/index.html `function send(msg)`, a top-level
   * declaration, hence `window.send`); resolved lazily so load order never matters. */
  var controller = createBannerController({
    root: window,
    document: document,
    // Propagate the page's send verdict (true only while the socket is OPEN) so `discardFor` never
    // marks `pending` on a page with no open socket.
    send: function (frame) { return typeof window.send === 'function' ? window.send(frame) === true : false; },
    presentMachine: function (row) { return typeof window.machineChipPresentation === 'function' ? window.machineChipPresentation(row) : null; },
    relayHeldKeys: window.CTMRelayHeldKeys,
    linkDelayView: window.CtmLinkDelayView,
    // NO `metric` dep here — the page's `_terminalAttachmentMetric` lives inside
    // index.html's createTerminal closure (not a page global; probe: it is not a top-level declaration),
    // so the controller's own fallback writes the SAME `window.__ctmTerminalAttachmentMetrics` ring.
  });
  window.CTMRelayLinkState = {
    handleMessage: function (msg) { return controller.handleMessage(msg); },
    dismiss: function () { return controller.dismissCurrent(); },
    discard: function () { return controller.discardCurrent(); },
    // The held-episode engage path names its session (not the focused tab).
    discardFor: function (id) { return controller.discardFor(id); },
    render: function () { return controller.render(); },
    // The two feed hooks the page's output/input paths call (phone).
    noteHeard: function (machine) { return controller.noteHeard(machine); },
    noteTyped: function (machine) { return controller.noteTyped(machine); },
    // The per-machine tier read seam the selectors, _declareView, the warm select and
    // the bootstrap key hold consult. Each returns today's answer (null / the ids / 0) without a tier.
    tierFor: function (machine) { return controller.tierFor(machine); },
    tierForSession: function (row) { return controller.tierForSession(row); },
    // The box composer's read seam — the observed-delay view for a box session (or null).
    delayViewFor: function (machine) { return controller.delayViewFor(machine); },
    delayViewForSession: function (row) { return controller.delayViewForSession(row); },
    filterViewIds: function (ids, activeId, sessions) { return controller.filterViewIds(ids, activeId, sessions); },
    bootstrapHoldMs: function (row) { return controller.bootstrapHoldMs(row); },
    armWarmSelectDeadline: function (s, id) { return controller.armWarmSelectDeadline(s, id); },
    onTierChange: function (fn) { return controller.onTierChange(fn); },
  };
}

if (typeof window !== 'undefined' && typeof document !== 'undefined') installClientApi();
})();
