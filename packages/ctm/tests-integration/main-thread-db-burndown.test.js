'use strict';

// Stage 2 of the CTM main-loop / DB-lock "once-for-all" fix — makes the
// remaining main-thread synchronous DB call-site burndown count visible in test output
// ("census prints
// an exact, shrinking site count"). See lib/main-thread-db-burndown.js for the full
// method (it reuses bin/main-thread-lint.js's existing scanner rather than
// re-implementing the regexes, so the two numbers can never drift apart).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');

const { computeBurndown, formatBurndownLine, printBurndown } = require('../lib/main-thread-db-burndown');

test('computeBurndown reports a consistent, non-negative main-thread DB call-site count', () => {
  const result = computeBurndown();
  assert.equal(typeof result.total, 'number');
  assert.ok(result.total >= 0);
  assert.equal(result.total, result.ledgered + result.unledgered);
  assert.equal(result.sites.length, result.total);
  // The tree is expected to be clean (every live main-db-statement site already tracked
  // in lib/main-thread-lint-exemptions.json) — this is the SAME invariant `npm run lint`
  // enforces; a positive `unledgered` here means a new, un-reviewed main-thread DB call
  // site was added since the ledger was last updated.
  assert.equal(result.unledgered, 0, 'a new main-thread DB call site is missing from the exemption ledger');
  // Printed once here so the number is visible in test output.
  console.log(formatBurndownLine(result));
});

test('printBurndown() refuses to run without DEV_CTM_PORT (matches the project census-guard convention)', () => {
  assert.equal(process.env.DEV_CTM_PORT, undefined, 'test process must not have DEV_CTM_PORT set');
  const result = printBurndown();
  assert.equal(result, null);
});

test('printBurndown() prints the burndown line when DEV_CTM_PORT is set (subprocess, dev-instance simulation)', () => {
  const script = path.join(__dirname, '..', 'lib', 'main-thread-db-burndown.js');
  const result = spawnSync(process.execPath, [script], {
    encoding: 'utf8',
    env: { ...process.env, DEV_CTM_PORT: '4321' },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /\[main-thread-db-burndown\] remaining main-thread sync DB call sites: \d+/);
});
