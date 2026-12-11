'use strict';
const S = require('../state');
const pownerMerge = require('../parts/01-owner-merge');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');


// The CLI half of an owner-directed DIRECT merge —
// `lib/landing/owner-merge.js` plus the two verbs `bin/land.js` adds for it.
//
// Everything runs on SCRATCH repositories under os.tmpdir(), with their own identity, the host's
// global/system git config switched off (tools/git-test-env.js) and tools/landing-ref-guard.sh installed
// by the real `land guard install` — the same fixture landing-ref-guard.test.js uses (that file is
// NOT edited by this one).
//
// Two seams are ALWAYS injected, so no case here can run a real gate or a real durable job:
//  * `startCheck` — durable-job starter;
//  * `runGate` — `bash tools/test-gate.sh --merged-tree` runner.
// The one exception to "no child git" is the guard itself, which is a child of the fixture `git`
// calls on purpose.

{ const __split_t = require('node:test'); S.test = __split_t.test; S.describe = __split_t.describe; S.after = __split_t.after; }




{ const __split_t = require('child_process'); S.spawnSync = __split_t.spawnSync; }

{ const __split_t = require('../../../../../tools/git-test-env'); S.sanitizedGitEnv = __split_t.sanitizedGitEnv; }
// "the guard launched no second record" is a wait, not a read — the launch is detached.
{ const __split_t = require('../../../../../tools/wait-for'); S.waitFor = __split_t.waitFor; }
{ const __split_t = require('../../../tests/helpers/detached-fixture-env'); S.detachedFixtureNodeOptions = __split_t.detachedFixtureNodeOptions; }
S.ownerMerge = require('../../../lib/landing/owner-merge');
{ const __split_t = require('../../../lib/landing/git'); S.commonDir = __split_t.commonDir; }
S.queue = require('../../../lib/landing/queue');
// The server-side facts reader the
// owner-merge door calls before it writes a receipt.
{ const __split_t = require('../../../lib/api/landing'); S.readOwnerMergeFacts = __split_t.readOwnerMergeFacts; }

// The layout is derived, never spelled (layout-literal-lint / repo-root-join-lint): the repo root
// comes from the layout table, the repo-root entry script from `binScript()`, a fixture bin dir's NAME
// from `binDirName()`, and this project's own CLI from its module specifier — the OSS export
// re-spells these directories, so a literal is a red test in the published tree.
{ const __split_t = require('../../../../../tools/lib-repo-layout.js'); S.REPO_ROOT = __split_t.REPO_ROOT; S.projectDirs = __split_t.projectDirs; }
{ const __split_t = require('@memda/shared/repo-root.js'); S.binScript = __split_t.binScript; S.binDirName = __split_t.binDirName; S.resolveAgentDir = __split_t.resolveAgentDir; }
S.LAND = S.__require.resolve('../bin/land.js');
// The derived-pin check's own table and the train helpers its probe worktree is asserted with.
{ const __split_t = require('../../../lib/landing/merge-pin-check'); S.PIN_CHECKS = __split_t.PIN_CHECKS; }
S.train = require('../../../lib/landing/train');
// The three directories the pins fixture has to write into, resolved — never spelled.
S.CTM_DIR = S.projectDirs().ctm;
S.MEMDA_DIR = path.relative(S.REPO_ROOT, S.resolveAgentDir(S.__dirname));
S.BIN_DIR = S.binDirName(S.__dirname);
S.INDEX_REL = [S.CTM_DIR, 'docs', 'INDEX.html'].join('/');

// A fixed clock: receipt expiry is part of the contract (RECEIPT_MAX_AGE_MS), and a case that used
// the wall clock would be a timing assertion.
S.NOW = Date.parse('2026-11-10T12:00:00.000Z');

S.IDENTITY = {
  GIT_AUTHOR_NAME: 'Owner Merge Test',
  GIT_AUTHOR_EMAIL: 'owner-merge-test@example.com',
  GIT_COMMITTER_NAME: 'Owner Merge Test',
  GIT_COMMITTER_EMAIL: 'owner-merge-test@example.com',
};

S.tmpDirs = [];

