//@provides: buildActiveSessionTree, limitActiveSessionTree, flattenActiveSessionTree, programRollup, programExpanded, programLanesChipHtml, ACTIVE_TREE_MAX_INDENT_DEPTH
// The Active
// Sessions TREE MODEL. One pure function decides every unit's section, order and depth BEFORE a
// single separator is emitted -- no pass after emission may reorder units.
//
// It owns NO grouping rule. Membership (which program, which row is the EM, which are the lanes)
// comes from `public/js/core/program-groups.js` `groupByProgram`; worker nesting comes from
// `public/js/core/worker-tree.js` `groupWorkerRows`. Both are resolved the same dual-runtime way
// program-group-render.js resolves them (browser global first, else require in node), so the
// desktop sidebar, the tests and any future screen cannot drift.
//
// Payload shapes: `entries` are the renderer's `[id, session]` pairs, and a session keeps its data
// under `.meta` (`program {id,label,role:'em'|'tl'}`, `agentRole`, `parentAgentSessionId`); a bare
// session row (no pair) is accepted too. Callers may override every reader through `deps`.
//
// No DOM, no module state, no re-sorting after the fact. Dual browser/node (worker-tree.js pattern):
// browser globals, plus module.exports for tests.

// Layout caps the indent at 3 levels; `aria-level` is never capped (that is the renderer's job).
const ACTIVE_TREE_MAX_INDENT_DEPTH = 3;

// Bucket section order is ACTIVE_STATUS_RANK order, with 'waiting' (Needs you) unchanged.
const ACTIVE_TREE_STATUS_RANK = { running: 0, resuming: 1, waiting: 2, idle: 3, exited: 4 };
const ACTIVE_TREE_UNKNOWN_RANK = 4;
const ACTIVE_TREE_PINNED_KEY = 'pinned';
const ACTIVE_TREE_FLAT_KEY = 'flat';
// Mode names: the section shape is driven by these, and only these.
const ACTIVE_TREE_GROUPED_MODES = ['grouped', 'by_project'];
const ACTIVE_TREE_ACTIVITY_MODE = 'by_activity';
const ACTIVE_TREE_TAB_ORDER_MODE = 'tab_order';

function _resolveGroupByProgram() {
  if (typeof groupByProgram === 'function') return groupByProgram;
  if (typeof require === 'function') {
    const mod = require('./program-groups.js');
    return mod && typeof mod.groupByProgram === 'function' ? mod.groupByProgram : null;
  }
  return null;
}

// The lane running/waiting tally lives in
// program-groups.js now, so the chip and the EM row's status read ONE object. Resolved the same
// dual-runtime way as groupByProgram above (browser global, else require in node).
function _resolveProgramLaneCounts() {
  if (typeof programLaneCounts === 'function') return programLaneCounts;
  if (typeof require === 'function') {
    const mod = require('./program-groups.js');
    return mod && typeof mod.programLaneCounts === 'function' ? mod.programLaneCounts : null;
  }
  return null;
}

// The ONE reader of the `program.emSessionId` stamp
// (program-em-resume.js#programEmIdFor, the same reader the off-list head's door uses), resolved the
// same dual-runtime way as the rules above so the tree and the page cannot drift. A program's lane
// rows carry the stamp even when the EM row is off the list, which is exactly the case the pinned
// comparator needs it for (see `_programItem`'s `pinKey`).
function _resolveProgramEmIdFor() {
  if (typeof programEmIdFor === 'function') return programEmIdFor;
  if (typeof require === 'function') {
    const mod = require('./program-em-resume.js');
    return mod && typeof mod.programEmIdFor === 'function' ? mod.programEmIdFor : null;
  }
  return null;
}

// The program's own EM id, read off its LANE rows (the caller's normalised rows name the program
// directly). '' when the reader is not loaded, or when no lane carries the stamp -- both fall back to
// the caller's `rep`, which is today's behaviour.
function _programEmIdOfLanes(programId, laneRows) {
  const fn = _resolveProgramEmIdFor();
  return fn ? _str(fn(programId, laneRows)).trim() : '';
}

// The
// spawner-SERVICE rule, resolved the same dual-runtime way as the program rule above.
function _resolveGroupByService() {
  if (typeof groupByService === 'function') return groupByService;
  if (typeof require === 'function') {
    const mod = require('./service-groups.js');
    return mod && typeof mod.groupByService === 'function' ? mod.groupByService : null;
  }
  return null;
}

function _resolveServiceChildChipHtml() {
  if (typeof serviceChildChipHtml === 'function') return serviceChildChipHtml;
  if (typeof require === 'function') {
    const mod = require('./service-groups.js');
    return mod && typeof mod.serviceChildChipHtml === 'function' ? mod.serviceChildChipHtml : null;
  }
  return null;
}

function _resolveGroupWorkerRows() {
  if (typeof groupWorkerRows === 'function') return groupWorkerRows;
  if (typeof require === 'function') {
    const mod = require('./worker-tree.js');
    return mod && typeof mod.groupWorkerRows === 'function' ? mod.groupWorkerRows : null;
  }
  return null;
}

// The USER-GROUP rule and its two
// pure helpers, resolved exactly like the program/service/worker rules above (browser global first,
// else require in node) so index.html stays wiring-only.
function _resolveUserGroupsModule() {
  if (typeof require === 'function') {
    try {
      const mod = require('./user-groups.js');
      return mod && typeof mod === 'object' ? mod : null;
    } catch { return null; }
  }
  return null;
}

function _resolveGroupByUserGroup() {
  if (typeof groupByUserGroup === 'function') return groupByUserGroup;
  const mod = _resolveUserGroupsModule();
  return mod && typeof mod.groupByUserGroup === 'function' ? mod.groupByUserGroup : null;
}

function _resolveUserGroupHeadHtml() {
  if (typeof userGroupHeadHtml === 'function') return userGroupHeadHtml;
  const mod = _resolveUserGroupsModule();
  return mod && typeof mod.userGroupHeadHtml === 'function' ? mod.userGroupHeadHtml : null;
}

// The head's reorder grip is the page's OWN `CTMActivePinOrder.handleHtml`
// (public/index.html:27021) -- one builder, so a pinned group head and a pinned session row cannot drift.
// Off the page (node, a test, a page that never loaded the module) it is absent and the head draws none.
function _groupGripHtml() {
  const api = typeof globalThis !== 'undefined' && globalThis ? globalThis.CTMActivePinOrder : null;
  return api && typeof api.handleHtml === 'function' ? api.handleHtml : null;
}

function _resolveUserGroupExpanded() {
  if (typeof userGroupExpanded === 'function') return userGroupExpanded;
  const mod = _resolveUserGroupsModule();
  return mod && typeof mod.userGroupExpanded === 'function' ? mod.userGroupExpanded : null;
}

function _userGroupHeadPrefix() {
  if (typeof GROUP_HEAD_PREFIX === 'string') return GROUP_HEAD_PREFIX; // the browser: user-groups.js global
  const mod = _resolveUserGroupsModule();
  return mod && typeof mod.GROUP_HEAD_PREFIX === 'string' ? mod.GROUP_HEAD_PREFIX : 'group-head:';
}

// The `active_pin_order` entry a pinned group occupies.
function _groupPinKey(id) {
  if (typeof GROUP_PIN_PREFIX === 'string') return GROUP_PIN_PREFIX + _str(id); // the browser: the same global
  const mod = _resolveUserGroupsModule();
  const prefix = mod && typeof mod.GROUP_PIN_PREFIX === 'string' ? mod.GROUP_PIN_PREFIX : 'group:';
  return prefix + _str(id);
}

function _str(value) {
  return value == null ? '' : String(value);
}

