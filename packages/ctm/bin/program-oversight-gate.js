#!/usr/bin/env node
'use strict';

// THE OVERSIGHT GATE — the census `--check` as a lint step, over a fixture, never over
// the live store.
//
//   node packages/ctm/bin/program-oversight-gate.js                 # the lint step
//   node packages/ctm/bin/program-oversight-gate.js --data-dir <dir> # check a store you built
//   node packages/ctm/bin/program-oversight-gate.js --write-golden   # the ratchet's generator
//
// WHAT IT DOES. It builds the checked-in corpus (bin/program-oversight-fixture.js)
// into a temp dir, runs bin/program-oversight-census.js#main IN PROCESS with
// `--check --thresholds lint/oversight-metrics.json`, and exits non-zero NAMING the metric that
// breached a threshold (or that could not be computed at all — a metric the schema cannot
// support is a refusal, never a pass). Nothing here reads `~/.memda`: the corpus is the fixture and
// the thresholds are the checked-in ratchet, so the answer is the same on every box.
//
// EXIT CODES: 0 = every gated metric passes · 1 = a metric breached its threshold, or the check
// refused (`check_unsupported`) · 2 = bad input (unknown flag, unreadable thresholds, fixture failed).
//
// THE RATCHET. `--write-golden` regenerates `packages/ctm/lint/oversight-metrics.json`
// and is the ONLY writer of it: the file is reached through `bash tools/regen-golden.sh
// oversight-metrics` (regen-golden.sh passes `--write-golden` for this target), so it moves in its own
// isolated commit like every other checked-in golden. The golden is a PURE PROJECTION of the two
// constants below plus the corpus's measured ratios — regenerate it and you get the same bytes — and
// write mode refuses unless the corpus actually passes, so a golden can never record a breach.
//
// WHY THE DRIFT BASELINE. The three thresholds are the gate; the recorded ratios are the RATCHET
// on the census's own metric RULES (the census supports exactly this with `--unchanged-max`): a change
// to how a ratio is computed moves the fixture's number, the drift row fails, and the remedy is a
// deliberate, isolated regen — not a silent improvement or a silent regression.
//
// The build/run/cleanup split is deliberate: `runCheck` takes a store directory, so the meta-tests
// (tests/program-oversight-gate.test.js) drive the SAME in-process path the lint step runs, only
// against their own inverse fixtures instead of the good one.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const census = require('./program-oversight-census');
const { buildGoodFixture } = require('./program-oversight-fixture');

const PROJECT_ROOT = path.resolve(__dirname, '..');
const GOLDEN_REL = 'lint/oversight-metrics.json';
const GOLDEN_PATH = path.join(PROJECT_ROOT, GOLDEN_REL);
const FIXTURE_PREFIX = 'program-oversight-gate-';

// The three thresholds, at the measured values (0.60 / 0.10 / 0.60), and the drift
// tolerance. The corpus is deterministic (fixed timestamps, fixed rows), so an unchanged census
// reproduces these ratios exactly: `unchanged_max: 0` makes the baseline an EQUALITY pin on the
// metrics the gate watches, which is what a ratchet over a fixed corpus must be.
const THRESHOLDS = Object.freeze({
  unacked_max: 0.6,
  unverified_completed_max: 0.1,
  stall_response_min: 0.6,
  unchanged_max: 0,
});

const USAGE = `usage:
  node bin/program-oversight-gate.js [--data-dir <dir>] [--thresholds <json>] [--json]
  node bin/program-oversight-gate.js --write-golden

  --data-dir <dir>        check THIS store (a directory holding core.db) instead of building the
                          fixture — how the meta-tests drive an inverse fixture through the same path.
  --thresholds <json>     thresholds + drift baseline (default ${GOLDEN_REL}, resolved against this
                          project's root, never the cwd).
  --json                  print the census's JSON document (with its check block) instead of the
                          human summary.
  --write-golden          regenerate ${GOLDEN_REL} from the fixture's measured ratios. Refuses
                          unless the corpus passes, so the golden never records a breach. Reached
                          through \`bash tools/regen-golden.sh oversight-metrics\`.
  --help                  this text.
`;

class UsageError extends Error {}

