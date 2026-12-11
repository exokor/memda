'use strict';
// Memda Location control.
//
// The composer's Location control — share / clear the user's approximate
// location, used for weather and local answers — used to live in the
// desktop-only panel (public/js/memda.js, its `memdaLocationStatus` block) and
// was reached from the conversation through `window.MD` hooks, so the phone page
// (which never loads memda.js) had no Location control at all. The logic is
// MOVED here unchanged: same endpoints (`GET/POST/DELETE /location`, the
// `/location/infer` IP fallback), same TTL, same confirm prompt, same rendered
// markup and `data-md-call` bindings.
//
// The module is surface-agnostic: it talks only to the `api` it is handed —
// `MemdaTransport.desktop(...)` on the desktop, `MemdaTransport.phone(...)` on
// the phone (see public/js/memda/transport.js). The shell
// (public/js/memda/shell.js) creates the ONE instance per surface and passes it
// to the chat view / conversation through mount options; there is no
// `window.MD` dependency anywhere on this path.
//
// All state is per instance (`create()` closes over it) — no module-level
// mutable state, so a surface can never see another surface's location.
//
// UMD wrapper mirrors public/js/memda/shell.js: browser global
// (`window.MemdaLocation`) and Node `require` for unit tests.
(function(root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.MemdaLocation = api;
})(typeof window !== 'undefined' ? window : globalThis, function() {
  'use strict';

  // Moved verbatim from memda.js (MEMDA_LOCATION_TTL_MS / the confirm text).
  var TTL_MS = 2 * 60 * 60 * 1000;
  var CONFIRM_PROMPT = 'Share approximate current location with Memda for weather and local answers?';

  // The host object the control reads its platform state from. The browser
  // global is the normal case; a Node test host installs `window` instead.
  function host() {
    if (typeof window !== 'undefined' && window) return window;
    return globalThis;
  }

  // Moved verbatim from memda.js `_messageNeedsLocation`.
  function messageNeedsLocation(message) {
    return /\b(weather|wheather|wether|temperature|rain|snow|forecast|outside|where\s+am\s+i|current\s+location|near\s+me|nearby|around\s+me|local\s+(weather|places?|restaurants?|coffee|time)|physically)\b|\bhow'?s\s+(?:the\s+)?whether\b|\bwhether\s+(?:today|tomorrow|outside)\b|天气|气温|我在哪|附近/i.test(String(message || ''));
  }

  function create(options) {
    options = options || {};
    var api = options.api || {};

    // Per-instance state (was memda.js's module-level `memdaLocationStatus` /
    // `memdaLocationPromptDeclined`).
    var status = {
      loaded: false,
      loading: false,
      location: null,
      stale: null,
      error: null,
    };
    var promptDeclined = false;

    function storage() {
      if (options.storage) return options.storage;
      try { return host().localStorage || null; } catch (error) { void error; return null; }
    }

    function apiGet(path, opts) {
      if (typeof api.get !== 'function') return Promise.reject(new Error('MemdaLocation: api.get is required'));
      return api.get(path, opts);
    }

    function apiPost(path, body, opts) {
      if (typeof api.post !== 'function') return Promise.reject(new Error('MemdaLocation: api.post is required'));
      return api.post(path, body, opts);
    }

    function apiDelete(path, opts) {
      // The transports (public/js/memda/transport.js) name DELETE `del`; the
      // `delete` spelling is accepted too so a hand-rolled test api works.
      var fn = typeof api.del === 'function' ? api.del : api['delete'];
      if (typeof fn !== 'function') return Promise.reject(new Error('MemdaLocation: api.del is required'));
      return fn.call(api, path, opts);
    }

    function toast(message) {
      if (typeof options.toast === 'function') { options.toast(message); return; }
      var fn = host().showToast;
      // Same as memda.js: a surface without the panel's toast silently no-ops.
      if (typeof fn === 'function') fn(message, '#f00');
    }

    function browserLocationSupported() {
      var nav = host().navigator || null;
      if (!nav || !nav.geolocation) return false;
      var win = host();
      if (win.isSecureContext) return true;
      var hostname = (win.location && win.location.hostname) || '';
      return /^(localhost|127\.0\.0\.1|\[::1\])$/.test(hostname);
    }

    function locationSource() {
      var nav = host().navigator || null;
      return /Android|iPhone|iPad|iPod/i.test((nav && nav.userAgent) || '')
        ? 'mobile_geolocation'
        : 'browser_geolocation';
    }

    function locationEnabled() {
      var store = storage();
      if (!store) return false;
      try { return store.getItem('memda.location.enabled') === '1'; } catch (error) { void error; return false; }
    }

    function setLocationEnabled(enabled) {
      var store = storage();
      if (!store) return;
      try {
        if (enabled) store.setItem('memda.location.enabled', '1');
        else store.removeItem('memda.location.enabled');
      } catch (error) { void error; /* expected: storage disabled (private mode / blocked cookies) */ }
    }

    function loadStatus() {
      status.loading = true;
      return apiGet('/location/status').then(function(resp) {
        var data = (resp && resp.data) || {};
        status.loaded = true;
        status.loading = false;
        status.location = data.location || null;
        status.stale = data.stale || null;
        status.error = null;
        return data;
      }).catch(function(err) {
        status.loaded = true;
        status.loading = false;
        status.error = (err && err.message) || 'Location unavailable';
        return null;
      });
    }

    function captureBrowserLocation() {
      if (!browserLocationSupported()) {
        return Promise.reject(new Error('Browser geolocation is unavailable in this context'));
      }
      var geolocation = host().navigator.geolocation;
      return new Promise(function(resolve, reject) {
        geolocation.getCurrentPosition(resolve, reject, {
          enableHighAccuracy: false,
          timeout: 8000,
          maximumAge: 10 * 60 * 1000,
        });
      });
    }

    function storeBrowserLocation(position) {
      var coords = position && position.coords;
      if (!coords) return Promise.reject(new Error('No coordinates returned'));
      return apiPost('/location', {
        lat: coords.latitude,
        lon: coords.longitude,
        accuracy_m: coords.accuracy,
        source: locationSource(),
        precision: 'coarse',
        captured_at: new Date(position.timestamp || Date.now()).toISOString(),
        ttl_ms: TTL_MS,
        permission_state: 'granted',
      }).then(function(resp) {
        if (resp && resp.data && resp.data.location) {
          status.loaded = true;
          status.location = resp.data.location;
          status.stale = null;
          status.error = null;
        }
        return resp;
      });
    }

    function applyLocationResponse(resp) {
      if (resp && resp.data && resp.data.location) {
        status.loaded = true;
        status.location = resp.data.location;
        status.stale = null;
        status.error = null;
      }
      return resp;
    }

    function inferIpLocation() {
      return apiPost('/location/infer', {}).then(function(resp) {
        if (resp && resp.error) throw new Error(resp.error);
        return applyLocationResponse(resp);
      });
    }

    function refreshBrowserLocation() {
      return captureBrowserLocation().then(storeBrowserLocation);
    }

    // Was memda.js's `_maybeRefreshLocationForMessage` — the terminal prompt
    // path's preflight, and the conversation's per-message refresh.
    function prepareForMessage(message) {
      if (!messageNeedsLocation(message)) return Promise.resolve();
      var useIpFallback = function(err) {
        if (err) status.error = (err && err.message) || 'Location unavailable';
        return inferIpLocation().catch(function(ipErr) {
          status.error = (ipErr && ipErr.message) || status.error || 'Location unavailable';
          return null;
        });
      };
      if (!browserLocationSupported()) {
        return useIpFallback();
      }
      return loadStatus().then(function(loaded) {
        if (loaded && loaded.available) return null;
        if (promptDeclined && !locationEnabled()) return useIpFallback();
        if (!locationEnabled()) {
          var ok = typeof options.confirm === 'function'
            ? options.confirm(CONFIRM_PROMPT)
            : (function() {
              var fn = host().confirm;
              return typeof fn === 'function' ? !!fn.call(host(), CONFIRM_PROMPT) : false;
            })();
          if (!ok) {
            promptDeclined = true;
            return useIpFallback();
          }
          setLocationEnabled(true);
        }
        return refreshBrowserLocation().catch(useIpFallback);
      });
    }

    // The conversation hands in its own token-guarded `weCall`, so the buttons
    // dispatch like every other conversation control (no inline handlers). The
    // two action names below are this module's own (`_locationShareNow` /
    // `_locationClear`); the panel's exports for this control were deleted, so
    // nothing outside the mounted instance answers to them.
    function renderControl(weCall) {
      var loc = status.location;
      var active = !!(loc && loc.fresh);
      var html = '<button class="memda-btn' + (active ? ' primary' : '') + '" style="font-size:11px;padding:4px 8px;white-space:nowrap"'
        + weCall('_locationShareNow') + ' title="' + (active ? 'Update current location' : 'Share current location') + '">'
        + (active ? 'Location on' : 'Location') + '</button>';
      if (active) html += '<button class="md-chat-search-clear"' + weCall('_locationClear') + ' title="Clear current location">&times;</button>';
      return html;
    }

    // Was the panel's share handler. On a host with no browser geolocation at all
    // (an insecure context, a browser without the API) the only way to answer a
    // location question is the same `/location/infer` the message preflight
    // already falls back to — so the button does that instead of only toasting.
    function shareNow() {
      promptDeclined = false;
      setLocationEnabled(true);
      if (!browserLocationSupported()) {
        return inferIpLocation().catch(function(err) {
          toast((err && err.message) || 'Location unavailable');
        });
      }
      return refreshBrowserLocation().catch(function(err) {
        toast((err && err.message) || 'Location unavailable');
      });
    }

    // Was the panel's clear handler.
    function clear() {
      setLocationEnabled(false);
      return apiDelete('/location').then(function() {
        status.loaded = true;
        status.location = null;
        status.stale = null;
        status.error = null;
      });
    }

    return {
      renderControl: renderControl,
      shareNow: shareNow,
      clear: clear,
      prepareForMessage: prepareForMessage,
      loadStatus: loadStatus,
    };
  }

  return { create: create, messageNeedsLocation: messageNeedsLocation, TTL_MS: TTL_MS };
});
