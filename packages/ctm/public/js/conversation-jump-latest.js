// Conv view "Jump to latest" button and outline controls. Desktop only: public/index.html loads it;
// the phone page does not.
//
// The button replaces the in-flow `.conversation-newer-chip`: it floats over the bottom-right corner
// of the scroller (absolutely positioned in the scroller's host, so it never takes layout space) and
// shows when the reader is more than one viewport above the bottom or newer pages exist, never while
// the view is following the bottom. Its label carries what the reader has not seen: in a window
// detached from the tail, the declined live rows (convView.dataset.unseenNewCount); in the attached
// window, the turns appended below the last turn the reader saw while following.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.CTMConversationJumpLatest = api;
})(typeof window !== 'undefined' ? window : globalThis, function () {
  'use strict';

  const BOTTOM_INSET_PX = 16;
  const RIGHT_INSET_PX = 24;

  function num(value) {
    const n = Number(value);
    return Number.isFinite(n) ? n : 0;
  }

  /** "↓ Jump to latest" plus " · N new" when N > 0. */
  function jumpLabel(count) {
    const n = Math.max(0, Math.floor(num(count)));
    return '↓ Jump to latest' + (n > 0 ? ' · ' + n + ' new' : '');
  }

  function jumpAriaLabel(count) {
    const n = Math.max(0, Math.floor(num(count)));
    return 'Jump to latest turn' + (n > 0 ? ', ' + n + ' new' : '');
  }

  /** Hidden while following; else shown when > one viewport above the bottom or newer pages exist. */
  function shouldShowJump(input = {}) {
    if (num(input.clientHeight) <= 0) return false; // the surface is hidden (Term mode, inactive tab)
    // Newer pages past a detached window: the latest is not on screen even at the window's own
    // bottom edge, so the button shows whatever the follow state of the resident window is.
    if (input.hasNewer) return true;
    if (input.following) return false;
    return num(input.distance) > num(input.clientHeight);
  }

  function isCountedTurn(node) {
    return !!(node && node.classList && node.classList.contains('prompt-turn')
      && !node.classList.contains('setup-turn'));
  }

  function lastTurnKey(list) {
    const children = Array.from((list && list.children) || []);
    for (let index = children.length - 1; index >= 0; index -= 1) {
      const node = children[index];
      if (isCountedTurn(node) && node.dataset && node.dataset.turnKey) return node.dataset.turnKey;
    }
    return '';
  }

  /** Counted turns after the turn whose data-turn-key is `key`; -1 when that turn is gone. */
  function countTurnsAfter(list, key) {
    if (!key) return -1;
    const children = Array.from((list && list.children) || []);
    let count = 0;
    for (let index = children.length - 1; index >= 0; index -= 1) {
      const node = children[index];
      if (node && node.dataset && node.dataset.turnKey === key) return count;
      if (isCountedTurn(node)) count += 1;
    }
    return -1;
  }

  function resolveHost(surface, scroller) {
    if (surface) return surface;
    if (!scroller) return null;
    return (typeof scroller.closest === 'function' && scroller.closest('.term-container'))
      || scroller.parentElement || scroller.parentNode || null;
  }

  /**
   * Mount the button. `surface` is the element the button is appended to (null: the scroller's
   * `.term-container`, else its parent, resolved on every update so a re-parented view follows).
   * deps: { follow, hasNewer(), jumpLatest(): Promise, unseenCount(), list?, reportError?(error) }.
   */
  function mountJumpLatest(surface, scroller, deps = {}) {
    if (typeof document === 'undefined' || typeof document.createElement !== 'function') {
      return { update() {}, unmount() {}, button: null };
    }
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'conversation-jump-latest';
    button.hidden = true;
    button.textContent = jumpLabel(0);
    button.setAttribute('aria-label', jumpAriaLabel(0));
    let baselineKey = '';
    let lastInWindow = 0;

    const following = () => !!(deps.follow && typeof deps.follow.isFollowing === 'function'
      ? deps.follow.isFollowing()
      : num(scroller && scroller.scrollHeight) - num(scroller && scroller.scrollTop)
        - num(scroller && scroller.clientHeight) < 100);
    const hasNewer = () => !!(typeof deps.hasNewer === 'function' && deps.hasNewer());

    // Turns appended below the last turn seen while following. A baseline that left the window (a
    // jump replaced it) keeps the last count until the reader follows again.
    function inWindowNew(isFollowing) {
      const list = deps.list || null;
      if (!list) return 0;
      if (isFollowing || !baselineKey) {
        baselineKey = lastTurnKey(list);
        lastInWindow = 0;
        return 0;
      }
      const count = countTurnsAfter(list, baselineKey);
      if (count >= 0) lastInWindow = count;
      return lastInWindow;
    }

    function position(host) {
      if (typeof host.getBoundingClientRect !== 'function' || typeof scroller.getBoundingClientRect !== 'function') return;
      const hostRect = host.getBoundingClientRect();
      const viewRect = scroller.getBoundingClientRect();
      button.style.right = Math.max(8, num(hostRect.right) - num(viewRect.right) + RIGHT_INSET_PX) + 'px';
      button.style.bottom = Math.max(8, num(hostRect.bottom) - num(viewRect.bottom) + BOTTOM_INSET_PX) + 'px';
    }

    function update() {
      if (!scroller) return;
      const isFollowing = following();
      const newer = hasNewer();
      // A detached window (newer pages exist) holds none of the new turns: its count is the declined
      // live rows (unseenCount). An attached window counts the new TURNS below the reader (the
      // controller's per-row counter would count every streamed answer row of one turn).
      const inWindow = inWindowNew(isFollowing);
      const count = newer
        ? Math.max(0, num(typeof deps.unseenCount === 'function' ? deps.unseenCount() : 0))
        : inWindow;
      const text = jumpLabel(count);
      if (button.textContent !== text) {
        button.textContent = text;
        button.setAttribute('aria-label', jumpAriaLabel(count));
      }
      const show = shouldShowJump({
        following: isFollowing,
        clientHeight: scroller.clientHeight,
        distance: num(scroller.scrollHeight) - num(scroller.scrollTop) - num(scroller.clientHeight),
        hasNewer: newer,
      });
      if (!show) {
        if (!button.hidden) button.hidden = true;
        return;
      }
      const host = resolveHost(surface, scroller);
      if (!host || typeof host.appendChild !== 'function') return;
      if (button.parentNode !== host) host.appendChild(button);
      position(host);
      button.hidden = false;
    }

    function onClick(event) {
      if (event && typeof event.preventDefault === 'function') event.preventDefault();
      if (hasNewer() && typeof deps.jumpLatest === 'function') {
        Promise.resolve()
          .then(() => deps.jumpLatest())
          .then(update, (error) => {
            if (typeof deps.reportError !== 'function') throw error;
            deps.reportError(error);
          });
        return;
      }
      if (deps.follow && typeof deps.follow.follow === 'function') deps.follow.follow();
      else if (scroller) scroller.scrollTop = num(scroller.scrollHeight);
      update();
    }

    button.addEventListener('click', onClick);
    if (scroller && typeof scroller.addEventListener === 'function') {
      scroller.addEventListener('scroll', update, { passive: true });
    }

    return {
      button,
      update,
      unmount() {
        button.removeEventListener('click', onClick);
        if (scroller && typeof scroller.removeEventListener === 'function') scroller.removeEventListener('scroll', update);
        if (typeof button.remove === 'function') button.remove();
      },
    };
  }

  // ── Outline controls (Expand all / Collapse all, current turn) ──────────────────────

  /**
   * Expand (open=true) or collapse every loaded turn of `list` through `setExpanded(turn, open)`
   * (MR.setPromptTurnExpanded), and record each through `remember(turn, open)` so the choice
   * outlives the next re-render. The caller owns the identity: `remember` receives the turn
   * element and decides how it is keyed (stream-view routes it to MR.rememberPromptTurnChoice).
   * Returns the number of turns acted on.
   */
  function setAllTurnsExpanded(list, open, deps = {}) {
    let changed = 0;
    for (const node of Array.from((list && list.children) || [])) {
      if (!node || !node.classList || !node.classList.contains('prompt-turn')) continue;
      if (typeof deps.setExpanded === 'function') deps.setExpanded(node, !!open);
      if (typeof deps.remember === 'function') deps.remember(node, !!open);
      changed += 1;
    }
    return changed;
  }

  /**
   * The "Expand all" / "Collapse all" pair for the outline summary row (outside the
   * scroller). Real <button>s; a click never toggles the <details> the summary belongs to.
   */
  function createOutlineActions(handlers = {}) {
    if (typeof document === 'undefined' || typeof document.createElement !== 'function') return null;
    const wrap = document.createElement('span');
    wrap.className = 'conversation-outline-actions';
    const make = (label, aria, open, handler) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'conversation-outline-action';
      button.dataset.outlineAction = open ? 'expand-all' : 'collapse-all';
      // The visible label is CSS generated content (css/conversation-chrome.css) keyed on
      // data-outline-action, so the summary's text stays "Outline · N turns"; the accessible name is
      // the aria-label.
      button.dataset.label = label;
      button.setAttribute('aria-label', aria);
      button.title = aria;
      button.addEventListener('click', (event) => {
        if (event && typeof event.preventDefault === 'function') event.preventDefault();
        if (event && typeof event.stopPropagation === 'function') event.stopPropagation();
        if (typeof handler === 'function') handler(open);
      });
      wrap.appendChild(button);
      return button;
    };
    make('Expand all', 'Expand every loaded turn', true, handlers.onExpandAll);
    make('Collapse all', 'Collapse every loaded turn', false, handlers.onCollapseAll);
    return wrap;
  }

  /**
   * Mark the outline row of `turnId` with aria-current="true" (clearing any other) and scroll
   * ONLY the outline list so the row is visible (centred). Returns the marked row or null.
   */
  function markCurrentOutlineRow(listEl, turnId) {
    if (!listEl || typeof listEl.querySelectorAll !== 'function') return null;
    let marked = null;
    for (const row of Array.from(listEl.querySelectorAll('.conversation-outline-row'))) {
      const current = !!turnId && row.dataset && row.dataset.turnId === String(turnId);
      if (current) {
        row.setAttribute('aria-current', 'true');
        marked = row;
      } else if (typeof row.removeAttribute === 'function') {
        row.removeAttribute('aria-current');
      }
    }
    if (marked && typeof marked.getBoundingClientRect === 'function' && typeof listEl.getBoundingClientRect === 'function') {
      const listRect = listEl.getBoundingClientRect();
      const rowRect = marked.getBoundingClientRect();
      const offset = num(rowRect.top) - num(listRect.top) + num(listEl.scrollTop);
      listEl.scrollTop = Math.max(0, offset - (num(listEl.clientHeight) - num(rowRect.height)) / 2);
    }
    return marked;
  }

  return {
    countTurnsAfter,
    createOutlineActions,
    jumpAriaLabel,
    jumpLabel,
    lastTurnKey,
    markCurrentOutlineRow,
    mountJumpLatest,
    setAllTurnsExpanded,
    shouldShowJump,
  };
});
