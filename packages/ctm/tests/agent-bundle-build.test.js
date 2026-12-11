'use strict';

/**
 * lib/agent-bundle/build.js acceptance.
 *
 * Everything runs against a fixture home in a temp dir; the real ~/.claude and
 * ~/.agents are never read or written. `env` and `homeDir` are always passed
 * explicitly (no top-level process.env mutation).
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');

const {
  buildAgentBundle: buildAgentBundleRaw,
  computeTreeHash,
  listClaudeSkillItems,
  walkItem,
  MAX_FILE_BYTES,
  // The repo-scoped lister.
  listProjectItems,
} = require('../lib/agent-bundle/build');
// The box store's own prefix list — the manifest contract an old box enforces.
const store = require('../lib/agent-bundle/store');

/**
 * `buildAgentBundle`'s ctm-plugin-tree seam,
 * stubbed out for this whole file.
 *
 * The real default is `ensureDefaultCtmPluginTree()`, which BUILDS a tree under the running install's
 * data dir — a filesystem side effect a unit test must not have, and one whose extra entries
 * (`sa`, `delegate`, `fleet-sync`) would otherwise appear in every exact-list assertion below. An
 * empty tree is the honest default here: these tests are not about the fallback. The tests below pin it
 * with their own stub, passed explicitly, and a caller that passes its own `ctmPluginTree` wins.
 */
const EMPTY_CTM_PLUGIN_TREE = { claudePluginDir: path.join(os.tmpdir(), 'ctm-plugin-tree-not-built'), skills: [] };
function buildAgentBundle(opts) {
  return buildAgentBundleRaw({ ctmPluginTree: async () => EMPTY_CTM_PLUGIN_TREE, ...opts });
}

let root;          // fixture root
let home;          // fixture $HOME
let configDir;     // <home>/.claude
let codexHome;     // fixture $CODEX_HOME
let outsideDir;    // a directory outside every skill item folder
let pluginsDir;    // fixture plugin install paths

async function write(file, content, mode) {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  await fsp.writeFile(file, content);
  if (mode != null) await fsp.chmod(file, mode);
  return file;
}

/** Build with the fixture env; targetPlatform defaults to linux (the box). */
function build(opts) {
  return buildAgentBundle({
    targetPlatform: 'linux',
    env: { CODEX_HOME: codexHome },
    homeDir: home,
    ...opts,
  });
}

function entryPaths(bundle) {
  return bundle.entries.map((entry) => entry.path);
}

function findEntry(bundle, relPath) {
  return bundle.entries.find((entry) => entry.path === relPath);
}

function heldFor(bundle, name, reason) {
  return bundle.heldBack.filter((row) => row.name === name && (!reason || row.reason === reason));
}

test.before(async () => {
  root = await fsp.mkdtemp(path.join(os.tmpdir(), 'ctm-agent-bundle-'));
  home = path.join(root, 'home');
  configDir = path.join(home, '.claude');
  codexHome = path.join(root, 'codexhome');
  outsideDir = path.join(root, 'outside');
  pluginsDir = path.join(root, 'plugins');

  // --- Claude user skills -------------------------------------------------
  await write(path.join(configDir, 'skills', 'alpha', 'SKILL.md'), '# alpha\n\nbody\n');
  await write(path.join(configDir, 'skills', 'alpha', 'notes.txt'), 'plain notes\n');
  await write(path.join(configDir, 'skills', 'alpha', 'scripts', 'run.sh'), '#!/bin/sh\necho hi\n', 0o755);

  await write(
    path.join(configDir, 'skills', 'darwin-only', 'SKILL.md'),
    '---\nname: darwin-only\nmetadata:\n  platforms: [darwin]\n---\n\nmac only\n',
  );
  await write(
    path.join(configDir, 'skills', 'dual', 'SKILL.md'),
    '---\nname: dual\nmetadata:\n  platforms: [ darwin , linux ]\n---\n\nboth\n',
  );
  await write(
    path.join(configDir, 'skills', 'listform', 'SKILL.md'),
    "---\nname: listform\nmetadata:\n  platforms:\n    - 'darwin'\n---\n\nlist form\n",
  );
  await write(
    path.join(configDir, 'skills', 'flatlist', 'SKILL.md'),
    '---\nname: flatlist\nmetadata:\n  platforms:\n  - darwin\n---\n\nlevel-with-key list form\n',
  );
  // line 12 (1-based) carries the hub home path
  await write(
    path.join(configDir, 'skills', 'homepath', 'SKILL.md'),
    [
      '---',
      'name: homepath',
      '---',
      '',
      'one',
      'two',
      'three',
      'four',
      'five',
      'six',
      'seven',
      `${home}/ws/x`,
      'nine',
      '',
    ].join('\n'),
  );
  await write(path.join(configDir, 'skills', 'synced', 'SKILL.md'), '# account-synced\n');
  // The personal
  // commands folder. One plain command, one shadowed by a skill of the same name, one nested
  // subdirectory, and the three things that must never become an item (dot name, non-.md, a symlink).
  await write(path.join(configDir, 'commands', 'telemetry.md'), 'Report the telemetry for this repo.\n');
  await write(path.join(configDir, 'commands', 'homehit.md'), ['one', 'two', `${home}/ws/telemetry-key`].join('\n') + '\n');
  await write(path.join(configDir, 'commands', 'shadowed.md'), '# shadowed by the skill of the same name\n');
  await write(path.join(configDir, 'skills', 'shadowed', 'SKILL.md'), '# the skill wins\n');
  await write(path.join(configDir, 'commands', 'sub', 'y.md'), 'nested\n');
  await write(path.join(configDir, 'commands', '.hidden.md'), 'dot names are never items\n');
  await write(path.join(configDir, 'commands', 'notes.txt'), 'only .md files are commands\n');
  await write(path.join(configDir, 'commands', 'weird name.md'), 'the stem must match COMMAND_NAME_RE\n');
  await fsp.symlink(path.join(configDir, 'commands', 'sub'), path.join(configDir, 'commands', 'linkdir'));
  await write(path.join(configDir, 'skills', 'opensource-gap-analysis.skill'), 'stray file\n');

  // dot-names inside an item are never shipped
  await write(path.join(configDir, 'skills', 'dotfiles', 'SKILL.md'), '# dotfiles\n');
  await write(path.join(configDir, 'skills', 'dotfiles', '.DS_Store'), 'junk\n');
  await write(path.join(configDir, 'skills', 'dotfiles', '.ctm-managed'), '{"sha":"x"}\n');
  await write(path.join(configDir, 'skills', 'dotfiles', '.SKILL.md.edited-1.bak'), 'edited\n');

  // symlinks: one in-root (followed), one escaping the item folder (dropped)
  await write(path.join(outsideDir, 'secret.txt'), 'outside\n');
  await write(path.join(configDir, 'skills', 'escape', 'SKILL.md'), '# escape\n');
  await write(path.join(configDir, 'skills', 'escape', 'real.txt'), 'in-root\n');
  await fsp.symlink(path.join(configDir, 'skills', 'escape', 'real.txt'), path.join(configDir, 'skills', 'escape', 'inroot-link.txt'));
  await fsp.symlink(path.join(outsideDir, 'secret.txt'), path.join(configDir, 'skills', 'escape', 'escape-link'));
  await fsp.symlink(outsideDir, path.join(configDir, 'skills', 'escape', 'escape-dir'));
  // dangling symlink must not throw
  await fsp.symlink(path.join(outsideDir, 'nope.txt'), path.join(configDir, 'skills', 'escape', 'dangling'));

  // unreadable file → whole item held back
  await write(path.join(configDir, 'skills', 'unreadable', 'SKILL.md'), '# unreadable\n');
  await write(path.join(configDir, 'skills', 'unreadable', 'secret.txt'), 'nope\n', 0o000);

  // oversized (sparse) file → item held back too_large
  await write(path.join(configDir, 'skills', 'huge', 'SKILL.md'), '# huge\n');
  const hugePath = path.join(configDir, 'skills', 'huge', 'big.bin');
  await fsp.writeFile(hugePath, '');
  await fsp.truncate(hugePath, MAX_FILE_BYTES + 1);

  // a skill whose only purpose is the determinism mutation
  await write(path.join(configDir, 'skills', 'mutate', 'SKILL.md'), '# mutate\nversion 1\n');

  // --- Claude plugins -----------------------------------------------------
  await write(
    path.join(pluginsDir, 'plug-a', '.claude-plugin', 'plugin.json'),
    JSON.stringify({ name: 'plug-a', version: '1.0.0' }, null, 2),
  );
  await write(path.join(pluginsDir, 'plug-a', 'skills', 'x', 'SKILL.md'), '# plug a skill\n');
  await write(path.join(pluginsDir, 'plug-a', 'README.md'), 'plug a readme\n');

  await write(
    path.join(pluginsDir, 'plug-b', '.claude-plugin', 'plugin.json'),
    JSON.stringify({ name: 'plug-b' }, null, 2),
  );
  await write(path.join(pluginsDir, 'plug-b', 'skills', 'y', 'SKILL.md'), '# plug b skill\n');
  await write(path.join(pluginsDir, 'plug-b', 'notes.txt'), `config at ${home}/ws/x\n`);

  await write(
    path.join(pluginsDir, 'plug-c', '.claude-plugin', 'plugin.json'),
    JSON.stringify({ name: 'plug-c' }, null, 2),
  );
  await write(path.join(pluginsDir, 'plug-c', 'skills', 'z', 'SKILL.md'), '# plug c skill\n');

  await write(
    path.join(pluginsDir, 'plug-darwin', '.claude-plugin', 'plugin.json'),
    JSON.stringify({ name: 'plug-darwin', metadata: { platforms: ['darwin'] } }, null, 2),
  );
  await write(path.join(pluginsDir, 'plug-darwin', 'skills', 'w', 'SKILL.md'), '# plug darwin skill\n');

  await write(
    path.join(configDir, 'plugins', 'installed_plugins.json'),
    JSON.stringify({
      version: 2,
      plugins: {
        'plug-a@market': [{ scope: 'user', installPath: path.join(pluginsDir, 'plug-a'), version: '1.0.0' }],
        'plug-b@market': [{ scope: 'user', installPath: path.join(pluginsDir, 'plug-b'), version: '1.0.0' }],
        'plug-c@market': [{ scope: 'user', installPath: path.join(pluginsDir, 'plug-c'), version: '1.0.0' }],
        'plug-darwin@market': [{ scope: 'user', installPath: path.join(pluginsDir, 'plug-darwin'), version: '1.0.0' }],
        'plug-missing@market': [{ scope: 'user', installPath: path.join(pluginsDir, 'does-not-exist') }],
      },
    }, null, 2),
  );
  await write(
    path.join(configDir, 'settings.json'),
    JSON.stringify({
      enabledPlugins: {
        'plug-a@market': true,
        'plug-b@market': true,
        'plug-c@market': false,
        'plug-darwin@market': true,
        'plug-missing@market': true,
      },
    }, null, 2),
  );

  // --- Codex skills -------------------------------------------------------
  await write(path.join(home, '.agents', 'skills', 'codex-alpha', 'SKILL.md'), '# codex alpha (agents)\n');
  await write(path.join(home, '.agents', 'skills', 'dup', 'SKILL.md'), '# dup from agents\n');
  await write(path.join(codexHome, 'skills', 'codex-beta', 'SKILL.md'), '# codex beta\n');
  await write(path.join(codexHome, 'skills', 'dup', 'SKILL.md'), '# dup from codex home\n');
  await write(path.join(codexHome, 'skills', '.system', 'SKILL.md'), '# system skill\n');
});

