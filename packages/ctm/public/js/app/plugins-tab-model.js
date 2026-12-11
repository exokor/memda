// public/js/app/plugins-tab-model.js — the PURE model of the Setup ▸ Plugins tab: the settings
// schema and the `{ code, message }` refusals.
//
// Adds the catalogs' pure half (`{ entries, sources }`): the per-audience
// grouping, the per-entry action, the warn rows, the https-only homepage rule and the one-click
// install body — the section's markup is js/app/plugins-tab-catalog.js.
//
// Why it is split out of js/app/plugins-tab.js: the row merge, the schema→control mapping,
// the restart-banner decision, the install gate and the refusal wording are
// pure functions of their arguments — no DOM, no fetch, no timers — and the unit spec drives them
// directly. Keeping them in a file of their own holds both halves under the function-size budget
// instead of growing one IIFE, and makes the pure part reachable without a browser.
//
// Load order: index.html loads THIS file first and js/app/plugins-tab.js immediately after; the DOM
// half reads the helpers off window.PluginsTabModel and re-publishes the same function objects as
// window.PluginsTab._internals. Both are classic scripts, loaded before /js/setup.js.
//
// Top-level statements are one IIFE; the single global it publishes is the frozen
// window.PluginsTabModel. Nothing here touches window/document/fetch/timers.

