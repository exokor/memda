'use strict';

// The `--add-dir` half of the Claude pre-trust step.
//
// Claude Code 2.1.326 gates EVERY directory passed with `--add-dir` behind its own
// startup prompt ("Adding a new directory: <dir> … Is this a directory you created or one you
// trust?"), so a CTM launch that carries the agent-bundle tree there stops before its composer and the
// session is quarantined as an unstartable resume. An explicit
// `projects[<dir>].hasTrustDialogAccepted` row suppresses the prompt, and a parent
// row is not needed. CTM therefore records one row set per directory of the launch argv,
// through the same lock and the same splice as the cwd case.
//
//   ensureClaudeFoldersTrust: keys for every dir (cwd first, argv order), ONE lock acquisition,
//        ONE read-modify-write; `$HOME` itself and a missing dir land in skipped[] with their reason.
//   runClaudeTrustStep passes [cwd, ...addDirsOf(final argvs)]: a plan argv carrying a bundle
//        `<tree>/claude`, a matched `<tree>/projects/<root>` and a lane common dir reaches the trust
//        write for all of them (plus the cwd) — through the real prepareLaunchPlan().
//   addDirsOf: the variadic spelling (`--add-dir a b` swallowed until the next `-` token) and
//        the `--add-dir=<dir>` single-value spelling.
//   a trust failure still never fails the plan (the plan resolves, argv is unchanged).
//
// Test hygiene: every test uses a throwaway directory and passes `env`/`homeDir` explicitly, so no
// test touches the real ~/.claude.json (lib/claude-folder-trust.js refuses a launch under test that
// resolves to the ambient config anyway).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const claudeFolderTrust = require('../lib/claude-folder-trust');
const { ensureClaudeFoldersTrust, claudeTrustKeys } = claudeFolderTrust;
const { prepareLaunchPlan, addDirsOf } = require('../lib/launch-plan-worker');

