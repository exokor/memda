'use strict';
const S = require('../state');
const pmkTmp = require('../../landing-sync.test/parts/01-mk-tmp');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

// Auto-publish / publication-fencing suites, split out of landing-sync.test (w6) into their own
// entry's section tree (one manifest per entry). Loaded only by
// packages/ctm/tests-integration/landing-sync-publish.test.js; the scratch-world helpers it calls
// are the shared ones under landing-sync.test/parts/01-mk-tmp.js.


// --- auto-publish after an ordinary landing

S.describe('land sync auto-publish', () => {
  S.test('auto: true publishes landed main to origin — the fence gates the train, not the publish', async () => {
    const mergeFirst = require('../../../lib/landing/merge-first');
    const { loadTargetLandingConfig } = require('../../../lib/landing/config');
    const world = pmkTmp.mkWorld({ landing: { batch: { max: 1, waitSeconds: 0 } } });

    // The fence is ON, and its validated ref is pinned at the seed commit — the fence never advances here.
    // Publishing must not wait on it (the fence gates the train, not the publish).
    const base = pmkTmp.runOk(world.b, ['rev-parse', 'main']).trim();
    pmkTmp.runOk(world.b, ['update-ref', 'refs/landing/validated/main', base]);
    const config = loadTargetLandingConfig(world.b);
    assert.strictEqual(mergeFirst.fenceEnabled(config), true, 'precondition: the validated fence is ENABLED');

    // B's own branch: an ordinary job that lands as a fast-forward of origin's own tip.
    pmkTmp.runOk(world.b, ['checkout', '-q', '-b', 'feat']);
    pmkTmp.commitFile(world.b, 'feat.txt', 'feature\n', 'feat: one');
    pmkTmp.runOk(world.b, ['checkout', '-q', 'main']);
    const originBefore = pmkTmp.originTip(world);

    const submitted = pmkTmp.startLand(world.b, ['submit', '--branch', 'feat', '--wait', '--json']);
    const result = await submitted.done;
    assert.strictEqual(result.code, 0, `${result.out}${result.err}`);
    await pmkTmp.waitUntil(() => pmkTmp.runnerIdle(world.b), 60000, 'the landing runner to finish');

    const landedMain = pmkTmp.runOk(world.b, ['rev-parse', 'main']).trim();
    assert.strictEqual(pmkTmp.originTip(world), landedMain, 'the landing published origin/main to the landed tip');
    assert.strictEqual(
      pmkTmp.git(world.origin, ['merge-base', '--is-ancestor', originBefore, landedMain]).status, 0,
      'origin/main only ever moved FORWARD — the publish is a fast-forward',
    );
    assert.strictEqual(pmkTmp.syncState(world.b).lastSync.verdict, 'pushed', 'and the box records the real publish verdict');
    const landed = pmkTmp.jobs(world.b).find((job) => job.state === 'landed' && job.kind !== 'sync');
    assert.ok(landed, `the ordinary job landed; got ${JSON.stringify(pmkTmp.jobs(world.b).map((job) => [job.id, job.kind, job.state]))}`);
    // The intent record keeps its keys — but it now names the LANDING as the writer, and it rides next to a
    // real publish instead of replacing one.
    assert.strictEqual(landed.publishIntent.publisher, 'landing', 'the intent names the landing as the one writer');
    assert.strictEqual(landed.publishIntent.reason, 'landing_publishes_origin');
    assert.strictEqual(landed.publishIntent.tip, landedMain, 'and the tip the landing actually published');
  });

  S.test('an ordinary landing schedules the idle restart for the new main tip (auto on or off)', async () => {
    for (const auto of [true, false]) {
      const world = pmkTmp.mkWorld({ publish: { auto }, landing: { batch: { max: 1, waitSeconds: 0 } } });
      // A managed-looking env on a dead port: the safety guard refuses a scratch repo (foreign_repo)
      // before any probe, so nothing dials a live CTM — the refusal proves the schedule was attempted.
      const managed = { CTM_DATA_DIR: path.join(world.dir, 'data'), CTM_PORT: '39999', CTM_INSTANCE_TAG: 'box-test' };
      pmkTmp.runOk(world.b, ['checkout', '-q', '-b', 'feat']);
      pmkTmp.commitFile(world.b, 'feat.txt', 'feature\n', 'feat: one');
      pmkTmp.runOk(world.b, ['checkout', '-q', 'main']);
      const submitted = pmkTmp.startLand(world.b, ['submit', '--branch', 'feat', '--wait', '--json'], managed);
      const result = await submitted.done;
      assert.strictEqual(result.code, 0, `${result.out}${result.err}`);
      await pmkTmp.waitUntil(() => pmkTmp.runnerIdle(world.b), 60000, 'the landing runner to finish');
      const job = pmkTmp.jobs(world.b).find((j) => j.state === 'landed' && j.kind !== 'sync');
      assert.ok(job, 'the ordinary job landed');
      assert.deepStrictEqual(job.restart, {
        tip: pmkTmp.runOk(world.b, ['rev-parse', 'main']).trim(), spawned: false, reason: 'foreign_repo',
      }, `auto:${auto}`);
      assert.strictEqual(fs.existsSync(path.join(world.dir, 'data', 'fleet')), false, 'no helper was ever launched');
    }
  });

  S.test('auto: false enqueues no publish job', async () => {
    const world = pmkTmp.mkWorld({ publish: { auto: false }, landing: { batch: { max: 1, waitSeconds: 0 } } });
    pmkTmp.commitFile(world.a, 'a.txt', 'from a\n', 'a: one');
    pmkTmp.runOk(world.a, ['push', '-q', 'origin', 'main']);
    pmkTmp.runOk(world.b, ['checkout', '-q', '-b', 'feat']);
    pmkTmp.commitFile(world.b, 'feat.txt', 'feature\n', 'feat: one');
    pmkTmp.runOk(world.b, ['checkout', '-q', 'main']);

    const submitted = pmkTmp.startLand(world.b, ['submit', '--branch', 'feat', '--wait', '--json']);
    const result = await submitted.done;
    assert.strictEqual(result.code, 0, `${result.out}${result.err}`);
    await pmkTmp.waitUntil(() => pmkTmp.runnerIdle(world.b), 60000, 'the landing runner to finish');
    assert.deepStrictEqual(pmkTmp.syncJobs(world.b), [], 'no publish job with auto: false');
    assert.strictEqual(pmkTmp.syncState(world.b), null, 'no sync state is written either');
  });

  // A runner spawned by a `land submit` from a LINKED worktree outlives that worktree. The
  // runner is anchored to the repository's MAIN worktree — `ctx.cwd` is what every policy read goes
  // through (`loadTargetLandingConfig` for the auto-publish, `batchConfigOf` for batching,
  // `targetTipOf` for holds) — so a start cwd that disappears under a still-draining runner silently
  // turns off auto-publish and the idle-restart schedule (in production, main can diverge from
  // origin after every landing, with no `sync:` line in the runner log).
  S.test('a runner whose start worktree was deleted still publishes the landed main and schedules the restart', async () => {
    const dir = pmkTmp.mkTmp('landing-sync-');
    const gateStarted = path.join(dir, 'gate-started');
    const releaseGate = path.join(dir, 'gate-release');
    const world = pmkTmp.mkWorld({
      dir,
      landing: {
        batch: { max: 1, waitSeconds: 0 },
        gates: [{
          name: 'hold',
          run: `sh -c 'touch ${gateStarted}; while [ ! -f ${releaseGate} ]; do sleep 0.2; done'`,
          timeoutSeconds: 120,
        }],
      },
    });

    // Both jobs are submitted from this one linked worktree, which is therefore the runner's start cwd.
    const wt = path.join(dir, 'wt');
    pmkTmp.runOk(world.b, ['worktree', 'add', '-q', '-b', 'hold', wt]);
    pmkTmp.commitFile(wt, 'hold.txt', 'hold\n', 'hold: one');
    // A second branch at the same commit: the hold job and the job under test are two jobs (one per
    // branch), and only the second one has to land.
    pmkTmp.runOk(wt, ['branch', 'feat']);

    // The hold job blocks inside its gate, which keeps the runner alive (and busy) while this test
    // removes the worktree both jobs were submitted from.
    const hold = pmkTmp.startLand(wt, ['submit', '--branch', 'hold', '--wait', '--json']);
    await pmkTmp.waitUntil(() => fs.existsSync(gateStarted), 60000, 'the hold job to reach the gate');
    assert.strictEqual(pmkTmp.runnerIdle(world.b), false, 'the runner is alive while its start worktree vanishes');

    // The job under test queues right behind it, from the same worktree, and is taken only after that
    // directory is gone — so both its submitter record and the runner's start cwd point at a path that
    // no longer exists by the time it is gated and landed.
    const submitted = pmkTmp.startLand(wt, ['submit', '--branch', 'feat', '--wait', '--json']);
    await pmkTmp.waitUntil(() => pmkTmp.jobs(world.b).some((job) => job.branch === 'feat'), 30000, 'the feature job to be queued');
    fs.rmSync(wt, { recursive: true, force: true });
    fs.writeFileSync(releaseGate, '');

    const result = await submitted.done;
    assert.strictEqual(result.code, 0, `${result.out}${result.err}`);
    await hold.done; // the hold job settles (it cannot land from its deleted workdir) and the runner moves on
    await pmkTmp.waitUntil(() => pmkTmp.runnerIdle(world.b), 60000, 'the landing runner to finish');

    const landed = pmkTmp.jobs(world.b).find((job) => job.state === 'landed' && job.kind !== 'sync');
    assert.ok(landed, `the ordinary job landed; got ${JSON.stringify(pmkTmp.jobs(world.b).map((job) => [job.id, job.kind, job.state, job.reason]))}`);
    assert.ok(landed.restart, `the landed job carries the idle-restart schedule; got ${JSON.stringify(landed.restart)}`);
    // The start-cwd anchor is what keeps BOTH the restart schedule above AND the publish
    // below alive on a landing whose start worktree is gone — the runner's `ctx.cwd` is the MAIN worktree,
    // so `loadTargetLandingConfig` still resolves and the landing still publishes. A missing cwd silently
    // turns both off, which is exactly the regression this case exists for.
    const landedMain = pmkTmp.runOk(world.b, ['rev-parse', 'main']).trim();
    assert.strictEqual(pmkTmp.originTip(world), landedMain, 'the landing published origin/main to the landed tip');
    assert.strictEqual(landed.publishIntent.publisher, 'landing', 'and the intent names the landing as the one writer');
    assert.strictEqual(landed.publishIntent.tip, landedMain, 'the intent names the tip it published');
  });
});
// --- the landing publish is FAST-FORWARD ONLY
//
// Publishing is independent of the validated fence, so the landing
// path pushes landed `main` itself. The one property that keeps that safe is that the publish is a
// FAST-FORWARD: `origin/main` may only ever move forward, and a publish that cannot fast-forward must
// REFUSE and record why — never `--force`, never a ref rewind. These two cases state and prove it.

