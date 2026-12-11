'use strict';
const S = require('../state');
const pmkTmp = require('../parts/01-mk-tmp');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');


// Acceptance cases for `land sync` — the one origin command — against SCRATCH
// bare origins under os.tmpdir() with their own identity and the host's
// global/system git config switched off.
//
// Nothing here reaches the network: every "origin" is a local bare repository, and the one case that
// has to prove a missing credential points the remote at an unreadable path, which is exactly
// the "never opens a browser or prompt" shape.
//
// The gate is a one-line sentinel script, never this repository's own suite. `land sync` runs the
// train through a real, detached `land run` child, so the env-guard seam from
// tests-integration/landing-queue.test.js is reused verbatim (tests/helpers/detached-fixture-env.js).


// --- The four simple verdicts -----------------------------------------------------

S.describe('land sync verdicts', () => {
  S.test('a behind-only clone pulls by fast-forward — no gate, no push', async () => {
    const world = pmkTmp.mkWorld();
    // A publishes one commit; B has never fetched it.
    pmkTmp.commitFile(world.a, 'a.txt', 'from a\n', 'a: one');
    const pushed = pmkTmp.sync(world.a);
    assert.strictEqual(pushed.code, 0, pushed.stderr);
    assert.strictEqual(pushed.payload.verdict, 'pushed');
    const tip = pmkTmp.originTip(world);
    assert.strictEqual(pmkTmp.runOk(world.b, ['rev-parse', 'main']).trim() !== tip, true, 'B must be behind');

    const gatesBefore = pmkTmp.gateRuns(world);
    const pulled = pmkTmp.sync(world.b);
    assert.strictEqual(pulled.code, 0, pulled.stderr);
    assert.strictEqual(pulled.payload.verdict, 'pulled');
    assert.strictEqual(pmkTmp.runOk(world.b, ['rev-parse', 'main']).trim(), tip, 'B fast-forwarded to origin');
    assert.strictEqual(pmkTmp.gateRuns(world), gatesBefore, 'a pull never runs the gate');
    assert.strictEqual(pmkTmp.originTip(world), tip, 'a pull never pushes');

    // The second run is a no-op.
    const again = pmkTmp.sync(world.b);
    assert.strictEqual(again.payload.verdict, 'in_sync');
    assert.strictEqual(again.code, 0);
  });

  // A runner holding its lease for the whole life of a
  // gate in ITS OWN worktree kept origin's converged main off this box with `landing_busy` for an
  // hour. A fast-forward of main to a commit origin already holds is not landing work, so the pull
  // takes only the target-move mutex and never the lease.
  S.test('a live landing lease does not block a behind-only pull', async () => {
    const world = pmkTmp.mkWorld();
    pmkTmp.commitFile(world.a, 'a.txt', 'from a\n', 'a: one');
    const pushed = pmkTmp.sync(world.a);
    assert.strictEqual(pushed.code, 0, pushed.stderr);
    assert.strictEqual(pushed.payload.verdict, 'pushed');
    const tip = pmkTmp.originTip(world);

    const root = pmkTmp.landingRoot(world.b);
    const before = pmkTmp.runOk(world.b, ['rev-parse', 'main']).trim();
    assert.notStrictEqual(before, tip, 'precondition: main is behind origin');
    const gatesBefore = pmkTmp.gateRuns(world);
    const owner = S.lease.claim(root);
    assert.ok(owner, 'the test process should own the landing lease');
    try {
      assert.strictEqual(S.lease.claim(root), null, 'a live owner blocks a second claim');

      const pulled = pmkTmp.sync(world.b);
      assert.strictEqual(pulled.code, 0, `a pull must not be refused by the runner lease: ${pulled.stdout}\n${pulled.stderr}`);
      assert.strictEqual(pulled.payload.verdict, 'pulled');
      assert.strictEqual(pulled.payload.tip, tip);
      assert.strictEqual(S.lease.read(root).token, owner.token, 'the pull neither stole nor released the lease');
      assert.strictEqual(pmkTmp.runOk(world.b, ['rev-parse', 'main']).trim(), tip, 'main fast-forwarded to origin');
      assert.strictEqual(pmkTmp.originTip(world), tip, 'a pull never pushes');
      assert.strictEqual(pmkTmp.gateRuns(world), gatesBefore, 'a pull runs no gate');
      assert.strictEqual(
        fs.existsSync(path.join(root, '.target-move.mutex')),
        false,
        'the target-move mutex is released after the move',
      );
    } finally {
      S.lease.release(root, owner.token);
    }

    // The pull left the runner's lease alone: the next run is a plain no-op, and the lease is free
    // again once its owner releases it.
    const again = pmkTmp.sync(world.b);
    assert.strictEqual(again.code, 0, again.stderr);
    assert.strictEqual(again.payload.verdict, 'in_sync');
    assert.strictEqual(pmkTmp.runOk(world.b, ['rev-parse', 'main']).trim(), tip);
    pmkTmp.assertLeaseFree(root);
  });

  S.test('a linked worktree pulls while the main checkout holds the runner lease', async () => {
    const world = pmkTmp.mkWorld();
    pmkTmp.commitFile(world.a, 'a.txt', 'from a\n', 'a: one');
    assert.strictEqual(pmkTmp.sync(world.a).payload.verdict, 'pushed');
    const tip = pmkTmp.originTip(world);

    const linked = path.join(world.dir, 'linked');
    pmkTmp.runOk(world.b, ['worktree', 'add', '-b', 'lease-linked', linked, 'main']);
    const before = pmkTmp.runOk(linked, ['rev-parse', 'main']).trim();
    assert.notStrictEqual(before, tip, 'precondition: main is behind origin');

    const root = pmkTmp.landingRoot(world.b);
    const owner = S.lease.claim(root);
    assert.ok(owner, 'the common landing dir is claimable from the main checkout');
    try {
      const pulled = pmkTmp.sync(linked);
      assert.strictEqual(pulled.code, 0, `a pull from a linked worktree is lease-free too: ${pulled.stdout}\n${pulled.stderr}`);
      assert.strictEqual(pulled.payload.verdict, 'pulled');
      assert.strictEqual(S.lease.read(root).token, owner.token, 'the existing owner is unchanged');
      assert.strictEqual(pmkTmp.runOk(linked, ['rev-parse', 'main']).trim(), tip, 'the shared main moved');
      assert.strictEqual(pmkTmp.runOk(world.b, ['rev-parse', 'main']).trim(), tip, 'both checkouts see one ref');
      assert.strictEqual(pmkTmp.originTip(world), tip, 'a pull never pushes');
    } finally {
      S.lease.release(root, owner.token);
    }
    pmkTmp.assertLeaseFree(root);
  });

  // The CAS, not the lease, is what makes the pull safe. A runner that lands on
  // main between this pull's read and its move loses the race loudly and keeps its commit.
  S.test('a pull that races a runner CAS reports cas_lost and keeps the runner commit', async () => {
    const syncLib = require('../../../lib/landing/sync');
    const { loadTargetLandingConfig } = require('../../../lib/landing/config');
    const world = pmkTmp.mkWorld();
    pmkTmp.commitFile(world.a, 'a.txt', 'from a\n', 'a: one');
    assert.strictEqual(pmkTmp.sync(world.a).payload.verdict, 'pushed');
    const originSha = pmkTmp.originTip(world);
    const common = fs.realpathSync(path.join(world.b, '.git'));
    const config = loadTargetLandingConfig(world.b);
    const root = pmkTmp.landingRoot(world.b);
    let runnerCommit = null;

    const payload = await syncLib.syncOnce({
      cwd: world.b,
      common,
      config,
      pullOnly: true,
      runGit: syncLib.gitRunner(world.b),
      // The window left open: the runner's own CAS moves main AFTER this pull has read its
      // tip and BEFORE the move runs — the exact interleaving the target-move mutex cannot close on
      // its own, and the one the CAS turns into `cas_lost`.
      moveTarget: (args) => {
        assert.strictEqual(args.intent, 'pull', 'the behind-only branch asks for the pull intent');
        runnerCommit = pmkTmp.commitFile(world.b, 'runner.txt', 'runner\n', 'runner: lands first');
        return syncLib.defaultMoveTarget(world.b, args);
      },
    });

    assert.strictEqual(payload.verdict, 'publish_failed', JSON.stringify(payload));
    assert.strictEqual(payload.error.code, 'cas_lost');
    assert.match(String(payload.error.message), /refs\/heads\/main/);
    assert.notStrictEqual(runnerCommit, originSha, 'the runner really did move main');
    assert.strictEqual(pmkTmp.runOk(world.b, ['rev-parse', 'main']).trim(), runnerCommit, 'main keeps the runner commit');
    assert.strictEqual(pmkTmp.originTip(world), originSha, 'a lost pull never pushes');
    assert.strictEqual(fs.existsSync(path.join(root, '.target-move.mutex')), false, 'the refused move released the mutex');
    assert.strictEqual(S.lease.read(root), null, 'a lost pull holds no lease');
  });

  S.test('a failed fast-forward leaves main untouched and does not strand the lease', async () => {
    const world = pmkTmp.mkWorld();
    pmkTmp.commitFile(world.a, 'count.txt', 'from a\n', 'a: one');
    assert.strictEqual(pmkTmp.sync(world.a).payload.verdict, 'pushed');
    const tip = pmkTmp.originTip(world);

    const before = pmkTmp.runOk(world.b, ['rev-parse', 'main']).trim();
    const gatesBefore = pmkTmp.gateRuns(world);
    fs.writeFileSync(path.join(world.b, 'count.txt'), 'local uncommitted\n');

    const failed = pmkTmp.sync(world.b);
    assert.notStrictEqual(failed.code, 0, 'a dirty overlapping tree must not fast-forward');
    assert.notStrictEqual(failed.payload.verdict, 'pulled');
    assert.ok(failed.payload.error, 'the failure is reported with an error payload');
    assert.strictEqual(pmkTmp.runOk(world.b, ['rev-parse', 'main']).trim(), before, 'main is untouched');
    assert.strictEqual(pmkTmp.runOk(world.b, ['status', '--porcelain']).trim(), 'M count.txt');
    assert.strictEqual(fs.readFileSync(path.join(world.b, 'count.txt'), 'utf8'), 'local uncommitted\n');
    assert.strictEqual(pmkTmp.originTip(world), tip);
    assert.strictEqual(pmkTmp.gateRuns(world), gatesBefore, 'a failed pull runs no gate');
    pmkTmp.assertLeaseFree(pmkTmp.landingRoot(world.b));

    pmkTmp.runOk(world.b, ['checkout', '--', 'count.txt']);
    const recovered = pmkTmp.sync(world.b);
    assert.strictEqual(recovered.code, 0, recovered.stderr);
    assert.strictEqual(recovered.payload.verdict, 'pulled');
    assert.strictEqual(pmkTmp.runOk(world.b, ['rev-parse', 'main']).trim(), tip);
  });

  S.test('a sync move uses its owned token and releases on exception', (t) => {
    const syncLib = require('../../../lib/landing/sync');
    const train = require('../../../lib/landing/train');
    const world = pmkTmp.mkWorld();
    const root = pmkTmp.landingRoot(world.b);
    let calls = 0;
    t.mock.method(train, 'landTrain', (cwd, target, to, from, options) => {
      calls += 1;
      assert.strictEqual(cwd, world.b);
      assert.strictEqual(options.env.LAND_TOKEN, S.lease.read(root).token);
      assert.strictEqual(options.env.LAND_ALLOW_MANUAL, undefined, 'no guard bypass');
      // Only the pull intent presents LAND_PULL_FF; the land intent never does.
      assert.strictEqual(options.env.LAND_PULL_FF, undefined, 'a land move is not a pull');
      assert.strictEqual(S.lease.claim(root), null, 'the move excludes another writer');
      throw new Error('controlled move failure');
    });
    assert.throws(() => syncLib.defaultMoveTarget(world.b, {
      target: 'main', to: 'unused', from: 'unused',
    }), /controlled move failure/);
    assert.strictEqual(calls, 1);
    pmkTmp.assertLeaseFree(root);
  });

  // The SAME seam with `intent: 'pull'` — no lease claim (so
  // a running verifier's lease is not consulted at all), `LAND_PULL_FF=1` for guard rule (c), and
  // the target-move mutex's own bound. The two intents are asserted side by side so neither can
  // drift into the other's contract.
  S.test('the pull intent claims no lease and presents only LAND_PULL_FF', (t) => {
    const syncLib = require('../../../lib/landing/sync');
    const train = require('../../../lib/landing/train');
    const world = pmkTmp.mkWorld();
    const root = pmkTmp.landingRoot(world.b);
    const owner = S.lease.claim(root);
    assert.ok(owner, 'a runner holds the lease for the whole pull');
    const seen = [];
    t.mock.method(train, 'landTrain', (cwd, target, to, from, options) => {
      seen.push({ cwd, target, to, from, options });
      // The runner's lease is still there, and ours is NOT: nothing here claims or releases it.
      assert.strictEqual(S.lease.read(root).token, owner.token);
      throw new Error('controlled move failure');
    });
    try {
      assert.throws(() => syncLib.defaultMoveTarget(world.b, {
        target: 'main', to: 'origin-tip', from: 'main-tip', intent: 'pull',
      }), /controlled move failure/);
    } finally {
      S.lease.release(root, owner.token);
    }

    assert.strictEqual(seen.length, 1);
    const { options } = seen[0];
    assert.deepStrictEqual(options.env, { LAND_PULL_FF: '1' }, 'the pull flag is the whole env extra');
    assert.strictEqual(options.env.LAND_TOKEN, undefined, 'a pull presents no runner token');
    assert.strictEqual(options.env.LAND_ALLOW_MANUAL, undefined, 'the pull never uses the manual bypass');
    assert.strictEqual(options.moveMutex.timeoutMs, syncLib.PULL_MOVE_MUTEX_TIMEOUT_MS);
    assert.strictEqual(options.moveMutex.timeoutMs, 30000);
    pmkTmp.assertLeaseFree(root);
  });

  // The refusal the pull is allowed to give. A train's CAS really in progress is the ONE
  // thing that may refuse it, and it must be typed and retryable rather than a dead end.
  S.test('a target-move mutex in progress refuses the pull as landing_busy', (t) => {
    const syncLib = require('../../../lib/landing/sync');
    const train = require('../../../lib/landing/train');
    const { syncHumanLine } = require('../../../lib/landing/sync-cli');
    const world = pmkTmp.mkWorld();
    const root = pmkTmp.landingRoot(world.b);
    t.mock.method(train, 'landTrain', () => {
      const busy = new Error('timed out after 30000ms waiting for .target-move.mutex');
      busy.code = 'mutex_timeout';
      throw busy;
    });

    let error = null;
    try {
      syncLib.defaultMoveTarget(world.b, { target: 'main', to: 'origin-tip', from: 'main-tip', intent: 'pull' });
    } catch (caught) {
      error = caught;
    }
    assert.ok(error, 'the pull must refuse while a train moves the ref');
    assert.strictEqual(error.code, 'landing_busy');
    assert.strictEqual(error.reason, 'target_move_in_progress');
    assert.match(error.message, /a landing train is moving main right now/);
    assert.match(syncHumanLine({ verdict: 'publish_failed', error }), /landing busy.*retry/);
    pmkTmp.assertLeaseFree(root);
  });

  S.test('sync wakes a job submitted while another owner held the lease', async () => {
    const world = pmkTmp.mkWorld();
    pmkTmp.commitFile(world.a, 'a.txt', 'from a\n', 'a: one');
    assert.strictEqual(pmkTmp.sync(world.a).payload.verdict, 'pushed');
    pmkTmp.runOk(world.b, ['checkout', '-qb', 'pending']);
    pmkTmp.commitFile(world.b, 'pending.txt', 'queued work\n', 'pending work');
    pmkTmp.runOk(world.b, ['checkout', '-q', 'main']);
    const root = pmkTmp.landingRoot(world.b);
    const owner = S.lease.claim(root);
    assert.ok(owner);
    let submitted;
    try {
      submitted = pmkTmp.land(world.b, ['submit', '--branch', 'pending', '--json']);
      assert.strictEqual(submitted.code, 0, submitted.stderr);
      assert.strictEqual(submitted.payload.runner, 'other');
      assert.strictEqual(pmkTmp.jobs(world.b)[0].state, 'queued');
    } finally {
      S.lease.release(root, owner.token);
    }
    const pulled = pmkTmp.sync(world.b);
    assert.strictEqual(pulled.code, 0, pulled.stderr);
    assert.strictEqual(pulled.payload.verdict, 'pulled');
    await S.waitFor(() => pmkTmp.jobs(world.b).some((job) => job.state === 'landed'), { label: 'queued job handed to runner' });
    await S.waitFor(() => pmkTmp.runnerIdle(world.b), { label: 'handoff runner released lease' });
    assert.strictEqual(pmkTmp.runOk(world.b, ['show', 'main:pending.txt']).trim(), 'queued work');
    pmkTmp.assertLeaseFree(root);
  });

  S.test('local-only commits push; a divergence trains once and publishes one merge', async () => {
    const world = pmkTmp.mkWorld();
    pmkTmp.commitFile(world.a, 'a.txt', 'from a\n', 'a: one');
    const first = pmkTmp.sync(world.a);
    assert.strictEqual(first.payload.verdict, 'pushed');

    pmkTmp.commitFile(world.b, 'b.txt', 'from b\n', 'b: one');
    const gatesBefore = pmkTmp.gateRuns(world);
    const second = pmkTmp.sync(world.b);
    assert.strictEqual(second.code, 0, `${second.stdout}\n${second.stderr}`);
    assert.strictEqual(second.payload.verdict, 'published');
    assert.strictEqual(pmkTmp.gateRuns(world), gatesBefore + 1, 'the divergence ran exactly one gate');
    assert.strictEqual(pmkTmp.runOk(world.b, ['rev-parse', 'main']).trim(), pmkTmp.originTip(world), 'B published its own train');
    const merges = pmkTmp.runOk(world.origin, ['rev-list', '--merges', '--count', 'main']).trim();
    assert.strictEqual(merges, '1', `origin must hold exactly one merge, holds ${merges}`);
    assert.strictEqual(pmkTmp.runOk(world.origin, ['show', 'main:a.txt']).trim(), 'from a');
    assert.strictEqual(pmkTmp.runOk(world.origin, ['show', 'main:b.txt']).trim(), 'from b');
  });

  // The restart schedule after a move of main. A SCRATCH repository can never restart a
  // real CTM — not even when the environment looks exactly like a managed box's — because the safety
  // guard compares the synced repo against the repository that ships lib/fleet-update.js.
  S.test('pulled and published both record restart {spawned:false, reason:foreign_repo} in a scratch repo', async () => {
    const world = pmkTmp.mkWorld();
    // CTM_DATA_DIR/CTM_PORT set: guards (a) and (b) pass, so only guard (c) can refuse here. The port
    // is a dead one: the guard refuses BEFORE any probe, so nothing ever dials a live CTM.
    const managed = { CTM_DATA_DIR: path.join(world.dir, 'data'), CTM_PORT: '39999', CTM_INSTANCE_TAG: 'box-test' };

    pmkTmp.commitFile(world.a, 'a.txt', 'from a\n', 'a: one');
    assert.strictEqual(pmkTmp.sync(world.a).payload.verdict, 'pushed');
    const tip = pmkTmp.originTip(world);

    const pulled = pmkTmp.sync(world.b, ['sync', '--json'], managed);
    assert.strictEqual(pulled.code, 0, pulled.stderr);
    assert.strictEqual(pulled.payload.verdict, 'pulled');
    assert.strictEqual(pmkTmp.runOk(world.b, ['rev-parse', 'main']).trim(), tip);
    assert.deepStrictEqual(pulled.payload.restart, { spawned: false, reason: 'foreign_repo' });

    // `pushed` moves origin, never main — the verdict carries no restart at all.
    pmkTmp.commitFile(world.a, 'a2.txt', 'from a too\n', 'a: two');
    const pushed = pmkTmp.sync(world.a, ['sync', '--json'], managed);
    assert.strictEqual(pushed.payload.verdict, 'pushed');
    assert.strictEqual(pushed.payload.restart, undefined, 'a push does not move main, so nothing is scheduled');

    // The published path runs in the queue's runner (B has its own commit AND origin moved on), so the
    // refusal rides on the job record and in the verdict.
    pmkTmp.commitFile(world.b, 'b.txt', 'from b\n', 'b: one');
    const published = pmkTmp.sync(world.b, ['sync', '--json'], managed);
    assert.strictEqual(published.code, 0, `${published.stdout}\n${published.stderr}`);
    assert.strictEqual(published.payload.verdict, 'published');
    assert.deepStrictEqual(published.payload.restart, { spawned: false, reason: 'foreign_repo' });
    const jobList = pmkTmp.syncJobs(world.b);
    const job = jobList[jobList.length - 1];
    assert.deepStrictEqual(job.sync.restart, { spawned: false, reason: 'foreign_repo' });
    assert.strictEqual(fs.existsSync(path.join(world.dir, 'data', 'fleet')), false, 'no helper was ever launched');
  });

  S.test('an unreadable remote is publish_failed with git stderr and no retry', () => {
    const world = pmkTmp.mkWorld();
    pmkTmp.runOk(world.b, ['remote', 'set-url', 'origin', path.join(world.dir, 'no-such-origin.git')]);
    const res = pmkTmp.sync(world.b);
    assert.strictEqual(res.code, 1, `expected exit 1, got ${res.code}: ${res.stdout}${res.stderr}`);
    assert.strictEqual(res.payload.verdict, 'publish_failed');
    assert.match(res.payload.error.code, /fetch_failed/);
    assert.ok(res.payload.stderr.length > 0, 'git stderr must be reported verbatim');
    assert.strictEqual(res.payload.attempts, 1, 'a fetch failure is never retried');
  });

  S.test('--pull-only never merges and never pushes', async () => {
    const world = pmkTmp.mkWorld();
    pmkTmp.commitFile(world.a, 'a.txt', 'from a\n', 'a: one');
    pmkTmp.sync(world.a);

    // Behind-only: --pull-only still pulls.
    const pulled = pmkTmp.sync(world.b, ['sync', '--pull-only', '--json']);
    assert.strictEqual(pulled.payload.verdict, 'pulled');

    // Local-only: --pull-only refuses with the `land sync` hint.
    pmkTmp.commitFile(world.b, 'b.txt', 'from b\n', 'b: one');
    const ahead = pmkTmp.sync(world.b, ['sync', '--pull-only', '--json']);
    assert.strictEqual(ahead.code, 1);
    assert.strictEqual(ahead.payload.verdict, 'ahead');
    assert.strictEqual(ahead.payload.hint, 'land sync');
    assert.strictEqual(pmkTmp.runOk(world.origin, ['rev-parse', 'main']).trim(), pmkTmp.originTip(world), 'origin untouched');

    // Diverged: --pull-only refuses too, and main is NOT moved.
    pmkTmp.commitFile(world.a, 'a2.txt', 'from a2\n', 'a: two');
    pmkTmp.sync(world.a);
    const mainBefore = pmkTmp.runOk(world.b, ['rev-parse', 'main']).trim();
    const diverged = pmkTmp.sync(world.b, ['sync', '--pull-only', '--json']);
    assert.strictEqual(diverged.code, 1);
    assert.strictEqual(diverged.payload.verdict, 'diverged');
    assert.strictEqual(pmkTmp.runOk(world.b, ['rev-parse', 'main']).trim(), mainBefore, '--pull-only never moves main');
  });

  S.test('an unconfigured repository refuses with sync_not_configured and changes nothing', () => {
    const world = pmkTmp.mkWorld();
    pmkTmp.runOk(world.b, ['config', 'user.name', S.IDENTITY.GIT_AUTHOR_NAME]);
    // Rewrite the committed policy without the publish block.
    const raw = JSON.parse(fs.readFileSync(path.join(world.b, '.ctm.json'), 'utf8'));
    delete raw.landing.publish;
    pmkTmp.write(world.b, '.ctm.json', `${JSON.stringify(raw, null, 2)}\n`);
    pmkTmp.runOk(world.b, ['add', '-A']);
    pmkTmp.runOk(world.b, ['commit', '-qm', 'no publish']);
    const res = pmkTmp.sync(world.b);
    assert.strictEqual(res.code, 1);
    assert.strictEqual(res.payload.error.code, 'sync_not_configured');
    assert.strictEqual(pmkTmp.syncState(world.b), null, 'nothing is written for an unconfigured repo');
  });
});

