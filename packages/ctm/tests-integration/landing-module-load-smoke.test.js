'use strict';
// acceptance:
// `lib/landing/module-load-smoke.js` — the load smoke that stands in front of every move of the
// landing target: it catches a load-time failure (a `ReferenceError` at require time) in a module
// nothing ever requires.
//
// Everything here runs on SCRATCH git repositories under os.tmpdir(): the smoke reads the candidate
// bytes out of the OBJECT STORE (`git show`) and requires them in a child process, so a fixture repo
// is the only thing needed to pin it. Some cases additionally replay real commits of this
// repository, and are skipped on a clone that does not carry them (a shallow/OSS export).

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { sanitizedGitEnv } = require('../../../tools/git-test-env');
const smoke = require('../lib/landing/module-load-smoke');
const { landTrainMembers } = require('../lib/landing/merge-first');
const queue = require('../lib/landing/queue');
// Every fixture tree here MODELS this repository, so its layout names come from the layout table
// rather than from a literal (layout-literal-lint): the OSS export moves `packages/ctm/` down
// to `packages/ctm/` and `packages/agent/` to `packages/agent/`, and a spelled path would lay out a
// directory the destination does not have.
const { projectDirs, NAME_TO_PROJECT } = require('../../../tools/lib-repo-layout');
const CTM_DIR = projectDirs().ctm;
const AGENT_DIR = projectDirs()[NAME_TO_PROJECT.get('memda')];
// The workspace package directory (`packages/shared`): a fixture models npm workspaces
// (`packages/*`), and the directory name comes from the layout table for the same reason as above.
const SHARED_DIR = projectDirs()['shared-storage'];

const CTM_ROOT = path.join(__dirname, '..');
const REPO_ROOT = path.resolve(CTM_ROOT, '../..');

const IDENTITY = {
  GIT_AUTHOR_NAME: 'Module Load Smoke Test',
  GIT_AUTHOR_EMAIL: 'module-load-smoke-test@example.com',
  GIT_COMMITTER_NAME: 'Module Load Smoke Test',
  GIT_COMMITTER_EMAIL: 'module-load-smoke-test@example.com',
};

const tmpDirs = [];
let prevGitConfigEnv = null;

before(() => {
  prevGitConfigEnv = {
    GIT_CONFIG_NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM,
    GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL,
  };
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  process.env.GIT_CONFIG_GLOBAL = '/dev/null';
});

