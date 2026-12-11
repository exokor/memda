'use strict';
const S = require('../state');
const pharness = require('../parts/01-harness');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');



// Unit tests for lib/managed-skills-boot.js -- the one-shot boot refresh of managed coding-CLI skill
// copies. The end-to-end test runs the REAL syncManagedSkills against a temp
// home with an explicit homeDir, env:{} and realHome, so it can never touch the real ~/.claude or
// ~/.codex.
//
// The second half of the file is the ctm-plugin tree suite (lib/ctm-plugin.js, the content-addressed
// tree + its GC) and the launch-time flag it feeds. It lives here because the plugin tree is
// materialised by the same managed-skills boot step, and the unit test-file-count ceiling is fixed.
//
//   Two calls over the same templates return one sha12, and the second writes nothing
//          (the tree dir and every file under it keep their exact mtime)
//   One changed template byte yields a different sha12 and a NEW tree dir; the old tree is
//          byte-for-byte untouched
//   Invariant against the REAL ../agent/skills/_templates: the tree's skill set equals
//          Object.keys(MANAGED_SKILLS), every `<agent>/skills/<d>/SKILL.md` frontmatter `name:` is
//          `<d>`, and both plugin.json files parse with name 'ctm' and the same version
//   GC keeps the current tree + the newest 19 others and removes the rest; a stale .tmp-* dir
//          is swept, a fresh one is not
//
// The tree fixtures are hand-built under a mkdtemp'd dir; this is the one test that reads the
// shipped templates, read-only.

{ const __split_t = require('node:test'); S.test = __split_t.test; S.before = __split_t.before; S.beforeEach = __split_t.beforeEach; S.after = __split_t.after; }





{ const __split_t = require('../../helpers/lib-test-home'); S.withTestHome = __split_t.withTestHome; }
{ const __split_t = require('../../helpers/delegate-template-history'); S.gitTemplateText = __split_t.gitTemplateText; }
S.installer = require('../../../lib/coding-cli-skill-installer');
S.managedSkillsBoot = require('../../../lib/managed-skills-boot');
S.ctmPlugin = require('../../../lib/ctm-plugin');
{ const __split_t = require('../../../lib/agent-bundle/spawn'); S.applyAgentBundleToSpawn = __split_t.applyAgentBundleToSpawn; }
{ const __split_t = S.managedSkillsBoot; S.scheduleManagedSkillsRefreshAtBoot = __split_t.scheduleManagedSkillsRefreshAtBoot; S._resetManagedSkillsBootLatchForTests = __split_t._resetManagedSkillsBootLatchForTests; }

S.TEMPLATE_DIR = path.resolve(S.__dirname, '..', '..', 'agent', 'skills', '_templates', 'delegate-worker');
S.bundled = (agent) => fs.readFileSync(path.join(S.TEMPLATE_DIR, 'templates', agent, 'SKILL.md'));
S.BUNDLED_VERSION = fs.readFileSync(path.join(S.TEMPLATE_DIR, 'VERSION'), 'utf8').trim();

S.beforeEach(() => S._resetManagedSkillsBootLatchForTests());

S.plan = (extra) => ({
  agent: 'codex', name: 'delegate', action: 'update', installedVersion: '3.0.0', bundledVersion: '3.8.0', writeAllowed: true, ...extra,
});

S.test('three concurrent calls run one sync and share one promise; sync gets mode boot + isPrimary', async (t) => {
  t.after(pharness.setPluginFlag('0')); // the lane is off: sync args are the pre-plugin shape
  const h = pharness.harness({ results: [], wrote: false });
  const [a, b, c] = [
    S.scheduleManagedSkillsRefreshAtBoot(h.opts),
    S.scheduleManagedSkillsRefreshAtBoot(h.opts),
    S.scheduleManagedSkillsRefreshAtBoot(h.opts),
  ];
  assert.equal(a, b);
  assert.equal(b, c);
  await a;
  await S.scheduleManagedSkillsRefreshAtBoot(h.opts);
  assert.equal(h.calls.sync.length, 1);
  // `isMcpConfigured` is no longer a plugin-lane gate; it now rides the dsh legacy copy sync
  // and nothing else. Undefined == absent for the installer's own default.
  assert.deepEqual(h.calls.sync[0], { mode: 'boot', isPrimary: true, isMcpConfigured: undefined });
});

S.test('with the plugin lane on the boot refresh only maintains dsh copies', async (t) => {
  t.after(pharness.setPluginFlag('1'));
  const h = pharness.harness({ results: [], wrote: false });
  await S.scheduleManagedSkillsRefreshAtBoot(h.opts);
  assert.deepEqual(h.calls.sync, [{ mode: 'boot', isPrimary: true, agents: ['dsh'], isMcpConfigured: undefined }]);
});

S.test('does not gate on isPrimary: a non-primary instance still calls sync (the installer decides per root)', async (t) => {
  t.after(pharness.setPluginFlag('0'));
  const h = pharness.harness({ results: [], wrote: false });
  await S.scheduleManagedSkillsRefreshAtBoot({ ...h.opts, isPrimary: false });
  assert.deepEqual(h.calls.sync, [{ mode: 'boot', isPrimary: false, isMcpConfigured: undefined }]);
});

S.test('the caller\'s isMcpConfigured reaches ONLY the dsh legacy copy sync, never a plugin lane', async () => {
  const gate = () => true;
  const h = pharness.harness({ results: [], wrote: false });
  const stub = pharness.pluginStub();
  await S.scheduleManagedSkillsRefreshAtBoot({ ...h.opts, ctmPlugin: stub, isMcpConfigured: gate });

  assert.equal(h.calls.sync[0].isMcpConfigured, gate, 'the legacy copy lane keeps the gate');
  assert.equal(stub.calls.syncCodex[0].isMcpConfigured, undefined, 'the Codex plugin lane has no MCP gate');
  assert.equal(stub.calls.syncClaudeUser[0].isMcpConfigured, undefined, 'nor the Claude user-scope lane');
});

S.test('log line: written update', async () => {
  const h = pharness.harness({ results: [{ plan: S.plan(), result: { written: true, action: 'update', skipped: null }, error: null }], wrote: true });
  await S.scheduleManagedSkillsRefreshAtBoot(h.opts);
  assert.deepEqual(h.calls.log, ['[managed-skills] updated agent=codex skill=delegate 3.0.0→3.8.0 (boot)']);
  assert.equal(h.calls.report.length, 0);
});

S.test('log line: kept edited copy', async () => {
  const h = pharness.harness({
    results: [{ plan: S.plan({ agent: 'claude', action: 'edited', installedVersion: '3.8.0' }), result: { written: false, action: 'edited', skipped: 'not_allowed_in_mode' }, error: null }],
    wrote: false,
  });
  await S.scheduleManagedSkillsRefreshAtBoot(h.opts);
  assert.deepEqual(h.calls.log, ['[managed-skills] kept edited copy agent=claude skill=delegate installed=3.8.0 bundled=3.8.0']);
});