S.describe('land sync contention', () => {
  S.test('a rejected push re-trains once and publishes (attempts: 2)', () => {
    const world = pmkTmp.mkWorld();
    pmkTmp.commitFile(world.a, 'a.txt', 'from a\n', 'a: one');
    // A's commit is NOT pushed yet; the race hook pushes it mid-publish.
    pmkTmp.installRaceHook(world, world.b);
    pmkTmp.commitFile(world.b, 'b.txt', 'from b\n', 'b: one');

    const res = pmkTmp.sync(world.b);
    assert.strictEqual(res.code, 0, `${res.stdout}\n${res.stderr}`);
    assert.strictEqual(res.payload.verdict, 'published');
    assert.strictEqual(res.payload.attempts, 2, 'exactly one extra train');
    // Attempt 1 was the CLI's own fast-forward push (step 4); only the retry is a train job.
    const jobList = pmkTmp.syncJobs(world.b);
    assert.strictEqual(jobList.length, 1, `exactly one train job, got ${jobList.length}`);
    assert.strictEqual(jobList[0].syncAttempt, 2, 'the job record carries the attempt it retrained for');
    assert.strictEqual(jobList[0].sync.verdict, 'published');
    const shas = pmkTmp.runOk(world.origin, ['rev-list', 'main'])
      .split('\n').map((line) => line.trim()).filter(Boolean);
    assert.strictEqual(new Set(shas).size, shas.length, 'no commit appears twice on origin');
    assert.strictEqual(pmkTmp.runOk(world.origin, ['show', 'main:a.txt']).trim(), 'from a');
    assert.strictEqual(pmkTmp.runOk(world.origin, ['show', 'main:b.txt']).trim(), 'from b');
  });

  S.test('maxRetrains 0 + a forced race is publish_contended, origin untouched', () => {
    const world = pmkTmp.mkWorld({ publish: { maxRetrains: 0 } });
    pmkTmp.commitFile(world.a, 'a.txt', 'from a\n', 'a: one');
    pmkTmp.installRaceHook(world, world.b);
    pmkTmp.commitFile(world.b, 'b.txt', 'from b\n', 'b: one');
    const aTip = pmkTmp.runOk(world.a, ['rev-parse', 'main']).trim();
    const bTip = pmkTmp.runOk(world.b, ['rev-parse', 'main']).trim();

    const res = pmkTmp.sync(world.b);
    assert.strictEqual(res.code, 1, `${res.stdout}\n${res.stderr}`);
    assert.strictEqual(
      res.payload.verdict,
      'publish_contended',
      `${res.stdout}\n${res.stderr}\njobs=${JSON.stringify(pmkTmp.syncJobs(world.b).map((job) => ({ a: job.syncAttempt, s: job.state, v: job.sync && job.sync.verdict })))}`,
    );
    // The retrain budget is 0, so no train was ever built: origin keeps A's commit and B's main keeps
    // exactly the commit it had (a contended publish moves nothing, on either side).
    assert.strictEqual(pmkTmp.originTip(world), aTip, 'B never reached origin');
    assert.strictEqual(pmkTmp.runOk(world.b, ['rev-parse', 'main']).trim(), bTip, 'B\'s main was not moved');
    assert.deepStrictEqual(pmkTmp.syncJobs(world.b), [], 'no train job was enqueued');
    assert.strictEqual(pmkTmp.syncState(world.b).lastSync.verdict, 'publish_contended');
  });
});

