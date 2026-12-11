'use strict';

// The CTM plugin LANE:
// what a failing lane reports, that no lane is gated on Memda MCP any more, how the Codex
// lane decides installed-ness without `codex plugin list`, and what the plugin now ships.
//
//   - a failing lane reports exactly ('ctm-plugin', Error('<bin> <args> exited <code>'),
//     {agent, args, code, stdout, stderr})
//   - the [managed-skills] line carries the harness, the reason, the failing subcommand and the code
//   - the outcome's `failure.stdout/stderr` are capped at 2000 chars each
//   - a throwing `isMcpConfigured` stub stops neither lane: both reach `installed`
//   - lib/ctm-plugin.js has no `mcp_not_configured` left
//   - the version cache dir present -> `noop`, and the CLI sees neither `plugin list` nor `plugin add`
//   - no cache dir -> `plugin add` once -> `installed`; an older version dir -> `updated`
//   - a box where `plugin list` would exit 1 is never asked, so it cannot change the outcome
//   - the tree ships exactly claude/skills/{delegate,fleet-sync,sa} and the same on codex, and
//     the shipped fleet-sync text is product-neutral (the tools-only body was taken out)
//   - a pristine fixture `fleet-sync` copy is retired once the Codex lane is live
//   - both lanes failing (plus a throwing retire) still completes boot, with both failures reported
//
// Every CLI here is a SCRIPTED stub and every path is inside a mkdtemp'd root: nothing in this file
// spawns a real `codex`/`claude`, and nothing reads or writes the real ~/.codex, ~/.claude or ~/.agents
// The real lane functions are driven with an explicit `codexHome`/`configDir`, so even their
// default runner would stay inside the fixture.

const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const installer = require('../lib/coding-cli-skill-installer');
const ctmPlugin = require('../lib/ctm-plugin');
const managedSkillsBoot = require('../lib/managed-skills-boot');

const CTM_PLUGIN_SOURCE = path.join(__dirname, '..', 'lib', 'ctm-plugin.js');
/** The shipped templates the running install reads (`_templates/<dir>/...`). */
const REAL_TEMPLATES_ROOT = installer._internals.BUNDLED_TEMPLATES_ROOT;
/** How much of each stream a failure carries -- pinned here on purpose: a silent shrink
 *  would hide the output that makes a boot failure diagnosable. */
const FAILURE_OUTPUT_CHARS = 2000;

let tmpRoot; // every path this file touches lives under here
let dataDir;
let codexHome;
let claudeConfigDir;
let marketplaceDir;
let claudeMarketplaceDir;
let tree; // one REAL tree, built once from the bundled templates

before(async () => {
  // CANONICALIZE: on macOS `os.tmpdir()` is `/var/folders/...`, a symlink to `/private/var/...`, and
  // the retirement sweep deliberately skips a root whose realpath differs from its spelling (a
  // Dropbox-shared `~/.codex` is another machine's tree too). Without this the retirement fixture root
  // would be skipped as `symlinked_root` on this machine and the test would assert nothing.
  tmpRoot = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), 'ctm-plugin-lane-')));
  dataDir = path.join(tmpRoot, 'data');
  codexHome = path.join(tmpRoot, 'codex-home');
  claudeConfigDir = path.join(tmpRoot, 'claude-config');
  marketplaceDir = path.join(dataDir, 'ctm-plugin', 'marketplace');
  claudeMarketplaceDir = path.join(dataDir, 'ctm-plugin', 'claude-marketplace');
  await fsp.mkdir(codexHome, { recursive: true });
  await fsp.mkdir(claudeConfigDir, { recursive: true });
  tree = await ctmPlugin.ensureCtmPluginTree({
    dataDir, packageVersion: '9.9.9', templatesRoot: REAL_TEMPLATES_ROOT,
  });
});

after(async () => {
  ctmPlugin._resetForTests();
  await fsp.rm(tmpRoot, { recursive: true, force: true });
});

beforeEach(() => {
  ctmPlugin._resetForTests();
  managedSkillsBoot._resetManagedSkillsBootLatchForTests();
});

// ---- stubs and fixtures -------------------------------------------------------------------------

/** A codex/claude stub driven by an ordered script; every argv is recorded. An empty queue THROWS, so a
 *  step that should not happen fails the test instead of silently returning undefined. */
function scriptedCli(bin, steps) {
  const calls = [];
  const queue = steps.slice();
  const runner = async (args) => {
    calls.push(args);
    if (!queue.length) throw new Error(`unexpected ${bin} call: ${bin} ${args.join(' ')}`);
    return queue.shift();
  };
  runner.calls = calls;
  runner.remaining = () => queue.length;
  return runner;
}

const ok = (stdout = '') => ({ code: 0, stdout, stderr: '' });

/** `codex plugin marketplace list` stdout for the given [name, root] rows. */
function marketplaceList(...rows) {
  return ok(`MARKETPLACE  ROOT\n${rows.map(([name, root]) => `${name}  ${root}`).join('\n')}\n`);
}

/** `claude plugin marketplace list --json` stdout for the given [name, dir] rows. */
function claudeMarketplaceList(...rows) {
  return ok(`${JSON.stringify(rows.map(([name, dir]) => ({ name, source: 'directory', path: dir, installLocation: dir })))}\n`);
}

/** `claude plugin list --json` stdout (`[]` for "nothing installed"). */
function claudePluginList(entries = []) {
  return ok(`${JSON.stringify(entries)}\n`);
}

/** The one timestamp every retirement assertion names (`<name>-20261110T010203Z`). */
const RETIRE_STAMP = new Date('2026-11-10T01:02:03.000Z');

/**
 * Point ONE harness home at the fixture for the duration of one test and restore it afterwards
 * (never at module top level). Called as `t.after(setEnv(key, value))`: the env is set at call
 * time, and the returned restorer is the after-hook, so it also runs when the test throws.
 */
function setEnv(key, value) {
  const previous = process.env[key];
  process.env[key] = value;
  return () => {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  };
}

/** The Claude lane's `noop` answer for the fixture tree: the marketplace is already listed, and the lane
 *  re-declares it anyway (`marketplace add`), then the row is current and enabled. */
const claudeNoop = () => scriptedCli('claude', [
  claudeMarketplaceList([ctmPlugin.CTM_MARKETPLACE_NAME, claudeMarketplaceDir]),
  ok('added\n'),
  claudePluginList([{ id: 'ctm@ctm-local', version: tree.version, scope: 'user', enabled: true }]),
]);

/**
 * The REAL legacy-copy sweep (`installer.retireLegacyManagedCopies`), with the two roots the boot step
 * resolves from the developer's own environment -- the Codex `.agents/skills` home and, when a test
 * forgot to point CODEX_HOME/CLAUDE_CONFIG_DIR at the fixture, the real `~/.codex|~/.claude` -- mapped
 * into the fixture. Nothing here can move a file in the developer's home.
 *
 * @param {{probe: Array, home: string, scratch: object, stamp: Date}} args `scratch.agents` replaces
 *   `<home>/.agents/skills`; `scratch.codex`/`scratch.claude` replace the real harness skill roots.
 */
function realSweep({ probe, home, scratch = {}, stamp }) {
  const realRoots = [
    path.join(os.homedir(), '.agents', 'skills'),
    path.dirname(installer.skillsRootFor('claude')),
    path.dirname(installer.skillsRootFor('codex')),
  ];
  const replacements = [scratch.agents, scratch.claude, scratch.codex];
  return async ({ agent, roots, isPrimary, log }) => {
    probe.push([agent, roots]);
    return installer.retireLegacyManagedCopies({
      agent,
      roots: roots.map((root) => {
        const at = realRoots.indexOf(root);
        return at === -1 || !replacements[at] ? root : replacements[at];
      }),
      isPrimary,
      realHome: home,
      now: () => stamp,
      log,
    });
  };
}

/** Seed `<root>/<name>/SKILL.md` (`diskBytes`) with the schema-2 `.ctm-managed` marker CTM writes for
 *  `markerBytes`' release: a marker-backed copy is what the sweep will move, and a copy whose bytes
 *  moved on is `edited` and never touched. */