S.test('log line: kept newer copy', async () => {
  const h = pharness.harness({
    results: [{ plan: S.plan({ action: 'newer', installedVersion: '9.0.0' }), result: { written: false, action: 'newer', skipped: 'not_allowed_in_mode' }, error: null }],
    wrote: false,
  });
  await S.scheduleManagedSkillsRefreshAtBoot(h.opts);
  assert.deepEqual(h.calls.log, ['[managed-skills] kept newer copy agent=codex skill=delegate installed=9.0.0 bundled=3.8.0']);
});

S.test('log line: update blocked because the root is the real home', async () => {
  const h = pharness.harness({
    results: [{ plan: S.plan({ writeAllowed: false }), result: { written: false, action: 'update', skipped: 'write_blocked_real_home' }, error: null }],
    wrote: false,
  });
  await S.scheduleManagedSkillsRefreshAtBoot(h.opts);
  assert.deepEqual(h.calls.log, ['[managed-skills] skipped agent=codex skill=delegate: real home is not writable from this instance']);
});

S.test('no log line for a plain noop, a conflict, an absent copy, or a removed copy', async () => {
  const entry = (action, skipped = null) => ({ plan: S.plan({ action }), result: { written: false, action, skipped }, error: null });
  const h = pharness.harness({
    results: [entry('noop'), entry('conflict', 'not_allowed_in_mode'), entry('create', 'not_allowed_in_mode'), entry('removed', 'not_allowed_in_mode')],
    wrote: false,
  });
  await S.scheduleManagedSkillsRefreshAtBoot(h.opts);
  assert.deepEqual(h.calls.log, []);
  assert.equal(h.calls.report.length, 0);
});

S.test('write_blocked_real_home on a non-update action logs nothing', async () => {
  const h = pharness.harness({
    results: [{ plan: S.plan({ action: 'create', writeAllowed: false }), result: { written: false, action: 'create', skipped: 'write_blocked_real_home' }, error: null }],
    wrote: false,
  });
  await S.scheduleManagedSkillsRefreshAtBoot(h.opts);
  assert.deepEqual(h.calls.log, []);
});

S.test('broadcast is called once, and only when something was written', async () => {
  const wrote = pharness.harness({
    results: [
      { plan: S.plan(), result: { written: true, action: 'update', skipped: null }, error: null },
      { plan: S.plan({ agent: 'claude' }), result: { written: true, action: 'update', skipped: null }, error: null },
    ],
    wrote: true,
  });
  await S.scheduleManagedSkillsRefreshAtBoot(wrote.opts);
  assert.equal(wrote.calls.broadcast, 1);

  S._resetManagedSkillsBootLatchForTests();
  const idle = pharness.harness({ results: [{ plan: S.plan({ action: 'noop' }), result: { written: false, action: 'noop', skipped: null }, error: null }], wrote: false });
  await S.scheduleManagedSkillsRefreshAtBoot(idle.opts);
  assert.equal(idle.calls.broadcast, 0);
});

S.test('a broadcast that is absent is fine; a broadcast that throws is reported, not thrown', async () => {
  const none = pharness.harness({ results: [], wrote: true });
  const out = await S.scheduleManagedSkillsRefreshAtBoot({ ...none.opts, broadcast: null });
  assert.equal(out.wrote, true);

  S._resetManagedSkillsBootLatchForTests();
  const boom = new Error('ws down');
  const h = pharness.harness({ results: [], wrote: true });
  const out2 = await S.scheduleManagedSkillsRefreshAtBoot({ ...h.opts, broadcast: () => { throw boom; } });
  assert.equal(out2.wrote, true);
  assert.deepEqual(h.calls.report.map((r) => [r.scope, r.err]), [['managed-skills:boot', boom]]);
});

S.test('a throwing sync is reported under managed-skills:boot and the promise resolves empty', async () => {
  const boom = new Error('sync exploded');
  const h = pharness.harness(() => { throw boom; });
  const out = await S.scheduleManagedSkillsRefreshAtBoot(h.opts);
  assert.deepEqual(out, { results: [], wrote: false });
  assert.deepEqual(h.calls.report.map((r) => [r.scope, r.err]), [['managed-skills:boot', boom]]);
  assert.equal(h.calls.broadcast, 0);
});

S.test('a per-entry error is reported with agent and skill; other entries still log', async () => {
  const h = pharness.harness({
    results: [
      { plan: S.plan({ agent: 'claude' }), result: null, error: 'claude/delegate: EACCES' },
      { plan: S.plan(), result: { written: true, action: 'update', skipped: null }, error: null },
    ],
    wrote: true,
  });
  await S.scheduleManagedSkillsRefreshAtBoot(h.opts);
  assert.equal(h.calls.report.length, 1);
  assert.equal(h.calls.report[0].scope, 'managed-skills:boot');
  assert.ok(h.calls.report[0].err instanceof Error);
  assert.match(h.calls.report[0].err.message, /^agent=claude skill=delegate: .*EACCES/);
  assert.deepEqual(h.calls.log, ['[managed-skills] updated agent=codex skill=delegate 3.0.0→3.8.0 (boot)']);
  assert.equal(h.calls.broadcast, 1);
});

S.test('end to end: real sync on a temp home updates the pristine 3.0.0 copy and keeps the edited one', async (t) => {
  t.after(pharness.setPluginFlag('0')); // this contract is about the LEGACY copy installer, so the plugin lane is off
  const old = S.gitTemplateText('0123abc', 'codex');
  if (!old) { t.skip('git history for 0123abc is unavailable (shallow clone or packaged tree)'); return; }

  const { home, dataDir } = S.withTestHome(t);
  const rootOf = (agent) => path.join(home, agent === 'claude' ? '.claude' : '.codex', 'skills', 'delegate');
  const schema1 = (version) => ({ name: 'delegate', version, installedAt: '2026-09-27T00:00:00.000Z', source: 'ctm-coding-cli-skill-installer' });
  const seed = async (agent, text, marker) => {
    await fsp.mkdir(rootOf(agent), { recursive: true });
    await fsp.writeFile(path.join(rootOf(agent), 'SKILL.md'), text);
    await fsp.writeFile(path.join(rootOf(agent), '.ctm-managed'), JSON.stringify(marker, null, 2) + '\n');
  };

  await seed('codex', old, schema1('3.0.0'));
  const editedClaude = Buffer.concat([S.bundled('claude'), Buffer.from('\nlocal note: keep me\n')]);
  await seed('claude', editedClaude, schema1(S.BUNDLED_VERSION));

  const h = pharness.harness(null);
  const realSync = (args) => S.installer.syncManagedSkills({ ...args, homeDir: home, env: {}, realHome: dataDir });
  await S.scheduleManagedSkillsRefreshAtBoot({ ...h.opts, sync: realSync });

  assert.deepEqual(h.calls.report, []);
  assert.ok((await fsp.readFile(path.join(rootOf('codex'), 'SKILL.md'))).equals(S.bundled('codex')), 'pristine copy now equals the bundled template');
  assert.ok((await fsp.readFile(path.join(rootOf('claude'), 'SKILL.md'))).equals(editedClaude), 'edited copy is byte-identical');
  assert.deepEqual(h.calls.log, [
    `[managed-skills] kept edited copy agent=claude skill=delegate installed=${S.BUNDLED_VERSION} bundled=${S.BUNDLED_VERSION}`,
    `[managed-skills] updated agent=codex skill=delegate 3.0.0→${S.BUNDLED_VERSION} (boot)`,
  ]);
  assert.equal(h.calls.broadcast, 1);
});

