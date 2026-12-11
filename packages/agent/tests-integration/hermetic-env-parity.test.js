'use strict';

// Sibling probe to
// packages/ctm/tests/hermetic-env-parity.test.js -- both assert against the
// SAME tools/lib-test-env.js#HERMETICITY_KEYS list, so a key-set drift between the two
// runners fails in both projects. memda's runner (tests/run-hermetic.js) builds its
// spawned-child env through buildHermeticEnvForFile (exported from
// tests/run-hermetic-lib.js) -- this test calls it directly rather than spawning the
// whole runner, so it stays fast and independent of test discovery.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { HERMETICITY_KEYS, buildHermeticTestEnv } = require('../../../tools/lib-test-env.js');
const hermeticLib = require('../tests/run-hermetic-lib');

test('hermetic env parity: memda runner env carries all 28 shared hermeticity keys', (t) => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-hermetic-parity-'));
  t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

  assert.equal(HERMETICITY_KEYS.length, 28);

  const env = hermeticLib.buildHermeticEnvForFile({ tmpRoot, baseEnv: process.env });
  const missing = HERMETICITY_KEYS.filter((key) => !(key in env));
  assert.deepEqual(missing, [], `env missing hermeticity key(s): ${missing.join(', ')}`);
});

test('hermetic env parity: HOME lands under the run tmp root by default (fake $HOME default)', (t) => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-hermetic-parity-'));
  t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

  const env = buildHermeticTestEnv({ project: 'memda', tmpRoot });
  assert.ok(env.HOME.startsWith(tmpRoot), `HOME (${env.HOME}) is not under tmpRoot (${tmpRoot})`);
  assert.notEqual(env.HOME, os.homedir());
});
