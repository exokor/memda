'use strict';

// The agent-bundle directories where they are RESOLVED, and the trust they pre-register.
//
// Claude Code 2.1.326 gates EVERY `--add-dir` value behind its own "Adding a new
// directory … Is this a directory you created or one you trust?" startup prompt unless the user config
// already records `projects[<dir>].hasTrustDialogAccepted`. CTM's bundle `--add-dir` pairs are inserted
// at SPAWN time (lib/agent-bundle/spawn.js#applyAgentBundleToSpawn), i.e. AFTER the launch plan's own
// trust step (lib/launch-plan-worker.js#runClaudeTrustStep) has read the plan argv, so the plan worker
// never sees them and a fresh machine's bundle dirs stayed unrecorded → every interactive launch stopped
// on the prompt → the session was quarantined as an unstartable resume.
//
//   a resolved bundle pre-trusts `<tree>/claude` and EVERY `<tree>/projects/<root>` in ONE
//            `ensureClaudeFoldersTrust` call, and the bundle is returned untouched
//   that call throwing, or the writer reporting its own in-band `error`, reports
//            `agent-bundle-trust-failed` and STILL returns the bundle (a trust write never fails a
//            launch); a successful write with `added` reports `agent-bundle-trusted`
//   no bundle (no record, or a recorded hub whose tree is gone, or an empty treeDir) leaves
//            the trust seam uncalled
//   with the REAL writer the rows land in a temp `$CLAUDE_CONFIG_DIR/.claude.json`; a dir
//            that does not exist is skipped and the real user config is never the target
//
// Test hygiene: every test injects its own `ctmPlugin` double (so nothing builds a real plugin tree)
// and every real-writer test points the writer at a throwaway directory — `env`/`homeDir` are ALWAYS
// passed explicitly, so no test can reach the ambient `~/.claude.json` (lib/claude-folder-trust.js
// refuses a launch under test that resolves to it, and no test here omits both).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { resolveSpawnBundleForSession } = require('../lib/agent-bundle/spawn');

/** Every resolve awaits the ctm plugin tree build; injected so the real module never runs. */
const CTM_PLUGIN_DOUBLE = Object.freeze({
  ctmPluginEnabled: () => true,
  ensureDefaultCtmPluginTree: async () => ({ claudePluginDir: path.join(path.sep, 'x', 'claude') }),
});

const TREE_DIR = path.join(path.sep, 'memda', 'data', 'agent-bundles', 'trees', 'b'.repeat(64));
const CLAUDE_DIR = path.join(TREE_DIR, 'claude');

const roots = [];
function makeRoot(prefix = 'ctm-bundle-trust-') {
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

/* ------------------------------------------------------------------------------------------------
 * The seam: one call, the whole directory list, and never a blocked launch.
 * ---------------------------------------------------------------------------------------------- */

test('a resolved bundle pre-trusts <tree>/claude and every projects/<root> in one call', async () => {
  const bundle = {
    treeDir: TREE_DIR,
    treeHash: `sha256:${'b'.repeat(64)}`,
    hubPeerId: 'hub-example',
    projectRoots: ['ws/project', 'ws/x'],
  };
  const calls = [];
  const reported = [];
  const resolved = await resolveSpawnBundleForSession('sess-trust-ok', {
    ctmPlugin: CTM_PLUGIN_DOUBLE,
    store: { resolveSpawnBundle: async () => bundle },
    ensureTrust: async (o) => { calls.push(o); return { added: true, keys: [`${TREE_DIR}/claude`] }; },
    report: (event, details) => reported.push([event, details]),
  });

  assert.equal(resolved, bundle, 'the bundle is returned untouched');
  assert.equal(calls.length, 1, 'exactly ONE trust call for the whole bundle (one lock, one write)');
  assert.deepEqual(calls[0].dirs, [
    CLAUDE_DIR,
    path.join(TREE_DIR, 'projects', 'ws/project'),
    path.join(TREE_DIR, 'projects', 'ws/x'),
  ], 'every root is trusted, in manifest order — not only the cwd-matched ones');
  assert.equal(calls[0].homeDir, os.homedir(), 'homeDir defaults to the box home');
  assert.equal(calls[0].env, process.env, 'env defaults to the process env');
  assert.deepEqual(reported, [['agent-bundle-trusted', { keys: 1 }]], 'the write is reported, with its key count');
});

test('a throwing ensureTrust reports agent-bundle-trust-failed and still returns the bundle', async () => {
  const bundle = { treeDir: TREE_DIR, treeHash: `sha256:${'b'.repeat(64)}`, hubPeerId: 'hub-example' };
  const calls = [];
  const reported = [];
  const resolved = await resolveSpawnBundleForSession('sess-trust-throws', {
    ctmPlugin: CTM_PLUGIN_DOUBLE,
    store: { resolveSpawnBundle: async () => bundle },
    ensureTrust: async (o) => { calls.push(o); throw new Error('EACCES: cannot write the client config'); },
    report: (event, details) => reported.push([event, details]),
  });

  assert.equal(resolved, bundle, 'a failed trust write never fails the launch');
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].dirs, [CLAUDE_DIR], 'a bundle with no projectRoots trusts only <tree>/claude');
  assert.equal(reported.length, 1, JSON.stringify(reported));
  assert.equal(reported[0][0], 'agent-bundle-trust-failed');
  assert.match(reported[0][1].message, /EACCES/);
});