// ---- server.js wiring ------------------------------------------
// server.js must require lib/managed-skills-boot and call it from _resumeShadowAfterBoot() with
// isPrimary: isPrimaryInstance(...), after the Claude hook prune.

S.server = require('../../helpers/source-slice').readLogicalSource('packages/ctm/server.js');

S.test('server.js wiring: server.js requires lib/managed-skills-boot, which exports the scheduler it calls', () => {
  assert.equal(typeof S.managedSkillsBoot.scheduleManagedSkillsRefreshAtBoot, 'function');
  assert.match(S.server, /require\(['"]\.\/lib\/managed-skills-boot['"]\)/);
});

S.test('server.js wiring: the call passes isPrimary: isPrimaryInstance(...)', () => {
  // The call is a single line; take it from its name to the end of that line.
  const call = S.server.match(/void scheduleManagedSkillsRefreshAtBoot\(.*$/m);
  assert.ok(call, 'call site not found');
  assert.match(call[0], /isPrimary:\s*isPrimaryInstance\(/);
});

S.test('server.js wiring: the call lives inside _resumeShadowAfterBoot() and follows scheduleClaudeHookPruneAtBoot(', () => {
  const body = pharness.resumeShadowBody();
  const prune = body.indexOf('scheduleClaudeHookPruneAtBoot(');
  const skills = body.indexOf('scheduleManagedSkillsRefreshAtBoot(');
  assert.ok(prune >= 0, 'prune call must be inside _resumeShadowAfterBoot()');
  assert.ok(skills >= 0, 'managed-skills call must be inside _resumeShadowAfterBoot()');
  assert.ok(skills > prune, 'managed-skills refresh must come after the hook prune');
  assert.ok(S.server.lastIndexOf('scheduleManagedSkillsRefreshAtBoot(') > S.server.indexOf('scheduleClaudeHookPruneAtBoot('));
});

S.test('a throwing ensure() is REPORTED and boot still resolves with the sync results', async () => {
  const boom = new Error('EACCES: cannot write the tree');
  const stub = pharness.pluginStub({ ensure: async () => { throw boom; } });
  const h = pharness.harness({ results: [{ plan: S.plan(), result: { written: true, action: 'update', skipped: null }, error: null }], wrote: true });
  const out = await S.scheduleManagedSkillsRefreshAtBoot({ ...h.opts, ctmPlugin: stub });

  assert.deepEqual(out.results.length, 1, 'the sync outcome is still returned');
  assert.equal(out.wrote, true);
  assert.deepEqual(h.calls.report.map((r) => [r.scope, r.err]), [['managed-skills:boot', boom]]);
  assert.equal(stub.calls.gc.length, 0, 'no GC after a failed build');
  assert.deepEqual(h.calls.log, ['[managed-skills] updated agent=codex skill=delegate 3.0.0→3.8.0 (boot)']);
  assert.equal(h.calls.broadcast, 1);
});

S.test('enabled:false never calls ensure or gc, and adds no log line', async () => {
  const stub = pharness.pluginStub({ enabled: () => false });
  const h = pharness.harness({ results: [{ plan: S.plan(), result: { written: true, action: 'update', skipped: null }, error: null }], wrote: true });
  await S.scheduleManagedSkillsRefreshAtBoot({ ...h.opts, ctmPlugin: stub });

  assert.deepEqual(stub.calls.ensure, [], 'the lane is off -- nothing is built');
  assert.deepEqual(stub.calls.gc, []);
  assert.deepEqual(h.calls.log, ['[managed-skills] updated agent=codex skill=delegate 3.0.0→3.8.0 (boot)']);
  assert.deepEqual(h.calls.report, []);
});

S.test('the step builds the tree for the injected data dir/version, logs one line, then GCs it', async () => {
  const stub = pharness.pluginStub();
  const h = pharness.harness({ results: [], wrote: false });
  const out = await S.scheduleManagedSkillsRefreshAtBoot({ ...h.opts, ctmPlugin: stub });

  assert.deepEqual(stub.calls.ensure, [{ dataDir: '/tmp/ctm-plugin-test-data-dir', packageVersion: '7.7.7' }]);
  assert.deepEqual(h.calls.log, ['[managed-skills] ctm plugin tree abc123abc123 (delegate,fleet-sync,sa)']);
  assert.equal(stub.calls.gc.length, 1);
  assert.equal(stub.calls.gc[0].currentSha12, 'abc123abc123');
  assert.equal(stub.calls.gc[0].dataDir, '/tmp/ctm-plugin-test-data-dir');
  assert.equal(typeof stub.calls.gc[0].report, 'function', 'GC failures are reported through the same sink');
  assert.deepEqual(h.calls.report, []);
  assert.equal(out.wrote, false);
});

S.test('a GC that reports a failed removal does not fail boot', async () => {
  const removalFailure = new Error('EBUSY: tree is locked');
  const stub = pharness.pluginStub({ gc: async ({ report }) => { report(removalFailure); return { removed: [] }; } });
  const h = pharness.harness({ results: [], wrote: false });
  const out = await S.scheduleManagedSkillsRefreshAtBoot({ ...h.opts, ctmPlugin: stub });
  assert.deepEqual(h.calls.report.map((r) => [r.scope, r.err]), [['managed-skills:boot', removalFailure]]);
  assert.deepEqual(out, { results: [], wrote: false });
});

// ---- The Codex marketplace + plugin steps on the same boot latch ----------

S.test('after the tree step, the marketplace is written for that tree and the Codex sync runs', async () => {
  const stub = pharness.pluginStub();
  const h = pharness.harness({ results: [], wrote: false });
  await S.scheduleManagedSkillsRefreshAtBoot({
    ...h.opts,
    ctmPlugin: stub,
    isMcpConfigured: () => true,
  });

  assert.equal(stub.calls.writeMarketplace.length, 1);
  assert.equal(stub.calls.writeMarketplace[0].dataDir, '/tmp/ctm-plugin-test-data-dir');
  assert.equal(stub.calls.writeMarketplace[0].tree.sha12, 'abc123abc123');
  assert.equal(stub.calls.syncCodex.length, 1);
  const syncArgs = stub.calls.syncCodex[0];
  assert.equal(syncArgs.tree.sha12, 'abc123abc123');
  assert.equal(syncArgs.marketplaceDir, '/tmp/ctm-plugin-test-data-dir/ctm-plugin/marketplace');
  assert.equal(syncArgs.isPrimary, true, 'the boot gate is forwarded, not re-derived');
  // The plugin lanes install for every CTM user, so no MCP gate reaches them any more.
  assert.equal('isMcpConfigured' in syncArgs, false, 'the Codex lane has no MCP gate');
  assert.equal(typeof syncArgs.log, 'function');
  assert.equal(typeof syncArgs.report, 'function');
  assert.deepEqual(h.calls.report, []);
});

S.test('enabled:false runs neither the marketplace write nor the Codex sync', async () => {
  const stub = pharness.pluginStub({ enabled: () => false });
  const h = pharness.harness({ results: [], wrote: false });
  await S.scheduleManagedSkillsRefreshAtBoot({ ...h.opts, ctmPlugin: stub, isMcpConfigured: () => true });
  assert.deepEqual(stub.calls.writeMarketplace, []);
  assert.deepEqual(stub.calls.syncCodex, []);
});

S.test('a throwing marketplace write is REPORTED and boot still resolves', async () => {
  const boom = new Error('EACCES: marketplace dir');
  const stub = pharness.pluginStub({ writeMarketplace: async () => { throw boom; } });
  const h = pharness.harness({ results: [], wrote: false });
  const out = await S.scheduleManagedSkillsRefreshAtBoot({ ...h.opts, ctmPlugin: stub, isMcpConfigured: () => true });
  assert.deepEqual(h.calls.report.map((r) => [r.scope, r.err]), [['managed-skills:boot', boom]]);
  assert.deepEqual(out, { results: [], wrote: false });
  assert.deepEqual(stub.calls.syncCodex, [], 'no install against a marketplace that was never written');
});

S.test('getCtmPluginStatus mirrors the flag, the tree and the last Codex/Claude outcome', async () => {
  const ctmPlugin = require('../../../lib/ctm-plugin');
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'ctm-plugin-status-'));
  const codexHome = path.join(dir, 'codex-home');
  const claudeConfigDir = path.join(dir, 'claude-config');
  await fsp.mkdir(codexHome, { recursive: true });
  await fsp.mkdir(claudeConfigDir, { recursive: true });
  try {
    ctmPlugin._resetForTests();
    // Adds `retired` (the legacy-copy retirement rows per agent; empty until the boot step runs);
    // Adds `claudeUser` (null until that lane is attempted).
    assert.deepEqual(ctmPlugin.getCtmPluginStatus(), {
      enabled: true, tree: null, codex: null, claudeUser: null, retired: { claude: [], codex: [] },
    });

    const tree = await ctmPlugin.ensureCtmPluginTree({
      dataDir: dir, packageVersion: '7.7.7', templatesRoot: path.dirname(S.TEMPLATE_DIR),
    });
    // The lanes no longer stop at an MCP gate, so both reach their CLI (scripted here) and
    // install -- which is what the status must mirror.
    const outcome = await ctmPlugin.syncCodexCtmPlugin({
      tree, marketplaceDir: path.join(dir, 'ctm-plugin', 'marketplace'), isPrimary: true,
      codexHome, runCodex: S.scriptedCodex([pharness.marketplaceList(), S.ok('added\n'), S.ok('installed\n')]),
      log: () => {}, report: () => {},
    });
    assert.equal(outcome.action, 'installed');
    const claudeOutcome = await ctmPlugin.syncClaudeUserCtmPlugin({
      tree, marketplaceDir: path.join(dir, 'ctm-plugin', 'claude-marketplace'), isPrimary: true,
      configDir: claudeConfigDir,
      runCli: S.scriptedClaude([pharness.claudeMarketplaceList(), S.ok('added\n'), pharness.claudePluginList(), S.ok('installed\n')]),
      log: () => {}, report: () => {},
    });
    assert.equal(claudeOutcome.action, 'installed');

    const status = ctmPlugin.getCtmPluginStatus();
    assert.equal(status.enabled, true);
    assert.equal(status.tree.sha12, tree.sha12, 'the status serves the tree boot built');
    assert.deepEqual(status.codex, outcome, 'and the last Codex outcome (reads this)');
    assert.deepEqual(status.claudeUser, claudeOutcome, 'and the last Claude user-scope outcome');
  } finally {
    ctmPlugin._resetForTests();
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

S.test('after a tree, claude is swept and codex only when its lane is active; the rows reach the status', async () => {
  const spy = pharness.retireSpy();
  const stub = pharness.pluginStub({
    ...spy,
    syncCodex: async () => ({ action: 'noop', reason: null, installedVersion: '7.7.7+abc123abc123' }),
    syncClaudeUser: async () => ({ action: 'noop', reason: null, installedVersion: '7.7.7+abc123abc123' }),
  });
  const h = pharness.harness({ results: [], wrote: false });
  const out = await S.scheduleManagedSkillsRefreshAtBoot({ ...h.opts, ctmPlugin: stub });

  assert.deepEqual(h.calls.report, []);
  assert.deepEqual(spy.calls.retire.map((args) => args.agent), ['claude', 'codex']);
  const [claude, codex] = spy.calls.retire;
  assert.deepEqual(claude.roots, [S.installer.skillsRootFor('claude')]);
  assert.deepEqual(codex.roots, [S.installer.skillsRootFor('codex'), path.join(os.homedir(), '.agents', 'skills')]);
  for (const args of spy.calls.retire) {
    assert.equal(args.isPrimary, true, 'the boot gate is forwarded, not re-derived');
    assert.equal(typeof args.log, 'function', 'the sweep logs through the boot sink');
  }
  assert.deepEqual(spy.calls.setRetired, [{
    claude: [{ name: 'delegate', retired: true, to: '/tmp/ctm-retired/delegate-1', skipped: null, error: null }],
    codex: [],
  }]);
  assert.deepEqual(out, { results: [], wrote: false });
});

S.test('a `skipped` Codex outcome leaves the Codex copies alone (its plugin lane is not live)', async () => {
  const spy = pharness.retireSpy();
  const stub = pharness.pluginStub({ ...spy, syncCodex: async () => ({ action: 'skipped', reason: 'codex_missing', installedVersion: null }) });
  const h = pharness.harness({ results: [], wrote: false });
  await S.scheduleManagedSkillsRefreshAtBoot({ ...h.opts, ctmPlugin: stub });
  assert.deepEqual(spy.calls.retire.map((args) => args.agent), ['claude'], 'codex is not swept');
});

S.test('a failed tree step and a disabled lane both sweep nothing', async () => {
  const boom = new Error('EACCES: cannot write the tree');
  const failed = pharness.retireSpy();
  const h = pharness.harness({ results: [], wrote: false });
  const out = await S.scheduleManagedSkillsRefreshAtBoot({ ...h.opts, ctmPlugin: pharness.pluginStub({ ...failed, ensure: async () => { throw boom; } }) });
  assert.deepEqual(out, { results: [], wrote: false });
  assert.deepEqual(h.calls.report.map((r) => [r.scope, r.err]), [['managed-skills:boot', boom]]);
  assert.deepEqual(failed.calls.retire, [], 'no tree, no sweep');
  assert.deepEqual(failed.calls.setRetired, []);

  S._resetManagedSkillsBootLatchForTests();
  const off = pharness.retireSpy();
  await S.scheduleManagedSkillsRefreshAtBoot({ ...pharness.harness({ results: [], wrote: false }).opts, ctmPlugin: pharness.pluginStub({ ...off, enabled: () => false }) });
  assert.deepEqual(off.calls.retire, [], 'the lane is off');
});

S.test('a throwing sweep is REPORTED and boot still resolves', async () => {
  const boom = new Error('EBUSY: cannot rename the copy');
  const h = pharness.harness({ results: [], wrote: false });
  const out = await S.scheduleManagedSkillsRefreshAtBoot({
    ...h.opts,
    ctmPlugin: pharness.pluginStub({ retire: async () => { throw boom; }, setRetired: () => {} }),
  });
  assert.deepEqual(out, { results: [], wrote: false });
  // One report per swept agent (the stub's Codex lane is active too); the second sweep still runs.
  assert.deepEqual(h.calls.report.map((r) => [r.scope, r.err]), [
    ['managed-skills:boot', boom], ['managed-skills:boot', boom],
  ]);
});

S.test('a per-row error is reported with agent and skill, and the rows still reach the status sink', async () => {
  const row = { name: 'delegate', retired: false, to: null, skipped: null, error: 'EACCES: rename' };
  const spy = pharness.retireSpy({ claude: [row], codex: [] });
  const h = pharness.harness({ results: [], wrote: false });
  await S.scheduleManagedSkillsRefreshAtBoot({
    ...h.opts,
    ctmPlugin: pharness.pluginStub({
      ...spy,
      syncCodex: async () => ({ action: 'skipped', reason: null }),
      syncClaudeUser: async () => ({ action: 'installed', reason: null, installedVersion: '7.7.7+abc123abc123' }),
    }),
  });
  assert.equal(h.calls.report.length, 1);
  assert.equal(h.calls.report[0].scope, 'managed-skills:boot');
  assert.equal(h.calls.report[0].err.message, 'legacy retire claude/delegate: EACCES: rename');
  assert.deepEqual(spy.calls.setRetired, [{ claude: [row], codex: [] }]);
});

// ---- The Claude USER-scope lane -----
// A tree alone no longer retires the Claude legacy copies: the plain-terminal `claude` reads that
// plugin's user-scope install, so the sweep waits for syncClaudeUserCtmPlugin to say the lane is live.

S.test('after the tree step the Claude marketplace is written for that tree and the user-scope sync runs', async () => {
  const stub = pharness.pluginStub();
  const h = pharness.harness({ results: [], wrote: false });
  await S.scheduleManagedSkillsRefreshAtBoot({ ...h.opts, ctmPlugin: stub, isMcpConfigured: () => true });

  assert.equal(stub.calls.writeClaudeMarketplace.length, 1);
  assert.equal(stub.calls.writeClaudeMarketplace[0].dataDir, '/tmp/ctm-plugin-test-data-dir');
  assert.equal(stub.calls.writeClaudeMarketplace[0].tree.sha12, 'abc123abc123');
  assert.equal(stub.calls.syncClaudeUser.length, 1);
  const syncArgs = stub.calls.syncClaudeUser[0];
  assert.equal(syncArgs.tree.sha12, 'abc123abc123');
  assert.equal(syncArgs.marketplaceDir, '/tmp/ctm-plugin-test-data-dir/ctm-plugin/claude-marketplace');
  assert.equal(syncArgs.isPrimary, true, 'the boot gate is forwarded, not re-derived');
  // Like the Codex lane, the Claude user-scope lane has no MCP gate.
  assert.equal('isMcpConfigured' in syncArgs, false, 'the Claude user-scope lane has no MCP gate');
  assert.equal(typeof syncArgs.log, 'function');
  assert.equal(typeof syncArgs.report, 'function');
  assert.deepEqual(h.calls.report, []);
});

S.test('the Claude copies are swept only for a LIVE Claude lane (noop/installed/updated)', async () => {
  for (const action of ['noop', 'installed', 'updated']) {
    S._resetManagedSkillsBootLatchForTests();
    const spy = pharness.retireSpy({ claude: [], codex: [] });
    const h = pharness.harness({ results: [], wrote: false });
    await S.scheduleManagedSkillsRefreshAtBoot({
      ...h.opts,
      ctmPlugin: pharness.pluginStub({
        ...spy,
        syncCodex: async () => ({ action: 'skipped', reason: 'codex_missing' }),
        syncClaudeUser: async () => ({ action, reason: null, installedVersion: '7.7.7+abc123abc123' }),
      }),
    });
    assert.deepEqual(spy.calls.retire.map((args) => args.agent), ['claude'], `a live claude lane (${action}) sweeps claude`);
    assert.deepEqual(spy.calls.retire[0].roots, [S.installer.skillsRootFor('claude')]);
    assert.equal(spy.calls.retire[0].isPrimary, true, 'the boot gate is forwarded, not re-derived');
  }
});

S.test('a `skipped` Claude lane -- or no Claude lane at all -- leaves the Claude copies alone', async () => {
  // The lane answered, but not with a live install: its copies must stay, or a plain-terminal claude
  // loses /delegate when the sweep has already retired them.
  for (const reason of ['claude_missing', 'not_primary', 'mcp_not_configured', 'flag_off', 'claude_failed']) {
    S._resetManagedSkillsBootLatchForTests();
    const spy = pharness.retireSpy({ claude: [], codex: [] });
    const h = pharness.harness({ results: [], wrote: false });
    await S.scheduleManagedSkillsRefreshAtBoot({
      ...h.opts,
      ctmPlugin: pharness.pluginStub({
        ...spy,
        syncCodex: async () => ({ action: 'skipped', reason: null }),
        syncClaudeUser: async () => ({ action: 'skipped', reason, installedVersion: null }),
      }),
    });
    assert.deepEqual(spy.calls.retire, [], `a skipped claude lane (${reason}) sweeps nothing`);
  }

  // A stub harness with no collaborators at all keeps its previous behaviour: no Claude sweep,
  // the Codex lane unchanged.
  S._resetManagedSkillsBootLatchForTests();
  const spy = pharness.retireSpy({ claude: [], codex: [] });
  const h = pharness.harness({ results: [], wrote: false });
  await S.scheduleManagedSkillsRefreshAtBoot({
    ...h.opts,
    ctmPlugin: pharness.pluginStub({ ...spy, writeClaudeMarketplace: undefined, syncClaudeUser: undefined }),
  });
  assert.deepEqual(spy.calls.retire.map((args) => args.agent), ['codex'], 'no Claude collaborators -> no Claude sweep');
  assert.deepEqual(spy.calls.setRetired, [{ claude: [], codex: [] }]);
});

S.test('Codex gating is unchanged by the Claude lane (its own outcome still decides)', async () => {
  S._resetManagedSkillsBootLatchForTests();
  const spy = pharness.retireSpy({ claude: [], codex: [] });
  const h = pharness.harness({ results: [], wrote: false });
  await S.scheduleManagedSkillsRefreshAtBoot({
    ...h.opts,
    ctmPlugin: pharness.pluginStub({
      ...spy,
      syncCodex: async () => ({ action: 'skipped', reason: 'codex_missing', installedVersion: null }),
      syncClaudeUser: async () => ({ action: 'installed', reason: null, installedVersion: '7.7.7+abc123abc123' }),
    }),
  });
  assert.deepEqual(spy.calls.retire.map((args) => args.agent), ['claude'], 'a skipped Codex lane still sweeps no Codex copies');
});

S.test('a throwing Claude marketplace write is REPORTED and boot still resolves', async () => {
  const boom = new Error('EACCES: claude marketplace dir');
  const stub = pharness.pluginStub({ writeClaudeMarketplace: async () => { throw boom; } });
  const h = pharness.harness({ results: [], wrote: false });
  const out = await S.scheduleManagedSkillsRefreshAtBoot({ ...h.opts, ctmPlugin: stub, isMcpConfigured: () => true });
  assert.deepEqual(h.calls.report.map((r) => [r.scope, r.err]), [['managed-skills:boot', boom]]);
  assert.deepEqual(out, { results: [], wrote: false });
  assert.deepEqual(stub.calls.syncClaudeUser, [], 'no install against a marketplace that was never written');
});

// ==== ctm-plugin tree + launch flag =======

S.MANAGED_NAMES = Object.keys(S.installer.MANAGED_SKILLS).sort();
S.REAL_TEMPLATES_ROOT = require('../../../lib/coding-cli-skill-installer')._internals.BUNDLED_TEMPLATES_ROOT;

S.fixtureRoot = undefined; // hand-built templates root
S.dataDir = undefined; // the CTM data dir these trees are built under
S.cleanup = [];

S.before(async () => {
  S.fixtureRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'ctm-plugin-fixture-'));
  S.dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'ctm-plugin-data-'));
  S.cleanup.push(S.fixtureRoot, S.dataDir);
  for (const name of S.MANAGED_NAMES) {
    for (const agent of ['claude', 'codex']) {
      const file = path.join(S.fixtureRoot, S.installer.MANAGED_SKILLS[name], 'templates', agent, 'SKILL.md');
      await fsp.mkdir(path.dirname(file), { recursive: true });
      await fsp.writeFile(file, `---\nname: ${name}\n---\n\n# ${name} (${agent})\nfixture text\n`);
    }
  }
});

S.after(async () => {
  S.ctmPlugin._resetForTests();
  for (const dir of S.cleanup) await fsp.rm(dir, { recursive: true, force: true });
});

S.test('the same templates resolve to the same sha12, and the second call writes nothing', async () => {
  S.ctmPlugin._resetForTests();
  const first = await S.ctmPlugin.ensureCtmPluginTree({ dataDir: S.dataDir, packageVersion: '9.9.9', templatesRoot: S.fixtureRoot });
  const before = await pharness.mtimes(first.treeDir);
  const dirMtime = (await fsp.stat(first.treeDir)).mtimeMs;

  const second = await S.ctmPlugin.ensureCtmPluginTree({ dataDir: S.dataDir, packageVersion: '9.9.9', templatesRoot: S.fixtureRoot });
  assert.equal(second.sha12, first.sha12, 'same bytes -> same content address');
  assert.equal(second.treeDir, first.treeDir);
  assert.equal(second.version, `9.9.9+${first.sha12}`, 'version is <package version>+<sha12>');
  assert.equal((await fsp.stat(first.treeDir)).mtimeMs, dirMtime, 'the tree dir was not rewritten');
  assert.deepEqual(await pharness.mtimes(first.treeDir), before, 'not one file changed');

  // The module cache is what the launch path reads.
  assert.equal(S.ctmPlugin.getCtmPluginTree().sha12, first.sha12);
  assert.deepEqual(first.skills, S.MANAGED_NAMES);
});

S.test('one changed template byte gives a new sha12 dir and leaves the old tree untouched', async () => {
  S.ctmPlugin._resetForTests();
  const first = await S.ctmPlugin.ensureCtmPluginTree({ dataDir: S.dataDir, packageVersion: '1.0.0', templatesRoot: S.fixtureRoot });
  const frozen = await pharness.mtimes(first.treeDir);

  const edited = path.join(S.fixtureRoot, S.installer.MANAGED_SKILLS[S.MANAGED_NAMES[0]], 'templates', 'codex', 'SKILL.md');
  const original = await fsp.readFile(edited);
  try {
    await fsp.writeFile(edited, Buffer.concat([original, Buffer.from('\n')]));
    const second = await S.ctmPlugin.ensureCtmPluginTree({ dataDir: S.dataDir, packageVersion: '1.0.0', templatesRoot: S.fixtureRoot });
    assert.notEqual(second.sha12, first.sha12, 'a changed byte moves the content address');
    assert.notEqual(second.treeDir, first.treeDir, 'and lands in a new tree dir');
    assert.deepEqual(await pharness.mtimes(first.treeDir), frozen, 'the old tree kept its exact contents');
  } finally {
    await fsp.writeFile(edited, original);
  }
});

S.test('the REAL bundled templates build a tree whose names, dirs and manifests agree', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'ctm-plugin-real-'));
  S.cleanup.push(dir);
  S.ctmPlugin._resetForTests();
  const tree = await S.ctmPlugin.ensureCtmPluginTree({ dataDir: dir, packageVersion: '2.3.4', templatesRoot: S.REAL_TEMPLATES_ROOT });

  assert.deepEqual(tree.skills, S.MANAGED_NAMES, 'every MANAGED_SKILLS name ships, and nothing else');
  for (const name of S.MANAGED_NAMES) {
    for (const agent of ['claude', 'codex']) {
      const text = await fsp.readFile(path.join(tree.treeDir, agent, 'skills', name, 'SKILL.md'), 'utf8');
      assert.equal(pharness.frontmatterName(text), name, `${agent}/skills/${name}/SKILL.md is named "${name}"`);
    }
  }

  const claudeManifest = JSON.parse(await fsp.readFile(path.join(tree.claudePluginDir, '.claude-plugin', 'plugin.json'), 'utf8'));
  const codexManifest = JSON.parse(await fsp.readFile(path.join(tree.codexPluginDir, '.codex-plugin', 'plugin.json'), 'utf8'));
  assert.equal(claudeManifest.name, 'ctm');
  assert.equal(codexManifest.name, 'ctm');
  assert.equal(claudeManifest.version, `2.3.4+${tree.sha12}`);
  assert.equal(codexManifest.version, claudeManifest.version, 'both harnesses carry one version');
  assert.equal(codexManifest.skills, './skills/', 'the Codex manifest points at its skills dir');
  assert.equal(claudeManifest.skills, undefined);

  // The Claude manifest is the exact bytes the CLI reads.
  assert.equal(
    await fsp.readFile(path.join(tree.claudePluginDir, '.claude-plugin', 'plugin.json'), 'utf8'),
    `${JSON.stringify({ name: 'ctm', version: tree.version, description: 'CTM skills: /ctm:sa (Super Agent), /ctm:delegate and /ctm:fleet-sync' })}\n`,
  );
});