// --- Cross-box landing drift: a MIRROR converges on the integrator's tip while main
// --- is RED ---------------------------------------------------------------------------------------
//
// The acceptance chain (decoupling replication from the
// fence) has three acceptance criteria, one chain: an ordinary landing publishes
// `refs/heads/main` on origin at the integrator's integrated tip even while the fence's last verdict
// is FAIL; `refs/landing/validated/main` does NOT advance on that landing; a MIRROR's
// `land sync --pull-only` fast-forwards onto the integrator's tip. The capability (lib/landing/sync-cli.js
// `afterTrainLanded`: the intent record does not short-circuit the `syncOnce` -> `pushMain` funnel, in
// BOTH fence states).
// `tests-integration/landing-sync.test/init/01.js`'s "auto: true publishes landed main to origin"
// pins roughly the first, and the mirror-pull cases drive a mirror's pull on its own, but nothing CHAINED the
// three (landing -> unfenced publish -> mirror pull) on a red fence, and the no-advance rule was never asserted.
// "Red" here is the validated-ref pin `fenceTip` decides on (fence.js), not `fence-state.json`'s
// `lastVerdict`, which only the stale alarm and `land status` read. The job record's `tip` is
// decorative: the hook reads the landed tip from the target ref. This
// case drives the WHOLE chain in one throwaway world — origin + integrator (b) + mirror (c) — at the
// runner-side hook the fix changed, so the no-advance rule is observable: no verifier runs on this process, so
// nothing can advance the validated ref out from under the assertion. Nothing here reaches a real CTM
// or a real install: the restart schedule is stubbed (`st.mock`) and the deps-provisioning shell is
// stubbed to a no-op (the scratch worktree resolves no `bin/` anyway).
S.describe('a mirror converges on the integrator tip while main is red', () => {
  S.test('a mirror `land sync --pull-only` fast-forwards to the integrator tip the landing published while the fence refuses main', async (st) => {
    const cli = require('../../../lib/landing/sync-cli');
    const queue = require('../../../lib/landing/queue');
    const syncLib = require('../../../lib/landing/sync');
    const train = require('../../../lib/landing/train');
    const mergeFirst = require('../../../lib/landing/merge-first');
    const { loadTargetLandingConfig } = require('../../../lib/landing/config');

    // bin/land.js hands sync-cli its process-level helpers once, at load; an in-process driver hands it
    // the same shape (the object init/02.js's own `configureCli` builds, and the diverged-landing case
    // below uses).
    cli.configure({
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
    // Nothing in a scratch world may restart a real CTM or run a real install: the restart schedule
    // is a different record, and the deps-provisioning shell is stubbed.
    st.mock.method(syncLib, 'scheduleRestartForTip', async () => ({ spawned: false, reason: 'fixture' }));
    st.mock.method(train, 'runShell', async () => ({ status: 0, stdout: '', stderr: '' }));

    // integrator = b, mirror = c; origin hosts `main`.
    const world = pmkTmp.mkWorld({ clones: ['a', 'b', 'c'] });

    // RED from the fence's seat: its validated ref is pinned at the seed commit while the integrator's
    // main carries the landing's integrated tip, whose tree no gate on this box proved — so `fenceTip`
    // REFUSES it. A tip a gate HAD proved would read `gated` and pass; the pin is what keeps main red.
    const seed = pmkTmp.runOk(world.b, ['rev-parse', 'main']).trim();
    pmkTmp.runOk(world.b, ['update-ref', 'refs/landing/validated/main', seed]);
    const landedMain = pmkTmp.commitFile(world.b, 'feat.txt', 'feature\n', 'feat: one');
    const config = loadTargetLandingConfig(world.b);
    assert.strictEqual(mergeFirst.fenceEnabled(config), true, 'precondition: the validated fence is ENABLED');
    assert.strictEqual(
      mergeFirst.fenceTip({ workdir: world.b, root: pmkTmp.landingRoot(world.b), config, sha: landedMain }).ok,
      false,
      'precondition: the fence refuses the landed tip (main is RED)',
    );
    const originBefore = pmkTmp.originTip(world);
    assert.strictEqual(originBefore, seed, 'precondition: origin still holds the seed');

    // The integrator's ordinary landing: main moved to the integrated tip and the job is landed on disk.
    // The runner-side hook is the ONE writer that publishes it — no `land submit` child, so no
    // verifier runs and nothing but this call can move a ref.
    const ctx = { cwd: world.b, common: fs.realpathSync(path.join(world.b, '.git')), root: pmkTmp.landingRoot(world.b) };
    const id = queue.newJobId(Date.now());
    queue.writeJob(ctx.root, { id, state: 'landed', tip: landedMain });
    const payload = await cli.afterTrainLanded(ctx, [queue.readJob(ctx.root, id)]);
    assert.ok(payload, 'the landing path answers with a payload, never silence');

    // The landing published origin/main at the integrator's integrated tip, DESPITE the red fence.
    assert.strictEqual(pmkTmp.originTip(world), landedMain, 'origin/main holds the integrator\'s landed tip');
    assert.strictEqual(
      pmkTmp.git(world.origin, ['merge-base', '--is-ancestor', originBefore, landedMain]).status, 0,
      'the publish only moved origin FORWARD — a fast-forward, never a force',
    );

    // The landing did NOT advance the validated ref — it is still the pinned seed.
    assert.strictEqual(
      pmkTmp.runOk(world.b, ['rev-parse', 'refs/landing/validated/main']).trim(), seed,
      'refs/landing/validated/main did not advance on the landing',
    );

    // The MIRROR (c) converges on the integrator's tip through `land sync --pull-only`, and
    // pushes nothing. A pre-push witness is the fact itself — a pull by construction pushes no ref.
    assert.strictEqual(pmkTmp.runOk(world.c, ['rev-parse', 'main']).trim(), seed, 'precondition: the mirror is still at the seed');
    const pushMarker = path.join(world.dir, 'mirror-pushes.log');
    pmkTmp.write(world.c, '.git/hooks/pre-push', ['#!/bin/sh', `echo push >> ${JSON.stringify(pushMarker)}`, 'exit 0', ''].join('\n'));
    fs.chmodSync(path.join(world.c, '.git/hooks/pre-push'), 0o755);
    const mirrorPushes = () => (fs.existsSync(pushMarker) ? fs.readFileSync(pushMarker, 'utf8').split('\n').filter(Boolean).length : 0);

    const pulled = pmkTmp.sync(world.c, ['sync', '--pull-only', '--json']);
    assert.strictEqual(pulled.code, 0, `${pulled.stdout}\n${pulled.stderr}`);
    assert.strictEqual(pulled.payload.verdict, 'pulled');
    assert.strictEqual(pulled.payload.tip, landedMain);
    assert.strictEqual(
      pmkTmp.runOk(world.c, ['rev-parse', 'main']).trim(), landedMain,
      'the mirror fast-forwarded onto the integrator\'s tip',
    );
    assert.strictEqual(mirrorPushes(), 0, 'the mirror pushed nothing');
    assert.strictEqual(pmkTmp.originTip(world), landedMain, 'origin did not move on the mirror\'s pull');
  });
});


// --- The runner's start-cwd anchor -----------------------------------------------------------

S.describe('landing git: mainWorktreeOf', () => {
  S.test('a linked worktree resolves to the main checkout; the main checkout resolves to itself', () => {
    const world = pmkTmp.mkWorld();
    const linked = path.join(world.dir, 'linked');
    pmkTmp.runOk(world.b, ['worktree', 'add', '-q', '-b', 'linked-branch', linked]);

    // `git worktree list` prints the path as it was created (os.tmpdir() is a symlink on macOS), so
    // the comparison is made on the resolved path.
    assert.strictEqual(fs.realpathSync(S.mainWorktreeOf(linked)), fs.realpathSync(world.b));
    assert.strictEqual(fs.realpathSync(S.mainWorktreeOf(world.b)), fs.realpathSync(world.b));
  });
});

// --- The ledger conflict is resolved by the registered merge driver -------------------------

S.describe('ledger merge driver', () => {
  const LEDGER = 'lint/test-file-count-baseline.json';

  function installDriver(world, repo) {
    const driver = path.join(world.dir, `driver-${path.basename(repo)}.sh`);
    const sentinel = path.join(world.dir, `driver-${path.basename(repo)}.log`);
    fs.writeFileSync(driver, `#!/bin/sh\nprintf 'merged\\n' > "$2"\necho ran >> ${JSON.stringify(sentinel)}\nexit 0\n`);
    fs.chmodSync(driver, 0o755);
    pmkTmp.runOk(repo, ['config', 'merge.ledger.name', 'ledger test driver']);
    pmkTmp.runOk(repo, ['config', 'merge.ledger.driver', `${driver} %O %A %B`]);
    pmkTmp.write(repo, '.gitattributes', `${LEDGER} merge=ledger\n`);
    pmkTmp.runOk(repo, ['add', '.gitattributes']);
    return sentinel;
  }

  S.test('both clones grow the ledger; sync resolves it through the driver', () => {
    const world = pmkTmp.mkWorld();
    pmkTmp.write(world.seed, '.gitattributes', `${LEDGER} merge=ledger\n`);
    pmkTmp.runOk(world.seed, ['add', '-A']);
    pmkTmp.runOk(world.seed, ['commit', '-qm', 'attributes']);
    pmkTmp.runOk(world.seed, ['push', '-q', 'origin', 'main']);
    for (const repo of [world.a, world.b]) pmkTmp.runOk(repo, ['pull', '-q', '--ff-only']);

    installDriver(world, world.a);
    const sentinelB = installDriver(world, world.b);
    assert.strictEqual(fs.existsSync(sentinelB), false);

    pmkTmp.commitFile(world.a, LEDGER, '{"ceilings":{"tests":1}}\n', 'a: ledger');
    const first = pmkTmp.sync(world.a);
    assert.strictEqual(first.code, 0, first.stderr);
    assert.strictEqual(first.payload.verdict, 'pushed');

    pmkTmp.commitFile(world.b, LEDGER, '{"ceilings":{"tests":2}}\n', 'b: ledger');
    const second = pmkTmp.sync(world.b);
    assert.strictEqual(second.code, 0, `${second.stdout}${second.stderr}`);
    assert.strictEqual(second.payload.verdict, 'published', 'the driver resolved the ledger conflict');
    assert.strictEqual(fs.existsSync(sentinelB), true, 'B\'s merge driver ran');
    assert.strictEqual(pmkTmp.runOk(world.origin, ['show', `main:${LEDGER}`]).trim(), 'merged');
  });
});

// --- three clones publishing concurrently ---------------------------------------------------

S.describe('concurrent sync', () => {
  const ROUNDS = 5;

  // The causal barrier the rest of this file already uses (parts/01-mk-tmp.js#runnerIdle, "no live
  // landing runner holds this clone's lease"), which this case was missing: a round must not enqueue
  // while the previous round's detached runner is still alive. `land sync` enqueues its job and then
  // defers to a lease holder it can still read; if that runner exits before taking the job, the sync
  // waits out lib/landing/sync-cli.js#waitForSyncJob — 120 s orphan grace with no runner at all, or a
  // poll loop while the record still looks live — and exits 0 with `verdict: "gate_failed"` and the
  // job left `queued`. A runner releases its lease within ~0.5 s of its last job (measured), so the
  // barrier costs about nothing, and it removes the window in which five rounds of contention stack
  // orphaned jobs on top of each other.
  async function leaseFree(clones, where) {
    for (const [, repo] of clones) {
      await pmkTmp.waitUntil(() => pmkTmp.runnerIdle(repo), 60000, `the landing runner to release its lease before ${where}`);
    }
  }

  S.test('3 clones × 5 rounds: every landed commit reaches origin exactly once', async () => {
    const world = pmkTmp.mkWorld({ clones: ['a', 'b', 'c'], landing: { batch: { max: 1, waitSeconds: 0 } } });
    const clones = [['a', world.a], ['b', world.b], ['c', world.c]];

    for (let round = 0; round < ROUNDS; round += 1) {
      await leaseFree(clones, `round ${round}`);
      for (const [name, repo] of clones) {
        pmkTmp.commitFile(repo, `round-${round}-${name}.txt`, `${name} round ${round}\n`, `${name}: round ${round}`);
      }
      const results = await Promise.all(clones.map(([, repo]) => pmkTmp.syncAsync(repo)));
      for (let index = 0; index < results.length; index += 1) {
        const result = results[index];
        assert.notStrictEqual(result.code, null, `clone ${clones[index][0]} did not finish: ${result.err}`);
      }
    }
    // Settle: every clone syncs until all three are level with origin SIMULTANEOUSLY — a per-clone
    // loop would let the last clone's push move origin out from under the first.
    let tip = null;
    let converged = false;
    for (let pass = 0; pass < 8 && !converged; pass += 1) {
      await leaseFree(clones, `settle pass ${pass}`);
      for (const [, repo] of clones) pmkTmp.sync(repo);
      tip = pmkTmp.originTip(world);
      converged = clones.every(([, repo]) => pmkTmp.runOk(repo, ['rev-parse', 'main']).trim() === tip);
    }
    for (const [name, repo] of clones) {
      assert.strictEqual(pmkTmp.runOk(repo, ['rev-parse', 'main']).trim(), tip, `clone ${name} must end level with origin`);
    }
    const shas = pmkTmp.runOk(world.origin, ['rev-list', 'main']).split('\n').map((line) => line.trim()).filter(Boolean);
    assert.strictEqual(new Set(shas).size, shas.length, 'no commit is reachable twice');
    for (let round = 0; round < ROUNDS; round += 1) {
      for (const [name] of clones) {
        const file = `round-${round}-${name}.txt`;
        const count = pmkTmp.runOk(world.origin, ['rev-list', '--count', 'main', '--', file]).trim();
        assert.strictEqual(count, '1', `${file} must appear exactly once on origin (got ${count})`);
        assert.strictEqual(pmkTmp.runOk(world.origin, ['show', `main:${file}`]).trim(), `${name} round ${round}`);
      }
    }
    // Every push was a fast-forward: the reflog recorded no forced update.
    const reflog = pmkTmp.runOk(world.origin, ['reflog', 'show', 'main']);
    assert.doesNotMatch(reflog, /forced-update/, 'no push was ever forced');
  });
});

// --- The origin doctor checks and the `origin` status field ---------------------------------

S.describe('land doctor origin checks', () => {
  function doctor(repo) {
    const res = pmkTmp.land(repo, ['doctor', '--json']);
    return { ...res, payload: res.payload };
  }

  S.test('a configured repository reports all five checks; a healthy one exits 0', () => {
    const world = pmkTmp.mkWorld();

    // Fresh clone: no gate hooks, no ref guard, but the remote is reachable and push auth works.
    const bare = doctor(world.b);
    assert.strictEqual(bare.payload.contract, 1);
    assert.strictEqual(bare.payload.origin.configured, true);
    const checks = bare.payload.origin.checks;
    // The box-local `integrator-machine` check joined the origin contract, so a
    // configured repo now reports FIVE findings, not four.
    assert.deepStrictEqual(Object.keys(checks).sort(), ['guard', 'hooks', 'integrator-machine', 'push-auth', 'remote']);
    assert.strictEqual(checks.remote.ok, true, checks.remote.detail);
    assert.strictEqual(checks['push-auth'].ok, true, checks['push-auth'].detail);
    assert.strictEqual(checks.hooks.ok, false, 'a bare clone has no pre-commit/commit-msg hooks');
    assert.strictEqual(checks.guard.ok, false, 'a bare clone has no reference-transaction fence');
    assert.strictEqual(bare.code, 1, 'two failed checks are two problems');

    // Install both fences exactly as the repo's own installer does …
    for (const hook of ['pre-commit', 'commit-msg']) {
      pmkTmp.write(world.b, `.git/hooks/${hook}`, '#!/bin/sh\nexit 0\n');
      fs.chmodSync(path.join(world.b, '.git', 'hooks', hook), 0o755);
    }
    const installed = pmkTmp.land(world.b, ['guard', 'install']);
    assert.strictEqual(installed.code, 0, `${installed.stdout}${installed.stderr}`);

    // … and the same repository is healthy.
    const healthy = doctor(world.b);
    assert.strictEqual(healthy.payload.problems, 0, JSON.stringify(healthy.payload.origin.checks));
    assert.strictEqual(healthy.code, 0);
    assert.deepStrictEqual(
      Object.fromEntries(Object.entries(healthy.payload.origin.checks).map(([name, state]) => [name, state.ok])),
      { hooks: true, guard: true, remote: true, 'push-auth': true, 'integrator-machine': true },
    );

    // The human form carries the same findings as prose (`--json` is the machine form of
    // the same report, never a second, divergent one).
    const prose = pmkTmp.land(world.b, ['doctor']);
    for (const name of ['hooks', 'guard', 'remote', 'push-auth']) {
      assert.match(prose.stdout, new RegExp(`^origin ${name}: ok$`, 'm'), prose.stdout);
    }
    // The integrator-machine check is the one ok line that carries its detail (showOkDetail), so
    // a box that is not a pool mirror says so on the ok line rather than a bare "ok".
    assert.match(prose.stdout, /^origin integrator-machine: ok \(not a pool mirror\)$/m, prose.stdout);
  });

  S.test('a repository with no publish block reports no origin checks at all', () => {
    const world = pmkTmp.mkWorld();
    const raw = JSON.parse(fs.readFileSync(path.join(world.b, '.ctm.json'), 'utf8'));
    delete raw.landing.publish;
    pmkTmp.write(world.b, '.ctm.json', `${JSON.stringify(raw, null, 2)}\n`);
    pmkTmp.runOk(world.b, ['add', '-A']);
    pmkTmp.runOk(world.b, ['commit', '-qm', 'no publish']);

    const res = doctor(world.b);
    assert.strictEqual(res.payload.origin.configured, false);
    assert.strictEqual(res.payload.origin.checks, null, 'nothing is reported where nothing was asked for');
    assert.strictEqual(res.payload.problems, 0, 'the missing publish block is not itself a doctor problem');
    assert.strictEqual(res.code, 0);
  });

  S.test('a push that cannot authenticate is FAILED, never a prompt', () => {
    const world = pmkTmp.mkWorld();
    pmkTmp.runOk(world.b, ['remote', 'set-url', 'origin', path.join(world.dir, 'no-such-origin.git')]);
    const res = doctor(world.b);
    assert.strictEqual(res.payload.origin.checks['push-auth'].ok, false);
    assert.match(String(res.payload.origin.checks['push-auth'].detail), /\S/, 'the failure is reported, not swallowed');
  });

  S.test('a main that is behind or diverged from origin still proves push auth', () => {
    const world = pmkTmp.mkWorld();
    pmkTmp.commitFile(world.seed, 'origin-only.txt', 'o\n', 'origin moves');
    pmkTmp.runOk(world.seed, ['push', '-q', 'origin', 'main']);
    const behind = doctor(world.b).payload.origin.checks['push-auth'];
    assert.strictEqual(behind.ok, true, behind.detail);
    assert.match(behind.detail, /not a fast-forward/);

    pmkTmp.commitFile(world.b, 'local-only.txt', 'l\n', 'local moves');
    const diverged = doctor(world.b).payload.origin.checks['push-auth'];
    assert.strictEqual(diverged.ok, true, diverged.detail);
    assert.match(diverged.detail, /land sync resolves it/);
  });

  S.test('land status --json carries the origin block', () => {
    const world = pmkTmp.mkWorld();
    const before = pmkTmp.land(world.b, ['status', '--json']);
    assert.ok(before.payload.origin, 'status always carries an origin block');
    assert.deepStrictEqual(Object.keys(before.payload.origin).sort(), ['ahead', 'behind', 'fetchedAt', 'lastSync']);
    assert.strictEqual(before.payload.origin.lastSync, null, 'no sync has run in this clone yet');
    assert.strictEqual(before.payload.origin.ahead, 0);
    assert.strictEqual(before.payload.origin.behind, 0);

    pmkTmp.commitFile(world.a, 'a.txt', 'from a\n', 'a: one');
    pmkTmp.sync(world.a);
    const res = pmkTmp.sync(world.b);
    assert.strictEqual(res.payload.verdict, 'pulled');

    const after = pmkTmp.land(world.b, ['status', '--json']);
    assert.strictEqual(after.payload.origin.ahead, 0);
    assert.strictEqual(after.payload.origin.behind, 0);
    assert.strictEqual(after.payload.origin.lastSync.verdict, 'pulled');
    assert.match(after.payload.origin.lastSync.at, /^\d{4}-\d{2}-\d{2}T/);
    assert.match(after.payload.origin.fetchedAt, /^\d{4}-\d{2}-\d{2}T/);

    // Every verdict is also one `event:'sync'` metrics row, so publish history outlives lastSync.
    const common = require('child_process').execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: world.b, encoding: 'utf8' }).trim();
    const metricsDir = path.join(common, 'landing', 'metrics');
    const rows = fs.readdirSync(metricsDir).flatMap((f) => fs.readFileSync(path.join(metricsDir, f), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)));
    const syncRows = rows.filter((r) => r.event === 'sync');
    assert.deepStrictEqual(syncRows.map((r) => r.verdict), ['pulled']);
    assert.strictEqual(syncRows[0].contract, 2);
  });
});

