'use strict';
// @test-inputs: ../server.js ../server/

// Route-level coverage for the /api/skills/* family in lib/api/skills.js:
//   * GET /api/skills/install-cli/status and POST /api/skills/install-cli;
//   * GET /api/skills/ctm-plugin/status -- the read-only status behind the Models → Agents
//     "CTM skills" card. Both route families share one file because the test-file-count ceiling
//     counts files, not routes, and both are the same module's surface.
//
// Registered through lib/api-router.js, never the legacy handleApi chain
// (tests-integration/api-router-parity.test.js covers dual dispatch separately).
//
// Every test runs against its own temp HOME, with CODEX_HOME / CLAUDE_CONFIG_DIR cleared and the
// "real home" redirected to a separate temp dir through the module's test seam, so nothing can
// touch the real ~/.claude/skills or ~/.codex/skills.
//
// The ctm-plugin handler is called DIRECTLY (like the sibling route tests, but without its own
// router singleton, so this file never fights itself over a duplicate registration) and once
// through the router to prove register() wires it. The plugin side (lib/ctm-plugin.js: the flag,
// the tree, the last Codex sync outcome) is stubbed at the module boundary -- those tests are about
// the API contract, not about building the tree.
//
// The copy
// lane is REFUSED (409 ctm_plugin_lane) for a claude/codex name the CTM plugin ships while the plugin
// lane is on, and the plugin status carries each agent's canonical `invocation` and its `failure`.
// The copy-lane tests below therefore run with CTM_SKILLS_PLUGIN=0 -- the box where the plugin cannot
// be installed, which is the only box that lane still serves. `dsh` is unaffected (CTM ships no
// plugin for it) and keeps its copy lane with the flag on.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { startServer } = require('../tests/helpers/server-fixture');

const skillsApi = require('../lib/api/skills');
const installer = require('../lib/coding-cli-skill-installer');
const ctmPlugin = require('../lib/ctm-plugin');
const { dispatchApi, listRegisteredRoutes } = require('../lib/api-router');
const { testFetch } = require('../../../tools/test-http');

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const TEMPLATE_DIR = path.join(REPO_ROOT, 'packages', 'agent', 'skills', '_templates', 'delegate-worker');
const BUNDLED_VERSION = fs.readFileSync(path.join(TEMPLATE_DIR, 'VERSION'), 'utf8').trim();
const bundled = (agent) => fs.readFileSync(path.join(TEMPLATE_DIR, 'templates', agent, 'SKILL.md'));
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');

const ROUTE = '/api/skills/ctm-plugin/status';
const MANAGED = Object.keys(installer.MANAGED_SKILLS).sort();
const managedInvocations = (prefix) => Object.fromEntries(MANAGED.map((name) => [name, `${prefix}ctm:${name}`]));

const state = { primary: false, home: null, realHome: null };
const saved = {};
const realGetCtmPluginStatus = ctmPlugin.getCtmPluginStatus;
let pluginStatus = null;

function stubPluginStatus(value) { pluginStatus = value; }

test.before(() => {
  // Module-level router singleton: register() must run exactly once for this group.
  skillsApi.register({ isPrimary: () => state.primary });
});

// The ctm-plugin status tests stub the plugin module at the boundary and only register the route if
// this file has not already done so (registerApiRoutes throws on a duplicate exact registration).
test.before(() => {
  ctmPlugin.getCtmPluginStatus = () => pluginStatus;
  if (!listRegisteredRoutes().some((route) => route.spec === ROUTE)) {
    skillsApi.register({ isPrimary: () => false });
  }
});

test.after(() => { ctmPlugin.getCtmPluginStatus = realGetCtmPluginStatus; });

test.beforeEach(() => {
  for (const key of ['HOME', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'CTM_SKILLS_PLUGIN']) saved[key] = process.env[key];
  state.home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-skills-api-home-')));
  state.realHome = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-skills-api-realhome-')));
  state.primary = false;
  process.env.HOME = state.home;
  delete process.env.CODEX_HOME;
  delete process.env.CLAUDE_CONFIG_DIR;
  delete process.env.CTM_SKILLS_PLUGIN;
  skillsApi._setRealHomeForTests(state.realHome);
  pluginStatus = null;
});

