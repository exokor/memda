#!/usr/bin/env node
'use strict';

// The go/no-go evidence report for the memory retrieval planner.
//
// WHAT IT ANSWERS. After the planner has been live for a week, is planned recall good enough on its
// own terms, without blowing the owner-turn deadline or the fallback budget? It reads the two stores the
// telemetry wrote — CTM's `memory_injections` ledger (plan_outcome / planner_ms / arm) and the
// brain's `memory_judgments` verdicts — and prints, per judge, the precision of planned vs lexical vs
// declined, the verdict PASS / FAIL / INSUFFICIENT, and — when a cross-family model
// is configured — the two judges' agreement on the pairs both labelled.
//
// The 10% same-traffic HOLDOUT is retired (memory/memory-planner.js
// PLANNER_HOLDOUT_RATE = 0) now that a model rates every injection, so gate 1 is an ABSOLUTE bar —
// planned precision_relevant >= PLANNED_MIN_PRECISION percent over >= MIN_CROSS_PAIRS cross-family pairs
// — and the old `holdout` bucket becomes the INFORMATIONAL `lexical` bucket: it holds the historical
// `arm='shadow'` rows AND the rows whose turn was genuinely served lexical notes (`plan_outcome`
// `fallback_*` / `planner_unavailable`). It is printed, never gated, because with the holdout retired
// there is no comparison arm left to compare against.
//
// READ-ONLY, TWO SOURCES. The brain is opened `{readonly:true, fileMustExist:true}` (never the live
// write handle); the ledger is read either from a CTM base URL (the same `GET /api/agent-memory/
// injections` page the judge polls, via memory/ctm-context-client) or from a ledger sqlite FILE
// (`--ledger <path>`, opened read-only). Nothing here writes a database, and every printed value is a
// count, a closed code or an id already stored — never prompt, note or reply text (the v76 rule).
//
// THE CROSS-FAMILY JUDGE. The same-family `judge` role flatters the planner
// (18/30 agreement, every disagreement lenient), so the sample must be cross-family.
// The cross model is resolved from ITS OWN `model_defaults` row (`task_type='memory-judge-cross'`,
// memory/memory-judge.js#resolveCrossJudgeModel) — this report names no model, and the owner's own row
// is the only thing that counts. While that row is unset (or still follows another task) the cross
// judge is SKIPPED: it makes ZERO provider requests and the verdict can never be PASS (the same
// "no traffic is not PASS" rule packages/agent/lib/memory-review.js:16 applies). When it IS set, the report
// re-judges the pairs the same-family judge already labelled, in memory, and prints their agreement.

const judge = require('../memory/memory-judge');
// The memory GATE health check — a broken always-decline planner/verifier would
// otherwise silently stop every injection while the report still looks "quiet, nothing to inject".
// The coverage-label validation flag rides with it — while unvalidated, a fired `coverage_drop`
// is advisory only and both COVERAGE lines say so. The label-collapse rule, its stale-label line and its exit-code helper arrive on this same require.
const { assessGateHealth, COVERAGE_LABEL_VALIDATED, fmtLabelCheck, gateHealthExitCode, fmtGateHealth, fmtDropWindows } = require('../memory/memory-gate-health');
// The turn-level COVERAGE population lives in a pure module (this report is
// at its 1,500-line cap); it moved there WITH the small shared helpers it needs (`pct`, `wilsonInterval`,
// `isJudgedNote`, `RUBRIC_VERSION`), which this report requires back and re-exports, so every caller and
// test is untouched. The dependency is one-way (bin -> memory); a back-require would be a lint cycle.
const {
  coverageTurnRows, coveragePopulation, conflictingTurns, integrityBlock, integrityExitCode, withStrictTwin,
  degenerateSuffix, RUBRIC_VERSION, PRECISION_LABELS, WILSON_Z, pct, wilsonInterval, isJudgedNote, isLedgerVerdict, normalizeRubric,
  readModelJudgments, precisionByJudgeMethod,
  stageSummary, deliveryTurnRows, deliveryByDay, gateRetention, fmtStageLines, fmtDeliveryLines, fmtGateRetentionLines,
} = require('../memory/memory-gonogo-coverage');

// Thresholds, in ONE place so the print and the verdict cannot disagree.
const MIN_CROSS_PAIRS = 50; // "a cross-family judge sample of at least 50 pairs"
// Gate 1's ABSOLUTE floor, in percent — 2x the measured lexical baseline (6.3% relevant, offline
// eval of 60 delivered injections). The old `2x the holdout's ratio` bar is gone with the
// holdout: there is no comparison arm to divide by any more.
const PLANNED_MIN_PRECISION = 12.6;
const RECALL_P95_MS = 3000; // 1,500 predates the broker deadline; 3,000 = half the new 6,000 ms deadline, above today's p99 2,186 ms (regression gate, not the old limit).
const FALLBACK_MAX_SHARE = 0.10; // "fallback_* is at most 10% of non-gated turns"
const DEFAULT_WINDOW_DAYS = 7;
// 'skipped_rule' rows are gate attempts, not planner turns, so they are excluded
// from the "non-gated turns" denominator the fallback share is measured over.
const GATED_OUTCOME = 'skipped_rule';

// The post-gate population.
// One place each so the report, the print and the tests cannot drift: the repeat bucket edges, the
// needed-bucket vocabulary, and the judge-staleness bound. (`WILSON_Z`, `PRECISION_LABELS`,
// `RUBRIC_VERSION`, `pct`, `wilsonInterval` and `isJudgedNote` moved to memory-gonogo-coverage.js.)
const REPEAT_BUCKETS = Object.freeze(['1', '2-3', '4-9', '10+']);
const NEEDED_BUCKETS = Object.freeze(['yes', 'no', 'unclear', 'none']);
const STALE_JUDGE_MS = 12 * 3600 * 1000;
const JUDGE_CHECKPOINT = 'memory-judge';

// The PRIMARY population is
// the CURRENT rubric's inject arm — the population the 80% target is actually about (the
// old "overall" mixed 23 rubric-v1 rows and 10 retired shadow rows with the current traffic).
// `RUBRIC_VERSION` (imported from the judge, never re-spelled) is required above from
// memory-gonogo-coverage.js, which moved there so that module has no back-require to this report.
// "the claim needs n >= 100" (n = 100 at p = 0.8 gives [0.711, 0.867]).
const CLAIM_N = 100;
// The relevance order the cross-family agreement counts strictness with (relevant > partial >
// irrelevant > stale_or_wrong) — ONE place, so the two agreement blocks cannot drift.
const RELEVANCE_RANK = Object.freeze({ relevant: 3, partial: 2, irrelevant: 1, stale_or_wrong: 0 });
// Per a product decision (program memory, v7): the 80% useful TARGET counts RELEVANT-ONLY
// notes; relevant + partial is only the "not the target" line. ONE place for the target label set.
const TARGET_RELEVANCE_LABELS = Object.freeze(['relevant']);

/** One bounded string, never longer than `max`. */
function clip(value, max) { const s = value === null || value === undefined ? '' : String(value); return s.length > max ? s.slice(0, max) : s; }

function parseJsonArray(raw) {
  try {
    const parsed = JSON.parse(String(raw == null ? '[]' : raw));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    // expected: a row whose JSON column was hand-edited reads as "no notes recorded here"
    return [];
  }
}

// ── the ledger read ──────────────────────────────────────────────────────────────────────────────

// The ledger column list, with the same pre-v85 fallback CTM's read applies (packages/ctm/
// lib/read-pool-extension-ops.js): a ledger file predating v85 still lists, plan fields NULL.
const LEDGER_BASE_COLUMNS = `receipt_id, session_id, prompt_id, client, arm, outcome, carrier_stage, job_kind,
  note_ids_json, ranks_json, scores_json, notice_chars, elapsed_ms, holdout_u, at_ms, updated_at_ms`;

/** Map a raw ledger row (sqlite column names) to the CTM wire shape the report works in. */
function ledgerRowToWire(row) {
  return {
    receipt_id: String(row.receipt_id || ''),
    session_id: String(row.session_id || ''),
    prompt_id: String(row.prompt_id || ''),
    client: String(row.client || ''),
    arm: String(row.arm || ''),
    outcome: String(row.outcome || ''),
    job_kind: row.job_kind == null ? null : String(row.job_kind),
    note_ids: parseJsonArray(row.note_ids_json),
    elapsed_ms: row.elapsed_ms == null ? null : Number(row.elapsed_ms),
    at_ms: Number(row.at_ms) || 0,
    plan_outcome: row.plan_outcome == null ? null : String(row.plan_outcome),
    planner_ms: row.planner_ms == null ? null : Number(row.planner_ms),
    retrieval_ms: row.retrieval_ms == null ? null : Number(row.retrieval_ms),
    verifier_ms: row.verifier_ms == null ? null : Number(row.verifier_ms),
    candidate_count: row.candidate_count == null ? null : Number(row.candidate_count),
    empty_reason: row.empty_reason == null ? null : String(row.empty_reason),
  };
}

/** Read the ledger from a sqlite FILE, read-only. Never opens the file for writing. */
function readLedgerFile(dbPath) {
  const Database = require('better-sqlite3');
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    const names = new Set(db.prepare('PRAGMA table_info(memory_injections)').all().map((r) => r && r.name));
    const plan = names.has('plan_outcome') && names.has('planner_ms')
      ? 'plan_outcome, planner_ms' : 'NULL AS plan_outcome, NULL AS planner_ms';
    // The v100 stage columns, with the same pre-migration fallback (stage fields NULL).
    const stages = names.has('retrieval_ms') && names.has('verifier_ms') && names.has('candidate_count') && names.has('empty_reason')
      ? 'retrieval_ms, verifier_ms, candidate_count, empty_reason'
      : 'NULL AS retrieval_ms, NULL AS verifier_ms, NULL AS candidate_count, NULL AS empty_reason';
    return db.prepare(`SELECT ${LEDGER_BASE_COLUMNS}, ${plan}, ${stages} FROM memory_injections ORDER BY at_ms ASC`).all()
      .map(ledgerRowToWire);
  } finally {
    db.close();
  }
}

/** Read the ledger page(s) from a CTM base URL via the judge's own client. */
async function readLedgerCtm(ctmClient, { sinceMs }) {
  const out = [];
  let cursor = null;
  for (let page = 0; page < 200; page += 1) {
    const answer = await ctmClient.listInjections({ sinceMs, cursor, limit: 200 });
    if (answer && answer.error) {
      const err = new Error(`ledger unreadable (${clip(answer.error, 60)})`);
      err.code = 'MEMDA_GONOGO_LEDGER_UNAVAILABLE';
      throw err; // RETHROW: an unreadable ledger is never an empty one (rule)
    }
    const rows = Array.isArray(answer && answer.rows) ? answer.rows : [];
    out.push(...rows);
    cursor = answer && typeof answer.next_cursor === 'string' && answer.next_cursor ? answer.next_cursor : null;
    if (!cursor || !rows.length) break;
  }
  return out;
}