after(() => {
  for (const [key, value] of Object.entries(prevGitConfigEnv || {})) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

function gitEnv(extra) {
  return {
    ...sanitizedGitEnv({ ...process.env, ...IDENTITY }),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    ...(extra || {}),
  };
}

function runGit(cwd, args, extraEnv) {
  return spawnSync('git', args, { cwd, env: sanitizedGitEnv(gitEnv(extraEnv)), encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
}

function runOk(cwd, args) {
  const res = runGit(cwd, args);
  assert.strictEqual(res.status, 0, `git ${args.join(' ')} failed in ${cwd}: ${res.stderr}`);
  return res.stdout.trim();
}

function write(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

// A fixture tree that exercises every rule at once:
//   * one ordinary module (`good.js`) and one module that only IMPORTS it (`imports-good.js`,
//     extra level),
//   * a split-file fragment (`split-demo/parts/01-a.js` beside its `split-demo.js` loader, the real
//     layout: `packages/ctm/lib/<name>/parts/<nn>.js` + `packages/ctm/lib/<name>.js`) —
//     a fragment is not a module and is never required,
//   * an ENTRY script the tree's own exclude list names (load-time side effects),
//   * a `broken` module that is correct in `base` and cannot load in `candidate`.
// The dependency fixture: `repo` is the MAIN checkout (the first `worktree list` entry — the one that
// owns the install) and `linked` is a LINKED worktree of it, detached at the candidate, with no
// `node_modules` of its own. That is what `deps.submitterWorkdir` hands the train on this host, and
// what `mkTree` cannot express. The changed module proves WHICH install it loaded by checking the
// package's own marker.
function mkDepTree(prefix) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(root);
  const dir = path.join(root, 'repo');
  fs.mkdirSync(dir);
  runOk(dir, ['init', '-q', '-b', 'main', '.']);
  runOk(dir, ['config', 'user.name', IDENTITY.GIT_AUTHOR_NAME]);
  runOk(dir, ['config', 'user.email', IDENTITY.GIT_AUTHOR_EMAIL]);

  const file = path.join(dir, CTM_DIR, 'lib', 'needs-pkg.js');
  write(file, "'use strict';\nmodule.exports = { pkg: require('fixture-pkg') };\n");
  runOk(dir, ['add', '-A']);
  runOk(dir, ['commit', '-qm', 'base']);
  const base = runOk(dir, ['rev-parse', 'main']);

  write(file, [
    "'use strict';",
    "const pkg = require('fixture-pkg');",
    "if (!pkg || pkg.marker !== 'from-main') throw new Error('fixture-pkg did not come from the main checkout');",
    'module.exports = { pkg };',
    '',
  ].join('\n'));
  runOk(dir, ['add', '-A']);
  runOk(dir, ['commit', '-qm', 'candidate']);
  const candidate = runOk(dir, ['rev-parse', 'HEAD']);

  const linked = path.join(root, 'linked');
  runOk(dir, ['worktree', 'add', '--detach', linked, candidate]);

  // The main checkout's install, untracked — exactly as `npm install` leaves it.
  write(path.join(dir, 'node_modules', 'fixture-pkg', 'package.json'), `${JSON.stringify({ name: 'fixture-pkg', version: '1.0.0', main: 'index.js' })}\n`);
  write(path.join(dir, 'node_modules', 'fixture-pkg', 'index.js'), "module.exports = { marker: 'from-main' };\n");

  return { root, dir, linked, base, candidate, file: `${CTM_DIR}/lib/needs-pkg.js` };
}

function mkTree(prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  runOk(dir, ['init', '-q', '-b', 'main', '.']);
  runOk(dir, ['config', 'user.name', IDENTITY.GIT_AUTHOR_NAME]);
  runOk(dir, ['config', 'user.email', IDENTITY.GIT_AUTHOR_EMAIL]);

  write(path.join(dir, CTM_DIR, 'lib', 'good.js'), "'use strict';\nmodule.exports = { ok: true };\n");
  write(path.join(dir, CTM_DIR, 'lib', 'imports-good.js'), "'use strict';\nmodule.exports = { good: require('./good') };\n");
  write(path.join(dir, CTM_DIR, 'lib', 'broken.js'), "'use strict';\nmodule.exports = { configure: 1 };\n");
  write(path.join(dir, CTM_DIR, 'lib', 'split-demo.js'), "'use strict';\nconst S = { __module: null };\nmodule.exports = S;\n");
  write(path.join(dir, CTM_DIR, 'lib', 'split-demo', 'parts', '01-a.js'), "S.__module.exports = 'a';\n");
  // An ENTRY script fails at LOAD time (a boot sequence: ports, DB handles, daemons) — that is why
  // excludes it, and why requiring it is the failure the exclude list prevents.
  write(path.join(dir, CTM_DIR, 'server.js'), "'use strict';\nthrow new Error('this entry must never be required by the smoke');\n");
  write(path.join(dir, CTM_DIR, 'lint', 'module-load-smoke.exclude.json'), `${JSON.stringify([
    { file: `${CTM_DIR}/server.js`, reason: 'fixture entry: requiring it runs a boot sequence' },
  ], null, 2)}\n`);
  write(path.join(dir, CTM_DIR, 'tests', 'whatever.test.js'), "require('node:test');\n");
  runOk(dir, ['add', '-A']);
  runOk(dir, ['commit', '-qm', 'base']);
  const base = runOk(dir, ['rev-parse', 'main']);

  // The candidate: `broken.js` loses the name its tail references, and every other
  // rule moves with it — the fragment, the changed entry script, the module a dependent imports.
  write(path.join(dir, CTM_DIR, 'lib', 'broken.js'), "'use strict';\nmodule.exports = { configure: missingFacadeName };\n");
  write(path.join(dir, CTM_DIR, 'lib', 'good.js'), "'use strict';\nmodule.exports = { ok: 2 };\n");
  write(path.join(dir, CTM_DIR, 'lib', 'split-demo', 'parts', '01-a.js'), "S.__module.exports = 'a2';\n");
  write(path.join(dir, CTM_DIR, 'server.js'), "'use strict';\nthrow new Error('this entry must never be required by the smoke');\n// a real change to the entry script\n");
  write(path.join(dir, 'README.md'), 'not a module\n');
  runOk(dir, ['add', '-A']);
  runOk(dir, ['commit', '-qm', 'candidate']);
  const candidate = runOk(dir, ['rev-parse', 'HEAD']);

  // The same tree with `broken.js` fixed: the only remaining way to fail is the excluded entry.
  write(path.join(dir, CTM_DIR, 'lib', 'broken.js'), "'use strict';\nmodule.exports = { configure: 1 };\n");
  runOk(dir, ['add', '-A']);
  runOk(dir, ['commit', '-qm', 'fixed']);
  const fixed = runOk(dir, ['rev-parse', 'HEAD']);

  return { dir, base, candidate, fixed };
}

// - the CANDIDATE is the tree, never the caller's working files ---------------------------
//
// Every caller passes ITS OWN checkout as `cwd` (merge-first's `deps.submitterWorkdir`,
// owner-merge's main checkout), and a submitter whose branch predates the exclude file has none —
// so a smoke that read the exclude list, the fragment loaders, the dependents and the overlay's
// sibling bytes off those files would be reading a tree that is not the one being landed, and
// would refuse the train for a fact about the caller's branch or dirty state.
const AGENT_ENTRY = `${AGENT_DIR}/agent.js`;

// A caller's worktree is a LINKED worktree detached at an OLDER commit that predates the exclude
// list; the candidate carries the list AND changes the entry script it names. An entry script that
// exits at load time (`process.exit(78)`) models the failure shape.
function mkStaleCallerTree(prefix) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(root);
  const dir = path.join(root, 'repo');
  fs.mkdirSync(dir);
  runOk(dir, ['init', '-q', '-b', 'main', '.']);
  runOk(dir, ['config', 'user.name', IDENTITY.GIT_AUTHOR_NAME]);
  runOk(dir, ['config', 'user.email', IDENTITY.GIT_AUTHOR_EMAIL]);

  write(path.join(dir, ...AGENT_ENTRY.split('/')), "'use strict';\nprocess.exit(78);\n");
  write(path.join(dir, CTM_DIR, 'lib', 'ordinary.js'), "'use strict';\nmodule.exports = { v: 1 };\n");
  runOk(dir, ['add', '-A']);
  runOk(dir, ['commit', '-qm', 'older']);
  const older = runOk(dir, ['rev-parse', 'HEAD']);

  write(path.join(dir, CTM_DIR, 'lint', 'module-load-smoke.exclude.json'), `${JSON.stringify([
    { file: AGENT_ENTRY, reason: 'fixture entry script: requiring it runs a boot sequence and exits 78' },
  ], null, 2)}\n`);
  write(path.join(dir, ...AGENT_ENTRY.split('/')), "'use strict';\nprocess.exit(78); // a real change to the entry script\n");
  write(path.join(dir, CTM_DIR, 'lib', 'ordinary.js'), "'use strict';\nmodule.exports = { v: 2 };\n");
  runOk(dir, ['add', '-A']);
  runOk(dir, ['commit', '-qm', 'candidate']);
  const candidate = runOk(dir, ['rev-parse', 'HEAD']);

  const caller = path.join(root, 'caller');
  runOk(dir, ['worktree', 'add', '--detach', caller, older]);
  return { root, dir, caller, older, candidate, entry: AGENT_ENTRY, ordinary: `${CTM_DIR}/lib/ordinary.js` };
}

// The caller's worktree has a STALE dependent (`stale.js`, which throws at load) that the candidate
// dropped, and lacks the candidate's own dependent (`fresh.js`).
function mkStaleDependentTree(prefix) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(root);
  const dir = path.join(root, 'repo');
  fs.mkdirSync(dir);
  runOk(dir, ['init', '-q', '-b', 'main', '.']);
  runOk(dir, ['config', 'user.name', IDENTITY.GIT_AUTHOR_NAME]);
  runOk(dir, ['config', 'user.email', IDENTITY.GIT_AUTHOR_EMAIL]);

  const good = `${CTM_DIR}/lib/good.js`;
  const stale = `${CTM_DIR}/lib/stale.js`;
  const fresh = `${CTM_DIR}/lib/fresh.js`;
  write(path.join(dir, ...good.split('/')), "'use strict';\nmodule.exports = { v: 1 };\n");
  write(path.join(dir, ...stale.split('/')), "'use strict';\nthrow new Error('the caller`s stale dependent must never be loaded');\nmodule.exports = require('./good');\n");
  runOk(dir, ['add', '-A']);
  runOk(dir, ['commit', '-qm', 'older']);
  const older = runOk(dir, ['rev-parse', 'HEAD']);

  write(path.join(dir, ...good.split('/')), "'use strict';\nmodule.exports = { v: 2 };\n");
  fs.rmSync(path.join(dir, ...stale.split('/')));
  write(path.join(dir, ...fresh.split('/')), "'use strict';\nmodule.exports = require('./good');\n");
  runOk(dir, ['add', '-A']);
  runOk(dir, ['commit', '-qm', 'candidate']);
  const candidate = runOk(dir, ['rev-parse', 'HEAD']);

  const caller = path.join(root, 'caller');
  runOk(dir, ['worktree', 'add', '--detach', caller, older]);
  return { root, dir, caller, older, candidate, good, stale, fresh };
}

// The caller's worktree is clean at the candidate except for ONE uncommitted edit: `helper.js`, which
// the candidate has intact and which `dirty.js` (changed base..candidate) requires.
function mkDirtyCallerTree(prefix) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(root);
  const dir = path.join(root, 'repo');
  fs.mkdirSync(dir);
  runOk(dir, ['init', '-q', '-b', 'main', '.']);
  runOk(dir, ['config', 'user.name', IDENTITY.GIT_AUTHOR_NAME]);
  runOk(dir, ['config', 'user.email', IDENTITY.GIT_AUTHOR_EMAIL]);

  const helper = `${CTM_DIR}/lib/helper.js`;
  const dirty = `${CTM_DIR}/lib/dirty.js`;
  write(path.join(dir, ...helper.split('/')), "'use strict';\nmodule.exports = { h: 1 };\n");
  write(path.join(dir, ...dirty.split('/')), "'use strict';\nmodule.exports = { h: require('./helper').h };\n");
  runOk(dir, ['add', '-A']);
  runOk(dir, ['commit', '-qm', 'older']);
  const older = runOk(dir, ['rev-parse', 'HEAD']);

  write(path.join(dir, ...dirty.split('/')), "'use strict';\nmodule.exports = { h: require('./helper').h, v: 2 };\n");
  runOk(dir, ['add', '-A']);
  runOk(dir, ['commit', '-qm', 'candidate']);
  const candidate = runOk(dir, ['rev-parse', 'HEAD']);

  const caller = path.join(root, 'caller');
  runOk(dir, ['worktree', 'add', '--detach', caller, candidate]);
  return { root, dir, caller, older, candidate, helper, dirty };
}

// The caller's worktree predates a file that the candidate (and `base`) carry: the checked module
// requires it, and the caller's tree has no entry for it at all.
function mkMissingFileTree(prefix) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(root);
  const dir = path.join(root, 'repo');
  fs.mkdirSync(dir);
  runOk(dir, ['init', '-q', '-b', 'main', '.']);
  runOk(dir, ['config', 'user.name', IDENTITY.GIT_AUTHOR_NAME]);
  runOk(dir, ['config', 'user.email', IDENTITY.GIT_AUTHOR_EMAIL]);

  const dirty = `${CTM_DIR}/lib/dirty.js`;
  const added = `${CTM_DIR}/lib/added.js`;
  write(path.join(dir, ...dirty.split('/')), "'use strict';\nmodule.exports = { v: 1 };\n");
  runOk(dir, ['add', '-A']);
  runOk(dir, ['commit', '-qm', 'ancient']);
  const ancient = runOk(dir, ['rev-parse', 'HEAD']);

  write(path.join(dir, ...added.split('/')), "'use strict';\nmodule.exports = { a: true };\n");
  write(path.join(dir, ...dirty.split('/')), "'use strict';\nmodule.exports = { v: 2, a: require('./added') };\n");
  runOk(dir, ['add', '-A']);
  runOk(dir, ['commit', '-qm', 'base']);
  const base = runOk(dir, ['rev-parse', 'HEAD']);

  write(path.join(dir, ...dirty.split('/')), "'use strict';\nmodule.exports = { v: 3, a: require('./added') };\n");
  runOk(dir, ['add', '-A']);
  runOk(dir, ['commit', '-qm', 'candidate']);
  const candidate = runOk(dir, ['rev-parse', 'HEAD']);

  const caller = path.join(root, 'caller');
  runOk(dir, ['worktree', 'add', '--detach', caller, ancient]);
  return { root, dir, caller, ancient, base, candidate, dirty, added };
}

