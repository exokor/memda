#!/usr/bin/env node
'use strict';

// Operator CLI
// for lib/scrollback-archive-quarantine.js. Dry-run by default; --apply actually
// moves matched rows into <base>.quarantined[.N].jsonl.gz and rewrites the shard.
//
//   node bin/scrollback-archive-quarantine.js --data-dir <abs> [--session <id>] [--apply] [--compose-cutoff <iso>] [--i-mean-primary]
//
// --data-dir is the MEMDA DATA DIR (what lib/data-dir.js's getDataDir() returns,
// e.g. ~/.memda/data), NOT the scrollback-archive subdirectory -- this tool joins
// 'scrollback-archive' itself, the same convention lib/scrollback-archive-store.js
// uses. Refuses to run without --data-dir, and refuses a data dir that resolves to
// the primary's ($HOME/.memda/data) unless --i-mean-primary is also passed -- this
// tool is destructive (with --apply) and must never run against the user's live
// workbench data by accident.

const fs = require('fs');
const path = require('path');
const os = require('os');
const { quarantineSession } = require('../lib/scrollback-archive-quarantine');

// The compose seed was retired by an earlier commit; rows with `t` at
// or after this epoch cannot be compose output. Computed once with:
//   (the cutoff epoch is the seed-retirement time)
// (1790245925 seconds -> ms below). Hard-coded rather than shelling to git at
// runtime, per the brief: this tool must not depend on git being present/correct
// wherever it runs. --compose-cutoff overrides it.
const COMPOSE_CUTOFF_MS = 1790245925000;

function arg(name, fallback = '') {
  const index = process.argv.indexOf(name);
  if (index < 0) return fallback;
  const value = process.argv[index + 1];
  return value != null && !value.startsWith('--') ? value : fallback;
}
const has = (name) => process.argv.includes(name);

function _safeName(sessionId) {
  return String(sessionId || '').replace(/[^A-Za-z0-9._-]/g, '_');
}

async function _listSessionDirs(archiveRoot) {
  let entries = [];
  try { entries = await fs.promises.readdir(archiveRoot, { withFileTypes: true }); } catch (_e) { return []; }
  return entries.filter((e) => (typeof e.isDirectory === 'function' ? e.isDirectory() : true)).map((e) => e.name);
}

async function main() {
  const dataDirArg = String(arg('--data-dir') || '').trim();
  if (!dataDirArg) {
    console.error('ERROR: --data-dir <abs> is required (the memda data dir, e.g. ~/.memda/data)');
    process.exit(2);
    return;
  }
  const dataDir = path.resolve(dataDirArg);
  const primaryDataDir = path.resolve(path.join(os.homedir(), '.memda', 'data'));
  if (dataDir === primaryDataDir && !has('--i-mean-primary')) {
    console.error(`ERROR: ${dataDir} resolves to the primary's data dir. Pass --i-mean-primary to proceed anyway.`);
    process.exit(2);
    return;
  }

  const archiveRoot = path.join(dataDir, 'scrollback-archive');
  const apply = has('--apply');
  const cutoffArg = String(arg('--compose-cutoff') || '').trim();
  let composeCutoffMs = COMPOSE_CUTOFF_MS;
  if (cutoffArg) {
    const parsed = Date.parse(cutoffArg);
    if (Number.isNaN(parsed)) {
      console.error(`ERROR: --compose-cutoff "${cutoffArg}" is not a parseable date`);
      process.exit(2);
      return;
    }
    composeCutoffMs = parsed;
  }

  const sessionArg = String(arg('--session') || '').trim();
  const sessionDirs = sessionArg ? [_safeName(sessionArg)] : await _listSessionDirs(archiveRoot);

  let totalRuns = 0;
  let totalRowsQuarantined = 0;
  let totalRowsScanned = 0;
  for (const name of sessionDirs) {
    const sdir = path.join(archiveRoot, name);
    // eslint-disable-next-line no-await-in-loop -- CLI: sequential, deterministic output order
    const report = await quarantineSession(sdir, {
      apply, composeCutoffMs, log: (line) => console.log(`[${name}] ${line}`),
    });
    totalRowsScanned += report.rowsTotal;
    totalRowsQuarantined += report.rowsQuarantined;
    for (const run of report.runs) {
      totalRuns += 1;
      console.log(`${name} ${run.shard} rows ${run.from}-${run.to} (${run.rows}) reason=${run.reason}`);
    }
  }

  console.log(`totals: sessions=${sessionDirs.length} rowsScanned=${totalRowsScanned} runs=${totalRuns} rowsQuarantined=${totalRowsQuarantined}${apply ? '' : ' (dry-run, not applied)'}`);
  process.exit(0);
}

main().catch((error) => {
  console.error(`ERROR: ${error && error.message ? error.message : error}`);
  process.exit(2);
});
