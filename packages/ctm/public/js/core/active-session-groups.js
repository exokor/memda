//@provides: ACTIVE_SORT_MODES, ACTIVE_LOCAL_COMPUTER_LABEL, ACTIVE_COMPUTER_MENU_FULL_MAX, ACTIVE_COMPUTER_MENU_SHOWN, ACTIVE_COMPUTER_FIND, ACTIVE_COMPUTER_FIND_VALUE, normalizeActiveSort, activeSortIsGrouped, activeComputerGroupKey, activeComputerGroupLabels, compareActiveComputerGroups, activeComputerFilterPasses, activeComputerSessionCounts, activeComputerMenuModel, applyActiveComputerOptgroup, parseActiveComputerOptionValue, activeComputerPickerRows, activeComputerPickerMatch, activeComputerFilterChipHtml, activeProjectHeaderHtml, activeGroupHeaderHtml, sortActiveGroupedSessions, partitionActivePinnedSessions, selectActivePinnedSessions, activeSessionPinButtonHtml, activeHeaderCountsModel, activeHeaderCountsHtml, activeLiveFilterChipsHtml, syncActiveLiveFilterChips, clearActiveLiveFilter
// Active Sessions grouping.
// ONE module owns the sort-mode allow-list, the grouped mode (by_project), its group ordering and
// header markup, and the computer FILTER helpers, so index.html holds no copy of the mode list.
// No module state; pure except applyActiveComputerOptgroup, which writes the passed-in select. Dual browser/node (worker-tree.js pattern): browser globals, plus
// module.exports for tests. Loaded AFTER js/core/session-commands.js, whose sessionMachineFacts and
// MACHINE_HEALTH_UNREACHABLE are the ONLY readers of the machine fields (no hostname parsing).

const ACTIVE_SORT_MODES = ['by_activity', 'tab_order', 'by_project'];
const ACTIVE_LOCAL_COMPUTER_LABEL = 'Local';

// At 5+ computers the native
// Computers optgroup shows All computers, the busiest ACTIVE_COMPUTER_MENU_SHOWN keys, the active filter
// when it is not among them, and a final find row. That row's value is ACTIVE_COMPUTER_FIND_VALUE, which
// parses to the ACTIVE_COMPUTER_FIND sentinel -- a machine key never contains NUL, so it cannot collide.
// Below the threshold (N <= ACTIVE_COMPUTER_MENU_FULL_MAX) nothing changes at all.
const ACTIVE_COMPUTER_MENU_FULL_MAX = 4;
const ACTIVE_COMPUTER_MENU_SHOWN = 3;
const ACTIVE_COMPUTER_FIND_VALUE = 'computer-find';
const ACTIVE_COMPUTER_FIND = '\u0000find';

// A member of ACTIVE_SORT_MODES, else 'by_activity'.
function normalizeActiveSort(mode) {
  return ACTIVE_SORT_MODES.includes(mode) ? mode : 'by_activity';
}

function activeSortIsGrouped(mode) {
  return mode === 'by_project';
}

// entries are the renderer's [id, session] pairs; a bare session row is accepted too.
function _activeGroupRow(entry) {
  return Array.isArray(entry) ? entry[1] : entry;
}

// The hub-stamped instanceId; '' is the local machine.
function activeComputerGroupKey(s) {
  return sessionMachineFacts(s).machine;
}

// The machine's own label: its meta through the one browser policy (public/js/core/machine-owner-label.js,
// loaded first by both shells). Guarded so a node consumer that did not load it still runs; the word
// is the fallback, never an id.
function activeComputerLabel(row) {
  const meta = (row && row.meta) || row || {};
  const lib = typeof CTMMachineLabel !== 'undefined' ? CTMMachineLabel : null;
  if (lib) return lib.nameOf(meta, lib.ANOTHER);
  return sessionMachineFacts(row).name || 'another machine';
}

// '' -> 'Local'; else the machine's own label. One row per key is kept — the first that names
// the machine, else the first seen (the server's ownerLabel is already unique, so no local
// `key.slice(0, 6)` collision suffix is added).
function activeComputerGroupLabels(entries) {
  const firstNamed = new Map();
  for (const entry of entries || []) {
    const row = _activeGroupRow(entry);
    const facts = sessionMachineFacts(row);
    if (!firstNamed.has(facts.machine)) { firstNamed.set(facts.machine, row); continue; }
    if (facts.name && !sessionMachineFacts(firstNamed.get(facts.machine)).name) firstNamed.set(facts.machine, row);
  }
  const labels = new Map();
  for (const [key, row] of firstNamed) labels.set(key, key === '' ? ACTIVE_LOCAL_COMPUTER_LABEL : activeComputerLabel(row));
  return labels;
}

