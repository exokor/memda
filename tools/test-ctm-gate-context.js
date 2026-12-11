'use strict';

// CTM's own adapter between the runner entrypoint and the shared gate contracts it
// already consumes: the persisted-plan consumer (./test-plan-consumer.js), the
// gate-invocation tree resolver (./test-runner-adapter.js#resolveTree) and the
// evidence record API (./test-gate-coverage.js). It owns exactly the three
// gate-specific responsibilities that used to sit inline in
// packages/ctm/bin/run-test-suite.js (plan load + planned-selection
// projection, successful-empty finalization, process-level error projection), so
// the runner keeps only discovery/dispatch/lifecycle.
//
// The invocation normalization below is a VALUE adapter: the parsed object is
// produced by the CTM runner's own copied parser, which stays that runner's
// dependency -- this module never imports it, so a root-bin fixture keeps its own
// parser identity.
//
// Repo-root tools/ is deliberate: the native mini fixture copies the root tools/
// directory wholesale and the CLI fixture symlinks it, so no per-file copy-list
// entry is needed for either. This module is a developer entrypoint's helper, not
// release surface -- never add it to RELEASE_SURFACE.rootRuntimeFiles.

const path = require('node:path');

const { isAdmissionError, ADMISSION_EXIT_CODE, formatAdmissionFailure, failurePrimaryExitCode } = require('./test-slot-broker.js');
const { resolveRepoRootByBinDir } = require('../packages/shared/repo-root.js');
const gateCoverage = require('./test-gate-coverage.js');
const { loadExecutionPlan, plannedTestsForProject, mergePlannedTests } = require('./test-plan-consumer.js');
const testRunnerAdapter = require('./test-runner-adapter.js');

function gateEvidencePreflightError() {
  const error = new Error('gate invocation preflight is invalid');
  error.code = 'TEST_GATE_EVIDENCE_INVALID';
  error.exitCode = 3;
  return error;
}

// The runner dispatches on the parsed shape only after --gate-invocation is an
// absolute identity, so the gate record's caller-relative path is resolved once
// here (against the invocation's own cwd) instead of at each call site.
function normalizeGateInvocation(parsed) {
  if (parsed.gateInvocation !== undefined) parsed.gateInvocation = path.resolve(parsed.gateInvocation);
  return parsed;
}

// Captures the gate identity at --changed entry: the plan (eagerly loaded, exactly
// where the runner used to load it, so a bad plan still fails before any selection
// work) and the invocation directory. `projectRoot` is the CTM project directory.
function createCtmGateContext(parsed, projectRoot) {
  const planPath = parsed.plan;
  const gateInvocation = parsed.gateInvocation;
  let executionPlan = null;
  if (planPath != null) {
    try {
      executionPlan = loadExecutionPlan(planPath);
    } catch (error) {
      if (gateInvocation !== undefined) throw gateEvidencePreflightError();
      throw error;
    }
  }

  return Object.freeze({
    // Union of the legacy (graph/stem/direct) selection with this project's required
    // planned rows. Only the projection is gate-bound: a plan/discovery mismatch is a
    // gate-evidence failure under --gate-invocation, and the original error identity
    // otherwise.
    merge(legacyFiles, allTests) {
      let plannedFiles;
      try {
        plannedFiles = plannedTestsForProject(executionPlan, {
          project: 'ctm',
          projectDir: 'packages/ctm',
          allTests,
        });
      } catch (error) {
        if (gateInvocation !== undefined) throw gateEvidencePreflightError();
        throw error;
      }
      return mergePlannedTests({ legacyFiles, plannedFiles });
    },
    // A --changed run that selected nothing still owes the gate a successful-empty
    // record; a run with no gate invocation owns no record and stays a no-op.
    completeEmpty() {
      if (gateInvocation === undefined) return;
      let repoRoot;
      let tree;
      try {
        // The repository root, probed upwards from the project directory this runner was started in
        // (packages/shared/repo-root.js#resolveRepoRootByBinDir): the CTM project directory differs
        // between the tools tree and the OSS export (<repo>/packages/ctm), so
        // `projectRoot/..` is the repo root in one tree and <repo>/packages in the other. Anchored on
        // projectRoot rather than on this module's own __dirname because a fixture may symlink its
        // bin directory at another checkout's (tests-integration/test-impact-graph.test.js does), and
        // a required module resolves to its realpath: __dirname would then name the other tree, while
        // the project directory is the one path this runner owns. In tools both spellings agree --
        // neither packages/ctm/ nor packages/agent/ carries a tools/bounded.js for the probe to stop on.
        repoRoot = resolveRepoRootByBinDir(projectRoot);
        tree = testRunnerAdapter.resolveTree(repoRoot);
      } catch {
        throw gateEvidencePreflightError();
      }
      gateCoverage.completeEmptyGateInvocation(gateInvocation, {
        repoRoot,
        projectRoot,
        tree,
        planPath,
      });
    },
  });
}

// The runner's process-level error projection: an admission failure keeps the
// broker's own fixed text and exit code, then a gate-evidence failure gets its
// fixed message and exit 3 (never the raw error), and anything else is the plain
// uncaught-error trace with exit 1.
//
// An admission primary that already RECORDED a genuine FAIL row leaves as
// the FAIL exit (1) -- never the INCONCLUSIVE 3 graded "no test failed". The
// shared tools/test-slot-broker.js#failurePrimaryExitCode owns that rule; a
// gate-evidence failure is not a test verdict and keeps its fixed exit 3.
function reportCtmRunnerError(error) {
  const admission = isAdmissionError(error);
  const evidence = gateCoverage.isGateEvidenceError(error);
  console.error(admission
    ? formatAdmissionFailure('test-suite', error)
    : (evidence ? '[test-suite] gate evidence invalid' : `[test-suite] uncaught error: ${error.stack || error.message}`));
  process.exitCode = evidence ? 3 : (admission ? failurePrimaryExitCode(error) : 1);
}

module.exports = {
  normalizeGateInvocation,
  createCtmGateContext,
  mergePlannedTests,
  reportCtmRunnerError,
};