// `newdir/deep/mod.js` exists in `base` and the candidate and NOT in the caller's tree at all: the
// checked module requires it through a directory the caller has never had.
function mkNewDirTree(prefix) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(root);
  const dir = path.join(root, 'repo');
  fs.mkdirSync(dir);
  runOk(dir, ['init', '-q', '-b', 'main', '.']);
  runOk(dir, ['config', 'user.name', IDENTITY.GIT_AUTHOR_NAME]);
  runOk(dir, ['config', 'user.email', IDENTITY.GIT_AUTHOR_EMAIL]);

  const dirty = `${CTM_DIR}/lib/dirty.js`;
  const mod = `${CTM_DIR}/lib/newdir/deep/mod.js`;
  write(path.join(dir, ...dirty.split('/')), "'use strict';\nmodule.exports = { v: 1 };\n");
  runOk(dir, ['add', '-A']);
  runOk(dir, ['commit', '-qm', 'ancient']);
  const ancient = runOk(dir, ['rev-parse', 'HEAD']);

  write(path.join(dir, ...mod.split('/')), "'use strict';\nmodule.exports = { m: 1 };\n");
  runOk(dir, ['add', '-A']);
  runOk(dir, ['commit', '-qm', 'base']);
  const base = runOk(dir, ['rev-parse', 'HEAD']);

  write(path.join(dir, ...dirty.split('/')), "'use strict';\nmodule.exports = { v: 2, m: require('./newdir/deep/mod') };\n");
  runOk(dir, ['add', '-A']);
  runOk(dir, ['commit', '-qm', 'candidate']);
  const candidate = runOk(dir, ['rev-parse', 'HEAD']);

  const caller = path.join(root, 'caller');
  runOk(dir, ['worktree', 'add', '--detach', caller, ancient]);
  return { root, dir, caller, ancient, base, candidate, dirty, mod, newdir: `${CTM_DIR}/lib/newdir` };
}

// `migrations/` EXISTS in the caller's tree (with an older sibling)
// but lacks the file the candidate added there; the changed module requires that new file. The overlay
// must build `migrations/` entry by entry from the candidate instead of symlinking the caller's copy.
function mkNewFileInOldDirTree(prefix) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(root);
  const dir = path.join(root, 'repo');
  fs.mkdirSync(dir);
  runOk(dir, ['init', '-q', '-b', 'main', '.']);
  runOk(dir, ['config', 'user.name', IDENTITY.GIT_AUTHOR_NAME]);
  runOk(dir, ['config', 'user.email', IDENTITY.GIT_AUTHOR_EMAIL]);

  const dirty = `${CTM_DIR}/lib/dirty.js`;
  const old = `${CTM_DIR}/lib/migrations/old.js`;
  const added = `${CTM_DIR}/lib/migrations/new.js`;
  write(path.join(dir, ...dirty.split('/')), "'use strict';\nmodule.exports = { v: 1, o: require('./migrations/old') };\n");
  write(path.join(dir, ...old.split('/')), "'use strict';\nmodule.exports = { o: 1 };\n");
  runOk(dir, ['add', '-A']);
  runOk(dir, ['commit', '-qm', 'ancient']);
  const ancient = runOk(dir, ['rev-parse', 'HEAD']);

  write(path.join(dir, ...added.split('/')), "'use strict';\nmodule.exports = { n: 1 };\n");
  runOk(dir, ['add', '-A']);
  runOk(dir, ['commit', '-qm', 'base']);
  const base = runOk(dir, ['rev-parse', 'HEAD']);

  write(path.join(dir, ...dirty.split('/')), "'use strict';\nmodule.exports = { v: 2, o: require('./migrations/old'), n: require('./migrations/new') };\n");
  runOk(dir, ['add', '-A']);
  runOk(dir, ['commit', '-qm', 'candidate']);
  const candidate = runOk(dir, ['rev-parse', 'HEAD']);

  const caller = path.join(root, 'caller');
  runOk(dir, ['worktree', 'add', '--detach', caller, ancient]);
  return { root, dir, caller, base, candidate, dirty, added, migrations: `${CTM_DIR}/lib/migrations` };
}

