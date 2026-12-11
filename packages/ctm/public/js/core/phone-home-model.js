//@provides: phoneSessionKind, buildPhoneHomeModel
// The phone Status page's ONE model.
//
// The defect this fixes: with "Running" selected, the phone Status list was a flat list with no
// program heads, so an EM session waiting for input (bucket needs_you) was not on screen at all,
// program-lane TL sessions looked like the viewer's own sessions, and three different predicates
// disagreed about the same snapshot's numbers. This module is the single pure function the body
// and every number are derived from: `buildPhoneHomeModel(cards, opts)` classifies each card by the
// stamps the server ALREADY sends (never by title/model/cwd/branch/machine), buckets it once
// (`programDisplayBucket` over `session-home-buckets.js#bucketForRow`), and returns the five
// sections in the order plus the count chips, all from that one list.
//
// Ownership (first match wins):
//   worker  -- `agentRole === 'worker'` or a non-empty `parentAgentSessionId` (a delegated worker);
//   lane    -- a `program` (or `meta.program`) with a non-empty id whose role is not 'em' (today 'tl');
//   service -- a truthy `parentService` or `oneoff` (a queue/one-off session the server spawned);
//   own     -- everything else, INCLUDING an EM (`program.role === 'em'`): an EM is the owner's own
//              session promoted to run a program (lib/program/program-ops.js), so it sorts with them.
//
// Sections: needs_you, yours, programs, automation, inactive -- always all five, in that order.
// A worker never becomes a row (the app's worker tree nests it under its lead); a lane folds under its
// program's EM when that EM row is on screen, else its program gets one folded head of its own.
//
// Count rule: a card counts when its kind is own|lane|service and its bucket is running,
// needs_you or recent -- so the chips, a section header and a fold line all read the same rows. Pinned
// cards are counted (they are openable top-level rows) but not placed in sections. `countFilter`
// narrows rows and never the layout: the five keys and their order are constant, an EM row stays
// (dimmed) while one of its lanes matches, and `counts` are unchanged by the filter.
//
// Pure: never mutates its input, never throws (bad input answers the empty model), one `now` per call.
// No DOM, no module state. Dual browser/node (worker-tree.js / program-groups.js pattern): browser
// globals, plus module.exports for tests. Dependencies (SessionHomeBuckets, programDisplayBucket,
// groupByProgram, serviceGroupStamps) are resolved global-first, then `require('./x.js')`, exactly like
// program-group-render.js resolves service-groups.js.

