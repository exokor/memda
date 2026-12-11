'use strict';

// The report
// directory a CTM-launched Claude LEAD reads its workers' reports from.
//
// The incident: a program lead read `<dataDir>/worker-reports/<worker>.md` — the one folder a CTM
// session owns that is NOT one of its working directories — and Claude Code 2.1.328 stopped on its
// one-time "Read outside the working directories" dialog, which nobody answers on a lane. `--add-dir`
// values count as working directories, so every Claude LEAD launch now carries that folder.
//
//   A Claude lead spawn's argv contains `--add-dir <path.resolve(dataDir,'worker-reports')>`,
//          and the directory exists by the time the launch is planned
//   The same directory is in the trust call's directory list (its `hasTrustDialogAccepted` row
//          is seeded), in the SAME call that trusts the cwd / the plan's own `--add-dir` values
//   A worker spawn's argv is byte-identical to before, and `CTM_LEAD_REPORTS_ADD_DIR=0`
//          restores today's argv for a lead
//
// Test hygiene: every test uses a throwaway directory and passes `env`/`homeDir` explicitly; the one
// test that needs the flag reads it from `process.env` saves and restores the variable around
// itself (never at module top level). No test reaches the real `~/.claude.json` (the trust writer
// refuses a launch under test that resolves to it) and none spawns anything.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { applyAgentBundleToSpawn, leadReportsDir, ensureLeadReportsDir } = require('../lib/agent-bundle/spawn');
const { prepareLaunchPlan } = require('../lib/launch-plan-worker');

const TREE_DIR = path.join(path.sep, 'memda', 'data', 'agent-bundles', 'trees', 'a'.repeat(64));
const CLAUDE_DIR = path.join(TREE_DIR, 'claude');
const BUNDLE = Object.freeze({ treeDir: TREE_DIR, treeHash: `sha256:${'a'.repeat(64)}`, hubPeerId: 'hub-laptop', projectRoots: Object.freeze(['ws/project']) });

const roots = [];
function makeRoot(prefix = 'ctm-lead-reports-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  roots.push(root);
  return root;
}
function makeDir(parent, name) {
  const dir = path.join(parent, name);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}
test.after(() => {
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

/** Run `body` with the flag set to `value`, restoring the previous value whatever happens. */
function withFlag(value, body) {
  const saved = process.env.CTM_LEAD_REPORTS_ADD_DIR;
  if (value === undefined) delete process.env.CTM_LEAD_REPORTS_ADD_DIR;
  else process.env.CTM_LEAD_REPORTS_ADD_DIR = value;
  try {
    return body();
  } finally {
    if (saved === undefined) delete process.env.CTM_LEAD_REPORTS_ADD_DIR;
    else process.env.CTM_LEAD_REPORTS_ADD_DIR = saved;
  }
}

/** The add-dir values of an argv, in order (the variadic run depends on). */
function addDirsOf(argv) {
  const dirs = [];
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--add-dir') {
      for (let j = i + 1; j < argv.length && !String(argv[j]).startsWith('-'); j += 1) dirs.push(argv[j]);
    }
  }
  return dirs;
}

/* ------------------------------------------------------------------------------------------------
 * The transform: the pair is inserted, in the variadic run, and never after a positional.
 * ---------------------------------------------------------------------------------------------- */

test('a Claude lead spawn carries --add-dir <dataDir>/worker-reports', () => {
  const dataDir = makeRoot();
  const result = applyAgentBundleToSpawn({
    launchArgs: ['hello', '--model', 'x'],
    spawnEnv: {},
    agentType: 'claude',
    bundle: BUNDLE,
    agentRole: '',
    ctmPluginDir: '',
    cwd: '',
    homeDir: '',
    dataDir,
  });

  const reportsDir = path.resolve(dataDir, 'worker-reports');
  assert.deepEqual(result.launchArgs, [
    'hello',
    '--add-dir', CLAUDE_DIR,
    '--add-dir', reportsDir,
    '--model', 'x',
  ], 'the report directory rides the same variadic run, after the bundle dirs');
  assert.deepEqual(addDirsOf(result.launchArgs), [CLAUDE_DIR, reportsDir]);
  const at = result.launchArgs.indexOf(reportsDir);
  assert.ok(at > 0 && result.launchArgs[at - 1] === '--add-dir', 'the directory follows its own flag');
  const next = result.launchArgs[at + 1];
  assert.ok(next === undefined || next.startsWith('-'), `the token after it is an option or nothing, got ${next}`);
  assert.equal(result.projectRoots.length, 0, 'a cwd-less launch matches no repo root (unchanged)');
});

