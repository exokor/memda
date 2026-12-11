'use strict';
// Acceptance: the prompt/`ext:` qualifier the integrator stamps on a caller CTM did
// not start (lib/landing/forward-op.js) is the key `submit.resolveOwnJob` re-tips on. Two DIFFERENT
// machines forwarding the SAME bare ext id on the SAME branch must therefore produce TWO jobs, never
// a re-tip of the other machine's job.
//
// The level under test is the one that actually decides it: `submit.resolveOwnJob` →
// `queue.ownActiveJob(root, session, branch)` (lib/landing/submit.js:142). It is driven in-process
// against a scratch landing world (the shared helper owns the temp dirs, the git identity and the
// trust list). The op's own half — turning a bare `ext:` id into `<id>@<machineInstanceId>` in the
// `land import` argv — is pinned by tests/landing-forward-op.test.js; the two
// together are the whole path from the relay route to this re-tip key.
//
// The contrast case (`the bare id WOULD re-tip`) is the vulnerability: without the
// qualifier a machine that guessed another machine's ext id re-tips its job on the shared branch.

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createWorldRegistry } = require('../tests/helpers/landing-world');
const { loadTargetLandingConfig } = require('../lib/landing/config');
const queue = require('../lib/landing/queue');
const submit = require('../lib/landing/submit');

const world = createWorldRegistry();

const BRANCH = 'work';
// The bare id both "machines" forward, and the two qualified forms the integrator would store.
const BARE_EXT_ID = 'ext:claude:0123456789abcdef';
const MACHINE_A = `${BARE_EXT_ID}@machine-a`;
const MACHINE_B = `${BARE_EXT_ID}@machine-b`;

let root = '';

before(() => {
  root = world.mkTmp('ctm-landing-ext-session-');
});

after(async () => {
  await world.cleanup();
});

/**
 * One scratch integrator checkout: `main` at a base commit, a committed `.ctm.json` (the policy
 * `resolveOwnJob` reads through git), and a `work` branch with TWO tips — `t1`, then its descendant
 * `t2` — so two forwards of the same branch can carry distinct tips.
 */
function mkWorld(name) {
  const repo = path.join(root, name);
  fs.mkdirSync(repo, { recursive: true });
  world.initRepo(repo);
  fs.writeFileSync(path.join(repo, '.ctm.json'), `${JSON.stringify({
    landing: { target: 'main', gates: [{ name: 'stub', run: 'true', timeoutSeconds: 60 }], integrator: 'box-a' },
  }, null, 2)}\n`);
  world.runOk(repo, ['add', '-A']);
  world.runOk(repo, ['commit', '-qm', 'base']);
  world.runOk(repo, ['config', 'landing.boxId', 'box-a']);
  world.runOk(repo, ['checkout', '-q', '-b', BRANCH]);
  const t1 = world.commitFile(repo, 'src/a.txt', 'a\n', 'work: a');
  const t2 = world.commitFile(repo, 'src/b.txt', 'b\n', 'work: b');
  world.runOk(repo, ['checkout', '-q', 'main']);
  const ctx = { cwd: repo, top: repo, common: path.join(repo, '.git'), root: path.join(repo, '.git', 'landing') };
  const config = loadTargetLandingConfig(repo);
  const opts = { flags: new Set(), values: {} };
  // The forward path's own call shape: lib/landing/forward.js#cmdImport builds exactly this and hands
  // it the session the op qualified.
  const resolve = (session, tip) => submit.resolveOwnJob({
    ctx, config, cwd: repo, branch: BRANCH, tip, session, opts, level: 'normal', reason: null, by: { session, via: 'forward' },
  });
  const jobs = () => queue.listJobs(ctx.root);
  return { repo, ctx, t1, t2, resolve, jobs };
}

describe('the machine qualifier is the re-tip key', () => {
  test('two machines, the same bare ext id, the same branch → TWO jobs (never a re-tip)', () => {
    const { t1, t2, resolve, jobs } = mkWorld('two-machines');

    // Machine A forwards the bare id; the op handed this layer `…@machine-a`.
    const first = resolve(MACHINE_A, t1);
    // Machine B forwards the SAME bare id on the SAME branch; the op handed `…@machine-b`.
    const second = resolve(MACHINE_B, t2);

    assert.notEqual(first.job.id, second.job.id, 'the two machines own two distinct jobs');
    assert.equal(first.retipped, null, 'machine A created a fresh job');
    assert.equal(second.retipped, null, 'machine B created a fresh job, not a re-tip of A\'s');
    assert.equal(second.chainedAfter, null, 'and not a chain behind it either');

    const stored = jobs();
    assert.equal(stored.length, 2, `exactly two jobs on the integrator: ${JSON.stringify(stored.map((job) => job.id))}`);
    assert.deepStrictEqual(
      stored.map((job) => job.submittedBy.session).sort(),
      [MACHINE_A, MACHINE_B].sort(),
      'each job carries its OWN qualified session — the qualifier separates the machines',
    );
    // Both jobs are the same branch, which is the whole point: the branch alone does not merge them.
    assert.deepStrictEqual([...new Set(stored.map((job) => job.branch))], [BRANCH]);
  });

  test('the control: the BARE id (no qualifier) WOULD re-tip — which is why the qualifier matters', () => {
    const { t1, t2, resolve, jobs } = mkWorld('bare-control');

    const first = resolve(BARE_EXT_ID, t1);
    const second = resolve(BARE_EXT_ID, t2);

    // Same session string + same branch + a descendant tip ⇒ a re-tip of the FIRST job, in place.
    assert.equal(second.job.id, first.job.id, 'a bare id re-tips the same job');
    assert.ok(second.retipped, `the second resolve re-tipped: ${JSON.stringify(second.retipped)}`);
    assert.equal(jobs().length, 1, 'one job, re-tipped — the failure the qualifier prevents');
  });
});