test.after(async () => {
  if (root) {
    await fsp.chmod(path.join(configDir, 'skills', 'unreadable', 'secret.txt'), 0o644).catch(() => {});
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test('computeTreeHash is order- and extra-field-independent', () => {
  const a = { path: 'x/SKILL.md', mode: 0o444, sha256: 'aa', size: 3, blobPath: '/tmp/one' };
  const b = { path: 'y/SKILL.md', mode: 0o555, sha256: 'bb', size: 4 };
  const hash1 = computeTreeHash([a, b]);
  const hash2 = computeTreeHash([b, a]);
  assert.match(hash1, /^sha256:[0-9a-f]{64}$/);
  assert.equal(hash1, hash2);
  assert.notEqual(hash1, computeTreeHash([{ ...a, sha256: 'ac' }, b]));
});

test('tree hash is stable across builds and mtime touches, changes with content', async () => {
  const first = await build();
  const second = await build();
  assert.equal(first.treeHash, second.treeHash);

  // mtime-only touch → same tree hash
  const mutateSkill = path.join(configDir, 'skills', 'mutate', 'SKILL.md');
  const future = new Date(Date.now() + 60_000);
  await fsp.utimes(mutateSkill, future, future);
  const touched = await build();
  assert.equal(touched.treeHash, first.treeHash);

  // one changed byte → different tree hash
  await fsp.appendFile(mutateSkill, 'x');
  const changed = await build();
  assert.notEqual(changed.treeHash, first.treeHash);
  assert.equal(changed.treeHash, computeTreeHash(changed.entries));
});

test('the platform filter holds back other platforms and keeps the rest', async () => {
  const bundle = await build({ targetPlatform: 'linux' });
  assert.deepEqual(heldFor(bundle, 'darwin-only', 'platform'), [
    { agent: 'claude', kind: 'skill', name: 'darwin-only', reason: 'platform', file: 'SKILL.md' },
  ]);
  assert.deepEqual(heldFor(bundle, 'listform', 'platform'), [
    { agent: 'claude', kind: 'skill', name: 'listform', reason: 'platform', file: 'SKILL.md' },
  ]);
  assert.deepEqual(heldFor(bundle, 'flatlist', 'platform'), [
    { agent: 'claude', kind: 'skill', name: 'flatlist', reason: 'platform', file: 'SKILL.md' },
  ]);
  assert.deepEqual(heldFor(bundle, 'plug-darwin@market', 'platform'), [
    {
      agent: 'claude',
      kind: 'plugin',
      name: 'plug-darwin@market',
      reason: 'platform',
      file: '.claude-plugin/plugin.json',
    },
  ]);
  assert.equal(entryPaths(bundle).some((p) => p.includes('darwin-only')), false);
  assert.equal(entryPaths(bundle).some((p) => p.includes('listform')), false);
  assert.equal(entryPaths(bundle).some((p) => p.includes('flatlist')), false);
  assert.equal(entryPaths(bundle).some((p) => p.startsWith('plugins/plug-darwin/')), false);
  // platforms that include the target, or are absent, stay in
  assert.ok(entryPaths(bundle).includes('claude/.claude/skills/dual/SKILL.md'));
  assert.ok(entryPaths(bundle).includes('claude/.claude/skills/alpha/SKILL.md'));

  const onMac = await build({ targetPlatform: 'darwin' });
  assert.equal(heldFor(onMac, 'darwin-only', 'platform').length, 0);
  assert.equal(heldFor(onMac, 'flatlist', 'platform').length, 0);
  assert.ok(entryPaths(onMac).includes('claude/.claude/skills/darwin-only/SKILL.md'));
  assert.ok(entryPaths(onMac).includes('claude/.claude/skills/flatlist/SKILL.md'));
  assert.ok(entryPaths(onMac).includes('plugins/plug-darwin/skills/w/SKILL.md'));
});

test('the hub home path holds back skills, warns for plugins', async () => {
  const bundle = await build();
  assert.deepEqual(heldFor(bundle, 'homepath', 'hub_home_path'), [
    {
      agent: 'claude',
      kind: 'skill',
      name: 'homepath',
      reason: 'hub_home_path',
      file: 'SKILL.md',
      line: 12,
    },
  ]);
  assert.equal(entryPaths(bundle).some((p) => p.includes('homepath/')), false);

  // the same text inside a plugin is a warning only — the plugin still ships
  assert.deepEqual(bundle.warnings, [
    {
      kind: 'plugin',
      name: 'plug-b@market',
      reason: 'hub_home_path',
      file: 'notes.txt',
      line: 1,
    },
  ]);
  assert.ok(entryPaths(bundle).includes('plugins/plug-b/skills/y/SKILL.md'));
  assert.ok(bundle.items.some((item) => item.kind === 'plugin' && item.name === 'plug-b@market'));

  // the hub home prefix is not a platform reason: the platform reason wins when both apply
  const darwinOnlyText = await fsp.readFile(path.join(configDir, 'skills', 'darwin-only', 'SKILL.md'), 'utf8');
  assert.equal(darwinOnlyText.includes(home), false);
});

test('synced, dot-files, stray files and escaping symlinks are absent from entries', async () => {
  const bundle = await build();
  const paths = entryPaths(bundle);
  assert.equal(paths.some((p) => p.includes('synced/')), false);
  assert.equal(paths.some((p) => p.includes('.DS_Store')), false);
  assert.equal(paths.some((p) => p.includes('.ctm-managed')), false);
  assert.equal(paths.some((p) => p.includes('.edited-1.bak')), false);
  assert.equal(paths.some((p) => p.includes('opensource-gap-analysis.skill')), false);
  assert.equal(paths.some((p) => p.includes('escape-link')), false);
  assert.equal(paths.some((p) => p.includes('escape-dir')), false);
  assert.equal(paths.some((p) => p.includes('dangling')), false);
  // in-root symlinks are followed and stored as regular files
  assert.ok(paths.includes('claude/.claude/skills/escape/inroot-link.txt'));
  assert.ok(paths.includes('claude/.claude/skills/escape/real.txt'));
  // entry paths are POSIX, relative, and never traverse upwards
  for (const p of paths) {
    assert.equal(p.startsWith('/'), false, p);
    assert.equal(p.includes('..'), false, p);
    assert.equal(p.includes('\\'), false, p);
  }
});

test('plugin selection: enabled true included, false and excludePlugins excluded', async () => {
  const bundle = await build();
  const pluginNames = bundle.items.filter((item) => item.kind === 'plugin').map((item) => item.name).sort();
  assert.deepEqual(pluginNames, ['plug-a@market', 'plug-b@market']);
  assert.ok(entryPaths(bundle).includes('plugins/plug-a/skills/x/SKILL.md'));
  assert.ok(entryPaths(bundle).includes('plugins/plug-a/README.md'));
  assert.equal(entryPaths(bundle).some((p) => p.startsWith('plugins/plug-c/')), false);
  // enabled but no installPath dir → unreadable
  assert.deepEqual(heldFor(bundle, 'plug-missing@market', 'unreadable'), [
    { agent: 'claude', kind: 'plugin', name: 'plug-missing@market', reason: 'unreadable' },
  ]);

  const excluded = await build({ excludePlugins: ['plug-a@market'] });
  assert.equal(entryPaths(excluded).some((p) => p.startsWith('plugins/plug-a/')), false);
  assert.equal(excluded.items.some((item) => item.name === 'plug-a@market'), false);
  assert.ok(entryPaths(excluded).includes('plugins/plug-b/skills/y/SKILL.md'));
});

test('codex skills: both roots, .system excluded, .agents wins name collisions', async () => {
  const bundle = await build();
  const codexItems = bundle.items.filter((item) => item.agent === 'codex').map((item) => item.name).sort();
  assert.deepEqual(codexItems, ['codex-alpha', 'codex-beta', 'dup']);
  assert.ok(entryPaths(bundle).includes('codex/codex-alpha/SKILL.md'));
  assert.ok(entryPaths(bundle).includes('codex/codex-beta/SKILL.md'));
  assert.equal(entryPaths(bundle).some((p) => p.includes('.system')), false);

  const agentsDup = await fsp.readFile(path.join(home, '.agents', 'skills', 'dup', 'SKILL.md'));
  const expected = crypto.createHash('sha256').update(agentsDup).digest('hex');
  assert.equal(findEntry(bundle, 'codex/dup/SKILL.md').sha256, expected);

  // no CODEX_HOME → <homeDir>/.codex/skills
  const noEnv = await build({ env: {} });
  assert.ok(entryPaths(noEnv).includes('codex/codex-alpha/SKILL.md'));
  assert.equal(entryPaths(noEnv).some((p) => p.includes('codex-beta')), false);
});

test('modes: executable files 0555, plain files 0444', async () => {
  const bundle = await build();
  assert.equal(findEntry(bundle, 'claude/.claude/skills/alpha/scripts/run.sh').mode, 0o555);
  assert.equal(findEntry(bundle, 'claude/.claude/skills/alpha/notes.txt').mode, 0o444);
  assert.equal(findEntry(bundle, 'claude/.claude/skills/alpha/SKILL.md').mode, 0o444);
});

test('limits and read failures hold back the item, never throw', async () => {
  const bundle = await build();
  assert.deepEqual(heldFor(bundle, 'huge', 'too_large'), [
    { agent: 'claude', kind: 'skill', name: 'huge', reason: 'too_large', file: 'big.bin' },
  ]);
  assert.equal(entryPaths(bundle).some((p) => p.includes('huge/')), false);
  assert.deepEqual(heldFor(bundle, 'unreadable', 'unreadable'), [
    { agent: 'claude', kind: 'skill', name: 'unreadable', reason: 'unreadable', file: 'secret.txt' },
  ]);
  assert.equal(entryPaths(bundle).some((p) => p.includes('unreadable/')), false);
});

test('item hashes and blob map are consistent with the entries', async () => {
  const bundle = await build();
  for (const item of bundle.items) {
    assert.match(item.itemHash, /^sha256:[0-9a-f]{64}$/);
  }
  const alpha = bundle.items.find((item) => item.kind === 'skill' && item.name === 'alpha');
  const alphaEntries = bundle.entries.filter((entry) => entry.path.startsWith('claude/.claude/skills/alpha/'));
  assert.equal(alpha.itemHash, computeTreeHash(alphaEntries.map((entry) => ({
    path: entry.path.slice('claude/.claude/skills/alpha/'.length),
    mode: entry.mode,
    sha256: entry.sha256,
    size: entry.size,
  }))));

  for (const entry of bundle.entries) {
    assert.ok(bundle.blobsByHash.has(entry.sha256), entry.path);
    const abs = bundle.blobsByHash.get(entry.sha256);
    const buffer = await fsp.readFile(abs);
    assert.equal(crypto.createHash('sha256').update(buffer).digest('hex'), entry.sha256);
    assert.equal(buffer.length, entry.size);
  }
  assert.equal(bundle.schema, 1);
  assert.equal(bundle.treeHash, computeTreeHash(bundle.entries));
});

test('an in-root symlink to an ancestor directory is walked once, never looped', async () => {
  const loopHome = path.join(root, 'loop-home');
  const skill = path.join(loopHome, '.claude', 'skills', 'looper');
  await write(path.join(skill, 'SKILL.md'), '---\nname: looper\n---\nbody\n');
  await write(path.join(skill, 'a', 'file.txt'), 'x\n');
  await fsp.symlink('..', path.join(skill, 'a', 'loop'));
  const bundle = await buildAgentBundle({ targetPlatform: 'linux', env: {}, homeDir: loopHome });
  assert.deepEqual(entryPaths(bundle).sort(), [
    'claude/.claude/skills/looper/SKILL.md',
    'claude/.claude/skills/looper/a/file.txt',
  ]);
});

test('two enabled plugins sharing a name before @ ship the first id and hold the other back', async () => {
  const dupHome = path.join(root, 'dup-home');
  const dupConfig = path.join(dupHome, '.claude');
  const installA = path.join(root, 'dup-install', 'a');
  const installB = path.join(root, 'dup-install', 'b');
  await write(path.join(installA, 'README.md'), 'a\n');
  await write(path.join(installB, 'README.md'), 'b\n');
  await write(path.join(dupConfig, 'plugins', 'installed_plugins.json'), JSON.stringify({
    version: 2,
    plugins: {
      'core@alpha': [{ scope: 'user', installPath: installA }],
      'core@beta': [{ scope: 'user', installPath: installB }],
    },
  }));
  await write(path.join(dupConfig, 'settings.json'), JSON.stringify({
    enabledPlugins: { 'core@beta': true, 'core@alpha': true },
  }));
  const bundle = await buildAgentBundle({ targetPlatform: 'linux', env: {}, homeDir: dupHome });
  assert.deepEqual(bundle.items.map((item) => item.name), ['core@alpha']);
  assert.equal(findEntry(bundle, 'plugins/core/README.md').sha256, crypto.createHash('sha256').update('a\n').digest('hex'));
  assert.deepEqual(heldFor(bundle, 'core@beta'), [
    { agent: 'claude', kind: 'plugin', name: 'core@beta', reason: 'name_collision' },
  ]);
});

// ---------------------------------------------------------------------------------------------------
// The
// stat-first build cache. Everything below counts REAL `fs.promises.readFile` calls through a patch on
// the module object build.js requires, so an accidental read cannot hide behind a stub.
// ---------------------------------------------------------------------------------------------------

/** Run `fn` with `fsp.readFile` recording every path it is asked for; always restores the original. */
async function withReadSpy(calls, fn) {
  const original = fsp.readFile;
  fsp.readFile = async (...args) => {
    calls.push(String(args[0]));
    return original(...args);
  };
  try {
    return await fn();
  } finally {
    fsp.readFile = original;
  }
}

/** The realpath form of every read the spy recorded. */
async function realPathsOf(calls) {
  return Promise.all(calls.map((target) => fsp.realpath(target).catch(() => target)));
}

/**
 * The exact files `buildAgentBundle` walks for this fixture home — the unit of caching. Collected
 * through the builder's OWN `walkItem`, so "a walked file" here cannot drift from what the build
 * considers one.
 */
async function walkedRealPaths(itemRoots) {
  const paths = new Set();
  for (const rootDir of itemRoots) {
    const realRoot = await fsp.realpath(rootDir);
    const walked = await walkItem(realRoot);
    for (const file of walked.files || []) paths.add(file.realAbs);
  }
  return paths;
}

/**
 * A fixture home for the cache tests: one skill whose SKILL.md carries the hub home path on line 3,
 * one plugin whose notes.txt carries it on line 2, and a "plain" skill with text, executable and
 * binary files (so a cached build must answer for all three kinds).
 */
async function makeCacheFixture(label) {
  const cacheHome = path.join(root, `${label}-home`);
  const config = path.join(cacheHome, '.claude');
  const pluginDir = path.join(root, `${label}-plugin`);

  await write(
    path.join(config, 'skills', 'maphit', 'SKILL.md'),
    ['---', 'name: maphit', '---', `see ${cacheHome}/ws/x`, ''].join('\n'),
  );
  await write(path.join(config, 'skills', 'plain', 'SKILL.md'), '---\nname: plain\n---\n\nplain body\n');
  const plainNotes = path.join(config, 'skills', 'plain', 'notes.txt');
  await write(plainNotes, 'first line\nsecond line\n');
  await write(path.join(config, 'skills', 'plain', 'scripts', 'run.sh'), '#!/bin/sh\necho hi\n', 0o755);
  await write(path.join(config, 'skills', 'plain', 'blob.bin'), Buffer.from([0x01, 0x00, 0x02, 0x03]));

  await write(path.join(pluginDir, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'plughit' }));
  await write(path.join(pluginDir, 'README.md'), 'plugin readme\n');
  const pluginNotes = path.join(pluginDir, 'notes.txt');
  await write(pluginNotes, ['plain', `config at ${cacheHome}/ws`, ''].join('\n'));

  await write(path.join(config, 'plugins', 'installed_plugins.json'), JSON.stringify({
    version: 2,
    plugins: { 'plughit@market': [{ scope: 'user', installPath: pluginDir }] },
  }));
  await write(path.join(config, 'settings.json'), JSON.stringify({ enabledPlugins: { 'plughit@market': true } }));

  return {
    cacheHome,
    config,
    pluginDir,
    pluginNotes,
    plainNotes,
    // The item roots the builder walks for this home: two Claude skills and one enabled plugin.
    itemRoots: [
      path.join(config, 'skills', 'maphit'),
      path.join(config, 'skills', 'plain'),
      pluginDir,
    ],
    // The platform probe (`platformsForItem`) reads each item's declaration file on EVERY build.
    // That read is deliberately OUTSIDE the per-file cache (the cache is the walked-file loop), so
    // the tests below name it instead of pretending it is not there.
    platformFiles: [
      path.join(config, 'skills', 'maphit', 'SKILL.md'),
      path.join(config, 'skills', 'plain', 'SKILL.md'),
      path.join(pluginDir, '.claude-plugin', 'plugin.json'),
    ],
  };
}

test('a second build of an unchanged tree re-reads no tree file, and is byte-identical', async () => {
  const { cacheHome, itemRoots, platformFiles } = await makeCacheFixture('cache-unchanged');
  const buildOpts = { targetPlatform: 'linux', env: {}, homeDir: cacheHome };
  const walked = await walkedRealPaths(itemRoots);
  const platforms = new Set(await realPathsOf(platformFiles));
  assert.ok(walked.size >= 4, `the fixture really has walked files (${walked.size})`);

  const coldCalls = [];
  const cold = await withReadSpy(coldCalls, () => buildAgentBundle(buildOpts));
  const coldWalkedReads = (await realPathsOf(coldCalls)).filter((target) => walked.has(target));
  assert.ok(coldWalkedReads.length > 0, 'the cold build really reads the tree (else the warm assertion is vacuous)');

  const warmCalls = [];
  const warm = await withReadSpy(warmCalls, () => buildAgentBundle(buildOpts));
  const warmReads = await realPathsOf(warmCalls);
  const warmWalkedReads = warmReads.filter((target) => walked.has(target));
  // The warm build re-reads NO walked file — every tree file's bytes, text/binary verdict and
  // hit line came from the stat-first cache. The only reads left are the bounded metadata set: the
  // Platform declarations (named above) and the two hub plugin-config files.
  assert.deepEqual(
    warmWalkedReads.filter((target) => !platforms.has(target)),
    [],
    `the warm build re-read ${warmWalkedReads.join(', ')}`,
  );
  assert.deepEqual(
    [...new Set(warmWalkedReads)].sort(),
    [...walked].filter((target) => platforms.has(target)).sort(),
    'the only walked files touched again are the per-item platform probes',
  );
  assert.ok(
    warmReads.length < coldCalls.length,
    `the warm build reads fewer files than the cold one (${warmReads.length} < ${coldCalls.length})`,
  );

  // …and the result is byte-identical: the tree hash, the entry list, the refusals and the warnings.
  assert.deepEqual(
    { treeHash: warm.treeHash, entries: warm.entries, heldBack: warm.heldBack, warnings: warm.warnings },
    { treeHash: cold.treeHash, entries: cold.entries, heldBack: cold.heldBack, warnings: cold.warnings },
  );
  assert.equal(warm.treeHash, computeTreeHash(warm.entries));
});

test('a touched file is re-read alone; the verdicts are identical cold and cached', async () => {
  const { cacheHome, plainNotes, itemRoots, platformFiles } = await makeCacheFixture('cache-touched');
  const buildOpts = { targetPlatform: 'linux', env: {}, homeDir: cacheHome };
  const walked = await walkedRealPaths(itemRoots);
  const platforms = new Set(await realPathsOf(platformFiles));

  const cold = await buildAgentBundle(buildOpts);
  // The verdicts, named explicitly: the skill text with the hub home path is held back, and the
  // plugin that carries it is warned about instead.
  assert.deepEqual(heldFor(cold, 'maphit', 'hub_home_path'), [
    { agent: 'claude', kind: 'skill', name: 'maphit', reason: 'hub_home_path', file: 'SKILL.md', line: 4 },
  ]);
  assert.deepEqual(cold.warnings, [
    { kind: 'plugin', name: 'plughit@market', reason: 'hub_home_path', file: 'notes.txt', line: 2 },
  ]);

  // A cached build answers both from the cache — same rows, no file text re-decoded.
  const warm = await buildAgentBundle(buildOpts);
  assert.deepEqual(heldFor(warm, 'maphit', 'hub_home_path'), heldFor(cold, 'maphit', 'hub_home_path'));
  assert.deepEqual(warm.warnings, cold.warnings);
  assert.equal(warm.treeHash, cold.treeHash);

  // One new mtime → exactly that file is read again, and nothing else (the platform probes aside).
  const future = new Date(Date.now() + 60_000);
  await fsp.utimes(plainNotes, future, future);
  const calls = [];
  const touched = await withReadSpy(calls, () => buildAgentBundle(buildOpts));
  const walkedReads = (await realPathsOf(calls))
    .filter((target) => walked.has(target) && !platforms.has(target));
  assert.deepEqual(walkedReads, [await fsp.realpath(plainNotes)], 'only the touched file is re-read');
  assert.equal(touched.treeHash, cold.treeHash, 'an mtime-only touch never changes the tree hash');

  // A content change is a re-read AND a new hash (the cache is keyed on size+mtime, never believed
  // over the bytes it just read).
  await fsp.writeFile(plainNotes, 'first line changed\nsecond line\n');
  const changed = await buildAgentBundle(buildOpts);
  assert.notEqual(changed.treeHash, cold.treeHash);
});

// ------------------------------------------------------------------
// With the plugin lane on, CTM's skills reach Claude Code from the BOX's own release (a plugin skill,
// `/ctm:<name>`); a hub copy of the same name would hold the bare name over it (measured), so the
// bundle must not carry one. The flag off is exactly today's listing.
//
// The drop is now conditioned on the BOX
// too — `ctmPluginEnabled() && boxHasCtmPlugin` — so these two tests pass `boxHasCtmPlugin: true` for
// the drop case. A box that does NOT advertise the plugin keeps its hub copy (it is then the
// fallback's dedupe key, not a shadow).

/** Force CTM_SKILLS_PLUGIN for one test -- never at module scope. Returns the restore fn. */
function setPluginFlag(value) {
  const previous = process.env.CTM_SKILLS_PLUGIN;
  if (value === undefined) delete process.env.CTM_SKILLS_PLUGIN;
  else process.env.CTM_SKILLS_PLUGIN = value;
  return () => {
    if (previous === undefined) delete process.env.CTM_SKILLS_PLUGIN;
    else process.env.CTM_SKILLS_PLUGIN = previous;
  };
}

test('the lane on drops every CTM-managed Claude skill; CTM_SKILLS_PLUGIN=0 restores today\'s listing', async (t) => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'ctm-bundle-managed-'));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  const fixtureHome = path.join(dir, 'home');
  // The managed name is `sa` now; the pre-rename `super-agent` is kept in the drop set as a
  // LEGACY name, so a hub copy of either must not ship over the box's own plugin skill.
  // `fleet-sync` left the plugin's
  // name list -- it ships from this tools repo -- and joins the LEGACY names, so it stays in the drop
  // set and a stale hub copy of it still cannot land on a box.
  const managed = ['delegate', 'sa'];
  const legacy = ['super-agent', 'fleet-sync'];
  for (const name of [...managed, ...legacy, 'tl-commit']) {
    await write(path.join(fixtureHome, '.claude', 'skills', name, 'SKILL.md'), `# ${name}\n`);
  }
  const skillsDir = path.join(fixtureHome, '.claude');
  const restore = setPluginFlag(undefined); // the default: the lane is on
  try {
    assert.deepEqual((await listClaudeSkillItems(skillsDir, { skipPluginManaged: true })).map((item) => item.name), ['tl-commit']);
    // The box-side inventory/transfer call the lister without the option and still see managed copies.
    assert.deepEqual((await listClaudeSkillItems(skillsDir)).map((item) => item.name), ['delegate', 'fleet-sync', 'sa', 'super-agent', 'tl-commit']);
    const on = await build({ homeDir: fixtureHome, env: {}, boxHasCtmPlugin: true });
    for (const name of [...managed, ...legacy]) {
      assert.ok(!entryPaths(on).includes(`claude/.claude/skills/${name}/SKILL.md`), `${name} is not shipped`);
    }
    assert.ok(entryPaths(on).includes('claude/.claude/skills/tl-commit/SKILL.md'), 'a user skill still ships');

    setPluginFlag('0');
    const off = await build({ homeDir: fixtureHome, env: {}, boxHasCtmPlugin: true });
    assert.ok(entryPaths(off).includes('claude/.claude/skills/delegate/SKILL.md'), 'today\'s behaviour with the lane off');
  } finally {
    restore();
  }
});

