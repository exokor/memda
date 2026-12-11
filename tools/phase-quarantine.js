#!/usr/bin/env node
'use strict';

// phase-quarantine.js (ratchet failures are quarantined too, so main stays green): the ONE decision the gate runners share for a PHASE-level quarantine entry.
//
// The landing responder (packages/ctm/lib/landing/auto-quarantine.js) writes phase entries into
// the ROOT ledger tests/quarantine.json under the fixed spelling (do not change it):
//   whole gate phase:            { file: "phase:<phaseName>", test: "(phase)",   ...six fields... }
//   one lint command in a phase: { file: "phase:<phaseName>", test: "<lint cmd>", ...six fields... }
// This helper is the runner side of that contract, in one place so tools/test-gate.sh (a phase's exit
// status) and tools/lint-parallel.js (one lint command inside a chain) can never disagree about what an
// entry means:
//   * a `(phase)` entry excuses the whole phase, but ONLY for a lint phase (a test phase's
//     failure is covered by its test identities, never excused wholesale);
//   * a per-command entry excuses exactly that lint command inside its lint phase;
//   * a per-command entry ALSO excuses a TEST phase, but ONLY when the caller proves a single named
//     STEP failed (--step) and the entry names exactly that step -- the step form tools/test-gate.sh
//     passes for a phase whose `&&` tail printed its one `phase-step-failed: <phase>=<step>` marker.
//     The `(phase)` sentinel is NEVER honoured for a test phase;
//   * RELEASE mode refuses all of them -- the same refusal tools/test-process-launcher.js makes for
//     test records, so a release/nightly run never turns a real red green;
//   * an entry past its `expires` stops quarantining and is printed loudly.
//
// CLI: node tools/phase-quarantine.js --ledger <quarantine.json> --phase <name> --exit <n>
//                                   [--cmd <lint cmd>] [--step] [--lint-phase]
// Exit 0 = the phase/command is quarantined (its printed lines are evidence). Exit 1 = it is not --
// a caller keeps today's FAIL. Every line the gate shows comes from here, so the spelling lives once.
//
// The root ledger path is `path.join(repoRoot, 'tests', 'quarantine.json')`, DERIVED from this file's
// own location (never cwd) -- the same rule tools/exemption-expiry-lint.js uses for the root ledger, and
// the same relative spelling in this checkout and in the tools->memda-oss export. `CTM_GATE_QUARANTINE_PATH`
// is a test seam only (tools/ is outside both flag-read configs' roots, so a raw read is the rule here).

const fs = require('node:fs');
const path = require('node:path');

const quarantineLib = require('./quarantine-lib');

const SCRIPT_ROOT = __dirname;
const REPO_ROOT = path.resolve(SCRIPT_ROOT, '..');

// Mirror of tools/lib-test-env.js:1102 / tools/test-process-launcher.js's release verdict: release mode is
// EXACTLY these two flags, never a truthy read of anything else.
function isReleaseRun(env = process.env) {
  return env.CTM_TEST_RELEASE_MODE === '1' || env.MEMDA_TEST_RELEASE_MODE === '1';
}

function rootLedgerPath(repoRoot = REPO_ROOT, env = process.env) {
  const override = env.CTM_GATE_QUARANTINE_PATH;
  if (override) return path.resolve(repoRoot, override);
  return path.join(repoRoot, 'tests', 'quarantine.json');
}

// Is this phase a LINT phase? A name ending in `-lint`, plus `privacy` -- the same set as
// tools/test-gate.sh#is_lint_phase and packages/ctm/lib/landing/never-block.js#isLintPhase
// (release-contracts is deliberately excluded: it runs test files).
const LINT_PHASE_NAMES = Object.freeze(['privacy']);
function isLintPhaseName(name) {
  return typeof name === 'string' && (name.endsWith('-lint') || LINT_PHASE_NAMES.includes(name));
}

