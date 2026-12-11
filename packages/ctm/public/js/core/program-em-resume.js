//@provides: programEmStateFor, programEmIdFor, openProgramEm
// The EM-less
// program head's reason text and its ONE action. The tree module renders both
// (active-session-tree.js#containerChipHtml); this module owns the predicate and the click.
//
// This module owns `programEmStateFor`, the predicate that decides whether a program's main (EM)
// session is PROVABLY absent, and the click on the `[data-program-resume]` control the tree renders
// beside it. The predicate reads the UNFILTERED `state.sessions` -- the tree is built from the same rows
// after the computer/project/search filters, so `root.em === null` alone can mean "filtered out",
// never "the EM is gone". Nothing here is automatic: one click, one POST to the program-scoped
// door, and the next `sessions` frame replaces the head.
//
// The code below moved VERBATIM out of public/js/core/active-session-tree-ui.js, whose ONE
// top-level IIFE was at its function-size budget (tools/file-size-lint.js); the split is by SIZE, not by
// layer. It is loaded on the same shared core script line of public/index.html, right after
// active-session-tree-ui.js. Its own dependencies are the few page helpers it reads lazily
// (`_pageFn`/`_pageState`) plus `PROGRAM_EM_ROLE`/`ACTIVE_LIST_SELECTOR`/`_str`, copied here so the
// module stands alone; `_pageFn`/`_pageState` deliberately resolve page globals at CALL time.