test('a hub COMMAND of a plugin-managed name is dropped on the lane too; CTM_SKILLS_PLUGIN=0 ships it', async (t) => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'ctm-bundle-managed-cmd-'));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  const fixtureHome = path.join(dir, 'home');
  // A command ships as `skills/<n>/SKILL.md`, so its bare name holds over a plugin skill of the same
  // name exactly like a hub SKILL copy would — `delegate` is managed, `super-agent` is the legacy
  // managed name, and `tl-commit` is an ordinary hub command that must keep shipping.
  await write(path.join(fixtureHome, '.claude', 'commands', 'delegate.md'), '# hub copy of a managed command\n');
  await write(path.join(fixtureHome, '.claude', 'commands', 'super-agent.md'), '# hub copy of the legacy managed name\n');
  await write(path.join(fixtureHome, '.claude', 'commands', 'tl-commit.md'), '# an ordinary hub command\n');
  const restore = setPluginFlag(undefined); // the default: the lane is on
  try {
    const on = await build({ homeDir: fixtureHome, env: {}, boxHasCtmPlugin: true });
    assert.deepEqual(
      on.items.filter((item) => item.kind === 'command').map((item) => item.name),
      ['tl-commit'],
      'the managed names are dropped, the ordinary one ships',
    );
    for (const name of ['delegate', 'super-agent']) {
      assert.ok(!entryPaths(on).includes(`claude/.claude/skills/${name}/SKILL.md`), `${name} is not shipped`);
    }
    assert.ok(entryPaths(on).includes('claude/.claude/skills/tl-commit/SKILL.md'), 'an ordinary command still ships');

    setPluginFlag('0');
    const off = await build({ homeDir: fixtureHome, env: {}, boxHasCtmPlugin: true });
    assert.deepEqual(
      off.items.filter((item) => item.kind === 'command').map((item) => item.name).sort(),
      ['delegate', 'super-agent', 'tl-commit'],
      'today\'s listing with the lane off',
    );
  } finally {
    restore();
  }
});

