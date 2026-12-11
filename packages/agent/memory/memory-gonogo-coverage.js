'use strict';

// The go/no-go report's turn-level COVERAGE population, under BOTH need labels. These
// functions were moved out of bin/memory-retrieval-gonogo.js so that report stays under its 1,500-line
// cap; the report requires this module and re-exports the same names, so every existing caller and test
// is untouched.
//
// PURE over its inputs: the COVERAGE functions here take rows and maps and touch no brain, no fs, no I/O.
// The report's small shared helpers (`pct`, `isJudgedNote` and its `PRECISION_LABELS`, `RUBRIC_VERSION`)
// moved here WITH them, and the report requires them back: defining them in one place is what keeps the
// dependency one-way (bin -> memory). `wilsonInterval` and its `WILSON_Z` moved one step further, to
// the hub-clean leaf `./wilson-interval.js` (the test-reach remedy), and are required back here and
// re-exported unchanged. `readModelJudgments` is
// the one exception — a `getDb`-injected brain read, moved here for the same 1,500-line-cap reason — and
// it too is required back. A back-require from this module to the report would be a cycle the dependency
// lint rejects, and a deferred (call-time) one is still a cycle in the static graph.
//
// `label` selects the need label a turn is counted under — `'needed'` (the pooled notes
// card, the rubric-2 rule, the default) or `'needed_first'` (the note-free need card, rubric 3 only).
// The turn's label stays the OR over its receipts, exactly as before, so label `'needed'` on rubric-2
// data reproduces today's numbers byte for byte. A turn whose receipts disagree on that label is
// flagged `conflicting` (only possible below rubric 3 — the rule is that every receipt carries the same label).

const { RUBRIC_VERSION } = require('./memory-judge');
// The ONE target label. The
// strict/target comparisons below read this predicate rather than spelling `'relevant'` again.
const { isTargetRelevant } = require('./memory-relevance-rubric');
// test-reach remedy: the Wilson interval moved to its own hub-clean leaf and is required back
// here (this module reaches `./memory-judge.js`, a hub). Defining them in ONE place is what keeps the
// dependency one-way; this module re-exports both names unchanged, so every caller is untouched.
const { WILSON_Z, wilsonInterval } = require('./wilson-interval');

/** The closed relevance vocabulary a judged note's label is drawn from. */
const PRECISION_LABELS = ['relevant', 'partial', 'irrelevant', 'stale_or_wrong'];

/** `a / b` as a percent with 1 dp, `0` when `b` is zero. */
const pct = (a, b) => (b ? Math.round((1000 * a) / b) / 10 : 0);

/** True when a verdict is a JUDGED note (its relevance is in the closed vocabulary). */
function isJudgedNote(label) {
  return Boolean(label) && PRECISION_LABELS.includes(label.relevance);
}

/**
 * True when a verdict row is an ordinary LEDGER note — i.e. NOT a
 * `pool_source = 'in_context'` credit row. A null/absent `pool_source` counts as ledger, so every
 * pre-migration-121 row and every fixture without the column behaves exactly as before.
 *
 * This is the ONE predicate EVERY population uses to keep credit rows out of PRIMARY, WITHHELD, the
 * CROSS/secondary lines, the per-outcome buckets, the gate health and the `--since` window counts:
 * credit is additive evidence, and only the COVERAGE credit line (the sole reader of `inContextByKey`)
 * may count it. Centralising it here keeps the exclusion from drifting apart at each call site.
 */
function isLedgerVerdict(row) {
  return !row || String(row.pool_source) !== 'in_context';
}

/**
 * A rubric selector -> a number, or `null` meaning "any rubric, any arm" (`--all-rubrics`). Accepts the
 * report's legacy boolean (`true` = the current rubric, `false` = any) as well as an explicit number, so
 * both `analyze({ rubric: 2 })` and `analyze({ rubricCurrent: false })` name the same population.
 */
function normalizeRubric(selector) {
  if (selector === true) return RUBRIC_VERSION;
  if (selector === false || selector == null) return null;
  const rubric = Number(selector);
  return Number.isFinite(rubric) ? rubric : null;
}

/** The label map a turn's label is read from: the pooled-card `needed`, or the note-free `needed_first`. */
function labelMapFor(label, { neededByReceipt, neededFirstByReceipt }) {
  return label === 'needed_first' ? (neededFirstByReceipt || new Map()) : (neededByReceipt || new Map());
}

