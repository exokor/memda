'use strict';
// The INSTALLED v2 publication
// hooks — installer and pinned driver — driven against scratch Git worlds.
//
// Extracted from tests-integration/landing-ref-guard.test.js so that file stays under its 70% size warning
// without adding a test file or a
// ceiling. Registration is STATIC: the test file requires this module literally and calls
// `registerInstalledHooksSuite(fixtures)` once, so the test plan's import reach sees every case.
//
// Everything here is PRODUCTION code (the installer, the dispatch and the driver) plus scratch fixtures
// under os.tmpdir(); the world it builds is a throwaway repository whose committed tree carries THIS
// checkout's landing library and driver, so the runtime pin can materialize a real pinned engine. main then
// moves through a genuine `git update-ref`, and every fault case injects its failure deterministically
// (an fs double, a fake git runner, a fake pin reader) — no timing, no sleeps, no host state.

const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { describe, test } = require('node:test');

const guardInstall = require('../../lib/landing/guard-install');
const eventualHooksInstall = require('../../lib/landing/eventual-hooks-install');
const journal = require('../../lib/landing/journal');
const publicationStore = require('../../lib/landing/publication-store');
const landingState = require('../../lib/landing/state');
const runtimePin = require('../../lib/landing/runtime-pin');
const pinGate = require('../../lib/landing/gate');
const { loadTargetLandingConfig, gatesHash } = require('../../lib/landing/config');
const { resolveAgentDir, BIN_DIR_CANDIDATES, BIN_PROBE_SCRIPTS } = require('@memda/shared/repo-root.js');
// The driver itself: the fault cases below drive its exported surface in-process, and its `main()` takes
// every process-shaped input (input bytes, env, cwd, ppid, spawn, runGit, deps) as an option.
const publicationHook = require('../../bin/publication-hook');

const trustedRepos = require('../../lib/trusted-repos');

// This suite loads the repo-local `.ctm.json` policy IN PROCESS (`pinWorld`), and a
// repo-local policy applies only when the directory that holds it is trusted. Every scratch repo the
// suite makes is therefore trusted for THIS process — the child-process half of the same rule lives in
// tests/helpers/landing-world.js's loopback CTM. The list is live, so a world created later is trusted
// by the time the loader runs.
const trustedDirs = new Set();
function trustRepo(dir) {
  trustedDirs.add(fs.realpathSync(dir));
  trustedRepos.configure({ getSetting: (key, fallback) => (key === trustedRepos.SETTING_KEY ? [...trustedDirs] : fallback) });
}

const V2_MARKER = eventualHooksInstall.WRAPPER_MARKER;
const V2_HOOKS = eventualHooksInstall.HOOK_NAMES;
const DRIVER_REL = `${runtimePin.PROJECT_DIR}/bin/publication-hook.js`;
// The pinned engine's landing train resolves the agent project directory AT MODULE LOAD
// (`lib/landing/train.js`: `layoutRel(resolveAgentDir(__dirname, { root: LAYOUT_ROOT }))`), so the tree
// the pin materializes must carry the agent project's package manifest or every run of the pinned driver
// refuses AGENT_DIR_NOT_FOUND. The directory is ASKED FOR, never spelled — `packages/agent/` in this checkout,
// `packages/agent/` in the OSS export — so the fixture repository keeps whichever layout the tree it
// copies from really has.
const AGENT_MANIFEST_REL = path.relative(
  runtimePin.LAYOUT_ROOT,
  path.join(resolveAgentDir(__dirname, { root: runtimePin.LAYOUT_ROOT }), 'package.json'),
).split(path.sep).join('/');
// The shared workspace package this harness's own files resolve — `packages/shared/repo-root.js` in this checkout,
// `@memda/shared/repo-root.js` in the OSS export, where the moved packages' relative edges become PACKAGE-NAME
// requires (the export transform). Both spellings come from the resolved module itself, never from a
// literal: the manifest beside it carries the name name-based resolution matches (`@memda/shared` here and in the
// export), and runtimePin.LAYOUT_ROOT is the same root the engine files come from.
//
// Its DIRECTORY is derived through the workspace LINK, never through realpath. `require.resolve` already answers
// with the realpath, which leaves this tree the moment `node_modules` is itself a symlink to another checkout —
// exactly how a deflake run materializes its source (tools/deflake-source-snapshot.js:560-572 links the
// snapshot's node_modules to `fs.realpathSync(origin/node_modules)`). Every tree-relative path built from that
// escape then left the fixture: copyEngine wrote the fixture's packages/shared OUTSIDE its own repo (so the
// commit the pin materializes never carried it), and linkPinnedShared read `<pinned>/../../packages/shared/
// package.json` — i.e. `<repo>/.git/landing/packages/shared/package.json`, ENOENT — failing every v2 case.
// Reading the link's own stored (relative) target off the LOGICAL `<root>/node_modules/<name>` path keeps the
// answer inside whichever tree is really running.
const SHARED_RESOLVED = require.resolve('@memda/shared/repo-root.js');
const SHARED_NAME = JSON.parse(fs.readFileSync(path.join(path.dirname(SHARED_RESOLVED), 'package.json'), 'utf8')).name;
if (typeof SHARED_NAME !== 'string' || SHARED_NAME === '') {
  throw new Error(`SHARED_PACKAGE_NAME_MISSING: ${SHARED_RESOLVED} names no package`);
}
const SHARED_LINK = path.join(runtimePin.LAYOUT_ROOT, 'node_modules', ...SHARED_NAME.split('/'));
// A workspace member is a symlink into the tree; its target is stored RELATIVE to the link's directory, so
// resolving it against the LOGICAL link keeps the answer tree-relative. A real directory under node_modules is
// the run-time copy this fixture never commits (the guard below refuses it), not a workspace member.
const SHARED_DIR_ABS = fs.lstatSync(SHARED_LINK).isSymbolicLink()
  ? path.resolve(path.dirname(SHARED_LINK), fs.readlinkSync(SHARED_LINK))
  : fs.realpathSync(SHARED_LINK);