describe('the candidate is the tree, never the caller`s working files', () => {
  test('(a) an older caller tree without the exclude file is judged by the candidate`s list', async () => {
    const tree = mkStaleCallerTree('mms-stale-');
    const excludeFile = path.join(tree.caller, CTM_DIR, 'lint', 'module-load-smoke.exclude.json');
    assert.ok(!fs.existsSync(excludeFile), 'the caller`s branch predates the exclude list');
    // What the pre-fix read saw: no list at all, so the entry script looked checkable.
    assert.deepStrictEqual(smoke.readExclude(tree.caller), []);

    const result = await smoke.moduleLoadSmoke({
      cwd: tree.caller, treeDir: tree.caller, base: tree.older, candidate: tree.candidate,
    });
    assert.strictEqual(result.ok, true, `the candidate excludes its own entry script: ${JSON.stringify(result.failures)}`);
    assert.deepStrictEqual(result.failures, []);
    assert.deepStrictEqual(result.files, [tree.ordinary], 'only the ordinary module is checked');
    assert.ok(!result.files.includes(tree.entry), 'the entry script is never required');
  });

  test('(b) the dependents come from the candidate, not from the caller`s stale branch', async () => {
    const tree = mkStaleDependentTree('mms-staledep-');
    assert.ok(fs.existsSync(path.join(tree.caller, ...tree.stale.split('/'))), 'the caller still has the dropped dependent');
    assert.ok(!fs.existsSync(path.join(tree.caller, ...tree.fresh.split('/'))), 'the caller predates the candidate`s dependent');

    const result = await smoke.moduleLoadSmoke({
      cwd: tree.caller, treeDir: tree.caller, base: tree.older, candidate: tree.candidate,
    });
    assert.strictEqual(result.ok, true, `the caller's stale dependent is not loaded: ${JSON.stringify(result.failures)}`);
    assert.deepStrictEqual(result.files, [tree.fresh, tree.good]);
    assert.ok(!result.files.includes(tree.stale), 'a file the candidate does not carry is not a dependent of it');
  });

  test('(b) an overlay never materializes a sibling the candidate dropped', async () => {
    const tree = mkStaleDependentTree('mms-staledep-ov-');
    const source = smoke.makeTreeSource(tree.caller, tree.candidate);
    const differs = smoke.differingPaths({ cwd: tree.caller, treeDir: tree.caller, candidate: tree.candidate, files: [tree.good] });
    const overlay = smoke.buildOverlay({
      treeDir: tree.caller, cwd: tree.caller, candidate: tree.candidate, files: [tree.good], copies: [tree.fresh], differs, source,
    });
    try {
      assert.ok(fs.existsSync(path.join(overlay.tree, ...tree.good.split('/'))), 'the candidate`s own file is there');
      assert.ok(fs.existsSync(path.join(overlay.tree, ...tree.fresh.split('/'))), 'a candidate-only copy is materialized');
      assert.ok(!fs.existsSync(path.join(overlay.tree, ...tree.stale.split('/'))), 'a file the candidate deleted is never linked');
    } finally {
      fs.rmSync(overlay.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  test('(c) a dirty caller tree is not loaded — the candidate`s bytes are', async () => {
    const tree = mkDirtyCallerTree('mms-dirty-');
    // The uncommitted edit: a worktree that cannot load what the candidate has intact.
    write(path.join(tree.caller, ...tree.helper.split('/')), "'use strict';\nthrow new Error('the caller`s dirty bytes must never be loaded');\n");

    const result = await smoke.moduleLoadSmoke({
      cwd: tree.caller, treeDir: tree.caller, base: tree.older, candidate: tree.candidate,
    });
    assert.strictEqual(result.ok, true, `the candidate's bytes load: ${JSON.stringify(result.failures)}`);
    assert.deepStrictEqual(result.failures, []);
    assert.deepStrictEqual(result.files, [tree.dirty]);
  });

  test('(c) a file the caller`s tree has never had is materialized from the candidate', async () => {
    const tree = mkMissingFileTree('mms-missing-');
    assert.ok(!fs.existsSync(path.join(tree.caller, ...tree.added.split('/'))), 'the caller predates the file entirely');
    // `added.js` is unchanged `base..candidate`, so it is not in the changed set: only the overlay can
    // supply it, and the pre-fix overlay read the caller`s directory listing and found nothing.
    assert.deepStrictEqual(smoke.changedFiles(tree.caller, tree.base, tree.candidate), [tree.dirty]);

    const result = await smoke.moduleLoadSmoke({
      cwd: tree.caller, treeDir: tree.caller, base: tree.base, candidate: tree.candidate,
    });
    assert.strictEqual(result.ok, true, `the candidate's own file resolves: ${JSON.stringify(result.failures)}`);
    assert.deepStrictEqual(result.files, [tree.dirty]);
  });

  test('(e) a directory only the candidate has is materialized as a whole subtree', async () => {
    const tree = mkNewDirTree('mms-newdir-');
    assert.ok(!fs.existsSync(path.join(tree.caller, ...tree.newdir.split('/'))), 'the caller has never had newdir');
    // `newdir/**` is unchanged `base..candidate`, so it is not in the changed set: only the overlay
    // can supply it, and `newdir/deep` is a second candidate-only directory inside the first.
    assert.deepStrictEqual(smoke.changedFiles(tree.caller, tree.base, tree.candidate), [tree.dirty]);

    const result = await smoke.moduleLoadSmoke({
      cwd: tree.caller, treeDir: tree.caller, base: tree.base, candidate: tree.candidate,
    });
    assert.strictEqual(result.ok, true, `the candidate-only subtree resolves: ${JSON.stringify(result.failures)}`);
    assert.deepStrictEqual(result.failures, []);
    assert.deepStrictEqual(result.files, [tree.dirty]);
    assert.deepStrictEqual(result.notes, [], 'a small subtree is materialized silently');
  });

  test('(f) a file the candidate added inside a directory the caller already has resolves (job 01m0000000000000)', async () => {
    const tree = mkNewFileInOldDirTree('mms-olddir-');
    assert.ok(fs.existsSync(path.join(tree.caller, ...tree.migrations.split('/'))), 'the caller has migrations/');
    assert.ok(!fs.existsSync(path.join(tree.caller, ...tree.added.split('/'))), '...but not the file the candidate added there');
    assert.deepStrictEqual(smoke.changedFiles(tree.caller, tree.base, tree.candidate), [tree.dirty]);

    const result = await smoke.moduleLoadSmoke({
      cwd: tree.caller, treeDir: tree.caller, base: tree.base, candidate: tree.candidate,
    });
    assert.strictEqual(result.ok, true, `the candidate's new sibling resolves: ${JSON.stringify(result.failures)}`);
    assert.deepStrictEqual(result.failures, []);
    assert.ok(!fs.existsSync(path.join(tree.caller, ...tree.added.split('/'))), 'nothing is written into the caller tree');

    // The owner-merge shape (cwd only, no treeDir) behaves the same.
    const owner = await smoke.moduleLoadSmoke({ cwd: tree.caller, base: tree.base, candidate: tree.candidate });
    assert.strictEqual(owner.ok, true, JSON.stringify(owner.failures));
  });

  test('(d) an owner-merge-shaped call (cwd only, no treeDir) reads the candidate`s list too', async () => {
    const tree = mkStaleCallerTree('mms-owner-');
    const result = await smoke.moduleLoadSmoke({ cwd: tree.caller, base: tree.older, candidate: tree.candidate });
    assert.strictEqual(result.ok, true, `the candidate excludes its entry script: ${JSON.stringify(result.failures)}`);
    assert.deepStrictEqual(result.files, [tree.ordinary]);
  });

  test('(d) a `cwd` below the tree root still reads repo-root-relative paths', async () => {
    // `git ls-tree` and `git grep` print paths relative to the caller's directory unless told
    // otherwise, and every path this module compares is repository-root relative: a `cwd` below the
    // root would otherwise read an empty listing, an empty dependent set and a smoke that passes for
    // the wrong reason.
    const tree = mkStaleDependentTree('mms-subdir-');
    const result = await smoke.moduleLoadSmoke({
      cwd: path.join(tree.caller, CTM_DIR), treeDir: tree.caller, base: tree.older, candidate: tree.candidate,
    });
    assert.strictEqual(result.ok, true, `the candidate's dependents are found: ${JSON.stringify(result.failures)}`);
    assert.deepStrictEqual(result.files, [tree.fresh, tree.good]);
  });
});

describe('what the smoke covers', () => {
  test('isCovered takes the runtime trees, and excludes tests/public/bin by segment', () => {
    for (const file of [
      `${CTM_DIR}/lib/a.js`,
      `${CTM_DIR}/lib/deep/nested/a.js`,
      `${CTM_DIR}/server.js`,
      `${CTM_DIR}/server-2.js`,
      `${AGENT_DIR}/lib/a.js`,
      `${AGENT_DIR}/mcp-server.js`,
    ]) {
      assert.strictEqual(smoke.isCovered(file), true, `${file} must be covered`);
    }
    for (const file of [
      `${CTM_DIR}/tests/a.js`,
      `${CTM_DIR}/tests-integration/a.js`,
      `${CTM_DIR}/tests-e2e/a.js`,
      `${CTM_DIR}/tests-slow/a.js`,
      `${CTM_DIR}/lib/public/a.js`,
      `${CTM_DIR}/bin/land.js`,
      `${CTM_DIR}/lib/node_modules/a.js`,
      `${CTM_DIR}/lib/a.ts`,
      `${AGENT_DIR}/daemon/log.js`,
      'docs/a.js',
      'README.md',
      '',
    ]) {
      assert.strictEqual(smoke.isCovered(file), false, `${file} must not be covered`);
    }
  });

  test('a split-file fragment is not a module; the same shape without its loader is', () => {
    const tree = mkTree('mms-frag-');
    assert.strictEqual(smoke.isFragment(tree.dir, `${CTM_DIR}/lib/split-demo/parts/01-a.js`), true);
    assert.strictEqual(smoke.isFragment(tree.dir, `${CTM_DIR}/lib/split-demo.js`), false, 'the loader itself is a module');
    assert.strictEqual(smoke.isFragment(tree.dir, `${CTM_DIR}/lib/good.js`), false, 'an ordinary module');
    // `other/parts/01.js` has no `other.js` beside it, so it is a module in its own right.
    assert.strictEqual(smoke.isFragment(tree.dir, `${CTM_DIR}/lib/other/parts/01.js`), false);
  });

  test('the exclude list needs a reason per entry — including the one checked in here', () => {
    assert.deepStrictEqual(smoke.readExclude(mkTree('mms-excl-').dir), [
      { file: `${CTM_DIR}/server.js`, reason: 'fixture entry: requiring it runs a boot sequence' },
    ]);
    // The checked-in list is read from the TREE (EXCLUDE_REL is repo-root-relative): a path bug here
    // would silently require a server entry on the one landing that changed it.
    assert.strictEqual(smoke.EXCLUDE_REL, `${CTM_DIR}/lint/module-load-smoke.exclude.json`);
    assert.ok(!path.isAbsolute(smoke.EXCLUDE_REL));

    const rows = smoke.readExclude(REPO_ROOT);
    assert.ok(rows.length >= 1, 'this repository excludes at least its server entries');
    for (const row of rows) {
      assert.ok(row.file.endsWith('.js'), `${row.file} is a module path`);
      assert.ok(row.reason && row.reason.length > 20, `${row.file} carries a real reason: ${row.reason}`);
    }
    assert.ok(rows.some((row) => row.file === `${CTM_DIR}/server.js`));
    // A tree with no lint file simply excludes nothing (never an error).
    const bare = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mms-noexcl-')));
    tmpDirs.push(bare);
    assert.deepStrictEqual(smoke.readExclude(bare), []);
  });

  test('dependents finds the modules that DIRECTLY require a changed one', () => {
    const tree = mkTree('mms-deps-');
    assert.deepStrictEqual(smoke.dependents(tree.dir, [`${CTM_DIR}/lib/good.js`]), [`${CTM_DIR}/lib/imports-good.js`]);
    assert.deepStrictEqual(smoke.dependents(tree.dir, [`${CTM_DIR}/lib/broken.js`]), [], 'nothing requires it');
    assert.deepStrictEqual(smoke.dependents(tree.dir, []), []);
  });
});

describe('the smoke on a fixture tree', () => {
  test('a tree that loads reports ok, and checks only the covered modules the diff names', async () => {
    const tree = mkTree('mms-ok-');
    // A candidate that only touches the README: nothing to load, nothing to report.
    write(path.join(tree.dir, 'README.md'), 'still not a module\n');
    runOk(tree.dir, ['add', '-A']);
    runOk(tree.dir, ['commit', '-qm', 'readme']);
    const onlyDocs = await smoke.moduleLoadSmoke({ cwd: tree.dir, base: tree.fixed, candidate: runOk(tree.dir, ['rev-parse', 'HEAD']) });
    assert.deepStrictEqual({ ok: onlyDocs.ok, checked: onlyDocs.checked, files: onlyDocs.files }, { ok: true, checked: 0, files: [] });

    const result = await smoke.moduleLoadSmoke({ cwd: tree.dir, treeDir: tree.dir, base: tree.base, candidate: tree.candidate });
    assert.strictEqual(result.ok, false, 'the fixture candidate really is broken');
    // The check set: the changed covered modules, plus the module that directly requires one of them.
    // Never the fragment (`split-demo/parts/01-a.js`), never the excluded entry (`server.js`), never
    // the test tree — they changed, and they are still not modules to require.
    assert.deepStrictEqual(result.files, [
      `${CTM_DIR}/lib/broken.js`,
      `${CTM_DIR}/lib/good.js`,
      `${CTM_DIR}/lib/imports-good.js`,
    ]);
    assert.deepStrictEqual(result.failures.map((failure) => failure.file), [`${CTM_DIR}/lib/broken.js`]);
    assert.match(result.failures[0].error, /missingFacadeName is not defined/);
    assert.ok(result.ms >= 0);
    assert.strictEqual(result.modules.length, result.files.length, 'every checked module reports its own load time');
    assert.ok(result.modules.every((entry) => entry.ms >= 0));
  });

  test('the exclude list is load-bearing: without it the changed entry script would be required', async () => {
    const tree = mkTree('mms-skip-');
    // `broken.js` is fixed in this candidate, so the ONLY thing that can make the smoke refuse is the
    // changed `packages/ctm/server.js` — which the tree's own exclude list keeps out.
    const withList = await smoke.moduleLoadSmoke({ cwd: tree.dir, treeDir: tree.dir, base: tree.base, candidate: tree.fixed });
    assert.strictEqual(withList.ok, true, `the entry script is excluded: ${JSON.stringify(withList.failures)}`);
    assert.deepStrictEqual(withList.files, [`${CTM_DIR}/lib/good.js`, `${CTM_DIR}/lib/imports-good.js`]);

    const withoutList = await smoke.moduleLoadSmoke({ cwd: tree.dir, treeDir: tree.dir, base: tree.base, candidate: tree.fixed, exclude: [] });
    assert.strictEqual(withoutList.ok, false);
    assert.ok(withoutList.files.includes(`${CTM_DIR}/server.js`), 'with no list, the entry script is required');
    assert.match(withoutList.failures.map((failure) => `${failure.file}: ${failure.error}`).join(' '), /server\.js: this entry must never be required/);

    // The fragment is dropped by rule, not by the list.
    assert.ok(!withList.files.includes(`${CTM_DIR}/lib/split-demo/parts/01-a.js`));
    assert.ok(!withoutList.files.includes(`${CTM_DIR}/lib/split-demo/parts/01-a.js`));
  });

  test('LAND_MODULE_LOAD_SMOKE=0 skips the smoke entirely (no child, ok true)', async () => {
    const tree = mkTree('mms-off-');
    const previous = process.env.LAND_MODULE_LOAD_SMOKE;
    process.env.LAND_MODULE_LOAD_SMOKE = '0';
    let result;
    try {
      assert.strictEqual(smoke.smokeEnabled(), false);
      result = await smoke.moduleLoadSmoke({ cwd: tree.dir, treeDir: tree.dir, base: tree.base, candidate: tree.candidate });
    } finally {
      if (previous === undefined) delete process.env.LAND_MODULE_LOAD_SMOKE;
      else process.env.LAND_MODULE_LOAD_SMOKE = previous;
    }
    assert.deepStrictEqual({ ok: result.ok, checked: result.checked, skipReason: result.skipReason, files: result.files }, {
      ok: true, checked: 0, skipReason: 'flag_off', files: [],
    });
    assert.strictEqual(smoke.smokeEnabled(), true, 'and back to ON when the fixture restores the env');
  });

  test('fault injection: a child that never finishes is a TIMEOUT refusal, not a hang', async () => {
    const tree = mkTree('mms-hang-');
    write(path.join(tree.dir, CTM_DIR, 'lib', 'hang.js'), "'use strict';\nwhile (true) { /* never returns */ }\n");
    runOk(tree.dir, ['add', '-A']);
    runOk(tree.dir, ['commit', '-qm', 'hang']);

    // The child never returns, so ANY budget refuses, and the short one is what keeps the suite fast.
    const result = await smoke.moduleLoadSmoke({
      cwd: tree.dir, treeDir: tree.dir, base: tree.base, candidate: runOk(tree.dir, ['rev-parse', 'HEAD']),
      /* timing-keep: the never-returning child must be killed at once, not at the 60 s production default */
      timeoutMs: 2000,
    });
    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.error, 'timeout');
    assert.ok(result.files.includes(`${CTM_DIR}/lib/hang.js`));
  });

  test('a diff that cannot be read FAILS CLOSED (never "nothing changed")', async () => {
    const tree = mkTree('mms-baddiff-');
    const result = await smoke.moduleLoadSmoke({ cwd: tree.dir, base: tree.base, candidate: 'no-such-commit' });
    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.error, 'diff_failed');
    assert.deepStrictEqual(result.failures, []);
    // ... and no base/candidate at all is not a refusal: there is nothing to compare.
    const nothing = await smoke.moduleLoadSmoke({ cwd: tree.dir });
    assert.strictEqual(nothing.skipReason, 'no_candidate');
    assert.strictEqual(nothing.ok, true);
  });
});

describe('dependencies: the overlay borrows the MAIN checkout`s install', () => {
  test('a submitter worktree with no node_modules resolves packages through the main checkout', async () => {
    const tree = mkDepTree('mms-dep-');
    assert.ok(!fs.existsSync(path.join(tree.linked, 'node_modules')), 'the linked worktree has no install of its own');
    assert.ok(fs.existsSync(path.join(tree.dir, 'node_modules', 'fixture-pkg')), 'the main checkout has one');

    // `cwd`/`treeDir` are the LINKED worktree — the pre-fix smoke would refuse here with
    // `Cannot find module 'fixture-pkg'`, which is how nearly every merge-first landing would end.
    const result = await smoke.moduleLoadSmoke({
      cwd: tree.linked, treeDir: tree.linked, base: tree.base, candidate: tree.candidate, files: [tree.file],
    });
    assert.strictEqual(result.ok, true, `the main checkout's install resolves it: ${JSON.stringify(result.failures)}`);
    assert.deepStrictEqual(result.failures, []);
    assert.deepStrictEqual(result.skipped, []);
    assert.strictEqual(result.checked, 1);
    assert.strictEqual(result.warning, null);

    // The same tree with the install MOVED AWAY: the module cannot load, and that is an environment
    // fact — skipped with a warning, never a refusal.
    const away = path.join(tree.dir, 'node_modules.away');
    fs.renameSync(path.join(tree.dir, 'node_modules'), away);
    try {
      const missing = await smoke.moduleLoadSmoke({
        cwd: tree.linked, treeDir: tree.linked, base: tree.base, candidate: tree.candidate, files: [tree.file],
      });
      assert.strictEqual(missing.ok, true, 'a box without the install does not refuse the move');
      assert.deepStrictEqual(missing.failures, []);
      assert.deepStrictEqual(missing.skipped, [{ file: tree.file, package: 'fixture-pkg' }]);
      assert.match(missing.warning, /NOT loaded/);
      assert.match(missing.warning, /fixture-pkg/);
    } finally {
      fs.renameSync(away, path.join(tree.dir, 'node_modules'));
    }
  });

  test('a RELATIVE require that does not resolve is still a refusal, never a skip', async () => {
    const tree = mkTree('mms-relmiss-');
    const file = `${CTM_DIR}/lib/wants-sibling.js`;
    write(path.join(tree.dir, ...file.split('/')), "'use strict';\nmodule.exports = require('./no-such-sibling');\n");
    runOk(tree.dir, ['add', '-A']);
    runOk(tree.dir, ['commit', '-qm', 'wants-sibling']);

    const result = await smoke.moduleLoadSmoke({
      cwd: tree.dir, treeDir: tree.dir, base: tree.fixed, candidate: runOk(tree.dir, ['rev-parse', 'HEAD']), files: [file],
    });
    assert.strictEqual(result.ok, false, 'a path that does not resolve IS the tree');
    assert.deepStrictEqual(result.skipped, []);
    assert.deepStrictEqual(result.failures.map((failure) => failure.file), [file]);
    assert.match(result.failures[0].error, /Cannot find module '\.\/no-such-sibling'/);
  });

  test('the classification boundary: bare packages are deps, paths and builtins are not', () => {
    assert.strictEqual(smoke.packageNameOf('better-sqlite3'), 'better-sqlite3');
    assert.strictEqual(smoke.packageNameOf('pkg/lib/deep.js'), 'pkg');
    assert.strictEqual(smoke.packageNameOf('@scope/name/sub'), '@scope/name');
    for (const pathish of ['./x', '../x', '/abs/x', 'C:\\x', '', '@scope']) {
      assert.strictEqual(smoke.packageNameOf(pathish), null, `${JSON.stringify(pathish)} is not a package`);
    }
    assert.strictEqual(smoke.missingPackage("Cannot find module 'pkg'\nRequire stack:\n- /overlay/tree/a.js"), 'pkg');
    assert.strictEqual(smoke.missingPackage("Cannot find module 'node:fs'"), null);
    assert.strictEqual(smoke.missingPackage('./x.js: missingFacadeName is not defined'), null);
    assert.strictEqual(smoke.missingPackage('configure is not defined'), null);
  });
});

// npm workspaces install a package as a SYMLINK under the root `node_modules`
// (`node_modules/@x/shared -> ../../packages/shared`). The overlay links that `node_modules`, so under
// `--preserve-symlinks` a module reached by the bare name kept a path INSIDE `node_modules`; a
// relative require that climbs out of the workspace to the repository root (`../../tools/…`, the
// shape `packages/shared/brand-family.js` has) then resolved to `<overlay>/node_modules/tools/…` and
// the smoke refused a tree that loads. The consumer lives under CTM_DIR (the smoke checks only
// covered modules), the workspace package carries its own `name` in its `package.json`, and the
// directory name comes from the layout table (`packages/*` is declared in the fixture root package).
function mkWorkspacePackageTree(prefix) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(root);
  const dir = path.join(root, 'repo');
  fs.mkdirSync(dir);
  runOk(dir, ['init', '-q', '-b', 'main', '.']);
  runOk(dir, ['config', 'user.name', IDENTITY.GIT_AUTHOR_NAME]);
  runOk(dir, ['config', 'user.email', IDENTITY.GIT_AUTHOR_EMAIL]);

  const consumer = `${CTM_DIR}/lib/consumer.js`;
  const sharedPkg = `${SHARED_DIR}/package.json`;
  const thing = `${SHARED_DIR}/thing.js`;
  const tool = 'tools/core.js';

  write(path.join(dir, 'package.json'), `${JSON.stringify({ name: 'workspace-fixture', private: true, workspaces: ['packages/*'] }, null, 2)}\n`);
  write(path.join(dir, ...sharedPkg.split('/')), `${JSON.stringify({ name: '@x/shared', version: '1.0.0', main: 'thing.js' }, null, 2)}\n`);
  write(path.join(dir, ...thing.split('/')), "'use strict';\nmodule.exports = { core: require('../../tools/core') };\n");
  write(path.join(dir, ...tool.split('/')), "'use strict';\nmodule.exports = { flag: true };\n");
  write(path.join(dir, ...consumer.split('/')), "'use strict';\nmodule.exports = { v: 1 };\n");
  runOk(dir, ['add', '-A']);
  runOk(dir, ['commit', '-qm', 'base']);
  const base = runOk(dir, ['rev-parse', 'main']);

  // The candidate changes the consumer, which pulls the workspace package in by its bare name.
  write(path.join(dir, ...consumer.split('/')), "'use strict';\nmodule.exports = { v: 2, shared: require('@x/shared/thing') };\n");
  runOk(dir, ['add', '-A']);
  runOk(dir, ['commit', '-qm', 'candidate']);
  const candidate = runOk(dir, ['rev-parse', 'HEAD']);

  // The workspace install, untracked, exactly as npm workspaces leaves it: a symlink at the root
  // `node_modules` pointing back at the package directory.
  const scope = path.join(dir, 'node_modules', '@x');
  fs.mkdirSync(scope, { recursive: true });
  fs.symlinkSync(path.join('..', '..', ...SHARED_DIR.split('/')), path.join(scope, 'shared'), 'dir');

  return { dir, base, candidate, consumer, sharedPkg, thing, tool };
}

describe('a workspace package reached by bare name loads inside the overlay', () => {
  test('its repo-relative require resolves (the smoke does not refuse a tree that loads)', async () => {
    const tree = mkWorkspacePackageTree('mms-wspkg-');
    assert.ok(fs.lstatSync(path.join(tree.dir, 'node_modules', '@x', 'shared')).isSymbolicLink(), 'the workspace is installed as a symlink');

    const result = await smoke.moduleLoadSmoke({
      cwd: tree.dir, treeDir: tree.dir, base: tree.base, candidate: tree.candidate,
    });
    assert.strictEqual(result.ok, true, `a workspace package's own relative require resolves: ${JSON.stringify(result.failures)}`);
    assert.deepStrictEqual(result.failures, []);
    assert.deepStrictEqual(result.files, [tree.consumer]);
  });

  test('workspacePackageDirs maps each workspace name to its directory, and skips a dir with no manifest', () => {
    const tree = mkWorkspacePackageTree('mms-wspkg-map-');
    // A directory the `packages/*` glob matches but which declares no package.json is omitted — the
    // readJson failure path — not an error.
    write(path.join(tree.dir, 'packages', 'nomanifest', 'README.md'), 'no manifest\n');
    // Off the caller's disk (no candidate) ...
    assert.deepStrictEqual(smoke.workspacePackageDirs({ treeDir: tree.dir, source: null }), { '@x/shared': SHARED_DIR });
    // ... and off the candidate, through the same `git show` seam every other input uses.
    const fromCandidate = smoke.workspacePackageDirs({ treeDir: tree.dir, source: smoke.makeTreeSource(tree.dir, tree.candidate) });
    assert.deepStrictEqual(fromCandidate, { '@x/shared': SHARED_DIR });
  });

  test('workspacePackageDirs tolerates a malformed or absent root package.json (an empty map, never a throw)', () => {
    const tree = mkWorkspacePackageTree('mms-wspkg-bad-');
    write(path.join(tree.dir, 'package.json'), '{ not json');
    assert.deepStrictEqual(smoke.workspacePackageDirs({ treeDir: tree.dir, source: null }), {});
    // No package.json AND no `packages/` directory: the readdir failure path yields an empty map too.
    const bare = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mms-wspkg-none-')));
    tmpDirs.push(bare);
    assert.deepStrictEqual(smoke.workspacePackageDirs({ treeDir: bare, source: null }), {});
  });

  test('a genuine missing relative require inside the workspace package still refuses', async () => {
    const tree = mkWorkspacePackageTree('mms-wspkg-miss-');
    // The workspace module's own require points nowhere: the rewrite must never turn a real load
    // failure into a `deps_missing` skip.
    write(path.join(tree.dir, ...tree.thing.split('/')), "'use strict';\nmodule.exports = require('../../tools/nope');\n");
    runOk(tree.dir, ['add', '-A']);
    runOk(tree.dir, ['commit', '-qm', 'missing']);
    const head = runOk(tree.dir, ['rev-parse', 'HEAD']);

    const result = await smoke.moduleLoadSmoke({
      cwd: tree.dir, treeDir: tree.dir, base: tree.candidate, candidate: head, files: [tree.consumer],
    });
    assert.strictEqual(result.ok, false, 'a path that does not resolve IS the tree');
    assert.deepStrictEqual(result.skipped, []);
    assert.match(result.failures.map((failure) => failure.error).join(' '), /Cannot find module '\.\.\/\.\.\/tools\/nope'/);
  });
});

describe('merge-first refuses a train whose tree cannot load', () => {
  test('the members requeue with module_load_failed and the target does not move', async () => {
    const tree = mkTree('mms-2a-');
    // The train commit: a module that cannot be required (the fixture's own broken.js).
    runOk(tree.dir, ['checkout', '-q', '-b', 'train', tree.base]);
    write(path.join(tree.dir, CTM_DIR, 'lib', 'train.js'), "'use strict';\nmodule.exports = { configure: missingTrainName };\n");
    runOk(tree.dir, ['add', '-A']);
    runOk(tree.dir, ['commit', '-qm', 'train member']);
    const train = runOk(tree.dir, ['rev-parse', 'HEAD']);
    runOk(tree.dir, ['checkout', '-q', 'main']);

    // The queue root: one in-progress job, exactly as the runner would have left it.
    const root = path.join(tree.dir, '.git', 'landing');
    fs.mkdirSync(root, { recursive: true });
    queue.writeJob(root, { contract: 1, id: 'job-train-1', state: 'in_progress', branch: 'feature', tip: train, timestamps: { submitted: '2026-11-12T00:00:00.000Z' }, batch: { id: 'job-train-1', members: ['job-train-1'], attempt: 1, index: 0 } });

    const progress = [];
    // `mkTree` leaves main at its LAST commit (`fixed`), not at `base`: capture the ref itself so the
    // assertion is "nothing moved", not "main happens to equal the fixture's base".
    const targetBefore = runOk(tree.dir, ['rev-parse', 'main']);
    const result = await landTrainMembers({
      ctx: { root },
      config: { target: 'main', batch: { max: 4 } },
      deps: { progress: (line) => progress.push(line) },
      workdir: tree.dir,
      token: 'tok',
      jobId: 'job-train-1',
      base: tree.base,
      trainCommit: train,
      tree: tree.base,
      entries: [{ job: { id: 'job-train-1', tip: train, branch: 'feature' }, proof: 'p', checked: 1 }],
      lints: { ran: false, entries: [], cached: false, seconds: 0 },
      seconds: 0,
      rest: [],
    });

    assert.deepStrictEqual(result.settled, [], 'nothing was admitted');
    assert.deepStrictEqual(result.requeued, ['job-train-1'], 'the member goes back on the queue');
    assert.strictEqual(runOk(tree.dir, ['rev-parse', 'main']), targetBefore, 'the target did not move');
    assert.strictEqual(progress.length, 1);
    assert.match(progress[0], /merge-first refused — module load failed/);
    assert.ok(progress[0].includes(`${CTM_DIR}/lib/train.js: missingTrainName is not defined`), progress[0]);
    assert.match(progress[0], /1 member\(s\) requeued, target unchanged/);

    // The job is `queued` again — never ejected (a load failure is the submitter's to fix).
    assert.strictEqual(queue.readJob(root, 'job-train-1').state, 'queued');
    const rows = fs.readdirSync(path.join(root, 'metrics')).filter((name) => name.endsWith('.jsonl'))
      .flatMap((name) => fs.readFileSync(path.join(root, 'metrics', name), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)));
    assert.ok(rows.some((row) => row.reason === 'module_load_failed' && row.jobId === 'job-train-1'), `the requeue row names the reason: ${JSON.stringify(rows)}`);
  });

  // `admitTrain` runs this SAME smoke
  // BEFORE its lint pass and passes `smokeChecked: true` down here, so the smoke is not run twice on the
  // happy path. A caller that passes the flag must therefore see NO smoke — proof the early call is the
  // one that decides, and that the seam this file pins is still reachable directly (no flag).
  test('`smokeChecked: true` is a no-op — the admission already ran the smoke before its lint', async () => {
    const tree = mkTree('mms-7a-skip-');
    runOk(tree.dir, ['checkout', '-q', '-b', 'train', tree.base]);
    write(path.join(tree.dir, CTM_DIR, 'lib', 'train.js'), "'use strict';\nmodule.exports = { configure: missingTrainName };\n");
    runOk(tree.dir, ['add', '-A']);
    runOk(tree.dir, ['commit', '-qm', 'train member']);
    const train = runOk(tree.dir, ['rev-parse', 'HEAD']);
    runOk(tree.dir, ['checkout', '-q', 'main']);
    const root = path.join(tree.dir, '.git', 'landing');
    fs.mkdirSync(root, { recursive: true });
    queue.writeJob(root, { contract: 1, id: 'job-train-skip', state: 'in_progress', branch: 'feature', tip: train, timestamps: { submitted: '2026-11-12T00:00:00.000Z' } });

    const progress = [];
    const result = await landTrainMembers({
      ctx: { root },
      config: { target: 'main', batch: { max: 4 } },
      deps: { progress: (line) => progress.push(line) },
      workdir: tree.dir,
      token: 'tok',
      jobId: 'job-train-skip',
      base: tree.base,
      trainCommit: train,
      tree: tree.base,
      entries: [{ job: { id: 'job-train-skip', tip: train, branch: 'feature' }, proof: 'p', checked: 1 }],
      lints: { ran: false, entries: [], cached: false, seconds: 0 },
      seconds: 0,
      rest: [],
      smokeChecked: true,
    });

    assert.ok(!progress.some((line) => /module load failed/.test(line)), `the smoke never ran: ${JSON.stringify(progress)}`);
    assert.ok(!result.requeued.includes('job-train-skip'), 'and nothing was requeued for a load failure');
  });

  test('the ordering is fixed — admitTrain smokes the train BEFORE it lints it', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'landing', 'merge-first.js'), 'utf8');
    const start = src.indexOf('async function admitTrain(');
    const end = src.indexOf('\n// The draw loop');
    assert.ok(start >= 0 && end > start, 'the source still has an admitTrain body between its markers');
    const admit = src.slice(start, end);
    const smokeAt = admit.indexOf('refuseIfUnloadable({ ctx, deps, workdir, entries: inTrain');
    const lintAt = admit.indexOf('await mergedTreeLints({ workdir, config, root: ctx.root, jobId, commit: builtTrain.train');
    assert.ok(smokeAt >= 0, 'admitTrain calls the module-load smoke');
    assert.ok(lintAt >= 0, 'admitTrain runs the merged-tree lint');
    assert.ok(smokeAt < lintAt, `the smoke (at ${smokeAt}) must precede the lint (at ${lintAt})`);
    assert.match(admit, /if \(smoke\) return done\(smoke\)/, 'and a smoke refusal returns before the lint');
  });
});

