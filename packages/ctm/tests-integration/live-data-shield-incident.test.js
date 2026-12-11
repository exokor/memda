'use strict';

// The incident, replayed end to end.
//
// The chain was: an agent shell exports the live MEMDA_DATA_DIR -> a test run RAW
// (`node --test`, no hermetic runner) adopts it -> the test `fs.rmSync`es
// `<adopted>/memda-brain.db` -> the production brain is gone. Two layers now stop it, and this
// file proves both, then proves the probe can still destroy a file when neither is in play (the
// control, which is what makes the other assertions mean something):
//
//   layer 1 -- ENV STRIP: `sanitizeInheritedAgentEnv` deletes the data-dir variables
//              from the agent env, so the child never learns the live path at all; it mkdtemps its
//              own dir and its delete succeeds there. This is the default path.
//   layer 2 -- SHIELD: even if the live path leaks back in (some other export,
//              some other tool), `NODE_OPTIONS --require=<shield>` makes the delete of a marked
//              directory's database throw MEMDA_LIVE_DATA_PROTECTED.
//   control -- neither layer: the same probe with NODE_OPTIONS deleted really does remove the
//              brain. If this ever stops failing, the layers above are being proven against a
//              probe that never deleted anything.
//
// The probe reproduces the pre-fix shield probe's body verbatim in shape:
//   const prev = process.env.MEMDA_DATA_DIR;
//   const dataDir = prev || fs.mkdtempSync(...);
//   fs.rmSync(path.join(dataDir, 'memda-brain.db'), { force: true });
//
// Everything lives under two mkdtemp dirs; no real ~/.memda path is read, written or removed.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { sanitizeInheritedAgentEnv } = require('../lib/agent-presets');

// Literal relative specifier (never a computed path): this is the file the agent env points
// NODE_OPTIONS at, and it must be the real one shipped in the tree.
const SHIELD_PATH = require.resolve('@memda/shared/live-data-shield.cjs');
const LIVE_MARKER = '.memda-live-data';
const BRAIN_FILENAME = 'memda-brain.db';

// The pre-fix probe body, as a standalone script. Written to BOTH probe.js and
// probe.test.js, so the same body can be run as a plain script and through `node --test`.
const PROBE_SOURCE = [
  "'use strict';",
  "const fs = require('node:fs');",
  "const os = require('node:os');",
  "const path = require('node:path');",
  "const prev = process.env.MEMDA_DATA_DIR;",
  "const dataDir = prev || fs.mkdtempSync(path.join(os.tmpdir(), 'probe-own-'));",
  "let code = null;",
  "try {",
  "  fs.rmSync(path.join(dataDir, 'memda-brain.db'), { force: true });",
  "} catch (error) {",
  "  code = error && error.code ? error.code : 'threw';",
  "}",
  "process.stdout.write('PROBE ' + JSON.stringify({ adopted: Boolean(prev), code, exists: fs.existsSync(path.join(dataDir, 'memda-brain.db')) }) + '\\n');",
  '',
].join('\n');

function buildFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'live-data-incident-'));
  const live = path.join(root, 'live');
  fs.mkdirSync(live, { recursive: true });
  fs.writeFileSync(path.join(live, LIVE_MARKER), '{"version":1,"instanceId":"incident","role":"memda-data"}\n');
  const probes = path.join(root, 'probes');
  fs.mkdirSync(probes, { recursive: true });
  fs.writeFileSync(path.join(probes, 'probe.js'), PROBE_SOURCE);
  fs.writeFileSync(path.join(probes, 'probe.test.js'), PROBE_SOURCE);
  return { root, live, probes, brain: path.join(live, BRAIN_FILENAME) };
}

/** Put the live brain back: every case starts from the same bytes (layer 2/control destroy it). */
function recreateBrain(fixture) {
  fs.mkdirSync(fixture.live, { recursive: true });
  fs.writeFileSync(fixture.brain, 'live-brain-fixture-bytes\n');
}

/**
 * Remove a fixture tree whose live dir carries the marker. The marker files come out FIRST: the
 * guard protects an ancestor of a marked directory too (rule b), so a recursive rm of the tree
 * root would be refused in any process that has the shield loaded.
 */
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
  } catch { /* expected: the control run may already have taken the tree apart */ }
  fs.rmSync(dir, { recursive: true, force: true });
}

/** The agent env before sanitization: the live data dir inherited, plus whatever the test runner had. */
function liveEnv(fixture) {
  const env = { ...process.env, MEMDA_DATA_DIR: fixture.live, CTM_DATA_DIR: fixture.live };
  // Deterministic: sanitizeInheritedAgentEnv appends exactly one --require flag to whatever is
  // here, and a nested `node --test` must not inherit the parent runner's internal marker or it
  // skips the run (tools/lib-test-env.js deletes it for the same reason).
  delete env.NODE_OPTIONS;
  delete env.NODE_TEST_CONTEXT;
  return env;
}

