// public/js/fleet-settings-view.js — the "Fleet settings" surface.
//
// The ONE collapsed "Fleet settings" section that replaces the bottom setup toolbar and the
// scattered fleet-wide header controls. It is a PURE, DOM-free string+model module in the house
// style of public/js/machine-hub-presenter.js: top-level prefixed functions, one `FLEET_SETTINGS_VIEW`
// object, a guarded `module.exports`, NO clock reads, and ONLY literal relative requires (the public
// runtime closure guard refuses a non-literal loader such as `require(name)`).
//
// Structure, in order:
//   1. Main machine (+ optional Backup) and Apply — posts through the EXISTING population-assignment
//      path the config dialog uses (machine-hub-controls.js `configRequestBody`), never a new endpoint.
//   2. Shared memory home and Update coordinator — replaces the responsibilities dialog's free-text
//      instance-id input with a select per row, on the SAME endpoint the dialog uses.
//   3. Trust all my machines, Show a code for this machine, Leave pool.
//   4. "Machines that reach this one" — the two reach sections, handed in by the page.
//   5. The traffic and backup-queue sentences and the coordinators line.
//   6. A nested `<details data-technical>`: the ONLY place an internal id, revision, authority or
//      fingerprint appears.
//
// Loaded by public/index.html right after machines-view-model.js. The phone tag is the phone page's job; a
// phone realm that loads this file simply renders nothing until the page calls it.

// ── the reused presenters ───────────────────────────────────────────────────────────────────────
// Node: require the two classic scripts once, guarded. Browser: they are already globals.
var fleetSettingsPoolModule = null;
var fleetSettingsHubModule = null;
if (typeof module === 'object' && module.exports && typeof require === 'function') {
  try { fleetSettingsPoolModule = require('./machine-pool-shared.js'); } catch (e) { fleetSettingsPoolModule = null; /* expected: a bare harness without the shared presenter — callers degrade, never throw */ }
  try { fleetSettingsHubModule = require('./machine-hub-presenter.js'); } catch (e) { fleetSettingsHubModule = null; /* expected: a bare harness without the hub presenter — callers degrade to "unknown" */ }
}

function fleetSettingsRoot() {
  if (typeof globalThis !== 'undefined' && globalThis) return globalThis;
  if (typeof window !== 'undefined' && window) return window;
  return null;
}

/** A machine-pool-shared presenter/constant (call, never copy). */
function fleetSettingsShared(name) {
  if (fleetSettingsPoolModule && fleetSettingsPoolModule[name] !== undefined) return fleetSettingsPoolModule[name];
  var g = fleetSettingsRoot();
  if (g && g[name] !== undefined) return g[name];
  return undefined;
}

/** The hub presenter object (configCopyText/configFingerprint/responsibilities/configSummary). */
function fleetSettingsHub() {
  if (fleetSettingsHubModule && typeof fleetSettingsHubModule.configFingerprint === 'function') return fleetSettingsHubModule;
  var g = fleetSettingsRoot();
  if (g && g.MACHINE_HUB_PRESENTER && typeof g.MACHINE_HUB_PRESENTER.configFingerprint === 'function') return g.MACHINE_HUB_PRESENTER;
  return null;
}

/** A function the view model (public/js/machines-view-model.js) publishes. */
function fleetSettingsVmFn(name) {
  var g = fleetSettingsRoot();
  if (g && typeof g[name] === 'function') return g[name];
  if (g && g.MACHINES_VIEW_MODEL && typeof g.MACHINES_VIEW_MODEL[name] === 'function') return g.MACHINES_VIEW_MODEL[name];
  return null;
}

