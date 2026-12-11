#!/usr/bin/env node
'use strict';

// conversation-v25-budget-probe.js — the live-copy half of the migration proof.
// DEV-ONLY. tests-integration/migrations-v25-conversation-provenance.test.js
// already covers the synthetic 200k-row case; this script is the OTHER half
// -- proving the migration's wall-clock budget and idempotence
// against a copy of the REAL primary database, which no automated test can
// materialize (the live row shapes, sizes and skew this repo's synthetic
// fixture cannot fully reproduce).
//
// Never opens a path under ~/.memda read-write (CLAUDE.md: "never call
// db.initDb() bare"; root CLAUDE.md: never touch the live DB in place).
// Two ways to get a safe copy in hand:
//   --copy-of <path>          a path the CALLER already copied elsewhere.
//                              Refused if it still resolves under ~/.memda --
//                              that is not a copy, it is the live tree (or a
//                              live-adjacent path), and this script will not
//                              trust the caller's word for it.
//   --source <path> --scratch <dir>
//                              this script copies --source (default
//                              ~/.memda/data/task-manager.db) into --scratch
//                              itself, via fs.copyFileSync (read-only against
//                              the source) — --scratch is refused if it also
//                              resolves under ~/.memda.
//
// Runs the real migration ladder's initDb() against the copy twice: once to
// measure the v25 rebuild (elapsed ms + the promptsReclassified/rowsRebuilt/
// turnsRederived stats migrateToV25 already logs), once more immediately
// after to prove idempotence — the second run's ladder finds schema_version
// already at 25 and does not re-invoke migrateToV25 at all, i.e. "rebuilds
// nothing" in the strongest sense (not merely a fast no-op inside the
// migration, but no migration attempt at all).
//
// CLI: node bin/conversation-v25-budget-probe.js [--source <path>]
//        [--scratch <dir>] [--copy-of <path>] [--json]
//
// The controller runs this against a real primary snapshot and records the
// printed numbers (this script ships + unit-tests the argument/refusal
// contract only — see tests/conversation-v25-budget-probe.test.js).

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function memdaHomeDir() {
  return path.resolve(os.homedir(), '.memda');
}

// True when `p` resolves to (or inside) ~/.memda -- the one directory this
// script is never allowed to open a db from in place.
function isUnderMemdaHome(p) {
  const memdaHome = memdaHomeDir();
  const resolved = path.resolve(p);
  return resolved === memdaHome || resolved.startsWith(`${memdaHome}${path.sep}`);
}

function defaultSourcePath() {
  return path.join(memdaHomeDir(), 'data', 'task-manager.db');
}

function parseArgs(argv) {
  const opts = { source: defaultSourcePath(), scratch: null, copyOf: null, json: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--source') { opts.source = argv[i += 1]; }
    else if (arg === '--scratch') { opts.scratch = argv[i += 1]; }
    else if (arg === '--copy-of') { opts.copyOf = argv[i += 1]; }
    else if (arg === '--json') { opts.json = true; }
    else throw new Error(`conversation-v25-budget-probe: unknown argument ${JSON.stringify(arg)}`);
  }
  return opts;
}

// Copies `srcPath` plus any sibling domain files next to it (core.db,
// telemetry.db, and each one's -wal/-shm — see lib/domain-db-paths.js;
// conversation_text_items_v2 itself lives in the firehose domain, which
// physically stays the base file, but schema_version/settings live in the
// core domain sibling when the split is on) into `destDir`. Read-only
// against the source directory; never opens anything there.
function copyDbAndSiblings(srcPath, destDir) {
  if (!fs.existsSync(srcPath)) {
    throw new Error(`conversation-v25-budget-probe: --source does not exist: ${srcPath}`);
  }
  fs.mkdirSync(destDir, { recursive: true });
  const srcDir = path.dirname(srcPath);
  const srcBase = path.basename(srcPath);
  const destPath = path.join(destDir, srcBase);
  if (fs.existsSync(destPath)) {
    throw new Error(`conversation-v25-budget-probe: refusing to overwrite an existing copy at ${destPath}`);
  }
  const siblingPrefixes = [srcBase, 'core.db', 'telemetry.db'];
  let entries = [];
  try {
    entries = fs.readdirSync(srcDir, { withFileTypes: true });
  } catch (error) {
    throw new Error(`conversation-v25-budget-probe: cannot list --source's directory: ${error.message}`);
  }
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const matchesSibling = siblingPrefixes.some(
      (prefix) => entry.name === prefix || entry.name.startsWith(`${prefix}-`) || entry.name.startsWith(`${prefix}.`),
    );
    if (!matchesSibling) continue;
    fs.copyFileSync(path.join(srcDir, entry.name), path.join(destDir, entry.name));
  }
  return destPath;
}

