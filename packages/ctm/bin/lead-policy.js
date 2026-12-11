#!/usr/bin/env node
'use strict';

// `explain` — a
// READ-ONLY CLI that renders the LEAD policy a lane with a given CELL would get, so the
// Staffing cell ("bugfix/judgement(ordering)/ordinary → strong lead [default]") can be checked against
// the code that actually decides it.
//
//   node packages/ctm/bin/lead-policy.js explain --work-type <t> [--judgement-kinds k1,k2]
//        [--recipe-ref <path>] [--recipe-ref-resolves <true|false>] [--scope-paths a,b]
//        [--protected-paths a,b] [--lane-class c] [--strong <model id>] [--economy <model id>]
//        [--pair-key <p_...>] [--rules-json <file>] [--model-tier auto|default|economy] [--json]
//
// THE DECISION IS NEVER RE-IMPLEMENTED. This file does two things and no more:
//   1. it turns the declared facts into the SAME policy input the create path builds — `natureOf` /
//      `riskOf` / `cellOf` (lib/lane-policy/lead-policy.js) then `buildLeadPolicy`
//      (lib/program/lane-review-level.js), which already fills the cell calibration from the rule list;
//   2. it hands that input to `recommendLaneModel` (lib/program/lane-model.js) and prints
//      `choice.policy`, plus whether the owner rule declined a would-be economy result.
// A test imports this module AND lib/program/lane-model.js and asserts the two answers are deep-equal,
// so the two can never drift.
//
// NO DATABASE. `buildLeadPolicy`'s only store read is the probation in-flight count; this CLI passes a
// null db, so the count is 0 and the output says `in_flight: "not read"`. Nothing is written, no file is
// opened for writing, and no CLI/id string is echoed: the output is aggregates and the two ROLE tokens.
//
// NAMING. Like every module under lib/lane-policy/, this file names no model, vendor or product: the two
// role models are whatever the caller passed on `--strong` / `--economy`.
//
// A second command, `roi`. It opens core.db READ-ONLY (through `bin/final-review-report.js`'s own
// helpers) and renders, per (pair_key, cell), the cost math and the verdict Memda's next fold would
// reach — both computed by the SHARED module `packages/shared/lead-policy-roi.js`, the same one the fold requires,
// so the number a human reads off the CLI is the decision the fold makes. Aggregates only: no
// ticket id, model id or session id is ever printed.

const fs = require('node:fs');
const path = require('node:path');

const { natureOf, riskOf, cellOf, JUDGEMENT_KINDS } = require('../lib/lane-policy/lead-policy');
const { resolveRolePair, PAIR_KEY_RE } = require('../lib/lane-policy/role-pair');
const { buildLeadPolicy, protectedGlobs } = require('../lib/program/lane-review-level');
const { recommendLaneModel, TOOLING_GLOBS } = require('../lib/program/lane-model');
const { WORK_TYPES } = require('../lib/lane-review/review-level');
// The ONE home of the cost math and the cell verdict — the same
// module Memda's daily fold requires, so this CLI's `roi` reading and the fold's move can never drift.
const { roiOf, cellVerdict, LEDGER_COUNT_COLUMNS, ledgerCountsOf, PROBE_COUNT_COLUMNS, probeCountsOf } = require('@memda/shared/lead-policy-roi');
// The read-only sqlite seam and the tolerant ledger reader — reused, never re-implemented (the brief's
// own instruction), so `roi` opens core.db exactly as `--by-cell` does (and never writes, never a live DB).
const { openIfPresent, readLaneOutcomeRows } = require('./final-review-report');
const { resolveDataDir } = require('./lead-scorecard');

class UsageError extends Error {}

/** The one harness the CLI speaks for — the fixtures' own, and the only one it accepts. */
const HARNESS = 'claude-code';
/** The class the auto path's gate is skipped for (Q1 is the legacy fallback, not a gate on this path). */
const DEFAULT_LANE_CLASS = '';
/** The route the declared economy role carries. The CLI has no route store; a routed (non-native)
 *  delegate default is what Q4 requires to be reachable. It is never printed. */
