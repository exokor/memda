'use strict';

// Side-effect-free argument parsing for runner meta-tests. Importing the full
// run-test-suite entry point creates its watchdog and run-scoped temp roots, which
// makes a unit assertion about argument dispatch accidentally become a runner
// lifecycle test.
function parseCliArgs(argv) {
  // `--base <ref>` scopes --changed to `<ref>...HEAD` (+ worktree edits). Default main;
  // the pre-commit gate passes HEAD~1 so a commit only re-runs the tests its staged
  // delta touches, not every test the whole branch has touched.
  const result = { files: [], changed: false, tier: undefined, full: false, base: 'main', slow: false, commitMode: false, noBroker: false, plan: undefined, gateInvocation: undefined, resumeFrom: undefined, noCache: false };
  let sawGateInvocation = false;
  const planValue = (value) => {
    if (typeof value !== 'string' || value.length === 0 || value.startsWith('--')) {
      throw new Error('Expected a nonempty path after --plan.');
    }
    return value;
  };
  // The prior gate phase's partial receipt a resumed release run reuses.
  // CLI argument only, like --plan/--gate-invocation; no env-var equivalent.
  const resumeValue = (value) => {
    if (typeof value !== 'string' || value.length === 0 || value.startsWith('--')) {
      throw new Error('Expected a nonempty path after --resume-from.');
    }
    return value;
  };
  const gateInvocationValue = (value) => {
    if (typeof value !== 'string' || value.trim().length === 0 || value.startsWith('--')) {
      throw new Error('Expected a nonempty path after --gate-invocation.');
    }
    if (sawGateInvocation && result.gateInvocation !== value) {
      throw new Error('Conflicting --gate-invocation values.');
    }
    sawGateInvocation = true;
    result.gateInvocation = value;
  };
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index];
    if (value === '--changed') {
      result.changed = true;
      continue;
    }
    // The only opt-out for the host-wide
    // capacity broker -- default ON in source, never an env flag.
    if (value === '--no-broker') {
      result.noBroker = true;
      continue;
    }
    // The one opt-out for the green-result cache -- a CLI
    // argument, never an env flag. Cache is ON by default in source.
    if (value === '--no-cache') {
      result.noCache = true;
      continue;
    }
    // The pre-commit gate passes this so the
    // slow-grouped-file exclusion generalises to ANY selected file with a recorded
    // duration > 60s (not just the two hardcoded groups) -- see
    // excludeSlowFilesByDuration in run-test-suite.js. --fast/--full never pass it.
    if (value === '--commit-mode') {
      result.commitMode = true;
      continue;
    }
    if (value === '--full') {
      result.full = true;
      continue;
    }
    if (value === '--slow') {
      result.slow = true;
      continue;
    }
    if (value === '--tier') {
      result.tier = argv[index + 1];
      index += 1;
      continue;
    }
    // The gate's persisted plan path -- tools/test-gate.sh's --plan
    // threaded through to the receipt as planPath. CLI argument only, no
    // env-var equivalent.
    if (value === '--plan') {
      result.plan = planValue(argv[index + 1]);
      index += 1;
      continue;
    }
    if (value.startsWith('--plan=')) {
      result.plan = planValue(value.slice('--plan='.length));
      continue;
    }
    if (value === '--gate-invocation') {
      gateInvocationValue(argv[index + 1]);
      index += 1;
      continue;
    }
    if (value.startsWith('--gate-invocation=')) {
      gateInvocationValue(value.slice('--gate-invocation='.length));
      continue;
    }
    if (value === '--resume-from') {
      result.resumeFrom = resumeValue(argv[index + 1]);
      index += 1;
      continue;
    }
    if (value.startsWith('--resume-from=')) {
      result.resumeFrom = resumeValue(value.slice('--resume-from='.length));
      continue;
    }
    if (value === '--base') {
      result.base = argv[index + 1];
      index += 1;
      continue;
    }
    if (value.startsWith('--base=')) {
      result.base = value.slice('--base='.length);
      continue;
    }
    if (value.startsWith('--tier=')) {
      result.tier = value.slice('--tier='.length);
      continue;
    }
    result.files.push(value);
  }
  if (result.tier && (result.files.length || result.changed)) {
    throw new Error('Choose --tier OR explicit test files/--changed; combining them would silently run the whole tier.');
  }
  return result;
}

module.exports = { parseCliArgs };