S.after(() => {
  // A fixture git (gc/pack-refs/fsmonitor) can still be writing under the dir as it is removed:
  // ENOTEMPTY is that race, so retry the removal.
  for (const dir of S.tmpDirs) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

// -------------------------------------------------------------------------------

S.describe('owner-directed direct merge: the merge itself', () => {
  S.test('a diverged branch becomes a merge commit carrying the merge message, one metrics row', async () => {
    const world = pownerMerge.mkWorld('odm-a-');
    pownerMerge.checkout(world.repo, 'side');
    const { id } = pownerMerge.attest(world.repo, { branch: 'side', tip: world.side });
    const startCheck = pownerMerge.stubStart('/tmp/odm-check-a');

    const result = await S.ownerMerge.runOwnerMerge({ cwd: world.repo, receiptId: id, now: S.NOW, startCheck });
    assert.strictEqual(result.exitCode, 0, JSON.stringify(result.payload));

    const merged = pownerMerge.tipOf(world.repo, 'main');
    assert.notStrictEqual(merged, world.main, 'main must have moved to the merge commit');
    assert.deepStrictEqual(
      pownerMerge.runOk(world.repo, ['rev-list', '--parents', '-n', '1', merged]).trim().split(' '),
      [merged, world.main, world.side],
      'the merge commit is a real two-parent merge of the old target and the branch tip',
    );
    assert.strictEqual(
      pownerMerge.runOk(world.repo, ['log', '-1', '--format=%B', merged]).replace(/\n+$/, ''),
      [
        'merge: side into main (owner-directed direct merge, landing gate skipped)',
        '',
        `Owner-Directed-Merge: ${id}`,
        'Owner-Session: sess-1',
      ].join('\n'),
    );

    const receipt = result.payload.receipt;
    assert.strictEqual(receipt.state, 'merged');
    assert.strictEqual(receipt.from, world.main);
    assert.strictEqual(receipt.to, merged);
    assert.strictEqual(receipt.shape, 'merge_commit');
    assert.ok(receipt.finished_at, 'a finished receipt carries finished_at');
    assert.strictEqual(receipt.contract, 1);

    const rows = pownerMerge.ownerMergeRows(world.repo);
    assert.strictEqual(rows.length, 1, 'exactly ONE owner_merge metrics row');
    assert.deepStrictEqual(rows[0], {
      contract: 2,
      event: 'owner_merge',
      receiptId: id,
      session: 'sess-1',
      branch: 'side',
      from: world.main,
      to: merged,
      shape: 'merge_commit',
      at: new Date(S.NOW).toISOString(),
    });
  });

  S.test('a branch the target already contains fast-forwards, with no new commit', async () => {
    const world = pownerMerge.mkWorld('odm-b-');
    pownerMerge.checkout(world.repo, 'fast');
    // The history the fast-forward should leave behind, counted BEFORE the run: the branch's own.
    const branchHistory = pownerMerge.runOk(world.repo, ['rev-list', '--count', world.fast]).trim();
    const { id } = pownerMerge.attest(world.repo, { branch: 'fast', tip: world.fast });

    const result = await S.ownerMerge.runOwnerMerge({ cwd: world.repo, receiptId: id, now: S.NOW, startCheck: pownerMerge.stubStart(null) });
    assert.strictEqual(result.exitCode, 0, JSON.stringify(result.payload));
    assert.strictEqual(pownerMerge.tipOf(world.repo, 'main'), world.fast, 'main fast-forwarded to the branch tip');
    assert.strictEqual(result.payload.receipt.shape, 'fast_forward');
    assert.strictEqual(result.payload.receipt.to, world.fast);
    assert.strictEqual(
      pownerMerge.runOk(world.repo, ['rev-list', '--count', 'main']).trim(),
      branchHistory,
      'a fast-forward creates no commit: main carries exactly the branch history',
    );
    // `already_contained` is the neighbouring shape: the branch tip IS the target tip.
    const second = await S.ownerMerge.runOwnerMerge({ cwd: world.repo, receiptId: id, now: S.NOW, startCheck: pownerMerge.stubStart(null) });
    assert.strictEqual(second.exitCode, 1);
    assert.strictEqual(second.payload.error, 'receipt_invalid', 'a finished receipt can never run twice');
  });

  S.test('a conflicting merge refuses with the file list and moves nothing', async () => {
    const world = pownerMerge.mkWorld('odm-c-');
    pownerMerge.checkout(world.repo, 'clash');
    const { id } = pownerMerge.attest(world.repo, { branch: 'clash', tip: world.clash });

    const result = await S.ownerMerge.runOwnerMerge({ cwd: world.repo, receiptId: id, now: S.NOW, startCheck: pownerMerge.stubStart(null) });
    assert.strictEqual(result.exitCode, 3, JSON.stringify(result.payload));
    assert.strictEqual(result.payload.ok, false);
    assert.strictEqual(result.payload.error, 'conflict');
    assert.deepStrictEqual(result.payload.files, ['shared.txt']);
    assert.strictEqual(pownerMerge.tipOf(world.repo, 'main'), world.main, 'nothing moved');

    const receipt = pownerMerge.receiptOf(world.repo, id);
    assert.strictEqual(receipt.state, 'refused');
    assert.strictEqual(receipt.error.code, 'conflict');
    assert.deepStrictEqual(receipt.error.files, ['shared.txt']);
    assert.strictEqual(receipt.to, null);
    assert.strictEqual(receipt.check, null, 'a refused merge has no check to run');
    assert.deepStrictEqual(pownerMerge.ownerMergeRows(world.repo), [], 'a refusal is not an owner_merge event');
  });

  S.test('the target moving between build and move is cas_lost, and nothing is written to main', async () => {
    const world = pownerMerge.mkWorld('odm-d-');
    pownerMerge.checkout(world.repo, 'side');
    const { id } = pownerMerge.attest(world.repo, { branch: 'side', tip: world.side });
    // The concurrent landing: a real fast-forward of refs/heads/main under the guard's manual path.
    // `LAND_MANUAL_RECORD=0` is what makes this the RACE fixture rather than a second
    // subject: the rule would otherwise demand a reason for a move this test only wants to happen, and the
    // record would launch a detached child against a scratch repo. Today's behaviour, byte for byte.
    const raced = pownerMerge.ownerMergeWithRacedTarget(() => {
      pownerMerge.runOk(world.repo, ['update-ref', 'refs/heads/main', world.race, world.main], {
        LAND_ALLOW_MANUAL: '1',
        LAND_MANUAL_RECORD: '0',
      });
    });
    try {
      const result = await raced.runOwnerMerge({ cwd: world.repo, receiptId: id, now: S.NOW, startCheck: pownerMerge.stubStart(null) });
      assert.strictEqual(result.exitCode, 1, JSON.stringify(result.payload));
      assert.strictEqual(result.payload.ok, false);
      assert.strictEqual(result.payload.error, 'cas_lost');
      // "main unmoved" by THIS merge: the target stands on the concurrent commit, never on the merge
      // commit this run built.
      assert.strictEqual(pownerMerge.tipOf(world.repo, 'main'), world.race);

      const receipt = pownerMerge.receiptOf(world.repo, id);
      assert.strictEqual(receipt.state, 'cas_lost');
      assert.strictEqual(receipt.error.code, 'cas_lost');
      assert.strictEqual(receipt.to, null);
      assert.deepStrictEqual(pownerMerge.ownerMergeRows(world.repo), [], 'a lost compare-and-swap appends no event row');
    } finally {
      delete S.__require.cache[S.__require.resolve('../lib/landing/owner-merge')];
    }
  });

  S.test('a queued job the new target contains is settled as landed, another stays queued', async () => {
    const world = pownerMerge.mkWorld('odm-e-');
    pownerMerge.checkout(world.repo, 'side');
    const mine = pownerMerge.seedJob(world.repo, { id: S.queue.newJobId(), branch: 'side', tip: world.side });
    const other = pownerMerge.seedJob(world.repo, { id: S.queue.newJobId(), branch: 'fast', tip: world.fast });
    const { id } = pownerMerge.attest(world.repo, { branch: 'side', tip: world.side });

    const result = await S.ownerMerge.runOwnerMerge({ cwd: world.repo, receiptId: id, now: S.NOW, startCheck: pownerMerge.stubStart(null) });
    assert.strictEqual(result.exitCode, 0, JSON.stringify(result.payload));
    assert.deepStrictEqual(result.payload.receipt.settledJobs, [mine]);

    const settled = pownerMerge.jobState(world.repo, mine);
    assert.strictEqual(settled.state, 'landed');
    assert.deepStrictEqual(settled.landedBy, { kind: 'owner_merge', receiptId: id });
    assert.strictEqual(settled.verdict, null);
    assert.ok(settled.timestamps.landed, 'the landed transition is timestamped');

    const untouched = pownerMerge.jobState(world.repo, other);
    assert.strictEqual(untouched.state, 'queued', 'a job whose tip is NOT in the new target is left alone');
    assert.strictEqual(untouched.landedBy, undefined);
    assert.deepStrictEqual(S.queue.readQueue(path.join(S.commonDir(world.repo), 'landing')).order, [other]);
  });

  S.test('stale, un-attested and wrong-branch receipts are all receipt_invalid, and nothing moves', async () => {
    const world = pownerMerge.mkWorld('odm-f-');
    pownerMerge.checkout(world.repo, 'side');
    const expired = S.ownerMerge.createReceipt({
      common: S.commonDir(world.repo),
      session: 'sess-1',
      quote: 'merge that branch',
      branch: 'side',
      tip: world.side,
      target: 'main',
      now: S.NOW - S.ownerMerge.RECEIPT_MAX_AGE_MS - 1,
    });
    const notAttested = pownerMerge.attest(world.repo, { branch: 'side', tip: world.side });
    S.ownerMerge.writeReceipt(S.commonDir(world.repo), { ...notAttested.receipt, state: 'merged' });
    const wrongBranch = pownerMerge.attest(world.repo, { branch: 'fast', tip: world.fast });

    const cases = [
      { receipt: expired, reason: 'expired', readable: true },
      { receipt: notAttested, reason: 'state', readable: true },
      { receipt: wrongBranch, reason: 'branch', readable: true },
      { receipt: { id: 'om-does-not-exist' }, reason: 'missing', readable: false },
    ];
    for (const entry of cases) {
      const result = await S.ownerMerge.runOwnerMerge({ cwd: world.repo, receiptId: entry.receipt.id, now: S.NOW, startCheck: pownerMerge.stubStart(null) });
      assert.strictEqual(result.exitCode, 1, `${entry.reason}: exit 1`);
      assert.strictEqual(result.payload.error, 'receipt_invalid', `${entry.reason}: typed refusal`);
      assert.strictEqual(result.payload.reason, entry.reason);
      assert.strictEqual(result.payload.receipt === null, !entry.readable, `${entry.reason}: receipt echo`);
      assert.strictEqual(result.payload.files, null);
    }
    assert.strictEqual(pownerMerge.tipOf(world.repo, 'main'), world.main, 'nothing moved');
    assert.deepStrictEqual(pownerMerge.ownerMergeRows(world.repo), []);
    // ... and the attested-but-expired receipt is still on disk in its own state: a refusal never
    // rewrites somebody else's record.
    assert.strictEqual(pownerMerge.receiptOf(world.repo, expired.id).state, 'attested');
  });

  S.test('land status --json lists the receipt under ownerMerges and flags a red main after it', async () => {
    const world = pownerMerge.mkWorld('odm-g-');
    pownerMerge.checkout(world.repo, 'side');
    const { id } = pownerMerge.attest(world.repo, { branch: 'side', tip: world.side });
    const merged = await S.ownerMerge.runOwnerMerge({ cwd: world.repo, receiptId: id, now: S.NOW, startCheck: pownerMerge.stubStart('/tmp/odm-check-g') });
    assert.strictEqual(merged.exitCode, 0, JSON.stringify(merged.payload));

    // The deferred check fails, and the target still stands on the merge commit.
    const failed = await S.ownerMerge.runMergeCheck({
      cwd: world.repo,
      receiptId: id,
      now: S.NOW,
      runGate: async () => ({ exitCode: 1, output: '[test-gate] FAIL  release-contracts\n' }),
    });
    assert.strictEqual(failed.exitCode, 1);

    const res = pownerMerge.runLand(world.repo, ['status', '--json', '--repo', world.repo]);
    assert.strictEqual(res.status, 0, res.stderr);
    const payload = JSON.parse(res.stdout);
    assert.ok(Array.isArray(payload.ownerMerges), 'ownerMerges rides on the status payload');
    assert.strictEqual(payload.ownerMerges.length, 1);
    assert.strictEqual(payload.ownerMerges[0].id, id);
    assert.strictEqual(payload.ownerMerges[0].state, 'merged');
    assert.strictEqual(payload.ownerMerges[0].check.state, 'fail');
    assert.strictEqual(payload.main_red_after_owner_merge, true);

    const text = pownerMerge.runLand(world.repo, ['status', '--repo', world.repo]);
    assert.strictEqual(text.status, 0, text.stderr);
    assert.match(text.stdout, new RegExp(`owner merge ${id}: merged side -> ${merged.payload.receipt.to.slice(0, 12)} check fail`));
  });
});

// The CHECKED-OUT target ------------------------------------------
//
// The incident this block exists for: the target REF moved while the checkout that has the target
// branch checked out (the repository root here, the main worktree in production) kept its old index
// and files. Every case below keeps `main` checked out at the fixture root and runs the merge from a
// LINKED checkout of the merged branch, so the mover has to update a real checkout, not just a ref.

S.describe('owner-directed direct merge: the checked-out target advances ref, index and files', () => {
  S.test('a clean fast-forward moves the checked-out target ref, its index and its tracked files', async () => {
    const world = pownerMerge.mkWorld('odm-7a-ff-');
    const src = pownerMerge.linkedCheckout(world.repo, 'odm-7a-ff-src-', 'fast');
    const srcBefore = pownerMerge.checkoutState(src, { refs: ['refs/heads/fast'], files: ['fast.txt'] });
    const { id } = pownerMerge.attest(world.repo, { branch: 'fast', tip: world.fast });
    const startCheck = pownerMerge.stubStart(null);

    const result = await S.ownerMerge.runOwnerMerge({ cwd: src, receiptId: id, now: S.NOW, startCheck });
    assert.strictEqual(result.exitCode, 0, JSON.stringify(result.payload));
    assert.strictEqual(result.payload.receipt.shape, 'fast_forward');

    // The REF moved ...
    assert.strictEqual(pownerMerge.tipOf(world.repo, 'main'), world.fast);
    // ... and the CHECKOUT followed it: HEAD, index (clean status) and the tracked files are the
    // fast-forwarded tree, so nothing is left staged against the old commit.
    const target = pownerMerge.checkoutState(world.repo, { refs: ['refs/heads/main'], files: ['fast.txt', 'shared.txt'] });
    assert.strictEqual(target.head, world.fast, 'the checkout HEAD is the new tip');
    assert.strictEqual(target.status, '', 'the checkout is clean at the new tip');
    assert.match(target.index, /fast\.txt$/m, 'the merged path is in the checkout index');
    assert.strictEqual(pownerMerge.indexBlobOf(world.repo, 'fast.txt'), pownerMerge.tipOf(world.repo, 'HEAD:fast.txt'), 'the index entry is the NEW HEAD blob, read from the index itself');
    assert.strictEqual(target.files[0], 'fast\n', 'the merged file is on disk');
    assert.strictEqual(target.files[1], 'main\n');

    // The SOURCE checkout is untouched: same ref, same HEAD, same index, same files.
    assert.deepStrictEqual(pownerMerge.checkoutState(src, { refs: ['refs/heads/fast'], files: ['fast.txt'] }), srcBefore);
    assert.strictEqual(startCheck.calls.length, 1, 'the merge still starts its deferred check');
  });

  S.test('a diverged merge moves the checked-out target to the merge commit, tree and all', async () => {
    const world = pownerMerge.mkWorld('odm-7a-merge-');
    const src = pownerMerge.linkedCheckout(world.repo, 'odm-7a-merge-src-', 'side');
    const srcBefore = pownerMerge.checkoutState(src, { refs: ['refs/heads/side'], files: ['side.txt'] });
    const { id } = pownerMerge.attest(world.repo, { branch: 'side', tip: world.side });

    const result = await S.ownerMerge.runOwnerMerge({ cwd: src, receiptId: id, now: S.NOW, startCheck: pownerMerge.stubStart(null) });
    assert.strictEqual(result.exitCode, 0, JSON.stringify(result.payload));
    assert.strictEqual(result.payload.receipt.shape, 'merge_commit');

    const merged = pownerMerge.tipOf(world.repo, 'main');
    assert.deepStrictEqual(
      pownerMerge.runOk(world.repo, ['rev-list', '--parents', '-n', '1', merged]).trim().split(' '),
      [merged, world.main, world.side],
      'the target is a real two-parent merge of the old target and the branch tip',
    );
    const target = pownerMerge.checkoutState(world.repo, { refs: ['refs/heads/main'], files: ['side.txt', 'shared.txt'] });
    assert.strictEqual(target.head, merged, 'the checkout HEAD is the merge commit');
    assert.strictEqual(target.status, '', 'the checkout is clean at the merge commit');
    assert.strictEqual(pownerMerge.indexBlobOf(world.repo, 'side.txt'), pownerMerge.tipOf(world.repo, 'HEAD:side.txt'), 'the index entry is the merge commit blob, read from the index itself');
    assert.strictEqual(target.files[0], 'side\n', 'the merged-in file is on disk');
    assert.strictEqual(target.files[1], 'main\n', 'the target side of the merge is what stayed');

    assert.deepStrictEqual(pownerMerge.checkoutState(src, { refs: ['refs/heads/side'], files: ['side.txt'] }), srcBefore);
  });

  S.test('overlapping dirt in the checked-out target refuses target_dirty and preserves both checkouts', async () => {
    const world = pownerMerge.mkWorld('odm-7b-');
    // A branch whose fast-forward REWRITES shared.txt, so a local edit to it overlaps the move.
    const ffshare = pownerMerge.branchAdvancingShared(world, 'ffshare');
    const src = pownerMerge.linkedCheckout(world.repo, 'odm-7b-src-', 'ffshare');
    // The owner's uncommitted edit to a path the fast-forward would overwrite.
    pownerMerge.writeFile(path.join(world.repo, 'shared.txt'), 'owner edit\n');
    const targetBefore = pownerMerge.checkoutState(world.repo, { refs: ['refs/heads/main'], files: ['shared.txt'] });
    const srcBefore = pownerMerge.checkoutState(src, { refs: ['refs/heads/ffshare'], files: ['shared.txt'] });
    // A job the new target WOULD have contained: a refusal must leave it queued.
    const job = pownerMerge.seedJob(world.repo, { id: S.queue.newJobId(), branch: 'ffshare', tip: ffshare });
    const { id } = pownerMerge.attest(world.repo, { branch: 'ffshare', tip: ffshare });
    const startCheck = pownerMerge.stubStart(null);

    const result = await S.ownerMerge.runOwnerMerge({ cwd: src, receiptId: id, now: S.NOW, startCheck });
    assert.strictEqual(result.exitCode, 1, JSON.stringify(result.payload));
    assert.strictEqual(result.payload.ok, false);
    assert.strictEqual(result.payload.error, 'target_dirty');
    assert.deepStrictEqual(result.payload.files, ['shared.txt'], 'the refusal names the paths git reported');

    const receipt = pownerMerge.receiptOf(world.repo, id);
    assert.strictEqual(receipt.state, 'refused');
    assert.strictEqual(receipt.from, world.main);
    assert.strictEqual(receipt.to, null);
    assert.strictEqual(receipt.shape, 'fast_forward', 'the shape is what the run computed, not a new one');
    assert.strictEqual(receipt.finished_at, new Date(S.NOW).toISOString(), 'the refusal is stamped on the fixed clock');
    assert.strictEqual(receipt.error.code, 'target_dirty');
    assert.deepStrictEqual(receipt.error.files, ['shared.txt']);
    assert.strictEqual(receipt.check, null, 'a refusal starts no deferred check');
    assert.deepStrictEqual(receipt.settledJobs, [], 'a refusal settles nothing');

    assert.deepStrictEqual(pownerMerge.checkoutState(world.repo, { refs: ['refs/heads/main'], files: ['shared.txt'] }), targetBefore, 'the target ref, index, status and files are exactly where they were');
    assert.deepStrictEqual(pownerMerge.checkoutState(src, { refs: ['refs/heads/ffshare'], files: ['shared.txt'] }), srcBefore, 'the source checkout is untouched');
    assert.deepStrictEqual(pownerMerge.ownerMergeRows(world.repo), [], 'a refusal is not an owner_merge event');
    assert.strictEqual(pownerMerge.jobState(world.repo, job).state, 'queued', 'nothing was settled: the target never moved');
    assert.strictEqual(startCheck.calls.length, 0, 'a refusal never starts a durable check job');
  });

  S.test('a STAGED overlapping edit refuses the same way and leaves the staged index alone', async () => {
    const world = pownerMerge.mkWorld('odm-7b-staged-');
    const ffshare = pownerMerge.branchAdvancingShared(world, 'ffshare2');
    const src = pownerMerge.linkedCheckout(world.repo, 'odm-7b-staged-src-', 'ffshare2');
    pownerMerge.writeFile(path.join(world.repo, 'shared.txt'), 'staged owner edit\n');
    pownerMerge.runOk(world.repo, ['add', 'shared.txt']);
    const targetBefore = pownerMerge.checkoutState(world.repo, { refs: ['refs/heads/main'], files: ['shared.txt'] });
    const srcBefore = pownerMerge.checkoutState(src, { refs: ['refs/heads/ffshare2'], files: ['shared.txt'] });
    const { id } = pownerMerge.attest(world.repo, { branch: 'ffshare2', tip: ffshare });
    const startCheck = pownerMerge.stubStart(null);

    const result = await S.ownerMerge.runOwnerMerge({ cwd: src, receiptId: id, now: S.NOW, startCheck });
    assert.strictEqual(result.exitCode, 1, JSON.stringify(result.payload));
    assert.strictEqual(result.payload.error, 'target_dirty');
    assert.deepStrictEqual(result.payload.files, ['shared.txt']);
    const receipt = pownerMerge.receiptOf(world.repo, id);
    assert.strictEqual(receipt.state, 'refused');
    assert.strictEqual(receipt.check, null, 'a staged refusal starts no deferred check either');
    assert.deepStrictEqual(receipt.settledJobs, []);
    assert.strictEqual(startCheck.calls.length, 0);
    assert.deepStrictEqual(pownerMerge.ownerMergeRows(world.repo), []);
    assert.deepStrictEqual(pownerMerge.checkoutState(world.repo, { refs: ['refs/heads/main'], files: ['shared.txt'] }), targetBefore, 'the staged index and the file are byte-for-byte unchanged');
    assert.deepStrictEqual(pownerMerge.checkoutState(src, { refs: ['refs/heads/ffshare2'], files: ['shared.txt'] }), srcBefore, 'the source checkout is untouched');
    assert.match(targetBefore.status, /^M {2}shared\.txt$/m, 'the fixture really is a staged edit');
  });

  S.test('unrelated target dirt survives the move, and an already-contained no-op never heals it', async () => {
    const world = pownerMerge.mkWorld('odm-7c-');
    const src = pownerMerge.linkedCheckout(world.repo, 'odm-7c-src-', 'fast');
    // `main..fast` adds fast.txt and does not touch shared.txt, so this edit does NOT overlap the move.
    pownerMerge.writeFile(path.join(world.repo, 'shared.txt'), 'unrelated local edit\n');
    const { id } = pownerMerge.attest(world.repo, { branch: 'fast', tip: world.fast });

    const result = await S.ownerMerge.runOwnerMerge({ cwd: src, receiptId: id, now: S.NOW, startCheck: pownerMerge.stubStart(null) });
    assert.strictEqual(result.exitCode, 0, JSON.stringify(result.payload));
    assert.strictEqual(pownerMerge.tipOf(world.repo, 'main'), world.fast);
    const moved = pownerMerge.checkoutState(world.repo, { refs: ['refs/heads/main'], files: ['fast.txt', 'shared.txt'] });
    assert.strictEqual(moved.head, world.fast, 'the checkout moved with the ref');
    assert.strictEqual(moved.status, 'M shared.txt', 'the owner edit is still the only dirt');
    // ... and it is still UNSTAGED: the porcelain's first column is a space, so the index still
    // matches HEAD and the edit lives only in the worktree (the raw read, because checkoutState trims).
    assert.strictEqual(pownerMerge.runOk(world.repo, ['status', '--porcelain']), ' M shared.txt\n');
    assert.strictEqual(moved.files[0], 'fast\n', 'the merged file arrived');
    assert.strictEqual(moved.files[1], 'unrelated local edit\n', 'the owner edit survived the move');

    // The neighbouring no-op: a branch whose tip IS the target tip moves nothing, and an older index
    // is never quietly healed by it. To make that a PROOF rather than a claim, the fixture's target
    // index is first put back to world.main's older tree while refs/heads/main stays on world.fast —
    // fixture plumbing only (`read-tree` writes the SCRATCH repository's index; it touches no ref, no
    // file and no live checkout).
    pownerMerge.runOk(world.repo, ['branch', 'same', world.fast]);
    const sameSrc = pownerMerge.linkedCheckout(world.repo, 'odm-7c-same-src-', 'same');
    pownerMerge.runOk(world.repo, ['read-tree', world.main]);
    assert.strictEqual(pownerMerge.runGit(world.repo, ['diff-index', '--cached', '--quiet', 'HEAD']).status, 1, 'the fixture index is genuinely BEHIND its own HEAD');
    assert.strictEqual(pownerMerge.runOk(world.repo, ['ls-files', '-s', '--', 'fast.txt']), '', 'the older index does not know fast.txt, which HEAD has');
    const before = pownerMerge.checkoutState(world.repo, { refs: ['refs/heads/main'], files: ['fast.txt', 'shared.txt'] });
    assert.strictEqual(before.head, world.fast, 'the target ref and its checkout HEAD are already at the branch tip');
    assert.match(before.status, /^D {2}fast\.txt$/m, 'the staged deletion is the older index showing through');

    const second = pownerMerge.attest(world.repo, { branch: 'same', tip: world.fast });
    const noop = await S.ownerMerge.runOwnerMerge({ cwd: sameSrc, receiptId: second.id, now: S.NOW, startCheck: pownerMerge.stubStart(null) });
    assert.strictEqual(noop.exitCode, 0, JSON.stringify(noop.payload));
    assert.strictEqual(noop.payload.receipt.shape, 'already_contained');
    assert.strictEqual(noop.payload.receipt.to, world.fast);
    assert.deepStrictEqual(pownerMerge.checkoutState(world.repo, { refs: ['refs/heads/main'], files: ['fast.txt', 'shared.txt'] }), before, 'nothing moved, and the older index, its status and its files were not healed');
  });
});

S.describe('owner-directed direct merge: the deferred check', () => {
  S.test('an injected starter is called with the receipt and its job dir is recorded as pending', async () => {
    const world = pownerMerge.mkWorld('odm-4a-');
    pownerMerge.checkout(world.repo, 'side');
    const { id } = pownerMerge.attest(world.repo, { branch: 'side', tip: world.side });
    const startCheck = pownerMerge.stubStart('/tmp/odm-check-4a');

    const result = await S.ownerMerge.runOwnerMerge({ cwd: world.repo, receiptId: id, now: S.NOW, startCheck });
    assert.strictEqual(result.exitCode, 0, JSON.stringify(result.payload));
    assert.strictEqual(startCheck.calls.length, 1, 'the starter is called exactly once');
    assert.strictEqual(startCheck.calls[0].opts.cwd, world.repo);
    assert.strictEqual(startCheck.calls[0].receipt.id, id);
    assert.strictEqual(startCheck.calls[0].receipt.state, 'merged', 'the starter gets the FINISHED receipt');

    const receipt = pownerMerge.receiptOf(world.repo, id);
    assert.strictEqual(receipt.check.state, 'pending');
    assert.strictEqual(receipt.check.dir, '/tmp/odm-check-4a');
    assert.deepStrictEqual(receipt.check.failedPhases, []);
    assert.strictEqual(receipt.state, 'merged', 'starting the check never rewrites the merge verdict');
  });

  S.test('the default starter argv is exactly the documented durable-job invocation', () => {
    const id = 'om-0000000000000000';
    const argv = S.ownerMerge.checkStartArgv({ mainRoot: S.REPO_ROOT, receiptId: id });
    const name = `owner-merge-check-${id}`;
    assert.deepStrictEqual(argv, [
      process.execPath,
      S.binScript('durable-job.js', S.REPO_ROOT, { root: S.REPO_ROOT }),
      'start',
      '--name', name,
      '--deadline-ms', '5400000',
      '--cwd', S.REPO_ROOT,
      '--',
      process.execPath,
      S.LAND,
      'merge-check',
      id,
    ]);
    // tools/durable-job.js caps a NAME at 41 characters (`/^[a-z0-9][a-z0-9-]{0,40}$/`), and the id
    // helper is `om-` + 16: a longer prefix would make every check job unstartable.
    assert.ok(name.length <= 41, `durable-job name too long: ${name}`);

    // A caller-supplied nodePath is the interpreter for BOTH the durable-job launch and the nested
    // `merge-check` command the job re-execs — never only the inner one (the outer spawn has no
    // shebang to fall back on: tools/durable-job.js is checked in mode 100644).
    const custom = S.ownerMerge.checkStartArgv({ mainRoot: S.REPO_ROOT, receiptId: id, nodePath: '/opt/fixture/node' });
    assert.strictEqual(custom[0], '/opt/fixture/node');
    assert.deepStrictEqual(custom.slice(custom.indexOf('--') + 1), ['/opt/fixture/node', S.LAND, 'merge-check', id]);
  });

  // The deferred check never started because `defaultStartCheck` spawned
  // `tools/durable-job.js` as argv[0] — a mode-100644 Node module, so the spawn was EACCES before any
  // test ran. This case runs the REAL starter against a real child: a fixture `tools/durable-job.js`
  // with no executable bit, which can only run at all through the interpreter argv[0].
  S.test('the default starter launches the durable job through the node interpreter, not as an executable', async () => {
    const world = pownerMerge.mkWorld('odm-4d-');
    const jobDir = pownerMerge.mkTmp('odm-4d-job-');
    // The fixture's bin dir is named by the layout resolver (binDirName), never a literal: the export
    // renames this tree's `bin/` to `tools/`, and exactly this name is what binScript() probes for.
    const binDir = path.join(world.repo, S.binDirName(S.__dirname));
    pownerMerge.writeFile(path.join(binDir, 'node-bin.sh'), '#!/bin/sh\nexit 1\n');
    const jobScript = path.join(binDir, 'durable-job.js');
    // A stand-in for the real job: it prints the ONE line `durable-job.js start` prints (the launcher
    // parses that line into {dir, receipt}) and records how it was invoked, then exits 0.
    pownerMerge.writeFile(jobScript, [
      "'use strict';",
      "const fs = require('node:fs');",
      "const path = require('node:path');",
      `const dir = ${JSON.stringify(jobDir)};`,
      "fs.writeFileSync(path.join(dir, 'invocation.json'), JSON.stringify({ execPath: process.execPath, argv: process.argv.slice(2) }));",
      "process.stdout.write(`DURABLE_JOB dir=${dir} receipt=${path.join(dir, 'receipt.json')}\\n`);",
      '',
    ].join('\n'));
    fs.chmodSync(jobScript, 0o644);
    assert.strictEqual(fs.statSync(jobScript).mode & 0o111, 0, 'the fixture job script must not be executable');

    const id = 'om-0000000000000001';
    // The launch IS the assertion: with the script as argv[0] this rejects EACCES and the job below
    // never runs at all. The resolved summary is the launcher's own contract — `start` prints one
    // `DURABLE_JOB dir=… receipt=…` line and that line is what the caller gets back.
    const started = await S.ownerMerge.defaultStartCheck({ id, state: 'merged' }, { cwd: world.repo });
    assert.strictEqual(started.dir, jobDir);
    assert.strictEqual(started.receipt, path.join(jobDir, 'receipt.json'));

    const invocation = JSON.parse(fs.readFileSync(path.join(jobDir, 'invocation.json'), 'utf8'));
    assert.strictEqual(invocation.execPath, process.execPath, 'the job ran under THIS process\'s interpreter');
    // The nested command the (real) durable job re-execs is unchanged: the same interpreter, the land
    // entry re-rooted on the MAIN worktree, and the merge-check verb.
    assert.deepStrictEqual(invocation.argv, [
      'start',
      '--name', `owner-merge-check-${id}`,
      '--deadline-ms', '5400000',
      '--cwd', world.repo,
      '--',
      process.execPath,
      path.join(world.repo, path.relative(S.REPO_ROOT, S.LAND)),
      'merge-check',
      id,
    ]);
  });

  S.test('a failing gate records fail plus the phases it named; a passing gate records pass', async () => {
    const world = pownerMerge.mkWorld('odm-4b-');
    pownerMerge.checkout(world.repo, 'side');
    const { id } = pownerMerge.attest(world.repo, { branch: 'side', tip: world.side });
    const merged = await S.ownerMerge.runOwnerMerge({ cwd: world.repo, receiptId: id, now: S.NOW, startCheck: pownerMerge.stubStart('/tmp/odm-check-4b') });
    assert.strictEqual(merged.exitCode, 0, JSON.stringify(merged.payload));

    const seen = [];
    const failing = async ({ to, log }) => {
      // The check is `running` on disk while the gate runs — a reader must never see the old verdict.
      seen.push({ state: pownerMerge.receiptOf(world.repo, id).check.state, to, log });
      return { exitCode: 1, output: 'noise\n[test-gate] FAIL  release-contracts\nmore noise\n' };
    };
    const failed = await S.ownerMerge.runMergeCheck({ cwd: world.repo, receiptId: id, now: S.NOW, runGate: failing });
    assert.strictEqual(failed.exitCode, 1);
    assert.strictEqual(failed.payload.ok, false);
    assert.strictEqual(failed.payload.error, 'gate_failed');
    assert.deepStrictEqual(failed.payload.receipt.check.failedPhases, ['release-contracts']);
    assert.strictEqual(seen.length, 1);
    assert.strictEqual(seen[0].state, 'running');
    assert.strictEqual(seen[0].to, merged.payload.receipt.to, 'the gate runs against the merged commit');
    assert.strictEqual(seen[0].log, S.ownerMerge.receiptLogPath(S.commonDir(world.repo), id));
    // The verdict is on disk too, not only on the payload.
    assert.strictEqual(pownerMerge.receiptOf(world.repo, id).check.state, 'fail');
    assert.strictEqual(pownerMerge.receiptOf(world.repo, id).state, 'merged', 'a FAIL never rewrites the merge');

    const passed = await S.ownerMerge.runMergeCheck({
      cwd: world.repo,
      receiptId: id,
      now: S.NOW,
      runGate: async () => ({ exitCode: 0, output: 'all good\n' }),
    });
    assert.strictEqual(passed.exitCode, 0);
    assert.strictEqual(passed.payload.ok, true);
    assert.strictEqual(passed.payload.receipt.check.state, 'pass');
    assert.deepStrictEqual(passed.payload.receipt.check.failedPhases, []);
  });

  S.test('a receipt that is not a finished merge has no check to run', async () => {
    const world = pownerMerge.mkWorld('odm-4b2-');
    pownerMerge.checkout(world.repo, 'side');
    const { id } = pownerMerge.attest(world.repo, { branch: 'side', tip: world.side });
    const result = await S.ownerMerge.runMergeCheck({
      cwd: world.repo,
      receiptId: id,
      now: S.NOW,
      runGate: async () => { throw new Error('the gate must never run for an unmerged receipt'); },
    });
    assert.strictEqual(result.exitCode, 1);
    assert.strictEqual(result.payload.error, 'receipt_invalid');
    assert.strictEqual(result.payload.reason, 'not_merged');
    assert.strictEqual(pownerMerge.receiptOf(world.repo, id).check, null, 'the receipt is left untouched');
  });

  S.test('a starter that throws skips the check and never rolls the merge back', async () => {
    const world = pownerMerge.mkWorld('odm-4c-');
    pownerMerge.checkout(world.repo, 'side');
    const { id } = pownerMerge.attest(world.repo, { branch: 'side', tip: world.side });
    const startCheck = async () => {
      const error = new Error('no service manager here');
      error.code = 'check_start_failed';
      throw error;
    };

    const result = await S.ownerMerge.runOwnerMerge({ cwd: world.repo, receiptId: id, now: S.NOW, startCheck });
    assert.strictEqual(result.exitCode, 0, 'the merge stands: exit 0 and ok true');
    assert.strictEqual(result.payload.ok, true);

    const moved = pownerMerge.tipOf(world.repo, 'main');
    const receipt = pownerMerge.receiptOf(world.repo, id);
    assert.strictEqual(receipt.state, 'merged');
    assert.strictEqual(receipt.to, moved);
    assert.strictEqual(receipt.check.state, 'skipped');
    assert.strictEqual(receipt.check.error.code, 'check_start_failed');
    assert.match(receipt.check.error.message, /no service manager here/);
    assert.strictEqual(result.payload.receipt.check.state, 'skipped');
  });
});

// One move, one receipt -----------------------------------------------------------
//
// The guard's `committed` phase records a manual move — and an owner-directed merge IS a manual move
// of the target (its `landTrain` sets LAND_ALLOW_MANUAL=1). It is recorded ONCE. The
// merge passes LAND_OM_RECEIPT, which is both the reason it demands and the guard's own signal that
// this move already has a record.
S.describe('an owner-directed merge writes exactly one receipt', () => {
  S.test('the merge records its own receipt and the guard records no second, manual one', async () => {
    const world = pownerMerge.mkWorld('odm-1c-');
    pownerMerge.checkout(world.repo, 'side');
    const { id } = pownerMerge.attest(world.repo, { branch: 'side', tip: world.side });

    // The canary: if the guard launches the record module at all, this file appears (the launch is
    // detached, so the case waits it out below). The seams are read by the guard from its own
    // environment, which is the fixture git's environment.
    const canary = path.join(world.dir, 'record-canary.js');
    const marker = path.join(world.dir, 'record-ran.txt');
    pownerMerge.writeFile(canary, `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran\\n');\n`);
    const previous = {
      LAND_MANUAL_NODE: process.env.LAND_MANUAL_NODE,
      LAND_MANUAL_RECORD_MODULE: process.env.LAND_MANUAL_RECORD_MODULE,
      NODE_OPTIONS: process.env.NODE_OPTIONS,
    };
    process.env.LAND_MANUAL_NODE = process.execPath;
    process.env.LAND_MANUAL_RECORD_MODULE = canary;
    process.env.NODE_OPTIONS = '';
    let result;
    try {
      result = await S.ownerMerge.runOwnerMerge({ cwd: world.repo, receiptId: id, now: S.NOW, startCheck: pownerMerge.stubStart('/tmp/odm-check-1c') });
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
    assert.strictEqual(result.exitCode, 0, JSON.stringify(result.payload));
    assert.notStrictEqual(pownerMerge.tipOf(world.repo, 'main'), world.main, 'the merge happened');

    // Exactly ONE receipt, and it is the owner-merge one (a manual record would add `kind: 'manual'`).
    const files = fs.readdirSync(path.join(S.commonDir(world.repo), 'landing', 'owner-merges')).filter((name) => name.endsWith('.json'));
    assert.deepStrictEqual(files, [`${id}.json`], `one receipt, and it is the attested one: ${files}`);
    assert.strictEqual(pownerMerge.receiptOf(world.repo, id).kind, undefined, 'the queue-recorded merge is not a manual receipt');
    // Other half: with LAND_OM_RECEIPT set, the one-record rule is satisfied — no refusal, no second record.
    await assert.rejects(
      S.waitFor(() => fs.existsSync(marker), { timeoutMs: 1200, intervalMs: 50, label: 'the guard launched no second record' }), /* timing-keep: no-second-record is one-sided, only the deadline settles it */
    );
    assert.ok(!fs.existsSync(path.join(S.commonDir(world.repo), 'landing', 'manual-moves.failed.jsonl')), 'and no failed-move row');
    assert.strictEqual(pownerMerge.ownerMergeRows(world.repo).length, 1, 'exactly one owner_merge metrics row');
  });
});

// The fixture repo MODELS this repository, so the module sits where the layout table says this
// project's `lib/` is rather than at a spelled path — CTM_DIR, the layout-derived project dir
// declared at the top of this file.
S.BROKEN_REL = `${S.CTM_DIR}/lib/boom.js`;

S.describe('the load smoke in owner-merge', () => {
  S.test('a merged tree that cannot load refuses with module_load_failed and moves nothing', async () => {
    const world = pownerMerge.mkWorld('odm-2b-');
    const boom = pownerMerge.mkBrokenBranch(world, 'boom');
    pownerMerge.checkout(world.repo, 'boom');
    const { id } = pownerMerge.attest(world.repo, { branch: 'boom', tip: boom });

    const result = await S.ownerMerge.runOwnerMerge({ cwd: world.repo, receiptId: id, now: S.NOW, startCheck: pownerMerge.stubStart('/tmp/odm-check-2b') });

    assert.strictEqual(result.exitCode, 1, JSON.stringify(result.payload));
    assert.strictEqual(result.payload.ok, false);
    assert.strictEqual(result.payload.error, 'module_load_failed');
    assert.deepStrictEqual(result.payload.files, [S.BROKEN_REL]);
    assert.strictEqual(pownerMerge.tipOf(world.repo, 'main'), world.main, 'the target did not move');

    const receipt = result.payload.receipt;
    assert.strictEqual(receipt.state, 'refused');
    assert.strictEqual(receipt.to, null);
    assert.strictEqual(receipt.error.code, 'module_load_failed');
    assert.match(receipt.error.message, /boom\.js: missingFacadeName is not defined/);
    assert.deepStrictEqual(receipt.error.files, [S.BROKEN_REL]);
    assert.strictEqual(receipt.check, null, 'no check is started for a move that never happened');
    assert.strictEqual(pownerMerge.receiptOf(world.repo, id).state, 'refused', 'and the refusal is on disk');
  });

  S.test('runMergeCheck records the module-load phase without running the gate', async () => {
    const world = pownerMerge.mkWorld('odm-2c-');
    const boom = pownerMerge.mkBrokenBranch(world, 'boom');
    // A receipt as a merge would have left it — the check is what is under test here.
    const created = S.ownerMerge.createReceipt({
      common: S.commonDir(world.repo), session: 'sess-1', quote: 'merge that branch', branch: 'boom', tip: boom, target: 'main', now: S.NOW,
    });
    S.ownerMerge.writeReceipt(S.commonDir(world.repo), {
      ...created.receipt, state: 'merged', from: world.main, to: boom, shape: 'merge_commit', finished_at: new Date(S.NOW).toISOString(),
    });

    const calls = [];
    const runGate = async (args) => {
      calls.push(args);
      return { exitCode: 0, output: '' };
    };
    const result = await S.ownerMerge.runMergeCheck({ cwd: world.repo, receiptId: created.id, now: S.NOW, runGate });

    assert.deepStrictEqual(calls, [], 'the gate is never started for a tree that cannot load');
    assert.strictEqual(result.exitCode, 1);
    assert.strictEqual(result.payload.ok, false);
    assert.strictEqual(result.payload.error, 'module_load_failed');
    assert.deepStrictEqual(result.payload.files, [S.BROKEN_REL]);
    const receipt = pownerMerge.receiptOf(world.repo, created.id);
    assert.strictEqual(receipt.check.state, 'fail');
    assert.deepStrictEqual(receipt.check.failedPhases, ['module-load']);
    assert.strictEqual(receipt.check.error.code, 'module_load_failed');
    assert.match(receipt.check.error.message, /boom\.js/);
    assert.strictEqual(receipt.check.dir, null, 'no check directory was ever created');
    assert.ok(receipt.finished_at, 'the check is finished, not left running');
  });
});

// --- the front door ------------------------------------------------------------------------------

S.describe('owner-directed direct merge: bin/land.js dispatch', () => {
  S.test('`land merge` without --receipt is a usage error (exit 2)', () => {
    const world = pownerMerge.mkWorld('odm-usage-');
    const res = pownerMerge.runLand(world.repo, ['merge']);
    assert.strictEqual(res.status, 2, res.stderr);
    assert.match(res.stderr, /land merge --receipt <receiptId>/);
    assert.strictEqual(pownerMerge.tipOf(world.repo, 'main'), world.main, 'a usage error moves nothing');
  });
});

S.describe('readOwnerMergeFacts: async, brokered facts', () => {
  S.test('a clean repository answers common/branch/tip/target/dirty — and untracked files never count', async () => {
    const dir = pownerMerge.mkFactsRepo('odm-facts-clean-');
    const facts = await S.readOwnerMergeFacts({ cwd: dir });
    assert.deepStrictEqual(facts, {
      common: path.join(dir, '.git'),
      branch: 'main',
      tip: pownerMerge.tipOf(dir, 'main'),
      target: 'main',
      dirty: false,
      // The checkout the merge must execute in. With no `--branch` named there is no
      // binding to resolve, so it is the caller's own cwd, unchanged.
      executionCwd: dir,
    });

    // `--untracked-files=no` — a new file the owner has not committed is not a dirty tip.
    pownerMerge.writeFile(path.join(dir, 'untracked.txt'), 'not committed\n');
    const withUntracked = await S.readOwnerMergeFacts({ cwd: dir });
    assert.strictEqual(withUntracked.dirty, false, 'untracked files are REPORTED as nothing to merge');
    assert.strictEqual(withUntracked.tip, facts.tip, 'the committed tip is what this reads');
  });

  S.test('a tracked edit is dirty:true, and the tip stays the committed one', async () => {
    const dir = pownerMerge.mkFactsRepo('odm-facts-dirty-');
    pownerMerge.writeFile(path.join(dir, 'tracked.txt'), 'changed but not committed\n');
    const facts = await S.readOwnerMergeFacts({ cwd: dir });
    assert.strictEqual(facts.dirty, true);
    assert.strictEqual(facts.tip, pownerMerge.tipOf(dir, 'main'));
    assert.strictEqual(facts.branch, 'main');
  });

  // A named branch is executed in ITS OWN existing checkout, and every fact below
  // is read THERE — the session's cwd is only where the receipt was attested.
  S.test('a named branch binds to its OWN checkout: no checkout refuses, a linked one is where the facts come from', async () => {
    const dir = pownerMerge.mkFactsRepo('odm-facts-branch-');
    pownerMerge.runOk(dir, ['checkout', '-q', '-b', 'feat']);
    pownerMerge.writeFile(path.join(dir, 'feat.txt'), 'feat\n');
    pownerMerge.runOk(dir, ['add', '-A']);
    pownerMerge.runOk(dir, ['commit', '-qm', 'feat']);
    const featTip = pownerMerge.tipOf(dir, 'feat');
    pownerMerge.runOk(dir, ['checkout', '-q', 'main']);
    const mainTip = pownerMerge.tipOf(dir, 'main');

    // `feat` exists but nothing has it checked out: the door refuses BEFORE it reads any revision, so
    // no receipt is consumed and no merge runs in the wrong directory (a 409 on the route).
    await assert.rejects(
      () => S.readOwnerMergeFacts({ cwd: dir, branch: 'feat' }),
      (error) => {
        assert.strictEqual(error.code, 'branch_worktree_unavailable');
        assert.match(error.message, /has "feat" checked out/);
        return true;
      },
    );

    // A real linked checkout of `feat` beside A, with a space in the path (the NUL-listing framing is
    // the contract, so a whitespace-splitting reader must fail here). It lives in its OWN scratch dir
    // under the same temp machinery as every other fixture world, so cleanup removes it and nothing
    // is ever written outside a fixture dir.
    const linkedRoot = fs.realpathSync(pownerMerge.mkTmp('odm-facts-branch-linked-'));
    const checkoutB = path.join(linkedRoot, 'linked checkout B');
    pownerMerge.runOk(dir, ['worktree', 'add', '-q', checkoutB, 'feat']);

    const facts = await S.readOwnerMergeFacts({ cwd: dir, branch: 'feat' });
    assert.strictEqual(facts.executionCwd, checkoutB, 'the merge executes in the branch own checkout');
    assert.strictEqual(facts.branch, 'feat');
    assert.strictEqual(facts.tip, featTip);
    assert.strictEqual(facts.target, 'main');
    assert.strictEqual(facts.dirty, false, 'B is clean; a named branch does not change that');

    // `dirty` is B's tracked state, not A's: only B is edited, and A stays exactly as it was.
    pownerMerge.writeFile(path.join(checkoutB, 'feat.txt'), 'edited in the linked checkout\n');
    const dirtyFacts = await S.readOwnerMergeFacts({ cwd: dir, branch: 'feat' });
    assert.strictEqual(dirtyFacts.dirty, true, 'the tracked edit in B is what the door reports');
    assert.strictEqual(dirtyFacts.executionCwd, checkoutB);
    assert.strictEqual(dirtyFacts.tip, featTip, 'the committed tip of `feat` is unchanged by an edit');
    assert.strictEqual(pownerMerge.runOk(dir, ['status', '--porcelain', '--untracked-files=no']), '', 'A is untouched');
    assert.strictEqual(pownerMerge.tipOf(dir, 'main'), mainTip, 'A still stands on its own tip');
  });

  S.test('.ctm.json decides the target, exactly as loadLandingConfig did', async () => {
    const dir = pownerMerge.mkFactsRepo('odm-facts-target-');
    pownerMerge.writeFile(path.join(dir, '.ctm.json'), JSON.stringify({ landing: { target: 'trunk', publish: {} } }));
    const facts = await S.readOwnerMergeFacts({ cwd: dir });
    assert.strictEqual(facts.target, 'trunk');
    assert.strictEqual(facts.dirty, false, '.ctm.json is untracked here, so the tip is still clean');
  });

  S.test('with spawnSync stubbed to throw, the facts still resolve (no synchronous git on this path)', async () => {
    const dir = pownerMerge.mkFactsRepo('odm-facts-nosync-');
    const childProcess = require('node:child_process');
    const realSpawnSync = childProcess.spawnSync;
    let calls = 0;
    childProcess.spawnSync = (...args) => {
      calls += 1;
      throw new Error(`spawnSync is forbidden on the server main thread: ${args.join(' ')}`);
    };
    try {
      const facts = await S.readOwnerMergeFacts({ cwd: dir });
      assert.strictEqual(facts.tip, pownerMerge.tipOf(dir, 'main'));
      assert.strictEqual(facts.target, 'main');
      assert.strictEqual(calls, 0, 'the door never spawned a synchronous child');
    } finally {
      childProcess.spawnSync = realSpawnSync;
    }
  });

  // A named ref with no checkout is now a BINDING refusal (409), so a real git FAULT has to be
  // injected instead: the injected `execFileAsync` delegates to the real async child for every read
  // and fails exactly the one production `rev-parse --verify` that reads the tip, the way a genuine
  // git fault (an unreadable object, exit 128) does. That keeps the door's own 502 mapping covered
  // rather than trading it away for the new 409.
  S.test('a git read that FAULTS at --verify REJECTS with the typed git_failed error (route -> 502)', async () => {
    const dir = pownerMerge.mkFactsRepo('odm-facts-fault-');
    // The REAL async runner, exactly the one production falls back to (`lib/api/landing.js` runs
    // `util.promisify(execFile)` over this module's brokered execFile). Delegating to it — rather than
    // to node's raw `child_process.execFile` — keeps the {stdout, stderr} resolution this file's
    // harness relies on; the preload guard in tests replaces `child_process.execFile` and that
    // replacement carries no `promisify.custom`, so promisifying it would resolve stdout alone.
    const realRun = require('node:util').promisify(require('../../../lib/process-launch').execFile);
    // The argv git produced, in order: the fake must be able to show the tip read was REACHED.
    const calls = [];
    const fault = new Error('Command failed: git --no-optional-locks rev-parse --verify main\nfatal: unable to read tree');
    fault.code = 128;
    const execFileAsync = async (file, args, options) => {
      calls.push({ file, args: [...args], cwd: options && options.cwd });
      // `--verify` alone is the tip read; `--verify --quiet` is resolveMainBranchAsync's existence
      // probe, whose non-zero exit is a legitimate "no such ref" and must NOT be faked into a fault.
      if (args.includes('--verify') && !args.includes('--quiet')) throw fault;
      return realRun(file, args, options);
    };

    await assert.rejects(
      () => S.readOwnerMergeFacts({ cwd: dir, execFileAsync }),
      (error) => {
        assert.strictEqual(error.code, 'git_failed', `the calls git made were ${JSON.stringify(calls)}`);
        assert.match(error.message, /cannot resolve revision "main"/);
        assert.strictEqual(error.rev, 'main');
        assert.strictEqual(error.cwd, dir);
        assert.strictEqual(error.cause, fault, 'the original git failure rides along as the cause');
        assert.strictEqual(error.cause.code, 128, 'the failure stays the genuine git fault it was');
        return true;
      },
    );

    // The facts reads that come BEFORE the tip (common dir, the symbolic HEAD) really ran, and the
    // failing read is the production `rev-parse --verify main` — not a fixture short-circuit.
    const verifyCall = calls.find((call) => call.args.includes('--verify') && !call.args.includes('--quiet'));
    assert.deepStrictEqual(calls.slice(0, 2).map((call) => call.args), [
      ['--no-optional-locks', 'rev-parse', '--path-format=absolute', '--git-common-dir'],
      ['--no-optional-locks', 'symbolic-ref', '-q', '--short', 'HEAD'],
    ], 'the two reads before the tip reached the injected runner, in the production order');
    assert.ok(verifyCall, 'the production --verify tip read was reached');
    assert.strictEqual(verifyCall.file, 'git');
    assert.deepStrictEqual(verifyCall.args, ['--no-optional-locks', 'rev-parse', '--verify', 'main']);
    assert.strictEqual(verifyCall.cwd, dir, 'with no --branch named the read happens in the caller cwd');
  });
});

// The derived-pin check ------
//
// The owner merge never reaches the gate, so no `train.refreshTrain` had ever run on the union it
// built: the derived files a merge makes stale, and the ratchet ceilings a union can push over, went
// straight onto the target. These cases pin the fix —
//
//  the union's staleness is the docs INDEX → the merge lands on the REFRESHED commit, whose
//         tree holds the regenerated INDEX.html, whose message carries the `Derived-Refresh:` trailer,
//         and whose parents are the merge's own `[old, tip]`;
//  the union pushes the CTM tests-integration count over its ceiling → exit 1, code
//         `derived_pins_red`, reds[0].check `test-file-count:ctm`, main unmoved, receipt `refused`,
//         and the HTTP 409 body carries the code and the rows;
//  `LAND_MERGE_PIN_CHECK=0` restores today's behaviour exactly (the stale union lands, no probe
//         worktree is ever created).
//
// Everything is a stand-in: the check scripts are tiny files this fixture writes at the paths the
// module resolves (`PIN_CHECKS[].cwdRel` + `argv[1]`), so the REAL argv/cwd pairs run — a script the
// module names differently is a missing file, i.e. a red check, never a silent pass. No gate, no
// network, no service manager.

// The `test-file-count-lint` stand-in: the real ceiling semantics (count *.test.js per tier against the
// config's own ledger), close enough that the union really crosses it.
S.COUNT_LINT = [
  "'use strict';",
  "const fs = require('fs');",
  "const path = require('path');",
  "const cwd = process.cwd();",
  "const cfg = JSON.parse(fs.readFileSync(path.join(cwd, 'lint', 'test-file-count-baseline.json'), 'utf8'));",
  "const ceiling = (cfg.ceilings && cfg.ceilings[path.basename(cwd)]) || 0;",
  "let n = 0;",
  "for (const tier of ['tests', 'tests-integration']) {",
  "  const dir = path.join(cwd, tier);",
  "  if (fs.existsSync(dir)) for (const f of fs.readdirSync(dir)) if (f.endsWith('.test.js')) n += 1;",
  "}",
  "if (n > ceiling) { console.error(`test-file-count: ${path.basename(cwd)} has ${n} test file(s), ceiling ${ceiling}`); process.exit(1); }",
  '',
].join('\n');

S.PIN_CONFIG = (ceiling) => JSON.stringify({
  landing: {
    target: 'main',
    refresh: [{ paths: [S.INDEX_REL], run: `node ${S.BIN_DIR}/regen-index.js` }],
  },
}, null, 2);

S.describe('owner-directed direct merge: the derived-pin check', () => {
  S.test('a stale derived file is regenerated before the move and the refreshed commit lands', async () => {
    const world = pownerMerge.mkPinWorld('odm-pin-a-');
    const { id } = pownerMerge.attest(world.repo, { branch: 'pins', tip: world.pinsTip });
    const startCheck = pownerMerge.stubStart(null);

    const result = await S.ownerMerge.runOwnerMerge({ cwd: world.repo, receiptId: id, now: S.NOW, startCheck });
    assert.strictEqual(result.exitCode, 0, JSON.stringify(result.payload));

    const merged = pownerMerge.tipOf(world.repo, 'main');
    assert.notStrictEqual(merged, world.mainTip, 'main moved');
    // The refreshed commit KEEPS the merge's own parents: the move is still a pure fast-forward of the
    // old target, which is what the guard's `LAND_ALLOW_MANUAL` proof needs.
    assert.deepStrictEqual(
      pownerMerge.runOk(world.repo, ['rev-list', '--parents', '-n', '1', merged]).trim().split(' '),
      [merged, world.mainTip, world.pinsTip],
      'the landed commit is the merge of the old target and the branch tip',
    );
    // The expected trailer, and the regenerated bytes it is evidence for.
    assert.match(pownerMerge.runOk(world.repo, ['log', '-1', '--format=%B', merged]).replace(/\n+$/, ''), new RegExp(`\\nDerived-Refresh: ${S.INDEX_REL}$`));
    assert.strictEqual(pownerMerge.mainIndex(world.repo), 'index of source-tip\n', 'main carries the REGENERATED index, not the stale one');

    const receipt = result.payload.receipt;
    assert.strictEqual(receipt.state, 'merged');
    assert.strictEqual(receipt.from, world.mainTip);
    assert.strictEqual(receipt.to, merged);
    assert.strictEqual(receipt.shape, 'merge_commit');
    assert.strictEqual(startCheck.calls.length, 1, 'a landed merge still starts its deferred check');
    assert.strictEqual(fs.existsSync(pownerMerge.probeDirOf(world.repo, id)), false, 'the probe worktree is gone');
    // ... and the generator did NOT run in the repository's own checkout: only the probe tree was
    // refreshed, and the committed files of the caller's worktree are what they were.
    assert.strictEqual(pownerMerge.runOk(world.repo, ['status', '--porcelain']), '', 'the caller worktree is clean');
  });

  S.test('a union that crosses the test-file-count ceiling refuses, with the code and the rows', async () => {
    const world = pownerMerge.mkPinWorld('odm-pin-b-', { ceiling: 1, tipTests: ['union-b.test.js'], mainTests: ['union-a.test.js'] });
    const before = pownerMerge.checkoutState(world.repo, { refs: ['refs/heads/main'] });
    const { id } = pownerMerge.attest(world.repo, { branch: 'pins', tip: world.pinsTip });
    const startCheck = pownerMerge.stubStart(null);

    const result = await S.ownerMerge.runOwnerMerge({ cwd: world.repo, receiptId: id, now: S.NOW, startCheck });
    assert.strictEqual(result.exitCode, 1, JSON.stringify(result.payload));
    assert.strictEqual(result.payload.ok, false);
    assert.strictEqual(result.payload.error, 'derived_pins_red');
    assert.strictEqual(result.payload.reds[0].check, 'test-file-count:ctm');
    assert.match(result.payload.reds[0].command, /test-file-count-lint\.js/);
    assert.match(result.payload.reds[0].tail.join('\n'), /ceiling/);
    assert.strictEqual(result.payload.reds[0].exit, 1);

    // Nothing moved, and nothing was started.
    assert.deepStrictEqual(pownerMerge.checkoutState(world.repo, { refs: ['refs/heads/main'] }), before, 'the target ref, the checkout HEAD, its index and its status are untouched');
    assert.strictEqual(pownerMerge.tipOf(world.repo, 'main'), world.mainTip);
    assert.strictEqual(startCheck.calls.length, 0, 'a refusal never starts a durable check job');
    const receipt = pownerMerge.receiptOf(world.repo, id);
    assert.strictEqual(receipt.state, 'refused');
    assert.strictEqual(receipt.error.code, 'derived_pins_red');
    assert.strictEqual(receipt.error.reds[0].check, 'test-file-count:ctm');
    assert.strictEqual(receipt.check, null);
    assert.deepStrictEqual(pownerMerge.ownerMergeRows(world.repo), [], 'a refusal is not an owner_merge event');
    assert.strictEqual(fs.existsSync(pownerMerge.probeDirOf(world.repo, id)), false, 'the probe worktree is gone');

    // The CTM door reads this payload through `interpretCliResult`: the refusal must arrive as its own
    // typed code WITH the rows (lib/api/landing.js maps exit 1 to HTTP 409 with both).
    const mapped = require('../../../lib/api/landing').interpretCliResult(
      Object.assign(new Error('exit 1'), { code: 1 }),
      JSON.stringify(result.payload),
      '',
    );
    assert.strictEqual(mapped.ok, false);
    assert.strictEqual(mapped.exitCode, 1);
    assert.strictEqual(mapped.error.code, 'derived_pins_red');
    assert.strictEqual(mapped.reds[0].check, 'test-file-count:ctm');
  });

  S.test('LAND_MERGE_PIN_CHECK=0 restores today\'s behaviour (the stale union lands)', async () => {
    const world = pownerMerge.mkPinWorld('odm-pin-d-', { ceiling: 1, tipTests: ['union-d.test.js'], mainTests: ['union-c.test.js'] });
    const { id } = pownerMerge.attest(world.repo, { branch: 'pins', tip: world.pinsTip });
    const startCheck = pownerMerge.stubStart(null);
    const previous = process.env.LAND_MERGE_PIN_CHECK;
    process.env.LAND_MERGE_PIN_CHECK = '0';
    let result;
    try {
      result = await S.ownerMerge.runOwnerMerge({ cwd: world.repo, receiptId: id, now: S.NOW, startCheck });
    } finally {
      if (previous === undefined) delete process.env.LAND_MERGE_PIN_CHECK;
      else process.env.LAND_MERGE_PIN_CHECK = previous;
    }

    assert.strictEqual(result.exitCode, 0, JSON.stringify(result.payload));
    const merged = pownerMerge.tipOf(world.repo, 'main');
    // Today's behaviour, exactly: the merge as it was BUILT lands — no refresh pass, no regeneration,
    // no trailer — and no probe worktree and no check process was ever created.
    assert.deepStrictEqual(
      pownerMerge.runOk(world.repo, ['rev-list', '--parents', '-n', '1', merged]).trim().split(' '),
      [merged, world.mainTip, world.pinsTip],
    );
    assert.strictEqual(pownerMerge.mainIndex(world.repo), 'stale\n', 'the stale index landed: the pass did not run');
    assert.doesNotMatch(pownerMerge.runOk(world.repo, ['log', '-1', '--format=%B', merged]), /Derived-Refresh:/);
    assert.strictEqual(startCheck.calls.length, 1);
    assert.strictEqual(fs.existsSync(pownerMerge.probeDirOf(world.repo, id)), false, 'no probe worktree is created with the switch off');
  });
});