async function seedLegacyCopy(root, name, templateDir, markerBytes, diskBytes = markerBytes) {
  const dir = path.join(root, name);
  await fsp.mkdir(dir, { recursive: true });
  const releaseDir = path.join(REAL_TEMPLATES_ROOT, templateDir);
  await fsp.writeFile(path.join(dir, 'SKILL.md'), diskBytes);
  await fsp.writeFile(path.join(dir, installer._internals.MARKER_FILE), `${JSON.stringify({
    schema: 2,
    name,
    version: fs.readFileSync(path.join(releaseDir, 'VERSION'), 'utf8').trim(),
    sha256: crypto.createHash('sha256').update(markerBytes).digest('hex'),
    installedAt: '2026-09-27T15:18:42.933Z',
    updatedAt: '2026-09-27T15:18:42.933Z',
    updatedBy: 'user',
    previousVersion: null,
    source: 'ctm-coding-cli-skill-installer',
  })}\n`);
  return dir;
}

/**
 * One boot run whose plugin lanes are the REAL `syncCodex*`/`syncClaudeUser*` with scripted CLIs.
 * `codexOutcome`/`claudeOutcome` replace a lane with a fixed outcome (for the cases that care about the
 * OTHER lane); `retire` is only ever provided by a test that wants a sweep.
 */
function bootRun({ codex, claude, codexOutcome, claudeOutcome, retire, log = () => {}, report, sync, isMcpConfigured } = {}) {
  const stub = {
    ensure: async () => tree,
    gc: async () => ({ removed: [] }),
    enabled: () => true,
    dataDir,
    packageVersion: '9.9.9',
    writeMarketplace: async () => ({ marketplaceDir }),
    writeClaudeMarketplace: async () => ({ marketplaceDir: claudeMarketplaceDir }),
    setRetired: ctmPlugin.setRetiredSkillCopies,
    syncCodex: codexOutcome
      ? async () => codexOutcome
      : (args) => ctmPlugin.syncCodexCtmPlugin({ ...args, codexHome, runCodex: codex }),
    syncClaudeUser: claudeOutcome
      ? async () => claudeOutcome
      : (args) => ctmPlugin.syncClaudeUserCtmPlugin({ ...args, configDir: claudeConfigDir, runCli: claude }),
  };
  if (retire) stub.retire = retire;
  return managedSkillsBoot.scheduleManagedSkillsRefreshAtBoot({
    isPrimary: true,
    sync: sync || (async () => ({ results: [], wrote: false })),
    ctmPlugin: stub,
    log,
    report,
    isMcpConfigured,
  });
}

/** Collect a boot run's report sink as `{scope, error, details}` triples. */
function sink() {
  const calls = [];
  const report = (scope, error, details) => calls.push({ scope, error, details });
  report.calls = calls;
  return report;
}

// ---- failures are reported whole -------------------------------

test('a failing Codex lane reports (ctm-plugin, Error, details) and the outcome carries them', async () => {
  const report = sink();
  const logs = [];
  const runner = scriptedCli('codex', [{ code: 1, stdout: '', stderr: 'boom' }]);
  await bootRun({
    codex: runner, claude: claudeNoop(), log: (line) => logs.push(line), report,
  });

  assert.equal(report.calls.length, 1, 'exactly one report for one failing lane');
  assert.equal(report.calls[0].scope, 'ctm-plugin', 'the SCOPE slot holds the scope, not the Error');
  assert.equal(report.calls[0].error.message, 'codex plugin marketplace list exited 1');
  // The spec's literal example names `plugin list`; that call was deleted, so the Codex lane's
  // first -- and here only -- failing command is the marketplace listing. The shape is the same.
  assert.deepEqual(report.calls[0].details, {
    agent: 'codex', args: ['plugin', 'marketplace', 'list'], code: 1, stdout: '', stderr: 'boom',
  });

  const status = ctmPlugin.getCtmPluginStatus();
  assert.deepEqual(status.codex, {
    action: 'skipped',
    reason: 'codex_failed',
    installedVersion: null,
    failure: { agent: 'codex', args: ['plugin', 'marketplace', 'list'], code: 1, stdout: '', stderr: 'boom' },
  });
  assert.equal(status.claudeUser.action, 'noop', 'the other lane is untouched by this one');
  assert.equal(runner.remaining(), 0, 'the lane stopped at the first failure');
  assert.ok(logs.includes('[managed-skills] codex ctm plugin skipped - (codex_failed: plugin marketplace exit 1: boom)'), logs.join('\n'));
});

test('the [managed-skills] line names the harness, the reason, the failing subcommand and the exit code', async () => {
  const logs = [];
  const runner = scriptedCli('codex', [{ code: 2, stdout: 'partial\n', stderr: 'no such marketplace\n' }]);
  await bootRun({
    codex: runner,
    claudeOutcome: { action: 'skipped', reason: 'claude_missing', installedVersion: null },
    log: (line) => logs.push(line),
    report: () => {},
  });

  // The spec's example line is `[managed-skills] codex ctm plugin skipped - (codex_failed: plugin list exit 1)`; see
  // the failing-lane test for why the subcommand here is `plugin marketplace`. The lane appends the CLI's own
  // first stderr line after the exit code.
  assert.deepEqual(
    logs.filter((line) => line.includes('ctm plugin skipped')),
    ['[managed-skills] codex ctm plugin skipped - (codex_failed: plugin marketplace exit 2: no such marketplace)'],
  );
  assert.deepEqual(logs, [
    `[managed-skills] ctm plugin tree ${tree.sha12} (delegate,fleet-sync,sa)`,
    '[managed-skills] codex ctm plugin skipped - (codex_failed: plugin marketplace exit 2: no such marketplace)',
  ], 'one tree line and one failure line, and nothing else');
});

test('stdout and stderr are capped at 2000 chars each, in the details AND in the outcome', async () => {
  const report = sink();
  const runner = scriptedCli('codex', [{ code: 3, stdout: 'o'.repeat(3000), stderr: 'e'.repeat(3000) }]);
  await bootRun({
    codex: runner,
    claudeOutcome: { action: 'skipped', reason: 'claude_missing', installedVersion: null },
    log: () => {}, report,
  });

  assert.equal(report.calls[0].details.stdout, 'o'.repeat(FAILURE_OUTPUT_CHARS));
  assert.equal(report.calls[0].details.stderr, 'e'.repeat(FAILURE_OUTPUT_CHARS));
  const { failure } = ctmPlugin.getCtmPluginStatus().codex;
  assert.equal(failure.stdout.length, FAILURE_OUTPUT_CHARS);
  assert.equal(failure.stderr.length, FAILURE_OUTPUT_CHARS);
  assert.equal(failure.code, 3);
});

test('the Claude lane reports the same shape, and its `plugin list --json` failure reads `plugin list exit 1`', async () => {
  const report = sink();
  const logs = [];
  const runner = scriptedCli('claude', [
    claudeMarketplaceList(),   // nothing registered yet
    ok('added\n'),             // marketplace add
    { code: 1, stdout: '', stderr: 'boom' }, // plugin list --json fails
  ]);
  await bootRun({
    codex: undefined,
    codexOutcome: { action: 'skipped', reason: 'codex_missing', installedVersion: null },
    claude: runner,
    log: (line) => logs.push(line), report,
  });

  assert.equal(report.calls.length, 1);
  assert.equal(report.calls[0].scope, 'ctm-plugin');
  assert.equal(report.calls[0].error.message, 'claude plugin list --json exited 1');
  assert.deepEqual(report.calls[0].details, {
    agent: 'claude', args: ['plugin', 'list', '--json'], code: 1, stdout: '', stderr: 'boom',
  });
  assert.ok(
    logs.includes('[managed-skills] claude ctm plugin skipped - (claude_failed: plugin list exit 1: boom)'),
    logs.join('\n'),
  );
  assert.equal(ctmPlugin.getCtmPluginStatus().claudeUser.reason, 'claude_failed');
});

// ---- default-on ------------------------------------------------

