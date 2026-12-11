'use strict';

//
// The machine section is a disclosure: the toggle collapses it to one line naming the chosen box, and
// above MACHINE_PICKER_CARD_LIMIT an inline filter searches every machine by name and host. Neither
// ever touches #ns-machine — collapsing is a display change, and filtering re-renders the grid only.
//
// It is a classic script like its neighbours, and public/index.html loads it immediately after
// js/core/session-commands.js, whose machine surfaces own the cards (_nsMachineCardNode,
// machineCardView, machinePickerOrder), the state (_nsMachineState), the manage link and
// _selectMachineCard — this file reads all of them at call time, never at load time. It lives
// outside js/core/session-commands.js because that file is at its file-size freeze (1766 lines).
//
// session-commands.js calls exactly four functions here: nsMachineSectionPresent (the render gate),
// nsMachineSectionRender, nsMachineSectionHide and nsMachineSectionSync. The path picker calls
// nsRevealPathSuggestions.
//
// The disclosure has NO wrapper element of its own — index.html keeps the toggle, the grid,
// the hidden input and the hint as siblings (today's markup), and this file hides or shows each of
// them. One sync function derives all of it, so a collapsed section can never leave one part behind.

const NS_MACHINE_COLLAPSE_KEY = 'ctm.ns.machineCollapsed';
const NS_MACHINE_TOGGLE_ID = 'ns-machine-toggle';
const NS_MACHINE_GRID_ID = 'ns-machine-grid';
const NS_MACHINE_HINT_ID = 'ns-machine-hint';
const NS_MACHINE_MANAGE_ID = 'ns-machine-manage';
const NS_MACHINE_FILTER_ID = 'ns-machine-filter';
const MACHINE_TOGGLE_LABEL = 'Choose Machine';
const MACHINE_FILTER_PLACEHOLDER = 'Filter machines';
const MACHINE_NO_MATCH_MESSAGE = 'No machine matches — open All machines to see offline boxes';

// The collapsed flag is a per-viewer convenience in localStorage ('1'/'0'), mirrored in memory
// so the toggle still works where storage is unusable. Every access is guarded: no storage, a blocked
// storage (private mode, a sandbox) or a throwing getItem all fall back to EXPANDED, never to an
// exception.
let _nsMachineCollapsedFlag = null;
// Whether the last render produced any card at all. Everything the disclosure owns is hidden
// when it did not, so the zero-machine modal is unchanged.
let _nsMachineSectionHasViews = false;

function _nsMachineCollapsed() {
  try {
    if (typeof localStorage !== 'undefined' && localStorage) {
      _nsMachineCollapsedFlag = String(localStorage.getItem(NS_MACHINE_COLLAPSE_KEY) || '') === '1';
      return _nsMachineCollapsedFlag;
    }
  } catch (_) {
    // expected: no usable localStorage — the in-open flag below still drives this dialog
  }
  return _nsMachineCollapsedFlag === true;
}

// One place derives the toggle's text, its aria-expanded and the visibility of everything the
// disclosure owns (the grid, the hint, the filter and the Manage-machines link) from the current
// state, so a re-render, a collapse and a machine pick can never disagree about them. The hint's own
// display is derived from its text, which _nsMachineSetHint (session-commands.js) keeps up to date —
// a re-render while collapsed therefore cannot bring the hint, the filter or the link back.
function nsMachineSectionSync() {
  const toggle = document.getElementById(NS_MACHINE_TOGGLE_ID);
  const grid = document.getElementById(NS_MACHINE_GRID_ID);
  const hint = document.getElementById(NS_MACHINE_HINT_ID);
  const filter = document.getElementById(NS_MACHINE_FILTER_ID);
  const manage = document.getElementById(NS_MACHINE_MANAGE_ID);
  const has = !!_nsMachineSectionHasViews;
  const collapsed = has && _nsMachineCollapsed();
  const open = has && !collapsed;
  if (toggle) {
    toggle.style.display = has ? '' : 'none';
    toggle.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
    toggle.textContent = collapsed ? ('Machine: ' + machineSelectionName() + ' ▸ Change') : MACHINE_TOGGLE_LABEL;
  }
  if (grid) grid.style.display = open ? '' : 'none';
  if (hint) hint.style.display = (open && hint.textContent) ? '' : 'none';
  if (filter) filter.style.display = open ? '' : 'none';
  if (manage) manage.style.display = open ? '' : 'none';
}