S.test('a missing bundled template throws (the caller REPORTs it and boots on)', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'ctm-plugin-broken-'));
  S.cleanup.push(dir);
  const brokenRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'ctm-plugin-broken-tpl-'));
  S.cleanup.push(brokenRoot);
  await assert.rejects(
    () => S.ctmPlugin.ensureCtmPluginTree({ dataDir: dir, packageVersion: '1.0.0', templatesRoot: brokenRoot }),
    /missing claude template for skill "delegate"/,
  );
  await assert.rejects(() => S.ctmPlugin.ensureCtmPluginTree({ templatesRoot: brokenRoot }), /dataDir is required/);
});

S.test('GC keeps the current tree + the newest 19 and sweeps only hour-old .tmp dirs', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'ctm-plugin-gc-'));
  S.cleanup.push(dir);
  const treesRoot = path.join(dir, 'ctm-plugin', 'trees');
  await fsp.mkdir(treesRoot, { recursive: true });

  // 25 trees with distinct, increasing mtimes: sha-00 is the OLDEST, sha-24 the newest. The current
  // tree is one of them, so it is kept on top of the newest 19 others.
  const stale = Date.now() - 60 * 60 * 1000;
  const names = [];
  for (let i = 0; i < 25; i += 1) {
    const name = `sha-${String(i).padStart(2, '0')}`;
    names.push(name);
    const full = path.join(treesRoot, name);
    await fsp.mkdir(path.join(full, 'claude'), { recursive: true });
    await fsp.writeFile(path.join(full, 'claude', 'SKILL.md'), name);
    await fsp.utimes(full, new Date(stale), new Date(stale + i * 1000));
  }
  const oldTmp = path.join(treesRoot, '.tmp-old');
  const freshTmp = path.join(treesRoot, '.tmp-fresh');
  await fsp.mkdir(oldTmp);
  await fsp.mkdir(freshTmp);
  await fsp.utimes(oldTmp, new Date(stale), new Date(Date.now() - 2 * 60 * 60 * 1000)); // 2 h old -> swept
  await fsp.utimes(freshTmp, new Date(stale), new Date(Date.now() - 60 * 1000)); // a minute old -> kept

  const reported = [];
  const { removed } = await S.ctmPlugin.gcCtmPluginTrees({ dataDir: dir, currentSha12: 'sha-00', report: (e) => reported.push(e) });

  assert.deepEqual(reported, [], 'a clean sweep reports nothing');
  const treeRemovals = removed.filter((target) => !path.basename(target).startsWith('.tmp-'));
  assert.deepEqual(
    treeRemovals.map((target) => path.basename(target)).sort(),
    ['sha-01', 'sha-02', 'sha-03', 'sha-04', 'sha-05'],
    'the current tree + the newest 19 others survive',
  );
  assert.equal(removed.length, 6, 'five trees + the stale .tmp dir');
  const kept = new Set((await fsp.readdir(treesRoot)).filter((name) => !name.startsWith('.tmp-')));
  assert.equal(kept.size, 20);
  assert.ok(kept.has('sha-00'), 'the current tree is kept even though it is the oldest');
  for (let i = 6; i < 25; i += 1) assert.ok(kept.has(names[i]), `${names[i]} is among the newest 19`);
  for (let i = 1; i < 6; i += 1) assert.ok(!kept.has(names[i]), `${names[i]} was swept`);
  assert.ok(!(await fsp.stat(oldTmp).catch(() => null)), 'a .tmp dir older than an hour is swept');
  assert.ok(await fsp.stat(freshTmp), 'a .tmp dir inside the hour survives');
});

