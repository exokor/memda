(function () {
'use strict';
/* A phone-style composer bar for a BOX session on
 * a slow link.
 *
 * The phone composes locally and sends the whole prompt once (public/m/app.js submitDetailReply). The
 * desktop had no such surface for box sessions: every key went page -> hub -> box and back before it
 * showed. This bar is that surface, and nothing more:
 *   - shown only for the ACTIVE session, only when it is a box session whose observed link delay view
 *     (window.CTMRelayLinkState.delayViewForSession) is visible, or whose link tier is down;
 *   - Enter sends the whole text once through window.submitPrompt(sessionId, text, {source:'box-composer'})
 *     -- the same function the Queue panel's text branch calls -- and the bar says "Sending…", then
 *     "Sent" (or why not) from that call's result; Shift+Enter is a newline;
 *   - it never writes into the terminal, never draws a typed character anywhere but its own textarea
 *     (no predictive echo), and never takes keyboard focus on its own: keys typed in the
 *     terminal stay the terminal's;
 *   - "hide" is remembered per box (localStorage `ctm.boxComposer.hidden.<machine>`: '1' = the owner hid
 *     the bar, '0' = the owner opened it even at fair, absent = the tier default; every access in
 *     try/catch, with an in-memory three-state copy that works when storage throws).
 *
 * Placement: the open bar is a LAYOUT ROW — the last child of `#term-<id>`, in
 * flow after `.xterm` (and after a conv view) — so it sits under the terminal instead of floating over
 * its text; the terminal refits, so it is re-fitted exactly once per open/close flip (an injectable
 * `d.refit`, default `root.fitActiveTerminal`). The "Compose" pill lives in the session's own top bar
 * (`d.findToolbar`, `.session-toolbar[data-session-id]`) immediately after the slow-link chip.
 *
 * Synced from relay-link-state.js _render (its 1 s ticker runs while any box's delay view can change).
 */
var STORAGE_PREFIX = 'ctm.boxComposer.hidden.';
var PANE_ID_PREFIX = 'term-';
var BANNER_ID = 'relay-link-state-banner';
var SOURCE = 'box-composer';
// The bar's hint and pill title come from the shared link-delay-view module; this is only the
// creation-time default before the first sync repaints them.
var HINT = 'Slow link: type here to send in one go';
/* In-flow row, no overlay: it is the last child of `.term-container`, so the `.xterm` (flex:1) shrinks
 * to leave it room. No `position`/`z-index`/`bottom`; a constant height (textarea rows=1, resize:none)
 * keeps the terminal geometry stable while typing. */
var BAR_CSS = 'flex:0 0 auto;width:100%;box-sizing:border-box;align-items:flex-end;gap:6px;'
  + 'padding:6px;background:var(--bg-secondary,#222);border-top:1px solid var(--border-color,#444)';
var TEXTAREA_CSS = 'flex:1;min-width:0;resize:none;font:inherit;font-size:13px;padding:4px 6px;'
  + 'border-radius:4px;border:1px solid var(--border-color,#444);background:var(--bg-primary,#111);color:var(--text-primary,#eee)';
var BUTTON_CSS = 'font-size:12px;padding:4px 10px;border-radius:4px;border:1px solid var(--border-color,#444);'
  + 'background:var(--bg-tertiary,#333);color:var(--text-primary,#eee);cursor:pointer';
var HIDE_CSS = 'font-size:14px;line-height:1;padding:2px 6px;border:0;background:none;color:var(--text-secondary,#aaa);cursor:pointer';
var STATUS_CSS = 'font-size:11px;color:var(--text-secondary,#aaa);white-space:nowrap;align-self:center;max-width:40%;'
  + 'overflow:hidden;text-overflow:ellipsis';

function _meta(row) { return (row && row.meta) || row || {}; }

/** A session that runs on another machine (never a local row, never a Memda pane). */
function isBoxSession(row) {
  var meta = _meta(row);
  var machine = String(meta.machine || '').trim();
  return !!machine && meta.machineSelf !== true && meta.machine_self !== true && meta.type !== 'memda';
}

/**
 * The ONE show rule. A box session is shown when its observed delay view is visible (the
 * link really is ≥ 1.0 s slow) or its link tier is `down`. A fair/poor tier alone never shows the bar —
 * that was the old chip's defect.
 *
 * `surfaceView` is the pane's ACTIVE view ('conv'/'conversation' vs 'cli'/'terminal')
 * that steps the bar aside in the Conv view, where the
 * Conv composer does the same job. It is a separate argument from `view`, the delay view.
 */
function isConversationSurface(view) {
  return view === 'conv' || view === 'conversation';
}

function shouldShow(row, tierInfo, view, surfaceView) {
  if (isConversationSurface(surfaceView)) return false;
  return !!row && isBoxSession(row) && defaultOpen(view, tierInfo && tierInfo.tier);
}

/**
 * The bar/pill default: open at `down`, or whenever the delay view is visible. An owner choice overrides
 * it ('1' hides the bar, '0' opens it even when nothing is wrong). Pure, so a unit test drives it.
 */
function defaultOpen(view, tier) {
  if (String(tier || '') === 'down') return true;
  return !!(view && view.visible === true);
}

/** The static hint for a down box (no delay view to word it). */
function downHint(label) {
  return String(label || '') + ' unreachable: type here to send when it is back.';
}

function createBoxComposer(deps) {
  var d = deps || {};
  var root = d.root || (typeof window !== 'undefined' ? window : null);
  var doc = d.document || (typeof document !== 'undefined' ? document : null);
  var bar = null; var textarea = null; var sendButton = null; var hideButton = null; var statusEl = null; var reopen = null;
  var current = { sessionId: '', machine: '', tier: '', view: null };
  var drafts = new Map();       // sessionId -> unsent text (the bar is one node re-parented per pane)
  var statuses = new Map();     // sessionId -> { text, state }
  var inflight = new Set();     // sessionIds with a send awaiting its result
  var memoryChoice = new Map(); // machine -> '1'|'0'|null; the copy that still works when storage throws
  var lastOpen = false;         // the bar's last painted visible state (the refit edge)
  var lastId = '';              // the session the bar was last open on (a move while open is an edge)

  function _parityEnabled() {
    var flags = root && root.CTM_AGENT_UI_FLAGS;
    return !(flags && flags.hubDesktopParity === false);
  }
  function _tierFor(row) {
    var fn = d.tierForSession || (root && root.CTMRelayLinkState && root.CTMRelayLinkState.tierForSession);
    return typeof fn === 'function' ? fn(row) : null;
  }
  /** The machine's observed-delay view, from the strip's own per-machine store. */
  function _viewFor(row) {
    var fn = d.delayViewForSession || (root && root.CTMRelayLinkState && root.CTMRelayLinkState.delayViewForSession);
    return typeof fn === 'function' ? fn(row) : null;
  }
  /** The shared wording/policy module (the hint and pill title come from it). */
  function _delayLib() {
    return d.linkDelayView || (root && root.CtmLinkDelayView) || null;
  }
  /**
   * The pane's ACTIVE surface view, for the Conv-view suppression. Prefers the page's own
   * `_sessionConversationViewActive` (public/index.html — the one owner of `_streamState.activeView`),
   * then the raw stream-state map, then "not Conv".
   */
  function _surfaceView(id) {
    if (typeof d.conversationViewActive === 'function') return d.conversationViewActive(id) === true ? 'conv' : 'cli';
    if (root && typeof root._sessionConversationViewActive === 'function') {
      // expected: a page without the view bookkeeping is not in the Conv view; the terminal path is
      // unchanged, and the Conv composer mounts independently of this bar.
      try { return root._sessionConversationViewActive(id) === true ? 'conv' : 'cli'; } catch (_) { return 'cli'; }
    }
    // expected: script-scoped `_streamState` (a classic-script lexical global) may be absent under test.
    try {
      return typeof _streamState !== 'undefined' && _streamState && _streamState.activeView
        && typeof _streamState.activeView.get === 'function' && _streamState.activeView.get(id) === 'conversation'
        ? 'conv' : 'cli';
    } catch (_) { return 'cli'; }
  }
  function _storage() {
    try { return d.storage !== undefined ? d.storage : (root && root.localStorage) || null; }
    catch (_) { return null; /* expected: a blocked storage getter reads as no storage */ }
  }
  /** The owner's per-box choice: '1' (hid it), '0' (opened it), or null (the tier default). */
  function _choice(machine) {
    if (memoryChoice.has(machine)) return memoryChoice.get(machine);
    try {
      var st = _storage();
      var value = st ? st.getItem(STORAGE_PREFIX + machine) : null;
      return value === '1' || value === '0' ? value : null;
    } catch (_) { return null; /* expected: unreadable storage = the tier default */ }
  }
  function _setChoice(machine, value) {
    memoryChoice.set(machine, value);
    try {
      var st = _storage();
      if (st) {
        if (value == null) st.removeItem(STORAGE_PREFIX + machine);
        else st.setItem(STORAGE_PREFIX + machine, value);
      }
    } catch (_) { /* expected: the in-memory copy above keeps the choice for this page */ }
  }
  /** The bar opens unless the owner hid it; the owner opening it wins even when nothing is slow. */
  function _barOpen(view, tier, choice) {
    if (choice === '1') return false;
    if (choice === '0') return true;
    return defaultOpen(view, tier);
  }
  /** The human machine name (the same label the strip/chip uses; falls back to the id, never a guess). */
  function _machineName(row, machine) {
    var present = typeof d.presentMachine === 'function' ? d.presentMachine
      : (root && typeof root.machineChipPresentation === 'function' ? root.machineChipPresentation : null);
    var view = typeof present === 'function' ? present(row) : null;
    var meta = _meta(row);
    var lib = typeof CTMMachineLabel !== 'undefined' ? CTMMachineLabel : null;
    var name = (view && view.name) || (lib ? lib.nameOf(meta, lib.ANOTHER) : (meta.machineName || meta.machine_name || ''));
    return String(name || '').trim();
  }
  function _toolbarFor(id) {
    if (typeof d.findToolbar === 'function') return d.findToolbar(id);
    if (!doc || typeof doc.querySelector !== 'function') return null;
    var sid = String(id);
    var esc = (typeof CSS !== 'undefined' && CSS && typeof CSS.escape === 'function')
      ? CSS.escape(sid)
      : sid.replace(/["\\]/g, '\\$&');
    return doc.querySelector('.session-toolbar[data-session-id="' + esc + '"]') || null;
  }
  /** Refit once per real edge: `d.refit` when injected, else `root.fitActiveTerminal`. */
  function _refit() {
    var fn = typeof d.refit === 'function' ? d.refit
      : (root && typeof root.fitActiveTerminal === 'function' ? root.fitActiveTerminal : null);
    if (typeof fn !== 'function') return;
    try { fn(); } catch (_) { /* expected: a refit fault never breaks the sync, and a slow link redraws anyway */ }
  }
  function _maybeRefit(open, id) {
    if (open === lastOpen && !(open && id !== lastId)) return;
    lastOpen = open;
    if (open) lastId = id;
    _refit();
  }

  function _stop(ev) { if (ev && typeof ev.stopPropagation === 'function') ev.stopPropagation(); }
  function _on(el, type, fn) { el.addEventListener(type, fn); }

  function _lastChild(host) {
    var kids = host && host.children;
    return kids && kids.length ? kids[kids.length - 1] : null;
  }
  /** The owner is typing in the bar: moving the node now would blur the textarea mid-prompt. */
  function _typingInBar() {
    var active = doc && doc.activeElement;
    if (!active || !bar) return false;
    return active === bar || active === textarea || (typeof bar.contains === 'function' && bar.contains(active));
  }
  /** Keep `el` the last child of `host` (idempotent; appendChild moves a node to the end). */
  function _appendLast(host, el) {
    if (!host || !el || typeof host.appendChild !== 'function') return;
    if (el.parentNode === host && _lastChild(host) === el) return;
    host.appendChild(el);
  }
  function _findBanner(host) {
    var kids = host && host.children;
    if (!kids) return null;
    for (var i = 0; i < kids.length; i += 1) { if (kids[i] && kids[i].id === BANNER_ID) return kids[i]; }
    return null;
  }
  /** The pill rides the toolbar, right AFTER the slow-link chip (or last when the chip is absent). */
  function _placePill(host) {
    if (!host || !reopen) return;
    var banner = _findBanner(host);
    if (!banner) { _appendLast(host, reopen); return; }
    if (reopen.parentNode === host && reopen.previousSibling === banner) return;
    if (typeof host.insertBefore === 'function') host.insertBefore(reopen, banner.nextSibling);
    else _appendLast(host, reopen);
  }

  function _ensure() {
    if (bar || !doc || typeof doc.createElement !== 'function') return bar;
    bar = doc.createElement('div');
    bar.className = 'ctm-box-composer';
    bar.style.cssText = BAR_CSS;
    bar.style.display = 'none';
    textarea = doc.createElement('textarea');
    textarea.rows = 1;
    textarea.placeholder = HINT;
    textarea.setAttribute('aria-label', HINT);
    textarea.style.cssText = TEXTAREA_CSS;
    sendButton = doc.createElement('button');
    sendButton.type = 'button'; sendButton.textContent = 'Send'; sendButton.style.cssText = BUTTON_CSS;
    hideButton = doc.createElement('button');
    hideButton.type = 'button'; hideButton.textContent = '×'; hideButton.style.cssText = HIDE_CSS;
    hideButton.setAttribute('aria-label', 'Hide');
    statusEl = doc.createElement('span');
    statusEl.setAttribute('role', 'status'); statusEl.style.cssText = STATUS_CSS;
    bar.appendChild(textarea); bar.appendChild(sendButton); bar.appendChild(hideButton); bar.appendChild(statusEl);
    reopen = doc.createElement('button');
    reopen.type = 'button'; reopen.className = 'ctm-box-composer-reopen'; reopen.textContent = 'Compose';
    reopen.setAttribute('aria-label', 'Show the slow-link composer'); // re-titled per box on sync
    reopen.style.display = 'none';
    // Events stop at the bar AND at the pill: a pane-level handler must not move focus to the terminal,
    // and no document-level key handler may see what is typed here. Each listens on its OWN nodes only.
    ['mousedown', 'pointerdown', 'click', 'keydown', 'keyup', 'keypress', 'input', 'paste'].forEach(function (type) {
      _on(bar, type, _stop); _on(reopen, type, _stop);
    });
    _on(textarea, 'keydown', function (ev) {
      if (ev.key !== 'Enter' || ev.shiftKey || ev.isComposing) return; // Shift+Enter = newline; IME untouched
      if (typeof ev.preventDefault === 'function') ev.preventDefault();
      send();
    });
    _on(textarea, 'input', function () {
      drafts.set(current.sessionId, String(textarea.value || ''));
      var st = statuses.get(current.sessionId);
      if (st && st.state === 'sent') { statuses.delete(current.sessionId); _paintStatus(); }
    });
    _on(sendButton, 'click', function () { send(); });
    _on(hideButton, 'click', function () { _setChoice(current.machine, '1'); _applyVisibility(); });
    _on(reopen, 'click', function () { _setChoice(current.machine, '0'); _applyVisibility(); });
    return bar;
  }

  function _paintStatus() {
    if (!statusEl) return;
    var st = statuses.get(current.sessionId);
    statusEl.textContent = st ? st.text : '';
    statusEl.setAttribute('data-state', st ? st.state : '');
    if (sendButton) sendButton.disabled = inflight.has(current.sessionId);
  }
  function _setStatus(sessionId, text, state) {
    statuses.set(sessionId, { text: text, state: state });
    if (sessionId === current.sessionId) _paintStatus();
  }
  /**
   * The hint and the pill title come from the shared module's `linkDelayComposeHint`, worded by the
   * cause; a down box (no delay view) keeps this module's own static sentence.
   */
  function _paintTitles(label, view) {
    var to = label || (typeof CTMMachineLabel !== 'undefined' ? CTMMachineLabel.ANOTHER : 'another machine');
    var lib = _delayLib();
    var t = (lib && typeof lib.linkDelayComposeHint === 'function' ? lib.linkDelayComposeHint(view, to) : '') || downHint(to);
    if (reopen) {
      reopen.setAttribute('title', t);
      reopen.setAttribute('aria-label', t);
    }
    if (textarea) {
      textarea.placeholder = t;
      textarea.setAttribute('aria-label', t);
    }
    if (hideButton) hideButton.setAttribute('title', 'Hide the slow-link composer for ' + to);
  }
  /** Paint the bar/pill for the current session and refit once on a real open/close (or move) edge. */
  function _applyVisibility() {
    if (!bar) return;
    var open = _barOpen(current.view, current.tier, _choice(current.machine));
    bar.style.display = open ? 'flex' : 'none';
    if (reopen) reopen.style.display = open ? 'none' : '';
    _maybeRefit(open, current.sessionId);
  }
  function _hideAll() {
    if (bar) bar.style.display = 'none';
    if (reopen) reopen.style.display = 'none';
  }
  /** Moving to another session keeps each session's unsent text and status (the bar is one node). */
  function _switchTo(sessionId, machine) {
    if (sessionId === current.sessionId) { current.machine = machine; return; }
    if (textarea && current.sessionId) drafts.set(current.sessionId, String(textarea.value || ''));
    current = { sessionId: sessionId, machine: machine, tier: current.tier, view: current.view };
    if (textarea) textarea.value = drafts.get(sessionId) || '';
    if (bar) bar.setAttribute('data-session-id', sessionId);
    _paintStatus();
  }

  /** Show or hide for the active session. Never focuses anything and never touches the terminal. */
  function sync(state) {
    var id = String((state && state.activeTab) || '');
    var sessions = state && state.sessions;
    var row = id && sessions && typeof sessions.get === 'function' ? sessions.get(id) : null;
    var tierInfo = row ? _tierFor(row) : null;
    var view = row ? _viewFor(row) : null;
    // In the Conv view the bar steps aside — the Conv composer owns that pane's typing surface.
    if (!_parityEnabled() || !shouldShow(row, tierInfo, view, _surfaceView(id))) { _hideAll(); _maybeRefit(false, id); return false; }
    var pane = doc && typeof doc.getElementById === 'function' ? doc.getElementById(PANE_ID_PREFIX + id) : null;
    if (!pane || !_ensure()) { _hideAll(); _maybeRefit(false, id); return false; }
    var machine = String(_meta(row).machine || '').trim();
    _switchTo(id, machine);
    current.tier = tierInfo ? String(tierInfo.tier || '') : '';
    current.view = view;
    _paintTitles(_machineName(row, machine), view);
    // The open bar is a row under the terminal (.xterm). Never re-order it inside the same pane while the
    // owner is typing in it (a moved node loses focus); the next sync after they leave puts it last again.
    if (bar.parentNode !== pane || !_typingInBar()) _appendLast(pane, bar);
    var toolbar = _toolbarFor(id);
    if (toolbar) _placePill(toolbar);             // the pill rides the top bar, next to the slow-link chip
    _applyVisibility();
    if (!toolbar && reopen) reopen.style.display = 'none'; // no toolbar found -> show no pill
    return bar.style.display === 'flex';
  }

  /** The whole text, once, through submitPrompt; "Sending…" then "Sent" (or the reason). */
  function send() {
    var sessionId = current.sessionId;
    var text = textarea ? String(textarea.value || '') : '';
    var payload = text.trim();
    if (!sessionId || !payload || inflight.has(sessionId)) return Promise.resolve(null);
    // The composer is a desktop owner-input
    // path to a remote box, so sending here arms that machine's wait anchor (the chip then says
    // "No reply from <box> for N s" until output is heard).
    var relay = d.relayLinkState || (root && root.CTMRelayLinkState);
    if (current.machine && relay && typeof relay.noteTyped === 'function') relay.noteTyped(current.machine);
    var submit = d.submitPrompt || (root && root.submitPrompt);
    if (typeof submit !== 'function') { _setStatus(sessionId, 'Not sent — CTM is not ready', 'failed'); return Promise.resolve(null); }
    inflight.add(sessionId);
    _setStatus(sessionId, 'Sending…', 'sending');
    var pending;
    try { pending = submit(sessionId, payload, { source: SOURCE }); }
    catch (error) { pending = Promise.reject(error); }
    return Promise.resolve(pending).then(function (result) {
      inflight.delete(sessionId);
      if (result && result.status === 'sent') {
        if (drafts.get(sessionId) === text || drafts.get(sessionId) == null) drafts.delete(sessionId);
        if (sessionId === current.sessionId && textarea && textarea.value === text) textarea.value = '';
        _setStatus(sessionId, 'Sent', 'sent');
      } else {
        // The text stays in the bar: nothing typed is lost on a refusal (provider_not_ready, a box down...).
        _setStatus(sessionId, 'Not sent — ' + String((result && (result.message || result.reason)) || 'no reason came back. Send it again, or check the session.'), 'failed');
      }
      return result || null;
    }, function (error) {
      inflight.delete(sessionId); // HANDLE: the refusal is shown on the bar, the text kept
      _setStatus(sessionId, 'Not sent — ' + String((error && error.message) || 'the connection is unavailable'), 'failed');
      return null;
    });
  }

  return {
    sync: sync,
    send: send,
    isHidden: function (machine) { return _choice(machine) === '1'; },
    _bar: function () { return bar; },
    _reopen: function () { return reopen; },
    _textarea: function () { return textarea; },
    _status: function () { return statusEl; },
  };
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { STORAGE_PREFIX: STORAGE_PREFIX,
    BANNER_ID: BANNER_ID, SOURCE: SOURCE, HINT: HINT, downHint: downHint,
    isBoxSession: isBoxSession, shouldShow: shouldShow, defaultOpen: defaultOpen, createBoxComposer: createBoxComposer };
}

/* Browser adapter: publishes window.CTMBoxComposer (relay-link-state.js _render calls sync). */
if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  var composer = createBoxComposer({
    root: window,
    document: document,
    presentMachine: function (row) {
      return typeof window.machineChipPresentation === 'function' ? window.machineChipPresentation(row) : null;
    },
  });
  window.CTMBoxComposer = { sync: function (state) { return composer.sync(state); } };
}
})();
