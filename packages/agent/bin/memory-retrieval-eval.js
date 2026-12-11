#!/usr/bin/env node
'use strict';

// The EVAL CLI.
//
//   node packages/agent/bin/memory-retrieval-eval.js --set <dir> [--split holdout|tune|all] [--mode cassette|live]
//        [--cassette-only] [--no-judge-new] [--routing-brain <path>] [--baseline <name>]
//        [--write-baseline <name>] [--accept-regression "<reason>"] [--aa] [--env KEY=VAL ...] [--json]
//   exit 0 PASS · 1 FAIL (significant drop) · 2 INCONCLUSIVE (n, judged gap, stale set) · 3 error
//
// ALL the work lives in `eval/memory-replay/evaluate.js` (which reuses the ONE runner) — this bin
// only owns argv, the process wiring and the exit code, exactly as `bin/memory-retrieval-freeze.js`
// does for the freeze CLI.
//
// PRIVATE STAYS PRIVATE: stdout carries metrics, CIs, Δ, adjusted p-values, the
// verdict, counts, ids and hashes only — never a prompt or a note. The run record under `runs/` is the
// one place with per-turn ids, and it is written 0600 inside the private set directory.
//
// NO CHILD PROCESSES. `--env` is applied to `process.env` for the length of the run and restored in a
// `finally`; the flags it reaches are read at call time (`lib/env-flags.js#boolFlag`), so no
// fresh process is needed. The git rev is read out of `.git`
// directly, so there is no process role to register with `tools/register-stabilization-surfaces.js`
// (the same rule `bin/memory-retrieval-freeze.js` documents).

const evaluate = require('../eval/memory-replay/evaluate');

/**
 * One eval run. Every seam is injectable for the tests (`{ brain, buildBrain, routingBrain,
 * completeForRole, planComplete, verifyComplete, judgeComplete, cassette, sleep, now, output, err,
 * gitRev, B }`); production uses none of them.
 *
 * @returns {Promise<number>} the exit code
 */
async function main(argv = process.argv.slice(2), deps = {}) {
  try {
    return await evaluate.main(argv, deps);
  } catch (error) {
    const err = deps.err || process.stderr;
    err.write(`memory-retrieval-eval: ${(error && error.message) || error}\n`);
    return evaluate.EXIT.error;
  }
}

if (require.main === module) {
  main().then((code) => { process.exitCode = code; }, (error) => {
    process.stderr.write(`memory-retrieval-eval: ${(error && error.message) || error}\n`);
    process.exitCode = evaluate.EXIT.error;
  });
}

module.exports = { main, parseArgs: evaluate.parseArgs, USAGE: evaluate.USAGE, EXIT: evaluate.EXIT };
