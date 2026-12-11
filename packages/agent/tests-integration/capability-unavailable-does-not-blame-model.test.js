'use strict';

// Blame direction.
//
// The rule: a host capability being 'unavailable' is a HOST fact, never the
// model's failure. Forcing any registered capability unavailable must never
// move a run's terminal state toward 'blocked' or 'failed'. This file is
// PARAMETERIZED over the registry (enumerated at runtime via
// knownCapabilities()) so a future capability inherits the guarantee with
// no edit to this file.
//
// And the converse, which matters just as much: a
// gate that only proves the permissive direction is worthless. With the
// capability AVAILABLE, a missing screenshot must still fail.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// The four require(<PATH>) calls below use
// literal specifiers directly so the static require graph can see the edges; the
// *_PATH consts remain (require.resolve'd) purely for require.cache invalidation.
const HOST_CAPABILITIES_PATH = require.resolve('../coding/host-capabilities.js');
const ORCHESTRATOR_PATH = require.resolve('../coding-orchestrator.js');
const VERIFICATION_OUTCOME_PATH = require.resolve('../coding/goal/verification-outcome.js');

function freshModules() {
  delete require.cache[HOST_CAPABILITIES_PATH];
  delete require.cache[ORCHESTRATOR_PATH];
  delete require.cache[VERIFICATION_OUTCOME_PATH];
  // eslint-disable-next-line global-require, import/no-dynamic-require
  const hostCapabilities = require('../coding/host-capabilities.js');
  // eslint-disable-next-line global-require, import/no-dynamic-require
  const orchestrator = require('../coding-orchestrator.js');
  // eslint-disable-next-line global-require, import/no-dynamic-require
  const { projectVerificationOutcome } = require('../coding/goal/verification-outcome.js');
  return { hostCapabilities, orchestrator, projectVerificationOutcome };
}

// Registry ids to parameterize over, captured once at file load (a plain
// runtime read, not a hand-copied list — see the assertion below that this
// list came from knownCapabilities()).
const REGISTRY_SNAPSHOT = (() => {
  // eslint-disable-next-line global-require
  const hc = require('../coding/host-capabilities.js');
  return hc.knownCapabilities().map((c) => ({ id: c.id, tools: c.tools, evidenceClasses: c.evidenceClasses, eager: c.eager }));
})();

let cwd;
test.beforeEach(() => {
  cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-cap-blame-'));
});
test.afterEach(() => {
  if (cwd) { try { fs.rmSync(cwd, { recursive: true, force: true }); } catch { /* expected: already gone */ } }
  delete require.cache[HOST_CAPABILITIES_PATH];
  delete require.cache[ORCHESTRATOR_PATH];
  delete require.cache[VERIFICATION_OUTCOME_PATH];
});

const CONTRACT = { requiresFrontendValidation: true, taskKind: 'frontend-ui' };

test('meta: the parameterized ids below came from knownCapabilities() at runtime, not a hand-written list', () => {
  assert.ok(REGISTRY_SNAPSHOT.length > 0, 'expected at least one registered capability');
  assert.ok(REGISTRY_SNAPSHOT.some((c) => c.id === 'browser.headless'), 'sanity: expected browser.headless registered');
});