// The PURE decision. `data` is a `loadQuarantine` result ({ entries, expired }); `expired` may be
// absent (a missing ledger). Returns { honoured, lines } -- lines are the exact bytes the caller
// prints, in order.
//
// `step` (a boolean, default false) is the CALLER's assertion that a TEST phase failed at exactly one
// named STEP of its `&&` tail, with NO test identity: only then may the per-command entry `cmd` --
// the step name -- excuse it. `cmd` alone never relaxes, and a caller that forgets `--step` gets
// today's refusal.
function decidePhaseQuarantine({ data, phase, exitCode, lintPhase, release, cmd, step = false }) {
  const lines = [];
  const expired = ((data && data.expired) || [])
    .filter((entry) => quarantineLib.isPhaseFile(entry.file) && quarantineLib.phaseNameFromFile(entry.file) === phase);
  for (const line of quarantineLib.expiredLines({ expired })) lines.push(line);

  if (!phase) return { honoured: false, lines };
  // Release mode refuses phase quarantine, exactly as the test-record launcher does. The refusal
  // is silent BY DESIGN (no entry exists on a release run's ledger) -- the EXPIRED lines above still
  // print, because an expired entry never excuses anything anyway.
  if (release) return { honoured: false, lines };

  const index = quarantineLib.buildQuarantineIndex((data && data.entries) || []);
  const entry = quarantineLib.findPhaseQuarantine(index, phase, cmd);
  if (!entry) return { honoured: false, lines };
  if (!lintPhase) {
    // The step form: a TEST phase's failure is covered by its test identities, never wholesale. The
    // ONE exception is a caller-proved step failure: `--step` set AND the matched entry naming exactly
    // that step. findPhaseQuarantine also falls back to the `(phase)` sentinel, so the entry's own
    // `test` is re-checked -- a sentinel (or a step entry naming a DIFFERENT step) stays refused.
    if (!step || !cmd || entry.test !== cmd) {
      lines.push(`[test-gate] quarantine entry ignored for test phase ${phase}`);
      return { honoured: false, lines };
    }
    lines.push(`[test-gate] QUARANTINED phase=${phase} step=${cmd} exit=${exitCode} (${entry.evidence})`);
    return { honoured: true, lines, entry };
  }
  lines.push(`[test-gate] QUARANTINED phase=${phase} exit=${exitCode} (${entry.evidence})`);
  return { honoured: true, lines, entry };
}

// Loads the ledger and decides. A MALFORMED ledger is reported on stderr and treated as "nothing
// quarantined" (never a silent excuse): the nightly (tools/flaky-report.js --nightly-check) and the
// runners already fail on a schema problem, so the gate never needs to turn one into a green phase.
function evaluatePhaseQuarantine({ ledger, phase, exitCode, lintPhase, release, cmd, step }) {
  let data = { entries: [] };
  try {
    data = quarantineLib.loadQuarantine(ledger);
  } catch (error) {
    // REPORT: a ledger the runner refuses is loud on stderr and excuses nothing.
    process.stderr.write(`[test-gate] phase quarantine ledger unreadable (${ledger}): ${error && error.message ? error.message : error}\n`);
  }
  return decidePhaseQuarantine({ data, phase, exitCode, lintPhase, release, cmd, step });
}

function parseArgs(argv) {
  const opts = { ledger: null, phase: null, exitCode: 0, lintPhase: false, cmd: null, step: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--ledger') opts.ledger = argv[++i];
    else if (arg === '--phase') opts.phase = argv[++i];
    else if (arg === '--exit') opts.exitCode = Number(argv[++i]);
    else if (arg === '--cmd') opts.cmd = argv[++i];
    else if (arg === '--step') opts.step = true;
    else if (arg === '--lint-phase') opts.lintPhase = true;
  }
  // A phase name ending in `-lint` is a lint phase even without the flag, so a caller that forgets it
  // still can never honour a `(phase)` entry for a test phase.
  if (isLintPhaseName(opts.phase)) opts.lintPhase = true;
  return opts;
}

function main(argv = process.argv.slice(2)) {
  const opts = parseArgs(argv);
  if (!opts.ledger || !opts.phase) {
    process.stderr.write('usage: node tools/phase-quarantine.js --ledger <quarantine.json> --phase <name> --exit <n> [--cmd <cmd>] [--step] [--lint-phase]\n');
    process.exitCode = 2;
    return;
  }
  const decision = evaluatePhaseQuarantine({
    ledger: opts.ledger,
    phase: opts.phase,
    exitCode: opts.exitCode,
    lintPhase: opts.lintPhase,
    release: isReleaseRun(),
    cmd: opts.cmd,
    step: opts.step,
  });
  if (decision.lines.length) process.stdout.write(`${decision.lines.join('\n')}\n`);
  process.exitCode = decision.honoured ? 0 : 1;
}

if (require.main === module) main();

module.exports = {
  SCRIPT_ROOT,
  REPO_ROOT,
  isReleaseRun,
  rootLedgerPath,
  isLintPhaseName,
  decidePhaseQuarantine,
  evaluatePhaseQuarantine,
  parseArgs,
  main,
};
