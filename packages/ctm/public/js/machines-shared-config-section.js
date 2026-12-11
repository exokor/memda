// public/js/machines-shared-config-section.js
//
// The ONE "Shared configuration" section the Machines page renders — the SAME module (and so the same
// bytes) on desktop (public/js/app/machines-page.js) and phone (public/m/machines.js). It shows GROUPS,
// never one row per key: the four config groups, the two credential groups with ONE share
// switch each, and the read-only "Signed in on each machine" block.
//
// Why the section self-mounts: the frozen page files (machines-page.js has ~8 lines of headroom,
// m/machines.js has 1) get exactly ONE guarded call each — `<mod>.machinesSharedConfigSectionHtml(deps)`
// appended to the body-html return — so the HTML, the fetch and the wiring all live here. The call
// returns the section shell and schedules a microtask that finds the node (the page sets innerHTML
// synchronously right after the body-html call) and runs `machinesSharedConfigMount` on it.
//
// The controller is a module singleton (ONE load per page, not one per poll re-render), and the DOM
// node it paints is resolved fresh on every repaint — the pages replace the panel wholesale.
//
// Classic script: top-level functions are globals, plus a guarded `module.exports` for the unit test.

var _MSC_DEFAULT_ESC = null;
function _mscEsc(input) {
  var fn = (typeof window !== 'undefined' && window.__mscEsc) || null;
  if (typeof fn === 'function') return fn(input);
  if (!_MSC_DEFAULT_ESC) {
    _MSC_DEFAULT_ESC = function (value) {
      return String(value == null ? '' : value).replace(/[&<>"']/g, function (ch) {
        return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch];
      });
    };
  }
  return _MSC_DEFAULT_ESC(input);
}

function _mscShared() {
  if (typeof PoolConfigShared !== 'undefined' && PoolConfigShared && typeof PoolConfigShared.poolConfigGroupsHtml === 'function') return PoolConfigShared;
  if (typeof window !== 'undefined' && window.PoolConfigShared && typeof window.PoolConfigShared.poolConfigGroupsHtml === 'function') return window.PoolConfigShared;
  if (typeof module === 'object' && module.exports && typeof require === 'function') {
    try {
      var required = require('./pool-config-shared.js');
      if (required && typeof required.poolConfigGroupsHtml === 'function') return required;
    } catch (e) { /* expected: a bare harness without the presenter — callers degrade, never throw */ }
  }
  return null;
}

// The honesty sentence, verbatim. It is the shared module's own constant when that
// module is present (so the two files can never drift); the plain copy below keeps the confirmation
// honest even on a page that somehow loaded this file without pool-config-shared.js.
var MSC_UNSHARE_HONESTY = 'If that machine is lost or untrusted, revoke the Google access at myaccount.google.com/permissions and replace the AI provider keys at each provider.';

function mscUnshareConfirmText(groupId) {
  var shared = _mscShared();
  if (shared && typeof shared.POOL_UNSHARE_CONFIRM === 'string' && shared.POOL_UNSHARE_CONFIRM) return shared.POOL_UNSHARE_CONFIRM;
  return 'Stop sharing? This removes the pool copies from the other machines on their next sweep. '
    + 'It cannot revoke a credential a machine has already read. ' + MSC_UNSHARE_HONESTY;
}

// ONE confirmation for a switch turning OFF; turning it ON asks nothing.
function mscConfirmOff(groupId) {
  var text = mscUnshareConfirmText(groupId);
  if (typeof window === 'undefined' || typeof window.confirm !== 'function') return true;
  return window.confirm(text) === true;
}

// The section shell (used as the first paint and as the test's fixed frame).
function mscSectionShell(bodyHtml) {
  return '<section class="machines-shared-config" data-shared-config aria-labelledby="shared-config-title">'
    + '<div class="msc-head">'
    + '<h3 id="shared-config-title">Shared configuration</h3>'
    + '<span class="msc-note">set once, every machine uses it</span>'
    + '</div>'
    + '<div class="msc-body" data-shared-config-body>' + bodyHtml + '</div>'
    + '</section>';
}