function parseArgs(argv) {
  const out = { dataDir: null, thresholdsPath: null, thresholdsExplicit: false, json: false, writeGolden: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--data-dir') {
      out.dataDir = argv[i + 1];
      if (out.dataDir === undefined) throw new UsageError('missing value for --data-dir');
      i += 1;
    } else if (arg.startsWith('--data-dir=')) out.dataDir = arg.slice('--data-dir='.length);
    else if (arg === '--thresholds') {
      out.thresholdsPath = argv[i + 1];
      if (out.thresholdsPath === undefined) throw new UsageError('missing value for --thresholds');
      out.thresholdsExplicit = true;
      i += 1;
    } else if (arg.startsWith('--thresholds=')) {
      out.thresholdsPath = arg.slice('--thresholds='.length);
      out.thresholdsExplicit = true;
    }
    else if (arg === '--json') out.json = true;
    else if (arg === '--write-golden') out.writeGolden = true;
    else if (arg === '--help' || arg === '-h') out.help = true;
    else throw new UsageError(`unknown argument: ${arg}`);
  }
  // A relative --thresholds is the caller's, so it resolves against the cwd; the DEFAULT is this
  // lint's own file, which the lint chain spawns with cwd = the project dir and the gate script in
  // bin/ — resolving it here keeps both callers pointing at one file.
  if (!out.thresholdsPath) out.thresholdsPath = GOLDEN_PATH;
  return out;
}

function sink() {
  let text = '';
  return {
    write(chunk) { text += chunk; return true; },
    get text() { return text; },
  };
}

/**
 * Run the census's real `--check` entry point over one store, in process, with both sinks captured.
 *
 * TWO MODES, one threshold set. With `drift` (the lint step, and the `--write-golden` ratchet) the
 * golden file supplies the thresholds AND the corpus's recorded ratios, so the run also pins the
 * census's own metric RULES (`--unchanged-max`). Without it — a caller-supplied `--data-dir`, which is
 * how the meta-tests drive their inverse fixtures — the thresholds apply and the drift pin does
 * not: the recorded ratios are a property of THIS corpus, so holding another store to them would fail
 * every abuse case for the wrong reason (its ratios differ by construction).
 */
function runCheck({ dataDir, thresholdsPath = GOLDEN_PATH, json = false, drift = true }) {
  const argv = ['--data-dir', dataDir, '--check'];
  if (drift) argv.push('--thresholds', thresholdsPath);
  else {
    argv.push('--unacked-max', String(THRESHOLDS.unacked_max),
      '--unverified-completed-max', String(THRESHOLDS.unverified_completed_max),
      '--stall-response-min', String(THRESHOLDS.stall_response_min));
  }
  if (json) argv.push('--json');
  const stdout = sink();
  const stderr = sink();
  const code = census.main(argv, { stdout, stderr });
  return { code, stdout: stdout.text, stderr: stderr.text };
}

/** The metric ids/paths a check refused or failed on, in census order (for the failure header). */
function namedMetrics(check) {
  return [
    ...(check.failures || []).map((row) => `${row.metric} (${row.path})`),
    ...(check.unsupported || []).map((row) => `${row.metric} (unsupported: ${row.reason}`
      + `${row.missing && row.missing.length ? `: missing ${row.missing.join(', ')}` : ''})`),
  ];
}

function parseCheckDocument(stdout) {
  try {
    return JSON.parse(stdout);
  } catch {
    return null; // expected: a bad --thresholds / missing store prints an error object this gate re-reports
  }
}

/** The thresholds + drift baseline, in one fixed key order so a regen is byte-reproducible. */
function goldenDocument(ratios) {
  const baseline = {};
  for (const gate of census.GATES) baseline[gate.path] = ratios[gate.path];
  return {
    unacked_max: THRESHOLDS.unacked_max,
    unverified_completed_max: THRESHOLDS.unverified_completed_max,
    stall_response_min: THRESHOLDS.stall_response_min,
    unchanged_max: THRESHOLDS.unchanged_max,
    baseline,
  };
}

