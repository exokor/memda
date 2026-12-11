'use strict';
const S = require('../state');
const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');



function harness(syncResult) {
  const calls = { sync: [], log: [], report: [], broadcast: 0 };
  const sync = async (args) => { calls.sync.push(args); return typeof syncResult === 'function' ? syncResult(args) : syncResult; };
  return {
    calls,
    opts: {
      isPrimary: true,
      sync,
      log: (line) => calls.log.push(line),
      report: (scope, err) => calls.report.push({ scope, err }),
      broadcast: () => { calls.broadcast += 1; },
      // Every case below is about the sync step, so the plugin step (which would materialise a
      // real tree and add its own log line) is switched off. The plugin-step cases inject their own
      // `ctmPlugin` and are at the bottom of this file.
      ctmPlugin: null,
    },
  };
}

/** Force CTM_SKILLS_PLUGIN for one test; returns the restore fn (never at module scope). */
function setPluginFlag(value) {
  const previous = process.env.CTM_SKILLS_PLUGIN;
  if (value === undefined) delete process.env.CTM_SKILLS_PLUGIN;
  else process.env.CTM_SKILLS_PLUGIN = value;
  return () => {
    if (previous === undefined) delete process.env.CTM_SKILLS_PLUGIN;
    else process.env.CTM_SKILLS_PLUGIN = previous;
  };
}

function resumeShadowBody() {
  const start = S.server.indexOf('function _resumeShadowAfterBoot');
  assert.ok(start >= 0, '_resumeShadowAfterBoot not found');
  const bodyStart = S.server.indexOf('{', start);
  let depth = 0;
  for (let i = bodyStart; i < S.server.length; i++) {
    if (S.server[i] === '{') depth++;
    else if (S.server[i] === '}') {
      depth--;
      if (depth === 0) return S.server.slice(bodyStart, i + 1);
    }
  }
  assert.fail('could not find matching close brace for _resumeShadowAfterBoot');
  return '';
}

// ---- The plugin-tree step -----
// The step runs through the injected `ctmPlugin` dependency, so nothing here touches a real data dir.

function pluginStub(overrides = {}) {
  const calls = { ensure: [], gc: [], writeMarketplace: [], syncCodex: [], writeClaudeMarketplace: [], syncClaudeUser: [] };
  const stub = {
    calls,
    // Renamed `super-agent` to `sa`
    // Put `fleet-sync` back -- its body drives the CTM install's own `land` CLI over the machine-local
    // repo list (`land sync --fleet`), so it is no longer tools-repo-only.
    ensure: async (args) => { calls.ensure.push(args); return { sha12: 'abc123abc123', skills: ['delegate', 'fleet-sync', 'sa'], codexPluginDir: '/tmp/tree/codex', claudePluginDir: '/tmp/tree/claude' }; },
    gc: async (args) => { calls.gc.push(args); return { removed: [] }; },
    writeMarketplace: async (args) => { calls.writeMarketplace.push(args); return { marketplaceDir: '/tmp/ctm-plugin-test-data-dir/ctm-plugin/marketplace' }; },
    syncCodex: async (args) => { calls.syncCodex.push(args); return { action: 'noop', reason: null, installedVersion: '7.7.7+abc123abc123' }; },
    // The Claude USER-scope twin of the Codex lane. Its outcome is what gates the Claude
    // legacy-copy sweep, so a stub that omits these two collaborators (or answers `skipped`) sweeps
    // nothing for claude.
    writeClaudeMarketplace: async (args) => { calls.writeClaudeMarketplace.push(args); return { marketplaceDir: '/tmp/ctm-plugin-test-data-dir/ctm-plugin/claude-marketplace' }; },
    syncClaudeUser: async (args) => { calls.syncClaudeUser.push(args); return { action: 'noop', reason: null, installedVersion: '7.7.7+abc123abc123' }; },
    enabled: () => true,
    dataDir: '/tmp/ctm-plugin-test-data-dir',
    packageVersion: '7.7.7',
    ...overrides,
  };
  return stub;
}

// ---- The legacy-copy sweep
// The sweep runs through the injected plugin (`retire` + `setRetired`), so nothing here can touch a
// real ~/.claude or ~/.codex; the stubs above carry no `retire` at all, which is exactly
// how a harness that only exercises the tree step keeps its previous behaviour.

function retireSpy(rows = {
  claude: [{ name: 'delegate', retired: true, to: '/tmp/ctm-retired/delegate-1', skipped: null, error: null }],
  codex: [],
}) {
  const calls = { retire: [], setRetired: [] };
  return {
    calls,
    retire: async (args) => { calls.retire.push(args); return rows[args.agent] || []; },
    setRetired: (value) => { calls.setRetired.push(value); },
  };
}

/** Every file below `root`, as relPath -> mtimeMs. */
async function mtimes(root) {
  const out = new Map();
  async function walk(dir, prefix) {
    const entries = await fsp.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(full, rel);
      else out.set(rel, (await fsp.stat(full)).mtimeMs);
    }
  }
  await walk(root, '');
  return out;
}

function frontmatterName(text) {
  const block = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  assert.ok(block, 'SKILL.md starts with a YAML frontmatter block');
  const line = /^name:[ \t]*(.+?)[ \t]*$/m.exec(block[1]);
  assert.ok(line, 'frontmatter carries a name:');
  return line[1];
}

// ---- The Codex marketplace + version-gated install --------
//
// Every codex invocation is a SCRIPTED stub here, driven by the stdout shapes of a Codex CLI:
// `plugin marketplace list` prints a `MARKETPLACE  ROOT` header then `<name>  <root>`
// rows; `plugin list` prints `No marketplace plugins found.` or `ctm@ctm-local  installed, enabled
// <version> <source>`. A REAL `codex` listing is a manual check, noted at the bottom of this block.

