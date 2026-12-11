'use strict';

// lib/agent-bundle/spawn.js — the PURE spawn transform (argv + env) and the resolve-or-report helper.
//
//   The 6 argv shapes below keep every original token, in order, with `--add-dir <tree>/claude`
//          placed immediately before the first option token (`--add-dir` is variadic and would
//          otherwise swallow a following positional prompt — tests/worker-launch-argv.test.js:206-231)
//   Nothing is mutated: the inputs are deep-frozen and the identity is returned for a null
//          bundle and for every non-Claude agent (Codex is install-mode)
//   A hub-created session whose tree no longer resolves reports `agent-bundle-missing`; a local
//          create (no record) reports nothing; a throwing store reports `agent-bundle-resolve-failed`
//          and still returns null — a bundle never fails a spawn
//   The cwd-conditional
//          repo layer: one `--add-dir <tree>/projects/<root>` per manifest root the spawn's cwd sits in,
//          a `/` boundary so `ws/sample-repoX` never matches `ws/sample-repo`, base-only for a cwd outside home,
//          and `projectRoots` naming exactly what matched
//
// No process.env is written here; the injected store is a stub. The resolve path also
// awaits the ctm plugin tree (lib/ctm-plugin.js `ensureDefaultCtmPluginTree`): every resolve test below
// injects its own `ctmPlugin` double, so nothing here ever builds a real tree or writes to a data dir —
// the transform cases that omit `ctmPluginDir` read the process cache, which stays `null` (verified: a
// run of this file leaves `<CTM_DATA_DIR>/ctm-plugin/` untouched).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { applyAgentBundleToSpawn, insertAddDir, resolveSpawnBundleForSession } = require('../lib/agent-bundle/spawn');

const TREE_DIR = path.join(path.sep, 'memda', 'data', 'agent-bundles', 'trees', 'a'.repeat(64));
const CLAUDE_DIR = path.join(TREE_DIR, 'claude');
const PLUGIN_DIR = path.join(TREE_DIR, 'plugins');
const BUNDLE = Object.freeze({ treeDir: TREE_DIR, treeHash: `sha256:${'a'.repeat(64)}`, hubPeerId: 'hub-laptop' });

/** resolveSpawnBundleForSession awaits the ctm plugin tree build on every resolve; every resolve test below
 *  injects THIS double so the real module never runs and the process-wide tree cache stays null. */
const CTM_PLUGIN_DOUBLE = Object.freeze({
  ctmPluginEnabled: () => true,
  ensureDefaultCtmPluginTree: async () => ({ claudePluginDir: path.join(path.sep, 'x', 'claude') }),
});

/** Every original token survives, in its original relative order. */
function assertSubsequence(original, result) {
  let cursor = 0;
  for (const token of result) {
    if (cursor < original.length && token === original[cursor]) cursor += 1;
  }
  assert.equal(cursor, original.length, `every original token is present in order: ${JSON.stringify(result)}`);
}

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value)) deepFreeze(value[key]);
  }
  return value;
}

// The six argv shapes. Each row is [name, launchArgs, expected index of the pair].
const ARGV_SHAPES = [
  ['options only', ['--model', 'x'], 0],
  ['positional prompt first', ['hello', '--model', 'x'], 1],
  ['positional prompt last', ['--model', 'x', 'hello'], 0],
  ['resume', ['--resume', 'abc'], 0],
  ['empty argv', [], 0],
  ['an existing --add-dir pair', ['--add-dir', '/x', '--model', 'y'], 0],
];

for (const [name, launchArgs, pairIndex] of ARGV_SHAPES) {
  test(`insertAddDir on ${name} keeps every original token and terminates --add-dir with the next option`, () => {
    const result = insertAddDir([...launchArgs], CLAUDE_DIR);
    assert.deepEqual(result, [
      ...launchArgs.slice(0, pairIndex),
      '--add-dir', CLAUDE_DIR,
      ...launchArgs.slice(pairIndex),
    ]);
    assertSubsequence(launchArgs, result);
    assert.equal(result.length, launchArgs.length + 2, 'exactly the two tokens are added');

    // The reason: whatever follows our pair must be an option (or the end), never a positional
    // prompt — that is what keeps `claude --add-dir <dir> --model x hello` reading `hello` as input.
    const next = result[result.indexOf(CLAUDE_DIR) + 1];
    assert.ok(next === undefined || next.startsWith('-'), `the token after the inserted dir is an option or nothing, got ${next}`);
  });
}