const DELEGATE_ROUTE = 'routed';
/** The TL fallback model when only `--pair-key` is given (the fallback's VALUE never reaches `policy`,
 *  so it is a placeholder, not a claim about any model). */
const FALLBACK_STRONG = 'explain-strong';
/** The three `--model-tier` values `recommendLaneModel` accepts. */
const MODEL_TIERS = Object.freeze(['auto', 'default', 'economy']);

function usage() {
  return [
    'usage: node bin/lead-policy.js explain --work-type <t> [--judgement-kinds k1,k2] [--recipe-ref <path>]',
    '                                            [--recipe-ref-resolves <true|false>] [--scope-paths a,b]',
    '                                            [--protected-paths a,b] [--lane-class c]',
    '                                            [--strong <model id>] [--economy <model id>] [--pair-key <p_...>]',
    '                                            [--rules-json <file>] [--model-tier auto|default|economy] [--json]',
    '  --work-type <t>         the lane\'s declared work_type (required)',
    '  --judgement-kinds a,b   declared judgement kinds (one of ' + JUDGEMENT_KINDS.join(', ') + ')',
    '  --recipe-ref <path>     a declared recipe_ref (a tracked repo path)',
    '  --recipe-ref-resolves <true|false>  whether recipe_ref resolves; default true when --recipe-ref is given',
    '  --scope-paths a,b       the repo-relative paths this lane will write',
    '  --protected-paths a,b   the charter\'s own protected globs (the deny list is always added)',
    '  --lane-class c          the lane class (e.g. risky → a protected cell)',
    '  --strong <model id>     the strong role (also the TL staffing default); required unless --pair-key is given',
    '  --economy <model id>    the economy role; absent ⇒ a degenerate (single-model) pair',
    '  --pair-key <p_...>      use this pair key verbatim instead of deriving it from the two roles',
    '  --rules-json <file>     a routing-rules list (array, or {rules:[...]}) as Memda\'s recall returns it',
    '  --model-tier <t>        auto (default) | default | economy',
    '  --json                  print the decision as JSON instead of the one-line form',
    '',
    'Read-only: no database, no clock, no file write. The decision is recommendLaneModel\'s own.',
    '',
    'usage: node bin/lead-policy.js roi [--data-dir <dir>] [--program <id>] [--since <ISO>]',
    '                                   [--rules-json <file>] [--json]',
    '  --data-dir <dir>        the CTM data dir holding core.db (default: the resolved data dir)',
    '  --program <id>          narrow to one program (through program_lanes.program_id)',
    '  --since <ISO>           floor the ledger on ended_at',
    '  --rules-json <file>     the routing-rules list, so each cell prints the state it now holds',
    '  --json                  print the table as JSON instead of the text form',
    '  roi renders the per-(pair, cell) ROI table: n (economy/strong), economy mean cost, strong',
    '  baseline + source, savings per lane, bad rate, break-even b + source, the verdict (`cellVerdict`)',
    '  and the state the rules file holds, plus the ledger/receipt counts (ledger sources/',
    '  invalid, doubts total/open/real-gap, unlisted reasoning, note-test conflicts, receipt',
    '  introduced/unmeasured) and the probe/refusal counts (probe calls, receipts cited,',
    '  decisive unchecked, unchecked-decisive refusals, RC unchecked-only, evidence downgraded). They',
    '  are measurement only — never a routing input. Aggregates only: no ticket id, model id or session id.',
  ].join('\n');
}

/** Split a comma list, trimming and dropping blanks. `''`/absent → []. */
function splitList(value) {
  if (Array.isArray(value)) return value.slice();
  if (typeof value !== 'string') return [];
  return value.split(',').map((entry) => entry.trim()).filter(Boolean);
}

function parseBool(value, flag) {
  const text = String(value).trim().toLowerCase();
  if (text === 'true' || text === '1') return true;
  if (text === 'false' || text === '0') return false;
  throw new UsageError(`${flag} needs true or false`);
}