// How many pending grants an EM has, read from grant-card.js's background counter. Same
// resolve-a-global-first pattern as _resolveGroupByProgram, so public/index.html (size-frozen) needs
// no new dep: a caller may still inject `deps.pendingGrantsOf`. (The matching
// `pendingGrantErrorOf` seam was removed: the chip paints nothing for a failed read.)
function _resolvePendingGrantsOf() {
  if (typeof pendingGrantCountFor === 'function') return pendingGrantCountFor;
  if (typeof require === 'function') {
    const mod = require('./grant-card.js');
    return mod && typeof mod.pendingGrantCountFor === 'function' ? mod.pendingGrantCountFor : null;
  }
  return null;
}

// Is the program's main session
// absent? The page global is `programEmStateFor` in active-session-tree-ui.js -- resolved exactly like
// the grant counter above, so public/index.html (size-frozen) needs no new dep.
//
// There is deliberately NO `require` fallback: the UI module is a page IIFE that assigns `window.*` as
// it loads (`window.programEmStateFor` at its foot), so requiring it under node throws. Node callers
// inject the predicate through `helpers.programEmStateOf` instead, and with neither present this
// returns null and the head keeps today's markup byte for byte.
function _resolveProgramEmStateFor() {
  if (typeof programEmStateFor === 'function') return programEmStateFor;
  return null;
}

function _toArray(value) {
  if (Array.isArray(value)) return value.slice();
  if (value && typeof value !== 'string' && typeof value[Symbol.iterator] === 'function') {
    const out = [];
    for (const item of value) out.push(item);
    return out;
  }
  return [];
}

// A session's data lives under `.meta` on the wire; a flat row (the Recent payload) is read as-is.
function _metaOf(session) {
  if (session && typeof session === 'object') {
    return (session.meta && typeof session.meta === 'object') ? session.meta : session;
  }
  return {};
}

// The attempt facts a service child row draws, from either shape the client holds.
function _oneoffOfSession(session) {
  return _metaOf(session).oneoff || null;
}

function _normalizeRow(entry, index, deps) {
  const pair = Array.isArray(entry);
  const session = pair ? entry[1] : entry;
  const meta = _metaOf(session);
  const rawId = pair
    ? entry[0]
    : (session && typeof session === 'object'
      ? (session.id != null ? session.id : (session.sessionId != null ? session.sessionId : session.ctmSessionId))
      : '');
  const id = _str(rawId).trim();
  const agentRole = _str(meta.agentRole || meta.agent_role).trim();
  const parentId = String((typeof deps.parentIdOf === 'function'
    ? deps.parentIdOf(session)
    : (meta.parentAgentSessionId || meta.parent_agent_session_id)) || '').trim();
  const rawProgram = typeof deps.programOf === 'function' ? deps.programOf(session) : meta.program;
  const program = rawProgram && typeof rawProgram === 'object' ? rawProgram : null;
  // The spawner-SERVICE stamp and the attempt's own facts, read off the row
  // exactly the way `program` is (the same `meta`-or-row rule, the same caller override).
  const rawService = typeof deps.serviceOf === 'function' ? deps.serviceOf(session) : meta.parentService;
  const parentService = rawService && typeof rawService === 'object' ? rawService : null;
  const rawOneoff = typeof deps.oneoffOf === 'function' ? deps.oneoffOf(session) : meta.oneoff;
  const oneoff = rawOneoff && typeof rawOneoff === 'object' ? rawOneoff : null;
  const machine = _str(typeof deps.machineOf === 'function'
    ? deps.machineOf(session)
    : (meta.machine != null ? meta.machine : (session && typeof session === 'object' ? session.machine : ''))).trim();
  // The group membership stamp, read off the row exactly the way `program` is (the
  // same `meta`-or-row rule, the same caller override). Null for a row the server did not stamp.
  const rawGroup = typeof deps.groupOf === 'function' ? deps.groupOf(session) : meta.group;
  const group = rawGroup && typeof rawGroup === 'object' && _str(rawGroup.id).trim() ? rawGroup : null;
  return { id: id, session: session, entry: pair ? entry : [id, session], index: index, agentRole: agentRole, parentId: parentId, program: program, parentService: parentService, oneoff: oneoff, machine: machine, group: group };
}

// The program a row belongs to (`meta.program.id`) -- the unit a group holds, as opposed to the
// session a lane names. '' for a row with no program stamp.
function _programIdOfRow(row) {
  const program = row && row.program;
  if (!program || typeof program !== 'object') return '';
  return _str(program.id).trim();
}

// A worker/native row is a CHILD row, never a root of its own. The agentRole rule is the
// spec's; `deps.isWorker` is honoured too so a caller's own predicate cannot be ignored.
function _isWorkerRow(row, deps) {
  if (typeof deps.isWorker === 'function' && deps.isWorker(row.session) === true) return true;
  return row.agentRole === 'worker' || row.agentRole === 'native';
}

// The session's stored pin flag. Production injects `sessionLifecycleView(s).pinned`.
function _isPinnedSession(session, deps) {
  if (typeof deps.isPinned === 'function') return deps.isPinned(session) === true;
  const meta = _metaOf(session);
  return meta.lifecyclePinned === true || meta.pinned === true;
}

function _bucketOf(deps, id, session) {
  if (typeof deps.bucketOf !== 'function') return 'idle';
  return _str(deps.bucketOf(id, session));
}

function _rankOf(bucket) {
  const rank = ACTIVE_TREE_STATUS_RANK[bucket];
  return typeof rank === 'number' ? rank : ACTIVE_TREE_UNKNOWN_RANK;
}

function _compareWith(fn, a, b) {
  if (typeof fn !== 'function') return 0;
  // A degenerate program (no EM, no lanes) has no representative entry: never hand a comparator a
  // null just to discover it did not expect one.
  if (a == null || b == null) return 0;
  const value = fn(a, b);
  return typeof value === 'number' && value === value ? value : 0;
}

// compareRows/comparePinned decide the order; the input index only breaks a tie, so a caller's
// comparator never has to be a total order for the tree to be deterministic.
function _sortItems(items, compare) {
  return items.slice().sort((a, b) => {
    const byUser = compare(a, b);
    if (byUser < 0) return -1;
    if (byUser > 0) return 1;
    return a.index - b.index;
  });
}

function _sortRowsByRowsComparator(rows, deps) {
  return rows.slice().sort((a, b) => {
    const byUser = _compareWith(deps.compareRows, a.entry, b.entry);
    if (byUser < 0) return -1;
    if (byUser > 0) return 1;
    return a.index - b.index;
  });
}

/**
 * `members` is the EM entry plus the TL entries (`[[id, session]...]`), never a worker.
 * `waiting` wins outright (the needs-you bucket outranks running, which outranks idle); otherwise it is
 * the bucket of the lowest ACTIVE_STATUS_RANK. An unknown/empty bucket ranks last; no members at
 * all reads as `idle`. Never throws.
 */
function programRollup(members, bucketOf) {
  const list = _toArray(members);
  const read = typeof bucketOf === 'function' ? bucketOf : null;
  let best = '';
  let bestRank = Infinity;
  for (const member of list) {
    const pair = Array.isArray(member) ? member : [member && member.id, member];
    const bucket = read ? _str(read(pair[0], pair[1])) : 'idle';
    if (bucket === 'waiting') return 'waiting';
    const rank = _rankOf(bucket);
    if (rank < bestRank) {
      bestRank = rank;
      best = bucket;
    }
  }
  return best === '' ? 'idle' : best;
}

/**
 * The explicit `program_expanded` boolean wins; while a filter is active every program
 * with a matching member is shown expanded and the stored pref is not consulted. The default is
 * collapsed (`false`).
 */
