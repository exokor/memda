'use strict';

// The migrator's READ-ONLY PLAN STAGE: everything the
// run resolves about the source, the target and its own safety rules BEFORE the first write -- the
// legacy layout, the census report, the pinned defaults, the identity report and the refusal rules that
// read them. Moved verbatim out of index.js (the file is at its size cap), so index.js keeps only the
// run itself; every function here is pure or read-only, and none of them writes a byte.
//
// Published beside the rest of lib/migrate/, so it requires only node: builtins and siblings in this
// directory (the same rule index.js states for itself).

const path = require('node:path');

const { walkHome } = require('./backup');
const { resolveLegacyLayout } = require('./layout-source');
const { planEnvAdoption } = require('./env-adoption');
const { planLeftInPlace } = require('./left-in-place');
const { planIdentity } = require('./identity-report');

// The integrations module sits next to this file. It lands on another branch, so the require
// is lazy AND guarded: until it exists, an apply that reaches the integrations step refuses with the
// path it looked for instead of dying with MODULE_NOT_FOUND. A literal path, never a computed one.
function loadIntegrations() {
  try {
    return require('./integrations');
  } catch {
    return null; // expected: the integrations module is not in this tree yet
  }
}


// True when `child` is `parent` or sits inside it (path-boundary aware). Shared with index.js, which
// uses the same rule for its source-vs-target safety refusals.
function inside(parent, child) {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

// The legacy source layout, read-only, before the first write.
//
// The data dir and the brain dir are whatever the legacy install's own service env says they are
// (`MEMDA_DATA_DIR=<home>/live-data` is the real case), not the assumption `<home>/data`; two
// non-empty brain candidates refuse unless `--brain-source` names one. The resolution itself is
// `layout-source.js`'s `resolveLegacyLayout`, shared with `--rehearse` (which resolves the REAL home
// and re-bases the answer onto its copy): one function, so the run and its rehearsal cannot disagree.

// The result's `source` block: where the run read from, and how the brain was resolved
// (`resolvedFrom`: 'brain-source' | 'unit' | 'unit-env-file' | 'plist' | 'env-file' | 'default').
function describeSource(sourceRoot, layout) {
  return {
    root: sourceRoot,
    dataDir: layout.dataDir,
    brainDir: layout.brainDir,
    brainPath: layout.brainPath,
    resolvedFrom: layout.source,
    carried: layout.carried,
    envSources: layout.envSources,
  };
}

// The census's refusals, one line each (the item named, never a value), and the counts the result
// reports: the plan is the answer for a dry run.
function reportCensus(census, result) {
  result.census = { ok: census.ok, unclassified: 0, uncovered: 0 };
  for (const db of census.dbs) {
    result.census.unclassified += db.unclassified.length;
    result.census.uncovered += db.uncovered.length;
    for (const item of db.unclassified) result.refusals.push(`unclassified column ${db.dbFile}.${item.table}.${item.column}`);
    for (const item of db.uncovered) result.refusals.push(`uncovered plain column ${db.dbFile}.${item.table}.${item.column} carries the brand in ${item.brandCells} cell(s)`);
    // A source newer than this migrator's manifest refuses, naming the database and
    // both numbers. An OLDER source is what the engine exists for, so only "ahead" is a refusal.
    for (const ahead of (db.schema && db.schema.ahead) || []) result.refusals.push(ahead);
  }
}

// The brain candidates the run CARRIES as bytes instead of migrating (a 0-byte leftover, or the
// brain `--brain-source` did not pick). Paths and counts only, never a value.
function carriedSummary(filePlan) {
  return (filePlan.brainCarried || []).map((item) => ({ src: item.src, dst: item.dst, reason: 'carried, not migrated' }));
}

// The `.env` keys a retired spelling renamed onto their canonical one, for the summary.
function retiredEnvRenamed(filePlan) {
  return filePlan.entries.flatMap((entry) =>
    ((entry.meta && entry.meta.retiredEnvRenamed) || []).map((rename) => ({
      file: path.relative(filePlan.srcRoot, entry.src), ...rename,
    })));
}

// The pinned-defaults verify rule (`--apply` only): a pin whose value this migrator had to GUESS -- an
// `assumed-default` flag, or an endpoint no readable legacy tree declared -- is a reading of this code,
// not of the install being migrated, so a real apply refuses at the plan stage, before the first write.
// The same for a URL the legacy tree DID declare but whose host no `--host-map` pair names. A
// rehearsal, a `--dry-run` and the data-only run change nothing on this machine, so they keep the
// loud note; this returns [] for them.
function pinnedDefaultRefusals(result, pinPlan) {
  const refusals = [];
  if (result.pinnedDefaults.some((item) => item.source === 'assumed-default')
    || pinPlan.unresolved.some((entry) => entry.reason === 'assumed-default')) {
    refusals.push('telemetry/feedback default could not be determined; pass --legacy-source <legacy checkout>');
  }
  for (const entry of pinPlan.unresolved) {
    if (entry.reason !== 'unmapped-host') continue;
    refusals.push(`pinned ${entry.setting} URL host ${entry.host} has no --host-map entry; pass --host-map ${entry.host}=<new host>`);
  }
  return refusals;
}

// The two read-only inventories that live OUTSIDE the tree being copied —
// the legacy SERVICE's effective env (adopted into the target `.env`) and the dev-tooling state/cache
// dirs (reported, left in place). One helper, so migrateInto keeps its own line budget
// (lint/function-size-baseline.json).
function planOutsideHome({ result, layout, maps, brand, homedir, sourceRoot, fsImpl }) {
  const envPlan = planEnvAdoption({ layout, maps, brand });
  result.envAdopted = envPlan.adopted;
  result.envSkipped = envPlan.skipped;
  // The walk reads THIS machine's own home only when `--from` is a home on this machine (inside
  // the run's HOME) — the same rule this machine's own service definition is read under — so a fixture
  // or a rehearsal copy never lists the operator's real state/cache directories.
  result.leftInPlace = planLeftInPlace({ home: inside(homedir, sourceRoot) ? homedir : null, brand, fsImpl });
  return envPlan;
}

// ---- The plan-stage identity report, and the refusals that read it -------------
//
// `planIdentityForRun` is the whole wiring (index.js is at its size cap and migrateInto at its
// function-size budget, so the dispatcher keeps only the two call lines below). It reports the identity
// for the runs that plan client bindings -- an `--apply`, a rehearsal's apply and a `--dry-run` -- and
// never loads the integrations module for a plain data run, which plans no binding at all. It returns the
// module with THIS run's own maps bound in AND the plan it made: the integrations step in rollback.js
// applies that same plan (it plans again only when it is handed none), so an `--apply` plans the client
// bindings once, and the plan the report reads is the plan the step applies.
function integrationsWithRunMaps(module, { legacyHome, maps }) {
  if (!module) return null;
  return { ...module, planIntegrations: (options = {}) => module.planIntegrations({ ...options, legacyHome, maps }) };
}

function planIdentityForRun({ result, home, brand, homedir, sourceRoot, fsImpl, integrationsOption, maps, report }) {
  if (!report) return { integrations: null, identity: null, plan: null };
  // `null` is a caller saying "no integrations module"; `undefined` is a caller that left it to us.
  const module = integrationsOption !== undefined ? integrationsOption : loadIntegrations();
  if (!module) return { integrations: null, identity: null, plan: null };
  const integrations = integrationsWithRunMaps(module, { legacyHome: sourceRoot, maps });
  const plan = integrations.planIntegrations({ home, targetRoot: result.target.root, legacy: brand.legacy, current: brand.current, fs: fsImpl });
  // The integrations PLAN's refusals (a client config the step will not reformat) are read by the
  // plan-stage refusal rule below, which refuses a real `--apply` BEFORE the first write -- and, on
  // `--apply --from-staged`, before the staged target is renamed onto the real home. Left only to the
  // integrations step, a fixable input problem was discovered after the rename had already happened,
  // forcing a full rollback. The integrations step keeps its own check as
  // a last guard; this is the same plan, computed by the same call, surfaced at plan time.
  result.integrationPlanRefusals = plan.refusals || [];
  result.identity = planIdentity({
    home, legacy: brand.legacy, current: brand.current, fsImpl, plan,
    leftInPlace: result.leftInPlace, homedir, sourceRoot,
    // The run's `--leave-unadopted-identity` choice, recorded on the result by `resolveSourceForRun`
    // (index-options.js): with it the report lists the unadopted entries as left in place, so nothing
    // refuses below -- and the migrator still never edits one.
    leaveUnadoptedIdentity: result.leaveUnadoptedIdentity === true,
  });
  return { integrations, identity: result.identity, plan };
}

// The two plan-stage refusal rules, together because both are "this
// run would write something it did not read", both refuse before the first write, and both leave a loud
// note under `--sandbox`/`--dry-run` instead. `identity` is null for a run that plans no client binding.
// Every path under the source home this user cannot read: data the run would not carry, so a refusal
// naming each (first 50), before the first write -- never a crash halfway through, never a silent drop.
function unreadableSourceRefusals(sourceRoot, fsImpl) {
  const { unreadable } = walkHome({ home: sourceRoot, fs: fsImpl });
  if (!unreadable.length) return [];
  return [`${unreadable.length} unreadable path(s) under the source would not be carried: ${unreadable.slice(0, 50).join(', ')}`];
}

// The integrations plan's refusals, turned into the plan-stage refusal lines: the file the step names
// (its own `readJsonConfig`, the SAME function the step uses, so the wording cannot drift) plus how to
// fix it. Integration validation has to precede the target rename (`--apply --from-staged` renames the
// staged target onto the real home), so surfacing the same
// plan's refusals here refuses before the first write.
function integrationPlanRefusals(refusals) {
  return (refusals || []).map(
    (reason) => `integrations: ${reason}; fix the file (write it as canonical JSON) or remove it, then re-run`,
  );
}

function planStageRefusals({ result, pinPlan, verb, sandbox, identity }) {
  const refusals = [];
  if (verb !== 'apply' || sandbox || result.dryRun) return refusals;
  refusals.push(...pinnedDefaultRefusals(result, pinPlan));
  for (const entry of (identity && identity.unadopted) || []) {
    refusals.push(`identity unadopted: ${entry.item} (${entry.path}) names the legacy home and has no planned action; pass --leave-unadopted-identity to leave it in place and go on`);
  }
  refusals.push(...integrationPlanRefusals(result.integrationPlanRefusals));
  return refusals;
}

module.exports = {
  inside,
  loadIntegrations,
  describeSource,
  reportCensus,
  carriedSummary,
  retiredEnvRenamed,
  pinnedDefaultRefusals,
  planOutsideHome,
  integrationsWithRunMaps,
  planIdentityForRun,
  unreadableSourceRefusals,
  integrationPlanRefusals,
  planStageRefusals,
};