// ── the report ───────────────────────────────────────────────────────────────────────────────────

/** The one bucket name that is NOT an inject arm: withheld notes the agent never saw. */
const SHADOW_BUCKET = 'shadow';
/** The four inject-arm plan buckets, in print order — every rate over these excludes `SHADOW_BUCKET`. */
const INJECT_PLAN_BUCKETS = Object.freeze(['planned', 'lexical', 'declined', 'other']);

/**
 * The bucket one ledger row belongs to for the per-outcome table.
 *
 * `shadow` is its OWN bucket, never `lexical`: since precision-80 an `arm='shadow'`
 * row carries the notes the per-note verifier WITHHELD — plus shadow-only `sh-…` receipts for turns
 * that injected nothing — and those notes were never shown to the agent, so they must not enter ANY
 * inject-arm rate. Its useful/total evidence is the WITHHELD line (`withheldPopulation`), printed
 * beside it; this bucket is not gated.
 *
 * `lexical` (formerly `holdout`) is now STRICTLY the INJECT-arm turn served lexical notes: a
 * turn whose plan fell through to today's lexical search (`fallback_*` / `planner_unavailable`). It is
 * informational — nothing is gated on it.
 */
function outcomeBucket(row) {
  const planOutcome = row.plan_outcome == null ? '' : String(row.plan_outcome);
  if (row.arm === 'shadow') return SHADOW_BUCKET;
  if (planOutcome.startsWith('fallback_') || planOutcome === 'planner_unavailable') return 'lexical';
  if (planOutcome === 'planned') return 'planned';
  if (planOutcome === 'declined') return 'declined';
  return 'other';
}

function emptyDist() {
  return { pairs: 0, judged: 0, relevant: 0, partial: 0, irrelevant: 0, stale_or_wrong: 0, unjudged: 0 };
}

function finishDist(d) {
  return {
    ...d,
    precision_relevant: pct(d.relevant, d.judged),
    precision_relevant_or_partial: pct(d.relevant + d.partial, d.judged),
    noise_share: pct(d.irrelevant + d.stale_or_wrong, d.judged),
  };
}

// ── the post-gate population ────────────────────────────────────────────

/** Parse `--since`: an epoch-ms integer (`/^-?\d+$/`) or any ISO-8601 timestamp `Date.parse` accepts. */
function parseSinceMs(value) {
  const text = String(value == null ? '' : value).trim();
  if (!text) throw new Error('--since needs an ISO-8601 timestamp or an epoch-ms integer');
  if (/^-?\d+$/.test(text)) return Number(text);
  const ms = Date.parse(text);
  if (!Number.isFinite(ms)) throw new Error(`--since is not an ISO-8601 timestamp or epoch-ms: ${clip(text, 40)}`);
  return ms;
}

/** The SQLite UTC text form (`YYYY-MM-DD HH:MM:SS`) of an epoch-ms — the shape CTM's `created_at` uses. */
function sqliteTextFromMs(ms) {
  return new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
}

/** Parse a stored timestamp that is either ISO-8601 (`...T...Z`) or SQLite UTC text, as UTC ms. */
function parseUtcTextMs(text) {
  if (typeof text !== 'string' || !text) return NaN;
  const withT = text.includes('T') ? text : text.replace(' ', 'T');
  const hasZone = /[zZ]$/.test(withT) || /[+-]\d{2}:?\d{2}$/.test(withT);
  return Date.parse(hasZone ? withT : `${withT}Z`);
}

/** The repeat bucket one `repeat_count` lands in. Below 1 (a row that is not an inject row) reads '1'. */
function repeatBucketOf(count) {
  const n = Number(count) || 0;
  if (n <= 1) return '1';
  if (n <= 3) return '2-3';
  if (n <= 9) return '4-9';
  return '10+';
}

/** The needed bucket for one receipt's judge label: its own literal, or 'none' when absent/unrecognised. */
function neededBucket(needed) {
  const value = needed == null ? '' : String(needed);
  return NEEDED_BUCKETS.includes(value) && value !== 'none' ? value : 'none';
}

function emptyPostDist() { return { judged: 0, useful: 0, relevant: 0, useful_rate: 0, ci95: null }; }

function finishPostDist(dist) {
  dist.useful_rate = pct(dist.useful, dist.judged);
  dist.ci95 = wilsonInterval(dist.useful, dist.judged);
  return dist;
}

/** Counts by `status` × `plan_outcome`, the declined share over plan-carrying rows, and the total. */
function summarizeAttempts(attempts) {
  const byStatus = {};
  let total = 0;
  let declined = 0;
  let denominator = 0;
  for (const attempt of attempts) {
    const status = attempt && attempt.status ? String(attempt.status) : 'unknown';
    const plan = attempt && attempt.plan_outcome ? String(attempt.plan_outcome) : 'none';
    if (!byStatus[status]) byStatus[status] = {};
    byStatus[status][plan] = (byStatus[status][plan] || 0) + 1;
    total += 1;
    if (plan === 'declined') declined += 1;
    if (plan === 'planned' || plan === 'declined' || plan.startsWith('fallback_')) denominator += 1;
  }
  return { total, by_status: byStatus, declined_share: denominator ? declined / denominator : null };
}

/**
 * The post-gate population: usefulness of the SAME-FAMILY judged (receipt, note) pairs over the
 * window, split by plan outcome, repeat bucket and the judge's `needed` label, plus one `overall` row
 * (its `judged` equals each INJECT table's sum — excludes the withheld `by_plan.shadow` bucket, see
 * `SHADOW_BUCKET`) and the attempt-record counts from CTM telemetry. Pure over its inputs — no I/O.
 *
 * @param {{ledgerRows:object[], sameFamily:object, attempts:object[]|null, sinceMs:number|null}} input
 */
function postGate({ ledgerRows, sameFamily, attempts = null, sinceMs = null }) {
  const rows = sinceMs == null
    ? ledgerRows
    : ledgerRows.filter((row) => Number(row.at_ms) >= sinceMs);
  const rowsByReceipt = new Map();
  // The window's inject rows, per note id: how many times a note was injected at or before a time.
  const injectTimesByNote = new Map();
  for (const row of rows) {
    rowsByReceipt.set(String(row.receipt_id), row);
    if (row.arm !== 'inject') continue;
    const at = Number(row.at_ms);
    for (const id of (row.note_ids || [])) {
      const key = String(id);
      if (!injectTimesByNote.has(key)) injectTimesByNote.set(key, []);
      injectTimesByNote.get(key).push(at);
    }
  }
  const repeatCount = (noteId, atMs) => {
    const times = injectTimesByNote.get(String(noteId));
    if (!times) return 0;
    let n = 0;
    for (const t of times) if (t <= atMs) n += 1;
    return n;
  };

  const tables = {
    by_plan: { planned: emptyPostDist(), shadow: emptyPostDist(), lexical: emptyPostDist(), declined: emptyPostDist(), other: emptyPostDist() },
    by_repeat: { '1': emptyPostDist(), '2-3': emptyPostDist(), '4-9': emptyPostDist(), '10+': emptyPostDist() },
    by_needed: { yes: emptyPostDist(), no: emptyPostDist(), unclear: emptyPostDist(), none: emptyPostDist() },
  };
  const overall = emptyPostDist();
  const byKey = sameFamily && sameFamily.byKey ? sameFamily.byKey : new Map();
  const needed = sameFamily && sameFamily.neededByReceipt ? sameFamily.neededByReceipt : new Map();

  for (const [key, label] of byKey.entries()) {
    if (!label || !PRECISION_LABELS.includes(label.relevance)) continue;
    // A credit row enters NO post-gate table — it is evidence for COVERAGE only.
    if (!isLedgerVerdict(label)) continue;
    if (sinceMs != null && !(Number(label.injected_at_ms) >= sinceMs)) continue;
    const sep = key.indexOf('\u0000');
    const receiptId = sep < 0 ? key : key.slice(0, sep);
    const noteId = sep < 0 ? '' : key.slice(sep + 1);
    const row = rowsByReceipt.get(receiptId) || null;
    const plan = row ? outcomeBucket(row) : 'other';
    const repeat = repeatBucketOf(row ? repeatCount(noteId, Number(row.at_ms)) : 0);
    const need = neededBucket(needed.get(receiptId));
    const useful = label.relevance === 'relevant' || label.relevance === 'partial' ? 1 : 0;
    const relevant = label.relevance === 'relevant' ? 1 : 0;
    // Every judged pair lands in exactly one row of each INJECT table AND in `overall`, so the
    // reconciliation asserts (overall.judged == each inject table's sum) is structural.
    //
    // A withheld (`shadow`) note was NEVER shown to the agent, so it lands ONLY in its own
    // `by_plan.shadow` bucket — never in `by_repeat` (a never-injected note has no repeat count),
    // never in `by_needed`, and never in `overall`. Those three stay inject-arm aggregates; the
    // withheld population is reported by the WITHHELD line (`withheldPopulation`) and this bucket.
    const dists = plan === SHADOW_BUCKET
      ? [tables.by_plan.shadow]
      : [tables.by_plan[plan], tables.by_repeat[repeat], tables.by_needed[need], overall];
    for (const dist of dists) {
      dist.judged += 1;
      dist.useful += useful;
      dist.relevant += relevant;
    }
  }
  for (const group of Object.values(tables)) for (const dist of Object.values(group)) finishPostDist(dist);
  finishPostDist(overall);

  return {
    by_plan: tables.by_plan,
    by_repeat: tables.by_repeat,
    by_needed: tables.by_needed,
    overall,
    attempts: attempts == null ? null : summarizeAttempts(attempts),
  };
}

// ── the target population ─────────────────────────────────────────────────

// `isJudgedNote` (and `PRECISION_LABELS`) moved to memory-gonogo-coverage.js and is required above.

/**
 * True when a verdict belongs to the PRIMARY population. `rubric` (default RUBRIC_VERSION) keeps only
 * rubric_version = `rubric` AND arm = 'inject'; `rubric = null` (`--all-rubrics`) keeps every
 * judged note (any rubric, any arm) — today's population, the SECONDARY line and the restoration.
 * `--rubric <n>` passes an older rubric number through the same filter.
 */
function isPrimaryLabel(label, rubric = RUBRIC_VERSION) {
  if (!isJudgedNote(label)) return false;
  // An in-context credit note never enters PRIMARY (nor, via its caller, WITHHELD).
  if (!isLedgerVerdict(label)) return false;
  if (rubric == null) return true;
  return Number(label.rubric_version) === rubric && String(label.arm) === 'inject';
}

/** The keys of the PRIMARY population, from a `receipt\u0000note -> label` verdict map. */
function primaryPopulationKeys(byKey, rubric = RUBRIC_VERSION) {
  const keys = [];
  for (const [key, label] of byKey.entries()) if (isPrimaryLabel(label, rubric)) keys.push(key);
  return keys;
}

