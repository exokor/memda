'use strict';

// The `rules`, `report`, `plan` and `kappa` verb bodies. The dispatcher (bin/routing-evidence.js) keeps
// the argument grammar and the exit-code mapping; this module owns what each verb DOES. `kappa`
// is the one verb here that WRITES.
//
// Every verb opens its database READ-ONLY through the store (a missing routing table reads as
// "no studies recorded", never as an error) and reads its role floors/margins from the config reader
// (lib/routing-evidence/config.js). The rule itself is computed by the PURE
// packages/shared/routing-rule-compute.js — this module never re-derives a statistic and never authors rule text.
// It names no model, route or provider: every candidate value comes out of the imported
// rows, and the guide's placeholders are `<model-a>`-shaped.
//
// Zero network: nothing here (nor in the modules it requires) opens a socket, so `plan` prices a study
// offline.

const path = require('node:path');

const { getDataDir } = require('../../../lib/data-dir');
const { canonicalConditionKey, parseSecondGrades } = require('./study-format');
const store = require('./store');
const { readRoutingConfig } = require('./config');
const { computeRule, planStudy, DEFAULTS } = require('@memda/shared/routing-rule-compute');
const { cohensKappa, collapseFourWay, collapseRightVsNot, GRADES_4WAY, RIGHT_VS_NOT } = require('@memda/shared/routing-stats');

/** The fresh-install answer — printed by `rules` and `report`, exit 0. */
const NO_STUDIES = 'no studies recorded';

/** The bare-rate refusal, verbatim from the reviewer-side message. */
const NO_CONTROLS_MESSAGE = 'study has no control items: a reviewer study needs passing patches to measure false alarms';

const EXIT_OK = 0;
const EXIT_VALIDATION = 2;

/* ------------------------------------------------------------------ *
 * shared plumbing
 * ------------------------------------------------------------------ */

/** `--db` wins; otherwise the install's own `<dataDir>/core.db`. */
function resolveDbPath(parsed) {
  return parsed.db || path.join(getDataDir(), 'core.db');
}

/**
 * The config the CLI applies is the one that sits beside the database it reads (`<dataDir>` is the
 * install's own dir, and `--db` is that dir's `core.db` unless a caller points elsewhere).
 */
function configFor(dbPath) {
  return readRoutingConfig(path.dirname(path.resolve(dbPath)));
}

function writeWarnings(err, warnings) {
  for (const warning of warnings) err.write(`routing-evidence: warning: ${warning}\n`);
}

/** `k=v,k=v` → the canonical stored condition key (same canonicalisation the importer uses). */
function conditionKeyFromArg(text) {
  const map = {};
  for (const pair of String(text).split(',')) {
    if (pair === '') continue;
    const eq = pair.indexOf('=');
    if (eq <= 0) throw new TypeError(`--condition entries must look like k=v (got ${pair})`);
    map[pair.slice(0, eq)] = pair.slice(eq + 1);
  }
  return canonicalConditionKey(map);
}

/** A positive margin in (0, 0.5], or the role's configured default. */
function marginFor(parsed, roleConfig) {
  if (parsed.margin === undefined) return roleConfig.margin;
  const value = Number(parsed.margin);
  if (!(Number.isFinite(value) && value > 0 && value <= 0.5)) {
    throw new TypeError(`--margin must be a number in (0, 0.5] (got ${parsed.margin})`);
  }
  return value;
}

/** The measured-rule key (`routing/measured/<role>/<job>[/<condition>]`). */
function ruleKey(role, job, conditionKey) {
  return `routing/measured/${role}/${job}${conditionKey ? `/${conditionKey}` : ''}`;
}

/* ------------------------------------------------------------------ *
 * reading the store into computeRule's inputs
 * ------------------------------------------------------------------ */

