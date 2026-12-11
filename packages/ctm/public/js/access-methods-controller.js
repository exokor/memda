// public/js/access-methods-controller.js — the thin driver for the "Access methods" group.
//
// The thin driver for the "Access methods" group: it talks to the five routes through an injected
// `fetchJson`, keeps the descriptor and the in-flight preview, and owns the ONE localStorage dismissal
// store and the revert countdown text. It renders through an injected `render(state)`; the
// VIEW is public/js/access-methods-view.js, and a caller builds notices with
// `AccessMethodsView.accessNoticesFor(state.view, { machineId, dismissed, preview, error, now })`.
//
// Routes (`?machine=<id>` names a remote box; the local box omits it):
//   GET  /api/access-methods
//   POST /api/access-methods/preview  {changes:[{id,enabled,value?}]}
//   POST /api/access-methods/apply    {changes:[...], previewRevision?}
//   POST /api/access-methods/confirm  {changeId}
//   POST /api/access-methods/rollback {changeId}
//
// NOTHING is applied before the owner presses Apply: a toggle only calls `preview()`; only `apply()`
// sends a mutating write. `load()` reports `machine_unreachable` into `state.error`, which the
// caller renders through the view's notice builder. Every storage read and write is inside try/catch.

(function (root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.AccessMethodsController = api;
}(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  var ROUTE = '/api/access-methods';
  var DISMISS_KEY = 'ctm.accessMethods.dismissed';
  var MAX_DISMISSALS = 200;

  function text(value) { return String(value == null ? '' : value); }
  function isRecord(value) { return !!value && typeof value === 'object' && !Array.isArray(value); }
  function rootObject() {
    if (typeof globalThis !== 'undefined' && globalThis) return globalThis;
    if (typeof window !== 'undefined' && window) return window;
    return null;
  }

  /** m:ss; clamped at 0:00 once the deadline is past or unreadable. */
  function countdownLabel(deadline, now) {
    var d = Number(deadline);
    if (!Number.isFinite(d)) return '0:00';
    var n = Number.isFinite(Number(now)) ? Number(now) : Date.now();
    var total = Math.floor(Math.max(0, d - n) / 1000);
    var s = total % 60;
    return Math.floor(total / 60) + ':' + (s < 10 ? '0' + s : String(s));
  }

  function normalizeChanges(change) {
    if (Array.isArray(change)) return change.filter(isRecord);
    return isRecord(change) ? [change] : [];
  }

  /**
   * @param {{fetchJson:(url:string, init?:object)=>Promise<{ok?:boolean,status?:number,data?:object}>,
   *   storage?:object, now?:()=>number, render?:(state:object)=>void}} deps
   */
  function createAccessMethodsController(deps) {
    var d = isRecord(deps) ? deps : {};
    var fetchJson = typeof d.fetchJson === 'function' ? d.fetchJson : null;
    var storage = d.storage !== undefined ? d.storage : (rootObject() ? rootObject().localStorage : null);
    var now = typeof d.now === 'function' ? d.now : Date.now;
    var render = typeof d.render === 'function' ? d.render : function () {};

    var state = {
      machineId: '',
      view: null,
      error: null,
      loading: false,
      preview: null,
      previewChange: null,
      dismissed: readDismissed(),
    };

    function urlFor(path, machineId) {
      var base = ROUTE + path;
      return machineId ? base + '?machine=' + encodeURIComponent(machineId) : base;
    }

    function request(method, path, machineId, body) {
      if (!fetchJson) return Promise.resolve({ ok: false, status: 0, data: null, code: 'read_failed' });
      var init = { method: method };
      if (body !== undefined) init.body = body;
      return Promise.resolve()
        .then(function () { return fetchJson(urlFor(path, machineId), init); })
        .then(function (result) {
          var r = isRecord(result) ? result : {};
          var data = isRecord(r.data) ? r.data : null;
          var ok = r.ok === true || (r.ok === undefined && r.status >= 200 && r.status < 300);
          var code = data && data.code ? text(data.code) : null;
          return { ok: !!ok, status: Number(r.status) || (ok ? 200 : 0), data: data, code: code };
        })
        .catch(function () {
          return { ok: false, status: 0, data: null, code: 'read_failed' };
        });
    }

    /** The raw dismissal map, or {} when storage is unreadable/blocked — never a throw. */
    function readDismissed() {
      try {
        var raw = storage ? storage.getItem(DISMISS_KEY) : null;
        var parsed = raw ? JSON.parse(raw) : null;
        return isRecord(parsed) ? parsed : {};
      } catch (error) {
        return {}; /* expected: private mode / corrupt record — nothing is dismissed */
      }
    }

    /** Write the map, capped at 200 by evicting the OLDEST dismissals. Never a throw. */
    function writeDismissed(map) {
      var record = isRecord(map) ? map : {};
      var keys = Object.keys(record);
      if (keys.length > MAX_DISMISSALS) {
        keys.sort(function (a, b) { return Number(record[a]) - Number(record[b]); });
        while (keys.length > MAX_DISMISSALS) delete record[keys.shift()];
      }
      try {
        if (storage) storage.setItem(DISMISS_KEY, JSON.stringify(record));
      } catch (error) {
        /* expected: storage blocked — the in-memory map still hides the notice this session */
      }
      return record;
    }

    function snapshot() {
      return {
        machineId: state.machineId,
        view: state.view,
        error: state.error,
        loading: state.loading,
        preview: state.preview,
        previewChange: state.previewChange,
        dismissed: state.dismissed,
      };
    }
    function paint() { render(snapshot()); }

    /** GET the descriptor. A `machine_unreachable` failure is kept as state, not thrown. */
    function load(machineId) {
      state.machineId = text(machineId);
      state.loading = true;
      paint();
      return request('GET', '', state.machineId).then(function (result) {
        state.loading = false;
        if (result.ok) {
          state.view = result.data;
          state.error = null;
        } else {
          state.view = null;
          state.error = result.code || 'read_failed';
        }
        paint();
        return result;
      });
    }

    /** The inline preview. Sends a preview request only — never a change. */
    function preview(machineId, change) {
      var mid = text(machineId || state.machineId);
      var changes = normalizeChanges(change);
      return request('POST', '/preview', mid, { changes: changes }).then(function (result) {
        if (result.ok) {
          state.preview = result.data;
          state.previewChange = changes;
        } else {
          state.preview = null;
          state.error = result.code || state.error;
        }
        paint();
        return result;
      });
    }

    /** Apply: the FIRST call that changes anything. Carries the preview revision when known. */
    function apply(machineId, change) {
      var mid = text(machineId || state.machineId);
      var changes = normalizeChanges(change);
      if (!changes.length) changes = normalizeChanges(state.previewChange);
      var body = { changes: changes };
      if (state.view && Number.isFinite(Number(state.view.checkedAt))) body.previewRevision = Number(state.view.checkedAt);
      return request('POST', '/apply', mid, body).then(function (result) {
        if (result.ok) {
          if (isRecord(result.data) && isRecord(result.data.descriptor)) state.view = result.data.descriptor;
          state.preview = null;
          state.previewChange = null;
          state.error = null;
        } else {
          state.error = result.code || state.error;
        }
        paint();
        return result;
      });
    }

    /** Keep a self-reverting change. */
    function confirm(machineId, changeId) {
      return request('POST', '/confirm', text(machineId || state.machineId), { changeId: text(changeId) })
        .then(function (result) {
          if (result.ok && isRecord(state.preview) && text(state.preview.changeId) === text(changeId)) {
            state.preview = Object.assign({}, state.preview, { confirmedAt: now() });
          }
          paint();
          return result;
        });
    }

    /** Undo a ledger row; the response carries the fresh descriptor. */
    function rollback(machineId, changeId) {
      return request('POST', '/rollback', text(machineId || state.machineId), { changeId: text(changeId) })
        .then(function (result) {
          if (result.ok) {
            if (isRecord(result.data) && isRecord(result.data.descriptor)) state.view = result.data.descriptor;
            state.error = null;
          } else {
            state.error = result.code || state.error;
          }
          paint();
          return result;
        });
    }

    /** Remember a dismissal by fingerprint (timestamped, capped at 200). */
    function dismiss(fingerprint) {
      var key = text(fingerprint);
      if (!key) return false;
      var map = readDismissed();
      map[key] = now();
      state.dismissed = writeDismissed(map);
      paint();
      return true;
    }

    return {
      load: load,
      preview: preview,
      apply: apply,
      confirm: confirm,
      rollback: rollback,
      dismiss: dismiss,
      countdownLabel: countdownLabel,
      getState: snapshot,
      ROUTE: ROUTE,
      DISMISS_KEY: DISMISS_KEY,
      MAX_DISMISSALS: MAX_DISMISSALS,
    };
  }

  return {
    createAccessMethodsController: createAccessMethodsController,
    countdownLabel: countdownLabel,
    ROUTE: ROUTE,
    DISMISS_KEY: DISMISS_KEY,
    MAX_DISMISSALS: MAX_DISMISSALS,
  };
}));
