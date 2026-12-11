#!/usr/bin/env node
'use strict';

// CLI for the one-time core.db shrink + pool re-baseline (lib/core-db-shrink.js). Offline only:
// it opens the source read-only and refuses while a Memda or CTM process is live on the file.
//
//   node bin/core-db-shrink.js [--db PATH] [--role primary|member] [--transcripts drop|latest]
//     [--keep-transcript-sessions FILE] [--instance-id ID] [--out PATH] [--apply] [--swap]
//     [--rollback TS] [--expect-own-hash HEX] [--json] [--allow-live-read] [--source-check]
//     [--plan-out FILE [--jobs N]] [--plan FILE] [--coverage-manifest FILE] [--no-coverage-guard]
//
// The only process this file launches is the plan shard child (`--plan-shard`, spawned by
// `spawnShardRanges` through lib/process-launch.js's `spawnStreaming` — the repo's one launcher, so
// `lib/process-launch.js:node:child_process` stays the registered process-role surface).

const path = require('node:path');
const os = require('node:os');
const { getDataDir } = require('../lib/data-dir');
const { spawnStreaming } = require('../lib/process-launch');
const {
  runShrink,
  runPlan,
  rollbackShrink,
  readKeepSessions,
  loadCoverageManifest,
  scanPlanShard,
  writeShardFile,
} = require('../lib/core-db-shrink');

const USAGE = `Usage: node bin/core-db-shrink.js [options]

  --db PATH                     core.db to shrink (required with --apply/--swap/--rollback;
                                default <data dir>/core.db for a dry run)
  --role primary|member         primary keeps every journal source; member keeps only its own
  --transcripts drop|latest     transcript_file policy (default drop)
  --keep-transcript-sessions F  file of agentSessionId lines kept under 'drop'
  --coverage-manifest F         coverage manifest (bin/core-db-shrink-coverage.js manifest): under
                                'drop', a session is dropped only when its newest version's sha256
                                equals the manifest record for (source, session); every other
                                session is kept inline
  --no-coverage-guard           override the production refusal of a bare 'drop' (no manifest)
  --plan-out FILE               write the per-row plan (JSON Lines) and stop; may run with
                                --allow-live-read, so the transcript scan stays off downtime
  --plan FILE                   with --apply: trust the plan for rowid <= its maxRowid and scan only
                                the appended tail (refused if the plan no longer matches the source)
  --jobs N                      rowid-range children for --plan-out (default 1; production ~32)
  --instance-id ID              this box's instance id (member role; else read from instance_identity)
  --out PATH                    output file (default <db dir>/core.db.shrink-<ts>)
  --ts TS                       timestamp for output/backup names (default now)
  --apply                       build + verify the new file (does not touch --db)
  --swap                        after verify, swap the new file in, keeping the original
  --rollback TS                 restore core.db.pre-shrink-TS[*]
  --expect-own-hash HEX         refuse unless this box's own kept-set hash equals HEX
  --own-through-seq N           member: choose the kept set over own rows <= N (the primary's frozen
                                head) and carry every own row above N, in order, after it
  --allow-live-read             read a live file read-only (forbids --swap)
  --source-check                run the source PRAGMA quick_check (off by default: on a very large
                                core.db it does not finish inside 120 s, and the output is fully
                                verified regardless)
  --json                        machine-readable output
  --help                        this text

Internal (spawned by --jobs, not for direct use): --plan-shard --rowid-lo L --rowid-hi H --shard-out FILE
`;