/** Parse the argv (the leading `explain` token included). Throws `UsageError`; `--help` sets `help`. */
function parseArgs(argv) {
  const parsed = {
    command: null, help: false, json: false,
    workType: null, judgementKinds: [], recipeRef: null, recipeRefResolves: null,
    scopePaths: [], protectedPaths: [], laneClass: null,
    strong: null, economy: null, pairKey: null,
    rulesJson: null, modelTier: 'auto',
    dataDir: null, program: null, since: null,
  };
  const list = Array.isArray(argv) ? argv.slice() : [];
  const command = list.shift();
  if (command === undefined || command === '--help' || command === '-h') { parsed.help = true; return parsed; }
  parsed.command = command;
  const valued = ['--work-type', '--judgement-kinds', '--recipe-ref', '--scope-paths', '--protected-paths',
    '--lane-class', '--strong', '--economy', '--pair-key', '--rules-json', '--model-tier',
    '--data-dir', '--program', '--since'];
  for (let i = 0; i < list.length; i += 1) {
    const arg = list[i];
    if (arg === '--help' || arg === '-h') { parsed.help = true; continue; }
    if (arg === '--json') { parsed.json = true; continue; }
    if (arg === '--recipe-ref-resolves') {
      const next = list[i + 1];
      if (next !== undefined && /^(true|false|0|1)$/i.test(next)) { parsed.recipeRefResolves = parseBool(next, arg); i += 1; }
      else parsed.recipeRefResolves = true;
      continue;
    }
    if (arg.startsWith('--recipe-ref-resolves=')) {
      parsed.recipeRefResolves = parseBool(arg.slice('--recipe-ref-resolves='.length), '--recipe-ref-resolves');
      continue;
    }
    if (valued.includes(arg)) {
      const value = list[i + 1];
      if (value === undefined || value.startsWith('--')) throw new UsageError(`${arg} needs a value`);
      i += 1;
      if (arg === '--work-type') parsed.workType = value;
      else if (arg === '--judgement-kinds') parsed.judgementKinds = splitList(value);
      else if (arg === '--recipe-ref') parsed.recipeRef = value;
      else if (arg === '--scope-paths') parsed.scopePaths = splitList(value);
      else if (arg === '--protected-paths') parsed.protectedPaths = splitList(value);
      else if (arg === '--lane-class') parsed.laneClass = value;
      else if (arg === '--strong') parsed.strong = value;
      else if (arg === '--economy') parsed.economy = value;
      else if (arg === '--pair-key') parsed.pairKey = value;
      else if (arg === '--rules-json') parsed.rulesJson = value;
      else if (arg === '--data-dir') parsed.dataDir = value;
      else if (arg === '--program') parsed.program = value;
      else if (arg === '--since') parsed.since = value;
      else parsed.modelTier = value;
      continue;
    }
    throw new UsageError(`unknown option ${arg}`);
  }
  return parsed;
}

/** Read + parse `--rules-json`, accepting a bare array or `{rules:[...]}`. Absent/unreadable → []. */
function readRules(filePath) {
  if (!filePath) return [];
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (error) {
    throw new UsageError(`cannot read JSON ${filePath}: ${(error && error.message) || error}`);
  }
  if (Array.isArray(raw)) return raw;
  if (raw && typeof raw === 'object' && Array.isArray(raw.rules)) return raw.rules;
  return [];
}

/** The staffing deps `recommendLaneModel`'s `defaultChoice` reads — an in-memory row, no store. */
function explainDeps(parsed) {
  const strongModel = parsed.strong || parsed.economy || FALLBACK_STRONG;
  const staffing = {
    v: 1, em: {},
    tl: { [HARNESS]: { model: strongModel, effort: null } },
    placement: { prefer_not: [] }, set_by: [],
  };
  return {
    getSetting: (key, fallback) => (key === 'staffing_defaults' ? staffing : fallback),
    listModelOptions: async () => [],
  };
}