test('the writer`s own in-band error is reported the same way; `added:true` reports trusted', async () => {
  const bundle = { treeDir: TREE_DIR, treeHash: `sha256:${'b'.repeat(64)}`, hubPeerId: 'hub-example' };

  // lib/claude-folder-trust.js catches its own failures and returns them as `error` (never throws).
  const failed = [];
  const stillReturned = await resolveSpawnBundleForSession('sess-trust-inband', {
    ctmPlugin: CTM_PLUGIN_DOUBLE,
    store: { resolveSpawnBundle: async () => bundle },
    ensureTrust: async () => ({ added: false, keys: [], skipped: [], configPath: null, error: 'CLIENT_CONFIG_CONFLICT' }),
    report: (event, details) => failed.push([event, details]),
  });
  assert.equal(stillReturned, bundle);
  assert.deepEqual(failed, [['agent-bundle-trust-failed', { message: 'CLIENT_CONFIG_CONFLICT' }]]);

  // Nothing added (every dir missing / already trusted) says nothing at all — no noise, no lie.
  const quiet = [];
  await resolveSpawnBundleForSession('sess-trust-noop', {
    ctmPlugin: CTM_PLUGIN_DOUBLE,
    store: { resolveSpawnBundle: async () => bundle },
    ensureTrust: async () => ({ added: false, alreadyTrusted: true, keys: [], skipped: [], configPath: null }),
    report: (event, details) => quiet.push([event, details]),
  });
  assert.deepEqual(quiet, [], 'an already-trusted launch is not an event');
});

/* ------------------------------------------------------------------------------------------------
 * No bundle, no trust call.
 * ---------------------------------------------------------------------------------------------- */

test('no bundle resolves → the trust seam is never called', async () => {
  let calls = 0;
  const ensureTrust = async () => { calls += 1; return { added: true, keys: ['x'] }; };

  // (a) a local create: no hub record at all.
  const local = [];
  const localSession = await resolveSpawnBundleForSession('sess-trust-local', {
    ctmPlugin: CTM_PLUGIN_DOUBLE,
    store: { resolveSpawnBundle: async () => null, sessionHubRecord: async () => null },
    ensureTrust,
    report: (event, details) => local.push([event, details]),
  });
  assert.equal(localSession, null);
  assert.deepEqual(local, [], 'a session no hub ever created has nothing to trust');

  // (b) a hub created it but the tree is gone.
  const missing = [];
  const gone = await resolveSpawnBundleForSession('sess-trust-gone', {
    ctmPlugin: CTM_PLUGIN_DOUBLE,
    store: { resolveSpawnBundle: async () => null, sessionHubRecord: async () => ({ hubPeerId: 'hub-example' }) },
    ensureTrust,
    report: (event, details) => missing.push([event, details]),
  });
  assert.equal(gone, null);
  assert.deepEqual(missing.map(([event]) => event), ['agent-bundle-missing']);

  // (c) a store that throws never reaches the trust step either.
  const threw = await resolveSpawnBundleForSession('sess-trust-threw', {
    ctmPlugin: CTM_PLUGIN_DOUBLE,
    store: { resolveSpawnBundle: async () => { throw new Error('EIO: torn record'); } },
    ensureTrust,
    report: () => {},
  });
  assert.equal(threw, null);

  assert.equal(calls, 0, 'no directory list, no trust write');
});

test('a bundle without a treeDir (or with non-string roots) trusts only what exists', async () => {
  const calls = [];
  const ensureTrust = async (o) => { calls.push(o); return { added: false, keys: [], skipped: [], configPath: null }; };

  const noTree = await resolveSpawnBundleForSession('sess-trust-notree', {
    ctmPlugin: CTM_PLUGIN_DOUBLE,
    store: { resolveSpawnBundle: async () => ({ treeHash: 'sha256:x', hubPeerId: 'hub-example' }) },
    ensureTrust,
    report: () => {},
  });
  assert.equal(noTree.treeDir, undefined);
  assert.equal(calls.length, 0, 'a bundle with no tree has no directory to trust');

  for (const treeDir of ['', null, undefined]) {
    calls.length = 0;
    await resolveSpawnBundleForSession('sess-trust-empty-tree', {
      ctmPlugin: CTM_PLUGIN_DOUBLE,
      store: { resolveSpawnBundle: async () => ({ treeDir, treeHash: 'sha256:x', hubPeerId: 'hub-example', projectRoots: ['ws/project'] }) },
      ensureTrust,
      report: () => {},
    });
    assert.equal(calls.length, 0, `treeDir ${JSON.stringify(treeDir)} is not a directory`);
  }

  // A malformed root is dropped rather than turned into `<tree>/projects/undefined`.
  calls.length = 0;
  await resolveSpawnBundleForSession('sess-trust-bad-roots', {
    ctmPlugin: CTM_PLUGIN_DOUBLE,
    store: {
      resolveSpawnBundle: async () => ({
        treeDir: TREE_DIR, treeHash: 'sha256:x', hubPeerId: 'hub-example',
        projectRoots: ['ws/project', '', null, 42, undefined],
      }),
    },
    ensureTrust,
    report: () => {},
  });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].dirs, [CLAUDE_DIR, path.join(TREE_DIR, 'projects', 'ws/project')]);
});