test.afterEach(() => {
  for (const key of Object.keys(saved)) {
    if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key];
  }
  skillsApi._setRealHomeForTests(null);
  fs.rmSync(state.home, { recursive: true, force: true });
  fs.rmSync(state.realHome, { recursive: true, force: true });
});

function fakeReqRes(method, pathname) {
  const req = { method };
  const res = {
    statusCode: null,
    body: null,
    writeHead(code) { this.statusCode = code; },
    end(text) { this.body = text ? JSON.parse(text) : null; },
  };
  return { req, res, url: new URL(`http://127.0.0.1${pathname}`) };
}

async function call(method, pathname) {
  const { req, res, url } = fakeReqRes(method, pathname);
  const dispatched = await dispatchApi(req, res, url);
  assert.equal(dispatched, true);
  return res;
}

const post = (query) => call('POST', `/api/skills/install-cli?${query}`);
/**
 * With the plugin lane ON, this route refuses a claude/codex copy of a CTM skill name
 * (409 ctm_plugin_lane). The copy lane still exists for a box that cannot install the plugin, so the
 * install-path tests drive it with the flag off; beforeEach restores the env afterwards.
 */
function postCopyLane(query) {
  process.env.CTM_SKILLS_PLUGIN = '0';
  return post(query);
}
const skillDir = (agent) => path.join(state.home, agent === 'claude' ? '.claude' : '.codex', 'skills', 'delegate');

function seed(agent, text, marker) {
  const dir = skillDir(agent);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), text);
  if (marker) fs.writeFileSync(path.join(dir, '.ctm-managed'), JSON.stringify(marker) + '\n');
}

const editedClaude = () => Buffer.concat([bundled('claude'), Buffer.from('\nlocal edit\n')]);
const schema1 = (version) => ({ name: 'delegate', version, installedAt: '2026-09-27T15:18:42.933Z', source: 'ctm-coding-cli-skill-installer' });

// ---- GET status --------------------------------------------------------------------------------

test('GET status: a fresh HOME reports create per agent with the PublicPlan fields and no currentVersion', async () => {
  const res = await call('GET', '/api/skills/install-cli/status');
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.ok, true);
  assert.equal(res.body.name, 'delegate');
  assert.equal(res.body.bundledVersion, BUNDLED_VERSION);
  for (const agent of ['claude', 'codex']) {
    const plan = res.body.agents[agent];
    assert.equal(plan.action, 'create');
    assert.equal(plan.installedVersion, null);
    assert.equal(plan.bundledVersion, BUNDLED_VERSION);
    assert.equal(plan.updatedAt, null);
    assert.equal(plan.updatedBy, null);
    assert.equal(plan.previousVersion, null);
    assert.equal(plan.writeAllowed, true);
    assert.ok(plan.targetFile.startsWith(state.home));
    assert.ok(!('currentVersion' in plan), 'currentVersion was renamed to installedVersion');
    assert.deepEqual(Object.keys(plan).sort(), [
      'action', 'agent', 'bundledVersion', 'installedVersion', 'name', 'previousVersion', 'targetDir', 'targetFile',
      'updatedAt', 'updatedBy', 'writeAllowed',
    ]);
  }
});

test('GET status: reports edited / marker provenance, and writeAllowed:false for a non-primary instance on the real home', async () => {
  seed('claude', editedClaude(), schema1('3.7.0'));
  let res = await call('GET', '/api/skills/install-cli/status');
  assert.equal(res.body.agents.claude.action, 'edited');
  assert.equal(res.body.agents.claude.installedVersion, '3.7.0');

  assert.equal((await postCopyLane('agent=codex&name=delegate')).statusCode, 200);
  res = await call('GET', '/api/skills/install-cli/status');
  assert.equal(res.body.agents.codex.action, 'noop');
  assert.equal(res.body.agents.codex.installedVersion, BUNDLED_VERSION);
  assert.equal(res.body.agents.codex.updatedBy, 'user');
  assert.ok(res.body.agents.codex.updatedAt);

  skillsApi._setRealHomeForTests(state.home);
  res = await call('GET', '/api/skills/install-cli/status');
  assert.equal(res.body.agents.claude.writeAllowed, false);
  state.primary = true;
  res = await call('GET', '/api/skills/install-cli/status');
  assert.equal(res.body.agents.claude.writeAllowed, true);
});

