#!/usr/bin/env node
'use strict';

// Opt-in slowdown diagnostic: correctness must pass while the structured latency
// observation names every expected SLO breach. Gate verdicts use state and work
// contracts; this diagnostic verifies the measured slowdown remains visible.
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const cli = path.join(ROOT, '..', '..', 'node_modules', '@playwright', 'test', 'cli.js');

const PERFORMANCE_MARKER = '[typing-burst-performance]';

function assessResult(result, target) {
  const output = String(result.stdout || '') + '\n' + String(result.stderr || '');
  if (result.error) return { ok: false, reason: 'spawn failed: ' + result.error.message, output };
  if (result.status !== 0) {
    return { ok: false, reason: 'correctness scenario failed with status ' + result.status, output };
  }
  const lines = output.split(/\r?\n/).filter(line => line.includes(PERFORMANCE_MARKER));
  if (lines.length !== 1) {
    return { ok: false, reason: 'expected exactly one structured performance report', output };
  }
  let report;
  try {
    const payload = lines[0].slice(lines[0].indexOf(PERFORMANCE_MARKER) + PERFORMANCE_MARKER.length);
    report = JSON.parse(payload.replace(/\u001b\[[0-9;]*m/g, '').trim());
  } catch (error) {
    return { ok: false, reason: 'malformed performance report: ' + error.message, output };
  }
  if (!report || !Array.isArray(report.violations)
    || report.violations.some(value => typeof value !== 'string')) {
    return { ok: false, reason: 'performance report requires an array of breach strings', output };
  }
  const missing = target.requiredPatterns.filter(pattern => !pattern.test(report.violations.join('\n')));
  if (missing.length) {
    return { ok: false, reason: 'performance report is missing expected breaches: ' + missing.join(', '), output };
  }
  return { ok: true, output, violations: report.violations };
}

function runTarget(target) {
  const args = [
    cli,
    'test',
    '--config',
    'tests/rendering/playwright.config.js',
    ...target.args,
    '--retries=0',
  ];
  const result = spawnSync(process.execPath, args, {
    cwd: ROOT,
    env: { ...process.env, ...target.env },
    encoding: 'utf8',
    timeout: target.timeoutMs || 190_000,
  });
  return assessResult(result, target);
}

const targets = [
  {
    name: 'typing-under-compact-burst (active-session)',
    args: ['scenarios/typing-under-compact-burst.spec.js', '--grep', 'active-session'],
    env: {
      CTM_STATE_SYNC: '1',
      CTM_LATENCY_TEST_SLOWDOWN_MS: '600',
      CTM_RENDER_GLOBAL_TIMEOUT_MS: '180000',
    },
    requiredPatterns: [
      /character p50=/,
      /character p95=/,
      /character p99=/,
      /character max=/,
      /long-task amplification=/,
      /LoAF attributable=/,
    ],
  },
];

function main() {
  let allOk = true;
  for (const target of targets) {
    const result = runTarget(target);
    if (result.ok) {
      console.log(`[assertion-bites] observed: ${JSON.stringify(result.violations)}`);
      console.log(`[assertion-bites] PASS: ${target.name} bites as expected`);
    } else {
      allOk = false;
      console.error(`[assertion-bites] FAIL: ${target.name} -- ${result.reason}`);
      console.error(result.output.slice(-8000));
    }
  }

  if (!allOk) process.exit(1);
  console.log('[assertion-bites] PASS: all targets bite');
}

if (require.main === module) main();

module.exports = { assessResult };
