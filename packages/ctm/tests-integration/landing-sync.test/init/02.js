'use strict';
const S = require('../state');
const pmkTmp = require('../parts/01-mk-tmp');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');



S.describe('land resolve --claim', () => {
  S.test('--claim --session abc writes the live record for the job key and prints {ok,key,owner}', async () => {
    const world = pmkTmp.mkWorld();
    const { jobId, job } = pmkTmp.blockedSyncJob(world);
    const jobsBefore = pmkTmp.jobCount(world.b);
    const gatesBefore = pmkTmp.gateRuns(world);
    const events = pmkTmp.claimCli({ json: [], lines: [], progress: [] });

    const code = await S.resolveCli.cmdClaim(pmkTmp.claimOpts(jobId, { session: 'abc' }), world.b);
    assert.strictEqual(code, 0);

    const key = `${job.base}..${job.tip}`;
    assert.strictEqual(key, S.fleetResolver.jobKey(job), 'the SAME key the follower dedupes on');
    assert.deepStrictEqual(events.json, [{ ok: true, key, owner: 'session:abc' }]);
    assert.deepStrictEqual(Object.keys(events.json[0]), ['ok', 'key', 'owner'], 'the --json payload is exactly those keys');
    assert.deepStrictEqual(events.progress, [], 'nothing to notice: no CTM record held this key');

    const state = JSON.parse(fs.readFileSync(path.join(pmkTmp.landingRoot(world.b), 'resolver.json'), 'utf8'));
    assert.strictEqual(state.contract, 1);
    assert.strictEqual(state.current.key, key);
    assert.strictEqual(state.current.owner, 'session:abc');
    assert.strictEqual(state.current.state, 'resolving', 'the record is LIVE for the follower');
    assert.strictEqual(state.current.jobId, jobId);
    assert.strictEqual(state.current.base, job.base);
    assert.strictEqual(state.current.tip, job.tip);
    assert.strictEqual(state.current.branch, `sync/origin-${job.tip.slice(0, 12)}`);
    assert.strictEqual(state.current.claimedAt, state.current.startedAt);
    assert.strictEqual(
      Date.parse(state.current.deadlineAt) - Date.parse(state.current.claimedAt),
      120 * 60 * 1000,
      'the default resolveMaxMinutes window — the seed .ctm.json names none',
    );

    // The claim decides nothing about the job: no gate ran and no job file was written.
    assert.strictEqual(pmkTmp.gateRuns(world), gatesBefore, 'a claim runs no gate');
    assert.strictEqual(pmkTmp.jobCount(world.b), jobsBefore, 'a claim submits no job');

    // …and non-JSON output is one line naming the key and its owner.
    const plain = pmkTmp.claimCli({ json: [], lines: [], progress: [] });
    await S.resolveCli.cmdClaim(pmkTmp.claimOpts(jobId, { flags: ['claim'], session: 'abc' }), world.b);
    assert.deepStrictEqual(plain.json, []);
    assert.strictEqual(plain.lines.length, 1);
    assert.match(plain.lines[0], new RegExp(`${job.base}\\.\\.${job.tip}`));
    assert.match(plain.lines[0], /session:abc/);
  });

  S.test('--claim takes the session from CTM_SESSION_ID, and displaces a CTM-started resolver', async () => {
    const world = pmkTmp.mkWorld();
    const { jobId, job } = pmkTmp.blockedSyncJob(world);
    const store = pmkTmp.landingRoot(world.b);
    const key = `${job.base}..${job.tip}`;
    // A live record CTM itself started for this key: a session id, no owner.
    fs.mkdirSync(store, { recursive: true });
    fs.writeFileSync(path.join(store, 'resolver.json'), `${JSON.stringify({
      contract: 1,
      current: {
        key, jobId, sessionId: 'sess-ctm', state: 'resolving', worktree: '/wt/ctm', branch: `sync/origin-${job.tip.slice(0, 12)}`,
      },
      history: [],
    }, null, 2)}\n`);

    const saved = process.env.CTM_SESSION_ID;
    const events = pmkTmp.claimCli({ json: [], lines: [], progress: [] });
    process.env.CTM_SESSION_ID = 'env-sess';
    try {
      // The skill's own invocation: no --session, so the env is the identity.
      assert.strictEqual(await S.resolveCli.cmdClaim(pmkTmp.claimOpts(jobId), world.b), 0);
    } finally {
      if (saved === undefined) delete process.env.CTM_SESSION_ID;
      else process.env.CTM_SESSION_ID = saved;
    }

    assert.deepStrictEqual(events.json, [{ ok: true, key, owner: 'session:env-sess' }]);
    assert.strictEqual(events.progress.length, 1, 'one notice for the CTM session it displaces');
    assert.match(events.progress[0], /sess-ctm/, 'the notice names that session id');

    const state = JSON.parse(fs.readFileSync(path.join(store, 'resolver.json'), 'utf8'));
    assert.strictEqual(state.current.owner, 'session:env-sess', 'the user session wins');
    assert.strictEqual(state.current.sessionId, 'sess-ctm', 'the CTM record is merged, not wiped');
    assert.strictEqual(state.current.worktree, '/wt/ctm');
    assert.strictEqual(state.current.state, 'resolving');
  });

  S.test('--claim refuses a job that is not a resolvable sync job, and writes nothing', async () => {
    const world = pmkTmp.mkWorld();
    const events = pmkTmp.claimCli({ json: [], lines: [], progress: [] });

    await assert.rejects(
      () => S.resolveCli.cmdClaim(pmkTmp.claimOpts('nosuchjob0000000000'), world.b),
      (error) => error.code === 'job_not_resolvable',
    );
    assert.deepStrictEqual(events.json, [], 'a refusal prints nothing on the success channel');
    assert.strictEqual(fs.existsSync(path.join(pmkTmp.landingRoot(world.b), 'resolver.json')), false, 'no record was written');
  });
});

