// public/js/app/machines-search.js — the desktop Machines page's search button: type to filter the machine cards.
//
// A SECOND module on purpose: public/js/app/machines-page.js is size-frozen (lint/file-size-freeze.json), so the page carries only
// guarded one-line call sites (machinesPageHeaderHtml, renderMachinesPage) and every byte of the feature lives here.
// renderMachinesPage() replaces panel.innerHTML wholesale on every poll, so the query, the open flag and the input's focus/caret
// live in module scope: machinesSearchCapture(panel) reads them off the live input BEFORE the write, the header renders the input
// with the current value, and machinesSearchApply(panel) re-filters and restores focus + selection AFTER it.
// It only ever hides `.machine-page-card[data-machine-id]` — never the phone strip, fleet settings, shared config or reach sections.
var _machinesSearch = { open: false, query: '', focus: false, start: null, end: null, dir: 'none', styled: false, bound: false };

function machinesSearchEsc(value) {
  if (typeof mEsc === 'function') return mEsc(value);
  return String(value == null ? '' : value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function machinesSearchStyle() {
  if (_machinesSearch.styled || typeof document === 'undefined' || !document.head || typeof document.createElement !== 'function') return;
  _machinesSearch.styled = true;
  var style = document.createElement('style');
  style.textContent = '.mps-input { font-size: 11px; padding: 4px 8px; border: 1px solid var(--border); border-radius: 6px; background: transparent; color: var(--fg); min-width: 160px; }'
    + ' .mps-count { font-size: 11px; color: var(--fg-dim); white-space: nowrap; }'
    + ' .mps-wrap { display: inline-flex; align-items: center; gap: 6px; }';
  document.head.appendChild(style);
}

// The header markup: the input + count (only while open) and the magnifier button, placed before "Join a pool".
function machinesSearchButtonHtml() {
  machinesSearchStyle(); machinesSearchBindKeys();
  var s = _machinesSearch;
  var input = s.open
    ? '<span class="mps-wrap"><input type="search" class="mps-input" data-machines-search="input" placeholder="Filter machines…" aria-label="Filter machines" autocomplete="off" value="' + machinesSearchEsc(s.query) + '" oninput="machinesSearchInput(this.value)" onkeydown="machinesSearchKey(event)"><span class="mps-count" data-machines-search="count" role="status"></span></span>'
    : '';
  return input + '<button type="button" class="mpc-btn" data-machines-search="button" title="Search machines" aria-label="Search machines" aria-pressed="' + (s.open ? 'true' : 'false') + '" onclick="machinesSearchToggle()">🔍 Search</button>';
}

function machinesSearchRerender() { return typeof renderMachinesPage === 'function' ? renderMachinesPage() : false; }

function machinesSearchToggle() {
  var s = _machinesSearch;
  if (s.open) { s.open = false; s.query = ''; s.focus = false; } else { s.open = true; s.focus = true; s.start = s.end = null; }
  return machinesSearchRerender();
}

function machinesSearchOpen() { if (!_machinesSearch.open) return machinesSearchToggle(); _machinesSearch.focus = true; return machinesSearchApply(document.getElementById('machines-panel')); }

function machinesSearchInput(value) {
  _machinesSearch.query = String(value == null ? '' : value);
  return machinesSearchApply(document.getElementById('machines-panel'));
}

function machinesSearchKey(event) {
  if (event && event.key === 'Escape') { if (event.preventDefault) event.preventDefault(); if (_machinesSearch.open) machinesSearchToggle(); return true; }
  return false;
}

// Before the panel write: remember whether the input has focus and where its caret/selection is.
function machinesSearchCapture(panel) {
  var s = _machinesSearch;
  var input = s.open && panel && panel.querySelector ? panel.querySelector('[data-machines-search="input"]') : null;
  if (!input) return false;
  s.query = String(input.value == null ? '' : input.value);
  s.focus = typeof document !== 'undefined' && document.activeElement === input;
  s.start = input.selectionStart; s.end = input.selectionEnd; s.dir = input.selectionDirection || 'none';
  return true;
}

function machinesSearchWords(query) { return String(query || '').trim().toLowerCase().split(/\s+/).filter(Boolean); }

// After the panel write (and on every keystroke): hide the cards that do not match, paint the count and the empty note, restore focus.
function machinesSearchApply(panel) {
  var s = _machinesSearch;
  if (!panel || !panel.querySelectorAll) return false;
  var cards = Array.prototype.slice.call(panel.querySelectorAll('.machine-page-card[data-machine-id]'));
  var words = s.open ? machinesSearchWords(s.query) : [];
  var shown = 0;
  cards.forEach(function (card) {
    var hay = (String(card.getAttribute('data-machine-id') || '') + ' ' + String(card.textContent || '')).toLowerCase();
    var match = words.every(function (word) { return hay.indexOf(word) !== -1; });
    card.style.display = match ? '' : 'none';
    if (match) shown += 1;
  });
  var count = panel.querySelector('[data-machines-search="count"]');
  if (count) count.textContent = words.length ? shown + ' of ' + cards.length : '';
  var body = panel.querySelector('.machines-page-body');
  var old = body && body.querySelector('.mps-nomatch');
  if (old && old.parentNode) old.parentNode.removeChild(old);
  if (body && words.length && cards.length && !shown) {
    var note = document.createElement('div');
    note.className = 'machines-page-note mps-nomatch';
    note.innerHTML = 'No machines match “' + machinesSearchEsc(s.query.trim()) + '”.';
    // The note sits where the cards were (before the first, now hidden, card), not after the sections that follow them.
    body.insertBefore(note, cards[0].parentNode === body ? cards[0] : body.firstChild);
  }
  var input = s.open ? panel.querySelector('[data-machines-search="input"]') : null;
  if (input && s.focus) {
    input.focus();
    if (s.start != null && typeof input.setSelectionRange === 'function') {
      try { input.setSelectionRange(s.start, s.end, s.dir); } catch (error) { /* expected: a detached/unsupported input has no selection to restore; focus alone is still correct */ }
    }
  }
  return true;
}

// `/` opens the search while the Machines panel is visible and focus is not in a field.
function machinesSearchBindKeys() {
  if (_machinesSearch.bound || typeof document === 'undefined' || typeof document.addEventListener !== 'function') return;
  _machinesSearch.bound = true;
  document.addEventListener('keydown', function (event) {
    if (!event || event.key !== '/' || event.ctrlKey || event.metaKey || event.altKey) return;
    var panel = document.getElementById('machines-panel');
    if (!panel || (panel.style && panel.style.display === 'none') || panel.offsetWidth === 0) return;
    var target = event.target || document.activeElement || {};
    var tag = String(target.tagName || '').toUpperCase();
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable) return;
    if (event.preventDefault) event.preventDefault();
    machinesSearchOpen();
  });
}

if (typeof module !== 'undefined' && module.exports) module.exports = { machinesSearchButtonHtml: machinesSearchButtonHtml, machinesSearchApply: machinesSearchApply };