test('a throwing isMcpConfigured stub stops neither lane -- both reach installed', async () => {
  let gateCalls = 0;
  const gate = () => { gateCalls += 1; throw new Error('the Memda MCP gate must not be consulted'); };
  const syncArgs = [];
  const codex = scriptedCli('codex', [marketplaceList(), ok('added\n'), ok('installed\n')]);
  const claude = scriptedCli('claude', [claudeMarketplaceList(), ok('added\n'), claudePluginList(), ok('installed\n')]);

  const out = await bootRun({
    codex,
    claude,
    log: () => {},
    report: () => {},
    sync: async (args) => { syncArgs.push(args); return { results: [], wrote: false }; },
    isMcpConfigured: gate,
  });

  const status = ctmPlugin.getCtmPluginStatus();
  assert.equal(status.codex.action, 'installed');
  assert.equal(status.codex.installedVersion, tree.version);
  assert.equal(status.claudeUser.action, 'installed');
  assert.equal(status.claudeUser.installedVersion, tree.version);
  assert.deepEqual(out, { results: [], wrote: false }, 'boot resolves as usual');
  assert.equal(gateCalls, 0, 'nothing consults the gate any more');
  // The ONE remaining consumer is the dsh legacy copy lane, which RECEIVES it unchanged.
  assert.equal(syncArgs.length, 1);
  assert.equal(syncArgs[0].isMcpConfigured, gate);
  assert.deepEqual(syncArgs[0].agents, ['dsh']);
});

test('lib/ctm-plugin.js has no MCP gate left (grep mcp_not_configured -> no match)', () => {
  const source = fs.readFileSync(CTM_PLUGIN_SOURCE, 'utf8');
  assert.doesNotMatch(source, /mcp_not_configured/);
  assert.doesNotMatch(source, /isMcpConfigured/);
  assert.match(source, /boolFlag\('CTM_SKILLS_PLUGIN', true\)/, 'the lane stays default-on in source');
});

// ---- installed-ness is the plugin cache dir -------------------

test('the version cache dir present makes the lane a noop -- no `plugin list`, no `plugin add`', async () => {
  const runner = scriptedCli('codex', [marketplaceList([ctmPlugin.CTM_MARKETPLACE_NAME, marketplaceDir])]);
  const stats = [];
  const outcome = await ctmPlugin.syncCodexCtmPlugin({
    tree,
    marketplaceDir,
    isPrimary: true,
    codexHome,
    runCodex: runner,
    statFn: async (target) => { stats.push(target); return { isDirectory: () => true }; },
    log: () => {},
    report: (error) => { throw error; },
  });

  assert.deepEqual(outcome, { action: 'noop', reason: null, installedVersion: tree.version });
  assert.deepEqual(stats, [path.join(codexHome, 'plugins', 'cache', 'ctm-local', 'ctm', tree.version, 'skills')]);
  assert.deepEqual(runner.calls, [['plugin', 'marketplace', 'list']], 'one call, and no `plugin list`/`plugin add`');
  assert.equal(runner.remaining(), 0);
});

test('no cache dir -> `plugin add` once -> installed; an injected older version dir -> updated', async () => {
  const freshRunner = scriptedCli('codex', [marketplaceList([ctmPlugin.CTM_MARKETPLACE_NAME, marketplaceDir]), ok('installed\n')]);
  const fresh = await ctmPlugin.syncCodexCtmPlugin({
    tree,
    marketplaceDir,
    isPrimary: true,
    codexHome,
    runCodex: freshRunner,
    statFn: async () => ({ isDirectory: () => false }),
    readdirFn: async () => [],
    log: () => {},
    report: (error) => { throw error; },
  });
  assert.deepEqual(fresh, { action: 'installed', reason: null, installedVersion: tree.version });
  assert.deepEqual(freshRunner.calls.map((args) => args.join(' ')), [
    'plugin marketplace list', 'plugin add ctm@ctm-local',
  ]);

  const rows = [];
  const updateRunner = scriptedCli('codex', [marketplaceList([ctmPlugin.CTM_MARKETPLACE_NAME, marketplaceDir]), ok('installed\n')]);
  const updated = await ctmPlugin.syncCodexCtmPlugin({
    tree,
    marketplaceDir,
    isPrimary: true,
    codexHome,
    runCodex: updateRunner,
    statFn: async () => ({ isDirectory: () => false }),
    readdirFn: async (target, options) => {
      rows.push([target, options]);
      return [{ name: '1.0.0+deadbeefdead', isDirectory: () => true }];
    },
    log: () => {},
    report: (error) => { throw error; },
  });
  assert.deepEqual(updated, { action: 'updated', reason: null, installedVersion: tree.version });
  assert.deepEqual(rows.map(([target]) => target), [path.join(codexHome, 'plugins', 'cache', 'ctm-local', 'ctm')]);
});

test('a box where `plugin list` would exit 1 is never asked, so it cannot change the outcome', async () => {
  const calls = [];
  const runner = async (args) => {
    calls.push(args.join(' '));
    if (args[0] === 'plugin' && args[1] === 'list') return { code: 1, stdout: '', stderr: 'this command fails on this box' };
    if (args[1] === 'marketplace' && args[2] === 'list') return marketplaceList([ctmPlugin.CTM_MARKETPLACE_NAME, marketplaceDir]);
    return ok('done\n');
  };
  const outcome = await ctmPlugin.syncCodexCtmPlugin({
    tree,
    marketplaceDir,
    isPrimary: true,
    codexHome,
    runCodex: runner,
    statFn: async () => ({ isDirectory: () => true }),
    log: () => {},
    report: (error) => { throw error; },
  });

  assert.deepEqual(outcome, { action: 'noop', reason: null, installedVersion: tree.version });
  assert.deepEqual(calls, ['plugin marketplace list'], 'the failing command is not in the lane any more');
});

// ---- fleet-sync ships again ---

test('the tree ships exactly claude/skills/{delegate,fleet-sync,sa} and the same on codex', async () => {
  const shipped = [];
  for (const agent of ['claude', 'codex']) {
    const dir = path.join(tree.treeDir, agent, 'skills');
    for (const entry of await fsp.readdir(dir, { withFileTypes: true })) {
      shipped.push(`${agent}/skills/${entry.name}${entry.isDirectory() ? '' : ' (not a directory)'}`);
    }
  }
  assert.deepEqual(shipped.sort(), [
    'claude/skills/delegate', 'claude/skills/fleet-sync', 'claude/skills/sa',
    'codex/skills/delegate', 'codex/skills/fleet-sync', 'codex/skills/sa',
  ]);
  assert.deepEqual(tree.skills, ['delegate', 'fleet-sync', 'sa'], 'the tree manifest agrees');
  assert.ok(
    fs.existsSync(path.join(REAL_TEMPLATES_ROOT, 'fleet-sync', 'templates', 'claude', 'SKILL.md')),
    'the release beside it is the same text: that is what makes a stale copy classify as CTM\'s own',
  );
});

test('the shipped fleet-sync text is product-neutral and names the CTM CLI, not a repo path', async () => {
  for (const agent of ['claude', 'codex']) {
    const text = await fsp.readFile(path.join(tree.treeDir, agent, 'skills', 'fleet-sync', 'SKILL.md'), 'utf8');
    // The successor must not carry the tools-repo-only invocation that took it out of the plugin.
    assert.doesNotMatch(text, /packages\/ctm\/bin\/land\.js/);
    assert.doesNotMatch(text, /\bmemda-oss\b|-private\b|\.claude\/skills|\.agents\/skills/);
    assert.match(text, /land sync --fleet --json/, 'the multi-repo verb is what the skill runs');
    assert.match(text, /fleet-sync\.json/, 'and it names the machine-local list');
    assert.match(text, /`skipped`/, 'the walk reports the repos it did not reach');
    assert.match(text, /`restart\.status`/, 'and the ONE restart the run schedules after the walk');
    assert.match(text, /\| `scheduled` \|/, 'reported as scheduled (detached), never as a confirmation');
  }
});