S.test('GC on a data dir that has no trees yet is a no-op, not an error', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'ctm-plugin-empty-'));
  S.cleanup.push(dir);
  assert.deepEqual(await S.ctmPlugin.gcCtmPluginTrees({ dataDir: dir, currentSha12: 'nope' }), { removed: [] });
  assert.deepEqual(await S.ctmPlugin.gcCtmPluginTrees({}), { removed: [] });
});

// ---- What the launch path reads ------------------------------------------------------------

S.test('an omitted ctmPluginDir resolves through the flag and the boot tree', async (t) => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'ctm-plugin-spawn-'));
  S.cleanup.push(dir);
  const previous = process.env.CTM_SKILLS_PLUGIN;
  t.after(() => {
    if (previous === undefined) delete process.env.CTM_SKILLS_PLUGIN;
    else process.env.CTM_SKILLS_PLUGIN = previous;
    S.ctmPlugin._resetForTests();
  });

  S.ctmPlugin._resetForTests();
  delete process.env.CTM_SKILLS_PLUGIN;
  assert.equal(S.ctmPlugin.ctmPluginEnabled(), true, 'on unless the value is exactly "0"');
  assert.equal(S.ctmPlugin.getCtmPluginTree(), null);
  // No tree yet (boot not finished): the identity is returned, nothing is invented.
  const args = Object.freeze(['--model', 'x']);
  assert.equal(S.applyAgentBundleToSpawn({ launchArgs: args, spawnEnv: {}, agentType: 'claude', bundle: null }).launchArgs, args);

  const tree = await S.ctmPlugin.ensureCtmPluginTree({ dataDir: dir, packageVersion: '1.0.0', templatesRoot: S.fixtureRoot });
  const withTree = S.applyAgentBundleToSpawn({ launchArgs: [...args], spawnEnv: {}, agentType: 'claude', bundle: null });
  assert.deepEqual(withTree.launchArgs, ['--plugin-dir', tree.claudePluginDir, '--model', 'x']);
  assert.equal(withTree.ctmPluginApplied, true);
  assert.equal(withTree.applied, false, 'no bundle was applied');

  process.env.CTM_SKILLS_PLUGIN = '0';
  assert.equal(S.ctmPlugin.ctmPluginEnabled(), false);
  const off = S.applyAgentBundleToSpawn({ launchArgs: [...args], spawnEnv: {}, agentType: 'claude', bundle: null });
  assert.deepEqual(off.launchArgs, ['--model', 'x'], 'CTM_SKILLS_PLUGIN=0 gives no flag');
  assert.equal(off.ctmPluginApplied, false);
});