// The refusal contract this script exists to enforce: resolve a
// safe, already-copied db path, or throw. Never touches the source in a
// writable mode either way — copyDbAndSiblings only ever reads it.
function resolveSafeCopyPath(opts) {
  if (opts.copyOf) {
    if (isUnderMemdaHome(opts.copyOf)) {
      throw new Error(
        `conversation-v25-budget-probe: --copy-of must not resolve under ~/.memda (got ${path.resolve(opts.copyOf)}) `
        + '-- that is the live tree, not a copy. Pass a path already copied into a scratchpad directory.',
      );
    }
    if (!fs.existsSync(opts.copyOf)) {
      throw new Error(`conversation-v25-budget-probe: --copy-of does not exist: ${opts.copyOf}`);
    }
    return opts.copyOf;
  }
  if (!opts.scratch) {
    throw new Error(
      'conversation-v25-budget-probe: --scratch <dir> is required unless --copy-of is given '
      + '(this script copies the source itself; it never opens ~/.memda in place)',
    );
  }
  if (isUnderMemdaHome(opts.scratch)) {
    throw new Error(`conversation-v25-budget-probe: --scratch must not resolve under ~/.memda (got ${path.resolve(opts.scratch)})`);
  }
  // --source is exempt from the refusal by design (the default IS under ~/.memda);
  // only --scratch and --copy-of are checked.
  return copyDbAndSiblings(opts.source, opts.scratch);
}