(function () {
  'use strict';

  var BUSY_TEXT = 'Another plugin change is still running.';
  var INSTALLED_LABEL = 'installed — restart to activate';

  // ── small shared helpers ───────────────────────────────────────────────────────────────────────

  /** Display text for an untrusted scalar: never an object, never 'undefined'. */
  function _text(value) {
    if (typeof value === 'string') return value;
    if (typeof value === 'number' && isFinite(value)) return String(value);
    return '';
  }

  function _isObject(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value);
  }

  // ── Merge the host's status rows with the installed manifest ─────────────────────────────

  function _manifestError(entry) {
    return _text(entry && entry.error) || _text(entry && entry.lastUpdateError);
  }

  function _rowFromHost(plugin) {
    var name = _text(plugin && plugin.name) || _text(plugin && plugin.id);
    return {
      name: name,
      id: _text(plugin && plugin.id) || name,
      version: _text(plugin && plugin.version),
      source: _text(plugin && plugin.source),
      spec: '',
      // 'active' | 'failed' | 'disabled' from the host; an unrecognised value is passed through
      // rather than guessed away (the pill shows it verbatim).
      status: _text(plugin && plugin.status) || 'failed',
      error: _text(plugin && plugin.error),
      note: '',
      loaded: true,
      installed: false,
      manifestStatus: '',
    };
  }

  function _rowFromManifest(entry) {
    var name = _text(entry && entry.name) || _text(entry && entry.spec);
    var failed = _text(entry && entry.status) === 'failed';
    return {
      name: name,
      id: name,
      version: _text(entry && entry.version),
      source: '',
      spec: _text(entry && entry.spec),
      // The host has no row for this record yet: it is installed but not loaded — a restart, not a
      // retry, is what changes that.
      status: failed ? 'failed' : 'installed',
      error: failed ? _manifestError(entry) : '',
      note: '',
      loaded: false,
      installed: true,
      manifestStatus: _text(entry && entry.status),
    };
  }

  /**
   * One row per plugin, keyed by package name (the host row's `name`, the manifest entry's `name`,
   * with the spec as the fallback both sides share). A row the host knows and the manifest records is
   * one row, so an installed-but-not-yet-loaded plugin never shows twice.
   */
  function _mergeRows(view) {
    var body = _isObject(view) ? view : {};
    var host = Array.isArray(body.plugins) ? body.plugins : [];
    var installed = Array.isArray(body.installed) ? body.installed : [];
    var rows = [];
    var index = {};
    host.forEach(function (plugin) {
      var row = _rowFromHost(plugin);
      rows.push(row);
      [row.name, row.id].forEach(function (key) {
        if (key && !Object.prototype.hasOwnProperty.call(index, key)) index[key] = row;
      });
    });
    installed.forEach(function (entry) {
      var name = _text(entry && entry.name) || _text(entry && entry.spec);
      var row = index[name];
      if (!row) {
        rows.push(_rowFromManifest(entry));
        return;
      }
      row.installed = true;
      row.manifestStatus = _text(entry && entry.status);
      if (!row.spec) row.spec = _text(entry && entry.spec);
      if (!row.version) row.version = _text(entry && entry.version);
      // A recorded failure is worth showing beside a row that IS loaded: the previous version kept
      // running, and the note names why the new one did not land (the engine's own `lastUpdateError`).
      var note = _text(entry && entry.lastUpdateError);
      if (!note && row.status === 'active' && _text(entry && entry.status) === 'failed') note = _manifestError(entry);
      if (note && note !== row.error) row.note = note;
    });
    return rows;
  }

  function _statusLabel(row) {
    var status = _text(row && row.status);
    if (status === 'installed') return INSTALLED_LABEL;
    return status || 'unknown';
  }

  /**
   * Which actions a row may offer. Update and Remove need a record in the installed manifest to act
   * on, and a host row that only exists in-tree or in config has none — offering them produced a 400
   * `no plugin "<name>" is recorded`. Enable/Disable and Settings apply to every row.
   */
  function _rowActions(row) {
    if (!_isObject(row)) return [];
    if (row.installed === true) return ['toggle', 'update', 'settings', 'remove'];
    return ['toggle', 'settings'];
  }

  /** The pill's colour class: a known state, else the neutral one a surprise state may not fake. */
  function _statusClass(row) {
    var status = _text(row && row.status);
    if (status === 'active' || status === 'failed' || status === 'disabled') return status;
    if (status === 'installed') return 'installed';
    return 'unknown';
  }

  // ── One control per declared setting ────────────────────────────────────────────────────

  /**
   * The value to show for a key the engine reported NO value for: the declaration's own `default`,
   * which is the only record of what an unset key means. Anything else stays `undefined`, so
   * the branch below renders exactly what it always did.
   */
  function _declaredDefault(declaration) {
    if (!_isObject(declaration) || !Object.prototype.hasOwnProperty.call(declaration, 'default')) return undefined;
    return declaration.default;
  }

  /**
   * A control description for one `memda.settings` key, and the ONLY place a value may become
   * DOM-visible. A `secret: true` declaration is always reported as an EMPTY password control plus
   * the engine's own `{ set }` badge: a value handed in by mistake (a string, an object, anything) is
   * never copied into the spec.
   *
   * An ABSENT stored value (`undefined`) falls back to the declaration's `default`, but only a default
   * the declaration can actually honour is used — and a value the engine did report always wins, so an
   * explicit false or '' is never overwritten by the default it was stored against. A secret never
   * takes one: the schema forbids a default for a secret, and the rule keeps any value out of the spec.
   */
  function _controlSpec(key, declaration, value) {
    var spec = {
      key: String(key),
      label: _text(declaration && declaration.title) || String(key),
      help: _text(declaration && declaration.description),
      required: !!(declaration && declaration.required === true),
      control: 'text',
      type: 'text',
      value: '',
      options: [],
      pattern: '',
      minimum: null,
      maximum: null,
      set: null,
      badge: '',
    };
    if (declaration && declaration.secret === true) {
      spec.control = 'secret';
      spec.type = 'password';
      spec.set = _isObject(value) && value.set === true;
      spec.badge = spec.set ? 'set' : 'not set';
      return spec;
    }
    var stored = value === undefined ? _declaredDefault(declaration) : value;
    var type = _text(declaration && declaration.type);
    if (type === 'boolean') {
      spec.control = 'checkbox';
      spec.type = 'checkbox';
      spec.value = stored === true;
      return spec;
    }
    if (type === 'number') {
      spec.control = 'number';
      spec.type = 'number';
      spec.value = (typeof stored === 'number' && isFinite(stored)) ? stored : '';
      spec.minimum = (declaration && typeof declaration.minimum === 'number') ? declaration.minimum : null;
      spec.maximum = (declaration && typeof declaration.maximum === 'number') ? declaration.maximum : null;
      return spec;
    }
    if (Array.isArray(declaration && declaration.enum)) {
      spec.control = 'select';
      spec.type = 'select';
      spec.options = declaration.enum.map(function (option) { return _text(option); });
      spec.value = _text(stored);
      // A default only counts when the declaration actually offers it — it is not a free-text value.
      if (value === undefined && spec.options.indexOf(spec.value) === -1) spec.value = '';
      return spec;
    }
    spec.value = _text(stored);
    spec.pattern = _text(declaration && declaration.pattern);
    return spec;
  }

  // ── The restart banner ──────────────────────────────────────────────────────────────────

  /** Either half is enough: a mutation this page just made, or a manifest change since the last boot. */
  function _bannerVisible(view) {
    if (!_isObject(view)) return false;
    return view.restartRequired === true || view.pendingRestart === true;
  }

  // ── refusals: `{ code, message }` ─────────────────────────────────────────────────────────

  /** The one wording rule for a refusal: the server's message, else its code, else the status line. */
  function _errorText(status, body) {
    var code = _text(body && body.code);
    // The mutex is the one refusal a caller can act on without reading further: a retry will work.
    if (code === 'plugin_busy') return BUSY_TEXT;
    var message = _text(body && body.message);
    if (message) return message;
    if (code) return code;
    return 'Request failed (' + String(status) + ')';
  }

  // ── Preview and the install gate ────────────────────────────────────────────────────────

  /** Install is only offered for a package the host's compat check and the problems list both pass. */
  function _installAllowed(info) {
    if (!_isObject(info)) return false;
    var problems = Array.isArray(info.problems) ? info.problems : [];
    return !!(info.compat && info.compat.ok === true) && problems.length === 0;
  }

  function _compatText(compat) {
    if (compat && compat.ok === true) return 'Compatible';
    return _text(compat && compat.message) || _text(compat && compat.code) || 'Not compatible with this host';
  }

  /** The preview's declared settings as `{ spec, required }` rows, required ones first-class. */
  function _previewSettings(info) {
    var declarations = _isObject(info) && _isObject(info.manifest) ? info.manifest.settings : null;
    if (!_isObject(declarations)) return [];
    return Object.keys(declarations).map(function (key) {
      var spec = _controlSpec(key, declarations[key], undefined);
      return { spec: spec, required: spec.required };
    });
  }

  // ── The catalogs (`{ entries, sources }`) ────────────────────────────────────

  // The audience order, owner first: the narrowest audience is the one the operator least wants
  // to hunt for. The labels are the section headings, not the wire values.
  var AUDIENCE_LABELS = [['owner', 'Owner'], ['company', 'Company'], ['public', 'Public']];

  /**
   * The entries a catalog actually lists. A catalog is UNTRUSTED INPUT (a URL belongs to someone
   * else, a file may be hand-edited), so an entry with no `spec` names nothing installable and is
   * dropped here rather than rendered as a dead row — the same bar the engine's own `usableEntries`
   * applies on the way in.
   */
  function _catalogEntries(catalog) {
    var body = _isObject(catalog) ? catalog : {};
    var list = Array.isArray(body.entries) ? body.entries : [];
    return list.filter(function (entry) {
      return _isObject(entry) && _text(entry.spec) !== '';
    });
  }

  /** The entries grouped by audience in the fixed order, with empty groups left out. */
  function _catalogGroups(catalog) {
    var entries = _catalogEntries(catalog);
    var groups = [];
    AUDIENCE_LABELS.forEach(function (pair) {
      var rows = entries.filter(function (entry) { return _text(entry.audience) === pair[0]; });
      if (rows.length === 0) return;
      groups.push({ audience: pair[0], label: pair[1], entries: rows });
    });
    return groups;
  }

  /**
   * Which control an entry offers. An entry the manifest already records is inert — the tab
   * never re-installs over an installed plugin. A `trusted` entry (the operator's OWN catalog,
   * `origin: 'config'`, audience owner/company) installs in one click; anything else previews, which
   * is the only flow that collects the risk acknowledgement.
   */
  function _catalogAction(entry) {
    if (!_isObject(entry)) return 'preview';
    if (entry.installed === true) return 'installed';
    if (entry.trusted === true) return 'install';
    return 'preview';
  }

  /**
   * The body a trusted one-click install posts. It NEVER carries `acknowledgeRisk` — the
   * operator gave that acknowledgement by adding the catalog itself, and the server's `trustedSpec`
   * check is what accepts the spec without it. A spec that is not trusted needs the checkbox flow.
   */
  function _catalogInstallBody(entry) {
    return { spec: _text(entry && entry.spec) };
  }

  /**
   * The sources that failed to read, as `{ source, code, message }` rows. A warning is a
   * compact line inside the catalog section — never an error state for the whole tab; an unreadable
   * user catalog must not hide the core one.
   */
  function _catalogWarnings(catalog) {
    var body = _isObject(catalog) ? catalog : {};
    var sources = Array.isArray(body.sources) ? body.sources : [];
    var rows = [];
    sources.forEach(function (source) {
      if (!_isObject(source) || source.ok !== false) return;
      rows.push({
        source: _text(source.source),
        code: _text(source.code),
        message: _text(source.message) || 'could not be read',
      });
    });
    return rows;
  }

  /**
   * A homepage link is rendered only for an `https://` URL: an entry is third-party data and a
   * `javascript:`/`data:` target is an injection sink, not a link (the tab has no markup sinks, so
   * this is the one way an entry could reach the DOM as anything but text).
   */
  function _catalogHomepage(entry) {
    var url = _text(entry && entry.homepage).trim();
    return /^https:\/\//i.test(url) ? url : '';
  }

  /** The exact `<name>@<version>` a lifecycle-script approval names, or '' without a version. */
  function _scriptIdentity(info) {
    if (!_isObject(info)) return '';
    var name = _text(info.name);
    var version = _text(info.version);
    return name && version ? name + '@' + version : '';
  }

  /** The install scripts a preview declares (incl. binding.gyp's implicit node-gyp), as {name, text}. */
  function _declaredScripts(info) {
    var scripts = _isObject(info && info.scripts) ? info.scripts : {};
    var rows = Object.keys(scripts).map(function (name) { return { name: name, text: _text(scripts[name]) }; });
    if (info && info.bindingGyp === true) rows.push({ name: 'install', text: 'node-gyp rebuild (binding.gyp is present)' });
    return rows;
  }

  if (typeof window !== 'undefined' && window) {
    // The one global: the pure helpers js/app/plugins-tab.js renders from and the unit spec drives.
    window.PluginsTabModel = Object.freeze({
      text: _text,
      isObject: _isObject,
      mergeRows: _mergeRows,
      statusLabel: _statusLabel,
      statusClass: _statusClass,
      rowActions: _rowActions,
      controlSpec: _controlSpec,
      bannerVisible: _bannerVisible,
      errorText: _errorText,
      installAllowed: _installAllowed,
      compatText: _compatText,
      previewSettings: _previewSettings,
      catalogGroups: _catalogGroups,
      catalogAction: _catalogAction,
      catalogWarnings: _catalogWarnings,
      catalogInstallBody: _catalogInstallBody,
      catalogHomepage: _catalogHomepage,
      scriptIdentity: _scriptIdentity,
      declaredScripts: _declaredScripts,
    });
  }
})();