S.describe('land resolve', () => {
  S.test('a resolved conflict lands through the FAST gate and the landing publishes it', async () => {
    const world = pmkTmp.mkWorld();
    const { jobId } = pmkTmp.blockedSyncJob(world);
    // The fixture's own blocked sync job is on disk; the landing's fast-forward publish adds none of its own.
    const syncJobsBefore = pmkTmp.syncJobs(world.b).map((entry) => entry.id).sort();

    const { dir, branch, merged } = pmkTmp.resolverWorktree(world, world.b, 'resolver');
    assert.notStrictEqual(merged.status, 0, 'the two sides really do conflict');
    pmkTmp.write(dir, 'count.txt', 'from a\nfrom b\n');
    pmkTmp.runOk(dir, ['add', 'count.txt']);
    pmkTmp.runOk(dir, ['commit', '-qm', 'resolve the conflict']);

    const resolveSha = pmkTmp.runOk(dir, ['rev-parse', 'HEAD']).trim();
    const fastBefore = pmkTmp.fastGateRuns(world);
    const commitBefore = pmkTmp.gateRuns(world);

    const resolved = pmkTmp.land(world.b, ['resolve', jobId, '--worktree', dir, '--wait', '--json']);
    assert.strictEqual(resolved.code, 0, `${resolved.stdout}\n${resolved.stderr}`);
    assert.deepStrictEqual(
      Object.keys(resolved.payload).sort(),
      ['gateLane', 'jobId', 'resolves', 'verdict'],
      'the --json payload is exactly these keys',
    );
    assert.strictEqual(resolved.payload.verdict, 'landed');
    assert.strictEqual(resolved.payload.resolves, jobId);
    assert.strictEqual(resolved.payload.gateLane, 'fast');

    const job = pmkTmp.jobs(world.b).find((entry) => entry.id === resolved.payload.jobId);
    assert.ok(job, 'the resolve job is on disk');
    assert.strictEqual(job.kind, 'resolve');
    assert.strictEqual(job.gateLane, 'fast');
    assert.strictEqual(job.resolves, jobId);
    assert.strictEqual(job.branch, branch);

    // The FAST gate ran, the commit gate did not.
    assert.strictEqual(pmkTmp.fastGateRuns(world), fastBefore + 1, 'the fast gate ran exactly once');
    assert.strictEqual(pmkTmp.gateRuns(world), commitBefore, 'the commit gate never ran for a resolved conflict');
    assert.match(pmkTmp.jobLog(world.b, job.id), /\[gate\] resolve-fast-gate: ok/, 'the job log names the fast gate');

    // The resolution is what main holds, and the revised rule is what puts it on
    // origin: the landing path publishes (fast-forward), not the verifier's fence advance.
    const localMain = pmkTmp.runOk(world.b, ['rev-parse', 'main']).trim();
    assert.strictEqual(pmkTmp.git(world.b, ['merge-base', '--is-ancestor', resolveSha, localMain]).status, 0, 'main carries the resolution');
    const resolvedJob = pmkTmp.jobs(world.b).find((entry) => entry.id === resolved.payload.jobId);
    assert.strictEqual(resolvedJob.publishIntent.publisher, 'landing', 'the landed resolve job names the landing as the one writer');
    assert.strictEqual(resolvedJob.publishIntent.tip, localMain, 'and the tip the landing published');
    assert.strictEqual(pmkTmp.originTip(world), localMain, 'origin/main catches up to the resolved local main without waiting on the fence');
    assert.deepStrictEqual(
      pmkTmp.syncJobs(world.b).map((entry) => entry.id).sort(), syncJobsBefore,
      'the resolution was a fast-forward, so no new publish train was enqueued',
    );

    // A later verifier PASS is now a RECORD only (`afterValidated`): origin is already at the resolved
    // main, so a follow-up `land sync` is a no-op, never a second writer.
    pmkTmp.runOk(world.b, ['update-ref', 'refs/landing/validated/main', localMain]);
    const syncRes = pmkTmp.sync(world.b);
    assert.strictEqual(syncRes.code, 0, `${syncRes.stdout}\n${syncRes.stderr}`);
    assert.strictEqual(pmkTmp.originTip(world), localMain, 'origin/main stays at the resolved local main');
  });

  S.test('a resolved gate failure keeps the FULL gate (gateLane "full")', async () => {
    const dir = pmkTmp.mkTmp('landing-resolve-full-');
    const flag = path.join(dir, 'gate-fail');
    const sentinel = path.join(dir, 'gate.log');
    const world = pmkTmp.mkWorld({
      dir,
      landing: {
        gates: [{ name: 'flaky-sentinel', run: `sh -c 'test -f ${flag} && exit 1; echo gate >> ${sentinel}'`, timeoutSeconds: 60 }],
      },
    });

    // a publishes its side; b's sync diverged but merges CLEANLY — it dies on the GATE, not on a
    // conflict (the second trigger).
    pmkTmp.commitFile(world.a, 'a.txt', 'from a\n', 'a: one');
    assert.strictEqual(pmkTmp.sync(world.a).payload.verdict, 'pushed');
    pmkTmp.commitFile(world.b, 'b.txt', 'from b\n', 'b: one');
    fs.writeFileSync(flag, '');
    const failed = pmkTmp.sync(world.b);
    assert.strictEqual(failed.payload.verdict, 'gate_failed', `${failed.stdout}\n${failed.stderr}`);
    const jobId = failed.payload.jobId;
    const syncJob = pmkTmp.jobs(world.b).find((entry) => entry.id === jobId);
    assert.strictEqual(syncJob.state, 'failed');

    // The merge is clean, so `git merge` itself writes the merge commit — the resolver has nothing to
    // decide, it only has to hand the queue a commit whose parents are exactly {job.base, job.tip}.
    fs.rmSync(flag, { force: true });
    const { dir: resolverDir, merged } = pmkTmp.resolverWorktree(world, world.b, 'resolver-full');
    assert.strictEqual(merged.status, 0, `the merge is clean: ${merged.stderr}`);

    const fastBefore = pmkTmp.fastGateRuns(world);
    const commitBefore = pmkTmp.gateRuns(world);
    const resolved = pmkTmp.land(world.b, ['resolve', jobId, '--worktree', resolverDir, '--wait', '--json']);
    assert.strictEqual(resolved.code, 0, `${resolved.stdout}\n${resolved.stderr}`);
    assert.strictEqual(resolved.payload.gateLane, 'full');
    assert.strictEqual(resolved.payload.verdict, 'landed');

    const job = pmkTmp.jobs(world.b).find((entry) => entry.id === resolved.payload.jobId);
    assert.strictEqual(job.kind, 'resolve');
    assert.strictEqual(job.gateLane, 'full');
    assert.strictEqual(pmkTmp.gateRuns(world), commitBefore + 1, 'the full gate ran for a resolved gate failure');
    assert.strictEqual(pmkTmp.fastGateRuns(world), fastBefore, 'the fast gate is never used for a resolved gate failure');
    assert.match(pmkTmp.jobLog(world.b, job.id), /\[gate\] flaky-sentinel: ok/);
  });

  S.test('every refusal is typed and writes no job file', async () => {
    const world = pmkTmp.mkWorld();
    const { jobId } = pmkTmp.blockedSyncJob(world);
    const store = pmkTmp.landingRoot(world.b);

    const refuse = (args, code) => {
      const jobsBefore = pmkTmp.jobCount(world.b);
      const res = pmkTmp.land(world.b, [...args, '--json']);
      assert.strictEqual(res.code, 1, `${args.join(' ')} -> ${res.code}\n${res.stdout}\n${res.stderr}`);
      assert.strictEqual(res.payload.error.code, code, `${args.join(' ')} -> ${JSON.stringify(res.payload)}`);
      assert.strictEqual(pmkTmp.jobCount(world.b), jobsBefore, `${args.join(' ')} wrote no job file`);
      return res;
    };

    // job_not_resolvable: an unknown id, a hand-written non-sync job, and a settled sync job.
    refuse(['resolve', 'nosuchjob0000000000', '--worktree', world.b], 'job_not_resolvable');
    fs.mkdirSync(path.join(store, 'jobs'), { recursive: true });
    fs.writeFileSync(
      path.join(store, 'jobs', 'ftestjob0000000001.json'),
      JSON.stringify({ contract: 1, id: 'ftestjob0000000001', kind: 'submit', state: 'queued' }),
    );
    refuse(['resolve', 'ftestjob0000000001', '--worktree', world.b], 'job_not_resolvable');

    // dirty_worktree: a tracked edit in --worktree.
    const dirty = pmkTmp.resolverWorktree(world, world.b, 'resolver-dirty');
    pmkTmp.write(dirty.dir, 'count.txt', 'half a resolution\n');
    refuse(['resolve', jobId, '--worktree', dirty.dir], 'dirty_worktree');

    // dirty_worktree: unmerged paths (the conflict left in the index) are the same refusal.
    refuse(['resolve', jobId, '--worktree', pmkTmp.resolverWorktree(world, world.b, 'resolver-unmerged').dir], 'dirty_worktree');

    // head_not_merge: a branch tip that is not the two-sided merge — here the plain main tip.
    fs.rmSync(path.join(store, 'jobs', 'ftestjob0000000001.json'), { force: true });
    refuse(['resolve', jobId, '--worktree', world.b], 'head_not_merge');

    // conflict_markers: the merge IS committed, but the conflicted file still carries markers.
    const marked = pmkTmp.resolverWorktree(world, world.b, 'resolver-marked');
    pmkTmp.write(marked.dir, 'count.txt', '<<<<<<< HEAD\nfrom b\n=======\nfrom a\n>>>>>>> origin/main\n');
    pmkTmp.runOk(marked.dir, ['add', 'count.txt']);
    pmkTmp.runOk(marked.dir, ['commit', '-qm', 'a "resolution" that is not one']);
    const markers = refuse(['resolve', jobId, '--worktree', marked.dir], 'conflict_markers');
    assert.match(markers.payload.error.message, /count\.txt:1/, 'the refusal names path:line');
  });

  S.test('the resolver lane is selected only when all three conditions hold', () => {
    const world = pmkTmp.mkWorld();
    const fastGate = path.join(S.CTM_ROOT, '..', '..', 'tools', 'resolve-fast-gate.sh');
    const laneCheck = (cwd, extra) => S.spawnSync('bash', [fastGate, '--lane-check'], {
      cwd, env: pmkTmp.landEnv(extra), encoding: 'utf8',
    }).status;

    // 1. an ordinary branch with no resolver record: not the lane.
    assert.notStrictEqual(laneCheck(world.b, { LAND_RESOLVE_LANE: '1' }), 0, 'the branch alone is not enough, and no env var can select the lane');

    // 2. the resolver branch, but no record yet.
    pmkTmp.runOk(world.b, ['checkout', '-q', '-b', 'sync/origin-000000000000', 'main']);
    assert.notStrictEqual(laneCheck(world.b), 0, 'the record is required');

    // 3. the record, but naming a different branch.
    const record = path.join(world.b, '.git', 'landing', 'resolver.json');
    fs.mkdirSync(path.dirname(record), { recursive: true });
    fs.writeFileSync(record, JSON.stringify({ contract: 1, current: { branch: 'sync/origin-ffffffffffff' } }));
    assert.notStrictEqual(laneCheck(world.b), 0, 'the record must name THIS branch');

    // 4. the record names this branch, but nothing is being merged.
    fs.writeFileSync(record, JSON.stringify({ contract: 1, current: { branch: 'sync/origin-000000000000' } }));
    assert.notStrictEqual(laneCheck(world.b), 0, 'a merge must be in progress');

    // 5. all three: the resolver branch, its own record, mid-merge.
    pmkTmp.commitFile(world.b, 'branch-side.txt', 'b\n', 'branch side');
    pmkTmp.runOk(world.b, ['checkout', '-q', '-b', 'main-side', 'main']);
    pmkTmp.commitFile(world.b, 'main-side.txt', 'm\n', 'main side');
    pmkTmp.runOk(world.b, ['checkout', '-q', 'sync/origin-000000000000']);
    pmkTmp.runOk(world.b, ['merge', '--no-commit', '--no-ff', 'main-side']);
    assert.strictEqual(laneCheck(world.b), 0, 'all three conditions hold');
    pmkTmp.runOk(world.b, ['merge', '--abort']);

    // 6. the same state, but the branch is not a sync/origin-* one.
    pmkTmp.runOk(world.b, ['checkout', '-q', 'main-side']);
    assert.notStrictEqual(laneCheck(world.b), 0, 'the branch name is part of the rule');
  });
});