const SHARED_DIR_REL = path.relative(runtimePin.LAYOUT_ROOT, SHARED_DIR_ABS).split(path.sep).join('/');
const SHARED_FILE_REL = `${SHARED_DIR_REL}/${path.basename(SHARED_RESOLVED)}`;
const SHARED_MANIFEST_REL = `${SHARED_DIR_REL}/package.json`;
// A workspace package is a directory of the tree. An installed copy under node_modules is a run-time path
// this fixture never commits, so it is a precondition of the fixture, not a case to paper over.
if (SHARED_DIR_REL.split('/').includes('node_modules')) {
  throw new Error(`SHARED_PACKAGE_NOT_A_WORKSPACE: ${SHARED_RESOLVED} resolves inside node_modules`);
}
// The REPOSITORY ROOT's own identity, copied into the fixture commit the pin materializes. The pin
// materializes a REAL `git worktree add` checkout of the pinned commit — the WHOLE tree — so that
// checkout carries the repo-root manifest and a repo-root script directory, and `packages/shared/repo-root.js`
// resolves the root from exactly those: `resolveRepoRoot` walks to the first `package.json` carrying
// the `memdaRuntime` marker, and `resolveBinDir` names the bin directory by a
// `<root>/{bin,tools}/<BIN_PROBE_SCRIPTS>` probe. An engine module the pinned DRIVER loads that names
// the repo root from its own `__dirname` — the load-time require chain `integration-hook-policy ->
// runtime-pin -> gate -> verifier-unmeasured -> triage -> lint-chain-tree` reaches
// `lib/landing/lint-chain-tree.js`'s module-level `binDirName(__dirname)`
// — therefore refuses `REPO_ROOT_NOT_FOUND`/`BIN_DIR_NOT_FOUND` in a fixture that omits them, exactly
// as unmodified production never does. The probe file is ASKED FOR, never spelled: the export moves
// `bin/` to `tools/`.
const ROOT_MANIFEST_REL = 'package.json';
if (!fs.existsSync(path.join(runtimePin.LAYOUT_ROOT, ROOT_MANIFEST_REL))) {
  throw new Error(`ROOT_MANIFEST_NOT_FOUND: ${path.join(runtimePin.LAYOUT_ROOT, ROOT_MANIFEST_REL)}`);
}
const ROOT_BIN_PROBE_REL = BIN_DIR_CANDIDATES
  .flatMap((dir) => BIN_PROBE_SCRIPTS.map((probe) => `${dir}/${probe}`))
  .find((rel) => fs.existsSync(path.join(runtimePin.LAYOUT_ROOT, rel)));
if (ROOT_BIN_PROBE_REL === undefined) {
  throw new Error(`ROOT_BIN_PROBE_NOT_FOUND: ${runtimePin.LAYOUT_ROOT} (no ${BIN_DIR_CANDIDATES.join(' or ')}/{${BIN_PROBE_SCRIPTS.join(',')}})`);
}
// `lib/env-flags.js` is a thin re-export of the repo-level env-flags core (`tools/lib-env-flags-core.js` in
// this checkout; the export moves `bin/`). Ask the loaded module which file it really required instead of
// spelling the path, the same way the shared package above is resolved. Every landing module that reads a flag
// (window, triage, batch-runner, gate) loads it, so a pinned checkout without it cannot run the driver. The
// require inside lib/env-flags.js is RELATIVE, so this file is always the running tree's own copy (realpath
// only normalizes it; it never leaves the tree the way the node_modules-backed shared package can).
require('../../lib/env-flags');
const ENV_FLAGS_MODULE = require.resolve('../../lib/env-flags');
const ENV_FLAGS_CORE = require.cache[ENV_FLAGS_MODULE].children
  .map((child) => child.filename)
  .find((file) => path.basename(file).startsWith('lib-env-flags-core'));
if (!ENV_FLAGS_CORE) throw new Error(`ENV_FLAGS_CORE_NOT_FOUND: ${ENV_FLAGS_MODULE} required no lib-env-flags-core module`);
const ENV_FLAGS_CORE_REL = path.relative(fs.realpathSync(runtimePin.LAYOUT_ROOT), fs.realpathSync(ENV_FLAGS_CORE)).split(path.sep).join('/');
// The pinned engine's own sources, copied into the fixture commit: what the pin materializes must be a
// checkout that can really run the driver, requires and all.
const ENGINE_FILES = [
  `${runtimePin.PROJECT_DIR}/lib/landing`,
  `${runtimePin.PROJECT_DIR}/lib/project-config.js`,
  `${runtimePin.PROJECT_DIR}/lib/trusted-repos.js`,
  `${runtimePin.PROJECT_DIR}/lib/session-workspace-binding.js`,
  `${runtimePin.PROJECT_DIR}/lib/hub-bridge-put-op.js`,
  `${runtimePin.PROJECT_DIR}/lib/data-dir.js`,
  `${runtimePin.PROJECT_DIR}/lib/env-flags.js`,
  ENV_FLAGS_CORE_REL,
  // The repository root's own identity (see ROOT_MANIFEST_REL / ROOT_BIN_PROBE_REL above): the
  // `memdaRuntime` manifest a real pinned checkout carries at its root, and the repo-root script probe
  // `resolveBinDir` names the bin directory by. Without them the pinned driver's load-time repo-root
  // walk (lint-chain-tree.js) refuses REPO_ROOT_NOT_FOUND even though production carries both.
  ROOT_MANIFEST_REL,
  ROOT_BIN_PROBE_REL,
  // lib/landing/queue-holds.js requires it (the hold's attention record); node:crypto only.
  `${runtimePin.PROJECT_DIR}/lib/attention.js`,
  runtimePin.RELATIVE_CLI,
  DRIVER_REL,
  // The shared workspace package the pinned engine requires: the module itself and the manifest that names
  // it, so the checkout holds a real package a package-name require can resolve.
  SHARED_FILE_REL,
  SHARED_MANIFEST_REL,
  // lib/landing/train.js and warm-child.js stop their children through the platform seam;
  // node built-ins only.
  `${SHARED_DIR_REL}/platform/process-tree.js`,
  // ...and process-tree.js enumerates the tree through its sibling (the win32 taskkill
  // fallback expands the pid into its descendants), so the checkout must carry it too; node built-ins only.
  // Without it the pinned driver dies at load: MODULE_NOT_FOUND './proc-info.js'.
  `${SHARED_DIR_REL}/platform/proc-info.js`,
  // lib/session-workspace-binding.js (reached through lib/landing/config.js -> project-config ->
  // trusted-repos) reads the home directory through the platform seam (Windows); node built-ins only.
  `${SHARED_DIR_REL}/platform/fs-path.js`,
  // ...which delegates its path rules to the one client/server implementation; no requires.
  `${runtimePin.PROJECT_DIR}/public/js/core/fs-path.js`,
  // lib/landing/config.js -> forward-pool-transport.js dials the pool through the shared egress proxy.
  `${SHARED_DIR_REL}/network/egress-proxy.js`,
  // The manifest the pinned train's module-load probe reads (see AGENT_MANIFEST_REL above): the real
  // source file, so the materialized checkout is a layout-faithful tree rather than a synthetic stub.
  AGENT_MANIFEST_REL,
];
const ZERO = '0'.repeat(40);
const FOREIGN_HOOK = '#!/bin/sh\n# somebody else\'s hook\nprintf "foreign-ran\\n"\nexit 0\n';

// The exit status a refusal produces, or null when the call did not throw.
function codeOfError(fn) {
  try {
    fn();
  } catch (error) {
    return error.code;
  }
  return null;
}

// A fault-injecting `fs`: every real method is inherited, the named ones are replaced. Used to prove the
// installer's ordering properties (a wrapper write that fails, an fsync that is observed) without ever
// depending on host timing.
function instrumentedFs(overrides) {
  return Object.assign({}, fs, overrides);
}

