'use strict';

// The PURE aggregation behind
// `bin/final-review-report.js --by-work-type`, plus the 7-day escape detector.
//
// PURE. This module never opens a database, never touches the filesystem and never reads the
// environment; a caller hands in plain lane records and receives rows back. The thin reader lives in
// `bin/final-review-report.js`.
//
// AGGREGATES ONLY. Nothing here returns a prompt, a report body, a finding text, a ruling, a key or an
// env value. `detectEscapes` reads report text but returns only a structured `{criterion, ref}` — the
// ref is a commit sha, a record id, or `report:<ticketId>@<at>`.
//
// The eleven work types and their scenario labels. A lane whose work type is unknown is grouped under
// `unclassified` (never dropped).
const WORK_TYPE_ORDER = Object.freeze([
  'facts', 'design_doc', 'docs', 'ops', 'transform', 'burndown', 'test_fix', 'bugfix', 'feature', 'tooling', 'owner_text',
]);

/** Scenario label per work type. */
const SCENARIO_BY_WORK_TYPE = Object.freeze({
  facts: 'S1', design_doc: 'S2', docs: 'S3', ops: 'S4', transform: 'S5', burndown: 'S6',
  test_fix: 'S7', bugfix: 'S8', feature: 'S9', tooling: 'S10', owner_text: 'S11',
});

/** A rate whose denominator is below this is the string `n too small`, never a number. */
const MIN_RATE_N = 5;
/** The L2 sunset threshold — 10 landed L2 lanes. */
const SUNSET_THRESHOLD = 10;
const DAY_MS = 24 * 60 * 60 * 1000;

// Criterion (d): the self-fault cues a lane's OWN report may carry, matched case-insensitively. Each
// is a generic first-person ownership cue — a measurement signal, never a verdict.
const SELF_FAULT_PHRASES = Object.freeze([
  'i introduced this regression',
  'my change caused the breakage',
  'this regression is my fault',
  'caused by my change',
  'my mistake broke the build',
]);

function text(value) {
  return value === null || value === undefined ? '' : String(value);
}

function toNumber(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function firstDefined(...values) {
  for (const value of values) if (value !== undefined && value !== null) return value;
  return undefined;
}

function parseTime(value) {
  const raw = text(value);
  if (!raw) return null;
  const ms = Date.parse(raw);
  return Number.isNaN(ms) ? null : ms;
}

/** Two dp, so a float sum never prints `0.30000000000000004`. */
function usd2(value) {
  return Math.round(toNumber(value) * 100) / 100;
}

/** Four dp — the same precision `report.js` uses for its own rates. */
function rate4(value) {
  return Math.round(value * 1e4) / 1e4;
}

/**
 * The rate rule: a number when the denominator is ≥ 5, the string `'n too small'`
 * otherwise (never a fabricated number).
 * @param {number} numerator
 * @param {number} denominator
 * @returns {number|'n too small'}
 */
function rateOrTooSmall(numerator, denominator) {
  if (toNumber(denominator) < MIN_RATE_N) return 'n too small';
  return rate4(toNumber(numerator) / toNumber(denominator));
}

/**
 * Normalize one lane into the canonical record the report reads. Tolerant: it accepts BOTH the record
 * shape and the census shape (`slug, landed, reviews_total,
 * real_catch_n, escapes[], escape_window_days, review_cost_usd, escalated_opus`), so `--lanes-json`
 * can reproduce the frozen census. `hasOutcome` is `landed || ended_outcome === 'completed'` when not
 * stated (the "with outcome" definition).
 *
 * NOTE: the census shape's `escape_window_days` IS the days the lane has been observed after
 * landing (the census fixture shows values like 10.3, 13.2, 1.8), so it maps to `observedDays`. A row may
 * still state `observedDays`/`observed_days` directly, or a `landedAt` alongside a `now`.
 *
 * @param {object} raw
 * @param {number|null} [now]
 * @returns {object}
 */
function normalizeLane(raw, now = null) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const slug = text(firstDefined(source.slug, ''));
  const landed = source.landed === true;
  const hasOutcome = source.hasOutcome !== undefined
    ? source.hasOutcome === true
    : (landed || text(source.ended_outcome) === 'completed');
  let observedDays = firstDefined(source.observedDays, source.observed_days, source.escape_window_days);
  if (observedDays === undefined || observedDays === null) {
    const landedAtMs = parseTime(source.landedAt);
    if (landedAtMs !== null && now !== null && Number.isFinite(Number(now))) {
      observedDays = (Number(now) - landedAtMs) / DAY_MS;
    }
  }
  const escapesRaw = source.escapes;
  return {
    slug,
    ticketId: source.ticketId === undefined && source.ticket_id === undefined
      ? null : text(firstDefined(source.ticketId, source.ticket_id)),
    workType: text(firstDefined(source.workType, source.work_type, '')),
    protected: source.protected === true,
    landed,
    hasOutcome,
    reviews: toNumber(firstDefined(source.reviews, source.reviews_total, 0)),
    realCatches: toNumber(firstDefined(source.realCatches, source.real_catch_n, 0)),
    escapes: Array.isArray(escapesRaw) ? escapesRaw.length : toNumber(escapesRaw),
    observedDays: observedDays === undefined || observedDays === null ? null : toNumber(observedDays),
    reviewUsd: toNumber(firstDefined(source.reviewUsd, source.review_cost_usd, 0)),
    escalatedOpus: source.escalatedOpus === true || source.escalated_opus === true,
    reviewLevel: source.reviewLevel === undefined && source.review_level === undefined
      ? null : text(firstDefined(source.reviewLevel, source.review_level)),
    l2SecondOnlyCatch: source.l2SecondOnlyCatch === true || source.l2_second_only_catch === true,
  };
}