// ---- Blocker fix: the process-wide default memo ---------------------------------------------
// Boot restores respawn Claude sessions before `scheduleManagedSkillsRefreshAtBoot` runs, so the tree
// is built from the launch path too. Both paths share this one promise; a rejection must not poison it.

S.test('ensureDefaultCtmPluginTree memoizes one build and retries after a rejection', async (t) => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'ctm-plugin-memo-'));
  S.cleanup.push(dir);
  const previous = process.env.CTM_DATA_DIR;
  t.after(() => {
    if (previous === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = previous;
    S.ctmPlugin._resetForTests();
  });
  S.ctmPlugin._resetForTests();

  // A file where the data dir should be: every build under it fails with ENOTDIR.
  const blocked = path.join(dir, 'blocked');
  await fsp.writeFile(blocked, 'not a directory\n');
  process.env.CTM_DATA_DIR = blocked;
  await assert.rejects(() => S.ctmPlugin.ensureDefaultCtmPluginTree(), /ENOTDIR|ENOTDIR|not a directory/i);

  // The rejection cleared the memo, so the next call builds for the (now valid) data dir.
  process.env.CTM_DATA_DIR = path.join(dir, 'data');
  const tree = await S.ctmPlugin.ensureDefaultCtmPluginTree();
  assert.equal(tree.treeDir, path.join(dir, 'data', 'ctm-plugin', 'trees', tree.sha12));
  assert.equal(S.ctmPlugin.getCtmPluginTree().sha12, tree.sha12, 'the launch path reads the same result');

  // Memoized: the second call is the same promise, and re-reads nothing.
  assert.equal(S.ctmPlugin.ensureDefaultCtmPluginTree(), S.ctmPlugin.ensureDefaultCtmPluginTree());
  assert.equal(await S.ctmPlugin.ensureDefaultCtmPluginTree(), tree, 'one build, shared');

  // A tree that exists is reused rather than rebuilt.
  const again = await S.ctmPlugin.ensureDefaultCtmPluginTree();
  assert.equal(again.treeDir, tree.treeDir);
});