// IIFE-wrapped like turn-activity-fold.js so the ~30 private helpers
// (_str, _serviceOf, _programOf, ...) never become page globals that replace the same-named helpers of
// service-groups.js / user-groups.js / grant-card.js; only the two @provides names are exported.
(function () {
'use strict';

/** The section order, fixed for every call (a filter never reorders or drops a section). */
const PHONE_SECTION_KEYS = ['needs_you', 'yours', 'programs', 'automation', 'inactive'];
/** The three buckets a card counts in (inactive is reported by `finishedAutomation` instead). */
const PHONE_COUNT_BUCKETS = ['running', 'needs_you', 'recent'];
/** The lane sort order: running, then needs_you, then recent, then inactive. */
const PHONE_LANE_ORDER = { running: 0, needs_you: 1, recent: 2, inactive: 3 };

function _str(value) {
  return value == null ? '' : String(value);
}

function _trim(value) {
  return _str(value).trim();
}

/** The phone row's own session id, across the payload shapes the client holds. */
function _cardId(card) {
  if (!card || typeof card !== 'object') return '';
  const raw = card.id != null ? card.id : (card.sessionId != null ? card.sessionId : card.ctmSessionId);
  return _trim(raw);
}

/** The card's program stamp: `card.program`, else `card.meta.program` (accepts both). */
function _programOf(card) {
  if (!card || typeof card !== 'object') return null;
  const direct = card.program;
  if (direct && typeof direct === 'object') return direct;
  const meta = card.meta && typeof card.meta === 'object' ? card.meta.program : null;
  return meta && typeof meta === 'object' ? meta : null;
}

function _programId(card) {
  const program = _programOf(card);
  return program ? _trim(program.id) : '';
}

function _programRole(card) {
  const program = _programOf(card);
  return program ? _str(program.role).toLowerCase() : '';
}

/** The program's display label: its own `label`, else its id (never a cost, never a machine name). */
function _programLabel(card) {
  const program = _programOf(card);
  const label = program ? _trim(program.label) : '';
  return label || _programId(card);
}

/** The card's service stamp (`parentService`, else `meta.parentService`), or null. */
function _serviceOf(card) {
  if (!card || typeof card !== 'object') return null;
  const direct = card.parentService;
  if (direct && typeof direct === 'object') return direct;
  const meta = card.meta && typeof card.meta === 'object' ? card.meta.parentService : null;
  return meta && typeof meta === 'object' ? meta : null;
}

function _serviceKey(card) {
  const service = _serviceOf(card);
  return service ? _trim(service.key) : '';
}

// --- dual-runtime dependency resolution (the _resolveServiceGroups pattern) ----------------------

function _resolveSessionHomeBuckets() {
  if (typeof SessionHomeBuckets === 'object' && SessionHomeBuckets
    && typeof SessionHomeBuckets.bucketForRow === 'function') return SessionHomeBuckets;
  if (typeof require === 'function') {
    try {
      const mod = require('../session-home-buckets.js');
      return mod && typeof mod.bucketForRow === 'function' ? mod : null;
    } catch { return null; }
  }
  return null;
}

function _resolveProgramDisplayBucket() {
  if (typeof programDisplayBucket === 'function') return programDisplayBucket;
  if (typeof require === 'function') {
    try {
      const mod = require('./program-group-render.js');
      return mod && typeof mod.programDisplayBucket === 'function' ? mod.programDisplayBucket : null;
    } catch { return null; }
  }
  return null;
}

function _resolveGroupByProgram() {
  if (typeof groupByProgram === 'function') return groupByProgram;
  if (typeof require === 'function') {
    try {
      const mod = require('./program-groups.js');
      return mod && typeof mod.groupByProgram === 'function' ? mod.groupByProgram : null;
    } catch { return null; }
  }
  return null;
}

function _resolveServiceGroupStamps() {
  if (typeof serviceGroupStamps === 'function') return serviceGroupStamps;
  if (typeof require === 'function') {
    try {
      const mod = require('./service-groups.js');
      return mod && typeof mod.serviceGroupStamps === 'function' ? mod : null;
    } catch { return null; }
  }
  return null;
}

/** session-home-buckets.js#compareWithinBucket, reduced to the same reads for a realm that lacks it. */
function _fallbackCompare(bucket, a, b) {
  const x = a || {};
  const y = b || {};
  const num = (value) => {
    if (value == null || value === '') return 0;
    if (typeof value === 'number') return Number.isFinite(value) ? value : 0;
    const parsed = Date.parse(String(value));
    return Number.isFinite(parsed) ? parsed : 0;
  };
  let d = 0;
  if (bucket === 'running') d = num(y.lastAgentOutputAt) - num(x.lastAgentOutputAt);
  else if (bucket === 'needs_you') d = num(y.waitingForInputAt) - num(x.waitingForInputAt);
  if (d) return d;
  d = num(y.lastActivity) - num(x.lastActivity);
  if (d) return d;
  const ta = _str(x.title);
  const tb = _str(y.title);
  return ta < tb ? -1 : ta > tb ? 1 : 0;
}

/**
 * Whose session is this card? First match wins; reads only the stamps the server sends, never a
 * title, model, cwd, branch or machine name.
 * @param {object} card one standup card
 * @returns {'worker'|'lane'|'service'|'own'}
 */
function phoneSessionKind(card) {
  if (!card || typeof card !== 'object') return 'own';
  if (card.agentRole === 'worker') return 'worker';
  if (_str(card.parentAgentSessionId) !== '') return 'worker';
  const program = _programOf(card);
  if (program && _trim(program.id) !== '' && _str(program.role).toLowerCase() !== 'em') return 'lane';
  if (card.parentService) return 'service';
  if (card.oneoff) return 'service';
  return 'own';
}

function _emptyModel() {
  return {
    sections: PHONE_SECTION_KEYS.map((key) => ({ key, count: 0, rows: [] })),
    counts: { running: 0, needs_you: 0, recent: 0 },
    countOf: () => false,
    finishedAutomation: 0,
  };
}

function _pinnedSet(pinnedIds) {
  const set = new Set();
  if (pinnedIds instanceof Set) {
    for (const id of pinnedIds) set.add(_trim(id));
  } else if (Array.isArray(pinnedIds)) {
    for (const id of pinnedIds) set.add(_trim(id));
  } else if (pinnedIds && typeof pinnedIds === 'object') {
    for (const id of Object.keys(pinnedIds)) if (pinnedIds[id]) set.add(_trim(id));
  }
  return set;
}

/** A row counts when its kind is own|lane|service (never worker) and its bucket is countable. */
function _countsKind(kind) {
  return kind === 'own' || kind === 'lane' || kind === 'service';
}

function _countsBucket(bucket) {
  return PHONE_COUNT_BUCKETS.indexOf(bucket) >= 0;
}

function _countsEntry(entry) {
  return !!entry && _countsKind(entry.kind) && _countsBucket(entry.bucket);
}

/** The fold line, as numbers: the lanes open (running|needs_you|recent), and how many run/wait. */
function _fold(laneRows) {
  let open = 0;
  let running = 0;
  let needsYou = 0;
  for (const row of laneRows) {
    if (row.bucket === 'running') { running += 1; open += 1; } else if (row.bucket === 'needs_you') { needsYou += 1; open += 1; } else if (row.bucket === 'recent') { open += 1; }
  }
  return { lanes: open, running, needs_you: needsYou };
}

function _modelRow(entry) {
  return { card: entry.card, kind: entry.kind, bucket: entry.bucket };
}

function _isEmEntry(entry) {
  return !!entry && entry.kind === 'own' && _programRole(entry.card) === 'em' && _programId(entry.card) !== '';
}

/** Running -> needs_you -> recent -> inactive, then the caller's own within-bucket order. */
function _sortLaneEntries(entries, compare) {
  return entries.slice().sort((a, b) => {
    const ra = PHONE_LANE_ORDER[a.bucket] == null ? 3 : PHONE_LANE_ORDER[a.bucket];
    const rb = PHONE_LANE_ORDER[b.bucket] == null ? 3 : PHONE_LANE_ORDER[b.bucket];
    if (ra !== rb) return ra - rb;
    return compare(a.bucket, a.card, b.card);
  });
}

/**
 * The program index: the program ids in first-appearance order, the EM entry that owns each program's
 * lanes, and each program's label. `groupByProgram` (program-groups.js) is the grouping authority --
 * it answers "which program, which EM, which lanes" for the same cards -- and the card scan repairs
 * anything it does not name (a realm with an older page, or a program whose rows carry `meta.program`).
 */
function _programIndex(entries, groupByProgramFn) {
  const byCard = new Map();
  for (const entry of entries) if (!byCard.has(entry.card)) byCard.set(entry.card, entry);
  const order = [];
  const seen = new Set();
  const labelById = new Map();
  const emEntryById = new Map();
  const pushId = (id) => { if (id && !seen.has(id)) { seen.add(id); order.push(id); } };
  if (typeof groupByProgramFn === 'function') {
    let grouped = null;
    try {
      grouped = groupByProgramFn(entries.map((entry) => entry.card), { programOf: (row) => _programOf(row) });
    } catch { grouped = null; }
    for (const group of (grouped && Array.isArray(grouped.programs) ? grouped.programs : [])) {
      const id = _trim(group.program && group.program.id);
      if (!id) continue;
      pushId(id);
      const em = group.em ? byCard.get(group.em) : null;
      if (_isEmEntry(em) && !emEntryById.has(id)) emEntryById.set(id, em);
    }
  }
  for (const entry of entries) {
    if (entry.kind === 'lane') {
      const id = _programId(entry.card);
      pushId(id);
      // The label is the first lane's `program.label`.
      if (id && !labelById.has(id)) labelById.set(id, _programLabel(entry.card));
    } else if (_isEmEntry(entry)) {
      const id = _programId(entry.card);
      pushId(id);
      if (id && !emEntryById.has(id)) emEntryById.set(id, entry);
    }
  }
  return { order, labelById, emEntryById };
}

function _build(cards, options) {
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const requested = _trim(options.countFilter).toLowerCase();
  const filter = PHONE_COUNT_BUCKETS.indexOf(requested) >= 0 ? requested : '';
  const pinnedIds = _pinnedSet(options.pinnedIds);
  const sessionHomeBuckets = _resolveSessionHomeBuckets();
  const programDisplayBucketFn = _resolveProgramDisplayBucket();
  const serviceGroupStampsFn = _resolveServiceGroupStamps();
  const groupByProgramFn = _resolveGroupByProgram();
  const compare = sessionHomeBuckets && typeof sessionHomeBuckets.compareWithinBucket === 'function'
    ? sessionHomeBuckets.compareWithinBucket
    : _fallbackCompare;

  const rawBucket = (card) => {
    if (sessionHomeBuckets && typeof sessionHomeBuckets.bucketForRow === 'function') {
      try {
        const bucket = _str(sessionHomeBuckets.bucketForRow(card, now).bucket);
        if (bucket) return bucket;
      } catch { /* expected: a card whose row reader throws has no bucket of its own, so it is not running */ }
    }
    return 'inactive';
  };
  const bucketOf = typeof options.bucketOf === 'function' ? options.bucketOf : (card) => {
    const raw = rawBucket(card);
    if (typeof programDisplayBucketFn === 'function') {
      try {
        const derived = _str(programDisplayBucketFn(card, raw));
        if (derived) return derived;
      } catch { /* expected: programDisplayBucket only reads card.programDisplay, so the raw bucket stands */ }
    }
    return raw;
  };
  const countOf = (card) => {
    try {
      const kind = phoneSessionKind(card);
      if (!_countsKind(kind)) return false;
      return _countsBucket(_str(bucketOf(card)));
    } catch { return false; }
  };

  const entries = [];
  for (const card of (Array.isArray(cards) ? cards.slice() : [])) {
    let bucket = 'inactive';
    try { bucket = _str(bucketOf(card)) || 'inactive'; } catch { bucket = 'inactive'; }
    // A card whose stamps throw is dropped alone; the rest of the model still builds.
    let kind; let pinned;
    try { kind = phoneSessionKind(card); pinned = pinnedIds.has(_cardId(card)); } catch { continue; }
    entries.push({ card, kind, bucket, pinned });
  }

  // The chips, computed BEFORE countFilter and INCLUDING pinned cards.
  const counts = { running: 0, needs_you: 0, recent: 0 };
  for (const entry of entries) if (_countsEntry(entry)) counts[entry.bucket] += 1;

  // The one count line under Inactive -- inactive lane + worker + service cards.
  let finishedAutomation = 0;
  for (const entry of entries) {
    if (entry.bucket !== 'inactive') continue;
    if (entry.kind === 'lane' || entry.kind === 'worker' || entry.kind === 'service') finishedAutomation += 1;
  }

  const { order: programOrder, labelById, emEntryById } = _programIndex(entries, groupByProgramFn);
  const lanesByProgram = new Map();
  for (const entry of entries) {
    // An inactive lane is never a row -- it is one of the "N finished lanes and workers" the
    // Inactive section counts. Pinned lanes are drawn in Pinned, so they are not placed here either.
    if (entry.kind !== 'lane' || entry.pinned || !_countsBucket(entry.bucket)) continue;
    const id = _programId(entry.card);
    if (!id) continue;
    if (!lanesByProgram.has(id)) lanesByProgram.set(id, []);
    lanesByProgram.get(id).push(entry);
  }
  for (const [id, list] of lanesByProgram) lanesByProgram.set(id, _sortLaneEntries(list, compare));

  // An EM row owns its program's lanes only while the row itself is on screen: pinned or
  // inactive EM rows are not drawn, so their program's lanes ride the Programs section instead.
  const emDrawn = (entry) => _isEmEntry(entry) && !entry.pinned && _countsBucket(entry.bucket);
  const visibleLanes = (entry) => {
    if (!_isEmEntry(entry) || emEntryById.get(_programId(entry.card)) !== entry) return [];
    const lanes = lanesByProgram.get(_programId(entry.card)) || [];
    return filter ? lanes.filter((lane) => lane.bucket === filter) : lanes;
  };
  const keepOwn = (entry) => {
    if (!filter) return true;
    if (entry.bucket === filter) return true;
    return visibleLanes(entry).length > 0;
  };
  const ownRow = (entry) => {
    const row = _modelRow(entry);
    if (_isEmEntry(entry)) {
      const laneRows = visibleLanes(entry).map(_modelRow);
      row.lanes = laneRows;
      row.fold = _fold(laneRows);
      if (filter && entry.bucket !== filter) row.dimmed = true;
    }
    return row;
  };
  const ownRowCount = (row) => {
    let n = (_countsBucket(row.bucket) && (!filter || row.bucket === filter)) ? 1 : 0;
    for (const lane of row.lanes || []) if (_countsBucket(lane.bucket) && (!filter || lane.bucket === filter)) n += 1;
    return n;
  };
  const ownSection = (key, buckets) => {
    const rows = [];
    let count = 0;
    for (const bucket of buckets) {
      for (const entry of _sortEntries(entries.filter((e) => e.kind === 'own' && e.bucket === bucket), bucket, compare)) {
        if (entry.pinned) continue;
        if (!keepOwn(entry)) continue;
        const row = ownRow(entry);
        rows.push(row);
        count += ownRowCount(row);
      }
    }
    return { key, count, rows };
  };

  const sections = [
    ownSection('needs_you', ['needs_you']),
    ownSection('yours', ['running', 'recent']),
    _programsSection(programOrder, lanesByProgram, labelById, emEntryById, emDrawn, filter),
    _automationSection(entries, filter, serviceGroupStampsFn),
    _inactiveSection(entries, compare, filter),
  ];

  return { sections, counts, countOf, finishedAutomation };
}

function _sortEntries(entries, bucket, compare) {
  return entries.slice().sort((a, b) => compare(bucket, a.card, b.card));
}

/** One folded head per program whose EM row is not on screen (absent, pinned, or inactive). */
function _programsSection(programOrder, lanesByProgram, labelById, emEntryById, emDrawn, filter) {
  const rows = [];
  let count = 0;
  for (const id of programOrder) {
    if (emDrawn(emEntryById.get(id))) continue;
    const lanes = lanesByProgram.get(id) || [];
    const visible = filter ? lanes.filter((lane) => lane.bucket === filter) : lanes;
    if (!visible.length) continue;
    const laneRows = visible.map(_modelRow);
    rows.push({
      kind: 'program',
      program: { id, label: labelById.get(id) || id },
      lanes: laneRows,
      fold: _fold(laneRows),
    });
    for (const lane of laneRows) if (_countsBucket(lane.bucket)) count += 1;
  }
  return { key: 'programs', count, rows };
}

/** The service cards (running|needs_you|recent), grouped the desktop's own way. */
function _automationSection(entries, filter, serviceGroupStampsFn) {
  const eligible = entries.filter((entry) => entry.kind === 'service' && !entry.pinned
    && _countsBucket(entry.bucket) && (!filter || entry.bucket === filter));
  const rows = [];
  const claimed = new Set();
  if (typeof serviceGroupStampsFn === 'function' && eligible.length) {
    let grouped = null;
    try { grouped = serviceGroupStampsFn(eligible.map((entry) => entry.card), {}); } catch { grouped = null; }
    const groups = grouped && Array.isArray(grouped.groups) ? grouped.groups : [];
    for (const group of groups) {
      const members = new Set(Array.isArray(group.members) ? group.members : []);
      const groupEntries = eligible.filter((entry) => members.has(entry.card));
      if (!groupEntries.length) continue;
      for (const entry of groupEntries) claimed.add(entry);
      const key = _serviceKey(groupEntries[0].card);
      rows.push({
        kind: 'service',
        service: { key, label: _trim(group.name) || key, rows: groupEntries.map(_modelRow) },
      });
    }
  }
  // Whatever the service rule did not claim (a one-off with no `parentService`, or a realm with no
  // service-groups.js) still has to be placed: one group per service key, in list order.
  const byKey = new Map();
  for (const entry of eligible) {
    if (claimed.has(entry)) continue;
    const key = _serviceKey(entry.card);
    if (!byKey.has(key)) byKey.set(key, []);
    byKey.get(key).push(entry);
  }
  for (const [key, groupEntries] of byKey) {
    const service = _serviceOf(groupEntries[0].card);
    rows.push({
      kind: 'service',
      service: { key, label: _trim(service && service.label) || key, rows: groupEntries.map(_modelRow) },
    });
  }
  return { key: 'automation', count: eligible.length, rows };
}

/** The owner's own inactive rows, collapsed. A count filter never matches them. */
function _inactiveSection(entries, compare, filter) {
  const rows = [];
  if (!filter) {
    for (const entry of _sortEntries(entries.filter((e) => e.kind === 'own' && e.bucket === 'inactive'), 'inactive', compare)) {
      if (entry.pinned) continue;
      rows.push(_modelRow(entry));
    }
  }
  return { key: 'inactive', count: rows.length, rows };
}

/**
 * Pure; never throws; does not mutate `cards`.
 * @param {Array<object>} cards standup cards AFTER the box + search filters
 * @param {{now?: number, countFilter?: ''|'running'|'needs_you'|'recent', pinnedIds?: Set<string>,
 *          bucketOf?: (card) => string}} [opts]
 * @returns {{sections: Array<{key: string, count: number, rows: Array<object>}>,
 *            counts: {running: number, needs_you: number, recent: number},
 *            countOf: (card) => boolean, finishedAutomation: number}}
 */
function buildPhoneHomeModel(cards, opts) {
  try {
    return _build(cards, opts && typeof opts === 'object' ? opts : {});
  } catch (err) {
    return _emptyModel();
  }
}

if (typeof window !== 'undefined') {
  window.phoneSessionKind = phoneSessionKind;
  window.buildPhoneHomeModel = buildPhoneHomeModel;
}
if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    phoneSessionKind,
    buildPhoneHomeModel,
    PHONE_SECTION_KEYS,
    PHONE_COUNT_BUCKETS,
  };
}
})();