/**
 * The PRIMARY line's distribution (line 1): useful / judged over the target population,
 * with its Wilson 95% interval and n. `claim_ready` is `n >= CLAIM_N` — the "claim needs n >= 100"
 * flag. With `rubric = null` (--all-rubrics) it is the OLD population, so its numbers equal
 * the SECONDARY line and the pre-change "overall" byte for byte; `--rubric 2`
 * selects that older rubric instead.
 */
function primaryPopulation({ byKey, rubric = RUBRIC_VERSION }) {
  const dist = { judged: 0, useful: 0, relevant: 0 };
  for (const label of byKey.values()) {
    if (!isPrimaryLabel(label, rubric)) continue;
    dist.judged += 1;
    if (label.relevance === 'relevant' || label.relevance === 'partial') dist.useful += 1;
    if (TARGET_RELEVANCE_LABELS.includes(label.relevance)) dist.relevant += 1;
  }
  return {
    rubric_version: rubric,
    arm: rubric == null ? null : 'inject',
    // The pass/fail target is the RELEVANT-ONLY population.
    target: 'relevant-only',
    ...withStrictTwin(finishPostDist(dist)),
    claim_n: CLAIM_N,
    claim_ready: dist.judged >= CLAIM_N,
  };
}

/**
 * The WITHHELD line (line 4): useful / total over the retired holdout's `arm='shadow'`
 * verdicts in the window — the notes the verifier stood down, judged on the same rubric. Rubric-current
 * under the default population filter, like PRIMARY.
 */
function withheldPopulation({ byKey, rubric = RUBRIC_VERSION }) {
  let judged = 0;
  let useful = 0;
  for (const label of byKey.values()) {
    if (!isJudgedNote(label)) continue;
    // An in-context credit note is not a withheld shadow note either.
    if (!isLedgerVerdict(label)) continue;
    if (String(label.arm) !== 'shadow') continue;
    if (rubric != null && Number(label.rubric_version) !== rubric) continue;
    judged += 1;
    if (label.relevance === 'relevant' || label.relevance === 'partial') useful += 1;
  }
  return { judged, useful, useful_rate: pct(useful, judged) };
}

/**
 * The PRIMARY note rows `useful_drop` window compares: one `{useful, session_id, at_ms}`
 * per judged PRIMARY note (rubric-current, arm='inject'), the delivery time and session id read from the
 * note's own ledger row. A primary verdict with no ledger row in the window carries no delivery record,
 * so it cannot be ordered or clustered and is left out — `n` is therefore the CLUSTERABLE primary count.
 */
function primaryNoteRows({ byKey, rowsByReceipt, rubric = RUBRIC_VERSION }) {
  const out = [];
  for (const [key, label] of byKey.entries()) {
    if (!isPrimaryLabel(label, rubric)) continue;
    const row = rowsByReceipt.get(key.slice(0, key.indexOf('\u0000')));
    const at = row ? Number(row.at_ms) : NaN;
    if (!Number.isFinite(at)) continue;
    out.push({
      useful: label.relevance === 'relevant' || label.relevance === 'partial' ? 1 : 0,
      relevance: label.relevance, session_id: String(row.session_id || ''), at_ms: at,
    });
  }
  return out;
}

/**
 * The CROSS line (line 2): the cross-family judge's usefulness on the PRIMARY rows, plus
 * its exact agreement with the same-family judge on those same rows. Restricted to the primary key set
 * so the printed rate is "same rows, cross judge".
 * (per a product decision): it also carries the strict relevant-only twin (`relevant`,
 * `strict_rate`, `strict_ci95`) — the CROSS target — via the SAME `withStrictTwin` PRIMARY uses.
 */
function crossPrimaryStats({ primaryKeys, byKey, crossLabels }) {
  let judged = 0;
  let useful = 0;
  let relevant = 0;
  let shared = 0;
  let exact = 0;
  let crossStricter = 0;
  for (const key of primaryKeys) {
    const cross = crossLabels.get(key);
    if (!cross || !PRECISION_LABELS.includes(cross.relevance)) continue;
    // Neither side of a shared pair may be a credit row (the key set already excludes
    // them; this keeps the rule in one predicate).
    if (!isLedgerVerdict(cross)) continue;
    const self = byKey.get(key);
    if (!isLedgerVerdict(self)) continue;
    judged += 1;
    if (cross.relevance === 'relevant' || cross.relevance === 'partial') useful += 1;
    // Per a product decision: the CROSS target is relevant-only too — same label set as PRIMARY.
    if (TARGET_RELEVANCE_LABELS.includes(cross.relevance)) relevant += 1;
    if (isJudgedNote(self)) {
      shared += 1;
      if (cross.relevance === self.relevance) exact += 1;
      else if (RELEVANCE_RANK[cross.relevance] < RELEVANCE_RANK[self.relevance]) crossStricter += 1;
    }
  }
  return withStrictTwin({
    judged, useful, useful_rate: pct(useful, judged), ci95: wilsonInterval(useful, judged),
    relevant, shared_pairs: shared, exact, agreement_share: pct(exact, shared), cross_stricter: crossStricter,
  });
}

/**
 * The CORRECTED line (line 5): the labeller-corrected estimate
 * `p x precision + (1 - p) x miss`, where p is the PRIMARY population's judge-useful share (the live
 * rate being corrected) — NOT the blind check's own useful/not split, which is stratified by design
 * (e.g. 30/30) and says nothing about the live mix. n_useful/n_not are the blind sample sizes, carried
 * for the record. The precision/miss inputs come verbatim from `--blind-check <file>` ({"useful_precision","miss_rate","n_useful","n_not"}); with no file (or
 * an invalid one) the answer is `{computed:false}` and the report prints "not computed". Precision and
 * miss are PERCENTS, matching the report's own numbers, so the result is a percent too.
 */
function computeCorrected(input, primary) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { computed: false, reason: 'no_input' };
  const precision = Number(input.useful_precision);
  const miss = Number(input.miss_rate);
  const nUseful = Number(input.n_useful);
  const nNot = Number(input.n_not);
  if (![precision, miss, nUseful, nNot].every((n) => Number.isFinite(n))) return { computed: false, reason: 'bad_input' };
  if (nUseful + nNot <= 0) return { computed: false, reason: 'empty_sample' };
  const judged = primary && Number(primary.judged);
  if (!Number.isFinite(judged) || judged <= 0) return { computed: false, reason: 'no_primary' };
  const p = Number(primary.useful) / judged;
  return {
    computed: true,
    useful_precision: precision, miss_rate: miss, n_useful: nUseful, n_not: nNot, p,
    value: Math.round((p * precision + (1 - p) * miss) * 10) / 10,
  };
}

/** Read the `--blind-check` JSON file; a missing/invalid file is "not computed", never a throw. */
function readBlindCheck(filePath) {
  if (!filePath) return null;
  try {
    return JSON.parse(require('node:fs').readFileSync(String(filePath), 'utf8'));
  } catch {
    // REPORT: an unreadable/invalid --blind-check file leaves CORRECTED "not computed"
    return null;
  }
}

// ── the turn-join refusal (generic across clients) ──────────────────────────────────────────

/**
 * Why ONE ledger row has no turn this report can
 * join, and the client that owns it. The refusal reason is `''` when the row IS joinable.
 *
 * ROOT CAUSE, with evidence. CTM's ONE turn reader — packages/ctm/lib/memory-injection-turn.js
 * `readInjectionTurn` — parses the Claude Code JSONL shape only: it keys on a top-level `promptId`
 * (memory-injection-turn.js:70,109-111) that assistant entries never carry and reads `message.content`
 * text blocks (:86-97). The transcript resolver beside it is Claude-only too
 * (lib/api/agent-memory-injections.js:482 `resolveClaudeJsonlPath`), and CTM's HTTP route refuses every
 * other client at lib/api/agent-memory-injections.js:476 (`row.client !== 'claude'` -> 409 `unjoinable`).
 * The LIVE memory judge reaches turns through that same route (packages/agent/memory/memory-judge.js:785-791
 * `readTurn` -> `getInjectionTurn`) and gates non-Claude rows again in `eligibleRow`
 * (memory-judge.js:675). No Codex/gemini/cursor/opencode turn reader exists anywhere (the only Codex
 * rollout reader, packages/ctm/lib/codex-turn-context.js, reads model/posture — never prompt or
 * reply text). So a non-Claude row is REFUSED here, explicitly and per client, and counted by the report
 * — never silently dropped, and never a second transcript parser.
 *
 * The rule lives here ONCE and is called by BOTH the local reader and the report's per-client count, so
 * the two can never drift.
 *
 * @returns {{reason: ''|'unjoinable', client: string}} `client` labels the refusal even when joinable.
 */
function turnJoinRefusal(row) {
  const promptId = row && typeof row.prompt_id === 'string' ? row.prompt_id : '';
  const client = row && typeof row.client === 'string' && row.client ? row.client : 'unknown';
  // The SAME condition CTM's route refuses on (agent-memory-injections.js:476): no turn key, or a client
  // whose rollout the Claude JSONL reader cannot parse.
  if (!promptId || client !== 'claude') return { reason: 'unjoinable', client };
  return { reason: '', client };
}

/**
 * How many ledger rows each client contributes that no reader can join (`{ codex: 12, gemini: 3 }`).
 * A client with zero refusals is absent; an empty object means every row is joinable. Pure over its input.
 */
function countUnjoinableByClient(rows) {
  const counts = {};
  for (const row of Array.isArray(rows) ? rows : []) {
    const refusal = turnJoinRefusal(row);
    if (!refusal.reason) continue;
    counts[refusal.client] = (counts[refusal.client] || 0) + 1;
  }
  return counts;
}

// ── the local turn reader ──────────────────────────────────────────────────────────

/**
 * A ctmClient-shaped turn source for `--ledger` runs, so the cross-family pass runs with
 * NO HTTP to 3456. `getInjectionTurn({receiptId})` looks the receipt up in the SAME read-only ledger
 * file the report already reads, resolves its transcript through `transcript_files` (agent_session_id,
 * then ctm_session_id — the id the ledger stores), and folds the turn with CTM's OWN reader
 * (packages/ctm/lib/memory-injection-turn.js#readInjectionTurn, the module the HTTP route uses).
 * Every handle is read-only; nothing here writes.
 *
 * A refusal is the client's own `{error}` shape, never a throw — the contract memory-judge.js#readTurn
 * already expects from the live client.
 *
 * @returns {{getInjectionTurn: Function, close: Function}}
 */
