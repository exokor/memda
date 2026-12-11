//@provides: toggleProgramLanes, _programChipKeydown, _setProgramExpanded
// The ONLY interactive
// state the Active Sessions program disclosure owns -- the lanes chip. The chip's markup comes from
// `programLanesChipHtml` (public/js/core/active-session-tree.js); this module only flips it.
//
// It is a browser-only IIFE on purpose: the two inline handler attributes the chip carries
// (`onclick="toggleProgramLanes(id, event)"`, `onkeydown="_programChipKeydown(event, id)"`) resolve
// against the page's global object, so these three names must be real globals. The pure decisions
// (which programs are visible, what the chip says) stay in active-session-tree.js, and the program
// close ask that used to be documented beside them is the OTHER half of this split -- see
// public/js/core/active-session-tree-ui.js (its ask is exercised through a DOM stub by
// tests/program-close-dialog.test.js, never by a server test).
//
// The explicit toggle is persisted as pref `program_expanded`, a {[programId]: boolean} map
// pruned to the programs that still exist -- the same pattern as `worker_expanded_parents`.
//
// These functions were the FIRST half of
// public/js/core/active-session-tree-ui.js and moved out VERBATIM when that module's one top-level
// IIFE reached its own-line budget (tools/function-size-lint.js; the split is by SIZE, not by layer).
// public/index.html loads this file immediately BEFORE it, and this file publishes the same three page
// globals it always did, so the chip's inline handlers and the tests resolve the very same names.

(function () {
  'use strict';

  // The programs the DOM currently draws. A program that is filtered out of the list keeps its stored
  // pref (see _setProgramExpanded), so this set is only used for pruning and for Alt+click.
  function _visibleProgramIds() {
    const ids = [];
    const chips = document.querySelectorAll('.program-lanes-chip');
    for (let i = 0; i < chips.length; i += 1) {
      const id = chips[i].getAttribute('data-program-id');
      if (id !== null && id !== '') ids.push(String(id));
    }
    return ids;
  }

  function _chipFor(programId) {
    const chips = document.querySelectorAll('.program-lanes-chip');
    for (let i = 0; i < chips.length; i += 1) {
      if (String(chips[i].getAttribute('data-program-id')) === programId) return chips[i];
    }
    return null;
  }

  // Every program id any live session still carries -- a program that is temporarily filtered out of
  // the list (its chip is not in the DOM) must not lose its stored toggle.
  function _liveProgramIds() {
    const ids = [];
    if (!state || !state.sessions || typeof state.sessions.values !== 'function') return ids;
    for (const session of state.sessions.values()) {
      const program = session && session.meta && session.meta.program;
      if (program && program.id != null && program.id !== '') ids.push(String(program.id));
    }
    return ids;
  }

  /**
   * Merge `map` ({[programId]: boolean}) into the stored map, drop the ids that belong to
   * no live program, persist and re-render. The explicit value always wins over the collapsed default.
   */
  function _setProgramExpanded(map) {
    const next = Object.assign({}, state.programExpanded || {});
    for (const key of Object.keys(map || {})) {
      if (typeof map[key] === 'boolean') next[String(key)] = map[key];
    }
    const keep = new Set(_visibleProgramIds().concat(_liveProgramIds()));
    const pruned = {};
    for (const key of Object.keys(next)) if (keep.has(String(key))) pruned[key] = next[key];
    state.programExpanded = pruned;
    savePref('program_expanded', pruned);
    renderSessionList(true);
  }

  /**
   * The chip's click handler. Alt+click (Slack) sets EVERY visible program to the state the
   * clicked chip is moving to; a plain click flips just that program. Never bubbles to the EM row,
   * which would open the session.
   */
  function toggleProgramLanes(programId, event) {
    if (event) { event.preventDefault(); event.stopPropagation(); }
    const id = String(programId == null ? '' : programId);
    const chip = _chipFor(id);
    const next = !(chip && chip.getAttribute('aria-expanded') === 'true');
    if (event && event.altKey === true) {
      const all = {};
      for (const pid of _visibleProgramIds()) all[pid] = next;
      _setProgramExpanded(all);
      return;
    }
    const one = {};
    one[id] = next;
    _setProgramExpanded(one);
  }

  /**
   * The chip is a `<button>`, so Enter/Space must toggle it explicitly (a real button does
   * not fire click from the keyboard here); ArrowRight expands and ArrowLeft collapses.
   */
  function _programChipKeydown(event, programId) {
    if (!event || !event.key) return;
    const id = String(programId == null ? '' : programId);
    if (event.key === 'Enter' || event.key === ' ') { toggleProgramLanes(id, event); return; }
    if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return;
    event.preventDefault();
    event.stopPropagation();
    const map = {};
    map[id] = event.key === 'ArrowRight';
    _setProgramExpanded(map);
  }

  const api = {
    toggleProgramLanes, _programChipKeydown, _setProgramExpanded,
    _visibleProgramIds, _chipFor, _liveProgramIds,
  };

  if (typeof window !== 'undefined' && window) {
    window.toggleProgramLanes = toggleProgramLanes;
    window._programChipKeydown = _programChipKeydown;
    window._setProgramExpanded = _setProgramExpanded;
    window.CTMActiveSessionTreeUiParts = api;
  }
  // Dual-runtime export (the pattern public/js/core/program-group-render.js closes with), so a unit
  // test can require this file directly instead of booting a page.
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
