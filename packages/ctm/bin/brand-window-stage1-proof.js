#!/usr/bin/env node
'use strict';

// brand-window-stage1-proof -- the stage-1 scratch proof runner as a CLI. "Stage 1 — scratch
// (hermetic; no separate owner go)" runs seven assertions, A1-A7. Thin: the rule lives in
// ../lib/brand-window-stage1-proof.js, which this file parses argv for and prints.
//
//   node bin/brand-window-stage1-proof.js --scratch <dir> --base-commit <sha> [--repo <dir>] [--json]
//
// IT RUNS THE STAGE-1 SEVEN ASSERTIONS AGAINST A SCRATCH INSTANCE THE OPERATOR NAMES, and writes the
// receipt the brand window's `proof_not_green` precondition was missing:
//   <repo>/.memda/receipts/brand-window-stage1-proof.json   ({ ok, at, baseCommit, assertions })
// The scratch instance is named by `--scratch`; the harness writes its observation document at
// `<scratch>/stage1-proof/observations.json` and the runner reads it. The runner is READ-ONLY against
// everything except that receipt (and its own temp file): it never starts an instance, dials a port,
// pairs a machine or opens a window, it refuses a scratch path inside a real data home, and it never
// touches ports 3456/3457.
//
// EXIT CODES
//   0  PASS: every assertion A1-A7 is established and passing, and the receipt records ok: true.
//   1  FAIL: at least one assertion failed OR could not be established. The receipt is still written,
//      with every failing assertion named in its own row -- never just the first. A missing or
//      unreadable observation document lands here (fail-closed), not in the usage error below.
//   2  USAGE / BAD INPUT: an unknown flag, a flag with no value, a --base-commit that is not a 40-hex
//      commit id, or a --scratch that is missing, is not a directory, or is inside a real data home.
//      No receipt is written.
//
// OUTPUT. A human-readable report goes to stdout; failing assertions and usage go to stderr. `--json`
// prints the receipt object itself on stdout instead of the human report.

const {
  FULL_SHA_RE,
  runStage1Proof,
  receiptPath,
  defaultRepoRoot,
  scratchProblems,
  writeReceiptAtomic,
} = require('../lib/brand-window-stage1-proof');

const TOOL = 'brand-window-stage1-proof';
const EXIT_PASS = 0;
const EXIT_FAIL = 1;
const EXIT_USAGE = 2;

const USAGE = [
  `usage: ${TOOL} --scratch <dir> --base-commit <sha> [--repo <dir>] [--json]`,
  '',
  '  Runs the stage-1 (scratch) proof assertions A1-A7 against a scratch instance and writes',
  '  the stage-1 proof receipt the brand window\'s `proof_not_green` precondition reads.',
  '',
  '  --scratch <dir>      the scratch instance root the proof runs against (required). Its observation',
  '                       document, written by the stage-1 harness, is read from',
  '                       <dir>/stage1-proof/observations.json. A path inside a real data home',
  '                       (~/.memda, ~/.ctm, ~/.memda, ~/.memda-shadow/soak) is refused.',
  '  --base-commit <sha>  the 40-hex commit the run is against (required); written into the receipt.',
  '  --repo <dir>         repository root the receipt is written under (default: this checkout); the',
  '                       receipt lands at <dir>/.memda/receipts/brand-window-stage1-proof.json.',
  '  --json               print the raw receipt object instead of the human report.',
  '  --help               this text.',
  '',
  'exit: 0 pass | 1 failed or not established (receipt written) | 2 usage / bad input (no receipt)',
].join('\n');

class UsageError extends Error {}

function value(args, index, flag) {
  const next = args[index];
  if (typeof next !== 'string') throw new UsageError(`${flag} needs a value`);
  return next;
}

