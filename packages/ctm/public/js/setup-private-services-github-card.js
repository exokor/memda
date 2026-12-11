'use strict';

// CTMSetupPrivateServicesGithubCard: the GitHub-card bootstrap half of the setup page's private
// services lifetime module -- split out of public/js/setup-private-services-lifetime.js when that
// file reached its file-size ceiling, same UMD-sibling pattern as public/js/history-page-fetch.js
// (and public/js/history-seek.js before it).
//
// The GitHub card loads its own two classic assets (setup-github-lifetime.js /
// setup-github-accounts.js) on an owner-captured lease and reports a single fixed failure through
// the page's setupToast. Nothing here reads the lifetime module's create() closure, so the
// dependency is one-way: setup-private-services-lifetime.js delegates createGitHubCardBootstrap to
// this file, and load order between the two (public/index.html) only needs this file first.

(function exposeSetupPrivateServicesGithubCard(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.CTMSetupPrivateServicesGithubCard = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function createApi() {

  function createGitHubCardBootstrap(deps) {
    var window = deps.window;
    var document = deps.document;
    var setupToast = deps.setupToast;
    var modules = null;
    var GITHUB_CARD_ASSETS = ['/js/setup-github-lifetime.js', '/js/setup-github-accounts.js'];
    var GITHUB_CARD_LOAD_FAILED = 'GitHub support could not be loaded.';
    function _githubCardError() { return new Error(GITHUB_CARD_LOAD_FAILED); }
    function _githubCardToken() {
      return deps.getToken();
    }
    // ONLY the query of this page's own /js/setup.js tag is reused, so no host, path or value from
    // any other script tag can reach a URL.
    function _githubCardAssetQuery() {
      var scripts = document.getElementsByTagName ? document.getElementsByTagName('script') : null;
      if (!scripts) return '';
      for (var i = 0; i < scripts.length; i++) {
        var src = scripts[i] && scripts[i].getAttribute ? scripts[i].getAttribute('src') : null;
        if (typeof src !== 'string') continue;
        if (src === '/js/setup.js' || src.indexOf('/js/setup.js?') === 0) {
          var at = src.indexOf('?');
          return at === -1 ? '' : src.slice(at);
        }
      }
      return '';
    }
    function _githubCardModulesReady() {
      return typeof window !== 'undefined'
        && Boolean(window.CTMSetupGitHubLifetime) && typeof window.CTMSetupGitHubLifetime.create === 'function'
        && Boolean(window.CTMSetupGitHubAccounts)
        && typeof window.CTMSetupGitHubAccounts.loadConnectedAccounts === 'function';
    }
    function _loadGithubCardAsset(url) {
      return new Promise(function(resolve, reject) {
        var parent = document.head || document.body || document.documentElement;
        if (!parent || typeof document.createElement !== 'function' || typeof parent.appendChild !== 'function') {
          reject(_githubCardError());
          return;
        }
        var script = document.createElement('script');
        script.async = false;
        script.src = url;
        script.onload = function() { resolve(); };
        script.onerror = function() {
          if (script.parentNode && typeof script.parentNode.removeChild === 'function') {
            script.parentNode.removeChild(script);
          }
          reject(_githubCardError());
        };
        parent.appendChild(script);
      });
    }
    function _ensureGithubCardModules() {
      if (_githubCardModulesReady()) return Promise.resolve();
      if (modules) return modules;
      var query = _githubCardAssetQuery();
      var load = _loadGithubCardAsset(GITHUB_CARD_ASSETS[0] + query)
        .then(function() { return _loadGithubCardAsset(GITHUB_CARD_ASSETS[1] + query); })
        // Both expected APIs are validated after onload, before anything is invoked.
        .then(function() { if (!_githubCardModulesReady()) throw _githubCardError(); });
      // A failure keeps only this FIXED error (the failed tag is already gone) and clears the cache.
      modules = load.catch(function() {
        modules = null;
        throw _githubCardError();
      });
      return modules;
    }
    // The owner is captured BEFORE any asset is fetched: no current lease, no load, no private
    // activity. The same facade, capture() lease and token must all still hold after the assets settle.
    function _captureGithubCardOwner() {
      if (typeof window === 'undefined') return null;
      var access = window.CTMRootPrivateAccess;
      if (!access || typeof access.capture !== 'function' || typeof access.isCurrent !== 'function') return null;
      var lease = null;
      try { lease = access.capture(); } catch (error) { return null; }
      if (!lease) return null;
      try { if (access.isCurrent(lease) !== true) return null; } catch (error) { return null; }
      return { access: access, lease: lease, token: _githubCardToken() };
    }
    function _githubCardOwnerCurrent(owner) {
      if (!owner) return false;
      try {
        return window.CTMRootPrivateAccess === owner.access
          && owner.access.capture() === owner.lease
          && owner.access.isCurrent(owner.lease) === true
          && _githubCardToken() === owner.token;
      } catch (error) { return false; }
    }
    // Started alongside the GWS load and deliberately never awaited by it, so no GitHub outcome can
    // disturb the Google/macOS/Slack load. The modules are static code, so a warm load is shared by
    // every later owner; only the owner guard and the card publication are per invocation.
    function _startGithubCard() {
      var owner = _captureGithubCardOwner();
      if (!owner) return null;
      return _ensureGithubCardModules().then(function() {
        if (!_githubCardOwnerCurrent(owner)) return null;
        return window.CTMSetupGitHubAccounts.loadConnectedAccounts({
          window: window,
          getToken: function() { return _githubCardToken(); },
          setupToast: function(message, type) { return setupToast(message, type); },
        });
      }).catch(function() {
        // The fixed failure is reported ONLY while the captured owner is still current.
        if (_githubCardOwnerCurrent(owner)) setupToast(GITHUB_CARD_LOAD_FAILED, 'error');
        return null;
      });
    }

    return _startGithubCard;
  }

  return Object.freeze({ createGitHubCardBootstrap });
});