function programExpanded(expandedMap, programId, options) {
  const opts = options && typeof options === 'object' ? options : {};
  if (opts.filtering === true) return true;
  if (!expandedMap || typeof expandedMap !== 'object') return false;
  const explicit = expandedMap[_str(programId)];
  return typeof explicit === 'boolean' ? explicit : false;
}

function _sessionRoot(row, workers, leadless) {
  const root = { kind: 'session', id: row.id, entry: row.entry, workers: workers };
  if (leadless) root.leadless = true;
  return root;
}

// The two flags, read off the row's payload value (lib/program/payload-program.js stamps
// `ended` on an ended lane's value, plus `endedKept` while the lane's session is kept). The EM row and
// a non-program row carry neither, so they are never "ended". Absent = open, exactly as the payload
// spells it — the tree never infers an end from anything else.
function _laneEnded(program) {
  return Boolean(program && typeof program === 'object' && program.ended === true);
}

function _laneEndedKept(program) {
  return Boolean(program && typeof program === 'object' && program.endedKept === true);
}

/**
 * The chip an ended lane that is STILL LISTED carries: `ended · closing` while its
 * session is closing, `ended · kept` while the SA's keep window (the hour) holds it. Both strings are
 * module literals — a lane never contributes text — and the caller's `escHtml` is the one escaper, as
 * everywhere else here. `''` for an open lane, so a lane row's chip bytes are unchanged.
 */
function _laneEndedChipHtml(ended, endedKept, h) {
  if (ended !== true) return '';
  const esc = h && typeof h.escHtml === 'function' ? h.escHtml : _str;
  const kept = endedKept === true;
  const text = kept ? 'ended · kept' : 'ended · closing';
  const title = kept
    ? 'Lane ended — its session is being kept for now'
    : 'Lane ended — its session is closing';
  return '<span class="session-lifecycle-chip program-lane-chip ended' + (kept ? ' kept' : '')
    + '" data-lane-chip="ended" data-lane-chip-state="' + (kept ? 'kept' : 'closing')
    + '" title="' + esc(title) + '">' + esc(text) + '</span>';
}

// Root (program): the EM row (or null), one entry per TL lane with the workers nested under it,
// rollup, the counts (TL rows only) and the pin verdict.
// `workers` carries the EM's own nested rows: makes a depth-0 lead's children depth-1 rows, and
// the EM is a depth-0 lead -- without this a worker of an EM would be silently dropped.
function _programItem(group, deps, workersOf, pendingGrantsOf) {
  const program = group && group.program && typeof group.program === 'object' ? group.program : {};
  const programId = _str(program.id);
  const label = program.label == null ? programId : _str(program.label);
  const emRow = group && group.em ? group.em : null;
  const laneRows = [];
  for (const lane of (group && group.lanes) || []) {
    if (lane && lane.tl) laneRows.push(lane.tl);
  }
  const members = [];
  if (emRow) members.push(emRow.entry);
  for (const tl of laneRows) members.push(tl.entry);
  let rollup = programRollup(members, (id, session) => _bucketOf(deps, id, session));
  const orderedLanes = _sortRowsByRowsComparator(laneRows, deps);
  const lanes = orderedLanes.map((tl) => {
    const ended = _laneEnded(tl.program);
    return { entry: tl.entry, workers: workersOf(tl.id), ended: ended, endedKept: ended && _laneEndedKept(tl.program) };
  });
  // A pending grant waiting on the OWNER is "Needs you" even while the EM itself is idle, so the
  // program rolls up to `waiting` — that is the whole point of the count chip.
  // The chip counts OPEN lanes only — an ended lane whose session is still listed
  // is not work the program has left, and this number being too big was exactly the confusion.
  const counts = { lanes: lanes.filter((lane) => lane.ended !== true).length, running: 0, waiting: 0 };
  const grants = emRow ? Math.max(0, Math.floor(Number(pendingGrantsOf(emRow.id)) || 0)) : 0;
  if (grants > 0) {
    // Written only when there is one, so a zero-grant program's counts object — and every byte the
    // tree and its chip emit for it — stays identical to the earlier output.
    counts.grants = grants;
    rollup = 'waiting';
  }
  // The loop moved to program-groups.js (`programLaneCounts`), so the chip and the row's status
  // read one counts object. The bytes of every counts field are unchanged.
  // No second implementation: program-groups.js is loaded wherever this tree is (it also supplies
  // groupByProgram, without which there are no program roots at all).
  const laneCountsOf = _resolveProgramLaneCounts();
  const lc = laneCountsOf ? laneCountsOf(orderedLanes, (id, session) => _bucketOf(deps, id, session)) : { running: 0, waiting: 0 };
  counts.running = lc.running;
  counts.waiting = lc.waiting;
  let index = Infinity;
  if (emRow && emRow.index < index) index = emRow.index;
  for (const tl of laneRows) if (tl.index < index) index = tl.index;
  // When the EM row is not in this list the program's pin rides the OTHER member rows --
  // `program.emPinned`, stamped by the box that owns the program (optional: `true` | `false` | absent).
  // Absent (the EM row is not in its box's list at all) reads unpinned, so no ghost pin.
  const pinned = emRow
    ? _isPinnedSession(emRow.session, deps)
    : laneRows.some((tl) => !!(tl.program && tl.program.emPinned === true));
  const root = {
    kind: 'program',
    programId: programId,
    label: label,
    em: emRow ? emRow.entry : null,
    workers: emRow ? workersOf(emRow.id) : [],
    lanes: lanes,
    rollup: rollup,
    counts: counts,
    pinned: pinned,
  };
  const rep = emRow ? emRow.entry : (orderedLanes.length ? orderedLanes[0].entry : null);
  // With the EM row off the list `rep` is a LANE (or null) -- a key no client order
  // holds -- so the pinned section ranked the whole program LAST for as long as the EM row was missing
  // (a restart, an EM resume), and the row drifted DOWN inside Pinned. `pinKey` is a DEDICATED
  // comparator entry whose [0] is the program's OWN EM id (`program.emSessionId`, read off the lanes
  // through the same reader the off-list head's door uses), used ONLY by the pinned sort in
  // `buildActiveSessionTree`. `rep` is unchanged, so the group/section rules (`groupKeyOf`, the
  // per-section comparator) still see exactly the key they always did. When no lane carries the stamp
  // the fallback is today's behaviour (`pinKey` null -> the pinned sort uses `rep`).
  const pinEmId = emRow ? '' : _programEmIdOfLanes(programId, laneRows);
  // [1] is the first lane's session, a stand-in that keeps the entry the shape every comparator already
  // expects (`[id, session]`); only [0] -- the EM id -- is ever read by the pinned comparator.
  const pinKey = pinEmId ? [pinEmId, orderedLanes.length ? orderedLanes[0].entry[1] : null] : null;
  return {
    root: root, rep: rep, pinKey: pinKey, id: programId, session: emRow ? emRow.session : null,
    index: index === Infinity ? 0 : index, pinned: pinned, bucket: rollup, program: true,
  };
}