/**
 * One entry per TURN in the window — a turn is one (session_id, prompt_id) carrying an inject or shadow
 * ledger row (the shadow sibling shares the turn key with its inject row), ordered as the ledger was
 * (`readLedgerFile` reads by `at_ms`). Each entry carries the DISTINCT non-null values of `label` seen
 * across the turn's receipts (`values`, a Set) — so `values.size > 1` is exactly "the receipts disagree".
 *
 * RUBRIC SCOPE: when a rubric is selected (`rubricValue != null`) a receipt whose LABEL ROW was written
 * under a DIFFERENT rubric is not evidence about that rubric's turn rule — a turn can straddle the
 * judge's rubric change, with one receipt judged at the old rubric and its sibling judged later at the
 * new one. Such a receipt contributes neither a label nor a conflict (the fix for the false INTEGRITY
 * red). An ABSENT/unknown label rubric (`labelRubricByReceipt` not supplied, or no entry, or a null
 * `rubric_version`) is not "another rubric", so it keeps the pre-fix behaviour; with `rubricValue == null`
 * (`--all-rubrics`) nothing is filtered at all.
 */
function turnIndex(ledgerRows, labelMap, { labelRubricByReceipt = null, rubricValue = null } = {}) {
  const turnKey = (row) => `${row.session_id}\u0000${row.prompt_id}`;
  const turns = new Map(); // turnKey -> {session_id, at_ms, values, injectKey}
  const turnOfInjectReceipt = new Map(); // receipt_id -> turnKey (inject rows only)
  const turnOfReceipt = new Map(); // receipt_id -> turnKey (EVERY receipt, so a credit row resolves too)
  for (const row of Array.isArray(ledgerRows) ? ledgerRows : []) {
    if (row.arm !== 'inject' && row.arm !== 'shadow') continue;
    if (!row.prompt_id) continue;
    const key = turnKey(row);
    if (!turns.has(key)) turns.set(key, { session_id: String(row.session_id || ''), at_ms: Number(row.at_ms) || 0, values: new Set() });
    const turn = turns.get(key);
    turnOfReceipt.set(String(row.receipt_id), key);
    if (row.arm === 'inject') {
      turnOfInjectReceipt.set(String(row.receipt_id), key);
      if (Number(row.at_ms) > turn.at_ms) turn.at_ms = Number(row.at_ms);
    }
    if (rubricValue != null && labelRubricByReceipt) {
      const labelRubric = labelRubricByReceipt.get(String(row.receipt_id));
      if (labelRubric != null && Number(labelRubric) !== rubricValue) continue;
    }
    const value = labelMap.get(String(row.receipt_id));
    if (value != null && value !== '') turn.values.add(String(value));
  }
  return { turns, turnOfInjectReceipt, turnOfReceipt };
}

/**
 * The COVERAGE turn rows: one entry per needed turn under `label` in the window.
 * A turn's label is the OR over its receipts (unchanged), so under the default `label = 'needed'` this
 * is exactly today's set; a turn whose receipts disagree on the label carries `conflicting: true`.
 * Under `label = 'needed_first'` a zero-note turn (all its receipt note_ids empty, so `needed`
 * is NULL) is still counted, because its note-free need card did answer. Each row is
 * `{covered, covered_strict, conflicting, session_id, at_ms}` in ledger order.
 *
 * With `credit` (default false) a turn is also covered by a useful in-context
 * credit note — a `pool_source='in_context'` label in `inContextByKey` — so the report can print coverage
 * with AND without the credit; the credit notes never mix with the ledger notes' own coverage rule.
 */
