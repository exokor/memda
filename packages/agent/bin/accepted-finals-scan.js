#!/usr/bin/env node
'use strict';

// The accepted-finals scan.
//
//   node bin/accepted-finals-scan.js [--dry-run] [--window-hours N] [--threshold X]
//
// Pairs the owner's SENT messages with the assistant drafts they came from (memory/accepted-finals.js)
// and records the owner's own text as a `writing_exemplar` (origin 'accepted_final'). The brain is
// opened the normal way (`brain.ensureDb()`); CTM's conversation store is opened READ-ONLY through
// memory/ctm-session-context.js. Nothing is written with `--dry-run`.
//
// SCHEDULING IS OUT OF SCOPE: the natural home is the Memda scheduler's daily
// maintenance set in lib/scheduler.js beside the brain-retention / daily-backup jobs, which the lead
// will wire — this CLI is the manual/first-run door.

const brain = require('../brain');
const ctmSessionContext = require('../memory/ctm-session-context');
const { scanAcceptedFinals, DEFAULT_WINDOW_MS } = require('../memory/accepted-finals');
const writingPack = require('../memory/writing-pack');

const HOUR_MS = 60 * 60 * 1000;
const VALUE_FLAGS = new Set(['--window-hours', '--threshold']);

function usage(message) {
  if (message) process.stderr.write(`accepted-finals-scan: ${message}\n`);
  process.stderr.write(
    'usage: node bin/accepted-finals-scan.js [--dry-run] [--window-hours N] [--threshold 0.6]\n',
  );
  process.exitCode = 2;
}

function parseArgs(argv) {
  const parsed = { dryRun: false, windowMs: DEFAULT_WINDOW_MS, threshold: undefined };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === '--dry-run') {
      parsed.dryRun = true;
      continue;
    }
    if (VALUE_FLAGS.has(flag)) {
      const value = Number(argv[i + 1]);
      if (!Number.isFinite(value)) return { error: `${flag} needs a number` };
      i += 1;
      if (flag === '--window-hours') parsed.windowMs = value * HOUR_MS;
      else parsed.threshold = value;
      continue;
    }
    return { error: `unknown argument ${flag}` };
  }
  return parsed;
}

async function main(argv) {
  const args = parseArgs(argv);
  if (args.error) return usage(args.error);

  brain.ensureDb();
  const brainDb = brain.getDb();

  // The owner's Slack self-DM, resolved from the brain this CLI already opens.
  const selfDmChannel = writingPack.resolveSelfDmChannel(brainDb);

  let ctm = null;
  try {
    ctm = ctmSessionContext.openCtmDb({
      dbPath: ctmSessionContext.resolveCtmDbPath(process.env),
      readonly: true,
    });
  } catch (error) {
    // REPORT: no CTM store here -> owner rows alone can be listed, but nothing can be matched, so the
    // scan still runs (drafts = []) and the operator sees why in the counts.
    process.stderr.write(`accepted-finals-scan: CTM store unavailable (${error.code || error.message})\n`);
  }

  try {
    const result = await scanAcceptedFinals({
      brainDb,
      ctmDb: (ctm && ctm.db) || null,
      nowMs: Date.now(),
      windowMs: args.windowMs,
      selfDmChannel,
      ...(args.threshold === undefined ? {} : { threshold: args.threshold }),
      dryRun: args.dryRun,
    });
    process.stdout.write(
      `${args.dryRun ? 'dry-run ' : ''}scanned=${result.scanned} matched=${result.matched} `
      + `recorded=${result.recorded.length} skipped=${result.skipped}\n`,
    );
    for (const id of result.recorded) process.stdout.write(`  ${id}\n`);
  } finally {
    try { ctm?.close?.(); } catch { /* expected: a handle that never opened (CTM store absent) */ }
  }
  return undefined;
}

if (require.main === module) {
  main(process.argv.slice(2)).catch((err) => {
    // REPORT: main is async; a rejection is printed and the run exits non-zero.
    process.stderr.write(`${err && err.stack ? err.stack : err}\n`);
    process.exitCode = 1;
  });
}

module.exports = { parseArgs, main };