var MSC_LOADING_HTML = 'Loading shared configuration…';

// ── the section's styles ────────────────────────────────────────────────────
// Real app CSS, shipped by the module and injected ONCE per document (the same idiom
// public/js/screenshot-pickup-ui.js and public/js/review-doc-blocks.js already use). Everything is
// scoped under `.machines-shared-config`, so nothing here can restyle an existing card. Colours reuse
// the theme tokens with dark-theme fallbacks, exactly as public/css/machine-hub.css does. The intended
// home is the Machines stylesheet both shells link, public/css/machine-access.css; instead this
// module injects the same block from here so the file stays self-contained.
var MSC_STYLE_ID = 'machines-shared-config-style';
var MSC_STYLE_LINES = [
  '.machines-shared-config{border:1px solid var(--border,rgba(255,255,255,.09));border-radius:10px;background:var(--bg-panel,var(--bg-light,#1f2335));padding:10px 12px;font-size:12px;color:var(--fg,#c0caf5);box-sizing:border-box;max-width:100%;min-width:0;overflow-wrap:anywhere}',
  // The phone Machines card is a single-column grid with no explicit track, so its `auto` track sizes
  // to this section's max-content (~513px) and the card overflows the 390px screen (clipped by the
  // `#app-main{overflow:hidden}` shell). Pin the one track to the card's own width so the section — and
  // its long "Not counted" line — can never widen the card past the viewport.
  '#phone-machines-card{grid-template-columns:minmax(0,1fr)}',
  '#phone-machines-card .machines-shared-config{margin-top:10px;max-width:100%}',
  '.machines-shared-config .msc-head{display:flex;align-items:baseline;gap:8px;flex-wrap:wrap}',
  '.machines-shared-config .msc-head h3{margin:0;font-size:13px;font-weight:600}',
  '.machines-shared-config .msc-note{font-size:11px;color:var(--fg-dim,#565f89)}',
  '.machines-shared-config .msc-body{display:flex;flex-direction:column;gap:6px;margin-top:8px;min-width:0;max-width:100%}',
  '.machines-shared-config .msc-body:empty{display:none}',
  '.machines-shared-config .msc-loading,.machines-shared-config .msc-empty{font-size:12px;color:var(--fg-dim,#565f89)}',
  '.machines-shared-config .msc-error{font-size:12px;color:var(--red,#f7768e)}',
  '.machines-shared-config .pool-config-group,.machines-shared-config .pool-cred-group,.machines-shared-config .pool-machine-only{border:1px solid var(--border,rgba(255,255,255,.09));border-radius:6px;background:color-mix(in srgb,var(--fg,#c0caf5) 4%,transparent);padding:6px 8px;box-sizing:border-box;max-width:100%;min-width:0}',
  '.machines-shared-config .pool-config-group-head{display:flex;align-items:baseline;gap:8px;flex-wrap:wrap;cursor:pointer}',
  '.machines-shared-config .pool-config-group-label,.machines-shared-config .pool-cred-label,.machines-shared-config .pool-machine-only-title{font-weight:600;color:var(--fg,#c0caf5)}',
  '.machines-shared-config .pool-machine-only-title{font-size:11px;color:var(--fg-dim,#565f89)}',
  '.machines-shared-config .pool-config-group-summary{font-size:11px;color:var(--fg-dim,#565f89);overflow-wrap:anywhere;min-width:0}',
  '.machines-shared-config .pool-config-group-count{margin-left:auto;font-size:11px;color:var(--accent,#7aa2f7);white-space:nowrap}',
  '.machines-shared-config .pool-config-group-reason{font-size:11px;color:var(--red,#f7768e);overflow-wrap:anywhere;min-width:0}',
  // An open group shows one line per key with the help text dimmed beneath it.
  '.machines-shared-config .pool-config-help{display:block;font-size:11px;color:var(--fg-dim,#565f89);overflow-wrap:anywhere}',
  // The one dim line naming stale machines that were left out of the chips and counts. It holds a
  // long, comma-separated list, so it must WRAP (white-space:normal + overflow-wrap:anywhere) and never
  // widen its flex column past the phone's 390px viewport.
  '.machines-shared-config .pool-config-not-counted{font-size:11px;color:var(--fg-dim,#565f89);white-space:normal;overflow-wrap:anywhere;word-break:break-word;min-width:0;max-width:100%}',
  // A group's values show ONCE — the collapsed row carries the one-line summary, the open
  // row carries each key's own line, and the summary steps aside so the two never show it at once.
  '.machines-shared-config .pool-config-group[open]>.pool-config-group-head .pool-config-group-summary,.machines-shared-config .pool-config-group[open]>.pool-config-group-head .pool-config-group-reason{display:none}',
  '.machines-shared-config .pool-config-group-machines,.machines-shared-config .pool-cred-machines,.machines-shared-config .pool-machine-only-rows{display:flex;flex-wrap:wrap;gap:6px;margin-top:6px;min-width:0;max-width:100%}',
  '.machines-shared-config .pool-config-chip,.machines-shared-config .pool-cred-chip,.machines-shared-config .pool-mo-row{border:1px solid var(--border,rgba(255,255,255,.09));border-radius:999px;padding:1px 8px;font-size:11px;color:var(--fg-dim,#565f89);max-width:100%;overflow-wrap:anywhere;word-break:break-word}',
  '.machines-shared-config .pool-config-key{font-size:11px;color:var(--fg-dim,#565f89);margin-top:3px}',
  '.machines-shared-config .pool-config-pool-name{color:var(--fg,#c0caf5)}',
  '.machines-shared-config .pool-cred-head{display:flex;align-items:center;gap:10px;flex-wrap:wrap}',
  '.machines-shared-config .pool-cred-share{margin-left:auto;display:inline-flex;align-items:center;gap:4px;font-size:12px;color:var(--fg-dim,#565f89)}',
  '.machines-shared-config .pool-cred-items{font-size:11px;color:var(--fg-dim,#565f89);margin-top:2px;overflow-wrap:anywhere}',
];

