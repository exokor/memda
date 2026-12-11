'use strict';

// The PURE rule evaluator. One function, no I/O —
// the caller (lib/helper-rules/store.js) reads the cell row and the trailing window and
// owns every write. This is what makes "why did the cell turn off?" answerable in a test
// and the panel honest: same inputs, same verdict.

const { LABEL_VERSION } = require('./label');

const WINDOW = 20;
const MIN_LABELLED = 10;
const WATCH_OFF_BELOW = 0.5;
const WATCH_ON_ABOVE = 0.7;
const EXPLORE_FALLBACK_MAX = 0.3;
const EXPLORE_REREAD_MAX = 0.5;
const EXPLORE_SUFFICIENT_MIN = 0.7;
const EXPLORE_PROBE_AFTER_DAYS = 7;
const PROBE_N = 10;
const GRADED_MIN = 10;
const DAY_MS = 24 * 60 * 60 * 1000;

// The two constants the measurability guard and the open-row
// sweep need. No existing threshold moves — the addition is additive by design.
const EXPLORE_OPEN_TTL_MS = 4 * 60 * 60 * 1000; // Worker deadline 1,800,000 ms × lease ceiling 4 = 2 h, doubled
const UNMEASURED_MAX_SHARE = 0.5;                // An unmeasured/abandoned majority proves nothing

const CELL_STATES = Object.freeze(['on', 'off', 'probe']);

// The decisions an explore row may carry once it is no longer open. Anything else (a NULL from an
// earlier write, or a value this rule has never produced) is unmeasured — the principle "no data is not
// failure", applied to the row rather than to the window.
const EXPLORE_DECISIONS = Object.freeze(['open', 'handoff', 'fallback', 'abandoned', 'unmeasured']);

// Machine-readable reasons — short, stable strings the events table and the panel show.
const REASONS = Object.freeze({
  USER_VETO: 'user_veto',
  WATCH_PRECISION_BELOW: `precision_below_${WATCH_OFF_BELOW}`,
  WATCH_SILENT_PRECISION_ABOVE: `silent_precision_above_${WATCH_ON_ABOVE}`,
  EXPLORE_FALLBACK_ABOVE: `fallback_rate_above_${EXPLORE_FALLBACK_MAX}`,
  EXPLORE_REREAD_ABOVE: `reread_rate_above_${EXPLORE_REREAD_MAX}`,
  EXPLORE_HELPER_USD_AT_OR_ABOVE: 'helper_usd_at_or_above_lead_burst',
  EXPLORE_SUFFICIENT_BELOW: `sufficient_rate_below_${EXPLORE_SUFFICIENT_MIN}`,
  EXPLORE_PROBE_AFTER: `probe_after_${EXPLORE_PROBE_AFTER_DAYS}_days`,
  EXPLORE_PROBE_PASSED: 'probe_passed',
  EXPLORE_PROBE_FAILED: 'probe_failed',
  // The audit row the one-time recovery pass writes on every cell it returns to `on` after
  // the v1 labels it was demoted on turned out to be a labelling bug. Distinct from the reasons
  // above so a query can tell "the evaluator demoted this" from "the record repaired itself".
  LABEL_V2_RESET: 'label_v2_reset',
});

// The DEMOTION set — the reasons that mean "the evaluator (not the user) turned this cell off
// or into a probe on a window it could not measure". Only a cell whose LAST event carries one of
// these may be returned to `on` by the relabel recovery pass; a `user_veto` never is.
const EXPLORE_DEMOTION_REASONS = Object.freeze(new Set([
  REASONS.EXPLORE_FALLBACK_ABOVE,
  REASONS.EXPLORE_REREAD_ABOVE,
  REASONS.EXPLORE_HELPER_USD_AT_OR_ABOVE,
  REASONS.EXPLORE_SUFFICIENT_BELOW,
  REASONS.EXPLORE_PROBE_FAILED,
  REASONS.EXPLORE_PROBE_AFTER,
]));

function _stateOf(cell) {
  const state = cell && typeof cell.state === 'string' ? cell.state.trim() : '';
  return CELL_STATES.includes(state) ? state : 'on';
}

