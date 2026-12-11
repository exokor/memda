#!/usr/bin/env node
'use strict';

// The manual /
// first-run door for the pair store.
//
//   node bin/writing-pairs-build.js --surface chat|email|text|document [--target N] [--dry-run] [--json]
//
// A build is per SURFACE, not per register — one mixed `message` register would let a busy surface
// crowd out a quiet one, so each surface samples only its own rows. `--dry-run` samples the
// candidates and prints the counts WITHOUT an LLM call and WITHOUT a write; a real run
// neutralizes in batches of `BATCH` through `completeForRole` (task `writing-pairs-build`) and stores
// one `writing_pair` row per pair.
//
// The brain is opened the normal way (`brain.ensureDb()` -> `brain.getDb()`), read-WRITE, exactly as
// bin/accepted-finals-scan.js does: this process must never open a second writer.

const brain = require('../brain');
const writingPairs = require('../memory/writing-pairs');

const SURFACES = writingPairs.PAIR_SURFACES;
const VALUE_FLAGS = new Map([['--surface', 'surface'], ['--target', 'target']]);

const HELP = [
  'writing-pairs-build: build the neutral->original pair store for one surface.',
  '',
  'usage: node bin/writing-pairs-build.js --surface chat|email|text|document [--target 200] [--dry-run] [--json]',
  '',
  `  --surface <${SURFACES.join('|')}>`,
  '                                 which pair surface to build (required)',
  '  --target <count>               live pairs to keep for this surface (default 200; the build only',
  '                                 fills the shortfall, so a rerun is a no-op)',
  '  --dry-run                      sample candidates and print the counts; no LLM call, no write',
  '  --json                         print the JSON result instead of the one-line summary',
  '  --help                         print this help and exit 0',
  '',
  'Exit code: 0 on success, 2 for a usage error.',
].join('\n');

function parseArgs(argv) {
  const opts = { json: false, help: false, dryRun: false, target: writingPairs.PAIR_TARGET };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = String(argv[i]);
    if (flag === '--json' || flag === '--help' || flag === '--dry-run') {
      if (flag === '--json') opts.json = true;
      else if (flag === '--help') opts.help = true;
      else opts.dryRun = true;
      continue;
    }
    if (!VALUE_FLAGS.has(flag)) return { error: `unknown argument ${argv[i]}` };
    const value = argv[i + 1];
    if (value == null || value === '' || String(value).startsWith('--')) return { error: `${flag} needs a value` };
    i += 1;
    if (flag === '--surface') {
      opts.surface = String(value).trim().toLowerCase();
      if (!SURFACES.includes(opts.surface)) return { error: `--surface ${SURFACES.join('|')} is required` };
    } else {
      if (!/^\d+$/.test(String(value))) return { error: '--target must be a non-negative integer' };
      opts.target = Number(value);
    }
  }
  if (!opts.help && !opts.surface) return { error: `--surface ${SURFACES.join('|')} is required` };
  return opts;
}

function formatSummary(result) {
  const skipped = result.skipped || { fact_mismatch: 0, duplicate: 0, llm_error: 0 };
  const parts = [
    `surface=${result.surface}`,
    `register=${result.register}`,
    `written=${result.written}`,
    `fact_mismatch=${skipped.fact_mismatch}`,
    `duplicate=${skipped.duplicate}`,
    `llm_error=${skipped.llm_error}`,
  ];
  if (result.diversity) parts.push(`diversity=${result.diversity}`);
  if (result.already_paired != null) parts.push(`already_paired=${result.already_paired}`);
  if (result.target != null) parts.push(`target=${result.target}`);
  if (result.existing != null) parts.push(`existing=${result.existing}`);
  if (result.candidates != null) parts.push(`candidates=${result.candidates}`);
  if (result.gap) parts.push(`gap=${result.gap}`);
  return parts.join(' ');
}

/**
 * @param {string[]} argv
 * @param {{stdout?:object, stderr?:object, buildPairs?:Function, planBuild?:Function, initBrain?:Function}} [deps]
 */
async function main(argv, deps = {}) {
  const out = deps.stdout || process.stdout;
  const err = deps.stderr || process.stderr;
  const opts = parseArgs(argv);
  if (opts.error) {
    err.write(`writing-pairs-build: ${opts.error}\n${HELP}\n`);
    process.exitCode = 2;
    return;
  }
  if (opts.help) {
    out.write(`${HELP}\n`);
    return;
  }

  // The role resolver and its provider clients read provider rows from the brain, so the brain is
  // opened FIRST -- the same order bin/accepted-finals-scan.js and bin/writing-eval.js use. Nothing
  // closes it: the brain module owns that connection.
  (deps.initBrain || (() => brain.ensureDb()))();
  const brainDb = (deps.getDb || (() => brain.getDb()))();

  if (opts.dryRun) {
    const plan = (deps.planBuild || writingPairs.planBuild)({ surface: opts.surface, target: opts.target, brainDb });
    const result = {
      dry_run: true,
      surface: plan.surface,
      register: plan.register,
      target: opts.target,
      existing: plan.existing,
      shortfall: plan.shortfall,
      candidates: plan.candidates.length,
      already_paired: plan.already_paired,
      gap: plan.gap ?? null,
    };
    out.write(opts.json ? `${JSON.stringify(result, null, 2)}\n` : `dry-run ${formatSummary(result)}\n`);
    return;
  }

  const result = await (deps.buildPairs || writingPairs.buildPairs)({
    surface: opts.surface,
    target: opts.target,
    brainDb,
  });
  out.write(opts.json ? `${JSON.stringify(result, null, 2)}\n` : `${formatSummary(result)}\n`);
}

if (require.main === module) {
  main(process.argv.slice(2)).catch((error) => {
    // REPORT: a hard failure (no brain, an exhausted provider chain, a write error) is not a result --
    // say so on stderr and exit non-zero rather than printing made-up counts.
    process.stderr.write(`writing-pairs-build: ${error && error.stack ? error.stack : error}\n`);
    process.exitCode = 1;
  });
}

module.exports = { parseArgs, formatSummary, main, HELP };