// Inject the stylesheet once. A document with no head, a head that cannot append, or no
// createElement (a bare test harness) is a no-op, never a throw.
function mscEnsureStyles(doc) {
  var d = doc || (typeof document !== 'undefined' && document) || null;
  if (!d || !d.head || typeof d.head.appendChild !== 'function' || typeof d.createElement !== 'function') return null;
  if (typeof d.getElementById === 'function' && d.getElementById(MSC_STYLE_ID)) return null;
  var style = d.createElement('style');
  if (!style) return null;
  style.id = MSC_STYLE_ID;
  style.textContent = MSC_STYLE_LINES.join('\n');
  d.head.appendChild(style);
  return style;
}

/**
 * The section body for a loaded `data` object:
 *   data = { config: <GET /api/pool/config body>, credentials: <GET /api/pool/credentials/status body>,
 *            loading: boolean, error: string, notApplicable: boolean }
 * `data.config` renders the four config groups; `data.credentials` adds the two credential groups and
 * the read-only machine-only block. Every interpolated value goes through `opts.escape`.
 */
function sharedConfigSectionHtml(data, opts) {
  var shared = _mscShared();
  var esc = (opts && typeof opts.escape === 'function') ? opts.escape : _mscEsc;
  var d = data || {};
  if (d.notApplicable) {
    return '<div class="msc-empty">Pool settings do not apply to this CTM instance: it is not part of a machine pool.</div>';
  }
  if (d.error) return '<div class="msc-error">' + esc(d.error) + '</div>';
  if (d.loading || (!d.config && !d.credentials)) return '<div class="msc-loading">' + esc(MSC_LOADING_HTML) + '</div>';
  if (!shared) return '<div class="msc-empty">Shared configuration is unavailable.</div>';
  // The section module owns the clock: one `now` for this paint, injectable for tests.
  var now = (opts && typeof opts.now === 'number') ? opts.now : Date.now();
  var rows = (d.config && Array.isArray(d.config.registers)) ? shared.poolConfigRows(d.config) : [];
  var staleHtml = rows.length ? shared.poolConfigStaleLine(rows, { escape: esc, now: now }) : '';
  var configHtml = rows.length ? shared.poolConfigGroupsHtml(rows, { escape: esc, now: now }) : '';
  // The same stale set the config chips drop, as an id→true map, so the credential groups drop
  // those machines too — a box gone quiet shows no chip in either place.
  var staleIds = {};
  if (rows.length) {
    shared.poolConfigStaleMachines(rows, now).forEach(function (m) {
      var id = m && (m.instanceId == null ? m.name : m.instanceId);
      if (id != null) staleIds[id] = true;
    });
  }
  var credGroups = (d.credentials && Array.isArray(d.credentials.groups)) ? d.credentials.groups : [];
  // The credential chips name THIS machine "This machine", the SAME id the config rows use
  // (the config snapshot's own instanceId — poolConfigSelfRow). Without it the status payload's self
  // row (whose displayName is empty) would fall back to the raw instance id.
  var selfInstanceId = (d.config && d.config.instanceId != null) ? d.config.instanceId : null;
  var credHtml = credGroups.map(function (group) { return shared.poolCredentialGroupHtml(group, { escape: esc, staleInstanceIds: staleIds, selfInstanceId: selfInstanceId }); }).join('');
  var machineOnly = (d.credentials && Array.isArray(d.credentials.machineOnly)) ? d.credentials.machineOnly : [];
  var moHtml = shared.poolMachineOnlyHtml(machineOnly, { escape: esc });
  return staleHtml + configHtml + credHtml + moHtml;
}

