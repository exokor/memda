#!/usr/bin/env node
'use strict';

// Standalone tool for the honest
// flag-registry-seam health metric (lib/feature-seam-health.js). Writes/checks
// a NEW `seamHealthPercent` field in lint/feature-health-baseline.json
// alongside (never replacing) the existing `healthPercent` field that
// tools/flag-registry-lint.js already owns and gates on (a real, unrelated,
// working ratchet: expiry-staleness of registered flags).
//
// DELIBERATELY NOT WIRED into `npm run lint` / package.json yet (the seam is
// explicitly "no wiring yet" — call-site migration onto it is later burn-down
// work). Run it by hand:
//   node bin/feature-seam-health-lint.js --report
//   node bin/feature-seam-health-lint.js --update-baseline
//   node bin/feature-seam-health-lint.js        (fails if seamHealthPercent regressed)

const fs = require('node:fs');
const path = require('node:path');
const { computeSeamHealthPercent, loadSeamNames } = require('../lib/feature-seam-health');

const PROJECT_ROOT = path.resolve(__dirname, '..');
const RAW_BASELINE_PATH = path.join(PROJECT_ROOT, 'lint', 'flag-read-baseline.json');
const HEALTH_BASELINE_PATH = path.join(PROJECT_ROOT, 'lint', 'feature-health-baseline.json');
const SERVER_CONFIG_PATH = path.join(PROJECT_ROOT, 'lib', 'server-config.js');

function measure() {
  const rawBaseline = JSON.parse(fs.readFileSync(RAW_BASELINE_PATH, 'utf8'));
  const seamNames = loadSeamNames(SERVER_CONFIG_PATH);
  return computeSeamHealthPercent({ rawBaselineFiles: rawBaseline.files, seamNames });
}

function readHealthBaseline() {
  if (!fs.existsSync(HEALTH_BASELINE_PATH)) return { version: 1, healthPercent: 100 };
  return JSON.parse(fs.readFileSync(HEALTH_BASELINE_PATH, 'utf8'));
}

function writeHealthBaseline(value) {
  fs.writeFileSync(HEALTH_BASELINE_PATH, `${JSON.stringify(value, null, 2)}\n`);
}

function main() {
  const args = process.argv.slice(2);
  const result = measure();

  if (args.includes('--report')) {
    process.stdout.write(`[feature-seam-health-lint] seamHealthPercent: ${result.healthPercent.toFixed(4)}% (${result.seamMediatedCount}/${result.totalRawNames} distinct flag names mediated by lib/server-config.js)\n`);
    process.stdout.write(`  mediated: ${result.seamMediatedNames.join(', ')}\n`);
    return;
  }

  const baseline = readHealthBaseline();

  if (args.includes('--update-baseline')) {
    const existing = Number.isFinite(baseline.seamHealthPercent) ? baseline.seamHealthPercent : -1;
    if (result.healthPercent < existing) {
      throw new Error(`seamHealthPercent update aborted; would DROP from ${existing.toFixed(4)}% to ${result.healthPercent.toFixed(4)}% (baseline unchanged) — ratchet is up-only`);
    }
    writeHealthBaseline({ ...baseline, seamHealthPercent: result.healthPercent });
    process.stdout.write(`[feature-seam-health-lint] wrote seamHealthPercent=${result.healthPercent.toFixed(4)}% to ${path.relative(PROJECT_ROOT, HEALTH_BASELINE_PATH)}\n`);
    return;
  }

  const recorded = Number.isFinite(baseline.seamHealthPercent) ? baseline.seamHealthPercent : 0;
  if (result.healthPercent < recorded) {
    process.stderr.write(`[feature-seam-health-lint] failed: seamHealthPercent dropped from ${recorded.toFixed(4)}% to ${result.healthPercent.toFixed(4)}% (ratchet is up-only)\n`);
    process.exitCode = 1;
    return;
  }
  process.stdout.write(`[feature-seam-health-lint] ok (seamHealthPercent ${result.healthPercent.toFixed(4)}% >= recorded ${recorded.toFixed(4)}%)\n`);
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    process.stderr.write(`[feature-seam-health-lint] ${error.message}\n`);
    process.exitCode = 1;
  }
}

module.exports = { measure };