function createLocalTurnReader({ ledgerPath } = {}) {
  const Database = require('better-sqlite3');
  const { readInjectionTurn } = require('@memda/ctm/lib/memory-injection-turn');
  let db = null;
  const handle = () => {
    if (!db) db = new Database(ledgerPath, { readonly: true, fileMustExist: true });
    return db;
  };
  return {
    async getInjectionTurn({ receiptId } = {}) {
      let row = null;
      try {
        row = handle().prepare('SELECT session_id, prompt_id, client FROM memory_injections WHERE receipt_id = ?')
          .get(String(receiptId)) || null;
      } catch {
        return { error: 'ledger_unavailable' }; // REPORT: an unreadable ledger is never "no such turn"
      }
      if (!row) return { error: 'injection_not_found' };
      // The refusal NAMES the client (`{error:'unjoinable', client:'codex'}`) so a caller — and the
      // report's per-client count — can say WHICH client's turn could not be joined. `readTurn` reads only
      // `.error`, so the extra field is contract-compatible with the live client's `{error}` shape.
      const refusal = turnJoinRefusal(row);
      if (refusal.reason) return { error: refusal.reason, client: refusal.client };
      let transcriptPath = '';
      try {
        const found = handle().prepare('SELECT jsonl_path FROM transcript_files WHERE agent_session_id = ? OR ctm_session_id = ? LIMIT 1')
          .get(String(row.session_id), String(row.session_id));
        transcriptPath = found && found.jsonl_path ? String(found.jsonl_path) : '';
      } catch {
        transcriptPath = ''; // REPORT: no transcript_files table -> transcript_unavailable
      }
      if (!transcriptPath) return { error: 'transcript_unavailable' };
      const turn = await readInjectionTurn({ transcriptPath, promptId: row.prompt_id });
      if (!turn || turn.ok !== true) return { error: (turn && turn.reason) || 'turn_not_found' };
      return {
        receipt_id: String(receiptId), prompt_id: row.prompt_id,
        prompt_text: turn.prompt_text, reply_text: turn.reply_text, next_prompt_text: turn.next_prompt_text,
      };
    },
    close() {
      if (!db) return;
      try { db.close(); } catch { /* expected: closing an already-closed handle is a no-op */ }
      db = null;
    },
  };
}

/**
 * The memory-judge checkpoint's freshness: `{ updated_at, stale }`. Stale when the row is missing or its
 * `updated_at` is older than `STALE_JUDGE_MS` — a report that measures the judge must say whether
 * the judge is alive. Read through the injected read-only `getDb`.
 */

/**
 * The memory-judge checkpoint's freshness: `{ updated_at, stale }`. Stale when the row is missing or its
 * `updated_at` is older than `STALE_JUDGE_MS` — a report that measures the judge must say whether
 * the judge is alive. Read through the injected read-only `getDb`.
 */
function readJudgeFreshness(getDb, now = Date.now()) {
  let row = null;
  try {
    row = getDb().prepare('SELECT updated_at FROM loop_checkpoints WHERE loop_name = ?').get(JUDGE_CHECKPOINT) || null;
  } catch {
    // REPORT: a bare fixture brain has no loop_checkpoints — read as "no checkpoint", i.e. stale
    row = null;
  }
  const updatedAt = row && row.updated_at != null ? String(row.updated_at) : null;
  const ts = updatedAt ? parseUtcTextMs(updatedAt) : NaN;
  const stale = !Number.isFinite(ts) || (now - ts) > STALE_JUDGE_MS;
  return { updated_at: updatedAt, stale };
}

/** One telemetry `agent-memory-attempt` row -> `{status, plan_outcome, reason}`; a malformed row is `unparsable`. */
function attemptRowToRecord(row) {
  let parsed;
  try {
    parsed = JSON.parse(String(row && row.details_json == null ? '' : row.details_json));
  } catch {
    return { status: 'unparsable', plan_outcome: null, reason: null }; // REPORT: one malformed row is one unparsable count, never a throw
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { status: 'unparsable', plan_outcome: null, reason: null };
  const observation = parsed.observation && typeof parsed.observation === 'object' ? parsed.observation : null;
  return {
    status: typeof parsed.status === 'string' && parsed.status ? parsed.status : 'unknown',
    plan_outcome: observation && typeof observation.plan_outcome === 'string' && observation.plan_outcome
      ? observation.plan_outcome : null,
    // The result reason (`planner_declined`, `verifier_withheld`, `machine_turn`, a transport code…)
    // is what tells a withheld turn from a machine turn, so the gate-health signals need it too.
    reason: typeof parsed.reason === 'string' && parsed.reason ? parsed.reason : null,
  };
}

/** Read the automatic-attempt rows from CTM's telemetry DB, read-only, with `created_at >= sinceMs`. */
function readTelemetryAttempts(dbPath, sinceMs) {
  const Database = require('better-sqlite3');
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    return db.prepare("SELECT details_json FROM session_diagnostics WHERE event = 'agent-memory-attempt' AND created_at >= ?")
      .all(sqliteTextFromMs(sinceMs)).map(attemptRowToRecord);
  } finally {
    db.close();
  }
}

/** Apply the `--since` window to the ledger rows and the same-family verdicts; identity when null. */
function windowFilter({ ledgerRows, sameFamily, sinceMs }) {
  if (sinceMs == null) return { ledgerRows, sameFamily };
  const rows = ledgerRows.filter((row) => Number(row.at_ms) >= sinceMs);
  const byKey = new Map([...sameFamily.byKey].filter(([, v]) => Number(v.injected_at_ms) >= sinceMs));
  // The credit subset rides along, windowed the same way, so COVERAGE's credit line reads the
  // same windowed receipts every other line does.
  const inContextByKey = new Map(
    [...(sameFamily.inContextByKey || new Map())].filter(([, v]) => Number(v.injected_at_ms) >= sinceMs),
  );
  // The need-first label map rides along with `neededByReceipt`, so COVERAGE's need-first
  // line reads the same WINDOWED receipts every other line does; the label-row rubric map rides along too,
  // so the rubric scope survives the window.
  return {
    ledgerRows: rows,
    sameFamily: {
      byKey,
      neededByReceipt: sameFamily.neededByReceipt,
      neededFirstByReceipt: sameFamily.neededFirstByReceipt || new Map(),
      labelRubricByReceipt: sameFamily.labelRubricByReceipt || new Map(),
      inContextByKey,
    },
  };
}

/**
 * The judged SHADOW verdicts on turns that injected nothing (a declined plan or a verifier-
 * withheld turn). These are exactly the notes the gate threw away; the judge then says whether the turn
 * needed them (the "nothing withheld goes unjudged" rule). Pure over its inputs.
 *
 * A receipt is a declined/withheld turn when its `arm='shadow'` ledger row carries a `declined`/`fallback_*`
 * plan_outcome, OR its key is a shadow-only `sh-…` receipt (the ledger writer writes those for turns that injected
 * nothing). The `needed` label lives on the receipt-level (note_id = '') verdict row, so it is read from
 * `neededByReceipt`; the note's relevance comes from its own verdict.
 */
function shadowMissVerdicts({ ledgerRows, sameFamily }) {
  const rows = Array.isArray(ledgerRows) ? ledgerRows : [];
  const byKey = sameFamily && sameFamily.byKey ? sameFamily.byKey : new Map();
  const neededByReceipt = sameFamily && sameFamily.neededByReceipt ? sameFamily.neededByReceipt : new Map();
  const withheldReceipts = new Set();
  for (const row of rows) {
    if (!row || row.arm !== 'shadow') continue;
    const plan = row.plan_outcome == null ? '' : String(row.plan_outcome);
    if (plan === 'declined' || plan.startsWith('fallback_') || String(row.receipt_id).startsWith('sh-')) {
      withheldReceipts.add(String(row.receipt_id));
    }
  }
  const out = [];
  for (const [key, label] of byKey.entries()) {
    if (!label || String(label.arm) !== 'shadow') continue;
    // A credit row on a shadow sibling is not a withheld verdict — GATE HEALTH
    // counts the notes the gate threw away, never the notes the agent already held in context.
    if (!isLedgerVerdict(label)) continue;
    const sep = key.indexOf('\u0000');
    const receiptId = sep < 0 ? key : key.slice(0, sep);
    if (!withheldReceipts.has(receiptId)) continue;
    const needed = neededByReceipt.get(receiptId);
    out.push({ needed: needed == null ? null : String(needed), relevance: label.relevance });
  }
  return out;
}

/**
 * The whole report object: ledger/verdict counts, per-judge per-outcome precision, the verdict,
 * (when available) cross-family agreement, and the post-gate population. Pure over its inputs —
 * no I/O.
 *
 * @param {{ledgerRows:object[], sameFamily:object, cross:object|null, attempts:object[]|null,
 *   windowDays:number, now:number, sinceMs:number|null, judgeFreshness:object|null}} input
 */