test('GET status: an unknown name is a 400', async () => {
  const res = await call('GET', '/api/skills/install-cli/status?name=not-a-skill');
  assert.equal(res.statusCode, 400);
  assert.equal(res.body.ok, false);
});

// ---- POST --------------------------------------------------------------------------------------

test('POST: installs (create) then a second call is a noop', async () => {
  let res = await postCopyLane('agent=claude&name=delegate');
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.ok, true);
  assert.equal(res.body.plan.action, 'create');
  assert.equal(res.body.result.written, true);
  const file = path.join(skillDir('claude'), 'SKILL.md');
  assert.ok(fs.readFileSync(file).equals(bundled('claude')));
  const marker = JSON.parse(fs.readFileSync(path.join(skillDir('claude'), '.ctm-managed'), 'utf8'));
  assert.equal(marker.schema, 2);
  assert.equal(marker.updatedBy, 'user');
  assert.equal(marker.sha256, sha(bundled('claude')));

  res = await postCopyLane('agent=claude&name=delegate');
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.plan.action, 'noop');
  assert.equal(res.body.result.written, false);
});

test('POST: an older pristine managed copy is updated', async () => {
  const text = Buffer.from('older release text\n');
  seed('claude', text, { schema: 2, name: 'delegate', version: '1.0.0', sha256: sha(text), installedAt: '2026-01-01T00:00:00.000Z', source: 'x' });
  const res = await postCopyLane('agent=claude&name=delegate');
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.plan.action, 'update');
  assert.equal(res.body.plan.installedVersion, '1.0.0');
  assert.ok(fs.readFileSync(path.join(skillDir('claude'), 'SKILL.md')).equals(bundled('claude')));
  const marker = JSON.parse(fs.readFileSync(path.join(skillDir('claude'), '.ctm-managed'), 'utf8'));
  assert.equal(marker.previousVersion, '1.0.0');
  assert.equal(marker.installedAt, '2026-01-01T00:00:00.000Z');
});

test('POST: a removed skill is re-installed by the user', async () => {
  assert.equal((await postCopyLane('agent=codex&name=delegate')).statusCode, 200);
  fs.rmSync(skillDir('codex'), { recursive: true });
  const res = await postCopyLane('agent=codex&name=delegate');
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.plan.action, 'removed');
  assert.equal(res.body.result.written, true);
});

test('POST: a user-authored SKILL.md is a 409 user_authored and is never overwritten', async () => {
  seed('codex', '---\nname: delegate\ndescription: mine\n---\nuser-authored.\n');
  const res = await postCopyLane('agent=codex&name=delegate');
  assert.equal(res.statusCode, 409);
  assert.equal(res.body.ok, false);
  assert.equal(res.body.error, 'user_authored');
  assert.equal(res.body.plan.action, 'conflict');
  assert.match(fs.readFileSync(path.join(skillDir('codex'), 'SKILL.md'), 'utf8'), /user-authored\./);
  assert.ok(!fs.existsSync(path.join(skillDir('codex'), '.ctm-managed')));
});

test('POST: an edited copy is a 409 edited without overwrite=edited, and its bytes are untouched', async () => {
  seed('claude', editedClaude(), schema1('3.7.0'));
  const file = path.join(skillDir('claude'), 'SKILL.md');
  const before = fs.readFileSync(file);
  const res = await postCopyLane('agent=claude&name=delegate');
  assert.equal(res.statusCode, 409);
  assert.equal(res.body.error, 'edited');
  assert.equal(res.body.plan.action, 'edited');
  assert.ok(fs.readFileSync(file).equals(before));
  assert.deepEqual(fs.readdirSync(skillDir('claude')).sort(), ['.ctm-managed', 'SKILL.md']);
});

test('POST: overwrite=edited replaces an edited copy, saving a backup dotfile with the old bytes', async () => {
  seed('claude', editedClaude(), schema1('3.7.0'));
  const before = editedClaude();
  const res = await postCopyLane('agent=claude&name=delegate&overwrite=edited');
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.ok, true);
  assert.equal(res.body.plan.action, 'edited');
  assert.equal(res.body.result.written, true);
  const backup = res.body.result.backupPath;
  assert.match(path.basename(backup), /^\.SKILL\.md\.edited-\d{8}T\d{6}Z\.bak$/);
  assert.ok(fs.readFileSync(backup).equals(before));
  assert.ok(fs.readFileSync(path.join(skillDir('claude'), 'SKILL.md')).equals(bundled('claude')));
});

