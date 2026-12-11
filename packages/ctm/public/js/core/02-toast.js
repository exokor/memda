//@provides: TOAST_ICONS, _toastLastShownByKey, toast, _dismissToastElement, clearToastByKey, clearSessionToasts, setDegradedIndicator, clearDegradedIndicator, showApprovalToast
//@needs: escHtml, registerNotificationLayer, syncNotificationLayer
// Extracted from index.html's inline script.
// toast() and its full closure — the module-level TOAST_ICONS map and the
// _toastLastShownByKey rate-limit registry — plus the degraded-indicator pair
// (setDegradedIndicator/clearDegradedIndicator) and the showApprovalToast
// backward-compat alias that were textually grouped with toast() in the
// original "Toast Notification System" section and are covered together by
// tests/toast-escalation.test.js's source extraction. escHtml is provided by
// public/js/core/01-util.js, which loads before this file.

// --- Toast Notification System ---
const TOAST_ICONS = {
  success: '<svg width="14" height="14" viewBox="0 0 16 16" fill="none"><path d="M3 8.5L6.5 12L13 4" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  error: '<svg width="14" height="14" viewBox="0 0 16 16" fill="none"><path d="M4 4L12 12M12 4L4 12" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>',
  warning: '<svg width="14" height="14" viewBox="0 0 16 16" fill="none"><path d="M8 3V9M8 12V12.5" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>',
  info: '<svg width="14" height="14" viewBox="0 0 16 16" fill="none"><path d="M8 5V5.5M8 8V12" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>',
};
const _toastLastShownByKey = new Map();
// One pending show-frame for the whole toast surface. A toast's
// element is created per call, so the slot lives on a module object and the frame drains the
// elements appended since it was requested; each keeps the per-toast animation it had before.
const _toastFrameSlots = {};
const _toastPendingShow = [];

// Notification-tier order (public/js/core/top-layer-order.js): the toast stack is a notification host,
// so when it is painted it must draw ABOVE the open owner-ask panel (which also lives in the top
// layer). Register it once per show and sync whenever its content changes — an empty stack is never
// left as an open popover. A no-op in a realm that did not load that module: the stack then keeps its
// own z-index (10000), exactly as before this hook existed. Never throws.
function _syncToastTopLayer(container) {
  if (!container) return;
  try {
    if (typeof registerNotificationLayer === 'function') {
      registerNotificationLayer(container, () => container.children.length > 0);
    }
    if (typeof syncNotificationLayer === 'function') syncNotificationLayer(container);
  } catch {
    /* expected: layering is cosmetic — a container that refuses the popover attribute must not break a toast */
  }
}