/**
 * The page entry (the ONE guarded call in machines-page.js / m/machines.js). Returns the section shell
 * and schedules a mount that fills it once it is in the DOM.
 * `deps` = { fetchJson } | { json, url } (desktop) | { api } (phone), plus esc, toast, confirmOff.
 */
function machinesSharedConfigSectionHtml(deps) {
  mscEnsureStyles(null);
  scheduleSharedConfigMount(deps);
  return mscSectionShell(MSC_LOADING_HTML);
}

// Mount on a microtask: both callers build the section html and assign it to `innerHTML` in the SAME
// synchronous task (machines-page.js:794, m/machines.js:849), so by the time the microtask runs the
// `[data-shared-config]` node is in the DOM. No timer: a `setTimeout` here would register a
// stabilization recovery-timer surface for what is a one-shot DOM adoption, not a retry.
function scheduleSharedConfigMount(deps) {
  if (typeof document === 'undefined' || !document || typeof document.querySelector !== 'function') return;
  if (typeof queueMicrotask !== 'function') return;
  queueMicrotask(function () {
    var root = document.querySelector('[data-shared-config]');
    if (root) machinesSharedConfigMount(root, deps);
  });
}

// Normalize the page's transport into one `fetchJson(path, init) -> Promise<data>`. The desktop hands
// the machines-page json+url pair; the phone hands its own `api`; a caller may hand `fetchJson` direct.
function mscFetchJson(deps) {
  var d = deps || {};
  if (typeof d.fetchJson === 'function') return d.fetchJson;
  if (typeof d.json === 'function' && typeof d.url === 'function') {
    return function (path, init) {
      return d.json(d.url(path), init || {}).then(function (r) {
        if (!r || !r.ok) throw Object.assign(new Error('HTTP ' + ((r && r.status) || 0)), { status: (r && r.status) || 0, body: (r && r.data) || null });
        return r.data;
      });
    };
  }
  if (typeof d.api === 'function') return d.api;
  return null;
}