function parseArgs(argv) {
  const options = { role: 'primary', transcripts: 'drop', json: false, apply: false, swap: false, ts: String(Date.now()) };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) throw new Error(`${arg} needs a value`);
      i += 1;
      return value;
    };
    switch (arg) {
      case '--db': options.db = next(); break;
      case '--role': options.role = next(); break;
      case '--transcripts': options.transcripts = next(); break;
      case '--keep-transcript-sessions': options.keepSessionsFile = next(); break;
      case '--coverage-manifest': options.coverageManifestFile = next(); break;
      case '--plan-out': options.planOut = next(); break;
      case '--plan': options.planFile = next(); break;
      case '--jobs': options.jobs = next(); break;
      case '--instance-id': options.selfInstanceId = next(); break;
      case '--out': options.out = next(); break;
      case '--ts': options.ts = next(); break;
      case '--rollback': options.rollback = next(); break;
      case '--expect-own-hash': options.expectOwnHash = next(); break;
      case '--own-through-seq': options.ownThroughSeq = Number(next()); break;
      case '--rowid-lo': options.rowidLo = next(); break;
      case '--rowid-hi': options.rowidHi = next(); break;
      case '--shard-out': options.shardOut = next(); break;
      case '--apply': options.apply = true; break;
      case '--swap': options.swap = true; break;
      case '--plan-shard': options.planShard = true; break;
      case '--no-coverage-guard': options.noCoverageGuard = true; break;
      case '--allow-live-read': options.allowLiveRead = true; break;
      case '--source-check': options.sourceCheck = true; break;
      case '--json': options.json = true; break;
      case '--help': case '-h': options.help = true; break;
      default: throw new Error(`unknown option: ${arg}`);
    }
  }
  return options;
}

function validate(options) {
  if (options.help) return;
  if (options.planShard) return; // internal shard mode: --db/--rowid-lo/--rowid-hi/--shard-out only
  if (!['primary', 'member'].includes(options.role)) throw new Error(`--role must be primary|member, got ${options.role}`);
  if (!['drop', 'latest'].includes(options.transcripts)) throw new Error(`--transcripts must be drop|latest, got ${options.transcripts}`);
  if (options.swap && !options.apply && !options.rollback) throw new Error('--swap requires --apply in the same run');
  if (options.swap && options.rollback) throw new Error('--swap and --rollback are mutually exclusive');
  if (options.planOut && options.planFile) throw new Error('--plan-out and --plan are mutually exclusive (write a plan, or consume one)');
  if (options.planOut && options.apply) throw new Error('--plan-out is a dry run: it writes the plan, it does not build an output file');
  if (options.planFile && !options.apply) throw new Error('--plan requires --apply');
  if (options.jobs !== undefined && (!Number.isInteger(Number(options.jobs)) || Number(options.jobs) < 1)) {
    throw new Error(`--jobs must be a positive integer, got ${options.jobs}`);
  }
  // --db is mandatory for every destructive mode: never guess which core.db to rebuild, swap or roll
  // back. A dry run may still default it.
  if ((options.apply || options.swap || options.rollback) && !options.db) {
    throw new Error('--db PATH is required with --apply/--swap/--rollback');
  }
  if (!options.db) options.db = path.join(getDataDir(), 'core.db');
  options.db = path.resolve(options.db);
  if (!options.out) options.out = `${options.db}.shrink-${options.ts}`;
  options.out = path.resolve(options.out);
  options.binPath = __filename;
  // The production gate keys off the REAL data dir (lib/data-dir.js): a `--transcripts drop` there must
  // carry a coverage manifest (or --no-coverage-guard). Fixtures / dev copies resolve elsewhere.
  options.production = options.db === path.join(getDataDir(), 'core.db');
  if (options.coverageManifestFile) options.coverageManifestMap = loadCoverageManifest(options.coverageManifestFile);
}

function fmt(bytes) {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = Number(bytes) || 0;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit += 1; }
  return `${value.toFixed(unit === 0 ? 0 : 2)} ${units[unit]}`;
}

function printTimings(timings, out) {
  for (const [name, ms] of Object.entries(timings)) {
    if (name === 'copyTablesPerTable') continue;
    out(`  ${name}: ${ms} ms`);
  }
}