function analyze({
  ledgerRows, sameFamily, cross, attempts = null,
  windowDays = DEFAULT_WINDOW_DAYS, now = Date.now(), sinceMs = null, judgeFreshness = null,
  rubricCurrent = true, rubric, blindCheck = null,
}) {
  // The population rubric is `rubric` when given (a number, or null for
  // --all-rubrics), else the legacy boolean (`rubricCurrent = false` == --all-rubrics, the default ==
  // RUBRIC_VERSION). `normalizeRubric` maps both forms to a number-or-null, so an unparseable value
  // degrades to "any rubric" rather than silently emptying the report. The whole target-population block
  // reads this one selector.
  const popRubric = normalizeRubric(rubric !== undefined ? rubric : (rubricCurrent ? RUBRIC_VERSION : null));
  // With --since the whole report is the window from `sinceMs`; without it, everything.
  const windowed = windowFilter({ ledgerRows, sameFamily, sinceMs });
  const rows = windowed.ledgerRows;
  const family = windowed.sameFamily;

  const rowsByReceipt = new Map();
  for (const row of rows) rowsByReceipt.set(String(row.receipt_id), row);

  // The per-client turn-join refusal count over the windowed ledger rows (see `turnJoinRefusal`).
  const unjoinableByClient = countUnjoinableByClient(rows);

  // The per-outcome buckets over the LEDGER (denominators + latency/fallback stats). `shadow` is
  // its own bucket, so `lexical` now counts ONLY inject-arm turns the plan served lexically.
  const buckets = { planned: 0, shadow: 0, lexical: 0, declined: 0, other: 0 };
  let nonGated = 0;
  let fallback = 0;
  const elapsed = [];
  for (const row of rows) {
    buckets[outcomeBucket(row)] += 1;
    if (row.plan_outcome && row.plan_outcome !== GATED_OUTCOME) {
      nonGated += 1;
      if (String(row.plan_outcome).startsWith('fallback_')) fallback += 1;
    }
    if (Number.isFinite(row.elapsed_ms) && row.elapsed_ms >= 0) elapsed.push(row.elapsed_ms);
  }
  elapsed.sort((a, b) => a - b);

  /** One judge's precision table, keyed by bucket, from a `receipt\u0000note -> label` map. */
  function precisionByBucket(labels) {
    // `shadow` is its own bucket (withheld notes the agent never saw); the four inject-arm buckets
    // are named by INJECT_PLAN_BUCKETS and `other` stays the catch-all for an unjoinable verdict.
    const table = { planned: emptyDist(), shadow: emptyDist(), lexical: emptyDist(), declined: emptyDist(), other: emptyDist() };
    for (const [key, label] of labels.entries()) {
      // A credit row enters NO bucket — not even as an unjudged pair.
      if (!isLedgerVerdict(label)) continue;
      const receiptId = key.slice(0, key.indexOf('\u0000'));
      const row = rowsByReceipt.get(receiptId);
      if (!row) { table.other.pairs += 1; table.other.unjudged += 1; continue; }
      const bucket = outcomeBucket(row);
      const d = table[bucket];
      d.pairs += 1;
      if (label && PRECISION_LABELS.includes(label.relevance)) {
        d.judged += 1;
        d[label.relevance] += 1;
      } else {
        d.unjudged += 1;
      }
    }
    const out = {};
    for (const key of Object.keys(table)) out[key] = finishDist(table[key]);
    return out;
  }

  const sameFamilyTable = precisionByBucket(family.byKey);
  let crossTable = null;
  let agreement = null;
  // `cross.skipped` non-null means the cross judge did not run (no row / unset / no turn source): the
  // report says so, and the cross-family gate can never clear.
  const crossRan = Boolean(cross && cross.labels && !cross.skipped);
  if (crossRan) {
    crossTable = precisionByBucket(cross.labels);
    // Pairs BOTH judges labelled — exact relevance agreement, and how often the cross judge was
    // the stricter one (observed bias: the same-family judge is lenient).
    let shared = 0;
    let exact = 0;
    let crossStricter = 0;
    for (const [key, label] of cross.labels.entries()) {
      const other = family.byKey.get(key);
      if (!other || !label || !PRECISION_LABELS.includes(label.relevance) || !PRECISION_LABELS.includes(other.relevance)) continue;
      // A credit row is not a shared ledger pair, so it never enters agreement.
      if (!isLedgerVerdict(label) || !isLedgerVerdict(other)) continue;
      shared += 1;
      if (label.relevance === other.relevance) exact += 1;
      else if (RELEVANCE_RANK[label.relevance] < RELEVANCE_RANK[other.relevance]) crossStricter += 1;
    }
    agreement = { shared_pairs: shared, exact, exact_share: pct(exact, shared), cross_stricter: crossStricter };
  }

  // The cross-family sample that clears gate 1 is the judged PLANNED pairs — the lexical bucket
  // is informational, so it is no longer part of the floor's traffic count.
  const crossPairs = crossTable ? crossTable.planned.judged : 0;
  const crossSkipped = cross ? cross.skipped : 'cross_judge_not_run';
  // The cross pass ran, so carry WHY any of its rows went unlabelled — counts and reason
  // codes only (from `runCrossPass`'s `skipped_detail`); null while the pass did not run at all.
  const crossSkippedDetail = crossRan && cross.skipped_detail ? cross.skipped_detail : null;

  const fallbackShare = nonGated ? fallback / nonGated : null;
  const recallP95 = elapsed.length ? elapsed[Math.min(elapsed.length - 1, Math.ceil(0.95 * elapsed.length) - 1)] : null;

  const gonogo = evaluateGonogo({
    crossPairs, crossSkipped,
    planned: crossTable ? crossTable.planned : sameFamilyTable.planned,
    recallP95, recallSamples: elapsed.length, fallbackShare, nonGated,
  });

  // The target-population block. PRIMARY / WITHHELD / COVERAGE read the
  // windowed verdicts; CROSS restricts the cross labels to the PRIMARY key set; SECONDARY is the OLD
  // population (any rubric, any arm) reproduced unchanged.
  //
  // SECONDARY is now computed DIRECTLY (it was `post_gate.overall`), because the post-gate
  // `overall` is an INJECT-arm aggregate that excludes the withheld `shadow` bucket. SECONDARY is
  // deliberately still the mixed, all-arm earlier headline — the labelled comparison line — so it is
  // exactly `primaryPopulation(rubric = null)`, the same population `--all-rubrics` restores
  // and the two can no longer drift.
  const postGateReport = postGate({ ledgerRows, sameFamily: family, attempts, sinceMs });
  const primaryKeys = primaryPopulationKeys(family.byKey, popRubric);
  // The printed `N note verdicts` counts are a MEASURE too, so the credit rows are
  // left out of them (one shared predicate, so no call site re-derives the exclusion).
  const sameFamilyRows = [...family.byKey.values()].filter(isLedgerVerdict).length;
  const crossFamilyRows = crossRan ? [...cross.labels.values()].filter(isLedgerVerdict).length : 0;

  const primary = primaryPopulation({ byKey: family.byKey, rubric: popRubric });
  const oldOverall = primaryPopulation({ byKey: family.byKey, rubric: null });
  // The STAGES / DELIVERY / G figures over the SAME windowed rows.
  const stages = stageSummary(rows);
  const deliveryTurns = deliveryTurnRows({ ledgerRows: rows });
  const delivery = deliveryByDay(deliveryTurns);
  const gate = gateRetention({ ledgerRows: rows, byKey: family.byKey, rubric: popRubric });
  // The gate health over the SAME window. `null` without --telemetry — the
  // check has no attempt telemetry to read, and formatText says so instead of alarming on nothing.
  // `labelRows` is the window's receipt-level (`note_id = ''`) label rows the collapse check reads.
  const gateHealth = attempts == null
    ? null
    : assessGateHealth({
      attempts, now, deliveryTurns,
      labelRows: [...((family && family.neededByReceipt) || new Map())].map(([id, needed]) => ({ needed, needed_first: ((family && family.neededFirstByReceipt) || new Map()).get(id) ?? null })),
      shadowVerdicts: shadowMissVerdicts({ ledgerRows: rows, sameFamily: family }),
      // The delivery-ordered per-row evidence for the two LIVE regression signals. The
      // report windows these exactly like every other line (rows/family are the `--since` window).
      primaryNotes: primaryNoteRows({ byKey: family.byKey, rowsByReceipt, rubric: popRubric }),
      coverageTurns: coverageTurnRows({ ledgerRows: rows, byKey: family.byKey, ...family, label: 'needed', rubric: popRubric }),
    });
  return {
    window_days: windowDays,
    since_ms: sinceMs,
    now,
    judge_freshness: judgeFreshness,
    ledger: { rows: rows.length, buckets, non_gated: nonGated, fallback_rows: fallback },
    judges: {
      'same-family': { rows: sameFamilyRows, by_outcome: sameFamilyTable, by_judge_method: precisionByJudgeMethod(family, precisionByBucket) },
      'cross-family': crossTable
        ? { rows: crossFamilyRows, model: cross.model || null, by_outcome: crossTable, skipped_detail: crossSkippedDetail }
        : { skipped: crossSkipped, model: null, by_outcome: null, skipped_detail: null },
    },
    agreement,
    latency_ms: { p95: recallP95, samples: elapsed.length },
    fallback_share: fallbackShare,
    // Every value a count, a rate or a closed code — never note or prompt text.
    stages,
    delivery,
    gate_retention: gate,
    primary,
    // The clients whose turns this report cannot join, counted over the SAME windowed rows the rest
    // of the report counts. Non-empty whenever the ledger carries a non-Claude client, whether or not the
    // cross judge itself ran — the refusal is never silent.
    cross: crossRan
      ? { skipped: null, model: cross.model || null, ...crossPrimaryStats({ primaryKeys, byKey: family.byKey, crossLabels: cross.labels }), unjoinable_by_client: unjoinableByClient, skipped_detail: crossSkippedDetail }
      : { skipped: crossSkipped, model: cross ? cross.model || null : null, judged: 0, useful: 0, useful_rate: 0, relevant: 0, strict_rate: 0, ci95: null, strict_ci95: null, shared_pairs: 0, exact: 0, agreement_share: 0, cross_stricter: 0, unjoinable_by_client: unjoinableByClient, skipped_detail: null },
    // Is over the WINDOWED receipts: use `rows` (already narrowed by windowFilter above), not the
    // raw parameter, so a direct `analyze({ledgerRows,...})` caller counts the same population the rest
    // of the report does. `coverage` is the pooled-card label — unchanged numbers; adds
    // `coverage_need_first` (the note-free need card) beside it. Both carry `validated` (the
    // coverage-label flag, false today), so a reader can see the label is unvalidated without parsing text.
    coverage: {
      ...coveragePopulation({ ledgerRows: rows, byKey: family.byKey, ...family, label: 'needed', rubric: popRubric }),
      validated: COVERAGE_LABEL_VALIDATED,
    },
    // The SAME population WITH the in-context credit (a useful credit note covers the
    // turn too). The `coverage` numbers above are unchanged — this is the additive construct the report
    // prints beside them; the JSON stays additive.
    coverage_credit: coveragePopulation({ ledgerRows: rows, byKey: family.byKey, ...family, label: 'needed', rubric: popRubric, credit: true }),
    // Coverage under the note-free need-first label. A zero-note turn (its
    // pooled `needed` is NULL) still counts here, because its need card did answer.
    coverage_need_first: {
      ...coveragePopulation({ ledgerRows: rows, byKey: family.byKey, ...family, label: 'needed_first', rubric: popRubric }),
      validated: COVERAGE_LABEL_VALIDATED,
    },
    coverage_need_first_credit: coveragePopulation({ ledgerRows: rows, byKey: family.byKey, ...family, label: 'needed_first', rubric: popRubric, credit: true }),
    // ("Integrity line"): every receipt of a turn carries the same pooled `needed`
    // label. Count the turns whose receipts disagree; `n/a` (null) when the selected rubric is >= 3 but
    // no turn carries a checkable label at all — there is nothing to validate yet.
    integrity: integrityBlock({
      rubric: popRubric,
      // The rubric scope keeps a turn straddling the judge's rubric change out of the count:
      // its old-rubric label is not a conflict for the selected rubric's turn rule.
      counts: conflictingTurns({ ledgerRows: rows, ...family, label: 'needed', rubric: popRubric }),
    }),
    withheld: withheldPopulation({ byKey: family.byKey, rubric: popRubric }),
    corrected: blindCheck ? computeCorrected(blindCheck, primary) : { computed: false, reason: 'no_input' },
    secondary: {
      judged: oldOverall.judged,
      useful: oldOverall.useful,
      useful_rate: oldOverall.useful_rate,
      ci95: oldOverall.ci95,
    },
    post_gate: postGateReport,
    gonogo,
    // `null` = not read (no --telemetry); `{ok, signals}` = the gate verdict block.
    gate_health: gateHealth,
  };
}

/**
 * The three gates, as a pure function of the numbers. The verdict is INSUFFICIENT (never PASS) until
 * a cross-family sample of at least MIN_CROSS_PAIRS judged PLANNED pairs exists — "no traffic is not
 * PASS" (the packages/agent/lib/memory-review.js:16 rule). Gate 1 is an ABSOLUTE bar: with the holdout
 * retired there is no comparison arm to take a ratio against.
 */
