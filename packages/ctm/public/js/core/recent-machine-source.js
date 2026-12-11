//@provides: recentSourceKey, recentSourceForFilter, recentRequestUrl, stampRecentRowsFromMachine, recentMachineUnavailableText, recentMachineLoad, beginRecentLoad, recentSourceChanged, fetchMachineRecentRows, stampRecentBodyFromSource, recentNoteFleetBody, recentFleetStatusGroups, renderRecentFleetStatus
// Recent Sessions machine routing.
// ONE module owns the decisions the Recent list makes once the Active Sessions "Computers" filter names a
// paired box: which source answers (that box's own list, never a hub merge), how the request is
// spelled (the existing ?machine= hub proxy), how the box's rows are stamped with their provenance,
// what is said when the box cannot answer (named, never "empty"), and which response is
// still current (a request token, never timing). Dual browser/node (active-session-groups.js
// pattern): browser globals, plus module.exports for tests. Loaded AFTER js/core/active-session-groups.js.

// The value mapping:
// null = All computers -> the FLEET source (this hub fans out to every box); '' =
// Local -> the hub's own list; a non-empty string = that box's own list. Any other non-string value
// stays the hub, exactly as before.
function recentSourceForFilter(filter) {
  if (filter === null) return { kind: 'fleet' };
  return typeof filter === 'string' && filter !== ''
    ? { kind: 'machine', machine: filter }
    : { kind: 'hub' };
}

// The query fragment that names the source. A fleet source adds &scope=fleet (this is the
// one place the parameter is spelled); a hub source appends nothing, so Local/All-but-fleet keeps its
// exact current URL. A box is ALSO asked for owner=self — without it the box answers with every row
// it holds, including its copies of the hub's own sessions, which then
// render as the box's. The box filters before its limit, so the list is that box's own top-N.
function recentRequestUrl(base, source) {
  if (source && source.kind === 'fleet') return base + '&scope=fleet';
  return source && source.kind === 'machine'
    ? base + '&machine=' + encodeURIComponent(source.machine) + '&owner=self'
    : base;
}

// A box's own rows carry no machine key — they are local to the box. Stamping is by PROVENANCE
// (which request returned the row), never inferred from the row's content. Returns a new array.
function stampRecentRowsFromMachine(rows, machine, machineName) {
  return (rows || []).map((row) => Object.assign({}, row, { machine, machineName }));
}

// The Recent empty state's copy when the box did not answer. 2xx -> '' (nothing to say). 404 /
// machine_unknown -> the pairing is gone. Anything else (502 machine_unreachable, 503
// peer_credential_missing, 0 / a fetch timeout) -> unreachable. A failed source is NEVER rendered as
// an empty hub list: an empty list would claim the box has no recent sessions.
function recentMachineUnavailableText(status, code, machineName) {
  const name = machineName || 'This computer';
  const s = Number(status) || 0;
  if (s >= 200 && s < 300) return '';
  if (s === 404 || code === 'machine_unknown') return name + ' is no longer paired.';
  return name + " is unreachable — its recent sessions can't be listed right now.";
}

// The load epoch. `machine` is the box the CURRENT load answers for (undefined when the
// source is not a box), `key` is the full source identity (kind + box id) a re-render compares
// against, `token` its epoch, `unavailable` the named failure the empty state shows ('' = none).
// Kept here, not in index.html, so the inline script gains call sites only.
const recentMachineLoad = { token: 0, machine: undefined, key: '', unavailable: '' };

/** One comparable identity per source — All, Local and box A are now three distinct sources. */
function recentSourceKey(source) {
  return source.kind + ':' + (source.machine || '');
}

// Every Recent load (hub, box or fleet) opens a new epoch and clears the previous failure text.
// Returns the source it answers for plus the token a response must still match to be applied.
function beginRecentLoad(filter) {
  const source = recentSourceForFilter(filter);
  recentMachineLoad.token += 1;
  recentMachineLoad.machine = source.machine;
  recentMachineLoad.key = recentSourceKey(source);
  recentMachineLoad.unavailable = '';
  return { source, token: recentMachineLoad.token };
}

// Did the filter move the SOURCE? All (fleet) <-> Local (hub) is a source change now that
// null is the fleet, while box A <-> box B still is — so a comparison on the machine alone would
// silently keep the previous list. Compare the source KEY instead.
function recentSourceChanged(filter) {
  return recentSourceKey(recentSourceForFilter(filter)) !== recentMachineLoad.key;
}

// One status line per member that did NOT answer `ok` (self is always `ok`, so it never
// produces a line). A silent empty list for a box that failed is the bug this copy exists to kill.
// `status` values come from the fleet envelope (lib/fleet-session-lists.js FLEET_STATUSES).
const FLEET_STATUS_UNIT_MIN = 60;
const FLEET_STATUS_UNIT_HOUR = 60;
const FLEET_STATUS_UNIT_DAY = 24;

