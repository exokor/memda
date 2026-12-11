'use strict';

// The migrator's HUMAN SUMMARY: `formatMigrate` and the per-feature line builders it prints. Moved
// verbatim out of index.js (the file is at its size cap), so a new line builder never competes with
// the run itself for the file-size budget.
//
// Every function here is pure: it reads the result object and returns text. Counts, names and paths
// only -- never a cell value (the secret columns included), never a stack. `formatMigrate` is the
// only export index.js needs; the rest are its own line builders.
//
// Published beside the rest of lib/migrate/, so it requires only node: builtins and siblings in this
// directory (the same rule index.js states for itself).

const path = require('node:path');

const { MARKER_NAME } = require('./boot-marker');
// The one-line report of where each resolved data dir came from (`unit` | `env` |
// `spawn-rule` | `default`), home-relative names only.
const { formatDataDirPins } = require('./layout-source');
const { formatJsonlIdentifiers, formatBrandDirs, formatDotenvProcessOwned } = require('./files');
const { formatCarriedPaths } = require('./files-manifest');
const { formatCodexHome } = require('./codex-home');
const { formatEnvAdoption } = require('./env-adoption');
const { formatAgentTokens } = require('./integrations');
const { formatLeftInPlace } = require('./left-in-place');
const { formatIdentity } = require('./identity-report');
const identityCarry = require('./identity-carry');
const { formatRegenerated, formatSemanticIds, formatKvCollisions } = require('./engine');
// The unique-key collision counts (counts and key column names only), from key-collision.js.
const keyCollision = require('./key-collision');
const { formatProviderKeys } = require('./provider-keys');
const { formatHistoryFingerprints } = require('./history-fingerprints');
const { formatRunDisk, formatRunStaging } = require('./run-staging');
const { formatPendingWork } = require('./pending-work');
// The pinned-dir adoption's count lines (its own module: the run itself is in index.js).
const { formatPinnedDirAdopt } = require('./pinned-dir-adopt');
// The two line budgets the summary shares with the run: the exit code a bug is reported as, and how
// many refusal lines are printed before the rest are counted.
const { INTERNAL_EXIT_CODE, LOG_REFUSAL_LIMIT } = require('./index-options');

// The pinned-defaults lines: which default-changed setting carried the legacy install's
// effective value into the target `.env`, and where that value came from. A value this run could not
// READ from the legacy install is printed loudly -- the operator can pass `--legacy-source <dir>` and
// run again, and until they do the pin rests on the manifest default the migrator assumes.
function formatPinnedDefaults(result) {
  const items = result.pinnedDefaults;
  if (!Array.isArray(items) || !items.length) return [];
  const shown = items.map((item) => `${item.setting}=${item.value === null ? '(not pinned)' : JSON.stringify(item.value)} [${item.source}]`);
  const lines = [`  pinned defaults: ${shown.join(' ')}`];
  if (result.telemetryEndpoint) lines.push(`  telemetry endpoint pinned: ${result.telemetryEndpoint}`);
  for (const note of result.pinnedDefaultNotes || []) lines.push(`  ! pinned defaults: ${note}`);
  return lines;
}

// The agent's canonical config file (agent-config.js): the file step cannot see it -- it lives in the
// install's checkout, not under the HOME -- so it is carried by its own reader and written with the
// file step. A run that found no legacy config, or a target that already has one, prints WHY nothing
// was written, the same loud way the pinned defaults print what they had to assume.
function formatAgentConfig(result) {
  const summary = result.agentConfig;
  if (!summary) return [];
  const state = summary.action
    || (summary.kept ? 'kept existing' : result.dryRun ? 'dry run: not written' : 'not carried');
  const lines = [`  agent config: ${summary.name} -> ${summary.target.file} [${state}]`];
  for (const note of result.agentConfigNotes || []) lines.push(`  ! agent config: ${note}`);
  return lines;
}

// The clean-shutdown marker (boot-marker.js): written with the file step, after the DBs have been
// verified, so the new install's first boot reads `prev=migrate` instead of the false `prev=unclean`.
// A dry run prints the path it would write and says it wrote nothing, the same way the agent config
// prints `dry run: not written`.
function formatCleanShutdownMarker(result) {
  const marker = result.cleanShutdownMarker;
  const dataDir = result.target && result.target.dataDir;
  // A run that never reached the file step (a refusal, a plan built by hand) has nothing to say here.
  if (!marker && !(result.dryRun && dataDir)) return [];
  const file = (marker && marker.path) || path.join(dataDir, MARKER_NAME);
  return [`  clean shutdown marker: ${file} [${marker ? marker.reason : 'dry run: not written'}]`];
}