test('insertAddDir appends when the argv has no option token, and never mutates its input', () => {
  const input = Object.freeze(['hello', 'world']);
  assert.deepEqual(insertAddDir(input, CLAUDE_DIR), ['hello', 'world', '--add-dir', CLAUDE_DIR]);
  assert.deepEqual([...input], ['hello', 'world'], 'the frozen input is unchanged');

  // The bundled argv-only entry point (the shape the spawn site passes) agrees with the helper.
  const applied = applyAgentBundleToSpawn({ launchArgs: ['--model', 'x'], spawnEnv: {}, agentType: 'claude', bundle: BUNDLE });
  assert.deepEqual(applied.launchArgs, ['--add-dir', CLAUDE_DIR, '--model', 'x']);
  assert.equal(applied.applied, true);
});

test('frozen inputs: applyAgentBundleToSpawn never mutates argv or env (deep-frozen inputs)', () => {
  const launchArgs = deepFreeze(['hello', '--model', 'x']);
  const spawnEnv = deepFreeze({ PATH: '/usr/bin', CLAUDE_CODE_PLUGIN_DIRS: '/box/plugins' });
  const result = applyAgentBundleToSpawn({ launchArgs, spawnEnv, agentType: 'claude', bundle: BUNDLE });
  assert.deepEqual(result.launchArgs, ['hello', '--add-dir', CLAUDE_DIR, '--model', 'x']);
  assert.deepEqual(result.spawnEnv, {
    PATH: '/usr/bin',
    CLAUDE_CODE_PLUGIN_DIRS: `${PLUGIN_DIR}:/box/plugins`,
  });
  assert.notEqual(result.spawnEnv, spawnEnv, 'a fresh env object is returned');
  assert.deepEqual(launchArgs, ['hello', '--model', 'x'], 'the frozen argv kept its exact contents');
  assert.equal(spawnEnv.CLAUDE_CODE_PLUGIN_DIRS, '/box/plugins', 'the frozen env kept its exact value');
});

test('env: our plugins folder is set on its own, and prepended to a non-empty existing value', () => {
  const fresh = applyAgentBundleToSpawn({ launchArgs: ['--model', 'x'], spawnEnv: {}, agentType: 'claude', bundle: BUNDLE });
  assert.equal(fresh.spawnEnv.CLAUDE_CODE_PLUGIN_DIRS, PLUGIN_DIR);

  const prepended = applyAgentBundleToSpawn({
    launchArgs: ['--model', 'x'],
    spawnEnv: { CLAUDE_CODE_PLUGIN_DIRS: '/box/one:/box/two' },
    agentType: 'claude',
    bundle: BUNDLE,
  });
  assert.equal(prepended.spawnEnv.CLAUDE_CODE_PLUGIN_DIRS, `${PLUGIN_DIR}:/box/one:/box/two`, 'ours first');

  // An empty string is "not set" — no leading separator.
  const empty = applyAgentBundleToSpawn({
    launchArgs: [], spawnEnv: { CLAUDE_CODE_PLUGIN_DIRS: '  ' }, agentType: 'claude', bundle: BUNDLE,
  });
  assert.equal(empty.spawnEnv.CLAUDE_CODE_PLUGIN_DIRS, PLUGIN_DIR);
});

test('a null/absent bundle and every non-Claude agent return the identity with applied:false', () => {
  const launchArgs = deepFreeze(['--model', 'x']);
  const spawnEnv = deepFreeze({ PATH: '/usr/bin' });
  for (const bundle of [null, undefined, {}, { treeHash: 'sha256:abc', hubPeerId: 'h' }]) {
    const result = applyAgentBundleToSpawn({ launchArgs, spawnEnv, agentType: 'claude', bundle });
    assert.equal(result.applied, false, `no bundle -> no change: ${JSON.stringify(bundle)}`);
    assert.equal(result.launchArgs, launchArgs);
    assert.equal(result.spawnEnv, spawnEnv);
  }
  for (const agentType of ['codex', 'gemini', 'shell', null, undefined]) {
    const result = applyAgentBundleToSpawn({ launchArgs, spawnEnv, agentType, bundle: BUNDLE });
    assert.equal(result.applied, false, `${agentType} is install-mode, not a session overlay`);
    assert.equal(result.launchArgs, launchArgs);
    assert.equal(result.spawnEnv, spawnEnv);
  }
  // A missing spawnEnv is tolerated: the argv still lands and a fresh env object carries the var.
  const noEnv = applyAgentBundleToSpawn({ launchArgs, agentType: 'claude', bundle: BUNDLE });
  assert.equal(noEnv.spawnEnv.CLAUDE_CODE_PLUGIN_DIRS, PLUGIN_DIR);
  assert.deepEqual(noEnv.spawnEnv.PATH, undefined);
});

