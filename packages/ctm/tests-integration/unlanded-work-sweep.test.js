'use strict';

// @test-inputs: ../lib/unlanded-work-sweep.js ../lib/attention.js ../lib/program/lane-unlanded.js

// "The owner sees unowned unlanded work": the box-wide sweep raises ONE attention item per
// `{repo, branch, tip}` — a session whose cwd is a git worktree of a repo with a landing target, whose
// branch is ahead with no carrying job, and whose lead has been gone for at least 30 minutes — and a
// dismissal holds until the tip changes.
//
// The whole life cycle is driven over fakes with an INJECTED CLOCK: no timer, no server, no real git,
// no port. The readers are the seams the production wiring fills in
// (lib/unlanded-work-sweep.js#productionUnlandedDeps), exercised separately at the bottom.

const assert = require('node:assert/strict');
const { test, after } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const nodePath = require('node:path');
const { execFileSync } = require('node:child_process');

const {
  createUnlandedWorkSweep, unlandedAttention, unlandedAttentionId, itemKeyOf,
  productionLeadGoneAt, sessionsOf, SWEEP_INTERVAL_MS, LEAD_GONE_MS,
} = require('../lib/unlanded-work-sweep');
const { laneUnlandedWork, worktreeUnlandedWork } = require('../lib/program/lane-unlanded');
const landingQueue = require('../lib/landing/queue');
const { attentionText, ATTENTION_SOURCES } = require('../lib/attention');

// CRITICAL (tools/git-test-env.js's header): this file spawns its OWN `git`
// against throwaway fixture repositories. Every spawn passes `sanitizedGitEnv()`, never bare
// process.env, so a leaked ambient GIT_DIR cannot redirect a fixture `git init`/`git commit` onto the
// real repository.
const { sanitizedGitEnv } = require('../../../tools/git-test-env');

const MIN = 60 * 1000;
const T0 = Date.parse('2026-12-05T10:00:00.000Z');
const REPO = '/repo';
const BRANCH = 'lane/one';
const TIP = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';

/** An injected clock — `sweep` never reads the wall clock in this file. */
function clockAt(ms) {
  const c = { ms };
  return { get ms() { return c.ms; }, set: (value) => { c.ms = value; }, advance: (by) => { c.ms += by; } };
}

function reading(over = {}) {
  return { checked: true, repo: REPO, branch: BRANCH, tip: TIP, target: 'main', ahead: 1, carriedBy: null, ...over };
}

/** A sweep over fakes: one session, an injected clock, and a `worktreeOf` the test controls. */
function harness({ sessions = [{ id: 's1', cwd: '/repo/lane-one' }], worktree = reading(), goneMsAgo = 31 * MIN, clock = clockAt(T0) } = {}) {
  const raised = [];
  const sweep = createUnlandedWorkSweep({
    listSessions: () => sessions,
    worktreeOf: async () => (typeof worktree === 'function' ? worktree() : worktree),
    leadGoneAt: () => clock.ms - goneMsAgo,
    raiseItem: async (item) => { raised.push(item); },
    now: () => clock.ms,
  });
  return { sweep, raised, clock };
}

// =============================================================================================
// one item at 31 minutes, none at 29, none carried, dismissal holds until the tip moves
// =============================================================================================

test('a branch 1 ahead with no job and a lead gone 31 minutes raises exactly one item', async () => {
  const { sweep, raised, clock } = harness({ goneMsAgo: 31 * MIN });
  const items = await sweep.tick();
  assert.equal(items.length, 1);
  assert.equal(raised.length, 1, 'the raiser saw it exactly once');
  assert.deepEqual(items[0], {
    id: unlandedAttentionId(REPO, BRANCH, TIP),
    repo: REPO,
    branch: BRANCH,
    tip: TIP,
    target: 'main',
    ahead: 1,
    sessionId: 's1',
    at: clock.ms,
  });
  const notice = unlandedAttention(items[0]);
  assert.equal(notice.source, 'unlanded');
  assert.match(attentionText(notice), /1 commit\(s\) on lane\/one .* are not on main, and no landing job carries them\./);
  assert.match(attentionText(notice), /memda_landing_submit/);
});

