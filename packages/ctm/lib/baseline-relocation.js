'use strict';

// Shared `--relocate-baseline <source=destination,...>` implementation (lives under packages/ctm/lib/ because the CTM lint scripts that load it ship in the create-memda payload, whose runtime closure admits only contained files) for the count-keyed
// ratchet lints. Extracted verbatim-in-behaviour from tools/silent-catch-lint.js so the
// splitter's `apply --ledgers` can hand every count ledger the same flag with the same
// semantics: the source row's ceiling FOLLOWS the code into the destination files, and the
// cohort total may never grow.
//
// Normal form used by every function here: a **counts table** is `{ [relPath]: { [rule]: number } }`.
// A lint converts its own baseline schema into a table, calls these helpers, and converts back;
// the lint keeps its own file schema, only the cohort arithmetic is shared.
//
//   `relocations` rows are `{ source, destinations: string[], ceilings: { [rule]: number } }` —
//   the recorded cohort budget, checked on every later run.
//
// No new dependency: node builtins only.

// The one failure every lint shares when a relocation is asked for a source its baseline no longer
// holds — i.e. the relocation already ran. Callers that re-run a pass (an idempotency check, a
// re-derivation by `split-file verify`) use isMissingSource() to recognise it instead of matching a
// lint-specific message.
const MISSING_SOURCE = 'source is absent from baseline';

function isMissingSource(message) {
  return String(message || '').includes(MISSING_SOURCE);
}

function parseRelocationSpecification(specification) {
  const separator = String(specification || '').indexOf('=');
  if (separator <= 0) throw new Error('relocation requires <source=destination,...>');
  const source = specification.slice(0, separator).trim().replace(/\/$/, '');
  const destinations = specification.slice(separator + 1).split(',')
    .map((value) => value.trim().replace(/\/$/, ''))
    .filter(Boolean);
  if (!source || !destinations.length) throw new Error('relocation requires <source=destination,...>');
  return { source, destinations };
}

// A relocation already recorded in a baseline may be handed back in either spelling.
function normalizeRelocation(specification) {
  if (specification && typeof specification === 'object') {
    const source = String(specification.source || '').replace(/\/$/, '');
    const destinations = (specification.destinations || []).map((value) => String(value).replace(/\/$/, '')).filter(Boolean);
    if (!source || !destinations.length) throw new Error('relocation requires <source=destination,...>');
    return { ...specification, source, destinations };
  }
  return parseRelocationSpecification(specification);
}

function relocationContains(relocation, rel) {
  return rel === relocation.source
    || relocation.destinations.some((prefix) => rel === prefix || rel.startsWith(`${prefix}/`));
}

function ruleKeys(...tables) {
  const keys = new Set();
  for (const table of tables) {
    for (const counts of Object.values(table || {})) {
      for (const [rule, value] of Object.entries(counts || {})) {
        if (Number(value)) keys.add(rule);
      }
    }
  }
  return [...keys].sort();
}

// Every rule a relocation row knows about, so a ceiling of zero is still a ceiling.
function relocationRules(relocation) {
  return ruleKeys({ _: relocation.ceilings || {} });
}

function relocationTotals(table, relocation) {
  const totals = {};
  for (const rule of relocationRules(relocation)) totals[rule] = 0;
  for (const [rel, counts] of Object.entries(table || {})) {
    if (!relocationContains(relocation, rel)) continue;
    for (const [rule, value] of Object.entries(counts || {})) {
      const number = Number(value) || 0;
      if (!number) continue;
      totals[rule] = (totals[rule] || 0) + number;
    }
  }
  return totals;
}

// Every recorded relocation whose cohort total in `table` exceeds its recorded ceiling.
function relocationViolations(table, relocations) {
  const failures = [];
  for (const relocation of relocations || []) {
    const normalized = normalizeRelocation(relocation);
    const totals = relocationTotals(table, normalized);
    for (const rule of ruleKeys({ _: normalized.ceilings || {} }, { _: totals })) {
      const allowed = Number(normalized.ceilings?.[rule]) || 0;
      const current = Number(totals[rule]) || 0;
      if (current > allowed) {
        failures.push(`relocation ${normalized.source}: ${rule} cohort count ${current} exceeds ceiling ${allowed}`);
      }
    }
  }
  return failures;
}

// Sum the recorded ceilings of every baseline row inside the cohort (source + destinations).
function relocationCeilings(baselineTable, relocation) {
  const ceilings = {};
  for (const [rel, counts] of Object.entries(baselineTable || {})) {
    if (!relocationContains(relocation, rel)) continue;
    for (const [rule, value] of Object.entries(counts || {})) {
      const number = Number(value) || 0;
      if (!number) continue;
      ceilings[rule] = (ceilings[rule] || 0) + number;
    }
  }
  return ceilings;
}