/**
 * Build the EXACT args `recommendLaneModel` receives, the same way the create path does — the
 * cell from `natureOf`/`riskOf`/`cellOf`, the policy input from `buildLeadPolicy` (calibration already
 * filled from the rule list), and the eligibility facts a real lane carries.
 *
 * `explore` is forced off: exploration is a per-lane random draw, and `explain` renders the
 * deterministic (non-exploration) decision.
 *
 * @param {object} parsed `parseArgs`'s answer
 * @returns {{args:object, deps:object, rolePair:object, cell:object}}
 */
function buildExplainInput(parsed) {
  const workType = parsed.workType;
  const nature = natureOf({
    workType,
    judgementKinds: parsed.judgementKinds,
    recipeRef: parsed.recipeRef,
    recipeRefResolves: parsed.recipeRef ? parsed.recipeRefResolves !== false : false,
  });
  const protectedGlobList = protectedGlobs(parsed.protectedPaths, {});
  const { risk } = riskOf({
    workType, laneClass: parsed.laneClass, scopePaths: parsed.scopePaths,
    protectedGlobs: protectedGlobList, toolingGlobs: TOOLING_GLOBS,
  });
  const cell = cellOf({ workType, nature: nature.nature, risk });
  const cellObject = { cell, workType, nature: nature.nature, risk };
  const rules = readRules(parsed.rulesJson);
  const rolePair = parsed.pairKey
    ? { strong: null, economy: null, pairKey: parsed.pairKey, degenerate: false }
    : resolveRolePair({
      strong: parsed.strong ? { model: parsed.strong } : null,
      economy: parsed.economy ? { model: parsed.economy } : null,
    });
  const ruleArgs = {
    laneClass: parsed.laneClass, scopePaths: parsed.scopePaths,
    protectedPaths: parsed.protectedPaths, policy: {}, rules,
  };
  const leadPolicy = {
    ...buildLeadPolicy({ cell: cellObject, rolePair, ruleArgs, db: null }),
    explore: false,
  };
  const args = {
    harness: HARNESS,
    laneClass: parsed.laneClass || undefined,
    scopePaths: parsed.scopePaths,
    protectedPaths: parsed.protectedPaths,
    // The create door's scope_paths_required refusal is a declaration rule for a real lane; `explain`
    // renders the LEAD decision for a declared cell, so an absent --scope-paths is not re-refused here.
    scopePathsRequired: false,
    rulings: [],
    policy: {},
    delegateDefault: parsed.economy ? { model: parsed.economy, route: DELEGATE_ROUTE } : null,
    modelTier: parsed.modelTier,
    rules,
    leadPolicy,
  };
  return { args, deps: explainDeps(parsed), rolePair, cell: cellObject };
}

/** The role basis + review for the one-line form: `economy · L1` or `strong`. */
function reviewSuffix(policy) {
  if (!policy || policy.lead !== 'economy') return '';
  return policy.review ? ` · ${policy.review}` : '';
}

/** The evidence tail the one-liner shows, or '' when there is no calibration to point at. */
function evidenceSuffix(policy) {
  if (!policy) return '';
  const e = policy.evidence || {};
  if (!e.n && !e.bad && e.bound === null) return '';
  const bound = e.bound === null || e.bound === undefined ? 'n/a' : Number(e.bound).toFixed(4);
  return ` basis n=${e.n} bad=${e.bad} bound=${bound} b=${Number(e.breakeven).toFixed(2)}`;
}

/** One explain run: build the input, call the recommender, and answer the printable object. */
async function explain(parsed) {
  const { args, deps, rolePair, cell } = buildExplainInput(parsed);
  const choice = await recommendLaneModel(args, deps);
  const policy = choice && choice.policy ? choice.policy : null;
  const declinedReason = choice && choice.auto_economy_declined !== undefined ? choice.auto_economy_declined : null;
  return {
    work_type: cell.workType,
    nature: cell.nature,
    risk: cell.risk,
    cell: cell.cell,
    pair_key: rolePair.pairKey,
    lead: policy ? policy.lead : null,
    basis: policy ? policy.basis : null,
    policy,
    declined_by_owner_rule: declinedReason !== null,
    decline_reason: declinedReason,
    eligibility: (choice && choice.signal) || null,
    refusals: (choice && Array.isArray(choice.refusals)) ? choice.refusals : [],
    // The probation in-flight count needs a live store, which this read-only CLI never opens.
    in_flight: 'not read',
  };
}

