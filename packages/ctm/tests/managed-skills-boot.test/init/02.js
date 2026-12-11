'use strict';
const S = require('../state');
const pharness = require('../parts/01-harness');
const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');



S.test('ENOENT is codex_missing; a non-zero exit is codex_failed and reports the command + output whole', async () => {
  const { tree, marketplaceDir, codexHome } = await pharness.skillsFixture();
  const base = { tree, marketplaceDir, isPrimary: true, codexHome, log: () => {} };

  const enoent = new Error('spawn codex ENOENT');
  enoent.code = 'ENOENT';
  const reported = [];
  const missing = await S.ctmPlugin.syncCodexCtmPlugin({ ...base, runCodex: async () => { throw enoent; }, report: (e) => reported.push(e) });
  assert.deepEqual(missing, { action: 'skipped', reason: 'codex_missing', installedVersion: null });
  assert.deepEqual(reported, [], 'a box without codex is a normal state, not a reported fault');

  // The Error names the command and exit code; the output rides in the details, uncut.
  const stderr = 'E'.repeat(400);
  const boom = S.scriptedCodex([{ code: 2, stdout: 'S'.repeat(50), stderr }]);
  const calls = [];
  const failed = await S.ctmPlugin.syncCodexCtmPlugin({ ...base, runCodex: boom, report: (e, details) => calls.push([e, details]) });
  assert.deepEqual(failed, {
    action: 'skipped',
    reason: 'codex_failed',
    installedVersion: null,
    failure: { agent: 'codex', args: ['plugin', 'marketplace', 'list'], code: 2, stdout: 'S'.repeat(50), stderr },
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0].message, 'codex plugin marketplace list exited 2');
  assert.deepEqual(calls[0][1], failed.failure);
});

S.test('writeCodexMarketplace is idempotent and re-points the symlink atomically', async () => {
  const dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'ctm-plugin-mkt-'));
  const otherDataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'ctm-plugin-mkt2-'));
  S.cleanup.push(dataDir, otherDataDir);
  const treeA = await S.ctmPlugin.ensureCtmPluginTree({ dataDir, packageVersion: '1.0.0', templatesRoot: S.fixtureRoot });
  const treeB = await S.ctmPlugin.ensureCtmPluginTree({ dataDir: otherDataDir, packageVersion: '1.0.0', templatesRoot: S.fixtureRoot });

  const first = await S.ctmPlugin.writeCodexMarketplace({ dataDir, tree: treeA });
  assert.equal(first.marketplaceDir, path.join(dataDir, 'ctm-plugin', 'marketplace'));
  const manifestPath = path.join(first.marketplaceDir, '.agents', 'plugins', 'marketplace.json');
  const manifest = JSON.parse(await fsp.readFile(manifestPath, 'utf8'));
  assert.deepEqual(manifest, {
    name: 'ctm-local',
    interface: { displayName: 'CTM' },
    plugins: [{
      name: 'ctm',
      source: { source: 'local', path: './plugins/ctm' },
      policy: { installation: 'AVAILABLE' },
      category: 'Coding',
    }],
  });
  const link = path.join(first.marketplaceDir, 'plugins', 'ctm');
  assert.equal(await fsp.readlink(link), treeA.codexPluginDir, 'plugins/ctm is a relative-path symlink to the tree');

  // Idempotent: the same tree rewrites the same bytes and keeps the same link.
  const again = await S.ctmPlugin.writeCodexMarketplace({ dataDir, tree: treeA });
  assert.equal(again.marketplaceDir, first.marketplaceDir);
  assert.equal(await fsp.readlink(link), treeA.codexPluginDir);
  assert.deepEqual(JSON.parse(await fsp.readFile(manifestPath, 'utf8')), manifest);

  // Switching trees re-points the ONE link, and no staging link survives.
  await S.ctmPlugin.writeCodexMarketplace({ dataDir, tree: treeB });
  assert.equal(await fsp.readlink(link), treeB.codexPluginDir);
  assert.deepEqual((await fsp.readdir(path.dirname(link))).filter((name) => name.startsWith('.ctm-')), []);
});