function _nsSetMachineCollapsed(on) {
  const collapsed = !!on;
  _nsMachineCollapsedFlag = collapsed;
  try {
    if (typeof localStorage !== 'undefined' && localStorage) {
      localStorage.setItem(NS_MACHINE_COLLAPSE_KEY, collapsed ? '1' : '0');
    }
  } catch (_) {
    // expected: no usable localStorage — the toggle still applies to this open, it just is not remembered
  }
  nsMachineSectionSync();
  return collapsed;
}

// The toggle's click: flip the remembered flag. Bound once per element; the DOM node outlives every
// re-render of the grid inside it.
function _nsMachineBindToggle(toggle) {
  if (!toggle || toggle.__nsMachineToggleBound) return;
  toggle.__nsMachineToggleBound = true;
  toggle.onclick = function() { _nsSetMachineCollapsed(!_nsMachineCollapsed()); };
}

// The inline filter's own node, created on first use. Its `input` handler re-renders the grid's
// content only; Enter with exactly one usable match selects that machine through _selectMachineCard.
function _nsMachineFilterNode() {
  let input = document.getElementById(NS_MACHINE_FILTER_ID);
  if (input) return input;
  input = document.createElement('input');
  input.type = 'search';
  input.id = NS_MACHINE_FILTER_ID;
  input.className = 'ns-machine-filter';
  input.placeholder = MACHINE_FILTER_PLACEHOLDER;
  input.setAttribute('aria-controls', 'ns-machine-grid');
  input.addEventListener('input', function() { _nsMachineApplyFilter(input.value); });
  input.addEventListener('keydown', function(event) { _nsMachineFilterKeydown(event); });
  return input;
}

function _nsMachineMountFilter(grid) {
  const input = _nsMachineFilterNode();
  const parent = grid && grid.parentNode;
  if (!input || !parent || typeof parent.insertBefore !== 'function') return input;
  // The grid's previous sibling, so grid / filter / hint stay today's flat row of nodes. Its
  // display is owned by nsMachineSectionSync, never here.
  if (input.parentNode !== parent) parent.insertBefore(input, grid);
  return input;
}

function _nsMachineRemoveFilter() {
  const input = document.getElementById(NS_MACHINE_FILTER_ID);
  if (input && input.parentNode && typeof input.remove === 'function') input.remove();
}

// No filter at or below the limit — the DOM is then exactly today's grid.
function _nsMachineSyncFilter(grid, total) {
  if (!(total > MACHINE_PICKER_CARD_LIMIT)) {
    _nsMachineRemoveFilter();
    return null;
  }
  return _nsMachineMountFilter(grid);
}

// Every visible machine whose search text contains the lower-cased query AND that renders a card
// (an unreachable box renders none), in machinePickerOrder order. The matcher is the shared
// machineSearchText — never a second copy.
function _nsMachineFilterMatches(machines, query, now) {
  const needle = String(query == null ? '' : query).trim().toLowerCase();
  if (!needle) return [];
  const at = Number(now == null ? Date.now() : now);
  const views = [];
  machinePickerOrder(Array.isArray(machines) ? machines : []).forEach(function(machine) {
    if (machineSearchText(machine).indexOf(needle) === -1) return;
    const view = machineCardView(machine, at);
    if (view) views.push(view);
  });
  return views;
}

// The empty-query grid: This Mac, then the top-three rule (the top three plus "All machines (N)…" above the
// limit, the plain registry order below it).
function _nsMachineAppendDefaultCards(grid, at) {
  const visible = _nsMachineState.machines.filter(m => !m.hidden);
  const views = visible.map(m => machineCardView(m, at)).filter(Boolean);
  grid.appendChild(_nsMachineCardNode({ id: '', name: 'This Mac', health: 'reachable', sub: 'ready', disabled: false }));
  // The switch to the "All machines" card counts This Mac plus each row that renders a card — an
  // unreachable box renders none, so below the limit today's grid is unchanged. The card's
  // label counts every visible row, offline included, so it matches the popover's All group it opens.
  if (1 + views.length > MACHINE_PICKER_CARD_LIMIT) {
    _nsMachineTopViews(machinePickerOrder(_nsMachineState.machines), at).forEach(view => grid.appendChild(_nsMachineCardNode(view)));
    grid.appendChild(_nsMachineAllCardNode(1 + visible.length));
    return;
  }
  views.forEach(view => grid.appendChild(_nsMachineCardNode(view)));
}