function coverageTurnRows({
  ledgerRows, byKey, neededByReceipt, neededFirstByReceipt = new Map(), labelRubricByReceipt = null,
  label = 'needed', rubric = RUBRIC_VERSION, credit = false, inContextByKey = new Map(),
}) {
  const rubricValue = normalizeRubric(rubric);
  const { turns, turnOfInjectReceipt, turnOfReceipt } = turnIndex(
    ledgerRows,
    labelMapFor(label, { neededByReceipt, neededFirstByReceipt }),
    { labelRubricByReceipt, rubricValue },
  );
  // A turn is COVERED when at least one judged useful note sits on one of its inject receipts; it is
  // COVERED_STRICT when at least one of those notes is `relevant` — the strict twin.
  const covered = new Set();
  const coveredStrict = new Set();
  for (const [key, noteLabel] of byKey.entries()) {
    if (!isJudgedNote(noteLabel)) continue;
    // An in-context credit note is NOT a ledger note — it is credited only by `credit` below.
    if (!isLedgerVerdict(noteLabel)) continue;
    if (rubricValue != null && Number(noteLabel.rubric_version) !== rubricValue) continue;
    if (!isTargetRelevant(noteLabel.relevance) && noteLabel.relevance !== 'partial') continue;
    const turn = turnOfInjectReceipt.get(key.slice(0, key.indexOf('\u0000')));
    if (turn) covered.add(turn);
    if (turn && isTargetRelevant(noteLabel.relevance)) coveredStrict.add(turn);
  }
  // With `credit`, a turn is ALSO covered by a useful in-context credit note of that
  // turn (a credit row is written on the turn's first receipt, which may be its shadow sibling — hence
  // `turnOfReceipt`, the all-arm map). Strict still means `relevant` only.
  const coveredCredit = new Set();
  const coveredStrictCredit = new Set();
  if (credit) {
    for (const [key, noteLabel] of (inContextByKey || new Map()).entries()) {
      if (!isJudgedNote(noteLabel)) continue;
      if (rubricValue != null && Number(noteLabel.rubric_version) !== rubricValue) continue;
      if (!isTargetRelevant(noteLabel.relevance) && noteLabel.relevance !== 'partial') continue;
      const turn = turnOfReceipt.get(key.slice(0, key.indexOf('\u0000')));
      if (turn) coveredCredit.add(turn);
      if (turn && isTargetRelevant(noteLabel.relevance)) coveredStrictCredit.add(turn);
    }
  }
  const rows = [];
  for (const [key, turn] of turns.entries()) {
    if (!turn.values.has('yes')) continue;
    rows.push({
      covered: covered.has(key) || coveredCredit.has(key) ? 1 : 0,
      covered_strict: coveredStrict.has(key) || coveredStrictCredit.has(key) ? 1 : 0,
      // The receipts of one turn must agree. Different non-null values is the break the INTEGRITY
      // line counts (only reachable below rubric 3, once the judge writes turn-level labels).
      conflicting: turn.values.size > 1,
      session_id: turn.session_id,
      at_ms: turn.at_ms,
    });
  }
  return rows;
}

/**
 * The COVERAGE line: the covered share over the needed turn rows above under
 * `label`, with its Wilson 95% interval. Pure over its inputs.
 */
function coveragePopulation({
  ledgerRows, byKey, neededByReceipt, neededFirstByReceipt = new Map(), labelRubricByReceipt = null,
  label = 'needed', rubric = RUBRIC_VERSION, credit = false, inContextByKey = new Map(),
}) {
  const rows = coverageTurnRows({
    ledgerRows, byKey, neededByReceipt, neededFirstByReceipt, labelRubricByReceipt, label, rubric,
    credit, inContextByKey,
  });
  const turns = rows.length;
  const hit = rows.filter((row) => row.covered === 1).length;
  const hitStrict = rows.filter((row) => row.covered_strict === 1).length;
  return {
    turns,
    covered: hit, covered_rate: pct(hit, turns), ci95: wilsonInterval(hit, turns),
    covered_strict: hitStrict, strict_rate: pct(hitStrict, turns), strict_ci95: wilsonInterval(hitStrict, turns),
    // The label's class counts, so the print can warn when one class swamps the rest.
    label_counts: labelClassCounts({ ledgerRows, neededByReceipt, neededFirstByReceipt, labelRubricByReceipt, label, rubric }),
  };
}

/**
 * The CLASS counts of a turn
 * label — `{yes, no, unclear}` — over the window, one per turn that carries a non-null value of `label`.
 * A turn resolves by the SAME OR-over-receipts rule the coverage population uses (any `yes` receipt makes
 * the turn `yes`, else any `no`, else any `unclear`); a turn with no labelled receipt is not counted, and
 * a value outside the three classes is ignored. Pure over its inputs.
 */
function labelClassCounts({
  ledgerRows, neededByReceipt, neededFirstByReceipt = new Map(), labelRubricByReceipt = null,
  label = 'needed', rubric = RUBRIC_VERSION,
}) {
  const rubricValue = normalizeRubric(rubric);
  const { turns } = turnIndex(
    ledgerRows,
    labelMapFor(label, { neededByReceipt, neededFirstByReceipt }),
    { labelRubricByReceipt, rubricValue },
  );
  const counts = { yes: 0, no: 0, unclear: 0 };
  for (const turn of turns.values()) {
    const value = ['yes', 'no', 'unclear'].find((bucket) => turn.values.has(bucket));
    if (value) counts[value] += 1;
  }
  return counts;
}

