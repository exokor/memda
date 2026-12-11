//@provides: programCloseDialog, toggleGroupExpanded, _groupChipKeydown, _setGroupExpanded
// This module also owns
// the program CLOSE ask. The server owns the rule; the client owns only the question
// that ask draws: closing a program with running lanes must ask first (close the lanes, or wait) and
// must never close an EM with running lanes. Two entry points:
//
//   * the EM row's × (`public/index.html:27003`) for a session whose `meta.program.role === 'em'`;
//   * the `[data-program-close]` control the EM-less program head carries (rendered by
//     `programLanesChipHtml` in active-session-tree.js).
//
// Both intercept in the CAPTURE phase: the EM row's × carries
// `onclick="event.stopPropagation();killSession('...')"`, and only a capture-phase listener on an
// ancestor runs before it. Rows with no program EM return before the event is touched, so every other
// close button keeps its existing handler.
//
// `group_expanded` is
// ONE map with TWO writers -- the Active list's `.group-chip` (toggleGroupExpanded) and the Recent
// list's `<details class="recent-group">` (public/js/core/program-group-render.js). A group stays in
// Recent exactly while none of its members is live, so a group can exist ONLY there; a keep-set built
// from the Active list alone (the DOM's visible chips + the live sessions' own stamps) would drop that
// group's stored entry on the next Active toggle, and the Recent group would spring back open. The
// prune therefore also unions the group ids of the rows the Recent renderer itself reads -- the page
// global `allRecentSessions` (`let` in public/index.html's inline script: a global LEXICAL binding, so
// readable here but not a property of `window`, exactly like `state`; `_recentGroupIds` reads it both
// ways), each carrying the stamp (`row.group`, or `row.meta.group` -- the pair user-groups.js#_rowGroup
// accepts). NOTE: this IIFE is at its function-size budget; `_recentGroupIds` is the only new
// declaration it can take -- a further addition needs the same treatment (extract a module).

