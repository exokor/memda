// public/js/access-methods-mount.js — mount glue for the "Access methods" group.
//
// The ONE surface-neutral glue between the pure view (public/js/access-methods-view.js) and the
// controller (public/js/access-methods-controller.js). Desktop (public/js/app/machines-page.js) and
// phone both call `AccessMethodsMount.create(deps)` once per page, then:
//
//   * `htmlFor(machineId, isSelf)` from their card builder — the group's HTML for that machine, or ''
//     while the first load is still in flight (it schedules `ensureLoaded` + `rerender` on a microtask);
//     the self card keys '' (no `?machine=`), a peer its instance id;
//   * `bind(root)` once on the page root that holds every card — ONE delegated click/change pair that
//     drives the controller and then `rerender`s.
//
// It owns NO markup (the view does) and no request code (the controller does). It caches one controller
// per machine, shows the inline preview (the view's `accessPreviewHtml`, so Apply/Cancel are reachable),
// and ticks the revert countdown with ONE interval per page that clears itself when nothing counts
// down. Preview first, never apply before Apply: every mode/method/toggle control calls `preview()` only.
//
// `deps` = {
//   view:       AccessMethodsView (required) — the pure builders;
//   controller: a factory `(machineId) => controller`, OR the controller MODULE
//               `{createAccessMethodsController}` together with `fetchJson`;
//   fetchJson:  `(url, init) => Promise<{ok,status,data}>` — used with the module form only;
//   storage:    dismissal store (defaults to the controller's own);
//   rerender:   `() => void`, the surface's repaint (default: no-op);
//   now:        `() => ms` (default Date.now);
//   setInterval, clearInterval, intervalMs — countdown seams for tests.
// }