/** The one-line form: `<cell> → <lead> lead[ · Lx][ basis n=.. bad=.. bound=.. b=..]`. */
function renderLine(result) {
  const lead = result.policy ? `${result.policy.lead} lead${reviewSuffix(result.policy)}` : 'no lead (gate refused)';
  const declined = result.declined_by_owner_rule ? ' [auto → strong: owner rule]' : '';
  const refusals = result.refusals.length ? ` refusals ${result.refusals.join(',')}` : '';
  return `${result.cell} → ${lead}${evidenceSuffix(result.policy)}${declined}${refusals}`;
}

/* ----------------------------------------------------------------------------------------------
 * `roi` — the per-(pair, cell) cost table and cell verdict.
 * -------------------------------------------------------------------------------------------- */

/** The rule-key prefix the fold writes a cell rule under (`packages/agent/memory/routing-rules.js`). */
const CELL_KEY_PREFIX = 'routing/cell/';
/** A row with no usable `pair_key`/`cell` lands here so totals reconcile. */
const ROI_UNRECORDED = '(unrecorded)';
/** The totals row's own label (never a real pair/cell value). */
const ROI_TOTAL = 'TOTAL';
/** The value `state` prints when `--rules-json` names no rule for the cell. */
const ROI_STATE_UNKNOWN = 'unknown';

/**
 * The `routing/cell/<pair>/<cell>` key → the state that rule currently holds, from the `--rules-json`
 * list (Memda's recall shape: each rule carries `key` + `verdict`). First match wins; a rule with no
 * usable verdict maps to null (its cell prints `unknown`).
 */
function ruleStateMap(rules) {
  const map = new Map();
  for (const rule of Array.isArray(rules) ? rules : []) {
    if (!rule || typeof rule.key !== 'string' || !rule.key) continue;
    if (map.has(rule.key)) continue;
    const verdict = typeof rule.verdict === 'string' && rule.verdict.trim() ? rule.verdict.trim() : null;
    map.set(rule.key, verdict);
  }
  return map;
}

/**
 * ONE table row (a (pair, cell) group, or the totals row) — the ROI math (`roiOf`) plus the verdict the
 * next fold would reach (`cellVerdict`), over the group's own rows. `current` is the state the rule
 * already holds, when the rules list names one, so the verdict is the transition the fold would make.
 * Aggregates only: nothing here reads a ticket/model/session id.
 *
 * @param {string} pairKey the group's `pair_key` (or `ROI_UNRECORDED`/`ROI_TOTAL`)
 * @param {string} cell the group's `cell` (or `ROI_UNRECORDED`/`ROI_TOTAL`)
 * @param {object[]} rows the group's ledger rows
 * @param {Map<string,?string>} stateByKey the rules list's `key → verdict`
 * @param {boolean} [isTotal] the totals row carries no single-cell verdict
 * @returns {object}
 */
function roiRow(pairKey, cell, rows, stateByKey, isTotal = false) {
  const list = Array.isArray(rows) ? rows : [];
  const roi = roiOf(list);
  const state = stateByKey.get(`${CELL_KEY_PREFIX}${pairKey}/${cell}`) || null;
  const current = state ? { state } : null;
  const verdict = isTotal ? null : cellVerdict(list, current).state;
  return {
    pair_key: pairKey,
    cell,
    // `n` is EVERY ledger row in the group, so the per-row n values always sum to the totals n == the
    // in-scope ledger row count; the economy/strong split is `roiOf`'s own population.
    n: list.length,
    n_economy: roi.n_econ,
    n_strong: roi.n_strong,
    econ_mean: roi.econ_mean,
    strong_baseline: roi.strong_baseline,
    baseline_source: roi.baseline_source,
    savings_per_lane: roi.savings_per_lane,
    bad: roi.bad,
    bad_rate: roi.bad_rate,
    b: roi.b,
    b_source: roi.b_source,
    verdict,
    state: state || ROI_STATE_UNKNOWN,
    // The nine ledger/receipt counts, summed over the group's rows (NULL when no
    // row measured one). A reading aid ONLY — it changes no ROI arithmetic, verdict, demotion or cell key.
    ...ledgerCountsOf(list),
    // The six probe/refusal counts, summed the same way. A reading aid ONLY —
    // these columns are NEVER a routing input (the cell key, verdict, demotion and arithmetic are above).
    ...probeCountsOf(list),
  };
}