/** Measure the corpus with the thresholds ONLY (no drift: the golden cannot ratchet itself). */
function measureRatios(dataDir) {
  const stdout = sink();
  const stderr = sink();
  const argv = ['--data-dir', dataDir, '--check', '--json',
    '--unacked-max', String(THRESHOLDS.unacked_max),
    '--unverified-completed-max', String(THRESHOLDS.unverified_completed_max),
    '--stall-response-min', String(THRESHOLDS.stall_response_min)];
  const code = census.main(argv, { stdout, stderr });
  const doc = parseCheckDocument(stdout.text);
  const check = doc && doc.check;
  if (!check) return { code: 2, error: `the census printed no check block${stderr.text ? `: ${stderr.text.trim()}` : ''}` };
  if (check.status !== 'ok') {
    return { code: 1, error: `the corpus does not pass its own thresholds: ${namedMetrics(check).join(', ')}` };
  }
  const ratios = {};
  for (const row of check.evaluated) ratios[row.path] = row.value;
  for (const gate of census.GATES) {
    if (typeof ratios[gate.path] !== 'number') return { code: 1, error: `the corpus has no value for ${gate.path}` };
  }
  return { code: 0, ratios };
}

function writeGolden(ratios, io) {
  const text = `${JSON.stringify(goldenDocument(ratios), null, 2)}\n`;
  fs.writeFileSync(GOLDEN_PATH, text);
  io.stdout.write(`[program-oversight-gate] wrote ${GOLDEN_REL}\n`);
  for (const gate of census.GATES) io.stdout.write(`  ${gate.path} = ${ratios[gate.path]}\n`);
  return 0;
}

/**
 * Run the gate over one store directory: the census check, with the gate's own header naming every
 * metric it failed or refused on.
 *
 * The census is always asked for its JSON document (the only form that carries the check block), and
 * the human summary is rendered from it through the census's OWN renderer — so a failure line reads
 * exactly as the tool would have printed it, plus this gate's one-line verdict.
 */
function checkStore({ dataDir, thresholdsPath, json = false, drift = true }, io) {
  const result = runCheck({ dataDir, thresholdsPath, json: true, drift });
  const doc = parseCheckDocument(result.stdout);
  const check = doc && doc.check;
  if (json) {
    io.stdout.write(result.stdout);
  } else {
    if (result.code === 0) {
      io.stdout.write('[program-oversight-gate] OK — every gate passes'
        + ` (thresholds: ${drift ? GOLDEN_REL : 'the built-in defaults'})\n`);
    } else {
      const named = check ? namedMetrics(check) : [];
      const status = check ? check.status : 'input_error';
      io.stdout.write(`[program-oversight-gate] ${status.toUpperCase()}`
        + `${named.length ? ` — ${named.join(', ')}` : ''}\n`);
    }
    io.stdout.write(check ? census.renderCheck(check) : result.stdout);
  }
  if (result.stderr) io.stderr.write(result.stderr);
  return result.code;
}

function withTempFixture(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), FIXTURE_PREFIX));
  try {
    buildGoodFixture(dir);
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function main(argv = process.argv.slice(2), io = {}) {
  const stdout = io.stdout || process.stdout;
  const stderr = io.stderr || process.stderr;
  let args;
  try {
    args = parseArgs(argv);
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    stderr.write(`program-oversight-gate: ${error.message}\n${USAGE}`);
    return 2;
  }
  if (args.help) {
    stdout.write(USAGE);
    return 0;
  }

  if (args.writeGolden) {
    const measured = withTempFixture((dir) => measureRatios(dir));
    if (measured.code !== 0) {
      stderr.write(`program-oversight-gate: refusing to write ${GOLDEN_REL} — ${measured.error}\n`);
      return measured.code;
    }
    return writeGolden(measured.ratios, { stdout, stderr });
  }

  // A caller's own store is checked against the thresholds; the drift pin rides only when this
  // gate built the corpus (or the caller asked for a thresholds file by name). See runCheck.
  if (args.dataDir) {
    return checkStore(
      { dataDir: args.dataDir, thresholdsPath: args.thresholdsPath, json: args.json, drift: args.thresholdsExplicit },
      { stdout, stderr },
    );
  }
  return withTempFixture((dir) => checkStore(
    { dataDir: dir, thresholdsPath: args.thresholdsPath, json: args.json, drift: true },
    { stdout, stderr },
  ));
}

if (require.main === module) {
  process.exitCode = main(process.argv.slice(2));
}

module.exports = {
  GOLDEN_PATH,
  GOLDEN_REL,
  THRESHOLDS,
  USAGE,
  checkStore,
  goldenDocument,
  main,
  measureRatios,
  parseArgs,
  runCheck,
};
