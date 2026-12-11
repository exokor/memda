// Session list type-to-search. On the CTM desktop page, when the owner's last pointer/focus interaction was
// inside #sidebar and focus is on <body> (or a non-text control inside it), a printable, unmodified,
// non-IME, non-Space, non-repeat keystroke is redirected into #recent-search ("Search sessions…") so
// the EXISTING handlers run unchanged (local filter 150 ms + server search 300 ms, index.html:34541-34581).
//
// The strategy is NOT "make the sidebar focusable / capture every key on the page". Top-level rows
// activate the terminal at pointerdown (index.html:26427-26443), so a focusable #sidebar would take
// focus back after the row's own handler focused the terminal — a focus-stealing regression
// (index.html:3831-3839). The scope test here is "the sidebar is the owner's working surface",
// never element focus. It excludes a press on a session row (a row press is a session interaction,
// not list work — measured: the row activates the terminal at pointerdown and the browser's
// mousedown default then leaves focus on <body>, which would otherwise read as "list space" and let
// this feature take the owner's next keys), while a press on a button/link/form control inside a row
// still arms capture. Keys the terminal or a text field owns are never taken, and captured keys
// are stopped in window CAPTURE, so the document-letter shortcuts guarded only by tagName
// (public/js/reviews.js:3313,3323) never fire for a captured key. The character is inserted by hand
// because the UI Events spec guarantees no retargeting when focus moves inside keydown.
//
// Dual browser/node (active-session-groups.js pattern): module.exports for node tests,
// window.CTMSessionTypeToSearch in the browser plus auto-install. The body is an IIFE so none of its
// names (install, _installed, …) leak onto the page's global scope.