function parseArgs(argv) {
  const out = { scratch: undefined, baseCommit: undefined, repo: undefined, json: false, help: false };
  const args = Array.isArray(argv) ? argv : [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = String(args[i]);
    if (arg === '--json') out.json = true;
    else if (arg === '--help' || arg === '-h') out.help = true;
    else if (arg === '--scratch') { out.scratch = value(args, i + 1, '--scratch'); i += 1; }
    else if (arg.startsWith('--scratch=')) out.scratch = arg.slice('--scratch='.length);
    else if (arg === '--base-commit') { out.baseCommit = value(args, i + 1, '--base-commit'); i += 1; }
    else if (arg.startsWith('--base-commit=')) out.baseCommit = arg.slice('--base-commit='.length);
    else if (arg === '--repo') { out.repo = value(args, i + 1, '--repo'); i += 1; }
    else if (arg.startsWith('--repo=')) out.repo = arg.slice('--repo='.length);
    else throw new UsageError(`unknown argument ${arg}`);
  }
  return out;
}

function writeHumanReport(result, file, out) {
  out.write(`${TOOL}: ${result.ok ? 'PASS' : 'FAIL'}\n`);
  for (const row of result.assertions) out.write(`  ${row.id}: ${row.ok ? 'pass' : 'FAIL'}\n`);
  out.write(`receipt: ${file}\n`);
}

/**
 * Exit code and streams this bin writes. Returns 0/1/2 -- never throws. `io` is the injection seam
 * the unit test drives: `{ out, err, home, probes, readObservations, now, fs }`.
 */
async function main(argv, io = {}) {
  const out = io.out || process.stdout;
  const err = io.err || process.stderr;

  let args;
  try {
    args = parseArgs(argv);
  } catch (error) {
    err.write(`${TOOL}: ${(error && error.message) || error}\n${USAGE}\n`);
    return EXIT_USAGE;
  }
  if (args.help) {
    out.write(`${USAGE}\n`);
    return EXIT_PASS;
  }

  // Bad input, checked before anything is read or written: no receipt is produced for any of these.
  if (!FULL_SHA_RE.test(String(args.baseCommit || ''))) {
    err.write(`${TOOL}: --base-commit must be a 40-hex commit id (got ${JSON.stringify(args.baseCommit)})\n${USAGE}\n`);
    return EXIT_USAGE;
  }
  let problems;
  try {
    problems = await scratchProblems(args.scratch, { home: io.home });
  } catch (error) {
    err.write(`${TOOL}: the scratch path could not be checked -- ${(error && error.message) || error}\n`);
    return EXIT_USAGE;
  }
  if (problems.length) {
    err.write(`${TOOL}: unusable --scratch:\n`);
    for (const problem of problems) err.write(`  - ${problem}\n`);
    return EXIT_USAGE;
  }
  const repoRoot = args.repo !== undefined ? String(args.repo) : defaultRepoRoot();
  if (!repoRoot) {
    err.write(`${TOOL}: no repository root could be resolved; pass --repo <dir>\n${USAGE}\n`);
    return EXIT_USAGE;
  }
  const file = receiptPath(repoRoot);

  const result = await runStage1Proof({
    scratchRoot: args.scratch,
    baseCommit: args.baseCommit,
    probes: io.probes,
    readObservations: io.readObservations,
    now: io.now,
  });

  try {
    await writeReceiptAtomic(result, file, io.fs);
  } catch (error) {
    err.write(`${TOOL}: the receipt could not be written to ${file} -- ${(error && error.message) || error}\n`);
    return EXIT_USAGE;
  }

  if (args.json) out.write(`${JSON.stringify(result, null, 2)}\n`);
  else writeHumanReport(result, file, out);

  for (const row of result.assertions) {
    if (!row.ok) err.write(`failed: ${row.id}: ${row.detail}\n`);
  }
  return result.ok ? EXIT_PASS : EXIT_FAIL;
}

if (require.main === module) {
  main(process.argv.slice(2))
    .then((code) => { process.exitCode = code; })
    .catch((error) => {
      process.stderr.write(`${TOOL}: ${(error && error.stack) || error}\n`);
      process.exitCode = EXIT_USAGE;
    });
}

module.exports = { main, parseArgs, USAGE, TOOL, EXIT_PASS, EXIT_FAIL, EXIT_USAGE };