function mscControllerFactory() {
  if (typeof createPoolConfigController === 'function') return createPoolConfigController;
  if (typeof PoolConfigController === 'object' && PoolConfigController && typeof PoolConfigController.createPoolConfigController === 'function') return PoolConfigController.createPoolConfigController;
  if (typeof module === 'object' && module.exports && typeof require === 'function') {
    try { return require('./pool-config-controller.js').createPoolConfigController; } catch (e) { return null; /* expected: a bare harness without the controller */ }
  }
  return null;
}

// ── the mounted controller and its paint ────────────────────────────────────────────────────────
// ONE per page: a poll re-render replaces the panel node, not the load. Tests may reset it.
var _mscController = null;
var _mscDeps = null;

function mscResetSharedConfig() {
  _mscController = null;
  _mscDeps = null;
}

function mscLiveRoot() {
  if (typeof document === 'undefined' || !document || typeof document.querySelector !== 'function') return null;
  return document.querySelector('[data-shared-config]');
}

// Paint the controller's current state into whatever `[data-shared-config]` node is live right now.
function machinesSharedConfigRepaint() {
  var root = mscLiveRoot();
  if (!root || !_mscController || typeof root.querySelector !== 'function') return null;
  var body = root.querySelector('[data-shared-config-body]');
  if (body) {
    body.innerHTML = sharedConfigSectionHtml({
      config: _mscController.snapshot(),
      credentials: _mscController.status(),
      loading: !_mscController.state.loaded,
      error: _mscController.error(),
      notApplicable: _mscController.notApplicable(),
    }, { escape: (_mscDeps && _mscDeps.esc) || _mscEsc });
  }
  return _mscController;
}

/**
 * Bind the section at `root` to the page's singleton controller and paint its body. Idempotent: a
 * re-render that reuses the node does not double-bind, and a fresh node does not re-load.
 */
function machinesSharedConfigMount(root, deps) {
  if (!root) return null;
  var make = mscControllerFactory();
  if (!make) return null;
  if (!_mscController) {
    _mscDeps = deps || {};
    _mscController = make({
      fetchJson: mscFetchJson(_mscDeps),
      esc: _mscDeps.esc,
      toast: _mscDeps.toast,
      confirmOff: _mscDeps.confirmOff || mscConfirmOff,
      onReload: function () { machinesSharedConfigRepaint(); },
    }) || null;
  }
  if (!_mscController) return null;
  _mscController.wire(root);
  if (!_mscController.state.loaded && !_mscController.state.loading) {
    var done = _mscController.load(true);
    if (done && typeof done.then === 'function') done.then(machinesSharedConfigRepaint, machinesSharedConfigRepaint);
  }
  machinesSharedConfigRepaint();
  return _mscController;
}

var MachinesSharedConfigSection = {
  MSC_LOADING_HTML: MSC_LOADING_HTML,
  MSC_STYLE_ID: MSC_STYLE_ID,
  MSC_STYLE_LINES: MSC_STYLE_LINES,
  mscEnsureStyles: mscEnsureStyles,
  MSC_UNSHARE_HONESTY: MSC_UNSHARE_HONESTY,
  mscUnshareConfirmText: mscUnshareConfirmText,
  mscConfirmOff: mscConfirmOff,
  sharedConfigSectionHtml: sharedConfigSectionHtml,
  machinesSharedConfigSectionHtml: machinesSharedConfigSectionHtml,
  machinesSharedConfigMount: machinesSharedConfigMount,
  machinesSharedConfigRepaint: machinesSharedConfigRepaint,
  mscSectionShell: mscSectionShell,
  mscFetchJson: mscFetchJson,
  mscResetSharedConfig: mscResetSharedConfig,
};

if (typeof module === 'object' && module.exports) module.exports = MachinesSharedConfigSection;
if (typeof window !== 'undefined') window.MachinesSharedConfigSection = MachinesSharedConfigSection;