/** The manifest-guard tally: sessions/bytes kept inline per reason, and dropped. */
function printManifestGuard(guard, out) {
  if (!guard) return;
  out('  manifest guard (transcripts drop):');
  out(`    keep-list        ${guard.reasons.keepList.sessions} session(s), ${fmt(guard.reasons.keepList.bytes)}`);
  out(`    not-in-manifest  ${guard.reasons.notInManifest.sessions} session(s), ${fmt(guard.reasons.notInManifest.bytes)}`);
  out(`    sha-changed      ${guard.reasons.shaChanged.sessions} session(s), ${fmt(guard.reasons.shaChanged.bytes)}`);
  out(`    dropped          ${guard.dropped.sessions} session(s), ${fmt(guard.dropped.bytes)}`);
}

function printPlan(report, out) {
  out(`plan: ${report.db} -> ${report.planOut}`);
  out(`  source size: ${fmt(report.sourceBytes)}`);
  out(`  rows: ${report.plan.rowCount} (max rowid ${report.plan.maxRowid}) over ${report.plan.shards} shard(s)`);
  out(`  facts: ${report.plan.count}  plan digest ${report.plan.digest}`);
  out(`  sources (${report.sources.length}):`);
  for (const source of report.sources) {
    out(`    ${source.sourceInstanceId} pool=${source.poolId} rows ${source.rowsNow} -> ${source.rowsKept}`
      + `  bytes ${fmt(source.bytesNow)} -> ${fmt(source.bytesKept)}  kept-hash ${source.keptSetHash}`);
  }
  out(`  totals: rows ${report.totals.rowsNow} -> ${report.totals.rowsKept}, bytes ${fmt(report.totals.bytesNow)} -> ${fmt(report.totals.bytesKept)}`);
  printManifestGuard(report.manifestGuard, out);
  for (const warning of report.warnings) out(`  warning: ${warning}`);
  out('  timings:');
  printTimings(report.timings, out);
}

function printDryRun(report, out) {
  out(`dry run: ${report.db}`);
  out(`  source size: ${fmt(report.sourceBytes)}`);
  if (report.role === 'member') out(`  self instance id: ${report.selfInstanceId}`);
  out(`  source check: ${report.quickCheck.skipped ? 'skipped' : (report.quickCheck.ok ? 'ok' : 'FAILED')} (${report.quickCheck.ms} ms)`);
  out(`  sources (${report.sources.length}):`);
  for (const source of report.sources) {
    out(`    ${source.sourceInstanceId} pool=${source.poolId} rows ${source.rowsNow} -> ${source.rowsKept}`
      + `  bytes ${fmt(source.bytesNow)} -> ${fmt(source.bytesKept)}  kept-hash ${source.keptSetHash}`);
  }
  out(`  totals: rows ${report.totals.rowsNow} -> ${report.totals.rowsKept}, bytes ${fmt(report.totals.bytesNow)} -> ${fmt(report.totals.bytesKept)}`);
  out(`  expected output: ${fmt(report.expectedOutputBytes)}`);
  printManifestGuard(report.manifestGuard, out);
  if (report.savedPlan) {
    out(`  plan: ${report.savedPlan.file} (max rowid ${report.savedPlan.header.maxRowid},`
      + ` ${report.savedPlan.verify.spotChecked} rowid(s) spot-checked, ${report.savedPlan.tailRows} appended row(s) scanned)`);
  }
  for (const warning of report.warnings) out(`  warning: ${warning}`);
  out('  timings:');
  printTimings(report.timings, out);
}

