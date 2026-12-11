#!/usr/bin/env node
'use strict';

// tools/dev-refresh-copy.js — carry the conversation-storage-v2 migration's DONE state into a
// throwaway dev data dir, so a `tools/dev.sh --refresh` instance does not re-run the migration.
//
// Why it exists. The v2 auto-migration (packages/ctm/bin/conversation-storage-auto-migration-lib.js,
// run by bin/conversation-storage-service-entry.js BEFORE server.js boots) decides "already
// migrated" from ONE small file: the journal
//   <CTM_DATA_DIR>/.conversation-storage-v2/conversation-storage-v2-migration.json
// (bin/conversation-storage-service-entry-lib.js#resolveAutomaticConversationMigrationOptions,
// JOURNAL_FILE in the migration lib). tools/dev.sh --refresh snapshot the four live databases but
// not that journal, so every refreshed dev instance read `pending` and ran the whole migration
// again — writing 19-38 GB per instance under <CTM_DATA_DIR>/backups/conversation-storage-v2/
// (`<db>-<migrationId>.clean.db` and `<db>-<migrationId>.legacy-rollback.db`). The journal alone is
// the switch: the migration's completed-marker inspection tolerates the post-boot control
// tables/schemas a live CTM re-creates (allowEmptyLegacyTables/allowPostBootControlRows), while the
// no-journal `_alreadyClean` fallback does not — so the copied databases ARE the matching v2 store
// and the journal is what makes the pair consistent.
//
// What is copied: the journal ONLY (a few KB) — and only when its state is `complete`. A journal
// that is `running`/`failed` describes a run this throwaway instance must not resume against
// half-copied databases, so it is treated as "no journal".
//
// What is NOT copied (the big artifacts): <CTM_DATA_DIR>/backups/conversation-storage-v2/ (the
// clean and legacy-rollback database copies) and the run lock `conversation-storage-v2.lock` (a
// live PID record for the primary; copying it could make the dev instance believe another writer
// holds the migration). The dev instance keeps its own empty backup dir.
//
// Absolute prod paths. The journal records absolute paths (databases[].path, cleanBackups[].path,
// databases[].rollbackBackup.path, cleanupPending[].path, legacyBackups.pending[].path). A later
// dev boot's cleanup passes (`_retryCleanupPending`, `sweepExpiredLegacyBackups`) UNLINK the paths
// they name, so a copied journal still pointing at the prod dir could delete the primary's files.
// Every path under a prod data dir is therefore rewritten to the dev data dir before it is written.
//
// Removal rule (mirrors dev.sh's core.db/telemetry.db handling): when prod has no complete journal,
// any stale dev journal/lock is REMOVED, so a dev instance downgraded to "refresh from an install
// that never migrated" does not inherit an old `complete` marker.
//
// CLI:
//   node tools/dev-refresh-copy.js --prod-ctm-dir DIR --prod-memda-dir DIR --dev-dir DIR
//   node tools/dev-refresh-copy.js ... --json     # one JSON result object, no human line

const fs = require('node:fs');
const path = require('node:path');
const { writeFileAtomicSync } = require('../packages/shared/platform/fs-replace.js');

const CONTROL_DIRNAME = '.conversation-storage-v2';
const JOURNAL_FILE = 'conversation-storage-v2-migration.json';
const LOCK_FILE = 'conversation-storage-v2.lock';
// Documentation of what must stay un-copied (see header): the clean/rollback copies live here.
const BACKUP_DIRNAME = path.join('backups', 'conversation-storage-v2');

function controlDirPath(dataDir) {
  return path.join(path.resolve(String(dataDir)), CONTROL_DIRNAME);
}

function journalPath(dataDir) {
  return path.join(controlDirPath(dataDir), JOURNAL_FILE);
}

function lockPath(dataDir) {
  return path.join(controlDirPath(dataDir), LOCK_FILE);
}

// One rewrite rule per prod data dir, longest path first: a nested prod dir (or an order where one
// dir is a prefix of the other) can then never be rewritten through the shorter rule by accident.
function prodPathRewrites(prodDirs, devDir) {
  const dev = path.resolve(String(devDir));
  const seen = new Set();
  const rules = [];
  for (const raw of prodDirs) {
    if (typeof raw !== 'string' || !raw.trim()) continue;
    const from = path.resolve(raw.trim());
    if (seen.has(from) || from === path.sep) continue;
    seen.add(from);
    rules.push({ from, to: dev });
  }
  rules.sort((a, b) => b.from.length - a.from.length);
  return rules;
}

function rewriteOne(value, rules, counter) {
  for (const { from, to } of rules) {
    if (value === from) {
      counter.count += 1;
      return to;
    }
    if (value.startsWith(`${from}${path.sep}`)) {
      counter.count += 1;
      return `${to}${value.slice(from.length)}`;
    }
  }
  return value;
}

// Rewrite every string in the parsed journal, recursively. Only path-boundary matches are rewritten
// (a bare prefix such as `/data/ctm-old` must not match the rule for `/data/ctm`).
function rewriteProdPaths(value, rules, counter) {
  if (typeof value === 'string') return rewriteOne(value, rules, counter);
  if (Array.isArray(value)) return value.map((entry) => rewriteProdPaths(entry, rules, counter));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, entry] of Object.entries(value)) out[key] = rewriteProdPaths(entry, rules, counter);
    return out;
  }
  return value;
}