S.scriptedCodex = (steps) => pharness.scriptedCli('codex', steps);
S.scriptedClaude = (steps) => pharness.scriptedCli('claude', steps);

S.ok = (stdout = '') => ({ code: 0, stdout, stderr: '' });

S.test('the first sync adds the marketplace + installs the plugin; the CLI is never asked what it has', async () => {
  const { tree, marketplaceDir, codexHome } = await pharness.skillsFixture();
  const sync = (runCodex) => S.ctmPlugin.syncCodexCtmPlugin({
    tree, marketplaceDir, isPrimary: true, codexHome, runCodex, log: () => {}, report: (e) => { throw e; },
  });

  const first = S.scriptedCodex([
    pharness.marketplaceList(),                        // marketplace list: nothing registered yet
    S.ok('added\n'),                            // marketplace add
    S.ok('installed\n'),                        // plugin add
  ]);
  const installed = await sync(first);
  assert.deepEqual(installed, { action: 'installed', reason: null, installedVersion: tree.version });
  assert.deepEqual(first.calls, [
    ['plugin', 'marketplace', 'list'],
    ['plugin', 'marketplace', 'add', marketplaceDir],
    ['plugin', 'add', 'ctm@ctm-local'],
  ]);
  assert.equal(first.remaining(), 0);
  assert.equal(
    first.calls.filter((args) => args[0] === 'plugin' && args[1] === 'list').length, 0,
    'installed-ness is the plugin cache dir, not `codex plugin list`',
  );
});

