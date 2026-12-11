#!/usr/bin/env node
'use strict';

// 'CACHED' is a row/attempt-level verdict only (a green-result-cache
// hit) -- the receipt-level (task) verdict computed by computeTaskVerdict below
// stays PASS/FAIL/FLAKY/... and never becomes CACHED itself; it is listed here
// because tools/test-result-schema.js validates both levels against this one array.
// 'INCONCLUSIVE' is an infrastructure outcome (a vanished run
// root, an unspawnable child) -- no test verdict was reached, so it is neither PASS
// nor FAIL. Like an admission abort it exits 3.
const VERDICTS = Object.freeze(['PASS', 'FAIL', 'FLAKY', 'QUARANTINED', 'SKIPPED', 'CANCELLED', 'CACHED', 'INCONCLUSIVE']);

function skipId(skip) {
  return String(skip?.id || skip?.name || skip || '');
}

function computeTaskVerdict({
  mode = 'development',
  attempts = [],
  quarantined = [],
  skips = [],
  expectedSkips = [],
} = {}) {
  if (mode !== 'development' && mode !== 'release') throw new Error(`unknown task verdict mode: ${mode}`);
  const reasons = [];
  const states = attempts.map((attempt) => String(attempt?.verdict || 'FAIL').toUpperCase());
  if (!states.length) return { verdict: 'FAIL', exitCode: 1, reasons: ['no attempts produced a verdict'] };
  const expected = new Set(expectedSkips.map(String));
  const unexpectedSkips = skips.filter((skip) => !expected.has(skipId(skip)));

  if (mode === 'release') {
    if (states.length > 1) reasons.push('release mode forbids diagnostic retries');
    if (quarantined.length) reasons.push('release mode forbids quarantine acceptance');
    if (unexpectedSkips.length) reasons.push(`release mode forbids ${unexpectedSkips.length} unexpected skip(s)`);
    if (states.some((state) => state !== 'PASS' && state !== 'SKIPPED')) reasons.push('at least one release attempt did not pass');
    const verdict = reasons.length ? 'FAIL' : 'PASS';
    return { verdict, exitCode: verdict === 'PASS' ? 0 : 1, reasons, unexpectedSkips };
  }

  const finalState = states.at(-1);
  if (states.slice(0, -1).some((state) => state === 'FAIL' || state === 'CANCELLED') && finalState === 'PASS') {
    reasons.push('test failed before passing on a diagnostic rerun');
    return { verdict: 'FLAKY', exitCode: 0, reasons, unexpectedSkips };
  }
  if (states.includes('FLAKY')) return { verdict: 'FLAKY', exitCode: 0, reasons: ['attempt reported flakiness'], unexpectedSkips };
  if (finalState === 'FAIL' || finalState === 'CANCELLED') {
    return { verdict: 'FAIL', exitCode: 1, reasons: ['terminal attempt failed'], unexpectedSkips };
  }
  if (quarantined.length || finalState === 'QUARANTINED') {
    return { verdict: 'QUARANTINED', exitCode: 0, reasons: ['quarantined failure remains visible'], unexpectedSkips };
  }
  if (finalState === 'SKIPPED') return { verdict: 'SKIPPED', exitCode: 0, reasons: ['all attributable work was skipped'], unexpectedSkips };
  return { verdict: 'PASS', exitCode: 0, reasons, unexpectedSkips };
}

module.exports = { VERDICTS, computeTaskVerdict };
