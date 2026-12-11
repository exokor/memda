'use strict';
// Acceptance:
// the three helpers that keep the landing RUNNER on main's code (lib/landing/runner-code.js), as
// assertions over SCRATCH repositories under os.tmpdir() only:
//   T1 runnerScriptFor re-roots the script at its repository's MAIN worktree
//   T2 ... falls back to selfFile when main's committed tree does not carry it
//   T3 landingCodeRevision follows main's committed landing code, and nothing else
//   T4 landingCodeRevision is null wherever git cannot say
//   T5 shouldHandOff hands off only between two known, different revisions
//
// The scratch-repository plumbing (own identity, host global/system git config off, temp dirs,
// teardown) lives in tests/helpers/landing-world.js, the sanctioned fixture home for landing tests.
// This file lives in tests-integration/ because it drives REAL Git processes through that helper
// (initRepo/commitFile/runOk/addWorktree): the repo's tier rule is signal-based — spawning a real
// process puts a file in tests-integration/, whatever it requires.
//
// Adds P1..P7:
// an ENROLLED repository (a v2 publication control) loads the certified ENGINE PIN — one exact,
// previously validated commit materialized as a locked detached worktree — instead of main's script,
// and a missing, malformed, tampered or unproven pin is a TYPED REFUSAL rather than a fall-back to
// main. Also over scratch repositories under os.tmpdir() only.