test('a pristine fixture fleet-sync copy is retired once the Codex lane is live', async (t) => {
  const home = path.join(tmpRoot, 'ac4b');
  const scratchCodex = path.join(home, '.codex');
  const scriptsDir = await seedLegacyCopy(path.join(scratchCodex, 'skills'), 'fleet-sync', 'fleet-sync',
    fs.readFileSync(path.join(REAL_TEMPLATES_ROOT, 'fleet-sync', 'templates', 'codex', 'SKILL.md')));
  const text = fs.readFileSync(path.join(scriptsDir, 'SKILL.md'));

  // CODEX_HOME is what the boot step's `skillsRootFor('codex')` reads, so the swept root is the fixture.
  t.after(setEnv('CODEX_HOME', scratchCodex));

  const swept = [];
  await bootRun({
    codex: scriptedCli('codex', [marketplaceList(), ok('added\n'), ok('installed\n')]),
    claudeOutcome: { action: 'skipped', reason: 'claude_missing', installedVersion: null },
    log: () => {},
    report: () => {},
    retire: realSweep({
      probe: swept,
      home,
      scratch: { agents: path.join(home, 'agents-skills'), codex: path.join(scratchCodex, 'skills') },
      stamp: RETIRE_STAMP,
    }),
  });

  assert.deepEqual(swept.map(([agent]) => agent), ['codex'], 'claude was not live, so only codex is swept');
  assert.deepEqual(swept[0][1], [path.join(scratchCodex, 'skills'), path.join(os.homedir(), '.agents', 'skills')]);
  assert.ok(!fs.existsSync(scriptsDir), 'the pristine copy left the Codex skill root');
  const to = path.join(scratchCodex, 'skills', '.ctm-retired', 'fleet-sync-20261110T010203Z');
  assert.ok(fs.readFileSync(path.join(to, 'SKILL.md')).equals(text), 'moved, not deleted');
  const retired = ctmPlugin.getCtmPluginStatus().retired.codex.find((row) => row.name === 'fleet-sync');
  assert.deepEqual([retired.action, retired.retired, retired.skipped], ['noop', true, null]);
});

test('runRetireStep moves a pristine <tmp>/.claude/skills/delegate and leaves an edited `sa`', async (t) => {
  const home = path.join(tmpRoot, 'ac1b');
  const scratchClaude = path.join(home, '.claude');
  const claudeSkills = path.join(scratchClaude, 'skills');
  const pristine = fs.readFileSync(path.join(REAL_TEMPLATES_ROOT, 'delegate-worker', 'templates', 'claude', 'SKILL.md'));
  const delegateDir = await seedLegacyCopy(claudeSkills, 'delegate', 'delegate-worker', pristine);
  // The user's own edit: the marker still names the text CTM wrote, the bytes on disk do not.
  const editedBytes = Buffer.concat([pristine, Buffer.from('\nlocal tweak by the user\n')]);
  const saDir = await seedLegacyCopy(claudeSkills, 'sa', 'super-agent', pristine, editedBytes);
  t.after(setEnv('CLAUDE_CONFIG_DIR', scratchClaude));

  const swept = [];
  await bootRun({
    codexOutcome: { action: 'skipped', reason: 'codex_missing', installedVersion: null },
    claude: scriptedCli('claude', [claudeMarketplaceList(), ok('added\n'), claudePluginList(), ok('installed\n')]),
    log: () => {},
    report: () => {},
    retire: realSweep({ probe: swept, home, scratch: { claude: claudeSkills }, stamp: RETIRE_STAMP }),
  });

  assert.deepEqual(swept, [['claude', [claudeSkills]]], 'a live claude lane sweeps the Claude skill root');
  const rows = ctmPlugin.getCtmPluginStatus().retired.claude;
  const rowFor = (name) => rows.find((row) => row.name === name);
  assert.deepEqual(
    [rowFor('delegate').action, rowFor('delegate').retired, rowFor('delegate').skipped, rowFor('delegate').to],
    ['noop', true, null, path.join(claudeSkills, '.ctm-retired', 'delegate-20261110T010203Z')],
  );
  assert.ok(!fs.existsSync(delegateDir), 'the pristine copy is gone from the skill root');
  assert.ok(fs.readFileSync(path.join(rowFor('delegate').to, 'SKILL.md')).equals(pristine), 'moved, not deleted');

  assert.deepEqual(
    [rowFor('sa').action, rowFor('sa').retired, rowFor('sa').skipped],
    ['edited', false, 'not_pristine'],
    'an edited copy is reported, never moved',
  );
  assert.ok(fs.readFileSync(path.join(saDir, 'SKILL.md')).equals(editedBytes), 'the user\'s bytes are untouched');
});

// ---- meta: nothing about a lane failure may stop boot ------------------------------------

test('both lanes failing (plus a throwing retire) still completes boot and reports both failures', async () => {
  const report = sink();
  const logs = [];
  const codex = scriptedCli('codex', [{ code: 1, stdout: '', stderr: 'codex is unhappy' }]);
  const claude = scriptedCli('claude', [claudeMarketplaceList(), ok('added\n'), { code: 4, stdout: '', stderr: 'claude is unhappy' }]);

  const out = await bootRun({
    codex,
    claude,
    log: (line) => logs.push(line), report,
    retire: async () => { throw new Error('the sweep exploded'); },
  });

  assert.deepEqual(out, { results: [], wrote: false }, 'boot resolves with its normal shape');
  const status = ctmPlugin.getCtmPluginStatus();
  assert.deepEqual(status.codex.failure.args, ['plugin', 'marketplace', 'list'], 'the Codex failure names its command');
  assert.deepEqual(status.claudeUser.failure.args, ['plugin', 'list', '--json'], 'and so does the Claude one');
  assert.deepEqual(report.calls.map((call) => call.scope), ['ctm-plugin', 'ctm-plugin']);
  assert.deepEqual(report.calls.map((call) => call.error.message), [
    'codex plugin marketplace list exited 1',
    'claude plugin list --json exited 4',
  ]);
  assert.deepEqual(logs.filter((line) => line.includes('ctm plugin skipped')), [
    '[managed-skills] codex ctm plugin skipped - (codex_failed: plugin marketplace exit 1: codex is unhappy)',
    '[managed-skills] claude ctm plugin skipped - (claude_failed: plugin list exit 4: claude is unhappy)',
  ], 'both failure lines carry their command and exit code');
});

test('a throwing retire is reported and boot still resolves', async () => {
  const report = sink();
  const boom = new Error('the sweep exploded');
  // The Claude lane is live, so the sweep runs -- and throws.
  const outcome = await bootRun({
    codexOutcome: { action: 'skipped', reason: 'codex_missing', installedVersion: null },
    claude: scriptedCli('claude', [claudeMarketplaceList(), ok('added\n'), claudePluginList(), ok('installed\n')]),
    log: () => {}, report,
    retire: async () => { throw boom; },
  });

  assert.deepEqual(outcome, { results: [], wrote: false });
  assert.deepEqual(report.calls.map((call) => [call.scope, call.error]), [['managed-skills:boot', boom]]);
  assert.equal(ctmPlugin.getCtmPluginStatus().claudeUser.action, 'installed', 'the lane outcome is still published');
});

// ---- One agent lane's failure never skips the other lane ----------------------------------
//
// On win32 the Codex marketplace write threw (`UNKNOWN: unknown error, stat`, the entry a previous
// release left as a junction), and because that throw escaped `runCtmPluginStep` the Claude lane never
// ran -- its install AND its row both disappeared. Each lane now reports its own row and the other
// lane is untouched.

/** A plugin stub whose two lanes are driven by explicit functions, so a test can make exactly one throw. */
function laneStub({ writeCodex, writeClaude }) {
  const calls = { writeClaudeMarketplace: 0, syncClaudeUser: 0, writeMarketplace: 0, syncCodex: 0 };
  return {
    calls,
    ensure: async () => tree,
    gc: async () => ({ removed: [] }),
    enabled: () => true,
    dataDir,
    packageVersion: '9.9.9',
    writeMarketplace: async (args) => { calls.writeMarketplace += 1; return writeCodex(args); },
    syncCodex: async () => { calls.syncCodex += 1; return { action: 'installed', reason: null, installedVersion: tree.version }; },
    writeClaudeMarketplace: async () => { calls.writeClaudeMarketplace += 1; return writeClaude(); },
    syncClaudeUser: async () => { calls.syncClaudeUser += 1; return { action: 'noop', reason: null, installedVersion: tree.version }; },
  };
}

