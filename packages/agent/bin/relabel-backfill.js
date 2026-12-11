#!/usr/bin/env node
'use strict';

// The one-shot historical relabel.
//
//   node bin/relabel-backfill.js --dry-run [--steps ai_assisted,accepted_finals,exemplar_dedupe,edit_pair_floor]
//   node bin/relabel-backfill.js --apply --log <path.jsonl> [--accepted-window-days N]
//   node bin/relabel-backfill.js --revert <path.jsonl>
//
// `exemplar_dedupe` is NOT a default step: it is the one-shot cleanup for exemplars
// that share an assistant draft, and `--revert` restores every row it revokes.
//
// `edit_pair_floor` is the same kind of one-shot: it revokes the stored `edit` pairs whose
// `after` is under the sentence floor the new `recordEditPair` guard enforces, so a fragment stops
// crowding out a whole-sentence pair. A `correction` span is exempt — the owner quoted it on purpose.
// Nothing is deleted and `--revert` restores every revoked row.
//
// The brain opens the normal way (`brain.ensureDb()`, so MEMDA_DATA_DIR is honoured); CTM's
// conversation store opens READ-ONLY through memory/ctm-session-context.js — this CLI never writes
// to CTM, and `--dry-run` writes nothing anywhere (no log file is created). The summary JSON is
// printed on stdout, including `router_hint`: the model-router half stores no labels, it
// rebuilds episodes.jsonl from the transcripts with the current classifiers.
//
// `--apply` refuses without an explicit `--log`: the revert log is the only way back, so its path is
// never guessed. Re-run to completion is safe — the second run changes 0 rows.

const path = require('node:path');

const brain = require('../brain');
const ctmSessionContext = require('../memory/ctm-session-context');
const {
  runRelabelBackfill,
  DEFAULT_STEPS,
  KNOWN_STEPS,
  DEFAULT_ACCEPTED_WINDOW_DAYS,
  ROUTER_HINT,
} = require('../memory/relabel-backfill');
const writingPack = require('../memory/writing-pack');

const VALUE_FLAGS = new Set(['--steps', '--accepted-window-days', '--log']);

function usage(message) {
  if (message) process.stderr.write(`relabel-backfill: ${message}\n`);
  process.stderr.write(
    'usage: node bin/relabel-backfill.js --dry-run|--apply|--revert <log> '
    + `[--steps ${KNOWN_STEPS.join(',')}] [--accepted-window-days N] [--log <path>]\n`,
  );
  process.exitCode = 2;
}

function parseArgs(argv) {
  const parsed = {
    mode: null,
    steps: [...DEFAULT_STEPS],
    acceptedWindowDays: DEFAULT_ACCEPTED_WINDOW_DAYS,
    logPath: null,
    revertLog: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === '--dry-run' || flag === '--apply') {
      if (parsed.mode && parsed.mode !== flag.slice(2)) return { error: 'pick exactly one of --dry-run / --apply / --revert' };
      parsed.mode = flag.slice(2);
      continue;
    }
    if (flag === '--revert') {
      if (parsed.mode) return { error: 'pick exactly one of --dry-run / --apply / --revert' };
      const value = argv[i + 1];
      if (!value || value.startsWith('--')) return { error: '--revert needs a log path' };
      i += 1;
      parsed.mode = 'revert';
      parsed.revertLog = value;
      continue;
    }
    if (VALUE_FLAGS.has(flag)) {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) return { error: `${flag} needs a value` };
      i += 1;
      if (flag === '--steps') {
        const steps = value.split(',').map((step) => step.trim()).filter(Boolean);
        if (!steps.length) return { error: `--steps needs at least one of ${KNOWN_STEPS.join(',')}` };
        const unknown = steps.filter((step) => !KNOWN_STEPS.includes(step));
        if (unknown.length) return { error: `unknown step ${unknown.join(', ')}; known: ${KNOWN_STEPS.join(',')}` };
        parsed.steps = steps;
      } else if (flag === '--accepted-window-days') {
        const days = Number(value);
        if (!Number.isFinite(days) || days <= 0) return { error: '--accepted-window-days needs a positive number' };
        parsed.acceptedWindowDays = days;
      } else {
        parsed.logPath = value;
      }
      continue;
    }
    return { error: `unknown argument ${flag}` };
  }
  if (!parsed.mode) return { error: 'pick one of --dry-run / --apply / --revert <log>' };
  return parsed;
}

function defaultLogPath() {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  // `brain.DATA_DIR` is the resolved MEMDA_DATA_DIR the brain itself will open (brain.js captures
  // it at load), so the log lands beside the data it describes.
  return path.join(brain.DATA_DIR, `relabel-backfill-${stamp}.jsonl`);
}

async function main(argv) {
  const args = parseArgs(argv);
  if (args.error) return usage(args.error);

  if (args.mode === 'apply' && !args.logPath) {
    // Print the path the operator would have gotten, then refuse: the log is the only way back.
    return usage(`--apply needs an explicit --log; the default location would be ${defaultLogPath()}`);
  }

  brain.ensureDb();
  const brainDb = brain.getDb();

  // The owner's Slack self-DM, resolved from the brain this CLI already opens (the same
  // resolution the pack uses). Unresolved -> null, and the accepted-finals step simply has no self-DM
  // row to drop.
  const selfDmChannel = writingPack.resolveSelfDmChannel(brainDb);

  let ctm = null;
  try {
    ctm = ctmSessionContext.openCtmDb({
      dbPath: ctmSessionContext.resolveCtmDbPath(process.env),
      readonly: true,
    });
  } catch (error) {
    // REPORT: no CTM store here -> the index is empty and no draft can be matched, so both steps
    // still run and the operator sees why in the counts (the alternative is a silent partial run).
    process.stderr.write(`relabel-backfill: CTM store unavailable (${error.code || error.message})\n`);
  }

  try {
    const result = await runRelabelBackfill({
      brainDb,
      ctmDb: (ctm && ctm.db) || null,
      nowMs: Date.now(),
      mode: args.mode,
      revertLog: args.revertLog,
      logPath: args.logPath,
      steps: args.steps,
      acceptedWindowDays: args.acceptedWindowDays,
      selfDmChannel,
      // The brain's own metadata writer, so an applied change replicates like any memory edit.
      updateMetadata: (id, text) => brain.updateMemoryMetadata(id, text),
    });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    if (result.error) process.exitCode = 2;
    return result;
  } finally {
    try { ctm?.close?.(); } catch { /* expected: a handle that never opened (CTM store absent) */ }
  }
}

if (require.main === module) {
  main(process.argv.slice(2)).catch((err) => {
    // REPORT: main is async; a rejection is printed and the run exits non-zero.
    process.stderr.write(`${err && err.stack ? err.stack : err}\n`);
    process.exitCode = 1;
  });
}

module.exports = { parseArgs, main, defaultLogPath, ROUTER_HINT };