function registerInstalledHooksSuite(fixtures) {
  const {
    mkTmp, runGit, runOk, runLand, writeFile, tipOf, repoGitDir, writeLease, gitEnv, IDENTITY,
    detachedFixtureNodeOptions,
  } = fixtures;

  function copyEngine(repo) {
    for (const rel of ENGINE_FILES) {
      const to = path.join(repo, rel);
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.cpSync(path.join(runtimePin.LAYOUT_ROOT, rel), to, { recursive: true });
    }
  }

  function v2HookPath(world, name) {
    return path.join(repoGitDir(world.repo), 'hooks', name);
  }

  function v2ChainedPath(world, name) {
    return `${v2HookPath(world, name)}.chained`;
  }

  // An ENROLLED repository, held at revision 1 with no integration intent — the state the v2 initializer
  // itself demands.
  function mkV2World(prefix) {
    const dir = mkTmp(prefix);
    const repo = path.join(dir, 'repo');
    fs.mkdirSync(repo);
    runOk(repo, ['init', '-q', '-b', 'main', '.']);
    runOk(repo, ['config', 'user.name', IDENTITY.GIT_AUTHOR_NAME]);
    runOk(repo, ['config', 'user.email', IDENTITY.GIT_AUTHOR_EMAIL]);
    writeFile(path.join(repo, '.ctm.json'), `${JSON.stringify({
      landing: { target: 'main', mode: 'serial', guard: true, gates: [{ name: 'ok', run: 'true', timeoutSeconds: 60 }] },
    }, null, 2)}\n`);
    writeFile(path.join(repo, 'count.txt'), 'base\n');
    copyEngine(repo);
    runOk(repo, ['add', '-A']);
    runOk(repo, ['commit', '-qm', 'base']);
    trustRepo(repo);
    const world = {
      dir,
      repo,
      base: tipOf(repo, 'main'),
      root: landingState.landingDir(repo),
      remoteUrl: 'ssh://example.invalid/guard-v2.git',
    };
    publicationStore.initializeEventualControl(world.root, {
      contract: 1,
      controlVersion: 2,
      revision: 1,
      installationId: 'inst-v2',
      publisherId: 'inst-v2',
      target: 'main',
      remote: 'origin',
      remoteUrl: world.remoteUrl,
      remoteBranch: 'main',
      activeEpochId: 'epoch-1',
      publication: 'held',
      owner: 'guard-v2-test',
      reason: 'v2 hook test',
      promotion: null,
      integration: {
        mode: 'optimistic-main',
        ref: 'refs/heads/main',
        validatedRef: 'refs/heads/validated/main',
        generation: 1,
        intentId: null,
        expectedFrom: null,
        expectedTo: null,
      },
    });
    return world;
  }

  // The proof a gate run leaves for this tree, then the pin itself — both through the production code, so
  // the wrappers bake a checkout the pin reader will accept.
  function pinV2World(world) {
    const config = loadTargetLandingConfig(world.repo);
    const tree = tipOf(world.repo, `${world.base}^{tree}`);
    const proofLogPath = path.join(world.dir, 'gate.log');
    writeFile(proofLogPath, 'gate ran\n');
    pinGate.recordVerdict(world.root, {
      tree, verdict: 'PASS', gatesHash: gatesHash(config.gates), at: new Date().toISOString(), seconds: 1, jobId: 'guard-v2', logPath: proofLogPath, reason: null,
    });
    world.pinned = runtimePin.prepareRuntimePin({ cwd: world.repo, root: world.root, config }, { oid: world.base, gatesHash: gatesHash(config.gates) });
    world.pinnedShared = linkPinnedShared(world.pinned.dir);
    return world.pinned;
  }

  // The pin materializes a locked, DETACHED worktree of the committed tree — with no installed
  // dependencies: the fixture never runs npm, and node_modules is never committed. The pinned engine's own
  // sources reach the shared workspace by PACKAGE NAME in the export (`@memda/shared/repo-root.js`), so the
  // fixture materializes exactly that one workspace link INSIDE the pinned checkout, pointing at the PINNED
  // copy of the shared package — never this mutable source tree. It is untracked, and pin verification reads
  // `git status --porcelain --untracked-files=no`, so the checkout it verifies stays clean.
  function linkPinnedShared(pinnedDir) {
    const manifest = JSON.parse(fs.readFileSync(path.join(pinnedDir, SHARED_MANIFEST_REL), 'utf8'));
    const name = manifest && typeof manifest.name === 'string' ? manifest.name : '';
    if (name === '') throw new Error(`SHARED_PACKAGE_NAME_MISSING: ${SHARED_MANIFEST_REL} carries no name`);
    const link = path.join(pinnedDir, 'node_modules', ...name.split('/'));
    fs.mkdirSync(path.dirname(link), { recursive: true });
    fs.symlinkSync(path.join(pinnedDir, SHARED_DIR_REL), link, 'dir');
    return link;
  }

  // The installer entry point the CLI, `land init --guard` and tools/install-hooks.sh all reach.
  function installV2(world, deps) {
    return guardInstall.installGuard(repoGitDir(world.repo), 'main', deps);
  }

  // A descendant tip on a scratch branch: the movement an integration transaction authorizes.
  function v2SideTip(world, name, file, content) {
    runOk(world.repo, ['checkout', '-qb', name]);
    writeFile(path.join(world.repo, file), content);
    runOk(world.repo, ['add', '-A']);
    runOk(world.repo, ['commit', '-qm', `${name}: tip`]);
    const tip = tipOf(world.repo, 'HEAD');
    runOk(world.repo, ['checkout', '-q', 'main']);
    return tip;
  }

  // The recorded integration intent (control revision +1) and the journal record that authorizes exactly one
  // movement, both written with the production stores.
  function armV2Intent(world, intentId, oldOid, newOid) {
    const control = publicationStore.readControl(world.root);
    const next = {
      ...control,
      revision: control.revision + 1,
      integration: { ...control.integration, intentId, expectedFrom: oldOid, expectedTo: newOid },
    };
    publicationStore.replaceControl(world.root, control.revision, next);
    journal.appendIntent(world.root, {
      intentId,
      installationId: control.installationId,
      engineRevision: world.pinned.pin.engineRevision,
      generation: control.integration.generation,
      revision: next.revision,
      ref: control.integration.ref,
      oldOid,
      newOid,
      jobPins: [],
      debtBatchIds: [],
    });
    return next;
  }

  // Every hook child is a REAL node process, so the env-guard preload is stripped the way the test file
  // already strips it for `land` children; the network guard and the exit tripwire stay and are inert here.
  function hookEnv(extra) {
    return gitEnv({ NODE_OPTIONS: detachedFixtureNodeOptions(), ...(extra || {}) });
  }

  function runV2Hook(world, name, args, options = {}) {
    const res = spawnSync('sh', [v2HookPath(world, name), ...args], {
      cwd: options.cwd || world.repo,
      env: hookEnv(options.env),
      input: options.input === undefined ? '' : options.input,
      encoding: 'utf8',
    });
    return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '' };
  }

  function v2GuardState(world, target = 'main') {
    return guardInstall.readGuardState(repoGitDir(world.repo), target);
  }

  // A pinned engine the installer must accept only as "a regular file in the pinned CLI directory": the
  // fault cases point this at a scratch directory instead of a real checkout.
  function fakePinReader(script) {
    return () => ({ pin: { engineRevision: 'a'.repeat(40) + ':' + 'b'.repeat(40) }, dir: path.dirname(script), script });
  }

  describe('v2 publication hooks — installation', () => {
    test('installs both wrappers from the PINNED engine, byte-for-byte, and is idempotent', () => {
      const world = mkV2World('guard-v2-install-');
      const pinned = pinV2World(world);
      const result = installV2(world);

      assert.strictEqual(result.version, 2, 'the installer reports the wrapper version it baked');
      assert.strictEqual(result.engineRevision, pinned.pin.engineRevision);
      assert.strictEqual(result.hookPaths.length, V2_HOOKS.length);
      for (const name of V2_HOOKS) {
        const file = v2HookPath(world, name);
        assert.ok(fs.existsSync(file), `${name} must be installed`);
        const stat = fs.lstatSync(file);
        assert.ok(stat.isFile() && !stat.isSymbolicLink(), `${name} is a regular file`);
        assert.strictEqual(stat.mode & 0o111, 0o111, `${name} is executable`);
        const content = fs.readFileSync(file, 'utf8');
        assert.ok(content.includes(V2_MARKER), `${name} carries the v2 marker`);
        // The whole point: the wrapper executes the PINNED checkout's driver, never main's copy.
        assert.ok(content.includes(path.join(pinned.dir, DRIVER_REL)), `${name} runs the pinned driver`);
        assert.ok(!content.includes(path.join(world.repo, DRIVER_REL)), `${name} never runs main's driver`);
        assert.ok(content.includes(`--hook '${name}'`), `${name} is baked for its own hook name`);
        assert.ok(content.includes('--target \'main\''), `${name} bakes the enrolled target`);
        assert.ok(content.includes(`--chain '${v2ChainedPath(world, name)}'`), `${name} bakes its chain path`);
        assert.ok(content.includes('"$@"'), `${name} forwards the original argv`);
      }

      const verified = eventualHooksInstall.verifyEventualHooks({ root: world.root, target: 'main' });
      assert.strictEqual(verified.version, 2);
      assert.strictEqual(verified.engineRevision, pinned.pin.engineRevision);
      assert.deepStrictEqual(verified.hookPaths, V2_HOOKS.map((name) => v2HookPath(world, name)));
      assert.strictEqual(v2GuardState(world), 'present', 'doctor reads a verified v2 installation');

      const before = V2_HOOKS.map((name) => fs.readFileSync(v2HookPath(world, name), 'utf8'));
      const again = installV2(world);
      assert.strictEqual(again.action, 'unchanged', 'a second install rewrites nothing');
      assert.deepStrictEqual(V2_HOOKS.map((name) => fs.readFileSync(v2HookPath(world, name), 'utf8')), before);
      for (const name of V2_HOOKS) {
        assert.strictEqual(fs.existsSync(v2ChainedPath(world, name)), false, `no ${name}.chained is invented`);
      }
    });

    test('verification refuses tampered bytes, a lost exec bit, a missing hook and a missing pin', () => {
      const world = mkV2World('guard-v2-verify-');
      pinV2World(world);
      installV2(world);
      const refHook = v2HookPath(world, 'reference-transaction');
      const expectedBytes = fs.readFileSync(refHook, 'utf8');

      fs.appendFileSync(refHook, '# tampered\n');
      assert.strictEqual(
        codeOfError(() => eventualHooksInstall.verifyEventualHooks({ root: world.root, target: 'main' })),
        eventualHooksInstall.HOOK_MODIFIED,
      );
      assert.strictEqual(v2GuardState(world), 'foreign', 'a tampered wrapper is not a fence doctor trusts');

      // A tampered MANAGED wrapper is repaired in place — it is ours, so nothing is preserved beside it.
      installV2(world);
      assert.strictEqual(fs.readFileSync(refHook, 'utf8'), expectedBytes);
      assert.strictEqual(fs.existsSync(v2ChainedPath(world, 'reference-transaction')), false);

      fs.chmodSync(refHook, 0o644);
      assert.strictEqual(
        codeOfError(() => eventualHooksInstall.verifyEventualHooks({ root: world.root, target: 'main' })),
        eventualHooksInstall.HOOK_MODIFIED,
      );
      installV2(world);
      assert.strictEqual(fs.statSync(refHook).mode & 0o111, 0o111, 'a reinstall restores the exec bit');

      fs.rmSync(v2HookPath(world, 'pre-push'));
      assert.strictEqual(
        codeOfError(() => eventualHooksInstall.verifyEventualHooks({ root: world.root, target: 'main' })),
        eventualHooksInstall.HOOK_MISSING,
      );
      assert.strictEqual(v2GuardState(world), 'missing');
      installV2(world);
      assert.strictEqual(v2GuardState(world), 'present');

      // The pin is part of the proof: without it neither the installer nor the reader will claim a fence.
      fs.rmSync(runtimePin.pinFile(world.root));
      assert.strictEqual(
        codeOfError(() => eventualHooksInstall.verifyEventualHooks({ root: world.root, target: 'main' })),
        'runtime_pin_unproven',
      );
      assert.strictEqual(
        codeOfError(() => installV2(world)),
        'runtime_pin_unproven',
        'an enrolled repository with no pin never installs a wrapper it cannot prove',
      );
      assert.strictEqual(v2GuardState(world), 'foreign');
    });
  });

  describe('v2 publication hooks — foreign hooks and legacy upgrades', () => {
    test('a foreign hook is preserved as .chained exactly once on BOTH hooks', () => {
      const world = mkV2World('guard-v2-foreign-');
      pinV2World(world);
      for (const name of V2_HOOKS) {
        writeFile(v2HookPath(world, name), FOREIGN_HOOK);
        fs.chmodSync(v2HookPath(world, name), 0o755);
      }

      installV2(world);
      for (const name of V2_HOOKS) {
        assert.strictEqual(fs.readFileSync(v2ChainedPath(world, name), 'utf8'), FOREIGN_HOOK, `${name} was copied verbatim`);
        assert.ok(fs.readFileSync(v2HookPath(world, name), 'utf8').includes(V2_MARKER), `${name} is ours now`);
      }
      installV2(world);
      for (const name of V2_HOOKS) {
        assert.strictEqual(fs.readFileSync(v2ChainedPath(world, name), 'utf8'), FOREIGN_HOOK, `${name}.chained is written once`);
        assert.strictEqual(
          fs.readdirSync(path.join(repoGitDir(world.repo), 'hooks')).filter((entry) => entry === path.basename(v2ChainedPath(world, name))).length,
          1,
        );
      }
    });

    test('a collision at the chained name refuses before either hook is touched', () => {
      const world = mkV2World('guard-v2-collide-');
      pinV2World(world);
      writeFile(v2HookPath(world, 'reference-transaction'), FOREIGN_HOOK);
      fs.chmodSync(v2HookPath(world, 'reference-transaction'), 0o755);
      const keep = '#!/bin/sh\nexit 0\n';
      writeFile(v2ChainedPath(world, 'reference-transaction'), keep);
      fs.chmodSync(v2ChainedPath(world, 'reference-transaction'), 0o755);

      assert.strictEqual(codeOfError(() => installV2(world)), eventualHooksInstall.HOOK_CONFLICT);
      assert.strictEqual(fs.readFileSync(v2HookPath(world, 'reference-transaction'), 'utf8'), FOREIGN_HOOK, 'the foreign hook is untouched');
      assert.strictEqual(fs.readFileSync(v2ChainedPath(world, 'reference-transaction'), 'utf8'), keep, 'the existing .chained is untouched');
      assert.strictEqual(fs.existsSync(v2HookPath(world, 'pre-push')), false, 'nothing was installed on a refused preflight');
    });

    test('upgrading a managed legacy guard keeps its foreign .chained hook and never chains the guard itself', () => {
      const world = mkV2World('guard-v2-upgrade-');
      pinV2World(world);
      // The legacy managed fence, exactly as the legacy installer renders it ...
      writeFile(v2HookPath(world, 'reference-transaction'), guardInstall.renderGuardScript('main'));
      fs.chmodSync(v2HookPath(world, 'reference-transaction'), 0o755);
      // ... with a foreign hook already preserved beside it by that installer.
      writeFile(v2ChainedPath(world, 'reference-transaction'), FOREIGN_HOOK);
      fs.chmodSync(v2ChainedPath(world, 'reference-transaction'), 0o755);

      installV2(world);
      const installed = fs.readFileSync(v2HookPath(world, 'reference-transaction'), 'utf8');
      assert.ok(installed.includes(V2_MARKER), 'the v2 wrapper replaced the legacy guard');
      assert.ok(!installed.includes(guardInstall.GUARD_MARKER), 'the legacy guard is not chained into the wrapper');
      assert.ok(!installed.includes(guardInstall.renderGuardScript('main')), 'no copy of the legacy guard survives in the hook');
      assert.strictEqual(fs.readFileSync(v2ChainedPath(world, 'reference-transaction'), 'utf8'), FOREIGN_HOOK, 'the foreign chained hook is preserved');

      // The legacy install path cannot downgrade an enrolled repository: the same entry point the CLI and
      // tools/install-hooks.sh call must leave the v2 bytes in place.
      const viaCli = runLand(world.repo, ['guard', 'install']);
      assert.strictEqual(viaCli.status, 0, `land guard install failed: ${viaCli.stderr}`);
      assert.strictEqual(fs.readFileSync(v2HookPath(world, 'reference-transaction'), 'utf8'), installed);
      assert.ok(!fs.readFileSync(v2HookPath(world, 'reference-transaction'), 'utf8').includes(guardInstall.GUARD_MARKER));

      // ... and doctor agrees, through the same readGuardState seam it prints.
      const doctor = runLand(world.repo, ['doctor']);
      assert.strictEqual(doctor.status, 0, `doctor reported a problem: ${doctor.stdout}${doctor.stderr}`);
      assert.match(doctor.stdout, /^guard: present$/m);
    });
  });

  describe('v2 publication hooks — execution', () => {
    test('advancing main leaves the installed hook naming the PINNED driver', () => {
      const world = mkV2World('guard-v2-mainmove-');
      const pinned = pinV2World(world);

      // The unverified move: main advances to a different driver after the pin exists.
      writeFile(path.join(world.repo, DRIVER_REL), '#!/usr/bin/env node\nprocess.stdout.write(\'main-driver\\n\');\n');
      runOk(world.repo, ['add', '-A']);
      runOk(world.repo, ['commit', '-qm', 'unverified main move']);
      assert.notStrictEqual(tipOf(world.repo, 'main'), world.base, 'main really moved');

      installV2(world);
      const installed = fs.readFileSync(v2HookPath(world, 'reference-transaction'), 'utf8');
      assert.ok(installed.includes(path.join(pinned.dir, DRIVER_REL)), `the pinned driver is what runs: ${installed}`);
      assert.ok(!installed.includes(path.join(world.repo, DRIVER_REL)), "main's newer driver never runs");
      assert.strictEqual(
        eventualHooksInstall.verifyEventualHooks({ root: world.root, target: 'main' }).engineRevision,
        pinned.pin.engineRevision,
        'the wrappers stay pinned to the engine revision main moved away from',
      );
    });

    test('a real ref update is authorized by the exact control, journal intent and lease', () => {
      const world = mkV2World('guard-v2-integrate-');
      pinV2World(world);
      installV2(world);
      // The pinned checkout carries the workspace link the fixture materialized for the shared package: it
      // resolves to the PINNED copy, inside the pinned checkout, never this mutable source tree. The real
      // `git update-ref` subprocess cases below are the proof the pinned driver runs through it.
      const pinnedShared = fs.realpathSync(path.join(world.pinned.dir, SHARED_DIR_REL));
      assert.strictEqual(fs.realpathSync(world.pinnedShared), pinnedShared, 'the workspace link resolves to the pinned shared package');
      assert.ok(
        pinnedShared.startsWith(`${fs.realpathSync(world.pinned.dir)}${path.sep}`),
        `the pinned engine loads the shared package from its own checkout, never the source tree: ${pinnedShared}`,
      );
      const tip = v2SideTip(world, 'side', 'one.txt', 'one\n');
      const token = 'tok-v2-integration';
      writeLease(world.repo, token);
      const hookOptions = { NODE_OPTIONS: detachedFixtureNodeOptions() };
      armV2Intent(world, 'intent-v2', world.base, tip);

      // (a) no integration intent in the environment: the movement is refused, main does not move.
      const unauth = runGit(world.repo, ['update-ref', 'refs/heads/main', tip], { ...hookOptions, LAND_TOKEN: token });
      assert.notStrictEqual(unauth.status, 0, 'an unauthorised integration must not move main');
      assert.match(unauth.stderr, /integration_intent_required/);
      assert.strictEqual(tipOf(world.repo, 'main'), world.base);

      // (b) a wrong writer token is refused by the same live-writer check v1 uses.
      const wrongWriter = runGit(world.repo, ['update-ref', 'refs/heads/main', tip], {
        ...hookOptions,
        LAND_TOKEN: 'not-the-token',
        LAND_INTEGRATION_AUTH: JSON.stringify({ intentId: 'intent-v2', generation: 1 }),
      });
      assert.notStrictEqual(wrongWriter.status, 0);
      assert.match(wrongWriter.stderr, /main_writer_required/);
      assert.strictEqual(tipOf(world.repo, 'main'), world.base);

      // (c) the exact recorded intent + live lease: the real pinned driver authorizes git's own update.
      const allowed = runGit(world.repo, ['update-ref', 'refs/heads/main', tip], {
        ...hookOptions,
        LAND_TOKEN: token,
        LAND_INTEGRATION_AUTH: JSON.stringify({ intentId: 'intent-v2', generation: 1 }),
      });
      assert.strictEqual(allowed.status, 0, `the integration must be authorized: ${allowed.stderr}`);
      assert.strictEqual(tipOf(world.repo, 'main'), tip);

      // (d) a re-observation of the same value is identity, not movement: no lease and no intent needed.
      const identity = runGit(world.repo, ['update-ref', 'refs/heads/main', tip], hookOptions);
      assert.strictEqual(identity.status, 0, `an identity update is not a movement: ${identity.stderr}`);

      // (e) a rewind is not the recorded intent, even with the whole environment supplied.
      const rewind = runGit(world.repo, ['update-ref', 'refs/heads/main', world.base], {
        ...hookOptions,
        LAND_TOKEN: token,
        LAND_INTEGRATION_AUTH: JSON.stringify({ intentId: 'intent-v2', generation: 1 }),
      });
      assert.notStrictEqual(rewind.status, 0, 'a rewind must never be authorized by the integration intent');
      assert.match(rewind.stderr, /integration_stale/);
      assert.strictEqual(tipOf(world.repo, 'main'), tip);
    });

    test('an unrelated ref is allowed and reaches the foreign chained hook with the original argv and stdin', () => {
      const world = mkV2World('guard-v2-chain-');
      pinV2World(world);
      const marker = path.join(world.dir, 'chain.txt');
      const script = [
        '#!/bin/sh',
        `printf '%s|' "$@" >> ${JSON.stringify(marker)}`,
        `cat >> ${JSON.stringify(marker)}`,
        `printf '\\n' >> ${JSON.stringify(marker)}`,
        'exit 0',
        '',
      ].join('\n');
      writeFile(v2HookPath(world, 'reference-transaction'), script);
      fs.chmodSync(v2HookPath(world, 'reference-transaction'), 0o755);
      installV2(world);
      assert.strictEqual(fs.readFileSync(v2ChainedPath(world, 'reference-transaction'), 'utf8'), script, 'the foreign hook is preserved byte for byte');

      const rows = `${ZERO} ${world.base} refs/heads/feature\n`;
      const created = runGit(world.repo, ['update-ref', 'refs/heads/feature', world.base], { NODE_OPTIONS: detachedFixtureNodeOptions() });
      assert.strictEqual(created.status, 0, `an unrelated ref is never fenced: ${created.stderr}`);
      const seen = fs.readFileSync(marker, 'utf8');
      // The wrapper forwards git's OWN phase verbatim; which phase git sends FIRST is git's business
      // (git 2.54 opens a reference transaction with `preparing`, older git with `prepared`), so the
      // claim is that the first row carries a git phase — never one this driver invented — and that
      // git's decision phase reaches the chain as well.
      const phases = seen.split('\n').map((line) => line.split('|')[0]);
      assert.ok(['preparing', 'prepared'].includes(phases[0]), `the chained hook saw git's own phase first: ${seen}`);
      assert.ok(phases.includes('prepared'), `the chained hook saw git's prepared phase: ${seen}`);
      assert.ok(seen.includes(`${ZERO} ${world.base} refs/heads/feature`), `the chained hook saw the original stdin: ${seen}`);

      // An INFORMATIONAL phase is this driver's own no-op and still reaches the chained hook.
      const informational = runV2Hook(world, 'reference-transaction', ['committed'], { input: rows });
      assert.strictEqual(informational.status, 0, informational.stderr);
      assert.ok(fs.readFileSync(marker, 'utf8').includes('committed|'), 'the informational phase reached the chained hook');

      // A chained hook's non-zero status becomes this hook's refusal, and nothing is created.
      writeFile(v2ChainedPath(world, 'reference-transaction'), '#!/bin/sh\nexit 41\n');
      fs.chmodSync(v2ChainedPath(world, 'reference-transaction'), 0o755);
      const vetoed = runGit(world.repo, ['update-ref', 'refs/heads/other', world.base], { NODE_OPTIONS: detachedFixtureNodeOptions() });
      assert.notStrictEqual(vetoed.status, 0, 'a chained refusal must abort the transaction');
      assert.notStrictEqual(runGit(world.repo, ['rev-parse', '--verify', '--quiet', 'refs/heads/other']).status, 0);
    });

    test('pre-push refuses a certified push with no certificate verifier, and allows an unrelated ref', () => {
      const world = mkV2World('guard-v2-prepush-');
      pinV2World(world);
      installV2(world);
      const control = publicationStore.readControl(world.root);
      const promotion = {
        epochId: 'epoch-1',
        generation: 1,
        from: world.base,
        sha: world.base,
        certificateDigest: 'a'.repeat(64),
        token: 'b'.repeat(64),
      };
      publicationStore.replaceControl(world.root, control.revision, { ...control, revision: control.revision + 1, promotion });
      const auth = JSON.stringify({
        epochId: promotion.epochId,
        generation: promotion.generation,
        certificateDigest: promotion.certificateDigest,
        promotionToken: promotion.token,
      });

      // The push targets the control's own remote and carries the exact held promotion, so the ONLY thing
      // left that can refuse it is the certificate content seam — which this build refuses.
      const refused = runV2Hook(world, 'pre-push', ['origin', world.remoteUrl], {
        env: { LAND_PUBLICATION_AUTH: auth },
        input: `refs/heads/main ${world.base} refs/heads/main ${ZERO}\n`,
      });
      assert.strictEqual(refused.status, 1, `a certified push must be refused: ${refused.stdout}`);
      assert.match(refused.stderr, /certificate_verifier_unavailable/);
      assert.ok(!/could not resolve host|connection refused|ssh|fatal: unable to access/i.test(refused.stderr), `no transport was attempted: ${refused.stderr}`);

      // Nothing about a push of another ref is protected by this control: allowed, without any auth.
      const unrelated = runV2Hook(world, 'pre-push', ['origin', world.remoteUrl], {
        input: `refs/heads/topic ${world.base} refs/heads/topic ${ZERO}\n`,
      });
      assert.strictEqual(unrelated.status, 0, `an unrelated push is never fenced: ${unrelated.stderr}`);
    });
  });

  // --- deterministic faults ------------------------------------------------------------------------
  //
  // Each case injects exactly one failure — a fake git runner, an fs double, a fake pin reader, an
  // unreadable chain — so the verdict is a property of the code path, never of host load or timing.
  describe('v2 publication hooks — deterministic faults', () => {
    function captureError(fn) {
      try {
        fn();
      } catch (error) {
        return error;
      }
      return null;
    }

    test('resolveOid returns null for git status 1 only, and refuses every other outcome', () => {
      const run = (result) => () => result;
      assert.strictEqual(
        publicationHook.resolveOid('/repo', 'refs/heads/main', run({ status: 1, stdout: '', stderr: '' })),
        null,
        "git's own 1 is the one 'no such ref'",
      );
      assert.strictEqual(publicationHook.resolveOid('/repo', 'refs/heads/main', run({ status: 0, stdout: `${'a'.repeat(40)}\n`, stderr: '' })), 'a'.repeat(40));
      assert.strictEqual(publicationHook.resolveOid('/repo', 'refs/heads/main', run({ status: 0, stdout: `${'b'.repeat(64)}\n`, stderr: '' })), 'b'.repeat(64));
      for (const [label, result] of [
        ['exit 2', { status: 2, stdout: '', stderr: 'usage' }],
        ['exit 128', { status: 128, stdout: '', stderr: 'fatal' }],
        ['killed by a signal (status null)', { status: null, stdout: '', stderr: '' }],
        ['a ref name instead of an oid', { status: 0, stdout: 'refs/heads/main\n', stderr: '' }],
        ['an empty oid', { status: 0, stdout: '\n', stderr: '' }],
        ['a short oid', { status: 0, stdout: 'abc123\n', stderr: '' }],
        ['an upper-case oid', { status: 0, stdout: `${'A'.repeat(40)}\n`, stderr: '' }],
      ]) {
        assert.strictEqual(codeOfError(() => publicationHook.resolveOid('/repo', 'refs/heads/main', run(result))), 'hook_ref_read_failed', label);
      }
      assert.strictEqual(
        codeOfError(() => publicationHook.resolveOid('/repo', 'refs/heads/main', () => { throw new Error('spawn EPERM'); })),
        'hook_ref_read_failed',
        'a git that cannot be spawned is never read as "the ref does not exist"',
      );
    });

    test('the driver refuses a repository that is not the baked root, and decides nothing there', () => {
      const dir = mkTmp('guard-v2-identity-');
      const repoDir = path.join(dir, 'repo');
      const otherDir = path.join(dir, 'other');
      fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });
      fs.mkdirSync(path.join(otherDir, '.git'), { recursive: true });
      const root = path.join(repoDir, '.git', 'landing');
      // Git's own transaction phase follows the driver's own options: without it the driver refuses
      // `hook_input_invalid` before any policy is consulted, so a case about the identity check must carry it.
      const argv = ['--hook', 'reference-transaction', '--root', root, '--target', 'main', '--chain', '', 'prepared'];

      const refused = [];
      const mismatch = publicationHook.main(argv, {
        cwd: repoDir,
        input: '',
        env: {},
        ppid: 1,
        runGit: () => ({ status: 0, stdout: path.join(otherDir, '.git'), stderr: '' }),
        stderr: { write: (text) => refused.push(String(text)) },
      });
      assert.strictEqual(mismatch, 1);
      assert.match(refused.join(''), /hook_repository_mismatch/);

      // The SAME repository: the identity check passes and the decision is the policy's own —
      // `epoch_not_initialized`, because this scratch root has no publication control.
      const reached = [];
      const decided = publicationHook.main(argv, {
        cwd: repoDir,
        input: '',
        env: {},
        ppid: 1,
        runGit: () => ({ status: 0, stdout: path.join(repoDir, '.git'), stderr: '' }),
        stderr: { write: (text) => reached.push(String(text)) },
      });
      assert.strictEqual(decided, 1);
      assert.match(reached.join(''), /epoch_not_initialized/, 'the policy decided, not the identity check');

      const usage = publicationHook.main(['--hook', 'nonsense'], { stderr: { write: () => {} } });
      assert.strictEqual(usage, publicationHook.EXIT_USAGE, 'an unknown own option is a usage error');
    });

    // The refusal LINE is the contract its callers read: the refusal's own stable code token, then its
    // message, on one line, and nothing else. The regression pinned here: a refusal thrown by the POLICY
    // (lib/landing's convention — a plain `error.message` with `error.code` set) printed prose only, so
    // `integration_stale` was indistinguishable from any other refusal and no caller could branch on it.
    test('a refusal names its own code token, and an error without one is printed unchanged', () => {
      const dir = mkTmp('guard-v2-diagnostics-');
      const repoDir = path.join(dir, 'repo');
      fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });
      const root = path.join(repoDir, '.git', 'landing');
      const base = ['--hook', 'reference-transaction', '--root', root, '--target', 'main', '--chain', ''];
      const run = (gitArgv) => {
        const refused = [];
        const status = publicationHook.main([...base, ...gitArgv], {
          cwd: repoDir,
          input: '',
          env: {},
          ppid: 1,
          runGit: () => ({ status: 0, stdout: path.join(repoDir, '.git'), stderr: '' }),
          stderr: { write: (text) => refused.push(String(text)) },
        });
        return { status, stderr: refused.join('') };
      };

      // The driver's own refusal: exactly one line, the code in brackets, then the message.
      const own = run([]);
      assert.strictEqual(own.status, publicationHook.EXIT_REFUSED);
      assert.strictEqual(
        own.stderr,
        'refused: [hook_input_invalid] the reference-transaction hook needs the transaction phase as its first argument\n',
      );

      // A POLICY refusal (same repository, so the identity check passes; no control, so the policy
      // refuses): its own code reaches the line, and neither a stack nor a second line follows.
      const policy = run(['prepared']);
      assert.strictEqual(policy.status, publicationHook.EXIT_REFUSED);
      assert.match(policy.stderr, /^refused: \[epoch_not_initialized\] \S[^\n]*\n$/, 'the policy code is named');
      assert.ok(!/\n\s+at /.test(policy.stderr), `no stack is ever printed: ${policy.stderr}`);

      // Decoration is exactly one code token and nothing else: a thrower without a code keeps the text it
      // always printed, and a code that is not a plain token is never echoed (no whitespace, no object,
      // no newline reaches the line).
      assert.strictEqual(publicationHook.refusalText(new Error('plain failure')), 'plain failure');
      assert.strictEqual(publicationHook.refusalText({ code: 'not a token', message: 'unsafe code' }), 'unsafe code');
      assert.strictEqual(publicationHook.refusalText({ code: ['epoch_not_initialized'], message: 'not a string' }), 'not a string');
      assert.strictEqual(publicationHook.refusalText({ code: '', message: 'empty code' }), 'empty code');
      assert.strictEqual(publicationHook.refusalText('a thrown string'), 'a thrown string');
      assert.strictEqual(publicationHook.refusalText(null), 'null');
      // A message that already opens with its own code is not decorated twice (both producers exist).
      assert.strictEqual(
        publicationHook.refusalText(Object.assign(new Error('[epoch_not_initialized] already'), { code: 'epoch_not_initialized' })),
        '[epoch_not_initialized] already',
      );
      assert.strictEqual(
        publicationHook.refusalText(Object.assign(new Error('bare message'), { code: 'integration_stale' })),
        '[integration_stale] bare message',
      );
    });

    test('the installer refuses a missing or non-regular pinned driver', () => {
      const world = mkV2World('guard-v2-driver-');
      pinV2World(world);
      const dir = path.join(world.dir, 'pinned');
      // The pinned CLI directory as the pin itself spells it (`<project>/bin`), never a layout literal.
      const driver = path.join(dir, path.dirname(runtimePin.RELATIVE_CLI), eventualHooksInstall.DRIVER_BASENAME);
      fs.mkdirSync(path.dirname(driver), { recursive: true });

      assert.strictEqual(
        codeOfError(() => installV2(world, { resolveRuntimePin: fakePinReader(driver) })),
        eventualHooksInstall.DRIVER_MISSING,
      );

      const real = path.join(world.dir, 'real-driver.js');
      writeFile(real, '#!/usr/bin/env node\n');
      fs.symlinkSync(real, driver);
      assert.strictEqual(
        codeOfError(() => installV2(world, { resolveRuntimePin: fakePinReader(driver) })),
        eventualHooksInstall.DRIVER_INVALID,
        'a symlinked driver is not the pinned engine',
      );

      fs.rmSync(driver);
      fs.mkdirSync(driver);
      assert.strictEqual(
        codeOfError(() => installV2(world, { resolveRuntimePin: fakePinReader(driver) })),
        eventualHooksInstall.DRIVER_INVALID,
      );
      assert.strictEqual(fs.existsSync(v2HookPath(world, 'reference-transaction')), false, 'nothing was installed');
    });

    test('the installer refuses a redirected core.hooksPath and a symlinked hooks directory', () => {
      const redirected = mkV2World('guard-v2-hookspath-');
      pinV2World(redirected);
      runOk(redirected.repo, ['config', 'core.hooksPath', path.join(redirected.dir, 'elsewhere-hooks')]);
      assert.strictEqual(codeOfError(() => installV2(redirected)), eventualHooksInstall.HOOKS_PATH_REDIRECTED);
      assert.strictEqual(fs.existsSync(v2HookPath(redirected, 'reference-transaction')), false);

      const symlinked = mkV2World('guard-v2-hooksdir-');
      pinV2World(symlinked);
      const hooksDir = path.join(repoGitDir(symlinked.repo), 'hooks');
      const realHooks = path.join(symlinked.dir, 'real-hooks');
      fs.mkdirSync(realHooks);
      fs.rmSync(hooksDir, { recursive: true, force: true });
      fs.symlinkSync(realHooks, hooksDir);
      assert.strictEqual(codeOfError(() => installV2(symlinked)), eventualHooksInstall.HOOKS_DIR_INVALID);
      assert.strictEqual(fs.readdirSync(realHooks).length, 0, 'nothing is written through a symlinked hooks dir');
    });

    test('a symlinked or directory hook entry is refused, never copied or overwritten', () => {
      const world = mkV2World('guard-v2-nonregular-');
      pinV2World(world);
      const refHook = v2HookPath(world, 'reference-transaction');
      const elsewhere = path.join(world.dir, 'elsewhere.sh');
      writeFile(elsewhere, FOREIGN_HOOK);

      fs.symlinkSync(elsewhere, refHook);
      assert.strictEqual(codeOfError(() => installV2(world)), eventualHooksInstall.HOOK_INVALID);
      assert.ok(fs.lstatSync(refHook).isSymbolicLink(), 'the symlink is untouched');
      assert.strictEqual(fs.existsSync(v2ChainedPath(world, 'reference-transaction')), false, 'nothing was copied');

      fs.rmSync(refHook);
      fs.mkdirSync(refHook);
      assert.strictEqual(codeOfError(() => installV2(world)), eventualHooksInstall.HOOK_INVALID);
      assert.ok(fs.statSync(refHook).isDirectory(), 'the directory is untouched');
      assert.strictEqual(fs.existsSync(v2HookPath(world, 'pre-push')), false, 'a refused preflight installs nothing');
    });

    test('a failed wrapper write leaves the foreign hook byte-identical at the hook path', () => {
      const world = mkV2World('guard-v2-faultwrite-');
      pinV2World(world);
      const refHook = v2HookPath(world, 'reference-transaction');
      writeFile(refHook, FOREIGN_HOOK);
      fs.chmodSync(refHook, 0o755);

      // Exactly one failure: the rename that would put the wrapper at the hook path. The chain COPY
      // (a different destination) is allowed, which is the order this case exists to pin.
      const fsImpl = instrumentedFs({
        renameSync: (from, to) => {
          if (to === refHook) {
            const error = new Error('EIO: injected write failure');
            error.code = 'EIO';
            throw error;
          }
          return fs.renameSync(from, to);
        },
      });
      const error = captureError(() => installV2(world, { fsImpl }));
      assert.strictEqual(error && error.code, eventualHooksInstall.INSTALL_FAILED);
      assert.deepStrictEqual(error.installed, [], 'a partial failure never claims a hook was installed');
      assert.strictEqual(error.failed, 'reference-transaction');
      assert.strictEqual(fs.readFileSync(refHook, 'utf8'), FOREIGN_HOOK, 'the foreign hook is still there, byte for byte');
      assert.strictEqual(fs.readFileSync(v2ChainedPath(world, 'reference-transaction'), 'utf8'), FOREIGN_HOOK, 'its copy landed first');
      assert.strictEqual(fs.existsSync(v2HookPath(world, 'pre-push')), false, 'the second hook was not attempted');
    });

    test('a chain published by a competing installer is never clobbered, and the foreign hook stays live', () => {
      const world = mkV2World('guard-v2-chainrace-');
      pinV2World(world);
      const refHook = v2HookPath(world, 'reference-transaction');
      const chained = v2ChainedPath(world, 'reference-transaction');
      writeFile(refHook, FOREIGN_HOOK);
      fs.chmodSync(refHook, 0o755);
      const COMPETITOR = '#!/bin/sh\n# the chain another installer published first\nexit 0\n';

      // Deterministic race injection: the competitor's `.chained` appears in the window between this
      // installer's preflight (which saw no chain) and its publish — immediately before the publish syscall.
      let raced = false;
      const fsImpl = instrumentedFs({
        linkSync: (from, to) => {
          if (!raced) {
            raced = true;
            fs.writeFileSync(to, COMPETITOR);
            fs.chmodSync(to, 0o755);
          }
          return fs.linkSync(from, to);
        },
      });

      const error = captureError(() => installV2(world, { fsImpl }));
      assert.strictEqual(error && error.code, eventualHooksInstall.HOOK_CONFLICT, `a lost publish race is a conflict: ${error && error.message}`);
      assert.strictEqual(raced, true, 'the race really happened');
      assert.strictEqual(fs.readFileSync(chained, 'utf8'), COMPETITOR, "the competitor's chain is untouched");
      assert.strictEqual(fs.readFileSync(refHook, 'utf8'), FOREIGN_HOOK, 'the foreign hook is still live at the hook path');
      assert.strictEqual(fs.existsSync(v2HookPath(world, 'pre-push')), false, 'nothing else was installed');
      assert.ok(
        !fs.readdirSync(path.join(repoGitDir(world.repo), 'hooks')).some((entry) => entry.includes('.eventual.')),
        `no temp file is left behind: ${fs.readdirSync(path.join(repoGitDir(world.repo), 'hooks')).join(',')}`,
      );
    });

    test('reinstalling an already-correct wrapper re-establishes durability instead of claiming it', () => {
      const world = mkV2World('guard-v2-refsync-');
      pinV2World(world);
      installV2(world);
      const opened = [];
      let fsyncs = 0;
      const fsImpl = instrumentedFs({
        openSync: (target, ...rest) => {
          opened.push(path.basename(String(target)));
          return fs.openSync(target, ...rest);
        },
        fsyncSync: (fd) => {
          fsyncs += 1;
          return fs.fsyncSync(fd);
        },
      });
      const again = installV2(world, { fsImpl });
      assert.strictEqual(again.action, 'unchanged');
      assert.ok(fsyncs >= V2_HOOKS.length * 2, `each wrapper and its directory are fsynced (saw ${fsyncs})`);
      for (const name of V2_HOOKS) {
        assert.ok(opened.includes(name), `${name} itself is fsynced, not just its directory`);
      }
    });

    test('a chained path that is not a file is refused, and a non-executable chain is a typed failure', () => {
      const world = mkV2World('guard-v2-chainfault-');
      pinV2World(world);
      installV2(world);
      const chained = v2ChainedPath(world, 'reference-transaction');

      fs.mkdirSync(chained);
      const asDirectory = runV2Hook(world, 'reference-transaction', ['committed'], { input: '' });
      assert.strictEqual(asDirectory.status, 1);
      assert.match(asDirectory.stderr, /hook_chain_invalid/);

      fs.rmdirSync(chained);
      writeFile(chained, '#!/bin/sh\nexit 0\n');
      fs.chmodSync(chained, 0o644);
      const notExecutable = runV2Hook(world, 'reference-transaction', ['committed'], { input: '' });
      assert.strictEqual(notExecutable.status, 1);
      assert.match(notExecutable.stderr, /hook_chain_failed/);
    });
  });
}

module.exports = { registerInstalledHooksSuite };
