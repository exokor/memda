// public/js/pool-config-controller.js
//
// The ONE fetch/write glue for the pool configuration, extracted from the two copies that had
// grown in public/js/app/models-defaults.js (lines 378-495) and public/m/more.js (lines 586-749), so the new
// Machines page section is not a third. It is a classic script (no bundler, no module system); the
// page supplies its own transport, escaper and toast, and nothing here touches the DOM beyond the
// `host` it is handed, reads a clock, or reads localStorage.
//
// The page API this drives (same origin):
//   GET  /api/pool/config                       -> { instanceId, isHub, registers, members? }
//   GET  /api/pool/credentials/status           -> { groups, machineOnly }
//   PUT  /api/pool/config/<key>/override   { value }        (set this machine's own value)
//   DELETE /api/pool/config/<key>/override                  (clear it; the pool value returns)
//   PUT  /api/pool/credentials/share       { group, shared } (the share switch)
// A non-participant instance answers 409 { code: 'pool_dev_instance' } on both reads.

var _POOL_CTRL_SHARED = null;
function _poolCtrlShared() {
  if (_POOL_CTRL_SHARED) return _POOL_CTRL_SHARED;
  if (typeof PoolConfigShared !== 'undefined' && PoolConfigShared && typeof PoolConfigShared.poolConfigRows === 'function') _POOL_CTRL_SHARED = PoolConfigShared;
  else if (typeof window !== 'undefined' && window.PoolConfigShared && typeof window.PoolConfigShared.poolConfigRows === 'function') _POOL_CTRL_SHARED = window.PoolConfigShared;
  else if (typeof module === 'object' && module.exports && typeof require === 'function') {
    try { _POOL_CTRL_SHARED = require('./pool-config-shared.js'); } catch (e) { _POOL_CTRL_SHARED = null; /* expected: a bare harness without the presenter — callers degrade, never throw */ }
  }
  return _POOL_CTRL_SHARED;
}

// The URL for an override write: `machineId` (empty = this machine) rides as `&machine=`, the same
// spelling the hub forwards (lib/remote-machine-proxy.js PROXIED_ROUTES).
function _poolCtrlOverridePath(key, machineId) {
  var base = '/api/pool/config/' + encodeURIComponent(key) + '/override';
  var id = machineId === null || machineId === undefined ? '' : String(machineId).trim();
  return id ? base + '?machine=' + encodeURIComponent(id) : base;
}

function _poolCtrlStatus(err) {
  return Number(err && (err.status || (err.body && err.body.status))) || 0;
}

function _poolCtrlCode(err) {
  var body = (err && (err.body || err.payload)) || {};
  return String((err && err.code) || body.code || '');
}

/**
 * createPoolConfigController({ fetchJson, esc, toast, onReload, confirmOff }) ->
 *   { load, rows, groups, credentialGroups, machineOnly, snapshot, status, error, notApplicable,
 *     write, setShare, wire }
 *
 *   fetchJson(path, init) -> Promise<data>   the page's own transport (throws on non-2xx)
 *   esc(value)            -> string          the page's own escaper (defaults to a local one)
 *   toast(text)           -> void            optional; a failed write is reported here
 *   onReload()            -> void            optional; called after a successful write/reload
 *   confirmOff(groupId)   -> boolean         optional; asks before a share switch turns OFF
 */