/**
 * Attach the fifteen outcome count columns to the ledger rows the
 * ROI reads.
 *
 * WHY HERE. `readLaneOutcomeRows` (bin/final-review-report.js) is TOLERANT — a column the schema predates
 * reads as NULL — but its column list is fixed, so the columns it does not name are absent from its rows.
 * `lead-policy.js` owns the ROI read, so it does the one extra TOLERANT read itself: the columns are
 * selected only when `PRAGMA table_info` lists them, keyed by `ticket_id`, and a missing table/column
 * leaves the rows exactly as `readLaneOutcomeRows` returned them. Never throws (a read fault is REPORTED).
 */
function attachCountColumns(coreDb, rows) {
  const list = Array.isArray(rows) ? rows : [];
  if (!coreDb || !list.length) return list;
  try {
    const present = new Set(coreDb.prepare('PRAGMA table_info(program_lane_outcomes)').all().map((row) => String(row.name)));
    const names = ['ticket_id',
      ...LEDGER_COUNT_COLUMNS.filter((column) => present.has(column)),
      ...PROBE_COUNT_COLUMNS.filter((column) => present.has(column))];
    if (names.length <= 1) return list;
    const extra = new Map(coreDb.prepare(`SELECT ${names.join(', ')} FROM program_lane_outcomes`).all()
      .map((row) => [String(row.ticket_id), row]));
    return list.map((row) => ({ ...row, ...(extra.get(String(row && row.ticket_id)) || {}) }));
  } catch (error) {
    // REPORT: the counts are a reading aid; a failed read must leave the ROI table otherwise intact.
    console.warn(`[lead-policy] could not read the outcome count columns: ${error && error.message}`);
    return list;
  }
}

/**
 * Fold the in-scope ledger rows into one ROI row per (`pair_key`, `cell`) plus a totals row. A
 * row whose `pair_key` OR `cell` is blank lands in the single `(unrecorded)` bucket, so Σ n equals the
 * totals n equals the in-scope ledger row count. PURE — no I/O, no clock, no database.
 *
 * @param {object[]} rows `program_lane_outcomes` rows
 * @param {{rules?:object[]}} [options] `rules` is Memda's routing-rules list (for each cell's state)
 * @returns {{rows:object[], totals:object}}
 */
function roiTable(rows, { rules = [] } = {}) {
  const list = Array.isArray(rows) ? rows : [];
  const stateByKey = ruleStateMap(rules);
  const buckets = new Map();
  const bucketFor = (pairKey, cell) => {
    const key = `${pairKey}\u0000${cell}`;
    if (!buckets.has(key)) buckets.set(key, { pairKey, cell, rows: [] });
    return buckets.get(key);
  };
  for (const row of list) {
    const pairKey = row && typeof row.pair_key === 'string' && row.pair_key.trim() ? row.pair_key.trim() : null;
    const cell = row && typeof row.cell === 'string' && row.cell.trim() ? row.cell.trim() : null;
    if (pairKey && cell) bucketFor(pairKey, cell).rows.push(row);
    else bucketFor(ROI_UNRECORDED, ROI_UNRECORDED).rows.push(row);
  }
  const outRows = [...buckets.values()]
    .sort((a, b) => {
      const aUn = a.pairKey === ROI_UNRECORDED && a.cell === ROI_UNRECORDED;
      const bUn = b.pairKey === ROI_UNRECORDED && b.cell === ROI_UNRECORDED;
      if (aUn !== bUn) return aUn ? 1 : -1;
      if (a.pairKey !== b.pairKey) return a.pairKey < b.pairKey ? -1 : 1;
      if (a.cell !== b.cell) return a.cell < b.cell ? -1 : 1;
      return 0;
    })
    .map((group) => roiRow(group.pairKey, group.cell, group.rows, stateByKey));
  return { rows: outRows, totals: roiRow(ROI_TOTAL, ROI_TOTAL, list, stateByKey, true) };
}