S.test('the first Claude sync adds the marketplace + installs, the second re-declares and lists, a new version updates', async () => {
  const { dir, tree, marketplaceDir, configDir } = await pharness.pluginFixture();
  const logs = [];
  const sync = (runCli) => S.ctmPlugin.syncClaudeUserCtmPlugin({
    tree, marketplaceDir, isPrimary: true, configDir, runCli,
    log: (line) => logs.push(line), report: (e) => { throw e; },
  });

  const first = S.scriptedClaude([
    pharness.claudeMarketplaceList(),             // marketplace list --json: nothing registered yet
    S.ok('added\n'),                       // marketplace add
    pharness.claudePluginList(),                  // plugin list --json: not installed
    S.ok('installed\n'),                   // plugin install
  ]);
  const installed = await sync(first);
  assert.deepEqual(installed, { action: 'installed', reason: null, installedVersion: tree.version });
  assert.deepEqual(first.calls, [
    ['plugin', 'marketplace', 'list', '--json'],
    ['plugin', 'marketplace', 'add', marketplaceDir],
    ['plugin', 'list', '--json'],
    ['plugin', 'install', 'ctm@ctm-local'],
  ]);
  assert.equal(first.remaining(), 0);
  // The caller's config dir is the CLI's own CLAUDE_CONFIG_DIR, and only when the caller passed one.
  assert.deepEqual(first.opts[0], { env: { ...process.env, CLAUDE_CONFIG_DIR: configDir } });
  assert.deepEqual(logs, [`[managed-skills] claude ctm plugin installed ${tree.version} (ok)`]);

  // Same tree: the row is installed at exactly this version, so the two list calls plus the ALWAYS-run
  // `marketplace add` happen, and nothing else.
  const second = S.scriptedClaude([
    pharness.claudeMarketplaceList(['ctm-local', marketplaceDir]),
    S.ok('added\n'),
    pharness.claudePluginList([pharness.claudeInstalledRow('ctm@ctm-local', tree.version)]),
  ]);
  const noop = await sync(second);
  assert.deepEqual(noop, { action: 'noop', reason: null, installedVersion: tree.version });
  assert.deepEqual(second.calls, [
    ['plugin', 'marketplace', 'list', '--json'],
    ['plugin', 'marketplace', 'add', marketplaceDir],
    ['plugin', 'list', '--json'],
  ]);
  assert.equal(second.remaining(), 0);

  // A tree with a NEW version (same bytes, so the same tree dir) is one `plugin update` away.
  const newer = await S.ctmPlugin.ensureCtmPluginTree({ dataDir: dir, packageVersion: '10.0.0', templatesRoot: S.fixtureRoot });
  assert.notEqual(newer.version, tree.version);
  assert.equal(newer.claudePluginDir, tree.claudePluginDir);
  const third = S.scriptedClaude([
    pharness.claudeMarketplaceList(['ctm-local', marketplaceDir]),
    S.ok('added\n'),
    pharness.claudePluginList([pharness.claudeInstalledRow('ctm@ctm-local', tree.version)]),
    S.ok('updated\n'),
  ]);
  const updated = await S.ctmPlugin.syncClaudeUserCtmPlugin({
    tree: newer, marketplaceDir, isPrimary: true, configDir, runCli: third,
    log: () => {}, report: (e) => { throw e; },
  });
  assert.deepEqual(updated, { action: 'updated', reason: null, installedVersion: newer.version });
  assert.deepEqual(third.calls.map((args) => args.join(' ')), [
    'plugin marketplace list --json',
    'plugin marketplace add ' + marketplaceDir,
    'plugin list --json',
    'plugin update ctm@ctm-local',
  ]);
});

S.test('a `ctm-local` marketplace row pointing at another dir is removed and re-added', async () => {
  const { tree, marketplaceDir, configDir } = await pharness.pluginFixture();
  const runner = S.scriptedClaude([
    pharness.claudeMarketplaceList(['ctm-local', '/somewhere/else'], ['other', '/another']),
    S.ok('removed\n'),
    S.ok('added\n'),
    pharness.claudePluginList([pharness.claudeInstalledRow('ctm@ctm-local', tree.version)]),
  ]);
  const outcome = await S.ctmPlugin.syncClaudeUserCtmPlugin({
    tree, marketplaceDir, isPrimary: true, configDir, runCli: runner,
    log: () => {}, report: (e) => { throw e; },
  });
  assert.deepEqual(outcome, { action: 'noop', reason: null, installedVersion: tree.version });
  assert.deepEqual(runner.calls.map((args) => args.join(' ')), [
    'plugin marketplace list --json',
    'plugin marketplace remove ctm-local',
    'plugin marketplace add ' + marketplaceDir,
    'plugin list --json',
  ]);
});

