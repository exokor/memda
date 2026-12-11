//@provides: registerNotificationLayer, syncNotificationLayer, raiseNotificationLayers
// NO @needs line: this module declares only its own three functions (an EMPTY `//@needs:` line is not
// recognised by bin/client-globals-lint.js — its `\s*` swallows the newline and the next line becomes a
// bogus name; see public/js/core/owner-asks-inbox-style.js).
// Top-layer order for the notification tier: the owner-ask popover must draw UNDER the
// notification toasts and the screenshot screens.
//
// WHY this module exists: the owner-ask panel (`public/js/core/owner-asks-inbox.js`) is a
// `popover="manual"` and therefore lives in the browser TOP LAYER — above every z-index. The toast
// stack (`#toast-container`, z-index 10000) and the screenshot screens (`#ctm-screenshot-waiting-host`
// 100050, `#screenshot-editor` 100001) are ordinary positioned hosts, so the open panel covers them.
// Dropping the panel out of the top layer is not an option: ordinary modals sit at z 9999/10000, so
// the panel would then fall under them. The panel and the notification hosts all share the top layer
// instead, ordered by WHEN they were shown ("last shown is on top").
//
// Each notification host registers itself here once (`registerNotificationLayer`) with a predicate
// that says whether it should currently be visible. Two things keep the order right:
//   * a host calls `syncNotificationLayer(el)` the moment it becomes visible or empty — a toast is
//     appended/removed, a screenshot card appears/leaves, the editor turns `.active` on/off;
//   * the ask panel calls `raiseNotificationLayers()` right after its own `showPopover()`, so every
//     notification host that is already visible is hidden-then-shown again and lands above it.
//
// `popover="manual"` is set on each host only when the Popover API exists. Without it this module is
// a harmless no-op and the hosts keep today's z-index order (inbox fallback z 4100 < toasts 10000 <
// screenshot screens 100001+), so a browser without the API looks exactly as it did before.
//
// The UA `[popover]` stylesheet (`inset:0;margin:auto;border;padding;background;color;overflow;`
// `width/height:fit-content`) is neutralized per host in `public/css/app.css`, next to each host's own
// rule, so a host looks and sits exactly where it did outside the top layer. A manual popover also
// paints a `::backdrop`; each host's rule hides it (these hosts are non-modal — a toast must never
// swallow a page click).
//
// Dual browser/node (owner-asks-inbox-style.js pattern): plain globals in the browser plus
// `module.exports` for the tests. No DOM access and no timers at module scope.

const _topLayerHosts = []; // { el, isVisible }

/** One registered host's record, or null. */
function _topLayerHostEntry(el) {
  for (const entry of _topLayerHosts) if (entry.el === el) return entry;
  return null;
}

/** The Popover API on this element: showPopover/hidePopover are both callable. */
function _topLayerHasPopoverApi(el) {
  return Boolean(el) && typeof el.showPopover === 'function' && typeof el.hidePopover === 'function';
}

/** Is `el` an OPEN popover right now? `matches` is the only reliable probe (there is no `showPopover`
 *  getter); a host that cannot be matched reads as closed. */
function _topLayerIsOpen(el) {
  try {
    return typeof el.matches === 'function' && el.matches(':popover-open') === true;
  } catch {
    // HANDLE: a host whose matches() throws is treated as closed; showPopover below is guarded anyway.
    return false;
  }
}

/** The registered predicate's verdict, false on a throwing predicate. */
function _topLayerShouldShow(entry) {
  try {
    return entry.isVisible() === true;
  } catch {
    // HANDLE: a throwing visibility rule hides the host rather than pinning it open.
    return false;
  }
}

/**
 * Mark `el` as a notification-tier host. When the Popover API exists, `el` gets `popover="manual"` so
 * it can join the top layer. `isVisible()` says whether the host should currently be shown (default:
 * "not `hidden`"). Idempotent per element — a second call only refreshes the predicate. Returns the
 * host's record, or null for a non-element. Never throws.
 */
function registerNotificationLayer(el, isVisible) {
  if (!el || typeof el !== 'object') return null;
  const predicate = typeof isVisible === 'function' ? isVisible : () => el.hidden !== true;
  const existing = _topLayerHostEntry(el);
  if (existing) {
    existing.isVisible = predicate;
    return existing;
  }
  const entry = { el: el, isVisible: predicate };
  _topLayerHosts.push(entry);
  if (_topLayerHasPopoverApi(el)) {
    try {
      el.popover = 'manual';
      if (typeof el.setAttribute === 'function') el.setAttribute('popover', 'manual');
    } catch {
      /* expected: a host that refuses the attribute keeps its z-index fallback; showPopover would throw too */
    }
  }
  return entry;
}

/**
 * Show `el` as a popover on top of every top-layer element shown before it, or hide it when its own
 * visibility rule says so. An already-open popover is hidden-then-shown so it moves back to the top.
 * A no-op for an unregistered element or a realm without the Popover API. Never throws.
 */
function syncNotificationLayer(el) {
  const entry = _topLayerHostEntry(el);
  if (!entry || !_topLayerHasPopoverApi(el)) return false;
  try {
    if (_topLayerShouldShow(entry)) {
      if (_topLayerIsOpen(el)) el.hidePopover(); // hide-then-show moves an open popover back to the top
      el.showPopover();
      return true;
    }
    if (_topLayerIsOpen(el)) el.hidePopover(); // a hidden host is never left open (no backdrop, no clicks)
    return false;
  } catch {
    // HANDLE: a host the browser refuses to pop (detached, already showing, no attribute) keeps whatever
    // placement it has; layering is cosmetic and must never break the toast/screenshot path.
    return false;
  }
}

/**
 * Re-show every registered host that should currently be visible, so each lands above any top-layer
 * element (the ask panel) shown before this call. Called by the ask panel right after its own
 * `showPopover()`. Never throws.
 */
function raiseNotificationLayers() {
  for (const entry of _topLayerHosts.slice()) {
    try {
      syncNotificationLayer(entry.el);
    } catch {
      /* expected: syncNotificationLayer already swallows; this guard is belt-and-braces for a hostile host */
    }
  }
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { registerNotificationLayer, syncNotificationLayer, raiseNotificationLayers };
}