// ── small helpers ───────────────────────────────────────────────────────────────────────────────
function fleetSettingsIsRecord(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function fleetSettingsText(value) {
  return String(value == null ? '' : value);
}

/** The surface's own escaper (machine-pool-shared's machineEscape), with a fallback map. */
function fleetSettingsEscape() {
  var fn = fleetSettingsShared('machineEscape');
  if (typeof fn === 'function') return fn;
  return function (value) {
    return fleetSettingsText(value).replace(/[&<>"']/g, function (ch) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch];
    });
  };
}

/** One plain sentence per server code, through the view model's ONE map (never a raw code). */
function fleetSettingsPlain(code, fallback) {
  var fn = fleetSettingsVmFn('machinesErrorText');
  var text = fleetSettingsText(code).trim();
  if (!text) return '';
  if (fn) return fn(text, fallback);
  return fleetSettingsText(fallback) || 'Something went wrong';
}

/** The viewer store key for this section (`ctm.machines.sections` → `fleet:settings`). */
var FLEET_SETTINGS_STORE_KEY = 'fleet:settings';

// The ids the page's own delegated handlers look up. Kept here so the page and the spec name one thing.
var FLEET_SETTINGS_IDS = Object.freeze({
  root: 'mpc-fleet-settings',
  main: 'mpc-fleet-main',
  backup: 'mpc-fleet-backup',
  status: 'mpc-fleet-status',
  responsibility: function (name) { return 'mpc-fleet-responsibility-' + String(name || ''); },
});

// ── the model ───────────────────────────────────────────────────────────────────────────────────
/**
 * Is the coordinator switch feature ON? The Machines batch carries `selfHub.switch` ONLY when
 * it is — a MISSING key means "off" (render exactly today's section), which is why the read is EXACT
 * (`hasOwnProperty`) and never truthiness (`null` is the feature being on with no switch running).
 */
function fleetSettingsSwitchOn(facts) {
  var selfHub = fleetSettingsIsRecord(facts && facts.selfHub) ? facts.selfHub : null;
  return !!selfHub && Object.prototype.hasOwnProperty.call(selfHub, 'switch');
}

function fleetSettingsSelfId(facts) {
  var self = fleetSettingsIsRecord(facts && facts.self) ? facts.self : null;
  if (self && self.instanceId) return fleetSettingsText(self.instanceId);
  var selfHub = fleetSettingsIsRecord(facts && facts.selfHub) ? facts.selfHub : null;
  return selfHub && selfHub.instanceId ? fleetSettingsText(selfHub.instanceId) : '';
}

/** A machine name for an id, resolved through the coordinator choices the view model already built. */
function fleetSettingsNameFor(id, choices, fallback) {
  var target = fleetSettingsText(id);
  var list = Array.isArray(choices) ? choices : [];
  for (var i = 0; i < list.length; i += 1) {
    if (list[i] && fleetSettingsText(list[i].id) === target && fleetSettingsText(list[i].name)) return fleetSettingsText(list[i].name);
  }
  return fleetSettingsText(fallback) || (target || 'A machine');
}

/**
 * A member this hub can forward the assignment to, and one it cannot.
 * `hasChannel` is the dialable address (row.url): the hub can push the SAME configuration over it.
 * A member without one is finished on its own page — the line names the machine and, when the row
 * carries a reachable origin, links to it (never a token).
 */
function fleetSettingsTargets(facts, selfId) {
  var rows = Array.isArray(facts && facts.rows) ? facts.rows : [];
  var withChannel = [];
  var without = [];
  for (var i = 0; i < rows.length; i += 1) {
    var row = rows[i] || {};
    var id = fleetSettingsText(row.instanceId);
    if (!id || id === selfId) continue;
    var name = fleetSettingsText(typeof CTMMachineLabel !== 'undefined' && CTMMachineLabel ? CTMMachineLabel.nameOf(row, 'another machine') : (row.displayName || row.hostname)) || 'another machine'; // A name, never the id
    if (fleetSettingsText(row.url)) withChannel.push({ id: id, name: name });
    else without.push({ id: id, name: name, origin: /^https?:\/\//i.test(fleetSettingsText(row.publicOrigin)) ? fleetSettingsText(row.publicOrigin) : '' });
  }
  return { withChannel: withChannel, without: without };
}

/**
 * The Fleet settings model: every fact the section renders, already resolved and plain.
 * @param {object} facts the SAME shape machinesViewModel takes (pool/rows/selfHub/self/pending/now)
 * @param {object|null} view the machinesViewModel(facts) result (its `settings` carries the traffic text)
 * @param {object} opts { store, selfInstanceId }
 */
function fleetSettingsModel(facts, view, opts) {
  var f = fleetSettingsIsRecord(facts) ? facts : {};
  var options = fleetSettingsIsRecord(opts) ? opts : {};
  var settings = fleetSettingsIsRecord(view && view.settings) ? view.settings : {};
  var main = fleetSettingsIsRecord(settings.mainMachine) ? settings.mainMachine : {};
  var selfId = fleetSettingsText(options.selfInstanceId) || fleetSettingsSelfId(f);
  var choices = Array.isArray(main.choices) ? main.choices.map(function (choice) {
    return { id: fleetSettingsText(choice && choice.id), name: fleetSettingsText(choice && choice.name) };
  }).filter(function (choice) { return !!choice.id; }) : [];

  var pool = fleetSettingsIsRecord(f.pool) ? f.pool : null;
  var hasPool = !!(pool && pool.hasPool === true);
  var selfHub = fleetSettingsIsRecord(f.selfHub) ? f.selfHub : null;
  var population = fleetSettingsIsRecord(selfHub && selfHub.population) ? selfHub.population : {};
  var assignment = fleetSettingsIsRecord(population.assignment) ? population.assignment : null;
  var coordinatorIds = assignment && Array.isArray(assignment.coordinatorIds)
    ? assignment.coordinatorIds.map(fleetSettingsText).filter(Boolean) : [];
  var mainName = fleetSettingsText(main.current) || 'none';
  var backupName = fleetSettingsText(main.backup) || 'none';
  var targets = fleetSettingsTargets(f, selfId);

  var hub = fleetSettingsHub();
  var responsibilities = hub && typeof hub.responsibilities === 'function'
    ? hub.responsibilities(selfHub, { selfInstanceId: selfId }) : [];
  var rows = (Array.isArray(responsibilities) ? responsibilities : []).map(function (row) {
    return {
      name: fleetSettingsText(row && row.name),
      label: fleetSettingsText(row && row.label),
      assigned: row && row.assigned === true,
      current: row && row.assigned ? fleetSettingsNameFor(row.assigneeInstanceId, choices, 'Unknown') : 'not set',
      migrationRequired: row && row.migrationRequired === true,
    };
  });

  var fingerprint = (assignment && hub && typeof hub.configFingerprint === 'function') ? hub.configFingerprint(assignment) : '';
  var copyText = (hub && typeof hub.configCopyText === 'function')
    ? hub.configCopyText(assignment || { poolId: fleetSettingsText(population.poolId), authorityId: '', revision: 1, coordinatorIds: coordinatorIds })
    : '';

  var trafficText = fleetSettingsText(settings.trafficText);
  var queueText = fleetSettingsText(settings.queueText);

  return {
    hasPool: hasPool,
    editable: main.editable === true && hasPool,
    // With the coordinator switch ON, the two responsibility selects become read-only text —
    // they move with the coordinator — and their Save buttons are not rendered at all.
    switchOn: fleetSettingsSwitchOn(f),
    selfId: selfId,
    choices: choices,
    mainId: coordinatorIds.length ? fleetSettingsText(coordinatorIds[0]) : '',
    backupId: coordinatorIds.length > 1 ? fleetSettingsText(coordinatorIds[1]) : '',
    mainName: mainName,
    backupName: backupName,
    coordinatorsLine: 'Main machine: ' + mainName + ' · Backup: ' + backupName,
    applyTargets: targets.withChannel,
    finishLines: targets.without,
    responsibilities: rows,
    trafficText: trafficText,
    queueText: queueText,
    technical: {
      poolId: fleetSettingsText(population.poolId) || fleetSettingsText(pool && pool.poolId) || 'none',
      revision: population.configured === true && population.revision !== undefined && population.revision !== null
        ? String(population.revision) : 'unknown',
      assignmentRevision: assignment && assignment.revision !== undefined && assignment.revision !== null
        ? String(assignment.revision) : 'unknown',
      authorityId: fleetSettingsText(assignment && assignment.authorityId) || 'none',
      fingerprint: fingerprint || 'none',
      instanceId: selfId || 'unknown',
      copyText: copyText,
    },
    store: fleetSettingsIsRecord(options.store) ? options.store : {},
  };
}

// ── the markup ──────────────────────────────────────────────────────────────────────────────────
function fleetSettingsOptionsHtml(choices, selectedId, esc, noneLabel) {
  var out = '<option value="' + esc(noneLabel === 'none' ? 'none' : '') + '">' + esc(noneLabel === 'none' ? 'none' : '— choose —') + '</option>';
  for (var i = 0; i < choices.length; i += 1) {
    var choice = choices[i];
    var selected = fleetSettingsText(choice.id) === fleetSettingsText(selectedId);
    out += '<option value="' + esc(choice.id) + '"' + (selected ? ' selected' : '') + '>' + esc(choice.name)
      + (choice.self ? ' (this machine)' : '') + '</option>';
  }
  return out;
}

function fleetSettingsMainGroupHtml(model, esc) {
  var mainOptions = fleetSettingsOptionsHtml(model.choices, model.mainId, esc, 'choose');
  var backupOptions = fleetSettingsOptionsHtml(model.choices, model.backupId, esc, 'none');
  var targets = model.applyTargets.map(function (target) { return target.name; });
  var applyLine = targets.length
    ? '<p class="mpc-fleet-line" data-fleet-apply-to>Applies to ' + esc(targets.join(', ')) + '.</p>'
    : '<p class="mpc-fleet-line" data-fleet-apply-to>Applies to this machine only.</p>';
  var finish = model.finishLines.map(function (line) {
    var link = line.origin
      ? ' — <a class="mpc-fleet-link" href="' + esc(line.origin) + '" data-fleet-origin="' + esc(line.id) + '">open its CTM page</a>'
      : ' — open its CTM page';
    return '<li class="mpc-fleet-line" data-fleet-finish="' + esc(line.id) + '">Finish on ' + esc(line.name) + link + '</li>';
  });
  var finishList = finish.length ? '<ul class="mpc-fleet-list">' + finish.join('') + '</ul>' : '';
  var disabled = model.editable ? '' : ' disabled aria-disabled="true"';
  return '<div class="mpc-fleet-group" data-fleet-group="main">'
    + '<p class="mpc-fleet-line"><strong>Main machine</strong></p>'
    + '<label class="mpc-fleet-field">Main machine'
    + '<select id="' + FLEET_SETTINGS_IDS.main + '" data-fleet-field="main"' + disabled + '>' + mainOptions + '</select></label>'
    + '<label class="mpc-fleet-field">Backup (optional)'
    + '<select id="' + FLEET_SETTINGS_IDS.backup + '" data-fleet-field="backup"' + disabled + '>' + backupOptions + '</select></label>'
    + applyLine + finishList
    + '<p class="mpc-fleet-line" id="' + FLEET_SETTINGS_IDS.status + '" data-fleet-status role="status" aria-live="polite"></p>'
    + '<p class="mpc-fleet-tools"><button type="button" class="mpc-btn mpc-primary" data-fleet-settings-action="apply-main"' + (model.editable ? '' : ' disabled aria-disabled="true"') + '>Apply</button></p>'
    + '</div>';
}

function fleetSettingsResponsibilitiesHtml(model, esc) {
  var rows = model.responsibilities.map(function (row) {
    var label = row.name === 'memory-home' ? 'Shared memory lives on:' : 'Updates are coordinated by:';
    // With the switch ON these are not the owner's to pick directly — whoever is coordinator
    // holds them — so they read as plain text and carry no control at all.
    if (model.switchOn) {
      return '<div class="mpc-fleet-row" data-fleet-responsibility="' + esc(row.name) + '">'
        + '<span class="mpc-fleet-current" data-fleet-responsibility-readonly="' + esc(row.name) + '">'
        + esc(label) + ' ' + esc(row.current) + ' (moves with the coordinator)</span>'
        + (row.migrationRequired ? '<span class="mpc-note" data-fleet-note="migration">' + esc(fleetSettingsPlain('migration_required')) + '</span>' : '')
        + '</div>';
    }
    var selectId = FLEET_SETTINGS_IDS.responsibility(row.name);
    return '<div class="mpc-fleet-row" data-fleet-responsibility="' + esc(row.name) + '">'
      + '<label class="mpc-fleet-field">' + esc(label)
      + '<select id="' + esc(selectId) + '" data-fleet-field="responsibility-' + esc(row.name) + '">'
      + fleetSettingsOptionsHtml(model.choices, fleetSettingsNameToId(model.choices, row.current), esc, 'choose') + '</select></label>'
      + '<span class="mpc-fleet-current">Current: ' + esc(row.current) + '</span>'
      + '<button type="button" class="mpc-btn" data-fleet-settings-action="save-responsibility" data-fleet-name="' + esc(row.name) + '">Save</button>'
      + (row.migrationRequired ? '<span class="mpc-note" data-fleet-note="migration">' + esc(fleetSettingsPlain('migration_required')) + '</span>' : '')
      + '</div>';
  }).join('');
  return '<div class="mpc-fleet-group" data-fleet-group="responsibilities">'
    + '<p class="mpc-fleet-line"><strong>Shared history</strong></p>' + rows + '</div>';
}

/** The select value for a row's current assignee (an id when we know it, else the label). */
function fleetSettingsNameToId(choices, name) {
  var list = Array.isArray(choices) ? choices : [];
  for (var i = 0; i < list.length; i += 1) {
    if (list[i] && fleetSettingsText(list[i].name) === fleetSettingsText(name)) return fleetSettingsText(list[i].id);
  }
  return '';
}

function fleetSettingsTechnicalHtml(model, esc) {
  var t = model.technical;
  return '<details class="mpc-technical" data-technical>'
    + '<summary class="mpc-technical-head">Technical details</summary>'
    + '<dl class="mpc-facts">'
    + '<div class="mpc-fact"><dt>Pool id</dt><dd>' + esc(t.poolId) + '</dd></div>'
    + '<div class="mpc-fact"><dt>Configuration revision</dt><dd>' + esc(t.revision) + '</dd></div>'
    + '<div class="mpc-fact"><dt>Assignment revision</dt><dd>' + esc(t.assignmentRevision) + '</dd></div>'
    + '<div class="mpc-fact"><dt>Authority</dt><dd>' + esc(t.authorityId) + '</dd></div>'
    + '<div class="mpc-fact"><dt>Fingerprint</dt><dd>' + esc(t.fingerprint) + '</dd></div>'
    + '<div class="mpc-fact"><dt>Instance id</dt><dd>' + esc(t.instanceId) + '</dd></div>'
    + '</dl>'
    + '<textarea class="mpc-fleet-copy" readonly rows="3" aria-label="Copyable configuration">' + esc(t.copyText) + '</textarea>'
    + '</details>';
}

/**
 * The whole section. `opts` carries only things this pure module cannot build itself:
 *   escape — the surface escaper (defaults to machine-pool-shared's),
 *   trustAllHtml — the shared machine-access-shared Trust-all control,
 *   reachHtml — the two reach sections from machines-reach.js,
 *   statusHtml — an optional pre-rendered status line.
 */
function fleetSettingsHtml(model, opts) {
  var m = fleetSettingsIsRecord(model) ? model : {};
  var options = fleetSettingsIsRecord(opts) ? opts : {};
  var esc = typeof options.escape === 'function' ? options.escape : fleetSettingsEscape();
  var store = fleetSettingsIsRecord(m.store) ? m.store : {};
  var open = store[FLEET_SETTINGS_STORE_KEY] === true;
  // The two toolbar buttons carry the ATTRIBUTES, not a call: the desktop page names its own
  // inline globals, the phone its `data-*` hooks (its page has no inline handler anywhere).
  var showCodeAttr = options.showCodeAttr || ' onclick="openShowCodeDialog()"';
  var leavePoolAttr = options.leavePoolAttr || ' onclick="machinesPageLeavePool()"';
  var html = '<details class="mpc-fleet-settings" data-fleet-settings data-section="' + FLEET_SETTINGS_STORE_KEY + '"' + (open ? ' open' : '') + '>'
    + '<summary class="mpc-section-head"><span class="mpc-section-title">Fleet settings</span></summary>'
    + '<div class="mpc-fleet-body">';
  html += fleetSettingsMainGroupHtml(m, esc);
  html += '<p class="mpc-fleet-line" data-fleet-coordinators>' + esc(m.coordinatorsLine) + '</p>';
  html += fleetSettingsResponsibilitiesHtml(m, esc);
  if (m.trafficText) html += '<p class="mpc-fleet-line" data-fleet-traffic>' + esc(m.trafficText) + '</p>';
  if (m.queueText) html += '<p class="mpc-fleet-line" data-fleet-queue>' + esc(m.queueText) + '</p>';
  html += '<div class="mpc-fleet-group" data-fleet-group="other">'
    + ((options.trustAllHtml || options.trustMount) ? '<div class="mpc-fleet-trust" data-fleet-trust>' + (options.trustAllHtml || '') + '</div>' : '')
    + '<p class="mpc-fleet-tools">'
    + '<button type="button" class="mpc-btn" data-fleet-settings-action="show-code"' + showCodeAttr + '>Join a pool…</button>'
    + (m.hasPool ? '<button type="button" class="mpc-btn mpc-danger" data-fleet-settings-action="leave-pool"' + leavePoolAttr + '>Leave pool</button>' : '')
    + '</p></div>';
  if (options.reachHtml) {
    html += '<div class="mpc-fleet-group" data-fleet-group="reach">'
      + '<p class="mpc-fleet-line"><strong>Machines that reach this one</strong></p>' + options.reachHtml + '</div>';
  }
  html += fleetSettingsTechnicalHtml(m, esc);
  var successorWarnings = ((fleetSettingsRoot() || {}).MachineSuccessorView || {}); return html + (typeof successorWarnings.render === 'function' ? successorWarnings.render() : '') + '</div></details>';
}

// ── the page seams ──────────────────────────────────────────────────────────────────────────────
// The section is rendered BY the desktop page (machinesPageBodyHtml calls fleetSettingsSectionHtml)
// and its own two buttons are bound by the ONE delegated listener below. Everything the page owns is
// reached through a guarded global lookup, exactly like the view model reaches the shared presenters:
// a realm without the page (a phone, a bare unit harness) renders nothing and binds nothing.
function fleetSettingsPageFn(name) {
  var g = fleetSettingsRoot();
  return g && typeof g[name] === 'function' ? g[name] : null;
}

/** The page's own state object (`_machinesPageState`); null in a realm that has no page. */
function fleetSettingsPageState() {
  var g = fleetSettingsRoot();
  var state = g ? g._machinesPageState : null;
  return fleetSettingsIsRecord(state) ? state : null;
}

/** The facts machinesViewModel takes, built the ONE way the page builds them. */
function fleetSettingsFacts() {
  var state = fleetSettingsPageState();
  var facts = fleetSettingsPageFn('machinesFleetFacts');
  var now = fleetSettingsPageFn('machinesPageNow');
  if (!state || !facts) return null;
  return facts(state, now ? now() : 0);
}

/** The page's view model result (`machinesViewModel(facts)`), or null when neither is present. */
function fleetSettingsViewModel() {
  var pageView = fleetSettingsPageFn('machinesPageViewModel');
  if (pageView) return pageView();
  var fn = fleetSettingsVmFn('machinesViewModel');
  var facts = fleetSettingsFacts();
  return fn && facts ? fn(facts) : null;
}

/** The viewer's own open/closed map — the page's reader (a bare realm keeps nothing). */
function fleetSettingsStore() {
  var read = fleetSettingsPageFn('machinesPageSectionsRead');
  if (!read) return {};
  var store = read();
  return fleetSettingsIsRecord(store) ? store : {};
}

/** The page's fleet request helper: it owns the token, the headers and the error code. */
function fleetSettingsRequest(path, init) {
  var json = fleetSettingsPageFn('machinesPageJson');
  var url = fleetSettingsPageFn('machinesPageUrl');
  if (!json || !url) return Promise.resolve(null);
  return json(url(path), init).then(function (result) {
    if (!result.ok) throw { code: fleetSettingsServerCode(result.data, result.status) };
    return result.data;
  });
}

/** The server's own code for a refused write, through the page's ONE reader. */
function fleetSettingsServerCode(payload, status) {
  var fn = fleetSettingsPageFn('machinesPageServerError');
  if (fn) return fleetSettingsText(fn(payload, status));
  var body = fleetSettingsIsRecord(payload) ? payload : {};
  return fleetSettingsText(body.error || body.code || ('http_' + fleetSettingsText(status)));
}

/** The page's ONE toast (it owns the panel's own live region). */
function fleetSettingsToast(text) {
  var fn = fleetSettingsPageFn('machinesPageToast');
  return fn ? fn(fleetSettingsText(text)) : '';
}

/**
 * A page-supplied attribute string for one of the section's own buttons. The page returns it
 * from a zero-argument function, so a surface that wants its own hook asks for it the same way it
 * asks for every other page seam — and a page that has none keeps the desktop default.
 */
function fleetSettingsToolAttr(name) {
  var fn = fleetSettingsPageFn(name);
  return fn ? fleetSettingsText(fn()) : '';
}

/** The whole section's markup — the page has exactly ONE call site for this. */
function fleetSettingsSectionHtml() {
  var facts = fleetSettingsFacts() || {};
  var model = fleetSettingsModel(facts, fleetSettingsViewModel(), {
    store: fleetSettingsStore(),
    selfInstanceId: fleetSettingsSelfId(facts),
  });
  var trustAll = fleetSettingsPageFn('machinesPageTrustAllHtml');
  var reach = fleetSettingsPageFn('machinesReachSectionsHtml');
  return fleetSettingsHtml(model, {
    escape: fleetSettingsPageFn('mEsc') || fleetSettingsEscape(),
    trustAllHtml: trustAll ? trustAll() : '',
    // A page that mounts the switch itself (the phone owns the trust read in app.js) asks for the
    // EMPTY mount node, so the section is always there to fill.
    trustMount: !!fleetSettingsPageFn('machinesPageTrustMount'),
    reachHtml: reach ? reach() : '',
    showCodeAttr: fleetSettingsToolAttr('machinesPageShowCodeAttr'),
    leavePoolAttr: fleetSettingsToolAttr('machinesPageLeavePoolAttr'),
  });
}

// ── the DOM seams the section's own controls use ────────────────────────────────────────────────
function fleetSettingsEl(id) {
  var g = fleetSettingsRoot();
  var doc = g && g.document;
  return (doc && typeof doc.getElementById === 'function') ? doc.getElementById(id) : null;
}

function fleetSettingsRootNode() {
  var panel = fleetSettingsEl('machines-panel');
  if (panel && typeof panel.querySelector === 'function') return panel.querySelector('[data-fleet-settings]');
  // The phone has no `#machines-panel` — its section lives inside the Machines card — so the
  // lookup falls back to the document, where exactly one section exists on either surface.
  var g = fleetSettingsRoot();
  var doc = g && g.document;
  return (doc && typeof doc.querySelector === 'function') ? doc.querySelector('[data-fleet-settings]') : null;
}

/** Open the section, scroll it in and focus the Main machine select — enabled. */
function fleetSettingsOpenSettings() {
  var root = fleetSettingsRootNode();
  if (root && root.open !== true) {
    root.open = true;
    if (typeof root.setAttribute === 'function') root.setAttribute('open', 'open');
  }
  var select = fleetSettingsEl(FLEET_SETTINGS_IDS.main);
  if (root && typeof root.scrollIntoView === 'function') root.scrollIntoView({ block: 'start' });
  if (select && typeof select.focus === 'function') select.focus();
  return !!(root && select);
}

/** "Pair … again" acts on Show a code, which now lives in this section. */
function fleetSettingsPairAgain() {
  fleetSettingsOpenSettings();
  var fn = fleetSettingsPageFn('openShowCodeDialog');
  return fn ? fn() : false;
}

function fleetSettingsStatus(text) {
  var node = fleetSettingsEl(FLEET_SETTINGS_IDS.status);
  if (node) node.textContent = fleetSettingsText(text);
  return node;
}

/** The ids the Apply control is offering: the Main machine, then an optional Backup. */
function fleetSettingsChosenIds() {
  var ids = [];
  var main = fleetSettingsEl(FLEET_SETTINGS_IDS.main);
  var backup = fleetSettingsEl(FLEET_SETTINGS_IDS.backup);
  if (main && main.value) ids.push(fleetSettingsText(main.value));
  if (backup && backup.value && backup.value !== 'none') ids.push(fleetSettingsText(backup.value));
  return ids;
}

/** Every member this machine can dial — the "apply to" default. */
function fleetSettingsForwardTargets() {
  var facts = fleetSettingsFacts() || {};
  return fleetSettingsTargets(facts, fleetSettingsSelfId(facts)).withChannel;
}

/** The coordinator ids the batch already holds: Main first, then the optional Backup. */
function fleetSettingsCoordinatorIds(facts) {
  var selfHub = fleetSettingsIsRecord(facts && facts.selfHub) ? facts.selfHub : null;
  var population = fleetSettingsIsRecord(selfHub && selfHub.population) ? selfHub.population : null;
  var assignment = fleetSettingsIsRecord(population && population.assignment) ? population.assignment : null;
  return assignment && Array.isArray(assignment.coordinatorIds) ? assignment.coordinatorIds.map(fleetSettingsText).filter(Boolean) : [];
}

/** The shared coordinator switch module, reached the same guarded way as every other seam. */
function fleetSettingsSwitchModule() {
  var g = fleetSettingsRoot();
  var m = g && g.COORDINATOR_SWITCH_CONTROLS;
  return m && typeof m.forPage === 'function' ? m : null;
}

/** The deps the module builds its ONE per-kind controller from (this page's own seams). */
function fleetSettingsSwitchDeps() {
  var g = fleetSettingsRoot();
  return {
    document: g && g.document,
    request: fleetSettingsSwitchRequest,
    refresh: function () { var reload = fleetSettingsPageFn('loadMachinesPanel'); return reload ? reload() : true; },
    now: function () { var fn = fleetSettingsPageFn('machinesPageNow'); return fn ? fn() : Date.now(); },
  };
}

/** The page's own typed response (`{ok, status, data}`), exactly the shape the module normalizes from. */
function fleetSettingsSwitchRequest(path, init) {
  return Promise.resolve()
    .then(function () { return fleetSettingsRequest(path, init); })
    .then(function (data) { return { ok: true, status: 200, data: data === undefined ? null : data }; })
    .catch(function (error) {
      return { ok: false, status: Number(error && error.status) || 0, data: null, error: error || { code: 'request_failed' } };
    });
}

/** A uuid for one start request (the module reuses it on a retry; here there is no retry). */
function fleetSettingsNewRequestId() {
  var g = fleetSettingsRoot();
  var cryptoRef = g && g.crypto;
  if (cryptoRef && typeof cryptoRef.randomUUID === 'function') return String(cryptoRef.randomUUID());
  return 'fleet-switch-' + String(Math.trunc(Date.now()), 36) + '-' + String(Math.random()).slice(2, 10);
}

/**
 * A chosen MAIN that differs from the current primary is the coordinator SWITCH — the shared
 * dialog owns it (preflight facts, Confirm, Cancel) and this section sends NO PUT at all.
 */
function fleetSettingsOpenSwitchDialog(targetId, kind) {
  var module = fleetSettingsSwitchModule();
  var controller = module ? module.forPage('desktop', fleetSettingsSwitchDeps()) : null;
  if (!controller || typeof controller.open !== 'function') {
    fleetSettingsStatus('The coordinator switch is not available on this page.');
    return Promise.resolve(false);
  }
  if (typeof controller.bindOnce === 'function') controller.bindOnce();
  return Promise.resolve(controller.open(targetId, kind || 'switch'));
}

/**
 * A BACKUP-only change is not a switch the owner confirms interactively — preflight it and, when
 * nothing blocks, start it, reporting both outcomes in this section's own status line.
 */
function fleetSettingsChangeBackup(targetId) {
  var target = fleetSettingsText(targetId);
  if (!target) return Promise.resolve(false);
  fleetSettingsStatus('Checking the fleet…');
  return fleetSettingsRequest('/api/coordinator-switch/preflight', { method: 'POST', body: { targetInstanceId: target, kind: 'backup' } })
    .then(function (preflight) {
      var facts = Array.isArray(preflight && preflight.facts) ? preflight.facts : [];
      var blocks = facts.filter(function (fact) { return fact && fact.status === 'block'; })
        .map(function (fact) { return fleetSettingsText(fact.text); }).filter(Boolean);
      if (preflight && preflight.blocking === true) {
        fleetSettingsStatus(blocks.length ? blocks.join(' ') : 'Something blocks this change.');
        return false;
      }
      return fleetSettingsRequest('/api/coordinator-switch', {
        method: 'POST',
        body: { preflightId: fleetSettingsText(preflight && preflight.preflightId), requestId: fleetSettingsNewRequestId() },
      }).then(function () {
        fleetSettingsStatus('Switch started — the Machines page shows its progress.');
        var reload = fleetSettingsPageFn('loadMachinesPanel');
        return reload ? reload() : true;
      }).catch(function (error) {
        fleetSettingsStatus(fleetSettingsPlain(error && error.code, "Couldn't start that change"));
        return false;
      });
    })
    .catch(function (error) {
      fleetSettingsStatus(fleetSettingsPlain(error && error.code, "Couldn't check the fleet"));
      return false;
    });
}

/**
 * Apply posts the chosen coordinator through the EXISTING population-assignment path — the
 * controller's own `configRequestBody`, the same builder the config dialog uses — to this machine and
 * then, one at a time, to every member this machine can dial. No new endpoint, no new body shape.
 *
 * While the coordinator switch is ON the two selects above mean something different — a MAIN
 * change is a coordinator switch (the shared dialog; never a PUT) and a BACKUP change is a preflight +
 * start. Only a change that is neither falls through to the legacy assignment PUT.
 */
function fleetSettingsApplyMain() {
  var facts = fleetSettingsFacts() || {};
  if (fleetSettingsSwitchOn(facts)) {
    var chosen = fleetSettingsChosenIds();
    var current = fleetSettingsCoordinatorIds(facts);
    if (chosen.length && fleetSettingsText(chosen[0]) !== fleetSettingsText(current[0] || '')) {
      return fleetSettingsOpenSwitchDialog(chosen[0], 'switch');
    }
    var wantBackup = fleetSettingsText(chosen[1] || '');
    if (wantBackup && wantBackup !== fleetSettingsText(current[1] || '')) return fleetSettingsChangeBackup(wantBackup);
  }
  var controls = fleetSettingsPageFn('machineHubControlsFor');
  var controller = controls ? controls('desktop') : null;
  if (!controller || typeof controller.configRequestBody !== 'function') return Promise.resolve(false);
  var body = controller.configRequestBody(fleetSettingsChosenIds());
  if (!body || body.ok === false) {
    fleetSettingsStatus(fleetSettingsPlain(body && body.reason, 'Pick a main machine first.'));
    return Promise.resolve(false);
  }
  var requestBody = { expectedRevision: body.expectedRevision, assignment: body.assignment };
  fleetSettingsStatus('Applying…');
  var refused = [];
  return fleetSettingsRequest('/api/population-assignment', { method: 'PUT', body: requestBody })
    .then(function () {
      return fleetSettingsForwardTargets().reduce(function (chain, target) {
        return chain.then(function () {
          return fleetSettingsRequest('/api/machines/' + encodeURIComponent(target.id) + '/population-assignment', { method: 'PUT', body: requestBody })
            .catch(function () { refused.push(target); return null; /* REPORT: toasted after the reload below. */ });
        });
      }, Promise.resolve());
    })
    .then(function () {
      fleetSettingsStatus('Applied. Runtime readiness is observed separately.');
      var reload = fleetSettingsPageFn('loadMachinesPanel');
      return Promise.resolve(reload ? reload() : true).then(function (out) {
        // The status line is repainted away by the reload, so each member that refused gets its own toast.
        refused.forEach(function (target) { fleetSettingsToast('Finish on ' + target.name + ' — open its CTM page'); });
        return out;
      });
    })
    .catch(function (error) {
      fleetSettingsStatus(fleetSettingsPlain(error && error.code, "Couldn't apply the configuration"));
      return false;
    });
}

/**
 * Save a responsibility from the section's own select — the SAME endpoint and body the
 * responsibilities dialog uses (`PUT /api/machine-responsibilities/<name>`), never a free-text id.
 */
function fleetSettingsSaveResponsibility(name, node) {
  var row = fleetSettingsText(name);
  var select = fleetSettingsEl(FLEET_SETTINGS_IDS.responsibility(row));
  var assignee = fleetSettingsText(select && select.value).trim();
  if (!assignee) {
    fleetSettingsStatus('Name the machine that should hold this.');
    return Promise.resolve(false);
  }
  if (node) node.disabled = true;
  fleetSettingsStatus('Saving…');
  return fleetSettingsRequest('/api/machine-responsibilities/' + encodeURIComponent(row), {
    method: 'PUT', body: { assigneeInstanceId: assignee, expectedRevision: 0 },
  }).then(function () {
    fleetSettingsStatus('Saved. Runtime use is observed separately.');
    var reload = fleetSettingsPageFn('loadMachinesPanel');
    return reload ? reload() : true;
  }).catch(function (error) {
    fleetSettingsStatus(fleetSettingsPlain(error && error.code, "Couldn't save that setting"));
    return false;
  });
}

/**
 * ONE delegated click listener for the section's own controls (Apply, a responsibility Save).
 * Idempotent, and it owns the section's own open/closed state: `toggle` does not bubble, so
 * the listener is registered in the CAPTURE phase on the panel that holds the section.
 */
function fleetSettingsMount(panel) {
  if (!panel || typeof panel.addEventListener !== 'function') return false;
  if (panel.dataset && panel.dataset.machinesFleetSettingsBound === '1') return true;
  if (panel.dataset) panel.dataset.machinesFleetSettingsBound = '1';
  panel.addEventListener('click', function (event) {
    var node = (event && event.target && typeof event.target.closest === 'function')
      ? event.target.closest('[data-fleet-settings-action]') : null;
    if (!node || typeof node.getAttribute !== 'function') return false;
    if (typeof event.preventDefault === 'function') event.preventDefault();
    var action = fleetSettingsText(node.getAttribute('data-fleet-settings-action'));
    if (action === 'apply-main') { fleetSettingsApplyMain(); return true; }
    if (action === 'save-responsibility') { fleetSettingsSaveResponsibility(node.getAttribute('data-fleet-name'), node); return true; }
    return false;
  });
  panel.addEventListener('toggle', function (event) {
    var node = event && event.target;
    if (!node || typeof node.getAttribute !== 'function' || node.getAttribute('data-section') !== FLEET_SETTINGS_STORE_KEY) return false;
    var write = fleetSettingsPageFn('machinesPageSectionsWrite');
    if (!write) return false;
    var store = fleetSettingsStore();
    store[FLEET_SETTINGS_STORE_KEY] = node.open === true;
    write(store);
    return true;
  }, true);
  var successorView = ((fleetSettingsRoot() || {}).MachineSuccessorView || {}); if (typeof successorView.mount === 'function') successorView.mount(panel); return true;
}

var FLEET_SETTINGS_VIEW = {
  model: fleetSettingsModel,
  html: fleetSettingsHtml,
  sectionHtml: fleetSettingsSectionHtml,
  IDS: FLEET_SETTINGS_IDS,
  STORE_KEY: FLEET_SETTINGS_STORE_KEY,
};

if (typeof module === 'object' && module.exports) module.exports = FLEET_SETTINGS_VIEW;
// =====================================================================================================
// The coordinator switch surface.
// Folded in VERBATIM from
// public/js/coordinator-switch-controls.js — a file that no longer exists.
//
// THE RULE THAT PUT IT HERE IS RETIRED. The page pin was narrowed to the manifest's
// OWN script group (tools/split-file/browser-delivery.js BR-COMPANION), and a later change proved it
// by adding public/js/machines-card-html.js as a new tag on both pages plus a public/m/sw.js row,
// with no manifest touched. We took the same
// road for the coordinator-switch halves of public/js/machines-view-model.js and
// public/js/machine-hub-presenter.js, now public/js/machines-switch-view.js and
// public/js/machine-hub-switch-words.js.
//
// This section stays where it is because both pages already load THIS file immediately after the view
// model: COORDINATOR_SWITCH_CONTROLS and every function below are the same page globals they were, read
// exactly as before by public/js/machines-switch-view.js (the guarded global in machinesSwitchControls)
// and by public/js/machine-hub-controls.js.
// The section is flat and self-contained: nothing above it declares or reads a name it declares, and the
// only edge between the two is the host code's own guarded read of COORDINATOR_SWITCH_CONTROLS.
// =====================================================================================================
// public/js/coordinator-switch-controls.js
//
// The ONE coordinator switch surface both Machines pages mount: the confirmation dialog a card opens
// (preflight facts -> Confirm -> start), the progress line's WORDS, the cancel/reload paths and the
// 15 s status refresh while the page is visible. It is a classic script loaded BEFORE its parents
// (public/index.html, public/m/index.html) and DOM-light on purpose — every dependency is injected,
// nothing calls `Date.now()` or `fetch` on a tested path, and no `alert`/`confirm`/`prompt` exists
// anywhere. The dialog's markup is built by the presenter (`MACHINE_HUB_PRESENTER.modalHtml`) with the
// SAME classes/CSS the role dialog uses, so both dialogs are one visual system.
//
// This module also owns the small PURE helpers that the view model delegates to, so
// public/js/machines-view-model.js stays inside its size budget: the switch normalizer is re-exported
// by the view model, and the progress text (the one place a `lastError.code` becomes a sentence)
// lives here beside its own dialog.

var COORDINATOR_SWITCH_TAKEOVER_HINT_AFTER_MS = 600000; // 10 min: after this, "take over" is offered
var COORDINATOR_SWITCH_LABELS = {
  make: 'Make coordinator',
  takeover: 'Take over as coordinator',
};

// ── pure helpers (the view model delegates to these through guarded globals) ─────────────────────
function coordinatorRecord(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function coordinatorText(value) {
  return String(value == null ? '' : value);
}

/** The presenter, which owns every WORD and the population view this module re-uses. Loaded after us. */
function coordinatorPresenter() {
  if (typeof MACHINE_HUB_PRESENTER !== 'undefined' && MACHINE_HUB_PRESENTER) return MACHINE_HUB_PRESENTER;
  var g = typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : null);
  return g && g.MACHINE_HUB_PRESENTER ? g.MACHINE_HUB_PRESENTER : null;
}

/** The coordinator id pair + whether an assignment exists, resolved from the same facts the VM takes. */
function coordinatorInfo(facts) {
  var selfHub = coordinatorRecord(facts && facts.selfHub) ? facts.selfHub : null;
  var population = selfHub && coordinatorRecord(selfHub.population) ? selfHub.population : null;
  var assignment = population && coordinatorRecord(population.assignment) ? population.assignment : null;
  var ids = assignment && Array.isArray(assignment.coordinatorIds) ? assignment.coordinatorIds.map(coordinatorText).filter(Boolean) : [];
  return {
    configured: !!(population && population.configured === true && assignment),
    primaryId: ids.length ? ids[0] : '',
    backupId: ids.length > 1 ? ids[1] : '',
  };
}

// ── the ONE hook public/js/machine-hub-controls.js delegates to (that file's size budget) ────────
/**
 * The facts one machine card's coordinator button reads — the id pair from the presenter's own
 * population view (so the two can never disagree) plus every row the page holds, with THIS machine's
 * own row added (the batch never lists self among its peers, and the takeover hint needs the primary's
 * `health` / `lastSeenAt`).
 */
function coordinatorCardFacts(selfHub, rows, selfInstanceId) {
  var p = coordinatorPresenter();
  var population = p && typeof p.populationView === 'function' ? p.populationView(selfHub, {}) : null;
  var ids = population && Array.isArray(population.coordinatorIds) ? population.coordinatorIds : [];
  var list = Array.isArray(rows) ? rows.slice() : [];
  var selfId = coordinatorText(selfInstanceId);
  if (selfId) {
    var self = coordinatorRecord(selfHub) ? selfHub : {};
    list = list.filter(function (row) { return coordinatorText(row && row.instanceId) !== selfId; });
    list.unshift({
      instanceId: selfId, self: true, health: coordinatorText(self.health) || 'reachable',
      lastSeenAt: self.lastSeenAt,
      displayName: coordinatorText(self.displayName || self.hostname || self.name),
    });
  }
  return {
    configured: !!(population && population.configured === true),
    primaryId: ids.length ? coordinatorText(ids[0]) : '',
    backupId: ids.length > 1 ? coordinatorText(ids[1]) : '',
    rows: list,
  };
}

/**
 * The live switch view for the cards, or `undefined` when the feature is OFF. An ABSENT `switch` key on
 * `selfHub` is the flag being off; `null` is the flag on with no switch running — both are meaningful
 * and are never conflated (the presenter's feature gate is `switchView !== undefined`).
 */
function coordinatorCardSwitchView(selfHub) {
  if (!coordinatorRecord(selfHub) || !Object.prototype.hasOwnProperty.call(selfHub, 'switch')) return undefined;
  return selfHub.switch;
}

/**
 * The ONE hook public/js/machine-hub-controls.js calls, so its own diff is a handful of delegation
 * lines: `what` = `'card'` (the extra card options `{coordinator, switchView}`) or `'action'` (the
 * delegated click from a card's coordinator button / its Cancel). Everything else lives in this file.
 */
function coordinatorSwitchUi(kind, what, ctx) {
  var c = ctx || {};
  if (what === 'card') {
    return { coordinator: coordinatorCardFacts(c.selfHub, c.rows, c.selfInstanceId), switchView: coordinatorCardSwitchView(c.selfHub) };
  }
  if (what !== 'action') return null;
  var state = coordinatorRecord(c.state) ? c.state : {};
  var controller = coordinatorSwitchControlsFor(kind, {
    document: state.document || c.document,
    // The page's OWN typed request seam, never the raw adapter: it is what turns the desktop's
    // `{status, data}` wrapper and the phone's thrown `{status, payload}` into one shape.
    request: typeof c.request === 'function' ? c.request : null,
    refresh: typeof c.refresh === 'function' ? c.refresh : null,
    now: c.now,
  });
  if (!controller) return null;
  if (c.action === 'coordinator') {
    if (typeof controller.bindOnce === 'function') controller.bindOnce();
    var node = c.node;
    var kindAttr = node && typeof node.getAttribute === 'function' ? coordinatorText(node.getAttribute('data-coordinator-kind')) : '';
    return controller.open(c.instanceId, kindAttr || 'switch');
  }
  if (c.action === 'coordinator-cancel') {
    var selfHub = coordinatorRecord(c.selfHub) ? c.selfHub : null;
    var switchId = selfHub && coordinatorRecord(selfHub.switch) ? coordinatorText(selfHub.switch.switchId) : '';
    return switchId ? controller.cancel(switchId) : null;
  }
  return null;
}

/**
 * The switch normalizer both pages read (the same shape public/js/machines-view-model.js re-exports).
 * A MISSING `switch` key means "feature off" (null); `null` means "on, no switch running". The read is
 * EXACT (`hasOwnProperty`), never truthiness.
 */
function coordinatorSwitchView(facts) {
  var selfHub = coordinatorRecord(facts && facts.selfHub) ? facts.selfHub : null;
  if (!selfHub || !Object.prototype.hasOwnProperty.call(selfHub, 'switch')) return null;
  var raw = selfHub.switch;
  if (!coordinatorRecord(raw)) return { present: true, active: false, phase: '', targetId: '' };
  var phase = coordinatorText(raw.phase);
  return {
    present: true, active: phase !== 'done' && phase !== 'cancelled', phase: phase,
    switchId: coordinatorText(raw.switchId), kind: coordinatorText(raw.kind),
    targetId: coordinatorText(raw.targetId), oldPrimaryId: coordinatorText(raw.oldPrimaryId),
    progress: coordinatorRecord(raw.progress) ? raw.progress : null,
    eta: coordinatorRecord(raw.eta) ? raw.eta : null,
    pendingMembers: Array.isArray(raw.pendingMembers) ? raw.pendingMembers.map(coordinatorText).filter(Boolean) : null,
    lastWait: coordinatorRecord(raw.lastWait) ? raw.lastWait : null,
    lastError: coordinatorRecord(raw.lastError) ? raw.lastError : null,
    cancellable: raw.cancellable === true,
    // The ADDITIVE truth fields. Each is optional — an older server sends
    // none of them, and every reader then DERIVES what it needs from `phase`/`progress`/`eta`/`lastWait`.
    steps: Array.isArray(raw.steps) ? raw.steps.filter(coordinatorRecord).map(function (step) {
      return {
        id: coordinatorText(step.id), state: coordinatorText(step.state),
        remaining: typeof step.remaining === 'number' ? step.remaining : null,
      };
    }) : null,
    gatingEta: coordinatorRecord(raw.gatingEta) ? raw.gatingEta : null,
    historyEta: coordinatorRecord(raw.historyEta) ? raw.historyEta : null,
    stalledSinceMs: typeof raw.stalledSinceMs === 'number' ? raw.stalledSinceMs : null,
    lastProblem: coordinatorRecord(raw.lastProblem) ? raw.lastProblem : null,
    waitReason: raw.waitReason == null ? null : coordinatorText(raw.waitReason),
    safeToCancel: raw.safeToCancel === true,
  };
}

/**
 * An ETA in milliseconds as plain words ("about 20 min", "less than a minute", "estimating…").
 * An UNKNOWN eta is `null`/`undefined`, never 0 — `Number(null)` is 0, which would read as
 * "less than a minute" and quietly promise something the plan has not measured yet.
 */
function coordinatorEtaText(ms) {
  if (ms === null || ms === undefined || ms === '') return 'estimating…';
  var value = Number(ms);
  if (!isFinite(value) || value < 0) return 'estimating…';
  var minutes = Math.round(value / 60000);
  if (minutes < 1) return 'less than a minute';
  if (minutes === 1) return 'about a minute';
  return 'about ' + minutes + ' min';
}

/**
 * The progress line as plain text. `view` is the view model's own switch normalizer
 * result; `mapCode(code, fallback)` is the page's ONE plain-error map (`machinesErrorText`), passed in
 * so this module never needs the view model. The visible sentence never carries a raw code.
 */
function coordinatorSwitchProgressText(view, mapCode) {
  var v = view || {};
  var phase = coordinatorText(v.phase);
  var names = function (list) { return list.map(coordinatorText).join(', '); };
  var pending = Array.isArray(v.pendingMembers) ? v.pendingMembers : null;
  var line;
  if (phase === 'preparing') line = 'Becoming coordinator · getting ready';
  else if (phase === 'copying') {
    if (v.lastWait && v.lastWait.reason === 'members_reaching_target' && pending && pending.length) {
      line = 'Becoming coordinator · waiting for ' + names(pending) + ' to reach ' + coordinatorText(v.targetId);
    } else if (v.progress && typeof v.progress.total === 'number') {
      var total = v.progress.total;
      line = 'Becoming coordinator · ' + total + ' change' + (total === 1 ? '' : 's') + ' left · '
        + coordinatorEtaText(v.eta && typeof v.eta.msRemaining === 'number' ? v.eta.msRemaining : null);
    } else line = 'Becoming coordinator · estimating…';
  } else if (phase === 'ready' || phase === 'fenced') line = 'Becoming coordinator · finishing';
  else if (phase === 'done') {
    line = (pending && pending.length)
      ? 'Coordinator · ' + names(pending) + ' will pick up the change when online'
      : 'Coordinator';
  } else line = 'Becoming coordinator';
  var error = v.lastError;
  if (error && (error.code || error.message)) {
    var problem = coordinatorText(error.code) && typeof mapCode === 'function'
      ? mapCode(coordinatorText(error.code), coordinatorText(error.message))
      : coordinatorText(error.message);
    line += ' · last problem: ' + problem;
  }
  return line;
}

/**
 * The fleet status for an ACTIVE coordinator switch, or null. The
 * view model calls this (public/js/machines-view-model.js keeps its size budget) and places the
 * result after the problem status — a real problem is never buried — and before the ordinary fleet status, because a switch in flight is
 * the reason the fleet looks different right now. `nameForId(id, facts)` is the view model's own
 * display-name resolver, `errorText(code, fallback)` its ONE plain-error map; both are injected so
 * this module never needs the view model.
 */
function coordinatorSwitchFleetStatus(facts, nameForId, errorText) {
  var view = coordinatorSwitchView(facts);
  if (!view || !view.active) return null;
  var name = typeof nameForId === 'function' ? nameForId(view.targetId, facts) : coordinatorText(view.targetId);
  return {
    state: 'FS-8',
    tone: 'muted',
    sentence: 'Switching coordinator to ' + name,
    explain: coordinatorSwitchProgressText(view, errorText),
    action: { id: 'show-switch', label: 'Show progress' },
  };
}

/**
 * The machine a "Show progress" click highlights — the switch's own target, not
 * the clicked node. `''` when no switch is running (the caller then does nothing).
 */
function coordinatorSwitchHighlightTarget(facts) {
  var view = coordinatorSwitchView(facts);
  return view && view.targetId ? coordinatorText(view.targetId) : '';
}

// ── the controller ──────────────────────────────────────────────────────────────────────────────
function coordinatorSwitchControlsCreate(deps) {
  var d = deps || {};
  var kind = coordinatorText(d.kind) || 'desktop';
  var doc = d.document || (typeof document !== 'undefined' ? document : null);
  var clock = typeof d.now === 'function' ? d.now : function () { return Date.now(); };
  var seq = 0;
  var adapter = coordinatorRecord(d.adapter) ? d.adapter : null;
  var timerFn = null;

  function now() { var value = Number(clock()); return Number.isFinite(value) ? value : 0; }
  function documentRef() { return state.document || doc; }

  var state = {
    kind: kind,
    document: doc,
    dialog: null,
    timer: null,
    status: null,
    checkboxes: {},
  };

  function presenter() {
    if (typeof MACHINE_HUB_PRESENTER !== 'undefined' && MACHINE_HUB_PRESENTER) return MACHINE_HUB_PRESENTER;
    var g = typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : null);
    return g && g.MACHINE_HUB_PRESENTER ? g.MACHINE_HUB_PRESENTER : null;
  }

  function esc(value) {
    var p = presenter();
    if (p && typeof p.escape === 'function') return p.escape(value);
    return coordinatorText(value).replace(/[&<>"']/g, function (ch) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch];
    });
  }

  function newId(prefix) {
    var cryptoRef = typeof crypto !== 'undefined' && crypto && typeof crypto.randomUUID === 'function' ? crypto : null;
    if (cryptoRef) return String(cryptoRef.randomUUID());
    seq += 1;
    return prefix + '-' + seq + '-' + String(Math.trunc(now()) || 0, 36);
  }

  /** Every request goes through the in-page JSON adapter the host injected (the page owns the token). */
  function request(path, options) {
    if (adapter && typeof adapter.request === 'function') return Promise.resolve(adapter.request(path, options || {}));
    if (typeof d.request === 'function') return Promise.resolve(d.request(path, options || {}));
    return Promise.resolve({ ok: false, status: 0, data: null });
  }

  function refresh() {
    if (adapter && typeof adapter.refresh === 'function') return Promise.resolve(adapter.refresh());
    if (typeof d.refresh === 'function') return Promise.resolve(d.refresh());
    return Promise.resolve(false);
  }

  /** A typed response's business code, from either the wrapper or the phone's raw body. */
  function codeOf(result) {
    var data = result && result.data;
    if (coordinatorRecord(data) && typeof data.code === 'string' && data.code) return data.code;
    if (coordinatorRecord(data) && typeof data.error === 'string' && data.error) return data.error;
    return '';
  }

  function fieldsOf(result) {
    var data = result && result.data;
    return coordinatorRecord(data) ? data : {};
  }

  function plainCode(code, fallback) {
    var g = typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : null);
    var fn = g && typeof g.machinesErrorText === 'function' ? g.machinesErrorText : null;
    return fn ? fn(coordinatorText(code), fallback) : (coordinatorText(fallback) || coordinatorText(code));
  }

  function machineName(id) {
    var g = typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : null);
    var fn = g && typeof g.machineHubControlsFor === 'function' ? g.machineHubControlsFor : null;
    var controller = fn ? fn(kind) : null;
    if (controller && typeof controller.machineFor === 'function') {
      var machine = controller.machineFor(id);
      if (machine) return coordinatorText(typeof CTMMachineLabel !== 'undefined' && CTMMachineLabel ? CTMMachineLabel.nameOf(machine, 'another machine') : (machine.displayName || machine.hostname || machine.name || 'another machine'));
    }
    return coordinatorText('another machine'); // An unknown id is a name, never the id
  }

  // ── the dialog DOM (reuses the role dialog's classes/ids so both are one visual system) ─────────
  function dialogNode(id) {
    var owner = documentRef();
    return owner && typeof owner.getElementById === 'function' ? owner.getElementById(id) : null;
  }

  function statusText(text) {
    var message = coordinatorText(text);
    if (state.dialog) state.dialog.status = message;
    var node = dialogNode('machine-hub-dialog-status');
    if (node) node.textContent = message;
    return message;
  }

  function setConfirmEnabled(enabled) {
    var node = dialogNode('machine-hub-action-confirm');
    if (node) {
      // Never a bare `disabled` attribute: it swallows the click with no feedback.
      node.disabled = false;
      if (typeof node.removeAttribute === 'function') node.removeAttribute('disabled');
      if (typeof node.setAttribute === 'function') node.setAttribute('aria-disabled', enabled === true ? 'false' : 'true');
    }
    if (state.dialog) state.dialog.confirmEnabled = enabled === true;
    return enabled === true;
  }

  // One acknowledgement reader for every `data-coordinator-ack` field (id `machine-hub-field-<field>-ack`):
  // 'takeover' and 'phone-url' — the target cannot hold the phone URL.
  function checkedAck(field) {
    var node = dialogNode('machine-hub-field-' + field + '-ack');
    if (node) return node.checked === true;
    return state.dialog && state.dialog.checkboxes && state.dialog.checkboxes[field] === true;
  }

  function syncConfirm() {
    if (!state.dialog) return false;
    var blocked = state.dialog.blocking === true;
    var phoneUrlAck = fleetSettingsPageFn('phoneUrlNeedsAck'); var needsAck = (state.dialog.kind === 'takeover' && !checkedAck('takeover')) || (!!(phoneUrlAck && phoneUrlAck(state.dialog.phoneUrl)) && !checkedAck('phone-url'));
    return setConfirmEnabled(!blocked && !needsAck);
  }

  function factRowHtml(fact) {
    var mark = fact.status === 'ok' ? '✓' : (fact.status === 'warn' ? '!' : (fact.status === 'block' ? '✕' : '?'));
    return '<li class="machine-hub-fact" data-coordinator-fact="' + esc(fact.id || '') + '" data-status="' + esc(fact.status || 'unknown') + '">'
      + '<span class="machine-hub-fact-mark">' + esc(mark) + '</span> ' + esc(fact.text || '') + '</li>';
  }

  function dialogModel(model) {
    var facts = Array.isArray(model.facts) ? model.facts : [];
    // The members-reach row is resolved from facts when they are KNOWN (the live
    // switch view's `pendingMembers`) instead of always showing the server's "?" while the copy runs.
    if (typeof machinesVmSwitchReachFacts === 'function') facts = machinesVmSwitchReachFacts(fleetSettingsFacts() || {}, facts);
    var title = model.kind === 'takeover'
      ? 'Take over as coordinator on ' + model.targetName + '?'
      : 'Make ' + model.targetName + ' the coordinator?';
    var body = '';
    if (model.kind === 'switch' && model.oldName) {
      body += '<p class="machine-hub-line">Now: ' + esc(model.oldName) + ' · After: ' + esc(model.targetName)
        + ' (and ' + esc(model.oldName) + ' keeps a backup copy)</p>';
    }
    body += '<ul class="machine-hub-fact-list">' + facts.map(factRowHtml).join('') + '</ul>';
    if (model.kind === 'takeover') {
      body += '<label class="machine-hub-choice"><input type="checkbox" id="machine-hub-field-takeover-ack"'
        + ' data-machine-hub-focus="machine-hub-field-takeover-ack" data-coordinator-ack="takeover">'
        + ' I understand changes made on ' + esc(model.oldName || 'the old coordinator') + ' since it last sent them stay on '
        + esc(model.oldName || 'the old coordinator') + ' until it is back online</label>';
    }
    var warningOf = fleetSettingsPageFn('phoneUrlPreflightWarningHtml'); if (warningOf) body += warningOf(model.phoneUrl, { esc: esc }); // '' for a ready target, and nothing at all in a realm without the renderer
    body += '<div class="machine-hub-effects" id="machine-hub-dialog-effects" role="status" aria-live="polite"></div>';
    return {
      id: 'coordinator-' + model.targetId,
      machineId: model.targetId,
      title: title,
      status: model.status || '',
      fields: model.kind === 'takeover' ? ['takeover-ack'] : [],
      actions: [
        { id: 'confirm', label: 'Confirm', action: 'coordinator-confirm' },
        { id: 'reload', label: 'Reload', action: 'coordinator-reload' },
        { id: 'cancel', label: 'Cancel', action: 'coordinator-dismiss' },
      ],
      body: body,
      footer: '<button type="button" class="machine-hub-btn machine-hub-primary" data-machine-hub-action="coordinator-confirm"'
        + ' id="machine-hub-action-confirm" data-machine-hub-focus="machine-hub-action-confirm" aria-disabled="true"'
        + ' aria-describedby="machine-hub-dialog-status">Confirm</button> '
        + '<button type="button" class="machine-hub-btn" data-machine-hub-action="coordinator-reload" id="machine-hub-action-reload"'
        + ' data-machine-hub-focus="machine-hub-action-reload" hidden>Reload</button> '
        + '<button type="button" class="machine-hub-btn" data-machine-hub-action="coordinator-dismiss" id="machine-hub-action-cancel"'
        + ' data-machine-hub-focus="machine-hub-action-cancel">Cancel</button>',
    };
  }

  function openDialog(model) {
    var owner = documentRef();
    var p = presenter();
    if (!owner || typeof owner.createElement !== 'function' || !owner.body || !p || typeof p.modalHtml !== 'function') return null;
    closeDialog();
    var overlay = owner.createElement('div');
    overlay.className = 'machine-hub-modal';
    if (typeof overlay.setAttribute === 'function') overlay.setAttribute('data-machine-hub-modal', '');
    overlay.innerHTML = p.modalHtml(model);
    owner.body.appendChild(overlay);
    state.dialog = {
      model: model,
      overlay: overlay,
      kind: model.kind,
      targetId: model.targetId,
      blocking: false,
      requestId: newId('coord'),
      preflightId: '',
      checkboxes: {},
      confirmEnabled: false,
      status: model.status || '',
      stale: false,
    };
    syncConfirm();
    var first = typeof owner.getElementById === 'function' ? owner.getElementById('machine-hub-action-cancel') : null;
    if (first && typeof first.focus === 'function') first.focus();
    return state.dialog;
  }

  function closeDialog() {
    var dialog = state.dialog;
    if (!dialog) return false;
    if (dialog.overlay && dialog.overlay.parentNode && typeof dialog.overlay.parentNode.removeChild === 'function') {
      dialog.overlay.parentNode.removeChild(dialog.overlay);
    }
    state.dialog = null;
    return true;
  }

  function bindOnce() {
    var owner = documentRef();
    if (owner && typeof owner.addEventListener === 'function' && !owner.__ctmCoordinatorSwitchBound) {
      owner.__ctmCoordinatorSwitchBound = true;
      owner.addEventListener('click', onClick);
      owner.addEventListener('change', onChange);
      owner.addEventListener('keydown', onKeydown);
    }
    return true;
  }

  function actionOf(event) {
    var target = event && event.target;
    if (!target) return null;
    if (typeof target.closest === 'function') return target.closest('[data-machine-hub-action]');
    var node = target;
    while (node) {
      if (typeof node.getAttribute === 'function' && node.getAttribute('data-machine-hub-action') !== null) return node;
      node = node.parentNode;
    }
    return null;
  }

  function onClick(event) {
    var node = actionOf(event);
    if (!node) return null;
    var action = coordinatorText(node.getAttribute('data-machine-hub-action'));
    if (action === 'coordinator-dismiss') return closeDialog();
    if (action === 'coordinator-confirm') return confirm();
    if (action === 'coordinator-reload') return reload();
    return null;
  }

  function onChange(event) {
    var target = event && event.target;
    if (!target || typeof target.getAttribute !== 'function') return false;
    var ack = target.getAttribute('data-coordinator-ack');
    if (ack === 'takeover' || ack === 'phone-url') {
      if (state.dialog) state.dialog.checkboxes[ack] = target.checked === true;
      syncConfirm();
      return true;
    }
    return false;
  }

  function onKeydown(event) {
    if (!state.dialog || coordinatorText(event && event.key) !== 'Escape') return false;
    if (typeof event.preventDefault === 'function') event.preventDefault();
    return closeDialog();
  }

  // ── the open/preflight/start/cancel flow ───────────────────────────────────────────────────────
  /**
   * `open(targetId, kind)` — POST the preflight, then show the facts. `kind` is 'switch' | 'takeover'
   * | 'initial' (defaults to 'switch'). The requestId is minted ONCE here and reused on every retry.
   */
  function open(targetId, kindArg) {
    var target = coordinatorText(targetId);
    var switchKind = coordinatorText(kindArg) || 'switch';
    if (!target) return Promise.resolve(false);
    var model = { kind: switchKind, targetId: target, targetName: machineName(target), oldName: '', facts: [], status: 'Checking the fleet…' };
    openDialog(model);
    return request('/api/coordinator-switch/preflight', { method: 'POST', body: { targetInstanceId: target, kind: switchKind } })
      .then(function (result) {
        if (!state.dialog || state.dialog.targetId !== target) return false;
        if (!result.ok) return renderRefusal(result);
        var data = fieldsOf(result);
        state.dialog.preflightId = coordinatorText(data.preflightId);
        state.dialog.blocking = data.blocking === true;
        state.dialog.facts = Array.isArray(data.facts) ? data.facts : []; state.dialog.phoneUrl = data.phoneUrl || null;
        state.dialog.oldName = machineName(data.oldPrimaryId) || '';
        var fresh = dialogModel({
          kind: switchKind, targetId: target, targetName: machineName(target), oldName: state.dialog.oldName,
          facts: state.dialog.facts, status: '', phoneUrl: state.dialog.phoneUrl,
        });
        state.dialog.model = fresh;
        if (state.dialog.overlay) state.dialog.overlay.innerHTML = presenter().modalHtml(fresh);
        statusText(data.blocking ? 'Something blocks this switch — see the list above.' : 'Ready to switch — confirm to apply.');
        syncConfirm();
        return true;
      });
  }

  function renderRefusal(result) {
    state.dialog.step = 'refused';
    statusText(plainCode(codeOf(result), 'The switch could not be prepared') + ' — nothing was changed.');
    setConfirmEnabled(false);
    return false;
  }

  /** Confirm: POST the start with the dialog's own requestId (reused on every retry, never re-minted). */
  function confirm() {
    if (!state.dialog) return Promise.resolve(false);
    if (state.dialog.blocking === true) {
      statusText('Something blocks this switch — fix it above, then Reload.');
      return Promise.resolve(false);
    }
    if (state.dialog.kind === 'takeover' && !checkedAck('takeover')) {
      statusText('Tick the acknowledgement before starting a takeover.');
      return Promise.resolve(false);
    }
    var phoneUrlAck = fleetSettingsPageFn('phoneUrlNeedsAck'); if (phoneUrlAck && phoneUrlAck(state.dialog.phoneUrl) && !checkedAck('phone-url')) { statusText('Tick the acknowledgement before starting this switch.'); return Promise.resolve(false); }
    if (!state.dialog.preflightId) {
      statusText('Reopen the switch to re-check the fleet.');
      return Promise.resolve(false);
    }
    var dialog = state.dialog;
    var body = { preflightId: dialog.preflightId, requestId: dialog.requestId };
    if (dialog.kind === 'takeover') body.acknowledgeLoss = checkedAck('takeover');
    if (phoneUrlAck && phoneUrlAck(dialog.phoneUrl)) body.acknowledgePhoneUrl = true;
    statusText('Starting the switch…');
    return request('/api/coordinator-switch', { method: 'POST', body: body }).then(function (result) {
      if (!state.dialog || state.dialog !== dialog) return false;
      if (!result.ok && codeOf(result) === 'preflight_stale') {
        dialog.stale = true;
        showReload();
        statusText('The fleet changed — reopen to re-check.');
        setConfirmEnabled(false);
        return false;
      }
      if (!result.ok) return renderRefusal(result);
      closeDialog();
      return Promise.resolve(refresh()).then(function () { return true; });
    });
  }

  function showReload() {
    var node = dialogNode('machine-hub-action-reload');
    if (node) { node.hidden = false; if (typeof node.setAttribute === 'function') node.setAttribute('data-machine-hub-reload', '1'); }
    return !!node;
  }

  /** Reload re-runs the preflight on its own ONLY because the owner clicked it — never silently. */
  function reload() {
    if (!state.dialog) return Promise.resolve(false);
    var dialog = state.dialog;
    statusText('Re-checking the fleet…');
    dialog.stale = false;
    return request('/api/coordinator-switch/preflight', { method: 'POST', body: { targetInstanceId: dialog.targetId, kind: dialog.kind } })
      .then(function (result) {
        if (!state.dialog || state.dialog !== dialog) return false;
        if (!result.ok) return renderRefusal(result);
        var data = fieldsOf(result);
        dialog.preflightId = coordinatorText(data.preflightId);
        dialog.blocking = data.blocking === true; dialog.phoneUrl = data.phoneUrl || null;
        var over = data.oldPrimaryId === null || data.oldPrimaryId === undefined ? '' : coordinatorText(data.oldPrimaryId);
        dialog.oldName = over ? machineName(over) : '';
        var fresh = dialogModel({
          kind: dialog.kind, targetId: dialog.targetId, targetName: machineName(dialog.targetId), oldName: dialog.oldName,
          facts: Array.isArray(data.facts) ? data.facts : [], status: '', phoneUrl: dialog.phoneUrl,
        });
        dialog.model = fresh;
        if (dialog.overlay) dialog.overlay.innerHTML = presenter().modalHtml(fresh);
        statusText(data.blocking ? 'Still blocked — see the list above.' : 'Facts reloaded — confirm to apply.');
        syncConfirm();
        return true;
      });
  }

  /** `cancel(switchId)` — DELETE the running switch; past the pivot the server refuses (`switch_past_pivot`). */
  function cancel(switchId) {
    var id = coordinatorText(switchId);
    if (!id) return Promise.resolve(false);
    return request('/api/coordinator-switch/' + encodeURIComponent(id), { method: 'DELETE' }).then(function (result) {
      if (!result.ok) {
        statusText(codeOf(result) === 'switch_past_pivot'
          ? 'Too late to cancel — the switch is finishing'
          : plainCode(codeOf(result), 'Could not cancel the switch'));
        return false;
      }
      statusText('Switch cancelled.');
      return Promise.resolve(refresh()).then(function () { return true; });
    });
  }

  /** The current switch view, or null (the same GET the page's own refresh path would read). */
  function readStatus() {
    return request('/api/coordinator-switch', { method: 'GET' }).then(function (result) {
      var view = result && result.ok ? fieldsOf(result).switch : null;
      state.status = coordinatorRecord(view) ? view : null;
      return state.status;
    });
  }

  /** Repaint the progress line into the target card's own host (the card already exists). */
  function paintProgressLine(view) {
    var owner = documentRef();
    if (!owner || typeof owner.querySelector !== 'function' || !view) return false;
    var host = owner.querySelector('[data-machine-hub-role="' + coordinatorText(view.targetId) + '"]');
    if (!host) return false;
    var line = host.querySelector('[data-machine-hub-switch]');
    if (!line) return false;
    return true;
  }

  /** While a switch is active AND the page is visible, refresh GET /api/coordinator-switch every 15 s. */
  function startPolling(intervalMs) {
    stopPolling();
    var owner = documentRef();
    if (!owner || typeof owner.defaultView !== 'object' && typeof owner.visibilityState === 'undefined') { /* still poll in vm */ }
    timerFn = typeof d.setInterval === 'function' ? d.setInterval : (typeof globalThis !== 'undefined' && globalThis.setInterval ? globalThis.setInterval : null);
    if (!timerFn) return false;
    state.timer = timerFn(function () {
      if (typeof owner.visibilityState === 'string' && owner.visibilityState === 'hidden') return;
      readStatus().then(function (view) {
        if (!view || view.phase === 'done' || view.phase === 'cancelled') stopPolling();
      });
    }, typeof intervalMs === 'number' ? intervalMs : 15000);
    return true;
  }

  function stopPolling() {
    if (state.timer === null) return false;
    var clear = typeof d.clearInterval === 'function' ? d.clearInterval : (typeof globalThis !== 'undefined' && globalThis.clearInterval ? globalThis.clearInterval : null);
    if (clear) clear(state.timer);
    state.timer = null;
    return true;
  }

  return {
    kind: kind,
    open: open,
    confirm: confirm,
    reload: reload,
    cancel: cancel,
    close: closeDialog,
    dialog: function () { return state.dialog; },
    readStatus: readStatus,
    paintProgressLine: paintProgressLine,
    startPolling: startPolling,
    stopPolling: stopPolling,
    bindOnce: bindOnce,
    syncConfirm: syncConfirm,
  };
}