// What happened (or would happen) to a pre-existing target. A dry run says so
// explicitly, and never claims to have moved anything.
function formatSetAside(result) {
  const item = result.setAside;
  if (!item) return [];
  if (item.action === 'would-set-aside') {
    return [`  set-aside: ${item.from} would be renamed to ${item.to} (dry run: nothing was moved)`];
  }
  return [`  set-aside: ${item.from} -> ${item.to} [${item.files} file(s) hashed into migrate/set-aside-manifest.json]`];
}

// The UNDECLARED nested databases the file step snapshotted instead of byte-copying,
// with the brand / legacy-home-path cell counts inside them. Counts and paths only -- nothing was
// rewritten (no column manifest declares such a file's columns), so the run reports what it carried.
function formatNestedDbs(result) {
  const items = result.nestedDbs;
  if (!Array.isArray(items) || !items.length) return [];
  const shown = items.map((item) => `${item.rel} (${item.brandCells} brand / ${item.pathCells} home-path cell(s))`);
  return [`  nested sqlite (snapshotted, not rewritten): ${shown.join('; ')}`];
}

// The human summary (counts and names only). The CLI prints it unless --json was asked for.
function formatMigrate(result) {
  const lines = [];
  const written = (result.files && result.files.applied) || {};
  const fileCount = (written.copied || 0) + (written.transformed || 0) + (written.renamed || 0) + (written.archived || 0);
  if (result.verb === 'status') {
    if (!result.journal) lines.push(`migrate: no journal under ${result.target.root}`);
    else {
      const done = result.journal.steps.filter((step) => step.state === 'done').map((step) => step.name);
      lines.push(`migrate: ${result.journal.state ? `journal (${result.journal.state})` : 'journal (apply in flight)'} -- ${done.length} step(s) done`);
      lines.push(`  from ${result.journal.from}`);
      lines.push(`  to   ${result.target.root}`);
      lines.push(`  steps: ${result.journal.steps.map((step) => `${step.name}=${step.state}`).join(' ')}`);
    }
  } else if (result.verb === 'rollback') {
    const setAside = result.rollback && result.rollback.setAside;
    lines.push(result.ok
      ? `migrate: rolled back -- ${result.rollback.removed.length} path(s) removed, integrations restored, legacy service re-bootstrapped${setAside ? `; the pre-existing target was renamed back from ${setAside.to} (${setAside.files} file(s) verified against its manifest)` : ''}`
      : `migrate: rollback refused (exit ${result.exitCode})`);
  } else if (result.verb === 'finalize') {
    lines.push(result.ok
      ? `migrate: finalized -- ${result.finalize.removed} legacy integration entry(ies) removed; no data, source or target deleted`
      : `migrate: finalize refused (exit ${result.exitCode})`);
  } else if (result.ok) {
    const what = result.dryRun ? 'dry run ok' : result.verb === 'apply' ? 'applied' : result.verb === 'data' ? 'data copied (no --apply: nothing on this machine was changed)' : 'done';
    lines.push(`migrate: ${what} -- ${result.dbs.length} database(s), ${fileCount} file(s)`);
    lines.push(`  from ${result.source.root}`);
    lines.push(`  to   ${result.target.root}${result.dryRun ? ' (dry run: nothing was written)' : ''}`);
    // Where the two resolved data dirs came from -- always, so "no pin found" is
    // distinguishable from "the pin was not looked for". Home-relative names only.
    lines.push(...formatDataDirPins(result.source.root, result.source.pin));
    if (result.steps && result.steps.length) lines.push(`  steps: ${result.steps.map((step) => step.name).join(' -> ')}`);
    lines.push(...formatSetAside(result));
    lines.push(...formatPinnedDefaults(result));
    lines.push(...formatEnvAdoption(result), ...formatLeftInPlace(result));
    lines.push(...formatIdentity(result));
    lines.push(...formatAgentConfig(result));
    lines.push(...formatCleanShutdownMarker(result));
    lines.push(...formatRegenerated(result));
    // The plan-time unique-key collisions: one line per colliding table, then the summary line, which
    // is printed ALWAYS (all zeros included) so "not looked at" stays distinguishable.
    lines.push(...keyCollision.formatTableLines(result.keyCollisions), keyCollision.formatSummary(result.keyCollisions));
    // The DERIVED tables the boot's own maintenance touches for those rows: named by table with a row
    // count, never archived, because they are re-derived rather than carried.
    lines.push(...keyCollision.formatDerived(result.keyCollisions));
    lines.push(...formatNestedDbs(result));
    lines.push(...formatJsonlIdentifiers(result), ...formatBrandDirs(result), ...formatDotenvProcessOwned(result), ...formatAgentTokens(result), ...formatSemanticIds(result));
  } else if (result.exitCode === 2) {
    lines.push('migrate: usage problem (exit 2), nothing was written');
  } else if (result.exitCode === INTERNAL_EXIT_CODE) {
    lines.push(`migrate: internal error (exit 3) -- ${result.error ? result.error.message : 'unknown'}`);
    lines.push(`  this is a bug in the migrator, not a refusal; ${result.partial ? 'what was written under the target is kept (the journal says where it stopped)' : 'nothing was written'}`);
  } else {
    const kept = result.partial ? 'what was written under the target is kept' : 'nothing was written';
    lines.push(`migrate: refused (exit ${result.exitCode}) -- ${result.refusals.length} problem(s); ${kept}`);
  }
  // The pin report is printed for a REFUSED run too (the remaining branches above), because
  // "the layout resolved the WRONG dir" is exactly the finding a refusal has to be readable against.
  // The ok-branch prints its own copy right under `to`; a run that never resolved a `--from` prints
  // nothing (formatDataDirPins answers [] without a root).
  if (!result.ok) lines.push(...formatDataDirPins(result.source && result.source.root, result.source && result.source.pin));
  // A REFUSED run prints the collision counts too: the plan reached them before the refusal, and a
  // refusal over a clock key is exactly what the operator has to read them against.
  if (!result.ok) {
    lines.push(...keyCollision.formatTableLines(result.keyCollisions), keyCollision.formatSummary(result.keyCollisions));
    lines.push(...keyCollision.formatDerived(result.keyCollisions));
  }
  // The provider-key counts (counts and booleans only). A RESUMED run reads them back out of
  // the journal, because its transform-dbs step is not re-run; a run that refused at the plan gate
  // prints the plan's own counts, which is where the missing key is named.
  const keyLine = formatProviderKeys((result.journal && result.journal.providerKeys) || result.providerKeys);
  if (keyLine) lines.push(keyLine);
  // The kv-key collision decisions (counts, key names and booleans only): a `--status` run and a RESUMED
  // run read them back out of the journal, the `regenerated` pattern.
  lines.push(...formatKvCollisions((result.journal && result.journal.kvCollisions) || result.kvCollisions));
  // The identity carry's counts (counts and booleans only): whether the identity file the boot reads is
  // beside the target brain, whether it and the brain's kv row agree, and how many rows moved. A
  // RESUMED run reads them back out of the journal (its transform-files step is not re-run).
  const identityCounts = (result.journal && result.journal.identityCarry) || result.identityCarry;
  const identityLine = identityCarry.formatIdentityCarry(identityCounts);
  if (identityLine) lines.push(identityLine);
  // The history-fingerprint counts (counts only), read back out of the journal on a resumed run.
  lines.push(...formatHistoryFingerprints((result.journal && result.journal.historyFingerprints) || result.historyFingerprints));
  // The carried-path guard's count line (carried-paths.js -- on the result already, so `--json` has it).
  lines.push(...formatCarriedPaths(result));
  // The pinned-dir adoption's per-family and summary count lines (pinned-dir-adopt.js), printed
  // ALWAYS -- a dry run and an apply alike, all-zeros included -- so "not looked at" is distinguishable
  // from "nothing to adopt". Counts only, never a file name.
  lines.push(...formatPinnedDirAdopt(result));
  lines.push(...formatCodexHome(result));
  // The disk pre-check's numbers, the dry run's staging line (run-staging.js) and the pending-work
  // count line (pending-work.js): all on the result already, so `--json` carries them too.
  lines.push(...formatRunDisk(result), ...formatRunStaging(result), ...formatPendingWork(result));
  for (const refusal of result.refusals.slice(0, LOG_REFUSAL_LIMIT)) lines.push(`  - ${refusal}`);
  if (result.refusals.length > LOG_REFUSAL_LIMIT) lines.push(`  ... and ${result.refusals.length - LOG_REFUSAL_LIMIT} more`);
  for (const rename of result.retiredEnvRenamed || []) {
    if (rename.collision) lines.push(`  ! retired env: ${rename.file}: ${rename.from} dropped, ${rename.to} kept`);
  }
  return lines.join('\n');
}

module.exports = { formatMigrate };