const { test, describe, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const { createWorldRegistry } = require('../tests/helpers/landing-world');
const { projectDirs } = require('../../../tools/lib-repo-layout');
const { binDirName } = require('@memda/shared/repo-root');
const { runnerScriptFor, landingCodeRevision, shouldHandOff } = require('../lib/landing/runner-code');
const runnerLaunch = require('../lib/landing/runner-launch');
const runtime = require('../lib/landing/runtime-pin');
const publicationStore = require('../lib/landing/publication-store');
const gate = require('../lib/landing/gate');
const state = require('../lib/landing/state');
const { gatesHash } = require('../lib/landing/config');

const world = createWorldRegistry();

// Every layout name comes from the layout table / the bin-dir probe, never from a literal: the OSS
// export moves this project's directory and renames `bin/`, so a fixture that spells them would be
// red there (tools/layout-literal-lint.js) and would also model the wrong tree.
const CTM_DIR = projectDirs().ctm;
// The CTM PACKAGE's own bin dir (always beside its lib/, in every layout) -- not the repo-root script
// dir binDirName() names, which the OSS export renames: read off where land.js really is.
const RUNNER_REL = path.join(CTM_DIR, path.basename(path.dirname(require.resolve('../bin/land.js'))), 'land.js');
const LANDING_LIB_REL = path.join(CTM_DIR, 'lib', 'landing');

// A scratch base directory whose REAL path is known: git reports /private/var/… for an os.tmpdir()
// that spells /var/…, and re-rooting a path compares the two spellings.
function scratchBase(name) {
  return fs.realpathSync(world.mkTmp(`landing-runner-code-${name}-`));
}

function scratchRepo(name) {
  const base = scratchBase(name);
  const repo = path.join(base, 'repo');
  fs.mkdirSync(repo);
  world.initRepo(repo);
  return { base, repo, worktree: path.join(base, 'linked') };
}

after(async () => {
  await world.cleanup();
});

test('T1 runnerScriptFor re-roots a linked worktree script at the main worktree', () => {
  const { repo, worktree } = scratchRepo('main');
  world.commitFile(repo, RUNNER_REL, '// runner v1\n', 'base');
  world.runOk(repo, ['branch', 'feature']);
  world.addWorktree(repo, worktree, 'feature');

  const self = path.join(worktree, RUNNER_REL);
  const got = runnerScriptFor(repo, self);
  assert.notStrictEqual(got, self, 'never the caller\'s own linked-worktree copy');
  assert.strictEqual(fs.realpathSync(got), fs.realpathSync(path.join(repo, RUNNER_REL)));
});

test('T2 a main checkout that predates the file keeps the caller\'s own script', () => {
  const { repo, worktree } = scratchRepo('stale');
  world.commitFile(repo, 'README.md', 'base\n', 'base'); // main has no runner script yet
  world.runOk(repo, ['checkout', '-q', '-b', 'newer']);
  world.commitFile(repo, RUNNER_REL, '// runner v1\n', 'adds the runner');
  world.runOk(repo, ['checkout', '-q', 'main']);
  world.addWorktree(repo, worktree, 'newer');

  const self = path.join(worktree, RUNNER_REL);
  assert.ok(fs.existsSync(self), 'the linked worktree carries the file');
  assert.strictEqual(runnerScriptFor(repo, self), self);
});

test('T3 landingCodeRevision follows the committed landing code only', () => {
  const { repo } = scratchRepo('revision');
  world.commitFile(repo, RUNNER_REL, '// runner v1\n', 'base');
  world.commitFile(repo, path.join(LANDING_LIB_REL, 'git.js'), '// landing lib v1\n', 'landing lib');
  const base = landingCodeRevision(repo);
  assert.strictEqual(typeof base, 'string');

  world.commitFile(repo, 'README.md', 'notes\n', 'unrelated');
  assert.strictEqual(landingCodeRevision(repo), base, 'an unrelated commit does not move it');

  world.commitFile(repo, path.join(LANDING_LIB_REL, 'runner-code.js'), '// new module\n', 'lib moves');
  const afterLib = landingCodeRevision(repo);
  assert.notStrictEqual(afterLib, base, 'a landing-lib commit moves it');

  world.commitFile(repo, RUNNER_REL, '// runner v2\n', 'cli moves');
  const afterCli = landingCodeRevision(repo);
  assert.notStrictEqual(afterCli, afterLib, 'a CLI commit moves it');

  world.commitFile(repo, 'README.md', 'notes again\n', 'unrelated again');
  assert.strictEqual(landingCodeRevision(repo), afterCli, 'an unrelated commit leaves it alone');
});

test('T4 landingCodeRevision is null wherever git cannot say', () => {
  assert.strictEqual(landingCodeRevision(scratchBase('plain')), null, 'not a repository');

  const { repo } = scratchRepo('incomplete');
  world.commitFile(repo, 'README.md', 'x\n', 'base');
  assert.strictEqual(landingCodeRevision(repo), null, 'no landing tree at HEAD');
  world.commitFile(repo, RUNNER_REL, '// runner only\n', 'runner, no landing lib');
  assert.strictEqual(landingCodeRevision(repo), null, 'no landing lib at HEAD');
});

describe('T5 shouldHandOff', () => {
  test('hands off only between two known, different revisions', () => {
    assert.strictEqual(shouldHandOff(null, 'a'), false);
    assert.strictEqual(shouldHandOff('a', null), false);
    assert.strictEqual(shouldHandOff(undefined, 'a'), false);
    assert.strictEqual(shouldHandOff(null, null), false);
    assert.strictEqual(shouldHandOff('', 'b'), false);
    assert.strictEqual(shouldHandOff('a', 'a'), false);
    assert.strictEqual(shouldHandOff('a', 'b'), true);
  });
});

// --- The certified engine pin (lib/landing/runtime-pin.js) ---------------------------------

const PIN_GATES = [{ name: 'ok', run: 'true', timeoutSeconds: 60 }];
const PIN_GATES_TWEAKED = () => [{ name: 'other', run: 'true', timeoutSeconds: 60 }];
const pinConfig = (extra) => ({ target: 'main', gates: PIN_GATES, cachePaths: [], ...extra });
const pinCtx = (repo, root, extra) => ({ cwd: repo, root, config: pinConfig(extra) });
const refusal = (code) => (error) => Boolean(error) && error.code === code;

// A minimal stand-in for THIS repository: the landing library and the CLI at the layout paths the
// production module derives — never a project-name literal (tools/layout-literal-lint.js).
function pinRepo(name) {
  const base = scratchBase(name);
  const repo = path.join(base, 'repo');
  fs.mkdirSync(repo);
  world.initRepo(repo);
  world.commitFile(repo, path.join(runtime.LANDING_LIB_REL, 'git.js'), '// landing lib v1\n', 'landing lib');
  world.commitFile(repo, runtime.RELATIVE_CLI, '// runner v1\n', 'runner');
  return { base, repo, root: state.landingDir(repo) };
}

const revOf = (repo, rev) => world.runOk(repo, ['rev-parse', rev]).trim();
const engineRevisionOf = (repo, rev) => `${revOf(repo, `${rev}:${runtime.LANDING_LIB_REL}`)}:${revOf(repo, `${rev}:${runtime.RELATIVE_CLI}`)}`;

// The proof a gate run leaves behind: the verdict-cache entry AND the gate log it names, both written
// through the production store.
function recordPinProof(repo, root, rev) {
  const tree = revOf(repo, `${rev}^{tree}`);
  const proofLogPath = path.join(root, 'logs', `gate-${tree}.log`);
  fs.mkdirSync(path.dirname(proofLogPath), { recursive: true });
  fs.writeFileSync(proofLogPath, 'gate ran\n');
  gate.recordVerdict(root, {
    tree, verdict: 'PASS', gatesHash: gatesHash(PIN_GATES), at: new Date().toISOString(), seconds: 1, jobId: 'pin-test', logPath: proofLogPath, reason: null,
  });
  return { tree, proofLogPath };
}

function enrollV2(root) {
  return publicationStore.initializeEventualControl(root, {
    contract: 1, controlVersion: 2, revision: 1,
    installationId: 'inst-pin', publisherId: 'inst-pin', target: 'main',
    remote: 'origin', remoteUrl: 'git@example.invalid:repo.git', remoteBranch: 'refs/heads/main',
    activeEpochId: 'epoch-1', publication: 'held', owner: 'pin-test', reason: 'engine pin test', promotion: null,
    integration: {
      mode: 'optimistic-main', ref: 'refs/heads/main', validatedRef: 'refs/heads/validated/main',
      generation: 1, intentId: null, expectedFrom: null, expectedTo: null,
    },
  });
}

function enrollV1(root) {
  return publicationStore.initializeControl(root, {
    contract: 1, controlVersion: 1, revision: 1,
    installationId: 'inst-pin', publisherId: 'inst-pin', target: 'main',
    remote: 'origin', remoteUrl: 'git@example.invalid:repo.git', remoteBranch: 'refs/heads/main',
    activeEpochId: null, publication: 'open', owner: null, reason: null, promotion: null,
  });
}

// A pass-through fs whose calls are counted, so "an idempotent prepare wrote nothing" is asserted as a
// behaviour (no rename, no fsync) rather than as a comment.
function countingFs(counters) {
  return new Proxy(fs, {
    get(target, prop) {
      const value = target[prop];
      if (typeof value !== 'function') return value;
      return (...args) => {
        counters[prop] = (counters[prop] || 0) + 1;
        return value.apply(target, args);
      };
    },
  });
}

const writePinFile = (root, record) => fs.writeFileSync(runtime.pinFile(root), `${JSON.stringify(record)}\n`);
const verdictFile = (root, tree) => path.join(root, 'verdicts', `${tree}.json`);

// A tamper fixture: the verdict cache entry for `tree`, written straight to the file the store keys on,
// so a record whose own fields disagree with its location can be modelled.
const writeVerdictFile = (root, tree, record) => fs.writeFileSync(verdictFile(root, tree), `${JSON.stringify(record)}\n`);

// A pass-through fs whose `lstatSync` fires `onRuntimeRoot` the first time it sees `dir`, i.e. at the one
// point in `prepareRuntimePin` that sits between the pin it read before materializing and the pin it
// re-reads under the mutex. That is exactly where a concurrent writer would land.
function fsWithRuntimeRootSwap(dir, onRuntimeRoot) {
  let fired = false;
  return new Proxy(fs, {
    get(target, prop) {
      if (prop !== 'lstatSync') return target[prop];
      return (target0) => {
        if (!fired && target0 === dir) {
          fired = true;
          onRuntimeRoot();
        }
        return target.lstatSync(target0);
      };
    },
  });
}

describe('P1..P3 prepareRuntimePin', () => {
  test('P1 refuses a commit with no stored PASS verdict, and claims nothing', () => {
    const { repo, root } = pinRepo('pin-unproven');
    const oid = revOf(repo, 'HEAD');
    assert.throws(
      () => runtime.prepareRuntimePin(pinCtx(repo, root), { oid, gatesHash: gatesHash(PIN_GATES) }),
      refusal('runtime_pin_unproven'),
    );
    assert.strictEqual(runtime.readRuntimePin(root), null, 'no pin was recorded');
    assert.strictEqual(fs.existsSync(runtime.runtimeCheckout(root, oid)), false, 'no checkout was materialized');
  });

  test('P2 refuses a gates hash that is not this policy\'s own', () => {
    const { repo, root } = pinRepo('pin-hash');
    const oid = revOf(repo, 'HEAD');
    recordPinProof(repo, root, oid);
    assert.throws(
      () => runtime.prepareRuntimePin(pinCtx(repo, root), { oid, gatesHash: 'f'.repeat(64) }),
      refusal('runtime_pin_unproven'),
    );
    assert.throws(
      () => runtime.prepareRuntimePin(pinCtx(repo, root, { gates: PIN_GATES_TWEAKED() }), { oid, gatesHash: gatesHash(PIN_GATES) }),
      refusal('runtime_pin_unproven'),
      'a policy with other gates cannot pin proof recorded under these ones',
    );
    assert.strictEqual(runtime.readRuntimePin(root), null);
  });

  test('P2b refuses a commit outside the target, and one that carries no engine at all', () => {
    const { repo, root } = pinRepo('pin-ancestor');
    const oid = revOf(repo, 'HEAD');
    recordPinProof(repo, root, oid);
    const orphan = world.runOk(repo, ['commit-tree', `${oid}^{tree}`, '-m', 'orphan']).trim();
    assert.throws(
      () => runtime.prepareRuntimePin(pinCtx(repo, root), { oid: orphan, gatesHash: gatesHash(PIN_GATES) }),
      refusal('runtime_pin_unproven'),
      'an unreachable commit is never a pinned engine',
    );

    const bare = scratchBase('pin-bare');
    const bareRepo = path.join(bare, 'repo');
    fs.mkdirSync(bareRepo);
    world.initRepo(bareRepo);
    world.commitFile(bareRepo, 'count.txt', 'base\n', 'base');
    const bareOid = revOf(bareRepo, 'HEAD');
    const bareRoot = state.landingDir(bareRepo);
    recordPinProof(bareRepo, bareRoot, bareOid);
    assert.throws(
      () => runtime.prepareRuntimePin(pinCtx(bareRepo, bareRoot), { oid: bareOid, gatesHash: gatesHash(PIN_GATES) }),
      refusal('engine_revision_unknown'),
      'a commit without the landing lib and the CLI cannot name an engine revision',
    );
  });

  test('P3 records the exact pin for a proven commit, with a detached clean checkout', () => {
    const { repo, root } = pinRepo('pin-ok');
    const oid = revOf(repo, 'HEAD');
    const proof = recordPinProof(repo, root, oid);
    const prepared = runtime.prepareRuntimePin(pinCtx(repo, root), { oid, gatesHash: gatesHash(PIN_GATES) });
    assert.deepStrictEqual(Object.keys(prepared.pin), [...runtime.PIN_KEYS], 'exactly the keys');
    assert.strictEqual(prepared.pin.contract, 1);
    assert.strictEqual(prepared.pin.oid, oid);
    assert.strictEqual(prepared.pin.tree, proof.tree);
    assert.strictEqual(prepared.pin.engineRevision, engineRevisionOf(repo, oid));
    assert.strictEqual(prepared.pin.relativeCli, runtime.RELATIVE_CLI, 'derived from this module\'s own layout');
    assert.strictEqual(prepared.pin.gatesHash, gatesHash(PIN_GATES));
    assert.strictEqual(prepared.pin.proofLogPath, proof.proofLogPath);
    assert.strictEqual(prepared.written, true);
    assert.deepStrictEqual(runtime.readRuntimePin(root), prepared.pin);
    assert.strictEqual(prepared.dir, runtime.runtimeCheckout(root, oid));
    assert.strictEqual(prepared.script, path.join(prepared.dir, runtime.RELATIVE_CLI.split('/').join(path.sep)));
    assert.strictEqual(world.runOk(prepared.dir, ['rev-parse', 'HEAD']).trim(), oid);
    assert.strictEqual(world.runOk(prepared.dir, ['rev-parse', '--abbrev-ref', 'HEAD']).trim(), 'HEAD', 'detached');
    assert.strictEqual(world.runOk(prepared.dir, ['status', '--porcelain', '--untracked-files=no']).trim(), '', 'clean tracked files');
    assert.deepStrictEqual(runtime.resolveRuntimePin({ root }), { pin: prepared.pin, dir: prepared.dir, script: prepared.script });
  });

  test('P3b links only the declared cache paths into the checkout', () => {
    const { repo, root } = pinRepo('pin-cache');
    fs.mkdirSync(path.join(repo, 'node_modules'));
    fs.writeFileSync(path.join(repo, 'node_modules', '.keep'), 'x\n');
    const oid = revOf(repo, 'HEAD');
    recordPinProof(repo, root, oid);
    const prepared = runtime.prepareRuntimePin(pinCtx(repo, root, { cachePaths: ['node_modules'] }), { oid, gatesHash: gatesHash(PIN_GATES) });
    assert.strictEqual(fs.lstatSync(path.join(prepared.dir, 'node_modules')).isSymbolicLink(), true, 'the declared cache path is a link');
    assert.strictEqual(runtime.resolveRuntimePin({ root }).dir, prepared.dir, 'and the checkout is still the pinned one');
  });
});

describe('P4..P6 pin identity, CAS and tamper', () => {
  test('P4 a repeated prepare of the same pin changes no content but re-establishes durability', () => {
    const { repo, root } = pinRepo('pin-idem');
    const oid = revOf(repo, 'HEAD');
    recordPinProof(repo, root, oid);
    const first = runtime.prepareRuntimePin(pinCtx(repo, root), { oid, gatesHash: gatesHash(PIN_GATES) });
    const counters = {};
    const again = runtime.prepareRuntimePin(pinCtx(repo, root), { oid, gatesHash: gatesHash(PIN_GATES) }, { fsImpl: countingFs(counters) });
    assert.strictEqual(again.written, false);
    assert.strictEqual(again.idempotent, true);
    assert.strictEqual(again.durability, 'established');
    assert.deepStrictEqual(again.pin, first.pin);
    // No content changed, but VISIBILITY is not accepted as durability: the record is re-written through
    // the durable path (rename + fsync) before the idempotent result is returned.
    assert.strictEqual(counters.renameSync || 0, 1, 'the existing record is re-established durably');
    assert.ok((counters.fsyncSync || 0) >= 1, 'and its directory entry is flushed');
  });

  test('P5 re-pinning checks the caller\'s prior pin and refuses CAS drift', () => {
    const { repo, root } = pinRepo('pin-cas');
    const first = revOf(repo, 'HEAD');
    recordPinProof(repo, root, first);
    const pinned = runtime.prepareRuntimePin(pinCtx(repo, root), { oid: first, gatesHash: gatesHash(PIN_GATES) });
    assert.strictEqual(pinned.written, true);
    // main advances with a new landing lib, certified: a caller that read the FIRST pin may re-pin
    const second = world.commitFile(repo, path.join(runtime.LANDING_LIB_REL, 'git.js'), '// landing lib v2\n', 'landing lib v2');
    recordPinProof(repo, root, second);
    const rePinned = runtime.prepareRuntimePin(pinCtx(repo, root), { oid: second, gatesHash: gatesHash(PIN_GATES) }, { expectedPrior: first });
    assert.strictEqual(rePinned.written, true);
    assert.strictEqual(rePinned.pin.oid, second);
    assert.notStrictEqual(rePinned.pin.engineRevision, pinned.pin.engineRevision, 'a landing-lib change moves the engine revision');
    // a caller whose prior pin is not the one on disk is refused, and the pin is left alone:
    // `null` says "I read that nothing is pinned" and `first` says "I read the first pin" — both are
    // stale now that the pin is `second`.
    assert.throws(
      () => runtime.prepareRuntimePin(pinCtx(repo, root), { oid: first, gatesHash: gatesHash(PIN_GATES) }, { expectedPrior: null }),
      refusal('runtime_pin_cas_drift'),
    );
    assert.throws(
      () => runtime.prepareRuntimePin(pinCtx(repo, root), { oid: first, gatesHash: gatesHash(PIN_GATES) }, { expectedPrior: first }),
      refusal('runtime_pin_cas_drift'),
    );
    assert.strictEqual(runtime.readRuntimePin(root).oid, second, 'the refused prepares changed nothing');
    // ... and a caller that read the pin that is really there is allowed to move it
    const rolledBack = runtime.prepareRuntimePin(pinCtx(repo, root), { oid: first, gatesHash: gatesHash(PIN_GATES) }, { expectedPrior: second });
    assert.strictEqual(rolledBack.written, true);
    assert.strictEqual(rolledBack.pin.oid, first);
    assert.strictEqual(runtime.readRuntimePin(root).oid, first);
  });

  test('P6 a malformed/tampered/missing pin and a vanished proof all fail closed', () => {
    const { repo, root } = pinRepo('pin-tamper');
    const oid = revOf(repo, 'HEAD');
    recordPinProof(repo, root, oid);
    const prepared = runtime.prepareRuntimePin(pinCtx(repo, root), { oid, gatesHash: gatesHash(PIN_GATES) });
    enrollV2(root);
    const self = path.join(repo, runtime.RELATIVE_CLI);
    assert.strictEqual(runnerScriptFor(repo, self), prepared.script, 'precondition: the pin is honored');

    writePinFile(root, { ...prepared.pin, extra: true });
    assert.throws(() => runtime.resolveRuntimePin({ root }), refusal('runtime_pin_invalid'), 'unknown keys are refused');
    assert.throws(() => runnerScriptFor(repo, self), refusal('runtime_pin_invalid'), 'never main\'s script');
    assert.throws(() => landingCodeRevision(repo), refusal('runtime_pin_invalid'));

    writePinFile(root, { ...prepared.pin, relativeCli: '../escape.js' });
    assert.throws(() => runtime.resolveRuntimePin({ root }), refusal('runtime_pin_invalid'), 'traversal is refused');

    writePinFile(root, prepared.pin);
    const runnable = path.join(prepared.dir, runtime.RELATIVE_CLI.split('/').join(path.sep));
    fs.writeFileSync(runnable, '// tampered\n');
    assert.throws(() => runtime.resolveRuntimePin({ root }), refusal('runtime_pin_invalid'), 'a dirty checkout is refused');
    assert.throws(() => runnerScriptFor(repo, self), refusal('runtime_pin_invalid'));
    fs.writeFileSync(runnable, '// runner v1\n');
    assert.strictEqual(runtime.resolveRuntimePin({ root }).script, prepared.script, 'restoring the bytes restores the pin');

    const elsewhere = path.join(root, 'elsewhere.json');
    fs.writeFileSync(elsewhere, `${JSON.stringify(prepared.pin)}\n`);
    fs.rmSync(runtime.pinFile(root));
    fs.symlinkSync(elsewhere, runtime.pinFile(root));
    assert.throws(() => runtime.resolveRuntimePin({ root }), refusal('runtime_pin_invalid'), 'a symlinked record is refused');

    fs.rmSync(runtime.pinFile(root));
    writePinFile(root, prepared.pin);
    fs.rmSync(path.join(root, 'verdicts', `${prepared.pin.tree}.json`));
    // A PASS also lives in its durable sidecar, so a vanished proof is both records gone.
    fs.rmSync(path.join(root, 'verdicts', `${prepared.pin.tree}.pass.json`), { force: true });
    assert.throws(() => runtime.resolveRuntimePin({ root }), refusal('runtime_pin_unproven'), 'a vanished proof is unproven');
    assert.throws(() => runnerScriptFor(repo, self), refusal('runtime_pin_unproven'));

    fs.rmSync(runtime.pinFile(root));
    assert.throws(() => runtime.resolveRuntimePin({ root }), refusal('runtime_pin_unproven'), 'a missing pin is unproven');
    assert.throws(() => runnerScriptFor(repo, self), refusal('runtime_pin_unproven'), 'and the runner never falls back to main');
  });

  test('P8 a durable write failure is re-read, never reported as a rollback', () => {
    const { repo, root } = pinRepo('pin-write');
    const oid = revOf(repo, 'HEAD');
    recordPinProof(repo, root, oid);
    const ctx = pinCtx(repo, root);
    const request = { oid, gatesHash: gatesHash(PIN_GATES) };

    // (a) the rename never happened: the pin is absent, and the error says exactly that.
    const noRename = new Proxy(fs, {
      get(target, prop) {
        if (prop === 'renameSync') return () => { throw new Error('injected rename failure'); };
        return target[prop];
      },
    });
    assert.throws(
      () => runtime.prepareRuntimePin(ctx, request, { fsImpl: noRename }),
      (error) => error.code === 'runtime_pin_write_failed' && error.pinState === 'unknown',
      'an unreadable pin is reported as unknown, not as "unchanged"',
    );
    assert.strictEqual(runtime.readRuntimePin(root), null, 'no pin was claimed');

    // (b) the rename DID land and the directory fsync failed: the write is reported as failed, and the
    // re-read reports VISIBILITY only — never `committed`, because an un-fsynced directory entry can be
    // lost by a crash, and never a rollback, because the bytes may already be there.
    let opens = 0;
    const dirSyncFails = new Proxy(fs, {
      get(target, prop) {
        if (prop !== 'openSync') return target[prop];
        return (...args) => {
          opens += 1;
          if (opens === 2) throw new Error('injected directory open failure');
          return target.openSync(...args);
        };
      },
    });
    assert.throws(
      () => runtime.prepareRuntimePin(ctx, request, { fsImpl: dirSyncFails }),
      (error) => error.code === 'runtime_pin_write_failed' && error.pinState === 'visible' && error.durability === 'unknown',
      'a visible but un-fsynced record is never reported as committed',
    );
    assert.strictEqual(runtime.readRuntimePin(root).oid, oid, 'the reported failure is not a rollback');
    assert.strictEqual(runtime.resolveRuntimePin({ root }).script, runtime.runtimeCheckout(root, oid) + path.sep + runtime.RELATIVE_CLI.split('/').join(path.sep));

    // (c) ... so a re-prepare after that visible-but-unknown write re-establishes durability: the record
    // does not change, but the durable write happens again instead of being skipped as "already there".
    const counters = {};
    const rePrepared = runtime.prepareRuntimePin(ctx, request, { fsImpl: countingFs(counters) });
    assert.strictEqual(rePrepared.written, false);
    assert.strictEqual(rePrepared.durability, 'established');
    assert.strictEqual(counters.renameSync || 0, 1, 'durability is re-established, not assumed');
    assert.ok((counters.fsyncSync || 0) >= 1, 'and the directory entry is flushed');
  });
});

describe('P7 enrollment decides the engine, not main', () => {
  test('an enrolled repository runs the pinned checkout and main advancement does not move it', () => {
    const { repo, root } = pinRepo('pin-enrolled');
    const oid = revOf(repo, 'HEAD');
    recordPinProof(repo, root, oid);
    const prepared = runtime.prepareRuntimePin(pinCtx(repo, root), { oid, gatesHash: gatesHash(PIN_GATES) });
    enrollV2(root);
    const self = path.join(repo, runtime.RELATIVE_CLI);
    assert.strictEqual(runnerScriptFor(repo, self), prepared.script);
    assert.strictEqual(landingCodeRevision(repo), prepared.pin.engineRevision);

    const moved = world.commitFile(repo, runtime.RELATIVE_CLI, '// runner v2 (unverified)\n', 'unverified main move');
    assert.notStrictEqual(moved, oid);
    assert.notStrictEqual(engineRevisionOf(repo, moved), prepared.pin.engineRevision, 'main really moved');
    assert.strictEqual(runnerScriptFor(repo, self), prepared.script, 'the pinned checkout, not main\'s script');
    assert.strictEqual(landingCodeRevision(repo), prepared.pin.engineRevision, 'the pinned revision, not main\'s');
    assert.strictEqual(shouldHandOff(landingCodeRevision(repo), landingCodeRevision(repo)), false);
  });

  test('a v1 control keeps the legacy answer, and a damaged enrollment sentinel throws', () => {
    const v1 = pinRepo('pin-v1');
    enrollV1(v1.root);
    const self = path.join(v1.repo, runtime.RELATIVE_CLI);
    assert.strictEqual(runnerScriptFor(v1.repo, self), self, 'v1 is not enrolled: main\'s own copy');
    assert.strictEqual(landingCodeRevision(v1.repo), engineRevisionOf(v1.repo, 'HEAD'));

    const damaged = pinRepo('pin-damaged');
    fs.mkdirSync(path.join(damaged.root, 'publication-control'), { recursive: true });
    assert.throws(() => runnerScriptFor(damaged.repo, 'ignored'), refusal('control_missing'), 'an enrolled dir with no control is damage');
    assert.throws(() => landingCodeRevision(damaged.repo), refusal('control_missing'));
    fs.writeFileSync(path.join(damaged.root, 'publication-control', 'control.json'), '{ not json\n');
    assert.throws(() => runnerScriptFor(damaged.repo, 'ignored'), refusal('control_unreadable'));
    assert.throws(() => landingCodeRevision(damaged.repo), refusal('control_unreadable'));
  });
});

describe('P9 the proof is validated in full, by both callers', () => {
  test('P9a refuses a verdict whose own record names another tree, or carries no contract', () => {
    const { repo, root } = pinRepo('pin-proof-tree');
    const oid = revOf(repo, 'HEAD');
    const proof = recordPinProof(repo, root, oid);
    const other = world.commitFile(repo, 'other.txt', 'x\n', 'other tree');
    const otherTree = revOf(repo, `${other}^{tree}`);
    assert.notStrictEqual(otherTree, proof.tree);
    const genuine = JSON.parse(fs.readFileSync(verdictFile(root, proof.tree), 'utf8'));
    // A PASS also lives in its durable
    // sidecar, which is read first, so every record this case plants goes to both files.
    const writeRecord = (record) => {
      writeVerdictFile(root, proof.tree, record);
      fs.writeFileSync(path.join(root, 'verdicts', `${proof.tree}.pass.json`), `${JSON.stringify(record)}\n`);
    };

    // A verdict file copied from another tree: the store keys it by its file name, and only the record's
    // own `tree` field can catch that.
    writeRecord({ ...genuine, tree: otherTree });
    assert.throws(
      () => runtime.prepareRuntimePin(pinCtx(repo, root), { oid, gatesHash: gatesHash(PIN_GATES) }),
      refusal('runtime_pin_unproven'),
      'a verdict copied from another tree is not this tree\'s proof',
    );

    const { contract, ...withoutContract } = genuine;
    assert.strictEqual(contract, 1);
    writeRecord({ ...withoutContract, tree: proof.tree });
    assert.throws(
      () => runtime.prepareRuntimePin(pinCtx(repo, root), { oid, gatesHash: gatesHash(PIN_GATES) }),
      refusal('runtime_pin_unproven'),
      'a verdict with no contract stamp is not proof',
    );

    writeRecord(genuine);
    assert.strictEqual(runtime.prepareRuntimePin(pinCtx(repo, root), { oid, gatesHash: gatesHash(PIN_GATES) }).written, true, 'the genuine proof pins');
  });

  test('P9b refuses a proof whose gate log is gone or symlinked', () => {
    const { repo, root } = pinRepo('pin-proof-log');
    const oid = revOf(repo, 'HEAD');
    recordPinProof(repo, root, oid);
    const tree = revOf(repo, `${oid}^{tree}`);
    const hash = gatesHash(PIN_GATES);
    const record = (logPath) => gate.recordVerdict(root, {
      tree, verdict: 'PASS', gatesHash: hash, at: new Date().toISOString(), seconds: 1, jobId: 'pin-test', logPath, reason: null,
    });

    record(path.join(root, 'logs', 'gone.log'));
    assert.throws(() => runtime.prepareRuntimePin(pinCtx(repo, root), { oid, gatesHash: hash }), refusal('runtime_pin_unproven'), 'a missing gate log is not proof');

    const real = path.join(root, 'logs', 'real.log');
    fs.writeFileSync(real, 'gate ran\n');
    const link = path.join(root, 'logs', 'link.log');
    record(link);
    fs.symlinkSync(real, link);
    assert.throws(() => runtime.prepareRuntimePin(pinCtx(repo, root), { oid, gatesHash: hash }), refusal('runtime_pin_unproven'), 'a symlinked gate log is not proof');
  });

  test('P9c resolve requires the proof the pin itself names', () => {
    const { repo, root } = pinRepo('pin-proof-pin');
    const oid = revOf(repo, 'HEAD');
    const proof = recordPinProof(repo, root, oid);
    const prepared = runtime.prepareRuntimePin(pinCtx(repo, root), { oid, gatesHash: gatesHash(PIN_GATES) });
    assert.strictEqual(runtime.resolveRuntimePin({ root }).script, prepared.script, 'precondition');
    const record = (logPath) => gate.recordVerdict(root, {
      tree: proof.tree, verdict: 'PASS', gatesHash: gatesHash(PIN_GATES), at: new Date().toISOString(), seconds: 1, jobId: 'pin-test', logPath, reason: null,
    });

    // The same tree re-recorded under a different real log is still a valid verdict — just not this pin's
    // evidence, which is what the pin's own `proofLogPath` is for.
    const later = path.join(root, 'logs', 'later.log');
    fs.writeFileSync(later, 'gate ran again\n');
    record(later);
    assert.throws(() => runtime.resolveRuntimePin({ root }), refusal('runtime_pin_unproven'), 'the pin names a proof that is no longer the recorded one');

    record(proof.proofLogPath);
    fs.rmSync(proof.proofLogPath);
    assert.throws(() => runtime.resolveRuntimePin({ root }), refusal('runtime_pin_unproven'), 'a removed gate log is not proof');
  });
});

describe('P10 the caller\'s expectedPrior is a precondition, checked first', () => {
  test('a stale expectedPrior is refused even when the record already matches', () => {
    const { repo, root } = pinRepo('pin-prior');
    const oid = revOf(repo, 'HEAD');
    recordPinProof(repo, root, oid);
    const prepared = runtime.prepareRuntimePin(pinCtx(repo, root), { oid, gatesHash: gatesHash(PIN_GATES) });
    const request = { oid, gatesHash: gatesHash(PIN_GATES) };

    assert.throws(
      () => runtime.prepareRuntimePin(pinCtx(repo, root), request, { expectedPrior: null }),
      refusal('runtime_pin_cas_drift'),
      'the caller asserted "nothing is pinned" and is wrong, matching record or not',
    );
    assert.throws(
      () => runtime.prepareRuntimePin(pinCtx(repo, root), request, { expectedPrior: { ...prepared.pin, gatesHash: 'f'.repeat(64) } }),
      refusal('runtime_pin_cas_drift'),
      'an object precondition is compared field for field, not by oid alone',
    );
    const again = runtime.prepareRuntimePin(pinCtx(repo, root), request, { expectedPrior: prepared.pin });
    assert.strictEqual(again.written, false);
    assert.strictEqual(again.idempotent, true);
    assert.strictEqual(runtime.prepareRuntimePin(pinCtx(repo, root), request, { expectedPrior: oid }).written, false, 'the oid shorthand still works');
  });

  test('an unusable precondition is a caller error, not a CAS outcome', () => {
    const { repo, root } = pinRepo('pin-prior-shape');
    const oid = revOf(repo, 'HEAD');
    recordPinProof(repo, root, oid);
    const request = { oid, gatesHash: gatesHash(PIN_GATES) };
    for (const bad of [{}, { oid }, 7, 'not-an-oid', [oid]]) {
      assert.throws(
        () => runtime.prepareRuntimePin(pinCtx(repo, root), request, { expectedPrior: bad }),
        refusal('runtime_pin_invalid'),
        `expectedPrior ${JSON.stringify(bad)} is not null, an oid or a full record`,
      );
    }
    assert.strictEqual(runtime.readRuntimePin(root), null, 'nothing was pinned by the refusals');
  });
});

describe('P11 concurrent movement is compared field for field', () => {
  test('a pin that changed only in one field while this call worked is drift', () => {
    const { repo, root } = pinRepo('pin-concurrent');
    const oid = revOf(repo, 'HEAD');
    recordPinProof(repo, root, oid);
    const prepared = runtime.prepareRuntimePin(pinCtx(repo, root), { oid, gatesHash: gatesHash(PIN_GATES) });
    const variant = { ...prepared.pin, gatesHash: 'f'.repeat(64) };
    // A concurrent writer lands between this call's pre-read and its write and keeps the SAME oid: an
    // oid-only comparison would accept the write.
    const fsImpl = fsWithRuntimeRootSwap(runtime.runtimeRoot(root), () => writePinFile(root, variant));
    assert.throws(
      () => runtime.prepareRuntimePin(pinCtx(repo, root), { oid, gatesHash: gatesHash(PIN_GATES) }, { fsImpl }),
      refusal('runtime_pin_cas_drift'),
      'the pin moved underneath this call',
    );
    assert.deepStrictEqual(runtime.readRuntimePin(root), variant, 'the concurrent writer\'s record is untouched');
    writePinFile(root, prepared.pin);
    assert.strictEqual(runtime.resolveRuntimePin({ root }).script, prepared.script, 'and the real pin still resolves');
  });
});

describe('P12 a pinned checkout is never rebuilt out from under a runner', () => {
  test('a corrupt checkout named by the current pin is a typed refusal, not a removal', () => {
    const { repo, root } = pinRepo('pin-noremove');
    const oid = revOf(repo, 'HEAD');
    recordPinProof(repo, root, oid);
    const prepared = runtime.prepareRuntimePin(pinCtx(repo, root), { oid, gatesHash: gatesHash(PIN_GATES) });
    // Replace the checkout with a directory that is not a worktree at all: the pin still names this path,
    // so a later prepare refuses rather than deleting something a runner may be executing.
    fs.rmSync(prepared.dir, { recursive: true, force: true });
    fs.mkdirSync(prepared.dir, { recursive: true });
    fs.writeFileSync(path.join(prepared.dir, 'junk.txt'), 'not a checkout\n');
    assert.throws(
      () => runtime.prepareRuntimePin(pinCtx(repo, root), { oid, gatesHash: gatesHash(PIN_GATES) }),
      refusal('runtime_pin_invalid'),
    );
    assert.strictEqual(fs.readFileSync(path.join(prepared.dir, 'junk.txt'), 'utf8'), 'not a checkout\n', 'nothing was removed or rebuilt');
  });

  test('a symlinked runtime directory is refused before anything is created through it', () => {
    const { base, repo, root } = pinRepo('pin-symlink-root');
    const oid = revOf(repo, 'HEAD');
    recordPinProof(repo, root, oid);
    const elsewhere = path.join(base, 'elsewhere');
    fs.mkdirSync(elsewhere);
    fs.mkdirSync(root, { recursive: true });
    fs.symlinkSync(elsewhere, runtime.runtimeRoot(root), 'dir');
    assert.throws(
      () => runtime.prepareRuntimePin(pinCtx(repo, root), { oid, gatesHash: gatesHash(PIN_GATES) }),
      refusal('runtime_pin_invalid'),
      'a redirected runtime root is not a place to materialize an engine',
    );
    assert.deepStrictEqual(fs.readdirSync(elsewhere), [], 'nothing was written through the symlink');
    assert.strictEqual(runtime.readRuntimePin(root), null);
  });
});

// --- L1..L7: the runner LAUNCH (lib/landing/runner-launch.js) -------------------------------------
// The incident this module fixes: `land submit` runs inside ctm.service's cgroup, so a
// `detached: true` runner is reaped the moment the unit restarts (`exit 143`). On such a host the
// runner is handed to a transient `systemd-run --user --scope` unit instead. Every case below drives
// the launcher with an INJECTED `spawn` and a fake EventEmitter child — no unit is ever created, no
// process is started, and no clock is read — so these are exactly the launch shapes production will
// take, pinned.

// `pid: undefined` is a REAL case (a launcher that reports no pid at all), so the default is applied
// only when the caller omits the property — a destructuring default would silently turn an explicit
// `undefined` back into 4321 and make that case untestable.
function childStub(options = {}) {
  const pid = Object.prototype.hasOwnProperty.call(options, 'pid') ? options.pid : 4321;
  const child = new EventEmitter();
  child.pid = pid;
  child.unrefCount = 0;
  child.unref = () => { child.unrefCount += 1; };
  return child;
}

// Records every launch and asks `next` for what that launch returns.
function launchingSpawn(next) {
  const calls = [];
  const spawn = (command, argv, options) => {
    calls.push({ command, argv, options });
    return next(calls.length - 1, { command, argv, options });
  };
  return { calls, spawn };
}

function launchLogPath(name) {
  return path.join(world.mkTmp(`runner-launch-${name}-`), 'runner.log');
}

describe('L1..L2 the platform/systemd matrix and the exact argv', () => {
  test('L1 only a systemd Linux service takes the transient-scope shape', () => {
    const matrix = [
      ['linux', { INVOCATION_ID: 'unit-1' }, 'scope'],
      ['linux', { INVOCATION_ID: 'unit-1', OTHER: 'x' }, 'scope'],
      ['linux', {}, 'direct'],
      ['linux', { INVOCATION_ID: '' }, 'direct'],
      ['linux', { INVOCATION_ID: undefined }, 'direct'],
      ['darwin', { INVOCATION_ID: 'unit-1' }, 'direct'],
      ['win32', { INVOCATION_ID: 'unit-1' }, 'direct'],
    ];
    for (const [platform, env, mode] of matrix) {
      const plan = runnerLaunch.planRunnerLaunch({ platform, env, script: '/repo/land.js' });
      assert.strictEqual(plan.mode, mode, `${platform} + ${JSON.stringify(env)} is ${mode}`);
      assert.strictEqual(runnerLaunch.usesTransientScope({ platform, env }), mode === 'scope');
      assert.strictEqual(plan.command, mode === 'scope' ? 'systemd-run' : process.execPath);
      assert.strictEqual(plan.unit === null, mode === 'direct', 'only a scope names a unit');
    }
  });

  test('L2 the scope argv is the transient-unit launcher, verbatim, with no shell in reach', () => {
    const script = '/repo/main worktree/$weird/land.js';
    const plan = runnerLaunch.planRunnerLaunch({
      platform: 'linux', env: { INVOCATION_ID: 'unit-1' }, nodePath: '/usr/bin/node', script, token: 'tok-1',
    });
    assert.deepStrictEqual(plan.argv, [
      '--user', '--scope', '--collect', '--quiet', '--expand-environment=no',
      '--unit=ctm-landing-runner-tok-1', '--', '/usr/bin/node', script, 'run',
    ]);
    assert.strictEqual(plan.argv[8], script, 'a space and a literal `$` survive verbatim (no shell, no expansion)');
    assert.strictEqual(plan.argv.includes('--'), true, 'the command is fenced off from systemd-run\'s own options');
    assert.strictEqual(plan.argv.includes('--slice-inherit'), false, 'never coupled to an inherited slice');
    assert.strictEqual(plan.unit, 'ctm-landing-runner-tok-1');
    assert.strictEqual(plan.argv.some((arg) => arg === '-p' || arg.startsWith('--setenv=') || arg.startsWith('--working-directory=')), false,
      'the scope inherits env, fds and cwd: none of them are argv');
    // `runnerArgs` is the ONE difference between the CLI drain and the CTM `run` endpoint (one pass).
    assert.deepStrictEqual(runnerLaunch.DEFAULT_RUNNER_ARGS, ['run'], 'the CLI\'s own drain is the default');
    assert.deepStrictEqual(plan.runnerArgs, ['run']);
    const once = runnerLaunch.planRunnerLaunch({
      platform: 'linux', env: { INVOCATION_ID: 'unit-1' }, nodePath: '/usr/bin/node', script,
      runnerArgs: ['run', '--once'], token: 'tok-1',
    });
    assert.deepStrictEqual(once.argv.slice(-2), ['run', '--once'], 'the CTM endpoint starts ONE pass');
    assert.strictEqual(once.argv.length, plan.argv.length + 1, 'one extra argument, nothing replaced');
    assert.deepStrictEqual(once.argv.slice(0, -1), plan.argv, 'and nothing else about the launch moves');
    assert.deepStrictEqual(
      runnerLaunch.planRunnerLaunch({ platform: 'darwin', env: {}, script, runnerArgs: ['run', '--once'] }).argv,
      [script, 'run', '--once'],
      'the direct shape carries the same args',
    );
  });
});

describe('L3..L4 what a scope launch owns', () => {
  test('L3 the scope inherits cwd, the scrubbed env and the log fd, and the launcher is unref\'d', () => {
    const logPath = launchLogPath('scope');
    const env = { INVOCATION_ID: 'unit-1', PATH: '/usr/bin', CTM_SECRET: 'not-in-argv' };
    const child = childStub();
    // The child writes through the inherited fd, i.e. exactly what a real runner's stdout does.
    const { calls, spawn } = launchingSpawn((index, call) => {
      fs.writeSync(call.options.stdio[1], 'child writes here\n');
      return child;
    });
    const lines = [];
    const result = runnerLaunch.launchRunner({
      cwd: '/repo/main',
      script: '/repo/main/ctm/bin/land.js',
      logPath,
      nodePath: '/usr/bin/node',
      platform: 'linux',
      env,
      spawn,
      progress: (line) => lines.push(line),
      token: 'tok-2',
    });

    assert.strictEqual(calls.length, 1);
    const call = calls[0];
    assert.strictEqual(call.command, 'systemd-run');
    assert.strictEqual(call.options.cwd, '/repo/main', 'cwd stays main\'s worktree');
    assert.strictEqual(call.options.env, env, 'the caller\'s scrubbed env, never a rebuilt one');
    assert.strictEqual(call.options.detached, true);
    assert.deepStrictEqual(call.options.stdio.slice(0, 1), ['ignore']);
    assert.strictEqual(typeof call.options.stdio[1], 'number');
    assert.strictEqual(call.options.stdio[2], call.options.stdio[1], 'stdout and stderr are the one log fd');
    assert.throws(() => fs.fstatSync(call.options.stdio[1]), (error) => error.code === 'EBADF', 'the parent copy is closed after the launch');
    assert.strictEqual(fs.readFileSync(logPath, 'utf8'), 'child writes here\n', 'the child inherited the fd');
    assert.strictEqual(call.argv.some((arg) => arg.includes('not-in-argv')), false, 'no env value ever reaches argv');

    assert.strictEqual(child.unrefCount, 1, 'unref\'d: submit returns while the scope keeps draining');
    assert.strictEqual(result.mode, 'scope');
    assert.strictEqual(result.scope, true);
    assert.strictEqual(result.pid, null, 'the launcher PID is not the process that holds the lease');
    assert.strictEqual(result.launchPid, 4321, 'the launcher PID is still reported, for diagnostics');
    assert.strictEqual(result.unit, 'ctm-landing-runner-tok-2');
    assert.strictEqual(result.logPath, logPath);
    assert.strictEqual(result.failed, false);
    assert.deepStrictEqual(lines, [`runner scope ctm-landing-runner-tok-2 launch requested (log: ${logPath})`]);
    assert.strictEqual(/\brunner \d+ started\b/.test(lines.join('\n')), false, 'a launcher start is never called a runner start');
  });

  test('L3b a launcher that reports no pid is still a requested scope launch', () => {
    const logPath = launchLogPath('nopid');
    const { spawn } = launchingSpawn(() => childStub({ pid: undefined }));
    const lines = [];
    const result = runnerLaunch.launchRunner({
      cwd: '/repo/main', script: '/repo/land.js', logPath, platform: 'linux',
      env: { INVOCATION_ID: 'unit-1' }, spawn, progress: (line) => lines.push(line), token: 'tok-nopid',
    });
    assert.strictEqual(result.pid, null);
    assert.strictEqual(result.launchPid, null);
    assert.deepStrictEqual(lines, [`runner scope ctm-landing-runner-tok-nopid launch requested (log: ${logPath})`]);
  });

  test('L4 every launch names its own bounded, path-free unit', () => {
    const names = new Set();
    for (let index = 0; index < 5; index += 1) names.add(runnerLaunch.runnerUnitName());
    assert.strictEqual(names.size, 5, 'crypto-derived names do not repeat');
    for (const name of names) {
      assert.match(name, /^ctm-landing-runner-[A-Za-z0-9_.:-]+$/);
      assert.ok(name.length <= runnerLaunch.UNIT_PREFIX.length + runnerLaunch.MAX_UNIT_SUFFIX, `${name} is bounded`);
      assert.ok(name.length < 255);
    }
    const first = runnerLaunch.planRunnerLaunch({ platform: 'linux', env: { INVOCATION_ID: 'u' }, script: '/s/land.js' });
    const second = runnerLaunch.planRunnerLaunch({ platform: 'linux', env: { INVOCATION_ID: 'u' }, script: '/s/land.js' });
    assert.notStrictEqual(first.unit, second.unit, 'two launches never collide on a unit name');

    const full = runnerLaunch.runnerUnitName(`a/../${'b'.repeat(120)} $HOME`);
    assert.strictEqual(full.includes('/'), false, 'a path-shaped token can never name a unit');
    assert.strictEqual(full.includes('\\'), false);
    assert.strictEqual(full.includes(' '), false);
    assert.strictEqual(full.includes('..'), false);
    assert.match(full, /^[A-Za-z0-9_-]+$/);
    assert.ok(full.length <= runnerLaunch.UNIT_PREFIX.length + runnerLaunch.MAX_UNIT_SUFFIX);
    assert.strictEqual(runnerLaunch.runnerUnitName(''), 'ctm-landing-runner-runner');
  });
});

describe('L5 a failed scope launch is reported once and never falls back', () => {
  function scopeFailure(trigger) {
    const logPath = launchLogPath(`fail-${trigger}`);
    const env = { INVOCATION_ID: 'unit-1', CTM_SECRET: 'not-in-argv' };
    let child = null;
    const { calls, spawn } = launchingSpawn(() => {
      if (trigger === 'throw') throw Object.assign(new Error('spawn /usr/bin/node EACCES'), { code: 'EACCES' });
      if (trigger === 'secret') throw new Error('spawn /bin/sh CTM_SECRET=not-in-argv');
      child = childStub();
      return child;
    });
    const lines = [];
    const result = runnerLaunch.launchRunner({
      cwd: '/repo/main', script: '/repo/land.js', logPath, platform: 'linux',
      env, spawn, progress: (line) => lines.push(line), token: `tok-${trigger}`,
    });
    return { result, calls, lines, logPath, child };
  }

  test('L5a a synchronous throw, an error event and a non-zero exit all report and stop', () => {
    for (const trigger of ['throw', 'error', 'exit']) {
      const { result, calls, lines, logPath, child } = scopeFailure(trigger);
      if (trigger === 'error') child.emit('error', new Error('spawn ENOENT'));
      if (trigger === 'exit') child.emit('exit', 3, null);

      assert.strictEqual(calls.length, 1, `${trigger}: exactly one launch attempt`);
      assert.strictEqual(calls[0].command, 'systemd-run', `${trigger}: the attempt was the scope launcher`);
      assert.strictEqual(calls.some((call) => call.command === process.execPath), false, `${trigger}: never a direct child`);
      if (trigger === 'throw') {
        assert.strictEqual(result.failed, true, 'a launcher that never started says so in its result');
        assert.strictEqual(result.pid, null);
        assert.strictEqual(result.launchPid, null);
        assert.strictEqual(result.reason, 'EACCES', 'the reason is the error CODE, not its message');
      } else {
        assert.strictEqual(result.pid, null, 'the returned pid is never a launcher pid');
      }
      const log = fs.readFileSync(logPath, 'utf8');
      const failureLines = log.split('\n').filter((line) => line.includes('[runner-launch]'));
      assert.strictEqual(failureLines.length, 1, `${trigger}: exactly one bounded failure line`);
      assert.strictEqual(log.includes('not-in-argv'), false, `${trigger}: the env is never logged`);
      assert.strictEqual(log.includes('/usr/bin/node'), false, `${trigger}: the message (which quotes argv) is never copied`);
      assert.ok(failureLines[0].length < 400, `${trigger}: the failure line stays bounded`);
      assert.strictEqual(lines.filter((line) => line.includes('ended unsuccessfully')).length, 1, `${trigger}: one progress line`);
      assert.strictEqual(log.includes('queued'), false, `${trigger}: the line claims nothing about the queue`);
    }
  });

  test('L5e an error with no safe code reports `unknown` and never quotes the message', () => {
    const { result, calls, logPath, lines } = scopeFailure('secret');
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(result.failed, true, 'the throw is reported, not lost');
    assert.strictEqual(result.reason, 'unknown');
    const log = fs.readFileSync(logPath, 'utf8');
    assert.match(log, /ended unsuccessfully \(unknown\)/);
    assert.strictEqual(log.includes('CTM_SECRET'), false, 'a message can quote argv, so it is never copied');
    assert.strictEqual(lines.filter((line) => line.includes('ended unsuccessfully (unknown)')).length, 1);
  });

  test('L5b a launcher that errors and then exits reports its failure exactly once', () => {
    const { lines, logPath, child } = scopeFailure('error-then-exit');
    child.emit('error', new Error('spawn ENOENT'));
    child.emit('exit', 3, null);
    const log = fs.readFileSync(logPath, 'utf8');
    assert.strictEqual(log.split('\n').filter((line) => line.includes('[runner-launch]')).length, 1, 'no double log for one failure');
    assert.strictEqual(lines.filter((line) => line.includes('ended unsuccessfully')).length, 1, 'no double progress line');
  });

  test('L5c a scope launcher that exits 0 is not a failure', () => {
    const { logPath, child, lines } = scopeFailure('exit0');
    child.emit('exit', 0, null);
    assert.strictEqual(fs.readFileSync(logPath, 'utf8'), '', 'a clean launcher exit writes nothing');
    assert.deepStrictEqual(lines, [`runner scope ctm-landing-runner-tok-exit0 launch requested (log: ${logPath})`]);
  });

  test('L5d a signal exit is a failure like a non-zero code', () => {
    const { logPath, child } = scopeFailure('signal');
    child.emit('exit', null, 'SIGTERM');
    assert.match(fs.readFileSync(logPath, 'utf8'),
      /\[runner-launch\] systemd-run scope ctm-landing-runner-tok-signal ended unsuccessfully \(signal SIGTERM\)/);
  });
});

describe('L6..L7 the legacy direct child is unchanged', () => {
  test('L6 a non-systemd host keeps today\'s detached child, byte for byte', () => {
    for (const [platform, env] of [['darwin', { INVOCATION_ID: 'unit-1' }], ['linux', {}]]) {
      const logPath = launchLogPath(`direct-${platform}`);
      const child = childStub({ pid: 777 });
      const { calls, spawn } = launchingSpawn(() => child);
      const lines = [];
      const result = runnerLaunch.launchRunner({
        cwd: '/repo/main', script: '/repo/main/ctm/bin/land.js', logPath, nodePath: process.execPath,
        platform, env, spawn, progress: (line) => lines.push(line),
      });
      assert.strictEqual(calls.length, 1);
      assert.strictEqual(calls[0].command, process.execPath);
      assert.deepStrictEqual(calls[0].argv, ['/repo/main/ctm/bin/land.js', 'run'], `${platform}: node <script> run`);
      assert.strictEqual(calls[0].options.cwd, '/repo/main');
      assert.strictEqual(calls[0].options.env, env);
      assert.strictEqual(calls[0].options.detached, true);
      assert.strictEqual(calls[0].options.stdio[0], 'ignore');
      assert.strictEqual(calls[0].options.stdio[2], calls[0].options.stdio[1], `${platform}: one log fd`);
      assert.throws(() => fs.fstatSync(calls[0].options.stdio[1]), (error) => error.code === 'EBADF', `${platform}: the parent fd is closed`);
      assert.strictEqual(child.unrefCount, 1);
      assert.strictEqual(result.mode, 'direct');
      assert.strictEqual(result.scope, false);
      assert.strictEqual(result.pid, 777, 'the direct child IS the runner: its real pid is returned');
      assert.strictEqual(result.launchPid, 777);
      assert.strictEqual(result.unit, null);
      assert.deepStrictEqual(lines, [`runner 777 started (log: ${logPath})`]);
    }
  });

  test('L7 a direct spawn that throws still propagates, with the log fd closed on the way out', () => {
    const logPath = launchLogPath('direct-throw');
    let seen = null;
    const spawn = (command, argv, options) => { seen = options.stdio[1]; throw new Error('boom'); };
    assert.throws(
      () => runnerLaunch.launchRunner({ cwd: '/repo/main', script: '/repo/land.js', logPath, platform: 'darwin', env: {}, spawn }),
      /boom/,
      'the legacy shape keeps throwing at its caller',
    );
    assert.strictEqual(typeof seen, 'number');
    assert.throws(() => fs.fstatSync(seen), (error) => error.code === 'EBADF');
  });
});