test('a resolvable bundle is returned as-is, with no diagnostic', async () => {
  const reported = [];
  const bundle = { treeDir: TREE_DIR, treeHash: BUNDLE.treeHash, hubPeerId: 'hub-laptop' };
  const resolved = await resolveSpawnBundleForSession('sess-ok', {
    ctmPlugin: CTM_PLUGIN_DOUBLE,
    store: {
      resolveSpawnBundle: async (dataDir, sessionId) => {
        assert.equal(sessionId, 'sess-ok');
        assert.equal(typeof dataDir, 'string');
        return bundle;
      },
    },
    report: (event, details) => reported.push([event, details]),
  });
  assert.equal(resolved, bundle);
  assert.deepEqual(reported, [], 'a bundle that resolves says nothing');
});

test('a throwing store returns null and REPORTS exactly once — a spawn is never failed by it', async () => {
  const reported = [];
  const resolved = await resolveSpawnBundleForSession('sess-throws', {
    ctmPlugin: CTM_PLUGIN_DOUBLE,
    store: {
      resolveSpawnBundle: async () => { throw new Error('EACCES: unreadable sessions/ file'); },
      sessionHubRecord: async () => { throw new Error('must not be reached'); },
    },
    report: (event, details) => reported.push([event, details]),
  });
  assert.equal(resolved, null);
  assert.equal(reported.length, 1, JSON.stringify(reported));
  assert.equal(reported[0][0], 'agent-bundle-resolve-failed');
  assert.match(reported[0][1].message, /EACCES/);

  // The same rule for the second read: a throwing record read REPORTS and still returns null.
  const second = [];
  const fromRecord = await resolveSpawnBundleForSession('sess-throws-2', {
    ctmPlugin: CTM_PLUGIN_DOUBLE,
    store: {
      resolveSpawnBundle: async () => null,
      sessionHubRecord: async () => { throw new Error('EIO: torn record'); },
    },
    report: (event, details) => second.push([event, details]),
  });
  assert.equal(fromRecord, null);
  assert.deepEqual(second.map(([event]) => event), ['agent-bundle-resolve-failed']);
});

test('a hub-created session whose tree is gone reports agent-bundle-missing; a local create reports nothing', async () => {
  const missing = [];
  const noTree = await resolveSpawnBundleForSession('sess-gc', {
    ctmPlugin: CTM_PLUGIN_DOUBLE,
    store: {
      resolveSpawnBundle: async () => null,
      sessionHubRecord: async () => ({ hubPeerId: 'hub-laptop', createdTreeHash: BUNDLE.treeHash }),
    },
    report: (event, details) => missing.push([event, details]),
  });
  assert.equal(noTree, null);
  assert.deepEqual(missing, [['agent-bundle-missing', { hubPeerId: 'hub-laptop' }]], 'the hub is named, no paths');

  const local = [];
  const localSession = await resolveSpawnBundleForSession('sess-local', {
    ctmPlugin: CTM_PLUGIN_DOUBLE,
    store: {
      resolveSpawnBundle: async () => null,
      sessionHubRecord: async () => null,
    },
    report: (event, details) => local.push([event, details]),
  });
  assert.equal(localSession, null);
  assert.deepEqual(local, [], 'a session no hub ever created has no bundle to miss');
});

// ---------------------------------------------------------------------------------------------
// The
// repo layer is cwd-conditional, and the whole transform stays PURE — the roots are read off the
// bundle the store already resolved, so nothing here stats a filesystem.
// ---------------------------------------------------------------------------------------------

const HOME = path.join(path.sep, 'h');
const ROOTS_BUNDLE = { ...BUNDLE, projectRoots: ['ws/sample-repo', 'ws/other'] };
const TOOLS_PROJECT_DIR = path.join(TREE_DIR, 'projects', 'ws', 'sample-repo');