S.test('the Claude lane gates on the flag and the real-home rule, and never on an MCP entry', async (t) => {
  const { tree, marketplaceDir, configDir } = await pharness.pluginFixture();
  const never = S.scriptedClaude([]);
  const report = [];
  const opts = { tree, marketplaceDir, isPrimary: true, configDir, runCli: never, log: () => {}, report: (e) => report.push(e) };

  // flag off
  const previous = process.env.CTM_SKILLS_PLUGIN;
  const restoreFlag = () => {
    if (previous === undefined) delete process.env.CTM_SKILLS_PLUGIN;
    else process.env.CTM_SKILLS_PLUGIN = previous;
  };
  t.after(restoreFlag);
  process.env.CTM_SKILLS_PLUGIN = '0';
  assert.deepEqual(await S.ctmPlugin.syncClaudeUserCtmPlugin(opts), { action: 'skipped', reason: 'flag_off', installedVersion: null });
  process.env.CTM_SKILLS_PLUGIN = '1';
  assert.equal(S.ctmPlugin.ctmPluginEnabled(), true, 'the rest of this case runs with the lane on');

  // a dev instance whose CLAUDE_CONFIG_DIR is the REAL one writes nothing and runs nothing
  const realConfigDir = path.join(os.userInfo().homedir, '.claude');
  assert.deepEqual(
    await S.ctmPlugin.syncClaudeUserCtmPlugin({ ...opts, isPrimary: false, configDir: realConfigDir }),
    { action: 'skipped', reason: 'not_primary', installedVersion: null },
  );
  assert.deepEqual(never.calls, [], 'no claude invocation before the gates pass');
  assert.deepEqual(report, []);

  // a scratch CLAUDE_CONFIG_DIR lets a non-primary instance through to the CLI (the installer's rule)
  const allowed = S.scriptedClaude([
    pharness.claudeMarketplaceList(['ctm-local', marketplaceDir]),
    S.ok('added\n'),
    pharness.claudePluginList([pharness.claudeInstalledRow('ctm@ctm-local', tree.version)]),
  ]);
  assert.equal((await S.ctmPlugin.syncClaudeUserCtmPlugin({ ...opts, isPrimary: false, runCli: allowed })).action, 'noop');

  // omitted configDir: the CLI inherits this process's env, so no per-call env is passed
  const inherited = S.scriptedClaude([
    pharness.claudeMarketplaceList(['ctm-local', marketplaceDir]),
    S.ok('added\n'),
    pharness.claudePluginList([pharness.claudeInstalledRow('ctm@ctm-local', tree.version)]),
  ]);
  await S.ctmPlugin.syncClaudeUserCtmPlugin({ ...opts, configDir: undefined, runCli: inherited });
  assert.deepEqual(inherited.opts, [undefined, undefined, undefined], 'no env override without an explicit config dir');
});

S.test('ENOENT is claude_missing; a non-zero exit is claude_failed and reports the command + output whole', async () => {
  const { tree, marketplaceDir, configDir } = await pharness.pluginFixture();
  const base = { tree, marketplaceDir, isPrimary: true, configDir, log: () => {} };

  const enoent = new Error('spawn claude ENOENT');
  enoent.code = 'ENOENT';
  const reported = [];
  const missing = await S.ctmPlugin.syncClaudeUserCtmPlugin({ ...base, runCli: async () => { throw enoent; }, report: (e) => reported.push(e) });
  assert.deepEqual(missing, { action: 'skipped', reason: 'claude_missing', installedVersion: null });
  assert.deepEqual(reported, [], 'a box without claude is a normal state, not a reported fault');

  // The Claude lane reports the same shape as the Codex one.
  const stderr = 'E'.repeat(400);
  const boom = S.scriptedClaude([{ code: 2, stdout: '', stderr }]);
  const calls = [];
  const failed = await S.ctmPlugin.syncClaudeUserCtmPlugin({ ...base, runCli: boom, report: (e, details) => calls.push([e, details]) });
  assert.deepEqual(failed, {
    action: 'skipped',
    reason: 'claude_failed',
    installedVersion: null,
    failure: { agent: 'claude', args: ['plugin', 'marketplace', 'list', '--json'], code: 2, stdout: '', stderr },
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0].message, 'claude plugin marketplace list --json exited 2');
  assert.deepEqual(calls[0][1], failed.failure);
});