for (const spec of REGISTRY_SNAPSHOT) {
  test(`forcing '${spec.id}' unavailable never moves an acceptance run toward blocked/failed`, async () => {
    const { hostCapabilities, orchestrator } = freshModules();
    hostCapabilities.registerCapability({
      id: spec.id,
      tools: spec.tools,
      evidenceClasses: spec.evidenceClasses,
      eager: spec.eager,
      probe: async () => ({
        state: 'unavailable',
        reason: 'binary_missing',
        detail: `[test] '${spec.id}' forced unavailable for the blame-direction sweep.`,
        remedy: '',
        evidence: ['test double'],
        limitations: [],
      }),
    });

    const { runAcceptanceValidators } = orchestrator._test;
    // Non-browser.headless capabilities are not consumed by
    // runAcceptanceValidators at all (see the blame-direction
    // reasoning above), so to isolate "does forcing THIS capability
    // unavailable move report.ok toward false" from the UNRELATED
    // browser.headless real-host screenshot-evidence check (which fails on
    // its own whenever no screenshot was supplied, independent of any other
    // capability), we supply screenshot evidence for every id except
    // browser.headless itself. That keeps the screenshot validator a
    // constant pass/skip so only the capability under test can move
    // report.ok.
    const screenshots = spec.id === 'browser.headless' ? [] : [{ path: '/tmp/blame-fixture.png' }];
    const report = await runAcceptanceValidators({
      cwd,
      contract: CONTRACT,
      changedFiles: [],
      screenshots,
      toolCallHistory: [],
    });

    // The only capability runAcceptanceValidators actually gates on today is
    // 'browser.headless' (see coding-orchestrator.js runAcceptanceValidators).
    // For every OTHER capability, forcing it unavailable must be a no-op for
    // this validator run — report.ok must stay true (a validator that DID
    // start blaming an unrelated capability gap would be a real regression
    // this loop catches).
    if (spec.id === 'browser.headless') {
      assert.equal(report.ok, true, `browser.headless unavailable must skip, not fail, the run`);
      const screenshotValidator = report.validators.find((v) => v.name === 'frontend.screenshot_evidence');
      assert.equal(screenshotValidator?.status, 'skipped_capability_unavailable');
    } else {
      assert.equal(report.ok, true,
        `forcing '${spec.id}' unavailable moved report.ok to false — a capability with no acceptance-validator ` +
        `gate must never be able to fail a run. concerns=${JSON.stringify(report.concerns)}`);
    }
  });
}

// A verification-ladder rung for `capability_unavailable` was deliberately NOT
// built. Codex derives capability from declarative sources only — provider
// capabilities, model input modalities, and EnvironmentConnectionState — and
// nowhere infers a capability requirement from command text. The only way to
// mark a ladder rung capability-blocked would have been to guess from the
// command string (`playwright|cypress|…`), which has no analogue in codex and
// could not fire for rungs anyway, since manifestHooksAt() emits the
// wrapper (`npm run --silent test`) rather than the script body. The blame
// direction for the browser case is enforced by the acceptance validators
// above, which read an authoritative probe result rather than a guess.

// ─── The converse (non-negotiable): available + missing evidence still fails ─

test('converse: with browser.headless AVAILABLE, a missing screenshot still fails the run (permissive-only gate would be worthless)', async () => {
  const { hostCapabilities, orchestrator } = freshModules();
  hostCapabilities.registerCapability({
    id: 'browser.headless',
    tools: ['browser_screenshot', 'browser_smoke_test'],
    evidenceClasses: ['verification'],
    probe: async () => ({
      state: 'available',
      reason: '',
      detail: 'Headless Chrome at /usr/bin/chromium produced a DOM artifact.',
      remedy: '',
      evidence: ['test double'],
      limitations: [],
    }),
  });

  const { runAcceptanceValidators } = orchestrator._test;
  const report = await runAcceptanceValidators({
    cwd,
    contract: CONTRACT,
    changedFiles: [],
    screenshots: [],
    toolCallHistory: [],
  });

  assert.equal(report.ok, false, 'capability available + no screenshot evidence must still fail');
  const screenshotValidator = report.validators.find((v) => v.name === 'frontend.screenshot_evidence');
  assert.equal(screenshotValidator?.ok, false);
  assert.notEqual(screenshotValidator?.status, 'skipped_capability_unavailable');
});

test('converse: projectVerificationOutcome for an actual verification failure (unrelated to capability) is still failed/blocked, never softened', () => {
  const { projectVerificationOutcome } = freshModules();
  const failed = projectVerificationOutcome({
    verification: {
      status: 'failed',
      planId: 'plan-1',
      workspaceRevision: 3,
      checks: [{
        checkId: 'c1',
        requirementIds: ['r1'],
        status: 'failed',
        command: 'npm test',
        projectRoot: '/tmp/proj',
        exitCode: 1,
        outputDigest: 'a'.repeat(64),
        timestamp: new Date().toISOString(),
        resultRef: 'ref-1',
      }],
    },
  });
  assert.equal(failed.outcome, 'failed');
  assert.equal(failed.pass, false);

  const unusable = projectVerificationOutcome({ verification: null });
  assert.equal(unusable.outcome, 'blocked');
  assert.equal(unusable.pass, false);
});
