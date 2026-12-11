// public/js/app/plugins-tab.js — the Setup ▸ Plugins tab: the client half of the plugin routes
// (HTTP API and settings schema); it holds no plugin logic of its own.
//
// Shipped the routes (packages/ctm/lib/api/setup-plugins.js, `/api/setup/plugins/*`)
// and the engine/host; this file is the CLIENT half and holds no plugin logic of its own —
// every list, preview, install, enable, update, remove and settings write is one of those routes:
//
//   GET    /api/setup/plugins                 -> { plugins, installed, diagnostics, bootedAt,
//                                                apiVersion, pendingRestart } (+ catalog with ?catalog=1)
//   POST   /api/setup/plugins/inspect  {spec}  -> preview (name, version, compat, problems, manifest)
//   POST   /api/setup/plugins/install  {spec, acknowledgeRisk:true}
//   POST   /api/setup/plugins/update   {name?} -> { updated, unchanged, failed, restartRequired }
//   POST   /api/setup/plugins/remove   {name}
//   POST   /api/setup/plugins/enabled  {name, enabled}
//   GET    /api/setup/plugins/settings?id=<id> -> { schema, values }   (a secret is { set })
//   PUT    /api/setup/plugins/settings {id, values}                    (null deletes a key)
//
// Activation is a RESTART. There is no hot load, no reload route and no sandbox claim: the
// banner calls the page's own guarded global `restartAll()`, and the install warning says what the
// design says — a plugin runs with the user's privileges and can read their files.
//
// A secret never reaches this file as a value (the engine reports `{ set }`), and the form
// renders it as an EMPTY type=password input whatever it was handed — an empty secret input on save
// means "leave unchanged" (the key is omitted) and the per-secret Clear control sends `null`.
//
// Adds the catalogs: the `?catalog=1` field of the SAME GET, and the "Available
// plugins" section — whose markup is a third script, js/app/plugins-tab-catalog.js, because this
// IIFE is at its own-lines budget. See the header there; this file owns the two mutations a catalog
// entry can run (a trusted one-click install, and the preview that never skips the checkbox).
//
// It is a plain classic script, loaded right after js/app/plugin-access.js and before /js/setup.js, so
// `window.PluginsTab` exists before anything calls it. setup.js is size-frozen and unchanged: its
// `_setSetupActiveTab` already shows `#setup-section-plugins` because the section id exists in
// index.html, and this module loads its own data (a delegated click on `#setup-panel
// .setup-tab[data-tab="plugins"]`, plus a DOMContentLoaded deep-link check for `#setup&tab=plugins`).
// Top-level statements are one IIFE; the single global it publishes is the frozen `window.PluginsTab`.
//
// The PURE half — the row merge, the schema→control mapping, the banner decision,
// the install gate and the refusal wording — lives in js/app/plugins-tab-model.js,
// which index.html loads immediately BEFORE this file; `window.PluginsTab._internals` re-publishes
// those same function objects. Everything below is DOM, requests and state.
//
// Every DOM node is built with document.createElement + textContent: plugin names, version strings,
// error texts and setting titles/descriptions are third-party DATA and are never markup.