/** A short, floor-rounded age — `N s` / `N min` / `N h` / `N d`, never "just now", min 1 unit. */
function relativeAge(ms) {
  const value = Number(ms);
  const seconds = Math.floor((Number.isFinite(value) ? value : 0) / 1000);
  if (seconds < FLEET_STATUS_UNIT_MIN) return Math.max(1, seconds) + ' s';
  const minutes = Math.floor(seconds / FLEET_STATUS_UNIT_MIN);
  if (minutes < FLEET_STATUS_UNIT_HOUR) return minutes + ' min';
  const hours = Math.floor(minutes / FLEET_STATUS_UNIT_HOUR);
  if (hours < FLEET_STATUS_UNIT_DAY) return hours + ' h';
  return Math.floor(hours / FLEET_STATUS_UNIT_DAY) + ' d';
}

/** The copy for ONE member that did not answer `ok`. `name` is already resolved by the caller. */
function recentFleetStatusLine(machine, name, now) {
  if (machine.status === 'stale') {
    return name + ': showing its list from ' + relativeAge(Number(now) - Number(machine.as_of)) + ' ago';
  }
  if (machine.status === 'timeout') return name + " didn't answer in time — its sessions are missing";
  if (machine.status === 'unreachable' || machine.status === 'skipped') {
    return name + ' is unreachable — its sessions are missing';
  }
  return name + ' returned an error — its sessions are missing';
}

/**
 * The fleet status as
 * GROUPS, not one entry per member. `machines` is the envelope's `machines` (self first, so self is
 * skipped by its `ok` status). Members sharing a (machine_name, status) pair collapse into ONE group
 * whose `text` carries the " (N instances)" suffix — two registry rows advertising one display name
 * is exactly the case that printed the same line twice. The member ids ride along so the tooltip can
 * still tell the collapsed rows apart. Returns [] when every member answered.
 * @param {object[]} machines
 * @param {number} now  epoch ms; `as_of` is compared against it (injectable for tests)
 * @returns {{text: string, count: number, ids: string[]}[]}
 */
function recentFleetStatusGroups(machines, now = Date.now()) {
  const groups = [];
  const byKey = new Map();
  for (const machine of Array.isArray(machines) ? machines : []) {
    if (!machine || machine.status === 'ok') continue;
    const lib = typeof CTMMachineLabel !== 'undefined' ? CTMMachineLabel : null;
    const name = lib
      ? lib.nameOf({ machineName: machine.machine_name, hostname: machine.hostname, instanceId: machine.machine_id || machine.instanceId }, lib.ANOTHER)
      : (machine.machine_name || 'another machine');
    const id = String(machine.machine_id || name || '');
    const key = name + '\u0000' + machine.status;
    const seen = byKey.get(key);
    if (seen) {
      seen.count += 1;
      seen.ids.push(id);
      continue;
    }
    const group = { text: recentFleetStatusLine(machine, name, now), count: 1, ids: [id] };
    byKey.set(key, group);
    groups.push(group);
  }
  for (const group of groups) if (group.count > 1) group.text += ' (' + group.count + ' instances)';
  return groups;
}

// The tooltip's id — the value the trigger's aria-describedby resolves to.
const RECENT_FLEET_TIP_ID = 'recent-fleet-tip';

// Correction: this module owns NO listeners. Positioning and
// the Escape/dismissal behaviour belong to the ONE shared watcher in public/js/machine-pool-shared.js
// (machineInfoTipWatch), which the main page loads BEFORE this file (index.html: machine-pool-shared.js
// at the machines-scripts line, this file in the core block below it), so it self-installs on load and
// finds `#recent-fleet-info` — the wrapper keeps the shared `.machine-info` class for exactly that
// reason. The local document listener that used to live here is gone: it dismissed by id, un-scoped,
// and duplicated the card's.

/**
 * The ONE owner of `#recent-fleet-info` — the empty span the Recent Sessions header
 * row carries right before Clean Empty. It holds a focusable ⓘ button (`.machine-info-icon`) and the
 * tooltip it describes (`role="tooltip"`, shown by CSS on :hover / :focus-within, so the pointer may
 * travel onto the text without dismissing it). The wrapper carries the shared `.machine-info` class so
 * the shared watcher (machine-pool-shared.js machineInfoTipWatch) positions the tooltip and owns the
 * Escape key; this module attaches no listener of its own. Every line is written with textContent —
 * never innerHTML — because the strings carry machine names. Empty `groups` hides the whole element, so
 * an idle pane takes no height at all. A no-op without a DOM (node tests).
 * @param {{text: string, count: number, ids: string[]}[]} groups
 */
