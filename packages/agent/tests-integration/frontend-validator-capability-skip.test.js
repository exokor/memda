'use strict';

// A validator may not fail a run for evidence the host cannot produce.
//
// runAcceptanceValidators()'s `frontend.screenshot_evidence` and
// `frontend.browser_runtime` validators used to fail EVERY frontend task on
// a browser-incapable host, unconditionally — the exact shape of a live
// session's "Unsolved / Blocked" report. This file exercises the fix: when
// the `browser.headless` host capability (packages/agent/coding/host-capabilities.js)
// is 'unavailable', both validators resolve to a skip instead of a failure.
//
// The load-bearing assertion in this file: when the capability IS
// available, a missing screenshot must still fail the run with the EXACT
// SAME strings as before this fix. That assertion is copied verbatim from the
// pre-fix source (coding-orchestrator.js, the `hasScreenshot` branch).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const HOST_CAPABILITIES_PATH = require.resolve('../coding/host-capabilities.js');
const ORCHESTRATOR_PATH = require.resolve('../coding-orchestrator.js');

// Fresh module instances per test: host-capabilities.js is a singleton
// registry (module-scope Maps) and coding-orchestrator.js requires it
// lazily-but-still-cached inside runAcceptanceValidators(), so overriding
// 'browser.headless' for a test requires clearing BOTH from the require
// cache first — otherwise a stale cached verdict or a stale require() bound
// to the pre-override registry could leak between tests/files.
function freshOrchestrator({ browserHeadlessState } = {}) {
  delete require.cache[HOST_CAPABILITIES_PATH];
  delete require.cache[ORCHESTRATOR_PATH];
  // eslint-disable-next-line global-require, import/no-dynamic-require
  const hostCapabilities = require(HOST_CAPABILITIES_PATH);
  if (browserHeadlessState) {
    hostCapabilities.registerCapability({
      id: 'browser.headless',
      tools: ['browser_screenshot', 'browser_smoke_test'],
      evidenceClasses: ['verification'],
      probe: async () => ({
        state: browserHeadlessState,
        reason: browserHeadlessState === 'unavailable' ? 'binary_missing' : '',
        detail: browserHeadlessState === 'unavailable'
          ? 'No Chromium-based browser found at standard install paths.'
          : 'Headless Chrome at /usr/bin/chromium produced a DOM artifact.',
        remedy: browserHeadlessState === 'unavailable'
          ? 'Install Chrome, Chromium, Edge, or Brave, or set MEMDA_CHROME_PATH.'
          : '',
        evidence: ['test double'],
        limitations: [],
      }),
    });
  }
  // eslint-disable-next-line global-require, import/no-dynamic-require
  const orchestrator = require(ORCHESTRATOR_PATH);
  return { orchestrator, hostCapabilities };
}

let cwd;
test.beforeEach(() => {
  cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-frontend-cap-skip-'));
});
test.afterEach(() => {
  if (cwd) fs.rmSync(cwd, { recursive: true, force: true });
  delete require.cache[HOST_CAPABILITIES_PATH];
  delete require.cache[ORCHESTRATOR_PATH];
});

const CONTRACT = { requiresFrontendValidation: true, taskKind: 'frontend-ui' };

// ───────────────────────────────────────────────────────────────

test('capability unavailable + frontend change -> both validators skipped, report.ok true, exactly one capability-gap concern', async () => {
  const { orchestrator } = freshOrchestrator({ browserHeadlessState: 'unavailable' });
  const { runAcceptanceValidators } = orchestrator._test;

  const report = await runAcceptanceValidators({
    cwd,
    contract: CONTRACT,
    changedFiles: [],
    screenshots: [],
    toolCallHistory: [],
  });

  assert.equal(report.ok, true, 'a skip must never set report.ok = false');

  const screenshotValidator = report.validators.find((v) => v.name === 'frontend.screenshot_evidence');
  const runtimeValidator = report.validators.find((v) => v.name === 'frontend.browser_runtime');
  assert.ok(screenshotValidator, 'frontend.screenshot_evidence validator must be present');
  assert.ok(runtimeValidator, 'frontend.browser_runtime validator must be present');
  assert.equal(screenshotValidator.ok, true);
  assert.equal(runtimeValidator.ok, true);
  assert.equal(screenshotValidator.status, 'skipped_capability_unavailable');
  assert.equal(runtimeValidator.status, 'skipped_capability_unavailable');

  const capabilityConcerns = report.concerns.filter((c) => c.includes('browser.headless'));
  assert.equal(capabilityConcerns.length, 1, `expected exactly one capability-gap concern, got: ${JSON.stringify(report.concerns)}`);
  assert.match(capabilityConcerns[0], /browser\.headless/);
  assert.match(capabilityConcerns[0], /binary_missing/, 'concern must name the reason');
  assert.match(capabilityConcerns[0], /Install Chrome/, 'concern must name the remedy');

  assert.ok(Array.isArray(report.capabilityGaps) && report.capabilityGaps.length === 1, 'report.capabilityGaps must carry the gap');
  assert.equal(report.capabilityGaps[0].id, 'browser.headless');
});

