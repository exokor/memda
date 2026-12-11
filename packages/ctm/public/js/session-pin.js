(function () {
'use strict';
/* Provider-icon pin controller. The owner lifecycle flag is the only persisted pin state. */
function createSessionPinController(deps) {
  const d = deps || {};
  const noop = () => {};
  const getState = d.getState;
  const request = d.request;
  const render = d.render || noop;
  const requestList = d.requestList || noop;
  const captureFocus = d.captureFocus || noop;
  const restoreFocus = d.restoreFocus || noop;
  const announce = d.announce || noop;
  const reportError = d.reportError || noop;
  const pinnedOf = d.getPinned || (session => !!(session.meta?.lifecyclePinned ?? session.meta?.lifecycle_pinned));
  const isWorkerRow = (session) => {
    const meta = (session && session.meta) || {};
    return meta.agentRole === 'worker' || meta.agent_role === 'worker';
  };
  const sessionIn = (world, id) => {
    const sessions = world && world.sessions;
    if (!sessions) return null;
    if (typeof sessions.get === 'function') return sessions.get(id) || null;
    return Object.prototype.hasOwnProperty.call(sessions, id) ? sessions[id] : null;
  };
  const labelOf = (session, id) => {
    const name = session.meta?.title || session.meta?.label || session.name || '';
    return name || String(id);
  };
  const pending = new Set();

  function isPending(id) {
    return pending.has(id);
  }

  async function toggle(id, event) {
    if (event && typeof event.stopPropagation === 'function') {
      event.stopPropagation();
    }
    if (id == null) return false;
    if (pending.has(id)) return false;

    const world = getState();
    const session = world ? sessionIn(world, id) : null;
    if (!session || isWorkerRow(session)) return false;

    const desired = !pinnedOf(session);
    pending.add(id);
    let focusToken;
    let succeeded = false;
    try {
      focusToken = captureFocus();
      render();

      let response = null;
      try {
        response = await request(id, desired);
      } catch (err) {
        response = null;
      }

      const acked = !!response && response.ok === true && !!response.data
        && response.data.ok === true && response.data.sessionId === id && response.data.pinned === desired;
      const isCurrent = () => {
        const now = getState();
        return !!now && now === world && sessionIn(now, id) === session;
      };

      let failure = null;
      if (acked) {
        if (isCurrent()) {
          const meta = session.meta || (session.meta = {});
          meta.lifecyclePinned = desired;
          meta.lifecycle_pinned = desired;
          succeeded = true;
        }
      } else {
        const status = response && typeof response.status === 'number' ? response.status : 0;
        if (status === 401 || status === 403) {
          failure = 'Permission needed. Complete authentication and try again.';
        } else if (desired) {
          failure = 'Could not pin this session to the top. Try again.';
        } else {
          failure = 'Could not unpin this session. Try again.';
        }
      }

      if (succeeded) {
        announce(desired
          ? 'Pinned ' + labelOf(session, id) + ' to top'
          : 'Unpinned ' + labelOf(session, id) + ' from top');
        requestList();
      } else {
        if (failure && isCurrent()) reportError(failure);
        requestList();
      }
      return succeeded;
    } finally {
      pending.delete(id);
      render();
      restoreFocus(focusToken, { successful: succeeded });
    }

  }

  return { toggle: toggle, isPending: isPending };
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { createSessionPinController: createSessionPinController };
}

/* Browser adapter: publishes window.CTMActiveSessionPin. No-op outside a DOM. */
if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  (function () {
    const root = window;
    const PIN_SELECTOR = '[data-session-pin]';
    const stateOf = () => root._ctmState || null;
    const readPinned = (session) => {
      const meta = (session && session.meta) || {};
      return !!(meta.lifecyclePinned ?? meta.lifecycle_pinned);
    };
    const call = (fn, arg) => {
      if (typeof fn !== 'function') return undefined;
      return fn.call(root, arg);
    };

    function announcementRegion() {
      let node = document.querySelector('.session-pin-announcement');
      if (!node) {
        node = document.createElement('div');
        node.className = 'session-pin-announcement';
        node.setAttribute('role', 'status');
        node.setAttribute('aria-live', 'polite');
        (document.body || document.documentElement).appendChild(node);
      }
      return node;
    }

    function announce(message) {
      if (!message) return;
      const region = announcementRegion();
      if (!region) return;
      region.textContent = '';
      region.textContent = String(message);
    }

    function reportError(message) {
      if (!message) return;
      announce(message);
      if (typeof root.showToast === 'function') root.showToast(String(message));
    }

    function request(id, pinned) {
      const state = stateOf() || {};
      const headers = { 'Content-Type': 'application/json' };
      if (state.token) headers.Authorization = 'Bearer ' + state.token;
      const url = '/api/sessions/' + encodeURIComponent(id) + '/pin';
      return fetch(url, {
        method: 'POST',
        credentials: 'same-origin',
        headers: headers,
        body: JSON.stringify({ pinned: !!pinned }),
      }).then(
        (response) => response.json().catch(() => {
          /* expected: malformed or empty JSON is an unconfirmed save, rejected by the controller. */
          return null;
        }).then((data) => ({
          ok: !!(response && response.ok),
          status: response ? response.status : 0,
          data: data,
        })),
        () => ({ ok: false, status: 0, data: null })
      );
    }

    const pinIdOf = (node) => (node && typeof node.getAttribute === 'function'
      ? node.getAttribute('data-session-pin')
      : null);
    const isPinButton = (node) => pinIdOf(node) != null;
    const pinListRoot = () => document.getElementById('session-list') || document;
    const findPinButton = (id) => {
      const nodes = pinListRoot().querySelectorAll(PIN_SELECTOR);
      for (let i = 0; i < nodes.length; i += 1) {
        if (nodes[i].getAttribute('data-session-pin') === id) return nodes[i];
      }
      return null;
    };

    function captureFocus() {
      const active = document.activeElement;
      if (!isPinButton(active)) return null;
      return { id: pinIdOf(active), element: active };
    }

    function restoreFocus(token, options) {
      if (!token || token.id == null) return;
      const opts = options || {};
      const active = document.activeElement;
      const sortFallback = document.getElementById('active-sort');
      if (sortFallback && active === sortFallback) return;
      const activePin = isPinButton(active) ? pinIdOf(active) : null;
      if (activePin != null && activePin !== token.id) return;
      const bodyFocused = !active || active === document.body || active === document.documentElement;
      if (!bodyFocused && activePin !== token.id) return;
      const replacement = findPinButton(token.id);
      if (!replacement) {
        if (!bodyFocused || !token.element || token.element.isConnected !== false) return;
        if (sortFallback && typeof sortFallback.focus === 'function') {
          sortFallback.focus({ preventScroll: true });
        }
        return;
      }
      if (active !== replacement) {
        replacement.focus({ preventScroll: true });
      }
      if (opts.successful === true && pinIdOf(document.activeElement) === token.id) {
        replacement.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      }
    }

    const controller = createSessionPinController({
      getState: stateOf,
      getPinned: readPinned,
      request: request,
      render: () => call(root.renderSessionList, true),
      requestList: () => call(root.send, { type: 'list' }),
      captureFocus: captureFocus,
      restoreFocus: restoreFocus,
      announce: announce,
      reportError: reportError,
    });

    root.CTMActiveSessionPin = {
      toggle: controller.toggle,
      isPending: controller.isPending,
      captureFocus: captureFocus,
      restoreFocus: restoreFocus,
      announce: announce,
      reportError: reportError,
    };
  })();
}
})();