S.test('a cache dir for exactly this version is a noop -- no `plugin list`, no `plugin add`', async () => {
  const { tree, marketplaceDir, codexHome } = await pharness.skillsFixture();
  await pharness.cacheSkillsDir(codexHome, tree.version);
  const runner = S.scriptedCodex([pharness.marketplaceList(['ctm-local', marketplaceDir])]);
  const outcome = await S.ctmPlugin.syncCodexCtmPlugin({
    tree, marketplaceDir, isPrimary: true, codexHome, runCodex: runner, log: () => {}, report: (e) => { throw e; },
  });
  assert.deepEqual(outcome, { action: 'noop', reason: null, installedVersion: tree.version });
  assert.deepEqual(runner.calls, [['plugin', 'marketplace', 'list']], 'one list call and nothing else');
  assert.equal(runner.remaining(), 0);
});

S.test('an older version dir left under the cache root makes the install read `updated`', async () => {
  const { dir, tree, marketplaceDir, codexHome } = await pharness.skillsFixture();
  const newer = await S.ctmPlugin.ensureCtmPluginTree({ dataDir: dir, packageVersion: '10.0.0', templatesRoot: S.fixtureRoot });
  assert.notEqual(newer.version, tree.version);
  assert.equal(newer.codexPluginDir, tree.codexPluginDir, 'same bytes -> same tree dir; only the version moved');
  await pharness.cacheSkillsDir(codexHome, tree.version); // the older version's own cache dir is still there

  const runner = S.scriptedCodex([
    pharness.marketplaceList(['ctm-local', marketplaceDir]),
    S.ok('installed\n'),
  ]);
  const outcome = await S.ctmPlugin.syncCodexCtmPlugin({
    tree: newer, marketplaceDir, isPrimary: true, codexHome, runCodex: runner, log: () => {}, report: (e) => { throw e; },
  });
  assert.deepEqual(outcome, { action: 'updated', reason: null, installedVersion: newer.version });
  assert.deepEqual(runner.calls.map((args) => args.join(' ')), [
    'plugin marketplace list',
    'plugin add ctm@ctm-local',
  ]);
});

S.test('a marketplace row pointing at another root is removed and re-added', async () => {
  const { tree, marketplaceDir, codexHome } = await pharness.skillsFixture();
  await pharness.cacheSkillsDir(codexHome, tree.version);
  const runner = S.scriptedCodex([
    pharness.marketplaceList(['ctm-local', '/somewhere/else'], ['other', '/another']),
    S.ok('removed\n'),
    S.ok('added\n'),
  ]);
  const outcome = await S.ctmPlugin.syncCodexCtmPlugin({
    tree, marketplaceDir, isPrimary: true, codexHome, runCodex: runner, log: () => {}, report: (e) => { throw e; },
  });
  assert.deepEqual(outcome, { action: 'noop', reason: null, installedVersion: tree.version });
  assert.deepEqual(runner.calls.map((args) => args.join(' ')), [
    'plugin marketplace list',
    'plugin marketplace remove ctm-local',
    'plugin marketplace add ' + marketplaceDir,
  ]);
});

S.test('the lane gates on the flag and the real-home rule, and never on an MCP entry', async (t) => {
  const { tree, marketplaceDir, codexHome } = await pharness.skillsFixture();
  const never = S.scriptedCodex([]);
  const report = [];
  const opts = { tree, marketplaceDir, isPrimary: true, codexHome, runCodex: never, log: () => {}, report: (e) => report.push(e) };

  // flag off
  const previous = process.env.CTM_SKILLS_PLUGIN;
  const restoreFlag = () => {
    if (previous === undefined) delete process.env.CTM_SKILLS_PLUGIN;
    else process.env.CTM_SKILLS_PLUGIN = previous;
  };
  t.after(restoreFlag);
  process.env.CTM_SKILLS_PLUGIN = '0';
  assert.deepEqual(await S.ctmPlugin.syncCodexCtmPlugin(opts), { action: 'skipped', reason: 'flag_off', installedVersion: null });
  process.env.CTM_SKILLS_PLUGIN = '1';
  assert.equal(S.ctmPlugin.ctmPluginEnabled(), true, 'the rest of this case runs with the lane on');

  // a dev instance whose CODEX_HOME is the REAL home writes nothing and runs nothing
  const realHomeCodex = path.join(os.userInfo().homedir, '.codex');
  assert.deepEqual(
    await S.ctmPlugin.syncCodexCtmPlugin({ ...opts, isPrimary: false, codexHome: realHomeCodex }),
    { action: 'skipped', reason: 'not_primary', installedVersion: null },
  );
  assert.deepEqual(never.calls, [], 'no codex invocation before the gates pass');
  assert.deepEqual(report, []);

  // a scratch CODEX_HOME lets a non-primary instance through to the CLI (the installer's rule)
  await pharness.cacheSkillsDir(codexHome, tree.version);
  const allowed = S.scriptedCodex([pharness.marketplaceList(['ctm-local', marketplaceDir])]);
  assert.equal((await S.ctmPlugin.syncCodexCtmPlugin({ ...opts, isPrimary: false, runCodex: allowed })).action, 'noop');
});