test('a lead launched WITHOUT a bundle gets the same pair', () => {
  const dataDir = makeRoot();
  const result = applyAgentBundleToSpawn({
    launchArgs: ['--model', 'x'],
    spawnEnv: {},
    agentType: 'claude',
    bundle: null,
    agentRole: '',
    ctmPluginDir: '',
    dataDir,
  });

  assert.deepEqual(result.launchArgs, ['--add-dir', path.resolve(dataDir, 'worker-reports'), '--model', 'x']);
  assert.equal(result.applied, false, 'no bundle, so `applied` keeps its meaning');
  assert.equal(result.ctmPluginApplied, false);
});

test('a caller that knows no data dir keeps today\'s argv byte for byte', () => {
  const launchArgs = ['hello', '--model', 'x'];
  const result = applyAgentBundleToSpawn({
    launchArgs, spawnEnv: {}, agentType: 'claude', bundle: BUNDLE, agentRole: '', ctmPluginDir: '',
  });
  assert.deepEqual(result.launchArgs, ['hello', '--add-dir', CLAUDE_DIR, '--model', 'x']);
});

test('a non-Claude agent is untouched', () => {
  const dataDir = makeRoot();
  const launchArgs = ['--model', 'x'];
  const result = applyAgentBundleToSpawn({
    launchArgs, spawnEnv: {}, agentType: 'codex', bundle: BUNDLE, agentRole: '', dataDir,
  });
  assert.equal(result.launchArgs, launchArgs);
});

test('ensureLeadReportsDir creates the directory (recursive) and returns its absolute path', async () => {
  const dataDir = path.join(makeRoot(), 'nested', 'data');
  const dir = await ensureLeadReportsDir({ dataDir, env: {} });
  assert.equal(dir, path.resolve(dataDir, 'worker-reports'));
  assert.equal(fs.statSync(dir).isDirectory(), true, 'the directory exists afterwards');

  // Idempotent: a second call over an existing directory is not an error.
  assert.equal(await ensureLeadReportsDir({ dataDir, env: {} }), dir);
});

/* ------------------------------------------------------------------------------------------------
 * The role gate and the flag: a worker, and the off switch, keep today's argv.
 * ---------------------------------------------------------------------------------------------- */

test('a worker spawn\'s argv is byte-identical to today\'s', () => {
  const dataDir = makeRoot();
  const result = applyAgentBundleToSpawn({
    launchArgs: ['--model', 'x'],
    spawnEnv: {},
    agentType: 'claude',
    bundle: BUNDLE,
    agentRole: 'worker',
    ctmPluginDir: 'ignored-for-a-worker',
    dataDir,
  });

  assert.deepEqual(result.launchArgs, ['--add-dir', CLAUDE_DIR, '--model', 'x'],
    'a worker writes its report; it never reads its peers\', so it gets no report directory');
  assert.equal(fs.existsSync(path.join(dataDir, 'worker-reports')), false, 'and nothing is created for it');
});

test('CTM_LEAD_REPORTS_ADD_DIR=0 restores today\'s argv', () => {
  const dataDir = makeRoot();
  withFlag('0', () => {
    assert.equal(leadReportsDir({ dataDir }), null, 'the flag turns the directory off');
    const result = applyAgentBundleToSpawn({
      launchArgs: ['--model', 'x'], spawnEnv: {}, agentType: 'claude', bundle: BUNDLE, agentRole: '', ctmPluginDir: '', dataDir,
    });
    assert.deepEqual(result.launchArgs, ['--add-dir', CLAUDE_DIR, '--model', 'x']);
  });
  // ... and an explicit ON (or an unset variable) turns it back on.
  withFlag(undefined, () => {
    assert.equal(leadReportsDir({ dataDir }), path.resolve(dataDir, 'worker-reports'));
  });
  withFlag('1', () => {
    assert.equal(leadReportsDir({ dataDir }), path.resolve(dataDir, 'worker-reports'));
  });
});

/* ------------------------------------------------------------------------------------------------
 * Through the launch plan: created, and trusted in the SAME call as the cwd.
 * ---------------------------------------------------------------------------------------------- */