function renderRecentFleetStatus(groups) {
  if (typeof document === 'undefined' || !document) return;
  const host = document.getElementById('recent-fleet-info');
  if (!host) return;
  const list = (Array.isArray(groups) ? groups : []).filter((group) => group && String(group.text || '') !== '');
  host.textContent = '';
  host.hidden = list.length === 0;
  if (!list.length) return;
  host.className = 'machine-info';
  if (host.classList) host.classList.remove('machine-info-dismissed');
  const btn = document.createElement('button');
  btn.className = 'machine-info-icon';
  btn.textContent = 'ⓘ';
  btn.setAttribute('id', 'recent-fleet-info-btn');
  btn.setAttribute('type', 'button');
  btn.setAttribute('aria-describedby', RECENT_FLEET_TIP_ID);
  btn.setAttribute('aria-label', list.length + ' machine notice' + (list.length === 1 ? '' : 's'));
  const tip = document.createElement('span');
  tip.className = 'machine-info-tip';
  tip.setAttribute('id', RECENT_FLEET_TIP_ID);
  tip.setAttribute('role', 'tooltip');
  for (const group of list) {
    const lineEl = document.createElement('div');
    lineEl.className = 'machine-info-line';
    lineEl.textContent = String(group.text);
    // The ids stay for disambiguation — only the collapsed line needs them.
    if (Array.isArray(group.ids) && group.ids.length > 1) lineEl.title = group.ids.join(', ');
    tip.appendChild(lineEl);
  }
  host.appendChild(btn);
  host.appendChild(tip);
}

// The status icon a parsed list body implies. A fleet body was stamped (and its `machines`
// filled) by the server; a hub or machine body carries no `machines`, so the icon is hidden rather
// than left showing a previous fleet's failure.
function recentNoteFleetBody(body) {
  renderRecentFleetStatus(recentFleetStatusGroups((body && body.machines) || []));
  return body;
}

// The box half of a Recent load: GET through the hub proxy, stamped on arrival. NEVER throws — a
// failed box is an empty, NAMED list, never a hub fallback. Only a still-current load (token)
// may publish the failure text.
async function fetchMachineRecentRows(fetchImpl, base, load, labels) {
  const machine = load.source.machine;
  const name = (labels && labels.get ? labels.get(machine) : '') || machine;
  let status = 0;
  let code;
  try {
    const res = await fetchImpl(recentRequestUrl(base, load.source));
    status = res && Number(res.status) || 0;
    let body = null;
    try {
      body = await res.json();
    } catch {
      /* expected: an unreadable proxy body is a failed source, not a thrown load */
    }
    if (status >= 200 && status < 300) {
      const rows = Array.isArray(body) ? body : (Array.isArray(body?.sessions) ? body.sessions : []);
      return stampRecentRowsFromMachine(rows, machine, name);
    }
    code = body?.code || body?.error;
  } catch {
    /* expected: a transport failure (proxy timeout, refused connection) is a named empty list */
    status = 0;
  }
  if (load.token === recentMachineLoad.token) {
    recentMachineLoad.unavailable = recentMachineUnavailableText(status, code, name);
  }
  return [];
}

// Search flavour: `/api/sessions/search` answers `{results: [...]}`. A box's hits are its own
// rows, so they are stamped the same way, and the body it returns carries the source machine as
// `_machine` (provenance, not content) so the caller can tell whether the filter moved while the
// search was in flight without holding a variable of its own. A hub body is handed back
// untouched — `_machine` is then undefined. `filterOrSource` accepts either a filter value or a
// source object from recentSourceForFilter().
function stampRecentBodyFromSource(body, filterOrSource, labels) {
  const source = filterOrSource && filterOrSource.kind ? filterOrSource : recentSourceForFilter(filterOrSource);
  // The fleet status line is rendered from the body itself, so index.html's search call
  // site needs no extra line. A hub or machine body has no `machines`, so this clears the element.
  recentNoteFleetBody(body);
  if (!body) return body;
  // Every body names the SOURCE it answers (kind + machine), so the caller can drop a response
  // whose source is no longer the current one — including All (fleet) <-> Local (hub), which share
  // no machine id.
  if (source.kind !== 'machine') return Object.assign({}, body, { _sourceKey: recentSourceKey(source) });
  const machine = source.machine;
  const name = (labels && labels.get ? labels.get(machine) : '') || machine;
  return Object.assign({}, body, {
    _sourceKey: recentSourceKey(source),
    _machine: machine,
    results: Array.isArray(body.results) ? stampRecentRowsFromMachine(body.results, machine, name) : body.results,
  });
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    recentSourceKey, recentSourceForFilter, recentRequestUrl, stampRecentRowsFromMachine, recentMachineUnavailableText,
    recentMachineLoad, beginRecentLoad, recentSourceChanged, fetchMachineRecentRows, stampRecentBodyFromSource,
    recentNoteFleetBody, recentFleetStatusGroups, renderRecentFleetStatus,
  };
}