function isDestination(relocation, rel) {
  return relocation.destinations.some((prefix) => rel === prefix || rel.startsWith(`${prefix}/`));
}

// applyRelocation(baseline, specification, views) -> { baseline, table, relocation, failures }
//
// Moves the cohort's ceiling onto the files the cohort's code now lives in: every cohort row is
// dropped from the table and rebuilt from `views.scanTable` (the destination text is regenerated,
// never typed), one `relocations` row records the ceiling, and `failures` is non-empty when the
// cohort grew past what the baseline allowed.
//
// `baseline` is the lint's own baseline document; `views` adapts it:
//   files(baseline) -> counts table          (default: baseline.files)
//   setFiles(baseline, table) -> new baseline (default: { ...baseline, files: table })
//   relocations(baseline) -> rows             (default: baseline.relocations || [])
// `views.scanTable` (default `{}`) holds the current counts for the destination files.
function applyRelocation(baseline, specification, views = {}) {
  const readFiles = views.files || ((document) => document.files || {});
  const writeFiles = views.setFiles || ((document, table) => ({ ...document, files: table }));
  const readRelocations = views.relocations || ((document) => document.relocations || []);
  const scanTable = views.scanTable || {};

  const requested = normalizeRelocation(specification);
  const baselineTable = readFiles(baseline);
  const ceilings = relocationCeilings(baselineTable, requested);
  const totals = relocationTotals(scanTable, requested);
  const failures = [];
  for (const rule of ruleKeys({ _: ceilings }, { _: totals })) {
    const allowed = Number(ceilings[rule]) || 0;
    const current = Number(totals[rule]) || 0;
    if (current > allowed) {
      failures.push(`--relocate-baseline would grow ${rule}: cohort count ${current} exceeds ceiling ${allowed}`);
    }
  }
  if (!baselineTable[requested.source] && !(scanTable[requested.source])) {
    throw new Error(`--relocate-baseline ${MISSING_SOURCE}: ${requested.source}`);
  }

  const table = { ...baselineTable };
  for (const rel of Object.keys(table)) {
    if (relocationContains(requested, rel)) delete table[rel];
  }
  const cohortFiles = new Set([
    requested.source,
    ...Object.keys(baselineTable).filter((rel) => relocationContains(requested, rel)),
    ...Object.keys(scanTable).filter((rel) => relocationContains(requested, rel)),
  ]);
  for (const rel of [...cohortFiles].sort()) {
    const counts = scanTable[rel];
    if (!counts) continue;
    // A row with no live count is dropped: the split moved the whole ceiling, and an empty row
    // would keep a dead key in the ledger (`"src/index.js": []` under a name-set schema).
    if (Object.values(counts).some((value) => Number(value) > 0)) table[rel] = { ...counts };
  }

  let next = writeFiles(baseline, table);
  const relocations = [
    ...readRelocations(baseline).filter((row) => row.source !== requested.source),
    { source: requested.source, destinations: requested.destinations, ceilings },
  ].sort((a, b) => String(a.source).localeCompare(String(b.source)));
  next = { ...next, relocations };
  return { baseline: next, table, relocation: { ...requested, ceilings }, failures };
}

// A count table for a `{ rel: number }` ledger (toast-key, occluding, off-protocol-send, ddl):
// one synthetic rule named `rule` carries the number.
function countTable(rows, rule = 'count') {
  return Object.fromEntries(Object.entries(rows || {}).map(([rel, count]) => [rel, { [rule]: Number(count) || 0 }]));
}

function fromCountTable(table, rule = 'count') {
  return Object.fromEntries(Object.entries(table || {}).map(([rel, counts]) => [rel, Number(counts[rule]) || 0]));
}

// Run `--relocate-baseline` for a lint whose baseline is `{ files: { rel: number } }` and whose
// scan is `{ rel: number }`; returns the next baseline document (throws on cohort growth).
// This is the whole per-lint body for the single-count lints.
function relocateCountBaseline(baseline, scanCounts, specification, rule = 'count') {
  const result = applyRelocation(baseline, specification, {
    files: (document) => countTable(document.files, rule),
    setFiles: (document, table) => ({ ...document, files: fromCountTable(table, rule) }),
    scanTable: countTable(scanCounts, rule),
  });
  if (result.failures.length) throw new Error(result.failures.join('\n'));
  return result.baseline;
}

module.exports = {
  MISSING_SOURCE,
  isMissingSource,
  parseRelocationSpecification,
  normalizeRelocation,
  relocationContains,
  relocationTotals,
  relocationViolations,
  relocationCeilings,
  isDestination,
  ruleKeys,
  applyRelocation,
  countTable,
  fromCountTable,
  relocateCountBaseline,
};