const roots = [];
function makeRoot(prefix = 'ctm-add-dir-trust-') {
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

function readConfig(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

// Pin the data dir to an EMPTY throwaway dir for the length of one test. The plan's trust step also
// calls the SINGULAR export for `<getDataDir()>/agent-bundles/trees`
// (lib/launch-plan-worker.js trustBundleTreesRoot), which a test that patches only the plural export
// leaves running -- on a host that carries that folder the unpatched call wrote the fixture's own
// `.claude.json` and the "a failure writes nothing" assertion below failed for a reason unrelated to
// the injected fault. Restored in finally, never set at module top level.
async function withTempDataDir(body) {
  const dataDir = makeRoot('ctm-add-dir-data-');
  const savedCtm = process.env.CTM_DATA_DIR;
  const savedMemda = process.env.MEMDA_DATA_DIR;
  process.env.CTM_DATA_DIR = dataDir;
  delete process.env.MEMDA_DATA_DIR;
  try {
    return await body(dataDir);
  } finally {
    if (savedCtm === undefined) delete process.env.CTM_DATA_DIR; else process.env.CTM_DATA_DIR = savedCtm;
    if (savedMemda === undefined) delete process.env.MEMDA_DATA_DIR; else process.env.MEMDA_DATA_DIR = savedMemda;
  }
}

/* ------------------------------------------------------------------------------------------------
 * addDirsOf — the argv scan (pure).
 * ---------------------------------------------------------------------------------------------- */

test('addDirsOf reads the variadic and the `=` spellings, and nothing else', () => {
  const a = '/tmp/a';
  const b = '/tmp/b';
  const c = '/tmp/c';
  // `--add-dir` swallows every following non-option token (the CLI option table: 'variadic').
  assert.deepEqual(addDirsOf(['--add-dir', a, b, '--model', 'sonnet']), [a, b]);
  // A positional BEFORE the option is not a directory, and the token after `--model` is not either.
  assert.deepEqual(addDirsOf(['prompt text', '--model', 'sonnet', '--add-dir', c]), [c]);
  assert.deepEqual(addDirsOf([`--add-dir=${a}`, '--add-dir', b]), [a, b]);
  // Both spellings, in argv order.
  assert.deepEqual(addDirsOf(['--add-dir', a, `--add-dir=${b}`]), [a, b]);
  // No flag at all / not an array / a flag with nothing after it.
  assert.deepEqual(addDirsOf(['--model', 'sonnet']), []);
  assert.deepEqual(addDirsOf(undefined), []);
  assert.deepEqual(addDirsOf(['--add-dir']), []);
  // The `=` form with an empty value is reported as '' (the trust write skips it as 'empty').
  assert.deepEqual(addDirsOf(['--add-dir=']), ['']);
});

/* ------------------------------------------------------------------------------------------------
 * ensureClaudeFoldersTrust — the plural write.
 * ---------------------------------------------------------------------------------------------- */

test('one lock, one write, one row set per directory; home and missing dirs are skipped', async () => {
  const home = makeRoot('ctm-add-dir-home-');
  const cwd = makeDir(makeRoot('ctm-add-dir-cwd-'), 'work');
  const bundleTree = makeDir(makeRoot('ctm-add-dir-tree-'), 'claude');
  const projectsRoot = makeDir(bundleTree, 'projects');
  const laneCommon = makeDir(makeRoot('ctm-add-dir-lane-'), 'common');
  const configPath = path.join(home, '.claude.json');

  let locks = 0;
  const reports = await ensureClaudeFoldersTrust({
    dirs: [cwd, bundleTree, projectsRoot, laneCommon, home, path.join(home, 'gone'), '', '   '],
    homeDir: home,
    env: { HOME: home },
    // A counting lock seam around the REAL capture (the same shape the meta-test in
    // tests/claude-folder-trust.test.js uses): the count is the proof that the whole directory list
    // costs exactly one acquisition.
    deps: { withClientConfigLock: (fn) => { locks += 1; return fn(); } },
  });

  assert.equal(locks, 1, 'exactly one lock acquisition for the whole directory list');
  assert.equal(reports.added, true);
  assert.equal(reports.configPath, configPath);
  assert.equal(reports.error, undefined);
  assert.deepEqual(reports.skipped, [
    { dir: home, reason: 'home' },
    { dir: path.join(home, 'gone'), reason: 'missing' },
    { dir: '', reason: 'empty' },
    { dir: '   ', reason: 'empty' },
  ]);
  // Every directory's keys, in argv order, deduped; the cwd comes first.
  const expected = [cwd, bundleTree, projectsRoot, laneCommon].flatMap((dir) => claudeTrustKeys(dir, fs.realpathSync(dir)));
  assert.deepEqual(reports.keys, expected.filter((key, i) => expected.indexOf(key) === i));

  const config = readConfig(configPath);
  for (const dir of [cwd, bundleTree, projectsRoot, laneCommon]) {
    assert.equal(config.projects[fs.realpathSync(dir)].hasTrustDialogAccepted, true, `${dir} (realpath) is trusted`);
    assert.equal(config.projects[dir].hasTrustDialogAccepted, true, `${dir} (literal) is trusted`);
  }
  assert.equal(config.projects[home], undefined, 'the home directory itself is never recorded');
});

test('a second call over the same list writes nothing (alreadyTrusted), and $HOME alone never opens the config', async () => {
  const home = makeRoot('ctm-add-dir-home2-');
  const configPath = path.join(home, '.claude.json');
  const dirs = [makeDir(home, 'a'), makeDir(home, 'b')];

  const first = await ensureClaudeFoldersTrust({ dirs, homeDir: home, env: { HOME: home } });
  assert.equal(first.added, true);
  const before = fs.statSync(configPath);

  const second = await ensureClaudeFoldersTrust({ dirs, homeDir: home, env: { HOME: home } });
  assert.equal(second.added, false);
  assert.equal(second.alreadyTrusted, true);
  assert.deepEqual(second.skipped, []);
  assert.equal(fs.statSync(configPath).mtimeMs, before.mtimeMs, 'no second write');

  const onlyHome = await ensureClaudeFoldersTrust({
    dirs: [home], homeDir: home, env: { HOME: makeRoot('ctm-add-dir-home3-') },
  });
  assert.equal(onlyHome.added, false);
  assert.deepEqual(onlyHome.skipped, [{ dir: home, reason: 'home' }]);
  assert.equal(onlyHome.alreadyTrusted, undefined);

  const disabled = await ensureClaudeFoldersTrust({
    dirs, homeDir: home, env: { HOME: home, CTM_CLAUDE_FOLDER_TRUST: '0' },
  });
  assert.equal(disabled.disabled, true);
  assert.equal(disabled.added, false);
  assert.deepEqual(disabled.keys, []);
});

/* ------------------------------------------------------------------------------------------------
 * runClaudeTrustStep through the real prepareLaunchPlan.
 * ---------------------------------------------------------------------------------------------- */

const launchRoots = [];
function makeLaunchRoot(prefix = 'ctm-add-dir-launch-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  launchRoots.push(root);
  for (const name of ['claude', 'codex']) {
    fs.writeFileSync(path.join(root, name), '#!/bin/sh\nexit 0\n');
    fs.chmodSync(path.join(root, name), 0o755);
  }
  return root;
}
test.after(() => {
  for (const root of launchRoots) fs.rmSync(root, { recursive: true, force: true });
});

function specFor(root, cmd, extra = {}) {
  return {
    sessionId: 'claude-add-dir-spec',
    generation: 1,
    cmd: path.join(root, cmd),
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

test('a plan argv carrying a bundle tree, a projects root and a lane common dir trusts all of them', async () => {
  const root = makeLaunchRoot();
  const cwd = makeDir(root, 'repo');
  const tree = path.join(root, 'agent-bundles', 'trees', 'deadbeef');
  const treeClaude = makeDir(tree, 'claude');
  const treeProject = makeDir(path.join(tree, 'projects'), 'repo');
  const laneCommon = makeDir(root, 'lane-common');
  const configPath = path.join(root, '.claude.json');

  const argv = ['--add-dir', treeClaude, '--add-dir', treeProject, '--model', 'sonnet', '--add-dir', laneCommon];
  const plan = await prepareLaunchPlan(specFor(root, 'claude', {
    cwd,
    // The argv a bundle-carrying Claude launch produces (lib/agent-bundle/spawn.js#insertAddDirs puts
    // the pairs in front of the first option token; lib/program/lane-launch.js appends the common dir).
    args: argv,
  }), { postMessage: () => {} });

  assert.equal(plan.agentType, 'claude');
  const report = plan.maintenance.claudeTrustReport;
  assert.equal(report.added, true);
  assert.equal(report.error, undefined);
  assert.deepEqual(report.skipped, [], 'every directory of this argv exists');
  assert.deepEqual(addDirsOf(plan.args), [treeClaude, treeProject, laneCommon], 'the scan sees all three add-dirs');
  const config = readConfig(configPath);
  for (const dir of [cwd, treeClaude, treeProject, laneCommon]) {
    assert.equal(config.projects[dir].hasTrustDialogAccepted, true, `${dir} is trusted`);
    assert.equal(config.projects[fs.realpathSync(dir)].hasTrustDialogAccepted, true, `${dir} (realpath) is trusted`);
  }
  // The trust step never edits what the process will run: the plan's argv still ENDS with the
  // caller's argv (the plan's own MCP-profile pair is prepended ahead of it, never inside it).
  assert.deepEqual(plan.args.slice(-argv.length), argv);
});

test('addDirsOf over the FINAL argv — the MCP-profile pair the plan prepends does not hide an add-dir', async () => {
  const root = makeLaunchRoot();
  const cwd = makeDir(root, 'repo');
  const treeClaude = makeDir(path.join(root, 'tree', 'claude'), '');
  const configPath = path.join(root, '.claude.json');

  const plan = await prepareLaunchPlan(specFor(root, 'claude', {
    cwd,
    args: ['--add-dir', treeClaude],
    mcpProfile: 'core',
  }), { postMessage: () => {} });

  // Whatever the plan prepended, the bundle dir is still an `--add-dir` operand of the final argv.
  assert.deepEqual(addDirsOf(plan.args), [treeClaude]);
  assert.equal(readConfig(configPath).projects[treeClaude].hasTrustDialogAccepted, true);
});

test('a trust write that throws never fails the plan', async () => {
  await withTempDataDir(async () => {
    const root = makeLaunchRoot();
    const cwd = makeDir(root, 'repo');
    const treeClaude = makeDir(path.join(root, 'tree', 'claude'), '');
    const argv = ['--add-dir', treeClaude, '--model', 'sonnet'];
    const original = claudeFolderTrust.ensureClaudeFoldersTrust;
    try {
      claudeFolderTrust.ensureClaudeFoldersTrust = () => { throw new Error('trust write exploded'); };
      const plan = await prepareLaunchPlan(specFor(root, 'claude', { cwd, args: argv }), { postMessage: () => {} });
      assert.equal(plan.maintenance.claudeTrustReport.added, false);
      assert.equal(plan.maintenance.claudeTrustReport.error, 'trust write exploded');
      assert.deepEqual(plan.args.slice(-argv.length), argv, 'the caller argv is untouched');
      assert.equal(fs.existsSync(path.join(root, '.claude.json')), false);
    } finally {
      claudeFolderTrust.ensureClaudeFoldersTrust = original;
    }
  });
});
