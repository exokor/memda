'use strict';

// Meta-test for the shared withTestHome()/
// skipIfNo*() helpers (tools/lib-test-home.js).

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { withTestHome, skipIfNoAgentBin, skipIfNoBrowser } = require('./helpers/lib-test-home.js');

test('withTestHome gives a fresh per-test home that is not the real home', (t) => {
  const { home } = withTestHome(t);
  assert.ok(fs.existsSync(home));
  assert.notEqual(home, os.homedir());
  assert.equal(fs.realpathSync(path.dirname(home)), fs.realpathSync(os.tmpdir()));
});

test('withTestHome seeds named fixture files', (t) => {
  const { home } = withTestHome(t, { seed: { '.memda-test-marker': 'seeded\n' } });
  assert.equal(fs.readFileSync(path.join(home, '.memda-test-marker'), 'utf8'), 'seeded\n');
});

test('withTestHome auto-removes the home dir after the test (t.after)', async () => {
  let capturedHome;
  await test('nested cleanup probe', (nested) => {
    const { home } = withTestHome(nested);
    capturedHome = home;
    assert.ok(fs.existsSync(home));
  });
  assert.ok(capturedHome, 'nested test must have run');
  assert.equal(fs.existsSync(capturedHome), false, 'home dir must be removed by t.after');
});

test('skipIfNoAgentBin returns true and reports one skip for a binary that cannot exist', () => {
  const reasons = [];
  const skipped = skipIfNoAgentBin({ skip: (reason) => reasons.push(reason) }, 'definitely-not-a-real-binary-xyz123');
  assert.equal(skipped, true);
  assert.deepEqual(reasons, ['agent binary "definitely-not-a-real-binary-xyz123" not found on PATH -- audited skip, not a silent one']);
});

test('skipIfNoBrowser skips when CTM_TEST_URL is unset', (t) => {
  const had = process.env.CTM_TEST_URL;
  delete process.env.CTM_TEST_URL;
  t.after(() => {
    if (had !== undefined) process.env.CTM_TEST_URL = had;
    else delete process.env.CTM_TEST_URL;
  });
  const reasons = [];
  const skipped = skipIfNoBrowser({ skip: (reason) => reasons.push(reason) });
  assert.equal(skipped, true);
  assert.deepEqual(reasons, ['CTM_TEST_URL not set (e2e phase did not start a dev instance) -- audited skip, not a silent one']);
});