test('POST: overwrite=edited on a non-edited copy is harmless (create still works)', async () => {
  const res = await postCopyLane('agent=claude&name=delegate&overwrite=edited');
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.plan.action, 'create');
  assert.equal(res.body.result.backupPath, null);
});

test('POST: a copy written by a newer release is a 409 newer_installed and is not downgraded', async () => {
  const text = Buffer.from('a later release\n');
  seed('claude', text, { schema: 2, name: 'delegate', version: '99.0.0', sha256: sha(text), installedAt: 'x', source: 'x' });
  const res = await postCopyLane('agent=claude&name=delegate');
  assert.equal(res.statusCode, 409);
  assert.equal(res.body.error, 'newer_installed');
  assert.equal(res.body.plan.installedVersion, '99.0.0');
  assert.ok(fs.readFileSync(path.join(skillDir('claude'), 'SKILL.md')).equals(text));
});

test('POST: a non-primary instance whose root is under the real home gets 403 real_home_write_blocked and creates no file', async () => {
  skillsApi._setRealHomeForTests(state.home); // the temp HOME now plays the role of the real home
  state.primary = false;
  const res = await postCopyLane('agent=claude&name=delegate');
  assert.equal(res.statusCode, 403);
  assert.equal(res.body.ok, false);
  assert.equal(res.body.error, 'real_home_write_blocked');
  assert.equal(res.body.plan.writeAllowed, false);
  assert.deepEqual(fs.readdirSync(state.home), [], 'nothing was created under the guarded home');

  state.primary = true; // the same request from the primary instance is allowed
  assert.equal((await postCopyLane('agent=claude&name=delegate')).statusCode, 200);
});

test('POST: a bad overwrite value, an unknown agent and an unknown skill are 400s', async () => {
  // Every request here is an unknown agent/skill/overwrite value, so the gate (which sits after
  // these validations) is never reached: a 400 stays a 400 with the plugin lane on.

  let res = await post('agent=claude&name=delegate&overwrite=yes');
  assert.equal(res.statusCode, 400);
  assert.match(res.body.error, /overwrite/);
  res = await post('agent=gemini&name=delegate');
  assert.equal(res.statusCode, 400);
  assert.equal(res.body.ok, false);
  res = await post('agent=claude&name=exe');
  assert.equal(res.statusCode, 400);
  res = await post('name=delegate');
  assert.equal(res.statusCode, 400);
  assert.ok(!fs.existsSync(path.join(state.home, '.claude')));
});

test('POST: an I/O failure is a 500, not a 400', async () => {
  // ~/.claude/skills is a regular file, so creating ~/.claude/skills/delegate fails with ENOTDIR.
  fs.mkdirSync(path.join(state.home, '.claude'));
  fs.writeFileSync(path.join(state.home, '.claude', 'skills'), 'not a directory');
  const res = await postCopyLane('agent=claude&name=delegate');
  assert.equal(res.statusCode, 500);
  assert.equal(res.body.ok, false);
  assert.ok(res.body.error);
});

// ---- The plugin lane owns the name --------------------------------------------

test('with the plugin lane on, a claude/codex copy of a CTM skill name is a 409 ctm_plugin_lane', async () => {
  for (const agent of ['claude', 'codex']) {
    for (const name of MANAGED) {
      const res = await post(`agent=${agent}&name=${name}`);
      assert.equal(res.statusCode, 409, `${agent}/${name}`);
      assert.equal(res.body.ok, false, `${agent}/${name}`);
      assert.equal(res.body.error, 'ctm_plugin_lane', `${agent}/${name}`);
      assert.equal(res.body.plan, undefined, 'a refusal names no plan: there is nothing to plan');
    }
  }
  assert.deepEqual(fs.readdirSync(state.home), [], 'no copy was created under the temp HOME');
});

