'use strict';

// End-to-end replay of incident-1 — "an interrupted upgrade
// heals via ONE repair". Drives the REAL supervisor + REAL child processes +
// REAL classification/boot-preflight files, with only the npm-install step
// itself faked (no real npm, no network):
//
//   - the fixture child runs the REAL packages/agent/lib/boot-preflight
//     runBootPreflight(), which internally requires and runs the REAL
//     tools/deps-doctor.js checkDeps() against a fixture package.json/
//     node_modules tree. boot-preflight does NOT spell `<pkgDir>/../bin`
//     itself: it asks packages/shared/repo-root.js for the bin dir by PROBE —
//     resolveBinDir() takes the first of bin/ and tools/ that carries
//     `bounded.js` (BIN_PROBE_SCRIPT) — so the fixture must lay out
//     <fixtureRoot>/<REPO_BIN_DIR>/{deps-doctor.js (byte-identical copy of the
//     real file), bounded.js (empty probe)}. Without the probe the resolver
//     throws BIN_DIR_NOT_FOUND, boot-preflight swallows that as "deps-doctor
//     not found, skipping", the fixture child boots happily and no
//     boot-failure.json is ever written.
//   - the supervisor's REAL classifyChildFailure + REAL readBootFailure +
//     REAL attemptDepsRepair run unmodified; only attemptDepsRepair's own
//     runNpmForNode injection point is swapped for a recorder that
//     "installs" by writing node_modules/left-pad-fixture/package.json —
//     attemptDepsRepair's own checkDeps injection point still uses the
//     REAL tools/deps-doctor.js checkDeps to verify the (fake) install.
//
// No real npm, no network, no real ~/.memda — every path is a fresh
// fs.mkdtemp fixture, restored/removed in this test's own before/after.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const { createMemdaSupervisor } = require('../lib/memda-supervisor');
const { attemptDepsRepair } = require('../lib/memda-deps-repair');
const { waitFor } = require('../../../tools/wait-for');
// The repo's bin directory name for fixtures that model the repo — resolved by probe through
// packages/shared/repo-root.js — plus the probe file resolveBinDir() keys off. Same convention as
// packages/agent/tests-integration/boot-preflight.test.js.
const { binScript, binDirName, BIN_PROBE_SCRIPT, resolveAgentDir } = require('@memda/shared/repo-root');
const REPO_BIN_DIR = binDirName(__dirname);

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const REAL_DEPS_DOCTOR_PATH = binScript('deps-doctor.js', __dirname);
// The agent package's own directory, resolved by PROBE through packages/shared/repo-root.js: a literal
// `path.join(REPO_ROOT, …)` would hard-code one directory name, so the resolver's probe is the portable
// form (tools/repo-root-join-lint.js).
const AGENT_DIR = resolveAgentDir(REPO_ROOT, { root: REPO_ROOT });
const REAL_BOOT_PREFLIGHT_PATH = path.join(AGENT_DIR, 'lib', 'boot-preflight.js');

// The fixture must land its agent dir EXACTLY where the supervisor will spawn from: spawnMemda's
// own `memdaDir()` is `path.join(ctmDir, AGENT_DIR_FROM_CTM)`, with AGENT_DIR_FROM_CTM the ctm
// project dir -> agent dir walk in this tree. Deriving the same walk here (the test lives one level
// under the ctm project dir) keeps the fixture and the supervisor from drifting apart.
const CTM_PROJECT_BASE = path.basename(path.dirname(__dirname));
const AGENT_DIR_FROM_CTM = path.relative(path.dirname(__dirname), AGENT_DIR);

// Builds the fixture <fixtureRoot>/memda/agent.js content. Deliberately a
// literal require of the REAL boot-preflight module by absolute path (never
// a copy) — the ONLY copy in this whole fixture is tools/deps-doctor.js,
// forced by boot-preflight's own pkgDir-relative resolution (see file
// header). On an ok verdict, the fixture stays alive via setInterval so
// "child #2 survives" is observable from the test.
function agentScriptSource() {
  return [
    "'use strict';",
    `const { runBootPreflight } = require(${JSON.stringify(REAL_BOOT_PREFLIGHT_PATH)});`,
    'runBootPreflight({ pkgDir: __dirname, env: process.env });',
    "console.log('[fixture-agent] preflight passed, staying alive, pid=' + process.pid);",
    'setInterval(() => {}, 60000);',
  ].join('\n');
}