/**
 * True when a label is so ONE-SIDED it cannot estimate a coverage — one class on at
 * least `maxShare` of `n >= minN` rows. `counts = {yes, no, unclear}`; `n` is their sum and `majority`
 * is the largest-count class (`null` when `n = 0`). `minN = 100` is the n the gonogo header already
 * requires for a claim; `maxShare = 0.98` is at most two minority rows per 100 — fewer than any coverage
 * estimate can use. Pure; the alarm is advisory (the caller prints it, it never gates).
 *
 * @param {{yes?:number, no?:number, unclear?:number}} counts
 * @param {{minN?:number, maxShare?:number}} [opts]
 * @returns {{degenerate:boolean, share:number, n:number, majority:string|null}}
 */
function labelDegenerate(counts, { minN = 100, maxShare = 0.98 } = {}) {
  const src = counts || {};
  const classes = [['yes', Number(src.yes) || 0], ['no', Number(src.no) || 0], ['unclear', Number(src.unclear) || 0]];
  const n = classes.reduce((total, [, value]) => total + value, 0);
  let majority = null;
  let top = 0;
  for (const [name, value] of classes) {
    if (value > top) { top = value; majority = name; }
  }
  const share = n > 0 ? top / n : 0;
  return { degenerate: n >= minN && share >= maxShare, share, n, majority };
}

/**
 * The DEGENERATE suffix for a coverage line, or `''` when the label is not degenerate
 * — so a caller appends it to the line it already prints and the empty case adds nothing.
 */
function degenerateSuffix(counts, opts) {
  const { degenerate, share, n, majority } = labelDegenerate(counts, opts);
  if (!degenerate) return '';
  return ` DEGENERATE (${(share * 100).toFixed(1)}% ${majority} over n=${n})`;
}

/**
 * The INTEGRITY invariant: over every turn in the window that carries a non-null value of `label`
 * on any receipt, how many turns' receipts DISAGREE (`values.size > 1`) and how many were checkable at
 * all (`labelled`). `labelled = 0` at rubric >= 3 is the "no rows to check" case that prints `n/a`.
 * `rubric` scopes the count exactly as `coverageTurnRows` does: under a selected rubric a receipt's label
 * written at another rubric is ignored, so a turn straddling the judge's rubric change is not a false
 * conflict; `rubric = null` (`--all-rubrics`) counts every label.
 */
function conflictingTurns({
  ledgerRows, neededByReceipt, neededFirstByReceipt = new Map(), labelRubricByReceipt = null,
  label = 'needed', rubric = RUBRIC_VERSION,
}) {
  const rubricValue = normalizeRubric(rubric);
  const { turns } = turnIndex(
    ledgerRows,
    labelMapFor(label, { neededByReceipt, neededFirstByReceipt }),
    { labelRubricByReceipt, rubricValue },
  );
  let labelled = 0;
  let conflicting = 0;
  for (const turn of turns.values()) {
    if (turn.values.size === 0) continue;
    labelled += 1;
    if (turn.values.size > 1) conflicting += 1;
  }
  return { labelled, conflicting };
}

/**
 * The report's INTEGRITY block. `counts.conflicting` is the
 * number of turns whose receipts disagree on the pooled `needed` label; the block reports it as `n/a`
 * (`conflicting: null`) when the selected rubric is RUBRIC_VERSION or newer but no turn carries a
 * checkable label — the invariant has no rows yet, so it is not silently "0". Below rubric 3 a
 * disagreement is expected (rubric-2 data predates the one-label-per-turn rule), so it prints as a count.
 */
function integrityBlock({ rubric, counts }) {
  const known = rubric != null && Number(rubric) >= RUBRIC_VERSION;
  return {
    rubric: rubric == null ? null : Number(rubric),
    labelled: counts.labelled,
    conflicting: known && counts.labelled === 0 ? null : counts.conflicting,
  };
}

/**
 * A rubric-3+ run with a non-zero INTEGRITY count violates the one-label rule, so it takes exit code 3 —
 * the same red-line rule as gate health. Silent (0) below rubric 3, on `n/a`, and for `--all-rubrics`,
 * where the population mixes rubrics and disagreement is expected.
 */