function createPoolConfigController(options) {
  var opts = options || {};
  var fetchJson = typeof opts.fetchJson === 'function' ? opts.fetchJson : null;
  var esc = typeof opts.esc === 'function' ? opts.esc : function (v) { return String(v == null ? '' : v); };
  var toast = typeof opts.toast === 'function' ? opts.toast : function () {};
  var onReload = typeof opts.onReload === 'function' ? opts.onReload : function () {};
  var confirmOff = typeof opts.confirmOff === 'function' ? opts.confirmOff : null;
  var state = { loaded: false, loading: false, snapshot: null, status: null, error: '', notApplicable: false };

  function _request(path, init) {
    if (!fetchJson) return Promise.reject(Object.assign(new Error('no transport'), { code: 'no_transport' }));
    return Promise.resolve(fetchJson(path, init || {}));
  }

  // Both reads are best-effort: a missing credential route (an older server) must not hide the config
  // groups, and vice versa. A 409 pool_dev_instance on either marks the whole controller non-applicable.
  async function load(force) {
    if (state.loading) return state;
    if (state.loaded && !force) return state;
    state.loading = true;
    state.error = '';
    state.notApplicable = false;
    try {
      state.snapshot = await _request('/api/pool/config');
    } catch (err) {
      state.snapshot = null;
      if (_poolCtrlStatus(err) === 409 && _poolCtrlCode(err) === 'pool_dev_instance') state.notApplicable = true;
      else state.error = (err && err.message) || 'Could not load pool settings';
    }
    try {
      state.status = await _request('/api/pool/credentials/status');
    } catch (err) {
      state.status = null;
      if (_poolCtrlStatus(err) === 409 && _poolCtrlCode(err) === 'pool_dev_instance') state.notApplicable = true;
    }
    state.loading = false;
    state.loaded = true;
    return state;
  }

  function rows() {
    var shared = _poolCtrlShared();
    if (!shared || !state.snapshot || !Array.isArray(state.snapshot.registers)) return null;
    try { return shared.poolConfigRows(state.snapshot); } catch (e) { return []; }
  }

  // The config rows bucketed by poolConfigGroupOf, in POOL_CONFIG_GROUP_ORDER; an empty group is [].
  function groups() {
    var shared = _poolCtrlShared();
    var list = rows();
    var out = { model: [], approvals: [], appearance: [], other: [] };
    if (!shared || !list) return out;
    list.forEach(function (row) {
      var id = shared.poolConfigGroupOf(row.key);
      (out[id] || out.other).push(row);
    });
    return out;
  }

  function credentialGroups() {
    return (state.status && Array.isArray(state.status.groups)) ? state.status.groups : [];
  }

  function machineOnly() {
    return (state.status && Array.isArray(state.status.machineOnly)) ? state.status.machineOnly : [];
  }

  function snapshot() { return state.snapshot; }
  function status() { return state.status; }
  function error() { return state.error; }
  function notApplicable() { return state.notApplicable; }

  // Hand the controller a snapshot a caller has already read (the Defaults panel reads /api/pool/config
  // alongside its role rows), so mounting it there costs no second read and its write path still keys
  // "this machine" off the right instanceId. `status` is optional (the credential status payload).
  function setSnapshot(snap, credStatus) {
    state.snapshot = snap || null;
    if (credStatus !== undefined) state.status = credStatus || null;
    state.loaded = true;
    state.loading = false;
    state.error = '';
    return state;
  }

  // The select's option value is the shared module's stable value key; map it back to the real value.
  function _choiceValue(key, encoded) {
    var shared = _poolCtrlShared();
    var row = (rows() || []).find(function (r) { return r.key === key; });
    if (!shared || !row) return undefined;
    var choices = shared.poolConfigOverrideChoices(row);
    for (var i = 0; i < choices.length; i += 1) {
      if (shared.poolConfigValueKey(choices[i].value) === encoded) return choices[i].value;
    }
    return undefined;
  }

  // PUT (value !== undefined) or DELETE (value === undefined) on `machineId` ('' = this machine), then
  // re-read and re-render so the row shows what the store now holds.
  async function write(key, value, machineId) {
    var path = _poolCtrlOverridePath(key, machineId);
    var init = value === undefined
      ? { method: 'DELETE' }
      : { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: { value: value } };
    try {
      await _request(path, init);
    } catch (err) {
      var body = (err && (err.body || err.payload)) || {};
      toast(body.code === 'override_refused'
        ? ('Refused upstream: ' + (body.upstream_code || 'unknown'))
        : ('Could not save: ' + ((err && err.message) || err)));
      return false;
    }
    await load(true);
    onReload();
    return true;
  }

  // The share switch is a v1 register. Turning it OFF is confirmed with the honesty text.
  async function setShare(groupId, on) {
    var proceed = on === false && confirmOff ? confirmOff(groupId) : true;
    if (!proceed) return false;
    try {
      await _request('/api/pool/credentials/share', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: { group: groupId, shared: on === true } });
    } catch (err) {
      toast('Could not change sharing: ' + ((err && err.message) || err));
      return false;
    }
    await load(true);
    onReload();
    return true;
  }

  // ONE delegated listener per event on `host` (the section root), so a re-render never accumulates
  // handlers. `data-pool-action` = a config override control; `data-pool-share` = a credential switch.
  function wire(host) {
    if (!host || typeof host.addEventListener !== 'function' || host.__poolConfigWired) return host;
    host.__poolConfigWired = true;
    host.addEventListener('click', function (event) {
      var btn = event.target && event.target.closest ? event.target.closest('[data-pool-action]') : null;
      if (!btn || !host.contains(btn)) return;
      var machineEl = btn.closest('.pool-config-machine');
      var key = btn.getAttribute('data-pool-key') || '';
      var instance = btn.getAttribute('data-pool-instance') || '';
      var action = btn.getAttribute('data-pool-action');
      var self = (state.snapshot && state.snapshot.instanceId) || '';
      var target = instance && instance !== self ? instance : '';
      if (action === 'set') {
        var span = machineEl && machineEl.querySelector('.pool-config-choices');
        if (span) span.hidden = !span.hidden;
        return;
      }
      if (action === 'apply') {
        var select = machineEl && machineEl.querySelector('[data-pool-choices]');
        var value = _choiceValue(key, select ? select.value : '');
        if (value === undefined) return;
        write(key, value, target);
        return;
      }
      if (action === 'clear') write(key, undefined, target);
    });
    host.addEventListener('change', function (event) {
      var input = event.target && event.target.matches && event.target.matches('[data-pool-share]') ? event.target : null;
      if (!input || !host.contains(input)) return;
      var groupId = input.getAttribute('data-pool-share') || '';
      var on = input.checked === true;
      setShare(groupId, on).then(function (ok) { if (!ok) input.checked = !on; });
    });
    return host;
  }

  return {
    load: load,
    rows: rows,
    groups: groups,
    credentialGroups: credentialGroups,
    machineOnly: machineOnly,
    snapshot: snapshot,
    setSnapshot: setSnapshot,
    status: status,
    error: error,
    notApplicable: notApplicable,
    write: write,
    setShare: setShare,
    wire: wire,
    state: state,
    esc: esc,
  };
}

var PoolConfigController = { createPoolConfigController: createPoolConfigController };
if (typeof module === 'object' && module.exports) module.exports = PoolConfigController;
if (typeof window !== 'undefined') window.PoolConfigController = PoolConfigController;