function _vetoOf(cell) {
  return Boolean(cell && Number(cell.user_veto) === 1);
}

function _toMs(value) {
  if (value == null) return null;
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.getTime() : null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  const text = String(value).trim();
  if (!text) return null;
  // SQLite's datetime('now') writes 'YYYY-MM-DD HH:MM:SS' in UTC.
  const iso = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}$/.test(text) ? `${text.replace(' ', 'T')}Z` : text;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

function _ratio(numerator, denominator) {
  return denominator > 0 ? numerator / denominator : null;
}

function _median(values) {
  const numbers = values.filter((value) => Number.isFinite(value)).sort((a, b) => a - b);
  if (!numbers.length) return null;
  const middle = Math.floor(numbers.length / 2);
  return numbers.length % 2 === 1 ? numbers[middle] : (numbers[middle - 1] + numbers[middle]) / 2;
}

function _number(value) {
  if (value == null || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function _verdict(state, previousState, metrics, reason) {
  return { state, metrics, reason: state === previousState ? null : reason };
}

// --- wait-watch -------------------------------------------------------------------

/**
 * The watcher spend the window's cell actually accrued. The store reads it from
 * `model_usage_ledger` and hands it over as ONE object, `{usd, rows}` — or null when the window
 * names no worker or the ledger matched no row. These are REPORTED metrics: no threshold in this
 * file reads them (this is a read, never a new rule).
 */
function _watcherUsdWindow(watcherUsd) {
  if (!watcherUsd || typeof watcherUsd !== 'object') return null;
  if (Number.isFinite(watcherUsd.rows) && watcherUsd.rows <= 0) return null;
  return typeof watcherUsd.usd === 'number' && Number.isFinite(watcherUsd.usd) ? watcherUsd.usd : null;
}

function _watchMetrics(outcomes, watcherUsd) {
  const useful = outcomes.filter((row) => row.label === 'useful').length;
  const empty = outcomes.filter((row) => row.label === 'empty').length;
  const late = outcomes.filter((row) => row.label === 'late').length;
  const silentUseful = outcomes.filter((row) => row.label === 'silent_useful').length;
  const silentEmpty = outcomes.filter((row) => row.label === 'silent_empty').length;
  const labelled = useful + empty;
  // Legacy: Memda no longer produces `silent_*` rows — nothing reads these fields any
  // more — but events and rows written before the silent mode was retired still carry them, so
  // the metrics shape stays for the panel.
  const silentLabelled = silentUseful + silentEmpty;
  const watcherUsdWindow = _watcherUsdWindow(watcherUsd);
  return {
    n_window: outcomes.length,
    labelled,
    useful,
    empty,
    late,
    precision: _ratio(useful, labelled),
    silent_labelled: silentLabelled,
    silent_precision: _ratio(silentUseful, silentLabelled),
    collecting: labelled < MIN_LABELLED,
    watcher_usd_window: watcherUsdWindow,
    // null (not 0) when there is no spend to divide or no useful wake to divide it by -- the panel
    // must be able to say "not measured" rather than "$0.000 per wake".
    usd_per_useful_wake: watcherUsdWindow !== null && useful > 0 ? watcherUsdWindow / useful : null,
  };
}

/** A labelled row: a wake the lead answered in time (`useful`) or did not need (`empty`). */
function _isLabelledRow(row) {
  return row.label === 'useful' || row.label === 'empty';
}

/**
 * The rows this cell's CURRENT regime produced — the ones at or after
 * `state_changed_at`. A cell that just passed its probe still has up to PROBE_N pre-probe rows in
 * the 20-row trailing window; measuring the whole window would read 7 probe-useful rows next to 9
 * old empty ones as ~0.44 and turn the cell straight back off. resilience4j starts a fresh metrics
 * window on every state transition for the same reason. Rows with no readable timestamp are kept
 * (the same predicate `_evaluateExplore`'s probe filter uses).
 */
function _regimeRows(cell, outcomes) {
  const changedAt = _toMs(cell.state_changed_at);
  return outcomes.filter((row) => {
    const createdMs = _toMs(row.created_at);
    return changedAt == null || createdMs == null || createdMs >= changedAt;
  });
}

function _evaluateWatch(cell, outcomes, watcherUsd, now) {
  const cellState = _stateOf(cell);

  if (cellState === 'on') {
    // Only the current regime is evidence: an on-cell demotes on its own rows, never on the
    // pre-probe rows its last transition left in the window.
    const metrics = _watchMetrics(_regimeRows(cell, outcomes), watcherUsd);
    if (metrics.labelled >= MIN_LABELLED && metrics.precision < WATCH_OFF_BELOW) {
      return _verdict('off', cellState, metrics, REASONS.WATCH_PRECISION_BELOW);
    }
    return _verdict(cellState, cellState, metrics, null);
  }

  if (cellState === 'off') {
    // Rows never move an off cell — not the retired silent ticks, not any other label. Only
    // elapsed time does, and only when the user has not vetoed the route.
    const metrics = _watchMetrics(outcomes, watcherUsd);
    const changedAt = _toMs(cell.state_changed_at);
    const nowMs = _toMs(now) ?? Date.now();
    const days = changedAt == null ? 0 : (nowMs - changedAt) / DAY_MS;
    if (!_vetoOf(cell) && days >= EXPLORE_PROBE_AFTER_DAYS) {
      return _verdict('probe', cellState, metrics, REASONS.EXPLORE_PROBE_AFTER);
    }
    return _verdict(cellState, cellState, metrics, null);
  }

  // probe: the next PROBE_N labelled rows that landed AFTER the probe started decide it.
  const regime = _regimeRows(cell, outcomes);
  const metrics = _watchMetrics(regime, watcherUsd);
  const probeWindow = regime.filter(_isLabelledRow).slice(0, PROBE_N);
  metrics.probed = probeWindow.length;
  if (probeWindow.length < PROBE_N) return _verdict(cellState, cellState, metrics, null);
  const precision = _ratio(probeWindow.filter((row) => row.label === 'useful').length, probeWindow.length);
  if (precision >= WATCH_ON_ABOVE) return _verdict('on', cellState, metrics, REASONS.EXPLORE_PROBE_PASSED);
  return _verdict('off', cellState, metrics, REASONS.EXPLORE_PROBE_FAILED);
}

// --- explore ----------------------------------------------------------------------

/** The row's parsed `grade_json` object, or null when it carries nothing readable. */
function _parseGrade(row) {
  if (row.grade_json == null || row.grade_json === '') return null;
  let parsed = row.grade_json;
  if (typeof parsed === 'string') {
    try {
      parsed = JSON.parse(parsed);
    } catch {
      // expected: an unparsable grade_json carries no verdict — the row counts as ungraded
      return null;
    }
  }
  if (!parsed || typeof parsed !== 'object') return null;
  return parsed;
}

function _gradeOf(row) {
  const parsed = _parseGrade(row);
  if (!parsed || parsed.unavailable === true) return null;
  return parsed;
}

/**
 * A closed earlier row stored no facts (label_version below the current version and
 * facts_json empty), so its decision is a v1 label that cannot be recomputed -- the very labels
 * that demoted the live cells. It is kept as evidence but measures nothing. A row without a
 * label_version key (a bare test fixture) is read as current.
 */
function _isFactlessOldRow(row) {
  if (row.label_version == null || row.decision === 'open') return false;
  return Number(row.label_version) < LABEL_VERSION && (row.facts_json == null || row.facts_json === '');
}

/** A handoff/fallback row the window may count as a measurement. */
function _isClosedRow(row) {
  return (row.decision === 'handoff' || row.decision === 'fallback') && !_isFactlessOldRow(row);
}

/** A row that carries no measurement — an explicit `unmeasured`, a decision the rule never produced, or a factless earlier label. */
function _isUnmeasuredRow(row) {
  return row.decision === 'unmeasured'
    || (row.decision !== 'open' && !EXPLORE_DECISIONS.includes(row.decision))
    || _isFactlessOldRow(row);
}

function _exploreMetrics(outcomes, leadBurstUsd) {
  const closed = outcomes.filter(_isClosedRow);
  const handoff = closed.filter((row) => row.decision === 'handoff');
  const fallback = closed.length - handoff.length;
  const gradedRows = closed.map((row) => _gradeOf(row)).filter(Boolean);
  const sufficient = gradedRows.filter((grade) => grade.sufficient === true).length;
  // How many of the window's rows carry an unavailable grade — the grader failed, was never
  // pinned, or never parsed. `_gradeOf` still excludes them from `graded`; this only makes them
  // visible, and it is a metric, never a threshold.
  const gradeUnavailable = outcomes.filter((row) => _parseGrade(row)?.unavailable === true).length;
  const unmeasured = outcomes.filter(_isUnmeasuredRow).length;
  const abandoned = outcomes.filter((row) => row.decision === 'abandoned').length;
  const open = outcomes.filter((row) => row.decision === 'open').length;
  // A verdict needs 10 MEASURED rows and a window that is not mostly no-data. An earlier round
  // read every non-handoff row as a fallback, so an all-unmeasured window ("the status read came
  // back without a citation count") demoted a healthy cell. `closed` is unchanged — handoff +
  // fallback only; the guard is on measurability, never on a threshold.
  const measurable = closed.length >= MIN_LABELLED
    && (unmeasured + abandoned) <= outcomes.length * UNMEASURED_MAX_SHARE;
  return {
    n_window: outcomes.length,
    closed: closed.length,
    handoff: handoff.length,
    fallback,
    fallback_rate: _ratio(fallback, closed.length),
    graded: gradedRows.length,
    grade_unavailable: gradeUnavailable,
    sufficient_rate: _ratio(sufficient, gradedRows.length),
    median_helper_usd: _median(handoff.map((row) => _number(row.helper_usd)).filter((value) => value !== null)),
    median_reread: _median(closed.map((row) => _number(row.reread_rate)).filter((value) => value !== null)),
    lead_burst_usd: Number.isFinite(Number(leadBurstUsd)) ? Number(leadBurstUsd) : null,
    unmeasured,
    abandoned,
    open,
    measurable,
    collecting: !measurable,
  };
}

/** The first off-condition the window trips, or null when it trips none. */
function _exploreFailureReason(metrics, leadBurstUsd) {
  // Neither an `on → off` demotion nor a failed probe may rest on a window that is mostly
  // no-data — "unmeasured" is not evidence that the helper failed.
  if (!metrics.measurable) return null;
  if (metrics.fallback_rate > EXPLORE_FALLBACK_MAX) return REASONS.EXPLORE_FALLBACK_ABOVE;
  if (metrics.median_reread !== null && metrics.median_reread > EXPLORE_REREAD_MAX) return REASONS.EXPLORE_REREAD_ABOVE;
  if (metrics.median_helper_usd !== null && Number.isFinite(leadBurstUsd) && metrics.median_helper_usd >= leadBurstUsd) {
    return REASONS.EXPLORE_HELPER_USD_AT_OR_ABOVE;
  }
  if (metrics.graded >= GRADED_MIN && metrics.sufficient_rate < EXPLORE_SUFFICIENT_MIN) {
    return REASONS.EXPLORE_SUFFICIENT_BELOW;
  }
  return null;
}

function _evaluateExplore(cell, outcomes, now, leadBurstUsd) {
  const cellState = _stateOf(cell);
  const metrics = _exploreMetrics(outcomes, leadBurstUsd);

  if (cellState === 'on') {
    const reason = _exploreFailureReason(metrics, leadBurstUsd);
    if (reason) return _verdict('off', cellState, metrics, reason);
    return _verdict(cellState, cellState, metrics, null);
  }

  if (cellState === 'off') {
    // The 7-day probe timer: only the daily tick can move an off cell, and only when the
    // user has not vetoed it.
    const changedAt = _toMs(cell.state_changed_at);
    const nowMs = _toMs(now) ?? Date.now();
    const days = changedAt == null ? 0 : (nowMs - changedAt) / DAY_MS;
    if (!_vetoOf(cell) && days >= EXPLORE_PROBE_AFTER_DAYS) {
      return _verdict('probe', cellState, metrics, REASONS.EXPLORE_PROBE_AFTER);
    }
    return _verdict(cellState, cellState, metrics, null);
  }

  // probe: the next PROBE_N closed rows that landed AFTER the probe started decide it.
  const changedAt = _toMs(cell.state_changed_at);
  const probeWindow = outcomes
    .filter(_isClosedRow)
    .filter((row) => {
      const createdMs = _toMs(row.created_at);
      return changedAt == null || createdMs == null || createdMs >= changedAt;
    })
    .slice(0, PROBE_N);
  metrics.probed = probeWindow.length;
  if (probeWindow.length < PROBE_N) return _verdict(cellState, cellState, metrics, null);
  const failed = _exploreFailureReason(_exploreMetrics(probeWindow, leadBurstUsd), leadBurstUsd);
  if (failed) return _verdict('off', cellState, metrics, REASONS.EXPLORE_PROBE_FAILED);
  return _verdict('on', cellState, metrics, REASONS.EXPLORE_PROBE_PASSED);
}

/**
 * Pure. Decide the next state of one rule cell from its stored state and its trailing
 * window of outcomes. `reason` is null whenever the state does not change.
 * @param {{state?:string, user_veto?:number, state_changed_at?:string}} cell
 * @param {Array<object>} trailingOutcomes most-recent-first window of helper_outcomes rows
 * @param {{now?: number|string|Date, leadBurstUsd?: number, watcherUsd?: {usd:number, rows:number}|null}} [options]
 * @returns {{state:'on'|'off'|'probe', metrics:object, reason:string|null}}
 */
function evaluateCell(cell, trailingOutcomes, { now, leadBurstUsd, watcherUsd } = {}) {
  const outcomes = Array.isArray(trailingOutcomes) ? trailingOutcomes : [];
  const cellState = _stateOf(cell);
  if (_vetoOf(cell)) {
    // A vetoed cell is off, and it can never probe. Reason only when this is news.
    return { state: 'off', metrics: _kindMetrics(cell, outcomes, leadBurstUsd, now, watcherUsd), reason: cellState === 'off' ? null : REASONS.USER_VETO };
  }
  const kind = String(cell?.kind || '').trim();
  if (kind === 'explore' || String(cell?.cell_key || '').startsWith('explore|')) {
    return _evaluateExplore(cell, outcomes, now, leadBurstUsd);
  }
  // The delegate cell is measured, never governed -- metrics only, state untouched.
  if (_isDelegateCell(cell)) return _evaluateDelegate(cell, outcomes);
  return _evaluateWatch(cell, outcomes, watcherUsd, now);
}

/** The metrics a short-circuited (vetoed) cell reports — same shape as its kind's. */
function _kindMetrics(cell, outcomes, leadBurstUsd, now, watcherUsd) {
  void now;
  const kind = String(cell?.kind || '').trim();
  if (kind === 'explore' || String(cell?.cell_key || '').startsWith('explore|')) {
    return _exploreMetrics(outcomes, leadBurstUsd);
  }
  if (kind === 'delegate' || String(cell?.cell_key || '').startsWith('delegate|')) {
    return _delegateMetrics(outcomes);
  }
  return _watchMetrics(outcomes, watcherUsd);
}

// --- delegate ------------------------------------------------------

/**
 * Is this cell the delegate kind? `kind` is authoritative, but a row written
 * before the kind column existed (or a bare fixture) is recognised by the key grammar.
 */
function _isDelegateCell(cell) {
  const kind = String(cell?.kind || '').trim();
  return kind === 'delegate' || String(cell?.cell_key || '').startsWith('delegate|');
}

/** The label this row is counted under. Failed beats reworked beats accepted; an open row counts nowhere. */
function _delegateLabel(row) {
  if (!row || row.decision === 'open' || row.decision == null) return null;
  if (row.decision === 'failed') return 'failed';
  if (row.decision === 'redone') return 'redone';
  const generation = _factsGeneration(row);
  if (generation != null && generation >= 2) return 'reworked';
  if (row.decision === 'reworked') return 'reworked';
  if (row.decision === 'accepted') return 'accepted';
  return null;
}

function _factsGeneration(row) {
  let facts = row && row.facts_json;
  if (facts == null || facts === '') return null;
  if (typeof facts === 'string') {
    try {
      facts = JSON.parse(facts);
    } catch {
      // expected: unparsable facts carry no generation -- the row reads as generation 1
      return null;
    }
  }
  if (!facts || typeof facts !== 'object') return null;
  const generation = Number(facts.generation);
  return Number.isFinite(generation) ? generation : null;
}

/**
 * The delegate cell's REPORTED metrics. Routing feeds on these, so they
 * are counts and a median only — no threshold here reads them and no caller may turn one into a
 * state change (labels report, the router chooses, the evaluator is not involved).
 */
/**
 * Did the stored grade agree with the observable label? The stored
 * `agrees` bit is written at grading time (`delegateGradeToJson`); a row graded before the bit existed (or by
 * a caller that stored only a verdict) is re-derived with the same rule here — accepted, or landed
 * "landed === 1", counts as a sufficient outcome. `null` means the row carries no verdict at all,
 * so it is neither graded nor agreeing.
 */
function _gradeAgrees(row, grade) {
  if (typeof grade.agrees === 'boolean') return grade.agrees;
  if (typeof grade.sufficient !== 'boolean') return null;
  return grade.sufficient === (_delegateLabel(row) === 'accepted' || Number(row.landed) === 1);
}

/** A sample skipped because the worker and the judge share an identity family. */
function _gradeSkippedSameFamily(row) {
  const parsed = _parseGrade(row);
  if (!parsed) return false;
  if (parsed.skipped === 'grade_skipped_same_family') return true;
  return parsed.unavailable === true && parsed.error === 'grade_skipped_same_family';
}

/**
 * Counts, plus the calibration: `graded` rows carry a usable verdict, `agreement` is
 * the share of those whose verdict matched the observable label (null when nothing was graded —
 * an empty rate is not zero), and `skipped_same_family` counts the samples deliberately
 * skipped. These three are reported only: no state transition and no threshold reads them.
 */
function _delegateMetrics(outcomes) {
  const rows = (Array.isArray(outcomes) ? outcomes : []).filter((row) => _delegateLabel(row) !== null);
  const count = (label) => rows.filter((row) => _delegateLabel(row) === label).length;
  let graded = 0;
  let agreeing = 0;
  for (const row of rows) {
    const grade = _gradeOf(row);
    if (!grade) continue;
    const agrees = _gradeAgrees(row, grade);
    if (agrees === null) continue;
    graded += 1;
    if (agrees) agreeing += 1;
  }
  return {
    n: rows.length,
    accepted: count('accepted'),
    reworked: count('reworked'),
    redone: count('redone'),
    failed: count('failed'),
    usd_p50: _median(rows.map((row) => _number(row.helper_usd)).filter((value) => value !== null)),
    graded,
    agreement: _ratio(agreeing, graded),
    skipped_same_family: rows.filter(_gradeSkippedSameFamily).length,
  };
}

/**
 * A delegate cell NEVER changes state — it exists so the panel and the
 * router can read per-(route, model) outcomes, not to gate the guidance text. There is no probe
 * and no demotion, whatever the window says, so the verdict is always the stored state (default
 * 'on') with a null reason.
 */
function _evaluateDelegate(cell, outcomes) {
  return { state: _stateOf(cell), metrics: _delegateMetrics(outcomes), reason: null };
}

module.exports = {
  CELL_STATES,
  DAY_MS,
  EXPLORE_DECISIONS,
  EXPLORE_DEMOTION_REASONS,
  EXPLORE_FALLBACK_MAX,
  EXPLORE_OPEN_TTL_MS,
  EXPLORE_PROBE_AFTER_DAYS,
  EXPLORE_REREAD_MAX,
  EXPLORE_SUFFICIENT_MIN,
  GRADED_MIN,
  MIN_LABELLED,
  PROBE_N,
  REASONS,
  UNMEASURED_MAX_SHARE,
  WATCH_OFF_BELOW,
  WATCH_ON_ABOVE,
  WINDOW,
  // The delegate counts + calibration, exposed so the HTTP cell view can report them for a
  // cell whose stored verdict predates the calibration fields.
  delegateMetrics: _delegateMetrics,
  evaluateCell,
};