// ---------------------------------------------------------------------------------------------------
// The hub/box plugin skew.
//
// A box whose CTM predates the ctm-plugin release launches leads with no `--plugin-dir` and answers
// `ctmPlugin:false`, so the hub must ship its OWN plugin-tree skills inside the bundle; the drop
// of the managed names applies only to a box that says it has the plugin. Before this, such a box got
// neither copy and `/sa` was `Unknown command`.
// ---------------------------------------------------------------------------------------------------

/** A stub ctm plugin tree: `<dir>/claude/skills/<name>/SKILL.md`, exactly the real layout, plus the
 *  `skills` name list `ensureDefaultCtmPluginTree` returns. */
async function stubPluginTree(dir, bytesByName) {
  const claudePluginDir = path.join(dir, 'claude');
  for (const [name, bytes] of Object.entries(bytesByName)) {
    await write(path.join(claudePluginDir, 'skills', name, 'SKILL.md'), bytes);
  }
  return { claudePluginDir, skills: Object.keys(bytesByName) };
}

/** A fixture home with one ordinary user skill, so "the build still works" is always assertable. */
async function skewHome(label, skillNames = ['tl-commit']) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), `ctm-bundle-${label}-`));
  const fixtureHome = path.join(dir, 'home');
  for (const name of skillNames) {
    await write(path.join(fixtureHome, '.claude', 'skills', name, 'SKILL.md'), `# ${name}\n`);
  }
  return { dir, fixtureHome };
}