S.describe('landing auto-publish is fast-forward only', () => {
  S.test('pushMain refuses a non-fast-forward and moves no ref — git is never handed --force', () => {
    const syncLib = require('../../../lib/landing/sync');
    const world = pmkTmp.mkWorld();
    // origin advances on 'a' to a commit B's main does not contain, so pushing B's main would be a REWIND.
    const aOnly = pmkTmp.commitFile(world.a, 'a.txt', 'from a\n', 'a: one');
    pmkTmp.runOk(world.a, ['push', '-q', 'origin', 'main']);
    const bTip = pmkTmp.commitFile(world.b, 'b.txt', 'from b\n', 'b: one');
    const originBefore = pmkTmp.originTip(world);
    assert.strictEqual(originBefore, aOnly, 'precondition: origin holds only a\'s commit');
    assert.notStrictEqual(
      pmkTmp.git(world.b, ['merge-base', '--is-ancestor', originBefore, bTip]).status, 0,
      'precondition: B\'s tip is NOT a fast-forward of origin',
    );

    const push = syncLib.pushMain(syncLib.gitRunner(world.b), {
      root: pmkTmp.landingRoot(world.b), remote: 'origin', branch: 'main', sha: bTip,
    });

    assert.strictEqual(push.outcome, 'rejected', `a non-fast-forward is REFUSED, not forced: ${JSON.stringify(push)}`);
    assert.strictEqual(pmkTmp.originTip(world), originBefore, 'origin/main is untouched — no ref rewind');
    assert.notStrictEqual(
      pmkTmp.git(world.origin, ['rev-parse', '--verify', '--quiet', `${bTip}^{commit}`]).status, 0,
      'and B\'s un-published commit never reached origin at all',
    );
  });

  S.test('a diverged landing enqueues a TRAIN (which the fence gates) and records the reason — origin keeps its tip', async (st) => {
    const cli = require('../../../lib/landing/sync-cli');
    const queue = require('../../../lib/landing/queue');
    const syncLib = require('../../../lib/landing/sync');
    // bin/land.js hands the module its process-level helpers once, at load; an in-process driver hands it
    // the same shape (mirrors `init/02.js`'s own `configureCli`).
    cli.configure({
      progress: () => {}, emitLine: () => {}, emitJson: () => {}, emitJsonOrLine: () => {},
      delay: () => Promise.resolve(),
      context: (cwd) => ({ cwd, common: path.join(cwd, '.git'), root: pmkTmp.landingRoot(cwd) }),
      branchRef: (name) => `refs/heads/${name}`,
      spawnRunner: () => null, readGuardState: () => null, CONTRACT: 1, WAIT_TIMEOUT_MS: 60000, POLL_MS: 5,
    });
    // Nothing in a scratch world may spawn a real restart helper: the restart schedule is a DIFFERENT
    // record and this case is about the publish.
    st.mock.method(syncLib, 'scheduleRestartForTip', async () => ({ spawned: false, reason: 'fixture' }));
    const world = pmkTmp.mkWorld({ clones: ['a'], publish: { maxRetrains: 0 } });

    // Divergence, not a fast-forward: 'a' commits on a side branch and pushes it as origin/main, so B's
    // main and origin share only the seed. A landing edit then has no fast-forward publish available.
    pmkTmp.runOk(world.a, ['checkout', '-q', '-b', 'other']);
    const otherTip = pmkTmp.commitFile(world.a, 'other.txt', 'from other\n', 'other: one');
    pmkTmp.runOk(world.a, ['push', '-q', 'origin', 'other:main']);
    pmkTmp.runOk(world.a, ['checkout', '-q', 'main']);
    const localMain = pmkTmp.commitFile(world.a, 'local.txt', 'local\n', 'local: one');
    pmkTmp.runOk(world.a, ['update-ref', 'refs/landing/validated/main', localMain]);
    assert.strictEqual(pmkTmp.originTip(world), otherTip, 'precondition: origin holds the diverged tip');
    assert.notStrictEqual(
      pmkTmp.git(world.a, ['merge-base', '--is-ancestor', otherTip, localMain]).status, 0,
      'precondition: local main and origin have diverged',
    );

    const ctx = { cwd: world.a, common: fs.realpathSync(path.join(world.a, '.git')), root: pmkTmp.landingRoot(world.a) };
    const id = queue.newJobId(Date.now());
    queue.writeJob(ctx.root, { id, state: 'landed', tip: localMain });
    const payload = await cli.afterTrainLanded(ctx, [queue.readJob(ctx.root, id)]);

    // No fast-forward was available, so nothing was pushed and origin is exactly where it was: the publish
    // refuses rather than forcing. What it DOES record is that a train is queued — and the train is the
    // thing the fence still gates, so this is the "the fence gates the train, not the publish" boundary.
    assert.strictEqual(pmkTmp.originTip(world), otherTip, 'a non-fast-forward landing never forces origin');
    assert.ok(payload, 'the landing path answers with a payload, never silence');
    assert.strictEqual(payload.verdict, 'publishing', `the refusal records its reason: ${JSON.stringify(payload)}`);
    assert.ok(payload.jobId, 'and names the train it enqueued');
    assert.strictEqual(
      pmkTmp.jobs(world.a).some((job) => job.kind === 'sync' && job.tip === otherTip), true,
      'the queued train is built on ORIGIN\'s tip, not on the un-pushable local main',
    );
  });
});
S.describe('pushMain publication fencing', () => {
  S.test('admits an open publication, pushes once, and releases the admission', () => {
    const sync = require('../../../lib/landing/sync');
    const store = require('../../../lib/landing/publication-store');
    const state = require('../../../lib/landing/state');

    const w = pmkTmp.mkWorld();
    const root = pmkTmp.landingRoot(w.a);
    state.ensureDirs(root);
    store.initializeControl(root, pmkTmp.fencedControl(w.origin));

    const first = pmkTmp.commitFile(w.a, 'admitted.txt', 'one\n', 'admitted one');
    const probe = pmkTmp.fencedProbe(w);
    const result = sync.pushMain(probe.runGit, { root, remote: 'origin', branch: 'main', sha: first });

    assert.strictEqual(result.outcome, 'ok');
    assert.strictEqual(String(pmkTmp.originTip(w)).trim(), first);
    assert.strictEqual(probe.pushes, 1);
    assert.match(probe.env.LAND_PUBLICATION_TOKEN, /^[0-9a-f]{64}$/);
    assert.deepStrictEqual(JSON.parse(probe.env.LAND_PUBLICATION_AUTH),
      { epochId: null, generation: null, certificateDigest: null, promotionToken: null });
    assert.deepStrictEqual(fs.readdirSync(path.join(root, 'publication-admission', 'records')), []);

    store.replaceControl(root, store.readControl(root).revision, pmkTmp.fencedControl(w.origin,
      { revision: 2, publication: 'held', activeEpochId: 'e1', owner: 'owner', reason: 'repair' }));
    const held = pmkTmp.commitFile(w.a, 'held.txt', 'two\n', 'held two');

    assert.throws(
      () => sync.pushMain(probe.runGit, { root, remote: 'origin', branch: 'main', sha: held }),
      (error) => error && error.code === 'publication_held');
    assert.strictEqual(probe.pushes, 1);
    assert.strictEqual(String(pmkTmp.originTip(w)).trim(), first);
  });

  S.test('refuses a non-publisher installation and an unreadable control', () => {
    const sync = require('../../../lib/landing/sync');
    const store = require('../../../lib/landing/publication-store');
    const state = require('../../../lib/landing/state');

    const w = pmkTmp.mkWorld();
    const root = pmkTmp.landingRoot(w.a);
    state.ensureDirs(root);
    store.initializeControl(root, pmkTmp.fencedControl(w.origin, { installationId: 'mbp' }));

    const sha = pmkTmp.commitFile(w.a, 'publisher.txt', 'one\n', 'publisher one');
    const originBefore = String(pmkTmp.originTip(w)).trim();
    const probe = pmkTmp.fencedProbe(w);

    assert.throws(
      () => sync.pushMain(probe.runGit, { root, remote: 'origin', branch: 'main', sha }),
      (error) => error && error.code === 'publisher_required');

    fs.writeFileSync(path.join(root, 'publication-control', 'control.json'), 'bad');

    assert.throws(
      () => sync.pushMain(probe.runGit, { root, remote: 'origin', branch: 'main', sha }),
      (error) => error && error.code === 'control_unreadable');

    assert.strictEqual(probe.pushes, 0);
    assert.strictEqual(String(pmkTmp.originTip(w)).trim(), originBefore);
  });
});
// ================================================================================================
// The refusal is BOUNDED, and the record names the fence
// ================================================================================================
//
// Two facts drive these cases. (1) The publish hop had a permanent park: a fence refusal whose
// substituted validated tip origin had diverged from (`rejected` + `refused`) recorded `publish_failed`
// and never reached the retrain budget, so `publish.maxRetrains` could not be spent on the only failure
// that was actually happening. A bounded retrain replaces the park with
// the SAME bounded retrain the CAS miss has always used, and exhaustion records a TERMINAL verdict.
// (2) Neither the state object nor the metrics row carried the fence oid beside the verdict, so publish
// latency (fence -> origin) was not formable at all. The verdict record carries `{fenceOid, attemptedAt}` on both.
S.describe('land sync publish hop (bounded refusal / verdict fields)', () => {
  const queue = require('../../../lib/landing/queue');
  const syncCli = require('../../../lib/landing/sync-cli');
  const syncLib = require('../../../lib/landing/sync');
  const mergeFirst = require('../../../lib/landing/merge-first');
  const trainLib = require('../../../lib/landing/train');
  const { loadTargetLandingConfig } = require('../../../lib/landing/config');

  // bin/land.js hands the module its process-level helpers once, at load; a case that drives the runner
  // half in-process hands it the same shape (see the describe above).
  function configureCli() {
    syncCli.configure({
      progress: () => {},
      emitLine: () => {},
      emitJson: () => {},
      emitJsonOrLine: () => {},
      delay: () => Promise.resolve(),
      context: (cwd) => ({ cwd, common: path.join(cwd, '.git'), root: pmkTmp.landingRoot(cwd) }),
      branchRef: (name) => `refs/heads/${name}`,
      spawnRunner: () => null,
      readGuardState: () => null,
      CONTRACT: 1,
      WAIT_TIMEOUT_MS: 60000,
      POLL_MS: 5,
    });
  }

  function ctxOf(repo) {
    return { cwd: repo, common: fs.realpathSync(path.join(repo, '.git')), root: pmkTmp.landingRoot(repo) };
  }

  // A landed `kind:'sync'` job on `tip`, exactly as the runner leaves it — with the queue file emptied,
  // so the retry this path enqueues is the only job that can appear in it afterwards.
  function landedSync(ctx, config, { tip = 'a'.repeat(40), attempt = 1 } = {}) {
    const claim = syncCli.claimSyncTrain(ctx, config, { tip, attempt });
    queue.updateJob(ctx.root, claim.jobId, { state: 'landed' });
    queue.writeQueue(ctx.root, []);
    return queue.readJob(ctx.root, claim.jobId);
  }

  // Every `git push` this clone runs appends git's own ref lines (`<local ref> <local sha> <remote ref>
  // <remote sha>`) to `marker`. "The push was never even attempted for that sha" cannot be read off
  // origin — a refused push moves no ref — so this process-level witness is the fact itself, and it is
  // the only witness that also covers the entry point that runs in a CHILD process (`land sync`).
  function pushWitness(repo) {
    const marker = path.join(path.dirname(repo), `pushes-${path.basename(repo)}.log`);
    pmkTmp.write(repo, '.git/hooks/pre-push', ['#!/bin/sh', `cat >> ${JSON.stringify(marker)}`, 'exit 0', ''].join('\n'));
    fs.chmodSync(path.join(repo, '.git/hooks/pre-push'), 0o755);
    return marker;
  }

  function witnessLines(marker) {
    return fs.existsSync(marker) ? fs.readFileSync(marker, 'utf8').split('\n').filter(Boolean) : [];
  }

  // Every `<root>/metrics/<UTC day>.jsonl` row, in file order — the stream `land stats` reads. Rotation
  // is by day, so the reader takes every file rather than guessing the one the run wrote.
  function metricRows(root) {
    const dir = path.join(root, 'metrics');
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir).sort()
      .flatMap((name) => fs.readFileSync(path.join(dir, name), 'utf8').split('\n'))
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  }

  // Every push this path can make is mocked (`init/02.js`'s own style): the fence decision itself is
  // REAL, read from the world's own refs, so the case is about which refusal takes which branch — not
  // about a mocked fence. `pushMain` answers each call from `outcomes`, in order, and the last answer
  // repeats. `revParseVia` is the re-read origin tip the bounded retrain claims its next train on.
  function mockPush(st, outcomes) {
    const seen = [];
    st.mock.method(syncLib, 'pushMain', () => {
      const outcome = outcomes[Math.min(seen.length, outcomes.length - 1)];
      seen.push(outcome);
      // A real `git push` only ever answers ok/up_to_date/rejected/failed; the stub also speaks the
      // fence's own refusal word so the refusal branches are reachable without a live fence race, and it
      // mirrors the documented refusal object (`code`, `ok`, `retryable`) rather than a bare word.
      return {
        outcome,
        code: outcome === 'unvalidated_tip' ? 'unvalidated_tip' : null,
        stderr: `controlled ${outcome}`,
        status: outcome === 'ok' ? 0 : 1,
        ok: outcome === 'ok',
        retryable: outcome === 'unvalidated_tip',
      };
    });
    st.mock.method(syncLib, 'scheduleRestartForTip', async () => ({ spawned: false, reason: 'fixture' }));
    st.mock.method(syncLib, 'fetchOrigin', () => ({ ok: true }));
    st.mock.method(syncLib, 'revParseVia', () => 'd'.repeat(40));
    st.mock.method(syncLib, 'materializeOrigin', () => {});
    st.mock.method(syncLib, 'syncOnce', () => { assert.fail('a sync batch must not recursively auto-publish'); });
    return seen;
  }

  // The terminal verdict's contract: the refusal's OWN word (`publish_failed`),
  // never the CAS-miss word `publish_contended`, carrying the refusal, and never a hold. A null
  // verdict is silence — the shape that left publishes invisible.
  function assertTerminal(record, code) {
    assert.strictEqual(record.verdict, 'publish_failed');
    // The guarantee this must preserve: a held tip never reads as a CAS miss. The two
    // classes are distinct verdict words, and this is the assertion that keeps them apart.
    assert.notStrictEqual(record.verdict, 'publish_contended', 'a fence refusal is never the CAS miss');
    assert.strictEqual(record.error.code, code, 'the terminal verdict carries the refusal code');
    assert.strictEqual(record.retryable, false, 'the budget is spent: this one is not retryable');
    assert.strictEqual(record.attempts, record.attempt, 'the record states the attempt it exhausted');
    assert.strictEqual(record.refused.code, code, 'and the refusal itself');
    assert.ok(typeof record.attemptedAt === 'string' && record.attemptedAt.length > 0, 'a real attemptedAt');
    assert.ok(!Object.prototype.hasOwnProperty.call(record, 'hold'), 'never a hold');
    assert.notStrictEqual(record.verdict, 'hold');
    assert.notStrictEqual(record.verdict, null);
    assert.notStrictEqual(record.verdict, undefined);
  }

  S.test('a fence refusal retries within the budget, and exhaustion is terminal', async (t) => {
    // The literal `{outcome:'unvalidated_tip'}` a refusal returns: the fence ACCEPTS this tip (the
    // validated ref is the tip itself — the shape a verifier's PASS leaves), and the push reports the
    // typed refusal. `fencedPublish` then has no validated half worth substituting, so the refusal is
    // what comes back and the bounded branch is what answers it.
    await t.test('attempt 1 retrains on the re-read origin tip', async (st) => {
      configureCli();
      const world = pmkTmp.mkWorld({ clones: ['a'] });
      const local = pmkTmp.commitFile(world.a, 'local.txt', 'local\n', 'local: one');
      pmkTmp.runOk(world.a, ['update-ref', 'refs/landing/validated/main', local]);
      const ctx = ctxOf(world.a);
      const config = loadTargetLandingConfig(world.a);
      const job = landedSync(ctx, config, { tip: local });
      const seen = mockPush(st, ['unvalidated_tip']);

      assert.strictEqual(await syncCli.finishSyncJob(ctx, job), 'retraining');

      const record = queue.readJob(ctx.root, job.id).sync;
      assert.strictEqual(record.verdict, 'retraining');
      assert.strictEqual(record.attempt, 1);
      assert.ok(record.retryJobId, 'the retry names the job it claimed');
      assert.ok(seen.length >= 1, 'the publish really was attempted — a refusal with no attempt is not this case');
      const pending = queue.readQueue(ctx.root).order;
      assert.deepStrictEqual(pending, [record.retryJobId], 'the queue holds exactly the attempt-2 job');
      const retry = queue.readJob(ctx.root, record.retryJobId);
      assert.strictEqual(retry.syncAttempt, 2, 'the bound advances one attempt at a time');
      assert.strictEqual(retry.tip, 'd'.repeat(40), 'the retry train is claimed on the RE-READ ORIGIN tip');
      assert.ok(config.publish.maxRetrains >= 1, 'precondition: the budget this case spends is real');
    });

    // The other plain refusal: a fence that exists and names no ancestor, on a box whose fence ref has
    // never been written (`bootstrap`). Nothing is pushed at all — `fencedPublish` answers `refused` —
    // and that shape is retryable too, so it can never fall through to the terminal `publish_failed`.
    await t.test('a refusal with nothing pushed (`refused`) retries the same way', async (st) => {
      configureCli();
      const world = pmkTmp.mkWorld({ clones: ['a'] });
      const ctx = ctxOf(world.a);
      const config = loadTargetLandingConfig(world.a);
      const job = landedSync(ctx, config);
      mockPush(st, ['unvalidated_tip']);

      assert.strictEqual(mergeFirst.validatedTip(world.a, 'main'), null, 'precondition: no fence ref on this box');
      assert.strictEqual(await syncCli.finishSyncJob(ctx, job), 'retraining');

      const record = queue.readJob(ctx.root, job.id).sync;
      assert.strictEqual(record.verdict, 'retraining');
      assert.deepStrictEqual(queue.readQueue(ctx.root).order, [record.retryJobId]);
    });

    // The refused substitution — `{outcome:'rejected', refused:{code:'unvalidated_tip'}}` — is the shape
    // that used to be PARKED here forever (`sync-cli.js:626-639` before the fix), which put the retrain
    // budget out of reach on every `refs/landing/validated/<target>`-behind-main landing. It must take
    // the SAME bounded path, so this case fails if the park is still there: a park terminates at
    // attempt 1 with `publish_failed`.
    await t.test('the refused substituted rejection takes the same bounded path, never the park', async (st) => {
      configureCli();
      const world = pmkTmp.mkWorld({ clones: ['a'] });
      const base = pmkTmp.runOk(world.a, ['rev-parse', 'main']).trim();
      const local = pmkTmp.commitFile(world.a, 'local.txt', 'local\n', 'local: one');
      pmkTmp.runOk(world.a, ['update-ref', 'refs/landing/validated/main', base]);
      const ctx = ctxOf(world.a);
      const config = loadTargetLandingConfig(world.a);
      const job = landedSync(ctx, config, { tip: local });
      // Origin diverged from the validated half: `fencedPush(local)` refuses, the substitution pushes
      // `base`, and THAT push loses the race (`rejected`) — with `refused` still set.
      const seen = mockPush(st, ['rejected']);

      assert.strictEqual(await syncCli.finishSyncJob(ctx, job), 'retraining');

      const record = queue.readJob(ctx.root, job.id).sync;
      assert.strictEqual(record.verdict, 'retraining', 'the refusal is retried, not parked');
      assert.notStrictEqual(record.retryable, false, 'attempt 1 is below the cap: this is not the terminal verdict');
      assert.ok(record.retryJobId);
      assert.ok(seen.length >= 1);
      assert.deepStrictEqual(queue.readQueue(ctx.root).order, [record.retryJobId]);
      assert.strictEqual(record.refused.code, 'unvalidated_tip', 'the refusal rides on the retry record');
    });

    // Exhaustion, both refusal shapes: one record, terminal, carrying the refusal.
    for (const shape of ['unvalidated_tip', 'refused-substituted']) {
      await t.test(`attempt maxRetrains + 1 is terminal (${shape})`, async (st) => {
        configureCli();
        const world = pmkTmp.mkWorld({ clones: ['a'] });
        const base = pmkTmp.runOk(world.a, ['rev-parse', 'main']).trim();
        const tip = pmkTmp.commitFile(world.a, 'local.txt', 'local\n', 'local: one');
        // `unvalidated_tip`: the fence ACCEPTS the tip (the validated ref IS the tip) and the push
        // reports the refusal. `refused-substituted`: the fence sits at `base`, so the push that loses
        // the race is the substituted validated one — the shape that used to be parked forever.
        pmkTmp.runOk(world.a, ['update-ref', 'refs/landing/validated/main', shape === 'unvalidated_tip' ? tip : base]);
        const ctx = ctxOf(world.a);
        const config = loadTargetLandingConfig(world.a);
        const attempt = config.publish.maxRetrains + 1;
        const job = landedSync(ctx, config, { tip, attempt });
        mockPush(st, [shape === 'unvalidated_tip' ? 'unvalidated_tip' : 'rejected']);

        assert.strictEqual(await syncCli.finishSyncJob(ctx, job), 'publish_failed');

        const record = queue.readJob(ctx.root, job.id).sync;
        assertTerminal(record, 'unvalidated_tip');
        assert.deepStrictEqual(queue.readQueue(ctx.root).order, [], 'a terminal verdict enqueues nothing');
        const syncState = JSON.parse(fs.readFileSync(path.join(ctx.root, 'sync-state.json'), 'utf8'));
        assert.strictEqual(syncState.lastSync.verdict, 'publish_failed', 'and the box says so too');
        assert.strictEqual(syncState.lastSync.fenceOid, mergeFirst.validatedTip(world.a, 'main'),
          'the record names the fence it was refused by');
      });
    }
  });

  S.test('the verdict record names the fence and when the attempt began', async (t) => {
    // The record is `{fenceOid, attemptedAt, outcome}`, where `outcome` IS the existing
    // `verdict` field (never a second, redundant key). Both stores carry the two new keys — the
    // `sync-state.json` object a Machines card reads, and the `event:'sync'` metrics row `land stats`
    // counts — and both are ALWAYS present: `null` and `at` are values, `undefined` is a bug.
    const lastSync = (root) => JSON.parse(fs.readFileSync(path.join(root, 'sync-state.json'), 'utf8')).lastSync;

    await t.test('a caller who names no fence gets null, and attemptedAt defaults to at', async () => {
      const world = pmkTmp.mkWorld({ clones: ['a'] });
      const ctx = ctxOf(world.a);
      const rowsBefore = metricRows(ctx.root).length;

      syncLib.recordSyncVerdict(ctx.common, 'in_sync', { attempts: 1 });

      const record = lastSync(ctx.root);
      assert.strictEqual(record.verdict, 'in_sync');
      assert.ok(Object.prototype.hasOwnProperty.call(record, 'fenceOid'), 'the key is present, not absent');
      assert.strictEqual(record.fenceOid, null, 'no fence is null — never undefined, never missing');
      assert.strictEqual(record.attemptedAt, record.at, 'with no earlier instant named, the verdict IS the attempt');
      assert.ok(!Object.prototype.hasOwnProperty.call(record, 'outcome'), '`outcome` is `verdict`, never a second key');

      const row = metricRows(ctx.root)[rowsBefore];
      assert.ok(row, 'the verdict appended one metrics row');
      assert.strictEqual(row.event, 'sync');
      assert.strictEqual(row.verdict, 'in_sync');
      assert.strictEqual(row.attemptedAt, row.at, 'the state object and the row agree');
      assert.strictEqual(row.at, record.at, 'the state object and the row agree');
    });

    await t.test('a caller who names a fence and an instant has both carried', async () => {
      const world = pmkTmp.mkWorld({ clones: ['a'] });
      const ctx = ctxOf(world.a);
      const fence = pmkTmp.runOk(world.a, ['rev-parse', 'main']).trim();
      pmkTmp.runOk(world.a, ['update-ref', 'refs/landing/validated/main', fence]);
      const attemptedAt = '2026-11-01T00:00:00.000Z';
      const rowsBefore = metricRows(ctx.root).length;

      syncLib.recordSyncVerdict(ctx.common, 'pushed', { attempts: 2, fenceOid: fence, attemptedAt });

      const record = lastSync(ctx.root);
      assert.strictEqual(record.verdict, 'pushed');
      assert.strictEqual(record.fenceOid, fence);
      assert.strictEqual(record.attemptedAt, attemptedAt, 'the caller-supplied instant is the attempt clock');
      assert.notStrictEqual(record.at, attemptedAt, 'and `at` is still when the verdict was reached');
      assert.strictEqual(record.attempts, 2);
      const row = metricRows(ctx.root)[rowsBefore];
      assert.strictEqual(row.fenceOid, fence, 'the metrics row names the fence too');
      assert.strictEqual(row.attemptedAt, attemptedAt, 'and carries the same attempt clock');
      assert.strictEqual(row.attempts, 2);
    });

    await t.test('a finishSyncJob verdict takes attemptedAt at the START of the attempt', async (st) => {
      configureCli();
      const world = pmkTmp.mkWorld({ clones: ['a'] });
      const local = pmkTmp.commitFile(world.a, 'local.txt', 'local\n', 'local: one');
      pmkTmp.runOk(world.a, ['update-ref', 'refs/landing/validated/main', local]);
      const ctx = ctxOf(world.a);
      const config = loadTargetLandingConfig(world.a);
      const job = landedSync(ctx, config, { tip: local });
      // A monotonically increasing clock, so "taken at the start of the attempt" is an inequality and
      // not a race with the verdict write. `queue.nowIso` is the binding the runner half reads; the
      // verdict stores are written by the queue's own atomic writer, which this does not touch.
      let ticks = 0;
      st.mock.method(queue, 'nowIso', () => new Date(Date.UTC(2026, 10, 17, 12, 0, 0) + (ticks++) * 1000).toISOString());
      st.mock.method(syncLib, 'pushMain', () => ({ outcome: 'up_to_date', stderr: 'controlled result', status: 1 }));
      st.mock.method(syncLib, 'scheduleRestartForTip', async () => ({ spawned: false, reason: 'fixture' }));

      assert.strictEqual(await syncCli.finishSyncJob(ctx, job), 'in_sync');

      const record = queue.readJob(ctx.root, job.id).sync;
      assert.strictEqual(record.verdict, 'in_sync');
      assert.ok(record.attemptedAt, 'the record carries an attemptedAt');
      assert.ok(record.at, 'and an at');
      assert.ok(record.attemptedAt < record.at,
        `the attempt clock is earlier than the verdict clock: ${record.attemptedAt} !< ${record.at}`);
      assert.strictEqual(record.fenceOid, local, 'and the fence it was measured against');
      assert.strictEqual(lastSync(ctx.root).attemptedAt, record.attemptedAt, 'the box state agrees with the job record');
      assert.strictEqual(lastSync(ctx.root).fenceOid, local);
    });
  });

  S.test('the fence-gated publish paths still publish nothing unverified, and attempt no push for one', async (t) => {
    // The world of the describe above, driven through the FENCE-GATED publish entry points this lane
    // owns: `land sync` (the verb), a landed sync job's own publish, and the verifier's fence advance.
    // Local main is unvalidated and AHEAD of origin, which is the only shape in which a broken fence could
    // move origin onto it.
    //
    // The ORDINARY LANDING is deliberately NOT one of these entry points any more: the fence gates the
    // TRAIN, not the PUBLISH, so a landed main is published by the
    // landing path regardless of the fence — fast-forward only. That contract is pinned by the cases in
    // this file's `S.describe('landing auto-publish is fast-forward only')` and by the auto-publish cases in
    // `init/01.js`; keeping it in this "nothing unverified is ever published" list would assert
    // the opposite of the fence's contract.
    const entry = async (name, run) => {
      await t.test(name, async (st) => {
        configureCli();
        const world = pmkTmp.mkWorld({ clones: ['a'] });
        const base = pmkTmp.runOk(world.a, ['rev-parse', 'main']).trim();
        const local = pmkTmp.commitFile(world.a, 'local.txt', 'local\n', 'local: unverified');
        pmkTmp.runOk(world.a, ['update-ref', 'refs/landing/validated/main', base]);
        const ctx = ctxOf(world.a);
        const config = loadTargetLandingConfig(world.a);
        const origin = pmkTmp.originTip(world);
        assert.notStrictEqual(local, origin, 'precondition: main is a commit origin does not hold');
        assert.strictEqual(mergeFirst.fenceTip({ workdir: world.a, root: ctx.root, config, sha: local }).ok, false,
          'precondition: the fence refuses that commit');
        // Nothing in a throwaway world may restart a real CTM or run a real install.
        st.mock.method(syncLib, 'scheduleRestartForTip', async () => ({ spawned: false, reason: 'fixture' }));
        st.mock.method(trainLib, 'runShell', async () => ({ status: 0 }));

        // The push is never even ATTEMPTED for the unvalidated sha: `pushMain` is WRAPPED, not mocked, so
        // the real push still runs and the recorded argument is the argument the product code passed.
        const attempted = [];
        const realPushMain = syncLib.pushMain;
        st.mock.method(syncLib, 'pushMain', (runGit, options) => { attempted.push(options.sha); return realPushMain(runGit, options); });
        const marker = pushWitness(world.a);

        await run({ world, ctx, config, local, base });

        assert.strictEqual(pmkTmp.originTip(world), origin, 'origin never moved');
        assert.ok(!attempted.includes(local),
          `no push may be attempted for the unverified ${local.slice(0, 12)}: ${JSON.stringify(attempted)}`);
        assert.ok(!witnessLines(marker).some((line) => line.includes(local)),
          'and no `git push` ref line carrying it reached the transport either');
      });
    };

    // The child process is not covered by the in-process wrapper, so the witness is what proves this one.
    await entry('land sync (the verb)', async ({ world }) => {
      const res = pmkTmp.sync(world.a);
      assert.notStrictEqual(res.payload && res.payload.verdict, 'pushed',
        `the verb must not publish an unverified tip: ${res.stdout}\n${res.stderr}`);
    });

    await entry('a landed sync job', async ({ ctx, config, local }) => {
      const job = landedSync(ctx, config, { tip: local });
      assert.notStrictEqual(await syncCli.finishSyncJob(ctx, job), 'published', 'a landed sync job does not publish an unverified tip');
    });

    await entry('the verifier fence advance', async ({ ctx, local }) => {
      // The worst case for this entry point: handed a tip the fence does not cover. DEMOTED TO A RECORD
      //: the verifier no longer pushes at all — the landing path is the one writer
      // — so an unvalidated tip is neither published nor even attempted here, and origin stays put.
      const out = await syncCli.afterValidated(ctx, { tip: local });
      assert.ok(out, 'the fence advance answers with a record');
      assert.strictEqual(out.verdict, 'publishing', 'the record names the existing word — no push verdict');
      assert.notStrictEqual(out.verdict, 'pushed', 'the verifier never publishes');
    });

    // The one writer, driven for real: the landing path publishes a FAST-FORWARD landed main even with the
    // fence ENABLED and STALE, and `afterValidated` adds a record without ever touching the same ref.
    await t.test('the landing path publishes (fast-forward); the verifier records and never races it', async (st) => {
      configureCli();
      const world = pmkTmp.mkWorld({ clones: ['a'] });
      const base = pmkTmp.runOk(world.a, ['rev-parse', 'main']).trim();
      pmkTmp.runOk(world.a, ['update-ref', 'refs/landing/validated/main', base]); // stale fence: refuses the tip
      const ctx = ctxOf(world.a);
      const config = loadTargetLandingConfig(world.a);
      st.mock.method(syncLib, 'scheduleRestartForTip', async () => ({ spawned: false, reason: 'fixture' }));
      st.mock.method(trainLib, 'runShell', async () => ({ status: 0 }));
      const marker = pushWitness(world.a);

      // A fast-forward landed main: one commit on top of origin's own tip. The fence is genuinely RED for
      // it — the validated ref sits at an OLDER commit and no gate has written a verdict for this tree — so
      // the publish cannot be reading a fence that happens to accept the tip.
      const landedMain = pmkTmp.commitFile(world.a, 'landed.txt', 'landed\n', 'landed: one');
      assert.strictEqual(
        mergeFirst.fenceTip({ workdir: world.a, root: ctx.root, config, sha: landedMain }).ok, false,
        'precondition: the stale fence refuses the landed tip',
      );
      assert.strictEqual(mergeFirst.fenceEnabled(config), true, 'precondition: the validated fence is ENABLED');
      const id = queue.newJobId(Date.now());
      queue.writeJob(ctx.root, { id, state: 'landed', tip: landedMain });
      const payload = await syncCli.afterTrainLanded(ctx, [queue.readJob(ctx.root, id)]);

      assert.strictEqual(payload.verdict, 'pushed', `the landing published the landed tip: ${JSON.stringify(payload)}`);
      assert.strictEqual(pmkTmp.originTip(world), landedMain, 'origin/main is the landed tip');
      assert.ok(witnessLines(marker).some((line) => line.includes(landedMain)), 'the publish reached the transport');
      assert.strictEqual(queue.readJob(ctx.root, id).publishIntent.publisher, 'landing', 'and the intent names the landing as the one writer');

      // The verifier's PASS is now a record only: no second push of the same ref, in-process or on the wire.
      const pushesBefore = witnessLines(marker).length;
      const out = await syncCli.afterValidated(ctx, { tip: landedMain });
      assert.strictEqual(out.verdict, 'publishing', 'the verifier records, and does not publish');
      assert.strictEqual(witnessLines(marker).length, pushesBefore, 'the verifier pushed nothing — one writer, never a race');
      assert.strictEqual(pmkTmp.originTip(world), landedMain, 'origin is exactly where the landing left it');
    });
  });

  S.test('the drift alarm records the reading and the publish is unaffected (integration)', async (t) => {
    const brake = require('../../../lib/landing/drift-brake');
    const world = pmkTmp.mkWorld({ clones: ['a'] });
    const base = pmkTmp.runOk(world.a, ['rev-parse', 'main']).trim();
    const local = pmkTmp.commitFile(world.a, 'local.txt', 'local\n', 'local: unverified');
    const ahead = pmkTmp.commitFile(world.a, 'ahead.txt', 'ahead\n', 'ahead: unverified too');
    pmkTmp.runOk(world.a, ['update-ref', 'refs/landing/validated/main', base]);
    const ctx = ctxOf(world.a);
    const config = loadTargetLandingConfig(world.a);

    // The alarm decides NOTHING: over the cap the draw is admitted
    // EXACTLY as under the cap — the call returns nothing to branch on, whatever the cap.
    assert.strictEqual(brake.noteAdmissionDrift({ ctx, config, workdir: world.a, max: 0 }), undefined, 'a cap that reads as absent is the default — and it gates nothing');
    assert.strictEqual(brake.noteAdmissionDrift({ ctx, config, workdir: world.a, max: 1 }), undefined, 'two commits of drift are over a cap of 1 — and the draw is still admitted');
    assert.strictEqual(brake.noteAdmissionDrift({ ctx, config, workdir: world.a, max: 2 }), undefined, 'and a cap of 2 holds them — the draw is admitted either way');
    // …and the over-cap reading is still RECORDED, once per V: the row is the alarm, the path is unchanged.
    const metricsDir = path.join(pmkTmp.landingRoot(world.a), 'metrics');
    const rows = fs.existsSync(metricsDir)
      ? fs.readdirSync(metricsDir).flatMap((name) => fs.readFileSync(path.join(metricsDir, name), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)))
      : [];
    const driftRows = rows.filter((row) => row.event === 'drift_brake');
    assert.strictEqual(driftRows.length, 1, 'exactly one drift_brake row for the V, whatever the cap');
    assert.strictEqual(driftRows[0].ahead, 2, 'naming the two unverified commits ahead of V');
    assert.strictEqual(driftRows[0].max, 1, 'and the cap that read them as over');
    configureCli();
    await t.test('an over-cap box still publishes the validated tip', async () => {
      const job = landedSync(ctx, config, { tip: ahead });
      // A real push of the VALIDATED half: the alarm does not stand between a validated commit and origin.
      assert.strictEqual(await syncCli.finishSyncJob(ctx, job), 'in_sync');
      assert.strictEqual(pmkTmp.originTip(world), base, 'origin holds the validated tip, and the alarm had no say');
    });
  });
});