/**
 * Sum a set of canonical lanes into one row.
 * @param {string} workType
 * @param {object[]} lanes canonical lanes
 * @returns {object}
 */
function aggregateRow(workType, lanes) {
  let withOutcome = 0;
  let reviewedLanes = 0;
  let reviews = 0;
  let realCatches = 0;
  let lanesWithCatch = 0;
  let escapes = 0;
  let observed7d = 0;
  let reviewUsd = 0;
  let escalatedOpus = 0;
  for (const lane of lanes) {
    if (lane.hasOutcome) withOutcome += 1;
    if (lane.reviews > 0) reviewedLanes += 1;
    reviews += lane.reviews;
    realCatches += lane.realCatches;
    if (lane.realCatches > 0) lanesWithCatch += 1;
    escapes += lane.escapes;
    if (lane.observedDays !== null && lane.observedDays >= 7) observed7d += 1;
    reviewUsd += lane.reviewUsd;
    if (lane.escalatedOpus) escalatedOpus += 1;
  }
  return {
    workType,
    scenario: SCENARIO_BY_WORK_TYPE[workType] || null,
    lanes: lanes.length,
    withOutcome,
    reviewedLanes,
    reviews,
    realCatches,
    lanesWithCatch,
    escapes,
    observed7d,
    reviewUsd: usd2(reviewUsd),
    escalatedOpus,
    catchRate: rateOrTooSmall(lanesWithCatch, reviewedLanes),
    escapeRate: rateOrTooSmall(escapes, withOutcome),
  };
}

/**
 * The whole report over plain lanes. PURE: no I/O, no clock, no environment.
 *
 * @param {object} input
 * @param {Array} input.lanes lane records (record or census shape)
 * @param {number|null} [input.now] epoch ms, used only to derive `observedDays` from a `landedAt`
 * @returns {{rows:object[], total:object, s12:object, sunset:object}}
 */