/** A runCodex/runCli stub driven by an ordered script; records every argv (and options) it was handed. */
function scriptedCli(bin, steps) {
  const calls = [];
  const opts = [];
  const queue = steps.slice();
  const runner = async (args, options) => {
    calls.push(args);
    opts.push(options);
    if (!queue.length) throw new Error(`unexpected ${bin} call: ${bin} ${args.join(' ')}`);
    return queue.shift();
  };
  runner.calls = calls;
  runner.opts = opts;
  runner.remaining = () => queue.length;
  return runner;
}

/** `plugin marketplace list` stdout for the given [name, root] rows (header included). */
function marketplaceList(...rows) {
  return S.ok(`MARKETPLACE  ROOT\n${rows.map(([name, root]) => `${name}  ${root}`).join('\n')}\n`);
}

/** The CLI's own cache dir for one plugin version -- the lane's installed-ness fact. */
async function cacheSkillsDir(codexHome, version) {
  const dir = path.join(codexHome, 'plugins', 'cache', 'ctm-local', 'ctm', version, 'skills');
  await fsp.mkdir(dir, { recursive: true });
  return dir;
}

/** A scratch CODEX_HOME that exists (so writeAllowed resolves it) inside `dir`. */
async function scratchCodexHome(dir) {
  const home = path.join(dir, 'codex-home');
  await fsp.mkdir(home, { recursive: true });
  return home;
}

/** A fresh marketplace/data dir + its tree, for one case. */
async function skillsFixture(t, packageVersion = '9.9.9') {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'ctm-plugin-codex-'));
  S.cleanup.push(dir);
  const tree = await S.ctmPlugin.ensureCtmPluginTree({ dataDir: dir, packageVersion, templatesRoot: S.fixtureRoot });
  const marketplaceDir = path.join(dir, 'ctm-plugin', 'marketplace');
  const codexHome = await scratchCodexHome(dir);
  return { dir, tree, marketplaceDir, codexHome };
}

// A REAL codex listing (ctm:<skill> after syncCodexCtmPlugin) is a manual check, not a unit test: the
// hermetic runner shims `codex`, and a real CLI spawn belongs to no unit tier. It passed against Codex 0.167
// with a scratch CODEX_HOME (report only; the probe commands are a manual step).

// ---- The Claude USER-scope marketplace + install ------------------------
//
// Every `claude` invocation is a SCRIPTED stub here, driven by the stdout shapes measured on Claude Code
// 2.1.319 and re-measured on 2.1.322: both list subcommands answer
// `--json` on STDOUT only; `plugin marketplace list
// --json` prints `[{"name":"ctm-local","source":"directory","path":"<dir>",…}]` and `plugin list --json`
// prints `[{"id":"ctm@ctm-local","version":"1.0.0+aaa","scope":"user","enabled":true,…}]` (`[]` for an
// empty answer). 2.1.322 adds two facts these cases encode: `enabled` is `false` when the
// `enabledPlugins` key is missing, and `plugin update` refuses a source that resolves through a
// symlink out of the marketplace dir -- which is why the marketplace now ships a real
// `plugins/ctm-<sha12>` directory and why `marketplace add` runs on EVERY pass, not only
// when the listing lacks `ctm-local`. No test here ever spawns a real `claude`.

/** `plugin marketplace list --json` stdout for the given [name, path] rows. */
function claudeMarketplaceList(...rows) {
  return S.ok(`${JSON.stringify(rows.map(([name, p]) => ({ name, source: 'directory', path: p, installLocation: p })))}\n`);
}

/** `plugin list --json` stdout for the given entries (omit the array for "nothing installed"). */
function claudePluginList(entries = []) {
  return S.ok(`${JSON.stringify(entries)}\n`);
}

/** The user-scope row the CLI prints for a plugin installed at `version`. */
function claudeInstalledRow(id, version) {
  return { id, version, scope: 'user', enabled: true, folderVersion: version };
}

/** A fresh data dir + tree + its Claude marketplace dir + a scratch CLAUDE_CONFIG_DIR, for one case. */
async function pluginFixture(packageVersion = '9.9.9') {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'ctm-plugin-claude-'));
  S.cleanup.push(dir);
  const tree = await S.ctmPlugin.ensureCtmPluginTree({ dataDir: dir, packageVersion, templatesRoot: S.fixtureRoot });
  const { marketplaceDir } = await S.ctmPlugin.writeClaudeMarketplace({ dataDir: dir, tree });
  const configDir = path.join(dir, 'claude-config');
  await fsp.mkdir(configDir, { recursive: true });
  return { dir, tree, marketplaceDir, configDir };
}
exports.harness = harness;
exports.setPluginFlag = setPluginFlag;
exports.resumeShadowBody = resumeShadowBody;
exports.pluginStub = pluginStub;
exports.retireSpy = retireSpy;
exports.mtimes = mtimes;
exports.frontmatterName = frontmatterName;
exports.scriptedCli = scriptedCli;
exports.marketplaceList = marketplaceList;
exports.cacheSkillsDir = cacheSkillsDir;
exports.scratchCodexHome = scratchCodexHome;
exports.skillsFixture = skillsFixture;
exports.claudeMarketplaceList = claudeMarketplaceList;
exports.claudePluginList = claudePluginList;
exports.claudeInstalledRow = claudeInstalledRow;
exports.pluginFixture = pluginFixture;
