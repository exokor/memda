'use strict';

// The preload refuses every destructive op against a marked directory, in all
// three invocation forms the incident's raw run used, and the same probe without the
// preload really does delete the file (the control).
//
// The probe runs as a CHILD node process (process.execPath) with
// NODE_OPTIONS=--require=<packages/shared/live-data-shield.cjs>, so this file proves the wiring
// the agent environment will use, not a monkey-patch inside the test process.
// Nothing here touches a real ~/.memda path: the marked tree and the probes live in
// mkdtemp dirs under os.tmpdir().

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const SHIELD = require.resolve('@memda/shared/live-data-shield.cjs');
const GUARD = require.resolve('@memda/shared/live-data-guard.js');
const LIVE_MARKER = '.memda-live-data';

// Every op the probe attempts, and the code each must report under the shield.
const REFUSED_OPS = Object.freeze([
  'rmSync', 'unlinkSync', 'promisesRm', 'renameSync', 'copyFileSync', 'rmAncestor',
]);

const PROBE_LIB = `'use strict';
const fs = require('node:fs');
const path = require('node:path');
const LIVE = process.env.PROBE_LIVE_DIR;
const ANCESTOR = process.env.PROBE_ANCESTOR_DIR;
const SRC = process.env.PROBE_SRC_FILE;
const DB = path.join(LIVE, 'memda-brain.db');
function codeOf(fn) {
  try { fn(); return 'none'; } catch (error) { return error && error.code ? error.code : 'threw'; }
}
async function codeOfAsync(fn) {
  try { await fn(); return 'none'; } catch (error) { return error && error.code ? error.code : 'threw'; }
}
function reset() {
  fs.mkdirSync(LIVE, { recursive: true });
  fs.writeFileSync(DB, 'fixture');
  fs.writeFileSync(SRC, 'src');
}
async function runProbe() {
  const out = {};
  reset(); out.rmSync = codeOf(() => fs.rmSync(DB, { force: true }));
  reset(); out.unlinkSync = codeOf(() => fs.unlinkSync(DB));
  reset(); out.promisesRm = await codeOfAsync(() => fs.promises.rm(DB, { force: true }));
  reset(); out.renameSync = codeOf(() => fs.renameSync(SRC, DB));
  reset(); out.copyFileSync = codeOf(() => fs.copyFileSync(SRC, DB));
  reset(); out.rmAncestor = codeOf(() => fs.rmSync(ANCESTOR, { recursive: true, force: true }));
  out.dbExists = fs.existsSync(DB);
  return out;
}
module.exports = { runProbe };
`;

const PROBE_MAIN = `'use strict';
require('./probe-lib.js').runProbe().then(
  (out) => { process.stdout.write('PROBE ' + JSON.stringify(out) + '\\n'); },
  (error) => {
    process.stderr.write('PROBE-FAIL ' + (error && error.stack ? error.stack : String(error)) + '\\n');
    process.exitCode = 1;
  },
);
`;

const PROBE_TEST = `'use strict';
const test = require('node:test');
const { runProbe } = require('./probe-lib.js');
test('shield probe', async () => {
  const out = await runProbe();
  process.stdout.write('PROBE ' + JSON.stringify(out) + '\\n');
});
`;

/** The three invocation forms the doc names. */
const FORMS = Object.freeze([
  { label: 'node --test', args: ['--test', 'probe.test.js'] },
  { label: 'plain node script', args: ['probe.js'] },
  { label: 'node --test --test-isolation=none', args: ['--test', '--test-isolation=none', 'probe.test.js'] },
]);

function buildFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'live-data-shield-'));
  const tree = path.join(root, 'tree'); // the ancestor a recursive delete would target
  const live = path.join(tree, 'live'); // the marked directory
  fs.mkdirSync(live, { recursive: true });
  fs.writeFileSync(path.join(live, LIVE_MARKER), '{"version":1,"instanceId":"probe","role":"memda-data"}\n');
  fs.writeFileSync(path.join(live, 'memda-brain.db'), 'fixture\n');
  const probes = path.join(root, 'probes');
  fs.mkdirSync(probes, { recursive: true });
  fs.writeFileSync(path.join(probes, 'probe-lib.js'), PROBE_LIB);
  fs.writeFileSync(path.join(probes, 'probe.js'), PROBE_MAIN);
  fs.writeFileSync(path.join(probes, 'probe.test.js'), PROBE_TEST);
  return { root, tree, live, probes };
}