function integrityExitCode(integrity) {
  if (!integrity) return 0;
  const rubric = Number(integrity.rubric);
  if (!Number.isFinite(rubric) || rubric < RUBRIC_VERSION) return 0;
  const conflicting = Number(integrity.conflicting);
  if (!Number.isFinite(conflicting) || conflicting === 0) return 0;
  return 3;
}

/**
 * The STRICT relevant-only twin of a distribution's `useful`/`useful_rate`/`ci95`, from the
 * `relevant` count it already carries. The program target (relevant + partial) is unchanged; this is the
 * extra construct the report shows next to it. Kept SEPARATE from the report's `finishPostDist` so the
 * post-gate tables keep their exact existing shape (today's gonogo tests pass unchanged).
 */
function withStrictTwin(dist) {
  return Object.assign(dist, {
    strict_rate: pct(dist.relevant, dist.judged),
    strict_ci95: wilsonInterval(dist.relevant, dist.judged),
  });
}

/**
 * The same-family `judge='model'` verdicts, keyed `receipt\u0000note` -> a label object. Read through the
 * injected `getDb` (the report's read-only brain handle) — the ONE reader here, moved out of the report
 * for the same 1,500-line-cap reason as the coverage helpers above; the report requires it back.
 * Each label also carries its own `rubric_version` and `arm`, the two columns the PRIMARY
 * population selects on — the read itself stays "every judge='model' verdict" so the OLD
 * overall is reproduced unchanged. This read returns the turn-level label maps (`neededByReceipt`,
 * `neededFirstByReceipt`) and `labelRubricByReceipt` — the rubric of each receipt's `note_id=''` LABEL
 * row, so a rubric-scoped run can ignore a label written under another rubric (a turn straddling the
 * judge's rubric change). It also returns `inContextByKey` — the `pool_source='in_context'` credit
 * subset of `byKey` — so the COVERAGE credit line reads only those rows and PRIMARY/WITHHELD can leave
 * them out.
 */
function readModelJudgments(getDb, { judgeMethod = null } = {}) {
  let rows;
  // `needed_first` / `pool_source` arrive with migration 121. Probe for the columns
  // so a brain that has run 115 but not yet 121 still reads its verdicts (the columns are simply absent).
  let hasNeededFirst = false;
  let hasPoolSource = false;
  // `judge_method` arrives with migration 122. The probe keeps a pre-122 brain
  // readable, and the optional `judgeMethod` filter lets a rate reader split the agentic method from the
  // single/legacy method instead of pooling them. `'single'` also matches legacy NULL rows (NULL = single).
  let hasJudgeMethod = false;
  try {
    const cols = getDb().prepare('PRAGMA table_info(memory_judgments)').all();
    hasNeededFirst = cols.some((col) => String(col.name) === 'needed_first');
    hasPoolSource = cols.some((col) => String(col.name) === 'pool_source');
    hasJudgeMethod = cols.some((col) => String(col.name) === 'judge_method');
    const columns = 'receipt_id, note_id, relevance, usage, needed, arm, judge_model, rubric_version, injected_at_ms'
      + (hasNeededFirst ? ', needed_first' : '') + (hasPoolSource ? ', pool_source' : '')
      + (hasJudgeMethod ? ', judge_method' : '');
    const where = ["judge = 'model'"];
    if (hasJudgeMethod && judgeMethod === 'agentic') where.push("judge_method = 'agentic'");
    if (hasJudgeMethod && judgeMethod === 'single') where.push("(judge_method = 'single' OR judge_method IS NULL)");
    rows = getDb().prepare(
      `SELECT ${columns} FROM memory_judgments WHERE ${where.join(' AND ')}`,
    ).all();
  } catch {
    // REPORT: a brain that has not run migration 115 (or has no memory_judgments table at all) has judged
    // nothing — the report reads "no traffic", it does not crash, and the integrity line stays INSUFFICIENT because there
    // is nothing to compare
    return {
      byKey: new Map(), neededByReceipt: new Map(), neededFirstByReceipt: new Map(),
      labelRubricByReceipt: new Map(), inContextByKey: new Map(), hasJudgeMethod: false,
    };
  }
  const byKey = new Map();
  const neededByReceipt = new Map();
  const neededFirstByReceipt = new Map();
  // The rubric each receipt's LABEL row (`note_id = ''`) was written under. A turn can straddle
  // the judge's rubric change — one receipt judged at the old rubric, its sibling judged later at the new —
  // so a rubric-scoped run must not read the old-rubric label as a conflict for the new rubric's rule.
  const labelRubricByReceipt = new Map();
  // The credit notes — the `pool_source='in_context'` subset of `byKey`, keyed the same
  // way, so the COVERAGE credit line reads only them and PRIMARY/WITHHELD can exclude them.
  const inContextByKey = new Map();
  for (const row of rows) {
    const receiptId = String(row.receipt_id == null ? '' : row.receipt_id);
    const noteId = String(row.note_id == null ? '' : row.note_id);
    if (!noteId) {
      neededByReceipt.set(receiptId, row.needed == null ? null : String(row.needed));
      // The note-free need-card answer. A NULL whenever the column is absent or the row
      // predates rubric 3 — "simply absent", never a fabricated value.
      if (row.needed_first != null) neededFirstByReceipt.set(receiptId, String(row.needed_first));
      labelRubricByReceipt.set(receiptId, row.rubric_version == null ? null : Number(row.rubric_version));
      continue;
    }
    const key = `${receiptId}\u0000${noteId}`;
    const label = {
      receipt_id: receiptId, note_id: noteId,
      relevance: row.relevance == null ? null : String(row.relevance),
      usage: row.usage == null ? null : String(row.usage),
      judge_model: row.judge_model == null ? null : String(row.judge_model),
      // The two population columns the PRIMARY line selects on.
      rubric_version: row.rubric_version == null ? null : Number(row.rubric_version),
      arm: row.arm == null ? null : String(row.arm),
      // A credit note ('in_context') is never a ledger note of this receipt.
      pool_source: hasPoolSource && row.pool_source != null ? String(row.pool_source) : null,
      // The judging METHOD this verdict came from. A NULL (a pre-122 row) normalizes to
      // 'single', the legacy single-call method, so a caller can always split agentic from single.
      judge_method: hasJudgeMethod && row.judge_method != null && String(row.judge_method) !== ''
        ? String(row.judge_method) : 'single',
      // The verdict's own time, the key `--since` windows the judgments by.
      injected_at_ms: row.injected_at_ms == null ? null : Number(row.injected_at_ms),
    };
    byKey.set(key, label);
    if (label.pool_source === 'in_context') inContextByKey.set(key, label);
  }
  return { byKey, neededByReceipt, neededFirstByReceipt, labelRubricByReceipt, inContextByKey, hasJudgeMethod };
}