// --- `land resolve <job> --claim`
// The command the `/fleet-sync` skill runs in the USER's session before it starts resolving, so CTM's
// follower does not open a second resolver for the same conflict. It runs no gate and submits nothing:
// it writes `owner: "session:<id>"` into the resolver record the follower's `decide()` reads.
//
// Driven through lib/landing/resolve-cli.js's own seam (its `configure()` handshake, which is what
// `bin/land.js` calls at load) rather than by spawning `bin/land.js`: the dispatcher's `FLAG_SPECS`
// entry for `resolve` is `{ bool: ['wait','json'], value: ['worktree'] }` and rejects an unknown
// `--claim` with `usage` before any of this code is reached. That one line is out of this work
// package's scope and must be widened to
//   resolve: { bool: ['wait', 'json', 'claim'], value: ['worktree', 'session'] },
// for the argv form to work; everything below is the real verb, the real job lookup, the real git
// context and the real resolver.json write.

S.resolveCli = require('../../../lib/landing/resolve-cli');
S.fleetResolver = require('../../../lib/fleet-resolver');
function advanceOriginAndRefuseRawFF(world) {
  const head = pmkTmp.runOk(world.b, ['rev-parse', 'HEAD']).trim();
  pmkTmp.commitFile(world.a, 'count.txt', 'incoming\n', 'incoming');
  const pushed = pmkTmp.sync(world.a);
  assert.strictEqual(pushed.code, 0, `origin advance failed: ${pushed.stderr}`);
  pmkTmp.runOk(world.b, ['fetch', 'origin']);
  const installed = pmkTmp.land(world.b, ['guard', 'install']);
  assert.strictEqual(installed.code, 0, `guard install failed: ${installed.stderr}`);
  const merge = pmkTmp.git(world.b, ['merge', '--ff-only', 'origin/main']);
  assert.notStrictEqual(merge.status, 0, 'raw fast-forward was not refused');
  return { head, merge };
}