test('a cwd inside one repo root adds exactly that root, both pairs before the first option', () => {
  const launchArgs = ['--model', 'x', 'hello']; // a positional prompt LAST, the test pattern
  const result = applyAgentBundleToSpawn({
    launchArgs,
    spawnEnv: {},
    agentType: 'claude',
    bundle: ROOTS_BUNDLE,
    cwd: path.join(HOME, 'ws', 'sample-repo', '.claude', 'worktrees', 'x'),
    homeDir: HOME,
  });
  assert.deepEqual(result.launchArgs, [
    '--add-dir', CLAUDE_DIR,
    '--add-dir', TOOLS_PROJECT_DIR,
    '--model', 'x', 'hello',
  ]);
  assert.deepEqual(result.projectRoots, ['ws/sample-repo'], 'only the root the cwd sits in');
  // Nothing separates a `--add-dir` from the option that terminates it.
  const last = result.launchArgs[result.launchArgs.indexOf(TOOLS_PROJECT_DIR) + 1];
  assert.ok(last.startsWith('-'), `the token after the last added dir is an option, got ${last}`);
  assertSubsequence([...launchArgs], result.launchArgs);
  assert.equal(result.launchArgs[result.launchArgs.length - 1], 'hello', 'the positional prompt stays last');
  // The base folder always comes first, so `claude` sees the hub's skills even in another repo.
  assert.equal(result.launchArgs.indexOf(CLAUDE_DIR), 1);
});

test('a cwd that IS a repo root matches too, and two roots never both match one cwd', () => {
  const atRoot = applyAgentBundleToSpawn({
    launchArgs: [], spawnEnv: {}, agentType: 'claude', bundle: ROOTS_BUNDLE,
    cwd: path.join(HOME, 'ws', 'other'), homeDir: HOME,
  });
  assert.deepEqual(atRoot.projectRoots, ['ws/other']);
  assert.deepEqual(atRoot.launchArgs, ['--add-dir', CLAUDE_DIR, '--add-dir', path.join(TREE_DIR, 'projects', 'ws', 'other')]);

  // A nested worktree of the SECOND root: still exactly one match, still sorted.
  const nested = applyAgentBundleToSpawn({
    launchArgs: [], spawnEnv: {}, agentType: 'claude', bundle: ROOTS_BUNDLE,
    cwd: path.join(HOME, 'ws', 'other', 'sub'), homeDir: HOME,
  });
  assert.deepEqual(nested.projectRoots, ['ws/other']);
});

test('a prefix needs a `/` boundary — ws/sample-repoX is not inside ws/sample-repo', () => {
  const result = applyAgentBundleToSpawn({
    launchArgs: ['--model', 'x'], spawnEnv: {}, agentType: 'claude', bundle: ROOTS_BUNDLE,
    cwd: path.join(HOME, 'ws', 'toolsX'), homeDir: HOME,
  });
  assert.deepEqual(result.projectRoots, [], 'a sibling directory sharing the first characters is not a match');
  assert.deepEqual(result.launchArgs, ['--add-dir', CLAUDE_DIR, '--model', 'x'], 'the base bundle is unaffected');
  assert.equal(result.applied, true);
});

test('a cwd outside home, an empty cwd, or no homeDir at all stays base-only (no throw)', () => {
  const cases = [
    ['cwd outside home', { cwd: path.join(path.sep, 'elsewhere', 'ws', 'sample-repo'), homeDir: HOME }],
    ['cwd is home itself', { cwd: HOME, homeDir: HOME }],
    ['empty cwd', { cwd: '', homeDir: HOME }],
    ['no cwd at all', { homeDir: HOME }],
    ['no homeDir', { cwd: path.join(HOME, 'ws', 'sample-repo') }],
    ['relative cwd', { cwd: 'ws/sample-repo', homeDir: HOME }],
  ];
  for (const [name, extra] of cases) {
    const result = applyAgentBundleToSpawn({
      launchArgs: ['--model', 'x'], spawnEnv: {}, agentType: 'claude', bundle: ROOTS_BUNDLE, ...extra,
    });
    assert.deepEqual(result.projectRoots, [], name);
    assert.deepEqual(result.launchArgs, ['--add-dir', CLAUDE_DIR, '--model', 'x'], name);
  }
});