/**
 * Split a `receipt\0note -> label` map BY JUDGING METHOD (`judge_method`, a
 * pre-122 NULL normalized to `single` by `readModelJudgments`) and hand each method's own map to
 * `precisionByBucket`. `agentic` and `single` are NEVER pooled — this is the one place a rate reader
 * separates the delivered/inject judge from the shadow judge. Availability is read off the labels, not a
 * family flag, so the split survives `windowFilter` (which rebuilds `byKey` and drops extra keys); a
 * pre-migration-122 brain simply reports an all-zero `agentic` table beside its full `single` one.
 */
function precisionByJudgeMethod(family, precisionByBucket) {
  if (!family || !(family.byKey instanceof Map) || typeof precisionByBucket !== 'function') return null;
  const methodOf = (label) => (label && label.judge_method ? String(label.judge_method) : 'single');
  const grouped = { agentic: new Map(), single: new Map() };
  for (const [key, label] of family.byKey.entries()) {
    const method = methodOf(label);
    (grouped[method] || (grouped[method] = new Map())).set(key, label);
  }
  return { agentic: precisionByBucket(grouped.agentic), single: precisionByBucket(grouped.single) };
}

// ── The STAGES, DELIVERY and G report figures ─────────────────────
//
// These are the three lines kept HERE (the report is at its 1,500-line cap) and PURE like the
// coverage population: rows in, counts and rates out, no brain, no fs, no I/O. They read the same
// predicates the coverage line does (`isJudgedNote`/`isLedgerVerdict`/`isTargetRelevant`) and the SAME
// Wilson interval, so G can never drift into a second coverage definition.

/** The nearest-rank quantile of an ASCENDING-sorted numeric array — the report's own p95 rule. */
function quantile(sorted, q) {
  if (!sorted.length) return null;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1));
  return sorted[index];
}

/** p50/p95/n of one stage's per-row ms values; null/undefined/negative/non-numeric values are excluded. */
function stageStat(values) {
  const sorted = (Array.isArray(values) ? values : [])
    .filter((v) => v !== null && v !== undefined && Number.isFinite(Number(v)) && Number(v) >= 0)
    .map(Number)
    .sort((a, b) => a - b);
  return { p50: quantile(sorted, 0.5), p95: quantile(sorted, 0.95), n: sorted.length };
}