(function (root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.AccessMethodsMount = api;
}(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  // The view's group open tag; the preview is inserted as its FIRST child, where the owner looks first.
  var GROUP_OPEN = '<div class="access-methods-group" data-access-group="methods">';
  var DEFAULT_INTERVAL_MS = 1000;

  function text(value) { return String(value == null ? '' : value); }
  function isRecord(value) { return !!value && typeof value === 'object' && !Array.isArray(value); }

  /** The controller factory, from either a factory function or the controller module + fetchJson. */
  function controllerFactory(d) {
    if (typeof d.controller === 'function') return d.controller;
    var mod = d.controller;
    if (mod && typeof mod.createAccessMethodsController === 'function') {
      return function () {
        return mod.createAccessMethodsController({
          fetchJson: d.fetchJson, storage: d.storage, now: d.now,
          render: function () {},   // the mount owns the repaint cadence, so the controller stays silent
        });
      };
    }
    return null;
  }

  function create(deps) {
    var d = isRecord(deps) ? deps : {};
    var view = d.view || null;
    var makeController = controllerFactory(d);
    var rerender = typeof d.rerender === 'function' ? d.rerender : function () {};
    var now = typeof d.now === 'function' ? d.now : function () { return Date.now(); };
    var tick = typeof d.setInterval === 'function' ? d.setInterval
      : (typeof setInterval === 'function' ? setInterval : null);
    var untick = typeof d.clearInterval === 'function' ? d.clearInterval
      : (typeof clearInterval === 'function' ? clearInterval : null);
    var intervalMs = Number.isFinite(Number(d.intervalMs)) ? Number(d.intervalMs) : DEFAULT_INTERVAL_MS;

    // Every map is prototype-free: a machine id (or a fingerprint) is never allowed to reach Object.
    var controllers = Object.create(null);
    var loading = Object.create(null);
    var loaded = Object.create(null);
    var previews = Object.create(null);
    var domToKey = Object.create(null);   // card `data-machine-id` -> controller key ('' is the self card)
    var scheduled = Object.create(null);
    var boundRoot = null;
    var countdownTimer = null;

    /** The controller key for a call: the self card collapses to '' (no `?machine=`). */
    function keyFor(machineId, isSelf) {
      if (isSelf === true) return '';
      var raw = text(machineId);
      if (!raw) return '';
      return Object.prototype.hasOwnProperty.call(domToKey, raw) ? domToKey[raw] : raw;
    }

    function controllerFor(key) {
      if (!makeController) return null;
      if (!controllers[key]) {
        try {
          controllers[key] = makeController(key) || null;
        } catch (error) {
          controllers[key] = null; /* expected: a surface factory that throws must not break the page */
        }
      }
      return controllers[key];
    }

    function readPreview(c) {
      var st = c && typeof c.getState === 'function' ? c.getState() : null;
      return (st && st.preview) || null;
    }
    function flushPreviewPull(c, key) { previews[key] = readPreview(c); }

    function onMicrotask(fn) {
      if (typeof queueMicrotask === 'function') { queueMicrotask(fn); return; }
      if (typeof Promise === 'function') { Promise.resolve().then(fn); return; }
      try { fn(); } catch (error) { /* expected: no microtask seam — the card stays empty rather than throwing */ }
    }

    function schedule(key) {
      if (scheduled[key]) return;
      scheduled[key] = true;
      onMicrotask(function () {
        scheduled[key] = false;
        ensureLoaded(key);
      });
    }

    /** Load the descriptor for `machineId` ONCE; a failure is the controller's `machine_unreachable`. */
    function ensureLoaded(machineId, isSelf) {
      var key = keyFor(machineId, isSelf);
      if (loaded[key] || loading[key]) return Promise.resolve(false);
      var c = controllerFor(key);
      if (!c || typeof c.load !== 'function') { loaded[key] = true; return Promise.resolve(false); }
      loading[key] = true;
      return Promise.resolve(c.load(key)).then(function () {
        loading[key] = false; loaded[key] = true;
        flushPreviewPull(c, key);
        refresh();
        return true;
      }, function () {
        loading[key] = false; loaded[key] = true;
        refresh();
        return false;
      });
    }

    /** Insert the inline preview as the group's first child (the view builds its markup). */
    function withPreview(group, preview) {
      if (!preview || !view || typeof view.accessPreviewHtml !== 'function') return group;
      var html = view.accessPreviewHtml(preview);
      var at = group.indexOf(GROUP_OPEN);
      if (at < 0) return html + group;   // an unknown group shape still shows the preview, never drops it
      var cut = at + GROUP_OPEN.length;
      return group.slice(0, cut) + html + group.slice(cut);
    }

    /** The group's HTML for one machine — '' until its first load resolves. */
    function htmlFor(machineId, isSelf) {
      if (!view || typeof view.machinesCardAccessMethodsHtml !== 'function') return '';
      var self = isSelf === true;
      var raw = text(machineId);
      var key = self ? '' : raw;
      domToKey[raw] = key;
      if (!loaded[key]) { schedule(key); return ''; }
      var c = controllerFor(key);
      if (!c || typeof c.getState !== 'function') return '';
      var st = c.getState() || {};
      var group = view.machinesCardAccessMethodsHtml(st.view, {
        machineId: key,
        machineLabel: self ? '' : raw,
        dismissed: st.dismissed,
        preview: previews[key] || null,
        error: st.error,
        now: now(),
      });
      return withPreview(group, previews[key] || null);
    }

    // ── delegated dispatch ──────────────────────────────────────────────────────────────────────
    function refresh() {
      syncCountdown();
      rerender();
    }
    function settle(promise) {
      return Promise.resolve(promise).then(refresh, refresh);
    }

    function previewChange(key, c, change) {
      if (!change || !change.id || typeof c.preview !== 'function') { refresh(); return; }
      settle(Promise.resolve(c.preview(key, change)).then(function () { flushPreviewPull(c, key); }));
    }
    function applyChange(key, c) {
      if (typeof c.apply !== 'function') { refresh(); return; }
      settle(Promise.resolve(c.apply(key)).then(function (result) {
        var data = result && isRecord(result.data) ? result.data : null;
        if (data && data.revertDeadline != null) {
          var shown = previews[key] || {};
          previews[key] = {
            changeId: (Array.isArray(data.changeIds) && data.changeIds.length ? text(data.changeIds[0]) : text(shown.changeId)),
            revertDeadline: data.revertDeadline,
            restartNeeded: shown.restartNeeded === true,
            callerPath: shown.callerPath || null,
            remainingAudiences: Array.isArray(shown.remainingAudiences) ? shown.remainingAudiences : null,
            cutsOffCaller: true,
          };
        } else {
          previews[key] = null;
        }
      }));
    }
    function changeDone(key, c, method, changeId) {
      if (typeof c[method] !== 'function') { refresh(); return; }
      settle(Promise.resolve(c[method](key, changeId)).then(function () { previews[key] = null; }));
    }

    function dispatch(key, action, el) {
      if (!action) { refresh(); return; }
      var c = controllerFor(key);
      if (!c) { refresh(); return; }
      if (action === 'apply') { applyChange(key, c); return; }
      if (action === 'cancel') { previews[key] = null; refresh(); return; }
      if (action === 'keep') { changeDone(key, c, 'confirm', text(el.getAttribute('data-change-id'))); return; }
      if (action === 'undo') { changeDone(key, c, 'rollback', text(el.getAttribute('data-change-id'))); return; }
      // The mode control IS the outbound-only switch; the preview path shows the same change.
      if (action === 'mode' || action === 'preview_mode') {
        previewChange(key, c, { id: 'outbound_only', enabled: text(el.getAttribute('data-mode')) === 'away' });
        return;
      }
      if (action === 'toggle') {
        previewChange(key, c, { id: text(el.getAttribute('data-method')), enabled: text(el.getAttribute('data-enabled')) === 'true' });
        return;
      }
      refresh();
    }

    function closestControl(root, node) {
      var el = node;
      while (el) {
        if (typeof el.getAttribute === 'function') {
          if (el.getAttribute('data-access-dismiss') != null || el.getAttribute('data-access-action') != null) return el;
        }
        if (el === root) return null;
        el = el.parentNode;
      }
      return null;
    }
    function cardIdOf(root, node) {
      var el = node;
      while (el) {
        if (typeof el.getAttribute === 'function') {
          var id = el.getAttribute('data-machine-id');
          if (id != null) return id;
        }
        if (el === root) return '';
        el = el.parentNode;
      }
      return '';
    }

    function onEvent(root, event) {
      var node = event && event.target ? event.target : null;
      var el = closestControl(root, node);
      if (!el) return;
      var key = keyFor(cardIdOf(root, node));
      var fingerprint = el.getAttribute('data-access-dismiss');
      if (fingerprint != null) {
        var c = controllerFor(key);
        if (c && typeof c.dismiss === 'function') c.dismiss(fingerprint);
        refresh();
        return;
      }
      dispatch(key, text(el.getAttribute('data-access-action')), el);
    }

    /** ONE click/change pair per page root; a re-render that reuses the node never double-binds. */
    function bind(rootEl) {
      if (!rootEl || typeof rootEl.addEventListener !== 'function' || boundRoot === rootEl) return;
      boundRoot = rootEl;
      var handler = function (event) { onEvent(rootEl, event); };
      rootEl.addEventListener('click', handler, false);
      rootEl.addEventListener('change', handler, false);
    }

    // ── Countdown ─────────────────────────────────────────────────────────────────────
    /** Drop a preview whose deadline has passed, so the notice stops counting at 0:00. */
    function pruneExpired() {
      var t = Number(now());
      Object.keys(previews).forEach(function (key) {
        var p = previews[key];
        if (p && p.revertDeadline != null && Number.isFinite(Number(p.revertDeadline)) && Number(p.revertDeadline) <= t) previews[key] = null;
      });
    }
    function countdownActive() {
      var t = Number(now());
      var keys = Object.keys(previews);
      for (var i = 0; i < keys.length; i += 1) {
        var p = previews[keys[i]];
        if (p && p.revertDeadline != null && Number.isFinite(Number(p.revertDeadline))
          && Number(p.revertDeadline) > t && p.confirmedAt == null && p.revertedAt == null) return true;
      }
      return false;
    }
    /** ONE interval per page: started on the first live countdown, cleared when none is showing. */
    function syncCountdown() {
      pruneExpired();
      var active = countdownActive();
      if (active && countdownTimer == null && typeof tick === 'function') {
        countdownTimer = tick(function () { refresh(); }, intervalMs);
      } else if (!active && countdownTimer != null) {
        if (typeof untick === 'function') untick(countdownTimer);
        countdownTimer = null;
      }
    }

    return {
      htmlFor: htmlFor,
      bind: bind,
      ensureLoaded: ensureLoaded,
      css: view && typeof view.ACCESS_METHODS_CSS === 'string' ? view.ACCESS_METHODS_CSS : '',
    };
  }

  return { create: create, GROUP_OPEN: GROUP_OPEN };
}));