// Local first, then by label (case-insensitive, numeric-aware), ties broken by key.
function compareActiveComputerGroups(a, b, labels) {
  if (a === b) return 0;
  if (a === '') return -1;
  if (b === '') return 1;
  const la = (labels && labels.get(a)) || a;
  const lb = (labels && labels.get(b)) || b;
  const byLabel = la.localeCompare(lb, undefined, { sensitivity: 'base', numeric: true });
  if (byLabel !== 0) return byLabel;
  return a < b ? -1 : 1;
}

// A session passes when the filter is null (all computers) or its machine key equals the filter.
function activeComputerFilterPasses(s, filter) {
  return filter === null || filter === undefined || activeComputerGroupKey(s) === filter;
}

// One pass over the entries -- machine key -> active-session count. The key comes from the same
// derivation activeComputerGroupLabels uses (activeComputerGroupKey on the row), so a count can never
// name a computer the label pass did not see.
function activeComputerSessionCounts(entries) {
  const counts = new Map();
  for (const entry of entries || []) {
    const key = activeComputerGroupKey(_activeGroupRow(entry));
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  return counts;
}

// The capped menu's shown set -- Local first, then active-session count descending, then display
// order; the active filter key joins it when it is not already there, so the selected computer never
// disappears. Returned in display order, so the optgroup reads like today's list.
function _cappedActiveComputerShownKeys(entries, labels, ordered, active) {
  const counts = activeComputerSessionCounts(entries);
  const ranked = ordered.slice().sort((a, b) => {
    if (a === b) return 0;
    if (a === '') return -1;
    if (b === '') return 1;
    const ca = counts.get(a) || 0;
    const cb = counts.get(b) || 0;
    if (ca !== cb) return cb - ca;
    return compareActiveComputerGroups(a, b, labels);
  });
  const shown = ranked.slice(0, ACTIVE_COMPUTER_MENU_SHOWN);
  if (active !== null && shown.indexOf(active) < 0) shown.push(active);
  return shown.sort((a, b) => compareActiveComputerGroups(a, b, labels));
}

// The Computers optgroup model. entries are [id, session] pairs (or bare rows).
// options: All computers, Local, then machines; "✓ " prefixes exactly the active one.
// At N > ACTIVE_COMPUTER_MENU_FULL_MAX (N = keys.size, a kept active filter included, Local
// counting as one) the machine rows are capped and a find row closes the list; the extra
// capped/total fields are NOT part of the JSON signature, which is [active, shownRows, N] there.
function activeComputerMenuModel(entries, filter, lastLabels) {
  const active = typeof filter === 'string' ? filter : null;
  const labels = activeComputerGroupLabels(entries);
  const keys = new Set(labels.keys());
  if (active !== null && !keys.has(active)) {
    keys.add(active);
    labels.set(active, (lastLabels && lastLabels.get(active)) || (active === '' ? ACTIVE_LOCAL_COMPUTER_LABEL : active));
  }
  const show = keys.size > 1 || active !== null || (keys.size === 1 && !keys.has(''));
  const ordered = Array.from(keys).sort((a, b) => compareActiveComputerGroups(a, b, labels));
  const mark = (on, text) => (on ? '✓ ' : '') + text;
  if (keys.size > ACTIVE_COMPUTER_MENU_FULL_MAX) {
    // Counts are in neither the option text nor the signature, so a session starting or stopping
    // rewrites the optgroup only when it moves a computer into or out of the shown set, or changes N.
    const shown = _cappedActiveComputerShownKeys(entries, labels, ordered, active);
    const options = [{ value: 'computer:*', text: mark(active === null, 'All computers') }];
    const shownRows = [];
    for (const k of shown) {
      const label = labels.get(k);
      shownRows.push([k, label]);
      options.push({ value: 'computer:' + k, text: mark(active === k, label) });
    }
    options.push({ value: ACTIVE_COMPUTER_FIND_VALUE, text: 'Search all ' + keys.size + ' computers…' });
    return { show: true, signature: JSON.stringify([active, shownRows, keys.size]), options, labels, capped: true, total: keys.size };
  }
  const options = [{ value: 'computer:*', text: mark(active === null, 'All computers') }];
  const sigRows = [];
  for (const k of ordered) {
    const label = labels.get(k);
    sigRows.push([k, label]);
    options.push({ value: 'computer:' + k, text: mark(active === k, label) });
  }
  return { show, signature: JSON.stringify([active, sigRows]), options, labels };
}

// Rewrite the Computers optgroup of `sel` only when the model signature differs from prevSig; returns the
// signature now in effect. Option text goes through new Option (no HTML parsing).
function applyActiveComputerOptgroup(sel, model, prevSig) {
  const sig = (model.show ? '1' : '0') + model.signature;
  if (sig === prevSig) return prevSig;
  const old = sel.querySelector('optgroup[label="Computers"]');
  if (old) old.remove();
  if (!model.show) return sig;
  const grp = document.createElement('optgroup');
  grp.label = 'Computers';
  for (const o of model.options) grp.appendChild(new Option(o.text, o.value));
  sel.appendChild(grp);
  return sig;
}

// 'computer:*' -> null (all), 'computer:' -> '' (Local), 'computer:<id>' -> '<id>', anything else -> undefined.
// The find row's value maps to the NUL sentinel -- checked BEFORE the 'computer:' prefix test.
function parseActiveComputerOptionValue(v) {
  if (typeof v !== 'string') return undefined;
  if (v === ACTIVE_COMPUTER_FIND_VALUE) return ACTIVE_COMPUTER_FIND;
  if (!v.startsWith('computer:')) return undefined;
  const rest = v.slice('computer:'.length);
  return rest === '*' ? null : rest;
}

// (popover content): [{ key: null|string, label, count, current }]. All computers (key null,
// count = every entry), then the machines in display order (Local first); the active filter keeps its last
// label with a zero count when its sessions are gone, so the current row is always present.
function activeComputerPickerRows(entries, filter, lastLabels) {
  const active = typeof filter === 'string' ? filter : null;
  const list = Array.isArray(entries) ? entries : Array.from(entries || []);
  const counts = activeComputerSessionCounts(list);
  const labels = activeComputerGroupLabels(list);
  const keys = new Set(labels.keys());
  if (active !== null && !keys.has(active)) {
    keys.add(active);
    labels.set(active, (lastLabels && lastLabels.get(active)) || (active === '' ? ACTIVE_LOCAL_COMPUTER_LABEL : active));
  }
  const ordered = Array.from(keys).sort((a, b) => compareActiveComputerGroups(a, b, labels));
  const rows = [{ key: null, label: 'All computers', count: list.length, current: active === null }];
  for (const k of ordered) {
    rows.push({ key: k, label: labels.get(k), count: counts.get(k) || 0, current: active === k });
  }
  return rows;
}

// (popover search): a blank query returns every row with hit null. Otherwise the All row is
// dropped and only rows whose label or key contains the trimmed, case-insensitive query survive; hit is
// the [start, end) span of the match INSIDE the label, or null when only the key matched.
function activeComputerPickerMatch(rows, query) {
  const list = Array.isArray(rows) ? rows : [];
  const needle = String(query == null ? '' : query).trim().toLowerCase();
  if (needle === '') return list.map((row) => ({ ...row, hit: null }));
  const out = [];
  for (const row of list) {
    if (row.key === null) continue;                       // All computers is hidden while a query is typed
    const label = String(row.label == null ? '' : row.label);
    const at = label.toLowerCase().indexOf(needle);
    if (at >= 0) {
      out.push({ ...row, hit: [at, at + needle.length] });
      continue;
    }
    if (String(row.key).toLowerCase().indexOf(needle) >= 0) out.push({ ...row, hit: null });
  }
  return out;
}

// The Projects header, moved here verbatim from renderSessionList. opts adds iconHtml (the folder glyph,
// which stays in index.html). Its markup, data-project-key and aria-label text are frozen.
function activeProjectHeaderHtml(opts) {
  const { key, count, collapsed, hasActive, iconHtml, escHtml, jsArg } = opts;
  const label = opts.label || '(no project)';
  const title = key || 'No project directory';
  const verb = collapsed ? 'Expand' : 'Collapse';
  return `<button type="button" class="session-group-sep project-sep${collapsed ? ' collapsed' : ''}${hasActive ? ' has-active' : ''}" data-project-key="${escHtml(key)}" title="${escHtml(title)}" aria-expanded="${collapsed ? 'false' : 'true'}" aria-label="${verb} ${escHtml(label)} project group, ${count} active session${count === 1 ? '' : 's'}" onclick="toggleActiveProjectGroup('${jsArg(key)}', event)"><span class="project-sep-chevron" aria-hidden="true">▾</span>${iconHtml}<span class="project-sep-label">${escHtml(label)}</span><span class="project-sep-count">${count}</span></button>`;
}

// One entry point for the grouped header (project only). opts as activeProjectHeaderHtml.
function activeGroupHeaderHtml(mode, opts) {
  return activeProjectHeaderHtml(opts);
}

// Sorts `sessions` ([id, session] pairs) IN PLACE for a grouped mode and returns
// { keyOf, labels, unitPrefix } for the caller's header emission. deps:
//   bucketOf(id, s) -> status bucket, projectKey(s), projectLabels(keys) -> Map, lastActivityMs(s),
//   compareRows(a, b) -> the within-group comparator (status, then display order).
// by_project: the project with the most urgent session (best status rank, then most recent) floats
// up.
function sortActiveGroupedSessions(mode, sessions, deps) {
  const ranks = (typeof SessionActivityUtils !== 'undefined' && SessionActivityUtils.ACTIVE_STATUS_RANK)
    ? SessionActivityUtils.ACTIVE_STATUS_RANK
    : { running: 0, resuming: 1, waiting: 2, idle: 3, exited: 4 };
  const projectAgg = new Map(); // key -> { rank, recent }
  for (const [id, s] of sessions) {
    const k = deps.projectKey(s);
    const rank = ranks[deps.bucketOf(id, s)] ?? 4;
    const recent = deps.lastActivityMs(s);
    const cur = projectAgg.get(k) || { rank: 99, recent: 0 };
    if (rank < cur.rank) cur.rank = rank;
    if (recent > cur.recent) cur.recent = recent;
    projectAgg.set(k, cur);
  }
  const labels = deps.projectLabels(Array.from(projectAgg.keys()));
  sessions.sort((a, b) => {
    const ka = deps.projectKey(a[1]);
    const kb = deps.projectKey(b[1]);
    if (ka !== kb) {
      const ga = projectAgg.get(ka);
      const gb = projectAgg.get(kb);
      if (ga.rank !== gb.rank) return ga.rank - gb.rank;
      if (ga.recent !== gb.recent) return gb.recent - ga.recent;
      return ka < kb ? -1 : 1;
    }
    return deps.compareRows(a, b);
  });
  return { keyOf: deps.projectKey, labels, unitPrefix: 'psep:' };
}

// Removable filter chip markup; the label is escaped here, never trusted. The label and the
// ✕ are separate flex items: only the label ellipsizes, so the ✕ is never clipped at any width.
// A "name (instance id)" label shows the bare name; the full label stays in the title + aria-label.
function activeComputerFilterChipShortLabel(label) {
  const full = String(label == null ? '' : label);
  const m = full.match(/^(.+?) \([^()]+\)$/);
  return m ? m[1] : full;
}

function activeComputerFilterChipHtml({ label, escHtml }) {
  const l = escHtml(String(label == null ? '' : label));
  const shown = escHtml(activeComputerFilterChipShortLabel(label));
  return '<button type="button" class="computer-filter-chip" aria-label="Remove computer filter: ' + l +
    '" title="Showing only ' + l + ' \u2014 click to show all computers" onclick="setActiveComputerFilter(null)">' +
    '<span class="computer-filter-chip-label">\u25c8 ' + shown + '</span>' +
    '<span class="computer-filter-chip-x" aria-hidden="true">\u2715</span></button>';
}

// (live-filter-visibility): the Recent Sessions search/project/agent controls also narrow the Active
// list, but nothing in the Active header said so, so an almost-empty list looked like missing sessions.
// These chips name each filter in effect -- one chip per filter, in the order query, project, agent -- and
// each clears only its own filter. PURE: escHtml is the caller's escaper, and a blank value paints nothing.
const ACTIVE_LIVE_FILTER_QUERY_SHOWN_MAX = 24;

// One chip, modeled on activeComputerFilterChipHtml: the label and the \u2715 are separate flex items so only
// the label ellipsizes. Every user-visible run of text goes through esc().
function _activeLiveFilterChipHtml(kind, word, shown, full, title, esc) {
  return '<button type="button" class="computer-filter-chip live-filter-chip" data-live-filter="' + kind +
    '" aria-label="Remove ' + esc(word) + ' filter: ' + esc(full) +
    '" title="' + esc(title) + '" onclick="clearActiveLiveFilter(\'' + kind + '\')">' +
    '<span class="computer-filter-chip-label">' + esc(shown) + '</span>' +
    '<span class="computer-filter-chip-x" aria-hidden="true">\u2715</span></button>';
}

function activeLiveFilterChipsHtml(opts) {
  const o = opts || {};
  const esc = typeof o.escHtml === 'function' ? o.escHtml : (v) => String(v == null ? '' : v);
  const query = o.query == null ? '' : String(o.query);
  const projectLabel = o.projectLabel == null ? '' : String(o.projectLabel);
  const agentLabel = o.agentLabel == null ? '' : String(o.agentLabel);
  const chips = [];
  if (query) {
    // The full query stays in the accessible name; the visible run caps at 24 chars so a long paste
    // cannot push the rest of the header tools off the line.
    const full = '\u2315 \u201c' + query + '\u201d';
    const shown = query.length > ACTIVE_LIVE_FILTER_QUERY_SHOWN_MAX
      ? '\u2315 \u201c' + query.slice(0, ACTIVE_LIVE_FILTER_QUERY_SHOWN_MAX) + '\u2026\u201d'
      : full;
    chips.push(_activeLiveFilterChipHtml('query', 'search', shown, full,
      'Active Sessions are also filtered by the Recent Sessions search \u2014 click to clear', esc));
  }
  if (projectLabel) {
    const label = 'project ' + projectLabel;
    chips.push(_activeLiveFilterChipHtml('project', 'project', label, label,
      'Active Sessions are also filtered by the Recent Sessions project filter \u2014 click to clear', esc));
  }
  if (agentLabel) {
    const label = 'agent ' + agentLabel;
    chips.push(_activeLiveFilterChipHtml('agent', 'agent', label, label,
      'Active Sessions are also filtered by the Recent Sessions agent filter \u2014 click to clear', esc));
  }
  return chips.join('');
}

// Paint the live-filter chips into the Active header (#active-live-filter-chip). Browser-only; the
// innerHTML is written only when it changed, so the 3 s status tick never repaints them. Labels come from
// the same sources the Recent sidebar uses: the project path through CtmFsPath, the agent through
// SessionSearchUtils.recentAgentFilterLabel.
function syncActiveLiveFilterChips(opts) {
  if (typeof document === 'undefined') return;
  const el = document.getElementById('active-live-filter-chip');
  if (!el) return;
  const o = opts || {};
  const query = o.query == null ? '' : String(o.query);
  const project = o.project == null ? '' : String(o.project);
  const agent = o.agent == null ? '' : String(o.agent);
  const projectLabel = project
    ? (globalThis.CtmFsPath?.shortenHome(project, globalThis.CtmFsPath?.flavorForPath(project)) ?? project)
    : '';
  const agentLabel = agent
    ? ((typeof SessionSearchUtils !== 'undefined' && SessionSearchUtils.recentAgentFilterLabel)
      ? SessionSearchUtils.recentAgentFilterLabel(agent)
      : agent)
    : '';
  const esc = typeof escHtml === 'function' ? escHtml : (v) => String(v == null ? '' : v);
  const html = activeLiveFilterChipsHtml({ query: query, projectLabel: projectLabel, agentLabel: agentLabel, escHtml: esc });
  if (el.innerHTML !== html) el.innerHTML = html;
}

// Clear exactly one Recent Sessions filter and repaint the Active list. Browser-only; every
// reference is typeof-guarded so the module still evaluates in a node/vm test.
function clearActiveLiveFilter(kind) {
  if (kind === 'query') { if (typeof clearSearchInput === 'function') clearSearchInput(); }
  else if (kind === 'project') { if (typeof setProjectFilter === 'function') setProjectFilter(''); }
  else if (kind === 'agent') { if (typeof setAgentFilter === 'function') setAgentFilter(''); }
  if (typeof renderSessionList === 'function') renderSessionList();
}

function partitionActivePinnedSessions(entries, options) {
  const opts = options || {};
  const isPinned = typeof opts.isPinned === 'function' ? opts.isPinned : null;
  const isWorker = typeof opts.isWorker === 'function' ? opts.isWorker : null;
  const parentIdOf = typeof opts.parentId === 'function' ? opts.parentId : null;
  const comparePinned = typeof opts.comparePinned === 'function' ? opts.comparePinned : null;
  const list = Array.isArray(entries) ? entries : Array.from(entries || []);
  const idOf = (entry) => (Array.isArray(entry) ? entry[0] : (entry && entry.id));
  const sessionOf = (entry) => (Array.isArray(entry) ? entry[1] : entry);
  const pinnedIds = new Set();
  const pinnedRootIds = new Set();
  const roots = [];
  const rootByIndex = new Map();

  // pass 1: pinned non-worker roots, deduped by id, input order kept for tie-break
  for (let i = 0; i < list.length; i += 1) {
    const session = sessionOf(list[i]);
    const id = idOf(list[i]);
    if (!session || !isPinned) continue;
    if (isWorker && isWorker(session, id)) continue;
    if (!isPinned(session, id)) continue;
    if (pinnedRootIds.has(id)) continue;
    pinnedRootIds.add(id);
    const root = { id: id, session: session, entry: list[i], index: i };
    roots.push(root);
    rootByIndex.set(i, root);
  }

  // pass 2: classify each entry exactly once
  const residentsByRoot = new Map();
  const regular = [];
  for (let i = 0; i < list.length; i += 1) {
    if (rootByIndex.has(i)) continue;
    const entry = list[i];
    const session = sessionOf(entry);
    const id = idOf(entry);
    if (session && isWorker && isWorker(session, id)) {
      const parent = parentIdOf ? parentIdOf(session, id) : null;
      if (parent != null && pinnedRootIds.has(parent)) {
        let bucket = residentsByRoot.get(parent);
        if (!bucket) {
          bucket = [];
          residentsByRoot.set(parent, bucket);
        }
        bucket.push(entry);
        continue;
      }
    }
    regular.push(entry);
  }

  const ordered = roots.slice().sort((a, b) => {
    let cmp = 0;
    if (comparePinned) {
      const raw = comparePinned([a.id, a.session], [b.id, b.session]);
      cmp = typeof raw === 'number' && raw === raw ? raw : 0;
    }
    if (cmp < 0) return -1;
    if (cmp > 0) return 1;
    const ai = String(a.id);
    const bi = String(b.id);
    if (ai < bi) return -1;
    if (ai > bi) return 1;
    return a.index - b.index;
  });

  const pinned = [];
  for (const root of ordered) {
    pinned.push(root.entry);
    pinnedIds.add(root.id);
    const bucket = residentsByRoot.get(root.id);
    if (bucket) {
      for (const child of bucket) {
        pinned.push(child);
        pinnedIds.add(idOf(child));
      }
    }
  }

  return { pinned: pinned, regular: regular, pinnedIds: pinnedIds, pinnedRootIds: pinnedRootIds };
}

function selectActivePinnedSessions(pinned, regular, options) {
  const opts = options || {};
  const pinRows = Array.isArray(pinned) ? pinned : Array.from(pinned || []);
  const regularRows = Array.isArray(regular) ? regular : Array.from(regular || []);
  const idOf = (entry) => (Array.isArray(entry) ? entry[0] : (entry && entry.id));
  const total = pinRows.length + regularRows.length;

  if (opts.filtering) {
    return { visible: pinRows.concat(regularRows), hiddenCount: 0 };
  }

  const rawLimit = Number(opts.limit);
  const budget = Number.isFinite(rawLimit)
    ? Math.max(0, Math.floor(rawLimit) - pinRows.length)
    : regularRows.length;
  const visible = pinRows.concat(regularRows.slice(0, Math.min(budget, regularRows.length)));

  const activeId = opts.activeId;
  if (activeId != null && !visible.some((entry) => idOf(entry) === activeId)) {
    const active = regularRows.find((entry) => idOf(entry) === activeId);
    if (active) {
      if (visible.length > pinRows.length) visible.splice(visible.length - 1, 1, active);
      else visible.push(active);
    }
  }

  return { visible: visible, hiddenCount: Math.max(0, total - visible.length) };
}

function activeSessionPinButtonHtml(options) {
  const o = options || {};
  const esc = typeof o.escHtml === 'function'
    ? o.escHtml
    : (value) => String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  const js = typeof o.jsArg === 'function'
    ? o.jsArg
    : (value) => String(value == null ? '' : value)
      .replace(/\\/g, '\\\\')
      .replace(/'/g, '\\x27')
      .replace(/"/g, '\\x22')
      .replace(/&/g, '\\x26')
      .replace(/</g, '\\x3C')
      .replace(/>/g, '\\x3E');

  const id = o.id == null ? '' : String(o.id);
  const providerLabel = o.providerLabel == null || o.providerLabel === '' ? 'session' : String(o.providerLabel);
  const label = o.label == null || o.label === '' ? 'session' : String(o.label);
  const pinned = o.pinned === true;
  const pending = o.pending === true;
  const ariaLabel = 'Pin ' + providerLabel + ' session ' + label + ' to top';
  const tooltip = pinned ? 'Unpin from top' : 'Pin to top';
  const state = pinned ? 'true' : 'false';
  const busy = pending ? 'true' : 'false';
  const providerHtml = typeof o.providerHtml === 'string' ? o.providerHtml : '';
  const classes = ['session-provider-pin'];
  if (pinned) classes.push('is-pinned');
  if (pending) classes.push('is-pending');
  const glyph = '<svg class="session-pin-glyph" viewBox="0 0 16 16" width="14" height="14"'
    + ' focusable="false" aria-hidden="true"><path fill="currentColor"'
    + ' d="M9.6 1.2 14.8 6.4l-2.5.5-2.1 2.1.5 4.2-1.9-1.9L5 15 3.6 13.6 7.5 9.7 5.6 7.8l4.2.5 2.1-2.1z"/></svg>';

  return '<button type="button" class="' + classes.join(' ') + '"'
    + ' data-session-pin="' + esc(id) + '"'
    + ' aria-label="' + esc(ariaLabel) + '"'
    + ' aria-pressed="' + state + '"'
    + ' aria-disabled="' + busy + '"'
    + ' aria-busy="' + busy + '"'
    + ' title="' + esc(tooltip) + '"'
    + ' data-pin-tip="' + esc(tooltip) + '"'
    + ' onclick="event.stopPropagation();window.CTMActiveSessionPin.toggle(\'' + esc(js(id)) + '\',event);"'
    + ' ondblclick="event.stopPropagation();"'
    + '>'
    + '<span class="session-pin-logo" aria-hidden="true">' + providerHtml + '</span>'
    + (pinned ? '<span class="session-pin-badge" aria-hidden="true">' + glyph + '</span>' : '')
    + '<span class="session-pin-saving" aria-hidden="true"></span>'
    + '</button>';
}

// Header counts for the Active Sessions title.
// entries: Array<[id, session]> -- exactly the filtered list renderSessionList renders, so the
// badges follow the computer/project/agent/search filters with no second filter pass.
// deps: { statusOf(s) -> {cls}, isWorker(s) -> boolean }, so a badge can never disagree with the row tag.
// returns {
//   top:      { total },   // every entry with meta that is not a worker (workers nest under their lead)
//   sessions: { total, em, tl, other },
//   agents:   { total, workers, subagents, tasks: { shell, terminal, subagent, other }, deduped }
// }
function activeHeaderCountsModel(entries, deps) {
  const top = { total: 0 };
  const sessions = { total: 0, em: 0, tl: 0, other: 0 };
  const agents = { total: 0, workers: 0, subagents: 0, tasks: { shell: 0, terminal: 0, subagent: 0, other: 0 }, deduped: 0 };
  for (const entry of entries || []) {
    const s = Array.isArray(entry) ? entry[1] : entry;
    if (!s || !s.meta) continue;
    const running = (deps.statusOf(s) || {}).cls === 'running';
    if (!deps.isWorker(s)) top.total++;
    if (running && deps.isWorker(s)) agents.workers++;
    else if (running) {
      const role = s.meta.program && s.meta.program.role;
      if (role === 'em') sessions.em++; else if (role === 'tl') sessions.tl++; else sessions.other++;
    }
    const items = (s.meta.native_subagents && Array.isArray(s.meta.native_subagents.items)) ? s.meta.native_subagents.items : [];
    const nativeIds = new Set();
    for (const item of items) {
      if (!item || item.status !== 'running') continue;
      agents.subagents++;
      const key = String(item.key == null ? '' : item.key);
      nativeIds.add(key.slice(key.indexOf(':') + 1));   // 'claude:abc' -> 'abc'; 'abc' -> 'abc'
    }
    const work = s._statusRow && s._statusRow.backgroundWork;
    for (const task of (work && Array.isArray(work.tasks)) ? work.tasks : []) {
      if (!task) continue;
      // One background subagent is also a native item; it is counted once (per session).
      if (task.type === 'subagent' && nativeIds.has(String(task.id))) { agents.deduped++; continue; }
      const bucket = (task.type === 'shell' || task.type === 'terminal' || task.type === 'subagent') ? task.type : 'other';
      agents.tasks[bucket]++;
    }
  }
  sessions.total = sessions.em + sessions.tl + sessions.other;
  const t = agents.tasks;
  agents.total = agents.workers + agents.subagents + t.shell + t.terminal + t.subagent + t.other;
  return { top, sessions, agents };
}

// model -> markup: three pills, '3', '19' and '<span aria-hidden="true">⚙</span> 15'.
// The first pill is the total top-level session count (running or not), named '<N> sessions' / '1 session',
// with ': <R> running' appended only when R running sessions. A missing model.top renders 0.
// Numbers above 99 render '99+'; aria-label/title always keep the exact number. Parts equal to 0 are
// omitted from the breakdown (never from the total); each part pluralizes on its own count.
// NO role="status"/aria-live: the counts change on every status frame and announcing them would
// interrupt -- the accessible name is the whole sentence, read on focus/hover.
function activeHeaderCountsHtml(model, options) {
  const esc = (options && typeof options.escHtml === 'function')
    ? options.escHtml
    : (value) => String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  const m = model || {};
  const top = m.top || {};
  const s = m.sessions || {};
  const a = m.agents || {};
  const t = a.tasks || {};
  const count = (value) => {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? n : 0;
  };
  const sessionsParts = [[count(s.em), 'super agent', 'super agents'], [count(s.tl), 'lead', 'leads'], [count(s.other), 'other']];
  const agentsParts = [
    [count(a.workers), 'worker', 'workers'],
    [count(a.subagents) + count(t.subagent), 'subagent', 'subagents'], // native items + unmatched bg subagent tasks
    [count(t.shell), 'shell', 'shells'],
    [count(t.terminal), 'terminal', 'terminals'],
    [count(t.other), 'other', 'others'],
  ];
  const pill = (cls, total, name, glyphHtml) => {
    const n = count(total);
    return '<span class="active-count ' + cls + (n === 0 ? ' is-zero' : '') +
      '" aria-label="' + esc(name) + '" title="' + esc(name) + '">' +
      (glyphHtml || '') + (n > 99 ? '99+' : String(n)) + '</span>';
  };
  const runningName = (total, noun, parts) => {
    const n = count(total);
    const detail = parts
      .filter(([part]) => part > 0)
      .map(([part, one, many]) => part + ' ' + (part === 1 ? one : (many || one)))
      .join(' · ');
    return n + ' running ' + noun + (detail ? ': ' + detail : '');
  };
  // Total top-level sessions (running or not); the running-session count is appended only when non-zero.
  const topTotal = count(top.total);
  const topName = topTotal + (topTotal === 1 ? ' session' : ' sessions')
    + (count(s.total) > 0 ? ': ' + count(s.total) + ' running' : '');
  return pill('active-count-total', top.total, topName, '')
    + pill('active-count-sessions', s.total, runningName(s.total, 'sessions', sessionsParts), '')
    + pill('active-count-agents', a.total, runningName(a.total, 'agents', agentsParts), '<span aria-hidden="true">⚙</span> ');
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    partitionActivePinnedSessions, selectActivePinnedSessions, activeSessionPinButtonHtml,
    activeHeaderCountsModel, activeHeaderCountsHtml,
    ACTIVE_SORT_MODES, ACTIVE_LOCAL_COMPUTER_LABEL, normalizeActiveSort, activeSortIsGrouped, activeComputerGroupKey,
    ACTIVE_COMPUTER_MENU_FULL_MAX, ACTIVE_COMPUTER_MENU_SHOWN, ACTIVE_COMPUTER_FIND, ACTIVE_COMPUTER_FIND_VALUE,
    activeComputerSessionCounts, activeComputerPickerRows, activeComputerPickerMatch,
    activeComputerGroupLabels, compareActiveComputerGroups, activeComputerFilterPasses, activeComputerMenuModel,
    activeComputerFilterChipHtml, activeLiveFilterChipsHtml, syncActiveLiveFilterChips, clearActiveLiveFilter,
    applyActiveComputerOptgroup, parseActiveComputerOptionValue, activeProjectHeaderHtml, activeGroupHeaderHtml, sortActiveGroupedSessions,
  };
}
