'use strict';

// The read-only state endpoint the stdio
// proxy calls before it answers a client's `initialize` locally.
//
//   GET /api/memda/helper-rules/guidance?agent=codex|claude
//     -> { ok: true, explore: 'on' | 'off' | 'probe' }
//
// Read-only and idempotent: it never creates the cell table and it
// never writes. An unknown/missing `agent` reads as 'claude'; a missing table or row reads 'on'
// (lib/helper-rules/cell-state.js owns that fail-open default).
//
// Mounted from api-memda.js's routeMemdaApi() -- deliberately NOT inside handleMemdaApi(), whose
// body is frozen by lint/file-size.config.json.
//
// The same module carries the panel's four routes -- the cell list with
// its trailing-window metrics, the labelled-outcome window, and the user's two switches:
//
//   GET  /api/memda/helper-rules/cells
//   GET  /api/memda/helper-rules/cells/:key/outcomes?limit=20
//   POST /api/memda/helper-rules/cells/:key/veto    -> state 'off', user_veto 1
//   POST /api/memda/helper-rules/cells/:key/enable  -> state 'on',  user_veto 0
//
// The reads go through lib/helper-rules/store.js (the record's one reader) on the brain handle;
// the two switches go through brainWrite('helperRulesSetCellState', ...) -- the owner path, so
// this module holds no write SQL of its own. Every read is fail-open: a brain without the
// migration 100 tables answers 200 with the two explore cells and an empty window, never a 500.

const { jsonResponse } = require('./api-utils');
const { readExploreCellState } = require('../lib/helper-rules/cell-state');
// The same pure delegate-counting rule the evaluator writes, used only to fill in
// the calibration fields for a stored verdict that predates them.
const { delegateMetrics } = require('../lib/helper-rules/evaluate');
const {
  CELL_STATES,
  kindFromCellKey,
  listCells,
  readCell,
  readTrailingOutcomes,
  readVerdictAgreement,
} = require('../lib/helper-rules/store');

const BASE_PATH = '/api/memda/helper-rules';
const GUIDANCE_PATH = `${BASE_PATH}/guidance`;
const CELLS_PATH = `${BASE_PATH}/cells`;
// `:key` carries the cell key verbatim (URL-encoded); the action is the last path segment.
const CELL_ACTION_RE = /^\/api\/memda\/helper-rules\/cells\/(.+)\/(outcomes|veto|enable)$/;
// The shapes the record mints: wait-watch|default|<route alias>, explore|default|<harness>, and —
// Delegate|<task class>|<route>:<model>, whose route/model half is longer.
const CELL_KEY_RE = /^((wait-watch|explore)\|default\|[A-Za-z0-9._:-]{1,120}|delegate\|[a-z-]{1,16}\|[A-Za-z0-9._:-]{1,160})$/;
// The panel must always show the exploration switch, even before the first outcome row exists.
const SYNTHETIC_EXPLORE_KEYS = Object.freeze(['explore|default|claude', 'explore|default|codex']);
const COLLECTING_MIN = 10;
const OUTCOMES_DEFAULT_LIMIT = 20;
const OUTCOMES_MAX_LIMIT = 100;

// brainWrite is required lazily: api-memda.js boots this module on every start, and the write
// path is only reachable from the two POST routes (same lazy-require idiom as
// coding-context.js). Tests inject their own writer through `deps.brainWrite`.
let _brainWriteImpl = null;
function _brainWrite(method, ...args) {
  if (!_brainWriteImpl) ({ brainWrite: _brainWriteImpl } = require('../loops/brain-write'));
  return _brainWriteImpl(method, ...args);
}

function _servedBrainDb(brain, ensureBrainInit) {
  try {
    if (!brain || (typeof ensureBrainInit === 'function' && !ensureBrainInit())) return null;
    return typeof brain.getDb === 'function' ? brain.getDb() : null;
  } catch {
    // expected: the brain has not opened its DB yet -- readExploreCellState answers 'on'
    return null;
  }
}

function _cellState(row) {
  const state = row && typeof row.state === 'string' ? row.state.trim() : '';
  return CELL_STATES.includes(state) ? state : 'on';
}

function _parseMetrics(raw) {
  if (raw && typeof raw === 'object') return raw;
  if (raw == null || raw === '') return {};
  try {
    const parsed = JSON.parse(String(raw));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    // expected: a malformed metrics_json carries no metrics -- the panel shows '-'
    return {};
  }
}

/** The most recent state event for one cell, or null. Read-only; a missing table is "no event". */
function _lastEvent(d, cellKey) {
  if (!d || typeof d.prepare !== 'function') return null;
  try {
    const row = d.prepare('SELECT to_state, reason, created_at FROM helper_rule_events WHERE cell_key = ? ORDER BY id DESC LIMIT 1')
      .get(String(cellKey));
    return row ? { to_state: row.to_state, reason: row.reason, created_at: row.created_at } : null;
  } catch {
    // expected: helper_rule_events is absent until migration 100 -- no event to show
    return null;
  }
}