// ── the per-kind singletons the parents reach ────────────────────────────────────────────────────
var COORDINATOR_SWITCH_PAGES = {};
var COORDINATOR_SWITCH_CONTROLS = {
  TAKEOVER_HINT_AFTER_MS: COORDINATOR_SWITCH_TAKEOVER_HINT_AFTER_MS,
  // The pure helpers the view model delegates to (public/js/machines-view-model.js) — exported here
  // so that file keeps its size budget, and so the desktop and mobile surfaces share ONE implementation.
  coordinatorInfo: coordinatorInfo,
  coordinatorSwitchView: coordinatorSwitchView,
  coordinatorSwitchProgressText: coordinatorSwitchProgressText,
  coordinatorEtaText: coordinatorEtaText,
  // The switching fleet status and the "Show progress" highlight target — the rest of the
  // switch logic the view model reaches through this same global.
  coordinatorSwitchFleetStatus: coordinatorSwitchFleetStatus,
  coordinatorSwitchHighlightTarget: coordinatorSwitchHighlightTarget,
  // The ONE hook public/js/machine-hub-controls.js delegates to (its own diff stays tiny).
  ui: coordinatorSwitchUi,
  cardFacts: coordinatorCardFacts,
  cardSwitchView: coordinatorCardSwitchView,
};