(function () {
  'use strict';

  // ---------------------------------------------------------------------------------------------
  // The USER-GROUP disclosure,
  // the exact mirror of the program one above -- the group head's rollup chip is the only toggle, and
  // the state is the one pref `group_expanded` (a {[groupId]: boolean} map). Like a program, a group
  // defaults to COLLAPSED, so the stored `true` is the ONLY deviation that
  // matters; a group the owner creates on this client is stored `true` once (the create gesture), and a
  // group id that is absent reads collapsed (public/js/core/user-groups.js#userGroupExpanded).
  // ---------------------------------------------------------------------------------------------

  // The group chips the DOM currently draws. A group filtered out of the list keeps its stored pref
  // (see _setGroupExpanded); this set is only for pruning and for Alt+click.
  function _visibleGroupIds() {
    const ids = [];
    const chips = document.querySelectorAll('.group-chip');
    for (let i = 0; i < chips.length; i += 1) {
      const id = chips[i].getAttribute('data-group-id');
      if (id !== null && id !== '') ids.push(String(id));
    }
    return ids;
  }

  function _groupChipFor(groupId) {
    const chips = document.querySelectorAll('.group-chip');
    for (let i = 0; i < chips.length; i += 1) {
      if (String(chips[i].getAttribute('data-group-id')) === groupId) return chips[i];
    }
    return null;
  }

  // Every group id any live session still carries (each member row is stamped with its group), so
  // a group whose rows are temporarily filtered out of the DOM does not lose its stored toggle.
  function _liveGroupIds() {
    const ids = [];
    const st = _pageState();
    if (!st || !st.sessions || typeof st.sessions.values !== 'function') return ids;
    for (const session of st.sessions.values()) {
      const group = session && session.meta && session.meta.group;
      if (group && group.id != null && group.id !== '') ids.push(String(group.id));
    }
    return ids;
  }

  function _recentGroupIds() {
    // Every group id the CURRENT Recent list draws (rationale: the module header). `rows` is
    // the page global the Recent renderer itself reads; each stamp is `row.group` or `row.meta.group`.
    // The list ALSO draws the server-search results, which come from the page's own
    // `_lastServerSearchResults` and never from `allRecentSessions` (public/index.html#renderServerSearchResults)
    // -- so a group whose members are outside the Recent window (older, or another machine) lives ONLY
    // there, and a keep-set built without it prunes the collapse the owner just set.
    const win = typeof window !== 'undefined' ? window : null;
    const rows = (typeof allRecentSessions !== 'undefined' && Array.isArray(allRecentSessions)) ? allRecentSessions
      : (win && Array.isArray(win.allRecentSessions) ? win.allRecentSessions : []);
    const search = (typeof _lastServerSearchResults !== 'undefined' && Array.isArray(_lastServerSearchResults)) ? _lastServerSearchResults
      : (win && Array.isArray(win._lastServerSearchResults) ? win._lastServerSearchResults : []);
    const ids = [];
    for (const row of rows.concat(search)) {
      const meta = row && row.meta && typeof row.meta === 'object' ? row.meta : null;
      const group = row && typeof row === 'object' ? ((meta && meta.group) || row.group) : null;
      if (group && typeof group === 'object' && group.id != null && group.id !== '') ids.push(String(group.id));
    }
    return ids;
  }

  /**
   * Merge `map` ({[groupId]: boolean}) into the stored map, drop the ids that belong to no live
   * visible or Recent group, persist and re-render -- the program toggle's own rule, over the group pref.
   * A stored `true` (the group the owner opened) is the deviation the collapse-by-default rule reads, so
   * the keep-set below must hold it for every live/visible/Recent group; only an id no group owns is pruned.
   */
  function _setGroupExpanded(map) {
    const st = _pageState();
    if (!st) return;
    const next = Object.assign({}, st.groupExpanded || {});
    for (const key of Object.keys(map || {})) {
      if (typeof map[key] === 'boolean') next[String(key)] = map[key];
    }
    const keep = new Set(_visibleGroupIds().concat(_liveGroupIds(), _recentGroupIds()));
    const pruned = {};
    for (const key of Object.keys(next)) if (keep.has(String(key))) pruned[key] = next[key];
    st.groupExpanded = pruned;
    savePref('group_expanded', pruned);
    renderSessionList(true);
  }

  /**
   * The group chip's click handler. Alt+click sets EVERY visible group to the state the clicked
   * chip is moving to; a plain click flips just that group. Never bubbles to the head, which would
   * start a rename (the head label's own dblclick).
   */
  function toggleGroupExpanded(groupId, event) {
    if (event) { event.preventDefault(); event.stopPropagation(); }
    const id = String(groupId == null ? '' : groupId);
    const chip = _groupChipFor(id);
    const next = !(chip && chip.getAttribute('aria-expanded') === 'true');
    if (event && event.altKey === true) {
      const all = {};
      for (const gid of _visibleGroupIds()) all[gid] = next;
      _setGroupExpanded(all);
      return;
    }
    const one = {};
    one[id] = next;
    _setGroupExpanded(one);
  }

  // The same keyboard contract the program chip has: Enter/Space toggles, ArrowRight expands,
  // ArrowLeft collapses.
  function _groupChipKeydown(event, groupId) {
    if (!event || !event.key) return;
    const id = String(groupId == null ? '' : groupId);
    if (event.key === 'Enter' || event.key === ' ') { toggleGroupExpanded(id, event); return; }
    if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return;
    event.preventDefault();
    event.stopPropagation();
    const map = {};
    map[id] = event.key === 'ArrowRight';
    _setGroupExpanded(map);
  }

  // ---------------------------------------------------------------------------------------------
  // The program close ask (see the module header).
  // ---------------------------------------------------------------------------------------------

  // The only session rows this module owns. Everything else in the list is left alone.
  const PROGRAM_EM_ROLE = 'em';
  const ACTIVE_LIST_SELECTOR = '#session-list';

  function _str(value) {
    return value == null ? '' : String(value);
  }

  // A page global (public/index.html's inline script: `send` :5304, `killSession` :30121,
  // `activeStatusBucket` :25391, `activeSessionDisplayLabel` :26297; `getSessionStatus`
  // public/js/core/session-selectors.js:283; `groupByProgram` public/js/core/program-groups.js:85).
  // `globalThis` is the window in a browser and the sandbox global under a test harness, so one
  // lookup serves both.
  function _pageFn(name) {
    const scope = typeof globalThis !== 'undefined' ? globalThis : null;
    if (scope && typeof scope[name] === 'function') return scope[name];
    const win = typeof window !== 'undefined' ? window : null;
    if (win && typeof win[name] === 'function') return win[name];
    return null;
  }

  // `state` is `const state = window._ctmState = {...}` (public/index.html:3435) -- a global LEXICAL
  // binding, so it is readable from this module but is NOT a property of `window`.
  function _pageState() {
    if (typeof state !== 'undefined' && state) return state;
    const win = typeof window !== 'undefined' ? window : null;
    return (win && win.state) || null;
  }

  function _sessionOf(id) {
    const st = _pageState();
    if (!st || !st.sessions || typeof st.sessions.get !== 'function') return null;
    return st.sessions.get(id) || null;
  }

  // The row's display title, exactly as the list draws it when the page helper is present.
  function _titleOf(id, session) {
    const labelOf = _pageFn('activeSessionDisplayLabel');
    if (labelOf) {
      const rendered = _str(labelOf(session, id)).trim();
      if (rendered) return rendered;
    }
    const meta = (session && session.meta) || {};
    return _str(meta.label || meta.title).trim() || _str(id);
  }

  // Client side: "running" is the row's status bucket -- `activeStatusBucket(getSessionStatus(s)
  // .cls)`, the same pair the tree model is handed as `bucketOf` (public/index.html:25391, :27104).
  function _bucketOf(session) {
    const statusOf = _pageFn('getSessionStatus');
    const bucketOf = _pageFn('activeStatusBucket');
    let cls = '';
    if (statusOf) {
      const status = statusOf(session);
      cls = _str(status && status.cls);
    }
    return bucketOf ? _str(bucketOf(cls)) : cls;
  }

  // The same rows the Active list groups: one per live session, keyed by its session id, carrying the
  // fields program-groups.js groups by plus the machine the lane runs on.
  function _programRows() {
    const st = _pageState();
    const rows = [];
    if (!st || !st.sessions || typeof st.sessions.entries !== 'function') return rows;
    for (const pair of st.sessions.entries()) {
      const session = pair[1];
      const meta = session && session.meta;
      if (!meta) continue;
      const id = _str(session.id == null ? pair[0] : session.id).trim();
      if (!id) continue;
      rows.push({
        id: id, session: session,
        program: (meta.program && typeof meta.program === 'object') ? meta.program : null,
        agentRole: _str(meta.agentRole || meta.agent_role),
        parentId: _str(meta.parentAgentSessionId || meta.parent_agent_session_id),
        machine: _str(meta.machine).trim(),
      });
    }
    return rows;
  }

  /**
   * The program's live lanes, grouped by the SAME `meta.program` rule the tree uses
   * (`groupByProgram`, public/js/core/program-groups.js:85), with each lane's bucket from `_bucketOf`.
   * `running` and `stopped` are `{id, title, machine}`; `live` is running first, then stopped, so a
   * caller can close them all in that order. Null when no live session names that program.
   */
  function _programCloseModel(programId) {
    const want = _str(programId).trim();
    if (!want) return null;
    const group = _pageFn('groupByProgram');
    if (!group) return null;
    const grouped = group(_programRows());
    const match = (grouped && Array.isArray(grouped.programs))
      ? grouped.programs.find((g) => _str(g && g.program && g.program.id).trim() === want)
      : null;
    if (!match) return null;
    const running = [];
    const stopped = [];
    for (const lane of match.lanes || []) {
      if (!lane || !lane.tl) continue;
      const entry = { id: _str(lane.tl.id), title: _titleOf(lane.tl.id, lane.tl.session), machine: lane.tl.machine };
      (_bucketOf(lane.tl.session) === 'running' ? running : stopped).push(entry);
    }
    return {
      programId: want,
      label: _str(match.program && match.program.label).trim() || want,
      emMachine: match.em ? _str(match.em.machine).trim() : '',
      running: running,
      stopped: stopped,
      live: running.concat(stopped),
    };
  }

  /**
   * The ONE ask before a program close. Every node is built with `createElement` and every
   * piece of text is set with `textContent` -- no markup string ever carries a session, lane or
   * program value. Resolves `'close'` or `'wait'`; Escape and a backdrop click are `'wait'`, and so
   * is a missing DOM (never throws).
   *
   * `opts.noun` names what is being closed, because the user-group close asks the
   * identical question about sessions ("Close 2 running sessions and merge?"). The default is the
   * program's own `'lane'`, spelled byte for byte as before.
   */
  function programCloseDialog(options) {
    const opts = options && typeof options === 'object' ? options : {};
    const doc = typeof document !== 'undefined' ? document : null;
    if (!doc || typeof doc.createElement !== 'function') return Promise.resolve('wait');
    const label = _str(opts.label).trim() || 'this program';
    const noun = _str(opts.noun).trim() || 'lane';
    const running = Array.isArray(opts.running) ? opts.running : [];
    const stopped = Array.isArray(opts.stopped) ? opts.stopped : [];
    const plural = (n, word) => n + ' ' + word + (n === 1 ? '' : 's');
    const title = running.length
      ? 'Close ' + plural(running.length, 'running ' + noun) + ' and ' + label + '?'
      : (stopped.length
        ? 'Close ' + label + ' and its ' + plural(stopped.length, 'stopped ' + noun) + '?'
        : 'Close ' + label + '?');
    return new Promise((resolve) => {
      let settled = false;
      const finish = (verdict) => {
        if (settled) return;
        settled = true;
        if (typeof doc.removeEventListener === 'function') doc.removeEventListener('keydown', onKey, true);
        if (host.parentNode) host.parentNode.removeChild(host);
        resolve(verdict);
      };
      const onKey = (event) => {
        if (!event || (event.key !== 'Escape' && event.key !== 'Esc')) return;
        event.preventDefault();
        finish('wait');
      };
      const host = doc.createElement('div');
      host.className = 'program-close-backdrop';
      host.addEventListener('click', (event) => { if (event && event.target === host) finish('wait'); });
      const card = doc.createElement('div');
      card.className = 'program-close-dialog';
      card.setAttribute('role', 'dialog');
      card.setAttribute('aria-modal', 'true');
      const heading = doc.createElement('h2');
      heading.className = 'program-close-title';
      heading.textContent = title;
      card.appendChild(heading);
      const lanes = running.concat(stopped);
      if (lanes.length) {
        const list = doc.createElement('ul');
        list.className = 'program-close-lanes';
        for (const lane of lanes) {
          const item = doc.createElement('li');
          item.className = 'program-close-lane';
          item.textContent = _str(lane && lane.title).trim() || _str(lane && lane.id);
          list.appendChild(item);
        }
        card.appendChild(list);
      }
      const actions = doc.createElement('div');
      actions.className = 'program-close-actions';
      const confirmBtn = doc.createElement('button');
      confirmBtn.type = 'button';
      confirmBtn.className = 'program-close-primary';
      confirmBtn.textContent = running.length ? 'Close all' : 'Close';
      confirmBtn.addEventListener('click', () => finish('close'));
      const cancelBtn = doc.createElement('button');
      cancelBtn.type = 'button';
      cancelBtn.className = 'program-close-secondary';
      cancelBtn.textContent = running.length ? 'Wait' : 'Cancel';
      cancelBtn.addEventListener('click', () => finish('wait'));
      actions.appendChild(confirmBtn);
      actions.appendChild(cancelBtn);
      card.appendChild(actions);
      host.appendChild(card);
      const mount = (doc.body && typeof doc.body.appendChild === 'function') ? doc.body
        : ((doc.documentElement && typeof doc.documentElement.appendChild === 'function') ? doc.documentElement : null);
      if (!mount) return; // an un-mounted dialog can never be answered -- the caller stays put
      mount.appendChild(host);
      if (typeof confirmBtn.focus === 'function') confirmBtn.focus();
      if (typeof doc.addEventListener === 'function') doc.addEventListener('keydown', onKey, true);
    });
  }

  // The EM row × of an active program: the row's session carries `meta.program.role === 'em'`.
  function _programEmTarget(event) {
    const target = event && event.target;
    if (!target || typeof target.closest !== 'function') return null;
    if (!target.closest('.close-btn')) return null;
    const row = target.closest('.session-item[data-session-id]');
    if (!row || !row.closest(ACTIVE_LIST_SELECTOR)) return null;
    const id = _str(row.getAttribute('data-session-id')).trim();
    if (!id) return null;
    const session = _sessionOf(id);
    const program = session && session.meta ? session.meta.program : null;
    if (!program || typeof program !== 'object') return null;
    if (_str(program.role).trim() !== PROGRAM_EM_ROLE) return null;
    return { id: id, session: session, program: program };
  }

  // The EM-less program head's close control.
  function _programHeadTarget(event) {
    const target = event && event.target;
    if (!target || typeof target.closest !== 'function') return null;
    const button = target.closest('[data-program-close]');
    if (!button || !button.closest(ACTIVE_LIST_SELECTOR)) return null;
    const programId = _str(button.getAttribute('data-program-close')).trim();
    return programId ? { programId: programId } : null;
  }

  // The EM close that must also close running lanes. `killSession` (public/index.html:30121)
  // always sends the bare `{type:'kill', id}` frame (:30130), so the flagged frame is sent here and the
  // pending entry is set exactly as `killSession` sets it (:30129). Its terminal/row teardown cannot be
  // reached without an index.html change, so the rows go away with the server's own
  // session list; a refusal arrives as the `error` frame the page already handles (:4295-4299), which
  // drops the pending entry and toasts the reason.
  function _sendRunningLanesKill(emId) {
    const send = _pageFn('send');
    if (!send) return;
    const st = _pageState();
    if (st && st.pendingCloseIds && typeof st.pendingCloseIds.set === 'function') st.pendingCloseIds.set(emId, Date.now());
    send({ type: 'kill', id: emId, closeRunningLanes: true });
  }

  // First: a lane whose row names another machine is not closed by the server on the EM's machine,
  // so this client sends its own kill for it, before the EM's. A local lane (no `machine` on its row)
  // rides the server's cascade instead.
  function _killRemoteLanes(model) {
    const kill = _pageFn('killSession');
    if (!kill || !model) return [];
    const emMachine = _str(model.emMachine).trim();
    const sent = [];
    for (const lane of model.live) {
      if (!lane.machine || lane.machine === emMachine) continue;
      kill(lane.id, { skipConfirm: true });
      sent.push(lane.id);
    }
    return sent;
  }

  async function _closeProgramFromEmRow(emId, session, program) {
    const model = _programCloseModel(program && program.id);
    const verdict = await programCloseDialog({
      label: model ? model.label : _titleOf(emId, session),
      running: model ? model.running : [],
      stopped: model ? model.stopped : [],
    });
    if (verdict !== 'close') return;
    _killRemoteLanes(model);
    if (model && model.running.length) {
      _sendRunningLanesKill(emId);
      return;
    }
    const kill = _pageFn('killSession');
    if (kill) kill(emId, { skipConfirm: true });
  }

  // The EM-less head closes every live lane of its program; the last one ends the program
  // server-side.
  async function _closeProgramLanes(programId) {
    const model = _programCloseModel(programId);
    if (!model || !model.live.length) return;
    const verdict = await programCloseDialog({ label: model.label, running: model.running, stopped: model.stopped });
    if (verdict !== 'close') return;
    const kill = _pageFn('killSession');
    if (!kill) return;
    for (const lane of model.live) kill(lane.id, { skipConfirm: true });
  }

  function _onProgramCloseClick(event) {
    const hit = _programEmTarget(event);
    if (!hit) return;
    event.preventDefault();
    event.stopPropagation();
    _closeProgramFromEmRow(hit.id, hit.session, hit.program).catch((error) => {
      console.warn('[program-close] the close ask failed:', error);
    });
  }

  function _onProgramHeadCloseClick(event) {
    const hit = _programHeadTarget(event);
    if (!hit) return;
    event.preventDefault();
    event.stopPropagation();
    _closeProgramLanes(hit.programId).catch((error) => {
      console.warn('[program-close] the close ask failed:', error);
    });
  }

  // Capture phase on the document: `#session-list` is a static element, but the rows inside it are
  // re-rendered constantly, and the EM row's × also carries its own inline handler
  // (public/index.html:27003) -- only a capture-phase ancestor listener runs before it.
  if (typeof document !== 'undefined' && document && typeof document.addEventListener === 'function') {
    document.addEventListener('click', _onProgramCloseClick, true);
    document.addEventListener('click', _onProgramHeadCloseClick, true);
  }

  // The program disclosure (the lanes chip: `toggleProgramLanes`, `_programChipKeydown` and
  // `_setProgramExpanded`) moved to public/js/core/active-session-tree-ui-parts.js, which
  // public/index.html loads immediately BEFORE this file and which publishes those three page globals.
  window.programCloseDialog = programCloseDialog;
  // The group disclosure, the same three globals the group head's chip and the page resolve.
  window.toggleGroupExpanded = toggleGroupExpanded;
  window._groupChipKeydown = _groupChipKeydown;
  window._setGroupExpanded = _setGroupExpanded;
})();