S.test('sync claims preserve exact queued/running work and separate changed policy, tip and attempt', () => {
  const { queue, root, identity, candidate } = pmkTmp.syncClaimWorld();
  const first = queue.claimSyncJob(root, candidate(), identity);
  for (const state of ['queued', 'in_progress']) {
    queue.updateJob(root, first.jobId, { state });
    const before = JSON.stringify(queue.readJob(root, first.jobId));
    assert.deepStrictEqual(queue.claimSyncJob(root, candidate(), identity),
      { jobId: first.jobId, created: false, position: 1 });
    assert.strictEqual(JSON.stringify(queue.readJob(root, first.jobId)), before);
  }
  for (const delta of [{ target: 'release' }, { remote: 'mirror' }, { remoteBranch: 'release' },
    { tip: 'c'.repeat(40) }, { syncAttempt: 2 }, { policyDigest: 'd'.repeat(64) }]) {
    const key = { ...identity, ...delta };
    assert.strictEqual(queue.claimSyncJob(root, candidate(key), key).created, true);
  }
  assert.strictEqual(queue.readQueue(root).order.length, 7);
  for (const delta of [{ common: null }, { common: '/not-this-repo' }, { remote: ' \n' },
    { tip: 'not-a-sha' }, { syncAttempt: 0 }, { policyDigest: 'bad' }]) {
    const key = { ...identity, ...delta };
    assert.throws(() => queue.claimSyncJob(root, candidate(key), key), { code: 'sync_identity_invalid' });
  }
});

S.test('sync claims reuse only keyed pending landings named by the live lease', () => {
  const { queue, root, identity, candidate } = pmkTmp.syncClaimWorld();
  const first = queue.claimSyncJob(root, candidate(), identity);
  queue.updateJob(root, first.jobId, { state: 'landed' });
  queue.writeQueue(root, []);
  const owner = S.lease.claim(root, { jobId: first.jobId });
  assert.ok(owner);
  try {
    assert.strictEqual(queue.claimSyncJob(root, candidate(), identity).jobId, first.jobId);
    S.lease.heartbeat(root, owner.token, { jobId: 'batch', jobIds: [first.jobId] });
    assert.strictEqual(queue.claimSyncJob(root, candidate(), identity).jobId, first.jobId);
    S.lease.heartbeat(root, owner.token, { jobId: 'unrelated', jobIds: [] });
    assert.strictEqual(queue.claimSyncJob(root, candidate(), identity).created, true);
  } finally { S.lease.release(root, owner.token); }
});

S.test('sync claims never reuse legacy, settled, terminal, retipped or unowned landed jobs', () => {
  for (const patch of [{ syncIdentity: undefined }, { sync: { verdict: 'published' } },
    { state: 'failed' }, { state: 'blocked' }, { state: 'canceled' }, { state: 'landed' },
    { tip: 'e'.repeat(40) }, { syncAttempt: 2 }, { repo: '/missing' }]) {
    const { queue, root, identity, candidate } = pmkTmp.syncClaimWorld();
    const firstJob = candidate();
    queue.claimSyncJob(root, firstJob, identity);
    const stored = { ...queue.readJob(root, firstJob.id), ...patch };
    queue.writeJob(root, stored);
    assert.throws(() => queue.claimSyncJob(root, firstJob, identity), { code: 'sync_identity_invalid' });
    const successor = queue.claimSyncJob(root, candidate(), identity);
    assert.strictEqual(successor.created, true);
    const after = queue.readJob(root, firstJob.id);
    if (stored.state === 'blocked') {
      // Creating a NEW job for the branch RETIRES the prior BLOCKED record
      // — `retiredBy` names the successor, the prior state and the reason, and no verdict is written.
      // Every other terminal state (and every non-terminal one) is left exactly as it was.
      assert.strictEqual(after.state, 'canceled');
      assert.strictEqual(after.retiredBy.kind, 'superseded');
      assert.strictEqual(after.retiredBy.priorState, 'blocked');
      assert.strictEqual(after.retiredBy.jobId, successor.jobId);
      assert.strictEqual(queue.readJob(root, successor.jobId).state, 'queued');
    } else {
      assert.deepStrictEqual(after, JSON.parse(JSON.stringify(stored)));
    }
  }
});

S.test('sync claims let a fresh attempt join queued or running work at the same or a higher attempt', () => {
  for (const state of ['queued', 'in_progress']) {
    const { queue, root, identity, candidate } = pmkTmp.syncClaimWorld();
    const higher = { ...identity, syncAttempt: 2 };
    const running = queue.claimSyncJob(root, candidate(higher), higher);
    assert.strictEqual(running.created, true);
    queue.updateJob(root, running.jobId, { state });
    const beforeFile = fs.readFileSync(queue.jobFile(root, running.jobId), 'utf8');
    const beforeOrder = queue.readQueue(root).order;
    // A FRESH attempt1 request for the same work joins the attempt2 job instead of duplicating it…
    assert.deepStrictEqual(queue.claimSyncJob(root, candidate(), identity),
      { jobId: running.jobId, created: false, position: 1 });
    // …and the running job is not rewritten in any way: same bytes, same queue, no second job.
    assert.strictEqual(fs.readFileSync(queue.jobFile(root, running.jobId), 'utf8'), beforeFile);
    assert.deepStrictEqual(queue.readQueue(root).order, beforeOrder);
    assert.strictEqual(queue.listJobs(root).length, 1);
    // A request ABOVE the stored attempt is not covered by it and still creates its own train.
    const higherStill = { ...identity, syncAttempt: 3 };
    assert.strictEqual(queue.claimSyncJob(root, candidate(higherStill), higherStill).created, true);
    assert.strictEqual(queue.listJobs(root).length, 2);
  }
});