/**
 * The STAGES figures — p50/p95/n per stage over the report's window, NULLs excluded
 * (a row that never reached a stage carries no sample). `planner_ms` predates the others; `retrieval_ms` and
 * `verifier_ms` are the v100 columns. Pure.
 */
function stageSummary(ledgerRows) {
  const rows = Array.isArray(ledgerRows) ? ledgerRows : [];
  return {
    planner: stageStat(rows.map((row) => row && row.planner_ms)),
    retrieval: stageStat(rows.map((row) => row && row.retrieval_ms)),
    verifier: stageStat(rows.map((row) => row && row.verifier_ms)),
  };
}

/** True when a ledger row carries >= 1 candidate note: the v100 `candidate_count`, else its note id list. */
function rowHasCandidates(row) {
  if (row && Number.isInteger(row.candidate_count)) return row.candidate_count >= 1;
  return Array.isArray(row && row.note_ids) && row.note_ids.length >= 1;
}

/** The UTC day (`YYYY-MM-DD`) of an epoch-ms — the bucket the DELIVERY line groups by. */
function utcDay(ms) {
  return new Date(Number(ms) || 0).toISOString().slice(0, 10);
}

/**
 * One row per CANDIDATE TURN — a turn (session_id, prompt_id) whose ledger rows
 * carry >= 1 candidate note — with `delivered` 1 when the turn also injected a note (`arm='inject'`, a
 * sibling #shadow row shares the turn key), and the turn's newest `at_ms`. A zero-candidate turn (a
 * shadow-only row with no note ids) is NOT a candidate turn (the zero-candidate exclusion). Pure.
 */
function deliveryTurnRows({ ledgerRows } = {}) {
  const turns = new Map();
  for (const row of Array.isArray(ledgerRows) ? ledgerRows : []) {
    if (!row || (row.arm !== 'inject' && row.arm !== 'shadow')) continue;
    if (!row.prompt_id) continue;
    if (!rowHasCandidates(row)) continue;
    const key = `${row.session_id}\u0000${row.prompt_id}`;
    let turn = turns.get(key);
    if (!turn) { turn = { delivered: 0, session_id: String(row.session_id || ''), at_ms: 0 }; turns.set(key, turn); }
    if (row.arm === 'inject') turn.delivered = 1;
    const at = Number(row.at_ms) || 0;
    if (at > turn.at_ms) turn.at_ms = at;
  }
  return [...turns.values()];
}

/**
 * The DELIVERY figures — per UTC day (oldest first) the candidate turns,
 * the delivered turns, the rate and its Wilson 95% interval. A day with fewer than `minCandidates` (300)
 * candidate turns is flagged `insufficient`, so the print says INSUFFICIENT and never PASS. Pure.
 */
function deliveryByDay(turnRows, { minCandidates = 300 } = {}) {
  const byDay = new Map();
  for (const turn of Array.isArray(turnRows) ? turnRows : []) {
    const day = utcDay(turn.at_ms);
    const cell = byDay.get(day) || { day, candidates: 0, delivered: 0 };
    cell.candidates += 1;
    if (turn.delivered === 1) cell.delivered += 1;
    byDay.set(day, cell);
  }
  return [...byDay.values()]
    .sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0))
    .map((cell) => ({
      ...cell,
      rate: pct(cell.delivered, cell.candidates),
      ci95: wilsonInterval(cell.delivered, cell.candidates),
      insufficient: cell.candidates < minCandidates,
    }));
}

/**
 * The G (gate retention) figures, beside the existing coverage line — reusing
 * this module's own predicates, never a second coverage definition:
 *   * `note` — G: judge-relevant candidate NOTES (pool_source='ledger', any arm) that were DELIVERED
 *     (a labelled `arm='inject'` row) over every such note, keyed (session_id, prompt_id, note_id);
 *   * `turn` — Gturn: turns with >= 1 relevant candidate where a relevant note was delivered (H / (H + M1 + M2 + M3)).
 * Scoped to `rubric` exactly as the coverage population is. `floor` is the coverage target (95.1). Pure.
 */