/** Every measurement matching the axis filters, grouped by (role, job, condition) — insertion order. */
function groupRows(rows) {
  const groups = new Map();
  for (const row of rows) {
    const key = `${row.role}\u0000${row.job}\u0000${row.condition_key}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  return [...groups.values()];
}

/** The studies a group's rows belong to, id-sorted, as a map for O(1) lookup. */
function studiesById(db) {
  const map = new Map();
  for (const study of store.listStudies(db)) map.set(study.id, study);
  return map;
}

/**
 * The item labels of a group: one entry per item, drawn from every study that shares it. When two
 * studies disagree (an adjudicated `ok` in one, a screen `suspect` in another) the EXCLUDING quality
 * wins, so an item never silently returns to the metrics set.
 */
function labelsForGroup(db, group, studies) {
  const byItem = new Map();
  const studyIds = [...new Set(group.map((row) => row.study_id))].sort();
  for (const studyId of studyIds) {
    for (const label of store.listLabels(db, studyId)) {
      const prior = byItem.get(label.item_id);
      if (!prior || prior.label_quality === 'ok') {
        byItem.set(label.item_id, { item_id: label.item_id, truth: label.truth, label_quality: label.label_quality, reason: label.reason });
      }
    }
  }
  void studies;
  return [...byItem.values()];
}

/** The group's incumbent — the first study's own header value (all studies in a group agree on it). */
function incumbentForGroup(group, studies) {
  const ids = [...new Set(group.map((row) => row.study_id))].sort();
  for (const id of ids) {
    const study = studies.get(id);
    if (study) return { model: study.incumbent_model, route: study.incumbent_route || '' };
  }
  return { model: '', route: '' };
}

/** The grader evidence for a group: the study's κ (null until a second grader runs) and the
 *  number of graded findings (the guardrail's coverage denominator). */
function graderForGroup(group, studies) {
  const ids = [...new Set(group.map((row) => row.study_id))].sort();
  let kappa = null;
  let kappaN = 0;
  for (const id of ids) {
    const study = studies.get(id);
    if (!study) continue;
    try {
      const parsed = JSON.parse(study.grader_json);
      if (parsed && typeof parsed.kappa === 'number') kappa = parsed.kappa;
      if (parsed && Number.isInteger(parsed.kappa_n)) kappaN = parsed.kappa_n;
    } catch {
      /* expected: a study whose grader_json cannot be parsed carries no second-grader evidence */
    }
  }
  let gradedN = 0;
  for (const row of group) {
    for (const finding of parseFindings(row)) {
      if (finding && finding.grade !== null && finding.grade !== undefined) gradedN += 1;
    }
  }
  return { kappa, kappa_n: kappaN, graded_n: gradedN };
}

function parseFindings(row) {
  try {
    const parsed = JSON.parse(row.findings_json || '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    /* expected: an unreadable findings blob reads as "no graded findings", never a throw */
    return [];
  }
}

/** One stored measurement row → the computeRule row shape. */
function computeRow(row, truthByItem) {
  return {
    item: row.item_id,
    truth: truthByItem.get(row.item_id) || 'task',
    job: row.job,
    role: row.role,
    condition_key: row.condition_key,
    model: row.model,
    route: row.route || '',
    verdict: row.verdict,
    resolved: row.resolved === 1 ? true : row.resolved === 0 ? false : null,
    findings: parseFindings(row),
    cost_usd: row.cost_usd,
  };
}

/**
 * Compute one group's rule from the store: the rows, the labels, the incumbent and the margin.
 * @returns {{rule:object, rows:object[], labels:object[], computeRows:object[]}}
 */
function computeGroup(db, group, { studies, margin, roleConfig, launchShapes }) {
  const labels = labelsForGroup(db, group, studies);
  const truthByItem = new Map(labels.map((label) => [label.item_id, label.truth]));
  const computeRows = group.map((row) => computeRow(row, truthByItem));
  const rule = computeRule(computeRows, {
    role: group[0].role,
    job: group[0].job,
    conditionKey: group[0].condition_key || '',
    incumbent: incumbentForGroup(group, studies),
    labels,
    grader: graderForGroup(group, studies),
    config: { ...roleConfig, margin },
    launchShapes: launchShapes || [],
  });
  // The lead branch of computeRule is CELL-based and never reads the rows, so the object it returns
  // carries no job/condition_key of its own; the group the store selected still names them, and the
  // report line and the rule key must print them (never `undefined`).
  if (rule.job === undefined) rule.job = group[0].job;
  if (rule.condition_key === undefined) rule.condition_key = group[0].condition_key || '';
  return { rule, rows: group, labels, computeRows };
}

/** Every (role, job, condition) group the axis filters select, as computed rules. */
function computedGroups(db, { role, job, conditionKey, roleConfig, margin }) {
  const rows = store.listMeasurements(db, {
    role: role === undefined ? undefined : role,
    job: job === undefined ? undefined : job,
    conditionKey: conditionKey === undefined ? undefined : conditionKey,
  });
  const studies = studiesById(db);
  return groupRows(rows).map((group) => computeGroup(db, group, { studies, margin, roleConfig, launchShapes: [] }));
}

/* ------------------------------------------------------------------ *
 * presentation helpers
 * ------------------------------------------------------------------ */

/** The candidate carrying `model`/`route`, or null. */
function findCandidate(rule, ref) {
  if (!ref) return null;
  return (rule.candidates || []).find((cand) => cand.model === ref.model && (cand.route || '') === (ref.route || '')) || null;
}

/** `<usd>` to 4 dp, or `-`. */
function usdText(value) {
  return Number.isFinite(value) ? value.toFixed(4) : '-';
}

/** The cost ratio of `prefer` over `incumbent`, or `-` when prefer IS the incumbent (or unknown). */
function costRatioText(rule) {
  const prefer = rule.prefer;
  const incumbent = rule.incumbent;
  if (!prefer || !incumbent) return '-';
  if (prefer.model === incumbent.model && (prefer.route || '') === (incumbent.route || '')) return '-';
  const preferCand = findCandidate(rule, prefer);
  const incumbentCand = findCandidate(rule, incumbent);
  if (!preferCand || !incumbentCand || !Number.isFinite(preferCand.usd) || !Number.isFinite(incumbentCand.usd) || incumbentCand.usd === 0) return '-';
  return (preferCand.usd / incumbentCand.usd).toFixed(2);
}

/** `judgeable <n>/<needed or '-'>`. */
function judgeableText(rule) {
  const n = rule.judgeable ? rule.judgeable.n : 0;
  const needed = rule.needed && Number.isFinite(rule.needed.items) ? rule.needed.items : '-';
  return `judgeable ${n}/${needed}`;
}

/** `/<condition>` shown in a header; an empty key prints `(none)`. */
function conditionText(conditionKey) {
  return conditionKey || '(none)';
}

/** The candidates not dominated on (primary rate, mean usd) — the frontier, over every candidate. */
function frontierOf(candidates) {
  const scored = (candidates || []).map((cand) => {
    const primary = cand.metrics[cand.primaryId] || {};
    const rate = Number.isFinite(primary.rate) ? primary.rate : 0;
    const usd = Number.isFinite(cand.usd) ? cand.usd : Infinity;
    return { cand, rate, usd };
  });
  return scored.filter((a) => !scored.some((b) => b !== a
    && b.rate >= a.rate && b.usd <= a.usd && (b.rate > a.rate || b.usd < a.usd)))
    .sort((a, b) => a.usd - b.usd)
    .map((entry) => entry.cand);
}

/** A left-justified fixed-width table snippet (no colours). */
function formatTable(headers, rows) {
  const widths = headers.map((header, index) => Math.max(
    header.length,
    ...rows.map((row) => String(row[index] === undefined ? '' : row[index]).length),
  ));
  const line = (cells) => cells.map((cell, index) => String(cell === undefined ? '' : cell).padEnd(widths[index])).join('  ');
  return [line(headers), line(widths.map((width) => '-'.repeat(width))), ...rows.map(line)].join('\n');
}

/** One candidate's printable row for the report table. */
function candidateRow(cand) {
  const primary = cand.metrics[cand.primaryId] || {};
  const rb = cand.metrics.right_best_finding;
  const harmful = cand.metrics.harmful_finding_rate;
  const sdt = cand.metrics.sdt;
  const label = `${cand.model}${cand.derived ? ' (derived)' : ''}`;
  const harmfulText = harmful && !harmful.unmeasured && Number.isFinite(harmful.x)
    ? `${harmful.x}/${harmful.n} ${harmful.gate === 'gating' ? 'gating' : 'advisory'}${harmful.breached ? ' BREACH' : ''}`
    : 'unmeasured';
  const rightBestText = rb && !rb.unmeasured && Number.isFinite(rb.k) ? `${rb.k}/${rb.n}` : 'unmeasured';
  const bcText = Number.isFinite(primary.b) && Number.isFinite(primary.c) ? `${primary.b}/${primary.c}` : '-';
  return [
    label,
    Number.isFinite(primary.k) ? `${primary.k}/${primary.n}` : '-',
    sdt && Number.isFinite(sdt.dPrime) ? `${sdt.dPrime >= 0 ? '+' : ''}${sdt.dPrime.toFixed(2)}` : '-',
    rightBestText,
    harmfulText,
    usdText(cand.usd),
    bcText,
    Number.isFinite(primary.pNonInferior) ? primary.pNonInferior.toFixed(2) : '-',
    cand.state,
    (cand.reasons || []).join(',') || '-',
  ];
}

/** A rule → its printable report body (the tables, the excluded ledger and the frontier). */
function renderReport(group) {
  const { rule } = group;
  const lines = [];
  lines.push(`group: ${rule.role}  ${rule.job}  ${conditionText(rule.condition_key)}`);
  lines.push(`state: ${rule.state}`);
  lines.push(`key:   ${ruleKey(rule.role, rule.job, rule.condition_key)}`);
  lines.push(`text:  ${rule.text}`);
  const byTruth = rule.judgeable && rule.judgeable.byTruth ? rule.judgeable.byTruth : {};
  const truthText = Object.keys(byTruth).sort().map((truth) => `${truth}=${byTruth[truth]}`).join(', ') || '-';
  lines.push(`judgeable: ${rule.judgeable ? rule.judgeable.n : 0} (${truthText})`);
  if (rule.needed) {
    lines.push(`needed: ${rule.needed.items} items, stage 1 = ${rule.needed.stage1} (pd ${Number(rule.needed.pd).toFixed(4)})`);
  } else {
    lines.push('needed: -');
  }
  lines.push(`finding guardrails: ${rule.findingGates}`);

  lines.push('excluded items:');
  if ((rule.excluded || []).length) {
    for (const item of rule.excluded) lines.push(`  ${item.item_id}  ${item.reason}`);
  } else {
    lines.push('  (none)');
  }

  lines.push('candidates:');
  if ((rule.candidates || []).length) {
    const headers = ['candidate', 'correct', "d'", 'right-best', 'harmful', '$/review', 'b/c', 'P(NI)', 'state', 'reasons'];
    lines.push(formatTable(headers, rule.candidates.map(candidateRow)));
  } else {
    lines.push('  (none)');
  }

  const derived = (rule.candidates || []).filter((cand) => cand.derived);
  if (derived.length) {
    lines.push(`derived cascades: ${derived.length} scored; rows marked (derived) above carry launch_shape_missing unless a launch shape exists`);
  }

  lines.push('cost-vs-quality frontier (not dominated on correct vs $/review):');
  const frontier = frontierOf(rule.candidates);
  if (frontier.length) {
    for (const cand of frontier) {
      const primary = cand.metrics[cand.primaryId] || {};
      lines.push(`  ${cand.model}${cand.derived ? ' (derived)' : ''}  ${primary.k}/${primary.n}  ${usdText(cand.usd)}`);
    }
  } else {
    lines.push('  (none)');
  }
  return lines.join('\n');
}

/* ------------------------------------------------------------------ *
 * the verbs
 * ------------------------------------------------------------------ */

/** `rules [--role r] [--json]`. */
function runRules(parsed, out, err) {
  const dbPath = resolveDbPath(parsed);
  const { roles, warnings } = configFor(dbPath);
  writeWarnings(err, warnings);
  const role = parsed.role;
  if (role !== undefined && !roles[role]) throw new TypeError(`--role must be one of ${Object.keys(roles).join('|')}`);
  const roleConfig = role ? roles[role] : roles.reviewer;
  const margin = marginFor(parsed, roleConfig);

  const db = store.openStore(dbPath, { readonly: true });
  try {
    if (!store.hasRoutingTables(db) || store.listStudies(db).length === 0) {
      out.write(`${NO_STUDIES}\n`);
      return EXIT_OK;
    }
    const groups = computedGroups(db, { role, roleConfig, margin });
    if (!groups.length) {
      out.write(`${NO_STUDIES}\n`);
      return EXIT_OK;
    }
    if (parsed.json) {
      out.write(`${JSON.stringify(groups.map((group) => slimRule(group.rule)), null, 2)}\n`);
      return EXIT_OK;
    }
    for (const { rule } of groups) {
      const prefer = rule.prefer ? rule.prefer.model : '-';
      const incumbent = rule.incumbent ? rule.incumbent.model : '-';
      out.write(`${rule.state}  ${rule.role}  ${rule.job}  ${conditionText(rule.condition_key)}  ${incumbent} -> ${prefer}  ${judgeableText(rule)}  cost x${costRatioText(rule)}\n`);
    }
    return EXIT_OK;
  } finally {
    db.close();
  }
}

/** `report --role r [--job j] [--condition c] [--json]`. */
function runReport(parsed, out, err) {
  if (!parsed.role) throw new TypeError('--role is required');
  const dbPath = resolveDbPath(parsed);
  const { roles, warnings } = configFor(dbPath);
  writeWarnings(err, warnings);
  if (!roles[parsed.role]) throw new TypeError(`--role must be one of ${Object.keys(roles).join('|')}`);
  const roleConfig = roles[parsed.role];
  const margin = marginFor(parsed, roleConfig);
  const conditionKey = parsed.condition === undefined ? undefined : conditionKeyFromArg(parsed.condition);

  const db = store.openStore(dbPath, { readonly: true });
  try {
    if (!store.hasRoutingTables(db) || store.listStudies(db).length === 0) {
      out.write(`${NO_STUDIES}\n`);
      return EXIT_OK;
    }
    const groups = computedGroups(db, { role: parsed.role, job: parsed.job, conditionKey, roleConfig, margin });
    if (!groups.length) {
      out.write(`${NO_STUDIES}\n`);
      return EXIT_OK;
    }
    if (parsed.role === 'reviewer' && !groups.some((group) => controlCount(group) > 0)) {
      err.write(`routing-evidence: ${NO_CONTROLS_MESSAGE}\n`);
      return EXIT_VALIDATION;
    }
    if (parsed.json) {
      out.write(`${JSON.stringify(groups.map((group) => ({ ...slimRule(group.rule), frontier: frontierOf(group.rule.candidates).map((cand) => cand.model) })), null, 2)}\n`);
      return EXIT_OK;
    }
    out.write(`${groups.map(renderReport).join('\n\n')}\n`);
    return EXIT_OK;
  } finally {
    db.close();
  }
}

/** `plan --role r --job j --condition c --candidates m1,m2,… [--margin m] [--stage-share s] [--json]`. */
function runPlan(parsed, out, err) {
  if (!parsed.role) throw new TypeError('--role is required');
  if (!parsed.job) throw new TypeError('--job is required');
  if (parsed.condition === undefined) throw new TypeError('--condition is required');
  if (!parsed.candidates) throw new TypeError('--candidates is required');
  const candidates = String(parsed.candidates).split(',').map((name) => name.trim()).filter((name) => name !== '');
  if (!candidates.length) throw new TypeError('--candidates must name at least one candidate');

  const dbPath = resolveDbPath(parsed);
  const { roles, warnings } = configFor(dbPath);
  writeWarnings(err, warnings);
  if (!roles[parsed.role]) throw new TypeError(`--role must be one of ${Object.keys(roles).join('|')}`);
  const roleConfig = roles[parsed.role];
  const margin = marginFor(parsed, roleConfig);
  const stageShare = parsed.stageShare === undefined ? roleConfig.stageShare : Number(parsed.stageShare);
  if (!(Number.isFinite(stageShare) && stageShare > 0 && stageShare < 1)) {
    throw new TypeError(`--stage-share must be a number in (0, 1) (got ${parsed.stageShare})`);
  }
  const conditionKey = conditionKeyFromArg(parsed.condition);

  const db = store.openStore(dbPath, { readonly: true });
  try {
    if (!store.hasRoutingTables(db) || store.listStudies(db).length === 0) {
      out.write(`${NO_STUDIES}\n`);
      return EXIT_OK;
    }
    const groups = computedGroups(db, { role: parsed.role, job: parsed.job, conditionKey, roleConfig, margin });
    if (!groups.length) {
      out.write(`${NO_STUDIES}\n`);
      return EXIT_OK;
    }
    const group = groups[0];
    if (parsed.role === 'reviewer' && controlCount(group) === 0) {
      err.write(`routing-evidence: ${NO_CONTROLS_MESSAGE}\n`);
      return EXIT_VALIDATION;
    }
    const plan = planStudy({ rows: group.computeRows, labels: group.labels, candidates, margin, stageShare });
    if (parsed.json) {
      out.write(`${JSON.stringify(plan, null, 2)}\n`);
      return EXIT_OK;
    }
    out.write(renderPlan(parsed.role, group.rule, plan, roleConfig) + '\n');
    return EXIT_OK;
  } finally {
    db.close();
  }
}

/** Distinct items whose truth is `control` among the group's rows. */
function controlCount(group) {
  const controls = new Set();
  for (const label of group.labels) {
    if (label.truth === 'control') controls.add(label.item_id);
  }
  return controls.size;
}

/** The `plan` body: items, stage 1, the control requirement, the strata and the per-model cost. */
function renderPlan(role, rule, plan, roleConfig) {
  const lines = [];
  lines.push(`plan: ${role}  ${rule.job}  ${conditionText(rule.condition_key)}`);
  lines.push(`items needed: ${plan.items} (basis: ${plan.basis})`);
  lines.push(`stage 1: ${plan.stage1} items`);
  lines.push(`controls required: at least ${roleConfig.nMinPerClass} control item(s) among the sample (${role} floor)`);
  lines.push('strata:');
  for (const stratum of plan.strata) lines.push(`  ${stratum.job}  ${stratum.truth}  ${stratum.n}`);
  lines.push('cost:');
  for (const model of Object.keys(plan.costUsd)) {
    if (model === 'total') continue;
    lines.push(`  ${model}  ${usdText(plan.costUsd[model])}`);
  }
  lines.push(`  total  ${usdText(plan.costUsd.total)}`);
  return lines.join('\n');
}

/* ------------------------------------------------------------------ *
 * kappa — grader agreement
 * ------------------------------------------------------------------ */

/** The row's aggregate finding grade (its stored `best_grade`), or null when nothing was graded. */
function rowGrade(row) {
  return row.best_grade && row.best_grade !== 'none' ? row.best_grade : null;
}

/** How many graded findings one row carries — the unit `findingGateOf` counts as `graded_n`. */
function gradedFindingsInRow(row) {
  let n = 0;
  for (const finding of parseFindings(row)) {
    if (finding && finding.grade !== null && finding.grade !== undefined) n += 1;
  }
  return n;
}

/** One human-readable line for the `kappa` run. */
function renderKappa(summary) {
  const pct = summary.graded_n ? Math.round((summary.kappa_n / summary.graded_n) * 100) : 0;
  const fixed = (value) => (value === null ? 'null' : Number(value).toFixed(3));
  return `study ${summary.name}: kappa ${fixed(summary.kappa)} (right-vs-not, gating), ${fixed(summary.kappa_4way)} (4-way); pairs ${summary.pairs}; coverage ${summary.kappa_n}/${summary.graded_n} (${pct}%)`;
}

/**
 * `kappa --study <id|name> --second-grades <file.json> [--json]`: pair a
 * second blind grader's file with the study's own finding grades, compute Cohen's κ right-vs-not and
 * 4-way, and write `grader_json.kappa` (the gating value), `grader_json.kappa_4way` and
 * `grader_json.kappa_n`. REFUSES (exit 2, nothing written) when the paired second grades cover less
 * than `kappaSampleShare` (20%) of the study's graded findings — the same denominator `findingGateOf`
 * reads, so the stored coverage and the later gate agree.
 */
function runKappa(parsed, out) {
  if (!parsed.study) throw new TypeError('--study is required');
  if (!parsed.secondGrades) throw new TypeError('--second-grades is required');

  const dbPath = resolveDbPath(parsed);
  // The ONE write-capable read/write verb besides import/label: it updates routing_studies.grader_json.
  const db = store.openStore(dbPath);
  try {
    const study = store.getStudy(db, parsed.study);
    if (!study) throw new store.StoreError(`no study ${parsed.study}`, 'unknown_study');

    const { grades, refusals } = parseSecondGrades(parsed.secondGrades);
    if (refusals.length) {
      const detail = refusals.map((refusal) => `${refusal.file}:${refusal.line}: ${refusal.reason}`).join(', ');
      throw new store.StoreError(`second grades refused (${refusals.length} error(s)): ${detail}`, 'second_grades_refused');
    }

    // Index the study's rows by the same (item, model) key the second-grades file uses. A key reaching
    // two rows (two routes) is ambiguous — refused rather than silently pairing with one of them.
    const rows = store.listStudyMeasurements(db, study.id);
    const byRow = new Map();
    let gradedN = 0;
    for (const row of rows) {
      const key = `${row.item_id}\u0000${row.model}`;
      if (byRow.has(key)) throw new store.StoreError(`row ${row.item_id}/${row.model} is ambiguous in study ${study.name}`, 'ambiguous_row');
      byRow.set(key, row);
      gradedN += gradedFindingsInRow(row);
    }

    const pairs = [];
    let covered = 0;
    for (const second of grades) {
      const row = byRow.get(`${second.item}\u0000${second.model}`);
      if (!row) throw new store.StoreError(`no row ${second.item}/${second.model} in study ${study.name}`, 'unknown_row');
      const first = rowGrade(row);
      if (first === null) throw new store.StoreError(`row ${second.item}/${second.model} has no graded finding to compare`, 'not_graded');
      pairs.push({ a: first, b: second.grade });
      covered += gradedFindingsInRow(row);
    }

    if (gradedN === 0) throw new store.StoreError(`study ${study.name} has no graded findings`, 'no_graded_findings');
    if (covered / gradedN < DEFAULTS.kappaSampleShare) {
      const pct = Math.round(DEFAULTS.kappaSampleShare * 100);
      throw new store.StoreError(`second grades cover ${covered}/${gradedN} graded findings (< ${pct}%): nothing written`, 'insufficient_coverage');
    }

    const twoWay = cohensKappa(pairs.map((pair) => ({ a: collapseRightVsNot(pair.a), b: collapseRightVsNot(pair.b) })), { categories: RIGHT_VS_NOT });
    const fourWay = cohensKappa(pairs.map((pair) => ({ a: collapseFourWay(pair.a), b: collapseFourWay(pair.b) })), { categories: GRADES_4WAY });

    store.setGraderKappa(db, { studyId: study.id, kappa: twoWay.kappa, kappa4way: fourWay.kappa, kappaN: covered });
    const summary = {
      study: study.id,
      name: study.name,
      kappa: twoWay.kappa,
      kappa_4way: fourWay.kappa,
      kappa_n: covered,
      graded_n: gradedN,
      pairs: pairs.length,
    };
    if (parsed.json) {
      out.write(`${JSON.stringify(summary, null, 2)}\n`);
      return EXIT_OK;
    }
    out.write(`${renderKappa(summary)}\n`);
    return EXIT_OK;
  } finally {
    db.close();
  }
}

/* ------------------------------------------------------------------ *
 * the `--json` projection ("computeRule results without the bulky internals")
 * ------------------------------------------------------------------ */

function slimCandidate(cand) {
  const primary = cand.metrics[cand.primaryId] || {};
  const rb = cand.metrics.right_best_finding;
  const harmful = cand.metrics.harmful_finding_rate;
  const sdt = cand.metrics.sdt;
  return {
    model: cand.model,
    route: cand.route || '',
    derived: Boolean(cand.derived),
    kind: cand.kind || null,
    state: cand.state,
    usd: cand.usd,
    reasons: cand.reasons || [],
    primary: {
      k: primary.k,
      n: primary.n,
      rate: primary.rate,
      b: primary.b,
      c: primary.c,
      paired_n: primary.paired_n,
      pNonInferior: primary.pNonInferior,
      pInferior: primary.pInferior,
      unmeasured: Boolean(primary.unmeasured),
    },
    right_best_finding: rb
      ? { k: rb.k, n: rb.n, rate: rb.rate, pNonInferior: rb.pNonInferior, unmeasured: Boolean(rb.unmeasured) }
      : null,
    harmful_finding_rate: harmful
      ? { x: harmful.x, n: harmful.n, rate: harmful.rate, probWorse: harmful.probWorse, breached: Boolean(harmful.breached), gate: harmful.gate, unmeasured: Boolean(harmful.unmeasured) }
      : null,
    sdt: sdt ? { dPrime: sdt.dPrime, H: sdt.H, F: sdt.F, criterion: sdt.criterion } : null,
  };
}

function slimRule(rule) {
  return {
    key: ruleKey(rule.role, rule.job, rule.condition_key),
    role: rule.role,
    job: rule.job,
    condition_key: rule.condition_key,
    state: rule.state,
    prefer: rule.prefer,
    incumbent: rule.incumbent,
    excluded: rule.excluded || [],
    judgeable: rule.judgeable,
    needed: rule.needed,
    findingGates: rule.findingGates,
    reasons: rule.reasons || [],
    floorNeed: rule.floorNeed,
    text: rule.text,
    candidates: (rule.candidates || []).map(slimCandidate),
  };
}

module.exports = {
  NO_STUDIES,
  NO_CONTROLS_MESSAGE,
  resolveDbPath,
  conditionKeyFromArg,
  ruleKey,
  frontierOf,
  computedGroups,
  renderReport,
  renderKappa,
  runRules,
  runReport,
  runPlan,
  runKappa,
};