test('29 minutes is not yet "no live lead for at least 30 minutes" — no item', async () => {
  const { sweep, raised } = harness({ goneMsAgo: 29 * MIN });
  assert.deepEqual(await sweep.tick(), []);
  assert.equal(raised.length, 0);
});

test('a bound of exactly 30 minutes HAS passed — the boundary belongs to the sweep', async () => {
  const { sweep } = harness({ goneMsAgo: 30 * MIN });
  assert.equal((await sweep.tick()).length, 1);
});

test('a carried tip (a queued/in_progress/landed job) is nobody\'s unowned work — no item', async () => {
  for (const carriedBy of ['job-1', 'job-2']) {
    const { sweep, raised } = harness({ worktree: reading({ carriedBy }) });
    assert.deepEqual(await sweep.tick(), [], `carriedBy=${carriedBy}`);
    assert.equal(raised.length, 0);
  }
});

test('only "checked" readings can raise — ahead 0 and every "cannot check" answer are silent', async () => {
  const silent = [
    reading({ ahead: 0 }),
    { checked: false, why: 'no_worktree' },
    { checked: false, why: 'no_branch' },
    { checked: false, why: 'no_target' },
    { checked: false, why: 'git_failed' },
    null,
  ];
  for (const worktree of silent) {
    const { sweep, raised } = harness({ worktree });
    assert.deepEqual(await sweep.tick(), [], JSON.stringify(worktree));
    assert.equal(raised.length, 0);
  }
  // A live lead (a stamp well inside the 30-minute grace) is silent even with real unlanded work.
  const { sweep, raised } = harness({ goneMsAgo: 10 * MIN });
  assert.deepEqual(await sweep.tick(), []);
  assert.equal(raised.length, 0);
});

test('a dismissal hides the item until the TIP changes', async () => {
  let tip = TIP;
  const { sweep, raised } = harness({ worktree: () => reading({ tip }) });
  assert.equal((await sweep.tick()).length, 1, 'raised once before any dismissal');

  assert.equal(sweep.dismiss(REPO, BRANCH, TIP), true);
  assert.equal(sweep.isDismissed(REPO, BRANCH, TIP), true);
  assert.equal(sweep.isDismissed(REPO, BRANCH, 'deadbeef'), false, 'a dismissal is scoped to one tip');
  assert.deepEqual(await sweep.tick(), [], 'hidden while the tip is unchanged');
  assert.equal((await sweep.collect()).length, 0, 'collect honours the dismissal too');
  assert.equal(raised.length, 1, 'nothing new was delivered');

  tip = 'ffffffff00000000000000000000000000000000';
  const after = await sweep.tick();
  assert.equal(after.length, 1, 'the branch moved — a NEW item shows');
  assert.equal(after[0].tip, tip);
  assert.notEqual(after[0].id, unlandedAttentionId(REPO, BRANCH, TIP), 'the id is tip-scoped');
  assert.equal(raised.length, 2);
  assert.equal(sweep.dismissedCount(), 1, 'the old dismissal is still remembered, just not this tip');

  // The old tip coming back is still dismissed (a revert is not a new problem).
  tip = TIP;
  assert.deepEqual(await sweep.tick(), []);
});

test('one item per session, and a repeated id is delivered once per pass but never doubled', async () => {
  const sessions = [
    { id: 's1', cwd: '/repo/a' },
    { id: 's2', cwd: '/repo/b' },
    { id: 's1', cwd: '/repo/a' }, // a duplicate row must not produce a second item for the same session
  ];
  const { sweep, raised } = harness({ sessions });
  const items = await sweep.tick();
  assert.equal(items.length, 2, 'one per session');
  assert.deepEqual(items.map((i) => i.sessionId), ['s1', 's2']);
  assert.equal(raised.length, 2);
});