function launchRoot(prefix = 'ctm-lead-reports-launch-') {
  const root = makeRoot(prefix);
  fs.writeFileSync(path.join(root, 'claude'), '#!/bin/sh\nexit 0\n');
  fs.chmodSync(path.join(root, 'claude'), 0o755);
  return root;
}
function specFor(root, extra = {}) {
  return {
    sessionId: 'claude-lead-reports-spec',
    generation: 1,
    cmd: path.join(root, 'claude'),
    args: [],
    cwd: extra.cwd || root,
    env: { HOME: root, PATH: root },
    homeDir: root,
    cliCacheFile: path.join(root, 'agent-cli-cache.json'),
    codexHome: path.join(root, '.codex'),
    memdaPort: 4863,
    skipProjectConfig: true,
    ...extra,
  };
}
/** A throwaway CTM data dir for the launch, restored whatever happens. */
async function withTempDataDir(body) {
  const dataDir = makeRoot('ctm-lead-reports-data-');
  const saved = process.env.CTM_DATA_DIR;
  process.env.CTM_DATA_DIR = dataDir;
  try {
    return await body(dataDir);
  } finally {
    if (saved === undefined) delete process.env.CTM_DATA_DIR; else process.env.CTM_DATA_DIR = saved;
  }
}
function readConfig(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

test('a Claude lead plan creates <dataDir>/worker-reports and trusts it with the cwd', async () => {
  await withTempDataDir(async (dataDir) => {
    const root = launchRoot();
    const cwd = makeDir(root, 'fresh-project');
    const configPath = path.join(root, '.claude.json');
    assert.equal(fs.existsSync(configPath), false);

    const plan = await prepareLaunchPlan(specFor(root, { cwd }), { postMessage: () => {} });
    const report = plan.maintenance.claudeTrustReport;
    const reportsDir = path.resolve(dataDir, 'worker-reports');

    assert.equal(report.leadReportsDir, reportsDir, 'the plan names the directory it created');
    assert.deepEqual(report.leadReportsDirEvents, [], 'a directory that was created says nothing');
    assert.equal(fs.existsSync(reportsDir), true, 'the directory exists by the time the plan resolves');

    const config = readConfig(configPath);
    assert.equal(config.projects[cwd].hasTrustDialogAccepted, true, 'the cwd row is still written');
    assert.equal(config.projects[reportsDir].hasTrustDialogAccepted, true,
      'the report directory is trusted in the SAME call (one lock, one write)');
    assert.equal(config.projects[fs.realpathSync(reportsDir)].hasTrustDialogAccepted, true,
      'and so is its realpath key, like every other directory in the list');
    assert.equal(report.error, undefined);
  });
});

test('a worker plan neither creates nor trusts the report directory', async () => {
  await withTempDataDir(async (dataDir) => {
    const root = launchRoot();
    const cwd = makeDir(root, 'worker-project');

    const plan = await prepareLaunchPlan(
      specFor(root, { cwd, agentRole: 'worker', env: { HOME: root, PATH: root, CTM_WORKER_AGENT: 'dsh' } }),
      { postMessage: () => {} },
    );

    const reportsDir = path.resolve(dataDir, 'worker-reports');
    assert.equal(plan.maintenance.claudeTrustReport.leadReportsDir, null);
    assert.equal(fs.existsSync(reportsDir), false, 'a worker creates no report directory');
    assert.equal(readConfig(path.join(root, '.claude.json')).projects[cwd].hasTrustDialogAccepted, true,
      'the worker\'s own folder trust is untouched');
  });
});

test('CTM_LEAD_REPORTS_ADD_DIR=0 in the LAUNCH env is honoured by the plan', async () => {
  await withTempDataDir(async (dataDir) => {
    const root = launchRoot();
    const cwd = makeDir(root, 'flagged-project');

    const plan = await prepareLaunchPlan(
      specFor(root, { cwd, env: { HOME: root, PATH: root, CTM_LEAD_REPORTS_ADD_DIR: '0' } }),
      { postMessage: () => {} },
    );

    assert.equal(plan.maintenance.claudeTrustReport.leadReportsDir, null);
    assert.equal(fs.existsSync(path.resolve(dataDir, 'worker-reports')), false);
    assert.equal(readConfig(path.join(root, '.claude.json')).projects[cwd].hasTrustDialogAccepted, true);
  });
});