function buildWorkTypeReport(input = {}) {
  const source = input && typeof input === 'object' ? input : {};
  const now = source.now === undefined || source.now === null ? null : Number(source.now);
  const lanes = (Array.isArray(source.lanes) ? source.lanes : []).map((raw) => normalizeLane(raw, now));

  const byType = new Map();
  for (const lane of lanes) {
    const key = WORK_TYPE_ORDER.includes(lane.workType) ? lane.workType : 'unclassified';
    if (!byType.has(key)) byType.set(key, []);
    byType.get(key).push(lane);
  }

  const rows = [];
  for (const workType of WORK_TYPE_ORDER) {
    if (byType.has(workType)) rows.push(aggregateRow(workType, byType.get(workType)));
  }
  if (byType.has('unclassified')) rows.push(aggregateRow('unclassified', byType.get('unclassified')));

  const total = aggregateRow('TOTAL', lanes);
  const s12 = aggregateRow('S12 protected overlay', lanes.filter((lane) => lane.protected));
  s12.scenario = 'S12';

  // The L2 sunset count is taken over the lanes that are BOTH L2 AND landed.
  const l2Landed = lanes.filter((lane) => lane.reviewLevel === 'L2' && lane.landed);
  const secondOnlyCatchLanes = l2Landed.filter((lane) => lane.l2SecondOnlyCatch).length;
  const l2LandedLanes = l2Landed.length;
  let verdict;
  if (l2LandedLanes < SUNSET_THRESHOLD) {
    verdict = `waiting (${l2LandedLanes}/${SUNSET_THRESHOLD} L2 lanes)`;
  } else if (secondOnlyCatchLanes > 0) {
    verdict = 'keep L2';
  } else {
    verdict = `0 of ${l2LandedLanes}: S10 may drop to L1 by an owner-approved policy change`;
  }
  const sunset = { l2LandedLanes, secondOnlyCatchLanes, threshold: SUNSET_THRESHOLD, verdict };

  return { rows, total, s12, sunset };
}

function pad(value, width) {
  const str = String(value);
  return str.length >= width ? `${str} ` : str.padEnd(width);
}

function show(value) {
  return value === null || value === undefined ? 'n/a' : String(value);
}

/**
 * The human table, fixed width like `report.js#renderText`, then the sunset line.
 * @param {object} report `buildWorkTypeReport`'s answer
 * @returns {string}
 */
function renderWorkTypeText(report) {
  const columns = [
    ['work type', 24], ['scen', 5], ['lanes', 6], ['w/out', 6], ['revd', 6], ['revs', 6],
    ['catch', 6], ['w/catch', 8], ['esc', 5], ['obs7d', 6], ['catchRate', 12], ['escapeRate', 12], ['review$', 9],
  ];
  const lines = [];
  lines.push('work-type report');
  lines.push(columns.map(([name, width]) => pad(name, width)).join('').trimEnd());
  const rowLine = (row) => [
    pad(row.workType, 24), pad(show(row.scenario), 5), pad(row.lanes, 6), pad(row.withOutcome, 6),
    pad(row.reviewedLanes, 6), pad(row.reviews, 6), pad(row.realCatches, 6), pad(row.lanesWithCatch, 8),
    pad(row.escapes, 5), pad(row.observed7d, 6), pad(show(row.catchRate), 12), pad(show(row.escapeRate), 12),
    pad(row.reviewUsd.toFixed(2), 9),
  ].join('').trimEnd();
  for (const row of report.rows) lines.push(rowLine(row));
  lines.push(rowLine(report.total));
  lines.push(rowLine(report.s12));
  lines.push('');
  lines.push(`sunset: ${report.sunset.verdict}`);
  if (report.escapeSource) lines.push(`escape source: ${report.escapeSource}`);
  lines.push('rates with a denominator < 5 print "n too small" — never a number.');
  return lines.join('\n');
}

/* ------------------------------------------------------------------ *
 * the 7-day escape detector (definitions (a)-(d))
 * ------------------------------------------------------------------ */

/** True when two hex-ish commit ids name the same commit (equal, or one a ≥11-char prefix of the other). */
function shaMatches(a, b) {
  const left = text(a).toLowerCase();
  const right = text(b).toLowerCase();
  if (!left || !right) return false;
  if (left === right) return true;
  const shorter = left.length <= right.length ? left : right;
  const longer = left.length <= right.length ? right : left;
  return shorter.length >= 11 && longer.startsWith(shorter);
}