function toast(message, opts = {}) {
  if (!opts || typeof opts !== 'object') opts = { type: String(opts || 'info') };
  const type = opts.type || 'info'; // success, error, warning, info
  const title = opts.title || '';
  // `opts.actions` renders real buttons in the
  // toast, so the owner can act without leaving the page. A toast with actions stays until it is acted on
  // (or closed): a button the owner is still reaching for must not slide away from under them. An
  // explicit `duration` still wins, so a caller that wants both can have both.
  const actions = Array.isArray(opts.actions)
    ? opts.actions.filter((action) => action && typeof action.run === 'function')
    : [];
  const duration = actions.length > 0 && opts.duration === undefined
    ? 0
    : (opts.duration || (type === 'error' ? 6000 : 3500));
  const container = document.getElementById('toast-container');
  if (!container) return;
  const key = opts.key ? String(opts.key) : '';
  const defaultRateLimitMs = key && (type === 'error' || type === 'warning') ? 30000 : 0;
  const rateLimitMs = opts.rateLimitMs === undefined
    ? defaultRateLimitMs
    : Math.max(0, Number(opts.rateLimitMs) || 0);
  const now = Date.now();
  const previous = key ? _toastLastShownByKey.get(key) : null;
  // The fold (\u00d7N on one node) only holds while that node is still on screen. A dismissed or
  // expired toast clears its retained reference in dismiss() below and detaches 400 ms later, so a
  // repeat inside the window would otherwise have nothing to fold into. Drop the stale record and
  // fall through to render a fresh toast: the rate limit throttles repeats onto a live node, it
  // never silences the notification.
  const previousLive = Boolean(previous) && Boolean(previous.el) && previous.el.isConnected !== false;
  if (previous && !previousLive) _toastLastShownByKey.delete(key);
  if (previousLive && rateLimitMs > 0 && now - previous.at < rateLimitMs) {
    previous.count = Number.isFinite(Number(opts.count))
      ? Math.max(1, Number(opts.count))
      : previous.count + 1;
    const previousMessage = previous.el.querySelector('.toast-msg');
    if (previousMessage) previousMessage.textContent = String(message);
    const previousTitle = previous.el.querySelector('.toast-title');
    if (previousTitle && title) previousTitle.textContent = String(title);
    let countBadge = previous.el.querySelector('.toast-count');
    if (!countBadge) {
      countBadge = document.createElement('span');
      countBadge.className = 'toast-count';
      const body = previous.el.querySelector('.toast-body');
      if (body) body.appendChild(countBadge);
    }
    if (countBadge) {
      countBadge.textContent = '\u00d7' + previous.count;
      countBadge.hidden = previous.count < 2;
    }
    previous.el.dataset.toastCount = String(previous.count);
    return previous.el;
  }
  if (key && opts.replace !== false) clearToastByKey(key);

  const el = document.createElement('div');
  el.className = 'toast';
  el.style.position = 'relative';
  if (key) el.dataset.toastKey = key;
  if (opts.kind) el.dataset.toastKind = String(opts.kind);
  if (opts.sessionId) el.dataset.toastSessionId = String(opts.sessionId);
  el.innerHTML = `
    <div class="toast-icon ${type}">${TOAST_ICONS[type]}</div>
    <div class="toast-body">
      ${title ? `<div class="toast-title">${escHtml(title)}</div>` : ''}
      <div class="toast-msg">${escHtml(message)}</div>
    </div>
    <button class="toast-close" type="button" aria-label="Dismiss notification" title="Dismiss notification">&times;</button>
    <div class="toast-progress ${type}" style="width:100%"></div>
  `;
  container.appendChild(el);
  _syncToastTopLayer(container); // a new toast puts the stack in the top layer, above the ask panel
  let removed = false;
  let dismissTimer = null;
  const dismiss = () => {
    if (removed) return;
    removed = true;
    if (dismissTimer) clearTimeout(dismissTimer);
    el.classList.remove('show');
    el.classList.add('hide');
    // This toast's DOM node is on its way out — drop the retained reference
    // from _toastLastShownByKey now rather than waiting on the map's own next write, so
    // a rate-limited key does not pin a dismissed node for the rest of the tab's life.
    // The rate-limit read site above drops a record whose el is gone (null or detached)
    // and renders a fresh toast, so this null re-arms the notification instead of
    // silencing it for the rest of the window.
    if (key) {
      const rec = _toastLastShownByKey.get(key);
      if (rec && rec.el === el) rec.el = null;
    }
    // The last toast leaving must also leave the top layer, so an empty stack never keeps an open
    // popover (and its ::backdrop) between the page and the pointer.
    setTimeout(() => { el.remove(); _syncToastTopLayer(container); }, 400);
  };
  el._ctmDismissToast = dismiss;
  const close = el.querySelector('.toast-close');
  if (close) close.addEventListener('click', dismiss);
  if (actions.length === 0 && typeof opts.onClick === 'function') {
    el.classList.add('interactive');
    el.addEventListener('click', (event) => {
      if (event.target && event.target.closest && event.target.closest('.toast-close')) return;
      opts.onClick(event);
      dismiss();
    });
  }
  if (actions.length > 0) {
    // A toast with buttons must take the pointer back from `.toast { pointer-events: none }`
    // (public/css/app.css) — and it is NOT "click anywhere": the buttons are the whole interaction.
    el.style.pointerEvents = 'auto';
    const actionsRow = document.createElement('div');
    actionsRow.className = 'toast-actions';
    for (const action of actions) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'toast-action';
      if (action.primary) button.classList.add('primary');
      button.textContent = String(action.label === null || action.label === undefined ? '' : action.label);
      button.addEventListener('click', (event) => {
        if (event && typeof event.stopPropagation === 'function') event.stopPropagation();
        let outcome = null;
        try { outcome = action.run(event); } catch (error) {
          // HANDLE: a throwing action is a spent action — keep the toast so the owner can try again.
          outcome = null;
          if (typeof console !== 'undefined' && typeof console.warn === 'function') {
            console.warn('[toast] action failed:', (error && error.message) || 'unknown');
          }
        }
        // Dismiss ONLY on a truthy outcome (a promise resolving truthy counts). A falsy/null answer keeps
        // the toast up so the caller can try again: a follow-up that still owes a step answers false and
        // holds the toast until that step is done.
        Promise.resolve(outcome).then((keep) => { if (keep) dismiss(); });
      });
      actionsRow.appendChild(button);
    }
    const actionsBody = el.querySelector('.toast-body');
    if (actionsBody) actionsBody.appendChild(actionsRow);
    else el.appendChild(actionsRow);
  }
  _toastPendingShow.push({ el, duration });
  requestOwnerFrame(_toastFrameSlots, 'showRaf', function showPendingToasts() {
    const pending = _toastPendingShow.splice(0, _toastPendingShow.length);
    for (const pendingToast of pending) {
      pendingToast.el.classList.add('show');
      const bar = pendingToast.el.querySelector('.toast-progress');
      if (!bar) continue;
      // A toast with no dismissal time has no progress to show: leave the bar out rather than animating
      // it to empty the instant it appears.
      if (!(pendingToast.duration > 0)) { bar.style.display = 'none'; continue; }
      bar.style.transitionDuration = pendingToast.duration + 'ms';
      requestAnimationFrame(() => { bar.style.width = '0%'; });
    }
  });
  if (duration > 0) dismissTimer = setTimeout(dismiss, duration);
  if (key) {
    const count = Math.max(1, Number(opts.count) || 1);
    el.dataset.toastCount = String(count);
    _toastLastShownByKey.set(key, { at: now, el, count });
  }
  return el;
}