// The synthetic spawner-service head — one depth-0 row keyed
// `service-head:<machine>|<key>`, its members at depth 1, exactly like a program head's shape. The
// head's section is the ROLLUP of its children's buckets (the rule), so a queue whose attempts are
// running reads as a Running row; its children are never roots and never counted in a section.
function _serviceItem(head, deps, workersOf) {
  const kids = Array.isArray(head && head.kids) ? head.kids : [];
  const members = kids.map((kid) => kid.entry);
  const rollup = programRollup(members, (id, session) => _bucketOf(deps, id, session));
  let index = Infinity;
  for (const kid of kids) if (kid.index < index) index = kid.index;
  return {
    root: {
      kind: 'service',
      key: _str(head.key),
      machine: _str(head.machine),
      serviceKey: _str(head.serviceKey),
      service: head.service || null,
      label: _str(head.label),
      counts: head.counts || { running: kids.length, queued: 0, red: false, redTest: '' },
      kids: members,
    },
    rep: members.length ? members[0] : null,
    id: _str(head.key),
    session: kids.length ? kids[0].session : null,
    index: index === Infinity ? 0 : index,
    pinned: false,
    bucket: rollup,
    program: false,
    service: true,
  };
}

// The service head renders through the
// ONE group head (`user-groups.js#userGroupHeadHtml`) as a `kind:'system'` group -- the same wrapper,
// the same rollup chip, the same `group_expanded` pref, keyed by the service key. It keeps the EXACT
// class list the sidebar has always drawn for it (the `service-head` token) and draws
// no ×, no pin and no rename (`kind:'system'`: the reaper owns its close).
const SERVICE_HEAD_CLASS = 'session-group program-head service-head';
const SERVICE_HEAD_ROW_CLASS = 'session-item program-head service-head';

/**
 * The service head's own payload: the key it groups by, the label it draws and the counts its chip
 * reports. Read in ONE place so the head's `title` and the chip's text can never disagree.
 */
function _serviceHeadModel(root) {
  const r = root && typeof root === 'object' ? root : {};
  const counts = r.counts && typeof r.counts === 'object' ? r.counts : {};
  const key = _str(r.key);
  const running = Math.max(0, Math.floor(Number(counts.running) || 0));
  const queued = Math.max(0, Math.floor(Number(counts.queued) || 0));
  return {
    key: key,
    label: r.label != null ? _str(r.label) : key,
    serviceKind: _str(r.service && r.service.kind),
    machine: _str(r.machine),
    rollup: _str(r.rollup) || 'idle',
    // The service head has always summarised itself with the queue numbers its label already names
    // ("N running · N queued"), not the group head's "N sessions" -- the SAME visible text as today.
    summary: running + ' running · ' + queued + ' queued',
    // The shared rollup chip counts SESSIONS: the attempts this head is actually holding.
    chipCounts: { sessions: _toArray(r.kids).length, running: running, waiting: 0 },
  };
}

/**
 * The synthetic spawner-SERVICE head — one depth-0 row carrying
 * the service label (`service-head:<machine>|<key>` as its key, the `program-head:` precedent's own
 * shape), rendered by the ONE group head as a `kind:'system'` group. It lives HERE rather than in
 * public/index.html's `syntheticHeadHtml` because that file is a frozen boot snapshot (a frozen file
 * may only shrink), and this is the same pattern `_laneEndedChipHtml` already uses for chrome the
 * frozen file must not grow. A caller may still override it with `opts.serviceHeadHtml`. Every dynamic
 * value goes through the caller's `escHtml`.
 */
function _serviceHeadHtml(root, h) {
  const helpers = h && typeof h === 'object' ? h : {};
  const model = _serviceHeadModel(root);
  const head = _resolveUserGroupHeadHtml();
  // A tree loaded without user-groups.js (the module index.html loads unconditionally) still draws its
  // service head: the earlier bytes, so a missing module degrades to today's picture, never to a
  // parent-less group of attempt rows.
  if (typeof head !== 'function') {
    const esc = typeof helpers.escHtml === 'function' ? helpers.escHtml : _str;
    return '<div class="session-group program-head service-head" data-service-key="' + esc(model.key) + '"'
      + ' data-service-kind="' + esc(model.serviceKind) + '" data-service-machine="' + esc(model.machine) + '">'
      + '<div class="session-item program-head service-head" data-depth="0" aria-level="1"'
      + ' data-status-bucket="' + esc(model.rollup) + '" title="' + esc(model.summary) + '">'
      + '<span class="dot"></span><span class="label">' + esc(model.label) + '</span></div></div>';
  }
  return head({
    kind: 'system',
    groupId: model.key,
    name: model.label,
    counts: model.chipCounts,
    rollup: model.rollup,
  }, {
    escHtml: helpers.escHtml,
    jsArg: helpers.jsArg,
    expanded: helpers.expanded !== false,
    chipHtml: typeof helpers.chipHtml === 'string' ? helpers.chipHtml : '',
    filtering: helpers.filtering === true,
    headClass: SERVICE_HEAD_CLASS,
    rowClass: SERVICE_HEAD_ROW_CLASS,
    summary: model.summary,
    // The three names this head has always carried. The membership itself is never written
    // anywhere -- it stays derived from the one-off ledger (lib/oneoff/payload.js).
    dataAttrs: {
      'data-service-key': model.key,
      'data-service-kind': model.serviceKind,
      'data-service-machine': model.machine,
    },
  });
}

/**
 * One USER-GROUP root:
 * the head's rollup (`programRollup` over the group's live members, where a PROGRAM member contributes
 * its OWN rollup), the member models in `position` order, and the group's pin (the group holds
 * the pin, never the member row).
 *
 * `programItems` maps a claimed program id to the program item the program rule already built over
 * this group's rows, so a program member renders INSIDE the group -- its head, its lanes and its
 * collapse rules unchanged.
 */
function _userGroupItem(group, deps, workersOf, programItems) {
  const id = _str(group && group.id).trim();
  // Members render in the server's `position` order; ties fall back to the caller's own row
  // order so a hand-written list still yields a deterministic tree.
  const list = _toArray(group && group.members).slice().sort((a, b) => {
    const pa = Number(a && a.group && a.group.position) || 0;
    const pb = Number(b && b.group && b.group.position) || 0;
    return pa === pb ? a.index - b.index : pa - pb;
  });
  const units = [];
  const seenPrograms = new Set();
  for (const row of list) {
    const programId = _programIdOfRow(row);
    const item = programId && programItems ? programItems.get(programId) : null;
    if (item) {
      // The program is ONE member unit -- the EM row is the member key, and every other row of
      // that program renders inside the program item, never as a second member.
      if (seenPrograms.has(programId)) continue;
      seenPrograms.add(programId);
      units.push({ id: row.id, entry: row.entry, session: row.session, index: row.index, bucket: item.bucket, model: item.root });
      continue;
    }
    units.push({
      id: row.id, entry: row.entry, session: row.session, index: row.index,
      bucket: _bucketOf(deps, row.id, row.session), model: _sessionRoot(row, workersOf(row.id), false),
    });
  }
  const buckets = new Map(units.map((unit) => [_str(unit.id), unit.bucket]));
  const rollup = programRollup(units.map((unit) => unit.entry), (bucketId) => (buckets.has(_str(bucketId)) ? buckets.get(_str(bucketId)) : 'idle'));
  const counts = { sessions: units.length, running: 0, waiting: 0 };
  for (const unit of units) {
    if (unit.bucket === 'running') counts.running += 1;
    else if (unit.bucket === 'waiting') counts.waiting += 1;
  }
  let index = Infinity;
  for (const row of list) if (row.index < index) index = row.index;
  const pinned = !!(group && group.pinned === true);
  const lead = units.length ? units[0] : null;
  const root = {
    kind: 'user-group',
    groupId: id,
    id: id,
    name: group && group.name != null ? _str(group.name) : id,
    groupKind: _str(group && group.kind) || 'user',
    pinned: pinned,
    members: units.map((unit) => unit.model),
    // The lead member's own entry, so a caller that reads `root.entry` (the grouped-mode project key,
    // the selected-tab check) sees the same shape a program or session root carries.
    entry: lead ? lead.entry : null,
    rollup: rollup,
    counts: counts,
  };
  return {
    root: root,
    // A pinned group is ordered in the pinned section by the very entry the client writes into
    // `active_pin_order` at the transferred member's index when a member's pin is transferred to the
    // group.
    rep: [_groupPinKey(id), lead ? lead.session : null],
    id: id,
    session: lead ? lead.session : null,
    index: index === Infinity ? 0 : index,
    pinned: pinned,
    bucket: rollup,
    program: false,
    service: false,
  };
}