// - the real-commit replay ----------------------------------------------------------
//
// The replay cases need a pinned base/candidate pair; a clone that does not carry them skips these
// cases rather than failing them, so a shallow or exported tree runs the skip path.
const I3_CANDIDATE = '0000000000';
const I3_BASE = '0000000001';
const FAST_BASE = '0000000002';
const FAST_CANDIDATE = '0000000003';

function hasCommit(ref) {
  return runGit(REPO_ROOT, ['cat-file', '-e', `${ref}^{commit}`]).status === 0;
}

describe('the replay on real commits', () => {
  test(`the candidate names${CTM_DIR}/lib/api/machines.js`, async (t) => {
    if (!hasCommit(I3_CANDIDATE) || !hasCommit(I3_BASE)) {
      t.skip(`${I3_CANDIDATE}/${I3_BASE} are not in this clone`);
      return;
    }
    const file = `${CTM_DIR}/lib/api/machines.js`;
    // The full range is large (one `git show` each); the file set is pinned here so the case
    // stays a unit test, and the diff half is asserted separately below.
    const changed = smoke.changedFiles(REPO_ROOT, I3_BASE, I3_CANDIDATE);
    assert.ok(changed.includes(file), `${file} is part of the candidate diff`);
    assert.ok(changed.length > 100, `the landing was a large one: ${changed.length} paths`);

    const result = await smoke.moduleLoadSmoke({ cwd: REPO_ROOT, treeDir: REPO_ROOT, base: I3_BASE, candidate: I3_CANDIDATE, files: [file] });
    assert.strictEqual(result.ok, false, 'the candidate was a load failure');
    assert.deepStrictEqual(result.failures.map((failure) => failure.file), [file]);
    if (fs.existsSync(path.join(REPO_ROOT, 'node_modules'))) {
      // With the tree's dependencies installed, the failure is the ReferenceError itself.
      assert.match(result.failures[0].error, /is not defined/);
    }
  });

  test('the measured wall time of the fast range is reported and stays bounded', async (t) => {
    if (!hasCommit(FAST_BASE) || !hasCommit(FAST_CANDIDATE)) {
      t.skip(`${FAST_BASE}/${FAST_CANDIDATE} are not in this clone`);
      return;
    }
    const result = await smoke.moduleLoadSmoke({ cwd: REPO_ROOT, treeDir: REPO_ROOT, base: FAST_BASE, candidate: FAST_CANDIDATE });
    const slowest = result.modules.slice().sort((left, right) => right.ms - left.ms);
    t.diagnostic(`${FAST_BASE}..${FAST_CANDIDATE}: ok=${result.ok} checked=${result.checked} ms=${result.ms}; slowest ${slowest.slice(0, 5).map((entry) => `${entry.file}:${entry.ms}ms`).join(', ')}`);
    assert.strictEqual(result.ok, true, `the fast range loads: ${JSON.stringify(result.failures)}`);
    assert.strictEqual(result.checked, result.files.length);
    assert.ok(result.checked > 0, 'the range changed at least one covered module');
    // The budget: a smoke that costs minutes would be a different feature; the range stays well
    // under the 15 s bound.
    assert.ok(result.ms < 15_000, `the smoke must stay well under the 15 s budget:${result.ms} ms`);
  });
});