function evaluateGonogo({ crossPairs, crossSkipped, planned, recallP95, recallSamples, fallbackShare, nonGated }) {
  const gates = [];
  const enoughCross = crossPairs >= MIN_CROSS_PAIRS;
  const plannedPrecision = planned ? planned.precision_relevant : 0;
  gates.push({
    name: `planned precision >= ${PLANNED_MIN_PRECISION}% on >= ${MIN_CROSS_PAIRS} cross-family pairs`,
    status: !enoughCross ? 'INSUFFICIENT' : (plannedPrecision >= PLANNED_MIN_PRECISION ? 'PASS' : 'FAIL'),
    detail: crossSkipped
      ? `cross judge skipped (${crossSkipped})`
      : `cross pairs=${crossPairs} planned=${plannedPrecision}% (floor ${PLANNED_MIN_PRECISION}%)`,
  });
  gates.push({
    name: `owner-turn recall p95 <= ${RECALL_P95_MS} ms`,
    status: recallP95 === null ? 'INSUFFICIENT' : (recallP95 <= RECALL_P95_MS ? 'PASS' : 'FAIL'),
    detail: recallP95 === null ? 'no settled injections in the window' : `p95=${recallP95} ms over ${recallSamples} rows`,
  });
  gates.push({
    name: `fallback_* <= ${Math.round(FALLBACK_MAX_SHARE * 100)}% of non-gated turns`,
    status: fallbackShare === null ? 'INSUFFICIENT' : (fallbackShare <= FALLBACK_MAX_SHARE ? 'PASS' : 'FAIL'),
    detail: fallbackShare === null ? 'no non-gated turns in the window' : `${Math.round(fallbackShare * 1000) / 10}% of ${nonGated} non-gated turns`,
  });
  const status = gates.some((g) => g.status === 'FAIL') ? 'FAIL'
    : gates.some((g) => g.status === 'INSUFFICIENT') ? 'INSUFFICIENT' : 'PASS';
  return { status, gates };
}

// ── the cross-family pass ────────────────────────────────────────────────────────────────────────

// `emptySkips()`'s bounded SAMPLE arrays carry reply text (its own contract: "local-brain
// checkpoint detail only, never logged elsewhere"), so the go/no-go REPORT — printed to stdout and
// captured as evidence — carries the counters and reason CODES but never the samples.
const CROSS_SKIP_SAMPLES = new Set(['parse_samples', 'turn_samples']);

/** The skips object (an `emptySkips()` shape) with the reply-text sample arrays removed. */
function crossSkipCounts(skipped) {
  return Object.fromEntries(Object.entries(skipped).filter(([key]) => !CROSS_SKIP_SAMPLES.has(key)));
}

/**
 * Classify ONE cross-pass failure into a report reason, preferring the PINNED route's real cause.
 * `llm/model-roles.js#completeForRole` attaches `rowError` (the pinned `model_defaults` row's own
 * failure) and `rowFailedFrom` to the thrown error when the pinned row failed AND the fallback also
 * threw — the pinned row's error is the REAL cause.
 *
 * Kept consistent with `memory/memory-judge.js#buildVerdict`, which counts the seam throw under the
 * collapsed class `provider_error` while the SAMPLE it keeps leads with the pinned row's message. So
 * `reason` here is that same class (existing `parse_reasons` keys are unmoved) and the pinned row's own
 * cause rides beside it: `class` is a short class token (the `rowError.code`, else the message's first
 * token) and `rowFailedFrom` is its route id. Without `rowError`, `class` is null and the reason is the
 * error message's first token (the original rule, unchanged). Generic: no model/route is special-cased.
 *
 * @returns {{reason: string, class: string|null, rowFailedFrom: string|null}}
 */
function crossFailureReason(error) {
  const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
  if (isObj(error) && isObj(error.rowError)) {
    const raw = error.rowError.code !== undefined && error.rowError.code !== null && error.rowError.code !== ''
      ? String(error.rowError.code)
      : (typeof error.rowError.message === 'string' ? error.rowError.message : '');
    const rowClass = raw ? raw.split(/\s+/)[0] : 'unknown';
    const rowFailedFrom = error.rowFailedFrom === undefined || error.rowFailedFrom === null
      ? null : String(error.rowFailedFrom);
    return { reason: 'provider_error', class: rowClass, rowFailedFrom };
  }
  const text = isObj(error) && typeof error.message === 'string' && error.message
    ? error.message
    : (isObj(error) && error.code !== undefined && error.code !== null ? String(error.code) : null);
  const reason = text ? String(text).split(/\s+/)[0] : 'cross_pass_error';
  return { reason, class: null, rowFailedFrom: null };
}

/**
 * Re-judge the SAME pairs the same-family judge labelled, with the cross-family model, IN MEMORY (no
 * write). Returns `{ model, skipped, labels, judged, attempted, skipped_detail }` — `labels` is empty
 * and `skipped` is set while the cross task's row is unset, in which case NO provider request is made
 * (guard).
 *
 * `skipped` is seeded from the judge's OWN `emptySkips()` — the same object shape
 * `recordParseFailure`/`recordTurnFailure` write into — so a provider/parse/turn failure records ONCE
 * under its real reason instead of throwing `TypeError: Cannot read properties of undefined (reading
 * 'provider_error')` and being double-counted as an extra `parse_error`. `skipped_detail` carries those
 * counters and reason codes (samples stripped) plus `attempted`/`not_labelled`, so the report can say
 * WHY the cross sample fell short.
 *
 * @param {{brain:object, rows:object[], ctmClient:object, complete:Function, now:number, limit:number}} args
 */
async function runCrossPass({ brain, rows, ctmClient, complete, now = Date.now(), limit = 200 }) {
  const resolved = judge.resolveCrossJudgeModel(brain);
  if (!resolved.model) return { model: null, skipped: resolved.skipped || 'model_unset', labels: new Map(), judged: 0 };
  const askModel = judge.crossAskModel(complete);
  const judgedAt = new Date(now).toISOString();
  const skipped = judge.emptySkips();
  const labels = new Map();
  const attempted = rows.slice(0, limit);
  let judged = 0;
  for (const row of attempted) {
    let verdict = null;
    try {
      verdict = await judge.buildVerdict({ row, brain, ctmClient, askModel, judgeModel: resolved.model, judgedAt, skipped });
    } catch (error) {
      // REPORT: a throw that escaped `buildVerdict`'s own recorders is still one unparsed sample — count
      // it once beside the real total and name its class, keeping the report's partial evidence. When
      // the error carries the pinned row's own failure (`rowError`/`rowFailedFrom`, attached by
      // llm/model-roles.js#completeForRole), classify from THAT — the pinned route is the real cause,
      // not the fallback that replaced it — and count the pinned ROUTE beside the reason class.
      skipped.parse_error += 1;
      const { reason, rowFailedFrom } = crossFailureReason(error);
      skipped.parse_reasons[reason] = (skipped.parse_reasons[reason] || 0) + 1;
      if (rowFailedFrom) {
        if (!skipped.row_failed_from) skipped.row_failed_from = {};
        skipped.row_failed_from[rowFailedFrom] = (skipped.row_failed_from[rowFailedFrom] || 0) + 1;
      }
      continue;
    }
    if (!verdict) continue;
    for (const v of verdict) {
      if (!v.note_id) continue;
      labels.set(`${v.receipt_id}\u0000${v.note_id}`, { relevance: v.relevance, usage: v.usage });
    }
    judged += 1;
  }
  return {
    model: resolved.model,
    skipped: null,
    labels,
    judged,
    attempted: attempted.length,
    skipped_detail: { ...crossSkipCounts(skipped), attempted: attempted.length, not_labelled: attempted.length - judged },
  };
}

// ── rendering ────────────────────────────────────────────────────────────────────────────────────

function fmtDist(label, d) {
  return `    ${label.padEnd(18)} pairs=${String(d.pairs).padStart(5)} judged=${String(d.judged).padStart(5)} `
    + `relevant=${String(d.precision_relevant).padStart(5)}% rel+partial=${String(d.precision_relevant_or_partial).padStart(5)}% `
    + `noise=${String(d.noise_share).padStart(5)}%`;
}

/** One distribution row: judged / useful / relevant, the useful rate and its Wilson 95% interval. */
function fmtPostDist(label, d) {
  const ci = d.ci95 ? `[${d.ci95[0]}, ${d.ci95[1]}]` : 'null';
  return `    ${String(label).padEnd(10)} judged=${String(d.judged).padStart(5)} useful=${String(d.useful).padStart(5)} `
    + `relevant=${String(d.relevant).padStart(5)} useful_rate=${String(d.useful_rate).padStart(5)}% ci95=${ci}`;
}

/** The attempts line: `not read` without --telemetry, else the total, the declined share and the counts. */
function fmtAttempts(attempts) {
  if (!attempts) return '  attempts: not read (pass --telemetry <path>)';
  const parts = [];
  for (const status of Object.keys(attempts.by_status).sort()) {
    for (const plan of Object.keys(attempts.by_status[status]).sort()) {
      parts.push(`${status}/${plan}=${attempts.by_status[status][plan]}`);
    }
  }
  const share = attempts.declined_share == null ? 'null' : `${Math.round(attempts.declined_share * 1000) / 10}%`;
  return `  attempts: total=${attempts.total} declined_share=${share} ${parts.join(' ')}`.trimEnd();
}

/** `[lo, hi]`, or `null` when nothing was judged — the one CI formatter the lines use. */
function fmtCi(ci) {
  return Array.isArray(ci) ? `[${ci[0]}, ${ci[1]}]` : 'null';
}

// Keys of `runCrossPass`'s `skipped_detail` that are not plain counters — the reason maps, the
// bounded SAMPLE arrays (they carry reply text, so they are never rendered), and the two meta fields.
const CROSS_SKIP_NON_COUNTERS = new Set([
  'parse_reasons', 'parse_samples', 'turn_reasons', 'turn_samples', 'row_failed_from',
  'attempted', 'not_labelled',
]);

/**
 * The CROSS shortfall line — how many of the attempted cross rows went unlabelled, the
 * per-reason COUNTS (`parse_error 3, turn_unavailable 1, ...`) and the reason CODES (`provider_error 3,
 * ...`). Counts and codes only: the sample arrays are deliberately never rendered.
 */
function fmtCrossSkips(detail) {
  const d = detail || {};
  const counts = [];
  for (const key of Object.keys(d).sort()) {
    if (CROSS_SKIP_NON_COUNTERS.has(key)) continue;
    if (Number.isFinite(d[key]) && d[key] > 0) counts.push(`${key} ${d[key]}`);
  }
  const reasons = {};
  for (const map of [d.parse_reasons, d.turn_reasons]) {
    if (!map || typeof map !== 'object') continue;
    for (const [reason, n] of Object.entries(map)) reasons[reason] = (reasons[reason] || 0) + n;
  }
  const reasonText = Object.keys(reasons).sort().map((reason) => `${reason} ${reasons[reason]}`).join(', ');
  return `  CROSS    not labelled: ${d.not_labelled} of ${d.attempted} rows `
    + `(${counts.join(', ')}; reasons: ${reasonText || 'none'})`;
}