function _dismissToastElement(el) {
  if (!el) return;
  if (typeof el._ctmDismissToast === 'function') el._ctmDismissToast();
  else el.remove();
}

function clearToastByKey(key) {
  if (!key) return;
  _toastLastShownByKey.delete(String(key));
  const container = document.getElementById('toast-container');
  if (!container) return;
  Array.from(container.querySelectorAll('.toast[data-toast-key]')).forEach((el) => {
    if (el.dataset.toastKey === String(key)) _dismissToastElement(el);
  });
}

function clearSessionToasts(sessionId, kind) {
  if (!sessionId) return;
  const container = document.getElementById('toast-container');
  if (!container) return;
  Array.from(container.querySelectorAll('.toast[data-toast-session-id]')).forEach((el) => {
    if (el.dataset.toastSessionId !== String(sessionId)) return;
    if (kind && el.dataset.toastKind !== String(kind)) return;
    _dismissToastElement(el);
  });
}

function setDegradedIndicator(domain, { label, detail, count, recoveryHint } = {}) {
  const host = domain === 'queue-draft' ? document.getElementById('qp-degraded') : null;
  if (!host) return null;
  host.replaceChildren();
  const title = document.createElement('strong');
  title.textContent = String(label || 'Degraded');
  const description = document.createElement('span');
  const suffix = Number(count) > 1 ? ` \u00d7${Number(count)}` : '';
  const recovery = recoveryHint ? ` ${String(recoveryHint)}` : '';
  description.textContent = `${String(detail || '')}${suffix}${recovery}`.trim();
  host.append(title, description);
  host.dataset.degradedDomain = String(domain);
  host.style.display = 'flex';
  host.setAttribute('role', 'status');
  host.setAttribute('aria-live', 'polite');
  return host;
}

function clearDegradedIndicator(domain) {
  const host = domain === 'queue-draft' ? document.getElementById('qp-degraded') : null;
  if (!host) return;
  host.replaceChildren();
  host.style.display = 'none';
  delete host.dataset.degradedDomain;
}

// Backward-compat alias
function showApprovalToast(text, color, duration, opts = {}) {
  const type = color?.includes('green') ? 'success' : color?.includes('yellow') ? 'warning' : color?.includes('red') ? 'error' : 'info';
  return toast(text, Object.assign({ type, duration }, opts));
}