S.test('sync claims never reuse a stored attempt that is malformed or disagrees with its identity', () => {
  for (const patch of [{ syncAttempt: 4 }, { syncAttempt: 0 }, { syncAttempt: '2' }, { syncAttempt: undefined }]) {
    const { queue, root, identity, candidate } = pmkTmp.syncClaimWorld();
    const higher = { ...identity, syncAttempt: 2 };
    const stored = queue.claimSyncJob(root, candidate(higher), higher);
    queue.updateJob(root, stored.jobId, patch);
    const before = fs.readFileSync(queue.jobFile(root, stored.jobId), 'utf8');
    // The job's own attempt budgets its retries, so a self-inconsistent or malformed counter is never
    // a reuse target — even when it sits above the request's attempt.
    assert.strictEqual(queue.claimSyncJob(root, candidate(), identity).created, true);
    assert.strictEqual(queue.listJobs(root).length, 2);
    assert.strictEqual(fs.readFileSync(queue.jobFile(root, stored.jobId), 'utf8'), before);
  }
});

S.test('sync claims keep a held landed job at its exact attempt while the retry stays distinct', () => {
  const { queue, root, identity, candidate } = pmkTmp.syncClaimWorld();
  const first = queue.claimSyncJob(root, candidate(), identity);
  queue.updateJob(root, first.jobId, { state: 'landed' });
  queue.writeQueue(root, []);
  const owner = S.lease.claim(root, { jobId: first.jobId });
  assert.ok(owner);
  try {
    // Unchanged: a landed job still held by the live lease is reused at exactly its own attempt.
    assert.strictEqual(queue.claimSyncJob(root, candidate(), identity).jobId, first.jobId);
    // `finishSyncJob` claims its NEXT train BEFORE stamping `sync` on the old job, so that claim must
    // not self-reuse the landed attempt1 — it is a new job that RETAINS attempt 2.
    const next = { ...identity, syncAttempt: 2 };
    const retry = queue.claimSyncJob(root, candidate(next), next);
    assert.strictEqual(retry.created, true);
    assert.notStrictEqual(retry.jobId, first.jobId);
    assert.strictEqual(queue.readJob(root, retry.jobId).syncAttempt, 2);
    assert.deepStrictEqual(queue.readQueue(root).order, [retry.jobId]);
    // A fresh attempt1 then joins the queued retry, and the completed attempt1 record is untouched.
    const completed = fs.readFileSync(queue.jobFile(root, first.jobId), 'utf8');
    assert.deepStrictEqual(queue.claimSyncJob(root, candidate(), identity),
      { jobId: retry.jobId, created: false, position: 1 });
    assert.strictEqual(fs.readFileSync(queue.jobFile(root, first.jobId), 'utf8'), completed);
    assert.deepStrictEqual(queue.readQueue(root).order, [retry.jobId]);
    assert.strictEqual(queue.listJobs(root).length, 2);
  } finally { S.lease.release(root, owner.token); }
});

S.test('sync claims do not overwrite an unreadable existing candidate record', () => {
  const { queue, root, identity, candidate } = pmkTmp.syncClaimWorld();
  const job = candidate();
  queue.writeJob(root, job);
  fs.writeFileSync(queue.jobFile(root, job.id), '{truncated');
  assert.throws(() => queue.claimSyncJob(root, job, identity), { code: 'sync_identity_invalid' });
  assert.strictEqual(fs.readFileSync(queue.jobFile(root, job.id), 'utf8'), '{truncated');
});