/** `This reverts commit <hash>` — the standard git revert trailer. */
const REVERTS_RE = /this reverts commit ([0-9a-f]{11,40})/i;

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * True when a subject is a LAND commit of EXACTLY this slug: `land(<slug>)` or
 * `land(<slug>-<6..8 lowercase hex>)`. A longer slug that merely STARTS with ours never matches — e.g.
 * `land(queue-nits-b-1a2b3c)` is NOT `queue-nits`.
 * @param {string} subject
 * @param {string} slug
 * @returns {boolean}
 */
function isLandSubjectForSlug(subject, slug) {
  const id = text(slug);
  if (!id) return false;
  const value = text(subject);
  if (value.startsWith(`land(${id})`)) return true;
  return new RegExp(`^land\\(${escapeRegExp(id)}-[0-9a-f]{6,8}\\)`).test(value);
}

/** `Revert "land(<slug>…)"` — a revert whose quoted title is a land commit of exactly this slug. */
function isRevertSubjectForSlug(subject, slug) {
  const prefix = 'Revert "';
  return text(subject).startsWith(prefix) && isLandSubjectForSlug(text(subject).slice(prefix.length), slug);
}

/**
 * The 7-day escape detector. PURE: returns the escapes a lane suffered within `windowDays` after its
 * first land commit. THIS IS A MEASUREMENT HEURISTIC, NOT A LEVEL DECISION — it counts what looks like
 * an escape so the report can show a rate; it never raises or lowers a review level and is not a
 * verdict about the lane.
 *
 * Criteria:
 *   (a) a later commit that reverts a land commit (a `This reverts commit <sha>` trailer, or a subject
 *       starting `Revert "land(<slug>`);
 *   (b) a later `fix…` commit, not the land commit and not itself a `land(<slug>` commit, whose subject
 *       or body names the slug and which touches at least one file a land commit touched;
 *   (c) an auto-revert record naming a land commit;
 *   (d) a fix-request / main-red record attributed to a land commit, or a program report of ANY lane that
 *       is this lane's own report carrying a self-fault phrase, or another lane's report naming the slug
 *       together with `red` or `regression`.
 *
 * Each ref is a commit sha, a record id, or `report:<ticketId>@<at>` — NEVER report text.
 *
 * @param {object} input
 * @param {{slug:string, landCommits:Array<{sha:string, at:string, files?:string[]}>}} input.lane
 * @param {Array<{sha:string, at:string, subject?:string, body?:string, files?:string[]}>} [input.laterCommits]
 * @param {Array<{ticketId?:string, slug?:string, at:string, text?:string}>} [input.reports]
 * @param {Array<{commit?:string, id?:string, at:string}>} [input.autoReverts]
 * @param {Array<{commit?:string, id?:string, at:string}>} [input.fixRequests]
 * @param {number} [input.windowDays]
 * @returns {Array<{criterion:'a'|'b'|'c'|'d', ref:string}>}
 */
