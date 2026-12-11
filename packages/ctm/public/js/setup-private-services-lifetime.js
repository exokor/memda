'use strict';

(function exposeSetupPrivateServicesLifetime(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.CTMSetupPrivateServicesLifetime = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function createApi() {
  const CONNECTED_CACHE_KEY = 'ctm-setup-connected-services-v1';
  const FLOW_CACHE_KEY = 'ctm-gws-auth-flows';
  const MCP_INTEGRATIONS_CACHE_KEY = 'ctm-setup-mcp-integrations-v1';
  const CACHE_MAX_AGE_MS = 10 * 60 * 1000;
  const MAX_OBSERVER_FAILURES = 8;
  const MCP_NODE_IDS = Object.freeze({
    container: 'setup-mcp-integrations',
    testButton: 'setup-mcp-test-btn',
    testResult: 'setup-mcp-test-result',
    fixButton: 'setup-mcp-fix-btn',
    portDisplay: 'setup-mcp-port-display',
    portDisplayToml: 'setup-mcp-port-display-toml',
  });

  // The GitHub card's own bootstrap (asset load + owner-captured lease + card publication) lives in
  // public/js/setup-private-services-github-card.js (this file's file-size ceiling). It reads nothing
  // from this closure, so the dependency is one-way -- resolved at call time, from the page's classic
  // global or from require() under Node, exactly like every other cross-module resolver in this codebase.
  function githubCardModule() {
    return (typeof globalThis !== 'undefined' && globalThis.CTMSetupPrivateServicesGithubCard)
      || (typeof require === 'function' ? require('./setup-private-services-github-card') : null);
  }
  function createGitHubCardBootstrap(deps) {
    return githubCardModule().createGitHubCardBootstrap(deps);
  }

  // The cache/flow store (public/js/setup-private-services-cache.js): same one-way, call-time
  // resolution -- it is handed the owner/lease helpers it needs, and reaches nothing here itself.
  function loadCacheStore() {
    return (typeof globalThis !== 'undefined' && globalThis.CTMSetupPrivateServicesCache)
      || (typeof require === 'function' ? require('./setup-private-services-cache') : null);
  }

  function create(deps = {}) {
    const owners = new WeakMap();
    const controlOwners = new WeakMap();
    const containerOwners = new WeakMap();
    let nextContextId = 0;
    let lifecycleBound = false;

    function rememberObserverFailure(owner, phase) {
      if (!owner) return;
      if (owner.observerFailures.length < MAX_OBSERVER_FAILURES) owner.observerFailures.push(phase);
      else owner.droppedObserverFailures = Math.min(9999, owner.droppedObserverFailures + 1);
    }

    function reportDisposeError(phase, owner) {
      rememberObserverFailure(owner, phase);
      try { deps.onDisposeError?.(phase); }
      catch { rememberObserverFailure(owner, 'dispose-reporter'); }
    }

    function reportAbortError(phase, owner) {
      rememberObserverFailure(owner, phase);
      try { deps.onAbortError?.(phase); }
      catch { rememberObserverFailure(owner, 'abort-reporter'); }
    }

    function reportMcpCacheError(phase, owner) {
      rememberObserverFailure(owner, phase);
      try { deps.onCacheError?.(phase); }
      catch { rememberObserverFailure(owner, 'cache-reporter'); }
    }

    function currentFacade(access, lease, token) {
      try {
        return deps.getAccess?.() === access && access.capture() === lease
          && access.isCurrent(lease) === true && deps.getToken?.() === token;
      } catch { return false; }
    }

    function leaseCurrent(context) {
      return Boolean(context && !context.owner.retired
        && currentFacade(context.access, context.lease, context.token));
    }

    function isCurrent(context) {
      return Boolean(context && typeof context.current === 'function' && context.current());
    }

    function ownerFor(access, lease) {
      let owner = owners.get(lease);
      if (owner) return owner;
      owner = {
        access,
        lease,
        retired: false,
        registered: false,
        observerFailures: [],
        droppedObserverFailures: 0,
        contexts: new Set(),
        resources: new Set(),
        generations: Object.create(null),
        cacheLoaded: false,
        cache: null,
        mcpCacheLoaded: false,
        mcpCache: null,
        flowsLoaded: false,
        flows: Object.create(null),
        storage: null,
        refreshResource: null,
        stream: null,
        streamContext: null,
      };
      if (typeof access.registerDisposer !== 'function') return null;
      try {
        if (access.registerDisposer(lease, () => retire(owner)) !== true) return null;
      } catch { return null; }
      owner.registered = true;
      owners.set(lease, owner);
      return owner;
    }

    function removeResource(owner, resource) {
      if (!owner || !resource) return false;
      owner.resources.delete(resource);
      resource.context?.resources.delete(resource);
      if (owner.refreshResource === resource) owner.refreshResource = null;
      if (owner.stream && owner.stream.resource === resource) owner.stream = null;
      return true;
    }

    function disposeResource(owner, resource) {
      if (!removeResource(owner, resource)) return false;
      try { resource.dispose?.(); } catch { reportDisposeError('resource-dispose', owner); }
      return true;
    }

    function retire(owner) {
      if (!owner || owner.retired) return;
      owner.retired = true;
      for (const context of owner.contexts) {
        context.retired = true;
        for (const controller of context.controllers) {
          try { controller.abort(); } catch { reportAbortError('request-abort', owner); }
        }
        context.controllers.clear();
      }
      for (const resource of [...owner.resources]) disposeResource(owner, resource);
      const view = owner.view;
      if (view && view.container && containerOwners.get(view.container) === view.context) {
        try { deps.clearView?.(view); } catch { reportDisposeError('view-clear', owner); }
        containerOwners.delete(view.container);
      }
      owner.contexts.clear();
      owner.cache = null;
      owner.cacheLoaded = false;
      owner.mcpCacheLoaded = false;
      owner.mcpCache = null;
      owner.flows = Object.create(null);
      owner.flowsLoaded = false;
      owner.storage = null;
      owner.stream = null;
      owner.streamContext = null;
      owner.refreshResource = null;
      owner.view = null;
    }

    function facadeParts(parent, options = {}) {
      if (parent) {
        if (options.fromView ? !leaseCurrent(parent) : !isCurrent(parent)) return null;
        return { access: parent.access, lease: parent.lease, token: parent.token, owner: parent.owner };
      }
      let access;
      let lease;
      let token;
      try { access = deps.getAccess?.(); } catch { return null; }
      if (!access || typeof access.capture !== 'function' || typeof access.isCurrent !== 'function'
        || typeof access.verifyCurrent !== 'function' || typeof access.registerDisposer !== 'function'
        || typeof access.storageFor !== 'function') return null;
      try { lease = access.capture(); } catch { return null; }
      try { token = deps.getToken?.(); } catch { return null; }
      if (!lease || typeof token !== 'string') return null;
      const owner = ownerFor(access, lease);
      return owner ? { access, lease, token, owner } : null;
    }

    function begin(kind, parent = null, options = {}) {
      const parts = facadeParts(parent, options);
      if (!parts || parts.owner.retired) return null;
      const owner = parts.owner;
      const generation = options.generation === false ? null : (owner.generations[kind] = (owner.generations[kind] || 0) + 1);
      const controller = typeof deps.AbortController === 'function' ? new deps.AbortController() : null;
      const context = {
        id: ++nextContextId,
        kind,
        owner,
        access: parts.access,
        lease: parts.lease,
        token: parts.token,
        generation,
        parentCurrent: options.bindParent ? parent : null,
        viewContext: options.viewContext || (options.fromView ? parent : null),
        controller,
        controllers: new Set(),
        resources: new Set(),
        retired: false,
        finished: false,
        persistent: false,
      };
      if (controller) context.controllers.add(controller);
      owner.contexts.add(context);
      context.leaseCurrent = () => leaseCurrent(context);
      context.current = () => {
        if (context.retired || context.finished || owner.retired || !owner.contexts.has(context)) return false;
        if (generation !== null && owner.generations[kind] !== generation) return false;
        if (context.parentCurrent && !context.parentCurrent.current()) return false;
        return leaseCurrent(context);
      };
      context.verify = async () => {
        if (!context.current()) return false;
        let verified = false;
        try { verified = await context.access.verifyCurrent(context.lease) === true; } catch { return false; }
        return verified && context.current();
      };
      return context;
    }

    function finish(context) {
      if (!context || context.finished || context.persistent) return false;
      context.finished = true;
      context.owner.contexts.delete(context);
      for (const resource of [...context.resources]) disposeResource(context.owner, resource);
      for (const controller of context.controllers) {
        try { controller.abort(); } catch { reportAbortError('request-abort', context.owner); }
      }
      context.controllers.clear();
      return true;
    }

    async function verify(context) {
      return Boolean(context && await context.verify());
    }

    function signalOptions(context) {
      return context.controller ? { signal: context.controller.signal } : {};
    }

    function resource(context, dispose, type = 'resource') {
      if (!context?.current() || typeof dispose !== 'function') return null;
      const item = { context, type, dispose };
      context.owner.resources.add(item);
      context.resources.add(item);
      return item;
    }

    async function requestJSON(context, url, options = {}, requireOk = false) {
      if (!await verify(context)) return null;
      let response;
      try { response = await deps.fetch(url, { ...options, ...signalOptions(context) }); }
      catch (error) {
        if (!await verify(context)) return null;
        throw error;
      }
      if (!await verify(context)) return null;
      if (requireOk && response.ok !== true) throw new Error('HTTP ' + (Number(response.status) || 0));
      let data;
      try { data = await response.json(); }
      catch (error) {
        if (!await verify(context)) return null;
        throw error;
      }
      if (!await verify(context)) return null;
      return { response, data };
    }

    // The cache/flow store (connected-services + MCP-integration panes) lives in its own module --
    // public/js/setup-private-services-cache.js -- with the owner/lease helpers and the per-owner node
    // map handed to it once, as public/js/setup-private-backup-view.js-style siblings do elsewhere.
    // These one-line delegates keep every name this closure used and exported.
    const cacheStore = loadCacheStore().createCacheStore({
      deps, controlOwners, disposeResource, reportMcpCacheError, resource, verify,
      CACHE_MAX_AGE_MS, CONNECTED_CACHE_KEY, FLOW_CACHE_KEY, MCP_INTEGRATIONS_CACHE_KEY, MCP_NODE_IDS,
    });
    const viaCacheStore = (name) => (...args) => cacheStore[name](...args);
    const storageFor = viaCacheStore('storageFor');
    const readConnectedCache = viaCacheStore('readConnectedCache');
    const writeConnectedCache = viaCacheStore('writeConnectedCache');
    const readMcpCache = viaCacheStore('readMcpCache');
    const validMcpCache = viaCacheStore('validMcpCache');
    const writeMcpCache = viaCacheStore('writeMcpCache');
    const readFlows = viaCacheStore('readFlows');
    const saveFlows = viaCacheStore('saveFlows');
    const captureMcpNodes = viaCacheStore('captureMcpNodes');
    const claimMcpNodes = viaCacheStore('claimMcpNodes');
    const renderMcpIntegrations = viaCacheStore('renderMcpIntegrations');
    const writeMcpTestResult = viaCacheStore('writeMcpTestResult');
    const rememberFlow = viaCacheStore('rememberFlow');
    const latestFlow = viaCacheStore('latestFlow');
    const pruneHealthyFlows = viaCacheStore('pruneHealthyFlows');


    function bindControls(context, root) {
      if (!context?.current() || !root || typeof root.querySelectorAll !== 'function') return false;
      const nodes = root.querySelectorAll('button[data-gws-profile-add], button.google-reauth-button, #setup-gws-profile-save-btn');
      for (const node of nodes) controlOwners.set(node, context);
      return context.current();
    }

    function bindControl(context, node) {
      if (!context?.current() || !node) return false;
      controlOwners.set(node, context);
      return context.current();
    }

    function trackView(context, view) {
      if (!context?.current() || !view || !view.container) return false;
      if (containerOwners.get(view.container) !== context) containerOwners.set(view.container, context);
      context.owner.view = { ...view, context };
      return context.current();
    }

    function controlCurrent(context, node) {
      if (!node || !context?.viewContext || !context.current()
        || controlOwners.get(node) !== context.viewContext) return false;
      const view = context.owner.view;
      if (!view || view.context !== context.viewContext) return false;
      if (view.container && containerOwners.get(view.container) !== context.viewContext) return false;
      return node === view.addBtn || node === view.slackBtn || node === view.saveButton
        || view.container?.contains?.(node) === true
        || view.reauthAlert?.contains?.(node) === true;
    }

    function sameOwnerContext(parent) {
      return begin(parent.kind, parent, { generation: false });
    }

    async function renderConnected(context, data, options) {
      if (!await verify(context)) return false;
      let rendered = false;
      try { rendered = deps.renderConnectedServices(context, data, options) !== false; }
      catch (error) {
        if (!await verify(context)) return false;
        throw error;
      }
      if (rendered) ensureSharedAccountsLink();
      return rendered && context.current();
    }

    // ONE line under Google
    // accounts naming where the pool share switch lives — the Machines page's "Shared configuration"
    // section (public/js/machines-shared-config-section.js). It ONLY states where the switch is; this
    // page writes nothing and owns no pool state. setup.js is frozen, so the line is added here, after
    // its render, and re-appended on every render so a refresh never drops it.
    function ensureSharedAccountsLink() {
      if (typeof document === 'undefined' || !document || typeof document.createElement !== 'function') return false;
      const list = document.getElementById('setup-svc-accounts-list');
      if (!list || typeof list.appendChild !== 'function') return false;
      let line = document.getElementById('setup-svc-pool-share-link');
      if (!line) {
        line = document.createElement('p');
        line.id = 'setup-svc-pool-share-link';
        line.className = 'setup-note';
        line.textContent = 'Share Google accounts across machines → Machines';
      }
      list.appendChild(line);
      return true;
    }

    function currentLoadData(context) {
      if (context.current()) return null;
      return context.leaseCurrent() && context.owner.generations.load !== context.generation
        ? (context.owner.cache && context.owner.cache.data) || null : null;
    }

    async function loadConnectedServices(parent = null) {
      const context = begin('load', parent, { bindParent: Boolean(parent) });
      if (!context) return null;
      let renderedFallback = false;
      try {
        if (!await verify(context)) return currentLoadData(context);
        await ensureStream(context);
        if (!await verify(context)) return currentLoadData(context);
        const cached = context.owner.cacheLoaded
          ? context.owner.cache
          : await readConnectedCache(context);
        if (!context.current()) return currentLoadData(context);
        if (cached && cached.data) {
          if (!await renderConnected(context, cached.data, {
            refreshing: true,
            refreshText: 'Refreshing service health...',
            savedAt: cached.savedAt,
          })) return currentLoadData(context);
          context.owner.cache = { data: cached.data, savedAt: 0 };
          renderedFallback = true;
        }

        if (!renderedFallback) {
          try {
            const summaryResult = await requestJSON(context, '/api/memda/gws/accounts?summary=1', {
              cache: 'no-store', headers: { 'Cache-Control': 'no-cache' },
            });
            if (!summaryResult) return currentLoadData(context);
            if (!context.current()) return currentLoadData(context);
            context.owner.cacheLoaded = true;
            context.owner.cache = { data: summaryResult.data, savedAt: 0 };
            if (!await renderConnected(context, summaryResult.data, {
              refreshing: true,
              refreshText: 'Loading service health...',
            })) return currentLoadData(context);
            renderedFallback = true;
          } catch {
            if (!await verify(context)) return currentLoadData(context);
          }
        }

        const fullResult = await requestJSON(context, '/api/memda/gws/accounts', {
          cache: 'no-store', headers: { 'Cache-Control': 'no-cache' },
        });
        if (!fullResult) return currentLoadData(context);
        if (!context.current()) return currentLoadData(context);
        await pruneHealthyFlows(context, fullResult.data);
        if (!context.current()) return currentLoadData(context);
        await writeConnectedCache(context, fullResult.data);
        if (!context.current()) return currentLoadData(context);
        if (!await renderConnected(context, fullResult.data, {})) return currentLoadData(context);
        return fullResult.data;
      } catch (error) {
        if (!await verify(context)) return currentLoadData(context);
        if (renderedFallback && context.owner.cache) return context.owner.cache.data;
        deps.renderLoadError(context);
        return null;
      } finally { finish(context); }
    }

    function installResource(context, type, dispose) {
      return resource(context, dispose, type);
    }

    async function scheduleRefresh(parent = null) {
      if (!deps.isSetupVisible?.()) return false;
      const context = parent
        ? begin('refresh', parent, { bindParent: true })
        : begin('refresh');
      if (!context) return false;
      const owner = context.owner;
      if (owner.refreshResource) {
        const oldContext = owner.refreshResource.context;
        disposeResource(owner, owner.refreshResource);
        finish(oldContext);
      }
      let timerResource = null;
      const timer = deps.setTimeout(() => {
        if (timerResource) removeResource(owner, timerResource);
        owner.refreshResource = null;
        deps.clearRefreshTimer?.(timer);
        if (!context.current()) { finish(context); return; }
        loadConnectedServices(context).then(() => finish(context), error => {
          try { if (context.current()) deps.onRefreshError?.(error); }
          catch { rememberObserverFailure(owner, 'refresh-reporter'); }
          finish(context);
          return false;
        });
      }, 80);
      deps.setRefreshTimer?.(timer);
      timerResource = installResource(context, 'refresh-timer', () => {
        deps.clearTimeout(timer);
        deps.clearRefreshTimer?.(timer);
      });
      if (!timerResource) {
        deps.clearTimeout(timer);
        finish(context);
        return false;
      }
      owner.refreshResource = timerResource;
      return true;
    }

    async function ensureStream(parent = null) {
      if (parent && !parent.current()) return false;
      const context = parent
        ? begin('stream', parent, { fromView: true, generation: false })
        : begin('stream', null, { generation: false });
      if (!context) return false;
      if (context.owner.stream) { finish(context); return true; }
      const EventSourceImpl = deps.getEventSource?.();
      if (typeof EventSourceImpl !== 'function' || !await verify(context)) { finish(context); return false; }
      if (context.owner.stream) { finish(context); return true; }
      let stream;
      try { stream = new EventSourceImpl('/api/memda/gws/accounts/stream'); }
      catch { finish(context); return false; }
      if (!context.current()) {
        try { stream.close(); } catch { reportDisposeError('stream-close', context.owner); }
        finish(context);
        return false;
      }
      context.persistent = true;
      context.owner.streamContext = context;
      const item = installResource(context, 'gws-stream', () => stream.close());
      if (!item) {
        context.persistent = false;
        try { stream.close(); } catch { reportDisposeError('stream-close', context.owner); }
        finish(context);
        return false;
      }
      context.owner.stream = { source: stream, context, resource: item };
      try {
        stream.addEventListener('auth_flow', async event => {
          if (!await verify(context)) return;
          let flow;
          try { flow = JSON.parse(event.data || '{}'); } catch { return; }
          if (!flow || flow.provider !== 'google' || !flow.flowId || !await verify(context)) return;
          if (!await rememberFlow(context, flow) || !await verify(context)) return;
          await scheduleRefresh(context);
        });
        stream.onerror = () => {};
      } catch {
        disposeResource(context.owner, item);
        context.persistent = false;
        finish(context);
        return false;
      }
      return context.current();
    }

    function initConnectedServicesLifecycle() {
      if (lifecycleBound) return false;
      const win = deps.window;
      const doc = deps.document;
      if (!win || typeof win.addEventListener !== 'function' || !doc || typeof doc.addEventListener !== 'function') return false;
      lifecycleBound = true;
      const onReturn = () => {
        scheduleRefresh();
        deps.refreshAccessHealth?.();
      };
      win.addEventListener('online', onReturn);
      win.addEventListener('focus', onReturn);
      win.addEventListener('pageshow', onReturn);
      doc.addEventListener('visibilitychange', () => { if (!doc.hidden) onReturn(); });
      ensureStream();
      return true;
    }

    function handleGoogleAuthError(context, data, profileId) {
      return handleGoogleAuthErrorAsync(context, data, profileId);
    }

    async function handleGoogleAuthErrorAsync(context, data, profileId) {
      if (!await verify(context)) return true;
      const meta = (data && data.metadata) || {};
      if (meta.code === 'account_mismatch') {
        const expected = meta.expectedEmail || data.email || 'the original account';
        const actual = meta.actualEmail || 'a different account';
        const retry = deps.confirm(
          'You signed in as ' + actual + ', but this was a reconnect for ' + expected + '.\n\n'
          + 'OK: try again and pick ' + expected + '.\n'
          + 'Cancel: leave it (to use ' + actual + ', add it as a new account with “Add account”).'
        );
        if (!context.current() || !await verify(context)) return true;
        if (retry && expected && expected.indexOf('@') !== -1) {
          await reauthGoogleAccount(expected, meta.profileId || profileId || null, context, null, { fromOperation: true });
        }
        return true;
      }
      const message = meta.userMessage || (data && (data.userMessage || data.error)) || 'Google sign-in failed.';
      if (meta.recovery === 'suggest_helper_or_byo' || meta.recovery === 'show_byo_and_helper_options') {
        deps.setupToast(message, 'error');
        if (!context.current()) return true;
        const form = deps.document.getElementById('setup-gws-oauth-client-form');
        if (form) {
          form.open = true;
          if (typeof form.scrollIntoView === 'function') form.scrollIntoView({ behavior: 'smooth', block: 'center' });
          const label = deps.document.getElementById('setup-gws-client-label');
          if (label && typeof label.focus === 'function' && context.current()) label.focus();
        }
        return true;
      }
      if (meta.recovery === 'retry_with_hint' || meta.recovery === 'open_system_browser') {
        deps.setupToast(message, 'error');
        return true;
      }
      return false;
    }

    function finishButton(context, button, originalText, pollText = null, disabled = null) {
      if (!controlCurrent(context, button)) return false;
      if (pollText !== null) button.textContent = pollText;
      else button.textContent = originalText;
      button.disabled = disabled === null ? pollText !== null : disabled;
      return true;
    }

    function clearPoll(context, poll) {
      if (!poll || poll.closed) return false;
      poll.closed = true;
      try { deps.clearInterval(poll.timer); } catch { reportDisposeError('interval-clear', context.owner); }
      removeResource(context.owner, poll.resource);
      return true;
    }

    async function beginGoogleFlow(kind, profileId, email, parent, button, options = {}) {
      const ctx = parent
        ? begin(kind, parent, { fromView: true, generation: false, viewContext: options.fromOperation ? parent.viewContext : parent })
        : begin(kind, null, { generation: kind === 'sourceSave' });
      if (!ctx) return false;
      if (button && !controlCurrent(ctx, button) && ctx.viewContext) { finish(ctx); return false; }
      const originalText = button ? button.textContent : '+ Add Google Account';
      try {
        if (!await verify(ctx)) return false;
        if (button && controlCurrent(ctx, button)) { button.disabled = true; button.textContent = 'Adding… waiting for browser'; }
        const path = kind === 'reauth' ? '/api/memda/gws/accounts/reauth' : '/api/memda/gws/accounts/add';
        const payload = kind === 'reauth'
          ? { email, profileId: profileId || null }
          : { profileId: profileId || null };
        const result = await requestJSON(ctx, path, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        if (!result || !await verify(ctx)) return false;
        const data = result.data || {};
        if (data.error) {
          deps.setupToast(data.error, 'error');
          finishButton(ctx, button, originalText);
          return false;
        }
        if (!data.ok || !data.flowId) {
          finishButton(ctx, button, originalText);
          return false;
        }
        deps.toastOAuthNotice(data);
        if (!ctx.current()) return false;
        const waitingText = kind === 'reauth' ? 'Waiting for Google sign-in to finish for ' + email + '.' : 'Waiting for Google sign-in to finish.';
        await rememberFlow(ctx, {
          flowId: data.flowId,
          provider: 'google',
          email: email || undefined,
          profileId: profileId || null,
          status: 'pending',
          terminal: false,
          retryable: false,
          accountHealthy: null,
          userMessage: waitingText,
        });
        if (!await verify(ctx)) return false;
        if (kind === 'reauth') deps.setupToast('Browser opened — complete Google sign-in');
        await scheduleRefresh(ctx);
        if (!await verify(ctx)) return false;
        if (!startFlowPoll(ctx, { flowId: data.flowId, email, profileId, button, originalText, kind })) return false;
        ctx.persistent = true;
        return true;
      } catch (error) {
        if (!await verify(ctx)) return false;
        deps.setupToast(error.message || 'Google sign-in failed', 'error');
        finishButton(ctx, button, originalText);
        if (kind === 'reauth' && await verify(ctx)) await loadConnectedServices(ctx);
        return false;
      } finally {
        if (!ctx.persistent) finish(ctx);
      }
    }

    function startFlowPoll(context, operation) {
      let attempts = 0;
      let lastPollError = '';
      const poll = { timer: null, resource: null, closed: false, terminal: false };
      poll.resource = resource(context, () => clearPoll(context, poll), 'google-flow-poll');
      if (!poll.resource) return false;
      const claimTerminal = () => {
        if (poll.closed || poll.terminal) return false;
        poll.terminal = true;
        context.persistent = false;
        clearPoll(context, poll);
        return true;
      };
      const releasePoll = () => {
        context.persistent = false;
        clearPoll(context, poll);
        finish(context);
      };
      const complete = async (data, status) => {
        if (!claimTerminal()) return false;
        try {
          if (!await verify(context)) return false;
          if (data && data.flowId) await rememberFlow(context, data);
          if (!await verify(context)) return false;
          if (status === 'complete') {
            if (operation.kind === 'add') deps.setupToast('Connected ' + (data.email || 'account'));
            finishButton(context, operation.button, operation.originalText);
            if (operation.kind === 'reauth') {
              const accounts = await loadConnectedServices(context);
              if (!await verify(context)) return false;
              const account = deps.findGoogleAccount(accounts, operation.email, operation.profileId);
              if (account && account.tokenValid && !account.reauthRequired && !account.authIssue) {
                deps.setupToast('Re-authenticated ' + operation.email);
              } else {
                deps.setupToast('Google sign-in finished, but this account still needs attention.', 'error');
              }
            } else {
              await loadConnectedServices(context);
              if (!await verify(context)) return false;
            }
            return true;
          }
          if (status === 'error') {
            const handled = await deps.handleGoogleAuthError(context, data, operation.profileId);
            if (!await verify(context)) return false;
            if (!handled) deps.setupToast(data.error || (operation.kind === 'reauth' ? 'Re-auth failed' : 'OAuth failed'), 'error');
            finishButton(context, operation.button, operation.originalText);
            await loadConnectedServices(context);
            return await verify(context);
          }
          return false;
        } finally {
          context.persistent = false;
          finish(context);
        }
      };
      poll.timer = deps.setInterval(async () => {
        if (poll.closed || poll.terminal) return;
        if (!await verify(context)) { releasePoll(); return; }
        attempts++;
        try {
          const result = await requestJSON(context, '/api/memda/gws/accounts/poll/' + operation.flowId, {}, true);
          if (poll.closed || poll.terminal) return;
          if (!result || !await verify(context)) { releasePoll(); return; }
          const data = result.data || {};
          if (data.flowId) await rememberFlow(context, data);
          if (poll.closed || poll.terminal) return;
          if (!await verify(context)) { releasePoll(); return; }
          if (data.status === 'complete' || data.status === 'error') {
            await complete(data, data.status);
            return;
          }
        } catch (error) {
          if (poll.closed || poll.terminal) return;
          if (!await verify(context)) { releasePoll(); return; }
          lastPollError = deps.reportPollError('google-' + (operation.kind === 'reauth' ? 'reauth' : 'add'), error);
        }
        if (poll.closed || poll.terminal) return;
        if (!await verify(context)) { releasePoll(); return; }
        if (deps.pollTimedOut(attempts, 300)) {
          if (!claimTerminal()) return;
          try {
            await rememberFlow(context, {
              flowId: operation.flowId,
              provider: 'google',
              email: operation.email || undefined,
              profileId: operation.profileId || null,
              status: 'error',
              terminal: true,
              retryable: true,
              accountHealthy: false,
              userMessage: deps.pollTimeoutText(
                operation.kind === 'reauth'
                  ? 'Google reconnect did not finish after 10 minutes. Try reconnecting again.'
                  : 'Google sign-in did not finish after 10 minutes. Try connecting again.',
                lastPollError,
              ),
            });
            if (!await verify(context)) return;
            const timeoutText = deps.pollTimeoutText('Timed out — try again', lastPollError);
            if (operation.kind === 'add') finishButton(context, operation.button, operation.originalText, timeoutText, false);
            await loadConnectedServices(context);
          } finally {
            context.persistent = false;
            finish(context);
          }
        }
      }, 2000);
      return true;
    }

    async function addGoogleAccount(profileId, parent = null, button = null) {
      return beginGoogleFlow('add', profileId, '', parent || (button && controlOwners.get(button)) || null, button);
    }

    async function reauthGoogleAccount(email, profileId, parent = null, button = null, options = {}) {
      return beginGoogleFlow('reauth', profileId, email, parent || (button && controlOwners.get(button)) || null, button, options);
    }

    async function saveGoogleProfileSource(parent = null, button = null, payload = null) {
      const sourceView = parent || (button && controlOwners.get(button)) || null;
      const context = sourceView
        ? begin('sourceSave', sourceView, { fromView: true, viewContext: sourceView })
        : begin('sourceSave');
      if (!context) return false;
      if (button && context.viewContext && !controlCurrent(context, button)) {
        finish(context);
        return false;
      }
      const originalText = button ? button.textContent : 'Save source';
      try {
        if (!await verify(context)) return false;
        if (button && context.viewContext && !controlCurrent(context, button)) return false;
        const form = payload || deps.readProfileSourceForm();
        if (!form.configDir) {
          deps.setupToast('Enter the gws config directory', 'error');
          if (controlCurrent(context, button)) { button.disabled = false; button.textContent = originalText; }
          return false;
        }
        if (controlCurrent(context, button)) { button.disabled = true; button.textContent = 'Saving...'; }
        const result = await requestJSON(context, '/api/memda/gws/profiles/add', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(form),
        });
        if (!result || !await verify(context)) return false;
        const data = result.data || {};
        if (!result.response.ok || data.error) {
          deps.setupToast(data.error || 'Could not save source', 'error');
          return false;
        }
        deps.setupToast('Saved ' + ((data.profile && data.profile.label) || 'gws source'));
        if (!await verify(context)) return false;
        await loadConnectedServices(context);
        return await verify(context);
      } catch (error) {
        if (!await verify(context)) return false;
        deps.setupToast(error.message || 'Could not save source', 'error');
        return false;
      } finally {
        if (controlCurrent(context, button)) { button.disabled = false; button.textContent = originalText; }
        finish(context);
      }
    }

    async function saveGoogleOAuthClient() {
      const context = begin('googleOAuthClientSave');
      if (!context) return false;
      const ids = [
        'setup-gws-client-save-btn',
        'setup-gws-client-label',
        'setup-gws-client-domains',
        'setup-gws-client-json',
      ];
      let nodes = null;
      let secretValue = '';
      let originalText = 'Save OAuth client';
      const previousOwners = new Map();
      const sameControls = () => Boolean(nodes
        && ids.every((id, index) => deps.document?.getElementById(id) === nodes[index])
        && nodes.filter(Boolean).every(node => controlOwners.get(node) === context));
      const clearOriginalSecret = () => {
        const secretEl = nodes && nodes[3];
        if (secretEl && deps.document?.getElementById(ids[3]) === secretEl
          && controlOwners.get(secretEl) === context
          && context.owner.generations[context.kind] === context.generation
          && secretEl.value === secretValue) {
          secretEl.value = '';
        }
      };
      const restoreControlOwners = () => {
        if (!nodes) return;
        for (const node of nodes.filter(Boolean)) {
          if (controlOwners.get(node) !== context) continue;
          const previous = previousOwners.get(node);
          if (previous && previous.current()) controlOwners.set(node, previous);
          else controlOwners.delete(node);
        }
      };
      let cleanup = null;

      try {
        if (!await verify(context)) return false;
        nodes = ids.map(id => deps.document?.getElementById(id) || null);
        const [button, labelEl, domainsEl, secretEl] = nodes;
        originalText = button ? button.textContent : originalText;
        secretValue = secretEl ? String(secretEl.value || '') : '';
        const clientSecretJson = secretValue.trim();
        const label = labelEl ? String(labelEl.value || '').trim() : '';
        const suggestedDomains = domainsEl
          ? String(domainsEl.value || '').split(',').map(value => value.trim().toLowerCase()).filter(Boolean)
          : [];
        if (!await verify(context) || !sameDocumentNodes(deps.document, ids, nodes)) return false;
        for (const node of nodes.filter(Boolean)) {
          previousOwners.set(node, controlOwners.get(node));
          controlOwners.set(node, context);
        }
        cleanup = resource(context, () => {
          try { clearOriginalSecret(); }
          finally { restoreControlOwners(); }
        }, 'google-oauth-client-form');
        if (!cleanup || !context.current() || !sameControls()) return false;
        if (!clientSecretJson) {
          if (await verify(context) && sameControls()) deps.setupToast('Paste the downloaded client_secret.json', 'error');
          return false;
        }
        if (!await verify(context) || !sameControls()) return false;
        if (button) { button.disabled = true; button.textContent = 'Saving...'; }
        if (!await verify(context) || !sameControls()) return false;
        const result = await requestJSON(context, '/api/memda/gws/profiles/add', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ label, clientSecretJson, suggestedDomains }),
        });
        if (!result || !await verify(context) || !sameControls()) return false;
        const data = result.data || {};
        if (!result.response.ok || data.error) {
          if (!await verify(context) || !sameControls()) return false;
          deps.setupToast(data.error || 'Could not save OAuth client', 'error');
          if (!await verify(context) || !sameControls()) return false;
          return false;
        }
        if (!await verify(context) || !sameControls()) return false;
        clearOriginalSecret();
        if (!await verify(context) || !sameControls()) return false;
        deps.setupToast('Saved ' + ((data.profile && data.profile.label) || 'OAuth client'));
        if (!await verify(context) || !sameControls()) return false;
        await loadConnectedServices(context);
        return await verify(context);
      } catch (error) {
        if (!await verify(context) || !sameControls()) return false;
        deps.setupToast(error.message || 'Could not save OAuth client', 'error');
        return false;
      } finally {
        if (await verify(context) && sameControls() && nodes[0]) {
          nodes[0].disabled = false;
          nodes[0].textContent = originalText;
        }
        if (cleanup) disposeResource(context.owner, cleanup);
        finish(context);
      }
    }

    async function removeGoogleAccount(email, profileId) {
      const requestEmail = email;
      const requestProfileId = profileId || null;
      const context = begin('removeGoogleAccount');
      if (!context) return false;
      try {
        if (!await verify(context)) return false;
        const accepted = deps.confirm('Remove Google account ' + requestEmail + '?\n\nThis removes stored credentials. Synced memories are kept.');
        if (!await verify(context) || !accepted) return false;
        const result = await requestJSON(context, '/api/memda/gws/accounts/remove', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: requestEmail, profileId: requestProfileId }),
        });
        if (!result || !await verify(context)) return false;
        const data = result.data || {};
        if (data.ok) {
          if (!await verify(context)) return false;
          deps.setupToast('Removed ' + requestEmail);
          if (!await verify(context)) return false;
          await loadConnectedServices(context);
          return await verify(context);
        }
        if (!await verify(context)) return false;
        deps.setupToast(data.error || 'Remove failed', 'error');
        return false;
      } catch (error) {
        if (!await verify(context)) return false;
        deps.setupToast(error.message || 'Remove failed', 'error');
        return false;
      } finally { finish(context); }
    }

    async function setDefaultGoogleAccount(email, profileId) {
      const requestEmail = email;
      const requestProfileId = profileId || null;
      const context = begin('setDefaultGoogleAccount');
      if (!context) return false;
      try {
        if (!await verify(context)) return false;
        const result = await requestJSON(context, '/api/memda/gws/accounts/default', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: requestEmail, profileId: requestProfileId }),
        });
        if (!result || !await verify(context)) return false;
        const data = result.data || {};
        if (data.ok) {
          if (!await verify(context)) return false;
          deps.setupToast(requestEmail + ' set as source primary');
          if (!await verify(context)) return false;
          await loadConnectedServices(context);
          return await verify(context);
        }
        if (!await verify(context)) return false;
        deps.setupToast(data.error || 'Failed', 'error');
        return false;
      } catch (error) {
        if (!await verify(context)) return false;
        deps.setupToast(error.message || 'Failed', 'error');
        return false;
      } finally { finish(context); }
    }

    async function loadMcpIntegrations(parent = null) {
      const context = parent
        ? begin('mcpLoad', parent, { bindParent: true })
        : begin('mcpLoad');
      if (!context) return false;
      let claim = null;
      try {
        if (!await verify(context)) return false;
        const nodes = captureMcpNodes();
        if (!nodes || !nodes.container) return false;
        claim = claimMcpNodes(context, nodes);
        if (!claim) return false;

        const cached = await readMcpCache(context);
        if (!await verify(context)) return false;
        if (cached?.data && claim.current()) {
          if (!await renderMcpIntegrations(context, claim, cached.data, {
            refreshing: true,
            refreshText: 'Refreshing integration status...',
            savedAt: cached.savedAt,
          })) return false;
        }

        const result = await requestJSON(context, '/api/memda/mcp/integrations');
        if (!result || !await verify(context)) return false;
        await writeMcpCache(context, result.data);
        if (!await verify(context)) return false;
        if (claim.current()) await renderMcpIntegrations(context, claim, result.data, {});
        return await verify(context);
      } catch {
        if (!await verify(context)) return false;
        const fallback = await readMcpCache(context);
        if (!await verify(context)) return false;
        if (fallback?.data) return false;
        if (claim?.current()) {
          await renderMcpIntegrations(context, claim, null, { errorText: 'Could not load integrations.' });
        }
        return false;
      } finally {
        claim?.release();
        finish(context);
      }
    }

    async function testMcpConnection() {
      const context = begin('mcpTest');
      if (!context) return false;
      let claim = null;
      try {
        if (!await verify(context)) return false;
        const nodes = captureMcpNodes();
        if (!nodes?.testButton || !nodes.testResult) return false;
        claim = claimMcpNodes(context, nodes);
        if (!claim || !await verify(context) || !claim.current()) return false;
        nodes.testButton.disabled = true;
        if (!await verify(context) || !claim.current()) return false;
        nodes.testButton.textContent = 'Testing…';
        if (!await verify(context) || !claim.current()) return false;
        nodes.testResult.style.display = 'none';
        if (!await verify(context) || !claim.current()) return false;

        const port = deps.getMcpPort?.() || 0;
        const result = await requestJSON(context, '/api/memda/mcp/test');
        if (!result || !await verify(context) || !claim.current()) return false;
        const data = result.data?.data || {};
        if (data.ok) {
          await writeMcpTestResult(context, claim, 'test-result ok',
            '✓ Memda MCP endpoint is reachable with ' + (data.toolCount || 0) + ' tools.');
        } else {
          await writeMcpTestResult(context, claim, 'test-result fail',
            '✕ Memda MCP endpoint is not reachable on port ' + port + ': ' + (data.error || 'unexpected response'));
        }
        return await verify(context) && claim.current();
      } catch (error) {
        if (!await verify(context) || !claim?.current()) return false;
        await writeMcpTestResult(context, claim, 'test-result fail', '✕ Connection failed: ' + error.message);
        return false;
      } finally {
        if (claim && await verify(context) && claim.current()) {
          claim.nodes.testButton.disabled = false;
          if (await verify(context) && claim.current()) claim.nodes.testButton.textContent = 'Test Connection';
        }
        claim?.release();
        finish(context);
      }
    }

    async function fixMcpConfigs() {
      const context = begin('mcpRepair');
      if (!context) return false;
      let claim = null;
      try {
        if (!await verify(context)) return false;
        const nodes = captureMcpNodes();
        if (!nodes?.fixButton) return false;
        claim = claimMcpNodes(context, nodes);
        if (!claim || !await verify(context) || !claim.current()) return false;
        nodes.fixButton.disabled = true;
        if (!await verify(context) || !claim.current()) return false;
        nodes.fixButton.textContent = 'Fixing…';
        if (!await verify(context) || !claim.current()) return false;

        const result = await requestJSON(context, '/api/memda/mcp/inject', { method: 'POST' });
        if (!result || !await verify(context) || !claim.current()) return false;
        const data = result.data || {};
        if (data.ok) {
          const errors = (data.results || []).filter(item => item.action === 'error');
          if (errors.length) {
            deps.setupToast('Some MCP configs need manual repair: ' + errors.map(item => item.tool).join(', '), 'error');
          } else {
            deps.setupToast('MCP configs updated');
          }
          if (!await verify(context) || !claim.current()) return false;
          await loadMcpIntegrations(context);
          return await verify(context);
        }
        deps.setupToast(data.error || 'Fix failed', 'error');
        return await verify(context);
      } catch (error) {
        if (!await verify(context) || !claim?.current()) return false;
        deps.setupToast(error.message || 'Fix failed', 'error');
        return false;
      } finally {
        if (claim && await verify(context) && claim.current()) {
          claim.nodes.fixButton.disabled = false;
          if (await verify(context) && claim.current()) claim.nodes.fixButton.textContent = 'Repair Configs';
        }
        claim?.release();
        finish(context);
      }
    }

    function sameDocumentNodes(document, ids, nodes) {
      return Boolean(document && ids.every((id, index) => document.getElementById(id) === nodes[index]));
    }

    return Object.freeze({
      isCurrent,
      leaseCurrent,
      bindControls,
      bindControl,
      trackView,
      controlCurrent,
      begin,
      finish,
      loadConnectedServices,
      addGoogleAccount,
      reauthGoogleAccount,
      saveGoogleProfileSource,
      saveGoogleOAuthClient,
      removeGoogleAccount,
      setDefaultGoogleAccount,
      loadMcpIntegrations,
      testMcpConnection,
      fixMcpConfigs,
      handleGoogleAuthError,
      rememberFlow,
      latestFlow,
      pruneHealthyFlows,
      scheduleRefresh,
      ensureStream,
      initConnectedServicesLifecycle,
    });
  }

  return Object.freeze({ create, createGitHubCardBootstrap });
});