S.test('a raw origin fast-forward is refused and points at land sync', () => {
  const world = pmkTmp.mkWorld({ landing: { guard: true } });
  const before = pmkTmp.gateRuns(world);
  const { head, merge } = advanceOriginAndRefuseRawFF(world);
  assert.match(merge.stderr, /node packages\/ctm\/bin\/land\.js sync --wait --json/);
  assert.strictEqual(pmkTmp.runOk(world.b, ['rev-parse', 'HEAD']).trim(), head);
  assert.strictEqual(pmkTmp.runOk(world.b, ['write-tree']).trim(),
    pmkTmp.runOk(world.b, ['rev-parse', 'origin/main^{tree}']).trim());
  assert.strictEqual(pmkTmp.runOk(world.b, ['diff']).trim(), '');

  const synced = pmkTmp.sync(world.b);
  assert.strictEqual(synced.code, 0, synced.stderr);
  assert.strictEqual(synced.payload.verdict, 'pulled');
  assert.strictEqual(pmkTmp.runOk(world.b, ['rev-parse', 'HEAD']).trim(),
    pmkTmp.runOk(world.b, ['rev-parse', 'origin/main']).trim());
  assert.strictEqual(pmkTmp.runOk(world.b, ['status', '--porcelain']).trim(), '');
  assert.strictEqual(pmkTmp.gateRuns(world), before);
});