(function () {
  'use strict';

  // The only session rows this module owns. Everything else in the list is left alone.
  // (Copied verbatim from public/js/core/active-session-tree-ui.js.)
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

  /**
   * Is the program's main session PROVABLY absent? Scans the UNFILTERED
   * `state.sessions` values -- the tree is built from the same rows AFTER the computer/project/search
   * filters, so a row the tree dropped proves nothing -- and says `{absent:true, machine:M}`
   * only when every clause holds:
   *   a. at least one row names the program (`meta.program.id === programId`);
   *   b. no such row is its EM (`meta.program.role === 'em'`);
   *   c. no such row carries a CLAIM stamp (`meta.program.home`): that names the machine the EM lives
   *      on, and its catalog frame arrives separately, so absence cannot be proven here;
   *   d. every such row names the same machine M (`''` = this machine).
   * Anything else -- no rows, a missing page state, an unreadable clause -- is `{absent:false,
   * machine:''}`, so the head keeps today's markup byte for byte.
   */
  function programEmStateFor(programId) {
    const nothing = { absent: false, machine: '' };
    const want = _str(programId).trim();
    if (!want) return nothing;
    const st = _pageState();
    if (!st || !st.sessions || typeof st.sessions.values !== 'function') return nothing;
    let seen = 0;
    let machine = null;
    for (const session of st.sessions.values()) {
      const program = session && session.meta ? session.meta.program : null;
      if (!program || typeof program !== 'object') continue;
      if (_str(program.id).trim() !== want) continue;
      seen += 1;
      if (_str(program.role).trim() === PROGRAM_EM_ROLE) return nothing; // (b) the EM is listed
      if (_str(program.home).trim() !== '') return nothing; // (c) CLAIM: the EM lives elsewhere
      const row = _str(session.meta.machine); // (d) String(meta.machine || '')
      if (machine === null) machine = row;
      else if (machine !== row) return nothing; // mixed machines: not provable
    }
    if (seen === 0) return nothing; // (a)
    return { absent: true, machine: machine };
  }

  // The program's own label, from any row that names it (`meta.program.label`), else the id -- the
  // toast must name the program the owner clicked, and the head's label is not passed to the
  // delegated handler.
  function _programLabelOf(programId) {
    const st = _pageState();
    if (st && st.sessions && typeof st.sessions.values === 'function') {
      for (const session of st.sessions.values()) {
        const program = session && session.meta ? session.meta.program : null;
        if (!program || typeof program !== 'object') continue;
        if (_str(program.id).trim() !== programId) continue;
        const label = _str(program.label).trim();
        if (label) return label;
      }
    }
    return programId;
  }

  // The refusal body is JSON: `{error}` for a launch failure, `{message}` for a typed refusal.
  // A body that is not JSON (a proxy error page) is not a reason to lose the failure -- it falls back
  // to the caller's own text.
  async function _resumeRefusalText(response) {
    if (!response || typeof response.json !== 'function') return '';
    try {
      const body = await response.json();
      return _str(body && (body.error || body.message)).trim();
    } catch (error) {
      /* expected: a non-JSON refusal body -- the caller shows its own 'could not resume' */
      return '';
    }
  }

  // The control, read exactly like the close control above.
  function _programResumeTarget(event) {
    const target = event && event.target;
    if (!target || typeof target.closest !== 'function') return null;
    const button = target.closest('[data-program-resume]');
    if (!button || !button.closest(ACTIVE_LIST_SELECTOR)) return null;
    const programId = _str(button.getAttribute('data-program-resume')).trim();
    if (!programId) return null;
    return { button: button, programId: programId, machine: _str(button.getAttribute('data-program-machine')).trim() };
  }

  /**
   * The ONE action: POST the program-scoped door on the machine that
   * owns the program, then let the next `sessions` frame replace the head with the relaunched EM. The
   * click never toggles the chip and never opens a confirm -- a resume is non-destructive and is never
   * automatic or retried. A refusal is the toast, in the program's own name.
   */
  async function _onProgramResumeClick(event) {
    const hit = _programResumeTarget(event);
    if (!hit) return;
    event.preventDefault();
    event.stopPropagation();
    if (hit.button.disabled === true) return; // already in flight: one click, one POST
    const P = hit.programId;
    const M = hit.machine;
    const label = _programLabelOf(P);
    hit.button.disabled = true;
    hit.button.textContent = 'Resuming…';
    let failure = '';
    try {
      const fetchFn = _pageFn('fetch');
      if (!fetchFn) throw new Error('could not resume');
      const url = '/api/programs/' + encodeURIComponent(P) + '/em/resume'
        + (M ? '?machine=' + encodeURIComponent(M) : '');
      const response = await fetchFn(url, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
      });
      if (!response || response.ok !== true) failure = (await _resumeRefusalText(response)) || 'could not resume';
    } catch (error) {
      /* expected: an unreachable resume door is reported to the owner as the toast below */
      failure = 'could not resume';
    }
    if (!failure) return; // 2xx: the next sessions frame brings the EM row back and the head is gone
    const toastFn = _pageFn('toast');
    if (toastFn) {
      toastFn('"' + label + '": ' + failure, {
        type: 'error', title: 'Could not resume the main session', key: 'program-em-resume-' + P,
      });
    }
    hit.button.disabled = false;
    hit.button.textContent = 'Resume';
  }

  // Capture phase on the document: the EM row's x carries its own inline handler
  // (public/index.html:27003) -- only a capture-phase ancestor listener runs before it.
  if (typeof document !== 'undefined' && document && typeof document.addEventListener === 'function') {
    document.addEventListener('click', _onProgramResumeClick, true);
  }

  // ── The EM-less head is a DOOR ───────────────────────────────────────────────────────
  //
  // `programEmIdFor` is the id resolution; `openProgramEm` is the click. The head carries the program
  // id in its inline `onclick` and the EM id in `data-program-em-id`, so a click or Enter/Space opens
  // the main session even when its row is not among the rows the tree was built from.

  const PROGRAM_EM_OPEN_WAIT_MS = 10000;
  // One pending open per program: a second click while a request is in flight never asks again.
  const _pendingProgramEmOpen = new Map();

  // The program a row's own stamp names, read off the two shapes the client holds: a `[id, session]`
  // pair's session, or a bare row. `session.meta.program` then `row.program` -- the same rule the tree
  // and `_phoneProgramOf` use. Null for a row with no stamp.
  function _programOfEntry(entry) {
    const session = Array.isArray(entry) ? entry[1] : entry;
    if (!session || typeof session !== 'object') return null;
    const stamped = (session.meta && typeof session.meta === 'object' && session.meta.program)
      ? session.meta.program
      : session.program;
    return stamped && typeof stamped === 'object' ? stamped : null;
  }

  /**
   * The EM id a program's own rows name (`program.emSessionId` stamp every
   * member row carries): the FIRST non-empty id among rows of `programId`. `entries` is `[id, session]`
   * pairs or bare rows (a mixed list is accepted). Returns '' when no row names the program with a
   * non-empty id. Never throws.
   */
  function programEmIdFor(programId, entries) {
    const want = _str(programId).trim();
    if (!want) return '';
    const list = Array.isArray(entries) ? entries : [];
    for (const entry of list) {
      const program = _programOfEntry(entry);
      if (!program) continue;
      if (_str(program.id).trim() !== want) continue;
      const id = _str(program.emSessionId).trim();
      if (id) return id;
    }
    return '';
  }

  function _defaultTimers() {
    return {
      setTimeout: (fn, ms) => setTimeout(fn, ms),
      clearTimeout: (handle) => clearTimeout(handle),
      setInterval: (fn, ms) => setInterval(fn, ms),
      clearInterval: (handle) => clearInterval(handle),
    };
  }

  // The request: the client's ONE list request over the existing socket (public/index.html:4483
  // `ws.send(JSON.stringify({ type: 'list' }))`). Reused verbatim -- no new route, no new socket.
  function _requestSessionList() {
    const st = _pageState();
    const ws = st && st.ws;
    if (!ws || typeof ws.send !== 'function') return;
    try {
      ws.send(JSON.stringify({ type: 'list' }));
    } catch (error) {
      /* expected: a closing/closed socket must not break the door */
    }
  }

  // The browser publishes no session-frame event, so the default watcher re-checks the ONE map the
  // frames mutate (`state.sessions`) on a short tick; `openProgramEm` owns the 10 s deadline itself.
  function _subscribeSessionFrames(check, timers) {
    const handle = timers.setInterval(check, 200);
    return () => timers.clearInterval(handle);
  }

  /**
   * Open a program's main (EM) session from its EM-less head. Returns
   * `'opened'` (the id was in the session map; `sessionItemClick(emId, event)` ran), `'requested'`
   * (the id was absent: one fresh list was asked for and the arriving frames are watched for up to
   * `PROGRAM_EM_OPEN_WAIT_MS`), or `'none'` (no id known). The `deps` seam is injectable for tests:
   * `state`/`sessions` (the map), `entries`, `click`, `request`, `subscribe`, `timers`; every default
   * resolves a page global. Only one pending open per program, and a pending open is never asked for
   * twice.
   */
  function openProgramEm(programId, event, deps) {
    const d = deps && typeof deps === 'object' ? deps : {};
    const want = _str(programId).trim();
    if (!want) return 'none';
    // The head's inline onclick sits on `.session-item.program-head`, which CONTAINS the lanes chip
    // and the close ×/Resume controls. A click on one of those bubbles up to the head; it is theirs, never
    // the door's -- bail before doing anything (no click, no request).
    if (event && event.target && typeof event.target.closest === 'function' && _isProgramHeadControl(event.target)) return 'none';
    const state = d.state !== undefined ? d.state : _pageState();
    const sessions = d.sessions || (state && state.sessions) || null;
    const entries = Array.isArray(d.entries)
      ? d.entries
      : (sessions && typeof sessions.entries === 'function' ? Array.from(sessions.entries()) : []);
    const emId = programEmIdFor(want, entries);
    if (!emId) return 'none';
    const click = typeof d.click === 'function' ? d.click : _pageFn('sessionItemClick');
    const mapOf = () => (d.sessions !== undefined ? d.sessions : ((d.state !== undefined ? d.state : _pageState()) || {}).sessions);
    const present = () => {
      const map = mapOf();
      return !!(map && typeof map.has === 'function' && map.has(emId));
    };
    if (present()) {
      if (typeof click === 'function') click(emId, event);
      return 'opened';
    }
    if (_pendingProgramEmOpen.has(want)) return 'requested';
    const timers = d.timers || _defaultTimers();
    const request = typeof d.request === 'function' ? d.request : _requestSessionList;
    const subscribe = typeof d.subscribe === 'function' ? d.subscribe : _subscribeSessionFrames;
    const pending = { emId: emId };
    _pendingProgramEmOpen.set(want, pending);
    const finish = () => {
      if (_pendingProgramEmOpen.get(want) !== pending) return;
      _pendingProgramEmOpen.delete(want);
      if (pending.timer != null) timers.clearTimeout(pending.timer);
      if (typeof pending.unsubscribe === 'function') pending.unsubscribe();
    };
    const openIfArrived = () => {
      if (!present()) return false;
      if (typeof click === 'function') click(emId, event);
      finish();
      return true;
    };
    pending.unsubscribe = subscribe(openIfArrived, timers);
    pending.timer = timers.setTimeout(finish, PROGRAM_EM_OPEN_WAIT_MS);
    try {
      request(emId);
    } catch (error) {
      /* expected: an unreachable socket must not break the door */
    }
    return 'requested';
  }

  // A `role="button" tabindex="0"` div does not fire `click` from the keyboard, so the head's
  // Enter/Space is handled here, in capture, before the browser's own default. A press on one of the
  // head's OWN controls (the lanes chip, Resume, the close ×) is theirs, never the door's.
  function _isProgramHeadControl(target) {
    return !!(target && typeof target.closest === 'function'
      && target.closest('.program-lanes-chip, .program-close-btn, .program-resume-btn'));
  }

  function _onProgramHeadKeydown(event) {
    if (!event || !event.key) return;
    if (event.key !== 'Enter' && event.key !== ' ' && event.key !== 'Spacebar') return;
    const target = event.target;
    if (!target || typeof target.closest !== 'function') return;
    if (_isProgramHeadControl(target)) return;
    const head = target.closest('[data-program-em-id]');
    if (!head || !head.closest(ACTIVE_LIST_SELECTOR)) return;
    const wrapper = head.closest('[data-program-id]');
    const programId = wrapper ? _str(wrapper.getAttribute('data-program-id')).trim() : '';
    if (!programId) return;
    event.preventDefault();
    event.stopPropagation();
    openProgramEm(programId, event);
  }

  if (typeof document !== 'undefined' && document && typeof document.addEventListener === 'function') {
    document.addEventListener('keydown', _onProgramHeadKeydown, true);
  }

  // The tree module resolves this page global to decide whether the head says why.
  // The door globals are what index.html's inline `onclick`/`programEmIdFor` call; the module.exports
  // half is the same API for a node test (this IIFE never touches `window` under node).
  const api = { programEmStateFor, programEmIdFor, openProgramEm, PROGRAM_EM_OPEN_WAIT_MS };
  if (typeof window !== 'undefined' && window) {
    window.programEmStateFor = programEmStateFor;
    window.programEmIdFor = programEmIdFor;
    window.openProgramEm = openProgramEm;
    window.PROGRAM_EM_OPEN_WAIT_MS = PROGRAM_EM_OPEN_WAIT_MS;
  }
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