function detectEscapes(input = {}) {
  const source = input && typeof input === 'object' ? input : {};
  const lane = source.lane && typeof source.lane === 'object' ? source.lane : {};
  const slug = text(lane.slug);
  const windowDays = source.windowDays === undefined ? 7 : toNumber(source.windowDays);
  const landCommits = (Array.isArray(lane.landCommits) ? lane.landCommits : [])
    .filter((commit) => commit && typeof commit === 'object');
  if (!landCommits.length) return [];

  // The window opens at the FIRST land commit (earliest `at`; array order breaks ties).
  const ordered = landCommits.map((commit, index) => ({ commit, index, at: parseTime(commit.at) }))
    .sort((a, b) => (a.at === null ? Infinity : a.at) - (b.at === null ? Infinity : b.at) || a.index - b.index);
  const firstAt = ordered[0].at;
  if (firstAt === null) return [];
  const startMs = firstAt;
  const endMs = firstAt + windowDays * DAY_MS;
  const inWindow = (atMs) => atMs !== null && atMs >= startMs && atMs <= endMs;

  const landShas = landCommits.map((commit) => text(commit.sha)).filter(Boolean);
  const landFiles = new Set();
  for (const commit of landCommits) {
    for (const file of (Array.isArray(commit.files) ? commit.files : [])) landFiles.add(text(file));
  }
  const isLandCommit = (sha) => landShas.some((candidate) => shaMatches(sha, candidate));
  const isLandSubject = (subject) => isLandSubjectForSlug(subject, slug);

  const found = [];
  const seen = new Set();
  const push = (criterion, ref) => {
    const value = text(ref);
    if (!value) return;
    const key = `${criterion}:${value}`;
    if (seen.has(key)) return;
    seen.add(key);
    found.push({ criterion, ref: value });
  };

  // (a) a later commit that reverts a land commit.
  for (const commit of (Array.isArray(source.laterCommits) ? source.laterCommits : [])) {
    if (!commit || typeof commit !== 'object') continue;
    if (!inWindow(parseTime(commit.at))) continue;
    const subject = text(commit.subject);
    const body = text(commit.body);
    if (isRevertSubjectForSlug(subject, slug)) { push('a', commit.sha); continue; }
    const match = REVERTS_RE.exec(`${subject}\n${body}`);
    if (match && landShas.some((sha) => shaMatches(match[1], sha))) push('a', commit.sha);
  }

  // (b) a later `fix…` commit naming the slug and touching a land file.
  for (const commit of (Array.isArray(source.laterCommits) ? source.laterCommits : [])) {
    if (!commit || typeof commit !== 'object') continue;
    if (!inWindow(parseTime(commit.at))) continue;
    if (isLandCommit(commit.sha) || isLandSubject(commit.subject)) continue;
    const subject = text(commit.subject);
    if (!subject.toLowerCase().startsWith('fix')) continue;
    const names = slug && (`${subject}\n${text(commit.body)}`).includes(slug);
    if (!names) continue;
    const files = Array.isArray(commit.files) ? commit.files : [];
    if (files.some((file) => landFiles.has(text(file)))) push('b', commit.sha);
  }

  // (c) an auto-revert record naming a land commit.
  for (const record of (Array.isArray(source.autoReverts) ? source.autoReverts : [])) {
    if (!record || typeof record !== 'object') continue;
    if (!inWindow(parseTime(record.at))) continue;
    if (landShas.some((sha) => shaMatches(record.commit, sha))) push('c', firstDefined(record.commit, record.id));
  }

  // (d) a fix-request / main-red record, or a program report naming the fault.
  for (const record of (Array.isArray(source.fixRequests) ? source.fixRequests : [])) {
    if (!record || typeof record !== 'object') continue;
    if (!inWindow(parseTime(record.at))) continue;
    if (landShas.some((sha) => shaMatches(record.commit, sha))) push('d', firstDefined(record.commit, record.id));
  }
  for (const report of (Array.isArray(source.reports) ? source.reports : [])) {
    if (!report || typeof report !== 'object') continue;
    if (!inWindow(parseTime(report.at))) continue;
    const body = text(report.text);
    const lower = body.toLowerCase();
    const ref = `report:${text(report.ticketId)}@${text(report.at)}`;
    if (slug && text(report.slug) === slug) {
      if (SELF_FAULT_PHRASES.some((phrase) => lower.includes(phrase))) push('d', ref);
      continue;
    }
    // Another lane's report: it names THIS slug together with `red` or `regression`.
    // Word-bounded: `red` inside "required"/"covered" and a longer slug sharing this prefix do not count.
    const namesSlug = slug && new RegExp(`(^|[^a-z0-9-])${escapeRegExp(slug.toLowerCase())}(?![a-z0-9-])`).test(lower);
    if (namesSlug && /\b(red|regression)\b/.test(lower)) {
      push('d', ref);
    }
  }

  return found;
}

module.exports = {
  WORK_TYPE_ORDER,
  SCENARIO_BY_WORK_TYPE,
  MIN_RATE_N,
  SUNSET_THRESHOLD,
  SELF_FAULT_PHRASES,
  normalizeLane,
  aggregateRow,
  rateOrTooSmall,
  isLandSubjectForSlug,
  isRevertSubjectForSlug,
  buildWorkTypeReport,
  renderWorkTypeText,
  detectEscapes,
};