S.test('land sync preserves staged and untracked local work after a refused fast-forward', () => {
  const world = pmkTmp.mkWorld({ landing: { guard: true } });
  const before = pmkTmp.gateRuns(world);
  advanceOriginAndRefuseRawFF(world);
  pmkTmp.write(world.b, 'mine.txt', 'mine\n');
  pmkTmp.runOk(world.b, ['add', 'mine.txt']);
  pmkTmp.write(world.b, 'notes.txt', 'notes\n');

  const synced = pmkTmp.sync(world.b);
  assert.strictEqual(synced.code, 0, synced.stderr);
  assert.strictEqual(synced.payload.verdict, 'pulled');
  assert.strictEqual(pmkTmp.runOk(world.b, ['show', ':mine.txt']), 'mine\n');
  assert.strictEqual(fs.readFileSync(path.join(world.b, 'mine.txt'), 'utf8'), 'mine\n');
  assert.strictEqual(fs.readFileSync(path.join(world.b, 'notes.txt'), 'utf8'), 'notes\n');
  const porcelain = pmkTmp.runOk(world.b, ['status', '--porcelain']);
  assert.match(porcelain, /^A {2}mine\.txt$/m);
  assert.match(porcelain, /^\?\? notes\.txt$/m);
  assert.strictEqual(pmkTmp.runOk(world.b, ['rev-parse', 'HEAD']).trim(),
    pmkTmp.runOk(world.b, ['rev-parse', 'origin/main']).trim());
  assert.strictEqual(pmkTmp.gateRuns(world), before);
});

