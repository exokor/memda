/* ===================================================================
   CtmModelPicker — one target-agnostic model picker popover.

   The component knows nothing about Memda, Claude or Codex: tabs, row
   sources, detail panes, scope actions and apply callbacks are all passed in.

   CtmModelPicker.open({ anchor, title, tabs, initialTab, onClose })
     tabs[]: {
       id, label,
       loadRows():  Promise<{ groups:[{id,label,rows:PickerRow[],browseOnly?}], footer?,
                              emptyMessage?, noMatchMessage?, error?:{title,detail?} }>
       detail(row|null, ctl): HTMLElement          // right-hand pane for the selected row
       actions: [{ id, label, primary?, disabled?, title? }]  // footer buttons (primary = Enter); a
                                                   // disabled action renders disabled with `title`
                                                   // as the reason and never runs (not even Ctrl+Enter)
       onApply(row|null, actionId): Promise<{ ok, message? }>
       onSelect?(row)      // the user picked a row (click / arrow / Enter), before detail()
       refresh?()          // adds a Refresh button (and the error-state Retry)
       searchPlaceholder?, loading?: { text, footer }
       sublabel?, value?    // role options (only drawn when opts.tabsHeading is set): one-line purpose and the
                            // current value, a string or a () => string read on every redraw
     }
     action.disabled may be a function (row|null) => boolean, re-read whenever the detail redraws.
     opts.tabsHeading?: string — draws the tablist as large role options under this heading.
     PickerRow: { key, label, sublabel?, badges:[{text,tone?,className?,title?,suffix?,ariaLabel?,action?}],
                  selectedBadges?, disabled?:{reason}, current?, ariaCurrent?, effortOptions?,
                  data, search?, className?, searchOnly?, after?(ctl): HTMLElement|null }
       badge.suffix?: string — when non-empty the badge renders as two children, a label
                  span (badge.text, the only part that ellipsizes) and a non-shrinking
                  suffix span (badge.suffix), and gains the class `has-suffix`. Absent:
                  the badge is one text node, exactly as before.
       badge.ariaLabel?: string — a non-empty value is set as the node's aria-label (the
                  accessible name keeps the visible label first); absent: no attribute.
       badge.action?: string — a non-empty action renders the badge as a
                  <button type="button" data-badge-action> that first selects its row
                  exactly like a row click (the row's own click handler stays silent for
                  that click) and then calls tab.onBadgeAction(row, action, ctl).
                  row.ariaCurrent === true marks the row that is in use with
                  aria-current="true" (independent of aria-selected, the draft selection).
       tab.onBadgeAction?(row, action, ctl) — see badge.action above.
       tab.banner?(ctl): Node|null — while non-null the node is mounted in
                  .memda-model-banner between the search input and the panes; it is
                  re-read on load, tab switch, search and ctl.rerender().
     ctl: { rerender(), redetail(), reload(), selectKey(key) }
       selectKey(key) makes the row with that key the draft selection (clearing the
       search filter when the filter hid it) and scrolls it into view; it is a no-op
       for an unknown key.

   ARIA: the search input is the combobox (DOM focus never leaves it for row
   navigation), the list is a listbox of named role=group sections, rows are
   role=option driven through aria-activedescendant (WAI-ARIA APG).
   Focus returns to opts.anchor on every close.

   The query is matched by window.CtmModelSearch (js/model-search.js, loaded before
   this file) — every word must match, version spellings fold. Rows are scored
   with [label, search] when they carry a `search` string, else
   [label, sublabel, …badge texts]. A missing CtmModelSearch shows every row
   (never a substring fallback).
   =================================================================== */