test('N25-1: a THROWING Codex marketplace write reports its own row and the Claude lane still runs', async () => {
  const report = sink();
  const boom = new Error('UNKNOWN: unknown error, stat the marketplace entry');
  const stub = laneStub({
    writeCodex: async () => { throw boom; },
    writeClaude: async () => ({ marketplaceDir: claudeMarketplaceDir }),
  });

  const out = await managedSkillsBoot.scheduleManagedSkillsRefreshAtBoot({
    isPrimary: true, sync: async () => ({ results: [], wrote: false }), ctmPlugin: stub,
    log: () => {}, report,
  });

  assert.deepEqual(out, { results: [], wrote: false }, 'boot still resolves');
  assert.equal(stub.calls.writeClaudeMarketplace, 1, 'the Claude lane still wrote its marketplace after the Codex lane threw');
  assert.equal(stub.calls.syncClaudeUser, 1, 'and its install step ran too');
  assert.deepEqual(report.calls.map((call) => [call.scope, call.error]), [['managed-skills:boot', boom]],
    'the Codex failure is its own single row');
});

test('N25-1: both lanes throwing are two separate rows, and boot still resolves', async () => {
  const report = sink();
  const codexBoom = new Error('codex marketplace write exploded');
  const claudeBoom = new Error('claude marketplace write exploded');
  const stub = laneStub({
    writeCodex: async () => { throw codexBoom; },
    writeClaude: async () => { throw claudeBoom; },
  });

  const out = await managedSkillsBoot.scheduleManagedSkillsRefreshAtBoot({
    isPrimary: true, sync: async () => ({ results: [], wrote: false }), ctmPlugin: stub,
    log: () => {}, report,
  });

  assert.deepEqual(out, { results: [], wrote: false });
  assert.deepEqual(report.calls.map((call) => [call.scope, call.error]), [
    ['managed-skills:boot', codexBoom],
    ['managed-skills:boot', claudeBoom],
  ], 'each lane reports its own row -- the second is not skipped by the first');
});

// ---- Claude lane heal -------
//
// The 2.1.322 facts measured in a scratch CLAUDE_CONFIG_DIR:
//   * with `extraKnownMarketplaces` gone from `settings.json`, `plugin update` refuses a marketplace
//     `source` that resolves through a symlink out of the marketplace dir;
//   * the same state with a REAL directory copy updates fine -> the Claude marketplace must ship
//     `plugins/ctm-<sha12>/` as a directory, keeping the newest previous one for sessions loaded
//     in place;
//   * `plugin marketplace list` still names `ctm-local` after the key is lost, so the lane must
//     always re-declare it;
//   * a lost `enabledPlugins` key reads `enabled: false` while `plugin disable` writes `false` --
//     absent means "enable it", explicit `false` is respected.

/** `<sha12>` a tree's bytes are copied to. */
const claudePluginDirName = (treeLike) => `${ctmPlugin.CTM_PLUGIN_NAME}-${treeLike.sha12}`;
/** The absolute `plugins/ctm-<sha12>/` dir inside the Claude marketplace. */
const claudePluginDirFor = (writeResult) => path.resolve(writeResult.marketplaceDir, writeResult.pluginRel);

/** The real directory the marketplace manifest's `source` names. */
async function claudeManifestSource(writeResult) {
  const manifest = JSON.parse(await fsp.readFile(
    path.join(writeResult.marketplaceDir, '.claude-plugin', 'marketplace.json'), 'utf8'));
  return manifest.plugins[0].source;
}