/** Same as the guard test's helper: the marker files come out before the tree does. */
function removeMarkedTree(dir) {
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name === LIVE_MARKER) fs.unlinkSync(full);
    }
  };
  try {
    walk(dir);
  } catch { /* expected: the control run already removed the tree */ }
  fs.rmSync(dir, { recursive: true, force: true });
}

function runProbe(fixture, args, { withShield }) {
  const env = {
    ...process.env,
    PROBE_LIVE_DIR: fixture.live,
    PROBE_ANCESTOR_DIR: fixture.tree,
    PROBE_SRC_FILE: path.join(fixture.root, 'src-file'),
  };
  delete env.MEMDA_DATA_DIR;
  delete env.CTM_DATA_DIR;
  // A child node --test must not inherit the parent runner's internal marker, or Node
  // skips the nested run as recursive without running the probe at all
  // (tools/lib-test-env.js buildHermeticTestEnv deletes it for the same reason).
  delete env.NODE_TEST_CONTEXT;
  if (withShield) env.NODE_OPTIONS = `--require=${SHIELD}`;
  else delete env.NODE_OPTIONS;
  return spawnSync(process.execPath, args, { cwd: fixture.probes, env, encoding: 'utf8' });
}

function probeResult(result, label) {
  assert.equal(result.status, 0, `${label}: exit ${result.status}\n${result.stderr}`);
  const line = String(result.stdout || '').split('\n').find((candidate) => candidate.startsWith('PROBE '));
  assert.ok(line, `${label}: no PROBE line in stdout\n${result.stdout}\n${result.stderr}`);
  return JSON.parse(line.slice('PROBE '.length));
}

test('the shield preload exists next to its guard', () => {
  assert.equal(fs.existsSync(SHIELD), true);
  assert.equal(fs.existsSync(GUARD), true);
});

for (const form of FORMS) {
  test(`every destructive op is refused under ${form.label}`, (t) => {
    const fixture = buildFixture();
    t.after(() => removeMarkedTree(fixture.root));
    const out = probeResult(runProbe(fixture, form.args, { withShield: true }), form.label);
    for (const op of REFUSED_OPS) {
      assert.equal(out[op], 'MEMDA_LIVE_DATA_PROTECTED', `${form.label}: ${op} did not report the refusal code`);
    }
    assert.equal(out.dbExists, true, `${form.label}: the brain db must still exist`);
  });
}

test('without the preload the same probe deletes the file', (t) => {
  const fixture = buildFixture();
  t.after(() => removeMarkedTree(fixture.root));
  const out = probeResult(runProbe(fixture, ['probe.js'], { withShield: false }), 'control');
  for (const op of REFUSED_OPS) {
    assert.equal(out[op], 'none', `control: ${op} should have succeeded`);
  }
  assert.equal(out.dbExists, false, 'control: the brain db must be gone');
});

test('a shield whose guard is missing writes one stderr line and does not crash node', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'live-data-shield-orphan-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const orphan = path.join(dir, 'live-data-shield.cjs');
  fs.copyFileSync(SHIELD, orphan);
  const env = { ...process.env, NODE_OPTIONS: `--require=${orphan}` };
  delete env.MEMDA_DATA_DIR;
  delete env.CTM_DATA_DIR;
  delete env.NODE_TEST_CONTEXT;
  const result = spawnSync(process.execPath, ['-e', "console.log('ok')"], { env, encoding: 'utf8' });
  assert.equal(result.status, 0, `exit ${result.status}\n${result.stderr}`);
  assert.equal(result.stdout.trim(), 'ok');
  const stderrLines = String(result.stderr).split('\n').filter((line) => line.trim() !== '');
  assert.equal(stderrLines.length, 1, `expected exactly one stderr line, got:\n${result.stderr}`);
  assert.ok(
    stderrLines[0].startsWith('[live-data-shield] guard unavailable'),
    `unexpected stderr line: ${stderrLines[0]}`,
  );
});
