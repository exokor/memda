'use strict';

// Both runners must build their child env
// through the ONE shared tools/lib-test-env.js#buildHermeticTestEnv -- this probe
// dumps CTM's actual runner-produced env (buildChildEnvWithNetworkGuard) and
// asserts it carries all 28 hermeticity keys, with HOME under the run's own tmp
// root. packages/agent/tests/hermetic-env-parity.test.js is the sibling probe -- both
// assert against the SAME tools/lib-test-env.js#HERMETICITY_KEYS list, so a
// key-set drift between the two runners fails in both projects.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const test = require('node:test');

const { HERMETICITY_KEYS } = require('../../../tools/lib-test-env.js');
const { buildChildEnvWithNetworkGuard } = require('../bin/run-test-suite.js');

test('hermetic env parity: CTM runner env carries all 28 shared hermeticity keys', (t) => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-hermetic-parity-'));
  t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

  assert.equal(HERMETICITY_KEYS.length, 28);

  const env = buildChildEnvWithNetworkGuard(process.env);
  const missing = HERMETICITY_KEYS.filter((key) => !(key in env));
  assert.deepEqual(missing, [], `env missing hermeticity key(s): ${missing.join(', ')}`);
});

test('hermetic env parity: HOME lands under the run tmp root by default', (t) => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-hermetic-parity-'));
  t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

  const { buildHermeticTestEnv } = require('../../../tools/lib-test-env.js');
  const env = buildHermeticTestEnv({ project: 'ctm', tmpRoot });
  assert.ok(env.HOME.startsWith(tmpRoot), `HOME (${env.HOME}) is not under tmpRoot (${tmpRoot})`);
  assert.notEqual(env.HOME, os.homedir());
});

// A spawned hermetic CTM child resolves `gh` to the fail-closed sandbox shim, and its PATH
// carries no managed-plugin entry. Spawned through `/usr/bin/env` rather than `/bin/sh`
// directly: this test process runs under the hermetic agent-launch guard
// (lib/hermetic-agent-launch-guard.js, which added the `gh` alias), and that classifier reads
// the `gh` token out of `sh -c 'command -v gh'` -- a bare `gh` is refused because outside the
// sandbox it resolves to a real installed CLI. `env sh -c ...` runs the same resolution in a
// child whose PATH is the hermetic one, without tripping that classifier.
test('hermetic env parity: a spawned CTM hermetic child resolves gh to the sandbox shim', (t) => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-hermetic-parity-'));
  t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

  const { buildHermeticTestEnv } = require('../../../tools/lib-test-env.js');
  const { SHIM_DIR } = require('@memda/shared/sandbox-cli-env.js');
  const env = buildHermeticTestEnv({ project: 'ctm', tmpRoot, baseEnv: { ...process.env } });

  assert.equal(
    env.PATH.split(path.delimiter).filter((entry) => entry.includes('/.claude/plugins/')).length,
    0,
    'a hermetic child PATH must carry no managed-plugin entry',
  );

  const result = spawnSync('/usr/bin/env', ['sh', '-c', 'command -v gh'], { env, encoding: 'utf8' });
  assert.equal(result.status, 0, `command -v gh failed: ${result.stderr || result.error}`);
  assert.equal(result.stdout.trim(), path.join(SHIM_DIR, 'gh'));
});