test('collect() performs no writes — only tick() delivers', async () => {
  const { sweep, raised } = harness({});
  const items = await sweep.collect();
  assert.equal(items.length, 1);
  assert.equal(raised.length, 0, 'collect is pure');
});

test('a faulting reader never takes the pass down (a broken session is skipped, the others raise)', async () => {
  const raised = [];
  const sweep = createUnlandedWorkSweep({
    listSessions: () => [{ id: 's1' }, { id: 's2' }],
    worktreeOf: async (session) => { if (session.id === 's1') throw new Error('boom'); return reading(); },
    leadGoneAt: () => T0 - 31 * MIN,
    raiseItem: async (item) => { raised.push(item); },
    now: () => T0,
  });
  const items = await sweep.tick();
  assert.equal(items.length, 1);
  assert.equal(items[0].sessionId, 's2');
  assert.equal(raised.length, 1);
});

test('the dismissal store persists on dismiss and is reloaded on creation', async () => {
  const rows = [];
  const store = { load: () => rows.slice(), save: (next) => { rows.length = 0; rows.push(...next); } };
  const first = createUnlandedWorkSweep({ listSessions: () => [], dismissStore: store, now: () => T0 });
  first.dismiss(REPO, BRANCH, TIP);
  assert.deepEqual(rows, [{ key: itemKeyOf(REPO, BRANCH), tip: TIP, at: T0 }]);

  const second = createUnlandedWorkSweep({ listSessions: () => [], dismissStore: store, now: () => T0 });
  assert.equal(second.isDismissed(REPO, BRANCH, TIP), true, 'a restart keeps the dismissal');
  assert.equal(second.isDismissed(REPO, BRANCH, 'moved'), false);
});

// =============================================================================================
// The pure helpers and the production seams the wiring fills in
// =============================================================================================

test('the item identity is one per branch, with the tip as the attention cause', () => {
  assert.equal(itemKeyOf(REPO, BRANCH), `${REPO}#${BRANCH}`);
  assert.equal(itemKeyOf(REPO, BRANCH), itemKeyOf(REPO, BRANCH));
  assert.notEqual(unlandedAttentionId(REPO, BRANCH, TIP), unlandedAttentionId(REPO, BRANCH, 'other'));
  assert.notEqual(unlandedAttentionId(REPO, BRANCH, TIP), unlandedAttentionId(REPO, 'lane/two', TIP));
  assert.match(unlandedAttentionId(REPO, BRANCH, TIP), /^att_[0-9a-f]{16}$/);
});

test('the record names the holder, the next step and the continues clause (lib/attention.js contract)', () => {
  const notice = unlandedAttention({ repo: REPO, branch: BRANCH, tip: TIP, target: 'main', ahead: 3, sessionId: 's1', at: T0 });
  assert.equal(notice.source, 'unlanded');
  assert.equal(notice.reason, 'unlanded_work');
  assert.equal(notice.session, 's1');
  assert.equal(notice.continues_when, 'the commits land or the branch moves');
  assert.equal(ATTENTION_SOURCES.includes('unlanded'), true, 'the source is registered');
  assert.match(attentionText(notice), /This is a notice, not owner approval\.$/);
});

test('productionLeadGoneAt: only an EXITED session has a gone stamp; an unknown stamp is "not gone"', () => {
  assert.equal(productionLeadGoneAt(null), null);
  assert.equal(productionLeadGoneAt({ id: 's1' }), null, 'a live session has no exited flag');
  assert.equal(productionLeadGoneAt({ id: 's1', _exited: false, lastPtyActivity: T0 }), null);
  assert.equal(productionLeadGoneAt({ id: 's1', _exited: true }), null, 'no stamp readable is "cannot age"');
  assert.equal(productionLeadGoneAt({ id: 's1', _exited: true, lastPtyActivity: T0 }), T0);
  assert.equal(productionLeadGoneAt({ id: 's1', _exited: true, _exitedAt: T0 + 1 }), T0 + 1);
  assert.equal(productionLeadGoneAt({ id: 's1', _exited: true, _parkExitedAt: T0 + 2 }), T0 + 2, 'the park stamp wins');
});

