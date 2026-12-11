//@provides: CtmActiveComputerPicker, openActiveComputerPicker
// The popover the native "Search all N computers…" row (ACTIVE_COMPUTER_FIND_VALUE) opens once
// there are 5+ computers. A classic script (browser globals, no bundler): public/index.html loads it
// right after active-session-groups.js on the same line, and calls the global openActiveComputerPicker
// from setActiveSort when the picked value parses to the ACTIVE_COMPUTER_FIND sentinel.
// It owns exactly one transient DOM subtree and its listeners. The rows are snapshotted when it opens,
// so the per-second session re-render never moves a row under the pointer. The ARIA pattern
// (search = combobox, list = listbox, aria-activedescendant, focus returns to the anchor) mirrors
// js/model-picker.js but none of its code; every node is built with createElement/textContent, so a
// hostile machine label can never become markup.

(function () {
  'use strict';

  const ROOT_CLASS = 'active-computer-picker';
  const LIST_ID = 'active-computer-picker-list';
  const INPUT_ID = 'active-computer-picker-input';
  const WIDTH = 260;
  const MAX_LIST = 320;
  const EDGE = 8;

  let popover = null;  // the one open popover's state, or null

  function clamp(value, lo, hi) {
    return Math.max(lo, Math.min(hi, value));
  }

  function optionId(index) {
    return LIST_ID + '-option-' + index;
  }

  // The label cell: text nodes only; the matched [start,end) span is the one extra element.
  function buildLabel(row) {
    const label = document.createElement('span');
    label.className = 'active-computer-picker-label';
    label.title = row.label;
    if (row.hit && row.hit[0] >= 0) {
      const start = row.hit[0];
      const end = row.hit[1];
      label.appendChild(document.createTextNode(row.label.slice(0, start)));
      const hit = document.createElement('span');
      hit.className = 'acp-hit';
      hit.textContent = row.label.slice(start, end);
      label.appendChild(hit);
      label.appendChild(document.createTextNode(row.label.slice(end)));
    } else {
      label.textContent = row.label;
    }
    return label;
  }

  function buildRow(row, index) {
    const el = document.createElement('div');
    el.className = 'active-computer-picker-row';
    el.setAttribute('role', 'option');
    el.id = optionId(index);
    el.setAttribute('aria-selected', row.current ? 'true' : 'false');

    const check = document.createElement('span');
    check.className = 'active-computer-picker-check';
    check.setAttribute('aria-hidden', 'true');
    check.textContent = row.current ? '✓' : '';

    const glyph = document.createElement('span');
    glyph.className = 'active-computer-picker-glyph';
    glyph.setAttribute('aria-hidden', 'true');
    glyph.textContent = '◈';

    const count = document.createElement('span');
    count.className = 'active-computer-picker-count';
    count.setAttribute('aria-label', row.count + ' active session' + (row.count === 1 ? '' : 's'));
    count.textContent = String(row.count);

    el.appendChild(check);
    el.appendChild(glyph);
    el.appendChild(buildLabel(row));
    el.appendChild(count);

    el.addEventListener('mouseover', function () {
      const st = popover;
      if (!st || st.activeIndex === index) return;
      st.activeIndex = index;
      markActive();
    });
    el.addEventListener('click', function (event) {
      event.preventDefault();
      pick(index);
    });
    return el;
  }

  function markActive() {
    const st = popover;
    if (!st) return;
    const rows = st.list.children;
    for (let i = 0; i < rows.length; i += 1) {
      const on = i === st.activeIndex;
      rows[i].classList.toggle('active', on);
      if (on) st.input.setAttribute('aria-activedescendant', rows[i].id);
    }
  }

  function scrollActiveIntoView() {
    const st = popover;
    if (!st || st.activeIndex < 0) return;
    const el = st.list.children[st.activeIndex];
    if (el && typeof el.scrollIntoView === 'function') el.scrollIntoView({ block: 'nearest' });
  }

  // Re-render the list for the current query. A miss shows the empty state and clears the active
  // option; otherwise the active option is clamped into range.
  function renderList() {
    const st = popover;
    if (!st) return;
    st.list.textContent = '';
    if (st.visible.length === 0) {
      st.empty.textContent = 'No computer matches "' + String(st.input.value).trim() + '"';
      st.empty.hidden = false;
      st.input.removeAttribute('aria-activedescendant');
      st.activeIndex = -1;
      return;
    }
    st.empty.textContent = '';
    st.empty.hidden = true;
    for (let i = 0; i < st.visible.length; i += 1) st.list.appendChild(buildRow(st.visible[i], i));
    if (st.activeIndex < 0 || st.activeIndex >= st.visible.length) st.activeIndex = 0;
    markActive();
  }

  function applyQuery() {
    const st = popover;
    if (!st) return;
    const match = (typeof activeComputerPickerMatch === 'function') ? activeComputerPickerMatch : function (rows) { return rows; };
    st.visible = match(st.rows, st.input.value);
    st.activeIndex = st.visible.length ? 0 : -1;
    renderList();
  }

  function moveActive(delta) {
    const st = popover;
    if (!st || st.visible.length === 0) return;
    st.activeIndex = clamp(st.activeIndex + delta, 0, st.visible.length - 1);
    markActive();
    scrollActiveIntoView();
  }

  function onKeydown(event) {
    const st = popover;
    if (!st) return;
    switch (event.key) {
      case 'ArrowDown': event.preventDefault(); moveActive(1); break;
      case 'ArrowUp': event.preventDefault(); moveActive(-1); break;
      case 'Home': event.preventDefault(); st.activeIndex = 0; markActive(); scrollActiveIntoView(); break;
      case 'End': event.preventDefault(); st.activeIndex = Math.max(0, st.visible.length - 1); markActive(); scrollActiveIntoView(); break;
      case 'Enter': event.preventDefault(); pick(st.activeIndex); break;
      // Escape must not reach any other Esc handler; stopPropagation is the contract.
      case 'Escape': event.preventDefault(); event.stopPropagation(); closePopover('escape'); break;
      case 'Tab': event.preventDefault(); closePopover('tab'); break;
      default: break;
    }
  }

  function onDocumentMouseDown(event) {
    const st = popover;
    if (!st) return;
    if (!st.root.contains(event.target)) closePopover('outside');
  }

  function onWindowResize() {
    if (popover) closePopover('resize');
  }

  // Right-aligned to the anchor's right edge, one gap below it, clamped into the viewport; the
  // list's own max-height keeps the whole popover on screen.
  function position() {
    const st = popover;
    if (!st) return;
    const rect = st.anchor.getBoundingClientRect();
    const vw = window.innerWidth || document.documentElement.clientWidth || 1024;
    const vh = window.innerHeight || document.documentElement.clientHeight || 768;
    const left = clamp(rect.right - WIDTH, EDGE, vw - (WIDTH + EDGE));
    const top = rect.bottom + 4;
    st.root.style.left = Math.round(left) + 'px';
    st.root.style.top = Math.round(top) + 'px';
    st.list.style.maxHeight = Math.max(0, Math.min(MAX_LIST, vh - top - 64)) + 'px';
  }

  // Remove every listener and the subtree. Returns the state so the caller can finish the close.
  function teardown() {
    const st = popover;
    if (!st) return null;
    popover = null;
    for (let i = 0; i < st.detach.length; i += 1) st.detach[i]();
    st.root.remove();
    return st;
  }

  function closePopover(reason) {
    const st = teardown();
    if (st && typeof st.onClose === 'function') st.onClose(reason);
  }

  // A pick runs onPick(key) (null = All) and then closes with reason 'pick'.
  function pick(index) {
    const st = popover;
    if (!st) return;
    const row = st.visible[index];
    if (!row) return;
    const key = row.key;
    const onPick = st.onPick;
    teardown();
    if (typeof onPick === 'function') onPick(key);
    if (typeof st.onClose === 'function') st.onClose('pick');
  }

  function openPicker(options) {
    const opts = options || {};
    const anchor = opts.anchor;
    if (popover) closePopover('replaced');   // A second open closes the first
    if (!anchor || typeof anchor.getBoundingClientRect !== 'function') return null;

    const rows = Array.isArray(opts.rows) ? opts.rows.slice() : [];

    const root = document.createElement('div');
    root.className = ROOT_CLASS;
    root.setAttribute('role', 'dialog');
    root.setAttribute('aria-label', 'Find a computer');

    const input = document.createElement('input');
    input.type = 'search';
    input.id = INPUT_ID;
    input.className = 'active-computer-picker-search';
    input.setAttribute('role', 'combobox');
    input.setAttribute('aria-controls', LIST_ID);
    input.setAttribute('aria-autocomplete', 'list');
    input.setAttribute('aria-expanded', 'true');
    input.setAttribute('aria-label', 'Search computers');
    input.setAttribute('autocomplete', 'off');
    input.setAttribute('placeholder', 'Search ' + Math.max(0, rows.length - 1) + ' computers');

    const list = document.createElement('div');
    list.className = 'active-computer-picker-list';
    list.id = LIST_ID;
    list.setAttribute('role', 'listbox');
    list.setAttribute('aria-label', 'Computers');

    const empty = document.createElement('div');
    empty.className = 'active-computer-picker-empty';
    empty.setAttribute('role', 'status');
    empty.hidden = true;

    root.appendChild(input);
    root.appendChild(list);
    root.appendChild(empty);
    document.body.appendChild(root);

    popover = {
      root: root,
      input: input,
      list: list,
      empty: empty,
      anchor: anchor,
      rows: rows,
      visible: [],
      activeIndex: 0,
      onPick: opts.onPick,
      onClose: opts.onClose,
      detach: [],
    };

    // Rows are snapshotted at open; the active option is the current filter's row else the first.
    const match = (typeof activeComputerPickerMatch === 'function') ? activeComputerPickerMatch : function (all) { return all; };
    popover.visible = match(rows, '');
    popover.activeIndex = Math.max(0, popover.visible.findIndex(function (r) { return r.current; }));
    position();
    renderList();

    const onInput = function () { applyQuery(); };
    const onListMouseDown = function (event) { event.preventDefault(); };  // keep focus in the input
    input.addEventListener('input', onInput);
    input.addEventListener('keydown', onKeydown);
    list.addEventListener('mousedown', onListMouseDown);
    document.addEventListener('mousedown', onDocumentMouseDown, true);
    window.addEventListener('resize', onWindowResize);
    popover.detach.push(function () {
      input.removeEventListener('input', onInput);
      input.removeEventListener('keydown', onKeydown);
      list.removeEventListener('mousedown', onListMouseDown);
      document.removeEventListener('mousedown', onDocumentMouseDown, true);
      window.removeEventListener('resize', onWindowResize);
    });

    input.focus();
    return { close: function (reason) { closePopover(reason || 'replaced'); } };
  }

  window.CtmActiveComputerPicker = {
    open: openPicker,
    isOpen: function () { return popover !== null; },
  };

  // The index.html glue: rows from state.sessions through the picker row model, a pick through the
  // one setter the native option already uses, and focus back on the anchor on every close.
  function openActiveComputerPicker(anchor) {
    const sessions = (typeof state !== 'undefined' && state && state.sessions) ? state.sessions : null;
    const entries = sessions ? Array.from(sessions.values()).filter(function (s) { return s && s.meta; }) : [];
    const filter = (typeof currentActiveComputerFilter !== 'undefined') ? currentActiveComputerFilter : null;
    const seen = (typeof activeComputerSeenLabels !== 'undefined') ? activeComputerSeenLabels : null;
    const buildRows = (typeof activeComputerPickerRows === 'function') ? activeComputerPickerRows : function () { return []; };
    const applyFilter = (typeof setActiveComputerFilter === 'function') ? setActiveComputerFilter : function () {};
    return window.CtmActiveComputerPicker.open({
      anchor: anchor,
      rows: buildRows(entries, filter, seen),
      onPick: function (key) { applyFilter(key); },
      onClose: function () { if (anchor && typeof anchor.focus === 'function') anchor.focus(); },
    });
  }
  window.openActiveComputerPicker = openActiveComputerPicker;
})();