S.test('concurrent sync claimers create one queue record and share its job id', async () => {
  const { queue, root, identity, candidate } = pmkTmp.syncClaimWorld();
  const modulePath = S.__require.resolve('../lib/landing/queue');
  const source = `const queue = require(${JSON.stringify(modulePath)});
    process.on('message', ({root, candidate, identity}) => {
      process.send(queue.claimSyncJob(root, candidate, identity), () => process.disconnect());
    }); process.send('ready');`;
  const workers = Array.from({ length: 4 }, () => {
    const child = S.spawn(process.execPath, ['-e', source], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
    S.children.add(child);
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    let ready;
    const started = new Promise((resolve) => { ready = resolve; });
    const result = new Promise((resolve, reject) => {
      child.on('message', (message) => { if (message === 'ready') ready(); else resolve(message); });
      child.once('error', reject);
      child.once('close', (code) => { if (code !== 0) reject(new Error(stderr || `claim exited ${code}`)); });
    });
    const closed = new Promise((resolve) => child.once('close', resolve));
    return { child, started, result, closed };
  });
  await Promise.all(workers.map((worker) => Promise.race([worker.started, worker.result])));
  for (const worker of workers) worker.child.send({ root, candidate: candidate(), identity });
  const results = await Promise.all(workers.map((worker) => worker.result));
  await Promise.all(workers.map((worker) => worker.closed));
  assert.strictEqual(results.filter((result) => result.created).length, 1);
  assert.strictEqual(new Set(results.map((result) => result.jobId)).size, 1);
  assert.deepStrictEqual(queue.readQueue(root).order, [results[0].jobId]);
  assert.strictEqual(queue.listJobs(root).length, 1);
});

S.test('sync batches settle every member once and share one bounded retry after rejection', async (t) => {
  const queue = require('../../../lib/landing/queue');
  const cli = require('../../../lib/landing/sync-cli');
  const syncLib = require('../../../lib/landing/sync');
  const { loadTargetLandingConfig } = require('../../../lib/landing/config');
  cli.configure({ CONTRACT: 1, progress: () => {}, branchRef: (name) => `refs/heads/${name}` });
  for (const outcome of ['ok', 'up_to_date', 'rejected', 'error', 'exhausted', 'policy-drift']) {
    await t.test(outcome, async (st) => {
      const world = pmkTmp.mkWorld({ clones: ['a'] });
      const ctx = { cwd: world.a, common: fs.realpathSync(path.join(world.a, '.git')), root: pmkTmp.landingRoot(world.a) };
      const config = loadTargetLandingConfig(world.a);
      const attempt = outcome === 'exhausted' ? config.publish.maxRetrains + 1 : 1;
      const first = cli.claimSyncTrain(ctx, config, { tip: 'a'.repeat(40), attempt });
      const second = cli.claimSyncTrain(ctx, config, { tip: 'b'.repeat(40), attempt });
      for (const id of [first.jobId, second.jobId]) queue.updateJob(ctx.root, id, { state: 'landed' });
      queue.writeQueue(ctx.root, []);
      if (outcome === 'policy-drift') {
        for (const id of [first.jobId, second.jobId]) {
          const member = queue.readJob(ctx.root, id);
          queue.updateJob(ctx.root, id, { syncIdentity: { ...member.syncIdentity, policyDigest: 'c'.repeat(64) } });
        }
      }
      let pushes = 0;
      st.mock.method(syncLib, 'pushMain', () => {
        pushes += 1;
        return { outcome: outcome === 'exhausted' ? 'rejected' : outcome, stderr: 'controlled result', status: 1 };
      });
      st.mock.method(syncLib, 'scheduleRestartForTip', async () => ({ spawned: false, reason: 'fixture' }));
      st.mock.method(syncLib, 'fetchOrigin', () => ({ ok: true }));
      st.mock.method(syncLib, 'revParseVia', () => 'd'.repeat(40));
      st.mock.method(syncLib, 'materializeOrigin', () => {});
      st.mock.method(syncLib, 'syncOnce', () => { assert.fail('a sync batch must not recursively auto-publish'); });
      const members = [first, second].map((claim) => queue.readJob(ctx.root, claim.jobId));
      const expected = { ok: 'published', up_to_date: 'in_sync', rejected: 'retraining',
        error: 'publish_failed', exhausted: 'publish_contended', 'policy-drift': 'publish_failed' }[outcome];
      assert.strictEqual(await cli.afterTrainLanded(ctx, members), expected);
      const results = members.map((member) => queue.readJob(ctx.root, member.id).sync);
      assert.deepStrictEqual(results[0], results[1]);
      assert.strictEqual(results[0].verdict, expected);
      // The two exhaustion classes keep their own words. A `rejected` push with NO
      // refusal is the CAS miss, so it stays `publish_contended` and carries no refusal object —
      // only the fence-refusal class (`publish_failed`) does (the describe below pins that half).
      if (outcome === 'exhausted') {
        assert.strictEqual(results[0].refused, undefined, 'a CAS miss names no refusal — the refusal class is publish_failed');
      }
      assert.strictEqual(results[0].attempt, attempt);
      assert.strictEqual(results[0].tip, pmkTmp.originTip(world));
      assert.strictEqual(pushes, outcome === 'policy-drift' ? 0 : 1);
      const pending = queue.readQueue(ctx.root).order;
      if (outcome === 'rejected') {
        assert.deepStrictEqual(pending, [results[0].retryJobId]);
        const retry = queue.readJob(ctx.root, pending[0]);
        assert.strictEqual(retry.syncAttempt, attempt + 1);
        const joined = cli.claimSyncTrain(ctx, config, { tip: retry.tip, attempt: retry.syncAttempt });
        assert.strictEqual(joined.jobId, retry.id);
        assert.strictEqual(joined.created, false);
      } else assert.deepStrictEqual(pending, []);
      await cli.afterTrainLanded(ctx, members.map((member) => queue.readJob(ctx.root, member.id)));
      assert.strictEqual(pushes, outcome === 'policy-drift' ? 0 : 1, 'settled members never publish again');
    });
  }
});

S.test('an ordinary landing provisions missing installs and says when the primary was not updated', async (t) => {
  const queue = require('../../../lib/landing/queue');
  const cli = require('../../../lib/landing/sync-cli');
  const syncLib = require('../../../lib/landing/sync');
  const trainLib = require('../../../lib/landing/train');
  const { loadTargetLandingConfig } = require('../../../lib/landing/config');
  const { binDirName } = require('@memda/shared/repo-root');
  const progressLines = [];
  cli.configure({
    CONTRACT: 1,
    progress: (line) => { progressLines.push(line); },
    branchRef: (name) => `refs/heads/${name}`,
  });
  t.after(() => {
    cli.configure({ CONTRACT: 1, progress: () => {}, branchRef: (name) => `refs/heads/${name}` });
  });

  // sync-cli resolves `deps-doctor.js` with binScript() against the MAIN worktree, and a bin dir is
  // recognised by its own probe file — so the clone carries both. The helper is never executed:
  // `train.runShell` is mocked in every subtest below.
  const world = () => {
    const w = pmkTmp.mkWorld({ clones: ['a'] });
    const binDir = path.join(w.a, binDirName(__dirname));
    fs.mkdirSync(binDir, { recursive: true });
    fs.writeFileSync(path.join(binDir, 'bounded.js'), '');
    fs.writeFileSync(path.join(binDir, 'deps-doctor.js'), "'use strict';\n");
    return { ctx: { cwd: w.a, common: fs.realpathSync(path.join(w.a, '.git')), root: pmkTmp.landingRoot(w.a) } };
  };

  const landedJob = (ctx) => {
    const id = queue.newJobId(Date.now());
    queue.writeJob(ctx.root, { id, state: 'landed', tip: 'e'.repeat(40) });
    return queue.readJob(ctx.root, id);
  };

  await t.test('success: the landed job records provisioning and a primary that was not updated', async (st) => {
    const { ctx } = world();
    const shells = [];
    st.mock.method(trainLib, 'runShell', async (command, opts) => {
      shells.push({ command, opts });
      return { status: 0 };
    });
    st.mock.method(syncLib, 'scheduleRestartForTip', async () => ({ spawned: false, reason: 'no_env' }));
    st.mock.method(syncLib, 'syncOnce', async () => ({ verdict: 'in_sync' }));

    const job = landedJob(ctx);
    await cli.afterTrainLanded(ctx, [job]);

    const main = fs.realpathSync(ctx.cwd);
    assert.strictEqual(shells.length, 1, 'one provisioning shell — an ordinary landing runs no other command');
    assert.match(shells[0].command, /--provision-missing/);
    assert.ok(shells[0].command.includes(main), `the command names the main worktree: ${shells[0].command}`);
    assert.strictEqual(shells[0].opts.cwd, main, 'it runs IN the main worktree, not the runner cwd it was started from');
    assert.strictEqual(shells[0].opts.logFd, 1, "deps-doctor writes into the runner's own landing log");

    const stored = queue.readJob(ctx.root, job.id);
    assert.deepStrictEqual(stored.provision, { ok: true, code: 0 });
    assert.strictEqual(stored.primary.updated, false);
    assert.strictEqual(stored.primary.reason, 'no_env');
    assert.ok(
      progressLines.some((line) => (
        /primary not updated to [0-9a-f]{12}: post-land apply disabled on this box; restart manually/.test(line)
      )),
      `one line says the running primary is stale: ${JSON.stringify(progressLines)}`,
    );
  });

  await t.test('a helper that cannot start is reported, never thrown', async (st) => {
    const { ctx } = world();
    st.mock.method(trainLib, 'runShell', async () => { throw new Error('helper could not start'); });
    st.mock.method(syncLib, 'scheduleRestartForTip', async () => ({ spawned: true, reason: 'spawned' }));

    const job = landedJob(ctx);
    // The landing stands: a helper that cannot start is REPORTED (a progress line plus the job's own
    // `provision` record), never thrown back at the runner.
    await assert.doesNotReject(
      () => cli.afterTrainLanded(ctx, [job]),
      'a provisioning failure never turns a landed job into a crashed runner',
    );

    const stored = queue.readJob(ctx.root, job.id);
    assert.strictEqual(stored.provision.ok, false);
    assert.strictEqual(stored.primary, undefined, 'the primary DID get the new code, so nothing claims it is stale');
    assert.ok(
      progressLines.some((line) => /deps provisioning error: helper could not start/.test(line)),
      `the failure is reported: ${JSON.stringify(progressLines)}`,
    );
  });

  await t.test('a sync landing never provisions', async (st) => {
    const { ctx } = world();
    const config = loadTargetLandingConfig(ctx.cwd);
    const claim = cli.claimSyncTrain(ctx, config, { tip: 'a'.repeat(40), attempt: 1 });
    queue.updateJob(ctx.root, claim.jobId, { state: 'landed' });
    queue.writeQueue(ctx.root, []);
    st.mock.method(syncLib, 'pushMain', () => ({ outcome: 'ok', stderr: 'controlled result', status: 1 }));
    st.mock.method(syncLib, 'scheduleRestartForTip', async () => ({ spawned: false, reason: 'fixture' }));
    st.mock.method(syncLib, 'fetchOrigin', () => ({ ok: true }));
    st.mock.method(syncLib, 'revParseVia', () => 'd'.repeat(40));
    st.mock.method(syncLib, 'materializeOrigin', () => {});
    const shell = st.mock.method(trainLib, 'runShell', async () => { throw new Error('a sync landing provisions nothing'); });

    const member = queue.readJob(ctx.root, claim.jobId);
    await cli.afterTrainLanded(ctx, [member]);

    assert.strictEqual(shell.mock.calls.length, 0, 'a sync landing runs no provisioning shell');
    assert.strictEqual(queue.readJob(ctx.root, claim.jobId).provision, undefined);
  });
});

// The guard a `land sync` pull is actually refused by is a COPY — the
// reference-transaction hook `guard-install.js#installLegacyGuard` renders into
// `<common>/hooks/reference-transaction` — refreshed only by `land guard install` / `land init --guard`
// / the hooks installer. A box whose copy was last written before it landed therefore enforces a
// refusal the source of truth no longer has: an installed copy that predates rule (c) lets a
// lease-free pull die `git merge --ff-only … refused: main is queue-owned`.
//
// These are the integration cases: a REAL installed guard, a LIVE foreign lease, a real
// `land sync --pull-only`. The underlying primitive cases are in
// tests-integration/landing-ff-rollback.test.js.
S.describe('landing guard freshness before a lease-free pull', () => {
  const guardInstall = require('../../../lib/landing/guard-install');
  const landingGit = require('../../../lib/landing/git');

  // The installed hook with rule (c)'s block cut out — the same file a box that last ran
  // an older `land guard install` carries. Everything else is byte-identical to the fresh render.
  function staleGuard(hook) {
    const fresh = fs.readFileSync(hook, 'utf8');
    const lines = fresh.split('\n');
    const start = lines.findIndex((line) => line.includes('# (c)'));
    assert.ok(start >= 0, 'the fresh guard carries the rule (c) block');
    const end = lines.findIndex((line, index) => index > start && line === '  fi');
    assert.ok(end > start, 'the rule (c) block closes with its own `fi`');
    const stale = [...lines.slice(0, start), ...lines.slice(end + 1)].join('\n');
    assert.ok(!stale.includes('LAND_PULL_FF:-'), 'the stale copy really predates rule (c)');
    fs.writeFileSync(hook, stale, { mode: 0o755 });
    return stale;
  }

  // A behind-only world whose target clone carries a freshly installed guard.
  function guardWorld() {
    const world = pmkTmp.mkWorld();
    // The automatic refresh copies the LANDED guard (this box's refs/heads/main tree), never
    // the running checkout's file, so the world's main carries the guard before origin moves on.
    pmkTmp.commitFile(world.a, guardInstall.guardScriptRelativePath(), fs.readFileSync(guardInstall.GUARD_SCRIPT, 'utf8'), 'land the guard');
    assert.strictEqual(pmkTmp.sync(world.a).payload.verdict, 'pushed');
    assert.strictEqual(pmkTmp.sync(world.b, ['sync', '--pull-only', '--json']).payload.verdict, 'pulled');
    pmkTmp.commitFile(world.a, 'a.txt', 'from a\n', 'a: one');
    assert.strictEqual(pmkTmp.sync(world.a).payload.verdict, 'pushed');
    const tip = pmkTmp.originTip(world);
    const installed = guardInstall.installGuard(landingGit.commonDir(world.b), 'main');
    assert.strictEqual(installed.action, 'installed', 'the fixture starts from the real installer');
    return { world, tip, hook: installed.hook, root: pmkTmp.landingRoot(world.b) };
  }

  // Run `land sync --pull-only` while a live foreign runner holds the lease (the whole point of a
  // pull: a verifier gating in another worktree must not keep origin off this box).
  function pullUnderForeignLease(world, root) {
    const owner = S.lease.claim(root);
    assert.ok(owner, 'a foreign runner holds the lease for the whole pull');
    try {
      return pmkTmp.sync(world.b, ['sync', '--pull-only', '--json']);
    } finally {
      S.lease.release(root, owner.token);
    }
  }

  S.test('a stale OURS guard is refreshed in place, and the lease-free pull then succeeds', () => {
    const { world, tip, hook, root } = guardWorld();
    const stale = staleGuard(hook);
    const before = pmkTmp.runOk(world.b, ['rev-parse', 'main']).trim();
    assert.notStrictEqual(before, tip, 'precondition: main is behind origin');
    const gatesBefore = pmkTmp.gateRuns(world);

    const pulled = pullUnderForeignLease(world, root);

    assert.strictEqual(pulled.code, 0, `a stale install must not refuse the pull: ${pulled.stdout}\n${pulled.stderr}`);
    assert.strictEqual(pulled.payload.verdict, 'pulled');
    assert.strictEqual(pulled.payload.tip, tip);
    assert.strictEqual(pmkTmp.runOk(world.b, ['rev-parse', 'main']).trim(), tip, 'main fast-forwarded to origin');
    assert.strictEqual(pmkTmp.originTip(world), tip, 'a pull never pushes');
    assert.strictEqual(pmkTmp.gateRuns(world), gatesBefore, 'a pull runs no gate');

    // The refresh was said out loud, naming the hook it rewrote.
    assert.match(pulled.stderr, /refreshed the stale landing guard at /, pulled.stderr);
    assert.ok(pulled.stderr.includes(hook), `the line names the hook it rewrote: ${pulled.stderr}`);

    const refreshed = fs.readFileSync(hook, 'utf8');
    assert.notStrictEqual(refreshed, stale, 'the installed hook is no longer the stale copy');
    assert.ok(refreshed.includes('LAND_PULL_FF'), 'the installed hook now carries rule (c)');
    assert.strictEqual(refreshed, guardInstall.renderGuardScript('main'), 'and it is exactly the current render');
    pmkTmp.assertLeaseFree(root);
  });

  S.test('an already-current OURS guard is left byte-identical and rewrites nothing', () => {
    const { world, tip, hook, root } = guardWorld();
    const current = fs.readFileSync(hook, 'utf8');

    const pulled = pullUnderForeignLease(world, root);

    assert.strictEqual(pulled.code, 0, pulled.stderr);
    assert.strictEqual(pulled.payload.verdict, 'pulled');
    assert.strictEqual(pmkTmp.runOk(world.b, ['rev-parse', 'main']).trim(), tip);
    assert.strictEqual(fs.readFileSync(hook, 'utf8'), current, 'a current install is never rewritten');
    assert.doesNotMatch(pulled.stderr, /refreshed the stale landing guard/, 'nothing to refresh, nothing to say');
    pmkTmp.assertLeaseFree(root);
  });

  S.test('a FOREIGN guard is never touched, refuses the pull, and leaves no residue', () => {
    const { world, tip, root } = guardWorld();
    const hook = guardInstall.guardHookPath(landingGit.commonDir(world.b), guardInstall.GUARD_HOOK_NAME);
    // A foreign hook — no GUARD_MARKER — that refuses the target ref, exactly the shape to leave
    // alone. The bytes staying put is the proof the refresh does not adopt someone else's fence.
    const foreign = [
      '#!/bin/sh',
      '# a foreign reference-transaction hook: not ours, and it fences the target branch',
      '[ "$1" = prepared ] || exit 0',
      'while read -r old new ref; do',
      '  [ "$ref" = refs/heads/main ] && exit 1',
      'done',
      'exit 0',
      '',
    ].join('\n');
    fs.writeFileSync(hook, foreign, { mode: 0o755 });
    const beforeHead = pmkTmp.runOk(world.b, ['rev-parse', 'main']).trim();
    const beforeStatus = pmkTmp.runOk(world.b, ['status', '--porcelain']);
    const beforeIndex = pmkTmp.runOk(world.b, ['diff', '--cached', '--name-only']);

    const pulled = pullUnderForeignLease(world, root);

    assert.notStrictEqual(pulled.code, 0, 'the foreign hook refuses the pull, exactly as today');
    assert.strictEqual(pulled.payload.verdict, 'publish_failed');
    assert.strictEqual(fs.readFileSync(hook, 'utf8'), foreign, 'a foreign hook is left byte-identical');
    assert.doesNotMatch(pulled.stderr, /refreshed the stale landing guard/, 'a foreign hook is never refreshed');
    // The refusal left the checkout exactly as it was — no staged fast-forward, no moved ref.
    assert.strictEqual(pmkTmp.runOk(world.b, ['rev-parse', 'main']).trim(), beforeHead, 'main did not move');
    assert.strictEqual(pmkTmp.runOk(world.b, ['status', '--porcelain']), beforeStatus, 'the checkout is byte-identical');
    assert.strictEqual(pmkTmp.runOk(world.b, ['diff', '--cached', '--name-only']), beforeIndex, 'no staged entries');
    assert.notStrictEqual(beforeHead, tip, 'precondition: the pull really had somewhere to go');
    pmkTmp.assertLeaseFree(root);
  });
});

// Plain `land sync` runs `fencedVerb` first, and
// `fencedVerb` never fetches — so the ONE shape it cannot answer, "local main is unvalidated but origin
// ALREADY contains it", was refused instead of fast-forwarded, even though `syncOnce`'s behind-only
// branch (the lease-free pull) is exactly that action.
//
// These worlds pin that shape: `.ctm.json` names no `landing.admission`, so merge-first — and with it
// the validated-tip fence — is ON, and `refs/landing/validated/main` is written BEHIND main, which is
// where a tip still waiting for its verifier leaves it.
S.describe('land sync pulls when the fence would refuse the local tip', () => {
  const syncCli = require('../../../lib/landing/sync-cli');
  const syncLib = require('../../../lib/landing/sync');
  const mergeFirst = require('../../../lib/landing/merge-first');
  const { loadTargetLandingConfig } = require('../../../lib/landing/config');

  // bin/land.js hands the module its process-level helpers once, at load; a case that asks the fence
  // in-process hands it the same shape (the same object the case in
  // tests/landing-fence-load-attributed.test.js injects).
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

  // Every `git push` this clone runs leaves one line here. A rejected push moves no ref, so "no push
  // was spawned" cannot be read off origin: this process-level witness is the fact itself.
  function pushWitness(world, repo) {
    const marker = path.join(world.dir, `pushes-${path.basename(repo)}.log`);
    const script = ['#!/bin/sh', `echo push >> ${JSON.stringify(marker)}`, 'exit 0', ''].join('\n');
    pmkTmp.write(repo, '.git/hooks/pre-push', script);
    fs.chmodSync(path.join(repo, '.git/hooks/pre-push'), 0o755);
    return () => (fs.existsSync(marker) ? fs.readFileSync(marker, 'utf8').split('\n').filter(Boolean).length : 0);
  }

  // The read-only question the verb asks the fence first, with no side effect at all — so a broken
  // precondition is never mistaken for the behaviour under test.
  function fenceFor(repo) {
    const config = loadTargetLandingConfig(repo);
    const sha = pmkTmp.runOk(repo, ['rev-parse', 'refs/heads/main']).trim();
    return { config, sha, fence: mergeFirst.fenceTip({ workdir: repo, root: pmkTmp.landingRoot(repo), config, sha }) };
  }

  S.test('origin already contains the unvalidated local tip and is ahead — pulled, no push', async () => {
    const world = pmkTmp.mkWorld();
    const base = pmkTmp.runOk(world.b, ['rev-parse', 'main']).trim();
    // L: one commit made here and pushed, so origin CONTAINS the local tip …
    const local = pmkTmp.commitFile(world.b, 'b.txt', 'from b\n', 'b: local one');
    pmkTmp.runOk(world.b, ['push', '-q', 'origin', 'main']);
    // … and O: origin then moves one commit AHEAD of it, from the other clone.
    pmkTmp.runOk(world.a, ['fetch', '-q', 'origin']);
    pmkTmp.runOk(world.a, ['merge', '-q', '--ff-only', 'origin/main']);
    const origin = pmkTmp.commitFile(world.a, 'a.txt', 'from a\n', 'a: ahead one');
    pmkTmp.runOk(world.a, ['push', '-q', 'origin', 'main']);
    pmkTmp.runOk(world.b, ['fetch', '-q', 'origin']);
    // The fence sits BEHIND main, so main is unvalidated (every published move of it is refused).
    pmkTmp.runOk(world.b, ['update-ref', 'refs/landing/validated/main', base]);

    assert.strictEqual(pmkTmp.runOk(world.b, ['rev-parse', 'main']).trim(), local, 'precondition: main is L');
    assert.notStrictEqual(local, origin, 'precondition: origin is ahead of L');
    pmkTmp.runOk(world.b, ['merge-base', '--is-ancestor', local, origin]);
    assert.strictEqual(fenceFor(world.b).fence.ok, false, 'precondition: the fence refuses L');
    const pushes = pushWitness(world, world.b);
    const gatesBefore = pmkTmp.gateRuns(world);
    const jobsBefore = pmkTmp.jobCount(world.b);

    const res = pmkTmp.sync(world.b);

    assert.strictEqual(res.code, 0, `a tip origin already holds must pull, never refuse: ${res.stdout}\n${res.stderr}`);
    assert.strictEqual(res.payload.verdict, 'pulled');
    assert.strictEqual(res.payload.tip, origin);
    assert.strictEqual(res.payload.from, local);
    assert.strictEqual(pmkTmp.runOk(world.b, ['rev-parse', 'main']).trim(), origin, 'main fast-forwarded onto origin');
    assert.strictEqual(pmkTmp.originTip(world), origin, 'origin did not move');
    assert.strictEqual(pushes(), 0, 'no push was spawned');
    assert.strictEqual(pmkTmp.gateRuns(world), gatesBefore, 'a pull runs no gate');
    assert.strictEqual(pmkTmp.jobCount(world.b), jobsBefore, 'a pull enqueues no train');
  });

  S.test('origin is exactly the unvalidated local tip — in_sync, exit 0, no push', async () => {
    const world = pmkTmp.mkWorld();
    const base = pmkTmp.runOk(world.b, ['rev-parse', 'main']).trim();
    const local = pmkTmp.commitFile(world.b, 'b.txt', 'from b\n', 'b: local one');
    pmkTmp.runOk(world.b, ['push', '-q', 'origin', 'main']);
    pmkTmp.runOk(world.b, ['update-ref', 'refs/landing/validated/main', base]);

    assert.strictEqual(pmkTmp.originTip(world), local, 'precondition: origin is exactly L');
    assert.strictEqual(fenceFor(world.b).fence.ok, false, 'precondition: the fence refuses L');
    const pushes = pushWitness(world, world.b);

    const res = pmkTmp.sync(world.b);

    assert.strictEqual(res.code, 0, `${res.stdout}\n${res.stderr}`);
    assert.strictEqual(res.payload.verdict, 'in_sync');
    assert.strictEqual(res.payload.tip, local);
    assert.strictEqual(pmkTmp.runOk(world.b, ['rev-parse', 'main']).trim(), local, 'main did not move');
    assert.strictEqual(pmkTmp.originTip(world), local);
    assert.strictEqual(pushes(), 0, 'no push was spawned');
  });

  S.test("the unvalidated local tip is AHEAD of origin — today's refusal, payload for payload", async () => {
    const world = pmkTmp.mkWorld();
    const base = pmkTmp.runOk(world.b, ['rev-parse', 'main']).trim();
    pmkTmp.runOk(world.b, ['update-ref', 'refs/landing/validated/main', base]);
    // L is ahead of O: one local-only commit, never pushed.
    const local = pmkTmp.commitFile(world.b, 'b.txt', 'from b\n', 'b: local one');
    const origin = pmkTmp.originTip(world);
    pmkTmp.runOk(world.b, ['merge-base', '--is-ancestor', origin, local]);
    assert.strictEqual(fenceFor(world.b).fence.ok, false, 'precondition: the fence refuses L');

    // Today's refusal IS `fencedVerb`'s payload — the function leaves it untouched — so this is the
    // definition of "unchanged", not a copy of the implementation under test.
    configureCli();
    const ctx = { cwd: world.b, common: path.join(world.b, '.git'), root: pmkTmp.landingRoot(world.b) };
    const refusal = syncCli.fencedVerb(ctx, loadTargetLandingConfig(world.b));
    assert.ok(refusal, 'precondition: the fence refuses L and `fencedVerb` answers');
    assert.strictEqual(refusal.error.code, 'unvalidated_tip');
    assert.strictEqual(refusal.error.refused, local);

    const res = pmkTmp.sync(world.b);

    assert.deepStrictEqual(res.payload, refusal, "today's refusal is returned byte-identically");
    assert.notStrictEqual(res.payload.verdict, 'pulled', 'nothing was pulled: origin does not contain L');
    assert.strictEqual(res.code, syncLib.exitCodeForVerdict(refusal.verdict));
    assert.strictEqual(res.payload.verdict, 'in_sync', 'origin already holds the validated tip, so the refusal publishes nothing');
    assert.strictEqual(res.payload.error.published, base);
    assert.strictEqual(pmkTmp.runOk(world.b, ['rev-parse', 'main']).trim(), local, 'main did not move');
    assert.strictEqual(pmkTmp.originTip(world), origin, 'origin did not move');
  });
});