test('a bundle with no projectRoots (unreadable manifest copy) still spawns the base bundle', () => {
  for (const projectRoots of [undefined, [], null, ['', 42]]) {
    const result = applyAgentBundleToSpawn({
      launchArgs: ['--model', 'x'], spawnEnv: {}, agentType: 'claude',
      bundle: { ...BUNDLE, projectRoots },
      cwd: path.join(HOME, 'ws', 'sample-repo'), homeDir: HOME,
    });
    assert.deepEqual(result.projectRoots, [], `no usable roots for ${JSON.stringify(projectRoots)}`);
    assert.deepEqual(result.launchArgs, ['--add-dir', CLAUDE_DIR, '--model', 'x']);
    assert.equal(result.applied, true, 'losing the repo layer never loses the session');
    assert.equal(result.spawnEnv.CLAUDE_CODE_PLUGIN_DIRS, PLUGIN_DIR);
  }
});

test('a non-Claude agentType is untouched even when the cwd matches a root', () => {
  const launchArgs = deepFreeze(['--model', 'x']);
  const spawnEnv = deepFreeze({ PATH: '/usr/bin' });
  for (const agentType of ['codex', 'gemini', undefined]) {
    const result = applyAgentBundleToSpawn({
      launchArgs, spawnEnv, agentType, bundle: ROOTS_BUNDLE,
      cwd: path.join(HOME, 'ws', 'sample-repo'), homeDir: HOME,
    });
    assert.equal(result.applied, false, String(agentType));
    assert.equal(result.launchArgs, launchArgs, 'the identity object, not a copy');
    assert.equal(result.spawnEnv, spawnEnv);
    assert.deepEqual(result.projectRoots, []);
  }
});

test('the project add-dirs are derived from cwd only — the same bundle, two cwds, no I/O', () => {
  // The evidence that nothing here touches the filesystem: the tree directory above does not exist.
  assert.equal(fs.existsSync(TREE_DIR), false, 'TREE_DIR is a fiction, so any stat would be observable');
  const inside = applyAgentBundleToSpawn({
    launchArgs: [], spawnEnv: {}, agentType: 'claude', bundle: ROOTS_BUNDLE,
    cwd: path.join(HOME, 'ws', 'sample-repo', 'subdir'), homeDir: HOME,
  });
  const outside = applyAgentBundleToSpawn({
    launchArgs: [], spawnEnv: {}, agentType: 'claude', bundle: ROOTS_BUNDLE,
    cwd: path.join(HOME, 'elsewhere'), homeDir: HOME,
  });
  assert.deepEqual(inside.projectRoots, ['ws/sample-repo']);
  assert.deepEqual(outside.projectRoots, []);
  assert.notDeepEqual(inside.launchArgs, outside.launchArgs, 'the cwd is what makes the two spawns differ');
});

test('the report seam defaults to a no-op, and a store the caller did not inject comes from ./store', async () => {
  // No `report`: a throwing store is swallowed into null rather than surfacing as an unhandled throw.
  const resolved = await resolveSpawnBundleForSession('sess-default-report', {
    ctmPlugin: CTM_PLUGIN_DOUBLE,
    store: { resolveSpawnBundle: async () => { throw new Error('boom'); } },
  });
  assert.equal(resolved, null);

  // The default store is the real one: an id nothing ever recorded resolves to null with no I/O
  // beyond the store's own ENOENT-tolerant read (dataDir is pointed at a temp path that cannot exist).
  const unresolved = await resolveSpawnBundleForSession('sess-unrecorded', {
    ctmPlugin: CTM_PLUGIN_DOUBLE,
    dataDir: path.join(path.sep, 'nonexistent-ctm-data-dir'),
    report: () => { throw new Error('nothing may be reported for an unrecorded session'); },
  });
  assert.equal(unresolved, null);
});

// ---- --plugin-dir on every
// non-worker Claude lead launch ---------------------------------------------------------------------
//
//   The pair appears exactly once, immediately before the first option token, and after the
//          bundle's own `--add-dir <tree>/claude` pair when a bundle is present; every original token
//          keeps its order
//   Worker launches (no Memda MCP), non-Claude agents, and an explicit `null` are
//          byte-identical to the prior argv
//
// `ctmPluginDir` is passed explicitly here, so nothing in this file reads the process tree cache or
// process.env.