// ─── non-negotiable — exact string match on the healthy-host failure ─

test('capability available + no screenshot -> still failed, report.ok false, EXACT current strings', async () => {
  const { orchestrator } = freshOrchestrator({ browserHeadlessState: 'available' });
  const { runAcceptanceValidators } = orchestrator._test;

  const report = await runAcceptanceValidators({
    cwd,
    contract: CONTRACT,
    changedFiles: [],
    screenshots: [],
    toolCallHistory: [],
  });

  assert.equal(report.ok, false);
  const screenshotValidator = report.validators.find((v) => v.name === 'frontend.screenshot_evidence');
  assert.ok(screenshotValidator);
  assert.equal(screenshotValidator.ok, false);
  // Exact strings, copied verbatim from the pre-fix source
  // (coding-orchestrator.js runAcceptanceValidators, the `hasScreenshot`
  // branch) — this is the non-negotiable assertion.
  assert.equal(
    screenshotValidator.message,
    'Frontend verification failed: no successful browser_screenshot evidence captured'
  );
  assert.ok(
    report.concerns.includes('[frontend-visual] No successful browser_screenshot evidence captured for frontend changes'),
    `expected the exact legacy concern string, got: ${JSON.stringify(report.concerns)}`
  );
  // Never a 'skipped' status on the healthy path.
  assert.notEqual(screenshotValidator.status, 'skipped_capability_unavailable');
});

test('the no-override case (no host-capabilities override at all, i.e. real default-available probe on this dev machine or MEMDA_CAPABILITY_TRUTH disabled) still fails identically when no screenshot evidence exists', async () => {
  // This test deliberately does NOT force browser.headless to 'available' —
  // it drives the real, un-mocked capability probe (or the disabled no-op,
  // depending on MEMDA_CAPABILITY_TRUTH), corroborating that this is not an
  // artifact of the test double.
  const { orchestrator } = freshOrchestrator();
  const { runAcceptanceValidators } = orchestrator._test;
  const report = await runAcceptanceValidators({
    cwd,
    contract: CONTRACT,
    changedFiles: [],
    screenshots: [],
    toolCallHistory: [],
  });
  const screenshotValidator = report.validators.find((v) => v.name === 'frontend.screenshot_evidence');
  assert.ok(screenshotValidator);
  if (screenshotValidator.status === 'skipped_capability_unavailable') {
    // This dev host genuinely has no usable Chrome — expected/legitimate,
    // not a regression; the proper case is already proven above with a forced
    // 'available' verdict.
    assert.equal(report.ok, true);
  } else {
    assert.equal(report.ok, false);
    assert.equal(
      screenshotValidator.message,
      'Frontend verification failed: no successful browser_screenshot evidence captured'
    );
  }
});

// ───────────────────────────────────────────────────────────────

test('capability available + screenshot present -> passes, unchanged', async () => {
  const { orchestrator } = freshOrchestrator({ browserHeadlessState: 'available' });
  const { runAcceptanceValidators } = orchestrator._test;

  const report = await runAcceptanceValidators({
    cwd,
    contract: CONTRACT,
    changedFiles: [],
    screenshots: [{ path: '/tmp/shot.png' }],
    toolCallHistory: [],
    requireBrowserRuntime: false,
  });

  const screenshotValidator = report.validators.find((v) => v.name === 'frontend.screenshot_evidence');
  assert.ok(screenshotValidator);
  assert.equal(screenshotValidator.ok, true);
  assert.equal(screenshotValidator.message, 'Frontend screenshot evidence present');
  assert.notEqual(screenshotValidator.status, 'skipped_capability_unavailable');
  // report.ok stays true through the rest of the (deferred, non-required)
  // browser_runtime branch.
  assert.equal(report.ok, true);
});