const V25_STATS_LINE_RE = /\[db\] Schema migrated to v25 \(conversation provenance: (.+)\)/;
const V25_NOOP_LINE_RE = /\[db\] Schema migrated to v25 \(conversation provenance: item store already at the v25 shape or absent/;

function parseStatsFromLine(line) {
  const stats = {};
  for (const match of line.matchAll(/(\w+)=(\d+)/g)) {
    stats[match[1]] = Number(match[2]);
  }
  return stats;
}

// Runs dbModule.initDb(copyPath), capturing console.log lines (never
// inherited stdout — this is a library call, not a spawned process) to pull
// out migrateToV25's own stats line without reaching into db.js internals.
// Size of `<db>-wal` right now, or 0 when there is no sidecar (checkpointed).
function walBytes(dbPath) {
  try {
    return fs.statSync(`${dbPath}-wal`).size;
  } catch {
    /* expected: no -wal sidecar means a checkpointed database, i.e. 0 bytes. */
    return 0;
  }
}

function runInitDbCapturingV25Stats(dbModule, copyPath) {
  const originalLog = console.log;
  const lines = [];
  console.log = (...args) => { lines.push(args.join(' ')); };
  // v25 raises cache_size to -262144 (256 MiB) and puts temp b-trees in memory
  // for the duration of the rebuild. Those pragmas are NOT changed on a guess:
  // this probe reports what they actually cost, so a future change to them has
  // a measured before and after. RSS is the process's peak footprint proxy
  // around the migration; the WAL sidecar is the disk the rebuild leaves behind.
  const rssBeforeBytes = process.memoryUsage().rss;
  const walBeforeBytes = walBytes(copyPath);
  const startedAtMs = Date.now();
  try {
    dbModule.initDb(copyPath);
  } finally {
    console.log = originalLog;
  }
  const elapsedMs = Date.now() - startedAtMs;
  const rssAfterBytes = process.memoryUsage().rss;
  const walAfterBytes = walBytes(copyPath);
  const statsLine = lines.find((line) => V25_STATS_LINE_RE.test(line));
  const ranNoop = lines.some((line) => V25_NOOP_LINE_RE.test(line));
  const stats = statsLine ? parseStatsFromLine(V25_STATS_LINE_RE.exec(statsLine)[1]) : null;
  return {
    elapsedMs,
    stats,
    ranNoop,
    ranMigration: Boolean(statsLine),
    rssBeforeBytes,
    rssAfterBytes,
    rssDeltaBytes: rssAfterBytes - rssBeforeBytes,
    walBeforeBytes,
    walAfterBytes,
  };
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const copyPath = resolveSafeCopyPath(opts);

  // Required late (after arg validation) so a --help-shaped invocation, or a
  // refusal, never even loads db.js -- this script's unit tests exercise the
  // refusal paths without a real db.js environment in play.
  // eslint-disable-next-line global-require
  const dbModule = require('../db');

  let first;
  let second;
  try {
    first = runInitDbCapturingV25Stats(dbModule, copyPath);
    second = runInitDbCapturingV25Stats(dbModule, copyPath);
  } finally {
    try { dbModule.closeDb(); } catch { /* expected: best-effort handle close; the two runs' own results already carry the outcome */ }
  }

  const idempotent = !second.ranMigration;
  const result = {
    copyPath,
    firstRun: {
      elapsedMs: first.elapsedMs, ranMigration: first.ranMigration, stats: first.stats,
      rssBeforeBytes: first.rssBeforeBytes, rssAfterBytes: first.rssAfterBytes,
      rssDeltaBytes: first.rssDeltaBytes,
      walBeforeBytes: first.walBeforeBytes, walAfterBytes: first.walAfterBytes,
    },
    secondRun: {
      elapsedMs: second.elapsedMs, ranMigration: second.ranMigration, stats: second.stats,
      rssBeforeBytes: second.rssBeforeBytes, rssAfterBytes: second.rssAfterBytes,
      rssDeltaBytes: second.rssDeltaBytes,
      walBeforeBytes: second.walBeforeBytes, walAfterBytes: second.walAfterBytes,
    },
    idempotent,
  };

  if (opts.json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }
  if (!first.ranMigration) {
    process.stdout.write(`[conversation-v25-budget-probe] the copy was already at v25 (or has no item store) -- nothing to time\n`);
  } else {
    process.stdout.write(
      `[conversation-v25-budget-probe] first run: ${first.elapsedMs}ms, `
      + `promptsReclassified=${first.stats.promptsReclassified ?? 'n/a'}, `
      + `rowsRebuilt=${first.stats.rowsRebuilt ?? 'n/a'}, turnsRederived=${first.stats.turnsRederived ?? 'n/a'}\n`,
    );
  }
  const mib = (bytes) => (Number(bytes || 0) / (1024 * 1024)).toFixed(1);
  process.stdout.write(
    `[conversation-v25-budget-probe] first run cost: rss ${mib(first.rssBeforeBytes)} -> `
    + `${mib(first.rssAfterBytes)} MiB (delta ${mib(first.rssDeltaBytes)} MiB), `
    + `wal ${mib(first.walBeforeBytes)} -> ${mib(first.walAfterBytes)} MiB\n`,
  );
  process.stdout.write(
    `[conversation-v25-budget-probe] second run: ${second.elapsedMs}ms, ranMigration=${second.ranMigration} `
    + `-> idempotent=${idempotent}\n`,
  );
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    process.stderr.write(`[conversation-v25-budget-probe] ${error.message}\n`);
    process.exitCode = 1;
  }
}

module.exports = {
  parseArgs, isUnderMemdaHome, defaultSourcePath, resolveSafeCopyPath, copyDbAndSiblings,
  parseStatsFromLine, V25_STATS_LINE_RE, V25_NOOP_LINE_RE, walBytes,
  runInitDbCapturingV25Stats,
};