test('sessionsOf reads the server state map, a listSessions() surface, or nothing at all', () => {
  assert.deepEqual(sessionsOf(null), []);
  assert.deepEqual(sessionsOf({}), []);
  assert.deepEqual(sessionsOf({ sessions: new Map([['a', { id: 'a' }]]) }), [{ id: 'a' }]);
  assert.deepEqual(sessionsOf({ listSessions: () => [[0, { id: 'b' }]] }), [{ id: 'b' }]);
});

test('cadences are a 15-minute sweep and a 30-minute absence', () => {
  assert.equal(SWEEP_INTERVAL_MS, 15 * 60 * 1000);
  assert.equal(LEAD_GONE_MS, 30 * 60 * 1000);
});

// =============================================================================================
// The PRODUCTION readers against a REAL repository
// =============================================================================================
//
// Everything above injects `git`/`landingView`. That keeps it hermetic, but it never runs
// `productionGit()`/`productionLandingView()` (lib/program/lane-unlanded.js) — the two lazy readers
// that turn a lane row into `{repo, branch, tip, target, ahead, carriedBy}` in production. This block
// runs them for real: a temp repository under os.tmpdir(), a `.ctm.json` written in the shape
// lib/landing/config.js#landingTargetAndPublish accepts, and a landing job file the queue's OWN
// writer (`lib/landing/queue.js#writeJob`) produced at the directory the queue's OWN reader
// (`listJobs`) scans. A change that breaks the production read — a wrong git subcommand, a jobs
// directory one level off, a `.ctm.json` the loader refuses — fails here instead of only in production.
// Spawning git is what this tier is for (tier-placement-lint: only the unit root is placement-checked).

const tmpDirs = [];

/** A throwaway directory under os.tmpdir(), realpath'd (git reports the real path) and reaped in `after`. */
function tmpFixtureDir(prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(nodePath.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of tmpDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* expected: a temp fixture this process cannot remove is the OS's to reap — the assertions above
         have already run, and a failed cleanup must not turn a green file red */
    }
  }
});

/**
 * A real repository: one commit on `main`, then `commits` more on a new branch.
 * @param {{config?:boolean, branch?:string, commits?:number}} [opts] `config:false` leaves the repo
 *   with no `.ctm.json` at all (the "no landing config" case)
 */
function mkLaneRepo({ config = true, branch = BRANCH, commits = 2 } = {}) {
  const dir = tmpFixtureDir('ctm-unlanded-');
  const g = (...args) => execFileSync('git', args, { cwd: dir, env: sanitizedGitEnv(), encoding: 'utf8' });
  g('init', '-q', '--initial-branch=main');
  g('config', 'user.email', 'ctm@example.com');
  g('config', 'user.name', 'CTM Test');
  g('config', 'commit.gpgsign', 'false');
  fs.writeFileSync(nodePath.join(dir, 'README.md'), '# lane fixture\n');
  g('add', 'README.md');
  g('commit', '-q', '-m', 'init');
  if (config) {
    // The ONE shape lib/landing/config.js#landingTargetAndPublish reads: `.landing.target` (it is in
    // ALLOWED_KEYS, `publish` is optional, and `readLandingPolicy` wraps the parse).
    fs.writeFileSync(nodePath.join(dir, '.ctm.json'), `${JSON.stringify({ landing: { target: 'main' } }, null, 2)}\n`);
    g('add', '.ctm.json');
    g('commit', '-q', '-m', 'landing config');
  }
  g('checkout', '-q', '-b', branch);
  for (let index = 0; index < commits; index += 1) {
    fs.writeFileSync(nodePath.join(dir, `lane-${index}.txt`), `lane ${index}\n`);
    g('add', '.');
    g('commit', '-q', '-m', `lane commit ${index}`);
  }
  return {
    dir,
    g,
    branch,
    tip: g('rev-parse', 'HEAD').trim(),
    // The SAME read productionLandingView() makes, so the job directory below is the one production scans.
    jobsRoot: nodePath.join(g('rev-parse', '--path-format=absolute', '--git-common-dir').trim(), 'landing'),
  };
}