(function sessionListTypeToSearchModule() {
'use strict';

// The one receiving element and the one scope container.
const TYPE_TO_SEARCH_SIDEBAR_ID = 'sidebar';
const TYPE_TO_SEARCH_INPUT_ID = 'recent-search';
// A session row — and the controls inside one that ARE the row's own action.
const TYPE_TO_SEARCH_ROW_SELECTOR = '.session-item, .recent-item';
const TYPE_TO_SEARCH_ROW_CONTROL_SELECTOR = 'button, a, input, select, textarea';

// The key alone decides — a printable character, no chord modifier, not IME, not a repeat.
function isTypeToSearchKey(e) {
  if (!e) return false;
  if (typeof e.key !== 'string' || e.key.length !== 1) return false;
  // Space keeps activating the focused sidebar button (native-subagent-review.js:706) and a leading
  // space is useless to the search; inside the box Space works natively once focus is there.
  if (e.key === ' ') return false;
  if (e.ctrlKey || e.metaKey || e.altKey) return false; // Shift is allowed (it is still one character)
  if (e.isComposing) return false; // IME composition in flight
  if (e.keyCode === 229) return false; // the legacy IME signal MDN keydown names
  if (e.repeat) return false; // a held key repeats natively once focus is in the box
  return true;
}

function _isBodyLike(el, doc) {
  if (!el) return true;
  if (doc && (el === doc.body || el === doc.documentElement)) return true;
  const tag = (el.tagName || '').toUpperCase();
  return tag === 'BODY' || tag === 'HTML';
}

// Does this press arm sidebar capture? List space, a header, a chip, a pin button — yes.
// A session row (or any part of one that is not a button/link/form control) — no: the press is a
// session interaction, and the row's activation leaves focus on <body>, which the scope test would otherwise
// accept as list space. A button/link/input inside the row is the row's own action, so it arms.
function pointerArmsSidebar(target, sidebar) {
  if (!sidebar || !target || typeof sidebar.contains !== 'function') return false;
  if (!sidebar.contains(target)) return false;
  const closest = typeof target.closest === 'function' ? (sel) => target.closest(sel) : null;
  // No closest() at all: not a row, so the press is list space.
  if (!closest) return true;
  return !(closest(TYPE_TO_SEARCH_ROW_SELECTOR) && !closest(TYPE_TO_SEARCH_ROW_CONTROL_SELECTOR));
}

// Is the owner working in the sidebar with no text field / terminal holding focus?
function sidebarOwnsTyping(opts) {
  const o = opts || {};
  if (o.surfaceIsSidebar !== true) return false;
  const active = o.active;
  const sidebar = o.sidebar;
  const inSidebar = !!(sidebar && active && typeof sidebar.contains === 'function' && sidebar.contains(active));
  if (!_isBodyLike(active, o.doc) && !inSidebar) return false;
  if (!active) return true;
  if (typeof o.isTerminal === 'function' && o.isTerminal(active)) return false;
  if (typeof o.isEditable === 'function' && o.isEditable(active)) return false;
  return true;
}

// Put `key` into the box, at the end, keeping whatever is already there; then run the
// existing search by dispatching the same `input` event the box's own handler listens for.
// Returns false when the guard refuses (missing / disconnected / disabled / not rendered).
function redirectKeyToSearch(input, key) {
  if (!input || !input.isConnected || input.disabled) return false;
  if (input.offsetParent === null) return false;
  input.focus({ preventScroll: true });
  const end = input.value.length;
  input.setRangeText(String(key), end, end, 'end');
  input.dispatchEvent(new Event('input', { bubbles: true }));
  return true;
}

function _isTerminalFocus(win) {
  if (win && typeof win.isTerminalFocusElement === 'function') return win.isTerminalFocusElement;
  return (el) => !!(el && typeof el.closest === 'function' && el.closest('.xterm'));
}

// The install() state is module-level: install() is idempotent per document, and the single uninstall
// it returns is the one that takes all three listeners away.
let _installed = null;

// Browser wiring. A second call for the same document is a no-op that returns the same uninstall.
function install(options) {
  const o = options || {};
  const win = o.win || (typeof window !== 'undefined' ? window : null);
  const doc = o.doc || (typeof document !== 'undefined' ? document : null);
  if (!win || !doc || typeof doc.addEventListener !== 'function') return () => {};
  if (_installed && _installed.win === win && _installed.doc === doc) return _installed.uninstall;

  const sidebarId = o.sidebarId || TYPE_TO_SEARCH_SIDEBAR_ID;
  const inputId = o.inputId || TYPE_TO_SEARCH_INPUT_ID;
  const isTerminal = _isTerminalFocus(win);
  // The sidebar is the working surface. Both are looked up per event — the sidebar re-renders
  // and the box can be replaced, so a captured reference would go stale.
  let surfaceIsSidebar = false;

  // A press. A row press does NOT arm capture (pointerArmsSidebar).
  function markSurfaceFromPointer(e) {
    surfaceIsSidebar = pointerArmsSidebar(e && e.target, doc.getElementById(sidebarId));
  }

  // Keyboard users tabbing into a sidebar control — plain containment.
  function markSurfaceFromFocus(e) {
    const sidebar = doc.getElementById(sidebarId);
    surfaceIsSidebar = !!(sidebar && e && e.target && sidebar.contains(e.target));
  }

  function onKeydown(e) {
    // Never take a key another handler already claimed.
    if (!e || e.defaultPrevented || !isTypeToSearchKey(e)) return;
    if (!sidebarOwnsTyping({
      active: doc.activeElement,
      sidebar: doc.getElementById(sidebarId),
      surfaceIsSidebar,
      doc,
      isEditable: win.isUserEditableFocusElement,
      isTerminal,
    })) return;
    if (!redirectKeyToSearch(doc.getElementById(inputId), e.key)) return;
    // Window capture runs before every document listener; stopPropagation (never
    // stopImmediatePropagation) keeps this key away from the document-level letter shortcuts.
    e.preventDefault();
    e.stopPropagation();
  }

  doc.addEventListener('pointerdown', markSurfaceFromPointer, true);
  doc.addEventListener('focusin', markSurfaceFromFocus, true);
  win.addEventListener('keydown', onKeydown, true);

  function uninstall() {
    doc.removeEventListener('pointerdown', markSurfaceFromPointer, true);
    doc.removeEventListener('focusin', markSurfaceFromFocus, true);
    win.removeEventListener('keydown', onKeydown, true);
    if (!_installed || _installed.uninstall === uninstall) _installed = null;
  }

  _installed = { win, doc, uninstall };
  return uninstall;
}

const CTMSessionTypeToSearch = {
  isTypeToSearchKey,
  pointerArmsSidebar,
  sidebarOwnsTyping,
  redirectKeyToSearch,
  install,
};

if (typeof module !== 'undefined' && module.exports) {
  module.exports = CTMSessionTypeToSearch;
}

if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  window.CTMSessionTypeToSearch = CTMSessionTypeToSearch;
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => { install(); }, { once: true });
  } else {
    install();
  }
}
})();