/**
 * The label version the panel stamps on the window -- the max the rows carry, or null
 * when the window is empty (nothing has been labelled yet, which is not "v1").
 */
function _windowLabelVersion(rows) {
  let max = null;
  for (const row of rows) {
    const version = Number(row?.label_version);
    if (Number.isFinite(version) && (max === null || version > max)) max = version;
  }
  return max;
}

/**
 * One panel row. `n_window` is the trailing window the evaluator reads (readTrailingOutcomes'
 * default limit), not a stored counter, so it cannot drift from the outcomes table.
 * `collecting` prefers the stored metric (evaluate.js's measurability guard) and only falls
 * back to the window-size rule when the row carries no stored verdict.
 */
function _cellView(d, row) {
  const cellKey = String(row.cell_key);
  const window = readTrailingOutcomes(d, cellKey);
  const metrics = _parseMetrics(row.metrics_json);
  const kind = row.kind || kindFromCellKey(cellKey);
  // A delegate cell's collecting view carries the grader calibration beside its
  // counts -- how many rows were graded, and the share where the grade agreed with the observable
  // label. The stored verdict already has them; a cell whose stored metrics predate the calibration fields (or that was
  // never evaluated) gets them from the same pure rule, so the panel never shows a delegate cell
  // with no calibration at all. Reported only: nothing here is a threshold.
  if (kind === 'delegate' && typeof metrics.graded !== 'number') {
    const calibration = delegateMetrics(window);
    metrics.graded = calibration.graded;
    metrics.agreement = calibration.agreement;
    metrics.skipped_same_family = calibration.skipped_same_family;
  }
  return {
    cell_key: cellKey,
    kind,
    state: _cellState(row),
    user_veto: Number(row.user_veto) === 1 ? 1 : 0,
    n_window: window.length,
    label_version: _windowLabelVersion(window),
    metrics,
    // A delegate cell has no verdict of its own (it never changes state), so its
    // `collecting` view is the row count against the same floor the panel uses everywhere else.
    collecting: typeof metrics.collecting === 'boolean'
      ? metrics.collecting
      : (kind === 'delegate' ? (Number(metrics.n) || 0) < COLLECTING_MIN : window.length < COLLECTING_MIN),
    last_event: _lastEvent(d, cellKey),
    // The program-verdict agreement table. Reported only — no threshold —
    // and deliberately WINDOW-WIDE (one read per cell view, not per cell), which is what the panel
    // needs; a per-cell split would have to filter by the cell's own rows.
    ...(kind === 'delegate' ? { verdict_agreement: readVerdictAgreement(d, { sinceDays: 30 }) } : {}),
    // Only a wait-watch cell can fail open into a full-rate watcher, so the
    // per-reason fallback counts ride that view alone -- the explore switch starts no watcher.
    ...(kind === 'wait-watch'
      ? { watch_fallbacks: require('../lib/helper-rules/lead-call-hook').watchFallbackCounts() }
      : {}),
  };
}

function _syntheticExploreCell(cellKey) {
  return {
    cell_key: cellKey,
    kind: 'explore',
    state: 'on',
    user_veto: 0,
    n_window: 0,
    label_version: null,
    metrics: {},
    collecting: true,
    last_event: null,
  };
}

function _cellsPayload(d) {
  const views = listCells(d).map((row) => _cellView(d, row));
  const known = new Set(views.map((view) => view.cell_key));
  for (const key of SYNTHETIC_EXPLORE_KEYS) {
    if (!known.has(key)) views.push(_syntheticExploreCell(key));
  }
  return views.sort((a, b) => (a.cell_key < b.cell_key ? -1 : a.cell_key > b.cell_key ? 1 : 0));
}

/** project the grader's JSON down to the verdict the panel shows -- never the raw blob. */
function _gradeView(raw) {
  if (raw == null || raw === '') return null;
  let parsed = raw;
  if (typeof raw === 'string') {
    try {
      parsed = JSON.parse(raw);
    } catch {
      // expected: an unparsable grade_json carries no verdict -- the row reads as ungraded
      return null;
    }
  }
  if (!parsed || typeof parsed !== 'object') return null;
  if (parsed.unavailable === true) return { unavailable: true };
  const view = {};
  for (const field of ['sufficient', 'coverage', 'inaccuracies']) {
    if (field in parsed) view[field] = parsed[field];
  }
  return Object.keys(view).length ? view : null;
}

// The ONLY fact fields the panel shows. The stored facts_json also holds the
// delegation's report/brief paths (grade.js reads them) and the wait's next_call arguments -- none
// of those may leave the brain over this read route, so the projection is a fixed allow-list,
// never a spread.
const FACT_VIEW_KEYS = Object.freeze([
  'terminal_status',
  'report_source',
  'report_citation_rows',
  'wait_variant',
  'harness',
]);

/** The five displayable facts, or null when the row kept none. */
function _factsView(raw) {
  if (raw == null || raw === '') return null;
  let parsed = raw;
  if (typeof raw === 'string') {
    try {
      parsed = JSON.parse(raw);
    } catch {
      // expected: a row whose facts_json cannot be parsed carries no observed facts -- the panel shows '-'
      return null;
    }
  }
  if (!parsed || typeof parsed !== 'object') return null;
  const view = {};
  for (const key of FACT_VIEW_KEYS) {
    if (key in parsed) view[key] = parsed[key];
  }
  return view;
}

