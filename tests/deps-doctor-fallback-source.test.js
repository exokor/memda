'use strict';
// @test-inputs: ../tools/deps-doctor.js
// The PER-PROJECT dependency source. A committing worktree can carry installs for only SOME TREE_SUBS trees -- whoever set the
// worktree up linked a few by hand -- and one source for all of them then skips the rest with
// `source-absent`, failing the gate's deps phase (exit 76) although the canonical checkout has a
// complete install for every one of them (observed when only part of the workspace was linked).
//
// planWorktreeDeps therefore chooses PER TREE: this tree's own install when it satisfies the
// manifest; else `fallbackSource` (the canonical checkout) for THAT tree when it does; else this
// tree, exactly as before -- so `fallbackSource: null` (the default, for every earlier caller) is
// byte-for-byte the old plan. The remedy line names a dir the reader can still reach.
//
// Every fixture is a throwaway directory under os.tmpdir(), removed in after(); nothing is written
// into this checkout. The sub directory names come from tools/lib-repo-layout.js rather than being
// spelled, so this file passes tools/layout-literal-lint.js in the tools tree and in the OSS export,
// where those directories are renamed and moved.
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const depsDoctor = require('../tools/deps-doctor.js');
const { projectDirs } = require('../tools/lib-repo-layout.js');
const { binScript, resolveAgentDir } = require('../packages/shared/repo-root.js');

const REPO_ROOT = path.resolve(__dirname, '..');
const CTM = projectDirs(REPO_ROOT).ctm;
// The agent project's directory name comes from packages/shared/repo-root.js's own probe, never a literal: it
// is the agent directory HERE and a renamed/moved one in the OSS export (layout-literal-lint).
const AGENT = path.relative(REPO_ROOT, resolveAgentDir(__dirname, { root: REPO_ROOT }));
const SUBS = [CTM, AGENT];
const DOCTOR = binScript('deps-doctor.js', __dirname);

const TEMP_DIRS = [];

function mkTmp(tag) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `deps-fallback-${tag}-`)));
  TEMP_DIRS.push(dir);
  return dir;
}

after(() => {
  for (const dir of TEMP_DIRS) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch (error) {
 /* expected: the runner removed a fixture first, or the OS already reaped it */
    }
  }
  TEMP_DIRS.length = 0;
});

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

/** The one declared dependency of the fixture package dir `sub`. */
function depName(sub) {
  return `${sub === '' ? 'root' : sub.replace(/[^a-z0-9]+/gi, '-')}-dep`;
}

/**
 * A fixture checkout: one package dir per sub, each declaring exactly one (external) dependency.
 * - `noInstall` -- package.json only: a tree nobody has linked in this checkout;
 * - `missingDep` -- node_modules exists but does NOT carry the declared dependency (the partial
 * install a half-linked worktree has).
 * Every other sub gets a complete install.
 */
function makeCheckout(tag, subs, { noInstall = [], missingDep = [] } = {}) {
  const root = mkTmp(tag);
  for (const sub of subs) {
    writeJson(path.join(root, sub, 'package.json'), {
      name: `fixture-${sub === '' ? 'root' : sub}`,
      version: '0.0.0',
      private: true,
      dependencies: { [depName(sub)]: '^1.0.0' },
    });
    if (noInstall.includes(sub)) continue;
    const nm = path.join(root, sub, 'node_modules');
    const name = missingDep.includes(sub) ? 'unrelated' : depName(sub);
    writeJson(path.join(nm, name, 'package.json'), { name, version: '1.0.0' });
  }
  return root;
}

/** A checkout the plan may borrow FROM: package dirs and no installs of its own. */
function makeDisposableTree(tag, subs) {
  return makeCheckout(tag, subs, { noInstall: subs });
}

function runCli(args) {
  const res = spawnSync(process.execPath, [DOCTOR, ...args], { encoding: 'utf8' });
  return { status: res.status, output: `${res.stdout || ''}${res.stderr || ''}` };
}

/** The plan's links for one sub -- asserted whole, so an extra (or missing) field is a failure. */
function linksFor(plan, sub) {
  return plan.links.filter((link) => link.sub === sub);
}

// ---------------------------------------------------------------------------
// The per-tree choice itself
// ---------------------------------------------------------------------------