/** Read the in-scope ledger rows from core.db READ-ONLY (the `--by-cell` seam), then fold them. */
function collectRoi(parsed) {
  const dataDir = resolveDataDir(parsed.dataDir);
  const coreDb = openIfPresent(path.join(dataDir, 'core.db'));
  try {
    const rows = readLaneOutcomeRows(coreDb, { program: parsed.program || null, since: parsed.since || null });
    // Attach the outcome count columns the tolerant reader above does not name.
    return roiTable(attachCountColumns(coreDb, rows), { rules: readRules(parsed.rulesJson) });
  } finally {
    if (coreDb) { try { coreDb.close(); } catch { /* expected: closing a handle that failed to open */ } }
  }
}

/** Fixed-width padding, exactly like `lib/lane-policy/cell-report.js#pad`. */
function padCell(value, width) {
  const str = value === null || value === undefined ? 'n/a' : String(value);
  return str.length >= width ? `${str} ` : str.padEnd(width);
}

/** A number/rate at 4 decimals, or `n/a`; a rate is shown at 3 decimals. */
function showNum(value) {
  if (value === null || value === undefined) return 'n/a';
  return typeof value === 'number' ? value.toFixed(4) : String(value);
}

/** The human table: one line per (pair, cell), then the totals row. Aggregates only. */
function renderRoiText(report) {
  const source = report && typeof report === 'object' ? report : { rows: [], totals: null };
  const columns = [
    ['pair_key', 16], ['cell', 28], ['n', 5], ['econ', 5], ['strong', 7], ['econ_mean', 10],
    ['baseline', 10], ['base_src', 9], ['saves', 9], ['badrate', 9], ['b', 8], ['b_src', 8],
    ['verdict', 11], ['state', 11],
    // The nine ledger/receipt counts, printed after the existing columns.
    ['ledg_src', 9], ['ledg_bad', 9], ['dbt_tot', 8], ['dbt_open', 9], ['dbt_gap', 8],
    ['rsn_unl', 8], ['conflicts', 10], ['rcpt_intr', 10], ['rcpt_unm', 9],
    // The six probe/refusal counts, printed after the ledger columns.
    ['probes', 8], ['pr_cited', 9], ['dec_unck', 9], ['refusals', 10], ['rc_unc', 8], ['downgr', 8],
  ];
  const lines = ['ROI report (pair_key x cell)'];
  lines.push(columns.map(([name, width]) => padCell(name, width)).join('').trimEnd());
  const rowLine = (row) => [
    padCell(row.pair_key, 16), padCell(row.cell, 28), padCell(row.n, 5), padCell(row.n_economy, 5),
    padCell(row.n_strong, 7), padCell(showNum(row.econ_mean), 10), padCell(showNum(row.strong_baseline), 10),
    padCell(row.baseline_source, 9), padCell(showNum(row.savings_per_lane), 9), padCell(showNum(row.bad_rate), 9),
    padCell(showNum(row.b), 8), padCell(row.b_source, 8), padCell(row.verdict, 11), padCell(row.state, 11),
    // The nine counts — counts, so the plain integer form (showNum renders `n/a` for null).
    padCell(row.ledger_sources, 9), padCell(row.ledger_invalid, 9), padCell(row.doubts_total, 8),
    padCell(row.doubts_open, 9), padCell(row.doubts_real_gap, 8), padCell(row.reasoning_unlisted, 8),
    padCell(row.note_test_conflicts, 10), padCell(row.receipt_introduced, 10), padCell(row.receipt_unmeasured, 9),
    // The six probe/refusal counts — plain integers (`n/a` for a NULL, never 0).
    padCell(row.probe_calls, 8), padCell(row.probe_receipts_cited, 9), padCell(row.decisive_unchecked, 9),
    padCell(row.unchecked_decisive_refusals, 10), padCell(row.rc_unchecked_only, 8), padCell(row.evidence_downgraded, 8),
  ].join('').trimEnd();
  for (const row of source.rows) lines.push(rowLine(row));
  if (source.totals) lines.push(rowLine(source.totals));
  lines.push('aggregates only — no ticket id, model id or session id is printed.');
  return lines.join('\n');
}