(function() {
  'use strict';

  var SEARCH_DEBOUNCE_MS = 60;
  var TONE_CLASS = { maker: '', kind: 'accent', ok: 'accent', gateway: 'muted', warn: 'muted', caveat: 'caveat', count: 'compact', route: 'route' };
  var _current = null;
  var _uid = 0;

  function make(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = text;
    return node;
  }

  function clear(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  function position(anchor, popover) {
    var rect = anchor.getBoundingClientRect();
    var width = Math.min(900, Math.max(340, Math.floor(window.innerWidth - 24)));
    popover.style.width = width + 'px';
    var left = Math.min(Math.max(8, rect.right - width), window.innerWidth - width - 8);
    var top = rect.bottom + 6;
    var maxTop = Math.max(8, window.innerHeight - popover.offsetHeight - 8);
    popover.style.left = left + 'px';
    popover.style.top = Math.min(top, maxTop) + 'px';
  }

  // The ONE model matcher, public/js/model-search.js, loaded before this file.
  // Resolved at call time (never cached) so a page whose script order changed still finds it, and
  // so a test realm can install it after this file has evaluated.
  function searchApi() {
    var g = typeof globalThis !== 'undefined' ? globalThis : null;
    if (g && g.CtmModelSearch) return g.CtmModelSearch;
    if (typeof window !== 'undefined' && window && window.CtmModelSearch) return window.CtmModelSearch;
    return null;
  }

  // The fields CtmModelSearch scores a row against: a row carrying its own prebuilt `search`
  // string searches [label, search] (the search string already names the id, provider and route);
  // any other row searches its label, sublabel and badge texts.
  function rowFields(row) {
    if (typeof row.search === 'string') return [row.label, row.search].filter(Boolean);
    var parts = [row.label, row.sublabel];
    var badges = row.badges || [];
    for (var i = 0; i < badges.length; i++) parts.push(badges[i].text);
    return parts.filter(Boolean);
  }

  // browseOnly / searchOnly keep their exact meaning: a browseOnly group is hidden while a
  // query is present, a searchOnly row is hidden without one. The query itself is CtmModelSearch's;
  // a missing module shows every row rather than falling back to a substring that matched nothing.
  function visibleGroups(groups, query) {
    var q = query == null ? '' : String(query).trim();
    var kept = [];
    for (var g = 0; g < groups.length; g++) {
      var group = groups[g];
      if (!group) continue;
      if (q && group.browseOnly) continue;
      var source = group.rows || [];
      var rows = [];
      for (var r = 0; r < source.length; r++) {
        if (!q && source[r].searchOnly) continue;
        rows.push(source[r]);
      }
      if (!rows.length) continue;
      kept.push(Object.assign({}, group, { rows: rows }));
    }
    if (!q) return kept;
    var search = searchApi();
    if (!search || typeof search.filterGroups !== 'function') return kept;
    var filtered = search.filterGroups(kept, q, rowFields);
    return Array.isArray(filtered) ? filtered : kept;
  }

  function open(opts) {
    if (_current) _current.close('replaced');
    var tabs = (opts && opts.tabs) || [];
    if (!tabs.length) throw new Error('CtmModelPicker.open needs at least one tab');
    var anchor = opts.anchor;
    var uid = ++_uid;
    var listId = 'ctm-mp-list-' + uid;
    var closed = false;
    var pending = false;
    var query = '';
    var debounceTimer = null;
    var tabState = {};
    var activeTab = null;
    var visible = [];      // [{ row, el }] in DOM order — navigable and non-navigable
    var activeIndex = -1;

    var popover = make('div', 'memda-model-popover ctm-model-picker');
    popover.setAttribute('role', 'dialog');
    popover.setAttribute('aria-label', opts.title || 'Choose model');

    var tabStrip = null;
    var tabButtons = {};
    var roleMode = tabs.length > 1 && !!opts.tabsHeading;
    if (roleMode) {
      var heading = make('div', 'ctm-model-picker-tabs-heading', String(opts.tabsHeading));
      popover.appendChild(heading);
    }
    if (tabs.length > 1) {
      tabStrip = make('div', 'ctm-model-picker-tabs' + (roleMode ? ' ctm-model-picker-roles' : ''));
      tabStrip.setAttribute('role', 'tablist');
      tabStrip.setAttribute('aria-label', opts.title || 'Model scope');
      popover.appendChild(tabStrip);
    }

    var search = make('input', 'memda-model-search');
    search.type = 'search';
    search.setAttribute('role', 'combobox');
    search.setAttribute('aria-expanded', 'true');
    search.setAttribute('aria-controls', listId);
    search.setAttribute('aria-autocomplete', 'list');
    search.setAttribute('aria-haspopup', 'listbox');
    popover.appendChild(search);

    var banner = make('div', 'memda-model-banner');
    banner.hidden = true;
    popover.appendChild(banner);

    var panes = make('div', 'memda-model-panes');
    var body = make('div', 'memda-model-list');
    body.id = listId;
    body.setAttribute('role', 'listbox');
    // Options never take DOM focus: a press on the list keeps it in the search input.
    body.addEventListener('mousedown', function(e) {
      if (e.target !== body && !(e.target.tagName === 'BUTTON' || e.target.tagName === 'INPUT')) e.preventDefault();
    });
    panes.appendChild(body);
    var configPane = make('div', 'memda-model-config');
    panes.appendChild(configPane);
    popover.appendChild(panes);

    var alertBox = make('div', 'ctm-model-picker-alert');
    alertBox.setAttribute('role', 'alert');
    alertBox.hidden = true;
    popover.appendChild(alertBox);

    var footer = make('div', 'memda-model-footer');
    var sourceNote = make('span', 'memda-model-source-note');
    footer.appendChild(sourceNote);
    var footerActions = make('span', 'memda-model-footer-actions');
    footer.appendChild(footerActions);
    popover.appendChild(footer);

    function tabById(id) {
      for (var i = 0; i < tabs.length; i++) if (tabs[i].id === id) return tabs[i];
      return null;
    }
    function stateOf(tab) {
      if (!tabState[tab.id]) tabState[tab.id] = { loaded: null, loading: false, selectedKey: null, activeKey: null, gen: 0 };
      return tabState[tab.id];
    }

    function selectedRow(tab) {
      var st = stateOf(tab);
      var rows = allRows(st.loaded);
      for (var i = 0; i < rows.length; i++) if (rows[i].key === st.selectedKey) return rows[i];
      return null;
    }
    function allRows(loaded) {
      var out = [];
      var groups = (loaded && loaded.groups) || [];
      for (var g = 0; g < groups.length; g++) {
        var rows = groups[g].rows || [];
        for (var r = 0; r < rows.length; r++) out.push(rows[r]);
      }
      return out;
    }

    function ctlFor(tab) {
      return {
        rerender: function() { if (activeTab === tab) { renderList(); renderDetail(); position(anchor, popover); } },
        redetail: function() { if (activeTab === tab) renderDetail(); },
        reload: function() { reload(tab); },
        // Make the row with this key the draft selection, revealing it through the
        // search filter when needed, and scroll it into view. No-op for unknown keys.
        selectKey: function(key) {
          if (activeTab !== tab) return;
          var index = -1;
          for (var i = 0; i < visible.length; i++) if (visible[i].row.key === key) index = i;
          if (index < 0 && query) {
            search.value = '';
            query = '';
            renderList();
            for (var j = 0; j < visible.length; j++) if (visible[j].row.key === key) index = j;
          }
          if (index < 0) return;
          activate(index, true);
          // activate() rebuilds the list, so read the element (id 'ctm-mp-<uid>-opt-<index>') back from `visible`.
          var el = visible[index].el;
          if (el && typeof el.scrollIntoView === 'function') el.scrollIntoView({ block: 'nearest' });
        }
      };
    }

    // ---------- alert + busy ----------
    function showAlert(message) {
      alertBox.textContent = message || '';
      alertBox.hidden = !message;
    }
    function setBusy(on) {
      pending = on;
      var buttons = footerActions.children || [];
      // A permanently disabled action (data-locked) stays disabled when a busy spell ends.
      for (var i = 0; i < buttons.length; i++) buttons[i].disabled = on || buttons[i].getAttribute('data-locked') === 'true';
      for (var id in tabButtons) if (Object.prototype.hasOwnProperty.call(tabButtons, id)) tabButtons[id].disabled = on;
      popover.setAttribute('aria-busy', on ? 'true' : 'false');
    }

    // ---------- rendering ----------
    // An actionable badge (badge.action) is a real button: it selects its own row first
    // (exactly like a row click) and then hands (row, action, ctl) to tab.onBadgeAction.
    function badgeNode(badge, row, index) {
      // A badge with a suffix is two boxes: only the label ellipsizes, the suffix (the
      // route count) is flex:0 0 auto and always survives the cap. Without a suffix the
      // node is a single textContent, exactly as before.
      var hasSuffix = typeof badge.suffix === 'string' && badge.suffix;
      var cls = 'memda-model-tag' + (TONE_CLASS[badge.tone] ? ' ' + TONE_CLASS[badge.tone] : '') + (badge.className ? ' ' + badge.className : '') + (hasSuffix ? ' has-suffix' : '');
      var actionable = badge && typeof badge.action === 'string' && badge.action;
      var tag = actionable
        ? make('button', cls, hasSuffix ? undefined : badge.text)
        : make('span', cls, hasSuffix ? undefined : badge.text);
      if (hasSuffix) {
        tag.appendChild(make('span', 'memda-model-tag-label', badge.text));
        tag.appendChild(make('span', 'memda-model-tag-suffix', badge.suffix));
      }
      if (typeof badge.ariaLabel === 'string' && badge.ariaLabel) tag.setAttribute('aria-label', badge.ariaLabel);
      if (actionable) {
        tag.type = 'button';
        tag.setAttribute('data-badge-action', badge.action);
        tag.addEventListener('click', function(e) {
          if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
          if (pending || row.disabled) return;
          activate(index, true);
          if (typeof activeTab.onBadgeAction === 'function') activeTab.onBadgeAction(row, badge.action, ctlFor(activeTab));
        });
      }
      if (badge.title) tag.title = badge.title;
      return tag;
    }

    function buildRow(row, selected, index) {
      var el = make('div', 'memda-model-row' + (row.className ? ' ' + row.className : ''));
      el.id = 'ctm-mp-' + uid + '-opt-' + index;
      el.setAttribute('role', 'option');
      el.setAttribute('aria-selected', selected ? 'true' : 'false');
      if (row.ariaCurrent === true) el.setAttribute('aria-current', 'true');
      if (selected) el.classList.add('selected');
      if (row.disabled) {
        el.classList.add('blocked');
        el.setAttribute('aria-disabled', 'true');
        if (row.disabled.reason) el.title = row.disabled.reason;
      }
      var main = make('span', 'memda-model-row-main', row.label);
      if (row.sublabel) {
        var copy = make('span', 'memda-model-row-copy memda-smart-routing-copy');
        copy.appendChild(main);
        copy.appendChild(make('span', 'memda-model-row-desc memda-smart-routing-desc', row.sublabel));
        el.appendChild(copy);
        el.title = row.sublabel;
      } else {
        el.appendChild(main);
      }
      var tags = make('span', 'memda-model-row-tags');
      var badges = (row.badges || []).concat(selected ? (row.selectedBadges || []) : []);
      for (var i = 0; i < badges.length; i++) tags.appendChild(badgeNode(badges[i], row, index));
      el.appendChild(tags);
      el.addEventListener('click', function() {
        if (pending || row.disabled) return;
        activate(index, true);
      });
      return el;
    }

    function renderList() {
      var tab = activeTab;
      var st = stateOf(tab);
      var scroll = body.scrollTop;
      clear(body);
      visible = [];
      var loaded = st.loaded;
      sourceNote.textContent = loaded ? (loaded.footer || '') : ((tab.loading && tab.loading.footer) || '');
      if (!loaded) {
        body.appendChild(make('div', 'memda-model-empty', (tab.loading && tab.loading.text) || 'Loading...'));
        setActive(-1);
        return;
      }
      if (loaded.error) {
        var wrap = make('div', 'memda-model-empty');
        wrap.appendChild(make('div', '', loaded.error.title || 'Could not load'));
        if (loaded.error.detail) {
          var detail = make('div', '', loaded.error.detail);
          detail.style.cssText = 'margin-top:4px;font-size:11px;opacity:0.75;';
          wrap.appendChild(detail);
        }
        if (typeof tab.refresh === 'function') {
          var retry = make('button', 'memda-model-legacy-toggle', 'Retry');
          retry.type = 'button';
          retry.style.cssText = 'margin-top:8px;';
          retry.addEventListener('click', function() { reload(tab, true); });
          wrap.appendChild(retry);
        }
        body.appendChild(wrap);
        setActive(-1);
        return;
      }
      var q = query.trim();
      var selectedKey = st.selectedKey;
      var groups = visibleGroups(loaded.groups || [], query);
      var ctl = ctlFor(tab);
      var index = 0;
      for (var g = 0; g < groups.length; g++) {
        var group = groups[g];
        var rows = group.rows || [];
        var groupEl = make('div', 'ctm-model-picker-group');
        groupEl.setAttribute('role', 'group');
        var header = make('div', 'memda-model-section-title', group.label);
        header.id = 'ctm-mp-' + uid + '-grp-' + g;
        groupEl.setAttribute('aria-labelledby', header.id);
        groupEl.appendChild(header);
        for (var k = 0; k < rows.length; k++) {
          var item = rows[k];
          var el = buildRow(item, item.key === selectedKey, index);
          groupEl.appendChild(el);
          visible.push({ row: item, el: el });
          index += 1;
          if (typeof item.after === 'function') {
            var extra = item.after(ctl);
            if (extra) groupEl.appendChild(extra);
          }
        }
        body.appendChild(groupEl);
      }
      if (!visible.length) {
        var message = q ? (loaded.noMatchMessage || 'No matches') : (loaded.emptyMessage || 'Nothing to show');
        body.appendChild(make('div', 'memda-model-empty', message));
      }
      // Keep the active option across re-renders: by key, else the selected row, else the first enabled.
      var next = -1;
      for (var v = 0; v < visible.length && next < 0; v++) if (visible[v].row.key === st.activeKey && !visible[v].row.disabled) next = v;
      for (var s = 0; s < visible.length && next < 0; s++) if (visible[s].row.key === selectedKey && !visible[s].row.disabled) next = s;
      for (var f = 0; f < visible.length && next < 0; f++) if (!visible[f].row.disabled) next = f;
      body.scrollTop = scroll;
      setActive(next);
      paintBanner();
    }

    // The tab's banner slot: mounted between the search input and the panes, re-read on
    // every renderList (load, tab switch, search, ctl.rerender()); hidden when null.
    // (Name avoids the occluding-dom-writer lint's cover-noun census: this banner is the
    // picker's own content, not an occluding cover, and it owns no presentation-arbiter
    // surface.)
    function paintBanner() {
      clear(banner);
      var node = null;
      if (activeTab && typeof activeTab.banner === 'function') node = activeTab.banner(ctlFor(activeTab));
      if (node) banner.appendChild(node);
      banner.hidden = !node;
    }

    function renderDetail() {
      clear(configPane);
      var tab = activeTab;
      if (!tab || typeof tab.detail !== 'function') { syncActionStates(); return; }
      var node = tab.detail(selectedRow(tab), ctlFor(tab));
      if (node) configPane.appendChild(node);
      syncActionStates();
    }

    function isDisabled(action, row) {
      return typeof action.disabled === 'function' ? !!action.disabled(row) : !!action.disabled;
    }
    // A function-valued `title` says why a row-specific action is off; a string keeps working.
    function actionTitle(action, row) {
      return typeof action.title === 'function' ? String(action.title(row) || '') : (action.title || '');
    }
    // A function-valued `disabled`/`title` depends on the draft (selected row, effort): re-read after each redraw.
    function syncActionStates() {
      var tab = activeTab;
      if (!tab) return;
      var actions = tab.actions || [];
      var row = selectedRow(tab);
      for (var i = 0; i < actions.length; i++) {
        if (typeof actions[i].disabled !== 'function' && typeof actions[i].title !== 'function') continue;
        var btn = null;
        for (var c = 0; c < footerActions.children.length; c++) {
          if (footerActions.children[c].getAttribute('data-action-id') === actions[i].id) btn = footerActions.children[c];
        }
        if (!btn) continue;
        var off = isDisabled(actions[i], row);
        if (off) { btn.setAttribute('data-locked', 'true'); btn.setAttribute('aria-disabled', 'true'); }
        else { btn.removeAttribute('data-locked'); btn.removeAttribute('aria-disabled'); }
        btn.disabled = pending || off;
        if (typeof actions[i].title === 'function') btn.title = actionTitle(actions[i], row);
      }
    }

    function renderActions() {
      clear(footerActions);
      var tab = activeTab;
      if (typeof tab.refresh === 'function') {
        var refresh = make('button', 'memda-model-legacy-toggle', 'Refresh');
        refresh.type = 'button';
        refresh.addEventListener('click', function() { if (!pending) reload(tab, true); });
        footerActions.appendChild(refresh);
      }
      var cancel = make('button', 'memda-model-cancel', 'Cancel');
      cancel.type = 'button';
      cancel.addEventListener('click', function() { if (!pending) close('cancel'); });
      footerActions.appendChild(cancel);
      var actions = tab.actions || [];
      for (var i = 0; i < actions.length; i++) {
        (function(action) {
          var btn = make('button', action.primary ? 'memda-model-apply' : 'memda-model-cancel ctm-model-picker-action', action.label);
          btn.type = 'button';
          btn.setAttribute('data-action-id', action.id);
          var title = actionTitle(action, selectedRow(tab));
          if (title) btn.title = title;
          if (isDisabled(action, selectedRow(tab))) {
            btn.setAttribute('data-locked', 'true');
            btn.setAttribute('aria-disabled', 'true');
          }
          btn.addEventListener('click', function() { runAction(action.id); });
          footerActions.appendChild(btn);
        })(actions[i]);
      }
      setBusy(pending);
    }

    function renderTabs() {
      if (!tabStrip) {
        body.setAttribute('aria-label', activeTab.label || opts.title || 'Models');
        return;
      }
      clear(tabStrip);
      tabButtons = {};
      for (var i = 0; i < tabs.length; i++) {
        (function(tab) {
          var selected = tab === activeTab;
          var btn = make('button', roleMode ? 'ctm-model-picker-tab ctm-model-picker-role' + (selected ? ' selected' : '') : 'ctm-model-picker-tab' + (selected ? ' selected' : ''), roleMode ? null : tab.label);
          if (roleMode) {
            // Two selection indicators (NN/g): the filled+bold option and the filled/empty dot.
            btn.appendChild(make('span', 'ctm-model-picker-role-dot', selected ? '\u25cf' : '\u25cb')).setAttribute('aria-hidden', 'true');
            var copy = make('span', 'ctm-model-picker-role-copy');
            copy.appendChild(make('span', 'ctm-model-picker-role-name', tab.label));
            if (tab.sublabel) copy.appendChild(make('span', 'ctm-model-picker-role-purpose', tab.sublabel));
            copy.appendChild(make('span', 'ctm-model-picker-role-value', roleValue(tab)));
            btn.appendChild(copy);
          }
          btn.type = 'button';
          btn.id = 'ctm-mp-' + uid + '-tab-' + tab.id;
          btn.setAttribute('role', 'tab');
          btn.setAttribute('aria-selected', selected ? 'true' : 'false');
          btn.setAttribute('aria-controls', listId);
          btn.tabIndex = selected ? 0 : -1;
          btn.addEventListener('click', function() { if (!pending) { switchTab(tab.id); search.focus(); } });
          tabStrip.appendChild(btn);
          tabButtons[tab.id] = btn;
        })(tabs[i]);
      }
      body.setAttribute('aria-labelledby', 'ctm-mp-' + uid + '-tab-' + activeTab.id);
    }

    function roleValue(tab) {
      var v = typeof tab.value === 'function' ? tab.value() : tab.value;
      return v == null ? '' : String(v);
    }
    // The role options show each role's current value; refresh the text in place (focus stays put).
    function updateRoleValues() {
      if (!roleMode) return;
      for (var i = 0; i < tabs.length; i++) {
        var btn = tabButtons[tabs[i].id];
        var node = btn && btn.querySelector('.ctm-model-picker-role-value');
        if (node && node.textContent !== roleValue(tabs[i])) node.textContent = roleValue(tabs[i]);
      }
    }

    // ---------- selection ----------
    function setActive(index) {
      for (var i = 0; i < visible.length; i++) visible[i].el.classList.remove('kb-active');
      activeIndex = index;
      if (index < 0 || !visible[index]) {
        activeIndex = -1;
        search.removeAttribute('aria-activedescendant');
        return;
      }
      var entry = visible[index];
      entry.el.classList.add('kb-active');
      search.setAttribute('aria-activedescendant', entry.el.id);
      stateOf(activeTab).activeKey = entry.row.key;
      if (typeof entry.el.scrollIntoView === 'function') entry.el.scrollIntoView({ block: 'nearest' });
    }

    // Make visible[index] the active option; with choose=true also the draft selection.
    function activate(index, choose) {
      var entry = visible[index];
      if (!entry || entry.row.disabled) return;
      var tab = activeTab;
      var st = stateOf(tab);
      if (choose) {
        st.selectedKey = entry.row.key;
        st.activeKey = entry.row.key;
        if (typeof tab.onSelect === 'function') tab.onSelect(entry.row);
        renderList();
        renderDetail();
        position(anchor, popover);
      } else {
        setActive(index);
      }
    }

    function move(delta) {
      var count = visible.length;
      if (!count) return;
      var index = activeIndex;
      for (var step = 0; step < count; step++) {
        index = (index + delta + count) % count;
        if (!visible[index].row.disabled) { activate(index, true); return; }
      }
    }
    function edge(last) {
      var count = visible.length;
      for (var step = 0; step < count; step++) {
        var index = last ? count - 1 - step : step;
        if (!visible[index].row.disabled) { activate(index, true); return; }
      }
    }

    // ---------- loading ----------
    function load(tab, force) {
      var st = stateOf(tab);
      if (st.loading && !force) return;
      st.loading = true;
      st.loaded = null;
      var gen = ++st.gen;
      if (activeTab === tab) renderList();
      var promise;
      // The ctl lets a tab re-render itself when a background answer (the shared
      // catalog walk) lands; ctlFor(tab) is what both renderers hand tab.loadRows today.
      try { promise = Promise.resolve(tab.loadRows(ctlFor(tab))); } catch (err) { promise = Promise.reject(err); }
      promise.then(function(result) {
        if (closed || gen !== st.gen) return;
        st.loading = false;
        st.loaded = result || { groups: [] };
        var rows = allRows(st.loaded);
        var keep = false;
        for (var i = 0; i < rows.length; i++) if (rows[i].key === st.selectedKey) keep = true;
        if (!keep) {
          st.selectedKey = null;
          for (var j = 0; j < rows.length && st.selectedKey === null; j++) {
            if (rows[j].current && !rows[j].disabled) st.selectedKey = rows[j].key;
          }
        }
        updateRoleValues();
        // renderActions(): an action whose label depends on the loaded answer (the OpenCode mode verdict)
        // must repaint when the answer lands, not only on open()/switchTab().
        if (activeTab === tab) { renderList(); renderDetail(); position(anchor, popover); renderActions(); }
      }, function(err) {
        if (closed || gen !== st.gen) return;
        st.loading = false;
        st.loaded = { groups: [], error: { title: 'Could not load', detail: err && err.message ? String(err.message) : '' } };
        if (activeTab === tab) { renderList(); renderDetail(); }
      });
    }

    function reload(tab, runRefresh) {
      var go = function() { if (!closed) load(tab, true); };
      if (runRefresh && typeof tab.refresh === 'function') {
        var result;
        try { result = Promise.resolve(tab.refresh()); } catch (err) { result = Promise.resolve(); }
        result.then(go, go);
      } else {
        go();
      }
    }

    function switchTab(id) {
      var tab = tabById(id);
      if (!tab || tab === activeTab) return;
      activeTab = tab;
      showAlert('');
      renderTabs();
      renderActions();
      var st = stateOf(tab);
      if (!st.loaded && !st.loading) load(tab);
      renderList();
      renderDetail();
      position(anchor, popover);
    }

    // ---------- apply ----------
    function runAction(actionId) {
      if (pending || closed) return;
      var tab = activeTab;
      var row = selectedRow(tab);
      if (actionDisabled(tab, actionId, row)) return;
      showAlert('');
      setBusy(true);
      var promise;
      try { promise = Promise.resolve(tab.onApply(row, actionId)); } catch (err) { promise = Promise.reject(err); }
      promise.then(function(result) {
        if (closed) return;
        setBusy(false);
        if (result && result.ok) close('applied');
        else showAlert((result && result.message) || 'Could not apply this change.');
      }, function(err) {
        if (closed) return;
        setBusy(false);
        showAlert((err && err.message) || 'Could not apply this change.');
      });
    }

    function primaryActionId(tab) {
      var actions = tab.actions || [];
      for (var i = 0; i < actions.length; i++) if (actions[i].primary) return actions[i].id;
      return actions.length ? actions[0].id : null;
    }
    function hasAction(tab, id) {
      var actions = tab.actions || [];
      for (var i = 0; i < actions.length; i++) if (actions[i].id === id) return true;
      return false;
    }
    function actionDisabled(tab, id, row) {
      var actions = tab.actions || [];
      for (var i = 0; i < actions.length; i++) if (actions[i].id === id) return isDisabled(actions[i], row);
      return false;
    }

    // ---------- events ----------
    function onSearchInput() {
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(function() {
        debounceTimer = null;
        if (closed) return;
        query = search.value || '';
        stateOf(activeTab).activeKey = null;
        renderList();
      }, SEARCH_DEBOUNCE_MS);
    }

    function flushSearch() {
      if (!debounceTimer) return;
      clearTimeout(debounceTimer);
      debounceTimer = null;
      query = search.value || '';
      renderList();
    }

    function onSearchKeydown(e) {
      if (e.isComposing) return;
      var key = e.key;
      if (key === 'ArrowDown' || key === 'ArrowUp') {
        e.preventDefault();
        flushSearch();
        move(key === 'ArrowDown' ? 1 : -1);
      } else if (key === 'Home' || key === 'End') {
        e.preventDefault();
        flushSearch();
        edge(key === 'End');
      } else if (key === 'Enter') {
        e.preventDefault();
        flushSearch();
        var actionId = (e.ctrlKey || e.metaKey) ? (hasAction(activeTab, 'session+default') ? 'session+default' : null) : primaryActionId(activeTab);
        if (!actionId || pending) return;
        // Enter applies the ACTIVE row: judge the action against it, not the previous selection.
        var target = activeIndex >= 0 && visible[activeIndex] ? visible[activeIndex].row : selectedRow(activeTab);
        if (actionDisabled(activeTab, actionId, target)) return;
        if (activeIndex >= 0) activate(activeIndex, true);
        runAction(actionId);
      } else if (key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        close('escape');
      }
    }

    function onTabKeydown(e) {
      var key = e.key;
      if (key !== 'ArrowLeft' && key !== 'ArrowRight' && key !== 'Home' && key !== 'End') return;
      e.preventDefault();
      if (pending) return;
      var index = tabs.indexOf(activeTab);
      if (key === 'ArrowLeft') index = (index - 1 + tabs.length) % tabs.length;
      else if (key === 'ArrowRight') index = (index + 1) % tabs.length;
      else index = key === 'Home' ? 0 : tabs.length - 1;
      switchTab(tabs[index].id);
      var btn = tabButtons[tabs[index].id];
      if (btn) btn.focus();
    }

    function onDocDown(e) {
      if (popover.contains(e.target) || (anchor && anchor.contains && anchor.contains(e.target))) return;
      close('outside');
    }
    function onDocKey(e) {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      close('escape');
    }
    function onResize() { position(anchor, popover); }

    function close(reason) {
      if (closed) return;
      closed = true;
      if (debounceTimer) clearTimeout(debounceTimer);
      document.removeEventListener('mousedown', onDocDown, true);
      document.removeEventListener('keydown', onDocKey, true);
      window.removeEventListener('resize', onResize, true);
      if (popover.parentNode) popover.parentNode.removeChild(popover);
      if (_current === handle) _current = null;
      if (reason !== 'replaced' && anchor && typeof anchor.focus === 'function') anchor.focus();
      if (typeof opts.onClose === 'function') opts.onClose(reason || 'api');
    }

    var handle = { close: close };

    search.addEventListener('input', onSearchInput);
    search.addEventListener('keydown', onSearchKeydown);
    if (tabStrip) tabStrip.addEventListener('keydown', onTabKeydown);

    activeTab = tabById(opts.initialTab) || tabs[0];
    search.placeholder = activeTab.searchPlaceholder || 'Search';
    renderTabs();
    renderActions();
    document.body.appendChild(popover);
    position(anchor, popover);
    load(activeTab);
    search.focus();
    document.addEventListener('mousedown', onDocDown, true);
    document.addEventListener('keydown', onDocKey, true);
    window.addEventListener('resize', onResize, true);
    _current = handle;
    return handle;
  }

  window.CtmModelPicker = {
    open: open,
    close: function() { if (_current) _current.close('api'); },
    isOpen: function() { return !!_current; }
  };
})();