test('a tree whose own install does not satisfy its manifest is linked from the fallback source', () => {
  const source = makeCheckout('a-src', SUBS, { missingDep: [AGENT] });
  const fallback = makeCheckout('a-fallback', SUBS);
  const target = makeDisposableTree('a-target', SUBS);

  const plan = depsDoctor.planWorktreeDeps({ source, fallbackSource: fallback, target, subs: SUBS });

  assert.deepEqual(
    linksFor(plan, AGENT),
    [{
      sub: AGENT,
      dst: path.join(target, AGENT, 'node_modules'),
      src: path.join(fallback, AGENT, 'node_modules'),
      wholesale: true,
      fallback: true,
      reason: depName(AGENT),
    }],
    'the incomplete install is not used; the fallback copy is, and the link says why',
  );
  assert.deepEqual(
    linksFor(plan, CTM),
    [{ sub: CTM, dst: path.join(target, CTM, 'node_modules'), src: path.join(source, CTM, 'node_modules'), wholesale: true }],
    'a tree this checkout has installed completely still comes from THIS checkout',
  );
  assert.deepEqual(plan.skipped, []);
});

test('a tree with no install here at all is linked from a complete fallback copy', () => {
  const source = makeCheckout('a2-src', SUBS, { noInstall: [AGENT] });
  const fallback = makeCheckout('a2-fallback', SUBS);
  const target = makeDisposableTree('a2-target', SUBS);

  const plan = depsDoctor.planWorktreeDeps({ source, fallbackSource: fallback, target, subs: SUBS });
  const [link] = linksFor(plan, AGENT);

  assert.equal(link.fallback, true);
  assert.equal(link.reason, 'source-absent', 'nothing was installed here, so there is no dep name to blame');
  assert.equal(link.src, path.join(fallback, AGENT, 'node_modules'));
  assert.deepEqual(plan.skipped, [], 'source-absent must not survive when the fallback can satisfy the tree');
});

// ---------------------------------------------------------------------------
// No fallback, or no fallback that helps -> today's plan
// ---------------------------------------------------------------------------

test('with neither copy complete the plan keeps today\'s source, or today\'s source-absent skip', () => {
 // (i) this tree HAS an install that does not satisfy the manifest, and so does the fallback: the
 // source is used, exactly as it was before this option existed (no silent switch to a worse copy).
  const sourceA = makeCheckout('b-src', SUBS, { missingDep: [AGENT] });
  const fallbackA = makeCheckout('b-fallback', SUBS, { missingDep: [AGENT] });
  const targetA = makeDisposableTree('b-target', SUBS);
  const planA = depsDoctor.planWorktreeDeps({ source: sourceA, fallbackSource: fallbackA, target: targetA, subs: SUBS });
  assert.deepEqual(linksFor(planA, AGENT), [
    { sub: AGENT, dst: path.join(targetA, AGENT, 'node_modules'), src: path.join(sourceA, AGENT, 'node_modules'), wholesale: true },
  ]);
  assert.deepEqual(planA.skipped, []);

 // (ii) neither copy has an install: today's `source-absent` skip, naming no fallback at all.
  const sourceB = makeCheckout('b2-src', SUBS, { noInstall: [AGENT] });
  const fallbackB = makeCheckout('b2-fallback', SUBS, { noInstall: [AGENT] });
  const targetB = makeDisposableTree('b2-target', SUBS);
  const planB = depsDoctor.planWorktreeDeps({ source: sourceB, fallbackSource: fallbackB, target: targetB, subs: SUBS });
  assert.deepEqual(planB.skipped, [{ sub: AGENT, reason: 'source-absent' }]);
  assert.deepEqual(linksFor(planB, AGENT), []);
});