test('a box without the ctm plugin receives the hub plugin tree\'s skills, byte-identical', async (t) => {
  const { dir, fixtureHome } = await skewHome('skew-notree');
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  const tree = await stubPluginTree(path.join(dir, 'tree'), {
    sa: '---\nname: sa\n---\nthe hub sa skill\n',
    delegate: '---\nname: delegate\n---\nthe hub delegate skill\n',
  });
  const restore = setPluginFlag(undefined); // the hub's lane is ON
  try {
    const bundle = await build({
      homeDir: fixtureHome, env: {}, boxHasCtmPlugin: false, ctmPluginTree: async () => tree,
    });
    for (const name of ['sa', 'delegate']) {
      const entry = findEntry(bundle, `claude/.claude/skills/${name}/SKILL.md`);
      assert.ok(entry, `${name} reaches a box whose release has no ctm plugin`);
      const bytes = await fsp.readFile(path.join(tree.claudePluginDir, 'skills', name, 'SKILL.md'));
      assert.equal(entry.sha256, crypto.createHash('sha256').update(bytes).digest('hex'), `${name} ships the tree's exact bytes`);
      assert.equal(entry.size, bytes.length);
      assert.equal(entry.mode, 0o444);
    }
    assert.ok(entryPaths(bundle).includes('claude/.claude/skills/tl-commit/SKILL.md'), 'the ordinary user skill is unaffected');
  } finally {
    restore();
  }
});

test('a hub copy of a managed name is never duplicated by the fallback', async (t) => {
  // The fallback keys off names already listed, so a hub `~/.claude/skills/delegate` (a pre-plugin-lane
  // leftover) is one entry, not two — a second entry for one path would corrupt the manifest.
  const { dir, fixtureHome } = await skewHome('skew-dedupe', ['delegate']);
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  const tree = await stubPluginTree(path.join(dir, 'tree'), { delegate: 'the tree delegate\n' });
  const restore = setPluginFlag(undefined);
  try {
    const bundle = await build({
      homeDir: fixtureHome, env: {}, boxHasCtmPlugin: false, ctmPluginTree: async () => tree,
    });
    assert.equal(
      entryPaths(bundle).filter((p) => p === 'claude/.claude/skills/delegate/SKILL.md').length,
      1,
      'one entry for the path',
    );
  } finally {
    restore();
  }
});