/** Every symlink below `dir`, as relPaths. The Claude marketplace must hold none. */
async function symlinksUnder(dir) {
  const found = [];
  async function walk(current, prefix) {
    for (const entry of await fsp.readdir(current, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = path.join(current, entry.name);
      const stat = await fsp.lstat(full);
      if (stat.isSymbolicLink()) found.push(rel);
      else if (stat.isDirectory()) await walk(full, rel);
    }
  }
  await walk(dir, '');
  return found;
}

/** A scratch Claude marketplace + config dir for one Claude-lane case, under this file's tmpRoot. */
async function ac1Fixture(name, packageVersion = '1.0.0') {
  const dir = path.join(tmpRoot, name);
  await fsp.mkdir(dir, { recursive: true });
  const treeA = await ctmPlugin.ensureCtmPluginTree({ dataDir: dir, packageVersion, templatesRoot: REAL_TEMPLATES_ROOT });
  const written = await ctmPlugin.writeClaudeMarketplace({ dataDir: dir, tree: treeA });
  const configDir = path.join(dir, 'claude-config');
  await fsp.mkdir(configDir, { recursive: true });
  return { dir, tree: treeA, written, configDir };
}

/** A DISTINCT real plugin source per label, so a tree switch can be driven without rebuilding the
 *  bundled templates: `sha12` is what names the dir, and the tree dir is content-addressed. */
async function writeClaudeMarketplaceFor(dir, label) {
  const treeDir = path.join(dir, 'trees', label);
  const claudePluginDir = path.join(treeDir, 'claude');
  await fsp.mkdir(path.join(claudePluginDir, '.claude-plugin'), { recursive: true });
  await fsp.writeFile(path.join(claudePluginDir, '.claude-plugin', 'plugin.json'),
    `${JSON.stringify({ name: 'ctm', version: `1.0.0+${label}` })}\n`);
  return ctmPlugin.writeClaudeMarketplace({
    dataDir: dir, tree: { sha12: label, version: `1.0.0+${label}`, treeDir, claudePluginDir },
  });
}

/** The `plugin list --json` row for an installed `ctm@ctm-local`, enabled unless told otherwise. */
const claudeRow = (v, enabled = true) => ({ id: 'ctm@ctm-local', version: v, scope: 'user', enabled, folderVersion: v });

test('the Claude marketplace ships a REAL versioned dir and the manifest source names it', async () => {
  const { dir, tree: treeA, written } = await ac1Fixture('ac1a');
  const name = claudePluginDirName(treeA);

  assert.equal(written.marketplaceDir, path.join(dir, 'ctm-plugin', 'claude-marketplace'));
  assert.equal(written.pluginRel, `./plugins/${name}`, 'source is the versioned relative path');
  assert.equal(await claudeManifestSource(written), `./plugins/${name}`);

  const pluginDir = claudePluginDirFor(written);
  assert.equal(pluginDir, path.join(written.marketplaceDir, 'plugins', name));
  assert.equal((await fsp.lstat(pluginDir)).isDirectory(), true, 'plugins/<name> is a real directory');
  assert.equal(await fsp.realpath(pluginDir), pluginDir, 'and not a symlink out of the marketplace');
  // The copy holds the tree's bytes.
  assert.equal(
    await fsp.readFile(path.join(pluginDir, '.claude-plugin', 'plugin.json'), 'utf8'),
    await fsp.readFile(path.join(treeA.claudePluginDir, '.claude-plugin', 'plugin.json'), 'utf8'),
  );
  assert.deepEqual(await fsp.readdir(path.join(pluginDir, 'skills')), ['delegate', 'fleet-sync', 'sa']);
  // The prohibition: no symlink anywhere under the marketplace.
  assert.deepEqual(await symlinksUnder(written.marketplaceDir), [], 'no symlink under the Claude marketplace');
});

test('a second call for the same tree rewrites nothing and leaves no staging dir', async () => {
  const { dir, tree, written } = await ac1Fixture('ac1b');
  const pluginDir = claudePluginDirFor(written);
  const before = await fsp.stat(pluginDir);

  const again = await ctmPlugin.writeClaudeMarketplace({ dataDir: dir, tree });
  assert.deepEqual(again.pluginRel, written.pluginRel);
  const after = await fsp.stat(pluginDir);
  assert.equal(after.ino, before.ino, 'the same inode: the dir was reused, not recopied');
  assert.equal(after.mtimeMs, before.mtimeMs, 'and not rewritten');
  assert.deepEqual(
    (await fsp.readdir(path.join(written.marketplaceDir, 'plugins'))).filter((entry) => entry.startsWith('.')),
    [],
    'no staging dir survives',
  );
});

test('switching A -> B -> C keeps the newest previous dir and drops the legacy symlink', async () => {
  const dir = path.join(tmpRoot, 'ac1c');
  await fsp.mkdir(dir, { recursive: true });
  // Distinct trees via distinct plugin-source bytes, so this test does not depend on the bundled
  // templates' sha (three package versions would still resolve to ONE sha -- the version is derived
  // FROM the sha).
  const first = await writeClaudeMarketplaceFor(dir, 'aaaaaaaaaaaa');
  const pluginsDir = path.join(first.marketplaceDir, 'plugins');
  // The pre-2.1.322 layout: a `plugins/ctm` symlink the lane must retire.
  await fsp.symlink(path.join(dir, 'trees', 'aaaaaaaaaaaa', 'claude'), path.join(pluginsDir, 'ctm'), 'dir');

  await writeClaudeMarketplaceFor(dir, 'bbbbbbbbbbbb');
  const last = await writeClaudeMarketplaceFor(dir, 'cccccccccccc');
  assert.equal(last.pluginRel, './plugins/ctm-cccccccccccc');
  assert.equal(await claudeManifestSource(last), './plugins/ctm-cccccccccccc');

  assert.deepEqual((await fsp.readdir(pluginsDir)).sort(), [
    'ctm-bbbbbbbbbbbb', 'ctm-cccccccccccc',
  ], 'exactly the previous dir and the current one');
  assert.equal(await fsp.lstat(path.join(pluginsDir, 'ctm')).catch(() => null), null, 'the legacy symlink is gone');
  assert.deepEqual(await symlinksUnder(first.marketplaceDir), []);
});

test('`marketplace add` always runs, even when the listing already names ctm-local at this dir', async () => {
  const { tree: treeA, written, configDir } = await ac1Fixture('ac1d');
  const runner = scriptedCli('claude', [
    claudeMarketplaceList([ctmPlugin.CTM_MARKETPLACE_NAME, written.marketplaceDir]),
    ok('already on disk\n'),   // Marketplace add is idempotent and re-declares the dir
    claudePluginList([claudeRow(treeA.version)]),
  ]);
  const outcome = await ctmPlugin.syncClaudeUserCtmPlugin({
    tree: treeA, marketplaceDir: written.marketplaceDir, isPrimary: true, configDir, runCli: runner,
    log: () => {}, report: (e) => { throw e; },
  });

  assert.deepEqual(outcome, { action: 'noop', reason: null, installedVersion: treeA.version });
  assert.deepEqual(runner.calls.map((args) => args.join(' ')), [
    'plugin marketplace list --json',
    `plugin marketplace add ${written.marketplaceDir}`,
    'plugin list --json',
  ]);
  assert.equal(runner.remaining(), 0);
});

test('a ctm-local row pointing at another dir is still removed before the add', async () => {
  const { tree: treeA, written, configDir } = await ac1Fixture('ac1d2');
  const runner = scriptedCli('claude', [
    claudeMarketplaceList([ctmPlugin.CTM_MARKETPLACE_NAME, '/somewhere/else']),
    ok('removed\n'),
    ok('added\n'),
    claudePluginList([claudeRow(treeA.version)]),
  ]);
  const outcome = await ctmPlugin.syncClaudeUserCtmPlugin({
    tree: treeA, marketplaceDir: written.marketplaceDir, isPrimary: true, configDir, runCli: runner,
    log: () => {}, report: (e) => { throw e; },
  });

  assert.equal(outcome.action, 'noop');
  assert.deepEqual(runner.calls.map((args) => args.join(' ')), [
    'plugin marketplace list --json',
    'plugin marketplace remove ctm-local',
    `plugin marketplace add ${written.marketplaceDir}`,
    'plugin list --json',
  ]);
});

test('enabled:false with the settings key ABSENT runs `plugin enable`; version equal -> action enabled', async () => {
  const { tree: treeA, written, configDir } = await ac1Fixture('ac1e');
  // The key-absent state: settings.json exists but has lost `enabledPlugins` (absent, not false).
  await fsp.writeFile(path.join(configDir, 'settings.json'), `${JSON.stringify({ model: 'opus' }, null, 2)}\n`);

  const runner = scriptedCli('claude', [
    claudeMarketplaceList([ctmPlugin.CTM_MARKETPLACE_NAME, written.marketplaceDir]),
    ok('added\n'),
    claudePluginList([claudeRow(treeA.version, false)]),
    ok('enabled\n'),                    // plugin enable
  ]);
  const logs = [];
  const outcome = await ctmPlugin.syncClaudeUserCtmPlugin({
    tree: treeA, marketplaceDir: written.marketplaceDir, isPrimary: true, configDir, runCli: runner,
    log: (line) => logs.push(line), report: (e) => { throw e; },
  });

  assert.deepEqual(outcome, { action: 'enabled', reason: null, installedVersion: treeA.version, enabled: true });
  assert.deepEqual(runner.calls.map((args) => args.join(' ')), [
    'plugin marketplace list --json',
    `plugin marketplace add ${written.marketplaceDir}`,
    'plugin list --json',
    'plugin enable ctm@ctm-local',
  ]);
  assert.equal(runner.remaining(), 0, 'the version already matched, so no update ran');
  assert.deepEqual(logs, [`[managed-skills] claude ctm plugin enabled ${treeA.version} (ok)`]);
});

test('enabling a stale version updates it, and the outcome carries `enabled: true`', async () => {
  const { tree: treeA, written, configDir } = await ac1Fixture('ac1e2');
  // No settings.json at all is the same "key absent" state as a settings.json without the key.
  const runner = scriptedCli('claude', [
    claudeMarketplaceList([ctmPlugin.CTM_MARKETPLACE_NAME, written.marketplaceDir]),
    ok('added\n'),
    claudePluginList([claudeRow('1.0.0+0ld5ha000000', false)]),
    ok('enabled\n'),
    ok('updated\n'),
  ]);
  const outcome = await ctmPlugin.syncClaudeUserCtmPlugin({
    tree: treeA, marketplaceDir: written.marketplaceDir, isPrimary: true, configDir, runCli: runner,
    log: () => {}, report: (e) => { throw e; },
  });

  assert.deepEqual(outcome, { action: 'updated', reason: null, installedVersion: treeA.version, enabled: true });
  assert.deepEqual(runner.calls.map((args) => args.join(' ')).slice(-2), [
    'plugin enable ctm@ctm-local',
    'plugin update ctm@ctm-local',
  ]);
});

test('enabled:false with an explicit settings false is respected -- no enable, no update', async () => {
  const { tree: treeA, written, configDir } = await ac1Fixture('ac1f');
  await fsp.writeFile(path.join(configDir, 'settings.json'),
    `${JSON.stringify({ enabledPlugins: { 'ctm@ctm-local': false } }, null, 2)}\n`);

  const leftover = scriptedCli('claude', [ok('should not run\n')]);
  const runner = scriptedCli('claude', [
    claudeMarketplaceList([ctmPlugin.CTM_MARKETPLACE_NAME, written.marketplaceDir]),
    ok('added\n'),
    claudePluginList([claudeRow(treeA.version, false)]),
  ]);
  const outcome = await ctmPlugin.syncClaudeUserCtmPlugin({
    tree: treeA, marketplaceDir: written.marketplaceDir, isPrimary: true, configDir, runCli: runner,
    log: () => {}, report: (e) => { throw e; },
  });

  assert.deepEqual(outcome, { action: 'skipped', reason: 'user_disabled', installedVersion: treeA.version });
  assert.deepEqual(runner.calls.map((args) => args.join(' ')), [
    'plugin marketplace list --json',
    `plugin marketplace add ${written.marketplaceDir}`,
    'plugin list --json',
  ]);
  assert.equal(runner.remaining(), 0, 'the lane stopped without enabling or updating');
  assert.equal(leftover.calls.length, 0);
});

test('a failing `plugin enable` reports the failure and answers skipped/claude_failed', async () => {
  const { tree: treeA, written, configDir } = await ac1Fixture('ac1g');
  const runner = scriptedCli('claude', [
    claudeMarketplaceList([ctmPlugin.CTM_MARKETPLACE_NAME, written.marketplaceDir]),
    ok('added\n'),
    claudePluginList([claudeRow(treeA.version, false)]),
    { code: 1, stdout: '', stderr: 'cannot enable\n' },
  ]);
  const reported = [];
  const outcome = await ctmPlugin.syncClaudeUserCtmPlugin({
    tree: treeA, marketplaceDir: written.marketplaceDir, isPrimary: true, configDir, runCli: runner,
    log: () => {}, report: (error, details) => reported.push({ error, details }),
  });

  assert.equal(outcome.action, 'skipped');
  assert.equal(outcome.reason, 'claude_failed');
  assert.deepEqual(outcome.failure, {
    agent: 'claude', args: ['plugin', 'enable', 'ctm@ctm-local'], code: 1, stdout: '', stderr: 'cannot enable\n',
  });
  assert.equal(reported.length, 1, 'one report for the failing enable');
  assert.equal(reported[0].error.message, 'claude plugin enable ctm@ctm-local exited 1');
  assert.deepEqual(reported[0].details, outcome.failure, 'the details carry the command and its output');
  assert.equal(runner.remaining(), 0, 'the lane stopped at the failure');
});

test('readClaudeEnabledPluginFlag separates absent from false and never throws', async () => {
  const dir = path.join(tmpRoot, 'ac1-flag');
  await fsp.mkdir(dir, { recursive: true });
  const settings = path.join(dir, 'settings.json');
  const flag = () => ctmPlugin.readClaudeEnabledPluginFlag(dir, 'ctm@ctm-local');
  const disabled = `${JSON.stringify({ enabledPlugins: { 'ctm@ctm-local': false } })}\n`;

  assert.equal(await flag(), undefined, 'no settings.json at all -> key absent');
  await fsp.writeFile(settings, 'not json at all\n');
  // A settings.json CTM cannot parse is REPORTed, still answers "no opinion", and never throws.
  const reported = [];
  assert.equal(
    await ctmPlugin.readClaudeEnabledPluginFlag(dir, 'ctm@ctm-local', { report: (error) => reported.push(error) }),
    undefined,
    'unparsable JSON -> key absent',
  );
  assert.equal(reported.length, 1, 'the parse fault reached the report sink instead of throwing');
  assert.equal(await flag(), undefined, 'and a caller with no sink still gets an answer');
  await fsp.writeFile(settings, `${JSON.stringify({ enabledPlugins: {} })}\n`);
  assert.equal(await flag(), undefined, 'empty enabledPlugins -> key absent');
  await fsp.writeFile(settings, `${JSON.stringify({ enabledPlugins: { 'ctm@ctm-local': true } })}\n`);
  assert.equal(await flag(), true);
  await fsp.writeFile(settings, disabled);
  assert.equal(await flag(), false, 'the explicit disable wins');
  // The read never rewrites the file CTM does not own.
  assert.equal(await fsp.readFile(settings, 'utf8'), disabled);
  assert.equal(await ctmPlugin.readClaudeEnabledPluginFlag('', 'ctm@ctm-local'), undefined, 'no config dir -> no opinion');
});

test('the Codex marketplace keeps its symlink on POSIX (win32 is a real directory)', async () => {
  const dir = path.join(tmpRoot, 'ac1h');
  await fsp.mkdir(dir, { recursive: true });
  const treeA = await ctmPlugin.ensureCtmPluginTree({ dataDir: dir, packageVersion: '1.0.0', templatesRoot: REAL_TEMPLATES_ROOT });
  // This test runs on the DEFAULT platform (linux on CI), where the Codex lane is a symlink. The win32 branch
  // is a real directory copy instead; that branch is pinned win32-injected in
  // tests/ctm-plugin-link-idempotent.test.js.
  const codex = await ctmPlugin.writeCodexMarketplace({ dataDir: dir, tree: treeA });
  const link = path.join(codex.marketplaceDir, 'plugins', 'ctm');
  assert.equal(await fsp.readlink(link), treeA.codexPluginDir, 'Codex still resolves through a symlink on POSIX');
  assert.equal(codex.pluginRel, './plugins/ctm');
  const manifest = JSON.parse(await fsp.readFile(path.join(codex.marketplaceDir, '.agents', 'plugins', 'marketplace.json'), 'utf8'));
  assert.deepEqual(manifest.plugins[0].source, { source: 'local', path: './plugins/ctm' });

  // …and the two marketplaces never alias each other.
  const claude = await ctmPlugin.writeClaudeMarketplace({ dataDir: dir, tree: treeA });
  assert.notEqual(codex.marketplaceDir, claude.marketplaceDir);
  assert.equal((await fsp.lstat(path.join(claude.marketplaceDir, 'plugins', claudePluginDirName(treeA)))).isDirectory(), true);
});

/* ------------------------------------------------------------------------------------------------
 * F22-3 (native Windows): `defaultRunCli` must not hand node/execFile an extension-less
 * npm shim. npm's global install leaves `codex` (a POSIX `#!/bin/sh` shim, NOT a PE image) beside
 * the launchable `codex.cmd`; the installer ran the shim and died (Win32 error 193 / Node EINVAL),
 * so the Codex lane reported `codex_missing`. `defaultRunCli` now runs the resolved command through
 * the platform seam's `resolveCommand`, so a `.cmd` goes out through the `%ComSpec% /d /s /c …`
 * wrapper with `windowsVerbatimArguments: true`. The win32 branch is driven from Linux through the
 * injected `platform`/`execFile` seams; no real CLI runs, no process is spawned, and POSIX keeps
 * today's direct exec.
 * ---------------------------------------------------------------------------------------------- */
test('F22-3: defaultRunCli on win32 runs a resolved `.cmd` through the %ComSpec% wrapper', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-f223-win32-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'codex'), '#!/bin/sh\nexit 0\n');   // npm's POSIX shim
  fs.writeFileSync(path.join(dir, 'codex.cmd'), '@ECHO off\r\n');     // the launchable sibling
  const env = { PATH: dir, PATHEXT: '.COM;.EXE;.BAT;.CMD', ComSpec: 'C:\\Windows\\System32\\cmd.exe' };
  const shim = path.join(dir, 'codex');

  const calls = [];
  const fakeExecFile = (file, args, options, cb) => {
    calls.push({ file, args, options });
    cb(null, 'ok', '');
    return { stdin: { end() {} } };
  };
  const result = await ctmPlugin.defaultRunCli(shim, ['resume', 'x'], {
    platform: 'win32', execFile: fakeExecFile, env, cliCacheFile: path.join(dir, 'cache.json'),
  });

  assert.equal(result.missing, false);
  assert.equal(result.code, 0);
  assert.equal(calls.length, 1, 'exactly one launch');
  assert.equal(calls[0].file, env.ComSpec, 'the ComSpec wrapper is the program');
  assert.deepEqual(calls[0].args.slice(0, 3), ['/d', '/s', '/c']);
  assert.match(calls[0].args[3], /codex\.cmd /u, 'the wrapped line names the launchable `.cmd` sibling');
  assert.equal(calls[0].options.windowsVerbatimArguments, true, 'the verbatim flag matches the wrapper');
});