test('fallbackSource: null is the plan without a fallback, exactly, for every fixture', () => {
  const fixtures = [
 // A partially-installed tree, a tree nobody linked here at all, and a fully-installed one whose
 // fallback is worse -- every direction the choice can go.
    { source: makeCheckout('c1-src', SUBS, { missingDep: [AGENT] }), fallback: makeCheckout('c1-fallback', SUBS), moves: true },
    { source: makeCheckout('c2-src', SUBS, { noInstall: [AGENT] }), fallback: makeCheckout('c2-fallback', SUBS), moves: true },
    { source: makeCheckout('c3-src', SUBS), fallback: makeCheckout('c3-fallback', SUBS, { noInstall: [AGENT] }), moves: false },
  ];
  for (const { source, fallback, moves } of fixtures) {
    const target = makeDisposableTree('c-target', SUBS);
    const today = depsDoctor.planWorktreeDeps({ source, target, subs: SUBS });
    const explicitNull = depsDoctor.planWorktreeDeps({ source, fallbackSource: null, target, subs: SUBS });
    assert.deepEqual(explicitNull, today, `fallbackSource: null changed the plan for ${path.basename(source)}`);
    assert.equal(JSON.stringify(explicitNull), JSON.stringify(today), 'not one key, in one position, differs');
    const withFallback = depsDoctor.planWorktreeDeps({ source, fallbackSource: fallback, target, subs: SUBS });
    if (moves) {
 // ... and those fixtures are not vacuous: offering the fallback really does move that tree.
      assert.notDeepEqual(withFallback, today, `the fixture ${path.basename(source)} never exercises the fallback`);
    } else {
      assert.deepEqual(withFallback, today, 'an install this checkout has is never displaced by a fallback copy');
    }
  }
});

test('the plan without a fallback object is unchanged in shape (no new keys, no fallback field)', () => {
  const source = makeCheckout('d-src', SUBS);
  const target = makeDisposableTree('d-target', SUBS);
  assert.deepEqual(depsDoctor.planWorktreeDeps({ source, target, subs: SUBS }), {
    links: [
      { sub: CTM, dst: path.join(target, CTM, 'node_modules'), src: path.join(source, CTM, 'node_modules'), wholesale: true },
      { sub: AGENT, dst: path.join(target, AGENT, 'node_modules'), src: path.join(source, AGENT, 'node_modules'), wholesale: true },
    ],
    mirror: [],
    rebinds: [],
    conversions: [],
    skipped: [],
    missingTargets: [],
    rejected: [],
    stale: [],
  });
});

// ---------------------------------------------------------------------------
// A WORKSPACE root is a rebind requirement, not a wholesale borrow
// ---------------------------------------------------------------------------

// The root manifest pins its packages the npm-workspace way (`"workspaces": ["packages/*"]`) and
// declares no `file:` dependency, so reading only `file:` made the materializer borrow the WHOLE
// root node_modules -- and npm's workspace links inside it (`node_modules/@memda/shared ->
// ../packages/shared`) then resolved `@memda/*` into the SOURCE checkout. That is the same "the gate
// would exercise bytes it never claimed to test" failure a `file:` directory is already rebound to
// prevent (hermetic-env-parity expected the live checkout's
// shim dir while the child it spawned ran with the worktree's; storage-schema-sync and
// memda-mcp-auto-config failed the same way). Only the in-repo members move; third-party modules
// are still shared from the install.
test('a workspace root rebinds its members to the TARGET tree and still shares third-party modules', () => {
  const source = mkTmp('e-src');
  const target = mkTmp('e-target');
 // The workspace pattern comes off the layout table's own project dir, never a literal.
  const pattern = `${path.dirname(CTM)}/*`;
  const members = [[CTM, '@fixture/ctm'], [AGENT, '@fixture/agent']];

  for (const [root, install] of [[source, true], [target, false]]) {
    writeJson(path.join(root, 'package.json'), { name: 'fixture-root', version: '0.0.0', private: true, workspaces: [pattern] });
    for (const [sub, name] of members) writeJson(path.join(root, sub, 'package.json'), { name, version: '0.0.0' });
    if (!install) continue;
 // npm's workspace links, pointing into the SOURCE tree, beside an ordinary third-party module.
    writeJson(path.join(root, 'node_modules', 'leftpad', 'package.json'), { name: 'leftpad', version: '1.0.0' });
    for (const [sub, name] of members) {
      const link = path.join(root, 'node_modules', ...name.split('/'));
      fs.mkdirSync(path.dirname(link), { recursive: true });
      fs.symlinkSync(path.join(root, sub), link);
    }
  }

  const plan = depsDoctor.planWorktreeDeps({ source, target, subs: [''] });

  assert.deepEqual(plan.mirror, [''], 'a workspace root is mirrored, never one wholesale link');
  assert.equal(plan.links.some((link) => link.wholesale), false, 'nothing at the root is borrowed wholesale');
  for (const [sub, name] of members) {
    const link = plan.links.find((l) => l.sub === '' && l.name === name);
    assert.ok(link, `${name} must be linked into the target`);
    assert.equal(link.src, path.join(target, sub), `${name} must resolve to the TARGET tree's own copy`);
    assert.ok(
      plan.rebinds.some((r) => r.name === name && r.src === path.join(target, sub)),
      `${name} must be rebound to the target tree`,
    );
  }
  assert.equal(
    plan.links.find((l) => l.sub === '' && l.name === 'leftpad').src,
    path.join(source, 'node_modules', 'leftpad'),
    'a third-party module is still shared from the install',
  );
  assert.deepEqual(plan.missingTargets, [], 'both members exist in the target');
});