/** The lane row `programLaneUpdate` writes: `placement.workspace` is the recorded git workspace. */
function laneFor(dir, branch) {
  return { repoRoot: dir, placement: { workspace: { kind: 'git', path: dir, branch } } };
}

test('PRODUCTION readers: a real repo 2 commits ahead reads checked/ahead 2/target main/no carrier', async () => {
  const repo = mkLaneRepo();
  const reading = await laneUnlandedWork(laneFor(repo.dir, repo.branch), {});
  assert.deepEqual(reading, {
    checked: true,
    repo: repo.dir,
    branch: repo.branch,
    tip: repo.tip,
    target: 'main',
    ahead: 2,
    carriedBy: null,
  });
  // The production reader must agree with git about the branch tip (a `rev-parse` that named the wrong
  // ref would otherwise read as "0 commits ahead" — the exact wrong answer the refusal must not give).
  assert.equal(reading.tip, execFileSync('git', ['rev-parse', `refs/heads/${BRANCH}`], { cwd: repo.dir, env: sanitizedGitEnv(), encoding: 'utf8' }).trim());
});

test('PRODUCTION readers: only an active/landed job for THIS branch and tip is the carrier', async () => {
  const cases = [
    { name: 'queued', job: (r) => ({ id: 'job-q', branch: r.branch, tip: r.tip, state: 'queued' }), carrier: 'job-q' },
    { name: 'in_progress', job: (r) => ({ id: 'job-r', branch: r.branch, tip: r.tip, state: 'in_progress' }), carrier: 'job-r' },
    { name: 'landed', job: (r) => ({ id: 'job-l', branch: r.branch, tip: r.tip, state: 'landed' }), carrier: 'job-l' },
    { name: 'failed (terminal, never a carrier)', job: (r) => ({ id: 'job-f', branch: r.branch, tip: r.tip, state: 'failed' }), carrier: null },
    { name: 'a queued job for a DIFFERENT tip', job: (r) => ({ id: 'job-t', branch: r.branch, tip: 'f'.repeat(40), state: 'queued' }), carrier: null },
    { name: 'a queued job for a different BRANCH at this tip', job: (r) => ({ id: 'job-b', branch: 'lane/other', tip: r.tip, state: 'queued' }), carrier: null },
  ];
  for (const entry of cases) {
    const repo = mkLaneRepo();
    // The queue's OWN writer, at the directory its OWN reader scans: `<git common dir>/landing/jobs/<id>.json`.
    const file = landingQueue.writeJob(repo.jobsRoot, entry.job(repo));
    assert.equal(file, nodePath.join(repo.jobsRoot, 'jobs', `${entry.job(repo).id}.json`), entry.name);
    assert.equal(landingQueue.listJobs(repo.jobsRoot).length, 1, `${entry.name}: the writer's file is the reader's row`);
    const reading = await laneUnlandedWork(laneFor(repo.dir, repo.branch), {});
    assert.equal(reading.checked, true, entry.name);
    assert.equal(reading.ahead, 2, entry.name);
    assert.equal(reading.carriedBy, entry.carrier, entry.name);
  }
});