test('F22-3: defaultRunCli on win32 reports `missing` when the resolved path is not launchable', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-f223-nosib-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'codex'), '#!/bin/sh\nexit 0\n'); // no `.cmd`/`.exe` sibling
  const env = { PATH: dir, PATHEXT: '.COM;.EXE;.BAT;.CMD', ComSpec: 'C:\\Windows\\System32\\cmd.exe' };
  let called = 0;
  const fakeExecFile = (_f, _a, _o, cb) => { called += 1; cb(null, '', ''); return { stdin: { end() {} } }; };

  const result = await ctmPlugin.defaultRunCli(path.join(dir, 'codex'), [], {
    platform: 'win32', execFile: fakeExecFile, env, cliCacheFile: path.join(dir, 'cache.json'),
  });

  assert.equal(result.missing, true, 'an unlaunchable CLI reads as missing, not as a dead spawn');
  assert.equal(called, 0, 'nothing is handed to execFile');
});

test('F22-3: defaultRunCli on POSIX still execs the resolved command directly (unchanged)', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-f223-posix-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const shim = path.join(dir, 'codex');
  fs.writeFileSync(shim, '#!/bin/sh\nexit 0\n');
  fs.chmodSync(shim, 0o755);
  const calls = [];
  const fakeExecFile = (file, args, options, cb) => {
    calls.push({ file, args, options });
    cb(null, '', '');
    return { stdin: { end() {} } };
  };

  await ctmPlugin.defaultRunCli(shim, ['--version'], {
    platform: 'linux', execFile: fakeExecFile, env: { PATH: dir }, cliCacheFile: path.join(dir, 'cache.json'),
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].file, shim, 'POSIX hands the resolved path straight to execFile');
  assert.equal(calls[0].options.windowsVerbatimArguments, undefined, 'no win32 flag on POSIX');
});

