#!/usr/bin/env node
'use strict';

// The by-hand resolver CLI.
//
// Run ON THE COORDINATOR, never at boot. It opens the coordinator's core.db (read-write unless
// `--dry-run`) and the two read-only source DBs (task-manager.db, memda-brain.db), resolves the source
// box of every already-copied row, and prints the per-rule / per-table report. It writes ONLY
// `row_box_provenance`; no origin column is ever rewritten.
//
//   node bin/row-box-provenance.js [--data-dir <dir>] [--dry-run] [--json]
//
// --data-dir  the CTM data dir (default: lib/data-dir.js getDataDir())
// --dry-run   compute and print the report, write nothing (core.db is opened read-only, too)
// --json      print the report as JSON

const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');

const { getDataDir } = require('../lib/data-dir');
const { resolveRowProvenance, REPLICA_DIR } = require('../lib/row-box-provenance');

/**
 * The box_uuids discoverable under `<dataDir>/box-replicas/*` (one directory per box). Discovery lives
 * here, in the CLI, not in the resolver: the module stays free of the main-thread sync-fs ratchet.
 */
function discoverReplicaBoxes(dataDir) {
  const root = path.join(dataDir, REPLICA_DIR);
  let entries;
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return []; // expected: no box-replicas tree yet → no replica to read
  }
  return entries.filter((e) => e.isDirectory()).map((e) => e.name).sort();
}

function parseArgs(argv) {
  const opts = { dataDir: '', dryRun: false, json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--data-dir') { opts.dataDir = argv[i + 1] || ''; i += 1; }
    else if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--json') opts.json = true;
    else if (arg === '--help' || arg === '-h') opts.help = true;
  }
  return opts;
}

function openReadonly(file) {
  if (!fs.existsSync(file)) return null;
  try {
    // The `?mode=ro` URI form is not accepted by better-sqlite3 12.11.1 (no SQLITE_OPEN_URI); the
    // options form is the same read-only guarantee (lib/box-replica-read.js:22-27).
    return new Database(file, { readonly: true, fileMustExist: true });
  } catch {
    return null; // expected: an unreadable/locked DB — the resolver simply finds no rows there
  }
}

function openCore(file, { readonly }) {
  if (!fs.existsSync(file)) return null;
  try {
    return new Database(file, readonly ? { readonly: true, fileMustExist: true } : {});
  } catch {
    return null; // expected: an unreadable/locked core.db — the resolver reports nothing resolved
  }
}

const USAGE = `Usage: node bin/row-box-provenance.js [--data-dir <dir>] [--dry-run] [--json]`;

function renderText(report, { dataDir, corePath }) {
  const lines = [];
  lines.push(`row-box-provenance${report.dryRun ? ' (dry-run — nothing written)' : ''}`);
  lines.push(`  data dir:    ${dataDir}`);
  lines.push(`  core.db:     ${corePath}`);
  lines.push(`  resolved at: ${report.resolvedAtMs}`);
  lines.push(`  rows written: ${report.rowsWritten}`);
  const ruleLine = (counts) => `replica_local=${counts.replica_local} pool_box_ids=${counts.pool_box_ids} unknown=${counts.unknown}`;
  lines.push(`  BEFORE (by rule): ${ruleLine(report.before.byRule)}  (total ${report.before.total})`);
  lines.push(`  AFTER  (by rule): ${ruleLine(report.after.byRule)}  (total ${report.after.total})`);
  lines.push('  by table (after):');
  const tables = Object.keys(report.after.byTable).sort();
  if (tables.length === 0) lines.push('    (none)');
  for (const table of tables) {
    lines.push(`    ${table.padEnd(24)} ${ruleLine(report.after.byTable[table])}`);
  }
  return lines.join('\n');
}

function main(argv) {
  const opts = parseArgs(argv);
  if (opts.help) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  const dataDir = path.resolve(opts.dataDir || getDataDir());
  const corePath = path.join(dataDir, 'core.db');
  const taskPath = path.join(dataDir, 'task-manager.db');
  const brainPath = path.join(dataDir, 'memda-brain.db');

  const coreDb = openCore(corePath, { readonly: opts.dryRun });
  const taskDb = openReadonly(taskPath);
  const brainDb = openReadonly(brainPath);

  try {
    const report = resolveRowProvenance({
      coreDb, taskDb, brainDb, dataDir, replicaBoxes: discoverReplicaBoxes(dataDir), write: !opts.dryRun,
    });
    if (opts.json) {
      process.stdout.write(`${JSON.stringify({ dataDir, corePath, ...report }, null, 2)}\n`);
    } else {
      process.stdout.write(`${renderText(report, { dataDir, corePath })}\n`);
    }
    return 0;
  } finally {
    for (const db of [coreDb, taskDb, brainDb]) {
      try { if (db) db.close(); } catch { /* expected: an already-closed handle */ }
    }
  }
}

if (require.main === module) {
  process.exitCode = main(process.argv.slice(2));
}

module.exports = { main, parseArgs };