test('Interrupted upgrade heals via ONE repair — child #1 exits 76, ONE recorder invocation, child #2 spawns and stays alive', async (t) => {
  const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-deps-e2e-'));
  // memdaDir() inside memda-supervisor.js is path.join(ctmDir, AGENT_DIR_FROM_CTM) — so ctmDir is
  // an arbitrary subdir (the CTM project dir's own name, for fidelity) and the agent dir is the
  // same walk out of it the supervisor makes. ctmDir never needs to exist as a real directory.
  const ctmDir = path.join(fixtureRoot, CTM_PROJECT_BASE);
  const memdaDir = path.join(ctmDir, AGENT_DIR_FROM_CTM);
  const binDir = path.join(fixtureRoot, REPO_BIN_DIR);
  const liveDataDir = path.join(fixtureRoot, 'live-data');
  const configDir = path.join(fixtureRoot, 'ctm-config');

  fs.mkdirSync(memdaDir, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(liveDataDir, { recursive: true });
  fs.mkdirSync(configDir, { recursive: true });

  // Byte-identical copy of the real doctor — see file header for why a copy
  // (not a require of the real path) is unavoidable here: boot-preflight
  // resolves it through packages/shared/repo-root.js against pkgDir's parent, which for
  // a fixture MUST be this fixture's own bin dir.
  fs.copyFileSync(REAL_DEPS_DOCTOR_PATH, path.join(binDir, 'deps-doctor.js'));
  // The bin-dir PROBE (packages/shared/repo-root.js BIN_PROBE_SCRIPT): resolveBinDir()
  // only treats a directory as the bin dir when this file is in it, so an
  // empty stand-in is what makes the copy above discoverable at all.
  fs.writeFileSync(path.join(binDir, BIN_PROBE_SCRIPT), '');

  fs.writeFileSync(
    path.join(memdaDir, 'package.json'),
    JSON.stringify({ name: 'fixture-memda', dependencies: { 'left-pad-fixture': '^1.0.0' } }, null, 2),
  );
  fs.writeFileSync(path.join(memdaDir, 'agent.js'), agentScriptSource());

  // Real deps-doctor checkDeps — used both to verify the recorder's fake
  // install below (attemptDepsRepair's own checkDeps seam) and, later, to
  // assert this test's own expectations about the fixture tree directly.
  // eslint-disable-next-line import/no-dynamic-require, global-require
  const { checkDeps: realCheckDeps } = require(REAL_DEPS_DOCTOR_PATH);

  const npmCalls = [];
  async function fakeRunNpmForNode(opts) {
    npmCalls.push(opts);
    const modDir = path.join(memdaDir, 'node_modules', 'left-pad-fixture');
    fs.mkdirSync(modDir, { recursive: true });
    fs.writeFileSync(
      path.join(modDir, 'package.json'),
      JSON.stringify({ name: 'left-pad-fixture', version: '1.2.3' }, null, 2),
    );
    return { err: null, stdout: 'added 1 package (fixture)', stderr: '', command: 'npm install (fixture recorder)' };
  }

  const attemptDepsRepairFn = (opts) => attemptDepsRepair({
    ...opts,
    runNpmForNode: fakeRunNpmForNode,
    checkDeps: realCheckDeps,
  });

  // boot-preflight's defaultLiveDataDir() reads env.MEMDA_LIVE_DATA_DIR —
  // the supervisor spawns the fixture agent with childEnv = {...process.env,
  // ...}, so this must be set on the TEST process's own env for the child to
  // inherit it. Saved/restored around this test only (never at module top
  // level — repo test rule).
  const prevLiveDataDir = process.env.MEMDA_LIVE_DATA_DIR;
  const prevBundleDir = process.env.MEMDA_BUNDLE_DIR;
  process.env.MEMDA_LIVE_DATA_DIR = liveDataDir;
  // Keeps the darwin "spawn from the .app bundle" existsSync probe (see
  // spawnMemda in memda-supervisor.js) from ever touching the real
  // ~/.memda/bundles path, even read-only.
  process.env.MEMDA_BUNDLE_DIR = path.join(fixtureRoot, 'no-bundle-here');

  let supervisor = null;
  t.after(async () => {
    if (supervisor) await supervisor.stopForProcessExit('test-cleanup');
    if (prevLiveDataDir === undefined) delete process.env.MEMDA_LIVE_DATA_DIR;
    else process.env.MEMDA_LIVE_DATA_DIR = prevLiveDataDir;
    if (prevBundleDir === undefined) delete process.env.MEMDA_BUNDLE_DIR;
    else process.env.MEMDA_BUNDLE_DIR = prevBundleDir;
    fs.rmSync(fixtureRoot, { recursive: true, force: true });
  });

  supervisor = createMemdaSupervisor({
    ctmDir,
    configDir,
    memdaPort: 57301,
    instanceTag: 'deps-e2e-test',
    liveDataDirPath: liveDataDir,
    crashLogPath: path.join(configDir, 'memda-crash.log'),
    lifecycleJournalPath: path.join(configDir, 'memda-lifecycle.jsonl'),
    mcpMonitorIntervalMs: 0,
    // success-path restart delay — small so the whole test stays
    // well under ~20s. classifyChildFailureFn/readBootFailureFn are left at
    // their REAL defaults; only the npm-install step itself
    // is faked (attemptDepsRepairFn above).
    restartBackoffBaseMs: 300,
    attemptDepsRepairFn,
    // The fixture owns every child pid directly. Keep the test hermetic by
    // disabling production's ps/lsof orphan discovery while retaining real
    // process liveness and signal behavior for the two spawned children.
    processOps: {
      pid: process.pid,
      kill: (pid, signal) => process.kill(pid, signal),
      findPidsByExactCommand: async () => [],
      findListeningPidsByExactCommand: async () => [],
      getProcessUptime: async () => null,
      listPidsWithPpid: async () => [],
    },
  });

  const pid1 = supervisor.spawnMemda('boot');
  assert.ok(pid1, 'child #1 must have spawned with a real pid');

  // Child #1: real boot-preflight -> real checkDeps sees node_modules
  // absent -> writes boot-failure.json -> real exit(76).
  const bootFailurePath = path.join(liveDataDir, 'boot-failure.json');
  await waitFor(() => fs.existsSync(bootFailurePath), { label: 'boot-failure.json written by child #1' });
  const bootFailure = JSON.parse(fs.readFileSync(bootFailurePath, 'utf8'));
  assert.equal(bootFailure.cause, 'deps_incomplete');
  assert.ok(bootFailure.missing.some((m) => m.name === 'left-pad-fixture'), 'boot-failure.json must name left-pad-fixture');

  // Exactly ONE recorder invocation (the marker-guarded one-shot repair).
  await waitFor(() => npmCalls.length >= 1, { label: 'attemptDepsRepair recorder invoked' });
  assert.equal(npmCalls.length, 1, 'exactly one npm-install (recorder) call for this manifest hash');
  assert.equal(npmCalls[0].cwd, memdaDir);

  // Child #2 spawns (after the success-path restartBackoffBaseMs delay) and
  // STAYS ALIVE — proved structurally below, not by a ~2s poll window: the
  // supervisor's own lifecycle journal is appended synchronously on every spawn,
  // exit, and repair (appendLifecycleEvent -> appendFileSync), so "spawned exactly
  // once, never exited, still running" is the flap-free evidence. A one-shot flap
  // would have journalled its own exit line and a second spawn with another pid.
  const status1 = await waitFor(async () => {
    const status = await supervisor.getStatus();
    return (status.running && status.pid && status.pid !== pid1) ? status : null;
  }, { label: 'child #2 spawned with a different pid' });
  assert.notEqual(status1.pid, pid1, 'child #2 must be a genuinely different process from child #1');

  // Lifecycle journal reflects the deps_repair_ok trigger.
  const journalPath = path.join(configDir, 'memda-lifecycle.jsonl');
  assert.ok(fs.existsSync(journalPath), 'lifecycle journal must have been written');
  const journalLines = fs.readFileSync(journalPath, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const repairEvent = journalLines.find((line) => line.trigger === 'deps_repair_ok');
  assert.ok(repairEvent, `lifecycle journal must contain a deps_repair_ok event, got: ${JSON.stringify(journalLines)}`);
  assert.equal(repairEvent.pid, pid1, 'the deps_repair_ok event must be attributed to the child that failed');
  const child2Spawns = journalLines.filter((line) => line.event === 'spawn' && line.pid === status1.pid);
  assert.equal(child2Spawns.length, 1, `child #2 must be spawned exactly once, got: ${JSON.stringify(child2Spawns)}`);
  assert.equal(child2Spawns[0].trigger, 'deps_repair', 'child #2 must be the deps_repair restart, not an unrelated spawn');
  assert.deepEqual(
    journalLines.filter((line) => line.event === 'exit' && line.pid === status1.pid),
    [],
    'child #2 must not have exited since the repair (a flap journals its own exit)',
  );
  assert.doesNotThrow(() => process.kill(status1.pid, 0), 'child #2 must still be running, not immediately re-crashed');

  // The fixture tree itself now verifies ok via the REAL checkDeps, proving
  // the recorder's fake install actually satisfied the manifest.
  const finalVerdict = realCheckDeps(memdaDir);
  assert.equal(finalVerdict.ok, true);

  // Clean teardown — no orphan fixture children survive.
  const survivingPid = status1.pid;
  await supervisor.stopForProcessExit('test-cleanup');
  supervisor = null; // already stopped — t.after must not stop it again
  let dead = false;
  try { process.kill(survivingPid, 0); } catch { dead = true; }
  assert.ok(dead, 'child #2 must be dead after stopForProcessExit (no orphan fixture children)');
});