test('a box WITH the ctm plugin gets neither the hub plugin skills nor a hub managed copy', async (t) => {
  const { dir, fixtureHome } = await skewHome('skew-hasplugin', ['delegate', 'tl-commit']);
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  let treeBuilt = 0;
  const tree = await stubPluginTree(path.join(dir, 'tree'), { sa: 'sa\n', delegate: 'delegate\n', 'fleet-sync': 'fleet-sync\n' });
  const restore = setPluginFlag(undefined); // the hub's lane is ON
  try {
    const bundle = await build({
      homeDir: fixtureHome,
      env: {},
      boxHasCtmPlugin: true,
      ctmPluginTree: async () => {
        treeBuilt += 1;
        return tree;
      },
    });
    for (const name of ['sa', 'delegate', 'fleet-sync']) {
      assert.ok(!entryPaths(bundle).includes(`claude/.claude/skills/${name}/SKILL.md`), `${name} is not shipped`);
    }
    assert.equal(treeBuilt, 0, 'the hub tree is not even built for a box that has its own plugin');
    assert.ok(entryPaths(bundle).includes('claude/.claude/skills/tl-commit/SKILL.md'), 'an ordinary user skill still ships');
  } finally {
    restore();
  }
});

test('with CTM_SKILLS_PLUGIN=0 no plugin-tree items are added and nothing is dropped', async (t) => {
  const { dir, fixtureHome } = await skewHome('skew-flagoff', ['delegate', 'tl-commit']);
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  let treeBuilt = 0;
  const tree = await stubPluginTree(path.join(dir, 'tree'), { sa: 'sa\n', delegate: 'delegate\n' });
  const restore = setPluginFlag('0'); // the hub's own lane is OFF
  try {
    const bundle = await build({
      homeDir: fixtureHome,
      env: {},
      boxHasCtmPlugin: false,
      ctmPluginTree: async () => {
        treeBuilt += 1;
        return tree;
      },
    });
    assert.equal(treeBuilt, 0, 'the fallback belongs to the plugin lane, so it is off with it');
    const entry = findEntry(bundle, 'claude/.claude/skills/delegate/SKILL.md');
    assert.ok(entry, 'the hub copy ships — the pre-plugin behaviour');
    assert.equal(
      entry.sha256,
      crypto.createHash('sha256').update(await fsp.readFile(path.join(fixtureHome, '.claude', 'skills', 'delegate', 'SKILL.md'))).digest('hex'),
      'the HUB copy, not the tree one',
    );
    assert.ok(!entryPaths(bundle).includes('claude/.claude/skills/sa/SKILL.md'), 'no plugin-tree item is added');
  } finally {
    restore();
  }
});

test('a plugin tree that rejects never fails the build, and is reported', async (t) => {
  const { dir, fixtureHome } = await skewHome('skew-throw');
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => { warnings.push(args.map(String).join(' ')); };
  const restore = setPluginFlag(undefined); // the hub's lane is ON
  try {
    const bundle = await build({
      homeDir: fixtureHome,
      env: {},
      boxHasCtmPlugin: false,
      ctmPluginTree: async () => { throw new Error('ctm-plugin: templates are unreadable'); },
    });
    assert.ok(entryPaths(bundle).includes('claude/.claude/skills/tl-commit/SKILL.md'), 'the other skills are still present');
    assert.equal(warnings.length, 1, 'the failure is reported once');
    assert.match(warnings[0], /ctm plugin tree unavailable/);
    assert.match(warnings[0], /templates are unreadable/);
  } finally {
    console.warn = originalWarn;
    restore();
  }
});

// ---------------------------------------------------------------------------------------------------
//
// hub slash commands as skill-form entries, and repo-scoped items.
// ---------------------------------------------------------------------------------------------------

/** The three prefixes every ALREADY-DEPLOYED box accepts (store.js PATH_PREFIXES before this change). */
const LEGACY_PREFIXES = ['claude/.claude/skills/', 'plugins/', 'codex/'];

test('a personal command ships as skills/<n>/SKILL.md, byte-identical, frontmatter or not', async () => {
  const bundle = await build();
  const source = path.join(configDir, 'commands', 'telemetry.md');
  const bytes = await fsp.readFile(source);
  const entry = findEntry(bundle, 'claude/.claude/skills/telemetry/SKILL.md');
  assert.ok(entry, `the command is a skill-form entry: ${JSON.stringify(entryPaths(bundle).filter((p) => p.includes('telemetry')))}`);
  assert.equal(entry.sha256, crypto.createHash('sha256').update(bytes).digest('hex'), 'the command file\'s EXACT bytes');
  assert.equal(entry.size, bytes.length);
  assert.equal(entry.mode, 0o444);
  assert.equal(
    (await fsp.readFile(bundle.blobsByHash.get(entry.sha256), 'utf8')),
    bytes.toString('utf8'),
    'the text is never rewritten',
  );
  // Only `telemetry` is an accepted command: the shadowed, nested and home-path ones are held back.
  assert.deepEqual(
    bundle.items.filter((item) => item.kind === 'command').map((item) => item.name),
    ['telemetry'],
  );
  assert.match(bundle.items.find((item) => item.kind === 'command').itemHash, /^sha256:[0-9a-f]{64}$/);
});

test('a skill of the same name wins; the command is held back shadowed_by_skill', async () => {
  const bundle = await build();
  assert.deepEqual(heldFor(bundle, 'shadowed', 'shadowed_by_skill'), [
    { agent: 'claude', kind: 'command', name: 'shadowed', reason: 'shadowed_by_skill' },
  ]);
  assert.ok(entryPaths(bundle).includes('claude/.claude/skills/shadowed/SKILL.md'), 'the skill still ships');
  assert.equal(
    entryPaths(bundle).filter((p) => p === 'claude/.claude/skills/shadowed/SKILL.md').length,
    1,
    'exactly one entry claims the name',
  );
});

test('a subdirectory is held back nested_command; dot names, non-.md and symlinks are ignored', async () => {
  const bundle = await build();
  assert.deepEqual(heldFor(bundle, 'sub', 'nested_command'), [
    { agent: 'claude', kind: 'command', name: 'sub', reason: 'nested_command' },
  ]);
  const paths = entryPaths(bundle);
  for (const ignored of ['.hidden', 'notes', 'linkdir', 'weird name', 'sub']) {
    assert.equal(
      paths.some((p) => p.startsWith(`claude/.claude/skills/${ignored}/`)),
      false,
      `${ignored} is never an entry`,
    );
  }
});

test('CTM_AGENT_BUNDLE_COMMANDS=0 is byte-identical to a hub with no commands/ folder', async () => {
  const off = await build({ env: { CODEX_HOME: codexHome, CTM_AGENT_BUNDLE_COMMANDS: '0' } });
  const commandsDir = path.join(configDir, 'commands');
  const moved = path.join(root, 'commands-moved-away');
  await fsp.rename(commandsDir, moved);
  let noDir;
  try {
    noDir = await build();
  } finally {
    await fsp.rename(moved, commandsDir);
  }
  assert.equal(off.treeHash, noDir.treeHash);
  assert.deepEqual(off.entries, noDir.entries);
  assert.equal(off.items.some((item) => item.kind === 'command'), false);
});

test('a command carrying the hub home path is held back by the SAME lint', async () => {
  const bundle = await build();
  assert.deepEqual(heldFor(bundle, 'homehit', 'hub_home_path'), [
    { agent: 'claude', kind: 'command', name: 'homehit', reason: 'hub_home_path', file: 'SKILL.md', line: 3 },
  ]);
  assert.equal(entryPaths(bundle).some((p) => p.includes('homehit')), false);
});

test('every entry a command produces passes the UNCHANGED legacy three-prefix check', async () => {
  const bundle = await build();
  const commandEntries = bundle.entries.filter((entry) => entry.path.startsWith('claude/.claude/skills/telemetry/'));
  assert.equal(commandEntries.length, 1);
  for (const entry of bundle.entries) {
    assert.ok(
      LEGACY_PREFIXES.some((prefix) => entry.path.startsWith(prefix)),
      `${entry.path} passes the legacy store's own prefix check`,
    );
  }
  // The store's REAL validator agrees (it is what a deployed box runs before it writes anything).
  assert.deepEqual(
    store.PATH_PREFIXES.slice(0, LEGACY_PREFIXES.length),
    LEGACY_PREFIXES,
    'the legacy prefixes are still the first three the box accepts',
  );
});