/** The target-population block, emitted ABOVE the legacy lines. */
function fmtTargetPopulation(report) {
  const lines = [];
  const since = report.since_ms == null
    ? `last ${report.window_days} days`
    : new Date(report.since_ms).toISOString();
  lines.push('Target population');
  const primary = report.primary || {};
  const rubric = primary.rubric_version == null ? 'any rubric' : `rubric v${primary.rubric_version}`;
  const arm = primary.arm == null ? 'any arm' : `arm=${primary.arm}`;
  // PRIMARY leads with the relevant-only TARGET; the old relevant +
  // partial "useful" is the line right below, marked "not the target" (values read from `primary`).
  lines.push(`  PRIMARY  ${rubric} | ${arm} | since ${since}  TARGET relevant-only ${primary.relevant}/${primary.judged} `
    + `= ${primary.strict_rate}% ${fmtCi(primary.strict_ci95)}  (claim needs n >= ${CLAIM_N})`);
  lines.push(`  PRIMARY  relevant + partial (not the target) ${primary.useful}/${primary.judged} `
    + `= ${primary.useful_rate}% ${fmtCi(primary.ci95)}`);
  const cross = report.cross || {};
  if (cross.skipped) {
    lines.push(`  CROSS    same rows, cross judge — SKIPPED (${cross.skipped})`);
  } else {
    // CROSS also leads with relevant-only (the cross judge's target), then not-the-target.
    lines.push(`  CROSS    same rows, cross judge (${cross.model || 'unset'})  TARGET relevant-only ${cross.relevant}/${cross.judged} `
      + `= ${cross.strict_rate}% ${fmtCi(cross.strict_ci95)} | relevant + partial (not the target) ${cross.useful}/${cross.judged} `
      + `= ${cross.useful_rate}% ${fmtCi(cross.ci95)} | agreement with primary ${cross.agreement_share}% `
      + `(${cross.exact}/${cross.shared_pairs})`);
  }
  // "cross reported on every run" — a cross shortfall SAYS WHY, in counts and reason codes
  // only, directly under the CROSS row. Printed only when the pass ran and left rows unlabelled.
  if (cross.skipped_detail && cross.skipped_detail.not_labelled > 0) lines.push(fmtCrossSkips(cross.skipped_detail));
  // The refusal is explicit and per client — a non-Claude turn no reader can join is COUNTED here,
  // never silently dropped (see `turnJoinRefusal`).
  const crossRefusals = cross.unjoinable_by_client || {};
  const refusedClients = Object.keys(crossRefusals).sort();
  if (refusedClients.length) {
    lines.push(`  CROSS    unjoinable by client: ${refusedClients.map((client) => `${client} ${crossRefusals[client]}`).join(', ')}`);
  }
  const coverage = report.coverage || {};
  const coverageNeedFirst = report.coverage_need_first || {};
  // The credit-inclusive twins, printed as an appended `+in-context` segment so the
  // earlier text stays byte-identical.
  const coverageCredit = report.coverage_credit || {};
  const coverageNeedFirstCredit = report.coverage_need_first_credit || {};
  const integrity = report.integrity || {};
  // The coverage LABEL is unvalidated (kappa 0.26 < 0.6), so BOTH COVERAGE lines say
  // so — the tag is driven by `validated` (the constant), so it drops away only once the label clears the
  // bar. `validated` is identical on both coverage objects (both read the same constant).
  const unvalidatedTag = coverage.validated ? '' : ' (unvalidated)';
  // The note-free card's coverage FIRST, marked `unvalidated` (its retest guard
  // has not landed). The pooled-card line below keeps today's EXACT numbers and segments — only the word
  // after `COVERAGE` changed, from `needed=yes turns` to `pooled-card needed=yes turns`.
  lines.push(`  COVERAGE need-first${unvalidatedTag}  covered ${coverageNeedFirst.covered}/${coverageNeedFirst.turns} `
    + `= ${coverageNeedFirst.covered_rate}% ${fmtCi(coverageNeedFirst.ci95)}`
    // The strict relevant-only twin, appended after the unchanged coverage numbers.
    + ` | strict ${coverageNeedFirst.covered_strict}/${coverageNeedFirst.turns} (${coverageNeedFirst.strict_rate}%) ${fmtCi(coverageNeedFirst.strict_ci95)}`
    // The same coverage WITH the in-context credit, appended last (earlier text unchanged); appends the degenerate-label alarm suffix, empty unless the label is one class.
    + ` | +in-context ${coverageNeedFirstCredit.covered}/${coverageNeedFirstCredit.turns} (${coverageNeedFirstCredit.covered_rate}%) ${fmtCi(coverageNeedFirstCredit.ci95)}${degenerateSuffix(coverageNeedFirst.label_counts)}`);
  // The pooled line also carries `(unvalidated)` now (its label is the one the blind check found
  // worst — kappa 0.07); the numbers and segments after it are unchanged.
  lines.push(`  COVERAGE pooled-card needed=yes turns${unvalidatedTag} (inject | shadow)  covered ${coverage.covered}/${coverage.turns} `
    + `= ${coverage.covered_rate}% ${fmtCi(coverage.ci95)}`
    + ` | strict ${coverage.covered_strict}/${coverage.turns} (${coverage.strict_rate}%) ${fmtCi(coverage.strict_ci95)}`
    + ` | +in-context ${coverageCredit.covered}/${coverageCredit.turns} (${coverageCredit.covered_rate}%) ${fmtCi(coverageCredit.ci95)}`);
  for (const line of fmtGateRetentionLines(report.gate_retention)) lines.push(line); // The G line
  // The invariant over the pooled label — a non-zero count at rubric >= 3 is red. `n/a`
  // (null) means the selected rubric has no checkable rows yet, so nothing is asserted.
  lines.push(`  INTEGRITY turns with conflicting needed labels: ${integrity.conflicting == null ? 'n/a' : integrity.conflicting}`);
  const withheld = report.withheld || {};
  lines.push(`  WITHHELD shadow notes judged useful (verifier misses)  ${withheld.useful}/${withheld.judged} = ${withheld.useful_rate}%`);
  const corrected = report.corrected || {};
  lines.push(corrected.computed
    ? `  CORRECTED p x precision + (1 - p) x miss = ${corrected.value}%  `
      + `(p=${Math.round(corrected.p * 1000) / 1000} precision=${corrected.useful_precision}% miss=${corrected.miss_rate}%)`
    : '  CORRECTED not computed (pass --blind-check <file>)');
  const secondary = report.secondary || {};
  lines.push(`  SECONDARY old overall (any rubric, any arm)  useful ${secondary.useful}/${secondary.judged} `
    + `= ${secondary.useful_rate}% ${fmtCi(secondary.ci95)}`);
  lines.push('');
  return lines;
}

function formatText(report) {
  const lines = [];
  const freshness = report.judge_freshness || null;
  // A stale (or missing) memory-judge checkpoint is the report's FIRST line — a fresh judge
  // verdict is the whole basis of these numbers.
  if (freshness && freshness.stale) lines.push(`STALE: memory-judge checkpoint ${freshness.updated_at || 'missing'}`);
  lines.push('Memory retrieval planner — go/no-go evidence');
  lines.push(report.since_ms == null
    ? `window: last ${report.window_days} days`
    : `window: since ${new Date(report.since_ms).toISOString()}`);
  if (freshness) {
    lines.push(`judge freshness: ${freshness.updated_at || 'missing'}${freshness.stale ? ' (STALE)' : ' (fresh)'}`);
  }
  lines.push(`ledger rows: ${report.ledger.rows} (planned ${report.ledger.buckets.planned}, `
    + `lexical ${report.ledger.buckets.lexical}, declined ${report.ledger.buckets.declined}, other ${report.ledger.buckets.other}, `
    + `shadow ${report.ledger.buckets.shadow})`);
  lines.push('');
  // The target-population block sits ABOVE the legacy lines.
  for (const line of fmtTargetPopulation(report)) lines.push(line);
  lines.push('Precision by judge and outcome');
  const same = report.judges['same-family'];
  lines.push(`  same-family (judge='model', ${same.rows} note verdicts)`);
  lines.push(fmtDist('planned (inject)', same.by_outcome.planned));
  lines.push(fmtDist('lexical (fallback, inject)', same.by_outcome.lexical));
  lines.push(fmtDist('declined (inject)', same.by_outcome.declined));
  // The withheld bucket is its OWN line — never folded into `lexical` — so a reader can see the
  // notes the agent never saw without them touching any inject-arm rate above.
  lines.push(fmtDist('shadow (withheld)', same.by_outcome.shadow));
  const cross = report.judges['cross-family'];
  if (cross.by_outcome) {
    lines.push(`  cross-family (memory-judge-cross, model=${cross.model}, ${cross.rows} note verdicts)`);
    lines.push(fmtDist('planned (inject)', cross.by_outcome.planned));
    lines.push(fmtDist('lexical (fallback, inject)', cross.by_outcome.lexical));
    lines.push(fmtDist('declined (inject)', cross.by_outcome.declined));
    lines.push(fmtDist('shadow (withheld)', cross.by_outcome.shadow));
  } else {
    // The skip reason is printed as-is; only `model_unset` is an owner model choice (a resolved row whose
    // calls all failed reports its own reason, e.g. a provider error), so the hint is conditional.
    lines.push(`  cross-family (memory-judge-cross) — SKIPPED (${cross.skipped})${cross.skipped === "model_unset" ? "; no memory-judge-cross model_defaults row is set" : ""}`);
  }
  lines.push('');
  lines.push('Cross-family agreement');
  if (report.agreement) {
    lines.push(`  both judges labelled ${report.agreement.shared_pairs} pair(s); exact agreement ${report.agreement.exact_share}% `
      + `(${report.agreement.exact}/${report.agreement.shared_pairs}); cross judge stricter on ${report.agreement.cross_stricter}`);
  } else {
    lines.push('  unavailable (cross judge skipped, or no pair labelled by both judges)');
  }
  lines.push('');
  lines.push('Go/no-go');
  for (const gate of report.gonogo.gates) lines.push(`  [${gate.status}] ${gate.name} — ${gate.detail}`);
  lines.push(`  => ${report.gonogo.status}`);
  lines.push('');
  lines.push('Gating (why this can only say INSUFFICIENT today)');
  lines.push(' * The plan columns are a CTM migration (v85) and the planner is Memda restart-gated: the');
  lines.push('    ledger carries plan_outcome/planner_ms only after CTM restarts, and the planner/judge');
  lines.push('    code only after Memda restarts.');
  lines.push(' * The `lexical` row is INFORMATIONAL: it is now ONLY the inject-arm turns the plan');
  lines.push('    served lexical notes (fallback_* / planner_unavailable). The retired holdout\'s withheld notes');
  lines.push('    are the separate `shadow` row. Nothing is compared against either.');
  lines.push('  * The cross-family gate needs a resolvable `memory-judge-cross` model_defaults row whose calls');
  lines.push('    succeed, and >= 50 cross-family pairs; until then the verdict is');
  lines.push('    INSUFFICIENT by construction, never PASS.');
  lines.push('');
  lines.push('Post-gate usefulness');
  const pg = report.post_gate;
  if (!pg) {
    lines.push('  unavailable');
  } else {
    lines.push('  by plan outcome (same-family judged pairs)');
    // The four INJECT buckets first, then the withheld bucket on its own line. `overall` sums the
    // inject buckets only; `shadow` is deliberately outside it (its evidence is the WITHHELD line).
    for (const key of INJECT_PLAN_BUCKETS) lines.push(fmtPostDist(key, pg.by_plan[key]));
    lines.push(fmtPostDist('shadow', pg.by_plan.shadow));
    lines.push('  by repeat count');
    for (const key of REPEAT_BUCKETS) lines.push(fmtPostDist(key, pg.by_repeat[key]));
    lines.push('  by judge needed');
    for (const key of NEEDED_BUCKETS) lines.push(fmtPostDist(key, pg.by_needed[key]));
    lines.push('  overall (inject arm)');
    lines.push(fmtPostDist('all', pg.overall));
    lines.push(fmtAttempts(pg.attempts));
  }
  lines.push('');
  // STAGES p50/p95/n and the per-UTC-day DELIVERY rate (under 300 candidate turns a
  // day prints INSUFFICIENT, never PASS).
  lines.push('Pipeline stages (ms)');
  for (const line of fmtStageLines(report.stages)) lines.push(line);
  lines.push('Delivery rate per UTC day');
  for (const line of fmtDeliveryLines(report.delivery)) lines.push(line);
  lines.push('');
  // A broken always-decline gate is the one failure the report must never leave
  // silent. Its own block, one `[ALARM] <code> <detail>` line per signal (or `GATE HEALTH ok`).
  lines.push('GATE HEALTH');
  for (const line of fmtGateHealth(report.gate_health)) lines.push(line);
  return lines.join('\n');
}

