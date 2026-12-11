'use strict';

(function exposeMobilePrivateStateRuntime(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.CTMMobilePrivateStateRuntime = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function createApi() {
  function createMobilePrivateStateRuntime(options = {}) {
    const win = options.window || (typeof window !== 'undefined' ? window : globalThis);
    const principal = options.principalAccess || win.CTMMobilePrincipalAccess;
    const scopeFactory = options.scopeFactory || win.CTMPrivateStateScope?.createPrivateStateScope
      || (typeof require === 'function' ? require('../js/private-state-scope').createPrivateStateScope : null);
    if (typeof scopeFactory !== 'function') throw new Error('private_scope_runtime_unavailable');
    const rawFetch = principal?.getRawFetch?.();
    // The scope's own identity reads (auth/me + instance/manifest on every
    // prepare and verifyCurrent) ride the phone's shared conditional fetch (ETag/304 + single-flight)
    // when the app hands over its identity cache. Without one — the desktop, or a bare runtime in a
    // unit test — the raw fetch is used exactly as before.
    const identityCache = options.getIdentityCache?.() || null;
    const wrapConditional = options.createConditionalFetch || win.CTMMobilePrivateApi?.createConditionalIdentityFetch
      || (typeof require === 'function' ? require('./private-api').createConditionalIdentityFetch : null);
    const scopeFetch = identityCache && typeof wrapConditional === 'function' && typeof rawFetch === 'function'
      ? wrapConditional(rawFetch, identityCache) : rawFetch;
    let scope = null, activeStorage = null;
    const leaseDisposers = new Map();
    function disposeModelOwners(snapshot) {
      if (snapshot?.status === 'ready' || leaseDisposers.size === 0) return;
      const callbacks = [...leaseDisposers.values()].flatMap((set) => [...set]);
      leaseDisposers.clear();
      for (const dispose of callbacks) {
        try { dispose(snapshot); }
        catch (error) { try { options.onDisposerError?.(error); } catch { /* expected: disposer diagnostics cannot block retirement */ } }
      }
    }
    const lazyStorage = {
      getItem(name) { return activeStorage && typeof activeStorage.getItem === 'function' ? activeStorage.getItem(name) : null; },
      setItem(name, value) {
        if (!activeStorage || typeof activeStorage.setItem !== 'function') throw new Error('private_scope_storage_unavailable');
        activeStorage.setItem(name, value);
      },
      removeItem(name) {
        if (!activeStorage || typeof activeStorage.removeItem !== 'function') throw new Error('private_scope_storage_unavailable');
        activeStorage.removeItem(name);
      },
    };
    scope = scopeFactory({ fetch: scopeFetch, location: win.location, crypto: win.crypto, storage: lazyStorage,
      onStateChange: (snapshot) => {
        disposeModelOwners(snapshot);
        if (snapshot?.status === 'blocked') options.onBlocked?.(snapshot);
      } });

    const modelAccess = Object.freeze({
      capture: () => scope?.capture() || null,
      isCurrent: (lease) => Boolean(lease && scope?.isCurrent(lease)),
      verifyCurrent: (lease) => scope ? scope.verifyCurrent(lease) : false,
      registerDisposer(lease, dispose) {
        if (!lease || typeof dispose !== 'function' || !scope?.isCurrent(lease)) return false;
        let callbacks = leaseDisposers.get(lease);
        if (!callbacks) { callbacks = new Set(); leaseDisposers.set(lease, callbacks); }
        callbacks.add(dispose);
        if (!scope.isCurrent(lease)) {
          callbacks.delete(dispose);
          if (!callbacks.size) leaseDisposers.delete(lease);
          return false;
        }
        return true;
      },
    });

    function withCapturedStorage(lease, operation, read = false) {
      const current = () => Boolean(lease && scope?.isCurrent(lease));
      if (!current()) { if (read) return null; throw new Error('stale_private_scope'); }
      const storage = win.localStorage;
      if (!current()) { if (read) return null; throw new Error('stale_private_scope'); }
      activeStorage = storage;
      try {
        const result = operation(scope.storageFor(lease));
        if (!current()) { if (read) return null; throw new Error('stale_private_scope'); }
        return result;
      } finally { activeStorage = null; }
    }
    function storageFor(lease) {
      return Object.freeze({
        getItem: (name) => withCapturedStorage(lease, (store) => store.getItem(name), true),
        setItem: (name, value) => withCapturedStorage(lease, (store) => store.setItem(name, value)),
        removeItem: (name) => withCapturedStorage(lease, (store) => store.removeItem(name)),
      });
    }
    return Object.freeze({
      prepare: () => scope.prepare(), capture: () => scope.capture(), isCurrent: (lease) => scope.isCurrent(lease),
      verifyCurrent: (lease) => scope.verifyCurrent(lease), invalidate: () => scope.invalidate(), storageFor,
      databaseName: (name, lease) => scope.databaseName(name, lease), matchesAuth: (auth, lease) => scope.matchesAuth(auth, lease),
      matchesInstance: (instanceId, lease) => scope.matchesInstance(instanceId, lease), continuityKey: (lease) => scope.continuityKey(lease),
      snapshot: () => scope.snapshot(), modelAccess,
    });
  }

  return { createMobilePrivateStateRuntime };
});