// --- repo-scoped items ------------------------------------------------------------

/**
 * Unit tier: no subprocess. A repo is a `.git` DIRECTORY plus an entry in this tracked-set registry, and
 * `fakeGit` answers `git -C <repo> ls-files -z -- …` from it through the builder's injected execFile seam.
 * A `.git` that is a plain FILE (the "broken" fixture) answers like real git does for a garbage gitfile: an
 * error. Real `git` is exercised by tests-integration/agent-bundle-commands-roundtrip.test.js.
 */
const trackedByRepo = new Map();

async function gitInit(dir) {
  await fsp.mkdir(path.join(dir, '.git'), { recursive: true });
  trackedByRepo.set(dir, []);
}

/** Record EXACTLY `paths` as tracked — every file under each named path, as `git add` would. */
async function gitCommitPaths(dir, paths) {
  const tracked = trackedByRepo.get(dir) || [];
  for (const rel of paths) {
    const abs = path.join(dir, rel);
    const stat = await fsp.stat(abs);
    if (!stat.isDirectory()) { tracked.push(rel); continue; }
    for (const name of await fsp.readdir(abs, { recursive: true })) {
      if ((await fsp.stat(path.join(abs, name))).isFile()) tracked.push(`${rel}/${name}`);
    }
  }
  trackedByRepo.set(dir, tracked);
}

function fakeGit(file, args, opts, callback) {
  const repo = args[1];
  if (file !== 'git' || args[0] !== '-C' || !trackedByRepo.has(repo)) {
    callback(Object.assign(new Error(`fatal: not a git repository: ${repo}`), { code: 128 }));
    return;
  }
  callback(null, trackedByRepo.get(repo).map((entry) => `${entry}\0`).join(''));
}
const PROJECT_SCAN = Object.freeze({ execFileImpl: fakeGit });

/** One fixture home with every candidate shape the rules name. */
async function makeProjectFixture(label) {
  const projectHome = path.join(root, label);
  // $HOME/ws/r — a real repo. `k` is TRACKED (git already delivers it to every box); `t` is not.
  const repo = path.join(projectHome, 'ws', 'r');
  await write(path.join(repo, '.claude', 'skills', 'k', 'SKILL.md'), '# tracked repo skill\n');
  await write(path.join(repo, '.claude', 'commands', 't.md'), 'untracked repo command\n');
  await gitInit(repo);
  await gitCommitPaths(repo, ['.claude/skills/k']);
  // $HOME/ws/other — a second repo, one untracked command, no tracked file at all.
  const other = path.join(projectHome, 'ws', 'other');
  await write(path.join(other, '.claude', 'commands', 'o.md'), 'other repo command\n');
  await gitInit(other);
  // $HOME/ws/shadow — an untracked command AND an untracked skill with the same name.
  const shadow = path.join(projectHome, 'ws', 'shadow');
  await write(path.join(shadow, '.claude', 'commands', 'dup.md'), 'shadowed repo command\n');
  await write(path.join(shadow, '.claude', 'skills', 'dup', 'SKILL.md'), '# shadowing repo skill\n');
  await gitInit(shadow);
  // A repo nested under another repo's own .claude/ (a linked worktree): never a candidate.
  const worktree = path.join(repo, '.claude', 'worktrees', 'w');
  await write(path.join(worktree, '.claude', 'commands', 'w.md'), 'worktree command\n');
  await gitInit(worktree);
  // Depth 3 ($HOME/a/b/c): never a candidate.
  const deep = path.join(projectHome, 'a', 'b', 'c');
  await write(path.join(deep, '.claude', 'commands', 'deep.md'), 'too deep\n');
  await gitInit(deep);
  // A `.claude/commands` with no `.git` entry at all: not a repo.
  await write(path.join(projectHome, 'plain', '.claude', 'commands', 'p.md'), 'no repo here\n');
  // A `.git` git cannot read: the WHOLE repo is held back, never guessed at.
  const broken = path.join(projectHome, 'ws', 'broken');
  await write(path.join(broken, '.claude', 'commands', 'b.md'), 'broken repo\n');
  await write(path.join(broken, '.git'), 'this is not a gitfile\n');
  return { projectHome, repo, other, shadow, broken };
}

test('only the UNTRACKED items of a repo ship, under projects/<repo>/.claude/skills/', async () => {
  const { projectHome } = await makeProjectFixture('repo-a');
  const bundle = await buildAgentBundle({ targetPlatform: 'linux', env: {}, homeDir: projectHome, includeProjects: true, projectScan: PROJECT_SCAN });
  assert.deepEqual(
    entryPaths(bundle).filter((p) => p.startsWith('projects/ws/r/')),
    ['projects/ws/r/.claude/skills/t/SKILL.md'],
    'a repo command is the same skill-form entry, and the tracked skill is git\'s to deliver',
  );
  const source = await fsp.readFile(path.join(projectHome, 'ws', 'r', '.claude', 'commands', 't.md'));
  assert.equal(
    findEntry(bundle, 'projects/ws/r/.claude/skills/t/SKILL.md').sha256,
    crypto.createHash('sha256').update(source).digest('hex'),
  );
  // A repo item is identified by its repo too — the name alone would collide across repos.
  assert.deepEqual(
    bundle.items.filter((item) => item.kind === 'project-command').map((item) => [item.projectRel, item.name]).sort(),
    [['ws/other', 'o'], ['ws/r', 't']],
    'the shadowed `ws/shadow` command is NOT an accepted item',
  );
  assert.equal(bundle.items.some((item) => item.name === 'k'), false, 'the tracked repo skill is not an item');
  // The other repos still ship, each under its own home-relative path.
  assert.deepEqual(
    entryPaths(bundle).filter((p) => p.startsWith('projects/ws/other/')),
    ['projects/ws/other/.claude/skills/o/SKILL.md'],
  );
  // Per repo: `ws/shadow` has both, so the SKILL wins and the command is held back.
  assert.deepEqual(heldFor(bundle, 'dup', 'shadowed_by_skill'), [
    { agent: 'claude', kind: 'project-command', name: 'dup', reason: 'shadowed_by_skill' },
  ]);
  assert.ok(entryPaths(bundle).includes('projects/ws/shadow/.claude/skills/dup/SKILL.md'));
});

test('a repo under another repo\'s .claude/, a depth-3 repo and a non-repo are not candidates', async () => {
  const { projectHome } = await makeProjectFixture('repo-b');
  const bundle = await buildAgentBundle({ targetPlatform: 'linux', env: {}, homeDir: projectHome, includeProjects: true, projectScan: PROJECT_SCAN });
  const paths = entryPaths(bundle);
  for (const ignored of ['worktrees', '/deep.md', '/p.md', '/w.md', 'projects/a/', 'projects/plain/']) {
    assert.equal(paths.some((p) => p.includes(ignored)), false, `${ignored} is never shipped`);
  }
  // The candidates ARE there — so the assertions above are not vacuous.
  assert.ok(paths.includes('projects/ws/r/.claude/skills/t/SKILL.md'));
  assert.ok(paths.includes('projects/ws/other/.claude/skills/o/SKILL.md'));

  // …and the whole subtree is opt-in: a build that was never told this box accepts
  // `projects/` carries no project entry at all, while every other entry is unchanged.
  const withoutProjects = await buildAgentBundle({ targetPlatform: 'linux', env: {}, homeDir: projectHome });
  assert.equal(entryPaths(withoutProjects).some((p) => p.startsWith('projects/')), false);
  const off = await buildAgentBundle({
    targetPlatform: 'linux',
    env: { CTM_AGENT_BUNDLE_PROJECT_SKILLS: '0' },
    homeDir: projectHome,
    includeProjects: true,
    projectScan: PROJECT_SCAN,
  });
  assert.equal(entryPaths(off).some((p) => p.startsWith('projects/')), false, 'the flag turns the lane off too');
});