test('the refusal is the plugin lane\'s, not the agent\'s -- CTM_SKILLS_PLUGIN=0 restores the copy lane', async () => {
  process.env.CTM_SKILLS_PLUGIN = '0';
  const res = await post('agent=claude&name=delegate');
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.ok, true);
  assert.equal(res.body.plan.action, 'create');
  assert.ok(fs.readFileSync(path.join(skillDir('claude'), 'SKILL.md')).equals(bundled('claude')));
});

test('agent=dsh is unchanged -- CTM ships no plugin for it, so it keeps its copy lane', async () => {
  const res = await post('agent=dsh&name=delegate');
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.ok, true);
  assert.equal(res.body.plan.action, 'create');
  const dir = path.join(state.home, '.dsh', 'skills', 'delegate');
  assert.equal(res.body.plan.targetDir, dir);
  // dsh reads Claude Code's format (no dsh template yet), so it carries the claude text.
  assert.ok(fs.readFileSync(path.join(dir, 'SKILL.md')).equals(bundled('claude')));
});

test('lib/api/skills.js routes are only reachable through the router, never the legacy handleApi chain', () => {
  const serverJsSource = require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  assert.doesNotMatch(serverJsSource, /\/api\/skills\/install-cli/, 'route must not also exist in the legacy handleApi chain (dual dispatch)');
  assert.match(serverJsSource, /skillsApi\.register\(\{ isPrimary: \(\) => isPrimaryInstance\(\{ configDir: CONFIG_DIR \}\) \}\)/);
});

// Real-server coverage: answers through an actually-spawned server.js child process. Own temp HOME
// (never the real ~/.claude/skills or ~/.codex/skills) and own temp CTM data dir.
test('real server.js: GET status answers 200 with installedVersion and no currentVersion', async () => {
  const SERVER_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-skills-api-realserver-home-'));
  const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-skills-api-realserver-data-'));
  let server;
  try {
    server = await startServer({ dataDir: DATA_DIR, env: { HOME: SERVER_HOME, CODEX_HOME: '', CLAUDE_CONFIG_DIR: '' } });
    const res = await testFetch(`${server.url}/api/skills/install-cli/status`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.bundledVersion, BUNDLED_VERSION);
    for (const agent of ['claude', 'codex']) {
      const plan = body.agents[agent];
      assert.equal(plan.action, 'create');
      assert.ok('installedVersion' in plan);
      assert.ok(!('currentVersion' in plan));
      assert.equal(plan.writeAllowed, true, 'a test-context server is non-primary but its root is outside the real home');
      assert.ok(plan.targetFile.startsWith(SERVER_HOME));
    }
  } finally {
    if (server) await server.stop();
    fs.rmSync(SERVER_HOME, { recursive: true, force: true });
    fs.rmSync(DATA_DIR, { recursive: true, force: true });
  }
});

// ================================================================================================
// Unit coverage for GET /api/skills/ctm-plugin/status -- the read-only status behind the Models →
// Agents "CTM skills" card. Folded in from tests-integration/ctm-plugin-status-api.test.js (one
// file over the test-file-count ceiling) -- titles and assertions unchanged.
// ================================================================================================

async function callStatus() {
  const res = {
    statusCode: null,
    body: null,
    writeHead(code) { this.statusCode = code; },
    end(text) { this.body = text ? JSON.parse(text) : null; },
  };
  await skillsApi.apiSkillsCtmPluginStatus({ method: 'GET' }, res, new URL(`http://127.0.0.1${ROUTE}`));
  return res;
}

/** A skill root as lib/coding-cli-skill-installer.skillsRootFor resolves it for the temp HOME. */
const claudeRoot = () => path.join(state.home, '.claude', 'skills');
const codexRoot = () => path.join(state.home, '.codex', 'skills');
const agentsRoot = () => path.join(state.home, '.agents', 'skills');

/** seed(agent, ...) above writes the one delegate skill of the install-cli routes; this one seeds an
 * arbitrary (root, name) pair for the shadow scans. */
function seedSkillRoot(root, name, text, marker) {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), text);
  if (marker) fs.writeFileSync(path.join(dir, '.ctm-managed'), JSON.stringify(marker) + '\n');
  return dir;
}

