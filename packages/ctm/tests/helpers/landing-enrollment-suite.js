'use strict';
// Enrollment case suite for `enroll`,
// registered from tests-integration/landing-ref-guard.test.js — one literal
// require plus one call — so the test plan sees every case as part of that file's own tier.
//
// Every case drives the REAL production modules (publication-store/admission control and hold,
// runtime-pin, eventual-state progress, the v2 hook installer, the writer lease) against a scratch
// Git world under os.tmpdir(). Only the two expensive seams a scratch world cannot honestly provide
// are injected where a case is about ORDER or FAULT: the pin/hook effects (which the fixture stubs
// instrument, never re-implement) and the progress write a "crash" case refuses.

const { describe, test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const state = require('../../lib/landing/state');
const publicationStore = require('../../lib/landing/publication-store');
const admission = require('../../lib/landing/publication-admission');
const progressStore = require('../../lib/landing/eventual-state');
const runtimePin = require('../../lib/landing/runtime-pin');
const pinGate = require('../../lib/landing/gate');
const lease = require('../../lib/landing/lease');
const gitLib = require('../../lib/landing/git');
const hooksInstall = require('../../lib/landing/eventual-hooks-install');
const { loadTargetLandingConfig, gatesHash } = require('../../lib/landing/config');
const { enroll } = require('../../lib/landing/eventual-enrollment');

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

// The pinned driver sits next to the pinned `land.js` the runtime pin names; the installer only ever
// stats it, so a committed stub is enough for an installation that never executes the pinned engine.
const DRIVER_REL = `${runtimePin.PROJECT_DIR}/bin/publication-hook.js`;
const REMOTE_URL = 'ssh://example.invalid/enroll.git';
// A pid that cannot exist on any host git runs on, so a lease record naming it is provably dead.
const DEAD_PID = 2147483646;

function registerEnrollmentSuite(fixtures) {
  const { mkTmp, runGit, runOk, writeFile, tipOf, IDENTITY } = fixtures;

  function refOrNull(repo, ref) {
    const res = runGit(repo, ['rev-parse', '--verify', '--quiet', ref]);
    return res.status === 0 ? res.stdout.trim() : null;
  }

  // A REAL descendant commit of `parent` in the scratch world (same tree), for a fixture that has to
  // advance a ref to a commit that is genuinely later than the enrolled tip.
  function descendant(world, parent, message) {
    const tree = runOk(world.repo, ['rev-parse', `${parent}^{tree}`]).trim();
    return runOk(world.repo, ['commit-tree', tree, '-p', parent, '-m', message]).trim();
  }

  // A scratch repository on `main` with a remote: commit A (`engineOid`) carries the landing library
  // tree, the CLI blob and the pinned driver the pin/installer verify, commit B (`expectedMain`) is
  // the enrolled target tip, so the two dedicated refs start at genuinely different commits.
  function mkWorld(prefix) {
    const dir = mkTmp(prefix);
    const repo = path.join(dir, 'repo');
    fs.mkdirSync(repo);
    runOk(repo, ['init', '-q', '-b', 'main', '.']);
    runOk(repo, ['config', 'user.name', IDENTITY.GIT_AUTHOR_NAME]);
    runOk(repo, ['config', 'user.email', IDENTITY.GIT_AUTHOR_EMAIL]);
    writeFile(path.join(repo, '.ctm.json'), `${JSON.stringify({
      landing: { target: 'main', mode: 'serial', guard: false, gates: [{ name: 'ok', run: 'true', timeoutSeconds: 60 }] },
    }, null, 2)}\n`);
    writeFile(path.join(repo, runtimePin.LANDING_LIB_REL, 'git.js'), '// landing lib\n');
    writeFile(path.join(repo, runtimePin.RELATIVE_CLI), '#!/usr/bin/env node\n');
    writeFile(path.join(repo, DRIVER_REL), '#!/usr/bin/env node\n');
    runOk(repo, ['add', '-A']);
    runOk(repo, ['commit', '-qm', 'engine']);
    const engineOid = tipOf(repo, 'main');
    writeFile(path.join(repo, 'later.txt'), 'later\n');
    runOk(repo, ['add', '-A']);
    runOk(repo, ['commit', '-qm', 'later']);
    runOk(repo, ['remote', 'add', 'origin', REMOTE_URL]);
    trustRepo(repo);
    return {
      dir,
      repo,
      engineOid,
      expectedMain: tipOf(repo, 'main'),
      remote: 'origin',
      remoteUrl: REMOTE_URL,
      remoteBranch: 'refs/heads/main',
    };
  }

  // The legacy-engine proof for the ENGINE commit's tree, recorded through the real gate store: the
  // pin API refuses without it, and enrollment never runs a gate of its own.
  function pinWorld(world) {
    const root = state.landingDir(world.repo);
    const config = loadTargetLandingConfig(world.repo);
    const tree = runOk(world.repo, ['rev-parse', `${world.engineOid}^{tree}`]).trim();
    const proofLogPath = path.join(world.dir, 'gate.log');
    writeFile(proofLogPath, 'gate ran\n');
    pinGate.recordVerdict(root, {
      tree,
      verdict: 'PASS',
      gatesHash: gatesHash(config.gates),
      at: new Date().toISOString(),
      seconds: 1,
      jobId: 'enroll-suite',
      logPath: proofLogPath,
      reason: null,
    });
  }

  // The caller-owned writer lease, claimed through the production lease module (one per world: a
  // second claim of a live lease yields null, so a case reuses the ctx it built).
  function ctxFor(world) {
    const root = state.landingDir(world.repo);
    const claimed = lease.claim(root, { host: 'enroll-suite' });
    assert.ok(claimed && typeof claimed.token === 'string', 'the fixture could not claim the writer lease');
    return {
      cwd: world.repo,
      root,
      common: gitLib.commonDir(world.repo),
      config: loadTargetLandingConfig(world.repo),
      token: claimed.token,
    };
  }

  function requestFor(world, overrides = {}) {
    return {
      installationId: 'inst-enroll',
      publisherId: 'inst-enroll',
      remote: world.remote,
      remoteUrl: world.remoteUrl,
      remoteBranch: world.remoteBranch,
      expectedMain: world.expectedMain,
      engineOid: world.engineOid,
      epochId: 'epoch-1',
      owner: 'enroll-suite',
      reason: 'enrollment suite',
      ...overrides,
    };
  }

  function v1Control(world, overrides = {}) {
    return {
      contract: 1,
      controlVersion: 1,
      revision: 1,
      installationId: 'inst-enroll',
      publisherId: 'inst-enroll',
      target: 'main',
      remote: world.remote,
      remoteUrl: world.remoteUrl,
      remoteBranch: world.remoteBranch,
      activeEpochId: null,
      publication: 'open',
      owner: null,
      reason: null,
      promotion: null,
      ...overrides,
    };
  }

  function controlDirOf(world) {
    return path.join(state.landingDir(world.repo), 'publication-control');
  }

  describe('enrollment controller', () => {
    test('enrolls on the default dedicated refs without moving main', async () => {
      const world = mkWorld('enroll-default-');
      pinWorld(world);
      const result = await enroll(ctxFor(world), requestFor(world));

      assert.strictEqual(result.enrolled, true);
      assert.strictEqual(result.replayed, false);
      assert.strictEqual(result.control.controlVersion, 2);
      assert.strictEqual(result.control.publication, 'held');
      assert.strictEqual(result.control.promotion, null);
      assert.strictEqual(result.control.integration.mode, 'integration-ref');
      assert.strictEqual(result.control.integration.ref, 'refs/heads/integration/main');
      assert.strictEqual(result.control.integration.validatedRef, 'refs/heads/validated/main');
      assert.strictEqual(result.control.integration.generation, 1);
      assert.strictEqual(result.control.integration.intentId, null);
      assert.strictEqual(result.pin.oid, world.engineOid);
      assert.strictEqual(result.hooks.engineRevision, result.pin.engineRevision);

      // Real Git: the dedicated refs exist at exactly the intended commits and main never moved.
      assert.strictEqual(refOrNull(world.repo, 'refs/heads/integration/main'), world.expectedMain);
      assert.strictEqual(refOrNull(world.repo, 'refs/heads/validated/main'), world.engineOid);
      assert.strictEqual(tipOf(world.repo, 'refs/heads/main'), world.expectedMain);
      assert.strictEqual(runGit(world.repo, ['status', '--porcelain']).stdout, '');

      // The durable records and both wrappers are really on disk.
      assert.strictEqual(publicationStore.readControl(state.landingDir(world.repo)).revision, 1);
      for (const name of hooksInstall.HOOK_NAMES) {
        assert.ok(fs.existsSync(path.join(world.repo, '.git', 'hooks', name)), `${name} is installed`);
      }
    });

    test('the initial progress record is held, certificate-free and names the expected baseline', async () => {
      const world = mkWorld('enroll-progress-');
      pinWorld(world);
      const result = await enroll(ctxFor(world), requestFor(world));

      assert.deepStrictEqual(result.progress, {
        contract: 2,
        revision: 1,
        generation: 1,
        installationId: 'inst-enroll',
        publisherId: 'inst-enroll',
        engineRevision: result.pin.engineRevision,
        mode: 'integration-ref',
        integrationRef: 'refs/heads/integration/main',
        validatedRef: 'refs/heads/validated/main',
        integratedOid: world.expectedMain,
        certifiedOid: null,
        publishedOid: null,
        debtBatchIds: [],
        activeCandidateId: null,
        pendingThroughOid: world.expectedMain,
        publication: 'held',
        enrollmentVersion: 2,
      });
    });

    test('a v1 open control is held under the caller identity and migrated to v2', async () => {
      const world = mkWorld('enroll-v1-open-');
      pinWorld(world);
      const root = state.landingDir(world.repo);
      publicationStore.initializeControl(root, v1Control(world));

      const result = await enroll(ctxFor(world), requestFor(world, {
        epochId: 'epoch-new', owner: 'new-owner', reason: 'new reason',
      }));

      assert.strictEqual(result.control.controlVersion, 2);
      assert.strictEqual(result.control.publication, 'held');
      assert.strictEqual(result.control.activeEpochId, 'epoch-new');
      assert.strictEqual(result.control.owner, 'new-owner');
      assert.strictEqual(result.control.reason, 'new reason');
      // open -> holding -> held is two revisions; the migration to v2 is the third on top.
      assert.strictEqual(result.control.revision, 4);
      assert.strictEqual(result.progress.publication, 'held');
      assert.strictEqual(refOrNull(world.repo, 'refs/heads/integration/main'), world.expectedMain);
    });

    test('an existing v1 hold keeps its own epoch, owner and reason', async () => {
      const world = mkWorld('enroll-v1-held-');
      pinWorld(world);
      const root = state.landingDir(world.repo);
      publicationStore.initializeControl(root, v1Control(world));
      admission.beginHold(root, { epochId: 'epoch-old', owner: 'old-owner', reason: 'old reason', expectedRevision: 1 });
      assert.strictEqual(publicationStore.readControl(root).publication, 'held');

      const result = await enroll(ctxFor(world), requestFor(world, {
        epochId: 'epoch-new', owner: 'new-owner', reason: 'new reason',
      }));

      assert.strictEqual(result.control.controlVersion, 2);
      assert.strictEqual(result.control.activeEpochId, 'epoch-old');
      assert.strictEqual(result.control.owner, 'old-owner');
      assert.strictEqual(result.control.reason, 'old reason');
      assert.strictEqual(result.control.revision, 4);
    });

    test('a live admitted push refuses enrollment and is never killed or migrated over', async () => {
      const world = mkWorld('enroll-busy-');
      pinWorld(world);
      const root = state.landingDir(world.repo);
      publicationStore.initializeControl(root, v1Control(world));
      const receipt = admission.admitPublish(root, {
        remote: world.remote,
        remoteUrl: world.remoteUrl,
        remoteBranch: world.remoteBranch,
        sha: world.expectedMain,
      });

      await assert.rejects(() => enroll(ctxFor(world), requestFor(world)), (error) => error.code === 'publication_busy');

      const after = publicationStore.readControl(root);
      assert.strictEqual(after.controlVersion, 1, 'a live push is never migrated over');
      assert.notStrictEqual(after.publication, 'open', 'publication was held before the refusal');
      assert.strictEqual(progressStore.readProgress(root), null);
      assert.ok(
        fs.existsSync(path.join(root, 'publication-admission', 'records', `${receipt.token}.json`)),
        'the live admission is untouched',
      );
    });

    test('a missing engine proof leaves publication held and writes no progress', async () => {
      const world = mkWorld('enroll-unproven-');
      const root = state.landingDir(world.repo);

      await assert.rejects(() => enroll(ctxFor(world), requestFor(world)), (error) => error.code === 'runtime_pin_unproven');

      const control = publicationStore.readControl(root);
      assert.strictEqual(control.controlVersion, 2);
      assert.strictEqual(control.publication, 'held');
      assert.strictEqual(progressStore.readProgress(root), null);
      assert.strictEqual(refOrNull(world.repo, 'refs/heads/integration/main'), null);
      assert.strictEqual(refOrNull(world.repo, 'refs/heads/validated/main'), null);
    });

    test('a hook verification mismatch aborts enrollment before the progress record', async () => {
      const world = mkWorld('enroll-hookfault-');
      pinWorld(world);
      const root = state.landingDir(world.repo);
      const hooks = {
        ...hooksInstall,
        verifyEventualHooks: () => {
          const error = new Error('the installed wrapper is not the one this pin renders');
          error.code = hooksInstall.HOOK_MODIFIED;
          throw error;
        },
      };

      await assert.rejects(
        () => enroll(ctxFor(world), requestFor(world), { hooks }),
        (error) => error.code === hooksInstall.HOOK_MODIFIED,
      );
      assert.strictEqual(progressStore.readProgress(root), null);
      assert.strictEqual(refOrNull(world.repo, 'refs/heads/integration/main'), null);
    });

    test('the dedicated refs are created before the hooks are installed and progress comes last', async () => {
      const world = mkWorld('enroll-order-');
      pinWorld(world);
      const root = state.landingDir(world.repo);
      const calls = [];
      const hooks = {
        ...hooksInstall,
        installEventualHooks: (request, deps) => {
          calls.push('install');
          assert.strictEqual(refOrNull(world.repo, 'refs/heads/integration/main'), world.expectedMain, 'created first');
          assert.strictEqual(refOrNull(world.repo, 'refs/heads/validated/main'), world.engineOid, 'created first');
          assert.strictEqual(progressStore.readProgress(root), null, 'no progress record yet');
          return hooksInstall.installEventualHooks(request, deps);
        },
        verifyEventualHooks: (request, deps) => {
          calls.push('verify');
          return hooksInstall.verifyEventualHooks(request, deps);
        },
      };
      const progress = {
        ...progressStore,
        initializeProgress: (progressRoot, value) => {
          calls.push('progress');
          return progressStore.initializeProgress(progressRoot, value);
        },
      };

      const result = await enroll(ctxFor(world), requestFor(world), { hooks, progressStore: progress });

      assert.deepStrictEqual(calls.slice(-3), ['install', 'verify', 'progress']);
      assert.strictEqual(result.progress.revision, 1);
    });

    test('a crash after ref creation reruns the exact refs and finishes the enrollment', async () => {
      const world = mkWorld('enroll-crash-');
      pinWorld(world);
      const root = state.landingDir(world.repo);
      const ctx = ctxFor(world);
      const crashing = {
        ...progressStore,
        initializeProgress: () => {
          const error = new Error('crash before the progress write');
          error.code = 'enrollment_suite_crash';
          throw error;
        },
      };

      await assert.rejects(
        () => enroll(ctx, requestFor(world), { progressStore: crashing }),
        (error) => error.code === 'enrollment_suite_crash',
      );
      assert.strictEqual(refOrNull(world.repo, 'refs/heads/integration/main'), world.expectedMain);
      assert.strictEqual(refOrNull(world.repo, 'refs/heads/validated/main'), world.engineOid);
      assert.strictEqual(progressStore.readProgress(root), null);

      const result = await enroll(ctx, requestFor(world));
      assert.strictEqual(result.enrolled, true);
      assert.strictEqual(result.replayed, false);
      assert.strictEqual(refOrNull(world.repo, 'refs/heads/integration/main'), world.expectedMain);
      assert.strictEqual(refOrNull(world.repo, 'refs/heads/validated/main'), world.engineOid);
      assert.strictEqual(progressStore.readProgress(root).revision, 1);
    });

    test('a preexisting dedicated ref at another commit refuses and stays held', async () => {
      const world = mkWorld('enroll-diverged-');
      pinWorld(world);
      runOk(world.repo, ['update-ref', 'refs/heads/integration/main', world.engineOid]);

      await assert.rejects(
        () => enroll(ctxFor(world), requestFor(world)),
        (error) => error.code === 'enrollment_ref_diverged',
      );

      assert.strictEqual(refOrNull(world.repo, 'refs/heads/integration/main'), world.engineOid, 'never rewound');
      assert.strictEqual(refOrNull(world.repo, 'refs/heads/validated/main'), null);
      assert.strictEqual(progressStore.readProgress(state.landingDir(world.repo)), null);
      assert.strictEqual(publicationStore.readControl(state.landingDir(world.repo)).publication, 'held');
    });

    test('a complete replay preserves later debt, watermarks and the progressed ref', async () => {
      const world = mkWorld('enroll-replay-');
      pinWorld(world);
      const root = state.landingDir(world.repo);
      const ctx = ctxFor(world);
      const first = await enroll(ctx, requestFor(world));
      assert.strictEqual(first.replayed, false);

      // A real descendant of the enrolled target: the integration ref is CAS-advanced to it and the
      // progress record is updated to match, so a replay has to agree with the ACTUAL ref rather than
      // read the enrolled tip back out of its own record.
      const integrated = descendant(world, world.expectedMain, 'integrated');
      runOk(world.repo, ['update-ref', 'refs/heads/integration/main', integrated, world.expectedMain]);

      const progressed = progressStore.updateProgress(root, 1, (record) => ({
        ...record,
        revision: 2,
        integratedOid: integrated,
        pendingThroughOid: integrated,
        debtBatchIds: ['debt-1'],
        activeCandidateId: 'cand-1',
      }));

      const second = await enroll(ctx, requestFor(world));
      assert.strictEqual(second.replayed, true);
      assert.deepStrictEqual(second.progress, progressed);
      assert.strictEqual(second.progress.debtBatchIds.length, 1);
      assert.strictEqual(second.progress.activeCandidateId, 'cand-1');
      assert.strictEqual(refOrNull(world.repo, 'refs/heads/integration/main'), integrated, 'nothing was rewritten');
    });

    test('a replay whose integration ref is missing or rewound refuses and rewrites nothing', async () => {
      const world = mkWorld('enroll-replay-integration-');
      pinWorld(world);
      const root = state.landingDir(world.repo);
      const ctx = ctxFor(world);
      await enroll(ctx, requestFor(world));
      const enrolled = progressStore.readProgress(root);

      // Rewound: a real commit of this world, just not the integrated one.
      runOk(world.repo, ['update-ref', 'refs/heads/integration/main', world.engineOid, world.expectedMain]);
      await assert.rejects(
        () => enroll(ctx, requestFor(world)),
        (error) => error.code === 'enrollment_ref_diverged',
      );
      assert.strictEqual(refOrNull(world.repo, 'refs/heads/integration/main'), world.engineOid, 'the ref is never rewritten');
      assert.deepStrictEqual(progressStore.readProgress(root), enrolled, 'no record was touched');

      runOk(world.repo, ['update-ref', '-d', 'refs/heads/integration/main']);
      await assert.rejects(
        () => enroll(ctx, requestFor(world)),
        (error) => error.code === 'enrollment_ref_diverged',
      );
      assert.strictEqual(refOrNull(world.repo, 'refs/heads/integration/main'), null, 'the ref is never recreated');
      assert.deepStrictEqual(progressStore.readProgress(root), enrolled, 'no record was touched');
    });

    test('a replay whose validated ref drifted refuses, and honours a certified progress OID', async () => {
      const world = mkWorld('enroll-replay-validated-');
      pinWorld(world);
      const root = state.landingDir(world.repo);
      const ctx = ctxFor(world);
      await enroll(ctx, requestFor(world));
      const enrolled = progressStore.readProgress(root);

      // The progress record is certificate-free, so the validated ref must still be the pinned engine.
      runOk(world.repo, ['update-ref', 'refs/heads/validated/main', world.expectedMain, world.engineOid]);
      await assert.rejects(
        () => enroll(ctx, requestFor(world)),
        (error) => error.code === 'enrollment_ref_diverged',
      );
      assert.strictEqual(refOrNull(world.repo, 'refs/heads/validated/main'), world.expectedMain, 'the ref is never rewritten');
      assert.deepStrictEqual(progressStore.readProgress(root), enrolled, 'no record was touched');

      // Once the record carries a certificate, THAT is the validated ref the replay expects.
      progressStore.updateProgress(root, 1, (record) => ({ ...record, revision: 2, certifiedOid: world.expectedMain }));
      const replayed = await enroll(ctx, requestFor(world));
      assert.strictEqual(replayed.replayed, true);
      assert.strictEqual(replayed.progress.certifiedOid, world.expectedMain);
      assert.strictEqual(refOrNull(world.repo, 'refs/heads/validated/main'), world.expectedMain);
    });

    test('a replay with an integration intent in flight refuses as a recovery, not a re-enrollment', async () => {
      const world = mkWorld('enroll-replay-intent-');
      pinWorld(world);
      const root = state.landingDir(world.repo);
      const ctx = ctxFor(world);
      await enroll(ctx, requestFor(world));
      const enrolled = progressStore.readProgress(root);

      // The v2 step the integration transaction itself writes: the control is bound to an intent and
      // the integration ref is deliberately mid-move, so it disagrees with the progress watermark.
      const to = descendant(world, world.expectedMain, 'intent-to');
      const control = publicationStore.readControl(root);
      publicationStore.replaceControl(root, control.revision, {
        ...control,
        revision: control.revision + 1,
        integration: { ...control.integration, intentId: 'intent-1', expectedFrom: world.expectedMain, expectedTo: to },
      });
      runOk(world.repo, ['update-ref', 'refs/heads/integration/main', to, world.expectedMain]);

      await assert.rejects(
        () => enroll(ctx, requestFor(world)),
        (error) => error.code === 'enrollment_layout_incomplete',
      );
      assert.deepStrictEqual(progressStore.readProgress(root), enrolled, 'no record was touched');
      assert.strictEqual(publicationStore.readControl(root).integration.intentId, 'intent-1', 'the intent is left for recovery');
      assert.strictEqual(refOrNull(world.repo, 'refs/heads/integration/main'), to, 'the ref is never rewritten');
    });

    test('re-enrollment on a changed identity or layout refuses and changes nothing', async () => {
      const world = mkWorld('enroll-reident-');
      pinWorld(world);
      const root = state.landingDir(world.repo);
      const ctx = ctxFor(world);
      await enroll(ctx, requestFor(world));
      const enrolled = progressStore.readProgress(root);

      await assert.rejects(
        () => enroll(ctx, requestFor(world, { publisherId: 'other-inst' })),
        (error) => error.code === 'enrollment_identity_mismatch',
      );
      await assert.rejects(
        () => enroll(ctx, requestFor(world, { integrationRef: 'refs/heads/integration/other' })),
        (error) => error.code === 'enrollment_layout_mismatch',
      );

      assert.deepStrictEqual(progressStore.readProgress(root), enrolled);
      assert.strictEqual(refOrNull(world.repo, 'refs/heads/integration/main'), world.expectedMain);
    });

    test('optimistic-main is refused because the primary runtime apply fence is not implemented', async () => {
      const world = mkWorld('enroll-optimistic-');

      await assert.rejects(
        () => enroll(ctxFor(world), requestFor(world, { mode: 'optimistic-main' })),
        (error) => error.code === 'runtime_apply_fence_missing',
      );
      assert.ok(!fs.existsSync(controlDirOf(world)), 'no control was written');
      assert.ok(!fs.existsSync(path.join(state.landingDir(world.repo), 'eventual')), 'no progress was written');
    });

    test('an injected dependency surface is validated before anything is used', async () => {
      const world = mkWorld('enroll-deps-');
      // ONE ctx: a second lease claim of a live lease yields null, and both refusals must be observed
      // through the same live writer lease.
      const ctx = ctxFor(world);

      await assert.rejects(
        () => enroll(ctx, requestFor(world), { runtimePin: { readRuntimePin: () => null } }),
        (error) => error.code === 'enrollment_dependency_invalid',
      );
      await assert.rejects(
        () => enroll(ctx, requestFor(world), { nonsense: {} }),
        (error) => error.code === 'enrollment_request_invalid',
      );
      assert.ok(!fs.existsSync(controlDirOf(world)), 'no control was written');
      assert.strictEqual(progressStore.readProgress(state.landingDir(world.repo)), null, 'no progress was written');
      assert.strictEqual(refOrNull(world.repo, 'refs/heads/integration/main'), null, 'no ref was created');
    });

    test('a dirty target worktree refuses and is never cleaned', async () => {
      const world = mkWorld('enroll-dirty-');
      pinWorld(world);
      writeFile(path.join(world.repo, 'later.txt'), 'dirty\n');

      await assert.rejects(
        () => enroll(ctxFor(world), requestFor(world)),
        (error) => error.code === 'enrollment_target_dirty',
      );

      assert.ok(!fs.existsSync(controlDirOf(world)), 'no control was written');
      assert.match(runGit(world.repo, ['status', '--porcelain']).stdout, /later\.txt/, 'the checkout is untouched');
    });

    test('a foreign, missing or dead writer lease refuses before any effect', async () => {
      const foreign = mkWorld('enroll-foreign-');
      pinWorld(foreign);
      const foreignCtx = ctxFor(foreign);
      await assert.rejects(
        () => enroll({ ...foreignCtx, token: 'f'.repeat(64) }, requestFor(foreign)),
        (error) => error.code === 'enrollment_lease_not_held',
      );
      assert.ok(!fs.existsSync(controlDirOf(foreign)), 'no control was written');

      const missing = mkWorld('enroll-nolease-');
      pinWorld(missing);
      const missingCtx = ctxFor(missing);
      fs.rmSync(lease.leasePath(missingCtx.root), { force: true });
      await assert.rejects(
        () => enroll(missingCtx, requestFor(missing)),
        (error) => error.code === 'enrollment_lease_not_held',
      );
      assert.ok(!fs.existsSync(controlDirOf(missing)), 'no control was written');

      const dead = mkWorld('enroll-deadlease-');
      pinWorld(dead);
      const deadCtx = ctxFor(dead);
      writeFile(lease.leasePath(deadCtx.root), `${JSON.stringify({
        contract: 1,
        pid: DEAD_PID,
        startedAt: new Date().toISOString(),
        heartbeatAt: new Date().toISOString(),
        token: 'dead-lease-token',
        jobId: null,
        host: 'enroll-suite',
      })}\n`);
      await assert.rejects(
        () => enroll({ ...deadCtx, token: 'dead-lease-token' }, requestFor(dead)),
        (error) => error.code === 'enrollment_lease_not_held',
      );
      assert.ok(!fs.existsSync(controlDirOf(dead)), 'no control was written');
    });
  });
}

module.exports = { registerEnrollmentSuite };
