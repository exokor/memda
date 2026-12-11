'use strict';

(function exposeRootPromptHistoryLifetime(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.RootPromptHistoryLifetime = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function createApi() {
  const windowClients = new WeakMap();
  const leaseOwners = new WeakMap();
  const sessionOwners = new WeakMap();

  function create(options = {}) {
    const access = options.access;
    const sessions = options.sessions;
    const getToken = options.getToken;
    const rawFetch = options.fetch;
    const getFetch = options.getFetch;
    const AbortControllerImpl = options.AbortController;
    const doc = options.document;
    const setTimer = options.setTimeout || setTimeout;
    const clearTimer = options.clearTimeout || clearTimeout;
    const cancelRaf = options.cancelAnimationFrame || globalThis.cancelAnimationFrame;
    const requestRaf = options.requestAnimationFrame || globalThis.requestAnimationFrame;

    function capture(id, session) {
      if (!access || typeof access.capture !== 'function' ||
          typeof access.isCurrent !== 'function' || typeof access.verifyCurrent !== 'function' ||
          !sessions || typeof sessions.get !== 'function' || typeof getToken !== 'function' ||
          (typeof getFetch !== 'function' && typeof rawFetch !== 'function') || typeof AbortControllerImpl !== 'function') return null;
      const lease = access.capture();
      if (!lease || !access.isCurrent(lease) || sessions.get(id) !== session) return null;
      let token;
      try { token = getToken(); } catch { return null; }
      if (typeof token !== 'string') return null;
      let fetch;
      try { fetch = typeof getFetch === 'function' ? getFetch() : rawFetch; } catch { return null; }
      if (typeof fetch !== 'function') return null;
      const controller = new AbortControllerImpl();
      const owner = ownerFor(lease);
      let group = owner.sessions.get(id);
      if (group && group.session !== session) retireGroup(group);
      group = owner.sessions.get(id);
      if (!group) {
        group = { id, session, owner, contexts: new Set() };
        owner.sessions.set(id, group);
        sessionOwners.set(session, group);
      }
      const context = { id, session, lease, token, fetch, controller, retired: false, owner, group, cleanups: new Set() };
      const retire = () => {
        if (context.retired) return;
        context.retired = true;
        try { controller.abort(); } catch (error) { options.onAbortError?.(error); }
        for (const cleanup of [...context.cleanups]) {
          if (cleanup === retire) continue;
          owner.cleanups.delete(cleanup);
          try { cleanup(); } catch (error) { options.onDisposeError?.(error); }
        }
        context.cleanups.clear();
        owner.cleanups.delete(retire);
        group.contexts.delete(context);
        if (!group.contexts.size) {
          if (owner.sessions.get(id) === group) owner.sessions.delete(id);
          sessionOwners.delete(session);
        }
      };
      context.retire = retire;
      if (!own(context, retire)) { retire(); return null; }
      group.contexts.add(context);
      return context;
    }

    function bindSession(id, session, provided) {
      const owned = !provided;
      const context = provided || capture(id, session);
      if (!session || !context || context.session !== session || !isCurrent(context)) {
        if (owned) release(context);
        return null;
      }
      return { context, owned };
    }

    function ownerFor(lease) {
      let owner = leaseOwners.get(lease);
      if (owner) return owner;
      owner = { cleanups: new Set(), sessions: new Map(), registered: false };
      leaseOwners.set(lease, owner);
      return owner;
    }

    async function verify(context) {
      if (!context || context.retired || sessions?.get?.(context.id) !== context.session ||
          !access?.isCurrent?.(context.lease)) return false;
      let verified = false;
      try { verified = await access.verifyCurrent(context.lease); } catch { return false; }
      return !!verified && !context.retired && sessions?.get?.(context.id) === context.session &&
        access.isCurrent(context.lease);
    }

    function isCurrent(context) {
      return !!context && !context.retired && sessions?.get?.(context.id) === context.session &&
        !!access?.isCurrent?.(context.lease);
    }

    function dispatchAdapter(id, session, callback) {
      const lease = access?.capture?.();
      if (!lease || !access.isCurrent(lease) || sessions?.get?.(id) !== session) return false;
      callback?.();
      return true;
    }

    function own(context, dispose) {
      if (!isCurrent(context) || typeof dispose !== 'function') return false;
      const owner = context.owner || ownerFor(context.lease);
      if (!owner.registered) {
        try {
          if (access.registerDisposer(context.lease, () => {
            for (const cleanup of owner.cleanups) {
              try { cleanup(); } catch (error) { options.onDisposeError?.(error); }
            }
            owner.cleanups.clear();
          }) === false) return false;
          owner.registered = true;
        } catch { return false; }
      }
      context.owner = owner;
      context.cleanups.add(dispose);
      owner.cleanups.add(dispose);
      return true;
    }

    function release(context) {
      if (!context || context.retired) return false;
      for (const cleanup of [...context.cleanups]) {
        context.owner?.cleanups.delete(cleanup);
        try { cleanup(); } catch (error) { options.onDisposeError?.(error); }
      }
      context.cleanups.clear();
      return true;
    }

    function use(context, owned, callback) {
      if (!owned) return callback();
      let result;
      try { result = callback(); } catch (error) { release(context); throw error; }
      return Promise.resolve(result).finally(() => release(context));
    }

    function retireGroup(group) {
      if (!group) return false;
      for (const context of [...group.contexts]) context.retire?.();
      group.contexts.clear();
      if (group.owner.sessions.get(group.id) === group) group.owner.sessions.delete(group.id);
      sessionOwners.delete(group.session);
      return true;
    }

    function retireSession(id, session) {
      const group = session && sessionOwners.get(session);
      if (!group || group.id !== id || group.session !== session) return false;
      return retireGroup(group);
    }

    async function requestJSON(context, url, init) {
      if (!await verify(context)) return null;
      const request = Object.assign({}, init || {}, { signal: context.controller.signal });
      let response;
      try { response = await context.fetch(url, request); } catch (error) {
        if (!await verify(context)) return null;
        throw error;
      }
      if (context.controller.signal.aborted || !isCurrent(context)) return null;
      let body;
      try { body = await response.json(); } catch (error) {
        if (!await verify(context)) return null;
        throw error;
      }
      if (!await verify(context)) return null;
      return { response, body };
    }

    async function refreshTail(context, options) {
      const { lookup, URLSearchParams, publish } = options;
      const checkedAt = Date.now();
      try {
        const params = new URLSearchParams({ id: lookup.apiLookupId, project: lookup.apiProjectEntry || '', token: context.token,
          offset: '0', limit: String(options.limit) });
        if (options.noCache) params.set('nocache', '1');
        const result = await requestJSON(context, `/api/session/messages?${params.toString()}`);
        if (!result) return false;
        const { response, body } = result;
        const messages = Array.isArray(body) ? body : (Array.isArray(body?.messages) ? body.messages : null);
        if (!response.ok || body?.error || !messages || !isCurrent(context)) return false;
        return publish(messages, checkedAt, body);
      } catch (error) {
        if (!isCurrent(context)) return false;
        options.warn?.(error);
        return false;
      }
    }

    async function fetchPromptVersion(context, getLookup) {
      const lookup = getLookup();
      if (!lookup) return null;
      const params = new URLSearchParams({ id: lookup.apiLookupId, project: lookup.apiProjectEntry || '', token: context.token });
      const result = await requestJSON(context, `/api/session/prompt-version?${params.toString()}`);
      if (!result) return null;
      if (!result.response.ok || result.body.error) throw new Error(result.body.error || `prompt version failed (${result.response.status})`);
      return result.body;
    }

    function requestPrompts(context, id, project, noCache) {
      const params = new URLSearchParams({ id, project: project || '', token: context.token });
      if (noCache) params.set('refresh', '1');
      return requestJSON(context, `/api/session/prompts?${params.toString()}`);
    }

    async function after(context, pending, publish) {
      await pending;
      if (!isCurrent(context)) return false;
      return publish();
    }

    function runView(view) {
      return !!view && !view.disposed && isCurrent(view.context) &&
        sessions.get(view.context.id) === view.session;
    }

    function queueViewFrame(view, callback) {
      if (!view || view.disposed || typeof requestRaf !== 'function') return false;
      const raf = requestRaf(() => {
        view.rafs.delete(raf);
        if (runView(view)) callback();
      });
      view.rafs.add(raf);
      return true;
    }

    function scheduleRetry(context, session, options = {}) {
      if (!context || !session || session._promptNavEmptyRetryTimer) return false;
      const schedule = options.setTimeout || setTimer;
      const clearTimerForRetry = options.clearTimeout || clearTimer;
      let finished = false;
      let timer = null;
      const clearRetry = () => {
        if (finished) return;
        finished = true;
        clearTimerForRetry(timer);
        if (session._promptNavEmptyRetryTimer === timer) session._promptNavEmptyRetryTimer = null;
        release(context);
      };
      try {
        timer = schedule(async () => {
          if (session._promptNavEmptyRetryTimer === timer) session._promptNavEmptyRetryTimer = null;
          try { if (await verify(context)) await options.run?.(context); }
          finally { clearRetry(); }
        }, options.delayMs || 2500);
      } catch (error) {
        release(context);
        throw error;
      }
      session._promptNavEmptyRetryTimer = timer;
      if (!own(context, clearRetry)) { clearRetry(); return false; }
      verify(context).then(current => { if (!current) clearRetry(); });
      return true;
    }

    function scheduleSessionRetry(id, session, delayMs, run) {
      if (!session || session._promptNavEmptyRetryTimer) return false;
      const context = capture(id, session);
      if (!context) return false;
      return scheduleRetry(context, session, { delayMs, run });
    }

    function createView(context, list, nav) {
      const view = { context, session: context.session, nav, list, timers: new Set(), rafs: new Set(), listeners: [], disposed: false };
      view.dispose = () => {
        view.disposed = true;
        for (const timer of view.timers) clearTimer(timer);
        for (const raf of view.rafs) cancelRaf?.(raf);
        for (const [type, listener] of view.listeners) doc?.removeEventListener(type, listener);
        view.timers.clear(); view.rafs.clear(); view.listeners.length = 0;
        if (list._promptNavView === view) list._promptNavView = null;
        if (list.isConnected) list.remove();
      };
      list._promptNavView = view;
      list.addEventListener('wheel', event => event.stopPropagation(), { passive: false });
      return view;
    }

    async function openDropdown(id, session) {
      const context = capture(id, session);
      if (!context) return null;
      const nav = session.container?.querySelector?.('.prompt-nav');
      if (!nav) { release(context); return null; }
      const existing = nav.querySelector('.prompt-nav-list');
      if (existing) {
        const previousView = existing._promptNavView;
        previousView?.dispose?.();
        if (previousView) release(previousView.context);
        existing.remove();
        release(context);
        return { closed: true };
      }
      nav._promptNavFocusRecord?.cancel?.();
      const list = doc.createElement('div');
      list.className = 'prompt-nav-list';
      const view = createView(context, list, nav);
      if (!own(context, view.dispose)) { view.dispose(); release(context); return null; }
      nav.appendChild(list);
      if (!isCurrent(context) || view.disposed) { view.dispose(); release(context); return null; }
      return { list, view, context, nav };
    }

    function installOutsideClose(view, shouldFocus, focus) {
      const list = view && view.nav?.querySelector?.('.prompt-nav-list');
      if (!list || !isCurrent(view.context)) return false;
      const timer = setTimer(async () => {
        view.timers.delete(timer);
        if (!isCurrent(view.context) || view.disposed || !list.isConnected) return;
        const close = async event => {
          if (list.contains(event.target) || view.disposed || !isCurrent(view.context)) return;
          view.dispose();
          let wantsFocus;
          try { wantsFocus = shouldFocus(); }
          catch (error) { release(view.context); throw error; }
          if (!wantsFocus) { release(view.context); return; }
          const focusRecord = { timer: null, cancel: null };
          const focusTimer = setTimer(async () => {
            view.timers.delete(focusTimer);
            try {
              if (!navCurrentView(view) && isCurrent(view.context) && !view.nav.querySelector('.prompt-nav-list')) focus();
            } finally {
              if (view.nav._promptNavFocusRecord === focusRecord) view.nav._promptNavFocusRecord = null;
              release(view.context);
            }
          }, 50);
          focusRecord.timer = focusTimer;
          focusRecord.cancel = () => { clearTimer(focusTimer); view.timers.delete(focusTimer); if (view.nav._promptNavFocusRecord === focusRecord) view.nav._promptNavFocusRecord = null; release(view.context); };
          view.nav._promptNavFocusRecord = focusRecord;
          view.timers.add(focusTimer);
        };
        view.listeners.push(['click', close], ['mousedown', close]);
        doc.addEventListener('click', close);
        doc.addEventListener('mousedown', close);
      }, 0);
      view.timers.add(timer);
      return true;
    }

    function navCurrentView(view) {
      return !!view.nav.querySelector('.prompt-nav-list');
    }

    return Object.freeze({ capture, bindSession, verify, isCurrent, dispatchAdapter, own, release, use, retireSession, requestJSON, requestPrompts, after, runView, queueViewFrame, refreshTail, fetchPromptVersion, scheduleRetry, scheduleSessionRetry, createView, openDropdown, installOutsideClose });
  }

  function forWindow(win, state) {
    if (!win || !state || !win.CTMRootPrivateAccess) return null;
    let client = windowClients.get(win);
    if (!client) {
      client = create({
        access: win.CTMRootPrivateAccess,
        sessions: state.sessions,
        getToken: () => state.token,
        getFetch: () => win.fetch.bind(win),
        AbortController: win.AbortController,
        document: win.document,
        setTimeout: win.setTimeout.bind(win),
        clearTimeout: win.clearTimeout.bind(win),
        cancelAnimationFrame: win.cancelAnimationFrame?.bind(win),
        requestAnimationFrame: win.requestAnimationFrame?.bind(win),
      });
      windowClients.set(win, client);
    }
    return client;
  }

  return Object.freeze({ create, forWindow });
});