/**
 * One outcome row, field by field. Deliberately NOT a spread of the table row: the outcome
 * window never carries the delegation's brief/report text, the grade's free-text `why`, the facts'
 * paths/next-call args, or any session id beyond the row id itself (which, for wait-watch rows, is
 * '<wait_id>:<worker_id>:<n>' by the schema -- an opaque handle the panel never decodes).
 */
function _outcomeView(row) {
  return {
    id: row.id,
    seq: row.seq,
    kind: row.kind,
    label: row.label ?? null,
    decision: row.decision ?? null,
    helper_usd: row.helper_usd ?? null,
    lead_usd: row.lead_usd ?? null,
    seconds_to_report: row.seconds_to_report ?? null,
    report_rows: row.report_rows ?? null,
    worker_id: row.worker_id ?? null,
    label_version: row.label_version ?? null,
    facts: _factsView(row.facts_json),
    grade: _gradeView(row.grade_json),
    created_at: row.created_at ?? null,
  };
}

function _limitOf(url) {
  const raw = Number.parseInt(url.searchParams.get('limit'), 10);
  if (!Number.isFinite(raw)) return OUTCOMES_DEFAULT_LIMIT;
  return Math.min(OUTCOMES_MAX_LIMIT, Math.max(1, raw));
}

function _decodeCellKey(raw) {
  try {
    return decodeURIComponent(raw);
  } catch {
    // expected: a malformed percent-escape is not a cell key -- answered as cell_key_invalid
    return null;
  }
}

function _methodNotAllowed(res) {
  jsonResponse(res, { ok: false, error: 'Method not allowed' }, 405);
  return true;
}

// The two switches. A veto is final -- only the user's enable clears it, and the decision
// is recorded as an event row by store.setCellState (reason 'user_veto' / 'user_enable').
async function _applyCellState(res, deps, cellKey, action) {
  const patch = action === 'veto'
    ? { state: 'off', user_veto: 1, reason: 'user_veto', evidence: { by: 'user' } }
    : { state: 'on', user_veto: 0, reason: 'user_enable', evidence: { by: 'user' } };
  const write = typeof deps.brainWrite === 'function' ? deps.brainWrite : _brainWrite;
  try {
    await write('helperRulesSetCellState', cellKey, patch);
  } catch (err) {
    jsonResponse(res, { ok: false, error: err?.message || 'helper_rules_write_failed' }, 503);
    return true;
  }
  const d = _servedBrainDb(deps.brain, deps.ensureBrainInit);
  const row = readCell(d, cellKey);
  const cell = row ? _cellView(d, row) : { ..._syntheticExploreCell(cellKey), kind: kindFromCellKey(cellKey), state: patch.state, user_veto: patch.user_veto };
  jsonResponse(res, { ok: true, cell }, 200);
  return true;
}

function handleHelperRulesApi(req, res, url, deps = {}) {
  const { brain, ensureBrainInit } = deps;

  if (url.pathname === GUIDANCE_PATH) {
    if (req.method !== 'GET') return _methodNotAllowed(res);
    const agent = url.searchParams.get('agent') === 'codex' ? 'codex' : 'claude';
    jsonResponse(res, { ok: true, explore: readExploreCellState(_servedBrainDb(brain, ensureBrainInit), agent) }, 200);
    return true;
  }

  if (url.pathname === CELLS_PATH) {
    if (req.method !== 'GET') return _methodNotAllowed(res);
    jsonResponse(res, { ok: true, cells: _cellsPayload(_servedBrainDb(brain, ensureBrainInit)) }, 200);
    return true;
  }

  const match = CELL_ACTION_RE.exec(url.pathname);
  if (!match) return false;
  const cellKey = _decodeCellKey(match[1]);
  if (!cellKey || !CELL_KEY_RE.test(cellKey)) {
    jsonResponse(res, { ok: false, error: 'cell_key_invalid' }, 400);
    return true;
  }
  const action = match[2];

  if (action === 'outcomes') {
    if (req.method !== 'GET') return _methodNotAllowed(res);
    const outcomes = readTrailingOutcomes(_servedBrainDb(brain, ensureBrainInit), cellKey, _limitOf(url))
      .map((row) => _outcomeView(row));
    jsonResponse(res, { ok: true, outcomes }, 200);
    return true;
  }

  if (req.method !== 'POST') return _methodNotAllowed(res);
  // Same precondition the sibling mutating Memda route next to the mount applies
  // (routeMemdaApi's POST /api/memda/background/completion): no brain, no write.
  if (!brain || (typeof ensureBrainInit === 'function' && !ensureBrainInit())) {
    jsonResponse(res, { error: 'Brain module not available' }, 503);
    return true;
  }
  return _applyCellState(res, deps, cellKey, action);
}

module.exports = { handleHelperRulesApi };