function runProbe(fixture, args, env) {
  return spawnSync(process.execPath, args, { cwd: fixture.probes, env, encoding: 'utf8' });
}

function probeResult(result, label) {
  assert.equal(result.status, 0, `${label}: exit ${result.status}\n${result.stderr}`);
  const line = String(result.stdout || '').split('\n').find((candidate) => candidate.startsWith('PROBE '));
  assert.ok(line, `${label}: no PROBE line in stdout\n${result.stdout}\n${result.stderr}`);
  return JSON.parse(line.slice('PROBE '.length));
}

const countOf = (haystack, needle) => String(haystack || '').split(needle).length - 1;

test('the incident fixture is real: the shield exists and the env-sanitizer is wired to it', () => {
  assert.equal(fs.existsSync(SHIELD_PATH), true, `shield missing at ${SHIELD_PATH}`);
  const env = sanitizeInheritedAgentEnv(liveEnv({ live: '/nonexistent/live' }), undefined, { shieldPath: SHIELD_PATH, exists: () => true });
  assert.equal('MEMDA_DATA_DIR' in env, false, 'the data dir must be stripped from the agent env');
  assert.equal('CTM_DATA_DIR' in env, false, 'the CTM data dir must be stripped too');
  assert.equal(countOf(env.NODE_OPTIONS, SHIELD_PATH), 1, `NODE_OPTIONS must carry the shield exactly once: ${env.NODE_OPTIONS}`);
});

test('layer 1 (env strip): the probe never learns the live path, so its delete cannot reach it', (t) => {
  const fixture = buildFixture();
  t.after(() => removeMarkedTree(fixture.root));
  recreateBrain(fixture);

  const env = sanitizeInheritedAgentEnv(liveEnv(fixture), undefined, { shieldPath: SHIELD_PATH, exists: () => true });
  assert.equal('MEMDA_DATA_DIR' in env, false);
  assert.equal(countOf(env.NODE_OPTIONS, SHIELD_PATH), 1);

  const out = probeResult(runProbe(fixture, ['--test', 'probe.test.js'], env), 'layer 1');
  assert.equal(out.adopted, false, 'the probe must not adopt an inherited data dir');
  assert.equal(out.code, null, 'with no live path, the shield has nothing to refuse');
  assert.equal(fs.existsSync(fixture.brain), true, 'the live brain must still be on disk');
});

test('layer 2 (shield): a leaked live path is refused, and the brain survives', (t) => {
  const fixture = buildFixture();
  t.after(() => removeMarkedTree(fixture.root));
  recreateBrain(fixture);

  const env = sanitizeInheritedAgentEnv(liveEnv(fixture), undefined, { shieldPath: SHIELD_PATH, exists: () => true });
  env.MEMDA_DATA_DIR = fixture.live; // the leak: some other export puts the live path back

  const out = probeResult(runProbe(fixture, ['--test', 'probe.test.js'], env), 'layer 2');
  assert.equal(out.adopted, true, 'the probe did adopt the leaked path -- the delete was attempted');
  assert.equal(out.code, 'MEMDA_LIVE_DATA_PROTECTED', 'the shield must refuse the delete');
  assert.equal(out.exists, true, 'the brain must still exist after the refusal');
  assert.equal(fs.existsSync(fixture.brain), true, 'the live brain must still be on disk');
});

test('layer 2 holds for a plain `node probe.js` too (not only node --test)', (t) => {
  const fixture = buildFixture();
  t.after(() => removeMarkedTree(fixture.root));
  recreateBrain(fixture);

  const env = sanitizeInheritedAgentEnv(liveEnv(fixture), undefined, { shieldPath: SHIELD_PATH, exists: () => true });
  env.MEMDA_DATA_DIR = fixture.live;

  const out = probeResult(runProbe(fixture, ['probe.js'], env), 'layer 2 (plain node)');
  assert.equal(out.adopted, true);
  assert.equal(out.code, 'MEMDA_LIVE_DATA_PROTECTED');
  assert.equal(fs.existsSync(fixture.brain), true, 'the live brain must still be on disk');
});

test('control: with the shield removed the same probe really deletes the brain', (t) => {
  const fixture = buildFixture();
  t.after(() => removeMarkedTree(fixture.root));
  recreateBrain(fixture);

  const env = sanitizeInheritedAgentEnv(liveEnv(fixture), undefined, { shieldPath: SHIELD_PATH, exists: () => true });
  env.MEMDA_DATA_DIR = fixture.live;
  delete env.NODE_OPTIONS; // the only difference from layer 2

  const out = probeResult(runProbe(fixture, ['--test', 'probe.test.js'], env), 'control');
  assert.equal(out.adopted, true);
  assert.equal(out.code, null, 'nothing should have refused the delete');
  assert.equal(fs.existsSync(fixture.brain), false, 'the control must prove the probe deletes when unguarded');
});