function coordinatorSwitchControlsFor(kind, deps) {
  var key = coordinatorText(kind) || 'desktop';
  if (!COORDINATOR_SWITCH_PAGES[key]) {
    var merged = {};
    var source = deps || {};
    for (var prop in source) if (Object.prototype.hasOwnProperty.call(source, prop)) merged[prop] = source[prop];
    merged.kind = key;
    COORDINATOR_SWITCH_PAGES[key] = coordinatorSwitchControlsCreate(merged);
  }
  return COORDINATOR_SWITCH_PAGES[key];
}

function coordinatorSwitchControlsReset(kind) {
  if (kind) delete COORDINATOR_SWITCH_PAGES[coordinatorText(kind)];
  else COORDINATOR_SWITCH_PAGES = {};
}

COORDINATOR_SWITCH_CONTROLS.forPage = coordinatorSwitchControlsFor;
COORDINATOR_SWITCH_CONTROLS.reset = coordinatorSwitchControlsReset;
COORDINATOR_SWITCH_CONTROLS.create = coordinatorSwitchControlsCreate;


// Node: this section's public object JOINS the host file's own exports (FLEET_SETTINGS_VIEW, assigned
// above) — a folded section may never replace its host's module.exports, so this is a merge.
if (typeof module === 'object' && module.exports) {
  module.exports.COORDINATOR_SWITCH_CONTROLS = COORDINATOR_SWITCH_CONTROLS;
}