/* ------------------------------------------------------------------------------------------------
 * Native Windows: the `codex plugin add ctm@ctm-local` argv, and what a failure now
 * prints. The lane appends the CLI's own first non-empty stderr line to the `[managed-skills]` failure
 * line, because the bare exit 1 alone could not tell a quoting fault from Codex refusing the add
 * (not logged in, an unreachable marketplace). The win32 branch is driven from Linux through the
 * injected `platform`/`execFile` seams; no real CLI runs and no process is spawned.
 * ---------------------------------------------------------------------------------------------- */
test('`plugin add ctm@ctm-local` on win32 reaches execFile as a %ComSpec% line naming the `.cmd`', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-f233-add-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'codex'), '#!/bin/sh\nexit 0\n');
  fs.writeFileSync(path.join(dir, 'codex.cmd'), '@ECHO off\r\n');
  const env = { PATH: dir, PATHEXT: '.COM;.EXE;.BAT;.CMD', ComSpec: 'C:\\Windows\\System32\\cmd.exe' };

  const calls = [];
  const fakeExecFile = (file, args, options, cb) => { calls.push({ file, args, options }); cb(null, '', ''); return { stdin: { end() {} } }; };
  await ctmPlugin.defaultRunCli(path.join(dir, 'codex'), ['plugin', 'add', `${ctmPlugin.CTM_PLUGIN_NAME}@${ctmPlugin.CTM_MARKETPLACE_NAME}`], {
    platform: 'win32', execFile: fakeExecFile, env, cliCacheFile: path.join(dir, 'cache.json'),
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].file, env.ComSpec, 'the ComSpec wrapper is the program');
  assert.deepEqual(calls[0].args.slice(0, 3), ['/d', '/s', '/c']);
  // The exact argv cmd.exe runs: the normalized `.cmd` path, then each token as the seam escapes it.
  // (`quoteCmdArg`/`quoteCmd` are the seam's own escapers, so this pins the wrapping rule, not a copy.)
  const { quoteCmd, quoteCmdArg } = require('@memda/shared/platform/shell.js');
  const shim = path.win32.normalize(path.join(dir, 'codex.cmd'));
  assert.equal(
    calls[0].args[3],
    `"${quoteCmd(shim)} ${quoteCmdArg('plugin')} ${quoteCmdArg('add')} ${quoteCmdArg('ctm@ctm-local')}"`,
    'the wrapped line is the exact plugin-add argv',
  );
  assert.equal(calls[0].options.windowsVerbatimArguments, true);
});

test('a failed `plugin add` logs the CLI\'s own first stderr line beside the exit code', async () => {
  const logs = [];
  const runner = scriptedCli('codex', [
    marketplaceList(),   // `plugin marketplace list`: nothing registered yet
    ok('added\n'),       // `plugin marketplace add <dir>`
    { code: 1, stdout: '', stderr: '\nNot logged in. Run `codex login`.\nsecond line\n' }, // `plugin add`
  ]);
  const outcome = await ctmPlugin.syncCodexCtmPlugin({
    tree,
    marketplaceDir,
    isPrimary: true,
    codexHome,
    runCodex: runner,
    statFn: async () => ({ isDirectory: () => false }),
    readdirFn: async () => [],
    log: (line) => logs.push(line),
    report: () => {},
  });

  assert.equal(outcome.reason, 'codex_failed');
  assert.deepEqual(runner.calls.at(-1), ['plugin', 'add', 'ctm@ctm-local'], 'the exact plugin-add argv');
  assert.deepEqual(logs.filter((line) => line.includes('ctm plugin skipped')), [
    '[managed-skills] codex ctm plugin skipped - (codex_failed: plugin add exit 1: Not logged in. Run `codex login`.)',
  ], 'the FIRST non-empty stderr line rides the failure line');
});

/* ------------------------------------------------------------------------------------------------
 * WSL: a CLI that crashes names its ERROR line, not the stack location above it. The
 * engine found here (a Windows npm shim resolved under a Linux node) prints the stack frame
 * (`file:///…/codex.js:108`) first and the real message after it, so taking the first non-empty
 * stderr line named the wrong thing in both the `[managed-skills]` boot line and the installer row.
 * No real CLI runs: the lane is driven by a scripted stub, the helper is exercised directly.
 * ---------------------------------------------------------------------------------------------- */
test('failureCauseLine picks the error line, else the first non-empty line, else empty', () => {
  assert.equal(
    ctmPlugin.failureCauseLine({ stderr: 'file:///x/codex.js:108\n  throw err\n\nError: boom\n' }),
    'Error: boom',
    'the Error: line wins over the leading stack location',
  );
  assert.equal(
    ctmPlugin.failureCauseLine({ stderr: 'TypeError: bad argument\n' }),
    'TypeError: bad argument',
    'a `…Error:` line matches too',
  );
  assert.equal(
    ctmPlugin.failureCauseLine({ stderr: 'stack frame first\nerror: not logged in\n' }),
    'error: not logged in',
    'a bare lowercase `error:` matches',
  );
  assert.equal(
    ctmPlugin.failureCauseLine({ stderr: '\n\n  something odd happened  \n' }),
    'something odd happened',
    'with no error-looking line, the first non-empty line rides (trimmed)',
  );
  assert.equal(ctmPlugin.failureCauseLine({ stderr: '' }), '', 'an empty stderr yields an empty cause');
  assert.equal(ctmPlugin.failureCauseLine(null), '', 'a missing failure yields an empty cause');
  assert.equal(ctmPlugin.failureCauseLine({ stderr: 'e'.repeat(500) }).length, 200, 'the cause is capped at 200 chars');
  assert.equal(
    ctmPlugin.failureCauseLine({ stderr: 'file:///x/error.js:108\n' }),
    'file:///x/error.js:108',
    'a path segment spelling `error` is not an error MESSAGE, so the first non-empty line still rides',
  );
  assert.equal(
    ctmPlugin.failureCauseLine({ stderr: 'at Object.<anonymous> (/x/mod.js:9:3)\n' }),
    'at Object.<anonymous> (/x/mod.js:9:3)',
    'a bare stack frame with no message falls back to itself',
  );
});

test('a crashed CLI logs its Error: line, not the stack location, in the [managed-skills] line', async () => {
  const logs = [];
  const runner = scriptedCli('codex', [
    {
      code: 1,
      stdout: '',
      stderr: 'file:///x/codex.js:108\n  throw err\n\nError: Missing optional dependency @openai/codex-linux-x64. Reinstall Codex: npm install -g @openai/codex@latest\n',
    },
  ]);
  const outcome = await ctmPlugin.syncCodexCtmPlugin({
    tree,
    marketplaceDir,
    isPrimary: true,
    codexHome,
    runCodex: runner,
    statFn: async () => ({ isDirectory: () => false }),
    readdirFn: async () => [],
    log: (line) => logs.push(line),
    report: () => {},
  });

  assert.equal(outcome.reason, 'codex_failed');
  assert.deepEqual(logs.filter((line) => line.includes('ctm plugin skipped')), [
    '[managed-skills] codex ctm plugin skipped - (codex_failed: plugin marketplace exit 1: Error: Missing optional dependency @openai/codex-linux-x64. Reinstall Codex: npm install -g @openai/codex@latest)',
  ], 'the Error: line rides the failure line, not the stack location above it');
});