const { insertPluginDir } = require('../lib/agent-bundle/spawn');

const CTM_DIR = path.join(path.sep, 'x', 'claude');

for (const [name, launchArgs, pairIndex] of ARGV_SHAPES) {
  test(`a bare claude lead gets one --plugin-dir pair before its first option (${name})`, () => {
    const frozen = deepFreeze([...launchArgs]);
    const result = applyAgentBundleToSpawn({
      launchArgs: frozen, spawnEnv: {}, agentType: 'claude', bundle: null, ctmPluginDir: CTM_DIR,
    });
    const expected = [...launchArgs.slice(0, pairIndex), '--plugin-dir', CTM_DIR, ...launchArgs.slice(pairIndex)];
    assert.deepEqual(result.launchArgs, expected);
    assert.equal(result.ctmPluginApplied, true);
    assert.equal(result.applied, false, 'no bundle was applied');
    assert.equal(result.launchArgs.filter((token) => token === '--plugin-dir').length, 1, 'exactly once');
    assertSubsequence(launchArgs, result.launchArgs);
    assert.deepEqual([...frozen], launchArgs, 'the frozen argv is unchanged');
    // The token AFTER the pair is an option (or nothing) -- --plugin-dir must never be left where a
    // variadic neighbour could swallow its value.
    const after = result.launchArgs[result.launchArgs.indexOf(CTM_DIR) + 1];
    assert.ok(after === undefined || after.startsWith('-'), `after the dir comes an option or nothing, got ${after}`);
  });

  test(`with a bundle, --plugin-dir follows --add-dir <tree>/claude (${name})`, () => {
    const result = applyAgentBundleToSpawn({
      launchArgs: [...launchArgs], spawnEnv: {}, agentType: 'claude', bundle: BUNDLE, ctmPluginDir: CTM_DIR,
    });
    assert.deepEqual(result.launchArgs, [
      ...launchArgs.slice(0, pairIndex),
      '--add-dir', CLAUDE_DIR,
      '--plugin-dir', CTM_DIR,
      ...launchArgs.slice(pairIndex),
    ]);
    assert.equal(result.applied, true);
    assert.equal(result.ctmPluginApplied, true);
    assert.equal(result.spawnEnv.CLAUDE_CODE_PLUGIN_DIRS, PLUGIN_DIR);
    assertSubsequence(launchArgs, result.launchArgs);
  });
}

test('insertPluginDir is pure, appends when there is no option token, and never mutates', () => {
  const input = Object.freeze(['hello', 'world']);
  assert.deepEqual(insertPluginDir(input, CTM_DIR), ['hello', 'world', '--plugin-dir', CTM_DIR]);
  assert.deepEqual([...input], ['hello', 'world']);
  assert.deepEqual(insertPluginDir(['--model', 'x'], CTM_DIR), ['--plugin-dir', CTM_DIR, '--model', 'x']);
});

test('worker, non-claude and ctmPluginDir:null keep the prior argv exactly', () => {
  const launchArgs = deepFreeze(['hello', '--model', 'x']);
  const spawnEnv = deepFreeze({ PATH: '/usr/bin' });
  const baseline = applyAgentBundleToSpawn({ launchArgs, spawnEnv, agentType: 'claude', bundle: BUNDLE, ctmPluginDir: null });
  assert.deepEqual(baseline.launchArgs, ['hello', '--add-dir', CLAUDE_DIR, '--model', 'x']);
  assert.equal(baseline.ctmPluginApplied, false);

  // A worker keeps the strict-MCP diet -- no /sa, no /delegate, so no plugin dir.
  const worker = applyAgentBundleToSpawn({ launchArgs, spawnEnv, agentType: 'claude', bundle: BUNDLE, agentRole: 'worker', ctmPluginDir: CTM_DIR });
  assert.deepEqual(worker.launchArgs, baseline.launchArgs);
  assert.equal(worker.ctmPluginApplied, false);

  // A codex (or any non-claude) launch is install-mode, unchanged even when a dir is offered.
  for (const agentType of ['codex', 'gemini', null]) {
    const result = applyAgentBundleToSpawn({ launchArgs, spawnEnv, agentType, bundle: BUNDLE, ctmPluginDir: CTM_DIR });
    assert.equal(result.launchArgs, launchArgs, `${agentType} keeps the caller's own array`);
    assert.equal(result.ctmPluginApplied, false);
  }

  // An explicit null means "none", with or without a bundle.
  const noBundle = applyAgentBundleToSpawn({ launchArgs, spawnEnv, agentType: 'claude', bundle: null, ctmPluginDir: null });
  assert.equal(noBundle.launchArgs, launchArgs);
  assert.equal(noBundle.spawnEnv, spawnEnv);
  assert.equal(noBundle.applied, false);
  assert.equal(noBundle.ctmPluginApplied, false);
});