/** A schema-1 marker: proof CTM owns the copy, bytes compared against the released manifest. */
const managedMarker = (version) => ({ name: 'delegate', version, installedAt: '2026-11-07T00:00:00.000Z', source: 'ctm-coding-cli-skill-installer' });
/** The tree shape ensureCtmPluginTree returns (only the fields the status route reads). */
const treeFixture = () => ({ sha12: 'abcdef123456', version: `${BUNDLED_VERSION}+abcdef123456`, skills: MANAGED });
const codexOutcome = (action, reason, installedVersion) => ({ action, reason, installedVersion });

// ---- The shape, the skill list and the lane rules ---------------------------------------

test('a fresh home reports every MANAGED_SKILLS name, the tree version, and both plugin lanes', async () => {
  stubPluginStatus({ enabled: true, tree: treeFixture(), codex: codexOutcome('noop', null, `${BUNDLED_VERSION}+abcdef123456`) });
  const res = await callStatus();
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.ok, true);
  assert.equal(res.body.enabled, true);
  assert.equal(res.body.version, `${BUNDLED_VERSION}+abcdef123456`);
  assert.deepEqual(res.body.skills, MANAGED);
  // The map every rule keys off holds exactly the skills the plugin ships. An earlier cut had taken
  // `fleet-sync` out (its old body ran the tools repo's land.js); the OSS cutover
  // made it managed again -- its successor runs the CTM install's own `land sync --fleet`.
  assert.deepEqual(MANAGED, ['delegate', 'fleet-sync', 'sa']);
  assert.deepEqual(res.body.agents.claude, {
    lane: 'plugin-dir',
    invocation: managedInvocations('/'),
    failure: null,
    shadows: [],
  });
  assert.deepEqual(res.body.agents.codex, {
    lane: 'plugin',
    installedVersion: `${BUNDLED_VERSION}+abcdef123456`,
    sync: { action: 'noop', reason: null },
    invocation: managedInvocations('$'),
    failure: null,
    shadows: [],
  });
});

test('no tree yet -> version null, the sorted MANAGED_SKILLS keys, and claude falls back to the legacy lane', async () => {
  stubPluginStatus({ enabled: true, tree: null, codex: null });
  const res = await callStatus();
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.version, null);
  assert.deepEqual(res.body.skills, MANAGED);
  assert.equal(res.body.agents.claude.lane, 'legacy');
  assert.equal(res.body.agents.codex.lane, 'legacy');
  assert.equal(res.body.agents.codex.sync, null);
  assert.equal(res.body.agents.codex.installedVersion, null);
});

test('only {noop,installed,updated} make the codex lane "plugin"; a skipped sync keeps it legacy', async () => {
  for (const action of ['noop', 'installed', 'updated']) {
    stubPluginStatus({ enabled: true, tree: treeFixture(), codex: codexOutcome(action, null, 'v1') });
    assert.equal((await callStatus()).body.agents.codex.lane, 'plugin', action);
  }
  for (const [action, reason] of [['skipped', 'flag_off'], ['skipped', 'not_primary'], ['skipped', 'codex_missing'], ['mystery', null]]) {
    stubPluginStatus({ enabled: true, tree: treeFixture(), codex: codexOutcome(action, reason, null) });
    const body = (await callStatus()).body;
    assert.equal(body.agents.codex.lane, 'legacy', `${action}/${reason}`);
    assert.equal(body.agents.codex.sync.action, action);
    assert.equal(body.agents.codex.sync.reason, reason);
  }
});

test('CTM_SKILLS_PLUGIN=0 forces the legacy lane on both agents even with a tree and a good sync', async () => {
  process.env.CTM_SKILLS_PLUGIN = '0';
  stubPluginStatus({ enabled: false, tree: treeFixture(), codex: codexOutcome('noop', null, 'v1') });
  const body = (await callStatus()).body;
  assert.equal(body.enabled, false);
  assert.equal(body.agents.claude.lane, 'legacy');
  assert.equal(body.agents.codex.lane, 'legacy');
  assert.equal(body.version, `${BUNDLED_VERSION}+abcdef123456`, 'the tree is still reported; only the lane is off');
});

// ---- Shadowing copies ----------------------------------------------------------------

