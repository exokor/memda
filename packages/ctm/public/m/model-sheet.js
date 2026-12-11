/* ===================================================================
   CtmPhoneModelSheet — the phone's Lead + Delegate model control for Claude / Codex sessions.

   PHONE = DESKTOP: this file draws, it decides nothing. Every row, group, badge, detail line,
   action (label / disabled / title), error sentence, toast and request decoration comes from
   window.CtmSessionModelPicker (public/js/session-model-picker.js), the same module the desktop
   chip runs. The phone-only parts are the DOM it is drawn into and the transport / step-up the
   host (public/m/app.js) hands to CtmSessionModelPicker.configureHost().

   Two surfaces, both fed by that module:
     header control  #detail-model-control   ONE chip [ <CLI model> · effort  ⇢ <delegate> · effort ⌄ ] [request note + ✕]
     bottom sheet    #model-picker-sheet     "Which model do you want to set?" role options Lead / Delegate,
                                             rows, detail (with the Effort row), actions
   No timers of its own beyond the search inputs' 60 ms debounce (createModelPickerSearchDebounce):
   every other redraw is driven by a tap, a server answer or a lead-model-request frame.
   =================================================================== */
(function(root) {
  'use strict';

  var TONE_CLASS = { maker: '', kind: 'accent', ok: 'accent', gateway: 'muted', warn: 'muted', caveat: 'caveat', count: 'compact', route: 'route' };

  function make(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = text;
    return node;
  }

  function clear(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  // The phone
  // sheet filters through the ONE matcher (public/js/model-search.js), loaded before this script by
  // public/m/index.html. fieldsOf(row) is the matcher's field array — the label the owner reads
  // first, then the row's own search blob or its sublabel plus every badge text.
  function modelSearch() {
    if (typeof CtmModelSearch !== 'undefined' && CtmModelSearch) return CtmModelSearch;
    return (root && root.CtmModelSearch) || null;
  }

  function fieldsOf(row) {
    if (typeof row.search === 'string') return [row.label, row.search];
    var parts = [row.label, row.sublabel];
    (row.badges || []).forEach(function(b) { parts.push(b.text); });
    return parts.filter(Boolean);
  }

  // The Memda sheet (public/m/app.js, loaded AFTER this script) draws its own rows; each
  // carries ONE search blob (`search`, built by app.js's memdaModelSearchText) holding the model id,
  // the catalog id, the provider name and every route's model id/provider name. The label is first.
  function memdaPhoneModelFields(item) { return [item.label, item.search]; }

  // A row is keyed by model identity, never its array index — a catalog re-order or a
  // mid-tap re-render can then only ever commit the row the owner actually tapped. The catalog id
  // (normalizeMemdaPhoneModels' `id`, provider:modelId when the payload had none) is the unique key.
  function memdaPhoneModelKey(item) { return String((item && (item.id || item.modelId)) || ''); }

  function memdaPhoneModelByKey(models, key) {
    var wanted = String(key == null ? '' : key);
    if (!wanted) return null;
    var rows = Array.isArray(models) ? models : [];
    for (var i = 0; i < rows.length; i += 1) { if (memdaPhoneModelKey(rows[i]) === wanted) return rows[i]; }
    return null;
  }

  // The ONE filter for the Memda list — CtmModelSearch over the blob above. A blank query
  // hands the same array back, and a missing matcher degrades to "list every model", never a
  // substring (the bug this replaced: "deepseek flash" matched nothing).
  function filterMemdaModels(models, query) {
    var rows = Array.isArray(models) ? models : [];
    var q = String(query == null ? '' : query).trim().toLowerCase();
    var search = modelSearch();
    if (!q || !search) return rows;
    var groups = search.filterGroups([{ rows: rows }], q, memdaPhoneModelFields);
    return groups.length ? groups[0].rows : [];
  }

  // Both search inputs debounce at 60 ms — the desktop popover's own SEARCH_DEBOUNCE_MS
  // (public/js/model-picker.js:58). A burst of keystrokes repaints once; cancel() (used when a sheet
  // opens) drops a pending repaint so a stale query can never land on a fresh sheet.
  function createModelPickerSearchDebounce(apply) {
    var timer = null;
    var cancel = function() { if (timer !== null) { clearTimeout(timer); timer = null; } };
    return {
      schedule: function(value) {
        cancel();
        timer = setTimeout(function() { timer = null; apply(String(value == null ? '' : value).trim().toLowerCase()); }, 60);
      },
      cancel: cancel,
    };
  }

  function allRows(loaded) {
    var out = [];
    ((loaded && loaded.groups) || []).forEach(function(g) { (g.rows || []).forEach(function(r) { out.push(r); }); });
    return out;
  }

  // deps: { $, picker, findSession(id), agentOf(card), leadLabel(card), getQuery(), closeSheet(),
  //         openSheet(sessionId, tabId), docViewerOpen(), isActive(sessionId) }
  function create(deps) {
    var $ = deps.$;
    var picker = deps.picker;
    var ui = null;        // the open sheet: { sessionId, agent, title, tabs, tabId, per, busy, error }
    var control = null;   // the header control's nodes for control.sessionId

    // ---------- header control ----------
    function buildControl(host, sessionId) {
      clear(host);
      var chip = make('button', 'model-switch-chip');
      chip.type = 'button';
      chip.setAttribute('aria-haspopup', 'dialog');
      chip.dataset.modelTab = 'lead';
      var lead = make('span', 'model-chip-lead');
      chip.appendChild(lead);
      var note = picker.createRequestNote(sessionId);
      host.appendChild(chip);
      host.appendChild(note);
      control = { host: host, sessionId: sessionId, chip: chip, lead: lead, tag: null, note: note };
    }

    // The header tag is created/removed (never a permanently hidden node) so a control
    // for a session with no gateway route stays exactly the two spans it always had.
    function renderRouteTag(show) {
      if (!control) return;
      if (control.tag && !show) { if (control.tag.parentNode) control.tag.parentNode.removeChild(control.tag); control.tag = null; }
      else if (!control.tag && show) {
        control.tag = make('span', 'model-sheet-tag gateway', 'via gateway');
        control.chip.appendChild(control.tag);
      }
    }

    function renderControl(card) {
      var host = $('detail-model-control');
      if (!host) return;
      // The display seam: DISPLAY eligibility is deliberately wider than ACTION eligibility. A cached
      // (restored, not-live) card still renders its read-only model label — that label is the phone's
      // last-known health evidence — but the chip is disabled then, and opening the picker stays the
      // host's own live-eligibility decision (deps.openSheet, unchanged), so a cached card can never
      // read options, Apply or mutate anything.
      var displayAgent = card ? (deps.displayAgentOf || deps.agentOf)(card) : '';
      var model = displayAgent && !deps.docViewerOpen() ? picker.chipModel(card.id) : null;
      if (!model) { host.hidden = true; return; }
      if (!control || control.host !== host || control.sessionId !== card.id) buildControl(host, card.id);
      host.hidden = false;
      var canOpen = typeof deps.agentOf === 'function' ? !!deps.agentOf(card) : !!displayAgent;
      if (control.chip.disabled !== !canOpen) control.chip.disabled = !canOpen;
      control.chip.setAttribute('aria-disabled', canOpen ? 'false' : 'true');
      var pending = model.lead.state === 'awaiting_turn' || model.lead.state === 'selected-awaiting-turn';
      // The header label is the shared presenter's own output. The raw `deps.leadLabel(card)`
      // fallback survives for a legacy payload, but a typed authority whose owner is unknown (or
      // foreign) can never be replaced by the card's stale raw model.
      var leadLabel = model.lead.label
        || (model.lead.authorityTyped === true ? 'Model unavailable' : deps.leadLabel(card));
      var label = pending
        ? leadLabel + ' · verifying'
        : leadLabel + (model.lead.state === 'last-observed' ? ' · last observed' : '');
      if (control.lead.textContent !== label) control.lead.textContent = label;
      // Phone parity: the same 'via gateway' tag the desktop chip paints when the card
      // carries a stored gateway route (card.lead_route || card.meta.lead_route). Appended
      // (created or removed) so the control is byte-identical to today without a route.
      var route = card.lead_route || (card.meta && card.meta.lead_route) || null;
      renderRouteTag(route && !pending);
      picker.paintRequestNote(control.note, model.request);
      control.chip.title = model.lead.title || model.delegate.title;
      control.chip.setAttribute('aria-label', model.delegate.ariaLabel || model.lead.title || 'Model details');
    }

    function hideControl() {
      var host = $('detail-model-control');
      if (host) host.hidden = true;
    }

    function wireControl() {
      var host = $('detail-model-control');
      if (!host) return;
      host.addEventListener('click', function(event) {
        var button = event.target.closest && event.target.closest('button[data-model-tab]');
        if (!button || !control || button.disabled) return;
        deps.openSheet(control.sessionId, button.dataset.modelTab);
      });
    }

    // ---------- sheet state ----------
    function tabById(id) {
      if (!ui) return null;
      for (var i = 0; i < ui.tabs.length; i++) if (ui.tabs[i].id === id) return ui.tabs[i];
      return null;
    }

    function perTab(tab, targetUi) {
      targetUi = targetUi || ui;
      if (!targetUi) return { loaded: null, loading: false, selectedKey: null, gen: 0 };
      if (!targetUi.per[tab.id]) targetUi.per[tab.id] = { loaded: null, loading: false, selectedKey: null, gen: 0 };
      return targetUi.per[tab.id];
    }

    function selectedRow(tab) {
      var st = perTab(tab);
      var rows = allRows(st.loaded);
      for (var i = 0; i < rows.length; i++) if (rows[i].key === st.selectedKey) return rows[i];
      return null;
    }

    function loadTab(tab, mine) {
      mine = mine || ui;
      if (!mine || ui !== mine || tabById(mine.tabId) !== tab) return;
      var st = perTab(tab, mine);
      var gen = ++st.gen;
      st.loading = true;
      st.loaded = null;
      var promise;
      // The ctl lets a tab re-render itself when a background answer (the shared
      // catalog walk) lands, mirroring the desktop popover's load().
      try { promise = Promise.resolve(tab.loadRows(ctlFor(tab, mine))); } catch (err) { promise = Promise.reject(err); }
      promise.then(function(result) {
        if (ui !== mine || gen !== st.gen) return;
        st.loading = false;
        st.loaded = result || { groups: [] };
        var rows = allRows(st.loaded);
        var keep = rows.some(function(r) { return r.key === st.selectedKey; });
        if (!keep) {
          st.selectedKey = null;
          for (var i = 0; i < rows.length && st.selectedKey === null; i++) if (rows[i].current && !rows[i].disabled) st.selectedKey = rows[i].key;
        }
        render();
      }, function(err) {
        if (ui !== mine || gen !== st.gen) return;
        st.loading = false;
        st.loaded = { groups: [], error: { title: 'Could not load', detail: err && err.message ? String(err.message) : '' } };
        render();
      });
      render();
    }

    function open(sessionId, tabId) {
      if (ui) reset();
      var card = deps.findSession(sessionId);
      var agent = card ? deps.agentOf(card) : '';
      if (!agent) return false;
      var built = picker.buildTabs(sessionId, agent);
      ui = { sessionId: sessionId, agent: agent, title: built.title, heading: built.heading, tabs: built.tabs, built: built,
        tabId: tabId === 'delegate' ? 'delegate' : 'lead', per: {}, busy: false, error: '' };
      loadTab(tabById(ui.tabId));
      return true;
    }

    function reset() {
      var previous = ui;
      ui = null;
      if (previous && typeof picker.disposeTabs === 'function') picker.disposeTabs(previous.built, 'closed');
    }

    function switchTab(id) {
      var tab = tabById(id);
      if (!tab || !ui || ui.busy || id === ui.tabId) return;
      ui.tabId = id;
      ui.error = '';
      var st = perTab(tab);
      if (!st.loaded && !st.loading) loadTab(tab);
      else render();
    }

    function refreshTab(tab, mine) {
      mine = mine || ui;
      if (!mine || ui !== mine || tabById(mine.tabId) !== tab) return;
      var go = function() {
        if (ui !== mine || mine.tabId !== tab.id || tabById(mine.tabId) !== tab) return;
        loadTab(tab, mine);
      };
      var result;
      try { result = Promise.resolve(typeof tab.refresh === 'function' ? tab.refresh() : null); } catch (err) { result = Promise.resolve(); }
      result.then(go, go);
    }

    function runAction(actionId, mine, tab) {
      mine = mine || ui;
      tab = tab || (mine && tabById(mine.tabId));
      if (!mine || ui !== mine || !tab || tabById(mine.tabId) !== tab || mine.busy) return;
      var action = (tab.actions || []).filter(function(a) { return a.id === actionId; })[0];
      if (!action || (typeof action.disabled === 'function' ? action.disabled(selectedRow(tab)) : action.disabled)) return;
      ui.busy = true;
      ui.error = '';
      render();
      var promise;
      try { promise = Promise.resolve(tab.onApply(selectedRow(tab), actionId)); } catch (err) { promise = Promise.reject(err); }
      promise.then(function(result) {
        if (ui !== mine) return;
        mine.busy = false;
        if (result && result.ok) { deps.closeSheet(); return; }
        mine.error = (result && result.message) || 'Could not apply this change.';
        render();
      }, function(err) {
        if (ui !== mine) return;
        mine.busy = false;
        mine.error = (err && err.message) || 'Could not apply this change.';
        render();
      });
    }

    // ---------- sheet drawing ----------
    var ORIGINAL = null;

    // Memda mode keeps the sheet exactly as it was: the session-only parts stay hidden.
    function chrome(sessionMode) {
      var section = $('model-picker-sheet') && $('model-picker-sheet').querySelector('.model-picker-sheet');
      if (section) section.classList.toggle('is-session', !!sessionMode);
      ['model-picker-tabs', 'model-picker-detail', 'model-picker-error', 'model-picker-actions'].forEach(function(id) {
        var node = $(id);
        if (node && !sessionMode) node.hidden = true;
      });
      var rolesHeading = section && section.querySelector ? section.querySelector('.model-sheet-roles-heading') : null;
      if (rolesHeading && !sessionMode) rolesHeading.hidden = true;
      var title = $('model-picker-title');
      var current = $('model-picker-current');
      var search = $('model-picker-search');
      var list = $('model-picker-list');
      var count = $('model-picker-count');
      if (!ORIGINAL) {
        ORIGINAL = {
          title: title ? title.textContent : '',
          placeholder: search ? search.getAttribute('placeholder') : '',
          searchLabel: search ? search.getAttribute('aria-label') : '',
          listLabel: list ? list.getAttribute('aria-label') : '',
        };
      }
      // render() hides search/list/count for a read-only tab (a Gemini session). This is the
      // ONE chrome toggle both surfaces pass through, so clearing them here is what stops a read-only
      // tab's hidden flags leaking onto the next sheet — the Memda picker shares the same
      // #model-picker-search/#model-picker-list/#model-picker-count DOM and would open list-less.
      // In session mode render() re-applies !!tab.readOnly immediately after, so this is a no-op there.
      if (search) search.hidden = false;
      if (list) list.hidden = false;
      if (count) count.hidden = false;
      if (sessionMode) {
        if (current) current.hidden = true;
        return;
      }
      if (current) current.hidden = false;
      if (title) title.textContent = ORIGINAL.title;
      if (search) { search.setAttribute('placeholder', ORIGINAL.placeholder || ''); search.setAttribute('aria-label', ORIGINAL.searchLabel || ''); }
      if (list) list.setAttribute('aria-label', ORIGINAL.listLabel || '');
    }

    // PHONE = DESKTOP: an actionable badge (badge.action) is a real button that selects
    // its row first (exactly like a row tap) and then calls tab.onBadgeAction(row, action,
    // ctl), mirroring the desktop popover's badgeNode.
    function badgeNode(badge, row, tab, mine) {
      // PHONE = DESKTOP: a badge with a suffix is two boxes — only the label ellipsizes,
      // the suffix (the route count) is flex:0 0 auto and always survives the cap.
      var hasSuffix = typeof badge.suffix === 'string' && badge.suffix;
      var cls = 'model-sheet-tag' + (TONE_CLASS[badge.tone] ? ' ' + TONE_CLASS[badge.tone] : '') + (hasSuffix ? ' has-suffix' : '');
      var actionable = badge && typeof badge.action === 'string' && badge.action;
      var tag = actionable
        ? make('button', cls, hasSuffix ? undefined : badge.text)
        : make('span', cls, hasSuffix ? undefined : badge.text);
      if (hasSuffix) {
        tag.appendChild(make('span', 'model-sheet-tag-label', badge.text));
        tag.appendChild(make('span', 'model-sheet-tag-suffix', badge.suffix));
      }
      if (typeof badge.ariaLabel === 'string' && badge.ariaLabel) tag.setAttribute('aria-label', badge.ariaLabel);
      if (actionable) {
        tag.type = 'button';
        tag.setAttribute('data-badge-action', badge.action);
        tag.addEventListener('click', function(e) {
          if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
          if (!mine || ui !== mine || mine.busy || tabById(mine.tabId) !== tab || row.disabled) return;
          perTab(tab, mine).selectedKey = row.key;
          if (typeof tab.onSelect === 'function') tab.onSelect(row);
          render();
          if (typeof tab.onBadgeAction === 'function') tab.onBadgeAction(row, badge.action, ctlFor(tab, mine));
        });
      }
      if (badge.title) tag.title = badge.title;
      return tag;
    }

    // The ctl the tab's detail(), banner(), onBadgeAction and loadRows receive: the same
    // shape the desktop popover passes (rerender / redetail / reload / selectKey). Every
    // verb is bound to the sheet instance (`mine`) and tab it was created for, so a ctl
    // that outlives its sheet or tab is inert.
    function ctlFor(tab, mine) {
      mine = mine || ui;
      var owned = function() { return !!mine && ui === mine && tabById(mine.tabId) === tab; };
      var rerenderOwned = function() { if (owned()) render(); };
      return {
        rerender: rerenderOwned,
        redetail: rerenderOwned,
        // Re-run this tab's load: the shared catalog walk resolving under the
        // open sheet re-renders the Lead tab, the same reload() the desktop ctl exposes.
        reload: function() { if (owned()) loadTab(tab, mine); },
        // Select the row with this key, redraw, and scroll its element into view.
        selectKey: function(key) {
          if (!owned()) return;
          var st = perTab(tab, mine);
          st.selectedKey = key;
          render();
          var el = document.querySelector('[data-session-row="' + escapeAttrValue(key) + '"]');
          if (el && typeof el.scrollIntoView === 'function') el.scrollIntoView({ block: 'nearest' });
        },
      };
    }

    function escapeAttrValue(v) {
      var s = String(v == null ? '' : v);
      if (typeof CSS !== 'undefined' && CSS.escape) return CSS.escape(s);
      return s.replace(/["\\\]]/g, '\\$&');
    }

    function rowNode(row, selected, tab, mine) {
      var el = make('button', 'model-picker-option model-sheet-row');
      el.type = 'button';
      el.setAttribute('role', 'option');
      el.setAttribute('aria-selected', selected ? 'true' : 'false');
      if (row.ariaCurrent === true) el.setAttribute('aria-current', 'true');
      el.dataset.sessionRow = row.key;
      var main = make('span', 'model-picker-option-main');
      main.appendChild(make('span', 'model-picker-option-title', row.label));
      if (row.sublabel) main.appendChild(make('span', 'model-picker-option-meta', row.sublabel));
      var tags = make('span', 'model-sheet-tags');
      (row.badges || []).forEach(function(b) { tags.appendChild(badgeNode(b, row, tab, mine)); });
      if (tags.firstChild) main.appendChild(tags);
      el.appendChild(main);
      var check = make('span', 'model-picker-option-check', selected ? '✓' : '');
      check.setAttribute('aria-hidden', 'true');
      el.appendChild(check);
      el.addEventListener('click', function() {
        if (!mine || ui !== mine || mine.busy || tabById(mine.tabId) !== tab || row.disabled) return;
        perTab(tab, mine).selectedKey = row.key;
        if (typeof tab.onSelect === 'function') tab.onSelect(row);
        render();
      });
      return el;
    }

    function roleValue(tab) {
      var v = typeof tab.value === 'function' ? tab.value() : tab.value;
      return v == null ? '' : String(v);
    }

    function renderTabs(tabsEl) {
      clear(tabsEl);
      var mine = ui;
      // The role heading is a sibling above the tab row, created once (the page keeps its ids).
      var headingEl = tabsEl.parentNode && tabsEl.parentNode.querySelector ? tabsEl.parentNode.querySelector('.model-sheet-roles-heading') : null;
      if (ui.heading && !headingEl && tabsEl.parentNode) {
        headingEl = make('div', 'model-sheet-roles-heading');
        tabsEl.parentNode.insertBefore(headingEl, tabsEl);
      }
      if (headingEl) { headingEl.textContent = ui.heading || ''; headingEl.hidden = !ui.heading; }
      ui.tabs.forEach(function(tab) {
        var selected = tab.id === ui.tabId;
        var btn = make('button', 'model-sheet-tab' + (ui.heading ? ' model-sheet-role' : '') + (selected ? ' selected' : ''), ui.heading ? null : tab.label);
        if (ui.heading) {
          btn.appendChild(make('span', 'model-sheet-role-dot', selected ? '\u25cf' : '\u25cb')).setAttribute('aria-hidden', 'true');
          var copy = make('span', 'model-sheet-role-copy');
          copy.appendChild(make('span', 'model-sheet-role-name', tab.label));
          if (tab.sublabel) copy.appendChild(make('span', 'model-sheet-role-purpose', tab.sublabel));
          copy.appendChild(make('span', 'model-sheet-role-value', roleValue(tab)));
          btn.appendChild(copy);
        }
        btn.type = 'button';
        btn.setAttribute('role', 'tab');
        btn.setAttribute('aria-selected', selected ? 'true' : 'false');
        btn.dataset.sheetTab = tab.id;
        btn.disabled = ui.busy;
        btn.addEventListener('click', function() {
          if (ui === mine && tabById(tab.id) === tab) switchTab(tab.id);
        });
        tabsEl.appendChild(btn);
      });
    }

    function renderList(tab, listEl, query) {
      var mine = ui;
      var st = perTab(tab);
      var scroll = listEl.scrollTop;
      clear(listEl);
      var loaded = st.loaded;
      if (!loaded) {
        listEl.appendChild(make('div', 'model-picker-empty', (tab.loading && tab.loading.text) || 'Loading...'));
        return (tab.loading && tab.loading.footer) || '';
      }
      if (loaded.error) {
        var wrap = make('div', 'model-picker-empty');
        wrap.appendChild(make('div', '', loaded.error.title || 'Could not load'));
        if (loaded.error.detail) wrap.appendChild(make('div', 'model-sheet-error-detail', loaded.error.detail));
        if (typeof tab.refresh === 'function') {
          var retry = make('button', 'model-sheet-action', 'Retry');
          retry.type = 'button';
          retry.addEventListener('click', function() { if (ui === mine && !mine.busy && tabById(mine.tabId) === tab) refreshTab(tab, mine); });
          wrap.appendChild(retry);
        }
        listEl.appendChild(wrap);
        return '';
      }
      var shown = 0;
      // browseOnly groups hide while searching and searchOnly rows hide unless a query —
      // both rules exactly as before; the query itself is now CtmModelSearch's (every word must
      // match, versions fold), and a missing matcher degrades to "no filtering", never a substring.
      var groups = [];
      (loaded.groups || []).forEach(function(group) {
        if (query && group.browseOnly) return;
        var rows = (group.rows || []).filter(function(row) { return query || !row.searchOnly; });
        if (rows.length) groups.push(Object.assign({}, group, { rows: rows }));
      });
      var search = modelSearch();
      if (query && search) groups = search.filterGroups(groups, query, fieldsOf);
      groups.forEach(function(group) {
        var groupEl = make('div', 'model-sheet-group');
        groupEl.setAttribute('role', 'group');
        groupEl.setAttribute('aria-label', group.label);
        groupEl.appendChild(make('div', 'model-sheet-group-title', group.label));
        (group.rows || []).forEach(function(row) {
          groupEl.appendChild(rowNode(row, row.key === st.selectedKey, tab, mine));
          shown += 1;
        });
        listEl.appendChild(groupEl);
      });
      if (!shown) listEl.appendChild(make('div', 'model-picker-empty', query ? (loaded.noMatchMessage || 'No matches') : (loaded.emptyMessage || 'Nothing to show')));
      listEl.scrollTop = scroll;
      return loaded.footer || '';
    }

    function renderActions(tab, actionsEl) {
      var mine = ui;
      clear(actionsEl);
      if (typeof tab.refresh === 'function') {
        var refresh = make('button', 'model-sheet-action', 'Refresh');
        refresh.type = 'button';
        refresh.disabled = ui.busy;
        refresh.addEventListener('click', function() { if (ui === mine && !mine.busy && tabById(mine.tabId) === tab) refreshTab(tab, mine); });
        actionsEl.appendChild(refresh);
      }
      (tab.actions || []).forEach(function(action) {
        var btn = make('button', 'model-sheet-action' + (action.primary ? ' primary' : ''), action.label);
        btn.type = 'button';
        btn.dataset.actionId = action.id;
        var title = typeof action.title === 'function' ? String(action.title(selectedRow(tab)) || '') : (action.title || '');
        if (title) btn.title = title;
        var off = typeof action.disabled === 'function' ? !!action.disabled(selectedRow(tab)) : !!action.disabled;
        btn.disabled = ui.busy || off;
        if (off) btn.setAttribute('aria-disabled', 'true');
        btn.addEventListener('click', function() { runAction(action.id, mine, tab); });
        actionsEl.appendChild(btn);
      });
    }

    // The sheet's open state is the host's (state.modelPicker.open); this redraws it for `ui`.
    function render() {
      chrome(true);
      if (!ui) return;
      var tab = tabById(ui.tabId);
      var tabsEl = $('model-picker-tabs');
      var listEl = $('model-picker-list');
      var countEl = $('model-picker-count');
      var detailEl = $('model-picker-detail');
      var errorEl = $('model-picker-error');
      var actionsEl = $('model-picker-actions');
      var searchEl = $('model-picker-search');
      if (!tab || !tabsEl || !listEl || !detailEl || !errorEl || !actionsEl) return;
      $('model-picker-title').textContent = ui.title;
      if (searchEl) {
        searchEl.setAttribute('placeholder', tab.searchPlaceholder || 'Search models');
        searchEl.setAttribute('aria-label', tab.searchPlaceholder || 'Search models');
        searchEl.hidden = !!tab.readOnly;
      }
      listEl.setAttribute('aria-label', tab.label);
      listEl.hidden = !!tab.readOnly;
      if (countEl) countEl.hidden = !!tab.readOnly;
      tabsEl.hidden = false;
      renderTabs(tabsEl);
      var footer = renderList(tab, listEl, deps.getQuery());
      // The tab's banner slot: when it returns a node, mount it as the FIRST child of
      // the list, before the groups (the desktop popover keeps its own between the
      // search input and the panes).
      if (typeof tab.banner === 'function') {
        var bannerNode = tab.banner(ctlFor(tab));
        if (bannerNode) {
          var bannerWrap = make('div', 'model-sheet-banner');
          bannerWrap.appendChild(bannerNode);
          if (listEl.firstChild) listEl.insertBefore(bannerWrap, listEl.firstChild);
          else listEl.appendChild(bannerWrap);
        }
      }
      if (countEl) countEl.textContent = footer;
      clear(detailEl);
      // Effort buttons redraw the sheet through this ctl (the desktop popover passes its own).
      var mine = ui;
      var node = perTab(tab, mine).loaded ? tab.detail(selectedRow(tab), ctlFor(tab, mine)) : null;
      if (node) detailEl.appendChild(node);
      detailEl.hidden = !node;
      errorEl.textContent = ui.error;
      errorEl.hidden = !ui.error;
      renderActions(tab, actionsEl);
      actionsEl.hidden = !!tab.readOnly || (!(tab.actions || []).length && typeof tab.refresh !== 'function');
      $('model-picker-sheet').setAttribute('aria-busy', ui.busy ? 'true' : 'false');
    }

    // A frame / answer changed what the header or the open sheet shows for `sessionId`.
    function refresh(sessionId) {
      var card = deps.findSession(sessionId);
      if (card && deps.isActive(sessionId)) renderControl(card);
      if (ui && ui.sessionId === sessionId) render();
    }

    return {
      renderControl: renderControl,
      hideControl: hideControl,
      wireControl: wireControl,
      open: open,
      reset: reset,
      retire: function() {
        reset();
        var host = $('detail-model-control');
        if (host) { clear(host); host.hidden = true; }
        control = null;
      },
      render: render,
      chrome: chrome,
      refresh: refresh,
      isOpenFor: function(sessionId) { return !!ui && ui.sessionId === sessionId; },
    };
  }

  // The Memda sheet's matcher plumbing, on the SAME global this module already publishes (no
  // new global). public/m/app.js loads after this script and calls these one-line; its own file is
  // frozen by the size ratchet, so the logic lives here beside the session sheet.
  var out = {
    create: create,
    filterMemdaModels: filterMemdaModels,
    memdaPhoneModelFields: memdaPhoneModelFields,
    memdaPhoneModelKey: memdaPhoneModelKey,
    memdaPhoneModelByKey: memdaPhoneModelByKey,
    createModelPickerSearchDebounce: createModelPickerSearchDebounce,
  };
  if (typeof module === 'object' && module.exports) module.exports = out;
  else root.CtmPhoneModelSheet = out;
})(typeof window !== 'undefined' ? window : this);