/**
 * Places every `[id, session]` entry into the one section it belongs to, in the one order it
 * renders in, before anything is emitted. See the module header for the deps contract.
 *
 * @returns {{sections: Array<{kind: 'pinned'|'bucket'|'group'|'flat', key: string, count: number,
 *           roots: Array<object>}>}}
 */
function buildActiveSessionTree(entries, deps) {
  const d = deps && typeof deps === 'object' ? deps : {};
  const list = _toArray(entries);
  const rows = [];
  for (let i = 0; i < list.length; i += 1) rows.push(_normalizeRow(list[i], i, d));

  const visibleIds = new Set();
  for (const row of rows) if (row.id) visibleIds.add(row.id);

  // The ONE worker-nesting rule (worker-tree.js), run once over the whole list so a worker nests
  // under its real lead wherever that lead sits (a plain root, a lane, or a program EM).
  const groupWorkerRowsFn = _resolveGroupWorkerRows();
  const ingested = typeof groupWorkerRowsFn === 'function'
    ? groupWorkerRowsFn(rows, visibleIds)
    : null;
  const nestedByParent = ingested && ingested.nestedByParent instanceof Map ? ingested.nestedByParent : new Map();
  const placed = new Set();
  for (const kids of nestedByParent.values()) {
    for (const kid of kids) placed.add(kid);
  }
  const workersOf = (leadId) => {
    const kids = leadId ? nestedByParent.get(leadId) : null;
    return Array.isArray(kids) ? kids.map((kid) => kid.entry) : [];
  };

  const plainRows = [];
  const workerRows = [];
  for (const row of rows) (_isWorkerRow(row, d) ? workerRows : plainRows).push(row);

  // The rule order is USER GROUP -> program -> service. The user-group rule runs
  // FIRST over the non-worker rows; what it claims is built inside the group, and only the rows it
  // leaves reach the program rule -- so a grouped program is never also a top-level root.
  const groupByUserGroupFn = _resolveGroupByUserGroup();
  const userGrouped = typeof groupByUserGroupFn === 'function'
    ? (groupByUserGroupFn(plainRows, { idOf: (row) => row.id, groupOf: (row) => row.group }) || { groups: [], rest: plainRows })
    : { groups: [], rest: plainRows };
  // The member unit is the PROGRAM, so every row of a program whose EM is a member travels with
  // it -- a lane of a grouped program must never also root itself in a bucket section.
  const claimedProgramIds = new Set();
  for (const row of plainRows) {
    if (!row.group) continue;
    const programId = _programIdOfRow(row);
    if (programId) claimedProgramIds.add(programId);
  }
  const inClaimedProgram = (row) => {
    const programId = _programIdOfRow(row);
    return !!programId && claimedProgramIds.has(programId);
  };
  const memberRows = plainRows.filter((row) => !!row.group || inClaimedProgram(row));
  const programRows = plainRows.filter((row) => !row.group && !inClaimedProgram(row));

  // The ONE program rule (program-groups.js) runs over the non-worker rows: a worker is a member
  // through its lead, and its nesting is already decided above.
  const groupByProgramFn = _resolveGroupByProgram();
  const grouped = typeof groupByProgramFn === 'function'
    ? (groupByProgramFn(programRows) || { programs: [], rest: programRows })
    : { programs: [], rest: programRows };

  const items = [];
  const resolvedPendingGrantsOf = _resolvePendingGrantsOf();
  const pendingGrantsOf = typeof d.pendingGrantsOf === 'function'
    ? d.pendingGrantsOf
    : (typeof resolvedPendingGrantsOf === 'function' ? resolvedPendingGrantsOf : () => 0);
  // The program rule runs a SECOND time over the rows a group claimed, so a program member
  // renders inside its group with its own head, lanes and collapse rule unchanged.
  const groupProgramItems = new Map();
  if (memberRows.length && typeof groupByProgramFn === 'function') {
    const claimed = groupByProgramFn(memberRows) || { programs: [] };
    for (const programGroup of claimed.programs || []) {
      const item = _programItem(programGroup, d, workersOf, pendingGrantsOf);
      groupProgramItems.set(_str(item.id), item);
    }
  }
  for (const group of userGrouped.groups || []) items.push(_userGroupItem(group, d, workersOf, groupProgramItems));
  for (const group of grouped.programs || []) items.push(_programItem(group, d, workersOf, pendingGrantsOf));
  // Then the spawner-SERVICE rule over what the program rule left -- a row with a
  // `parentService` nests under its service head, every other row stays a root in its own right.
  const groupByServiceFn = _resolveGroupByService();
  const serviced = typeof groupByServiceFn === 'function'
    ? (groupByServiceFn(grouped.rest || [], { queues: d.serviceQueues }) || { roots: grouped.rest || [], serviceHeads: [] })
    : { roots: grouped.rest || [], serviceHeads: [] };
  for (const head of serviced.serviceHeads || []) items.push(_serviceItem(head, d, workersOf));
  for (const row of serviced.roots || []) {
    items.push({
      root: _sessionRoot(row, workersOf(row.id), false), rep: row.entry, id: row.id, session: row.session,
      index: row.index, pinned: _isPinnedSession(row.session, d), bucket: _bucketOf(d, row.id, row.session), program: false,
    });
  }
  // A worker whose lead is not in the entries is promoted to a root so no row the caller handed us
  // is lost (it is never a lane, and it is never pinned -- pins the EM only).
  for (const row of workerRows) {
    if (placed.has(row)) continue;
    items.push({
      root: _sessionRoot(row, [], true), rep: row.entry, id: row.id, session: row.session,
      index: row.index, pinned: false, bucket: _bucketOf(d, row.id, row.session), program: false,
    });
  }

  const sections = [];
  const pinnedItems = [];
  const restItems = [];
  for (const item of items) (item.pinned ? pinnedItems : restItems).push(item);

  if (pinnedItems.length) {
    // A program whose EM row is off the list ranks by its EM id (`pinKey`) rather than the first
    // lane `rep` holds, so the pinned order does not depend on the EM row being present.
    const ordered = _sortItems(pinnedItems, (a, b) => _compareWith(d.comparePinned, a.pinKey || a.rep, b.pinKey || b.rep));
    sections.push({ kind: 'pinned', key: ACTIVE_TREE_PINNED_KEY, count: ordered.length, roots: ordered.map((item) => item.root) });
  }

  const mode = _str(d.mode) || ACTIVE_TREE_ACTIVITY_MODE;
  if (mode === ACTIVE_TREE_TAB_ORDER_MODE) {
    // tab_order keeps the caller's own order verbatim -- one flat section, no buckets.
    const ordered = _sortItems(restItems, () => 0);
    if (ordered.length) {
      sections.push({ kind: 'flat', key: ACTIVE_TREE_FLAT_KEY, count: ordered.length, roots: ordered.map((item) => item.root) });
    }
    return { sections: sections };
  }

  // Inside a section every root shares that section's bucket, so the caller may hand us a
  // comparator bound to the SECTION (compareRows ranks by each row's OWN status first, which would push
  // an idle EM whose program rolls up to `running` behind every running session in the Running section).
  const rowCompare = (a, b) => (typeof d.compareInBucket === 'function'
    ? _compareWith((x, y) => d.compareInBucket(x, y, a.bucket), a.rep, b.rep)
    : _compareWith(d.compareRows, a.rep, b.rep));
  const ordered = _sortItems(restItems, rowCompare);
  if (ACTIVE_TREE_GROUPED_MODES.indexOf(mode) !== -1) {
    // Grouped modes: one section per key, in first-appearance order AFTER the compareRows sort.
    const byKey = new Map();
    for (const item of ordered) {
      const key = _str(typeof d.groupKeyOf === 'function' ? d.groupKeyOf(item.root) : '');
      if (!byKey.has(key)) byKey.set(key, []);
      byKey.get(key).push(item);
    }
    for (const [key, group] of byKey) {
      sections.push({ kind: 'group', key: key, count: group.length, roots: group.map((item) => item.root) });
    }
    return { sections: sections };
  }

  // by_activity: one section per non-empty bucket, in ACTIVE_STATUS_RANK order.
  const byBucket = new Map();
  for (const item of ordered) {
    if (!byBucket.has(item.bucket)) byBucket.set(item.bucket, []);
    byBucket.get(item.bucket).push(item);
  }
  const buckets = Array.from(byBucket.keys()).sort((a, b) => _rankOf(a) - _rankOf(b));
  for (const bucket of buckets) {
    const group = byBucket.get(bucket);
    sections.push({ kind: 'bucket', key: bucket, count: group.length, roots: group.map((item) => item.root) });
  }
  return { sections: sections };
}