S.test('a malformed `--json` answer is claude_failed, and the lane never guesses at the output', async () => {
  const { tree, marketplaceDir, configDir } = await pharness.pluginFixture();
  const reported = [];
  const base = {
    tree, marketplaceDir, isPrimary: true, configDir, log: () => {},
    report: (error, details) => reported.push({ error, details }),
  };

  // not JSON at all
  const garbage = S.scriptedClaude([S.ok('MARKETPLACE  ROOT\nctm-local  /x\n')]);
  const garbageOutcome = await S.ctmPlugin.syncClaudeUserCtmPlugin({ ...base, runCli: garbage });
  assert.equal(garbageOutcome.action, 'skipped');
  assert.equal(garbageOutcome.reason, 'claude_failed');
  assert.deepEqual(garbageOutcome.failure, {
    agent: 'claude', args: ['plugin', 'marketplace', 'list', '--json'], code: 0,
    stdout: 'MARKETPLACE  ROOT\nctm-local  /x\n', stderr: '',
  });
  assert.equal(reported.length, 1);
  assert.match(reported[0].error.message, /SyntaxError|JSON/i);
  assert.deepEqual(reported[0].details, garbageOutcome.failure, 'the details carry the output the lane refused');
  assert.equal(garbage.remaining(), 0, 'a broken answer stops the lane; nothing is installed from it');

  // JSON, but not the documented array
  const notAnArray = S.scriptedClaude([S.ok('{"name":"ctm-local"}\n')]);
  assert.equal((await S.ctmPlugin.syncClaudeUserCtmPlugin({ ...base, runCli: notAnArray })).reason, 'claude_failed');
  assert.equal(reported.length, 2);

  // the same contract for `plugin list --json`
  const badPluginList = S.scriptedClaude([
    pharness.claudeMarketplaceList(['ctm-local', marketplaceDir]),
    S.ok('added\n'), // The marketplace is re-declared before the plugin list
    S.ok('nope\n'),
  ]);
  assert.equal((await S.ctmPlugin.syncClaudeUserCtmPlugin({ ...base, runCli: badPluginList })).reason, 'claude_failed');
  assert.equal(reported.length, 3);
  assert.deepEqual(reported[2].details.args, ['plugin', 'list', '--json']);
  assert.deepEqual(badPluginList.calls.map((args) => args.join(' ')), [
    'plugin marketplace list --json',
    'plugin marketplace add ' + marketplaceDir,
    'plugin list --json',
  ]);
});