test('a repo whose git call fails is held back git_unavailable, and the others still ship', async () => {
  const { projectHome, repo } = await makeProjectFixture('repo-c');
  const bundle = await buildAgentBundle({ targetPlatform: 'linux', env: {}, homeDir: projectHome, includeProjects: true, projectScan: PROJECT_SCAN });
  assert.deepEqual(heldFor(bundle, 'ws/broken', 'git_unavailable'), [
    { agent: 'claude', kind: 'project', name: 'ws/broken', reason: 'git_unavailable' },
  ]);
  assert.ok(entryPaths(bundle).includes('projects/ws/r/.claude/skills/t/SKILL.md'), 'the other repos still ship');

  // The same rule through the INJECTED execFile seam: one repo fails, the rest are unaffected.
  const items = await listProjectItems(projectHome, {
    execFileImpl: (file, args, opts, callback) => {
      if (args[1] === repo) {
        callback(Object.assign(new Error('spawn failed'), { code: 'EACCES' }));
        return;
      }
      fakeGit(file, args, opts, callback);
    },
  });
  assert.deepEqual(
    items.filter((item) => item.reason).map((item) => [item.kind, item.name, item.reason]),
    [['project', 'ws/broken', 'git_unavailable'], ['project', 'ws/r', 'git_unavailable']],
  );
  assert.deepEqual(
    items.filter((item) => !item.reason && item.kind === 'project-command').map((item) => [item.projectRel, item.name]).sort(),
    [['ws/other', 'o'], ['ws/shadow', 'dup']],
  );
});

test('an unreadable candidate directory is not a candidate, and never fails the build', async (t) => {
  if (typeof process.getuid === 'function' && process.getuid() === 0) {
    t.skip('running as root: mode 000 does not deny root, so the unreadable-directory path cannot be exercised');
    return;
  }
  // macOS TCC answers EPERM for a protected folder under $HOME (~/Library/Mail, ~/Pictures/Photos
  // Library, …) and answers EACCES for a plain `chmod 000`; both land on the same
  // UNREADABLE_DIR_CODES branch (`EPERM` cannot be produced by a fixture, chmod 000 can). Before that
  // fix, ONE such folder aborted `listProjectItems` — and with it the WHOLE build, so no box got a
  // bundle at all — which is exactly what the two shapes below reproduce.
  const projectHome = path.join(root, 'repo-d');
  const repo = path.join(projectHome, 'ws', 'r');
  await write(path.join(repo, '.claude', 'commands', 't.md'), 'untracked repo command\n');
  await gitInit(repo);
  // Depth 1: the readdir of the candidate itself is refused (the walk must skip it and carry on).
  const secret = path.join(projectHome, 'secret');
  await write(path.join(secret, '.claude', 'commands', 's.md'), 'unreachable\n');
  await gitInit(secret);
  // Depth 2: the readdir succeeds, but the `.git` lstat INSIDE the candidate is refused.
  const deepSecret = path.join(projectHome, 'ws', 'deep');
  await write(path.join(deepSecret, '.claude', 'commands', 'd.md'), 'unreachable\n');
  await gitInit(deepSecret);

  await fsp.chmod(secret, 0o000);
  await fsp.chmod(deepSecret, 0o000);
  try {
    const bundle = await buildAgentBundle({ targetPlatform: 'linux', env: {}, homeDir: projectHome, includeProjects: true, projectScan: PROJECT_SCAN });
    const paths = entryPaths(bundle);
    // The readable repo is unaffected — the assertion below is not vacuous.
    assert.deepEqual(paths.filter((p) => p.startsWith('projects/')), ['projects/ws/r/.claude/skills/t/SKILL.md']);
    assert.deepEqual(
      bundle.items.filter((item) => item.kind === 'project-command').map((item) => [item.projectRel, item.name]),
      [['ws/r', 't']],
    );
    for (const ignored of ['secret', '/deep/']) {
      assert.equal(paths.some((p) => p.includes(ignored)), false, `${ignored} is never shipped`);
    }
    // Not even a held-back row: an unreadable directory was never a candidate, so there is nothing to
    // report — the same treatment a directory that does not exist gets.
    assert.deepEqual(bundle.heldBack.filter((row) => row.kind === 'project'), []);

    // …and the same through the injected-execFile seam the builder itself uses.
    const items = await listProjectItems(projectHome, PROJECT_SCAN);
    assert.deepEqual(items.map((item) => [item.kind, item.name]).sort(), [['project-command', 't']]);
  } finally {
    // Restore before after(): a mode-000 directory cannot be walked, so the fixture cleanup would fail.
    await fsp.chmod(secret, 0o755).catch(() => {});
    await fsp.chmod(deepSecret, 0o755).catch(() => {});
  }
});

// ---------------------------------------------------------------------------------------------------
// The hub's Claude skill home
// (`<configDir>/skills`) is EMPTY on a fresh box — the user skills live in the shared
// Codex/agents home (`<homeDir>/.agents/skills`). The hub's Claude side must be the union of both
// roots, so a hub with an empty config skills dir still ships `claude/.claude/skills/design-doc/...`.
// Before the fix, `listHubClaudeItems` read `<configDir>/skills` alone and emitted nothing.
// ---------------------------------------------------------------------------------------------------

test('the hub Claude side unions <configDir>/skills with <homeDir>/.agents/skills', async (t) => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'ctm-bundle-agents-union-'));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  const fixtureHome = path.join(dir, 'home');

  // The shape under test: `<configDir>/skills` is ABSENT, the shared agents home carries the user skill.
  await write(path.join(fixtureHome, '.agents', 'skills', 'design-doc', 'SKILL.md'), '---\nname: design-doc\n---\n\nbody\n');

  const bundle = await build({ homeDir: fixtureHome, env: {}, boxHasCtmPlugin: true });
  assert.ok(
    entryPaths(bundle).includes('claude/.claude/skills/design-doc/SKILL.md'),
    `design-doc from the shared agents home ships: ${JSON.stringify(entryPaths(bundle))}`,
  );

  // The Codex side is unchanged — the same item still rides `codex/`.
  assert.ok(entryPaths(bundle).includes('codex/design-doc/SKILL.md'));
  // …and a name is never emitted twice for one Claude entry path.
  assert.equal(
    entryPaths(bundle).filter((p) => p === 'claude/.claude/skills/design-doc/SKILL.md').length,
    1,
  );
});

test('<configDir>/skills WINS a name collision with the shared agents home', async (t) => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'ctm-bundle-agents-collision-'));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  const fixtureHome = path.join(dir, 'home');

  // Same name in both roots with DIFFERENT bytes: the configDir copy is the one that ships.
  const configBody = '---\nname: design-doc\n---\n\nconfig-dir copy\n';
  await write(path.join(fixtureHome, '.claude', 'skills', 'design-doc', 'SKILL.md'), configBody);
  await write(path.join(fixtureHome, '.agents', 'skills', 'design-doc', 'SKILL.md'), '---\nname: design-doc\n---\n\nagents copy\n');
  // A second name only in the agents home still ships (the union is real, not a fallback-to-one).
  await write(path.join(fixtureHome, '.agents', 'skills', 'agents-only', 'SKILL.md'), '---\nname: agents-only\n---\n\nx\n');

  const bundle = await build({ homeDir: fixtureHome, env: {}, boxHasCtmPlugin: true });
  const paths = entryPaths(bundle);
  assert.equal(paths.filter((p) => p === 'claude/.claude/skills/design-doc/SKILL.md').length, 1, 'one entry per name');
  assert.ok(paths.includes('claude/.claude/skills/agents-only/SKILL.md'), 'the agents-only skill still ships');
  const expectedSha = crypto.createHash('sha256').update(configBody).digest('hex');
  assert.equal(findEntry(bundle, 'claude/.claude/skills/design-doc/SKILL.md').sha256, expectedSha, 'configDir wins');
});

test('a plugin-managed name is dropped from BOTH roots on the managed lane', async (t) => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'ctm-bundle-agents-managed-'));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  const fixtureHome = path.join(dir, 'home');
  // `delegate` is a managed name; it lives only in the shared agents home here.
  await write(path.join(fixtureHome, '.agents', 'skills', 'delegate', 'SKILL.md'), '# agents delegate\n');
  await write(path.join(fixtureHome, '.agents', 'skills', 'tl-commit', 'SKILL.md'), '# ordinary agents skill\n');
  const restore = setPluginFlag(undefined); // the lane is on
  try {
    const on = await build({ homeDir: fixtureHome, env: {}, boxHasCtmPlugin: true });
    assert.ok(!entryPaths(on).includes('claude/.claude/skills/delegate/SKILL.md'), 'the managed name is dropped from the agents home');
    assert.ok(entryPaths(on).includes('claude/.claude/skills/tl-commit/SKILL.md'), 'the ordinary agents skill still ships');

    setPluginFlag('0');
    const off = await build({ homeDir: fixtureHome, env: {}, boxHasCtmPlugin: true });
    assert.ok(entryPaths(off).includes('claude/.claude/skills/delegate/SKILL.md'), 'with the lane off it ships again');
  } finally {
    restore();
  }
});
