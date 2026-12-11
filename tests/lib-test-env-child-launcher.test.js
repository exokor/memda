'use strict';

// childLauncherEnv (tools/lib-test-env.js): the ROOT wrapper's test children get a
// disposable run root instead of the host temp dir, the run root is removed when the
// wrapper process exits, a non-root project is untouched, and an env already inside a
// run root is kept (no nested root).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const LIB = require.resolve('../tools/lib-test-env.js');
const { childLauncherEnv } = require('../tools/lib-test-env.js');

function sandbox(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'child-launcher-env-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const host = path.join(dir, 'host');
  fs.mkdirSync(host);
  return { dir, host, parent: path.join(dir, 'runs') };
}

test('root project: children get a run root under the parent; it is removed when the wrapper exits', (t) => {
  const { host, parent } = sandbox(t);
  const script = `
    const fs = require('node:fs'); const path = require('node:path');
    const { childLauncherEnv } = require(${JSON.stringify(LIB)});
    const env = childLauncherEnv({ TMPDIR: process.env.TMPDIR, CTM_TEST_HOST_TMPDIR: process.env.TMPDIR }, 'root', { parent: ${JSON.stringify(parent)} });
    fs.mkdirSync(path.join(env.TMPDIR, 'fixture-x'));
    process.stdout.write(JSON.stringify({ tmpdir: env.TMPDIR, tmp: env.TMP, temp: env.TEMP, host: env.CTM_TEST_HOST_TMPDIR }));
  `;
  const res = spawnSync(process.execPath, ['-e', script], { env: { ...process.env, TMPDIR: host }, encoding: 'utf8' });
  assert.equal(res.status, 0, res.stderr);
  const out = JSON.parse(res.stdout);
  assert.equal(path.dirname(out.tmpdir), fs.realpathSync(parent));
  assert.equal(out.tmp, out.tmpdir);
  assert.equal(out.temp, out.tmpdir);
  assert.equal(out.host, host);
  assert.equal(fs.existsSync(out.tmpdir), false, 'run root removed at wrapper exit');
  assert.deepEqual(fs.readdirSync(host).filter((n) => !n.startsWith('.')), []);
});

test('non-root project: env is returned unchanged (its runner adopts its own root)', () => {
  const base = { TMPDIR: '/some/host', X: '1' };
  const env = childLauncherEnv(base, 'ctm');
  assert.deepEqual(env, base);
  assert.notEqual(env, base);
});

test('an env already inside a run root keeps that root (no nested root)', (t) => {
  const { parent } = sandbox(t);
  fs.mkdirSync(parent, { mode: 0o700 });
  const given = path.join(parent, 'Nabc123');
  fs.mkdirSync(given);
  const env = childLauncherEnv({ TMPDIR: given }, 'root', { parent });
  assert.equal(env.TMPDIR, given);
  assert.deepEqual(fs.readdirSync(parent), ['Nabc123']);
});

// A test file's TMPDIR is a short per-file directory
// INSIDE the run root, so "already inside a run root" must hold for a directory nested in
// one too -- otherwise the wrapper would adopt a SECOND run root under the parent for
// nothing and the per-file tree would be abandoned.
test('a per-file TMPDIR inside a run root is kept too (no second run root)', (t) => {
  const { parent } = sandbox(t);
  fs.mkdirSync(parent, { mode: 0o700 });
  const runRoot = path.join(parent, 'Nabc123');
  const perFile = path.join(runRoot, 't0011aa22');
  fs.mkdirSync(perFile, { recursive: true });
  const env = childLauncherEnv({ TMPDIR: perFile }, 'root', { parent });
  assert.equal(env.TMPDIR, perFile, 'the per-file tree inside the run root is kept');
  assert.deepEqual(fs.readdirSync(parent), ['Nabc123'], 'no second run root was created');
  assert.deepEqual(fs.readdirSync(runRoot), ['t0011aa22']);
});
