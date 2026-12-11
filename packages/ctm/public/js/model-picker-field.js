/* public/js/model-picker-field.js — CtmModelPicker.field(host, spec)
 * The settings-row half of the one widget: a plain <button> showing
 * "<display> · Auto (<provider>)" that opens the SAME APG combobox popover as the session picker,
 * over the same rows (js/model-choice-rows.js) and the same search (js/model-search.js).
 *
 * Why it exists: no surface lists models in a <select>. A settings row becomes this field;
 * the popover owns its own data (loaded on open, never from a page global) and its own
 * lifetime (an open picker is never rebuilt by its host — a host re-render calls
 * field.setValue(), which repaints the button text and nothing else).
 *
 * Load order: after js/model-picker.js (it augments CtmModelPicker) and after
 * js/model-choice-rows.js. Classic script, no bundler: it installs CtmModelPicker.field in the
 * browser and exports { field } under Node (tests).
 *
 *   CtmModelPicker.field(host, {
 *     purpose: string,                    // purpose id, e.g. 'role:coding'
 *     label: string,                      // the field's accessible name, e.g. 'Coding model'
 *     value: ModelChoice | null,          // { identity_id, route: 'auto' | <registry_id>, display? }
 *                                         // display is an optional hint for the button text before
 *                                         // the first catalog walk (the row's own name wins once known)
 *     empty?: { label: string },          // e.g. { label: 'Same as Chat' } — choosing it saves null
 *     allowRoutePin?: boolean,            // default true: the detail pane offers Auto + each route
 *     onChoose: (choice, opts?) => Promise<{ ok: true } | { ok: false, needsAck?: true, message: string }>
 *   }) => { setValue(choice), setDisabled(bool), destroy() }
 *
 * onChoose resolves the surface's own save. `{ ok: false, needsAck: true, message }` is the
 * paid-route refusal (models-defaults.js's 409): the message and "Use paid route" / "Cancel" appear
 * in the detail pane, and "Use paid route" calls onChoose(choice, { acknowledgePaid: true }).
 *
 * The `choice` handed to onChoose is `{ identity_id, route }` plus, when the chosen row's
 * route resolves, its own `registry_id` / `provider_id` / `model_id` — the routing arm stores the
 * last two as separate fields rather than one `provider|model` string.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) {
    if (root.CtmModelPicker) root.CtmModelPicker.field = api.field;
    root.CtmModelPickerField = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const TAB_ID = 'model';

  function globalOf() { return typeof globalThis !== 'undefined' ? globalThis : null; }

  function resolveFromPage(name) {
    const g = globalOf();
    if (g && g[name]) return g[name];
    if (typeof window !== 'undefined' && window && window[name]) return window[name];
    return null;
  }

  function doc() {
    const g = globalOf();
    if (g && g.document && typeof g.document.createElement === 'function') return g.document;
    if (typeof document !== 'undefined' && document) return document;
    throw new Error('CtmModelPicker.field needs a document');
  }

  function make(tag, className, content) {
    const node = doc().createElement(tag);
    if (className) node.className = className;
    if (content !== undefined && content !== null) node.textContent = content;
    return node;
  }

  function normalizeValue(value) {
    if (!value || typeof value !== 'object' || !value.identity_id) return null;
    const route = value.route === undefined || value.route === null || value.route === '' ? 'auto' : String(value.route);
    // `display` is an optional hint: the catalog row names the identity, but the button must read
    // correctly before the first walk (the popover loads its own data on open, so a mount-time
    // render has only what the host hands it).
    return { identity_id: String(value.identity_id), route: route, display: value.display ? String(value.display) : '' };
  }

  function routeOf(value) { return value ? value.route : 'auto'; }

  function field(host, spec) {
    if (!host || typeof host.appendChild !== 'function') throw new Error('CtmModelPicker.field needs a host element');
    const s = spec || {};
    const purpose = String(s.purpose || '');
    const labelText = String(s.label || 'Choose a model');
    const allowRoutePin = s.allowRoutePin !== false;
    let items = null;        // the purpose walk's items, for this field's lifetime (Refresh clears it)
    let loading = null;      // the in-flight walk
    let value = normalizeValue(s.value);
    let draftRoute = routeOf(value);
    let openHandle = null;
    let pendingAck = null;   // { message, choice } — "Use paid route" / "Cancel" are offered
    let note = '';           // a save failure the detail pane keeps in view
    let detailCtl = null;
    let destroyed = false;

    const button = make('button', 'ctm-model-field');
    button.type = 'button';
    button.setAttribute('aria-haspopup', 'dialog');
    button.setAttribute('aria-label', labelText);
    const buttonLabel = make('span', 'ctm-model-field-label');
    const chevron = make('span', 'ctm-model-field-chevron', '▾');
    chevron.setAttribute('aria-hidden', 'true');
    button.appendChild(buttonLabel);
    button.appendChild(chevron);
    button.addEventListener('click', openPopover);
    host.appendChild(button);

    // ---------- the button ----------
    function itemsApi() { return resolveFromPage('CtmModelChoiceRows'); }

    function itemFor(identityId) {
      const id = String(identityId || '');
      for (let i = 0; i < (items || []).length; i++) {
        const item = items[i];
        if (item && String(item.identity_id || '') === id) return item;
      }
      return null;
    }

    function buttonText() {
      const rows = itemsApi();
      if (!value) return s.empty && s.empty.label ? String(s.empty.label) : 'Choose a model';
      const item = itemFor(value.identity_id);
      const display = (item && rows ? rows.displayNameFor(item) : '') || value.display || value.identity_id;
      // The route half of the button is the same route-chip wording the rows use — never the raw
      // provider name or registry id the catalogue carries. The chip rule lives in the row builder
      // (CtmModelChoiceRows.routeChipLabelOf, which calls the page's own routeChipLabel).
      if (value.route !== 'auto') {
        const route = item && rows ? rows.routeFor(item, value.route) : null;
        return display + ' · ' + (route && rows ? rows.routeChipLabelOf(route) : value.route) + ' (pinned)';
      }
      const chosen = item && rows ? rows.chosenRouteFor(item) : null;
      return chosen && rows
        ? display + ' · Auto (' + rows.routeChipLabelOf(chosen) + ')'
        : display + ' · Auto';
    }

    function paint() {
      buttonLabel.textContent = buttonText();
      button.title = labelText + ': ' + buttonText();
    }

    // ---------- rows ----------
    function groupsFor() {
      const rows = itemsApi();
      const built = rows ? rows.buildChoiceGroups(items || [], { purpose: purpose, value: value, empty: s.empty }) : { groups: [] };
      return {
        groups: built.groups || [],
        emptyMessage: 'No models are offered for this purpose',
        noMatchMessage: 'No matching models',
      };
    }

    function loadRows() {
      if (items) return Promise.resolve(groupsFor());
      if (loading) return loading.then(groupsFor);
      const fetchAllModelPages = resolveFromPage('fetchAllModelPages');
      if (typeof fetchAllModelPages !== 'function') {
        return Promise.resolve({ groups: [], error: { title: 'Could not load models', detail: 'The catalog loader is not on this page.' } });
      }
      // One walk per purpose, cached for this field's lifetime; the picker's Refresh clears it.
      loading = Promise.resolve(fetchAllModelPages('/api/models/coding-catalog', { params: { purpose: purpose }, restartOnInvalidToken: true }))
        .then((result) => { items = (result && result.items) || []; loading = null; paint(); return null; },
          (err) => { loading = null; throw err; });
      return loading.then(groupsFor);
    }

    // ---------- the detail pane ----------
    function redraw() { if (detailCtl && typeof detailCtl.redetail === 'function') detailCtl.redetail(); }

    function routeList(item) {
      const rows = itemsApi();
      const list = make('div', 'ctm-delegate-routes');
      list.setAttribute('role', 'radiogroup');
      list.setAttribute('aria-label', 'Route');
      const entries = rows ? rows.routeRowsFor(item) : [];
      for (let i = 0; i < entries.length; i++) {
        const entry = entries[i];
        const isAuto = entry.key === 'auto';
        if (!isAuto && !allowRoutePin) continue;
        const excluded = String(entry.state || '').indexOf('excluded:') === 0;
        const reason = excluded ? rows.reasonWords(String(entry.state).slice('excluded:'.length)) : '';
        const pinRoute = isAuto ? 'auto' : String(entry.registry_id);
        const node = make('button', 'ctm-delegate-route');
        node.type = 'button';
        node.setAttribute('role', 'radio');
        node.setAttribute('aria-checked', String(draftRoute) === pinRoute ? 'true' : 'false');
        node.disabled = excluded;
        // A route radio is named by its chip label plus the model it runs (entry.label), never
        // by the raw registry/provider id; the Auto row names the chip label of the chosen route.
        node.title = (isAuto ? (entry.chosen ? 'Auto · ' + entry.chosen : 'Auto (engine picks)') : String(entry.label)) + (reason ? ' — ' + reason : '');
        node.appendChild(make('span', null, entry.label));
        if (entry.state === 'chosen' || excluded) {
          node.appendChild(make('span', 'ctm-delegate-route-facts', ' · ' + (excluded ? reason : 'chosen')));
        }
        node.addEventListener('click', function() {
          if (node.disabled) return;
          draftRoute = pinRoute;
          redraw();
        });
        list.appendChild(node);
      }
      return list;
    }

    function noteNode(text, className) {
      const node = make('div', className || 'ctm-model-choice-note', text);
      return node;
    }

    function detail(row, ctl) {
      detailCtl = ctl || null;
      const pane = make('div', 'ctm-model-choice-detail');
      const item = row && row.data ? row.data.item : null;
      if (!row) pane.appendChild(noteNode('Pick a model to see its routes.', 'ctm-model-choice-hint'));
      else if (!item) pane.appendChild(noteNode('No model — this surface decides on its own.', 'ctm-model-choice-hint'));
      else {
        if (row.disabled && row.disabled.reason) pane.appendChild(noteNode(row.disabled.reason));
        pane.appendChild(routeList(item));
      }
      if (pendingAck) {
        const alert = noteNode(pendingAck.message);
        alert.setAttribute('role', 'alert');
        pane.appendChild(alert);
        const actions = make('div', 'ctm-model-choice-actions');
        const use = make('button', 'ctm-model-choice-action', 'Use paid route');
        use.type = 'button';
        use.addEventListener('click', function() { acknowledgePaid(); });
        const cancel = make('button', 'ctm-model-choice-action ctm-model-choice-cancel', 'Cancel');
        cancel.type = 'button';
        cancel.addEventListener('click', function() { pendingAck = null; redraw(); });
        actions.appendChild(use);
        actions.appendChild(cancel);
        pane.appendChild(actions);
      } else if (note) {
        pane.appendChild(noteNode(note));
      }
      return pane;
    }

    // ---------- choosing ----------
    // The choice carries the row's own resolved route facts as well as
    // the identity, so a surface that stores a route as provider_id + model_id (the routing arm)
    // never has to pack them into one `provider|model` string. Additive keys: a caller that
    // wants only { identity_id, route } ignores them.
    function choiceFromRow(row) {
      const item = row && row.data ? row.data.item : null;
      if (!item) return null;   // the __empty__ row: no stored choice
      const rows = itemsApi();
      const identity = (rows ? rows.identityOf(item) : String(item.identity_id || '')) || String(item.id || '');
      const route = draftRoute || 'auto';
      const choice = { identity_id: identity, route: route };
      // The row's display name — the same text the button shows. It is the picker's own hint (the
      // field's `value` shape carries it too): a surface that stores a row as a delegate preference
      // keeps the human label there (CTM's `PUT /api/models/delegate-prefs` row has a `display`
      // column), exactly as the registry row the earlier capped <select> listed supplied it.
      const display = rows ? rows.displayNameFor(item) : String(item.display_name || item.model_id || '');
      if (display) choice.display = display;
      const resolved = rows ? (route === 'auto' ? rows.chosenRouteFor(item) : rows.routeFor(item, route)) : null;
      if (resolved) {
        if (resolved.registry_id != null) choice.registry_id = String(resolved.registry_id);
        if (resolved.provider_id != null) choice.provider_id = String(resolved.provider_id);
        if (resolved.model_id != null) choice.model_id = String(resolved.model_id);
      }
      return choice;
    }

    // The save verdict the surface returned. `ok` closes the picker (the picker's own runAction does
    // that when onApply resolves ok) and repaints the button; `needsAck` keeps it open with the
    // message and the two paid-route actions in the detail pane; anything else keeps it open with
    // the message in the picker's alert line.
    function afterChoose(result, choice, acknowledge) {
      if (result && result.ok) {
        pendingAck = null;
        note = '';
        setValue(choice);
        return { ok: true };
      }
      if (result && result.needsAck) {
        pendingAck = { message: String(result.message || ''), choice: choice };
        note = '';
        redraw();
        return { ok: false, message: pendingAck.message };
      }
      pendingAck = null;
      note = acknowledge ? String((result && result.message) || 'Could not save this model.') : '';
      redraw();
      return { ok: false, message: String((result && result.message) || 'Could not save this model.') };
    }

    function apply(row) {
      if (typeof s.onChoose !== 'function') return Promise.resolve({ ok: false, message: 'This surface cannot save a model choice.' });
      const choice = choiceFromRow(row);
      return Promise.resolve()
        .then(function() { return s.onChoose(choice); })
        .then(function(result) { return afterChoose(result, choice, false); },
          function(err) { return { ok: false, message: (err && err.message) || 'Could not save this model.' }; });
    }

    function acknowledgePaid() {
      if (!pendingAck || typeof s.onChoose !== 'function') return;
      const choice = pendingAck.choice;
      const handle = openHandle;
      pendingAck = null;
      note = '';
      redraw();
      return Promise.resolve()
        .then(function() { return s.onChoose(choice, { acknowledgePaid: true }); })
        .then(function(result) { afterChoose(result, choice, true); if (result && result.ok && handle) handle.close('applied'); },
          function(err) {
            pendingAck = null;
            note = (err && err.message) || 'Could not save this model.';
            redraw();
          });
    }

    // ---------- the popover ----------
    function tab() {
      return {
        id: TAB_ID,
        label: labelText,
        searchPlaceholder: 'Search models',
        value: function() { return buttonText(); },
        loadRows: loadRows,
        detail: detail,
        refresh: function() { items = null; loading = null; pendingAck = null; note = ''; return Promise.resolve(); },
        onSelect: function(row) {
          pendingAck = null;
          note = '';
          draftRoute = routeOf(value);
          if (row && row.data && row.data.item && value && row.key === value.identity_id) draftRoute = value.route;
        },
        actions: [{ id: 'use', label: 'Use', primary: true }],
        onApply: function(row) { return apply(row); },
      };
    }

    function openPopover() {
      const picker = resolveFromPage('CtmModelPicker');
      if (destroyed || openHandle || !picker || typeof picker.open !== 'function') return;
      draftRoute = routeOf(value);
      pendingAck = null;
      note = '';
      openHandle = picker.open({
        anchor: button,
        title: labelText,
        tabs: [tab()],
        initialTab: TAB_ID,
        onClose: function() { openHandle = null; detailCtl = null; },
      });
    }

    // ---------- the handle ----------
    function setValue(next) {
      value = normalizeValue(next);
      // An open popover is never closed or rebuilt by its host — the button text (and the tab's
      // `value`) change, the query and the draft selection stay the user's.
      if (!openHandle) draftRoute = routeOf(value);
      paint();
    }

    function setDisabled(disabled) { button.disabled = !!disabled; }

    function destroy() {
      destroyed = true;
      // 'replaced' is the picker's "do not refocus the anchor" reason: the anchor is about to go.
      if (openHandle) openHandle.close('replaced');
      if (button.parentNode) button.parentNode.removeChild(button);
      items = null;
      loading = null;
      detailCtl = null;
    }

    paint();

    return { setValue: setValue, setDisabled: setDisabled, destroy: destroy };
  }

  return { field: field };
});