// ---- Blocker fix: the launch path builds (or awaits) the ctm plugin tree ---------------------
// `scheduleManagedSkillsRefreshAtBoot` runs only after the boot listener binds and the restore window
// ends, so a session restored at boot launched (and gave up on) `--plugin-dir` before the tree
// existed. Every Claude launch already awaits `resolveSpawnBundleForSession`, so the tree is awaited
// there too, through the ONE process-wide memo shared with the boot step. The result of this function
// never changes: a failed build only reports `ctm-plugin-unavailable`.

test('the resolve path awaits the tree build and the bundle result is unchanged', async () => {
  const order = [];
  const plugin = {
    ctmPluginEnabled: () => true,
    ensureDefaultCtmPluginTree: async () => { order.push('ensure'); return { claudePluginDir: '/x/claude' }; },
  };
  const bundle = { treeDir: TREE_DIR, treeHash: BUNDLE.treeHash, hubPeerId: 'hub-laptop' };
  const reported = [];
  const resolved = await resolveSpawnBundleForSession('sess-plugin-ok', {
    ctmPlugin: plugin,
    report: (event, details) => reported.push([event, details]),
    store: { resolveSpawnBundle: async () => { order.push('resolve'); return bundle; } },
  });
  assert.equal(resolved, bundle, 'the bundle is returned untouched');
  assert.deepEqual(bundle, { treeDir: TREE_DIR, treeHash: BUNDLE.treeHash, hubPeerId: 'hub-laptop' });
  assert.deepEqual(order, ['ensure', 'resolve'], 'the tree is awaited before the store is asked');
  assert.deepEqual(reported, [], 'a healthy tree says nothing');
});

test('a failed build reports ctm-plugin-unavailable and the result is still the bundle or null', async () => {
  // The short aliases (`enabled`/`ensure`) are accepted for a test double.
  const plugin = { enabled: () => true, ensure: async () => { throw new Error('EACCES: cannot write the tree'); } };
  const bundle = { treeDir: TREE_DIR, treeHash: BUNDLE.treeHash, hubPeerId: 'hub-laptop' };
  const reported = [];
  const resolved = await resolveSpawnBundleForSession('sess-plugin-fail', {
    ctmPlugin: plugin,
    report: (event, details) => reported.push([event, details]),
    store: { resolveSpawnBundle: async () => bundle },
  });
  assert.equal(resolved, bundle, 'a missing tree never changes the bundle result');
  assert.equal(reported.length, 1);
  assert.equal(reported[0][0], 'ctm-plugin-unavailable');
  assert.match(reported[0][1].message, /EACCES/);

  const second = [];
  const none = await resolveSpawnBundleForSession('sess-plugin-fail-2', {
    ctmPlugin: plugin,
    report: (event, details) => second.push([event, details]),
    store: { resolveSpawnBundle: async () => null, sessionHubRecord: async () => null },
  });
  assert.equal(none, null, 'the no-bundle outcome is unchanged too');
  assert.deepEqual(second.map(([event]) => event), ['ctm-plugin-unavailable']);
});

test('with the lane off the tree is never built (flag 0)', async () => {
  let calls = 0;
  const plugin = {
    ctmPluginEnabled: () => false,
    ensureDefaultCtmPluginTree: async () => { calls += 1; return null; },
  };
  const reported = [];
  const resolved = await resolveSpawnBundleForSession('sess-flag-off', {
    ctmPlugin: plugin,
    report: (event, details) => reported.push([event, details]),
    store: { resolveSpawnBundle: async () => null, sessionHubRecord: async () => null },
  });
  assert.equal(resolved, null);
  assert.equal(calls, 0, 'CTM_SKILLS_PLUGIN=0: no build on the launch path');
  assert.deepEqual(reported, []);
});