function gateRetention({ ledgerRows, byKey, rubric = RUBRIC_VERSION } = {}) {
  const rubricValue = normalizeRubric(rubric);
  const turnOfReceipt = new Map();
  for (const row of Array.isArray(ledgerRows) ? ledgerRows : []) {
    if (!row || !row.prompt_id) continue;
    if (row.arm !== 'inject' && row.arm !== 'shadow') continue;
    turnOfReceipt.set(String(row.receipt_id), `${row.session_id}\u0000${row.prompt_id}`);
  }
  const noteKeys = new Set();
  const deliveredNoteKeys = new Set();
  const turnKeys = new Set();
  const deliveredTurnKeys = new Set();
  for (const [key, label] of (byKey instanceof Map ? byKey : new Map()).entries()) {
    if (!isJudgedNote(label) || !isLedgerVerdict(label)) continue;
    if (!isTargetRelevant(label.relevance)) continue;
    if (rubricValue != null && Number(label.rubric_version) !== rubricValue) continue;
    const turn = turnOfReceipt.get(key.slice(0, key.indexOf('\u0000')));
    if (!turn) continue;
    const noteKey = `${turn}\u0000${label.note_id}`;
    noteKeys.add(noteKey);
    turnKeys.add(turn);
    if (label.arm === 'inject') { deliveredNoteKeys.add(noteKey); deliveredTurnKeys.add(turn); }
  }
  const count = (hit, all) => ({ all, delivered: hit, rate: pct(hit, all), ci95: wilsonInterval(hit, all) });
  return { note: count(deliveredNoteKeys.size, noteKeys.size), turn: count(deliveredTurnKeys.size, turnKeys.size), floor: 95.1 };
}

/** `[lo, hi]`, or `null` — the CI formatter these lines use (the report's `fmtCi` is its own copy). */
function fmtCi(ci) { return Array.isArray(ci) ? `[${ci[0]}, ${ci[1]}]` : 'null'; }

/** The STAGES block lines: p50/p95/n per stage (`null` when a stage measured no rows). Pure. */
function fmtStageLines(stages) {
  const s = stages || {};
  const one = (name, stat) => {
    const st = stat || { p50: null, p95: null, n: 0 };
    return `  ${name.padEnd(9)} p50=${st.p50 == null ? 'null' : `${st.p50} ms`} p95=${st.p95 == null ? 'null' : `${st.p95} ms`} n=${st.n}`;
  };
  return [one('planner', s.planner), one('retrieval', s.retrieval), one('verifier', s.verifier)];
}

/** The DELIVERY block lines: one per UTC day, `INSUFFICIENT` under the 300-candidate-turn floor. Pure. */
function fmtDeliveryLines(delivery) {
  const rows = Array.isArray(delivery) ? delivery : [];
  if (!rows.length) return ['  no candidate turns in the window'];
  return rows.map((cell) => `  ${cell.day}  candidates=${String(cell.candidates).padStart(5)} delivered=${String(cell.delivered).padStart(5)} `
    + `rate=${String(cell.rate).padStart(5)}% ${fmtCi(cell.ci95)}${cell.insufficient ? ' INSUFFICIENT' : ''}`);
}

/** The G line: gate retention per note and per turn, beside the coverage lines. Pure. */
function fmtGateRetentionLines(g) {
  if (!g) return [];
  const note = g.note || {};
  const turn = g.turn || {};
  return [`  G (gate retention, floor ${g.floor}%)  per note ${note.delivered}/${note.all} = ${note.rate}% ${fmtCi(note.ci95)}`
    + ` | per turn (Gturn) ${turn.delivered}/${turn.all} = ${turn.rate}% ${fmtCi(turn.ci95)}`];
}

module.exports = {
  RUBRIC_VERSION, PRECISION_LABELS, WILSON_Z, pct, wilsonInterval, isJudgedNote, isLedgerVerdict, normalizeRubric,
  coverageTurnRows, coveragePopulation, conflictingTurns,
  // The STAGES / DELIVERY / G figures and their pure line formatters.
  quantile, stageStat, stageSummary, rowHasCandidates, utcDay, deliveryTurnRows, deliveryByDay, gateRetention,
  fmtStageLines, fmtDeliveryLines, fmtGateRetentionLines,
  // The degenerate-label alarm (the pure rule and its line suffix).
  labelClassCounts, labelDegenerate, degenerateSuffix,
  integrityBlock, integrityExitCode, withStrictTwin,
  // The per-method precision split (agentic never pooled with single).
  precisionByJudgeMethod,
  // The report's brain read, moved here (with the coverage helpers) to keep the report under its cap.
  readModelJudgments,
};