// Re-render the GRID'S CONTENT only. #ns-machine is never written here — a filter keystroke is
// not a selection — so the chosen box survives typing (the card keeps its `.selected` mark).
function _nsMachineApplyFilter(query) {
  const grid = document.getElementById('ns-machine-grid');
  if (!grid) return false;
  const at = Number(_nsMachineState.renderedAt || 0);
  const needle = String(query == null ? '' : query).trim();
  grid.textContent = '';
  if (!needle) {
    grid.classList.remove('ns-machine-filtered');
    _nsMachineAppendDefaultCards(grid, at);
    return true;
  }
  const views = _nsMachineFilterMatches(_nsMachineState.machines, needle, at);
  grid.classList.add('ns-machine-filtered');
  if (!views.length) {
    const none = document.createElement('div');
    none.className = 'ns-machine-none';
    none.textContent = MACHINE_NO_MATCH_MESSAGE;
    grid.appendChild(none);
  } else {
    views.forEach(view => grid.appendChild(_nsMachineCardNode(view)));
  }
  grid.appendChild(_nsMachineAllCardNode(1 + _nsMachineState.machines.filter(m => !m.hidden).length));
  // Re-mark the current selection without touching #ns-machine.
  const selected = machineSelection();
  grid.querySelectorAll('.ns-machine-card').forEach(function(card) {
    card.classList.toggle('selected', String(card.dataset.value || '') === selected);
  });
  return true;
}

// Enter with exactly one match selects it; an unusable (offline) match is never committed, the
// same rule the popover's rows and the cards already follow. Escape clears the query.
function _nsMachineFilterKeydown(event) {
  const key = String((event && event.key) || '');
  const input = document.getElementById(NS_MACHINE_FILTER_ID);
  if (!input) return;
  if (key === 'Escape') {
    if (typeof event.preventDefault === 'function') event.preventDefault();
    input.value = '';
    _nsMachineApplyFilter('');
    return;
  }
  if (key !== 'Enter') return;
  const matches = _nsMachineFilterMatches(_nsMachineState.machines, input.value, _nsMachineState.renderedAt);
  if (matches.length !== 1 || matches[0].disabled) return;
  if (typeof event.preventDefault === 'function') event.preventDefault();
  _selectMachineCard(String(matches[0].id || ''));
}

// ── the entry points session-commands.js and the path picker call ─────────────────────────────────
// The render gate: the whole disclosure (toggle included) is a page feature, so a bare DOM stub
// without it keeps renderNewSessionMachineCards' own "nothing rendered" answer.
function nsMachineSectionPresent() {
  return !!document.getElementById(NS_MACHINE_TOGGLE_ID);
}

// Nothing renderable — the toggle and everything it discloses are hidden and no filter
// survives, which is what keeps the zero-machine modal identical to today.
function nsMachineSectionHide() {
  _nsMachineSectionHasViews = false;
  _nsMachineRemoveFilter();
  nsMachineSectionSync();
}

// The has-views path: bind the toggle, mount the filter above the limit and paint the
// grid's content, re-applying a query already typed (a machine switch never silently drops the search).
function nsMachineSectionRender(grid, at, viewCount) {
  _nsMachineSectionHasViews = true;
  _nsMachineBindToggle(document.getElementById(NS_MACHINE_TOGGLE_ID));
  const filter = _nsMachineSyncFilter(grid, 1 + viewCount);
  nsMachineSectionSync();
  _nsMachineApplyFilter(filter ? String(filter.value || '') : '');
}

// Show the folder suggestion menu and, only on a hidden→shown transition, bring it into
// view. The first open after the modal was laid out can be below the fold of the scrolling body;
// re-revealing an already-open menu must NOT scroll (a keystroke would yank the list around).
function nsRevealPathSuggestions(menu) {
  if (!menu || !menu.classList || typeof menu.classList.remove !== 'function') return false;
  const wasHidden = typeof menu.classList.contains === 'function' && menu.classList.contains('hidden');
  menu.classList.remove('hidden');
  if (wasHidden && typeof menu.scrollIntoView === 'function') menu.scrollIntoView({ block: 'nearest' });
  return true;
}