S.test('a staged edit to the target file refuses the sync as target_dirty', () => {
  const world = pmkTmp.mkWorld({ landing: { guard: true } });
  const gates = pmkTmp.gateRuns(world);
  advanceOriginAndRefuseRawFF(world);
  pmkTmp.write(world.b, 'count.txt', 'my staged edit\n');
  pmkTmp.runOk(world.b, ['add', 'count.txt']);
  const head = pmkTmp.runOk(world.b, ['rev-parse', 'HEAD']).trim();
  const indexTree = pmkTmp.runOk(world.b, ['write-tree']).trim();

  const human = pmkTmp.land(world.b, ['sync']);
  assert.notStrictEqual(human.code, 0, 'dirty sync unexpectedly succeeded');
  assert.match(human.stdout + human.stderr, /count\.txt/);
  assert.match(human.stdout + human.stderr, /preserve/i);
  assert.strictEqual(pmkTmp.runOk(world.b, ['rev-parse', 'HEAD']).trim(), head);
  assert.strictEqual(pmkTmp.runOk(world.b, ['write-tree']).trim(), indexTree);
  assert.strictEqual(pmkTmp.runOk(world.b, ['show', ':count.txt']), 'my staged edit\n');
  assert.strictEqual(fs.readFileSync(path.join(world.b, 'count.txt'), 'utf8'), 'my staged edit\n');
  assert.strictEqual(pmkTmp.syncState(world.b).lastSync.error.code, 'target_dirty');

  pmkTmp.write(world.b, 'count.txt', 'incoming\n');
  pmkTmp.runOk(world.b, ['add', 'count.txt']);
  const ok = pmkTmp.sync(world.b);
  assert.strictEqual(ok.code, 0, ok.stderr);
  assert.strictEqual(pmkTmp.syncState(world.b).lastSync.error, null);
  assert.strictEqual(pmkTmp.gateRuns(world), gates);
});

S.test('localSyncError bounds, filters and never mutates its payload', () => {
  const { localSyncError } = require('../../../lib/landing/sync-cli');
  const huge = `\u0000x${'\u0007'.repeat(3)}\u007f${'y'.repeat(4000)}`;
  const payload = { verdict: 'publish_failed', error: { code: 'target_dirty', message: huge } };
  const got = localSyncError(payload);
  assert.strictEqual(got.code, 'target_dirty');
  assert.ok(got.message.length <= 1024, `message not bounded: ${got.message.length}`);
  assert.ok(!/[\u0000-\u001f\u007f]/.test(got.message), 'control characters survived');
  assert.ok(!/ {2}/.test(got.message), 'control run was not collapsed to one space');
  assert.strictEqual(payload.error.message, huge, 'payload was mutated');
  assert.deepStrictEqual(localSyncError({ verdict: 'publish_failed', error: { code: 'landing_busy', message: 42 } }),
    { code: 'landing_busy', message: '' });
  assert.strictEqual(localSyncError({ verdict: 'publish_failed', error: { code: 'auth_failed', message: 'token=secret' } }), null);
  assert.strictEqual(localSyncError({ verdict: 'publish_failed', error: {} }), null);
  assert.strictEqual(localSyncError({ verdict: 'published', error: { code: 'target_dirty', message: 'stale' } }), null);
  assert.strictEqual(localSyncError(null), null);
  assert.strictEqual(localSyncError({ verdict: 'publish_failed' }), null);
});
