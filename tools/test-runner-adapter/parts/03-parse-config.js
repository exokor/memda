'use strict';
const S = require('../state');
const fs = require('node:fs');
const path = require('node:path');



function parseConfigArg(argv) {
  if (argv.length !== 2 || argv[0] !== '--config') {
    throw new Error('usage: node tools/test-runner-adapter.js --config <path>');
  }
  const config = JSON.parse(fs.readFileSync(path.resolve(argv[1]), 'utf8'));
  if (Object.hasOwn(config, 'baseEnv')) throw new Error('runner config must not serialize ambient environment data');
  return config;
}

// Fail closed: the exit code is 1 until a receipt (or an error) settles, and an exit
// before any settle (event loop drained with the run promise pending) is reported and
// forced to 1 instead of the default 0 that once let a red suite pass the gate.
function runAdapterCli(run, proc = process) {
  let settled = false;
  proc.exitCode = 1;
  proc.once('exit', () => {
    if (settled) return;
    proc.stderr.write('[test-runner-adapter] exited before a verdict (event loop drained)\n');
    proc.exitCode = 1;
  });
  return run().then(
    (receipt) => { settled = true; proc.exitCode = receipt.exitCode; },
    (error) => {
      settled = true;
      const admission = S.isAdmissionError(error);
      const evidence = S.gateCoverage.isGateEvidenceError(error);
      const diagnostic = evidence
        ? '[test-runner-adapter] gate invocation evidence is invalid'
        : (admission ? S.formatAdmissionFailure('test-runner-adapter', error) : `[test-runner-adapter] ${error.stack || error.message}`);
      proc.stderr.write(`${diagnostic}\n`);
      // An admission/infrastructure primary that already recorded a genuine FAIL
      // row leaves as the FAIL exit (1), never the INCONCLUSIVE admission exit. The ONE
      // shared rule lives in tools/test-slot-broker.js#failurePrimaryExitCode -- a
      // gate-evidence failure is not a test verdict and keeps its fixed exit 3.
      proc.exitCode = evidence ? S.ADMISSION_EXIT_CODE : (admission ? S.failurePrimaryExitCode(error) : 1);
    },
  );
}
exports.parseConfigArg = parseConfigArg;
exports.runAdapterCli = runAdapterCli;