// ---------------------------------------------------------------------------
// The CLI surface: the remedy line names a directory the reader can reach
// ---------------------------------------------------------------------------

test('--remedy-root moves the remedy prefix out of a throwaway tree, and changes nothing without it', () => {
  const stagedPkg = path.join('/t', 'staged', 'ctm-relay');
  const relocated = path.join('/w', 'ctm-relay');

  assert.equal(depsDoctor.remedyFor(stagedPkg, { treeRoot: '/t/staged', remedyRoot: '/w' }), `npm --prefix ${relocated} install --no-save`);
  assert.equal(depsDoctor.remedyFor(stagedPkg), `npm --prefix ${stagedPkg} install --no-save`, 'no options == today');
  assert.equal(
    depsDoctor.remedyFor(stagedPkg, { treeRoot: '/t/staged' }),
    `npm --prefix ${stagedPkg} install --no-save`,
    'a treeRoot without a remedyRoot relocates nothing',
  );
  assert.equal(
    depsDoctor.remedyFor('/elsewhere/pkg', { treeRoot: '/t/staged', remedyRoot: '/w' }),
    'npm --prefix /elsewhere/pkg install --no-save',
    'a dir OUTSIDE treeRoot is never rewritten into the remedy root',
  );
});

test('CLI: --tree --remedy-root prints the reachable package dir; without it, today\'s line', () => {
  const staged = mkTmp('cli-staged');
  const remedyRoot = mkTmp('cli-remedy');
  writeJson(path.join(staged, CTM, 'package.json'), { name: 'cli-fixture', version: '0.0.0', dependencies: { 'ghost-dep': '^1.0.0' } });

  const plain = runCli(['--tree', staged]);
  assert.equal(plain.status, 76, plain.output);
  assert.ok(plain.output.includes(`--prefix ${path.join(staged, CTM)}`), plain.output);

  const relocated = runCli(['--tree', staged, '--remedy-root', remedyRoot]);
  assert.equal(relocated.status, 76, relocated.output);
  assert.ok(relocated.output.includes(`--prefix ${path.join(remedyRoot, CTM)}`), relocated.output);
  assert.ok(!relocated.output.includes(path.join(staged, CTM)), `the staged dir is gone by the time the line is read:\n${relocated.output}`);
});

test('CLI: --materialize --fallback-source borrows the incomplete tree and says so, verbatim', () => {
  const source = makeCheckout('cli-src', SUBS, { noInstall: [AGENT] });
  const fallback = makeCheckout('cli-fallback', SUBS);
  const target = makeDisposableTree('cli-target', SUBS);

  const res = runCli(['--materialize', '--source', source, '--fallback-source', fallback, '--target', target]);

  assert.equal(res.status, 0, res.output);
  assert.ok(
    res.output.includes(`deps: materialize ${AGENT} borrow ${path.join(fallback, AGENT, 'node_modules')} (worktree copy incomplete: source-absent)`),
    res.output,
  );
  assert.ok(res.output.includes(`deps: materialize ${CTM} borrow ${path.join(source, CTM, 'node_modules')}`), res.output);
  assert.equal(
    fs.realpathSync(path.join(target, AGENT, 'node_modules')),
    fs.realpathSync(path.join(fallback, AGENT, 'node_modules')),
    'the link really points at the fallback install',
  );
});