function printApply(report, out) {
  out(`apply: ${report.db} -> ${report.out}`);
  out(`  source size: ${fmt(report.sourceBytes)}`);
  out(`  output size: ${fmt(report.outputBytes)}`);
  out(`  source check: ${report.quickCheck.skipped ? 'skipped' : (report.quickCheck.ok ? 'ok' : 'FAILED')} (${report.quickCheck.ms} ms)`);
  out(`  verify: integrity=${report.verify.integrityOk ? 'ok' : 'FAILED'}`
    + ` foreign_key_check=${report.verify.fkViolations} violation(s)`
    + ` tables=${Object.keys(report.verify.perTable).length}`
    + ` fts=${Object.values(report.verify.fts).every((v) => v === 'ok') ? 'ok' : 'CHECK'}`);
  if (report.savedPlan) {
    out(`  plan: ${report.savedPlan.file} (max rowid ${report.savedPlan.header.maxRowid},`
      + ` ${report.savedPlan.verify.spotChecked} rowid(s) spot-checked, ${report.savedPlan.tailRows} appended row(s) scanned)`);
  }
  printManifestGuard(report.manifestGuard, out);
  for (const warning of report.warnings) out(`  warning: ${warning}`);
  out('  timings:');
  printTimings(report.timings, out);
  if (report.buildTimings) {
    out('  build timings:');
    printTimings(report.buildTimings, out);
  }
  if (report.swap) {
    out(`  swapped: original kept at ${report.swap.backup}`);
    out(`  rollback: ${report.swap.rollbackCommand}`);
  } else {
    out(`  not swapped; the original is untouched. Rollback command if you swap later:`
      + ` node bin/core-db-shrink.js --db ${report.db} --rollback ${report.ts}`);
  }
}

/**
 * Run the plan shard children — one per rowid range — in parallel, resolving when every one exits 0.
 * Launched through lib/process-launch.js#spawnStreaming (the repo's one launcher), so this file names
 * no raw launcher and `lib/process-launch.js:node:child_process` stays the registered role.
 */
async function runShardRanges(ranges, options) {
  await Promise.all(ranges.map(async (range) => {
    const handle = spawnStreaming(process.execPath, [
      options.binPath, '--plan-shard',
      '--db', options.db,
      '--rowid-lo', String(range.lo),
      '--rowid-hi', String(range.hi),
      '--shard-out', range.out,
    ], { cwd: process.cwd(), env: process.env, onChunk: () => { /* drain, never buffer */ } });
    const result = await handle.done;
    if (result.error) throw result.error;
    if (result.code !== 0) throw new Error(`plan shard (${range.lo},${range.hi}] exited ${result.code}`);
  }));
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  validate(options);
  const out = options.json ? () => {} : (line) => process.stdout.write(`${line}\n`);
  if (options.help) { process.stdout.write(USAGE); return 0; }

  // Internal shard mode: scan ONE rowid range of transcript rows and write its facts. Spawned by
  // runShardRanges above; never a user-facing mode.
  if (options.planShard) {
    if (!options.db || options.rowidLo === undefined || options.rowidHi === undefined || !options.shardOut) {
      throw new Error('--plan-shard needs --db, --rowid-lo, --rowid-hi and --shard-out');
    }
    writeShardFile(options.shardOut, scanPlanShard(options.db, options.rowidLo, options.rowidHi));
    return 0;
  }

  if (options.rollback) {
    const result = rollbackShrink(options);
    if (options.json) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    else out(`rollback: restored ${result.restoredFrom} (current moved to ${result.rolledBackTo})`);
    return 0;
  }

  options.keepSessions = readKeepSessions(options.keepSessionsFile);

  if (options.planOut) {
    options.planOut = path.resolve(options.planOut);
    const report = await runPlan({ ...options, runShards: runShardRanges });
    if (options.json) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    else printPlan(report, out);
    return report.ok ? 0 : 1;
  }

  const report = runShrink(options);
  report.ts = options.ts;
  if (options.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else if (report.mode === 'dry-run') {
    printDryRun(report, out);
  } else {
    printApply(report, out);
  }
  return report.ok ? 0 : 1;
}

main().then((code) => {
  process.exitCode = code;
}).catch((error) => {
  const message = error && error.message ? error.message : String(error);
  const partial = error && error.report ? { ...error.report, ok: false } : {};
  if (process.argv.includes('--json')) process.stdout.write(`${JSON.stringify({ ...partial, ok: false, error: message }, null, 2)}\n`);
  else process.stderr.write(`core-db-shrink: ${message}\n`);
  process.exitCode = 1;
});