// `fmtGateHealth`/`fmtDropWindows` moved to memory/memory-gate-health.js (required back above).

// ── CLI ──────────────────────────────────────────────────────────────────────────────────────────

function parseArgs(argv) {
  const out = {
    brain: null, ledger: null, ctm: null, telemetry: null, json: false, blindCheck: null,
    allRubrics: false, rubric: RUBRIC_VERSION, days: DEFAULT_WINDOW_DAYS, crossLimit: 200, sinceMs: null, judgeMethod: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--brain') out.brain = argv[++i];
    else if (arg === '--ledger') out.ledger = argv[++i];
    else if (arg === '--ctm') out.ctm = argv[++i];
    else if (arg === '--telemetry') out.telemetry = argv[++i];
    else if (arg === '--since') out.sinceMs = parseSinceMs(argv[++i]);
    else if (arg === '--days') out.days = Number(argv[++i]);
    else if (arg === '--cross-limit') out.crossLimit = Number(argv[++i]);
    // --rubric-current is the default; --all-rubrics restores the OLD population.
    else if (arg === '--all-rubrics') out.allRubrics = true;
    else if (arg === '--rubric-current') out.allRubrics = false;
    // --rubric <n> selects the population rubric for an older window; it never
    // overrides --all-rubrics, which still means "any rubric, any arm".
    else if (arg === '--rubric') out.rubric = Number(argv[++i]);
    else if (arg === '--judge-method') out.judgeMethod = argv[++i]; // 'agentic'|'single'; unset = split (per `by_judge_method`)
    else if (arg === '--blind-check') out.blindCheck = argv[++i];
    else if (arg === '--json') out.json = true;
  }
  return out;
}

/**
 * The report pipeline over already-opened seams (deps override the real files/clients). Exported so a
 * test drives the whole thing with fixtures and a fake complete seam, never a live DB or port.
 */
async function buildReport({
  brain, ledgerRows, getDb, attempts = null, judgeFreshness = null, ctmClient = null, complete = null,
  now = Date.now(), windowDays = DEFAULT_WINDOW_DAYS, crossLimit = 200, sinceMs = null,
  rubricCurrent = true, rubric, blindCheck = null, judgeMethod = null,
}) {
  const db = getDb || (() => brain.getDb());
  // Window the same-family verdicts AND the ledger rows the cross pass re-judges.
  // `judgeMethod` selects one judge's verdicts; null reads all (analyze then splits the rate per method).
  const windowed = windowFilter({ ledgerRows, sameFamily: readModelJudgments(db, { judgeMethod }), sinceMs });
  const sameFamily = windowed.sameFamily;
  const rows = windowed.ledgerRows;
  // The rows the cross pass re-judges: those the same-family judge already labelled (a real comparison).
  // A credit row is not a labelled ledger pair, so its receipt is never added here —
  // the cross pass re-judges the same ledger rows with or without the credit rows present.
  const judgedReceipts = new Set();
  for (const [key, label] of sameFamily.byKey.entries()) {
    if (!isLedgerVerdict(label)) continue;
    judgedReceipts.add(key.slice(0, key.indexOf('\u0000')));
  }
  const crossRows = rows.filter((row) => judgedReceipts.has(String(row.receipt_id)));

  const cross = complete && ctmClient
    ? await runCrossPass({ brain, rows: crossRows, ctmClient, complete, now, limit: crossLimit })
    : { model: null, skipped: 'cross_judge_not_run', labels: null };

  const freshness = judgeFreshness || readJudgeFreshness(db, now);
  return analyze({
    ledgerRows: rows, sameFamily, cross, attempts, windowDays, now, sinceMs, judgeFreshness: freshness,
    rubricCurrent, rubric, blindCheck,
  });
}

async function main(argv = process.argv.slice(2)) {
  const opts = parseArgs(argv);
  const brain = require('../brain');
  const brainPath = opts.brain || brain.getDbPath();
  if (!brainPath) throw new Error('no brain path (pass --brain <path>)');
  brain.initReadonlyDb(brainPath); // read-only (query_only=ON): this report never writes a database
  const client = require('../memory/ctm-context-client');
  const now = Date.now();
  // The attempt rows and the CTM ledger page share one window: `--since` when given, else `--days`.
  const attemptSinceMs = opts.sinceMs == null ? now - opts.days * 86400000 : opts.sinceMs;
  const ledgerRows = opts.ledger
    ? readLedgerFile(opts.ledger)
    : await readLedgerCtm(client, { sinceMs: attemptSinceMs });
  const attempts = opts.telemetry ? readTelemetryAttempts(opts.telemetry, attemptSinceMs) : null;
  // The cross pass runs on EVERY report. A `--ledger <file>` run gets a LOCAL, read-only
  // turn source over that same file (createLocalTurnReader) — no HTTP to 3456; `--ctm` or a CTM-sourced
  // ledger keeps the HTTP client. With no cross model set, no provider request is made either way (the
  // guard lives in resolveCrossJudgeModel).
  const localReader = opts.ledger && !opts.ctm ? createLocalTurnReader({ ledgerPath: opts.ledger }) : null;
  try {
    const report = await buildReport({
      brain, ledgerRows, attempts, windowDays: opts.days, sinceMs: opts.sinceMs, crossLimit: opts.crossLimit, now, judgeMethod: opts.judgeMethod,
      ctmClient: localReader || client,
      complete: (args) => require('../llm/model-roles').completeForRole({ ...args, brain }),
      // --all-rubrics means "any rubric, any arm" (null); otherwise the selected rubric
      // (--rubric <n>, default judge.RUBRIC_VERSION).
      rubric: opts.allRubrics ? null : opts.rubric,
      blindCheck: readBlindCheck(opts.blindCheck),
    });
    process.stdout.write(`${opts.json ? JSON.stringify(report, null, 2) : formatText(report)}\n`);
    // A stale (or missing) memory-judge checkpoint overrides every other exit code.
    if (report.judge_freshness && report.judge_freshness.stale) process.exitCode = 2;
    // A fired gate-health signal is exit code 3 — its own code, distinct from 1
    // (error) and 2 (stale judge). `1` is a hard error and is never overridden here.
    if (gateHealthExitCode(report.gate_health) && !process.exitCode) process.exitCode = 3; // a stale judge (2) or an error (1) keeps its own code; the ALARM lines still print
    // ("Integrity line"): at rubric >= 3 a non-zero INTEGRITY count is a break. Same rule as
    // gate health — code 3, only when nothing set a code first (a stale judge keeps 2, an error keeps 1).
    if (integrityExitCode(report.integrity) && !process.exitCode) process.exitCode = 3;
    return report;
  } finally {
    if (localReader) localReader.close();
  }
}

if (require.main === module) {
  main().catch((error) => {
    process.stderr.write(`memory-retrieval-gonogo: ${(error && error.message) || error}\n`);
    process.exitCode = 1;
  });
}

module.exports = {
  analyze, evaluateGonogo, buildReport, runCrossPass, formatText, postGate,
  readModelJudgments, readLedgerFile, ledgerRowToWire, parseArgs, outcomeBucket,
  readJudgeFreshness, readTelemetryAttempts, attemptRowToRecord, summarizeAttempts,
  parseSinceMs, sqliteTextFromMs, parseUtcTextMs, wilsonInterval, repeatBucketOf,
  // Classify one cross-pass failure into a report reason, preferring the pinned row's real cause.
  crossFailureReason,
  MIN_CROSS_PAIRS, PLANNED_MIN_PRECISION, RECALL_P95_MS, FALLBACK_MAX_SHARE,
  WILSON_Z, REPEAT_BUCKETS, NEEDED_BUCKETS, STALE_JUDGE_MS, main,
  // The target-population block, its population helpers and the local reader.
  RUBRIC_VERSION, CLAIM_N, RELEVANCE_RANK, TARGET_RELEVANCE_LABELS, fmtCi, fmtTargetPopulation,
  isJudgedNote, isLedgerVerdict, isPrimaryLabel, primaryPopulationKeys, primaryPopulation,
  withheldPopulation, coveragePopulation, coverageTurnRows, primaryNoteRows, crossPrimaryStats,
  // The INTEGRITY block and its exit-code rule.
  conflictingTurns, integrityBlock, integrityExitCode,
  computeCorrected, readBlindCheck, createLocalTurnReader,
  // The ONE turn-join refusal rule and its per-client count (shared by the reader and the report).
  turnJoinRefusal, countUnjoinableByClient,
  // The gate-health block, its shadow-verdict join and its line formatter.
  shadowMissVerdicts, fmtGateHealth, fmtDropWindows, fmtLabelCheck, gateHealthExitCode,
  // The STAGES / DELIVERY / G figures and their line formatters.
  stageSummary, deliveryTurnRows, deliveryByDay, gateRetention,
  fmtStageLines, fmtDeliveryLines, fmtGateRetentionLines,
  // The coverage-label validation flag the two COVERAGE lines read.
  COVERAGE_LABEL_VALIDATED,
  // The withheld bucket name and the inject-arm plan buckets every rate is summed over.
  SHADOW_BUCKET, INJECT_PLAN_BUCKETS,
};