/* ------------------------------------------------------------------------------------------------
 * The real writer, pointed at a throwaway config (never the real ~/.claude.json).
 * ---------------------------------------------------------------------------------------------- */

test('the real writer records rows for the bundle dirs in a temp $CLAUDE_CONFIG_DIR', async () => {
  const home = makeRoot('ctm-bundle-trust-home-');
  const configDir = makeRoot('ctm-bundle-trust-conf-');
  const tree = makeDir(makeRoot('ctm-bundle-trust-tree-'), 'tree');
  const claudeDir = makeDir(tree, 'claude');
  const toolsDir = makeDir(path.join(tree, 'projects'), 'ws/project');
  const configPath = path.join(configDir, '.claude.json');

  const bundle = {
    treeDir: tree,
    treeHash: `sha256:${'c'.repeat(64)}`,
    hubPeerId: 'hub-example',
    projectRoots: ['ws/project', 'ws/not-pushed'],
  };
  const reported = [];
  const resolved = await resolveSpawnBundleForSession('sess-trust-real', {
    ctmPlugin: CTM_PLUGIN_DOUBLE,
    store: { resolveSpawnBundle: async () => bundle },
    homeDir: home,
    env: { HOME: home, CLAUDE_CONFIG_DIR: configDir },
    report: (event, details) => reported.push([event, details]),
  });

  assert.equal(resolved, bundle, 'the real path returns the bundle too');
  const config = readConfig(configPath);
  for (const dir of [claudeDir, toolsDir]) {
    assert.equal(config.projects[dir].hasTrustDialogAccepted, true, `${dir} (literal) is trusted`);
    assert.equal(config.projects[fs.realpathSync(dir)].hasTrustDialogAccepted, true, `${dir} (realpath) is trusted`);
  }
  assert.equal(config.projects[path.join(tree, 'projects', 'ws', 'not-pushed')], undefined,
    'a directory that does not exist is skipped by the writer, never created');
  assert.equal(fs.existsSync(path.join(home, '.claude.json')), false,
    'with $CLAUDE_CONFIG_DIR set the home config is not the target');
  assert.equal(reported.length, 1, JSON.stringify(reported));
  assert.equal(reported[0][0], 'agent-bundle-trusted');
  assert.ok(reported[0][1].keys >= 2, 'the report counts the written keys');

  // A second resolve over the same bundle writes nothing new (the writer reports alreadyTrusted).
  const before = fs.statSync(configPath).mtimeMs;
  const second = [];
  await resolveSpawnBundleForSession('sess-trust-real-2', {
    ctmPlugin: CTM_PLUGIN_DOUBLE,
    store: { resolveSpawnBundle: async () => bundle },
    homeDir: home,
    env: { HOME: home, CLAUDE_CONFIG_DIR: configDir },
    report: (event, details) => second.push([event, details]),
  });
  assert.equal(fs.statSync(configPath).mtimeMs, before, 'no second write');
  assert.deepEqual(second, [], 'an already-trusted bundle reports nothing');
});

test('every bundle dir is missing → no config is even created, and nothing is reported', async () => {
  const home = makeRoot('ctm-bundle-trust-home2-');
  const configDir = makeRoot('ctm-bundle-trust-conf2-');
  const tree = path.join(makeRoot('ctm-bundle-trust-tree2-'), 'never-pushed');

  const reported = [];
  const resolved = await resolveSpawnBundleForSession('sess-trust-nothing', {
    ctmPlugin: CTM_PLUGIN_DOUBLE,
    store: {
      resolveSpawnBundle: async () => ({ treeDir: tree, treeHash: 'sha256:x', hubPeerId: 'hub-example', projectRoots: ['ws/project'] }),
    },
    homeDir: home,
    env: { HOME: home, CLAUDE_CONFIG_DIR: configDir },
    report: (event, details) => reported.push([event, details]),
  });

  assert.equal(resolved.treeDir, tree);
  assert.equal(fs.existsSync(path.join(configDir, '.claude.json')), false, 'a missing tree creates no config');
  assert.deepEqual(reported, []);
});