(function () {
  'use strict';

  var API = '/api/setup/plugins';
  var ROOT_ID = 'setup-plugins-root';
  var SECTION_ID = 'setup-section-plugins';
  var MESSAGE_ID = 'setup-plugins-message';
  var TRUST_TEXT = 'I trust this plugin. Plugins run with your user\'s privileges and can read your files.';

  // Everything the renderer reads, in one place: the last GET body, whether a mutation has asked for a
  // restart, whether a request is in flight (every action button is disabled while it is), the last
  // preview and the settings form currently open. `message` is the tab's own inline message line.
  var state = {
    view: null,
    restartRequired: false,
    busy: false,
    spec: '',
    preview: null,
    trusted: false,
    settingsFor: null,
    settings: null,
    message: { text: '', kind: 'info' },
  };

  // ── the pure model (js/app/plugins-tab-model.js, loaded just before this file) ─────────────────
  //
  // The row merge, the schema→control mapping, the banner decision, the
  // install gate and the refusal wording are pure functions of their arguments, so they live
  // in the model script: each file stays under the function-size budget and the pure half is driven
  // by the spec without a DOM. A page that somehow missed that script reports it in the tab (see
  // _render — nothing below calls a helper before _render has run) rather than throwing on load.
  var MODEL = (typeof window !== 'undefined' && window) ? window.PluginsTabModel : null;
  var _text = MODEL && MODEL.text, _isObject = MODEL && MODEL.isObject, _mergeRows = MODEL && MODEL.mergeRows,
      _statusLabel = MODEL && MODEL.statusLabel, _statusClass = MODEL && MODEL.statusClass,
      _controlSpec = MODEL && MODEL.controlSpec, _bannerVisible = MODEL && MODEL.bannerVisible,
      _errorText = MODEL && MODEL.errorText, _installAllowed = MODEL && MODEL.installAllowed,
      _compatText = MODEL && MODEL.compatText, _previewSettings = MODEL && MODEL.previewSettings,
      _rowActionKinds = MODEL && MODEL.rowActions, _catalogInstallBody = MODEL && MODEL.catalogInstallBody,
      _scriptIdentity = MODEL && MODEL.scriptIdentity, _declaredScripts = MODEL && MODEL.declaredScripts;

  // ── DOM helpers ────────────────────────────────────────────────────────────────────────────────

  function _el(tag, className) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    return node;
  }

  function _button(label, className, onClick) {
    var button = _el('button', className || 'setup-btn setup-btn-secondary');
    button.type = 'button';
    button.textContent = label;
    button.addEventListener('click', onClick);
    return button;
  }

  function _actionButton(label, className, disabled, onClick) {
    var button = _button(label, 'setup-btn setup-btn-secondary btn-xs' + (className ? ' ' + className : ''), onClick);
    button.disabled = disabled === true;
    return button;
  }

  // ── requests ───────────────────────────────────────────────────────────────────────────────────

  async function _request(method, path, body) {
    var init = { method: method, headers: { 'Content-Type': 'application/json' } };
    if (body !== undefined && body !== null) init.body = JSON.stringify(body);
    var response = await fetch(path, init);
    var data = null;
    try {
      data = await response.json();
    } catch (error) {
      data = null; /* expected: a refusal or an empty success may carry no JSON body (the status line reports it) */
    }
    return { ok: response.ok, status: response.status, data: data };
  }

  function _okBody(result) {
    if (result.ok) return _isObject(result.data) ? result.data : {};
    var error = new Error(_errorText(result.status, result.data));
    error.code = _text(result.data && result.data.code);
    throw error;
  }

  function _post(path, body) {
    return _request('POST', API + path, body).then(_okBody);
  }

  function _report(text, kind) {
    state.message = { text: typeof text === 'string' ? text : '', kind: kind === 'error' ? 'error' : 'info' };
    _paintMessage();
  }

  function _paintMessage() {
    var node = document.getElementById(MESSAGE_ID);
    if (!node) return;
    node.textContent = state.message.text;
    node.className = state.message.kind === 'error' ? 'plugins-message plugins-message-error' : 'plugins-message';
    node.hidden = !state.message.text;
  }

  async function _refresh() {
    try {
      // The catalog is opt-in (`?catalog=1`) and rides the SAME read the status view
      // uses — one request per render, never a second poll of its own.
      state.view = _okBody(await _request('GET', API + '?catalog=1', null));
      return true;
    } catch (error) {
      // REPORT: the read failure lands in the tab's message line; the rows keep the last good view.
      _report(_text(error && error.message) || 'Could not read the plugin status.', 'error');
      return false;
    }
  }

  /**
   * One mutation: report, paint the busy state (every action button is disabled), run, then re-GET the
   * list so the tab shows the host's own truth rather than an optimistic guess. A failure is REPORTed
   * in the tab's message line — never a browser alert.
   */
  async function _mutate(label, run, done) {
    if (state.busy) return null;
    state.busy = true;
    _report(label);
    _render();
    var result = null;
    try {
      result = await run();
    } catch (error) {
      state.busy = false;
      _report(_text(error && error.message) || 'Request failed', 'error');
      _render();
      return null;
    }
    if (result && result.restartRequired === true) state.restartRequired = true;
    state.busy = false;
    if (typeof done === 'function') done(result);
    await _refresh();
    _render();
    return result;
  }

  // ── actions ────────────────────────────────────────────────────────────────────────────────────

  function _pluginName(row) {
    return _text(row && row.name) || _text(row && row.id);
  }

  function _toggleEnabled(row) {
    var name = _pluginName(row);
    var enabled = row.status === 'disabled';
    void _mutate(
      (enabled ? 'Enabling ' : 'Disabling ') + name + '…',
      function () { return _post('/enabled', { name: name, enabled: enabled }); },
      function () {
        _report(name + (enabled ? ' will be enabled after a restart.' : ' will be disabled after a restart.'));
      },
    );
  }

  function _update(row) {
    var name = _pluginName(row);
    void _mutate(
      'Updating ' + name + '…',
      function () { return _post('/update', { name: name }); },
      function (result) {
        var updated = Array.isArray(result && result.updated) ? result.updated.length : 0;
        var unchanged = Array.isArray(result && result.unchanged) ? result.unchanged.length : 0;
        var failed = Array.isArray(result && result.failed) ? result.failed.length : 0;
        _report('Update finished: ' + updated + ' updated, ' + unchanged + ' unchanged, ' + failed + ' failed.');
      },
    );
  }

  function _remove(row) {
    var name = _pluginName(row);
    // A removal deletes the plugin's files and its stored settings: name it before asking.
    if (typeof window.confirm === 'function' && !window.confirm('Remove the plugin "' + name + '"? Its files and stored settings are deleted.')) return;
    void _mutate(
      'Removing ' + name + '…',
      function () { return _post('/remove', { name: name }); },
      function () { _report(name + ' was removed. Restart to unload it from the running process.'); },
    );
  }

  function _preview() {
    var spec = _text(state.spec).trim();
    if (!spec) {
      _report('Enter a package name, git URL or path to preview.', 'error');
      return;
    }
    void _mutate(
      'Reading ' + spec + '…',
      function () { return _post('/inspect', { spec: spec }); },
      function (result) {
        state.preview = result || null;
        state.trusted = false;
        // A new preview is a new identity: a tick the operator gave the LAST preview must not carry.
        state.scriptsApproved = false;
        _report('');
      },
    );
  }

  function _install(info) {
    var spec = _text(state.spec).trim() || _text(info && info.spec);
    if (state.trusted !== true) {
      _report('Tick the trust box before installing.', 'error');
      return;
    }
    // Scripts stay OFF unless the operator ticked the script box for THIS preview; the
    // identity approved is exactly `<name>@<version>`, as the server resolved it.
    var body = { spec: spec, acknowledgeRisk: true };
    var identity = _scriptIdentity(info);
    if (state.scriptsApproved === true && identity) body.allowScripts = [identity];
    void _mutate(
      'Installing ' + spec + '…',
      // The acknowledgement the checkbox collected is stated explicitly in the body.
      function () { return _post('/install', body); },
      function (result) {
        var name = _text(result && result.entry && result.entry.name) || spec;
        state.preview = null;
        state.trusted = false;
        state.scriptsApproved = false;
        state.spec = '';
        _report(name + ' was installed. Restart to activate it.');
      },
    );
  }

  function _openSettings(row) {
    var id = _pluginName(row);
    if (state.settingsFor === id) {
      state.settingsFor = null;
      state.settings = null;
      _render();
      return;
    }
    state.settingsFor = id;
    state.settings = null;
    _render();
    void _loadSettings(id);
  }

  async function _loadSettings(id) {
    try {
      state.settings = _okBody(await _request('GET', API + '/settings?id=' + encodeURIComponent(id), null));
    } catch (error) {
      // REPORT: a refusal (an unknown id, say) is shown inside the row that asked for the form.
      state.settings = { error: _text(error && error.message) || 'Could not read these settings.' };
    }
    _render();
  }

  function _saveSettings(row, controls) {
    var id = _pluginName(row);
    var values = {};
    for (var index = 0; index < controls.length; index += 1) {
      var read = controls[index].read();
      if (read.error) {
        _report('"' + read.key + '" ' + read.error + '.', 'error');
        return;
      }
      if (Object.prototype.hasOwnProperty.call(read, 'value')) values[read.key] = read.value;
    }
    // An all-unchanged form (every secret left empty) has nothing to write.
    if (Object.keys(values).length === 0) {
      _report('Nothing to save — every field is unchanged.');
      return;
    }
    void _mutate(
      'Saving settings for ' + id + '…',
      function () { return _request('PUT', API + '/settings', { id: id, values: values }).then(_okBody); },
      function () {
        state.settingsFor = null;
        state.settings = null;
        _report('Settings saved.');
      },
    );
  }

  function _restart() {
    // Activation is the process restart the page already owns. Never a URL of our own.
    if (typeof window.restartAll === 'function') {
      window.restartAll();
      return;
    }
    _report('The restart control is not available on this page — restart CTM from the terminal.', 'error');
  }

  // ── DOM: the shell ─────────────────────────────────────────────────────────────────────────────

  function _render() {
    var root = document.getElementById(ROOT_ID);
    if (!root) return;
    if (!MODEL) {
      // Load-order failure (js/app/plugins-tab-model.js missing or blocked): name it in the tab
      // instead of throwing while this script loads.
      root.textContent = '';
      var missing = _el('p', 'plugins-empty');
      missing.textContent = 'The plugins model script (js/app/plugins-tab-model.js) did not load — reload the page.';
      root.appendChild(missing);
      return;
    }
    var card = _el('div', 'card plugins-card');
    card.id = 'setup-plugins';
    _heroNode(card);
    _bannerNode(card);
    var message = _el('div', 'plugins-message');
    message.id = MESSAGE_ID;
    message.setAttribute('role', 'status');
    message.setAttribute('aria-live', 'polite');
    message.textContent = state.message.text;
    message.hidden = !state.message.text;
    card.appendChild(message);
    _installedNode(card);
    _catalogNode(card);
    _diagnosticsNode(card);
    _installNode(card);
    root.textContent = '';
    root.appendChild(card);
  }

  function _heroNode(card) {
    var hero = _el('div', 'plugins-hero');
    var copy = _el('div', 'plugins-hero-copy');
    var title = document.createElement('h2');
    title.textContent = 'Plugins';
    var line = document.createElement('p');
    line.textContent = 'Plugins run with your user\'s privileges and can read your files. Installing, enabling or removing one needs a restart to take effect.';
    copy.appendChild(title);
    copy.appendChild(line);
    hero.appendChild(copy);
    hero.appendChild(_button('Refresh', 'setup-btn setup-btn-secondary', function () {
      void _refresh().then(function () { _render(); });
    }));
    card.appendChild(hero);
  }

  function _bannerNode(card) {
    var visible = _bannerVisible({ restartRequired: state.restartRequired, pendingRestart: state.view && state.view.pendingRestart });
    if (!visible) return;
    var banner = _el('div', 'plugins-banner');
    banner.setAttribute('role', 'status');
    var text = _el('span', 'plugins-banner-text');
    text.textContent = 'Restart to apply plugin changes';
    banner.appendChild(text);
    banner.appendChild(_button('Restart', 'setup-btn setup-btn-primary', function () { _restart(); }));
    card.appendChild(banner);
  }

  // ── DOM: the installed list ────────────────────────────────────────────────────────────

  function _installedNode(card) {
    var heading = document.createElement('h3');
    heading.className = 'plugins-subhead';
    heading.textContent = 'Installed plugins';
    card.appendChild(heading);
    if (!state.view) {
      var loading = _el('p', 'plugins-empty');
      loading.textContent = 'Loading plugins…';
      card.appendChild(loading);
      return;
    }
    var rows = _mergeRows(state.view);
    if (rows.length === 0) {
      var empty = _el('p', 'plugins-empty');
      empty.textContent = 'No plugins installed.';
      card.appendChild(empty);
      return;
    }
    var list = _el('div', 'plugins-list');
    rows.forEach(function (row) { list.appendChild(_rowNode(row)); });
    card.appendChild(list);
  }

  function _rowNode(row) {
    var node = _el('div', 'plugins-row');
    node.setAttribute('data-plugin', _pluginName(row));
    var main = _el('div', 'plugins-row-main');
    var head = _el('div', 'plugins-row-title');
    var name = _el('span', 'plugins-name');
    name.textContent = _pluginName(row) || 'unnamed plugin';
    head.appendChild(name);
    if (row.version) {
      var version = _el('span', 'plugins-version');
      version.textContent = row.version;
      head.appendChild(version);
    }
    var pill = _el('span', 'plugins-pill plugins-pill-' + _statusClass(row));
    pill.textContent = _statusLabel(row);
    head.appendChild(pill);
    main.appendChild(head);
    // The rows' "which spec / where from" line, then the host's or the manifest's own error text.
    var detail = row.spec || row.source || '';
    if (detail) {
      var sub = _el('div', 'plugins-row-sub');
      sub.textContent = detail;
      main.appendChild(sub);
    }
    if (row.error) {
      var problem = _el('div', 'plugins-row-error');
      problem.textContent = row.error;
      main.appendChild(problem);
    }
    if (row.note && row.note !== row.error) {
      var note = _el('div', 'plugins-row-error');
      note.textContent = row.note;
      main.appendChild(note);
    }
    node.appendChild(main);
    node.appendChild(_rowActions(row));
    if (state.settingsFor && state.settingsFor === _pluginName(row)) node.appendChild(_settingsNode(row));
    return node;
  }

  function _rowActions(row) {
    var actions = _el('div', 'plugins-row-actions');
    var busy = state.busy;
    // Which actions this row may offer is the model's call: Update/Remove need a manifest
    // record, and a host row that only exists in-tree or in config has none.
    var kinds = _rowActionKinds(row);
    if (kinds.indexOf('toggle') !== -1) {
      actions.appendChild(_actionButton(row.status === 'disabled' ? 'Enable' : 'Disable', '', busy, function () {
        _toggleEnabled(row);
      }));
    }
    if (kinds.indexOf('update') !== -1) actions.appendChild(_actionButton('Update', '', busy, function () { _update(row); }));
    if (kinds.indexOf('settings') !== -1) actions.appendChild(_actionButton('Settings', '', busy, function () { _openSettings(row); }));
    if (kinds.indexOf('remove') !== -1) actions.appendChild(_actionButton('Remove', 'setup-btn-danger', busy, function () { _remove(row); }));
    return actions;
  }

  function _catalogNode(card) {
    // "Available plugins". The markup lives in js/app/plugins-tab-catalog.js because this
    // IIFE is at its own-lines budget; the section is a pure function of `state.view.catalog` and the
    // two things a click can do are the mutations here, next to every other one in this file.
    var catalog = (typeof window !== 'undefined' && window) ? window.PluginsTabCatalog : null;
    if (!catalog || typeof catalog.section !== 'function') return;
    var node = catalog.section({
      catalog: state.view && state.view.catalog,
      busy: state.busy,
      // A trusted catalog is the operator's own, so Install is ONE click and the body carries
      // no acknowledgement (the server's `trustedSpec` accepts exactly that spec). Anything else
      // previews: the entry's spec fills the install input and the existing two-step flow runs, so a
      // risk checkbox is never skipped.
      onInstall: function (entry) {
        var spec = _text(entry && entry.spec);
        void _mutate(
          'Installing ' + spec + '…',
          function () { return _post('/install', _catalogInstallBody(entry)); },
          function (result) {
            var name = _text(result && result.entry && result.entry.name) || spec;
            _report(name + ' was installed. Restart to activate it.');
          },
        );
      },
      onPreview: function (entry) {
        state.spec = _text(entry && entry.spec);
        state.preview = null;
        state.trusted = false;
        _render();
        _preview();
      },
    });
    if (node) card.appendChild(node);
  }

  function _diagnosticsNode(card) {
    var entries = (state.view && Array.isArray(state.view.diagnostics)) ? state.view.diagnostics : [];
    if (entries.length === 0) return;
    var box = _el('div', 'plugins-diagnostics');
    var heading = document.createElement('h3');
    heading.className = 'plugins-subhead';
    heading.textContent = 'Diagnostics';
    box.appendChild(heading);
    var list = document.createElement('ul');
    entries.forEach(function (entry) {
      var item = document.createElement('li');
      var level = _text(entry && entry.level) || 'info';
      item.textContent = level + ': ' + (_text(entry && entry.message) || 'unknown');
      list.appendChild(item);
    });
    box.appendChild(list);
    card.appendChild(box);
  }

  // ── DOM: install ───────────────────────────────────────────────────────────────────────

  function _installNode(card) {
    var box = _el('div', 'plugins-install');
    var heading = document.createElement('h3');
    heading.className = 'plugins-subhead';
    heading.textContent = 'Install a plugin';
    box.appendChild(heading);
    var row = _el('div', 'plugins-install-row');
    var input = document.createElement('input');
    input.type = 'text';
    input.className = 'plugins-input';
    input.id = 'setup-plugins-spec';
    input.placeholder = 'npm package, git URL or path';
    input.autocomplete = 'off';
    input.spellcheck = false;
    input.value = state.spec;
    input.addEventListener('input', function () { state.spec = input.value; });
    input.addEventListener('keydown', function (event) {
      if (event.key === 'Enter') {
        event.preventDefault();
        _preview();
      }
    });
    row.appendChild(input);
    row.appendChild(_actionButton('Preview', '', state.busy, function () { _preview(); }));
    box.appendChild(row);
    var preview = _previewNode();
    if (preview) box.appendChild(preview);
    card.appendChild(box);
  }

  function _previewNode() {
    var info = state.preview;
    if (!_isObject(info)) return null;
    var box = _el('div', 'plugins-preview');
    var head = _el('div', 'plugins-row-title');
    var name = _el('span', 'plugins-name');
    name.textContent = _text(info.name) || 'unknown plugin';
    head.appendChild(name);
    if (_text(info.version)) {
      var version = _el('span', 'plugins-version');
      version.textContent = _text(info.version);
      head.appendChild(version);
    }
    var compat = _el('span', 'plugins-compat plugins-compat-' + (_installAllowed(info) ? 'ok' : 'fail'));
    compat.textContent = _compatText(info.compat);
    head.appendChild(compat);
    box.appendChild(head);
    var problems = Array.isArray(info.problems) ? info.problems : [];
    if (problems.length > 0) {
      var list = document.createElement('ul');
      list.className = 'plugins-problems';
      problems.forEach(function (problem) {
        var item = document.createElement('li');
        item.textContent = _text(problem && problem.message) || _text(problem && problem.code) || 'Unknown problem';
        list.appendChild(item);
      });
      box.appendChild(list);
    }
    var declared = _previewSettings(info);
    if (declared.length > 0) {
      var settings = _el('div', 'plugins-preview-settings');
      var label = _el('div', 'plugins-row-sub');
      label.textContent = 'Settings this plugin declares:';
      settings.appendChild(label);
      var settingsList = document.createElement('ul');
      declared.forEach(function (entry) {
        var item = document.createElement('li');
        item.textContent = entry.spec.label + (entry.required ? ' (required)' : '');
        settingsList.appendChild(item);
      });
      settings.appendChild(settingsList);
      box.appendChild(settings);
    }
    if (!_installAllowed(info)) {
      // compat.ok false, or a problem the host does not own: the gate is closed and says why above.
      var blocked = _el('div', 'plugins-install-blocked');
      blocked.textContent = 'This plugin cannot be installed on this host.';
      box.appendChild(blocked);
      return box;
    }
    var scripts = _scriptsNode(info);
    if (scripts) box.appendChild(scripts);
    var trust = document.createElement('label');
    trust.className = 'plugins-trust';
    var check = document.createElement('input');
    check.type = 'checkbox';
    check.checked = state.trusted === true;
    check.addEventListener('change', function () {
      state.trusted = check.checked === true;
      _render();
    });
    trust.appendChild(check);
    var warning = document.createElement('span');
    warning.textContent = TRUST_TEXT;
    trust.appendChild(warning);
    box.appendChild(trust);
    box.appendChild(_actionButton('Install', 'setup-btn-primary', state.busy || state.trusted !== true, function () { _install(info); }));
    return box;

    // Npm always runs --ignore-scripts, so this unchecked tick is the only way declared install
    // scripts run. The script text is third-party data: textContent only, never markup.
    function _scriptsNode(info) {
      var rows = _declaredScripts(info);
      var identity = _scriptIdentity(info);
      if (rows.length === 0 || !identity) return null;
      var box = _el('div', 'plugins-preview-settings');
      var label = _el('div', 'plugins-row-sub');
      label.textContent = 'Install scripts this plugin declares — they run with your privileges, and are NOT run unless you tick below:';
      box.appendChild(label);
      var list = document.createElement('ul');
      rows.forEach(function (row) {
        var item = document.createElement('li');
        item.textContent = row.name + ': ' + row.text;
        list.appendChild(item);
      });
      box.appendChild(list);
      var approve = document.createElement('label');
      approve.className = 'plugins-trust';
      var check = document.createElement('input');
      check.type = 'checkbox';
      check.checked = state.scriptsApproved === true;
      check.addEventListener('change', function () {
        state.scriptsApproved = check.checked === true;
        _render();
      });
      approve.appendChild(check);
      var text = _el('span');
      text.textContent = 'Run these install scripts for ' + identity;
      approve.appendChild(text);
      box.appendChild(approve);
      return box;
    }
  }

  // ── DOM: settings ──────────────────────────────────────────────────────────────────────

  function _fieldNode(spec) {
    var wrap = document.createElement('label');
    wrap.className = 'plugins-field';
    var label = _el('span', 'plugins-field-label');
    label.textContent = spec.label + (spec.required ? ' *' : '');
    wrap.appendChild(label);
    var cleared = false;
    var control;
    if (spec.control === 'checkbox') {
      control = document.createElement('input');
      control.type = 'checkbox';
      control.checked = spec.value === true;
    } else if (spec.control === 'select') {
      control = document.createElement('select');
      spec.options.forEach(function (option) {
        var node = document.createElement('option');
        node.value = option;
        node.textContent = option;
        if (option === spec.value) node.selected = true;
        control.appendChild(node);
      });
    } else if (spec.control === 'number') {
      control = document.createElement('input');
      control.type = 'number';
      if (spec.minimum !== null) control.min = String(spec.minimum);
      if (spec.maximum !== null) control.max = String(spec.maximum);
      control.value = spec.value === '' ? '' : String(spec.value);
    } else if (spec.control === 'secret') {
      // EMPTY, always. The badge — not a value — says whether one is stored.
      control = document.createElement('input');
      control.type = 'password';
      control.autocomplete = 'new-password';
      control.value = '';
      control.placeholder = spec.set ? 'unchanged' : 'not set';
    } else {
      control = document.createElement('input');
      control.type = 'text';
      if (spec.pattern) control.pattern = spec.pattern;
      control.autocomplete = 'off';
      control.value = spec.value;
    }
    control.name = spec.key;
    wrap.appendChild(control);
    if (spec.control === 'secret') {
      var badge = _el('span', 'plugins-badge');
      badge.textContent = spec.badge;
      wrap.appendChild(badge);
      wrap.appendChild(_actionButton('Clear', '', state.busy, function () {
        cleared = true;
        badge.textContent = 'will be cleared on save';
      }));
    }
    if (spec.help) {
      var help = _el('span', 'plugins-field-help');
      help.textContent = spec.help;
      wrap.appendChild(help);
    }
    function read() {
      if (spec.control === 'secret') {
        if (cleared) return { key: spec.key, value: null };
        // An untouched empty secret field names nothing: the key is omitted, so the stored secret is
        // left exactly as it is.
        if (control.value === '') return null;
        return { key: spec.key, value: control.value };
      }
      if (spec.control === 'checkbox') return { key: spec.key, value: control.checked === true };
      if (spec.control === 'number') {
        var raw = String(control.value).trim();
        if (raw === '') return { key: spec.key, value: null };
        var parsed = Number(raw);
        if (!isFinite(parsed)) return { key: spec.key, error: 'must be a number' };
        return { key: spec.key, value: parsed };
      }
      return { key: spec.key, value: control.value };
    }
    return { wrap: wrap, read: read };
  }

  function _settingsNode(row) {
    var box = _el('div', 'plugins-settings');
    var heading = document.createElement('h4');
    heading.className = 'plugins-subhead';
    heading.textContent = 'Settings';
    box.appendChild(heading);
    var loaded = state.settings;
    if (!loaded) {
      var loading = _el('div', 'plugins-row-sub');
      loading.textContent = 'Loading settings…';
      box.appendChild(loading);
      return box;
    }
    if (loaded.error) {
      var failure = _el('div', 'plugins-row-error');
      failure.textContent = loaded.error;
      box.appendChild(failure);
      return box;
    }
    var schema = _isObject(loaded.schema) ? loaded.schema : {};
    var values = _isObject(loaded.values) ? loaded.values : {};
    var keys = Object.keys(schema);
    if (keys.length === 0) {
      var none = _el('div', 'plugins-row-sub');
      none.textContent = 'This plugin declares no settings.';
      box.appendChild(none);
      return box;
    }
    var form = document.createElement('form');
    form.className = 'plugins-settings-form';
    var controls = keys.map(function (key) {
      var field = _fieldNode(_controlSpec(key, schema[key], values[key]));
      form.appendChild(field.wrap);
      return field;
    });
    var actions = _el('div', 'plugins-settings-actions');
    var save = document.createElement('button');
    save.type = 'submit';
    save.className = 'setup-btn setup-btn-primary btn-xs';
    save.textContent = 'Save';
    save.disabled = state.busy;
    actions.appendChild(save);
    form.appendChild(actions);
    form.addEventListener('submit', function (event) {
      event.preventDefault();
      _saveSettings(row, controls);
    });
    box.appendChild(form);
    return box;
  }

  // ── entry points ───────────────────────────────────────────────────────────────────────────────

  var started = false;

  /** Render (or re-read) only while the section is on screen; a hidden tab costs no request. */
  function _maybeRender(force) {
    var section = document.getElementById(SECTION_ID);
    if (!section) return;
    if (!force && section.style && section.style.display === 'none') return;
    if (!MODEL) { _render(); return; }
    if (started) {
      void _refresh().then(function () { _render(); });
      return;
    }
    started = true;
    _render();
    void _refresh().then(function () { _render(); });
  }

  function _isPluginsTab(node) {
    var el = node;
    while (el) {
      if (el.getAttribute && el.getAttribute('data-tab') === 'plugins'
        && String(el.className || '').split(/\s+/).indexOf('setup-tab') !== -1) return true;
      el = el.parentNode;
    }
    return false;
  }

  if (typeof document !== 'undefined' && document && typeof document.addEventListener === 'function') {
    // The click itself is setup.js's (it switches the section visible); this listener only learns that
    // the Plugins tab is now the active one, which is also how a second click re-reads the status.
    document.addEventListener('click', function (event) {
      if (_isPluginsTab(event && event.target)) _maybeRender(true);
    });
    // Deep link (#setup&tab=plugins): setup.js's own DOMContentLoaded handler is registered after this
    // file's, so the section's display state is only final one turn later.
    document.addEventListener('DOMContentLoaded', function () {
      /* deadline-exempt: a zero-delay one-shot that defers the first render by one task so setup.js has finalised the section's display; not a recovery/activation deadline */
      if (typeof setTimeout === 'function') setTimeout(function () { _maybeRender(); }, 0);
      else _maybeRender();
    });
  }

  if (typeof window !== 'undefined' && window) {
    // The pure helpers the unit spec drives without a DOM (row merge, control specs, the banner
    // decision, the refusal wording) live in js/app/plugins-tab-model.js and are re-published here —
    // the SAME function objects, not copies — frozen beside the one callable entry point.
    window.PluginsTab = Object.freeze({
      render: _maybeRender,
      _internals: Object.freeze({
        mergeRows: _mergeRows,
        controlSpec: _controlSpec,
        rowActions: _rowActionKinds,
        bannerVisible: _bannerVisible,
        errorText: _errorText,
        installAllowed: _installAllowed,
        compatText: _compatText,
        previewSettings: _previewSettings,
        statusLabel: _statusLabel,
        catalogGroups: MODEL && MODEL.catalogGroups, catalogAction: MODEL && MODEL.catalogAction,
        catalogWarnings: MODEL && MODEL.catalogWarnings, catalogInstallBody: _catalogInstallBody,
        catalogHomepage: MODEL && MODEL.catalogHomepage, scriptIdentity: _scriptIdentity, declaredScripts: _declaredScripts,
      }),
    });
  }
})();