/** Run one `roi` command: collect the table and print it (JSON or text). Exit codes match `explain`. */
function runRoi(parsed, out, err) {
  let report;
  try {
    report = collectRoi(parsed);
  } catch (error) {
    if (error instanceof UsageError) { err.write(`lead-policy: ${error.message}\n${usage()}\n`); return 2; }
    // REPORT: an unexpected failure is reported to stderr and answered with exit 1 (never a write)
    err.write(`lead-policy: ${error && error.stack ? error.stack : error}\n`);
    return 1;
  }
  if (parsed.json) out.write(`${JSON.stringify(report, null, 2)}\n`);
  else out.write(`${renderRoiText(report)}\n`);
  return 0;
}

/**
 * The CLI entry. `out`/`err` default to the process streams so a test can run it in-process.
 * @param {string[]} argv
 * @param {{out?:{write:Function}, err?:{write:Function}}} [io]
 * @returns {Promise<number>} the exit code (0 ok, 2 usage error, 1 unexpected failure)
 */
async function main(argv, io = {}) {
  const out = io.out || process.stdout;
  const err = io.err || process.stderr;
  let parsed;
  try {
    parsed = parseArgs(argv || []);
  } catch (error) {
    if (error instanceof UsageError) { err.write(`lead-policy: ${error.message}\n${usage()}\n`); return 2; }
    throw error;
  }
  if (parsed.help) { out.write(`${usage()}\n`); return 0; }
  if (parsed.command === 'roi') return runRoi(parsed, out, err);
  try {
    if (parsed.command !== 'explain') throw new UsageError(`unknown command ${parsed.command}`);
    if (!parsed.workType) throw new UsageError('--work-type is required');
    if (!WORK_TYPES.includes(parsed.workType)) throw new UsageError(`unknown work_type: ${parsed.workType}`);
    const unknownKinds = parsed.judgementKinds.filter((kind) => !JUDGEMENT_KINDS.includes(kind));
    if (unknownKinds.length) throw new UsageError(`unknown judgement_kind: ${unknownKinds.join(', ')}`);
    if (!MODEL_TIERS.includes(parsed.modelTier)) throw new UsageError(`--model-tier must be one of ${MODEL_TIERS.join('|')}`);
    if (!parsed.strong && !parsed.pairKey) throw new UsageError('--strong is required (or --pair-key)');
    if (parsed.pairKey && !PAIR_KEY_RE.test(parsed.pairKey)) throw new UsageError(`--pair-key must look like ${PAIR_KEY_RE}`);
    const result = await explain(parsed);
    if (parsed.json) out.write(`${JSON.stringify(result, null, 2)}\n`);
    else out.write(`${renderLine(result)}\n`);
    return 0;
  } catch (error) {
    if (error instanceof UsageError || error instanceof TypeError) {
      err.write(`lead-policy: ${(error && error.message) || error}\n${usage()}\n`);
      return 2;
    }
    // REPORT: an unexpected failure is reported to stderr and answered with exit 1 (never a write)
    err.write(`lead-policy: ${error && error.stack ? error.stack : error}\n`);
    return 1;
  }
}

module.exports = {
  main,
  parseArgs,
  buildExplainInput,
  explain,
  renderLine,
  readRules,
  splitList,
  usage,
  UsageError,
  HARNESS,
  // The `roi` command — the pure table fold, the read-only collector, the renderer.
  roiTable,
  collectRoi,
  renderRoiText,
  ruleStateMap,
  ROI_UNRECORDED,
  ROI_TOTAL,
  ROI_STATE_UNKNOWN,
};

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (error) => {
    process.stderr.write(`lead-policy: ${error && error.stack ? error.stack : error}\n`);
    process.exitCode = 1;
  });
}
