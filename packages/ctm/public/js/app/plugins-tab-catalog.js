// public/js/app/plugins-tab-catalog.js — the DOM for the Setup ▸ Plugins tab's "Available plugins"
// section.
//
// WHY IT IS A FILE OF ITS OWN. js/app/plugins-tab.js is at its own-lines budget (the top-level IIFE
// may not grow past 200 own-lines), so the catalog markup cannot live in it. This script holds the
// WHOLE section — heading, warn rows, the per-audience groups and the per-entry actions — and
// js/app/plugins-tab.js calls it once per render.
//
// It is a plain classic script, loaded by index.html after js/app/plugins-tab-model.js and before
// js/app/plugins-tab.js: it publishes exactly one frozen global, `window.PluginsTabCatalog`, whose
// `section(options)` returns a detached node for the caller to append (null when the model script is
// missing — the caller reports that itself). Top-level statements are one IIFE.
//
// It holds no state and fetches nothing. What the section shows is decided by the PURE model
// (js/app/plugins-tab-model.js: catalogGroups / catalogAction / catalogWarnings / catalogHomepage /
// catalogInstallBody, read at CALL time) and what a click does is the caller's (`options.onInstall`
// / `options.onPreview`) — the trusted one-click install and the preview flow that collects the
// acknowledgement both live in js/app/plugins-tab.js, next to the mutations they belong to.
//
// Every node is built with document.createElement + textContent: a catalog is UNTRUSTED INPUT (a URL
// belongs to someone else, a file may be hand-edited), so a plugin title, description or error text
// is never markup. The one attribute that takes a catalog-supplied string is the homepage href, and
// only when the model reports it as an `https://` URL.

(function () {
  'use strict';

  var EMPTY_TEXT = 'No catalogs configured.';
  var EMPTY_HELP = 'Catalogs are added under pluginCatalogs in the plugin config file.';

  function _model() {
    return (typeof window !== 'undefined' && window) ? window.PluginsTabModel : null;
  }

  function _el(tag, className) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    return node;
  }

  function _heading(level, className, text) {
    var node = document.createElement(level);
    node.className = className;
    node.textContent = text;
    return node;
  }

  function _button(label, className, disabled, onClick) {
    var button = _el('button', className);
    button.type = 'button';
    button.textContent = label;
    button.disabled = disabled === true;
    button.addEventListener('click', onClick);
    return button;
  }

  /** One compact line per unreadable source — never an error state for the whole tab. */
  function _warnNode(row) {
    var node = _el('div', 'plugins-catalog-warn');
    node.setAttribute('role', 'status');
    node.textContent = 'Catalog ' + (row.source || 'unknown') + ' unavailable: ' + row.message;
    return node;
  }

  /** What an entry offers — an inert pill, one-click Install, or the preview flow. */
  function _actions(entry, options) {
    var actions = _el('div', 'plugins-row-actions');
    var kind = _model().catalogAction(entry);
    if (kind === 'installed') {
      var pill = _el('span', 'plugins-pill plugins-pill-installed');
      pill.textContent = 'installed';
      actions.appendChild(pill);
      return actions;
    }
    if (kind !== 'install') {
      actions.appendChild(_button('Preview', 'setup-btn setup-btn-secondary btn-xs', options.busy, function () {
        if (typeof options.onPreview === 'function') options.onPreview(entry);
      }));
      return actions;
    }
    actions.appendChild(_button('Install', 'setup-btn setup-btn-primary btn-xs', options.busy, function () {
      if (typeof options.onInstall === 'function') options.onInstall(entry);
    }));
    var note = _el('span', 'plugins-catalog-note');
    note.textContent = 'from your ' + (_isText(entry && entry.catalog) ? entry.catalog : 'trusted') + ' catalog';
    actions.appendChild(note);
    return actions;
  }

  function _isText(value) {
    return typeof value === 'string' && value !== '';
  }

  function _entryNode(entry, options) {
    var model = _model();
    var name = _isText(entry && entry.name) ? entry.name : String((entry && entry.id) || '');
    var title = _isText(entry && entry.title) ? entry.title : name;
    var node = _el('div', 'plugins-row plugins-catalog-entry');
    node.setAttribute('data-catalog-entry', String((entry && entry.id) || name));
    var main = _el('div', 'plugins-row-main');
    var head = _el('div', 'plugins-row-title');
    var heading = _el('span', 'plugins-name');
    heading.textContent = title;
    head.appendChild(heading);
    // The package name is the entry's identity; when the catalog also gave a title it is shown beside
    // it rather than instead of it.
    if (title !== name && name) {
      var pkg = _el('span', 'plugins-version');
      pkg.textContent = name;
      head.appendChild(pkg);
    }
    main.appendChild(head);
    var description = _isText(entry && entry.description) ? entry.description : '';
    if (description) {
      var sub = _el('div', 'plugins-row-sub');
      sub.textContent = description;
      main.appendChild(sub);
    }
    var href = model.catalogHomepage(entry);
    if (href) {
      var link = document.createElement('a');
      link.className = 'plugins-catalog-homepage';
      link.href = href;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.textContent = href;
      main.appendChild(link);
    }
    node.appendChild(main);
    node.appendChild(_actions(entry, options));
    return node;
  }

  function _groupNode(group, options) {
    var box = _el('div', 'plugins-catalog-group');
    box.setAttribute('data-audience', group.audience);
    box.appendChild(_heading('h4', 'plugins-catalog-audience', group.label));
    var list = _el('div', 'plugins-list');
    group.entries.forEach(function (entry) { list.appendChild(_entryNode(entry, options)); });
    box.appendChild(list);
    return box;
  }

  /**
   * The section, as a detached node.
   *
   * `options.catalog` is the GET body's `catalog` (`{ entries, sources }`, absent when the read did
   * not ask for one), `options.busy` disables every action while a request is in flight, and
   * `options.onInstall(entry)` / `options.onPreview(entry)` are the caller's own mutations.
   */
  function section(options) {
    var opts = options || {};
    var model = _model();
    // The caller (js/app/plugins-tab.js) renders the same missing-script notice for the whole tab;
    // there is nothing truthful to show here without the model.
    if (!model) return null;
    var box = _el('div', 'plugins-catalog');
    box.appendChild(_heading('h3', 'plugins-subhead', 'Available plugins'));
    var warnings = model.catalogWarnings(opts.catalog);
    warnings.forEach(function (row) { box.appendChild(_warnNode(row)); });
    var groups = model.catalogGroups(opts.catalog);
    if (groups.length === 0 && warnings.length === 0) {
      var empty = _el('p', 'plugins-empty');
      empty.textContent = EMPTY_TEXT;
      box.appendChild(empty);
      var help = _el('p', 'plugins-empty');
      help.textContent = EMPTY_HELP;
      box.appendChild(help);
      return box;
    }
    groups.forEach(function (group) { box.appendChild(_groupNode(group, opts)); });
    return box;
  }

  if (typeof window !== 'undefined' && window) {
    window.PluginsTabCatalog = Object.freeze({ section: section });
  }
})();