/**
 * The lanes disclosure chip: the ONLY program chrome. `<button>`; the arrow is its own
 * span so the text reads `▸ 4 lanes · 1 approval waiting · 1 needs you · 2 running`; no cost text, ever.
 * Every dynamic value goes through the caller's `escHtml` (html text) and `jsArg` (the inline
 * handler's string literal), never the raw value. Never throws.
 *
 * `counts.grants` (the EM's pending grants) is emitted BEFORE "needs you" — the state the
 * owner has to act on reads first.
 *
 * A FAILED count read is SILENT here — no
 * ` · grants ?` text and no failure tooltip. The older rule
 * ("a refusal must not look exactly like
 * zero") is superseded: "a warning in another form is still a warning". With no count the chip paints
 * nothing for grants; the campaign's own console.debug (grant-card.js) is the only trace.
 *
 * A program with NO EM row draws the
 * synthetic head, and that head is the only place the owner can close an orphaned program — so the
 * chip grows a close control there and nowhere else. A program whose EM is present keeps the EM row's
 * own × (public/index.html:27003) as its one close affordance.
 */
function programLanesChipHtml(root, expanded, h) {
  return containerChipHtml(root, expanded, h, PROGRAM_CHIP_OPTIONS);
}

/**
 * The ONE disclosure chip, shared by the program head and the user-group head: `<button>`
 * with its arrow in its own span, the counts as plain escaped text, and the same "needs you before
 * running" precedence (the chip ellipsizes when the row is tight, and the waiting count is the part
 * the owner must not lose). Every dynamic value goes through the caller's `escHtml` (html text) and
 * `jsArg` (the inline handler's string literal), never the raw value. Never throws.
 *
 * `options` names what differs between the two heads, and every default reproduces the program chip
 * byte for byte (the program/service fixtures are unchanged)
 *   noun ('lane'), countKey ('lanes'), idAttr ('data-program-id'), idOf (r => r.programId),
 *   chipClass ('program-lanes-chip'), toggleFn ('toggleProgramLanes'),
 *   keydownFn ('_programChipKeydown'), controlsPrefix ('program-lanes-'),
 *  grants (true -- the EM's pending grants ride beside the count), emClose (true -- the
 *   EM-less-head close control).
 *
 * An EM-less head whose program
 * has NO listed EM row also gains the "main session not running" text and a Resume control, in front
 * of the ×. The decision is the predicate (`helpers.programEmStateOf`, else the page global
 * `programEmStateFor`), never `r.em === null` alone -- the tree runs after the filters.
 */
function containerChipHtml(root, expanded, h, options) {
  const opts = options && typeof options === 'object' ? options : {};
  const helpers = h && typeof h === 'object' ? h : {};
  const esc = typeof helpers.escHtml === 'function' ? helpers.escHtml : _str;
  const js = typeof helpers.jsArg === 'function' ? helpers.jsArg : esc;
  const r = root && typeof root === 'object' ? root : {};
  const noun = _str(opts.noun) || 'lane';
  const countKey = _str(opts.countKey) || 'lanes';
  const id = _str(typeof opts.idOf === 'function' ? opts.idOf(r) : r.programId);
  const counts = r.counts && typeof r.counts === 'object' ? r.counts : {};
  const count = Math.max(0, Math.floor(Number(counts[countKey]) || 0));
  const running = Math.max(0, Math.floor(Number(counts.running) || 0));
  const waiting = Math.max(0, Math.floor(Number(counts.waiting) || 0));
  const grants = opts.grants === false ? 0 : Math.max(0, Math.floor(Number(counts.grants) || 0));
  // The owner's pending grants ride beside the lanes count. A failed count read paints
  // NOTHING here (no ` · grants ?`, no failure `title`): with no count the chip shows the lanes alone.
  const isOpen = expanded === true;
  let text = count + ' ' + noun + (count === 1 ? '' : 's');
  // (design rule: the grants count reads in plain words, never a bare fragment):
  // the count is in plain words — `1 approval waiting` / `N approvals waiting` — never the bare
  // ` · N to approve` fragment. Zero (or an unknown count) paints nothing about approvals at all.
  if (grants > 0) text += ' · <span class="program-lanes-waiting">' + grants + (grants === 1 ? ' approval waiting' : ' approvals waiting') + '</span>';
  // "needs you" before "running": the chip ellipsizes when the row is tight, and the waiting count
  // is the part the owner must not lose.
  if (waiting > 0) text += ' · <span class="program-lanes-waiting">' + waiting + ' needs you</span>';
  if (running > 0) text += ' · ' + running + ' running';
  const chipHtml = '<button type="button" class="' + (_str(opts.chipClass) || 'program-lanes-chip') + '"'
    + ' ' + (_str(opts.idAttr) || 'data-program-id') + '="' + esc(id) + '"'
    + ' aria-expanded="' + (isOpen ? 'true' : 'false') + '"'
    + ' aria-controls="' + (_str(opts.controlsPrefix) || 'program-lanes-') + esc(id) + '"'
    + ' onclick="' + (_str(opts.toggleFn) || 'toggleProgramLanes') + '(\'' + js(id) + '\', event)"'
    + ' onkeydown="' + (_str(opts.keydownFn) || '_programChipKeydown') + '(event, \'' + js(id) + '\')">'
    + '<span class="program-lanes-arrow" aria-hidden="true">' + (isOpen ? '▾' : '▸') + '</span>'
    + text + '</button>';
  // The EM-less head's close control. `data-program-close` is read by the delegated handler in
  // active-session-tree-ui.js; the id is escaped the same way as the chip's own.
  if (opts.emClose === false || r.em) return chipHtml;
  // The head also says WHY it has no EM and offers the one action back.
  const stateOf = typeof helpers.programEmStateOf === 'function' ? helpers.programEmStateOf : _resolveProgramEmStateFor();
  const emState = typeof stateOf === 'function' ? stateOf(id) : null;
  return chipHtml + _programEmMissingHtml(id, emState, esc)
    + '<button type="button" class="program-close-btn" data-program-close="' + esc(id) + '"'
    + ' title="Close this program" aria-label="Close this program">&times;</button>';
}