test('a markerless ~/.claude/skills/delegate makes claude shadow delegate as the user\'s own skill', async () => {
  const dir = seedSkillRoot(claudeRoot(), 'delegate', '---\nname: delegate\ndescription: mine\n---\nuser-authored.\n');
  stubPluginStatus({ enabled: true, tree: treeFixture(), codex: null });
  const body = (await callStatus()).body;
  assert.deepEqual(body.agents.claude.shadows, [{ name: 'delegate', source: 'user', path: dir }]);
  assert.deepEqual(body.agents.codex.shadows, [], 'the copy is in the claude root only');
});

test('an edited CTM copy (marker present, unknown bytes) shadows as legacy-edited', async () => {
  const edited = Buffer.concat([bundled('claude'), Buffer.from('\nlocal edit\n')]);
  const dir = seedSkillRoot(claudeRoot(), 'delegate', edited, managedMarker(BUNDLED_VERSION));
  stubPluginStatus({ enabled: true, tree: treeFixture(), codex: null });
  const body = (await callStatus()).body;
  assert.deepEqual(body.agents.claude.shadows, [{ name: 'delegate', source: 'legacy-edited', path: dir }]);
});

test('a pristine CTM copy (marker + shipped bytes) shadows as legacy, not as the user\'s', async () => {
  const dir = seedSkillRoot(claudeRoot(), 'delegate', bundled('claude'), managedMarker(BUNDLED_VERSION));
  stubPluginStatus({ enabled: true, tree: treeFixture(), codex: null });
  const body = (await callStatus()).body;
  assert.deepEqual(body.agents.claude.shadows, [{ name: 'delegate', source: 'legacy', path: dir }]);
});

test('codex scans BOTH its own skills root and ~/.agents/skills, classifying each copy in place', async () => {
  const codexDir = seedSkillRoot(codexRoot(), 'delegate', bundled('codex'), managedMarker(BUNDLED_VERSION));
  // The tree list is what is scanned, so this test drives both roots through it (the two shipped
  // names, plus the retired legacy name whose copies still sit in a home-dir root).
  const agentsDir = seedSkillRoot(agentsRoot(), 'fleet-sync', '---\nname: fleet-sync\n---\nmine\n');
  stubPluginStatus({
    enabled: true,
    tree: Object.assign(treeFixture(), { skills: ['delegate', 'fleet-sync'] }),
    codex: codexOutcome('noop', null, 'v1'),
  });
  const body = (await callStatus()).body;
  assert.deepEqual(body.agents.codex.shadows, [
    { name: 'delegate', source: 'legacy', path: codexDir },
    { name: 'fleet-sync', source: 'user', path: agentsDir },
  ]);
  assert.deepEqual(body.agents.claude.shadows, [], 'the codex roots are not scanned for claude');
});

test('shadows are per skill name -- a copy of one name never reports on another', async () => {
  seedSkillRoot(claudeRoot(), 'delegate', 'mine\n');
  seedSkillRoot(claudeRoot(), 'fleet-sync', bundled('claude'));
  stubPluginStatus({
    enabled: true,
    tree: Object.assign(treeFixture(), { skills: ['delegate', 'fleet-sync'] }),
    codex: null,
  });
  const shadows = (await callStatus()).body.agents.claude.shadows;
  assert.deepEqual(shadows.map((s) => s.name), ['delegate', 'fleet-sync']);
  assert.equal(shadows.find((s) => s.name === 'delegate').source, 'user');
  assert.equal(shadows.find((s) => s.name === 'fleet-sync').source, 'user', 'bundled bytes with no marker is still a foreign folder');
});

test('names outside MANAGED_SKILLS are ignored, and a skill the tree drops is not scanned', async () => {
  seedSkillRoot(claudeRoot(), 'not-a-ctm-skill', 'mine\n');
  seedSkillRoot(claudeRoot(), 'delegate', 'mine\n');
  stubPluginStatus({ enabled: true, tree: Object.assign(treeFixture(), { skills: ['fleet-sync'] }), codex: null });
  const body = (await callStatus()).body;
  assert.deepEqual(body.skills, ['fleet-sync'], 'the tree list is authoritative when present');
  assert.deepEqual(body.agents.claude.shadows, [], 'delegate is not in this tree, so its folder is not a shadow');
});

// ---- The canonical invocation, and the lane's failure -------------