S.test('writeClaudeMarketplace writes a REAL versioned dir (no symlink) and is idempotent', async () => {
  const dataDirA = await fsp.mkdtemp(path.join(os.tmpdir(), 'ctm-plugin-claude-mkt-'));
  const dataDirB = await fsp.mkdtemp(path.join(os.tmpdir(), 'ctm-plugin-claude-mkt2-'));
  S.cleanup.push(dataDirA, dataDirB);
  const treeA = await S.ctmPlugin.ensureCtmPluginTree({ dataDir: dataDirA, packageVersion: '1.0.0', templatesRoot: S.fixtureRoot });
  const treeB = await S.ctmPlugin.ensureCtmPluginTree({ dataDir: dataDirB, packageVersion: '1.0.0', templatesRoot: S.fixtureRoot });

  const first = await S.ctmPlugin.writeClaudeMarketplace({ dataDir: dataDirA, tree: treeA });
  assert.equal(first.marketplaceDir, path.join(dataDirA, 'ctm-plugin', 'claude-marketplace'));
  const manifestPath = path.join(first.marketplaceDir, '.claude-plugin', 'marketplace.json');
  const manifest = JSON.parse(await fsp.readFile(manifestPath, 'utf8'));
  assert.deepEqual(manifest, {
    name: 'ctm-local',
    owner: { name: 'CTM' },
    plugins: [{ name: 'ctm', source: `./plugins/${path.basename(first.pluginRel)}`, description: 'CTM / Memda skills' }],
  });
  // The source is a real directory inside the marketplace, never a link out of it (2.1.322 refuses
  // the latter).
  const dir = path.join(first.marketplaceDir, 'plugins', path.basename(first.pluginRel));
  assert.equal((await fsp.lstat(dir)).isDirectory(), true, 'plugins/<name> is a real directory');
  assert.equal(await fsp.realpath(dir), dir, 'and not a symlink out of the marketplace');
  assert.equal(
    await fsp.readFile(path.join(dir, '.claude-plugin', 'plugin.json'), 'utf8'),
    await fsp.readFile(path.join(treeA.claudePluginDir, '.claude-plugin', 'plugin.json'), 'utf8'),
    'its bytes are the tree\'s bytes',
  );

  // Idempotent: the same tree rewrites the same bytes and keeps the same dir (no mtime change).
  const dirMtime = (await fsp.stat(dir)).mtimeMs;
  const again = await S.ctmPlugin.writeClaudeMarketplace({ dataDir: dataDirA, tree: treeA });
  assert.equal(again.marketplaceDir, first.marketplaceDir);
  assert.equal((await fsp.stat(dir)).mtimeMs, dirMtime, 'the real dir was not rewritten');
  assert.deepEqual(JSON.parse(await fsp.readFile(manifestPath, 'utf8')), manifest);

  // Switching trees writes a second dir and leaves no staging dir behind. `treeB` is the SAME real tree
  // content (one templates root), so give it a distinct sha12 -- that is all the dir name reads.
  const second = await S.ctmPlugin.writeClaudeMarketplace({ dataDir: dataDirA, tree: { ...treeB, sha12: 'ffffffffffff' } });
  assert.notEqual(path.basename(second.pluginRel), path.basename(first.pluginRel), 'a new tree lands in a new dir');
  assert.deepEqual(
    (await fsp.readdir(path.join(first.marketplaceDir, 'plugins'))).sort(),
    [path.basename(first.pluginRel), 'ctm-ffffffffffff'].sort(),
    'the previous dir stays alongside the new one',
  );
  assert.deepEqual(
    (await fsp.readdir(path.join(first.marketplaceDir, 'plugins'))).filter((name) => name.startsWith('.')),
    [],
    'no staging dir survives',
  );

  // The Claude marketplace never shares a directory with the Codex one.
  assert.notEqual(first.marketplaceDir, path.join(dataDirA, 'ctm-plugin', 'marketplace'));
  await assert.rejects(() => S.ctmPlugin.writeClaudeMarketplace({ dataDir: dataDirA }), /tree\.claudePluginDir is required/);
  await assert.rejects(() => S.ctmPlugin.writeClaudeMarketplace({ tree: treeA }), /dataDir is required/);
});

S.test('getCtmPluginStatus mirrors the last Claude user-scope outcome', async () => {
  const { tree, marketplaceDir, configDir } = await pharness.pluginFixture();
  S.ctmPlugin._resetForTests();
  try {
    assert.equal(S.ctmPlugin.getCtmPluginStatus().claudeUser, null, 'null before the first attempt');
    const runner = S.scriptedClaude([
      pharness.claudeMarketplaceList(['ctm-local', marketplaceDir]),
      S.ok('added\n'),
      pharness.claudePluginList([pharness.claudeInstalledRow('ctm@ctm-local', tree.version)]),
    ]);
    const outcome = await S.ctmPlugin.syncClaudeUserCtmPlugin({
      tree, marketplaceDir, isPrimary: true, configDir, runCli: runner,
      log: () => {}, report: () => {},
    });
    assert.equal(outcome.action, 'noop');
    assert.deepEqual(S.ctmPlugin.getCtmPluginStatus().claudeUser, outcome, 'and the last Claude outcome');
  } finally {
    S.ctmPlugin._resetForTests();
  }
});