/**
 * The reason text
 * and the ONE action of an EM-less program head, emitted between the chip and the × only when the
 * Predicate says the main session is provably absent. `''` for every other state -- a present EM,
 * a filtered-out EM, a cross-machine (CLAIM) program, or no resolver at all -- so the head stays byte
 * identical to today. Every dynamic value goes through the caller's `escHtml`.
 */
function _programEmMissingHtml(id, state, esc) {
  if (!state || state.absent !== true) return '';
  return '<span class="program-em-missing" title="The program\'s main session is closed; its lanes keep running. Resume brings it back as the same session.">main session not running</span>'
    + '<button type="button" class="program-resume-btn" data-program-resume="' + esc(id) + '"'
    + ' data-program-machine="' + esc(_str(state.machine)) + '">Resume</button>';
}

// The program chip's own option set: every default of `containerChipHtml`, spelled once so the shared
// function never has to guess which head called it.
const PROGRAM_CHIP_OPTIONS = { noun: 'lane', countKey: 'lanes' };

// The user-group chip: "N sessions · k needs you · j running", toggled by the group
// module's own handler, with its own id attribute -- no program or grant chrome is drawn for a group.
const USER_GROUP_CHIP_OPTIONS = {
  noun: 'session', countKey: 'sessions', idAttr: 'data-group-id',
  idOf: (r) => (r && r.groupId != null ? r.groupId : (r && r.id)),
  chipClass: 'program-lanes-chip group-chip', toggleFn: 'toggleGroupExpanded',
  keydownFn: '_groupChipKeydown', controlsPrefix: 'group-members-',
  grants: false, emClose: false,
};

// Every id a root draws -- its own row, its lanes, its EM's workers and every lane's workers.
function _rootContainsId(root, id) {
  if (id == null || id === '') return false;
  const want = _str(id);
  if (root.kind === 'service') {
    return (root.kids || []).some((kid) => _str(kid[0]) === want);
  }
  // A group holds its members, and a program member its whole program -- the selected tab
  // is "inside" the group wherever in the group it sits (the budget swap-in reads this).
  if (root.kind === 'user-group') {
    for (const member of root.members || []) if (_rootContainsId(member, want)) return true;
    return false;
  }
  if (root.kind !== 'program') return _str(root.id) === want;
  if (root.em && _str(root.em[0]) === want) return true;
  for (const kid of root.workers || []) if (_str(kid[0]) === want) return true;
  for (const lane of root.lanes || []) {
    if (_str(lane.entry[0]) === want) return true;
    for (const kid of lane.workers || []) if (_str(kid[0]) === want) return true;
  }
  return false;
}

// Only a LANE (or a lane's worker) is "hidden" behind the chip -- the EM row is always drawn.
function _programHoldsActiveLane(root, activeId) {
  if (activeId == null || activeId === '') return false;
  const want = _str(activeId);
  for (const lane of root.lanes || []) {
    if (_str(lane.entry[0]) === want) return true;
    for (const kid of lane.workers || []) if (_str(kid[0]) === want) return true;
  }
  return false;
}

/**
 * The visible-row budget, spent on ROOTS: pinned roots always stay, then regular roots in
 * section order up to `max(0, limit - pinnedRootCount)`. When the selected tab lives in a hidden
 * root that root replaces the last kept regular root (the program is never auto-expanded).
 * `filtering` hides nothing. `hiddenCount` counts ROOTS. Never throws.
 */
function limitActiveSessionTree(tree, options) {
  const opts = options && typeof options === 'object' ? options : {};
  const sections = (tree && Array.isArray(tree.sections)) ? tree.sections : [];
  const total = sections.reduce((sum, section) => sum + (Array.isArray(section.roots) ? section.roots.length : 0), 0);
  if (opts.filtering === true) return { tree: tree, hiddenCount: 0 };

  const rawLimit = Number(opts.limit);
  const limit = Number.isFinite(rawLimit) ? Math.max(0, Math.floor(rawLimit)) : Infinity;

  const pinnedRoots = [];
  const regularRoots = [];
  for (const section of sections) {
    for (const root of section.roots || []) (section.kind === 'pinned' ? pinnedRoots : regularRoots).push(root);
  }
  const budget = Math.max(0, limit - pinnedRoots.length);
  const kept = pinnedRoots.slice();
  for (let i = 0; i < regularRoots.length && kept.length - pinnedRoots.length < budget; i += 1) kept.push(regularRoots[i]);

  const activeId = opts.activeId;
  if (activeId != null && !kept.some((root) => _rootContainsId(root, activeId))) {
    const active = regularRoots.find((root) => _rootContainsId(root, activeId));
    if (active) {
      if (kept.length > pinnedRoots.length) kept[kept.length - 1] = active;
      else kept.push(active);
    }
  }

  const keptSet = new Set(kept);
  const outSections = [];
  for (const section of sections) {
    const roots = (section.roots || []).filter((root) => keptSet.has(root));
    if (!roots.length) continue;
    outSections.push(Object.assign({}, section, { roots: roots, count: roots.length }));
  }
  return { tree: { sections: outSections }, hiddenCount: Math.max(0, total - kept.length) };
}

// The unit key of the separator a section emits. `sep:pinned` / `sep:<bucket>` mirror today's keys;
// a grouped section keeps its own key (the project key), and a flat (tab_order) section draws nothing.
function _sectionSepKey(section) {
  if (section.kind === 'pinned') return 'sep:' + ACTIVE_TREE_PINNED_KEY;
  if (section.kind === 'bucket') return 'sep:' + _str(section.key);
  if (section.kind === 'group') return 'psep:' + _str(section.key); // the pre-tree project separator key
  return _str(section.key);
}

/**
 * The flat `{key, html}` list `_patchKeyedSessionList` takes, in emission order. The caller
 * supplies every string build (`sepHtml`/`rowHtml`/`syntheticHeadHtml`); this function owns only the
 * ORDER and the depth. Program roots emit the EM row (with the lanes chip), then the EM's own workers,
 * then -- only when expanded -- each lane and that lane's workers. A program whose EM is absent emits
 * one synthetic header row at depth 0. Nothing inside a collapsed program is emitted.
 *
 * @param {{sections: Array<object>}} tree
 * @param {{sepHtml?: Function, rowHtml?: Function, syntheticHeadHtml?: Function, expandedMap?: object,
 *          filtering?: boolean, activeId?: string, escHtml?: Function, jsArg?: Function}} opts
 * @returns {Array<{key: string, html: string}>}
 */