function assertDistinctDirs({ prodCtmDir, prodMemdaDir, devDir }) {
  const dev = path.resolve(String(devDir));
  for (const [label, raw] of [['--prod-ctm-dir', prodCtmDir], ['--prod-memda-dir', prodMemdaDir]]) {
    if (typeof raw !== 'string' || !raw.trim()) continue;
    const prod = path.resolve(raw.trim());
    const insideProd = dev === prod || dev.startsWith(`${prod}${path.sep}`);
    if (insideProd) {
      throw Object.assign(
        new Error(`${label} (${prod}) must not be the dev dir (${dev}) or contain it: the refresh removes the dev journal and would delete the primary's state`),
        { code: 'dev_refresh_same_dir' },
      );
    }
  }
}

// Copy (or clear) the conversation-storage-v2 journal for a dev refresh. Never throws for a missing
// or non-complete prod journal — that is the normal "nothing to carry" case; it throws only for an
// unreadable prod file, a dev dir that aliases the prod dir, or a failed write.
function copyConversationMigrationState({ prodCtmDir, prodMemdaDir, devDir, removeFile } = {}) {
  if (typeof prodCtmDir !== 'string' || !prodCtmDir.trim()) throw new TypeError('prodCtmDir is required');
  if (typeof devDir !== 'string' || !devDir.trim()) throw new TypeError('devDir is required');
  assertDistinctDirs({ prodCtmDir, prodMemdaDir, devDir });
  const remove = typeof removeFile === 'function' ? removeFile : (target) => fs.rmSync(target, { force: true });

  const source = journalPath(prodCtmDir);
  const destDir = controlDirPath(devDir);
  const dest = path.join(destDir, JOURNAL_FILE);
  const destLock = path.join(destDir, LOCK_FILE);
  // Same rule as core.db/telemetry.db in dev.sh: a stale dev copy is removed before the copy, so a
  // prod that has none leaves none behind. The lock is never carried (see header).
  remove(dest);
  remove(destLock);

  let raw;
  try {
    raw = fs.readFileSync(source, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return { copied: false, reason: 'no_journal', source, dest };
    throw error;
  }
  let journal;
  try {
    journal = JSON.parse(raw);
  } catch {
    // REPORT: a torn/partial journal is "nothing to carry", not a refresh failure — the dev
    // instance then runs the migration itself against its own copies, which is safe.
    return { copied: false, reason: 'unreadable_journal', source, dest };
  }
  if (!journal || typeof journal !== 'object' || journal.state !== 'complete') {
    return { copied: false, reason: 'not_complete', state: (journal && journal.state) || null, source, dest };
  }

  const rules = prodPathRewrites([prodCtmDir, prodMemdaDir], devDir);
  const counter = { count: 0 };
  const rewritten = rewriteProdPaths(journal, rules, counter);
  fs.mkdirSync(destDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(destDir, 0o700);
  writeFileAtomicSync(dest, `${JSON.stringify(rewritten, null, 2)}\n`, { mode: 0o600 });
  return {
    copied: true,
    reason: 'complete_journal',
    source,
    dest,
    prodPathRewrites: counter.count,
    migrationId: typeof rewritten.migrationId === 'string' ? rewritten.migrationId : null,
  };
}

function describeResult(result, devDir) {
  if (result.copied) {
    return `  Conversation storage: copied migration journal (state=complete, ${result.prodPathRewrites} path(s) rewritten to ${path.dirname(result.dest)})`;
  }
  if (result.reason === 'no_journal') {
    return `  Conversation storage: no prod migration journal - removed stale dev journal in ${path.dirname(result.dest)}`;
  }
  return `  Conversation storage: prod journal not carried (${result.reason}${result.state ? ` state=${result.state}` : ''}) - removed stale dev journal`;
}

function parseArgs(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--prod-ctm-dir') options.prodCtmDir = argv[++i];
    else if (arg === '--prod-memda-dir') options.prodMemdaDir = argv[++i];
    else if (arg === '--dev-dir') options.devDir = argv[++i];
    else if (arg === '--json') options.json = true;
    else return { error: `unknown option: ${arg}` };
  }
  return { options };
}

function main(argv = process.argv.slice(2)) {
  const { options, error } = parseArgs(argv);
  if (error) {
    process.stderr.write(`[dev-refresh-copy] ${error}\n`);
    process.stderr.write('Usage: dev-refresh-copy.js --prod-ctm-dir DIR --prod-memda-dir DIR --dev-dir DIR [--json]\n');
    return 2;
  }
  if (!options.prodCtmDir || !options.devDir) {
    process.stderr.write('[dev-refresh-copy] --prod-ctm-dir and --dev-dir are required\n');
    return 2;
  }
  const result = copyConversationMigrationState(options);
  if (options.json) process.stdout.write(`${JSON.stringify(result)}\n`);
  else process.stdout.write(`${describeResult(result, options.devDir)}\n`);
  return 0;
}

module.exports = {
  BACKUP_DIRNAME,
  CONTROL_DIRNAME,
  JOURNAL_FILE,
  LOCK_FILE,
  controlDirPath,
  copyConversationMigrationState,
  describeResult,
  journalPath,
  lockPath,
  prodPathRewrites,
  rewriteProdPaths,
  main,
};

if (require.main === module) {
  try {
    process.exitCode = main();
  } catch (error) {
    process.stderr.write(`[dev-refresh-copy] ${error && error.message ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