test('PRODUCTION readers: a repo with no .ctm.json cannot be checked (no_target), never a refusal', async () => {
  const repo = mkLaneRepo({ config: false });
  assert.deepEqual(await laneUnlandedWork(laneFor(repo.dir, repo.branch), {}), { checked: false, why: 'no_target' });
});

test('PRODUCTION readers: a path that is not a git repository is checked:false, never a throw and never ahead 0', async () => {
  const dir = tmpFixtureDir('ctm-unlanded-plain-');
  // A `.ctm.json` that parses, so the failure below is unambiguously the GIT read, not a missing target.
  fs.writeFileSync(nodePath.join(dir, '.ctm.json'), `${JSON.stringify({ landing: { target: 'main' } }, null, 2)}\n`);
  const reading = await laneUnlandedWork(laneFor(dir, BRANCH), {});
  assert.equal(reading.checked, false);
  assert.equal(reading.why, 'git_failed');
  assert.equal(reading.ahead, undefined, 'a "cannot check" reading never reports 0 commits');
});

test('PRODUCTION readers: a lane whose workspace is a folder (not git) is no_worktree, with no git child', async () => {
  const dir = tmpFixtureDir('ctm-unlanded-folder-');
  const reading = await laneUnlandedWork({ repoRoot: dir, placement: { workspace: { kind: 'folder', path: dir } } }, {});
  assert.deepEqual(reading, { checked: false, why: 'no_worktree' });
});

test('PRODUCTION readers: a lane row with no placement at all is no_worktree', async () => {
  assert.deepEqual(await laneUnlandedWork({ repoRoot: '/nowhere' }, {}), { checked: false, why: 'no_worktree' });
  assert.deepEqual(await laneUnlandedWork({}, {}), { checked: false, why: 'no_worktree' });
});

test('PRODUCTION readers: worktreeUnlandedWork discovers repo+branch from a cwd (the sweep\'s own entry)', async () => {
  const repo = mkLaneRepo();
  assert.deepEqual(await worktreeUnlandedWork({ cwd: repo.dir }), {
    checked: true,
    repo: repo.dir,
    branch: BRANCH,
    tip: repo.tip,
    target: 'main',
    ahead: 2,
    carriedBy: null,
  });
  // A directory that is not a repository at all is "cannot check", never a throw.
  const plain = tmpFixtureDir('ctm-unlanded-notrepo-');
  const none = await worktreeUnlandedWork({ cwd: plain });
  assert.equal(none.checked, false);
  assert.equal(none.why, 'git_failed');
});

test('PRODUCTION readers: a detached HEAD names no branch to land (no_branch), never a tip guess', async () => {
  const repo = mkLaneRepo();
  repo.g('checkout', '-q', '--detach');
  assert.deepEqual(await worktreeUnlandedWork({ cwd: repo.dir }), { checked: false, why: 'no_branch' });
});

test('PRODUCTION readers: a .ctm.json the config loader REFUSES is no_target, never a refusal', async () => {
  const repo = mkLaneRepo();
  // Valid JSON, invalid policy: `target` is a known key, but lib/landing/config.js#landingTargetAndPublish
  // refuses a non-string one (`landing.target must be a non-empty branch name`); readLandingPolicy
  // REPORTS that once and THROWS; the production reader must answer no_target, never a refusal.
  fs.writeFileSync(nodePath.join(repo.dir, '.ctm.json'), `${JSON.stringify({ landing: { target: 42 } }, null, 2)}\n`);
  const warned = [];
  const realWarn = console.warn;
  console.warn = (...args) => { warned.push(args.join(' ')); };
  try {
    assert.deepEqual(await laneUnlandedWork(laneFor(repo.dir, repo.branch), {}), { checked: false, why: 'no_target' });
  } finally {
    console.warn = realWarn;
  }
  assert.equal(warned.length, 1, 'the unreadable policy is REPORTED once, not swallowed silently');
  assert.match(warned[0], /landing policy unreadable/);
});
