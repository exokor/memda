/* Inactive-session cleanup dialog.

   Loaded as a plain script in the CTM page: the opener click listener is installed
   at parse time, and window._ctmState is read only inside the click handler, so the
   script is safe to load before the app state exists. No globals are exported. */
(function () {
  'use strict';

  var DAYS_KEY = 'ctm.sessionCleanup.days';
  /* One days input; 0 = any age (server "all"), nothing saved = 0. */
  var DEFAULT_DAYS = 0;
  var MIN_DAYS = 0;
  var MAX_DAYS = 3650;
  var Fleet = window.SessionCleanupFleet;
  var sourcesTask = null;
  var DAY_MS = 86400000;
  var INVALID_TEXT = 'Enter a whole number from 0 to 3650.';
  var PERMISSION_TEXT = 'Permission needed. Complete authentication and try again.';
  var UNAVAILABLE_TEXT = 'Could not load inactive sessions. Refresh the preview to try again.';
  var UNCONFIRMED_TEXT = 'Could not confirm cleanup. Refresh the preview before trying again.';
  /* Server reason taxonomy, verbatim keys; unknown reasons fall through humanReason(). */
  var REASONS = reasonsTable();


  var dialog = null;
  var els = null;
  var preview = null;   /* last rendered preview payload, or null */
  var epoch = 0;        /* monotonic request generation; older responses are ignored */
  var loading = false;
  var busy = false;

  function reasonsTable() {
    return {
      missing: 'This session is already closed.',
      stale: 'Activity changed since this preview. Kept open.',
      protected: 'Kept open: the session is working, pinned, or currently viewed.',
      recovery_pending: 'Kept open: the session needs a safety check before closing.',
      close_failed: 'The session could not be closed. Refresh the preview.',
      close_unconfirmed: 'Could not confirm the close. Refresh the preview before retrying.',
      close_not_accepted: 'The session did not accept the close request. Refresh the preview.'
    };
  }

  /* Static shell only: every session-derived field is written with textContent. */
  function templateHtml() {
    return [
      `<div class='session-cleanup-head'>`,
      `<h2 id='session-cleanup-title' class='session-cleanup-title'>Clean up sessions</h2>`,
      `<span id='session-cleanup-scope' class='session-cleanup-scope'>This computer</span>`,
      `<button type='button' id='session-cleanup-top-close' class='session-cleanup-icon' aria-label='Close cleanup dialog'>&times;</button>`,
      `</div>`,
      `<div class='session-cleanup-body'>`,
      `<p class='session-cleanup-subtitle'>Review sessions to close. Working and protected sessions are kept.</p>`,
      `<div class='session-cleanup-filterbar'>`,
      `<select id='session-cleanup-computer' class='session-cleanup-computer' aria-label='Computer'><option value='*'>All computers</option><option value=''>This computer</option></select>`,
      `<span id='session-cleanup-threshold' class='session-cleanup-days-group'>`,
      `<label class='session-cleanup-days-label' for='session-cleanup-days'>Inactive for</label>`,
      `<input id='session-cleanup-days' class='session-cleanup-days' type='number' inputmode='numeric' min='0' max='3650' step='1' value='0' aria-label='Inactive days'>`,
      `<span class='session-cleanup-unit'>days</span>`,
      `<span id='session-cleanup-age-hint' class='session-cleanup-age-hint' hidden>0 = any age</span>`,
      `</span>`,
      `</div>`,
      `<p id='session-cleanup-fleet-status' class='session-cleanup-fleet-status' role='status' aria-live='polite'></p>`,
      `<div class='session-cleanup-search-row'>`,
      `<input id='session-cleanup-search' class='session-cleanup-search-input' type='search' maxlength='256' autocomplete='off' spellcheck='false' aria-label='Search sessions' placeholder='Search name, path, branch or session ID…'>`,
      `<button id='session-cleanup-search-clear' class='session-cleanup-search-clear' type='button' aria-label='Clear search'>&times;</button>`,
      `</div>`,
      `<div class='session-cleanup-listwrap'>`,
      `<div class='session-cleanup-listhead' id='session-cleanup-list-head'>`,
      `<input type='checkbox' id='session-cleanup-select-all' class='session-cleanup-row-select'>`,
      `<label class='session-cleanup-selectall' for='session-cleanup-select-all'><span id='session-cleanup-select-all-text'>Select all</span></label>`,
      `<span id='session-cleanup-count' class='session-cleanup-count'></span>`,
      `<span id='session-cleanup-selected' class='session-cleanup-selected' aria-live='polite'>0 selected</span>`,
      `</div>`,
      `<ul class='session-cleanup-list' id='session-cleanup-list'></ul>`,
      `</div>`,
      `<p id='session-cleanup-message' class='session-cleanup-message' role='status' aria-live='polite'></p>`,
      `<p class='session-cleanup-note'><span id='session-cleanup-protected'></span><span class='session-cleanup-note-text'>Conversation history stays in Recent Sessions. Sessions kept for active work or safety checks are not closed.</span></p>`,
      `<p class='session-cleanup-summary' id='session-cleanup-summary' hidden></p>`,
      `<ul class='session-cleanup-detail' id='session-cleanup-detail' hidden></ul>`,
      `</div>`,
      `<div class='session-cleanup-foot'>`,
      `<button type='button' id='session-cleanup-refresh' class='session-cleanup-btn'>Refresh preview</button>`,
      `<button type='button' id='session-cleanup-cancel' class='session-cleanup-btn'>Cancel</button>`,
      `<button type='button' id='session-cleanup-confirm' class='session-cleanup-btn session-cleanup-primary' disabled>Close sessions</button>`,
      `</div>`
    ].join('');
  }

  function isCount(value) {
    return typeof value === 'number' && isFinite(value) && value >= 0 && value % 1 === 0;
  }

  function knownAgentType(agentType) {
    return typeof agentType === 'string' && !!agentType && typeof AGENT_LABELS === 'object' && AGENT_LABELS !== null &&
      Object.prototype.hasOwnProperty.call(AGENT_LABELS, agentType);
  }

  function agentLabelFor(agentType) {
    if (knownAgentType(agentType)) return String(AGENT_LABELS[agentType]);
    return 'Unknown agent';
  }

  function providerIconFor(agentType) {
    if (typeof providerIconSvg !== 'function') return null;
    const svg = providerIconSvg(knownAgentType(agentType) ? agentType : 'unknown', 16);
    if (!svg) return null;
    const wrap = document.createElement('span');
    wrap.className = 'session-cleanup-row-icon wt-part';
    wrap.setAttribute('aria-hidden', 'true');
    // Only the internal icon helper, called with an allowlisted agent, supplies HTML.
    wrap.innerHTML = svg;
    return wrap;
  }

  function machineNameFor(presentation) {
    const machine = presentation && presentation.machine;
    if (machine && typeof machine.name === 'string' && machine.name) return machine.name;
    return 'This computer';
  }

  function snapshotTitle(workspace) {
    const parts = [];
    if (workspace && workspace.collectedAt) parts.push('snapshot ' + workspace.collectedAt);
    if (workspace && workspace.untrackedState) parts.push('untracked: ' + workspace.untrackedState);
    return parts.length ? parts.join(' · ') : 'Snapshot time unavailable';
  }

  function countBadge(text, title) {
    const el = document.createElement('span');
    el.className = 'session-cleanup-row-badge worktree-attn-badge';
    el.textContent = text;
    el.title = title;
    el.setAttribute('aria-label', title);
    return el;
  }

  function statusText(text, title) {
    const el = document.createElement('span');
    el.className = 'session-cleanup-row-git wt-part';
    el.textContent = text;
    el.title = title;
    return el;
  }

  /* The query is carried for RENDERING only: it never travels to the
     server, so the preview body stays { days } or { mode: 'all' }. The mode is a
     pure function of the one days input: 0 is "all", n >= 1 is "inactive". */
  function currentFilter() {
    const query = els.search.value.trim();
    const computer = els.computer.value;
    const days = currentDays();
    if (days === 0) return { mode: 'all', days: null, query: query, computer: computer };
    if (typeof days === 'number' && isFinite(days) && days >= 1) return { mode: 'inactive', days: days, query: query, computer: computer };
    return null;
  }

  function filterBody(filter) {
    if (filter.mode === 'all') return { mode: 'all' };
    return { days: filter.days };
  }

  function currentQuery() {
    return els.search.value.trim();
  }

  /* the fields a preview row carries on its own. Used only when the browser
     holds no session under that id and owner (a box row the hub has not mirrored). */
  function rowFields(row) {
    const presentation = row && row.presentation ? row.presentation : null;
    const workspace = presentation ? presentation.workspace : null;
    const branch = workspace ? workspace.branch : null;
    return {
      label: row ? row.label : '',
      title: presentation ? presentation.title : undefined,
      branch: branch ? (branch.display || branch.ref) : undefined,
      project: row ? row.cwd : '',
      agentType: presentation ? presentation.agentType : undefined,
    };
  }

  /* the ONE predicate. A row whose session is in this browser is matched with
     the exact call the Active Sessions list makes; anything else falls back to the
same predicate over the row's own fields — never a second matcher. */
  function rowMatches(row, query) {
    if (!row) return false;
    const sessions = window._ctmState && window._ctmState.sessions ? window._ctmState.sessions : null;
    const session = sessions ? sessions.get(row.id) : undefined;
    const owner = typeof row.owner === 'string' ? row.owner : '';
    const active = window.CTMActiveSessionSearch;
    if (session && active && clientOwner(session) === owner) return active.matches(row.id, session, query);
    const Search = window.SessionSearchUtils;
    if (!Search || typeof Search.activeSessionMatchesQuery !== 'function') return false;
    return Search.activeSessionMatchesQuery(rowFields(row), query);
  }

  function previewCandidates() {
    return preview && Array.isArray(preview.candidates) ? preview.candidates : [];
  }

  function previewKept() {
    return preview && Array.isArray(preview.kept) ? preview.kept : [];
  }

  /* The rows the search shows: the preview page filtered in the browser. */
  function displayedCandidates() {
    const rows = previewCandidates();
    const query = currentQuery();
    if (!query) return rows;
    return rows.filter(function (row) { return rowMatches(row, query); });
  }

  function matchingKept() {
    const query = currentQuery();
    if (!query) return [];
    return previewKept().filter(function (row) { return rowMatches(row, query); });
  }

  /* counts per reason for the current search, zero-count reasons omitted.
     The "active in the last N days" reason only exists when an age cut does:
mode all (days null) never reports it. */
  function keptMessage(matches, days) {
    const hasAgeCut = typeof days === 'number' && isFinite(days);
    let recent = 0;
    let protectedRows = 0;
    let unreadable = 0;
    let other = 0;
    matches.forEach(function (row) {
      const reason = row && row.reason;
      if (reason === 'recent') recent += 1;
      else if (reason === 'protected') protectedRows += 1;
      else if (reason === 'unreadable') unreadable += 1;
      else other += 1;
    });
    const parts = [];
    if (recent && hasAgeCut) {
      parts.push(recent + ' active in the last ' + days + (days === 1 ? ' day' : ' days'));
    }
    if (protectedRows) parts.push(protectedRows + ' working, pinned or open');
    if (unreadable) parts.push(unreadable + ' needing a safety check');
    if (other) parts.push(other + ' kept for another reason');
    const total = matches.length;
    const head = 'Nothing to close matches “' + currentQuery() + '”. ' + total +
      (total === 1 ? ' matching session is' : ' matching sessions are') + ' kept';
    return parts.length ? head + ': ' + parts.join(', ') + '.' : head + '.';
  }

  function normalizePresentation(raw) {
    if (!isPlainObject(raw)) return null;
    const presentation = {};
    presentation.agentType = typeof raw.agentType === 'string' && raw.agentType ? raw.agentType : null;

    const machine = raw.machine;
    presentation.machine = isPlainObject(machine) ? {
      id: typeof machine.id === 'string' && machine.id ? machine.id : null,
      name: typeof machine.name === 'string' ? machine.name : ''
    } : null;

    const workspace = raw.workspace;
    if (!isPlainObject(workspace)) {
      presentation.workspace = null;
      return presentation;
    }

    const rawBranch = workspace.branch;
    const branch = isPlainObject(rawBranch) ? {
      ref: typeof rawBranch.ref === 'string' ? rawBranch.ref : '',
      display: typeof rawBranch.display === 'string' ? rawBranch.display : '',
      label: typeof rawBranch.label === 'string' ? rawBranch.label : ''
    } : null;

    const KINDS = ['patches', 'merge-content', 'none', 'checking', 'unknown', 'unavailable'];
    const rawComparison = workspace.comparison;
    let comparison = null;
    if (isPlainObject(rawComparison) && KINDS.indexOf(rawComparison.kind) !== -1) {
      comparison = { kind: rawComparison.kind };
      if (isCount(rawComparison.count)) comparison.count = rawComparison.count;
      if (typeof rawComparison.baseRef === 'string' && rawComparison.baseRef) comparison.baseRef = rawComparison.baseRef;
      if (typeof rawComparison.label === 'string' && rawComparison.label) comparison.label = rawComparison.label;
    }

    presentation.workspace = {
      state: ['known', 'checking', 'unknown', 'unavailable'].includes(workspace.state) ? workspace.state : 'unavailable',
      freshness: typeof workspace.freshness === 'string' ? workspace.freshness : null,
      matching: workspace.matching === true ? true : (workspace.matching === false ? false : null),
      branch: branch,
      trackedDirtyPaths: isCount(workspace.trackedDirtyPaths) ? workspace.trackedDirtyPaths : null,
      comparison: comparison,
      collectedAt: typeof workspace.collectedAt === 'string' && isFinite(Date.parse(workspace.collectedAt)) ? workspace.collectedAt : null,
      untrackedState: typeof workspace.untrackedState === 'string' ? workspace.untrackedState : null
    };
    return presentation;
  }

  function renderRowContext(item) {
    const presentation = item && item.presentation ? item.presentation : null;
    const workspace = presentation ? presentation.workspace : null;
    const context = document.createElement('span');
    context.className = 'session-cleanup-row-context';

    const agent = document.createElement('span');
    agent.className = 'session-cleanup-row-agent wt-part';
    agent.textContent = agentLabelFor(presentation ? presentation.agentType : null);
    context.appendChild(agent);

    const machine = document.createElement('span');
    machine.className = 'machine-chip wt-part';
    machine.textContent = machineNameFor(presentation);
    machine.title = machine.textContent;
    context.appendChild(machine);

    const branch = workspace ? workspace.branch : null;
    if (branch && (branch.display || branch.ref || branch.label)) {
      const branchEl = document.createElement('span');
      branchEl.className = 'session-cleanup-row-branch branch-badge wt-part';
      branchEl.textContent = branch.display || branch.ref;
      branchEl.title = [branch.label, branch.ref].filter(function (part) { return !!part; }).join(' · ');
      if (branchEl.textContent) context.appendChild(branchEl);
    }

    const trusted = !!workspace && workspace.matching === true && workspace.freshness === 'fresh' &&
      workspace.state !== 'unavailable' && workspace.state !== 'checking';

    if (!trusted) {
      const checking = !!workspace && workspace.state === 'checking';
      context.appendChild(statusText(checking ? 'Git status checking' : 'Git status unavailable', snapshotTitle(workspace)));
      return context;
    }

    const tracked = workspace.trackedDirtyPaths;
    if (isCount(tracked)) context.appendChild(countBadge('✎' + tracked, tracked + ' tracked changed files · ' + snapshotTitle(workspace)));

    const comparison = workspace.comparison;
    // The count chip's title comes from the ONE helper, so it names head, base and
    // repo (and where it last worked, for a foreign checkout) instead of saying "relative to base".
    const countTitleFor = function (count) {
      const repoRoot = comparison.repoRoot || null;
      const ownRepoRoot = workspace.ownRepoRoot || null;
      return window.CTMGitCountText.title({
        n: count, head: { branch: workspace.branch && workspace.branch.ref, oid: workspace.headOid },
        base: comparison.baseRef, repoRoot,
        foreignOf: ownRepoRoot && repoRoot && ownRepoRoot !== repoRoot ? ownRepoRoot : null,
        patchEquivalence: comparison.patchEquivalence,
      });
    };
    if (comparison && comparison.kind === 'patches' && isCount(comparison.count)) {
      context.appendChild(countBadge('↑' + comparison.count, countTitleFor(comparison.count) + ' · ' + snapshotTitle(workspace)));
    } else if (comparison && comparison.kind === 'merge-content') {
      context.appendChild(countBadge('◆', 'merge content differences'));
    } else if (comparison && comparison.kind === 'none') {
      // exception: the cleanup panel's explicit "0 … relative to <base>" row states its base.
      context.appendChild(countBadge('↑0', countTitleFor(0) + ' · ' + snapshotTitle(workspace)));
    } else {
      context.appendChild(statusText('Comparison unknown', 'comparison information unavailable'));
    }

    if (!isCount(tracked)) context.appendChild(statusText('Tracked changes unknown', 'tracked changes not available'));
    return context;
  }

  function isValidDays(value) {
    return typeof value === 'number' && isFinite(value) && Math.floor(value) === value && value >= MIN_DAYS && value <= MAX_DAYS;
  }

  function parseDays(raw) {
    if (typeof raw !== 'string' || !/^[0-9]+$/.test(raw.trim())) return null;
    var value = Number(raw.trim());
    return isValidDays(value) ? value : null;
  }

  function currentDays() { return parseDays(els.days.value); }

  function readSavedDays() {
    try {
      var saved = parseDays(window.localStorage.getItem(DAYS_KEY));
      if (saved !== null) return saved;
    } catch (err) {
      /* Storage can be unavailable (private mode, blocked state); the default applies. */
      return DEFAULT_DAYS;
    }
    return DEFAULT_DAYS;
  }

  function saveDays(days) {
    try {
      window.localStorage.setItem(DAYS_KEY, String(days));
    } catch (err) {
      /* expected: localStorage may be blocked; the in-memory setting still works */
    }
  }

  function setMessage(text) { els.message.textContent = text === undefined ? '' : String(text); }

  function setSummary(text) { els.summary.textContent = text; els.summary.hidden = !text; }

  function rowBoxes() {
    return Array.prototype.slice.call(els.list.querySelectorAll('input[data-session-cleanup-select]'));
  }

  function checkedBoxes() { return rowBoxes().filter(function (box) { return box.checked; }); }

  function ageDays(atMs) {
    var value = Number(atMs);
    if (!isFinite(value)) return null;
    return Math.max(0, Math.floor((Date.now() - value) / DAY_MS));
  }

  function describeAge(item) {
    var days = ageDays(item.atMs);
    if (days === null) return 'Unknown age';
    var unit = days === 1 ? ' day' : ' days';
    return item.source === 'createdAt' ? 'Created ' + days + unit + ' ago' : 'Inactive ' + days + unit;
  }

  function describeTimestamp(atMs) {
    var value = Number(atMs);
    return isFinite(value) ? new Date(value).toLocaleString() : 'Unknown time';
  }

  function labelFor(id) {
    var wanted = String(id);
    if (!preview) return wanted;
    for (var i = 0; i < preview.candidates.length; i += 1) {
      if (Fleet.key(preview.candidates[i]) === wanted) return (preview.candidates[i].label || wanted) + ' · ' + preview.candidates[i].ownerName;
    }
    return wanted;
  }

  function humanReason(reason) {
    var key = String(reason === undefined || reason === null ? '' : reason).toLowerCase();
    return REASONS[key] || 'Could not close this session.';
  }

  function renderControls() {
    if (!dialog) return;
    const boxes = rowBoxes();
    let checked = 0;
    for (let i = 0; i < boxes.length; i++) {
      if (boxes[i].checked) checked++;
    }

    const filter = currentFilter();
    /* The freshness test is about the FETCH (mode, days, computer). The browser
applies the search text itself, so it is not part of freshness. */
    const fresh = !!preview && preview.stale !== true && !!filter && preview.scopeKey === filter.computer;
    const displayed = displayedCandidates();
    const freshRows = !!fresh && displayed.length > 0;
    const busyNow = !!busy;

    els.selectAll.disabled = !freshRows || busyNow;
    els.selectAll.checked = !!(freshRows && boxes.length > 0 && checked === boxes.length);
    els.selectAll.indeterminate = checked > 0 && checked < boxes.length;

    els.selected.textContent = checked + ' selected';
    els.count.textContent = freshRows ? displayed.length + ' to close' : '';
    els.count.hidden = !freshRows;
    els.selectAllText.textContent = preview && preview.truncated ? 'Select shown' : 'Select all';

    els.confirm.disabled = !(filter && fresh && !loading && !busyNow && checked > 0);
    if (checked === 0) {
      els.confirm.textContent = 'Close sessions';
    } else if (checked === 1) {
      els.confirm.textContent = 'Close 1 session';
    } else {
      els.confirm.textContent = 'Close ' + checked + ' sessions';
    }

    els.computer.disabled = busyNow;
    els.search.disabled = busyNow;
    els.searchClear.disabled = busyNow || !els.search.value;
    els.days.disabled = busyNow;
    els.refresh.disabled = busyNow;
    els.cancel.disabled = busyNow;
    els.topClose.disabled = busyNow;
    els.scope.textContent = els.computer.selectedOptions.length ? els.computer.selectedOptions[0].textContent : 'All computers';
    els.scope.title = els.scope.textContent;

    /* the hint explains the one number input, and only while it reads 0. */
    els.hint.hidden = currentDays() !== 0;

    for (let i = 0; i < boxes.length; i++) {
      boxes[i].disabled = busyNow || !fresh;
    }
  }

  function clearRows() { els.list.textContent = ''; renderControls(); }

  function renderRows(candidates) {
    clearRows();
    const list = Array.isArray(candidates) ? candidates : [];
    for (let i = 0; i < list.length; i++) {
      const item = list[i];
      const presentation = item.presentation || null;
      const agent = agentLabelFor(presentation ? presentation.agentType : null);
      const machine = machineNameFor(presentation);

      const row = document.createElement('li');
      row.className = 'session-cleanup-row';
      row.setAttribute('data-session-row', item.id);
      row.setAttribute('data-session-owner', item.owner);
      row.title = describeTimestamp(item.atMs);

      const main = document.createElement('label');
      main.className = 'session-cleanup-row-main';

      const box = document.createElement('input');
      box.type = 'checkbox';
      box.className = 'session-cleanup-row-select';
      box.setAttribute('data-session-cleanup-select', item.id);
      box.setAttribute('data-session-cleanup-owner', item.owner);
      box.checked = false;
      box.title = item.label + ' — ' + agent + ' on ' + machine;
      box.setAttribute('aria-label', box.title);
      box.addEventListener('change', renderControls);

      const title = document.createElement('span');
      title.className = 'session-cleanup-row-title';
      title.title = item.label;
      const icon = providerIconFor(presentation ? presentation.agentType : null);
      if (icon) title.appendChild(icon);
      title.appendChild(document.createTextNode(item.label));

      const cwd = document.createElement('span');
      cwd.className = 'session-cleanup-row-cwd';
      cwd.textContent = item.cwd;
      cwd.title = item.cwd;

      const age = document.createElement('span');
      age.className = 'session-cleanup-row-age';
      age.textContent = describeAge(item);

      main.appendChild(box);
      main.appendChild(title);
      main.appendChild(renderRowContext(item));
      main.appendChild(cwd);
      main.appendChild(age);
      row.appendChild(main);
      els.list.appendChild(row);
    }
    renderControls();
  }

  function previewMessage(rows, matches) {
    var count = rows.length;
    if (count === 0) {
      if (!currentQuery()) return 'No sessions to clean up.';
      /* never claim "no match" while a kept session matches the search. */
      return matches.length ? keptMessage(matches, preview ? preview.days : null) : 'No sessions match your search.';
    }
    var text = count + ' matching';
    if (preview && preview.truncated) {
      text += '. Showing the oldest ' + count + ' of ' + preview.total + ' sessions. Review again after closing.';
    }
    return text;
  }

  /* Kept sessions are not only working/pinned/viewed: unknown status, worker or
     draft exclusions are protected too, so the caption stays general. */
  function protectedCaption(count) {
    if (!count) return '';
    return count + (count === 1 ? ' session is' : ' sessions are') + ' kept for active work or safety checks.';
  }

  function renderPreview() {
    const rows = displayedCandidates();
    const matches = matchingKept();
    renderRows(rows);
    setMessage(previewMessage(rows, matches));
    els.protected.textContent = protectedCaption(preview ? preview.protectedCount : 0);
    renderControls();
  }

  /* Re-render the rows already in hand. A fetch in flight owns the message until it
     lands, so a keystroke never blanks it. */
  function refreshRows() {
    if (!preview) return;
    renderPreview();
  }

  function clearSearch() {
    els.search.value = '';
    refreshRows();
    els.search.focus();
  }

  var MAX_CANDIDATES = 200;

  function isPlainObject(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value);
  }

  /* Throws on anything that is not a complete, well-formed preview payload, so a
     malformed 200 is reported as unavailable instead of as an empty success.
     Rows are copied field-for-field: no id is synthesised, no timestamp is
     invented, no source is aliased. */
  function normalizePreview(data, filter) {
    if (!isPlainObject(data)) throw new Error('session cleanup: malformed preview payload');
    if (!filter || (filter.mode !== 'all' && filter.mode !== 'inactive')) throw new Error('session cleanup: missing filter');

    const query = data.query === undefined ? '' : data.query;

    if (data.mode === undefined) {
      if (filter.mode !== 'inactive') throw new Error('session cleanup: preview mode missing');
    } else if (data.mode === null || data.mode !== filter.mode) {
      throw new Error('session cleanup: preview mode mismatch');
    }

    if (filter.mode === 'all') {
      if (data.days !== null) throw new Error('session cleanup: all-mode preview must carry days null');
    } else if (data.days !== filter.days) {
      throw new Error('session cleanup: preview days mismatch');
    }

    if (!Array.isArray(data.candidates)) throw new Error('session cleanup: preview candidates missing');
    if (data.candidates.length > MAX_CANDIDATES) throw new Error('session cleanup: too many candidates');

    const seen = new Set();
    const candidates = [];
    for (let i = 0; i < data.candidates.length; i++) {
      const row = data.candidates[i];
      if (!isPlainObject(row)) throw new Error('session cleanup: malformed candidate');
      if (typeof row.id !== 'string' || !row.id) throw new Error('session cleanup: candidate id missing');
      if (typeof row.atMs !== 'number' || !isFinite(row.atMs) || row.atMs <= 0) throw new Error('session cleanup: candidate timestamp missing');
      if (seen.has(row.id)) throw new Error('session cleanup: duplicate candidate id');
      seen.add(row.id);
      candidates.push({
        id: row.id,
        label: typeof row.label === 'string' && row.label ? row.label : row.id,
        cwd: typeof row.cwd === 'string' ? row.cwd : '',
        atMs: row.atMs,
        source: row.source,
        presentation: normalizePresentation(row.presentation)
      });
    }

    /* Kept rows. A box on an older build sends none: that is an empty list
       not a malformed payload, so its candidates still render. */
    const kept = [];
    if (data.kept !== undefined) {
      if (!Array.isArray(data.kept)) throw new Error('session cleanup: preview kept missing');
      if (data.kept.length > MAX_CANDIDATES) throw new Error('session cleanup: too many kept rows');
      for (let i = 0; i < data.kept.length; i++) {
        const row = data.kept[i];
        if (!isPlainObject(row)) throw new Error('session cleanup: malformed kept row');
        if (typeof row.id !== 'string' || !row.id) throw new Error('session cleanup: kept id missing');
        if (typeof row.reason !== 'string' || !row.reason) throw new Error('session cleanup: kept reason missing');
        if (row.atMs !== null && (typeof row.atMs !== 'number' || !isFinite(row.atMs) || row.atMs <= 0)) {
          throw new Error('session cleanup: kept timestamp must be null or a positive number');
        }
        kept.push({
          id: row.id,
          label: typeof row.label === 'string' && row.label ? row.label : row.id,
          cwd: typeof row.cwd === 'string' ? row.cwd : '',
          atMs: row.atMs === null ? null : row.atMs,
          reason: row.reason,
          presentation: normalizePresentation(row.presentation)
        });
      }
    }

    return {
      query: query,
      mode: filter.mode,
      days: filter.mode === 'all' ? null : filter.days,
      candidates: candidates,
      kept: kept,
      keptTruncated: data.keptTruncated === true,
      total: typeof data.total === 'number' && isFinite(data.total) ? data.total : candidates.length,
      protectedCount: typeof data.protectedCount === 'number' && isFinite(data.protectedCount) ? data.protectedCount : 0,
      truncated: !!data.truncated,
      stale: false,
      scope: typeof data.scope === 'string' && data.scope ? data.scope : 'local'
    };
  }

  /* Uses the page's own fetch (CSRF and owner auth are handled by the global wrapper). */
  function post(path, body, method) {
    var headers = { 'Content-Type': 'application/json' };
    var state = window._ctmState;
    if (state && state.token) headers.Authorization = 'Bearer ' + state.token;
    return fetch(path, {
      method: method || 'POST',
      credentials: 'same-origin',
      headers: headers,
      body: JSON.stringify(body)
    }).then(function (response) {
      return response.json().catch(function () {
        /* HTTP status stays authoritative; a malformed 200 is rejected by the payload shape validators */
        return null;
      }).then(function (data) {
        return { ok: response.ok, status: response.status, data: data };
      });
    });
  }

  function populateComputers(sources, selected) {
    const options = [{ id: '*', name: 'All computers' }].concat(sources);
    if (!options.some(function (item) { return item.id === selected; })) options.push({ id: selected, name: selected });
    els.computer.textContent = '';
    options.forEach(function (item) {
      const option = document.createElement('option');
      option.value = item.id;
      option.textContent = item.name;
      els.computer.appendChild(option);
    });
    els.computer.value = selected;
  }

  function discoverSources() {
    if (!sourcesTask) sourcesTask = post('/api/machines', undefined, 'GET').then(function (res) {
      if (!res || !res.ok) throw new Error('computer list unavailable');
      return { sources: Fleet.sources(res.data), warnings: [] };
    }).catch(function () {
      // A discovery failure is visible; local results never imply a complete fleet.
      return { sources: [{ id: '', name: 'This computer' }], warnings: ['Could not load the computer list. Other computers may be missing.'] };
    });
    return sourcesTask;
  }

  function loadPreview() {
    const filter = currentFilter();
    if (!filter || busy) return;
    const mine = epoch += 1;
    loading = true;
    preview = null;
    setMessage('Finding inactive sessions…');
    setSummary('');
    clearRows();
    els.protected.textContent = '';
    els.fleetStatus.textContent = '';
    els.detail.textContent = '';
    els.detail.hidden = true;
    renderControls();

    /* the query stays in the browser. The server never receives it, so the
       preview can never answer "no match" for a session it simply kept. */
    const body = filterBody(filter);
    discoverSources().then(function (catalog) {
      if (mine !== epoch || !dialog.open) return null;
      populateComputers(catalog.sources, filter.computer);
      els.fleetStatus.textContent = catalog.warnings.join(' ');
      return Fleet.preview({ sources: catalog.sources, scope: filter.computer, body: body, request: function (path, payload) {
          if (mine !== epoch || !dialog.open) return Promise.reject(new Error('stale preview'));
          return post(path, payload);
        },
        normalize: function (data) { return normalizePreview(data, filter); }
      }).then(function (data) { data.warnings = catalog.warnings.concat(data.warnings); return data; });
    }).then(function (data) {
      if (mine !== epoch || !dialog.open) return;
      loading = false;
      preview = data;
      els.fleetStatus.textContent = data.warnings.join(' ');
      renderPreview();
    }).catch(function (error) {
      if (mine !== epoch || !dialog.open) return;
      loading = false;
      preview = null;
      clearRows();
      if (error && Array.isArray(error.warnings)) els.fleetStatus.textContent = error.warnings.join(' ');
      setMessage(error && error.permission ? PERMISSION_TEXT : UNAVAILABLE_TEXT);
      renderControls();
    });
  }

  function onThresholdChanged() {
    const filter = currentFilter();
    if (filter) {
      if (filter.mode === 'inactive') saveDays(filter.days);
      loadPreview();
      return;
    }

    epoch += 1;
    loading = false;
    preview = null;
    clearRows();
    setSummary('');
    els.protected.textContent = '';
    els.detail.textContent = '';
    els.detail.hidden = true;
    setMessage(INVALID_TEXT);
    renderControls();
  }

  function setBusy(next) {
    busy = next;
    els.confirm.setAttribute('aria-busy', busy ? 'true' : 'false');
    renderControls();
  }

  function closeFailed() {
    preview = null;
    clearRows();
    setSummary('');
    els.detail.textContent = '';
    els.detail.hidden = true;
    setMessage(UNCONFIRMED_TEXT);
    renderControls();
  }

  function validCloseRow(row) {
    return isPlainObject(row) && typeof row.id === 'string' && row.id !== '' && typeof row.reason === 'string' && row.reason !== '';
  }

  function clientOwner(session) {
    if (typeof window.sessionMachineFacts === 'function') return window.sessionMachineFacts(session).machine;
    return String(session && session.meta && session.meta.machine || '').trim();
  }

  function applyCloseResult(data, submittedRows) {
    if (!isPlainObject(data) || !Array.isArray(data.closed) || !Array.isArray(data.skipped) || !Array.isArray(data.failed)) {
      closeFailed();                            /* an unreadable result is not zero closed */
      return;
    }
    var closed = data.closed;
    var skipped = data.skipped;
    var failed = data.failed;
    if (!closed.every(function (id) { return typeof id === 'string' && id !== ''; }) ||
        !skipped.every(validCloseRow) ||
        !failed.every(validCloseRow)) {
      closeFailed();
      return;
    }
    if (preview) preview.stale = true;          /* the submitted preview cannot be reused */
    // A naturally exited tab is normally preserved by onSessionsList. The server's
    // accepted close is the evidence that permits its removal on the next full list.
    // Compare the original client object so a newly resumed incarnation is kept.
    var state = window._ctmState;
    closed.forEach(function (id) {
      var submitted = submittedRows.get(id);
      if (submitted && state && state.sessions.get(submitted.id) === submitted.original && clientOwner(submitted.original) === submitted.owner) {
        submitted.original._exitIntentional = true;
      }
    });
    if (closed.length && typeof window.send === 'function') window.send({ type: 'list' });
    rowBoxes().forEach(function (box) { box.checked = false; });
    els.summary.dataset.status = failed.length ? 'warning' : 'success';
    setSummary(closed.length + ' closed · ' + skipped.length + ' skipped · ' + failed.length + ' failed');
    els.detail.textContent = '';
    els.detail.hidden = skipped.length + failed.length === 0;
    skipped.concat(failed).forEach(function (entry) {
      var item = document.createElement('li');
      item.textContent = labelFor(entry && entry.id) + ' — ' + humanReason(entry && entry.reason);
      els.detail.appendChild(item);
    });
    setMessage('Preview is out of date. Refresh to review the remaining sessions.');
    renderControls();
  }

  function submit() {
    const filter = currentFilter();
    if (!filter || loading || busy) return;
    if (!preview || preview.stale || preview.scopeKey !== filter.computer) return;
    const boxes = checkedBoxes();
    if (!boxes.length) return;

    const byId = new Map();
    for (let i = 0; i < preview.candidates.length; i++) {
      byId.set(Fleet.key(preview.candidates[i]), preview.candidates[i]);
    }

    const selections = [];
    for (let i = 0; i < boxes.length; i++) {
      const id = boxes[i].getAttribute('data-session-cleanup-select');
      const owner = boxes[i].getAttribute('data-session-cleanup-owner') || '';
      const candidate = id ? byId.get(Fleet.key({ id: id, owner: owner })) : null;
      if (candidate) selections.push(candidate);
    }
    if (!selections.length) return;

    const submittedRows = new Map();
    const sessions = window._ctmState && window._ctmState.sessions ? window._ctmState.sessions : null;
    for (let i = 0; i < selections.length; i++) {
      const row = selections[i];
      const original = sessions ? sessions.get(row.id) : undefined;
      if (original && clientOwner(original) === row.owner) submittedRows.set(Fleet.key(row), { id: row.id, owner: row.owner, original: original });
    }

    const mine = epoch;
    setBusy(true);
    setMessage('Closing sessions…');
    Fleet.close({ rows: selections, body: filterBody(filter), request: post }).then(function (data) {
      if (mine !== epoch) return;
      setBusy(false);
      if (data.unconfirmed) { closeFailed(); return; }
      applyCloseResult(data, submittedRows);
    }).catch(function (err) {
      if (mine !== epoch) return;
      setBusy(false);
      closeFailed(err);
    });
  }

  function openDialog() {
    buildDialog();
    epoch += 1;
    preview = null;
    loading = false;
    busy = false;
    sourcesTask = null;
    const sidebarComputer = typeof window.ctmActiveComputerFilter === 'function' ? window.ctmActiveComputerFilter() : null;
    populateComputers([{ id: '', name: 'This computer' }], typeof sidebarComputer === 'string' ? sidebarComputer : '*');
    els.fleetStatus.textContent = '';
    els.search.value = '';
    els.days.value = String(readSavedDays());
    els.list.textContent = '';
    els.protected.textContent = '';
    els.detail.textContent = '';
    els.detail.hidden = true;
    setSummary('');
    setMessage('');
    dialog.showModal();
    onThresholdChanged();
  }

  function buildDialog() {
    if (dialog) return;
    var node = document.createElement('dialog');
    node.id = 'session-cleanup-dialog';
    node.className = 'session-cleanup';
    node.setAttribute('aria-labelledby', 'session-cleanup-title');
    node.innerHTML = templateHtml();
    document.body.appendChild(node);
    dialog = node;

    els = {
      computer: node.querySelector('#session-cleanup-computer'),
      fleetStatus: node.querySelector('#session-cleanup-fleet-status'),
      days: node.querySelector('#session-cleanup-days'),
      search: node.querySelector('#session-cleanup-search'),
      searchClear: node.querySelector('#session-cleanup-search-clear'),
      confirm: node.querySelector('#session-cleanup-confirm'),
      selectAll: node.querySelector('#session-cleanup-select-all'),
      count: node.querySelector('#session-cleanup-count'),
      message: node.querySelector('#session-cleanup-message'),
      list: node.querySelector('#session-cleanup-list'),
      protected: node.querySelector('#session-cleanup-protected'),
      summary: node.querySelector('#session-cleanup-summary'),
      detail: node.querySelector('#session-cleanup-detail'),
      cancel: node.querySelector('#session-cleanup-cancel'),
      refresh: node.querySelector('#session-cleanup-refresh'),
      topClose: node.querySelector('#session-cleanup-top-close'),
      selected: node.querySelector('#session-cleanup-selected'),
      scope: node.querySelector('#session-cleanup-scope'),
      threshold: node.querySelector('#session-cleanup-threshold'),
      hint: node.querySelector('#session-cleanup-age-hint'),
      selectAllText: node.querySelector('#session-cleanup-select-all-text')
    };

    els.computer.addEventListener('change', function () { if (!busy) loadPreview(); });
    /* typing filters the rows already fetched — never a request per keystroke. */
    els.search.addEventListener('input', function () {
      if (busy) return;
      refreshRows();
    });
    els.search.addEventListener('keydown', function (event) {
      if (event.key !== 'Escape' || !els.search.value) return;
      /* First Esc clears the field; a second Esc (empty field) closes the dialog. */
      event.preventDefault();
      event.stopPropagation();
      clearSearch();
    });
    els.searchClear.addEventListener('click', function () { if (!busy) clearSearch(); });
    /* the one number input IS the mode — 0 is any age, n >= 1 is a days cut. */
    els.days.addEventListener('input', function () { onThresholdChanged(); });
    els.selectAll.addEventListener('change', function () {
      var next = els.selectAll.checked;
      rowBoxes().forEach(function (box) { box.checked = next; });
      renderControls();
    });
    els.confirm.addEventListener('click', submit);
    els.refresh.addEventListener('click', function () { sourcesTask = null; loadPreview(); });
    els.cancel.addEventListener('click', function () { dialog.close(); });
    els.topClose.addEventListener('click', function () { dialog.close(); });
    node.addEventListener('cancel', function (event) { if (busy) event.preventDefault(); });
    node.addEventListener('close', function () {
      epoch += 1;                 /* nothing in flight may repaint a closed dialog */
      loading = false;
      busy = false;
      preview = null;
    });
  }

  function install() {
    var opener = document.getElementById('session-cleanup-open');
    if (!opener) return;
    opener.addEventListener('click', openDialog);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', install);
  } else {
    install();
  }
})();