function flattenActiveSessionTree(tree, options) {
  const opts = options && typeof options === 'object' ? options : {};
  const sections = (tree && Array.isArray(tree.sections)) ? tree.sections : [];
  const sepHtml = typeof opts.sepHtml === 'function' ? opts.sepHtml : null;
  const rowHtml = typeof opts.rowHtml === 'function' ? opts.rowHtml : null;
  const syntheticHeadHtml = typeof opts.syntheticHeadHtml === 'function' ? opts.syntheticHeadHtml : null;
  const childChipHtml = typeof opts.serviceChildChipHtml === 'function' ? opts.serviceChildChipHtml : _resolveServiceChildChipHtml();
  const groupHeadHtml = typeof opts.groupHeadHtml === 'function' ? opts.groupHeadHtml : _resolveUserGroupHeadHtml();
  // The SAME rule as user-groups.js#userGroupExpanded -- a group with no
  // stored value is COLLAPSED, a stored `true` opens it, and a filter force-expands. The fallback only
  // runs on a page that never loaded the rule module.
  const userGroupExpandedFn = _resolveUserGroupExpanded() || ((expandedMap, groupId, opts) => {
    if (opts && opts.filtering === true) return true;
    if (!expandedMap || typeof expandedMap !== 'object') return false;
    const explicit = expandedMap[_str(groupId)];
    return typeof explicit === 'boolean' ? explicit : false;
  });
  const h = { escHtml: opts.escHtml, jsArg: opts.jsArg };
  const activeId = opts.activeId;
  const filtering = opts.filtering === true;
  const out = [];
  if (!rowHtml) return out;

  for (const section of sections) {
    if (sepHtml) {
      const html = sepHtml(section);
      if (typeof html === 'string' && html !== '') out.push({ key: _sectionSepKey(section), html: html });
    }
    for (const root of section.roots || []) {
      // The spawner-service head -- one synthetic depth-0 row
      // keyed `service-head:<machine>|<key>`, then its members at depth 1. It is a `kind:'system'`
      // GROUP: the same rollup chip and the same `group_expanded` pref as a user group, keyed by the
      // service key, so a collapsed head draws itself and nothing under it.
      if (root.kind === 'service') {
        const expanded = userGroupExpandedFn(opts.groupExpandedMap, root.key, { filtering: filtering });
        const serviceHeadHtml = typeof opts.serviceHeadHtml === 'function' ? opts.serviceHeadHtml : _serviceHeadHtml;
        const model = _serviceHeadModel(root);
        const headCtx = {
          escHtml: opts.escHtml, jsArg: opts.jsArg, expanded: expanded, filtering: filtering,
          chipHtml: containerChipHtml({ groupId: model.key, counts: model.chipCounts }, expanded, h, USER_GROUP_CHIP_OPTIONS),
        };
        out.push({ key: _str(root.key), html: serviceHeadHtml(root, headCtx) });
        if (!expanded) continue;
        for (const kid of root.kids || []) {
          const kidChip = childChipHtml ? childChipHtml(_oneoffOfSession(kid[1]), h) : '';
          out.push({ key: 'sess:' + _str(kid[0]), html: rowHtml(kid[0], kid[1], { depth: 1, serviced: true, chipHtml: kidChip }) });
        }
        continue;
      }
      // A user group -- its head at depth 0, then its members at depth 1 in the model's
      // own `position` order. A collapsed group emits its head and nothing else; a program member keeps
      // its program head at depth 1 and its lanes at depth 2 (group -> program -> lane).
      if (root.kind === 'user-group') {
        const expanded = userGroupExpandedFn(opts.groupExpandedMap, root.groupId, { filtering: filtering });
        const chipHtml = containerChipHtml(root, expanded, h, USER_GROUP_CHIP_OPTIONS);
        if (groupHeadHtml) {
          const headCtx = { escHtml: opts.escHtml, jsArg: opts.jsArg, expanded: expanded, chipHtml: chipHtml, filtering: filtering, gripHtml: _groupGripHtml() };
          if (typeof opts.groupLabelHtml === 'function') headCtx.labelHtml = opts.groupLabelHtml(root);
          const head = groupHeadHtml(root, headCtx);
          if (typeof head === 'string' && head !== '') out.push({ key: _userGroupHeadPrefix() + _str(root.groupId), html: head });
        }
        if (!expanded) continue;
        for (const member of root.members || []) {
          if (member.kind === 'program') {
            _emitProgramUnits(out, member, {
              rowHtml: rowHtml, syntheticHeadHtml: syntheticHeadHtml, expandedMap: opts.expandedMap, filtering: filtering,
              activeId: activeId, baseDepth: 1, pinnedRoot: false, groupMember: true, h: h,
            });
            continue;
          }
          out.push({ key: 'sess:' + _str(member.id), html: rowHtml(member.id, member.entry[1], { depth: 1, groupMember: true, pinnedRoot: false }) });
          for (const kid of member.workers || []) {
            out.push({ key: 'sess:' + _str(kid[0]), html: rowHtml(kid[0], kid[1], { depth: 2, groupMember: true }) });
          }
        }
        continue;
      }
      if (root.kind !== 'program') {
        out.push({ key: 'sess:' + _str(root.id), html: rowHtml(root.id, root.entry[1], { depth: 0, pinnedRoot: section.kind === 'pinned' }) });
        for (const kid of root.workers || []) {
          out.push({ key: 'sess:' + _str(kid[0]), html: rowHtml(kid[0], kid[1], { depth: 1 }) });
        }
        continue;
      }
      _emitProgramUnits(out, root, {
        rowHtml: rowHtml, syntheticHeadHtml: syntheticHeadHtml, expandedMap: opts.expandedMap, filtering: filtering,
        activeId: activeId, baseDepth: 0, pinnedRoot: section.kind === 'pinned', groupMember: false, h: h,
      });
    }
  }
  return out;
}

/**
 * The program unit, emitted at `ctx.baseDepth` (0 for a top-level program root, 1
 * for a program that is a member of a user group): the EM row (with its lanes chip) or the synthetic
 * head, the EM's own workers, then -- only when expanded -- each lane and that lane's workers, one
 * step in. Nothing inside a collapsed program is emitted. Extracted so the group member path and the
 * top-level path cannot drift (the program/service fixtures pin the output byte for byte).
 */
function _emitProgramUnits(out, root, ctx) {
  const rowHtml = ctx.rowHtml;
  const base = Math.max(0, Math.floor(Number(ctx.baseDepth) || 0));
  const expanded = programExpanded(ctx.expandedMap, root.programId, { filtering: ctx.filtering === true });
  const hasActive = !expanded && _programHoldsActiveLane(root, ctx.activeId);
  const chipHtml = programLanesChipHtml(root, expanded, ctx.h);
  if (root.em) {
    const emCtx = { depth: base, programRoot: root, chipHtml: chipHtml, hasActive: hasActive, pinnedRoot: ctx.pinnedRoot === true };
    // A program INSIDE a group is a member, so its rows draw no pin -- the group head holds
    // the pin. A top-level program's EM ctx is unchanged (no extra key).
    if (ctx.groupMember === true) emCtx.groupMember = true;
    out.push({ key: 'sess:' + _str(root.em[0]), html: rowHtml(root.em[0], root.em[1], emCtx) });
  } else if (ctx.syntheticHeadHtml) {
    out.push({ key: 'program-head:' + _str(root.programId), html: ctx.syntheticHeadHtml(root, { chipHtml: chipHtml, hasActive: hasActive }) });
  }
  for (const kid of root.workers || []) {
    out.push({ key: 'sess:' + _str(kid[0]), html: rowHtml(kid[0], kid[1], { depth: base + 1 }) });
  }
  if (!expanded) return;
  for (const lane of root.lanes || []) {
    // The lane's open question / pending approval chips (program-group-render.js).
    // They ride in ctx.chipHtml because public/index.html is a byte-pinned split companion.
    // An ENDED lane that is still listed leads with its own chip, so a row the program
    // has finished reads as finished even while its session drains.
    const laneMeta = lane.entry[1] && lane.entry[1].meta;
    const laneChip = _laneEndedChipHtml(lane.ended, lane.endedKept, ctx.h)
      + (typeof laneChipsHtml === 'function' ? laneChipsHtml(laneMeta && laneMeta.program, ctx.h) : '');
    out.push({ key: 'sess:' + _str(lane.entry[0]), html: rowHtml(lane.entry[0], lane.entry[1], { depth: base + 1, lane: true, program: root, chipHtml: laneChip }) });
    for (const kid of lane.workers || []) {
      out.push({ key: 'sess:' + _str(kid[0]), html: rowHtml(kid[0], kid[1], { depth: base + 2 }) });
    }
  }
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    buildActiveSessionTree, flattenActiveSessionTree, limitActiveSessionTree, programRollup, programExpanded,
    programLanesChipHtml, ACTIVE_TREE_MAX_INDENT_DEPTH,
  };
}