test('each agent reports its canonical invocation per skill name, whatever the tree holds', async () => {
  stubPluginStatus({ enabled: true, tree: treeFixture(), codex: codexOutcome('noop', null, 'v1') });
  let body = (await callStatus()).body;
  assert.deepEqual(body.agents.claude.invocation, managedInvocations('/'));
  assert.deepEqual(body.agents.codex.invocation, managedInvocations('$'));

  // No tree yet: the fallback list is MANAGED_SKILLS, and the invocations still name the plugin's names.
  stubPluginStatus({ enabled: true, tree: null, codex: null });
  body = (await callStatus()).body;
  assert.deepEqual(body.agents.claude.invocation, managedInvocations('/'));
  assert.deepEqual(body.agents.codex.invocation, managedInvocations('$'));
});

test('a lane failure reaches the status as the failing command, its exit code and the output heads', async () => {
  const failure = { agent: 'codex', args: ['plugin', 'list'], code: 1, stdout: '', stderr: 'boom\n' };
  stubPluginStatus({
    enabled: true,
    tree: treeFixture(),
    codex: Object.assign(codexOutcome('skipped', 'codex_failed', null), { failure }),
    claudeUser: { action: 'skipped', reason: 'claude_failed', failure: { agent: 'claude', args: ['plugin', 'install', 'ctm@ctm-local'], code: 2, stdout: '', stderr: 'nope\n' } },
  });
  const body = (await callStatus()).body;
  assert.deepEqual(body.agents.codex.failure, failure);
  assert.equal(body.agents.codex.lane, 'legacy', 'a failed sync is not the plugin lane');
  assert.equal(body.agents.codex.sync.reason, 'codex_failed');
  assert.equal(body.agents.claude.failure.code, 2);
  assert.deepEqual(body.agents.claude.failure.args, ['plugin', 'install', 'ctm@ctm-local']);
});

test('an outcome with no failure object (or no outcome at all) reports failure: null', async () => {
  stubPluginStatus({ enabled: true, tree: treeFixture(), codex: codexOutcome('noop', null, 'v1') });
  const body = (await callStatus()).body;
  assert.equal(body.agents.codex.failure, null, 'a successful sync carries no failure');
  assert.equal(body.agents.claude.failure, null, 'this process has no claude lane outcome yet');
});

// ---- read-only + errors ------------------------------------------------------------------------

test('the route is read-only: it writes nothing under the scanned roots', async () => {
  seedSkillRoot(claudeRoot(), 'delegate', bundled('claude'), managedMarker(BUNDLED_VERSION));
  seedSkillRoot(agentsRoot(), 'fleet-sync', bundled('codex'));
  const before = (root) => fs.readdirSync(root, { recursive: true }).sort();
  const snapshot = [before(claudeRoot()), before(agentsRoot())];
  stubPluginStatus({ enabled: true, tree: treeFixture(), codex: codexOutcome('noop', null, 'v1') });
  await callStatus();
  assert.deepEqual([before(claudeRoot()), before(agentsRoot())], snapshot);
  assert.equal(fs.existsSync(path.join(claudeRoot(), '.ctm-managed-skills.json')), false, 'no root record is written');
});

test('a failing plugin status is a 500 { ok:false, error }, never a partial body', async () => {
  ctmPlugin.getCtmPluginStatus = () => { throw new Error('boom: plugin status exploded'); };
  try {
    const res = await callStatus();
    assert.equal(res.statusCode, 500);
    assert.equal(res.body.ok, false);
    assert.match(res.body.error, /plugin status exploded/);
  } finally {
    ctmPlugin.getCtmPluginStatus = () => pluginStatus;
  }
});

test('the ROUTE is registered through lib/api-router.js and stays out of the legacy handleApi chain', () => {
  assert.ok(listRegisteredRoutes().some((route) => route.method === 'GET' && route.spec === ROUTE), 'GET ' + ROUTE);
  const serverJsSource = require('../tests/helpers/source-slice').readLogicalSource(`${require('../../../tools/lib-repo-layout.js').projectDirs().ctm}/server.js`);
  assert.doesNotMatch(serverJsSource, /\/api\/skills\/ctm-plugin/, 'route must not also exist in the legacy chain (dual dispatch)');
});
